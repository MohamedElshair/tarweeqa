-- Tarweeqa — members' profile pictures for the people lists (migration group_photos, 2026-12-01)
-- The roster keeps only names and phones; pictures live on each person's account. The app asks once per group
-- (and again after someone changes theirs) for { uid: picture } of the group's members who have one.
create or replace function tq_group_photos(p_token text, p_gid text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); g jsonb;
begin
  g := tq_group_for(p_gid, u);
  return coalesce((select jsonb_object_agg(p.uid, p.data->'photo') from tq_persons p
                    where g->'memberUids' ? p.uid and coalesce(p.data->>'photo', '') like 'data:image/%'), '{}'::jsonb);
end $$;
grant execute on function tq_group_photos(text, text) to anon, authenticated;
