-- Joining a group needs the host's OK unless the host already put you on the list
-- (your account, or a guest with your number), you were a member before, or the group is open to its link.

create or replace function public.tq_join_do(p_gid text, u text, p_entry jsonb) returns void
language plpgsql security definer set search_path to 'public' as $function$
declare g jsonb; ph text; k text; v jsonb; gone text[] := '{}'; c record; m jsonb; gm jsonb; um jsonb;
begin
  select data into g from tq_groups where id = p_gid for update;
  if g is null or g ? 'deletedAt' then raise exception 'no group'; end if;
  select phone into ph from tq_persons where uid = u;
  if ph is not null then
    for k, v in select * from jsonb_each(coalesce(g->'roster', '{}'::jsonb)) loop
      if k <> u and coalesce((v->>'guest')::boolean, false) and v->>'phone' is not null and tq_norm_phone(v->>'phone') = ph then
        g := jsonb_set(g, '{roster}', (g->'roster') - k);
        gone := gone || k;
      end if;
    end loop;
  end if;
  g := jsonb_set(g, array['roster', u], jsonb_strip_nulls(jsonb_build_object('name', p_entry->'name', 'phone', p_entry->'phone', 'joinedAt', coalesce(p_entry->'joinedAt', to_jsonb(tq_now())))), true);
  if not (g->'memberUids' ? u) then g := jsonb_set(g, '{memberUids}', (g->'memberUids') || to_jsonb(u)); end if;
  if g ? 'joinRequests' then g := jsonb_set(g, '{joinRequests}', (g->'joinRequests') - u); end if;
  update tq_groups set data = g, ms = tq_now() where id = p_gid;
  if array_length(gone, 1) > 0 then
    for c in select id, data from tq_carts where group_id = p_gid and data->>'stage' in ('voting', 'ordering', 'closed')
             and jsonb_typeof(coalesce(data->'invoices', '{}'::jsonb)) = 'object' and coalesce(data->'invoices', '{}'::jsonb) = '{}'::jsonb for update loop
      m := coalesce(c.data->'members', '{}'::jsonb);
      if not exists (select 1 from unnest(gone) x where m ? x) then continue; end if;
      um := m->u;
      foreach k in array gone loop
        gm := m->k;
        if gm is null then continue; end if;
        if um is null then um := gm || jsonb_build_object('name', p_entry->'name', 'phone', p_entry->'phone', 'guest', false);
        else um := um || jsonb_build_object('items', coalesce(um->'items', '[]'::jsonb) || coalesce(gm->'items', '[]'::jsonb),
                                            'status', case when gm->>'status' = 'in' or um->>'status' = 'in' then 'in' else coalesce(um->>'status', gm->>'status') end);
        end if;
        m := m - k;
      end loop;
      m := jsonb_set(m, array[u], um - 'guest', true);
      update tq_carts set data = jsonb_set(data, '{members}', m), ms = tq_now() where id = c.id;
    end loop;
  end if;
end $function$;
revoke all on function public.tq_join_do(text, text, jsonb) from public, anon, authenticated;

create or replace function public.tq_join_allowed(g jsonb, u text) returns boolean
language plpgsql stable security definer set search_path to 'public' as $function$
declare ph text;
begin
  if tq_site_admin(u) or (g->'memberUids' ? u) or (coalesce(g->'roster', '{}'::jsonb) ? u) or (g->'adminIds' ? u)
     or coalesce((g->>'openJoin')::boolean, false) then return true; end if;
  select phone into ph from tq_persons where uid = u;
  return ph is not null and exists (select 1 from jsonb_each(coalesce(g->'roster', '{}'::jsonb)) r(k, v)
    where v->>'phone' is not null and tq_norm_phone(v->>'phone') = ph);
end $function$;
revoke all on function public.tq_join_allowed(jsonb, text) from public, anon, authenticated;

-- old and new apps: either joins right away, or leaves a request for the host
create or replace function public.tq_join_group(p_token text, p_gid text, p_entry jsonb) returns void
language plpgsql security definer set search_path to 'public' as $function$
begin perform tq_join_group2(p_token, p_gid, p_entry); end $function$;

create or replace function public.tq_join_group2(p_token text, p_gid text, p_entry jsonb) returns text
language plpgsql security definer set search_path to 'public' as $function$
declare u text := tq_me(p_token); g jsonb; ph text;
begin
  select data into g from tq_groups where id = p_gid for update;
  if g is null or g ? 'deletedAt' then raise exception 'no group'; end if;
  if tq_join_allowed(g, u) then perform tq_join_do(p_gid, u, p_entry); return 'joined'; end if;
  select phone into ph from tq_persons where uid = u;
  if g ? 'joinDenied' then g := jsonb_set(g, '{joinDenied}', (g->'joinDenied') - u); end if;
  g := jsonb_set(g, '{joinRequests}', coalesce(g->'joinRequests', '{}'::jsonb)
        || jsonb_build_object(u, jsonb_strip_nulls(jsonb_build_object('name', coalesce(p_entry->>'name', (select name from tq_persons where uid = u)), 'phone', coalesce(ph, p_entry->>'phone'), 'at', tq_now(), 'cid', p_entry->>'cid'))));
  update tq_groups set data = g, ms = tq_now() where id = p_gid;
  return 'pending';
end $function$;

create or replace function public.tq_join_decide(p_token text, p_gid text, p_uid text, p_ok boolean) returns void
language plpgsql security definer set search_path to 'public' as $function$
declare u text := tq_me(p_token); g jsonb; r jsonb;
begin
  g := tq_group_for(p_gid, u, true);
  r := g->'joinRequests'->p_uid;
  if p_ok then
    if r is null and not (g->'memberUids' ? p_uid) then raise exception 'no request'; end if;
    perform tq_join_do(p_gid, p_uid, coalesce(r, '{}'::jsonb) || jsonb_build_object('joinedAt', tq_now()));
  else
    update tq_groups set data = jsonb_set(data, '{joinRequests}', coalesce(data->'joinRequests', '{}'::jsonb) - p_uid)
           || jsonb_build_object('joinDenied', coalesce(data->'joinDenied', '{}'::jsonb) || jsonb_build_object(p_uid, tq_now())), ms = tq_now()
     where id = p_gid;
  end if;
end $function$;

-- someone who isn't a member yet sees whether his request is waiting or was refused
do $$
declare d text;
begin
  select pg_get_functiondef(p.oid) into d from pg_proc p where p.proname = 'tq_bundle';
  if position('''pending''' in d) = 0 then
    d := replace(d, $r$jsonb_build_object('id', p_gid, 'name', g->'name', 'memberUids', g->'memberUids')$r$,
                    $r$jsonb_build_object('id', p_gid, 'name', g->'name', 'memberUids', g->'memberUids', 'pending', coalesce(g->'joinRequests', '{}'::jsonb) ? u, 'denied', coalesce(g->'joinDenied', '{}'::jsonb) ? u)$r$);
    execute d;
  end if;
end $$;
