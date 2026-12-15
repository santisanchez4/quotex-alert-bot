require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const { fetchCandles } = require("./data");
const { analyze, getTrend } = require("./strategy");

// Live signal watcher for demo testing.
// Polls right after each 1m candle closes (no 90s lag), prints one line per event.
// Uses the same analyze()/getTrend() as the bot, without the "same direction" dedup.

const SYMBOLS = (process.env.WATCH_SYMBOLS || "EUR/USD,GBP/USD").split(",");
const POLL_OFFSET_MS = 3000; // seconds after candle close to poll
const LOG = path.join(__dirname, "..", "live-signals.log");
const trends = new Map();
const out = line => { console.log(line); fs.appendFileSync(LOG, line + "\n"); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hhmmss = d => d.toISOString().slice(11, 19);

// Free tier = 8 requests/min: refresh one symbol's 5m trend per minute (round robin)
async function refreshTrend(s) {
  const prev = trends.get(s) || null;
  try { trends.set(s, getTrend(await fetchCandles(s, "5min", 500))); }
  catch (e) { out(`ERROR ${s} 5m: ${e.message}`); return; }
  if (trends.get(s) !== prev && (prev || trends.get(s))) out(`TREND ${hhmmss(new Date())} UTC ${s}: ${prev || "none"} -> ${trends.get(s) || "none"}`);
}

async function checkMinute() {
  const now = new Date();
  const curMin = now.toISOString().slice(0, 16).replace("T", " ") + ":00";
  let budget = 7; // leave 1 request/min for the trend refresh
  for (const s of SYMBOLS) {
    const trend = trends.get(s);
    if (!trend) continue;
    if (budget-- <= 0) { out(`SKIP ${s} (rate limit)`); continue; }
    try {
      const c = await fetchCandles(s, "1min", 500);
      // Ensure the last element is the forming candle so analyze() reads the just-closed one at [len-2]
      if (c[c.length - 1].time < curMin) c.push({ ...c[c.length - 1], open: c[c.length - 1].close, time: curMin });
      const log = console.log; console.log = () => {};
      const sig = analyze(c, trend, s);
      console.log = log;
      const prevMin = new Date(new Date(curMin.replace(" ", "T") + "Z").getTime() - 60_000).toISOString().slice(0, 16).replace("T", " ") + ":00";
      if (sig && sig.candleTime !== prevMin) {
        out(`STALE ${s} ${sig.type} candle=${sig.candleTime} (expected ${prevMin}) — not traded`);
      } else if (sig) {
        const lag = ((Date.now() - new Date(curMin.replace(" ", "T") + "Z").getTime()) / 1000).toFixed(1);
        out(`SIGNAL ${s} ${sig.type} candle=${sig.candleTime} price=${sig.price} rsi=${sig.rsi.toFixed(1)} adx=${sig.adx.toFixed(1)} detected=${hhmmss(new Date())} lag=${lag}s`);
      }
    } catch (e) { out(`ERROR ${s} 1m: ${e.message}`); }
  }
}

(async () => {
  out(`START ${new Date().toISOString()} symbols=${SYMBOLS.join(",")}`);
  // Initial trend load, spread to respect the rate limit
  for (let i = 0; i < SYMBOLS.length; i++) { await refreshTrend(SYMBOLS[i]); if (i % 7 === 6) await sleep(61_000); }
  out(`TRENDS ` + SYMBOLS.map(s => `${s}=${trends.get(s) || "none"}`).join(" "));
  let rr = 0;
  while (true) {
    const now = Date.now();
    await sleep(60_000 - (now % 60_000) + POLL_OFFSET_MS);
    await checkMinute();
    await refreshTrend(SYMBOLS[rr++ % SYMBOLS.length]);
  }
})();
