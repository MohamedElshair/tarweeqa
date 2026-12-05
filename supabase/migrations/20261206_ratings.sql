-- Tarweeqa — rating the restaurant after eating (migration ratings, 2026-12-06)
--
-- * tq_ratings: one rating per person per order — stars 1..5, "order from it again?" (yes/no), quick tags
--   (tasty, good amount, …), a 👍/👎 per item they ate, and an optional comment. Only someone who actually ate
--   from that order (had items in it, wasn't out) can rate it, and only once it was ordered.
--   "Not now" stays on the phone; "no thanks" is kept here (skipped = true, no stars) so it isn't asked again.
-- * Ratings are counted per restaurant across the whole site (by tq_name_key of the restaurant's name), so a good
--   restaurant shows its stars to everyone. Comments are shown without names; only the site admin sees who wrote what.

create table if not exists tq_ratings (
  cart_id text not null,
  uid text not null,
  group_id text not null,
  rest_key text not null,
  rest_name text not null,
  stars smallint check (stars between 1 and 5),
  again boolean,
  tags text[] not null default '{}',
  items jsonb not null default '{}'::jsonb,     -- item name → 1 (liked) / -1 (didn't)
  comment text,
  skipped boolean not null default false,
  at bigint not null default tq_now(),
  primary key (cart_id, uid)
);
create index if not exists tq_ratings_rest on tq_ratings(rest_key, at desc);
create index if not exists tq_ratings_uid on tq_ratings(uid, at desc);
alter table tq_ratings enable row level security;
revoke all on tq_ratings from anon, authenticated;

-- rate (or skip) an order I ate from
create or replace function tq_rate(p_token text, p_gid text, p_cid text, p_r jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); d jsonb; m jsonb; st int; sk boolean := coalesce((p_r->>'skipped')::boolean, false);
  tg text[]; its jsonb := '{}'::jsonb; k text; v text;
begin
  perform tq_group_for(p_gid, u);
  select data into d from tq_carts where id = p_cid and group_id = p_gid;
  if d is null then raise exception 'no order'; end if;
  if coalesce(d->>'stage', '') not in ('ordered', 'settled') then raise exception 'tq_rate_not_yet'; end if;
  m := d->'members'->u;
  if m is null or coalesce(m->>'status', 'in') = 'out' or jsonb_array_length(coalesce(m->'items', '[]'::jsonb)) = 0 then
    raise exception 'tq_rate_not_eaten';
  end if;
  st := nullif(coalesce((p_r->>'stars')::int, 0), 0);
  if not sk and (st is null or st < 1 or st > 5) then raise exception 'tq_rate_stars'; end if;
  select coalesce(array_agg(left(x, 40)), '{}') into tg
    from (select jsonb_array_elements_text(coalesce(p_r->'tags', '[]'::jsonb)) x limit 12) s;
  for k, v in select key, value::text from jsonb_each(coalesce(p_r->'items', '{}'::jsonb)) limit 60 loop
    if v in ('1', '-1') then its := its || jsonb_build_object(left(k, 120), v::int); end if;
  end loop;
  insert into tq_ratings(cart_id, uid, group_id, rest_key, rest_name, stars, again, tags, items, comment, skipped, at)
  values (p_cid, u, p_gid, tq_name_key(d->'restaurant'->>'name'), coalesce(d->'restaurant'->>'name', ''),
          case when sk then null else st end,
          case when sk then null else (p_r->>'again')::boolean end,
          case when sk then '{}' else tg end, case when sk then '{}'::jsonb else its end,
          case when sk then null else nullif(left(btrim(coalesce(p_r->>'comment', '')), 500), '') end, sk, tq_now())
  on conflict (cart_id, uid) do update set stars = excluded.stars, again = excluded.again, tags = excluded.tags,
    items = excluded.items, comment = excluded.comment, skipped = excluded.skipped, at = excluded.at;
  return jsonb_build_object('ok', true);
end $$;

-- every restaurant's stars for everyone (no names), and the orders I already rated or skipped
create or replace function tq_ratings_summary(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  return jsonb_build_object(
    'rests', coalesce((select jsonb_agg(x) from (
      select jsonb_build_object(
        'key', r.rest_key,
        'name', (select rest_name from tq_ratings r2 where r2.rest_key = r.rest_key order by at desc limit 1),
        'n', count(*), 'avg', round(avg(r.stars)::numeric, 2),
        'againYes', count(*) filter (where r.again), 'againN', count(r.again),
        'last', max(r.at),
        'stars', jsonb_build_array(count(*) filter (where r.stars = 1), count(*) filter (where r.stars = 2),
                   count(*) filter (where r.stars = 3), count(*) filter (where r.stars = 4), count(*) filter (where r.stars = 5)),
        'tags', coalesce((select jsonb_object_agg(tag, c) from (select tag, count(*) c from tq_ratings r3, unnest(r3.tags) tag
                   where r3.rest_key = r.rest_key and not r3.skipped group by tag) tt), '{}'::jsonb),
        'items', coalesce((select jsonb_object_agg(name, jsonb_build_array(up, down)) from (
                   select e.key name, count(*) filter (where e.value::int = 1) up, count(*) filter (where e.value::int = -1) down
                   from tq_ratings r4, jsonb_each(r4.items) e where r4.rest_key = r.rest_key and not r4.skipped group by e.key) it), '{}'::jsonb),
        'comments', coalesce((select jsonb_agg(jsonb_build_object('s', stars, 't', comment, 'at', at) order by at desc) from (
                   select stars, comment, at from tq_ratings r5 where r5.rest_key = r.rest_key and r5.comment is not null
                   order by at desc limit 6) cm), '[]'::jsonb)
      ) x
      from tq_ratings r where not r.skipped group by r.rest_key) q), '[]'::jsonb),
    'mine', coalesce((select jsonb_object_agg(cart_id, jsonb_build_object('stars', stars, 'skipped', skipped, 'at', at))
                      from tq_ratings where uid = u and at > tq_now() - 60::bigint * 86400000), '{}'::jsonb));
end $$;

-- the site admin: every rating with who wrote it, from which group order, and when
create or replace function tq_ratings_admin(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not tq_site_admin(u) then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('cartId', r.cart_id, 'uid', r.uid, 'name', p.name, 'group', g.data->>'name',
      'key', r.rest_key, 'rest', r.rest_name, 'stars', r.stars, 'again', r.again, 'tags', to_jsonb(r.tags), 'items', r.items,
      'comment', r.comment, 'skipped', r.skipped, 'at', r.at) order by r.at desc)
    from (select * from tq_ratings order by at desc limit 500) r
    left join tq_persons p on p.uid = r.uid left join tq_groups g on g.id = r.group_id), '[]'::jsonb);
end $$;

grant execute on function tq_rate(text, text, text, jsonb), tq_ratings_summary(text), tq_ratings_admin(text) to anon, authenticated;
