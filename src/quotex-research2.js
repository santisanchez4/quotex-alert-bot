// Research round 2 (non-OTC forex only), on QD.data = {asset: [[t,o,h,l,c], ...]} (src/quotex-download.js).
// Family: triangular divergence. Every cross XY has a synthetic price built from its two USD legs
// (e.g. EURJPY ≈ EURUSD × USDJPY). d = ln(cross) − ln(synthetic) at each 1m close.
//   lvl_k_w : z = (d − mean_w(d)) / std_w(d) over the previous w minutes; |z| ≥ k → bet the cross converges
//   dlt_k   : one-minute change of d (cross return − synthetic return) ≥ k std → bet it reverts
//   each also in "follow" form (bet the cross keeps going), as a control.
// Also re-scores the simple 1m mean-reversion family on every pair with that pair's own break-even.
// Entry = open of the next candle; N-min expiry = close of candle i+N; draws excluded; one open trade per
// asset+config. Chronological split: TRAIN = first `trainFrac` of the common time range, TEST = the rest.
// Usage: const R = Q2.run(QD.data, {hours:[7,21]}); Q2.top(R, {payouts: {...}})
(() => {
  const USD = { EUR: ["EURUSD", 1], GBP: ["GBPUSD", 1], AUD: ["AUDUSD", 1], JPY: ["USDJPY", -1], CAD: ["USDCAD", -1], CHF: ["USDCHF", -1], USD: null };
  const EXPS = [1, 2, 3, 5];

  function index(rows) { const m = new Map(); rows.forEach((r, i) => m.set(r[0], i)); return m; }
  // ln price of currency X in USD at minute t (close), or NaN
  function lnUsd(D, I, X, t, field = 4) { const leg = USD[X]; if (!leg) return 0; const rows = D[leg[0]]; if (!rows) return NaN; const i = I[leg[0]].get(t); return i === undefined ? NaN : leg[1] * Math.log(rows[i][field]); }

  function configs() {
    const C = [];
    for (const k of [1.5, 2, 2.5, 3]) for (const w of [30, 120]) {
      C.push({ id: `tri_lvl_fade_${k}_${w}`, kind: "lvl", k, w, sgn: -1 });
      C.push({ id: `tri_lvl_follow_${k}_${w}`, kind: "lvl", k, w, sgn: 1 });
    }
    for (const k of [1.5, 2, 3, 4]) {
      C.push({ id: `tri_dlt_fade_${k}`, kind: "dlt", k, w: 120, sgn: -1 });
      C.push({ id: `tri_dlt_follow_${k}`, kind: "dlt", k, w: 120, sgn: 1 });
    }
    return C;
  }

  function prepCross(D, I, a) {
    const X = a.slice(0, 3), Y = a.slice(3, 6); if (X === "USD" || Y === "USD" || !USD[X] || !USD[Y]) return null;
    const rows = D[a], n = rows.length, d = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i++) { const t = rows[i][0], s = lnUsd(D, I, X, t) - lnUsd(D, I, Y, t); d[i] = Math.log(rows[i][4]) - s; }
    // rolling stats over previous w (excluding i) for the level z; delta std over previous 120
    const z = {}, dz = new Float64Array(n).fill(NaN);
    for (const w of [30, 120]) {
      const out = new Float64Array(n).fill(NaN);
      for (let i = w + 1; i < n; i++) {
        if (rows[i][0] - rows[i - w][0] !== 60 * w) continue;
        let s = 0, s2 = 0, ok = true; for (let j = i - w; j < i; j++) { if (isNaN(d[j])) { ok = false; break; } s += d[j]; s2 += d[j] * d[j]; }
        if (!ok || isNaN(d[i])) continue; const mu = s / w, sd = Math.sqrt(Math.max(1e-18, s2 / w - mu * mu)); out[i] = (d[i] - mu) / sd;
      }
      z[w] = out;
    }
    for (let i = 122; i < n; i++) {
      if (rows[i][0] - rows[i - 121][0] !== 60 * 121) continue;
      let s = 0, s2 = 0, ok = true; for (let j = i - 120; j < i; j++) { const v = d[j] - d[j - 1]; if (isNaN(v)) { ok = false; break; } s += v; s2 += v * v; }
      const v = d[i] - d[i - 1]; if (!ok || isNaN(v)) continue; const sd = Math.sqrt(Math.max(1e-18, s2 / 120 - (s / 120) ** 2)); dz[i] = v / sd;
    }
    return { rows, n, z, dz };
  }

  function run(D, { hours = [7, 21], trainFrac = 0.6 } = {}) {
    const I = {}; for (const a in D) I[a] = index(D[a]);
    let t0 = Infinity, t1 = -Infinity; for (const a in D) { t0 = Math.min(t0, D[a][0][0]); t1 = Math.max(t1, D[a][D[a].length - 1][0]); }
    const split = t0 + trainFrac * (t1 - t0);
    const C = configs(), res = {};
    for (const cf of C) { res[cf.id] = {}; for (const e of EXPS) res[cf.id][e] = { tr: [0, 0], te: [0, 0], byAsset: {} }; }
    for (const a in D) {
      const x = prepCross(D, I, a); if (!x) continue;
      for (const cf of C) for (const e of EXPS) {
        const r = res[cf.id][e], ba = r.byAsset[a] = r.byAsset[a] || { tr: [0, 0], te: [0, 0] };
        let busy = 0;
        for (let i = 130; i < x.n - e; i++) {
          if (i < busy) continue;
          const T = x.rows[i][0]; if (x.rows[i + e][0] - T !== 60 * e) continue;
          const dt = new Date((T + 60) * 1000), hr = dt.getUTCHours(), dw = dt.getUTCDay();
          if (hr < hours[0] || hr >= hours[1] || dw === 0 || dw === 6) continue;
          const v = cf.kind === "lvl" ? x.z[cf.w][i] : x.dz[i]; if (!(Math.abs(v) >= cf.k)) continue;
          const s = cf.sgn * Math.sign(v);
          busy = i + e + 1;
          const diff = s * (x.rows[i + e][4] - x.rows[i + 1][1]); if (diff === 0) continue;
          const k = T < split ? "tr" : "te", w = diff > 0 ? 0 : 1; r[k][w]++; ba[k][w]++;
        }
      }
    }
    return { res, split, t0, t1 };
  }

  const pct = ([W, L]) => W + L ? 100 * W / (W + L) : NaN;
  function erf(x) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return s * y; }
  function pval([W, L], be) { const n = W + L; if (!n) return 1; const z = (W / n - be) / Math.sqrt(be * (1 - be) / n); return 0.5 * (1 + erf(-z / Math.SQRT2)); }
  // expected profit per $1 stake on TEST at the asset's payout (pct of stake)
  const ev = ([W, L], pay) => W + L ? (W * pay / 100 - L) / (W + L) : NaN;

  // Rank configs (pooled over assets) by TRAIN win rate, show TEST. Then per asset+config, chosen on TRAIN EV.
  function top({ res }, { minTrain = 150, k = 12, payouts = {}, defPay = 80, minAssetTrain = 40 } = {}) {
    const pooled = [];
    for (const id in res) for (const e of EXPS) { const r = res[id][e], ntr = r.tr[0] + r.tr[1]; if (ntr < minTrain) continue; pooled.push({ id, e, train: +pct(r.tr).toFixed(1), ntr, test: +pct(r.te).toFixed(1), nte: r.te[0] + r.te[1] }); }
    pooled.sort((a, b) => b.train - a.train);
    const per = [];
    for (const id in res) for (const e of EXPS) for (const a in res[id][e].byAsset) {
      const b = res[id][e].byAsset[a], ntr = b.tr[0] + b.tr[1]; if (ntr < minAssetTrain) continue; const pay = payouts[a] ?? defPay;
      per.push({ a, id, e, pay, train: +pct(b.tr).toFixed(1), ntr, evTr: +ev(b.tr, pay).toFixed(3), test: +pct(b.te).toFixed(1), nte: b.te[0] + b.te[1], evTe: +ev(b.te, pay).toFixed(3), p: +pval(b.te, 1 / (1 + pay / 100)).toFixed(3) });
    }
    per.sort((x, y) => y.evTr - x.evTr);
    // honest summary of "pick the best per asset on train": aggregate their TEST results
    const best = {}; for (const r of per) if (!best[r.a]) best[r.a] = r;
    const agg = Object.values(best).reduce((s, r) => { const W = Math.round(r.test / 100 * r.nte); s.W += W; s.n += r.nte; s.pnl += r.evTe * r.nte; return s; }, { W: 0, n: 0, pnl: 0 });
    return { pooledTop: pooled.slice(0, k), perAssetTop: per.slice(0, k), bestPerAssetTest: { trades: agg.n, win: +(100 * agg.W / agg.n).toFixed(1), evPerTrade: +(agg.pnl / agg.n).toFixed(3) } };
  }

  window.Q2 = { run, top, configs, pct, pval, ev };
  return "Q2 ready";
})();

// QRS2: the candle-pattern families of src/quotex-research.js (streak, RSI, Bollinger, big bar; fade/follow),
// re-run with the same chronological TRAIN/TEST split and weekday 07–21 UTC filter, output compatible with Q2.top.
(() => {
  function rsiArr(c, p) { const o = new Float64Array(c.length).fill(NaN); if (c.length <= p) return o; let g = 0, l = 0; for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d > 0 ? g += d : l -= d; } g /= p; l /= p; o[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l); for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } return o; }
  function atrArr(h, l, c, p) { const o = new Float64Array(c.length).fill(NaN); let a = 0; for (let i = 1; i < c.length; i++) { const t = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); if (i <= p) { a += t; if (i === p) { a /= p; o[i] = a; } } else { a = (a * (p - 1) + t) / p; o[i] = a; } } return o; }
  function bbArr(c, p) { const m = new Float64Array(c.length).fill(NaN), sd = new Float64Array(c.length).fill(NaN); let s = 0, s2 = 0; for (let i = 0; i < c.length; i++) { s += c[i]; s2 += c[i] * c[i]; if (i >= p) { s -= c[i - p]; s2 -= c[i - p] * c[i - p]; } if (i >= p - 1) { const mu = s / p; m[i] = mu; sd[i] = Math.sqrt(Math.max(0, s2 / p - mu * mu)); } } return { m, sd }; }
  const EXPS = [1, 2, 3, 5];
  function configs() {
    const C = [];
    for (const k of [3, 4, 5, 6, 7]) { C.push({ id: `streak_fade_${k}`, f: (x, i) => x.run[i] >= k ? -x.col[i] : 0 }); C.push({ id: `streak_follow_${k}`, f: (x, i) => x.run[i] >= k ? x.col[i] : 0 }); }
    for (const p of [3, 5, 7, 14]) for (const L of [10, 15, 20, 25, 30]) { C.push({ id: `rsi${p}_fade_${L}`, f: (x, i) => { const r = x.rsi[p][i]; return r <= L ? 1 : r >= 100 - L ? -1 : 0; } }); C.push({ id: `rsi${p}_follow_${L}`, f: (x, i) => { const r = x.rsi[p][i]; return r <= L ? -1 : r >= 100 - L ? 1 : 0; } }); }
    for (const k of [2, 2.5, 3]) { C.push({ id: `bb20_fade_${k}`, f: (x, i) => { const m = x.bb.m[i], s = x.bb.sd[i], c = x.c[i]; return c > m + k * s ? -1 : c < m - k * s ? 1 : 0; } }); C.push({ id: `bb20_follow_${k}`, f: (x, i) => { const m = x.bb.m[i], s = x.bb.sd[i], c = x.c[i]; return c > m + k * s ? 1 : c < m - k * s ? -1 : 0; } }); }
    for (const m of [1.5, 2, 3]) { C.push({ id: `bigbar_fade_${m}`, f: (x, i) => Math.abs(x.c[i] - x.o[i]) > m * x.atr[i - 1] ? -Math.sign(x.c[i] - x.o[i]) : 0 }); C.push({ id: `bigbar_follow_${m}`, f: (x, i) => Math.abs(x.c[i] - x.o[i]) > m * x.atr[i - 1] ? Math.sign(x.c[i] - x.o[i]) : 0 }); }
    return C;
  }
  function prep(rows) {
    const n = rows.length, t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
    rows.forEach((r, i) => { t[i] = r[0]; o[i] = r[1]; h[i] = r[2]; l[i] = r[3]; c[i] = r[4]; });
    const col = new Int8Array(n), run = new Int32Array(n);
    for (let i = 0; i < n; i++) { col[i] = Math.sign(c[i] - o[i]); run[i] = col[i] !== 0 && i > 0 && col[i] === col[i - 1] && t[i] - t[i - 1] === 60 ? run[i - 1] + 1 : col[i] !== 0 ? 1 : 0; }
    const rsi = {}; for (const p of [3, 5, 7, 14]) rsi[p] = rsiArr(c, p);
    return { n, t, o, h, l, c, col, run, rsi, atr: atrArr(h, l, c, 14), bb: bbArr(c, 20) };
  }
  function run(data, { hours = [7, 21], trainFrac = 0.6 } = {}) {
    let t0 = Infinity, t1 = -Infinity; for (const a in data) { t0 = Math.min(t0, data[a][0][0]); t1 = Math.max(t1, data[a][data[a].length - 1][0]); }
    const split = t0 + trainFrac * (t1 - t0);
    const C = configs(), res = {};
    for (const cf of C) { res[cf.id] = {}; for (const e of EXPS) res[cf.id][e] = { tr: [0, 0], te: [0, 0], byAsset: {} }; }
    for (const a in data) {
      const x = prep(data[a]);
      for (const cf of C) for (const e of EXPS) {
        const r = res[cf.id][e], ba = r.byAsset[a] = r.byAsset[a] || { tr: [0, 0], te: [0, 0] };
        let busy = 0;
        for (let i = 40; i < x.n - e; i++) {
          if (i < busy) continue;
          const T = x.t[i];
          if (x.t[i + e] - T !== 60 * e || T - x.t[i - 30] !== 1800) continue;
          const d = new Date((T + 60) * 1000), hr = d.getUTCHours(), dw = d.getUTCDay(); if (hr < hours[0] || hr >= hours[1] || dw === 0 || dw === 6) continue;
          const s = cf.f(x, i); if (!s) continue;
          busy = i + e + 1;
          const diff = s * (x.c[i + e] - x.o[i + 1]); if (diff === 0) continue;
          const k = T < split ? "tr" : "te", w = diff > 0 ? 0 : 1; r[k][w]++; ba[k][w]++;
        }
      }
    }
    return { res, split, t0, t1 };
  }
  window.QRS2 = { run, prep, configs };
})();
