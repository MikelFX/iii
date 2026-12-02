/* IMCO Sklad – hlavní aplikační logika (vanilla JS, bez buildu). */
(() => {
  'use strict';

  // ---------- Pomocné funkce ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const fmtDate = (ts) => new Date(ts).toLocaleString('cs-CZ', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const fmtQty = (n) => Number(n).toLocaleString('cs-CZ', { maximumFractionDigits: 3 });
  const normCode = (c) => String(c ?? '').trim();

  const TYPE_LABEL = { receipt: 'Příjem', issue: 'Výdej', inventory: 'Inventura', adjust: 'Korekce', transfer: 'Přesun', damage: 'Škoda' };
  const ORDER_STATUS = { new: 'Nová', preparing: 'Připravuje se', ready: 'Připraveno', done: 'Vydáno', cancelled: 'Zrušeno' };
  /** Zásilka vzorků = objednávka s `kind: 'sample'` (bez cen a faktury, jen dodací list a štítek na krabici). */
  const isSample = (o) => !!o && o.kind === 'sample';
  const statusLabel = (o) => (isSample(o) && o.status === 'done' ? 'Odesláno' : ORDER_STATUS[o.status]);
  const TYPE_BADGE = { receipt: 'ok', issue: 'warn', inventory: 'neutral', adjust: 'neutral', transfer: 'neutral', damage: 'danger' };
  /** Důvody škody – skladník vybírá velkým tlačítkem. */
  const DAMAGE_REASONS = [
    { id: 'broken', icon: '<svg class="ic" aria-hidden="true"><use href="#i-broken"/></svg>', label: 'Rozbité' },
    { id: 'rotten', icon: '<svg class="ic" aria-hidden="true"><use href="#i-rotten"/></svg>', label: 'Shnilé / zkažené' },
    { id: 'expired', icon: '<svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg>', label: 'Prošlé' },
    { id: 'other', icon: '<svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg>', label: 'Jiné' }
  ];
  const reasonInfo = (id) => DAMAGE_REASONS.find(r => r.id === id) || { id, icon: '<svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg>', label: id || 'neuvedeno' };
  const reasonBadge = (id) => `<span class="badge reason-${esc(id)}">${reasonInfo(id).icon} ${esc(reasonInfo(id).label)}</span>`;
  const UNITS = ['ks', 'kg', 'g', 'l', 'ml', 'bal', 'krt', 'pal', 'm'];
  const APP_VERSION = '0.18.0';

  let toastTimer;
  /** Ikona z jednotné sady (symboly jsou v index.html). */
  const I = (n) => `<svg class="ic" aria-hidden="true"><use href="#i-${n}"/></svg>`;
  function toast(msg, ms = 2200) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }
  function beep(ok = true) {
    try {
      const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = ok ? 1200 : 300; o.type = 'square'; g.gain.value = 0.08;
      o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (ok ? 0.08 : 0.25));
    } catch (_) { /* bez zvuku */ }
    if (navigator.vibrate) navigator.vibrate(ok ? 40 : [80, 40, 80]);
  }

  // ---------- Dialog ----------
  /** Vrstvení oken: co se otevře později, je navrchu (okno nad skenerem, skener nad oknem, druhé okno nad prvním). */
  function raiseLayer(el) {
    const open = [...document.querySelectorAll('.modal:not(.hidden)')].filter(x => x !== el);
    el.style.zIndex = open.length ? Math.max(...open.map(x => Number(x.style.zIndex) || 50)) + 1 : '';
  }
  /** Modální okno. Když už je jedno otevřené (např. formulář objednávky → Vybrat produkt), otevře se další okno NAD ním
   *  a to první zůstane nedotčené – dřív se obě okna přepisovala v jednom prvku a formulář objednávky se tím smazal. */
  function dialog(html, { onOpen } = {}) {
    return new Promise((resolve) => {
      const base = $('#dlg');
      const nested = !base.classList.contains('hidden');
      let m, card;
      if (nested) {
        m = document.createElement('div'); m.className = 'modal';
        card = document.createElement('div'); card.className = 'modal-card';
        m.appendChild(card); document.body.appendChild(m);
      } else { m = base; card = $('#dlgCard'); }
      card.innerHTML = html; m.classList.remove('hidden'); raiseLayer(m); wireDates(card);
      let done = false;
      const close = (val) => {
        if (done) return; done = true;
        if (nested) m.remove(); else { m.classList.add('hidden'); card.innerHTML = ''; m.style.zIndex = ''; }
        m.onclick = null; resolve(val);
      };
      m.onclick = (e) => { if (e.target === m) close(null); };
      $$('[data-close]', card).forEach(b => b.onclick = () => { if (b.dataset.close === 'ok' && !datesOk(card)) return; close(b.dataset.close === 'ok' ? collect(card) : null); });
      const f = $('form', card);
      if (f) f.onsubmit = (e) => { e.preventDefault(); if (!datesOk(card)) return; close(collect(card)); };
      if (onOpen) onOpen(card, close);
      const first = $('input:not([type=hidden]):not(.date-native), select', card); if (first) setTimeout(() => { first.focus(); first.select && first.select(); }, 50);
    });
  }
  function collect(card) {
    const out = {};
    $$('input, select, textarea', card).forEach(el => { if (el.name) out[el.name] = el.type === 'checkbox' ? el.checked : el.value; });
    return out;
  }
  async function confirmDlg(title, text, okLabel = 'Potvrdit', danger = false) {
    const r = await dialog(`
      <div class="modal-head"><strong>${esc(title)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <p>${esc(text)}</p>
      <div class="row" style="justify-content:flex-end">
        <button class="btn secondary" data-close>Zrušit</button>
        <button class="btn ${danger ? 'danger' : ''}" data-close="ok">${esc(okLabel)}</button>
      </div>`);
    return r !== null;
  }

  // ---------- Data ----------
  const state = { products: [], movements: [], orders: [], inbound: [], settings: {}, user: null, wh: 'CZ', role: 'admin', rolesOff: false };

  // ---------- Role a oprávnění ----------
  // Sklad: příjem, výdej, vychystávání, inventura, škody, přesun – bez cen, bez zakládání produktů/EAN a objednávek.
  // Kancelář: navíc objednávky, avíza palet, produkty a ceny, fakturace, export. Admin (jen jeden účet): vše + uživatelé a záloha/obnova.
  const ROLES = { admin: 'Admin', office: 'Kancelář', sklad: 'Sklad' };
  const PERMS = {
    prices: ['admin', 'office'],    // vidět ceny, hodnotu zásob a škod, faktury
    products: ['admin', 'office'],  // zakládat a upravovat produkty, EAN a kódy kartonů, CSV import
    orders: ['admin', 'office'],    // nová objednávka, úprava, zrušení, kopie
    inbound: ['admin', 'office'],   // avíza palet pro slepý příjem (sklad je počítá bez očekávaných počtů)
    invoice: ['admin', 'office'],   // nastavení fakturace a tisk faktury
    shared: ['admin', 'office'],
    sections: ['admin', 'office'],  // mapa skladu: upravit sekce a přiřadit do nich produkty    // společná nastavení aplikace, export dat
    admin: ['admin']                // uživatelé a role, obnova zálohy, mazání dat, databáze
  };
  const can = (perm) => (PERMS[perm] || []).includes(state.role);
  /** Stránky, kam role nesmí. */
  const ROUTE_PERM = { '/palety': 'inbound', '/paleta': 'inbound', '/faktura': 'invoice', '/firmy': 'orders' };

  // ---------- Sklady (CZ / SK): každý má vlastní stavy, šarže, doklady i inventuru ----------
  const WAREHOUSES = [{ id: 'CZ', name: 'Sklad CZ', flag: '🇨🇿', currency: 'CZK' }, { id: 'SK', name: 'Sklad SK', flag: '🇸🇰', currency: 'EUR' }];
  const whInfo = (id) => WAREHOUSES.find(w => w.id === id) || { id, name: id, flag: '', currency: 'CZK' };
  const whName = (id) => whInfo(id).name;
  const otherWh = (id) => (WAREHOUSES.find(w => w.id !== id) || WAREHOUSES[0]).id;
  const whBadge = (id) => `<span class="badge wh-${esc(id)}">${esc(id)}</span>`;
  const round3 = (n) => Math.round(Number(n) * 1000) / 1000;
  /** Stav produktu ve skladu (výchozí = právě vybraný sklad). */
  const stockOf = (p, wh = state.wh) => Number(((p && p.stocks) || {})[wh] || 0);
  function setStockOf(p, wh, v) {
    p.stocks = p.stocks || {}; p.stocks[wh] = round3(v);
    p.stock = round3(Object.values(p.stocks).reduce((s, x) => s + Number(x || 0), 0)); // součet všech skladů
  }
  /** Starší data měla jen jeden stav – bereme ho jako sklad CZ. */
  function migrateProduct(p) {
    if (!p.stocks) p.stocks = { CZ: round3(Number(p.stock || 0)) };
    (p.batches || []).forEach(b => { b.wh = b.wh || 'CZ'; });
    if (!p.packs) p.packs = (p.altCodes || []).map(c => ({ code: c, qty: 1 })); // starší „další kódy“ = balení po 1
    p.stock = round3(Object.values(p.stocks).reduce((s, x) => s + Number(x || 0), 0));
    return p;
  }
  function setWh(id) {
    state.wh = id; try { localStorage.setItem('wh', id); } catch (_) {}
    const b = $('#whBtn'); if (b) { b.textContent = `${whInfo(id).flag} ${id}`; b.title = whName(id); b.dataset.wh = id; }
  }
  // ---------- Ceny a fakturace: sklad CZ fakturuje v Kč, sklad SK v € (měnu lze změnit v Nastavení → Fakturace) ----------
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const invoiceCfg = (wh) => ((state.settings.invoice || {})[wh]) || {};
  const curOf = (wh) => invoiceCfg(wh).currency || whInfo(wh).currency;
  const curSym = (cur) => (cur === 'EUR' ? '€' : 'Kč');
  /** Cena bez DPH v měně skladu (CZK → `price`, EUR → `priceEur`); null, když chybí. */
  const priceOf = (p, wh) => { if (!p) return null; const v = curOf(wh) === 'EUR' ? p.priceEur : p.price; return v == null || v === '' ? null : Number(v); };
  const fmtMoney = (n, wh) => `${Number(n || 0).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${curSym(curOf(wh))}`;
  const dayStr = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  async function loadAll() {
    const [p, m, o, s] = await Promise.all([DB.getAll('products'), DB.getAll('movements'), DB.getAll('orders'), DB.getAll('settings')]);
    state.products = p.map(migrateProduct).sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    state.movements = m.map(x => { x.wh = x.wh || 'CZ'; return x; }).sort((a, b) => b.ts - a.ts);
    const allOrders = o.map(x => { x.wh = x.wh || 'CZ'; return x; }).sort((a, b) => b.ts - a.ts);
    // Slepý příjem (palety avizované kanceláří) je ve stejné tabulce jako objednávky, odlišený `kind: 'inbound'`.
    state.orders = allOrders.filter(x => x.kind !== 'inbound');
    state.inbound = allOrders.filter(x => x.kind === 'inbound');
    state.settings = Object.fromEntries(s.filter(x => !String(x.key).startsWith('photo:')).map(x => [x.key, x.value])); // fotky škod se načítají až při otevření
    updateBadges();
  }
  function updateBadges() {
    const n = state.orders.filter(o => o.status === 'new' && !isSample(o)).length;
    $('#navOrders').textContent = n || ''; $('#tabOrders').textContent = n || '';
    const vz = state.orders.filter(o => isSample(o) && (o.status === 'new' || o.status === 'preparing')).length;
    $('#navSamples').textContent = vz || '';
    const pal = state.inbound.filter(x => x.status === 'open' || x.status === 'counting').length; // palety čekající na přepočítání
    $('#navInbound').textContent = pal || ''; $('#tabInbound').textContent = pal || '';
  }
  /** Najde produkt podle hlavního kódu nebo kódu balení (karton). */
  const productByCode = (code) => { const c = normCode(code); return state.products.find(p => p.code === c || (p.packs || []).some(k => k.code === c)); };
  /** Co bylo naskenováno: {p, pack} – pack = balení (karton) s počtem kusů uvnitř, u hlavního kódu null. */
  const lookupCode = (code) => {
    const g = window.GS1 ? GS1.parse(code) : null;
    if (g) {
      // GS1 etiketa (karton / paleta): hledá se podle GTIN – jako kód balení, hlavní kód nebo EAN odvozený z GTIN-14.
      if (!g.gtin) return null;
      for (const cand of GS1.candidates(g.gtin)) {
        const p = productByCode(cand.code); if (!p) continue;
        const pack = (p.packs || []).find(k => k.code === cand.code && Number(k.qty) > 1) || null;
        return { p, pack, gs1: g, derived: cand.derived && !pack };
      }
      return null;
    }
    const c = normCode(code); const p = productByCode(c); if (!p) return null; const pack = (p.packs || []).find(k => k.code === c && Number(k.qty) > 1) || null; return { p, pack };
  };
  /** Kolik jednotek produktu znamená naskenovaná GS1 etiketa: váha z (310n) u váženého zboží, jinak balení × počet (37). null = neví se. */
  const gs1Qty = (hit) => {
    if (!hit || !hit.gs1) return null; const g = hit.gs1, p = hit.p;
    if (isWeighed(p) && g.netKg) return round3(p.unit === 'g' ? g.netKg * 1000 : g.netKg);
    const n = g.contentGtin && g.count ? g.count : 1;
    if (hit.pack) return round3(hit.pack.qty * n);
    if (g.contentGtin && g.count && !hit.derived) return g.count;
    if (!hit.derived && !g.contentGtin) return 1; // GTIN přímo spotřebitelské jednotky
    return null;
  };
  const packLabel = (p, pack) => `balení ${fmtQty(pack.qty)} ${p.unit}`;
  const productById = (id) => state.products.find(p => p.id === id);
  async function setSetting(key, value) { state.settings[key] = value; await DB.put('settings', { key, value }); }

  async function saveProduct(p) {
    p.code = normCode(window.GS1 ? GS1.keyOf(p.code) : p.code); p.name = p.name.trim();
    if (!p.code) throw new Error('Kód je povinný.');
    if (!p.name) throw new Error('Název je povinný.');
    p.packs = (p.packs || []).map(k => ({ code: normCode(window.GS1 ? GS1.keyOf(k.code) : k.code), qty: Number(k.qty) > 0 ? round3(Number(k.qty)) : 1 })).filter(k => k.code && k.code !== p.code);
    const codes = [p.code, ...p.packs.map(k => k.code)];
    if (new Set(codes).size !== codes.length) throw new Error('Stejný kód je u produktu zadaný dvakrát.');
    for (const c of codes) { const dup = productByCode(c); if (dup && dup.id !== p.id) throw new Error(`Kód ${c} už má produkt „${dup.name}“.`); }
    p.updatedAt = Date.now();
    await DB.put('products', p);
    await loadAll();
    return p;
  }

  // ---------- Šarže (datum výroby / trvanlivost), vážené zboží ----------
  const isWeighed = (p) => ['kg', 'g'].includes(p.unit);
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }; // místní datum (ne UTC)
  const fmtDay = (d) => d ? new Date(d + 'T00:00:00').toLocaleDateString('cs-CZ') : '';
  const daysTo = (d) => d ? Math.round((new Date(d + 'T00:00:00') - new Date(today() + 'T00:00:00')) / 86400000) : null;
  const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }; // počítá v UTC, jinak by v ČR vyšel o den dřív
  // ----- Zadávání data (trvanlivost, výroba): napsat „15.12.26“ nebo vybrat v kalendáři -----
  const WEEKDAYS = ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'];
  /** Z textu udělá 'YYYY-MM-DD'. Bere 15.12.2026, 15.12.26, 15/12, 15 12 26, 151226, 15122026 i 2026-12-15.
   *  Bez roku: mode 'future' = nejbližší takový den dnes nebo později, 'past' = dnes nebo dřív. Vrací '' (prázdné) nebo null (neplatné). */
  const parseDay = (txt, mode = 'future') => {
    const s = String(txt || '').trim(); if (!s) return '';
    let d, m, y;
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (iso) [y, m, d] = iso.slice(1).map(Number);
    else if (/^\d+$/.test(s)) { if (s.length === 4) { d = +s.slice(0, 2); m = +s.slice(2); } else if (s.length === 6 || s.length === 8) { d = +s.slice(0, 2); m = +s.slice(2, 4); y = +s.slice(4); } else return null; }
    else { const p = s.split(/[\s.,/\-]+/).filter(Boolean); if (p.length < 2 || p.length > 3 || p.some(x => !/^\d+$/.test(x))) return null; [d, m, y] = p.map(Number); }
    const t = today(), ty = Number(t.slice(0, 4));
    const mk = (yy) => `${yy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (y === undefined) { y = ty; if (mode === 'future' && mk(y) < t) y++; if (mode === 'past' && mk(y) > t) y--; }
    else if (y < 100) y += 2000;
    if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
    const x = new Date(Date.UTC(y, m - 1, d)); if (x.getUTCMonth() !== m - 1) return null; // např. 31.2.
    return mk(y);
  };
  const dayText = (v) => v ? fmtDay(v).replace(/\s/g, '') : '';
  /** Pole pro datum: textové políčko (čísla) + tlačítko kalendáře. Hodnota jde ve skrytém poli `name` jako YYYY-MM-DD. */
  const dateField = (name, value, label, { mode = 'future' } = {}) => `<div class="field datefield" data-mode="${mode}"><label>${label}</label>
    <div class="date-row"><input class="date-text" data-date-text inputmode="decimal" autocomplete="off" placeholder="např. ${mode === 'past' ? '1.12.26' : '15.3.27'}" value="${esc(dayText(value))}">
    <input type="hidden" name="${esc(name)}" value="${esc(value || '')}">
    <span class="date-pick"><button type="button" class="iconbtn" tabindex="-1" title="Vybrat v kalendáři">${I('calendar')}</button><input type="date" class="date-native" tabindex="-1" aria-label="Kalendář" value="${esc(value || '')}"></span></div>
    <div class="small date-out"></div></div>`;
  /** Oživí všechna pole pro datum v okně. `field.setDate(v)` nastaví datum z kódu. */
  function wireDates(card) {
    $$('.datefield', card).forEach(f => {
      const txt = $('[data-date-text]', f), hid = $('input[type=hidden]', f), nat = $('.date-native', f), out = $('.date-out', f), mode = f.dataset.mode;
      const show = () => {
        const v = parseDay(txt.value, mode); f.classList.toggle('bad', v === null);
        if (v === null) { out.innerHTML = 'Tohle datum neznám. Napiš třeba <b>15.3.27</b> nebo vyber v kalendáři.'; return; }
        if (!v) { out.textContent = ''; return; }
        const n = daysTo(v), when = n === 0 ? 'dnes' : n > 0 ? `za ${n} ${n === 1 ? 'den' : n < 5 ? 'dny' : 'dní'}` : `před ${-n} ${-n === 1 ? 'dnem' : 'dny'}`;
        out.innerHTML = `${WEEKDAYS[new Date(v + 'T00:00:00').getDay()]} ${fmtDay(v)} · ${when}${mode === 'future' && n < 0 ? ' <span class="badge danger">prošlé</span>' : ''}`;
      };
      const set = (v, fromUser) => { const old = hid.value; hid.value = v || ''; nat.value = v || ''; if (fromUser) f.dataset.touched = '1'; show(); if (old !== hid.value) hid.dispatchEvent(new Event('change')); };
      txt.oninput = () => set(parseDay(txt.value, mode) || '', true);
      txt.onblur = () => { const v = parseDay(txt.value, mode); if (v) txt.value = dayText(v); };
      nat.onchange = () => { txt.value = dayText(nat.value); set(nat.value, true); };
      $('.date-pick button', f).onclick = () => { try { nat.showPicker(); } catch { nat.focus(); nat.click(); } };
      f.setDate = (v) => { txt.value = dayText(v); set(v, false); };
      show();
    });
  }
  /** Špatně napsané datum nepustí okno dál. */
  const datesOk = (card) => { const bad = $('.datefield.bad [data-date-text]', card); if (bad) { bad.focus(); toast('Oprav datum – napiš třeba 15.3.27 nebo vyber v kalendáři.', 3500); return false; } return true; };
  const expiryBadge = (useBy) => { const n = daysTo(useBy); if (n === null) return ''; if (n < 0) return '<span class="badge danger">prošlé</span>'; if (n <= 7) return `<span class="badge warn">${n === 0 ? 'dnes' : n + ' dní'}</span>`; return `<span class="badge ok">${n} dní</span>`; };
  /** Šarže seřazené tak, aby se nejdřív vydávalo zboží s nejkratší trvanlivostí (FEFO). */
  const sortedBatches = (p, wh = state.wh) => (p.batches || []).filter(b => !wh || b.wh === wh).slice().sort((a, b) => ((a.useBy || '9999') < (b.useBy || '9999') ? -1 : (a.useBy || '9999') > (b.useBy || '9999') ? 1 : (a.receivedAt || 0) - (b.receivedAt || 0)));
  function addBatch(p, b) { p.batches = p.batches || []; p.batches.push({ id: uid(), receivedAt: Date.now(), wh: state.wh, ...b }); }
  // ----- Výběr trvanlivosti (šarže) v objednávce -----
  /** Šarže ve skladu seskupené podle trvanlivosti, v pořadí FEFO: [{ useBy: 'YYYY-MM-DD' | null, qty }]. */
  const lotsOf = (p, wh) => {
    const out = [];
    for (const b of sortedBatches(p, wh)) { if (!(b.qty > 0)) continue; const key = b.useBy || null; let l = out.find(x => x.useBy === key); if (!l) { l = { useBy: key, qty: 0 }; out.push(l); } l.qty = round3(l.qty + b.qty); }
    return out;
  };
  const sameLot = (a, b) => (a || null) === (b || null);
  const lotLabel = (useBy) => useBy ? 'do ' + fmtDay(useBy) : 'bez data trvanlivosti';
  const lotQtyOf = (p, wh, lot) => round3(lotsOf(p, wh).filter(l => sameLot(l.useBy, lot.useBy)).reduce((s, l) => s + l.qty, 0));
  /** Hodnota <select> pro šarži: '' = automaticky (nejkratší trvanlivost), '-' = šarže bez data, jinak datum. */
  const lotToVal = (lot) => lot ? (lot.useBy || '-') : '';
  const lotFromVal = (v) => v === '' ? null : { useBy: v === '-' ? null : v };
  /** <option> seznam pro výběr trvanlivosti: automaticky + každá šarže s dostupným množstvím. */
  const lotOptions = (p, wh, lot, unit) => {
    const lots = lotsOf(p, wh); const sel = lotToVal(lot);
    const opts = [`<option value="">Automaticky – nejdřív ${lots.length ? lotLabel(lots[0].useBy) : '—'}</option>`,
      ...lots.map(l => { const v = lotToVal({ useBy: l.useBy }); return `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${lotLabel(l.useBy)} · ${fmtQty(l.qty)} ${esc(unit)}</option>`; })];
    if (lot && !lots.some(l => sameLot(l.useBy, lot.useBy))) opts.push(`<option value="${esc(sel)}" selected>${lotLabel(lot.useBy)} · není skladem</option>`);
    return opts.join('');
  };
  /** Nápověda pro skladníka, kterou trvanlivost vzít (vybraná v objednávce, jinak nejkratší). */
  const lotHint = (p, o, it, inDialog = false) => {
    if (it.lot) { const q = lotQtyOf(p, o.wh, it.lot); return `<div class="${inDialog ? 'pack-note' : 'small'} lot-hint"><svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg> Vydej trvanlivost <strong>${lotLabel(it.lot.useBy)}</strong> · skladem ${fmtQty(q)} ${esc(p.unit)}${q < (it.picked ?? it.qty) ? ' <span class="badge warn">nestačí</span>' : ''}</div>`; }
    const lots = lotsOf(p, o.wh);
    return lots.length > 1 && lots[0].useBy ? `<div class="small muted lot-hint lot-fefo"><svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg> Nejdřív se vydává ${lotLabel(lots[0].useBy)} (${fmtQty(lots[0].qty)} ${esc(p.unit)})</div>` : '';
  };
  /** Kolik jde vydat z vybrané šarže – včetně toho, co z ní tato položka už vydala (při opakovaném vydání se to nejdřív vrátí). */
  function lotAvailable(o, it, p) {
    const m = orderMovementOf(o); const old = m && m.items.find(l => l.orderItemId === it.id);
    const back = old && old.batches ? old.batches.filter(b => sameLot(b.useBy, it.lot.useBy)).reduce((s, b) => s + b.qty, 0) : 0;
    return round3(lotQtyOf(p, o.wh, it.lot) + back);
  }
  /** Odebere množství ze šarží: nejdřív z vybrané trvanlivosti `lot` (objednávka), zbytek podle FEFO. */
  function takeFromBatches(p, qty, wh, lot = null) {
    const taken = []; let left = round3(qty);
    const all = sortedBatches(p, wh);
    const order = lot ? [...all.filter(b => sameLot(b.useBy, lot.useBy)), ...all.filter(b => !sameLot(b.useBy, lot.useBy))] : all;
    for (const b of order) {
      if (left <= 0) break;
      const t = Math.min(b.qty, left); if (t <= 0) continue;
      b.qty = round3(b.qty - t); left = round3(left - t); taken.push({ id: b.id, qty: t, useBy: b.useBy || null, prodDate: b.prodDate || null, lotNo: b.lotNo || null });
    }
    p.batches = (p.batches || []).filter(b => b.qty > 0);
    return taken;
  }
  function returnToBatches(p, taken, qty, wh) {
    p.batches = p.batches || [];
    if (!taken || !taken.length) { addBatch(p, { qty, prodDate: null, useBy: null, wh }); return; }
    for (const t of taken) { const b = p.batches.find(x => x.id === t.id); if (b) b.qty = round3(b.qty + t.qty); else p.batches.push({ id: t.id, qty: t.qty, useBy: t.useBy, prodDate: t.prodDate, lotNo: t.lotNo || null, receivedAt: Date.now(), wh }); }
  }
  /** Rozdíl trvanlivosti a vah u řádku dokladu (pro zobrazení). */
  const lineInfo = (i) => [
    i.weights && i.weights.length > 1 ? 'váhy ' + i.weights.map(fmtQty).join(' + ') : '',
    i.useBy ? 'spotřeba do ' + fmtDay(i.useBy) : '',
    i.lotNo ? 'šarže ' + i.lotNo : '',
    i.ssccs && i.ssccs.length ? 'paleta SSCC ' + i.ssccs.join(', ') : '',
    i.lot ? 'vybraná trvanlivost ' + lotLabel(i.lot.useBy) : '',
    i.batches && i.batches.some(b => b.useBy) ? 'šarže ' + [...new Set(i.batches.filter(b => b.useBy).map(b => fmtDay(b.useBy)))].join(', ') : '',
    i.reason ? 'důvod: ' + reasonInfo(i.reason).label : '',
    i.packQty && i.packs ? `${fmtQty(i.packs)} krt po ${fmtQty(i.packQty)}` : '',
    i.reason && i.note ? 'pozn.: ' + i.note : '',
    i.manual ? 'bez skenu' : '',
    i.whTo ? `→ ${i.whTo}: před ${fmtQty(i.toBefore)}, po ${fmtQty(i.toAfter)}` : ''
  ].filter(Boolean).join(' · ');

  /** Číslo dokladu – každý sklad má vlastní řadu, např. P-CZ-2026-0001. */
  async function nextDocNo(type, wh = state.wh) {
    const key = `seq_${wh}`; const seq = (state.settings[key] || 0) + 1; await setSetting(key, seq);
    const prefix = { receipt: 'P', issue: 'V', inventory: 'I', adjust: 'K', transfer: 'T', inbound: 'SP', damage: 'S' }[type];
    return `${prefix}-${wh}-${new Date().getFullYear()}-${String(seq).padStart(4, '0')}`;
  }
  /** Upraví stav a šarže produktu ve skladu `wh` podle řádku a vrátí řádek dokladu (stav před / změna / po). Přesun navíc přičte do `whTo`. */
  function applyLine(p, type, it, wh = state.wh, whTo = null) {
    const before = stockOf(p, wh); const qty = Number(it.qty);
    const after = round3(type === 'receipt' ? before + qty : (type === 'issue' || type === 'transfer' || type === 'damage') ? before - qty : qty); // inventura / korekce = nastavit stav
    const diff = round3(after - before);
    const line = { productId: p.id, code: p.code, name: p.name, unit: p.unit, qty, before, after, diff, wh };
    if (type === 'transfer' && whTo) {
      // Přesunuté šarže si nechají datum výroby i trvanlivost.
      const taken = takeFromBatches(p, qty, wh); line.batches = taken;
      const toBefore = stockOf(p, whTo); let moved = 0;
      taken.forEach(t => { addBatch(p, { qty: t.qty, prodDate: t.prodDate, useBy: t.useBy, lotNo: t.lotNo || null, wh: whTo }); moved = round3(moved + t.qty); });
      if (moved < qty) addBatch(p, { qty: round3(qty - moved), prodDate: null, useBy: null, wh: whTo });
      setStockOf(p, whTo, toBefore + qty);
      Object.assign(line, { whTo, toBefore, toAfter: round3(toBefore + qty) });
    }
    else if (diff > 0) { const b = { qty: diff, prodDate: it.prodDate || null, useBy: it.useBy || null, lotNo: it.lotNo || null, wh }; addBatch(p, b); line.prodDate = b.prodDate; line.useBy = b.useBy; if (b.lotNo) line.lotNo = b.lotNo; }
    else if (diff < 0) { line.batches = takeFromBatches(p, -diff, wh, it.lot || null); if (it.lot) line.lot = it.lot; }
    if (it.weights) line.weights = it.weights;
    if (it.ssccs && it.ssccs.length) line.ssccs = it.ssccs;
    if (type === 'damage') { line.reason = it.reason || 'other'; if (it.note) line.note = it.note; if (it.photoId) line.photoId = it.photoId; if (it.lotNo) line.lotNo = it.lotNo; if (it.packQty) { line.packQty = it.packQty; line.packs = it.packs; } }
    if (it.prodDate) p.lastProdDate = it.prodDate;
    if (it.useBy) p.lastUseBy = it.useBy;
    setStockOf(p, wh, after); p.updatedAt = Date.now();
    return line;
  }
  /** Zapíše pohyb (příjem/výdej/inventura/přesun) ve skladu meta.wh (výchozí vybraný sklad) a aktualizuje stavy produktů. */
  async function commitMovement(type, items, meta = {}) {
    const wh = meta.wh || state.wh; const whTo = meta.whTo || null;
    const touched = [];
    const lines = items.map(it => { const p = productById(it.productId); if (!touched.includes(p)) touched.push(p); return applyLine(p, type, it, wh, whTo); });
    const movement = { id: uid(), type, ts: Date.now(), docNo: await nextDocNo(type, wh), items: lines, by: state.user, ...meta, wh, whTo };
    await DB.applyMovement(movement, touched);
    await loadAll();
    return movement;
  }

  // ---------- Škody (rozbité / shnilé / prošlé zboží) ----------
  /* Skladník zapíše poškozené zboží (karton nebo kusy) → odepíše se ze skladu jako doklad S-CZ-2026-0001.
   * Fotka se ukládá zvlášť (settings `photo:<id>`), aby se při startu appky nestahovaly všechny fotky. */
  async function savePhoto(dataUrl) {
    if (!dataUrl) return null;
    const id = uid(); await DB.put('settings', { key: 'photo:' + id, value: dataUrl }); photoCache[id] = dataUrl; return id;
  }
  const photoCache = {};
  async function loadPhoto(id) {
    if (!id) return null; if (photoCache[id]) return photoCache[id];
    try { const r = await DB.get('settings', 'photo:' + id); return (photoCache[id] = r ? r.value : null); } catch (_) { return null; }
  }
  /** Fotka z mobilu zmenšená na max. 1024 px (~50–100 kB), aby šla rychle uložit i přes mobilní data. */
  async function photoToDataUrl(file, max = 1024) {
    const bmp = await createImageBitmap(file); const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.6);
  }
  function showPhoto(src, title = 'Fotka') {
    return dialog(`<div class="modal-head"><strong><svg class="ic" aria-hidden="true"><use href="#i-camera"/></svg> ${esc(title)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div><img class="dmg-photo-big" src="${src}" alt="fotka škody">`);
  }
  /** Okno „Zapsat škodu“: důvod, množství (kartony + kusy), šarže, fotka, poznámka.
   *  lot = šarže daná předem (příjem); jinak se u více šarží ve skladu vybírá. Vrací { qty, reason, note, photo, lot, lotNo, packs, packQty } nebo null. */
  async function damageDialog(p, { pack = null, g = null, wh = state.wh, lot = null, lotNo = null, title = null, extraHtml = '', atReceipt = false } = {}) {
    const carton = pack || (p.packs || []).filter(k => Number(k.qty) > 1).sort((a, b) => b.qty - a.qty)[0] || null;
    const weighed = isWeighed(p);
    const gq = g ? gs1Qty({ p, pack, gs1: g }) : null;
    const lots = atReceipt || lot ? [] : lotsOf(p, wh);
    const preLot = lot || (g && g.useBy && lots.some(l => l.useBy === g.useBy) ? { useBy: g.useBy } : null);
    let photo = null;
    return new Promise((resolve) => {
      dialog(`
        <div class="modal-head"><strong><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> ${esc(title || 'Škoda: ' + p.name)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <div class="muted mono small" style="margin-bottom:8px">${esc(p.code)} · skladem ${fmtQty(stockOf(p, wh))} ${esc(p.unit)} ${whBadge(wh)}</div>
        ${extraHtml}
        <label class="lbl-strong">Co se stalo?</label>
        <div class="reason-grid">${DAMAGE_REASONS.map(r => `<button type="button" class="reason-btn" data-reason="${r.id}"><span>${r.icon}</span>${esc(r.label)}</button>`).join('')}</div>
        <input type="hidden" name="reason" value="">
        ${carton && !weighed ? `
          <div class="grid2" style="margin-top:12px">
            <div class="field"><label>Celé kartony (po ${fmtQty(carton.qty)} ${esc(p.unit)})</label><input name="packs" type="number" step="1" min="0" inputmode="numeric" value="${pack ? (g && g.count && g.contentGtin ? g.count : 1) : 0}"></div>
            <div class="field"><label>Jednotlivé kusy (${esc(p.unit)})</label><input name="loose" type="number" step="any" min="0" inputmode="decimal" value="${pack ? 0 : 1}"></div>
          </div>
          <div class="pack-note">Odepíše se celkem <strong id="dmgTotal">0</strong> ${esc(p.unit)}</div>`
        : `<div class="field" style="margin-top:12px"><label>Množství (${esc(p.unit)})</label><input name="loose" type="number" step="any" min="0" inputmode="decimal" value="${gq || (weighed ? '' : 1)}"></div>`}
        ${lots.length > 1 ? `<div class="field"><label>Která šarže / trvanlivost je poškozená</label><select name="lot">${lotOptions(p, wh, preLot, p.unit)}</select></div>` : ''}
        <div class="field"><label>Fotka (volitelné)</label>
          <div class="row"><label class="btn secondary" style="margin:0"><svg class="ic" aria-hidden="true"><use href="#i-camera"/></svg> Vyfotit<input type="file" accept="image/*" capture="environment" id="dmgFile" hidden></label><span class="muted small" id="dmgPhotoInfo">bez fotky</span></div>
          <img id="dmgPrev" class="dmg-photo hidden" alt="náhled fotky"></div>
        <div class="field"><label>Poznámka (volitelné)</label><input name="note" placeholder="např. spadlo z palety, plíseň, promáčknutý karton…" autocomplete="off"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn secondary" data-close>Zrušit</button><button type="button" class="btn danger" id="dmgOk"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Zapsat do škod</button></div>`, {
        onOpen(card, close) {
          const num = (v) => Number(String(v || '').replace(',', '.')) || 0;
          const total = () => carton && !weighed ? round3(num($('[name=packs]', card).value) * carton.qty + num($('[name=loose]', card).value)) : num($('[name=loose]', card).value);
          const upd = () => { const t = $('#dmgTotal', card); if (t) t.textContent = fmtQty(total()); };
          $$('[name=packs],[name=loose]', card).forEach(i => i.oninput = upd); upd();
          $$('[data-reason]', card).forEach(b => b.onclick = () => { $('[name=reason]', card).value = b.dataset.reason; $$('[data-reason]', card).forEach(x => x.classList.toggle('active', x === b)); });
          $('#dmgFile', card).onchange = async (e) => {
            const f = e.target.files && e.target.files[0]; if (!f) return;
            $('#dmgPhotoInfo', card).textContent = 'zpracovávám…';
            try { photo = await photoToDataUrl(f); $('#dmgPrev', card).src = photo; $('#dmgPrev', card).classList.remove('hidden'); $('#dmgPhotoInfo', card).textContent = '✓ fotka přidána (lze vyfotit znovu)'; }
            catch (_) { $('#dmgPhotoInfo', card).textContent = 'fotku se nepodařilo načíst'; }
          };
          $('#dmgOk', card).onclick = () => {
            const v = collect(card);
            if (!v.reason) { toast('Vyber, co se stalo (rozbité / shnilé / prošlé / jiné)'); return; }
            const q = total(); if (!(q > 0)) { toast('Zadej množství'); return; }
            const packs = carton && !weighed ? num(v.packs) : 0;
            close('ok');
            resolve({ qty: q, reason: v.reason, note: (v.note || '').trim(), photo, lot: lots.length > 1 ? lotFromVal(v.lot || '') : preLot, lotNo: lotNo || (g && g.lot) || null,
              packs, packQty: packs ? carton.qty : 0 });
          };
        }
      }).then(r => { if (r !== 'ok') resolve(null); });
    });
  }
  /** Zapíše škodu jako doklad S-… (odpis ze skladu). items: výsledky damageDialog + productId. */
  async function commitDamage(items, meta = {}) {
    const lines = [];
    for (const it of items) lines.push({ productId: it.productId, qty: it.qty, reason: it.reason, note: it.note || '', photoId: it.photoId || (it.photo ? await savePhoto(it.photo) : null), lot: it.lot || null, lotNo: it.lotNo || null, packs: it.packs || 0, packQty: it.packQty || 0 });
    const reasons = [...new Set(lines.map(l => l.reason))];
    return commitMovement('damage', lines, { reason: reasons.length === 1 ? reasons[0] : 'mixed', ...meta });
  }

  // ---------- Rozpracované doklady (přežijí zavření appky) ----------
  const drafts = {
    async get(key) { const d = await DB.get('drafts', key); return d ? d.value : null; },
    async set(key, value) { await DB.put('drafts', { key, value }); },
    async clear(key) { await DB.del('drafts', key); }
  };

  // ---------- Skener ----------
  /** Text ze čtečky → jednotný tvar: GS1 etikety jako „(01)…(15)…(10)…“, ostatní kódy beze změny.
   *  Opraví i číslice z USB čtečky na české klávesnici (+ěščřžýáíé → 1234567890). */
  const CZ_DIGITS = { '+': '1', 'ě': '2', 'š': '3', 'č': '4', 'ř': '5', 'ž': '6', 'ý': '7', 'á': '8', 'í': '9', 'é': '0' };
  function cleanScan(text) {
    let t = String(text ?? '').replace(/[\r\n]/g, '').trim();
    if (/[ěščřžýáíé]/.test(t)) t = t.replace(/[+ěščřžýáíé]/g, c => CZ_DIGITS[c]);
    const g = window.GS1 && GS1.parse(t);
    if (g) return g.hri;
    return normCode(t.replace(/^\][A-Za-z]\d/, '').replace(/\x1D/g, ''));
  }
  const gs1Of = (code) => (window.GS1 ? GS1.parse(code) : null);
  /** Krátký popis toho, co etiketa říká (pro hlášky). */
  const gs1Info = (g) => g ? [g.useBy ? 'do ' + fmtDay(g.useBy) : '', g.lot ? 'šarže ' + g.lot : '', g.netKg ? fmtQty(g.netKg) + ' kg' : '', g.count && g.contentGtin ? g.count + ' bal.' : ''].filter(Boolean).join(' · ') : '';

  /** Paletová etiketa jen s SSCC (00): kde už byla přijata (příjemky si SSCC pamatují). */
  const ssccReceipts = (sscc) => state.movements.filter(m => m.type === 'receipt' && m.items.some(i => (i.ssccs || []).includes(sscc)));
  function ssccMessage(g, code) {
    if (!g || !g.sscc) return `Etiketa bez kódu zboží: ${code}`;
    const m = ssccReceipts(g.sscc)[0];
    const it = m && m.items.find(i => (i.ssccs || []).includes(g.sscc));
    return it ? `Paleta SSCC ${g.sscc}: ${it.name} (přijato ${m.docNo}). Číslo palety není kód zboží – naskenuj EAN na kartonu/kusu.`
      : `Číslo palety SSCC ${g.sscc} – neříká, co je uvnitř. Naskenuj EAN na kartonu/kusu, nebo vyber produkt ze seznamu.`;
  }

  /** Dekodér ZXing-C++ (WebAssembly) – čte i dlouhé GS1-128 kódy z kartonů a palet. Načte se při prvním skenu. */
  const zx = {
    ready: null,
    load() {
      if (this.ready) return this.ready;
      if (!window.ZXingWASM || typeof WebAssembly === 'undefined') return (this.ready = Promise.resolve(false));
      ZXingWASM.prepareZXingModule({ overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? new URL('vendor/' + path, location.href).href : prefix + path) } });
      // Prázdný obrázek = načtení a zahřátí modulu.
      this.ready = ZXingWASM.readBarcodes(new ImageData(8, 8), { formats: ['Code128'] }).then(() => true, (e) => { console.warn('ZXing', e); return false; });
      return this.ready;
    },
    async read(imageData) {
      const r = await ZXingWASM.readBarcodes(imageData, { formats: ['Code128', 'EAN-13', 'EAN-8', 'UPC-A', 'UPC-E', 'ITF', 'Code39', 'DataMatrix', 'QRCode', 'DataBar', 'DataBarExpanded'], tryHarder: true, maxNumberOfSymbols: 4, textMode: 'HRI' });
      return r.filter(b => b.isValid !== false && b.text).map(b => b.text);
    }
  };

  const scanner = {
    running: false, paused: false, onCode: null, lastCode: null, lastSeen: 0,
    stream: null, video: null, track: null, native: null, timer: null, html5: null, engine: '', zoomIdx: 0,
    async open(title, onCode, { ignoreCode = null } = {}) {
      this.onCode = onCode;
      $('#scanTitle').textContent = title;
      $('#scanLast').textContent = ''; $('#scanLast').className = 'scan-last';
      $('#scanManual').value = '';
      $('#scanModal').classList.remove('hidden'); raiseLayer($('#scanModal'));
      this.lastCode = ignoreCode; this.lastSeen = Date.now(); // ignoreCode: etiketa, která už je započtená a může být ještě v záběru
      await this.start();
    },
    async start() {
      if (this.running) return;
      const reader = $('#reader');
      reader.innerHTML = `<div class="cam-wrap"><video playsinline muted autoplay></video><div class="scan-guide"><span></span></div>
        <div class="cam-tools"><button type="button" class="camtool hidden" id="camTorch" title="Svítilna"><svg class="ic" aria-hidden="true"><use href="#i-torch"/></svg></button><button type="button" class="camtool hidden" id="camZoom" title="Přiblížit">1×</button></div>
        <div class="cam-hint" id="camHint">Načítám čtečku…</div></div>`;
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Prohlížeč nepovoluje kameru (je potřeba https).');
        const [stream, zxOk] = await Promise.all([
          navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } }),
          zx.load()
        ]);
        if ($('#scanModal').classList.contains('hidden')) { stream.getTracks().forEach(t => t.stop()); return; } // mezitím zavřeno
        this.stream = stream; this.track = stream.getVideoTracks()[0];
        try { await this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (_) {}
        this.video = $('video', reader); this.video.srcObject = stream;
        await this.video.play().catch(() => {});
        // Nativní čtečka (Android Chrome) je rychlá; ZXing-C++ běží všude a jistí ji.
        this.native = null;
        if ('BarcodeDetector' in window) {
          try {
            const sup = await BarcodeDetector.getSupportedFormats();
            const want = ['code_128', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'itf', 'code_39', 'data_matrix', 'qr_code'].filter(f => sup.includes(f));
            if (want.includes('code_128')) this.native = new BarcodeDetector({ formats: want });
          } catch (_) {}
        }
        if (!this.native && !zxOk) { this.stopStream(); return this.startHtml5(); }
        this.engine = [this.native ? 'nativní' : '', zxOk ? 'ZXing' : ''].filter(Boolean).join(' + ');
        this.running = true; this.paused = false; this.tick = 0;
        this.setupTools();
        $('#camHint').textContent = 'Namiř na čárový kód – celý kód ať je v rámečku';
        this.loop(zxOk);
      } catch (err) {
        this.stopStream();
        reader.innerHTML = `<div class="empty" style="color:#fff"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg></div>Kameru nelze spustit.<br><span class="small">${esc(err && err.message || err)}</span><br><span class="small">Zadej kód ručně níže, nebo použij USB/Bluetooth čtečku.</span></div>`;
      }
    },
    setupTools() {
      const caps = (this.track && this.track.getCapabilities) ? this.track.getCapabilities() : {};
      const torch = $('#camTorch');
      if (caps.torch) { let on = false; torch.classList.remove('hidden'); torch.onclick = async () => { on = !on; try { await this.track.applyConstraints({ advanced: [{ torch: on }] }); torch.classList.toggle('on', on); } catch (_) {} }; }
      const zoom = $('#camZoom');
      if (caps.zoom && caps.zoom.max > caps.zoom.min) {
        const steps = [Math.max(1, caps.zoom.min), 1.5, 2, 3].filter((z, i, a) => z <= caps.zoom.max && a.indexOf(z) === i);
        if (steps.length > 1) { zoom.classList.remove('hidden'); this.zoomIdx = 0; zoom.onclick = async () => { this.zoomIdx = (this.zoomIdx + 1) % steps.length; try { await this.track.applyConstraints({ advanced: [{ zoom: steps[this.zoomIdx] }] }); zoom.textContent = steps[this.zoomIdx] + '×'; } catch (_) {} }; }
      }
    },
    loop(zxOk) {
      const canvas = this.canvas || (this.canvas = document.createElement('canvas'));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      let nativeMisses = 0;
      const step = async () => {
        if (!this.running) return;
        const v = this.video;
        if (!this.paused && v && v.readyState >= 2 && v.videoWidth) {
          try {
            let texts = [];
            if (this.native) {
              const r = await this.native.detect(v);
              texts = r.map(b => b.rawValue).filter(Boolean);
              nativeMisses = texts.length ? 0 : nativeMisses + 1;
            }
            // ZXing: bez nativní čtečky pokaždé, s ní jen když dlouho nic nenašla (každý 3. snímek).
            if (!texts.length && zxOk && (!this.native || (nativeMisses > 4 && nativeMisses % 3 === 0))) {
              // Střed obrazu (rámeček): celá šířka, 60 % výšky; každý 2. pokus celý snímek (široké paletové kódy,
              // které se do rámečku nevejdou nebo jsou mimo střed). Max. 1600 px pro rychlost.
              const vw = v.videoWidth, vh = v.videoHeight; this.zxPass = (this.zxPass || 0) + 1;
              const full = this.zxPass % 2 === 0;
              const ch = full ? vh : Math.round(vh * (vw > vh ? 0.8 : 0.6)), cy = Math.round((vh - ch) / 2);
              const scale = Math.min(1, 1600 / Math.max(vw, ch));
              canvas.width = Math.round(vw * scale); canvas.height = Math.round(ch * scale);
              ctx.drawImage(v, 0, cy, vw, ch, 0, 0, canvas.width, canvas.height);
              texts = await zx.read(ctx.getImageData(0, 0, canvas.width, canvas.height));
            }
            if (texts.length && this.running && !this.paused) {
              // Na paletě jsou dva kódy: přednost má ten se zbožím (GTIN), ne samotné SSCC.
              const best = texts.map(cleanScan).sort((a, b) => { const ga = gs1Of(a), gb = gs1Of(b); return (gb && gb.gtin ? 1 : 0) - (ga && ga.gtin ? 1 : 0); })[0];
              this.handle(best, true);
            }
          } catch (e) { console.warn('scan', e); }
        }
        this.timer = setTimeout(step, this.native ? 90 : 60);
      };
      step();
    },
    /** Záložní čtečka pro staré prohlížeče (bez WebAssembly). */
    async startHtml5() {
      try {
        $('#reader').innerHTML = '';
        this.html5 = this.html5 || new Html5Qrcode('reader', {
          formatsToSupport: [
            Html5QrcodeSupportedFormats.EAN_13, Html5QrcodeSupportedFormats.EAN_8, Html5QrcodeSupportedFormats.CODE_128,
            Html5QrcodeSupportedFormats.CODE_39, Html5QrcodeSupportedFormats.UPC_A, Html5QrcodeSupportedFormats.UPC_E,
            Html5QrcodeSupportedFormats.ITF, Html5QrcodeSupportedFormats.QR_CODE, Html5QrcodeSupportedFormats.DATA_MATRIX
          ],
          experimentalFeatures: { useBarCodeDetectorIfSupported: true }, verbose: false
        });
        await this.html5.start({ facingMode: 'environment' },
          { fps: 10, qrbox: (w, h) => ({ width: Math.floor(w * 0.95), height: Math.floor(Math.min(h * 0.6, 220)) }), aspectRatio: 1.5, videoConstraints: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } } },
          (text) => { if (!this.paused) this.handle(cleanScan(text), true); }, () => {});
        this.running = true; this.paused = false; this.engine = 'html5-qrcode';
      } catch (err) {
        $('#reader').innerHTML = `<div class="empty" style="color:#fff"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg></div>Kameru nelze spustit.<br><span class="small">${esc(err && err.message || err)}</span><br><span class="small">Zadej kód ručně níže.</span></div>`;
      }
    },
    /** Zpracuje přečtený kód. Z kamery: stejný kód se znovu přijme až poté, co zmizí ze záběru (další karton se stejnou etiketou). */
    handle(text, fromCamera = false) {
      const code = cleanScan(text); if (!code) return;
      const now = Date.now();
      if (fromCamera && code === this.lastCode && now - this.lastSeen < 1300) { this.lastSeen = now; return; }
      this.lastCode = code; this.lastSeen = now;
      const g = gs1Of(code);
      if (g && !g.gtin) {
        // Samotné SSCC (00) – číslo palety, neříká co je uvnitř. Příjem ho umí (vybere se produkt ručně), jinde jen hláška.
        if (g.sscc && this.onCode && this.onCode.sscc) return this.onCode(code);
        const msg = ssccMessage(g, code);
        if (!$('#scanModal').classList.contains('hidden')) this.feedback(msg, false); else { beep(false); toast(msg, 5000); }
        return;
      }
      if (this.onCode) this.onCode(code);
    },
    feedback(msg, ok) {
      if ($('#scanModal').classList.contains('hidden')) { beep(ok); toast(msg, 3000); return; }
      const el = $('#scanLast'); el.textContent = msg; el.className = 'scan-last ' + (ok ? 'ok' : 'bad'); beep(ok);
      if (ok && navigator.vibrate) navigator.vibrate(60);
    },
    async pause() { this.paused = true; if (this.html5 && this.engine === 'html5-qrcode') { try { this.html5.pause(true); } catch (_) {} } },
    async resume() { this.paused = false; this.lastSeen = Date.now(); if (this.html5 && this.engine === 'html5-qrcode') { try { this.html5.resume(); } catch (_) {} } },
    stopStream() {
      clearTimeout(this.timer); this.timer = null;
      if (this.stream) { this.stream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} }); }
      this.stream = null; this.track = null; if (this.video) { this.video.srcObject = null; this.video = null; }
    },
    async close() {
      $('#scanModal').classList.add('hidden'); $('#scanModal').style.zIndex = '';
      this.stopStream();
      if (this.html5 && this.engine === 'html5-qrcode' && this.running) { try { await this.html5.stop(); } catch (_) {} }
      this.running = false; this.paused = false; this.onCode = null; this.engine = '';
    }
  };
  $('#scanClose').onclick = () => scanner.close();
  $('#scanManualBtn').onclick = () => { const v = $('#scanManual').value; if (v.trim()) { scanner.handle(v); $('#scanManual').value = ''; } };
  $('#scanManual').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#scanManualBtn').click(); } };

  // ---------- Externí čtečka (USB / Bluetooth, režim klávesnice) ----------
  /* Čtečka „píše“ kód jako klávesnice velmi rychle a končí Enterem (nebo Tabem). Takové rychlé sekvence se
   * zachytí kdekoli v aplikaci a pošlou tam, kam by šel sken z kamery: otevřený skener, okno (vážení),
   * nebo aktuální obrazovka (příjem, výdej, inventura, objednávka…). Oddělovač GS1 (FNC1) čtečky posílají jako Ctrl+]. */
  let pageScan = null;   // obsluha skenu aktuální obrazovky (nastavují obrazovky, render() ji maže)
  let dialogScan = null; // obsluha skenu v otevřeném okně (např. vážení kartonů)
  function routeScan(raw) {
    const code = cleanScan(raw); if (!code) return;
    if (!$('#scanModal').classList.contains('hidden')) return scanner.handle(code);
    if (!$('#errScreen').classList.contains('hidden')) { beep(false); return; }
    const g = gs1Of(code);
    if (g && !g.gtin) { // paleta SSCC: příjem ji zpracuje, jinde jen hláška
      const dlg = $$('.modal').some(m => m.id !== 'scanModal' && !m.classList.contains('hidden'));
      if (g.sscc && pageScan && pageScan.sscc && !dlg) return pageScan(code);
      return scanner.handle(code);
    }
    const dlgOpen = $$('.modal').some(m => m.id !== 'scanModal' && !m.classList.contains('hidden'));
    if (dlgOpen) { if (dialogScan) dialogScan(code); else { beep(false); toast('Nejdřív dokonči otevřené okno, pak skenuj.'); } return; }
    (pageScan || quickScanHandle)(code);
  }
  const wedge = { buf: '', t: 0, timer: null, field: null, before: '' };
  const isGsKey = (e) => e.key === '\x1D' || e.key === 'GroupSeparator' || (e.ctrlKey && (e.key === ']' || e.code === 'BracketRight'));
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    const tag = t && t.tagName;
    const editable = t && (t.isContentEditable || tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && !['button', 'submit', 'checkbox', 'radio'].includes(t.type)));
    // Do textových polí (kód produktu, hledání, ruční zadání) čtečka normálně píše; GS se vloží jako znak.
    const textField = editable && !(tag === 'INPUT' && ['number', 'date'].includes(t.type));
    if (textField) {
      if (isGsKey(e) && tag === 'INPUT') { e.preventDefault(); const a = t.selectionStart ?? t.value.length; t.value = t.value.slice(0, a) + '\x1D' + t.value.slice(t.selectionEnd ?? a); }
      return;
    }
    const now = performance.now();
    if (now - wedge.t > 60) { wedge.buf = ''; wedge.field = editable ? t : null; wedge.before = editable ? t.value : ''; }
    wedge.t = now;
    const fire = () => {
      clearTimeout(wedge.timer); const code = wedge.buf; wedge.buf = '';
      if (wedge.field) { try { wedge.field.value = wedge.before; } catch (_) {} } // číslo z kódu nepatří do pole s množstvím
      routeScan(code);
    };
    if (e.key === 'Enter' || e.key === 'Tab') {
      if (wedge.buf.length >= 4) { e.preventDefault(); e.stopPropagation(); fire(); }
      else wedge.buf = '';
      return;
    }
    if (isGsKey(e)) { e.preventDefault(); wedge.buf += '\x1D'; return; }
    if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      wedge.buf += e.key;
      clearTimeout(wedge.timer);
      wedge.timer = setTimeout(() => { if (wedge.buf.length >= 8 && performance.now() - wedge.t < 200) fire(); else wedge.buf = ''; }, 150); // čtečka bez Enteru
    }
  }, true);

  // ---------- Formulář produktu ----------
  async function productForm(product = {}, { codeLocked = false } = {}) {
    const cats = [...new Set(state.products.map(p => p.category).filter(Boolean))].sort();
    let packs = (product.packs || (product.altCodes || []).map(c => ({ code: c, qty: 1 }))).map(k => ({ code: k.code, qty: k.qty }));
    const res = await dialog(`
      <div class="modal-head"><strong>${product.id ? 'Upravit produkt' : 'Nový produkt'}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <form>
        <div class="field"><label>Kód (čárový kód / EAN) *</label>
          <div class="row"><input class="grow mono" name="code" value="${esc(product.code || '')}" required ${codeLocked ? 'readonly' : ''} placeholder="859…">
          ${codeLocked ? '' : '<button type="button" class="btn secondary" id="pfScan"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg></button>'}</div></div>
        <div class="field"><label>Název *</label><input name="name" value="${esc(product.name || '')}" required placeholder="Sýr Eidam 30% 1 kg"></div>
        <div class="grid2">
          <div class="field"><label>Jednotka</label><select name="unit">${UNITS.map(u => `<option ${u === (product.unit || 'ks') ? 'selected' : ''}>${u}</option>`).join('')}</select></div>
          <div class="field"><label>Kategorie</label><input name="category" list="catList" value="${esc(product.category || '')}" placeholder="Mléčné výrobky"><datalist id="catList">${cats.map(c => `<option value="${esc(c)}">`).join('')}</datalist></div>
        </div>
        <div class="grid2">
          <div class="field"><label>Minimální zásoba (upozornění)</label><input name="minStock" type="number" step="any" min="0" value="${esc(product.minStock ?? '')}" placeholder="0"></div>
          <div class="field"><label>Umístění ve skladu</label><input name="location" value="${esc(product.location || '')}" placeholder="Regál A3"></div>
        </div>
        <div class="grid2">
          <div class="field"><label>Dodavatel</label><input name="supplier" value="${esc(product.supplier || '')}"></div>
          <div class="field"><label>Cena bez DPH v Kč (sklad CZ)</label><input name="price" type="number" step="any" min="0" value="${esc(product.price ?? '')}"></div>
        </div>
        <div class="grid2">
          <div class="field"><label>Cena bez DPH v € (sklad SK)</label><input name="priceEur" type="number" step="any" min="0" value="${esc(product.priceEur ?? '')}"></div>
          <div class="field"><label>DPH (%) – prázdné = výchozí z Nastavení</label><input name="vat" type="number" step="any" min="0" max="100" value="${esc(product.vat ?? '')}" placeholder="např. 12"></div>
        </div>
        <div class="grid2">
          <div class="field"><label>Hmotnost 1 ks (kg)</label><input name="weight" type="number" step="any" min="0" value="${esc(product.weight ?? '')}" placeholder="např. 1"></div>
        </div>
        <div class="field"><label>Balení a další čárové kódy (kód kartonu + kolik kusů je uvnitř)</label>
          <div id="pkRows"></div>
          <div class="row" style="margin-top:6px"><button type="button" class="btn sm secondary" id="pkAdd"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Přidat kód balení</button><span class="muted small">Sken kartonu pak rovnou přičte celé balení.</span></div>
        </div>
        ${product.id ? '' : `<div class="grid2"><div class="field"><label>Počáteční stav – ${esc(whName(state.wh))}</label><input name="stock" type="number" step="any" min="0" inputmode="decimal" value="0"></div>
          ${dateField('initUseBy', '', 'Spotřebujte do (u počátečního stavu)')}</div>`}
        <details class="pf-more" ${product.shelfLifeDays ? 'open' : ''}><summary>Dopočítat trvanlivost z data výroby (nepovinné)</summary>
          <p class="muted small">Datum trvanlivosti se zadává při příjmu zboží – stačí ho opsat z obalu. Pokud na obalu bývá jen datum výroby, vyplň tady, kolik dní zboží vydrží, a aplikace datum dopočítá sama.</p>
          <div class="field"><label>Vydrží dní od výroby</label><input name="shelfLifeDays" type="number" min="0" inputmode="numeric" value="${esc(product.shelfLifeDays ?? '')}" placeholder="např. 60"></div>
        </details>
        <div class="field"><label>Poznámka</label><textarea name="note" rows="2">${esc(product.note || '')}</textarea></div>
        <div class="row" style="justify-content:flex-end">
          ${product.id ? '<button type="button" class="btn danger" id="pfDelete">Smazat</button><span class="grow"></span>' : ''}
          <button type="button" class="btn secondary" data-close>Zrušit</button>
          <button type="submit" class="btn">Uložit</button>
        </div>
      </form>`, {
      onOpen(card, close) {
        const sb = $('#pfScan', card);
        if (sb) sb.onclick = () => scanner.open('Naskenuj kód produktu', (code) => { $('[name=code]', card).value = code; scanner.feedback(`Kód: ${code}`, true); setTimeout(() => scanner.close(), 400); });
        const drawPacks = () => {
          $('#pkRows', card).innerHTML = packs.length ? packs.map((k, i) => `<div class="row pack-row"><input class="mono grow" data-pk-code="${i}" value="${esc(k.code)}" placeholder="kód balení (karton)" autocomplete="off"><input type="number" step="any" min="0" inputmode="decimal" data-pk-qty="${i}" value="${esc(k.qty ?? '')}" placeholder="ks" title="Kolik kusů je v balení"><button type="button" class="iconbtn" data-pk-scan="${i}" title="Naskenovat kód balení"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg></button><button type="button" class="iconbtn" data-pk-del="${i}" title="Odebrat"><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button></div>`).join('')
            : '<div class="muted small">Zatím žádné. Kód kartonu jde přidat i rovnou při příjmu: neznámý kód → „karton produktu, který už mám“.</div>';
          $$('[data-pk-code]', card).forEach(i => i.oninput = () => { packs[i.dataset.pkCode].code = i.value; });
          $$('[data-pk-qty]', card).forEach(i => i.oninput = () => { packs[i.dataset.pkQty].qty = i.value; });
          $$('[data-pk-del]', card).forEach(b => b.onclick = () => { packs.splice(Number(b.dataset.pkDel), 1); drawPacks(); });
          $$('[data-pk-scan]', card).forEach(b => b.onclick = () => scanner.open('Naskenuj kód balení', (code) => { packs[b.dataset.pkScan].code = code; scanner.feedback(`Kód: ${code}`, true); setTimeout(() => { scanner.close(); drawPacks(); }, 400); }));
        };
        drawPacks();
        $('#pkAdd', card).onclick = () => { packs.push({ code: '', qty: '' }); drawPacks(); const inputs = $$('[data-pk-code]', card); if (inputs.length) inputs[inputs.length - 1].focus(); };
        const db = $('#pfDelete', card);
        if (db) db.onclick = async () => {
          close(null);
          if (await confirmDlg('Smazat produkt', `Opravdu smazat „${product.name}“? Historie pohybů zůstane zachována.`, 'Smazat', true)) {
            await DB.del('products', product.id); await loadAll(); toast('Produkt smazán'); render();
          }
        };
      }
    });
    if (!res) return null;
    const p = {
      ...product, id: product.id || uid(), code: res.code, name: res.name, unit: res.unit, category: res.category.trim(),
      minStock: res.minStock === '' ? null : Number(res.minStock), location: res.location.trim(), supplier: res.supplier.trim(),
      price: res.price === '' ? null : Number(res.price), note: res.note.trim(),
      weight: res.weight === '' ? null : Number(res.weight), shelfLifeDays: res.shelfLifeDays === '' ? null : Number(res.shelfLifeDays),
      packs: packs.map(k => ({ code: normCode(k.code), qty: Number(String(k.qty).replace(',', '.')) })).filter(k => k.code),
      priceEur: res.priceEur === '' ? null : Number(res.priceEur), vat: res.vat === '' ? null : Number(res.vat),
      createdAt: product.createdAt || Date.now()
    };
    if (!product.id) {
      // Počáteční stav jde do právě vybraného skladu (jako šarže bez data).
      const init = round3(Number(res.stock || 0)); setStockOf(p, state.wh, init);
      if (init > 0) p.batches = [{ id: uid(), qty: init, prodDate: null, useBy: res.initUseBy || null, receivedAt: Date.now(), wh: state.wh }];
      if (res.initUseBy) p.lastUseBy = res.initUseBy;
    } else migrateProduct(p);
    const badPack = p.packs.find(k => !(k.qty > 0));
    if (badPack) { toast(`U balení s kódem ${badPack.code} chybí počet kusů.`, 3500); return productForm(p, { codeLocked }); }
    try { await saveProduct(p); toast(product.id ? 'Produkt uložen' : 'Produkt vytvořen'); return p; }
    catch (err) { toast(err.message, 3500); return productForm(p, { codeLocked }); }
  }

  /** Neznámý kód při skenu: založit nový produkt, nebo kód uložit jako balení (karton) existujícího produktu. Vrací {p, pack} nebo null. */
  async function resolveUnknownCode(code) {
    const g = gs1Of(code);
    if (g && !g.gtin) { toast('Tento kód neobsahuje kód zboží (GTIN) – naskenuj jiný kód na etiketě.', 3500); return null; }
    const key = g ? g.gtin : code; // z etikety kartonu se uloží jen GTIN (bez data a šarže)
    if (!can('products')) {
      await dialog(`<div class="modal-head"><strong>Neznámý kód</strong><button class="iconbtn" data-close>${I('x')}</button></div>
        <p style="margin-top:0">Kód <span class="mono">${esc(key)}</span> v databázi není.</p>
        <p>Nový produkt nebo kód kartonu (EAN) zadává kancelář. Kód si poznač nebo vyfoť etiketu a předej ji do kanceláře.</p>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Rozumím</button></div>`);
      return null;
    }
    const r = await dialog(`
      <div class="modal-head"><strong>Neznámý kód</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <p style="margin-top:0">${g ? `Etiketa kartonu/palety s kódem zboží <span class="mono">${esc(key)}</span>${gs1Info(g) ? ` <span class="muted small">(${esc(gs1Info(g))})</span>` : ''}` : `Kód <span class="mono">${esc(code)}</span>`} v databázi není. Co to je?</p>
      <div class="list">
        <button type="button" class="btn big" id="ucPack"><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> Karton / balení produktu, který už mám</button>
        <button type="button" class="btn secondary big" id="ucNew"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Nový produkt</button>
        <button type="button" class="btn secondary" data-close>Zrušit</button>
      </div>`, { onOpen(card, close) { $('#ucPack', card).onclick = () => close('pack'); $('#ucNew', card).onclick = () => close('new'); } });
    let hit = null;
    if (r === 'pack') hit = await registerPack(key, g);
    if (r === 'new') { const p = await productForm({ code: key }, { codeLocked: true }); hit = p ? { p: productById(p.id) || p, pack: null } : null; }
    if (hit && g) return lookupCode(code) || { ...hit, gs1: g };
    return hit;
  }
  /** Uloží kód kartonu k vybranému produktu (kolik kusů je uvnitř). */
  async function registerPack(code, g = null) {
    const p = await pickProduct(); if (!p) return null;
    const guess = g && g.netKg && isWeighed(p) ? (p.unit === 'g' ? g.netKg * 1000 : g.netKg) : '';
    const r = await dialog(`
      <div class="modal-head"><strong><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> ${esc(p.name)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <form>
        <div class="field"><label>Kolik ${esc(p.unit)} je v jednom balení s kódem <span class="mono">${esc(code)}</span>?</label><input name="qty" type="number" step="any" min="0" inputmode="decimal" placeholder="např. 12" value="${guess}" required></div>
        ${g && g.contentGtin ? `<p class="muted small">Naskenovaná paleta obsahuje ${g.count || '?'} těchto balení – zadej, kolik ${esc(p.unit)} je v <strong>jednom</strong> balení (kartonu).</p>` : ''}
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn secondary" data-close>Zrušit</button><button type="submit" class="btn">Uložit balení</button></div>
      </form>`);
    if (!r) return null;
    const qty = Number(String(r.qty).replace(',', '.')); if (!(qty > 0)) { toast('Zadej počet kusů v balení'); return null; }
    const pack = { code: normCode(code), qty: round3(qty) };
    const upd = { ...p, packs: [...(p.packs || []), pack] };
    try { await saveProduct(upd); } catch (err) { toast(err.message, 3500); return null; }
    toast(`Uloženo: ${p.name} – balení ${fmtQty(qty)} ${p.unit}`);
    return { p: productById(p.id), pack: qty > 1 ? pack : null };
  }

  /** Dotaz na množství. S `dates: true` (příjem) navíc datum výroby a trvanlivost a vrací objekt {qty, prodDate, useBy}.
   *  S `pack` (naskenovaný karton) je navíc pole „Počet balení“, které dopočítá celkové množství. */
  async function qtyDialog(product, { title, defaultQty = 1, extraHtml = '', dates = false, prodDate = '', useBy = '', lotNo = '', wh = state.wh, pack = null, packsDefault = 1, lots = null } = {}) {
    const res = await dialog(`
      <div class="modal-head"><strong>${esc(title || product.name)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <div class="muted mono" style="margin-bottom:8px">${esc(product.code)} · skladem ${fmtQty(stockOf(product, wh))} ${esc(product.unit)} ${whBadge(wh)}</div>
      ${extraHtml}
      <form>
        ${pack ? `<div class="pack-note"><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> Naskenováno balení: <strong>${fmtQty(pack.qty)} ${esc(product.unit)}</strong> v jednom</div>
        <div class="grid2">
          <div class="field"><label>Počet balení</label><input name="packs" type="number" step="any" min="0" inputmode="decimal" value="${esc(packsDefault)}"></div>
          <div class="field"><label>Celkem (${esc(product.unit)})</label><input name="qty" type="number" step="any" min="0" inputmode="decimal" value="${defaultQty}" required></div>
        </div>` : `<div class="field"><label>Množství (${esc(product.unit)})</label><input name="qty" type="number" step="any" min="0" inputmode="decimal" value="${defaultQty}" required></div>`}
        ${lots && lots.length > 1 ? `<div class="field"><label>Trvanlivost ze skladu (která šarže se má vydat)</label><select name="lot">${lotOptions(product, wh, null, product.unit)}</select></div>` : ''}
        ${dates ? `<div class="grid2">
          ${dateField('useBy', useBy, 'Spotřebujte do / Minimální trvanlivost')}
          ${dateField('prodDate', prodDate, 'Datum výroby (nepovinné)', { mode: 'past' })}
        </div>
        ${product.shelfLifeDays ? `<p class="muted small" style="margin-top:-4px">Když zadáš jen datum výroby, trvanlivost se dopočítá (výroba + ${product.shelfLifeDays} dní).</p>` : ''}
        <div class="field"><label>Šarže / LOT</label><input name="lotNo" value="${esc(lotNo)}" placeholder="volitelné" autocomplete="off"></div>` : ''}
        <div class="row" style="justify-content:flex-end">
          <button type="button" class="btn secondary" data-close>Zrušit</button>
          <button type="submit" class="btn">OK</button>
        </div>
      </form>`, {
      onOpen(card) {
        if (pack) { const pk = $('[name=packs]', card), q = $('[name=qty]', card); pk.oninput = () => { q.value = round3(Number(String(pk.value).replace(',', '.')) * pack.qty); }; }
        if (!dates) return;
        const pd = $('[name=prodDate]', card), ubF = $('[name=useBy]', card).closest('.datefield');
        pd.onchange = () => { if (pd.value && product.shelfLifeDays && !ubF.dataset.touched) ubF.setDate(addDays(pd.value, Number(product.shelfLifeDays))); };
      }
    });
    if (!res) return null;
    const q = Number(res.qty);
    if (!Number.isFinite(q)) return null;
    if (lots) return { qty: q, lot: lotFromVal(res.lot || '') };
    return dates ? { qty: q, prodDate: res.prodDate || null, useBy: res.useBy || null, lotNo: (res.lotNo || '').trim() || null } : q;
  }

  /** Vážené zboží (kg): skladník zapíše váhu každého kusu, součet jde do objednávky. */
  function weighDialog(p, orderedQty, previous, extraHtml = '', firstCode = null) {
    return new Promise((resolve0) => {
      const resolve = (v) => { dialogScan = null; if (!$('#scanModal').classList.contains('hidden')) scanner.close(); resolve0(v); };
      let weights = previous && previous.length ? previous.map(String) : [''];
      dialog(`
        <div class="modal-head"><strong><svg class="ic" aria-hidden="true"><use href="#i-scale"/></svg> Zvaž: ${esc(p.name)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <p class="muted small" style="margin-top:0">Objednáno <strong>${fmtQty(orderedQty)} ${esc(p.unit)}</strong>. Zapiš váhu každého kusu, součet se zapíše do objednávky.</p>
        ${extraHtml}
        <div id="wRows" class="list"></div>
        <div class="row" style="margin-top:10px"><button type="button" class="btn secondary sm" id="wAdd"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Další kus</button><button type="button" class="btn secondary sm" id="wScan" title="Váha se načte z etikety kartonu (GS1)"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> Váhy z etiket</button><span class="grow"></span><div>Celkem <strong id="wTotal">0</strong> ${esc(p.unit)}</div></div>
        <div class="row" style="justify-content:flex-end;margin-top:12px"><button type="button" class="btn secondary" data-close>Zrušit</button><button type="button" class="btn" id="wOk">OK</button></div>`, {
        onOpen(card, close) {
          const num = (w) => Number(String(w).replace(',', '.')) || 0;
          const total = () => round3(weights.reduce((s, w) => s + num(w), 0));
          const draw = (focusLast) => {
            $('#wRows', card).innerHTML = weights.map((w, i) => `<div class="row weigh-row"><span class="muted small" style="width:52px">Kus ${i + 1}</span><input type="number" step="any" min="0" inputmode="decimal" data-w="${i}" value="${esc(w)}" placeholder="0"><span class="muted small">${esc(p.unit)}</span><button type="button" class="iconbtn" data-wdel="${i}" ${weights.length === 1 ? 'disabled' : ''}><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button></div>`).join('');
            $('#wTotal', card).textContent = fmtQty(total());
            $$('[data-w]', card).forEach(inp => {
              inp.oninput = () => { weights[inp.dataset.w] = inp.value; $('#wTotal', card).textContent = fmtQty(total()); };
              inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#wAdd', card).click(); } };
            });
            $$('[data-wdel]', card).forEach(b => b.onclick = () => { weights.splice(Number(b.dataset.wdel), 1); draw(true); });
            if (focusLast) { const inputs = $$('[data-w]', card); const last = inputs[inputs.length - 1]; if (last) last.focus(); }
          };
          draw(true);
          $('#wAdd', card).onclick = () => { weights.push(''); draw(true); };
          // Sken etikety kartonu s váhou (310n) přidá kus s touto váhou – kamerou i externí čtečkou.
          const addKg = (code) => {
            const hit = lookupCode(code);
            if (!hit || hit.p.id !== p.id) { scanner.feedback(hit ? `To je ${hit.p.name}, ne ${p.name}!` : `Neznámý kód ${code}`, false); return; }
            if (!hit.gs1 || !hit.gs1.netKg) { scanner.feedback('Na etiketě není váha – zapiš ji ručně', false); return; }
            const kg = gs1Qty(hit);
            const emptyIdx = weights.findIndex(w => !num(w));
            if (emptyIdx >= 0) weights[emptyIdx] = String(kg); else weights.push(String(kg));
            draw(false);
            scanner.feedback(`✓ +${fmtQty(kg)} ${p.unit} · ${weights.filter(w => num(w)).length} ks · celkem ${fmtQty(total())} ${p.unit}`, true);
          };
          dialogScan = addKg;
          $('#wScan', card).onclick = () => scanner.open(`Váhy z etiket: ${p.name}`, addKg, { ignoreCode: firstCode });
          $('#wOk', card).onclick = () => {
            const ws = weights.map(num).filter(w => w > 0);
            if (!ws.length) return toast('Zapiš aspoň jednu váhu');
            close('ok'); resolve({ weights: ws, total: round3(ws.reduce((s, w) => s + w, 0)) });
          };
        }
      }).then(r => { if (r !== 'ok') resolve(null); });
    });
  }

  // ---------- Routing ----------
  const routes = {};
  function currentRoute() { const h = location.hash.replace(/^#/, '') || '/'; const [path, qs] = h.split('?'); return { path, params: new URLSearchParams(qs || '') }; }
  let lastPath = null;
  async function render() {
    const { path, params } = currentRoute();
    if (ROUTE_PERM[path] && !can(ROUTE_PERM[path])) { location.replace(path === '/faktura' && params.get('id') ? `#/objednavka?id=${params.get('id')}` : path.startsWith('/palet') ? '#/prijem' : '#/'); return; }
    const fn = routes[path] || routes['/'];
    if (path !== lastPath) { lastPath = path; window.scrollTo(0, 0); } // nová obrazovka začíná nahoře
    document.body.classList.toggle('print-label', path === '/stitek' || path === '/faktura' || path === '/dodaci-list');
    document.body.classList.toggle('wide-view', path === '/sklad3d');
    $$('[data-route]').forEach(a => a.classList.toggle('active', a.dataset.route === path));
    $('#sidenav').classList.remove('open'); $('#backdrop').classList.remove('open');
    pageScan = null;
    await fn($('#view'), params);
  }
  window.addEventListener('hashchange', render);
  $('#menuBtn').onclick = () => { $('#sidenav').classList.toggle('open'); $('#backdrop').classList.toggle('open'); };
  /** Přepnutí skladu pro toto zařízení: příjem, výdej, inventura a zobrazené stavy se pak týkají vybraného skladu. */
  $('#whBtn').onclick = async () => {
    const r = await dialog(`
      <div class="modal-head"><strong>Ve kterém skladu pracuješ?</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <p class="muted small" style="margin-top:0">Příjem, výdej, inventura a zobrazené stavy se budou týkat vybraného skladu. Objednávky mají svůj sklad určený už při zadání.</p>
      <div class="list">${WAREHOUSES.map(w => `<button type="button" class="btn big ${w.id === state.wh ? '' : 'secondary'}" data-pick-wh="${w.id}">${w.flag} ${esc(w.name)}${w.id === state.wh ? ' · vybraný' : ''}</button>`).join('')}</div>`, {
      onOpen(card, close) { $$('[data-pick-wh]', card).forEach(b => b.onclick = () => close(b.dataset.pickWh)); }
    });
    if (r && r !== state.wh) { setWh(r); toast(`${whInfo(r).flag} ${whName(r)}`); render(); }
  };
  $('#tabMore').onclick = (e) => { e.preventDefault(); $('#menuBtn').click(); };
  $('#backdrop').onclick = () => { $('#sidenav').classList.remove('open'); $('#backdrop').classList.remove('open'); };
  const setTitle = (t) => { $('#pageTitle').textContent = t; document.title = `${t} · IMCO Sklad`; };

  // ---------- Přehled ----------
  routes['/'] = async (el) => {
    setTitle('Přehled');
    const wh = state.wh;
    const low = state.products.filter(p => p.minStock != null && stockOf(p, wh) <= p.minStock);
    const zero = state.products.filter(p => stockOf(p, wh) <= 0);
    const totalValue = can('prices') ? state.products.reduce((s, p) => s + (priceOf(p, wh) || 0) * stockOf(p, wh), 0) : 0;
    const recent = state.movements.filter(m => m.wh === wh || m.whTo === wh).slice(0, 8);
    const openOrders = state.orders.filter(o => !isSample(o) && (o.status === 'new' || o.status === 'preparing'));
    const openSamples = state.orders.filter(o => isSample(o) && (o.status === 'new' || o.status === 'preparing'));
    const inboundWait = (state.inbound || []).filter(x => x.status === 'open' || x.status === 'counting').length;
    const tile = (href, icon, title, sub, n) => `<a class="tile" href="${href}"><span class="tile-ic">${I(icon)}</span><span class="tile-tx"><strong>${title}</strong><small>${sub}</small></span>${n ? `<span class="tile-n">${n}</span>` : ''}</a>`;
    el.innerHTML = `
      <div class="row between dash-head"><div><div class="muted">Pracuješ ve skladu</div><h2>${whInfo(wh).flag} ${esc(whName(wh))}</h2></div><button class="btn secondary" id="dashWh">${I('swap')} Přepnout sklad</button></div>
      <div class="tiles">
        ${tile('#/objednavky', 'orders', 'Objednávky', openOrders.length ? 'čeká na vyřízení' : can('orders') ? 'zadat a vychystat' : 'vychystat', openOrders.length)}
        ${openSamples.length ? tile('#/vzorky', 'sample', 'Vzorky', 'zásilky vzorků k vychystání', openSamples.length) : ''}
        ${tile('#/prijem', 'in', 'Příjem', 'zboží přijelo na sklad')}
        ${inboundWait ? tile(can('inbound') ? '#/palety' : '#/prijem', 'package', 'Palety k přepočítání', 'slepý příjem palet', inboundWait) : ''}
        ${tile('#/vydej', 'out', 'Výdej', 'zboží odchází bez objednávky')}
        ${tile('#/produkty', 'tag', 'Produkty', 'seznam zboží a stavy')}
        ${tile('#/inventura', 'list', 'Inventura', 'přepočítat sklad')}
        ${tile('#/skody', 'alert', 'Škody', 'rozbité nebo prošlé zboží')}
      </div>
      ${openOrders.length ? `<div class="card"><div class="row between"><h2>Objednávky k vyřízení</h2><a href="#/objednavky">Všechny →</a></div>
        <div class="list">${openOrders.slice(0, 5).map(o => `<div class="item clickable" data-oid="${o.id}"><div class="grow"><div class="name">${esc(o.customer || 'bez odběratele')}</div><div class="code">${esc(o.no)} · ${whBadge(o.wh)} · ${o.items.length} položek · ${fmtDate(o.ts)}</div></div><span class="badge status-${o.status}">${ORDER_STATUS[o.status]}</span></div>`).join('')}</div></div>` : ''}
      <div class="stats">
        <div class="stat"><div class="num">${state.products.length}</div><div class="lbl">produktů</div></div>
        <div class="stat ${low.length ? 'warn' : ''}"><div class="num">${low.length}</div><div class="lbl">pod minimem</div></div>
        <div class="stat ${zero.length ? 'danger' : ''}"><div class="num">${zero.length}</div><div class="lbl">vyprodáno</div></div>
        ${totalValue ? `<div class="stat"><div class="num">${fmtMoney(totalValue, wh)}</div><div class="lbl">hodnota zásob bez DPH</div></div>` : ''}
      </div>
      ${low.length ? `<div class="card"><h2><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Pod minimální zásobou</h2><div class="table-wrap"><table>
        <tr><th>Produkt</th><th class="num">Skladem</th><th class="num">Minimum</th></tr>
        ${low.map(p => `<tr class="clickable" data-pid="${p.id}"><td><div>${esc(p.name)}</div><div class="muted mono small">${esc(p.code)}</div></td><td class="num"><span class="badge ${stockOf(p, wh) <= 0 ? 'danger' : 'warn'}">${fmtQty(stockOf(p, wh))} ${esc(p.unit)}</span></td><td class="num">${fmtQty(p.minStock)}</td></tr>`).join('')}
      </table></div></div>` : ''}
      ${(() => {
        const soon = state.products.flatMap(p => (p.batches || []).filter(b => b.wh === wh && b.useBy && daysTo(b.useBy) <= 7).map(b => ({ p, b }))).sort((a, b) => a.b.useBy < b.b.useBy ? -1 : 1);
        return soon.length ? `<div class="card" style="border-color:var(--warn)"><h2><svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg> Končí trvanlivost</h2><div class="table-wrap"><table><tr><th>Produkt</th><th>Spotřebujte do</th><th class="num">Množství</th></tr>
          ${soon.slice(0, 10).map(({ p, b }) => `<tr class="clickable" data-pid="${p.id}"><td>${esc(p.name)}</td><td>${fmtDay(b.useBy)} ${expiryBadge(b.useBy)}</td><td class="num">${fmtQty(b.qty)} ${esc(p.unit)}</td></tr>`).join('')}</table></div></div>` : '';
      })()}
      <details class="card fold">
        <summary><h2>Poslední pohyby</h2></summary>
        <div style="text-align:right;margin-bottom:6px"><a href="#/historie">Celá historie →</a></div>
        ${recent.length ? `<div class="table-wrap"><table>
          <tr><th>Datum</th><th>Doklad</th><th>Typ</th><th class="num">Položek</th></tr>
          ${recent.map(m => `<tr class="clickable" data-mid="${m.id}"><td class="small">${fmtDate(m.ts)}</td><td class="mono small">${esc(m.docNo)}</td><td><span class="badge ${TYPE_BADGE[m.type]}">${TYPE_LABEL[m.type]}</span>${m.type === 'transfer' ? ` <span class="small muted">${esc(m.wh)} → ${esc(m.whTo)}</span>` : ''}</td><td class="num">${m.items.length}</td></tr>`).join('')}
        </table></div>` : `<div class="empty"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-inbox"/></svg></div>Zatím žádné pohyby. Začni tím, že přidáš produkty, nebo rovnou udělej první příjem.</div>`}
      </details>`;
    $('#dashWh').onclick = () => $('#whBtn').click();
    $$('[data-oid]', el).forEach(d => d.onclick = () => location.hash = `#/objednavka?id=${d.dataset.oid}`);
    $$('[data-pid]', el).forEach(tr => tr.onclick = () => location.hash = `#/produkt?id=${tr.dataset.pid}`);
    $$('[data-mid]', el).forEach(tr => tr.onclick = () => showMovement(tr.dataset.mid));
  };

  // ---------- Produkty ----------
  let prodFilter = { q: '', cat: '' };
  routes['/produkty'] = async (el) => {
    setTitle('Produkty');
    const cats = [...new Set(state.products.map(p => p.category).filter(Boolean))].sort();
    const draw = () => {
      const q = prodFilter.q.toLowerCase();
      const list = state.products.filter(p => (!prodFilter.cat || p.category === prodFilter.cat) &&
        (!q || p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q) || (p.packs || []).some(k => k.code.toLowerCase().includes(q)) || (p.location || '').toLowerCase().includes(q)));
      $('#prodList', el).innerHTML = list.length ? `<div class="table-wrap"><table class="prod-table">
        <tr><th>Produkt</th><th>Kategorie</th><th>Umístění</th><th class="num">Skladem</th></tr>
        ${list.map(p => {
          const cell = (w) => { const s = stockOf(p, w.id); const badge = s <= 0 ? 'danger' : (p.minStock != null && s <= p.minStock ? 'warn' : 'ok'); return `<span class="badge ${badge} ${w.id === state.wh ? 'wh-active' : ''}" title="${esc(w.name)}">${w.flag} ${fmtQty(s)} ${esc(p.unit)}</span>`; };
          return `<tr class="clickable" data-pid="${p.id}"><td><div><strong>${esc(p.name)}</strong></div><div class="muted mono small">${esc(p.code)}</div></td>
            <td class="small">${esc(p.category || '—')}</td><td class="small">${esc(p.location || '—')}</td><td class="num stock-cell">${WAREHOUSES.map(cell).join('<br>')}</td></tr>`;
        }).join('')}</table></div>`
        : `<div class="empty"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg></div>${state.products.length ? 'Nic nenalezeno.' : can('products') ? 'Zatím žádné produkty. Přidej první kliknutím na „<svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Nový produkt“ nebo naskenuj kód.' : 'Zatím žádné produkty. Produkty zakládá kancelář.'}</div>`;
      $$('[data-pid]', el).forEach(tr => tr.onclick = () => location.hash = `#/produkt?id=${tr.dataset.pid}`);
    };
    el.innerHTML = `
      <div class="searchbar">
        <input id="prodQ" placeholder="Hledat název, kód, umístění…" value="${esc(prodFilter.q)}">
        <button class="btn secondary" id="prodScan" title="Najít skenem"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg></button>
        ${can('products') ? '<button class="btn" id="prodAdd" title="Nový produkt"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg></button>' : ''}
      </div>
      ${cats.length ? `<div class="chips"><span class="chip ${!prodFilter.cat ? 'active' : ''}" data-cat="">Vše</span>${cats.map(c => `<span class="chip ${prodFilter.cat === c ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}</span>`).join('')}</div>` : ''}
      <div id="prodList"></div>
      <p class="muted small">${state.products.length} produktů celkem · zvýrazněný stav = sklad, ve kterém právě pracuješ (${esc(whName(state.wh))})</p>`;
    draw();
    $('#prodQ').oninput = (e) => { prodFilter.q = e.target.value; draw(); };
    $$('.chip', el).forEach(c => c.onclick = () => { prodFilter.cat = c.dataset.cat; render(); });
    const pa = $('#prodAdd'); if (pa) pa.onclick = async () => { if (await productForm()) render(); };
    $('#prodScan').onclick = () => scanner.open('Najít produkt', async (code) => {
      const p = (lookupCode(code) || {}).p;
      if (p) { scanner.feedback(`${p.name}`, true); await scanner.close(); location.hash = `#/produkt?id=${p.id}`; }
      else { scanner.feedback(`Neznámý kód ${code}`, false); await scanner.close(); const hit = await resolveUnknownCode(code); if (hit) { location.hash = `#/produkt?id=${hit.p.id}`; render(); } }
    });
  };

  routes['/produkt'] = async (el, params) => {
    const p = productById(params.get('id'));
    if (!p) { location.hash = '#/produkty'; return; }
    setTitle(p.name);
    const hist = state.movements.filter(m => m.items.some(i => i.productId === p.id)).slice(0, 30);
    const s = stockOf(p);
    el.innerHTML = `
      <div class="card">
        <div class="row between">
          <div><h2>${esc(p.name)}</h2><div class="muted mono">${esc(p.code)}</div></div>
          <div class="row" style="gap:8px">${WAREHOUSES.map(w => `<div class="stat" style="padding:10px 16px${w.id === state.wh ? ';border-color:var(--primary)' : ''}"><div class="num">${fmtQty(stockOf(p, w.id))} <span class="small muted">${esc(p.unit)}</span></div><div class="lbl">${w.flag} ${esc(w.name)}</div></div>`).join('')}</div>
        </div>
        <div class="grid2" style="margin-top:12px">
          <div><label>Kategorie</label>${esc(p.category || '—')}</div>
          <div><label>Sekce ve skladu</label>${secBadge(sectionOf(p, 'CZ'))}${stockOf(p, 'SK') > 0 ? ' ' + secBadge(sectionOf(p, 'SK')) : ''} ${can('sections') ? '<button class="btn sm secondary" id="pSec">Změnit</button>' : ''} <a class="small" href="#/mapa">mapa</a>${p.location ? `<div class="small muted">${esc(p.location)}</div>` : ''}</div>
          <div><label>Minimální zásoba</label>${p.minStock != null ? fmtQty(p.minStock) + ' ' + esc(p.unit) : '—'}</div>
          <div><label>Dodavatel</label>${esc(p.supplier || '—')}</div>
          ${can('prices') ? `<div><label>Cena bez DPH</label>${[p.price != null ? fmtQty(p.price) + ' Kč' : '', p.priceEur != null ? fmtQty(p.priceEur) + ' €' : ''].filter(Boolean).join(' · ') || '—'}${p.vat != null ? ` · DPH ${fmtQty(p.vat)} %` : ''}</div>` : ''}
          <div><label>Hmotnost 1 ks</label>${p.weight != null ? fmtQty(p.weight) + ' kg' : '—'}</div>
          <div><label>Trvanlivost</label>${p.shelfLifeDays != null ? p.shelfLifeDays + ' dní od výroby' : 'zadává se při příjmu'}</div>
          <div><label>Balení / další kódy</label>${(p.packs || []).length ? (p.packs || []).map(k => `<div><span class="mono">${esc(k.code)}</span> = ${fmtQty(k.qty)} ${esc(p.unit)}</div>`).join('') : '—'}</div>
          <div><label>Poznámka</label>${esc(p.note || '—')}</div>
        </div>
        <div class="row" style="margin-top:14px">
          ${can('products') ? '<button class="btn secondary" id="pEdit"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg> Upravit</button>' : ''}
          <button class="btn secondary" id="pAdjust"><svg class="ic" aria-hidden="true"><use href="#i-settings"/></svg> Opravit stav ${state.wh}</button>
          <a class="btn secondary" href="#/presun?pid=${p.id}"><svg class="ic" aria-hidden="true"><use href="#i-swap"/></svg> Přesun</a>
          <a class="btn secondary" href="#/skody?pid=${p.id}"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Škoda</a>
          <a class="btn secondary" href="#/produkty">← Zpět</a>
        </div>
      </div>
      <div class="card"><h2>Šarže na skladě</h2>
        ${(() => { const bs = sortedBatches(p, null); return bs.length ? `<div class="table-wrap"><table><tr><th>Sklad</th><th>Datum výroby</th><th>Spotřebujte do</th><th>Šarže</th><th class="num">Množství</th></tr>
          ${bs.map(b => `<tr><td>${whBadge(b.wh)}</td><td>${fmtDay(b.prodDate) || '<span class="muted">—</span>'}</td><td>${b.useBy ? fmtDay(b.useBy) + ' ' + expiryBadge(b.useBy) : '<span class="muted">—</span>'}</td><td class="mono small">${b.lotNo ? esc(b.lotNo) : '<span class="muted">—</span>'}</td><td class="num">${fmtQty(b.qty)} ${esc(p.unit)}</td></tr>`).join('')}
        </table></div><p class="muted small">Vydává se nejdřív zboží s nejkratší trvanlivostí.</p>` : '<div class="empty small">Zatím žádné šarže. Data výroby a trvanlivost zadáš při příjmu.</div>'; })()}
      </div>
      <div class="card"><h2>Historie pohybů</h2>
        ${hist.length ? `<div class="table-wrap"><table><tr><th>Datum</th><th>Doklad</th><th>Typ</th><th>Sklad</th><th class="num">Změna</th><th class="num">Stav po</th></tr>
          ${hist.map(m => { const it = m.items.find(i => i.productId === p.id); return `<tr class="clickable" data-mid="${m.id}"><td class="small">${fmtDate(m.ts)}</td><td class="mono small">${esc(m.docNo)}</td><td><span class="badge ${TYPE_BADGE[m.type]}">${TYPE_LABEL[m.type]}</span></td><td>${whBadge(m.wh)}${m.whTo ? ' → ' + whBadge(m.whTo) : ''}</td><td class="num ${it.diff >= 0 ? 'diff-pos' : 'diff-neg'}">${it.diff >= 0 ? '+' : ''}${fmtQty(it.diff)}</td><td class="num">${fmtQty(it.after)}</td></tr>`; }).join('')}
        </table></div>` : '<div class="empty">Žádné pohyby.</div>'}
      </div>`;
    const pe = $('#pEdit'); if (pe) pe.onclick = async () => { await productForm(p); render(); };
    const ps = $('#pSec'); if (ps) ps.onclick = async () => { if (await sectionAssignDialog(p)) render(); };
    $('#pAdjust').onclick = async () => {
      const q = await qtyDialog(p, { title: `Opravit stav – ${whName(state.wh)}`, defaultQty: s, extraHtml: `<p class="muted small">Zadej skutečný stav ve skladu ${esc(whName(state.wh))}. Rozdíl se zapíše jako korekce do historie.</p>` });
      if (q === null) return;
      await commitMovement('adjust', [{ productId: p.id, qty: q }], { note: 'Ruční oprava stavu', wh: state.wh });
      toast('Stav opraven'); render();
    };
    $$('[data-mid]', el).forEach(tr => tr.onclick = () => showMovement(tr.dataset.mid));
  };

  // ---------- Příjem / Výdej / Přesun (společná logika dokladu) ----------
  function docView(type) {
    const labels = {
      receipt: { title: 'Příjem', verb: 'Přijmout', scan: 'Skenuj přijímané zboží', partner: 'Dodavatel', whText: 'Příjem do skladu', icon: '<svg class="ic" aria-hidden="true"><use href="#i-in"/></svg>', empty: 'Naskenuj kód zboží, které přijelo. Po načtení zadáš počet kusů.' },
      issue: { title: 'Výdej', verb: 'Vydat', scan: 'Skenuj vydávané zboží', partner: 'Odběratel / účel', whText: 'Výdej ze skladu', icon: '<svg class="ic" aria-hidden="true"><use href="#i-out"/></svg>', empty: 'Naskenuj kód zboží, které vydáváš ze skladu.' },
      transfer: { title: 'Přesun CZ ↔ SK', verb: 'Přesunout', scan: 'Skenuj přesouvané zboží', partner: null, whText: '', icon: '<svg class="ic" aria-hidden="true"><use href="#i-swap"/></svg>', empty: 'Naskenuj kód zboží, které přesouváš do druhého skladu. Šarže si nechají datum výroby i trvanlivost.' }
    }[type];

    return async (el, params) => {
      setTitle(labels.title);
      // Rozpracovaný doklad je zvlášť pro každý sklad; přesun má jeden s vlastním směrem.
      const key = type === 'transfer' ? 'draft:transfer' : `draft:${type}:${state.wh}`;
      let draft = (await drafts.get(key)) || { items: [], partner: '', note: '', from: state.wh };
      draft.damages = draft.damages || []; // příjem: poškozené zboží z dodávky → po uložení doklad škody S-…
      if (!WAREHOUSES.some(w => w.id === draft.from)) draft.from = state.wh;
      const whFrom = () => (type === 'transfer' ? draft.from : state.wh);
      const whTo = () => otherWh(whFrom());
      const save = () => drafts.set(key, draft);

      /** Přidá řádek do dokladu; stejný produkt se stejnou trvanlivostí a šarží se přičte. */
      const addRow = async (p, q, pd, ub, ln, sscc = null) => {
        let row = draft.items.find(i => i.productId === p.id && (i.prodDate || null) === pd && (i.useBy || null) === ub && (i.lotNo || null) === ln);
        if (row) row.qty = round3(Number(row.qty) + q); else { row = { productId: p.id, qty: q, prodDate: pd, useBy: ub, lotNo: ln }; draft.items.unshift(row); }
        if (sscc) row.ssccs = [...(row.ssccs || []), sscc];
        await save(); draw();
        return row;
      };
      /** Paletová etiketa jen s číslem palety SSCC (např. Entremont): zboží v kódu není → produkt vybrat, množství a šarži opsat.
       *  SSCC se uloží k řádku příjmu, takže druhý štítek téže palety se nezapočítá dvakrát. */
      const addSscc = async (sscc) => {
        const say = (msg, ok) => { if (!$('#scanModal').classList.contains('hidden')) scanner.feedback(msg, ok); else { beep(ok); toast(msg, 4500); } };
        const dup = draft.items.find(i => (i.ssccs || []).includes(sscc));
        if (dup) { const dp = productById(dup.productId); say(`Tahle paleta už v příjmu je${dp ? ' (' + dp.name + ')' : ''} – druhý štítek téže palety se nepočítá.`, false); return; }
        if (!$('#scanModal').classList.contains('hidden')) { say(`Paleta SSCC ${sscc} – vyber zboží`, true); await scanner.pause(); }
        const prev = ssccReceipts(sscc)[0];
        const prevIt = prev && prev.items.find(i => (i.ssccs || []).includes(sscc));
        // Nabídka: zboží, které už přišlo na paletách od stejného dodavatele (stejný začátek SSCC).
        const pref = sscc.slice(1, 8); const recent = [];
        for (const m of state.movements) {
          if (m.type !== 'receipt') continue;
          for (const i of m.items) if ((i.ssccs || []).some(x => x.slice(1, 8) === pref) && !recent.includes(i.productId) && productById(i.productId)) recent.push(i.productId);
          if (recent.length >= 4) break;
        }
        const choice = await dialog(`
          <div class="modal-head"><strong><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> Paletová etiketa</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
          <p style="margin-top:0">Načteno <span class="mono">(00) ${esc(sscc)}</span> – to je <strong>číslo palety (SSCC)</strong>, ne kód zboží. Vyber produkt podle textu na etiketě a v dalším kroku opiš množství (Qte) a šarži (Lot).</p>
          ${prevIt ? `<div class="pack-note" style="border-color:#e0a800"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Tahle paleta už byla přijata: ${esc(prev.docNo)} · ${fmtDate(prev.ts)} · ${esc(prevIt.name)} ${fmtQty(prevIt.qty)} ${esc(prevIt.unit || '')}. Přijmi ji znovu jen pokud jde opravdu o nové zboží.</div>` : ''}
          <div class="list">
            ${recent.map(id => { const p = productById(id); return `<button type="button" class="btn secondary big" data-rp="${esc(id)}"><svg class="ic" aria-hidden="true"><use href="#i-refresh"/></svg> ${esc(p.name)}</button>`; }).join('')}
            <button type="button" class="btn big" id="ssPick"><svg class="ic" aria-hidden="true"><use href="#i-list"/></svg> Vybrat produkt</button>
            <button type="button" class="btn secondary" data-close>Zrušit</button>
          </div>`, { onOpen(card, close) { $('#ssPick', card).onclick = () => close('pick'); $$('[data-rp]', card).forEach(b => b.onclick = () => close('id:' + b.dataset.rp)); } });
        let p = null;
        if (choice === 'pick') p = await pickProduct();
        else if (typeof choice === 'string' && choice.startsWith('id:')) p = productById(choice.slice(3));
        if (p) {
          const pack = (p.packs || []).find(k => Number(k.qty) > 1) || null;
          const last = draft.items.find(i => i.productId === p.id);
          const r = await qtyDialog(p, { title: `Příjem palety: ${p.name}`, defaultQty: '', pack, packsDefault: '', dates: true,
            prodDate: last ? last.prodDate || '' : '', useBy: last ? last.useBy || '' : '', lotNo: last ? last.lotNo || '' : '',
            extraHtml: `<p class="pack-note"><svg class="ic" aria-hidden="true"><use href="#i-tag"/></svg> Paleta <span class="mono">${esc(sscc)}</span> – opiš z etikety počet (např. „Qte 22U“)${pack ? ' – stačí počet kartonů' : ''}, šarži (Lot) a trvanlivost.</p>` });
          if (r && r.qty > 0) {
            const row = await addRow(p, r.qty, r.prodDate || null, r.useBy || null, r.lotNo || null, sscc);
            say(`✓ ${p.name}: +${fmtQty(r.qty)} ${p.unit} (paleta) · celkem ${fmtQty(row.qty)} ${p.unit}`, true);
          }
        }
        if (scanner.running) await scanner.resume();
      };
      const addCode = async (code) => {
        const scanning = !$('#scanModal').classList.contains('hidden');
        const g0 = gs1Of(code);
        if (g0 && !g0.gtin && g0.sscc) { if (type === 'receipt') return addSscc(g0.sscc); return scanner.handle(code); }
        let hit = lookupCode(code);
        if (!hit) {
          if (scanning) { scanner.feedback(`Neznámý kód ${code}`, false); await scanner.close(); }
          hit = await resolveUnknownCode(code);
          if (!hit) return;
        }
        const { p, pack } = hit; const g = hit.gs1 || null;
        // Příjem z etikety kartonu / palety: množství, trvanlivost i šarže jsou v kódu → přidá se bez ptaní.
        const autoQty = type === 'receipt' && g ? gs1Qty(hit) : null;
        if (autoQty > 0) {
          const pd = g.prodDate || null, ub = g.useBy || (g.prodDate && p.shelfLifeDays ? addDays(g.prodDate, Number(p.shelfLifeDays)) : null), ln = g.lot || null;
          const row = await addRow(p, autoQty, pd, ub, ln);
          const msg = `✓ ${p.name}: +${fmtQty(autoQty)} ${p.unit}${gs1Info(g) ? ' · ' + gs1Info(g) : ''} · celkem ${fmtQty(row.qty)} ${p.unit}`;
          if (!$('#scanModal').classList.contains('hidden')) scanner.feedback(msg, true); else { beep(true); toast(msg, 3000); }
          return;
        }
        if (scanning) { scanner.feedback(`✓ ${p.name}${pack ? ' · ' + packLabel(p, pack) : ''}`, true); await scanner.pause(); }
        const existing = draft.items.filter(i => i.productId === p.id); const last = existing[0];
        const have = round3(existing.reduce((s, i) => s + Number(i.qty), 0));
        const gq = g ? gs1Qty(hit) : null;
        const r = await qtyDialog(p, { title: `${labels.verb}: ${p.name}`, defaultQty: gq || (pack ? pack.qty : (state.settings.defaultQty || 1)), wh: whFrom(), pack, packsDefault: g && g.contentGtin && g.count ? g.count : 1,
          extraHtml: (g ? `<p class="pack-note"><svg class="ic" aria-hidden="true"><use href="#i-tag"/></svg> Etiketa: ${esc(gs1Info(g) || g.hri)}</p>` : '') + (have ? `<p class="muted small">V dokladu už je ${fmtQty(have)} ${esc(p.unit)} – zadané množství se přičte.</p>` : ''),
          dates: type === 'receipt', prodDate: g && g.prodDate ? g.prodDate : (last ? last.prodDate || '' : ''), useBy: g && g.useBy ? g.useBy : (last ? last.useBy || '' : ''), lotNo: g && g.lot ? g.lot : '' });
        const q = r === null ? null : (typeof r === 'object' ? r.qty : r);
        if (q !== null && q > 0) {
          const pd = typeof r === 'object' ? r.prodDate || null : null, ub = typeof r === 'object' ? r.useBy || null : null, ln = typeof r === 'object' ? r.lotNo || null : null;
          // Stejný produkt se stejnými daty = jeden řádek (přičte se); jiné datum výroby / trvanlivosti = další řádek (jiná šarže).
          const row = await addRow(p, q, pd, ub, ln);
          const nPacks = pack && q / pack.qty !== 1 && Number.isInteger(q / pack.qty) ? ` (${q / pack.qty} × ${fmtQty(pack.qty)})` : '';
          toast(`${p.name}: +${fmtQty(q)} ${p.unit}${nPacks} · celkem ${fmtQty(row.qty)} ${p.unit}`);
        }
        if (scanner.running) await scanner.resume();
      };

      const drawDir = () => {
        const f = $('#docFrom', el), t = $('#docTo', el);
        if (f) f.innerHTML = `${whInfo(whFrom()).flag} ${esc(whName(whFrom()))}`;
        if (t) t.innerHTML = `${whInfo(whTo()).flag} ${esc(whName(whTo()))}`;
      };
      const draw = () => {
        const total = draft.items.reduce((s, i) => s + Number(i.qty), 0);
        $('#docItems', el).innerHTML = draft.items.length ? draft.items.map((it, idx) => {
          const p = productById(it.productId); if (!p) return '';
          const have = stockOf(p, whFrom()); const warn = type !== 'receipt' && have < it.qty;
          return `<div class="item">
            <div class="grow"><div class="name">${esc(p.name)}</div><div class="small" style="margin:2px 0">${secBadge(sectionOf(p, type === 'transfer' ? whTo() : whFrom()))}</div><div class="code mono">${esc(p.code)} · skladem ${fmtQty(have)} ${esc(p.unit)} (${esc(whFrom())})${warn ? ' <span class="badge danger">nedostatek</span>' : ''}${it.useBy ? ' · spotřeba do ' + fmtDay(it.useBy) : ''}${it.prodDate ? ' · výroba ' + fmtDay(it.prodDate) : ''}${it.lotNo ? ' · šarže ' + esc(it.lotNo) : ''}${it.ssccs && it.ssccs.length ? ` · <svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> ${it.ssccs.length === 1 ? 'paleta' : it.ssccs.length + ' palety'}` : ''}</div></div>
            <div class="qty-ctl"><button data-dec="${idx}">−</button><input type="number" step="any" min="0" data-qty="${idx}" value="${it.qty}"><button data-inc="${idx}">+</button></div>
            <button class="iconbtn" data-del="${idx}" title="Odebrat"><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button>
          </div>`;
        }).join('') : `<div class="empty"><div class="big">${labels.icon}</div>${labels.empty}</div>`;
        $('#docSummary', el).textContent = draft.items.length ? `${draft.items.length} položek · ${fmtQty(total)} jednotek` : '';
        $('#docCommit', el).disabled = !draft.items.length;
        $$('[data-qty]', el).forEach(i => i.onchange = async () => { const v = Number(i.value); if (v > 0) { draft.items[i.dataset.qty].qty = v; } await save(); draw(); });
        $$('[data-inc]', el).forEach(b => b.onclick = async () => { draft.items[b.dataset.inc].qty = Number(draft.items[b.dataset.inc].qty) + 1; await save(); draw(); });
        $$('[data-dec]', el).forEach(b => b.onclick = async () => { const it = draft.items[b.dataset.dec]; it.qty = Math.max(0, Number(it.qty) - 1); if (it.qty === 0) draft.items.splice(b.dataset.dec, 1); await save(); draw(); });
        $$('[data-del]', el).forEach(b => b.onclick = async () => { draft.items.splice(b.dataset.del, 1); await save(); draw(); });
        const dd = $('#docDamages', el);
        if (dd) {
          dd.innerHTML = draft.damages.length ? `<div class="card dmg-box"><h2><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Poškozené z dodávky</h2><p class="muted small" style="margin-top:0">Po uložení příjmu se tohle odepíše ze skladu jako škoda (samostatný doklad S-…).</p>
            <div class="list">${draft.damages.map((d, idx) => { const p = productById(d.productId); return p ? `<div class="item"><div class="grow"><div class="name">${esc(p.name)} <span class="dmg-qty">−${fmtQty(d.qty)} ${esc(p.unit)}</span></div><div class="small">${reasonBadge(d.reason)}${d.lot && d.lot.useBy ? ' · šarže do ' + fmtDay(d.lot.useBy) : ''}${d.photo ? ' · <svg class="ic" aria-hidden="true"><use href="#i-camera"/></svg>' : ''}${d.note ? ' · ' + esc(d.note) : ''}</div></div><button class="iconbtn" data-ddel="${idx}" title="Odebrat"><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button></div>` : ''; }).join('')}</div></div>` : '';
          $$('[data-ddel]', dd).forEach(b => b.onclick = async () => { draft.damages.splice(b.dataset.ddel, 1); await save(); draw(); });
        }
      };

      el.innerHTML = `
        ${type === 'receipt' ? inboundWaitingHtml() : ''}
        <div class="card">
          ${type === 'transfer'
            ? `<div class="row between" style="margin-bottom:10px"><div class="transfer-dir"><span class="muted small">Z</span> <strong id="docFrom"></strong> <span class="muted">→</span> <span class="muted small">do</span> <strong id="docTo"></strong></div><button class="btn sm secondary" id="docSwap"><svg class="ic" aria-hidden="true"><use href="#i-swap"/></svg> Otočit směr</button></div>`
            : `<div class="muted small" style="margin-bottom:10px">${labels.whText}: <strong>${whInfo(state.wh).flag} ${esc(whName(state.wh))}</strong> · <a href="#" id="docWh">přepnout sklad</a></div>`}
          <div class="row">
            <button class="btn big grow" id="docScan"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> ${labels.scan}</button>
            <button class="btn secondary" id="docPick" title="Vybrat ze seznamu" style="min-height:52px"><svg class="ic" aria-hidden="true"><use href="#i-list"/></svg></button>
          </div>
          ${type === 'receipt' ? '<button class="btn secondary dmg-btn" id="docDamage"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Zapsat poškozené / zkažené z této dodávky</button>' : ''}
          <div class="grid2" style="margin-top:12px">
            ${labels.partner ? `<div class="field"><label>${labels.partner}</label><input id="docPartner" value="${esc(draft.partner || '')}" placeholder="volitelné"></div>` : ''}
            <div class="field"><label>${type === 'transfer' ? 'Poznámka / důvod přesunu' : 'Poznámka / číslo dodacího listu'}</label><input id="docNote" value="${esc(draft.note || '')}" placeholder="volitelné"></div>
          </div>
        </div>
        <div class="list" id="docItems"></div>
        <div id="docDamages"></div>
        <div class="sticky-actions">
          <div class="row between" style="margin-bottom:6px"><span class="muted small" id="docSummary"></span><button class="btn sm secondary" id="docClear">Zahodit</button></div>
          <button class="btn big ok" id="docCommit"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> ${labels.verb} a uložit doklad</button>
        </div>`;
      drawDir(); draw();
      $$('[data-count]', el).forEach(d => d.onclick = () => location.hash = `#/pocitat?id=${d.dataset.count}`);

      const partner = $('#docPartner'); if (partner) partner.oninput = async (e) => { draft.partner = e.target.value; await save(); };
      $('#docNote').oninput = async (e) => { draft.note = e.target.value; await save(); };
      const whLink = $('#docWh'); if (whLink) whLink.onclick = (e) => { e.preventDefault(); $('#whBtn').click(); };
      const swap = $('#docSwap'); if (swap) swap.onclick = async () => { draft.from = whTo(); await save(); drawDir(); draw(); toast(`Přesun ${whFrom()} → ${whTo()}`); };
      addCode.sscc = type === 'receipt'; // příjem umí i paletovou etiketu jen s SSCC
      $('#docScan').onclick = () => scanner.open(labels.scan, addCode);
      pageScan = addCode;
      $('#docPick').onclick = async () => { const p = await pickProduct(); if (p) { await addCode(p.code); } };
      /** Příjem: poškozené zboží z dodávky. Řádek příjmu (produkt + šarže) jde vybrat ťuknutím, jinak sken / seznam. */
      const addDamage = async (p, { pack = null, g = null, row = null } = {}) => {
        const rows = draft.items.filter(i => i.productId === p.id);
        const r0 = row || (g && g.useBy ? rows.find(i => i.useBy === g.useBy) : null) || rows[0] || null;
        const res = await damageDialog(p, { pack, g, wh: whFrom(), atReceipt: true, lot: r0 ? { useBy: r0.useBy || null } : null, lotNo: r0 ? r0.lotNo || null : null,
          title: `Poškozené: ${p.name}`, extraHtml: r0 ? `<p class="pack-note">Z dodávky: ${fmtQty(r0.qty)} ${esc(p.unit)}${r0.useBy ? ' · do ' + fmtDay(r0.useBy) : ''}${r0.lotNo ? ' · šarže ' + esc(r0.lotNo) : ''}</p>` : '<p class="pack-note" style="border-color:#e0a800">Tohle zboží zatím v příjmu není. Přijmi nejdřív celé množství (i s poškozenými kusy), poškozené se pak odepíšou zvlášť.</p>' });
        if (!res) return false;
        draft.damages.push({ productId: p.id, ...res }); await save(); draw();
        toast(`${p.name}: −${fmtQty(res.qty)} ${p.unit} do škod (zapíše se při uložení příjmu)`, 3500);
        return true;
      };
      const damageCode = async (code) => {
        const scanning = !$('#scanModal').classList.contains('hidden');
        const hit = lookupCode(code);
        if (!hit) { scanner.feedback(`Neznámý kód ${code} – nejdřív ho přijmi`, false); return; }
        if (scanning) { scanner.feedback(`✓ ${hit.p.name}`, true); await scanner.close(); }
        await addDamage(hit.p, { pack: hit.pack, g: hit.gs1 || null });
      };
      const dmgBtn = $('#docDamage');
      if (dmgBtn) dmgBtn.onclick = async () => {
        const choice = await dialog(`
          <div class="modal-head"><strong><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Poškozené z dodávky</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
          <p class="muted small" style="margin-top:0">Co je poškozené? Ťukni na zboží z příjmu, nebo naskenuj rozbitý karton / kus.</p>
          <div class="list">
            ${draft.items.map((i, idx) => { const p = productById(i.productId); return p ? `<button type="button" class="btn secondary big" data-dr="${idx}" style="text-align:left">${esc(p.name)} <span class="muted small">· ${fmtQty(i.qty)} ${esc(p.unit)}${i.useBy ? ' · do ' + fmtDay(i.useBy) : ''}</span></button>` : ''; }).join('')}
            <button type="button" class="btn big danger" id="drScan"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> Naskenovat poškozené</button>
            <button type="button" class="btn secondary" id="drPick"><svg class="ic" aria-hidden="true"><use href="#i-list"/></svg> Vybrat ze seznamu</button>
          </div>`, { onOpen(card, close) { $('#drScan', card).onclick = () => close('scan'); $('#drPick', card).onclick = () => close('pick'); $$('[data-dr]', card).forEach(b => b.onclick = () => close('row:' + b.dataset.dr)); } });
        if (!choice) return;
        if (choice === 'scan') return scanner.open('Skenuj poškozené zboží', damageCode);
        if (choice === 'pick') { const p = await pickProduct(); if (p) await addDamage(p); return; }
        const row = draft.items[Number(String(choice).slice(4))]; const p = row && productById(row.productId);
        if (p) await addDamage(p, { row });
      };
      $('#docClear').onclick = async () => { if (draft.items.length && !await confirmDlg('Zahodit doklad', 'Rozpracovaný doklad bude smazán.', 'Zahodit', true)) return; draft = { items: [], damages: [], partner: '', note: '', from: draft.from }; await drafts.clear(key); draw(); };
      $('#docCommit').onclick = async () => {
        if (!draft.items.length) return;
        if (type !== 'receipt') {
          const short = draft.items.filter(i => stockOf(productById(i.productId), whFrom()) < i.qty);
          if (short.length && !await confirmDlg('Nedostatek zásob', `${short.length} položek by ve skladu ${whName(whFrom())} šlo do mínusu. Přesto ${type === 'transfer' ? 'přesunout' : 'vydat'}?`, labels.verb)) return;
        }
        const m = await commitMovement(type, draft.items, { partner: (draft.partner || '').trim(), note: (draft.note || '').trim(), wh: whFrom(), whTo: type === 'transfer' ? whTo() : null });
        let dm = null;
        if (type === 'receipt' && draft.damages.length) {
          // Nejdřív se přijme celá dodávka, pak se poškozené odepíše jako škoda s odkazem na příjemku (podklad k reklamaci u dodavatele).
          try { dm = await commitDamage(draft.damages, { wh: whFrom(), partner: (draft.partner || '').trim(), note: `Poškozeno při příjmu ${m.docNo}`, receiptId: m.id, receiptDocNo: m.docNo }); }
          catch (err) { toast('Příjem uložen, ale škodu se nepodařilo zapsat: ' + err.message, 6000); }
        }
        await drafts.clear(key);
        toast(`${labels.title} ${m.docNo} uložen${dm ? ` · škoda ${dm.docNo}` : ''}`, dm ? 4000 : 2200);
        showMovement(m.id); location.hash = '#/historie';
      };

      // Z karty produktu: „⇄ Přesun“ rovnou přidá produkt do dokladu.
      const pid = params && params.get('pid'); const pre = pid && productById(pid);
      if (pre) { history.replaceState(null, '', `#${location.hash.replace(/^#/, '').split('?')[0]}`); await addCode(pre.code); }
    };
  }
  routes['/prijem'] = docView('receipt');
  routes['/vydej'] = docView('issue');
  routes['/presun'] = docView('transfer');

  // ---------- Škody: mobil zapisuje, kancelář na PC vidí přehled ----------
  let dmgFilter = { period: 'month', wh: 'all', reason: 'all' };
  /** Řádky škod (jeden řádek = jeden produkt v dokladu S-…), nejnovější nahoře. */
  const damageRows = () => state.movements.filter(m => m.type === 'damage').flatMap(m => m.items.map(i => ({ m, i })));
  const periodRange = (k) => {
    const d = new Date(); const y = d.getFullYear(), mo = d.getMonth();
    if (k === 'month') return [new Date(y, mo, 1).getTime(), Infinity];
    if (k === 'prev') return [new Date(y, mo - 1, 1).getTime(), new Date(y, mo, 1).getTime()];
    if (k === 'year') return [new Date(y, 0, 1).getTime(), Infinity];
    return [0, Infinity];
  };
  const PERIODS = [['month', 'Tento měsíc'], ['prev', 'Minulý měsíc'], ['year', 'Letos'], ['all', 'Vše']];
  /** Hodnota škody bez DPH podle ceny z karty produktu (v měně skladu); null když produkt nemá cenu. */
  const damageValue = (m, i) => { if (!can('prices')) return null; const pr = priceOf(productById(i.productId), m.wh); return pr == null ? null : round2(pr * Math.abs(i.diff)); };

  routes['/skody'] = async (el, params) => {
    setTitle('Škody');
    const wh = state.wh;
    const [from, to] = periodRange(dmgFilter.period);
    const rows = damageRows().filter(({ m, i }) => m.ts >= from && m.ts < to && (dmgFilter.wh === 'all' || m.wh === dmgFilter.wh) && (dmgFilter.reason === 'all' || i.reason === dmgFilter.reason));
    const byWh = WAREHOUSES.map(w => { const rs = rows.filter(r => r.m.wh === w.id); const vals = rs.map(r => damageValue(r.m, r.i)); return { w, n: rs.length, value: vals.reduce((s, v) => s + (v || 0), 0), noPrice: vals.filter(v => v == null).length }; }).filter(x => x.n);
    const byReason = DAMAGE_REASONS.map(r => ({ r, n: rows.filter(x => x.i.reason === r.id).length })).filter(x => x.n);

    el.innerHTML = `
      <div class="card dmg-entry">
        <div class="muted small" style="margin-bottom:10px">Zápis škody do skladu: <strong>${whInfo(wh).flag} ${esc(whName(wh))}</strong> · <a href="#" id="dmgWh">přepnout sklad</a></div>
        <div class="row">
          <button class="btn big danger grow" id="dmgScan"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> Naskenovat poškozené zboží</button>
          <button class="btn secondary" id="dmgPick" title="Vybrat ze seznamu" style="min-height:52px"><svg class="ic" aria-hidden="true"><use href="#i-list"/></svg></button>
        </div>
        <p class="muted small" style="margin-bottom:0">Naskenuj rozbitý karton nebo kus, vyber co se stalo (rozbité, shnilé, prošlé…) a kolik. Zboží se hned odepíše ze skladu jako škoda (doklad S-${esc(wh)}-…). Poškozené zboží z právě přijaté palety zapíšeš rovnou v Příjmu.</p>
      </div>
      <div class="row between" style="margin:4px 0 8px"><h2 style="margin:0">Přehled škod</h2><button class="btn sm secondary" id="dmgCsv" ${rows.length ? '' : 'disabled'}><svg class="ic" aria-hidden="true"><use href="#i-in"/></svg> CSV</button></div>
      <div class="chips">${PERIODS.map(([k, l]) => `<span class="chip ${dmgFilter.period === k ? 'active' : ''}" data-per="${k}">${l}</span>`).join('')}
        <span class="grow"></span>${[['all', 'Oba sklady'], ...WAREHOUSES.map(w => [w.id, `${w.flag} ${w.id}`])].map(([k, l]) => `<span class="chip ${dmgFilter.wh === k ? 'active' : ''}" data-dwh="${k}">${l}</span>`).join('')}</div>
      <div class="chips">${[['all', 'Všechny důvody'], ...DAMAGE_REASONS.map(r => [r.id, r.label])].map(([k, l]) => `<span class="chip ${dmgFilter.reason === k ? 'active' : ''}" data-rsn="${k}">${esc(l)}</span>`).join('')}</div>
      <div class="stats">
        <div class="stat ${rows.length ? 'danger' : ''}"><div class="num">${rows.length}</div><div class="lbl">záznamů škod</div></div>
        ${(can('prices') ? byWh : []).map(x => `<div class="stat"><div class="num">${fmtMoney(x.value, x.w.id)}</div><div class="lbl">${x.w.flag} hodnota škod bez DPH${x.noPrice ? ` · ${x.noPrice}× bez ceny` : ''}</div></div>`).join('')}
        ${byReason.map(x => `<div class="stat"><div class="num">${x.n}</div><div class="lbl">${x.r.icon} ${esc(x.r.label)}</div></div>`).join('')}
      </div>
      ${rows.length ? `<div class="list">${rows.map(({ m, i }) => { const v = damageValue(m, i); return `
        <div class="item clickable dmg-row" data-mid="${m.id}">
          <div class="grow">
            <div class="name">${esc(i.name)} <span class="dmg-qty">−${fmtQty(Math.abs(i.diff))} ${esc(i.unit || '')}</span>${i.packs && i.packQty ? ` <span class="muted small">(${fmtQty(i.packs)} krt)</span>` : ''}</div>
            <div class="small">${reasonBadge(i.reason)} ${whBadge(m.wh)} ${m.receiptDocNo ? `<span class="badge neutral">při příjmu ${esc(m.receiptDocNo)}</span>` : ''} ${i.photoId ? '<span title="má fotku"><svg class="ic" aria-hidden="true"><use href="#i-camera"/></svg></span>' : ''}</div>
            <div class="code small muted">${fmtDate(m.ts)} · <span class="mono">${esc(m.docNo)}</span>${(i.batches || []).some(b => b.useBy) ? ' · šarže do ' + [...new Set(i.batches.filter(b => b.useBy).map(b => fmtDay(b.useBy)))].join(', ') : ''}${i.lotNo ? ' · LOT ' + esc(i.lotNo) : ''}${m.by ? ' · ' + esc(m.by) : ''}</div>
            ${i.note ? `<div class="small"><svg class="ic" aria-hidden="true"><use href="#i-note"/></svg> ${esc(i.note)}</div>` : ''}
          </div>
          ${v != null ? `<div class="num small muted" style="white-space:nowrap">${fmtMoney(v, m.wh)}</div>` : ''}
        </div>`; }).join('')}</div>`
      : `<div class="empty"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg></div>V tomto období žádné škody.</div>`}`;

    /** Naskenovaný / vybraný produkt → okno škody → hned odepsat. */
    const addCode = async (code) => {
      const scanning = !$('#scanModal').classList.contains('hidden');
      let hit = lookupCode(code);
      if (!hit) {
        if (scanning) { scanner.feedback(`Neznámý kód ${code}`, false); await scanner.close(); }
        hit = await resolveUnknownCode(code);
        if (!hit) return;
      }
      const { p, pack } = hit; const g = hit.gs1 || null;
      if (scanning) { scanner.feedback(`✓ ${p.name}${pack ? ' · ' + packLabel(p, pack) : ''}`, true); await scanner.pause(); }
      const r = await damageDialog(p, { pack, g, wh });
      if (r) {
        if (r.qty > stockOf(p, wh) && !await confirmDlg('Víc než je skladem', `Ve skladu ${whName(wh)} je jen ${fmtQty(stockOf(p, wh))} ${p.unit}. Přesto zapsat škodu ${fmtQty(r.qty)} ${p.unit}? Stav půjde do mínusu.`, 'Zapsat')) { if (scanner.running) await scanner.resume(); return; }
        const m = await commitDamage([{ productId: p.id, ...r }], { wh, note: r.note });
        const msg = `${m.docNo}: ${p.name} −${fmtQty(r.qty)} ${p.unit} odepsáno jako škoda`;
        if (scanning && scanner.running) { scanner.feedback(msg, true); await scanner.resume(); } else toast(msg, 3500);
        render();
        return;
      }
      if (scanner.running) await scanner.resume();
    };
    pageScan = addCode;
    $('#dmgScan').onclick = () => scanner.open('Skenuj poškozené zboží', addCode);
    $('#dmgPick').onclick = async () => { const p = await pickProduct(); if (p) await addCode(p.code); };
    $('#dmgWh').onclick = (e) => { e.preventDefault(); $('#whBtn').click(); };
    $$('[data-per]', el).forEach(c => c.onclick = () => { dmgFilter.period = c.dataset.per; render(); });
    $$('[data-dwh]', el).forEach(c => c.onclick = () => { dmgFilter.wh = c.dataset.dwh; render(); });
    $$('[data-rsn]', el).forEach(c => c.onclick = () => { dmgFilter.reason = c.dataset.rsn; render(); });
    $$('[data-mid]', el).forEach(d => d.onclick = () => showMovement(d.dataset.mid));
    $('#dmgCsv').onclick = () => downloadText(`skody-${new Date().toISOString().slice(0, 10)}.csv`, toCsv([['Doklad', 'Datum', 'Sklad', 'Kód', 'Produkt', 'Množství', 'Jednotka', 'Kartonů', 'Důvod', 'Trvanlivost šarže', 'LOT', 'Poznámka', 'Při příjmu', 'Dodavatel', ...(can('prices') ? ['Hodnota bez DPH', 'Měna'] : []), 'Zapsal'],
      ...rows.map(({ m, i }) => [m.docNo, fmtDate(m.ts), m.wh, i.code, i.name, Math.abs(i.diff), i.unit || '', i.packs || '', reasonInfo(i.reason).label, [...new Set((i.batches || []).filter(b => b.useBy).map(b => fmtDay(b.useBy)))].join(', '), i.lotNo || '', i.note || '', m.receiptDocNo || '', m.partner || '', ...(can('prices') ? [damageValue(m, i) ?? '', curOf(m.wh)] : []), m.by || ''])]), 'text/csv');

    // Z karty produktu: „⚠️ Škoda“ rovnou otevře okno.
    const pid = params && params.get('pid'); const pre = pid && productById(pid);
    if (pre) { history.replaceState(null, '', '#/skody'); await addCode(pre.code); }
  };

  async function pickProduct() {
    return new Promise((resolve) => {
      dialog(`
        <div class="modal-head"><strong>Vybrat produkt</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <input id="pickQ" placeholder="Hledat…" autofocus>
        <div class="list" id="pickList" style="margin-top:10px;max-height:55vh;overflow:auto"></div>`, {
        onOpen(card, close) {
          const draw = () => {
            const q = $('#pickQ', card).value.toLowerCase();
            const list = state.products.filter(p => !q || p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q) || (p.packs || []).some(k => k.code.toLowerCase().includes(q))).slice(0, 50);
            $('#pickList', card).innerHTML = list.map(p => `<div class="item clickable" data-id="${p.id}"><div class="grow"><div class="name">${esc(p.name)}</div><div class="code mono">${esc(p.code)} · ${WAREHOUSES.map(w => `${w.id} ${fmtQty(stockOf(p, w.id))}`).join(' · ')} ${esc(p.unit)}</div></div></div>`).join('') || '<div class="empty">Nic.</div>';
            $$('[data-id]', card).forEach(d => d.onclick = () => { close(null); resolve(productById(d.dataset.id)); });
          };
          $('#pickQ', card).oninput = draw; draw();
        }
      }).then(r => { if (r === null) resolve(null); });
    });
  }

  // ---------- Inventura ----------
  routes['/inventura'] = async (el) => {
    setTitle(`Inventura ${state.wh}`);
    const key = `draft:inventory:${state.wh}`;
    let draft = (await drafts.get(key)) || { counts: {}, note: '' }; // counts[productId] = spočítané množství
    const save = () => drafts.set(key, draft);
    let onlyCounted = false;

    const draw = () => {
      const counted = Object.keys(draft.counts).length;
      const list = state.products.filter(p => !onlyCounted || draft.counts[p.id] !== undefined);
      let diffCount = 0;
      $('#invList', el).innerHTML = list.length ? `<div class="table-wrap"><table>
        <tr><th>Produkt</th><th class="num">Evidence</th><th class="num">Spočteno</th><th class="num">Rozdíl</th></tr>
        ${list.map(p => {
          const c = draft.counts[p.id]; const s = stockOf(p);
          const d = c === undefined ? null : c - s; if (d) diffCount++;
          return `<tr><td><div>${esc(p.name)}</div><div class="muted mono small">${esc(p.code)}</div></td><td class="num">${fmtQty(s)}</td>
            <td class="num"><input type="number" step="any" min="0" data-cnt="${p.id}" value="${c === undefined ? '' : c}" style="width:90px;text-align:right;min-height:36px;padding:6px"></td>
            <td class="num">${d === null ? '<span class="muted">—</span>' : d === 0 ? '<span class="badge ok">OK</span>' : `<span class="${d > 0 ? 'diff-pos' : 'diff-neg'}">${d > 0 ? '+' : ''}${fmtQty(d)}</span>`}</td></tr>`;
        }).join('')}</table></div>` : '<div class="empty">Žádné produkty.</div>';
      $('#invSummary', el).textContent = `Spočteno ${counted} z ${state.products.length} · rozdílů: ${diffCount}`;
      $('#invCommit', el).disabled = !counted;
      $$('[data-cnt]', el).forEach(i => i.onchange = async () => { if (i.value === '') delete draft.counts[i.dataset.cnt]; else draft.counts[i.dataset.cnt] = Number(i.value); await save(); draw(); });
    };

    el.innerHTML = `
      <div class="card">
        <div style="margin-bottom:8px">Inventura skladu <strong>${whInfo(state.wh).flag} ${esc(whName(state.wh))}</strong> <a href="#" id="invWh" class="small">(přepnout sklad)</a></div>
        <p class="muted small" style="margin-top:0">Skenuj zboží v regálech – každé načtení přičte 1 ks, u kartonu celé balení (nebo zadej množství). Produkty, které nespočítáš, zůstanou beze změny. Druhý sklad se inventura netýká.</p>
        <div class="row">
          <button class="btn big grow" id="invScan"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> Skenovat a počítat</button>
          <button class="btn secondary" id="invMode" style="min-height:52px" title="Režim: každý sken +1 nebo dotaz na množství">+1</button>
        </div>
        <div class="row" style="margin-top:10px">
          <label class="row" style="margin:0;gap:6px"><input type="checkbox" id="invOnly" style="width:auto;min-height:auto"> jen spočítané</label>
          <span class="grow"></span>
          <button class="btn sm secondary" id="invZero">Nespočtené = 0</button>
          <button class="btn sm secondary" id="invClear">Zahodit</button>
        </div>
      </div>
      <div id="invList"></div>
      <div class="sticky-actions">
        <div class="muted small" id="invSummary" style="margin-bottom:6px"></div>
        <button class="btn big ok" id="invCommit"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Uzavřít inventuru a srovnat stavy</button>
      </div>`;
    draw();

    let plusOne = true;
    $('#invWh').onclick = (e) => { e.preventDefault(); $('#whBtn').click(); };
    $('#invMode').onclick = () => { plusOne = !plusOne; $('#invMode').textContent = plusOne ? '+1' : '#?'; toast(plusOne ? 'Režim: každý sken +1' : 'Režim: dotaz na množství'); };
    $('#invOnly').onchange = (e) => { onlyCounted = e.target.checked; draw(); };
    const invHandle = async (code) => {
      let hit = lookupCode(code);
      if (!hit) {
        scanner.feedback(`Neznámý kód ${code}`, false); await scanner.close();
        hit = await resolveUnknownCode(code);
        if (!hit) return;
      }
      const { p, pack } = hit; const step = gs1Qty(hit) || (pack ? pack.qty : 1);
      const cur = draft.counts[p.id] || 0;
      if (plusOne) { draft.counts[p.id] = round3(cur + step); scanner.feedback(`✓ ${p.name}: +${fmtQty(step)}${pack || hit.gs1 ? ' (balení)' : ''} → ${fmtQty(round3(cur + step))} ${p.unit}`, true); }
      else {
        scanner.feedback(`✓ ${p.name}`, true); await scanner.pause();
        const q = await qtyDialog(p, { title: `Spočteno: ${p.name}`, defaultQty: gs1Qty(hit) || (pack ? pack.qty : (cur || '')), pack, packsDefault: hit.gs1 && hit.gs1.contentGtin && hit.gs1.count ? hit.gs1.count : 1, extraHtml: cur ? `<p class="muted small">Zatím spočteno ${fmtQty(cur)} ${esc(p.unit)}; zadané množství se přičte.</p>` : '' });
        if (q !== null) draft.counts[p.id] = round3(cur + q);
        await scanner.resume();
      }
      await save(); draw();
    };
    $('#invScan').onclick = () => scanner.open('Inventura – skenuj zboží', invHandle);
    pageScan = invHandle;
    $('#invZero').onclick = async () => {
      if (!await confirmDlg('Nespočtené = 0', 'Všem produktům bez zadaného počtu se nastaví spočteno 0. Hodí se pro úplnou inventuru.', 'Nastavit')) return;
      state.products.forEach(p => { if (draft.counts[p.id] === undefined) draft.counts[p.id] = 0; }); await save(); draw();
    };
    $('#invClear').onclick = async () => { if (!await confirmDlg('Zahodit inventuru', 'Všechny spočtené hodnoty budou smazány.', 'Zahodit', true)) return; draft = { counts: {}, note: '' }; await drafts.clear(key); draw(); };
    $('#invCommit').onclick = async () => {
      const items = Object.entries(draft.counts).map(([productId, qty]) => ({ productId, qty })).filter(i => productById(i.productId));
      const diffs = items.filter(i => stockOf(productById(i.productId)) !== i.qty);
      if (!await confirmDlg(`Uzavřít inventuru ${state.wh}`, `${items.length} produktů spočteno, u ${diffs.length} se stav ve skladu ${whName(state.wh)} změní. Pokračovat?`, 'Uzavřít')) return;
      const m = await commitMovement('inventory', items, { note: `Inventura ${whName(state.wh)}`, wh: state.wh });
      await drafts.clear(key); toast(`Inventura ${m.docNo} uzavřena`); showMovement(m.id); location.hash = '#/historie';
    };
  };

  // ---------- Objednávky ----------
  // Tok: kancelář zadá objednávku (text / fotka / výběr) → sklad připravuje → „Připraveno“ odepíše ze skladu → Vydáno.
  const normTxt = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const tokens = (s) => normTxt(s).split(/[^a-z0-9%]+/).filter(t => t.length > 1);

  /** Jednoduché rozpoznání bez AI: řádek = množství + název, shoda podle slov v názvu produktu. */
  function localParse(text) {
    const items = [];
    for (const rawLine of text.split(/\n|;/)) {
      const line = rawLine.trim(); if (!line) continue;
      let qty = 1, name = line, unit = '';
      const m = line.match(/^(\d+(?:[.,]\d+)?)\s*(?:(ks|kg|g|l|ml|bal|krt|pal|m)\.?(?![\p{L}\d]))?\s*(?:[x×](?![\p{L}]))?\s*(.+)$/iu) || line.match(/^(.+?)\s*[-–:]?\s*(\d+(?:[.,]\d+)?)\s*(ks|kg|g|l|ml|bal|krt|pal|m)?\.?$/i);
      if (m) {
        if (/^\d/.test(m[1])) { qty = Number(m[1].replace(',', '.')); unit = (m[2] || '').toLowerCase(); name = m[3]; }
        else { name = m[1]; qty = Number(m[2].replace(',', '.')); unit = (m[3] || '').toLowerCase(); }
      }
      const byCode = productByCode(name.trim());
      let best = byCode ? { p: byCode, score: 1 } : { p: null, score: 0 };
      if (!byCode) {
        const q = tokens(name);
        for (const p of state.products) {
          const pt = tokens(p.name); if (!pt.length) continue;
          const hit = q.filter(t => pt.some(x => x.startsWith(t) || t.startsWith(x))).length;
          const score = hit / Math.max(q.length, 1) * 0.7 + hit / pt.length * 0.3;
          if (score > best.score) best = { p, score };
        }
      }
      const p = best.score >= 0.5 ? best.p : null;
      items.push({ productId: p ? p.id : null, code: p ? p.code : null, name: p ? p.name : name.trim(), qty, unit: p ? p.unit : (unit || 'ks'), raw: line, confidence: Math.round(best.score * 100) / 100 });
    }
    return { items, customer: '', note: '' };
  }

  async function aiParse({ text, image }) {
    const catalog = state.products.map(p => ({ code: p.code, name: p.name, unit: p.unit }));
    const r = await DB.callFunction('parse-order', { text, image, products: catalog });
    if (r && r.error) throw new Error(r.error);
    r.items = (r.items || []).map(it => { const p = it.code ? productByCode(it.code) : null; return { productId: p ? p.id : null, code: p ? p.code : null, name: p ? p.name : it.name, qty: Number(it.qty) || 1, unit: p ? p.unit : (it.unit || 'ks'), raw: it.raw || '', confidence: it.confidence ?? 0.5 }; });
    return r;
  }

  const fileToBase64 = (file) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(file); });
  async function shrinkImage(file, max = 1600) {
    const bmp = await createImageBitmap(file); const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return { media_type: 'image/jpeg', data: c.toDataURL('image/jpeg', 0.85).split(',')[1] };
  }

  async function saveOrder(o) { o.updatedAt = Date.now(); await DB.put('orders', o); await loadAll(); return o; }
  const orderById = (id) => state.orders.find(o => o.id === id);

  // ---------- Adresář firem (odběratelé a firmy pro vzorky) ----------
  // Uloženo v nastavení pod klíčem `companies` (seznam), takže se sdílí přes společnou databázi a nepotřebuje změnu v Supabase.
  const companies = () => (Array.isArray(state.settings.companies) ? state.settings.companies : []);
  const sameName = (a, b) => normTxt(a).trim() === normTxt(b).trim();
  const companyByName = (name) => (normTxt(name).trim() ? companies().find(c => sameName(c.name, name)) : null);
  /** Jména pro našeptávání: adresář + odběratelé z dřívějších objednávek, abecedně. */
  const companyNames = () => {
    const seen = new Map();
    [...companies().map(c => c.name), ...state.orders.map(x => x.customer)].filter(Boolean).forEach(n => { const k = normTxt(n).trim(); if (!seen.has(k)) seen.set(k, n.trim()); });
    return [...seen.values()].sort((a, b) => a.localeCompare(b, 'cs'));
  };
  /** Změna adresáře nad čerstvým stavem z databáze (dvě kanceláře najednou si nepřepíšou firmy). */
  async function updateCompanies(fn) {
    let list = companies();
    try { const fresh = await DB.get('settings', 'companies'); if (fresh && Array.isArray(fresh.value)) list = fresh.value; } catch (_) {}
    list = JSON.parse(JSON.stringify(list));
    const out = fn(list) || list;
    out.sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    await setSetting('companies', out); return out;
  }
  /** Po uložení objednávky / vzorků: nová firma se sama přidá do adresáře, chybějící údaje se doplní. */
  async function rememberCompany(o) {
    if (!can('orders') || !o.customer) return;
    const has = companyByName(o.customer);
    const data = { address: o.custAddress || '', ico: o.custIco || '', dic: o.custDic || '' };
    if (has && ['address', 'ico', 'dic'].every(k => has[k] || !data[k])) return;
    await updateCompanies(list => {
      const c = list.find(x => sameName(x.name, o.customer));
      if (c) { ['address', 'ico', 'dic'].forEach(k => { if (!c[k] && data[k]) c[k] = data[k]; }); c.updatedAt = Date.now(); }
      else list.push({ id: uid(), name: o.customer.trim(), ...data, contact: '', note: '', createdAt: Date.now(), createdBy: state.user });
    });
  }
  /** Okno firmy. Vrací vyplněná pole, 'delete', nebo null. */
  function companyDialog(c = null) {
    const x = c || { name: '', address: '', ico: '', dic: '', contact: '', note: '' };
    return dialog(`
      <div class="modal-head"><strong>${c ? 'Upravit firmu' : 'Nová firma'}</strong><button class="iconbtn" data-close>${I('x')}</button></div>
      <form id="coForm">
        <div class="field"><label>Název firmy</label><input name="name" required value="${esc(x.name)}" placeholder="např. Prodejna Brno s.r.o." autocomplete="off"></div>
        <div class="field"><label>Adresa</label><input name="address" value="${esc(x.address)}" placeholder="Ulice 1, 602 00 Brno"></div>
        <div class="grid2"><div class="field"><label>IČO</label><input name="ico" value="${esc(x.ico)}"></div><div class="field"><label>DIČ / IČ DPH</label><input name="dic" value="${esc(x.dic)}"></div></div>
        <div class="field"><label>Kontakt (jméno, telefon, e-mail)</label><input name="contact" value="${esc(x.contact)}"></div>
        <div class="field"><label>Poznámka</label><input name="note" value="${esc(x.note)}" placeholder="např. závoz jen dopoledne"></div>
        <div class="row" style="justify-content:flex-end">${c ? `<button type="button" class="btn danger" id="coDelete" style="margin-right:auto">${I('trash')} Smazat</button>` : ''}<button type="button" class="btn secondary" data-close>Zrušit</button><button class="btn" type="submit">Uložit firmu</button></div>
      </form>`, { onOpen(card, close) {
        $('#coForm', card).onsubmit = (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); Object.keys(f).forEach(k => { f[k] = String(f[k]).trim(); }); if (!f.name) return; close(f); };
        const d = $('#coDelete', card); if (d) d.onclick = () => close('delete');
      } });
  }
  routes['/firmy'] = async (el) => {
    setTitle('Adresář firem');
    let q = '';
    const usage = (name) => state.orders.filter(o => o.customer && sameName(o.customer, name));
    const draw = () => {
      const t = normTxt(q);
      const list = companies().filter(c => !t || normTxt([c.name, c.address, c.ico, c.contact].join(' ')).includes(t));
      $('#coList', el).innerHTML = list.length ? `<div class="list">${list.map(c => { const u = usage(c.name); const vz = u.filter(isSample).length; return `<div class="item clickable" data-co="${c.id}">
          <div class="grow"><div class="name">${esc(c.name)}</div>
            <div class="code">${[c.address, c.ico ? 'IČO ' + c.ico : '', c.contact].filter(Boolean).map(esc).join(' · ') || '<span class="muted">bez dalších údajů</span>'}</div>
            ${c.note ? `<div class="small muted">${esc(c.note)}</div>` : ''}</div>
          <span class="small muted" style="text-align:right">${u.length - vz} obj.${vz ? `<br>${vz}× vzorky` : ''}</span></div>`; }).join('')}</div>`
        : `<div class="empty"><div class="big">${I('building')}</div>${q ? 'Nic nenalezeno.' : 'Adresář je zatím prázdný. Přidej firmu, nebo načti firmy z dřívějších objednávek.'}</div>`;
      $$('[data-co]', el).forEach(d => d.onclick = () => edit(companies().find(c => c.id === d.dataset.co)));
    };
    const edit = async (c) => {
      const f = await companyDialog(c);
      if (f === 'delete' && c) {
        if (await confirmDlg('Smazat firmu', `Smazat „${c.name}“ z adresáře? Objednávky a vzorky zůstanou beze změny.`, 'Smazat', true)) { await updateCompanies(list => list.filter(x => x.id !== c.id)); toast('Firma smazána'); render(); }
        return;
      }
      if (!f || typeof f !== 'object') return;
      const dup = companyByName(f.name); if (dup && (!c || dup.id !== c.id)) { toast(`Firma „${dup.name}“ už v adresáři je`, 3500); return; }
      await updateCompanies(list => { const x = c && list.find(y => y.id === c.id); if (x) Object.assign(x, f, { updatedAt: Date.now() }); else list.push({ id: uid(), ...f, createdAt: Date.now(), createdBy: state.user }); });
      toast(c ? 'Firma upravena' : 'Firma přidána'); render();
    };
    const missing = companyNames().filter(n => !companyByName(n));
    el.innerHTML = `
      <div class="row between" style="margin-bottom:12px">
        <input id="coSearch" type="search" placeholder="Hledat firmu, adresu, IČO…" style="flex:1;min-width:180px">
        <button class="btn" id="coNew">${I('plus')} Nová firma</button>
      </div>
      ${missing.length ? `<div class="card"><div class="row between"><span>Z dřívějších objednávek: ${missing.length} ${missing.length === 1 ? 'firma ještě není' : missing.length < 5 ? 'firmy ještě nejsou' : 'firem ještě není'} v adresáři.</span><button class="btn secondary" id="coImport">${I('plus')} Načíst do adresáře</button></div></div>` : ''}
      <div id="coList"></div>
      <p class="muted small">Firmy z adresáře se nabízejí v <b>Nové objednávce</b> a u <b>Vzorků</b>: stačí začít psát název a vybrat. Fakturační údaje se doplní samy. Firma z nové objednávky se do adresáře přidá automaticky.</p>`;
    $('#coSearch', el).oninput = (e) => { q = e.target.value; draw(); };
    $('#coNew', el).onclick = () => edit(null);
    const im = $('#coImport', el); if (im) im.onclick = async () => {
      await updateCompanies(list => {
        for (const name of missing) {
          if (list.some(x => sameName(x.name, name))) continue;
          const o = state.orders.find(x => x.customer && sameName(x.customer, name) && (x.custAddress || x.custIco || x.custDic)) || {};
          list.push({ id: uid(), name, address: o.custAddress || '', ico: o.custIco || '', dic: o.custDic || '', contact: '', note: '', createdAt: Date.now(), createdBy: state.user });
        }
      });
      toast(`Načteno ${missing.length} firem`); render();
    };
    draw();
  };

  /** Formulář objednávky (nová / úprava). Vrací uloženou objednávku nebo null. */
  async function orderForm(order = null, kind = 'order') {
    let o = order ? JSON.parse(JSON.stringify(order)) : { id: uid(), no: '', ts: Date.now(), status: 'new', customer: '', note: '', rawText: '', items: [], createdBy: state.user, wh: state.wh, custAddress: '', custIco: '', custDic: '', ...(kind === 'sample' ? { kind: 'sample' } : {}) };
    if (!o.wh) o.wh = state.wh;
    const sample = isSample(o);
    const ai = DB.mode === 'remote';
    const whLocked = o.items.some(i => i.picked != null); // už se vydává → sklad nejde měnit
    const customers = companyNames();
    return new Promise((resolve) => {
      dialog(`
        <div class="modal-head"><strong>${sample ? (order ? 'Upravit vzorky' : 'Nové vzorky') : order ? 'Upravit objednávku' : 'Nová objednávka'}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <div class="grid2">
          <div class="field"><label>Sklad, ze kterého se vydává</label><select id="ofWh" ${whLocked ? 'disabled title="Už se vydává – sklad nejde změnit"' : ''}>${WAREHOUSES.map(w => `<option value="${w.id}" ${w.id === o.wh ? 'selected' : ''}>${w.flag} ${esc(w.name)}</option>`).join('')}</select></div>
          <div class="field"><label>${sample ? 'Firma, které vzorky posíláme' : 'Odběratel / pro koho'}</label><input id="ofCustomer" list="custList" value="${esc(o.customer)}" placeholder="${customers.length ? 'začni psát a vyber z adresáře' : 'např. Prodejna Brno'}" autocomplete="off"><datalist id="custList">${customers.map(c => `<option value="${esc(c)}">`).join('')}</datalist></div>
        </div>
        ${sample ? `<p class="muted small" style="margin-top:-4px">Vzorky jsou bez cen a bez faktury. Po vychystání se vytiskne dodací list a štítek na krabici s QR kódem obsahu.</p><label class="row small" style="gap:8px;margin-bottom:10px"><input type="checkbox" id="ofQrPrices" style="width:auto" ${o.qrPrices === false ? '' : 'checked'}> Ceny bez DPH jen v QR kódu na krabici (ukážou se až po naskenování)</label>` : ''}
        <details class="field" ${sample ? 'style="display:none"' : ''} ${o.custAddress || o.custIco || o.custDic ? 'open' : ''}><summary class="small">Fakturační údaje odběratele (na fakturu)</summary>
          <div class="field" style="margin-top:8px"><label>Adresa</label><input id="ofAddr" value="${esc(o.custAddress || '')}" placeholder="Ulice 1, 602 00 Brno"></div>
          <div class="grid2"><div class="field"><label>IČO</label><input id="ofIco" value="${esc(o.custIco || '')}"></div><div class="field"><label>DIČ / IČ DPH</label><input id="ofDic" value="${esc(o.custDic || '')}"></div></div>
        </details>
        <div class="field"><label>Poznámka / termín</label><input id="ofNote" value="${esc(o.note)}" placeholder="např. do pátku"></div>
        <div class="field"><label>${sample ? 'Seznam vzorků' : 'Text objednávky'} (vlož z e-mailu, každá položka na řádek)</label><textarea id="ofText" rows="4" placeholder="150 ks sýr eidam&#10;20 kg kuřecí prsa&#10;mouka 50">${esc(o.rawText)}</textarea></div>
        <div class="row" style="margin-bottom:12px">
          <button class="btn ${ai ? '' : 'secondary'}" id="ofParse">${ai ? '<svg class="ic" aria-hidden="true"><use href="#i-sparkles"/></svg> Rozpoznat položky (AI)' : '<svg class="ic" aria-hidden="true"><use href="#i-search"/></svg> Rozpoznat položky'}</button>
          ${ai ? '<button class="btn secondary" id="ofPhoto"><svg class="ic" aria-hidden="true"><use href="#i-camera"/></svg> Z fotky</button>' : ''}
          <button class="btn secondary" id="ofPick"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Vybrat produkt</button>
          <input type="file" id="ofFile" accept="image/*" capture="environment" hidden>
        </div>
        <div id="ofItems"></div>
        <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn secondary" data-close>Zrušit</button><button class="btn" id="ofSave">Uložit objednávku</button></div>`, {
        onOpen(card, close) {
          const whSel = () => $('#ofWh', card).value || o.wh;
          $('#ofWh', card).onchange = () => {
            // Jiný sklad → vybraná trvanlivost, která tam není, se vrátí na „automaticky“.
            o.items.forEach(it => { if (it.lot && it.picked == null) { const p = it.productId && productById(it.productId); if (!p || !lotsOf(p, whSel()).some(l => sameLot(l.useBy, it.lot.useBy))) delete it.lot; } });
            drawItems();
          };
          /** Řádek s výběrem trvanlivosti: <select>, když je ve skladu víc šarží; jinak jen text. */
          const lotRow = (it, i) => {
            const p = it.productId && productById(it.productId); if (!p) return '';
            if (it.picked != null) return it.lot ? `<div class="small muted"><svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg> trvanlivost ${lotLabel(it.lot.useBy)}</div>` : '';
            const lots = lotsOf(p, whSel());
            if (lots.length > 1 || (it.lot && !lots.some(l => sameLot(l.useBy, it.lot.useBy)))) return `<div class="lot-row"><label class="small muted"><svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg> Trvanlivost ze skladu</label><select data-olot="${i}" class="lot-sel">${lotOptions(p, whSel(), it.lot, it.unit)}</select></div>`;
            if (lots.length === 1 && lots[0].useBy) return `<div class="small muted"><svg class="ic" aria-hidden="true"><use href="#i-calendar"/></svg> jediná šarže ${lotLabel(lots[0].useBy)} (${fmtQty(lots[0].qty)} ${esc(it.unit)})</div>`;
            return '';
          };
          // Firma z adresáře (nebo z dřívější objednávky) → doplní se její fakturační údaje.
          $('#ofCustomer', card).onchange = () => {
            const name = $('#ofCustomer', card).value.trim();
            const c = companyByName(name);
            const prev = c && (c.address || c.ico || c.dic) ? { custAddress: c.address, custIco: c.ico, custDic: c.dic } : state.orders.find(x => x.customer === name && (x.custAddress || x.custIco || x.custDic));
            if (c && c.name !== name) $('#ofCustomer', card).value = c.name; // sjednotí velká/malá písmena podle adresáře
            if (!prev || sample) return;
            if (!$('#ofAddr', card).value) $('#ofAddr', card).value = prev.custAddress || '';
            if (!$('#ofIco', card).value) $('#ofIco', card).value = prev.custIco || '';
            if (!$('#ofDic', card).value) $('#ofDic', card).value = prev.custDic || '';
            $('details', card).open = true;
          };
          const drawItems = () => {
            $('#ofItems', card).innerHTML = o.items.length ? o.items.map((it, i) => `
              <div class="order-item">
                <div class="grow"><div class="name">${it.productId ? esc(it.name) : `<span class="badge danger">nenalezeno</span> ${esc(it.name)}`}</div>
                  <div class="muted small">${it.raw && it.raw !== it.name ? '„' + esc(it.raw) + '“ · ' : ''}${it.productId ? esc(it.code) + ' · skladem ' + fmtQty(stockOf(productById(it.productId), whSel())) + ' ' + esc(it.unit) + ' (' + esc(whSel()) + ')' : ''}${it.confidence != null && it.confidence < 0.8 && it.productId ? ' · <span class="badge warn">ověř</span>' : ''}</div>
                  ${lotRow(it, i)}</div>
                <div class="qty-ctl"><input type="number" step="any" min="0" data-oq="${i}" value="${it.qty}"><span class="small muted">${esc(it.unit)}</span></div>
                <button class="iconbtn" data-omap="${i}" title="Přiřadit produkt"><svg class="ic" aria-hidden="true"><use href="#i-link"/></svg></button>
                ${it.picked != null ? '<span class="badge ok" title="Už vydáno ze skladu">vydáno</span>' : `<button class="iconbtn" data-odel="${i}" title="Odebrat"><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button>`}
              </div>`).join('') : '<div class="empty small">Zatím žádné položky. Vlož text a klikni „Rozpoznat“, nebo přidej produkty ručně.</div>';
            $$('[data-oq]', card).forEach(i => i.onchange = () => { o.items[i.dataset.oq].qty = Number(i.value) || 0; });
            $$('[data-odel]', card).forEach(b => b.onclick = () => { o.items.splice(b.dataset.odel, 1); drawItems(); });
            $$('[data-olot]', card).forEach(s => s.onchange = () => { const lot = lotFromVal(s.value); if (lot) o.items[s.dataset.olot].lot = lot; else delete o.items[s.dataset.olot].lot; drawItems(); });
            $$('[data-omap]', card).forEach(b => b.onclick = async () => { const p = await pickProduct(); if (p) { const it = o.items[b.dataset.omap]; it.productId = p.id; it.code = p.code; it.name = p.name; it.unit = p.unit; it.confidence = 1; delete it.lot; drawItems(); } });
          };
          drawItems();
          const busy = (on) => { $$('button', card).forEach(b => b.disabled = on); };
          const applyParsed = (r, replace) => {
            if (replace) o.items = r.items; else o.items.push(...r.items);
            if (r.customer && !$('#ofCustomer', card).value) $('#ofCustomer', card).value = r.customer;
            if (r.note && !$('#ofNote', card).value) $('#ofNote', card).value = r.note;
            drawItems();
            const miss = r.items.filter(i => !i.productId).length;
            toast(`Rozpoznáno ${r.items.length} položek${miss ? `, ${miss} nenalezeno v katalogu` : ''}`, 3500);
          };
          $('#ofParse', card).onclick = async () => {
            const text = $('#ofText', card).value.trim(); if (!text) return toast('Nejdřív vlož text objednávky');
            busy(true);
            try { applyParsed(ai ? await aiParse({ text }) : localParse(text), true); }
            catch (err) { toast('AI selhalo: ' + err.message + ' – použito jednoduché rozpoznání', 4000); applyParsed(localParse(text), true); }
            busy(false);
          };
          const pb = $('#ofPhoto', card);
          if (pb) {
            pb.onclick = () => $('#ofFile', card).click();
            $('#ofFile', card).onchange = async () => {
              const f = $('#ofFile', card).files[0]; if (!f) return;
              busy(true); toast('Čtu fotku…');
              try { applyParsed(await aiParse({ image: await shrinkImage(f), text: $('#ofText', card).value.trim() || undefined }), o.items.length === 0); }
              catch (err) { toast('Nepodařilo se přečíst fotku: ' + err.message, 4000); }
              busy(false);
            };
          }
          $('#ofPick', card).onclick = async () => {
            const p = await pickProduct(); if (!p) return;
            const r = await qtyDialog(p, { title: `Objednat: ${p.name}`, wh: whSel(), lots: lotsOf(p, whSel()) }); if (r === null) return;
            const ex = o.items.find(i => i.productId === p.id);
            if (ex) { ex.qty = r.qty; if (r.lot) ex.lot = r.lot; else delete ex.lot; }
            else o.items.push({ productId: p.id, code: p.code, name: p.name, qty: r.qty, unit: p.unit, raw: '', confidence: 1, ...(r.lot ? { lot: r.lot } : {}) });
            drawItems();
          };
          $('#ofSave', card).onclick = async () => {
            o.customer = $('#ofCustomer', card).value.trim(); o.note = $('#ofNote', card).value.trim(); o.rawText = $('#ofText', card).value;
            if (!whLocked) o.wh = whSel();
            if (sample) o.qrPrices = $('#ofQrPrices', card).checked;
            o.custAddress = $('#ofAddr', card).value.trim(); o.custIco = $('#ofIco', card).value.trim(); o.custDic = $('#ofDic', card).value.trim();
            o.items = o.items.filter(i => i.qty > 0 || i.picked != null);
            o.items.forEach(i => { i.id = i.id || uid(); });
            if (!o.items.length) return toast(sample ? 'Zásilka vzorků nemá žádné položky' : 'Objednávka nemá žádné položky');
            if (sample && !o.customer) return toast('Napiš nebo vyber firmu, které vzorky posíláme');
            if (!o.no) {
              const key = sample ? 'sampleSeq' : 'orderSeq'; const seq = (state.settings[key] || 0) + 1; await setSetting(key, seq);
              o.no = `${sample ? 'VZ' : 'O'}-${new Date().getFullYear()}-${String(seq).padStart(4, '0')}`;
            }
            await saveOrder(o);
            try { await rememberCompany(o); } catch (_) {} // adresář je pomocník – chyba zápisu nesmí zablokovat objednávku
            close('saved'); resolve(o);
          };
        }
      }).then(r => { if (r !== 'saved') resolve(null); });
    });
  }

  let orderFilter = 'open';
  routes['/objednavky'] = async (el) => {
    setTitle('Objednávky');
    const list = state.orders.filter(o => !isSample(o)).filter(o => orderFilter === 'all' || (orderFilter === 'open' ? (o.status === 'new' || o.status === 'preparing') : o.status === orderFilter));
    el.innerHTML = `
      <div class="row between" style="margin-bottom:12px">
        <div class="chips" style="margin:0">${[['open', 'K vyřízení'], ['ready', 'Připravené'], ['done', 'Vydané'], ['all', 'Vše']].map(([k, l]) => `<span class="chip ${orderFilter === k ? 'active' : ''}" data-f="${k}">${l}</span>`).join('')}</div>
        ${can('orders') ? '<button class="btn" id="ordNew"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Nová objednávka</button>' : ''}
      </div>
      ${DB.mode !== 'remote' ? '<p class="muted small">Toto zařízení pracuje bez společné databáze – objednávky jsou jen v něm a z kanceláře sem nepřijdou. <a href="#/nastaveni">Připojit v Nastavení</a>.</p>' : ''}
      ${list.length ? `<div class="list">${list.map(o => `<div class="item clickable" data-oid="${o.id}">
        <div class="grow"><div class="name">${esc(o.no)} · ${esc(o.customer || 'bez odběratele')}</div>
          <div class="code">${whBadge(o.wh)} ${o.items.length} položek · ${fmtDate(o.ts)}${o.note ? ' · ' + esc(o.note) : ''}${o.createdBy ? ' · ' + esc(o.createdBy) : ''}${o.invoiceNo ? ' · <svg class="ic" aria-hidden="true"><use href="#i-orders"/></svg> ' + esc(o.invoiceNo) : ''}</div></div>
        <span class="badge status-${o.status}">${ORDER_STATUS[o.status]}</span></div>`).join('')}</div>`
        : '<div class="empty"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-orders"/></svg></div>Žádné objednávky.</div>'}`;
    $$('.chip', el).forEach(c => c.onclick = () => { orderFilter = c.dataset.f; render(); });
    const on = $('#ordNew'); if (on) on.onclick = async () => { const o = await orderForm(); if (o) location.hash = `#/objednavka?id=${o.id}`; };
    $$('[data-oid]', el).forEach(d => d.onclick = () => location.hash = `#/objednavka?id=${d.dataset.oid}`);
  };


  // ---------- Vzorky: zásilka vzorků firmě (stejné vychystání jako objednávka, bez faktury) ----------
  let sampleFilter = 'open';
  routes['/vzorky'] = async (el) => {
    setTitle('Vzorky');
    const all = state.orders.filter(isSample);
    const list = all.filter(o => sampleFilter === 'all' || (sampleFilter === 'open' ? (o.status === 'new' || o.status === 'preparing') : o.status === sampleFilter));
    el.innerHTML = `
      <div class="row between" style="margin-bottom:12px">
        <div class="chips" style="margin:0">${[['open', 'K vychystání'], ['ready', 'Připravené'], ['done', 'Odeslané'], ['all', 'Vše']].map(([k, l]) => `<span class="chip ${sampleFilter === k ? 'active' : ''}" data-f="${k}">${l}</span>`).join('')}</div>
        ${can('orders') ? `<button class="btn" id="vzNew">${I('plus')} Nové vzorky</button>` : ''}
      </div>
      <p class="muted small" style="margin-top:0">Vzorky pro firmy: vychystávají se skenem stejně jako objednávka a odepíšou se ze skladu. Nemají fakturu, jen dodací list a štítek na krabici s QR kódem obsahu.</p>
      ${list.length ? `<div class="list">${list.map(o => `<div class="item clickable" data-oid="${o.id}">
        <div class="grow"><div class="name">${esc(o.no)} · ${esc(o.customer || 'bez firmy')}</div>
          <div class="code">${whBadge(o.wh)} ${o.items.length} položek · ${fmtDate(o.ts)}${o.note ? ' · ' + esc(o.note) : ''}${o.createdBy ? ' · ' + esc(o.createdBy) : ''}${o.deliveryNo ? ' · ' + esc(o.deliveryNo) : ''}</div></div>
        <span class="badge status-${o.status}">${statusLabel(o)}</span></div>`).join('')}</div>`
        : `<div class="empty"><div class="big">${I('sample')}</div>${all.length ? 'V tomto filtru nic není.' : 'Zatím žádné vzorky.'}</div>`}`;
    $$('.chip', el).forEach(c => c.onclick = () => { sampleFilter = c.dataset.f; render(); });
    const nb = $('#vzNew', el); if (nb) nb.onclick = async () => { const o = await orderForm(null, 'sample'); if (o) location.hash = `#/objednavka?id=${o.id}`; };
    $$('[data-oid]', el).forEach(d => d.onclick = () => location.hash = `#/objednavka?id=${d.dataset.oid}`);
  };

  /** Text QR kódu na krabici se vzorky: obyčejný čitelný text, takže ho ukáže každý mobil (fotoaparát / čtečka QR).
   *  Obsahuje EAN, množství, trvanlivost, LOT a cenu bez DPH (když ji produkt má). compact = bez názvů (velká zásilka). */
  function sampleQrText(o, compact = false) {
    const wh = o.wh; const cfg = invoiceCfg(wh); const lines = deliveryLines(o);
    const money = (n) => fmtMoney(n, wh).replace(/ /g, ' ');
    const day = (d) => { const [y, m, dd] = String(d).split('-'); return `${dd}.${m}.${y}`; };
    let total = 0, priced = 0;
    const rows = lines.map((l, n) => {
      const p = l.productId ? productById(l.productId) : null;
      const price = o.qrPrices === false ? null : priceOf(p, wh);
      const lots = l.lots.map(x => [x.useBy ? 'do ' + day(x.useBy) : '', x.lotNo ? 'LOT ' + x.lotNo : '', x.qty != null ? `(${fmtQty(x.qty)} ${l.unit})` : ''].filter(Boolean).join(' ')).join(', ');
      let priceTxt = '';
      if (price != null) { const v = round2(price * Number(l.qty || 0)); total = round2(total + v); priced++; priceTxt = `cena ${money(price)}/${l.unit} bez DPH = ${money(v)}`; }
      const qty = `${fmtQty(l.qty)} ${l.unit}${l.weights && l.weights.length > 1 ? ' (' + l.weights.map(fmtQty).join('+') + ')' : ''}`;
      return compact ? [`${n + 1}) EAN ${l.code} | ${qty}`, lots, priceTxt].filter(Boolean).join(' | ')
        : [`${n + 1}) ${l.name}`, `EAN ${l.code}`, [qty, lots].filter(Boolean).join(' | '), priceTxt].filter(Boolean).join('\n');
    });
    return [`IMCO – vzorky ${o.no}`, `Pro: ${o.customer || '-'}`, `Datum: ${fmtDay(dayStr(o.preparedAt || o.ts))}`, cfg.name ? `Od: ${cfg.name}` : '', `Položek: ${lines.length}`, '',
      rows.join(compact ? '\n' : '\n\n'), priced ? `\nCelkem bez DPH: ${money(total)}${priced < lines.length ? ' (jen položky s cenou)' : ''}` : '']
      .filter((x, i) => x !== '' || i === 5).join('\n').trim();
  }
  /** QR kód obsahu krabice jako SVG (vendor/qrcode-generator.js). Velká zásilka → kratší text bez názvů. */
  function sampleQrSvg(o) {
    if (typeof qrcode !== 'function') return '<div class="muted small">QR kód nelze vytvořit (chybí knihovna).</div>';
    qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
    for (const [compact, ecc] of [[false, 'M'], [false, 'L'], [true, 'L']]) {
      try { const q = qrcode(0, ecc); q.addData(sampleQrText(o, compact), 'Byte'); q.make(); return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true, alt: 'Obsah krabice' }); }
      catch (_) { /* text je na QR příliš dlouhý – zkusí se úspornější varianta */ }
    }
    return '<div class="muted small">Zásilka má tolik položek, že se seznam nevejde do jednoho QR kódu. Rozděl ji na dvě krabice (dvoje vzorky).</div>';
  }

  /** Čárové kódy jednotlivých položek pro běžné ruční (1D laserové) čtečky: GS1-128 s (01) GTIN, (17) trvanlivost,
   *  (3103) čistá hmotnost v kg nebo (30) počet kusů a (10) LOT. Kód bez platného EAN → obyčejný CODE128 s kódem produktu.
   *  Víc šarží v jedné položce = jeden kód na šarži. */
  function sampleItemCodes(o) {
    const FNC1 = String.fromCharCode(207); // oddělovač GS1 v JsBarcode (za proměnnou délkou)
    const out = [];
    for (const l of deliveryLines(o)) {
      const code = String(l.code || '');
      const gtin = /^\d{8}$|^\d{12,14}$/.test(code) ? code.padStart(14, '0') : null;
      const parts = l.lots.length > 1 ? l.lots : [{ ...(l.lots[0] || {}), qty: l.qty }];
      for (const x of parts) {
        const qty = Number(x.qty ?? l.qty) || 0;
        if (!gtin) { out.push({ name: l.name, data: code, hri: code, gs1: false }); continue; }
        let data = '01' + gtin, hri = `(01)${gtin}`;
        if (x.useBy && /^\d{4}-\d{2}-\d{2}$/.test(x.useBy)) { const d = x.useBy.slice(2).replace(/-/g, ''); data += '17' + d; hri += `(17)${d}`; }
        const kg = l.unit === 'kg' ? qty : l.unit === 'g' ? qty / 1000 : null;
        let varField = false;
        if (kg != null && kg > 0 && kg < 1000) { const v = String(Math.round(kg * 1000)).padStart(6, '0'); data += '3103' + v; hri += `(3103)${v}`; }
        else if (kg == null && Number.isInteger(qty) && qty > 0 && qty < 1e8) { data += '30' + qty; hri += `(30)${qty}`; varField = true; }
        const lot = String(x.lotNo || '').replace(/[^\x21-\x7E]/g, '').slice(0, 20);
        if (lot) { data += (varField ? FNC1 : '') + '10' + lot; hri += `(10)${lot}`; }
        out.push({ name: l.name, data, hri, gs1: true, qty, unit: l.unit, useBy: x.useBy || null, lotNo: x.lotNo || null });
      }
    }
    return out;
  }
  function drawItemCode(svg, c) {
    const opt = { height: 40, fontSize: 11, margin: 4, width: 1.3, background: '#ffffff', lineColor: '#000000', text: c.hri, textMargin: 1 };
    try { JsBarcode(svg, c.data, { ...opt, format: 'CODE128', ean128: !!c.gs1 }); return true; }
    catch (_) { svg.style.display = 'none'; return false; }
  }
  const itemCodesHtml = (codes) => codes.map((c, i) => `<div class="item-code"><div class="item-code-name">${esc(c.name)}${c.gs1 ? ` · ${fmtQty(c.qty)} ${esc(c.unit)}${c.useBy ? ' · do ' + fmtDay(c.useBy) : ''}${c.lotNo ? ' · LOT ' + esc(c.lotNo) : ''}` : ''}</div><svg data-icode="${i}"></svg></div>`).join('');
  const drawItemCodes = (root, codes) => $$('[data-icode]', root).forEach(svg => drawItemCode(svg, codes[Number(svg.dataset.icode)]));

  // ---------- Vychystávání objednávky (sken → vydáno → štítek) ----------
  const orderMovementOf = (o) => (o.movementId ? state.movements.find(x => x.id === o.movementId) : null);

  /** Vydá položku objednávky ze skladu (hned při skenu). Opakované vydání téže položky nejdřív vrátí předchozí množství. */
  async function orderPick(o, itemId, qty, extra = {}) {
    const it = o.items.find(i => i.id === itemId); const p = it && productById(it.productId); if (!p) return;
    let m = orderMovementOf(o);
    if (!m) { m = { id: uid(), type: 'issue', ts: Date.now(), docNo: await nextDocNo('issue', o.wh), items: [], by: state.user, partner: o.customer, note: `${isSample(o) ? 'Vzorky' : 'Objednávka'} ${o.no}`, ...(isSample(o) ? { sample: true } : {}), orderId: o.id, wh: o.wh, whTo: null }; o.movementId = m.id; }
    const old = m.items.find(l => l.orderItemId === itemId);
    if (old) { setStockOf(p, o.wh, stockOf(p, o.wh) + old.qty); returnToBatches(p, old.batches, old.qty, o.wh); m.items = m.items.filter(l => l !== old); }
    const line = applyLine(p, 'issue', { qty, weights: extra.weights || null, lot: it.lot || null }, o.wh);
    Object.assign(line, { orderItemId: itemId, ts: Date.now(), by: state.user, manual: !!extra.manual });
    m.items.push(line); m.updatedAt = Date.now();
    Object.assign(it, { picked: qty, pickedAt: Date.now(), pickedBy: state.user, weights: extra.weights || null, manual: !!extra.manual,
      pickedLots: [...new Set((line.batches || []).map(b => b.useBy || null))] }); // ze kterých trvanlivostí se opravdu vydalo
    if (o.status === 'new') o.status = 'preparing';
    await DB.applyMovement(m, [p]);
    await saveOrder(o);
  }
  /** Vrátí vydanou položku zpět na sklad (skladník se spletl, zboží se vrátilo do regálu). */
  async function orderUnpick(o, itemId) {
    const it = o.items.find(i => i.id === itemId); const p = it && productById(it.productId);
    const m = orderMovementOf(o); const old = m && m.items.find(l => l.orderItemId === itemId);
    if (old && p) {
      setStockOf(p, o.wh, stockOf(p, o.wh) + old.qty); p.updatedAt = Date.now(); returnToBatches(p, old.batches, old.qty, o.wh);
      m.items = m.items.filter(l => l !== old); m.updatedAt = Date.now();
      await DB.applyMovement(m, [p]);
    }
    Object.assign(it, { picked: null, pickedAt: null, pickedBy: null, weights: null, manual: false, pickedLots: null });
    await saveOrder(o);
  }

  /** Červená obrazovka: naskenováno jiné zboží. Vyřeší se až po potvrzení, že je zboží vrácené na místo. */
  function wrongProductScreen(expected, scanned, code) {
    return new Promise((resolve) => {
      const s = $('#errScreen');
      $('#errTitle').textContent = expected ? 'ŠPATNÝ PRODUKT' : 'TOTO V OBJEDNÁVCE NENÍ';
      $('#errDetail').innerHTML = `
        <div><span class="lbl">Naskenováno</span><strong>${scanned ? esc(scanned.name) : 'neznámý kód'}</strong><span class="mono small">${esc(code)}</span></div>
        ${expected ? `<div><span class="lbl">Správně má být</span><strong>${esc(expected.name)}</strong><span class="mono small">${esc(expected.code)}${expected.location ? ' · ' + esc(expected.location) : ''}</span></div>` : ''}`;
      const btn = $('#errReturn'); let step = 0;
      btn.textContent = 'Vrátit zboží zpět na místo'; btn.classList.remove('ok');
      btn.onclick = () => {
        if (step === 0) { step = 1; btn.textContent = 'Potvrzuji: zboží je vrácené na místě'; btn.classList.add('ok'); return; }
        s.classList.add('hidden'); btn.classList.remove('ok'); resolve(true);
      };
      s.classList.remove('hidden'); beep(false);
      if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 400]);
    });
  }

  /** Po úspěšném skenu: u váženého zboží váhy kusů, jinak potvrzení množství. Pak vydání ze skladu. */
  async function pickQty(o, itemId, manual = false, pack = null, hit = null) {
    const it = o.items.find(i => i.id === itemId); const p = it && productById(it.productId); if (!p) return;
    let qty, weights = null;
    const lotNote = lotHint(p, o, it, true);
    const g = hit && hit.gs1;
    const tag = g ? `<p class="pack-note"><svg class="ic" aria-hidden="true"><use href="#i-tag"/></svg> Etiketa: ${esc(gs1Info(g) || g.hri)}</p>` : '';
    if (isWeighed(p)) {
      // Váha z etikety kartonu (310n) se předvyplní jako první kus; další kartony lze naskenovat přímo v okně.
      const kg = g ? gs1Qty(hit) : null;
      const prev = it.picked == null && kg ? [kg] : it.weights;
      const r = await weighDialog(p, it.qty, prev, tag + lotNote, kg && g ? g.hri : null); if (!r) return; qty = r.total; weights = r.weights;
    }
    else {
      const packsDef = g && g.contentGtin && g.count ? g.count : pack && Number.isInteger(it.qty / pack.qty) ? it.qty / pack.qty : '';
      const q = await qtyDialog(p, { title: `Vydat: ${p.name}`, defaultQty: it.picked ?? it.qty, wh: o.wh, pack, packsDefault: packsDef, extraHtml: `<p class="muted small" style="margin-top:0">Objednáno <strong>${fmtQty(it.qty)} ${esc(p.unit)}</strong>. Potvrď, nebo uprav skutečně vydané množství.</p>${tag}${lotNote}` });
      if (q === null || q <= 0) return; qty = q;
    }
    if (it.lot) {
      // Vybraná trvanlivost nestačí → skladník to musí vědět; zbytek se odepíše z nejbližší další šarže.
      const avail = lotAvailable(o, it, p);
      if (qty > avail && !await confirmDlg('Šarže nestačí', `Z trvanlivosti ${lotLabel(it.lot.useBy)} je skladem jen ${fmtQty(avail)} ${p.unit}, vydává se ${fmtQty(qty)} ${p.unit}. Zbytek se odepíše z nejbližší další trvanlivosti.`, 'Vydat i z jiné šarže')) return;
    }
    await orderPick(o, itemId, qty, { weights, manual });
    toast(`✓ ${p.name}: ${fmtQty(qty)} ${p.unit} vydáno`); render();
  }
  /** Ťuknutí na položku: spustí kameru, kontroluje, že naskenované zboží je to správné. */
  function pickScan(o, itemId) {
    const it = o.items.find(i => i.id === itemId); const p = it && productById(it.productId); if (!p) return;
    scanner.open(`Naskenuj: ${p.name}`, async (code) => {
      const hit = lookupCode(code); const scanned = hit && hit.p;
      if (!scanned || scanned.id !== p.id) {
        await scanner.close();
        await wrongProductScreen(p, scanned, code);
        return pickScan(o, itemId);
      }
      scanner.feedback(`✓ ${p.name}${hit.pack ? ' · ' + packLabel(p, hit.pack) : ''}`, true); await scanner.close();
      await pickQty(o, itemId, false, hit.pack, hit);
    });
  }
  function drawBarcode(svg, text) {
    try { JsBarcode(svg, text, { format: 'CODE128', displayValue: true, fontSize: 16, height: 70, margin: 6, background: '#ffffff', lineColor: '#000000' }); }
    catch (err) { svg.outerHTML = `<div class="muted small">Čárový kód nelze vykreslit: ${esc(err.message || err)}</div>`; }
  }

  routes['/objednavka'] = async (el, params) => {
    const o = orderById(params.get('id'));
    if (!o) { location.hash = '#/objednavky'; return; }
    setTitle(o.no);
    o.items.forEach(i => { i.id = i.id || uid(); });
    const sample = isSample(o);
    const editable = o.status === 'new' || o.status === 'preparing';
    const unmatched = o.items.filter(i => !i.productId);
    const picked = o.items.filter(i => i.picked != null);
    const short = o.items.filter(i => i.picked == null && i.productId && stockOf(productById(i.productId), o.wh) < i.qty);
    const draw = () => {
      $('#ordItems', el).innerHTML = o.items.map(it => {
        const p = it.productId ? productById(it.productId) : null; const done = it.picked != null;
        const canPick = editable && p;
        const st = done ? 'done' : !p ? 'bad' : editable ? 'todo' : 'idle';
        const doneInfo = done ? [it.weights && it.weights.length > 1 ? 'váhy ' + it.weights.map(fmtQty).join(' + ') : '', it.pickedLots && it.pickedLots.some(Boolean) ? 'šarže ' + it.pickedLots.filter(Boolean).map(lotLabel).join(', ') : '', it.manual ? 'bez skenu' : '', it.pickedBy ? esc(it.pickedBy) : ''].filter(Boolean).join(' · ') : '';
        return `<div class="order-item pick pick-${st} ${done ? 'done' : ''} ${canPick ? 'clickable' : ''}" data-row="${it.id}">
          <div class="pick-top">
            <div class="grow"><div class="name">${esc(it.name)}</div>
              ${p ? `<div class="pick-meta">${secBadge(sectionOf(p, o.wh))}${p.location ? `<span class="pick-loc">${esc(p.location)}</span>` : ''}${!sectionOf(p, o.wh) && can('sections') ? `<button type="button" class="btn sm secondary" data-secas="${p.id}">Přiřadit sekci</button>` : ''}<span>Skladem ${fmtQty(stockOf(p, o.wh))} ${esc(p.unit)}</span></div><div class="pick-code">Kód <span class="mono">${esc(p.code)}</span></div>`
                : `<div class="pick-meta"><span class="badge danger">není v katalogu</span>${it.raw ? `<span>${esc(it.raw)}</span>` : ''}</div>`}</div>
            <div class="qty-big">${fmtQty(it.qty)}<span>${esc(it.unit)}</span></div>
          </div>
          ${p && !done && editable ? lotHint(p, o, it) : ''}
          <div class="pick-foot">
            ${done ? `<div class="pick-state ok">${I('check')}<span><strong>Vydáno ${fmtQty(it.picked)} ${esc(it.unit)}</strong>${doneInfo ? `<small>${doneInfo}</small>` : ''}</span></div>`
              : !p ? `<div class="pick-state bad">${I('alert')}<span><strong>Nejde vydat</strong><small>Položka není přiřazená k produktu</small></span></div>`
              : editable ? `<div class="pick-state go">${I('scan')}<span><strong>Ťukni a naskenuj</strong></span></div>`
              : `<div class="pick-state idle"><span>Nevydáno</span></div>`}
            ${canPick ? `<button class="iconbtn" data-more="${it.id}" title="Další možnosti" aria-label="Další možnosti">⋯</button>` : ''}
          </div>
        </div>`;
      }).join('');
      const bar = $('#ordBar', el); if (bar) bar.style.width = (o.items.length ? Math.round(100 * picked.length / o.items.length) : 0) + '%';
      $('#ordProgress', el).textContent = editable ? `Vychystáno ${picked.length} z ${o.items.length}` : '';
      $$('[data-row]', el).forEach(r => r.onclick = (e) => {
        if (e.target.closest('[data-more]') || e.target.closest('[data-secas]')) return;
        const it = o.items.find(i => i.id === r.dataset.row); if (!editable || !it || !it.productId) return;
        if (it.picked != null) rowMenu(it.id); else pickScan(o, it.id);
      });
      $$('[data-more]', el).forEach(b => b.onclick = () => rowMenu(b.dataset.more));
      $$('[data-secas]', el).forEach(b => b.onclick = async (e) => { e.stopPropagation(); if (await sectionAssignDialog(productById(b.dataset.secas))) draw(); });
    };
    const rowMenu = async (itemId) => {
      const it = o.items.find(i => i.id === itemId); const p = productById(it.productId);
      const r = await dialog(`
        <div class="modal-head"><strong>${esc(p.name)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <div class="muted small" style="margin-bottom:10px">Objednáno ${fmtQty(it.qty)} ${esc(p.unit)}${it.picked != null ? ` · vydáno ${fmtQty(it.picked)} ${esc(p.unit)}` : ''}</div>
        <div class="list">
          <button type="button" class="btn big" id="rmScan"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> ${it.picked != null ? 'Naskenovat a vydat znovu' : 'Naskenovat a vydat'}</button>
          <button type="button" class="btn secondary big" id="rmManual"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg> Vydat ručně bez skenu</button>
          ${it.picked != null ? '<button type="button" class="btn danger big" id="rmUndo"><svg class="ic" aria-hidden="true"><use href="#i-undo"/></svg> Vrátit zpět na sklad</button>' : ''}
        </div>`, { onOpen(card, close) { $('#rmScan', card).onclick = () => close('scan'); $('#rmManual', card).onclick = () => close('manual'); const u = $('#rmUndo', card); if (u) u.onclick = () => close('undo'); } });
      if (r === 'scan') pickScan(o, itemId);
      else if (r === 'manual') { if (await confirmDlg('Vydat bez skenu', 'Položka se vydá bez kontroly čárovým kódem. Zkontroluj zboží očima.', 'Pokračovat')) await pickQty(o, itemId, true); }
      else if (r === 'undo') { if (await confirmDlg('Vrátit na sklad', `${p.name}: ${fmtQty(it.picked)} ${p.unit} se vrátí na sklad a položka bude znovu k vychystání.`, 'Vrátit', true)) { await orderUnpick(o, itemId); toast('Vráceno na sklad'); render(); } }
    };

    el.innerHTML = `
      <div class="card">
        <div class="row between">
          <div><h2>${esc(o.no)} ${whBadge(o.wh)}</h2><div class="muted">${esc(o.customer || 'bez odběratele')}${o.custIco ? ' · IČO ' + esc(o.custIco) : ''} · ${fmtDate(o.ts)}${o.createdBy ? ' · zadal ' + esc(o.createdBy) : ''}</div>${o.note ? `<div style="margin-top:6px"><svg class="ic" aria-hidden="true"><use href="#i-note"/></svg> ${esc(o.note)}</div>` : ''}</div>
          <span class="badge status-${o.status}" style="font-size:14px">${statusLabel(o)}</span>
        </div>
        ${sample ? `<div class="small" style="margin-top:6px"><span class="badge neutral">${I('sample')} Vzorky</span> <span class="muted">bez cen a bez faktury</span></div>` : ''}
        ${o.status === 'ready' || o.status === 'done' ? `<div class="muted small" style="margin-top:8px">Připravil ${esc(o.preparedBy || '—')} ${o.preparedAt ? fmtDate(o.preparedAt) : ''}${o.movementId ? ' · výdejka <a href="#" id="ordMv">zobrazit</a>' : ''}${o.deliveryNo ? ' · dodací list ' + esc(o.deliveryNo) : ''}${o.invoiceNo ? ' · faktura ' + esc(o.invoiceNo) : ''}</div>` : ''}
        ${o.status === 'ready' && !sample ? `<div class="slot-line"><span class="slot-badge"><svg class="ic" aria-hidden="true"><use href="#i-pin"/></svg> ${o.slot ? esc(o.slot) : '—'}</span><span class="grow muted small">${o.slot ? `Paleta stojí na místě <strong>${esc(o.slot)}</strong> (${o.slot[0] === 'P' ? 'přední část' : 'zadní část'} skladu) a čeká na vydání.` : 'Všechna místa jsou obsazená – paleta nemá přidělené místo.'}</span><button class="btn sm secondary" id="ordSlot">Změnit místo</button><a class="btn sm secondary" href="#/sklad3d?id=${o.id}"><svg class="ic" aria-hidden="true"><use href="#i-warehouse"/></svg> Ukázat ve 3D</a></div>` : ''}
      </div>
      ${editable && o.wh !== state.wh ? `<div class="card" style="border-color:var(--primary)">Objednávka je ze skladu <strong>${whInfo(o.wh).flag} ${esc(whName(o.wh))}</strong>. Vydané zboží se odepíše z tohoto skladu, i když máš v zařízení vybraný ${esc(whName(state.wh))}.</div>` : ''}
      ${sample && (o.status === 'ready' || o.status === 'done') ? `<div class="card label-card"><div class="row between"><h2>${I('tag')} Štítek na krabici a dodací list</h2><div class="row"><a class="btn" href="#/stitek?id=${o.id}">${I('printer')} Štítek na krabici</a><a class="btn secondary" href="#/dodaci-list?id=${o.id}">${I('file')} Dodací list</a></div></div><div id="ordQr" class="sample-qr"></div><p class="muted small" style="margin:6px 0 0">QR kód na štítku obsahuje seznam všeho v krabici (EAN, množství, trvanlivost, LOT${o.qrPrices === false ? '' : ', ceny bez DPH'}). ${o.qrPrices === false ? 'Ceny v kódu nejsou (vypnuto u těchto vzorků).' : ''} Firma ho načte obyčejným fotoaparátem v mobilu.</p></div>` : ''}
      ${!sample && (o.status === 'ready' || o.status === 'done') ? `<div class="card label-card"><div class="row between"><h2><svg class="ic" aria-hidden="true"><use href="#i-tag"/></svg> Štítek, dodací list${can('invoice') ? ' a faktura' : ''}</h2><div class="row"><a class="btn" href="#/stitek?id=${o.id}"><svg class="ic" aria-hidden="true"><use href="#i-printer"/></svg> Štítek na paletu</a><a class="btn secondary" href="#/dodaci-list?id=${o.id}"><svg class="ic" aria-hidden="true"><use href="#i-file"/></svg> Dodací list</a>${can('invoice') ? `<a class="btn secondary" href="#/faktura?id=${o.id}"><svg class="ic" aria-hidden="true"><use href="#i-orders"/></svg> Faktura</a>` : ''}</div></div><svg id="ordBarcode"></svg><p class="muted small" style="margin:6px 0 0">Naskenováním štítku (<svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> nahoře) se objednávka otevře v mobilu. ${can('invoice') ? 'Dodací list a fakturu vytiskneš z počítače.' : 'Dodací list vytiskneš z počítače.'}</p></div>` : ''}
      ${unmatched.length && editable ? `<div class="card" style="border-color:var(--danger)"><strong><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> ${unmatched.length} položek není přiřazeno k produktu</strong><div class="muted small">${can('orders') ? 'Přiřaď je přes Upravit → <svg class="ic" aria-hidden="true"><use href="#i-link"/></svg>, jinak je nejde vydat.' : 'Nejde je vydat. Kancelář je musí přiřadit k produktu.'}</div></div>` : ''}
      ${short.length && editable ? `<div class="card" style="border-color:var(--warn)"><strong><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Nedostatek na skladě:</strong> ${short.map(i => esc(i.name)).join(', ')}</div>` : ''}
      <div class="pick-head"><div class="row between"><h2>Položky</h2><strong id="ordProgress"></strong></div>${editable ? '<div class="pick-bar"><i id="ordBar"></i></div><p class="muted" style="margin:8px 0 0">Ťukni na položku, naskenuj její čárový kód a potvrď množství.</p>' : ''}</div><div><div id="ordItems" class="pick-list"></div>
        ${editable ? '<button class="btn secondary" id="ordScan" style="margin-top:12px"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> Naskenovat cokoli z objednávky</button>' : ''}</div>
      <div class="sticky-actions">
        ${editable ? `<button class="btn big ok" id="ordReady" style="margin-bottom:8px"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Ukončeno – připraveno</button>` : ''}
        ${o.status === 'ready' ? `<button class="btn big" id="ordDone" style="margin-bottom:8px"><svg class="ic" aria-hidden="true"><use href="#i-truck"/></svg> ${sample ? 'Odesláno / předáno' : 'Vydáno / předáno'}</button>` : ''}
      </div>
      <div class="order-more">
        <div class="row">
          ${editable && can('orders') ? `<button class="btn secondary" id="ordEdit"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg> Upravit</button><button class="btn secondary" id="ordCancel">${sample ? 'Zrušit vzorky' : 'Zrušit obj.'}</button>` : ''}
          ${(o.status === 'done' || o.status === 'cancelled') && can('orders') ? `<button class="btn secondary" id="ordCopy">Kopírovat jako novou</button>` : ''}
          <span class="grow"></span><a class="btn secondary" href="${sample ? '#/vzorky' : '#/objednavky'}">← Zpět</a>
        </div>
      </div>`;
    draw();
    const bc = $('#ordBarcode', el); if (bc) drawBarcode(bc, o.no);
    const oq = $('#ordQr', el); if (oq) oq.innerHTML = sampleQrSvg(o);
    const mv = $('#ordMv', el); if (mv) mv.onclick = (e) => { e.preventDefault(); showMovement(o.movementId); };
    const ed = $('#ordEdit', el); if (ed) ed.onclick = async () => { await orderForm(o); render(); };
    const ordHandle = async (code, viaCam = false) => {
      const hit = lookupCode(code); const p = hit && hit.p;
      const it = p ? (o.items.find(i => i.productId === p.id && i.picked == null) || o.items.find(i => i.productId === p.id)) : null;
      await scanner.close();
      if (!it) { await wrongProductScreen(null, p, code); if (viaCam) sc.onclick(); return; }
      beep(true);
      await pickQty(o, it.id, false, hit.pack, hit);
    };
    const sc = $('#ordScan', el); if (sc) { sc.onclick = () => scanner.open('Naskenuj zboží z objednávky', (c) => ordHandle(c, true)); pageScan = (c) => ordHandle(c, false); }
    const cn = $('#ordCancel', el); if (cn) cn.onclick = async () => {
      if (picked.length && !await confirmDlg('Zrušit objednávku', `${picked.length} položek už je vydaných. Vrátí se zpět na sklad a objednávka se zruší.`, 'Vrátit a zrušit', true)) return;
      if (!picked.length && !await confirmDlg('Zrušit objednávku', 'Objednávka se označí jako zrušená.', 'Zrušit objednávku', true)) return;
      for (const it of picked) await orderUnpick(o, it.id);
      o.status = 'cancelled'; await saveOrder(o); render();
    };
    const rd = $('#ordReady', el); if (rd) rd.onclick = async () => {
      const notPicked = o.items.filter(i => i.picked == null);
      if (!picked.length) { toast('Nejdřív naskenuj a vydej položky'); return; }
      if (notPicked.length && !await confirmDlg('Ukončit objednávku', `${notPicked.length} položek není vychystaných (${notPicked.map(i => i.name).join(', ')}). Nebudou odepsány ze skladu. Ukončit i tak?`, 'Ukončit')) return;
      o.status = 'ready'; o.preparedBy = state.user; o.preparedAt = Date.now();
      if (sample) { // vzorky: krabice, bez místa pro paletu a bez faktury
        await assignDeliveryNo(o); await saveOrder(o); toast(`${o.no} připraveno – vytiskni štítek na krabici a dodací list`, 3000); render(); return;
      }
      assignPalletSlot(o);
      await assignDeliveryNo(o); await assignInvoiceNo(o);
      await saveOrder(o); toast(o.slot ? `${o.no} připraveno – paletu odlož na místo ${o.slot}` : `${o.no} připraveno – štítek, dodací list i faktura jsou k tisku`, o.slot ? 4500 : 2200); render();
    };
    const dn = $('#ordDone', el); if (dn) dn.onclick = async () => { o.status = 'done'; o.doneAt = Date.now(); await saveOrder(o); render(); };
    const sl = $('#ordSlot', el); if (sl) sl.onclick = async () => { if (await slotDialog(o)) render(); };
    const cp = $('#ordCopy', el); if (cp) cp.onclick = async () => {
      const items = o.items.map(i => { const c = { ...i, id: uid(), picked: null, pickedAt: null, pickedBy: null, weights: null, manual: false, pickedLots: null }; delete c.lot; return c; });
      const n = await orderForm({ ...o, id: uid(), no: '', ts: Date.now(), status: 'new', items, preparedBy: null, preparedAt: null, movementId: null, doneAt: null, deliveryNo: null, deliveryAt: null, invoiceNo: null, invoiceAt: null, slot: null, createdBy: state.user });
      if (n) location.hash = `#/objednavka?id=${n.id}`;
    };
  };

  /** Tisková stránka štítku na paletu (z počítače: Tisk → nálepka). */
  routes['/stitek'] = async (el, params) => {
    const o = orderById(params.get('id'));
    if (!o) { location.hash = '#/objednavky'; return; }
    setTitle(`Štítek ${o.no}`);
    const issued = o.items.filter(i => i.picked != null);
    if (isSample(o)) {
      const codes = sampleItemCodes(o); const many = codes.length > 5;
      el.innerHTML = `
      <div class="label-sheet">
        <div class="label sample-label">
          <div class="label-head"><div class="label-no">${esc(o.no)}</div><div class="label-date"><strong>VZORKY</strong><br>${fmtDate(o.preparedAt || o.ts)}</div></div>
          <div class="label-customer">${esc(o.customer || '')}</div>
          <div class="sample-qr">${sampleQrSvg(o)}</div>
          <div class="label-meta">QR kód: celý obsah krabice (mobil nebo 2D čtečka).${invoiceCfg(o.wh).name ? ' Odesílá ' + esc(invoiceCfg(o.wh).name) + '.' : ''}</div>
          <div id="lblCodes" ${many ? 'style="display:none"' : ''}><div class="label-meta"><strong>Čárové kódy položek</strong> (GS1-128, přečte každá ruční čtečka):</div>${itemCodesHtml(codes)}</div>
          <div id="lblCodesNote" class="label-meta" ${many ? '' : 'style="display:none"'}>${codes.length} položek: čárové kódy pro ruční čtečky jsou na dodacím listu.</div>
        </div>
        <label class="row small no-print" style="gap:8px;margin-top:12px"><input type="checkbox" id="lblEans" style="width:auto" ${many ? '' : 'checked'}> Čárové kódy jednotlivých položek i na štítku</label>
        <div class="row no-print" style="margin-top:10px"><button class="btn" id="lblPrint">${I('printer')} Tisknout</button><a class="btn secondary" href="#/dodaci-list?id=${o.id}">${I('file')} Dodací list</a><a class="btn secondary" href="#/objednavka?id=${o.id}">← Zpět na vzorky</a></div>
        <p class="muted small no-print">Štítek nalep na krabici. Velikost 100 × 150 mm, v dialogu tisku vyber tiskárnu štítků nebo „Uložit jako PDF“.</p>
      </div>`;
      drawItemCodes(el, codes);
      $('#lblEans', el).onchange = (e) => { $('#lblCodes', el).style.display = e.target.checked ? '' : 'none'; $('#lblCodesNote', el).style.display = e.target.checked ? 'none' : ''; };
      $('#lblPrint', el).onclick = () => window.print();
      return;
    }
    el.innerHTML = `
      <div class="label-sheet">
        <div class="label">
          <div class="label-head"><div class="label-no">${esc(o.no)}</div><div class="label-date"><strong>${whInfo(o.wh).flag} ${esc(whName(o.wh))}</strong><br>${fmtDate(o.preparedAt || o.ts)}</div></div>
          <div class="label-customer">${esc(o.customer || '')}</div>
          <svg id="lblBarcode"></svg>
          <div class="label-meta">${issued.length} položek · připravil ${esc(o.preparedBy || '—')}${o.note ? ' · ' + esc(o.note) : ''}</div>
          <ul class="label-items">${(issued.length ? issued : o.items).map(i => `<li>${fmtQty(i.picked ?? i.qty)} ${esc(i.unit)} ${esc(i.name)}</li>`).join('')}</ul>
        </div>
        <div class="row no-print" style="margin-top:14px"><button class="btn" id="lblPrint"><svg class="ic" aria-hidden="true"><use href="#i-printer"/></svg> Tisknout</button><a class="btn secondary" href="#/objednavka?id=${o.id}">← Zpět na objednávku</a></div>
        <p class="muted small no-print">Tip: v dialogu tisku vyber tiskárnu štítků nebo „Uložit jako PDF“. Velikost štítku 100 × 150 mm.</p>
      </div>`;
    drawBarcode($('#lblBarcode', el), o.no);
    $('#lblPrint', el).onclick = () => window.print();
  };

  // ---------- Místa pro připravené palety + 3D přehled pro kancelář ----------
  /** Přední část P1–P12, zadní Z1–Z15 (stejné jako v sklad3d.js). Hotová objednávka dostane první volné místo. */
  const PALLET_SLOTS = [...Array.from({ length: 12 }, (_, i) => 'P' + (i + 1)), ...Array.from({ length: 15 }, (_, i) => 'Z' + (i + 1))];
  const readyOrders = () => state.orders.filter(o => o.status === 'ready' && !isSample(o)).sort((a, b) => (a.preparedAt || a.ts) - (b.preparedAt || b.ts));
  function usedSlots(exceptId) { return new Set(readyOrders().filter(o => o.id !== exceptId && o.slot).map(o => o.slot)); }
  function assignPalletSlot(o) {
    const used = usedSlots(o.id);
    if (o.slot && PALLET_SLOTS.includes(o.slot) && !used.has(o.slot)) return o.slot;
    o.slot = PALLET_SLOTS.find(s => !used.has(s)) || null; return o.slot;
  }
  /** Připravené objednávky bez místa (nebo se zdvojeným místem) dostanou místo; uloží se jen změněné. */
  async function ensurePalletSlots() {
    const taken = new Set(); const changed = [];
    for (const o of readyOrders()) {
      if (o.slot && PALLET_SLOTS.includes(o.slot) && !taken.has(o.slot)) { taken.add(o.slot); continue; }
      const free = PALLET_SLOTS.find(s => !taken.has(s));
      if ((free || null) !== (o.slot || null)) { o.slot = free || null; changed.push(o); }
      if (free) taken.add(free);
    }
    for (const o of changed) { o.updatedAt = Date.now(); await DB.put('orders', o); }
    if (changed.length) await loadAll();
  }
  async function slotDialog(o) {
    const used = usedSlots(o.id);
    const btn = (s) => `<button type="button" class="slot-pick ${s === o.slot ? 'cur' : ''}" data-slot="${s}" ${used.has(s) ? 'disabled title="obsazeno"' : ''}>${s}</button>`;
    const r = await dialog(`
      <div class="modal-head"><strong>Místo pro paletu ${esc(o.no)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <p class="muted small" style="margin-top:0">Šedá místa jsou obsazená jinou připravenou objednávkou.</p>
      <div class="muted small">Přední část</div><div class="slot-grid">${PALLET_SLOTS.filter(s => s[0] === 'P').map(btn).join('')}</div>
      <div class="muted small" style="margin-top:10px">Zadní část</div><div class="slot-grid">${PALLET_SLOTS.filter(s => s[0] === 'Z').map(btn).join('')}</div>`, {
      onOpen(card, close) { $$('[data-slot]', card).forEach(b => b.onclick = () => close(b.dataset.slot)); }
    });
    if (!r || r === o.slot) return false;
    if (usedSlots(o.id).has(r)) { toast('Místo je mezitím obsazené'); return false; }
    o.slot = r; await saveOrder(o); toast(`${o.no} → místo ${r}`); return true;
  }

  let w3d = null, w3dMod = null, w3dSel = null;
  const agoText = (ts) => { if (!ts) return ''; const m = Math.round((Date.now() - ts) / 60000); if (m < 1) return 'právě teď'; if (m < 60) return `před ${m} min`; const h = Math.round(m / 60); if (h < 24) return `před ${h} h`; const d = Math.round(h / 24); return `před ${d} ${d === 1 ? 'dnem' : 'dny'}`; };
  routes['/sklad3d'] = async (el, params) => {
    setTitle('Sklad 3D');
    await ensurePalletSlots();
    const ready = readyOrders();
    const inFront = ready.filter(o => o.slot && o.slot[0] === 'P').length, inBack = ready.filter(o => o.slot && o.slot[0] === 'Z').length, noSlot = ready.filter(o => !o.slot);
    if (params.get('id')) w3dSel = params.get('id');
    if (w3dSel && !ready.some(o => o.id === w3dSel)) w3dSel = null;
    el.innerHTML = `
      <div class="w3d">
        <div class="w3d-stage card" id="w3dStage">
          <div class="w3d-host" id="w3dHost"><div class="w3d-loading" id="w3dLoading">Načítám 3D sklad…</div></div>
          <div class="w3d-top">
            <div class="w3d-stats">
              <span class="w3d-stat big"><b>${ready.length}</b> čeká na vydání</span>
              <span class="w3d-stat">Přední část <b>${inFront}</b>/12</span>
              <span class="w3d-stat">Zadní část <b>${inBack}</b>/15</span>
            </div>
            <div class="w3d-views">
              <button class="w3d-vbtn" data-view="all" title="Celkový pohled"><svg class="ic" aria-hidden="true"><use href="#i-warehouse"/></svg> Celkem</button>
              <button class="w3d-vbtn" data-view="front" title="Přední část">Přední</button>
              <button class="w3d-vbtn" data-view="back" title="Zadní část">Zadní</button>
              <button class="w3d-vbtn" data-view="top" title="Půdorys shora"><svg class="ic" aria-hidden="true"><use href="#i-in"/></svg> Shora</button>
              <button class="w3d-vbtn" id="w3dFull" title="Celá obrazovka"><svg class="ic" aria-hidden="true"><use href="#i-maximize"/></svg></button>
            </div>
          </div>
          <div class="w3d-tip" id="w3dTip"></div>
          <div class="w3d-legend"><span><i class="lg-pal"></i>připravená objednávka</span><span><i class="lg-slot"></i>volné místo</span><span><i class="lg-door"></i>vrata – příjem / výdej</span><span><i class="lg-off"></i>kancelář</span></div>
          <div class="w3d-help">Táhni myší = otáčení · kolečko = přiblížení · pravé tlačítko = posun · klik na paletu = detail</div>
        </div>
        <aside class="w3d-side">
          <div class="card w3d-detail" id="w3dDetail"></div>
          <div class="card">
            <div class="row between"><h2 style="margin:0">Připraveno k vydání</h2><span class="badge status-ready">${ready.length}</span></div>
            ${noSlot.length ? `<p class="pack-note" style="margin:10px 0 0"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> ${noSlot.length} ${noSlot.length === 1 ? 'objednávka nemá' : 'objednávek nemá'} místo – všech 27 míst je obsazených.</p>` : ''}
            ${ready.length ? `<div class="list w3d-list">${ready.map(o => `<div class="item clickable ${o.id === w3dSel ? 'sel' : ''}" data-oid="${o.id}">
              <span class="slot-badge">${o.slot ? esc(o.slot) : '—'}</span>
              <div class="grow"><div class="name">${esc(o.no)} ${whBadge(o.wh)}</div><div class="code">${esc(o.customer || 'bez odběratele')} · ${agoText(o.preparedAt)}</div></div></div>`).join('')}</div>`
              : '<p class="muted" style="margin-bottom:0">Žádná objednávka teď nečeká na vydání. Jakmile skladník ťukne „Ukončeno – připraveno“, paleta se tu objeví na svém místě.</p>'}
          </div>
        </aside>
      </div>`;
    const drawDetail = () => {
      const box = $('#w3dDetail', el); if (!box) return;
      const o = w3dSel && orderById(w3dSel);
      if (!o || o.status !== 'ready') { box.innerHTML = `<div class="muted small">Klikni na paletu ve 3D nebo na objednávku v seznamu.</div>`; box.classList.add('empty'); return; }
      box.classList.remove('empty');
      const items = o.items.filter(i => i.picked != null);
      box.innerHTML = `
        <div class="row between" style="align-items:flex-start"><div><div class="muted small">Místo</div><div class="w3d-slot-big">${o.slot ? esc(o.slot) : '—'}</div></div>
          <div style="text-align:right"><div class="w3d-no">${esc(o.no)}</div><div>${whBadge(o.wh)}</div></div></div>
        <div style="margin:8px 0 2px;font-weight:600">${esc(o.customer || 'bez odběratele')}</div>
        <div class="muted small">Připravil ${esc(o.preparedBy || '—')} · ${o.preparedAt ? fmtDate(o.preparedAt) : ''} · ${items.length} položek</div>
        <svg id="w3dBarcode"></svg>
        <ul class="w3d-items">${(items.length ? items : o.items).slice(0, 6).map(i => `<li><span>${esc(i.name)}</span><b>${fmtQty(i.picked ?? i.qty)} ${esc(i.unit)}</b></li>`).join('')}${o.items.length > 6 ? `<li class="muted">… a dalších ${o.items.length - 6}</li>` : ''}</ul>
        <div class="row" style="flex-wrap:wrap;gap:6px">
          <a class="btn sm" href="#/objednavka?id=${o.id}">Otevřít</a>
          <a class="btn sm secondary" href="#/stitek?id=${o.id}"><svg class="ic" aria-hidden="true"><use href="#i-printer"/></svg> Štítek</a>
          <button class="btn sm secondary" id="w3dMove"><svg class="ic" aria-hidden="true"><use href="#i-pin"/></svg> Přesunout</button>
          <button class="btn sm ok" id="w3dDone"><svg class="ic" aria-hidden="true"><use href="#i-truck"/></svg> Vydáno</button>
        </div>`;
      try { JsBarcode($('#w3dBarcode', box), o.no, { format: 'CODE128', displayValue: false, height: 46, margin: 0, width: 2, background: 'transparent', lineColor: getComputedStyle(document.body).color }); } catch (_) {}
      $('#w3dMove', box).onclick = async () => { if (await slotDialog(o)) render(); };
      $('#w3dDone', box).onclick = async () => {
        if (!await confirmDlg('Vydáno / předáno', `Paleta ${o.no} (${o.customer || 'bez odběratele'}) odjela ze skladu? Zmizí z místa ${o.slot || ''}.`, 'Vydáno')) return;
        o.status = 'done'; o.doneAt = Date.now(); await saveOrder(o); w3dSel = null; render();
      };
    };
    const selectOrder = (id, fly) => {
      w3dSel = id; $$('.w3d-list .item', el).forEach(x => x.classList.toggle('sel', x.dataset.oid === id));
      if (w3d) { w3d.select(id); if (fly && id) w3d.focusOrder(id); }
      drawDetail();
    };
    $$('.w3d-list [data-oid]', el).forEach(x => x.onclick = () => selectOrder(x.dataset.oid, true));
    drawDetail();
    // 3D scéna (Three.js) se načte až tady, aby mobil při běžné práci nic navíc nestahoval
    try {
      w3dMod = w3dMod || await import('./sklad3d.js');
      const first = !w3d;
      if (first) {
        w3d = w3dMod.createWarehouse3D({
          onPick: (id) => { const host = $('#w3dHost'); if (host && host.contains(w3d.el)) { selectOrderGlobal(id, false); } },
          onHover: (id, ev) => {
            const tip = $('#w3dTip'); if (!tip) return;
            const o = id && orderById(id);
            if (!o || !ev) { tip.classList.remove('show'); return; }
            const r = $('#w3dStage').getBoundingClientRect();
            tip.innerHTML = `<b>${esc(o.slot || '')} · ${esc(o.no)}</b><br>${esc(o.customer || 'bez odběratele')}<br><span class="muted">${o.items.filter(i => i.picked != null).length} položek · ${agoText(o.preparedAt)}</span>`;
            tip.style.left = (ev.clientX - r.left + 14) + 'px'; tip.style.top = (ev.clientY - r.top + 14) + 'px'; tip.classList.add('show');
          },
        });
      }
      selectOrderGlobal = (id, fly) => selectOrder(id, fly);
      const ld = $('#w3dLoading', el); if (ld) ld.remove();
      $('#w3dHost', el).appendChild(w3d.el); w3d.start();
      w3d.setPallets(ready.filter(o => o.slot).map(o => ({ id: o.id, slot: o.slot, no: o.no, customer: o.customer, wh: o.wh, flag: whInfo(o.wh).flag, count: o.items.filter(i => i.picked != null).length || o.items.length, when: o.preparedAt ? new Date(o.preparedAt).toLocaleDateString('cs-CZ') : '', instant: first })));
      w3d.select(w3dSel);
      if (params.get('id') && w3dSel) { setTimeout(() => w3d.focusOrder(w3dSel), first ? 300 : 0); history.replaceState(null, '', '#/sklad3d'); }
      $$('[data-view]', el).forEach(b => b.onclick = () => w3d.view(b.dataset.view));
      $('#w3dFull', el).onclick = () => { const st = $('#w3dStage', el); if (document.fullscreenElement) document.exitFullscreen(); else if (st.requestFullscreen) st.requestFullscreen(); };
    } catch (err) {
      console.error(err);
      $('#w3dHost', el).innerHTML = `<div class="w3d-loading">3D zobrazení se nepodařilo spustit (${esc(err.message || String(err))}). Zkus jiný prohlížeč (Chrome, Edge) nebo zapni hardwarovou akceleraci.</div>`;
    }
  };
  let selectOrderGlobal = () => {};

  // ---------- Faktura ke každé připravené objednávce ----------
  /** Číslo faktury se přidělí při „Ukončeno – připraveno“; každý sklad má vlastní řadu (FA-CZ-…, FA-SK-…). */
  async function assignInvoiceNo(o) {
    if (o.invoiceNo) return;
    const key = `invoiceSeq_${o.wh}`; const seq = (state.settings[key] || 0) + 1; await setSetting(key, seq);
    o.invoiceNo = `FA-${o.wh}-${new Date().getFullYear()}-${String(seq).padStart(4, '0')}`; o.invoiceAt = Date.now();
  }
  /** Řádky faktury: vydané množství × cena bez DPH v měně skladu, DPH podle produktu nebo výchozí sazby. */
  function invoiceLines(o) {
    const cfg = invoiceCfg(o.wh); const defVat = cfg.vat === '' || cfg.vat == null ? 0 : Number(cfg.vat);
    const picked = o.items.filter(i => i.picked != null && i.picked > 0);
    return (picked.length ? picked : o.items.filter(i => i.productId)).map(i => {
      const p = productById(i.productId); const qty = i.picked ?? i.qty; const price = priceOf(p, o.wh);
      const vat = p && p.vat != null ? Number(p.vat) : defVat;
      const net = price == null ? null : round2(qty * price); const vatAmt = net == null ? null : round2(net * vat / 100);
      return { name: i.name, code: i.code, unit: i.unit, qty, price, vat, net, vatAmt, gross: net == null ? null : round2(net + vatAmt), weights: i.weights };
    });
  }
  async function billingDialog(o) {
    const r = await dialog(`
      <div class="modal-head"><strong>Údaje odběratele na faktuře</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <form>
        <div class="field"><label>Název / jméno</label><input name="customer" value="${esc(o.customer || '')}" required></div>
        <div class="field"><label>Adresa</label><input name="custAddress" value="${esc(o.custAddress || '')}"></div>
        <div class="grid2"><div class="field"><label>IČO</label><input name="custIco" value="${esc(o.custIco || '')}"></div><div class="field"><label>DIČ / IČ DPH</label><input name="custDic" value="${esc(o.custDic || '')}"></div></div>
        <div class="field"><label>Text na faktuře (volitelné)</label><input name="invoiceNote" value="${esc(o.invoiceNote || '')}" placeholder="např. číslo vaší objednávky"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn secondary" data-close>Zrušit</button><button type="submit" class="btn">Uložit</button></div>
      </form>`);
    if (!r) return false;
    Object.assign(o, { customer: r.customer.trim(), custAddress: r.custAddress.trim(), custIco: r.custIco.trim(), custDic: r.custDic.trim(), invoiceNote: r.invoiceNote.trim() });
    await saveOrder(o); return true;
  }
  routes['/faktura'] = async (el, params) => {
    const o = orderById(params.get('id'));
    if (!o) { location.hash = '#/objednavky'; return; }
    if (isSample(o)) { location.replace(`#/objednavka?id=${o.id}`); return; } // vzorky se nefakturují
    if (!o.invoiceNo && (o.status === 'ready' || o.status === 'done')) { await assignInvoiceNo(o); await saveOrder(o); }
    setTitle(`Faktura ${o.invoiceNo || o.no}`);
    const cfg = invoiceCfg(o.wh); const wh = o.wh; const cur = curOf(wh);
    const lines = invoiceLines(o);
    const issue = dayStr(o.invoiceAt || o.preparedAt || Date.now());
    const due = addDays(issue, Number(cfg.dueDays) > 0 ? Number(cfg.dueDays) : 14);
    const vs = (o.invoiceNo || o.no).replace(/\D/g, '');
    const byVat = {}; lines.forEach(l => { if (l.net == null) return; const k = String(l.vat); byVat[k] = byVat[k] || { vat: l.vat, net: 0, vatAmt: 0 }; byVat[k].net = round2(byVat[k].net + l.net); byVat[k].vatAmt = round2(byVat[k].vatAmt + l.vatAmt); });
    const totalNet = round2(Object.values(byVat).reduce((s, x) => s + x.net, 0)), totalVat = round2(Object.values(byVat).reduce((s, x) => s + x.vatAmt, 0));
    const missing = lines.filter(l => l.price == null);
    const money = (n) => fmtMoney(n, wh);
    const total = round2(totalNet + totalVat);
    // QR platba: CZ sklad → QR Platba (SPD), SK sklad → PAY by square. Při chybějících cenách by částka nebyla správná → QR se nevytvoří.
    const iban = PayQR.resolveIban(cfg, wh);
    const qr = missing.length ? { error: 'QR platba se nevytvořila, protože některé položky nemají cenu.' }
      : PayQR.build({ wh, iban, bic: cfg.bic, amount: total, currency: cur, vs, due, msg: `Faktura ${o.invoiceNo || o.no}`, name: cfg.name, invoiceId: o.invoiceNo || o.no });
    el.innerHTML = `
      ${qr.error ? `<div class="card no-print" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> ${esc(qr.error)}</div>` : ''}
      ${!cfg.name ? `<div class="card no-print" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Chybí údaje dodavatele (název, adresa, IČO…). Doplň je v <a href="#/nastaveni">Nastavení → Fakturace</a> pro ${esc(whName(wh))}.</div>` : ''}
      ${missing.length ? `<div class="card no-print" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Bez ceny v ${esc(cur)}: ${missing.map(l => esc(l.name)).join(', ')}. Cenu bez DPH doplň v kartě produktu a fakturu znovu otevři.</div>` : ''}
      ${o.status !== 'ready' && o.status !== 'done' ? '<div class="card no-print" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Objednávka ještě není připravená – toto je jen náhled, faktura dostane číslo při „Ukončeno – připraveno“.</div>' : ''}
      <div class="invoice">
        <div class="inv-head">
          <div><div class="inv-title">FAKTURA</div><div class="inv-no">${esc(o.invoiceNo || 'náhled')}</div><div class="small">${whInfo(wh).flag} ${esc(whName(wh))} · objednávka ${esc(o.no)}</div></div>
          <table class="inv-meta"><tr><td>Datum vystavení</td><td>${fmtDay(issue)}</td></tr><tr><td>Datum plnění</td><td>${fmtDay(issue)}</td></tr><tr><td>Datum splatnosti</td><td><strong>${fmtDay(due)}</strong></td></tr><tr><td>Variabilní symbol</td><td>${esc(vs)}</td></tr>${cfg.bank ? `<tr><td>Účet</td><td>${esc(cfg.bank)}</td></tr>` : ''}</table>
        </div>
        <div class="inv-parties">
          <div class="inv-party"><div class="inv-lbl">Dodavatel</div><strong>${esc(cfg.name || '—')}</strong><div>${esc(cfg.address || '').replace(/\n/g, '<br>')}</div>${cfg.ico ? `<div>IČO: ${esc(cfg.ico)}</div>` : ''}${cfg.dic ? `<div>DIČ / IČ DPH: ${esc(cfg.dic)}</div>` : ''}</div>
          <div class="inv-party"><div class="inv-lbl">Odběratel</div><strong>${esc(o.customer || '—')}</strong><div>${esc(o.custAddress || '')}</div>${o.custIco ? `<div>IČO: ${esc(o.custIco)}</div>` : ''}${o.custDic ? `<div>DIČ / IČ DPH: ${esc(o.custDic)}</div>` : ''}</div>
        </div>
        <table class="inv-table">
          <tr><th>Položka</th><th class="num">Množství</th><th class="num">Cena / j. bez DPH</th><th class="num">DPH</th><th class="num">Bez DPH</th><th class="num">S DPH</th></tr>
          ${lines.map(l => `<tr><td>${esc(l.name)}<div class="small muted">${esc(l.code || '')}${l.weights && l.weights.length > 1 ? ' · ' + l.weights.map(fmtQty).join(' + ') + ' ' + esc(l.unit) : ''}</div></td><td class="num">${fmtQty(l.qty)} ${esc(l.unit)}</td><td class="num">${l.price == null ? '—' : money(l.price)}</td><td class="num">${fmtQty(l.vat)} %</td><td class="num">${l.net == null ? '—' : money(l.net)}</td><td class="num">${l.gross == null ? '—' : money(l.gross)}</td></tr>`).join('')}
        </table>
        <div class="inv-totals">
          <table>
            ${Object.values(byVat).sort((a, b) => a.vat - b.vat).map(x => `<tr><td>Základ DPH ${fmtQty(x.vat)} %</td><td class="num">${money(x.net)}</td><td>DPH ${fmtQty(x.vat)} %</td><td class="num">${money(x.vatAmt)}</td></tr>`).join('')}
            <tr><td>Celkem bez DPH</td><td class="num">${money(totalNet)}</td><td>DPH celkem</td><td class="num">${money(totalVat)}</td></tr>
            <tr class="inv-sum"><td colspan="3">Celkem k úhradě</td><td class="num">${money(total)}</td></tr>
          </table>
        </div>
        ${qr.svg ? `<div class="inv-pay">
          <div class="inv-qr"><div class="inv-qr-code">${qr.svg}</div><div class="inv-qr-lbl">${esc(qr.label)}</div></div>
          <table class="inv-meta"><tr><td>Částka k úhradě</td><td><strong>${money(total)}</strong></td></tr><tr><td>IBAN</td><td>${esc(PayQR.fmtIban(qr.iban))}</td></tr>${cfg.bic ? `<tr><td>BIC / SWIFT</td><td>${esc(cfg.bic.toUpperCase())}</td></tr>` : ''}<tr><td>Variabilní symbol</td><td>${esc(vs)}</td></tr><tr><td>Splatnost</td><td>${fmtDay(due)}</td></tr>
            <tr><td colspan="2" class="small" style="white-space:normal;color:#444;padding-top:4px">${wh === 'SK' ? 'Zaplaťte naskenovaním QR kódu v mobilnej aplikácii svojej banky.' : 'Zaplaťte naskenováním QR kódu v mobilní aplikaci své banky.'}</td></tr></table>
        </div>` : ''}
        ${o.invoiceNote ? `<div class="inv-note">${esc(o.invoiceNote)}</div>` : ''}
        <div class="inv-foot">${esc(cfg.footer || '')}${o.preparedBy ? `<div class="small muted">Vystavil: ${esc(o.preparedBy)}${o.preparedAt ? ' · ' + fmtDate(o.preparedAt) : ''}</div>` : ''}</div>
      </div>
      <div class="row no-print" style="margin-top:14px"><button class="btn" id="invPrint"><svg class="ic" aria-hidden="true"><use href="#i-printer"/></svg> Tisknout / uložit PDF</button><button class="btn secondary" id="invBilling"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg> Údaje odběratele</button><a class="btn secondary" href="#/objednavka?id=${o.id}">← Zpět na objednávku</a></div>
      <p class="muted small no-print">Ceny bez DPH jsou z karty produktu (${cur === 'EUR' ? 'cena v €' : 'cena v Kč'}), sazba DPH z produktu nebo výchozí z Nastavení → Fakturace.</p>`;
    $('#invPrint', el).onclick = () => window.print();
    $('#invBilling', el).onclick = async () => { if (await billingDialog(o)) render(); };
  };

  // ---------- Dodací list ke každé připravené objednávce ----------
  /** Číslo dodacího listu se přidělí při „Ukončeno – připraveno“; každý sklad má vlastní řadu (DL-CZ-…, DL-SK-…). */
  async function assignDeliveryNo(o) {
    if (o.deliveryNo) return;
    const key = `deliverySeq_${o.wh}`; const seq = (state.settings[key] || 0) + 1; await setSetting(key, seq);
    o.deliveryNo = `DL-${o.wh}-${new Date().getFullYear()}-${String(seq).padStart(4, '0')}`; o.deliveryAt = Date.now();
  }
  /** Řádky dodacího listu: vydané množství, váhy kusů a skutečně vydané šarže (z výdejky objednávky). */
  function deliveryLines(o) {
    const m = o.movementId ? state.movements.find(x => x.id === o.movementId) : null;
    const picked = o.items.filter(i => i.picked != null && i.picked > 0);
    return (picked.length ? picked : o.items).map(i => {
      const p = i.productId ? productById(i.productId) : null;
      const line = m && m.items.find(l => l.orderItemId === i.id);
      const lots = {};
      (line && line.batches || []).forEach(b => { const k = (b.useBy || '') + '|' + (b.lotNo || ''); lots[k] = lots[k] || { useBy: b.useBy || null, lotNo: b.lotNo || null, qty: 0 }; lots[k].qty = round3(lots[k].qty + b.qty); });
      let lotList = Object.values(lots).filter(l => l.useBy || l.lotNo);
      if (!lotList.length && i.pickedLots && i.pickedLots.some(Boolean)) lotList = i.pickedLots.filter(Boolean).map(u => ({ useBy: u, lotNo: null, qty: null }));
      const multi = lotList.length > 1;
      return { productId: i.productId || null, name: i.name, code: i.code || (p && p.code) || '', unit: i.unit, qty: i.picked ?? i.qty, kg: lineKg(i.unit, i.picked ?? i.qty, p), ordered: i.qty, picked: i.picked != null, weights: i.weights,
        lots: lotList.map(l => ({ ...l, qty: multi ? l.qty : null })) };
    });
  }
  /** Hmotnost řádku v kg: kg/g přímo, jinak množství × „Hmotnost 1 ks“ z karty produktu (když je vyplněná). */
  function lineKg(unit, qty, p) {
    const q = Number(qty || 0);
    if (unit === 'kg') return q; if (unit === 'g') return q / 1000;
    return p && Number(p.weight) > 0 ? q * Number(p.weight) : null;
  }
  routes['/dodaci-list'] = async (el, params) => {
    const o = orderById(params.get('id'));
    if (!o) { location.hash = '#/objednavky'; return; }
    if (!o.deliveryNo && (o.status === 'ready' || o.status === 'done')) { await assignDeliveryNo(o); await saveOrder(o); }
    setTitle(`Dodací list ${o.deliveryNo || o.no}`);
    const cfg = invoiceCfg(o.wh); const wh = o.wh; const sample = isSample(o);
    const docWord = sample ? 'vzorky' : 'objednávka';
    const lines = deliveryLines(o);
    const issue = dayStr(o.deliveryAt || o.preparedAt || Date.now());
    const kg = round3(lines.reduce((s, l) => s + (l.kg || 0), 0)); const kgAll = lines.every(l => l.kg != null);
    const pcs = round3(lines.filter(l => !['kg', 'g'].includes(l.unit)).reduce((s, l) => s + Number(l.qty || 0), 0));
    const notAll = o.items.filter(i => i.picked == null || (i.picked < i.qty));
    const missingDl = o.items.some(i => i.picked != null) ? o.items.filter(i => i.picked == null || i.picked === 0) : [];
    el.innerHTML = `
      ${!cfg.name ? `<div class="card no-print" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Chybí údaje dodavatele (název, adresa, IČO…). Doplň je v <a href="#/nastaveni">Nastavení → Fakturace</a> pro ${esc(whName(wh))}.</div>` : ''}
      ${o.status !== 'ready' && o.status !== 'done' ? '<div class="card no-print" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> ' + (sample ? 'Vzorky ještě nejsou připravené' : 'Objednávka ještě není připravená') + ' – toto je jen náhled, dodací list dostane číslo při „Ukončeno – připraveno“.</div>' : ''}
      <div class="invoice dl">
        <div class="inv-head">
          <div><div class="inv-title">DODACÍ LIST${sample ? ' – VZORKY' : ''}</div><div class="inv-no">${esc(o.deliveryNo || 'náhled')}</div><div class="small">${whInfo(wh).flag} ${esc(whName(wh))} · ${docWord} ${esc(o.no)}</div><div class="dl-code"><svg id="dlBarcode"></svg></div></div>
          <table class="inv-meta"><tr><td>Datum vystavení</td><td>${fmtDay(issue)}</td></tr><tr><td>Datum dodání</td><td>${fmtDay(issue)}</td></tr><tr><td>${sample ? 'Vzorky' : 'Objednávka'}</td><td>${esc(o.no)}</td></tr>${sample ? '<tr><td colspan="2" class="small">Vzorky zdarma, bez fakturace.</td></tr>' : ''}${o.invoiceNo ? `<tr><td>Faktura</td><td>${esc(o.invoiceNo)}</td></tr>` : ''}${o.invoiceNote ? `<tr><td>Vaše objednávka</td><td>${esc(o.invoiceNote)}</td></tr>` : ''}</table>
        </div>
        <div class="inv-parties">
          <div class="inv-party"><div class="inv-lbl">Dodavatel</div><strong>${esc(cfg.name || '—')}</strong><div>${esc(cfg.address || '').replace(/\n/g, '<br>')}</div>${cfg.ico ? `<div>IČO: ${esc(cfg.ico)}</div>` : ''}${cfg.dic ? `<div>DIČ / IČ DPH: ${esc(cfg.dic)}</div>` : ''}</div>
          <div class="inv-party"><div class="inv-lbl">${sample ? 'Příjemce vzorků' : 'Odběratel / místo dodání'}</div><strong>${esc(o.customer || '—')}</strong><div>${esc(o.custAddress || '')}</div>${o.custIco ? `<div>IČO: ${esc(o.custIco)}</div>` : ''}${o.custDic ? `<div>DIČ / IČ DPH: ${esc(o.custDic)}</div>` : ''}</div>
        </div>
        <table class="inv-table">
          <tr><th class="num">#</th><th>Položka</th><th>Šarže / trvanlivost</th><th class="num">Dodáno</th></tr>
          ${lines.map((l, n) => `<tr><td class="num">${n + 1}</td><td>${esc(l.name)}<div class="small muted">${esc(l.code)}${l.weights && l.weights.length > 1 ? ' · váhy kusů: ' + l.weights.map(fmtQty).join(' + ') + ' ' + esc(l.unit) : ''}</div></td>
            <td class="small">${l.lots.length ? l.lots.map(x => [x.lotNo ? 'LOT ' + esc(x.lotNo) : '', x.useBy ? 'spotřebujte do ' + fmtDay(x.useBy) : '', x.qty != null ? '(' + fmtQty(x.qty) + ' ' + esc(l.unit) + ')' : ''].filter(Boolean).join(' · ')).join('<br>') : '<span class="muted">—</span>'}</td>
            <td class="num"><strong>${fmtQty(l.qty)} ${esc(l.unit)}</strong>${l.picked && l.qty !== l.ordered ? `<div class="small muted">obj. ${fmtQty(l.ordered)}</div>` : ''}</td></tr>`).join('')}
        </table>
        ${missingDl.length ? `<div class="small" style="margin-top:6px">Nedodáno: ${missingDl.map(i => `${esc(i.name)} (obj. ${fmtQty(i.qty)} ${esc(i.unit)})`).join(', ')}</div>` : ''}
        <div class="inv-totals"><table>
          <tr><td>Počet položek</td><td class="num">${lines.length}</td></tr>
          ${pcs ? `<tr><td>Celkem kusů / balení</td><td class="num">${fmtQty(pcs)}</td></tr>` : ''}
          ${kg ? `<tr><td>${kgAll ? 'Celková hmotnost' : 'Hmotnost (jen položky se známou váhou)'}</td><td class="num">${fmtQty(kg)} kg</td></tr>` : ''}
        </table></div>
        <div class="dl-sign">
          <div><div class="inv-lbl">Předal (dodavatel)</div><div class="dl-name">${esc(o.preparedBy || '')}</div><div class="dl-line">Datum a podpis</div></div>
          <div><div class="inv-lbl">Převzal (odběratel)</div><div class="dl-name">&nbsp;</div><div class="dl-line">Jméno, datum, podpis a razítko</div></div>
        </div>
        ${sample ? `<div class="dl-qr"><div class="sample-qr">${sampleQrSvg(o)}</div><div class="small">Obsah zásilky je i v tomto QR kódu (stejný je na krabici). Načte ho mobil nebo 2D čtečka. Pro běžné ruční čtečky jsou níže čárové kódy GS1-128 každé položky.</div></div><div class="dl-codes">${itemCodesHtml(sampleItemCodes(o))}</div>` : ''}
        <div class="inv-foot">Zboží převzato v pořádku, v uvedeném množství a bez viditelného poškození.${o.preparedBy ? `<div class="small muted">Vychystal: ${esc(o.preparedBy)}${o.preparedAt ? ' · ' + fmtDate(o.preparedAt) : ''}</div>` : ''}</div>
      </div>
      <div class="row no-print" style="margin-top:14px"><button class="btn" id="dlPrint"><svg class="ic" aria-hidden="true"><use href="#i-printer"/></svg> Tisknout / uložit PDF</button><button class="btn secondary" id="dlBilling"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg> Údaje odběratele</button><a class="btn secondary" href="#/objednavka?id=${o.id}">← Zpět na ${sample ? 'vzorky' : 'objednávku'}</a></div>
      <p class="muted small no-print">Dodací list je bez cen. Vytiskni ho 2× – jeden podepsaný zůstává u vás, druhý dostane odběratel.${notAll.length && (o.status === 'ready' || o.status === 'done') ? ` Pozor: některé položky nebyly dodány v plném objednaném množství.` : ''}</p>`;
    drawBarcode($('#dlBarcode', el), o.no);
    if (sample) drawItemCodes(el, sampleItemCodes(o));
    $('#dlPrint', el).onclick = () => window.print();
    $('#dlBilling', el).onclick = async () => { if (await billingDialog(o)) render(); };
  };

  // ---------- Mapa skladu: sekce podle druhů sýrů (ne přesná místa) ----------
  // Fyzicky jeden sklad (CZ) se dvěma řadami regálů. Na konci obou řad je oblast SK = zboží skladu SK v aplikaci.
  // Uloženo v nastavení 'skladMapa': { sections: [{ id, row, label, items }], assign: { productId: sectionId } }.
  const MAP_ROWS = [{ id: 'A', name: 'Levá řada' }, { id: 'B', name: 'Pravá řada' }];
  const MAP_DEFAULT = { sections: [
    { id: 'A1', row: 'A', label: 'A1', items: 'cheddar V, feta, LSM, halloumi' },
    { id: 'A2', row: 'A', label: 'A2', items: 'Amsterdam, Basirone, Welcome plátky, Remberter, Oveja Curado 1,5 kg, Maasdam, Primadone' },
    { id: 'A3', row: 'A', label: 'A3', items: 'Landan (druhy), Primadonna' },
    { id: 'A4', row: 'A', label: 'A4', items: 'Grana Padano, Parmigiano Reggiano, Gran Spicco, mascarpone, Blu di Capra, Granello, Itálie' },
    { id: 'A5', row: 'A', label: 'A5', items: 'těstoviny, gouda' },
    { id: 'B1', row: 'B', label: 'B1', items: 'cheddar V, feta, LSM, halloumi' },
    { id: 'B2', row: 'B', label: 'B2', items: 'Alpheaner, raclette, emmental, swiss, gruyère, comté, kostičky, Medusa' },
    { id: 'B3', row: 'B', label: 'B3', items: 'cheddar 200 g, borůvky, plátky Pastor, papaya, kozí válce, ovčí válce' },
    { id: 'B4', row: 'B', label: 'B4', items: 'válečky Soignon, pyramida Soignon, máslo, válec, popel válec, gorgonzola, Gormas' },
    { id: 'B5', row: 'B', label: 'B5', items: "Le Rustique, St. Benoit, Saint Agur, Saint André, Leffond, P'tit, Roculons, Fourme d'Ambert, Chavroux, Richmonts, Bresse Bleu, Le Gourmand" }
  ], assign: {} };
  const SK_ZONE = 'SK';
  const skladMapa = () => { const m = state.settings.skladMapa; return m && Array.isArray(m.sections) ? m : MAP_DEFAULT; };
  async function saveMapa(m) { await setSetting('skladMapa', JSON.parse(JSON.stringify(m))); }
  const mapSection = (id) => skladMapa().sections.find(s => s.id === id) || null;
  /** Sekce produktu: zboží skladu SK leží v oblasti SK, zboží CZ podle přiřazení. */
  function sectionOf(p, wh) {
    if (!p) return null;
    if (wh === 'SK') return { id: SK_ZONE, label: 'SK', items: 'Slovensko' };
    const id = skladMapa().assign[p.id]; return id ? mapSection(id) : null;
  }
  const mapNorm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const MAP_STOP = new Set(['druhy', 'platky', 'valec', 'valce', 'valecky', 'kozi', 'ovci', 'saint', 'pyramida', 'popel']);
  /** Jak dobře sedí jedno slovo ze sekce (např. „Grana Padano“) na název produktu. 0 = vůbec. */
  function kwScore(kw, name) {
    const kt = mapNorm(kw).split(' ').filter(Boolean), nt = mapNorm(name).split(' ').filter(Boolean);
    if (!kt.length || !nt.length) return 0;
    const ck = kt.join(''), cn = nt.join('');
    const tokOk = (t) => nt.some(n => (t.length >= 4 ? n.startsWith(t) : n === t));
    if ((ck.length >= 5 && cn.includes(ck)) || kt.every(tokOk)) return ck.length * 2;
    let best = 0; kt.forEach(t => { if (t.length >= 5 && !MAP_STOP.has(t) && tokOk(t)) best = Math.max(best, t.length); });
    return best;
  }
  /** Návrh sekce pro produkt podle názvu. */
  function suggestSection(p) {
    let best = null;
    skladMapa().sections.forEach(s => String(s.items || '').split(',').forEach(kw => {
      const sc = kwScore(kw, p.name); if (sc && (!best || sc > best.score)) best = { id: s.id, score: sc, kw: kw.trim() };
    }));
    return best;
  }
  function secBadge(sec, { none = 'bez sekce' } = {}) {
    return sec ? `<span class="sec-badge${sec.id === SK_ZONE ? ' sk' : ''}">${I('pin')}Sekce ${esc(sec.label)}</span>` : `<span class="sec-badge none">${I('pin')}${esc(none)}</span>`;
  }
  /** Rychlé přiřazení sekce (Admin a kancelář). Vrací true, když se něco změnilo. */
  async function sectionAssignDialog(p) {
    const m = JSON.parse(JSON.stringify(skladMapa())); const cur = m.assign[p.id] || ''; const sug = suggestSection(p);
    const r = await dialog(`
      <div class="modal-head"><strong>Sekce pro ${esc(p.name)}</strong><button class="iconbtn" data-close>${I('x')}</button></div>
      <p class="muted small" style="margin-top:0">Kde ve skladu CZ toto zboží leží. ${sug ? `Podle názvu navrhuji <strong>${esc(mapSection(sug.id).label)}</strong> (shoda „${esc(sug.kw)}“, zeleně orámovaná).` : 'Podle názvu nic nenavrhuji.'}</p>
      <div class="sec-pick">${MAP_ROWS.map(row => `<div><div class="muted small">${esc(row.name)}</div>${m.sections.filter(s => s.row === row.id).map(s => `<button type="button" class="btn ${s.id === cur ? '' : 'secondary'} ${sug && sug.id === s.id && s.id !== cur ? 'sec-sug' : ''}" data-sec="${s.id}"><strong>${esc(s.label)}</strong><small>${esc(s.items)}</small></button>`).join('')}</div>`).join('')}</div>
      <div class="row" style="justify-content:flex-end;margin-top:12px">${cur ? `<button type="button" class="btn danger" data-sec="">Odebrat ze sekce</button>` : ''}<button class="btn secondary" data-close>Zavřít</button></div>`, {
      onOpen(card, close) { $$('[data-sec]', card).forEach(b => b.onclick = () => close({ sec: b.dataset.sec })); }
    });
    if (!r || r.sec === undefined) return false;
    if (r.sec) m.assign[p.id] = r.sec; else delete m.assign[p.id];
    await saveMapa(m); toast(r.sec ? `${p.name} → sekce ${mapSection(r.sec).label}` : 'Odebráno ze sekce'); return true;
  }
  async function sectionEditDialog(sec, rowId) {
    const m = JSON.parse(JSON.stringify(skladMapa()));
    const r = await dialog(`
      <div class="modal-head"><strong>${sec ? 'Upravit sekci ' + esc(sec.label) : 'Nová sekce – ' + esc((MAP_ROWS.find(x => x.id === rowId) || {}).name || '')}</strong><button class="iconbtn" data-close>${I('x')}</button></div>
      <form>
        <div class="field"><label>Označení (krátce, např. A6)</label><input name="label" required maxlength="6" value="${esc(sec ? sec.label : rowId + (m.sections.filter(s => s.row === rowId).length + 1))}"></div>
        <div class="field"><label>Co tam leží (oddělit čárkou)</label><textarea name="items" rows="4">${esc(sec ? sec.items : '')}</textarea></div>
        <p class="muted small">Podle těchto slov aplikace navrhuje, které produkty do sekce patří.</p>
        <div class="row" style="justify-content:space-between">${sec ? '<button type="button" class="btn danger" id="secDel">Smazat sekci</button>' : '<span></span>'}<span class="row"><button type="button" class="btn secondary" data-close>Zrušit</button><button class="btn">Uložit</button></span></div>
      </form>`, { onOpen(card, close) { const d = $('#secDel', card); if (d) d.onclick = () => close({ del: true }); } });
    if (!r) return false;
    if (r.del) {
      const n = Object.values(m.assign).filter(x => x === sec.id).length;
      if (!await confirmDlg('Smazat sekci', `Sekce ${sec.label} se smaže${n ? ` a ${n} produktů bude bez sekce` : ''}.`, 'Smazat', true)) return false;
      m.sections = m.sections.filter(s => s.id !== sec.id); Object.keys(m.assign).forEach(k => { if (m.assign[k] === sec.id) delete m.assign[k]; });
    } else if (sec) { const s = m.sections.find(x => x.id === sec.id); s.label = r.label.trim() || s.label; s.items = r.items.trim(); }
    else m.sections.push({ id: 'S' + uid().slice(0, 8), row: rowId, label: r.label.trim(), items: r.items.trim() });
    await saveMapa(m); return true;
  }
  /** Hromadný návrh: nepřiřazené produkty → sekce podle názvu. Uloží jen to, co Admin nechá zaškrtnuté. */
  async function sectionSuggestDialog() {
    const m = JSON.parse(JSON.stringify(skladMapa()));
    const rows = state.products.filter(p => !m.assign[p.id]).map(p => ({ p, s: suggestSection(p) })).sort((a, b) => (b.s ? 1 : 0) - (a.s ? 1 : 0) || a.p.name.localeCompare(b.p.name, 'cs'));
    const opts = (sel) => `<option value="">— bez sekce —</option>${m.sections.map(s => `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}`;
    const r = await dialog(`
      <div class="modal-head"><strong>Navrhnout sekce podle názvů</strong><button class="iconbtn" data-close>${I('x')}</button></div>
      <p class="muted small" style="margin-top:0">${rows.filter(x => x.s).length} z ${rows.length} produktů bez sekce má návrh. Zkontroluj, případně změň sekci, a ulož. Produkty bez návrhu zůstanou bez sekce, pokud jim sekci nevybereš.</p>
      ${rows.length ? `<div class="list sug-list">${rows.map(({ p, s }) => `<label class="item sug-row"><input type="checkbox" data-ok="${p.id}" ${s ? 'checked' : ''}><div class="grow"><div class="name">${esc(p.name)}</div><div class="small muted">${s ? `shoda „${esc(s.kw)}“` : 'bez návrhu'}</div></div><select data-sel="${p.id}">${opts(s ? s.id : '')}</select></label>`).join('')}</div>` : '<div class="empty">Všechny produkty už sekci mají.</div>'}
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn secondary" data-close>Zrušit</button>${rows.length ? '<button class="btn" id="sugSave">Uložit přiřazení</button>' : ''}</div>`, {
      onOpen(card, close) {
        $$('[data-sel]', card).forEach(s => s.onchange = () => { $(`[data-ok="${s.dataset.sel}"]`, card).checked = !!s.value; });
        const b = $('#sugSave', card); if (b) b.onclick = () => { const out = {}; $$('[data-ok]', card).forEach(c => { const v = $(`[data-sel="${c.dataset.ok}"]`, card).value; if (c.checked && v) out[c.dataset.ok] = v; }); close({ out }); };
      }
    });
    if (!r || !r.out) return false;
    const n = Object.keys(r.out).length; if (!n) return false;
    Object.assign(m.assign, r.out); await saveMapa(m); toast(`Přiřazeno ${n} produktů`); return true;
  }

  let mapQ = '';
  routes['/mapa'] = async (el) => {
    setTitle('Mapa skladu');
    const edit = can('sections');
    const m = skladMapa();
    const inSec = (id) => state.products.filter(p => m.assign[p.id] === id);
    const skList = () => state.products.filter(p => stockOf(p, 'SK') > 0);
    const unassigned = state.products.filter(p => !m.assign[p.id]);
    const q = mapNorm(mapQ);
    const hits = q ? state.products.filter(p => mapNorm(p.name).includes(q) || String(p.code).includes(mapQ.trim())) : [];
    const hitSecs = new Set(); hits.forEach(p => { if (m.assign[p.id]) hitSecs.add(m.assign[p.id]); if (stockOf(p, 'SK') > 0) hitSecs.add(SK_ZONE); });
    // když produkt nemá sekci, zvýrazni aspoň sekci, kam podle názvu patří, a sekce, jejichž popis hledané slovo obsahuje
    if (q) m.sections.forEach(s => { if (mapNorm(s.items).includes(q)) hitSecs.add(s.id); });
    const cls = (id) => (q ? (hitSecs.has(id) ? ' hit' : ' dim') : '');
    const secCell = (s) => { const n = inSec(s.id).length; return `<button type="button" class="smap-sec${cls(s.id)}" data-secopen="${s.id}"><span class="smap-lbl">${esc(s.label)}</span><span class="smap-items">${esc(s.items || 'prázdná sekce')}</span><span class="smap-n">${n ? n + ' ' + (n === 1 ? 'produkt' : n < 5 ? 'produkty' : 'produktů') : 'zatím bez produktů'}</span></button>`; };
    el.innerHTML = `
      <div class="card smap-head">
        <div class="field" style="margin:0"><label>Kde najdu…</label><input id="mapQ" type="search" placeholder="Napiš název sýra, např. gouda" value="${esc(mapQ)}" autocomplete="off"></div>
        ${q ? `<div class="smap-res">${hits.length ? hits.slice(0, 12).map(p => { const s = m.assign[p.id] ? mapSection(m.assign[p.id]) : null; const sk = stockOf(p, 'SK') > 0; const sug = !s ? suggestSection(p) : null;
            return `<div class="item clickable" data-pgo="${p.id}"><div class="grow"><div class="name">${esc(p.name)}</div><div class="small muted">${s ? '' : sug ? `bez sekce, podle názvu asi ${esc(mapSection(sug.id).label)}` : 'bez sekce'}</div></div>${s ? secBadge(s) : ''}${sk ? secBadge({ id: SK_ZONE, label: 'SK' }) : ''}</div>`; }).join('') : '<div class="muted small">Žádný produkt tohoto názvu.</div>'}</div>` : ''}
      </div>
      <div class="smap card">
        <div class="smap-end">Konec skladu</div>
        <div class="smap-grid">
          ${MAP_ROWS.map(row => `<div class="smap-row">
            <div class="smap-rowname">${esc(row.name)}</div>
            <button type="button" class="smap-sec smap-sk${cls(SK_ZONE)}" data-secopen="${SK_ZONE}"><span class="smap-lbl">SK</span><span class="smap-items">Slovensko – zboží skladu SK</span><span class="smap-n">${skList().length} produktů skladem</span></button>
            ${m.sections.filter(s => s.row === row.id).map(secCell).join('')}
            ${edit ? `<button type="button" class="btn sm secondary smap-add" data-secadd="${row.id}">${I('plus')} Přidat sekci</button>` : ''}
          </div>`).join('<div class="smap-aisle" aria-hidden="true"><span>ulička</span></div>')}
        </div>
      </div>
      ${edit ? `<div class="card">
        <h2>${I('pin')} Přiřazení produktů</h2>
        <p class="muted small" style="margin-top:0">Sekci má ${state.products.length - unassigned.length} z ${state.products.length} produktů. Zboží skladu SK se ukazuje v oblasti SK samo.</p>
        <div class="row"><button class="btn" id="mapSug" ${unassigned.length ? '' : 'disabled'}>${I('sparkles')} Navrhnout sekce podle názvů${unassigned.length ? ` (${unassigned.length} bez sekce)` : ''}</button></div>
      </div>` : '<p class="muted small">Sekce a přiřazení produktů mění kancelář nebo Admin.</p>'}`;
    const qi = $('#mapQ', el); let t;
    qi.oninput = () => { clearTimeout(t); t = setTimeout(async () => { mapQ = qi.value; await render(); const n = $('#mapQ'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }, 250); };
    $$('[data-pgo]', el).forEach(d => d.onclick = () => location.hash = `#/produkt?id=${d.dataset.pgo}`);
    $$('[data-secadd]', el).forEach(b => b.onclick = async () => { if (await sectionEditDialog(null, b.dataset.secadd)) render(); });
    const sg = $('#mapSug', el); if (sg) sg.onclick = async () => { if (await sectionSuggestDialog()) render(); };
    $$('[data-secopen]', el).forEach(b => b.onclick = async () => { if (await sectionOpenDialog(b.dataset.secopen)) render(); });
  };
  /** Detail sekce: co v ní leží a kolik je skladem. */
  async function sectionOpenDialog(id) {
    const edit = can('sections'); const m = skladMapa();
    const sk = id === SK_ZONE; const s = sk ? { id, label: 'SK', items: 'Slovensko – zboží skladu SK' } : mapSection(id); if (!s) return false;
    const wh = sk ? 'SK' : 'CZ';
    const list = (sk ? state.products.filter(p => stockOf(p, 'SK') > 0) : state.products.filter(p => m.assign[p.id] === id)).sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    const sug = !sk && edit ? state.products.filter(p => !m.assign[p.id]).filter(p => { const x = suggestSection(p); return x && x.id === id; }) : [];
    let changed = false;
    const r = await dialog(`
      <div class="modal-head"><strong>Sekce ${esc(s.label)}</strong><button class="iconbtn" data-close>${I('x')}</button></div>
      <p class="sec-items">${esc(s.items || '')}</p>
      ${list.length ? `<div class="list" style="max-height:48vh;overflow:auto">${list.map(p => `<div class="item"><div class="grow clickable" data-pgo="${p.id}"><div class="name">${esc(p.name)}</div><div class="code mono">${esc(p.code)}</div></div><div class="num"><strong>${fmtQty(stockOf(p, wh))}</strong> <span class="small muted">${esc(p.unit)} ${wh}</span></div>${edit && !sk ? `<button class="iconbtn" data-unas="${p.id}" title="Odebrat ze sekce">${I('x')}</button>` : ''}</div>`).join('')}</div>`
        : `<div class="empty small">${sk ? 'Ve skladu SK teď nic není.' : 'Do sekce zatím není přiřazený žádný produkt.'}</div>`}
      ${sug.length ? `<div class="card" style="margin-top:10px"><strong>Podle názvu sem asi patří</strong><div class="list">${sug.map(p => `<div class="item"><div class="grow">${esc(p.name)}</div><button class="btn sm" data-as="${p.id}">Přiřadit</button></div>`).join('')}</div></div>` : ''}
      <div class="row" style="justify-content:flex-end;margin-top:12px">
        ${edit && !sk ? `<button type="button" class="btn secondary" id="secAddP">${I('plus')} Přidat produkt</button><button type="button" class="btn secondary" id="secEdit">${I('edit')} Upravit sekci</button>` : ''}
        <button class="btn" data-close>Zavřít</button></div>`, {
      onOpen(card, close) {
        $$('[data-pgo]', card).forEach(d => d.onclick = () => { close(null); location.hash = `#/produkt?id=${d.dataset.pgo}`; });
        $$('[data-unas]', card).forEach(b => b.onclick = () => close({ unas: b.dataset.unas }));
        $$('[data-as]', card).forEach(b => b.onclick = () => close({ as: b.dataset.as }));
        const a = $('#secAddP', card); if (a) a.onclick = () => close({ add: true });
        const e = $('#secEdit', card); if (e) e.onclick = () => close({ edit: true });
      }
    });
    if (!r) return changed;
    const mm = JSON.parse(JSON.stringify(skladMapa()));
    if (r.unas) { delete mm.assign[r.unas]; await saveMapa(mm); }
    else if (r.as) { mm.assign[r.as] = id; await saveMapa(mm); }
    else if (r.add) { const p = await pickProduct(); if (p) { mm.assign[p.id] = id; await saveMapa(mm); toast(`${p.name} → sekce ${s.label}`); } }
    else if (r.edit) { await sectionEditDialog(s); return true; }
    return (await sectionOpenDialog(id)) || true; // znovu otevřít s aktuálním obsahem
  }

  // ---------- Návod (krátký návod pro všechny přímo v aplikaci) ----------
  const GUIDE = [
    { id: 'objednavka', icon: 'orders', who: 'Kancelář', title: 'Zadat objednávku', go: ['#/objednavky', 'Otevřít Objednávky'], steps: [
      'Otevři <b>Objednávky</b> a klikni na <b>Nová objednávka</b>.',
      'Vyber <b>sklad</b> (CZ nebo SK) a napiš <b>odběratele</b>.',
      'Do pole <b>Text objednávky</b> vlož text z e-mailu, každou položku na nový řádek, a klikni na <b>Rozpoznat položky</b>.',
      'Zkontroluj položky a množství. Řádek, který není zboží, smaž košem. Červené <b>nenalezeno</b> přiřaď tlačítkem s řetízkem.',
      'Klikni na <b>Uložit objednávku</b>. Sklad ji hned uvidí v mobilu.'] },
    { id: 'vychystani', icon: 'scan', who: 'Sklad', title: 'Vychystat objednávku', go: ['#/objednavky', 'Otevřít Objednávky'], steps: [
      'V <b>Objednávkách</b> ťukni na objednávku.',
      'Ťukni na položku. Zapne se kamera, namiř ji na čárový kód zboží.',
      'Kód sedí: potvrď množství tlačítkem <b>OK</b>. Položka zezelená a zboží se odepíše ze skladu.',
      'Obrazovka zčervená: bereš jiné zboží. Vrať ho na místo a potvrď.',
      'Zboží na kila: zvaž každý kus a zapiš váhu, součet spočítá aplikace.',
      'Když máš všechno, ťukni na zelené <b>Ukončeno – připraveno</b>.'] },
    { id: 'vzorky', icon: 'sample', who: 'Kancelář a sklad', title: 'Poslat vzorky firmě', go: ['#/vzorky', 'Otevřít Vzorky'], steps: [
      'Kancelář otevře <b>Vzorky</b> a klikne na <b>Nové vzorky</b>.',
      'Vybere <b>firmu</b> z adresáře (stačí začít psát název) a přidá produkty stejně jako u objednávky, i s trvanlivostí.',
      'Sklad vzorky vychystá v mobilu úplně stejně jako objednávku: ťuknout, naskenovat, u zboží na kila zvážit kusy.',
      'Po <b>Ukončeno – připraveno</b> se vytiskne <b>Štítek na krabici</b> a <b>Dodací list</b>. Vzorky nemají cenu ani fakturu.',
      'Na štítku je <b>QR kód</b> se seznamem všeho v krabici (EAN, počet, trvanlivost, LOT a cena bez DPH). Firma ho načte fotoaparátem v mobilu nebo 2D čtečkou.',
      'Pod QR kódem jsou <b>čárové kódy jednotlivých položek</b> (GS1-128: EAN, trvanlivost, počet nebo váha, LOT). Ty přečte i obyčejná ruční čtečka. Při víc než 5 položkách jsou na dodacím listu.',
      'Když krabice odejde, ťukni na <b>Odesláno / předáno</b>.'] },
    { id: 'firmy', icon: 'building', who: 'Kancelář', title: 'Adresář firem', go: ['#/firmy', 'Otevřít Adresář firem'], steps: [
      'V menu otevři <b>Adresář firem</b>. Firmy z dřívějších objednávek načteš tlačítkem <b>Načíst do adresáře</b>.',
      '<b>Nová firma</b>: název, adresa, IČO, DIČ, kontakt a poznámka. Úprava nebo smazání: klikni na firmu.',
      'V <b>Nové objednávce</b> a u <b>Vzorků</b> začni psát název firmy a vyber ji. Fakturační údaje se doplní samy.',
      'Firma, kterou napíšeš do objednávky poprvé, se do adresáře přidá sama.'] },
    { id: 'paleta', icon: 'truck', who: 'Sklad a kancelář', title: 'Hotová paleta: štítek, místo, odvoz', go: ['#/sklad3d', 'Otevřít Sklad 3D'], steps: [
      'Po ukončení dostane objednávka <b>místo pro paletu</b> (P1–P12 vpředu, Z1–Z15 vzadu). Postav paletu přesně tam.',
      'Kancelář v objednávce vytiskne <b>Štítek na paletu</b>, <b>Dodací list</b> a <b>Fakturu</b>.',
      'Kde která paleta stojí, ukáže <b>Sklad 3D</b>.',
      'Když paleta odjede, ťukni v objednávce na <b>Vydáno / předáno</b>. Místo se uvolní.'] },
    { id: 'mapa', icon: 'pin', who: 'Všichni', title: 'Mapa skladu: kde co leží', go: ['#/mapa', 'Otevřít Mapu skladu'], steps: [
      'V menu otevři <b>Mapa skladu</b>. Vidíš dvě řady regálů a v nich sekce <b>A1–A5</b> (levá řada) a <b>B1–B5</b> (pravá řada). U každé jsou napsané sýry, které tam leží.',
      'Na konci obou řad je oblast <b>SK</b>: tam leží zboží slovenského skladu.',
      'Do pole <b>Kde najdu…</b> napiš název sýra. Sekce, kde leží, se zvýrazní.',
      'Ťukni na sekci a uvidíš, které produkty v ní jsou a kolik jich je skladem.',
      'Při vychystávání a příjmu je u každé položky napsané <b>Sekce A4</b> a podobně. Tam jdi.',
      'Kancelář a Admin: tlačítkem <b>Navrhnout sekce podle názvů</b> přiřadíš produkty hromadně, jednotlivě v sekci přes <b>Přidat produkt</b> nebo v kartě produktu přes <b>Změnit</b>. Text sekce upravíš přes <b>Upravit sekci</b>.'] },
    { id: 'prijem', icon: 'in', who: 'Sklad', title: 'Přijmout zboží', go: ['#/prijem', 'Otevřít Příjem'], steps: [
      'Otevři <b>Příjem</b> a zkontroluj nahoře sklad (CZ nebo SK).',
      'Ťukni na <b>Skenuj přijímané zboží</b> a naskenuj zboží nebo etiketu kartonu.',
      'Zadej počet a datum <b>Spotřebujte do</b>: stačí napsat čísla, třeba <b>15.3.27</b> nebo <b>150327</b>, nebo ťuknout na kalendář. Pod políčkem uvidíš celé datum a za kolik dní to je. Z etikety dodavatele se vyplní samo.',
      'Rozbité nebo zkažené kusy zapiš tlačítkem <b>Zapsat poškozené / zkažené z této dodávky</b>.',
      'Nakonec <b>Přijmout a uložit doklad</b>. Zboží přibude na skladě.'] },
    { id: 'palety', icon: 'package', who: 'Kancelář a sklad', title: 'Slepý příjem palety', go: ['#/palety', 'Otevřít Slepý příjem palet'], steps: [
      'Kancelář zadá ve <b>Slepém příjmu palet</b>, co má na paletě být a kolik.',
      'Skladník vidí jen zboží, ne počet. Ťukne na paletu a naskenuje <b>každý karton jednou</b>.',
      'Po <b>To je vše</b> aplikace ukáže, jestli počet sedí, chybí nebo přebývá.',
      'Co nesedí, přepočítej. Pak <b>Naskladnit</b>.'] },
    { id: 'skody', icon: 'alert', who: 'Sklad', title: 'Zapsat škodu', go: ['#/skody', 'Otevřít Škody'], steps: [
      'Otevři <b>Škody</b> a ťukni na <b>Naskenovat poškozené zboží</b>.',
      'Vyber důvod: rozbité, shnilé, prošlé nebo jiné.',
      'Napiš počet, případně přidej fotku a poznámku.',
      '<b>Zapsat do škod</b>. Zboží se hned odepíše ze skladu.'] },
    { id: 'inventura', icon: 'list', who: 'Sklad', title: 'Inventura a přesun mezi sklady', go: ['#/inventura', 'Otevřít Inventuru'], steps: [
      '<b>Inventura:</b> ťukni na <b>Skenovat a počítat</b> a skenuj zboží přímo u regálu. Každý sken je jeden kus, nebo zadej počet ručně.',
      'Rozdíl proti evidenci vidíš hned. Až máš spočítáno, ťukni na <b>Uzavřít inventuru a srovnat stavy</b>.',
      '<b>Přesun CZ ↔ SK:</b> otevři Přesun, zkontroluj směr, naskenuj zboží, zadej počet a ulož.'] },
    { id: 'pomoc', icon: 'help', who: 'Všichni', title: 'Když něco nejde', steps: [
      '<b>Kód nejde přečíst:</b> zapni v kameře svítilnu nebo napiš číslo kódu ručně pod kamerou.',
      '<b>Špatně vydané množství:</b> u položky ťukni na tři tečky a vyber <b>Naskenovat a vydat znovu</b> nebo <b>Vrátit zpět na sklad</b>.',
      '<b>Nahoře je modrá lišta „nová verze“:</b> ťukni na <b>Načíst</b>. Data zůstanou.',
      '<b>Písmo je malé:</b> Nastavení → Vzhled → Velikost písma.',
      '<b>Pracuješ v jiném skladu:</b> přepni CZ / SK tlačítkem nahoře.',
      '<b>Nevíš si rady:</b> nic nemaž a zavolej Mikelovi. Všechno jde opravit.'] }
  ];
  routes['/navod'] = async (el, params) => {
    setTitle('Návod');
    const open = params.get('t');
    el.innerHTML = `
      <div class="guide">
        <p class="guide-lead">Krátký návod na to, co se v aplikaci dělá nejčastěji. Vyber, co potřebuješ.</p>
        ${GUIDE.map(g => `<details class="card guide-item" ${open === g.id ? 'open' : ''}>
          <summary><span class="tile-ic">${I(g.icon)}</span><span class="guide-tx"><strong>${g.title}</strong><small>${g.who}</small></span></summary>
          <ol class="guide-steps">${g.steps.map(s => `<li>${s}</li>`).join('')}</ol>
          ${g.go ? `<a class="btn secondary" href="${g.go[0]}">${g.go[1]} →</a>` : ''}
        </details>`).join('')}
      </div>`;
    // otevřená je vždy jen jedna kapitola, ať je obrazovka přehledná
    $$('.guide-item', el).forEach(d => d.addEventListener('toggle', () => { if (d.open) $$('.guide-item', el).forEach(o => { if (o !== d) o.open = false; }); }));
  };

  // ---------- Historie ----------
  let histFilter = 'all', histWh = 'all';
  routes['/historie'] = async (el) => {
    setTitle('Historie');
    const list = state.movements.filter(m => (histFilter === 'all' || m.type === histFilter) && (histWh === 'all' || m.wh === histWh || m.whTo === histWh));
    el.innerHTML = `
      <div class="chips">${[['all', 'Vše'], ['receipt', 'Příjmy'], ['issue', 'Výdeje'], ['transfer', 'Přesuny'], ['inventory', 'Inventury'], ['adjust', 'Korekce'], ['damage', 'Škody']].map(([k, l]) => `<span class="chip ${histFilter === k ? 'active' : ''}" data-f="${k}">${l}</span>`).join('')}
        <span class="grow"></span>${[['all', 'Oba sklady'], ...WAREHOUSES.map(w => [w.id, `${w.flag} ${w.id}`])].map(([k, l]) => `<span class="chip ${histWh === k ? 'active' : ''}" data-wh="${k}">${l}</span>`).join('')}</div>
      ${list.length ? `<div class="table-wrap card" style="padding:0"><table>
        <tr><th>Datum</th><th>Doklad</th><th>Typ</th><th>Sklad</th><th>Partner / pozn.</th><th class="num">Položek</th><th class="num">Množství</th></tr>
        ${list.map(m => `<tr class="clickable" data-mid="${m.id}"><td class="small">${fmtDate(m.ts)}</td><td class="mono small">${esc(m.docNo)}</td><td><span class="badge ${TYPE_BADGE[m.type]}">${TYPE_LABEL[m.type]}</span></td><td>${whBadge(m.wh)}${m.whTo ? ' → ' + whBadge(m.whTo) : ''}</td><td class="small">${esc([m.partner, m.note].filter(Boolean).join(' · ') || '—')}</td><td class="num">${m.items.length}</td><td class="num">${fmtQty(m.items.reduce((s, i) => s + Math.abs(i.diff), 0))}</td></tr>`).join('')}
      </table></div>` : '<div class="empty"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-history"/></svg></div>Žádné doklady.</div>'}`;
    $$('.chip[data-f]', el).forEach(c => c.onclick = () => { histFilter = c.dataset.f; render(); });
    $$('.chip[data-wh]', el).forEach(c => c.onclick = () => { histWh = c.dataset.wh; render(); });
    $$('[data-mid]', el).forEach(tr => tr.onclick = () => showMovement(tr.dataset.mid));
  };

  async function showMovement(id) {
    const m = state.movements.find(x => x.id === id); if (!m) return;
    await dialog(`
      <div class="modal-head"><strong><span class="badge ${TYPE_BADGE[m.type]}">${TYPE_LABEL[m.type]}</span> ${esc(m.docNo)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
      <div class="muted small">${whInfo(m.wh).flag} ${esc(whName(m.wh))}${m.whTo ? ` → ${whInfo(m.whTo).flag} ${esc(whName(m.whTo))}` : ''} · ${fmtDate(m.ts)}${m.partner ? ' · ' + esc(m.partner) : ''}${m.note ? ' · ' + esc(m.note) : ''}${m.by ? ' · ' + esc(m.by) : ''}</div>
      <div class="table-wrap" style="margin-top:10px"><table>
        <tr><th>Produkt</th><th class="num">Před</th><th class="num">Změna</th><th class="num">Po</th></tr>
        ${m.items.map(i => `<tr><td><div>${esc(i.name)}</div><div class="muted mono small">${esc(i.code)}</div>${lineInfo(i) ? `<div class="muted small">${esc(lineInfo(i))}</div>` : ''}</td><td class="num">${fmtQty(i.before)}</td><td class="num ${i.diff >= 0 ? 'diff-pos' : 'diff-neg'}">${i.diff >= 0 ? '+' : ''}${fmtQty(i.diff)} ${esc(i.unit || '')}</td><td class="num">${fmtQty(i.after)}</td></tr>`).join('')}
      </table></div>
      ${m.type === 'damage' ? `<div class="dmg-detail">${m.items.map((i, idx) => `<div class="dmg-line">${reasonBadge(i.reason)} <strong>${esc(i.name)}</strong>${i.note ? ` · <svg class="ic" aria-hidden="true"><use href="#i-note"/></svg> ${esc(i.note)}` : ''}${i.photoId ? `<div><img class="dmg-photo" data-photo="${esc(i.photoId)}" data-idx="${idx}" alt="načítám fotku…"></div>` : ''}</div>`).join('')}
        ${m.receiptDocNo ? `<p class="small muted">Poškozeno při příjmu <a href="#" id="mvRcpt">${esc(m.receiptDocNo)}</a>${m.partner ? ' · dodavatel ' + esc(m.partner) : ''}</p>` : ''}</div>` : ''}
      ${(() => { const d = m.type === 'receipt' && state.movements.find(x => x.receiptId === m.id); return d ? `<p class="small"><span class="badge danger"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Škoda</span> Z této dodávky odepsáno jako poškozené: <a href="#" id="mvDmg" data-id="${d.id}">${esc(d.docNo)}</a></p>` : ''; })()}
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn secondary" id="mvCsv"><svg class="ic" aria-hidden="true"><use href="#i-in"/></svg> CSV</button><button class="btn" data-close>Zavřít</button></div>`, {
      onOpen(card, close) {
        $$('[data-photo]', card).forEach(async img => { const src = await loadPhoto(img.dataset.photo); if (src) { img.src = src; img.onclick = () => showPhoto(src, m.items[img.dataset.idx].name); } else img.alt = 'fotka není k dispozici'; });
        const rc = $('#mvRcpt', card); if (rc) rc.onclick = (e) => { e.preventDefault(); close(null); showMovement(m.receiptId); };
        const dl = $('#mvDmg', card); if (dl) dl.onclick = (e) => { e.preventDefault(); close(null); showMovement(dl.dataset.id); };
        $('#mvCsv', card).onclick = () => downloadText(`${m.docNo}.csv`, toCsv([['Doklad', 'Datum', 'Typ', 'Sklad', 'Do skladu', 'Kód', 'Produkt', 'Jednotka', 'Před', 'Změna', 'Po'], ...m.items.map(i => [m.docNo, fmtDate(m.ts), TYPE_LABEL[m.type], m.wh || '', m.whTo || '', i.code, i.name, i.unit || '', i.before, i.diff, i.after])]));
      }
    });
  }

  // ---------- Export / import ----------
  function toCsv(rows) { return '﻿' + rows.map(r => r.map(v => { const s = String(v ?? ''); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(';')).join('\r\n'); }
  function downloadText(name, text, mime = 'text/plain') {
    const blob = new Blob([text], { type: mime + ';charset=utf-8' }); const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    text = text.replace(/^﻿/, '');
    const sep = (text.split('\n')[0].match(/;/g) || []).length >= (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === sep) { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(x => x.trim()));
  }

  routes['/nastaveni'] = async (el) => {
    setTitle('Nastavení');
    const theme = document.documentElement.dataset.theme || 'auto';
    const cfg = DB.config() || DB.defaultConfig || {};
    const size = document.documentElement.dataset.size || 'normal';
    const dbCard = `      <div class="card"><h2>Společná databáze (Supabase)</h2>
        <p class="muted small">Propojí kancelář (PC) a sklad (mobily): objednávky a stavy se sdílí živě. ${DB.mode === 'remote' ? `<span class="badge ok">připojeno</span> ${state.user ? 'jako ' + esc(state.user) : ''}` : '<span class="badge neutral">jen toto zařízení</span>'}</p>
        ${DB.mode === 'remote' ? `<div class="row">${can('admin') ? '<button class="btn secondary" id="sbUpload">Nahrát lokální data do databáze</button>' : ''}<button class="btn secondary" id="sbLogout">Odhlásit</button>${can('admin') ? '<button class="btn secondary" id="sbOff">Odpojit</button>' : ''}</div>`
          : `<p class="small">Toto zařízení teď pracuje jen samo pro sebe: objednávky z kanceláře se sem nedostanou a stavy se nesdílí. Klepni na Připojit a přihlas se svým účtem.</p>
          <div class="row"><button class="btn" id="sbConnect"><svg class="ic" aria-hidden="true"><use href="#i-link"/></svg> Připojit ke společné databázi</button></div>`}
        ${DB.mode === 'remote' && !can('admin') ? '' : `<details class="field" style="margin-top:10px"><summary class="small">Vlastní projekt Supabase (pokročilé)</summary>
          <p class="muted small" style="margin-top:8px">Návod je v souboru <span class="mono">supabase/NAVOD.md</span>.</p>
          <div class="grid2">
            <div class="field"><label>Project URL</label><input id="sbUrl" value="${esc(cfg.url || '')}" placeholder="https://xxxx.supabase.co"></div>
            <div class="field"><label>anon public key</label><input id="sbKey" value="${esc(cfg.key || '')}" placeholder="eyJ…"></div>
          </div>
          <div class="row"><button class="btn secondary" id="sbSave">Uložit a připojit</button></div>
        </details>`}
      </div>`;
    const roleCard = DB.mode !== 'remote' ? '' : state.rolesOff
      ? `<div class="card" style="border-color:var(--warn)"><h2>${I('alert')} Role nejsou zapnuté</h2><p class="small">V databázi zatím chybí role (Sklad, Kancelář, Admin), takže všechny účty mohou všechno. Zapne je Admin jednorázovým spuštěním souboru <span class="mono">supabase/roles.sql</span> v Supabase (SQL Editor).</p></div>`
      : `<div class="card"><h2>${I('user')} Můj účet</h2><p class="small" style="margin:0">Přihlášen(a) jako <strong>${esc(state.email || state.user || '')}</strong> · role <span class="badge neutral">${esc(ROLES[state.role] || state.role)}</span></p>
        ${state.role === 'sklad' ? '<p class="muted small">Role Sklad: příjem, výdej, vychystávání objednávek, inventura, přesun a škody. Ceny, produkty, kódy EAN, objednávky a fakturaci spravuje kancelář.</p>' : ''}
        <div class="row" style="margin-top:8px"><button class="btn secondary" id="sbLogout2">Odhlásit</button></div></div>`;
    const usersCard = DB.mode === 'remote' && !state.rolesOff && can('admin') ? `<div class="card" id="usersCard"><h2>${I('user')} Uživatelé a role</h2>
        <p class="muted small" style="margin-top:0"><strong>Sklad</strong> – příjem, výdej, vychystávání, inventura, přesun, škody; nevidí ceny, nezakládá produkty, EAN ani objednávky, nemění fakturaci.<br>
        <strong>Kancelář</strong> – navíc objednávky, avíza palet, produkty, EAN, ceny, fakturace a export dat.<br>
        <strong>Admin</strong> – úplně vše včetně uživatelů, obnovy zálohy a mazání dat. Účet <strong>bez role</strong> nevidí nic.</p>
        <div id="usersList" class="muted small">Načítám…</div>
        <h3 style="margin-top:16px">Nový účet</h3>
        <form id="userNew" class="grid2" autocomplete="off">
          <div class="field"><label>E-mail (přihlašovací jméno)</label><input name="email" type="email" required placeholder="tomas@imco.cz" autocomplete="off"></div>
          <div class="field"><label>Heslo (aspoň 6 znaků)</label><input name="password" type="text" required minlength="6" autocomplete="new-password"></div>
          <div class="field"><label>Role</label><select name="role"><option value="sklad">Sklad</option><option value="office">Kancelář</option></select></div>
          <div class="field" style="align-self:end"><button class="btn" type="submit">${I('plus')} Založit účet</button></div>
        </form>
        <p class="muted small">E-mail nemusí být skutečný (např. tomas@imco.cz), slouží jen k přihlášení. Heslo předej člověku osobně.</p></div>` : '';
    el.innerHTML = `
      ${DB.mode === 'remote' ? '' : dbCard}
      ${roleCard}
      ${usersCard}
      <div class="card"><h2>Sklad tohoto zařízení</h2>
        <p class="muted small">Každý sklad má vlastní stavy, šarže, inventuru i číselnou řadu dokladů. Zboží mezi nimi přesuneš přes <a href="#/presun">Přesun CZ ↔ SK</a>. Objednávka má svůj sklad určený při zadání.</p>
        <div class="field"><label>Sklad, ve kterém toto zařízení pracuje</label><select id="setWh">${WAREHOUSES.map(w => `<option value="${w.id}" ${w.id === state.wh ? 'selected' : ''}>${w.flag} ${esc(w.name)}</option>`).join('')}</select></div>
      </div>
      <div class="card"><h2>Vzhled</h2>
        <div class="grid2">
          <div class="field"><label>Velikost písma</label><select id="setSize"><option value="normal" ${size === 'normal' ? 'selected' : ''}>Běžná</option><option value="big" ${size === 'big' ? 'selected' : ''}>Větší</option><option value="xl" ${size === 'xl' ? 'selected' : ''}>Největší</option></select></div>
          <div class="field"><label>Barvy</label><select id="setTheme"><option value="auto" ${theme === 'auto' ? 'selected' : ''}>Podle systému</option><option value="light" ${theme === 'light' ? 'selected' : ''}>Světlé</option><option value="dark" ${theme === 'dark' ? 'selected' : ''}>Tmavé</option></select></div>
        </div>
      </div>
      <div class="card"><h2>Aktualizace aplikace</h2>
        <p class="muted">Aplikace si novou verzi stahuje sama při otevření. Tlačítkem ji vynutíš hned.</p>
        <div class="row"><button class="btn secondary" id="updCheck">${I('refresh')} Zkontrolovat aktualizaci</button><span class="muted">verze ${APP_VERSION}</span></div>
      </div>
      <details class="adv" id="advSet"><summary>${I('settings')}<span><strong>Pokročilé nastavení</strong><small>${can('invoice') ? 'Fakturační údaje, čtečka, hromadný import, záloha, databáze.' : 'Čtečka čárových kódů, databáze.'} Běžně není potřeba měnit.</small></span></summary>
      ${DB.mode === 'remote' ? dbCard : ''}
      ${can('invoice') ? `<div class="card"><h2>Fakturace</h2>
        <p class="muted small">Ke každé objednávce se po „Ukončeno – připraveno“ vystaví faktura (číslo FA-CZ-… nebo FA-SK-… podle skladu). Tady vyplň údaje dodavatele; ceny bez DPH a sazbu DPH má každý produkt ve své kartě.</p>
        ${WAREHOUSES.map(w => { const c = invoiceCfg(w.id); return `<details ${w.id === state.wh ? 'open' : ''} style="margin-bottom:10px"><summary><strong>${w.flag} ${esc(w.name)}</strong> – faktury v ${esc(c.currency || w.currency)}</summary>
          <div class="grid2" style="margin-top:8px">
            <div class="field"><label>Název firmy (dodavatel)</label><input data-inv="${w.id}.name" value="${esc(c.name || '')}"></div>
            <div class="field"><label>Měna faktur</label><select data-inv="${w.id}.currency">${['CZK', 'EUR'].map(x => `<option ${(c.currency || w.currency) === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
            <div class="field"><label>Adresa</label><input data-inv="${w.id}.address" value="${esc(c.address || '')}" placeholder="Ulice 1, 110 00 Praha"></div>
            <div class="field"><label>IČO</label><input data-inv="${w.id}.ico" value="${esc(c.ico || '')}"></div>
            <div class="field"><label>DIČ / IČ DPH</label><input data-inv="${w.id}.dic" value="${esc(c.dic || '')}"></div>
            <div class="field"><label>Bankovní účet (jak se tiskne na fakturu)</label><input data-inv="${w.id}.bank" value="${esc(c.bank || '')}" placeholder="${w.id === 'SK' ? 'např. 1234567890/1100' : 'např. 123456789/0800'}"></div>
            <div class="field"><label>IBAN – pro ${w.id === 'SK' ? 'PAY by square' : 'QR Platbu'} na faktuře</label><input data-inv="${w.id}.iban" value="${esc(c.iban || '')}" placeholder="${w.id === 'SK' ? 'SK.. .... .... .... .... ....' : 'CZ.. .... .... .... .... ....'}" autocapitalize="characters"><div class="small" data-ibanhint="${w.id}"></div></div>
            <div class="field"><label>BIC / SWIFT (nepovinné)</label><input data-inv="${w.id}.bic" value="${esc(c.bic || '')}" placeholder="např. ${w.id === 'SK' ? 'TATRSKBX' : 'GIBACZPX'}" autocapitalize="characters"></div>
            <div class="field"><label>Výchozí DPH (%) – když ji produkt nemá</label><input data-inv="${w.id}.vat" type="number" step="any" min="0" max="100" value="${esc(c.vat ?? '')}" placeholder="0"></div>
            <div class="field"><label>Splatnost (dní)</label><input data-inv="${w.id}.dueDays" type="number" min="0" value="${esc(c.dueDays ?? 14)}"></div>
            <div class="field"><label>Text na konci faktury</label><input data-inv="${w.id}.footer" value="${esc(c.footer || '')}" placeholder="např. Děkujeme za objednávku."></div>
          </div></details>`; }).join('')}
        <div class="row"><button class="btn" id="invSave">Uložit fakturační údaje</button></div>
      </div>` : ''}
      <div class="card"><h2>Čtečka čárových kódů</h2>
        <p class="muted small" style="margin-top:0"><svg class="ic" aria-hidden="true"><use href="#i-camera"/></svg> <strong>Kamera</strong> čte EAN i dlouhé kódy GS1-128 z kartonů a palet. Z etikety se načte zboží, trvanlivost (15/17), šarže (10), váha (310x) a počet balení na paletě (37). U kódu na kartonu namiř tak, aby byl celý kód v rámečku; ve tmě zapni <svg class="ic" aria-hidden="true"><use href="#i-torch"/></svg>.<br>
        <svg class="ic" aria-hidden="true"><use href="#i-plug"/></svg> <strong>Externí čtečka</strong> (USB nebo Bluetooth, režim klávesnice) funguje bez nastavení: naskenuj kdekoli v aplikaci a kód jde tam, kam by šel sken z kamery. Doporučené nastavení čtečky: rozložení klávesnice US, za kódem Enter, FNC1 posílat jako GS (Ctrl+]).</p>
        ${can('shared') ? `<div class="field" style="max-width:260px"><label>Výchozí množství při skenu</label><input id="setDefQty" type="number" step="any" min="0" value="${esc(state.settings.defaultQty || 1)}"></div>` : ''}
        <div class="row"><input id="scanTest" placeholder="Vyzkoušej: naskenuj sem kód čtečkou" autocomplete="off" class="grow"><button class="btn secondary" id="scanTestBtn">Rozbor</button></div>
        <div id="scanTestOut" class="small mono" style="margin-top:8px;white-space:pre-wrap"></div>
      </div>
      ${can('products') ? `<div class="card"><h2>Produkty – hromadně</h2>
        <p class="muted small">CSV se sloupci: <span class="mono">kod;nazev;jednotka;kategorie;minimum;umisteni;dodavatel;cena;cena_eur;dph;stav_cz;stav_sk;baleni</span> (balení = <span class="mono">kód=kusů</span>, více oddělených mezerou) (první řádek hlavička, oddělovač ; nebo ,). Existující kódy se aktualizují, nové se založí; stavy se nastaví jen novým produktům (sloupec <span class="mono">stav</span> = sklad, ve kterém právě pracuješ).</p>
        <div class="row"><button class="btn secondary" id="csvExport"><svg class="ic" aria-hidden="true"><use href="#i-in"/></svg> Export produktů (CSV)</button><button class="btn secondary" id="csvImport"><svg class="ic" aria-hidden="true"><use href="#i-out"/></svg> Import produktů (CSV)</button><button class="btn secondary" id="csvTemplate">Vzor CSV</button></div>
      </div>` : ''}
      ${can('shared') ? `<div class="card"><h2>Záloha dat</h2>
        <p class="muted small">Data jsou uložená jen v tomto prohlížeči/zařízení. Pravidelně si udělej zálohu, nebo ji použij k přenosu mezi mobilem a počítačem.</p>
        <div class="row"><button class="btn" id="bkExport"><svg class="ic" aria-hidden="true"><use href="#i-in"/></svg> Stáhnout zálohu (JSON)</button>${can('admin') ? '<button class="btn secondary" id="bkImport"><svg class="ic" aria-hidden="true"><use href="#i-out"/></svg> Obnovit ze zálohy</button>' : ''}<button class="btn secondary" id="histCsv"><svg class="ic" aria-hidden="true"><use href="#i-in"/></svg> Historie pohybů (CSV)</button></div>
      </div>` : ''}
      ${can('admin') ? `<div class="card"><h2>Nebezpečná zóna</h2>
        <div class="row"><button class="btn danger" id="wipe">Smazat všechna data</button><button class="btn secondary" id="demo">Nahrát ukázková data</button></div>
      </div>` : ''}
      </details>
      <p class="muted small">IMCO Sklad · ${state.products.length} produktů · ${state.movements.length} dokladů · ${state.orders.length} objednávek · verze ${APP_VERSION}</p>
      <input type="file" id="fileIn" hidden>`;

    ($('#sbSave') || {}).onclick = async () => {
      const url = $('#sbUrl').value.trim().replace(/\/$/, ''), key = $('#sbKey').value.trim();
      if (!url || !key) return toast('Vyplň URL i klíč');
      DB.setConfig({ url, key }); location.reload();
    };
    // Zařízení odpojené od společné databáze (třeba omylem přes „Pracovat bez společné databáze“) → zpět na výchozí projekt IMCO a přihlášení.
    const con = $('#sbConnect'); if (con) con.onclick = () => { DB.resetConfig(); location.reload(); };
    const off = $('#sbOff'); if (off) off.onclick = async () => { if (!await confirmDlg('Odpojit', 'Aplikace se vrátí k datům uloženým jen v tomto zařízení.', 'Odpojit')) return; await DB.signOut(); DB.setConfig(null); location.reload(); };
    const lo = $('#sbLogout'); if (lo) lo.onclick = async () => { await DB.signOut(); location.reload(); };
    const lo2 = $('#sbLogout2'); if (lo2) lo2.onclick = async () => { await DB.signOut(); location.reload(); };
    if ($('#usersCard')) {
      const drawUsers = async () => {
        let users; try { users = await DB.listUsers(); } catch (err) { $('#usersList').innerHTML = `<span style="color:var(--danger)">Seznam účtů nejde načíst: ${esc(err.message)}</span>`; return; }
        const opt = (u) => ['none', 'sklad', 'office', 'admin'].map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r === 'none' ? 'Bez role (nevidí nic)' : ROLES[r]}</option>`).join('');
        $('#usersList').innerHTML = `<div class="table-wrap"><table><tr><th>Účet</th><th>Role</th></tr>${users.map(u => `<tr><td>${esc(u.email || u.user_id)}${u.user_id === state.userId ? ' <span class="muted small">(ty)</span>' : ''}</td>
          <td>${u.user_id === state.userId ? `<span class="badge neutral">${esc(ROLES[u.role] || u.role)}</span>` : `<select data-urole="${esc(u.user_id)}">${opt(u)}</select>`}</td></tr>`).join('')}</table></div>`;
        $$('[data-urole]', el).forEach(sel => sel.onchange = async () => {
          if (sel.value === 'admin' && !await confirmDlg('Přidat Admina', 'Admin může úplně vše včetně správy uživatelů a mazání dat. Opravdu?', 'Ano, Admin')) { drawUsers(); return; }
          try { await DB.setUserRole(sel.dataset.urole, sel.value); toast('Role změněna. Projeví se po dalším otevření aplikace.', 3500); } catch (err) { toast('Nepodařilo se: ' + err.message, 4500); drawUsers(); }
        });
      };
      drawUsers();
      $('#userNew').onsubmit = async (e) => {
        e.preventDefault(); const f = e.target; const btn = $('button[type=submit]', f);
        const email = f.email.value.trim().toLowerCase(), password = f.password.value, role = f.role.value;
        if (password.length < 6) return toast('Heslo musí mít aspoň 6 znaků');
        btn.disabled = true;
        try { await DB.createUser(email, password, role); toast(`Účet ${email} založen (${ROLES[role]})`, 3500); f.reset(); drawUsers(); }
        catch (err) {
          const msg = /signup|sign up|not allowed|disabled/i.test(err.message) ? 'V Supabase je vypnuté zakládání účtů (Authentication → Sign In / Providers → Allow new users to sign up).' : err.message;
          toast('Účet se nepodařilo založit: ' + msg, 6000);
        }
        btn.disabled = false;
      };
    }
    const up = $('#sbUpload'); if (up) up.onclick = async () => {
      const [products, movements, orders] = await Promise.all([DB.local.getAll('products'), DB.local.getAll('movements'), DB.local.getAll('orders')]);
      if (!products.length && !movements.length) return toast('V tomto zařízení nejsou žádná lokální data');
      if (!await confirmDlg('Nahrát lokální data', `Do společné databáze se nahraje ${products.length} produktů, ${movements.length} dokladů a ${orders.length} objednávek (sloučí se s existujícími).`, 'Nahrát')) return;
      await DB.importAll({ products, movements, orders }, { replace: false }); await loadAll(); toast('Nahráno'); render();
    };
    $('#setWh').onchange = (e) => { setWh(e.target.value); toast(`Zařízení pracuje ve skladu ${whName(e.target.value)}`); };
    const showScanTest = (raw) => {
      const code = cleanScan(raw); const g = gs1Of(code); const hit = lookupCode(code);
      $('#scanTestOut').textContent = [`Kód: ${code}`,
        g ? `GS1: ${g.gtin ? 'GTIN ' + g.gtin : ''}${g.sscc ? ' SSCC ' + g.sscc : ''}${g.useBy ? ' · trvanlivost ' + fmtDay(g.useBy) : ''}${g.prodDate ? ' · výroba ' + fmtDay(g.prodDate) : ''}${g.lot ? ' · šarže ' + g.lot : ''}${g.netKg ? ' · ' + fmtQty(g.netKg) + ' kg' : ''}${g.count ? ' · počet ' + g.count : ''}` : 'GS1: ne (obyčejný kód)',
        g && g.sscc && !g.gtin ? ssccMessage(g, code) : hit ? `Produkt: ${hit.p.name}${hit.pack ? ' · ' + packLabel(hit.p, hit.pack) : ''}${gs1Qty(hit) ? ' · množství ' + fmtQty(gs1Qty(hit)) + ' ' + hit.p.unit : ''}` : 'Produkt: nenalezen'].join('\n');
    };
    $('#scanTestBtn').onclick = () => { const v = $('#scanTest').value; if (v.trim()) showScanTest(v); };
    $('#scanTest').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#scanTestBtn').click(); } };
    $('#updCheck').onclick = async () => { toast('Stahuji nejnovější verzi…'); try { if (swReg) await swReg.update(); } catch (_) {} setTimeout(() => location.reload(), 600); };
    ($('#invSave') || {}).onclick = async () => {
      const inv = JSON.parse(JSON.stringify(state.settings.invoice || {}));
      $$('[data-inv]', el).forEach(i => { const [w, k] = i.dataset.inv.split('.'); inv[w] = inv[w] || {}; inv[w][k] = i.value.trim(); });
      await setSetting('invoice', inv); toast('Fakturační údaje uloženy'); ibanHints();
    };
    // Kontrola IBAN pro QR platbu přímo v nastavení (IBAN se případně dopočítá z čísla účtu).
    const ibanHints = () => WAREHOUSES.forEach(w => {
      const h = $(`[data-ibanhint="${w.id}"]`, el); if (!h) return;
      const iban = PayQR.resolveIban({ iban: $(`[data-inv="${w.id}.iban"]`, el).value, bank: $(`[data-inv="${w.id}.bank"]`, el).value }, w.id);
      h.innerHTML = !iban ? '<span class="muted">Bez IBAN nebude na fakturách QR kód pro platbu.</span>'
        : PayQR.ibanValid(iban) ? `<span style="color:var(--ok)">✓ QR platba na účet ${esc(PayQR.fmtIban(iban))}</span>`
        : '<span style="color:var(--danger)"><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg> IBAN není platný – zkontroluj ho</span>';
    });
    $$('[data-inv$=".iban"], [data-inv$=".bank"]', el).forEach(i => i.addEventListener('input', ibanHints)); ibanHints();
    $('#setSize').onchange = (e) => { const v = e.target.value; if (v === 'normal') delete document.documentElement.dataset.size; else document.documentElement.dataset.size = v; try { localStorage.setItem('textSize', v); } catch (_) {} };
    try { const adv = $('#advSet'); adv.open = sessionStorage.getItem('advSet') === '1'; adv.ontoggle = () => sessionStorage.setItem('advSet', adv.open ? '1' : '0'); } catch (_) {}
    $('#setTheme').onchange = (e) => { const v = e.target.value; if (v === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v; try { localStorage.setItem('theme', v); } catch (_) {} };
    ($('#setDefQty') || {}).onchange = (e) => setSetting('defaultQty', Number(e.target.value) || 1);

    const pickFile = (accept) => new Promise(res => { const f = $('#fileIn'); f.accept = accept; f.value = ''; f.onchange = () => res(f.files[0] || null); f.click(); });

    const CSV_HEAD = ['kod', 'nazev', 'jednotka', 'kategorie', 'minimum', 'umisteni', 'dodavatel', 'cena', 'cena_eur', 'dph', 'stav_cz', 'stav_sk', 'baleni'];
    const packsCsv = (p) => (p.packs || []).map(k => `${k.code}=${k.qty}`).join(' ');
    const parsePacks = (s) => Array.from(String(s || '').matchAll(/([^\s=;,]+)=([\d.,]+)/g)).map(m => ({ code: normCode(m[1]), qty: Number(m[2].replace(',', '.')) || 1 }));
    ($('#csvTemplate') || {}).onclick = () => downloadText('produkty-vzor.csv', toCsv([CSV_HEAD, ['8594001234567', 'Sýr Eidam 30% 1 kg', 'ks', 'Mléčné výrobky', '20', 'Chladírna 1', 'Madeta', '129', '5.2', '12', '0', '0', '18594001234567=12 28594001234567=6']]), 'text/csv');
    ($('#csvExport') || {}).onclick = () => downloadText(`produkty-${new Date().toISOString().slice(0, 10)}.csv`, toCsv([CSV_HEAD, ...state.products.map(p => [p.code, p.name, p.unit, p.category || '', p.minStock ?? '', p.location || '', p.supplier || '', p.price ?? '', p.priceEur ?? '', p.vat ?? '', stockOf(p, 'CZ'), stockOf(p, 'SK'), packsCsv(p)])]), 'text/csv');
    ($('#csvImport') || {}).onclick = async () => {
      const f = await pickFile('.csv,text/csv'); if (!f) return;
      const rows = parseCsv(await f.text()); if (rows.length < 2) return toast('CSV je prázdné');
      const head = rows[0].map(h => h.trim().toLowerCase());
      const col = (names) => head.findIndex(h => names.includes(h));
      const ci = { code: col(['kod', 'kód', 'code', 'ean']), name: col(['nazev', 'název', 'name']), unit: col(['jednotka', 'unit', 'mj']), cat: col(['kategorie', 'category']), min: col(['minimum', 'min', 'minstock']), loc: col(['umisteni', 'umístění', 'location']), sup: col(['dodavatel', 'supplier']), price: col(['cena', 'price', 'cena_czk']), priceEur: col(['cena_eur', 'price_eur']), vat: col(['dph', 'vat']), stock: col(['stav', 'stock', 'mnozstvi', 'množství']), stock_CZ: col(['stav_cz', 'stock_cz']), stock_SK: col(['stav_sk', 'stock_sk']), packs: col(['baleni', 'balení', 'packs', 'kartony']) };
      if (ci.code < 0 || ci.name < 0) return toast('CSV musí mít sloupce kod a nazev', 4000);
      let created = 0, updated = 0;
      for (const r of rows.slice(1)) {
        const code = normCode(r[ci.code]); if (!code) continue;
        const ex = productByCode(code);
        const num = (i) => (i >= 0 && r[i] !== undefined && r[i].trim() !== '') ? Number(String(r[i]).replace(',', '.')) : null;
        const p = { ...(ex || { id: uid(), createdAt: Date.now(), stocks: {} }), code, name: (r[ci.name] || '').trim() || (ex && ex.name) || code,
          unit: (ci.unit >= 0 && r[ci.unit]) || (ex && ex.unit) || 'ks', category: (ci.cat >= 0 && r[ci.cat] || (ex && ex.category) || '').trim(),
          minStock: ci.min >= 0 ? num(ci.min) : (ex ? ex.minStock : null), location: (ci.loc >= 0 && r[ci.loc] || (ex && ex.location) || '').trim(),
          supplier: (ci.sup >= 0 && r[ci.sup] || (ex && ex.supplier) || '').trim(), price: ci.price >= 0 ? num(ci.price) : (ex ? ex.price : null),
          priceEur: ci.priceEur >= 0 ? num(ci.priceEur) : (ex ? ex.priceEur : null), vat: ci.vat >= 0 ? num(ci.vat) : (ex ? ex.vat : null),
          packs: ci.packs >= 0 ? parsePacks(r[ci.packs]) : (ex ? ex.packs : []), updatedAt: Date.now() };
        if (!ex) {
          // Počáteční stavy: stav_cz / stav_sk, případně „stav“ = sklad, ve kterém právě pracuješ.
          const init = {}; WAREHOUSES.forEach(w => { const v = num(ci['stock_' + w.id]); if (v !== null) init[w.id] = v; });
          if (!Object.keys(init).length && num(ci.stock) !== null) init[state.wh] = num(ci.stock);
          Object.entries(init).forEach(([w, v]) => { setStockOf(p, w, v); if (v > 0) { p.batches = p.batches || []; p.batches.push({ id: uid(), qty: round3(v), prodDate: null, useBy: null, receivedAt: Date.now(), wh: w }); } });
          migrateProduct(p);
        }
        await DB.put('products', p); ex ? updated++ : created++;
      }
      await loadAll(); toast(`Import hotov: ${created} nových, ${updated} upraveno`, 4000); render();
    };
    ($('#bkExport') || {}).onclick = async () => downloadText(`imco-sklad-zaloha-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await DB.exportAll(), null, 1), 'application/json');
    ($('#bkImport') || {}).onclick = async () => {
      const f = await pickFile('.json,application/json'); if (!f) return;
      let data; try { data = JSON.parse(await f.text()); } catch (_) { return toast('Soubor není platný JSON'); }
      if (!data || !Array.isArray(data.products)) return toast('To není záloha IMCO Sklad');
      const r = await dialog(`<div class="modal-head"><strong>Obnovit zálohu</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <p>Záloha z ${esc(data.exportedAt ? fmtDate(data.exportedAt) : '?')}: ${data.products.length} produktů, ${(data.movements || []).length} dokladů.</p>
        <div class="row" style="justify-content:flex-end"><button class="btn secondary" data-close>Zrušit</button><button class="btn secondary" id="bkMerge">Sloučit</button><button class="btn danger" id="bkReplace">Nahradit vše</button></div>`, {
        onOpen(card, close) { $('#bkMerge', card).onclick = () => close('merge'); $('#bkReplace', card).onclick = () => close('replace'); }
      });
      if (!r) return;
      await DB.importAll(data, { replace: r === 'replace' }); await loadAll(); toast('Záloha obnovena'); render();
    };
    ($('#histCsv') || {}).onclick = () => downloadText(`pohyby-${new Date().toISOString().slice(0, 10)}.csv`, toCsv([['Doklad', 'Datum', 'Typ', 'Sklad', 'Do skladu', 'Partner', 'Poznámka', 'Kód', 'Produkt', 'Jednotka', 'Před', 'Změna', 'Po'], ...state.movements.flatMap(m => m.items.map(i => [m.docNo, fmtDate(m.ts), TYPE_LABEL[m.type], m.wh || '', m.whTo || '', m.partner || '', m.note || '', i.code, i.name, i.unit || '', i.before, i.diff, i.after]))]), 'text/csv');
    ($('#wipe') || {}).onclick = async () => {
      if (!await confirmDlg('Smazat všechna data', 'Smažou se všechny produkty, doklady i rozpracované doklady. Nelze vrátit zpět – udělej si nejdřív zálohu.', 'Smazat vše', true)) return;
      await Promise.all(['products', 'movements', 'orders', 'drafts', 'settings'].map(s => DB.clear(s))); await loadAll(); toast('Data smazána'); render();
    };
    ($('#demo') || {}).onclick = async () => {
      const demo = [
        ['8594001234567', 'Sýr Eidam 30% 1 kg', 'ks', 'Mléčné výrobky', 20, 'Chladírna 1', 'Madeta', 129],
        ['8594007654321', 'Máslo 250 g', 'ks', 'Mléčné výrobky', 30, 'Chladírna 1', 'Madeta', 49],
        ['8591234567890', 'Mouka hladká 1 kg', 'ks', 'Suché zboží', 50, 'Regál A1', 'Penam', 22],
        ['8590001112223', 'Olej slunečnicový 1 l', 'ks', 'Suché zboží', 24, 'Regál A2', 'Lukana', 59],
        ['8593334445556', 'Rajčata loupaná 400 g', 'ks', 'Konzervy', 48, 'Regál B1', 'Giana', 25],
        ['8597778889990', 'Kuřecí prsa', 'kg', 'Maso', 10, 'Mrazák', 'Vodňanské kuře', 189],
      ];
      for (const [code, name, unit, category, minStock, location, supplier, price] of demo) {
        if (!productByCode(code)) await DB.put('products', { id: uid(), code, name, unit, category, minStock, location, supplier, price, priceEur: round2(price / 25), vat: 12, stocks: {}, stock: 0, createdAt: Date.now(),
          packs: code === '8594001234567' ? [{ code: '18594001234567', qty: 12 }, { code: '28594001234567', qty: 6 }] : [] });
      }
      await loadAll();
      const demoProducts = state.products.filter(p => demo.some(d => d[0] === p.code));
      const dated = (p) => ['Mléčné výrobky', 'Maso'].includes(p.category); // čerstvé zboží dostane trvanlivost
      await commitMovement('receipt', demoProducts.map(p => ({ productId: p.id, qty: Math.round(Math.random() * 80 + 20), useBy: dated(p) ? addDays(today(), 45) : null })), { partner: 'Ukázkový dodavatel', note: 'Ukázková data', wh: 'CZ' });
      await commitMovement('receipt', demoProducts.slice(0, 3).map(p => ({ productId: p.id, qty: Math.round(Math.random() * 30 + 10) })), { partner: 'Ukázkový dodavatel SK', note: 'Ukázková data', wh: 'SK' });
      // Druhá, kratší trvanlivost u sýru a másla → v objednávce jde vybrat, která šarže se vydá.
      await commitMovement('receipt', demoProducts.filter(p => ['8594001234567', '8594007654321'].includes(p.code)).map(p => ({ productId: p.id, qty: Math.round(Math.random() * 20 + 12), useBy: addDays(today(), 20) })), { partner: 'Ukázkový dodavatel', note: 'Ukázková data – kratší trvanlivost', wh: 'CZ' });
      toast('Ukázková data nahrána'); render();
    };
  };

  // ---------- Slepý příjem palet ----------
  /* Kancl zadá na PC, co přijelo (dodavatel, zboží, kolik kartonů / kusů má být). Skladník v mobilu vidí jen
   * „nová paleta – zboží X“ BEZ očekávaného počtu, skenuje kartony a na konci ťukne „To je vše“. Teprve pak uvidí
   * výsledek (sedí / chybí / přebývá); nesedící položku přepočítá. Kancl vidí výsledek, rozdíly i každý přepočet.
   * Ukládá se do tabulky orders s `kind: 'inbound'` (žádná změna databáze). */
  const INBOUND_STATUS = { open: 'Čeká na sklad', counting: 'Počítá se', checked: 'Spočítáno', done: 'Naskladněno', cancelled: 'Zrušeno' };
  const INBOUND_BADGE = { open: 'status-new', counting: 'status-preparing', checked: 'warn', done: 'ok', cancelled: 'neutral' };
  const inboundById = (id) => state.inbound.find(x => x.id === id);
  /** „Raclette 400 g, Brie 1 kg“ – co je na paletě (bez počtů). */
  function inboundTitle(o) {
    const names = (o.items || []).map(i => { const p = productById(i.productId); return p ? p.name : (i.name || '?'); });
    return names.length > 2 ? `${names.slice(0, 2).join(', ')} a další (${names.length})` : names.join(', ') || 'zboží';
  }
  /** Jednotka očekávaného množství: kartony (balení po N) nebo základní jednotka produktu. */
  const perLabel = (it, p, n = 2) => it.per === 'pack' ? (n === 1 ? 'karton' : n >= 2 && n <= 4 ? 'kartony' : 'kartonů') : (p ? p.unit : 'ks');
  const fmtPer = (n, it, p) => `${fmtQty(n)} ${perLabel(it, p, Math.abs(n))}`;
  /** Kolik je napočítáno u produktu – v kartonech (když kancelář zadala kartony), jinak v jednotkách produktu. */
  function countedOf(o, productId, per) {
    const sc = (o.scans || []).filter(s => s.productId === productId);
    return round3(sc.reduce((sum, s) => sum + Number(per === 'pack' ? s.cartons || 0 : s.units || 0), 0));
  }
  /** Výsledek kontroly: položky z avíza + zboží navíc, které na paletě být nemělo. */
  function inboundResult(o) {
    const lines = (o.items || []).map(it => {
      const counted = countedOf(o, it.productId, it.per); const diff = round3(counted - Number(it.expected || 0));
      return { itemId: it.id, productId: it.productId, per: it.per, expected: Number(it.expected || 0), counted, diff };
    });
    const extra = [...new Set((o.scans || []).map(s => s.productId))].filter(pid => !(o.items || []).some(i => i.productId === pid));
    extra.forEach(pid => {
      const sc = o.scans.filter(s => s.productId === pid); const per = sc.some(s => s.cartons) ? 'pack' : 'unit';
      const counted = countedOf(o, pid, per); lines.push({ itemId: null, productId: pid, per, expected: 0, counted, diff: counted, extra: true });
    });
    return { lines, ok: lines.every(l => l.diff === 0) };
  }
  const diffText = (l, p) => l.diff === 0 ? '<svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Sedí' : l.diff < 0 ? `<svg class="ic" aria-hidden="true"><use href="#i-x"/></svg> Chybí ${fmtPer(-l.diff, l, p)}` : `<svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg> Přebývá ${fmtPer(l.diff, l, p)}`;
  const diffClass = (l) => l.diff === 0 ? 'ok' : l.diff < 0 ? 'danger' : 'warn';
  /** Uložení z mobilu: vezme poslední verzi z databáze (kancelář mohla mezitím upravit avízo) a zapíše jen to, co mění sklad. */
  let inboundSaveChain = Promise.resolve();
  function saveInboundCount(o) {
    const run = async () => {
      const latest = (await DB.get('orders', o.id)) || o;
      if (latest.status === 'cancelled') { o.status = 'cancelled'; return; }
      const merged = { ...latest, scans: o.scans || [], pallets: o.pallets || [], checks: o.checks || [], recounts: o.recounts || [], status: o.status, recount: o.recount || null,
        countBy: o.countBy || null, countStartedAt: o.countStartedAt || null, movementId: o.movementId || null, receivedAt: o.receivedAt || null, receivedBy: o.receivedBy || null, updatedAt: Date.now() };
      await DB.put('orders', merged);
      o.items = merged.items; o.supplier = merged.supplier; o.note = merged.note;
    };
    inboundSaveChain = inboundSaveChain.then(run, run);
    return inboundSaveChain;
  }
  /** Sériové kartony (01+21) a palety (SSCC) se smí započítat jen jednou – ani znovu v jiném příjmu. */
  const serialKeyOf = (g) => g ? (g.gtin && g.serial ? `${g.gtin}/${g.serial}` : g.sscc ? `sscc:${g.sscc}` : null) : null;
  function serialUsedElsewhere(key, selfId) {
    for (const x of state.inbound) {
      if (x.id === selfId || x.status === 'cancelled') continue;
      if ((x.scans || []).some(s => s.key === key) || (x.pallets || []).some(sc => `sscc:${sc}` === key)) return x;
    }
    return null;
  }

  /** Formulář avíza palety (kancelář na PC). */
  async function inboundForm(order = null) {
    let o = order ? JSON.parse(JSON.stringify(order)) : { id: uid(), kind: 'inbound', no: '', ts: Date.now(), status: 'open', supplier: '', note: '', items: [], scans: [], pallets: [], checks: [], createdBy: state.user, wh: state.wh };
    const locked = o.status !== 'open'; // už se počítá → sklad nejde měnit
    const suppliers = [...new Set([...state.inbound.map(x => x.supplier), ...state.products.map(p => p.supplier), ...state.movements.filter(m => m.type === 'receipt').map(m => m.partner)].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'cs'));
    return new Promise((resolve) => {
      dialog(`
        <div class="modal-head"><strong>${order ? `Upravit paletu ${esc(o.no)}` : '<svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> Nová paleta k příjmu'}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <p class="muted small" style="margin-top:0">Skladník v mobilu uvidí jen <strong>co</strong> na paletě je, ne <strong>kolik</strong>. Spočítá kartony skenem a teprve na konci uvidí, jestli to sedí.</p>
        <div class="grid2">
          <div class="field"><label>Sklad</label><select id="ifWh" ${locked ? 'disabled' : ''}>${WAREHOUSES.map(w => `<option value="${w.id}" ${w.id === o.wh ? 'selected' : ''}>${w.flag} ${esc(w.name)}</option>`).join('')}</select></div>
          <div class="field"><label>Dodavatel</label><input id="ifSupplier" list="supList" value="${esc(o.supplier || '')}" placeholder="např. Entremont" autocomplete="off"><datalist id="supList">${suppliers.map(c => `<option value="${esc(c)}">`).join('')}</datalist></div>
        </div>
        <div class="field"><label>Poznámka / číslo dodacího listu</label><input id="ifNote" value="${esc(o.note || '')}" placeholder="volitelné"></div>
        <label>Zboží na paletě a kolik ho má být</label>
        <div id="ifItems" class="list" style="margin-top:6px"></div>
        <div class="row" style="margin-top:8px"><button type="button" class="btn secondary" id="ifAdd"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Přidat zboží</button></div>
        <div class="row" style="justify-content:flex-end;margin-top:14px"><button type="button" class="btn secondary" data-close>Zrušit</button><button type="button" class="btn" id="ifSave">Uložit a poslat do skladu</button></div>`, {
        onOpen(card, close) {
          const draw = () => {
            $('#ifItems', card).innerHTML = o.items.length ? o.items.map((it, i) => {
              const p = productById(it.productId); const packs = (p && p.packs || []).filter(k => Number(k.qty) > 1);
              const opts = [...packs.map(k => `<option value="pack:${esc(k.qty)}" ${it.per === 'pack' && Number(it.packQty) === Number(k.qty) ? 'selected' : ''}>kartonů (po ${fmtQty(k.qty)} ${esc(p.unit)})</option>`),
                `<option value="pack:" ${it.per === 'pack' && !packs.some(k => Number(k.qty) === Number(it.packQty)) ? 'selected' : ''}>kartonů</option>`,
                `<option value="unit" ${it.per === 'unit' ? 'selected' : ''}>${esc(p ? p.unit : 'ks')}</option>`].join('');
              return `<div class="item inb-form-row"><div class="grow"><div class="name">${esc(p ? p.name : it.name || '?')}</div><div class="code mono">${esc(p ? p.code : '')}</div></div>
                <input type="number" min="0" step="any" inputmode="decimal" data-iq="${i}" value="${esc(it.expected ?? '')}" placeholder="počet" style="width:90px">
                <select data-iu="${i}">${opts}</select><button type="button" class="iconbtn" data-idel="${i}" title="Odebrat"><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button></div>`;
            }).join('') : '<div class="muted small">Zatím nic. Přidej zboží, které na paletě přijelo.</div>';
            $$('[data-iq]', card).forEach(inp => inp.oninput = () => { o.items[inp.dataset.iq].expected = inp.value; });
            $$('[data-iu]', card).forEach(sel => sel.onchange = () => { const it = o.items[sel.dataset.iu]; const [per, q] = sel.value.split(':'); it.per = per; it.packQty = per === 'pack' && q ? Number(q) : null; });
            $$('[data-idel]', card).forEach(b => b.onclick = () => { o.items.splice(Number(b.dataset.idel), 1); draw(); });
          };
          draw();
          $('#ifAdd', card).onclick = async () => {
            const p = await pickProduct(); if (!p) return;
            if (o.items.some(i => i.productId === p.id)) { toast('Tohle zboží už v seznamu je'); return; }
            const pack = (p.packs || []).find(k => Number(k.qty) > 1);
            o.items.push({ id: uid(), productId: p.id, expected: '', per: pack ? 'pack' : 'unit', packQty: pack ? Number(pack.qty) : null });
            if (!$('#ifSupplier', card).value && p.supplier) $('#ifSupplier', card).value = p.supplier;
            draw(); const q = $(`[data-iq="${o.items.length - 1}"]`, card); if (q) q.focus();
          };
          $('#ifSave', card).onclick = async () => {
            o.items.forEach(it => { it.expected = Number(String(it.expected).replace(',', '.')); });
            if (!o.items.length) return toast('Přidej aspoň jedno zboží');
            const bad = o.items.find(it => !(it.expected > 0)); if (bad) return toast(`U zboží „${(productById(bad.productId) || {}).name || ''}“ chybí počet`);
            o.supplier = $('#ifSupplier', card).value.trim(); o.note = $('#ifNote', card).value.trim();
            if (!locked) o.wh = $('#ifWh', card).value;
            if (!o.no) o.no = await nextDocNo('inbound', o.wh);
            // Kancl mění jen avízo – napočítané kartony ze skladu zůstanou (vezmou se z databáze).
            const latest = order ? await DB.get('orders', o.id) : null;
            const save = latest ? { ...latest, items: o.items, supplier: o.supplier, note: o.note, wh: o.wh, updatedAt: Date.now() } : { ...o, updatedAt: Date.now() };
            await DB.put('orders', save); await loadAll();
            close(null); resolve(inboundById(o.id));
          };
        }
      }).then(r => { if (r === null) resolve(null); });
    });
  }

  /** Karta „Palety k přepočítání“ v Příjmu (mobil) – bez očekávaných počtů. */
  function inboundWaitingHtml() {
    const list = state.inbound.filter(x => x.wh === state.wh && ['open', 'counting', 'checked'].includes(x.status));
    if (!list.length) return '';
    return `<div class="card inb-wait"><h2><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> Palety k přepočítání (slepý příjem)</h2><div class="list">${list.map(x => `<div class="item clickable" data-count="${x.id}">
      <div class="grow"><div class="name">Nová paleta – ${esc(inboundTitle(x))}</div><div class="code">${esc(x.supplier || 'dodavatel neuveden')} · ${esc(x.no)}${x.countBy && x.status !== 'open' ? ' · počítá ' + esc(x.countBy) : ''}</div></div>
      <span class="badge ${INBOUND_BADGE[x.status]}">${INBOUND_STATUS[x.status]}</span></div>`).join('')}</div></div>`;
  }

  // Kancl: seznam palet a jejich výsledek
  let inboundFilter = 'open';
  routes['/palety'] = async (el) => {
    setTitle('Slepý příjem palet');
    const list = state.inbound.filter(x => inboundFilter === 'all' || (inboundFilter === 'open' ? ['open', 'counting', 'checked'].includes(x.status) : x.status === inboundFilter));
    el.innerHTML = `
      <div class="row between" style="margin-bottom:12px">
        <div class="chips" style="margin:0">${[['open', 'Rozpracované'], ['done', 'Naskladněné'], ['all', 'Vše']].map(([k, l]) => `<span class="chip ${inboundFilter === k ? 'active' : ''}" data-f="${k}">${l}</span>`).join('')}</div>
        <button class="btn" id="inbNew"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> Nová paleta k příjmu</button>
      </div>
      <p class="muted small">Kancl zadá, co přijelo a kolik toho má být. Skladník v mobilu (Příjem) vidí jen zboží, počet ne – spočítá ho skenem a pak uvidí, jestli to sedí. Tady vidíš výsledek a rozdíly.</p>
      ${list.length ? `<div class="list">${list.map(x => { const r = (x.status === 'checked' || x.status === 'done') ? inboundResult(x) : null; return `<div class="item clickable" data-iid="${x.id}">
        <div class="grow"><div class="name">${esc(x.no)} · ${esc(inboundTitle(x))}</div>
          <div class="code">${whBadge(x.wh)} ${esc(x.supplier || 'bez dodavatele')} · ${fmtDate(x.ts)}${x.note ? ' · ' + esc(x.note) : ''}</div></div>
        ${r ? `<span class="badge ${r.ok ? 'ok' : 'danger'}">${r.ok ? 'sedí' : 'rozdíl'}</span>` : ''}<span class="badge ${INBOUND_BADGE[x.status]}">${INBOUND_STATUS[x.status]}</span></div>`; }).join('')}</div>`
        : '<div class="empty"><div class="big"><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg></div>Žádné palety.</div>'}`;
    $$('.chip', el).forEach(c => c.onclick = () => { inboundFilter = c.dataset.f; render(); });
    $('#inbNew').onclick = async () => { const x = await inboundForm(); if (x) location.hash = `#/paleta?id=${x.id}`; };
    $$('[data-iid]', el).forEach(d => d.onclick = () => location.hash = `#/paleta?id=${d.dataset.iid}`);
  };

  routes['/paleta'] = async (el, params) => {
    const o = inboundById(params.get('id'));
    if (!o) { location.hash = '#/palety'; return; }
    setTitle(`Paleta ${o.no}`);
    const counted = o.status !== 'open';
    const res = inboundResult(o);
    const m = o.movementId ? state.movements.find(x => x.id === o.movementId) : null;
    el.innerHTML = `
      <div class="card">
        <div class="row between"><h2><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> ${esc(o.no)} · ${esc(o.supplier || 'bez dodavatele')}</h2><span class="badge ${INBOUND_BADGE[o.status]}">${INBOUND_STATUS[o.status]}</span></div>
        <div class="muted small">${whInfo(o.wh).flag} ${esc(whName(o.wh))} · zadáno ${fmtDate(o.ts)}${o.createdBy ? ' · ' + esc(o.createdBy) : ''}${o.note ? ' · ' + esc(o.note) : ''}${o.countBy ? ' · počítal(a) ' + esc(o.countBy) : ''}${(o.pallets || []).length ? ' · paleta SSCC ' + o.pallets.map(esc).join(', ') : ''}</div>
        ${o.status === 'counting' ? '<p class="pack-note">Skladník právě počítá. Výsledek se tu objeví, až ťukne „To je vše“.</p>' : ''}
        <div class="table-wrap" style="margin-top:10px"><table>
          <tr><th>Zboží</th><th class="num">Má být</th><th class="num">Napočítáno</th><th>Výsledek</th></tr>
          ${res.lines.map(l => { const p = productById(l.productId); const show = o.status === 'checked' || o.status === 'done'; return `<tr><td><div>${esc(p ? p.name : '?')}${l.extra ? ' <span class="badge warn">není v avízu</span>' : ''}</div><div class="muted mono small">${esc(p ? p.code : '')}</div></td>
            <td class="num">${l.extra ? '–' : fmtPer(l.expected, l, p)}</td><td class="num">${counted ? fmtPer(l.counted, l, p) : '–'}</td><td>${show ? `<span class="badge ${diffClass(l)}">${diffText(l, p)}</span>` : '<span class="muted small">čeká</span>'}</td></tr>`; }).join('')}
        </table></div>
        ${(o.checks || []).length ? `<h3 style="margin-top:14px">Průběh kontroly</h3><div class="list">${o.checks.map((c, i) => `<div class="item"><div class="grow"><div class="name">${i === 0 ? '1. počítání' : `${i + 1}. po přepočítání`} · ${fmtDate(c.ts)}${c.by ? ' · ' + esc(c.by) : ''}</div>
          <div class="code">${c.lines.map(l => { const p = productById(l.productId); return `${esc(p ? p.name : '?')}: ${l.diff === 0 ? 'sedí' : l.diff < 0 ? 'chybí ' + fmtPer(-l.diff, l, p) : 'přebývá ' + fmtPer(l.diff, l, p)}`; }).join(' · ')}</div></div>
          <span class="badge ${c.lines.every(l => l.diff === 0) ? 'ok' : 'danger'}">${c.lines.every(l => l.diff === 0) ? 'sedí' : 'rozdíl'}</span></div>`).join('')}</div>` : ''}
        ${m ? `<p class="small" style="margin-top:12px"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Naskladněno dokladem <a href="#" id="inbMv" class="mono">${esc(m.docNo)}</a> · ${fmtDate(m.ts)}${o.receivedBy ? ' · ' + esc(o.receivedBy) : ''} (napočítané množství)</p>` : ''}
        <div class="row" style="margin-top:14px">
          ${o.status !== 'done' && o.status !== 'cancelled' ? '<button class="btn secondary" id="inbEdit"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg> Upravit avízo</button><a class="btn secondary" href="#/pocitat?id=' + o.id + '"><svg class="ic" aria-hidden="true"><use href="#i-phone"/></svg> Otevřít počítání</a>' : ''}
          ${o.status === 'open' ? '<button class="btn danger" id="inbDel">Smazat</button>' : o.status !== 'done' && o.status !== 'cancelled' ? '<button class="btn danger" id="inbCancel">Zrušit</button>' : ''}
          <span class="grow"></span><a class="btn secondary" href="#/palety">← Zpět</a>
        </div>
      </div>`;
    const ed = $('#inbEdit'); if (ed) ed.onclick = async () => { await inboundForm(o); render(); };
    const mv = $('#inbMv'); if (mv) mv.onclick = (e) => { e.preventDefault(); showMovement(m.id); };
    const del = $('#inbDel'); if (del) del.onclick = async () => { if (await confirmDlg('Smazat paletu', `Smazat avízo ${o.no}?`, 'Smazat', true)) { await DB.del('orders', o.id); await loadAll(); location.hash = '#/palety'; } };
    const cn = $('#inbCancel'); if (cn) cn.onclick = async () => { if (await confirmDlg('Zrušit paletu', `Zrušit příjem ${o.no}? Nic se nenaskladní, napočítané kartony zůstanou v záznamu.`, 'Zrušit příjem', true)) { const latest = await DB.get('orders', o.id); await DB.put('orders', { ...latest, status: 'cancelled', updatedAt: Date.now() }); await loadAll(); render(); } };
  };

  // Mobil: slepé počítání palety
  routes['/pocitat'] = async (el, params) => {
    const o0 = inboundById(params.get('id'));
    if (!o0) { location.hash = '#/prijem'; return; }
    const o = JSON.parse(JSON.stringify(o0)); o.scans = o.scans || []; o.pallets = o.pallets || []; o.checks = o.checks || []; o.recounts = o.recounts || [];
    setTitle('Slepý příjem');
    const expectedIds = () => o.items.map(i => i.productId);
    const say = (msg, ok) => { if (!$('#scanModal').classList.contains('hidden')) scanner.feedback(msg, ok); else { beep(ok); toast(msg, 3500); } };
    const ownCount = (pid) => { const it = o.items.find(i => i.productId === pid); const per = it ? it.per : (o.scans.some(s => s.productId === pid && s.cartons) ? 'pack' : 'unit'); return { per, n: countedOf(o, pid, per), it }; };
    const start = () => { if (o.status === 'open') { o.status = 'counting'; o.countBy = state.user; o.countStartedAt = Date.now(); } };

    const addScan = async (code) => {
      if (o.status === 'done' || o.status === 'cancelled') return say('Tahle paleta je už uzavřená.', false);
      if (o.status === 'checked' && !o.recount) return say('Paleta je spočítaná – nesedící zboží přepočítej tlačítkem Přepočítat.', false);
      const g = gs1Of(code);
      // Samotné číslo palety (SSCC): uloží se k příjmu, nepočítá se. Stejná paleta nejde načíst dvakrát.
      if (g && !g.gtin && g.sscc) {
        if (o.pallets.includes(g.sscc)) return say('Tahle paleta už je načtená.', false);
        const other = serialUsedElsewhere(`sscc:${g.sscc}`, o.id); const prev = ssccReceipts(g.sscc)[0];
        if (other || prev) return say(`Paleta ${g.sscc} už byla přijata (${other ? other.no : prev.docNo}) – nepočítá se znovu.`, false);
        start(); o.pallets.push(g.sscc); await saveInboundCount(o); draw();
        return say('Číslo palety uloženo – teď skenuj kartony.', true);
      }
      let hit = lookupCode(code);
      if (!hit) {
        if (!$('#scanModal').classList.contains('hidden')) { scanner.feedback(`Neznámý kód ${code}`, false); await scanner.close(); }
        hit = await resolveUnknownCode(code); if (!hit) return;
      }
      const p = hit.p;
      if (g && g.contentGtin && g.count && !g.serial) {
        // Paletová etiketa s počtem kartonů – počítá se po kartonech, ne podle etikety.
        if (g.sscc && !o.pallets.includes(g.sscc)) { o.pallets.push(g.sscc); start(); await saveInboundCount(o); draw(); }
        return say(`Paletová etiketa ${p.name} – nepočítá se. Skenuj jednotlivé kartony.`, false);
      }
      if (o.recount && o.recount !== p.id) { const rp = productById(o.recount); return say(`Teď přepočítáváš ${rp ? rp.name : 'jiné zboží'} – ${p.name} se nepočítá.`, false); }
      const key = serialKeyOf(g);
      if (key) {
        if (o.scans.some(s => s.key === key)) return say(`Tenhle karton (${g.serial ? 'sériové č. ' + g.serial : 'SSCC ' + g.sscc}) už je načtený!`, false);
        const other = serialUsedElsewhere(key, o.id); if (other) return say(`Tenhle karton už byl přijat v ${other.no}.`, false);
      }
      const it = o.items.find(i => i.productId === p.id);
      // Karton = kód balení, etiketa GS1 na kartonu, nebo jakýkoli kód zboží, které kancelář zadala v kartonech (karton bez vlastního kódu).
      const isCarton = !!(hit.pack || g || (it && it.per === 'pack'));
      // Jednotky do příjemky: vážené zboží podle váhy z etikety, karton podle balení (z kódu, nebo jak ho zadal kancelář).
      let units = g && isWeighed(p) && g.netKg ? gs1Qty(hit) : null;
      if (units == null && hit.pack) units = g ? gs1Qty(hit) : Number(hit.pack.qty);
      if (units == null && isCarton && it && it.per === 'pack' && it.packQty) units = Number(it.packQty);
      if (units == null && g) units = gs1Qty(hit);
      if (units == null && isWeighed(p) && !isCarton) {
        // Vážené zboží bez váhy v kódu: zapsat váhu (počet se ale neukazuje).
        if (scanner.running) { scanner.feedback(`✓ ${p.name} – zapiš váhu`, true); await scanner.pause(); }
        const w = await qtyDialog(p, { title: `Váha: ${p.name}`, defaultQty: '', wh: o.wh });
        if (scanner.running) await scanner.resume();
        if (!(w > 0)) return;
        units = w;
      }
      if (units == null) units = hit.pack ? Number(hit.pack.qty) : (it && it.per === 'pack' && it.packQty ? Number(it.packQty) : 1);
      start();
      o.scans.push({ id: uid(), ts: Date.now(), by: state.user, productId: p.id, code: g ? g.hri : code, cartons: isCarton ? 1 : 0, units: round3(units),
        kg: g && g.netKg ? g.netKg : null, useBy: g ? g.useBy || null : null, prodDate: g ? g.prodDate || null : null, lotNo: g ? g.lot || null : null, key });
      await saveInboundCount(o); draw();
      const c = ownCount(p.id);
      say(`${it ? '✓' : 'Není v avízu –'} ${p.name} · načteno ${fmtPer(c.n, c, p)}`, !!it);
    };
    addScan.sscc = true;
    const addManual = async (pid) => {
      const p = productById(pid); const c = ownCount(pid);
      const r = await dialog(`
        <div class="modal-head"><strong>Ručně: ${esc(p.name)}</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
        <p class="muted small" style="margin-top:0">Když kód nejde načíst (poškozená etiketa). Zadej, kolik ${c.per === 'pack' ? 'kartonů' : esc(p.unit)} přidat (záporné číslo ubere).</p>
        <form><div class="field"><input name="n" type="number" step="any" inputmode="decimal" value="1" required></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn secondary" data-close>Zrušit</button><button class="btn">Přidat</button></div></form>`);
      const n = r ? Number(String(r.n).replace(',', '.')) : 0; if (!n) return;
      start();
      const packQ = c.it && c.it.packQty ? Number(c.it.packQty) : ((p.packs || []).find(k => Number(k.qty) > 1) || { qty: 1 }).qty;
      o.scans.push({ id: uid(), ts: Date.now(), by: state.user, productId: pid, code: null, manual: true, cartons: c.per === 'pack' ? n : 0, units: round3(c.per === 'pack' ? n * Number(packQ) : n), key: null });
      await saveInboundCount(o); draw();
    };

    const draw = () => {
      if (o.status === 'checked' && !o.recount) return drawResult();
      const pids = [...new Set([...expectedIds(), ...o.scans.map(s => s.productId)])].filter(pid => !o.recount || pid === o.recount);
      const total = o.scans.reduce((s, x) => s + Number(x.cartons || 0), 0);
      const rp = o.recount && productById(o.recount);
      el.innerHTML = `
        <div class="card">
          <h2><svg class="ic" aria-hidden="true"><use href="#i-package"/></svg> Nová paleta</h2>
          <div class="muted small">${whInfo(o.wh).flag} ${esc(whName(o.wh))} · ${esc(o.supplier || 'dodavatel neuveden')} · ${esc(o.no)}${o.pallets.length ? ` · <svg class="ic" aria-hidden="true"><use href="#i-tag"/></svg> ${o.pallets.length === 1 ? 'paleta' : o.pallets.length + ' palety'} načtena` : ''}</div>
          ${rp ? `<p class="pack-note" style="border-color:var(--warn)"><svg class="ic" aria-hidden="true"><use href="#i-refresh"/></svg> <strong>Přepočítej: ${esc(rp.name)}</strong> – načti znovu všechny kartony tohoto zboží.</p>`
            : '<p class="pack-note">Naskenuj každý karton na paletě. Kolik jich má být, uvidíš až na konci po „To je vše“.</p>'}
          <button class="btn big" id="bcScan" style="width:100%"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg> Skenovat kartony</button>
        </div>
        <div class="list">${pids.map(pid => { const p = productById(pid); if (!p) return ''; const c = ownCount(pid); return `<div class="item">
          <div class="grow"><div class="name">${esc(p.name)}${c.it ? '' : ' <span class="badge warn">není v avízu</span>'}</div><div class="small" style="margin:2px 0">${secBadge(sectionOf(p, o.wh))}</div><div class="code mono">${esc(p.code)}${p.location ? ' · ' + esc(p.location) : ''}</div></div>
          <div class="bc-count"><strong>${fmtQty(c.n)}</strong><span class="small muted">${esc(perLabel(c, p, c.n))}</span></div>
          <button class="btn sm secondary" data-man="${pid}" title="Přidat ručně"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg> ručně</button></div>`; }).join('')}</div>
        <div class="sticky-actions">
          <div class="row between" style="margin-bottom:6px"><span class="muted small">Načteno celkem ${fmtQty(total)} ${perLabel({ per: 'pack' }, null, total)}${o.scans.length ? ' · ' + o.scans.length + ' skenů' : ''}</span><button class="btn sm secondary" id="bcUndo" ${o.scans.length ? '' : 'disabled'}><svg class="ic" aria-hidden="true"><use href="#i-undo"/></svg> Zpět poslední</button></div>
          <button class="btn big ok" id="bcDone" ${o.scans.length || o.recount ? '' : 'disabled'}><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> To je vše</button>
        </div>`;
      $('#bcScan').onclick = () => scanner.open(rp ? `Přepočítej: ${rp.name}` : 'Skenuj kartony na paletě', addScan);
      pageScan = addScan;
      $$('[data-man]', el).forEach(b => b.onclick = () => addManual(b.dataset.man));
      $('#bcUndo').onclick = async () => {
        const last = o.scans[o.scans.length - 1]; if (!last) return; const p = productById(last.productId);
        if (!await confirmDlg('Vrátit poslední sken', `Odebrat poslední načtený ${p ? p.name : 'kód'}?`, 'Odebrat')) return;
        o.scans.pop(); await saveInboundCount(o); draw();
      };
      $('#bcDone').onclick = async () => {
        if (!await confirmDlg('To je vše?', rp ? `Máš znovu načtené všechny kartony „${rp.name}“?` : 'Načetl(a) jsi všechny kartony na paletě? Potom uvidíš, jestli počet sedí.', 'Ano, to je vše')) return;
        const r = inboundResult(o);
        o.checks.push({ ts: Date.now(), by: state.user, recount: o.recount || null, lines: r.lines.map(l => ({ productId: l.productId, per: l.per, expected: l.expected, counted: l.counted, diff: l.diff })) });
        o.status = 'checked'; o.recount = null;
        await saveInboundCount(o); await loadAll(); draw();
        r.ok ? beep(true) : (beep(false), navigator.vibrate && navigator.vibrate([200, 100, 200]));
      };
    };

    const drawResult = () => {
      pageScan = null;
      const r = inboundResult(o);
      el.innerHTML = `
        <div class="card bc-result ${r.ok ? 'bc-ok' : 'bc-bad'}">
          <div class="bc-big">${r.ok ? '<svg class="ic" aria-hidden="true"><use href="#i-check"/></svg>' : '<svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg>'}</div>
          <h2>${r.ok ? 'Všechno sedí' : 'Počet nesedí'}</h2>
          <div class="muted small">${esc(o.no)} · ${esc(o.supplier || '')}${o.checks.length > 1 ? ` · ${o.checks.length}. kontrola` : ''}</div>
        </div>
        <div class="list">${r.lines.map(l => { const p = productById(l.productId); return `<div class="item">
          <div class="grow"><div class="name">${esc(p ? p.name : '?')}${l.extra ? ' <span class="badge warn">není v avízu</span>' : ''}</div>
            <div class="code">Napočítáno ${fmtPer(l.counted, l, p)}${l.extra ? '' : ` · má být ${fmtPer(l.expected, l, p)}`}</div>
            <div class="row" style="margin-top:6px"><span class="badge ${diffClass(l)}" style="font-size:14px">${diffText(l, p)}</span>
            ${l.diff !== 0 ? `<span class="grow"></span><button class="btn sm" data-recount="${l.productId}"><svg class="ic" aria-hidden="true"><use href="#i-refresh"/></svg> Přepočítat</button>` : ''}</div></div></div>`; }).join('')}</div>
        <div class="sticky-actions">
          ${r.ok ? '' : '<p class="muted small" style="margin:0 0 6px">Nesedící zboží přepočítej. Když i potom nesedí, naskladni napočítané množství – kancelář uvidí rozdíl.</p>'}
          <button class="btn big ok" id="bcReceive"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Naskladnit${r.ok ? '' : ' napočítané množství'}</button>
        </div>`;
      $$('[data-recount]', el).forEach(b => b.onclick = async () => {
        const pid = b.dataset.recount; const p = productById(pid);
        if (!await confirmDlg('Přepočítat', `Načtené kartony „${p ? p.name : ''}“ se vynulují a načteš je znovu.`, 'Přepočítat')) return;
        o.recounts.push({ ts: Date.now(), by: state.user, productId: pid, scans: o.scans.filter(s => s.productId === pid) });
        o.scans = o.scans.filter(s => s.productId !== pid); o.recount = pid; o.status = 'counting';
        await saveInboundCount(o); draw();
        scanner.open(`Přepočítej: ${p ? p.name : ''}`, addScan);
      });
      $('#bcReceive').onclick = () => receive(r);
    };

    /** Naskladnění: řádky příjemky podle produktu a šarže (z etiket); chybějící trvanlivost jde doplnit. */
    const receive = async (r) => {
      const rows = [];
      for (const s of o.scans) {
        if (!(Number(s.units) > 0) && !(Number(s.units) < 0)) continue;
        let row = rows.find(x => x.productId === s.productId && x.useBy === (s.useBy || null) && x.prodDate === (s.prodDate || null) && x.lotNo === (s.lotNo || null));
        if (!row) { row = { productId: s.productId, qty: 0, useBy: s.useBy || null, prodDate: s.prodDate || null, lotNo: s.lotNo || null }; rows.push(row); }
        row.qty = round3(row.qty + Number(s.units));
      }
      const items = rows.filter(x => x.qty > 0);
      if (!items.length) { toast('Není co naskladnit – nic není napočítané.'); return; }
      // Zboží bez trvanlivosti z etikety: zeptat se jednou na produkt (volitelné).
      const noDate = [...new Set(items.filter(x => !x.useBy).map(x => x.productId))].map(productById).filter(Boolean);
      if (noDate.length) {
        const d = await dialog(`
          <div class="modal-head"><strong>Trvanlivost a šarže</strong><button class="iconbtn" data-close><svg class="ic" aria-hidden="true"><use href="#i-x"/></svg></button></div>
          <p class="muted small" style="margin-top:0">Etikety neobsahovaly datum. Opiš ho z kartonu (nepovinné).</p>
          <form>${noDate.map(p => `<div class="card" style="padding:10px;margin-bottom:8px"><strong>${esc(p.name)}</strong>
            <div class="grid2">${dateField('ub_' + p.id, p.lastUseBy || '', 'Spotřebujte do / Minimální trvanlivost')}
            ${dateField('pd_' + p.id, p.lastProdDate || '', 'Datum výroby (nepovinné)', { mode: 'past' })}</div>
            <div class="field"><label>Šarže / LOT</label><input name="ln_${p.id}" autocomplete="off"></div></div>`).join('')}
          <div class="row" style="justify-content:flex-end"><button type="button" class="btn secondary" data-close>Zpět</button><button class="btn ok"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Naskladnit</button></div></form>`);
        if (!d) return;
        items.filter(x => !x.useBy).forEach(x => {
          const p = productById(x.productId); const pd = d['pd_' + x.productId] || null;
          x.prodDate = x.prodDate || pd; x.useBy = d['ub_' + x.productId] || (pd && p && p.shelfLifeDays ? addDays(pd, Number(p.shelfLifeDays)) : null); x.lotNo = x.lotNo || (d['ln_' + x.productId] || '').trim() || null;
        });
      } else if (!await confirmDlg('Naskladnit', r.ok ? 'Naskladnit napočítané zboží?' : 'Počet nesedí. Naskladnit napočítané množství? Kancl uvidí rozdíl.', 'Naskladnit')) return;
      if (o.pallets.length) items[0].ssccs = o.pallets.slice();
      const m = await commitMovement('receipt', items, { partner: o.supplier || '', note: `Slepý příjem ${o.no}${o.note ? ' · ' + o.note : ''}`, wh: o.wh, inboundId: o.id });
      Object.assign(o, { status: 'done', movementId: m.id, receivedAt: Date.now(), receivedBy: state.user });
      await saveInboundCount(o); await loadAll();
      toast(`Naskladněno ${m.docNo}`); location.hash = '#/prijem';
    };

    draw();
  };

  // ---------- Rychlý sken z horní lišty ----------
  async function quickScanHandle(code) {
    const vzNo = /^IMCO\b/i.test(code) && (code.match(/\bVZ-\d{4}-\d{4}\b/) || [])[0]; // QR ze štítku krabice se vzorky
    const ord = state.orders.find(x => x.no === (vzNo || code.toUpperCase()));
    if (ord) { scanner.feedback(`Objednávka ${ord.no}`, true); await scanner.close(); location.hash = `#/objednavka?id=${ord.id}`; return; }
    const inb = state.inbound.find(x => x.no === code.toUpperCase());
    if (inb) { scanner.feedback(`Paleta ${inb.no}`, true); await scanner.close(); location.hash = `#/pocitat?id=${inb.id}`; return; }
    const hit = lookupCode(code); const p = hit && hit.p;
    if (p) { scanner.feedback(p.name, true); await scanner.close(); location.hash = `#/produkt?id=${p.id}`; }
    else { scanner.feedback(`Neznámý kód ${code}`, false); await scanner.close(); const hit = await resolveUnknownCode(code); if (hit) { location.hash = `#/produkt?id=${hit.p.id}`; render(); } }
  }
  $('#quickScanBtn').onclick = () => scanner.open('Rychlé hledání', quickScanHandle);

  // ---------- Přihlášení (jen se společnou databází) ----------
  async function loginScreen() {
    return new Promise((resolve) => {
      $('#view').innerHTML = `<div class="card login"><h2>Přihlášení</h2><p class="muted small">Účty zakládá správce v Supabase (Authentication → Users).</p>
        <form id="loginForm"><div class="field"><label>E-mail</label><input name="email" type="email" required autocomplete="username"></div>
        <div class="field"><label>Heslo</label><input name="password" type="password" required autocomplete="current-password"></div>
        <button class="btn big" type="submit">Přihlásit</button></form>
        <p class="small" style="margin-top:14px"><a href="#" id="loginOff">Pracovat bez společné databáze (jen toto zařízení)</a></p></div>`;
      setTitle('IMCO Sklad');
      $('#loginForm').onsubmit = async (e) => {
        e.preventDefault(); const f = e.target;
        try { await DB.signIn(f.email.value.trim(), f.password.value); resolve(true); } catch (err) { toast('Přihlášení se nezdařilo: ' + err.message, 4000); }
      };
      $('#loginOff').onclick = (e) => { e.preventDefault(); DB.setConfig(null); location.reload(); };
    });
  }

  // ---------- Aktualizace aplikace (nová verze na serveru → lišta „Načíst“) ----------
  let swReg = null;
  function showUpdateBar() {
    const bar = $('#updBar'); if (!bar || !bar.classList.contains('hidden')) return;
    bar.classList.remove('hidden');
    $('#updReload').onclick = () => location.reload();
  }

  // ---------- Start ----------
  (async () => {
    try { const z = localStorage.getItem('textSize'); if (z && z !== 'normal') document.documentElement.dataset.size = z; } catch (_) {}
    try { const t = localStorage.getItem('theme'); if (t && t !== 'auto') document.documentElement.dataset.theme = t; } catch (_) {}
    let savedWh = null; try { savedWh = localStorage.getItem('wh'); } catch (_) {}
    setWh(WAREHOUSES.some(w => w.id === savedWh) ? savedWh : 'CZ');
    if (DB.mode === 'remote') {
      let s = await DB.session();
      if (!s) { await loginScreen(); s = await DB.session(); }
      state.user = s && s.user ? (s.user.email || '').split('@')[0] : null;
      state.email = s && s.user ? s.user.email : null; state.userId = s && s.user ? s.user.id : null;
      const role = await DB.role().catch(() => 'sklad');
      if (role === null) { state.role = 'admin'; state.rolesOff = true; } else state.role = role;
      $('#navUser').textContent = state.user ? `${state.user}${state.rolesOff ? '' : ' · ' + (ROLES[state.role] || 'bez role')}` : '';
      if (!ROLES[state.role]) {
        // Účet bez role (nový, Admin mu ji ještě nepřidělil) nevidí žádná data.
        $('#view').innerHTML = `<div class="card login"><h2>Účet čeká na schválení</h2><p>Účet <strong>${esc(state.email || '')}</strong> zatím nemá přidělenou roli, a proto nevidí žádná data.</p><p class="muted small">Požádej Admina, ať ti v Nastavení → Uživatelé a role nastaví roli Sklad nebo Kancelář. Pak aplikaci otevři znovu.</p><button class="btn secondary" id="noRoleOut">Odhlásit</button></div>`;
        setTitle('IMCO Sklad'); $('#noRoleOut').onclick = async () => { await DB.signOut(); location.reload(); };
        return;
      }
      // Živé změny z ostatních zařízení: nová objednávka z kanceláře se objeví v mobilu hned.
      let timer;
      DB.subscribe((store, row) => {
        if (store === 'orders' && row.data && row.data.kind === 'inbound' && row.data.status === 'open' && !state.inbound.some(o => o.id === row.id)) {
          toast(`Nová paleta k příjmu: ${inboundTitle(row.data)}`, 5000); beep(true);
        }
        if (store === 'orders' && row.data && row.data.kind !== 'inbound' && row.data.status === 'new' && !state.orders.some(o => o.id === row.id)) {
          toast(`${isSample(row.data) ? 'Nové vzorky' : 'Nová objednávka'} ${row.data.no} (${row.data.customer || 'bez odběratele'})`, 5000); beep(true);
        }
        clearTimeout(timer); timer = setTimeout(async () => { await loadAll(); if ($('#dlg').classList.contains('hidden') && $('#scanModal').classList.contains('hidden')) render(); }, 300);
      });
    }
    $$('[data-perm]').forEach(a => a.classList.toggle('hidden', !can(a.dataset.perm)));
    try { await loadAll(); } catch (err) { $('#view').innerHTML = `<div class="card"><h2>Nelze načíst data</h2><p>${esc(err.message)}</p><p class="muted small">Zkontroluj, že je v Supabase spuštěné <span class="mono">schema.sql</span>, nebo v Nastavení databázi odpoj.</p><a class="btn" href="#/nastaveni">Nastavení</a></div>`; }
    await render();
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('sw.js').then(reg => {
        swReg = reg;
        const watch = (w) => { if (!w) return; w.addEventListener('statechange', () => { if (w.state === 'activated' && navigator.serviceWorker.controller) showUpdateBar(); }); };
        reg.addEventListener('updatefound', () => { if (reg.active) watch(reg.installing); }); // při úplně prvním načtení lištu neukazovat
        // Nová verze se hledá při každém návratu do appky (mobil ji nechává běžet na pozadí).
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
      }).catch(() => {});
    }
  })();
})();
