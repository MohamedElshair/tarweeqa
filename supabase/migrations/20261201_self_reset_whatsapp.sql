-- Tarweeqa — forgot the PIN: the person gets a one-time code on WhatsApp by themselves (no need to ask the admin).
-- (migration self_reset_whatsapp, 2026-12-01)
--
-- * tq_request_reset(phone): makes a 6-digit code valid 15 minutes (the same reset code the admin can give,
--   so tq_login already accepts it and then asks for a new PIN), queues it for WhatsApp and — if the person
--   saved an e-mail — for e-mail too. At most one code a minute and 5 a day per number.
-- * tq_wa: the WhatsApp outbox. The edge function send-wa sends it through the WhatsApp Cloud API
--   (secrets WA_TOKEN, WA_PHONE_ID, WA_TEMPLATE, WA_LANG); it is woken at once and every minute by pg_cron.
-- * The answer never says whether the number has an account.

alter table tq_persons
  add column if not exists reset_ask_at bigint not null default 0,
  add column if not exists reset_asks int not null default 0,
  add column if not exists reset_day text;

create table if not exists tq_wa (
  id bigserial primary key,
  uid text not null,
  phone text not null,          -- international, digits only (20…)
  kind text not null,           -- 'reset'
  code text not null,
  created_at bigint not null default tq_now(),
  sent_at bigint,
  tries int not null default 0,
  error text
);
create index if not exists tq_wa_pending on tq_wa(created_at) where sent_at is null;
alter table tq_wa enable row level security;
revoke all on tq_wa from anon, authenticated;

create or replace function tq_wa_kick() returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  if exists (select 1 from tq_wa where sent_at is null and tries < 3) then
    perform net.http_post(url := 'https://vbylwccpccveazthdpmq.supabase.co/functions/v1/send-wa', body := '{}'::jsonb,
                          headers := '{"Content-Type":"application/json"}'::jsonb, timeout_milliseconds := 20000);
  end if;
end $$;

create or replace function tq_request_reset(p_phone text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare ph text := tq_norm_phone(p_phone); p tq_persons; now_ms bigint := tq_now();
        code text := lpad((floor(random() * 1000000))::int::text, 6, '0');
        today text := to_char(now() at time zone 'Africa/Cairo', 'YYYY-MM-DD'); mail boolean := false;
begin
  if coalesce(ph, '') = '' then return jsonb_build_object('error', 'bad_phone'); end if;
  select * into p from tq_persons where phone = ph for update;
  -- same answer whether or not the number has an account
  if p.uid is null then return jsonb_build_object('ok', true, 'mail', false); end if;
  if p.reset_ask_at > now_ms - 60000 then
    return jsonb_build_object('error', 'wait', 'secs', ceil((p.reset_ask_at + 60000 - now_ms) / 1000.0));
  end if;
  if p.reset_day = today and p.reset_asks >= 5 then return jsonb_build_object('error', 'too_many'); end if;
  update tq_persons set reset_hash = crypt(code, gen_salt('bf', 8)), reset_until = now_ms + 15 * 60000,
         reset_ask_at = now_ms, reset_asks = case when reset_day = today then reset_asks + 1 else 1 end, reset_day = today
   where uid = p.uid;
  -- WhatsApp (phones are kept international: 201xxxxxxxxx)
  insert into tq_wa(uid, phone, kind, code) values (p.uid, ph, 'reset', code);
  perform tq_wa_kick();
  -- e-mail too, when the person saved one
  if nullif(trim(p.data->>'email'), '') is not null then
    perform tq_mail_queue(p.uid, p.phone, 'reset', now_ms::text, 'كود الدخول لترويقة: ' || code, 'كود الدخول المؤقت',
      'الكود بتاعك: <b style="font-size:22px;letter-spacing:4px">' || code || '</b><br>اكتبه مكان الرقم السري، وبعدين اختار رقم سري جديد. الكود شغال 15 دقيقة.',
      'افتح ترويقة', 'https://tarweaqa.com/');
    perform tq_mail_kick();
    mail := true;
  end if;
  return jsonb_build_object('ok', true, 'mail', mail);
end $$;

create or replace function tq_wa_claim(p_limit int default 20)
returns table(id bigint, phone text, kind text, code text)
language plpgsql security definer set search_path = public as $$
begin
  -- a code is good for 15 minutes: no use sending it later
  update tq_wa w set error = coalesce(w.error, 'expired'), sent_at = -1 where w.sent_at is null and w.created_at < tq_now() - 15 * 60000;
  return query
  update tq_wa w set tries = w.tries + 1
   where w.id in (select x.id from tq_wa x where x.sent_at is null and x.tries < 3 order by x.id limit p_limit for update skip locked)
  returning w.id, w.phone, w.kind, w.code;
end $$;
create or replace function tq_wa_done(p_id bigint, p_error text) returns void
language sql security definer set search_path = public as $$
  update tq_wa set sent_at = case when p_error is null then tq_now() else null end, error = p_error where id = p_id
$$;

revoke all on function tq_wa_kick(), tq_wa_claim(int), tq_wa_done(bigint, text) from public, anon, authenticated;
grant execute on function tq_wa_claim(int), tq_wa_done(bigint, text) to service_role;
grant execute on function tq_request_reset(text) to anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'tarweeqa-wa';
select cron.schedule('tarweeqa-wa', '* * * * *', 'select public.tq_wa_kick()');
