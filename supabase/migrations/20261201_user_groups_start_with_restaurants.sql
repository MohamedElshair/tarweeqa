-- Tarweeqa — a new group order starts with the restaurants already on Tarweeqa (migration user_groups_start_with_restaurants, 2026-12-01)
-- "The house restaurants" = the restaurants in the site admin's live group orders (one per name, the most recently updated):
-- the curated list with real menus, options and charges. A user's new group order is filled with copies of them, so a
-- regular user can order breakfast right away. The "restaurants already on Tarweeqa" list shows the same ones.
-- Copies are the user's own (their changes stay in their group); the Tarweeqa commission on them is 0.
create or replace function tq_house_restaurants() returns table(key text, data jsonb)
language sql stable security definer set search_path = public as $$
  select distinct on (tq_name_key(r.data->>'name')) tq_name_key(r.data->>'name'), r.data
    from tq_restaurants r join tq_groups g on g.id = r.group_id
   where not r.deleted and not (g.data ? 'deletedAt') and not coalesce((g.data->>'userMade')::boolean, false)
     and tq_site_admin(g.data->>'ownerId') and jsonb_array_length(coalesce(r.data->'items', '[]'::jsonb)) > 0
   order by tq_name_key(r.data->>'name'), r.ms desc $$;

create or replace function tq_house_copy(d jsonb, p_gid text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  d := d - 'id' - 'groupId' - 'lastOrderedAt' - 'logoFile';
  if jsonb_typeof(d->'fees') = 'object' then d := jsonb_set(d, '{fees,tqFee}', '0'::jsonb); end if;
  return d || jsonb_build_object('groupId', p_gid, 'fromHouse', true, 'addedAt', tq_now());
end $$;

create or replace function tq_seed_user_group(p_gid text) returns int
language plpgsql security definer set search_path = public as $$
declare h record; n int := 0;
begin
  for h in select * from tq_house_restaurants() loop
    if not exists (select 1 from tq_restaurants where group_id = p_gid and not deleted and tq_name_key(data->>'name') = h.key) then
      insert into tq_restaurants(id, group_id, data, ms) values (tq_new_id(), p_gid, tq_house_copy(h.data, p_gid), tq_now());
      n := n + 1;
    end if;
  end loop;
  return n;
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
  if sa then perform tq_seed_group(gid); else perform tq_seed_user_group(gid); end if;
  return gid;
end $$;

create or replace function tq_catalog_list(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('key', h.key, 'name', h.data->'name',
            'items', jsonb_array_length(coalesce(h.data->'items', '[]'::jsonb)), 'phone', coalesce(h.data->'phone', '""'::jsonb)) order by h.data->>'name')
          from tq_house_restaurants() h), '[]'::jsonb);
end $$;

create or replace function tq_add_from_catalog(p_token text, p_gid text, p_key text) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); d jsonb; rid text; ex text;
begin
  perform tq_group_for(p_gid, u, true);
  select h.data into d from tq_house_restaurants() h where h.key = p_key;
  if d is null then raise exception 'no restaurant'; end if;
  select id into ex from tq_restaurants where group_id = p_gid and not deleted and tq_name_key(data->>'name') = p_key limit 1;
  if ex is not null then return ex; end if;
  rid := tq_new_id();
  insert into tq_restaurants(id, group_id, data, ms) values (rid, p_gid, tq_house_copy(d, p_gid), tq_now());
  return rid;
end $$;

grant execute on function tq_create_group(text, jsonb), tq_catalog_list(text), tq_add_from_catalog(text, text, text) to anon, authenticated;
revoke execute on function tq_house_restaurants(), tq_house_copy(jsonb, text), tq_seed_user_group(text) from public, anon, authenticated;

-- user group orders made before this rule and still empty: fill them now
select g.id, tq_seed_user_group(g.id) from tq_groups g
 where coalesce((g.data->>'userMade')::boolean, false) and not (g.data ? 'deletedAt')
   and not exists (select 1 from tq_restaurants r where r.group_id = g.id and not r.deleted);
