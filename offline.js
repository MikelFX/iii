/* Práce bez internetu se společnou databází (Supabase).
 *
 *  - Net          : jestli je teď spojení (zjišťuje se podle skutečných požadavků, ne jen podle ikonky wifi).
 *  - OfflineCache : kopie dat v zařízení (IndexedDB 'imco-sklad-offline'), fronta neodeslaných změn a seznam rozporů.
 *  - SyncDB       : stejné rozhraní jako RemoteDB. Čte z databáze, bez spojení z kopie v zařízení.
 *                   Zápis bez spojení jde do fronty, po připojení se fronta odešle ve stejném pořadí.
 *
 * Sloučení při odeslání (nic se tiše nepřepíše): každá změna ve frontě si pamatuje, jak záznam vypadal předtím (base).
 * Při odeslání se porovná base / moje změna / aktuální stav v databázi:
 *   - pole, které jsem neměnil, zůstane z databáze; pole, které změnil jen jsem já, se zapíše;
 *   - stavy skladu a šarží se sčítají jako rozdíly (já vydal 3, kolega 2 → odečte se 5);
 *   - když stejné pole změnili oba jinak, platí moje změna a do „Ke kontrole“ se zapíše, co tam bylo, s možností vrátit;
 *   - záporný stav po sloučení, přečíslovaný doklad, odmítnutý zápis a smazání se ukážou také v „Ke kontrole“.
 */
const Net = (() => {
  const fns = new Set();
  let online = typeof navigator === 'undefined' || navigator.onLine !== false;
  let lastTry = 0;
  return {
    get online() { return online; },
    /** Smí se teď zkusit databáze? Bez spojení se to zkouší nejvýš jednou za 15 s, ať se aplikace nezasekává. */
    canTry() { if (typeof navigator !== 'undefined' && navigator.onLine === false) return false; return online || Date.now() - lastTry > 15000; },
    tried() { lastTry = Date.now(); },
    set(v) { lastTry = Date.now(); if (v === online) return; online = v; fns.forEach(f => { try { f(v); } catch (_) {} }); },
    on(fn) { fns.add(fn); return () => fns.delete(fn); }
  };
})();

/** fetch pro Supabase: časový limit (wifi bez internetu jinak čeká donekonečna) a hlášení stavu spojení. */
function netFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) { Net.set(false); return Promise.reject(new TypeError('Failed to fetch (offline)')); }
  const long = /\/functions\/v1\//.test(url); // AI rozpoznání objednávky může trvat déle
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), long ? 90000 : 12000);
  if (init.signal) { if (init.signal.aborted) ctrl.abort(); else init.signal.addEventListener('abort', () => ctrl.abort()); }
  return fetch(input, { ...init, signal: ctrl.signal })
    .then(r => { clearTimeout(t); Net.set(true); return r; })
    .catch(e => { clearTimeout(t); Net.set(false); throw new TypeError('Failed to fetch: ' + (e && e.message || e)); });
}

const OfflineCache = (() => {
  const NAME = 'imco-sklad-offline', VERSION = 1;
  const DATA = ['products', 'movements', 'orders', 'settings', 'photos'];
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        ['products', 'movements', 'orders'].forEach(s => { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' }); });
        ['settings', 'photos', 'meta'].forEach(s => { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'key' }); });
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        if (!db.objectStoreNames.contains('conflicts')) db.createObjectStore('conflicts', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  const p = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
  function tx(stores, mode, fn) {
    return open().then(db => new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode); let out;
      try { out = fn(t); } catch (err) { reject(err); return; }
      t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
    }));
  }
  /** Fotky škod (settings 'photo:…') jsou zvlášť, aby se nenačítaly se všemi nastaveními. */
  const phys = (store, key) => store === 'settings' && String(key).startsWith('photo:') ? 'photos' : store;
  const keyOf = (store, o) => store === 'settings' ? o.key : o.id;
  return {
    keyOf,
    async getAll(store) { const db = await open(); return p(db.transaction(store).objectStore(store).getAll()); },
    async get(store, key) { const s = phys(store, key); const db = await open(); return p(db.transaction(s).objectStore(s).get(key)); },
    put(store, o) { const s = phys(store, keyOf(store, o)); return tx(s, 'readwrite', t => t.objectStore(s).put(o)); },
    putMany(store, list) { return tx(store, 'readwrite', t => list.forEach(o => t.objectStore(store).put(o))); },
    del(store, key) { const s = phys(store, key); return tx(s, 'readwrite', t => t.objectStore(s).delete(key)); },
    clear(store) { return tx(store, 'readwrite', t => t.objectStore(store).clear()); },
    /** Nahradí kopii čerstvými daty z databáze; záznamy s neodeslanou změnou (keep) zůstanou v podobě ze zařízení. */
    replaceAll(store, rows, keep) {
      return tx(store, 'readwrite', t => {
        const s = t.objectStore(store);
        s.openCursor().onsuccess = (e) => {
          const c = e.target.result;
          if (c) { if (!keep.has(c.primaryKey)) c.delete(); c.continue(); return; }
          rows.forEach(o => { if (!keep.has(keyOf(store, o))) s.put(o); });
        };
      });
    },
    async wipe() { return tx([...DATA, 'outbox', 'conflicts', 'meta'], 'readwrite', t => [...DATA, 'outbox', 'conflicts', 'meta'].forEach(s => t.objectStore(s).clear())); },
    // fronta změn
    async ops() { return this.getAll('outbox'); },
    addOp(op) { return tx('outbox', 'readwrite', t => t.objectStore('outbox').add(op)); },
    updateOp(op) { return tx('outbox', 'readwrite', t => t.objectStore('outbox').put(op)); },
    removeOp(seq) { return tx('outbox', 'readwrite', t => t.objectStore('outbox').delete(seq)); },
    async firstOp() { const db = await open(); return new Promise((res, rej) => { const r = db.transaction('outbox').objectStore('outbox').openCursor(); r.onsuccess = () => res(r.result ? r.result.value : null); r.onerror = () => rej(r.error); }); },
    // rozpory
    async conflicts() { return (await this.getAll('conflicts')).sort((a, b) => a.ts - b.ts); },
    addConflict(c) { return tx('conflicts', 'readwrite', t => t.objectStore('conflicts').put(c)); },
    removeConflict(id) { return tx('conflicts', 'readwrite', t => t.objectStore('conflicts').delete(id)); },
    async meta(key) { const db = await open(); const r = await p(db.transaction('meta').objectStore('meta').get(key)); return r ? r.value : undefined; },
    setMeta(key, value) { return tx('meta', 'readwrite', t => t.objectStore('meta').put({ key, value })); }
  };
})();

/* ---------- Tříbodové sloučení ---------- */
const SyncMerge = (() => {
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const norm = (v) => v === undefined ? null : v;
  const stable = (v) => JSON.stringify(norm(v), (k, x) => isObj(x) ? Object.keys(x).sort().reduce((o, kk) => { if (x[kk] !== undefined) o[kk] = x[kk]; return o; }, {}) : x);
  const eq = (a, b) => stable(a) === stable(b);
  const clone = (v) => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  const r3 = (n) => Math.round(Number(n) * 1000) / 1000;
  const hasIds = (arrs) => arrs.every(a => a.every(x => isObj(x) && x.id != null));
  const startsWith = (a, b) => a.length >= b.length && b.every((x, i) => eq(a[i], x));
  const SKIP = new Set(['_ops']);

  /** Které číselné hodnoty se sčítají jako rozdíly (stav skladu, množství v šaržích). */
  const additive = (store, path) => store === 'products' && (
    (path.length === 2 && path[0] === 'stocks') || (path.length === 1 && path[0] === 'stock') ||
    (path.length === 3 && path[0] === 'batches' && path[2] === 'qty'));
  const isBatches = (store, path) => store === 'products' && path.length === 1 && path[0] === 'batches';

  function merge(store, b, l, r, path, out) {
    if (eq(l, b)) return clone(r);
    if (eq(r, b)) return clone(l);
    if (eq(l, r)) return clone(l);
    const last = path[path.length - 1];
    if (last === 'updatedAt') return Math.max(Number(l) || 0, Number(r) || 0);
    if (additive(store, path) && [b, l, r].every(x => x == null || typeof x === 'number')) return r3((Number(r) || 0) + (Number(l) || 0) - (Number(b) || 0));
    if (isObj(l) && isObj(r) && (b == null || isObj(b))) {
      const bb = b || {}; const res = {};
      for (const k of new Set([...Object.keys(r), ...Object.keys(l)])) {
        if (SKIP.has(k)) continue;
        const v = merge(store, bb[k], l[k], r[k], [...path, k], out);
        if (v !== undefined) res[k] = v;
      }
      return res;
    }
    if (Array.isArray(l) && Array.isArray(r)) {
      const B = Array.isArray(b) ? b : [];
      if (hasIds([B, l, r])) return mergeById(store, B, l, r, path, out);
      if (startsWith(l, B) && startsWith(r, B)) return [...clone(r), ...clone(l.slice(B.length))]; // seznamy, do kterých se jen přidává (skeny)
    }
    out.push({ path, mine: clone(l), theirs: clone(r) });
    return clone(l);
  }
  function mergeById(store, B, L, R, path, out) {
    const m = (a) => new Map(a.map(x => [String(x.id), x]));
    const Bm = m(B), Lm = m(L), Rm = m(R);
    const ids = [...R.map(x => String(x.id)), ...L.map(x => String(x.id)).filter(id => !Rm.has(id))];
    for (const id of Bm.keys()) if (!ids.includes(id) && (Lm.has(id) || Rm.has(id))) ids.push(id);
    const batches = isBatches(store, path); const res = [];
    for (const id of ids) {
      let b = Bm.get(id), l = Lm.get(id), r = Rm.get(id);
      if (batches) { // vyčerpaná šarže = množství 0, aby se rozdíly sečetly
        const tpl = b || l || r;
        if (!l) l = { ...tpl, qty: 0 }; if (!r) r = { ...tpl, qty: 0 }; if (!b) b = { ...tpl, qty: 0 };
        const v = merge(store, b, l, r, [...path, { id }], out);
        if (v && Number(v.qty) > 0) res.push(v);
        continue;
      }
      if (!l && !r) continue;
      if (b && !l) { if (eq(r, b)) continue; out.push({ path: [...path, { id }], mine: null, theirs: clone(r) }); res.push(clone(r)); continue; }
      if (b && !r) { if (eq(l, b)) continue; out.push({ path: [...path, { id }], mine: clone(l), theirs: null }); res.push(clone(l)); continue; }
      res.push(merge(store, b, l, r, [...path, { id }], out));
    }
    return res;
  }
  /** Sloučí celý záznam. Vrací { value, fields:[{path, mine, theirs}] }. */
  function mergeRecord(store, base, mine, theirs) {
    const fields = [];
    const value = merge(store, base, mine, theirs, [], fields);
    if (store === 'products' && value && value.stocks) value.stock = r3(Object.values(value.stocks).reduce((s, x) => s + (Number(x) || 0), 0));
    return { value, fields };
  }
  function setPath(obj, path, v) {
    let cur = obj;
    for (let i = 0; i < path.length; i++) {
      const seg = path[i], lastSeg = i === path.length - 1;
      if (isObj(seg)) {
        if (!Array.isArray(cur)) return;
        const idx = cur.findIndex(x => x && String(x.id) === String(seg.id));
        if (lastSeg) { if (v == null) { if (idx >= 0) cur.splice(idx, 1); } else if (idx >= 0) cur[idx] = v; else cur.push(v); return; }
        if (idx < 0) return; cur = cur[idx];
      } else {
        if (lastSeg) { if (v === undefined) delete cur[seg]; else cur[seg] = v; return; }
        if (cur[seg] == null) cur[seg] = {}; cur = cur[seg];
      }
    }
  }
  return { mergeRecord, eq, clone, setPath, stable };
})();

/* ---------- Čísla dokladů vytvořená bez internetu ----------
 * Dvě zařízení bez spojení můžou dát stejné číslo (např. V-CZ-2026-0042). Při odeslání se řada posune
 * za poslední číslo v databázi a doklady z tohoto zařízení dostanou nová čísla (ukáže se v „Ke kontrole“). */
const SyncNumbers = (() => {
  const SEQ = /^(seq_[A-Z]{2}|orderSeq|invoiceSeq_[A-Z]{2}|deliverySeq_[A-Z]{2})$/;
  const RX = /^([A-Z]{1,3})-(?:([A-Z]{2})-)?(\d{4})-(\d+)$/;
  /** Ke které číselné řadě patří text čísla dokladu. */
  function parse(s) {
    if (typeof s !== 'string') return null; const m = s.match(RX); if (!m) return null;
    const [, pre, wh, year, num] = m;
    let seq;
    if (pre === 'O' && !wh) seq = 'orderSeq';
    else if (!wh) return null;
    else if (pre === 'FA') seq = 'invoiceSeq_' + wh;
    else if (pre === 'DL') seq = 'deliverySeq_' + wh;
    else if (['P', 'V', 'I', 'K', 'T', 'SP', 'S'].includes(pre)) seq = 'seq_' + wh;
    else return null;
    return { seq, n: Number(num), make: (n) => `${pre}-${wh ? wh + '-' : ''}${year}-${String(n).padStart(num.length, '0')}` };
  }
  /** Přepíše v objektu čísla dokladů podle posunů [{seq, from, to, shift}]. Vrací seznam změn [{old, now}]. */
  function remap(obj, shifts, changes = []) {
    if (!obj || typeof obj !== 'object' || !shifts.length) return changes;
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === 'string') {
        const p = parse(v); if (!p) continue;
        const s = shifts.find(x => x.seq === p.seq && p.n > x.from && p.n <= x.to);
        if (s) { const now = p.make(p.n + s.shift); obj[k] = now; if (!changes.some(c => c.old === v)) changes.push({ old: v, now }); }
      } else if (v && typeof v === 'object') remap(v, shifts, changes);
    }
    return changes;
  }
  return { isSeq: (key) => SEQ.test(String(key)), parse, remap };
})();

/* ---------- Popisky pro člověka ---------- */
const SyncText = (() => {
  const MOVE = { receipt: 'Příjem', issue: 'Výdej', inventory: 'Inventura', adjust: 'Korekce', transfer: 'Přesun', damage: 'Škoda' };
  const ORDER_ST = { new: 'nová', preparing: 'připravuje se', ready: 'připraveno', done: 'vydáno', cancelled: 'zrušeno', open: 'čeká na sklad', counting: 'počítá se', checked: 'spočítáno' };
  const FIELDS = { status: 'stav', customer: 'odběratel', note: 'poznámka', items: 'položka', name: 'název', code: 'kód', price: 'cena Kč', priceEur: 'cena €', qty: 'množství', picked: 'vydáno',
    slot: 'místo palety', supplier: 'dodavatel', wh: 'sklad', unit: 'jednotka', location: 'umístění', minStock: 'minimum', packs: 'balení', vat: 'DPH', category: 'kategorie',
    expected: 'očekáváno', custAddress: 'adresa odběratele', custIco: 'IČO', custDic: 'DIČ', lot: 'trvanlivost', weights: 'váhy', stocks: 'stav skladu', batches: 'šarže', value: 'hodnota',
    preparedBy: 'připravil', invoiceNo: 'číslo faktury', deliveryNo: 'číslo dodacího listu', scans: 'skeny', pallets: 'palety', checks: 'kontroly', useBy: 'trvanlivost' };
  function label(store, o, key) {
    if (store === 'products') return 'Produkt ' + (o && o.name ? o.name : key);
    if (store === 'orders') return (o && o.kind === 'inbound' ? 'Paleta ' : 'Objednávka ') + (o && o.no ? o.no : (o && (o.customer || o.supplier)) || 'nová');
    if (store === 'movements') return (MOVE[o && o.type] || 'Doklad') + ' ' + (o && o.docNo || '');
    if (store === 'settings') { const k = String(key); if (k.startsWith('photo:')) return 'Fotka škody'; if (SyncNumbers.isSeq(k)) return 'Číslování dokladů'; if (k === 'invoice') return 'Nastavení fakturace'; return 'Nastavení'; }
    return store + ' ' + key;
  }
  function pathLabel(path, rec) {
    const out = [];
    let cur = rec;
    for (const seg of path) {
      if (seg && typeof seg === 'object') {
        const it = Array.isArray(cur) ? cur.find(x => x && String(x.id) === String(seg.id)) : null;
        if (it && it.name) out.push(it.name); else if (it && it.wh && it.useBy !== undefined) out.push('šarže ' + (it.useBy || 'bez data'));
        cur = it;
      } else { out.push(FIELDS[seg] || seg); cur = cur && cur[seg]; }
    }
    return out.join(' · ') || 'záznam';
  }
  function value(v, path) {
    if (v == null || v === '') return '(prázdné)';
    const last = path && path[path.length - 1];
    if (last === 'status' && ORDER_ST[v]) return ORDER_ST[v];
    if (typeof v === 'number') return v.toLocaleString('cs-CZ');
    if (typeof v === 'string') return v.length > 80 ? v.slice(0, 80) + '…' : v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (v.name) return v.name + (v.picked != null ? ` (vydáno ${v.picked})` : v.qty != null ? ` (${v.qty})` : '');
      if (v.useBy !== undefined && v.qty != null) return `${v.qty} · trvanlivost ${v.useBy || 'bez data'}`;
    }
    const s = JSON.stringify(v); return s.length > 80 ? s.slice(0, 80) + '…' : s;
  }
  return { label, pathLabel, value, MOVE };
})();

/* ---------- Databáze s prací bez internetu ---------- */
function SyncDB(remote, client) {
  const C = OfflineCache; const M = SyncMerge;
  const fns = new Set();
  let pendingKeys = new Set(); let pendingN = 0; let conflictsN = 0; let flushing = null; let lastSync = null; let probeTimer = null;
  const uidLocal = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const transient = (e) => !!(e && (e.offline || e.auth));
  const k = (store, key) => store + '\u0000' + key;
  const emit = (ev) => fns.forEach(f => { try { f(ev); } catch (_) {} });

  async function refresh() {
    const ops = await C.ops(); const set = new Set();
    for (const op of ops) for (const [s, key] of opKeys(op)) set.add(k(s, key));
    pendingKeys = set; pendingN = ops.filter(op => !op.quiet).length;
    conflictsN = (await C.conflicts()).length;
    try { lastSync = await C.meta('lastSync') || lastSync; } catch (_) {}
    emit({ type: 'status' });
  }
  function opKeys(op) {
    if (op.kind === 'movement') return [['movements', op.movement.id], ...op.products.map(x => ['products', x.value.id])];
    return [[op.store, op.key]];
  }
  const isPending = (store, key) => pendingKeys.has(k(store, key));
  async function outboxEmpty() { return !(await C.firstOp()); }

  async function queue(op) {
    op.uid = uidLocal(); op.ts = Date.now(); op.by = (window.__imcoUser || null);
    await C.addOp(op);
    await refresh();
    scheduleFlush(50);
  }
  let flushTimer = null;
  function scheduleFlush(ms = 500) { clearTimeout(flushTimer); flushTimer = setTimeout(() => { if (Net.canTry()) flush(); }, ms); }

  /** Po ztrátě spojení se každých 20 s zkusí, jestli už je zpátky. */
  function startProbe() {
    if (probeTimer) return;
    probeTimer = setInterval(async () => {
      if (Net.online) { clearInterval(probeTimer); probeTimer = null; return; }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      try { await remote.probe(); Net.set(true); } catch (_) { Net.set(false); }
    }, 20000);
  }
  Net.on((on) => { if (on) { flush(); emit({ type: 'online' }); } else startProbe(); emit({ type: 'status' }); });
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => { Net.tried(); remote.probe().then(() => Net.set(true), () => Net.set(false)); });
    window.addEventListener('offline', () => Net.set(false));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && pendingN) scheduleFlush(300); });
    setInterval(() => { if (pendingKeys.size && Net.canTry() && !flushing) flush(); }, 30000);
  }
  if (!Net.online) startProbe();

  /** Zapíše do databáze; když to nejde kvůli spojení, vrátí false (a zařadí se do fronty). Jiné chyby (oprávnění) vyhodí. */
  async function tryDirect(fn) {
    if (!Net.canTry() || !(await outboxEmpty())) return false;
    Net.tried();
    try { await fn(); Net.set(true); return true; }
    catch (e) { if (!transient(e)) throw e; if (e.offline) Net.set(false); return false; }
  }

  // ----- odeslání fronty -----
  async function addConflict(c) { await C.addConflict({ id: uidLocal(), ts: Date.now(), ...c }); }
  /** Sloučí jeden záznam s databází. Vrací hodnotu k zápisu, nebo null (nic nezapisovat). */
  async function mergeWith(store, key, base, mine, op, theirs) {
    const label = SyncText.label(store, mine, key);
    if (theirs && Array.isArray(theirs._ops) && theirs._ops.includes(op.uid)) return null; // už zapsáno (odpověď se ztratila)
    if (!theirs && base) { await addConflict({ type: 'deleted', store, key, label, value: mine, opTs: op.ts }); return null; }
    let value, fields = [];
    if (!theirs) value = M.clone(mine);
    else ({ value, fields } = M.mergeRecord(store, base, mine, theirs));
    if (store !== 'settings') value._ops = [...((theirs && theirs._ops) || []).slice(-9), op.uid];
    if (fields.length) await addConflict({ type: 'merge', store, key, label, opTs: op.ts, fields: fields.map(f => ({ path: f.path, label: SyncText.pathLabel(f.path, mine), mine: f.mine, theirs: f.theirs })) });
    if (store === 'products' && value.stocks) {
      for (const [wh, q] of Object.entries(value.stocks)) {
        if (Number(q) < 0 && !(Number((theirs && theirs.stocks || {})[wh]) < 0)) await addConflict({ type: 'negative', store, key, label, wh, qty: q, unit: value.unit, opTs: op.ts });
      }
    }
    return value;
  }
  async function processOp(op) {
    const shifts = (await C.meta('shifts')) || [];
    const changes = [];
    if (op.kind === 'movement') {
      SyncNumbers.remap(op.movement, shifts, changes);
      if (!op.productsDone) {
        const ids = op.products.map(x => x.value.id);
        const now = await remote.getMany('products', ids);
        const write = [];
        for (const x of op.products) {
          const v = await mergeWith('products', x.value.id, x.base, x.value, op, now.find(r => r.id === x.value.id));
          if (v) write.push(v);
        }
        if (write.length) await remote.putMany('products', write);
        op.productsDone = true; await C.updateOp(op);
      }
      await remote.put('movements', op.movement);
    } else if (op.kind === 'del') {
      const theirs = await remote.get(op.store, op.key);
      if (theirs) {
        const strip = (o) => { if (!o) return o; const c = M.clone(o); delete c._ops; delete c.updatedAt; return c; };
        if (op.base && M.eq(strip(theirs), strip(op.base))) await remote.del(op.store, op.key);
        else await addConflict({ type: 'notDeleted', store: op.store, key: op.key, label: op.label, opTs: op.ts });
      }
    } else if (op.store === 'settings') {
      const key = op.key;
      if (SyncNumbers.isSeq(key)) {
        const theirs = await remote.get('settings', key);
        const B = Number(op.base && op.base.value) || 0, L = Number(op.value.value) || 0, R = Number(theirs && theirs.value) || 0;
        if (R > B && L > B) {
          const shift = R - B;
          const list = shifts.filter(s => !(s.seq === key && s.from === B));
          list.push({ seq: key, from: B, to: L, shift });
          await C.setMeta('shifts', list);
          await remote.put('settings', { key, value: L + shift });
        } else await remote.put('settings', { key, value: Math.max(L, R) });
      } else if (key.startsWith('photo:')) await remote.put('settings', op.value);
      else {
        const theirs = await remote.get('settings', key);
        const v = theirs && op.base ? (await mergeWith('settings', key, op.base, op.value, op, theirs)) : op.value;
        if (v) await remote.put('settings', v);
      }
    } else {
      SyncNumbers.remap(op.value, shifts, changes);
      const theirs = await remote.get(op.store, op.key);
      const v = await mergeWith(op.store, op.key, op.base, op.value, op, theirs);
      if (v) await remote.put(op.store, v);
    }
    for (const c of changes) {
      const seen = (await C.meta('renumbered')) || [];
      if (seen.includes(c.old)) continue;
      await C.setMeta('renumbered', [...seen, c.old].slice(-200));
      await addConflict({ type: 'renumbered', label: op.label, old: c.old, now: c.now, opTs: op.ts });
    }
  }
  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      let done = 0;
      emit({ type: 'status' });
      while (true) {
        const op = await C.firstOp(); if (!op) break;
        try { Net.tried(); await processOp(op); Net.set(true); }
        catch (e) {
          if (transient(e)) {
            if (e.offline) Net.set(false);
            if (e.auth && client) { try { await client.auth.refreshSession(); } catch (_) {} }
            break;
          }
          await addConflict({ type: 'rejected', label: op.label, message: e.message, op, opTs: op.ts });
        }
        await C.removeOp(op.seq); done++;
        await refresh();
      }
      if (await outboxEmpty()) { await C.setMeta('shifts', []); }
      if (done) { lastSync = Date.now(); await C.setMeta('lastSync', lastSync); emit({ type: 'synced', count: done }); }
    })().catch(() => {}).finally(async () => { flushing = null; await refresh(); });
    return flushing;
  }

  const api = {
    name: 'remote',
    async getAll(store) {
      if (store === 'drafts') return LocalDB.getAll(store);
      if (Net.canTry()) {
        Net.tried();
        try {
          const rows = await remote.getAll(store); Net.set(true);
          if (!rows.length && store !== 'settings' && client) { // prázdná odpověď bez přihlášení = spojení se nepovedlo, kopii nemazat
            const { data } = await client.auth.getSession();
            if (!data || !data.session) { const e = new Error('Nepřihlášeno'); e.auth = true; throw e; }
          }
          const keep = new Set([...pendingKeys].filter(x => x.startsWith(store + '\u0000')).map(x => x.slice(store.length + 1)));
          await C.replaceAll(store, rows, keep);
          if (pendingKeys.size) scheduleFlush(200);
          return keep.size ? C.getAll(store) : rows;
        } catch (e) { if (!transient(e)) throw e; if (e.offline) Net.set(false); }
      }
      return C.getAll(store);
    },
    async get(store, key) {
      if (store === 'drafts') return LocalDB.get(store, key);
      if (!isPending(store, key) && Net.canTry()) {
        Net.tried();
        try {
          const v = await remote.get(store, key); Net.set(true);
          if (v) await C.put(store, v); else await C.del(store, key);
          return v;
        } catch (e) { if (!transient(e)) throw e; if (e.offline) Net.set(false); }
      }
      return C.get(store, key);
    },
    async put(store, obj) {
      if (store === 'drafts') return LocalDB.put(store, obj);
      if (await tryDirect(() => remote.put(store, obj))) { await C.put(store, obj); return; }
      const key = C.keyOf(store, obj);
      const base = (await C.get(store, key)) || null;
      await C.put(store, obj);
      await queue({ kind: 'put', store, key, base, value: M.clone(obj), label: SyncText.label(store, obj, key), quiet: store === 'settings' && SyncNumbers.isSeq(key) });
    },
    async del(store, key) {
      if (store === 'drafts') return LocalDB.del(store, key);
      if (await tryDirect(() => remote.del(store, key))) { await C.del(store, key); return; }
      const base = (await C.get(store, key)) || null;
      await C.del(store, key);
      await queue({ kind: 'del', store, key, base, label: 'Smazání: ' + SyncText.label(store, base, key) });
    },
    async clear(store) {
      if (store === 'drafts') return LocalDB.clear(store);
      if (!(await tryDirect(() => remote.clear(store)))) throw new Error('Bez internetu to nejde. Zkus to znovu po připojení.');
      await C.clear(store);
    },
    async applyMovement(movement, products) {
      if (await tryDirect(() => remote.applyMovement(movement, products))) { await C.putMany('products', products); await C.put('movements', movement); return; }
      const items = [];
      for (const p of products) items.push({ base: (await C.get('products', p.id)) || null, value: M.clone(p) });
      await C.putMany('products', products); await C.put('movements', movement);
      await queue({ kind: 'movement', movement: M.clone(movement), products: items, label: SyncText.label('movements', movement) });
    },
    async importAll(data, opts) {
      if (!(await tryDirect(() => remote.importAll(data, opts)))) throw new Error('Bez internetu to nejde. Zkus to znovu po připojení.');
    },
    subscribe(onChange) {
      return remote.subscribe((store, row) => {
        (async () => {
          try {
            if (!isPending(store, row.id)) { if (row.data) await C.put(store, row.data); else if (row.id) await C.del(store, row.id); }
          } catch (_) {}
          onChange(store, row);
        })();
      });
    },
    sync: {
      on(fn) { fns.add(fn); return () => fns.delete(fn); },
      status() { return { online: Net.online, pending: pendingN, pendingAll: pendingKeys.size, conflicts: conflictsN, syncing: !!flushing, lastSync }; },
      async ops() { return (await C.ops()).filter(op => !op.quiet); },
      conflicts: () => C.conflicts(),
      /** Zkusí hned spojení a odeslání. */
      async now() {
        Net.tried();
        try { await remote.probe(); Net.set(true); } catch (e) { Net.set(false); return false; }
        await flush(); return true;
      },
      /** Vyřeší položku z „Ke kontrole“. action: ok | theirs | restore | delete | retry */
      async resolve(id, action) {
        const c = (await C.conflicts()).find(x => x.id === id); if (!c) return;
        if (action === 'theirs' && c.fields) {
          const cur = await api.get(c.store, c.key);
          if (cur) { c.fields.forEach(f => M.setPath(cur, f.path, M.clone(f.theirs))); cur.updatedAt = Date.now(); await api.put(c.store, cur); }
        } else if (action === 'restore' && c.value) { const v = M.clone(c.value); delete v._ops; await C.del(c.store, c.key); await api.put(c.store, v); }
        else if (action === 'delete') await api.del(c.store, c.key);
        else if (action === 'retry' && c.op) { const op = M.clone(c.op); delete op.seq; await C.addOp(op); }
        await C.removeConflict(id); await refresh();
        if (action === 'retry') scheduleFlush(50);
      },
      flush,
      /** Při odhlášení: smaže kopii dat v zařízení (fronta musí být prázdná). */
      async wipe() { await C.wipe(); await refresh(); }
    }
  };
  refresh().then(() => { if (pendingKeys.size) scheduleFlush(1000); });
  return api;
}
