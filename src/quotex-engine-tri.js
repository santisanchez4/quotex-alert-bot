// In-page DEMO forward test of the triangular-divergence signal found by src/quotex-research2.js (non-OTC forex).
// For each cross XY: d = ln(XY close) − ln(synthetic from the USD legs) on 1m closes;
// z = (d − mean of the previous W d's) / their std. |z| ≥ K at a candle close → bet the cross converges
// (z > 0 → PUT, z < 0 → CALL), entry at the next minute's first tick, expiry CFG.expiry seconds.
// Paste into the Quotex DEMO tab after src/quotex-hook.js has set window.__qxSock.
// - Every signal is recorded on paper (entry = first tick at/after the minute, exit = last tick at/before
//   entry minute + expiry), whether or not an order is placed.
// - A $1 DEMO order is placed only when CFG.demoOrders is true, the asset is in CFG.trade, its payout >= CFG.minPayout, and the
//   page is the demo page. Orders are isDemo:1; the engine stops if any order response is not demo.
// - Records persist in localStorage ("qxe_tri_trades"). QXT.status() shows results.
(() => {
  if (window.QXT) window.QXT.stop();

  const LEGS = { EUR: ["EURUSD", 1], GBP: ["GBPUSD", 1], AUD: ["AUDUSD", 1], JPY: ["USDJPY", -1], CAD: ["USDCAD", -1], CHF: ["USDCHF", -1] };
  const CROSSES = ["AUDCAD", "AUDCHF", "AUDJPY", "CADJPY", "CHFJPY", "EURAUD", "EURCAD", "EURCHF", "EURGBP", "EURJPY", "GBPAUD", "GBPCAD", "GBPCHF", "GBPJPY"];
  const CFG = { name: "tri_lvl_fade", K: 3, W: 30, expiry: 120, amount: 1, minPayout: 83, demoOrders: true, trade: ["AUDCAD", "AUDCHF", "AUDJPY", "CADJPY"], hours: [7, 21], crosses: CROSSES, maxStale: 8 };
  const LEGA = Object.values(LEGS).map(x => x[0]);
  const ASSETS = [...new Set([...LEGA, ...CFG.crosses])], P1 = 12, KEY = "qxe_tri_trades";

  const st = {}; ASSETS.forEach(a => st[a] = { m1: new Map(), lastTickMin: null, last: null, ticks: [] });
  const busy = {}; const logs = [], payout = {}, trades = [];
  try { trades.push(...JSON.parse(localStorage.getItem(KEY) || "[]")); } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(trades)); } catch (e) {} };
  let sock = null, timers = [], stopped = false, clockOff = 0, offSamples = [], expectList = false;
  const now = () => Date.now() / 1000 + clockOff;
  const L = s => { const line = new Date().toISOString().slice(11, 19) + " " + s; logs.push(line); if (logs.length > 800) logs.shift(); console.log("[QXT] " + line); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const send = m => { try { sock && sock.readyState === 1 && sock.send(m); } catch (e) { L("send error " + e.message); } };
  let lock = Promise.resolve();
  const withLock = fn => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };
  const uiAsset = () => { const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "Comprar"); let p = b; for (let i = 0; i < 12 && p; i++) { p = p.parentElement; const m = p && p.innerText.match(/^([A-Z]{3})\/([A-Z]{3})/); if (m) return m[1] + m[2]; } return "EURUSD"; };

  // ── Data ─────────────────────────────────────────────────────────────────
  const waiters = new Map(); let reqSeq = 0, loading = false;
  function reqHistory(a, endTime) {
    const index = (endTime + (++reqSeq % 1000)) * 100 + P1;
    return new Promise(res => { waiters.set(index, res); send(`42["history/load",{"asset":"${a}","index":${index},"time":${endTime},"offset":3000,"period":60}]`); setTimeout(() => { if (waiters.delete(index)) res([]); }, 4000); });
  }
  // Refill the last ~48 min of every asset that has a hole in its last W+2 minutes (or all, if force).
  // The server's history lags ~3–5 min, so holes younger than 5 min are ignored, and refills are at most one
  // per 4 min: refilling 20 assets every minute (20 instruments/update + 20 history/load) preceded every
  // socket drop on 12-02 (17:21, 17:31, 17:39 UTC).
  let lastRefill = 0;
  async function loadHistory(force = false) {
    if (loading) return; if (!force && now() - lastRefill < 240) return;
    loading = true; lastRefill = now();
    try {
      const cur = Math.floor(now() / 60) * 60;
      const need = ASSETS.filter(a => force || [...Array(CFG.W + 2).keys()].some(k => k >= 5 && !st[a].m1.has(cur - 60 * (k + 1))));
      for (const a of need) await withLock(async () => {
        send(`42["instruments/update",{"asset":"${a}","period":60}]`); await sleep(400);
        await reqHistory(a, Math.floor(now()));
      });
      if (need.length) send(`42["instruments/update",{"asset":"${uiAsset()}","period":60}]`);
      return need.length;
    } finally { loading = false; }
  }
  function onTick(a, ts, price) {
    const s = st[a], m = Math.floor(ts / 60) * 60;
    let c = s.m1.get(m);
    if (!c || !c.live) { c = { time: m, open: price, high: price, low: price, close: price, live: true, full: s.lastTickMin === m - 60 || s.lastTickMin === m }; s.m1.set(m, c); }
    else { c.high = Math.max(c.high, price); c.low = Math.min(c.low, price); c.close = price; }
    s.lastTickMin = m; s.last = { ts, price };
    offSamples.push(ts - Date.now() / 1000); if (offSamples.length > 200) offSamples.shift();
    clockOff = Math.max(...offSamples);
    s.ticks.push([ts, price]); if (s.ticks.length > 4000) s.ticks.splice(0, 1500);
    if (s.m1.size > 300) { const old = [...s.m1.keys()].sort((x, y) => x - y).slice(0, s.m1.size - 200); old.forEach(k => s.m1.delete(k)); }
  }
  function onHistory(j) {
    const s = st[j.asset]; if (!s || j.index % 100 !== P1) return;
    for (const k of j.data) {
      const ex = s.m1.get(k.time);
      if (ex && ex.live && ex.full) continue;
      if (ex && ex.live && k.time >= Math.floor(now() / 60) * 60) continue;
      s.m1.set(k.time, { time: k.time, open: k.open, high: k.high, low: k.low, close: k.close });
    }
    const w = waiters.get(j.index); if (w) { waiters.delete(j.index); w(j.data); }
  }
  function onInstruments(list) {
    for (const x of list) if (Array.isArray(x) && typeof x[1] === "string") payout[x[1]] = { pct: x[5], open: !!x[14], t: Math.floor(Date.now() / 1000) };
  }

  // ── Strategy ─────────────────────────────────────────────────────────────
  const lnUsd = (X, t) => { const [a, sg] = LEGS[X]; const c = st[a].m1.get(t); return c ? sg * Math.log(c.close) : NaN; };
  function dAt(cross, t) { const c = st[cross].m1.get(t); if (!c) return NaN; return Math.log(c.close) - (lnUsd(cross.slice(0, 3), t) - lnUsd(cross.slice(3, 6), t)); }
  // z of candle t vs the previous W candles (same as the backtest); null if any minute is missing
  function zAt(cross, t) {
    const d = []; for (let k = CFG.W; k >= 0; k--) { const v = dAt(cross, t - 60 * k); if (isNaN(v)) return null; d.push(v); }
    const prev = d.slice(0, CFG.W), mu = prev.reduce((s, v) => s + v, 0) / CFG.W;
    const sd = Math.sqrt(Math.max(1e-18, prev.reduce((s, v) => s + v * v, 0) / CFG.W - mu * mu));
    return (d[CFG.W] - mu) / sd;
  }

  // ── Orders / records ─────────────────────────────────────────────────────
  function onSignal(a, curMin, z) {
    const dir = z > 0 ? "put" : "call";
    const pay = payout[a] ? payout[a].pct : null;
    const rec = { id: `${a}-${curMin}`, asset: a, dir, z: +z.toFixed(2), signalMin: curMin, payoutSeen: pay, paper: null, demo: null };
    trades.push(rec); save();
    busy[a] = curMin + CFG.expiry + 60;
    setTimeout(() => settlePaper(rec), (curMin + CFG.expiry + 3 - now()) * 1000);
    const canTrade = CFG.demoOrders && CFG.trade.includes(a) && pay !== null && pay >= CFG.minPayout;
    L(`SIGNAL ${a} ${dir.toUpperCase()} z=${z.toFixed(2)} payout=${pay}% ${canTrade ? "→ DEMO ORDER" : "→ paper only"}`);
    if (canTrade) placeOrder(rec);
  }
  function placeOrder(rec) {
    if (!location.pathname.includes("demo-trade")) { L("!!! NOT ON THE DEMO PAGE — ENGINE STOPPED"); api.stop(); return; }
    const requestId = Math.floor(now()) * 10 + trades.length % 10;
    rec.demo = { requestId, sentAt: now() };
    return withLock(async () => {
      send(`42["instruments/update",{"asset":"${rec.asset}","period":60}]`); await sleep(400);
      send(`42["orders/open",{"asset":"${rec.asset}","amount":${CFG.amount},"time":${CFG.expiry},"action":"${rec.dir}","isDemo":1,"tournamentId":0,"requestId":${requestId},"optionType":100}]`);
      L(`ORDER ${rec.asset} ${rec.dir.toUpperCase()} lag=${(now() - rec.signalMin).toFixed(2)}s`);
      for (let i = 0; i < 30 && !rec.demo.orderId; i++) await sleep(100);
      if (!rec.demo.orderId) { rec.demo.result = "noresp"; L(`NO RESPONSE for ${rec.asset} order — not opened`); save(); }
      send(`42["instruments/update",{"asset":"${uiAsset()}","period":60}]`);
    });
  }
  function onOrderOpen(j) {
    if (j.isDemo !== 1) { L("!!! NON-DEMO ORDER RESPONSE — ENGINE STOPPED"); api.stop(); return; }
    const rec = trades.find(x => x.demo && x.demo.requestId === j.requestId); if (!rec) return;
    Object.assign(rec.demo, { orderId: j.id, openPrice: j.openPrice, openTs: j.openTimestamp, closeTs: j.closeTimestamp, pct: j.percentProfit });
    save();
    setTimeout(() => settleDemo(rec), (j.closeTimestamp - now() + 3) * 1000);
    setTimeout(() => send(`42["instruments/follow","${rec.asset}"]`), (j.closeTimestamp - now() + 1.5) * 1000);
  }
  const lastTickAtOrBefore = (a, t) => { const tk = st[a].ticks; for (let i = tk.length - 1; i >= 0; i--) if (tk[i][0] <= t) return tk[i]; return null; };
  const firstTickAtOrAfter = (a, t) => st[a].ticks.find(x => x[0] >= t) || null;
  const outcome = (dir, open, close) => { const d = dir === "call" ? close - open : open - close; return d > 0 ? "W" : d < 0 ? "L" : "D"; };
  function settlePaper(rec) {
    const e = firstTickAtOrAfter(rec.asset, rec.signalMin), x = lastTickAtOrBefore(rec.asset, rec.signalMin + CFG.expiry);
    rec.paper = e && x && e[0] < rec.signalMin + 10 ? { entry: e[1], entryLag: +(e[0] - rec.signalMin).toFixed(2), exit: x[1], result: outcome(rec.dir, e[1], x[1]) } : { result: "?" };
    save(); L(`PAPER ${rec.asset} ${rec.dir.toUpperCase()} → ${rec.paper.result}`);
  }
  function settleDemo(rec) {
    const x = lastTickAtOrBefore(rec.asset, rec.demo.closeTs);
    rec.demo.closePrice = x ? x[1] : null; rec.demo.result = x ? outcome(rec.dir, rec.demo.openPrice, x[1]) : "?";
    save(); L(`DEMO ${rec.asset} ${rec.dir.toUpperCase()} open=${rec.demo.openPrice} close=${rec.demo.closePrice} → ${rec.demo.result}`);
  }

  // ── Main loop ────────────────────────────────────────────────────────────
  let blind = 0;
  function onMinute() {
    if (stopped) return;
    const curMin = Math.floor(now() / 60) * 60, d = new Date(curMin * 1000), hr = d.getUTCHours(), dw = d.getUTCDay();
    if (hr < CFG.hours[0] || hr >= CFG.hours[1] || dw === 0 || dw === 6) return;
    let missing = 0;
    // An asset whose last tick is older than CFG.maxStale s at the close has a stale close (12-08: Quotex stops
    // streaming a cross for ~1 min after an order on it expires → fake |z| of 6–20 exactly 3 min after each signal).
    const stale = a => !st[a].last || st[a].last.ts < curMin - CFG.maxStale;
    for (const a of CFG.crosses) {
      if (curMin < (busy[a] || 0)) continue;
      const legs = [a, LEGS[a.slice(0, 3)][0], LEGS[a.slice(3, 6)][0]].filter(stale);
      if (legs.length) { const z0 = zAt(a, curMin - 60); if (z0 !== null && Math.abs(z0) >= CFG.K) L(`skip ${a} z=${z0.toFixed(2)}: stale ${legs.join(",")}`); continue; }
      const z = zAt(a, curMin - 60);
      if (z === null) { missing++; continue; }
      if (Math.abs(z) >= CFG.K) onSignal(a, curMin, z);
    }
    if (missing) { blind++; if (blind % 5 === 1) L(`${missing}/${CFG.crosses.length} crosses lack ${CFG.W + 1} contiguous minutes`); if (sock && sock.readyState === 1) loadHistory().then(n => n && L(`refilled ${n} assets`)); } else blind = 0;
  }
  function schedule() {
    if (stopped) return;
    const ms = (60 - (now() % 60)) * 1000 + 250;
    timers.push(setTimeout(() => { try { onMinute(); } catch (e) { L("ERR " + e.message); } schedule(); }, ms));
  }
  function handler(ev) {
    let d = ev.data;
    if (typeof d === "string") { if (d.includes("instruments/list")) expectList = true; return; }
    if (d instanceof ArrayBuffer) d = new TextDecoder().decode(d); else return;
    if (d.charCodeAt(0) === 4) d = d.slice(1);
    try {
      if (expectList && d[0] === "[") { expectList = false; const j = JSON.parse(d); if (Array.isArray(j[0]) && typeof j[0][1] === "string") { onInstruments(j); return; } }
      if (d.startsWith("[[")) { for (const t of JSON.parse(d)) if (t.length === 4 && st[t[0]]) onTick(t[0], t[1], t[2]); return; }
      if (d[0] !== "{") return;
      const j = JSON.parse(d);
      if (j.index && Array.isArray(j.data) && st[j.asset]) onHistory(j);
      else if (j.id && j.openPrice !== undefined && j.openTimestamp && j.requestId) onOrderOpen(j);
    } catch (e) {}
  }
  let attachedOnce = false;
  function attach() {
    const s = window.__qxSock; if (!s || s === sock) return;
    if (sock) sock.removeEventListener("message", handler);
    sock = s; sock.addEventListener("message", handler);
    ASSETS.forEach(a => send(`42["instruments/follow","${a}"]`));
    const first = !attachedOnce; attachedOnce = true;
    L(`attached to socket, following ${ASSETS.length} assets${first ? ", loading history" : ""}`);
    if (first) loadHistory(true).then(n => L(`history loaded for ${n} assets`));
  }

  const api = {
    stop() { stopped = true; timers.forEach(x => { clearTimeout(x); clearInterval(x); }); if (sock) sock.removeEventListener("message", handler); L("stopped"); },
    status() {
      const tally = list => { const W = list.filter(r => r === "W").length, Ls = list.filter(r => r === "L").length; return { W, L: Ls, n: W + Ls, pct: W + Ls ? +(100 * W / (W + Ls)).toFixed(1) : null }; };
      const since = Math.floor(Date.now() / 1000) - 86400;
      return {
        cfg: `${CFG.name} K=${CFG.K} W=${CFG.W} exp=${CFG.expiry}s minPayout=${CFG.minPayout}`,
        paper: tally(trades.map(t => t.paper && t.paper.result)), paper24h: tally(trades.filter(t => t.signalMin > since).map(t => t.paper && t.paper.result)),
        demo: tally(trades.map(t => t.demo && t.demo.result)),
        signals: trades.length, sock: sock && sock.readyState,
        lastTickAgo: Math.round(Date.now() / 1000 - Math.max(...ASSETS.map(a => st[a].last ? st[a].last.ts : 0))),
        noTicks: ASSETS.filter(a => !st[a].last), recent: logs.slice(-12),
      };
    },
    trades, logs, st, payout, withLock, CFG, zAt, loadHistory,
  };
  window.QXT = api;
  // payout log every 5 min (localStorage "qx_payouts"), to learn which hours are tradeable
  timers.push(setInterval(() => {
    const p = {}; for (const a of ASSETS) if (payout[a] && payout[a].open) p[a] = payout[a].pct;
    if (!Object.keys(p).length) return;
    try { const k = "qx_payouts", arr = JSON.parse(localStorage.getItem(k) || "[]"); arr.push([new Date().toISOString().slice(0, 16), p]); localStorage.setItem(k, JSON.stringify(arr.slice(-2000))); } catch (e) {}
  }, 300000));
  attach();
  timers.push(setInterval(attach, 5000));
  timers.push(setInterval(() => {
    const last = Math.max(...ASSETS.map(a => st[a].last ? st[a].last.ts : 0)), gap = Date.now() / 1000 - last;
    if (last && gap > 60) {
      L(`STALL no ticks for ${gap.toFixed(0)}s (sock readyState=${sock && sock.readyState}) — re-following`);
      try { const k = "qxe_stalls", a = JSON.parse(localStorage.getItem(k) || "[]"); a.push([new Date().toISOString(), Math.round(gap), sock && sock.readyState]); localStorage.setItem(k, JSON.stringify(a.slice(-200))); } catch (e) {}
      ASSETS.forEach(x => send(`42["instruments/follow","${x}"]`));
    }
  }, 30000));
  // Per-asset re-follow: any asset silent for >15 s while others tick gets instruments/follow again;
  // still silent after that → instruments/update to it (under the lock) and back, which is what revived it on 12-08.
  const silent = {};
  timers.push(setInterval(() => {
    const t = Date.now() / 1000, newest = Math.max(...ASSETS.map(a => st[a].last ? st[a].last.ts : 0));
    if (t - newest > 15) return;
    for (const a of ASSETS) {
      if (st[a].last && newest - st[a].last.ts <= 15) { silent[a] = 0; continue; }
      silent[a] = (silent[a] || 0) + 1;
      if (silent[a] === 1) { send(`42["instruments/follow","${a}"]`); L(`${a} silent — re-follow`); }
      else if (silent[a] === 3) { L(`${a} still silent — instruments/update`); withLock(async () => { send(`42["instruments/update",{"asset":"${a}","period":60}]`); await sleep(400); send(`42["instruments/update",{"asset":"${uiAsset()}","period":60}]`); }); }
      else if (silent[a] > 6) silent[a] = 0;
    }
  }, 5000));
  schedule();
  return "QXT triangular engine started";
})();
