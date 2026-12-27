/* ترويقة — الواجهة (UI, v2) */
(function () {
  'use strict';

  const CFG = window.TARWEEQA_CONFIG || {};
  const I18N = window.TARWEEQA_I18N;
  const C = window.TarweeqaCore;
  const { LocalStore, CloudStore, SupaStore, rid, LS, clone } = window.TarweeqaStore;

  const S = {
    lang: LS.get('tarweeqa.lang') || 'ar',
    intro: LS.get('tarweeqa.introSeen') ? null : 0,   // first run: three short cards on the home screen (null = not shown)
    aggNames: LS.get('tarweeqa.aggNames') === '1',   // names under each line of the order list (off: the list reads clean)
    theme: LS.get('tarweeqa.theme') || 'auto',
    store: null, profile: null,
    gid: null, group: null, groups: [], restaurants: [], carts: [],
    route: { name: 'home' },
    draft: null, menuQuery: '', restQuery: '', actFor: null, sel: [],
    payMethod: {}, confirmKey: null, dirty: false, booted: false, fatal: null,
    pending: null,   // {gid, cid} from an invite / cart link
    history: {},     // restaurant name → price history rows
    rlist: {},       // restaurant name → saved receipts (no pictures)
    rview: null,     // the receipt open in the viewer
    sendQ: null,     // { cartId, keys, i } — sending invoices one by one
    invoiceView: null, // standalone invoice page data
    pl: null           // Google Maps search: { for: 'rest' | 'dp', q, busy, results, nearby }
  };
  const PL = window.TarweeqaPlaces;

  /* ---------- helpers ---------- */
  const $ = (sel, el) => (el || document).querySelector(sel);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  function t(key, vars) {
    let s = (I18N[S.lang] && I18N[S.lang][key]);
    if (s == null) s = I18N.ar[key];
    if (s == null) s = key;
    if (vars) for (const k of Object.keys(vars)) s = s.split('{' + k + '}').join(vars[k]);
    return s;
  }
  // the tab title; while a statement is being printed it stays the PDF's file name
  const setTitle = v => { document.title = S.printTitle || v; };
  const cur = () => (CFG.currency || {})[S.lang] || (S.lang === 'ar' ? 'ج.م' : 'EGP');
  const money = n => C.fmtMoney(n) + ' ' + cur();
  const comma = () => (S.lang === 'ar' ? '، ' : ', ');
  const loc = () => (S.lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB');
  const fmtTime = ms => new Date(ms).toLocaleTimeString(loc(), { hour: 'numeric', minute: '2-digit' });
  // remember which profile sections are open, so a re-render does not fold them back
  const openSet = k => (S.openSets || {})[k] ? ' open' : '';
  document.addEventListener('toggle', e => {
    const d = e.target; if (!d || !d.dataset || !d.dataset.set) return;
    S.openSets = Object.assign({}, S.openSets, { [d.dataset.set]: d.open });
  }, true);
  // which day an order is from, so orders from the same restaurant can be told apart: "Sat 28 Nov · 9:05 AM" (with "today"/"yesterday")
  const fmtDay = ms => {
    if (!ms) return '';
    const d = Math.floor((startOfDay(Date.now()) - startOfDay(ms)) / 86400000);
    const day = new Date(ms).toLocaleDateString(loc(), { weekday: 'long', day: 'numeric', month: 'long' });
    return (d === 0 ? t('today') + ' · ' : d === 1 ? t('yesterday') + ' · ' : '') + day + ' · ' + fmtTime(ms);
  };
  const fmtDate = ms => new Date(ms).toLocaleDateString(loc(), { weekday: 'long', day: 'numeric', month: 'long' });
  function fmtAgo(ms) {
    if (!ms) return t('never');
    const d = Math.floor((startOfDay(Date.now()) - startOfDay(ms)) / 86400000);
    if (d <= 0) return t('today');
    if (d === 1) return t('yesterday');
    return t('daysAgo', { n: d });
  }
  function startOfDay(ms) { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); }
  const isLocal = () => S.store && S.store.mode === 'local';
  const me = () => S.store.uid();
  const initial = n => (String(n || '?').trim()[0] || '?').toUpperCase();

  function fmtLeft(ms) {
    if (ms <= 0) return '0 ' + t('minShort');
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    if (h > 0) return h + t('hourShort') + ' ' + m + t('minShort');
    if (m >= 5) return m + ' ' + t('minShort');
    return m + ':' + String(sec).padStart(2, '0');
  }

  /* stage of an order as people see it */
  /* time's up but the order waits for whoever already has items and hasn't pressed "I'm done" (until the host closes it) */
  function stillPicking(c) {
    if (!c || c.stage !== 'ordering' || c.lockedAt) return [];
    return Object.keys(c.members || {}).filter(k => { const m = c.members[k] || {}; return k !== c.ownerId && (m.items || []).length && !m.done && m.status !== 'out'; });   // the host can always edit his own
  }
  const inGrace = (c, k) => !!c && c.stage === 'ordering' && !c.lockedAt && Date.now() >= c.closesAt && stillPicking(c).includes(k);
  function stageOf(c) {
    if (!c) return 'closed';
    // once the order was placed with the restaurant it stays placed (a later time change can't send it back)
    if ((c.stage === 'ordering' || c.stage === 'closed' || c.stage === 'voting') && C.num(c.orderedAt) > 0) return 'ordered';
    if (c.stage === 'ordering' && Date.now() >= c.closesAt) return 'closed';
    return c.stage;
  }
  const isOpenStage = st => st === 'voting' || st === 'ordering';
  const isActive = c => ['voting', 'ordering', 'closed'].includes(stageOf(c));
  const isHost = c => c && (c.ownerId === me() || isAdmin());
  // the site admin (the person who runs Tarweeqa) manages everything; members only order
  const person = () => (S.store && S.store.person) || null;
  const isSiteAdmin = () => !isLocal() && !!(person() && person().isAdmin);
  const isAdmin = () => isSiteAdmin() || !!(S.group && (S.group.adminIds || []).includes(me()));
  const isOwner = () => !!(S.group && S.group.ownerId === me());
  const ADMIN_ROUTES = ['newOrder', 'restaurants', 'restaurant'];   // members only order: these screens are for admins
  const needsPin = () => !isLocal() && !!person() && (!person().hasPin || person().mustSetPin);
  const cartById = id => S.carts.find(c => c.id === id) || moneyCarts().find(c => c.id === id) || null;
  const isTestPhone = p => String(p || '').replace(/\D/g, '') === String(CFG.testPhone || '123456');
  // open orders I should still act on: the group's order(s) and my own solo order, newest first
  const openForMe = () => S.carts.filter(c => (stageOf(c) === 'ordering' || inGrace(c, me())) && (!c.solo || c.ownerId === me()) && people(c)[me()]).sort((a, b) => b.createdAt - a.createdAt);
  // the one order the sticky reminder is about: picked nothing yet, or picked but never pressed "I'm done"
  function nagCart() {
    return openForMe().find(c => ['none', 'picking'].includes(personStatus(c, me())) && !seatFull(c, me())) || null;
  }

  // someone who manages this group order but doesn't order in it (e.g. the admin who made it)
  const notOrdering = uid => !!(S.group && (S.group.notOrdering || []).includes(uid));
  /* everyone in the group, plus anyone who joined this order */
  function people(c) {
    const out = {};
    const roster = (S.group && S.group.roster) || {};
    if (c && c.solo) { if (roster[c.ownerId]) out[c.ownerId] = Object.assign({ key: c.ownerId }, roster[c.ownerId]); else out[c.ownerId] = { key: c.ownerId, name: c.ownerName, phone: c.ownerPhone }; }
    // an extra (came in through the link) counts in an order only once he's in it — he isn't "waiting" on days he doesn't order
    else for (const k of Object.keys(roster)) if ((!notOrdering(k) && !(c && roster[k].extra && k !== me())) || (c && c.members && c.members[k])) out[k] = Object.assign({ key: k }, roster[k]);
    if (c) for (const k of Object.keys(c.members || {})) out[k] = Object.assign({ key: k }, out[k] || {}, { name: c.members[k].name || (out[k] || {}).name, phone: (out[k] && !out[k].guest && out[k].phone) || c.members[k].phone || (out[k] || {}).phone, guest: c.members[k].guest || (out[k] || {}).guest });
    // one person, one row: an "invited" row whose number belongs to someone with an account is that person — show only the account
    // (keep it only while it still holds choices of its own, so nothing he picked disappears)
    const accPh = new Set(Object.values(out).filter(p => !p.guest && p.phone).map(p => C.normPhone(p.phone)));
    for (const k of Object.keys(out)) {
      const p = out[k];
      if (p.guest && p.phone && accPh.has(C.normPhone(p.phone)) && !(c && c.members && c.members[k] && (c.members[k].items || []).length)) delete out[k];
    }
    return out;
  }
  // host, collecting step: at a glance who finished, who's still choosing, who hasn't started, who's out
  function doneBoard(c) {
    const ppl = people(c), keys = Object.keys(ppl);
    if (!keys.length) return '';
    const groups = { done: [], picking: [], none: [], out: [] };
    for (const k of keys) groups[personStatus(c, k)].push(k);
    const nm = k => (ppl[k].name || ((c.members || {})[k] || {}).name || (ppl[k].phone ? localPhone(ppl[k].phone) : '—')) + (k === me() ? ' ' + t('youTag') : '');
    const st0 = stageOf(c), canAct = !billed(c) && (st0 === 'ordering' || st0 === 'closed');
    // the ones still to order: a tap opens WhatsApp with a reminder to that person
    const rmMsg = k => t(personStatus(c, k) === 'none' ? 'msgRemindNone' : 'msgRemindPicking', { name: ppl[k].name, rest: c.restaurant.name, time: fmtTime(c.closesAt), left: leftTok(c.closesAt), link: cartLink(c) });
    const chip = (k, st) => canAct && (st === 'none' || st === 'picking') && k !== me() && ppl[k].phone
      ? `<a class="db-name db-rm" href="${esc(waLink(ppl[k].phone, rmMsg(k)))}" target="_blank" rel="noopener" title="${esc(t('remind'))}">🔔 ${esc(nm(k))}</a>`
      : `<span class="db-name">${esc(nm(k))}</span>`;
    const row = (st, icon, label) => groups[st].length ? `<div class="db-row db-${st}">
        <p class="db-head"><span>${icon} ${esc(label)}</span><b class="tnum">${groups[st].length}</b></p>
        <div class="db-names">${groups[st].map(k => chip(k, st)).join('')}</div></div>` : '';
    const waitingN = groups.none.concat(groups.picking).filter(k => k !== me()).length;
    return `<section class="done-board" aria-label="${esc(t('dbTitle'))}">
      <div class="db-top"><strong>${esc(t('dbTitle'))}</strong><span class="db-count tnum">${esc(t('dbCount', { d: groups.done.length, n: keys.length - groups.out.length }))}</span></div>
      ${row('done', '✅', t('dbDone'))}${row('picking', '✏️', t('dbPicking'))}${row('none', '⏳', t('dbNone'))}${row('out', '🚫', t('dbOut'))}
      ${canAct ? `<div class="btn-row tight db-acts">
        <button class="secondary" data-act="dbAdd">➕ ${esc(t('dbAdd'))}</button>
      </div>${waitingN ? `<p class="muted small-text">${esc(t('dbTapHint'))}</p>` : ''}` : ''}
    </section>`;
  }
  function personStatus(c, key) {
    const m = (c.members || {})[key];
    if (!m) return 'none';
    if (m.status === 'out') return 'out';
    if (m.done) return 'done';
    // added by the host (or a guest who hasn't signed in): "hasn't answered" until they pick something or open it themselves
    if ((m.added || m.guest) && !C.memberSubtotal(m) && !(m.items || []).length) return 'none';
    return (m.status === 'in' || C.memberSubtotal(m) > 0) ? 'picking' : 'none';
  }

  // "time left" in a WhatsApp message is worked out when the button is tapped (not when the screen was drawn)
  const leftTok = ms => '[[L:' + ms + ']]';
  function leftText(ms) {
    const mins = Math.ceil((ms - Date.now()) / 60000);
    if (mins <= 0) return t('leftNone');
    if (mins < 60) return t('leftMin', { m: mins });
    const h = Math.floor(mins / 60), m = mins % 60;
    return m ? t('leftHM', { h, m }) : t('leftH', { h });
  }
  const fillLeft = str => String(str).replace(/%5B%5BL%3A(\d+)%5D%5D/g, (_, ms) => encodeURIComponent(leftText(+ms))).replace(/\[\[L:(\d+)\]\]/g, (_, ms) => leftText(+ms));
  function waLink(phone, text) {
    const p = (isLocal() || !phone) ? '' : C.waPhone(phone, CFG.defaultCountryCode || '20');
    return 'https://wa.me/' + p + '?text=' + encodeURIComponent(text);
  }
  function baseUrl() {
    return (location.origin && location.origin !== 'null') ? location.origin + location.pathname : '';
  }
  const groupLink = gid => baseUrl() + '?g=' + encodeURIComponent(gid);
  const cartLink = c => baseUrl() + '?g=' + encodeURIComponent(c.groupId || S.gid) + '&c=' + encodeURIComponent(c.id);

  let toastTimer = null;
  function toast(msg, kind) {
    const el = $('#toast'); if (!el) return;
    el.textContent = msg; el.dataset.kind = kind || ''; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast(t('copied')); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch (e2) { }
      ta.remove(); toast(ok ? t('copied') : t('copyFail'), ok ? '' : 'warn');
    }
  }
  const errMsg = e => /tq_full/.test(String(e && (e.message || e))) ? t('fullToday') : t('errWrite');
  async function guard(p) {
    try { return await p; } catch (e) { console.warn(e); toast(errMsg(e), 'warn'); return null; }
  }
  // for calls that return nothing: true when it worked
  async function guardOk(p) {
    try { await p; return true; } catch (e) { console.warn(e); toast(errMsg(e), 'warn'); return false; }
  }

  /* money between people: pairs[host][person] (see core.js) */
  // money follows the person across group orders: this group's orders plus placed orders from the others (wallets, unpaid shares)
  // and a person who ordered as an invited guest before making an account is the same person (matched by mobile number)
  let _mc = null, _mcKey = '';
  function moneyCarts() {
    const ext = (S.store && S.store.extCarts && S.gid) ? S.store.extCarts(S.gid) : [];
    const al = Object.assign({}, (S.store && S.store.aliases && S.gid) ? S.store.aliases(S.gid) : {}, localAliases());
    const key = S.carts.concat(S.walletCarts || []).map(c => c.id + ':' + (c._v || '') + ':' + JSON.stringify([c.stage, c.payments, c.members && Object.keys(c.members)])).join('|') + '#' + ext.length + '#' + JSON.stringify(al);
    if (key === _mcKey && _mc) return _mc;
    const own = S.carts.concat(S.walletCarts || []);
    const have = new Set(own.map(c => c.id));
    let all = own.concat(ext.filter(c => !have.has(c.id)));
    if (Object.keys(al).length) all = all.map(c => remapKeys(c, al));
    _mc = all; _mcKey = key;
    return all;
  }
  // guests whose number is now an account in this group order (also works without the server's list)
  function localAliases() {
    const roster = (S.group && S.group.roster) || {};
    const acc = {};
    for (const [k, r] of Object.entries(roster)) if (!r.guest && r.phone && !/^g_/.test(k)) acc[C.normPhone(r.phone)] = k;
    const out = {};
    for (const c of S.carts) for (const [k, m] of Object.entries(c.members || {})) if (/^g_/.test(k) && m.phone && acc[C.normPhone(m.phone)]) out[k] = acc[C.normPhone(m.phone)];
    return out;
  }
  function remapKeys(c, al) {
    const hit = o => o && Object.keys(o).some(k => al[k]);
    if (!hit(c.members) && !hit(c.payments) && !hit(c.invoices)) return c;
    const x = Object.assign({}, c);
    const mv = (o, merge) => { const r = {}; for (const [k, v] of Object.entries(o || {})) { const to = al[k] || k; r[to] = r[to] ? merge(r[to], v) : v; } return r; };
    x.members = mv(c.members, (a, b) => Object.assign({}, a, { items: (a.items || []).concat(b.items || []), status: a.status === 'in' || b.status === 'in' ? 'in' : a.status }));
    x.payments = mv(c.payments, (a, b) => Object.assign({}, a, { amount: C.num(a.amount) + C.num(b.amount) }));
    if (c.invoices) x.invoices = mv(c.invoices, (a, b) => a);
    if (c.shared) x.shared = c.shared.map(s => Object.assign({}, s, { keys: (s.keys || []).map(k => al[k] || k) }));
    return x;
  }
  let _pairs = null, _pairsKey = '';
  function pairs() {
    const all = moneyCarts();
    const k = all.length + ':' + all.map(c => c.id + (c._v || '')).join(',') + JSON.stringify(all.map(c => [c.stage, c.payments, c.charges, c.roundUp]));
    if (k !== _pairsKey) { _pairs = C.balances(all); _pairsKey = k; }
    return _pairs;
  }
  // restaurant logo (small picture kept with the restaurant); falls back to the first letter
  function logoOf(x) {
    if (!x) return '';
    if (x.logo) return x.logo;
    if (x.restaurant && x.restaurant.logo) return x.restaurant.logo;
    const r = x.restaurantId && S.restaurants.find(y => y.id === x.restaurantId);
    return (r && r.logo) || '';
  }
  const restLogo = (x, name, cls) => { const l = logoOf(x); return `<span class="rlogo${cls ? ' ' + cls : ''}" aria-hidden="true">${l ? `<img src="${esc(l)}" alt="">` : esc(initial(name || ''))}</span>`; };
  function prevFor(c) { return C.prevFor(moneyCarts(), c); }
  // the bill of one order, with old debts added and debts already moved to a later bill marked as carried
  // WhatsApp goes to the number the person has now (his account / the group's list), not a number copied into an old order entry
  function billFor(c) {
    const b = C.computeBill(c, prevFor(c), { carried: C.carriedKeys(moneyCarts(), c) });
    const ppl = people(c);
    for (const r of b.rows || []) { const p = ppl[r.key]; if (p && p.phone) r.phone = p.phone; }
    return b;
  }
  function prevItemsFor(c, key) { const d = C.prevDetail(moneyCarts(), c); return d[key] || []; }
  const prevItemTxt = x => (x.rest || t('order')) + ' — ' + fmtDate(x.at);

  /* ---------- rendering ---------- */
  let renderQueued = false;
  let pressing = false, pressT = 0;   // set by the pointer listeners below
  // someone is in the phone's gallery/camera choosing a file: don't redraw (that would drop the upload button and the picture)
  let picking = 0;
  // the intro cards turn with a swipe (right-to-left page in Arabic: the next card comes from the left)
  { let sx = null, sy = 0;
    document.addEventListener('touchstart', e => { const el = e.target.closest && e.target.closest('.intro'); sx = el ? e.touches[0].clientX : null; sy = el ? e.touches[0].clientY : 0; }, { passive: true });
    document.addEventListener('touchend', e => {
      if (sx == null || S.intro == null) return;
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
      if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
      const fwd = (document.documentElement.dir === 'rtl') ? dx > 0 : dx < 0;
      const n = S.intro + (fwd ? 1 : -1);
      if (n < 0 || n > 2) return;
      S.intro = n; render(true);
    }, { passive: true });
  }
  document.addEventListener('click', e => {
    const inp = e.target && e.target.closest && e.target.closest('input[type=file]'); if (!inp) return;
    picking = Date.now();
    const done = () => { picking = 0; setTimeout(() => { if (S.dirty) render(); }, 50); };
    // the picture comes straight to this button, even if the page was redrawn meanwhile
    inp.addEventListener('change', ev => { const fn = changes[inp.dataset.change]; inp._handled = true; done(); if (fn && !document.body.contains(inp)) fn(inp); }, { once: true });
    inp.addEventListener('cancel', done, { once: true });
  }, true);
  document.addEventListener('input', ev => { const el = ev.target; if (el && el.id && el.id.startsWith('lamt_')) (S.lamt = S.lamt || {})[el.id.slice(5)] = el.value;
    if (el && (el.id === 'walAmt' || el.id === 'walNote')) { S.wal = S.wal || {}; S.wal[el.id === 'walAmt' ? 'amt' : 'note'] = el.value; if (el.id === 'walAmt') { clearTimeout(S._walT); S._walT = setTimeout(() => { const b = document.querySelector('[data-act=walSave]'); if (b) b.disabled = !(C.num(el.value) > 0); }, 50); } } }, true);
  /* Redraw by patching: only the parts of the page that changed are touched. Replacing the whole page on every tap made the
     phone lay out and re-shape all the Arabic text again each time (slow, and taps got lost while it worked). */
  function morphInto(root, html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    // removing a focused field fires "blur" → "change", whose handler may redraw while this one is still running:
    // that redraw waits for this one to finish
    if (S._morphing) { S._morphAgain = true; return; }
    S._morphing = true;
    try { morphChildren(root, tpl.content); }
    finally { S._morphing = false; }
    if (S._morphAgain) { S._morphAgain = false; scheduleRender(); }
  }
  function sameKind(a, b) {
    if (a.nodeType !== b.nodeType) return false;
    if (a.nodeType !== 1) return true;
    return a.tagName === b.tagName && (a.id || '') === (b.id || '') && (a.getAttribute('data-k') || a.getAttribute('data-key') || '') === (b.getAttribute('data-k') || b.getAttribute('data-key') || '');
  }
  function morphChildren(from, to) {
    let f = from.firstChild, n = to.firstChild;
    while (n) {
      const next = n.nextSibling;
      if (!f) { from.appendChild(n); n = next; continue; }
      if (sameKind(f, n)) { morphNode(f, n); f = f.nextSibling; n = next; continue; }
      // one node removed here: drop it and match the next one
      const nf = f.nextSibling;
      if (nf && sameKind(nf, n) && !sameKind(f, next || {})) { const gone = f; f = nf; if (gone.parentNode === from) from.removeChild(gone); continue; }
      from.insertBefore(n, f); n = next;
    }
    while (f) { const x = f.nextSibling; if (f.parentNode === from) from.removeChild(f); f = x; }
  }
  function morphNode(f, n) {
    if (f.nodeType !== 1) { if (f.nodeValue !== n.nodeValue) f.nodeValue = n.nodeValue; return; }
    if (f.isEqualNode(n)) { syncFormProps(f, n); return; }
    const tag = f.tagName;
    // attributes
    for (const a of Array.from(f.attributes)) {
      if (!n.hasAttribute(a.name) && !(tag === 'DETAILS' && a.name === 'open')) f.removeAttribute(a.name);
    }
    for (const a of Array.from(n.attributes)) if (f.getAttribute(a.name) !== a.value) f.setAttribute(a.name, a.value);
    const want = tag === 'SELECT' ? (n.querySelector('option[selected]') || n.querySelector('option')) : null;
    const wantVal = want ? want.value : null;
    if (tag === 'TEXTAREA') { if (f.value !== n.value) f.value = n.value; f.defaultValue = n.defaultValue; return; }
    morphChildren(f, n);
    if (tag === 'SELECT' && wantVal != null && f.value !== wantVal) f.value = wantVal;
    syncFormProps(f, n);
  }
  function syncFormProps(f, n) {
    if (f.tagName !== 'INPUT') return;
    if (f.type === 'checkbox' || f.type === 'radio') { const c = n.hasAttribute('checked'); if (f.checked !== c) f.checked = c; }
    else if (f.type !== 'file' && f !== document.activeElement) { const v = n.getAttribute('value') || ''; if (f.value !== v) f.value = v; }
  }
  function render(force) {
    const app = $('#app');
    if (!force && picking && Date.now() - picking < 180000) { S.dirty = true; return; }
    const ae = document.activeElement;
    if (!force && ae && app.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && !['checkbox', 'radio', 'button'].includes(ae.type)) {
      S.dirty = true; return;
    }
    // a finger/mouse is pressing something: drawing the page now would swallow that tap. Draw right after it.
    if (!force && pressing) { S.dirty = true; return; }
    S.dirty = false; S._drawnAt = Date.now();
    document.documentElement.lang = S.lang;
    document.documentElement.dir = S.lang === 'ar' ? 'rtl' : 'ltr';
    setTitle(t('appName'));
    // keep open sections open: a redraw (new data, a tap) must not fold what the person just opened
    const openKeys = new Set(), seen = {};
    const dkey = d => { if (d.dataset.set) return 's:' + d.dataset.set; const sm = d.querySelector(':scope > summary'); const k = (sm ? sm.textContent.trim() : '') + '|' + (d.className || ''); seen[k] = (seen[k] || 0) + 1; return 'a:' + k + '#' + seen[k]; };
    const sameRoute = S.lastRouteKey === JSON.stringify(S.route);
    if (sameRoute) app.querySelectorAll('details').forEach(d => { const k = dkey(d); if (d.open) openKeys.add(k); });
    S.lastRouteKey = JSON.stringify(S.route);
    morphInto(app, view());
    if (openKeys.size) { for (const k in seen) delete seen[k]; app.querySelectorAll('details').forEach(d => { if (!d.open && openKeys.has(dkey(d))) d.open = true; }); }
    tick();
    vxThumbs();
    { const sb = document.querySelector('.steps.host'); document.documentElement.style.setProperty('--stick2', sb ? sb.offsetHeight + 'px' : '0px');
      const oc = document.querySelector('.cat-tabs .chip-btn.on'); if (oc) centerChip(oc); spyCats(); }
    { const on = document.querySelector('.tabs .tab.on'), bar = on && on.parentElement;   // keep the open tab visible in the tab bar
      if (on && bar.scrollWidth > bar.clientWidth) bar.scrollLeft += on.getBoundingClientRect().left - bar.getBoundingClientRect().left - (bar.clientWidth - on.clientWidth) / 2; }
    // a question waiting for the person (same order as last time? / old balance): bring it into view on opening the order
    if (S.route.name === 'cart') { const rc = cartById(S.route.id); if (rc && !rc.ext && isHost(rc)) setTimeout(() => refreshStaleInvoices(cartById(S.route.id)), 400); }
    // the order follows the restaurant's current charges until it's billed (an order opened before a change catches up here)
    if (S.route.name === 'cart') { const rc = cartById(S.route.id), rr = rc && S.restaurants.find(x => x.id === rc.restaurantId);
      if (rc && rr && isHost(rc) && feesOpen(rc) && !rc.feesOwn) { const ne = snapshotOf(rr, rc.source).estimate, sk = rc.id + JSON.stringify(ne);
        if (!sameFees(ne, rc.estimate) && S.feeSync !== sk) { S.feeSync = sk; applyRestFees(rc, rr); } } }
    if (S.route.name === 'cart' && S.askScroll && document.querySelector('.repeat-ask, .debt-ask')) {
      S.askScroll = false;
      setTimeout(() => { const a = document.querySelector('.repeat-ask, .debt-ask'); if (a) a.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 250);
    }
    if (S.route.name === 'restaurant' && S.draft && document.querySelector('.save-bar')) {
      // the "as it was" copy is taken once the page is on screen, so untouched fields never count as changes
      if (S.draftBase == null) { syncDraft(); S.draftBase = draftSig(); }
      applyEdSearch(); saveBarState();
    }
  }
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }
  /* ---------- a refresh keeps you where you were ----------
     The page you are on (and, in the restaurant editor, the restaurant with any changes not saved yet, and how far
     you had scrolled) is kept in this browser tab only. Reloading the tab brings you back there instead of home. */
  const PLACE_KEY = 'tarweeqa.place';
  function keepPlace() {
    try {
      if (!S.gid || !S.route || !S.route.name) return;
      const route = JSON.parse(JSON.stringify(S.route));
      const out = { gid: S.gid, route, y: Math.round(window.scrollY || 0), at: Date.now() };
      if (route.name === 'restaurant' && S.draft) {
        if (document.querySelector('[data-draft]')) syncDraft();
        out.draft = S.draft; out.base = S.draftBase;
      }
      sessionStorage.setItem(PLACE_KEY, JSON.stringify(out));
    } catch (e) { }
  }
  function restorePlace(gid) {
    let p = null;
    try { p = JSON.parse(sessionStorage.getItem(PLACE_KEY) || 'null'); } catch (e) { }
    if (!p || p.gid !== gid || !p.route || !p.route.name || p.route.name === 'home') return false;
    if (Date.now() - (p.at || 0) > 12 * 3600e3) return false;   // an old tab from yesterday starts fresh
    const r = p.route;
    if (r.name === 'restaurant') {
      if (!p.draft) return false;
      S.draft = draftOpen(p.draft); S.draftBase = p.base == null ? null : p.base;
      S.edQuery = ''; S.savedFlash = false; S.ocr = null; S.pl = null; S.placeEdit = false;
      if (S.draft.name) { loadHistory(S.draft.name, true); loadReceipts(S.draft.name); }
    }
    const { name, ...extra } = r;
    go(name, extra);
    if (name === 'restaurant') jobLoad();
    // back to the same spot once the page has its data (it can grow as lists load)
    if (p.y > 0) {
      let touched = false;
      const stop = () => { touched = true; };
      ['touchstart', 'wheel', 'keydown'].forEach(ev => window.addEventListener(ev, stop, { once: true, passive: true }));
      for (const ms of [60, 500, 1500]) setTimeout(() => { if (!touched && S.route.name === name && window.scrollY < p.y - 40) window.scrollTo(0, p.y); }, ms);
    }
    return true;
  }
  ['pagehide', 'visibilitychange'].forEach(ev => window.addEventListener(ev, () => { if (ev === 'pagehide' || document.visibilityState === 'hidden') keepPlace(); }));
  document.addEventListener('scroll', () => { clearTimeout(S._placeT); S._placeT = setTimeout(keepPlace, 400); }, { passive: true });

  function go(name, extra) {
    if (S.printTitle) { S.printTitle = null; setTitle(t('appName')); }
    if (name !== 'home' && name !== 'cart') S.linkOpen = null;
    S.askScroll = name === 'cart';
    S.route = Object.assign({ name }, extra || {});
    S.confirmKey = null;
    S.menuOpen = false;
    if (name !== 'cart') S.actFor = null;
    if (!isLocal()) {
      try {
        let url = location.pathname;
        if (name === 'admin') url = '?admin';
        else if (name === 'cart' && S.gid) url = '?g=' + encodeURIComponent(S.gid) + '&c=' + encodeURIComponent(extra.id);
        else if (S.gid) url = '?g=' + encodeURIComponent(S.gid);
        history.replaceState(null, '', url);
      } catch (e) { }
    }
    render(true);
    window.scrollTo(0, 0);
    keepPlace();
    if (name === 'profile') loadMyOrders();
    if (name === 'admin') loadAdmin();
    if (name === 'money') loadLedger();
  }

  /* ---------- views ---------- */
  function adoptPayLink() {
    if (!S.profile || S.profile.instapayLink || !S.carts || !S.carts.length) return;
    const c = S.carts.filter(x => x.ownerId === me() && x.payInfo && x.payInfo.instapayLink).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!c) return;
    S.profile = Object.assign({}, S.profile, { instapay: S.profile.instapay || c.payInfo.instapay || '', instapayLink: c.payInfo.instapayLink });
    if (isLocal()) S.store.saveProfile(S.profile); else LS.set('tarweeqa.profile', S.profile);
    if (S.store.saveProfileRemote) S.store.saveProfileRemote(S.profile.name, { instapay: S.profile.instapay, instapayLink: S.profile.instapayLink, wallet: S.profile.wallet || '' }).catch(() => { });
  }
  function view() {
    if (S.invoiceView) return viewInvoice();
    adoptPayLink();
    if (S.fatal) return `<main class="page"><section class="panel"><h2>${esc(t('errFirebase'))}</h2><p class="muted mono">${esc(S.fatal)}</p></section></main>`;
    if (!S.booted) return `<div class="boot">${esc(t('appName'))}</div>`;
    if (isLocal() ? (!S.profile || !S.profile.name) : !person()) return viewWelcome();
    if (needsPin()) return viewSetPin();
    if (S.route.name === 'quick') return S.gid && S.group ? shell(`${back('home')}${viewQuick()}`) : `<main class="page">${back('home')}${viewQuick()}</main>`;
    if (!S.gid || !S.group) {
      if (S.route.name === 'admin' && isSiteAdmin()) return `<main class="page">${back('home')}${viewAdmin()}</main>`;
      return (S.route.name === 'profile' && !isLocal()) ? `<main class="page">${back('home')}${viewProfile()}</main>` : viewStart();
    }
    if (S.route.name === 'admin' && !isSiteAdmin()) S.route = { name: 'home' };
    if (ADMIN_ROUTES.includes(S.route.name) && !isAdmin()) S.route = { name: 'home' };
    const r = S.route.name;
    const body = ({
      home: viewHome, newOrder: viewNewOrder, cart: viewCart, restaurants: viewRestaurants,
      restaurant: viewRestaurantEdit, money: viewMoney, statement: viewStatement, group: viewGroup, profile: viewProfile, admin: viewAdmin
    }[r] || viewHome)();
    return shell(body) + receiptModal() + optSheet() + basketSheet() + todaySheet();
  }

  // section chips follow the scroll: the section just under the chips row is the highlighted chip (it stays put across redraws)
  function centerChip(chip) {
    const bar = chip.parentElement; if (!bar) return;
    bar.scrollLeft += chip.getBoundingClientRect().left - bar.getBoundingClientRect().left - (bar.clientWidth - chip.offsetWidth) / 2;
  }
  function spyCats() {
    const nav = document.querySelector('.cat-tabs'); if (!nav) return;
    const chips = nav.querySelectorAll('.chip-btn'); if (!chips.length) return;
    if (Date.now() < (S.catLockUntil || 0)) return;   // a tap on a chip is scrolling there: don't flip through the sections on the way
    const line = nav.getBoundingClientRect().bottom + 70;   // a section whose heading is just under the chips is the one being read
    let cur = chips[0];
    for (const b of chips) { const g = document.getElementById(b.dataset.target); if (g && g.getBoundingClientRect().top <= line) cur = b; }
    S.catOn = cur.dataset.target;
    if (!cur.classList.contains('on')) { chips.forEach(b => b.classList.toggle('on', b === cur)); centerChip(cur); }
  }
  let spyT = 0;
  window.addEventListener('scroll', () => {
    if (spyT) return;
    spyT = setTimeout(() => { spyT = 0; spyCats(); }, 80);
  }, { passive: true });

  // «back to the top»: shows once the page is scrolled down a screen
  function toTopState() {
    let b = document.getElementById('to-top');
    if (!b) {
      b = document.createElement('button');
      b.id = 'to-top'; b.className = 'to-top'; b.type = 'button'; b.hidden = true;
      b.setAttribute('aria-label', t('toTop')); b.title = t('toTop'); b.textContent = '↑';
      b.addEventListener('click', () => { const fast = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches; window.scrollTo({ top: 0, behavior: fast ? 'auto' : 'smooth' }); });
      document.body.appendChild(b);
    }
    b.setAttribute('aria-label', t('toTop')); b.title = t('toTop');
    b.hidden = window.scrollY < Math.max(500, window.innerHeight * 0.8);
  }
  window.addEventListener('scroll', () => { if (!S._ttT) S._ttT = requestAnimationFrame(() => { S._ttT = 0; toTopState(); }); }, { passive: true });
  function shell(body) {
    const demo = isLocal();
    let acting = '';
    if (demo) {
      const ppl = S.store.people();
      acting = `<label class="acting"><span>${esc(t('actingAs'))}</span>
        <select id="acting" data-change="acting">${Object.keys(ppl).map(uid => `<option value="${esc(uid)}"${uid === me() ? ' selected' : ''}>${esc(ppl[uid].name)}</option>`).join('')}</select></label>`;
    }
    const r = S.route.name;
    // the same three places for everyone: today's order, the group orders, my money. Everything else is in the avatar menu.
    const tab = (k, icon, label, extra) => `<button class="nav-btn${(r === k || (k === 'home' && ['cart', 'newOrder'].includes(r))) ? ' on' : ''}" data-act="nav" data-to="${k}">${icon}<span>${esc(label)}</span>${extra || ''}</button>`;
    const pend = pendingForMe().length;
    const owes = myDebts().owe.length;
    return `
      <header class="top">
        <button class="brand" data-act="nav" data-to="home">${logoSvg()}<span class="brand-txt"><b>${esc(t('appName'))}</b><small>${esc(S.group.name)}</small></span></button>
        <div class="top-actions">
          ${demo ? `<span class="chip chip-demo">${esc(t('demoChip'))}</span>` : ''}
          <button class="avatar${S.profile.photo ? ' has-photo' : ''}${['profile', 'restaurants', 'restaurant'].includes(r) ? ' on' : ''}" data-act="menuOpen" aria-label="${esc(t('appMenuTitle'))}" aria-expanded="${!!S.menuOpen}">${S.profile.photo ? `<img src="${esc(S.profile.photo)}" alt="">` : esc(initial(S.profile.name))}</button>
        </div>
      </header>
      ${demo ? `<div class="demo-bar">${acting}<p>${esc(t('demoNote'))}</p></div>` : ''}
      ${(() => { const bar = nagBar(); const intro = r === 'home' && S.intro != null; return `<main class="page${bar ? ' has-nag' : ''}">${intro ? introCards() : r === 'home' ? hintBox('nav', t('hintNav')) : ''}${body}</main>${bar}`; })()}
      <nav class="bottom-nav${isSiteAdmin() ? ' four' : ''}">
        ${tab('home', icoSun(), t('navToday'))}
        ${tab('group', icoPeople(), t('navGroups'))}
        ${tab('money', icoCoins(), t('navMyMoney'), pend || owes ? `<i class="badge tnum">${pend || '!'}</i>` : '')}
        ${isSiteAdmin() ? tab('admin', icoShield(), t('navAdmin')) : ''}
      </nav>
      ${S.menuOpen ? avatarMenu() : ''}`;
  }

  /* the avatar menu: my details, and — for the people who run things — restaurants and the admin page */
  function avatarMenu() {
    const row = (act, to, icon, label, sub) => `<button class="menu-row" data-act="${act}"${to ? ` data-to="${to}"` : ''}>${icon}<span><strong>${esc(label)}</strong>${sub ? `<small class="muted">${esc(sub)}</small>` : ''}</span><span class="chev" aria-hidden="true">›</span></button>`;
    if (S.menuAnim) setTimeout(() => { S.menuAnim = false; }, 0);
    return `<div class="menu-scrim" data-act="menuClose"></div>
      <aside class="menu-sheet${S.menuAnim ? ' anim' : ''}" role="dialog" aria-label="${esc(t('appMenuTitle'))}">
        <div class="menu-who"><span class="avatar">${S.profile.photo ? `<img src="${esc(S.profile.photo)}" alt="">` : esc(initial(S.profile.name))}</span><span><strong>${esc(S.profile.name)}</strong><small class="muted">${esc(S.group ? S.group.name : '')}</small></span></div>
        ${row('menuGo', 'profile', icoUser(), t('menuProfile'), t('menuProfileSub'))}
        ${isAdmin() && !isSiteAdmin() ? row('menuGo', 'restaurants', icoMenu(), t('navRestaurants'), t('menuRestsSub')) : ''}
        ${row('menuHelp', '', icoHelp(), t('menuHelp'), t('menuHelpSub'))}
        <div class="menu-foot"><button class="ghost small" data-act="lang">${esc(t('langSwitch'))}</button><button class="ghost small" data-act="menuClose">${esc(t('menuClose'))}</button></div>
      </aside>`;
  }

  /* first run: what Tarweeqa is, in three cards (can be opened again from the avatar menu) */
  function introCards() {
    const i = S.intro || 0;
    const cards = [['🍽️', t('intro1T'), t('intro1B')], ['✅', t('intro2T'), t('intro2B')], ['💸', t('intro3T'), t('intro3B')]];
    const [ico, ti, body] = cards[i];
    return `<section class="intro" aria-live="polite">
      <div class="intro-ico" aria-hidden="true">${ico}</div>
      <h2>${esc(ti)}</h2><p>${esc(body)}</p>
      <div class="intro-dots">${cards.map((_, k) => `<button type="button" class="${k === i ? 'on' : ''}" data-act="introGo" data-i="${k}" aria-label="${k + 1}"></button>`).join('')}</div>
      <div class="btn-row"><button class="primary" data-act="introNext">${esc(i >= 2 ? t('introGo') : t('introNext'))}</button>${i < 2 ? `<button class="ghost small" data-act="introSkip">${esc(t('introSkip'))}</button>` : ''}</div>
    </section>`;
  }

  /* one-time tips: shown once, gone after "Got it" */
  function hintBox(key, text) {
    if (LS.get('tarweeqa.hint.' + key)) return '';
    return `<aside class="hint" role="note"><span>💡 ${esc(text)}</span><button class="ghost small" data-act="hintOk" data-k="${esc(key)}">${esc(t('hintGot'))}</button></aside>`;
  }

  /* the sticky reminder: stays on every screen until I press "I'm done" (or say I'm not eating) */
  function nagBar() {
    // admin work screens (menus, restaurants, the admin page): no bar, it covers Save and pulls the eye away
    if (ADMIN_ROUTES.includes(S.route.name) || S.route.name === 'admin') { setTitle((nagCart() ? '(!) ' : '') + t('appName')); return ''; }
    // on an open order's own page: the quiet basket bar, always there (empty, picking, or confirmed)
    const rc = S.route.name === 'cart' ? cartById(S.route.id) : null;
    // the host's work tabs (the order list, receipt, bill) stay clear: no bar covering the list
    if (rc && ['order', 'receipt', 'bill'].includes(S.route.tab)) { setTitle((nagCart() ? '(!) ' : '') + t('appName')); return ''; }
    if (rc && (stageOf(rc) === 'ordering' || inGrace(rc, me())) && people(rc)[me()] && personStatus(rc, me()) !== 'out'
        && (rc.closesAt - Date.now() > 10 * 60000 || personStatus(rc, me()) === 'done')) {
      setTitle((nagCart() ? '(!) ' : '') + t('appName'));
      return basketBar(rc);
    }
    const c = nagCart();
    if (!c) { setTitle(t('appName')); return ''; }
    setTitle('(!) ' + t('appName'));
    const st = personStatus(c, me());
    const m = (c.members || {})[me()] || {};
    const has = (m.items || []).length > 0;
    const rest = c.restaurant ? c.restaurant.name : '';
    setTitle('(!) ' + t('appName'));
    const onCart = S.route.name === 'cart' && S.route.id === c.id;
    const left = c.closesAt - Date.now();
    return `<aside class="nag-bar" role="status" aria-live="polite">
      <div class="nag-txt">${restLogo(c, rest, 'sm')}<span><strong>${esc(st === 'picking' ? t('nagPicking', { rest }) : t('nagNone', { rest }))}</strong>
        <small class="tnum">${esc(t('nagUntil', { t: fmtTime(c.closesAt) }))} · <span data-countdown="${c.closesAt}"></span></small></span></div>
      <div class="nag-btns">
        ${has ? `<button class="nag-basket tnum" data-act="basketOpen" data-id="${esc(c.id)}" data-key="${esc(me())}">🧺 ${esc(t('basketCount', { n: (m.items || []).reduce((x, i) => x + C.num(i.qty), 0) }))} · ≈ ${esc(C.fmtMoney(estFor(c, me()).total))}</button>
          <button class="primary" data-act="doneFor" data-id="${esc(c.id)}">${esc(t('nagDone'))}</button>`
              : `${onCart ? '' : `<button class="primary" data-act="openCart" data-id="${esc(c.id)}">${esc(t('nagOrder'))}</button>`}${c.solo ? '' : `<button class="ghost small" data-act="skipFor" data-id="${esc(c.id)}">${esc(t('nagSkip'))}</button>`}`}
        ${has && !onCart ? `<button class="ghost small" data-act="openCart" data-id="${esc(c.id)}">${esc(t('nagFinish'))}</button>` : ''}
      </div>
    </aside>`;
  }

  function basketBar(c) {
    const m = (c.members || {})[me()] || {};
    const items = m.items || [];
    const n = items.reduce((x, i) => x + C.num(i.qty), 0);
    const done = personStatus(c, me()) === 'done';
    if (!n) return `<aside class="nag-bar calm"><div class="calm-basket"><span class="cb-ico">🧺</span><span><strong>${esc(t('basketEmpty'))}</strong><small>${esc(t('basketEmptyHint'))}</small></span></div></aside>`;
    return `<aside class="nag-bar calm${done ? ' is-done' : ''}">
      <button class="calm-basket tnum" data-act="basketOpen" data-id="${esc(c.id)}" data-key="${esc(me())}"><span class="cb-ico">${done ? '✅' : '🧺'}</span><span><strong>${esc(done ? t('basketDone') : t('basketTitle'))} · ${esc(t('basketCount', { n }))}</strong><small>≈ ${esc(money(estFor(c, me()).total))}</small></span></button>
      ${done ? `<button class="secondary" data-act="basketOpen" data-id="${esc(c.id)}" data-key="${esc(me())}">${esc(t('basketView'))}</button>`
             : `<button class="primary" data-act="doneFor" data-id="${esc(c.id)}">${esc(t('nagDone'))}</button>`}
    </aside>`;
  }

  /* icons */
  function logoSvg() { return `<svg class="logo" viewBox="0 0 40 40" aria-hidden="true"><path d="M16.5 7.5c-1-1.3.9-2.2 0-4M23.5 7.5c-1-1.3.9-2.2 0-4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/><path d="M20.87 23L20.87 8.5A14.5 14.5 0 0 1 33.42 30.25Z" fill="#E5432D"/><path d="M20 24.5L32.56 31.75A14.5 14.5 0 0 1 7.44 31.75Z" fill="#F6B42C"/><path d="M19.13 23L6.58 30.25A14.5 14.5 0 0 1 19.13 8.5Z" fill="#1F8A70"/></svg>`; }
  const svg = d => `<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const icoHome = () => svg('M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z');
  const icoMenu = () => svg('M5 4h14v16H5zM8 8h8M8 12h8M8 16h5');
  const icoCoins = () => svg('M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6');
  const icoShield = () => svg('M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6zM9 12l2 2 4-4');
  const icoSun = () => svg('M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z');
  const icoUser = () => svg('M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4.4 3.6-8 8-8s8 3.6 8 8');
  const icoHelp = () => svg('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01');
  const icoPeople = () =>svg('M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21c0-3.9 3.1-7 7-7s7 3.1 7 7M16 3.5a4 4 0 0 1 0 7.5M18.5 14.5c2.1.9 3.5 3.3 3.5 6.5');
  function plusIcon() { return `<svg viewBox="0 0 20 20" class="ico" aria-hidden="true"><path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`; }
  function waIcon() { return `<svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path fill="currentColor" d="M12 2.2a9.7 9.7 0 0 0-8.4 14.6L2.3 21.7l5-1.3A9.7 9.7 0 1 0 12 2.2Zm0 17.7a8 8 0 0 1-4.1-1.1l-.3-.2-3 .8.8-2.9-.2-.3A8 8 0 1 1 12 19.9Zm4.4-6c-.2-.1-1.4-.7-1.7-.8-.2-.1-.4-.1-.5.1l-.8.9c-.1.2-.3.2-.5.1a6.6 6.6 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.5-.4h-.5a.9.9 0 0 0-.6.3 2.7 2.7 0 0 0-.9 2c0 1.2.9 2.3 1 2.5.1.2 1.7 2.7 4.2 3.7 1.6.7 2.2.7 3 .6.5-.1 1.4-.6 1.6-1.1.2-.6.2-1 .1-1.1l-.5-.4Z"/></svg>`; }
  // a restaurant's phone numbers (restaurant.phones; older restaurants have only restaurant.phone)
  function restPhones(r, keepEmpty) {
    const list = r && Array.isArray(r.phones) && r.phones.length ? r.phones : [r && r.phone];
    const out = [];
    for (const v of list) { const x = String(v || '').trim(); if (keepEmpty || (x && !out.some(y => C.latinDigits(y).replace(/\D/g, '') === C.latinDigits(x).replace(/\D/g, '')))) out.push(x); }
    return out;
  }
  const telHref = n => 'tel:' + C.latinDigits(n).replace(/[^\d+]/g, '');
  const canWa = n => C.isEgMobile(C.normPhone(n)) || /^\+/.test(String(n).trim());
  const wa = (href, label, cls) => `<a class="wa ${cls || 'small'}" href="${esc(href)}" target="_blank" rel="noopener">${waIcon()} ${esc(label)}</a>`;
  // "remind" on an order: opens WhatsApp and counts the reminder; how many times so far shows next to the button
  const remindN = (c, key) => C.num(((c && c.remindN) || {})[key]);
  const waRemind = (c, key, href, label) => {
    const n = remindN(c, key);
    const txt = S.lang === 'en' ? t('remindedN', { n }) : (n === 1 ? t('remindedOnce') : n === 2 ? t('remindedTwice') : t('remindedN', { n: n <= 10 ? n + '' : n, w: n <= 10 ? 'مرات' : 'مرة' }));
    return `<span class="remind-wrap"><a class="wa small" href="${esc(href)}" target="_blank" rel="noopener" data-act="countRemind" data-keep="1" data-id="${esc(c.id)}" data-key="${esc(key)}">${waIcon()} ${esc(label)}</a>${n ? `<span class="remind-n tnum" title="${esc(txt)}">🔔 ${esc(txt)}${c.reminded && c.reminded[key] ? ` · ${esc(t('remindLastAt', { t: fmtTime(c.reminded[key]) }))}` : ''}</span>` : ''}</span>`;
  };
  // Restaurant links: accept "facebook.com/x" or a full link; only http(s) is ever opened.
  const cleanUrl = v => { v = String(v || '').trim(); if (!v) return ''; if (!/^[a-z][a-z0-9+.-]*:/i.test(v)) v = 'https://' + v.replace(/^\/+/, ''); return /^https?:\/\/[^\s/]+\.[^\s]+$/i.test(v) ? v : ''; };
  const linkField = (id, key, label, val, ph, hint) => { const u = cleanUrl(val); return `<label class="field"><span>${esc(label)}</span><div class="link-row"><input id="${id}" data-draft="${key}" type="url" inputmode="url" dir="ltr" value="${esc(val || '')}" placeholder="${esc(ph)}">${u ? `<a class="secondary small" href="${esc(u)}" target="_blank" rel="noopener">${esc(t('openLink'))} ↗</a>` : ''}</div>${hint ? `<small>${esc(hint)}</small>` : ''}</label>`; };
  // Links of the order's restaurant: the saved restaurant wins (so a link added later shows on open orders too).
  const restLinks = c => { const r = Object.assign({}, c.restaurant || {}, (c.restaurantId && S.restaurants.find(y => y.id === c.restaurantId)) || {}); return { talabat: cleanUrl(r.talabatUrl), web: cleanUrl(r.webUrl) }; };
  // Where a menu can be read from, in order: the menu link, the Talabat page, then the restaurant's own page.
  const menuLinks = d => Array.from(new Set(['menuUrl', 'talabatUrl', 'webUrl'].map(k => cleanUrl(d && d[k])).filter(Boolean)));
  const back = to => `<div class="crumb"><button class="ghost small" data-act="nav" data-to="${to || 'home'}">‹ ${esc(t('back'))}</button></div>`;

  function statusChip(st) {
    const label = { voting: t('stVoting'), ordering: t('stOrdering'), closed: t('stClosed'), ordered: t('stOrdered'), settled: t('stSettled') }[st] || st;
    return `<span class="chip chip-${st}">${esc(label)}</span>`;
  }
  function personChip(s) {
    return {
      done: `<span class="chip chip-done">✓ ${esc(t('psDone'))}</span>`,
      picking: `<span class="chip chip-picking">${esc(t('psPicking'))}</span>`,
      none: `<span class="chip chip-none">${esc(t('psNone'))}</span>`,
      out: `<span class="chip chip-out">${esc(t('psOut'))}</span>`
    }[s];
  }

  /* ---------- welcome & start ---------- */
  /* sign in / new account (live site). The phone number is the account, the PIN proves it is you. */
  // PIN boxes are hidden (dots) with a number pad; the eye shows the digits while typing if needed
  const pinInput = (id, name, ac) => `<span class="pin-wrap"><input id="${id}" name="${name}" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" dir="ltr" class="pin-input tnum" autocomplete="${ac}"><button type="button" class="pin-eye" data-act="pinEye" data-for="${id}" aria-label="${esc(t('pinShow'))}" aria-pressed="false">👁</button></span>`;
  function viewWelcome() {
    if (isLocal()) return viewWelcomeDemo();
    const step = S.authStep || 'phone';
    const A = S.authMsg;
    const phone = esc(S.authPhone || '');
    const err = `<p class="form-error" id="w-err"${A ? '' : ' hidden'}>${esc(A || '')}</p>`;
    const phoneShown = `<p class="pay-line"><span>${esc(t('yourPhone'))}</span><span><code dir="ltr">${phone}</code> <button type="button" class="ghost small" data-act="authBack">${esc(t('changeNumber'))}</button></span></p>`;
    let form;
    if (step === 'pin') form = `<form class="panel form" data-submit="login" novalidate>
        ${phoneShown}
        <label class="field"><span>${esc(t('pinLabel'))}</span>${pinInput('l-pin', 'pin', 'current-password')}</label>
        ${err}
        <button class="primary block" type="submit">${esc(t('authLoginBtn'))}</button>
        ${S.resetSent ? (S.resetSent.mail ? `<p class="banner ok"><span>📧 ${esc(t('resetSentMail'))}</span></p>` : `<p class="banner warn"><span>${esc(t('resetNoMail'))}</span></p>`) : ''}
        <button type="button" class="ghost small forgot-btn" data-act="forgotSend">${esc(S.resetSent ? t('resetAgain') : t('forgotPin') + ' ' + t('resetSendBtn'))}</button>
      </form>`;
    else if (step === 'new') form = `<form class="panel form" data-submit="signup" novalidate>
        <p class="muted small-text">${esc(t('newHere'))}</p>
        ${phoneShown}
        <label class="field"><span>${esc(t('yourName'))}</span><input id="s-name" name="name" autocomplete="name"></label>
        <label class="field"><span>${esc(t('pinChoose'))}</span>${pinInput('s-pin', 'pin', 'new-password')}<small>${esc(t('pinRule'))}</small></label>
        ${err}
        <button class="primary block" type="submit">${esc(t('authSignupBtn'))}</button>
      </form>`;
    else form = `<form class="panel form" data-submit="authPhone" novalidate>
        <label class="field"><span>${esc(t('yourPhone'))}</span><input id="a-phone" name="phone" type="tel" inputmode="tel" dir="ltr" autocomplete="tel" placeholder="01xxxxxxxxx" maxlength="20" value="${phone}"><small>${esc(t('phoneOnlyHint'))}</small></label>
        ${err}
        <button class="primary block" type="submit">${esc(t('continueBtn'))}</button>
      </form>`;
    return `<main class="page welcome">
      <div class="welcome-mark">${logoSvg()}</div>
      <h1>${esc(t('welcomeTitle'))}</h1>
      <p class="lead">${esc(S.pending && S.pending.cid ? t('welcomeOrderSub') : t('welcomeSub'))}</p>
      ${form}
      <button class="ghost small center" data-act="lang">${esc(t('langSwitch'))}</button>
    </main>`;
  }
  /* signed in but no PIN yet (accounts from before PINs), or came in with a one-time code from the admin */
  function viewSetPin() {
    const p = person();
    const reset = p.mustSetPin;
    return `<main class="page welcome">
      <div class="welcome-mark">${logoSvg()}</div>
      <h1>${esc(reset ? t('pinResetTitle') : t('pinSetTitle', { name: p.name || '' }))}</h1>
      <p class="lead">${esc(reset ? t('pinResetSub') : t('pinSetSub'))}</p>
      <form class="panel form" data-submit="setPinFirst" novalidate>
        <p class="pay-line"><span>${esc(t('yourPhone'))}</span><code dir="ltr">${esc(localPhone(p.phone))}</code></p>
        <label class="field"><span>${esc(t('pinChoose'))}</span>${pinInput('f-pin', 'pin', 'new-password')}</label>
        <small class="muted">${esc(t('pinRule'))}</small>
        <p class="form-error" id="f-err" hidden></p>
        <button class="primary block" type="submit">${esc(t('pinSave'))}</button>
      </form>
      <button class="ghost small center" data-act="logout">${esc(t('notMe'))}</button>
    </main>`;
  }
  const localPhone = ph => { const d = String(ph || ''); return /^20\d{10}$/.test(d) ? '0' + d.slice(2) : d; };
  function viewWelcomeDemo() {
    return `<main class="page welcome">
      <div class="welcome-mark">${logoSvg()}</div>
      <h1>${esc(t('welcomeTitle'))}</h1>
      <p class="lead">${esc(t('welcomeSub'))}</p>
      <form class="panel form" data-submit="welcome" novalidate>
        <label class="field"><span>${esc(t('yourPhone'))}</span><input id="w-phone" name="phone" type="tel" inputmode="tel" dir="ltr" autocomplete="tel" placeholder="01012345678"><small>${esc(t('phoneHint2'))}</small></label>
        <label class="field"><span>${esc(t('yourName'))}</span><input id="w-name" name="name" autocomplete="name"><small>${esc(t('nameHint'))}</small></label>
        <p class="form-error" id="w-err" hidden></p>
        <button class="primary block" type="submit">${esc(t('start'))}</button>
      </form>
      <button class="ghost small center" data-act="lang">${esc(t('langSwitch'))}</button>
    </main>`;
  }
  // the one big button: start a group order in two steps (restaurant, people)
  function quickCta(big) {
    if (!S.profile || !S.profile.name) return '';
    return `<button class="qk-cta${big ? ' big' : ''}" data-act="wantBreakfast"><span class="qk-ico" aria-hidden="true">🍳</span><span><strong>${esc(t('qkCta'))}</strong><small>${esc(t('qkCtaSub'))}</small></span></button>`;
  }
  function viewStart() {
    if (S.pending && S.pending.gid) {
      const g = S.pending.group;
      if (S.pending.joining) return `<main class="page welcome"><div class="welcome-mark">${logoSvg()}</div><p class="lead">${esc(t('openingOrder'))}</p><div class="loading" aria-busy="true"></div></main>`;
      if (S.pending.waiting) return `<main class="page welcome"><div class="welcome-mark">${logoSvg()}</div>
        <h1>⏳ ${esc(t('jrWaitT'))}</h1><p class="lead">${esc(t('jrWaitSub', { name: (g && g.name) || '' }))}</p>
        <div class="loading" aria-busy="true"></div></main>`;
      if (S.pending.denied) return `<main class="page welcome"><div class="welcome-mark">${logoSvg()}</div>
        <h1>${esc(t('jrDeniedT'))}</h1><p class="lead">${esc(t('jrDeniedSub', { name: (g && g.name) || '' }))}</p>
        <button class="secondary block" data-act="joinGroup">${esc(t('jrAskAgain'))}</button></main>`;
      return `<main class="page welcome">
        <div class="welcome-mark">${logoSvg()}</div>
        ${g ? `<h1>${esc(t('joinTitle', { name: g.name }))}</h1><p class="lead">${esc(t('joinSub'))}</p>
          <button class="primary block big" data-act="joinGroup">${esc(t('joinBtn'))}</button>`
          : (S.pending.missing ? `<p class="empty">${esc(t('errGroup'))}</p>` : `<div class="loading" aria-busy="true"></div>`)}
      </main>`;
    }
    if (!isLocal() && !isSiteAdmin()) return `<main class="page welcome">
      <div class="welcome-mark">${logoSvg()}</div>
      <h1>${esc(t('hello'))} ${esc(S.profile.name)}</h1>
      <p class="lead">${esc(t('waitInviteOrOwn'))}</p>
      ${quickCta(true)}
      ${dirSection(false)}
      ${S.groups.length ? `<section class="panel"><p class="label">${esc(t('myGroups'))}</p>${S.groups.map(g => `<button class="row-link" data-act="switchGroup" data-id="${esc(g.id)}"><span><strong>${esc(g.name)}</strong></span><span class="chev">›</span></button>`).join('')}</section>` : ''}
      <div class="btn-row center"><button class="secondary small" data-act="openHistory">${esc(t('myOrders'))}</button><button class="ghost small" data-act="logout">${esc(t('logout'))}</button></div>
    </main>`;
    return `<main class="page welcome">
      <div class="welcome-mark">${logoSvg()}</div>
      <h1>${esc(t('startTitle'))}</h1>
      <p class="lead">${esc(t('startSub'))}</p>
      <form class="panel form" data-submit="createGroup" novalidate>
        <label class="field"><span>${esc(t('groupName'))}</span><input id="g-name" name="name" placeholder="${esc(t('groupNamePh'))}"></label>
        <label class="check"><input type="checkbox" name="iorder" checked> ${esc(t('iOrderLbl'))}</label>
        <button class="primary block" type="submit">${esc(t('createGroup'))}</button>
      </form>
      ${S.groups.length ? `<section class="panel"><p class="label">${esc(t('myGroups'))}</p>${S.groups.map(g => `<button class="row-link" data-act="switchGroup" data-id="${esc(g.id)}"><span><strong>${esc(g.name)}</strong></span><span class="chev">›</span></button>`).join('')}</section>` : ''}
      <p class="muted center small-text">${esc(t('haveInvite'))}</p>
    </main>`;
  }

  /* ---------- home ---------- */
  // people who opened the group's link but aren't on its list: the host lets them in (or not)
  function joinReqPanel() {
    const g = S.group; if (!g || !isAdmin()) return '';
    const R = Object.entries(g.joinRequests || {}).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    if (!R.length) return '';
    return `<section class="panel join-req"><p class="label">🙋 ${esc(t('jrHostT', { n: R.length }))}</p>
      <ul class="jr-list">${R.map(([uid, r]) => `<li>${av(r.name || '?', uid)}<span class="jr-who"><b>${esc(r.name || '?')}</b><small class="muted tnum">${esc(r.phone || '')}${r.at ? ' · ' + esc(fmtTime(r.at)) : ''}</small></span>
        <span class="jr-btns"><button class="primary small" data-act="joinDecide" data-uid="${esc(uid)}" data-ok="1">${esc(t('jrYes'))}</button><button class="ghost small" data-act="joinDecide" data-uid="${esc(uid)}" data-ok="">${esc(t('jrNo'))}</button></span></li>`).join('')}</ul>
      <p class="muted small-text">${esc(t('jrHostHint'))}</p></section>`;
  }

  function viewHome() {
    if (!isAdmin()) return viewHomeMember();
    const hour = new Date().getHours();
    const active = S.carts.filter(isActive).sort((a, b) => b.createdAt - a.createdAt);
    const recent = S.carts.filter(c => !isActive(c)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 6);
    const groupOpen = active.some(c => !c.solo && isOpenStage(stageOf(c)));
    return `
      <section class="hello">
        <h1>${esc(hour < 12 ? t('morning') : t('hello'))}${comma()}${esc(S.profile.name)}</h1>
      </section>
      ${joinReqPanel()}
      ${rateNudges()}
      ${quickCta()}
      ${groupStrip()}
      ${dirSection(true)}
      ${todaySection(true)}
      ${active.filter(c => c.solo).length ? `<p class="label">${esc(t('soloMine'))}</p><section class="stack">${active.filter(c => c.solo).map(activeCard).join('')}</section>` : ''}
      ${staleSection()}
      ${moneyLine()}
`;
  }

  /* ---- the "today" home: the group as a small heading, today's order in one focused card, old unfinished orders
     folded away, the money in one line, and a one-tap start when there's no order today ---- */
  const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
  /* ---------- every group order is visible to everyone; only its members order in it ----------
     Not a member: «ask to join». Whoever the host already put on the list gets in at once; anyone else waits for the
     host's OK (the host sees the request on the home page and approves or refuses). */
  async function loadDir() {
    return;   // each host runs his own group order, reached by his own link: other people's orders aren't listed
    // eslint-disable-next-line no-unreachable
    if (!S.store || !S.store.groupDirectory || !S.profile || document.visibilityState === 'hidden') return;
    let list; try { list = await S.store.groupDirectory(); } catch (e) { console.warn('dir', e); return; }
    if (!Array.isArray(list)) return;
    const was = S.dir || [];
    // a request that was waiting and is gone from the list: the host said yes
    const inNow = was.filter(d => d.pending && !list.some(x => x.id === d.id));
    S.dir = list;
    if (inNow.length) { if (S.store.refreshGroups) await S.store.refreshGroups(); toast(t('dirApproved', { g: inNow[0].name })); }
    if (JSON.stringify(was) !== JSON.stringify(list) && !document.querySelector('input:focus, textarea:focus')) render(true);
  }
  setTimeout(function dirLoop() { loadDir(); setTimeout(dirLoop, 45000); }, 2500);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadDir(); });
  // compact: only groups ordering right now (home); full: all of them (group page)
  function dirSection(compact) {
    return '';
    // eslint-disable-next-line no-unreachable
    const list = (S.dir || []).filter(d => !compact || d.open);
    if (!list.length) return '';
    return `<section class="panel dir"><p class="label">🌐 ${esc(t(compact ? 'dirOpenNow' : 'dirTitle'))}</p>
      ${compact ? '' : `<p class="muted small-text">${esc(t('dirHint'))}</p>`}
      <ul class="dir-list">${list.map(d => `<li>
        <span class="gf-icon" aria-hidden="true">👥</span>
        <span class="dir-main"><b>${esc(d.name)}</b>
          <small class="muted">${esc(t('gfPeople', { n: d.n }))}${d.owner ? ' · ' + esc(t('dirBy', { name: d.owner })) : ''}</small>
          ${d.open ? `<small class="gf-status">🟢 ${esc(t('gfOpen', { r: d.open }))}</small>` : ''}</span>
        <span class="dir-act">${d.pending ? `<span class="chip chip-open">⏳ ${esc(t('dirWaiting'))}</span>`
          : `<button class="${d.listed ? 'primary' : 'secondary'} small" data-act="dirJoin" data-id="${esc(d.id)}">${esc(t(d.listed ? 'dirEnter' : d.denied ? 'dirAskAgain' : 'dirAsk'))}</button>`}</span>
      </li>`).join('')}</ul></section>`;
  }
  function groupStrip() {
    const list = (S.groups || []).filter(x => !x.deletedAt);
    if (!list.length) return '';
    const cur = list.find(x => x.id === S.gid), others = list.filter(x => x.id !== S.gid);
    const n = Object.keys(people(null)).length;
    return `<nav class="g-strip">
      ${cur ? (() => {
        // the shortcut goes straight to this group's order today (if there is one); the group page is one tap beside it
        const today = todayList().find(c => !c.solo || c.ownerId === me());
        const stTxt = c => { const st = stageOf(c); return t('st' + st.charAt(0).toUpperCase() + st.slice(1)); };
        return today ? `<span class="g-cur g-today">
            <button class="g-go" data-act="openCart" data-id="${esc(today.id)}">👥 <b>${esc((S.group || cur).name)}</b> <span class="g-arrow" aria-hidden="true">←</span> ☀️ <b>${esc(today.restaurant && today.restaurant.name || '')}</b> <small class="g-st">${esc(stTxt(today))}</small></button>
            <button class="g-page" data-act="openGroup" data-id="${esc(cur.id)}" aria-label="${esc(t('gfOpenGroup'))}">${esc(t('gfPeople', { n }))} ›</button>
          </span>`
          : `<button class="g-cur" data-act="openGroup" data-id="${esc(cur.id)}">👥 <b>${esc((S.group || cur).name)}</b> <small class="muted">· ${esc(t('gfPeople', { n }))}</small> <span class="chev" aria-hidden="true">›</span></button>`;
      })() : ''}
      ${others.map(g => `<button class="g-other" data-act="openGroup" data-id="${esc(g.id)}">${esc(g.name)}</button>`).join('')}
    </nav>${isSiteAdmin() ? '' : ownGroupCard()}`;
  }
  // my orders that belong on today's screen: still open, or started today and not finished
  function todayList() {
    const sod = startOfToday();
    return S.carts.filter(c => stageOf(c) !== 'voting' && stageOf(c) !== 'settled' && (!c.solo || c.ownerId === me()) && (isHost(c) || people(c)[me()])
      && (stageOf(c) === 'ordering' || inGrace(c, me()) || (c.createdAt >= sod && ['closed', 'ordered'].includes(stageOf(c)))))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  const cairoDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  const awayToday = () => !!(S.group && S.group.away && S.group.away.day === cairoDay());
  // the group's host said he's not ordering today: everyone sees it on the link
  function awayNote() {
    if (!awayToday()) return '';
    const a = S.group.away, host = isAdmin();
    return `<section class="away-note">
      <p class="an-title">🙅 ${esc(host ? t('awayMine') : t('awayTitle', { name: a.name || '' }))}</p>
      <p class="muted small-text">${esc(host ? t('awayMineSub') : t('awaySub'))}</p>
      ${host && (S.awayNotify || []).length ? `<div class="an-notify"><p class="small-text">${esc(t('awayNotify', { n: S.awayNotify.length }))}</p>
        <div class="btn-row tight">${S.awayNotify.map(p => p.phone ? wa(waLink(p.phone, t('awayMsgOne', { name: p.name, r: p.rest })), p.name) : '').join('')}</div></div>` : ''}
      ${host ? `<div class="btn-row tight">${wa(waLink('', t('awayMsgGroup')), t('awayTellGroup'))}<button class="ghost small" data-act="hostBack">${esc(t('awayUndo'))}</button></div>` : ''}
    </section>`;
  }
  function awayBtn() {
    if (!isAdmin() || awayToday()) return '';
    const ck = S.confirmKey === 'away';
    return `<button class="${ck ? 'danger-ghost' : 'ghost'} small away-btn" data-act="hostAway">🙅 ${esc(ck ? t('awayConfirm') : t('awayBtn'))}</button>`;
  }
  function todaySection(host) {
    if (awayToday()) return awayNote() + (host ? `<section class="no-today">${quickStart()}</section>` : '');
    const list = todayList();
    if (!list.length) {
      if (!host) return `<p class="empty-today">🍳 ${esc(t('noTodayMember'))}</p>`;
      return `<section class="no-today"><p class="label">${esc(t('noTodayHost'))}</p>${quickStart()}${awayBtn()}</section>`;
    }
    return `<p class="label">${esc(t('todayTitle'))}</p><section class="stack today">${list.map(focusCard).join('')}</section>${host ? awayBtn() : ''}`;
  }
  function focusCard(c) {
    const st = stageOf(c), host = isHost(c);
    const keys = Object.keys(people(c));
    const waiting = keys.filter(k => ['none', 'picking'].includes(personStatus(c, k)));
    let step, names, btn, tab = '', status = '';
    if (host) {
      step = hostLife(c, st, waiting); names = hostStepNames();
      btn = t(['tdHost0', 'tdHost1', 'tdHostWay', 'tdHostDist', 'tdHost2', 'tdHost3', 'tdHost3'][step], { done: keys.length - waiting.length, n: keys.length }); tab = HOST_STEPS[Math.min(step, LAST_STEP)][0];
      if (st === 'ordering') status = t('fcDoneOf', { d: keys.length - waiting.length, n: keys.length });
      else if (st === 'closed') { const pk = stillPicking(c); status = !eaters(c).length ? '🔒 ' + t('closedEmpty') : pk.length ? t('fcWaiting', { n: pk.length }) : t('timeUpReady'); }
      else if (st === 'ordered') { const un = billFor(c).rows.filter(r => !r.isHost && ['unpaid', 'partial', 'reported'].includes(r.state)).length; status = !arrived(c) ? (etaOf(c) > Date.now() ? t('fcOnWay', { t: fmtTime(etaOf(c)) }) : t('fcLate', { m: Math.ceil((Date.now() - etaOf(c)) / 60000) }))
        : !allHanded(c) ? t('fcHandOut', { d: eaters(c).filter(k => (c.handed || {})[k]).length, n: eaters(c).length })
        : c.receiptAt || (c.invoices && Object.keys(c.invoices).length) ? t('fcUnpaid', { n: un }) : t('fcNeedReceipt'); }
    } else {
      const ms = memberStep(c, st); names = hostStepNames(); step = ms < 0 ? -1 : hostLife(c, st, waiting);
      btn = t(ms < 0 ? 'tdMemberOut' : 'tdMember' + Math.min(ms, 3));
      if (st === 'ordering' && seatFull(c, me())) btn = '';   // the order is full: nothing to pick
    }
    const usual = st === 'ordering' ? usualBox(c) : '';
    const ready = host && st === 'closed' && !stillPicking(c).length && eaters(c).length > 0;
    if (host && st === 'closed' && !eaters(c).length) { btn = t('closedEmptyBtn'); tab = 'people'; }
    return `<article class="focus-card${host && step === 0 ? ' live' : ''}" data-act="openCart" data-id="${esc(c.id)}"${tab ? ` data-tab="${tab}"` : ''} role="link" tabindex="0">
      <div class="fc-head">${restLogo(c, c.restaurant.name)}<span class="fc-main"><strong>${esc(c.restaurant.name)}</strong><small class="muted">${esc(c.solo ? t('soloChip') : (S.group ? S.group.name : ''))} · ${esc(fmtDay(c.createdAt))}</small></span>${st === 'ordering' ? '' : statusChip(st)}</div>
      ${st === 'ordering' ? `<div class="fc-clock"><b class="tnum" data-bigclock="${c.closesAt}">${esc(clockTxt(c.closesAt - Date.now()))}</b><span>${esc(t('bigClockLbl'))}</span></div>` : ''}
      ${st === 'ordered' && !c.solo && !arrived(c) ? etaBox(c) : ''}
      ${status ? `<p class="fc-status">${esc(status)}</p>` : ''}
      ${usual}
      ${step >= 0 ? `<ol class="fc-steps">${names.map((nm, i) => `<li class="${i < step ? 'done' : i === step ? 'now' : ''}"><i>${i < step ? '✓' : i + 1}</i><span>${esc(nm)}</span></li>`).join('')}</ol>` : ''}
      ${btn || ready ? `<button class="${ready ? 'go-green' : 'primary block'}" data-act="openCart" data-id="${esc(c.id)}"${tab ? ` data-tab="${tab}"` : ''}>${ready ? '✅ ' + esc(t('readyBtn')) : esc(btn)}</button>` : ''}
    </article>`;
  }
  // "my usual order": the last thing I ordered (same restaurant or the same dishes here), one tap from today's card
  function usualBox(c) {
    const k = me(), m = (c.members || {})[k] || {};
    if ((m.items || []).length || m.status === 'out' || !people(c)[k]) return '';
    if (seatFull(c, k)) return fullNote(c);
    const last = lastOrderOf(c, k); if (!last || !last.items.length) return '';
    const sum = last.items.reduce((s, i) => s + C.num(i.price) * C.num(i.qty || 1), 0);
    return `<div class="usual">
      <p class="label">🔁 ${esc(t('usualTitle'))}</p>
      <p class="usual-items">${esc(last.items.map(i => (C.num(i.qty) > 1 ? i.qty + '× ' : '') + C.fixSpelling(i.name)).join('، '))} · <b class="tnum">${esc(money(sum))}</b></p>
      ${last.missing.length ? `<p class="small-text warn-text">⚠ ${esc(t('rpMissing', { items: last.missing.map(C.fixSpelling).join(comma()) }))}</p>` : ''}
      <div class="btn-row tight">
        <button class="primary" data-act="repeatLast" data-cid="${esc(c.id)}" data-id="${esc(last.id)}" data-done="1">✓ ${esc(t('usualGo'))}</button>
        <button class="secondary" data-act="openCart" data-id="${esc(c.id)}" data-tab="mine">✎ ${esc(t('usualOther'))}</button>
        <button class="ghost" data-act="attend" data-cid="${esc(c.id)}" data-v="out">${esc(t('usualOut'))}</button>
      </div>
    </div>`;
  }
  // orders that closed on an earlier day and nobody finished: out of the way, one tap to finish or cancel each
  function staleSection() {
    const sod = startOfToday();
    const list = S.carts.filter(c => isHost(c) && !c.solo && ['ordering', 'voting'].includes(c.stage) && stageOf(c) !== 'ordering' && !inGrace(c, me()) && c.createdAt < sod)
      .sort((a, b) => b.createdAt - a.createdAt);
    if (!list.length) return '';
    return `<details class="stale-box"><summary>⚠️ ${esc(t('staleTitle', { n: list.length }))}</summary>
      <p class="muted small-text">${esc(t('staleHint'))}</p>
      <ul class="stale-list">${list.map(c => {
        const n = Object.values(c.members || {}).filter(m => (m.items || []).length).length;
        const ck = 'stc_' + c.id;
        return `<li><button class="stale-open" data-act="openCart" data-id="${esc(c.id)}">${restLogo(c, c.restaurant ? c.restaurant.name : '', 'sm')}<span><strong>${esc(c.restaurant ? c.restaurant.name : t('votingTitle'))}</strong><small class="muted">${esc(fmtDay(c.createdAt))} · ${esc(t('staleN', { n }))}</small></span></button>
          <span class="btn-row tight">${c.stage === 'ordering' ? `<button class="secondary small" data-act="staleOrdered" data-id="${esc(c.id)}">✓ ${esc(t('staleOrdered'))}</button>` : ''}
          <button class="danger-ghost small" data-act="staleCancel" data-id="${esc(c.id)}">${esc(S.confirmKey === ck ? t('staleCancelSure') : t('staleCancel'))}</button></span></li>`;
      }).join('')}</ul>
    </details>`;
  }
  // the money in one line (the details are in "My money")
  function moneyLine() {
    const { owe, credit } = myDebts();
    const toMe = owedToMe(), pend = pendingForMe();
    if (!owe.length && !credit.length && !toMe.length && !pend.length) return '';
    const tot = l => C.round2(l.reduce((a, p) => a + Math.abs(p.balance), 0));
    const parts = [];
    if (toMe.length) parts.push(`<span>${esc(t('mlOwed', { a: money(tot(toMe)) }))}</span><span class="muted">${esc(t('mlWaiting', { n: toMe.length }))}</span>`);
    if (owe.length) parts.push(`<span class="warn-txt">${esc(t('mlYouOwe', { a: money(tot(owe)) }))}</span>`);
    if (credit.length) parts.push(`<span class="ok-txt">${esc(t('mlCredit', { a: money(tot(credit)) }))}</span>`);
    if (pend.length) parts.push(`<span class="sun-txt">${esc(t('mlConfirm', { n: pend.length }))}</span>`);
    return `<button class="money-line tnum" data-act="nav" data-to="money">💰 ${parts.join('<i>·</i>')}<span class="chev" aria-hidden="true">›</span></button>`;
  }

  /* "Today": every open order I'm part of, with where it stands and the one button for the next step */
  function todayCards() {
    const list = S.carts.filter(c => isActive(c) && stageOf(c) !== 'voting' && (!c.solo || c.ownerId === me()) && (isHost(c) || people(c)[me()]))
      .sort((a, b) => a.closesAt - b.closesAt);
    if (!list.length) return '';
    return `<p class="label">${esc(t('gOrdersNow'))}</p><section class="stack today">${list.map(c => {
      const st = stageOf(c);
      let step, total, names, btn, tab;
      if (isHost(c)) {
        const keys = Object.keys(people(c)), waiting = keys.filter(k => ['none', 'picking'].includes(personStatus(c, k)));
        step = hostLife(c, st, waiting); names = hostStepNames();
        btn = t(['tdHost0', 'tdHost1', 'tdHostWay', 'tdHostDist', 'tdHost2', 'tdHost3', 'tdHost3'][step], { done: keys.length - waiting.length, n: keys.length }); tab = HOST_STEPS[Math.min(step, LAST_STEP)][0];
      } else {
        const ms = memberStep(c, st), w2 = Object.keys(people(c)).filter(k => ['none', 'picking'].includes(personStatus(c, k)));
        step = ms < 0 ? -1 : hostLife(c, st, w2); names = hostStepNames();
        btn = t(step < 0 ? 'tdMemberOut' : 'tdMember' + Math.min(step, 3)); tab = '';
      }
      total = names.length;
      const now = step >= 0 && step < total ? names[step] : '';
      return `<article class="today-card${step === 0 ? ' urgent' : ''}">
        <div class="tc-top">${restLogo(c, c.restaurant.name, 'sm')}<span class="tc-main"><strong>${esc(c.restaurant.name)}</strong><small class="muted">${esc(c.solo ? t('soloChip') : (S.group ? S.group.name : ''))} · ${esc(fmtDay(c.createdAt))}</small></span>
          ${st === 'ordering' ? `<span class="tnum tc-clock" data-countdown="${c.closesAt}"></span>` : statusChip(st)}</div>
        <div class="tc-steps" aria-hidden="true">${names.map((_, i) => `<i class="${i < step ? 'done' : i === step ? 'now' : ''}"></i>`).join('')}</div>
        ${now ? `<small class="muted">${esc(t('tdNow', { s: now, i: step + 1, n: total }))}</small>` : ''}
        <button class="primary block" data-act="openCart" data-id="${esc(c.id)}"${tab ? ` data-tab="${tab}"` : ''}>${esc(btn)}</button>
      </article>`;
    }).join('')}</section>`;
  }

  /* admin: the group is fixed, so starting today's order is just "which restaurant?" */
  function quickStart() {
    const gr = S.group && S.group.restaurantId && S.restaurants.find(r => r.id === S.group.restaurantId);
    if (gr) return `<section class="panel quick-start">
      <p class="label">${esc(t('qsGroupRest', { g: S.group.name }))}</p>
      <button class="primary block big qs-one" data-act="quickStart" data-id="${esc(gr.id)}">${restLogo(gr, gr.name)} ${esc(t('qsOpenToday', { r: gr.name }))}</button>
      ${S.group.schedule && S.group.schedule.on ? `<small class="muted">⏰ ${esc(scheduleText(S.group.schedule))}</small>` : `<small class="muted">${esc(t('qsHintFixed', { n: CFG.defaultCartMinutes || 30 }))}</small>`}
    </section>`;
    const list = S.restaurants.filter(r => reachOf(r).state !== 'far').sort((a, b) => (b.lastOrderedAt || 0) - (a.lastOrderedAt || 0));
    if (!list.length) return `<button class="primary block big" data-act="nav" data-to="newOrder">${plusIcon()} ${esc(t('newOrder'))}</button>`;
    return `<section class="panel quick-start">
      <p class="label">${esc(t('quickStart', { g: S.group.name }))}</p>
      <div class="quick-rests">${list.map(r => `<button class="quick-rest" data-act="quickStart" data-id="${esc(r.id)}">${restLogo(r, r.name)}<span>${esc(r.name)}${starBadge(r.name)}</span></button>`).join('')}</div>
      <small class="muted">${esc(t('quickHint', { n: CFG.defaultCartMinutes || 30 }))}</small>
      <button class="ghost small" data-act="nav" data-to="newOrder">${esc(t('moreOptions'))}</button>
    </section>`;
  }

  /* members: while the group has an order, that restaurant is all they see; otherwise the restaurants they can order from alone */
  function viewHomeMember() {
    const hour = new Date().getHours();
    const groupCarts = S.carts.filter(c => !c.solo && isActive(c)).sort((a, b) => b.createdAt - a.createdAt);
    const mySolo = S.carts.filter(c => c.solo && c.ownerId === me() && isActive(c)).sort((a, b) => b.createdAt - a.createdAt);
    const inGroup = groupCarts.filter(c => personStatus(c, me()) !== 'out');
    const hello = `<section class="hello"><h1>${esc(hour < 12 ? t('morning') : t('hello'))}${comma()}${esc(S.profile.name)}</h1></section>`
      + rateNudges() + quickCta() + groupStrip() + dirSection(true) + (awayToday() || todayList().length || inGroup.length ? todaySection(false) : '');
    if (inGroup.length) {
      const c = inGroup[0];
      const open = stageOf(c) === 'ordering';
      return `${hello}
        ${open && S.restaurants.length > 1 ? `<button class="ghost small center" data-act="goSolo" data-id="${esc(c.id)}">${esc(S.confirmKey === 'solo:' + c.id ? t('soloConfirm') : t('soloInstead', { rest: c.restaurant ? c.restaurant.name : '' }))}</button>` : ''}
        ${moneyLine()}`;
    }
    const back2 = groupCarts.find(c => stageOf(c) === 'ordering');
    return `${hello}
      ${mySolo.length ? `<p class="label">${esc(t('soloMine'))}</p><section class="stack">${mySolo.map(activeCard).join('')}</section>` : ''}
      ${back2 ? `<button class="secondary block" data-act="backToGroup" data-id="${esc(back2.id)}">${esc(t('backToGroup'))} — ${esc(back2.restaurant ? back2.restaurant.name : '')}</button>` : ''}
      ${mySolo.length ? '' : soloList(!back2)}
      ${moneyLine()}`;
  }

  /* the restaurants a member can order from by himself */
  function soloList(showHint) {
    const list = byRating(S.restaurants.filter(r => reachOf(r).state !== 'far' && (r.items || []).length).sort((a, b) => (b.lastOrderedAt || 0) - (a.lastOrderedAt || 0)), r => r.name);
    return `<section class="panel">
      <p class="label">${esc(t('availRests'))}</p>
      ${showHint ? `<p class="muted small-text">${esc(t('availHint'))}</p>` : `<p class="muted small-text">${esc(t('soloSub'))}</p>`}
      ${list.length ? `<ul class="solo-rests">${list.map(r => `<li>${restLogo(r, r.name)}<span class="pick-main"><strong>${esc(r.name)} ${starBadge(r.name)}</strong><small class="muted">${esc(t('itemsCount', { n: (r.items || []).length }))}</small></span>
        <button class="secondary small" data-act="soloStart" data-id="${esc(r.id)}">${esc(t('soloStart'))}</button></li>`).join('')}</ul>` : `<p class="empty">${esc(t('noRestaurants'))}</p>`}
    </section>`;
  }

  function activeCard(c) {
    const st = stageOf(c);
    const ppl = people(c);
    const keys = Object.keys(ppl);
    const count = s => keys.filter(k => personStatus(c, k) === s).length;
    const mine = personStatus(c, me());
    let title, sub;
    if (st === 'voting') {
      const v = C.tallyVotes(c);
      title = t('votingTitle');
      sub = t('votesCount', { n: v.total, m: keys.filter(k => !k.startsWith('g_')).length });
    } else if (c.solo) {
      title = c.restaurant.name;
      sub = t('soloMine');
    } else {
      title = c.restaurant.name;
      sub = `${t('cntDone', { n: count('done') })} · ${t('cntPicking', { n: count('picking') })} · ${t('cntNone', { n: count('none') })}`;
    }
    const est = st === 'ordering' && mine !== 'out' ? estFor(c, me()) : null;
    return `<button class="active-card state-${st}" data-act="openCart" data-id="${esc(c.id)}">
      <span class="ac-top">${statusChip(st)}<span class="tnum clock-sm">${st === 'voting' || st === 'ordering' ? `<span data-countdown="${c.closesAt}"></span>` : ''}</span></span>
      <strong class="ac-title">${st !== 'voting' ? restLogo(c, c.restaurant.name, 'sm') : ''}${esc(title)}</strong>
      <span class="ac-date tnum">📅 ${esc(fmtDay(c.createdAt))}</span>
      <small class="muted">${c.solo ? `<span class="chip chip-out">${esc(t('soloChip'))}</span> ` : ''}${esc(c.title || '')}${c.title ? ' · ' : ''}${esc(t('host'))}: ${esc(c.ownerId === me() ? t('you') : c.ownerName)}</small>
      <span class="ac-stats tnum">${esc(sub)}</span>
      ${st !== 'voting' ? `<span class="ac-me">${personChip(mine)}${est && est.total ? `<span class="tnum">${esc(t('yourEstimate'))} ≈ <b>${esc(money(est.total))}</b></span>` : ''}</span>` : ''}
    </button>`;
  }

  function cartRow(c) {
    const st = stageOf(c);
    const bill = billFor(c);
    const row = bill.rows.find(r => r.key === me());
    let right = '';
    if (c.ownerId === me()) {
      const open = bill.rows.filter(r => !r.isHost && r.state !== 'paid' && r.state !== 'carried').length;
      right = open ? `<span class="chip chip-picking">${esc(t('waitingPay', { n: open }))}</span>` : `<span class="chip chip-done">✓ ${esc(t('allPaid'))}</span>`;
    } else if (row) {
      right = payChip(row, c);
    }
    return `<li><button class="cart-card state-${st}" data-act="openCart" data-id="${esc(c.id)}">
      <span class="cc-main"><strong>${esc(c.restaurant ? c.restaurant.name : t('votingTitle'))}</strong>
        <small class="muted">${esc(fmtDay(c.createdAt))} · ${esc(t('host'))}: ${esc(c.ownerId === me() ? t('you') : c.ownerName)}${row ? ' · ' + esc(money(row.total)) : ''}</small></span>
      <span class="cc-side">${right || statusChip(st)}</span>
    </button></li>`;
  }

  function payChip(row, c) {
    if (row.isHost) return `<span class="chip chip-out">${esc(t('payHost'))}</span>`;
    if (row.state === 'paidBy') return `<span class="chip chip-out">💳 ${esc(t('payerChip', { name: row.paidByName }))}</span>`;
    if (row.state === 'paid') return `<span class="chip chip-done">✓ ${esc(row.byWallet ? t('payByWallet') : t('payPaid'))}</span>`;
    if (row.state === 'reported') return `<span class="chip chip-picking">${esc(t('payReported'))}</span>`;
    if (row.state === 'carried') { const to = S.carts.find(x => x.id === row.carriedTo); return `<span class="chip chip-picking">↪ ${esc(t('payCarried', { a: C.fmtMoney(row.carriedOwed), when: to ? fmtDate(to.createdAt) : '' }))}</span>`; }
    const pr = pairs()[c.ownerId] && pairs()[c.ownerId][row.key];
    if (pr && pr.balance >= -0.009) return `<span class="chip chip-done">✓ ${esc(t('paySettledLater'))}</span>`;
    if (row.state === 'partial') return `<span class="chip chip-picking">${esc(t('payPartial', { a: C.fmtMoney(row.paid), b: C.fmtMoney(row.net) }))}</span>`;
    return `<span class="chip chip-warn">${esc(t('payUnpaid'))}</span>`;
  }

  function myDebts() {
    const P = pairs(); const owe = [], credit = [];
    for (const h of Object.keys(P)) {
      const p = P[h][me()];
      if (!p) continue;
      if (p.balance < -0.009) owe.push(p); else if (p.balance > 0.009) credit.push(p);
    }
    return { owe, credit };
  }
  function owedToMe() {
    const mine = pairs()[me()] || {};
    return Object.values(mine).filter(p => p.balance < -0.009).sort((a, b) => a.balance - b.balance);
  }
  function pendingForMe() {
    const out = [];
    for (const c of S.carts) {
      if (c.ownerId !== me()) continue;
      for (const k of Object.keys(c.payments || {})) if (c.payments[k] && c.payments[k].status === 'reported') out.push({ c, key: k, p: c.payments[k] });
    }
    return out;
  }

  function moneySummary() {
    const { owe, credit } = myDebts();
    const toMe = owedToMe();
    const pend = pendingForMe();
    if (!owe.length && !credit.length && !toMe.length && !pend.length) return '';
    const tot = list => C.round2(list.reduce((s, p) => s + Math.abs(p.balance), 0));
    return `<button class="money-card" data-act="nav" data-to="money">
      ${owe.length ? `<span class="mc-row warn"><span>${esc(t('youOwe'))}</span><b class="tnum">${esc(money(tot(owe)))}</b><small>${esc(owe.map(p => p.hostName).join(comma()))}</small></span>` : ''}
      ${toMe.length ? `<span class="mc-row"><span>${esc(t('owedToYou'))}</span><b class="tnum">${esc(money(tot(toMe)))}</b><small>${esc(t('peopleN', { n: toMe.length }))}</small></span>` : ''}
      ${credit.length ? `<span class="mc-row ok"><span>${esc(t('yourCredit'))}</span><b class="tnum">${esc(money(tot(credit)))}</b><small>${esc(credit.map(p => p.hostName).join(comma()))}</small></span>` : ''}
      ${pend.length ? `<span class="mc-row sun"><span>${esc(t('toConfirm'))}</span><b class="tnum">${pend.length}</b><small>${esc(t('toConfirmHint'))}</small></span>` : ''}
    </button>`;
  }

  /* ---------- start a new order ---------- */
  function viewNewOrder() {
    const def = new Date(groupClose(S.sel.length === 1 ? S.restaurants.find(x => x.id === S.sel[0]) : null));
    const hh = String(def.getHours()).padStart(2, '0'), mm = String(Math.ceil(def.getMinutes() / 5) * 5 % 60).padStart(2, '0');
    const q = S.restQuery.trim().toLowerCase();
    const all = S.restaurants.slice().sort((a, b) => (b.lastOrderedAt || 0) - (a.lastOrderedAt || 0));
    const list = all.filter(r => reachOf(r).state !== 'far'), far = all.filter(r => reachOf(r).state === 'far');
    if (far.length) S.sel = S.sel.filter(id => !far.some(r => r.id === id));
    const n = S.sel.length;
    return `${back('home')}
      <h1>${esc(t('newOrder'))}</h1>
      <form class="form" data-submit="createCart" novalidate>
        ${S.groups.length > 1 ? `<label class="field"><span>${esc(t('pickGroup'))}</span><select id="nc-group" data-change="pickGroup">${S.groups.map(g => `<option value="${esc(g.id)}"${g.id === S.gid ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>` : ''}
        <section class="panel">
          <div class="section-head"><p class="label">${esc(t('pickRest'))}</p><button type="button" class="ghost small" data-act="newRestaurant">${plusIcon()} ${esc(t('addRestaurant'))}</button></div>
          <p class="muted small-text">${esc(t('pickRestHint'))}</p>
          ${list.length > 5 ? `<input type="search" id="rest-search" data-input="restSearch" placeholder="${esc(t('searchRest'))}" value="${esc(S.restQuery)}">` : ''}
          ${list.length ? `<div class="rest-pick">${list.map(r => {
            const on = S.sel.includes(r.id);
            const f = r.fees || {};
            return `<label class="pick${on ? ' on' : ''}" data-name="${esc(r.name.toLowerCase())}"${q && !r.name.toLowerCase().includes(q) ? ' hidden' : ''}>
              <input type="checkbox" data-change="pickRest" value="${esc(r.id)}" ${on ? 'checked' : ''}>
              ${restLogo(r, r.name)}<span class="pick-main"><strong>${esc(r.name)} ${distChip(r)} ${starBadge(r.name)}</strong>
                <small class="muted">${esc(t('itemsCount', { n: (r.items || []).length }))} · ${esc(t('lastOrdered'))}: ${esc(fmtAgo(r.lastOrderedAt))}${f.delivery ? ' · ' + esc(t('delivery')) + ' ' + esc(C.fmtMoney(f.delivery)) : ''}</small></span>
              ${on && n > 1 ? `<span class="pick-n tnum">${S.sel.indexOf(r.id) + 1}</span>` : ''}
            </label>`;
          }).join('')}</div>` : `<p class="empty">${esc(t('noRestaurants'))}</p>`}
          ${!dPoint() && list.length ? `<p class="muted small-text">${esc(t('dpSetFirst'))}</p>` : ''}
          ${far.length ? `<details class="far-list"><summary>${esc(t('farGroup', { n: far.length }))}</summary>
            <p class="muted small-text">${esc(t('farHint'))}</p>
            <ul>${far.map(r => `<li><span>${esc(r.name)}</span>${distChip(r)}</li>`).join('')}</ul></details>` : ''}
        </section>
        <section class="panel">
          <div class="grid2">
            <label class="field"><span>${esc(t('closeTime'))}</span><input id="nc-time" name="time" type="time" value="${hh}:${mm}" class="tnum"><small>${esc(t('closeTimeHint'))}</small></label>
            <label class="field"><span>${esc(t('cartTitle'))}</span><input id="nc-title" name="title" placeholder="${esc(t('cartTitlePh'))}"></label>
          </div>
        </section>
        <section class="panel">
          <p class="label">${esc(t('payInfo'))}</p>
          <div class="set-col">
            <label class="field"><span>${esc(t('instapayAny'))}</span><input id="nc-insta" name="instapay" dir="ltr" value="${esc(instaValue(S.profile))}" placeholder="name@instapay / https://ipn.eg/…"></label>
          </div>
        </section>
        <button class="primary block big" type="submit" ${n ? '' : 'disabled'}>${esc(n > 1 ? t('startVote', { n }) : t('openCart'))}</button>
      </form>`;
  }

  /* ---------- cart ---------- */
  // which tab an order opens on: an open order on "mine"; a closed one on what's inside it —
  // the whole order for its host (or for anyone who didn't eat), the person's own order and bill otherwise
  function firstTab(c) {
    if (!c || isOpenStage(stageOf(c)) || stageOf(c) === 'voting') return 'mine';
    const m = (c.members || {})[me()];
    const ate = m && m.status !== 'out' && (m.items || []).length;
    if (isHost(c)) { const k = Object.keys(people(c)); return HOST_STEPS[Math.min(LAST_STEP, hostLife(c, stageOf(c), k.filter(x => ['none', 'picking'].includes(personStatus(c, x)))))][0]; }
    return ate ? 'mine' : 'bill';
  }
  function viewCart() {
    const c = cartById(S.route.id);
    if (!c) return back('home') + (awayToday() ? awayNote() : `<p class="empty">${esc(t('errLoad'))}</p>`);
    const st = stageOf(c);
    const host = isHost(c);
    const tab = S.route.tab || 'mine';
    const ppl = people(c);
    const keys = Object.keys(ppl);
    const waiting = keys.filter(k => ['none', 'picking'].includes(personStatus(c, k)));
    const left = c.closesAt - Date.now();
    let banner = '';
    if (host && st === 'ordering' && waiting.length && left <= (CFG.reminderMinutesBeforeClose || 15) * 60000) {
      banner = `<div class="banner warn"><span>${esc(t('reminderBanner', { t: fmtLeft(left), n: waiting.length }))}</span><button class="small primary" data-act="tab" data-tab="people">${esc(t('goRemind'))}</button></div>`;
    } else if (host && st === 'ordering' && !waiting.length && eaters(c).length) {
      banner = readyPanel(c, t('allDone'));
    } else if (host && st === 'closed' && c.stage === 'ordering' && !billed(c) && !eaters(c).length) {
      banner = emptyClosedPanel(c, keys.length);
    } else if (host && st === 'closed' && c.stage === 'ordering' && !c.lockedAt && !billed(c)) {
      const pick = stillPicking(c);
      banner = pick.length ? waitPanel(c, pick) : readyPanel(c, t('timeUpReady'));
    } else if (host && st === 'closed') {
      banner = `<div class="banner ok"><span>${esc(t('closedPlace'))}</span><span class="btn-row tight"><button class="small secondary" data-act="reopen">${esc(t('reopenShort'))}</button><button class="small primary" data-act="tab" data-tab="order">${esc(t('tabOrder'))}</button></span></div>`;
    } else if (billed(c) && !(host && hostCanFix(c))) {
      banner = `<div class="banner soft locked"><span>🔒 ${esc(t('billedLocked'))}</span></div>`;
    } else if (host && st === 'ordered') {
      banner = `<div class="banner soft"><span>${esc(t('orderedReopenHint'))}</span><button class="small secondary" data-act="reopen">${esc(t('reopenShort'))}</button></div>`;
    }
    const head = `${back('home')}
      <section class="cart-head">
        <div class="ch-title">
          <p class="eyebrow ch-group">${!c.solo && S.group ? `👥 ${esc(S.group.name)}${c.title ? ' · ' + esc(c.title) : ''}` : esc(c.title || fmtDate(c.createdAt))}</p>
          <h1 class="ch-name">${st !== 'voting' ? restLogo(c, c.restaurant.name) : ''}${esc(st === 'voting' ? t('votingTitle') : c.restaurant.name)}</h1>
          <p class="ch-date tnum">📅 ${esc(fmtDay(c.createdAt))} · <span class="muted">${esc(t('host'))}: ${esc(c.ownerId === me() ? t('you') : c.ownerName)}</span></p>
        </div>
        <div class="ch-status">
          ${statusChip(st)}
          ${isOpenStage(st) && (c.solo || st === 'voting') ? `<span class="clock tnum" data-countdown="${c.closesAt}"></span>` : ''}
          ${st === 'ordering' && !c.solo ? '' : `<small class="muted tnum">${esc(t(isOpenStage(st) ? 'closesAt' : 'closedAt', { t: fmtTime(c.closesAt) }))}</small>`}
        </div>
      </section>
      ${st === 'ordering' && !c.solo ? `<div class="big-clock"><span>${esc(t('bigClockLbl'))}</span><b class="tnum" data-bigclock="${c.closesAt}">${esc(clockTxt(c.closesAt - Date.now()))}</b><small class="muted tnum">${esc(t('closesAt', { t: fmtTime(c.closesAt) }))}</small></div>` : ''}
`;
    const alerts = `
      ${!host && inGrace(c, me()) ? `<div class="banner warn"><span>⏳ ${esc(t('graceMember'))}</span></div>` : ''}
      ${banner}
      ${(st === 'ordered' || st === 'settled') && !c.solo ? (c.arrivedAt
        ? `<p class="banner ok"><span>${esc(t('foodArrivedAt', { t: fmtTime(c.arrivedAt) }))}</span></p>`
        : '') : ''}
      ${c.solo ? `<p class="banner soft"><span>${esc(t('soloOrderedNote'))}</span></p>` : ''}
      ${st === 'ordered' || st === 'settled' ? rateCard(c) : ''}
      ${''/* the restaurant of a group order is fixed once it opens: nobody changes it (a wrong pick: close it and open a new one) */}
      ${st !== 'voting' && !host ? sourceBar(c, st, host) : ''}`;
    if (st === 'voting') return head + alerts + moreBox(c, st, host) + votingView(c);
    if (c.restaurant && !S.history[c.restaurant.name] && !isOpenStage(st)) { S.history[c.restaurant.name] = []; loadHistory(c.restaurant.name, true); }
    return host ? head + hostFlow(c, st, tab, keys, waiting, alerts) : head + memberFlow(c, st, alerts) + debtNotice(c, st);
  }
  /* a reminder only (nothing to choose): when someone opens an order while he still owes this host money,
     a big notice tells him how much and from which orders, and that it will be added to today's bill. Once per order. */
  function debtNotice(c, st) {
    if (!isOpenStage(st) || c.solo || isHost(c)) return '';
    const seenKey = 'tq.debtSeen.' + c.id;
    if (S.debtSeen && S.debtSeen[c.id] || LS.get(seenKey)) return '';
    const owe = C.round2(-(C.prevFor(moneyCarts(), c)[me()] || 0));
    if (owe < 0.5) return '';
    const list = (C.prevDetail(moneyCarts(), c)[me()] || []).filter(x => !x.credit);
    return `<div class="debt-notice-back" role="dialog" aria-modal="true" aria-labelledby="dn-t">
      <div class="debt-notice">
        <div class="dn-icon">💰</div>
        <h2 id="dn-t">${esc(t('dnTitle'))}</h2>
        <p class="dn-lead">${esc(t('dnLead', { name: (S.profile || {}).name || '', a: money(owe), host: c.ownerName || '' }))}</p>
        ${list.length ? `<ul class="dn-list tnum">${list.map(x => `<li><span>${esc(x.rest)} <small class="muted">· ${esc(fmtDate(x.at))}</small></span><b>${esc(money(x.due))}</b></li>`).join('')}</ul>` : ''}
        <p class="dn-note">📌 ${esc(t('dnNote'))}</p>
        <button class="primary block big" data-act="debtSeen">${esc(t('dnOk'))}</button>
      </div>
    </div>`;
  }

  /* the host's say over today's order: when it closes, and its charges (they start from the restaurant's and can be changed for this order only) */
  const hmOf = ms => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  function orderCtl(c, st) {
    if (!c || c.ext || !isHost(c) || st === 'voting') return '';
    const timeOk = st === 'ordering' || (st === 'closed' && !billed(c)), feesOk = feesOpen(c);
    if (!timeOk && !feesOk) return '';
    const e = c.estimate || {}, r = S.restaurants.find(x => x.id === c.restaurantId);
    const sum = [timeOk ? '⏱ ' + t(st === 'ordering' ? 'ocClosesAt' : 'ocClosedAt', { t: fmtTime(c.closesAt) }) : '',
      t('ocFeesSum', { d: money(C.num(e.delivery)), s: money(C.num(e.service) + C.num(e.tax) + C.num(e.tip)) }) + (c.feesOwn ? ' ✎' : '')].filter(Boolean).join(' · ');
    const sch = !c.solo && S.group && (S.group.ownerId === me() || isAdmin()) && S.group.id === (c.groupId || S.gid);
    const fee = (k, l) => `<label class="field"><span>${esc(t(l))}</span><input id="oc-${k}" class="tnum" inputmode="decimal" value="${C.num(e[k]) ? esc(e[k]) : ''}" placeholder="0"></label>`;
    return `<section class="panel oc-box${S.ocOpen ? ' open' : ''}">
      <button class="oc-head" data-act="ocToggle" aria-expanded="${!!S.ocOpen}"><span><strong>⚙️ ${esc(t('ocTitle'))}</strong><small class="muted">${esc(sum)}</small></span><b aria-hidden="true">${S.ocOpen ? '▴' : '▾'}</b></button>
      ${S.ocOpen ? `<div class="oc-body">
        ${timeOk ? `<div class="oc-part"><p class="label">⏱ ${esc(t(st === 'ordering' ? 'timeCtl' : 'timeCtlClosed'))}</p>
          <div class="oc-time"><label class="field"><span>${esc(t('ocCloseAt'))}</span><input id="oc-close" type="time" value="${esc(hmOf(Math.max(c.closesAt, Date.now())))}"></label>
            <button class="primary small" data-act="ocSetClose">${esc(t('ocSetBtn'))}</button></div>
          <div class="time-ctl">
            <button class="secondary small" data-act="extend" data-min="10">+10 ${esc(t('minShort'))}</button>
            <button class="secondary small" data-act="extend" data-min="30">+30 ${esc(t('minShort'))}</button>
            <button class="secondary small" data-act="extend" data-min="60">+${esc(t('hourShort'))}</button>
            ${st === 'ordering' ? `<button class="danger-ghost small" data-act="closeCart">${esc(t('closeNow'))}</button>` : ''}</div>
          ${r && r.orderTo ? `<small class="muted">${esc(t('ocRestHours', { r: r.name, f: r.orderFrom ? hm12(r.orderFrom) : '—', to: hm12(r.orderTo) }))}</small>` : ''}</div>` : ''}
        ${feesOk ? `<div class="oc-part"><p class="label">💵 ${esc(t('ocFeesTitle'))}</p>
          <p class="muted small-text">${esc(c.feesOwn ? t('ocFeesOwn') : t('ocFeesFromRest', { r: c.restaurant ? c.restaurant.name : '' }))}</p>
          <div class="grid4">${fee('delivery', 'delivery')}${fee('service', 'serviceAmt')}${fee('tax', 'taxAmt')}${fee('tip', 'tipUsual')}</div>
          <div class="btn-row"><button class="primary small" data-act="ocSaveFees">${esc(t('ocSaveFees'))}</button>
            ${c.feesOwn && r ? `<button class="ghost small" data-act="ocResetFees">↺ ${esc(t('ocResetFees'))}</button>` : ''}</div></div>` : ''}
        ${sch ? `<div class="oc-part"><button class="ghost small" data-act="ocSch">⏰ ${esc(S.ocSch ? t('ocSchHide') : t('ocSchShow'))}</button>
          ${S.ocSch ? scheduleView(S.group) : (S.group.schedule && S.group.schedule.on ? `<small class="muted">${esc(scheduleText(S.group.schedule))}</small>` : `<small class="muted">${esc(t('ocSchOff'))}</small>`)}</div>` : ''}
      </div>` : ''}
    </section>`;
  }

  /* the extras that are needed now and then: sharing the link, ordering alone — folded under "More" */
  function moreBox(c, st, host) {
    const parts = [];
    if (!host && isOpenStage(st) && !c.solo) parts.push(shareBox(c, st));
    if (!host && !c.solo && st === 'ordering' && personStatus(c, me()) !== 'out' && S.restaurants.length > 1)
      parts.push(`<button class="ghost small" data-act="goSolo" data-id="${esc(c.id)}">${esc(S.confirmKey === 'solo:' + c.id ? t('soloConfirm') : t('soloInstead', { rest: c.restaurant.name }))}</button>`);
    if (!parts.length) return '';
    return `<details class="more-box"><summary>⋯ ${esc(t('moreLbl'))} <small class="muted">${esc(host ? t('moreHintHost') : t('moreHint'))}</small></summary><div class="more-body">${parts.join('')}</div></details>`;
  }

  /* members: no tabs — one line of steps (pick → done → food arrived → pay) and the one thing to do now */
  function memberStep(c, st) {
    const ps = personStatus(c, me());
    if (ps === 'out' && !(st === 'ordered' || st === 'settled')) return -1;
    if (st === 'ordering' || inGrace(c, me())) return ps === 'done' ? 1 : 0;
    if (st === 'closed') return 1;
    const row = billFor(c).rows.find(r => r.key === me());
    if (!row) return -1;
    if (row.isHost || ['paid', 'paidBy'].includes(row.state) || (pairs()[c.ownerId] && pairs()[c.ownerId][me()] && pairs()[c.ownerId][me()].balance >= -0.009)) return 4;
    return c.arrivedAt || billed(c) ? 3 : 2;
  }
  function memberFlow(c, st, alerts) {
    const step = memberStep(c, st);
    const waiting = Object.keys(people(c)).filter(k => ['none', 'picking'].includes(personStatus(c, k)));
    const life = hostLife(c, st, waiting);
    // members see the same stage bar as the host (where the whole order is), just not tappable
    const strip = c.solo ? '' : orderStageBar(c, st);
    const host = c.ownerId === me() ? t('you') : (c.ownerName || '');
    const say = step < 0 ? t('mNextOut')
      : life <= 1 ? t('mNext' + Math.min(step, 1))
      : life === 2 ? t('mNx2')
      : life === 3 ? ((c.handed || {})[me()] ? t('mNx3got') : t('mNx3', { host }))
      : life === 4 ? t('mNx4')
      : step >= 4 ? t('mNext4') : t('mNext3');
    const next = `<p class="next-line">${esc(say)}</p>`;
    const more = moreBox(c, st, false);
    if (life <= 1) return `${strip}${next}${alerts || ''}${more}<div class="tab-body">${needEmail() && step === 0 ? emailGate() : tabMine(c, st, false)}</div>`;
    // after the order is placed: the delivery clock while it's on the way, then the bill, my items folded under it
    return `${strip}${next}${life === 2 && !c.solo ? etaBox(c) : ''}${alerts || ''}${more}<div class="tab-body">${tabBill(c, st, false)}
      <details class="mine-fold"><summary>🧾 ${esc(t('myItemsTitle'))}</summary>${tabMine(c, st, false)}</details></div>`;
  }

  /* ordering needs an e-mail on the account (that's where a forgotten PIN's code goes) — asked once, right here */
  const needEmail = () => !isLocal() && !String((S.profile || {}).email || '').trim();
  function emailGate() {
    return `<form class="panel form email-gate" data-submit="emailGate" novalidate>
      <h3>📧 ${esc(t('egTitle'))}</h3>
      <p class="muted">${esc(t('egWhy'))}</p>
      <label class="field"><span>${esc(t('emailLbl'))}</span><input id="eg-email" name="email" type="email" dir="ltr" autocomplete="email" inputmode="email" placeholder="name@example.com" required></label>
      <p class="form-error" id="eg-err"${S.egErr ? '' : ' hidden'}>${esc(S.egErr || '')}</p>
      <button class="primary block" type="submit">${esc(t('egBtn'))}</button>
    </form>`;
  }

  /* the host: one bar of stages instead of six tabs — collect → order → receipt → collect the money */
  function hostLife(c, st, waiting) {
    if (st === 'settled') return 6;
    // invoices sent (with or without a receipt) = collecting; a receipt or fixed prices = past the receipt step
    if (st === 'ordered') return c.invoices && Object.keys(c.invoices).length || c.receiptAt || c.pricesFixedAt && allHanded(c) ? 5 : !arrived(c) ? 2 : !allHanded(c) ? 3 : 4;
    if (st === 'closed' || (st === 'ordering' && !waiting.length)) return eaters(c).length ? 1 : 0;   // nobody ordered: still the collecting step
    return 0;
  }
  const HOST_STEPS = [['people', 'mine'], ['order'], ['way'], ['dist'], ['receipt'], ['sheet', 'bill', 'collect']];
  function orderStageBar(c, st) {
    const keys = Object.keys(people(c)), waiting = keys.filter(k => ['none', 'picking'].includes(personStatus(c, k)));
    const life = hostLife(c, st, waiting);
    return `<nav class="steps host view-only" aria-label="${esc(t('stagesLbl'))}">${hostStepNames().map((n, i) => `<button type="button" tabindex="-1" aria-current="${i === life ? 'step' : 'false'}" class="${i < life ? 'done' : i === life ? 'now sel' : ''}"><i>${i < life ? '✓' : i + 1}</i><span>${esc(n)}</span></button>`).join('')}</nav>`;
  }
  const LAST_STEP = HOST_STEPS.length - 1;
  const hostStepNames = () => [t('hStep1'), t('hStep2'), t('hStepWay'), t('hStepDist'), t('hStep3'), t('hStep4')];
  const CUTOFF = 1796162400000;   // orders before 2 Dec 2026 had no on-the-way / hand-out stages
  const arrived = c => !!c.arrivedAt || C.num(c.createdAt) < CUTOFF;
  // when the food should be here: the restaurant's usual delivery time (default 45 minutes) from the moment it was ordered
  const etaMinOf = c => C.num(c.etaMin) || C.num((S.restaurants.find(r => r.id === c.restaurantId) || {}).etaMin) || 45;
  const etaOf = c => C.num(c.orderedAt || c.closesAt) + etaMinOf(c) * 60000;
  /* "on the way": just the essentials — a delivery scooter riding from the restaurant to us, the countdown, and one
     button for when the food is here */
  function onTheWay(c) {
    const from = C.num(c.orderedAt || c.closesAt), to = etaOf(c), now = Date.now();
    const pct = c.arrivedAt ? 100 : Math.max(3, Math.min(92, Math.round((now - from) / Math.max(1, to - from) * 100)));
    return `<section class="otw${c.arrivedAt ? ' came' : ''}">
      <div class="otw-road" aria-hidden="true">
        <span class="otw-end otw-rest">🏪</span>
        <span class="otw-track"><i style="width:${pct}%"></i></span>
        <span class="otw-bike" style="inset-inline-start:calc(${pct}% * .82 + 6%)">🛵</span>
        <span class="otw-end otw-home">🏢</span>
      </div>
      <p class="otw-rest-name">${esc(c.arrivedAt ? t('otwCame') : t('otwOnWay', { r: (c.restaurant && c.restaurant.name) || '' }))}</p>
      ${etaBox(c)}
      ${!c.arrivedAt ? `<button class="primary block big arrived-btn" data-act="foodArrived">🛵 ${esc(t('foodArrivedBtn'))}</button>` : ''}
    </section>`;
  }
  function etaBox(c) {
    // the food came: the clock stops and says how long it took (and how early/late against the usual time)
    if (c.arrivedAt) {
      const took = Math.max(0, Math.round((C.num(c.arrivedAt) - C.num(c.orderedAt || c.closesAt)) / 60000)), off = Math.round((C.num(c.arrivedAt) - etaOf(c)) / 60000);
      return `<div class="eta-box done${off > 0 ? ' late' : ''}"><span>${esc(t('etaCame'))}</span><b class="tnum">${esc(t('etaMin', { m: took }))}</b><small class="muted">${esc(off > 0 ? t('etaCameLate', { m: off, e: etaMinOf(c) }) : off < 0 ? t('etaCameEarly', { m: -off, e: etaMinOf(c) }) : t('etaCameOnTime', { e: etaMinOf(c) }))}</small></div>`;
    }
    const left = etaOf(c) - Date.now();
    return `<div class="eta-box${left < 0 ? ' late' : ''}"><span data-eta-lbl>${esc(left < 0 ? t('etaLate') : t('etaLeft'))}</span><b class="tnum" data-eta="${etaOf(c)}">${esc(clockTxt(Math.abs(left)))}</b><small class="muted">${esc(t('etaAt', { t: fmtTime(etaOf(c)), m: etaMinOf(c) }))}</small></div>`;
  }
  // food hand-out: the people who ordered something, and whether each got their food
  const eaters = c => Object.keys(people(c)).filter(k => personStatus(c, k) !== 'out' && ((c.members || {})[k] || {}).items && c.members[k].items.length);
  const allHanded = c => { if (C.num(c.createdAt) < CUTOFF) return true;   // orders before the hand-out stage (2 Dec 2026) count as handed out
    const e = eaters(c); return e.length > 0 && e.every(k => (c.handed || {})[k]); };
  function hostFlow(c, st, tab, keys, waiting, alerts) {
    const life = hostLife(c, st, waiting);
    // opening the order, or the order moving on, lands on the stage it has reached; a stage tapped by hand stays until then
    const want = Math.min(life, LAST_STEP);
    if (S.route._life === undefined || S.route._life !== life) {
      const keep = S.route._life === undefined && S.route.keep;
      Object.defineProperty(S.route, '_life', { value: life, writable: true, configurable: true, enumerable: false });
      if (!keep && !HOST_STEPS[want].includes(tab)) { tab = HOST_STEPS[want][0]; S.route.tab = tab; S.lastRouteKey = JSON.stringify(S.route); }
    }
    const sel = Math.max(0, HOST_STEPS.findIndex(x => x.includes(tab)));
    const names = hostStepNames();
    const strip = `<nav class="steps host" role="tablist">${names.map((n, i) => `<button role="tab" aria-selected="${i === sel}" class="${i < life ? 'done' : i === life ? 'now' : ''}${i === sel ? ' sel' : ''}" data-act="hostStep" data-tab="${HOST_STEPS[i][0]}"><i>${i < life ? '✓' : i + 1}</i><span>${esc(n)}${i === 0 ? ` <small class="tnum">${keys.length - waiting.length}/${keys.length}</small>` : ''}</span></button>`).join('')}</nav>`;
    const next = `<p class="next-line">${esc(t('hNx' + Math.min(life, 6)))}</p>`;
    const seg = (pairs2) => `<div class="seg small step-seg">${pairs2.map(([k, l]) => `<button class="${tab === k ? 'on' : ''}" data-act="tab" data-tab="${k}">${l}</button>`).join('')}</div>`;
    const ppl = people(c);
    let body = '';
    if (sel === 0) body = `${!c.solo && !billed(c) ? doneBoard(c) : ''}${seg([['people', esc(t('hSegPeople'))], ['mine', esc(ppl[me()] ? t('hSegMine') : t('tabForOthers'))]])}
      ${isOpenStage(st) && !c.solo && tab === 'people' ? shareBox(c, st) + seatsBar(c) : ''}
      ${tab === 'mine' ? (needEmail() && isOpenStage(st) ? emailGate() : tabMine(c, st, true)) : tabPeople(c, st, true)}`;
    else if (sel === 1) body = tabOrder(c, st, true);
    else if (sel === 2) body = onTheWay(c);
    else if (sel === 3) body = tabDist(c, st);
    else if (sel === 4) body = tabBill(c, st, true);
    else body = `${seg([['sheet', esc(t('hSegSheet'))], ['bill', esc(t('hSegBill'))]])}${tabBill(c, st, true)}`;
    // what to do now (and its banner, like "ready, let's order") belongs to the stage the order is at; another stage tapped by hand shows its own content only
    const atNow = sel === want;
    const goNow = atNow ? '' : `<p class="next-line other-step"><button class="ghost small" data-act="hostStep" data-tab="${HOST_STEPS[want][0]}">↩ ${esc(t('backToNow', { s: names[want] }))}</button></p>`;
    return `${LS.get('tarweeqa.hint.nav') ? hintBox('host', t('hintHost')) : ''}${strip}${atNow ? next + (alerts || '') : goNow}${st !== 'voting' && sel <= 1 ? sourceBar(c, st, true) : ''}${sel <= 1 ? orderCtl(c, st) + moreBox(c, st, true) : ''}<div class="tab-body">${body}</div>`;
  }

  /* hand out the food: each person, what they ordered, and a tap when they got it */
  function tabDist(c, st) {
    const miss = k => ((c.members || {})[k] || {}).missing || [];
    const ks = eaters(c).concat(Object.keys(c.members || {}).filter(k => miss(k).length && !eaters(c).includes(k))), H = c.handed || {}, ppl = people(c);
    // a missing item can be marked any time before the account is closed; sent invoices update themselves
    const canMiss = isHost(c) && stageOf(c) !== 'settled';
    if (!ks.length) return `<p class="empty">${esc(t('distEmpty'))}</p>`;
    const done = ks.filter(k => H[k]).length;
    const nameOf = k => k === me() ? t('you') : ((ppl[k] || {}).name || (c.members[k] || {}).name || '—');
    const order = ks.slice().sort((a, b) => (!!H[a] - !!H[b]) || nameOf(a).localeCompare(nameOf(b), 'ar'));
    // a clean card per person: who, how many items, one big "got it". An item's options (didn't come / someone else's)
    // open when the item itself is tapped — so the list reads like a receipt, not a wall of buttons
    const open = S.distItem && S.distItem.cid === c.id ? S.distItem : {};
    const row = k => {
      const m = c.members[k], got = !!H[k], ms = m.missing || [];
      const n = (m.items || []).reduce((x, it) => x + C.num(it.qty), 0);
      const expanded = !got || open.k === k && open.card;
      const item = (it, i, missing) => {
        const isOpen = open.k === k && open.i === i && !!open.miss === !!missing;
        const acts = missing ? `<button class="dci-btn ok" data-act="missBack" data-k="${esc(k)}" data-i="${i}">↩ ${esc(t('missBack'))}</button>`
          : `<button class="dci-btn bad" data-act="missOne" data-k="${esc(k)}" data-i="${i}">✕ ${esc(C.num(it.qty) > 1 ? t('missOneOf') : t('missBtn'))}</button>${!it.shared ? `<button class="dci-btn" data-act="moveItemOpen" data-key="${esc(k)}" data-idx="${i}">⇄ ${esc(t('swapBtn'))}</button>` : ''}`;
        return `<li class="dci${isOpen ? ' open' : ''}${missing ? ' missing' : ''}">
          <button class="dci-row" ${canMiss ? `data-act="distItem" data-k="${esc(k)}" data-i="${i}"${missing ? ' data-miss="1"' : ''}` : 'disabled'}>
            <span class="dci-q tnum">${esc(it.qty)}</span>
            <span class="dci-n">${missing ? `<s>${esc(C.fixSpelling(it.name))}</s>` : esc(C.fixSpelling(it.name))}${optChip(it)}${it.note ? ` <small class="muted">— ${esc(it.note)}</small>` : ''}${missing ? ` <small class="miss-tag">${esc(t('missTag'))}</small>` : ''}</span>
            ${canMiss ? `<span class="dci-more" aria-hidden="true">${isOpen ? '✕' : '⋯'}</span>` : ''}
          </button>
          ${isOpen && canMiss ? `<div class="dci-acts">${acts}</div>` : ''}
          ${!missing && S.moveItem && S.moveItem.cid === c.id && S.moveItem.k === k && S.moveItem.idx === i ? moveItemPicker(c, k, i) : ''}
        </li>`;
      };
      return `<li class="dcard${got ? ' got' : ''}">
        <div class="dc-head"${got ? ` data-act="distCard" data-k="${esc(k)}" role="button"` : ''}>
          ${av(nameOf(k), k)}
          <span class="dc-who"><strong>${esc(nameOf(k))}</strong><small class="muted tnum">${esc(t('distItemsN', { n }))}${got ? ' · ✓ ' + esc(t('distGotAt', { t: fmtTime(H[k]) })) : ''}${ms.length ? ' · ' + esc(t('distMissN', { n: ms.reduce((x, it) => x + C.num(it.qty), 0) })) : ''}</small></span>
          ${got ? `<span class="dc-ok" aria-hidden="true">✓</span>` : hostCanFix(c) ? `<button class="dc-edit" data-act="orderFor" data-key="${esc(k)}" aria-label="${esc(t('editHisOrder'))}">✎</button>` : ''}
        </div>
        ${expanded ? `<ul class="dc-items">${(m.items || []).map((it, i) => item(it, i, false)).join('')}${ms.map((it, i) => item(it, i, true)).join('')}</ul>` : ''}
        ${got ? (expanded ? `<button class="ghost small dc-undo" data-act="handOut" data-k="${esc(k)}">${esc(t('distUndo'))}</button>` : '')
          : `<button class="primary block dc-give" data-act="handOut" data-k="${esc(k)}">${esc(ms.length ? t('distGivePart') : t('distGive'))}</button>`}
      </li>`;
    };
    return `${!c.arrivedAt && !c.solo ? `<button class="secondary block arrived-btn" data-act="foodArrived">🛵 ${esc(t('foodArrivedBtn'))}</button>` : ''}
      <div class="dist-head"><strong class="tnum">${esc(t('distCount', { d: done, n: ks.length }))}</strong>
        <span class="dist-bar" aria-hidden="true"><i style="width:${Math.round(done / ks.length * 100)}%"></i></span></div>
      ${missSummary(c, ks, nameOf)}
      ${canMiss ? `<p class="muted small-text dist-tip">💡 ${esc(t('distTip'))}</p>` : ''}
      <ul class="dist-list dcards">${order.map(row).join('')}</ul>
      ${done === ks.length ? `<p class="banner ok"><span>${esc(t('distAll'))}</span><button class="primary small" data-act="hostStep" data-tab="receipt">${esc(t('distToReceipt'))} ›</button></p>` : ''}`;
  }

  // items the restaurant didn't send → the refund list: what to complain about, a ready complaint text, and where the refund stands
  function missingOf(c) {
    const all = [];
    for (const k of Object.keys(c.members || {})) for (const it of ((c.members[k] || {}).missing || [])) all.push({ k, it });
    return all;
  }
  function refundInfo(c) {
    const all = missingOf(c);
    const n = all.reduce((x, a) => x + C.num(a.it.qty), 0), val = C.round2(all.reduce((x, a) => x + C.num(a.it.price) * C.num(a.it.qty), 0));
    return { all, n, val, R: c.refund || {} };
  }
  function complaintText(c, info) {
    const agg = {};
    for (const a of info.all) { const nm = C.fixSpelling(a.it.name) + (C.optText(a.it) ? ' (' + C.optText(a.it) + ')' : ''); agg[nm] = (agg[nm] || 0) + C.num(a.it.qty); }
    return t('rfText', { rest: (c.restaurant && c.restaurant.name) || '', date: fmtDate(c.createdAt), time: fmtTime(c.orderedAt || c.createdAt),
      items: Object.entries(agg).map(([nm, q]) => '• ' + q + '× ' + nm).join('\n'), a: money(info.val) });
  }
  function missSummary(c, ks, nameOf) {
    const info = refundInfo(c); if (!info.all.length) return '';
    const R = info.R, host = isHost(c);
    const status = R.refundedAt ? 'done' : R.filedAt ? 'filed' : 'open';
    const txt = complaintText(c, info);
    return `<section class="panel refund-box rf-${status}">
      <div class="rf-head"><strong>🧾 ${esc(t('rfTitle'))}</strong><span class="rf-st">${esc(t('rfSt_' + status))}</span></div>
      <p class="muted small-text">${esc(t('rfSub', { n: info.n, a: money(info.val) }))}</p>
      <ul class="plain tnum rf-list">${info.all.map(a => `<li><span><b>${esc(a.it.qty)}×</b> ${esc(C.fixSpelling(a.it.name))} <small class="muted">— ${esc(nameOf ? nameOf(a.k) : ((c.members[a.k] || {}).name || ''))}</small></span><b>${esc(C.fmtMoney(C.num(a.it.price) * C.num(a.it.qty)))}</b></li>`).join('')}
        <li class="rf-total"><span>${esc(t('rfTotal'))}</span><b>${esc(money(info.val))}</b></li></ul>
      ${R.refundedAt ? `<p class="rf-note ok">✓ ${esc(t('rfDoneAt', { a: money(C.num(R.amount)), d: fmtDate(R.refundedAt) }))}</p>` : R.filedAt ? `<p class="rf-note">📨 ${esc(t('rfFiledAt', { d: fmtDate(R.filedAt), t: fmtTime(R.filedAt) }))}</p>` : ''}
      ${host ? `<div class="btn-row rf-btns">
        <button class="secondary small" data-act="copyInvoiceLink" data-text="${esc(txt)}">📋 ${esc(t('rfCopy'))}</button>
        ${wa(waLink('', txt), t('rfShare'))}
        ${!R.filedAt && !R.refundedAt ? `<button class="ghost small" data-act="rfFiled">📨 ${esc(t('rfMarkFiled'))}</button>` : ''}
      </div>
      ${R.refundedAt ? `<button class="ghost small" data-act="rfUndo">${esc(t('rfUndo'))}</button>` : `<div class="ledger-pay rf-pay">
        <label><span>💵 ${esc(t('rfGot'))}</span><input type="number" inputmode="decimal" min="0" step="0.01" id="rfAmt" value="${esc(String(info.val))}"></label>
        <button class="primary small" data-act="rfDone">${esc(t('rfMarkDone'))}</button>
      </div>`}` : ''}
    </section>`;
  }
  // the host's open refunds across this group's orders (money view)
  function refundsPanel() {
    const list = (S.carts || []).filter(c => isHost(c) && missingOf(c).length && !(c.refund || {}).refundedAt).sort((a, b) => b.createdAt - a.createdAt);
    if (!list.length) return '';
    return `<section class="panel refund-box rf-open"><div class="rf-head"><strong>🧾 ${esc(t('rfOpenT', { n: list.length }))}</strong></div>
      <ul class="plain tnum rf-list">${list.map(c => { const i = refundInfo(c); return `<li><span>${esc((c.restaurant && c.restaurant.name) || '')} <small class="muted">· ${esc(fmtDate(c.createdAt))} · ${esc(t((c.refund || {}).filedAt ? 'rfSt_filed' : 'rfSt_open'))}</small></span>
        <button class="ghost small" data-act="openCart" data-id="${esc(c.id)}" data-tab="dist">${esc(money(i.val))} ›</button></li>`; }).join('')}</ul></section>`;
  }

  /* where this order is placed from; the host switches it when the restaurant doesn't answer or won't deliver */
  // an order that has been billed (invoices out, a receipt saved, or money paid) is a record now: view only, no reopening
  const billed = c => !!c && (stageOf(c) === 'settled' || (stageOf(c) === 'ordered' && (srcLocked(c) || Object.keys(c.invoices || {}).length > 0)));
  // charges can still follow the restaurant: nobody got an invoice or paid yet (a saved receipt alone doesn't stop it)
  const feesOpen = c => !!c && stageOf(c) !== 'settled' && !Object.keys(c.invoices || {}).length;
  // the host may still fix items (a wrong item from the restaurant) until a receipt is saved or invoices go out — even if someone already paid
  // (their payment stays; any difference lands in their wallet or on their next bill)
  const hostCanFix = c => !!c && stageOf(c) !== 'settled' && !c.receiptAt && !Object.keys(c.invoices || {}).length;
  const srcLocked = c => !!c.receiptAt || Object.values(c.payments || {}).some(p => p && (p.status === 'confirmed' || p.status === 'reported'));
  function sourceBar(c, st, host) {
    const I = srcInfo(c);
    const cur = I.list.find(x => x.id === I.cur);
    const usable = I.list.filter(x => x.id === I.cur || C.menuFor(I.menuAll, x.id, I.def).length);
    const can = host && (st === 'ordering' || st === 'closed') && !srcLocked(c) && usable.length > 1;
    const droppedKeys = Object.keys(c.members || {}).filter(k => k !== me() && ((c.members[k] || {}).dropped || []).length && !(c.members[k] || {}).done && (c.members[k] || {}).status !== 'out');
    let html = '';
    if (can) {
      const warnId = (S.confirmKey || '').startsWith('src:') ? S.confirmKey.slice(4) : null;
      let warn = '';
      if (warnId) {
        const res = C.switchSource(c, I.menuAll, warnId, I.def, I.cur);
        const names = Array.from(new Set(res.affected.flatMap(k => (res.members[k].dropped || []).map(d => C.fixSpelling(d.name)))));
        warn = `<p class="form-error">${esc(t('srcSwitchWarn', { s: srcName(I.list.find(x => x.id === warnId)), items: names.join(comma()), n: res.affected.length }))}</p>`;
      }
      html = `<section class="panel src-bar">
        <div class="src-row"><span class="label">${esc(t('orderFrom'))}</span>
          <div class="seg small" role="group">${usable.map(x => `<button class="${x.id === I.cur ? 'on' : ''}${warnId === x.id ? ' warn' : ''}" aria-pressed="${x.id === I.cur}" data-act="switchSource" data-id="${esc(x.id)}">${x.id === I.def ? '⭐ ' : ''}${esc(srcName(x))}</button>`).join('')}</div></div>
        ${warn || `<p class="muted small-text">${esc(t('srcSwitchHint'))}</p>`}
      </section>`;
    } else if (cur && I.list.length > 1) {
      html = `<p class="src-line small-text"><span class="muted">${esc(t('orderFrom'))}:</span> <b>${esc(srcName(cur))}</b>${host && srcLocked(c) ? ` <small class="muted">· ${esc(t('srcLocked'))}</small>` : ''}</p>`;
    }
    if (host && droppedKeys.length) {
      const ppl = people(c);
      html += `<section class="panel warn-soft src-dropped"><p class="label">⚠ ${esc(t('srcDroppedHost'))}</p><ul class="plain">${droppedKeys.map(k => {
        const m = c.members[k], who = (ppl[k] && ppl[k].name) || m.name || '';
        const items = (m.dropped || []).map(d => C.fixSpelling(d.name)).join(comma());
        const msg = t('srcDroppedMsg', { name: who, rest: c.restaurant.name, s: srcName(cur), items, link: cartLink(c) });
        const phone = (ppl[k] && ppl[k].phone) || m.phone || '';
        return `<li><span><b>${esc(who)}</b> <small class="muted">${esc(items)}</small></span>${wa(waLink(phone, msg), t('remind'), 'small')}</li>`;
      }).join('')}</ul></section>`;
    }
    return html;
  }
  // a person whose items aren't sold by the new source: what came out, so they can pick something else
  function droppedNotice(c, m) {
    if (!m || !(m.dropped || []).length || m.done || m.status === 'out') return '';
    const cur = srcInfo(c).list.find(x => x.id === srcInfo(c).cur);
    return `<section class="banner warn src-dropped-mine"><span><b>${esc(t('srcDroppedTitle', { s: srcName(cur) }))}</b><br>${esc(t('srcDroppedMine', { items: m.dropped.map(d => (C.num(d.qty) > 1 ? d.qty + ' × ' : '') + C.fixSpelling(d.name)).join(comma()) }))}</span></section>`;
  }
  // the same item's price on the order's other sources ("Talabat: 18")
  function altPrices(c, it) {
    const I = srcInfo(c);
    if (I.list.length < 2 || !it.prices) return '';
    const alts = I.list.filter(x => x.id !== I.cur && C.num(it.prices[x.id]) > 0 && C.num(it.prices[x.id]) !== C.num(it.price));
    return alts.length ? `<small class="dish-alt tnum">${alts.map(x => esc(t('srcAlt', { s: srcName(x), p: C.fmtMoney(it.prices[x.id]) }))).join(' · ')}</small>` : '';
  }
  function changeRestPanel(c) {
    if (!S.route.change) return `<button class="ghost small" data-act="changeRestOpen">⇄ ${esc(t('changeRest'))}</button>`;
    const ordered = Object.values(c.members || {}).filter(m => (m.items || []).length).length;
    const list = S.restaurants.filter(r => r.id !== c.restaurantId && reachOf(r).state !== 'far');
    const warnFor = (S.confirmKey || '').startsWith('chg:') ? S.confirmKey.slice(4) : null;
    return `<section class="panel">
      <div class="section-head"><p class="label">${esc(t('changeRest'))}</p><button class="ghost small" data-act="changeRestOpen">${esc(t('cancel'))}</button></div>
      <p class="muted small-text">${esc(t('changeRestHint'))}</p>
      ${warnFor ? `<p class="form-error">${esc(t('changeRestWarn', { n: ordered }))}</p>` : ''}
      <div class="quick-rests">${list.map(r => `<button class="quick-rest${warnFor === r.id ? ' on' : ''}" data-act="changeRest" data-id="${esc(r.id)}">${restLogo(r, r.name)}<span>${esc(r.name)}</span></button>`).join('')}</div>
    </section>`;
  }

  const clockTxt = ms => { const sec = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s2 = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(s2).padStart(2, '0'); };
  // closed and nobody ordered: it's just closed — open it again, or say you're not ordering today
  function emptyClosedPanel(c, n) {
    return `<div class="empty-closed">
      <p class="ec-title">🔒 ${esc(t('closedEmpty'))}</p>
      <p class="muted small-text">${esc(t('closedEmptySub', { n }))}</p>
      <div class="btn-row tight">
        <button class="secondary small" data-act="extend" data-min="15">↺ ${esc(t('reopenFor', { m: 15 }))}</button>
        <button class="secondary small" data-act="extend" data-min="30">↺ ${esc(t('reopenFor', { m: 30 }))}</button>
        <button class="${S.confirmKey === 'away' ? 'danger-ghost' : 'ghost'} small" data-act="hostAway">🙅 ${esc(S.confirmKey === 'away' ? t('awayConfirm') : t('awayBtn'))}</button>
      </div>
    </div>`;
  }
  function readyPanel(c, msg) {
    return `<div class="ready-panel"><p>${esc(msg)}</p><button class="go-green" data-act="readyOrder">✅ ${esc(t('readyBtn'))}</button></div>`;
  }
  function waitPanel(c, pick) {
    const ppl = people(c);
    return `<div class="wait-panel">
      <p class="wp-title">⏳ ${esc(t('waitTitle', { n: pick.length }))}</p>
      <ul>${pick.map(k => { const p = ppl[k] || (c.members || {})[k] || {}, m = (c.members || {})[k] || {};
        const n = (m.items || []).reduce((a, i) => a + C.num(i.qty), 0);
        return `<li><span><b>${esc(p.name || m.name || '')}</b> <small class="muted">${esc(t('waitItems', { n }))}</small></span>
          ${p.phone ? waRemind(c, k, waLink(p.phone, t('msgRemindLate', { name: p.name, rest: c.restaurant.name, link: cartLink(c) })), t('remind')) : ''}</li>`; }).join('')}</ul>
      <button class="danger-ghost small" data-act="readyOrder" data-force="1">${esc(t('goWithout'))}</button>
    </div>`;
  }

  /* an item went to the wrong person: move it (with its price and choices) to whoever it really belongs to */
  function moveItemPicker(c, k, idx) {
    const ppl = people(c), it = (((c.members || {})[k] || {}).items || [])[idx]; if (!it) return '';
    const others = Object.keys(ppl).filter(x => x !== k && ((c.members || {})[x] || {}).status !== 'out');
    return `<li class="mv-pick"><span class="label">⇄ ${esc(t('moveItemTo', { item: it.name }))}</span>
      <div class="mv-row">
        <select id="mv-to">${others.map(x => `<option value="${esc(x)}">${esc(ppl[x].name)}</option>`).join('')}</select>
        ${C.num(it.qty) > 1 ? `<label class="mv-qty">${esc(t('moveQty'))} <input id="mv-n" class="tnum" type="number" min="1" max="${C.num(it.qty)}" value="1" inputmode="numeric"></label>` : ''}
      </div>
      <div class="btn-row tight"><button class="primary small" data-act="moveItemGo">${esc(t('moveItemBtn'))}</button><button class="ghost small" data-act="moveItemCancel">${esc(t('cancel'))}</button></div>
      ${Object.keys(c.invoices || {}).length ? `<small class="muted">${esc(t('moveItemInvNote'))}</small>` : ''}
    </li>`;
  }

  function inviteText(c, st) {
    if (st === 'voting') {
      const names = (c.candidates || []).map(id => (c.candidateInfo[id] || {}).name).join(comma());
      return t('msgVote', { names, time: fmtTime(c.closesAt), link: cartLink(c) });
    }
    return t('msgInvite', { rest: c.restaurant.name, time: fmtTime(c.closesAt), link: cartLink(c) });
  }
  function shareBox(c, st) {
    const link = cartLink(c);
    return `<section class="share">
      <p class="label">${esc(t('shareTitle'))}</p>
      <div class="share-row">
        <a class="link" dir="ltr" href="${esc(link)}">${esc(link)}</a>
        <button class="secondary small" data-act="copy" data-text="${esc(link)}">${esc(t('copyLink'))}</button>
        ${wa(waLink('', inviteText(c, st)), t('shareWa'))}
      </div>
      ${isLocal() ? `<small class="muted">${esc(t('demoLinkNote'))}</small>` : ''}
    </section>`;
  }

  /* voting */
  function votingView(c) {
    const v = C.tallyVotes(c);
    const myVote = (c.votes || {})[me()];
    const host = isHost(c);
    const ppl = people(c);
    const voters = Object.keys(ppl).filter(k => !k.startsWith('g_'));
    const notVoted = voters.filter(k => !(c.votes || {})[k]);
    const max = Math.max(1, ...Object.values(v.counts));
    return `<section class="stack">
      <p class="muted">${esc(t('voteHint'))}</p>
      ${(c.candidates || []).map(id => {
        const info = c.candidateInfo[id] || {};
        const n = v.counts[id] || 0;
        const who = Object.keys(c.votes || {}).filter(k => c.votes[k] === id).map(k => (ppl[k] || {}).name).filter(Boolean);
        return `<div class="vote-card${myVote === id ? ' mine' : ''}">
          <div class="vc-head"><strong>${esc(info.name)}</strong><span class="tnum vc-n">${n}</span></div>
          <span class="bar"><i style="width:${Math.round(n / max * 100)}%"></i></span>
          <small class="muted">${esc(t('itemsCount', { n: info.items || 0 }))}${info.delivery ? ' · ' + esc(t('delivery')) + ' ' + esc(C.fmtMoney(info.delivery)) : ''}${who.length ? ' · ' + esc(who.join(comma())) : ''}</small>
          <div class="btn-row">
            <button class="${myVote === id ? 'primary' : 'secondary'} small" data-act="vote" data-id="${esc(id)}">${myVote === id ? '✓ ' + esc(t('yourVote')) : esc(t('voteFor'))}</button>
            ${host ? `<button class="ghost small" data-act="lockRest" data-id="${esc(id)}">${esc(t('pickThis'))}</button>` : ''}
          </div>
        </div>`;
      }).join('')}
      ${notVoted.length ? `<p class="muted small-text">${esc(t('notVoted'))}: ${esc(notVoted.map(k => ppl[k].name).join(comma()))}</p>` : ''}
      ${host && notVoted.length ? wa(waLink('', t('msgVoteRemind', { names: notVoted.map(k => ppl[k].name).join(comma()), link: cartLink(c) })), t('remindVoters'), 'block') : ''}
      ${host && v.leader && v.total ? `<button class="primary block big" data-act="lockRest" data-id="${esc(v.leader)}">${esc(t('lockLeader', { name: (c.candidateInfo[v.leader] || {}).name }))}</button>` : ''}
    </section>`;
  }

  /* my order (or the host ordering for someone) */
  // the person's latest earlier order that can be repeated here: same restaurant first, else any order whose items are all on this menu
  function lastOrderOf(c, key) {
    const byName = {}; for (const mi of c.menu || []) byName[C.normName(mi.name)] = mi;
    const prior = S.carts.filter(x => x.id !== c.id && x.createdAt < (c.createdAt || Date.now()) + 1 && x.members && x.members[key] && x.members[key].status !== 'out' && (x.members[key].items || []).length)
      .sort((a, b) => b.createdAt - a.createdAt);
    for (const x of prior) {
      const its = x.members[key].items.filter(i => C.num(i.qty) > 0 && !i.shared);
      if (!its.length) continue;
      const same = x.restaurantId === c.restaurantId;
      const found = its.filter(i => byName[C.normName(i.name)]);
      if (!same && found.length < its.length) continue;
      const use = same ? its : found;
      return { id: x.id, at: x.createdAt, rest: (x.restaurant || {}).name || '', items: use.map(i => { const mi = byName[C.normName(i.name)]; return Object.assign({}, i, mi ? { price: C.round2(C.num(mi.price) + C.optDelta(i)) } : {}); }),
        missing: same ? its.filter(i => !byName[C.normName(i.name)] && !i.custom).map(i => i.name) : [] };
    }
    return null;
  }
  function moneyNotice(c, key, prev, m) {
    if (prev > 0.009) return `<section class="banner ok wallet-note"><span>💰 ${esc(t('walletNotice', { a: money(prev) }))}</span></section>`;
    if (prev > -0.009) return '';
    const owed = -prev;
    const P = (pairs()[c.ownerId] || {})[key];
    const unpaid = P ? P.carts.filter(x => x.total - x.paid > 0.009) : [];
    const reported = unpaid.map(x => cartById(x.id)).filter(x => x && x.payments && x.payments[key] && x.payments[key].status === 'reported');
    const where = unpaid.slice(-3).map(x => (x.rest || t('order')) + ' (' + fmtAgo(x.at) + ')').join(comma());
    if (reported.length) return `<section class="banner soft"><span>⏳ ${esc(t('debtReported', { a: money(owed), host: c.ownerName }))}</span></section>`;
    if (m.carry === 'add') return `<section class="banner warn debt-note"><span>➕ ${esc(t('debtAdded', { a: money(owed) }))}</span><button class="ghost small" data-act="debtChoice" data-v="">${esc(t('change'))}</button></section>`;
    const pi = c.payInfo || {};
    const method = S.payMethod['o_' + c.ownerId] || 'instapay';
    return `<section class="panel debt-ask">
      <p class="label">⚠️ ${esc(t('debtAsk', { a: money(owed) }))}</p>
      <p class="muted small-text">${esc(t('debtFrom', { w: where }))}</p>
      ${m.carry === 'pay' ? `${payButtons(pi, owed)}
        <div class="pay-row">
          <div class="seg small">${METHODS.map(mt => `<button class="${method === mt ? 'on' : ''}" data-act="payMethod" data-key="o_${esc(c.ownerId)}" data-m="${mt}">${esc(t('method_' + mt))}</button>`).join('')}</div>
          <button class="primary small" data-act="reportDebt" data-host="${esc(c.ownerId)}">${esc(t('iPaidAll', { a: C.fmtMoney(owed) }))}</button>
        </div>
        <button class="ghost small" data-act="debtChoice" data-v="add">${esc(t('debtAddInstead'))}</button>`
      : `<div class="btn-row">
          <button class="primary" data-act="debtChoice" data-v="pay">💸 ${esc(t('debtPayNow'))}</button>
          <button class="secondary" data-act="debtChoice" data-v="add">➕ ${esc(t('debtAddToday'))}</button>
        </div>`}
    </section>`;
  }
  function tabMine(c, st, host) {
    const ppl = people(c);
    let key = (host && S.actFor && ppl[S.actFor]) ? S.actFor : me();
    // the manager doesn't order here: the screen is for ordering on behalf of someone
    if (!ppl[key] && host) { key = Object.keys(ppl).find(k => k !== me()) || me(); S.actFor = key; }
    if (!ppl[key] && !host) return `<p class="empty">${esc(t('notOrderingNote'))}</p>`;
    const m = (c.members || {})[key] || { items: [], status: null, done: false };
    const open = st === 'ordering' || inGrace(c, key);
    // the host can still fix items after ordering (wrong item, swap) until the bill is final (receipt saved / paid)
    // the host can still fix an order after the receipt and invoices (until the account is closed): invoices update themselves
    // the host/admin is never locked out: closing time, receipt, invoices or a closed account close it for the others only
    const canEdit = (open && !billed(c)) || (host && stageOf(c) !== 'cancelled');
    const items = m.items || [];
    const forOther = key !== me();
    const who = forOther ? ppl[key].name : '';
    if (!forOther && open && !items.length && seatFull(c, key)) return fullNote(c);

    // orders the host started for someone and didn't finish: one tap back to them
    const unfinished = host && !c.solo ? Object.keys(ppl).filter(k => k !== me() && k !== key && ((c.members || {})[k] || {}).items && c.members[k].items.length && !c.members[k].done && c.members[k].status !== 'out') : [];
    const pendingStrip = unfinished.length ? `<div class="pending-for">
        <p class="label">✏️ ${esc(t('pendingForT'))}</p>
        <div class="pf-chips">${unfinished.map(k => `<button class="pf-chip" data-act="orderFor" data-key="${esc(k)}">${av(ppl[k].name, k)}<span><b>${esc(ppl[k].name)}</b><small>${esc(t('basketCount', { n: c.members[k].items.reduce((x, i) => x + (i.qty || 1), 0) }))} · ${esc(t('psPicking'))}</small></span></button>`).join('')}</div>
      </div>` : '';
    const picker = host && !c.solo ? pendingStrip + `<label class="for-who"><span>${esc(t('orderingFor'))}</span>
      <select id="act-for" data-change="actFor">${Object.keys(ppl).map(k => `<option value="${esc(k)}"${k === key ? ' selected' : ''}>${esc(ppl[k].name)}${k === me() ? ' (' + esc(t('you')) + ')' : ''}</option>`).join('')}</select></label>` : '';

    const attend = canEdit && !c.solo ? `<div class="attend" role="group" aria-label="${esc(t('attendQ'))}">
        <p class="label">${esc(forOther ? t('attendQOther', { name: who }) : t('attendQ'))}</p>
        <div class="seg">
          <button class="${m.status && m.status !== 'out' ? 'on' : ''}" data-act="attend" data-v="in" aria-pressed="${m.status && m.status !== 'out'}">${esc(t('attendIn'))}</button>
          <button class="${m.status === 'out' ? 'on' : ''}" data-act="attend" data-v="out" aria-pressed="${m.status === 'out'}">${esc(t('attendOut'))}</button>
        </div>
      </div>` : '';

    if (m.status === 'out') {
      return `<section class="stack">${picker}${attend}<p class="empty">${esc(forOther ? t('outOther', { name: who }) : t('outOn'))}</p></section>`;
    }

    // live estimate
    const est = estFor(c, key);
    const prev = c.ownerId === key ? 0 : (prevFor(c)[key] || 0);
    const estBox = `<section class="estimate${est.total || est.paidByName ? '' : ' empty-est'}">
      <div class="est-top"><span>${esc(forOther ? t('estimateFor', { name: who }) : t('yourEstimate'))}</span><b class="tnum">≈ ${esc(money(est.total ? C.round2(est.total - prev) : 0))}</b></div>
      ${est.total || est.paidByName ? `<dl class="est-lines tnum">
        <div><dt>${esc(t('rowFood'))}</dt><dd>${esc(C.fmtMoney(est.sub))}</dd></div>
        ${est.delivery ? `<div><dt>${esc(t('estDelivery', { n: est.people }))}</dt><dd>${esc(C.fmtMoney(est.delivery))}</dd></div>` : ''}
        ${est.fees ? `<div><dt>${esc(t('rowFees'))}</dt><dd>${esc(C.fmtMoney(est.fees))}</dd></div>` : ''}
        ${est.tax ? `<div><dt>${esc(t('tax'))}</dt><dd>${esc(C.fmtMoney(est.tax))}</dd></div>` : ''}
        ${est.tq ? `<div><dt>${esc(c.tqFeeLabel || t('tqFeeLabel'))}</dt><dd>${esc(C.fmtMoney(est.tq))}</dd></div>` : ''}
        ${est.exempt ? `<div class="ok"><dt>${esc(t('hostExemptEst'))}</dt><dd>0</dd></div>` : ''}
        ${est.covers ? `<div class="pay-for"><dt>💳 ${esc(t('payForLabel', { name: est.coversNames.join(comma()) }))}</dt><dd>${esc(C.fmtMoney(est.covers))}</dd></div>` : ''}
        ${est.paidByName ? `<div class="ok"><dt>💳 ${esc(t('payerChipMe', { name: est.paidByName }))}</dt><dd>−${esc(C.fmtMoney(est.coveredTotal))}</dd></div>` : ''}
        ${prev > 0.009 ? `<div class="ok"><dt>${esc(t('prevCredit'))}</dt><dd>−${esc(C.fmtMoney(prev))}</dd></div>` : ''}
        ${prev < -0.009 ? `<div class="warn"><dt>${esc(t('prevDebt'))}</dt><dd>+${esc(C.fmtMoney(-prev))}</dd></div>` : ''}
      </dl>
      <small class="muted">${esc(items.some(i => i.noPrice) ? t('estimateNoPrice') : t('estimateNote'))}</small>
      <p class="b-note">ℹ️ ${esc(t('estDisclaimer'))}</p>` : `<small class="muted">${esc(items.some(i => i.noPrice) ? t('estimateNoPrice') : t('estimateEmpty'))}</small>`}
      ${key === c.ownerId && isHost(c) && !c.solo && items.length ? hostExemptSwitch(c, billFor(c)) : ''}
    </section>`;

    // the last order: "same as last time?" — shown as a question until he answers it
    let repeat = '';
    const rpKey = 'tarweeqa.rpSkip.' + c.id + '.' + key;
    if (canEdit && !items.length && m.status !== 'out' && !LS.get(rpKey)) {
      const last = lastOrderOf(c, key);
      if (last) {
        const li = last.items;
        repeat = `<section class="panel repeat-ask">
          <p class="label">🔁 ${esc(forOther ? t('rpAskOther', { name: who }) : t('rpAsk'))}</p>
          <p class="muted small-text">${esc(t('rpFrom', { r: last.rest, d: fmtAgo(last.at) === t('yesterday') ? t('yesterday') : fmtDate(last.at) }))}</p>
          <ul class="rp-items">${li.map(i => `<li><span>${esc((i.qty > 1 ? i.qty + ' × ' : '') + C.fixSpelling(i.name))}${C.itemNote(i) ? ` <small class="muted">${esc(C.itemNote(i))}</small>` : ''}</span><b class="tnum">${esc(C.fmtMoney(C.num(i.price) * C.num(i.qty)))}</b></li>`).join('')}</ul>
          ${last.missing.length ? `<p class="small-text warn-text">⚠ ${esc(t('rpMissing', { items: last.missing.map(C.fixSpelling).join(comma()) }))}</p>` : ''}
          <div class="btn-row">
            <button class="primary" data-act="repeatLast" data-id="${esc(last.id)}" data-done="1">✓ ${esc(t('rpYes'))}</button>
            <button class="secondary" data-act="repeatLast" data-id="${esc(last.id)}">✎ ${esc(t('rpEdit'))}</button>
            <button class="ghost" data-act="repeatSkip" data-k="${esc(rpKey)}">${esc(t('rpNo'))}</button>
          </div>
        </section>`;
      }
    }

    // money from before: a wallet to use up, or an unpaid share to pay now or add to today's bill
    const money0 = forOther || c.ownerId === key ? '' : moneyNotice(c, key, prev, m);

    const qtyById = {};
    for (const it of items) if (it.menuId) qtyById[it.menuId] = (qtyById[it.menuId] || 0) + C.num(it.qty);

    const myList = items.length ? `<ul class="my-items">${items.map(it => `<li>
        <div class="mi-top"><span class="mi-name">${esc(it.name)}${it.custom ? ` <small class="tag">${esc(t('notOnMenu'))}</small>` : ''}${(it.opts || []).length ? `<small class="mi-opts">${esc(C.optText(it))}${C.optDelta(it) ? ' · +' + esc(C.fmtMoney(C.optDelta(it))) : ''}</small>` : ''}</span><span class="mi-price tnum">${it.noPrice ? esc(t('priceLater')) : esc(money(C.num(it.price) * C.num(it.qty)))}</span></div>
        <div class="mi-ctrl">
          ${canEdit ? `<div class="stepper">
            <button data-act="qty" data-id="${esc(it.id)}" data-d="-1" aria-label="-">−</button>
            <span class="tnum">${esc(it.qty)}</span>
            <button data-act="qty" data-id="${esc(it.id)}" data-d="1" aria-label="+">+</button>
          </div>
          <input class="note" id="note-${esc(it.id)}" data-change="note" data-id="${esc(it.id)}" value="${esc(it.note || '')}" placeholder="${esc(t('notePh'))}">`
          : `<span class="tnum muted">× ${esc(it.qty)}</span>${it.note ? `<span class="muted">${esc(it.note)}</span>` : ''}`}
        </div></li>`).join('')}</ul>`
      : `<p class="empty small">${esc(canEdit ? t('emptyMine') : t('cartClosedNote'))}</p>`;

    let doneBlock = '';
    if (canEdit && items.length) {
      doneBlock = m.done
        ? `<div class="done-box on"><p>${esc(forOther ? t('doneOther', { name: who }) : t('doneOn'))}</p><button class="secondary small" data-act="undoDone">${esc(t('undoDone'))}</button></div>`
        : `<button class="primary block big" data-act="done">✓ ${esc(forOther ? t('doneForOther', { name: who }) : t('doneBtn'))}</button>`;
    }

    const q = S.menuQuery.trim().toLowerCase();
    const groups = groupByCategory(c.menu || []);
    const menu = canEdit ? `<section class="menu">
        <div class="section-head"><h2>${esc(t('menuTitle'))}</h2><small class="muted">${esc(c.restaurant.name)}</small></div>
        ${(() => { const n = todayLines(c, key).length; return n ? `<button class="secondary block today-btn" data-act="todayOpen">📋 ${esc(t('todayOpen'))} <small class="muted tnum">(${esc(t('itemsCount', { n }))})</small></button>` : ''; })()}
        <input type="search" id="menu-search" class="search" data-input="search" placeholder="${esc(t('search'))}" value="${esc(S.menuQuery)}">
        ${catTabs(groups, 'mc')}
        ${groups.map((g, gi) => `<div class="menu-group" id="mc-${gi}" data-group${q && !g.items.some(it => it.name.toLowerCase().includes(q)) ? ' hidden' : ''}>
          ${g.name || g.other ? catHead(g) : ''}
          <ul class="dishes">${g.items.map(it => {
            const n = qtyById[it.id] || 0;
            const mine = n ? items.filter(x => x.menuId === it.id).pop() : null;
            const og = C.groupsFor(it, c.optGroups);
            const add = og.length ? 'pickOpts' : 'addMenu';
            const hay = (it.name + ' ' + (it.desc || '')).toLowerCase();
            const ctl = n && mine ? `<div class="dish-step" role="group">
                  <button data-act="qty" data-id="${esc(mine.id)}" data-d="-1" aria-label="−">−</button>
                  <b class="tnum">${n}</b>
                  <button data-act="${add}" data-id="${esc(it.id)}" aria-label="+">+</button>
                </div>`
              : `<button class="dish-add" data-act="${add}" data-id="${esc(it.id)}" aria-label="${esc(t('addOne', { name: it.name }))}">${plusIcon()}</button>`;
            return `<li class="menu-item dish${n ? ' in' : ''}${it.photo ? ' has-pic' : ''}" data-name="${esc(hay)}"${q && !hay.includes(q) ? ' hidden' : ''}>
              <button class="dish-main" data-act="${add}" data-id="${esc(it.id)}" aria-label="${esc(t('addOne', { name: it.name }))}">
                <strong class="dish-name">${esc(it.name)}</strong>
                ${it.desc ? `<small class="dish-desc">${esc(it.desc)}</small>` : ''}
                ${og.length ? `<small class="dish-opts">${esc(og.map(g => g.name).join(' · '))}</small>` : ''}
                <span class="dish-price tnum">${esc(money(it.price))}</span>${altPrices(c, it)}
              </button>
              ${it.photo ? `<div class="dish-pic"><button class="dish-img" data-act="${add}" data-id="${esc(it.id)}" tabindex="-1" aria-hidden="true"><img src="${esc(it.photo)}" alt="" loading="lazy" decoding="async"></button>${ctl}</div>` : ctl}
            </li>`;
          }).join('')}</ul></div>`).join('')}
        <p class="empty small" id="no-match" hidden>${esc(t('noMatch'))}</p>
        <details class="panel custom">
          <summary>${esc(t('customItem'))}</summary>
          <form class="grid3 form" data-submit="customItem" novalidate>
            <label class="field"><span>${esc(t('itemName'))}</span><input id="ci-name" name="name" list="catalog" placeholder="${esc(t('customPh'))}"></label>
            <label class="field"><span>${esc(t('priceOpt'))}</span><input id="ci-price" name="price" inputmode="decimal" class="tnum"></label>
            <button class="secondary" type="submit">${esc(t('customAdd'))}</button>
          </form>
          <datalist id="catalog">${catalogNames(c).map(n => `<option value="${esc(n)}"></option>`).join('')}</datalist>
          <p class="muted small-text">${esc(t('customHint'))}</p>
        </details>
      </section>` : '';

    return `<section class="stack">
        ${picker}${attend}${droppedNotice(c, m)}${money0}${repeat}${estBox}
        <div class="section-head"><h2>${esc(forOther ? t('itemsOf', { name: who }) : t('myItems'))}</h2>${items.length ? `<button class="ghost small" data-act="basketOpen" data-id="${esc(c.id)}" data-key="${esc(key)}">🧺 ${esc(t('basketView'))}</button>` : ''}</div>
        ${myList}${mySharedLines(c, key)}${doneBlock}
      </section>${host && st !== 'settled' ? sharedPanel(c) : ''}${menu}`;
  }

  /* ---------- shared items: one plate or bottle split between chosen people ---------- */
  // the safety net: what Talabat actually took vs what the bill adds up to
  function feesSummary(c, bill, placed) {
    const list = (c.charges || []).filter(ch => C.num(ch.amount));
    const actual = C.num(c.receiptTotal), diff = actual > 0 ? C.round2(actual - (bill.grand - restExtra(c))) : 0, ok = actual > 0 && Math.abs(diff) < 0.05;
    const rest = c.restaurantId && S.restaurants.find(r => r.id === c.restaurantId);
    return `<section class="fees-sum">
      <p class="fs-line"><span class="label">🧾 ${esc(t('feesFromRest'))}</span>
        ${list.length ? `<span class="fs-chips">${list.map(ch => `<span class="chip tnum">${esc(ch.label)} ${ch.kind === 'discount' ? '−' : ''}${esc(C.fmtMoney(Math.abs(C.num(ch.amount))))}</span>`).join('')}</span>` : `<span class="muted small-text">${esc(t('feesNone'))}</span>`}</p>
      ${placed && actual > 0 ? (ok ? `<p class="small-text pc-ok">✓ ${esc(t('paidActualOk', { a: money(actual) }))}</p>`
        : `<p class="small-text pc-warn">⚠ ${esc(t('paidActualOff', { b: money(bill.grand), a: money(actual), d: (diff > 0 ? '+' : '−') + C.fmtMoney(Math.abs(diff)) }))}</p>
           <button class="secondary small" data-act="adjustToPaid">${esc(t('adjustToPaid', { d: (diff > 0 ? '+' : '−') + C.fmtMoney(Math.abs(diff)) }))}</button>`) : ''}
      ${rest && isAdmin() ? `<button class="ghost small fs-rest" data-act="editRestaurant" data-id="${esc(rest.id)}">${esc(t('feesRestLink', { r: rest.name }))} ›</button>` : ''}
      ${isHost(c) && !c.solo ? hostExemptSwitch(c, bill) : ''}
    </section>`;
  }
  // the host decides, on every order, whether he pays a share of the charges or the others share them without him
  function hostExemptSwitch(c, bill) {
    const mine = (bill.rows || []).find(r => r.key === c.ownerId);
    if (!mine) return '';
    const share = C.round2(C.num(mine.total) - C.num(mine.subtotal));
    return `<div class="exempt-sw${c.hostExempt ? ' on' : ''}">
      <label class="check"><input type="checkbox" data-change="hostExempt" ${c.hostExempt ? 'checked' : ''}>
        <span><b>${esc(t('exSwT'))}</b><small>${esc(c.hostExempt ? t('exSwOn') : t('exSwOff', { a: money(Math.max(0, share)) }))}</small></span></label>
    </div>`;
  }
  // charges the people pay on top of the receipt (the restaurant's usual ones the host got free)
  // a charge marked "profit" was charged to people but never actually paid (e.g. delivery free with Talabat Pro).
  // Unset → follows the old rule: the restaurant's usual charges added after the receipt (fromRest).
  // Talabat Pro: the host never pays Talabat's delivery, so on a Talabat order delivery is profit unless he unticks it
  const talabatOrder = c => { try { const s = srcInfo(c), x = (s.list || []).find(y => y.id === s.cur); return (x && x.kind ? x.kind : s.cur) === 'talabat'; } catch (e) { return false; } };
  const isProfit = (ch, c) => ch.profit != null ? !!ch.profit : !!ch.fromRest || (ch.kind === 'delivery' && !!c && talabatOrder(c));
  const restExtra = c => C.round2((c.charges || []).filter(ch => isProfit(ch, c)).reduce((a, ch) => a + (ch.kind === 'discount' ? -1 : 1) * C.num(ch.amount), 0));
  function paidCheck(c, bill) {
    const actual = C.num(c.receiptTotal);
    const diff = actual > 0 ? C.round2(actual - (bill.grand - restExtra(c))) : 0;
    const ok = actual > 0 && Math.abs(diff) < 0.05;
    return `<section class="panel paid-check ${actual > 0 ? (ok ? 'ok' : 'warn') : ''}">
      <label class="field inline-field"><span>${esc(t('paidActualLbl'))}</span><input id="paid-actual" class="tnum" inputmode="decimal" data-change="paidActual" value="${actual > 0 ? esc(C.fmtMoney(actual)) : ''}" placeholder="0"></label>
      ${actual > 0 ? (ok ? `<p class="small-text pc-ok">✓ ${esc(t('paidActualOk', { a: money(actual) }))}</p>`
        : `<p class="small-text pc-warn">⚠ ${esc(t('paidActualOff', { b: money(bill.grand), a: money(actual), d: (diff > 0 ? '+' : '−') + C.fmtMoney(Math.abs(diff)) }))}</p>
           <button class="primary block" data-act="adjustToPaid">${esc(t('adjustToPaid', { d: (diff > 0 ? '+' : '−') + C.fmtMoney(Math.abs(diff)) }))}</button>`)
        : `<p class="muted small-text">${esc(t('paidActualHint'))}</p>`}
    </section>`;
  }
  function mySharedLines(c, key) {
    const mine = (c.shared || []).filter(x => (x.keys || []).includes(key));
    if (!mine.length) return '';
    const exp = C.withShared(c).members[key] || { items: [] };
    return `<ul class="my-items shared-mine">${mine.map(x => {
      const part = (exp.items || []).find(i => i.shared === x.id);
      return `<li><div class="mi-top"><span class="mi-name">🤝 ${esc(x.name)} <small class="tag">${esc(t('sharedWith', { n: x.keys.length }))}</small></span><span class="mi-price tnum">${esc(money(part ? part.price : 0))}</span></div></li>`;
    }).join('')}</ul>`;
  }
  function sharedPanel(c) {
    const ppl = people(c);
    const keys = Object.keys(ppl).filter(k => personStatus(c, k) !== 'out');
    const anyIn = keys.some(k => (c.members || {})[k]);
    const inCart = k => !anyIn || !!(c.members || {})[k];   // default: the people already in this order
    const list = (c.shared || []).map(x => {
      const tot = C.round2(C.num(x.price) * (C.num(x.qty) || 1));
      return `<li><span><b>${esc((C.num(x.qty) > 1 ? x.qty + '× ' : '') + x.name)}</b> <span class="tnum">${esc(money(tot))}</span>
        <small class="muted">÷ ${x.keys.length} = <span class="tnum">${esc(C.fmtMoney(C.round2(tot / x.keys.length)))}</span> · ${esc(x.keys.map(k => (ppl[k] || {}).name || '?').join(comma()))}</small></span>
        <button class="icon-btn" data-act="delShared" data-id="${esc(x.id)}" aria-label="${esc(t('delete'))}">×</button></li>`;
    }).join('');
    const menuNames = (c.menu || []).map(i => `<option value="${esc(i.name)}"></option>`).join('');
    return `<details class="panel shared"${(c.shared || []).length || S.sharedOpen ? ' open' : ''}>
      <summary>🤝 ${esc(t('sharedTitle'))}${(c.shared || []).length ? ` <small class="muted">(${c.shared.length})</small>` : ''}</summary>
      <p class="muted small-text">${esc(t('sharedHint'))}</p>
      ${list ? `<ul class="shared-list">${list}</ul>` : ''}
      <form class="form" data-submit="sharedItem" novalidate>
        <div class="grid3">
          <label class="field"><span>${esc(t('itemName'))}</span><input id="sh-name" name="name" list="sh-menu" data-change="sharedName" placeholder="${esc(t('sharedPh'))}"></label>
          <label class="field"><span>${esc(t('price'))}</span><input id="sh-price" name="price" inputmode="decimal" class="tnum"></label>
          <label class="field"><span>${esc(t('qty'))}</span><input id="sh-qty" name="qty" inputmode="numeric" class="tnum" value="1"></label>
        </div>
        <datalist id="sh-menu">${menuNames}</datalist>
        <p class="label">${esc(t('sharedWho'))} <button type="button" class="link-btn" data-act="shAll">${esc(t('all'))}</button> <button type="button" class="link-btn" data-act="shNone">${esc(t('none'))}</button></p>
        <div class="sh-people">${keys.map(k => `<label class="chip-check"><input type="checkbox" name="who" value="${esc(k)}"${inCart(k) ? ' checked' : ''}><span>${esc(ppl[k].name)}</span></label>`).join('')}</div>
        <button class="secondary block" type="submit">${plusIcon()} ${esc(t('sharedAdd'))}</button>
      </form>
    </details>`;
  }


  /* names of items across all the group's restaurants, for typing items that aren't on today's menu */
  function catalogNames(c) {
    const own = new Set((c && c.menu || []).map(i => C.normName(i.name)));
    const seen = new Set(), out = [];
    for (const r of S.restaurants) for (const it of r.items || []) {
      const k = C.normName(it.name);
      if (own.has(k) || seen.has(k)) continue;
      seen.add(k); out.push(it.name);
    }
    for (const x of S.carts) for (const k of Object.keys(x.members || {})) for (const it of x.members[k].items || []) {
      const n = it.askedFor || (it.custom ? it.name : null);
      if (!n) continue;
      const kk = C.normName(n);
      if (own.has(kk) || seen.has(kk)) continue;
      seen.add(kk); out.push(n);
    }
    return out.slice(0, 300);
  }

  function groupByCategory(items) {
    const order = [], map = {};
    for (const it of items || []) {
      const cat = (it.category || '').trim();
      if (!(cat in map)) { map[cat] = []; order.push(cat); }
      map[cat].push(it);
    }
    // items with no section go last, under "Other" when there are sections
    const named = order.filter(n => n), out = named.map(name => ({ name, items: map[name] }));
    if (map['']) out.push({ name: '', items: map[''], other: named.length > 0 });
    return out;
  }
  const CAT_EMOJI = [[/فول/, '🫘'], [/فلافل|طعمي/, '🧆'], [/بطاطس|بوريه/, '🍟'], [/بيض|اومليت|أومليت/, '🍳'], [/لحوم|فراخ|كبد|سجق/, '🍗'], [/جبن/, '🧀'],
    [/سلط|جانبي/, '🥗'], [/عيش|خبز|إضاف|اضاف/, '🥖'], [/مشروب|شاي|قهو|عصير/, '🥤'], [/حلو/, '🍰'], [/علب|بوكس|box/i, '🥡']];
  const catEmoji = name => { for (const [re, e] of CAT_EMOJI) if (re.test(name || '')) return e; return '🍽️'; };
  // a row of section chips that jumps to each section
  function catTabs(groups, prefix) {
    if (groups.length < 2) return '';
    const onId = groups.some((_, i) => S.catOn === prefix + '-' + i) ? S.catOn : prefix + '-0';
    return `<nav class="cat-tabs" aria-label="${esc(t('sections'))}">${groups.map((g, i) => `<button class="chip-btn${onId === prefix + '-' + i ? ' on' : ''}" data-act="jumpCat" data-target="${prefix}-${i}"><span aria-hidden="true">${catEmoji(g.name)}</span> ${esc(g.name || t('otherCat'))}</button>`).join('')}</nav>`;
  }
  const catHead = (g, extra) => `<h3 class="cat"><span class="cat-ico" aria-hidden="true">${catEmoji(g.name)}</span><span class="cat-name">${esc(g.name || t('otherCat'))}</span><small class="cat-n tnum">${esc(t('itemsCount', { n: g.items.length }))}</small>${extra || ''}</h3>`;

  /* people */
  function tabPeople(c, st, host) {
    const ppl = people(c);
    const order = { none: 0, picking: 1, done: 2, out: 3 };
    const keys = Object.keys(ppl).sort((a, b) => order[personStatus(c, a)] - order[personStatus(c, b)] || ppl[a].name.localeCompare(ppl[b].name));
    const by = s => keys.filter(k => personStatus(c, k) === s);
    const open = st === 'ordering';
    const exp = C.withShared(c).members || {};
    const flt = S.peopleFilter && by(S.peopleFilter).length ? S.peopleFilter : null;   // tap a count to see only those people
    const rows = keys.filter(k => !flt || personStatus(c, k) === flt).map(k => {
      const p = ppl[k], s = personStatus(c, k), m = (c.members || {})[k];
      const its = (exp[k] && exp[k].items) || [];
      const cnt = m ? (m.items || []).reduce((a, it) => a + C.num(it.qty), 0) : 0;
      let actions = '';
      if (host && open && k !== me() && (s === 'none' || s === 'picking') && p.phone) {
        actions += waRemind(c, k, waLink(p.phone, t(s === 'none' ? 'msgRemindNone' : 'msgRemindPicking', { name: p.name, rest: c.restaurant.name, time: fmtTime(c.closesAt), left: leftTok(c.closesAt), link: cartLink(c) })), t('remind'));
      }
      if (host && (open || st === 'closed' || (st === 'ordered' && hostCanFix(c))) && k !== me()) {
        const mk = (c.members || {})[k] || {}, has = (mk.items || []).length > 0;
        actions += `<button class="ghost small" data-act="orderFor" data-key="${esc(k)}">${esc(st === 'ordered' || has ? '✎ ' + t('editHisOrder') : t('orderForBtn'))}</button>`;
        if (has && !mk.done && mk.status !== 'out' && (open || st === 'closed')) actions += `<button class="secondary small" data-act="doneOther" data-key="${esc(k)}">✓ ${esc(t('finishForHim'))}</button>`;
      }
      if (host && (open || st === 'closed') && !billed(c) && k !== me() && k !== c.ownerId) {
        const rk = 'rmo_' + k;
        actions += `<button class="danger-ghost small" data-act="removeFromOrder" data-key="${esc(k)}" aria-label="${esc(t('rmFromOrder'))}">${S.confirmKey === rk ? esc(t('rmSure')) : '✕ ' + esc(t('rmoShort'))}</button>`;
      }
      const payer = (c.payers || {})[k];
      const payerUi = host && st !== 'settled' && k !== c.ownerId && s !== 'out' ? `<div class="payer-row">
          <label><span>💳 ${esc(t('payerLabel'))}</span>
            <select data-change="setPayer" data-key="${esc(k)}">
              <option value="">${esc(t('payerSelf'))}</option>
              ${keys.filter(x => x !== k).map(x => `<option value="${esc(x)}"${payer && payer.key === x ? ' selected' : ''}>${esc(x === c.ownerId ? t('payerHost', { name: ppl[x].name }) : ppl[x].name)}</option>`).join('')}
            </select></label>
          ${payer ? `<label class="chk"><input type="checkbox" data-change="payerAlways" data-key="${esc(k)}"${(((S.group || {}).roster || {})[k] || {}).payer === payer.key ? ' checked' : ''}> ${esc(t('payerAlways'))}</label>` : ''}
        </div>` : (payer ? `<small class="chip chip-out">💳 ${esc(t('payerChip', { name: payer.name }))}</small>` : '');
      return `<li class="person state-${s}">
        ${av(p.name, k, s === 'none' ? ' ghosted' : '')}
        <span class="p-main"><strong>${esc(p.name)}${k === me() ? ` <small class="muted">(${esc(t('you'))})</small>` : ''}${k === c.ownerId ? ` <small class="muted">· ${esc(t('host'))}</small>` : ''}${p.guest ? ` <small class="muted">· ${esc(t('guest'))}</small>` : ''}</strong>
          <small class="muted tnum">${cnt ? cnt + ' · ' + esc(money(C.memberSubtotal(exp[k] || m))) : '—'}</small>
</span>
        <span class="p-side">${personChip(s)}${actions}</span>
          ${payerUi}
          ${its.length ? `<ul class="p-items">${its.map((it, idx) => `<li><span>${host && !billed(c) && !it.shared && m && (m.items || [])[idx] ? (() => { const ck = 'rmi_' + k + '_' + idx; return `<button class="who-x${S.confirmKey === ck ? ' sure' : ''}" data-act="rmItem" data-key="${esc(k)}" data-idx="${idx}" aria-label="${esc(t('rmItemFor', { name: p.name }))}">${S.confirmKey === ck ? esc(t('rmItemSure')) : '✕'}</button> `; })() : ''}${it.shared ? '🤝 ' : ''}${C.num(it.qty) > 1 || !it.shared ? `<b class="tnum">${esc(String(it.qty))}×</b> ` : ''}${esc(it.name)}${C.itemNote(it) ? ` <em>(${esc(C.itemNote(it))})</em>` : ''}${it.shared ? ` <small class="muted">÷${it.sharedN}</small>` : ''}</span><span class="p-item-side"><span class="tnum">${it.price ? esc(C.fmtMoney(C.round2(C.num(it.price) * C.num(it.qty)))) : '?'}</span>${host && st !== 'settled' && !it.shared && m && (m.items || [])[idx] ? `<button class="mv-btn" data-act="moveItemOpen" data-key="${esc(k)}" data-idx="${idx}" title="${esc(t('moveItem'))}" aria-label="${esc(t('moveItem'))}">⇄</button>` : ''}</span></li>
            ${S.moveItem && S.moveItem.cid === c.id && S.moveItem.k === k && S.moveItem.idx === idx ? moveItemPicker(c, k, idx) : ''}`).join('')}</ul>` : ''}
      </li>`;
    }).join('');

    const late = [...by('none'), ...by('picking')].filter(k => k !== me());
    const rmMsg = k => t(personStatus(c, k) === 'none' ? 'msgRemindNone' : 'msgRemindPicking', { name: ppl[k].name, rest: c.restaurant.name, time: fmtTime(c.closesAt), left: leftTok(c.closesAt), link: cartLink(c) });
    const grpMsg = t('msgRemindGroup', { rest: c.restaurant.name, time: fmtTime(c.closesAt), left: leftTok(c.closesAt), names: late.map(k => ppl[k].name).join(comma()), link: cartLink(c) });
    let remindAll = '';
    const q = S.sendQ && S.sendQ.mode === 'remindOrder' && S.sendQ.cartId === c.id ? S.sendQ : null;
    if (host && (open || st === 'closed') && q) {
      const k = q.keys[q.i], p = ppl[k];
      if (p) remindAll = `<div class="sender remind remind-all">
          <div class="sender-top"><span class="tnum">🔔 ${esc(t('remindingN', { i: q.i + 1, n: q.keys.length }))}</span><button class="ghost small" data-act="stopSend">${esc(t('stop'))}</button></div>
          <p>${av(p.name, k)} <b>${esc(p.name)}</b> · ${personChip(personStatus(c, k))}</p>
          <div class="btn-row">
            ${p.phone ? `<a class="wa big" data-act="sendNext" data-keep="1" data-key="${esc(k)}" href="${esc(waLink(p.phone, rmMsg(k)))}" target="_blank" rel="noopener">${waIcon()} ${esc(t('remindTo', { name: p.name }))}</a>`
              : `<button class="secondary" data-act="copyInvoiceLink" data-text="${esc(rmMsg(k))}">${esc(t('copyInvoiceMsg'))}</button><button class="primary" data-act="sendNext" data-key="${esc(k)}">${esc(t('next'))}</button>`}
            <button class="ghost small" data-act="skipSend">${esc(t('skip'))}</button>
          </div>
        </div>`;
    } else if (host && open && late.length) {
      remindAll = `<div class="panel remind-all">
          <p class="ra-head">⏰ ${esc(t('raHead', { time: fmtTime(c.closesAt) }))}</p>
          <p class="muted small-text">${esc(t('raWaiting', { n: late.length }))}</p>
          <div class="btn-row">
            <button class="wa big" data-act="remindOrderAll">${waIcon()} ${esc(t('raAll', { n: late.length }))}</button>
            ${wa(waLink('', grpMsg), t('raGroup'), 'big ghost-wa')}
          </div>
          <p class="muted small-text">${esc(t('raHint'))}</p>
        </div>`;
    }
    return `<section>
      ${host ? joinReqPanel() : ''}
      ${remindAll}
      <div class="counts tnum" role="group" aria-label="${esc(t('pplFilter'))}">
        ${flt ? `<button class="chip chip-all" data-act="peopleFilter" data-s="">${esc(t('pplAll', { n: keys.length }))}</button>` : ''}
        ${[['done', 'cntDone'], ['picking', 'cntPicking'], ['none', 'cntNone'], ['out', 'cntOut']].map(([st2, key]) => `<button class="chip chip-${st2}${flt === st2 ? ' on' : ''}" data-act="peopleFilter" data-s="${st2}" aria-pressed="${flt === st2}"${by(st2).length ? '' : ' disabled'}>${esc(t(key, { n: by(st2).length }))}</button>`).join('')}
      </div>
      <ul class="people">${rows}</ul>
      ${isLocal() && host ? `<p class="muted small-text">${esc(t('demoWaNote'))}</p>` : ''}
      ${host && st !== 'settled' && !billed(c) ? orderAddPanel(c) : ''}
      ${host ? `<section class="panel controls">
        <p class="label">${esc(t('ownerControls'))}</p>
        <div class="btn-row">
          ${st === 'ordering' ? `<button class="secondary" data-act="extend">${esc(t('extend'))}</button><button class="danger-ghost" data-act="closeCart">${esc(t('closeNow'))}</button>` : ''}
          ${(st === 'closed' || st === 'ordered') && !billed(c) ? `<button class="secondary" data-act="reopen">${esc(t('reopen'))}</button>` : ''}
        </div>
        <p class="muted small-text">${esc(t('orderForHint'))}</p>
      </section>` : ''}
    </section>`;
  }

  /* combined order */
  // the order split by the choice (bread type: بلدي / شامي …), most pieces first, no choice last
  function byOpt(lines) {
    const m = new Map();
    for (const l of lines) { const k = (l.opt || '').trim(); if (!m.has(k)) m.set(k, { opt: k, lines: [], pieces: 0 }); const g = m.get(k); g.lines.push(l); g.pieces += l.qty; }
    return Array.from(m.values()).sort((a, b) => (!a.opt) - (!b.opt) || b.pieces - a.pieces);
  }
  // the message for whoever places the order: quantities and items only, by bread type — no prices, no clutter
  function orderText(c, agg) {
    const L = [t('msgOrderHead', { rest: c.restaurant.name })];
    const groups = byOpt(agg.lines), many = groups.length > 1 || (groups[0] && groups[0].opt);
    for (const g of groups) {
      L.push('');
      if (many) L.push(`*${g.opt || t('optNone')}* (${g.pieces})`);
      for (const l of g.lines) { const nt = l.opt ? l.userNote : l.note; L.push(`${l.qty} × ${l.name}${nt ? ' — ' + nt : ''}`); }
    }
    L.push('', `${t('pieces')}: ${agg.pieces}`);
    return L.join('\n');
  }
  // the order checklist: tick each line as it goes into the Talabat cart
  function lineId(l) { let h = 5381; const k = l.name + '|' + l.price + '|' + (l.note || '') + '|' + l.qty; for (let i = 0; i < k.length; i++) h = ((h * 33) ^ k.charCodeAt(i)) >>> 0; return 'l' + h.toString(36); }
  function checkProgress(c, agg) {
    const n = agg.lines.length, d = agg.lines.filter(l => (c.checked || {})[lineId(l)]).length;
    return `<div class="chk-prog${d === n ? ' all' : ''}"><span>${esc(d === n ? t('checkedAll') : t('checkedN', { d, n }))}</span><span class="bar"><i style="width:${Math.round(d / n * 100)}%"></i></span>${d ? `<button class="link-btn" data-act="clearChecks">${esc(t('clearChecks'))}</button>` : ''}</div>`;
  }
  // the host takes an item out of someone's order himself (something the restaurant doesn't have), without sending it back
  // the order, person by person (after the totals): who ordered what, and his subtotal
  function perPerson(c, canFix) {
    const ppl = people(c);
    const keys = Object.keys(c.members || {}).filter(k => { const m = c.members[k]; return m && m.status !== 'out' && (m.items || []).length; })
      .sort((a, b) => ((ppl[a] || c.members[a]).name || '').localeCompare((ppl[b] || c.members[b]).name || '', 'ar'));
    if (!keys.length) return '';
    return `<section class="per-person">
      <h3>👥 ${esc(t('ppTitle', { n: keys.length }))}</h3>
      ${keys.map(k => { const m = c.members[k], name = (ppl[k] || m).name || '';
        return `<div class="pp-card">
          <div class="pp-head"><strong>${esc(name)}${k === me() ? ' <small class="muted">' + esc(t('youTag')) + '</small>' : ''}</strong>
            <span class="pp-head-side"><b class="tnum">${esc(money(C.memberSubtotal(m)))}</b>${canFix ? `<button class="ghost small" data-act="xferOpen" data-key="${esc(k)}">⇄ ${esc(t('xferBtn'))}</button>` : ''}</span></div>
          ${canFix && S.xfer && S.xfer.cid === c.id && S.xfer.key === k ? xferBox(c, k, name) : ''}
          <ul class="pp-items">${(m.items || []).map((i, idx) => { const ck = 'rmi_' + k + '_' + idx; return `<li>
            <span class="q tnum">${C.num(i.qty || 1)}×</span>
            <span class="n">${esc(i.name)}${optChip(i)}${i.note ? ` <em>${esc(i.note)}</em>` : ''}</span>
            <span class="p tnum">${i.price ? esc(C.fmtMoney(C.num(i.price) * C.num(i.qty || 1))) : '?'}</span>
            ${canFix ? `<button class="pp-edit" data-act="swapOpen" data-key="${esc(k)}" data-idx="${idx}" aria-label="${esc(t('swapFor', { name }))}">✎</button>` : ''}
            ${canFix ? `<button class="who-x${S.confirmKey === ck ? ' sure' : ''}" data-act="rmItem" data-key="${esc(k)}" data-idx="${idx}" aria-label="${esc(t('rmItemFor', { name }))}">${S.confirmKey === ck ? '✓' : '✕'}</button>` : ''}
          </li>${canFix && S.swap && S.swap.cid === c.id && S.swap.key === k && S.swap.idx === idx ? swapBox(c, i) : ''}`; }).join('')}</ul>
        </div>`; }).join('')}
    </section>`;
  }
  // host: give this person's whole order to someone else (same order) — the first one is then out
  function xferBox(c, k, name) {
    const here = people(c), all = Object.assign({}, people(null), here);
    const list = Object.keys(all).filter(x => x !== k && all[x].name).sort((a, b) => all[a].name.localeCompare(all[b].name, 'ar'));
    const has = x => { const m = (c.members || {})[x]; return !!(m && m.status !== 'out' && (m.items || []).length); };
    return `<div class="swap-box xfer-box">
      <div class="swap-top"><span>${esc(t('xferTitle', { name }))}</span><button class="ghost small" data-act="xferClose">${esc(t('close'))}</button></div>
      <input class="search" data-input="xferQ" placeholder="${esc(t('addSearchPh'))}" autocomplete="off">
      <ul class="swap-list xfer-list">${list.map(x => `<li data-name="${esc(C.normName(all[x].name))}"><button data-act="xferTo" data-to="${esc(x)}">
        <span>${esc(all[x].name)}</span><small class="muted">${has(x) ? esc(t('xferHas')) : all[x].phone ? esc(localPhone(all[x].phone)) : ''}</small></button></li>`).join('')}</ul>
      <form class="form xfer-new" data-submit="xferNew" novalidate>
        <p class="label">${esc(t('xferNew'))}</p>
        <div class="grid2"><input name="name" placeholder="${esc(t('personName'))}" autocomplete="off"><input name="phone" type="tel" dir="ltr" placeholder="01xxxxxxxxx" autocomplete="off"></div>
        <button class="secondary block" type="submit">⇄ ${esc(t('xferGo'))}</button>
      </form>
    </div>`;
  }
  function xferOrder(c, from, to, info) {
    if (!c || !isHost(c)) return;
    if (billed(c)) return toast(t('billedLocked'), 'warn');
    const src = (c.members || {})[from]; if (!src || !(src.items || []).length) return toast(t('xferNothing'), 'warn');
    if (from === to) {   // the same person: just keep his name and number up to date
      const p = Object.assign({}, people(c)[to] || {}, info || {});
      S.xfer = null;
      patch(c, { ['members.' + to]: Object.assign({}, src, { name: p.name || src.name, phone: p.phone || src.phone || '' }) });
      return toast(t('xferSame', { name: p.name || src.name || '', p: localPhone(p.phone || src.phone || '') }));
    }
    const all = Object.assign({}, people(null), people(c)), p = all[to] || info || {};
    const dst0 = (c.members || {})[to] || {};
    const keep = dst0.status !== 'out' ? (dst0.items || []) : [];
    const dst = Object.assign({}, dst0, { name: p.name || dst0.name || '', phone: p.phone || dst0.phone || '', items: keep.concat(src.items), status: 'in', done: !!(src.done || (dst0.done && keep.length)), added: dst0.added || !(c.members || {})[to], at: Date.now() });
    const srcN = Object.assign({}, src, { items: [], status: 'out', done: true });
    S.xfer = null;
    patch(c, { ['members.' + from]: srcN, ['members.' + to]: dst });
    toast(t('xferDone', { a: src.name || (all[from] || {}).name || '', b: dst.name }));
  }
  // host: change one person's sandwich (same quantity and note) or its quantity
  function swapBox(c, it) {
    const menu = (c.menu || []).filter(x => !x.hidden);
    return `<li class="swap-box">
      <div class="swap-top"><span>${esc(t('swapTitle'))}</span>
        <span class="swap-qty"><button class="icon-btn" data-act="swapQty" data-d="-1"${C.num(it.qty || 1) <= 1 ? ' disabled' : ''}>−</button><b class="tnum">${C.num(it.qty || 1)}</b><button class="icon-btn" data-act="swapQty" data-d="1">+</button></span>
        <button class="ghost small" data-act="swapClose">${esc(t('close'))}</button></div>
      <input class="search" data-input="swapQ" placeholder="${esc(t('search'))}" autocomplete="off">
      <ul class="swap-list">${menu.map(x => `<li data-name="${esc(C.normName(x.name))}"><button class="${x.id === it.menuId ? 'on' : ''}" data-act="swapTo" data-id="${esc(x.id)}">
        <span>${esc(x.name)}</span><b class="tnum">${x.price ? esc(C.fmtMoney(x.price)) : '?'}</b></button></li>`).join('')}</ul>
    </li>`;
  }
  function whoChip(c, w) {
    if (w.key == null) return `<span class="who-chip">${esc(w.name)}</span>`;
    const ck = 'rmi_' + w.key + '_' + w.idx;
    return `<span class="who-chip">${esc(w.name)}${w.qty > 1 ? ' ×' + w.qty : ''}<button class="who-x${S.confirmKey === ck ? ' sure' : ''}" data-act="rmItem" data-key="${esc(w.key)}" data-idx="${w.idx}" aria-label="${esc(t('rmItemFor', { name: w.name }))}">${S.confirmKey === ck ? esc(t('rmItemSure')) : '✕'}</button></span>`;
  }
  function tabOrder(c, st, host) {
    const canFix = host && !billed(c) && st !== 'settled';
    const agg = C.aggregate(c);
    if (!agg.lines.length) return `<p class="empty">${esc(t('orderEmpty'))}</p>`;
    const text = orderText(c, agg);
    const r = c.restaurant;
    const links = restLinks(c);
    return `<section>
      ${st === 'ordering' ? `<p class="banner soft">${esc(t('stillOpenWarn'))}</p>` : ''}
      ${st === 'ordered' || st === 'settled' ? `<p class="banner ok">${esc(t('orderedNote'))}</p>` : ''}
      <div class="ticket">
        <div class="ticket-head"><strong>${esc(r.name)}${srcInfo(c).list.length > 1 ? ` <small class="muted">· ${esc(srcName(srcInfo(c).list.find(y => y.id === srcInfo(c).cur)))}</small>` : ''}</strong><span class="muted tnum">${esc(fmtTime(Date.now()))}</span></div>
        ${checkProgress(c, agg)}
        ${(() => { const groups = byOpt(agg.lines), many = groups.length > 1 || (groups[0] && groups[0].opt);
          return groups.map(g => `${many ? `<p class="agg-group"><span>🍞 ${esc(g.opt || t('optNone'))}</span><b class="tnum">${esc(t('nPieces', { n: g.pieces }))}</b></p>` : ''}
        <ul class="agg no-names">${g.lines.map(l => { const id = lineId(l), on = !!(c.checked || {})[id], nt = l.opt ? l.userNote : l.note; return `<li class="${on ? 'done' : ''}">
          <label class="chk"><input type="checkbox" data-change="checkLine" data-id="${id}" ${on ? 'checked' : ''} ${host ? '' : 'disabled'} aria-label="${esc(t('markOrdered1'))}"></label>
          <span class="q tnum">${l.qty}×</span>
          <span class="n">${esc(l.name)}${l.custom ? ` <small class="tag">${esc(t('notOnMenu'))}</small>` : ''}${nt ? `<em>${esc(nt)}</em>` : ''}</span>
        </li>`; }).join('')}</ul>`).join(''); })()}
        ${agg.lines.some(l => l.custom) ? `<p class="muted small-text">${esc(t('customOrderHint'))}</p>` : ''}
        <div class="ticket-foot">
          <div><span>${esc(t('pieces'))}</span><strong class="tnum">${agg.pieces}</strong></div>
        </div>
      </div>
      <div class="btn-row">
        <button class="secondary" data-act="copy" data-text="${esc(text)}">${esc(t('copyOrder'))}</button>
        ${wa(waLink('', text), t('sendOrderWa'), '')}
        ${links.talabat ? `<a class="secondary" href="${esc(appLink(links.talabat))}"${isAndroid() ? '' : ' target="_blank" rel="noopener"'}>${esc(t('openRestTalabat'))} ↗</a>` : `<button class="secondary" data-act="openTalabat">${esc(t('openTalabat'))}</button>`}
        ${links.web ? `<a class="secondary" href="${esc(links.web)}" target="_blank" rel="noopener">${esc(t('restPage'))} ↗</a>` : ''}
      </div>
      ${(() => { const live = (S.restaurants || []).find(x => x.id === c.restaurantId); const phs = restPhones(live && restPhones(live).length ? live : r); if (!phs.length) return '';
        return `<div class="rest-phones"><p class="label">📞 ${esc(t('restPhonesTitle'))}</p>${phs.map(n => `<div class="rp-row">
          <a class="rp-num tnum" dir="ltr" href="${esc(telHref(n))}">${esc(n)}</a>
          <span class="rp-acts"><a class="secondary small as-btn" href="${esc(telHref(n))}">📞 ${esc(t('callBtn'))}</a>
          ${canWa(n) ? wa(waLink(n, text), t('sendOrderRest'), 'small') : ''}</span></div>`).join('')}</div>`; })()}
      ${perPerson(c, canFix)}
      ${(() => { const I = srcInfo(c), x = I.list.find(y => y.id === I.cur); if (!x || x.kind !== 'other' || !(x.phone || x.url)) return '';
        return `<p class="phone-line"><span>${esc(srcName(x))}:</span> ${x.phone ? `<a href="tel:${esc(C.latinDigits(x.phone).replace(/[^\d+]/g, ''))}" class="tnum" dir="ltr">${esc(x.phone)}</a>` : ''} ${cleanUrl(x.url) ? `<a href="${esc(cleanUrl(x.url))}" target="_blank" rel="noopener">${esc(t('openLink'))} ↗</a>` : ''}</p>`; })()}
      ${host && (st === 'ordering' || st === 'closed') ? `<button class="primary block big" data-act="markOrdered">✓ ${esc(t('markOrdered'))}</button><p class="muted small-text center">${esc(t('markOrderedHint'))}</p>` : ''}
    </section>`;
  }

  /* bill & payments */
  const KINDS = ['delivery', 'service', 'tax', 'tip', 'shortage', 'discount', 'other'];
  const METHODS = ['instapay', 'cash'];   // no mobile wallet in use

  function billMessage(c, row) {
    const L = [t('msgBillHi', { name: row.name, rest: c.restaurant.name, date: fmtDate(c.createdAt) }), ''];
    for (const it of row.items) L.push(`• ${it.qty} × ${it.name} — ${C.fmtMoney(C.num(it.price) * C.num(it.qty))}`);
    L.push('', `${t('rowFood')}: ${C.fmtMoney(row.subtotal)}`);
    for (const l of row.lines) L.push(`${l.label}: ${l.value < 0 ? '-' : ''}${C.fmtMoney(Math.abs(l.value))}`);
    L.push(`${t('rowTotal')}: ${money(row.total)}`);
    if (row.prev > 0.009) {
      L.push(`${t('prevCredit')}: -${C.fmtMoney(Math.min(row.prev, row.total))}`);
      for (const x of prevItemsFor(c, row.key)) L.push(`   ↳ ${prevItemTxt(x)}: ${C.fmtMoney(x.due)}`);
      if (row.prev > row.total + 0.009) L.push(t('walletLeft', { a: C.fmtMoney(C.round2(row.prev - row.total)) }));
    }
    if (row.prev < -0.009) {
      L.push(`${t('prevDebt')}: +${C.fmtMoney(-row.prev)}`);
      for (const x of prevItemsFor(c, row.key)) L.push(`   ↳ ${prevItemTxt(x)}: ${C.fmtMoney(x.due)}`);
    }
    if (Math.abs(row.prev) > 0.009) L.push(t('msgNet', { total: money(Math.max(0, row.net)) }));
    const pi = c.payInfo || {};
    if (pi.instapay || pi.instapayLink) {
      L.push('', t('msgPay'));
      if (pi.instapayLink) L.push(t('msgPayLink', { link: pi.instapayLink }));
      if (pi.instapay) L.push('InstaPay: ' + pi.instapay);
    }
    L.push('', t('msgThanks'));
    return L.join('\n');
  }

  function chargesEditor(c) {
    const ppl = people(c);
    const eaters = C.eaters(c);
    const list = c.charges || [];
    return `<section class="panel form fees">
      <p class="label">${esc(t('chargesTitle'))}</p>
      <p class="muted small-text">${esc(t('chargesHint'))}</p>
      ${list.length ? `<ul class="charges">${list.map((ch, i) => `<li>
        <input id="ch-l-${esc(ch.id)}" class="ch-label" data-change="chLabel" data-i="${i}" value="${esc(ch.label)}" aria-label="${esc(t('chargeName'))}">
        <input id="ch-a-${esc(ch.id)}" class="ch-amt tnum" inputmode="decimal" data-change="chAmount" data-i="${i}" value="${ch.amount ? esc(ch.amount) : ''}" placeholder="0" aria-label="${esc(t('amount'))}">
        <select id="ch-s-${esc(ch.id)}" data-change="chSplit" data-i="${i}" aria-label="${esc(t('splitHow'))}">
          ${['equal', 'share', 'person'].map(s => `<option value="${s}"${(ch.split || C.DEFAULT_SPLIT[ch.kind]) === s ? ' selected' : ''}>${esc(t('split_' + s))}</option>`).join('')}
        </select>
        ${(ch.split === 'person') ? `<select id="ch-p-${esc(ch.id)}" data-change="chPerson" data-i="${i}" aria-label="${esc(t('splitPerson'))}">${eaters.map(k => `<option value="${esc(k)}"${ch.person === k ? ' selected' : ''}>${esc(ppl[k].name)}</option>`).join('')}</select>` : ''}
        <button type="button" class="icon-btn" data-act="delCharge" data-i="${i}" aria-label="${esc(t('delete'))}">×</button>
        <label class="check ch-profit"><input type="checkbox" data-change="chProfit" data-i="${i}"${isProfit(ch, c) ? ' checked' : ''}><span>${esc(t('pfIsProfitQ'))}</span></label>
        ${ch.kind === 'discount' ? `<small class="ch-note">${esc(t('discountNote'))}</small>` : ''}
      </li>`).join('')}</ul>` : ''}
      <div class="quick-add">${KINDS.map(k => `<button type="button" class="chip-btn" data-act="addCharge" data-kind="${k}">+ ${esc(t('kind_' + k))}</button>`).join('')}</div>
      <label class="check"><input type="checkbox" id="round-up" data-change="roundUp" ${c.roundUp ? 'checked' : ''}><span>${esc(t('roundUp'))}</span></label>
      ${hostOptions(c)}
    </section>`;
  }

  function billCard(c, row, host, st, mode) {   // mode: 'amount' (the bill only) · 'collect' (paying only) · none (both)
    const isMe = row.key === me();
    const lines = `<dl class="bill-lines tnum">
        <div><dt>${esc(t('rowFood'))}</dt><dd>${esc(C.fmtMoney(row.subtotal))}</dd></div>
        ${row.lines.map(l => `<div><dt>${esc(l.label)}</dt><dd>${l.value < 0 ? '−' : ''}${esc(C.fmtMoney(Math.abs(l.value)))}</dd></div>`).join('')}
        ${row.prev > 0.009 ? `<div class="ok"><dt>💳 ${esc(t('prevCredit'))}</dt><dd>−${esc(C.fmtMoney(Math.min(row.prev, row.total)))}</dd></div>${prevItemsFor(c, row.key).map(x => `<div class="sub prev-item"><dt>↳ ${esc(prevItemTxt(x))}</dt><dd>${esc(C.fmtMoney(x.due))}</dd></div>`).join('')}${row.prev > row.total + 0.009 ? `<div class="sub prev-item"><dt>${esc(t('walletLeft', { a: C.fmtMoney(C.round2(row.prev - row.total)) }))}</dt><dd></dd></div>` : ''}` : ''}
        ${row.prev < -0.009 ? `<div class="warn"><dt>${esc(t('prevDebt'))}</dt><dd>+${esc(C.fmtMoney(-row.prev))}</dd></div>${prevItemsFor(c, row.key).map(x => `<div class="sub prev-item"><dt>↳ ${esc(prevItemTxt(x))}</dt><dd>${esc(C.fmtMoney(x.due))}</dd></div>`).join('')}` : ''}
        ${Math.abs(row.prev) > 0.009 ? `<div class="grand"><dt>${esc(t('invDue'))}</dt><dd>${esc(money(Math.max(0, row.net)))}</dd></div>` : ''}
      </dl>`;
    const placed = st === 'ordered' || st === 'settled';
    const p = row.payment;
    const pm = p ? `${t('method_' + (p.method || 'cash'))} ${C.fmtMoney(p.amount)}` : '';
    let actions = '';
    if (row.isHost) actions = `<p class="muted small-text">${esc(t('hostShare'))}</p>`;
    else if (placed && host && !isMe) {
      const method = S.payMethod[row.key] || 'instapay';
      if (row.state === 'reported') {
        actions = `<div class="bill-actions"><span class="muted small-text">${esc(t('reportedSays', { m: pm }))}</span>
          <button class="primary small" data-act="confirmPay" data-key="${esc(row.key)}">✓ ${esc(t('confirm'))}</button>
          <button class="ghost small" data-act="rejectPay" data-key="${esc(row.key)}">${esc(t('notReceived'))}</button></div>`;
      } else if (row.state === 'paid') {
        actions = `<div class="bill-actions"><span class="muted small-text">✓ ${esc(pm)}</span><button class="ghost small" data-act="undoPay" data-key="${esc(row.key)}">${esc(t('undo'))}</button></div>`;
      } else {
        actions = `<div class="bill-actions col">
          <div class="pay-row">
            <div class="seg small">${METHODS.map(mt => `<button class="${method === mt ? 'on' : ''}" data-act="payMethod" data-key="${esc(row.key)}" data-m="${mt}">${esc(t('method_' + mt))}</button>`).join('')}</div>
            <input id="pay-${esc(row.key)}" class="pay-amt tnum" inputmode="decimal" value="${esc(C.fmtMoney(row.remaining))}" aria-label="${esc(t('amount'))}">
            <button class="primary small" data-act="recordPay" data-key="${esc(row.key)}">${esc(t('recordPay'))}</button>
          </div>
          <div class="btn-row tight">
            ${row.phone ? wa(waLink(row.phone, billMessage(c, row)), t('sendBill')) : `<button class="secondary small" data-act="copy" data-text="${esc(billMessage(c, row))}">${esc(t('copyBill'))}</button>`}
            ${row.phone && (p || st === 'settled') ? `<a class="ghost small as-btn" href="${esc(waLink(row.phone, t('msgPayRemind', { name: row.name, rest: c.restaurant.name, total: money(row.remaining) })))}" target="_blank" rel="noopener">${esc(t('payRemind'))}</a>` : ''}
          </div>
        </div>`;
      }
    } else if (placed && isMe) {
      if (row.state === 'unpaid' || row.state === 'partial') {
        const method = S.payMethod[row.key] || 'instapay';
        actions = `<div class="bill-actions col">
          <p class="label">${esc(t('iPaidQ'))}</p>
          <div class="pay-row">
            <div class="seg small">${METHODS.map(mt => `<button class="${method === mt ? 'on' : ''}" data-act="payMethod" data-key="${esc(row.key)}" data-m="${mt}">${esc(t('method_' + mt))}</button>`).join('')}</div>
            <input id="pay-${esc(row.key)}" class="pay-amt tnum" inputmode="decimal" value="${esc(C.fmtMoney(row.remaining))}" aria-label="${esc(t('amount'))}">
            <button class="primary small" data-act="reportPay">${esc(t('reportPay'))}</button>
          </div></div>`;
      } else if (row.state === 'reported') {
        actions = `<p class="muted small-text">${esc(t('waitingConfirm', { host: c.ownerName, m: pm }))}</p>`;
      }
    }
    return `<li class="bill-card state-${row.state}${isMe ? ' is-me' : ''}">
      <div class="bc-head">
        <strong>${esc(row.name)}${isMe ? ` <small class="muted">(${esc(t('you'))})</small>` : ''}${row.guest ? ` <small class="muted">· ${esc(t('guest'))}</small>` : ''}</strong>
        <span class="bc-total tnum">${esc(money(Math.abs(row.prev) > 0.009 ? Math.max(0, row.net) : row.total))}</span>
      </div>
      ${mode === 'collect' ? '' : lines}
      ${placed && mode !== 'amount' ? `<div class="bc-state">${payChip(row, c)}</div>` : ''}
      ${mode === 'amount' ? '' : actions}
    </li>`;
  }

  /* close the order's account: everyone paid → close; some didn't → close anyway, what they still owe moves to their
     balance (debt) and is added to their next invoice. A closed order can be opened again. */
  function closeBox(c, st, settledAll) {
    if (!isHost(c)) return '';
    if (st === 'settled') {
      const left = unpaidRows(c);
      return `<div class="panel close-box closed">
        <p><b>🔒 ${esc(t('cbClosed'))}</b></p>
        ${left.length ? `<p class="muted small-text">${esc(t('cbClosedLeft', { s: left.map(r => r.name + ' ' + C.fmtMoney(r.remaining)).join(comma()) }))}</p>` : ''}
        <button class="ghost small" data-act="reopenBill">${esc(t('cbReopen'))}</button>
      </div>`;
    }
    if (st !== 'ordered') return '';
    if (settledAll) return `<button class="primary block" data-act="settle">✓ ${esc(t('settleBtn'))}</button>`;
    const left = unpaidRows(c), sum = C.round2(left.reduce((x, r) => x + r.remaining, 0));
    if (S.confirmKey !== 'close:' + c.id) return `<button class="secondary block close-btn" data-act="closeBill">🔒 ${esc(t('cbBtn'))}</button>
      <p class="muted small-text">${esc(t('cbHint'))}</p>`;
    return `<div class="panel close-box">
      <p><b>🔒 ${esc(t('cbConfirmT'))}</b></p>
      <ul class="cb-list tnum">${left.map(r => `<li><span>${esc(r.name)}</span><b>${esc(money(r.remaining))}</b></li>`).join('')}</ul>
      <p class="muted small-text">${esc(t('cbConfirmHint', { a: money(sum) }))}</p>
      <div class="btn-row"><button class="primary" data-act="closeBill">✓ ${esc(t('cbYes'))}</button><button class="ghost" data-act="closeBillCancel">${esc(t('cancel'))}</button></div>
    </div>`;
  }

  /* the host's own numbers for one order: what people ordered, what they're charged, what the receipt says,
     the host's own share, and what he keeps. Profit = everything collected (his own share included) − what he paid. */
  function profitBox(c, bill) {
    if (!isHost(c) || !bill.rows.length) return '';
    const host = bill.rows.find(r => r.isHost);
    const myShare = host ? C.num(host.total) : 0, myFood = host ? C.num(host.subtotal) : 0;
    const charged = C.round2(bill.grand + bill.tqFees + bill.hostFees);
    const marked = restExtra(c);                                   // charges people paid that I didn't
    const realPaid = C.round2(bill.grand - marked);                // food + the charges really paid
    const profit = C.round2(bill.collected - realPaid);
    const fees = C.round2(bill.tqFees + bill.hostFees), round = C.round2(bill.collected - charged);
    const typed = C.num(c.receiptTotal) > 0 ? C.round2(C.num(c.receiptTotal)) : 0;
    const typedDiff = typed ? C.round2(typed - realPaid) : 0;
    const fromOthers = C.round2(bill.collected - myShare), got = C.round2(bill.paidSum);
    const sg = v => (v > 0 ? '+ ' : v < 0 ? '− ' : '') + money(Math.abs(v));
    const sgn = v => (v < 0 ? '−' : '+') + C.fmtMoney(Math.abs(v));
    const tile = (lbl, v, note, cls) => `<div class="${cls || ''}"><span>${esc(lbl)}</span><strong>${esc(money(v))}</strong>${note ? `<small class="muted">${esc(note)}</small>` : ''}</div>`;
    const line = (lbl, v, cls) => `<li class="${cls || ''}"><span>${esc(lbl)}</span><b class="tnum">${v}</b></li>`;
    const list = (c.charges || []).map((ch, i) => ({ ch, i })).filter(x => C.num(x.ch.amount));
    const chRow = ({ ch, i }) => { const v = (ch.kind === 'discount' ? -1 : 1) * C.num(ch.amount), on = isProfit(ch, c);
      return `<li class="pf-ch${on ? ' on' : ''}"><label class="pf-chk"><input type="checkbox" data-change="chProfit" data-i="${i}"${on ? ' checked' : ''}><span>${esc(ch.label)}</span></label>
        <b class="tnum">${esc(sgn(v))}</b><small class="${on ? 'pf-tag-p' : 'muted'}">${esc(on ? t('pfIsProfit') : t('pfIsPaid'))}</small></li>`; };
    return `<section class="panel profit-box">
      <p class="label">📊 ${esc(t('pfTitle'))}</p>
      <div class="pf-grid tnum">
        ${tile(t('pfFood'), bill.food, t('pfFoodN', { n: bill.rows.filter(r => r.subtotal > 0).length }))}
        ${tile(t('pfCharged'), charged, t('chargesN', { a: sgn(C.round2(charged - bill.food)) }))}
        ${tile(t('pfCollected'), bill.collected, round ? t('roundExtra') + ' ' + sgn(round) : '')}
        ${tile(t('pfPaid'), realPaid, t('pfPaidN'))}
        ${tile(t('pfMine'), myShare, Math.abs(myShare - myFood) > 0.009 ? t('pfMineCh', { a: money(myFood) }) : t('pfMineFood'))}
        ${tile(t('pfProfit'), profit, '', 'pf-profit ' + (profit < -0.009 ? 'neg' : 'pos'))}
      </div>
      <div class="pf-charges">
        <p class="label">${esc(t('pfMarkT'))}</p>
        <p class="muted small-text">${esc(t('pfMarkHint'))}</p>
        <ul>${list.map(chRow).join('')}
          ${fees ? `<li class="pf-ch on fixed"><span>${esc(t('pfWtq'))}</span><b class="tnum">${esc(sgn(fees))}</b><small class="pf-tag-p">${esc(t('pfIsProfit'))}</small></li>` : ''}
          ${round ? `<li class="pf-ch on fixed"><span>${esc(t('pfWround'))}</span><b class="tnum">${esc(sgn(round))}</b><small class="pf-tag-p">${esc(t('pfIsProfit'))}</small></li>` : ''}
        </ul>
      </div>
      ${typed && Math.abs(typedDiff) >= 0.05 ? `<p class="small-text pc-warn">⚠ ${esc(t('pfTypedOff', { a: money(typed), b: money(realPaid), d: sgn(typedDiff) }))}</p>` : typed ? `<p class="small-text pc-ok">✓ ${esc(t('pfTypedOk', { a: money(typed) }))}</p>` : ''}
      <details class="cs-why pf-why"${openSet('pfwhy_' + c.id)} data-set="pfwhy_${esc(c.id)}"><summary>${esc(t('pfWhy'))}</summary><ul>
        ${line(t('pfW1'), esc(money(bill.collected)))}
        ${line(t('pfW2'), esc('− ' + money(realPaid)))}
        ${line(t('pfProfit'), esc(sg(profit)), 'sub')}
        ${list.filter(x => isProfit(x.ch, c)).map(({ ch }) => line(ch.label, esc(sg((ch.kind === 'discount' ? -1 : 1) * C.num(ch.amount))))).join('')}
        ${Math.abs(fees) > 0.009 ? line(t('pfWtq'), esc(sg(fees))) : ''}
        ${Math.abs(round) > 0.009 ? line(t('pfWround'), esc(sg(round))) : ''}
      </ul><ul>
        ${line(t('pfWpaid'), esc(money(realPaid)))}
        ${line(t('pfWmine'), esc('− ' + money(myShare)))}
        ${line(t('pfWout'), esc(money(C.round2(realPaid - myShare))), 'sub')}
        ${line(t('pfWothers'), esc(money(fromOthers)))}
        ${line(t('pfWgot'), esc(money(got)))}
        ${line(got + 0.009 >= fromOthers ? t('pfWdone') : t('pfWleft'), esc(money(Math.max(0, C.round2(fromOthers - got)))), 'total')}
      </ul></details>
    </section>`;
  }
  function tabBill(c, st, host) {
    const placed = st === 'ordered' || st === 'settled';
    const bill = billFor(c);
    const pi = c.payInfo || {};
    if (!bill.rows.length) return `<p class="empty">${esc(t('noBill'))}</p>`;
    const others = bill.rows.filter(r => !r.isHost);
    const settledAll = others.every(r => r.state === 'paid' || r.state === 'partial' || r.state === 'over' || payChip(r, c).includes('chip-done'));
    const summary = `<section class="summary tnum">
        <div><span>${esc(t('foodTotal'))}</span><strong>${esc(money(bill.food))}</strong></div>
        <div><span>${esc(t('billTotal'))}</span><strong>${esc(money(bill.grand))}</strong><small class="muted">${esc(t('chargesN', { a: (bill.chargesTotal >= 0 ? '+' : '−') + C.fmtMoney(Math.abs(bill.chargesTotal)) }))}</small></div>
        <div><span>${esc(t('collected'))}</span><strong>${esc(money(bill.collected))}</strong>${bill.extra > 0 ? `<small class="muted">${esc(t('roundExtra'))} +${esc(C.fmtMoney(bill.extra))}</small>` : ''}</div>
        ${placed && host ? `<div class="paid-bar"><span>${esc(t('paidProgress', { a: C.fmtMoney(bill.paidSum), b: C.fmtMoney(bill.collected) }))}</span>
          <span class="bar"><i style="width:${bill.collected ? Math.min(100, Math.round(bill.paidSum / bill.collected * 100)) : 0}%"></i></span></div>` : ''}
      </section>`;
    const visible = host ? bill.rows : bill.rows.filter(r => r.key === me());
    const myRow = bill.rows.find(r => r.key === me());
    const payBox = (pi.instapay || pi.instapayLink || host) ? `<section class="panel pay">
        <p class="label">${esc(host ? t('payInfoEdit') : t('payTo', { name: c.ownerName }))}</p>
        ${host ? `<label class="field"><span>${esc(t('instapayAny'))}</span><input id="pi-insta" dir="ltr" data-change="payInfoInsta" value="${esc(instaValue(pi))}" placeholder="name@instapay / https://ipn.eg/…"></label>${pi.instapayLink ? `<p class="muted small-text">✓ ${esc(t('instaLinkOk', { h: pi.instapay || '' }))}</p>` : ''}` : payButtons(pi, myRow && placed ? (myRow.remaining || myRow.net || 0) : 0)}
      </section>` : '';
    const before = !placed && !(host && st === 'closed') ? `<p class="banner soft">${esc(host ? t('billBeforeHost') : t('billBefore'))}</p>` : '';
    // the host's money is split in three tabs: the receipt and charges, the bill (who owes what), and collecting it
    // the receipt step: upload the receipt. The charges follow the restaurant's settings by themselves — shown in one
    // line; changing them for this order only is folded away (for the rare exception)
    if (host && S.route.tab === 'receipt') return `<section class="stack">
      ${before}
      ${placed || st === 'closed' ? receiptPanel(c) : ''}
      ${placed || st === 'closed' ? priceFixPanel(c) : ''}
      ${feesSummary(c, bill, placed || st === 'closed')}
      <details class="panel adv-fees set-det" data-set="advfees_${esc(c.id)}"${openSet('advfees_' + c.id)}>
        <summary>⚙️ ${esc(t('feesEditOnce'))}</summary>
        ${chargesEditor(c)}
        ${placed || st === 'closed' ? paidCheck(c, bill) : ''}
      </details>
    </section>`;
    if (host && (S.route.tab === 'sheet' || S.route.tab === 'collect')) return `<section class="stack">
      ${before}
      ${placed || st === 'closed' ? collectSheet(c, bill) || `<p class="empty">${esc(t('noBill'))}</p>` : ''}
      ${placed || st === 'closed' ? profitBox(c, bill) : ''}
      ${payBox}
      ${missSummary(c, null, null)}
      ${closeBox(c, st, settledAll)}
    </section>`;
    if (host && S.route.tab === 'collect') {
      const order = { unpaid: 0, partial: 1, reported: 2, paid: 3 };
      const rows = others.slice().sort((x, y) => (order[x.state] ?? 0) - (order[y.state] ?? 0) || x.name.localeCompare(y.name));
      const left = rows.filter(r => r.state !== 'paid');
      return `<section class="stack">
      ${before}
      ${placed ? `<section class="summary tnum">
        <div><span>${esc(t('paidSoFar'))}</span><strong>${esc(money(bill.paidSum))}</strong><small class="muted">${esc(t('ofTotal', { a: C.fmtMoney(bill.collected) }))}</small></div>
        <div><span>${esc(t('stillOwed'))}</span><strong>${esc(money(Math.max(0, C.round2(bill.collected - bill.paidSum))))}</strong><small class="muted">${esc(t('peopleLeft', { n: left.length }))}</small></div>
        <div class="paid-bar"><span class="bar"><i style="width:${bill.collected ? Math.min(100, Math.round(bill.paidSum / bill.collected * 100)) : 0}%"></i></span></div>
      </section>` : ''}
      ${placed ? `<ul class="bills collect">${rows.map(r => billCard(c, r, host, st, 'collect')).join('')}</ul>` : ''}
      ${payBox}
      ${missSummary(c, null, null)}
      ${closeBox(c, st, settledAll)}
    </section>`;
    }
    return `<section class="stack">
      ${before}
      ${host && (placed || st === 'closed') && others.length && !(S.sendQ && S.sendQ.cartId === c.id && S.sendQ.mode !== 'remindOrder') ? `<button class="wa big block send-top" data-act="issueInvoices">${waIcon()} ${esc(t('sendInvoicesTop', { n: others.length }))}</button>
        <p class="muted small-text center">${esc(t('sendInvoicesTopHint'))}</p>` : ''}
      ${host ? summary.replace(/<div class="paid-bar">[\s\S]*?<\/span><\/div>/, '') : ''}
      ${host && (placed || st === 'closed') ? profitBox(c, bill) : ''}
      ${host && (placed || st === 'closed') ? combinedInvoice(c, bill) : ''}
      ${!host && placed && c.invoices && c.invoices[me()] ? `<button class="secondary block" data-act="previewInvoice" data-key="${esc(me())}">${esc(t('viewMyInvoice'))}</button>` : ''}
      ${host && placed ? `<p class="muted small-text">${esc(t('sendAllHint'))}</p>` : ''}
      ${isLocal() && host ? `<p class="muted small-text">${esc(t('demoWaNote'))}</p>` : ''}
      <ul class="bills">${visible.map(r => billCard(c, r, host, st, host ? 'amount' : undefined)).join('')}</ul>
      ${host ? '' : payBox}
    </section>`;
  }

  /* ---------- money ---------- */
  /* site admin: every person's debt and wallet across every group (each group's bills follow that group's host) */
  async function loadLedger() {
    if (!isSiteAdmin() || !S.store.adminLedger) return;
    if (S.ledger && S.ledger.busy) return;
    S.ledger = Object.assign({}, S.ledger, { busy: true });
    try { S.ledger = { groups: await S.store.adminLedger(), at: Date.now() }; }
    // a failed refresh keeps the last good numbers on screen (marked as not fresh) instead of blanking the list
    catch (e) { console.warn(e); S.ledger = S.ledger && S.ledger.groups ? Object.assign({}, S.ledger, { busy: false, stale: true }) : { error: true }; }
    scheduleRender();
  }
  /* "everyone" stays current by itself: the open group order's bills come live (every change shows at once),
     and all the other group orders are fetched again every 15 seconds while the Money tab is open,
     when the app comes back to the screen, and right after any bill or payment changes. */
  const LEDGER_EVERY = 15000;
  let ledgerSig = '', ledgerSoon = 0;
  function ledgerTyping() { const a = document.activeElement; return !!(a && a.closest && a.closest('.ledger') && /INPUT|TEXTAREA|SELECT/.test(a.tagName)); }
  function ledgerTick() {
    if (!isSiteAdmin() || !S.route || (S.route.name !== 'money' && !(S.route.name === 'statement' && S.route.src === 'ledger'))) return;
    if (document.visibilityState === 'hidden' || ledgerTyping()) return;
    // any bill or payment change in the open group order → fetch everything again shortly (other groups' numbers too)
    const sig = S.carts.map(c => c.id + ':' + (c.stage || '') + ':' + (c.updatedAt || c.ms || '') + ':' + JSON.stringify(c.payments || {}).length + ':' + JSON.stringify(c.charges || []).length).join('|');
    if (sig !== ledgerSig) { if (ledgerSig) ledgerSoon = Date.now() + 1500; ledgerSig = sig; }
    const L = S.ledger;
    if (!L || L.busy) return;
    if ((ledgerSoon && Date.now() >= ledgerSoon) || !L.at || Date.now() - L.at > LEDGER_EVERY) { ledgerSoon = 0; loadLedger(); }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.ledger) { S.ledger.at = 0; ledgerTick(); } });
  /* everyone's money with me across ALL groups at once: one balance per person (a wallet left in one group
     pays a debt in another, exactly like the invoices do), plus which groups it comes from */
  function ledgerAll() {
    const groups = (S.ledger && S.ledger.groups) || [];
    // the same person added as a guest (name + phone) in one group and with an account in another: one person, by phone
    const acct = {}, al = {};
    for (const g of groups) for (const [k, v] of Object.entries(g.roster || {})) if (v && !v.guest && v.phone) acct[C.normPhone(v.phone)] = k;
    for (const g of groups) for (const [k, v] of Object.entries(g.roster || {})) if (v && v.guest && v.phone) { const to = acct[C.normPhone(v.phone)]; if (to && to !== k) al[k] = to; }
    const carts = [], gOf = {};
    // the group order open in the app is live: its bills replace the fetched copy, so a payment shows the moment it's saved
    const live = {};
    if (S.gid) for (const c of S.carts || []) if (c.stage === 'ordered' || c.stage === 'settled') live[c.id] = c;
    for (const g of groups) {
      const seen = {};
      for (const c1 of g.carts || []) {
        const c0 = g.gid === S.gid && live[c1.id] ? live[c1.id] : c1;
        seen[c0.id] = 1;
        const c = Object.keys(al).length ? remapKeys(c0, al) : c0; carts.push(c); gOf[c.id] = g;
      }
      // a bill that went out after the last fetch (open group order) counts right away
      if (g.gid === S.gid) for (const id of Object.keys(live)) if (!seen[id]) { const c0 = live[id]; const c = Object.keys(al).length ? remapKeys(c0, al) : c0; carts.push(c); gOf[c.id] = g; }
    }
    return { P: C.balances(carts)[me()] || {}, gOf, carts, al };
  }
  function ledgerPeople() {
    const { P, gOf } = ledgerAll();
    return Object.keys(P).map(k => {
      const p = P[k], groups = [];
      for (const x of p.carts) { const g = gOf[x.id]; if (g && !groups.some(y => y.gid === g.gid)) groups.push({ gid: g.gid, name: g.name }); }
      return { key: k, name: p.name, phone: p.phone, owe: p.balance < -0.009 ? C.round2(-p.balance) : 0, credit: p.balance > 0.009 ? C.round2(p.balance) : 0,
               groups, lines: p.carts.map(x => Object.assign({ group: (gOf[x.id] || {}).name, gid: (gOf[x.id] || {}).gid }, x)) };
    }).sort((a, b) => (b.owe - a.owe) || (b.credit - a.credit) || String(a.name).localeCompare(String(b.name)));
  }
  function ledgerPanel() {
    const L = S.ledger;
    if (!L || (L.busy && !L.groups)) return `<section class="panel"><p class="label">${esc(t('ledgerTitle'))}</p><div class="loading" aria-busy="true"></div></section>`;
    if (L.error) return `<section class="panel"><p class="label">${esc(t('ledgerTitle'))}</p><p class="empty small">${esc(t('errLoad'))}</p></section>`;
    const list = ledgerPeople();
    const owe = C.round2(list.reduce((s, p) => s + p.owe, 0)), cred = C.round2(list.reduce((s, p) => s + p.credit, 0));
    // the check that nothing is lost: every invoice − everything collected = what people owe − what sits in wallets
    const billed = C.round2(list.reduce((s, p) => s + p.lines.reduce((x, l) => x + C.num(l.total), 0), 0));
    const got = C.round2(list.reduce((s, p) => s + p.lines.reduce((x, l) => x + C.num(l.paid), 0), 0));
    const pend = C.round2(list.reduce((s, p) => s + p.lines.reduce((x, l) => x + C.num(l.reported || 0), 0), 0));
    const fresh = L.stale ? `<small class="ledger-fresh off">⚠️ ${esc(t('ledgerStale'))}</small>` : `<small class="ledger-fresh"><i aria-hidden="true"></i>${esc(t('ledgerLive', { t: fmtTime(L.at || Date.now()) }))}</small>`;
    const myPI = { instapay: S.profile.instapay, wallet: S.profile.wallet };
    const state = x => x.state === 'paid' ? (x.paid - x.total > 0.009 ? 'over' : 'paid') : x.state;
    return `<section class="panel ledger">
      <div class="section-head"><h2>${esc(t('ledgerTitle'))}</h2><button class="ghost small" data-act="ledgerRefresh" aria-label="${esc(t('ledgerRefresh'))}">${L.busy ? '…' : '↻'}</button></div>
      ${fresh}
      <div class="ledger-tot tnum">
        <span class="warn"><small>${esc(t('ledgerOwedAll'))}</small><b>${esc(money(owe))}</b></span>
        <span class="ok"><small>${esc(t('ledgerWallets'))}</small><b>${esc(money(cred))}</b></span>
      </div>
      <p class="ledger-check tnum">${esc(t('ledgerCheck', { b: C.fmtMoney(billed), g: C.fmtMoney(got), d: C.fmtMoney(C.round2(billed - got)) }))}${pend > 0.009 ? ' · ' + esc(t('ledgerPendTot', { a: C.fmtMoney(pend) })) : ''}</p>
      ${list.length ? `<ul class="ledger-list">${list.map(p => {
        const open = S.ledgerOpen === p.key;
        const side = p.owe > 0.009 ? `<b class="tnum debt-amt">${esc(t('ledgerOwes', { a: money(p.owe) }))}</b>` : '';
        const wal = p.credit > 0.009 ? `<span class="chip chip-done tnum">${esc(t('ledgerWallet', { a: C.fmtMoney(p.credit) }))}</span>` : '';
        const clear = !side && !wal ? `<span class="chip chip-out">${esc(t('ledgerClear'))}</span>` : '';
        const msg = t('msgDebt', { name: p.name, total: money(p.owe), n: p.lines.filter(x => x.state !== 'paid').length }) + payLines(myPI);
        return `<li class="${p.owe > 0.009 ? 'owes' : ''}">
          <button class="ledger-row" data-act="ledgerToggle" data-key="${esc(p.key)}" aria-expanded="${open}">
            ${av(p.name, p.key)}
            <span class="p-main"><strong>${esc(p.name)}</strong><small class="muted">${esc(p.groups.map(g => g.name).join(comma()))}</small></span>
            <span class="p-side">${side}${wal}${clear}</span>
          </button>
          ${open ? `<div class="ledger-detail">
            <table class="ledger-lines tnum"><thead><tr><th>${esc(t('ledgerOrder'))}</th><th>${esc(t('ledgerBill'))}</th><th>${esc(t('ledgerPaid'))}</th></tr></thead><tbody>
            ${p.lines.slice().sort((a, b) => b.at - a.at).map(x => `<tr class="st-${state(x)}"><td>${esc(x.rest || '')}<small class="muted"> · ${esc(fmtDate(x.at))}${p.groups.length > 1 ? ' · ' + esc(x.group) : ''}</small></td><td>${esc(C.fmtMoney(x.total))}</td><td>${esc(C.fmtMoney(x.paid))}${state(x) === 'over' ? ` <small class="ok">+${esc(C.fmtMoney(x.paid - x.total))}</small>` : ''}</td></tr>`).join('')}
            </tbody></table>
            ${p.credit > 0.009 ? `<p class="muted small-text">${esc(t('ledgerWalletHint', { a: money(p.credit) }))}</p>` : ''}
            <div class="debt-actions">
              ${p.owe > 0.009 && p.phone ? wa(waLink(p.phone, msg), t('remind')) : ''}
              <div class="seg small">${['cash', 'instapay'].map(mt => `<button class="${(S.payMethod['l_' + p.key] || 'cash') === mt ? 'on' : ''}" data-act="payMethod" data-key="l_${esc(p.key)}" data-m="${mt}">${esc(t('method_' + mt))}</button>`).join('')}</div>
            </div>
            <div class="ledger-pay">
              <label><span>💵 ${esc(t('lpGot'))}</span>
                <input type="number" inputmode="decimal" min="0" step="0.01" id="lamt_${esc(p.key)}" value="${esc(S.lamt && S.lamt[p.key] != null ? S.lamt[p.key] : p.owe > 0.009 ? String(C.round2(p.owe)) : '')}" placeholder="0"></label>
              <button class="primary small" data-act="ledgerRecord" data-key="${esc(p.key)}">${esc(t('lpSave'))}</button>
            </div>
            <p class="muted small-text">${esc(t(p.owe > 0.009 ? 'lpHint' : 'lpHintWallet'))}</p>
            <button class="secondary small st-full" data-act="statement" data-key="${esc(p.key)}" data-src="ledger">📄 ${esc(t('stFull'))}</button>
          </div>` : ''}
        </li>`;
      }).join('')}</ul>` : `<p class="empty small">${esc(t('nobodyOwes'))}</p>`}
    </section>`;
  }

  // the host: anyone who ever ordered with me, to open their statement (even when they owe nothing)
  function stPeoplePicker() {
    const mine = pairs()[me()] || {};
    const list = Object.values(mine).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (!list.length) return '';
    return `<details class="panel st-pick"${openSet('stPick')} data-set="stPick"><summary><strong>📄 ${esc(t('stPeople'))}</strong> <small class="muted">${esc(t('peopleN', { n: list.length }))}</small></summary>
      <ul class="st-pick-list">${list.map(p => `<li><button class="row-link" data-act="statement" data-key="${esc(p.key)}" data-host="${esc(me())}"><span><strong>${esc(p.name)}</strong></span><span class="tnum ${stBalCls(p.balance)}">${esc(stBal(p.balance))}</span></button></li>`).join('')}</ul></details>`;
  }
  /* the host puts money into someone's wallet (or takes it out): it pays his next orders, like money he paid ahead */
  function walletBal(key) {
    if (isSiteAdmin() && S.ledger && S.ledger.groups) { const P = ledgerAll().P; return P[key] ? C.round2(P[key].balance) : 0; }
    const p = (pairs()[me()] || {})[key]; return p ? C.round2(p.balance) : 0;
  }
  function walletPanel() {
    const ppl = Object.values(people(null) || {}).filter(p => p.key !== me()).sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar'));
    if (!ppl.length) return '';
    const W = S.wal = S.wal || { key: '', mode: 'add', amt: '', note: '' };
    if (!ppl.some(p => p.key === W.key)) W.key = '';
    const sel = W.key ? ppl.find(p => p.key === W.key) : null;
    const bal = sel ? walletBal(sel.key) : 0;
    const balTxt = bal > 0.009 ? t('walBalHas', { a: money(bal) }) : bal < -0.009 ? t('walBalOwes', { a: money(-bal) }) : t('walBalZero');
    const amt = C.num(W.amt), after = C.round2(bal + (W.mode === 'add' ? amt : -amt));
    const recent = (S.walletCarts || []).slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 5);
    return `<details class="panel wallet-panel set-det" data-set="walletPanel"${W.key ? ' open' : ''}>
      <summary><strong>💰 ${esc(t('walTitle'))}</strong><small class="muted"> · ${esc(t('walSub'))}</small></summary>
      <label class="wal-f"><span>${esc(t('walWho'))}</span>
        <select data-change="walWho"><option value="">${esc(t('walPick'))}</option>${ppl.map(p => `<option value="${esc(p.key)}"${p.key === W.key ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      ${sel ? `<p class="wal-bal tnum ${bal > 0.009 ? 'pos' : bal < -0.009 ? 'neg' : ''}">${av(sel.name, sel.key)} ${esc(balTxt)}</p>
      <div class="seg wal-mode">${['add', 'sub'].map(m => `<button class="${W.mode === m ? 'on' : ''}" data-act="walMode" data-m="${m}">${esc(t(m === 'add' ? 'walAdd' : 'walSub2'))}</button>`).join('')}</div>
      <div class="ledger-pay">
        <label><span>${esc(t('walAmt'))}</span><input type="number" inputmode="decimal" min="0" step="0.01" id="walAmt" value="${esc(W.amt)}" placeholder="0"></label>
        <label><span>${esc(t('walNote'))}</span><input type="text" id="walNote" maxlength="60" value="${esc(W.note)}" placeholder="${esc(t('walNotePh'))}"></label>
      </div>
      ${amt > 0 ? `<p class="muted small-text tnum">${esc(t('walAfter', { a: after > 0.009 ? t('walBalHas', { a: money(after) }) : after < -0.009 ? t('walBalOwes', { a: money(-after) }) : t('walBalZero') }))}</p>` : ''}
      <button class="primary block" data-act="walSave"${amt > 0 ? '' : ' disabled'}>${esc(t(W.mode === 'add' ? 'walSaveAdd' : 'walSaveSub', { a: amt > 0 ? C.fmtMoney(amt) : '' }))}</button>
      <p class="muted small-text">${esc(t('walHint'))}</p>` : ''}
      ${recent.length ? `<p class="label">${esc(t('walRecent'))}</p><ul class="wal-recent tnum">${recent.map(c => Object.entries(c.wallet || {}).map(([k, e]) => `<li><span>${esc(e.name || '')}${e.note ? ` <small class="muted">· ${esc(e.note)}</small>` : ''}<small class="muted"> · ${esc(fmtDate(c.createdAt))}</small></span><b class="${C.num(e.amount) < 0 ? 'neg' : 'pos'}">${C.num(e.amount) > 0 ? '+' : '−'}${esc(C.fmtMoney(Math.abs(C.num(e.amount))))}</b></li>`).join('')).join('')}</ul>` : ''}
    </details>`;
  }

  function viewMoney() {
    const toMe = owedToMe();
    const credits = Object.values(pairs()[me()] || {}).filter(p => p.balance > 0.009);
    const { owe, credit } = myDebts();
    const pend = pendingForMe();
    const tot = list => C.round2(list.reduce((s, p) => s + Math.abs(p.balance), 0));
    const myPI = { instapay: S.profile.instapay, wallet: S.profile.wallet };
    // three numbers first, then what needs me: what I owe, payments to confirm, what people owe me
    const wal = C.round2(credit.reduce((x, p) => x + p.balance, 0));
    const tiles = `<div class="money-tiles tnum">
        <div class="${owe.length ? 'warn' : 'ok'}"><span>${esc(t('moneyOweT'))}</span><b>${esc(money(tot(owe)))}</b></div>
        <div class="ok"><span>${esc(t('moneyWalletT'))}</span><b>${esc(money(wal))}</b></div>
        ${toMe.length || isAdmin() ? `<div class="sun"><span>${esc(t('moneyToMeT'))}</span><b>${esc(money(tot(toMe)))}</b></div>` : ''}
      </div>`;
    const oweSec = `<section class="stack">
        <div class="section-head"><h2>${esc(t('youOwe'))}</h2><b class="tnum">${esc(money(tot(owe)))}</b></div>
        ${owe.length ? owe.map(p => {
          const last = cartById(p.carts[p.carts.length - 1].id);
          const pi = (last && last.payInfo) || {};
          const method = S.payMethod['o_' + p.host] || 'instapay';
          const reported = last && last.payments && last.payments[me()] && last.payments[me()].status === 'reported';
          return `<div class="panel owe">
            <div class="bc-head"><strong>${esc(p.hostName)}</strong><b class="tnum bc-total">${esc(money(-p.balance))}</b></div>
            <small class="muted">${esc(p.carts.filter(x => x.state !== 'paid').map(x => x.rest + ' (' + fmtAgo(x.at) + ')').join(comma()))}</small>
            ${reported ? '' : payButtons(pi, -p.balance)}
            ${reported ? `<p class="muted small-text">${esc(t('waitingConfirm', { host: p.hostName, m: '' }))}</p>` : `<div class="pay-row">
              <div class="seg small">${METHODS.map(mt => `<button class="${method === mt ? 'on' : ''}" data-act="payMethod" data-key="o_${esc(p.host)}" data-m="${mt}">${esc(t('method_' + mt))}</button>`).join('')}</div>
              <button class="primary small" data-act="reportDebt" data-host="${esc(p.host)}">${esc(t('iPaidAll', { a: C.fmtMoney(-p.balance) }))}</button>
            </div>`}
          </div>`;
        }).join('') : `<p class="empty small">${esc(t('youOweNothing'))}</p>`}
        ${credit.length ? `<p class="muted small-text">${esc(t('yourCredit'))}: ${esc(credit.map(p => p.hostName + ' ' + C.fmtMoney(p.balance)).join(comma()))}</p>` : ''}
</section>`;
    return `<h1>${esc(t('navMyMoney'))}</h1>
      ${tiles}
      ${owe.length ? oweSec : ''}
      ${tqWalletCard()}

      ${pend.length ? `<section class="stack">
        <div class="section-head"><h2>${esc(t('toConfirm'))}</h2><span class="chip chip-picking tnum">${pend.length}</span></div>
        <ul class="people">${pend.map(({ c, key, p }) => {
          const m = (c.members || {})[key] || {};
          return `<li class="person"><span class="avatar sm">${esc(initial(m.name))}</span>
            <span class="p-main"><strong>${esc(m.name)}</strong><small class="muted">${esc(t('method_' + (p.method || 'cash')))} · ${esc(money(p.amount))} · ${esc(c.restaurant.name)} (${esc(fmtAgo(c.createdAt))})</small></span>
            <span class="p-side"><button class="primary small" data-act="confirmPayIn" data-cart="${esc(c.id)}" data-key="${esc(key)}">✓ ${esc(t('confirm'))}</button><button class="ghost small" data-act="rejectPayIn" data-cart="${esc(c.id)}" data-key="${esc(key)}">${esc(t('notReceived'))}</button></span></li>`;
        }).join('')}</ul></section>` : ''}

      ${isSiteAdmin() ? ledgerPanel() : `<section class="stack">
        <div class="section-head"><h2>${esc(t('owedToYou'))}</h2><b class="tnum">${esc(money(tot(toMe)))}</b></div>
        ${toMe.length ? `<ul class="people">${toMe.map(p => {
          const msg = t('msgDebt', { name: p.name, total: money(-p.balance), n: p.carts.filter(x => x.state !== 'paid').length }) + payLines(myPI);
          const method = S.payMethod['d_' + p.key] || 'cash';
          return `<li class="person debt">
            ${av(p.name, p.key)}
            <span class="p-main"><strong>${esc(p.name)}</strong><small class="muted">${esc(p.carts.filter(x => x.state !== 'paid').map(x => x.rest + ' (' + fmtAgo(x.at) + ')').slice(-3).join(comma()))}</small></span>
            <span class="p-side"><b class="tnum debt-amt">${esc(money(-p.balance))}</b></span>
            <div class="debt-actions">
              ${p.phone ? wa(waLink(p.phone, msg), t('remind')) : ''}
              <div class="seg small">${['cash', 'instapay'].map(mt => `<button class="${method === mt ? 'on' : ''}" data-act="payMethod" data-key="d_${esc(p.key)}" data-m="${mt}">${esc(t('method_' + mt))}</button>`).join('')}</div>
              <button class="secondary small" data-act="recordDebt" data-key="${esc(p.key)}">${esc(t('gotIt', { a: C.fmtMoney(-p.balance) }))}</button>
              <button class="ghost small" data-act="statement" data-key="${esc(p.key)}" data-host="${esc(me())}">📄 ${esc(t('stBtn'))}</button>
            </div></li>`;
        }).join('')}</ul>` : `<p class="empty small">${esc(t('nobodyOwes'))}</p>`}
        ${credits.length ? `<p class="muted small-text">${esc(t('creditsHeld'))}: ${esc(credits.map(p => p.name + ' ' + C.fmtMoney(p.balance)).join(comma()))}</p>` : ''}
        ${stPeoplePicker()}
      </section>`}

      ${refundsPanel()}
      ${isAdmin() && S.gid ? walletPanel() : ''}
      ${owe.length ? '' : `<p class="banner ok"><span>${esc(t('moneyAllClear'))}</span></p>`}
      ${stHosts(me(), moneyCarts()).length ? `<button class="row-link st-link" data-act="statement" data-key="${esc(me())}"><span><strong>📄 ${esc(t('stMine'))}</strong><small class="muted">${esc(t('stMineHint'))}</small></span><span class="chev" aria-hidden="true">›</span></button>` : ''}
      <button class="row-link" data-act="nav" data-to="profile"><span><strong>🧾 ${esc(t('moneyHistory'))}</strong></span><span class="chev" aria-hidden="true">›</span></button>`;
  }
  /* ---------- account statement (كشف حساب) ----------
     Every order and every payment between one person and one host, dated, with the running balance after each line.
     Opened from: My money (my own), Owed to me / group order money (a person, for the host), the admin's ledger (all groups). */
  function openStatement(key, host, src) {
    S.stOpen = null;
    go('statement', { key, host: host || '', src: src || '', per: (S.route && S.route.name === 'statement' && S.route.per) || 'all', back: S.route && S.route.name !== 'statement' ? S.route.name : ((S.route && S.route.back) || 'money') });
  }
  function stPeriod(per) {
    const d = new Date();
    if (per === 'month') return { from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), to: Infinity };
    if (per === 'prev') return { from: new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), to: new Date(d.getFullYear(), d.getMonth(), 1).getTime() - 1 };
    if (per === '30') return { from: startOfDay(Date.now() - 29 * 86400000), to: Infinity };
    return { from: 0, to: Infinity };
  }
  // the hosts this person has orders with (usually one: the group order's host)
  function stHosts(key, carts) {
    const P = C.balances(carts), out = [];
    for (const h of Object.keys(P)) if (P[h][key]) out.push({ host: h, name: h === me() ? t('you') : P[h][key].hostName || '' });
    return out;
  }
  function stData() {
    const R = S.route;
    const carts = R.src === 'ledger' ? ledgerAll().carts : moneyCarts();
    const key = R.key || me();
    let host = R.host || '';
    const hosts = stHosts(key, carts);
    if (R.src === 'ledger') host = me();
    else if (!host || !hosts.some(h => h.host === host)) host = (hosts.find(h => h.host === me()) || hosts[0] || {}).host || me();
    const per = R.per || 'all';
    const st = C.statement(carts, host, key, stPeriod(per));
    // the person's name and number as the group order knows them now (a renamed person shows the new name)
    const pp = (people(null) || {})[key] || {};
    st.name = pp.name || st.name || (key === me() ? (S.profile || {}).name : '') || '';
    st.phone = pp.phone || st.phone || '';
    st.hostName = host === me() ? ((S.profile || {}).name || t('you')) : ((hosts.find(h => h.host === host) || {}).name || '');
    return { st, hosts, host, key, per, carts };
  }
  const stBal = b => b < -0.009 ? t('stOwes', { a: money(-b) }) : b > 0.009 ? t('stCredit', { a: money(b) }) : t('stSquare');
  const stBalCls = b => b < -0.009 ? 'neg' : b > 0.009 ? 'pos' : '';
  const stDate = ms => new Date(ms).toLocaleDateString(loc(), { day: 'numeric', month: 'short' });
  const stDateY = ms => new Date(ms).toLocaleDateString(loc(), { day: 'numeric', month: 'long', year: 'numeric' });
  function stPerLabel(per, st) {
    const p = stPeriod(per);
    if (per === 'all') return st.first ? t('stFromTo', { a: stDateY(st.first), b: stDateY(Date.now()) }) : t('stAllTime');
    return t('stFromTo', { a: stDateY(p.from), b: stDateY(p.to === Infinity ? Date.now() : p.to) });
  }
  function stItemTxt(it) {
    const o = it.opts && it.opts.length ? ' (' + C.optText(it) + ')' : '';
    return (it.qty > 1 ? it.qty + '× ' : '') + C.fixSpelling(it.name) + o;
  }
  // the WhatsApp / copy version: short lines that read well in a chat
  function statementText(st, per) {
    const L = [];
    L.push('🧾 ' + t('stTitle') + ' — ' + t('appName'));
    L.push(st.name + (st.hostName ? ' · ' + t('stWith', { h: st.hostName }) : ''));
    L.push(stPerLabel(per, st));
    L.push('—————');
    if (per !== 'all' || Math.abs(st.opening) > 0.009) L.push(t('stOpening') + ': ' + stBal(st.opening));
    for (const l of st.lines) {
      if (l.type === 'order') {
        L.push('');
        L.push('📅 ' + stDate(l.at) + ' · ' + l.rest + (l.title ? ' (' + l.title + ')' : ''));
        if (l.items.length) L.push('   ' + l.items.map(stItemTxt).join('، '));
        for (const cv of l.covers) L.push('   ' + t('stCovered', { name: cv.name }) + ': ' + C.fmtMoney(cv.amount));
        const ch = C.round2(l.charges.reduce((s2, x) => s2 + x.value, 0));
        if (l.paidBy) L.push('   ' + t('stPaidByTxt', { a: money(l.share), name: l.paidBy.name }));
        else L.push('   ' + t('stFood') + ' ' + C.fmtMoney(l.sub) + (ch > 0.009 ? ' + ' + t('stChargesShort') + ' ' + C.fmtMoney(ch) : ch < -0.009 ? ' − ' + t('stDiscShort') + ' ' + C.fmtMoney(-ch) : '') + (l.roundUp > 0.009 ? ' + ' + t('stRoundShort') + ' ' + C.fmtMoney(l.roundUp) : '') + ' = *' + money(l.debit) + '*');
        if (l.fromWallet) L.push('   💰 ' + t('stFromWallet', { a: money(l.fromWallet) }));
        L.push('   ' + t('stAfter') + ': ' + stBal(l.balance));
      } else if (l.type === 'adjust') {
        L.push('');
        L.push('🔧 ' + stDate(l.at) + ' · ' + stAdjTitle(l) + ': *' + (l.debit > 0 ? '+' : '−') + money(Math.abs(l.debit)) + '*');
        L.push('   ' + stAdjSub(l));
        for (const x of l.changes) L.push('   • ' + stChangeTxt(x));
        if (l.fromWallet) L.push('   💰 ' + t('stFromWallet', { a: money(l.fromWallet) }));
        L.push('   ' + t('stAfter') + ': ' + stBal(l.balance));
      } else if (l.type === 'payment') {
        L.push('');
        L.push('💵 ' + stDate(l.at) + ' · ' + (l.credit < 0 ? t('stCorrection') : t('stPaidLine', { m: t('method_' + (l.method || 'cash')) })) + ': *' + money(l.credit) + '*');
        L.push('   ' + t('stAfter') + ': ' + stBal(l.balance));
      } else if (l.type === 'pending') {
        L.push('');
        L.push('⏳ ' + stDate(l.at) + ' · ' + t('stPendingTxt', { a: money(l.amount) }));
      } else if (l.type === 'note') {
        L.push('');
        L.push('📅 ' + stDate(l.at) + ' · ' + l.rest + ' — ' + t('stNoteNothing'));
        for (const x of stGoneText(l)) L.push('   ' + x);
      }
    }
    L.push('—————');
    L.push(t('stOrdersN', { n: st.orders }) + ': ' + money(st.billed));
    L.push(t('stPaidTot') + ': ' + money(st.paid));
    L.push('*' + t('stClosing') + ': ' + stBal(st.closing) + '*');
    if (st.closing < -0.009 && st.host === me()) L.push(payLines({ instapay: (S.profile || {}).instapay, instapayLink: (S.profile || {}).instapayLink }).trim());
    return L.filter(x => x != null).join('\n');
  }
  // one change on an order after its invoice went out, in words a non-accountant reads at a glance
  function stChangeTxt(x) {
    const m = v => C.fmtMoney(v);
    const sign = x.diff > 0 ? '+' : '−';
    const d = ' (' + sign + m(Math.abs(x.diff)) + ')';
    if (x.kind === 'price') return t('stChPrice', { name: C.fixSpelling(x.name), a: m(x.from), b: m(x.to) }) + (x.qty > 1 ? ' ×' + x.qty : '') + d;
    if (x.kind === 'qty') return t('stChQty', { name: C.fixSpelling(x.name), a: x.from, b: x.to }) + d;
    if (x.kind === 'added') return t('stChAdded', { name: C.fixSpelling(x.name) }) + d;
    if (x.kind === 'removed') return t('stChRemoved', { name: C.fixSpelling(x.name) }) + d;
    if (x.kind === 'charges') return t('stChCharges', { a: m(x.from), b: m(x.to) }) + d;
    return t('stChOther') + d;
  }
  const stAdjTitle = l => (l.debit > 0 ? t('stAdjUp', { r: l.rest }) : t('stAdjDown', { r: l.rest }));
  const stAdjSub = l => t('stAdjWas', { a: C.fmtMoney(l.from), b: C.fmtMoney(l.to) }) + (l.afterReceipt ? ' · ' + t('stAdjReceipt') : '');
  const stChargeName = x => x.label || ({ hostFee: 1, tqFee: 1 }[x.kind] ? x.kind : t('kind_' + x.kind));
  // one order as a small receipt: the items, the food, each charge, the rounding, people paid for → what this order asks of him
  // items he ordered that didn't reach him: not charged, shown so nothing disappears silently
  function stGoneRows(l) {
    const out = [];
    for (const it of l.missing || []) out.push(`<tr class="sb-ch sb-gone"><td>🚫 ${esc(t('stMissingItem', { item: stItemTxt(it) }))}</td><td><s>${esc(C.fmtMoney(it.price * it.qty))}</s></td></tr>`);
    for (const m of l.movedTo || []) out.push(`<tr class="sb-ch sb-gone"><td>⇄ ${esc(t('stMovedItem', { item: stItemTxt(m.item), name: m.name }))}</td><td><s>${esc(C.fmtMoney(m.item.price * m.item.qty))}</s></td></tr>`);
    return out;
  }
  function stGoneText(l) {
    return (l.missing || []).map(it => t('stMissingItem', { item: stItemTxt(it) })).concat((l.movedTo || []).map(m => t('stMovedItem', { item: stItemTxt(m.item), name: m.name })));
  }
  function stBreakdown(l, screen) {
    const R2 = [];
    for (const it of l.items) R2.push(`<tr><td>${esc(stItemTxt(it))}${it.note ? `<small> · ${esc(it.note)}</small>` : ''}</td><td>${esc(C.fmtMoney(it.price * it.qty))}</td></tr>`);
    if (l.items.length && (l.charges.length || l.covers.length || l.roundUp > 0.009)) R2.push(`<tr class="sb-sum"><td>${esc(t('stFood'))}</td><td>${esc(C.fmtMoney(l.sub))}</td></tr>`);
    for (const x of l.charges) R2.push(`<tr class="sb-ch"><td>${esc(stChargeName(x))}${x.pct ? ` <small>${esc(x.pct)}%</small>` : ''}</td><td dir="ltr">${x.value < 0 ? '−' : '+'}${esc(C.fmtMoney(Math.abs(x.value)))}</td></tr>`);
    for (const cv of l.covers) R2.push(`<tr class="sb-ch"><td>🤝 ${esc(t('stCovered', { name: cv.name }))}${cv.items.length ? `<small> · ${esc(cv.items.map(stItemTxt).join(comma()))}</small>` : ''}</td><td dir="ltr">+${esc(C.fmtMoney(cv.amount))}</td></tr>`);
    if (l.roundUp > 0.009) R2.push(`<tr class="sb-ch"><td>${esc(t('stRoundShort'))}</td><td dir="ltr">+${esc(C.fmtMoney(l.roundUp))}</td></tr>`);
    if (l.paidBy) R2.push(`<tr class="sb-ch"><td>🤝 ${esc(t('stPaidByTxt', { a: C.fmtMoney(l.share), name: l.paidBy.name }))}</td><td dir="ltr">−${esc(C.fmtMoney(l.share))}</td></tr>`);
    R2.push(...stGoneRows(l));
    R2.push(`<tr class="sb-tot"><td>${esc(t('stShare'))}</td><td>${esc(screen ? money(l.debit) : C.fmtMoney(l.debit))}</td></tr>`);
    return `<table class="st-bd tnum"><tbody>${R2.join('')}</tbody></table>`;
  }
  /* the printed / PDF statement: an A4 page like a bank statement — header, summary, then one table
     (date · details · due · paid · balance), with each order's receipt under its name */
  function stPaperHtml() {
    const { st, per } = stData();
    const R = S.route;
    const bal = b => `<span class="${stBalCls(b)}">${esc(C.fmtMoney(Math.abs(b)))}</span><small>${esc(b < -0.009 ? t('stDr') : b > 0.009 ? t('stCr') : '')}</small>`;
    const rows = st.lines.map((l, i) => {
      if (l.type === 'order') return `<tr class="pp-order">
          <td class="pp-d">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></td>
          <td class="pp-x"><b>${esc(l.rest)}</b>${l.title ? ` <small>· ${esc(l.title)}</small>` : ''}${R.src === 'ledger' ? `<small> · ${esc(l.hostName)}</small>` : ''}${stBreakdown(l, false)}${l.fromWallet ? `<small>💰 ${esc(t('stFromWallet', { a: money(l.fromWallet) }))}</small>` : ''}</td>
          <td class="pp-n pp-dr">${l.debit > 0.009 ? esc(C.fmtMoney(l.debit)) : '—'}</td><td class="pp-n"></td><td class="pp-n pp-b">${bal(l.balance)}</td></tr>`;
      if (l.type === 'adjust') return `<tr class="pp-adj">
          <td class="pp-d">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></td>
          <td class="pp-x"><b>🔧 ${esc(stAdjTitle(l))}</b><small> · ${esc(stAdjSub(l))}</small><ul class="pp-chg">${l.changes.map(x => `<li>${esc(stChangeTxt(x))}</li>`).join('')}</ul>${l.fromWallet ? `<small>💰 ${esc(t('stFromWallet', { a: money(l.fromWallet) }))}</small>` : ''}</td>
          <td class="pp-n pp-dr">${l.debit > 0.009 ? esc(C.fmtMoney(l.debit)) : ''}</td><td class="pp-n pp-cr">${l.debit < -0.009 ? esc(C.fmtMoney(-l.debit)) : ''}</td><td class="pp-n pp-b">${bal(l.balance)}</td></tr>`;
      if (l.type === 'payment') return `<tr class="pp-pay">
          <td class="pp-d">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></td>
          <td class="pp-x"><b>${esc(l.credit < 0 ? t('stCorrection') : t('stPaidLine', { m: t('method_' + (l.method || 'cash')) }))}</b><small> · ${esc(t('stOnOrder', { r: l.rest }))}</small></td>
          <td class="pp-n"></td><td class="pp-n pp-cr" dir="ltr">${l.credit < 0 ? '−' : ''}${esc(C.fmtMoney(Math.abs(l.credit)))}</td><td class="pp-n pp-b">${bal(l.balance)}</td></tr>`;
      return `<tr class="pp-pend"><td class="pp-d">${esc(stDate(l.at))}</td><td class="pp-x"><b>⏳ ${esc(t('stPending'))}</b><small> · ${esc(t('method_' + (l.method || 'cash')))} · ${esc(t('stPendingHint'))}</small></td><td class="pp-n"></td><td class="pp-n">(${esc(C.fmtMoney(l.amount))})</td><td class="pp-n"></td></tr>`;
    }).join('');
    const closeLbl = st.closing < -0.009 ? t('stHeOwes') : st.closing > 0.009 ? t('stWallet') : t('stSquare');
    return `<article class="st-paper" dir="${S.lang === 'ar' ? 'rtl' : 'ltr'}" lang="${S.lang}">
      <header class="pp-head">
        <div class="pp-brand">${logoSvg()}<div><b>${esc(t('appName'))}</b><small>tarweaqa.com</small></div></div>
        <div class="pp-title"><h1>${esc(t('stTitle'))}</h1><small>${esc(t('stIssued', { d: stDateY(Date.now()) }))}</small></div>
      </header>
      <section class="pp-meta">
        <div><span>${esc(t('stFor'))}</span><b>${esc(st.name)}</b>${st.phone ? `<small dir="ltr">${esc(localPhone(st.phone))}</small>` : ''}</div>
        <div><span>${esc(t('stAccountWith'))}</span><b>${esc(R.src === 'ledger' ? (S.profile || {}).name || '' : st.hostName)}</b><small>${esc(R.src === 'ledger' ? t('stAllGroups') : (S.group || {}).name || '')}</small></div>
        <div><span>${esc(t('stPeriod'))}</span><b>${esc(stPerLabel(per, st))}</b></div>
      </section>
      <section class="pp-sum tnum">
        <div><span>${esc(t('stOpening'))}</span><b>${bal(st.opening)}</b></div>
        <div><span>${esc(t('stOrdersN', { n: st.orders }))}</span><b>${esc(C.fmtMoney(st.billed))}</b></div>
        <div><span>${esc(t('stPaidTot'))}</span><b>${esc(C.fmtMoney(st.paid))}</b></div>
        <div class="pp-close ${stBalCls(st.closing)}"><span>${esc(closeLbl)}</span><b>${esc(C.fmtMoney(Math.abs(st.closing)))} ${esc(cur())}</b></div>
      </section>
      <table class="pp-table tnum">
        <thead><tr><th>${esc(t('invDate'))}</th><th>${esc(t('stDetails'))}</th><th>${esc(t('stColDue'))}</th><th>${esc(t('stColPaid'))}</th><th>${esc(t('stColBal'))}</th></tr></thead>
        <tbody>
          <tr class="pp-edge"><td></td><td><b>${esc(t('stOpening'))}</b></td><td></td><td></td><td class="pp-n pp-b">${bal(st.opening)}</td></tr>
          ${rows || `<tr><td></td><td colspan="4">${esc(t('stEmpty'))}</td></tr>`}
        </tbody>
        <tfoot>
          <tr><td></td><td>${esc(t('stTotals'))}</td><td class="pp-n">${esc(C.fmtMoney(st.billed))}</td><td class="pp-n">${esc(C.fmtMoney(st.paid))}</td><td class="pp-n pp-b">${bal(st.closing)}</td></tr>
        </tfoot>
      </table>
      ${st.pending > 0.009 ? `<p class="pp-note">⏳ ${esc(t('stPendingBanner', { a: money(st.pending) }))}</p>` : ''}
      <p class="pp-note">${esc(t('stLegend'))}</p>
      <footer class="pp-foot">${esc(t('appName'))} · tarweaqa.com · ${esc(t('stIssued', { d: stDateY(Date.now()) + ' ' + fmtTime(Date.now()) }))}</footer>
    </article>`;
  }
  function viewStatement(paper) {
    const { st, hosts, host, key, per } = stData();
    const mine = key === me();
    const R = S.route;
    const perSeg = `<div class="seg small st-per">${[['all', t('stPerAll')], ['month', t('stPerMonth')], ['prev', t('stPerPrev')], ['30', t('stPer30')]].map(([k, l]) => `<button class="${per === k ? 'on' : ''}" data-act="stPer" data-v="${k}">${esc(l)}</button>`).join('')}</div>`;
    const hostSeg = mine && hosts.length > 1 && R.src !== 'ledger' ? `<div class="seg small">${hosts.map(h => `<button class="${h.host === host ? 'on' : ''}" data-act="stHost" data-v="${esc(h.host)}">${esc(t('stWith', { h: h.name }))}</button>`).join('')}</div>` : '';
    const row = l => {
      if (l.type === 'note') return `<li class="st-line st-note">
          <span class="st-date tnum">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></span>
          <span class="st-desc"><strong>🧾 ${esc(l.rest)}</strong>${stGoneText(l).map(x => `<small class="muted">${esc(x)}</small>`).join('')}${l.asked > 0.009 ? `<small class="muted">${esc(t('stNoteAsked', { a: money(l.asked) }))}</small>` : ''}</span>
          <span class="st-amt tnum"><b class="muted">0</b><small class="${stBalCls(l.balance)}">${esc(C.fmtMoney(Math.abs(l.balance)))}${l.balance < -0.009 ? ' ' + esc(t('stDr')) : l.balance > 0.009 ? ' ' + esc(t('stCr')) : ''}</small></span></li>`;
      if (l.type === 'pending') return `<li class="st-line st-pending">
          <span class="st-date tnum">${esc(stDate(l.at))}</span>
          <span class="st-desc"><strong>⏳ ${esc(t('stPending'))}</strong><small class="muted">${esc(t('method_' + (l.method || 'cash')))} · ${esc(l.rest)} · ${esc(t('stPendingHint'))}</small></span>
          <span class="st-amt tnum"><b class="muted">${esc(C.fmtMoney(l.amount))}</b></span></li>`;
      if (l.type === 'adjust') return `<li class="st-line st-adj">
          <span class="st-date tnum">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></span>
          <span class="st-desc"><strong>🔧 ${esc(stAdjTitle(l))}</strong><small class="muted">${esc(stAdjSub(l))}</small>
            <ul class="st-chg">${l.changes.map(x => `<li>${esc(stChangeTxt(x))}</li>`).join('')}</ul>
            ${l.fromWallet ? `<small class="st-wal">💰 ${esc(t('stFromWallet', { a: money(l.fromWallet) }))}</small>` : ''}</span>
          <span class="st-amt tnum"><b dir="ltr" class="${l.debit > 0 ? 'neg' : 'pos'}">${l.debit > 0 ? '−' : '+'}${esc(C.fmtMoney(Math.abs(l.debit)))}</b><small class="${stBalCls(l.balance)}">${esc(C.fmtMoney(Math.abs(l.balance)))}${l.balance < -0.009 ? ' ' + esc(t('stDr')) : l.balance > 0.009 ? ' ' + esc(t('stCr')) : ''}</small></span></li>`;
      if (l.type === 'payment') return `<li class="st-line st-pay">
          <span class="st-date tnum">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></span>
          <span class="st-desc"><strong>💵 ${esc(l.credit < 0 ? t('stCorrection') : t('stPaidLine', { m: t('method_' + (l.method || 'cash')) }))}</strong><small class="muted">${esc(t('stOnOrder', { r: l.rest }))}</small></span>
          <span class="st-amt tnum"><b dir="ltr" class="${l.credit < 0 ? 'neg' : 'pos'}">${l.credit < 0 ? '−' : '+'}${esc(C.fmtMoney(Math.abs(l.credit)))}</b><small class="${stBalCls(l.balance)}">${esc(C.fmtMoney(Math.abs(l.balance)))}${l.balance < -0.009 ? ' ' + esc(t('stDr')) : l.balance > 0.009 ? ' ' + esc(t('stCr')) : ''}</small></span></li>`;
      const id = l.cartId;
      const open = paper || S.stOpen === id;
      const canOpen = !!S.carts.find(c => c.id === id);
      return `<li class="st-line st-order${open ? ' open' : ''}">
          <button class="st-head" data-act="stToggle" data-id="${esc(id)}" aria-expanded="${open}">
            <span class="st-date tnum">${esc(stDate(l.at))}<small>${esc(fmtTime(l.at))}</small></span>
            <span class="st-desc"><strong>🧾 ${esc(l.rest)}${l.title ? ` <small class="muted">· ${esc(l.title)}</small>` : ''}</strong>
              <small class="muted">${esc(l.paidBy ? t('stPaidBy', { name: l.paidBy.name }) : l.items.length ? t('stItemsN', { n: l.items.reduce((s2, x) => s2 + x.qty, 0) }) + (l.covers.length ? ' · ' + t('stCoversN', { n: l.covers.length }) : '') : l.covers.length ? t('stCoversN', { n: l.covers.length }) : '')}${R.src === 'ledger' || !host ? ' · ' + esc(l.hostName) : ''}</small></span>
            <span class="st-amt tnum"><b dir="ltr" class="${l.debit > 0.009 ? 'neg' : 'muted'}">${l.debit > 0.009 ? '−' + esc(C.fmtMoney(l.debit)) : '0'}</b><small class="${stBalCls(l.balance)}">${esc(C.fmtMoney(Math.abs(l.balance)))}${l.balance < -0.009 ? ' ' + esc(t('stDr')) : l.balance > 0.009 ? ' ' + esc(t('stCr')) : ''}</small></span>
          </button>
          ${open ? `<div class="st-detail">${stBreakdown(l, true)}${l.asSent ? `<p class="muted small-text">${esc(t('stAsSent'))}</p>` : ''}${l.fromWallet ? `<p class="st-wal">💰 ${esc(t('stFromWallet', { a: money(l.fromWallet) }))}</p>` : ''}
            ${canOpen && !paper ? `<button class="ghost small st-open" data-act="stOpenOrder" data-id="${esc(id)}">${esc(t('stOpenOrder'))} ›</button>` : ''}
          </div>` : ''}
        </li>`;
    };
    const text = statementText(st, per);
    const phone = !mine ? st.phone : '';
    const backTo = R.back && R.back !== 'statement' ? R.back : 'money';
    const article = `      <article class="statement">
        <header class="st-top">
          <div class="inv-brand">${logoSvg()}<div><b>${esc(t('appName'))}</b><small>${esc(t('stTitle'))}</small></div></div>
          <div class="st-who"><strong>${esc(st.name)}</strong>${st.phone && !mine ? `<small class="tnum" dir="ltr">${esc(localPhone(st.phone))}</small>` : ''}
            <small class="muted">${esc(R.src === 'ledger' ? t('stAllGroups') : t('stWith', { h: st.hostName }))}</small></div>
        </header>
        ${paper ? '' : hostSeg}
        ${paper ? '' : perSeg}
        <p class="muted small-text st-range">${esc(stPerLabel(per, st))} · ${esc(t('stIssued', { d: stDateY(Date.now()) }))}</p>
        <div class="money-tiles tnum st-tiles">
          <div><span>${esc(t('stOrdersN', { n: st.orders }))}</span><b>${esc(C.fmtMoney(st.billed))}</b></div>
          <div class="ok"><span>${esc(t('stPaidTot'))}</span><b>${esc(C.fmtMoney(st.paid))}</b></div>
          <div class="${st.closing < -0.009 ? 'warn' : st.closing > 0.009 ? 'ok' : ''}"><span>${esc(st.closing < -0.009 ? (mine ? t('stYouOwe') : t('stHeOwes')) : st.closing > 0.009 ? t('stWallet') : t('stClosing'))}</span><b>${esc(C.fmtMoney(Math.abs(st.closing)))}</b></div>
        </div>
        ${st.pending > 0.009 ? `<p class="banner soft"><span>⏳ ${esc(t('stPendingBanner', { a: money(st.pending) }))}</span></p>` : ''}
        <ul class="st-lines">
          <li class="st-line st-edge"><span class="st-date"></span><span class="st-desc"><strong>${esc(t('stOpening'))}</strong></span><span class="st-amt tnum"><b class="${stBalCls(st.opening)}">${esc(stBal(st.opening))}</b></span></li>
          ${st.lines.length ? st.lines.map(row).join('') : `<li class="empty small">${esc(t('stEmpty'))}</li>`}
          <li class="st-line st-edge st-close"><span class="st-date"></span><span class="st-desc"><strong>${esc(t('stClosing'))}</strong>${per !== 'all' && Math.abs(st.balance - st.closing) > 0.009 ? `<small class="muted">${esc(t('stToday', { a: stBal(st.balance) }))}</small>` : ''}</span><span class="st-amt tnum"><b class="${stBalCls(st.closing)}">${esc(stBal(st.closing))}</b></span></li>
        </ul>
        <p class="muted small-text st-legend">${esc(t('stLegend'))}</p>
      </article>`;
    if (paper) return article.replace(/<button class="st-head"([^>]*)>/g, '<div class="st-head">').replace(/<\/button>(\s*)(<div class="st-detail">)/g, '</div>$1$2');
    return `${back(backTo)}
      ${article}
      <div class="st-actions no-print">
        ${wa(waLink(phone, text), mine ? t('stShareWa') : t('stSendWa', { name: st.name }), 'small')}
        <button class="secondary small" data-act="copy" data-text="${esc(text)}">${esc(t('stCopy'))}</button>
        <button class="secondary small" data-act="stPrint">🖨 ${esc(t('stPrint'))}</button>
      </div>`;
  }
  /* InstaPay: accept the handle, the ipn.eg link, or the whole "send money to me" message pasted as is */
  function splitInsta(text) {
    const v = String(text || '').trim();
    const link = (v.match(/https?:\/\/(?:www\.)?ipn\.eg\/\S+/i) || [])[0] || '';
    let handle = (v.match(/[\w.\-]+@instapay/i) || [])[0] || '';
    if (!handle && link) { const m = link.match(/\/S\/([^/]+)\/instapay/i); if (m) handle = m[1] + '@instapay'; }
    if (!handle && !link) handle = v;
    return { instapay: handle, instapayLink: link };
  }
  const instaValue = pi => (pi && (pi.instapayLink || pi.instapay)) || '';
  // pay box: one tap to InstaPay with the amount shown, plus the handle and wallet to copy
  function payButtons(pi, amount) {
    pi = pi || {};
    const amt = C.fmtMoney(amount || 0);
    // InstaPay links can't carry an amount, so the tap copies it: in InstaPay it is one long-press → Paste
    return `${pi.instapayLink ? `<a class="insta-btn" href="${esc(pi.instapayLink)}" target="_blank" rel="noopener" data-act="payGo" data-keep="1" data-text="${esc(amt)}">💸 ${esc(t('payInsta', { a: money(amount || 0) }))}</a>
        <p class="muted small-text insta-note">${esc(t('payInstaNote2', { a: amt }))}</p>` : ''}
      ${pi.instapay ? `<p class="pay-line"><span>InstaPay</span><code dir="ltr">${esc(pi.instapay)}</code><button class="ghost small" data-act="copy" data-text="${esc(pi.instapay)}">${esc(t('copy'))}</button></p>` : ''}
`;
  }
  function payLines(pi) {
    const L = [];
    if (pi.instapayLink) L.push(t('msgPayLink', { link: pi.instapayLink }));
    if (pi.instapay) L.push('InstaPay: ' + pi.instapay);
    return L.length ? '\n\n' + t('msgPay') + '\n' + L.join('\n') : '';
  }

  /* ---------- group ---------- */
  function viewGroup() {
    const g = S.group;
    const link = groupLink(S.gid);
    const ppl = people(null);
    const keys = Object.keys(ppl).sort((a, b) => (a === g.ownerId ? -1 : b === g.ownerId ? 1 : 0) || ppl[a].name.localeCompare(ppl[b].name));
    const adm = isAdmin();
    const editing = S.gEdit;   // the member whose row is open for editing
    const renaming = S.gRename && adm;
    const memberRow = k => {
      const p = ppl[k];
      const real = !p.guest;
      const canRemove = adm && k !== g.ownerId && k !== me() && (p.guest || isSiteAdmin() || isLocal());
      const rk = 'gRm_' + k;
      const row = `<li class="person${editing === k ? ' editing' : ''}">
          ${av(p.name, k, p.guest ? ' ghosted' : '')}
          <span class="p-main"><strong>${esc(p.name)}${k === me() ? ` <small class="muted">(${esc(t('you'))})</small>` : ''}</strong>${adm ? `<small class="muted tnum" dir="ltr">${esc(localPhone(p.phone || ''))}</small>` : ''}${adm && p.guest ? `<small class="muted">${esc(p.phone ? t('gInvitedNotJoined') : t('gNoApp'))}</small>` : ''}</span>
          <span class="p-side">${isExtra(k) ? `<span class="chip chip-extra">${esc(t('extraChip'))}</span>${adm ? `<button class="ghost small" data-act="makeCore" data-key="${esc(k)}">⭐ ${esc(t('makeCore'))}</button>` : ''}` : ''}${k === g.ownerId ? `<span class="chip chip-ordered">${esc(t('roleOwner'))}</span>` : (g.adminIds || []).includes(k) ? `<span class="chip chip-open">${esc(t('roleAdmin'))}</span>` : ''}${p.guest ? `<span class="chip chip-out">${esc(t('guest'))}</span>` : ''}
            ${adm && p.guest && p.phone ? `<a class="icon-btn wa-mini" href="${esc(waLink(p.phone, t('msgGroupInviteTo', { name: p.name, g: g.name, link })))}" target="_blank" rel="noopener" aria-label="${esc(t('shareWa'))}">${waIcon()}</a>` : ''}
            ${adm ? `<button class="icon-btn" data-act="gEdit" data-key="${esc(k)}" aria-label="${esc(t('edit'))}">✎</button>` : ''}
          </span>
        </li>`;
      if (editing !== k) return row;
      return row + `<li class="person-edit"><form class="panel form" data-submit="gMember" data-key="${esc(k)}" novalidate>
          <label class="field"><span>${esc(t('personName'))}</span><input name="name" value="${esc(p.name)}"></label>
          ${real ? `<p class="muted small-text">${esc(t('gPhoneIsLogin', { p: localPhone(p.phone || '') }))}</p>`
            : `<label class="field"><span>${esc(t('personPhoneOpt'))}</span><input name="phone" type="tel" dir="ltr" value="${esc(localPhone(p.phone || ''))}"></label>`}
          <div class="btn-row">
            <button class="primary small" type="submit">${esc(t('save'))}</button>
            <button class="ghost small" type="button" data-act="gEdit" data-key="">${esc(t('cancel'))}</button>
            ${canRemove ? `<button class="danger-ghost small" type="button" data-act="gRemove" data-key="${esc(k)}">${esc(S.confirmKey === rk ? t('confirmAgain') : t('gRemoveFrom', { g: g.name }))}</button>` : ''}
          </div>
          ${adm && k !== g.ownerId && !canRemove && real ? `<p class="muted small-text">${esc(t('gRemoveSiteOnly'))}</p>` : ''}
        </form></li>`;
    };
    // the group order's page in tabs: its orders · its people · its money · its settings (admins)
    const tabs = [['orders', '🧾 ' + t('gtOrders')], ['people', '👥 ' + t('gtPeople', { n: keys.length })], ['money', '💰 ' + t('gtMoney')]].concat(adm ? [['settings', '⚙️ ' + t('gtSettings')]] : []);
    const gt = tabs.some(([k]) => k === S.gTab) ? S.gTab : 'orders';
    let inner = '';
    if (gt === 'orders') inner = groupOrdersView(g) + dirSection(false);
    else if (gt === 'people') inner = `<section>
        <div class="section-head"><h2>${esc(t('membersN', { n: keys.length }))}</h2></div>
        ${adm ? `<div class="panel seats-panel"><p class="label">👥 ${esc(t('seatsTitle'))}</p><p class="muted small-text">${esc(t('seatsHint'))}</p>${seatsBar({ groupId: g.id, members: {} })}</div>` : ''}
        <ul class="people">${keys.map(memberRow).join('')}</ul>
        ${adm && (g.memberUids || []).includes(me()) ? `<label class="panel switch-row"><input type="checkbox" data-change="iOrder"${notOrdering(me()) ? '' : ' checked'}>
          <span><strong>${esc(t('iOrderLbl'))}</strong><small class="muted">${esc(notOrdering(me()) ? t('iOrderOffHint') : t('iOrderOnHint'))}</small></span></label>` : ''}
      </section>
      ${adm ? addPeoplePanel(g) : ''}
      ${adm ? `<section class="share"><p class="label">${esc(t('inviteTitle'))}</p><div class="share-row">
          <button class="secondary small" data-act="copy" data-text="${esc(link)}">${esc(t('copyLink'))}</button>
          ${wa(waLink('', t('msgGroupInvite', { name: g.name, link })), t('shareWa'))}</div></section>` : ''}`;
    else if (gt === 'money') inner = groupMoneyView(g);
    else inner = `<section class="share">
        <p class="label">${esc(t('inviteTitle'))}</p>
        <div class="share-row">
          <a class="link" dir="ltr" href="${esc(link)}">${esc(link)}</a>
          <a class="secondary small btn-link" href="${esc(link)}">↗ ${esc(t('openLink'))}</a>
          <button class="secondary small" data-act="copy" data-text="${esc(link)}">${esc(t('copyLink'))}</button>
          ${wa(waLink('', t('msgGroupInvite', { name: g.name, link })), t('shareWa'))}
        </div>
        <small class="muted">${esc(t('inviteHint'))}</small>
      </section>
      ${adm ? groupRestView(g) : g.restaurantId ? `<p class="banner soft"><span>🍽 ${esc(t('grRestIs', { r: (S.restaurants.find(x => x.id === g.restaurantId) || {}).name || '' }))}</span></p>` : ''}
      ${adm ? scheduleView(g) : (g.schedule && g.schedule.on ? `<p class="banner soft"><span>⏰ ${esc(scheduleText(g.schedule))}</span></p>` : '')}
      ${adm ? `      <section class="panel perms">
        <p class="label">🔐 ${esc(t('permsTitle'))}</p>
        <ul class="perm-list">
          <li><b>${esc(t('roleOwner'))} / ${esc(t('roleAdmin'))}</b><span>${esc(t('permsAdmin'))}</span></li>
          <li><b>${esc(t('roleMember'))}</b><span>${esc(t('permsMember'))}</span></li>
        </ul>
      </section>` : ''}
      ${S.groups.length > 1 ? `<section class="panel"><p class="label">${esc(t('myGroups'))}</p>${S.groups.map(x => `<button class="row-link${x.id === S.gid ? ' on' : ''}" data-act="switchGroup" data-id="${esc(x.id)}"><span><strong>${esc(x.name)}</strong></span><span class="chev">›</span></button>`).join('')}</section>` : ''}
      ${isSiteAdmin() || isOwner() ? `<details class="panel"><summary>${esc(t('newGroup'))}</summary>
        <form class="form" data-submit="createGroup" novalidate>
          <label class="field"><span>${esc(t('groupName'))}</span><input id="g-new" name="name"></label>
          <label class="check"><input type="checkbox" name="iorder" checked> ${esc(t('iOrderLbl'))}</label>
          <button class="secondary" type="submit">${esc(t('createGroup'))}</button>
        </form></details>` : ''}
      ${isSiteAdmin() || isLocal() || isOwner() ? deleteGroupPanel(g) : ''}`;
    return `<div class="g-title">${renaming
        ? `<form class="inline-form g-rename" data-submit="renameGroup" novalidate><input id="g-rename" name="name" value="${esc(g.name)}" aria-label="${esc(t('groupName'))}"><button class="primary small" type="submit">${esc(t('save'))}</button><button class="ghost small" type="button" data-act="gRename">${esc(t('cancel'))}</button></form>`
        : `<h1>👥 ${esc(g.name)}</h1>${adm ? `<button class="icon-btn" data-act="gRename" aria-label="${esc(t('rename'))}">✎</button>` : ''}`}</div>
      <div class="tabs g-tabs" role="tablist">${tabs.map(([k, l]) => `<button class="tab${gt === k ? ' on' : ''}" role="tab" aria-selected="${gt === k}" data-act="gTab" data-t="${k}">${esc(l)}</button>`).join('')}</div>
      <div class="tab-body">${inner}</div>`;
  }
  // the group order's money: each person's wallet or what they owe across its orders, owing first
  function groupMoneyView(g) {
    const ppl = people(null);
    const P = pairs();
    const rows = [];
    for (const [host, per] of Object.entries(P)) for (const [k, v] of Object.entries(per || {})) {
      if (k === host || !ppl[k]) continue;
      if (!isAdmin() && k !== me()) continue;
      const bal = C.round2(v.balance || 0);
      if (Math.abs(bal) < 0.01) continue;
      rows.push({ key: k, name: ppl[k].name, phone: ppl[k].phone || v.phone, host, hostName: host === me() ? t('you') : (v.hostName || ''), bal, n: (v.carts || []).filter(x => x.state !== 'paid').length });
    }
    rows.sort((x, y) => x.bal - y.bal || x.name.localeCompare(y.name));
    const owe = C.round2(rows.filter(r => r.bal < 0).reduce((s, r) => s - r.bal, 0));
    const credit = C.round2(rows.filter(r => r.bal > 0).reduce((s, r) => s + r.bal, 0));
    if (!rows.length) return `<p class="empty">✓ ${esc(t('gmAllSquare'))}</p>`;
    return `${isAdmin() ? '' : '<!--'}<section class="summary tnum">
        <div><span>${esc(t('gmOwed'))}</span><strong>${esc(money(owe))}</strong></div>
        <div><span>${esc(t('gmWallets'))}</span><strong>${esc(money(credit))}</strong></div>
      </section>${isAdmin() ? '' : '-->'}
      <ul class="people gm-list">${rows.map(r => `<li class="person">
        <span class="avatar sm">${esc(initial(r.name))}</span>
        <span class="p-main"><strong>${esc(r.name)}</strong><small class="muted">${esc(r.bal < 0 ? t('gmOwes', { h: r.hostName }) : t('gmCredit'))}</small></span>
        <span class="p-side"><b class="tnum ${r.bal < 0 ? 'neg' : 'pos'}">${esc(money(Math.abs(r.bal)))}</b>
          ${isAdmin() && r.bal < 0 && r.phone && r.host === me() ? `<a class="wa small" href="${esc(waLink(r.phone, t('msgDebt', { name: r.name, total: money(-r.bal), n: r.n || 1 }) + payLines({ instapay: (S.profile || {}).instapay, wallet: (S.profile || {}).wallet })))}" target="_blank" rel="noopener">${waIcon()} ${esc(t('remindBtn'))}</a>` : ''}
          ${isAdmin() || r.key === me() ? `<button class="ghost small" data-act="statement" data-key="${esc(r.key)}" data-host="${esc(r.host)}">📄 ${esc(t('stBtn'))}</button>` : ''}</span>
      </li>`).join('')}</ul>`;
  }
  // "manage the group order": its page with the management section open, scrolled to it
  function openManage() { S.gTab = 'settings'; go('group'); window.scrollTo(0, 0); }
  // the group order's orders: today's (open) on top, then the earlier ones, newest first
  function groupOrdersView(g) {
    const mine = c => !c.solo || c.ownerId === me() || isAdmin();
    // on top: today's orders (also after they were placed, until paid up) and anything still open; newest first, so today's real order leads
    const today0 = startOfDay(Date.now());
    const isNow = c => isActive(c) || (c.createdAt >= today0 && stageOf(c) !== 'settled');
    const active = S.carts.filter(c => isNow(c) && mine(c)).sort((a, b) => b.createdAt - a.createdAt);
    const past = S.carts.filter(c => !isNow(c) && !c.solo).sort((a, b) => b.createdAt - a.createdAt);
    const groupOpen = active.some(c => !c.solo && isOpenStage(stageOf(c)));
    const shown = S.gMore ? past : past.slice(0, 10);
    return `<section class="g-orders">
      ${active.length ? `<p class="label">${esc(t('gOrdersNow'))}</p><section class="stack">${active.map(activeCard).join('')}</section>` : ''}
      ${!groupOpen && isAdmin() ? quickStart() : ''}
      ${!active.length && !isAdmin() ? `<p class="empty">${esc(g.schedule && g.schedule.on ? t('gNoOpenSched', { s: scheduleText(g.schedule) }) : t('gNoOpen'))}</p>` : ''}
      <div class="section-head"><h2>${esc(t('gOrdersPast', { n: past.length }))}</h2></div>
      ${past.length ? `${monthGroups(shown)}${past.length > shown.length ? `<button class="ghost small center" data-act="gMore">${esc(t('gShowAll', { n: past.length }))}</button>` : ''}` : `<p class="empty">${esc(t('noOrders'))}</p>`}
    </section>`;
  }
  // earlier orders under month headings (نوفمبر 2026 …), each with its count and food total
  function monthGroups(list) {
    const by = new Map();
    for (const c of list) { const d = new Date(c.createdAt); const k = d.getFullYear() * 100 + d.getMonth(); if (!by.has(k)) by.set(k, []); by.get(k).push(c); }
    return Array.from(by.entries()).map(([k, cs]) => {
      const label = new Date(Math.floor(k / 100), k % 100, 1).toLocaleDateString(loc(), { month: 'long', year: 'numeric' });
      return `<p class="label month-head">${esc(label)} <small class="muted">· ${esc(t('ordersN', { n: cs.length }))}</small></p><ul class="cart-list">${cs.map(cartRow).join('')}</ul>`;
    }).join('');
  }
  // the home page shows each group order as one card: its name, restaurant, and how today's order stands; tapping opens it
  function groupFolderCard(gx) {
    const cur = gx.id === S.gid;
    const rest = cur && gx.restaurantId ? (S.restaurants.find(r => r.id === gx.restaurantId) || {}).name : '';
    let status = '', cls = '';
    if (cur) {
      const open = S.carts.filter(c => !c.solo && isOpenStage(stageOf(c))).sort((a, b) => b.createdAt - a.createdAt)[0];
      const waiting = S.carts.filter(c => !c.solo && stageOf(c) === 'closed').length;
      const last = S.carts.filter(c => !c.solo).sort((a, b) => b.createdAt - a.createdAt)[0];
      if (open) {
        const ms = personStatus(open, me());
        status = `🟢 ${esc(t('gfOpen', { r: open.restaurant ? open.restaurant.name : '' }))} · <span class="tnum" data-countdown="${open.closesAt}"></span>${ms === 'done' ? ` · ✓ ${esc(t('gfYouDone'))}` : ms === 'out' ? '' : ` · <b>${esc(t('gfYourTurn'))}</b>`}`;
        cls = ' live';
      } else if (waiting) status = `⏳ ${esc(t('gfWaiting', { n: waiting }))}`;
      else if (last) status = esc(t('gfLast', { d: fmtDay(last.createdAt) }));
      else status = esc(t('gfNone'));
    }
    const n = cur ? Object.keys(people(null)).length : (gx.memberUids || []).length;
    return `<button class="group-folder${cls}${cur ? '' : ' other'}" data-act="openGroup" data-id="${esc(gx.id)}">
      <span class="gf-icon" aria-hidden="true">👥</span>
      <span class="gf-main"><strong>${esc(gx.name)}</strong>
        <small class="muted">${rest ? '🍽 ' + esc(rest) + ' · ' : ''}${esc(t('gfPeople', { n }))}</small>
        ${status ? `<small class="gf-status">${status}</small>` : ''}</span>
      <span class="chev" aria-hidden="true">›</span>
    </button>`;
  }
  function groupFolders() {
    const list = (S.groups || []).filter(x => !x.deletedAt);
    if (!list.length) return '';
    const cur = list.find(x => x.id === S.gid);
    const sorted = (cur ? [Object.assign({}, cur, S.group || {})] : []).concat(list.filter(x => x.id !== S.gid));
    return `<section class="folders"><p class="label">${esc(t('myGroups'))}</p>${sorted.map(groupFolderCard).join('')}${isSiteAdmin() ? '' : ownGroupCard()}</section>`;
  }
  /* a member can run their own group order: their restaurants, their colleagues, their orders and bills */
  function ownGroupCard() {
    const open = openSet && typeof openSet === 'function' ? openSet('owngroup') : '';
    return `<details class="panel own-group set-det" data-set="owngroup"${open}>
      <summary>➕ ${esc(t('ownGroupTitle'))}</summary>
      <p class="muted small-text">${esc(t('ownGroupHint'))}</p>
      <form class="form" data-submit="createGroup" novalidate>
        <label class="field"><span>${esc(t('groupName'))}</span><input id="g-own" name="name" placeholder="${esc(t('groupNamePh'))}"></label>
        <label class="check"><input type="checkbox" name="iorder" checked> ${esc(t('iOrderLbl'))}</label>
        <button class="primary block" type="submit">${plusIcon()} ${esc(t('createGroup'))}</button>
      </form>
    </details>`;
  }
  function deleteGroupPanel(g) {
    const ck = 'gDel_' + g.id;
    const open = S.carts.filter(c => !c.solo && isOpenStage(stageOf(c))).length;
    return `<section class="panel danger-zone">
      <p class="label">🗑 ${esc(t('gDeleteTitle'))}</p>
      <p class="muted small-text">${esc(t('gDeleteHint'))}</p>
      ${S.confirmKey === ck ? `<p class="small-text warn-text">⚠ ${esc(t('gDeleteSure', { g: g.name }))}${open ? ' ' + esc(t('gDeleteOpen', { n: open })) : ''}</p>` : ''}
      <div class="btn-row"><button class="danger-ghost" data-act="gDelete" data-id="${esc(g.id)}">${esc(S.confirmKey === ck ? t('gDeleteConfirm') : t('gDeleteBtn'))}</button>
        ${S.confirmKey === ck ? `<button class="ghost" data-act="gDeleteCancel">${esc(t('cancel'))}</button>` : ''}</div>
    </section>`;
  }

  /* ---------- adding people: from those already known, by hand, or from the phone's contacts ---------- */
  const hasContacts = () => !!(navigator.contacts && navigator.contacts.select && window.ContactsManager);
  // everyone the admin already knows and who isn't in this group order yet: accounts (site admin), and people in his other group orders
  function knownPeople(g) {
    const here = people(null);
    const inHere = new Set(Object.keys(here));
    const herePh = new Set(Object.values(here).map(p => p.phone && C.normPhone(p.phone)).filter(Boolean));
    const out = new Map();
    const add = (key, name, phone, account, from) => {
      const ph = phone ? C.normPhone(phone) : '';
      if (!name || inHere.has(key) || (ph && herePh.has(ph))) return;
      const id = ph || 'n:' + C.normName(name);
      const prev = out.get(id);
      if (!prev || (account && !prev.account)) out.set(id, { key, name, phone: ph, account, from: from || (prev && prev.from) || '' });
    };
    const D = S.adm && S.adm.data;
    if (D && D.people) for (const p of D.people) add(p.uid, p.name, p.phone, true, '');
    for (const x of S.groups || []) {
      if (x.id === g.id) continue;
      for (const [k, r] of Object.entries(x.roster || {})) add(k, r.name, r.phone, !r.guest && (x.memberUids || []).includes(k), x.name);
    }
    return Array.from(out.values()).sort((a, b) => a.name.localeCompare(b.name));
  }
  function addPeoplePanel(g) {
    const mode = S.addMode || 'known';
    if (mode === 'known' && isSiteAdmin() && !(S.adm && S.adm.data) && !S.knownLoading) setTimeout(ensureKnown, 0);
    const known = mode === 'known' ? knownPeople(g) : [];
    const q = C.normName(S.addQ || '');
    const list = known.filter(p => !q || C.normName(p.name).includes(q) || (p.phone && localPhone(p.phone).includes(q.replace(/\D/g, '') || '§')));
    const tabs = [['known', '👥 ' + t('addFromKnown')], ['hand', '✍️ ' + t('addByHand')], ['phone', '📇 ' + t('addFromPhone')]];
    return `<section class="panel add-people">
      <p class="label">${esc(t('gAddPerson'))}</p>
      <div class="seg small add-tabs">${tabs.map(([k, l]) => `<button class="${mode === k ? 'on' : ''}" data-act="addMode" data-m="${k}">${esc(l)}</button>`).join('')}</div>
      ${mode === 'known' ? `
        <input class="search" id="add-q" data-input="addQ" value="${esc(S.addQ || '')}" placeholder="${esc(t('addSearchPh'))}" aria-label="${esc(t('addSearchPh'))}">
        ${S.knownLoading ? `<p class="muted small-text">${esc(t('loading'))}</p>` : ''}
        ${list.length ? `<ul class="people known-list">${list.slice(0, 80).map(p => `<li class="person" data-name="${esc(C.normName(p.name))}" data-phone="${esc(localPhone(p.phone || ''))}">
            <span class="avatar sm${p.account ? '' : ' ghosted'}">${esc(initial(p.name))}</span>
            <span class="p-main"><strong>${esc(p.name)}</strong><small class="muted tnum" dir="ltr">${esc(localPhone(p.phone || ''))}</small>${p.from ? `<small class="muted">${esc(t('addFromGroup', { g: p.from }))}</small>` : ''}</span>
            <span class="p-side"><button class="primary small" data-act="addKnown" data-key="${esc(p.key)}" data-name="${esc(p.name)}" data-phone="${esc(p.phone || '')}" data-acc="${p.account ? 1 : ''}">＋ ${esc(t('addBtn'))}</button></span>
          </li>`).join('')}</ul><p class="muted small-text" id="add-none" hidden>${esc(t('addNoMatch'))}</p>${list.length > 80 ? `<p class="muted small-text">${esc(t('addMore', { n: list.length - 80 }))}</p>` : ''}`
          : `<p class="muted small-text">${esc(S.knownLoading ? '' : q ? t('addNoMatch') : t('addNoKnown'))}</p>`}` : ''}
      ${mode === 'hand' ? `<form class="form" data-submit="addGuest" novalidate>
        <p class="muted small-text">${esc(t('gAddPersonHint'))}</p>
        <div class="grid2">
          <label class="field"><span>${esc(t('personName'))}</span><input id="gu-name" name="name" value="${esc(S.addPick ? S.addPick.name : '')}"></label>
          <label class="field"><span>${esc(t('personPhoneOpt'))}</span><input id="gu-phone" name="phone" data-change="regWarm" type="tel" dir="ltr" placeholder="01xxxxxxxxx" value="${esc(S.addPick ? S.addPick.phone : '')}"></label>
        </div>
        <button class="primary" type="submit">${waIcon()} ${esc(t('gAddAndSend'))}</button>
      </form>` : ''}
      ${mode === 'phone' ? (hasContacts() ? `<p class="muted small-text">${esc(t('addPhoneHint'))}</p>
        <button class="primary block" data-act="pickContacts">📇 ${esc(t('addPickContacts'))}</button>`
        : `<p class="muted small-text">${esc(t('addPhoneUnsupported'))}</p><button class="secondary" data-act="addMode" data-m="hand">✍️ ${esc(t('addByHand'))}</button>`) : ''}
    </section>`;
  }
  // the order's "add someone": the group order's people who aren't in it yet, then everyone else known, by hand, or from the phone
  function orderAddPanel(c) {
    const mode = S.oaMode || 'known';
    // everyone already in this order is left out: the group order's people are in it by default, unless they said they won't eat
    const inOrder = people(c);
    const isIn = k => inOrder[k] && !((c.members || {})[k] && c.members[k].status === 'out');
    const all = people(null);
    const groupRows = Object.keys(all).filter(k => !isIn(k)).map(k => ({ key: k, name: all[k].name, phone: all[k].phone ? C.normPhone(all[k].phone) : '', guest: !!all[k].guest, from: '' }))
      .sort((x, y) => x.name.localeCompare(y.name));
    if (mode === 'known' && isSiteAdmin() && !(S.adm && S.adm.data) && !S.knownLoading) setTimeout(ensureKnown, 0);
    const others = mode === 'known' ? knownPeople(S.group).map(p => Object.assign({}, p, { guest: !p.account })) : [];
    const list = groupRows.concat(others);
    const tabs = [['known', '👥 ' + t('addFromKnown')], ['hand', '✍️ ' + t('addByHand')], ['phone', '📇 ' + t('addFromPhone')]];
    const row = p => `<li class="person" data-name="${esc(C.normName(p.name))}" data-phone="${esc(localPhone(p.phone || ''))}">
        ${av(p.name, p.key, p.guest ? ' ghosted' : '')}
        <span class="p-main"><strong>${esc(p.name)}</strong>${p.phone ? `<small class="muted tnum" dir="ltr">${esc(localPhone(p.phone))}</small>` : ''}${p.from ? `<small class="muted">${esc(t('addFromGroup', { g: p.from }))}</small>` : ''}</span>
        <span class="p-side"><button class="primary small" data-act="orderAdd" data-key="${esc(p.key)}" data-name="${esc(p.name)}" data-phone="${esc(p.phone || '')}" data-in="${p.from ? '' : 1}">＋ ${esc(t('addBtn'))}</button></span>
      </li>`;
    return `<section class="panel add-people add-person">
      <p class="label">➕ ${esc(t('addPersonTitle'))}</p>
      <div class="seg small add-tabs">${tabs.map(([k, l]) => `<button class="${mode === k ? 'on' : ''}" data-act="oaMode" data-m="${k}">${esc(l)}</button>`).join('')}</div>
      ${mode === 'known' ? `${list.length > 6 ? `<input class="search" id="add-q" data-input="addQ" value="" placeholder="${esc(t('addSearchPh'))}" aria-label="${esc(t('addSearchPh'))}">` : ''}
        ${S.knownLoading ? `<p class="muted small-text">${esc(t('loading'))}</p>` : ''}
        ${list.length ? `<ul class="people known-list">${groupRows.length ? `<li class="kl-head">${esc(t('oaFromGroup', { g: S.group.name }))}</li>` : ''}${groupRows.map(row).join('')}
          ${others.length ? `<li class="kl-head">${esc(t('oaOthers'))}</li>${others.slice(0, 80).map(row).join('')}` : ''}</ul>
          <p class="muted small-text" id="add-none" hidden>${esc(t('addNoMatch'))}</p>`
        : `<p class="muted small-text">${esc(S.knownLoading ? '' : t('oaAllIn'))}</p>`}` : ''}
      ${mode === 'hand' ? `<form class="form" data-submit="cartPerson" novalidate>
        <p class="muted small-text">${esc(t('addPersonHint'))}</p>
        <div class="grid2">
          <label class="field"><span>${esc(t('personName'))}</span><input id="cp-name" name="name" autocomplete="off" value="${esc(S.addPick ? S.addPick.name : '')}"></label>
          <label class="field"><span>${esc(t('personPhoneOpt'))}</span><input id="cp-phone" name="phone" data-change="regWarm" type="tel" dir="ltr" autocomplete="off" value="${esc(S.addPick ? S.addPick.phone : '')}"></label>
        </div>
        <button class="primary block" type="submit">${plusIcon()} ${esc(t('addPersonBtn'))}</button>
        <button class="ghost small block" type="button" data-act="cartPersonOrder">${esc(t('addPersonOrderBtn'))}</button>
      </form>` : ''}
      ${mode === 'phone' ? (hasContacts() ? `<p class="muted small-text">${esc(t('oaPhoneHint'))}</p>
        <button class="primary block" data-act="pickContacts" data-to="order">📇 ${esc(t('addPickContacts'))}</button>`
        : `<p class="muted small-text">${esc(t('addPhoneUnsupported'))}</p><button class="secondary" data-act="oaMode" data-m="hand">✍️ ${esc(t('addByHand'))}</button>`) : ''}
    </section>`;
  }
  // put someone into this order (and into the group order's list for next time); returns their key
  function addToOrder(c, name, phone, key) {
    const ppl = people(c);
    const all = Object.assign({}, people(null), ppl);
    const byPhone = phone ? Object.keys(all).filter(k => all[k].phone && C.waPhone(all[k].phone) === C.waPhone(phone)).sort((x, y) => (all[x].guest ? 1 : 0) - (all[y].guest ? 1 : 0))[0] : null;
    const ex = (key && all[key] ? key : null) || byPhone || Object.keys(ppl).find(k => C.normName(ppl[k].name) === C.normName(name));
    const k = ex || 'g_' + rid(8);
    const m = (c.members || {})[k];
    if (!m || m.status === 'out') patch(c, { ['members.' + k]: Object.assign({ items: [] }, m || {}, { name: (all[k] || {}).name || name, phone: phone ? localPhone(phone) : (all[k] || {}).phone || '', status: 'in', added: true, guest: ex ? !!(all[k] || {}).guest : true, at: Date.now() }) });
    if (!ex) S.store.patchGroup(S.gid, { ['roster.' + k]: { name, phone: phone ? localPhone(phone) : '', guest: true, joinedAt: Date.now() } }).catch(() => { });   // remembered for next time
    return k;
  }
  // the site admin's list of accounts, loaded once when he opens the people list
  async function ensureKnown() {
    if (!isSiteAdmin() || (S.adm && S.adm.data) || S.knownLoading) return;
    S.knownLoading = true; render(true);
    try { S.adm = Object.assign({ tab: 'overview' }, S.adm, { data: await S.store.adminOverview() }); } catch (e) { console.warn(e); }
    S.knownLoading = false; render(true);
  }
  // add one person to this group order as "invited": they become a member when they open the link and sign in with the same number
  async function addPersonQuiet(name, phone, key, account) {
    return guardOk(S.store.patchGroup(S.gid, { ['roster.g_' + rid(8)]: { name, phone: phone ? localPhone(phone) : '', guest: true, joinedAt: Date.now() } }));
  }

  /* ---------- daily schedule: the group's order opens and closes by itself ---------- */
  const DAYS = [0, 1, 2, 3, 4, 5, 6];   // 0 = Sunday, like Date.getDay()
  const dayName = d => t('day' + d);
  function scheduleText(s) {
    const days = (s.days || []).slice().sort((a, b) => ((a + 1) % 7) - ((b + 1) % 7));   // week starts Saturday
    const rid0 = s.restaurant === 'group' ? S.group && S.group.restaurantId : s.restaurant;
    const r = rid0 && rid0 !== 'last' ? (S.restaurants.find(x => x.id === rid0) || {}).name : t('schLastRest');
    return t('schSummary', { days: days.length === 7 ? t('schEveryDay') : days.map(dayName).join(comma()), from: hm12(s.from), to: hm12(s.to), r: r || '?' });
  }
  function hm12(hm) {
    const [h, m] = String(hm || '0:0').split(':').map(Number);
    const d = new Date(); d.setHours(h || 0, m || 0, 0, 0);
    return fmtTime(d.getTime());
  }
  function scheduleView(g) {
    const gr = g.restaurantId && S.restaurants.find(x => x.id === g.restaurantId);
    const s = Object.assign({ on: false, days: [0, 1, 2, 3, 4], from: (gr && gr.orderFrom) || '09:00', to: (gr && gr.orderTo) || '10:30', restaurant: g.restaurantId ? 'group' : 'last' }, g.schedule || {});
    const open = S.schOpen;
    const rests = S.restaurants.slice().sort((a, b) => a.name.localeCompare(b.name));
    return `<section class="panel schedule${s.on ? ' on' : ''}">
      <div class="bc-head"><p class="label">⏰ ${esc(t('schTitle'))}</p>
        <label class="switch"><input type="checkbox" data-change="schOn"${s.on ? ' checked' : ''}><span>${esc(s.on ? t('schOnLbl') : t('schOffLbl'))}</span></label></div>
      <p class="muted small-text">${esc(s.on ? scheduleText(s) : t('schHint'))}</p>
      ${s.on && s.lastRun === todayKey() ? `<p class="small-text pc-ok">✓ ${esc(t('schRanToday'))}</p>` : ''}
      ${open || !g.schedule ? `<form class="form sch-form" data-submit="schSave" novalidate>
        <div class="sch-days" role="group" aria-label="${esc(t('schDays'))}">${[6, 0, 1, 2, 3, 4, 5].map(d => `<label class="day-chip"><input type="checkbox" name="d${d}"${(s.days || []).includes(d) ? ' checked' : ''}><span>${esc(dayName(d))}</span></label>`).join('')}</div>
        <div class="grid2">
          <label class="field"><span>${esc(t('schFrom'))}</span><input type="time" name="from" value="${esc(s.from)}" required></label>
          <label class="field"><span>${esc(t('schTo'))}</span><input type="time" name="to" value="${esc(s.to)}" required></label>
        </div>
        <label class="field"><span>${esc(t('schRest'))}</span><select name="restaurant">
          ${g.restaurantId ? `<option value="group"${s.restaurant === 'group' ? ' selected' : ''}>${esc(t('schGroupRest', { r: (S.restaurants.find(x => x.id === g.restaurantId) || {}).name || '' }))}</option>` : ''}
          <option value="last"${s.restaurant === 'last' ? ' selected' : ''}>${esc(t('schLastRest'))}</option>
          ${rests.map(r => `<option value="${esc(r.id)}"${s.restaurant === r.id ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}
        </select></label>
        <p class="muted small-text">${esc(t('schNote'))}</p>
        <p class="err" id="sch-err" hidden></p>
        <div class="btn-row"><button class="primary" type="submit">${esc(t('schSaveBtn'))}</button>${g.schedule ? `<button class="ghost" type="button" data-act="schToggle">${esc(t('cancel'))}</button>` : ''}</div>
      </form>` : `<button class="ghost small" data-act="schToggle">✎ ${esc(t('schEdit'))}</button>`}
    </section>`;
  }
  // the group order's restaurant: every order of this group order opens from it (by hand or by the daily schedule)
  function groupRestView(g) {
    const rests = S.restaurants.slice().sort((a, b) => a.name.localeCompare(b.name));
    return `<section class="panel group-rest">
      <p class="label">🍽 ${esc(t('grRestTitle'))}</p>
      <select data-change="groupRest" aria-label="${esc(t('grRestTitle'))}">
        <option value="">${esc(t('grRestNone'))}</option>
        ${rests.map(r => `<option value="${esc(r.id)}"${g.restaurantId === r.id ? ' selected' : ''}>${esc(r.name)}</option>`).join('')}
      </select>
      <p class="muted small-text">${esc(g.restaurantId ? t('grRestHint') : t('grRestNoneHint'))}</p>
    </section>`;
  }
  function todayKey() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  // the admin's host settings that a scheduled order is opened with (the database opens it, so it needs them saved)
  function scheduleBase() {
    const b = newCartBase(0, '');
    for (const k of ['createdAt', 'closesAt', 'title', 'candidates', 'candidateInfo', 'votes', 'members', 'payments', 'charges']) delete b[k];
    return b;
  }
  // demo mode has no server: the app opens the scheduled order itself while it is running
  function runScheduleLocal() {
    if (!isLocal() || !S.group || !S.gid) return;
    const s = S.group.schedule; if (!s || !s.on) return;
    const now = new Date(), tk = todayKey();
    if (s.lastRun === tk || !(s.days || []).includes(now.getDay())) return;
    const mins = hm => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
    const cur = now.getHours() * 60 + now.getMinutes();
    if (cur < mins(s.from) || cur >= mins(s.to)) return;
    const done = () => S.store.patchGroup(S.gid, { 'schedule.lastRun': tk });
    if (S.carts.some(c => !c.solo && c.createdAt >= startOfDay(Date.now()))) return done();
    let rid0 = s.restaurant === 'group' ? S.group.restaurantId : s.restaurant !== 'last' ? s.restaurant : null;
    if (!rid0) { const last = S.carts.filter(c => !c.solo && c.restaurantId).sort((a, b) => b.createdAt - a.createdAt)[0]; rid0 = last && last.restaurantId; }
    const r = S.restaurants.find(x => x.id === rid0); if (!r) return;
    const close = new Date(); const [h, m] = s.to.split(':').map(Number); close.setHours(h, m, 0, 0);
    done();
    S.store.createCart(S.gid, Object.assign({}, s.base || scheduleBase(), payerDefaults(), { title: '', createdAt: Date.now(), closesAt: close.getTime(), candidates: [], candidateInfo: {}, votes: {}, members: {}, payments: {}, charges: [], scheduled: true }, snapshotOf(r), { stage: 'ordering' }));
  }

  /* ---------- places: delivery point + distance ---------- */
  const dPoint = () => (S.group && S.group.delivery && isFinite(S.group.delivery.lat)) ? S.group.delivery : null;
  const defKm = () => C.num(CFG.defaultDeliveryKm) || 3;
  const reachOf = r => C.reach(r, dPoint(), defKm());
  const kmTxt = km => t('kmAway', { km: km < 10 ? C.round2(km).toFixed(1) : Math.round(km) });
  function distChip(r) {
    const x = reachOf(r);
    if (x.state === 'unverified') return `<span class="chip chip-out">${esc(t('placeUnverified'))}</span>`;
    if (x.km == null) return `<span class="chip chip-open">✓ ${esc(t('placeVerified'))}</span>`;
    return `<span class="chip ${x.state === 'far' ? 'chip-warn' : 'chip-open'} tnum">📍 ${esc(kmTxt(x.km))}</span>`;
  }
  function placeResults(kind) {
    const pl = S.pl;
    if (!pl || pl.for !== kind) return '';
    if (pl.busy) return `<p class="muted small-text">${esc(t('placeSearching'))}</p>`;
    if (!pl.results) return '';
    if (!pl.results.length) return `<p class="empty">${esc(t('placeNone'))}</p>`;
    const pt = dPoint();
    const cur = S.draft && S.draft.id;
    return `<ul class="place-results">${pl.results.map((p, i) => {
      const km = kind === 'rest' ? C.distanceKm(pt, p) : null;
      const lim = kind === 'rest' ? (C.num(S.draft && S.draft.deliveryKm) || defKm()) : 0;
      const have = kind === 'rest' && S.restaurants.find(r => r.place && r.place.id === p.id && r.id !== cur);
      const closed = /CLOSED/.test(p.status || '');
      return `<li><button class="place-row" data-act="${kind === 'rest' ? 'placePick' : 'dpPick'}" data-i="${i}">
        <span class="pr-main"><strong>${esc(p.name)}</strong><small class="muted">${esc(p.address)}</small></span>
        <span class="pr-side">${km != null ? `<span class="chip ${km > lim ? 'chip-warn' : 'chip-open'} tnum">${esc(kmTxt(km))}</span>` : ''}${have ? `<span class="chip chip-out">${esc(t('placeAlready'))}</span>` : ''}${closed ? `<span class="chip chip-warn">${esc(t('placeClosed'))}</span>` : ''}</span>
      </button></li>`;
    }).join('')}</ul>`;
  }
  function searchForm(kind, ph) {
    const pl = S.pl && S.pl.for === kind ? S.pl : null;
    return `<form class="place-search" data-submit="placeSearch" data-for="${kind}" novalidate>
      <input type="search" name="q" id="pl-q-${kind}" placeholder="${esc(ph)}" value="${esc(pl ? pl.q || '' : '')}" enterkeyhint="search">
      <button class="secondary small" type="submit" ${pl && pl.busy ? 'disabled' : ''}>${esc(t('placeSearchBtn'))}</button>
    </form>`;
  }
  function deliveryPanel() {
    const pt = dPoint();
    const editing = !pt || S.dpEdit;
    return `<section class="panel dp">
      <div class="section-head"><p class="label">${esc(t('dpTitle'))}</p>${pt && !S.dpEdit ? `<button class="ghost small" data-act="dpEdit">${esc(t('dpChange'))}</button>` : ''}</div>
      ${pt && !S.dpEdit ? `<p class="dp-now"><strong>${esc(pt.label || t('dpLabelPh'))}</strong>${pt.address ? `<small class="muted">${esc(pt.address)}</small>` : ''}</p>`
        : `<p class="muted small-text">${esc(pt ? t('dpHint') : t('dpNone') + ' ' + t('dpHint'))}</p>`}
      ${editing ? `<label class="field"><span>${esc(t('dpLabel'))}</span><input id="dp-label" value="${esc(S.dpLabel != null ? S.dpLabel : (pt && pt.label) || '')}" placeholder="${esc(t('dpLabelPh'))}"></label>
        <button class="primary block" data-act="dpHere">${esc(t('dpHere'))}</button>
        ${PL.available() ? `<p class="label small-text">${esc(t('dpSearch'))}</p>${searchForm('dp', t('dpSearchPh'))}${placeResults('dp')}` : ''}` : ''}
    </section>`;
  }
  function placePanel(d) {
    const p = d.place;
    const x = reachOf(d);
    const on = PL.available();
    return `<section class="panel place">
      <p class="label">${esc(t('placeTitle'))}</p>
      ${p && !S.placeEdit ? `<div class="place-card">
          <span class="pr-main"><strong>${esc(p.name)}</strong><small class="muted">${esc(p.address || '')}</small>
            <span class="place-meta"><span class="chip chip-open">✓ ${esc(t('placeVerified'))}</span>${x.km != null ? `<span class="chip ${x.state === 'far' ? 'chip-warn' : 'chip-open'} tnum">📍 ${esc(kmTxt(x.km))}</span>` : ''}
            ${p.mapsUrl ? `<a class="ghost small" href="${esc(p.mapsUrl)}" target="_blank" rel="noopener">${esc(t('placeOpenMap'))} ↗</a>` : ''}</span></span>
          ${on ? `<button class="ghost small" data-act="placeEdit">${esc(t('placeChange'))}</button>` : ''}
        </div>
        ${x.state === 'far' ? `<p class="warn-text small-text">${esc(t('placeFarWarn', { km: C.round2(x.km).toFixed(1), max: x.limit }))}</p>` : ''}`
      : on ? `<p class="muted small-text">${esc(d.id && !p ? t('placeUnverifiedHint') : t('placeHint'))}</p>
          ${searchForm('rest', t('placeSearchPh'))}
          ${dPoint() ? `<button class="ghost small" data-act="placeNearby">📍 ${esc(t('placeNearbyBtn'))}</button>` : `<p class="muted small-text">${esc(t('dpSetFirst'))}</p>`}
          ${placeResults('rest')}`
      : `<p class="muted small-text">${esc(t('mapsOff'))}</p>`}
      <div class="grid2">
        <label class="field"><span>${esc(t('deliveryKm'))}</span><input id="r-km" class="tnum" inputmode="decimal" data-draft="deliveryKm" value="${esc(d.deliveryKm || '')}" placeholder="${esc(defKm())}"></label>
      </div>
    </section>`;
  }
  async function runPlaces(kind, q, nearby) {
    S.pl = { for: kind, q: q || '', busy: true, results: null, nearby: !!nearby };
    render(true);
    try {
      const pt = dPoint();
      const res = nearby ? await PL.nearby(pt, Math.max(defKm(), C.num(S.draft && S.draft.deliveryKm)), S.lang) : await PL.search(q, pt, S.lang);
      if (pt && kind === 'rest') res.sort((a, b) => C.distanceKm(pt, a) - C.distanceKm(pt, b));
      if (S.pl && S.pl.for === kind) { S.pl.results = res; S.pl.busy = false; }
    } catch (e) {
      console.warn(e);
      S.pl = null;
      toast(t('mapsErr'), 'warn');
    }
    render(true);
  }
  if (PL) PL.onAuthFail = () => { S.pl = null; toast(t('mapsErr'), 'warn'); render(true); };

  /* ---------- restaurants ---------- */
  /* restaurants already on Tarweeqa: copy one into this group (its menu and prices; what you change stays yours) */
  async function loadCatalog() {
    if (!S.store.catalogList || (S.cat && (S.cat.busy || Date.now() - (S.cat.at || 0) < 60000))) return;
    S.cat = Object.assign({}, S.cat, { busy: true });
    try { S.cat = { list: (await S.store.catalogList()) || [], at: Date.now() }; } catch (e) { console.warn(e); S.cat = { list: [], at: Date.now() }; }
    scheduleRender();
  }
  function catalogPanel(mine) {
    if (!S.store.catalogList) return '';
    loadCatalog();
    const have = new Set(mine.map(r => C.nameKey ? C.nameKey(r.name) : r.name.replace(/\s+/g, '')));
    const list = ((S.cat && S.cat.list) || []).filter(x => !have.has(x.key));
    if (!list.length) return '';
    return `<details class="panel cat-pick set-det" data-set="catpick"${mine.length ? '' : ' open'}>
      <summary>🍽️ ${esc(t('catPickTitle', { n: list.length }))}</summary>
      <p class="muted small-text">${esc(t('catPickHint'))}</p>
      <ul class="cat-list">${list.map(x => `<li><span><strong>${esc(x.name)}</strong><small class="muted">${esc(t('itemsCount', { n: x.items }))}</small></span>
        <button class="secondary small" data-act="addFromCatalog" data-key="${esc(x.key)}">${plusIcon()} ${esc(t('catPickAdd'))}</button></li>`).join('')}</ul>
    </details>`;
  }

  function viewRestaurants() {
    const q = S.restQuery.trim().toLowerCase();
    const list = S.restaurants.slice().sort((a, b) => (b.lastOrderedAt || 0) - (a.lastOrderedAt || 0) || a.name.localeCompare(b.name));
    return `<div class="section-head"><h1>${esc(t('navRestaurants'))}</h1><button class="primary small" data-act="newRestaurant">${plusIcon()} ${esc(t('addRestaurant'))}</button></div>
      <p class="muted small-text">${esc(t('restLibHint'))}</p>
      ${deliveryPanel()}
      ${list.length > 5 ? `<input type="search" id="rest-search2" data-input="restSearch" placeholder="${esc(t('searchRest'))}" value="${esc(S.restQuery)}">` : ''}
      ${catalogPanel(list)}
      ${list.length ? `<ul class="rest-list">${list.map(r => `<li class="pick-wrap" data-name="${esc(r.name.toLowerCase())}"${q && !r.name.toLowerCase().includes(q) ? ' hidden' : ''}><button class="row-link" data-act="editRestaurant" data-id="${esc(r.id)}">
        ${restLogo(r, r.name)}<span class="rl-main"><strong>${esc(r.name)} ${starBadge(r.name)}</strong><small class="muted">${esc(t('itemsCount', { n: (r.items || []).length }))} · ${esc(t('lastOrdered'))}: ${esc(fmtAgo(r.lastOrderedAt))}</small></span><span class="rl-side">${distChip(r)}<span class="chev" aria-hidden="true">›</span></span></button></li>`).join('')}</ul>`
        : `<p class="empty">${esc(t('noRestaurants'))}</p>`}`;
  }

  // one menu item in the editor: a tidy row, the open edit form, or a tick box while choosing several
  function catSelect(cats, cur, attrs) {
    return `<select class="ei-cat" ${attrs}>${cats.filter(x => x.name).map(x => `<option value="${esc(x.name)}"${x.name === (cur || '') ? ' selected' : ''}>${esc(catEmoji(x.name) + ' ' + x.name)}</option>`).join('')}<option value=""${!(cur || '') ? ' selected' : ''}>${esc(t('otherCat'))}</option><option value="__new">＋ ${esc(t('newCat'))}</option></select>`;
  }
  function edItem(it, cats, d) {
    if (S.editItem === it.id && !S.pickMode) return `<li class="ed-open${it.fresh ? ' fresh' : ''}" data-item="${esc(it.id)}">
      <label class="field"><span>${esc(t('itemName'))}</span><textarea class="ei-name" id="ei-n-${esc(it.id)}" data-change="itemName" data-id="${esc(it.id)}" rows="${Math.max(1, Math.ceil(it.name.length / 30))}">${esc(it.name)}</textarea></label>
      <div class="ei-photo">
        ${it.photo ? `<img class="ei-pic" src="${esc(it.photo)}" alt="">` : `<span class="ei-pic empty" aria-hidden="true">🍽️</span>`}
        <div class="btn-row">
          <label class="ghost small file-btn"><input type="file" accept="image/*" class="sr-only" data-change="itemPhoto" data-id="${esc(it.id)}">${esc(it.photo ? t('photoChange') : t('itemPhotoAdd'))}</label>
          ${it.photo ? `<button class="ghost small" data-act="itemPhotoDel" data-id="${esc(it.id)}">${esc(t('photoRemove'))}</button>` : ''}
        </div>
      </div>
      <label class="field"><span>${esc(t('itemDesc'))}</span><textarea class="ei-desc" data-change="itemDesc" data-id="${esc(it.id)}" rows="${Math.max(2, Math.ceil((it.desc || '').length / 40))}" placeholder="${esc(t('itemDescPh'))}">${esc(it.desc || '')}</textarea></label>
      <div class="grid2">
        <label class="field"><span>${esc(t('price'))}</span><input class="ei-price tnum" id="ei-p-${esc(it.id)}" data-change="itemPrice" data-id="${esc(it.id)}" inputmode="decimal" value="${esc(it.price)}">${d.sources && d.sources.length > 1 ? `<small>${esc(t('srcPriceHint', { s: srcName(curSrc(d)) }))}</small>` : ''}</label>
        <label class="field"><span>${esc(t('category'))}</span>${catSelect(cats, it.category, `data-change="itemCat" data-id="${esc(it.id)}"`)}</label>
      </div>
      <div class="ei-og"><span class="label">${esc(t('ogForItem'))}</span>
        ${(d.optGroups || []).length ? `<div class="og-flags">${d.optGroups.map(g => `<label class="chk-line"><input type="checkbox" data-change="itemOg" data-id="${esc(it.id)}" value="${esc(g.id)}"${(it.og || []).includes(g.id) ? ' checked' : ''}> ${esc(g.name || t('ogUnnamed'))}</label>`).join('')}</div>`
          : `<small class="muted">${esc(t('ogNoneYet'))}</small>`}
        <button class="ghost small" data-act="ogGoPanel">＋ ${esc(t('ogAdd'))}</button>
      </div>
      <div class="btn-row">
        <button class="primary small" data-act="editItemDone">✓ ${esc(t('done'))}</button>
        <button class="secondary small" data-act="dupItem" data-id="${esc(it.id)}">⧉ ${esc(t('dupItem'))}</button>
        <button class="danger-ghost small" data-act="draftDelItem" data-id="${esc(it.id)}">${esc(t('delete'))}</button>
      </div>
    </li>`;
    const on = S.pickMode && S.picked.has(it.id);
    return `<li class="ed-row${it.fresh ? ' fresh' : ''}${on ? ' picked' : ''}" data-item="${esc(it.id)}"><button class="ed-sum" data-act="${S.pickMode ? 'pickItem' : 'editItem'}" data-id="${esc(it.id)}"${S.pickMode ? ` aria-pressed="${on}"` : ''}>
      ${S.pickMode ? `<span class="ed-tick" aria-hidden="true">${on ? '✓' : ''}</span>` : ''}
      ${it.photo ? `<img class="ed-pic" src="${esc(it.photo)}" alt="" loading="lazy">` : ''}<span class="ed-name">${esc(it.name)}${it.desc ? `<small class="ed-desc">${esc(it.desc)}</small>` : ''}${ogTags(it, d)}${it.oldPrice && it.oldPrice !== it.price ? `<small class="was tnum">${esc(t('wasPrice', { p: C.fmtMoney(it.oldPrice) }))}</small>` : moveTag(d.name, it.name, C.num(it.price), true)}</span>
      <span class="ed-price tnum">${C.num(it.price) > 0 ? esc(C.fmtMoney(it.price)) : `<small class="muted">${esc(t('srcNotOnMenu', { s: srcName(curSrc(d)) }))}</small>`}</span>${S.pickMode ? '' : '<span class="ed-pen" aria-hidden="true">✎</span>'}
    </button></li>`;
  }
  // swap one item's row in place, without drawing the whole page again (fast with long menus)
  // Save shows only when something changed since the restaurant was opened or last saved
  const draftSig = () => S.draft ? JSON.stringify(finalDraft(S.draft)) : '';
  /* The restaurant page edits one source's menu at a time (S.draft._src): draft.items show that source's prices
     and draft.fees its usual charges. These turn the page back into what is saved. */
  function draftOpen(d) {
    d.items = d.items || [];
    const def = C.defaultSourceOf(d);
    d.sources = C.sourcesOf(d).map(x => Object.assign({ fees: {} }, clone(x)));
    d.defaultSource = def;
    d._src = S.edSrcKeep && d.sources.some(x => x.id === S.edSrcKeep) ? S.edSrcKeep : def;
    S.edSrcKeep = null;
    d.items = C.viewItems(d.items, d._src, def);
    d.fees = clone((d.sources.find(x => x.id === d._src) || {}).fees || {});
    return d;
  }
  function draftStash(d) {
    const s0 = d.sources.find(x => x.id === d._src);
    if (s0) s0.fees = clone(d.fees || {});
    return C.storeItems(d.items, d._src, C.sourceOrder(d));
  }
  function finalDraft(d0) {
    if (!d0.sources) return d0;
    const d = clone(d0);
    d.items = draftStash(d).filter(i => Object.keys(i.prices || {}).length);   // an item with no price anywhere is off every menu
    const def = C.defaultSourceOf(d);
    const ds = d.sources.find(x => x.id === def) || {};
    d.defaultSource = def;
    d.fees = clone(ds.fees || {});
    d.orderVia = ds.kind === 'talabat' ? 'talabat' : 'phone';
    d.sources = d.sources.map(x => { const o = { id: x.id, kind: x.kind || 'other', fees: x.fees || {} }; if (x.name) o.name = x.name; if (x.phone) o.phone = x.phone; if (x.url) o.url = x.url; if (x.feesAt) o.feesAt = x.feesAt; return o; });
    d.phones = restPhones(d); d.phone = d.phones[0] || '';
    if (!d.phones.length) delete d.phones;
    delete d._src;
    return d;
  }
  function draftSwitchSrc(id) {
    const d = S.draft; if (!d || !d.sources.some(x => x.id === id) || id === d._src) return;
    syncDraft();
    d.items = C.viewItems(draftStash(d), id, C.defaultSourceOf(d));
    d._src = id;
    d.fees = clone((d.sources.find(x => x.id === id) || {}).fees || {});
    S.editItem = null;
  }
  function draftDirty() {
    if (!S.draft || S.draftBase == null) return false;
    syncDraft();
    return draftSig() !== S.draftBase;
  }
  // a Save button right in the section being edited (no need to go to the bottom); shown only when something changed
  // always there (it never disappears while typing): active when something changed, «✓ saved» when not
  function secSaveLook() {
    const dirty = !S.pickMode && draftDirty();
    if (S.saving) return { text: t('savingNow'), off: true, ok: false };
    if (S.savedFlash || !dirty) return { text: '✓ ' + t(S.savedFlash ? 'savedDone' : 'allSaved'), off: true, ok: !!S.savedFlash };
    return { text: '💾 ' + t('save'), off: false, ok: false };
  }
  function secSave() {
    const L = secSaveLook();
    return `<div class="sec-save-row"><button class="primary small sec-save${L.ok ? ' ok' : ''}${L.off && !L.ok ? ' idle' : ''}" data-act="saveRestaurant"${L.off ? ' disabled' : ''}>${esc(L.text)}</button></div>`;
  }
  function saveBarState() {
    document.querySelectorAll('.sec-save-row').forEach(row => {
      const b = row.querySelector('button'), L = secSaveLook();
      b.disabled = L.off; b.classList.toggle('ok', L.ok); b.classList.toggle('idle', L.off && !L.ok); b.textContent = L.text;
    });
    const bar = document.querySelector('.save-bar'); if (!bar) return;
    const btn = bar.querySelector('[data-act="saveRestaurant"]');
    bar.classList.remove('bye');
    if (S.savedFlash || S.saving) {
      bar.classList.remove('away');
      btn.classList.toggle('ok', !!S.savedFlash); btn.disabled = true;
      btn.textContent = S.savedFlash ? '✓ ' + t('savedDone') : t('savingNow');
      return;
    }
    btn.classList.remove('ok'); btn.disabled = false; btn.textContent = t('save');
    const hide = !!S.pickMode || !draftDirty();
    if (!hide && bar.classList.contains('away')) { bar.classList.remove('in'); void bar.offsetWidth; bar.classList.add('in'); }
    bar.classList.toggle('away', hide);
  }
  // search the restaurant's own items (to check before adding a new one)
  const sKey = v => C.latinDigits(String(v || '').toLowerCase()).replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ًٌٍَُِّْـ]/g, '').replace(/سا?ندو?ي?تش/g, 'سندوتش').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const sHit = (name, q) => { const k = sKey(name); return sKey(q).split(' ').filter(Boolean).every(w => k.includes(w)); };
  function applyEdSearch() {
    const q = (S.edQuery || '').trim();
    let n = 0;
    document.querySelectorAll('.edit-items li[data-item]').forEach(li => {
      const it = S.draft && S.draft.items.find(i => i.id === li.dataset.item);
      const show = !q || !it || sHit(it.name, q) || S.editItem === it.id;
      li.hidden = !show; if (show) n++;
    });
    document.querySelectorAll('.menu-group').forEach(g => { if (g.closest('.ed-menu')) g.hidden = !g.querySelector('li[data-item]:not([hidden])'); });
    const tabs = document.querySelector('.ed-menu .cat-tabs'); if (tabs) tabs.hidden = !!q;
    const res = $('#ed-res');
    if (res) {
      res.hidden = !q;
      if (q) res.innerHTML = n ? `<span class="muted">${esc(t('edFoundN', { n }))}</span>`
        : `<span>${esc(t('edNoMatch', { q }))}</span> <button class="secondary small" data-act="edAddFromSearch">${plusIcon()} ${esc(t('edAddIt'))}</button>`;
    }
  }
  // while typing a new item's name: say if something like it is already on the menu
  function aiDupeHint(v) {
    const el = $('#ai-dupe'); if (!el || !S.draft) return;
    const q = sKey(v);
    const hits = q.length >= 3 ? S.draft.items.filter(i => sHit(i.name, v)).slice(0, 3) : [];
    el.hidden = !hits.length;
    el.textContent = hits.length ? t('aiDupe', { list: hits.map(i => C.fixSpelling(i.name) + ' (' + C.fmtMoney(i.price) + ')').join(' · ') }) : '';
  }
  function redrawItem(id) {
    const li = document.querySelector(`.edit-items li[data-item="${CSS.escape(id)}"]`);
    const it = S.draft && S.draft.items.find(i => i.id === id);
    if (!li || !it) return false;
    const tmp = document.createElement('ul'); tmp.innerHTML = edItem(it, groupByCategory(S.draft.items), S.draft);
    const nu = tmp.firstElementChild; li.replaceWith(nu);
    applyEdSearch(); saveBarState();
    if (S.editItem === id) setTimeout(() => nu.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 30);
    return true;
  }
  function pickBar() {
    if (!S.pickMode || !S.draft) return '';
    const n = S.picked.size, cats = groupByCategory(S.draft.items);
    return `<div class="pick-bar" role="region" aria-label="${esc(t('pickSome'))}">
      <span class="tnum pb-n">${esc(t('pickedN', { n }))}</span>
      ${catSelect(cats, '__none', `id="pick-cat" data-change="pickCat" aria-label="${esc(t('moveTo'))}"`).replace('<select', `<select${n ? '' : ' disabled'}`).replace('>', `><option value="__none" selected disabled>${esc(t('moveTo'))}</option>`)}
      <button class="primary small" data-act="pickMove"${n ? '' : ' disabled'}>${esc(t('moveBtn'))}</button>
      ${(S.draft.optGroups || []).length ? `<select id="pick-og" data-change="pickOg"${n ? '' : ' disabled'} aria-label="${esc(t('ogLinkTo'))}"><option value="" selected disabled>${esc(t('ogLinkTo'))}</option>${S.draft.optGroups.map(g => `<option value="${esc(g.id)}">${esc(g.name || t('ogUnnamed'))}</option>`).join('')}</select>` : ''}
      <button class="ghost small" data-act="pickDelete"${n ? '' : ' disabled'}>${esc(S.confirmKey === 'pickDel' ? t('confirmAgain') : '🗑')}</button>
      <button class="ghost small" data-act="pickDone">${esc(t('cancel'))}</button>
    </div>`;
  }
  function draftOg(id) { return ((S.draft && S.draft.optGroups) || []).find(g => g.id === id); }
  function ogTags(it, d) {
    const gs = C.groupsFor(it, d.optGroups);
    return gs.length ? `<small class="og-tags">${gs.map(g => esc(g.name)).join(' · ')}</small>` : '';
  }
  /* ---------- «بلدي أو شامي» on every sandwich of a restaurant (not every restaurant offers it) ----------
     One switch: a required choice group «نوع العيش» (بلدي / شامي) linked to every sandwich; sandwiches added later
     (by hand or by an import) get it too when the restaurant is saved. Its name and choices (an extra price for
     شامي, a third bread…) are edited like any other choice group; switching it off removes it from every item. */
  const isSandwich = it => /(س[ا]?ندو?ي?[تط]ش|sandwich)/i.test(((it && it.name) || '') + ' ' + ((it && it.category) || ''));
  const breadGroup = d => ((d && d.optGroups) || []).find(g => g.auto === 'bread');
  function linkBread(d) {
    const g = breadGroup(d); if (!g) return 0;
    let n = 0;
    for (const it of d.items || []) if (isSandwich(it)) { n++; if (!(it.og || []).includes(g.id)) it.og = (it.og || []).concat(g.id); }
    return n;
  }
  function optGroupsPanel(d) {
    const gs = d.optGroups || [];
    const used = id => d.items.filter(i => (i.og || []).includes(id)).length;
    const bg = breadGroup(d), nSand = (d.items || []).filter(isSandwich).length;
    return `<section class="panel form og-panel" id="og-panel">
      <label class="switch-row bread-row"><input type="checkbox" data-change="breadAll"${bg ? ' checked' : ''}>
        <span><strong>🥖 ${esc(t('breadAll'))}</strong><small class="muted">${esc(bg ? t('breadOn', { n: used(bg.id) }) : nSand ? t('breadOff', { n: nSand }) : t('breadNone'))}</small></span></label>
      <p class="label">${esc(t('ogTitle'))}</p>
      <p class="muted small-text">${esc(t('ogHint'))}</p>
      ${gs.map(g => `<details class="og-ed"${S.ogOpen === g.id ? ' open' : ''}>
        <summary><span class="og-sum"><b>${esc(g.name || t('ogUnnamed'))}</b><small class="muted">${esc(g.choices.filter(c => c.name).map(c => c.name + (C.num(c.price) ? ' +' + C.fmtMoney(c.price) : '')).join(' · '))}</small></span>
          <small class="tag">${esc(t('ogUsedN', { n: used(g.id) }))}</small></summary>
        <label class="field"><span>${esc(t('ogName'))}</span><input data-og="${esc(g.id)}" data-f="name" value="${esc(g.name)}"></label>
        <div class="og-flags">
          <label class="chk-line"><input type="checkbox" data-change="ogFlag" data-g="${esc(g.id)}" data-f="required"${g.required ? ' checked' : ''}> ${esc(t('ogRequired'))}</label>
          <label class="chk-line"><input type="checkbox" data-change="ogFlag" data-g="${esc(g.id)}" data-f="multi"${g.multi ? ' checked' : ''}> ${esc(t('ogMulti'))}</label>
          ${g.multi ? `<label class="chk-line">${esc(t('ogMax'))} <input class="tnum og-max" inputmode="numeric" data-og="${esc(g.id)}" data-f="max" value="${g.max ? esc(g.max) : ''}" placeholder="—"></label>` : ''}
        </div>
        <ul class="og-choices">${g.choices.map(ch => `<li>
          <input data-og="${esc(g.id)}" data-c="${esc(ch.id)}" data-f="name" value="${esc(ch.name)}" placeholder="${esc(t('ogChoice'))}" aria-label="${esc(t('ogChoice'))}">
          <input class="tnum og-price" inputmode="decimal" data-og="${esc(g.id)}" data-c="${esc(ch.id)}" data-f="price" value="${C.num(ch.price) ? esc(ch.price) : ''}" placeholder="+0" aria-label="${esc(t('ogExtra'))}">
          <button class="ghost small" data-act="ogDelChoice" data-g="${esc(g.id)}" data-c="${esc(ch.id)}" aria-label="${esc(t('delete'))}">×</button></li>`).join('')}</ul>
        <div class="btn-row tight">
          <button class="secondary small" data-act="ogAddChoice" data-g="${esc(g.id)}">${plusIcon()} ${esc(t('ogAddChoice'))}</button>
          <button class="danger-ghost small" data-act="ogDel" data-g="${esc(g.id)}">${esc(S.confirmKey === 'ogDel' + g.id ? t('confirmAgain') : t('ogDelete'))}</button>
        </div>
      </details>`).join('')}
      <form class="og-new" data-submit="ogNew" novalidate>
        <div class="grid2">
          <label class="field"><span>${esc(t('ogName'))}</span><input id="og-new-name" name="name" placeholder="${esc(t('ogNamePh'))}"></label>
          <label class="field"><span>${esc(t('ogChoices'))}</span><input id="og-new-choices" name="choices" placeholder="${esc(t('ogChoicesPh'))}"></label>
        </div>
        <small class="muted">${esc(t('ogChoicesHint'))}</small>
        <button class="secondary" type="submit">${plusIcon()} ${esc(t('ogAdd'))}</button>
      </form>
    </section>`;
  }
  /* ---------- order sources on the restaurant page ---------- */
  const curSrc = d => (d.sources || []).find(x => x.id === d._src) || (d.sources || [])[0] || { id: 'talabat', kind: 'talabat' };
  function srcCount(d, id) {
    return (d.items || []).filter(i => id === d._src ? C.num(i.price) > 0 : C.num((i.prices || {})[id]) > 0).length;
  }
  function srcTabs(d, menu) {
    const def = C.defaultSourceOf(d);
    return `<div class="src-tabs${menu ? ' src-tabs-menu' : ''}" role="tablist">${(d.sources || []).map(x => `<button role="tab" aria-selected="${x.id === d._src}" class="src-tab${x.id === d._src ? ' on' : ''}" data-act="edSrc" data-id="${esc(x.id)}">
        ${x.id === def ? '<span class="src-star" aria-hidden="true">⭐</span>' : ''}<span>${esc(menu ? t('srcMenuOf', { s: srcName(x) }) : srcName(x))}</span><small class="tnum">${esc(t('srcItemsIn', { n: srcCount(d, x.id) }))}</small></button>`).join('')}
      ${menu ? '' : `<button class="src-tab add" data-act="srcAddOpen">${plusIcon()} ${esc(t('srcAdd'))}</button>`}</div>`;
  }
  function srcDetails(d) {
    const x = curSrc(d), def = C.defaultSourceOf(d);
    const own = x.kind === 'other';
    return `${S.srcAdding ? `<div class="src-new pay-row"><input id="src-new" placeholder="${esc(t('srcNewName'))}" autocomplete="off"><button class="secondary small" data-act="srcAdd">${esc(t('srcAddBtn'))}</button></div>` : ''}
      ${own ? `<div class="grid3">
        <label class="field"><span>${esc(t('srcNameLbl'))}</span><input data-srcf="name" value="${esc(x.name || '')}"></label>
        <label class="field"><span>${esc(t('srcPhone'))}</span><input data-srcf="phone" type="tel" dir="ltr" value="${esc(x.phone || '')}"></label>
        <label class="field"><span>${esc(t('srcUrl'))}</span><input data-srcf="url" dir="ltr" value="${esc(x.url || '')}" placeholder="https://…"></label>
      </div>` : ''}
      <div class="btn-row tight">
        ${x.id === def ? `<span class="chip ok">${esc(t('srcIsDefault'))}</span>` : `<button class="secondary small" data-act="srcDefault">${esc(t('srcMakeDefault'))}</button>`}
        ${(d.sources || []).length > 1 ? `<button class="danger-ghost small" data-act="srcDel">${esc(S.confirmKey === 'srcDel' + x.id ? t('confirmAgain') : t('srcDelete'))}</button>` : ''}
      </div>
      ${S.confirmKey === 'srcDel' + x.id ? `<p class="muted small-text">${esc(t('srcDeleteHint'))}</p>` : ''}`;
  }
  // the order of the sections: the order people see them in when they order. Moving a section moves its items as one block.
  function catSortPanel(cats) {
    const named = cats.filter(g => g.name), other = cats.find(g => !g.name);
    return `<section class="panel cat-sort" aria-label="${esc(t('catSort'))}">
      <p class="label">↕️ ${esc(t('catSort'))}</p>
      <p class="muted small-text">${esc(t('catSortHint'))}</p>
      <ol class="cat-sort-list">${named.map((g, i) => `<li><span class="cs-n tnum">${i + 1}</span><span class="cs-name">${catEmoji(g.name)} ${esc(g.name)} <small class="muted">(${g.items.length})</small></span>
        <span class="cs-btns"><button class="ghost small" data-act="catMove" data-i="${i}" data-d="-1"${i === 0 ? ' disabled' : ''} aria-label="${esc(t('catUp'))}">▲</button><button class="ghost small" data-act="catMove" data-i="${i}" data-d="1"${i === named.length - 1 ? ' disabled' : ''} aria-label="${esc(t('catDown'))}">▼</button><button class="ghost small" data-act="catMove" data-i="${i}" data-d="top"${i === 0 ? ' disabled' : ''} aria-label="${esc(t('catTop'))}">⤒</button></span></li>`).join('')}</ol>
      ${other ? `<p class="muted small-text">${esc(t('catSortOther', { c: t('otherCat') }))}</p>` : ''}
      <button class="primary small" data-act="catSortToggle">${esc(t('catSortDone'))}</button>
    </section>`;
  }
  function viewRestaurantEdit() {
    const d = S.draft;
    if (!d) return viewRestaurants();
    const cats = groupByCategory(d.items);
    const f = d.fees || {};
    return `${back(S.route.from || 'restaurants')}
      <h1>${esc(d.id ? d.name || t('navRestaurants') : t('newRestaurant'))}</h1>
      <section class="panel form">
        <div class="logo-edit">
          ${restLogo(d, d.name, 'lg')}
          <div class="logo-btns">
            <label class="secondary small file-btn"><input type="file" accept="image/*" data-change="logo">${esc(d.logo ? t('logoChange') : t('logoAdd'))}</label>
            ${d.logo ? `<button class="ghost small" data-act="logoRemove">${esc(t('logoRemove'))}</button>` : ''}
            <small class="muted">${esc(t('logoHint'))}</small>
          </div>
        </div>
        <label class="field"><span>${esc(t('restName'))}</span><input id="r-name" data-draft="name" value="${esc(d.name)}"></label>
        ${(() => { const ph = restPhones(d, true); if (!ph.length) ph.push(''); return `<div class="field r-phones"><span>${esc(t('restPhones'))}</span>
          ${ph.map((v, i) => `<div class="phone-row"><input${i ? '' : ' id="r-phone"'} data-rphone="${i}" type="tel" inputmode="tel" dir="ltr" value="${esc(v)}" placeholder="${esc(i ? t('restPhoneMore') : '01xxxxxxxxx')}" aria-label="${esc(t('restPhoneN', { n: i + 1 }))}">
            ${ph.length > 1 ? `<button type="button" class="icon-btn" data-act="rPhoneDel" data-i="${i}" aria-label="${esc(t('restPhoneDel'))}" title="${esc(t('restPhoneDel'))}">✕</button>` : ''}</div>`).join('')}
          <button type="button" class="ghost small" data-act="rPhoneAdd">＋ ${esc(t('restPhoneAdd'))}</button>
          <small class="muted">${esc(t('restPhonesHint'))}</small></div>`; })()}
        ${linkField('r-talabat', 'talabatUrl', t('talabatLink'), d.talabatUrl, 'https://www.talabat.com/egypt/…')}
        ${linkField('r-web', 'webUrl', t('restLink'), d.webUrl, 'https://…', t('restLinkHint'))}
        ${linkField('r-menu', 'menuUrl', t('menuLink'), d.menuUrl, 'https://…', t('menuLinkHint'))}
        ${secSave()}
      </section>
      ${placePanel(d)}
      <section class="panel form src-panel">
        <p class="label">${esc(t('srcTitle'))}</p>
        <p class="muted small-text">${esc(t('srcHint'))}</p>
        ${srcTabs(d)}
        ${srcDetails(d)}
        <p class="label">${esc(t('srcFeesOf', { s: srcName(curSrc(d)) }))}</p>
        <p class="muted small-text">${esc(t('typicalChargesHint'))}</p>
        <div class="grid4 grid5">
          <label class="field"><span>${esc(t('delivery'))}</span><input id="rf-del" class="tnum" inputmode="decimal" data-fee="delivery" value="${f.delivery ? esc(f.delivery) : ''}" placeholder="0"></label>
          <label class="field"><span>${esc(t('serviceAmt'))}</span><input id="rf-svc" class="tnum" inputmode="decimal" data-fee="service" value="${f.service ? esc(f.service) : ''}" placeholder="0">${!f.service && f.servicePct ? `<small>${esc(t('wasPct', { p: f.servicePct }))}</small>` : ''}</label>
          <label class="field"><span>${esc(t('taxAmt'))}</span><input id="rf-tax" class="tnum" inputmode="decimal" data-fee="tax" value="${f.tax ? esc(f.tax) : ''}" placeholder="0">${!f.tax && f.taxPct ? `<small>${esc(t('wasPct', { p: f.taxPct }))}</small>` : ''}</label>
          <label class="field"><span>${esc(t('etaMinLbl'))}</span><input id="rf-eta" class="tnum" inputmode="numeric" data-draft="etaMin" value="${esc((S.draft && S.draft.etaMin) || '')}" placeholder="45"></label>
          <label class="field"><span>${esc(t('tipUsual'))}</span><input id="rf-tip" class="tnum" inputmode="decimal" data-fee="tip" value="${f.tip ? esc(f.tip) : ''}" placeholder="0"></label>
          ${isSiteAdmin() ? `<label class="field"><span>${esc(t('tqRestFee'))}</span><input id="rf-tq" class="tnum" inputmode="decimal" data-fee="tqFee" value="${f.tqFee ? esc(f.tqFee) : ''}" placeholder="0"></label>` : ''}
        </div>
        <small class="muted">${esc(t('feesAmtHint'))}</small>
        ${secSave()}
      </section>

      <section class="panel form hours-panel">
        <p class="label">⏰ ${esc(t('rhTitle'))}</p>
        <p class="muted small-text">${esc(t('rhHint'))}</p>
        <div class="grid2">
          <label class="field"><span>${esc(t('rhFrom'))}</span><input id="rf-from" type="time" data-draft="orderFrom" value="${esc(d.orderFrom || '')}"></label>
          <label class="field"><span>${esc(t('rhTo'))}</span><input id="rf-to" type="time" data-draft="orderTo" value="${esc(d.orderTo || '')}"></label>
        </div>
        ${secSave()}
      </section>

      ${!d.items.length ? `<section class="panel setup">
        <p class="label">${esc(t('setupTitle'))}</p>
        <ol class="steps-mini"><li>${esc(t('setupStep1'))}</li><li>${esc(t('setupStep2'))}</li><li>${esc(t('setupStep3'))}</li><li>${esc(t('setupStep4'))}</li></ol>
      </section>` : ''}
      ${importPanel(d)}
      ${S.vx ? vxPanel() : ''}
      ${d.items.length ? `<section class="panel shots">
        <p class="label">📄 ${esc(t('updateTitle'))}</p>
        <p class="muted small-text">${esc(t('updateHint'))}</p>
        <label class="secondary block file-btn${S.ocr && S.ocr.busy ? ' busy' : ''}" id="shots-btn">
          <input type="file" id="shots" accept="image/*" multiple data-change="shots">
          ${esc(S.ocr && S.ocr.busy ? t('shotsBusy') : t('rcptPick'))}
        </label>
        <p class="ocr-status small-text${S.ocr && S.ocr.error ? ' err' : ''}" id="ocr-status"${S.ocr && S.ocr.msg ? '' : ' hidden'}>${esc(S.ocr ? S.ocr.msg : '')}</p>
        ${savedReceipts(d.name)}
      </section>` : ''}
      ${priceCompare(d)}

      ${S.restaurants.filter(r => r.id !== d.id && (r.items || []).length).length ? `<section class="panel copy-items">
        <p class="label">${esc(t('copyItemsTitle'))}</p>
        <p class="muted small-text">${esc(t('copyItemsHint'))}</p>
        <div class="pay-row"><select id="copy-from" data-change="copyFrom">${S.restaurants.filter(r => r.id !== d.id && (r.items || []).length).map(r => `<option value="${esc(r.id)}"${S.copyFrom === r.id ? ' selected' : ''}>${esc(r.name)} (${(r.items || []).length})</option>`).join('')}</select>
        <button class="secondary small" data-act="copyItems">${esc(t('copyItemsBtn'))}</button></div>
      </section>` : ''}


      ${optGroupsPanel(d)}
      <section class="ed-menu">
        ${d.sources && d.sources.length > 1 ? srcTabs(d, true) : ''}
        ${d.items.length && !d.items.some(i => C.num(i.price) > 0) ? `<p class="banner soft">${esc(t('srcMenuEmpty', { s: srcName(curSrc(d)) }))}</p>` : ''}
        <div class="section-head"><h2>${esc(d.sources && d.sources.length > 1 ? t('srcMenuOf', { s: srcName(curSrc(d)) }) : t('menu'))} <small class="muted">${esc(t('itemsCount', { n: d.items.filter(i => C.num(i.price) > 0).length }))}</small></h2>
          ${d.items.length && S.history[d.name] ? movesSummary(d) : ''}
          ${d.items.length ? `<button class="ghost small" data-act="clearMenu">${esc(S.confirmKey === 'clearMenu' ? t('confirmAgain') : t('clearMenu'))}</button>` : ''}</div>
        ${d.items.length ? `<div class="sort-bar"><div class="btn-row tight"><button class="secondary small" data-act="autoSortMenu">🗂 ${esc(S.confirmKey === 'autoSort' ? t('confirmAgain') : t('autoSort'))}</button><button class="${S.pickMode ? 'primary' : 'secondary'} small" data-act="pickStart">☑️ ${esc(t('pickSome'))}</button>${cats.filter(g => g.name).length > 1 ? `<button class="${S.catSort ? 'primary' : 'secondary'} small" data-act="catSortToggle">↕️ ${esc(t('catSort'))}</button>` : ''}</div><small class="muted">${esc(t('autoSortHint'))}</small></div>` : ''}
        ${S.catSort ? catSortPanel(cats) : ''}
        ${d.items.length ? `<input type="search" id="ed-search" class="search" data-input="edSearch" placeholder="${esc(t('edSearchPh'))}" value="${esc(S.edQuery || '')}" autocomplete="off">
        <p class="ed-res small-text" id="ed-res" hidden></p>` : ''}
        ${catTabs(cats, 'ec')}
        ${pickBar()}
        ${d.items.length ? cats.map((g, gi) => `<div class="menu-group" id="ec-${gi}">
            ${g.name || g.other ? catHead(g, g.name ? `<button class="ghost small cat-rename" data-act="renameCat" data-cat="${esc(g.name)}">✎</button>` : '') : ''}
            <ul class="edit-items">${g.items.map(it => edItem(it, cats, d)).join('')}</ul></div>`).join('') : `<p class="empty">${esc(t('menuEmpty'))}</p>`}
        <form class="panel form add-item" data-submit="draftAddItem" novalidate>
          <div class="grid3">
            <label class="field"><span>${esc(t('itemName'))}</span><input id="ai-name" name="name" data-input="aiName" autocomplete="off"></label>
            <label class="field"><span>${esc(t('price'))}</span><input id="ai-price" name="price" inputmode="decimal" class="tnum"></label>
            <label class="field"><span>${esc(t('categoryOpt'))}</span><input id="ai-cat" name="category" list="cat-list" value="${esc(S._lastCat || '')}"></label>
          </div>
          <small class="warn-text" id="ai-dupe" hidden></small>
          <datalist id="cat-list">${cats.filter(g => g.name).map(g => `<option value="${esc(g.name)}"></option>`).join('')}</datalist>
          <button class="secondary" type="submit">${plusIcon()} ${esc(t('addItem'))}</button>
        </form>
      </section>

      ${d.id ? `<div class="rest-del"><button class="danger-ghost block" data-act="deleteRestaurant">${esc(S.confirmKey === 'delRest' ? t('confirmAgain') : t('deleteRest'))}</button></div>` : ''}
      <div class="sticky-actions save-bar${S.savedFlash || S.saving || (!S.pickMode && S.draftBase != null && draftSig() !== S.draftBase) ? '' : ' away'}">
        <button class="primary block${S.savedFlash ? ' ok' : ''}" data-act="saveRestaurant"${S.savedFlash || S.saving ? ' disabled' : ''}>${esc(S.savedFlash ? '✓ ' + t('savedDone') : S.saving ? t('savingNow') : t('save'))}</button>
      </div>`;
  }

  /* ---------- profile ---------- */
  function viewProfile() {
    const p = S.profile;
    const cloud = !isLocal();
    const th = S.theme || 'auto';
    const seg = (act, key, cur, opts) => `<div class="seg small" role="group">${opts.map(([v, l]) => `<button class="${cur === v ? 'on' : ''}" aria-pressed="${cur === v}" data-act="${act}" data-${key}="${v}">${esc(l)}</button>`).join('')}</div>`;
    const ph = cloud ? localPhone(p.phone) : p.phone;
    return `<h1 class="sr-only">${esc(t('profile'))}</h1>
      <section class="me-card">
        <div class="me-photo">
          ${meAvatar('me-pic')}
          <label class="me-cam" title="${esc(t('photoChange'))}">
            <input type="file" accept="image/*" class="sr-only" data-change="myPhoto" aria-label="${esc(p.photo ? t('photoChange') : t('photoAdd'))}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3v11H4z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
          </label>
        </div>
        <div class="me-info">
          <p class="me-name">${esc(p.name)}</p>
          ${ph ? `<p class="me-phone tnum" dir="ltr">${esc(ph)}</p>` : ''}
          ${S.group ? `<p class="me-group">${esc(S.group.name)}</p>` : ''}
          <div class="me-photo-acts">
            <label class="ghost small file-btn"><input type="file" accept="image/*" class="sr-only" data-change="myPhoto">${esc(p.photo ? t('photoChange') : t('photoAdd'))}</label>
            ${p.photo ? `<button class="ghost small" data-act="removePhoto">${esc(t('photoRemove'))}</button>` : ''}
          </div>
        </div>
      </section>
      ${cloud ? viewHistory() : ''}
      <h2 class="set-title">${esc(t('settings'))}</h2>
      <section class="panel set-list">
        <div class="set-row"><span class="set-lbl">${esc(t('theme'))}<small class="muted">${esc(th === 'auto' ? t('themeAutoHint') : '')}</small></span>${seg('setTheme', 'theme', th, [['auto', t('themeAuto')], ['light', t('themeLight')], ['dark', t('themeDark')]])}</div>
        <div class="set-row"><span class="set-lbl">${esc(t('language'))}</span>${seg('setLang', 'lang', S.lang, [['ar', 'العربية'], ['en', 'English']])}</div>
      </section>
      <details class="panel set-det" data-set="details"${openSet('details')}>
        <summary>${esc(t('myDetailsPay'))}</summary>
        <form class="form" data-submit="profile" novalidate>
          <label class="field"><span>${esc(t('yourName'))}</span><input id="p-name" name="name" value="${esc(p.name)}"></label>
          <label class="field"><span>${esc(t('yourPhone'))}</span><input id="p-phone" name="phone" type="tel" dir="ltr" value="${esc(ph)}"${cloud ? ` readonly aria-describedby="p-phone-note"` : ''}>${cloud ? `<small id="p-phone-note">${esc(t('phoneIsAccount'))}</small>` : ''}</label>
          <div class="set-col">
            <label class="field"><span>${esc(t('instapayAny'))}</span><input id="p-insta" name="instapay" dir="ltr" value="${esc(instaValue(p))}" placeholder="name@instapay / https://ipn.eg/…"></label>
<label class="field"><span>${esc(t('emailLbl'))}</span><input id="p-email" name="email" type="email" dir="ltr" autocomplete="email" inputmode="email" value="${esc(p.email || '')}" placeholder="name@example.com" aria-describedby="p-email-note"><small id="p-email-note">${esc(t('emailHint'))}</small></label>
          </div>
          <p class="form-error" id="p-err" hidden></p>
          <button class="primary block" type="submit">${esc(t('save'))}</button>
        </form>
      </details>
      <details class="panel set-det" data-set="host"${openSet('host')}>
        <summary>${esc(t('hostOptsProfile'))}</summary>
        <div class="form">
          <p class="muted small-text">${esc(t('hostOptsProfileHint'))}</p>
          <label class="check"><input type="checkbox" id="ph-exempt" data-change="profHostExempt" ${p.hostExempt ? 'checked' : ''}><span>${esc(t('hostExemptLbl'))}</span></label>
          ${''/* the host fee per item is gone: the only extra is the Tarweeqa commission */}
        </div>
      </details>
      ${isLocal() ? `<button class="danger-ghost" data-act="resetDemo">${esc(S.confirmKey === 'reset' ? t('confirmAgain') : t('resetDemo'))}</button>` : `
      <details class="panel set-det" data-set="pin"${openSet('pin')}>
        <summary>${esc(t('pinChangeTitle'))}</summary>
        <form class="form" data-submit="changePin" novalidate>
          <div class="set-col">
            <label class="field"><span>${esc(t('pinOld'))}</span>${pinInput('c-old', 'old', 'current-password')}</label>
            <label class="field"><span>${esc(t('pinNew'))}</span>${pinInput('c-pin', 'pin', 'new-password')}</label>
          </div>
          <p class="form-error" id="c-err" hidden></p>
          <button class="secondary" type="submit">${esc(t('pinChangeBtn'))}</button>
        </form>
      </details>
      ${isSiteAdmin() ? `<button class="secondary block" data-act="nav" data-to="admin">${icoShield()} ${esc(t('adminTitle'))}</button>` : ''}
      <button class="logout-btn block" data-act="logout"><svg viewBox="0 0 24 24" class="ico" aria-hidden="true"><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg> ${esc(t('logout'))}</button>
      <p class="muted small-text center-txt">${esc(t('logoutHint'))}</p>`}`;
  }
  /* a person's picture (from their account) or the first letter of their name */
  function loadPhotos(force) {
    const gid = S.gid; if (!gid || !S.store.groupPhotos) return;
    const cur = S.photos || {};
    if (!force && cur.gid === gid && (cur.busy || Date.now() - (cur.at || 0) < 5 * 60000)) return;
    S.photos = { gid, map: cur.gid === gid ? cur.map : {}, busy: true, at: cur.at };
    S.store.groupPhotos(gid).then(m => { if (S.gid === gid) { S.photos = { gid, map: m || {}, at: Date.now() }; scheduleRender(); } })
      .catch(e => { console.warn(e); S.photos = { gid, map: {}, at: Date.now() }; });
  }
  function photoOf(key) {
    if (key && key === me() && S.profile && S.profile.photo) return S.profile.photo;
    loadPhotos();
    return key && S.photos && S.photos.gid === S.gid ? (S.photos.map || {})[key] || '' : '';
  }
  const av = (name, key, extra) => { const ph = photoOf(key); return `<span class="avatar sm${extra || ''}${ph ? ' has-pic' : ''}">${ph ? `<img src="${esc(ph)}" alt="" loading="lazy">` : esc(initial(name || ''))}</span>`; };
  // my picture, or the first letter of my name
  function meAvatar(cls) {
    const p = S.profile || {};
    return `<span class="${cls}" aria-hidden="true">${p.photo ? `<img src="${esc(p.photo)}" alt="">` : esc(initial(p.name || ''))}</span>`;
  }

  /* ---------- admin page (site admin only) ---------- */
  // picked contacts → { name, phone }; a contact with more than one number: ask which one
  async function contactRows(picked) {
    const out = [];
    for (const c of picked || []) {
      const name = String((c.name || [])[0] || '').trim();
      const tels = Array.from(new Set((c.tel || []).map(x => C.normPhone(x)).filter(Boolean)));
      if (!tels.length) continue;
      const phone = tels.length === 1 ? tels[0] : await askTel(name, tels);
      if (phone) out.push({ name, phone });
    }
    return out;
  }
  function askTel(name, tels) {
    return new Promise(resolve => {
      const box = document.createElement('div');
      box.className = 'rmodal tel-pick'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
      box.innerHTML = `<div class="rmodal-box"><div class="rmodal-head"><b>📞 ${esc(t('telPickTitle', { name: name || '' }))}</b></div>
        <p class="muted small-text">${esc(t('telPickHint'))}</p>
        <div class="tel-list">${tels.map(p => `<button class="secondary block tnum" dir="ltr" data-tel="${esc(p)}">${esc(localPhone(p))}${C.isEgMobile(p) ? '' : ' ☎'}</button>`).join('')}</div>
        <button class="ghost block" data-tel="">${esc(t('telPickSkip'))}</button></div>`;
      box.addEventListener('click', e => {
        const b = e.target.closest('[data-tel]');
        if (!b && e.target !== box) return;
        e.stopPropagation(); e.preventDefault();
        box.remove(); resolve(b ? b.dataset.tel : '');
      }, true);
      document.body.appendChild(box);
    });
  }
  // several contacts at once: existing accounts join the order, new ones get an account and a code each
  async function admAddMany(rows, gid) {
    let added = 0, had = 0; const codes = [];
    for (const r of rows) {
      try {
        const x = await S.store.adminAddPerson(r.name || localPhone(r.phone), r.phone, gid || null);
        if (x.existing) had++; else { added++; if (x.code) codes.push(x); }
      } catch (e) { console.warn(e); }
    }
    S.adm.codes = codes.length ? codes : null;
    toast(t('admAddedMany', { a: added, b: had })); window.scrollTo(0, 0);
    loadAdmin();
  }
  async function loadAdmin() {
    if (!isSiteAdmin()) return;
    S.adm = Object.assign({ tab: 'overview' }, S.adm, { loading: !(S.adm && S.adm.data), error: false });
    render(true);
    try { S.adm.data = await S.store.adminOverview(); S.adm.loading = false; }
    catch (e) { console.warn(e); S.adm.loading = false; S.adm.error = true; }
    if (S.route.name === 'admin') render(true);
  }
  // money owed per person across all orders that have bills
  function adminDebts(D) {
    const by = {};
    for (const d of D.dues || []) {
      if (d.self) continue;
      const P = d.payment, paid = P && P.status === 'confirmed' ? C.num(P.amount) : 0;
      const due = Math.max(0, C.round2(C.num(d.net) - paid));
      const k = d.key;
      const pp = (D.people || []).find(p => p.uid === k);
      const x = by[k] || (by[k] = { key: k, name: (pp && pp.name) || d.name, phone: d.phone || (pp && localPhone(pp.phone)) || '', owe: 0, pending: 0, orders: [] });
      if (P && P.status === 'reported') x.pending = C.round2(x.pending + C.num(P.amount));
      x.owe = C.round2(x.owe + due);
      x.orders.push({ rest: d.restaurant || '', at: C.num(d.createdAt), host: d.ownerId, net: C.num(d.net), due, paid, reported: P && P.status === 'reported', gid: d.gid, cid: d.cid });
    }
    // only the newest bill per person and host is owed; it already includes the older unpaid ones
    for (const x of Object.values(by)) {
      const newest = {};
      for (const o of x.orders) if (!newest[o.host] || o.at > newest[o.host]) newest[o.host] = o.at;
      for (const o of x.orders) if (o.at < newest[o.host] && o.due > 0.009) { o.carried = o.due; o.due = 0; }
      x.owe = C.round2(x.orders.reduce((a, o) => a + o.due, 0));
    }
    return Object.values(by).sort((a, b) => b.owe - a.owe || b.pending - a.pending || String(a.name).localeCompare(String(b.name)));
  }
  function viewAdmin() {
    const A = S.adm || { tab: 'overview', loading: true };
    const tab = A.tab || 'overview';
    const D = A.data;
    const tabs = [['overview', t('admOverview')], ['people', t('admPeople')], ['rest', t('navRestaurants')], ['prices', t('admPrices')], ['groups', t('admGroups')], ['money', t('admMoney')], ['ratings', t('rtAdmTab')], ['tqwallet', t('admTqWallet')]];
    let body = '';
    if (!D) body = A.error ? `<p class="empty">${esc(t('errLoadShort'))}</p><button class="secondary" data-act="admReload">${esc(t('retry'))}</button>` : `<div class="loading" aria-busy="true"></div>`;
    else body = ({ overview: admOverview, people: admPeople, rest: admRest, prices: admPrices, groups: admGroups, money: admMoney, ratings: admRatings, tqwallet: admTqWallet }[tab] || admOverview)(D);
    return `<div class="section-head"><h1>${icoShield()} ${esc(t('adminTitle'))}</h1><button class="ghost small" data-act="admReload" aria-label="${esc(t('refresh'))}">↻ ${esc(t('refresh'))}</button></div>
        <nav class="tabs adm-tabs" role="tablist">${tabs.map(([k, l]) => `<button role="tab" aria-selected="${k === tab}" class="tab${k === tab ? ' on' : ''}" data-act="admTab" data-tab="${k}">${esc(l)}</button>`).join('')}</nav>
        <div class="tab-body adm-body">${body}</div>`;
  }
  /* ---------- price statistics (site admin) ----------
     Every dated price of every restaurant and source: how much each item went up, and the same item across restaurants. */
  async function loadPriceStats(force) {
    const A = S.adm; if (!A || (A.psBusy && !force)) return;
    A.psBusy = true;
    try { A.ps = (S.store.priceStats ? await S.store.priceStats() : []) || []; A.psErr = false; }
    catch (e) { console.warn(e); A.psErr = true; A.ps = null; }
    A.psBusy = false;
    if (S.route.name === 'admin') render(true);
  }
  function chName(id) {
    if (id === 'talabat') return t('srcTalabat');
    if (id === 'direct') return t('srcDirect');
    for (const r of S.restaurants) { const x = C.sourceById(r, id); if (x) return srcName(x); }
    return t('srcOther');
  }
  function admPrices() {
    const A = S.adm;
    if (A.psErr) return `<p class="empty">${esc(t('errLoadShort'))}</p><button class="secondary" data-act="psReload">${esc(t('retry'))}</button>`;
    if (!A.ps) { if (!A.psBusy) loadPriceStats(); return `<div class="loading" aria-busy="true"></div>`; }
    if (!A.ps.length) return `<p class="empty">${esc(t('psNone'))}</p>`;
    const view = A.psView || 'compare', ch = A.psCh || 'all', rk = A.psRest || '';
    const q = C.normName(A.psQ || '');
    // the same item spelled two ways (سندوتش / ساندويتش) is one item
    const ik = n => C.normName(C.fixSpelling(n || '')).replace(/\s+/g, '');
    const all = C.priceSeries(A.ps.map(r => Object.assign({}, r, { key: ik(r.item) || r.key, item: C.fixSpelling(r.item || '') })));
    const chans = Array.from(new Set(all.map(x => x.channel)));
    const rests = Array.from(new Map(all.map(x => [x.restKey, x.rest])).entries()).sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'ar'));
    const series = all.filter(x => (ch === 'all' || x.channel === ch) && (!q || C.normName(x.item).includes(q)));
    const cmp = C.priceCompareAll(series, ch).filter(e => !rk || e.offers.some(o => o.restKey === rk));
    const moved = series.filter(x => x.changes > 0 && (!rk || x.restKey === rk));
    const avg = moved.length ? C.round2(moved.reduce((a, x) => a + x.pct, 0) / moved.length) : 0;
    const lim = A.psLim || 40;
    const pct = v => `${v > 0 ? '▲' : v < 0 ? '▼' : ''} ${C.fmtMoney(Math.abs(v))}%`;
    const tiles = `<div class="summary adm-tiles">
        <div><span>${esc(t('psItemsTracked'))}</span><strong class="tnum">${new Set(series.map(x => x.key)).size}</strong></div>
        <div><span>${esc(t('psRestsTracked'))}</span><strong class="tnum">${new Set(series.map(x => x.restKey)).size}</strong></div>
        <div><span>${esc(t('psMultiRest'))}</span><strong class="tnum">${cmp.filter(e => e.rests > 1).length}</strong></div>
        <div><span>${esc(t('psAvgRise'))}</span><strong class="tnum">${esc(pct(avg))}</strong></div>
      </div>`;
    const bar = `<div class="ps-bar">
        <div class="seg small" role="group"><button class="${view === 'compare' ? 'on' : ''}" data-act="psView" data-v="compare">${esc(t('psCompare'))}</button><button class="${view === 'rises' ? 'on' : ''}" data-act="psView" data-v="rises">${esc(t('psRises'))}</button></div>
        <div class="grid3">
          <select data-change="psCh" aria-label="${esc(t('srcTitle'))}"><option value="all">${esc(t('psAllSrc'))}</option>${chans.map(c0 => `<option value="${esc(c0)}"${c0 === ch ? ' selected' : ''}>${esc(chName(c0))}</option>`).join('')}</select>
          <select data-change="psRest" aria-label="${esc(t('psRestFilter'))}"><option value="">${esc(t('psRestFilter'))}</option>${rests.map(([k, n]) => `<option value="${esc(k)}"${k === rk ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>
          <input type="search" data-change="psQ" placeholder="${esc(t('psSearch'))}" value="${esc(A.psQ || '')}">
        </div></div>`;
    let body = '';
    if (view === 'compare') {
      body = cmp.length ? `<ul class="ps-list">${cmp.slice(0, lim).map(e => `<li class="panel ps-item">
          <div class="section-head"><b>${esc(e.item)}</b>${e.rests > 1 ? `<small class="muted tnum">${esc(t('psSpread', { d: C.fmtMoney(e.spread), p: C.fmtMoney(e.spreadPct) }))}</small>` : `<small class="muted">${esc(t('psOnlyOne'))}</small>`}</div>
          <table class="ps-table tnum"><tbody>${e.offers.map((o, i) => `<tr class="${i === 0 && e.offers.length > 1 ? 'best' : ''}${o.restKey === rk ? ' mine' : ''}">
            <td>${esc(o.rest)} <small class="muted">${esc(chName(o.channel))}</small>${i === 0 && e.offers.length > 1 ? ` <span class="chip ok">${esc(t('psCheapest'))}</span>` : ''}</td>
            <td class="num"><b>${esc(C.fmtMoney(o.price))}</b></td>
            <td class="num ${o.pct > 0 ? 'up' : o.pct < 0 ? 'down' : 'muted'}">${o.pct ? esc(pct(o.pct)) : '—'}</td></tr>`).join('')}</tbody></table>
        </li>`).join('')}</ul>${cmp.length > lim ? `<button class="secondary block" data-act="psMore">${esc(t('psShowMore'))}</button>` : ''}` : `<p class="empty">${esc(t('psNoMatch'))}</p>`;
    } else {
      const list = moved.slice().sort((a, b) => b.lastAt - a.lastAt);
      body = list.length ? `<ul class="ps-list">${list.slice(0, lim).map(x => `<li class="panel ps-item">
          <div class="section-head"><span><b>${esc(x.item)}</b> <small class="muted">${esc(x.rest)} · ${esc(chName(x.channel))}</small></span><b class="tnum ${x.pct > 0 ? 'up' : 'down'}">${esc(pct(x.pct))}</b></div>
          <p class="ps-path tnum">${x.points.map(pt => `<span title="${esc(dayFmt(pt.at))}">${esc(C.fmtMoney(pt.price))}</span>`).join(S.lang === 'ar' ? ' ← ' : ' → ')}</p>
          <small class="muted">${x.since ? esc(t('psSince', { d: dayFmt(x.since) })) + ' · ' : ''}${esc(t('psChanges', { n: x.changes }))} · ${esc(t('psLastChange'))}: ${esc(dayFmt(x.lastAt))} (${esc((x.lastDiff > 0 ? '+' : '−') + C.fmtMoney(Math.abs(x.lastDiff)))})</small>
        </li>`).join('')}</ul>${list.length > lim ? `<button class="secondary block" data-act="psMore">${esc(t('psShowMore'))}</button>` : ''}` : `<p class="empty">${esc(t('psNoMatch'))}</p>`;
    }
    return `<p class="muted small-text">${esc(t('psHint'))}</p>${tiles}${bar}${body}`;
  }
  function admOverview(D) {
    const debts = adminDebts(D);
    const owe = C.round2(debts.reduce((s, x) => s + x.owe, 0));
    const noPin = D.people.filter(p => !p.hasPin);
    const locked = D.people.filter(p => p.locked);
    const orders = D.groups.reduce((s, g) => s + g.carts, 0);
    return `<div class="summary adm-tiles">
        <div><span>${esc(t('admPeople'))}</span><strong class="tnum">${D.people.length}</strong></div>
        <div><span>${esc(t('admGroups'))}</span><strong class="tnum">${D.groups.length}</strong></div>
        <div><span>${esc(t('admOrders'))}</span><strong class="tnum">${orders}</strong></div>
        <div><span>${esc(t('navRestaurants'))}</span><strong class="tnum">${S.restaurants.length}</strong></div>
        <div><span>${esc(t('admUnpaid'))}</span><strong class="tnum${owe > 0 ? ' warn-txt' : ''}">${esc(money(owe))}</strong></div>
        <div><span>${esc(t('admNoPin'))}</span><strong class="tnum">${noPin.length}</strong></div>
      </div>
      ${locked.length ? `<div class="banner warn">🔒 ${esc(t('admLockedNow', { names: locked.map(p => p.name).join(comma()) }))}<button class="secondary small" data-act="admTab" data-tab="people">${esc(t('admPeople'))}</button></div>` : ''}
      ${noPin.length ? `<div class="banner soft">${esc(t('admNoPinNote', { names: noPin.map(p => p.name).join(comma()) }))}</div>` : ''}
      <section class="stack">
        <div class="section-head"><h2>${esc(t('admTopDebts'))}</h2><button class="ghost small" data-act="admTab" data-tab="money">${esc(t('seeAll'))} ›</button></div>
        ${debts.filter(x => x.owe > 0).length ? `<ul class="people">${debts.filter(x => x.owe > 0).slice(0, 5).map(x => `<li class="person"><span class="avatar sm">${esc(initial(x.name))}</span><span class="p-main"><strong>${esc(x.name)}</strong><small class="muted">${esc(t('admOrdersN', { n: x.orders.filter(o => o.due > 0).length }))}</small></span><span class="p-side"><b class="tnum warn-txt">${esc(money(x.owe))}</b></span></li>`).join('')}</ul>` : `<p class="empty small">${esc(t('nobodyOwes'))}</p>`}
      </section>
      <section class="panel form">${tqFeeFields(S.profile.tqFeeMode, S.profile.tqFeeValue, 'profTq')}<small class="muted">${esc(t('tqFeeDefaultHint'))}</small></section>
      <section class="panel">
        <p class="label">${esc(t('admQuick'))}</p>
        <div class="btn-row">
          <button class="primary" data-act="admNewOrder">${plusIcon()} ${esc(t('newOrder'))}</button>
          <button class="secondary" data-act="admNewRest">${plusIcon()} ${esc(t('addRestaurant'))}</button>
        </div>
      </section>`;
  }
  function admPeople(D) {
    const q = (S.adm.q || '').trim().toLowerCase();
    const gname = id => ((D.groups.find(g => g.id === id) || {}).name) || '';
    const list = D.people.filter(p => !q || String(p.name).toLowerCase().includes(q) || String(p.phone).includes(q.replace(/^0/, '')));
    const code = S.adm.code;
    const codes = S.adm.codes || [];
    return `${codes.length ? `<section class="panel code-box">
        <p class="label">${esc(t('admCodesTitle', { n: codes.length }))}</p>
        <ul class="adm-codes">${codes.map(x => `<li><span><strong>${esc(x.name)}</strong> <span class="pin-code small tnum" dir="ltr">${esc(x.code)}</span></span>
          ${wa(waLink(localPhone(x.phone), t('msgPinCode', { name: x.name, code: x.code, link: baseUrl() })), t('sendWa'), 'small')}</li>`).join('')}</ul>
        <button class="ghost small" data-act="admCloseCodes">${esc(t('done'))}</button>
      </section>` : ''}${code ? `<section class="panel code-box">
        <p class="label">${esc(t('admCodeFor', { name: code.name }))}</p>
        <p class="pin-code tnum" dir="ltr">${esc(code.code)}</p>
        <p class="muted small-text">${esc(t('admCodeHint'))}</p>
        <div class="btn-row">
          ${wa(waLink(localPhone(code.phone), t('msgPinCode', { name: code.name, code: code.code, link: baseUrl() })), t('sendWa'), 'block')}
          <button class="secondary" data-act="copy" data-text="${esc(code.code)}">${esc(t('copy'))}</button>
          <button class="ghost" data-act="admCloseCode">${esc(t('done'))}</button>
        </div>
      </section>` : ''}
      <details class="panel adm-add" data-set="adm-add"${openSet('adm-add')}><summary>➕ ${esc(t('admAddPerson'))}</summary>
        <form class="form" data-submit="admAddPerson" novalidate>
          <div class="grid2">
            <label class="field"><span>${esc(t('personName'))}</span><input name="name" autocomplete="off"></label>
            <label class="field"><span>${esc(t('qkPhone'))}</span><input name="phone" type="tel" dir="ltr" placeholder="01xxxxxxxxx" autocomplete="off"></label>
          </div>
          <label class="field"><span>${esc(t('admAddTo'))}</span><select name="gid">
            <option value="">${esc(t('admAddNoGroup'))}</option>
            ${D.groups.filter(g => !g.deletedAt).map(g => `<option value="${esc(g.id)}"${g.id === S.gid ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}
          </select></label>
          <p class="muted small-text">${esc(t('admAddHint'))}</p>
          <button class="primary block" type="submit">${plusIcon()} ${esc(t('admAddBtn'))}</button>
          ${hasContacts() ? `<button class="secondary block" type="button" data-act="pickContacts" data-to="adm">📇 ${esc(t('addPickContacts'))}</button>` : `<p class="muted small-text">${esc(t('admNoContacts'))}</p>`}
        </form>
      </details>
      <input type="search" id="adm-q" data-input="admSearch" placeholder="${esc(t('admSearchPeople'))}" value="${esc(S.adm.q || '')}">
      <ul class="people adm-people">${list.map(p => {
        const ck = 'so_' + p.uid;
        return `<li class="person adm-person" data-name="${esc(String(p.name).toLowerCase())}" data-phone="${esc(p.phone)}">
          ${av(p.name, p.uid)}
          <span class="p-main"><strong>${esc(p.name)}${p.uid === me() ? ` <small class="muted">(${esc(t('you'))})</small>` : ''}</strong>
            <small class="muted tnum" dir="ltr">${esc(localPhone(p.phone))}</small>
            <small class="muted">${esc(p.lastSeen ? t('admLastSeen', { t: fmtAgo(p.lastSeen) }) : t('admNeverSeen'))} · ${esc(t('admDevices', { n: p.devices }))}${p.groups.length ? ' · ' + esc(p.groups.map(gname).join(comma())) : ''}</small></span>
          <span class="p-side">
            ${p.isAdmin ? `<span class="chip chip-ordered">${esc(t('roleSiteAdmin'))}</span>` : ''}
            ${!p.hasPin ? `<span class="chip chip-none">${esc(t('admNoPinChip'))}</span>` : ''}
            ${p.locked ? `<span class="chip chip-warn">🔒 ${esc(t('admLocked'))}</span>` : ''}
            ${p.resetPending ? `<span class="chip chip-picking">${esc(t('admCodeOut'))}</span>` : ''}
          </span>
          <details class="adm-actions" data-set="adm-${esc(p.uid)}"${openSet('adm-' + p.uid)}><summary>${esc(t('admManage'))}</summary>
            <div class="btn-row">
              <button class="secondary small" data-act="admResetPin" data-uid="${esc(p.uid)}">🔑 ${esc(t('admGiveCode'))}</button>
              ${p.uid !== me() ? `<button class="ghost small" data-act="admSignout" data-uid="${esc(p.uid)}">${esc(S.confirmKey === ck ? t('confirmAgain') : t('admSignoutAll'))}</button>` : ''}
            </div>
            <form class="inline-form" data-submit="admRename" data-uid="${esc(p.uid)}" novalidate>
              <input name="name" value="${esc(p.name)}" aria-label="${esc(t('personName'))}"><button class="ghost small" type="submit">${esc(t('rename'))}</button>
            </form>
            ${p.groups.filter(gid => (D.groups.find(g => g.id === gid) || {}).ownerId !== p.uid).map(gid => {
              const rk = 'rm_' + gid + '_' + p.uid;
              return `<button class="danger-ghost small" data-act="admRemoveMember" data-gid="${esc(gid)}" data-uid="${esc(p.uid)}">${esc(S.confirmKey === rk ? t('confirmAgain') : t('admRemoveFrom', { g: gname(gid) }))}</button>`;
            }).join('')}
          </details>
        </li>`;
      }).join('')}</ul>
      <p class="muted small-text">${esc(t('admPeopleHint'))}</p>`;
  }
  function admRest() {
    if (!S.group) return `<p class="empty">${esc(t('admPickGroup'))}</p>`;
    const list = S.restaurants.slice().sort((a, b) => (b.lastOrderedAt || 0) - (a.lastOrderedAt || 0) || a.name.localeCompare(b.name));
    return `<div class="section-head"><h2>${esc(t('navRestaurants'))} <small class="muted">· ${esc(S.group.name)}</small></h2><button class="primary small" data-act="admNewRest">${plusIcon()} ${esc(t('addRestaurant'))}</button></div>
      ${S.groups.length > 1 ? `<div class="seg small">${S.groups.map(g => `<button class="${g.id === S.gid ? 'on' : ''}" data-act="admGroup" data-id="${esc(g.id)}">${esc(g.name)}</button>`).join('')}</div>` : ''}
      ${list.length ? `<ul class="rest-list">${list.map(r => `<li><button class="row-link" data-act="editRestaurant" data-id="${esc(r.id)}">
        ${restLogo(r, r.name)}<span class="rl-main"><strong>${esc(r.name)} ${starBadge(r.name)}</strong><small class="muted">${esc(t('itemsCount', { n: (r.items || []).length }))} · ${esc(t('lastOrdered'))}: ${esc(fmtAgo(r.lastOrderedAt))}</small></span><span class="chev" aria-hidden="true">›</span></button></li>`).join('')}</ul>`
        : `<p class="empty">${esc(t('noRestaurants'))}</p>`}
      <p class="muted small-text">${esc(t('admRestHint'))}</p>`;
  }
  function admGroups(D) {
    const nm = (g, uid) => ((g.roster || {})[uid] || {}).name || ((D.people.find(p => p.uid === uid) || {}).name) || '?';
    const gone = D.groups.filter(g => g.deletedAt);
    return `${D.groups.filter(g => !g.deletedAt).map(g => {
      const link = groupLink(g.id);
      const dk = 'gDel_' + g.id;
      const members = (g.memberUids || []);
      return `<section class="panel">
        <div class="bc-head"><strong>${esc(g.name)}</strong><span class="btn-row tight">${g.id === S.gid ? `<span class="chip chip-open">${esc(t('admCurrent'))}</span>` : `<button class="ghost small" data-act="admGroup" data-id="${esc(g.id)}">${esc(t('admOpenGroup'))}</button>`}<button class="secondary small" data-act="admManageGroup" data-id="${esc(g.id)}">✎ ${esc(t('gManage'))}</button></span></div>
        <small class="muted">${esc(t('admGroupStats', { m: members.length, r: g.restaurants, o: g.carts }))}${g.lastOrder ? ' · ' + esc(t('lastOrdered')) + ': ' + esc(fmtAgo(g.lastOrder)) : ''}</small>
        <div class="share-row"><a class="link" dir="ltr" href="${esc(link)}">${esc(link)}</a>
          <a class="secondary small btn-link" href="${esc(link)}">↗ ${esc(t('openLink'))}</a>
          <button class="secondary small" data-act="copy" data-text="${esc(link)}">${esc(t('copyLink'))}</button>
          ${wa(waLink('', t('msgGroupInvite', { name: g.name, link })), t('shareWa'))}</div>
        <p class="muted small-text">${esc(members.filter(u => !(g.notOrdering || []).includes(u)).map(u => nm(g, u)).join(comma()))}</p>
        ${S.confirmKey === dk ? `<p class="small-text warn-text">⚠ ${esc(t('gDeleteSure', { g: g.name }))}</p>` : ''}
        <div class="btn-row"><button class="danger-ghost small" data-act="gDelete" data-id="${esc(g.id)}">🗑 ${esc(S.confirmKey === dk ? t('gDeleteConfirm') : t('gDeleteBtn'))}</button>${S.confirmKey === dk ? `<button class="ghost small" data-act="gDeleteCancel">${esc(t('cancel'))}</button>` : ''}</div>
      </section>`;
    }).join('')}
      ${gone.length ? `<details class="panel"><summary>${esc(t('gDeletedList', { n: gone.length }))}</summary>
        ${gone.map(g => `<div class="bc-head"><span><strong>${esc(g.name)}</strong> <small class="muted">${esc(t('gDeletedOn', { d: fmtAgo(g.deletedAt) }))}</small></span><button class="secondary small" data-act="gRestore" data-id="${esc(g.id)}">↺ ${esc(t('gRestoreBtn'))}</button></div>`).join('')}
      </details>` : ''}
      <form class="panel form" data-submit="createGroup" novalidate>
        <p class="label">${esc(t('newGroup'))}</p>
        <label class="field"><span>${esc(t('groupName'))}</span><input id="g-new" name="name" placeholder="${esc(t('groupNamePh'))}"></label>
        <label class="check"><input type="checkbox" name="iorder" checked> ${esc(t('iOrderLbl'))}</label>
        <button class="secondary" type="submit">${plusIcon()} ${esc(t('createGroup'))}</button>
      </form>`;
  }
  function admMoney(D) {
    const all = adminDebts(D);
    const showAll = !!S.adm.showSettled;
    const list = showAll ? all : all.filter(x => x.owe > 0 || x.pending > 0);
    const myPI = { instapay: S.profile.instapay, instapayLink: S.profile.instapayLink, wallet: S.profile.wallet };
    const owe = C.round2(all.reduce((s, x) => s + x.owe, 0));
    return `<div class="section-head"><h2>${esc(t('admUnpaid'))}</h2><b class="tnum warn-txt">${esc(money(owe))}</b></div>
      <label class="check"><input type="checkbox" data-change="admSettled" ${showAll ? 'checked' : ''}><span>${esc(t('admShowSettled'))}</span></label>
      ${list.length ? `<ul class="people">${list.map(x => {
        const open = x.orders.filter(o => o.due > 0);
        const msg = t('msgDebt', { name: x.name, total: money(x.owe), n: open.length }) + payLines(myPI);
        return `<li class="person debt">
          <span class="avatar sm">${esc(initial(x.name))}</span>
          <span class="p-main"><strong>${esc(x.name)}</strong><small class="muted">${esc(x.orders.slice(0, 4).map(o => o.rest + ' (' + fmtAgo(o.at) + ')' + (o.due > 0 ? ' ' + C.fmtMoney(o.due) : o.carried ? ' ↪' : ' ✓')).join(comma()))}</small>
            ${x.pending ? `<small class="muted">${esc(t('admPendingAmt', { a: money(x.pending) }))}</small>` : ''}</span>
          <span class="p-side"><b class="tnum${x.owe > 0 ? ' debt-amt' : ''}">${esc(x.owe > 0 ? money(x.owe) : '✓')}</b></span>
          ${x.owe > 0 && x.phone ? `<div class="debt-actions">${wa(waLink(x.phone, msg), t('remind'))}</div>` : ''}
        </li>`;
      }).join('')}</ul>` : `<p class="empty small">${esc(t('nobodyOwes'))}</p>`}
      <p class="muted small-text">${esc(t('admMoneyHint'))}</p>`;
  }

  /* ---------- my orders & invoices (profile) ---------- */
  // one row per order I was in: what I owe on it, what I paid, and whether the host confirmed it
  function histState(h) {
    const I = h.invoice, P = h.payment, m = h.member || {};
    if (m.status === 'out' && !I) return { st: 'out', due: 0, paid: 0 };
    if (I && I.self) return { st: 'host', due: 0, paid: 0, total: C.num(I.net) };
    const paid = P && P.status === 'confirmed' ? C.num(P.amount) : 0;
    if (!I) return { st: ['ordered', 'settled'].includes(h.stage) ? 'nobill' : 'open', due: 0, paid, est: C.memberSubtotal(m) };
    const net = C.num(I.net);
    if (P && P.status === 'reported') return { st: 'pending', due: Math.max(0, C.round2(net - paid)), paid, total: net, reported: C.num(P.amount) };
    const due = Math.max(0, C.round2(net - paid));
    return { st: due < 0.01 ? 'paid' : (paid > 0 ? 'partial' : 'unpaid'), due, paid, total: net };
  }
  function viewHistory() {
    const H = S.hist;
    if (!H || H.loading) return `<section class="panel"><p class="label">${esc(t('myOrders'))}</p><div class="loading" aria-busy="true"></div></section>`;
    if (H.error) return `<section class="panel"><p class="label">${esc(t('myOrders'))}</p><p class="empty small">${esc(t('errLoadShort'))}</p><button class="ghost small" data-act="openHistory">${esc(t('retry'))}</button></section>`;
    const rows = H.list.map(h => Object.assign({ h }, histState(h)));
    markCarried(rows.map(r => ({ r, host: (r.h.gid || '') + '|' + (r.h.ownerPhone || r.h.ownerName || ''), at: C.num(r.h.createdAt), hasBill: !!r.h.invoice && !(r.h.invoice || {}).self })));
    const owe = C.round2(rows.reduce((s, r) => s + (['unpaid', 'partial'].includes(r.st) ? r.due : 0), 0));
    const waiting = C.round2(rows.reduce((s, r) => s + (r.st === 'pending' ? r.reported : 0), 0));
    const paid = C.round2(rows.reduce((s, r) => s + r.paid, 0));
    const chip = r => ({
      paid: `<span class="chip chip-done">✓ ${esc(t('invPaid'))}</span>`,
      partial: `<span class="chip chip-picking">${esc(t('stPartial'))}</span>`,
      unpaid: `<span class="chip chip-warn">${esc(t('invUnpaid'))}</span>`,
      pending: `<span class="chip chip-picking">${esc(t('invPending'))}</span>`,
      nobill: `<span class="chip chip-none">${esc(t('stNoBill'))}</span>`,
      open: `<span class="chip chip-ordering">${esc(t('stOrdering'))}</span>`,
      host: `<span class="chip chip-ordered">${esc(t('stHost'))}</span>`,
      carried: `<span class="chip chip-picking">↪ ${esc(t('stCarried'))}</span>`,
      out: `<span class="chip chip-out">${esc(t('psOut'))}</span>`
    }[r.st] || '');
    // what this order itself cost me (a bill's "total" excludes what was carried in from older bills)
    const cost = r => { const I = r.h.invoice; return I ? C.num(I.self ? I.net : I.total) : (r.est || 0); };
    const fmtN = n => C.fmtMoney(n);
    const rest = r => r.h.restaurant || r.h.title || t('order');
    const filter = S.histFilter || 'all';
    const rests = [...new Set(rows.map(rest))];
    const shown = rows.filter(r => filter === 'all' || (filter === 'unpaid' ? ['unpaid', 'partial', 'pending', 'carried'].includes(r.st) : rest(r) === filter));
    // compare: orders with a bill, oldest → newest
    const billed = rows.filter(r => r.h.invoice && cost(r) > 0).sort((x, y) => C.num(x.h.createdAt) - C.num(y.h.createdAt));
    const max = Math.max(1, ...rows.map(cost));
    const avg = billed.length ? C.round2(billed.reduce((a, r) => a + cost(r), 0) / billed.length) : 0;
    const prevOf = new Map(); billed.forEach((r, i) => prevOf.set(r, billed[i - 1] || null));
    const now = new Date(), monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const month = billed.filter(r => C.num(r.h.createdAt) >= monthStart);
    const monthSum = C.round2(month.reduce((a, r) => a + cost(r), 0));
    const tone = st => ({ paid: 'ok', host: 'ok', partial: 'sun', pending: 'sun', unpaid: 'bad', carried: 'bad' }[st] || 'mute');
    const chart = billed.slice(-10);
    const cmax = Math.max(1, ...chart.map(cost));
    const day = ms => new Date(ms).toLocaleDateString(loc(), { day: 'numeric', month: 'numeric' });
    const compare = chart.length > 1 ? `<section class="panel cmp" aria-label="${esc(t('cmpTitle'))}">
        <div class="section-head"><p class="label">${esc(t('cmpTitle'))}</p><small class="muted">${esc(t('cmpAvg', { a: money(avg) }))}</small></div>
        <div class="cmp-chart" role="img" aria-label="${esc(chart.map(r => rest(r) + ' ' + day(C.num(r.h.createdAt)) + ': ' + money(cost(r))).join('، '))}">
          <span class="cmp-avg" style="bottom:${Math.round(avg / cmax * 100)}%"></span>
          ${chart.map(r => `<span class="cmp-col"><small class="tnum">${esc(fmtN(Math.round(cost(r))))}</small><i class="t-${tone(r.st)}" style="height:${Math.max(4, Math.round(cost(r) / cmax * 100))}%"></i></span>`).join('')}
        </div>
        <div class="cmp-days" aria-hidden="true">${chart.map(r => `<small class="tnum">${esc(day(C.num(r.h.createdAt)))}</small>`).join('')}</div>
        <div class="cmp-legend"><span><i class="t-ok"></i>${esc(t('invPaid'))}</span><span><i class="t-sun"></i>${esc(t('stPartial'))}</span><span><i class="t-bad"></i>${esc(t('invUnpaid'))}</span><span><i class="cmp-avg-key"></i>${esc(t('cmpAvgKey'))}</span></div>
        ${month.length ? `<p class="muted small-text">${esc(t('cmpMonth', { a: money(monthSum), n: month.length }))}</p>` : ''}
      </section>` : '';
    const delta = r => {
      if (!r.h.invoice || !prevOf.has(r)) return '';
      const p = prevOf.get(r);
      if (!p) return `<small class="delta muted">${esc(t('cmpFirst'))}</small>`;
      const d = Math.round(cost(r) - cost(p));
      if (!d) return `<small class="delta muted">${esc(t('cmpSame'))}</small>`;
      return `<small class="delta ${d > 0 ? 'up' : 'down'}">${d > 0 ? '▲' : '▼'} ${esc(t('cmpVsPrev', { a: fmtN(Math.abs(d)) }))}</small>`;
    };
    // under the amount: what is actually asked for now when it differs from the order's own cost
    const sub = r => r.st === 'carried' ? t('remainAmt', { a: money(r.carriedOwed) })
      : ['unpaid', 'partial', 'pending'].includes(r.st) && Math.abs(r.due - cost(r)) > 0.009 ? t('remainAmt', { a: money(r.due) }) : '';
    // wallet: what I paid beyond the newest bill from each host, plus credit that bill did not use up
    const newest = {};
    for (const r of rows) { const h = r.h; if (!h.invoice || h.invoice.self) continue; const k = (h.gid || '') + '|' + (h.ownerPhone || h.ownerName || ''); if (!newest[k] || C.num(h.createdAt) > C.num(newest[k].createdAt)) newest[k] = h; }
    const wallet = C.round2(Object.values(newest).reduce((a, h) => { const I = h.invoice, P = h.payment, pd = P && P.status === 'confirmed' ? C.num(P.amount) : 0; return a + Math.max(0, pd - C.num(I.net)) + Math.max(0, C.num(I.prev) - C.num(I.total)); }, 0));
    const fbtn = (f, label) => `<button class="${filter === f ? 'on' : ''}" aria-pressed="${filter === f}" data-act="histFilter" data-f="${esc(f)}">${esc(label)}</button>`;
    return `<section class="stack">
      ${wallet > 0.009 ? `<div class="wallet-line">💳 <span>${esc(t('walletBal'))}</span><b class="tnum">${esc(money(wallet))}</b><small class="muted">${esc(t('walletHint'))}</small></div>` : ''}
      <div class="summary three">
        <div><span>${esc(t('youOwe'))}</span><strong class="tnum${owe > 0 ? ' warn-txt' : ''}">${esc(money(owe))}</strong></div>
        <div><span>${esc(t('waitingConfirmShort'))}</span><strong class="tnum">${esc(money(waiting))}</strong></div>
        <div><span>${esc(t('paidTotal'))}</span><strong class="tnum">${esc(money(paid))}</strong></div>
      </div>
      ${compare}
      <div class="section-head"><h2>${esc(t('myOrders'))} <small class="muted tnum">(${rows.length})</small></h2></div>
      <div class="hist-filters" role="group" aria-label="${esc(t('myOrders'))}">${fbtn('all', t('fAll'))}${fbtn('unpaid', t('fUnpaid'))}${rests.length > 1 ? rests.map(n => fbtn(n, n)).join('') : ''}</div>
      ${shown.length ? `<ul class="hist">${shown.map(r => {
        const h = r.h, items = ((h.member || {}).items || []).map(i => (i.qty > 1 ? i.qty + '× ' : '') + i.name);
        const canOpen = !!(h.invoice && h.invoiceKey);
        const c = cost(r), rr = S.restaurants.find(x => x.name === rest(r));
        const amt = r.st === 'out' ? '' : c ? (h.invoice ? '' : '≈ ') + money(c) : '';
        const note = sub(r);
        return `<li><button class="row-link hist-row" data-act="${canOpen ? 'openMyInvoice' : 'openHistCart'}" data-i="${esc(H.list.indexOf(h))}">
          ${restLogo(rr || {}, rest(r))}
          <span class="hist-main"><strong>${esc(rest(r))}</strong>
            <small class="muted">${esc(h.createdAt ? fmtDate(h.createdAt) : '')}${S.groups.length > 1 ? ' · ' + esc(h.groupName || '') : ''}</small>
            ${items.length ? `<small class="muted hist-items">${esc(items.slice(0, 3).join(comma()))}${items.length > 3 ? '…' : ''}</small>` : ''}</span>
          <span class="hist-side"><b class="tnum">${esc(amt)}</b>${chip(r)}${note ? `<small class="muted tnum">${esc(note)}</small>` : ''}</span>
          ${c && h.invoice ? `<span class="hist-cmp"><span class="hist-bar" aria-hidden="true"><i class="t-${tone(r.st)}" style="width:${Math.max(3, Math.round(c / max * 100))}%"></i></span>${delta(r)}${canOpen ? `<small class="muted">${esc(t('viewInvoice'))} ›</small>` : ''}</span>` : ''}
        </button></li>`;
      }).join('')}</ul>` : `<p class="empty small">${esc(filter === 'unpaid' ? t('youOweNothing') : t('noOrders'))}</p>`}
    </section>`;
  }
  // bills are cumulative: a later bill from the same host already includes what was still owed on earlier ones.
  // So only the newest bill counts as owed; older unpaid ones show as "moved to the next bill".
  function markCarried(list) {
    const latest = {};
    for (const x of list) if (x.hasBill && (!latest[x.host] || x.at > latest[x.host])) latest[x.host] = x.at;
    for (const x of list) {
      const r = x.r;
      if (!x.hasBill || x.at >= latest[x.host]) continue;
      if (['unpaid', 'partial'].includes(r.st) && r.due > 0.009) { r.carriedOwed = r.due; r.st = 'carried'; r.due = 0; }
    }
  }
  async function loadMyOrders() {
    if (isLocal() || !S.store.history) return;
    S.hist = Object.assign({ list: [] }, S.hist, { loading: !(S.hist && S.hist.list && S.hist.list.length), error: false });
    render(true);
    try { S.hist = { list: ((await S.store.history()) || []).filter(x => x.kind !== 'wallet'), at: Date.now() }; }
    catch (e) { console.warn(e); S.hist = { list: [], error: true }; }
    if (S.route.name === 'profile') render(true);
  }

  /* ---------- countdown ---------- */
  let lastStates = '';
  function tick() {
    document.querySelectorAll('[data-countdown]').forEach(el => {
      el.textContent = t('closesIn', { t: fmtLeft(+el.dataset.countdown - Date.now()) });
    });
    document.querySelectorAll('[data-eta]').forEach(el => {
      const left = +el.dataset.eta - Date.now(), box = el.closest('.eta-box');
      el.textContent = clockTxt(Math.abs(left));
      if (box) { box.classList.toggle('late', left < 0); const l = box.querySelector('[data-eta-lbl]'); if (l) l.textContent = left < 0 ? t('etaLate') : t('etaLeft'); }
    });
    document.querySelectorAll('[data-bigclock]').forEach(el => {
      const left = +el.dataset.bigclock - Date.now();
      el.textContent = clockTxt(left);
      el.classList.toggle('soon', left < 5 * 60000);
    });
    const states = S.carts.map(stageOf).join(',');
    if (lastStates && states !== lastStates) {
      scheduleRender();
      // closing time just passed on an order I run: tell me (the others already see it closed)
      const was = S._stageById || {};
      S.carts.forEach(c => { if (was[c.id] === 'ordering' && stageOf(c) === 'closed' && isHost(c) && !c.solo) {
        const ks = eaters(c).filter(k => !(c.members[k] || {}).done && k !== me());
        toast(t('closedForThem', { n: eaters(c).length - ks.length, m: ks.length }));
        try { navigator.vibrate && navigator.vibrate([120, 60, 120]); } catch (e) { }
      } });
    }
    lastStates = states;
    S._stageById = Object.fromEntries(S.carts.map(c => [c.id, stageOf(c)]));
    if (Date.now() - lastSch > 5000) { lastSch = Date.now(); try { runScheduleLocal(); } catch (e) { console.warn(e); } }
    try { ledgerTick(); } catch (e) { console.warn(e); }
    if (Date.now() - (S._drawnAt || 0) > 30000) scheduleRender();   // "x minutes ago" and the like stay fresh
  }
  let lastSch = 0;
  setInterval(tick, 1000);

  /* ---------- actions ---------- */
  const curCart = () => cartById(S.route.id);
  function memberFor(c, key) {
    const m = (c.members || {})[key];
    if (m) return clone(m);
    const p = people(c)[key] || {};
    return { name: p.name || S.profile.name, phone: p.phone || '', status: 'in', items: [], done: false, guest: !!p.guest, at: Date.now() };
  }
  function actKey(c) { const ppl = people(c); return (isHost(c) && S.actFor && ppl[S.actFor]) ? S.actFor : me(); }
  /* core and extra people: core = the people the host put on the list by hand; extra = anyone who came in through the link.
     The host sets how many extras may order each time (group.extraSeats, empty = no limit) and can change it any time. */
  // the open group is the live copy (the list of groups can lag behind a change just made)
  const groupOf = c => (S.group && (!c || !c.groupId || c.groupId === S.gid) ? S.group : (S.groups || []).find(g => g.id === c.groupId)) || S.group || {};
  const isExtra = (k, g) => !!(((g || S.group || {}).roster || {})[k] || {}).extra;
  const seatsOf = g => { const v = (g || S.group || {}).extraSeats; return v === null || v === undefined || v === '' ? null : C.num(v); };
  const hasSeat = (c, k) => { const m = (c.members || {})[k]; return !!(m && (m.items || []).length && m.status !== 'out'); };
  const extrasIn = (c, skip) => { const g = groupOf(c); return Object.keys(c.members || {}).filter(k => k !== skip && isExtra(k, g) && hasSeat(c, k)).length; };
  function seatFull(c, k) {
    if (!c || c.solo) return false;
    const g = groupOf(c), n = seatsOf(g);
    return n !== null && isExtra(k, g) && !hasSeat(c, k) && extrasIn(c, k) >= n;
  }
  function fullNote(c) {
    const g = groupOf(c);
    return `<div class="full-note"><p class="fn-title">🚫 ${esc(t('fullToday'))}</p><p class="muted small-text">${esc(t('fullTodaySub', { n: seatsOf(g) }))}</p></div>`;
  }
  // host: how many extras may order, changed any time (applies to the order running now)
  function seatsBar(c) {
    const g = groupOf(c), n = seatsOf(g), used = extrasIn(c, null);
    const core = Object.keys(g.roster || {}).filter(k => !isExtra(k, g)).length;
    return `<div class="seats-bar">
      <span class="sb-main"><b>${esc(t('seatsCore', { n: core }))}</b> · ${esc(n === null ? t('seatsExtraNoLimit', { u: used }) : t('seatsExtra', { u: used, n }))}</span>
      <span class="sb-ctl">
        <label class="sb-field"><span>${esc(t('seatsMax'))}</span>
          <input class="tnum" type="number" inputmode="numeric" min="0" max="200" step="1" data-change="seatsInput" value="${n === null ? '' : n}" placeholder="${esc(t('seatsNoLimit'))}" aria-label="${esc(t('seatsMax'))}"></label>
        <button class="icon-btn" data-act="seatsSet" data-d="-1" aria-label="−"${n === 0 ? ' disabled' : ''}>−</button>
        <button class="icon-btn" data-act="seatsSet" data-d="1" aria-label="+">+</button>
        ${n !== null ? `<button class="ghost small" data-act="seatsSet" data-v="none">${esc(t('seatsNoLimit'))}</button>` : ''}
      </span>
    </div>`;
  }
  async function setSeats(v) {
    if (!isAdmin()) return;
    S.group.extraSeats = v; render(true);
    if (await guardOk(S.store.patchGroup(S.gid, { extraSeats: v }))) toast(v === null ? t('seatsSavedNone') : t('seatsSaved', { n: v }));
  }
  async function saveMember(c, key, m, force) {
    if (!isHost(c) && (m.items || []).length && m.status !== 'out' && seatFull(c, key)) { m.items = []; toast(t('fullToday'), 'warn'); return render(true); }
    if (!force && billed(c) && !isHost(c)) { toast(t('billedLocked'), 'warn'); return render(true); }
    if (key === me()) { m.name = S.profile.name; m.phone = S.profile.phone; delete m.added; }
    m.at = Date.now();
    await guard(S.store.setMember(S.gid, c.id, key, m));
  }
  const patch = (c, p) => guard(S.store.patchCart(S.gid, c.id, p));

  /* An order keeps its own copy of the restaurant when it opens: every source's prices (menuAll), the menu of the
     source it is ordered from (menu), and each source's usual charges (srcList). Later menu or price changes
     never reach it — new prices are for new orders only — so its bills and invoices stay as they were. */
  function snapshotOf(r, src) {
    const def = C.defaultSourceOf(r);
    if (!src || !C.sourceById(r, src)) src = def;
    const s = C.sourceById(r, src) || {};
    const menuAll = (r.items || []).map(i => { const o = { id: i.id, name: i.name, price: i.price, prices: C.pricesOf(i, def), category: i.category || '' }; if (i.desc) o.desc = i.desc; if (i.photo) o.photo = i.photo; const og = C.groupsFor(i, r.optGroups).map(g => g.id); if (og.length) o.og = og; return o; });
    return {
      restaurantId: r.id,
      restaurant: { name: r.name, phone: r.phone || '', phones: restPhones(r), talabatUrl: r.talabatUrl || '', webUrl: r.webUrl || '', logo: r.logo || '' },
      source: src, srcDef: def,
      srcList: C.sourcesOf(r).map(x => ({ id: x.id, kind: x.kind || 'other', name: x.name || '', phone: x.phone || '', url: x.url || '', fees: clone(x.fees || {}) })),
      menuAll,
      menu: C.menuFor(menuAll, src, def),
      optGroups: clone((r.optGroups || []).filter(g => (g.choices || []).length && (r.items || []).some(i => (i.og || []).includes(g.id)))),
      estimate: Object.assign({ delivery: 0, service: 0, tax: 0, taxPct: 0, tip: 0 }, s.fees || {}),
      // Tarweeqa fee set on the restaurant: a fixed amount on each person (replaces the usual commission)
      ...(tqFeeOf(r, s) > 0 ? { tqFee: { mode: 'fixed', value: tqFeeOf(r, s) }, tqFeeLabel: t('tqFeeLabel') } : {})
    };
  }
  // the Tarweeqa fee: the source's own, else the restaurant's
  const tqFeeOf = (r, s) => C.round2(C.num(((s || {}).fees || {}).tqFee) || C.num((r.fees || {}).tqFee));
  // a receipt's delivery, service and tax become the restaurant's usual amounts (as on the invoice, not %)
  function learnFees(fees, rc) {
    for (const f of rc.fees || []) {
      // free delivery on the receipt (Talabat Pro and the like) is the host's account, not the restaurant's price:
      // it never wipes the delivery people pay
      if (f.kind === 'delivery') { if (f.amount > 0) fees.delivery = f.amount; }
      else if (f.kind === 'service' && f.amount > 0) { fees.service = f.amount; fees.servicePct = 0; }
      else if (f.kind === 'tax' && f.amount > 0) { fees.tax = f.amount; fees.taxPct = 0; }
    }
  }
  // the sources of an order (older orders, opened before sources existed, read them from the restaurant)
  function srcInfo(c) {
    const r = S.restaurants.find(x => x.id === c.restaurantId);
    if (c.menuAll && c.srcList) return { list: c.srcList, def: c.srcDef || c.srcList[0].id, cur: c.source || c.srcDef || c.srcList[0].id, menuAll: c.menuAll };
    if (r) { const sn = snapshotOf(r); return { list: sn.srcList, def: sn.srcDef, cur: c.source || sn.srcDef, menuAll: sn.menuAll }; }
    const def = 'talabat';
    return { list: C.sourcesOf({}).map(x => ({ id: x.id, kind: x.kind, fees: {} })), def, cur: c.source || def, menuAll: (c.menu || []).map(i => Object.assign({}, i, { prices: { [def]: C.num(i.price) } })) };
  }
  function srcName(s) {
    if (!s) return '';
    if (s.kind === 'talabat') return t('srcTalabat');
    if (s.kind === 'direct') return s.name || t('srcDirect');
    return s.name || t('srcOther');
  }
  const sameFees = (a, b) => { a = a || {}; b = b || {}; return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => Math.abs(C.num(a[k]) - C.num(b[k])) < 0.0001); };
  // new charges on the restaurant → the order's estimate, and its bill lines that still hold the old estimate's amount
  // (a line the host typed from the receipt keeps the receipt's amount)
  function applyRestFees(c, r) {
    if (c.feesOwn) return;   // the host set this order's charges himself: the restaurant's no longer apply to it
    const snap = snapshotOf(r, c.source);
    applyEstimate(c, snap.estimate, Object.assign({ srcList: snap.srcList }, snap.tqFee ? { tqFee: snap.tqFee } : {}));
  }
  // a new estimate for the order → its bill lines that still hold the old estimate's amount follow it
  function applyEstimate(c, est, extra) {
    const was = chargesFromEstimate(c), now = chargesFromEstimate(Object.assign({}, c, { estimate: est }));
    const p = Object.assign({ estimate: est }, extra || {});
    if ((c.charges || []).length || !isOpenStage(stageOf(c))) {
      const amt = (list, kind) => { const x = list.find(y => y.kind === kind); return x ? x.amount : 0; };
      let list = clone(c.charges || []), changed = false;
      for (const kind of ['delivery', 'service', 'tax', 'tip']) {
        const i = list.findIndex(x => x.kind === kind), cur = i >= 0 ? C.num(list[i].amount) : 0;
        if (Math.abs(cur - amt(was, kind)) > 0.009 || Math.abs(cur - amt(now, kind)) < 0.009) continue;   // typed by hand, or already right
        changed = true;
        const nv = amt(now, kind);
        if (i >= 0 && nv > 0) list[i] = Object.assign({}, list[i], { amount: nv });
        else if (i >= 0) list.splice(i, 1);
        else list.push(now.find(x => x.kind === kind));
      }
      if (changed) p.charges = list;
    }
    if (sameFees(p.estimate, c.estimate) && !p.charges && !('feesOwn' in p)) return;
    return guard(S.store.patchCart(S.gid, c.id, p));
  }
  function chargesFromEstimate(c) {
    const e = c.estimate || {};
    const food = C.aggregate(c).total;
    const out = [];
    const add = (kind, amount) => { if (C.num(amount) > 0) out.push({ id: rid(6), kind, label: t('kind_' + kind), amount: C.round2(C.num(amount)), split: C.DEFAULT_SPLIT[kind] }); };
    add('delivery', e.delivery); add('service', C.num(e.service) + food * C.num(e.servicePct) / 100); add('tax', C.num(e.tax) + food * C.num(e.taxPct) / 100); add('tip', e.tip);
    return out;
  }

  const actions = {
    rateStar: el => { const D = ((S.rateDraft = S.rateDraft || {})[el.dataset.id] = S.rateDraft[el.dataset.id] || {}); keepRateComment(el.dataset.id); D.stars = +el.dataset.n; render(true); },
    rateAgain: el => { const D = S.rateDraft[el.dataset.id]; keepRateComment(el.dataset.id); D.again = el.dataset.v === '1' ? (D.again === true ? null : true) : (D.again === false ? null : false); render(true); },
    rateTag: el => { const D = S.rateDraft[el.dataset.id]; keepRateComment(el.dataset.id); const k = el.dataset.k; D.tags = (D.tags || []).includes(k) ? D.tags.filter(x => x !== k) : (D.tags || []).concat(k); render(true); },
    rateItem: el => { const D = S.rateDraft[el.dataset.id]; keepRateComment(el.dataset.id); const v = +el.dataset.v; D.items = D.items || {}; if (D.items[el.dataset.name] === v) delete D.items[el.dataset.name]; else D.items[el.dataset.name] = v; render(true); },
    rateSend: el => { const id = el.dataset.id; keepRateComment(id); const D = (S.rateDraft || {})[id] || {}; if (!D.stars) return toast(t('rtNeedStars'), 'warn');
      sendRating(id, { stars: D.stars, again: D.again == null ? null : D.again, tags: D.tags || [], items: D.items || {}, comment: (D.comment || '').trim() }); },
    rateLater: el => { const m = LS.get('tarweeqa.rateLater') || {}; const d = new Date(); d.setHours(24, 0, 0, 0); m[el.dataset.id] = d.getTime(); LS.set('tarweeqa.rateLater', m); render(true); },
    rateSkip: el => sendRating(el.dataset.id, { skipped: true }),
    rtReload: () => { S.adm.rtErr = false; S.adm.rt = null; loadRatingsAdmin(true); render(true); },
    /* item options */
    pickOpts: el => {
      const c = curCart(); if (!c) return;
      const mi = (c.menu || []).find(x => x.id === el.dataset.id); if (!mi) return;
      const sel = {};
      for (const g of C.groupsFor(mi, c.optGroups)) if (g.required && !g.multi && g.choices.length === 1) sel[g.id] = [g.choices[0].id];
      S.optSheet = { cid: c.id, key: actKey(c), menuId: mi.id, sel, note: '', err: false };
      render(true);
    },
    optClose: () => { S.optSheet = null; render(true); },
    optAdd: () => {
      const O = S.optSheet, c = curCart(); if (!O || !c) return;
      O.note = (($('#os-note') || {}).value || '').trim();
      const mi = (c.menu || []).find(x => x.id === O.menuId); if (!mi) { S.optSheet = null; return render(true); }
      const pk = C.pickOptions(C.groupsFor(mi, c.optGroups), O.sel);
      if (pk.missing.length || pk.over.length) { O.err = true; return render(true); }
      const m = memberFor(c, O.key), k = C.optKey({ opts: pk.opts });
      const ex = m.items.find(i => i.menuId === mi.id && C.optKey(i) === k && (i.note || '') === O.note);
      if (ex) ex.qty = C.num(ex.qty) + 1;
      else {
        const it = { id: rid(8), menuId: mi.id, name: mi.name, price: C.round2(C.num(mi.price) + pk.delta), qty: 1, note: O.note };
        if (pk.opts.length) { it.opts = pk.opts; it.optDelta = pk.delta; it.base = mi.price; }
        m.items.push(it);
      }
      m.status = 'in'; m.done = false;
      S.optSheet = null;
      saveMember(c, O.key, m);
      render(true);
      toast(t('optAdded', { name: mi.name + (pk.opts.length ? ' (' + C.optText({ opts: pk.opts }) + ')' : '') }));
    },
    /* option groups (admin, restaurant editor) */
    ogGoPanel: () => { syncDraft(); const prev = S.editItem; S.ogFor = prev; S.editItem = null; if (!prev || !redrawItem(prev)) render(true); saveBarState(); const pnl = $('#og-panel'); if (pnl) { pnl.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(() => { const n = $('#og-new-name'); if (n) n.focus({ preventScroll: true }); }, 400); } },
    ogAddChoice: el => { syncDraft(); const g = draftOg(el.dataset.g); if (!g) return; g.choices.push({ id: rid(6), name: '', price: 0 }); S.ogOpen = g.id; render(true); const ins = document.querySelectorAll(`[data-og="${CSS.escape(g.id)}"][data-c][data-f="name"]`); if (ins.length) ins[ins.length - 1].focus(); },
    ogDelChoice: el => { syncDraft(); const g = draftOg(el.dataset.g); if (!g) return; g.choices = g.choices.filter(c => c.id !== el.dataset.c); S.ogOpen = g.id; render(true); },
    ogDel: el => {
      const id = el.dataset.g;
      if (S.confirmKey !== 'ogDel' + id) { syncDraft(); S.confirmKey = 'ogDel' + id; S.ogOpen = id; return render(true); }
      syncDraft(); S.confirmKey = null;
      S.draft.optGroups = (S.draft.optGroups || []).filter(g => g.id !== id);
      for (const it of S.draft.items) if (it.og) { it.og = it.og.filter(x => x !== id); if (!it.og.length) delete it.og; }
      render(true);
    },
    pinEye: el => {
      const f = document.getElementById(el.dataset.for); if (!f) return;
      const show = f.type === 'password';
      f.type = show ? 'text' : 'password';
      el.setAttribute('aria-pressed', String(show)); el.setAttribute('aria-label', show ? t('pinHide') : t('pinShow'));
      el.textContent = show ? '🙈' : '👁'; f.focus();
    },
    authBack: () => { S.authStep = 'phone'; S.authMsg = null; S.resetSent = null; render(true); },
    authMode: el => { S.authMode = el.dataset.m; S.authMsg = null; const ph = $('#l-phone') || $('#s-phone'); if (ph) S.authPhone = ph.value.trim(); render(true); },
    logout: async () => {
      await S.store.logout();
      LS.del('tarweeqa.profile'); LS.del('tarweeqa.gid');
      location.href = baseUrl() || location.pathname;
    },
    openHistory: () => go('profile'),
    histFilter: el => { S.histFilter = el.dataset.f; render(true); },
    openMyInvoice: async el => {
      const h = S.hist && S.hist.list[+el.dataset.i]; if (!h) return;
      S.invoiceView = { loading: true }; render(true);
      try {
        const data = await S.store.invoice(h.gid, h.cid, h.key, h.invoiceKey);
        const link = baseUrl() + '?inv=1&g=' + encodeURIComponent(h.gid) + '&c=' + encodeURIComponent(h.cid) + '&p=' + encodeURIComponent(h.key) + '&k=' + encodeURIComponent(h.invoiceKey);
        S.invoiceView = { preview: true, back: { name: 'profile' }, data: Object.assign(data, { link }) };
      } catch (e) { console.warn(e); S.invoiceView = null; toast(t('errLoadShort'), 'warn'); }
      render(true); window.scrollTo(0, 0);
    },
    openHistCart: el => {
      const h = S.hist && S.hist.list[+el.dataset.i]; if (!h) return;
      if (h.gid !== S.gid) setGroup(h.gid, true);
      go('cart', { id: h.cid, tab: 'mine' });
    },
    editItem: el => {
      syncDraft();
      const prev = S.editItem; S.editItem = el.dataset.id;
      if (!(redrawItem(el.dataset.id) && (!prev || prev === el.dataset.id || redrawItem(prev)))) render(true);
    },
    edAddFromSearch: () => {
      const q = (S.edQuery || '').trim(), n = $('#ai-name'); if (!n) return;
      n.value = C.fixSpelling(q); aiDupeHint(n.value);
      const f = n.closest('form'); if (f) f.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => { const pr = $('#ai-price'); if (pr) pr.focus({ preventScroll: true }); }, 350);
    },
    itemPhotoDel: el => { syncDraft(); const it = S.draft && S.draft.items.find(x => x.id === el.dataset.id); if (!it) return; delete it.photo; render(true); saveBarState(); },
    // a copy of an item right under it, in the same section (price, description, photo, choices), opened to edit
    dupItem: el => {
      syncDraft(); const d = S.draft; if (!d) return;
      const i = d.items.findIndex(x => x.id === el.dataset.id); if (i < 0) return;
      const { id, at, fresh, oldPrice, ...rest } = d.items[i];
      const copy = Object.assign(clone(rest), { id: rid(8), name: rest.name + ' ' + t('dupSuffix'), fresh: true, at: Date.now() });
      d.items.splice(i + 1, 0, copy);
      S.editItem = copy.id; render(true); saveBarState();
      setTimeout(() => {
        const n = document.querySelector(`[data-change="itemName"][data-id="${copy.id}"]`);
        if (n) { n.scrollIntoView({ block: 'center' }); n.focus(); n.select(); }
      }, 40);
      toast(t('dupDone'));
    },
    editItemDone: () => { syncDraft(); const prev = S.editItem; S.editItem = null; if (!prev || !redrawItem(prev)) render(true); saveBarState(); },
    pickStart: () => { syncDraft(); S.pickMode = !S.pickMode; S.picked = new Set(); S.editItem = null; S.confirmKey = null; render(true); },
    pickDone: () => { S.pickMode = false; S.picked = new Set(); render(true); },
    pickItem: el => {
      const id = el.dataset.id;
      if (S.picked.has(id)) S.picked.delete(id); else S.picked.add(id);
      redrawItem(id);
      const bar = document.querySelector('.pick-bar'); if (bar) { const tmp = document.createElement('div'); tmp.innerHTML = pickBar(); bar.replaceWith(tmp.firstElementChild); }
    },
    pickMove: el => {
      let v = el && el.tagName === 'SELECT' ? el.value : ($('#pick-cat') || {}).value;
      if (!S.picked || !S.picked.size) return toast(t('pickFirst'), 'warn');
      if (v == null || v === '__none') return toast(t('moveTo'), 'warn');
      if (v === '__new') { v = (window.prompt(t('newCatPrompt')) || '').trim(); if (!v) return; }
      const n = S.picked.size;
      for (const it of S.draft.items) if (S.picked.has(it.id)) it.category = v;
      S.draft.items = groupByCategory(S.draft.items).flatMap(g => g.items);
      S.pickMode = false; S.picked = new Set(); render(true);
      toast(t('movedN', { n, c: v || t('otherCat') }));
    },
    pickDelete: () => {
      if (S.confirmKey !== 'pickDel') { S.confirmKey = 'pickDel'; const bar = document.querySelector('.pick-bar'); if (bar) { const tmp = document.createElement('div'); tmp.innerHTML = pickBar(); bar.replaceWith(tmp.firstElementChild); } return; }
      S.confirmKey = null; const n = S.picked.size;
      S.draft.items = S.draft.items.filter(i => !S.picked.has(i.id));
      S.pickMode = false; S.picked = new Set(); render(true); toast(t('deletedN', { n }));
    },
    jumpCat: el => {
      document.querySelectorAll('.cat-tabs .chip-btn').forEach(b => b.classList.toggle('on', b === el)); centerChip(el);
      S.catOn = el.dataset.target; S.catLockUntil = Date.now() + 900;
      const g = document.getElementById(el.dataset.target), nav = el.parentElement;
      if (g) window.scrollTo({ top: window.scrollY + g.getBoundingClientRect().top - nav.getBoundingClientRect().bottom - 8, behavior: 'smooth' });
    },
    autoSortMenu: () => {
      if (S.confirmKey !== 'autoSort') { syncDraft(); S.confirmKey = 'autoSort'; return render(true); }
      S.confirmKey = null; syncDraft();
      let n = 0;
      for (const it of S.draft.items) { const c = C.autoCategory(it.name); if (c && c !== it.category) { it.category = c; n++; } }
      // keep sections together: section order as the list goes, items in their old order inside it
      const groups = groupByCategory(S.draft.items); S.draft.items = groups.flatMap(g => g.items);
      render(true); toast(t('autoSorted', { n }));
    },
    catSortToggle: () => { syncDraft(); S.catSort = !S.catSort; render(true); },
    catMove: el => {
      syncDraft();
      const groups = groupByCategory(S.draft.items), named = groups.filter(g => g.name), other = groups.filter(g => !g.name);
      const i = +el.dataset.i, d = el.dataset.d;
      const j = d === 'top' ? 0 : i + (+d);
      if (j < 0 || j >= named.length || i === j) return;
      const [g] = named.splice(i, 1); named.splice(j, 0, g);
      S.draft.items = named.concat(other).flatMap(x => x.items);
      render(true); saveBarState();
      const btn = document.querySelector(`.cat-sort-list li:nth-child(${j + 1}) [data-d="${d === 'top' ? '1' : d}"]`) || document.querySelector(`.cat-sort-list li:nth-child(${j + 1}) button:not([disabled])`);
      if (btn) btn.focus();
    },
    renameCat: el => {
      syncDraft();
      const old = el.dataset.cat, v = (window.prompt(t('renameCatPrompt'), old) || '').trim();
      if (!v || v === old) return;
      for (const it of S.draft.items) if ((it.category || '') === old) it.category = v;
      render(true);
    },
    logoRemove: () => { if (!S.draft) return; syncDraft(); S.draft.logo = ''; render(true); },
    admTab: el => { S.adm.tab = el.dataset.tab; S.confirmKey = null; render(true); },
    psView: el => { S.adm.psView = el.dataset.v; S.adm.psLim = 40; render(true); },
    psMore: () => { S.adm.psLim = (S.adm.psLim || 40) + 40; render(true); },
    psReload: () => { S.adm.psErr = false; loadPriceStats(true); render(true); },
    admReload: () => { if (S.adm) S.adm.ps = null; loadAdmin(); },
    admCloseCode: () => { S.adm.code = null; render(true); },
    admCloseCodes: () => { S.adm.codes = null; render(true); },
    admResetPin: async el => {
      const r = await guard(S.store.adminResetPin(el.dataset.uid)); if (!r) return;
      S.adm.code = r; render(true); window.scrollTo(0, 0); loadAdmin();
    },
    admSignout: async el => {
      const k = 'so_' + el.dataset.uid;
      if (S.confirmKey !== k) { S.confirmKey = k; return render(true); }
      S.confirmKey = null;
      if (!(await guardOk(S.store.adminSignout(el.dataset.uid)))) return;
      toast(t('admSignedOut')); loadAdmin();
    },
    admRemoveMember: async el => {
      const k = 'rm_' + el.dataset.gid + '_' + el.dataset.uid;
      if (S.confirmKey !== k) { S.confirmKey = k; return render(true); }
      S.confirmKey = null;
      if (!(await guardOk(S.store.adminRemoveMember(el.dataset.gid, el.dataset.uid)))) return;
      toast(t('saved')); loadAdmin();
    },
    admGroup: el => { setGroup(el.dataset.id, true); render(true); },
    admManageGroup: el => { if (el.dataset.id !== S.gid) setGroup(el.dataset.id, true); openManage(); },
    gManageOpen: () => openManage(),
    admNewOrder: () => { S.sel = []; go('newOrder'); },
    admNewRest: () => actions.newRestaurant(),
    // account statement
    statement: el => openStatement(el.dataset.key || me(), el.dataset.host || '', el.dataset.src || ''),
    stPer: el => { S.route = Object.assign({}, S.route, { per: el.dataset.v }); S.stOpen = null; render(true); },
    stHost: el => { S.route = Object.assign({}, S.route, { host: el.dataset.v }); S.stOpen = null; render(true); },
    stToggle: el => { S.stOpen = S.stOpen === el.dataset.id ? null : el.dataset.id; render(true); },
    stOpenOrder: el => go('cart', { id: el.dataset.id }),
    stPrint: () => {
      let root = document.getElementById('print-root');
      if (!root) { root = document.createElement('div'); root.id = 'print-root'; document.body.appendChild(root); }
      root.innerHTML = `<div class="st-print">${viewStatement(true)}<p class="st-print-foot">${esc(t('appName'))} · tarweaqa.com</p></div>`;
      const { st } = stData();
      // the PDF takes the page title as its file name: the person's name and the date (kept while printing, the screen's redraws don't change it)
      S.printTitle = (t('stTitle') + ' - ' + (st.name || '') + ' - ' + new Date().toISOString().slice(0, 10)).replace(/[\\/:*?"<>|]+/g, ' ').trim();
      document.title = S.printTitle;
      document.body.classList.add('printing-st');
      const done = () => { document.body.classList.remove('printing-st'); window.removeEventListener('afterprint', done); };   // the title stays until leaving the statement (some phones read it late)
      window.addEventListener('afterprint', done);
      setTimeout(() => { try { window.print(); } catch (e) { done(); } }, 60);
    },
    nav: el => {
      const to = el.dataset.to;
      if (to === 'newOrder') S.sel = [];
      go(to);
    },
    // forgot the PIN: the code comes on WhatsApp by itself
    forgotSend: async () => {
      if (!S.store.requestReset) return;
      S.authMsg = '';
      let r;
      try { r = await S.store.requestReset(S.authPhone); } catch (e) { S.authMsg = t('resetFail'); return render(true); }
      if (r && r.error === 'wait') S.authMsg = t('resetWait', { s: r.secs });
      else if (r && r.error === 'too_many') S.authMsg = t('resetTooMany');
      else if (r && r.error) S.authMsg = t('resetFail');
      else { S.resetSent = { at: Date.now(), mail: !!(r && r.mail) }; if (r && r.mail) toast(t('resetToast')); }
      render(true);
      setTimeout(() => { const f = document.getElementById('l-pin'); if (f) f.focus(); }, 100);
    },
    menuOpen: () => { S.menuOpen = !S.menuOpen; S.menuAnim = S.menuOpen; render(true); },
    menuClose: () => { S.menuOpen = false; render(true); },
    menuGo: el => { S.menuOpen = false; go(el.dataset.to); },
    menuHelp: () => { S.intro = 0; go('home'); window.scrollTo(0, 0); },
    hintOk: el => { LS.set('tarweeqa.hint.' + el.dataset.k, 1); render(true); },
    introNext: () => { if (S.intro >= 2) { S.intro = null; LS.set('tarweeqa.introSeen', 1); } else S.intro += 1; render(true); },
    introGo: el => { S.intro = Math.max(0, Math.min(2, +el.dataset.i || 0)); render(true); },
    introSkip: () => { S.intro = null; LS.set('tarweeqa.introSeen', 1); render(true); },
    peopleFilter: el => { const v = el.dataset.s || null; S.peopleFilter = S.peopleFilter === v ? null : v; render(true); },
    hostStep: el => { S.route.tab = el.dataset.tab; S.confirmKey = null; render(true); window.scrollTo(0, 0); },
    lang: () => setLang(S.lang === 'ar' ? 'en' : 'ar'),
    setLang: el => setLang(el.dataset.lang),
    setTheme: el => setTheme(el.dataset.theme),
    removePhoto: () => saveMyPhoto(''),
    openCart: el => go('cart', { id: el.dataset.id, tab: el.dataset.tab || firstTab(cartById(el.dataset.id)) }),
    tab: el => { S.route.tab = el.dataset.tab; render(true); },
    copy: el => copyText(el.dataset.text),
    payGo: el => { try { navigator.clipboard.writeText(el.dataset.text).catch(() => { }); } catch (e) { } toast(t('amountCopied', { a: el.dataset.text })); },
    switchGroup: el => setGroup(el.dataset.id),
    joinGroup: () => joinPending(),
    seatsSet: el => {
      const cur = seatsOf(S.group);
      setSeats(el.dataset.v === 'none' ? null : Math.max(0, (cur === null ? 0 : cur) + C.num(el.dataset.d)));
    },
    makeCore: async el => {
      if (!isAdmin()) return;
      const k = el.dataset.key;
      if (await guardOk(S.store.patchGroup(S.gid, { ['roster.' + k + '.extra']: null }))) toast(t('madeCore', { name: ((S.group.roster || {})[k] || {}).name || '' }));
    },
    dirJoin: async el => {
      const gid = el.dataset.id, d = (S.dir || []).find(x => x.id === gid); if (!d) return;
      el.disabled = true;
      const st = await guard(S.store.joinGroup(gid, { name: S.profile.name, phone: S.profile.phone, joinedAt: Date.now() }));
      if (st === null) { el.disabled = false; return; }
      if (st === 'pending') { d.pending = true; d.denied = false; render(true); toast(t('dirAsked', { g: d.name })); return; }
      S.dir = (S.dir || []).filter(x => x.id !== gid);
      if (S.store.refreshGroups) await S.store.refreshGroups();
      setGroup(gid, true); go('home'); toast(t('dirIn', { g: d.name }));
    },

    /* restaurants */
    newRestaurant: () => { const from = S.route.name; syncNewOrder(); S.draft = draftOpen({ name: '', phone: '', talabatUrl: '', webUrl: '', menuUrl: '', fees: {}, items: [], sources: [{ id: 'talabat', kind: 'talabat', fees: {} }, { id: 'direct', kind: 'direct', fees: {} }], defaultSource: 'talabat' }); S.draftBase = null; S.edQuery = ''; S.savedFlash = false; S.ocr = null; S.pl = null; S.placeEdit = false; S.pendingMenu = null; vxDrop(); S.imp = null; go('restaurant', { from: from === 'newOrder' ? 'newOrder' : from === 'admin' ? 'admin' : 'restaurants' }); },
    editRestaurant: el => {
      const r = S.restaurants.find(x => x.id === el.dataset.id); if (!r) return;
      S.draft = draftOpen(clone(r)); S.draftBase = null; S.edQuery = ''; S.savedFlash = false; S.ocr = null; S.pl = null; S.placeEdit = false;
      vxDrop(); S.imp = null;
      loadHistory(r.name, true); loadReceipts(r.name);
      go('restaurant', { from: S.route.name === 'admin' ? 'admin' : 'restaurants' });
      jobLoad();   // an import of this restaurant started here or on another device
    },
    /* order sources (restaurant page) */
    rPhoneAdd: () => {
      syncDraft(); const d = S.draft; if (!d) return;
      d.phones = restPhones(d, true); if (!d.phones.length) d.phones.push('');
      d.phones.push(''); render(true); saveBarState();
      setTimeout(() => { const l = document.querySelectorAll('[data-rphone]'); if (l.length) l[l.length - 1].focus(); }, 30);
    },
    rPhoneDel: el => {
      syncDraft(); const d = S.draft; if (!d) return;
      d.phones = restPhones(d, true); d.phones.splice(+el.dataset.i, 1);
      d.phone = d.phones.find(Boolean) || ''; render(true); saveBarState();
    },
    edSrc: el => { draftSwitchSrc(el.dataset.id); S.confirmKey = null; render(true); },
    srcAddOpen: () => { syncDraft(); S.srcAdding = !S.srcAdding; render(true); setTimeout(() => { const i = $('#src-new'); if (i) i.focus(); }, 30); },
    srcAdd: () => {
      const inp = $('#src-new'); const name = inp ? inp.value.trim() : '';
      if (!name) return toast(t('srcNameNeed'), 'warn');
      syncDraft();
      const d = S.draft;
      const id = 's' + rid(6);
      d.sources.push({ id, kind: 'other', name, fees: {} });
      S.srcAdding = false;
      draftSwitchSrc(id);
      render(true);
    },
    srcDefault: () => { syncDraft(); S.draft.defaultSource = S.draft._src; render(true); },
    srcDel: () => {
      const d = S.draft, id = d._src;
      if (d.sources.length < 2) return toast(t('srcNeedOne'), 'warn');
      if (S.confirmKey !== 'srcDel' + id) { syncDraft(); S.confirmKey = 'srcDel' + id; return render(true); }
      S.confirmKey = null;
      syncDraft();
      const items = draftStash(d).map(i => { const o = Object.assign({}, i, { prices: Object.assign({}, i.prices) }); delete o.prices[id]; if (o.pat) { o.pat = Object.assign({}, o.pat); delete o.pat[id]; } return o; });
      d.sources = d.sources.filter(x => x.id !== id);
      if (d.defaultSource === id) d.defaultSource = d.sources[0].id;
      d._src = d.defaultSource;
      d.items = C.viewItems(items, d._src, d.defaultSource);
      d.fees = clone((d.sources.find(x => x.id === d._src) || {}).fees || {});
      render(true);
    },
    placeNearby: () => { syncDraft(); if (dPoint()) runPlaces('rest', '', true); },
    placeEdit: () => { syncDraft(); S.placeEdit = true; S.pl = null; render(true); },
    placePick: async el => {
      syncDraft();
      const p = S.pl && S.pl.results && S.pl.results[+el.dataset.i]; if (!p) return;
      const d = S.draft;
      const have = S.restaurants.find(r => r.place && r.place.id === p.id && r.id !== d.id);
      if (have) return toast(t('placeAlreadyToast', { n: have.name }), 'warn');
      d.place = { id: p.id, name: p.name, address: p.address, lat: p.lat, lng: p.lng, mapsUrl: p.mapsUrl, verifiedAt: Date.now() };
      if (!d.name) d.name = p.name;
      S.pl = null; S.placeEdit = false;
      toast(/CLOSED/.test(p.status || '') ? t('placeClosed') : t('placePicked'), /CLOSED/.test(p.status || '') ? 'warn' : undefined);
      render(true);
      if (!d.phone) { const ph = await PL.phone(p.id, S.lang); if (ph && S.draft === d && !d.phone && !restPhones(d).length) { d.phone = ph; d.phones = [ph]; render(true); } }
    },
    dpEdit: () => { S.dpEdit = true; S.pl = null; render(true); },
    dpHere: async () => {
      const label = (($('#dp-label') || {}).value || '').trim();
      try {
        const pos = await PL.here();
        await saveDelivery({ label: label || t('dpLabelPh'), lat: pos.lat, lng: pos.lng, address: '' });
      } catch (e) { console.warn(e); toast(t('dpGeoErr'), 'warn'); }
    },
    dpPick: async el => {
      const p = S.pl && S.pl.results && S.pl.results[+el.dataset.i]; if (!p) return;
      const label = (($('#dp-label') || {}).value || '').trim();
      await saveDelivery({ label: label || p.name, lat: p.lat, lng: p.lng, address: p.address, placeId: p.id });
    },
    draftDelItem: el => { syncDraft(); S.draft.items = S.draft.items.filter(i => i.id !== el.dataset.id); render(true); },
    clearMenu: () => { if (S.confirmKey !== 'clearMenu') { syncDraft(); S.confirmKey = 'clearMenu'; return render(true); } syncDraft(); S.draft.items = []; S.confirmKey = null; render(true); toast(t('menuCleared')); },
    linkImport: () => importFromLinks(),
    vxUp: el => vxMove(+el.dataset.i, -1), vxDown: el => vxMove(+el.dataset.i, 1),
    vxDel: el => { const V = S.vx; if (!V || V.busy) return; const [f] = V.files.splice(+el.dataset.i, 1); if (f) URL.revokeObjectURL(f.url); if (!V.files.length) S.vx = null; else V.result = null; render(true); },
    vxCancel: () => {
      if (S.vx && S.vx.busy) return;
      const id = S.vx && S.vx.jobId;
      for (const f of (S.vx && S.vx.files) || []) URL.revokeObjectURL(f.url);
      S.vx = null; render(true);
      if (id) S.store.importClose(id, 'cancelled').catch(e => console.warn(e));
    },
    vxRun: () => vxRun(),
    vxSave: () => vxSave(),
    vxNoPhoto: el => { const V = S.vx; const it = V && (V.review || []).find(x => x.id === el.dataset.id); if (!it) return; it.photo = null; render(true); vxPush(); },
    vxDelRow: el => { const V = S.vx; if (!V || !V.review) return; V.review = V.review.filter(it => it.id !== el.dataset.id); vxReflag(); render(true); vxPush(); },
    vxRetry: () => vxRetry(),
    vxOnlyFlags: () => { if (S.vx) { S.vx.onlyFlags = !S.vx.onlyFlags; render(true); } },
    vxCopy: async () => { try { await navigator.clipboard.writeText(JSON.stringify(vxJson(), null, 2)); toast(t('copied')); } catch (e) { toast(t('copyFail'), 'warn'); } },
    parseMenu: () => {
      syncDraft();
      const ta = $('#paste-menu');
      const res = C.parseMenu(ta ? ta.value : '');
      if (!res.items.length) { S.imp = { msg: t('impPasteNone'), error: true, step: 'paste' }; return render(true); }
      S.imp = { msg: res.skipped.length ? t('skippedLines', { s: res.skipped.slice(0, 8).join(' / ') }) : '' };
      vxFromItems(res.items, 'paste', t('impSrcPaste'), 1);   // typed by you: trusted reading
      render(true); goReview();
    },
    impLinkSet: el => { S.imp = Object.assign({}, S.imp, { link: el.value.trim() }); },
    saveRestaurant: async () => {
      syncDraft();
      const d = S.draft;
      if (!d.name.trim()) return toast(t('errRestName'), 'warn');
      for (const k of ['talabatUrl', 'webUrl', 'menuUrl']) { if (d[k] && !cleanUrl(d[k])) return toast(t('badLink'), 'warn'); d[k] = cleanUrl(d[k]); }
      if (PL.available() && !d.id && !d.place) return toast(t('placeNeed'), 'warn');
      if (d.deliveryKm !== undefined) { const km = C.round2(C.num(d.deliveryKm)); if (km > 0) d.deliveryKm = km; else delete d.deliveryKm; }
      d.optGroups = (d.optGroups || []).map(g => Object.assign({}, g, { name: (g.name || '').trim(), choices: (g.choices || []).filter(c => (c.name || '').trim()) })).filter(g => g.name && g.choices.length);
      linkBread(d);   // sandwiches added since the bread choice was switched on
      const ogIds = new Set(d.optGroups.map(g => g.id));
      d.items = d.items.map(({ fresh, oldPrice, ...it }) => { if (it.og) { it.og = it.og.filter(x => ogIds.has(x)); if (!it.og.length) delete it.og; } return it; });
      delete d.priceSource;
      if (S.saving) return;
      const out = finalDraft(d);
      S.saving = true; saveBarState();
      const id = await guard(S.store.saveRestaurant(S.gid, out)).finally(() => { S.saving = false; });
      S.ocr = null;
      if (id && S.pendingMenu && S.store.saveReceipt) { const pm = S.pendingMenu; S.pendingMenu = null; S.store.saveReceipt(S.gid, Object.assign({ restName: d.name }, pm, { parsed: Object.assign({}, pm.parsed || {}, { channel: (pm.parsed && pm.parsed.channel) || d._src }) })).catch(e => console.warn(e)); }
      if (!id) return saveBarState();
      // open orders from this restaurant get the new menu and options right away (items people already picked stay as they are)
      const saved = Object.assign({}, out, { id });
      const open = S.carts.filter(c => c.restaurantId === id && isOpenStage(stageOf(c)) && isHost(c));
      for (const c of open) { const snap = snapshotOf(saved, c.source); guard(S.store.patchCart(S.gid, c.id, { menu: snap.menu, menuAll: snap.menuAll, srcList: snap.srcList, srcDef: snap.srcDef, source: snap.source, optGroups: snap.optGroups })); }
      // the restaurant's charges (delivery, service, tax…) reach every order of it that isn't billed yet
      for (const c of S.carts.filter(x => x.restaurantId === id && isHost(x) && feesOpen(x))) applyRestFees(c, saved);
      // a new last-order time takes effect today: an order still collecting (whose time the host didn't set himself) closes at it,
      // even if that time already passed; an order that closed by the old time opens again if the new one is later
      if (saved.orderTo) for (const c of S.carts.filter(x => x.restaurantId === id && isHost(x) && !x.closeOwn && ['ordering', 'closed'].includes(stageOf(x)) && !billed(x))) {
        const at = hmToday(saved.orderTo); if (Math.abs(at - C.num(c.closesAt)) < 30000) continue;
        if (at <= Date.now()) { if (stageOf(c) === 'ordering') patch(c, { closesAt: at }); }
        else patch(c, { closesAt: at, stage: 'ordering', lockedAt: undefined });
      }
      if (S.route.from === 'newOrder') { toast(open.length ? t('savedOpenToo') : t('saved')); if (!S.sel.includes(id)) S.sel.push(id); return go('newOrder'); }
      if (open.length) toast(t('savedOpenToo'));
      // stay on the restaurant: there is usually more to edit. The button says "Saved", then goes away until the next change.
      d.id = id; d.items.forEach(i => { delete i.fresh; delete i.oldPrice; });
      S.draftBase = null; S.savedFlash = true;
      render(true);
      const tok = S.savedTok = (S.savedTok || 0) + 1;
      setTimeout(() => {
        if (S.savedTok !== tok) return;
        S.savedFlash = false;
        const bar = document.querySelector('.save-bar');
        if (bar && !draftDirty()) { bar.classList.add('bye'); setTimeout(() => { if (S.savedTok === tok && !S.savedFlash) saveBarState(); }, 320); }
        else saveBarState();
      }, 1400);
    },
    deleteRestaurant: async () => {
      if (S.confirmKey !== 'delRest') { syncDraft(); S.confirmKey = 'delRest'; return render(true); }
      await guard(S.store.deleteRestaurant(S.gid, S.draft.id));
      go(S.route.from === 'admin' ? 'admin' : 'restaurants');
    },

    /* voting */
    vote: el => guard(S.store.setVote(S.gid, curCart().id, el.dataset.id)),
    lockRest: async el => {
      const c = curCart();
      const r = S.restaurants.find(x => x.id === el.dataset.id);
      if (!r) return toast(t('errLoad'), 'warn');
      await patch(c, Object.assign(snapshotOf(r), { stage: 'ordering', closesAt: Math.max(c.closesAt, Date.now() + 20 * 60000) }));
      S.route.tab = 'mine';
    },

    /* ordering */
    orderFor: el => { S.actFor = el.dataset.key; S.route.tab = 'mine'; S.menuQuery = ''; render(true); window.scrollTo(0, 0); toast(t('editingFor', { n: (people(curCart())[el.dataset.key] || {}).name || '' })); },
    attend: el => {
      const c = el.dataset.cid ? cartById(el.dataset.cid) : curCart(); if (!c) return;
      const key = el.dataset.cid ? me() : actKey(c), m = memberFor(c, key);
      m.status = el.dataset.v;
      if (m.status === 'out') { m.items = []; m.done = true; } else { m.done = false; }
      saveMember(c, key, m);
    },
    repeatSkip: el => { LS.set(el.dataset.k, 1); render(true); },
    debtChoice: el => {
      const c = curCart(), key = actKey(c), m = memberFor(c, key);
      if (el.dataset.v) m.carry = el.dataset.v; else delete m.carry;
      saveMember(c, key, m);
    },
    repeatLast: el => {
      const c = el.dataset.cid ? cartById(el.dataset.cid) : curCart(); if (!c) return;
      const key = el.dataset.cid ? me() : actKey(c);
      const last = lastOrderOf(c, key);
      if (!last || last.id !== el.dataset.id) return;
      const m = memberFor(c, key);
      const menuByName = {};
      for (const mi of c.menu || []) menuByName[C.normName(mi.name)] = mi;
      m.items = last.items.filter(it => it.custom || menuByName[C.normName(it.name)]).map(it => {
        const mi = menuByName[C.normName(it.name)];
        const extra = C.optDelta(it);
        const o = { id: rid(8), menuId: mi ? mi.id : it.menuId, name: mi ? mi.name : it.name, custom: !mi && !!it.custom || undefined, price: mi ? C.round2(C.num(mi.price) + extra) : it.price, qty: it.qty, note: it.note || '' };
        if ((it.opts || []).length) { o.opts = clone(it.opts); o.optDelta = extra; o.base = mi ? mi.price : C.round2(C.num(it.price) - extra); }
        return o;
      });
      m.status = 'in'; m.done = !!el.dataset.done;
      if (m.done) toast(t('rpDoneToast'));
      saveMember(c, key, m);
    },
    todayOpen: () => { const c = curCart(); if (!c) return; S.todaySheet = { cid: c.id }; render(true); },
    todayClose: () => { S.todaySheet = null; render(true); },
    // one more of a colleague's line: same item, extras and note (price from today's menu)
    todayAdd: el => {
      const c = curCart(); if (!c) return; const key = actKey(c);
      const l = todayLines(c, key)[+el.dataset.i]; if (!l) return;
      const src = l.src, mi = src.menuId && !src.custom ? (c.menu || []).find(x => x.id === src.menuId) : null;
      const m = memberFor(c, key), sig = lineSig(src);
      const ex = m.items.find(i => lineSig(i) === sig);
      if (ex) ex.qty = C.num(ex.qty) + 1;
      else {
        const extra = C.optDelta(src);
        const o = { id: rid(8), menuId: mi ? mi.id : src.menuId, name: mi ? mi.name : src.name, price: mi ? C.round2(C.num(mi.price) + extra) : C.num(src.price), qty: 1, note: src.note || '' };
        if (!mi) o.custom = true;
        if ((src.opts || []).length) { o.opts = clone(src.opts); o.optDelta = extra; o.base = mi ? mi.price : C.round2(C.num(src.price) - extra); }
        m.items.push(o);
      }
      m.status = 'in'; m.done = false;
      Promise.resolve(saveMember(c, key, m)).then(() => { if (S.todaySheet) render(true); });
      toast(t('todayAdded', { name: l.name }));
    },
    todayLess: el => {
      const c = curCart(); if (!c) return; const key = actKey(c);
      const l = todayLines(c, key)[+el.dataset.i]; if (!l) return;
      const ex = memberFor(c, key).items.filter(i => lineSig(i) === lineSig(l.src)).pop(); if (!ex) return;
      return Promise.resolve(actions.qty({ dataset: { id: ex.id, d: '-1' } })).then(() => { if (S.todaySheet) render(true); });
    },
    addMenu: el => {
      const c = curCart(), key = actKey(c);
      const mi = (c.menu || []).find(x => x.id === el.dataset.id); if (!mi) return;
      const m = memberFor(c, key);
      if (C.groupsFor(mi, c.optGroups).length) return actions.pickOpts(el);
      const ex = m.items.find(i => i.menuId === mi.id && !i.note && !(i.opts || []).length);
      if (ex) ex.qty = C.num(ex.qty) + 1;
      else m.items.push({ id: rid(8), menuId: mi.id, name: mi.name, price: mi.price, qty: 1, note: '' });
      m.status = 'in'; m.done = false;
      saveMember(c, key, m);
    },
    qty: el => {
      const c = curCart(), key = actKey(c), m = memberFor(c, key);
      const it = m.items.find(i => i.id === el.dataset.id); if (!it) return;
      if (+el.dataset.d > 0 && it.menuId) {
        const mi = (c.menu || []).find(x => x.id === it.menuId);
        if (mi && C.groupsFor(mi, c.optGroups).length) return actions.pickOpts({ dataset: { id: mi.id } });
      }
      it.qty = C.num(it.qty) + (+el.dataset.d);
      if (it.qty <= 0) m.items = m.items.filter(i => i.id !== it.id);
      const host = isHost(c), placed = ['ordered', 'closed'].includes(stageOf(c));
      if (!(host && placed)) m.done = false;   // a fix by the host after ordering doesn't reopen the person's order
      saveMember(c, key, m, host && stageOf(c) !== 'settled');
      if (host && placed && +el.dataset.d < 0) toast(it.qty > 0 ? t('qtyLessOk', { name: C.fixSpelling(it.name), n: it.qty }) : t('qtyGoneOk', { name: C.fixSpelling(it.name) }));
    },
    // "I'm done" first shows the basket: the person checks every item, then confirms
    done: () => { const c = curCart(); if (!c) return; S.basket = { cid: c.id, key: actKey(c), ask: true }; render(true); },
    doneOther: el => { const c = curCart(); if (!c) return; const k = el.dataset.key; S.actFor = k; S.basket = { cid: c.id, key: k, ask: true }; render(true); },
    doneFor: el => { const c = cartById(el.dataset.id); if (!c) return; const m = memberFor(c, me()); if (!(m.items || []).length) return go('cart', { id: c.id, tab: 'mine' }); S.basket = { cid: c.id, key: me(), ask: true }; render(true); },
    basketOpen: el => { const c = cartById(el.dataset.id) || curCart(); if (!c) return; S.basket = { cid: c.id, key: el.dataset.key || actKey(c), ask: false }; render(true); },
    basketClose: () => { S.basket = null; render(true); },
    basketConfirmAsk: () => { if (S.basket) { S.basket.ask = true; render(true); } },
    basketEdit: () => {
      const B = S.basket; S.basket = null; if (!B) return render(true);
      if (S.route.name === 'cart' && S.route.id === B.cid) { S.route.tab = 'mine'; render(true); } else go('cart', { id: B.cid, tab: 'mine' });
      setTimeout(() => { const el = document.querySelector('.my-items'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
    },
    basketConfirm: () => {
      const B = S.basket; if (!B) return; const c = cartById(B.cid); S.basket = null; if (!c) return render(true);
      const m = memberFor(c, B.key); if (!(m.items || []).length) return render(true);
      m.done = true; m.status = 'in'; saveMember(c, B.key, m); toast(t('doneOn'));
    },
    skipFor: el => { const c = cartById(el.dataset.id); if (!c) return; const m = memberFor(c, me()); m.status = 'out'; m.items = []; m.done = true; saveMember(c, me(), m); },
    undoDone: () => { const c = curCart(), key = actKey(c), m = memberFor(c, key); m.done = false; saveMember(c, key, m); },

    extend: el => {
      const c = curCart(); if (!c || billed(c)) return;
      const min = Number(el && el.dataset.min) || 10;
      const closesAt = Math.max(Date.now(), c.closesAt) + min * 60000;
      patch(c, Object.assign({ closesAt, closeOwn: true }, c.orderedAt ? {} : { stage: 'ordering', lockedAt: undefined }));
      toast(t('extended', { t: fmtTime(closesAt) }));
    },
    closeCart: () => { const c = curCart(); patch(c, { closesAt: Math.min(c.closesAt, Date.now()) }); },
    ocToggle: () => { S.ocOpen = !S.ocOpen; render(true); },
    ocSch: () => { S.ocSch = !S.ocSch; if (S.ocSch) S.schOpen = true; render(true); },
    ocSetClose: () => {
      const c = curCart(); if (!c || billed(c)) return;
      const v = (document.getElementById('oc-close') || {}).value; if (!v) return toast(t('ocPickTime'), 'warn');
      const at = hmToday(v);
      // a time that already passed is fine: the order closes now, at that time
      if (at <= Date.now()) { patch(c, { closesAt: at, closeOwn: true }); return toast(t('ocClosedNow', { t: fmtTime(at) })); }
      patch(c, Object.assign({ closesAt: at, closeOwn: true }, c.orderedAt ? {} : { stage: 'ordering', lockedAt: undefined }));
      toast(t('extended', { t: fmtTime(at) }));
    },
    ocSaveFees: async () => {
      const c = curCart(); if (!c || !feesOpen(c)) return;
      const est = Object.assign({}, c.estimate || {}, { servicePct: 0, taxPct: 0 });
      for (const k of ['delivery', 'service', 'tax', 'tip']) est[k] = C.round2(C.num((document.getElementById('oc-' + k) || {}).value));
      await applyEstimate(c, est, { feesOwn: true });
      toast(t('ocFeesSaved'));
    },
    ocResetFees: async () => {
      const c = curCart(), r = c && S.restaurants.find(x => x.id === c.restaurantId); if (!c || !r || !feesOpen(c)) return;
      const snap = snapshotOf(r, c.source);
      await applyEstimate(Object.assign({}, c), snap.estimate, { feesOwn: false });
      toast(t('ocFeesBack'));
    },
    // the order is ready to place: nobody waited for anymore, straight to the list
    readyOrder: async () => {
      const c = curCart(); if (!c) return;
      await patch(c, { closesAt: Math.min(c.closesAt, Date.now()), lockedAt: Date.now() });
      S.route.tab = 'order'; render(true); window.scrollTo(0, 0);
    },
    reopen: () => { const c = curCart(); if (billed(c)) return toast(t('billedLocked'), 'warn'); patch(c, { stage: 'ordering', lockedAt: undefined, closesAt: Math.max(Date.now() + 15 * 60000, c.closesAt) }); toast(t('reopened')); },
    // host: the food is here → everyone in the order is told (e-mail goes out from the database)
    // one unit of an item didn't come: out of his items (and his bill) into "missing"; missBack undoes it
    distItem: el => { const c = curCart(); if (!c) return; const k = el.dataset.k, i = +el.dataset.i, miss = !!el.dataset.miss, o = S.distItem || {};
      S.distItem = o.cid === c.id && o.k === k && o.i === i && !!o.miss === miss ? { cid: c.id, k, card: o.card } : { cid: c.id, k, i, miss, card: o.k === k && o.card }; render(true); },
    distCard: el => { const c = curCart(); if (!c) return; const k = el.dataset.k, o = S.distItem || {};
      S.distItem = o.cid === c.id && o.k === k && o.card ? null : { cid: c.id, k, card: true }; render(true); },
    missOne: async el => {
      const c = curCart(); if (!c || !isHost(c) || stageOf(c) === 'settled') return toast(t('billedLocked'), 'warn');
      const k = el.dataset.k, m = memberFor(c, k), i = +el.dataset.i, it = (m.items || [])[i]; if (!it) return;
      const unit = Object.assign(clone(it), { qty: 1, missingOf: it.missingOf || it.id || ('i' + i), id: (it.id || 'i' + i) + '_m' + Date.now().toString(36) });
      if (C.num(it.qty) > 1) it.qty = C.num(it.qty) - 1; else m.items.splice(i, 1);
      m.missing = m.missing || [];
      const same = m.missing.find(x => x.missingOf === unit.missingOf && x.name === unit.name && C.optText(x) === C.optText(unit));
      if (same) same.qty = C.num(same.qty) + 1; else m.missing.push(unit);
      await saveMember(c, k, m, true); toast(t('missDone', { name: C.fixSpelling(it.name) }));
    },
    rfFiled: () => { const c = curCart(); if (!c || !isHost(c)) return; patch(c, { 'refund.filedAt': Date.now() }); toast(t('rfFiledOk')); },
    rfDone: () => {
      const c = curCart(); if (!c || !isHost(c)) return;
      const inp = document.getElementById('rfAmt'); const a = C.round2(C.num(inp ? inp.value : refundInfo(c).val));
      patch(c, { 'refund.refundedAt': Date.now(), 'refund.amount': a, 'refund.filedAt': (c.refund || {}).filedAt || Date.now() }); toast(t('rfDoneOk', { a: money(a) }));
    },
    rfUndo: () => { const c = curCart(); if (!c || !isHost(c)) return; patch(c, { 'refund.refundedAt': null, 'refund.amount': null }); },
    missBack: async el => {
      const c = curCart(); if (!c || !isHost(c) || stageOf(c) === 'settled') return toast(t('billedLocked'), 'warn');
      const k = el.dataset.k, m = memberFor(c, k), i = +el.dataset.i, ms = (m.missing || [])[i]; if (!ms) return;
      m.items = m.items || [];
      const back = m.items.find(x => (x.id === ms.missingOf || x.missingOf === ms.missingOf) && x.name === ms.name && C.optText(x) === C.optText(ms));
      if (back) back.qty = C.num(back.qty) + 1;
      else { const it = Object.assign(clone(ms), { qty: 1, id: ms.missingOf }); delete it.missingOf; m.items.push(it); }
      if (C.num(ms.qty) > 1) ms.qty = C.num(ms.qty) - 1; else m.missing.splice(i, 1);
      if (!m.missing.length) delete m.missing;
      await saveMember(c, k, m, true);
    },
    handOut: async el => {
      const c = curCart(); if (!c) return;
      const k = el.dataset.k, on = !(c.handed || {})[k], at = Date.now();
      c.handed = Object.assign({}, c.handed || {}); if (on) c.handed[k] = at; else delete c.handed[k];
      render(true);
      await patch(c, { ['handed.' + k]: on ? at : undefined });
    },
    foodArrived: async () => {
      const c = curCart(); if (!c || c.arrivedAt) return;
      c.arrivedAt = Date.now();
      await patch(c, { arrivedAt: c.arrivedAt });
      toast(t('foodArrivedSent')); render(true);
    },
    markOrdered: async () => {
      const c = curCart();
      const p = { stage: 'ordered', closesAt: Math.min(c.closesAt, Date.now()), orderedAt: Date.now(), etaMin: etaMinOf(c) };
      if (!(c.charges || []).length) p.charges = chargesFromEstimate(c);
      await patch(c, p);
      if (isAdmin() && c.restaurantId && S.restaurants.some(r => r.id === c.restaurantId)) guard(S.store.patchRestaurant(S.gid, c.restaurantId, { lastOrderedAt: Date.now() }));
      S.route.tab = 'bill'; render(true);
    },

    /* charges */
    addCharge: el => {
      const c = curCart(), kind = el.dataset.kind;
      const list = clone(c.charges || []);
      let amount = 0;
      if (kind === 'tax') amount = C.round2(C.num((c.estimate || {}).tax) + C.aggregate(c).total * C.num((c.estimate || {}).taxPct) / 100);
      else if (kind === 'service') amount = C.round2(C.num((c.estimate || {}).service) + C.aggregate(c).total * C.num((c.estimate || {}).servicePct) / 100);
      else if (kind === 'delivery' || kind === 'tip') amount = C.num((c.estimate || {})[kind]);
      list.push({ id: rid(6), kind, label: t('kind_' + kind), amount, split: C.DEFAULT_SPLIT[kind], person: kind === 'shortage' ? c.ownerId : undefined });
      patch(c, { charges: list.map(x => JSON.parse(JSON.stringify(x))) });
      setTimeout(() => { const inp = document.getElementById('ch-a-' + list[list.length - 1].id); if (inp) inp.focus(); }, 120);
    },
    delCharge: el => { const c = curCart(); const list = clone(c.charges || []); list.splice(+el.dataset.i, 1); patch(c, { charges: list }); },

    /* payments */
    payMethod: el => { S.payMethod[el.dataset.key] = el.dataset.m; render(true); },
    recordPay: el => {
      const c = curCart(), key = el.dataset.key;
      const inp = document.getElementById('pay-' + key);
      const amount = C.round2(C.num(inp && inp.value));
      if (amount <= 0) return toast(t('errAmount'), 'warn');
      patch(c, { ['payments.' + key]: C.addPayment((c.payments || {})[key], amount, S.payMethod[key] || 'instapay', 'confirmed', me()) });
    },
    reportPay: () => {
      const c = curCart(), key = me();
      const inp = document.getElementById('pay-' + key);
      const amount = C.round2(C.num(inp && inp.value));
      if (amount <= 0) return toast(t('errAmount'), 'warn');
      guard(S.store.reportPayment(S.gid, c.id, C.addPayment((c.payments || {})[key], amount, S.payMethod[key] || 'instapay', 'reported')));
      toast(t('reportedToast', { host: c.ownerName }));
    },
    // confirming keeps the payment as its own dated line in the statement; "not received" drops only the waiting amount
    confirmPay: el => { const c = curCart(); patch(c, { ['payments.' + el.dataset.key]: C.confirmPayment(clone(c.payments[el.dataset.key]), me()) }); },
    rejectPay: el => { const c = curCart(); patch(c, { ['payments.' + el.dataset.key]: C.rejectPayment(c.payments[el.dataset.key]) || undefined }); },
    undoPay: el => { const c = curCart(); patch(c, { ['payments.' + el.dataset.key]: undefined }); },
    confirmPayIn: el => { const c = cartById(el.dataset.cart); patch(c, { ['payments.' + el.dataset.key]: C.confirmPayment(clone(c.payments[el.dataset.key]), me()) }); },
    rejectPayIn: el => { const c = cartById(el.dataset.cart); patch(c, { ['payments.' + el.dataset.key]: C.rejectPayment(c.payments[el.dataset.key]) || undefined }); },
    settle: () => patch(curCart(), { stage: 'settled' }),
    closeBill: () => {
      const c = curCart(); if (!c || !isHost(c)) return;
      if (S.confirmKey !== 'close:' + c.id) { S.confirmKey = 'close:' + c.id; return render(true); }
      S.confirmKey = null;
      patch(c, { stage: 'settled', closedAt: Date.now(), closedBy: me() });
      toast(t('cbDone'));
    },
    closeBillCancel: () => { S.confirmKey = null; render(true); },
    reopenBill: () => { const c = curCart(); if (!c || !isHost(c)) return; patch(c, { stage: 'ordered', closedAt: null, closedBy: null }); toast(t('cbReopened')); },
    applyReceipt: () => applyReceipt(),
    issueInvoices: async () => {
      const c = curCart();
      if (!C.computeBill(c, {}).rows.some(r => r.key !== c.ownerId)) return toast(t('noOneElse'), 'warn');
      if (c.stage !== 'ordered' && c.stage !== 'settled') {   // sending the bills means it was ordered
        const p = { stage: 'ordered', closesAt: Math.min(c.closesAt, Date.now()) };
        if (!(c.charges || []).length) p.charges = chargesFromEstimate(c);
        Object.assign(c, p); await patch(c, p);
      }
      const keys = await issueInvoices(c);
      if (!keys || !keys.length) return toast(t('noOneElse'), 'warn');
      startSending(c, keys);
      setTimeout(() => { const el = document.querySelector('.sender'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
    },
    joinDecide: async el => {
      const uid = el.dataset.uid, ok = !!el.dataset.ok, r = ((S.group || {}).joinRequests || {})[uid] || {};
      el.disabled = true;
      if (await guard(S.store.decideJoin(S.gid, uid, ok)) !== null) toast(t(ok ? 'jrYesDone' : 'jrNoDone', { name: r.name || '' }));
    },
    debtSeen: () => { const c = curCart(); if (!c) return; (S.debtSeen = S.debtSeen || {})[c.id] = 1; LS.set('tq.debtSeen.' + c.id, 1); render(true); },
    walMode: el => { S.wal = Object.assign(S.wal || {}, { mode: el.dataset.m }); render(true); },
    walSave: async el => {
      const W = S.wal || {}; const amt = C.round2(C.num(W.amt));
      const p = (people(null) || {})[W.key];
      if (!p || !(amt > 0) || !isAdmin() || !S.gid) return toast(t('lpNeedAmt'), 'warn');
      const a = W.mode === 'sub' ? -amt : amt;
      const base = newCartBase(Date.now(), '');
      const cart = Object.assign(base, {
        kind: 'wallet', stage: 'settled', restaurant: { name: t(a > 0 ? 'walRestAdd' : 'walRestSub') }, hostFee: 0, tqFee: { mode: 'fixed', value: 0 }, roundUp: false,
        wallet: { [p.key]: { amount: a, name: p.name, phone: p.phone || '', note: String(W.note || '').trim().slice(0, 60), by: me() } }
      });
      el.disabled = true;
      const before = walletBal(p.key);
      try { await S.store.createCart(S.gid, cart); }
      catch (e) { console.warn(e); el.disabled = false; return toast(t('errSave'), 'error'); }
      S.wal = { key: p.key, mode: W.mode, amt: '', note: '' };
      const after = C.round2(before + a);
      toast(after > 0.009 ? t('walDoneHas', { name: p.name, a: money(after) }) : after < -0.009 ? t('walDoneOwes', { name: p.name, a: money(-after) }) : t('walDoneZero', { name: p.name }));
      if (isSiteAdmin()) loadLedger();
      render(true);
    },
    dbAdd: () => {
      S.route.tab = 'people'; render(true);
      setTimeout(() => { const e = document.querySelector('.add-people'); if (e) e.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 60);
    },
    remindOrderAll: () => {
      const c = curCart(); if (!c) return;
      const ppl = people(c);
      const keys = Object.keys(ppl).filter(k => k !== me() && ['none', 'picking'].includes(personStatus(c, k)))
        .sort((a, b) => (ppl[b].phone ? 1 : 0) - (ppl[a].phone ? 1 : 0) || ppl[a].name.localeCompare(ppl[b].name));
      if (!keys.length) return toast(t('noOneElse'), 'warn');
      S.sendQ = { cartId: c.id, keys, i: 0, mode: 'remindOrder' };
      if (isHost(c)) S.route.tab = 'people';
      render(true);
      setTimeout(() => { const e = document.querySelector('.remind-all'); if (e) e.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
    },
    remindUnpaid: el => {
      const c = el.dataset.cart ? cartById(el.dataset.cart) : curCart(); if (!c) return;
      const keys = unpaidRows(c).map(r => r.key);
      if (!keys.length) return toast(t('allPaidNow'));
      if (curCart() !== c) go('cart', { id: c.id, tab: 'sheet' });
      else if (!['sheet', 'bill', 'collect'].includes(S.route.tab)) S.route.tab = 'sheet';   // the sender shows on the collection sheet and the bill
      // stay on collecting: opening the order would otherwise jump to the stage it's at
      Object.defineProperty(S.route, 'keep', { value: true, writable: true, configurable: true, enumerable: false });
      S.sendQ = { cartId: c.id, keys, i: 0, mode: 'remind' };
      render(true);
      setTimeout(() => { const el2 = document.querySelector('.sender'); if (el2) el2.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60);
    },
    sendNext: el => {
      const q = S.sendQ; if (!q) return;
      const c = cartById(q.cartId);
      if (c && el.dataset.key) patch(c, q.mode === 'remind' || q.mode === 'remindOrder' ? { ['reminded.' + el.dataset.key]: Date.now(), ['remindN.' + el.dataset.key]: remindN(c, el.dataset.key) + 1 } : { ['invoices.' + el.dataset.key + '.sentAt']: Date.now() });
      q.i++; if (q.i >= q.keys.length) { toast(t('allSent')); S.sendQ = null; }
      render(true);
    },
    skipSend: () => { const q = S.sendQ; if (!q) return; q.i++; if (q.i >= q.keys.length) S.sendQ = null; render(true); },
    stopSend: () => { S.sendQ = null; render(true); },
    previewInvoice: el => {
      const c = curCart(); const inv = (c.invoices || {})[el.dataset.key];
      if (!inv) return;
      S.invoiceView = { preview: true, back: { name: 'cart', id: c.id, tab: 'bill' }, data: invoiceData(c, el.dataset.key) };
      render(true); window.scrollTo(0, 0);
    },
    closeInvoice: () => { const b = S.invoiceView && S.invoiceView.back; S.invoiceView = null; if (b) go(b.name, b); else render(true); },
    copyInvoiceLink: el => copyText(el.dataset.text),
    openTalabat: () => openTalabatApp(),
    viewReceipt: el => openReceipt(el.dataset.id),
    adjustToPaid: () => {
      const c = curCart(); const actual = C.num(c.receiptTotal); if (!(actual > 0)) return;
      const charges = (c.charges || []).filter(ch => !ch.adjust);
      const grand = C.computeBill(Object.assign({}, c, { charges }), {}).grand;
      const gap = C.round2(actual - grand);
      if (Math.abs(gap) >= 0.05) charges.push({ id: rid(6), kind: gap < 0 ? 'discount' : 'other', label: t('receiptAdjust'), amount: Math.abs(gap), split: 'share', adjust: true });
      patch(c, { charges }); toast(t('adjustedToPaid'));
    },
    issueOnly: async () => { const c = curCart(); await issueInvoices(c); render(true); toast(t('invoicesReady')); },
    markSent: el => { const c = curCart(); const k = el.dataset.key; if (c.invoices && c.invoices[k]) c.invoices[k].sentAt = Date.now(); patch(c, { ['invoices.' + k + '.sentAt']: Date.now() }); setTimeout(() => render(true), 300); },
    clearChecks: () => { const c = curCart(); c.checked = {}; render(true); patch(c, { checked: {} }); },
    delShared: el => { const c = curCart(); patch(c, { shared: (c.shared || []).filter(x => x.id !== el.dataset.id) }); },
    shAll: () => document.querySelectorAll('.sh-people input').forEach(i => { i.checked = true; }),
    shNone: () => document.querySelectorAll('.sh-people input').forEach(i => { i.checked = false; }),
    manualMenu: () => { const n = $('#ai-name'); if (n) { n.scrollIntoView({ behavior: 'smooth', block: 'center' }); n.focus(); } },
    closeReceipt: () => { S.rview = null; render(true); },
    reimport: el => reimportPictures([el.dataset.id]),
    reimportAll: () => reimportPictures(((S.draft && S.rlist[S.draft.name]) || []).filter(r => r.hasImage).map(r => r.id)),
    deleteReceipt: async el => {
      const id = el.dataset.id, k = 'delrc_' + id;
      if (S.confirmKey !== k) { syncDraft(); S.confirmKey = k; return render(true); }
      S.confirmKey = null; syncDraft();
      if (!(await guardOk(S.store.deleteReceipt(S.gid, id)))) return;
      const n = S.draft && S.draft.name;
      if (n) { S.rlist[n] = (S.rlist[n] || []).filter(r => r.id !== id); loadReceipts(n); loadHistory(n, true); }
      toast(t('picDeleted')); render(true);
    },
    copyItems: () => {
      syncDraft();
      const src = S.restaurants.find(r => r.id === (S.copyFrom || ($('#copy-from') || {}).value));
      if (!src) return;
      const have = new Set(S.draft.items.map(i => C.normName(i.name)));
      let n = 0;
      const sdef = C.defaultSourceOf(src);
      for (const it of src.items || []) { if (have.has(C.normName(it.name))) continue; const pr = C.itemPriceIn(it, S.draft._src, sdef); S.draft.items.push({ id: rid(8), name: it.name, price: pr != null ? pr : it.price, category: it.category || '', fresh: true }); n++; }
      render(true); toast(t('copiedItems', { n }));
    },
    recordDebt: el => {
      // someone pays everything they owe me: record it on their latest order with me
      const key = el.dataset.key;
      const p = (pairs()[me()] || {})[key]; if (!p) return;
      const c = cartById(p.carts[p.carts.length - 1].id); if (!c) return;
      patch(c, { ['payments.' + key]: C.addPayment((c.payments || {})[key], -p.balance, S.payMethod['d_' + key] || 'cash', 'confirmed', me()) });
      toast(t('saved'));
    },
    reportDebt: el => {
      const host = el.dataset.host;
      const p = (pairs()[host] || {})[me()]; if (!p) return;
      const c = cartById(p.carts[p.carts.length - 1].id); if (!c) return;
      guard(S.store.reportPayment(S.gid, c.id, C.addPayment((c.payments || {})[me()], -p.balance, S.payMethod['o_' + host] || 'instapay', 'reported')));
      toast(t('reportedToast', { host: p.hostName }));
    },

    /* group */
    gEdit: el => { S.gEdit = el.dataset.key && S.gEdit !== el.dataset.key ? el.dataset.key : null; S.confirmKey = null; render(true); },
    gRename: () => { S.gRename = !S.gRename; render(true); if (S.gRename) setTimeout(() => { const i = $('#g-rename'); if (i) { i.focus(); i.select(); } }, 30); },
    gRemove: async el => {
      const k = el.dataset.key, rk = 'gRm_' + k;
      if (S.confirmKey !== rk) { S.confirmKey = rk; return render(true); }
      S.confirmKey = null;
      const p = people(null)[k] || {};
      const ok = p.guest || isLocal() ? await guardOk(S.store.patchGroup(S.gid, { ['roster.' + k]: undefined, ...(isLocal() ? { memberUids: (S.group.memberUids || []).filter(x => x !== k) } : {}) }))
        : await guardOk(S.store.adminRemoveMember(S.gid, k));
      if (ok) { S.gEdit = null; toast(t('gRemoved', { name: p.name || '' })); }
    },
    schToggle: () => { S.schOpen = !S.schOpen; render(true); },
    addMode: el => { S.addMode = el.dataset.m; S.addQ = ''; if (el.dataset.m !== 'hand') S.addPick = null; render(true); if (S.addMode === 'known') ensureKnown(); },
    // the host takes someone out of this order: someone added just for it disappears (from the group order's list too);
    // a member of the group order is marked "not eating" this time, and his items are cleared
    // take the receipt back: the order returns to how it was before it (names, prices, charges); "edit" keeps the receipt to match it again
    rcCancel: async () => {
      const c = curCart(); if (!c || !isHost(c)) return;
      const ck = 'rcCancel_' + c.id;
      if (S.confirmKey !== ck) { S.confirmKey = ck; return render(true); }
      S.confirmKey = null;
      if (await undoReceipt(c, false)) toast(t('rcCancelled'));
    },
    rcEdit: async () => {
      const c = curCart(); if (!c || !isHost(c)) return;
      if (await undoReceipt(c, true)) { toast(t('rcEditing')); setTimeout(() => { const el = document.querySelector('.panel.receipt'); if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 150); }
    },
    moveItemOpen: el => { const c = curCart(); if (!c || !isHost(c)) return; S.moveItem = { cid: c.id, k: el.dataset.key, idx: Number(el.dataset.idx) }; render(true); },
    moveItemCancel: () => { S.moveItem = null; render(true); },
    moveItemGo: async () => {
      const c = curCart(), M = S.moveItem; if (!c || !M || !isHost(c) || stageOf(c) === 'settled') return;
      const to = (document.getElementById('mv-to') || {}).value; if (!to || to === M.k) return;
      const from = JSON.parse(JSON.stringify((c.members || {})[M.k] || {}));
      const it = (from.items || [])[M.idx]; if (!it) { S.moveItem = null; return render(true); }
      const n = Math.max(1, Math.min(C.num(it.qty), Number((document.getElementById('mv-n') || {}).value) || C.num(it.qty)));
      const ppl = people(c);
      const dest = JSON.parse(JSON.stringify((c.members || {})[to] || { name: (ppl[to] || {}).name || '', phone: (ppl[to] || {}).phone || '', guest: !!(ppl[to] || {}).guest, status: 'in', items: [], done: true }));
      const moved = Object.assign({}, it, { id: rid(8), qty: n, movedFrom: M.k, movedAt: Date.now() });
      if (n >= C.num(it.qty)) from.items.splice(M.idx, 1); else from.items[M.idx] = Object.assign({}, it, { qty: C.num(it.qty) - n });
      dest.items = (dest.items || []).concat(moved); dest.status = 'in'; if (dest.done === undefined) dest.done = true;
      from.at = dest.at = Date.now();
      S.moveItem = null;
      // one change for both people, so the bill never shows the item twice or nowhere; works after the order is placed too
      if (await guardOk(S.store.patchCart(S.gid, c.id, { ['members.' + M.k]: from, ['members.' + to]: dest }))) {
        toast(t('moveItemDone', { item: it.name, a: from.name || (ppl[M.k] || {}).name || '', b: dest.name || (ppl[to] || {}).name || '' }));
      }
    },
    swapOpen: el => {
      const c = curCart(); if (!c) return;
      const k = el.dataset.key, idx = Number(el.dataset.idx);
      S.swap = S.swap && S.swap.key === k && S.swap.idx === idx ? null : { cid: c.id, key: k, idx };
      render(true);
      setTimeout(() => { const b = document.querySelector('.swap-box input'); if (b) b.focus({ preventScroll: true }); }, 50);
    },
    swapClose: () => { S.swap = null; render(true); },
    xferOpen: el => { const c = curCart(); if (!c) return; const k = el.dataset.key; S.xfer = S.xfer && S.xfer.key === k ? null : { cid: c.id, key: k }; S.swap = null; render(true); },
    xferClose: () => { S.xfer = null; render(true); },
    xferTo: el => { const c = curCart(); if (!c || !S.xfer) return; xferOrder(c, S.xfer.key, el.dataset.to); },
    swapQty: el => {
      const c = curCart(), W = S.swap; if (!c || !W || billed(c) || !isHost(c)) return;
      const m = JSON.parse(JSON.stringify((c.members || {})[W.key] || {})), it = (m.items || [])[W.idx]; if (!it) return;
      it.qty = Math.max(1, C.num(it.qty || 1) + C.num(el.dataset.d));
      saveMember(c, W.key, m);
    },
    swapTo: el => {
      const c = curCart(), W = S.swap; if (!c || !W || billed(c) || !isHost(c)) return;
      const mi = (c.menu || []).find(x => x.id === el.dataset.id); if (!mi) return;
      const m = JSON.parse(JSON.stringify((c.members || {})[W.key] || {})), it = (m.items || [])[W.idx]; if (!it) return;
      const was = it.name;
      m.items[W.idx] = { id: rid(8), menuId: mi.id, name: mi.name, price: mi.price, qty: C.num(it.qty || 1), note: it.note || '' };
      S.swap = null;
      saveMember(c, W.key, m);
      toast(t('swapDone', { a: was, b: mi.name, name: m.name || (people(c)[W.key] || {}).name || '' }));
    },
    rmItem: el => {
      const c = curCart(); if (!c || billed(c) || !isHost(c)) return;
      const k = el.dataset.key, idx = Number(el.dataset.idx), ck = 'rmi_' + k + '_' + idx;
      if (S.confirmKey !== ck) { S.confirmKey = ck; return render(true); }
      S.confirmKey = null;
      const m = JSON.parse(JSON.stringify((c.members || {})[k] || {}));
      const it = (m.items || [])[idx]; if (!it) return render(true);
      m.items.splice(idx, 1);
      saveMember(c, k, m);
      toast(t('rmItemDone', { item: it.name, name: m.name || (people(c)[k] || {}).name || '' }));
    },
    removeFromOrder: async el => {
      const c = curCart(), k = el.dataset.key, rk = 'rmo_' + k;
      if (!c || billed(c)) return;
      if (S.confirmKey !== rk) { S.confirmKey = rk; return render(true); }
      S.confirmKey = null;
      const p = people(c)[k] || {};
      const rosterEntry = (S.group.roster || {})[k];
      const groupMember = (S.group.memberUids || []).includes(k);
      if (!groupMember) {
        await guardOk(S.store.patchCart(S.gid, c.id, { ['members.' + k]: undefined }));
        if (rosterEntry && rosterEntry.guest) await guardOk(S.store.patchGroup(S.gid, { ['roster.' + k]: undefined }));
      } else {
        await guardOk(S.store.patchCart(S.gid, c.id, { ['members.' + k]: Object.assign({}, (c.members || {})[k] || {}, { status: 'out', items: [], done: true }) }));
      }
      if (S.actFor === k) S.actFor = null;
      toast(t('rmDone', { name: p.name || '' }));
    },
    oaMode: el => { S.oaMode = el.dataset.m; if (el.dataset.m !== 'hand') S.addPick = null; render(true); },
    orderAdd: el => {
      const c = curCart(); if (!c) return;
      const { key, name, phone } = el.dataset;
      addToOrder(c, name, phone, el.dataset.in ? key : null);
      render(true);   // added to the list only — he orders for himself; the host reminds him (🔔 on his name)
      toast(t('personAddedRemind', { name }));
    },
    addKnown: async el => {
      const { key, name, phone, acc } = el.dataset;
      el.disabled = true;
      const res = await addPersonQuiet(name, phone, key, !!acc);
      if (res) {
        toast(res === 'member' ? t('addedMember', { name }) : t('addedInvited', { name }));
        if (res !== 'member' && phone) { const msg = t('msgGroupInviteTo', { name, g: S.group.name, link: groupLink(S.gid) }); const w = window.open(waLink(phone, msg), '_blank', 'noopener'); if (!w) location.href = waLink(phone, msg); }
      }
    },
    pickContacts: async el => {
      let picked = [];
      try { picked = await navigator.contacts.select(['name', 'tel'], { multiple: true }); } catch (e) { return toast(t('addPhoneFailed'), 'warn'); }
      if (!picked || !picked.length) return;
      if (el && el.dataset.to === 'quick') {
        const rows = (await contactRows(picked)).filter(r => r.phone);
        if (!rows.length) return toast(t('addPhoneNone'), 'warn');
        const { n, dup } = await qkAddPeople(rows);
        return toast(n ? t('oaAddedMany', { n }) : dup ? t('qkDup') : t('addPhoneNone'), n ? undefined : 'warn');
      }
      if (el && el.dataset.to === 'adm') {   // site admin: add from the phone's contacts
        const rows = (await contactRows(picked)).filter(r => r.phone);
        if (!rows.length) return toast(t('addPhoneNone'), 'warn');
        const f = document.querySelector('form[data-submit="admAddPerson"]');
        if (rows.length === 1 && f) { f.name.value = rows[0].name; f.phone.value = localPhone(rows[0].phone); return toast(t('admContactFilled')); }
        return admAddMany(rows, f ? f.gid.value : S.gid);
      }
      const oc = el && el.dataset.to === 'order' ? curCart() : null;
      const here = new Set(Object.entries(oc ? people(oc) : people(null)).filter(([k]) => !oc || (oc.members && oc.members[k] && oc.members[k].status !== 'out')).map(([, p]) => p.phone && C.normPhone(p.phone)).filter(Boolean));
      const rows = (await contactRows(picked)).map(r => ({ name: r.name || localPhone(r.phone), phone: r.phone }))
        .filter(r => r.name && !(r.phone && here.has(r.phone)));
      if (!rows.length) return toast(t('addPhoneNone'), 'warn');
      // one person: fill the form so WhatsApp can open on their chat; several: add them all, each gets a WhatsApp button
      if (el && el.dataset.to === 'order') {
        const c = curCart(); if (!c) return;
        if (rows.length === 1) { S.addPick = { name: rows[0].name, phone: localPhone(rows[0].phone) }; S.oaMode = 'hand'; render(true); return; }
        for (const r of rows) addToOrder(c, r.name, r.phone);
        return toast(t('oaAddedMany', { n: rows.length }));
      }
      if (rows.length === 1) { S.addPick = { name: rows[0].name, phone: localPhone(rows[0].phone) }; S.addMode = 'hand'; render(true); return; }
      const patch = {};
      for (const r of rows) patch['roster.g_' + rid(8)] = { name: r.name, phone: r.phone ? localPhone(r.phone) : '', guest: true, joinedAt: Date.now() };
      if (await guardOk(S.store.patchGroup(S.gid, patch))) toast(t('addedMany', { n: rows.length }));
    },
    gTab: el => { S.gTab = el.dataset.t; render(true); window.scrollTo(0, 0); },
    openGroup: el => { const id = el.dataset.id; if (id !== S.gid) setGroup(id, true); go('group'); },
    gMore: () => { S.gMore = true; render(true); },
    gDeleteCancel: () => { S.confirmKey = null; render(true); },
    gDelete: async el => {
      const gid = el.dataset.id, ck = 'gDel_' + gid;
      if (S.confirmKey !== ck) { S.confirmKey = ck; return render(true); }
      S.confirmKey = null;
      const name = (gid === S.gid && S.group && S.group.name) || '';
      if (!(await guardOk(S.store.deleteGroup(gid)))) return;
      toast(t('gDeleted', { g: name }));
      if (S.route.name === 'admin') { loadAdmin(); return; }
      const next = (S.groups || []).find(x => x.id !== gid && !x.deletedAt);
      if (next) setGroup(next.id, true); else { S.gid = null; S.group = null; LS.del('tarweeqa.gid'); }
      go('home');
    },
    gRestore: async el => {
      if (!(await guardOk(S.store.restoreGroup(el.dataset.id)))) return;
      toast(t('gRestored')); loadAdmin();
    },
    delGuest: el => guard(S.store.patchGroup(S.gid, { ['roster.' + el.dataset.key]: undefined })),
    toggleAdmin: el => {
      const ids = new Set(S.group.adminIds || []);
      if (ids.has(el.dataset.key)) ids.delete(el.dataset.key); else ids.add(el.dataset.key);
      guard(S.store.patchGroup(S.gid, { adminIds: Array.from(ids) }));
    },

    resetDemo: () => {
      if (S.confirmKey !== 'reset') { S.confirmKey = 'reset'; return render(true); }
      S.store.seed(S.lang); S.profile = S.store.profile(); setGroup('demo-g1', true);
      go('cart', { id: 'demo-c1', tab: 'mine' });
    }
  };

  /* ---------- menu from screenshots (on-device text recognition, free) ---------- */
  function loadScript(src) {
    return new Promise((res, rej) => {
      if (window.Tesseract) return res();
      const sc = document.createElement('script'); sc.src = src; sc.onload = res; sc.onerror = () => rej(new Error('load ' + src));
      document.head.appendChild(sc);
    });
  }
  // keep dark text, drop photos and coloured badges, so the reader sees clean black-on-white text
  /* Big solid blocks (dish photos, banners with pictures) next to the item names confuse the reader.
     Find them on a coarse grid: cells that are mostly not-white, joined into blocks that are big and dense, but not full width. */
  function photoMask(a, w, h, dark) {
    const cs = 16, gw = Math.ceil(w / cs), gh = Math.ceil(h / cs);
    const busy = new Uint8Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      let n = 0, on = 0;
      for (let y = gy * cs; y < Math.min(h, gy * cs + cs); y += 2) for (let x = gx * cs; x < Math.min(w, gx * cs + cs); x += 2) {
        const i = (y * w + x) * 4; let r = a[i], g = a[i + 1], b = a[i + 2];
        if (dark) { r = 255 - r; g = 255 - g; b = 255 - b; }
        n++; if ((r + g + b) / 3 < 225 || Math.max(r, g, b) - Math.min(r, g, b) > 40) on++;
      }
      busy[gy * gw + gx] = on / n > 0.72 ? 1 : 0;
    }
    const cut = new Uint8Array(gw * gh), seen = new Uint8Array(gw * gh), stack = [];
    for (let s0 = 0; s0 < busy.length; s0++) {
      if (!busy[s0] || seen[s0]) continue;
      let x0 = gw, y0 = gh, x1 = 0, y1 = 0, count = 0; stack.push(s0); seen[s0] = 1;
      while (stack.length) {
        const k = stack.pop(), x = k % gw, y = (k / gw) | 0; count++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const q = ny * gw + nx; if (busy[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
        }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw * cs >= w * 0.12 && bh * cs >= 70 && bw * cs <= w * 0.75 && count / (bw * bh) >= 0.45) {
        for (let y = Math.max(0, y0 - 1); y <= Math.min(gh - 1, y1 + 1); y++) for (let x = Math.max(0, x0 - 1); x <= Math.min(gw - 1, x1 + 1); x++) cut[y * gw + x] = 1;
      }
    }
    return { at: p => cut[(((p / w) | 0) / cs | 0) * gw + ((p % w) / cs | 0)] };
  }
  // how much a screenshot is enlarged for reading: small ones (long "scroll" captures are saved only ~360 px wide)
  // go to ~1440 px wide — the reader needs letters about 30 px tall to tell names, descriptions and prices apart
  const ocrScale = w => w < 1200 ? Math.min(4, 1440 / w) : (w > 1600 ? 1600 / w : 1);
  async function cleanImage(file, crop) {
    const url = file._url || (file._url = URL.createObjectURL(file));
    const img = new Image(); img.src = url; await img.decode();
    const cy = crop ? crop.y : 0, ch = crop ? Math.min(crop.h, img.naturalHeight - crop.y) : img.naturalHeight;
    let w = img.naturalWidth, h = ch;
    let scale = ocrScale(w);
    // phones refuse very large drawings (iPhone: ~16 million pixels); long screenshots are read in slices (ocrRead), this is the last guard
    const maxPx = (CFG && CFG.ocrMaxPixels) || 16e6;
    if (w * h * scale * scale > maxPx) scale = Math.sqrt(maxPx / (w * h));
    w = Math.round(w * scale); h = Math.round(h * scale);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.drawImage(img, 0, cy, img.naturalWidth, ch, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h), a = d.data;
    const orig = new Uint8ClampedArray(a);
    // dark-mode screenshots: invert first so text is dark
    let sum = 0; for (let i = 0; i < a.length; i += 400) sum += a[i] + a[i + 1] + a[i + 2];
    const dark = sum / (a.length / 400) / 3 < 110;
    const photo = photoMask(a, w, h, dark);
    for (let i = 0; i < a.length; i += 4) {
      if (photo.at(i >> 2)) { a[i] = a[i + 1] = a[i + 2] = 255; continue; }   // food photos and buttons: blank, so their noise is not read as text
      let r = a[i], g = a[i + 1], b = a[i + 2];
      if (dark) { r = 255 - r; g = 255 - g; b = 255 - b; }
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const lum = (r + g + b) / 3;
      // coloured areas (photos, badges, highlighter): keep only really dark strokes, so text on a coloured background survives
      const v = (mx - mn > 38) ? (lum < 100 ? 0 : 255) : (lum < 170 ? 0 : 255);
      a[i] = a[i + 1] = a[i + 2] = v;
    }
    x.putImageData(d, 0, 0);
    /* how dark a line's ink is: item names are bold black, descriptions are gray.
       Average of the darkest pixels inside the line's box (0 = black, 255 = white). */
    const ink = (x0, y0, x1, y1) => {
      const hist = new Uint32Array(256); let n = 0;
      for (let yy = Math.max(0, y0); yy < Math.min(h, y1); yy++) for (let xx = Math.max(0, x0); xx < Math.min(w, x1); xx++) {
        const i = (yy * w + xx) * 4; let l = (orig[i] + orig[i + 1] + orig[i + 2]) / 3; if (dark) l = 255 - l;
        hist[l | 0]++; n++;
      }
      const want = Math.max(1, n * 0.04); let got = 0, sum = 0;
      for (let v = 0; v < 256 && got < want; v++) { const k = Math.min(hist[v], want - got); got += k; sum += k * v; }
      return got ? sum / got : 255;
    };
    return { canvas: c, url, ink, scale, img };
  }
  async function ocrWorkers(status) {
    const base = CFG.ocrPath || 'ocr/';
    if (!S.ocrAr) {
      status(t('shotsLoading'));
      await loadScript(base + 'tesseract.min.js');
      const opts = { workerPath: base + 'worker.min.js', corePath: base, langPath: base, gzip: false, workerBlobURL: false };
      S.ocrAr = await window.Tesseract.createWorker(['ara'], 1, opts);
      S.ocrEn = await window.Tesseract.createWorker(['eng'], 1, opts);
    }
    if (!S.ocrNum) {   // prices: a second, digits-only reading of each price line (one line, digits and the decimal point only)
      const opts = { workerPath: base + 'worker.min.js', corePath: base, langPath: base, gzip: false, workerBlobURL: false };
      S.ocrNum = await window.Tesseract.createWorker(['eng'], 1, opts);
      await S.ocrNum.setParameters({ tessedit_char_whitelist: '0123456789.,', tessedit_pageseg_mode: '7' });
    }
  }
  function lineList(data) {
    const out = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      out.push({ text: (l.text || '').trim(), conf: l.confidence || 0, y0: l.bbox.y0, y1: l.bbox.y1, x0: l.bbox.x0, x1: l.bbox.x1, words: (l.words || []).map(w => ({ text: w.text || '', b: w.bbox })) });
    }
    return out;
  }
  /* read screenshots → lines {ar, en}: names from whichever model was surer, digits from English */
  async function ocrRead(files, status) {
    await ocrWorkers(status);
    const lines = [], thumbs = [];
    for (let i = 0; i < files.length; i++) {
      status(t('shotsReading', { i: i + 1, n: files.length }));
      // a long screenshot is read in overlapping slices, each small enough for the phone at full enlargement;
      // a line in the overlap is kept from the slice where its middle is further from the edge
      const first = await cleanImage(files[i], { y: 0, h: 1 });
      const W = first.img.naturalWidth, H = first.img.naturalHeight, sc = ocrScale(W);
      const maxPx = (CFG && CFG.ocrMaxPixels) || 16e6;
      const sliceH = Math.max(200, Math.floor(maxPx / (W * sc * sc)));
      const ov = H > sliceH ? Math.max(60, Math.round(sliceH * 0.08)) : 0;
      const starts = [];
      for (let y = 0; ; y += sliceH - ov) { starts.push(y); if (y + sliceH >= H) break; }
      thumbs.push(first.url);
      for (let k = 0; k < starts.length; k++) {
        const y = starts[k];
        const lo = k ? (y + starts[k - 1] + sliceH) / 2 : -Infinity, hi = k + 1 < starts.length ? (starts[k + 1] + y + sliceH) / 2 : Infinity;
        const part = await readSlice(files[i], { y, h: sliceH });
        lines.push(...part.filter(l => { const mid = y + (l.y0 + l.y1) / 2 / part.scale; return mid >= lo && mid < hi; }));
      }
      lines.push({ sep: true, ar: '', en: '' });
    }
    return { lines, thumbs };
  }
  async function readSlice(file, crop) {
    {
      const { canvas, ink, scale } = await cleanImage(file, crop);
      const lines = [];
      const [ra, re] = await Promise.all([S.ocrAr.recognize(canvas, {}, { blocks: true }), S.ocrEn.recognize(canvas, {}, { blocks: true })]);
      const A = lineList(ra.data), E = lineList(re.data);
      const fileLines = [];
      for (const a of A) {
        let best = null, bestOv = 0;
        for (const e of E) {
          const ov = Math.min(a.y1, e.y1) - Math.max(a.y0, e.y0);
          if (ov > bestOv) { bestOv = ov; best = e; }
        }
        const en = best ? best.text : '';
        const arabic = (a.text.match(/[\u0600-\u06FF]/g) || []).length;
        // English menus: the Arabic model invents letters on Latin text, so trust a confident English reading of real words
        const latinWords = best ? (best.text.match(/[A-Za-z]{3,}/g) || []).length : 0;
        const useAr = arabic >= 3 ? !(best && ((best.conf >= 85 && a.conf < 55) || (latinWords >= 2 && best.conf >= 70 && best.conf > a.conf + 5))) : (arabic > 0 && (!best || a.conf + 8 >= best.conf));
        const line = { ar: useAr ? a.text : en, en, ink: Math.round(ink(a.x0, a.y0, a.x1, a.y1)), h: a.y1 - a.y0, x0: a.x0, x1: a.x1, y0: a.y0, y1: a.y1 };
        // a short line with digits (a price): read just that strip again, digits only — far fewer misread prices
        const letters = (C.latinDigits(a.text).replace(/ج\.?\s?م\.?|جم|جنيه/g, '').match(/[\u0621-\u064A]/g) || []).length;
        if (S.ocrNum && (letters <= 4 || (letters <= 12 && /ج\.?\s?م/.test(a.text))) && /\d/.test(C.latinDigits(a.text) + en)) {
          try {
            // only the number: the word the English reading saw digits in (so «ج.م» is not read as a digit)
            const dw = best && (best.words || []).filter(w => /\d/.test(C.latinDigits(w.text))).sort((p, q) => (/\d[.,]\d/.test(q.text) ? 1 : 0) - (/\d[.,]\d/.test(p.text) ? 1 : 0))[0];
            const box = dw ? dw.b : a;
            const pad = Math.round((a.y1 - a.y0) * 0.25);
            const L = Math.max(0, box.x0 - pad), T = Math.max(0, Math.min(box.y0, a.y0) - pad);
            const r = await S.ocrNum.recognize(canvas, { rectangle: { left: L, top: T, width: Math.min(canvas.width, box.x1 + pad) - L, height: Math.min(canvas.height, Math.max(box.y1, a.y1) + pad) - T } });
            line.num = (r.data.text || '').trim(); line.numWord = !!dw;
          } catch (e) { console.warn(e); }
        }
        fileLines.push(line);
      }
      await rescueNames(fileLines, canvas, ink);
      fileLines.scale = scale;
      return fileLines;
    }
  }
  /* A menu card is name (black) → description (gray) → price. When the reader skipped a name line, there is an empty
     gap above the description: read that strip again on its own and put the line back where it belongs. */
  async function rescueNames(fl, canvas, ink) {
    const words = fl.filter(l => C.menuLinePrice(l) == null && (l.ar.match(/[\u0621-\u064A]/g) || []).length >= 3);
    const split = C.inkSplit(words.map(l => l.ink));
    if (!split || fl.filter(l => C.menuLinePrice(l) != null).length < 3) return;
    const gray = l => C.menuLinePrice(l) == null && l.ink >= split.cut;
    const hs = fl.filter(l => !gray(l) && C.menuLinePrice(l) == null).map(l => l.h).sort((a, b) => a - b);
    const hMid = hs.length ? hs[hs.length >> 1] : 0;
    if (!hMid) return;
    const byY = fl.slice().sort((a, b) => a.y0 - b.y0);
    for (let i = 1; i < byY.length; i++) {
      const g = byY[i], p = byY[i - 1];
      if (!gray(g) || gray(p)) continue;                 // only the first line of a description
      const gap = g.y0 - p.y1;
      if (gap < hMid * 0.8) continue;                    // the name sits right above: nothing missing
      const T = Math.max(0, p.y1 + 2), B = Math.min(canvas.height, g.y0 - 1);
      const L = Math.max(0, Math.min(g.x0, p.x0) - 4), R = Math.min(canvas.width, Math.max(g.x1, p.x1) + 4);
      if (B - T < hMid * 0.6 || R - L < 20) continue;
      try {
        const r = await S.ocrAr.recognize(canvas, { rectangle: { left: L, top: T, width: R - L, height: B - T } }, { blocks: true });
        for (const a of lineList(r.data)) {
          const text = (a.text || '').trim();
          if ((text.match(/[\u0621-\u064A]/g) || []).length < 3) continue;
          const y0 = a.y0 + (a.y0 < T ? T : 0), y1 = a.y1 + (a.y1 < T ? T : 0);   // boxes may come back relative to the strip
          // it sits where a name belongs (right above a description), so it counts as black even if the strip reads lighter
          const nl = { ar: text, en: '', ink: Math.min(Math.round(ink(a.x0, y0, a.x1, y1)), Math.floor(split.cut) - 1), h: y1 - y0, x0: L, x1: R, y0, y1, rescued: true };
          fl.splice(fl.indexOf(g), 0, nl);
        }
      } catch (e) { console.warn(e); }
    }
  }
  // every item and section name already in the app: words to repair misread letters against (ق/ف, ت/ن …)
  function knownNames() {
    const out = [];
    for (const r of [S.draft].concat(S.restaurants || [])) for (const it of (r && r.items) || []) { out.push(it.name); if (it.category) out.push(it.category); }
    return out;
  }
  /* one readable line for the menu parser: the name as read, the price as the English model read it */
  function lineText(l) { const s = lineText0(l); return l.ink != null && l.ink < 60 && s && !/\d[.,]\d{2}/.test(C.latinDigits(s)) ? C.BOLD + s : s; }
  function lineText0(l) {
    const price = (C.latinDigits(l.en).match(/\d{1,5}[.,]\d{2}(?!\d)/g) || []).pop();
    if (!/[؀-ۿ]/.test(l.ar)) return l.ar || l.en;
    if (!price) return l.ar;
    const name = C.latinDigits(l.ar).replace(/\d+(?:[.,]\d+)?/g, '').replace(/(ج\.?\s?م\.?|جم|حم|جنيه|egp)/gi, '').replace(/[\s.،,]+$/, '').trim();
    return (name ? name + ' ' : '') + price + ' ج.م';
  }

  // Put menu items read from screenshots, pasted text or a link into the restaurant; returns how many were new or repriced.
  async function addMenuItems(items, opts) {
    opts = opts || {};
    const files = opts.files || [];
    const status = opts.status || (() => {});
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const at = today.getTime();   // a menu price counts from the start of the day: that day's receipt still wins
    const have = new Set(S.draft.items.map(i => C.normName(i.name) + '|' + i.price));
    let added = 0;
    for (const it of items) {
      const k = C.normName(it.name) + '|' + it.price;
      if (have.has(k)) continue;
      have.add(k);
      const ex = findItem(S.draft.items, it.name);
      if (ex) { if (C.num(ex.price) !== it.price && at >= priceAt(S.draft.name, ex)) { ex.oldPrice = ex.oldPrice || ex.price; ex.price = it.price; ex.at = at; ex.fresh = true; added++; } continue; }
      S.draft.items.push({ id: rid(8), name: it.name, price: it.price, category: it.category, fresh: true, at });
      added++;
    }
    // every item gets a section by itself: the picture's section when it showed one, otherwise by what the item is (فول → «فول»)
    if (added) for (const it of S.draft.items) if (!(it.category || '').trim()) { const c = C.autoCategory(it.name); if (c) it.category = c; }
    const name = S.draft.name;
    if (added && items.length) {
      const menuRec = { kind: 'menu', channel: S.draft._src || 'talabat', items: items.map(i => ({ name: i.name, unit: i.price, qty: 1 })) };
      if (name && S.store.saveReceipt) {
        status(t('rcSaving'));
        if (!opts.reimport && files.length) { try { await S.store.saveReceipt(S.gid, { restName: name, at, parsed: menuRec, image: await shrinkImages(files) }); } catch (e) { console.warn(e); } }
        const keep = finalDraft(S.draft); keep.items = keep.items.map(({ fresh, oldPrice, ...it }) => it); delete keep.priceSource;
        const id = await guard(S.store.saveRestaurant(S.gid, keep));
        if (id) S.draft.id = id;
        loadHistory(name, true); loadReceipts(name);
      } else if (!opts.reimport && files.length) S.pendingMenu = { at, parsed: menuRec, image: await shrinkImages(files) };
    }
    return added;
  }

  async function readScreenshots(files, opts) {
    opts = opts || {};
    if (!files.length || (S.ocr && S.ocr.busy)) return;
    syncDraft();
    const status = msg => { S.ocr.msg = msg; const el = $('#ocr-status'); if (el) { el.hidden = false; el.textContent = msg; } };
    S.ocr = { busy: true, msg: '', thumbs: (S.ocr && S.ocr.thumbs) || [] };
    render(true);
    try {
      const { lines } = await ocrRead(files, status);
      // each screenshot may be a different order: read them one by one (one part per file)
      const parts = [{ fi: 0, lines: [] }];
      for (const l of lines) { if (l.sep) parts.push({ fi: parts.length, lines: [] }); else parts[parts.length - 1].lines.push(l); }
      // a picture is an order receipt only if it reads like one: priced items plus an order number, totals or fees
      const receipts = parts.filter(p => p.lines.length).map(p => Object.assign(C.parseReceipt(p.lines), { fi: p.fi }))
        .filter(r => r.items.some(i => i.unit != null) && (r.orderNo || r.total != null || r.subtotal != null || r.fees.length));
      if (receipts.length) {
        const seenOrders = new Set();
        let updated = 0, added = 0, dup = 0, orders = 0, unsure = 0, older = 0, saved = 0, savedDup = 0;
        const other = [];
        if (!S.draft.name) {   // name the restaurant after the name most of these receipts show
          const counts = {};
          for (const rc of receipts) if (rc.restaurant) counts[rc.restaurant] = (counts[rc.restaurant] || 0) + 1;
          const top = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
          if (top) S.draft.name = top;
        }
        const name = S.draft.name;
        if (name) await loadHistory(name, true);
        receipts.sort((a, b) => rcAt(a) - rcAt(b));   // oldest first: the newest receipt has the last word
        let newest = null;
        for (const rc of receipts) {
          if (rc.orderNo) { if (seenOrders.has(rc.orderNo)) { dup++; continue; } seenOrders.add(rc.orderNo); }
          if (rc.restaurant && name && C.similarity(rc.restaurant, name) < 0.34) { other.push(rc.restaurant); continue; }
          orders++;
          C.inferQty(rc, S.draft.items);
          if (name && S.store.saveReceipt) {
            status(t('rcSaving'));
            try {
              const sv = await S.store.saveReceipt(S.gid, { restName: name, orderNo: rc.orderNo, at: rcAt(rc), parsed: Object.assign(stripRc(rc), { channel: S.draft._src || 'talabat' }), image: await shrinkImages([files[rc.fi]]) });
              if (sv && sv.dup) savedDup++; else saved++;
            } catch (e) { console.warn(e); }
          }
          const res = takeNewest(S.draft.items, rc, name, '');
          updated += res.updated; added += res.added; older += res.older; unsure += res.unsure;
          if (!newest || rcAt(rc) >= rcAt(newest)) newest = rc;
        }
        if (newest && rcAt(newest) >= (S.draft.feesAt || 0)) {
          learnFees(S.draft.fees, newest);
          S.draft.feesAt = rcAt(newest);
        }
        // keep it: the restaurant is saved right away, so a refresh loses nothing
        if (name && S.draft.items.length) {
          const keep = finalDraft(S.draft); keep.items = keep.items.map(({ fresh, oldPrice, ...it }) => it); delete keep.priceSource;
          const id = await guard(S.store.saveRestaurant(S.gid, keep));
          if (id) S.draft.id = id;
          loadHistory(name, true); loadReceipts(name);
        }
        S.ocr.busy = false; S.ocr.error = false;
        S.ocr.msg = t('receiptToMenu2', { o: orders, u: updated, a: added })
          + (saved ? ' ' + t('rcSavedN', { n: saved }) : '') + (savedDup ? ' ' + t('rcDupN', { n: savedDup }) : '')
          + (older ? ' ' + t('rcOlderN', { n: older }) : '')
          + (dup ? ' ' + t('receiptDup', { n: dup }) : '') + (unsure ? ' ' + t('receiptUnsure', { n: unsure }) : '') + (other.length ? ' ' + t('receiptOtherSkipped', { s: Array.from(new Set(other)).join(comma()) }) : '');
      } else {
        // black names / gray descriptions / prices: read by how dark each line is; plain text reading when the picture has no such difference
        const res = C.parseMenuLines(lines, { vocab: knownNames() }) || C.parseMenu(lines.map(lineText).join('\n'), { ocr: true });
        const added = await addMenuItems(res.items, { files, reimport: opts.reimport, status });
        S.ocr.busy = false; S.ocr.error = !added;
        S.ocr.msg = added ? t('shotsDone', { n: added, m: files.length }) + (res.skipped.length ? ' ' + t('skippedLines', { s: res.skipped.slice(0, 6).join(' / ') }) : '') : t('shotsNone') + ' ' + t('tryPaste');
        if (!added && !S.draft.items.length) S.ocr.step = 'paste';
      }
    } catch (e) {
      console.warn(e);
      S.ocr.busy = false; S.ocr.error = true; S.ocr.msg = t('shotsFail') + ' ' + t('tryPaste');
      if (!S.draft.items.length) S.ocr.step = 'paste';
    }
    render(true);
    if (S.ocr && S.ocr.step === 'paste') { const pp = $('#paste-panel'); if (pp) pp.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  }

  /* ---------- menu from the restaurant's links (1st way), then screenshots (2nd), then pasted text (3rd) ---------- */
  /* ================= Menu from Talabat screenshots — the pipeline =================
     1. ordering: the screenshots in scroll order (reorderable); long ones cut into overlapping pieces
     2. a vision model reads each piece into strict JSON (Supabase function «menu-vision»)
     3. the Arabic is cleaned (C.visionClean)
     4–6 (next): stitching & duplicates, flags, review table → one save.
     Until step 6 nothing here is written to the database. */
  // step 1: add pictures. Picked together they are put in the order they were taken (a screenshot's time = its place in the scroll).
  async function vxAdd(files) {
    const videos = files.filter(f => f && /^video\//.test(f.type || ''));
    files = files.filter(f => f && /^image\//.test(f.type || 'image/'));
    if (!files.length && !videos.length) return;
    files.sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0));
    if (!S.vx || S.vx.source !== 'shots' || S.vx.jobId) { vxDrop(); S.vx = { files: [], source: 'shots' }; }   // new pictures: a new import
    S.imp = null;
    for (const f of files) S.vx.files.push({ file: f, url: URL.createObjectURL(f), name: f.name || '' });
    S.vx.result = null;
    render(true); goReview();
    if (!videos.length) return;
    // a screen recording: the pictures are taken from it here, in order — then read like screenshots
    const V = S.vx;
    V.busy = true; V.error = false;
    const say = m => { V.msg = m; const el = $('#vx-status'); if (el) { el.hidden = false; el.textContent = m; } };
    try {
      for (const v of videos) {
        const frames = await videoFrames(v, say);
        for (const f of frames) V.files.push({ file: f, url: URL.createObjectURL(f), name: f.name, fromVideo: true });
      }
      V.busy = false;
      if (!V.files.length) { V.error = true; V.msg = t('vidNone'); return render(true); }
      V.msg = t('vidFrames', { n: V.files.filter(f => f.fromVideo).length });
      render(true);
      return vxRun();   // straight on: nothing to arrange for a recording
    } catch (e) {
      console.warn(e); V.busy = false; V.error = true; V.msg = t('vidFail'); render(true);
    }
  }

  /* A screen recording of the menu being scrolled → a few sharp pictures that cover all of it.
     Every ~¼ s a small grey copy of the frame is taken; how far the page moved between two frames is measured by
     sliding one over the other (the bands that don't move — status bar, header, basket bar — are left out).
     A picture is kept each time the page has moved about half a screen (so neighbours overlap by about half),
     choosing in that window the frame that moved least (sharpest, no motion blur). */
  async function videoFrames(file, say) {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    v.setAttribute('playsinline', ''); v.setAttribute('muted', ''); try { v.load(); } catch (e) { }   // iPhone: start loading before the first jump
    await new Promise((ok, bad) => { v.onloadedmetadata = ok; v.onerror = () => bad(new Error('video')); setTimeout(() => bad(new Error('video timeout')), 20000); });
    if (!isFinite(v.duration) || v.duration <= 0) {   // some recordings only know their length after a jump to the end
      v.currentTime = 1e7; await new Promise(ok => { v.onseeked = ok; setTimeout(ok, 3000); });
    }
    const D = v.duration, W = v.videoWidth, H = v.videoHeight;
    if (!D || !W || !H) throw new Error('video size');
    const seek = tm => new Promise(ok => { const done = () => { v.removeEventListener('seeked', done); ok(); }; v.addEventListener('seeked', done); v.currentTime = Math.min(tm, Math.max(0, D - 0.05)); setTimeout(done, 4000); });
    // 1) small grey copies
    const tw = 72, th = Math.max(80, Math.round(tw * H / W));
    const sc = document.createElement('canvas'); sc.width = tw; sc.height = th;
    const sx = sc.getContext('2d', { willReadFrequently: true });
    const step = D > 90 ? D / 360 : 0.25;
    const thumbs = [];
    for (let tm = 0.05; tm < D; tm += step) {
      await seek(tm);
      sx.drawImage(v, 0, 0, tw, th);
      const px = sx.getImageData(0, 0, tw, th).data, g = new Float32Array(tw * th);
      for (let k = 0; k < g.length; k++) g[k] = px[k * 4] * 0.3 + px[k * 4 + 1] * 0.59 + px[k * 4 + 2] * 0.11;
      thumbs.push({ tm, g });
      say(t('vidScan', { p: Math.min(99, Math.round(tm / D * 100)) }));
    }
    // 2) how far the page moved between neighbouring copies (rows; + = scrolled down)
    const top = Math.round(th * 0.16), bot = Math.round(th * 0.88);   // the part of the screen that scrolls
    const shiftOf = (a, b) => {
      let best = 0, bestErr = Infinity;
      const maxS = Math.round((bot - top) * 0.75);
      for (let s = -Math.round((bot - top) * 0.3); s <= maxS; s++) {
        let err = 0, n = 0;
        for (let y = Math.max(top, top - s); y < Math.min(bot, bot - s); y += 1) {
          const ra = (y + s) * tw, rb = y * tw;
          for (let x = 4; x < tw - 4; x += 2) { err += Math.abs(a[ra + x] - b[rb + x]); n++; }
        }
        if (n < tw * 6) continue;
        err /= n;
        if (err < bestErr - 0.01 || (Math.abs(err - bestErr) < 0.01 && Math.abs(s) < Math.abs(best))) { bestErr = err; best = s; }
      }
      return best;
    };
    const span = bot - top;
    const moves = [0];
    for (let k = 1; k < thumbs.length; k++) moves.push(shiftOf(thumbs[k - 1].g, thumbs[k].g));
    // 3) keep a sharp frame about every half screen of scrolling
    const keep = [0];
    let pos = 0, lastPos = 0, cand = [];
    for (let k = 1; k < thumbs.length; k++) {
      pos += Math.max(0, moves[k]);
      const since = pos - lastPos;
      if (since >= span * 0.4) cand.push({ k, still: Math.abs(moves[k]) + Math.abs(moves[k + 1] || 0), at: pos });
      if (since >= span * 0.6 || (cand.length && k === thumbs.length - 1)) {
        if (!cand.length) cand.push({ k, still: 0, at: pos });
        const pick = cand.reduce((a, b) => b.still < a.still ? b : a);
        keep.push(pick.k); lastPos = pick.at; cand = [];
        // what came after the picked frame counts from there
        let p2 = pick.at; for (let q = pick.k + 1; q <= k; q++) p2 += Math.max(0, moves[q]); pos = p2;
      }
    }
    if (keep[keep.length - 1] !== thumbs.length - 1 && pos - lastPos > span * 0.15) keep.push(thumbs.length - 1);   // the end of the menu
    // nothing seemed to move (estimate failed): one picture a second
    if (keep.length < 2 && D > 2) { keep.length = 0; for (let k = 0; k < thumbs.length; k += Math.max(1, Math.round(1 / step))) keep.push(k); }
    // 4) the kept moments at full size
    const outW = Math.min(W, 1080), outH = Math.round(H * outW / W);
    const c = document.createElement('canvas'); c.width = outW; c.height = outH;
    const x = c.getContext('2d');
    const files = [];
    const list = Array.from(new Set(keep)).sort((a, b) => a - b).slice(0, 48);
    for (const [n, k] of list.entries()) {
      say(t('vidTake', { d: n + 1, n: list.length }));
      await seek(thumbs[k].tm);
      x.drawImage(v, 0, 0, outW, outH);
      const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.88));
      files.push(new File([blob], 'video-' + String(n + 1).padStart(2, '0') + '.jpg', { type: 'image/jpeg', lastModified: Date.now() + n }));
    }
    URL.revokeObjectURL(url);
    return files;
  }
  function vxMove(i, d) {
    const V = S.vx; if (!V || V.busy) return;
    const j = i + d; if (j < 0 || j >= V.files.length) return;
    [V.files[i], V.files[j]] = [V.files[j], V.files[i]];
    V.result = null; render(true);
  }
  // a screenshot → pieces a vision model can read: about 1.6 × as tall as wide, 30% overlap, small pictures enlarged ×3
  async function vxPieces(file) {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.src = url; await img.decode();
    const W = img.naturalWidth, H = img.naturalHeight;
    const outW = Math.round(W < 900 ? Math.min(1080, W * 3) : Math.min(W, 1280)), k = outW / W;
    // a normal phone screenshot (up to ~2.4 × as tall as wide) stays whole; a long one becomes n equal pieces
    const tall = Math.round(W * 1.6), ov = Math.round(W * 0.3);
    const cuts = [];
    if (H <= W * 2.4) cuts.push([0, H]);
    else {
      const n = Math.ceil((H - ov) / (tall - ov)), ph = Math.ceil((H + (n - 1) * ov) / n);
      for (let i = 0; i < n; i++) { const y = Math.min(i * (ph - ov), H - ph); cuts.push([y, ph]); }
    }
    const out = [];
    for (const [y, h] of cuts) {
      const c = document.createElement('canvas'); c.width = outW; c.height = Math.round(h * k);
      const x = c.getContext('2d'); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.drawImage(img, 0, y, W, h, 0, 0, c.width, c.height);
      out.push({ dataUrl: c.toDataURL('image/jpeg', 0.86), y, h, W, H });
    }
    URL.revokeObjectURL(url);
    return out;
  }
  async function vxCall(images) {
    const st = S.store;
    const res = await fetch(st.url + '/functions/v1/menu-vision', {
      method: 'POST',
      headers: { apikey: st.key, Authorization: 'Bearer ' + st.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: st.token, images })
    });
    let d = null; try { d = await res.json(); } catch (e) { }
    return d || { ok: false, reason: 'http' + res.status };
  }
  /* ---------- dish photos: the picture on each menu card, like in the Talabat menu ----------
     The reader says where each card's photo is in its picture (image_box, 0–1000). The review cuts it out of the
     stored import picture (tq_import_image), and «Confirm and save» uploads the cut photos to the public bucket
     (menu-vision, action 'photo'); the menu item keeps only the photo's address. */
  async function photoCall(photos) {
    const st = S.store;
    const res = await fetch(st.url + '/functions/v1/menu-vision', {
      method: 'POST',
      headers: { apikey: st.key, Authorization: 'Bearer ' + st.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: st.token, action: 'photo', gid: S.gid, photos })
    });
    let d = null; try { d = await res.json(); } catch (e) { }
    if (!d || !d.ok) throw new Error((d && d.reason) || 'http' + res.status);
    return d.urls || [];
  }
  const loadImg = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const vxPics = {};
  function vxPiece(jobId, page) {
    const k = jobId + ':' + page;
    if (!vxPics[k]) vxPics[k] = Promise.resolve().then(() => S.store.importImage(jobId, page - 1)).then(d => { if (!d) throw new Error('gone'); return loadImg(d); });
    vxPics[k].catch(() => { delete vxPics[k]; });
    return vxPics[k];
  }
  // cut one dish photo out of its picture: a square around the middle of the box (the cards' photos are square),
  // a hair inside it so no card border or shadow comes along
  async function cropPhoto(jobId, photo, max = 480) {
    const im = await vxPiece(jobId, photo.page);
    const W = im.naturalWidth, H = im.naturalHeight, [y0, x0, y1, x1] = photo.box;
    let sx = x0 / 1000 * W, sy = y0 / 1000 * H; const sw = (x1 - x0) / 1000 * W, sh = (y1 - y0) / 1000 * H;
    let side = Math.min(sw, sh); sx += (sw - side) / 2; sy += (sh - side) / 2;
    const inset = side * 0.03; sx += inset; sy += inset; side -= 2 * inset;
    const out = Math.max(64, Math.round(Math.min(max, side * 2)));
    const c = document.createElement('canvas'); c.width = c.height = out;
    const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.fillStyle = '#fff'; x.fillRect(0, 0, out, out);
    x.drawImage(im, sx, sy, side, side, 0, 0, out, out);
    return c.toDataURL('image/jpeg', 0.85);
  }
  const vxThumbCache = {};
  function vxThumbs() {
    const V = S.vx; if (!V || !V.jobId || !V.review) return;
    document.querySelectorAll('.vx-thumb[data-id]:not(.done)').forEach(el => {
      const it = V.review.find(x => x.id === el.dataset.id); if (!it || !it.photo) return;
      el.classList.add('done');
      const k = V.jobId + JSON.stringify(it.photo);
      (vxThumbCache[k] || (vxThumbCache[k] = cropPhoto(V.jobId, it.photo, 160)))
        .then(u => { el.style.backgroundImage = `url("${u}")`; el.classList.add('on'); })
        .catch(() => { delete vxThumbCache[k]; el.classList.add('none'); });
    });
  }
  /* The reading is a job kept on the server: this device only prepares the pictures and sends them (seconds);
     the server reads them in the background, and any device that opens the restaurant follows the job,
     sees the result, edits the review (kept on the server too) and saves — or picks up where another left off. */
  async function vxRun() {
    const V = S.vx;
    if (!V || V.busy || !V.files.length) return;
    if (!(S.store && S.store.importCreate && S.store.token)) return toast(t('linkNeedsLive'), 'warn');
    syncDraft();
    const restName = (S.draft && S.draft.name || '').trim();
    if (!restName) return toast(t('errRestName'), 'warn');
    V.busy = true; V.result = null; V.review = null; V.error = false; V.msg = t('vxCutting'); render(true);
    const say = m => { V.msg = m; const el = $('#vx-status'); if (el) { el.hidden = false; el.textContent = m; } };
    try {
      // step 1: pieces, in order
      const pieces = [];
      for (let i = 0; i < V.files.length; i++) for (const [j, p] of (await vxPieces(V.files[i].file)).entries()) pieces.push(Object.assign(p, { img: i + 1, part: j + 1 }));
      // the job and its pictures (a few at a time, so a weak connection doesn't fail on one huge upload)
      const job = await S.store.importCreate(S.gid, restName, pieces.length);
      V.jobId = job.id; V.status = 'uploading';
      for (let k = 0; k < pieces.length; k += 3) {
        say(t('jobUploading', { d: Math.min(k + 3, pieces.length), n: pieces.length }));
        let tries = 0;
        for (;;) {
          try { await S.store.importPut(job.id, k, pieces.slice(k, k + 3).map(p => p.dataUrl)); break; }
          catch (e) { if (++tries >= 3) throw e; await new Promise(r => setTimeout(r, 2000 * tries)); }
        }
      }
      // step 2 starts on the server; from here this page can be closed
      const r = await vxStart(pieces.map(p => ({ img: p.img, part: p.part })));
      if (!r.ok) { V.status = 'error'; V.error = true; V.msg = t('vx_' + r.reason) !== 'vx_' + r.reason ? t('vx_' + r.reason) : t('vxFailAll', { r: r.reason }); }
      else { V.status = 'reading'; V.msg = t('jobSent'); toast(t('jobSent')); setTimeout(jobLoad, 800); }
    } catch (e) {
      console.warn(e); V.error = true; V.msg = t('jobUploadFail');
    }
    V.busy = false; render(true);
  }
  async function vxStart(meta) {
    const st = S.store, V = S.vx;
    try {
      const res = await fetch(st.url + '/functions/v1/menu-vision', {
        method: 'POST', headers: { apikey: st.key, Authorization: 'Bearer ' + st.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: st.token, action: 'run', jobId: V.jobId, meta: meta || undefined })
      });
      return (await res.json().catch(() => null)) || { ok: false, reason: 'http' + res.status };
    } catch (e) { return { ok: false, reason: 'net' }; }
  }
  // a job as it stands on the server → what this screen shows (steps 3–5 are worked out here from the model's reading)
  function vxFromJob(job) {
    const old = S.vx && S.vx.jobId === job.id ? S.vx : null;
    const V = { source: 'shots', jobId: job.id, status: job.status, files: old ? old.files : [], busy: false, startedMs: job.startedMs, serverNow: job.now, ms: job.ms, error: job.status === 'error',
      // every device shows the same numbers: they come from the server's clock and the server's count
      offset: job.now - Date.now(), t0: (job.result && job.result.t0) || job.startedMs || job.createdMs, pieces: job.pieces, read: (job.result && job.result.read) || 0 };
    if (job.result && job.result.pages) {
      const vocab = knownNames();
      const pages = job.result.pages.filter(p => !p.pending).map(p => Object.assign({}, p, { items: p.raw ? C.visionClean(p.raw, { vocab }) : [] }));
      V.result = { pages, at: job.ms, provider: job.result.provider, model: job.result.model };
      if (job.status === 'done') {
        if (Array.isArray(job.review)) { V.review = job.review; V.hints = job.hints || []; }
        else { vxBuildReview(V, pages); V.needsPush = true; }   // first device to see the result shares the list
      }
    }
    if (job.status === 'uploading') V.msg = t('jobUploadingElse');
    else if (job.status === 'reading') V.msg = jobMsg(V);
    else if (job.status === 'error') V.msg = t('jobError', { r: String(job.error || '').slice(0, 80) });
    else if (job.status === 'done') {
      const n = V.result ? V.result.pages.reduce((a, p) => a + (p.items || []).length, 0) : 0, f = V.result ? V.result.pages.filter(p => p.error).length : 0;
      V.msg = t('vxDone', { n, p: V.result ? V.result.pages.length : 0 }) + (f ? ' ' + t('vxSomeFailed', { n: f }) : '');
    }
    if (old && old.onlyFlags) V.onlyFlags = true;
    return V;
  }
  // leaving an import on screen (another restaurant opened): local pictures are let go; a server job stays on the server
  function vxDrop() { for (const f of (S.vx && S.vx.files) || []) URL.revokeObjectURL(f.url); clearTimeout(S._jobT); clearTimeout(S._pushT); S.vx = null; }
  // the server's time now, as this device knows it
  const serverNow = V => Date.now() + (V.offset || 0);
  // no word from the server for 3½ minutes (each batch reports when it starts): the reading stopped
  function jobStalled(V) { return V.status === 'reading' && V.startedMs && serverNow(V) - V.startedMs > 3.5 * 60000; }
  function jobMsg(V) {
    if (jobStalled(V)) return t('jobStalled');
    const sec = Math.max(0, Math.floor((serverNow(V) - (V.t0 || V.startedMs || serverNow(V))) / 1000));
    const time = sec >= 60 ? Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') : String(sec);
    return t(sec >= 60 ? 'jobReadingM' : 'jobReading', { s: time, r: V.read || 0, n: V.pieces || '?' });
  }
  // the count goes up every second on every device that has the import open (same server clock → same numbers)
  setInterval(() => {
    const V = S.vx; if (!V || !V.jobId || V.status !== 'reading' || V.busy || S.route.name !== 'restaurant') return;
    const el = $('#vx-status'); if (el) { el.hidden = false; el.textContent = jobMsg(V); }
    if (jobStalled(V) && !document.querySelector('[data-act="vxRetry"]')) render(true);
  }, 1000);
  // the restaurant's import, from the server: on opening the restaurant, while it is being read, and when the page comes back
  async function jobLoad() {
    if (!(S.store && S.store.importGet) || S.route.name !== 'restaurant' || !S.draft || !(S.draft.name || '').trim() || !S.gid) return;
    if (S.vx && (S.vx.busy || (S.vx.source && S.vx.source !== 'shots') || (!S.vx.jobId && S.vx.files.length))) return;   // something local in progress
    let job = null;
    try { job = await S.store.importGet(S.gid, S.draft.name.trim()); } catch (e) { return; }
    if (S.route.name !== 'restaurant') return;
    if (!job) { if (S.vx && S.vx.jobId) { S.vx = null; render(true); } return; }
    if (S.vx && S.vx.jobId === job.id && S.vx.ms === job.ms && S.vx.status === job.status) { S.vx.offset = job.now - Date.now(); jobPoll(); return; }
    if (S.vx && S.vx.jobId === job.id && S.vx.dirty) { vxPush(true); return; }   // this device has edits not sent yet: send them first (they win)
    S.vx = vxFromJob(job);
    render(true);
    if (S.vx.needsPush) { S.vx.needsPush = false; vxPush(true); }
    jobPoll();
  }
  function jobPoll(soon) {
    clearTimeout(S._jobT);
    const V = S.vx;
    if (!V || !V.jobId || !['uploading', 'reading'].includes(V.status) || document.visibilityState === 'hidden') return;
    S._jobT = setTimeout(jobLoad, soon ? 2000 : 3000);
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') jobLoad(); });
  // review edits go to the server (shortly after the last change), so another device continues from them
  function vxPush(now) {
    const V = S.vx; if (!V || !V.jobId || !V.review || V.status !== 'done') return;
    V.dirty = true;
    clearTimeout(S._pushT);
    S._pushT = setTimeout(async () => {
      const W = S.vx; if (!W || W.jobId !== V.jobId) return;
      try {
        const r = await S.store.importReview(W.jobId, W.review, W.hints || [], W.ms);
        if (r && r.stale) { S.vx = vxFromJob(r.job); toast(t('jobOtherDevice')); render(true); return; }
        if (r && r.job) { W.ms = r.job.ms; }
        W.dirty = false;
      } catch (e) { console.warn(e); }
    }, now ? 0 : 800);
  }
  async function vxRetry() {
    const V = S.vx; if (!V || !V.jobId) return;
    V.msg = t('jobRetrying'); V.error = false; render(true);
    const r = await vxStart();
    if (!r.ok) { V.error = true; V.msg = t('vx_' + r.reason) !== 'vx_' + r.reason ? t('vx_' + r.reason) : t('vxFailAll', { r: r.reason }); render(true); return; }
    V.msg = t('jobSent'); render(true); setTimeout(jobLoad, 800);
  }
  // what the pipeline produced so far: the JSON shown and copied
  function vxJson() {
    const R = S.vx && S.vx.result;
    if (!R) return null;
    return { restaurant: (S.draft && S.draft.name) || '', pieces: R.pages.length, provider: (R.pages.find(p => p.provider) || {}).provider || null, model: (R.pages.find(p => p.model) || {}).model || null,
      pages: R.pages.map(p => p.error ? { page: p.page, screenshot: p.img, piece: p.part, error: p.error, detail: p.detail || undefined } : { page: p.page, screenshot: p.img, piece: p.part, items: p.items }),
      order_hints: S.vx.hints || [],
      final: (S.vx.review || []).map(it => ({ category_name: it.category || null, item_name: it.name, description: it.description || null, price: it.price, confidence_score: it.confidence, pages: it.seen, flags: it.flags })) };
  }
  // step 5 again after an edit: flags follow the corrected values
  function vxReflag() {
    const V = S.vx; if (!V || !V.review) return;
    const f = C.visionFlags(V.review.map(it => ({ name: it.name, price: it.price, category: it.category, confidence: it.edited ? 1 : it.confidence, prices: it.edited ? [] : it.prices })));
    V.review.forEach((it, i) => { it.flags = f[i].flags; });
  }
  // step 6: everything confirmed goes into the restaurant's menu in one save
  async function vxSave() {
    const V = S.vx; if (!V || !V.review || V.busy) return;
    syncDraft();
    if (!S.draft.name.trim()) return toast(t('errRestName'), 'warn');
    const list = V.review.filter(it => (it.name || '').trim());
    const noPrice = list.filter(it => !(it.price > 0));
    if (noPrice.length) { toast(t('vxFixPrices', { n: noPrice.length }), 'warn'); const el = document.querySelector('.vx-row.flag-noPrice input'); if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.focus(); } return; }
    // the dish photos: cut out of the stored pictures, uploaded a dozen at a time (a failed one just leaves the item without a photo)
    const urls = {};
    const withPic = V.jobId ? list.filter(it => it.photo) : [];
    if (withPic.length) {
      V.busy = true; V.msg = t('vxPhotos', { d: 0, n: withPic.length }); render(true);
      let done = 0;
      for (let i = 0; i < withPic.length; i += 12) {
        const chunk = withPic.slice(i, i + 12);
        const data = await Promise.all(chunk.map(it => cropPhoto(V.jobId, it.photo).catch(e => { console.warn(e); return null; })));
        const send = chunk.map((it, j) => ({ it, d: data[j] })).filter(x => x.d);
        if (send.length) {
          try { const got = await photoCall(send.map(x => x.d)); send.forEach((x, j) => { if (got[j]) urls[x.it.id] = got[j]; }); }
          catch (e) { console.warn(e); }
        }
        done += chunk.length;
        const el = $('#vx-status'); if (el) { el.hidden = false; el.textContent = t('vxPhotos', { d: done, n: withPic.length }); }
      }
      V.busy = false;
      syncDraft();
    }
    const at = Date.now(); let added = 0, changed = 0, same = 0;
    for (const it of list) {
      const k = C.vKey(it.name);
      const ex = S.draft.items.find(x => C.vKey(x.name) === k || (x.aliases || []).some(a => C.vKey(a) === k));
      if (ex) {
        if (C.num(ex.price) !== it.price) { ex.oldPrice = ex.oldPrice || ex.price; ex.price = it.price; ex.at = at; ex.fresh = true; changed++; } else same++;
        if (it.category) ex.category = it.category;
        if (it.description) ex.desc = it.description;
        if (urls[it.id]) ex.photo = urls[it.id];
      } else {
        S.draft.items.push({ id: rid(8), name: it.name.trim(), price: it.price, category: it.category || '', desc: it.description || undefined, photo: urls[it.id] || undefined, fresh: true, at });
        added++;
      }
    }
    for (const f of V.files) URL.revokeObjectURL(f.url);
    const jobId = V.jobId;
    clearTimeout(S._pushT);
    S.vx = null;
    toast(t('vxSaved', { a: added, c: changed, s: same }));
    await actions.saveRestaurant();
    if (jobId) S.store.importClose(jobId, 'saved').catch(e => console.warn(e));
  }
  /* One place to bring a menu in. Three ways, and every one ends in the same review list (steps 4–6) —
     nothing reaches the menu before «Confirm and save». */
  function importPanel(d) {
    const busy = S.imp && S.imp.busy, step = S.imp && S.imp.step, vxBusy = S.vx && S.vx.busy;
    const link = (S.imp && S.imp.link != null) ? S.imp.link : (menuLinks(d)[0] || '');
    return `<section class="panel import" id="import-panel">
      <p class="label">📥 ${esc(d.items.length ? t('impTitleMore') : t('impTitle'))}</p>
      <p class="muted small-text">${esc(t('impHint'))}</p>
      <div class="imp-way${step === 'link' ? ' nudge' : ''}">
        <p class="imp-h">1. 🔗 ${esc(t('impLink'))}</p>
        <div class="link-row"><input type="url" id="imp-link" dir="ltr" inputmode="url" placeholder="https://www.talabat.com/…" value="${esc(link)}" data-input="vx" data-change="impLinkSet" autocomplete="off">
        <button class="${step === 'shots' ? 'secondary' : 'primary'} small${busy ? ' busy' : ''}" data-act="linkImport"${busy || vxBusy ? ' disabled' : ''}>${esc(busy ? t('linkBusy') : t('impLinkBtn'))}</button></div>
        <small class="muted">${esc(t('impLinkHint'))}</small>
      </div>
      <div class="imp-way${step === 'shots' ? ' nudge' : ''}" id="imp-shots">
        <p class="imp-h">2. 📸 ${esc(t('impShots'))}</p>
        <label class="${step === 'shots' || !link ? 'primary' : 'secondary'} block file-btn${vxBusy ? ' busy' : ''}"><input type="file" accept="video/*,image/*" multiple data-change="vxPick">${esc(S.vx && S.vx.source === 'shots' ? t('vxMore') : t('vidPick'))}</label>
        <ol class="steps-mini"><li>${esc(t('vidStep1'))}</li><li>${esc(t('vidStep2'))}</li><li>${esc(t('vidStep3'))}</li></ol>
        <small class="muted">${esc(t('vidHint'))}</small>
      </div>
      <details class="imp-way${step === 'paste' ? ' nudge' : ''}" id="paste-panel"${step === 'paste' ? ' open' : ''}>
        <summary class="imp-h">3. 📋 ${esc(t('impPaste'))}</summary>
        <ol class="steps-mini"><li>${esc(t('pasteStep1'))}</li><li>${esc(t('pasteStep2'))}</li><li>${esc(t('pasteStep3'))}</li></ol>
        <p class="muted small-text">${esc(t('pasteHint'))}</p>
        <textarea id="paste-menu" rows="7" placeholder="${esc(t('pastePh'))}"></textarea>
        <button class="secondary" data-act="parseMenu">${esc(t('impPasteBtn'))}</button>
      </details>
      ${!d.items.length ? `<button class="ghost block" data-act="manualMenu">✍️ ${esc(t('manualMenu'))}</button>` : ''}
      <p class="ocr-status small-text${S.imp && S.imp.error ? ' err' : ''}" id="imp-status"${S.imp && S.imp.msg ? '' : ' hidden'}>${esc(S.imp ? S.imp.msg : '')}</p>
    </section>`;
  }
  // items from a link or pasted text → the same review list as screenshots (one "page")
  function vxFromItems(items, source, label, conf) {
    const raw = items.map(i => ({ category_name: i.category || null, item_name: i.name, description: i.description || null, price: i.price, confidence_score: conf }));
    const pages = [{ page: 1, img: 1, part: 1, items: C.visionClean(raw, { vocab: knownNames() }) }];
    for (const f of (S.vx && S.vx.files) || []) URL.revokeObjectURL(f.url);
    S.vx = { files: [], source, sourceLabel: label, msg: '', result: { pages, at: Date.now() } };
    vxBuildReview(S.vx, pages);
    S.vx.msg = t('impReadyReview', { n: S.vx.review.length, s: label });
  }
  function vxBuildReview(V, pages) {
    const st = C.visionStitch(pages.filter(p => !p.error));
    V.hints = st.hints;
    V.review = C.visionFlags(st.items).map(it => ({ id: rid(6), name: it.name, price: it.price, category: it.category || '', guessed: it.how === 'guessed', description: it.description || '', confidence: it.confidence, prices: it.prices, seen: it.seen.map(x => x.page), flags: it.flags, photo: it.photo || null }));
  }
  function goReview() { setTimeout(() => { const el = $('#vx-panel'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 60); }
  // step 6: the review — sections in menu order, each row editable (name, price, section) or removable; flagged rows in warning colour
  function vxReview(V) {
    const items = V.review;
    const flagged = items.filter(it => it.flags.length).length;
    const secs = [];
    for (const it of items) { const c = it.category || ''; if (!secs.includes(c)) secs.push(c); }
    const allSecs = Array.from(new Set(secs.filter(Boolean).concat((S.draft.items || []).map(i => i.category).filter(Boolean))));
    const hints = (V.hints || []).map(h => `<li>${esc(h.next ? t('vxHintNext', { a: h.after, b: h.before }) : t('vxHintBefore', { a: h.before, b: h.after }))}</li>`).join('');
    const row = it => `<div class="vx-row${it.flags.length ? ' flagged' : ''}${it.flags.map(f => ' flag-' + f).join('')}${it.photo && V.jobId ? ' has-pic' : ''}">
        ${it.photo && V.jobId ? `<span class="vx-pic"><span class="vx-thumb" data-id="${it.id}" role="img" aria-label="${esc(t('itemPhoto'))}"></span><button class="vx-nopic" data-act="vxNoPhoto" data-id="${it.id}" aria-label="${esc(t('photoRemove'))}" title="${esc(t('photoRemove'))}">✕</button></span>` : ''}
        <div class="vx-fields">
          <input type="text" value="${esc(it.name)}" data-change="vxEdit" data-input="vx" data-id="${it.id}" data-f="name" aria-label="${esc(t('itemName'))}">
          <input type="text" inputmode="decimal" class="tnum vx-price" value="${it.price == null ? '' : esc(String(it.price))}" placeholder="${esc(t('price'))}" data-change="vxEdit" data-input="vx" data-id="${it.id}" data-f="price" aria-label="${esc(t('price'))}">
          <button class="ghost small" data-act="vxDelRow" data-id="${it.id}" aria-label="${esc(t('delete'))}">✕</button>
        </div>
        <div class="vx-meta">
          <label class="vx-cat">${esc(t('category'))}: <input type="text" list="vx-secs" value="${esc(it.category)}" placeholder="${esc(t('otherCat'))}" data-change="vxEdit" data-input="vx" data-id="${it.id}" data-f="category">${it.guessed && it.category ? `<span class="muted"> ${esc(t('vxAuto'))}</span>` : ''}</label>
          ${it.description ? `<small class="muted">${esc(it.description)}</small>` : ''}
          ${it.flags.length ? `<ul class="vx-flags">${it.flags.map(f => `<li>⚠ ${esc(t('vxf_' + f, { p: (it.prices || []).join(' / ') }))}</li>`).join('')}</ul>` : ''}
        </div>
      </div>`;
    const shown = V.onlyFlags ? items.filter(it => it.flags.length) : items;
    return `<div class="vx-review">
      <p class="vx-sum"><b>${esc(t('vxReviewSum', { n: items.length, f: flagged }))}</b></p>
      ${hints ? `<ul class="vx-hints">${hints}</ul>` : ''}
      <p class="muted small-text">${esc(t('vxReviewHint'))}</p>
      ${flagged ? `<button class="ghost small" data-act="vxOnlyFlags">${esc(V.onlyFlags ? t('vxShowAll') : t('vxShowFlags', { n: flagged }))}</button>` : ''}
      <datalist id="vx-secs">${allSecs.map(c => `<option value="${esc(c)}">`).join('')}</datalist>
      ${secs.map(c => { const rows = shown.filter(it => (it.category || '') === c); return rows.length ? `<section class="vx-sec"><h4>${esc(c || t('otherCat'))} <span class="muted">(${rows.length})</span></h4>${rows.map(row).join('')}</section>` : ''; }).join('')}
      <div class="btn-row sticky-save"><button class="primary" data-act="vxSave">${esc(t('vxSaveBtn', { n: items.length }))}</button></div>
    </div>`;
  }
  function vxPanel() {
    const V = S.vx, busy = V && V.busy;
    if (!V) return '';
    if (V.source && V.source !== 'shots') return `<section class="panel vx" id="vx-panel">
        <p class="label">📋 ${esc(t('impReviewTitle', { s: V.sourceLabel || '' }))}</p>
        <p class="ocr-status small-text" id="vx-status"${V.msg ? '' : ' hidden'}>${esc(V.msg || '')}</p>
        ${V.review ? vxReview(V) : ''}
        <div class="btn-row"><button class="ghost" data-act="vxCancel">${esc(t('cancel'))}</button></div>
        <details class="vx-json"><summary>JSON</summary><button class="secondary small" data-act="vxCopy">${esc(t('vxCopyJson'))}</button><pre dir="ltr">${esc(JSON.stringify(vxJson(), null, 2))}</pre></details>
      </section>`;
    const R = V.result;
    const rows = R ? R.pages.map(p => p.error
      ? `<tr class="vx-err"><td>${p.page}</td><td colspan="4">${esc(t('vxPageFailed', { r: p.error }))}</td></tr>`
      : (p.items || []).map((it, k) => `<tr${it.confidence_score < 0.85 || it.price == null ? ' class="vx-low"' : ''}><td>${k ? '' : p.page}</td><td>${esc(it.category_name || '—')}</td><td><b>${esc(it.item_name)}</b>${it.description ? `<br><small class="muted">${esc(it.description)}</small>` : ''}</td><td class="tnum">${it.price == null ? '—' : esc(C.fmtMoney(it.price))}</td><td class="tnum">${Math.round(it.confidence_score * 100)}%</td></tr>`).join('') || `<tr><td>${p.page}</td><td colspan="4" class="muted">${esc(t('vxNoItems'))}</td></tr>`).join('') : '';
    return `<section class="panel vx" id="vx-panel">
        <p class="label">📸 ${esc(t('vxTitle'))}</p>
        <p class="muted small-text">${esc(t('vxOrderHint'))}</p>
        ${V.jobId && ['uploading', 'reading'].includes(V.status) && !V.busy ? `<p class="job-live"><span class="dot-pulse"></span>${esc(t('jobBg'))}</p>` : ''}
        ${V.jobId && (V.status === 'error' || jobStalled(V)) && !V.busy ? `<button class="primary block" data-act="vxRetry">${esc(t('jobRetry'))}</button>` : ''}
        ${V.files.length ? `<ol class="vx-files">${V.files.map((f, i) => `<li><img src="${esc(f.url)}" alt=""><span class="vx-n">${i + 1}</span>
          <span class="vx-btns"><button class="ghost small" data-act="vxUp" data-i="${i}"${i === 0 || busy ? ' disabled' : ''} aria-label="${esc(t('vxUp'))}">${S.lang === 'ar' ? '▶' : '◀'}</button><button class="ghost small" data-act="vxDown" data-i="${i}"${i === V.files.length - 1 || busy ? ' disabled' : ''} aria-label="${esc(t('vxDown'))}">${S.lang === 'ar' ? '◀' : '▶'}</button><button class="ghost small" data-act="vxDel" data-i="${i}"${busy ? ' disabled' : ''} aria-label="${esc(t('delete'))}">✕</button></span></li>`).join('')}</ol>` : ''}
        <div class="btn-row">
          ${V.files.length && !(V.jobId && ['uploading', 'reading'].includes(V.status)) ? `<button class="primary" data-act="vxRun"${busy ? ' disabled' : ''}>${esc(busy ? t('vxBusy') : R ? t('vxAgain') : t('vxRun'))}</button>` : ''}
          <label class="secondary file-btn${busy ? ' busy' : ''}"><input type="file" accept="video/*,image/*" multiple data-change="vxPick">${esc(t('vxMore'))}</label>
          <button class="ghost" data-act="vxCancel"${busy ? ' disabled' : ''}>${esc(t('cancel'))}</button>
        </div>
        <p class="ocr-status small-text${V.error ? ' err' : ''}" id="vx-status"${V.msg ? '' : ' hidden'}>${esc(V.msg || '')}</p>
        ${R && V.review ? vxReview(V) : ''}
        ${R ? `<details class="vx-pages"><summary>${esc(t('vxByPage'))}</summary>
        <div class="vx-table-wrap"><table class="vx-table"><thead><tr><th>${esc(t('vxPage'))}</th><th>${esc(t('category'))}</th><th>${esc(t('itemName'))}</th><th>${esc(t('price'))}</th><th>${esc(t('vxConf'))}</th></tr></thead><tbody>${rows}</tbody></table></div></details>
        <details class="vx-json"><summary>JSON</summary><button class="secondary small" data-act="vxCopy">${esc(t('vxCopyJson'))}</button><pre dir="ltr">${esc(JSON.stringify(vxJson(), null, 2))}</pre></details>` : ''}
      </section>`;
  }

  async function menuFetch(url, image) {
    const st = S.store;
    if (!st || !st.url || !st.key || !st.token) throw new Error('demo');
    const res = await fetch(st.url + '/functions/v1/menu-fetch', {
      method: 'POST',
      headers: { apikey: st.key, Authorization: 'Bearer ' + st.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: st.token, url, image: !!image })
    });
    let d = null; try { d = await res.json(); } catch (e) { }
    return d || { kind: 'fail', reason: 'http' + res.status };
  }
  async function dataUrlFile(dataUrl, name) { const b = await (await fetch(dataUrl)).blob(); return new File([b], name, { type: b.type || 'image/jpeg' }); }
  async function importFromLinks() {
    if ((S.imp && S.imp.busy) || (S.vx && S.vx.busy)) return;
    syncDraft();
    const inp = $('#imp-link');
    const typed = cleanUrl(inp ? inp.value : '');
    if (inp && inp.value.trim() && !typed) { S.imp = { msg: t('badLink'), error: true, link: inp.value.trim() }; return render(true); }
    const links = Array.from(new Set([typed].concat(menuLinks(S.draft)).filter(Boolean)));
    if (!links.length) { S.imp = { msg: t('impLinkEmpty'), error: true }; render(true); const el = $('#imp-link'); if (el) el.focus(); return; }
    if (!(S.store && S.store.url && S.store.token)) return toast(t('linkNeedsLive'), 'warn');
    // a link typed here is kept with the restaurant (Talabat link, otherwise the menu link) — saved with the restaurant
    if (typed && !menuLinks(S.draft).includes(typed)) {
      if (/(^|\.)talabat\.com$/i.test((() => { try { return new URL(typed).hostname; } catch (e) { return ''; } })()) && !S.draft.talabatUrl) S.draft.talabatUrl = typed;
      else if (!S.draft.menuUrl) S.draft.menuUrl = typed;
    }
    S.imp = { busy: true, msg: '', link: typed || links[0] };
    const status = msg => { S.imp.msg = msg; const el = $('#imp-status'); if (el) { el.hidden = false; el.textContent = msg; el.classList.remove('err'); } };
    render(true);
    const tried = [];
    for (const url of links) {
      let host = url; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { }
      status(t('linkTrying', { h: host }));
      let r;
      try { r = await menuFetch(url); } catch (e) { console.warn(e); r = { kind: 'fail', reason: 'unreachable' }; }
      let items = [], conf = 0.95;
      if (r.kind === 'items') items = (r.items || []).filter(i => i && i.name && C.num(i.price) > 0).map(i => ({ name: String(i.name).trim(), price: C.round2(C.num(i.price)), category: (i.category || '').trim() }));
      else if (r.kind === 'text') {
        // a web page has more than the menu: drop hotlines, years and other lines that only look priced
        const res = C.parseMenu(r.text || '');
        const menuish = res.items.filter(i => i.price > 0 && i.price <= 3000 && i.name.length >= 2 && i.name.length <= 60 && !/اتصل|تليفون|هاتف|الخط الساخن|خط ساخن|واتس|whats|phone|call|hotline|copyright|©|حقوق|العنوان|address|شارع|street|عام|year/i.test(i.name));
        if (menuish.length >= 3) { items = menuish; conf = 0.8; }
        else if ((r.images || []).length) r = { kind: 'images', urls: r.images };
      }
      if (items.length) {
        S.imp = { msg: '', link: S.imp.link };
        vxFromItems(items, 'link', host, conf);
        render(true); goReview();
        return;
      }
      if (r.kind === 'image' || r.kind === 'images') {   // the link is (or shows) menu pictures: they go to the AI reader
        const files = [];
        try {
          if (r.kind === 'image') files.push(await dataUrlFile(r.dataUrl, 'menu-link.jpg'));
          else for (const [n, u] of r.urls.slice(0, 8).entries()) { status(t('linkPics', { n: n + 1, m: Math.min(8, r.urls.length) })); const im = await menuFetch(u, true); if (im.kind === 'image') files.push(await dataUrlFile(im.dataUrl, 'menu-' + (n + 1) + '.jpg')); }
        } catch (e) { console.warn(e); }
        if (files.length) {
          S.imp = { msg: t('impLinkPics', { n: files.length, h: host }), link: S.imp.link };
          for (const f of (S.vx && S.vx.files) || []) URL.revokeObjectURL(f.url);
          S.vx = { files: files.map(f => ({ file: f, url: URL.createObjectURL(f), name: f.name })), source: 'shots' };
          render(true); goReview();
          return vxRun();
        }
      }
      const why = 'why_' + (/^http\d/.test(r.reason || '') ? 'http' : (r.reason || 'noMenu'));
      tried.push(host + ' (' + t(I18N.ar[why] ? why : 'why_noMenu') + ')');
    }
    // no menu from any link: the next way is screenshots
    S.imp = { msg: t('impLinkFail', { s: tried.join(comma()) }), error: true, step: 'shots', link: S.imp.link };
    render(true);
    const b = $('#imp-shots'); if (b) b.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  /* ---------- receipt for an order: real names and prices, real charges ---------- */
  // the choices made on an item (bread: بلدي / شامي…) as a small chip — easy to see when ordering and handing out
  function optChip(it) { return it && (it.opts || []).length ? ` <span class="opt-chip">${esc(C.optText(it))}</span>` : ''; }
  function lineKey(it) { return it.name.trim() + '|' + C.num(it.price) + '|' + C.itemNote(it); }
  // match our order lines to receipt lines. A receipt line can cover several of our lines up to its quantity
  // (e.g. "4× فول جاد" covers 2× فول جاد + 2× فول بالحمص when the host ordered the nearest thing).
  function autoMatch(c, rc) {
    const agg = C.aggregate(c).lines;
    const map = {};
    const cap = rc.items.map(it => Math.max(1, C.num(it.qty) || 1));
    const key = l => l.name.trim() + '|' + C.num(l.price) + '|' + l.note;
    // the words that tell sandwiches apart ("باذنجان", "شامي"…): a receipt line carrying all of ours is the better match
    const STOP = new Set(['ساندويتش', 'سندويتش', 'ساندوتش', 'سندوتش', 'مع', 'و', 'علبه', 'علبة', '-']);
    const words = n => C.normName(n).split(/\s+/).map(w => w.replace(/^و(?=..)/, '').replace(/^بال/, '').replace(/^ال/, '').replace(/^ب(?=...)/, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')).filter(w => w && !STOP.has(w));
    const hasWord = (list, w) => list.some(x => x === w || C.similarity(x, w) >= 0.8);
    const cover = (a, b) => { const A = words(a), B = words(b); if (!A.length) return 0; const miss = A.filter(w => !hasWord(B, w)).length; return (A.length - miss) / A.length - 0.35 * miss - 0.08 * B.filter(w => !hasWord(A, w)).length; };
    const score = (l, it) => {
      const cv = cover(l.name, it.name);
      let sc = C.similarity(l.name, it.name) + 0.5 * cv;
      if (sameName(l.name, it.name) && cv > 0.5) sc += 0.3;   // "same" only when no word of ours is missing from it
      if (it.unit != null && Math.abs(C.num(l.price) - it.unit) < 0.01) sc += 0.15;
      if (l.qty === it.qty) sc += 0.1;
      return sc;
    };
    const pairs = [];
    agg.forEach(l => rc.items.forEach((it, j) => pairs.push({ l, k: key(l), j, sc: score(l, it) })));
    pairs.sort((a, b) => b.sc - a.sc);
    // 1) clear name matches, while the receipt line still has quantity left
    for (const p of pairs) {
      if (p.sc < 0.4 || p.k in map || cap[p.j] < p.l.qty) continue;
      map[p.k] = p.j; cap[p.j] -= p.l.qty;
    }
    // 2) what is left: the closest receipt line that still has room — only when it's really the same kind of thing.
    //    A line the receipt reading missed stays unmatched (it keeps its own price) instead of borrowing a wrong line's price.
    for (const p of pairs) {
      if (p.k in map || cap[p.j] < p.l.qty || p.sc < 0.3) continue;
      const it = rc.items[p.j];
      if (it.unit != null && C.num(p.l.price) > 0 && Math.abs(it.unit - C.num(p.l.price)) / C.num(p.l.price) > 0.6) continue;
      map[p.k] = p.j; cap[p.j] -= p.l.qty;
    }
    return map;
  }
  // how much of the receipt our matched lines use, and what the food comes to after matching
  function matchState(c, rc, map) {
    const agg = C.aggregate(c).lines;
    const used = rc.items.map(() => 0);
    let after = 0;
    for (const l of agg) {
      const j = map[l.name.trim() + '|' + C.num(l.price) + '|' + l.note];
      const ok = j != null && j >= 0 && rc.items[j] && rc.items[j].unit != null;
      if (ok) used[j] += l.qty;
      after += l.qty * (ok ? rc.items[j].unit : C.num(l.price));
    }
    const sub = rc.subtotal != null ? rc.subtotal : rc.itemsSum;
    return { used, after: C.round2(after), sub, diff: C.round2(sub - after) };
  }
  async function readReceipt(files) {
    const c = curCart();
    if (!files.length || !c || (S.rcpt && S.rcpt.busy)) return;
    const status = msg => { S.rcpt.msg = msg; const el = $('#rcpt-status'); if (el) { el.hidden = false; el.textContent = msg; } };
    S.rcpt = { cartId: c.id, busy: true, msg: '' };
    render(true);
    try {
      const { lines } = await ocrRead(files, status);
      const rc = C.parseReceipt(lines);
      C.inferQty(rc, c.menu || []);
      S.rcpt = { cartId: c.id, busy: false, data: rc, map: autoMatch(c, rc), fees: rc.fees.map(() => true), msg: rc.items.length ? '' : t('receiptNone'), error: !rc.items.length };
      if (rc.items.length && S.store.saveReceipt) {
        status(t('rcSaving'));
        try {
          const sv = await S.store.saveReceipt(S.gid, { cartId: c.id, restName: c.restaurant.name, orderNo: rc.orderNo, at: rcAt(rc), parsed: Object.assign(stripRc(rc), { channel: srcInfo(c).cur }), image: await shrinkImages(files) });
          S.rcpt.id = sv && sv.id;
          await patch(c, { receipt: { id: (sv && sv.id) || '', data: stripRc(rc), savedAt: Date.now() } });
          S.rcpt.msg = t('rcKept');
        } catch (e) { console.warn(e); }
      }
    } catch (e) {
      console.warn(e);
      S.rcpt = { cartId: c.id, busy: false, error: true, msg: t('shotsFail') };
    }
    render(true);
  }
  async function undoReceipt(c, keepReceipt) {
    const b = c.receiptBackup;
    const p = { receiptAt: undefined, receiptNo: undefined, receiptDate: undefined, receiptTotal: undefined, receiptBackup: undefined };
    if (b) Object.assign(p, { members: b.members || {}, shared: b.shared || [], charges: b.charges || [], stage: b.stage === 'settled' ? 'ordered' : (b.stage || 'ordered') });
    else p.charges = (c.charges || []).filter(ch => !ch.adjust);
    if (keepReceipt && c.receipt) p['receipt.savedAt'] = Date.now();   // shown again for matching
    else p.receipt = undefined;
    S.rcpt = null;
    return guardOk(S.store.patchCart(S.gid, c.id, p));
  }
  /* No receipt (or one too hard to read): today's lines with their prices, each editable. A new price changes it for
     everyone who ordered that line and in the restaurant's menu, and the bill follows. */
  function priceFixPanel(c) {
    const lines = C.aggregate(c).lines;
    if (!lines.length) return '';
    const openIt = !c.receiptAt || openSet('pricefix_' + c.id);
    return `<details class="panel price-fix set-det" data-set="pricefix_${esc(c.id)}"${openIt ? ' open' : ''}>
      <summary><strong>✏️ ${esc(t('tpTitle'))}</strong><small class="muted"> · ${esc(t('tpSub'))}</small></summary>
      <ul class="pf-list tnum">${lines.map(l => {
        const k = l.name.trim() + '|' + C.num(l.price) + '|' + l.note;
        return `<li><span class="pf-name"><b>${l.qty}×</b> ${esc(C.fixSpelling(l.name))}${l.opt ? ` <small class="muted">${esc(l.opt)}</small>` : ''}</span>
          <label class="pf-price"><input type="number" inputmode="decimal" min="0" step="0.01" value="${esc(String(C.num(l.price)))}" data-change="priceFix" data-k="${esc(k)}" aria-label="${esc(t('tpPrice'))}"><small>${esc(t('tpEach'))}</small></label>
          <b class="pf-tot">${esc(C.fmtMoney(l.qty * C.num(l.price)))}</b></li>`;
      }).join('')}
        <li class="pf-sum"><span>${esc(t('foodTotal'))}</span><span></span><b>${esc(money(C.aggregate(c).total))}</b></li></ul>
      <p class="muted small-text">${esc(t('tpHint'))}</p>
      <button class="primary block" data-act="hostStep" data-tab="sheet">${esc(t('tpGo'))}</button>
    </details>`;
  }

  function receiptPanel(c) {
    if ((!S.rcpt || S.rcpt.cartId !== c.id) && c.receipt && c.receipt.data && !(c.receiptAt >= c.receipt.savedAt)) {
      const rd = c.receipt.data;   // read before, not applied yet: pick up where it stopped
      S.rcpt = { cartId: c.id, busy: false, id: c.receipt.id, data: rd, map: autoMatch(c, rd), fees: (rd.fees || []).map(() => true), msg: t('rcKept') };
    }
    const R = S.rcpt && S.rcpt.cartId === c.id ? S.rcpt : null;
    const rid0 = (R && R.id) || (c.receipt && c.receipt.id);
    const head = `<section class="panel receipt">
      <p class="label">${esc(t('receiptTitle'))}</p>
      <p class="muted small-text">${esc(c.receiptAt ? t('receiptApplied', { when: fmtAgo(c.receiptAt) }) : t('receiptHint'))}</p>
      <label class="${R && R.data ? 'secondary' : 'primary'} block file-btn${R && R.busy ? ' busy' : ''}">
        <input type="file" id="rcpt-file" accept="image/*" multiple data-change="receipt">
        ${esc(R && R.busy ? t('shotsBusy') : t('receiptPick'))}
      </label>
      <p class="ocr-status small-text${R && R.error ? ' err' : ''}" id="rcpt-status"${R && R.msg ? '' : ' hidden'}>${esc(R ? R.msg : '')}</p>
      ${rid0 ? `<button class="ghost small" data-act="viewReceipt" data-id="${esc(rid0)}">🧾 ${esc(t('viewReceipt'))}</button>` : ''}
      ${c.receipt || c.receiptAt ? `<div class="btn-row rc-undo">
        ${c.receiptAt && c.receipt && c.receipt.data ? `<button class="secondary small" data-act="rcEdit">✎ ${esc(t('rcEditBtn'))}</button>` : ''}
        <button class="danger-ghost small" data-act="rcCancel">${esc(S.confirmKey === 'rcCancel_' + c.id ? t('rcCancelSure') : '✕ ' + t('rcCancelBtn'))}</button>
      </div>
      ${S.confirmKey === 'rcCancel_' + c.id ? `<p class="small-text rc-warn">${esc(c.receiptAt ? t('rcCancelHintApplied') : t('rcCancelHint'))}</p>` : ''}` : ''}`;
    if (!R || !R.data || !R.data.items.length) return head + `</section>`;
    const rc = R.data;
    const agg = C.aggregate(c).lines;
    const opts = sel => `<option value="-1"${sel === -1 ? ' selected' : ''}>${esc(t('receiptNoMatch'))}</option>` +
      rc.items.map((it, j) => `<option value="${j}"${sel === j ? ' selected' : ''}>${esc((it.unsure ? '⚠ ' : '') + it.qty + '× ' + it.name + ' — ' + (it.unit == null ? '?' : C.fmtMoney(it.unit)))}</option>`).join('');
    const ms = matchState(c, rc, R.map);
    const after = ms.after, sub = ms.sub;
    const okSum = Math.abs(ms.diff) < 0.06;
    const leftover = rc.items.map((it, j) => ({ it, n: Math.max(0, (C.num(it.qty) || 1) - ms.used[j]) })).filter(x => x.n > 0);
    const over = rc.items.map((it, j) => ({ it, n: ms.used[j] - (C.num(it.qty) || 1) })).filter(x => x.n > 0);
    const nameOff = rc.restaurant && C.similarity(rc.restaurant, c.restaurant.name) < 0.34;
    return head + `
      ${rc.restaurant || rc.date ? `<p class="small-text${nameOff ? ' rc-warn' : ' muted'}">${esc(t('receiptFrom', { r: rc.restaurant || '—', d: rc.date || '—' }))}${nameOff ? ' ' + esc(t('receiptOtherRest')) : ''}</p>` : ''}
      <div class="rc-sum tnum">
        <span>${esc(t('receiptItems', { n: rc.items.length }))}</span>
        <span>${esc(t('receiptSubtotal'))}: <b>${esc(money(sub))}</b> ${rc.checks.subtotal === false ? '<em class="warn">' + esc(t('receiptCheckItems', { a: C.fmtMoney(rc.itemsSum) })) + '</em>' : ''}</span>
        ${rc.total != null ? `<span>${esc(t('receiptTotal'))}: <b>${esc(money(rc.total))}</b></span>` : ''}
      </div>
      <p class="label">${esc(t('receiptMatchTitle'))}</p>
      <ul class="rc-map">${agg.map(l => {
        const k = l.name.trim() + '|' + C.num(l.price) + '|' + l.note;
        const j = k in R.map ? R.map[k] : -1;
        return `<li class="${j >= 0 ? '' : 'unmatched'}">
          <span class="rc-ours"><b class="tnum">${l.qty}×</b> ${esc(l.name)}${l.note ? ` <em>${esc(l.note)}</em>` : ''} <small class="muted tnum">${C.num(l.price) ? esc(C.fmtMoney(l.price)) : '?'}</small></span>
          <select data-change="rcMap" data-k="${esc(k)}" aria-label="${esc(t('receiptMatchTitle'))}">${opts(j)}</select>
        </li>`;
      }).join('')}</ul>
      ${rc.items.some(i => i.unsure) ? `<p class="small-text rc-warn">${esc(t('receiptUnsureLines', { s: rc.items.filter(i => i.unsure).map(i => i.name).join(comma()) }))}</p>` : ''}
      ${leftover.length ? `<p class="small-text rc-warn">${esc(t('receiptExtra'))}: ${esc(leftover.map(x => x.n + '× ' + x.it.name).join(comma()))}</p>` : ''}
      ${over.length ? `<p class="small-text rc-warn">${esc(t('receiptOver'))}: ${esc(over.map(x => x.it.name + ' +' + x.n).join(comma()))}</p>` : ''}
      ${rc.fees.length ? `<p class="label">${esc(t('receiptFees'))}</p><div class="rc-fees">${rc.fees.map((f, i) => `<label class="check"><input type="checkbox" data-change="rcFee" data-i="${i}" ${R.fees[i] ? 'checked' : ''}><span>${esc(f.label || t('kind_' + f.kind))}: <b class="tnum">${f.kind === 'discount' ? '−' : ''}${esc(money(f.amount))}</b></span></label>`).join('')}</div>` : ''}
      <p class="rc-check ${okSum ? 'ok' : 'warn'} tnum">${esc(okSum ? t('receiptMatchesOk', { a: money(after) }) : t('receiptMatchesOff', { a: money(after), b: money(sub) }))}</p>
      ${okSum ? '' : `<p class="small-text rc-warn">${esc(t('receiptAdjustNote', { d: (ms.diff > 0 ? '+' : '−') + C.fmtMoney(Math.abs(ms.diff)) }))}</p>`}
      <button class="primary block" data-act="applyReceipt">${esc(t('receiptApply'))}</button>
      <p class="muted small-text">${esc(t('receiptApplyHint'))}</p>
    </section>`;
  }
  async function applyReceipt() {
    const c = curCart(), R = S.rcpt;
    if (!c || !R || !R.data) return;
    const rc = R.data;
    const members = clone(c.members || {});
    const pairs = [];   // [name people see, receipt line] for every confirmed match
    for (const k of Object.keys(members)) {
      for (const it of members[k].items || []) {
        const j = R.map[lineKey(it)];
        if (j == null || j < 0) continue;
        const r = rc.items[j];
        if (r.unit == null) continue;
        // the name people chose stays; only the price follows the receipt. The receipt's wording is kept internally.
        it.price = r.unit; it.noPrice = false;
        if (C.normName(r.name) !== C.normName(it.name)) it.receiptName = r.name;
        pairs.push([it.name, r, C.optDelta(it)]);
      }
    }
    const shared = clone(c.shared || []);
    for (const x of shared) {
      const j = R.map[x.name.trim() + '|' + C.num(x.price) + '|'];
      if (j == null || j < 0 || rc.items[j].unit == null) continue;
      x.price = rc.items[j].unit;
      if (C.normName(rc.items[j].name) !== C.normName(x.name)) x.receiptName = rc.items[j].name;
      pairs.push([x.name, rc.items[j]]);
    }
    const kinds = new Set(rc.fees.filter((f, i) => R.fees[i] && f.amount > 0).map(f => f.kind));
    const kept = (c.charges || []).filter(ch => !ch.adjust && (!kinds.has(ch.kind) || ch.kind === 'tip' || ch.kind === 'shortage'));
    const fromReceipt = rc.fees.filter((f, i) => R.fees[i] && f.amount > 0).map(f => ({ id: rid(6), kind: f.kind, label: f.label || t('kind_' + f.kind), amount: f.amount, split: C.DEFAULT_SPLIT[f.kind] || 'equal' }));
    // the same charge read twice (two overlapping screenshots): when the receipt total only adds up with one, keep one
    if (rc.total != null) {
      const base = rc.subtotal != null ? rc.subtotal : rc.itemsSum;
      const off = () => Math.abs(rc.total - C.round2(base + fromReceipt.reduce((a, f) => a + (f.kind === 'discount' ? -f.amount : f.amount), 0)));
      for (let i = fromReceipt.length - 1; i > 0 && off() > 0.05; i--) {
        if (!fromReceipt.slice(0, i).some(f => f.kind === fromReceipt[i].kind && Math.abs(f.amount - fromReceipt[i].amount) < 0.01)) continue;
        const before = off(), x = fromReceipt.splice(i, 1)[0];
        if (off() >= before) fromReceipt.splice(i, 0, x);
      }
    }
    // the money must add up to what was actually paid: any gap left after matching is shared by food share
    const food = C.round2(C.aggregate(Object.assign({}, c, { members, shared })).lines.reduce((a, l) => a + l.qty * C.num(l.price), 0));
    const sub = rc.subtotal != null ? rc.subtotal : rc.itemsSum;
    const gap = sub != null ? C.round2(sub - food) : 0;
    if (Math.abs(gap) >= 0.05) fromReceipt.push({ id: rid(6), kind: gap < 0 ? 'discount' : 'other', label: t('receiptAdjust'), amount: Math.abs(gap), split: 'share', adjust: true });
    // what the order looked like before the receipt, so the receipt can be undone or redone
    const backup = c.receiptBackup || { members: c.members || {}, shared: c.shared || [], charges: c.charges || [], stage: c.stage, closesAt: c.closesAt };
    // people pay the restaurant's usual charges even when the host's account made one free (e.g. Talabat Pro delivery)
    const charges = [...fromReceipt, ...kept].map(ch => kinds.has(ch.kind) || ch.adjust ? ch : Object.assign({}, ch, { fromRest: true }));
    for (const e of chargesFromEstimate(c)) if (!charges.some(x => x.kind === e.kind)) charges.push(Object.assign(e, { fromRest: true }));
    await patch(c, { receiptBackup: backup, stage: c.stage === 'settled' ? 'settled' : 'ordered', closesAt: Math.min(c.closesAt, Date.now()), members, shared, charges, receiptAt: Date.now(), receiptNo: rc.orderNo || '', receiptDate: rc.date || '', receiptTotal: rc.total != null ? rc.total : null });
    // teach the restaurant: real prices, new items, usual charges
    const r = S.restaurants.find(x => x.id === c.restaurantId);
    const wrongRest = r && rc.restaurant && C.similarity(rc.restaurant, r.name) < 0.34;
    if (r && !wrongRest) {
      await loadHistory(r.name, true);
      const rdef = C.defaultSourceOf(r), rsrc = C.sourceById(r, srcInfo(c).cur) ? srcInfo(c).cur : rdef;
      const items = C.viewItems(clone(r.items || []), rsrc, rdef);
      const res = learnFromReceipt(items, rc, pairs, r.name);
      items.forEach(i => { delete i.fresh; delete i.oldPrice; });
      const p = { items: C.storeItems(items, rsrc, C.sourceOrder(r)), lastOrderedAt: Date.now(), priceSource: null };
      const srcs = C.sourcesOf(r).map(x => clone(x));
      const sx = srcs.find(x => x.id === rsrc);
      const feesAt = (sx && sx.feesAt) || (rsrc === rdef ? r.feesAt : 0) || 0;
      if (sx && rcAt(rc) >= feesAt) {
        const fees = Object.assign({}, sx.fees || {});
        learnFees(fees, rc);
        sx.fees = fees; sx.feesAt = rcAt(rc);
        if (rsrc === rdef) { p.fees = fees; p.feesAt = rcAt(rc); }
      }
      p.sources = srcs; p.defaultSource = rdef;
      await guard(S.store.patchRestaurant(S.gid, r.id, p));
      { const r2 = Object.assign({}, r, p); for (const oc of S.carts.filter(x => x.restaurantId === r.id && x.id !== c.id && isHost(x) && feesOpen(x))) applyRestFees(oc, r2);
        const cs = snapshotOf(r2, c.source); guard(S.store.patchCart(S.gid, c.id, c.feesOwn ? { srcList: cs.srcList } : { estimate: cs.estimate, srcList: cs.srcList })); }
      loadHistory(r.name, true); loadReceipts(r.name);
      if (res.older) toast(t('rcOlderN', { n: res.older }));
      if (res.unknown) toast(t('rcUnknownN', { n: res.unknown }));
    }
    S.rcpt = null;
    toast(wrongRest ? t('rcWrongRestApplied', { r: rc.restaurant }) : t('receiptDone'));
  }

  /* ---------- collecting the money: who still owes on my orders ---------- */
  function unpaidRows(c) {
    // someone who paid part was settled for this order (the rest went on his account): not chased here
    return billFor(c).rows.filter(r => !r.isHost && r.state === 'unpaid' && r.remaining > 0.009);
  }
  function remindMessage(c, row) {
    const link = c.invoices && c.invoices[row.key] && c.invoiceKey ? invoiceLink(c, row.key) : '';
    return t('msgPayRemind2', { name: row.name, rest: c.restaurant.name, when: fmtAgo(c.createdAt), total: money(row.remaining) }) + (link ? '\n' + t('msgInvoiceLink', { link }) : '') + payLines(c.payInfo || {});
  }
  // the banner on the home page: money not collected yet, payments waiting for my OK
  function collectNag() {
    const mine = S.carts.filter(c => c.ownerId === me() && c.stage === 'ordered').sort((a, b) => b.createdAt - a.createdAt);
    const out = [];
    for (const c of mine) {
      const bill = billFor(c);
      const un = bill.rows.filter(r => !r.isHost && (r.state === 'unpaid' || r.state === 'partial') && r.remaining > 0.009);
      const rep = bill.rows.filter(r => r.state === 'reported');
      if (!un.length && !rep.length) continue;
      const sum = C.round2(un.reduce((a, r) => a + r.remaining, 0));
      const noInv = !c.invoices || !Object.keys(c.invoices).length;
      out.push(`<div class="nag">
        <p class="nag-title">💸 ${esc(t('nagTitle', { rest: c.restaurant.name, when: fmtAgo(c.createdAt) }))}</p>
        ${un.length ? `<p>${esc(t('nagUnpaid', { n: un.length, a: money(sum) }))}: <b>${esc(un.map(r => r.name).join(comma()))}</b></p>` : ''}
        ${rep.length ? `<p>${esc(t('nagReported', { s: rep.map(r => r.name).join(comma()) }))}</p>` : ''}
        ${noInv ? `<p class="muted small-text">${esc(t('nagNoInvoices'))}</p>` : ''}
        <div class="btn-row tight">
          ${un.length ? `<button class="primary small" data-act="remindUnpaid" data-cart="${esc(c.id)}">🔔 ${esc(t('nagRemind'))}</button>` : ''}
          <button class="secondary small" data-act="openCart" data-id="${esc(c.id)}" data-tab="bill">${esc(rep.length ? t('nagConfirm') : t('nagOpen'))}</button>
        </div></div>`);
    }
    return out.length ? `<section class="stack nags">${out.join('')}</section>` : '';
  }
  function saveHostDefaults(o) {
    Object.assign(S.profile, o);
    if (isLocal()) S.store.saveProfile(S.profile); else LS.set('tarweeqa.profile', S.profile);
    if (S.store.saveProfileRemote) guard(S.store.saveProfileRemote(S.profile.name, { instapay: S.profile.instapay, instapayLink: S.profile.instapayLink || '', wallet: S.profile.wallet, hostExempt: !!S.profile.hostExempt, hostFee: C.num(S.profile.hostFee), hostAuto: !!S.profile.hostAuto, tqFeeMode: S.profile.tqFeeMode || 'pct', tqFeeValue: C.num(S.profile.tqFeeValue) }));
  }
  // Tarweeqa commission: % of each person's food, or a fixed amount per person
  function tqFeeFields(mode, value, act) {
    mode = mode === 'fixed' ? 'fixed' : 'pct';
    return `<div class="tq-fee">
      <p class="label">🟢 ${esc(t('tqFeeTitle'))}</p>
      <div class="grid2">
        <label class="field"><span>${esc(t('tqFeeMode'))}</span><select id="${act}-mode" data-change="${act}"><option value="pct"${mode === 'pct' ? ' selected' : ''}>${esc(t('tqFeePct'))}</option><option value="fixed"${mode === 'fixed' ? ' selected' : ''}>${esc(t('tqFeeFixed'))}</option></select></label>
        <label class="field"><span>${esc(mode === 'pct' ? t('tqFeePctVal') : t('tqFeeFixedVal'))}</span><input id="${act}-val" class="tnum" inputmode="decimal" data-change="${act}" value="${C.num(value) ? esc(value) : ''}" placeholder="0"></label>
      </div>
      <small class="muted">${esc(t('tqFeeHint'))}</small>
    </div>`;
  }
  function hostOptions(c) {
    const bill = C.computeBill(c, {});
    const items = bill.rows.filter(r => r.key !== c.ownerId).reduce((a, r) => a + r.items.reduce((x, it) => x + C.num(it.qty), 0), 0);
    return `<div class="host-opts">
      <p class="label">👤 ${esc(t('hostOptsTitle'))}</p>
      <label class="check"><input type="checkbox" id="host-exempt" data-change="hostExempt" ${c.hostExempt ? 'checked' : ''}><span>${esc(t('hostExemptLbl'))}</span></label>
      ${''/* host fee per item: removed (Tarweeqa commission only) — shown only on an old order that still has one, so it can be cleared */}${isSiteAdmin() && C.num(c.hostFee) > 0 ? `<label class="field inline-field"><span>${esc(t('hostFeeLbl'))}</span><input id="host-fee" class="tnum" inputmode="decimal" data-change="hostFee" value="${C.num(c.hostFee) ? esc(c.hostFee) : ''}" placeholder="0"></label><small class="muted">${esc(t('hostFeeHint'))}</small>
      ${C.num(c.hostFee) > 0 ? `<p class="muted small-text tnum">${esc(t('hostFeeSum', { n: items, a: money(bill.hostFees || 0) }))}</p>` : ''}` : ''}
      <label class="check"><input type="checkbox" id="host-auto" data-change="hostAuto" ${S.profile.hostAuto ? 'checked' : ''}><span>${esc(t('hostAutoLbl'))}</span></label>
      ${isSiteAdmin() ? tqFeeFields((c.tqFee || {}).mode, (c.tqFee || {}).value, 'cartTq') : ''}
      ${isSiteAdmin() && C.num((c.tqFee || {}).value) > 0 ? `<p class="muted small-text tnum">${esc(t('tqFeeSum', { a: money(bill.tqFees || 0) }))}</p>` : ''}
    </div>`;
  }

  /* ---------- saved receipts: kept with their picture; the newest receipt sets the price ---------- */
  function rcAt(rc) { const v = rc && rc.date ? Date.parse(rc.date + 'T09:00:00') : NaN; return isNaN(v) ? Date.now() : v; }
  function stripRc(rc) { const { fi, ...o } = rc; return clone(o); }
  function rcUsable(it) { return !(it.unit == null || it.nameUnsure || (it.unsure && !it.qtyInferred)); }
  // the date the item's current price comes from
  function priceAt(restName, it) {
    let at = it.at || 0;
    for (const r of histOf(restName)) if (r.at && r.at > at && namesOf(it).some(n => C.sameItem(r.item, n)) && Math.abs(C.num(r.price) - C.num(it.price)) < 0.005) at = r.at;
    return at;
  }
  // item names: the menu name people see, plus the receipt wordings learned for it (aliases)
  const loose = n => C.normName(n).replace(/^(سندو?تش|ساندو?يتش|سندويتش|ساندوتش)\s*/, '').replace(/\s+/g, '').replace(/^ال/, '').replace(/بال/g, 'ب').replace(/أ|إ|آ/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/و?اوم?ليت|امليت|اومليت/g, 'امليت');
  const sameName = (a, b) => C.sameItem(a, b) || loose(a) === loose(b) || C.similarity(loose(a), loose(b)) >= 0.86;
  const namesOf = it => [it.name, ...(it.aliases || [])];
  const itemIs = (it, name) => namesOf(it).some(n => sameName(n, name));
  function findItem(items, name) { return items.find(x => itemIs(x, name)); }
  function addAlias(it, name) {
    if (!name || C.normName(name) === C.normName(it.name)) return;
    it.aliases = Array.from(new Set([...(it.aliases || []), name])).slice(-8);
  }
  // all the names an item went by in this restaurant (for its price history)
  function aliasesOf(restName, name) {
    const lists = [S.draft && S.draft.name === restName ? S.draft.items : null, (S.restaurants.find(r => r.name === restName) || {}).items].filter(Boolean);
    for (const items of lists) { const it = items.find(x => C.sameItem(x.name, name)); if (it) return namesOf(it); }
    return [name];
  }
  const histIs = (restName, rowItem, name) => aliasesOf(restName, name).some(n => C.sameItem(rowItem, n));
  // the order's receipt teaches the menu: confirmed matches update the matched menu item's price (name unchanged);
  // receipt lines that match nothing on the menu are NOT added — they stay in the price history only
  function learnFromReceipt(items, rc, pairs, restName) {
    const at = rcAt(rc);
    let updated = 0, older = 0, unknown = 0;
    const done = new Set();
    const touch = (ex, line) => {
      if (done.has(ex)) return;
      done.add(ex); addAlias(ex, line.name);
      if (at >= priceAt(restName, ex)) { if (C.num(ex.price) !== line.unit) { ex.price = line.unit; updated++; } ex.at = at; } else older++;
    };
    for (const [shown, line, extra] of pairs) {
      const ex = findItem(items, shown) || findItem(items, line.name);
      if (ex && rcUsable(line)) touch(ex, extra ? Object.assign({}, line, { unit: C.round2(line.unit - extra) }) : line);
    }
    for (const line of rc.items) {
      if (!rcUsable(line) || pairs.some(p => p[1] === line)) continue;
      const ex = findItem(items, line.name);
      if (ex) touch(ex, line); else unknown++;
    }
    return { updated, older, unknown };
  }
  // apply one receipt to a menu: newer-or-same date replaces the price, an older one only goes to the history
  function takeNewest(items, rc, restName, category) {
    const at = rcAt(rc);
    let updated = 0, added = 0, older = 0, unsure = 0;
    for (const it of rc.items) {
      if (!rcUsable(it)) { unsure++; continue; }
      const ex = findItem(items, it.name);
      if (ex) addAlias(ex, it.name);
      if (!ex) { items.push({ id: rid(8), name: it.name, price: it.unit, category: category || '', fresh: true, at }); added++; continue; }
      if (at >= priceAt(restName, ex)) {
        if (C.num(ex.price) !== it.unit) { ex.oldPrice = ex.oldPrice || ex.price; ex.price = it.unit; ex.fresh = true; updated++; }
        ex.at = at;
      } else older++;
    }
    return { updated, added, older, unsure };
  }
  // one light JPEG of the screenshot(s), stacked, to keep with the receipt
  // logo: square, 160px, centred crop, small JPEG kept with the restaurant (~10 KB)
  async function logoImage(file, S0 = 160) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      const c = document.createElement('canvas'); c.width = S0; c.height = S0;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, S0, S0);
      x.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, S0, S0);
      return c.toDataURL('image/jpeg', 0.82);
    } finally { setTimeout(() => URL.revokeObjectURL(url), 2000); }
  }
  async function shrinkImages(files, maxW = 720, q = 0.62) {
    const imgs = [];
    for (const f of files) {
      if (!f) continue;
      const url = URL.createObjectURL(f);
      try { imgs.push(await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; })); } catch (e) { }
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
    if (!imgs.length) return null;
    const w = Math.min(maxW, Math.max(...imgs.map(i => i.naturalWidth)));
    const hs = imgs.map(i => Math.round(i.naturalHeight * w / i.naturalWidth));
    const c = document.createElement('canvas'); c.width = w; c.height = Math.min(14000, hs.reduce((a, b) => a + b, 0));
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    let y = 0; imgs.forEach((i, k) => { x.drawImage(i, 0, y, w, hs[k]); y += hs[k]; });
    return c.toDataURL('image/jpeg', q);
  }
  async function loadReceipts(restName) {
    if (!restName || !S.store.receipts) return;
    try { S.rlist[restName] = (await S.store.receipts(S.gid, restName)) || []; } catch (e) { console.warn(e); }
    scheduleRender();
  }
  const dayFmt = ms => new Date(ms).toLocaleDateString(S.lang === 'ar' ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short', year: '2-digit' });
  function savedReceipts(restName) {
    const list = S.rlist[restName] || [];
    if (!list.length) return '';
    const withImg = list.filter(r => r.hasImage);
    const busy = S.ocr && S.ocr.busy;
    return `<div class="rl-head"><p class="label">${esc(t('receiptsSaved'))} <small class="muted">(${list.length})</small></p>
        ${isAdmin() && withImg.length > 1 ? `<button class="ghost small" data-act="reimportAll"${busy ? ' disabled' : ''}>↻ ${esc(t('reimportAll'))}</button>` : ''}</div>
      <ul class="rlist">${list.map(r => {
        const ck = 'delrc_' + r.id;
        return `<li class="rl-row"><button class="row-link" data-act="viewReceipt" data-id="${esc(r.id)}">
          <span>${r.kind === 'menu' ? '📋' : '🧾'} <b>${esc(r.at ? dayFmt(r.at) : '—')}</b> <small class="muted">${esc(r.kind === 'menu' ? t('rcKindMenu') : t('rcKindReceipt'))}</small>${r.orderNo ? ` <small class="muted" dir="ltr">#${esc(r.orderNo)}</small>` : ''}</span>
          <small class="muted tnum">${esc(t('itemsCount', { n: r.items }))}${r.total != null ? ' · ' + esc(money(r.total)) : ''}</small></button>
          ${isAdmin() ? `<span class="rl-acts">
            ${r.hasImage ? `<button class="ghost small" data-act="reimport" data-id="${esc(r.id)}"${busy ? ' disabled' : ''} title="${esc(t('reimport'))}">↻ ${esc(t('reimportShort'))}</button>` : ''}
            <button class="${S.confirmKey === ck ? 'danger-ghost' : 'ghost'} small" data-act="deleteReceipt" data-id="${esc(r.id)}" aria-label="${esc(t('deletePic'))}">${S.confirmKey === ck ? esc(t('confirmAgain')) : '🗑'}</button>
          </span>` : ''}</li>`;
      }).join('')}</ul>
      ${isAdmin() ? `<p class="muted small-text">${esc(t('picsHint'))}</p>` : ''}`;
  }
  // a saved picture back into separate pages the reader can handle (menus are saved as one long picture)
  async function picturePages(dataUrl) {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl; });
    const W = img.naturalWidth, H = img.naturalHeight, step = 1500, overlap = 160, out = [];
    for (let y = 0; y < H; y += step - overlap) {
      const h = Math.min(step, H - y);
      const c = document.createElement('canvas'); c.width = W; c.height = h;
      c.getContext('2d').drawImage(img, 0, y, W, h, 0, 0, W, h);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.92));
      out.push(new File([blob], 'page' + out.length + '.jpg', { type: 'image/jpeg' }));
      if (y + h >= H) break;
    }
    return out;
  }
  async function reimportPictures(ids) {
    if (!S.draft || (S.ocr && S.ocr.busy)) return;
    syncDraft();
    let files = [];
    try {
      for (const id of ids) {
        const r = await S.store.receipt(S.gid, id);
        if (r && r.image) files = files.concat(await picturePages(r.image));
      }
    } catch (e) { console.warn(e); return toast(t('shotsFail'), 'warn'); }
    if (!files.length) return toast(t('reimportNone'), 'warn');
    await readScreenshots(files, { reimport: true });
  }
  async function openReceipt(id) {
    S.rview = { id, busy: true }; render(true);
    try { const r = await S.store.receipt(S.gid, id); S.rview = r ? Object.assign({ busy: false }, r) : null; if (!r) toast(t('invoiceMissing'), 'warn'); }
    catch (e) { console.warn(e); S.rview = null; toast(t('shotsFail'), 'warn'); }
    render(true);
  }
  /* ---------- item options: the sheet that opens when a dish has choices (eggs fried / boiled …) ---------- */
  function optSheet() {
    const O = S.optSheet; if (!O) return '';
    const c = curCart();
    const mi = c && c.id === O.cid && (c.menu || []).find(x => x.id === O.menuId);
    if (!mi) { S.optSheet = null; return ''; }
    const groups = C.groupsFor(mi, c.optGroups);
    const pk = C.pickOptions(groups, O.sel);
    const price = C.round2(C.num(mi.price) + pk.delta);
    return `<div class="rmodal osheet" role="dialog" aria-modal="true" aria-label="${esc(mi.name)}"><div class="rmodal-box">
      <div class="rmodal-head"><b>${esc(mi.name)}</b><small class="muted tnum">${esc(money(mi.price))}</small>
        <button class="icon-btn" data-act="optClose" aria-label="${esc(t('close'))}">×</button></div>
      ${groups.map(g => {
        const ids = O.sel[g.id] || [], multi = !!g.multi, max = multi ? C.num(g.max) : 1;
        const miss = O.err && (pk.missing.includes(g.name) || pk.over.includes(g.name));
        const type = !multi && g.required ? 'radio' : 'checkbox';
        const rule = [g.required ? t('optRequired') : t('optOptional'), multi ? (max ? t('optMaxN', { n: max }) : t('optAny')) : t('optPickOne')].join(' · ');
        return `<fieldset class="og${miss ? ' miss' : ''}"><legend>${esc(g.name)} <small class="${g.required ? 'req' : 'muted'}">${esc(rule)}</small></legend>
          ${(g.choices || []).map(ch => `<label class="oc"><input type="${type}" name="og-${esc(g.id)}" data-change="optPick" data-g="${esc(g.id)}" value="${esc(ch.id)}"${ids.includes(ch.id) ? ' checked' : ''}>
            <span>${esc(ch.name)}</span>${C.num(ch.price) ? `<b class="tnum">+${esc(C.fmtMoney(ch.price))}</b>` : ''}</label>`).join('')}
        </fieldset>`;
      }).join('')}
      <label class="field"><span>${esc(t('noteOpt'))}</span><input id="os-note" value="${esc(O.note || '')}" placeholder="${esc(t('notePh'))}"></label>
      ${O.err && (pk.missing.length || pk.over.length) ? `<p class="os-err">${esc(pk.missing.length ? t('optMissing', { g: pk.missing.join('، ') }) : t('optTooMany', { g: pk.over.join('، ') }))}</p>` : ''}
      <button class="primary block big" data-act="optAdd">${plusIcon()} ${esc(t('optAddBtn', { p: money(price) }))}</button>
    </div></div>`;
  }

  /* my basket: what I picked, the estimate, and (on "I'm done") one last check before confirming */
  /* ---------- a separate menu: today's orders, the same list as step 2 «Order», to pick from ---------- */
  // the others' lines in this order, put together like step 2 (same name, price and options = one line)
  function todayLines(c, key) {
    const byId = {}; for (const mi of c.menu || []) byId[mi.id] = mi;
    const members = {};
    for (const [k, mm] of Object.entries(c.members || {})) {
      if (k === key || !mm) continue;
      const items = (mm.items || []).filter(it => (it.menuId && !it.custom && byId[it.menuId]) || (it.custom && C.num(it.price) > 0));
      if (items.length) members[k] = Object.assign({}, mm, { items });
    }
    return C.aggregate({ members, shared: [] }).lines.map(l => {
      const w = l.who[0]; l.src = members[w.key].items[w.idx]; return l;
    });
  }
  const lineSig = it => (it.menuId && !it.custom ? 'm:' + it.menuId : 'n:' + C.normName(it.name)) + '|' + C.optKey(it) + '|' + String(it.note || '').trim();
  function todaySheet() {
    const T = S.todaySheet; if (!T) return '';
    const c = cartById(T.cid); if (!c || !curCart() || curCart().id !== c.id) { S.todaySheet = null; return ''; }
    const key = actKey(c), lines = todayLines(c, key);
    const mine = {}; for (const it of ((c.members || {})[key] || {}).items || []) { const g = lineSig(it); mine[g] = (mine[g] || 0) + C.num(it.qty); }
    return `<div class="rmodal tsheet" role="dialog" aria-modal="true" aria-label="${esc(t('todayTitle'))}"><div class="rmodal-box">
      <div class="rmodal-head"><b>📋 ${esc(t('todayTitle'))}</b><small class="muted">${esc(c.restaurant ? c.restaurant.name : '')}</small>
        <button class="icon-btn" data-act="todayClose" aria-label="${esc(t('close'))}">×</button></div>
      <p class="muted small-text">${esc(t('todayHint'))}</p>
      ${lines.length ? `<div class="ticket">
        <ul class="agg today-agg">${lines.map((l, i) => { const n = mine[lineSig(l.src)] || 0; return `<li class="${n ? 'mine' : ''}">
          <span class="q tnum">${l.qty}×</span>
          <span class="n">${esc(l.name)}${l.note ? `<em>${esc(l.note)}</em>` : ''}<small class="muted">${esc(t('forWho'))}: ${esc(l.who.map(w => w.name + (w.qty > 1 ? ' ×' + w.qty : '')).join(comma()))}</small>${n ? `<small class="t-mine">✓ ${esc(t('todayMine', { n }))}</small>` : ''}</span>
          <span class="t-end"><span class="p tnum">${esc(money(l.price))}</span>
            <span class="t-ctl">${n ? `<button class="icon-btn" data-act="todayLess" data-i="${i}" aria-label="−">−</button>` : ''}<button class="t-add" data-act="todayAdd" data-i="${i}" aria-label="${esc(t('addOne', { name: l.name }))}">+</button></span></span>
        </li>`; }).join('')}</ul></div>` : `<p class="empty">${esc(t('todayNone'))}</p>`}
      <button class="primary block" data-act="todayClose">${esc(t('todayDone'))}</button>
    </div></div>`;
  }
  function basketSheet() {
    const B = S.basket; if (!B) return '';
    const c = cartById(B.cid); if (!c) { S.basket = null; return ''; }
    const m = (c.members || {})[B.key] || {}; const items = m.items || [];
    const forOther = B.key !== me();
    const name = forOther ? ((people(c)[B.key] || {}).name || m.name || '') : '';
    const est = estFor(c, B.key);
    const prev = c.ownerId === B.key ? 0 : (prevFor(c)[B.key] || 0);
    const total = est.total ? C.round2(est.total - prev) : 0;
    const open = stageOf(c) === 'ordering' || (isHost(c) && stageOf(c) === 'closed');
    const n = items.reduce((a, i) => a + C.num(i.qty), 0);
    return `<div class="rmodal bsheet" role="dialog" aria-modal="true" aria-label="${esc(t('basketTitle'))}"><div class="rmodal-box">
      <div class="rmodal-head"><b>🧺 ${esc(forOther ? t('basketOf', { name }) : t('basketTitle'))}</b><small class="muted">${esc(c.restaurant ? c.restaurant.name : '')} · ${esc(t('basketCount', { n }))}</small>
        <button class="icon-btn" data-act="basketClose" aria-label="${esc(t('close'))}">×</button></div>
      ${B.ask ? `<p class="b-ask">${esc(forOther ? t('basketAskOther', { name }) : t('basketAsk'))}</p>` : ''}
      ${items.length ? `<ul class="b-items">${items.map(it => `<li>
          <span class="b-qty tnum">${esc(it.qty)}×</span>
          <span class="b-name"><b>${esc(it.name)}</b>${(it.opts || []).length ? `<small>${esc(C.optText(it))}</small>` : ''}${it.note ? `<small>📝 ${esc(it.note)}</small>` : ''}${it.custom ? `<small class="tag">${esc(t('notOnMenu'))}</small>` : ''}</span>
          <b class="b-price tnum">${it.noPrice ? esc(t('priceLater')) : esc(C.fmtMoney(C.num(it.price) * C.num(it.qty)))}</b></li>`).join('')}</ul>` : `<p class="empty small">${esc(t('emptyMine'))}</p>`}
      ${mySharedLines(c, B.key)}
      ${items.length ? `<dl class="est-lines tnum b-est">
        <div><dt>${esc(t('rowFood'))}</dt><dd>${esc(C.fmtMoney(est.sub))}</dd></div>
        ${est.delivery ? `<div><dt>${esc(t('estDelivery', { n: est.people }))}</dt><dd>${esc(C.fmtMoney(est.delivery))}</dd></div>` : ''}
        ${est.fees ? `<div><dt>${esc(t('rowFees'))}</dt><dd>${esc(C.fmtMoney(est.fees))}</dd></div>` : ''}
        ${est.tax ? `<div><dt>${esc(t('tax'))}</dt><dd>${esc(C.fmtMoney(est.tax))}</dd></div>` : ''}
        ${est.tq ? `<div><dt>${esc(c.tqFeeLabel || t('tqFeeLabel'))}</dt><dd>${esc(C.fmtMoney(est.tq))}</dd></div>` : ''}
        ${est.exempt ? `<div class="ok"><dt>${esc(t('hostExemptEst'))}</dt><dd>0</dd></div>` : ''}
        ${est.covers ? `<div class="pay-for"><dt>💳 ${esc(t('payForLabel', { name: est.coversNames.join(comma()) }))}</dt><dd>${esc(C.fmtMoney(est.covers))}</dd></div>` : ''}
        ${est.paidByName ? `<div class="ok"><dt>💳 ${esc(t('payerChipMe', { name: est.paidByName }))}</dt><dd>−${esc(C.fmtMoney(est.coveredTotal))}</dd></div>` : ''}
        ${prev > 0.009 ? `<div class="ok"><dt>${esc(t('prevCredit'))}</dt><dd>−${esc(C.fmtMoney(prev))}</dd></div>` : ''}
        ${prev < -0.009 ? `<div class="warn"><dt>${esc(t('prevDebt'))}</dt><dd>+${esc(C.fmtMoney(-prev))}</dd></div>` : ''}
        <div class="grand"><dt>${esc(t('basketEstTotal'))}</dt><dd>≈ ${esc(money(total))}</dd></div>
      </dl>` : ''}
      <p class="b-note">ℹ️ ${esc(t('estDisclaimer'))}</p>
      <div class="b-btns">
        ${B.ask && items.length ? `<button class="primary block big" data-act="basketConfirm">✓ ${esc(t('basketConfirm'))}</button>` : ''}
        ${!B.ask && open && items.length && !m.done ? `<button class="primary block" data-act="basketConfirmAsk">✓ ${esc(t('doneBtn'))}</button>` : ''}
        ${open ? `<button class="secondary block" data-act="basketEdit">✎ ${esc(B.ask ? t('basketFix') : t('basketEditBtn'))}</button>` : ''}
      </div>
    </div></div>`;
  }

  function receiptModal() {
    const R = S.rview; if (!R) return '';
    const p = R.parsed || {};
    return `<div class="rmodal" role="dialog" aria-modal="true"><div class="rmodal-box">
      <div class="rmodal-head"><b>🧾 ${esc(R.restName || '')} ${R.at ? '· ' + esc(dayFmt(R.at)) : ''}</b>${R.orderNo ? ` <small class="muted" dir="ltr">#${esc(R.orderNo)}</small>` : ''}
        <button class="icon-btn" data-act="closeReceipt" aria-label="${esc(t('close'))}">×</button></div>
      ${R.busy ? `<p class="muted center">${esc(t('loading'))}</p>` : R.image ? `<img src="${esc(R.image)}" alt="">` : `<ul class="rm-items">${(p.items || []).map(i => `<li><span>${esc(i.qty + '× ' + i.name)}</span><b class="tnum">${i.unit == null ? '?' : esc(C.fmtMoney(i.unit))}</b></li>`).join('')}</ul>`}
    </div></div>`;
  }
  // every receipt side by side: what each item cost on each date
  function priceCompare(d) {
    const rows = histOf(d.name).filter(r => r.at);
    const day = ms => { const x = new Date(ms); x.setHours(0, 0, 0, 0); return x.getTime(); };
    const dates = Array.from(new Set(rows.map(r => day(r.at)))).sort((a, b) => b - a).slice(0, 5);
    if (dates.length < 2) return '';
    const items = d.items.filter(it => rows.some(r => namesOf(it).some(n => C.sameItem(r.item, n))));
    if (!items.length) return '';
    // one column per day; several receipts on one day → the last one counts
    const cell = (it, dd) => { let best = null; for (const x of rows) if (day(x.at) === dd && namesOf(it).some(n => C.sameItem(x.item, n)) && (!best || x.at >= best.at)) best = x; return best ? C.num(best.price) : null; };
    return `<details class="panel cmp"><summary>${esc(t('priceCompare'))} <small class="muted">${esc(t('priceCompareSub', { n: dates.length }))}</small></summary>
      <div class="cmp-wrap"><table class="cmp-table tnum"><thead><tr><th>${esc(t('itemName'))}</th>${dates.map(a => `<th>${esc(dayFmt(a))}</th>`).join('')}</tr></thead>
      <tbody>${items.map(it => {
        const vals = dates.map(a => cell(it, a));
        return `<tr><td>${esc(it.name)}</td>${vals.map((v, i) => {
          if (v == null) return '<td class="muted">—</td>';
          const prev = vals.slice(i + 1).find(x => x != null);
          const cls = prev == null || prev === v ? '' : v > prev ? ' up' : ' down';
          return `<td class="${cls.trim()}">${esc(C.fmtMoney(v))}${cls ? (cls === ' up' ? ' ▲' : ' ▼') : ''}</td>`;
        }).join('')}</tr>`;
      }).join('')}</tbody></table></div>
      <p class="muted small-text">${esc(t('priceCompareHint'))}</p></details>`;
  }

  /* ---------- price history ---------- */
  // the history of the source being looked at: the menu tab on the restaurant page, or the order's source
  function histCh(restName) {
    if (S.route.name === 'restaurant' && S.draft && S.draft.name === restName && S.draft._src) return S.draft._src;
    const c = S.route.name === 'cart' ? cartById(S.route.id) : null;
    if (c && c.restaurant && c.restaurant.name === restName) return srcInfo(c).cur;
    return null;
  }
  function histOf(restName) {
    const rows = S.history[restName] || [], ch = histCh(restName);
    return ch ? rows.filter(r => (r.channel || 'talabat') === ch) : rows;
  }
  async function loadHistory(restName, force) {
    if (!restName || !S.store.priceHistory) return [];
    if (S.history[restName] && !force) return S.history[restName];
    try { S.history[restName] = (await S.store.priceHistory(S.gid, restName)) || []; }
    catch (e) { console.warn(e); S.history[restName] = S.history[restName] || []; }
    scheduleRender();
    return S.history[restName];
  }
  // the price before the current one, from the restaurant's history
  const pmCache = { ver: '', map: new Map() };
  function priceMove(restName, itemName, price) {
    const hist = histOf(restName);
    const items = (S.draft && S.draft.name === restName ? S.draft.items : null) || (S.restaurants.find(r => r.name === restName) || {}).items || [];
    const ver = restName + '|' + histCh(restName) + '|' + hist.length + '|' + (hist.length ? hist[hist.length - 1].at : 0) + '|' + items.length;
    if (pmCache.ver !== ver) { pmCache.ver = ver; pmCache.map.clear(); }
    const key = itemName + '|' + price;
    if (pmCache.map.has(key)) return pmCache.map.get(key);
    const r = priceMove0(restName, itemName, price);
    pmCache.map.set(key, r);
    return r;
  }
  function priceMove0(restName, itemName, price) {
    const rows = histOf(restName).filter(r => histIs(restName, r.item, itemName));
    if (!rows.length) return null;
    const same = r => Math.abs(C.num(r.price) - price) < 0.005;
    let idx = -1;
    for (let i = rows.length - 1; i >= 0; i--) if (same(rows[i])) { idx = i; break; }
    let before = null;
    if (idx === -1) before = rows[rows.length - 1];
    else { let i = idx; while (i > 0 && same(rows[i - 1])) i--; before = i > 0 ? rows[i - 1] : null; }
    if (!before || Math.abs(C.num(before.price) - price) < 0.005) return null;
    return { prev: C.num(before.price), diff: C.round2(price - C.num(before.price)), at: before.at };
  }
  function moveBadge(prev, price) {
    if (prev == null) return '';
    const diff = C.round2(price - prev);
    if (!diff) return '';
    const up = diff > 0;
    return `<span class="move ${up ? 'up' : 'down'} tnum" title="${esc(t('wasPrice', { p: C.fmtMoney(prev) }))}">${up ? '▲' : '▼'} ${esc(C.fmtMoney(Math.abs(diff)))}<small>${esc(t('wasPrice', { p: C.fmtMoney(prev) }))}</small></span>`;
  }
  function moveTag(restName, itemName, price) {
    const mv = priceMove(restName, itemName, price);
    return mv ? `<small class="hist">${moveBadge(mv.prev, price)}</small>` : '';
  }
  function movesSummary(d) {
    let up = 0, down = 0;
    for (const it of d.items) { if (C.num(it.price) <= 0) continue; const mv = priceMove(d.name, it.name, C.num(it.price)); if (mv) { if (mv.diff > 0) up++; else down++; } }
    if (!up && !down) return `<small class="muted">${esc(t('pricesStable'))}</small>`;
    return `<small class="moves">${up ? `<span class="move up">▲ ${esc(t('nUp', { n: up }))}</span>` : ''}${down ? `<span class="move down">▼ ${esc(t('nDown', { n: down }))}</span>` : ''}</small>`;
  }

  /* ---------- invoices ---------- */
  const ymd = ms => { const d = new Date(ms); return String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };
  // Opens the Talabat app itself (no deep link to a restaurant: Talabat has no public integration).
  const isAndroid = () => /android/i.test(navigator.userAgent || '');
  // a talabat.com link opens in the Talabat app when it's installed; if not, Google Play opens on Talabat.
  // (iPhone: the plain link — iOS hands talabat.com links to the app by itself.)
  function appLink(url) {
    if (!isAndroid()) return url;
    try {
      const u = new URL(url);
      if (!/(^|\.)talabat\.com$/i.test(u.hostname)) return url;
      return 'intent://' + u.host + u.pathname + u.search + '#Intent;scheme=https;package=com.talabat;S.browser_fallback_url='
        + encodeURIComponent('https://play.google.com/store/apps/details?id=com.talabat') + ';end';
    } catch (e) { return url; }
  }
  function openTalabatApp() {
    const ua = navigator.userAgent || '';
    const web = 'https://www.talabat.com/egypt';
    if (/android/i.test(ua)) {
      location.href = 'intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=com.talabat;S.browser_fallback_url=' + encodeURIComponent('https://play.google.com/store/apps/details?id=com.talabat') + ';end';
    } else if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      const t0 = Date.now();
      location.href = 'talabat://';
      setTimeout(() => { if (!document.hidden && Date.now() - t0 < 2500) location.href = web; }, 1500);
    } else {
      window.open(web, '_blank', 'noopener');
    }
  }

  function invoiceLink(c, key) {
    return baseUrl() + '?inv=1&g=' + encodeURIComponent(c.groupId || S.gid) + '&c=' + encodeURIComponent(c.id) + '&p=' + encodeURIComponent(key) + '&k=' + encodeURIComponent(c.invoiceKey || '');
  }
  async function issueInvoices(c) {
    await loadHistory(c.restaurant.name, true);
    const bill = billFor(c);
    const secret = c.invoiceKey || rid(18);
    const base = 'TQ-' + ymd(c.createdAt) + '-' + c.id.replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase();
    const p = { invoiceKey: secret, invoicesAt: Date.now() };
    bill.rows.filter(r => !r.paidBy).forEach((r, i) => {
      p['invoices.' + r.key] = {
        no: base + '-' + String(i + 1).padStart(2, '0'), issuedAt: Date.now(), name: r.name, phone: r.phone || '',
        items: r.items.map(it => {
          const unit = C.num(it.price), qty = C.num(it.qty);
          const mv = priceMove(c.restaurant.name, it.name, unit);
          return { name: it.name, qty, unit, total: C.round2(unit * qty), note: C.itemNote(it), askedFor: it.askedFor || '', prev: mv ? mv.prev : null };
        }),
        subtotal: r.subtotal, lines: r.lines.map(l => Object.assign({ label: l.label, value: l.value, kind: l.kind }, l.items ? { items: l.items } : {})),
        exact: r.exact, total: r.total, prev: r.isHost ? 0 : r.prev, net: r.isHost ? r.total : Math.max(0, r.net), self: !!r.isHost,
        prevItems: !r.isHost && Math.abs(r.prev) > 0.009 ? prevItemsFor(c, r.key) : [],
        receiptNo: c.receiptNo || '', receiptDate: c.receiptDate || '', people: bill.people, orderFood: bill.food, orderGrand: bill.grand,
        splitNote: (c.charges || []).filter(ch => C.num(ch.amount)).map(ch => ch.label + ': ' + t('split_' + (ch.split || C.DEFAULT_SPLIT[ch.kind] || 'equal'))).join(' · ')
      };
      // sent again with a different amount: remember what he was first asked for, so his statement shows the change
      const old = (c.invoices || {})[r.key];
      if (old && Math.abs(C.num(old.total) - r.total) > 0.009) Object.assign(p['invoices.' + r.key], issuedOf(old));
    });
    await patch(c, p);
    // show the new invoices right away, without waiting for the next refresh
    c.invoiceKey = secret; c.invoicesAt = p.invoicesAt; c.invoices = Object.assign({}, c.invoices || {});
    for (const k of Object.keys(p)) if (k.startsWith('invoices.')) c.invoices[k.slice(9)] = p[k];
    return Object.keys(p).filter(k => k.startsWith('invoices.')).map(k => k.slice(9));
  }
  // invoices already out but no longer matching the bill (a wallet or old balance found later, a price fixed…):
  // the host's app brings them up to date by itself — same invoice number, same link, so what people open is right
  let _invFix = '';
  // the invoice as first sent (kept once, the first time its amount changes)
  function issuedOf(one) {
    if (one.issuedTotal != null) return { issuedTotal: one.issuedTotal, issuedItems: one.issuedItems || [], issuedLines: one.issuedLines || [], issuedSub: one.issuedSub, issuedFirstAt: one.issuedFirstAt || one.issuedAt || 0 };
    return { issuedTotal: C.num(one.total), issuedItems: one.items || [], issuedLines: one.lines || [], issuedSub: C.num(one.subtotal), issuedFirstAt: one.issuedAt || 0 };
  }
  async function refreshStaleInvoices(c) {
    if (!c || !isHost(c) || !c.invoices || !Object.keys(c.invoices).length) return;
    const bill = billFor(c);
    const stale = bill.rows.filter(r => {
      const one = c.invoices[r.key]; if (!one) return false;
      const pay = (c.payments || {})[r.key];
      if (pay && pay.status === 'confirmed') return false;   // money already received on it: leave the record as it was
      const net = r.isHost ? r.total : Math.max(0, r.net);
      const itemsSig = x => (x || []).map(i => (i.name || '') + '|' + C.num(i.qty) + '|' + C.num(i.unit !== undefined ? i.unit : i.price)).sort().join(';');
      return Math.abs(C.num(one.net) - net) > 0.009 || Math.abs(C.num(one.prev) - (r.isHost ? 0 : r.prev)) > 0.009 || itemsSig(one.items) !== itemsSig(r.items);
    });
    const sig = c.id + ':' + stale.map(r => r.key + '=' + r.net).join(',');
    if (!stale.length || sig === _invFix) return;
    _invFix = sig;
    const p = {};
    for (const r of stale) {
      const one = c.invoices[r.key];
      p['invoices.' + r.key + '.prev'] = r.isHost ? 0 : r.prev;
      p['invoices.' + r.key + '.net'] = r.isHost ? r.total : Math.max(0, r.net);
      p['invoices.' + r.key + '.total'] = r.total;
      p['invoices.' + r.key + '.exact'] = r.exact;
      p['invoices.' + r.key + '.lines'] = r.lines.map(l => Object.assign({ label: l.label, value: l.value, kind: l.kind }, l.items ? { items: l.items } : {}));
      p['invoices.' + r.key + '.prevItems'] = !r.isHost && Math.abs(r.prev) > 0.009 ? prevItemsFor(c, r.key) : [];
      p['invoices.' + r.key + '.items'] = r.items.map(it => ({ name: it.name, qty: C.num(it.qty), unit: C.num(it.price), total: C.round2(C.num(it.price) * C.num(it.qty)), note: C.itemNote(it), askedFor: it.askedFor || '' }));
      p['invoices.' + r.key + '.updatedAt'] = Date.now();
      if (Math.abs(C.num(one.total) - r.total) > 0.009) for (const [f, v] of Object.entries(issuedOf(one))) p['invoices.' + r.key + '.' + f] = v;
      if (!one.no) delete p['invoices.' + r.key + '.prev'];
    }
    if (await guardOk(S.store.patchCart(S.gid, c.id, p))) toast(t('invAutoFixed', { n: stale.length }));
  }
  function startSending(c, keys) {
    const paidKeys = new Set(billFor(c).rows.filter(r => r.state === 'paid').map(r => r.key));   // never re-send to someone who paid
    const coveredKeys = new Set(billFor(c).rows.filter(r => r.paidBy).map(r => r.key));
    keys = (keys || Object.keys(c.invoices || {})).filter(k => k !== c.ownerId && !paidKeys.has(k) && !coveredKeys.has(k));
    S.sendQ = keys.length ? { cartId: c.id, keys, i: 0 } : null;
    render(true);
  }
  function invoiceMessage(c, key) {
    const inv = c.invoices[key];
    return t('msgInvoice', { name: inv.name, rest: c.restaurant.name, total: money(inv.net), no: inv.no, link: invoiceLink(c, key) }) + payLines(c.payInfo || {});
  }
  // the one-by-one WhatsApp sender (reminders or invoices): shown where the host started it
  function senderBox(c, bill) {
    const q = S.sendQ && S.sendQ.cartId === c.id && S.sendQ.mode !== 'remindOrder' ? S.sendQ : null;
    let sender = '';
    if (q && q.mode === 'remind') {
      const key = q.keys[q.i], row = bill.rows.find(r => r.key === key);
      if (row) {
        const msg = remindMessage(c, row);
        sender = `<div class="sender remind">
          <div class="sender-top"><span class="tnum">🔔 ${esc(t('remindingN', { i: q.i + 1, n: q.keys.length }))}</span><button class="ghost small" data-act="stopSend">${esc(t('stop'))}</button></div>
          <p><b>${esc(row.name)}</b> · <span class="tnum">${esc(money(row.remaining))}</span>${c.reminded && c.reminded[key] ? ` · <span class="muted">${esc(t('lastReminded', { t: fmtAgo(c.reminded[key]) }))}</span>` : ''}</p>
          <div class="btn-row">
            ${row.phone ? `<a class="wa big" data-act="sendNext" data-keep="1" data-key="${esc(key)}" href="${esc(waLink(row.phone, msg))}" target="_blank" rel="noopener">${waIcon()} ${esc(t('remindTo', { name: row.name }))}</a>`
              : `<button class="secondary" data-act="copyInvoiceLink" data-text="${esc(msg)}">${esc(t('copyInvoiceMsg'))}</button><button class="primary" data-act="sendNext" data-key="${esc(key)}">${esc(t('next'))}</button>`}
            <button class="ghost small" data-act="skipSend">${esc(t('skip'))}</button>
          </div>
        </div>`;
      }
    } else if (q) {
      const key = q.keys[q.i], one = (c.invoices || {})[key];
      if (one) {
        const phone = one.phone || ((c.members || {})[key] || {}).phone;
        sender = `<div class="sender">
          <div class="sender-top"><span class="tnum">${esc(t('sendingN', { i: q.i + 1, n: q.keys.length }))}</span><button class="ghost small" data-act="stopSend">${esc(t('stop'))}</button></div>
          <p><b>${esc(one.name)}</b> · <span class="tnum">${esc(money(one.net))}</span> · <span class="muted">${esc(one.no)}</span></p>
          <div class="btn-row">
            ${phone ? `<a class="wa big" data-act="sendNext" data-keep="1" data-key="${esc(key)}" href="${esc(waLink(phone, invoiceMessage(c, key)))}" target="_blank" rel="noopener">${waIcon()} ${esc(t('sendTo', { name: one.name }))}</a>`
              : `<button class="secondary" data-act="copyInvoiceLink" data-text="${esc(invoiceMessage(c, key))}">${esc(t('copyInvoiceMsg'))}</button><button class="primary" data-act="sendNext" data-key="${esc(key)}">${esc(t('next'))}</button>`}
            <button class="ghost small" data-act="skipSend">${esc(t('skip'))}</button>
          </div>
        </div>`;
      }
    }
    return sender;
  }
  function combinedInvoice(c, bill) {
    const inv = c.invoices || {};
    const issued = Object.keys(inv).length;
    const stale = issued && bill.rows.some(r => !r.isHost && (!inv[r.key] || Math.abs(inv[r.key].net - r.net) > 0.009));
    const q = S.sendQ && S.sendQ.cartId === c.id && S.sendQ.mode !== 'remindOrder' ? S.sendQ : null;
    const rest = c.restaurant.name;
    const rows = bill.rows.map(r => `<tr class="${r.isHost ? 'is-host' : ''}">
        <td class="who"><b>${esc(r.name)}</b>${r.isHost ? `<small>${esc(t('host'))}</small>` : ''}</td>
        <td class="what">${r.items.map(it => `<span class="ci">${esc(it.qty)}× ${esc(it.name)}${optChip(it)} <em class="tnum">${esc(C.fmtMoney(it.price))}</em>${(() => { const mv = priceMove(rest, it.name, C.num(it.price)); return mv ? moveBadge(mv.prev, C.num(it.price)) : ''; })()}</span>`).join('')}</td>
        <td class="num tnum">${esc(C.fmtMoney(r.subtotal))}</td>
        <td class="num tnum">${esc(C.fmtMoney(C.round2(r.exact - r.subtotal)))}</td>
        <td class="num tnum"><b>${esc(C.fmtMoney(r.isHost ? r.total : r.net))}</b></td>
        <td>${payChip(r, c)}${inv[r.key] ? `<button class="link-btn" data-act="previewInvoice" data-key="${esc(r.key)}">${esc(t('viewInvoice'))}</button>` : ''}</td>
      </tr>`).join('');
    const sender = senderBox(c, bill);
    return `<section class="panel combined">
      <div class="section-head"><p class="label">${esc(t('combinedTitle'))}</p><small class="muted tnum">${esc(t('combinedSub', { n: bill.people, a: money(bill.grand) }))}</small></div>
      <div class="scroll"><table class="ctable">
        <thead><tr><th>${esc(t('colName'))}</th><th>${esc(t('colItems'))}</th><th>${esc(t('rowFood'))}</th><th>${esc(t('colCharges'))}</th><th>${esc(t('rowTotal'))}</th><th>${esc(t('colStatus'))}</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr><td colspan="2">${esc(t('colTotal'))}</td><td class="num tnum">${esc(C.fmtMoney(bill.food))}</td><td class="num tnum">${esc(C.fmtMoney(bill.chargesTotal))}</td><td class="num tnum"><b>${esc(C.fmtMoney(bill.collected))}</b></td><td></td></tr></tfoot>
      </table></div>
      ${!bill.rows.some(r => !r.isHost) ? `<p class="banner soft">${esc(t('noOneElse'))}</p>` : sender || `<p class="muted small-text send-to">${esc(t('willSendTo', { s: bill.rows.filter(r => !r.isHost && !r.paidBy).map(r => r.name + (r.phone ? '' : ' ' + t('noPhoneTag'))).join(comma()) }))}</p><button class="primary block big" data-act="issueInvoices">${esc(issued ? (stale ? t('reissueSend') : t('sendAgain')) : t('issueSend'))}</button>
        ${issued ? `<p class="muted small-text">${esc(t('issuedAt', { n: issued, t: fmtTime(c.invoicesAt || Date.now()) }))}${stale ? ' ' + esc(t('staleNote')) : ''}</p>` : `<p class="muted small-text">${esc(t('issueHint'))}</p>`}
        ${(() => { const un = bill.rows.filter(r => !r.isHost && (r.state === 'unpaid' || r.state === 'partial')); return un.length ? `<button class="secondary block remind-btn" data-act="remindUnpaid">🔔 ${esc(t('remindUnpaid', { n: un.length }))}</button>
          <p class="muted small-text">${esc(t('remindUnpaidHint', { s: un.map(r => r.name).join(comma()) }))}</p>` : ''; })()}`}
    </section>`;
  }
  /* ---------- the collection sheet: sent? paid? how much came in? ---------- */
  function collectSheet(c, bill) {
    const inv = c.invoices || {};
    const pays = c.payments || {};
    const others = bill.rows.filter(r => !r.isHost && !r.paidBy);
    if (!others.length) return '';
    const host = bill.rows.find(r => r.isHost);
    let due = 0, got = 0;
    const row = r => {
      const one = inv[r.key];
      const stale = one && Math.abs(C.num(one.net) - C.num(r.net)) > 0.009;
      const P = pays[r.key];
      const recv = P && P.status === 'confirmed' ? C.num(P.amount) : 0;
      const reported = P && P.status === 'reported';
      const need = Math.max(0, C.num(r.net));
      due += need; got += recv;
      const diff = C.round2(recv - need);
      const phone = (one && one.phone) || r.phone;
      // any amount recorded closes him for this order: less → the rest is on his account, more → his wallet
      const isPaid = recv > 0 || need <= 0.009;
      let send;
      if (isPaid) send = `<button class="secondary small" disabled aria-disabled="true" title="${esc(t('paidNoResend'))}">✓ ${esc(t('payPaid'))}</button>`;   // paid: no sending again by mistake
      else if (!one || stale) send = `<button class="secondary small" data-act="issueOnly">${esc(one ? t('updateInvoice') : t('makeInvoice'))}</button>`;
      else if (phone) send = `<a class="wa small" data-act="markSent" data-keep="1" data-key="${esc(r.key)}" href="${esc(waLink(phone, invoiceMessage(c, r.key)))}" target="_blank" rel="noopener">${waIcon()} ${esc(one.sentAt ? t('sendAgainOne') : t('sendOne'))}</a>`;
      else send = `<button class="secondary small" data-act="copyInvoiceLink" data-text="${esc(invoiceMessage(c, r.key))}">${esc(t('copyInvoiceMsg'))}</button>`;
      return `<li class="cs-row${recv > 0 && need > 0 ? ' paid' : ''}">
        <div class="cs-top"><b>${esc(r.name)}</b><span class="tnum cs-due">${esc(money(need))}</span></div>
        <div class="cs-sent">${one && one.sentAt ? `<span class="sent-ok">✓ ${esc(t('sentAt', { t: fmtTime(one.sentAt) }))}</span>` : `<span class="muted">${esc(t('notSent'))}</span>`}
          ${one ? `<button class="link-btn" data-act="previewInvoice" data-key="${esc(r.key)}">${esc(t('viewInvoice'))}</button>` : ''}${send}</div>
        <div class="cs-pay">
          <label class="chip-check"><input type="checkbox" data-change="paidToggle" data-key="${esc(r.key)}" ${recv > 0 ? 'checked' : ''}><span>${esc(t('paidCheck'))}</span></label>
          <label class="cs-amt"><span>${esc(t('received'))}</span><input class="tnum" inputmode="decimal" data-change="paidAmount" data-key="${esc(r.key)}" value="${recv ? esc(C.fmtMoney(recv)) : ''}" placeholder="0"></label>
          <span class="cs-diff tnum ${!recv ? 'muted' : diff < -0.009 ? 'carry' : diff > 0.009 ? 'over' : 'even'}">${!recv ? (reported ? esc(t('payReported')) : '—') : diff < -0.009 ? esc(t('shortBy', { a: C.fmtMoney(-diff) })) : diff > 0.009 ? esc(t('overBy', { a: C.fmtMoney(diff) })) : '✓'}</span>
        </div>
        ${reported ? `<p class="small-text muted">${esc(t('reportedSays', { m: t('method_' + (P.method || 'instapay')) + ' ' + C.fmtMoney(P.amount) }))} <button class="link-btn" data-act="confirmPay" data-key="${esc(r.key)}">✓ ${esc(t('confirm'))}</button></p>` : ''}
      </li>`;
    };
    // who still has to pay first, then the ones who paid; each part by name
    const paidOf = r => { const P = pays[r.key]; return P && P.status === 'confirmed' && C.num(P.amount) > 0 ? 1 : 0; };
    const list = others.slice().sort((x, y) => paidOf(x) - paidOf(y) || String(x.name || '').localeCompare(String(y.name || ''), undefined, { sensitivity: 'base' })).map(row).join('');
    const gap = C.round2(got - due);
    const myInv = host && inv[host.key];
    const myPhone = S.profile && S.profile.phone;
    const paidTalabat = C.num(c.receiptTotal) || bill.grand;
    const shouldCollect = C.round2(paidTalabat - (host ? host.total : 0));
    return `<div class="collect">
      <p class="label">💰 ${esc(t('collectTitle'))}</p>
      ${S.sendQ && S.sendQ.cartId === c.id && S.sendQ.mode === 'remind' ? senderBox(c, bill) : (() => { const un = unpaidRows(c); return un.length ? `<button class="primary block remind-btn" data-act="remindUnpaid">🔔 ${esc(t('remindUnpaid', { n: un.length }))}</button><p class="muted small-text">${esc(t('remindUnpaidHint', { s: un.map(r => r.name).join(comma()) }))}</p>` : ''; })()}
      <ul class="cs-list">${list}</ul>
      <div class="cs-sum tnum">
        <div><span>${esc(t('csDue'))}</span><b>${esc(money(due))}</b></div>
        <div><span>${esc(t('csGot'))}</span><b>${esc(money(got))}</b></div>
        <div class="${gap < -0.009 ? 'short' : gap > 0.009 ? 'over' : 'even'}"><span>${esc(gap < -0.009 ? t('csShort') : gap > 0.009 ? t('csOver') : t('csEven'))}</span><b>${esc(gap ? money(Math.abs(gap)) : '✓')}</b></div>
      </div>
      ${(() => {
        // how "due from people" is made: what was paid − my share = this order's bills; + rounding up; ± money from earlier orders
        const thisOrder = C.round2(others.reduce((a, r) => a + C.num(r.total), 0));
        const extra = restExtra(c), old = C.round2(due - thisOrder), round = C.round2(thisOrder - shouldCollect - extra);
        const sg = v => (v > 0 ? '+ ' : '− ') + money(Math.abs(v));
        const line = (lbl, v, cls) => `<li class="${cls || ''}"><span>${esc(lbl)}</span><b class="tnum">${v}</b></li>`;
        return `<details class="cs-why"><summary>${esc(t('csWhy'))}</summary><ul>
          ${line(t('csW1'), esc(money(paidTalabat)))}
          ${line(t('csW2'), esc('− ' + money(host ? host.total : 0)))}
          ${line(t('csW3'), esc(money(shouldCollect)), 'sub')}
          ${Math.abs(extra) > 0.009 ? line(t('csWrest', { k: (c.charges || []).filter(ch => isProfit(ch, c)).map(ch => ch.label).join('، ') }), esc(sg(extra))) : ''}
          ${Math.abs(round) > 0.009 ? line(t('csW4'), esc(sg(round))) : ''}
          ${Math.abs(old) > 0.009 ? line(old > 0 ? t('csW5') : t('csW5b'), esc(sg(old))) : ''}
          ${line(t('csDue'), esc(money(due)), 'total')}
        </ul>${Math.abs(old) > 0.009 ? `<p class="muted small-text">${esc(t('csW5hint'))}</p>` : ''}</details>`;
      })()}
      ${host ? `<div class="cs-me"><b>${esc(t('myInvoice'))}</b> <span class="tnum">${esc(money(host.total))}</span>
        ${myInv ? `<button class="secondary small" data-act="previewInvoice" data-key="${esc(host.key)}">${esc(t('viewInvoice'))}</button>
          ${myPhone ? `<a class="wa small" href="${esc(waLink(myPhone, invoiceMessage(c, host.key)))}" target="_blank" rel="noopener">${waIcon()} ${esc(t('sendToMe'))}</a>` : ''}`
          : `<button class="secondary small" data-act="issueOnly">${esc(t('makeInvoice'))}</button>`}
        <p class="muted small-text">${esc(t('myInvoiceHint'))}</p></div>` : ''}
    </div>`;
  }

  /* the person's confirmed payments to this host, applied oldest invoice first: how much reaches this invoice
     (same rule as the server's tq_invoice, so a payment recorded "for everything" stamps the older invoices too) */
  function coveredFor(c, key) {
    const same = S.carts.filter(x => x.ownerId === c.ownerId && (x.stage === 'ordered' || x.stage === 'settled'));
    const paid = same.reduce((a, x) => { const p = (x.payments || {})[key]; return a + (p && p.status === 'confirmed' ? C.num(p.amount) : 0); }, 0);
    const before = same.filter(x => x.createdAt < c.createdAt).reduce((a, x) => a + C.num(((x.invoices || {})[key] || {}).total), 0);
    const mine = C.num(((c.invoices || {})[key] || {}).total);
    return C.round2(Math.max(0, Math.min(mine, paid - before)));
  }
  function invoiceData(c, key) {
    return { invoice: c.invoices[key], payment: (c.payments || {})[key], covered: coveredFor(c, key), isHost: key === c.ownerId,
      lastPayment: S.carts.filter(x => x.ownerId === c.ownerId).map(x => (x.payments || {})[key]).filter(p => p && p.status === 'confirmed').sort((a, b) => (b.at || 0) - (a.at || 0))[0] || null,
      restaurant: c.restaurant, title: c.title, createdAt: c.createdAt,
      ownerName: c.ownerName, ownerPhone: c.ownerPhone, payInfo: c.payInfo, groupName: S.group && S.group.name, link: invoiceLink(c, key) };
  }
  async function openInvoice(inv) {
    S.invoiceView = { loading: true };
    render(true);
    try {
      const data = await S.store.invoice(inv.gid, inv.cid, inv.key, inv.secret);
      S.invoiceView = { data: Object.assign(data, { link: location.href }) };
    } catch (e) { console.warn(e); S.invoiceView = { error: true }; }
    render(true);
  }
  // the site's start page (no invoice / order in the address), to leave an invoice for the app
  function siteHome() { return location.origin + location.pathname.replace(/[^/]*$/, ''); }
  function viewInvoice() {
    const V = S.invoiceView;
    if (V.loading) return `<main class="inv-page"><div class="loading" aria-busy="true"></div></main>`;
    if (V.error || !V.data || !V.data.invoice) return `<main class="inv-page"><p class="empty">${esc(t('invoiceMissing'))}</p></main>`;
    const D = V.data, I = D.invoice, P = D.payment;
    // paid on this invoice, or covered by payments recorded on later orders (oldest invoice is paid first)
    const direct = P && P.status === 'confirmed' ? C.num(P.amount) : 0;
    const covered = D.covered != null ? C.num(D.covered) : null;
    const isHost = !!(D.isHost || I.self);
    const full = covered != null && covered + 0.009 >= C.num(I.total);
    const fromWallet = Math.max(0, C.num(I.total) - C.num(I.net));   // already taken off this invoice
    const paid = C.round2(Math.max(direct, (covered || 0) - fromWallet));
    const state = isHost || full || (I.net <= 0.009) ? 'paid'
      : direct + 0.009 >= I.net ? 'paid'
      : P && P.status === 'reported' ? 'pending'
      : paid > 0 ? 'partial' : 'unpaid';
    const shownPay = P && P.status === 'confirmed' ? P : D.lastPayment;
    const stamp = isHost ? t('invHostPaid') : { paid: t('invPaid'), pending: t('invPending'), partial: t('invPartial', { a: C.fmtMoney(paid) }), unpaid: t('invUnpaid') }[state];
    const pi = D.payInfo || {};
    const when = new Date(I.issuedAt || D.createdAt);
    const changed = I.items.filter(i => i.prev != null && i.prev !== i.unit);
    return `<main class="inv-page">
      ${V.preview ? `<div class="inv-tools"><button class="ghost small" data-act="closeInvoice">‹ ${esc(t('back'))}</button>
        ${D.link ? `<button class="secondary small" data-act="copyInvoiceLink" data-text="${esc(D.link)}">${esc(t('copyInvoiceLink'))}</button>` : ''}</div>` : ''}
      <article class="invoice">
        <header class="inv-head">
          <a class="inv-brand" href="${esc(siteHome())}" title="${esc(t('invGoHome'))}">${logoSvg()}<div><b>${esc(t('appName'))}</b><small>${esc(D.groupName || '')}</small></div></a>
          <div class="inv-title"><h1>${esc(t('invoice'))}</h1><span class="tnum" dir="ltr">${esc(I.no)}</span></div>
        </header>
        <dl class="inv-meta tnum">
          <div><dt>${esc(t('invDate'))}</dt><dd>${esc(when.toLocaleDateString(loc(), { day: 'numeric', month: 'long', year: 'numeric' }))} · ${esc(fmtTime(when.getTime()))}</dd></div>
          <div><dt>${esc(t('invTo'))}</dt><dd><b>${esc(I.name)}</b>${I.phone ? ` <span dir="ltr">${esc(I.phone)}</span>` : ''}</dd></div>
          <div><dt>${esc(t('invFrom'))}</dt><dd>${esc(D.ownerName || '')}</dd></div>
          <div><dt>${esc(t('invRest'))}</dt><dd>${esc((D.restaurant || {}).name || '')}${D.title ? ' · ' + esc(D.title) : ''}</dd></div>
          ${I.receiptNo ? `<div><dt>${esc(t('invTalabatNo'))}</dt><dd dir="ltr">${esc(I.receiptNo)}</dd></div>` : ''}
        </dl>
        <table class="inv-items">
          <thead><tr><th>${esc(t('itemName'))}</th><th class="num">${esc(t('qty'))}</th><th class="num">${esc(t('unitPrice'))}</th><th class="num">${esc(t('lineTotal'))}</th></tr></thead>
          <tbody>${I.items.map(it => `<tr>
            <td><b>${esc(it.name)}</b>${it.note ? `<small>${esc(it.note)}</small>` : ''}${it.askedFor && it.askedFor !== it.name ? `<small>${esc(t('youAsked', { s: it.askedFor }))}</small>` : ''}</td>
            <td class="num tnum">${esc(it.qty)}</td>
            <td class="num tnum">${esc(C.fmtMoney(it.unit))}${moveBadge(it.prev, it.unit)}</td>
            <td class="num tnum">${esc(C.fmtMoney(it.total))}</td></tr>`).join('')}</tbody>
        </table>
        <dl class="inv-totals tnum">
          <div><dt>${esc(t('rowFood'))}</dt><dd>${esc(C.fmtMoney(I.subtotal))}</dd></div>
          ${(I.lines || []).map(l => `<div${l.kind === 'payFor' ? ' class="pay-for"' : ''}><dt>${l.kind === 'payFor' ? '💳 ' : ''}${esc(l.label)}${l.kind === 'payFor' && (l.items || []).length ? `<small>${esc(l.items.map(it => it.qty + '× ' + it.name).join(' · '))}</small>` : ''}</dt><dd>${l.value < 0 ? '−' : ''}${esc(C.fmtMoney(Math.abs(l.value)))}</dd></div>`).join('')}
          ${Math.abs(I.total - I.exact) > 0.009 ? `<div><dt>${esc(t('invRounding'))}</dt><dd>+${esc(C.fmtMoney(C.round2(I.total - I.exact)))}</dd></div>` : ''}
          ${Math.abs(I.prev) > 0.009 ? `<div class="sub"><dt>${esc(t('rowTotal'))}</dt><dd>${esc(C.fmtMoney(I.total))}</dd></div><div class="${I.prev > 0 ? 'ok' : 'warn'}"><dt>${I.prev > 0 ? '💳 ' : ''}${esc(I.prev > 0 ? t('prevCredit') : t('prevDebt'))}</dt><dd>${I.prev > 0 ? '−' : '+'}${esc(C.fmtMoney(I.prev > 0 ? Math.min(I.prev, I.total) : -I.prev))}</dd></div>${(I.prevItems || []).map(x => `<div class="sub prev-item"><dt>↳ ${esc(prevItemTxt(x))}</dt><dd>${esc(C.fmtMoney(x.due))}</dd></div>`).join('')}${I.prev > I.total + 0.009 ? `<div class="sub prev-item"><dt>${esc(t('walletLeft', { a: C.fmtMoney(C.round2(I.prev - I.total)) }))}</dt><dd></dd></div>` : ''}` : ''}
          <div class="grand"><dt>${esc(t('invDue'))}</dt><dd>${esc(money(I.net))}</dd></div>
        </dl>
        <div class="inv-stamp ${state}">${esc(stamp)}${!isHost && state === 'paid' && shownPay && shownPay.method ? ` · ${esc(t('method_' + shownPay.method))}` : (state === 'pending' && P && P.method ? ` · ${esc(t('method_' + P.method))}` : '')}</div>
        ${(pi.instapay || pi.instapayLink) && state !== 'paid' ? `<section class="inv-pay">
          <p class="label">${esc(t('payTo', { name: D.ownerName || '' }))}</p>
          ${payButtons(pi, C.round2(Math.max(0, I.net - paid)))}
          ${D.ownerPhone ? wa(waLink(D.ownerPhone, t('msgPaidInvoice', { no: I.no, total: money(I.net) })), t('tellPaid'), 'block') : ''}
        </section>` : ''}
        <footer class="inv-foot">
          ${changed.length ? `<p>${esc(t('invPriceNote', { n: changed.length }))}</p>` : ''}
          ${I.splitNote ? `<p>${esc(t('invSplit'))}: ${esc(I.splitNote)}</p>` : ''}
          <p>${esc(t('invOrderNote', { n: I.people || 1, a: money(I.orderGrand || 0) }))}</p>
          <p class="inv-by">${esc(t('invBy'))}</p>
        </footer>
      </article>
      ${V.preview ? '' : `<nav class="inv-nav"><a class="primary block big" href="${esc(siteHome())}">🏠 ${esc(t('invGoHome'))}</a><a class="ghost block" href="${esc(siteHome() + '?go=money')}">${esc(t('invGoMoney'))}</a></nav>`}
    </main>`;
  }

  async function saveDelivery(pt) {
    const ok = await guard(S.store.patchGroup(S.gid, { delivery: Object.assign(pt, { at: Date.now() }) }));
    if (ok === null) return;
    S.dpEdit = false; S.pl = null; S.dpLabel = null;
    toast(t('dpSaved'));
    render(true);
  }

  function syncDraft() {
    if (!S.draft) return;
    document.querySelectorAll('[data-draft]').forEach(inp => { S.draft[inp.dataset.draft] = inp.value.trim(); });
    const phIns = document.querySelectorAll('[data-rphone]');
    if (phIns.length) { S.draft.phones = [...phIns].map(i => i.value.trim()); S.draft.phone = S.draft.phones.find(Boolean) || ''; }
    const feeIns = document.querySelectorAll('[data-fee]');
    feeIns.forEach(inp => { S.draft.fees[inp.dataset.fee] = C.round2(C.num(inp.value)); });
    // service and tax are typed as the amount on the invoice: an amount typed replaces the old percentage
    if (feeIns.length) { if (S.draft.fees.service > 0) S.draft.fees.servicePct = 0; if (S.draft.fees.tax > 0) S.draft.fees.taxPct = 0; }
    document.querySelectorAll('[data-change="itemName"]').forEach(inp => { const it = S.draft.items.find(i => i.id === inp.dataset.id); if (it && inp.value.trim() && inp.value.trim() !== it.name) it.name = C.fixSpelling(inp.value.trim()); });
    document.querySelectorAll('[data-change="itemDesc"]').forEach(inp => { const it = S.draft.items.find(i => i.id === inp.dataset.id); if (!it) return; const v = C.cleanArabic(inp.value); if (v) it.desc = v; else delete it.desc; });
    document.querySelectorAll('[data-change="itemPrice"]').forEach(inp => { const it = S.draft.items.find(i => i.id === inp.dataset.id); if (!it) return;
      if (C.num(inp.value) > 0 && C.round2(C.num(inp.value)) !== C.num(it.price)) { it.price = C.round2(C.num(inp.value)); it.at = Date.now(); }
      else if (!inp.value.trim() && S.draft.sources && S.draft.sources.length > 1 && C.num(it.price) > 0) { it.price = ''; delete it.at; } });
    const cs = S.draft.sources && S.draft.sources.find(x => x.id === S.draft._src);
    if (cs) document.querySelectorAll('[data-srcf]').forEach(inp => { cs[inp.dataset.srcf] = inp.value.trim(); });
    document.querySelectorAll('[data-og]').forEach(inp => {
      const g = draftOg(inp.dataset.og); if (!g) return;
      const v = inp.value.trim(), f = inp.dataset.f;
      if (inp.dataset.c) {
        const ch = g.choices.find(x => x.id === inp.dataset.c); if (!ch) return;
        if (f === 'name') ch.name = v; else ch.price = C.round2(Math.max(0, C.num(C.latinDigits(v).replace(/[+\s]/g, '').replace(',', '.'))));
      } else if (f === 'name') g.name = v;
      else if (f === 'max') { const n = Math.round(C.num(C.latinDigits(v))); if (n > 0) g.max = n; else delete g.max; }
    });
  }
  function syncNewOrder() { /* selections live in S.sel; nothing else to keep */ }

  // theme: 'auto' follows the phone's light/dark setting; 'light' / 'dark' are fixed. Kept on this device.
  function applyTheme() {
    const v = S.theme, r = document.documentElement;
    if (v === 'light' || v === 'dark') r.dataset.theme = v; else delete r.dataset.theme;
    const dark = v === 'dark' || (v !== 'light' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = dark ? '#1A120D' : '#E5432D';
  }
  function setTheme(v) { S.theme = ['light', 'dark'].includes(v) ? v : 'auto'; LS.set('tarweeqa.theme', S.theme); applyTheme(); render(true); }
  function saveMyPhoto(photo) {
    S.profile = Object.assign({}, S.profile, { photo });
    if (isLocal()) S.store.saveProfile(S.profile); else LS.set('tarweeqa.profile', S.profile);
    if (S.store.saveProfileRemote) guard(S.store.saveProfileRemote(S.profile.name, { photo })).then(() => loadPhotos(true));
    render(true); toast(t(photo ? 'photoSaved' : 'photoRemoved'));
  }
  function setLang(l) { S.lang = l === 'en' ? 'en' : 'ar'; LS.set('tarweeqa.lang', S.lang); render(true); }

  const changes = {
    priceFix: async el => {
      const c = curCart(); if (!c || !isHost(c)) return;
      const k = el.dataset.k, v = C.round2(C.num(el.value));
      if (!(v >= 0) || el.value === '') return;
      const members = clone(c.members || {}), shared = clone(c.shared || []);
      const names = new Set(), menuIds = new Set(); let n = 0;
      for (const m of Object.values(members)) for (const it of m.items || []) {
        if (lineKey(it) !== k) continue;
        it.price = v; it.noPrice = false; n++;
        names.add(it.name); if (it.menuId) menuIds.add(it.menuId);
      }
      for (const x of shared) if (x.name.trim() + '|' + C.num(x.price) + '|' === k) { x.price = v; n++; names.add(x.name); }
      if (!n) return;
      const menu = (c.menu || []).map(mi => menuIds.has(mi.id) || names.has(mi.name) ? Object.assign({}, mi, { price: v }) : mi);
      await patch(c, { members, shared, menu, pricesFixedAt: Date.now() });
      // the restaurant's menu learns the new price (for the source this order is placed from)
      const r = S.restaurants.find(x => x.id === c.restaurantId);
      if (r) {
        const rdef = C.defaultSourceOf(r), rsrc = C.sourceById(r, srcInfo(c).cur) ? srcInfo(c).cur : rdef;
        const items = C.viewItems(clone(r.items || []), rsrc, rdef);
        let hit = 0;
        for (const nm of names) { const ex = items.find(x => menuIds.has(x.id) && itemIs(x, nm)) || findItem(items, nm); if (ex && C.num(ex.price) !== v) { ex.price = v; ex.at = Date.now(); hit++; } }
        if (hit) await guard(S.store.patchRestaurant(S.gid, r.id, { items: C.storeItems(items, rsrc, C.sourceOrder(r)) }));
      }
      toast(t('tpDone', { name: C.fixSpelling([...names][0] || ''), a: C.fmtMoney(v) }));
    },
    // the host types how many extras may order (empty = no limit)
    seatsInput: el => {
      const raw = C.latinDigits(el.value.trim());
      setSeats(raw === '' ? null : Math.max(0, Math.min(200, Math.round(C.num(raw)))));
    },
    // site admin: the Tarweeqa wallet switches (fee on bills, wallet shown, limit enforced)
    twSet: async el => {
      if (!isSiteAdmin() || !S.store.walletSettings) return;
      el.disabled = true;
      if (await guardOk(S.store.walletSettings(el.dataset.key, el.checked))) { toast(t('saved')); S.adm.tw = null; S.tqw = null; loadTqAdmin(); }
      else el.checked = !el.checked;
      el.disabled = false;
    },
    // a typed number: show the name it's registered under, and use it
    regWarm: async el => {
      const v = el.value.trim(); if (!C.isValidPhone(v)) return;
      await regNames([v]); const reg = regOf(v), f = el.form;
      if (reg && f && f.name) { f.name.value = reg.name; toast(t('qkAddedRegHint', { name: reg.name })); }
    },
    walWho: el => { S.wal = Object.assign(S.wal || {}, { key: el.value }); render(true); },
    // the order list reads clean (items only); names under each line only when asked for
    aggNames: el => { S.aggNames = el.checked; LS.set('tarweeqa.aggNames', el.checked ? '1' : ''); render(true); },
    // this person's bill goes to someone else (or back to himself)
    setPayer: async el => {
      const c = curCart(), k = el.dataset.key, to = el.value; if (!c || !isHost(c)) return;
      const ppl = people(c), b = to ? ppl[to] : null;
      const p = { ['payers.' + k]: b ? { key: to, name: b.name, phone: b.phone || '', guest: !!b.guest } : undefined, payForLabel: t('payForLabel') };
      if (await guardOk(S.store.patchCart(S.gid, c.id, p))) {
        // the "every time" choice follows: cleared when the bill comes back to him, moved when it goes to someone else
        const r = ((S.group || {}).roster || {})[k];
        if (r && r.payer && r.payer !== to) guard(S.store.patchGroup(S.gid, { ['roster.' + k + '.payer']: to || undefined }));
        toast(b ? t('payerSet', { a: ppl[k].name, b: b.name }) : t('payerCleared', { a: ppl[k].name }));
      }
    },
    payerAlways: el => {
      const c = curCart(), k = el.dataset.key, payer = ((c && c.payers) || {})[k]; if (!payer) return;
      guard(S.store.patchGroup(S.gid, { ['roster.' + k + '.payer']: el.checked ? payer.key : undefined }));
    },
    groupRest: async el => {
      const v = el.value || null, p = { restaurantId: v };
      if (S.group.schedule) p['schedule.restaurant'] = v ? 'group' : 'last';
      if (await guardOk(S.store.patchGroup(S.gid, p))) toast(v ? t('grRestSaved', { r: (S.restaurants.find(x => x.id === v) || {}).name || '' }) : t('saved'));
    },
    psCh: el => { S.adm.psCh = el.value; S.adm.psLim = 40; render(true); },
    psRest: el => { S.adm.psRest = el.value; S.adm.psLim = 40; render(true); },
    psQ: el => { S.adm.psQ = el.value; S.adm.psLim = 40; render(true); },
    iOrder: el => {
      const set = new Set(S.group.notOrdering || []);
      if (el.checked) set.delete(me()); else set.add(me());
      guard(S.store.patchGroup(S.gid, { notOrdering: Array.from(set) })).then(() => toast(el.checked ? t('iOrderOnToast') : t('iOrderOffToast')));
    },
    schOn: async el => {
      const on = el.checked;
      if (on && !(S.group.schedule && (S.group.schedule.days || []).length)) { S.schOpen = true; el.checked = false; render(true); return; }
      if (await guardOk(S.store.patchGroup(S.gid, { 'schedule.on': on, 'schedule.base': scheduleBase() }))) toast(on ? t('schTurnedOn') : t('schTurnedOff'));
    },
    pickGroup: el => { if (el.value && el.value !== S.gid) { S.sel = []; setGroup(el.value, true); go('newOrder'); } },
    acting: el => {
      S.store.setActing(el.value);
      S.profile = S.store.profile();
      S.actFor = null; S.payMethod = {};
      render(true);
    },
    actFor: el => { S.actFor = el.value; S.menuQuery = ''; render(true); },
    pickRest: el => {
      const id = el.value;
      if (el.checked) { if (!S.sel.includes(id)) S.sel.push(id); } else S.sel = S.sel.filter(x => x !== id);
      if (S.sel.length > 4) { S.sel = S.sel.slice(0, 4); toast(t('maxFour'), 'warn'); }
      render(true);
    },
    note: el => {
      const c = curCart(), key = actKey(c), m = memberFor(c, key);
      const it = m.items.find(i => i.id === el.dataset.id);
      if (!it || (it.note || '') === el.value.trim()) return;
      it.note = el.value.trim(); saveMember(c, key, m);
    },
    chLabel: el => { const c = curCart(); const list = clone(c.charges); list[+el.dataset.i].label = el.value.trim() || list[+el.dataset.i].label; patch(c, { charges: list }); },
    chProfit: el => { const c = curCart(); const list = clone(c.charges); list[+el.dataset.i].profit = el.checked; patch(c, { charges: list }); },
    chAmount: el => { const c = curCart(); const list = clone(c.charges); list[+el.dataset.i].amount = C.round2(Math.abs(C.num(el.value))); patch(c, { charges: list }); },
    chSplit: el => {
      const c = curCart(); const list = clone(c.charges); const ch = list[+el.dataset.i];
      ch.split = el.value; if (ch.split === 'person' && !ch.person) ch.person = C.eaters(c)[0];
      patch(c, { charges: list });
    },
    chPerson: el => { const c = curCart(); const list = clone(c.charges); list[+el.dataset.i].person = el.value; patch(c, { charges: list }); },
    roundUp: el => patch(curCart(), { roundUp: el.checked }),
    paidToggle: el => {
      const c = curCart(), k = el.dataset.key;
      const r = billFor(c).rows.find(x => x.key === k); if (!r) return;
      const old = (c.payments || {})[k];
      const left = C.round2(Math.max(0, r.net) - C.confirmedOf(old));
      /* "paid" never adds money on its own once an amount is written: typing 80 in "received" and then tapping "paid"
         used to record the missing part too (80 + 16.69 = all paid). Now an amount already received stays as it is,
         and the rest stays owed — to record more, the host writes the full amount in "received". */
      if (el.checked && left > 0.009 && (C.confirmedOf(old) > 0.009 || Date.now() - (S.lastPaidAmountAt || 0) < 3000)) {
        el.checked = false;
        toast(t('paidPartialKept', { got: C.fmtMoney(C.confirmedOf(old)), left: C.fmtMoney(left) }), 'warn');
        return render(true);
      }
      const v = el.checked ? (left > 0.009 ? C.addPayment(old, left, (old && old.method) || 'instapay', 'confirmed', me()) : C.confirmPayment(old, me()) || old) : null;
      const np = Object.assign({}, c.payments); if (v) np[k] = v; else delete np[k]; c.payments = np; render(true);
      patch(c, { ['payments.' + k]: v || undefined });
    },
    paidAmount: el => {
      S.lastPaidAmountAt = Date.now();
      const c = curCart(), k = el.dataset.key, a = C.round2(C.num(el.value));
      const old = (c.payments || {})[k];
      // the new total is kept as a dated line for the difference (a smaller amount is a correction line)
      const diff = C.round2(a - C.confirmedOf(old));
      const v = a > 0 ? (Math.abs(diff) > 0.009 ? C.addPayment(old && old.status === 'reported' ? C.rejectPayment(old) : old, diff, (old && old.method) || 'instapay', 'confirmed', me()) : old) : null;
      const np = Object.assign({}, c.payments); if (v) np[k] = v; else delete np[k]; c.payments = np; render(true);
      patch(c, { ['payments.' + k]: v || undefined });
    },
    paidActual: el => { const v = C.round2(C.num(el.value)); patch(curCart(), { receiptTotal: v > 0 ? v : null }); },
    checkLine: el => { const c = curCart(); c.checked = Object.assign({}, c.checked, { [el.dataset.id]: el.checked || undefined }); render(true); patch(c, { ['checked.' + el.dataset.id]: el.checked ? true : null }); },
    sharedName: el => { const c = curCart(); const it = (c.menu || []).find(i => C.sameItem(i.name, el.value)); const pr = $('#sh-price'); if (it && pr && !pr.value) pr.value = it.price; },
    hostExempt: el => { patch(curCart(), { hostExempt: el.checked }); if (S.profile.hostAuto) saveHostDefaults({ hostExempt: el.checked }); },
    hostFee: el => { const v = Math.max(0, C.round2(C.num(el.value))); patch(curCart(), { hostFee: v, hostFeeLabel: t('hostFeeLabel') }); if (S.profile.hostAuto) saveHostDefaults({ hostFee: v }); },
    hostAuto: el => { const c = curCart(); saveHostDefaults(el.checked ? { hostAuto: true, hostExempt: !!c.hostExempt, hostFee: C.num(c.hostFee) } : { hostAuto: false, hostExempt: false, hostFee: 0 }); toast(el.checked ? t('hostAutoOn') : t('hostAutoOff')); },
    cartTq: () => { const mode = ($('#cartTq-mode') || {}).value || 'pct', value = Math.max(0, C.round2(C.num(($('#cartTq-val') || {}).value))); patch(curCart(), { tqFee: { mode, value }, tqFeeLabel: t('tqFeeLabel') }); },
    profTq: () => { const mode = ($('#profTq-mode') || {}).value || 'pct', value = Math.max(0, C.round2(C.num(($('#profTq-val') || {}).value))); saveHostDefaults({ tqFeeMode: mode, tqFeeValue: value }); render(true); toast(t('saved')); },
    profHostExempt: el => saveHostDefaults({ hostExempt: el.checked, hostAuto: el.checked || C.num(S.profile.hostFee) > 0 }),
    profHostFee: el => { const v = Math.max(0, C.round2(C.num(el.value))); saveHostDefaults({ hostFee: v, hostAuto: v > 0 || !!S.profile.hostExempt }); },
    payInfo: el => patch(curCart(), { ['payInfo.' + el.dataset.k]: el.value.trim() }),
    payInfoInsta: el => { const v = splitInsta(el.value); patch(curCart(), { 'payInfo.instapay': v.instapay, 'payInfo.instapayLink': v.instapayLink }); },
    shots: el => readScreenshots(Array.from(el.files || [])),
    vxPick: el => vxAdd(Array.from(el.files || [])),
    vxEdit: el => {
      const V = S.vx; const it = V && V.review && V.review.find(x => x.id === el.dataset.id); if (!it) return;
      const f = el.dataset.f, v = el.value;
      if (f === 'price') it.price = v.trim() === '' ? null : C.visionPrice(v);
      else if (f === 'category') { it.category = C.fixSpelling(C.cleanArabic(v)); it.guessed = false; }
      else it.name = C.fixSpelling(C.cleanArabic(v));
      it.edited = true;   // a value the admin typed is trusted: no low-confidence flag for it any more
      vxReflag(); render(true); vxPush();
    },
    breadAll: el => {
      syncDraft(); const d = S.draft; if (!d) return;
      if (el.checked) {
        if (!breadGroup(d)) d.optGroups = (d.optGroups || []).concat({ id: 'og' + rid(6), auto: 'bread', name: t('breadGroup'), required: true, multi: false,
          choices: [{ id: rid(6), name: t('breadBaladi'), price: 0 }, { id: rid(6), name: t('breadShami'), price: 0 }] });
        const n = linkBread(d);
        toast(n ? t('breadDone', { n }) : t('breadNone'), n ? '' : 'warn');
      } else {
        const g = breadGroup(d);
        if (g) { d.optGroups = d.optGroups.filter(x => x !== g); for (const it of d.items || []) if (it.og) { it.og = it.og.filter(x => x !== g.id); if (!it.og.length) delete it.og; } }
      }
      render(true); saveBarState();
    },
    itemPhoto: async el => {
      const f = el.files && el.files[0]; if (!f || !S.draft) return;
      const id = el.dataset.id; el.value = '';
      toast(t('itemPhotoUp'));
      try {
        const d = await logoImage(f, 480);
        const [u] = await photoCall([d]); if (!u) throw new Error('upload');
        syncDraft(); const it = S.draft.items.find(x => x.id === id); if (!it) return;
        it.photo = u; render(true); saveBarState(); toast(t('itemPhotoReady'));
      } catch (e) { console.warn(e); toast(t('photoFail'), 'warn'); }
    },
    myPhoto: async el => {
      const f = el.files && el.files[0]; if (!f) return;
      let photo;
      try { photo = await logoImage(f, 200); } catch (e) { console.warn(e); return toast(t('photoFail'), 'warn'); }
      el.value = '';
      saveMyPhoto(photo);
    },
    logo: async el => {
      const f = el.files && el.files[0]; if (!f || !S.draft) return;
      try { syncDraft(); S.draft.logo = await logoImage(f); render(true); toast(t('logoReady')); }
      catch (e) { console.warn(e); toast(t('logoFail'), 'warn'); }
    },
    receipt: el => readReceipt(Array.from(el.files || [])),
    rcMap: el => { S.rcpt.map[el.dataset.k] = +el.value; render(true); },
    rcFee: el => { S.rcpt.fees[+el.dataset.i] = el.checked; render(true); },
    copyFrom: el => { S.copyFrom = el.value; },
    admSettled: el => { S.adm.showSettled = el.checked; render(true); },
    itemName: () => syncDraft(),
    itemDesc: () => { syncDraft(); saveBarState(); },
    pickCat: el => actions.pickMove(el),
    optPick: el => {
      const O = S.optSheet, c = curCart(); if (!O || !c) return;
      const n = $('#os-note'); if (n) O.note = n.value.trim();
      const mi = (c.menu || []).find(x => x.id === O.menuId); if (!mi) return;
      const g = C.groupsFor(mi, c.optGroups).find(x => x.id === el.dataset.g); if (!g) return;
      let ids = (O.sel[g.id] || []).filter(x => x !== el.value);
      if (!g.multi) ids = el.checked ? [el.value] : [];
      else if (el.checked) { ids.push(el.value); const max = C.num(g.max); if (max && ids.length > max) ids = ids.slice(-max); }
      O.sel[g.id] = ids; O.err = false;
      render(true);
    },
    ogFlag: el => { syncDraft(); const g = draftOg(el.dataset.g); if (!g) return; g[el.dataset.f] = el.checked; if (el.dataset.f === 'multi' && !el.checked) delete g.max; S.ogOpen = g.id; render(true); },
    itemOg: el => {
      syncDraft();
      const it = S.draft.items.find(i => i.id === el.dataset.id); if (!it) return;
      const og = (it.og || []).filter(x => x !== el.value);
      if (el.checked) og.push(el.value);
      if (og.length) it.og = og; else delete it.og;
      if (!redrawItem(it.id)) render(true);
    },
    pickOg: el => {
      const g = draftOg(el.value); if (!g) return;
      if (!S.picked || !S.picked.size) return toast(t('pickFirst'), 'warn');
      let n = 0;
      for (const it of S.draft.items) if (S.picked.has(it.id) && !(it.og || []).includes(g.id)) { it.og = (it.og || []).concat(g.id); n++; }
      S.pickMode = false; S.picked = new Set(); render(true);
      toast(t('ogLinkedN', { n, g: g.name }));
    },
    itemCat: el => {
      syncDraft();
      const it = S.draft && S.draft.items.find(i => i.id === el.dataset.id); if (!it) return;
      let v = el.value;
      if (v === '__new') { v = (window.prompt(t('newCatPrompt')) || '').trim(); if (!v) return render(true); }
      it.category = v; S.editItem = null; render(true); toast(t('movedTo', { c: v || t('otherCat') }));
    },
    itemPrice: () => syncDraft()
  };

  /* ---------- accounts ---------- */
  function adoptPerson(p) {
    if (!p) return;
    const old = LS.get('tarweeqa.profile') || {};
    const same = old.phone && C.waPhone(old.phone, CFG.defaultCountryCode || '20') === String(p.phone);
    S.profile = Object.assign({ instapay: '', wallet: '' }, same ? old : {}, p.data || {}, { name: p.name, phone: localPhone(p.phone) });
    LS.set('tarweeqa.profile', S.profile);
  }
  function afterAuth() {
    S.authMsg = null; S.hist = null; S.adm = null;
    if (needsPin()) return render(true);
    if (S.pending && S.pending.gid) return loadPending();
    const mine = S.store.myGroups || [];
    S.groups = mine;
    const saved = LS.get('tarweeqa.gid');
    const pick = (saved && mine.some(g => g.id === saved)) ? saved : (mine[0] && mine[0].id);
    if (pick) { setGroup(pick, true); return go('home'); }
    S.gid = null; S.group = null; go('home');
  }
  async function doLogin(phone, pin, btn) {
    let r = null;
    try { r = await S.store.login(phone, pin); } catch (e) { console.warn(e); r = { error: 'net' }; }
    if (r.error) {
      if (btn) btn.disabled = false;
      if (r.error === 'no_account') { S.authStep = 'new'; render(true); return false; }
      showErr('#w-err', authError(r.error, r));
      return false;
    }
    adoptPerson(r.person);
    S.authStep = null;
    afterAuth();
    return true;
  }
  function authError(code, r) {
    if (code === 'no_account') return t('errNoAccount');
    if (code === 'wrong_pin') return t('errWrongPin', { n: (r && r.left) || 0 });
    if (code === 'locked') return t('errLocked', { t: fmtTime((r && r.until) || Date.now()) });
    if (code === 'no_pin') return t('errNoPin');
    if (code === 'phone taken') return t('errPhoneTaken');
    if (code === 'bad pin') return t('errPinRule');
    return t('errWrite');
  }
  function showErr(id, msg) { const e = $(id); if (e) { e.textContent = msg; e.hidden = false; } }
  const cleanPin = v => String(v || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/\D/g, '');
  const pinOk = v => /^\d{4,6}$/.test(v);

  const submits = {
    // give the order to someone not in the list yet: he joins the order (and the group's list) with it
    xferNew: async form => {
      const c = curCart(); if (!c || !S.xfer) return;
      let name = form.name.value.trim(); const phone = form.phone.value.trim();
      if (phone && !C.isValidPhone(phone)) return toast(t('errPhone'), 'warn');
      if (phone) { await regNames([phone]); const reg = regOf(phone); if (reg) name = reg.name; }
      if (!name) return toast(t('errName'), 'warn');
      const all = Object.assign({}, people(null), people(c));
      let k = phone ? Object.keys(all).find(x => all[x].phone && C.waPhone(all[x].phone) === C.waPhone(phone)) : null;
      if (!k) { k = 'g_' + rid(8); S.store.patchGroup(S.gid, { ['roster.' + k]: { name, phone: phone ? localPhone(phone) : '', guest: true, joinedAt: Date.now() } }).catch(() => { }); }
      xferOrder(c, S.xfer.key, k, { name, phone: phone ? localPhone(phone) : '' });
    },
    admAddPerson: async form => {
      const name = form.name.value.trim(), phone = form.phone.value.trim(), gid = form.gid.value;
      if (!C.isValidPhone(phone)) return toast(t('errPhone'), 'warn');
      const btn = form.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
      let r = null;
      try { r = await S.store.adminAddPerson(name, phone, gid); }
      catch (e) { console.warn(e); toast(/name required/.test(String(e && e.message)) ? t('qkNeedName') : t('errWrite'), 'warn'); }
      if (btn) btn.disabled = false;
      if (!r) return;
      const g = gid ? ((S.adm.data && S.adm.data.groups) || []).find(x => x.id === gid) : null;
      form.reset();
      if (r.existing) toast(g ? t('admAddExistingIn', { name: r.name, g: g.name }) : t('admAddExisting', { name: r.name }));
      else { S.adm.code = r; toast(g ? t('admAddedIn', { name: r.name, g: g.name }) : t('admAdded', { name: r.name })); window.scrollTo(0, 0); }
      loadAdmin();
    },
    emailGate: async form => {
      const v = form.email.value.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) { S.egErr = t('errEmail'); return render(true); }
      S.egErr = '';
      S.profile = Object.assign({}, S.profile, { email: v });
      LS.set('tarweeqa.profile', S.profile);
      if (S.store.saveProfileRemote) await guard(S.store.saveProfileRemote(S.profile.name, { email: v }));
      toast(t('egSaved')); render(true);
    },
    placeSearch: form => {
      const q = form.q.value.trim(); if (!q) return;
      if (form.dataset.for === 'rest') syncDraft(); else S.dpLabel = (($('#dp-label') || {}).value || '').trim();
      runPlaces(form.dataset.for, q, false);
    },
    authPhone: async form => {
      // any way of writing the number lands on the same account: +20…, 0020…, 020…, 01…
      const raw = form.phone.value.trim();
      const test = isTestPhone(raw);
      const phone = test ? raw.replace(/\D/g, '') : C.localMobile(raw);
      S.authPhone = phone; S.authMsg = null;
      if (!test && !C.isEgMobile(raw)) { S.authPhone = raw; return showErr('#w-err', t('errPhone')); }
      form.phone.value = phone;
      const btn = form.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
      let st = null;
      try { st = await S.store.checkPhone(phone); } catch (e) { console.warn(e); if (btn) btn.disabled = false; return showErr('#w-err', t('errWrite')); }
      if (!st.exists) { S.authStep = 'new'; return render(true); }
      if (st.locked) { if (btn) btn.disabled = false; return showErr('#w-err', authError('locked', st)); }
      if (st.hasPin) { S.authStep = 'pin'; render(true); const p = $('#l-pin'); if (p) p.focus(); return; }
      // account from before PINs: straight in, then one PIN to choose
      return doLogin(phone, '', btn);
    },
    login: async form => {
      const pin = cleanPin(form.pin.value);
      if (!pinOk(pin)) return showErr('#w-err', t('errPinRule'));
      const btn = form.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
      const ok = await doLogin(S.authPhone, pin, btn);
      if (!ok && form.pin) form.pin.value = '';
    },
    signup: async form => {
      const name = form.name.value.trim(), phone = S.authPhone, pin = cleanPin(form.pin.value);
      if (!name) return showErr('#w-err', t('errName'));
      if (!pinOk(pin)) return showErr('#w-err', t('errPinRule'));
      const btn = form.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
      const old = LS.get('tarweeqa.profile') || {};
      try { await S.store.register(phone, name, { instapay: old.instapay || '', instapayLink: old.instapayLink || '', wallet: old.wallet || '' }, pin); }
      catch (e) {
        console.warn(e); if (btn) btn.disabled = false;
        const m = String((e && e.message) || '');
        if (m.includes('phone taken')) { S.authStep = 'pin'; S.authMsg = t('errPhoneTaken'); return render(true); }
        return showErr('#w-err', authError(m));
      }
      adoptPerson(S.store.person);
      afterAuth();
    },
    setPinFirst: async form => {
      const pin = cleanPin(form.pin.value);
      if (!pinOk(pin)) return showErr('#f-err', t('errPinRule'));
      let r = null;
      try { r = await S.store.setPin(pin); } catch (e) { console.warn(e); return showErr('#f-err', authError(String(e.message || ''))); }
      if (r && r.error) return showErr('#f-err', authError(r.error, r));
      toast(t('pinSaved'));
      afterAuth();
    },
    changePin: async form => {
      const old = cleanPin(form.old.value), pin = cleanPin(form.pin.value);
      if (!pinOk(pin)) return showErr('#c-err', t('errPinRule'));
      let r = null;
      try { r = await S.store.setPin(pin, old); } catch (e) { console.warn(e); return showErr('#c-err', authError(String(e.message || ''))); }
      if (r && r.error) return showErr('#c-err', t('errOldPin'));
      form.reset(); toast(t('pinSaved'));
    },
    admRename: async form => {
      const name = form.name.value.trim(); if (!name) return toast(t('errName'), 'warn');
      if (!(await guardOk(S.store.adminRenamePerson(form.dataset.uid, name)))) return;
      toast(t('saved')); loadAdmin();
    },
    welcome: async form => {
      const name = form.name.value.trim(), phone = form.phone.value.trim();
      const err = $('#w-err');
      if (!C.isValidPhone(phone)) { err.textContent = t('errPhone'); err.hidden = false; return; }
      const btn = form.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
      let r = null;
      try { r = await S.store.register(phone, name, {}); }
      catch (e) { console.warn(e); if (btn) btn.disabled = false; err.textContent = t('errWrite'); err.hidden = false; return; }
      const p = (r && r.person) || {};
      if (!name && !p.name) { if (btn) btn.disabled = false; err.textContent = t('errName'); err.hidden = false; return; }
      S.profile = Object.assign({ instapay: '', wallet: '' }, p.data || {}, { name: p.name || name, phone });
      LS.set('tarweeqa.profile', S.profile);
      if (r && r.existing) toast(t('welcomeBack', { name: S.profile.name }));
      if (S.pending && S.pending.gid) return loadPending();
      const saved = LS.get('tarweeqa.gid');
      const mine = (S.store.myGroups || []);
      if (mine.length) S.groups = mine;
      const pick = (saved && mine.some(g => g.id === saved)) ? saved : (mine[0] && mine[0].id) || saved;
      if (pick) { setGroup(pick, true); return go('home'); }
      render(true);
    },
    profile: form => {
      const p = Object.assign({ name: form.name.value.trim(), phone: form.phone.value.trim(), wallet: '', email: form.email ? form.email.value.trim().toLowerCase() : (S.profile.email || '') }, splitInsta(form.instapay.value));
      const err = $('#p-err');
      if (!p.name) { err.textContent = t('errName'); err.hidden = false; return; }
      if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) { err.textContent = t('errEmail'); err.hidden = false; return; }
      if (!C.isValidPhone(p.phone)) { err.textContent = t('errPhone'); err.hidden = false; return; }
      S.profile = Object.assign({}, S.profile, p);
      if (isLocal()) S.store.saveProfile(S.profile); else LS.set('tarweeqa.profile', S.profile);
      if (S.store.saveProfileRemote) guard(S.store.saveProfileRemote(p.name, { instapay: p.instapay, instapayLink: p.instapayLink, wallet: p.wallet, email: p.email }));
      if (S.group && S.group.roster && S.group.roster[me()]) guard(S.store.joinGroup(S.gid, Object.assign({}, S.group.roster[me()], { name: p.name, phone: p.phone })));
      toast(t('saved')); go('home');
    },
    createGroup: async form => {
      const name = form.name.value.trim();
      if (!name) return toast(t('errGroupName'), 'warn');
      const uid = me();
      const iorder = !form.iorder || form.iorder.checked;
      const gid = await guard(S.store.createGroup({ name, ownerId: uid, adminIds: [uid], memberUids: [uid], roster: { [uid]: { name: S.profile.name, phone: S.profile.phone, joinedAt: Date.now() } }, notOrdering: iorder ? [] : [uid], createdAt: Date.now() }));
      if (gid) { const fromAdmin = S.route.name === 'admin'; setGroup(gid, true); if (fromAdmin) { S.adm.tab = 'groups'; go('admin'); } else go('group'); }
    },
    renameGroup: async form => {
      const n = form.name.value.trim(); if (!n) return toast(t('errGroupName'), 'warn');
      if (await guardOk(S.store.patchGroup(S.gid, { name: n }))) { S.gRename = false; toast(t('saved')); render(true); }
    },
    gMember: async form => {
      const k = form.dataset.key, p = people(null)[k]; if (!p) return;
      const name = form.name.value.trim(); if (!name) return toast(t('errName'), 'warn');
      const patchR = { ['roster.' + k + '.name']: name };
      if (form.phone) {
        const phone = form.phone.value.trim();
        if (phone && !C.isValidPhone(phone)) return toast(t('errPhone'), 'warn');
        patchR['roster.' + k + '.phone'] = phone;
      }
      if (!(await guardOk(S.store.patchGroup(S.gid, patchR)))) return;
      // a real account: the name follows the person everywhere (only the site admin can do that)
      if (!p.guest && isSiteAdmin() && name !== p.name && S.store.adminRenamePerson) await guardOk(S.store.adminRenamePerson(k, name));
      S.gEdit = null; toast(t('saved')); render(true);
    },
    schSave: async form => {
      const days = DAYS.filter(d => form['d' + d] && form['d' + d].checked);
      const from = form.from.value, to = form.to.value, err = $('#sch-err');
      const bad = m => { err.textContent = m; err.hidden = false; };
      if (!days.length) return bad(t('schErrDays'));
      if (!from || !to || to <= from) return bad(t('schErrTime'));
      const restaurant = form.restaurant.value || 'last';
      if (restaurant === 'last' && !S.carts.some(c => !c.solo && c.restaurantId)) return bad(t('schErrNoLast'));
      const sch = Object.assign({}, S.group.schedule || {}, { on: true, days, from, to, restaurant, base: scheduleBase(), savedAt: Date.now() });
      // a changed time today may open today's order again, unless one exists already
      if (S.group.schedule && (S.group.schedule.from !== from || S.group.schedule.to !== to)) delete sch.lastRun;
      if (!(await guardOk(S.store.patchGroup(S.gid, { schedule: sch })))) return;
      S.schOpen = false; toast(t('schSaved')); render(true);
    },
    cartPerson: async form => {
      const c = curCart(); if (!c) return;
      let name = form.name.value.trim(); const phone = form.phone.value.trim();
      if (phone && !C.isValidPhone(phone)) return toast(t('errPhone'), 'warn');
      if (phone) { await regNames([phone]); const reg = regOf(phone); if (reg) name = reg.name; }
      if (!name) return toast(t('errName'), 'warn');
      const k = addToOrder(c, name, phone);
      const thenOrder = form.dataset.then === 'order'; delete form.dataset.then;
      form.reset(); S.addPick = null;
      if (thenOrder) { S.actFor = k; S.route.tab = 'mine'; render(true); window.scrollTo(0, 0); toast(t('personAdded', { name })); }
      else { render(true); toast(t('personAddedOnly', { name })); }   // just added to the list: stay here
    },
    addGuest: form => {
      let name = form.name.value.trim(); const phone = form.phone.value.trim();
      if (phone && !C.isValidPhone(phone)) return toast(t('errPhone'), 'warn');
      if (phone) { const reg = regOf(phone); if (reg) name = reg.name; }   // looked up while the number was typed (WhatsApp must open inside the tap)
      if (!name) return toast(t('errName'), 'warn');
      const ppl = people(null);
      if (phone && Object.values(ppl).some(p => p.phone && C.waPhone(p.phone) === C.waPhone(phone))) return toast(t('gPhoneTaken'), 'warn');
      // WhatsApp opens right away, on this person's chat, with the group link ready to send (opened inside the tap, so phones allow it)
      const msg = t('msgGroupInviteTo', { name, g: S.group.name, link: groupLink(S.gid) });
      if (phone) { const w = window.open(waLink(phone, msg), '_blank', 'noopener'); if (!w) location.href = waLink(phone, msg); }
      guard(S.store.patchGroup(S.gid, { ['roster.g_' + rid(8)]: { name, phone, guest: true, joinedAt: Date.now(), invitedAt: phone ? Date.now() : null } }));
      form.reset(); S.addPick = null; toast(phone ? t('gAddedSent', { name }) : t('gAdded', { name }));
    },
    ogNew: form => {
      syncDraft();
      const name = form.name.value.trim();
      const choices = form.choices.value.split(/[,،؛;\n]+/).map(x => x.trim()).filter(Boolean).map(x => {
        const m = C.latinDigits(x).match(/^(.*?)\s*\+\s*(\d+(?:[.,]\d+)?)\s*$/);
        return { id: rid(6), name: (m ? m[1] : x).trim(), price: m ? C.round2(C.num(m[2].replace(',', '.'))) : 0 };
      }).filter(c => c.name);
      if (!name || !choices.length) return toast(t('ogErr'), 'warn');
      const g = { id: rid(6), name, required: true, multi: false, choices };
      S.draft.optGroups = (S.draft.optGroups || []).concat(g);
      const forIt = S.ogFor && S.draft.items.find(i => i.id === S.ogFor);
      S.ogFor = null;
      if (forIt) {
        // made from an item's editor: link it to that item and go back to it
        forIt.og = (forIt.og || []).concat(g.id);
        S.editItem = forIt.id; render(true);
        const li = document.querySelector(`.edit-items li[data-item="${CSS.escape(forIt.id)}"]`);
        if (li) li.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return toast(t('ogLinkedOne', { g: name, i: forIt.name }));
      }
      S.ogOpen = g.id; render(true);
      toast(t('ogAddedHint', { g: name }));
    },
    draftAddItem: form => {
      syncDraft();
      const name = form.name.value.trim(), price = C.num(form.price.value), category = form.category.value.trim();
      if (!name || price <= 0) return toast(t('errItem'), 'warn');
      S.draft.items.push({ id: rid(8), name, price: C.round2(price), category });
      S._lastCat = category; render(true);
      const n = $('#ai-name'); if (n) n.focus();
    },
    sharedItem: form => {
      const c = curCart(); if (!c) return;
      const name = form.name.value.trim(), price = C.round2(C.num(form.price.value)), qty = Math.max(1, Math.round(C.num(form.qty.value) || 1));
      const keys = Array.from(form.querySelectorAll('input[name=who]:checked')).map(i => i.value);
      if (!name) return toast(t('errItemName'), 'warn');
      if (!(price > 0)) return toast(t('sharedNeedPrice'), 'warn');
      if (keys.length < 1) return toast(t('sharedNeedPeople'), 'warn');
      const members = {};   // sharers who never opened the order still count as in
      for (const k of keys) if (!(c.members || {})[k]) { const p = people(c)[k] || {}; members['members.' + k] = { name: p.name || k, phone: p.phone || '', status: 'in', items: [], done: true, guest: !!p.guest, at: Date.now() }; }
      S.sharedOpen = true;
      patch(c, Object.assign(members, { shared: [...(c.shared || []), { id: rid(6), name, price, qty, keys }] }));
      toast(t('sharedAdded', { n: keys.length, a: money(C.round2(price * qty / keys.length)) }));
    },
    customItem: form => {
      const name = C.fixSpelling(form.name.value.trim()), price = C.num(form.price.value);
      if (!name) return toast(t('errItemName'), 'warn');
      const c = curCart(), key = actKey(c), m = memberFor(c, key);
      m.items.push({ id: rid(8), name, price: C.round2(Math.max(0, price)), qty: 1, note: '', custom: true, noPrice: !(price > 0) });
      m.status = 'in'; m.done = false;
      if (document.activeElement) document.activeElement.blur();
      saveMember(c, key, m);
    },
    createCart: async form => {
      if (!S.sel.length) return toast(t('needRest'), 'warn');
      const [h, mi] = (form.time.value || '').split(':').map(Number);
      const close = new Date(); close.setHours(h || 0, mi || 0, 0, 0);
      if (close.getTime() <= Date.now() + 60000) close.setDate(close.getDate() + 1);
      const { instapay, instapayLink } = splitInsta(form.instapay.value), wallet = '';
      if (instapay !== (S.profile.instapay || '') || instapayLink !== (S.profile.instapayLink || '') || wallet !== (S.profile.wallet || '')) {
        S.profile = Object.assign({}, S.profile, { instapay, instapayLink, wallet });
        if (isLocal()) S.store.saveProfile(S.profile); else LS.set('tarweeqa.profile', S.profile);
        if (S.store.saveProfileRemote) guard(S.store.saveProfileRemote(S.profile.name, { instapay, instapayLink, wallet }));
      }
      const cart = Object.assign(newCartBase(close.getTime(), form.title.value.trim(), { instapay, instapayLink, wallet }), payerDefaults());
      const chosen = S.sel.map(id => S.restaurants.find(r => r.id === id)).filter(r => r && reachOf(r).state !== 'far');
      if (!chosen.length) return toast(t('needRest'), 'warn');
      if (chosen.length === 1) Object.assign(cart, snapshotOf(chosen[0]), { stage: 'ordering' });
      else {
        cart.stage = 'voting';
        cart.candidates = chosen.map(r => r.id);
        for (const r of chosen) cart.candidateInfo[r.id] = { name: r.name, items: (r.items || []).length, delivery: (r.fees || {}).delivery || 0 };
      }
      const id = await guard(S.store.createCart(S.gid, cart));
      if (id) { S.sel = []; go('cart', { id, tab: 'mine' }); }
    }
  };

  /* a fresh order with the admin's usual settings */
  /* the estimate with "his bill goes to …" applied: the covered person sees 0 (on whom), the payer sees their share added */
  function estFor(c, key, extra) {
    const e = C.estimateFor(c, key, extra), payers = c.payers || {};
    if (payers[key] && payers[key].key && payers[key].key !== key) return Object.assign({}, e, { coveredTotal: e.total, total: 0, paidByName: payers[key].name });
    let add = 0; const names = [];
    for (const [a, p] of Object.entries(payers)) if (p && p.key === key && a !== key) { const x = C.estimateFor(c, a); if (x.total > 0) { add += x.total; names.push(((c.members || {})[a] || {}).name || ''); } }
    return add ? Object.assign({}, e, { covers: C.round2(add), coversNames: names, total: C.round2(e.total + add) }) : e;
  }

  /* "his bill goes to …" saved as "every time" on the group: copied into each new order */
  function payerDefaults() {
    const roster = (S.group && S.group.roster) || {}, out = {};
    for (const [k, v] of Object.entries(roster)) if (v && v.payer && roster[v.payer]) out[k] = { key: v.payer, name: roster[v.payer].name, phone: roster[v.payer].phone || '', guest: !!roster[v.payer].guest, always: true };
    return { payers: out, payForLabel: t('payForLabel') };
  }
  function newCartBase(closesAt, title, payInfo) {
    const p = S.profile || {};
    return {
      title: title || '', ownerId: me(), ownerName: p.name, ownerPhone: p.phone,
      createdAt: Date.now(), closesAt,
      candidates: [], candidateInfo: {}, votes: {}, members: {}, payments: {}, charges: [], roundUp: false,
      payInfo: payInfo || { instapay: p.instapay || '', instapayLink: p.instapayLink || '', wallet: p.wallet || '' },
      hostExempt: !!p.hostExempt, hostFee: 0, hostFeeLabel: t('hostFeeLabel'),
      tqFee: { mode: p.tqFeeMode || 'pct', value: C.num(p.tqFeeValue) || 0 }, tqFeeLabel: t('tqFeeLabel')
    };
  }
  const defaultClose = () => Date.now() + (CFG.defaultCartMinutes || 30) * 60000;
  // a group order opened by hand on a day the daily schedule runs closes at the schedule's time (not 30 minutes later)
  // when today's order closes, in this order of say: the group order's daily schedule (its host's policy),
  // then the restaurant's ordering hours (the restaurant's policy), then the default 30 minutes. The host can change it inside the order.
  const hmToday = hm => { const [h, m] = String(hm || '').split(':').map(Number); const d = new Date(); d.setHours(h || 0, m || 0, 0, 0); return d.getTime(); };
  function groupClose(r) {
    const sch = S.group && S.group.schedule;
    if (sch && sch.on && sch.to && (sch.days || []).includes(new Date().getDay())) {
      const at = hmToday(sch.to);
      if (at - Date.now() > 5 * 60000) return at;
    }
    if (r && r.orderTo) { const at = hmToday(r.orderTo); if (at - Date.now() > 5 * 60000) return at; }
    return defaultClose();
  }
  let starting = false;
  async function startCart(cart) {
    if (starting) return; starting = true;
    try { const id = await guard(S.store.createCart(S.gid, cart.solo ? cart : Object.assign(cart, payerDefaults()))); if (id) go('cart', { id, tab: 'mine' }); }
    finally { starting = false; }
  }
  Object.assign(actions, {
    staleOrdered: async el => {
      const c = cartById(el.dataset.id); if (!c || !isHost(c)) return;
      const p = { stage: 'ordered', closesAt: Math.min(c.closesAt, Date.now()), lockedAt: Date.now() };
      if (!(c.charges || []).length) p.charges = chargesFromEstimate(c);
      if (await guardOk(S.store.patchCart(S.gid, c.id, p))) { toast(t('staleOrderedDone', { r: c.restaurant.name })); go('cart', { id: c.id, tab: 'receipt' }); }
    },
    // "I'm not ordering today": today's open group orders are cancelled, the daily schedule skips today, everyone on the link sees it
    hostAway: async () => {
      if (!isAdmin()) return;
      if (S.confirmKey !== 'away') { S.confirmKey = 'away'; return render(true); }
      S.confirmKey = null;
      const sod = startOfToday(), day = cairoDay();
      const open = S.carts.filter(c => !c.solo && (isHost(c) || isAdmin()) && c.createdAt >= sod - 3 * 3600000 && ['ordering', 'voting'].includes(c.stage) && !billed(c));
      const notify = [];
      for (const c of open) {
        for (const k of eaters(c)) if (k !== me()) { const p = people(c)[k] || {}; notify.push({ name: p.name || (c.members[k] || {}).name || '', phone: p.phone || (c.members[k] || {}).phone || '', rest: c.restaurant ? c.restaurant.name : '' }); }
        await guardOk(S.store.patchCart(S.gid, c.id, { stage: 'cancelled', cancelledAt: Date.now(), cancelledBy: me(), cancelledFrom: c.stage, cancelReason: 'away', members: {} }));
      }
      const gp = { away: { day, by: me(), name: S.profile.name, at: Date.now() } };
      if (S.group.schedule && S.group.schedule.on) gp['schedule.lastRun'] = day;   // the daily order won't open today
      if (await guardOk(S.store.patchGroup(S.gid, gp))) {
        S.awayNotify = notify;
        S.carts = S.carts.filter(x => !open.some(o => o.id === x.id));
        toast(t('awayDone')); go('home');
      }
    },
    hostBack: async () => {
      if (!isAdmin()) return;
      if (await guardOk(S.store.patchGroup(S.gid, { away: null }))) { S.awayNotify = null; toast(t('awayBack')); render(true); }
    },
    staleCancel: async el => {
      const c = cartById(el.dataset.id); if (!c || !isHost(c)) return;
      const ck = 'stc_' + c.id;
      if (S.confirmKey !== ck) { S.confirmKey = ck; return render(true); }
      S.confirmKey = null;
      if (await guardOk(S.store.patchCart(S.gid, c.id, { stage: 'cancelled', cancelledAt: Date.now(), cancelledBy: me(), cancelledFrom: c.stage, members: {} }))) {
        S.carts = S.carts.filter(x => x.id !== c.id); render(true); toast(t('staleCancelled', { r: c.restaurant ? c.restaurant.name : '' }));
      }
    },
    addFromCatalog: async el => {
      const key = el.dataset.key; if (!key || !S.store.addFromCatalog) return;
      el.disabled = true;
      const id = await guard(S.store.addFromCatalog(S.gid, key));
      if (id) { const x = ((S.cat && S.cat.list) || []).find(y => y.key === key); toast(t('catPickDone', { r: x ? x.name : '' })); }
      el.disabled = false;
    },
    cartPersonOrder: el => { const f = el.closest('form'); if (!f) return; f.dataset.then = 'order'; f.requestSubmit(); },
    countRemind: el => {
      const c = cartById(el.dataset.id), k = el.dataset.key; if (!c || !k || !isHost(c)) return;
      c.remindN = Object.assign({}, c.remindN, { [k]: remindN(c, k) + 1 }); c.reminded = Object.assign({}, c.reminded, { [k]: Date.now() });   // show it right away
      render(true);
      S.store.patchCart(S.gid, c.id, { ['remindN.' + k]: c.remindN[k], ['reminded.' + k]: c.reminded[k] }).catch(e => console.warn(e));
    },
    ledgerToggle: el => { S.ledgerOpen = S.ledgerOpen === el.dataset.key ? null : el.dataset.key; render(true); },
    ledgerRefresh: () => loadLedger(),
    ledgerGroup: el => { setGroup(el.dataset.id, true); go('money'); },
    // someone paid everything they owe me (all groups together): record it on their latest order (same as the group screen)
    ledgerRecord: async el => {
      const key = el.dataset.key;
      const { P, gOf, carts, al } = ledgerAll();
      const p = P[key]; if (!p) return;
      const inp = document.getElementById('lamt_' + key);
      const amt = C.round2(C.num(inp ? inp.value : -p.balance));
      if (!(amt > 0)) return toast(t('lpNeedAmt'), 'warn');
      const last = p.carts.slice().sort((a, b) => (b.at || 0) - (a.at || 0))[0];
      const c = carts.find(x => x.id === (last || {}).id), gid = c && (gOf[c.id] || {}).gid; if (!c || !gid) return;
      const raw = ((gOf[c.id] || {}).carts || []).find(x => x.id === c.id) || c;
      const realKey = Object.keys(raw.members || {}).concat(Object.keys(raw.invoices || {})).find(k => k === key || (al || {})[k] === key) || key;
      const prev = (raw.payments || {})[realKey];
      const ok = await guardOk(S.store.patchCart(gid, c.id, { ['payments.' + realKey]: C.addPayment(prev && prev.status === 'reported' ? C.rejectPayment(prev) : prev, amt, S.payMethod['l_' + key] || 'cash', 'confirmed', me()) }));
      if (ok) {
        if (S.lamt) delete S.lamt[key];
        const rest = C.round2(-p.balance - amt);
        toast(rest > 0.009 ? t('lpLeft', { a: money(rest) }) : rest < -0.009 ? t('lpWallet', { a: money(-rest) }) : t('lpClear'));
        loadLedger();
      }
    },
    // admin: one tap = the fixed group's order from this restaurant
    quickStart: el => {
      const r = S.restaurants.find(x => x.id === el.dataset.id); if (!r || !isAdmin()) return;
      startCart(Object.assign(newCartBase(groupClose(r), ''), snapshotOf(r), { stage: 'ordering' }));
    },
    // member: leave the group's order (tap twice), then pick a restaurant to order alone
    goSolo: el => {
      const c = cartById(el.dataset.id); if (!c) return;
      if (S.confirmKey !== 'solo:' + c.id) { S.confirmKey = 'solo:' + c.id; return render(true); }
      S.confirmKey = null;
      const m = memberFor(c, me()); m.status = 'out'; m.items = []; m.done = true; saveMember(c, me(), m);
      go('home');
    },
    backToGroup: el => {
      const c = cartById(el.dataset.id); if (!c) return;
      const m = memberFor(c, me()); m.status = 'in'; m.done = false; saveMember(c, me(), m);
      go('cart', { id: c.id, tab: 'mine' });
    },
    soloStart: el => {
      const r = S.restaurants.find(x => x.id === el.dataset.id); if (!r) return;
      const p = S.profile || {};
      const cart = Object.assign(newCartBase(defaultClose(), t('soloMine')), snapshotOf(r), { stage: 'ordering', solo: true, payInfo: {}, tqFee: { mode: 'pct', value: 0 }, hostFee: 0 });
      cart.members = { [me()]: { name: p.name, phone: p.phone || '', status: 'in', items: [], done: false, at: Date.now() } };
      startCart(cart);
    },
    // admin: same order, same people, another restaurant
    changeRestOpen: () => { S.route.change = !S.route.change; S.confirmKey = null; render(true); },
    changeRest: async el => {
      if (!curCart().solo) return toast(t('restFixed'), 'warn');
      const c = curCart(), r = S.restaurants.find(x => x.id === el.dataset.id); if (!c || !r || !isHost(c)) return;
      const ordered = Object.values(c.members || {}).filter(m => (m.items || []).length).length;
      if (ordered && S.confirmKey !== 'chg:' + r.id) { S.confirmKey = 'chg:' + r.id; return render(true); }
      const p = Object.assign(snapshotOf(r), { stage: 'ordering', closesAt: Math.max(c.closesAt, Date.now() + 15 * 60000) });
      // everyone starts over on the new menu (who said "not eating" stays out)
      const members = {};
      for (const [k, m] of Object.entries(c.members || {})) members[k] = Object.assign({}, m, { items: [], done: m.status === 'out', at: Date.now() });
      p.members = members;
      S.route.change = false; S.confirmKey = null;
      if (await guardOk(S.store.patchCart(S.gid, c.id, p))) toast(t('restChanged', { r: r.name }));
    },
    /* same restaurant, another source (Talabat ⇄ the restaurant itself): nobody orders again.
       Prices come from the order's own copy of the menus, charges from the new source; items it doesn't sell
       come out of those people's baskets (they get a reminder), and switching back returns them. */
    switchSource: async el => {
      const c = curCart(); if (!c || !isHost(c) || srcLocked(c)) return;
      const I = srcInfo(c), id = el.dataset.id;
      if (id === I.cur) { S.confirmKey = null; return render(true); }
      const sx = I.list.find(x => x.id === id); if (!sx) return;
      const res = C.switchSource(c, I.menuAll, id, I.def, I.cur);
      if (res.affected.length && S.confirmKey !== 'src:' + id) { S.confirmKey = 'src:' + id; return render(true); }
      S.confirmKey = null;
      const p = { source: id, srcDef: I.def, srcList: I.list, menuAll: I.menuAll, menu: res.menu, members: res.members, sourceAt: Date.now(),
        estimate: Object.assign({ delivery: 0, service: 0, taxPct: 0, tip: 0 }, sx.fees || {}) };
      if ((c.charges || []).length) p.charges = chargesFromEstimate(Object.assign({}, c, p));
      const hadInv = c.invoices && Object.keys(c.invoices).length;
      if (hadInv) { p.invoices = null; p.invoicesAt = null; }
      const reopen = res.affected.length && stageOf(c) !== 'ordering';
      if (reopen) { p.stage = 'ordering'; p.closesAt = Math.max(c.closesAt, Date.now() + 15 * 60000); }
      if (await guardOk(S.store.patchCart(S.gid, c.id, p))) {
        toast(t(reopen ? 'srcSwitchedReopen' : 'srcSwitched', { s: srcName(sx) }));
        if (hadInv) setTimeout(() => toast(t('srcInvoicesReset')), 1800);
      }
    }
  });

  /* ---------- events ---------- */
  document.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('a[href*="%5B%5BL%3A"]');
    if (a) a.setAttribute('href', fillLeft(a.getAttribute('href')));
  }, true);
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || !$('#app').contains(el) || el.disabled) return;
    const fn = actions[el.dataset.act];
    if (!fn) return;
    if (el.tagName === 'A' && el.dataset.keep) { setTimeout(() => fn(el), 0); return; }   // open the link and also act
    e.preventDefault(); fn(el);
  });
  document.addEventListener('change', e => {
    const el = e.target.closest('[data-change]');
    if (!el || (el._handled === true && el.type === 'file' && !document.body.contains(el))) return;
    const fn = changes[el.dataset.change];
    if (fn) fn(el);
    if (S.route.name === 'restaurant' && S.draft && !el.dataset.input) saveBarState();
  });
  document.addEventListener('input', e => {
    const el = e.target;
    if (!el.dataset) return;
    // restaurant editor: any change to the restaurant brings Save back; leaving it as it was hides Save again
    if (S.route.name === 'restaurant' && S.draft && !el.dataset.input && el.closest('#app')) saveBarState();
    if (el.dataset.input === 'edSearch') { S.edQuery = el.value; applyEdSearch(); }
    else if (el.dataset.input === 'aiName') aiDupeHint(el.value);
    else if (el.dataset.input === 'search') {
      S.menuQuery = el.value;
      const q = el.value.trim().toLowerCase();
      let any = false;
      document.querySelectorAll('.menu-item').forEach(li => { const show = !q || li.dataset.name.includes(q); li.hidden = !show; if (show) any = true; });
      document.querySelectorAll('[data-group]').forEach(g => { g.hidden = !g.querySelector('.menu-item:not([hidden])'); });
      const nm = $('#no-match'); if (nm) nm.hidden = any;
    } else if (el.dataset.input === 'admSearch') {
      S.adm.q = el.value;
      const q = el.value.trim().toLowerCase(), qd = q.replace(/\D/g, '').replace(/^0/, '');
      document.querySelectorAll('.adm-person').forEach(li => { li.hidden = !!q && !li.dataset.name.includes(q) && !(qd && li.dataset.phone.includes(qd)); });
    } else if (el.dataset.input === 'addQ') {
      S.addQ = el.value;
      const q = C.normName(el.value), qd = el.value.replace(/\D/g, '');
      let any = false;
      document.querySelectorAll('.known-list .person').forEach(li => { const show = !q || li.dataset.name.includes(q) || (qd.length > 2 && li.dataset.phone.includes(qd)); li.hidden = !show; if (show) any = true; });
      const nm = $('#add-none'); if (nm) nm.hidden = any;
    } else if (el.dataset.input === 'xferQ') {
      const q = C.normName(el.value);
      document.querySelectorAll('.xfer-list li').forEach(li => { li.hidden = !!q && !li.dataset.name.includes(q); });
    } else if (el.dataset.input === 'swapQ') {
      const q = C.normName(el.value);
      document.querySelectorAll('.swap-list li').forEach(li => { li.hidden = !!q && !li.dataset.name.includes(q); });
    } else if (el.dataset.input === 'qkQ' || el.dataset.input === 'qkPQ') {
      const q = C.normName(el.value), qd = el.value.replace(/\D/g, '');
      document.querySelectorAll(el.dataset.input === 'qkQ' ? '.qk-rests li' : '.qk-people li').forEach(li => { li.hidden = !!q && !li.dataset.name.includes(q) && !(qd.length > 2 && (li.dataset.phone || '').includes(qd)); });
    } else if (el.dataset.input === 'restSearch') {
      S.restQuery = el.value;
      const q = el.value.trim().toLowerCase();
      document.querySelectorAll('.pick, .pick-wrap').forEach(p => { p.hidden = !!q && !p.dataset.name.includes(q); });
    }
  });
  document.addEventListener('submit', e => {
    const form = e.target.closest('form[data-submit]');
    if (!form) return;
    e.preventDefault();
    const fn = submits[form.dataset.submit];
    if (fn) fn(form);
  });
  function isTyping() {
    const ae = document.activeElement;
    return !!ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && !['checkbox', 'radio', 'button'].includes(ae.type);
  }
  function catchUp() { if (S.dirty && !pressing && !isTyping()) render(); }
  document.addEventListener('focusout', () => { setTimeout(catchUp, 120); });
  // hold back background redraws while something is being pressed, so the tap/click always lands
  // (e.g. pressing "Add" right after typing: a redraw between press and release used to eat the click and the typed text)
  const press = () => { pressing = true; clearTimeout(pressT); pressT = setTimeout(() => { pressing = false; catchUp(); }, 3000); };
  const release = () => { clearTimeout(pressT); pressT = setTimeout(() => { pressing = false; catchUp(); }, 60); };
  document.addEventListener('pointerdown', press, true);
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);

  /* ---------- data subscriptions ---------- */
  let groupUnsubs = [];
  /* ---------- "I want breakfast": pick a restaurant, pick people, go (no group to name, no settings) ---------- */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function waitFor(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < (ms || 12000)) { const v = fn(); if (v) return v; await sleep(150); } return null; }
  const phKey = p => (p ? C.waPhone(p) : '');
  // the names numbers are registered under (cached): a registered person always shows with his own name
  async function regNames(phones) {
    S.regNames = S.regNames || {};
    const ask = Array.from(new Set((phones || []).map(phKey).filter(p => p && !(p in S.regNames))));
    if (ask.length && S.store.lookupPhones) {
      for (let i = 0; i < ask.length; i += 100) {
        try {
          const got = (await S.store.lookupPhones(ask.slice(i, i + 100))) || [];
          ask.slice(i, i + 100).forEach(p => { S.regNames[p] = null; });
          for (const r of got) S.regNames[phKey(r.phone)] = { uid: r.uid, name: r.name };
        } catch (e) { console.warn(e); break; }
      }
    }
    return S.regNames;
  }
  const regOf = ph => (S.regNames || {})[phKey(ph)] || null;
  const myQuickGroup = () => (S.groups || []).find(g => g.quick && g.ownerId === me() && !g.deletedAt);
  // everyone I already order with: the people in my group orders (one row a number)
  function qkKnown() {
    const out = new Map(), mine = phKey(S.profile.phone);
    const qg = myQuickGroup();
    const groups = (S.groups || []).slice().sort((a, b) => (b === qg) - (a === qg));
    for (const g of groups) for (const r of Object.values(g.roster || {})) {
      const ph = phKey(r && r.phone);
      if (!ph || ph === mine || out.has(ph)) continue;
      out.set(ph, { phone: ph, name: r.name, from: g.quick ? '' : g.name });
    }
    return Array.from(out.values());
  }
  function qkState() {
    if (!S.qk) {
      S.qk = { step: 1, sel: {} };
      const qg = myQuickGroup();   // last time's people are ticked already
      if (qg) for (const r of Object.values(qg.roster || {})) { const ph = phKey(r && r.phone); if (ph && ph !== phKey(S.profile.phone)) S.qk.sel[ph] = { phone: ph, name: r.name }; }
    }
    return S.qk;
  }
  function qkRests() {
    if (S.store.catalogList) { loadCatalog(); return ((S.cat && S.cat.list) || []).map(x => ({ key: x.key, name: x.name, items: x.items })); }
    return (S.restaurants || []).filter(r => (r.items || []).length).map(r => ({ key: 'id:' + r.id, name: r.name, items: r.items.length, src: r }));
  }
  function walletBlock(w) {
    const p = (w && w.pay) || {};
    return `<section class="panel tqw-block">
      <p class="label">⛔ ${esc(t('tqwBlockedT'))}</p>
      <p>${esc(t('tqwBlockedP', { a: money(w.owed), l: money(w.limit) }))}</p>
      ${p.instapayLink ? `<a class="primary block" href="${esc(p.instapayLink)}" target="_blank" rel="noopener">💳 ${esc(t('tqwPayInsta'))}</a>` : ''}
      ${p.instapay ? `<p class="muted small-text">${esc(t('tqwPayTo', { h: p.instapay, n: p.name || '' }))}</p>` : ''}
      <button class="secondary block" data-act="nav" data-to="money">${esc(t('tqwOpen'))}</button>
    </section>`;
  }
  function viewQuick() {
    const Q = qkState();
    loadTqWallet();
    const head = `<h1>🍳 ${esc(t('qkTitle'))}</h1>
      <ol class="qk-steps"><li class="${Q.step === 1 ? 'on' : 'done'}">${esc(t('qkStep1'))}</li><li class="${Q.step === 2 ? 'on' : ''}">${esc(t('qkStep2'))}</li></ol>`;
    if (Q.blocked) return head + walletBlock(Q.blocked);
    if (Q.step === 1) {
      const list = byRating(qkRests(), r => r.name);
      const shown = list;
      return `${head}
        <p class="muted small-text">${esc(t('qkPickRest'))}</p>
        ${list.length > 6 ? `<input class="search" id="qk-q" data-input="qkQ" value="" placeholder="${esc(t('searchRest'))}">` : ''}
        ${!list.length ? (S.cat && !S.cat.busy ? `<p class="empty">${esc(t('noRestaurants'))}</p>` : `<div class="loading" aria-busy="true"></div>`)
          : `<ul class="rest-list qk-rests">${shown.map(r => `<li data-name="${esc(C.normName(r.name))}"><button class="row-link" data-act="qkRest" data-key="${esc(r.key)}">
              <span class="rl-main"><strong>${esc(r.name)} ${starBadge(r.name)}</strong><small class="muted">${esc(t('itemsCount', { n: r.items }))}</small></span><span aria-hidden="true">‹</span></button></li>`).join('')}</ul>`}`;
    }
    // step 2: who's eating
    const known = qkKnown();
    if (!Q.looked) { Q.looked = 1; regNames(known.map(p => p.phone).concat(Object.keys(Q.sel))).then(() => { Q.looked = 2; render(true); }); }
    const nm = p => (regOf(p.phone) || {}).name || p.name;
    const sel = Object.values(Q.sel);
    const rows = known;
    const row = p => {
      const on = !!Q.sel[p.phone], reg = regOf(p.phone);
      return `<li class="person qk-person${on ? ' on' : ''}" data-name="${esc(C.normName(nm(p)))}" data-phone="${esc(localPhone(p.phone))}"><button class="qk-tog" data-act="qkTog" data-ph="${esc(p.phone)}" data-name="${esc(nm(p))}" aria-pressed="${on}">
        <span class="qk-tick" aria-hidden="true">${on ? '✓' : ''}</span>
        <span class="p-main"><strong>${esc(nm(p))}</strong><small class="muted tnum" dir="ltr">${esc(localPhone(p.phone))}</small>${reg ? `<small class="ok-text">✓ ${esc(t('qkReg'))}</small>` : S.store.lookupPhones && Q.looked === 2 ? `<small class="muted">${esc(t('qkNotReg'))}</small>` : ''}</span>
      </button></li>`;
    };
    return `${head}
      <div class="panel qk-rest"><span>🍽️ <strong>${esc(Q.rname)}</strong></span><button class="ghost small" data-act="qkBack">${esc(t('qkChange'))}</button></div>
      <section class="panel">
        <div class="section-head"><p class="label">${esc(t('qkWho'))}</p><span class="chip tnum">${sel.length}</span></div>
        ${known.length > 6 ? `<input class="search" id="qk-pq" data-input="qkPQ" value="" placeholder="${esc(t('addSearchPh'))}">` : ''}
        ${known.length ? `<ul class="people qk-people">${rows.map(row).join('')}</ul>` : `<p class="muted small-text">${esc(t('qkNoKnown'))}</p>`}
        ${sel.filter(p => !known.some(k => k.phone === p.phone)).length ? `<ul class="people qk-people">${sel.filter(p => !known.some(k => k.phone === p.phone)).map(row).join('')}</ul>` : ''}
      </section>
      <section class="panel">
        <p class="label">➕ ${esc(t('qkAddNew'))}</p>
        <form class="form" data-submit="qkAdd" novalidate>
          <div class="grid2">
            <label class="field"><span>${esc(t('qkPhone'))}</span><input name="phone" type="tel" dir="ltr" placeholder="01xxxxxxxxx" autocomplete="off"></label>
            <label class="field"><span>${esc(t('qkNameOpt'))}</span><input name="name" autocomplete="off"></label>
          </div>
          <p class="muted small-text">${esc(t('qkAddHint'))}</p>
          <button class="secondary block" type="submit">${plusIcon()} ${esc(t('addBtn'))}</button>
        </form>
        ${hasContacts() ? `<button class="ghost block" data-act="pickContacts" data-to="quick">📇 ${esc(t('addPickContacts'))}</button>` : ''}
      </section>
      <button class="primary block big" data-act="qkGo"${Q.busy ? ' disabled' : ''}>${Q.busy ? esc(t('qkStarting')) : '🚀 ' + esc(sel.length ? t('qkGo', { n: sel.length }) : t('qkGo0'))}</button>
      <p class="muted small-text center">${esc(!isSiteAdmin() && S.tqw && S.tqw.w && S.tqw.w.show ? t('qkHintFee') : t('qkHintAdmin'))}</p>`;
  }
  async function qkAddPeople(rows) {
    const Q = qkState(), mine = phKey(S.profile.phone);
    await regNames(rows.map(r => r.phone));
    let n = 0, dup = 0;
    for (const r of rows) {
      const ph = phKey(r.phone);
      if (!ph || ph === mine) continue;
      if (Q.sel[ph]) { dup++; continue; }
      const reg = regOf(ph);
      Q.sel[ph] = { phone: ph, name: (reg && reg.name) || r.name || localPhone(ph) }; n++;
    }
    render(true);
    return { n, dup };
  }
  // the restaurant inside my quick group: already there, or copied in from Tarweeqa's list
  async function qkRestaurant(gid, Q) {
    const nk = s => String(s || '').replace(/\s+/g, '');
    const have = () => S.restaurants.find(r => !r.deletedAt && nk(r.name) === nk(Q.rname) && (r.items || []).length);
    let r = await waitFor(() => S.gid === gid && S.group && have(), 2500);
    if (r) return r;
    if (Q.src) { await S.store.saveRestaurant(gid, Object.assign({}, Q.src, { id: undefined })); }
    else { const id = await S.store.addFromCatalog(gid, Q.key); const r2 = await waitFor(() => S.restaurants.find(x => x.id === id) || have()); if (r2) return r2; }
    return waitFor(have);
  }
  Object.assign(actions, {
    wantBreakfast: () => { S.qk = null; go('quick'); },
    qkRest: el => {
      const Q = qkState(), r = qkRests().find(x => x.key === el.dataset.key); if (!r) return;
      Object.assign(Q, { step: 2, key: r.key, rname: r.name, src: r.src || null }); render(true); window.scrollTo(0, 0);
    },
    qkBack: () => { qkState().step = 1; render(true); },
    qkTog: el => {
      const Q = qkState(), ph = el.dataset.ph;
      if (Q.sel[ph]) delete Q.sel[ph]; else Q.sel[ph] = { phone: ph, name: el.dataset.name };
      render(true);
    },
    qkGo: async () => {
      const Q = qkState(); if (Q.busy) return;
      const sel = Object.values(Q.sel);
      if (!sel.length) return toast(t('qkNeedPeople'), 'warn');
      Q.busy = true; render(true);
      try {
        // the Tarweeqa wallet comes first: past the limit, no new group order until it's paid
        if (!isSiteAdmin() && S.store.walletMe) {
          const w = await S.store.walletMe().catch(() => null);
          if (w) S.tqw = { w, at: Date.now() };
          if (w && w.show !== false && w.enforce && C.num(w.owed) >= C.num(w.limit)) { Q.blocked = w; return; }
        }
        let g = myQuickGroup(), gid = g && g.id;
        if (!gid) {
          const uid = me();
          gid = await S.store.createGroup({ name: t('qkGroupName', { name: S.profile.name }), quick: true, ownerId: uid, adminIds: [uid], memberUids: [uid],
            roster: { [uid]: { name: S.profile.name, phone: S.profile.phone, joinedAt: Date.now() } }, notOrdering: [], createdAt: Date.now() });
          if (!gid) throw new Error('group');
        }
        if (S.gid !== gid) setGroup(gid, true);
        const grp = await waitFor(() => S.gid === gid && S.group);
        if (!grp) throw new Error('group');
        const r = await qkRestaurant(gid, Q);
        if (!r) throw new Error('restaurant');
        // the people: one roster row a number (registered names), nobody twice
        const roster = Object.assign({}, S.group.roster || {}), patchR = {}, keyOf = {};
        for (const [k, v] of Object.entries(roster)) { const ph = phKey(v && v.phone); if (ph && !keyOf[ph]) keyOf[ph] = k; }
        for (const p of sel) {
          if (keyOf[p.phone]) { if (roster[keyOf[p.phone]].name !== p.name && roster[keyOf[p.phone]].guest) patchR['roster.' + keyOf[p.phone] + '.name'] = p.name; continue; }
          const k = 'g_' + rid(8); keyOf[p.phone] = k;
          patchR['roster.' + k] = { name: p.name, phone: localPhone(p.phone), guest: true, joinedAt: Date.now() };
          roster[k] = patchR['roster.' + k];
        }
        if (Object.keys(patchR).length) await S.store.patchGroup(gid, patchR);
        const want = new Set(sel.map(p => keyOf[p.phone]).concat([me()]));
        const cart = Object.assign(newCartBase(groupClose(r), ''), snapshotOf(r), { stage: 'ordering' }, payerDefaults());
        for (const [k, v] of Object.entries(roster)) if (!want.has(k)) cart.members[k] = { name: v.name, phone: v.phone || '', status: 'out', items: [], done: true, at: Date.now() };
        const id = await S.store.createCart(gid, cart);
        S.qk = null;
        if (id) { toast(t('qkStarted')); go('cart', { id, tab: 'people' }); }
      } catch (e) {
        if (/tq_debt_limit/.test(String(e && (e.message || e)))) { Q.blocked = (S.store.walletMe && await S.store.walletMe().catch(() => null)) || { owed: 50, limit: 50 }; }
        else { console.warn(e); toast(t('qkFailed'), 'warn'); }
      } finally { if (S.qk) { S.qk.busy = false; render(true); } }
    }
  });
  Object.assign(submits, {
    qkAdd: async form => {
      const phone = form.phone.value.trim(), name = form.name.value.trim();
      if (!C.isValidPhone(phone)) return toast(t('errPhone'), 'warn');
      await regNames([phone]);
      const reg = regOf(phone);
      if (!reg && !name) return toast(t('qkNeedName'), 'warn');
      const { n, dup } = await qkAddPeople([{ phone, name }]);
      if (dup) return toast(t('qkDup'), 'warn');
      if (n) { form.reset(); toast(reg ? t('qkAddedReg', { name: reg.name }) : t('personAddedOnly', { name })); }
    }
  });

  /* ---------- the Tarweeqa wallet: the commission a host owes Tarweeqa (not the everyday balances) ---------- */
  async function loadTqWallet(force) {
    if (!S.store.walletMe || isSiteAdmin()) return;
    if (!force && S.tqw && (S.tqw.busy || Date.now() - (S.tqw.at || 0) < 60000)) return;
    S.tqw = Object.assign({}, S.tqw, { busy: true });
    try { S.tqw = { w: await S.store.walletMe(), at: Date.now() }; } catch (e) { console.warn(e); S.tqw = { at: Date.now() }; }
    scheduleRender();
  }
  function tqWalletCard() {
    if (!S.store.walletMe || isSiteAdmin()) return '';
    loadTqWallet();
    const w = S.tqw && S.tqw.w;
    if (!w || w.show === false || (!C.num(w.owed) && !(w.tx || []).length)) return '';
    const owed = C.num(w.owed), lim = C.num(w.limit) || 50, pct = Math.max(0, Math.min(100, owed / lim * 100));
    const p = w.pay || {};
    const blocked = !!w.enforce && owed >= lim;
    const kindName = x => x.kind === 'fee' ? t('tqwFee') : x.kind === 'pay' ? t('tqwPay') : t('tqwAdjust');
    return `<section class="panel tqw${blocked ? ' warn' : ''}">
      <div class="section-head"><h2>🏦 ${esc(t('tqwTitle'))}</h2><b class="tnum">${esc(money(owed))}</b></div>
      <p class="muted small-text">${esc(t(w.enforce ? 'tqwExplain' : 'tqwExplainFree', { f: money(w.userFee || 2), l: money(lim) }))}</p>
      ${w.enforce ? `<div class="tqw-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${lim}" aria-valuenow="${owed}"><span style="width:${pct.toFixed(0)}%"></span></div>
      <p class="small-text tnum">${esc(blocked ? t('tqwBlockedShort') : t('tqwLeft', { a: money(Math.max(0, lim - owed)) }))}</p>` : ''}
      ${C.num(w.pending) > 0 ? `<p class="muted small-text">⏳ ${esc(t('tqwPending', { a: money(w.pending) }))}</p>` : ''}
      ${owed > 0 ? `${p.instapayLink ? `<a class="primary block" href="${esc(p.instapayLink)}" target="_blank" rel="noopener">💳 ${esc(t('tqwPayInsta'))}</a>` : ''}
        ${p.instapay ? `<p class="muted small-text">${esc(t('tqwPayTo', { h: p.instapay, n: p.name || '' }))}</p>` : ''}
        <form class="form tqw-form" data-submit="tqwReport" novalidate>
          <div class="grid2">
            <label class="field"><span>${esc(t('tqwAmount'))}</span><input name="amount" class="tnum" inputmode="decimal" value="${esc(C.fmtMoney(Math.max(0, owed - C.num(w.pending))))}"></label>
            <label class="field"><span>${esc(t('tqwNote'))}</span><input name="note" autocomplete="off"></label>
          </div>
          <button class="secondary block" type="submit">✓ ${esc(t('tqwIPaid'))}</button>
        </form>` : ''}
      ${(w.tx || []).length ? `<details class="set-det"><summary>${esc(t('tqwHistory'))}</summary><ul class="tqw-tx">${w.tx.slice(0, 30).map(x => `<li class="${x.status === 'rejected' ? 'muted' : ''}">
          <span>${esc(kindName(x))}${x.note ? ` <small class="muted">${esc(x.note)}</small>` : ''}<small class="muted">${esc(fmtAgo(x.at))}${x.status === 'reported' ? ' · ' + esc(t('tqwWaiting')) : x.status === 'rejected' ? ' · ' + esc(t('tqwRejected')) : ''}</small></span>
          <b class="tnum">${esc((C.num(x.amount) > 0 ? '+' : '−') + C.fmtMoney(Math.abs(C.num(x.amount))))}</b></li>`).join('')}</ul></details>` : ''}
    </section>`;
  }
  Object.assign(submits, {
    tqwReport: async form => {
      const a = C.round2(C.num(C.latinDigits(form.amount.value)));
      if (!(a > 0)) return toast(t('lpNeedAmt'), 'warn');
      if (await guardOk(S.store.walletReport(a, form.note.value.trim()))) { toast(t('tqwReported')); loadTqWallet(true); }
    }
  });

  /* site admin: everyone's Tarweeqa wallet, payments to confirm, record a payment by hand */
  async function loadTqAdmin() {
    const A = S.adm; if (!A || A.twBusy || !S.store.walletAdmin) return;
    A.twBusy = true;
    try { A.tw = await S.store.walletAdmin(); A.twErr = false; } catch (e) { console.warn(e); A.twErr = true; }
    A.twBusy = false;
    if (S.route.name === 'admin') render(true);
  }
  // what's happening: the latest group orders run by people other than the site admin
  function twActivity(W) {
    const list = W.orders || [];
    const A = S.adm, f = A.twF || 'all';
    const day = 86400000, now = Date.now();
    const shown = list.filter(o => f === 'all' || (f === 'today' ? now - o.at < day : f === 'open' ? ['ordering', 'locked', 'ordered'].includes(o.stage) && now - o.at < day : true));
    const todayN = list.filter(o => now - o.at < day).length;
    const stageName = s => ({ ordering: t('twStOrdering'), locked: t('twStLocked'), ordered: t('twStOrdered'), settled: t('twStSettled'), cancelled: t('twStCancelled') }[s] || s);
    return `<section class="stack tw-act">
      <div class="section-head"><h2>📡 ${esc(t('twActivity'))}</h2><span class="chip tnum">${esc(t('twToday', { n: todayN }))}</span></div>
      <div class="seg small">${[['all', t('twFAll')], ['today', t('twFToday')], ['open', t('twFOpen')]].map(([k, l]) => `<button class="${f === k ? 'on' : ''}" data-act="twF" data-f="${k}">${esc(l)}</button>`).join('')}</div>
      ${shown.length ? `<ul class="tw-orders">${shown.slice(0, A.twLim || 20).map(o => `<li class="tw-o st-${esc(o.stage)}">
          <div class="tw-o-top"><strong>${esc(o.host)}</strong><span class="chip">${esc(stageName(o.stage))}</span></div>
          <small class="muted">🍽️ ${esc(o.rest)}${o.group ? ' · 👥 ' + esc(o.group) : ''} · ${esc(fmtAgo(o.at))}</small>
          <div class="tw-o-nums tnum"><span>${esc(t('twPeopleN', { n: o.people }))}</span><span>${esc(t('twValue', { a: money(o.value) }))}</span><b>${esc(t('twFeeIs', { a: (!o.fee && !['settled', 'cancelled'].includes(o.stage) ? '≈ ' : '') + money(o.fee || (o.stage === 'cancelled' ? 0 : Math.max(0, o.people - 1) * C.num(W.userFee))) }))}</b></div>
        </li>`).join('')}</ul>${shown.length > (A.twLim || 20) ? `<button class="ghost small block" data-act="twMore">${esc(t('addMore', { n: shown.length - (A.twLim || 20) }))}</button>` : ''}`
        : `<p class="empty small">${esc(t('twNoOrders'))}</p>`}
    </section>`;
  }

  const keepRateComment = id => { const ta = document.getElementById('rtc_' + id); if (ta && S.rateDraft && S.rateDraft[id]) S.rateDraft[id].comment = ta.value; };
  /* ---------- rating the restaurant after eating ----------
     Everyone who ate from an order is asked once (on Today and in the order): stars, "order from it again?", quick tags,
     👍/👎 per item they ate, a comment. Ratings count per restaurant across the whole site (tq_ratings), so good
     restaurants show their stars to everyone and come first when picking; the site admin sees the full picture. */
  const restKey = s => String(s || '').toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[^\p{L}\p{N}؀-ۿ]+/gu, '');
  const RATE_TAGS = { good: ['tasty', 'amount', 'price', 'hot', 'fast'], bad: ['late', 'pricey', 'small', 'cold', 'wrong'] };
  async function loadRatings(force) {
    if (!S.store.ratingsSummary) return;
    if (!force && S.rt && (S.rt.busy || Date.now() - (S.rt.at || 0) < 120000)) return;
    S.rt = Object.assign({}, S.rt, { busy: true });
    try {
      const r = await S.store.ratingsSummary();
      const rests = {}; for (const x of (r && r.rests) || []) rests[restKey(x.name) || x.key] = x;
      S.rt = { rests, mine: (r && r.mine) || {}, at: Date.now() };
    } catch (e) { console.warn(e); S.rt = { off: true, rests: {}, mine: {}, at: Date.now() }; }
    scheduleRender();
  }
  const rateOf = name => { if (!S.rt) loadRatings(); const x = S.rt && S.rt.rests && S.rt.rests[restKey(name)]; return x && C.num(x.n) ? x : null; };
  // the restaurant people want: average pulled toward 3.5 while it has few ratings, plus who'd order again
  function rateScore(x) {
    if (!x) return 0;
    const n = C.num(x.n), avg = C.num(x.avg);
    const bay = (avg * n + 3.5 * 3) / (n + 3);
    const again = C.num(x.againN) ? C.num(x.againYes) / C.num(x.againN) : 0.5;
    return C.round2(bay + (again - 0.5));
  }
  const byRating = (list, nameOf) => list.map((r, i) => ({ r, i, sc: rateScore(rateOf(nameOf(r))) }))
    .sort((a, b) => (b.sc - a.sc) || (a.i - b.i)).map(x => x.r);
  function starBadge(name) {
    const x = rateOf(name); if (!x) return '';
    const again = C.num(x.againN) ? Math.round(C.num(x.againYes) / C.num(x.againN) * 100) : null;
    return `<span class="rt-badge tnum" title="${esc(t('rtBadgeTip', { n: x.n }))}">★ ${esc(C.num(x.avg).toFixed(1))} <small>(${esc(x.n)})</small>${again != null && C.num(x.againN) >= 2 ? ` <small>· ${esc(t('rtAgainPct', { p: again }))}</small>` : ''}</span>`;
  }
  const starsTxt = n => '★★★★★'.slice(0, n) + '☆☆☆☆☆'.slice(0, 5 - n);
  // orders I ate from and haven't rated: placed, the food came (or it's been a while), in the last 5 days
  function rateDue() {
    if (!S.store.rate || !S.rt || S.rt.off) { loadRatings(); return []; }
    const now = Date.now(), skipT = LS.get('tarweeqa.rateLater') || {};
    return S.carts.filter(c => {
      if (!['ordered', 'settled'].includes(c.stage) || !c.restaurant) return false;
      const m = (c.members || {})[me()];
      if (!m || m.status === 'out' || !(m.items || []).length) return false;
      if (S.rt.mine[c.id] || (S.rateSent || {})[c.id]) return false;
      if (skipT[c.id] && now < skipT[c.id]) return false;
      const since = C.num(c.arrivedAt) || (C.num(c.orderedAt || c.closesAt) + 60 * 60000);
      return now >= since && now - C.num(c.createdAt) < 5 * 86400000;
    }).sort((a, b) => b.createdAt - a.createdAt);
  }
  function rateCard(c, compact) {
    const sent = (S.rateSent || {})[c.id] || (S.rt && S.rt.mine && S.rt.mine[c.id]);
    if (sent) return sent.skipped ? '' : `<p class="banner ok rt-done"><span>⭐ ${esc(t('rtThanks', { rest: c.restaurant.name }))} <b class="rt-stars-sm">${starsTxt(C.num(sent.stars))}</b></span></p>`;
    if (!rateDue().some(x => x.id === c.id)) return '';
    const D = (S.rateDraft = S.rateDraft || {})[c.id] || {};
    const st = C.num(D.stars);
    const mine = [...new Set((((c.members || {})[me()] || {}).items || []).map(i => i.name).filter(Boolean))].slice(0, 12);
    const tags = st ? (st >= 4 ? RATE_TAGS.good.concat(RATE_TAGS.bad.slice(0, 2)) : RATE_TAGS.bad.concat(RATE_TAGS.good.slice(0, 2))) : [];
    return `<section class="panel rate-card${compact ? ' compact' : ''}" data-cid="${esc(c.id)}">
      <div class="rt-head">${restLogo(c, c.restaurant.name, 'sm')}<span><strong>${esc(t('rtAsk', { rest: c.restaurant.name }))}</strong><small class="muted">${esc(fmtDay(c.createdAt))} · ${esc(t('rtWhy'))}</small></span></div>
      <div class="rt-stars" role="radiogroup" aria-label="${esc(t('rtStarsLbl'))}">${[1, 2, 3, 4, 5].map(n => `<button class="rt-star${n <= st ? ' on' : ''}" role="radio" aria-checked="${n === st}" aria-label="${n}" data-act="rateStar" data-id="${esc(c.id)}" data-n="${n}">★</button>`).join('')}
        ${st ? `<small class="rt-word">${esc(t('rtWord' + st))}</small>` : ''}</div>
      ${st ? `<div class="rt-q"><span>${esc(t('rtAgainQ'))}</span>
          <button class="secondary small${D.again === true ? ' on' : ''}" data-act="rateAgain" data-id="${esc(c.id)}" data-v="1">👍 ${esc(t('rtYes'))}</button>
          <button class="secondary small${D.again === false ? ' on' : ''}" data-act="rateAgain" data-id="${esc(c.id)}" data-v="0">👎 ${esc(t('rtNo'))}</button></div>
        <div class="rt-tags">${tags.map(k => `<button class="rt-tag${(D.tags || []).includes(k) ? ' on' : ''}" data-act="rateTag" data-id="${esc(c.id)}" data-k="${k}">${esc(t('rtTag_' + k))}</button>`).join('')}</div>
        ${mine.length ? `<div class="rt-items"><p class="label">${esc(t('rtItemsQ'))}</p>${mine.map(n => { const v = C.num((D.items || {})[n]); return `<div class="rt-item"><span>${esc(n)}</span>
          <button class="rt-thumb${v === 1 ? ' on' : ''}" data-act="rateItem" data-id="${esc(c.id)}" data-name="${esc(n)}" data-v="1" aria-label="${esc(t('rtLiked'))}">👍</button>
          <button class="rt-thumb bad${v === -1 ? ' on' : ''}" data-act="rateItem" data-id="${esc(c.id)}" data-name="${esc(n)}" data-v="-1" aria-label="${esc(t('rtDisliked'))}">👎</button></div>`; }).join('')}</div>` : ''}
        <label class="field"><span>${esc(t('rtComment'))}</span><textarea id="rtc_${esc(c.id)}" rows="2" maxlength="500" placeholder="${esc(t('rtCommentPh'))}">${esc(D.comment || '')}</textarea></label>
        <button class="primary block" data-act="rateSend" data-id="${esc(c.id)}"${S.rateBusy ? ' disabled' : ''}>${esc(S.rateBusy ? t('savingNow') : t('rtSend'))}</button>` : ''}
      <div class="rt-later"><button class="ghost small" data-act="rateLater" data-id="${esc(c.id)}">${esc(t('rtLater'))}</button><button class="ghost small" data-act="rateSkip" data-id="${esc(c.id)}">${esc(t('rtSkip'))}</button></div>
    </section>`;
  }
  function rateNudges() { return rateDue().slice(0, 2).map(c => rateCard(c, true)).join(''); }
  async function sendRating(cid, body) {
    const c = cartById(cid); if (!c || S.rateBusy) return;
    S.rateBusy = true; render(true);
    try {
      await S.store.rate(c.groupId || S.gid, cid, body);
      (S.rateSent = S.rateSent || {})[cid] = { stars: body.stars || 0, skipped: !!body.skipped };
      if (S.rateDraft) delete S.rateDraft[cid];
      if (!body.skipped) toast(t('rtSent'));
      loadRatings(true);
    } catch (e) { console.warn(e); toast(t('rtFail'), 'warn'); }
    S.rateBusy = false; render(true);
  }

  /* site admin: which restaurants people want, from their ratings */
  async function loadRatingsAdmin(force) {
    const A = S.adm; if (!A || !S.store.ratingsAdmin || (A.rtBusy && !force)) return;
    A.rtBusy = true;
    try { A.rt = (await S.store.ratingsAdmin()) || []; A.rtErr = false; } catch (e) { console.warn(e); A.rtErr = true; A.rt = null; }
    A.rtBusy = false; loadRatings(true);
    if (S.route.name === 'admin') render(true);
  }
  function admRatings() {
    const A = S.adm;
    if (!S.store.ratingsAdmin || A.rtErr) return `<p class="empty">${esc(t('rtAdmOff'))}</p><button class="secondary" data-act="rtReload">${esc(t('retry'))}</button>`;
    if (!A.rt) { if (!A.rtBusy) loadRatingsAdmin(); return `<div class="loading" aria-busy="true"></div>`; }
    const rows = A.rt.filter(r => !r.skipped);
    if (!rows.length) return `<p class="empty">${esc(t('rtAdmNone'))}</p><p class="muted small-text">${esc(t('rtAdmHow'))}</p>`;
    const by = {};
    for (const r of rows) { const k = restKey(r.rest) || r.key; (by[k] = by[k] || { name: r.rest, rows: [] }).rows.push(r); }
    const list = Object.entries(by).map(([k, g]) => {
      const n = g.rows.length, avg = g.rows.reduce((s, r) => s + C.num(r.stars), 0) / n;
      const ag = g.rows.filter(r => r.again != null), againYes = ag.filter(r => r.again).length;
      const x = { n, avg, againN: ag.length, againYes };
      const tags = {}; const items = {};
      for (const r of g.rows) { for (const tg of r.tags || []) tags[tg] = (tags[tg] || 0) + 1; for (const [nm, v] of Object.entries(r.items || {})) { const it = items[nm] = items[nm] || [0, 0]; it[v > 0 ? 0 : 1]++; } }
      return { k, name: g.name, rows: g.rows, x, sc: rateScore(x), tags, items };
    }).sort((a, b) => b.sc - a.sc);
    const people = new Set(rows.map(r => r.uid)).size;
    const top = list.slice(0, 3);
    return `<div class="summary adm-tiles">
        <div><span>${esc(t('rtAdmRatings'))}</span><strong class="tnum">${rows.length}</strong></div>
        <div><span>${esc(t('rtAdmPeople'))}</span><strong class="tnum">${people}</strong></div>
        <div><span>${esc(t('rtAdmRests'))}</span><strong class="tnum">${list.length}</strong></div>
        <div><span>${esc(t('rtAdmSkipped'))}</span><strong class="tnum">${A.rt.length - rows.length}</strong></div>
      </div>
      <section class="panel rt-want"><p class="label">🏆 ${esc(t('rtAdmWant'))}</p>
        <ol>${top.map(g => `<li><strong>${esc(g.name)}</strong> <span class="rt-badge tnum">★ ${esc(g.x.avg.toFixed(1))} <small>(${g.x.n})</small></span>${g.x.againN ? ` <small class="muted">${esc(t('rtAgainPct', { p: Math.round(g.x.againYes / g.x.againN * 100) }))}</small>` : ''}</li>`).join('')}</ol>
        <small class="muted">${esc(t('rtAdmWantHint'))}</small></section>
      ${list.map(g => {
        const hist = [5, 4, 3, 2, 1].map(sv => { const c = g.rows.filter(r => C.num(r.stars) === sv).length; return `<div class="rt-bar"><span>${sv}★</span><i style="--w:${Math.round(c / g.x.n * 100)}%"></i><small class="tnum">${c}</small></div>`; }).join('');
        const tagList = Object.entries(g.tags).sort((a, b) => b[1] - a[1]).slice(0, 6);
        const itemList = Object.entries(g.items).map(([nm, [u, d]]) => ({ nm, u, d, net: u - d })).sort((a, b) => b.net - a.net);
        const best = itemList.filter(i => i.net > 0).slice(0, 3), worst = itemList.filter(i => i.net < 0).slice(-3).reverse();
        const cm = g.rows.filter(r => r.comment).slice(0, 5);
        return `<details class="panel rt-rest"><summary>
            <span class="rt-rest-name"><strong>${esc(g.name)}</strong><span class="rt-badge tnum">★ ${esc(g.x.avg.toFixed(1))} <small>(${g.x.n})</small></span></span>
            <small class="muted">${g.x.againN ? esc(t('rtAgainPct', { p: Math.round(g.x.againYes / g.x.againN * 100) })) + ' · ' : ''}${esc(t('rtLast', { a: fmtAgo(g.rows[0].at) }))}</small></summary>
          <div class="rt-hist">${hist}</div>
          ${tagList.length ? `<div class="rt-tags ro">${tagList.map(([k, c]) => `<span class="rt-tag${RATE_TAGS.bad.includes(k) ? ' bad' : ''}">${esc(t('rtTag_' + k))} <b class="tnum">${c}</b></span>`).join('')}</div>` : ''}
          ${best.length ? `<p class="small-text">👍 ${esc(t('rtBest'))}: ${best.map(i => `${esc(i.nm)} <small class="tnum">(${i.u})</small>`).join(comma())}</p>` : ''}
          ${worst.length ? `<p class="small-text">👎 ${esc(t('rtWorst'))}: ${worst.map(i => `${esc(i.nm)} <small class="tnum">(${i.d})</small>`).join(comma())}</p>` : ''}
          <ul class="rt-list">${g.rows.slice(0, 20).map(r => `<li><span class="rt-stars-sm">${starsTxt(C.num(r.stars))}</span> <strong>${esc(r.name || '—')}</strong>
            <small class="muted">${esc(fmtAgo(r.at))}${r.group ? ' · ' + esc(r.group) : ''}${r.again === true ? ' · 👍 ' + esc(t('rtAgainShort')) : r.again === false ? ' · 👎 ' + esc(t('rtNoAgainShort')) : ''}</small>
            ${r.comment ? `<p class="rt-cm">«${esc(r.comment)}»</p>` : ''}</li>`).join('')}</ul>
        </details>`;
      }).join('')}`;
  }
  function admTqWallet() {
    const A = S.adm;
    if (!S.store.walletAdmin) return `<p class="empty">${esc(t('errLoadShort'))}</p>`;
    if (A.twErr) return `<p class="empty">${esc(t('errLoadShort'))}</p><button class="secondary" data-act="twReload">${esc(t('retry'))}</button>`;
    if (!A.tw) { loadTqAdmin(); return `<div class="loading" aria-busy="true"></div>`; }
    const W = A.tw, ppl = W.people || [], rep = W.reported || [];
    const total = C.round2(ppl.reduce((s, p) => s + Math.max(0, C.num(p.owed)), 0));
    const earned = C.round2(ppl.reduce((s, p) => s + C.num(p.fees), 0));
    return `<div class="summary adm-tiles">
        <div><span>${esc(t('twOwedAll'))}</span><strong class="tnum">${esc(money(total))}</strong></div>
        <div><span>${esc(t('twEarned'))}</span><strong class="tnum">${esc(money(earned))}</strong></div>
        <div><span>${esc(t('twHosts'))}</span><strong class="tnum">${ppl.length}</strong></div>
        <div><span>${esc(t('twLimit'))}</span><strong class="tnum">${esc(money(W.limit))}</strong></div>
      </div>
      <section class="panel tw-switches">
        <p class="label">⚙️ ${esc(t('twSwitches'))}</p>
        ${[['charge', 'twSwCharge', 'twSwChargeSub'], ['showUsers', 'twSwShow', 'twSwShowSub'], ['enforce', 'twSwEnforce', 'twSwEnforceSub']].map(([k, l, s]) => `<label class="tw-sw">
          <input type="checkbox" data-change="twSet" data-key="${k}"${W[k] ? ' checked' : ''}>
          <span><strong>${esc(t(l, { l: money(W.limit) }))}</strong><small class="muted">${esc(t(s, { f: money(W.userFee), l: money(W.limit) }))}</small></span></label>`).join('')}
        <p class="muted small-text">${esc(W.charge || W.showUsers || W.enforce ? t('twModeOn') : t('twModeFree'))}</p>
      </section>
      ${twActivity(W)}
      ${rep.length ? `<section class="stack"><div class="section-head"><h2>${esc(t('toConfirm'))}</h2><span class="chip chip-picking tnum">${rep.length}</span></div>
        <ul class="people">${rep.map(x => `<li class="person"><span class="avatar sm">${esc(initial(x.name))}</span>
          <span class="p-main"><strong>${esc(x.name)}</strong><small class="muted">${esc(money(x.amount))} · ${esc(fmtAgo(x.at))}${x.note ? ' · ' + esc(x.note) : ''}</small></span>
          <span class="p-side"><button class="primary small" data-act="twAct" data-a="confirm" data-tx="${esc(x.id)}">✓ ${esc(t('confirm'))}</button><button class="ghost small" data-act="twAct" data-a="reject" data-tx="${esc(x.id)}">✕</button></span></li>`).join('')}</ul></section>` : ''}
      <section class="stack"><h2>${esc(t('twPeople'))}</h2><p class="muted small-text">${esc(t('twPeopleSub'))}</p>
      ${ppl.length ? `<ul class="people">${ppl.map(p => `<li class="person debt${C.num(p.owed) >= C.num(W.limit) ? ' warn' : ''}">
          <span class="avatar sm">${esc(initial(p.name))}</span>
          <span class="p-main"><strong>${esc(p.name)}</strong><small class="muted tnum">${esc(t('twPersonSub', { n: p.orders || 0, f: money(p.fees || 0) }))}</small></span>
          <span class="p-side"><b class="tnum debt-amt">${esc(money(p.owed))}</b></span>
          <div class="debt-actions">
            <input class="tnum tw-amt" id="tw_${esc(p.uid)}" inputmode="decimal" value="${esc(C.fmtMoney(Math.max(0, C.num(p.owed))))}" aria-label="${esc(t('tqwAmount'))}">
            <button class="secondary small" data-act="twAct" data-a="pay" data-uid="${esc(p.uid)}">✓ ${esc(t('twGotPay'))}</button>
            <button class="ghost small" data-act="twAct" data-a="adjust" data-uid="${esc(p.uid)}">± ${esc(t('twAdjust'))}</button>
            ${p.phone && W.showUsers && C.num(p.owed) > 0 ? wa(waLink(p.phone, t('twRemindMsg', { name: p.name, a: money(p.owed) })), t('remind')) : ''}
          </div></li>`).join('')}</ul>` : `<p class="empty small">${esc(t('twNone'))}</p>`}
      </section>`;
  }
  Object.assign(actions, {
    twReload: () => { S.adm.tw = null; loadTqAdmin(); },
    twF: el => { S.adm.twF = el.dataset.f; S.adm.twLim = 20; render(true); },
    twMore: () => { S.adm.twLim = (S.adm.twLim || 20) + 40; render(true); },
    twAct: async el => {
      const a = el.dataset.a, uid = el.dataset.uid || null, tx = el.dataset.tx ? Number(el.dataset.tx) : null;
      let amt = null;
      if (uid) {
        const inp = document.getElementById('tw_' + uid);
        amt = C.round2(C.num(C.latinDigits(inp ? inp.value : '')));
        if (a === 'pay' && !(amt > 0)) return toast(t('lpNeedAmt'), 'warn');
        if (a === 'adjust' && !amt) return toast(t('lpNeedAmt'), 'warn');
      }
      el.disabled = true;
      if (await guardOk(S.store.walletAdminAct(a, tx, uid, amt, ''))) { toast(t('saved')); S.adm.tw = null; loadTqAdmin(); }
      el.disabled = false;
    }
  });

  function setGroup(gid, silent) {
    groupUnsubs.forEach(u => u && u()); groupUnsubs = [];
    S.gid = gid; S.group = null; S.restaurants = []; S.carts = []; S.walletCarts = [];
    LS.set('tarweeqa.gid', gid);
    const err = e => console.warn(e);
    groupUnsubs.push(S.store.onGroup(gid, g => {
      S.group = g;
      // bills are exact to the piaster now (overpaid → wallet, underpaid → debt): the daily order stops rounding up too
      const sb = g && g.schedule && g.schedule.base;
      if (sb && sb.roundUp && (isAdmin() || g.ownerId === me())) S.store.patchGroup(gid, { 'schedule.base.roundUp': false }).catch(() => { });
      if (!g) {   // deleted (or gone): drop it, its orders and reminders, and move to another group if there is one
        S.gid = null; S.carts = []; S.restaurants = []; LS.del('tarweeqa.gid');
        const next = (S.groups || []).find(x => x.id !== gid && !x.deletedAt);
        if (next) return setGroup(next.id, true);
      }
      scheduleRender();
    }, err));
    groupUnsubs.push(S.store.onRestaurants(gid, list => { S.restaurants = list; scheduleRender(); }, err));
    groupUnsubs.push(S.store.onGroupCarts(gid, list => { S.carts = list.filter(c => c.kind !== 'wallet'); S.walletCarts = list.filter(c => c.kind === 'wallet'); openFromLink(); scheduleRender(); }, err));
    if (!silent) go('home');
  }

  // opened from the group order's link: land on today's open order (its name on top), not on a list
  function openFromLink() {
    if (!S.linkOpen || S.linkOpen !== S.gid) return;
    if (Date.now() - (S.linkOpenAt || 0) > 15000) { S.linkOpen = null; return; }
    if (S.route.name !== 'home') return;
    const open = S.carts.filter(c => !c.solo && isOpenStage(stageOf(c))).sort((a, b) => b.createdAt - a.createdAt);
    if (open.length) { S.linkOpen = null; go('cart', { id: open[0].id, tab: 'mine' }); }
    else if (S.carts.length) S.linkOpen = null;   // loaded, nothing open today: stay on the home page
  }
  async function loadPending() {
    // opened from an invite link: show the group name, then let the person join
    const gid = S.pending.gid;
    const un = S.store.onGroup(gid, g => {
      un && un();
      if (!g) { S.pending.missing = true; return render(true); }
      if ((g.memberUids || []).includes(me())) {
        const cid = S.pending.cid; S.pending = null;
        setGroup(gid, true);
        if (cid) go('cart', { id: cid, tab: 'mine' });
        else if (!restorePlace(gid)) { S.linkOpen = gid; S.linkOpenAt = Date.now(); go('home'); openFromLink(); }   // a reload of this tab: back where you were
        return;
      }
      S.pending.group = g;
      if (g.pending) { S.pending.waiting = true; waitForApproval(); return render(true); }
      if (g.denied) { S.pending.denied = true; return render(true); }
      if (S.profile && S.profile.name && !S.pending.joining) { S.pending.joining = true; joinPending(); }   // the link is the invitation: no extra step
      render(true);
    }, () => { S.pending.missing = true; render(true); });
    render(true);
  }
  // the host hasn't let this person in yet: wait on this screen, and go in by itself once he does
  function waitForApproval() {
    if (S._joinWait) return;
    const gid = S.pending && S.pending.gid; if (!gid) return;
    S._joinWait = S.store.onGroup(gid, g => {
      if (!S.pending || S.pending.gid !== gid) { S._joinWait && S._joinWait(); S._joinWait = null; return; }
      if (g && (g.memberUids || []).includes(me())) {
        S._joinWait && S._joinWait(); S._joinWait = null;
        const cid = S.pending.cid; S.pending = null; setGroup(gid, true);
        toast(t('jrIn', { name: g.name }));
        if (cid) go('cart', { id: cid, tab: 'mine' }); else { S.linkOpen = gid; S.linkOpenAt = Date.now(); go('home'); openFromLink(); }
      } else if (g && g.denied) { S.pending.waiting = false; S.pending.denied = true; S._joinWait && S._joinWait(); S._joinWait = null; render(true); }
    }, () => {});
  }
  async function joinPending() {
    const { gid, cid } = S.pending;
    const ok = await guard(S.store.joinGroup(gid, { name: S.profile.name, phone: S.profile.phone, joinedAt: Date.now(), cid: cid || undefined }));
    if (ok === null) { if (S.pending) S.pending.joining = false; render(true); return; }
    if (ok === 'pending') { S.pending.joining = false; S.pending.denied = false; S.pending.waiting = true; waitForApproval(); render(true); return; }
    S.pending = null;
    if (!cid) { S.linkOpen = gid; S.linkOpenAt = Date.now(); }
    setGroup(gid, true);
    if (cid) go('cart', { id: cid, tab: 'mine' }); else { go('home'); openFromLink(); }
  }

  async function boot() {
    applyTheme();
    if (window.matchMedia) { const mq = matchMedia('(prefers-color-scheme: dark)'); (mq.addEventListener ? mq.addEventListener('change', applyTheme) : mq.addListener && mq.addListener(applyTheme)); }
    render(true);
    try {
      if (CFG.supabase && CFG.supabase.url) {
        S.store = new SupaStore(CFG);
        await S.store.init();
        S.profile = LS.get('tarweeqa.profile');
        const sp = S.store.person;
        if (sp && sp.name) adoptPerson(sp);
        else {
          // not signed in on this device: show sign-in, with the number this browser used before
          if (S.profile && S.profile.phone) S.authPhone = S.profile.phone;
          S.profile = null;
        }
      } else if (CFG.firebase) {
        S.store = new CloudStore(CFG);
        await S.store.init();
        S.profile = LS.get('tarweeqa.profile');
      } else {
        S.store = new LocalStore();
        await S.store.init();
        if (!S.store.hasData()) S.store.seed(S.lang);
        S.profile = S.store.profile();
      }
    } catch (e) {
      console.error(e);
      S.fatal = String((e && e.message) || e); S.booted = true; return render(true);
    }
    S.booted = true;
    S.store.onMyGroups(list => { S.groups = list; scheduleRender(); }, e => console.warn(e));

    if (isLocal()) { setGroup('demo-g1', true); return go('cart', { id: 'demo-c1', tab: 'mine' }); }

    let gid = null, cid = null, inv = null;
    try { const q = new URLSearchParams(location.search); gid = q.get('g'); cid = q.get('c'); if (q.get('inv')) inv = { gid, cid, key: q.get('p'), secret: q.get('k') }; } catch (e) { }
    if (inv) return openInvoice(inv);
    let wantAdmin = false; try { wantAdmin = new URLSearchParams(location.search).has('admin'); } catch (e) { }
    const signedIn = isLocal() ? !!(S.profile && S.profile.name) : !!person() && !needsPin();
    if (gid) { S.pending = { gid, cid }; if (signedIn) loadPending(); else render(true); return; }
    const saved = LS.get('tarweeqa.gid');
    if (signedIn) {
      const mine = S.store.myGroups && S.store.myGroups.length ? S.store.myGroups : null;
      const pick = saved || (mine && mine[0] && mine[0].id);
      if (pick) setGroup(pick, true);
      if (wantAdmin && isSiteAdmin()) return go('admin');
      let goTo = null; try { goTo = new URLSearchParams(location.search).get('go'); } catch (e) { }
      if (pick && goTo === 'money') { try { history.replaceState(null, '', location.pathname); } catch (e) { } return go('money'); }
      if (pick && restorePlace(pick)) return;
      if (pick) return go('home');
    }
    render(true);
  }

  try {
    if ('serviceWorker' in navigator && location.protocol === 'https:' && window.top === window.self && (CFG.firebase || CFG.supabase)) {
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => { reg.update().catch(() => { }); }).catch(() => { });
      // a new version took over: reload once so the screen runs the new code
      const hadController = !!navigator.serviceWorker.controller;   // first visit: no reload needed
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (reloaded || !hadController) return; reloaded = true; location.reload(); });
    }
  } catch (e) { }

  boot();
})();
