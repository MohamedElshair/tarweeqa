-- Tarweeqa — one person, one entry (migration join_merges_guest, 2026-11-29)
-- When someone added by name + number signs in with that number and opens the link, the "invited" row becomes them:
-- in the group order's list (as before) and now also in every order that is still open or not yet billed, where
-- the invited row's choices move to their account (added to anything they already picked) — no duplicate person.
create or replace function tq_join_group(p_token text, p_gid text, p_entry jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); g jsonb; ph text; k text; v jsonb; gone text[] := '{}'; c record; m jsonb; gm jsonb; um jsonb;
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
  g := jsonb_set(g, array['roster', u], jsonb_strip_nulls(jsonb_build_object('name', p_entry->'name', 'phone', p_entry->'phone', 'joinedAt', p_entry->'joinedAt')), true);
  if not (g->'memberUids' ? u) then g := jsonb_set(g, '{memberUids}', (g->'memberUids') || to_jsonb(u)); end if;
  update tq_groups set data = g, ms = tq_now() where id = p_gid;
  -- open / unbilled orders: the invited row's entry becomes the person's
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
end $$;
grant execute on function tq_join_group(text, text, jsonb) to anon, authenticated;
