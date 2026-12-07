-- ترويقة — dish photos (like the cards in the Talabat menu).
-- The photos are cut out of the import pictures (or picked by an admin) and kept in a public storage bucket;
-- a menu item only keeps the photo's address (item.photo). Uploads go through the menu-vision function
-- (action 'photo'), which checks the group's admin with tq_admin_check and writes with the service key.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dish-photos', 'dish-photos', true, 400000, array['image/jpeg', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = 400000, allowed_mime_types = array['image/jpeg', 'image/webp'];

-- one stored import picture (to cut the dish photos out of it on the review screen)
create or replace function tq_import_image(p_token text, p_id text, p_idx int) returns text
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); j tq_import_jobs; d text;
begin
  select * into j from tq_import_jobs where id = p_id;
  if j.id is null then raise exception 'no job'; end if;
  perform tq_group_for(j.group_id, u, true);
  select data into d from tq_import_images where job_id = p_id and idx = p_idx;
  return d;
end $$;

-- is this token an admin of the group? (raises if not)
create or replace function tq_admin_check(p_token text, p_gid text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform tq_group_for(p_gid, tq_me(p_token), true);
  return true;
end $$;

revoke execute on function tq_import_image(text, text, int), tq_admin_check(text, text) from public;
grant execute on function tq_import_image(text, text, int), tq_admin_check(text, text) to anon, authenticated;

-- an order's copy of the restaurant (daily automatic order) also carries each item's description and photo
do $$
declare d text := pg_get_functiondef('tq_rest_snapshot(jsonb,text)'::regprocedure);
begin
  if position('''photo''' in d) = 0 then
    d := replace(d, $r$'category', coalesce(i->>'category', ''),$r$, $r$'category', coalesce(i->>'category', ''), 'desc', i->'desc', 'photo', i->'photo',$r$);
    if position('''photo''' in d) = 0 then raise exception 'snapshot not patched'; end if;
    execute d;
  end if;
end $$;
