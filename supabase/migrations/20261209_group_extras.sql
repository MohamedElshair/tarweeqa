-- Core and extra people in a group order.
-- Core: the people the host put on the list by hand (everyone already on a roster stays core).
-- Extra: anyone else who opens the group's link: they get in at once, no approval, marked extra.
-- The host sets how many extras may order each time (group.extraSeats; empty = no limit) and changes it any time.
-- A seat is taken by an extra who has something in the order; once all seats are taken, another extra can't add
-- anything ("the order is full today"). The host can make an extra core (roster.<uid>.extra removed).

create or replace function tq_join_do(p_gid text, u text, p_entry jsonb)
returns void language plpgsql security definer set search_path = public as $$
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
  g := jsonb_set(g, array['roster', u], jsonb_strip_nulls(jsonb_build_object('name', p_entry->'name', 'phone', p_entry->'phone',
         'joinedAt', coalesce(p_entry->'joinedAt', to_jsonb(tq_now())),
         -- extra stays extra until the host makes them core (coming back through the link doesn't change it)
         'extra', case when coalesce((p_entry->>'extra')::boolean, false) or coalesce((g->'roster'->u->>'extra')::boolean, false) then 'true'::jsonb end)), true);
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
end $$;

-- the link lets anyone in at once: on the host's list → core, anyone else → extra
create or replace function tq_join_group2(p_token text, p_gid text, p_entry jsonb)
returns text language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); g jsonb;
begin
  select data into g from tq_groups where id = p_gid for update;
  if g is null or g ? 'deletedAt' then raise exception 'no group'; end if;
  if tq_join_allowed(g, u) then perform tq_join_do(p_gid, u, p_entry - 'extra'); return 'joined'; end if;
  if g ? 'joinDenied' then update tq_groups set data = jsonb_set(data, '{joinDenied}', (data->'joinDenied') - u) where id = p_gid; end if;
  perform tq_join_do(p_gid, u, p_entry || jsonb_build_object('extra', true));
  return 'joined';
end $$;

-- how many extras are ordering in this cart (an extra with something in it), leaving one person out
create or replace function tq_extras_in(g jsonb, c jsonb, p_skip text) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from jsonb_each(coalesce(c->'members', '{}'::jsonb)) m
   where m.key <> coalesce(p_skip, '') and coalesce((g->'roster'->m.key->>'extra')::boolean, false)
     and coalesce(m.value->>'status', 'in') <> 'out' and jsonb_array_length(coalesce(m.value->'items', '[]'::jsonb)) > 0 $$;

create or replace function tq_set_member(p_token text, p_gid text, p_cid text, p_key text, p_member jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); c jsonb; h boolean; m jsonb; waiting boolean; g jsonb; seats int;
begin
  select cart, host into c, h from tq_cart_for(p_gid, p_cid, u);
  if not h then
    if p_key <> u then raise exception 'only your own order'; end if;
    m := c->'members'->u;
    waiting := m is not null and jsonb_array_length(coalesce(m->'items', '[]'::jsonb)) > 0
               and not coalesce((m->>'done')::boolean, false) and coalesce(m->>'status', 'in') <> 'out'
               and not (c ? 'lockedAt');
    if c->>'stage' <> 'ordering' or (tq_now() >= (c->>'closesAt')::bigint and not waiting) then raise exception 'order is closed'; end if;
    -- an extra taking a new seat: only while seats are left
    select data into g from tq_groups where id = p_gid;
    seats := nullif(g->>'extraSeats', '')::int;
    if seats is not null and not coalesce((c->>'solo')::boolean, false)
       and coalesce((g->'roster'->u->>'extra')::boolean, false)
       and jsonb_array_length(coalesce(p_member->'items', '[]'::jsonb)) > 0 and coalesce(p_member->>'status', 'in') <> 'out'
       and not (m is not null and jsonb_array_length(coalesce(m->'items', '[]'::jsonb)) > 0 and coalesce(m->>'status', 'in') <> 'out')
       and tq_extras_in(g, c, u) >= seats then
      raise exception 'tq_full';
    end if;
  end if;
  update tq_carts set data = tq_apply(c, jsonb_build_object('members.' || p_key, p_member)), ms = tq_now() where id = p_cid;
end $$;
