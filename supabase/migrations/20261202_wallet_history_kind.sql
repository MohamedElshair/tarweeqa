-- history lists say which entries are wallet credits (not orders), so the app can keep them out of "my orders"
create or replace function public.tq_my_history(p_token text) returns jsonb
language plpgsql security definer set search_path to 'public' as $function$
declare u text := tq_me(p_token); ph text;
begin
  select phone into ph from tq_persons where uid = u;
  return coalesce((
    with keys as (
      select g.id gid, u k from tq_groups g where g.data->'memberUids' ? u
      union
      select g.id, r.key from tq_groups g, jsonb_each(coalesce(g.data->'roster', '{}'::jsonb)) r(key, val)
      where ph is not null and r.key <> u and coalesce((r.val->>'guest')::boolean, false) and tq_norm_phone(r.val->>'phone') = ph
    )
    select jsonb_agg(jsonb_build_object(
      'gid', c.group_id, 'groupName', g.data->'name', 'groupDeleted', g.data ? 'deletedAt', 'cid', c.id, 'key', k.k,
      'createdAt', c.data->'createdAt', 'closesAt', c.data->'closesAt', 'stage', c.data->'stage', 'kind', c.data->'kind',
      'restaurant', coalesce(c.data->'restaurant'->'name', to_jsonb(''::text)), 'title', c.data->'title',
      'ownerName', c.data->'ownerName', 'ownerPhone', c.data->'ownerPhone', 'payInfo', c.data->'payInfo',
      'member', c.data->'members'->k.k, 'invoice', c.data->'invoices'->k.k, 'payment', c.data->'payments'->k.k,
      'invoiceKey', case when c.data->'invoices' ? k.k then c.data->'invoiceKey' else null end
    ) order by (c.data->>'createdAt')::bigint desc nulls last)
    from keys k join tq_carts c on c.group_id = k.gid join tq_groups g on g.id = k.gid
    where (coalesce(c.data->'members', '{}'::jsonb) ? k.k or coalesce(c.data->'invoices', '{}'::jsonb) ? k.k or coalesce(c.data->'payments', '{}'::jsonb) ? k.k)
      and not (c.data->>'stage' = 'cancelled' and not coalesce(c.data->'invoices', '{}'::jsonb) ? k.k)
  ), '[]'::jsonb);
end $function$;
