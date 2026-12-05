-- Tarweeqa — the Tarweeqa wallet and "I want breakfast" (migration tarweeqa_wallet, 2026-12-05)
--
-- * tq_settings: site settings — userFee (Tarweeqa commission per person on an order run by a regular user, default 2 EGP)
--   and debtLimit (what a user may owe Tarweeqa before they can't start a new group order, default 50 EGP).
-- * Orders run by a regular user carry tqFee = userFee per person (the host pays none); the host collects it with the
--   bill and owes it to Tarweeqa. The host can't change it (tq_no_fees already strips tqFee from their edits).
-- * tq_wallet_tx: the wallet between each user and Tarweeqa. + = the user owes Tarweeqa, − = paid / credit.
--   kind 'fee' (one row per order, kept in step with the order by a trigger), 'pay' (status 'reported' by the user,
--   'ok' once the site admin confirms or records it), 'adjust' (site admin).
-- * Starting a new group order is refused while the user owes debtLimit or more (the open one carries on).
-- * tq_lookup_phones: which of these numbers already have an account, and the name it's registered under.

create table if not exists tq_settings (key text primary key, val jsonb not null);
insert into tq_settings(key, val) values ('userFee', '2'::jsonb), ('debtLimit', '50'::jsonb) on conflict (key) do nothing;
alter table tq_settings enable row level security;
revoke all on tq_settings from anon, authenticated;
create or replace function tq_setting_num(p_key text, p_default numeric) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce((select (val #>> '{}')::numeric from tq_settings where key = p_key), p_default) $$;

create table if not exists tq_wallet_tx (
  id bigserial primary key,
  uid text not null,
  at bigint not null default tq_now(),
  kind text not null check (kind in ('fee', 'pay', 'adjust')),
  amount numeric not null,
  status text not null default 'ok' check (status in ('ok', 'reported', 'rejected')),
  cart_id text,
  note text,
  by_uid text
);
create unique index if not exists tq_wallet_tx_fee on tq_wallet_tx(cart_id) where kind = 'fee';
create index if not exists tq_wallet_tx_uid on tq_wallet_tx(uid, at desc);
alter table tq_wallet_tx enable row level security;
revoke all on tq_wallet_tx from anon, authenticated;

-- what a user owes Tarweeqa now (+) or has with it (−)
create or replace function tq_wallet_owed(p_uid text) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(amount), 0) from tq_wallet_tx where uid = p_uid and status = 'ok' $$;

-- the commission of one order, kept in step with it: userFee × people who ordered (not the host), once the order is placed
create or replace function tq_wallet_fee_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare d jsonb := new.data; owner text := d->>'ownerId'; fee numeric := 0; n int := 0;
begin
  if owner is null or tq_site_admin(owner) or coalesce((d->>'solo')::boolean, false) or d->>'kind' = 'wallet' then return new; end if;
  if d->>'stage' in ('ordered', 'settled') then
    select count(*) into n from jsonb_each(coalesce(d->'members', '{}'::jsonb)) m
     where m.key <> owner and coalesce(m.value->>'status', 'in') <> 'out' and jsonb_array_length(coalesce(m.value->'items', '[]'::jsonb)) > 0;
    fee := n * coalesce((d->'tqFee'->>'value')::numeric, 0);
  end if;
  if fee > 0 or exists (select 1 from tq_wallet_tx where cart_id = new.id and kind = 'fee') then
    insert into tq_wallet_tx(uid, kind, amount, cart_id, note)
    values (owner, 'fee', fee, new.id, coalesce(d->'restaurant'->>'name', '') || ' · ' || n || ' × ' || coalesce(d->'tqFee'->>'value', '0'))
    on conflict (cart_id) where kind = 'fee' do update set amount = excluded.amount, note = excluded.note, uid = excluded.uid;
  end if;
  return new;
end $$;
drop trigger if exists tq_carts_wallet_fee on tq_carts;
create trigger tq_carts_wallet_fee after insert or update on tq_carts for each row execute function tq_wallet_fee_sync();

-- orders run by a regular user: the Tarweeqa commission per person, and no new group order past the debt limit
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
    if not tq_site_admin(u) and tq_wallet_owed(u) >= tq_setting_num('debtLimit', 50) then
      raise exception 'tq_debt_limit';
    end if;
    d := p_data - 'id';
  end if;
  if not tq_site_admin(u) then
    d := tq_no_fees(u, d) || jsonb_build_object('hostFee', 0,
           'tqFee', jsonb_build_object('mode', 'fixed', 'value', case when solo then 0 else tq_setting_num('userFee', 2) end),
           'tqFeeLabel', 'رسوم ترويقة');
  end if;
  insert into tq_carts(id, group_id, data, ms)
  values (cid, p_gid, d || jsonb_build_object('groupId', p_gid, 'ownerId', u, 'solo', solo), tq_now());
  return cid;
end $$;

-- my wallet: balance, the limit, my last moves, and where to pay
create or replace function tq_wallet_me(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u text := tq_me(p_token); a tq_persons;
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  select * into a from tq_persons where is_site_admin order by uid limit 1;
  return jsonb_build_object(
    'owed', tq_wallet_owed(u),
    'pending', coalesce((select sum(-amount) from tq_wallet_tx where uid = u and status = 'reported'), 0),
    'limit', tq_setting_num('debtLimit', 50), 'userFee', tq_setting_num('userFee', 2),
    'pay', jsonb_build_object('name', a.name, 'instapay', coalesce(a.data->>'instapay', ''), 'instapayLink', coalesce(a.data->>'instapayLink', '')),
    'tx', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'at', at, 'kind', kind, 'amount', amount, 'status', status, 'note', note) order by at desc)
                    from (select * from tq_wallet_tx where uid = u and (amount <> 0 or kind <> 'fee') order by at desc limit 40) x), '[]'::jsonb));
end $$;

-- "I paid Tarweeqa": a payment waiting for the site admin to confirm
create or replace function tq_wallet_report(p_token text, p_amount numeric, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  if coalesce(p_amount, 0) <= 0 or p_amount > 10000 then raise exception 'bad amount'; end if;
  if (select count(*) from tq_wallet_tx where uid = u and status = 'reported') >= 5 then raise exception 'too many'; end if;
  insert into tq_wallet_tx(uid, kind, amount, status, note, by_uid) values (u, 'pay', -round(p_amount, 2), 'reported', left(coalesce(p_note, ''), 200), u);
end $$;

-- site admin: everyone's wallet (balances, reported payments)
create or replace function tq_wallet_admin(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) then raise exception 'site admin only'; end if;
  return jsonb_build_object(
    'limit', tq_setting_num('debtLimit', 50), 'userFee', tq_setting_num('userFee', 2),
    'people', coalesce((select jsonb_agg(jsonb_build_object('uid', p.uid, 'name', p.name, 'phone', p.phone, 'owed', w.owed, 'fees', w.fees, 'orders', w.orders) order by w.owed desc)
       from (select uid, sum(amount) filter (where status = 'ok') owed, sum(amount) filter (where kind = 'fee') fees, count(*) filter (where kind = 'fee' and amount > 0) orders
               from tq_wallet_tx group by uid) w join tq_persons p on p.uid = w.uid), '[]'::jsonb),
    'reported', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'uid', t.uid, 'name', p.name, 'amount', -t.amount, 'at', t.at, 'note', t.note) order by t.at)
       from tq_wallet_tx t join tq_persons p on p.uid = t.uid where t.status = 'reported'), '[]'::jsonb));
end $$;

-- site admin: confirm / reject a reported payment, or record one (cash, InstaPay, taken with a breakfast order) / an adjustment
create or replace function tq_wallet_admin_act(p_token text, p_act text, p_tx bigint, p_uid text, p_amount numeric, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) then raise exception 'site admin only'; end if;
  if p_act = 'confirm' then update tq_wallet_tx set status = 'ok', by_uid = u where id = p_tx and status = 'reported';
  elsif p_act = 'reject' then update tq_wallet_tx set status = 'rejected', by_uid = u where id = p_tx and status = 'reported';
  elsif p_act = 'pay' then
    if coalesce(p_amount, 0) <= 0 then raise exception 'bad amount'; end if;
    insert into tq_wallet_tx(uid, kind, amount, note, by_uid) values (p_uid, 'pay', -round(p_amount, 2), left(coalesce(p_note, ''), 200), u);
  elsif p_act = 'adjust' then
    if coalesce(p_amount, 0) = 0 then raise exception 'bad amount'; end if;
    insert into tq_wallet_tx(uid, kind, amount, note, by_uid) values (p_uid, 'adjust', round(p_amount, 2), left(coalesce(p_note, ''), 200), u);
  else raise exception 'bad act'; end if;
end $$;

-- adding people: which numbers already have an account, and the name they registered with (the name everyone sees)
create or replace function tq_lookup_phones(p_token text, p_phones jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  if jsonb_array_length(coalesce(p_phones, '[]'::jsonb)) > 100 then raise exception 'too many'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('phone', x.ph, 'uid', p.uid, 'name', p.name))
    from (select distinct tq_norm_phone(v #>> '{}') ph from jsonb_array_elements(p_phones) v) x join tq_persons p on p.phone = x.ph), '[]'::jsonb);
end $$;

revoke all on function tq_wallet_fee_sync(), tq_wallet_owed(text), tq_setting_num(text, numeric) from public, anon, authenticated;
grant execute on function tq_wallet_me(text), tq_wallet_report(text, numeric, text), tq_wallet_admin(text),
  tq_wallet_admin_act(text, text, bigint, text, numeric, text), tq_lookup_phones(text, jsonb) to anon, authenticated;
