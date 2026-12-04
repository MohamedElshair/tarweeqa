// ترويقة — menu-vision: step 2 of the menu pipeline.
// All the pieces of a Talabat menu (screenshots, long ones cut in order) in ONE request → the menu cards out,
// as strict JSON (no free text). One request per menu keeps it inside free-tier daily limits.
// Admins only (checked with the app's own sign-in token). Nothing is saved here.
//
// POST { token, images: ["data:image/jpeg;base64,…", …] }   (up to MAX_PIECES, in scroll order; or { image } for one)
//   → { ok: true, items: [{ piece, category_name, item_name, description, price, confidence_score }], provider, model, ms }
//   | { ok: false, reason: 'adminsOnly' | 'noKey' | 'badImage' | 'model' , detail? }
//
// The model is chosen by which secret is set in Supabase (Edge Functions → Secrets):
//   GEMINI_API_KEY    → Google Gemini (has a free tier). Model: GEMINI_MODEL (default below).
//   ANTHROPIC_API_KEY → Claude. Model: ANTHROPIC_MODEL (default below).
// If both are set, MENU_VISION_PROVIDER = 'gemini' | 'anthropic' picks one (default: gemini).
//
// Jobs (the normal way): POST { token, action: 'run', jobId, meta? } — the pictures were stored with tq_import_put_images.
//   The answer comes at once ({ ok: true }); the reading goes on here in the background and its result is written
//   into tq_import_jobs, so any device can follow it, and the phone can be put away. 'run' again retries a failed
//   or stalled job (its pictures are kept until the job is saved or cancelled).

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const GEMINI_MODEL = Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash';
const ANTHROPIC_MODEL = Deno.env.get('ANTHROPIC_MODEL') || 'claude-sonnet-5-5';
const MAX_TOTAL = 15_000_000;   // characters of base64, all pieces together
const MAX_PIECES = 16;

const PROMPT = `You read pieces of screenshots of ONE restaurant menu in a food-delivery app (Talabat, Egypt). Text is mostly Arabic.
The pieces are numbered (Piece 1, Piece 2, …) and given in scroll order, top of the menu first. Neighbouring pieces overlap,
so the same card can appear at the bottom of one piece and the top of the next: report it in EACH piece where its name is visible.
Cards can be cut at the top or bottom edge of a piece.

Go piece by piece. For every MENU ITEM card visible in a piece, top to bottom, return exactly these fields:
- piece: the number of the piece the card is in.
- category_name: the section title printed ABOVE this item IN THE SAME PIECE (e.g. "ساندوتشات الفول", "الفلافل"). If the item's section title is not visible in that piece (the piece starts in the middle of a section), use null — do not carry titles over from other pieces. Never use the row of category tabs/chips at the top of the screen as a section title.
- item_name: the item's name exactly as printed (usually the bold, darker line). Keep Arabic as Arabic. Do not translate, do not add words.
- description: the smaller gray text under the name, exactly as printed, or null if there is none or it is unreadable.
- price: the CURRENT price as a plain number without currency (e.g. 27 or 27.5). If two prices are shown (an old crossed-out one and a new one), use the new one, never the crossed-out one. If the price is not visible in that piece (card cut off), use null.
- confidence_score: a number from 0 to 1: how sure you are that item_name AND price are read exactly right. Use below 0.85 when text is blurry, tiny, partly hidden or cut by the edge.

Ignore completely (never output as items or categories): the phone status bar (time, battery, signal), search bars, the restaurant header, ratings and review counts, delivery time and delivery fee, minimum order, "+" / "أضف" / add buttons, quantity steppers, badges like "الأكثر مبيعاً" / "الأكثر طلباً" / "خصم" / "جديد" / percentages, the basket/cart bar ("عرض السلة", "اعرض السلة"), group-order banners, and the category tabs row.
Do not invent items. If no piece has a menu item, return an empty list.`;

const ITEM_PROPS = {
  piece: { type: 'integer', minimum: 1 },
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
          piece: { type: 'INTEGER' },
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

type Img = { mime: string; data: string };
async function viaGemini(key: string, imgs: Img[]) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`, {
    method: 'POST',
    signal: AbortSignal.timeout(140000),
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: PROMPT }, ...imgs.flatMap((im, i) => [{ text: `Piece ${i + 1} of ${imgs.length}:` }, { inline_data: { mime_type: im.mime, data: im.data } }])] }],
      generationConfig: { temperature: 0, maxOutputTokens: 32768, responseMimeType: 'application/json', responseSchema: GEMINI_SCHEMA },
    }),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error('gemini ' + r.status + ': ' + JSON.stringify(d && d.error ? d.error.message : d).slice(0, 300));
  const text = d?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('') || '';
  return { out: JSON.parse(text), usage: d?.usageMetadata || null, model: GEMINI_MODEL, provider: 'gemini' };
}

async function viaClaude(key: string, imgs: Img[]) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(140000),
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 16000,
      temperature: 0,
      tools: [{ name: 'menu_items', description: 'Report the menu item cards seen in the screenshot piece.', input_schema: CLAUDE_SCHEMA }],
      tool_choice: { type: 'tool', name: 'menu_items' },   // forced: the answer can only be this JSON
      messages: [{ role: 'user', content: [...imgs.flatMap((im, i) => [{ type: 'text', text: `Piece ${i + 1} of ${imgs.length}:` }, { type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } }]), { type: 'text', text: PROMPT }] }],
    }),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error('anthropic ' + r.status + ': ' + JSON.stringify(d && d.error ? d.error.message : d).slice(0, 300));
  const tu = (d?.content || []).find((c: any) => c.type === 'tool_use');
  if (!tu) throw new Error('anthropic: no structured answer');
  return { out: tu.input, usage: d?.usage || null, model: ANTHROPIC_MODEL, provider: 'anthropic' };
}

// keep exactly the five fields, with the right types (the model's JSON is checked, not trusted)
function strict(out: any, pieces: number) {
  const items = Array.isArray(out?.items) ? out.items : [];
  return items.filter((it: any) => it && typeof it === 'object').map((it: any) => ({
    piece: Math.max(1, Math.min(pieces, Math.round(Number(it.piece)) || 1)),
    category_name: typeof it.category_name === 'string' && it.category_name.trim() ? it.category_name : null,
    item_name: typeof it.item_name === 'string' ? it.item_name : '',
    description: typeof it.description === 'string' && it.description.trim() ? it.description : null,
    price: typeof it.price === 'number' && isFinite(it.price) ? it.price : (typeof it.price === 'string' && it.price.trim() ? it.price : null),
    confidence_score: Math.max(0, Math.min(1, Number(it.confidence_score) || 0)),
  }));
}

// ---------- jobs ----------
const SB_URL = () => Deno.env.get('SUPABASE_URL')!;
const SERVICE = () => Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
async function rpcAnon(fn: string, args: unknown) {
  const key = Deno.env.get('SUPABASE_ANON_KEY')!;
  const r = await fetch(SB_URL() + '/rest/v1/rpc/' + fn, { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error((d && (d.message || d.hint)) || 'rpc ' + r.status);
  return d;
}
async function patchJob(id: string, fields: Record<string, unknown>) {
  await fetch(SB_URL() + '/rest/v1/tq_import_jobs?id=eq.' + encodeURIComponent(id), {
    method: 'PATCH', headers: { apikey: SERVICE(), Authorization: 'Bearer ' + SERVICE(), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(Object.assign({ ms: Date.now() }, fields)),
  });
}
async function jobImages(id: string): Promise<string[]> {
  const r = await fetch(SB_URL() + '/rest/v1/tq_import_images?select=idx,data&order=idx.asc&job_id=eq.' + encodeURIComponent(id), { headers: { apikey: SERVICE(), Authorization: 'Bearer ' + SERVICE() } });
  const d = await r.json();
  return Array.isArray(d) ? d.map((x: any) => x.data) : [];
}
function provider() {
  const gem = Deno.env.get('GEMINI_API_KEY'), ant = Deno.env.get('ANTHROPIC_API_KEY');
  const pref = (Deno.env.get('MENU_VISION_PROVIDER') || 'gemini').toLowerCase();
  const use = gem && (pref !== 'anthropic' || !ant) ? 'gemini' : ant ? 'anthropic' : '';
  return { use, gem, ant };
}
function toImgs(list: string[]): Img[] | null {
  const out: Img[] = [];
  for (const u of list) { const m = String(u || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/); if (!m) return null; out.push({ mime: m[1], data: m[2] }); }
  return out;
}
async function readAll(imgs: Img[]) {
  const P = provider();
  // up to MAX_PIECES pieces per request; two requests at a time at most (free tiers count requests per minute)
  const batches: number[][] = [];
  for (let i = 0; i < imgs.length; i++) { const b = batches[batches.length - 1]; if (!b || b.length >= MAX_PIECES || b.reduce((a, k) => a + imgs[k].data.length, 0) + imgs[i].data.length > MAX_TOTAL) batches.push([i]); else b.push(i); }
  const pages: any[] = imgs.map((_, i) => ({ page: i + 1, raw: [] as any[] }));
  let model = '', prov = '';
  const one = async (batch: number[]) => {
    let last: any = null;
    for (let tryN = 0; tryN < 3; tryN++) {
      try {
        const sub = batch.map(k => imgs[k]);
        const r = P.use === 'gemini' ? await viaGemini(P.gem!, sub) : await viaClaude(P.ant!, sub);
        model = r.model; prov = r.provider;
        for (const it of strict(r.out, sub.length)) { const { piece, ...rest } = it; pages[batch[piece - 1]].raw.push(rest); }
        return;
      } catch (e) {
        last = e;
        const busy = /\b(429|503|RESOURCE_EXHAUSTED|overloaded|rate)/i.test(String((e as Error).message || ''));
        await new Promise(r => setTimeout(r, busy ? 12000 * (tryN + 1) : 2000));
      }
    }
    for (const k of batch) { pages[k].error = 'model'; pages[k].detail = String((last as Error)?.message || last).slice(0, 300); }
  };
  for (let i = 0; i < batches.length; i += 2) await Promise.all(batches.slice(i, i + 2).map(one));
  return { pages, model, provider: prov };
}
async function runJob(id: string, meta: any[]) {
  try {
    const list = await jobImages(id);
    const imgs = toImgs(list);
    if (!imgs || !imgs.length) { await patchJob(id, { status: 'error', error: 'noImages' }); return; }
    const r = await readAll(imgs);
    r.pages.forEach((p, i) => { const m = meta && meta[i]; if (m) { p.img = m.img; p.part = m.part; } });
    const failed = r.pages.filter(p => p.error).length;
    if (failed === r.pages.length) await patchJob(id, { status: 'error', error: r.pages[0].detail || 'model', result: { pages: r.pages, model: r.model, provider: r.provider } });
    else await patchJob(id, { status: 'done', error: null, review: null, hints: null, result: { pages: r.pages, model: r.model, provider: r.provider } });
  } catch (e) {
    await patchJob(id, { status: 'error', error: String((e as Error).message || e).slice(0, 300) });
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ ok: false, reason: 'method' }, 405);
  let body: any; try { body = await req.json(); } catch { return json({ ok: false, reason: 'badRequest' }, 400); }
  if (body.action === 'run') {
    // a job: checked against the group's admins by the database, then read in the background
    let job: any;
    try { job = await rpcAnon('tq_import_check', { p_token: String(body.token || ''), p_id: String(body.jobId || '') }); }
    catch (e) { return json({ ok: false, reason: 'adminsOnly', detail: String((e as Error).message) }, 403); }
    if (!provider().use) return json({ ok: false, reason: 'noKey' });
    const stalled = job.status === 'reading' && (!job.startedMs || job.now - job.startedMs > 4 * 60000);
    if (!['uploading', 'error'].includes(job.status) && !stalled) return json({ ok: true, already: job.status });
    await patchJob(job.id, { status: 'reading', started_ms: Date.now(), error: null });
    const work = runJob(job.id, Array.isArray(body.meta) ? body.meta : []);
    // keep working after the answer has gone (the phone may close the page now)
    const rt = (globalThis as any).EdgeRuntime;
    if (rt && rt.waitUntil) rt.waitUntil(work); else await work;
    return json({ ok: true, jobId: job.id });
  }

  if (!await isAdmin(String(body.token || ''))) return json({ ok: false, reason: 'adminsOnly' }, 403);

  const list = Array.isArray(body.images) ? body.images : body.image ? [body.image] : [];
  if (!list.length || list.length > MAX_PIECES) return json({ ok: false, reason: 'badImage' });
  const imgs: Img[] = [];
  for (const u of list) {
    const m = String(u || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return json({ ok: false, reason: 'badImage' });
    imgs.push({ mime: m[1], data: m[2] });
  }
  if (imgs.reduce((a, im) => a + im.data.length, 0) > MAX_TOTAL) return json({ ok: false, reason: 'tooBig' });

  const gem = Deno.env.get('GEMINI_API_KEY'), ant = Deno.env.get('ANTHROPIC_API_KEY');
  const pref = (Deno.env.get('MENU_VISION_PROVIDER') || 'gemini').toLowerCase();
  const use = gem && (pref !== 'anthropic' || !ant) ? 'gemini' : ant ? 'anthropic' : '';
  if (!use) return json({ ok: false, reason: 'noKey' });

  const t0 = Date.now();
  try {
    const r = use === 'gemini' ? await viaGemini(gem!, imgs) : await viaClaude(ant!, imgs);
    return json({ ok: true, items: strict(r.out, imgs.length), pieces: imgs.length, provider: r.provider, model: r.model, usage: r.usage, ms: Date.now() - t0 });
  } catch (e) {
    return json({ ok: false, reason: 'model', detail: String((e as Error).message || e).slice(0, 400) });
  }
});
