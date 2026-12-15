#!/usr/bin/env node
"use strict";

// Out-of-sample evaluation and risk table for the Quotex research notes.
//
// This file does not place orders and does not talk to Quotex.
// Price history, when downloaded, is Dukascopy BID 1-minute candles (a public
// feed), not Quotex's dealing prices. A result here is not a Quotex backtest.
//
// Parameter lock (2026-12-15, before the first look at this download):
// do not edit FROZEN to improve the holdout. The pass/fail rule is fixed below.

const fs = require("fs");
const path = require("path");
const https = require("https");
const zlib = require("zlib");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const DAY_DIR = path.join(ROOT, "data", "dukascopy");
const MERGED = path.join(ROOT, "data", "m1");

const FROZEN = {
  // Primary rule: fade a 1-minute move that is extreme versus the previous hour.
  fade: {
    z: 2.5,
    window: 60,
    expiryMin: 1,
    secondaryExpiryMin: 3,
    pairs: ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"],
  },
  // Second rule: one clock-hour drift, chosen on the train block only.
  session: {
    expiryMin: 5,
    minTrain: 150,
    minValidation: 50,
    validationP: 0.05,
    pairs: ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"],
  },
  // Diagnostic only: the live engine's triangular rule, copied from
  // src/quotex-engine-tri.js CFG. Not a candidate. Not re-tuned here.
  tri: {
    k: 3,
    w: 30,
    expiryMin: 2,
    pairs: ["AUDCAD", "AUDCHF", "AUDJPY", "CADJPY"],
  },
  hours: [7, 21],
  // Chronological blocks of the downloaded span. Test is the last 25%.
  trainFrac: 0.5,
  validationFrac: 0.75,
  // Primary hurdle is the low end of the owner's 80–88% payout range.
  primaryPayout: 0.8,
  payouts: [0.8, 0.88],
  bootstrapIters: 4000,
  seed: 20261215,
};

const LEGS = {
  EUR: ["EURUSD", 1],
  GBP: ["GBPUSD", 1],
  AUD: ["AUDUSD", 1],
  JPY: ["USDJPY", -1],
  CAD: ["USDCAD", -1],
  CHF: ["USDCHF", -1],
};

const POINT = (pair) => (pair.endsWith("JPY") ? 1000 : 100000);

const SANITY = {
  EURUSD: [0.7, 1.6],
  GBPUSD: [0.9, 1.8],
  USDJPY: [90, 220],
  AUDUSD: [0.45, 0.95],
  USDCAD: [1.0, 1.7],
  USDCHF: [0.65, 1.2],
  AUDCAD: [0.6, 1.2],
  AUDCHF: [0.35, 0.9],
  AUDJPY: [60, 140],
  CADJPY: [70, 160],
};

const PY_DECODE = `
import sys, lzma, struct, json
point = float(sys.argv[1])
day0 = int(sys.argv[2])
raw = lzma.decompress(sys.stdin.buffer.read())
out = []
for i in range(0, len(raw) - 23, 24):
    sec, o, c, lo, hi, vol = struct.unpack_from(">IIIIIf", raw, i)
    if vol <= 0 or o <= 0 or c <= 0 or hi <= 0 or lo <= 0:
        continue
    out.append([day0 + int(sec), o / point, hi / point, lo / point, c / point])
json.dump(out, sys.stdout)
`;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dayKey(unixSec) {
  return new Date(unixSec * 1000).toISOString().slice(0, 10);
}

function inSession(unixSec) {
  const d = new Date(unixSec * 1000);
  const dow = d.getUTCDay();
  const hr = d.getUTCHours();
  if (dow === 0 || dow === 6) return false;
  return hr >= FROZEN.hours[0] && hr < FROZEN.hours[1];
}

function breakEven(payout) {
  return 1 / (1 + payout);
}

function wilson(wins, n, z = 1.96) {
  if (!n) return null;
  const ph = wins / n;
  const z2 = z * z;
  const den = 1 + z2 / n;
  const center = (ph + z2 / (2 * n)) / den;
  const marg = (z * Math.sqrt((ph * (1 - ph)) / n + z2 / (4 * n * n))) / den;
  return [center - marg, center + marg];
}

function logSumExp(logs) {
  let m = -Infinity;
  for (const x of logs) if (x > m) m = x;
  if (m === -Infinity) return -Infinity;
  let s = 0;
  for (const x of logs) s += Math.exp(x - m);
  return m + Math.log(s);
}

// One-sided binomial tail. "greater" is P(X >= wins), "less" is P(X <= wins).
function binomTail(wins, n, p, side) {
  if (!n || n < 0) return 1;
  const pp = Math.min(1 - 1e-15, Math.max(1e-15, p));
  const logp = Math.log(pp);
  const logq = Math.log(1 - pp);
  const ks = [];
  if (side === "greater") {
    for (let k = wins; k <= n; k++) ks.push(k);
  } else {
    for (let k = 0; k <= wins; k++) ks.push(k);
  }
  if (!ks.length) return 1;
  const logs = new Array(ks.length);
  let logC = 0;
  let prev = 0;
  for (let i = 0; i < ks.length; i++) {
    const k = ks[i];
    while (prev < k) {
      logC += Math.log(n - prev) - Math.log(prev + 1);
      prev++;
    }
    logs[i] = logC + k * logp + (n - k) * logq;
  }
  return Math.min(1, Math.exp(logSumExp(logs)));
}

function tally(trades) {
  let W = 0;
  let L = 0;
  let D = 0;
  for (const tr of trades) {
    if (tr.win === 1) W++;
    else if (tr.win === 0) L++;
    else D++;
  }
  const decided = W + L;
  return {
    trades: trades.length,
    W,
    L,
    D,
    decided,
    winRate: decided ? W / decided : null,
  };
}

function evOf(stats, payout) {
  if (!stats.trades) return null;
  return (stats.W * payout - stats.L) / stats.trades;
}

function dayBootstrap(trades, iters, seed) {
  const groups = new Map();
  for (const tr of trades) {
    if (!groups.has(tr.day)) groups.set(tr.day, []);
    groups.get(tr.day).push(tr);
  }
  const keys = [...groups.keys()];
  if (!keys.length) return null;
  const rng = mulberry32(seed);
  const rates = [];
  for (let i = 0; i < iters; i++) {
    let W = 0;
    let L = 0;
    for (let k = 0; k < keys.length; k++) {
      const g = groups.get(keys[Math.floor(rng() * keys.length)]);
      for (const tr of g) {
        if (tr.win === 1) W++;
        else if (tr.win === 0) L++;
      }
    }
    rates.push(W + L ? W / (W + L) : NaN);
  }
  rates.sort((a, b) => a - b);
  const lo = rates[Math.floor(0.025 * (rates.length - 1))];
  const hi = rates[Math.ceil(0.975 * (rates.length - 1))];
  return { days: keys.length, lo, hi };
}

function fmtPct(x, digits = 1) {
  if (x === null || x === undefined || Number.isNaN(x)) return "n/a";
  return (100 * x).toFixed(digits) + "%";
}

function fmtP(x) {
  if (x === null || Number.isNaN(x)) return "n/a";
  const pct = 100 * x;
  if (pct >= 1) return pct.toFixed(1) + "%";
  if (pct >= 0.01) return pct.toFixed(3) + "%";
  if (x === 0) return "0";
  return pct.toExponential(2) + "%";
}

function fmtNum(x, d = 4) {
  if (x === null || x === undefined || Number.isNaN(x)) return "n/a";
  return Number(x).toFixed(d);
}

// ── strategies ──────────────────────────────────────────────────────────────

function fadeTrades(bars, pair, expiryMin, ignoreClock = false) {
  const W = FROZEN.fade.window;
  const zMin = FROZEN.fade.z;
  const N = expiryMin;
  const n = bars.length;
  const ret = new Float64Array(n);
  ret.fill(NaN);
  for (let i = 1; i < n; i++) {
    if (bars[i].t - bars[i - 1].t !== 60) continue;
    if (!(bars[i - 1].c > 0) || !(bars[i].c > 0)) continue;
    ret[i] = Math.log(bars[i].c / bars[i - 1].c);
  }
  const trades = [];
  let nextI = 0;
  for (let i = W + 1; i + N < n; i++) {
    if (i < nextI) continue;
    if (Number.isNaN(ret[i])) continue;
    if (bars[i].t - bars[i - W - 1].t !== 60 * (W + 1)) continue;
    let s1 = 0;
    let s2 = 0;
    let ok = true;
    for (let j = i - W; j < i; j++) {
      if (Number.isNaN(ret[j])) {
        ok = false;
        break;
      }
      s1 += ret[j];
      s2 += ret[j] * ret[j];
    }
    if (!ok) continue;
    const mu = s1 / W;
    const sd = Math.sqrt(Math.max(0, s2 / W - mu * mu));
    if (!(sd > 0)) continue;
    const z = (ret[i] - mu) / sd;
    if (!(Math.abs(z) >= zMin)) continue;
    if (bars[i + 1].t !== bars[i].t + 60) continue;
    if (bars[i + N].t !== bars[i].t + 60 * N) continue;
    const entryT = bars[i + 1].t;
    if (!ignoreClock && !inSession(entryT)) continue;
    const entry = bars[i + 1].o;
    const exit = bars[i + N].c;
    const dir = z > 0 ? -1 : 1;
    const diff = dir * (exit - entry);
    trades.push({
      pair,
      t: entryT,
      day: dayKey(entryT),
      win: diff > 0 ? 1 : diff < 0 ? 0 : null,
      entry,
      exit,
      z,
    });
    nextI = i + N;
  }
  return trades;
}

function sessionCandidates(bars, pair) {
  const N = FROZEN.session.expiryMin;
  const out = [];
  for (let i = 0; i + N < bars.length; i++) {
    const minute = new Date(bars[i].t * 1000).getUTCMinutes();
    if (minute % N !== 0) continue;
    if (bars[i + N].t !== bars[i].t + 60 * N) continue;
    const entryT = bars[i].t;
    if (!inSession(entryT)) continue;
    const entry = bars[i].o;
    const exit = bars[i + N - 1].c;
    out.push({
      pair,
      t: entryT,
      day: dayKey(entryT),
      hour: new Date(entryT * 1000).getUTCHours(),
      callWin: exit > entry ? 1 : exit < entry ? 0 : null,
    });
  }
  return out;
}

function selectSession(cands, t0, tTrainEnd) {
  const cells = new Map();
  for (const c of cands) {
    if (c.t < t0 || c.t >= tTrainEnd) continue;
    const key = `${c.pair}|${c.hour}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(c);
  }
  let best = null;
  for (const [key, arr] of cells) {
    let W = 0;
    let L = 0;
    for (const c of arr) {
      if (c.callWin === 1) W++;
      else if (c.callWin === 0) L++;
    }
    const n = W + L;
    if (n < FROZEN.session.minTrain) continue;
    const wr = W / n;
    const edge = Math.abs(wr - 0.5);
    const dir = wr >= 0.5 ? 1 : -1;
    const better =
      !best ||
      edge > best.edge + 1e-12 ||
      (Math.abs(edge - best.edge) <= 1e-12 && n > best.n) ||
      (Math.abs(edge - best.edge) <= 1e-12 && n === best.n && key < best.key);
    if (better) best = { key, edge, dir, n, wr, pair: arr[0].pair, hour: arr[0].hour };
  }
  return best;
}

function sessionTrades(cands, pick, tStart, tEnd) {
  const trades = [];
  for (const c of cands) {
    if (c.pair !== pick.pair || c.hour !== pick.hour) continue;
    if (c.t < tStart || c.t >= tEnd) continue;
    let win = null;
    if (c.callWin === 1 || c.callWin === 0) win = pick.dir === 1 ? c.callWin : c.callWin === 0 ? 1 : 0;
    trades.push({ pair: c.pair, t: c.t, day: c.day, win, hour: c.hour, dir: pick.dir });
  }
  return trades;
}

function triTrades(data) {
  const index = {};
  for (const a of Object.keys(data)) {
    const m = new Map();
    data[a].forEach((bar, i) => m.set(bar.t, i));
    index[a] = m;
  }
  function lnUsd(ccy, t) {
    const leg = LEGS[ccy];
    if (!leg) return 0;
    const i = index[leg[0]] && index[leg[0]].get(t);
    if (i === undefined) return NaN;
    return leg[1] * Math.log(data[leg[0]][i].c);
  }
  const { k, w, expiryMin, pairs } = FROZEN.tri;
  const trades = [];
  for (const a of pairs) {
    const rows = data[a];
    if (!rows) continue;
    const X = a.slice(0, 3);
    const Y = a.slice(3, 6);
    const n = rows.length;
    const d = new Float64Array(n);
    d.fill(NaN);
    for (let i = 0; i < n; i++) {
      const syn = lnUsd(X, rows[i].t) - lnUsd(Y, rows[i].t);
      if (Number.isNaN(syn) || !(rows[i].c > 0)) continue;
      d[i] = Math.log(rows[i].c) - syn;
    }
    let nextI = 0;
    for (let i = w + 1; i + expiryMin < n; i++) {
      if (i < nextI) continue;
      if (rows[i].t - rows[i - w].t !== 60 * w) continue;
      if (rows[i + expiryMin].t - rows[i].t !== 60 * expiryMin) continue;
      let s1 = 0;
      let s2 = 0;
      let ok = true;
      for (let j = i - w; j < i; j++) {
        if (Number.isNaN(d[j])) {
          ok = false;
          break;
        }
        s1 += d[j];
        s2 += d[j] * d[j];
      }
      if (!ok || Number.isNaN(d[i])) continue;
      const mu = s1 / w;
      const sd = Math.sqrt(Math.max(1e-18, s2 / w - mu * mu));
      const z = (d[i] - mu) / sd;
      if (!(Math.abs(z) >= k)) continue;
      const entryT = rows[i + 1].t;
      if (entryT !== rows[i].t + 60) continue;
      if (!inSession(entryT)) continue;
      const entry = rows[i + 1].o;
      const exit = rows[i + expiryMin].c;
      const dir = z > 0 ? -1 : 1;
      const diff = dir * (exit - entry);
      trades.push({
        pair: a,
        t: entryT,
        day: dayKey(entryT),
        win: diff > 0 ? 1 : diff < 0 ? 0 : null,
        z,
      });
      nextI = i + expiryMin + 1;
    }
  }
  trades.sort((a, b) => a.t - b.t || (a.pair < b.pair ? -1 : 1));
  return trades;
}

function sliceByTime(trades, t0, t1) {
  return trades.filter((tr) => tr.t >= t0 && tr.t < t1);
}

function summarizeBlock(trades, payout, seed) {
  const stats = tally(trades);
  const ci = stats.decided ? wilson(stats.W, stats.decided) : null;
  const be = breakEven(payout);
  const pGreater = stats.decided ? binomTail(stats.W, stats.decided, be, "greater") : null;
  const boot = dayBootstrap(trades, FROZEN.bootstrapIters, seed);
  return { stats, ci, be, pGreater, ev: evOf(stats, payout), boot };
}

function formatBlock(label, block) {
  const s = block.stats;
  const lines = [];
  lines.push(
    `${label}: trades ${s.trades} (W ${s.W} / L ${s.L} / ties ${s.D}), win rate ${fmtPct(s.winRate)}`
  );
  if (block.ci) {
    lines.push(
      `  Wilson 95% CI ${fmtPct(block.ci[0])} – ${fmtPct(block.ci[1])}; ` +
        `EV per $1 at this payout ${fmtNum(block.ev, 4)}; ` +
        `one-sided binomial p vs break-even ${fmtNum(block.pGreater, 4)}`
    );
  }
  if (block.boot) {
    lines.push(
      `  Day-block bootstrap 95% CI (${block.boot.days} days) ${fmtPct(block.boot.lo)} – ${fmtPct(block.boot.hi)}`
    );
  }
  return lines.join("\n");
}

function byPair(trades) {
  const m = new Map();
  for (const tr of trades) {
    if (!m.has(tr.pair)) m.set(tr.pair, []);
    m.get(tr.pair).push(tr);
  }
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

// ── risk ────────────────────────────────────────────────────────────────────

// Probability of reaching `targetCents` before the bankroll can no longer
// cover `stakeCents`. Win adds `winCents`. Gauss–Seidel on the cent lattice.
function absorptionProb({ startCents, targetCents, stakeCents, winCents, pWin }) {
  const p = new Float64Array(targetCents);
  let maxDelta = 1;
  let iter = 0;
  while (maxDelta > 1e-14 && iter < 200000) {
    maxDelta = 0;
    iter++;
    for (let b = targetCents - 1; b >= stakeCents; b--) {
      const winTo = b + winCents;
      const loseTo = b - stakeCents;
      const pw = winTo >= targetCents ? 1 : p[winTo];
      const pl = loseTo < stakeCents ? 0 : p[loseTo];
      const next = pWin * pw + (1 - pWin) * pl;
      const d = Math.abs(next - p[b]);
      if (d > maxDelta) maxDelta = d;
      p[b] = next;
    }
  }
  return { prob: p[startCents], iter, maxDelta };
}

function flatRuinTable() {
  const rows = [];
  const winRates = [0.5, 0.53, 0.55, 0.56, 0.58, 0.6];
  const payouts = [0.8, 0.88];
  const targets = [20, 50];
  for (const payout of payouts) {
    for (const wr of winRates) {
      const rec = { payout, wr, be: breakEven(payout), ev: wr * payout - (1 - wr), targets: {} };
      for (const target of targets) {
        const solved = absorptionProb({
          startCents: 500,
          targetCents: target * 100,
          stakeCents: 100,
          winCents: Math.round(payout * 100),
          pWin: wr,
        });
        rec.targets[target] = solved.prob;
        rec.iter = solved.iter;
      }
      rows.push(rec);
    }
  }
  return rows;
}

function mcFlat(wr, payout, target, paths, seed) {
  const rng = mulberry32(seed);
  let hit = 0;
  let censored = 0;
  for (let i = 0; i < paths; i++) {
    let b = 5;
    let steps = 0;
    while (b < target && b >= 1 && steps < 200000) {
      steps++;
      if (rng() < wr) b += payout;
      else b -= 1;
    }
    if (b >= target) hit++;
    else if (b >= 1) censored++;
  }
  return { hit: hit / paths, censored: censored / paths };
}

// One reading of the README ladder. Stakes step up with the bankroll.
// This is not fitted to the published 51% figure.
function ladderStake(bank) {
  if (bank < 1) return 0;
  if (bank < 20) return 1;
  if (bank < 30) return 2;
  if (bank < 40) return 3;
  if (bank < 50) return 4;
  if (bank < 60) return 5;
  if (bank < 70) return 6;
  if (bank < 80) return 7;
  if (bank < 90) return 8;
  if (bank < 100) return 9;
  return 10;
}

function mcLadder({ wr, payout, target, paths, seed }) {
  const rng = mulberry32(seed);
  let hit = 0;
  let censored = 0;
  for (let i = 0; i < paths; i++) {
    let b = 5;
    let steps = 0;
    while (b < target && steps < 200000) {
      const stake = Math.min(ladderStake(b), b);
      if (stake < 1) break;
      if (rng() < wr) b += stake * payout;
      else b -= stake;
      steps++;
    }
    if (b >= target) hit++;
    else if (ladderStake(b) >= 1 && b >= 1) censored++;
  }
  return { hit: hit / paths, censored: censored / paths };
}

function selectionIllusion(rng) {
  // What "the best config" looks like when every config is a coin.
  function bestWinRate(nConfigs, nTrades, p, reps) {
    const sd = Math.sqrt((p * (1 - p)) / nTrades);
    const bests = [];
    for (let r = 0; r < reps; r++) {
      let best = -Infinity;
      for (let c = 0; c < nConfigs; c++) {
        const z = Math.sqrt(-2 * Math.log(Math.max(rng(), 1e-12))) * Math.cos(2 * Math.PI * rng());
        const wr = p + sd * z;
        if (wr > best) best = wr;
      }
      bests.push(best);
    }
    bests.sort((a, b) => a - b);
    return { mean: bests.reduce((s, x) => s + x, 0) / bests.length, p95: bests[Math.floor(0.95 * (bests.length - 1))] };
  }
  function top4Mean(nPairs, nTrades, p, reps) {
    const sd = Math.sqrt((p * (1 - p)) / nTrades);
    const means = [];
    for (let r = 0; r < reps; r++) {
      const w = [];
      for (let c = 0; c < nPairs; c++) {
        const z = Math.sqrt(-2 * Math.log(Math.max(rng(), 1e-12))) * Math.cos(2 * Math.PI * rng());
        w.push(p + sd * z);
      }
      w.sort((a, b) => b - a);
      means.push((w[0] + w[1] + w[2] + w[3]) / 4);
    }
    means.sort((a, b) => a - b);
    return { mean: means.reduce((s, x) => s + x, 0) / means.length, p95: means[Math.floor(0.95 * (means.length - 1))] };
  }
  return {
    bestOf64_n200: bestWinRate(64, 200, 0.5, 2000),
    bestOf256_n200: bestWinRate(256, 200, 0.5, 2000),
    top4of13_n80: top4Mean(13, 80, 0.5, 4000),
    top4of13_n150: top4Mean(13, 150, 0.5, 4000),
  };
}

// ── published-figure arithmetic (no price data required) ────────────────────

function publishedReport() {
  const lines = [];
  lines.push("Published figures (computed from the README and code comments; the candle archive is not in the repo)");
  lines.push(`Break-even: 80% payout → ${fmtPct(breakEven(0.8), 2)}; 85% → ${fmtPct(breakEven(0.85), 2)}; 88% → ${fmtPct(breakEven(0.88), 2)}. Formula p = 1/(1+payout).`);
  const ema = [
    ["1 min", 0.533],
    ["2 min", 0.519],
    ["3 min", 0.495],
    ["5 min", 0.463],
  ];
  lines.push("EMA20 on Quotex candles: README gives 430 signals and these win rates. Draws are not stated, so n=430 is an upper bound on decided trades (CIs are slightly too narrow if there were ties).");
  for (const [label, wr] of ema) {
    const W = Math.round(wr * 430);
    const ci = wilson(W, 430);
    const p80 = binomTail(W, 430, breakEven(0.8), "greater");
    const p88 = binomTail(W, 430, breakEven(0.88), "greater");
    lines.push(
      `  ${label} ${fmtPct(wr)} (W≈${W}/430), Wilson 95% ${fmtPct(ci[0])}–${fmtPct(ci[1])}, ` +
        `p vs 55.56% = ${fmtNum(p80, 3)}, p vs 53.19% = ${fmtNum(p88, 3)}`
    );
  }
  const ftW = 4;
  const ftN = 14;
  const ciFt = wilson(ftW, ftN);
  lines.push(
    `Triangular forward test 4W/10L (n=14): win rate ${fmtPct(4 / 14)}, Wilson 95% ${fmtPct(ciFt[0])}–${fmtPct(ciFt[1])}.`
  );
  lines.push(
    `  P(X<=4 | n=14, p=0.58) = ${fmtNum(binomTail(4, 14, 0.58, "less"), 4)} (how unlikely 4 wins are if the true rate is 58%).`
  );
  lines.push(
    `  P(X<=4 | n=14, p=0.50) = ${fmtNum(binomTail(4, 14, 0.5, "less"), 4)} (vs a coin).`
  );
  lines.push(
    `  P(X<=4 | n=14, p=${breakEven(0.83).toFixed(4)}) = ${fmtNum(binomTail(4, 14, breakEven(0.83), "less"), 4)} (vs break-even at the engine's 83% minimum payout).`
  );
  lines.push(
    `  P(X>=4 | n=14, p=0.50) = ${fmtNum(binomTail(4, 14, 0.5, "greater"), 4)} (the sample does not prove a rate below 50%).`
  );
  // Streak comment in src/quotex-engine-streak.js: 57% test, n=140.
  const streakW = Math.round(0.57 * 140);
  const streakCi = wilson(streakW, 140);
  lines.push(
    `Streak-fade comment (61% train / 57% test, n=140 on the test figure): Wilson 95% ${fmtPct(streakCi[0])}–${fmtPct(streakCi[1])}, ` +
      `p vs 55.56% = ${fmtNum(binomTail(streakW, 140, breakEven(0.8), "greater"), 3)}, ` +
      `p vs 50% = ${fmtNum(binomTail(streakW, 140, 0.5, "greater"), 3)}.`
  );
  return lines.join("\n");
}

function riskReport() {
  const lines = [];
  lines.push("Flat $1 stakes, start $5. Ruin = balance below $1, so the next stake cannot be placed.");
  lines.push("Win pays +payout dollars (80% → +$0.80), loss pays −$1. Ties are not modeled.");
  lines.push("Figures are the absorption probability from the cent-lattice equations, not a simulation.");
  lines.push("");
  lines.push("payout | win rate | EV per $1 | break-even | P(reach $20) | P(reach $50)");
  for (const row of flatRuinTable()) {
    lines.push(
      `${fmtPct(row.payout, 0).padStart(6)} | ${fmtPct(row.wr, 0).padStart(8)} | ${fmtNum(row.ev, 3).padStart(9)} | ${fmtPct(row.be, 2).padStart(10)} | ${fmtP(row.targets[20]).padStart(12)} | ${fmtP(row.targets[50]).padStart(12)}`
    );
  }
  const ladder = mcLadder({ wr: 0.58, payout: 0.85, target: 100, paths: 50000, seed: FROZEN.seed });
  const flat100 = absorptionProb({
    startCents: 500,
    targetCents: 10000,
    stakeCents: 100,
    winCents: 85,
    pWin: 0.58,
  });
  lines.push("");
  lines.push("README claim: start $5, 58% wins, 85% payout, ladder up to $100, about 51% success. That simulation is not in the repo.");
  lines.push("Under one reading of the ladder ($1 below $20, $2 from $20, $3 from $30, …, $9 from $90), 50,000 paths:");
  lines.push(`  P(reach $100 before being unable to bet) ≈ ${fmtP(ladder.hit)} (paths still open at 200,000 bets: ${fmtP(ladder.censored)}).`);
  lines.push(`  Same edge with a flat $1 stake, exact: P(reach $100) = ${fmtP(flat100.prob)}.`);
  return lines.join("\n");
}

function illusionReport() {
  const ill = selectionIllusion(mulberry32(FROZEN.seed + 7));
  const lines = [];
  lines.push("If every tested rule is a 50/50 coin, the best one still looks good:");
  lines.push(
    `  Best of 64 configs, 200 trades each: average best win rate ${fmtPct(ill.bestOf64_n200.mean)}, 95th percentile ${fmtPct(ill.bestOf64_n200.p95)}.`
  );
  lines.push(
    `  Best of 256 configs, 200 trades each: average best win rate ${fmtPct(ill.bestOf256_n200.mean)}, 95th percentile ${fmtPct(ill.bestOf256_n200.p95)}.`
  );
  lines.push(
    `  Average of the best 4 of 13 pairs, 80 trades each: ${fmtPct(ill.top4of13_n80.mean)} (95th percentile ${fmtPct(ill.top4of13_n80.p95)}).`
  );
  lines.push(
    `  Average of the best 4 of 13 pairs, 150 trades each: ${fmtPct(ill.top4of13_n150.mean)} (95th percentile ${fmtPct(ill.top4of13_n150.p95)}).`
  );
  return lines.join("\n");
}

// ── download ────────────────────────────────────────────────────────────────

function fetchBuf(url, redirects = 4) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { "User-Agent": "quotex-audit-research/1.0" },
        timeout: 30000,
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          resolve(fetchBuf(new URL(res.headers.location, url).href, redirects - 1));
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
  });
}

function decodeDay(buf, pair, dayStart) {
  const py = spawnSync("python3", ["-c", PY_DECODE, String(POINT(pair)), String(dayStart)], {
    input: buf,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (py.status !== 0) {
    throw new Error((py.stderr || Buffer.from("lzma failed")).toString().slice(0, 300));
  }
  return JSON.parse(py.stdout.toString("utf8") || "[]");
}

function eachWeekday(start, end) {
  const days = [];
  for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    days.push(d);
  }
  return days;
}

function defaultRange() {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 364);
  return { start, end };
}

function neededPairs() {
  return [...new Set([...FROZEN.fade.pairs, ...FROZEN.tri.pairs, ...Object.values(LEGS).map((x) => x[0])])];
}

async function downloadAll() {
  const { start, end } = defaultRange();
  const pairs = neededPairs();
  const days = eachWeekday(start, end);
  fs.mkdirSync(DAY_DIR, { recursive: true });
  const jobs = [];
  for (const pair of pairs) {
    for (const day of days) {
      const stamp = day.toISOString().slice(0, 10);
      const file = path.join(DAY_DIR, pair, `${stamp}.json`);
      if (fs.existsSync(file)) continue;
      jobs.push({ pair, day, stamp, file });
    }
  }
  console.error(
    `Download ${pairs.length} pairs, ${days.length} weekdays (${start.toISOString().slice(0, 10)} → ${end.toISOString().slice(0, 10)}), ${jobs.length} files missing`
  );
  let done = 0;
  let fails = 0;
  async function one(job) {
    const y = job.day.getUTCFullYear();
    const m = String(job.day.getUTCMonth()).padStart(2, "0");
    const d = String(job.day.getUTCDate()).padStart(2, "0");
    const url = `https://datafeed.dukascopy.com/datafeed/${job.pair}/${y}/${m}/${d}/BID_candles_min_1.bi5`;
    const dayStart = Date.UTC(y, job.day.getUTCMonth(), job.day.getUTCDate()) / 1000;
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetchBuf(url);
        if (res.status === 404 || res.status === 204) {
          fs.mkdirSync(path.dirname(job.file), { recursive: true });
          fs.writeFileSync(job.file, "[]");
          return;
        }
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error("HTTP " + res.status);
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1) * (attempt + 1)));
          continue;
        }
        if (res.status !== 200 || res.body.length < 8) {
          lastErr = new Error("HTTP " + res.status + " bytes " + res.body.length);
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        const rows = decodeDay(res.body, job.pair, dayStart);
        fs.mkdirSync(path.dirname(job.file), { recursive: true });
        fs.writeFileSync(job.file, JSON.stringify(rows));
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    fails++;
    console.error(`FAIL ${job.pair} ${job.stamp}: ${lastErr && lastErr.message}`);
  }
  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      await one(job);
      done++;
      if (done % 100 === 0 || done === jobs.length) console.error(`  ${done}/${jobs.length} (${fails} failed)`);
    }
  }
  await Promise.all(Array.from({ length: 6 }, () => worker()));
  if (fails) console.error(`Finished with ${fails} failed days; re-run --download to retry those (they were not cached).`);
  mergePairs(pairs);
}

function mergePairs(pairs) {
  fs.mkdirSync(MERGED, { recursive: true });
  for (const pair of pairs) {
    const dir = path.join(DAY_DIR, pair);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const rows = [];
    for (const f of files) {
      const part = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      for (const row of part) rows.push(row);
    }
    rows.sort((a, b) => a[0] - b[0]);
    const dedup = [];
    for (const row of rows) {
      if (dedup.length && dedup[dedup.length - 1][0] === row[0]) dedup[dedup.length - 1] = row;
      else dedup.push(row);
    }
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(dedup)));
    fs.writeFileSync(path.join(MERGED, `${pair}.json.gz`), gz);
    const mid = dedup.length ? dedup[Math.floor(dedup.length / 2)][4] : null;
    console.error(`Merged ${pair}: ${dedup.length} bars, median close ${mid}`);
    const band = SANITY[pair];
    if (band && mid !== null && (mid < band[0] || mid > band[1])) {
      throw new Error(`${pair} median close ${mid} is outside ${band[0]}–${band[1]}. Point value is probably wrong; refusing to evaluate.`);
    }
  }
}

function loadMerged() {
  const data = {};
  for (const pair of neededPairs()) {
    const file = path.join(MERGED, `${pair}.json.gz`);
    if (!fs.existsSync(file)) return null;
    const rows = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
    data[pair] = rows.map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4] }));
  }
  return data;
}

function coverageReport(data) {
  const lines = [];
  let t0 = -Infinity;
  let t1 = Infinity;
  for (const pair of neededPairs()) {
    const bars = data[pair];
    const first = bars[0];
    const last = bars[bars.length - 1];
    t0 = Math.max(t0, first.t);
    t1 = Math.min(t1, last.t);
    lines.push(
      `  ${pair}: ${bars.length} bars, ${dayKey(first.t)} → ${dayKey(last.t)}, median close ${bars[Math.floor(bars.length / 2)].c}`
    );
  }
  lines.push(`Common overlap (intersection of first/last bars): ${dayKey(t0)} → ${dayKey(t1)}`);
  return { text: lines.join("\n"), t0, t1 };
}

function passesPrimary(block) {
  if (!block.ci || !block.boot || block.stats.decided < 1) return false;
  const be = block.be;
  return block.ci[0] > be && block.boot.lo > be && block.pGreater < 0.05;
}

function evaluate(data) {
  const cov = coverageReport(data);
  const t0 = cov.t0;
  const t1 = cov.t1;
  const span = t1 - t0;
  const tTrainEnd = t0 + FROZEN.trainFrac * span;
  const tValEnd = t0 + FROZEN.validationFrac * span;
  const lines = [];
  lines.push("Price source: Dukascopy BID 1-minute candles. Not Quotex. Weekend bars are not downloaded.");
  lines.push("Zero-volume minutes are dropped (Dukascopy fills empty minutes with a flat candle).");
  lines.push("Entry is the next available open after the signal candle closes. A tie (exit = entry) is a refund: win rate ignores it, P&L counts it as 0.");
  lines.push("Payout is not in this feed. Every pair is charged the same assumed payout. Primary hurdle is 80% (break-even 55.56%).");
  lines.push(cov.text);
  lines.push(
    `Split by entry time: train → ${new Date(tTrainEnd * 1000).toISOString()}, validation → ${new Date(tValEnd * 1000).toISOString()}, test → ${new Date(t1 * 1000).toISOString()}.`
  );
  lines.push("");

  // Primary fade, both expiries. Decision uses 1-minute test at 80% only.
  for (const expiry of [FROZEN.fade.expiryMin, FROZEN.fade.secondaryExpiryMin]) {
    const all = [];
    for (const pair of FROZEN.fade.pairs) all.push(...fadeTrades(data[pair], pair, expiry));
    all.sort((a, b) => a.t - b.t);
    const role = expiry === FROZEN.fade.expiryMin ? "PRIMARY" : "SECONDARY (does not replace the primary)";
    lines.push(`=== Fade |z|>=${FROZEN.fade.z}, window ${FROZEN.fade.window}, expiry ${expiry} min [${role}] ===`);
    lines.push("Rule was locked before this download. No threshold was changed after seeing these numbers.");
    for (const payout of FROZEN.payouts) {
      lines.push(`-- assumed payout ${fmtPct(payout, 0)}, break-even ${fmtPct(breakEven(payout), 2)} --`);
      const blocks = {
        train: summarizeBlock(sliceByTime(all, t0, tTrainEnd), payout, FROZEN.seed + expiry),
        validation: summarizeBlock(sliceByTime(all, tTrainEnd, tValEnd), payout, FROZEN.seed + 100 + expiry),
        test: summarizeBlock(sliceByTime(all, tValEnd, t1 + 1), payout, FROZEN.seed + 200 + expiry),
      };
      lines.push(formatBlock("Train", blocks.train));
      lines.push(formatBlock("Validation", blocks.validation));
      lines.push(formatBlock("TEST", blocks.test));
      if (expiry === FROZEN.fade.expiryMin && payout === FROZEN.primaryPayout) {
        const ok = passesPrimary(blocks.test);
        lines.push(
          ok
            ? "PRIMARY DECISION: PASS. Holdout Wilson CI and day-block CI are both entirely above the 80% break-even, and the binomial p-value is below 5%."
            : "PRIMARY DECISION: FAIL. The holdout does not clear the 80% break-even under the locked rule (Wilson CI above the hurdle, day-block CI above the hurdle, and binomial p < 0.05 are all required)."
        );
        lines.push(
          formatBlock(
            "All three blocks combined (descriptive only; the pass/fail decision uses TEST)",
            summarizeBlock(sliceByTime(all, t0, t1 + 1), payout, FROZEN.seed + 250)
          )
        );
        lines.push("TEST by pair (descriptive only; pairs were not dropped or kept based on this table):");
        const testTrades = sliceByTime(all, tValEnd, t1 + 1);
        for (const [pair, list] of byPair(testTrades)) {
          const st = tally(list);
          lines.push(`  ${pair}: n=${st.decided} win rate ${fmtPct(st.winRate)} Wilson ${st.decided ? fmtPct(wilson(st.W, st.decided)[0]) + "–" + fmtPct(wilson(st.W, st.decided)[1]) : "n/a"}`);
        }
      }
    }
    lines.push("");
  }

  // Session rule. Test trades are built only after the validation gate.
  lines.push("=== Session drift, 5-minute expiry, one cell chosen on TRAIN ===");
  const cands = [];
  for (const pair of FROZEN.session.pairs) cands.push(...sessionCandidates(data[pair], pair));
  const pick = selectSession(cands, t0, tTrainEnd);
  if (!pick) {
    lines.push("No train cell had enough trades. Test set was not read.");
  } else {
    lines.push(
      `Train pick: ${pick.pair} hour ${String(pick.hour).padStart(2, "0")} UTC, direction ${pick.dir === 1 ? "CALL" : "PUT"}, ` +
        `train win rate ${fmtPct(pick.wr)} on ${pick.n} decided trades (|edge| ${fmtPct(pick.edge)}).`
    );
    const valTrades = sessionTrades(cands, pick, tTrainEnd, tValEnd);
    const valStats = tally(valTrades);
    const valP = valStats.decided ? binomTail(valStats.W, valStats.decided, 0.5, "greater") : 1;
    lines.push(
      `Validation: n=${valStats.decided} win rate ${fmtPct(valStats.winRate)} one-sided p vs 50% = ${fmtNum(valP, 4)}.`
    );
    const gate =
      valStats.decided >= FROZEN.session.minValidation &&
      valStats.winRate > 0.5 &&
      valP < FROZEN.session.validationP;
    if (!gate) {
      lines.push("Validation gate failed (need n>=50, win rate > 50%, and p vs 50% < 0.05). TEST SET NOT READ for this rule.");
    } else {
      lines.push("Validation gate passed. Reading the test set once.");
      const testTrades = sessionTrades(cands, pick, tValEnd, t1 + 1);
      for (const payout of FROZEN.payouts) {
        const block = summarizeBlock(testTrades, payout, FROZEN.seed + 300);
        lines.push(formatBlock(`TEST payout ${fmtPct(payout, 0)}`, block));
      }
      const primary = summarizeBlock(testTrades, FROZEN.primaryPayout, FROZEN.seed + 300);
      lines.push(
        passesPrimary(primary)
          ? "SESSION DECISION: the holdout clears the same 80% bar as the primary. It is a second look at the same test window, so it is not independent of the fade test."
          : "SESSION DECISION: FAIL against the 80% break-even on the holdout."
      );
    }
  }
  lines.push("");

  // Triangular replication. Params and pairs are the engine's, not re-chosen.
  lines.push("=== Triangular fade replication (diagnostic, not a proposed strategy) ===");
  lines.push(`Frozen copy of the engine: K=${FROZEN.tri.k}, W=${FROZEN.tri.w}, expiry ${FROZEN.tri.expiryMin} min, pairs ${FROZEN.tri.pairs.join(", ")}.`);
  lines.push("Same entry as src/quotex-research2.js: open of the next minute, exit at the close expiryMin minutes later, one open trade per pair.");
  const tri = triTrades(data);
  for (const payout of FROZEN.payouts) {
    lines.push(`-- assumed payout ${fmtPct(payout, 0)}, break-even ${fmtPct(breakEven(payout), 2)} --`);
    lines.push(formatBlock("Train", summarizeBlock(sliceByTime(tri, t0, tTrainEnd), payout, FROZEN.seed + 400)));
    lines.push(formatBlock("Validation", summarizeBlock(sliceByTime(tri, tTrainEnd, tValEnd), payout, FROZEN.seed + 401)));
    lines.push(formatBlock("TEST", summarizeBlock(sliceByTime(tri, tValEnd, t1 + 1), payout, FROZEN.seed + 402)));
    lines.push(formatBlock("Full overlap (not a holdout)", summarizeBlock(sliceByTime(tri, t0, t1 + 1), payout, FROZEN.seed + 403)));
  }
  lines.push("TEST by pair (not used to drop pairs):");
  for (const [pair, list] of byPair(sliceByTime(tri, tValEnd, t1 + 1))) {
    const st = tally(list);
    const ci = st.decided ? wilson(st.W, st.decided) : null;
    lines.push(`  ${pair}: n=${st.decided} win rate ${fmtPct(st.winRate)}${ci ? ` Wilson ${fmtPct(ci[0])}–${fmtPct(ci[1])}` : ""}`);
  }
  lines.push("Full overlap by pair (descriptive; do not keep only the best pair):");
  for (const [pair, list] of byPair(sliceByTime(tri, t0, t1 + 1))) {
    const st = tally(list);
    const ci = st.decided ? wilson(st.W, st.decided) : null;
    lines.push(`  ${pair}: n=${st.decided} win rate ${fmtPct(st.winRate)}${ci ? ` Wilson ${fmtPct(ci[0])}–${fmtPct(ci[1])}` : ""}`);
  }
  return lines.join("\n");
}

// ── self-test ───────────────────────────────────────────────────────────────

function assert(cond, msg) {
  if (!cond) throw new Error("selftest failed: " + msg);
}

function makeWalk(n, seed) {
  const rng = mulberry32(seed);
  let px = 1.1;
  let t = Date.UTC(2024, 0, 2, 0, 0, 0) / 1000;
  const bars = [];
  for (let i = 0; i < n; i++) {
    const o = px;
    const c = o * Math.exp((rng() - 0.5) * 0.0004);
    bars.push({ t, o, h: Math.max(o, c), l: Math.min(o, c), c });
    px = c;
    t += 60;
  }
  return bars;
}

function selftest() {
  const be80 = breakEven(0.8);
  assert(Math.abs(be80 - 1 / 1.8) < 1e-12, "break-even 80%");
  assert(Math.abs(breakEven(0.88) - 1 / 1.88) < 1e-12, "break-even 88%");

  // Even-money ruin: P(hit 20 before 0 from 5) at p=0.5 is 5/20.
  const even = absorptionProb({ startCents: 500, targetCents: 2000, stakeCents: 100, winCents: 100, pWin: 0.5 });
  assert(Math.abs(even.prob - 0.25) < 0.002, "even-money ruin " + even.prob);

  const r = 0.4 / 0.6;
  const analytic = (1 - r ** 5) / (1 - r ** 20);
  const skewed = absorptionProb({ startCents: 500, targetCents: 2000, stakeCents: 100, winCents: 100, pWin: 0.6 });
  assert(Math.abs(skewed.prob - analytic) < 0.002, "formula ruin " + skewed.prob + " vs " + analytic);

  const mc = mcFlat(0.5, 1, 20, 40000, 11);
  assert(Math.abs(mc.hit - 0.25) < 0.01, "mc even money " + mc.hit);

  // Binomial: direct sum for a small n.
  function directLess(wins, n, p) {
    let term = (1 - p) ** n;
    let s = wins >= 0 ? term : 0;
    for (let k = 1; k <= wins; k++) {
      term *= ((n - k + 1) / k) * (p / (1 - p));
      s += term;
    }
    return s;
  }
  const d4 = directLess(4, 14, 0.58);
  const f4 = binomTail(4, 14, 0.58, "less");
  assert(Math.abs(d4 - f4) < 1e-9, "binomial 4/14 " + d4 + " vs " + f4);

  // Positive control: the next bar reverts, so a causal fade wins.
  const good = makeWalk(6000, 3);
  let injected = 0;
  let caught = 0;
  for (let i = 300; i < 5600; i += 80) {
    good[i].c = good[i].o * Math.exp(0.004);
    good[i].h = Math.max(good[i].o, good[i].c);
    good[i].l = Math.min(good[i].o, good[i].c);
    good[i + 1].o = good[i].c;
    good[i + 1].c = good[i + 1].o * Math.exp(-0.003);
    good[i + 1].h = Math.max(good[i + 1].o, good[i + 1].c);
    good[i + 1].l = Math.min(good[i + 1].o, good[i + 1].c);
    injected++;
  }
  const goodTrades = fadeTrades(good, "EURUSD", 1, true);
  const goodByT = new Map(goodTrades.map((tr) => [tr.t, tr]));
  for (let i = 300; i < 5600; i += 80) {
    const tr = goodByT.get(good[i + 1].t);
    if (!tr) continue;
    caught++;
    assert(tr.entry === good[i + 1].o, "entry is the next open");
    assert(tr.win === 1, "causal fade should win the injected reversion");
  }
  assert(caught > injected * 0.9, "most injections produced a trade, caught " + caught);

  // Lookahead trap: bar i+1 is a coin-flip around the new level, bar i+2 is a
  // crash. A 1-minute fade must settle on bar i+1 and win about half the time.
  // Settling on bar i+2 would win every PUT.
  const trap = makeWalk(6000, 9);
  const trapIdx = [];
  let flip = 0;
  for (let i = 300; i < 5400; i += 90) {
    trap[i].c = trap[i].o * Math.exp(0.004);
    trap[i].h = Math.max(trap[i].o, trap[i].c);
    trap[i].l = Math.min(trap[i].o, trap[i].c);
    const sign = flip++ % 2 === 0 ? 1 : -1;
    trap[i + 1].o = trap[i].c;
    trap[i + 1].c = trap[i + 1].o * Math.exp(sign * 0.0002);
    trap[i + 1].h = Math.max(trap[i + 1].o, trap[i + 1].c);
    trap[i + 1].l = Math.min(trap[i + 1].o, trap[i + 1].c);
    trap[i + 2].o = trap[i + 1].c;
    trap[i + 2].c = trap[i + 1].c * 0.5;
    trap[i + 2].l = Math.min(trap[i + 2].o, trap[i + 2].c);
    trap[i + 2].h = Math.max(trap[i + 2].o, trap[i + 2].c);
    trapIdx.push(i);
  }
  const trapTrades = fadeTrades(trap, "EURUSD", 1, true);
  const trapByT = new Map(trapTrades.map((tr) => [tr.t, tr]));
  let tw = 0;
  let tn = 0;
  for (const i of trapIdx) {
    const tr = trapByT.get(trap[i + 1].t);
    if (!tr || tr.win === null) continue;
    assert(tr.exit === trap[i + 1].c, "1-minute exit must be the next candle close");
    tn++;
    tw += tr.win;
  }
  assert(tn > 30, "trap sample " + tn);
  assert(tw / tn > 0.3 && tw / tn < 0.7, "lookahead trap win rate " + tw / tn);

  const walk = makeWalk(20000, 21);
  // Uniform increments never reach |z|=2.5. Replace them with Gaussian returns
  // so the null (no edge) is actually sampled.
  {
    const rng = mulberry32(99);
    let px = walk[0].o;
    for (const bar of walk) {
      const u = Math.max(rng(), 1e-12);
      const v = rng();
      const g = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
      bar.o = px;
      bar.c = px * Math.exp(g * 0.00015);
      bar.h = Math.max(bar.o, bar.c);
      bar.l = Math.min(bar.o, bar.c);
      px = bar.c;
    }
  }
  const walkTrades = fadeTrades(walk, "EURUSD", 1, true);
  const walkStats = tally(walkTrades);
  if (walkStats.decided >= 40) {
    assert(walkStats.winRate > 0.32 && walkStats.winRate < 0.68, "random-walk win rate " + walkStats.winRate + " n=" + walkStats.decided);
  }

  // Triangular identity: AUDCAD = AUDUSD * USDCAD, so d is 0 when the cross matches.
  const t0 = Date.UTC(2024, 0, 2, 10, 0, 0) / 1000;
  function flat(pair, price) {
    const bars = [];
    for (let i = 0; i < 80; i++) bars.push({ t: t0 + i * 60, o: price, h: price, l: price, c: price });
    return bars;
  }
  const syn = {
    AUDUSD: flat("AUDUSD", 0.65),
    USDCAD: flat("USDCAD", 1.36),
    USDCHF: flat("USDCHF", 0.9),
    USDJPY: flat("USDJPY", 150),
    AUDCAD: flat("AUDCAD", 0.65 * 1.36),
    AUDCHF: flat("AUDCHF", 0.65 / 0.9),
    AUDJPY: flat("AUDJPY", 0.65 * 150),
    CADJPY: flat("CADJPY", 150 / 1.36),
  };
  // Shift only the last cross close so |z| is large, and make the following bar revert.
  const last = 70;
  syn.AUDCAD[last].c = syn.AUDCAD[last].o * 1.01;
  syn.AUDCAD[last + 1].o = syn.AUDCAD[last].c;
  syn.AUDCAD[last + 1].c = syn.AUDCAD[last].o;
  syn.AUDCAD[last + 2].o = syn.AUDCAD[last].o;
  syn.AUDCAD[last + 2].c = syn.AUDCAD[last].o;
  // inSession: Jan 2 2024 was a Tuesday. t0 is 10:00 UTC, so hour filter passes.
  // But triTrades uses FROZEN pairs and needs all legs present with varying d.
  // A perfectly flat basis has sd ~ 0 and the 1e-18 floor, so the last bar's z is enormous.
  // We only check the formula indirectly: run and require the trade direction to be PUT
  // (cross rich) and the revert to win. Other pairs stay flat so they may also fire.
  const tri = triTrades(syn).filter((tr) => tr.pair === "AUDCAD");
  assert(tri.length >= 1, "triangular synthetic produced no AUDCAD trade");
  assert(tri[0].win === 1, "triangular fade should win when the cross snaps back");

  console.log("selftest ok");
  console.log("binomial P(X<=4 | 14, 0.58) = " + f4.toFixed(6));
  console.log("even-money P(5→20) = " + even.prob.toFixed(4) + " in " + even.iter + " iterations");
  console.log("random-walk fade n=" + walkStats.decided + " win rate " + (walkStats.winRate === null ? "n/a" : walkStats.winRate.toFixed(3)));
}

// ── main ────────────────────────────────────────────────────────────────────

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--selftest")) {
    selftest();
    return;
  }
  if (args.has("--download") || args.has("--download-only")) {
    await downloadAll();
    if (args.has("--download-only")) return;
  }

  const parts = [];
  parts.push("Quotex research evaluation");
  parts.push("Generated by src/evaluate.js. No orders are sent.");
  parts.push("");
  parts.push(publishedReport());
  parts.push("");
  parts.push(illusionReport());
  parts.push("");
  parts.push(riskReport());
  parts.push("");

  const data = loadMerged();
  if (!data) {
    parts.push("No merged Dukascopy cache in data/m1/. Run: node src/evaluate.js --download");
    parts.push("The price-strategy section was not run. The risk table and the arithmetic on the published counts do not need that cache.");
  } else {
    parts.push(evaluate(data));
  }

  const text = parts.join("\n");
  console.log(text);
  if (args.has("--write")) {
    const out = path.join(ROOT, "docs", "eval-results.txt");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, text + "\n");
    console.error("Wrote " + out);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
