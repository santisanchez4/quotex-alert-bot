require("dotenv").config();
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { analyze, getTrend } = require("./strategy");

// Backtest of strategy.js using the exact same analyze()/getTrend() as the live bot.
// Usage: node src/backtest.js [pages1m=3] [payout=0.85]
//
// Entry = open of the candle after the signal candle (best case: instant entry).
// Expiry N min = close of the Nth candle counted from the entry candle.
// Win if price moved in the signal direction; equal = draw (stake returned).

const SYMBOLS = ["EUR/USD", "GBP/USD"];
const PAGES_1M = Number(process.argv[2] || 3);
const PAYOUT = Number(process.argv[3] || 0.85);
const EXPIRIES = [1, 2, 3, 5];
const CACHE_DIR = path.join(__dirname, "..", ".backtest-cache");
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchPage(symbol, interval, endDate) {
  const params = { symbol, interval, outputsize: 5000, order: "ASC", timezone: "UTC", apikey: process.env.TWELVEDATA_API_KEY };
  if (endDate) params.end_date = endDate;
  const { data } = await axios.get("https://api.twelvedata.com/time_series", { params });
  if (data.status === "error" || data.code) throw new Error(`${symbol} ${interval}: ${data.message}`);
  return data.values.map(k => ({ open: +k.open, high: +k.high, low: +k.low, close: +k.close, time: k.datetime }));
}

async function fetchHistory(symbol, interval, pages) {
  const file = path.join(CACHE_DIR, `${symbol.replace("/", "")}_${interval}_${pages}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  let all = [];
  let endDate = null;
  for (let p = 0; p < pages; p++) {
    const page = await fetchPage(symbol, interval, endDate);
    console.log(`  ${symbol} ${interval} page ${p + 1}: ${page.length} candles ${page[0].time} → ${page[page.length - 1].time}`);
    all = page.concat(all.filter(c => c.time > page[page.length - 1].time));
    const first = new Date(page[0].time.replace(" ", "T") + "Z");
    endDate = new Date(first.getTime() - 60_000).toISOString().slice(0, 19).replace("T", " ");
    await sleep(9000); // free tier: 8 requests/min
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(all));
  return all;
}

const toMs = t => new Date(t.replace(" ", "T") + "Z").getTime();

function inActiveHours(ms) {
  const d = new Date(ms);
  const day = d.getUTCDay(), hour = d.getUTCHours();
  if (day === 6) return false;
  if (day === 0 && hour < 22) return false;
  if (day === 5 && hour >= 22) return false;
  return hour >= 7 && hour < 21;
}

function backtestSymbol(symbol, c1, c5) {
  const raw = [];
  const c5CloseMs = c5.map(c => toMs(c.time) + 5 * 60_000);
  let j5 = -1, trend = null;

  for (let i = 500; i < c1.length - 6; i++) {
    const sigMs = toMs(c1[i].time);
    // Need contiguous candles after the signal (skip gaps like weekends)
    if (toMs(c1[i + 5].time) - sigMs !== 5 * 60_000) continue;
    if (!inActiveHours(sigMs + 60_000)) continue;

    // 5m candles fully closed by the time the 1m signal candle closes
    let k = j5;
    while (k + 1 < c5.length && c5CloseMs[k + 1] <= sigMs + 60_000) k++;
    if (k !== j5) { j5 = k; trend = k >= 300 ? getTrend(c5.slice(Math.max(0, k - 499), k + 1)) : null; }
    if (!trend) continue;

    // Window ends with the forming candle (i+1), like the live bot; analyze() uses [len-2] = i
    const window = c1.slice(i - 498, i + 2);
    const origLog = console.log; console.log = () => {};
    const sig = analyze(window, trend, symbol);
    console.log = origLog;
    if (!sig) continue;

    const entry = c1[i + 1].open;
    const res = {};
    for (const n of EXPIRIES) {
      const exit = c1[i + n].close;
      const diff = sig.type === "CALL" ? exit - entry : entry - exit;
      res[n] = diff > 0 ? "W" : diff < 0 ? "L" : "D";
    }
    // Delayed entry: ~1 candle late (bot polls every 90s + time to click)
    const entryLate = c1[i + 1].close;
    const resLate = {};
    for (const n of EXPIRIES) {
      if (i + 1 + n >= c1.length) { resLate[n] = "D"; continue; }
      const exit = c1[i + 1 + n].close;
      const diff = sig.type === "CALL" ? exit - entryLate : entryLate - exit;
      resLate[n] = diff > 0 ? "W" : diff < 0 ? "L" : "D";
    }
    raw.push({ symbol, time: c1[i].time, ms: sigMs, type: sig.type, res, resLate });
  }
  return raw;
}

// Replicates the live bot filters: 5-min cooldown + skip same direction as last sent signal
function applyLiveFilters(signals) {
  const out = [];
  const lastDir = new Map(), lastTime = new Map();
  for (const s of signals) {
    if (s.ms - (lastTime.get(s.symbol) ?? -Infinity) < 5 * 60_000) continue;
    if (lastDir.get(s.symbol) === s.type) continue;
    lastDir.set(s.symbol, s.type); lastTime.set(s.symbol, s.ms);
    out.push(s);
  }
  return out;
}

function stats(signals, n) {
  let w = 0, l = 0, d = 0;
  for (const s of signals) s.res[n] === "W" ? w++ : s.res[n] === "L" ? l++ : d++;
  const decided = w + l;
  const winRate = decided ? w / decided : 0;
  const pnlPerDollar = w * PAYOUT - l; // profit staking $1 per trade
  return { n: signals.length, w, l, d, winRate, pnlPerDollar };
}

function report(title, signals, days) {
  console.log(`\n=== ${title} — ${signals.length} señales (${(signals.length / days).toFixed(1)}/día) ===`);
  console.log("Expiración | Ganadas | Perdidas | Empates | Win rate | P&L con $1/trade");
  for (const n of EXPIRIES) {
    const s = stats(signals, n);
    console.log(`${String(n + " min").padEnd(10)} | ${String(s.w).padEnd(7)} | ${String(s.l).padEnd(8)} | ${String(s.d).padEnd(7)} | ${(s.winRate * 100).toFixed(1).padStart(6)}%  | ${s.pnlPerDollar >= 0 ? "+" : ""}${s.pnlPerDollar.toFixed(2)}`);
  }
}

(async () => {
  console.log(`Backtest — payout ${PAYOUT * 100}%, break-even win rate ${(100 / (1 + PAYOUT)).toFixed(1)}%`);
  let all = [];
  let spanDays = 0;
  for (const symbol of SYMBOLS) {
    const c5 = await fetchHistory(symbol, "5min", 1);
    const c1 = await fetchHistory(symbol, "1min", PAGES_1M);
    const days = (toMs(c1[c1.length - 1].time) - toMs(c1[500].time)) / 86_400_000;
    spanDays = Math.max(spanDays, days);
    console.log(`${symbol}: ${c1.length} velas 1m (${c1[0].time} → ${c1[c1.length - 1].time}), ${c5.length} velas 5m`);
    all = all.concat(backtestSymbol(symbol, c1, c5));
  }
  all.sort((a, b) => a.ms - b.ms);
  const tradingDays = spanDays * 5 / 7;

  report("Todas las señales de la estrategia", all, tradingDays);
  report("ENTRADA TARDÍA (~1 min después) — todas las señales", all.map(x => ({ ...x, res: x.resLate })), tradingDays);
  report("Solo CALL (tendencia alcista)", all.filter(x => x.type === "CALL"), tradingDays);
  report("Solo PUT (tendencia bajista)", all.filter(x => x.type === "PUT"), tradingDays);
  for (const s of SYMBOLS) report(`Solo ${s}`, all.filter(x => x.symbol === s), tradingDays);
  report("Como el bot en vivo (cooldown 5 min + sin repetir dirección)", applyLiveFilters(all), tradingDays);

  console.log("\nÚltimas 15 señales:");
  for (const s of all.slice(-15)) console.log(`  ${s.time} UTC ${s.symbol} ${s.type}  1m:${s.res[1]} 3m:${s.res[3]} 5m:${s.res[5]}`);
})().catch(e => { console.error(e.message); process.exit(1); });
