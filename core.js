/* ترويقة — الحسابات الأساسية (v2)
   Pure functions, no DOM: menu parsing, live estimates, bill split with flexible charges,
   payments and running balances. Loaded by the page and by the test script. */
(function (root) {
  'use strict';

  const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
  const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

  function latinDigits(s) {
    return String(s == null ? '' : s)
      .replace(/[٠-٩]/g, d => AR_DIGITS.indexOf(d))
      .replace(/[۰-۹]/g, d => FA_DIGITS.indexOf(d))
      .replace(/٫/g, '.')
      .replace(/،/g, ',');
  }
  function num(v) {
    // «1,250» is a thousand two hundred and fifty; «33,5» / «33,50» is thirty-three and a half (a comma typed as the decimal point)
    const n = parseFloat(latinDigits(v).replace(/(\d),(\d{1,2})(?!\d)/, '$1.$2').replace(/,/g, ''));
    return isFinite(n) ? n : 0;
  }
  function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
  function fmtMoney(n) {
    const v = round2(num(n));
    return Number.isInteger(v) ? String(v) : v.toFixed(2);
  }

  /* Egyptian-friendly phone → international digits for wa.me */
  function waPhone(p, cc) {
    cc = cc || '20';
    let d = latinDigits(p).replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith(cc)) return d;
    if (d.startsWith('0')) return cc + d.slice(1);
    if (d.length === 10 && d.startsWith('1')) return cc + d;
    return d;
  }
  // one account per mobile, however it is typed: 01003863737 = +201003863737 = 00201003863737 = 0201003863737 → 201003863737
  // (same rules as tq_norm_phone in the database)
  function normPhone(p) {
    let d = latinDigits(p).replace(/\D/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith('020') && d.length === 13) d = d.slice(1);
    if (d.startsWith('200') && d.length === 13) d = '20' + d.slice(3);
    if (d.startsWith('0') && d.length === 11) d = '20' + d.slice(1);
    else if (d.startsWith('1') && d.length === 10) d = '20' + d;
    return d;
  }
  // Egyptian mobile: 01 + 9 digits (10 digits after the leading 0)
  const isEgMobile = p => /^201[0125]\d{8}$/.test(normPhone(p));
  // the way people write it here: 01xxxxxxxxx
  const localMobile = p => { const d = normPhone(p); return /^20\d{10}$/.test(d) ? '0' + d.slice(2) : d; };
  function isValidPhone(p) {
    const d = latinDigits(p).replace(/\D/g, '');
    return d.length >= 10 && d.length <= 15;
  }

  /* ---------------- Menu import ----------------
     Works with three kinds of text:
     1. One item per line:              فول بالزيت الحار - 20
     2. Text copied from talabat.com:   name / (name again) / description / EGP 30.00
     3. Section lines:                  # مشروبات   or   #### Drinks   or   مشروبات:
  */
  const CUR = '(?:egp|le|l\\.e\\.?|ج\\.?\\s?م\\.?|جنيه|جنية)';
  const PRICE_LINE = new RegExp('^(?:' + CUR + '\\s*)?\\d+(?:[.,]\\d{1,2})?(?:\\s*' + CUR + ')?(?:\\s+(?:' + CUR + '\\s*)?\\d+(?:[.,]\\d{1,2})?(?:\\s*' + CUR + ')?)*$', 'i');
  const HAS_CUR = new RegExp(CUR, 'i');
  const NOISE = /^(loading|add|\+|أضف|اضف|إضافة|new|جديد|popular|الأكثر طلبا|picks for you.*|\d+\s*(egp|ج\.?م)?\s*&\s*less|.*min\.?\s*order.*|.*الحد الأدنى.*|order:.*)$/i;
  const NO_PRICE = /^(price on selection|السعر حسب الاختيار|حسب الاختيار)$/i;

  function lastNumber(latin) {
    const all = latin.match(/\d+(?:[.,]\d{1,2})?/g);
    return all ? num(all[all.length - 1].replace(',', '.')) : 0;
  }
  function looksLikeDescription(s) {
    const words = s.split(/\s+/).length;
    return /[.!،,]$/.test(s) || words > 6 || s.length > 38;
  }
  /* screenshots (Talabat app): screen furniture that is never a menu item */
  const BOLD = '\u2063';   // marks a line printed in black/bold (item names) by the screenshot reader
  const OCR_NOISE = /(طلب جماعي|طلب جماعى|أضف منتجات|اضف منتجات|لتبدأ الطلب|لتبدا الطلب|الحد الأدنى|الحد الادنى|رسوم التوصيل|التوصيل خلال|توصيل مجاني|عرض السلة|اعرض السلة|ابحث في|ابحث عن|تقييم|مراجعات|دقيقة|دقائق|مفتوح الآن|مغلق|الأكثر طلب|الاكثر طلب|sponsored|min\.? ?order|delivery fee|view (basket|cart)|group order|add items worth|to start your order|talabat|طلبات برو|talabat pro)/i;
  const letterCount = s => (String(s).match(/[\p{L}]/gu) || []).length;
  // a line from a screenshot worth reading: enough letters, not mostly symbols and digits (status bar, icons)
  function ocrUseful(line) {
    const n = letterCount(line);
    return n >= 4 && n / Math.max(1, line.replace(/\s/g, '').length) >= 0.6;
  }
  /* tidy a name read from a screenshot: drop symbols, digits and the 1–2 letter crumbs OCR leaves at the ends */
  function cleanOcrName(s) {
    let w = String(s || '').replace(/[\u2063\u200e\u200f]/g, '').replace(/[<>«»*|_=~^\[\]{}()"'`؛;:!?؟،,…]+/g, ' ').replace(/\d+(?:[.,]\d+)?/g, ' ')
      .replace(/\.+/g, ' ').split(/\s+/).filter(Boolean);
    while (w.length > 2 && letterCount(w[w.length - 1]) <= 2) w.pop();
    while (w.length > 2 && letterCount(w[0]) <= 1) w.shift();
    const name = w.join(' ').trim();
    return w.some(x => letterCount(x) >= 3) && letterCount(name) >= 4 ? name : '';
  }
  // a section title read from a screenshot: a few real words, no stray letters
  const okCategory = c => !!c && c.split(' ').length <= 4 && c.split(' ').every(x => letterCount(x) >= 2);
  // the gray line under an item name: ends with a full stop or "and…", has a full stop inside, is long, or repeats the name and adds to it
  function ocrDescription(line, before) {
    if (looksLikeDescription(line) || /\.\s*\S/.test(line) || /\s(و|او|أو|مع|ب)$/.test(line)) return true;
    if (!before) return false;
    const A = new Set(normName(before).split(' ').filter(x => x.length > 2));
    const shared = normName(line).split(' ').filter(x => A.has(x)).length;
    return shared >= 2 && line.length > before.length;
  }

  function cleanName(s) {
    return s.replace(/^[\s\-–—:|,=•*.]+|[\s\-–—:|,=•*.]+$/g, '').trim();
  }

  // the price shown next to a currency on a line ("EGP 12.00", "12.00 ج.م"); the last one wins (old price is struck through)
  function currencyPrice(latin) {
    // a line is written either "EGP 12.00" or "12.00 ج.م"; read it in its own direction
    const before = [], after = [];
    let m;
    const a = new RegExp('(?:' + CUR + ')\\s*(\\d+(?:[.,]\\d{1,2})?)', 'gi');
    while ((m = a.exec(latin))) before.push(m[1]);
    const b = new RegExp('(\\d+(?:[.,]\\d{1,2})?)\\s*(?:' + CUR + ')', 'gi');
    while ((m = b.exec(latin))) after.push(m[1]);
    const startsWithCur = new RegExp('^\\W*(?:' + CUR + ')', 'i').test(latin);
    const list = (startsWithCur && before.length) || !after.length ? before : after;
    const last = list[list.length - 1];
    return last ? num(last.replace(',', '.')) : 0;
  }
  function isPriceLine(latin) {
    if (!HAS_CUR.test(latin) || !currencyPrice(latin)) return false;
    const rest = latin.replace(new RegExp(CUR, 'gi'), '').replace(/[\d.,\-–—:|/\\()\s]/g, '');
    return rest.length <= 4;    // allow a little recognition noise around the price
  }

  /* Text recognised from screenshots has its own habits: long descriptions wrap onto several lines,
     and stray marks appear. Join wrapped lines so each item is name / description / price. */
  function joinWrapped(lines) {
    const out = [];
    for (const line of lines) {
      const prev = out[out.length - 1];
      if (prev && prev.length > 28 && !isPriceLine(latinDigits(prev)) && !isPriceLine(latinDigits(line)) && !/^#/.test(line)
          && !/[.!؟?]$/.test(prev)) {
        out[out.length - 1] = prev + ' ' + line;
      } else out.push(line);
    }
    return out;
  }

  /* ---------------- menu screenshots, read line by line with how dark each line is ----------------
     Talabat (and most delivery apps) print a card as: [section title] / NAME (black, bold) / description (gray) / price.
     Input: lines from the screenshot reader, each { ar, en, ink (0 black … 255 white), h (line height) }.
     The darkness decides what a line is, not its wording: a gray line is never taken as a name.
     Returns null when the picture has no clear black/gray difference (then the text parser is used). */
  function inkSplit(values) {
    const v = values.filter(x => x != null).sort((a, b) => a - b);
    if (v.length < 4) return null;
    let best = null;
    for (let i = 1; i < v.length; i++) {
      const lo = v.slice(0, i), hi = v.slice(i);
      const mLo = lo.reduce((a, b) => a + b, 0) / lo.length, mHi = hi.reduce((a, b) => a + b, 0) / hi.length;
      const score = lo.length * hi.length * (mHi - mLo) * (mHi - mLo);   // Otsu: widest, best-balanced gap
      if (!best || score > best.score) best = { score, cut: (v[i - 1] + v[i]) / 2, mLo, mHi };
    }
    return best && best.mHi - best.mLo >= 35 ? best : null;
  }
  function menuLinePrice(l) {
    const en = latinDigits(l.en || ''), ar = latinDigits(l.ar || '');
    const letters = (ar.replace(/ج\.?\s?م\.?|جم|جنيه|egp/gi, '').match(/[ء-ي]/g) || []).length;
    const pick = t => (latinDigits(t || '').match(/\d{1,5}[.,]\d{2}(?!\d)/g) || []).pop();
    const fromNum = pick(l.num), other = pick(en) || pick(ar);
    // the digits-only reading wins, unless it only added a stray digit in front of what the other reading saw (227.00 vs 27.00)
    let m = fromNum || other;
    if (fromNum && other && fromNum !== other && fromNum.replace(',', '.').endsWith(other.replace(',', '.')) && !l.numWord) m = other;
    // menu prices end in .00 / .25 / .50 / .75: «13.06» or «27.04» is a misread «.00»
    if (m) { const v = num(m.replace(',', '.')); const q = Math.round(v * 4) / 4; if (Math.abs(v - q) > 0.001) m = String(Math.round(v)); }
    const cur = /ج\.?\s?م|جم|جنيه|egp|\bp\.?[a-z2]\b/i.test(ar + ' ' + en);
    // words around the number: a description, not a price — unless the line carries the currency and a clean «27.00» was read
    if (letters > 4 && !(letters <= 12 && /ج\.?\s?م/.test(ar) && /\d{1,5}[.,]\d{2}/.test(latinDigits(l.num || '') + ' ' + en))) return null;
    if (m) return num(m.replace(',', '.'));
    if (cur) return 0;                            // a price line whose digits could not be read
    return null;
  }
  function menuName(s) {
    let w = String(s || '').replace(/[⁣‎‏]/g, '').replace(/[<>«»*|_=~^\[\]{}()"'`؛;:!?؟،,…]+/g, ' ').replace(/\d+(?:[.,]\d+)?/g, ' ')
      .replace(/\.+/g, ' ').split(/\s+/).filter(Boolean);
    while (w.length > 1 && letterCount(w[w.length - 1]) <= 1) w.pop();
    while (w.length > 1 && letterCount(w[0]) <= 1) w.shift();
    const name = w.join(' ').trim();
    return letterCount(name) >= 3 && w.some(x => letterCount(x) >= 3) ? name : '';
  }
  /* Arabic letters that differ only by their dots are the reader's usual mistake (فول → قول / فقول, قرص → فرص).
     A word is replaced by a known word with the same dotless shape (or one letter more/less). */
  const MENU_WORDS = ('فول طعمية فلافل قرص أقراص ساندويتش ساندويتشات ساندوتش ساندوتشات سندوتش طبق أطباق بيض مسلوق مقلي أومليت عيون شكشوكة بسطرمة سجق ' +
    'جبنة جبن رومي قريش بيضاء شيدر موتزاريلا كيري نستو بطاطس محمرة شيبسي باذنجان مخلل مخللات سلطة طحينة بابا غنوج حمص ' +
    'زيت زيتون حار بالزيت بالخلطة خلطة إسكندراني اسكندراني بالحمص بالصلصة صلصة بالبيض بالسجق بالبسطرمة بالسمسم سمسم بالجبنة ' +
    'بالطحينة بالزبدة زبدة بالسمن سمن بلدي عيش شامي فينو كايزر صمون مشروبات شاي قهوة عصير برتقال ليمون مانجو مياه كولا ' +
    'كبدة سوسيس هوت دوج برجر فراخ شاورما كفتة ميكس عادي كبير صغير وسط دبل سوبر الفول الفلافل الطعمية الساندويتشات الأطباق ' +
    'المشروبات الإضافات إضافات الطلبات ركن عرض عروض وجبة وجبات فطار إفطار مربى عسل حلاوة طحينية قشطة').split(' ');
  const skel = w => String(w || '').replace(/[ًٌٍَُِّْـ]/g, '').replace(/[أإآا]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[فق]/g, 'ٯ').replace(/[بتثنيئ]/g, 'ٮ').replace(/[جحخ]/g, 'ح').replace(/[دذ]/g, 'د').replace(/[رز]/g, 'ر')
    .replace(/[سش]/g, 'س').replace(/[صض]/g, 'ص').replace(/[طظ]/g, 'ط').replace(/[عغ]/g, 'ع');
  function oneOff(a, b) {   // equal, or one letter inserted/removed
    if (a === b) return true;
    if (Math.abs(a.length - b.length) !== 1) return false;
    const [s1, s2] = a.length < b.length ? [a, b] : [b, a];
    for (let i = 0; i < s2.length; i++) if (s2.slice(0, i) + s2.slice(i + 1) === s1) return true;
    return false;
  }
  function repairer(vocab) {
    const known = new Map();   // dotless shape → word
    const add = w => { w = String(w || '').trim(); if (letterCount(w) >= 3 && /^[\u0621-\u064A]+$/.test(w)) { const k = skel(w); if (!known.has(k)) known.set(k, w); } };
    for (const n of vocab || []) for (const w of fixSpelling(String(n)).split(/\s+/)) add(w);
    for (const w of MENU_WORDS) add(w);
    const words = new Set(known.values());
    const fixWord = w => {
      if (words.has(w) || letterCount(w) < 3 || !/^[\u0621-\u064A]+$/.test(w)) return w;
      const k = skel(w);
      if (known.has(k)) return known.get(k);
      for (let i = 1; i < k.length; i++) if (k[i] === k[i - 1] && known.has(k.slice(0, i) + k.slice(i + 1))) return known.get(k.slice(0, i) + k.slice(i + 1));   // a doubled letter (فقول)
      if (k.length >= 5) for (const [kk, ww] of known) if (kk.length >= 5 && oneOff(k, kk) && kk[0] === k[0]) return ww;
      return w;
    };
    return name => {
      if (!name) return name;
      const w = name.split(' '), out = [];
      for (let i = 0; i < w.length; i++) {   // a word broken in two (اسكند راني)
        if (i + 1 < w.length) { const j = fixWord(w[i] + w[i + 1]); if (words.has(j) && !words.has(fixWord(w[i]))) { out.push(j); i++; continue; } }
        out.push(fixWord(w[i]));
      }
      return out.join(' ');
    };
  }
  /* ---------------- Menu pipeline, step 3: clean the vision model's Arabic ----------------
     Input: items exactly as the model returned them { category_name, item_name, description, price, confidence_score }.
     Output: the same five fields, cleaned: no stray symbols or invisible marks, words broken in two joined
     («بال خلطة» → «بالخلطة», «اسكند راني» → «إسكندراني»), glued words split («فولبالخلطة» → «فول بالخلطة»),
     names spelled the house way (SPELL), and the price as a plain number (Arabic digits → 0-9, no «ج.م» / EGP). */
  const JUNK = /[^ء-غف-ي٠-٩۰-۹A-Za-z0-9\s\-\/&+().,،%٫٬']/g;
  function cleanArabic(s) {
    return String(s == null ? '' : s)
      .replace(/[​-‏‪-‮⁦-⁩⁣﻿]/g, '')   // invisible direction marks
      .replace(/[ً-ٰٟـ]/g, '')                                 // tashkeel and tatweel (ـ)
      .replace(/[«»"“”]/g, ' ')
      .replace(JUNK, ' ')
      .replace(/\s*([).,،%])/g, '$1').replace(/([(])\s*/g, '$1')
      .replace(/([.,،])(?=[^\s\d])/g, '$1 ')
      .replace(/\s+/g, ' ').trim()
      .replace(/^[\s\-–—.,،/&+]+|[\s\-–—,،/&+]+$/g, '');
  }
  function visionWords(vocab) {
    const set = new Set();
    for (const n of (vocab || []).concat(MENU_WORDS)) for (const w of fixSpelling(cleanArabic(n)).split(' ')) if (letterCount(w) >= 2) set.add(w);
    return set;
  }
  function mendWords(text, words) {
    const w = text.split(' ').filter(Boolean), out = [];
    for (let i = 0; i < w.length; i++) {
      const a = w[i], b = w[i + 1];
      // a prefix left on its own: «بال خلطة», «ال فول», «و ال»
      if (b && /^(ال|بال|وال|فال|كال|لل)$/.test(a) && /^[ء-ي]{2,}$/.test(b)) { out.push(a + b); i++; continue; }
      // two pieces that make one known word: «اسكند راني»
      if (b && /^[ء-ي]+$/.test(a + b) && !words.has(a) && words.has(fixSpelling(a + b))) { out.push(a + b); i++; continue; }
      // a glued pair: «فولبالخلطة» → «فول بالخلطة» (both halves must be known words)
      if (!words.has(a) && /^[ء-ي]{6,}$/.test(a)) {
        let cut = 0;
        for (let k = 2; k <= a.length - 2 && !cut; k++) if (words.has(a.slice(0, k)) && words.has(a.slice(k))) cut = k;
        if (cut) { out.push(a.slice(0, cut), a.slice(cut)); continue; }
      }
      out.push(a);
    }
    return out.join(' ');
  }
  // «٢٧٫٥٠ ج.م», "EGP 1,250", "27.00" → 27.5 / 1250 / 27; anything without a number → null
  function visionPrice(p) {
    if (typeof p === 'number') return isFinite(p) && p >= 0 ? round2(p) : null;
    let t = latinDigits(p).replace(/[٬]/g, ',').replace(/(ج\.?\s?م\.?|جم|جنيه|جنية|egp|l\.?e\.?)/gi, ' ');
    t = t.replace(/(\d),(\d{3})(?!\d)/g, '$1$2').replace(/(\d),(\d{1,2})(?!\d)/g, '$1.$2');
    const m = t.match(/\d+(?:\.\d+)?/);
    return m ? round2(parseFloat(m[0])) : null;
  }
  function visionClean(items, opts) {
    const words = visionWords(opts && opts.vocab);
    const text = (s, spell) => { const c = mendWords(cleanArabic(s), words); return spell ? fixSpelling(c) : c; };
    return (items || []).map(it => {
      it = it || {};
      const cat = text(it.category_name, true), desc = text(it.description, false).replace(/(\s*\.\s*){2,}$|\s*…$/, '').trim();
      const conf = Number(it.confidence_score);
      return {
        category_name: cat || null,
        item_name: text(it.item_name, true),
        description: desc || null,
        price: it.price == null || it.price === '' ? null : visionPrice(it.price),
        confidence_score: isFinite(conf) ? Math.max(0, Math.min(1, Math.round(conf * 100) / 100)) : 0,
        image_box: photoBox(it.image_box)
      };
    });
  }
  // the dish photo of a card: [top, left, bottom, right] on a 0–1000 scale of its picture, or null
  function photoBox(b) {
    if (!Array.isArray(b) || b.length !== 4) return null;
    const v = b.map(Number); if (!v.every(isFinite)) return null;
    const [y0, x0, y1, x1] = v.map(x => Math.max(0, Math.min(1000, x)));
    return y1 - y0 >= 40 && x1 - x0 >= 40 ? [y0, x0, y1, x1] : null;   // too small to be a photo
  }
  // how good a photo box is: a whole photo (not cut by the picture's edge) first, then the bigger one
  function boxScore(b) {
    if (!b) return -1;
    const cut = b[0] < 6 || b[2] > 994;
    const h = b[2] - b[0], w = b[3] - b[1], squareish = Math.min(h, w) / Math.max(h, w);
    return (cut ? 0 : 1e7) + h * w * (0.5 + squareish / 2);
  }

  /* ---------------- Menu pipeline, step 4: stitch the pages, one copy of each item ----------------
     pages: [{ page, items: [cleaned items] }] in scroll order (failed pages left out).
     • A page that starts without a section title continues the last section of the page before it.
     • Before any title was seen, the section is guessed from what the item is (فول → «فول») and marked guessed.
     • The same item seen on two pages (screenshots overlap) is kept once: the copy read with more confidence, filled in
       from the other (a price or description the other copy lacked). All pages are compared, not just neighbours,
       because screenshots are not always picked in scroll order; such cases come back as order hints. */
  function vKey(s) {
    return normName(String(s || '').replace(/(ساندوتش|سندوتش|ساندويتش|سندويتش)/g, 'ساندويتش'))
      .replace(/(اوميليت|اومليت|اوملت|اوميلت)/g, 'اومليت').replace(/\s+/g, '');
  }
  function editRatio(a, b) {
    if (a === b) return 1;
    const m = a.length, n = b.length;
    if (!m || !n) return 0;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return 1 - prev[n] / Math.max(m, n);
  }
  // what kind of thing a name or a section title is about (a dish, a sandwich, a drink, a patty) — or '' when it doesn't say
  function kindOf(s) {
    s = normName(String(s || '').replace(/(ساندوتش|سندوتش|ساندويتش|سندويتش)/g, ' qqsw ').replace(/(طبق|اطباق|أطباق)/g, ' qqpl '));
    if (/qqsw/.test(s)) return 'sandwich';
    if (/qqpl/.test(s)) return 'plate';
    if (/(مشروب|عصير|شاي|قهوه|كولا|مياه|بيبسي|سفن)/.test(s)) return 'drink';
    if (/(^| )(قرص|اقراص)( |$)/.test(s)) return 'piece';
    return '';
  }
  function visionStitch(pages) {
    const out = [], hints = [];
    let section = null;
    for (const pg of pages || []) {
      const list = pg.items || [];
      list.forEach((it, idx) => {
        if (!it || !it.item_name) return;
        let category = it.category_name, how = 'seen';
        if (category) section = category;
        else if (section) {
          // a section carried over must fit the item: «أطباق …» does not hold a sandwich — then stop carrying it
          const a = kindOf(section), b = kindOf(it.item_name);
          if (a && b && a !== b) section = null;
          else { category = section; how = 'carried'; }
        }
        if (!category) { category = autoCategory(it.item_name) || null; how = 'guessed'; }
        const k = vKey(it.item_name);
        const at = { page: pg.page, idx, last: idx === list.length - 1 };
        const same = out.find(o => o.key === k || (k.length >= 5 && editRatio(o.key, k) >= 0.88 && (o.price == null || it.price == null || o.price === it.price)));
        if (!same) {
          out.push({ key: k, category, how, name: it.item_name, description: it.description, price: it.price, confidence: it.confidence_score, seen: [at], prices: it.price == null ? [] : [it.price],
            photo: it.image_box ? { page: pg.page, box: it.image_box } : null });
          return;
        }
        // the same card again: keep the better reading, take what it lacked from the other
        const first = same.seen[0];
        same.seen.push(at);
        if (it.price != null && !same.prices.includes(it.price)) same.prices.push(it.price);
        const better = it.confidence_score > same.confidence || (it.confidence_score === same.confidence && same.price == null && it.price != null);
        if (better) { same.name = it.item_name; if (it.price != null) same.price = it.price; same.confidence = it.confidence_score; }
        if (same.price == null && it.price != null) same.price = it.price;
        if (!same.description || (it.description && it.description.length > same.description.length)) same.description = it.description || same.description;
        if (same.how === 'guessed' && how !== 'guessed') { same.category = category; same.how = how; }
        if (it.image_box && boxScore(it.image_box) > boxScore(same.photo && same.photo.box)) same.photo = { page: pg.page, box: it.image_box };
        // overlap should be: end of one page → start of the next page. Anything else means the pictures are out of order.
        if (pg.page !== first.page) {
          if (first.idx === 0 && at.last) hints.push({ before: pg.page, after: first.page });
          else if (pg.page - first.page > 1 && first.last && idx === 0) hints.push({ before: first.page, after: pg.page, next: true });
        }
      });
    }
    const seenHint = new Set();
    return { items: out, hints: hints.filter(h => { const k = h.before + '>' + h.after; if (seenHint.has(k)) return false; seenHint.add(k); return true; }) };
  }

  /* ---------------- Menu pipeline, step 5: flags ----------------
     Each item gets the reasons it needs a look: no price (or 0), a price far from the rest of its section,
     a name under 2 letters, a reading under 85% sure, two different prices read for it. */
  const FLAG_ORDER = ['noPrice', 'priceConflict', 'outlier', 'shortName', 'lowConf'];   // a guessed section is shown, not flagged
  function visionFlags(items) {
    const bySec = {};
    for (const it of items) if (it.price > 0) (bySec[it.category || ''] = bySec[it.category || ''] || []).push(it.price);
    const median = a => { const v = a.slice().sort((x, y) => x - y), h = v.length >> 1; return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; };
    return items.map(it => {
      const f = [];
      if (!(it.price > 0)) f.push('noPrice');
      const sec = bySec[it.category || ''] || [];
      if (it.price > 0 && sec.length >= 4) { const m = median(sec); if (it.price > m * 3 || it.price < m / 3) f.push('outlier'); }
      if (letterCount(it.name || '') < 2) f.push('shortName');
      if (!(it.confidence >= 0.85)) f.push('lowConf');
      if ((it.prices || []).length > 1) f.push('priceConflict');
      return Object.assign({}, it, { flags: FLAG_ORDER.filter(x => f.includes(x)) });
    });
  }

  // words that start a section title, not an item («ساندويتشات الفول», «أطباق», «مشروبات»)
  const SECTION_WORD = /^(ساندويتشات|ساندوتشات|سندوتشات|سندويتشات|أطباق|اطباق|مشروبات|إضافات|اضافات|وجبات|عروض|حلويات|مقبلات|سلطات|فطائر|معجنات|أصناف|اصناف|ركن)(\s|$)/;
  function parseMenuLines(lines, opts) {
    opts = opts || {};
    const fixWords = repairer(opts.vocab);
    lines = (lines || []).filter(l => l && !l.sep && ((l.ar || '').trim() || (l.en || '').trim()));
    const typed = lines.map(l => ({ l, price: menuLinePrice(l), text: (l.ar || '').replace(/\s+/g, ' ').trim() }));
    const words = typed.filter(x => x.price == null && (x.text.match(/[ء-ي]/g) || []).length >= 3);
    const split = inkSplit(words.map(x => x.l.ink));
    if (!split || !typed.some(x => x.price)) return null;
    const items = [], skipped = [];
    let category = '', name = '', desc = false, guessed = false;
    for (const x of typed) {
      if (OCR_NOISE.test(x.text)) { name = ''; desc = false; continue; }
      if (x.price != null) {                                   // a price closes the card above it
        if (name && x.price > 0) items.push({ name, price: round2(x.price), category });
        else if (name) skipped.push(name);
        name = ''; desc = false;
        continue;
      }
      const bold = x.l.ink != null && x.l.ink < split.cut;
      if (!bold) { if (name) desc = true; continue; }        // gray: description of the name above
      const nm = fixWords(menuName(x.text));
      if (!nm) continue;
      if (name && !desc && guessed) { name = nm; guessed = false; continue; }   // the real first item follows the title: drop the guess
      if (name && !desc) category = name;                      // two black lines in a row: the first was the section title
      else if (!name && SECTION_WORD.test(nm)) {                // «ساندويتشات الفول»: a section title even when the line under it was missed
        category = nm;
        const rest = nm.replace(SECTION_WORD, '').trim().replace(/^ال/, '');
        if (letterCount(rest) >= 3) { name = rest; desc = false; guessed = true; }   // its first card is usually the plain item («فول»)
        continue;
      }
      else if (name) skipped.push(name);                       // the card above lost its price
      name = nm; desc = false; guessed = false;
    }
    if (name) skipped.push(name);
    const seen = new Set();
    const unique = items.filter(it => { it.name = fixSpelling(it.name); it.category = it.category ? fixSpelling(it.category) : ''; const k = it.name + '|' + it.price; if (seen.has(k)) return false; seen.add(k); return true; });
    return { items: unique, skipped };
  }

  function parseMenu(text, opts) {
    opts = opts || {};
    const items = [];
    const skipped = [];
    let category = '';
    let buf = [];

    const flushAs = (price) => {
      // de-duplicate consecutive identical lines (talabat repeats the name as image text)
      const lines = buf.filter((l, i) => i === 0 || l !== buf[i - 1]);
      buf = [];
      if (!lines.length) return;
      if (opts.ocr) {
        // Talabat card: [section title] / name / description / price. Names are black and bold, descriptions gray.
        const bolds = lines.filter(l => l.startsWith(BOLD));
        if (bolds.length) {
          const nm = cleanOcrName(bolds[bolds.length - 1].slice(1));
          if (bolds.length >= 2) { const c = cleanOcrName(bolds[bolds.length - 2].slice(1)); if (okCategory(c) && similarity(c, nm) < 0.5) category = c; }
          if (nm && price > 0) items.push({ name: nm, price: round2(price), category });
          else if (nm) skipped.push(nm);
          return;
        }
        // no ink information: the name is the line before the first description line
        const keep = [];
        for (const l of lines) { if (keep.length && ocrDescription(l, keep[keep.length - 1])) break; keep.push(l); }
        while (keep.length > 1 && ocrDescription(keep[keep.length - 1], keep[keep.length - 2])) keep.pop();
        while (keep.length > 1 && ocrDescription(keep[keep.length - 1], keep[keep.length - 2])) keep.pop();
        if (keep.length === 1 && looksLikeDescription(keep[0]) && lines.length === 1) { skipped.push(lines[0]); return; }
        const nm = cleanOcrName(keep[keep.length - 1]);
        if (keep.length >= 2 && keep[0].length <= 30) { const c = cleanOcrName(keep[keep.length - 2]); if (okCategory(c) && similarity(c, nm) < 0.5) category = c; }
        if (!nm) return;
        if (price > 0) items.push({ name: nm, price: round2(price), category });
        else skipped.push(nm);
        return;
      }
      let name, cat = null;
      if (lines.length === 1) name = lines[0];
      else {
        const last = lines[lines.length - 1];
        if (looksLikeDescription(last)) {
          name = lines[lines.length - 2];
          if (lines.length === 3 && lines[0].length <= 30) cat = lines[0];
        } else {
          name = last;
          if (lines.length === 2 && lines[0].length <= 30 && !looksLikeDescription(lines[0])) cat = lines[0];
        }
      }
      name = cleanName(name);
      if (cat) category = cleanName(cat);
      if (!name) return;
      if (price > 0) items.push({ name, price: round2(price), category });
      else skipped.push(name);
    };

    let lines = String(text || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim());
    // screenshots: drop screen furniture first, and the stray comma OCR leaves at line ends.
    // Wrapped description lines are not joined: each one is recognised as description on its own.
    if (opts.ocr) lines = lines.filter(l => l && !OCR_NOISE.test(l) && (l.match(/\|/g) || []).length < 2).map(l => l.replace(/[\s،,]+$/, ''));
    for (const line of lines) {
      if (!line) continue;
      const latin = latinDigits(line);
      if (/^#/.test(line)) { buf = []; category = cleanName(line.replace(/^#+/, '').replace(/[\u{1F300}-\u{1FAFF}\u2B50]/gu, '')); continue; }
      if (NOISE.test(latin)) continue;
      if (opts.ocr && OCR_NOISE.test(line)) { buf = []; continue; }
      if (opts.ocr && !isPriceLine(latin) && !ocrUseful(line)) continue;
      if (NO_PRICE.test(line)) { flushAs(0); continue; }
      if (/[:：]$/.test(line) && !/\d/.test(latin)) { buf = []; category = cleanName(line.replace(/[:：]$/, '')); continue; }
      if (isPriceLine(latin)) { flushAs(currencyPrice(latin)); continue; }
      if (!opts.ocr && PRICE_LINE.test(latin) && buf.length) { flushAs(lastNumber(latin)); continue; }
      // single-line item: text followed by a price at the end
      const m = latin.match(/(\d+(?:[.,]\d{1,2})?)\s*(?:egp|le|ج\.?\s?م\.?|جنيه|جنية)?\.?\s*$/i);
      const hasCur = HAS_CUR.test(latin.slice(m ? m.index : 0));
      if (m && (!opts.ocr || hasCur) && /[^\d\s.,\-–—:|=•*]/.test(latin.slice(0, m.index))) {
        const rawName = line.slice(0, m.index).replace(new RegExp(CUR + '\\s*$', 'i'), '');
        if (opts.ocr && (!cleanOcrName(rawName) || (buf.length && ocrDescription(rawName, buf[buf.length - 1])))) {
          if (cleanOcrName(rawName)) buf.push(rawName);   // the description sits on the price's row: the name is above
          flushAs(num(m[1].replace(',', '.'))); continue;  // crumbs next to the price: the name is above
        }
        if (buf.length) { skipped.push(...buf.filter(b => !looksLikeDescription(b)).slice(-1)); buf = []; }
        const name = opts.ocr ? cleanOcrName(rawName) : cleanName(rawName);
        const price = num(m[1].replace(',', '.'));
        if (name && price > 0) items.push({ name, price: round2(price), category });
        else skipped.push(line);
        continue;
      }
      buf.push(line);
      if (buf.length > 6) buf.shift();
    }
    const seen = new Set();
    const unique = items.filter(it => { const k = it.name + '|' + it.price; if (seen.has(k)) return false; seen.add(k); return true; });
    unique.forEach(it => { it.name = fixSpelling(it.name); });
    return { items: unique, skipped };
  }


  /* ---------------- Talabat receipt ("تفاصيل الطلب") ----------------
     Input: lines read from a receipt screenshot, each { ar, en } — the same line read once with the
     Arabic model (good for names) and once with the English model (good for digits).
     Output: items with quantity, line total and unit price, plus the charges and totals. */
  const RECEIPT_FIELDS = [
    ['subtotal', /(المجموع الفرعي|المجموع|الإجمالي الفرعي|subtotal|sub total|items total)/i],
    ['total', /(قيمة الطلب|الإجمالي|المبلغ الإجمالي|order total|^total|total amount|grand total)/i],
    ['delivery', /(رسوم التوصيل|التوصيل|delivery)/i],
    ['service', /(رسوم الخدمة|الخدمة|service)/i],
    ['discount', /(خصم|الخصم|قسيمة|كوبون|عرض|discount|voucher|coupon|promo)/i],
    ['tax', /(ضريبة|القيمة المضافة|vat|tax)/i],
    ['tip', /(إكرامية|اكرامية|بقشيش|tip)/i],
    ['other', /(رسوم|تغليف|fee|packaging|small order)/i]
  ];
  const SKIP_RECEIPT = /(طريقة الدفع|وقت التوصيل|رقم الهاتف|عرض الإيصال|احصل على مساعدة|payment method|delivery time|mobile number|view receipt|get help)/i;
  const hasArabic = s => /[؀-ۿ]/.test(s);

  function moneyIn(s) {
    const t = latinDigits(s);
    const all = t.match(/\d{1,5}[.,]\d{2}(?!\d)/g);
    if (all) return num(all[all.length - 1].replace(',', '.'));
    const cur = currencyPrice(t);
    return cur || null;
  }
  const MARK = '[x×X»«*•]';
  function qtyIn(en, ar) {
    const e = latinDigits(en || '');
    let m = e.match(/[x×X]\s*(\d{1,2})\s*$/) || e.match(/[x×X]\s*(\d{1,2})\b/) || e.match(/\b(\d{1,2})\s*[x×X]\b/);
    if (m) return +m[1];
    const a = latinDigits(ar || '');
    m = a.match(new RegExp('^\\s*(\\d{1,2})\\s*' + MARK)) || a.match(new RegExp(MARK + '\\s*(\\d{1,2})\\s*$')) || a.match(new RegExp('^\\s*' + MARK + '+\\s*(\\d{1,2})\\b'));
    return m ? +m[1] : 0;
  }
  const looksLikeItem = (ar, en) => new RegExp('^\\s*\\d{0,2}\\s*' + MARK).test(latinDigits(ar)) || /[x×X]\s*\d{1,2}\s*$/.test(latinDigits(en));
  function receiptName(ar, en, hadQty) {
    const src = hasArabic(ar) ? ar : en;
    let n = latinDigits(src).replace(/[‎‏]/g, '');
    n = n.replace(new RegExp('^\\s*\\d{1,2}\\s*' + MARK + '+\\s*'), '').replace(new RegExp('^\\s*' + MARK + '+\\s*\\d{0,2}\\s*'), '');
    n = n.replace(new RegExp('\\s*' + MARK + '\\s*\\d{1,2}\\s*$'), '');
    if (hadQty) n = n.replace(/^\s*\d{1,2}\s+/, '');
    n = n.replace(new RegExp('\\s*\\d+(?:[.,]\\d+)?\\s*(?:' + CUR + '|a\\.?z|ac|az|حم|\\.?\\s*م)?\\.?\\s*$', 'i'), '');
    n = n.replace(new RegExp('^\\s*(?:' + CUR + '|a\\.?z)\\s*\\d+(?:[.,]\\d+)?\\s*', 'i'), '');
    n = n.replace(new RegExp('\\s*(?:' + CUR + ')\\s*$', 'i'), '').replace(/[«»*•]/g, '');
    return cleanName(n);
  }
  const DATE_RE = /(\d{1,2})\/(\d{1,2})\/(20\d{2})/;
  function receiptMeta(lines) {
    const meta = { restaurant: '', date: '', orderNo: '' };
    for (let i = 0; i < lines.length; i++) {
      const ar = latinDigits(lines[i].ar || ''), en = latinDigits(lines[i].en || '');
      const d = (en.match(DATE_RE) || ar.match(DATE_RE));
      if (d && !meta.date) {
        meta.date = d[3] + '-' + d[2].padStart(2, '0') + '-' + d[1].padStart(2, '0');
        const words = s => String(s || '').replace(/[^؀-ۿA-Za-z\s]/g, ' ').split(/\s+/).filter(w => w.length > 1);
        let name = words(lines[i - 1] && lines[i - 1].ar).join(' ');
        if (!name) name = words(ar).filter(w => /[؀-ۿ]/.test(w)).join(' ');
        if (name && !/تفاصيل|order/i.test(name) && name.split(' ').some(w => w.length >= 3)) meta.restaurant = name;
      }
      if (/رقم الطلب|order (no|number|#)/i.test(ar + ' ' + en)) {
        const n = (en.match(/\d{7,}/) || ar.match(/\d{7,}/));
        if (n) meta.orderNo = n[0];
      }
    }
    return meta;
  }

  function parseReceipt(lines) {
    const items = [], fees = [];
    const out = { items, fees, subtotal: null, total: null };
    Object.assign(out, receiptMeta(lines || []));
    let started = false, last = null, part = 0;
    const seenPrev = new Set(), seenThis = new Set();
    for (const raw of lines || []) {
      if (raw.sep) { part++; for (const k of seenThis) seenPrev.add(k); seenThis.clear(); last = null; continue; }
      const ar = String(raw.ar || raw.text || '').replace(/\s+/g, ' ').trim();
      const en = String(raw.en || '').replace(/\s+/g, ' ').trim();
      const label = hasArabic(ar) ? ar : en;
      if (!label || SKIP_RECEIPT.test(label) || SKIP_RECEIPT.test(en)) { last = null; continue; }
      let price = moneyIn(en);
      if (price == null) { const p = moneyIn(ar); if (p) price = p; }
      const qty = qtyIn(en, ar);
      const isItem = qty || looksLikeItem(ar, en);
      let kind = null;
      for (const [k, re] of RECEIPT_FIELDS) if (re.test(label) || re.test(en)) { kind = k; break; }
      if (isItem && !kind) {
        started = true;
        const name = receiptName(ar, en, !!qty);
        if (!name) continue;
        const it = { qty: qty || 1, total: price != null ? round2(price) : null, name, note: '' };
        it.unit = it.total != null ? round2(it.total / it.qty) : null;
        if (!qty || price == null) it.unsure = true;
        if (!hasArabic(ar) && lines.some(l => hasArabic(l.ar || ''))) it.nameUnsure = true;
        const key = it.name + '|' + it.qty + '|' + it.total;
        if (part > 0 && seenPrev.has(key)) { last = null; continue; }   // same line seen at the bottom of the previous screenshot
        seenThis.add(key);
        items.push(it); last = it;
        continue;
      }
      if (price != null && (started || kind)) {
        if (kind === 'subtotal') out.subtotal = round2(price);
        else if (kind === 'total') out.total = round2(price);
        else if (kind) {
          const fk = 'fee|' + kind + '|' + round2(Math.abs(price));
          if (part > 0 && seenPrev.has(fk)) { last = null; continue; }   // the same charge line on two overlapping screenshots
          seenThis.add(fk);
          fees.push({ kind, label: cleanName(label.replace(new RegExp('[-−]?\\d+(?:[.,]\\d+)?\\s*(?:' + CUR + '|a\\.?z|ac|az|حم)?\\.?', 'gi'), '')) || kind, amount: round2(Math.abs(price)) });
        }
        last = null;
        continue;
      }
      // a short line under an item, with no price or quantity, is that item's option / note ("عيش شامي")
      if (price == null && last && started && label.length <= 60 && !HAS_CUR.test(latinDigits(label))) {
        last.note = last.note ? last.note + '، ' + cleanName(label) : cleanName(label);
        continue;
      }
      last = null;
    }
    // one unreadable price? the subtotal tells us what it must be
    const known = items.filter(i => i.total != null && !(out.subtotal != null && i.total > out.subtotal));
    items.forEach(i => { if (i.total != null && out.subtotal != null && i.total > out.subtotal) { i.total = null; i.unit = null; i.unsure = true; } });
    const missing = items.filter(i => i.total == null);
    if (missing.length === 1 && out.subtotal != null) {
      const gap = round2(out.subtotal - known.reduce((s, i) => s + i.total, 0));
      if (gap > 0) { missing[0].total = gap; missing[0].unit = round2(gap / missing[0].qty); missing[0].fromGap = true; }
    }
    const itemsSum = round2(items.reduce((s, i) => s + (i.total || 0), 0));
    out.itemsSum = itemsSum;
    // a charge read twice (same kind, same amount) when the total only adds up with one of them: keep one
    if (out.total != null) {
      const base = out.subtotal != null ? out.subtotal : itemsSum;
      const sumOf = list => round2(list.reduce((s, f) => s + (f.kind === 'discount' ? -f.amount : f.amount), 0));
      for (let i = fees.length - 1; i > 0; i--) {
        if (Math.abs(out.total - round2(base + sumOf(fees))) < 0.06) break;
        const j = fees.findIndex((f, x) => x < i && f.kind === fees[i].kind && Math.abs(f.amount - fees[i].amount) < 0.01);
        if (j >= 0 && Math.abs(out.total - round2(base + sumOf(fees) - (fees[i].kind === 'discount' ? -1 : 1) * fees[i].amount)) < Math.abs(out.total - round2(base + sumOf(fees)))) fees.splice(i, 1);
      }
    }
    const feeSum = round2(fees.reduce((s, f) => s + (f.kind === 'discount' ? -f.amount : f.amount), 0));
    out.checks = {
      subtotal: out.subtotal == null ? null : Math.abs(out.subtotal - itemsSum) < 0.06,
      total: out.total == null ? null : Math.abs(out.total - round2((out.subtotal != null ? out.subtotal : itemsSum) + feeSum)) < 0.06
    };
    const svc = fees.find(f => f.kind === 'service');
    if (svc && (out.subtotal || itemsSum)) out.servicePct = Math.round(svc.amount / (out.subtotal || itemsSum) * 1000) / 10;
    for (const it of items) if (typeof it.name === 'string') it.name = fixSpelling(it.name);
    return out;
  }

  /* 0..1 letter-level likeness, to catch reading slips like «مايونيز» / «مابيونيز» */
  function sameItem(a, b) {
    const x = normName(a), y = normName(b);
    if (x === y) return true;
    if (Math.abs(x.length - y.length) > 3) return false;
    const m = x.length, n = y.length, d = Array.from({ length: m + 1 }, (_, i) => [i]);
    for (let j = 1; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    return d[m][n] <= Math.max(1, Math.floor(Math.max(m, n) * 0.12));
  }

  /* a line whose quantity couldn't be read: if the menu knows the unit price, the total tells the quantity */
  function inferQty(rc, menu) {
    for (const it of rc.items) {
      if (it.total == null || !(it.unsure || it.fromGap)) continue;
      const best = (menu || []).map(m => ({ m, s: similarity(m.name, it.name) })).sort((a, b) => b.s - a.s)[0];
      if (!best || best.s < 0.5 || !(num(best.m.price) > 0)) continue;
      const q = it.total / num(best.m.price);
      if (Math.abs(q - Math.round(q)) < 0.01 && Math.round(q) >= 1) { it.qty = Math.round(q); it.unit = round2(it.total / it.qty); it.qtyInferred = true; }
    }
    return rc;
  }

  /* how alike two item names are (0..1), for matching what people ordered to receipt lines */
  function normName(s) {
    return latinDigits(String(s || '').toLowerCase())
      .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ًٌٍَُِّْـ]/g, '')
      .replace(/(ساندوتش|سندوتش|ساندويتش|sandwich|طبق|plate)/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }
  function similarity(a, b) {
    const A = normName(a).split(' ').filter(Boolean), B = normName(b).split(' ').filter(Boolean);
    if (!A.length || !B.length) return 0;
    const setB = new Set(B);
    const common = A.filter(w => setB.has(w) || B.some(x => x.length > 3 && (x.startsWith(w) || w.startsWith(x)))).length;
    return common / Math.max(A.length, B.length);
  }


  /* ---------------- Spelling of item names ----------------
     Every item name is corrected before it is saved or shown: «سندويتش» → «ساندويتش», «معصر» → «معصفر», «جبنه» → «جبنة».
     Only words listed here change (so a correct «بانيه» is never touched). Add a new fix as one line: 'wrong': 'right'. */
  const SPELL = {
    'سندويتش': 'ساندويتش', 'سندوتش': 'ساندويتش', 'ساندوتش': 'ساندويتش', 'سندويش': 'ساندويتش', 'ساندويش': 'ساندويتش',
    'سندوش': 'ساندويتش', 'ساندوش': 'ساندويتش', 'سنودتش': 'ساندويتش', 'ساندتش': 'ساندويتش',
    'سندويتشات': 'ساندويتشات', 'سندوتشات': 'ساندويتشات', 'ساندوتشات': 'ساندويتشات', 'سندويشات': 'ساندويتشات',
    'معصر': 'معصفر', 'مقصفر': 'معصفر', 'معصفره': 'معصفرة', 'معصره': 'معصفرة',
    'طعميه': 'طعمية', 'جبنه': 'جبنة', 'جبنا': 'جبنة', 'بسطرمه': 'بسطرمة', 'بسطرما': 'بسطرمة', 'شكشوكه': 'شكشوكة',
    'طحينه': 'طحينة', 'سلطه': 'سلطة', 'كفته': 'كفتة', 'مسقعه': 'مسقعة', 'محمره': 'محمرة', 'بيضه': 'بيضة',
    'زبده': 'زبدة', 'قشطه': 'قشطة', 'حلاوه': 'حلاوة', 'مربه': 'مربى', 'مربة': 'مربى', 'مربا': 'مربى',
    'شاورمه': 'شاورما', 'شاورمة': 'شاورما', 'شورما': 'شاورما', 'بطاطه': 'بطاطا', 'بطاطة': 'بطاطا',
    'مكرونه': 'مكرونة', 'مكرونا': 'مكرونة', 'بشاميل': 'بشاميل', 'فطيره': 'فطيرة', 'كريمه': 'كريمة',
    'زيتونه': 'زيتونة', 'ليمونه': 'ليمونة', 'قهوه': 'قهوة', 'شوربه': 'شوربة', 'وجبه': 'وجبة', 'اضافه': 'إضافة',
    'سجق': 'سجق', 'سوسيس': 'سوسيس', 'هوتدوج': 'هوت دوج', 'هوت دوغ': 'هوت دوج',
    'اومليت': 'أومليت', 'أمليت': 'أومليت', 'امليت': 'أومليت', 'اومليط': 'أومليت',
    'اسكندراني': 'إسكندراني', 'اسكندرانى': 'إسكندراني', 'كرواسن': 'كرواسون', 'كرواسان': 'كرواسون', 'كرواصون': 'كرواسون',
    'ببسي': 'بيبسي', 'بيبسى': 'بيبسي', 'فلافيل': 'فلافل', 'مدمز': 'مدمس', 'مايونيز': 'مايونيز', 'مابيونيز': 'مايونيز', 'ماينيز': 'مايونيز',
    'بابغنوج': 'بابا غنوج', 'باباغنوج': 'بابا غنوج', 'بتنجان': 'باذنجان', 'بدنجان': 'باذنجان', 'رومى': 'رومي', 'بلدى': 'بلدي', 'شامى': 'شامي',
    'تنجان': 'باذنجان', 'بدنجان': 'باذنجان', 'مكس': 'ميكس', 'بوريه': 'بيوريه', 'بيوري': 'بيوريه', 'كاتشاب': 'كاتشب', 'كتشب': 'كاتشب', 'فرنساوى': 'فرنساوي', 'مقليه': 'مقلية',
    'سندتش': 'ساندويتش', 'سندوتشة': 'ساندويتش', 'ساده': 'سادة', 'عجه': 'عجة', 'محشيه': 'محشية', 'سمنه': 'سمنة', 'كبده': 'كبدة',
    'باتيبان': 'باتي بان', 'رغيق': 'رغيف', 'موززيلا': 'موتزاريلا', 'موزاريلا': 'موتزاريلا', 'موتزريلا': 'موتزاريلا', 'باكت': 'باكيت',
    'قدره': 'قدرة', 'كلوسلو': 'كول سلو', 'كولسلو': 'كول سلو', 'مشويه': 'مشوية', 'متبله': 'متبلة', 'عجينه': 'عجينة', 'علبه': 'علبة', 'خلطه': 'خلطة'
  };
  const spellKey = w => String(w).replace(/[ً-ْـ]/g, '').replace(/[إأآ]/g, 'ا');
  const SPELL_IX = Object.fromEntries(Object.entries(SPELL).map(([a, b]) => [spellKey(a), b]));
  const SPELL_PRE = ['وبال', 'بال', 'وال', 'لل', 'ال', 'و', 'ب'];
  function fixWord(w) {
    const k = spellKey(w);
    if (SPELL_IX[k]) return SPELL_IX[k];
    for (const pre of SPELL_PRE) {
      if (k.length > pre.length + 2 && k.startsWith(pre)) {
        const rest = SPELL_IX[k.slice(pre.length)];
        if (rest) return w.slice(0, pre.length) + rest;
      }
    }
    return w;
  }
  function fixSpelling(name) {
    if (name == null || typeof name !== 'string') return name;
    const s = name.replace(/ـ/g, '').replace(/\s+/g, ' ').trim();
    // two-word fixes first («هوت دوغ»), then word by word
    let out = s;
    for (const [a, b] of Object.entries(SPELL)) if (a.includes(' ') && out.includes(a)) out = out.split(a).join(b);
    return out.split(' ').map(fixWord).join(' ');
  }
  const fixList = list => Array.isArray(list) ? list.map(it => {
    if (!it || typeof it !== 'object') return it;
    const x = Object.assign({}, it);
    if (typeof x.name === 'string') x.name = fixSpelling(x.name);
    if (typeof x.category === 'string') x.category = fixSpelling(x.category);
    if (Array.isArray(x.opts)) x.opts = x.opts.map(o => o && typeof o.n === 'string' ? Object.assign({}, o, { n: fixSpelling(o.n), g: typeof o.g === 'string' ? fixSpelling(o.g) : o.g }) : o);
    if (Array.isArray(x.choices)) x.choices = fixList(x.choices);
    return x;
  }) : list;
  function fixMember(m) { return m && typeof m === 'object' && Array.isArray(m.items) ? Object.assign({}, m, { items: fixList(m.items) }) : m; }
  // a restaurant, a cart, or a patch for either: only item names, categories and option names change — never people's or restaurants' names
  function spellData(d) {
    if (!d || typeof d !== 'object') return d;
    const x = Object.assign({}, d);
    for (const k of Object.keys(x)) {
      if (k === 'items' || k === 'shared' || k === 'optGroups' || /\.items$/.test(k)) x[k] = fixList(x[k]);
      else if (k === 'members' && x[k] && typeof x[k] === 'object') x[k] = Object.fromEntries(Object.entries(x[k]).map(([a, m]) => [a, fixMember(m)]));
      else if (/^members\.[^.]+$/.test(k)) x[k] = fixMember(x[k]);
    }
    return x;
  }

  /* ---------------- Orders ---------------- */
  function memberSubtotal(m) {
    return round2(((m && m.items) || []).reduce((s, it) => s + num(it.price) * (num(it.qty) || 0), 0));
  }
  /* Shared items (a bottle of water, a big plate for the table): cart.shared = [{ id, name, price, qty, keys: [memberKey…] }].
     Each sharer gets an equal part as one line of their own; leftover piasters go to the first sharer. */
  function withShared(cart) {
    const sh = (cart && cart.shared || []).filter(x => num(x.price) * num(x.qty || 1) > 0 && (x.keys || []).length);
    if (!sh.length) return cart;
    const ms = {};
    for (const k of Object.keys(cart.members || {})) ms[k] = Object.assign({}, cart.members[k], { items: (cart.members[k].items || []).slice() });
    for (const x of sh) {
      const keys = x.keys.filter(k => ms[k] ? ms[k].status !== 'out' : true);
      if (!keys.length) continue;
      const total = round2(num(x.price) * (num(x.qty) || 1));
      const part = Math.floor(total / keys.length * 100) / 100;
      let left = round2(total - part * keys.length);
      keys.forEach(k => {
        if (!ms[k]) ms[k] = { name: k, status: 'in', items: [] };
        const v = round2(part + left); left = 0;
        ms[k].items.push({ id: 'sh_' + x.id, name: x.name, price: v, qty: 1, shared: x.id, sharedN: keys.length, sharedTotal: total, sharedQty: num(x.qty) || 1 });
      });
    }
    return Object.assign({}, cart, { members: ms });
  }
  function eaters(cart) {
    cart = withShared(cart);
    const ms = cart.members || {};
    return Object.keys(ms).filter(k => ms[k].status !== 'out' && memberSubtotal(ms[k]) > 0);
  }

  /* Live estimate while people are still choosing.
     cart.estimate = { delivery, service, tax, tip } (amounts as on the invoice; old ones may have servicePct/taxPct) — typical charges saved with the restaurant.
     Returns the expected share of `key` (pass extraSub to preview adding an item). */
  function estimateFor(cart, key, extraSub) {
    cart = withShared(cart);
    const e = Object.assign({ delivery: 0, service: 0, servicePct: 0, tax: 0, taxPct: 0, tip: 0 }, cart.estimate || {});
    const ms = cart.members || {};
    const subs = {};
    for (const k of Object.keys(ms)) if (ms[k].status !== 'out') subs[k] = memberSubtotal(ms[k]);
    subs[key] = round2((subs[key] || 0) + (extraSub || 0));
    const keys = Object.keys(subs).filter(k => subs[k] > 0);
    const food = keys.reduce((s, k) => s + subs[k], 0);
    const sub = subs[key] || 0;
    if (sub <= 0) return { sub: 0, delivery: 0, fees: 0, tax: 0, tq: 0, total: 0, people: keys.length, food };
    // host exempt (same rule as the bill): the host pays only his food, the others share his part of the charges
    if (cart.hostExempt && key === cart.ownerId) return { sub, delivery: 0, fees: 0, tax: 0, tq: 0, total: round2(sub), people: keys.length, food, exempt: true };
    const hostOut = !!cart.hostExempt && cart.ownerId !== key && (subs[cart.ownerId] || 0) > 0;
    const payers = hostOut ? keys.filter(k => k !== cart.ownerId) : keys;
    const payersFood = hostOut ? round2(food - subs[cart.ownerId]) : food;
    const ratio = payersFood > 0 ? sub / payersFood : 0;
    // %-based charges are on the whole order's food, then shared by the payers' food
    const pctBase = hostOut ? food * ratio : sub;
    const delivery = round2(num(e.delivery) / Math.max(1, payers.length));
    const fees = round2((num(e.service) + num(e.tip)) * ratio + pctBase * num(e.servicePct) / 100);
    // service and tax are invoice amounts, shared by what each person ordered (old orders may still carry a %)
    const tax = round2(num(e.tax) * ratio + pctBase * num(e.taxPct) / 100);
    const tqc = cart.tqFee || {}, tqv = num(tqc.value);
    const tq = key === cart.ownerId || tqv <= 0 ? 0 : round2(tqc.mode === 'fixed' ? tqv : sub * tqv / 100);
    return { sub, delivery, fees, tax, tq, total: round2(sub + delivery + fees + tax + tq), people: keys.length, food };
  }

  /* Charges added at checkout. Each charge:
       { id, kind: delivery|service|tax|tip|shortage|discount|other, label, amount,
         split: 'equal' | 'share' | 'person', person: memberKey }
     equal  = same amount for everyone who ordered
     share  = in proportion to each person's food
     person = all of it on one person (falls back to equal if that person did not order) */
  const DEFAULT_SPLIT = { delivery: 'equal', service: 'share', tax: 'share', tip: 'equal', shortage: 'equal', discount: 'share', other: 'equal' };

  function computeBill(cart, prevBalances, opts) {
    const carried = (opts && opts.carried) || null;
    cart = withShared(cart);
    const ms = cart.members || {};
    const charges = (cart.charges || []).filter(c => num(c.amount) !== 0);
    const rows = eaters(cart).map(k => ({
      key: k, name: ms[k].name, phone: ms[k].phone, guest: !!ms[k].guest,
      items: (ms[k].items || []).filter(it => num(it.qty) > 0),
      subtotal: memberSubtotal(ms[k]), lines: [], exact: 0
    }));
    const food = round2(rows.reduce((s, r) => s + r.subtotal, 0));
    const n = rows.length;
    // host options: the host can stay out of the charges (the others share them) and/or take a fee per item
    const hostIn = rows.some(r => r.key === cart.ownerId);
    const exempt = !!cart.hostExempt && hostIn && n > 1;
    const payers = exempt ? rows.filter(r => r.key !== cart.ownerId) : rows;
    const payersFood = round2(payers.reduce((s, r) => s + r.subtotal, 0));
    let chargesTotal = 0;
    for (const c of charges) {
      const sign = c.kind === 'discount' ? -1 : 1;
      const amount = round2(num(c.amount)) * sign;
      chargesTotal += amount;
      let split = c.split || DEFAULT_SPLIT[c.kind] || 'equal';
      if (split === 'person' && !payers.some(r => r.key === c.person)) split = 'equal';
      if (split === 'share' && payersFood <= 0) split = 'equal';
      for (const r of rows) {
        let part = 0;
        if (exempt && r.key === cart.ownerId) part = 0;
        else if (split === 'equal') part = amount / Math.max(1, payers.length);
        else if (split === 'share') part = amount * r.subtotal / payersFood;
        else if (split === 'person') part = r.key === c.person ? amount : 0;
        part = round2(part);
        if (part !== 0) r.lines.push({ id: c.id, kind: c.kind, label: c.label, value: part });
      }
    }
    chargesTotal = round2(chargesTotal);
    for (const r of rows) r.exact = round2(r.subtotal + r.lines.reduce((s, l) => s + l.value, 0));
    rows.sort((a, b) => b.subtotal - a.subtotal || a.name.localeCompare(b.name));
    const grand = round2(food + chargesTotal);
    if (rows.length) { // piaster leftovers from splitting go to the biggest order that shares the charges
      const diff = round2(grand - rows.reduce((s, r) => s + r.exact, 0));
      const to = rows.find(r => !(exempt && r.key === cart.ownerId)) || rows[0];
      if (diff) to.exact = round2(to.exact + diff);
    }
    const fee = round2(num(cart.hostFee));
    let hostFees = 0;
    if (fee > 0) for (const r of rows) {
      if (r.key === cart.ownerId) continue;
      const q = r.items.reduce((s, it) => s + num(it.qty), 0);
      const v = round2(fee * q);
      if (!v) continue;
      r.lines.push({ id: 'hostFee', kind: 'hostFee', label: cart.hostFeeLabel || 'Host fee', value: v, perItem: fee, qty: q });
      r.exact = round2(r.exact + v); hostFees = round2(hostFees + v);
    }
    // Tarweeqa's commission: a % of each person's food, or a fixed amount per person (the host pays none)
    const tq = cart.tqFee || {}, tqv = num(tq.value);
    let tqFees = 0;
    if (tqv > 0) for (const r of rows) {
      if (r.key === cart.ownerId) continue;
      const v = round2(tq.mode === 'fixed' ? tqv : r.subtotal * tqv / 100);
      if (!v) continue;
      r.lines.push({ id: 'tqFee', kind: 'tqFee', label: cart.tqFeeLabel || 'Tarweeqa fee', value: v, pct: tq.mode === 'fixed' ? null : tqv });
      r.exact = round2(r.exact + v); tqFees = round2(tqFees + v);
    }
    const payments = cart.payments || {};
    for (const r of rows) r.total = cart.roundUp ? Math.ceil(r.exact - 0.0001) : r.exact;
    // someone else pays for this person (cart.payers[A] = { key: B, name, phone }): A's whole share moves onto B's bill
    // as one line; A gets no bill. The final payer is followed through chains (A→B→C puts A on C).
    const payFor = cart.payers || {};
    const finalPayer = k => { const seen = new Set([k]); let p = payFor[k] && payFor[k].key; while (p && payFor[p] && payFor[p].key && !seen.has(p)) { seen.add(p); p = payFor[p].key; } return p && !seen.has(p) ? p : null; };
    for (const r of rows.slice()) {
      const pk = finalPayer(r.key); if (!pk || r.total <= 0) continue;
      let b = rows.find(x => x.key === pk);
      if (!b) {   // the payer didn't order anything: still gets a bill for what they cover
        const info = Object.values(payFor).find(x => x && x.key === pk) || {};
        b = { key: pk, name: info.name || pk, phone: info.phone || '', guest: !!info.guest, items: [], subtotal: 0, lines: [], exact: 0, total: 0, payerOnly: true };
        rows.push(b);
      }
      b.lines.push({ id: 'for_' + r.key, kind: 'payFor', label: String(cart.payForLabel || '{name}').replace('{name}', r.name), value: r.total, forKey: r.key,
        items: r.items.map(it => ({ name: it.name, qty: num(it.qty), price: num(it.price) })) });
      b.total = round2(b.total + r.total); b.exact = round2(b.exact + r.total);
      b.covers = (b.covers || []).concat(r.key);
      Object.assign(r, { paidBy: pk, paidByName: b.name, share: r.total, total: 0 });
    }
    for (const r of rows) {
      if (r.key === cart.ownerId) {           // the host paid the restaurant, so their own share is settled
        Object.assign(r, { isHost: true, prev: 0, net: r.total, payment: null, paid: r.total, reported: 0, remaining: 0, state: 'host' });
        continue;
      }
      r.prev = round2((prevBalances && prevBalances[r.key]) || 0);   // + credit / − owed, with this same host
      r.net = round2(r.total - r.prev);                               // what to ask for now
      const p = payments[r.key];
      r.payment = p || null;
      // money the host already confirmed always counts, even while a newer payment waits for his confirmation
      r.paid = p ? confirmedOf(p) : 0;
      r.reported = p && p.status === 'reported' ? round2(Math.max(0, num(p.amount) - r.paid)) : 0;
      r.remaining = round2(Math.max(0, r.net - r.paid));
      r.state = !p ? 'unpaid' : p.status === 'reported' ? 'reported' : (r.paid + 0.001 >= r.net ? 'paid' : 'partial');
      if (r.paidBy && r.net <= 0.009) { r.state = 'paidBy'; r.remaining = 0; continue; }   // someone else pays this one
      if (r.net <= 0.009 && r.state !== 'reported' && !r.paid) { r.state = 'paid'; r.byWallet = true; }   // the wallet covers this whole bill
      // still owed here, but a later order's bill already carries it: collect it there, not here
      if (carried && carried.has(r.key) && (r.state === 'unpaid' || r.state === 'partial') && r.remaining > 0.009) {
        r.carriedOwed = r.remaining; r.carriedTo = carried.get ? carried.get(r.key) : null; r.state = 'carried'; r.remaining = 0;
      }
    }
    const collected = round2(rows.reduce((s, r) => s + r.total, 0));
    const paidSum = round2(rows.reduce((s, r) => s + r.paid, 0));
    return { rows, food, chargesTotal, grand, collected, extra: round2(collected - grand - hostFees - tqFees), hostFees, tqFees, exempt, paidSum, people: n };
  }

  /* Running balances between each person and each host, across placed orders.
     Money is owed to whoever paid the restaurant, so balances are kept per (person, host) pair.
     balance > 0 → the person has credit with that host; balance < 0 → the person owes that host. */
  function balances(carts, opts) {
    opts = opts || {};
    const pairs = {};   // pairs[host][person] = { balance, name, phone, carts: [] }
    const list = (carts || [])
      .filter(c => (c.stage === 'ordered' || c.stage === 'settled') && c.id !== opts.excludeId)
      .filter(c => !opts.before || c.createdAt < opts.before)
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const c of list) {
      const host = c.ownerId;
      pairs[host] = pairs[host] || {};
      if (c.kind === 'wallet') {
        // money put in (or taken out of) a person's wallet by the host, outside any order
        for (const [k, e] of Object.entries(c.wallet || {})) {
          if (k === host || !e) continue;
          const a = round2(num(e.amount));
          const p = pairs[host][k] = pairs[host][k] || { key: k, host, hostName: c.ownerName, hostPhone: c.ownerPhone, name: e.name, phone: e.phone, balance: 0, carts: [] };
          p.name = p.name || e.name; p.phone = p.phone || e.phone;
          p.balance = round2(p.balance + a);
          p.carts.push({ id: c.id, total: a < 0 ? -a : 0, paid: a > 0 ? a : 0, state: a < 0 ? 'unpaid' : 'paid', wallet: true, note: e.note || '', at: c.createdAt, rest: (c.restaurant && c.restaurant.name) || '' });
        }
        continue;
      }
      const prev = {};
      for (const k of Object.keys(pairs[host])) prev[k] = pairs[host][k].balance;
      const bill = computeBill(c, prev);
      for (const r of bill.rows) {
        if (r.isHost) continue;
        const p = pairs[host][r.key] = pairs[host][r.key] || { key: r.key, host, hostName: c.ownerName, hostPhone: c.ownerPhone, name: r.name, phone: r.phone, balance: 0, carts: [] };
        p.name = r.name; p.phone = r.phone || p.phone; p.hostName = c.ownerName; p.hostPhone = c.ownerPhone;
        p.balance = round2(p.balance + r.paid - r.total);
        p.carts.push({ id: c.id, total: r.total, paid: r.paid, state: r.state, reported: r.reported, at: c.createdAt, rest: c.restaurant && c.restaurant.name });
      }
    }
    return pairs;
  }
  /* the balances one cart's bill should start from: this host's pairs from earlier orders */
  function prevFor(carts, cart) {
    const pairs = balances(carts, { excludeId: cart.id, before: cart.createdAt });
    const out = {};
    const mine = pairs[cart.ownerId] || {};
    for (const k of Object.keys(mine)) out[k] = mine[k].balance;
    return out;
  }

  /* Unpaid amounts from this host's earlier orders, one line per order, for the bill of `cart`:
     { personKey: [{ id, rest, at, due }] }. Their sum is what the bill adds as "owed from earlier orders". */
  function prevDetail(carts, cart) {
    const pairs = balances(carts, { excludeId: cart.id, before: cart.createdAt });
    const mine = pairs[cart.ownerId] || {};
    const out = {};
    for (const k of Object.keys(mine)) {
      if (mine[k].balance > 0.009) {
        // wallet: where the extra money came from (paid more than the bill)
        let left = round2(mine[k].balance); const list = [];
        for (const x of mine[k].carts.slice().reverse()) {
          if (left <= 0.009) break;
          const extra = round2(Math.min(left, Math.max(0, x.paid - x.total)));
          if (extra > 0.009) { list.unshift({ id: x.id, rest: x.rest || '', at: x.at, due: extra, credit: true }); left = round2(left - extra); }
        }
        out[k] = list; continue;
      }
      if (mine[k].balance > -0.009) continue;
      // walk the orders newest first and keep the unpaid ones until they explain the whole debt
      let left = round2(-mine[k].balance); const list = [];
      for (const x of mine[k].carts.slice().reverse()) {
        if (left <= 0.009) break;
        const due = round2(Math.min(left, Math.max(0, x.total - x.paid)));
        if (due > 0.009) { list.unshift({ id: x.id, rest: x.rest || '', at: x.at, due }); left = round2(left - due); }
      }
      out[k] = list;
    }
    return out;
  }
  /* People whose unpaid share of `cart` was moved onto a later bill of the same host: Map key → later cart id */
  function carriedKeys(carts, cart) {
    const out = new Map();
    for (const c of carts || []) {
      if (c.id === cart.id || c.kind === 'wallet' || c.ownerId !== cart.ownerId || !(c.stage === 'ordered' || c.stage === 'settled') || !(c.createdAt > cart.createdAt)) continue;
      for (const k of eaters(c)) if (k !== cart.ownerId && !out.has(k)) out.set(k, c.id);
    }
    return out;
  }

  /* ---------------- Payments: every amount received is kept as its own dated line ----------------
     A payment record on an order is { amount, method, status, at, by, log: [{ amount, method, at, by }] }.
     amount = everything confirmed (or, while status is 'reported', confirmed + the amount waiting for the host).
     Records saved before the log existed are read as one payment at their own date. */
  function payLog(p) {
    if (!p) return [];
    const log = (p.log || []).filter(x => x && num(x.amount) !== 0).map(x => ({ amount: round2(num(x.amount)), method: x.method || p.method || 'cash', at: x.at || p.at || 0, by: x.by || '' }));
    const logged = round2(log.reduce((s, x) => s + x.amount, 0));
    // confirmed money that no log line explains (older records): one line at the record's date
    if (p.status === 'confirmed') {
      const rest = round2(num(p.amount) - logged);
      if (rest > 0.009) log.push({ amount: rest, method: p.method || 'cash', at: p.at || 0, by: p.by || '', legacy: true });
    }
    return log.sort((a, b) => a.at - b.at);
  }
  const confirmedOf = p => !p ? 0 : p.status === 'confirmed' ? round2(num(p.amount)) : round2(payLog(p).reduce((s, x) => s + x.amount, 0));
  /* A new payment of `amount` on top of what the record already holds.
     status 'confirmed' (the host got it) adds a log line; 'reported' (the person says he paid) waits for the host. */
  function addPayment(prev, amount, method, status, by, at) {
    at = at || Date.now();
    const log = payLog(prev).map(x => ({ amount: x.amount, method: x.method, at: x.at, by: x.by }));
    const before = round2(log.reduce((s, x) => s + x.amount, 0));
    amount = round2(num(amount));
    if (status === 'confirmed') {
      log.push({ amount, method, at, by: by || '' });
      return { amount: round2(before + amount), method, status: 'confirmed', at, by: by || '', log };
    }
    return { amount: round2(before + amount), method, status: 'reported', at, pending: amount, log };
  }
  /* the host confirms a reported payment: the waiting amount becomes a dated line */
  function confirmPayment(p, by, at) {
    if (!p) return p;
    if (p.status !== 'reported') return p;
    const log = payLog(p).map(x => ({ amount: x.amount, method: x.method, at: x.at, by: x.by }));
    const before = round2(log.reduce((s, x) => s + x.amount, 0));
    const waiting = round2(num(p.amount) - before);
    if (waiting > 0.009) log.push({ amount: waiting, method: p.method, at: at || Date.now(), by: by || '', reportedAt: p.at });
    return { amount: round2(before + Math.max(0, waiting)), method: p.method, status: 'confirmed', at: at || Date.now(), by: by || '', log };
  }
  /* the host says the reported money didn't arrive: only the waiting part goes, money confirmed before stays */
  function rejectPayment(p) {
    if (!p || p.status !== 'reported') return null;
    const log = payLog(p);
    const before = round2(log.reduce((s, x) => s + x.amount, 0));
    if (before <= 0.009) return null;
    const last = log[log.length - 1];
    return { amount: before, method: last.method, status: 'confirmed', at: last.at, by: last.by, log: log.map(x => ({ amount: x.amount, method: x.method, at: x.at, by: x.by })) };
  }

  /* ---------------- Account statement (كشف حساب) ----------------
     Everything between one person and one host, line by line and dated, like a bank statement:
     every order (what he ordered, the charges, his share, who paid it for him), every payment received,
     payments still waiting for the host, and the running balance after each line.
     host = null → all hosts together (the site admin's view of all his group orders).
     opts.from / opts.to (ms) limit the lines; the balance before `from` becomes the opening balance.
     balance > 0 → credit (wallet), balance < 0 → owed. */
  function statement(carts, host, key, opts) {
    opts = opts || {};
    const list = (carts || [])
      .filter(c => (c.stage === 'ordered' || c.stage === 'settled') && (!host || c.ownerId === host))
      .sort((a, b) => a.createdAt - b.createdAt);
    const bal = {};   // running balance per host, so each bill starts from what this host knew (exactly like the invoices)
    const lines = [];
    let name = '', phone = '';
    for (const c of list) {
      const h = c.ownerId;
      const pairsH = {};
      // the balances this cart's bill starts from: this host's earlier orders, for everyone in it
      bal[h] = bal[h] || {};
      for (const k of Object.keys(bal[h])) pairsH[k] = bal[h][k];
      if (c.kind === 'wallet') {
        for (const [k, e] of Object.entries(c.wallet || {})) { if (e && k !== h) bal[h][k] = round2((bal[h][k] || 0) + num(e.amount)); }
        const e = (c.wallet || {})[key]; if (!e || key === h) continue;
        name = e.name || name; phone = e.phone || phone;
        const a = round2(num(e.amount));
        const base = { cartId: c.id, groupId: c.groupId || '', rest: (c.restaurant && c.restaurant.name) || '', title: e.note || '', host: h, hostName: c.ownerName || '', wallet: true };
        if (a > 0) lines.push(Object.assign({}, base, { type: 'payment', at: c.createdAt, credit: a, method: 'wallet', by: e.by || '' }));
        else if (a < 0) lines.push(Object.assign({}, base, { type: 'order', at: c.createdAt, items: [], sub: 0, charges: [], covers: [], share: -a, debit: -a, paidBy: null, roundUp: 0 }));
        continue;
      }
      const bill = computeBill(c, pairsH);
      for (const r of bill.rows) {
        if (r.isHost) continue;
        bal[h][r.key] = round2((bal[h][r.key] || 0) + r.paid - r.total);
      }
      const r = bill.rows.find(x => x.key === key);
      // what he ordered but didn't reach him: items the restaurant didn't send, and items the host gave to someone else
      const mm = (c.members || {})[key] || {};
      const missing = (mm.missing || []).map(it => ({ name: it.name, qty: num(it.qty), price: num(it.price), opts: it.opts || null }));
      const movedTo = [];
      for (const [k2, m2] of Object.entries(c.members || {})) for (const it of ((m2 && m2.items) || [])) if (it.movedFrom === key && k2 !== key) movedTo.push({ key: k2, name: (m2 && m2.name) || '', at: it.movedAt || 0, item: { name: it.name, qty: num(it.qty), price: num(it.price), opts: it.opts || null } });
      if (!r && (missing.length || movedTo.length) && key !== c.ownerId) {
        // nothing left to pay for this order, but it still shows on his statement with the reason (and what he was asked before)
        const inv = (c.invoices || {})[key];
        name = mm.name || name; phone = mm.phone || phone;
        lines.push({ type: 'note', at: c.createdAt, cartId: c.id, groupId: c.groupId || '', rest: (c.restaurant && c.restaurant.name) || '', title: c.title || '', host: h, hostName: c.ownerName || '',
          missing, movedTo, asked: inv ? round2(num(inv.issuedTotal != null ? inv.issuedTotal : inv.total)) : 0, debit: 0 });
        continue;
      }
      if (!r || r.isHost) continue;
      name = r.name || name; phone = r.phone || phone;
      const base = { cartId: c.id, groupId: c.groupId || '', rest: (c.restaurant && c.restaurant.name) || '', title: c.title || '', host: h, hostName: c.ownerName || '' };
      const charges = r.lines.filter(l => l.kind !== 'payFor');
      const covers = r.lines.filter(l => l.kind === 'payFor').map(l => ({ key: l.forKey, name: l.label, amount: l.value, items: l.items || [] }));
      const share = r.paidBy ? r.share : r.total;
      const nowItems = r.items.map(it => ({ name: it.name, qty: num(it.qty), price: num(it.price), opts: it.opts || null, note: it.note || '' }));
      const order = Object.assign({}, base, {
        type: 'order', at: c.createdAt,
        items: nowItems,
        sub: round2(r.subtotal), charges, covers, share: round2(share || 0),
        debit: round2(r.total), paidBy: r.paidBy ? { key: r.paidBy, name: r.paidByName } : null,
        roundUp: round2(r.total - r.exact > 0 && !r.paidBy ? r.total - r.exact : 0),
        missing, movedTo
      });
      // the bill changed after his invoice was sent (receipt prices, an item moved, a charge): the order shows what he was
      // asked for, and a separate dated line shows the change — item by item — so every pound is explained
      const inv = (c.invoices || {})[key];
      const asked = inv && !r.paidBy ? round2(num(inv.issuedTotal != null ? inv.issuedTotal : inv.total)) : null;
      if (asked != null && Math.abs(asked - r.total) > 0.009) {
        const oldItems = (inv.issuedTotal != null ? inv.issuedItems : inv.items) || [];
        const oldLines = ((inv.issuedTotal != null ? inv.issuedLines : inv.lines) || []).filter(l => l.kind !== 'payFor');
        const oldSub = round2(num(inv.issuedTotal != null ? inv.issuedSub : inv.subtotal));
        order.items = oldItems.map(it => ({ name: it.name, qty: num(it.qty), price: num(it.unit != null ? it.unit : it.price), opts: null, note: it.note || '' }));
        order.sub = oldSub;
        order.charges = oldLines.map(l => ({ kind: l.kind, label: l.label, value: num(l.value) }));
        order.roundUp = round2(Math.max(0, asked - oldSub - order.charges.reduce((x, l) => x + l.value, 0) - covers.reduce((x, v) => x + num(v.amount), 0)));
        order.debit = asked; order.share = asked; order.asSent = true;
        // what changed
        const changes = [];
        const byName = list => { const m = {}; for (const it of list) { const n = it.name; m[n] = m[n] || { qty: 0, sum: 0 }; m[n].qty += num(it.qty); m[n].sum = round2(m[n].sum + num(it.qty) * num(it.price)); } return m; };
        const A = byName(order.items), B = byName(nowItems);
        for (const n of new Set([...Object.keys(A), ...Object.keys(B)])) {
          const a = A[n] || { qty: 0, sum: 0 }, b = B[n] || { qty: 0, sum: 0 };
          const d = round2(b.sum - a.sum); if (Math.abs(d) < 0.009) continue;
          const kind = !a.qty ? 'added' : !b.qty ? 'removed' : a.qty !== b.qty ? 'qty' : 'price';
          changes.push({ kind, name: n, from: kind === 'qty' ? a.qty : round2(a.sum / (a.qty || 1)), to: kind === 'qty' ? b.qty : round2(b.sum / (b.qty || 1)), qty: b.qty || a.qty, diff: d });
        }
        const chOld = round2(asked - oldSub), chNow = round2(r.total - round2(r.subtotal));
        const chD = round2(chNow - chOld);
        if (Math.abs(chD) > 0.009) changes.push({ kind: 'charges', diff: chD, from: chOld, to: chNow });
        const fixed = round2(changes.reduce((x, y) => x + y.diff, 0)), rest = round2(r.total - asked - fixed);
        if (Math.abs(rest) > 0.009) changes.push({ kind: 'other', diff: rest });
        const at = Math.max(num(c.receiptAt), num(inv.updatedAt), num(inv.issuedAt), c.createdAt + 1);
        lines.push(order);
        lines.push(Object.assign({}, base, { type: 'adjust', at, debit: round2(r.total - asked), changes, from: asked, to: round2(r.total), afterReceipt: num(c.receiptAt) >= num(inv.issuedFirstAt || inv.issuedAt) }));
      } else lines.push(order);
      const p = (c.payments || {})[key];
      if (p) {
        for (const x of payLog(p)) lines.push(Object.assign({}, base, { type: 'payment', at: x.at || c.createdAt, credit: x.amount, method: x.method, by: x.by, legacy: !!x.legacy }));
        if (p.status === 'reported') {
          const waiting = round2(num(p.amount) - confirmedOf(p));
          if (waiting > 0.009) lines.push(Object.assign({}, base, { type: 'pending', at: p.at || c.createdAt, amount: waiting, method: p.method }));
        }
      }
    }
    // dated order of events; an order comes before a payment made at the same moment
    const rank = { note: 0, order: 0, adjust: 1, payment: 2, pending: 3 };
    lines.sort((a, b) => (a.at - b.at) || (rank[a.type] - rank[b.type]));
    let run = 0, opening = 0;
    const from = opts.from || 0, to = opts.to || Infinity;
    const shown = [];
    for (const l of lines) {
      if (l.type === 'order' || l.type === 'adjust') {
        // money already in his wallet pays this first: say how much, in plain words
        if (l.debit > 0 && run > 0.009) l.fromWallet = round2(Math.min(run, l.debit));
        l.before = run;
        run = round2(run - l.debit);
      } else if (l.type === 'payment') run = round2(run + l.credit);
      l.balance = run;
      if (l.at < from) { opening = run; continue; }
      if (l.at > to) continue;
      shown.push(l);
    }
    const inRange = shown;
    const sum = (t, f) => round2(inRange.filter(l => l.type === t).reduce((s, l) => s + f(l), 0));
    const closing = inRange.length ? inRange[inRange.length - 1].balance : opening;
    return {
      key, name, phone, host, lines: inRange, opening, closing,
      balance: run,   // today, whatever the period
      orders: inRange.filter(l => l.type === 'order').length,
      billed: round2(sum('order', l => l.debit) + sum('adjust', l => l.debit)), paid: sum('payment', l => l.credit), pending: sum('pending', l => l.amount),
      food: sum('order', l => l.sub),
      first: lines.length ? lines[0].at : 0
    };
  }

  /* Sort an item into a section by what it is (Egyptian breakfast menus): the main ingredient decides.
     Returns '' when nothing matches. */
  const CATS = [
    ['مشروبات', /(شاي|شاى|قهوه|نسكافيه|كابتشينو|عصير|مياه|ميه معدنيه|بيبسي|كوكا|كولا|سفن اب|سبرايت|مشروب|ينسون|كركديه|حليب|سحلب)/],
    ['حلويات', /(بسبوسه|كنافه|رز بلبن|ارز بلبن|مهلبيه|بقلاوه|شوكولات|نوتيلا|كيك|حلويات|حلاوه|قطايف|زلابيه|ام علي)/],
    ['فول', /(^|\s)فول(\s|$)/],
    ['فلافل', /(فلافل|طعميه)/],
    ['بطاطس', /(بطاطس|بطاطا|بوم فريت|فريت|بوريه|بيوريه|مهروس|صوابع|شيبس|ودجز|wedges|فرايز|fries|potato)/],
    ['بيض وأومليت', /(بيض(?!ا)|اومليت|امليت|اومليط|اوميلت|شكشوكه|عجه)/],
    ['لحوم وفراخ', /(كبده|سجق|فراخ|فرخه|شاورما|برجر|برجير|لحم|بسطرمه|لانشون|هوت دوج|كفته|سوسيس|حواوشي|سمك|تونه)/],
    ['جبن', /(جبن|رومي|موتزاريلا|موزريلا|شيدر|قريش|براميلي|حلوم|لبنه)/],
    ['سلطات وأطباق جانبية', /(سلطه|طحينه|بابا غنوج|مخلل|بتنجان|باذنجان|حمص|بصل|طرشي|صوص)/],
    ['عيش وإضافات', /(عيش|خبز|رغيف|اضافه|اضافات|اكسترا|extra)/]
  ];
  function autoCategory(name) {
    const n = ' ' + normName(name) + ' ';
    for (const [cat, re] of CATS) if (re.test(n)) return cat;
    return '';
  }

  /* ---------------- Item options (e.g. eggs: fried / boiled) ----------------
     A restaurant keeps optGroups = [{ id, name, required, multi, max, choices: [{ id, name, price }] }]
     and each menu item lists the groups it uses in og = [groupId…].
     An ordered item keeps a copy of what was picked: opts = [{ g, n, p }] (group name, choice name, extra price),
     optDelta = the extra money, base = the item's own price, price = base + optDelta. */
  function groupsFor(menuItem, groups) {
    const ids = (menuItem && menuItem.og) || [];
    return ids.map(id => (groups || []).find(g => g.id === id)).filter(g => g && (g.choices || []).length);
  }
  function optText(it) { return ((it && it.opts) || []).map(o => o.n).join('، '); }
  function optDelta(it) { return round2(((it && it.opts) || []).reduce((s, o) => s + num(o.p), 0)); }
  // what goes next to the item's name everywhere: the picked options, then the person's own note
  function itemNote(it) { return [optText(it), String((it && it.note) || '').trim()].filter(Boolean).join(' — '); }
  // sel = { groupId: [choiceId…] } → { opts, delta, missing: [group names still to pick], over: [groups with too many] }
  function pickOptions(groups, sel) {
    const opts = [], missing = [], over = [];
    for (const g of groups || []) {
      const ids = ((sel || {})[g.id] || []).filter(id => (g.choices || []).some(c => c.id === id));
      if (g.required && !ids.length) missing.push(g.name);
      const max = g.multi ? (num(g.max) || 0) : 1;
      if (max && ids.length > max) over.push(g.name);
      for (const c of g.choices || []) if (ids.includes(c.id)) opts.push({ g: g.name, n: c.name, p: round2(num(c.price)) });
    }
    return { opts, delta: round2(opts.reduce((s, o) => s + o.p, 0)), missing, over };
  }
  function optKey(it) { return ((it && it.opts) || []).map(o => o.g + ':' + o.n).join('|'); }

  /* Combined order for placing it on Talabat / by phone */
  function aggregate(cart) {
    const map = new Map();
    const ms = cart.members || {};
    for (const k of Object.keys(ms)) {
      const m = ms[k];
      if (m.status === 'out') continue;
      (m.items || []).forEach((it, idx) => {
        const qty = num(it.qty);
        if (qty <= 0) return;
        const note = itemNote(it);
        const key = it.name.trim() + '|' + num(it.price) + '|' + note;
        if (!map.has(key)) map.set(key, { name: it.name.trim(), price: num(it.price), note, opt: optText(it), userNote: String(it.note || '').trim(), qty: 0, who: [], custom: !!it.custom && !!it.noPrice });
        const row = map.get(key);
        row.qty += qty;
        row.who.push({ name: m.name, qty, key: k, idx });   // key + idx: which person's line this is (the host can take it out)
      });
    }
    for (const x of cart.shared || []) {   // shared items are ordered once, for the table
      const qty = num(x.qty) || 1;
      if (num(x.price) <= 0 || !(x.keys || []).length) continue;
      const key = x.name.trim() + '|' + num(x.price) + '|';
      if (!map.has(key)) map.set(key, { name: x.name.trim(), price: num(x.price), note: '', opt: '', userNote: '', qty: 0, who: [], custom: false });
      const row = map.get(key);
      row.qty += qty; row.shared = true;
      row.who.push({ name: x.keys.map(k => (ms[k] && ms[k].name) || k).join('+'), qty });
    }
    const lines = Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'ar') || a.note.localeCompare(b.note));
    lines.forEach(l => { l.total = round2(l.qty * l.price); });
    return { lines, pieces: lines.reduce((s, l) => s + l.qty, 0), total: round2(lines.reduce((s, l) => s + l.total, 0)) };
  }

  function tallyVotes(cart) {
    const counts = {};
    for (const rid of (cart.candidates || [])) counts[rid] = 0;
    for (const k of Object.keys(cart.votes || {})) {
      const rid = cart.votes[k];
      if (rid in counts) counts[rid]++;
    }
    const order = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    return { counts, leader: order[0] || null, total: Object.keys(cart.votes || {}).length };
  }

  /* distance on the map (straight line, km) — free, no Google call */
  function distanceKm(a, b) {
    if (!a || !b || !isFinite(a.lat) || !isFinite(a.lng) || !isFinite(b.lat) || !isFinite(b.lng)) return null;
    const R = 6371, rad = x => x * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  // where a restaurant stands against the delivery point: near / far / unknown (no verified place or no delivery point)
  function reach(rest, point, defaultKm) {
    const km = distanceKm(point, rest && rest.place);
    const limit = num(rest && rest.deliveryKm) || defaultKm || 3;
    if (km == null) return { km: null, limit, state: rest && rest.place ? 'nopoint' : 'unverified' };
    return { km: round2(km), limit, state: km <= limit ? 'near' : 'far' };
  }

  /* ---------------- Order sources: one restaurant, several menus ----------------
     A restaurant can be ordered from more than one place (Talabat, the restaurant itself by phone/site, later others).
     Each place is a "source" with its own menu prices and its own charges:
       rest.sources = [{ id, kind: 'talabat'|'direct'|'other', name?, phone?, url?, fees{delivery,servicePct,taxPct,tip} }]
       rest.defaultSource = the source tried first
       item.prices = { sourceId: price }   (a missing source = the item isn't on that menu)
       item.pat    = { sourceId: ms }      (when that price was set — dates the price history)
     item.price stays as the first source's price, so older screens and the catalog keep working.
     Restaurants saved before sources existed have only item.price: it is the Talabat price
     (or the restaurant's own price when it was ordered by phone / WhatsApp). */
  const SOURCE_KINDS = ['talabat', 'direct', 'other'];
  function sourcesOf(r) {
    r = r || {};
    const list = Array.isArray(r.sources) ? r.sources.filter(s => s && s.id) : [];
    if (list.length) return list;
    const via = r.orderVia || 'talabat';
    const legacy = via === 'talabat' ? 'talabat' : 'direct';
    return [
      { id: 'talabat', kind: 'talabat', fees: legacy === 'talabat' ? Object.assign({}, r.fees || {}) : {} },
      { id: 'direct', kind: 'direct', fees: legacy === 'direct' ? Object.assign({}, r.fees || {}) : {} }
    ];
  }
  function defaultSourceOf(r) {
    const list = sourcesOf(r);
    if (r && r.defaultSource && list.some(s => s.id === r.defaultSource)) return r.defaultSource;
    if (r && !Array.isArray(r.sources) && r.orderVia && r.orderVia !== 'talabat') return 'direct';
    return list[0].id;
  }
  function sourceOrder(r) {
    const def = defaultSourceOf(r);
    return [def].concat(sourcesOf(r).map(s => s.id).filter(id => id !== def));
  }
  function sourceById(r, id) { return sourcesOf(r).find(s => s.id === id) || null; }
  // every price an item has, as a map (older items: their one price belongs to the default source)
  function pricesOf(it, def) {
    if (it && it.prices && typeof it.prices === 'object') {
      const out = {};
      for (const k of Object.keys(it.prices)) if (num(it.prices[k]) > 0) out[k] = round2(num(it.prices[k]));
      return out;
    }
    return it && num(it.price) > 0 ? { [def]: round2(num(it.price)) } : {};
  }
  function itemPriceIn(it, src, def) { const p = pricesOf(it, def)[src]; return p == null ? null : p; }
  /* the menu of one source, for editing: every item, with price = its price there ('' when it isn't on that menu) */
  function viewItems(items, src, def) {
    return (items || []).map(it => {
      const o = Object.assign({}, it);
      o.prices = pricesOf(it, def);
      o.pat = Object.assign({}, it.pat || {});
      if (!it.prices && it.at && o.pat[def] == null) o.pat[def] = it.at;
      o.price = o.prices[src] != null ? o.prices[src] : '';
      if (o.pat[src] != null) o.at = o.pat[src]; else delete o.at;
      return o;
    });
  }
  /* back from editing one source: its prices go into prices[src]; price = the first source that has one */
  function storeItems(items, src, order) {
    return (items || []).map(it => {
      const o = Object.assign({}, it);
      o.prices = Object.assign({}, it.prices || {});
      o.pat = Object.assign({}, it.pat || {});
      if (num(it.price) > 0) o.prices[src] = round2(num(it.price)); else delete o.prices[src];
      if (it.at) o.pat[src] = it.at;
      const first = (order || []).find(id => o.prices[id] != null) || Object.keys(o.prices)[0];
      o.price = first != null ? o.prices[first] : 0;
      if (first != null && o.pat[first] != null) o.at = o.pat[first]; else delete o.at;
      if (!Object.keys(o.pat).length) delete o.pat;
      return o;
    });
  }
  // the order's menu for one source: only what that source sells, at its price
  function menuFor(menuAll, src, def) {
    return (menuAll || []).map(i => {
      const p = itemPriceIn(i, src, def);
      if (p == null) return null;
      const o = Object.assign({}, i, { price: p });
      return o;
    }).filter(Boolean);
  }
  /* Switch an order to another source. Items people picked take the new source's price (+ their options' extra);
     items the new source doesn't sell come out of the basket into m.dropped, and that person must look again.
     Switching back brings dropped items back. Typed-in items and shared items are left as they are.
     Returns { menu, members, affected: [keys that lost items] }. */
  function switchSource(cart, menuAll, src, def, from) {
    from = from || cart.source || def;
    const menu = menuFor(menuAll, src, def);
    const byId = new Map(menu.map(i => [i.id, i]));
    const members = {}, affected = [];
    for (const k of Object.keys(cart.members || {})) {
      const m = Object.assign({}, cart.members[k]);
      const keep = [], dropped = [];
      const pool = (m.items || []).concat((m.dropped || []).map(d => Object.assign({}, d)));
      for (const it0 of pool) {
        const it = Object.assign({}, it0);
        delete it.droppedFrom;
        if (!it.menuId) { keep.push(it); continue; }
        const d = optDelta(it);
        // remember what it cost on the source it leaves, so coming back gives the same price it was picked at
        if (!it0.droppedFrom) { it.bySrc = Object.assign({}, it.bySrc || {}); it.bySrc[from] = round2(num(it.price) - d); }
        const mi = byId.get(it.menuId);
        if (!mi) { it.droppedFrom = src; dropped.push(it); continue; }
        const was = it.bySrc && it.bySrc[src];
        const base = was != null && num(was) > 0 ? round2(num(was)) : mi.price;
        it.base = base; it.price = round2(base + d); it.name = mi.name;
        const same = keep.find(x => x.menuId === it.menuId && optKey(x) === optKey(it) && (x.note || '') === (it.note || ''));
        if (same) same.qty = num(same.qty) + num(it.qty); else keep.push(it);
      }
      const lost = dropped.filter(d => !(cart.members[k].dropped || []).some(x => x.id === d.id));
      m.items = keep;
      if (dropped.length) m.dropped = dropped; else delete m.dropped;
      if (lost.length && m.status !== 'out') { m.done = false; affected.push(k); }
      members[k] = m;
    }
    return { menu, members, affected };
  }

  /* ---------------- Price statistics ----------------
     rows = [{ rest, restKey, item, key, channel, price, at }] — every dated price, all restaurants.
     series(): one line per restaurant + item + source, oldest → newest, with the change since the first price. */
  function priceSeries(rows) {
    const map = new Map();
    for (const r of (rows || []).slice().sort((a, b) => num(a.at) - num(b.at))) {
      const k = r.restKey + '|' + r.key + '|' + (r.channel || 'talabat');
      let s = map.get(k);
      if (!s) map.set(k, s = { rest: r.rest, restKey: r.restKey, item: r.item, key: r.key, channel: r.channel || 'talabat', points: [] });
      const p = round2(num(r.price));
      const last = s.points[s.points.length - 1];
      if (last && last.price === p) continue;   // the same price again is not a change
      s.points.push({ price: p, at: num(r.at) });
      s.item = r.item || s.item;
    }
    for (const s of map.values()) {
      const a = s.points[0], z = s.points[s.points.length - 1];
      s.first = a.price; s.now = z.price; s.since = a.at; s.lastAt = z.at; s.changes = s.points.length - 1;
      s.diff = round2(z.price - a.price);
      s.pct = a.price > 0 ? round2((z.price - a.price) / a.price * 100) : 0;
      const prev = s.points[s.points.length - 2];
      s.lastDiff = prev ? round2(z.price - prev.price) : 0;
      s.lastPct = prev && prev.price > 0 ? round2((z.price - prev.price) / prev.price * 100) : 0;
    }
    return Array.from(map.values());
  }
  /* the same item across restaurants: one entry per item key, each restaurant's current price, cheapest first */
  function priceCompareAll(series, channel) {
    const by = new Map();
    for (const s of series) {
      if (channel && channel !== 'all' && s.channel !== channel) continue;
      let e = by.get(s.key);
      if (!e) by.set(s.key, e = { key: s.key, item: s.item, offers: [] });
      e.offers.push({ rest: s.rest, restKey: s.restKey, channel: s.channel, price: s.now, pct: s.pct, lastAt: s.lastAt });
    }
    const out = [];
    for (const e of by.values()) {
      e.offers.sort((a, b) => a.price - b.price);
      e.rests = new Set(e.offers.map(o => o.restKey)).size;
      e.min = e.offers[0].price; e.max = e.offers[e.offers.length - 1].price;
      e.spread = round2(e.max - e.min);
      e.spreadPct = e.min > 0 ? round2((e.max - e.min) / e.min * 100) : 0;
      out.push(e);
    }
    return out.sort((a, b) => b.rests - a.rests || b.spreadPct - a.spreadPct || a.item.localeCompare(b.item, 'ar'));
  }

  const api = { SOURCE_KINDS, sourcesOf, defaultSourceOf, sourceOrder, sourceById, pricesOf, itemPriceIn, viewItems, storeItems, menuFor, switchSource, priceSeries, priceCompareAll,
    fixSpelling, spellData, SPELL, normPhone, isEgMobile, localMobile, groupsFor, optText, optDelta, itemNote, pickOptions, optKey, distanceKm, reach, withShared, parseReceipt, parseMenuLines, inkSplit, menuLinePrice, visionClean, visionPrice, cleanArabic, visionStitch, visionFlags, vKey, inferQty, sameItem, similarity, normName, latinDigits, num, round2, fmtMoney, waPhone, isValidPhone, parseMenu, memberSubtotal, eaters, estimateFor, BOLD, autoCategory, computeBill, balances, statement, payLog, addPayment, confirmPayment, rejectPayment, confirmedOf, prevFor, prevDetail, carriedKeys, aggregate, tallyVotes, DEFAULT_SPLIT };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TarweeqaCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
