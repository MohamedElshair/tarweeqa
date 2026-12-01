-- Tarweeqa — pick a restaurant that's already on Tarweeqa (migration catalog_pick, 2026-12-01)
-- A group manager (anyone running their own group order) can see the restaurants already on Tarweeqa and copy one
-- into their group: name, menu, prices, phone/links. The copy is theirs — what they change stays in their group;
-- the commission on it is 0 unless the site admin sets it.
create or replace function tq_catalog_list(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  if not exists (select 1 from tq_persons where uid = u) then raise exception 'sign in first'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('key', name_key, 'name', data->'name',
            'items', jsonb_array_length(coalesce(data->'items', '[]'::jsonb)), 'phone', coalesce(data->'phone', '""'::jsonb)) order by data->>'name')
          from tq_catalog where jsonb_array_length(coalesce(data->'items', '[]'::jsonb)) > 0), '[]'::jsonb);
end $$;

create or replace function tq_add_from_catalog(p_token text, p_gid text, p_key text) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); d jsonb; rid text; ex text;
begin
  perform tq_group_for(p_gid, u, true);
  select data into d from tq_catalog where name_key = p_key;
  if d is null then raise exception 'no restaurant'; end if;
  select id into ex from tq_restaurants where group_id = p_gid and not deleted and tq_name_key(data->>'name') = p_key limit 1;
  if ex is not null then return ex; end if;
  rid := tq_new_id();
  d := tq_no_fees(u, d - 'id' - 'groupId') || jsonb_build_object('groupId', p_gid, 'fromCatalog', true, 'addedAt', tq_now());
  insert into tq_restaurants(id, group_id, data, ms) values (rid, p_gid, d, tq_now());
  return rid;
end $$;

grant execute on function tq_catalog_list(text), tq_add_from_catalog(text, text, text) to anon, authenticated;
