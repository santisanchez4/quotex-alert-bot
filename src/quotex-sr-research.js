// In-page support/resistance research on Quotex 1m history (QD.data[asset] = [[t,o,h,l,c], ...]).
// Same protocol as src/quotex-research.js: each config scored on TRAIN (first half of each asset's history)
// and TEST (second half); entry = open of next candle, N-min expiry = close of candle i+N, draws excluded,
// one open trade per asset per config. No look-ahead: a swing level exists only once it is confirmed.
// Usage: const R = QSR.run(QD.data, {assets, hours:[7,21], weekdaysOnly:true}); QSR.top(R, {...})
(() => {
  const EXPS = [1, 2, 3, 5];

  function atrArr(h, l, c, p) { const o = new Float64Array(c.length).fill(NaN); let a = 0; for (let i = 1; i < c.length; i++) { const t = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); if (i <= p) { a += t; if (i === p) { a /= p; o[i] = a; } } else { a = (a * (p - 1) + t) / p; o[i] = a; } } return o; }

  function prep(rows) {
    const n = rows.length, t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
    rows.forEach((r, i) => { t[i] = r[0]; o[i] = r[1]; h[i] = r[2]; l[i] = r[3]; c[i] = r[4]; });
    return { n, t, o, h, l, c, atr: atrArr(h, l, c, 14) };
  }

  // Swing levels on timeframe tf (1 or 5 min): pivot high/low with k bars each side.
  // Returns per-1m-index lists of levels that become known at that index: {px, kind:+1 resistance/-1 support}.
  function swingEvents(x, tf, k) {
    const ev = new Map();
    let bars = [];
    if (tf === 1) bars = Array.from({ length: x.n }, (_, i) => ({ t: x.t[i], h: x.h[i], l: x.l[i], last: i }));
    else { for (let i = 0; i < x.n; i++) { const b = Math.floor(x.t[i] / (60 * tf)) * 60 * tf, cur = bars[bars.length - 1]; if (cur && cur.t === b) { cur.h = Math.max(cur.h, x.h[i]); cur.l = Math.min(cur.l, x.l[i]); cur.last = i; } else bars.push({ t: b, h: x.h[i], l: x.l[i], last: i }); } }
    for (let j = k; j < bars.length - k; j++) {
      let hi = true, lo = true;
      for (let d = 1; d <= k; d++) { if (bars[j - d].h >= bars[j].h || bars[j + d].h > bars[j].h) hi = false; if (bars[j - d].l <= bars[j].l || bars[j + d].l < bars[j].l) lo = false; }
      if (!hi && !lo) continue;
      const known = bars[j + k].last; // confirmed when bar j+k has closed
      const arr = ev.get(known) || []; if (hi) arr.push({ px: bars[j].h, kind: 1, t: bars[j].t }); if (lo) arr.push({ px: bars[j].l, kind: -1, t: bars[j].t }); ev.set(known, arr);
    }
    return ev;
  }

  // Generic level strategy. levelsAt(i) -> array of {px, kind}. mode "reject" | "break". tol in ATR units.
  function levelSignal(x, i, levels, mode, tol) {
    const a = x.atr[i - 1]; if (!(a > 0)) return 0;
    const tl = tol * a; let s = 0;
    for (const L of levels) {
      if (mode === "reject") {
        if (L.kind === 1 && x.h[i] >= L.px - tl && x.c[i] < L.px && x.c[i] < x.o[i]) s = s === 1 ? 2 : -1;
        if (L.kind === -1 && x.l[i] <= L.px + tl && x.c[i] > L.px && x.c[i] > x.o[i]) s = s === -1 ? 2 : 1;
      } else {
        if (L.kind === 1 && x.c[i] > L.px + tl && x.c[i - 1] <= L.px) s = s === -1 ? 2 : 1;
        if (L.kind === -1 && x.c[i] < L.px - tl && x.c[i - 1] >= L.px) s = s === 1 ? 2 : -1;
      }
    }
    return s === 2 ? 0 : s; // conflicting signals → skip
  }

  // Build per-config signal arrays for one asset.
  function signals(x) {
    const out = {};
    // 1) swing S/R
    for (const tf of [1, 5]) for (const k of [3, 5, 10]) for (const life of [120, 480]) {
      const ev = swingEvents(x, tf, k), act = [];
      const sig = { reject_01: new Int8Array(x.n), reject_03: new Int8Array(x.n), break_01: new Int8Array(x.n), break_03: new Int8Array(x.n) };
      for (let i = 1; i < x.n; i++) {
        const add = ev.get(i - 1); if (add) act.push(...add.map(L => ({ ...L, exp: x.t[i] + life * 60 })));
        while (act.length && act[0].exp <= x.t[i]) act.shift();
        if (act.length > 60) act.splice(0, act.length - 60);
        if (!act.length) continue;
        sig.reject_01[i] = levelSignal(x, i, act, "reject", 0.1); sig.reject_03[i] = levelSignal(x, i, act, "reject", 0.3);
        sig.break_01[i] = levelSignal(x, i, act, "break", 0.1); sig.break_03[i] = levelSignal(x, i, act, "break", 0.3);
      }
      for (const m in sig) out[`swing_tf${tf}_k${k}_life${life}_${m}`] = sig[m];
    }
    // 2) round numbers (unit = 10^(floor(log10 p) - 2): EURUSD 0.01, USDJPY 1); half and full steps
    for (const step of [0.5, 1]) {
      const sig = { reject_01: new Int8Array(x.n), break_01: new Int8Array(x.n) };
      for (let i = 1; i < x.n; i++) {
        const unit = Math.pow(10, Math.floor(Math.log10(x.c[i])) - 2) * step;
        const lv = Math.round(x.c[i] / unit) * unit, levels = [{ px: lv, kind: 1 }, { px: lv, kind: -1 }];
        sig.reject_01[i] = levelSignal(x, i, levels, "reject", 0.1); sig.break_01[i] = levelSignal(x, i, levels, "break", 0.1);
      }
      for (const m in sig) out[`round_${step}_${m}`] = sig[m];
    }
    // 3) previous UTC day's high / low
    {
      const sig = { reject_01: new Int8Array(x.n), reject_03: new Int8Array(x.n), break_01: new Int8Array(x.n) };
      let day = -1, dh = -Infinity, dl = Infinity, prev = null;
      for (let i = 1; i < x.n; i++) {
        const d = Math.floor(x.t[i] / 86400);
        if (d !== day) { if (day >= 0) prev = [{ px: dh, kind: 1 }, { px: dl, kind: -1 }]; day = d; dh = -Infinity; dl = Infinity; }
        if (prev) { sig.reject_01[i] = levelSignal(x, i, prev, "reject", 0.1); sig.reject_03[i] = levelSignal(x, i, prev, "reject", 0.3); sig.break_01[i] = levelSignal(x, i, prev, "break", 0.1); }
        dh = Math.max(dh, x.h[i]); dl = Math.min(dl, x.l[i]);
      }
      for (const m in sig) out[`prevday_${m}`] = sig[m];
    }
    // 4) double top / bottom: a new confirmed 1m swing within tol*ATR of an earlier swing of the same kind (last 2 h)
    //    → the second swing marks the level; trade the rejection on a later touch
    for (const k of [5, 10]) for (const tol of [0.2, 0.5]) {
      const ev = swingEvents(x, 1, k), hist = [], act = [], sig = new Int8Array(x.n);
      for (let i = 1; i < x.n; i++) {
        const add = ev.get(i - 1);
        if (add) for (const L of add) {
          const a = x.atr[i - 1];
          if (a > 0 && hist.some(H => H.kind === L.kind && Math.abs(H.px - L.px) <= tol * a && L.t - H.t >= 60 * 2 * k)) act.push({ px: L.px, kind: L.kind, exp: x.t[i] + 120 * 60 });
          hist.push(L);
        }
        while (hist.length && hist[0].t < x.t[i] - 7200) hist.shift();
        while (act.length && act[0].exp <= x.t[i]) act.shift();
        if (act.length) sig[i] = levelSignal(x, i, act, "reject", 0.1);
      }
      out[`double_k${k}_tol${tol}_reject`] = sig;
    }
    return out;
  }

  function run(data, { assets = null, hours = null, weekdaysOnly = false } = {}) {
    const res = {};
    for (const a of assets || Object.keys(data)) {
      const x = prep(data[a]), split = (x.t[0] + x.t[x.n - 1]) / 2, S = signals(x);
      for (const id in S) for (const e of EXPS) {
        const r = (res[id] = res[id] || {})[e] = res[id][e] || { tr: [0, 0], te: [0, 0], byAsset: {} };
        const ba = r.byAsset[a] = r.byAsset[a] || { tr: [0, 0], te: [0, 0] }, sg = S[id];
        let busy = 0;
        for (let i = 31; i < x.n - e; i++) {
          if (i < busy || !sg[i]) continue;
          const T = x.t[i];
          if (x.t[i + e] - T !== 60 * e || T - x.t[i - 30] !== 1800) continue;
          if (hours || weekdaysOnly) { const d = new Date((T + 60) * 1000), hr = d.getUTCHours(), dw = d.getUTCDay(); if (hours && (hr < hours[0] || hr >= hours[1])) continue; if (weekdaysOnly && (dw === 0 || dw === 6)) continue; }
          busy = i + e + 1;
          const diff = sg[i] * (x.c[i + e] - x.o[i + 1]); if (diff === 0) continue;
          const k = T < split ? "tr" : "te", w = diff > 0 ? 0 : 1; r[k][w]++; ba[k][w]++;
        }
      }
    }
    return res;
  }

  const pct = ([W, L]) => W + L ? 100 * W / (W + L) : NaN;
  function top(res, { minTrain = 150, k = 15 } = {}) {
    const rows = [];
    for (const id in res) for (const e of EXPS) { const r = res[id][e]; if (!r) continue; const ntr = r.tr[0] + r.tr[1]; if (ntr < minTrain) continue; rows.push({ id, e, train: +pct(r.tr).toFixed(1), ntr, test: +pct(r.te).toFixed(1), nte: r.te[0] + r.te[1] }); }
    rows.sort((a, b) => b.train - a.train);
    return { configsTested: rows.length, top: rows.slice(0, k) };
  }
  function cherry(res, thr, minN = 100) {
    let sel = 0, W = 0, L = 0, tW = 0, tL = 0;
    for (const id in res) for (const e in res[id]) for (const a in res[id][e].byAsset) { const b = res[id][e].byAsset[a], n = b.tr[0] + b.tr[1]; if (n >= minN && b.tr[0] / n >= thr) { sel++; W += b.te[0]; L += b.te[1]; tW += b.tr[0]; tL += b.tr[1]; } }
    return { picks: sel, train: +(100 * tW / (tW + tL)).toFixed(1), test: +(100 * W / (W + L)).toFixed(1), nTest: W + L };
  }
  window.QSR = { run, top, cherry, prep, signals };
  return "QSR ready";
})();
