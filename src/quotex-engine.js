// In-page signal + demo execution engine for Quotex.
// Paste into the Quotex DEMO page console. First install the WebSocket send hook that sets window.__qxSock
// (it is captured on the socket's next send, ~25s ping), then paste this file. QXE.status() shows progress.
// Uses Quotex's own tick feed (no data delay) and the same rules as strategy.js.
// Safety: orders are always sent with isDemo:1, and the engine stops if any order response is not demo.
(() => {
  if (window.QXE) window.QXE.stop();

  const ASSETS = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"];
  const AMOUNT = 1, EXPIRY = 180; // 3-min expiry: Quotex-data backtest showed no edge at 1 min
  const P1 = 11, P5 = 15; // index codes for history requests (1m / 5m)

  const st = {};
  ASSETS.forEach(a => st[a] = { m1: new Map(), m5: new Map(), lastTickMin: null, last: null, trend: null, busyUntil: 0 });
  const logs = [], trades = [];
  let sock = null, timers = [], stopped = false;
  let clockOff = 0, offSamples = [];
  const now = () => Date.now() / 1000 + clockOff; // server time (estimated from ticks)
  const L = s => { const line = new Date().toISOString().slice(11, 19) + " " + s; logs.push(line); if (logs.length > 500) logs.shift(); console.log("[QXE] " + line); };

  // ── Indicators (aligned to input index; undefined during warm-up) ─────────
  function ema(v, p) { const o = new Array(v.length); if (v.length < p) return o; let s = 0; for (let i = 0; i < p; i++) s += v[i]; let e = s / p; o[p - 1] = e; const k = 2 / (p + 1); for (let i = p; i < v.length; i++) { e = v[i] * k + e * (1 - k); o[i] = e; } return o; }
  function sma(v, p) { const o = new Array(v.length); let s = 0, n = 0, q = []; for (let i = 0; i < v.length; i++) { if (v[i] === undefined) continue; q.push(v[i]); s += v[i]; if (q.length > p) s -= q.shift(); if (q.length === p) o[i] = s / p; } return o; }
  function rsi(c, p = 14) { const o = new Array(c.length); if (c.length <= p) return o; let g = 0, l = 0; for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d > 0 ? g += d : l -= d; } g /= p; l /= p; o[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l); for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } return o; }
  function tr(h, l, c, i) { return i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); }
  function atr(h, l, c, p = 14) { const o = new Array(c.length); if (c.length <= p) return o; let s = 0; for (let i = 1; i <= p; i++) s += tr(h, l, c, i); let a = s / p; o[p] = a; for (let i = p + 1; i < c.length; i++) { a = (a * (p - 1) + tr(h, l, c, i)) / p; o[i] = a; } return o; }
  function adx(h, l, c, p = 14) {
    const o = new Array(c.length); if (c.length < 2 * p + 1) return o;
    let sTR = 0, sP = 0, sM = 0, dxs = [], ad;
    for (let i = 1; i < c.length; i++) {
      const up = h[i] - h[i - 1], dn = l[i - 1] - l[i];
      const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0, t = tr(h, l, c, i);
      if (i <= p) { sTR += t; sP += pdm; sM += mdm; if (i < p) continue; }
      else { sTR = sTR - sTR / p + t; sP = sP - sP / p + pdm; sM = sM - sM / p + mdm; }
      const pdi = 100 * sP / sTR, mdi = 100 * sM / sTR, dx = pdi + mdi === 0 ? 0 : 100 * Math.abs(pdi - mdi) / (pdi + mdi);
      if (ad === undefined) { dxs.push(dx); if (dxs.length === p) ad = dxs.reduce((x, y) => x + y) / p; }
      else ad = (ad * (p - 1) + dx) / p;
      if (ad !== undefined) o[i] = { adx: ad, pdi, mdi };
    }
    return o;
  }

  // ── Strategy (same rules as src/strategy.js) ─────────────────────────────
  function getTrend(cs) {
    if (cs.length < 210) return null;
    const c = cs.map(x => x.close), h = cs.map(x => x.high), l = cs.map(x => x.low), n = cs.length - 1;
    const e50 = ema(c, 50)[n], e200 = ema(c, 200)[n], a = adx(h, l, c)[n];
    if (!e50 || !e200 || !a) return null;
    if (Math.abs(e50 - e200) / e200 < 0.0005) return null;
    if (a.adx < 20) return null;
    return e50 > e200 ? "bullish" : e50 < e200 ? "bearish" : null;
  }
  function analyze(cs, trend) {
    if (cs.length < 60) return null;
    const c = cs.map(x => x.close), h = cs.map(x => x.high), l = cs.map(x => x.low);
    const R = rsi(c), E = ema(c, 20), A = atr(h, l, c), D = adx(h, l, c), AS = sma(A, 10);
    const n = cs.length - 1, k = cs[n];
    const r = R[n], e = E[n], at = A[n], d = D[n], as = AS[n];
    if (!r || !e || !at || !d || !as) return null;
    const body = Math.abs(k.close - k.open), up = k.high - Math.max(k.open, k.close), lo = Math.min(k.open, k.close) - k.low;
    const info = { rsi: +r.toFixed(1), adx: +d.adx.toFixed(1) };
    if (d.adx < 25 || at <= as) return null;
    const win = [n - 4, n - 3, n - 2, n - 1].filter(i => cs[i] && E[i]);
    if (trend === "bullish" && d.pdi > d.mdi && r >= 45 && r <= 62) {
      if (win.some(i => cs[i].low <= E[i]) && k.close > e && k.close > k.open && body > at * 0.35 && up <= body * 0.8) return { type: "call", ...info };
    }
    if (trend === "bearish" && d.mdi > d.pdi && r >= 38 && r <= 55) {
      if (win.some(i => cs[i].high >= E[i]) && k.close < e && k.close < k.open && body > at * 0.35 && lo <= body * 0.8) return { type: "put", ...info };
    }
    return null;
  }

  // ── Data ─────────────────────────────────────────────────────────────────
  const send = m => { try { sock && sock.readyState === 1 && sock.send(m); } catch (e) { L("send error " + e.message); } };
  const waiters = new Map();
  let reqSeq = 0;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Quotex only answers history/load AND only accepts orders/open for the asset currently set with
  // instruments/update on this connection. Every asset switch runs under this lock so an order is never
  // sent while another task has a different asset selected (other in-page tools can use QXE.withLock too).
  let lock = Promise.resolve();
  const withLock = fn => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };
  function reqHistory(a, period, endTime) {
    // unique index per request (same endTime used twice would orphan a waiter and freeze loading)
    const code = period === 60 ? P1 : P5, index = (endTime + (++reqSeq % 1000)) * 100 + code;
    return new Promise(res => { waiters.set(index, res); send(`42["history/load",{"asset":"${a}","index":${index},"time":${endTime},"offset":${period * 50},"period":${period}}]`); setTimeout(() => { if (waiters.delete(index)) res([]); }, 4000); });
  }
  const uiAsset = () => { const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "Comprar"); let p = b; for (let i = 0; i < 12 && p; i++) { p = p.parentElement; const m = p && p.innerText.match(/^([A-Z]{3})\/([A-Z]{3})/); if (m) return m[1] + m[2]; } return "EURUSD"; };
  let loading = false;
  async function loadHistory(pages1, pages5) {
    if (loading) return; loading = true;
    try {
      for (const a of ASSETS) await withLock(async () => { // lock per asset so pending orders can go in between
        send(`42["instruments/update",{"asset":"${a}","period":60}]`); await sleep(400);
        let end = Math.floor(now());
        for (let i = 0; i < pages1; i++) { const d = await reqHistory(a, 60, end); if (!d.length) break; end = d[0].time; }
        end = Math.floor(now());
        for (let i = 0; i < pages5; i++) { const d = await reqHistory(a, 300, end); if (!d.length) break; end = d[0].time; }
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
    clockOff = Math.max(...offSamples); // ticks arrive after their timestamp, so max ≈ true offset
    (s.ticks = s.ticks || []).push([ts, price]); if (s.ticks.length > 3000) s.ticks.splice(0, 1000);
  }
  function onHistory(j) {
    const s = st[j.asset], code = j.index % 100; if (!s || (code !== P1 && code !== P5)) return; // not our request
    const map = code === P1 ? s.m1 : s.m5;
    for (const k of j.data) {
      const ex = map.get(k.time);
      if (ex && ex.live && ex.full) continue; // keep candles fully built from our own ticks
      if (ex && ex.live && k.time >= Math.floor(now() / 60) * 60) continue; // never overwrite the forming candle
      map.set(k.time, { time: k.time, open: k.open, high: k.high, low: k.low, close: k.close });
    }
    const w = waiters.get(j.index); if (w) { waiters.delete(j.index); w(j.data); }
  }
  function closed(map, upTo, need) {
    const ks = [...map.keys()].filter(t => t < upTo).sort((x, y) => x - y);
    return ks.slice(-need).map(t => map.get(t));
  }
  function contiguous(cs, step) { for (let i = 1; i < cs.length; i++) if (cs[i].time - cs[i - 1].time !== step) return false; return true; }

  // ── Orders ───────────────────────────────────────────────────────────────
  function placeOrder(a, sig, candleTime) {
    // the page can be switched to the real account without a reload: never send an order outside the demo page
    if (!location.pathname.includes("demo-trade")) { L("!!! NOT ON THE DEMO PAGE — ENGINE STOPPED"); api.stop(); return; }
    const requestId = Math.floor(now()) * 10 + trades.length % 10;
    const t = { asset: a, action: sig.type, candleTime, sentAt: now(), requestId, rsi: sig.rsi, adx: sig.adx, result: null };
    trades.push(t);
    st[a].busyUntil = now() + EXPIRY + 5;
    return withLock(async () => {
      send(`42["instruments/update",{"asset":"${a}","period":60}]`); await sleep(400); // order is ignored unless its asset is selected
      send(`42["orders/open",{"asset":"${a}","amount":${AMOUNT},"time":${EXPIRY},"action":"${sig.type}","isDemo":1,"tournamentId":0,"requestId":${requestId},"optionType":100}]`);
      L(`ORDER ${a} ${sig.type.toUpperCase()} candle=${new Date(candleTime * 1000).toISOString().slice(11, 16)} rsi=${sig.rsi} adx=${sig.adx} lag=${(now() - candleTime - 60).toFixed(2)}s`);
      for (let i = 0; i < 30 && !t.id; i++) await sleep(100); // keep the asset selected until Quotex confirms
      if (!t.id) { t.result = "noresp"; L(`NO RESPONSE for ${a} order ${requestId} — not opened`); }
      send(`42["instruments/update",{"asset":"${uiAsset()}","period":60}]`);
    });
  }
  function onOrderOpen(j) {
    if (j.isDemo !== 1) { L("!!! NON-DEMO ORDER RESPONSE — ENGINE STOPPED"); api.stop(); return; }
    const t = trades.find(x => x.requestId === j.requestId); if (!t) return;
    Object.assign(t, { id: j.id, openPrice: j.openPrice, openTs: j.openTimestamp, closeTs: j.closeTimestamp, pct: j.percentProfit });
    setTimeout(() => settle(t), (j.closeTimestamp - now() + 3) * 1000);
  }
  function settle(t) {
    const ticks = (st[t.asset].ticks || []).filter(x => x[0] <= t.closeTs);
    if (!ticks.length) { t.result = "?"; return; }
    const cp = ticks[ticks.length - 1][1]; t.closePrice = cp;
    const diff = t.action === "call" ? cp - t.openPrice : t.openPrice - cp;
    t.result = diff > 0 ? "W" : diff < 0 ? "L" : "D";
    L(`RESULT ${t.asset} ${t.action.toUpperCase()} open=${t.openPrice} close=${cp} → ${t.result}`);
  }

  // ── Main loop ────────────────────────────────────────────────────────────
  function onMinute() {
    if (stopped) return;
    const curMin = Math.floor(now() / 60) * 60;
    const hr = new Date(curMin * 1000).getUTCHours();
    if (hr < 7 || hr >= 21) return; // active window only (London open → NY close)
    for (const a of ASSETS) {
      const s = st[a];
      s.trend = getTrend(closed(s.m5, curMin, 500));
      if (!s.trend || now() < s.busyUntil) continue;
      const cs = closed(s.m1, curMin, 300);
      if (cs.length < 120 || !contiguous(cs.slice(-120), 60) || cs[cs.length - 1].time !== curMin - 60) continue;
      const sig = analyze(cs, s.trend);
      if (sig) placeOrder(a, sig, curMin - 60);
    }
  }
  function scheduleRefresh() {
    // every 5 min at +20s: refill 1m gaps (server history lags ~2 min) and refresh 5m trend data
    const iv = setInterval(() => { const sec = now() % 300; if (sec >= 20 && sec < 25) loadHistory(1, 1); }, 5000);
    timers.push(iv);
  }
  function schedule() {
    if (stopped) return;
    const ms = (60 - (now() % 60)) * 1000 + 250;
    timers.push(setTimeout(() => { try { onMinute(); } catch (e) { L("ERR " + e.message); } schedule(); }, ms));
  }
  function handler(ev) {
    let d = ev.data; if (d instanceof ArrayBuffer) d = new TextDecoder().decode(d); if (typeof d !== "string" || d.charCodeAt(0) !== 4) return;
    d = d.slice(1);
    try {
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
    L("attached to socket, seeding history for " + ASSETS.join(","));
    loadHistory(6, 10).then(() => { L("history loaded"); setTimeout(() => loadHistory(1, 0), 150_000); });
  }

  const api = {
    stop() { stopped = true; timers.forEach(x => { clearTimeout(x); clearInterval(x); }); clearInterval(api._iv); if (sock) sock.removeEventListener("message", handler); L("stopped"); },
    status() {
      const curMin = Math.floor(now() / 60) * 60;
      const rows = ASSETS.map(a => { const s = st[a], cs = closed(s.m1, curMin, 300); return `${a} trend=${s.trend || "none"} m1=${cs.length} contig=${contiguous(cs.slice(-120), 60)} lastClosed=${cs.length ? new Date(cs[cs.length - 1].time * 1000).toISOString().slice(11, 16) : "-"} m5=${s.m5.size} px=${s.last ? s.last.price : "-"}`; });
      const done = trades.filter(t => t.result && t.result !== "?" && t.result !== "noresp"), w = done.filter(t => t.result === "W").length, l = done.filter(t => t.result === "L").length;
      return { rows, trades: trades.length, W: w, L: l, D: done.length - w - l, winRate: w + l ? +(100 * w / (w + l)).toFixed(1) : null, recent: logs.slice(-12) };
    },
    trades, logs, st, withLock,
  };
  window.QXE = api;
  attach();
  api._iv = setInterval(attach, 5000);
  schedule();
  scheduleRefresh();
  return "QXE started";
})();
