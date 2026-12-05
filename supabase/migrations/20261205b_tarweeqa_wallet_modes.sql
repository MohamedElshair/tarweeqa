-- Tarweeqa wallet: switches for the early days.
-- charge   : add the Tarweeqa fee to people's bills (off → the app is free for everyone; the commission is only counted)
-- enforce  : stop a host past the debt limit from starting a new group order (off → never blocks)
-- showUsers: show hosts their Tarweeqa wallet (off → only the site admin sees it)
-- The commission is always counted (tqTrack on each order a regular user runs), whatever the switches say.
-- tq_wallet_admin also lists the latest orders run by regular users: who, from where, how many people, how much.

insert into tq_settings(key, val) values ('charge', 'false'::jsonb), ('enforce', 'false'::jsonb), ('showUsers', 'false'::jsonb)
on conflict (key) do nothing;

create or replace function tq_setting_on(p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select (val #>> '{}')::boolean from tq_settings where key = p_key), false) $$;

-- hosts can't touch the counted commission either
create or replace function tq_no_fees(p_uid text, p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if tq_site_admin(p_uid) or p is null then return p; end if;
  p := p - coalesce((select array_agg(k) from jsonb_object_keys(p) k where k ~ '^(hostFee|tqFee|tqTrack|fees\.tqFee)($|\.)'), '{}'::text[]);
  if p ? 'fees' and jsonb_typeof(p->'fees') = 'object' then p := jsonb_set(p, '{fees,tqFee}', '0'::jsonb); end if;
  return p;
end $$;

create or replace function tq_create_cart(p_token text, p_gid text, p_data jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); cid text := tq_new_id(); solo boolean := coalesce((p_data->>'solo')::boolean, false); d jsonb; fee numeric := tq_setting_num('userFee', 2);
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
    if not tq_site_admin(u) and tq_setting_on('enforce') and tq_wallet_owed(u) >= tq_setting_num('debtLimit', 50) then
      raise exception 'tq_debt_limit';
    end if;
    d := p_data - 'id';
  end if;
  if not tq_site_admin(u) then
    d := tq_no_fees(u, d) || jsonb_build_object('hostFee', 0,
           'tqFee', jsonb_build_object('mode', 'fixed', 'value', case when solo or not tq_setting_on('charge') then 0 else fee end),
           'tqFeeLabel', 'رسوم ترويقة',
           'tqTrack', case when solo then 0 else fee end);
  end if;
  insert into tq_carts(id, group_id, data, ms)
  values (cid, p_gid, d || jsonb_build_object('groupId', p_gid, 'ownerId', u, 'solo', solo), tq_now());
  return cid;
end $$;

-- the commission is counted from tqTrack (what Tarweeqa earns), not from what people were billed
create or replace function tq_wallet_fee_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare d jsonb := new.data; owner text := d->>'ownerId'; fee numeric := 0; n int := 0;
        per numeric := coalesce((d->>'tqTrack')::numeric, (d->'tqFee'->>'value')::numeric, 0);
begin
  if owner is null or tq_site_admin(owner) or coalesce((d->>'solo')::boolean, false) or d->>'kind' = 'wallet' then return new; end if;
  if d->>'stage' in ('ordered', 'settled') then
    select count(*) into n from jsonb_each(coalesce(d->'members', '{}'::jsonb)) m
     where m.key <> owner and coalesce(m.value->>'status', 'in') <> 'out' and jsonb_array_length(coalesce(m.value->'items', '[]'::jsonb)) > 0;
    fee := n * per;
  end if;
  if fee > 0 or exists (select 1 from tq_wallet_tx where cart_id = new.id and kind = 'fee') then
    insert into tq_wallet_tx(uid, kind, amount, cart_id, note)
    values (owner, 'fee', fee, new.id, coalesce(d->'restaurant'->>'name', '') || ' · ' || n || ' × ' || per)
    on conflict (cart_id) where kind = 'fee' do update set amount = excluded.amount, note = excluded.note, uid = excluded.uid;
  end if;
  return new;
end $$;

create or replace function tq_wallet_me(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u text := tq_me(p_token); a tq_persons;
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  if not tq_setting_on('showUsers') and not tq_site_admin(u) then
    return jsonb_build_object('show', false, 'enforce', tq_setting_on('enforce'), 'owed', 0, 'pending', 0, 'limit', tq_setting_num('debtLimit', 50), 'userFee', tq_setting_num('userFee', 2), 'tx', '[]'::jsonb);
  end if;
  select * into a from tq_persons where is_site_admin order by uid limit 1;
  return jsonb_build_object(
    'show', true, 'enforce', tq_setting_on('enforce'),
    'owed', tq_wallet_owed(u),
    'pending', coalesce((select sum(-amount) from tq_wallet_tx where uid = u and status = 'reported'), 0),
    'limit', tq_setting_num('debtLimit', 50), 'userFee', tq_setting_num('userFee', 2),
    'pay', jsonb_build_object('name', a.name, 'instapay', coalesce(a.data->>'instapay', ''), 'instapayLink', coalesce(a.data->>'instapayLink', '')),
    'tx', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'at', at, 'kind', kind, 'amount', amount, 'status', status, 'note', note) order by at desc)
                    from (select * from tq_wallet_tx where uid = u and (amount <> 0 or kind <> 'fee') order by at desc limit 40) x), '[]'::jsonb));
end $$;

create or replace function tq_wallet_admin(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) then raise exception 'site admin only'; end if;
  return jsonb_build_object(
    'limit', tq_setting_num('debtLimit', 50), 'userFee', tq_setting_num('userFee', 2),
    'charge', tq_setting_on('charge'), 'enforce', tq_setting_on('enforce'), 'showUsers', tq_setting_on('showUsers'),
    'people', coalesce((select jsonb_agg(jsonb_build_object('uid', p.uid, 'name', p.name, 'phone', p.phone, 'owed', w.owed, 'fees', w.fees, 'orders', w.orders, 'last', w.last) order by w.fees desc, w.owed desc)
       from (select uid, sum(amount) filter (where status = 'ok') owed, coalesce(sum(amount) filter (where kind = 'fee'), 0) fees,
                    count(*) filter (where kind = 'fee' and amount > 0) orders, max(at) filter (where kind = 'fee') last
               from tq_wallet_tx group by uid) w join tq_persons p on p.uid = w.uid), '[]'::jsonb),
    'reported', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'uid', t.uid, 'name', p.name, 'amount', -t.amount, 'at', t.at, 'note', t.note) order by t.at)
       from tq_wallet_tx t join tq_persons p on p.uid = t.uid where t.status = 'reported'), '[]'::jsonb),
    -- what's happening: the latest group orders run by regular users
    'orders', coalesce((select jsonb_agg(o order by (o->>'at')::bigint desc) from (
       select jsonb_build_object(
         'id', c.id, 'gid', c.group_id, 'at', coalesce((c.data->>'createdAt')::bigint, c.ms),
         'host', coalesce(p.name, c.data->>'ownerName', ''), 'hostUid', c.data->>'ownerId', 'hostPhone', coalesce(p.phone, ''),
         'group', coalesce(g.data->>'name', ''), 'rest', coalesce(c.data->'restaurant'->>'name', ''), 'stage', coalesce(c.data->>'stage', ''),
         'people', (select count(*) from jsonb_each(coalesce(c.data->'members', '{}'::jsonb)) m
                     where coalesce(m.value->>'status', 'in') <> 'out' and jsonb_array_length(coalesce(m.value->'items', '[]'::jsonb)) > 0),
         'value', coalesce((select sum(coalesce((i->>'price')::numeric, 0) * coalesce((i->>'qty')::numeric, 1))
                     from jsonb_each(coalesce(c.data->'members', '{}'::jsonb)) m, jsonb_array_elements(coalesce(m.value->'items', '[]'::jsonb)) i
                     where coalesce(m.value->>'status', 'in') <> 'out'), 0),
         'fee', coalesce((select amount from tq_wallet_tx t where t.cart_id = c.id and t.kind = 'fee'), 0)) o
       from tq_carts c left join tq_persons p on p.uid = c.data->>'ownerId' left join tq_groups g on g.id = c.group_id
       where coalesce(c.data->>'ownerId', '') <> '' and not tq_site_admin(c.data->>'ownerId')
         and not coalesce((c.data->>'solo')::boolean, false) and coalesce(c.data->>'kind', '') <> 'wallet'
       order by coalesce((c.data->>'createdAt')::bigint, c.ms) desc limit 80) x), '[]'::jsonb));
end $$;

-- site admin: the switches
create or replace function tq_wallet_settings(p_token text, p_key text, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) then raise exception 'site admin only'; end if;
  if p_key not in ('charge', 'enforce', 'showUsers') then raise exception 'bad key'; end if;
  insert into tq_settings(key, val) values (p_key, to_jsonb(coalesce(p_on, false))) on conflict (key) do update set val = excluded.val;
end $$;

revoke all on function tq_setting_on(text) from public, anon, authenticated;
grant execute on function tq_wallet_settings(text, text, boolean) to anon, authenticated;
