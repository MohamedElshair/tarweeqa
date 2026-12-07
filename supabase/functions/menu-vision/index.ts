// ترويقة — menu-vision: reads Talabat menu pictures with a vision model (strict JSON), and keeps dish photos.
// Admins only (checked with the app's own sign-in token). Nothing is saved to a menu here.
//
// Jobs (the normal way): POST { token, action: 'run', jobId, meta? } — the pictures were stored with tq_import_put_images.
//   The answer comes at once; the reading goes on in the background, BATCH pieces per run of this function (each run
//   saves its batch into tq_import_jobs.result and starts the next run), so a long menu never hits the time limit and
//   any device can follow the progress. 'run' again on a failed or stalled job goes on from the first batch not read.
// Photos: POST { token, action: 'photo', gid, photos: [dataUrl…] } → { ok, urls } (public storage bucket dish-photos).
// Direct: POST { token, images: [...] } (up to MAX_PIECES) → { ok, items, ... }
//
// The model is chosen by which secret is set in Supabase (Edge Functions → Secrets):
//   GEMINI_API_KEY → Google Gemini (free tier). ANTHROPIC_API_KEY → Claude. MENU_VISION_PROVIDER picks if both.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const GEMINI_MODEL = Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash';
const ANTHROPIC_MODEL = Deno.env.get('ANTHROPIC_MODEL') || 'claude-sonnet-5-5';
const MAX_TOTAL = 15_000_000;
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
- image_box: where this card's FOOD PHOTO is in this piece (the dish picture, usually a rounded square at the side of the card), as [ymin, xmin, ymax, xmax] on a 0-1000 scale of this piece (0,0 = top-left). Tight around the photo only: not the "+" button, not the text, not the card border. null if the card has no photo or its photo is not visible in this piece.

Ignore completely (never output as items or categories): the phone status bar (time, battery, signal), search bars, the restaurant header, ratings and review counts, delivery time and delivery fee, minimum order, "+" / "أضف" / add buttons, quantity steppers, badges like "الأكثر مبيعاً" / "الأكثر طلباً" / "خصم" / "جديد" / percentages, the basket/cart bar ("عرض السلة", "اعرض السلة"), group-order banners, and the category tabs row.
Do not invent items. If no piece has a menu item, return an empty list.`;

const ITEM_PROPS = {
  piece: { type: 'integer', minimum: 1 },
  category_name: { type: ['string', 'null'] },
  item_name: { type: 'string' },
  description: { type: ['string', 'null'] },
  price: { type: ['number', 'null'] },
  confidence_score: { type: 'number', minimum: 0, maximum: 1 },
  image_box: { type: ['array', 'null'], items: { type: 'integer' } },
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
          image_box: { type: 'ARRAY', items: { type: 'INTEGER' }, nullable: true },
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
    signal: AbortSignal.timeout(110000),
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
    signal: AbortSignal.timeout(110000),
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
    image_box: Array.isArray(it.image_box) && it.image_box.length === 4 && it.image_box.every((x: any) => isFinite(Number(x))) ? it.image_box.map((x: any) => Math.max(0, Math.min(1000, Math.round(Number(x))))) : null,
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
// ---------- a job is read in small batches, one batch per run of this function ----------
// The free plan stops a function after ~150 s, so a long menu is never read in one go: each run reads BATCH pieces,
// saves them into the job, then starts the next run itself. A stopped run is picked up again ("run" on a stalled job)
// from the first batch not read yet — nothing read is lost.
const BATCH = 8;
async function getJob(id: string): Promise<any> {
  const r = await fetch(SB_URL() + '/rest/v1/tq_import_jobs?select=id,status,pieces,result,started_ms&id=eq.' + encodeURIComponent(id), { headers: { apikey: SERVICE(), Authorization: 'Bearer ' + SERVICE() } });
  const d = await r.json(); return Array.isArray(d) ? d[0] : null;
}
async function batchImages(id: string, from: number, to: number): Promise<string[]> {
  const r = await fetch(SB_URL() + `/rest/v1/tq_import_images?select=idx,data&order=idx.asc&job_id=eq.${encodeURIComponent(id)}&idx=gte.${from}&idx=lt.${to}`, { headers: { apikey: SERVICE(), Authorization: 'Bearer ' + SERVICE() } });
  const d = await r.json(); return Array.isArray(d) ? d.map((x: any) => x.data) : [];
}
async function readBatch(imgs: Img[]) {
  const P = provider();
  let last: any = null;
  for (let tryN = 0; tryN < 2; tryN++) {
    try {
      const r = P.use === 'gemini' ? await viaGemini(P.gem!, imgs) : await viaClaude(P.ant!, imgs);
      return { ok: true, items: strict(r.out, imgs.length), model: r.model, provider: r.provider };
    } catch (e) {
      last = e;
      const busy = /\b(429|503|RESOURCE_EXHAUSTED|overloaded|rate)/i.test(String((e as Error).message || ''));
      await new Promise(r => setTimeout(r, busy ? 8000 : 1500));
    }
  }
  return { ok: false, detail: String((last as Error)?.message || last).slice(0, 300) };
}
// one run: the first batch not read yet
async function runBatch(id: string) {
  const job = await getJob(id);
  if (!job || job.status !== 'reading') return;
  const R = job.result;
  const b = (R.batches || []).findIndex((x: any) => !x.done);
  if (b < 0) return finish(id, R);
  const from = b * BATCH, to = Math.min(job.pieces, from + BATCH);
  await patchJob(id, { started_ms: Date.now() });   // heartbeat: this batch is being read now
  let res: any;
  try {
    const imgs = toImgs(await batchImages(id, from, to));
    res = imgs && imgs.length ? await readBatch(imgs) : { ok: false, detail: 'noImages' };
  } catch (e) { res = { ok: false, detail: String((e as Error).message || e).slice(0, 300) }; }
  // fresh copy (another run may have touched other batches), then this batch's pages
  const cur = (await getJob(id)) || job;
  if (cur.status !== 'reading') return;
  const R2 = cur.result;
  for (let k = from; k < to; k++) { R2.pages[k] = Object.assign({ page: k + 1 }, R2.meta && R2.meta[k] ? { img: R2.meta[k].img, part: R2.meta[k].part } : {}, res.ok ? { raw: [] } : { error: 'model', detail: res.detail }); }
  if (res.ok) { for (const it of res.items) { const { piece, ...rest } = it; const k = from + piece - 1; if (k < to) R2.pages[k].raw.push(rest); } R2.model = res.model; R2.provider = res.provider; }
  R2.batches[b] = { done: true, ok: !!res.ok };
  R2.read = R2.batches.reduce((a: number, x: any, i: number) => a + (x.done ? Math.min(job.pieces, (i + 1) * BATCH) - i * BATCH : 0), 0);
  await patchJob(id, { result: R2 });
  if (R2.batches.some((x: any) => !x.done)) await nextRun(id);
  else await finish(id, R2);
}
async function finish(id: string, R: any) {
  const ok = (R.pages || []).some((p: any) => p && p.raw);
  if (ok) await patchJob(id, { status: 'done', error: null, review: null, hints: null, result: R });
  else await patchJob(id, { status: 'error', error: ((R.pages || []).find((p: any) => p && p.detail) || {}).detail || 'model', result: R });
}
// the next run of this same function, started from here (answers at once; it works in its own background)
async function nextRun(id: string) {
  try {
    await fetch(SB_URL() + '/functions/v1/menu-vision', {
      method: 'POST', headers: { apikey: SERVICE(), Authorization: 'Bearer ' + SERVICE(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'continue', jobId: id, key: SERVICE() }),
    });
  } catch (e) { console.warn('next run', e); }   // if this fails, the job looks stalled and any device can press "try again"
}
function later(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt && rt.waitUntil) rt.waitUntil(p); else return p;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ ok: false, reason: 'method' }, 405);
  let body: any; try { body = await req.json(); } catch { return json({ ok: false, reason: 'badRequest' }, 400); }
  if (body.action === 'continue') {   // the next batch, started by the previous run (server only)
    if (!body.key || body.key !== SERVICE()) return json({ ok: false, reason: 'adminsOnly' }, 403);
    await later(runBatch(String(body.jobId || '')).catch(e => console.warn(e)));
    return json({ ok: true });
  }
  if (body.action === 'photo') {
    // dish photos (cut out of the import pictures, or picked by hand) → public storage; admins of the group only
    try { await rpcAnon('tq_admin_check', { p_token: String(body.token || ''), p_gid: String(body.gid || '') }); }
    catch (e) { return json({ ok: false, reason: 'adminsOnly', detail: String((e as Error).message) }, 403); }
    const list = Array.isArray(body.photos) ? body.photos.slice(0, 24) : [];
    const gid = String(body.gid).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'g';
    const urls = await Promise.all(list.map(async (u: string) => {
      const m = String(u || '').match(/^data:(image\/(?:jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!m || m[2].length > 520000) return null;
      const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
      const path = `${gid}/${crypto.randomUUID()}.${m[1] === 'image/webp' ? 'webp' : 'jpg'}`;
      const r = await fetch(SB_URL() + '/storage/v1/object/dish-photos/' + path, {
        method: 'POST', headers: { apikey: SERVICE(), Authorization: 'Bearer ' + SERVICE(), 'Content-Type': m[1], 'Cache-Control': 'max-age=31536000' }, body: bytes,
      });
      if (!r.ok) { console.warn('photo upload', r.status, await r.text().catch(() => '')); return null; }
      return SB_URL() + '/storage/v1/object/public/dish-photos/' + path;
    }));
    return json({ ok: true, urls });
  }
  if (body.action === 'run') {
    // a job: checked against the group's admins by the database, then read in the background, batch after batch
    let job: any;
    try { job = await rpcAnon('tq_import_check', { p_token: String(body.token || ''), p_id: String(body.jobId || '') }); }
    catch (e) { return json({ ok: false, reason: 'adminsOnly', detail: String((e as Error).message) }, 403); }
    if (!provider().use) return json({ ok: false, reason: 'noKey' });
    const stalled = job.status === 'reading' && (!job.startedMs || job.now - job.startedMs > 3.5 * 60000);
    if (!['uploading', 'error'].includes(job.status) && !stalled) return json({ ok: true, already: job.status });
    // keep what was read already (a retry goes on from the first batch not read); a new job starts the list
    const n = job.pieces, nb = Math.ceil(n / BATCH);
    let R = job.result && Array.isArray(job.result.batches) && job.result.batches.length === nb ? job.result : null;
    if (R) R.batches = R.batches.map((x: any) => x.done && x.ok ? x : { done: false });
    else R = { pages: Array.from({ length: n }, (_, k) => ({ page: k + 1, pending: true })), batches: Array.from({ length: nb }, () => ({ done: false })), read: 0, t0: Date.now() };
    if (Array.isArray(body.meta) && body.meta.length) R.meta = body.meta;
    for (let k = 0; k < n; k++) if (R.meta && R.meta[k] && R.pages[k]) { R.pages[k].img = R.meta[k].img; R.pages[k].part = R.meta[k].part; }
    if (job.status !== 'reading') R.t0 = R.t0 || Date.now();
    await patchJob(job.id, { status: 'reading', started_ms: Date.now(), error: null, result: R });
    await later(runBatch(job.id).catch(e => console.warn(e)));
    return json({ ok: true, jobId: job.id });
  }

  if (!await isAdmin(String(body.token || ''))) return json({ ok: false, reason: 'adminsOnly' }, 403);

  const list = Array.isArray(body.images) ? body.images : body.image ? [body.image] : [];
  if (!list.length || list.length > MAX_PIECES) return json({ ok: false, reason: 'badImage' });
  const imgs = toImgs(list);
  if (!imgs) return json({ ok: false, reason: 'badImage' });
  if (imgs.reduce((a, im) => a + im.data.length, 0) > MAX_TOTAL) return json({ ok: false, reason: 'tooBig' });
  const P = provider();
  if (!P.use) return json({ ok: false, reason: 'noKey' });
  const t0 = Date.now();
  try {
    const r = P.use === 'gemini' ? await viaGemini(P.gem!, imgs) : await viaClaude(P.ant!, imgs);
    return json({ ok: true, items: strict(r.out, imgs.length), pieces: imgs.length, provider: r.provider, model: r.model, usage: r.usage, ms: Date.now() - t0 });
  } catch (e) {
    return json({ ok: false, reason: 'model', detail: String((e as Error).message || e).slice(0, 400) });
  }
});
