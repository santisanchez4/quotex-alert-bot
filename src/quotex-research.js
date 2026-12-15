// In-page strategy research on Quotex's own 1m history (QD.data[asset] = [[t,o,h,l,c], ...]).
// Every config is scored separately on a TRAIN half and a TEST half of each asset's history (split at the
// asset's time midpoint). Pick configs on TRAIN only; TEST is the honest estimate.
// Entry = open of the candle after the signal candle; N-min expiry = close of candle i+N. Draws excluded.
// One open trade per asset per config (signals during an open trade are skipped).
// Usage: const R = QRS.run(QD.data, {hours: [7, 21]}); QRS.top(R, {...})
(() => {
  function emaArr(v, p) { const o = new Float64Array(v.length).fill(NaN); if (v.length < p) return o; let s = 0; for (let i = 0; i < p; i++) s += v[i]; let e = s / p; o[p - 1] = e; const k = 2 / (p + 1); for (let i = p; i < v.length; i++) { e = v[i] * k + e * (1 - k); o[i] = e; } return o; }
  function rsiArr(c, p) { const o = new Float64Array(c.length).fill(NaN); if (c.length <= p) return o; let g = 0, l = 0; for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d > 0 ? g += d : l -= d; } g /= p; l /= p; o[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l); for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } return o; }
  function atrArr(h, l, c, p) { const o = new Float64Array(c.length).fill(NaN); let a = 0; for (let i = 1; i < c.length; i++) { const t = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); if (i <= p) { a += t; if (i === p) { a /= p; o[i] = a; } } else { a = (a * (p - 1) + t) / p; o[i] = a; } } return o; }
  function bbArr(c, p) { const m = new Float64Array(c.length).fill(NaN), sd = new Float64Array(c.length).fill(NaN); let s = 0, s2 = 0; for (let i = 0; i < c.length; i++) { s += c[i]; s2 += c[i] * c[i]; if (i >= p) { s -= c[i - p]; s2 -= c[i - p] * c[i - p]; } if (i >= p - 1) { const mu = s / p; m[i] = mu; sd[i] = Math.sqrt(Math.max(0, s2 / p - mu * mu)); } } return { m, sd }; }

  const EXPS = [1, 2, 3, 5];
  // Each config: (ctx, i) => +1 call, -1 put, 0 none. ctx holds the asset's arrays and indicators.
  function configs() {
    const C = [];
    for (const k of [3, 4, 5, 6, 7]) {
      C.push({ id: `streak_fade_${k}`, f: (x, i) => x.run[i] >= k ? -x.col[i] : 0 });
      C.push({ id: `streak_follow_${k}`, f: (x, i) => x.run[i] >= k ? x.col[i] : 0 });
    }
    for (const p of [3, 5, 7, 14]) for (const L of [10, 15, 20, 25, 30]) {
      C.push({ id: `rsi${p}_fade_${L}`, f: (x, i) => { const r = x.rsi[p][i]; return r <= L ? 1 : r >= 100 - L ? -1 : 0; } });
      C.push({ id: `rsi${p}_follow_${L}`, f: (x, i) => { const r = x.rsi[p][i]; return r <= L ? -1 : r >= 100 - L ? 1 : 0; } });
    }
    for (const k of [2, 2.5, 3]) {
      C.push({ id: `bb20_fade_${k}`, f: (x, i) => { const m = x.bb.m[i], s = x.bb.sd[i], c = x.c[i]; return c > m + k * s ? -1 : c < m - k * s ? 1 : 0; } });
      C.push({ id: `bb20_follow_${k}`, f: (x, i) => { const m = x.bb.m[i], s = x.bb.sd[i], c = x.c[i]; return c > m + k * s ? 1 : c < m - k * s ? -1 : 0; } });
    }
    for (const m of [1.5, 2, 3]) {
      C.push({ id: `bigbar_fade_${m}`, f: (x, i) => Math.abs(x.c[i] - x.o[i]) > m * x.atr[i - 1] ? -Math.sign(x.c[i] - x.o[i]) : 0 });
      C.push({ id: `bigbar_follow_${m}`, f: (x, i) => Math.abs(x.c[i] - x.o[i]) > m * x.atr[i - 1] ? Math.sign(x.c[i] - x.o[i]) : 0 });
    }
    // trend-aligned pullback (simplified version of strategy.js): EMA50 vs EMA200 trend, touch of EMA20, strong bar back with trend
    C.push({ id: `pullback_follow`, f: (x, i) => x.pb[i] });
    C.push({ id: `pullback_fade`, f: (x, i) => -x.pb[i] });
    return C;
  }

  function prep(rows) {
    const n = rows.length, t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
    rows.forEach((r, i) => { t[i] = r[0]; o[i] = r[1]; h[i] = r[2]; l[i] = r[3]; c[i] = r[4]; });
    const col = new Int8Array(n), run = new Int32Array(n);
    for (let i = 0; i < n; i++) { col[i] = Math.sign(c[i] - o[i]); run[i] = col[i] !== 0 && i > 0 && col[i] === col[i - 1] && t[i] - t[i - 1] === 60 ? run[i - 1] + 1 : col[i] !== 0 ? 1 : 0; }
    const rsi = {}; for (const p of [3, 5, 7, 14]) rsi[p] = rsiArr(c, p);
    const e20 = emaArr(c, 20), e50 = emaArr(c, 50), e200 = emaArr(c, 200), atr = atrArr(h, l, c, 14);
    const pb = new Int8Array(n);
    for (let i = 205; i < n; i++) {
      const up = e50[i] > e200[i], body = Math.abs(c[i] - o[i]);
      let touched = false; for (let j = i - 4; j < i; j++) if (up ? l[j] <= e20[j] : h[j] >= e20[j]) touched = true;
      if (!touched || body < 0.35 * atr[i]) continue;
      if (up && c[i] > o[i] && c[i] > e20[i]) pb[i] = 1;
      if (!up && c[i] < o[i] && c[i] < e20[i]) pb[i] = -1;
    }
    return { n, t, o, h, l, c, col, run, rsi, atr, bb: bbArr(c, 20), pb };
  }

  // res[cfg][exp] = {tr:[W,L], te:[W,L], hr: {bucket: [W,L]} (test+train)}
  function run(data, { hours = null, weekdaysOnly = false, assets = null } = {}) {
    const C = configs(), res = {};
    for (const cf of C) { res[cf.id] = {}; for (const e of EXPS) res[cf.id][e] = { tr: [0, 0], te: [0, 0], byAsset: {} }; }
    for (const a of assets || Object.keys(data)) {
      const x = prep(data[a]), split = (x.t[0] + x.t[x.n - 1]) / 2;
      for (const cf of C) for (const e of EXPS) {
        const r = res[cf.id][e], ba = r.byAsset[a] = r.byAsset[a] || { tr: [0, 0], te: [0, 0] };
        let busy = 0;
        for (let i = 210; i < x.n - e; i++) {
          if (i < busy) continue;
          const T = x.t[i];
          if (x.t[i + e] - T !== 60 * e || T - x.t[i - 30] !== 1800) continue;
          if (hours || weekdaysOnly) { const d = new Date((T + 60) * 1000), hr = d.getUTCHours(), dw = d.getUTCDay(); if (hours && (hr < hours[0] || hr >= hours[1])) continue; if (weekdaysOnly && (dw === 0 || dw === 6)) continue; }
          const s = cf.f(x, i); if (!s) continue;
          busy = i + e + 1;
          const entry = x.o[i + 1], diff = s * (x.c[i + e] - entry);
          if (diff === 0) continue;
          const k = T < split ? "tr" : "te", w = diff > 0 ? 0 : 1;
          r[k][w]++; ba[k][w]++;
        }
      }
    }
    return res;
  }

  const pct = ([W, L]) => W + L ? 100 * W / (W + L) : NaN;
  // one-sided binomial p-value that true win rate <= be (normal approx), for the TEST half
  function pval([W, L], be) { const n = W + L; if (!n) return 1; const z = (W / n - be) / Math.sqrt(be * (1 - be) / n); return 0.5 * (1 + erf(-z / Math.SQRT2)); }
  function erf(x) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return s * y; }

  // Rank configs by TRAIN win rate (min trades), then show their TEST result.
  function top(res, { minTrain = 150, k = 15, payout = 0.85 } = {}) {
    const be = 1 / (1 + payout), rows = [];
    for (const id in res) for (const e of EXPS) { const r = res[id][e]; const ntr = r.tr[0] + r.tr[1]; if (ntr < minTrain) continue; rows.push({ id, e, train: +pct(r.tr).toFixed(1), ntr, test: +pct(r.te).toFixed(1), nte: r.te[0] + r.te[1], p: +pval(r.te, be).toFixed(4) }); }
    rows.sort((a, b) => b.train - a.train);
    return { breakEven: +(100 * be).toFixed(1), configsTested: rows.length, top: rows.slice(0, k) };
  }

  window.QRS = { run, top, prep, configs, pct, pval };
  return "QRS ready";
})();
