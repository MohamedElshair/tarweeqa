-- Tarweeqa — the site admin adds someone who already has an account straight into a group order (migration admin_add_member, 2026-11-29)
-- Their name and number come from their account; an "invited" row with the same number is replaced by them.
create or replace function tq_admin_add_member(p_token text, p_gid text, p_uid text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_admin_me(p_token); g jsonb; pr record; k text; v jsonb;
begin
  select uid, name, phone into pr from tq_persons where uid = p_uid;
  if pr.uid is null then raise exception 'no person'; end if;
  select data into g from tq_groups where id = p_gid for update;
  if g is null or g ? 'deletedAt' then raise exception 'no group'; end if;
  for k, v in select * from jsonb_each(coalesce(g->'roster', '{}'::jsonb)) loop
    if k <> p_uid and coalesce((v->>'guest')::boolean, false) and v->>'phone' is not null and tq_norm_phone(v->>'phone') = pr.phone then
      g := jsonb_set(g, '{roster}', (g->'roster') - k);
    end if;
  end loop;
  g := jsonb_set(g, array['roster', p_uid], jsonb_strip_nulls(jsonb_build_object('name', pr.name, 'phone', pr.phone, 'joinedAt', tq_now(), 'addedBy', u)), true);
  if not (coalesce(g->'memberUids', '[]'::jsonb) ? p_uid) then g := jsonb_set(g, '{memberUids}', coalesce(g->'memberUids', '[]'::jsonb) || to_jsonb(p_uid)); end if;
  update tq_groups set data = g, ms = tq_now() where id = p_gid;
end $$;
grant execute on function tq_admin_add_member(text, text, text) to anon, authenticated;
