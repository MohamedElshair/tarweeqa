-- Tarweeqa — the order waits for whoever is still picking (migration wait_for_pickers, 2026-11-30)
-- When the time is up, someone who already has items in their basket but hasn't pressed "I'm done" may still
-- finish (change items, press done). Nobody new can start. The host ends the wait by closing the order
-- (lockedAt set) — "ready, order now" or "go ahead without them"; reopening / extending clears it.
create or replace function tq_set_member(p_token text, p_gid text, p_cid text, p_key text, p_member jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); c jsonb; h boolean; m jsonb; waiting boolean;
begin
  select cart, host into c, h from tq_cart_for(p_gid, p_cid, u);
  if not h then
    if p_key <> u then raise exception 'only your own order'; end if;
    m := c->'members'->u;
    waiting := m is not null and jsonb_array_length(coalesce(m->'items', '[]'::jsonb)) > 0
               and not coalesce((m->>'done')::boolean, false) and coalesce(m->>'status', 'in') <> 'out'
               and not (c ? 'lockedAt');
    if c->>'stage' <> 'ordering' or (tq_now() >= (c->>'closesAt')::bigint and not waiting) then raise exception 'order is closed'; end if;
  end if;
  update tq_carts set data = tq_apply(c, jsonb_build_object('members.' || p_key, p_member)), ms = tq_now() where id = p_cid;
end $$;
grant execute on function tq_set_member(text, text, text, text, jsonb) to anon, authenticated;
