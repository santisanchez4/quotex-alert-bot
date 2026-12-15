// In-page DEMO forward test of the "streak fade" candidate found by src/quotex-research.js:
//   after >= 6 consecutive same-colour 1m candles, bet AGAINST the streak, 5-min expiry.
//   (AUDUSD backtest on Quotex data: 61% train / 57% test, n=140 — weak evidence, hence this forward test.)
// Paste into the Quotex DEMO tab after src/quotex-hook.js has set window.__qxSock.
// - Every signal on CFG.paper assets is recorded "on paper" (entry = first tick of the next minute,
//   exit = last tick before entry minute + 5 min, same as the backtest), whether or not an order is placed.
// - A $1 DEMO order is placed only for CFG.trade assets when the current payout >= CFG.minPayout.
// - Orders are always isDemo:1; the engine stops if any order response is not demo.
// - Records persist in localStorage ("qxe_streak_trades"). QXE.status() shows results.
(() => {
  if (window.QXE) window.QXE.stop();

  const CFG = { name: "streak_fade_6_5m", trade: ["AUDUSD"], paper: ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"],
    minRun: 6, expiry: 300, amount: 1, minPayout: 80, hours: [7, 21] };
  const ASSETS = CFG.paper, P1 = 11, KEY = "qxe_streak_trades";

  const st = {}; ASSETS.forEach(a => st[a] = { m1: new Map(), lastTickMin: null, last: null, busyUntil: 0, ticks: [] });
  const logs = [], payout = {}, trades = [];
  try { trades.push(...JSON.parse(localStorage.getItem(KEY) || "[]")); } catch (e) {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(trades)); } catch (e) {} };
  let sock = null, timers = [], stopped = false, clockOff = 0, offSamples = [], expectList = false;
  const now = () => Date.now() / 1000 + clockOff;
  const hhmm = t => new Date(t * 1000).toISOString().slice(11, 16);
  const L = s => { const line = new Date().toISOString().slice(11, 19) + " " + s; logs.push(line); if (logs.length > 500) logs.shift(); console.log("[QXE] " + line); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const send = m => { try { sock && sock.readyState === 1 && sock.send(m); } catch (e) { L("send error " + e.message); } };
  // Quotex answers history/load and accepts orders/open only for the asset selected with instruments/update.
  let lock = Promise.resolve();
  const withLock = fn => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };
  const uiAsset = () => { const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "Comprar"); let p = b; for (let i = 0; i < 12 && p; i++) { p = p.parentElement; const m = p && p.innerText.match(/^([A-Z]{3})\/([A-Z]{3})/); if (m) return m[1] + m[2]; } return "EURUSD"; };

  // ── Data ─────────────────────────────────────────────────────────────────
  const waiters = new Map(); let reqSeq = 0, loading = false;
  function reqHistory(a, endTime) {
    const index = (endTime + (++reqSeq % 1000)) * 100 + P1;
    return new Promise(res => { waiters.set(index, res); send(`42["history/load",{"asset":"${a}","index":${index},"time":${endTime},"offset":3000,"period":60}]`); setTimeout(() => { if (waiters.delete(index)) res([]); }, 4000); });
  }
  async function loadHistory(pages) {
    if (loading) return; loading = true;
    try {
      for (const a of ASSETS) await withLock(async () => {
        send(`42["instruments/update",{"asset":"${a}","period":60}]`); await sleep(400);
        let end = Math.floor(now());
        for (let i = 0; i < pages; i++) { const d = await reqHistory(a, end); if (!d.length) break; end = d[0].time; }
        send(`42["instruments/update",{"asset":"${uiAsset()}","period":60}]`);
      });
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
    s.ticks.push([ts, price]); if (s.ticks.length > 6000) s.ticks.splice(0, 2000);
    if (s.m1.size > 600) { const old = [...s.m1.keys()].sort((x, y) => x - y).slice(0, s.m1.size - 400); old.forEach(k => s.m1.delete(k)); }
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
  // run length of same-colour candles ending at candle `t` (needs the 31 candles up to t contiguous, like the backtest)
  function streak(s, t) {
    for (let k = 0; k <= 30; k++) if (!s.m1.has(t - 60 * k)) return null;
    const col = c => Math.sign(c.close - c.open);
    const c0 = col(s.m1.get(t)); if (!c0) return { run: 0, col: 0 };
    let run = 1; while (run <= 30 && col(s.m1.get(t - 60 * run)) === c0) run++;
    return { run, col: c0 };
  }

  // ── Orders / records ─────────────────────────────────────────────────────
  function onSignal(a, curMin, sig) {
    const dir = sig.col > 0 ? "put" : "call"; // fade the streak
    const pay = payout[a] ? payout[a].pct : null;
    const rec = { id: `${a}-${curMin}`, asset: a, dir, run: sig.run, signalMin: curMin, payoutSeen: pay, paper: null, demo: null };
    trades.push(rec); save();
    st[a].busyUntil = curMin + CFG.expiry + 60;
    setTimeout(() => settlePaper(rec), (curMin + CFG.expiry + 3 - now()) * 1000);
    const canTrade = CFG.trade.includes(a) && pay !== null && pay >= CFG.minPayout;
    L(`SIGNAL ${a} ${dir.toUpperCase()} run=${sig.run} payout=${pay}% ${canTrade ? "→ DEMO ORDER" : CFG.trade.includes(a) ? "→ paper only (payout < " + CFG.minPayout + "%)" : "→ paper only"}`);
    if (canTrade) placeOrder(rec);
  }
  function placeOrder(rec) {
    // the page can be switched to the real account without a reload: never send an order outside the demo page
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
    if (j.percentProfit) payout[rec.asset] = { pct: j.percentProfit, open: true, t: Math.floor(Date.now() / 1000) };
    save();
    setTimeout(() => settleDemo(rec), (j.closeTimestamp - now() + 3) * 1000);
  }
  const lastTickAtOrBefore = (a, t) => { const tk = st[a].ticks; for (let i = tk.length - 1; i >= 0; i--) if (tk[i][0] <= t) return tk[i]; return null; };
  const firstTickAtOrAfter = (a, t) => st[a].ticks.find(x => x[0] >= t) || null;
  const outcome = (dir, open, close) => { const d = dir === "call" ? close - open : open - close; return d > 0 ? "W" : d < 0 ? "L" : "D"; };
  function settlePaper(rec) {
    const e = firstTickAtOrAfter(rec.asset, rec.signalMin), x = lastTickAtOrBefore(rec.asset, rec.signalMin + CFG.expiry);
    rec.paper = e && x && e[0] < rec.signalMin + 10 ? { entry: e[1], exit: x[1], result: outcome(rec.dir, e[1], x[1]) } : { result: "?" };
    save(); L(`PAPER ${rec.asset} ${rec.dir.toUpperCase()} → ${rec.paper.result}`);
  }
  function settleDemo(rec) {
    const x = lastTickAtOrBefore(rec.asset, rec.demo.closeTs);
    rec.demo.closePrice = x ? x[1] : null; rec.demo.result = x ? outcome(rec.dir, rec.demo.openPrice, x[1]) : "?";
    save(); L(`DEMO ${rec.asset} ${rec.dir.toUpperCase()} open=${rec.demo.openPrice} close=${rec.demo.closePrice} → ${rec.demo.result}`);
  }

  // ── Main loop ────────────────────────────────────────────────────────────
  function onMinute() {
    if (stopped) return;
    const curMin = Math.floor(now() / 60) * 60, d = new Date(curMin * 1000), hr = d.getUTCHours(), dw = d.getUTCDay();
    if (hr < CFG.hours[0] || hr >= CFG.hours[1] || dw === 0 || dw === 6) return;
    for (const a of ASSETS) {
      const s = st[a]; if (curMin < s.busyUntil) continue;
      const sig = streak(s, curMin - 60);
      if (sig && sig.run >= CFG.minRun) onSignal(a, curMin, sig);
    }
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
  function attach() {
    const s = window.__qxSock; if (!s || s === sock) return;
    if (sock) sock.removeEventListener("message", handler);
    sock = s; sock.addEventListener("message", handler);
    ASSETS.forEach(a => send(`42["instruments/follow","${a}"]`));
    L("attached to socket, loading history for " + ASSETS.join(","));
    loadHistory(1).then(() => L("history loaded"));
  }

  const api = {
    stop() { stopped = true; timers.forEach(x => { clearTimeout(x); clearInterval(x); }); clearInterval(api._iv); if (sock) sock.removeEventListener("message", handler); L("stopped"); },
    status() {
      const tally = list => { const W = list.filter(r => r === "W").length, Ls = list.filter(r => r === "L").length; return { W, L: Ls, n: W + Ls, pct: W + Ls ? +(100 * W / (W + Ls)).toFixed(1) : null }; };
      const paper = a => tally(trades.filter(t => !a || t.asset === a).map(t => t.paper && t.paper.result));
      return {
        strategy: CFG.name, payoutNow: Object.fromEntries(ASSETS.map(a => [a, payout[a] ? payout[a].pct : null])),
        paperAUDUSD: paper("AUDUSD"), paperAll6: paper(null),
        demo: tally(trades.map(t => t.demo && t.demo.result)),
        signals: trades.length, recent: logs.slice(-10),
      };
    },
    trades, logs, st, payout, withLock, CFG, streak,
  };
  window.QXE = api;
  if (window.QPAY && QPAY.length) onInstruments(Object.entries(QPAY[QPAY.length - 1].p).map(([k, v]) => [0, k, "", "", 0, v, 0, 0, 0, 0, 0, 0, 0, 0, true]));
  attach();
  api._iv = setInterval(attach, 5000);
  timers.push(setInterval(() => { const sec = now() % 300; if (sec >= 20 && sec < 25) loadHistory(1); }, 5000));
  // watchdog: log + persist stalls (localStorage "qxe_stalls"), re-subscribe to quotes when no tick for 60 s
  timers.push(setInterval(() => {
    const last = Math.max(...ASSETS.map(a => st[a].last ? st[a].last.ts : 0));
    const gap = Date.now() / 1000 - last;
    if (last && gap > 60) {
      L(`STALL no ticks for ${gap.toFixed(0)}s (sock readyState=${sock && sock.readyState}) — re-following`);
      try { const k = "qxe_stalls", a = JSON.parse(localStorage.getItem(k) || "[]"); a.push([new Date().toISOString(), Math.round(gap), sock && sock.readyState]); localStorage.setItem(k, JSON.stringify(a.slice(-200))); } catch (e) {}
      ASSETS.forEach(x => send(`42["instruments/follow","${x}"]`));
    }
  }, 30000));
  schedule();
  return "QXE streak engine started";
})();
