// In-page backtest on Quotex's own 1m history (paste into a Quotex DEMO tab after the downloader filled QD.data).
// QD.data[pair] = [[time, open, high, low, close], ...] sorted ascending (1m candles, UTC seconds).
// Mirrors src/quotex-engine.js exactly: same indicators/rules, 300 closed 1m candles, last 120 contiguous,
// trend from the last 500 closed 5m candles (aggregated from 1m), active 07–21 UTC, one trade per pair at a time
// (busy for EXPIRY+5 s). Entry = open of the candle after the signal candle (engine orders at +0.25 s),
// exit for N-min expiry = close of the Nth candle from entry. Equal price = draw.
// Usage: const res = await QBT.run(QD.data, { busyExpiry: 180 }); QBT.summary(res)
(() => {
  function ema(v, p) { const o = new Array(v.length); if (v.length < p) return o; let s = 0; for (let i = 0; i < p; i++) s += v[i]; let e = s / p; o[p - 1] = e; const k = 2 / (p + 1); for (let i = p; i < v.length; i++) { e = v[i] * k + e * (1 - k); o[i] = e; } return o; }
  function sma(v, p) { const o = new Array(v.length); let s = 0, q = []; for (let i = 0; i < v.length; i++) { if (v[i] === undefined) continue; q.push(v[i]); s += v[i]; if (q.length > p) s -= q.shift(); if (q.length === p) o[i] = s / p; } return o; }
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

  const EXPS = [1, 2, 3, 5];
  const obj = r => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4] });

  async function runPair(pair, rows, busyExpiry) {
    const c1 = rows.map(obj), idx = new Map(c1.map((c, i) => [c.time, i]));
    // 5m candles aggregated from 1m; m5close[j] = close time of c5[j]
    const c5 = [];
    for (const c of c1) {
      const k = Math.floor(c.time / 300) * 300, last = c5[c5.length - 1];
      if (last && last.time === k) { last.high = Math.max(last.high, c.high); last.low = Math.min(last.low, c.low); last.close = c.close; }
      else c5.push({ time: k, open: c.open, high: c.high, low: c.low, close: c.close });
    }
    const out = []; let j5 = -1, trend = null, busyUntil = 0;
    for (let i = 299; i < c1.length; i++) {
      const T = c1[i].time, curMin = T + 60, d = new Date(curMin * 1000), hr = d.getUTCHours(), dow = d.getUTCDay();
      if (hr < 7 || hr >= 21 || dow === 0 || dow === 6) continue;
      let k = j5; while (k + 1 < c5.length && c5[k + 1].time + 300 <= curMin) k++;
      if (k !== j5) { j5 = k; trend = getTrend(c5.slice(Math.max(0, k - 499), k + 1)); }
      if (!trend || curMin < busyUntil) continue;
      const cs = c1.slice(i - 299, i + 1);
      if (cs[299].time - cs[180].time !== 119 * 60) continue; // last 120 contiguous
      const sig = analyze(cs, trend);
      if (!sig) continue;
      busyUntil = curMin + busyExpiry + 5;
      const e = idx.get(curMin); if (e === undefined) continue; // no entry candle (gap)
      const entry = c1[e].open, res = {};
      for (const n of EXPS) {
        const x = idx.get(curMin + 60 * (n - 1));
        if (x === undefined) { res[n] = null; continue; }
        const diff = sig.type === "call" ? c1[x].close - entry : entry - c1[x].close;
        res[n] = diff > 0 ? "W" : diff < 0 ? "L" : "D";
      }
      out.push({ pair, t: curMin, hr, type: sig.type, rsi: sig.rsi, adx: sig.adx, res });
      if (out.length % 20 === 0) await new Promise(r => setTimeout(r, 0));
    }
    return out;
  }

  async function run(data, { busyExpiry = 180 } = {}) {
    const all = []; QBT.prog = {};
    for (const p of Object.keys(data)) { all.push(...await runPair(p, data[p], busyExpiry)); QBT.prog[p] = all.length; await new Promise(r => setTimeout(r, 0)); }
    return all.sort((a, b) => a.t - b.t);
  }

  function stat(list, n) {
    const r = list.map(x => x.res[n]).filter(Boolean), W = r.filter(x => x === "W").length, L = r.filter(x => x === "L").length;
    return { n: W + L, W, L, D: r.length - W - L, pct: W + L ? +(100 * W / (W + L)).toFixed(1) : null };
  }
  // 95% Wilson interval for the win rate
  function wilson(W, n) { if (!n) return null; const z = 1.96, p = W / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [+(100 * (c - m) / d).toFixed(1), +(100 * (c + m) / d).toFixed(1)]; }
  function group(list, keyFn, n) { const g = {}; for (const x of list) (g[keyFn(x)] = g[keyFn(x)] || []).push(x); return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, stat(v, n)])); }

  function summary(list, n = 3) {
    const ORIG = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"];
    const all = Object.fromEntries(EXPS.map(e => { const s = stat(list, e); return [e + "m", { ...s, ci95: wilson(s.W, s.n) }]; }));
    const wk = x => { const d = new Date(x.t * 1000); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(5, 10); };
    const hb = x => x.hr < 13 ? "07-13" : x.hr < 16 ? "13-16" : x.hr < 19 ? "16-19" : "19-21";
    return {
      signals: list.length, byExpiry: all,
      [`orig6_${n}m`]: stat(list.filter(x => ORIG.includes(x.pair)), n),
      [`others_${n}m`]: stat(list.filter(x => !ORIG.includes(x.pair)), n),
      [`byWeek_${n}m`]: group(list, wk, n),
      [`byHour_${n}m`]: group(list, hb, n),
      [`byPair_${n}m`]: group(list, x => x.pair, n),
      [`byType_${n}m`]: group(list, x => x.type, n),
    };
  }

  window.QBT = { run, summary, stat, wilson, group, getTrend, analyze };
  return "QBT ready";
})();
