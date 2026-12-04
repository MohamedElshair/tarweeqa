-- Menu import as a job kept on the server: started from one device, read in the background,
-- followed, reviewed and saved from any device. Nothing reaches the restaurant's menu until «Confirm and save».

create table if not exists tq_import_jobs (
  id text primary key,
  group_id text not null,
  rest_key text not null,
  rest_name text not null,
  uid text not null,
  status text not null default 'uploading',   -- uploading → reading → done | error ; then saved | cancelled
  pieces int not null default 0,
  result jsonb,                                -- what the model read: { pages: [{ page, img, part, raw: [...] | error }] , provider, model }
  review jsonb,                                -- the review list as edited so far (steps 4–6), shared by every device
  hints jsonb,
  error text,
  started_ms bigint,                           -- when the model reading began (a reading older than a few minutes has stalled)
  created_ms bigint not null,
  ms bigint not null
);
create index if not exists tq_import_jobs_rest on tq_import_jobs (group_id, rest_key, created_ms desc);
alter table tq_import_jobs enable row level security;   -- reached only through the functions below (and the server function)

-- the pictures of a job, kept until it is saved or cancelled so a stalled reading can be retried from any device
create table if not exists tq_import_images (
  job_id text not null references tq_import_jobs(id) on delete cascade,
  idx int not null,
  data text not null,
  primary key (job_id, idx)
);
alter table tq_import_images enable row level security;

create or replace function tq_import_json(j tq_import_jobs) returns jsonb language sql volatile as $$
  select jsonb_build_object('id', j.id, 'gid', j.group_id, 'restName', j.rest_name, 'status', j.status, 'pieces', j.pieces,
    'result', j.result, 'review', j.review, 'hints', j.hints, 'error', j.error, 'startedMs', j.started_ms,
    'createdMs', j.created_ms, 'ms', j.ms, 'now', (extract(epoch from clock_timestamp()) * 1000)::bigint)
$$;

-- start a job (admins of the group). The pictures follow with tq_import_put_images; the server function then reads them.
create or replace function tq_import_create(p_token text, p_gid text, p_rest_name text, p_pieces int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); k text := tq_name_key(p_rest_name); jid text := tq_new_id();
begin
  perform tq_group_for(p_gid, u, true);
  if k = '' then raise exception 'restaurant name required'; end if;
  if coalesce(p_pieces, 0) < 1 or p_pieces > 48 then raise exception 'bad pieces'; end if;
  -- one open import per restaurant: an earlier unfinished one is replaced
  update tq_import_jobs set status = 'cancelled', ms = tq_now() where group_id = p_gid and rest_key = k and status in ('uploading', 'reading', 'done', 'error');
  delete from tq_import_images i using tq_import_jobs j where i.job_id = j.id and j.group_id = p_gid and j.rest_key = k and j.status = 'cancelled';
  insert into tq_import_jobs(id, group_id, rest_key, rest_name, uid, status, pieces, created_ms, ms)
  values (jid, p_gid, k, p_rest_name, u, 'uploading', p_pieces, tq_now(), tq_now());
  return jsonb_build_object('id', jid);
end $$;

-- the pictures, a few at a time (data URLs)
create or replace function tq_import_put_images(p_token text, p_id text, p_from int, p_images jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); j tq_import_jobs; n int := 0; x jsonb;
begin
  select * into j from tq_import_jobs where id = p_id;
  if j.id is null then raise exception 'no job'; end if;
  perform tq_group_for(j.group_id, u, true);
  if j.status <> 'uploading' then raise exception 'job not uploading'; end if;
  for x in select * from jsonb_array_elements(coalesce(p_images, '[]'::jsonb)) loop
    if left(x #>> '{}', 11) <> 'data:image/' or length(x #>> '{}') > 4000000 then raise exception 'bad image'; end if;
    insert into tq_import_images(job_id, idx, data) values (p_id, p_from + n, x #>> '{}')
      on conflict (job_id, idx) do update set data = excluded.data;
    n := n + 1;
  end loop;
  update tq_import_jobs set ms = tq_now() where id = p_id;
  return n;
end $$;

-- the latest import of a restaurant that is not finished with (for any device that opens the restaurant)
create or replace function tq_import_get(p_token text, p_gid text, p_rest_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); j tq_import_jobs;
begin
  perform tq_group_for(p_gid, u, true);
  select * into j from tq_import_jobs where group_id = p_gid and rest_key = tq_name_key(p_rest_name)
    and status in ('uploading', 'reading', 'done', 'error') order by created_ms desc limit 1;
  if j.id is null then return null; end if;
  return tq_import_json(j);
end $$;

-- the review as edited so far; p_ms guards against an older device overwriting newer edits
create or replace function tq_import_review(p_token text, p_id text, p_review jsonb, p_hints jsonb, p_base_ms bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); j tq_import_jobs;
begin
  select * into j from tq_import_jobs where id = p_id;
  if j.id is null then raise exception 'no job'; end if;
  perform tq_group_for(j.group_id, u, true);
  if j.status <> 'done' then raise exception 'job not ready'; end if;
  if p_base_ms is not null and j.review is not null and j.ms > p_base_ms then
    return jsonb_build_object('stale', true, 'job', tq_import_json(j));   -- someone saved newer edits from another device
  end if;
  update tq_import_jobs set review = p_review, hints = coalesce(p_hints, hints), ms = tq_now() where id = p_id returning * into j;
  return jsonb_build_object('job', tq_import_json(j));
end $$;

-- finished with: saved into the menu, or cancelled. The pictures are no longer needed.
create or replace function tq_import_close(p_token text, p_id text, p_status text) returns void
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); j tq_import_jobs;
begin
  if p_status not in ('saved', 'cancelled') then raise exception 'bad status'; end if;
  select * into j from tq_import_jobs where id = p_id;
  if j.id is null then return; end if;
  perform tq_group_for(j.group_id, u, true);
  update tq_import_jobs set status = p_status, ms = tq_now() where id = p_id;
  delete from tq_import_images where job_id = p_id;
end $$;

-- for the server function: may this person run this job? (returns the job; it then works with the service key)
create or replace function tq_import_check(p_token text, p_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare u text := tq_me(p_token); j tq_import_jobs;
begin
  select * into j from tq_import_jobs where id = p_id;
  if j.id is null then raise exception 'no job'; end if;
  perform tq_group_for(j.group_id, u, true);
  return tq_import_json(j);
end $$;

-- old finished jobs are cleared after two weeks
create or replace function tq_import_cleanup() returns void language sql security definer set search_path = public as $$
  delete from tq_import_jobs where ms < tq_now() - 14 * 86400000::bigint and status in ('saved', 'cancelled', 'error');
$$;

revoke all on function tq_import_json(tq_import_jobs), tq_import_cleanup() from public, anon, authenticated;
grant execute on function tq_import_create(text, text, text, int), tq_import_put_images(text, text, int, jsonb), tq_import_get(text, text, text),
  tq_import_review(text, text, jsonb, jsonb, bigint), tq_import_close(text, text, text), tq_import_check(text, text) to anon, authenticated;
