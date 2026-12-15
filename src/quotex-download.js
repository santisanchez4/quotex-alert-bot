// In-page downloader of Quotex 1m history, persisted in IndexedDB ("qxdata" / store "m1", key = asset).
// Paste after src/quotex-hook.js (needs window.__qxSock). Works alongside QXE (uses QXE.withLock if present).
// Usage:
//   await QD.assets()                       -> non-OTC instruments seen in the last instruments/list push (+ payout)
//   await QD.download(["EURUSD",...], 45)   -> downloads `days` of 1m candles per asset, merges into IndexedDB
//   await QD.load()                         -> QD.data = {asset: [[t,o,h,l,c], ...]} from IndexedDB
// Protocol notes: history/load only answers for the asset selected with instruments/update; a 3000 s window
// returns 49 candles, so windows step by 2880 s; 4–6 parallel requests are fine.
(() => {
  const P = 38; // index % 100 tag for our requests
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sock = () => window.__qxSock;
  const send = m => { const s = sock(); if (s && s.readyState === 1) s.send(m); else throw new Error("socket not open"); };
  const lockFn = fn => (window.QXE && QXE.withLock ? QXE.withLock(fn) : fn());
  const waiters = new Map(); let seq = 0, expectList = false, attached = null;
  let lastList = (window.QD && window.QD.lastList && window.QD.lastList()) || null; // keep the list across re-injections

  function handler(ev) {
    let d = ev.data;
    if (typeof d === "string") { if (d.includes("instruments/list")) expectList = true; return; }
    if (!(d instanceof ArrayBuffer)) return;
    d = new TextDecoder().decode(d); if (d.charCodeAt(0) === 4) d = d.slice(1);
    try {
      if (expectList && d[0] === "[") { expectList = false; const j = JSON.parse(d); if (Array.isArray(j[0]) && typeof j[0][1] === "string") { lastList = { t: Date.now(), list: j }; return; } }
      if (d[0] !== "{" || !d.includes('"index"')) return;
      const j = JSON.parse(d); if (!j.index || j.index % 100 !== P || !Array.isArray(j.data)) return;
      const w = waiters.get(j.index); if (w) { waiters.delete(j.index); w(j.data); }
    } catch (e) {}
  }
  function attach() { const s = sock(); if (s && s !== attached) { if (attached) attached.removeEventListener("message", handler); attached = s; s.addEventListener("message", handler); } }
  attach(); setInterval(attach, 3000);

  function req(asset, end) {
    const index = (end * 1000 + (++seq % 1000)) * 100 + P;
    return new Promise(res => {
      waiters.set(index, res);
      try { send(`42["history/load",{"asset":"${asset}","index":${index},"time":${end},"offset":3000,"period":60}]`); } catch (e) { waiters.delete(index); res(null); return; }
      setTimeout(() => { if (waiters.delete(index)) res(null); }, 8000);
    });
  }

  // ── IndexedDB ──
  const db = () => new Promise((res, rej) => { const r = indexedDB.open("qxdata", 1); r.onupgradeneeded = () => r.result.createObjectStore("m1"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  async function idb(mode, fn) { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction("m1", mode); const st = tx.objectStore("m1"); const out = fn(st); tx.oncomplete = () => res(out instanceof IDBRequest ? out.result : out); tx.onerror = () => rej(tx.error); }); }
  const getAsset = a => idb("readonly", s => s.get(a));
  const putAsset = (a, rows) => idb("readwrite", s => s.put(rows, a));
  const keys = () => idb("readonly", s => s.getAllKeys());

  const uiAsset = () => { const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "Comprar"); let p = b; for (let i = 0; i < 12 && p; i++) { p = p.parentElement; const m = p && p.innerText.match(/^([A-Z]{3})\/([A-Z]{3})/); if (m) return m[1] + m[2]; } return "EURUSD"; };

  async function downloadOne(asset, days, par, log) {
    const nowS = Math.floor(Date.now() / 1000), start = nowS - days * 86400;
    const old = (await getAsset(asset)) || [];
    const have = new Set(old.map(r => r[0]));
    const ends = []; for (let e = nowS; e > start; e -= 2880) ends.push(e);
    // skip windows already fully covered (all 48 minutes present) — except the last 2 h, always refreshed
    const todo = ends.filter(e => { if (nowS - e < 7200) return true; const m0 = Math.floor((e - 2880) / 60) * 60; let n = 0; for (let t = m0; t < e - 60; t += 60) if (have.has(t)) n++; return n < 40; });
    const got = new Map(old.map(r => [r[0], r]));
    let fails = 0;
    await lockFn(async () => {
      send(`42["instruments/update",{"asset":"${asset}","period":60}]`); await sleep(500);
      for (let i = 0; i < todo.length; i += par) {
        const batch = todo.slice(i, i + par);
        const res = await Promise.all(batch.map(e => req(asset, e)));
        res.forEach(d => { if (d === null) fails++; else d.forEach(k => got.set(k.time, [k.time, k.open, k.high, k.low, k.close])); });
        if (fails > 30) { log(`${asset}: too many timeouts, stopping early`); break; }
      }
      try { send(`42["instruments/update",{"asset":"${uiAsset()}","period":60}]`); } catch (e) {}
    });
    const rows = [...got.values()].sort((x, y) => x[0] - y[0]);
    await putAsset(asset, rows);
    log(`${asset}: ${todo.length} windows, ${fails} timeouts, ${rows.length} candles (${new Date(rows[0][0] * 1000).toISOString().slice(0, 10)} → ${new Date(rows[rows.length - 1][0] * 1000).toISOString().slice(0, 16)})`);
    return rows.length;
  }

  const QD = {
    data: {}, log: [], progress: null,
    async assets(waitMs = 70000) {
      const t0 = Date.now(); while (!lastList && Date.now() - t0 < waitMs) await sleep(1000);
      if (!lastList) return null;
      return lastList.list.filter(x => Array.isArray(x) && typeof x[1] === "string" && !x[1].includes("_otc"))
        .map(x => ({ a: x[1], name: x[2], type: x[3], payout: x[5], open: !!x[14] }));
    },
    lastList: () => lastList,
    async download(assets, days = 45, par = 5) {
      const log = s => { QD.log.push(new Date().toISOString().slice(11, 19) + " " + s); console.log("[QD] " + s); };
      for (const [i, a] of assets.entries()) { QD.progress = `${i + 1}/${assets.length} ${a}`; try { await downloadOne(a, days, par, log); } catch (e) { log(`${a}: ERROR ${e.message}`); } }
      QD.progress = "done"; return QD.log.slice(-assets.length);
    },
    async load(only) { const ks = only || await keys(); for (const k of ks) QD.data[k] = await getAsset(k); return Object.fromEntries(Object.entries(QD.data).map(([k, v]) => [k, v ? v.length : 0])); },
    keys, getAsset,
  };
  window.QD = QD;
  return "QD ready";
})();
