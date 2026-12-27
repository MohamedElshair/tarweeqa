-- site admin: add a person (an account by phone) and, if asked, put him on a group order's list as core.
-- A new account gets a one-time sign-in code (24h) the admin sends on WhatsApp; he signs in with phone + code and sets his PIN.
create or replace function tq_admin_add_person(p_token text, p_name text, p_phone text, p_gid text default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare a text := tq_admin_me(p_token); ph text := tq_norm_phone(p_phone); nm text;
        uid text; code text; existing boolean := false; g jsonb;
begin
  if length(coalesce(ph, '')) < 10 then raise exception 'bad phone'; end if;
  select p.uid, p.name into uid, nm from tq_persons p where p.phone = ph;
  if uid is not null then existing := true;
  else
    nm := nullif(trim(p_name), '');
    if nm is null then raise exception 'name required'; end if;
    uid := 'u' || substr(md5(random()::text || clock_timestamp()::text), 1, 20);
    code := lpad((floor(random() * 1000000))::int::text, 6, '0');
    insert into tq_persons(uid, phone, name, data, ms, reset_hash, reset_until)
    values (uid, ph, nm, jsonb_build_object('addedBy', a), tq_now(), crypt(code, gen_salt('bf', 8)), tq_now() + 24 * 3600000);
  end if;
  if p_gid is not null then
    select data into g from tq_groups where id = p_gid;
    if g is null or g ? 'deletedAt' then raise exception 'no group'; end if;
    perform tq_join_do(p_gid, uid, jsonb_build_object('name', nm, 'phone', '0' || substr(ph, 3)));
    update tq_groups set data = jsonb_set(data, array['roster', uid], (data->'roster'->uid) - 'extra'), ms = tq_now() where id = p_gid;
  end if;
  return jsonb_build_object('uid', uid, 'name', nm, 'phone', ph, 'existing', existing, 'code', code, 'until', tq_now() + 24 * 3600000);
end $$;
grant execute on function tq_admin_add_person(text, text, text, text) to anon, authenticated;
