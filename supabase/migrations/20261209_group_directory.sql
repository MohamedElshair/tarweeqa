-- ترويقة — every group order is visible to everyone signed in; only its members order in it.
-- Someone who isn't a member sees the group (name, how many people, who runs it, an order open now) and presses
-- «ask to join»: tq_join_group2 lets in at once whoever the host already put on the list (by account or by number),
-- and leaves a request for the host for anyone else (the host approves or refuses with tq_join_decide).
-- Nothing about the members themselves (names, numbers) is shown here.

create or replace function tq_group_directory(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token);
begin
  return coalesce((select jsonb_agg(x order by x->>'open' is null, x->>'name') from (
    select jsonb_strip_nulls(jsonb_build_object(
      'id', g.id,
      'name', g.data->>'name',
      'n', jsonb_array_length(coalesce(g.data->'memberUids', '[]'::jsonb)),
      'owner', (select p.name from tq_persons p where p.uid = g.data->>'ownerId'),
      'pending', coalesce(g.data->'joinRequests', '{}'::jsonb) ? u,
      'denied', coalesce(g.data->'joinDenied', '{}'::jsonb) ? u,
      'listed', tq_join_allowed(g.data, u),
      'open', (select c.data->'restaurant'->>'name' from tq_carts c
                where c.group_id = g.id and c.data->>'stage' in ('voting', 'ordering')
                  and not coalesce((c.data->>'solo')::boolean, false)
                order by c.ms desc limit 1)
    )) x
    from tq_groups g
    where not (g.data ? 'deletedAt') and not (coalesce(g.data->'memberUids', '[]'::jsonb) ? u)
  ) s), '[]'::jsonb);
end $$;

revoke execute on function tq_group_directory(text) from public;
grant execute on function tq_group_directory(text) to anon, authenticated;
