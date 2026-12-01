-- Forgot PIN: until a WhatsApp number is connected (Meta Cloud API), the code goes by e-mail only.
-- To turn WhatsApp on later: put back the tq_wa insert + tq_wa_kick() (see 20261201_self_reset_whatsapp.sql).
create or replace function tq_request_reset(p_phone text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare ph text := tq_norm_phone(p_phone); p tq_persons; now_ms bigint := tq_now();
        code text := lpad((floor(random() * 1000000))::int::text, 6, '0');
        today text := to_char(now() at time zone 'Africa/Cairo', 'YYYY-MM-DD');
begin
  if coalesce(ph, '') = '' then return jsonb_build_object('error', 'bad_phone'); end if;
  select * into p from tq_persons where phone = ph for update;
  -- no account and no e-mail look the same: nothing can be sent
  if p.uid is null or nullif(trim(p.data->>'email'), '') is null then return jsonb_build_object('ok', true, 'mail', false); end if;
  if p.reset_ask_at > now_ms - 60000 then
    return jsonb_build_object('error', 'wait', 'secs', ceil((p.reset_ask_at + 60000 - now_ms) / 1000.0));
  end if;
  if p.reset_day = today and p.reset_asks >= 5 then return jsonb_build_object('error', 'too_many'); end if;
  update tq_persons set reset_hash = crypt(code, gen_salt('bf', 8)), reset_until = now_ms + 15 * 60000,
         reset_ask_at = now_ms, reset_asks = case when reset_day = today then reset_asks + 1 else 1 end, reset_day = today
   where uid = p.uid;
  perform tq_mail_queue(p.uid, p.phone, 'reset', now_ms::text, 'كود الدخول لترويقة: ' || code, 'كود الدخول المؤقت',
    'الكود بتاعك: <b style="font-size:22px;letter-spacing:4px">' || code || '</b><br>اكتبه مكان الرقم السري، وبعدين اختار رقم سري جديد. الكود شغال 15 دقيقة.',
    'افتح ترويقة', 'https://tarweaqa.com/');
  perform tq_mail_kick();
  return jsonb_build_object('ok', true, 'mail', true);
end $$;
grant execute on function tq_request_reset(text) to anon, authenticated;
