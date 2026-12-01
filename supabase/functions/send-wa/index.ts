// Tarweeqa — sends the WhatsApp messages waiting in tq_wa (today: the one-time sign-in code for a forgotten PIN).
// Woken by tq_request_reset right away and every minute by pg_cron (tq_wa_kick). Safe to call by anyone:
// it only ever sends what the database already queued, once.
// Uses the WhatsApp Cloud API (Meta) with an approved "Authentication" message template.
// Secrets: WA_TOKEN (required), WA_PHONE_ID (required), WA_TEMPLATE (default "tarweeqa_code"), WA_LANG (default "ar").
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TOKEN = Deno.env.get("WA_TOKEN") || "";
const PHONE_ID = Deno.env.get("WA_PHONE_ID") || "";
const TEMPLATE = Deno.env.get("WA_TEMPLATE") || "tarweeqa_code";
const LANG = Deno.env.get("WA_LANG") || "ar";

async function rpc(name: string, args: Record<string, unknown>) {
  const r = await fetch(`${URL_}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`${name}: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

Deno.serve(async () => {
  if (!TOKEN || !PHONE_ID) return Response.json({ ok: false, reason: "WA_TOKEN / WA_PHONE_ID not set" });
  const batch: { id: number; phone: string; kind: string; code: string }[] = await rpc("tq_wa_claim", { p_limit: 20 });
  let sent = 0;
  for (const m of batch || []) {
    let err: string | null = null;
    try {
      // an authentication template: the code in the body and on the "copy code" button
      const r = await fetch(`https://graph.facebook.com/v21.0/${PHONE_ID}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: m.phone,
          type: "template",
          template: {
            name: TEMPLATE,
            language: { code: LANG },
            components: [
              { type: "body", parameters: [{ type: "text", text: m.code }] },
              { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: m.code }] },
            ],
          },
        }),
      });
      if (!r.ok) err = `${r.status} ${(await r.text()).slice(0, 300)}`;
    } catch (e) {
      err = String(e).slice(0, 300);
    }
    await rpc("tq_wa_done", { p_id: m.id, p_error: err });
    if (!err) sent++;
  }
  return Response.json({ ok: true, sent, of: (batch || []).length });
});
