-- Tarweeqa — anyone can run their own group order (migration user_groups, 2026-11-29)
-- * Any signed-in person can create a group order and manage it: their own restaurants, prices, people, orders and bills.
--   The group starts empty (it is NOT seeded from the site catalog) and is marked {userMade: true}.
-- * The admin page and its data stay site-admin only (tq_admin_* already check that).
-- * Separation: a user-made group's restaurants, prices and receipts live under its own key (group id + name),
--   so they never read or change the site's catalog / price history, and other groups never see them.
-- * Money: only the site admin may charge Tarweeqa's commission or a host fee. Anyone else's orders and restaurants
--   always carry 0 for both; the only option they have is to exempt themselves (hostExempt).

create or replace function tq_user_group(p_gid text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select (data->>'userMade')::boolean from tq_groups where id = p_gid), false) $$;

create or replace function tq_rest_key(p_gid text, p_name text) returns text
language sql stable security definer set search_path = public as $$
  select case when tq_user_group(p_gid) and tq_name_key(p_name) <> '' then p_gid || ':' || tq_name_key(p_name) else tq_name_key(p_name) end $$;

-- no commission and no host fee unless the site admin sets them
create or replace function tq_no_fees(p_uid text, p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if tq_site_admin(p_uid) or p is null then return p; end if;
  p := p - coalesce((select array_agg(k) from jsonb_object_keys(p) k where k ~ '^(hostFee|tqFee|fees\.tqFee)($|\.)'), '{}'::text[]);
  if p ? 'fees' and jsonb_typeof(p->'fees') = 'object' then p := jsonb_set(p, '{fees,tqFee}', '0'::jsonb); end if;
  return p;
end $$;

create or replace function tq_create_group(p_token text, p_data jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); gid text := tq_new_id(); d jsonb; sa boolean := tq_site_admin(u);
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  if coalesce(trim(p_data->>'name'), '') = '' then raise exception 'name required'; end if;
  if not sa and (select count(*) from tq_groups where data->>'ownerId' = u and not (data ? 'deletedAt')) >= 5 then
    raise exception 'too many group orders';
  end if;
  d := coalesce(p_data, '{}'::jsonb) - 'id' - 'userMade' - 'schedule'
       || jsonb_build_object('ownerId', u, 'adminIds', jsonb_build_array(u), 'memberUids', jsonb_build_array(u),
                             'roster', jsonb_build_object(u, coalesce(p_data->'roster'->u, '{}'::jsonb)))
       || case when sa then '{}'::jsonb else jsonb_build_object('userMade', true) end;
  insert into tq_groups(id, data, ms) values (gid, d, tq_now());
  if sa then perform tq_seed_group(gid); end if;
  return gid;
end $$;

create or replace function tq_create_cart(p_token text, p_gid text, p_data jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); cid text := tq_new_id(); solo boolean := coalesce((p_data->>'solo')::boolean, false); d jsonb;
begin
  if solo then
    perform tq_group_for(p_gid, u);
    if not exists (select 1 from tq_restaurants where id = p_data->>'restaurantId' and group_id = p_gid and not deleted) then
      raise exception 'no restaurant';
    end if;
    d := (p_data - 'id' - 'members' - 'payments' - 'invoices')
         || jsonb_build_object('stage', 'ordering', 'payments', '{}'::jsonb,
              'members', case when coalesce(p_data->'members', '{}'::jsonb) ? u then jsonb_build_object(u, p_data->'members'->u) else '{}'::jsonb end);
  else
    perform tq_group_for(p_gid, u, true);
    d := p_data - 'id';
  end if;
  if not tq_site_admin(u) then d := tq_no_fees(u, d) || jsonb_build_object('hostFee', 0, 'tqFee', jsonb_build_object('mode', 'fixed', 'value', 0)); end if;
  insert into tq_carts(id, group_id, data, ms)
  values (cid, p_gid, d || jsonb_build_object('groupId', p_gid, 'ownerId', u, 'solo', solo), tq_now());
  return cid;
end $$;

create or replace function tq_patch_cart(p_token text, p_gid text, p_cid text, p_patch jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); c jsonb; h boolean;
begin
  select cart, host into c, h from tq_cart_for(p_gid, p_cid, u);
  if not h then raise exception 'only the host can change this'; end if;
  update tq_carts set data = tq_apply(c, tq_no_fees(u, p_patch) - 'ownerId' - 'groupId' - 'id'), ms = tq_now() where id = p_cid;
end $$;

create or replace function tq_save_restaurant(p_token text, p_gid text, p_id text, p_data jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); rid text := coalesce(nullif(p_id, ''), tq_new_id()); d jsonb := tq_no_fees(u, p_data);
begin
  perform tq_group_for(p_gid, u, true);
  insert into tq_restaurants(id, group_id, data, ms) values (rid, p_gid, (d - 'id') || jsonb_build_object('groupId', p_gid), tq_now())
  on conflict (id) do update set data = excluded.data, ms = excluded.ms, deleted = false
    where tq_restaurants.group_id = p_gid;
  perform tq_learn(d || jsonb_build_object('groupId', p_gid));
  return rid;
end $$;

create or replace function tq_patch_restaurant(p_token text, p_gid text, p_id text, p_patch jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); d jsonb;
begin
  perform tq_group_for(p_gid, u, true);
  update tq_restaurants set data = tq_apply(data, tq_no_fees(u, p_patch) - 'groupId'), ms = tq_now() where id = p_id and group_id = p_gid
  returning data into d;
  if d is not null then perform tq_learn(d || jsonb_build_object('groupId', p_gid)); end if;
end $$;

-- price/receipt functions: the restaurant key follows the group (rewritten in place from their current definitions)
do $$
declare f text; def text;
begin
  foreach f in array array['tq_save_receipt', 'tq_receipts_list', 'tq_price_history'] loop
    select pg_get_functiondef(p.oid) into def from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = f;
    if def is not null and position('tq_name_key(p_rest_name)' in def) > 0 then
      execute replace(def, 'tq_name_key(p_rest_name)', 'tq_rest_key(p_gid, p_rest_name)');
    end if;
  end loop;
  select pg_get_functiondef('tq_learn(jsonb)'::regprocedure) into def;
  if position('tq_rest_key' in def) = 0 then
    def := replace(def, 'k text := tq_name_key(p_data->>''name'');', 'k text := tq_rest_key(p_data->>''groupId'', p_data->>''name''); ug boolean := tq_user_group(p_data->>''groupId'');');
    def := replace(def, '  insert into tq_catalog(name_key, data, ms)', '  if ug then return; end if;   -- user-made groups never feed the site catalog' || chr(10) || '  insert into tq_catalog(name_key, data, ms)');
    execute def;
  end if;
end $$;

grant execute on function tq_create_group(text, jsonb), tq_create_cart(text, text, jsonb), tq_patch_cart(text, text, text, jsonb),
  tq_save_restaurant(text, text, text, jsonb), tq_patch_restaurant(text, text, text, jsonb) to anon, authenticated;
revoke execute on function tq_user_group(text), tq_rest_key(text, text), tq_no_fees(text, jsonb) from public, anon, authenticated;

-- the owner of a group order may delete / restore it too (not only the site admin)
create or replace function tq_admin_delete_group(p_token text, p_gid text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) and not exists (select 1 from tq_groups where id = p_gid and data->>'ownerId' = u) then raise exception 'admins only'; end if;
  update tq_groups set data = jsonb_set(jsonb_set(data, '{deletedAt}', to_jsonb(tq_now())), '{deletedBy}', to_jsonb(u))
                            || case when data ? 'schedule' then jsonb_build_object('schedule', (data->'schedule') || '{"on": false}'::jsonb) else '{}'::jsonb end,
                       ms = tq_now()
   where id = p_gid;
  if not found then raise exception 'no group'; end if;
  perform tq_cancel_open_carts(p_gid, u);
end $$;
create or replace function tq_admin_restore_group(p_token text, p_gid text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) and not exists (select 1 from tq_groups where id = p_gid and data->>'ownerId' = u) then raise exception 'admins only'; end if;
  update tq_groups set data = data - 'deletedAt' - 'deletedBy', ms = tq_now() where id = p_gid;
  if not found then raise exception 'no group'; end if;
end $$;
