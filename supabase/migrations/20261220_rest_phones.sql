-- ترويقة — a restaurant can have more than one phone number (restaurant.phones; restaurant.phone stays the first one).
-- The daily automatic order's copy of the restaurant carries all of them.
do $$
declare d text := pg_get_functiondef('tq_rest_snapshot(jsonb,text)'::regprocedure);
begin
  if position('''phones''' in d) = 0 then
    d := replace(d, $r$'phone', coalesce(r->>'phone', ''),$r$, $r$'phone', coalesce(r->>'phone', ''), 'phones', coalesce(r->'phones', '[]'::jsonb),$r$);
    if position('''phones''' in d) = 0 then raise exception 'snapshot not patched'; end if;
    execute d;
  end if;
end $$;
