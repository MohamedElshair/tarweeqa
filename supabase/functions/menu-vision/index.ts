// ترويقة — menu-vision: step 2 of the menu pipeline.
// One piece of a Talabat menu screenshot in → the menu cards on it out, as strict JSON (no free text).
// Admins only (checked with the app's own sign-in token). Nothing is saved here.
//
// POST { token, image: "data:image/jpeg;base64,…", page, pages }
//   → { ok: true, items: [{ category_name, item_name, description, price, confidence_score }], provider, model, ms }
//   | { ok: false, reason: 'adminsOnly' | 'noKey' | 'badImage' | 'model' , detail? }
//
// The model is chosen by which secret is set in Supabase (Edge Functions → Secrets):
//   GEMINI_API_KEY    → Google Gemini (has a free tier). Model: GEMINI_MODEL (default below).
//   ANTHROPIC_API_KEY → Claude. Model: ANTHROPIC_MODEL (default below).
// If both are set, MENU_VISION_PROVIDER = 'gemini' | 'anthropic' picks one (default: gemini).

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const GEMINI_MODEL = Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash';
const ANTHROPIC_MODEL = Deno.env.get('ANTHROPIC_MODEL') || 'claude-sonnet-5-5';
const MAX_IMAGE = 4_000_000;   // characters of base64

const PROMPT = `You read ONE piece of a screenshot of a restaurant menu in a food-delivery app (Talabat, Egypt). Text is mostly Arabic.
The piece may be cut from a longer screenshot: cards can be cut at the top or bottom edge.

Return every MENU ITEM card visible in this piece, top to bottom, with exactly these fields:
- category_name: the section title printed ABOVE this item IN THIS PIECE (e.g. "ساندوتشات الفول", "الفلافل"). If the item's section title is not visible in this piece (the piece starts in the middle of a section), use null. Never use the row of category tabs/chips at the top of the screen as a section title.
- item_name: the item's name exactly as printed (usually the bold, darker line). Keep Arabic as Arabic. Do not translate, do not add words.
- description: the smaller gray text under the name, exactly as printed, or null if there is none or it is unreadable.
- price: the CURRENT price as a plain number without currency (e.g. 27 or 27.5). If two prices are shown (an old crossed-out one and a new one), use the new one, never the crossed-out one. If the price is not visible in this piece (card cut off), use null.
- confidence_score: a number from 0 to 1: how sure you are that item_name AND price are read exactly right. Use below 0.85 when text is blurry, tiny, partly hidden or cut by the edge.

Ignore completely (never output as items or categories): the phone status bar (time, battery, signal), search bars, the restaurant header, ratings and review counts, delivery time and delivery fee, minimum order, "+" / "أضف" / add buttons, quantity steppers, badges like "الأكثر مبيعاً" / "الأكثر طلباً" / "خصم" / "جديد" / percentages, the basket/cart bar ("عرض السلة", "اعرض السلة"), group-order banners, and the category tabs row.
Do not invent items. If nothing in the piece is a menu item, return an empty list.`;

const ITEM_PROPS = {
  category_name: { type: ['string', 'null'] },
  item_name: { type: 'string' },
  description: { type: ['string', 'null'] },
  price: { type: ['number', 'null'] },
  confidence_score: { type: 'number', minimum: 0, maximum: 1 },
};
const ITEM_KEYS = Object.keys(ITEM_PROPS);
const CLAUDE_SCHEMA = {
  type: 'object',
  properties: { items: { type: 'array', items: { type: 'object', properties: ITEM_PROPS, required: ITEM_KEYS, additionalProperties: false } } },
  required: ['items'], additionalProperties: false,
};
const GEMINI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          category_name: { type: 'STRING', nullable: true },
          item_name: { type: 'STRING' },
          description: { type: 'STRING', nullable: true },
          price: { type: 'NUMBER', nullable: true },
          confidence_score: { type: 'NUMBER' },
        },
        required: ITEM_KEYS,
        propertyOrdering: ITEM_KEYS,
      },
    },
  },
  required: ['items'],
};

async function isAdmin(token: string): Promise<boolean> {
  if (!token || token.length < 16) return false;
  const url = Deno.env.get('SUPABASE_URL')!, key = Deno.env.get('SUPABASE_ANON_KEY')!;
  try {
    const r = await fetch(url + '/rest/v1/rpc/tq_hello', { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_token: token }) });
    const d = await r.json();
    return !!(d && d.person && d.person.isAdmin);
  } catch { return false; }
}

async function viaGemini(key: string, mime: string, data: string, hint: string) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`, {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data } }, { text: PROMPT + hint }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: GEMINI_SCHEMA },
    }),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error('gemini ' + r.status + ': ' + JSON.stringify(d && d.error ? d.error.message : d).slice(0, 300));
  const text = d?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('') || '';
  return { out: JSON.parse(text), usage: d?.usageMetadata || null, model: GEMINI_MODEL, provider: 'gemini' };
}

async function viaClaude(key: string, mime: string, data: string, hint: string) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 8000,
      temperature: 0,
      tools: [{ name: 'menu_items', description: 'Report the menu item cards seen in the screenshot piece.', input_schema: CLAUDE_SCHEMA }],
      tool_choice: { type: 'tool', name: 'menu_items' },   // forced: the answer can only be this JSON
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: mime, data } }, { type: 'text', text: PROMPT + hint }] }],
    }),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error('anthropic ' + r.status + ': ' + JSON.stringify(d && d.error ? d.error.message : d).slice(0, 300));
  const tu = (d?.content || []).find((c: any) => c.type === 'tool_use');
  if (!tu) throw new Error('anthropic: no structured answer');
  return { out: tu.input, usage: d?.usage || null, model: ANTHROPIC_MODEL, provider: 'anthropic' };
}

// keep exactly the five fields, with the right types (the model's JSON is checked, not trusted)
function strict(out: any) {
  const items = Array.isArray(out?.items) ? out.items : [];
  return items.filter((it: any) => it && typeof it === 'object').map((it: any) => ({
    category_name: typeof it.category_name === 'string' && it.category_name.trim() ? it.category_name : null,
    item_name: typeof it.item_name === 'string' ? it.item_name : '',
    description: typeof it.description === 'string' && it.description.trim() ? it.description : null,
    price: typeof it.price === 'number' && isFinite(it.price) ? it.price : (typeof it.price === 'string' && it.price.trim() ? it.price : null),
    confidence_score: Math.max(0, Math.min(1, Number(it.confidence_score) || 0)),
  }));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ ok: false, reason: 'method' }, 405);
  let body: any; try { body = await req.json(); } catch { return json({ ok: false, reason: 'badRequest' }, 400); }
  if (!await isAdmin(String(body.token || ''))) return json({ ok: false, reason: 'adminsOnly' }, 403);

  const m = String(body.image || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m || m[2].length > MAX_IMAGE) return json({ ok: false, reason: 'badImage' });
  const page = Number(body.page) || 0, pages = Number(body.pages) || 0;
  const hint = pages > 1 ? `\n\nThis is piece ${page} of ${pages}, in scroll order.` : '';

  const gem = Deno.env.get('GEMINI_API_KEY'), ant = Deno.env.get('ANTHROPIC_API_KEY');
  const pref = (Deno.env.get('MENU_VISION_PROVIDER') || 'gemini').toLowerCase();
  const use = gem && (pref !== 'anthropic' || !ant) ? 'gemini' : ant ? 'anthropic' : '';
  if (!use) return json({ ok: false, reason: 'noKey' });

  const t0 = Date.now();
  try {
    const r = use === 'gemini' ? await viaGemini(gem!, m[1], m[2], hint) : await viaClaude(ant!, m[1], m[2], hint);
    return json({ ok: true, items: strict(r.out), provider: r.provider, model: r.model, usage: r.usage, ms: Date.now() - t0 });
  } catch (e) {
    return json({ ok: false, reason: 'model', detail: String((e as Error).message || e).slice(0, 400) });
  }
});
