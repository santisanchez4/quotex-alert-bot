require("dotenv").config();

const { fetchCandles } = require("./data");
const { analyze, getTrend, isSignalTradable, getAssetType } = require("./strategy");
const { sendAlert } = require("./telegram");

const symbols = ["EUR/USD", "GBP/USD"];

const lastSignalDirection = new Map();  // symbol → "CALL" | "PUT"
const lastSignalTime      = new Map();  // symbol → timestamp ms
const SIGNAL_COOLDOWN_MS  = 5 * 60 * 1000;  // 5 minutes between signals per symbol

// ── Market hours guard ────────────────────────────────────────────────────────
// EUR/USD and GBP/USD are standard forex instruments — NOT OTC.
// Quotex only routes these to its OTC feed when the real market is closed
// (nights, weekends). Blocking outside active hours keeps us on the real
// instrument and avoids the manipulated OTC price feed entirely.
//
// Active window: London open (07:00 UTC) through NY close (21:00 UTC).
function isForexMarketOpen() {
  const now  = new Date();
  const day  = now.getUTCDay();
  const hour = now.getUTCHours();

  if (day === 6) return false;                   // Saturday: closed all day
  if (day === 0 && hour < 22) return false;      // Sunday: closed before Sydney open
  if (day === 5 && hour >= 22) return false;     // Friday: closed after NY close

  if (hour < 7 || hour >= 21) {
    console.log(`[Market] Outside active hours (${hour}:xx UTC) — skipping cycle`);
    return false;
  }

  return true;
}

// ── Message helpers ───────────────────────────────────────────────────────────

// Forex: 5 decimal places. Crypto: 2 decimal places.
function fmtPrice(value, symbol) {
  return getAssetType(symbol) === "forex"
    ? value.toFixed(5)
    : value.toFixed(2);
}

// Age status label shown on the ⏱ Age line.
//   0–30s  → 🟢 OK
//   31–60s → 🟡 CUIDADO
//   61–90s → 🔴 TARDE  (signal passes isSignalTradable but is near its limit)
function buildAgeLabel(ageSeconds) {
  if (ageSeconds <= 30) return `${ageSeconds}s 🟢 OK`;
  if (ageSeconds <= 60) return `${ageSeconds}s 🟡 CUIDADO`;
  return `${ageSeconds}s 🔴 TARDE`;
}

// Optional extra line appended after the entry instruction.
// Empty string for fresh signals so no clutter on the most common case.
function buildAgeWarning(ageSeconds) {
  if (ageSeconds > 60) return "\n❌ Skip this trade — signal is stale";
  if (ageSeconds > 30) return "\n⚠️ Price may have moved — validate before entering";
  return "";
}

// ── Main loop ─────────────────────────────────────────────────────────────────
async function run() {
  if (!isForexMarketOpen()) return;

  for (const symbol of symbols) {
    try {
      // 5m trend: 500 bars × 5m ≈ 41h — enough for EMA200
      const candles5m = await fetchCandles(symbol, "5min", 500);
      const trend = getTrend(candles5m);

      if (!trend) {
        console.log(`[${symbol}] No clear trend on 5m`);
        continue;
      }

      // 1m entry: 500 bars — enough for all indicators + 6-candle lookback
      const candles1m = await fetchCandles(symbol, "1min", 500);
      const signal    = analyze(candles1m, trend, symbol);

      if (!signal) {
        console.log(`[${symbol}] No signal`);
        continue;
      }

      // Validate age and price drift.
      // currentPrice = forming candle's close — live price with no extra API call.
      const currentPrice = Number(candles1m[candles1m.length - 1].close);
      const validation   = isSignalTradable(signal, currentPrice, symbol);

      if (!validation.tradable) {
        console.log(`[${symbol}] Signal rejected: ${validation.reason}`);
        continue;
      }

      // 5-minute cooldown per symbol (direction-independent)
      const lastTime = lastSignalTime.get(symbol) || 0;
      if (Date.now() - lastTime < SIGNAL_COOLDOWN_MS) {
        console.log(`[${symbol}] Cooldown active — skipping`);
        continue;
      }

      // Dedup: skip if same direction as the last sent signal
      if (lastSignalDirection.get(symbol) === signal.type) continue;

      // Register before sending — prevents double-fire if sendAlert throws
      lastSignalDirection.set(symbol, signal.type);
      lastSignalTime.set(symbol, Date.now());

      const emoji      = signal.type === "CALL" ? "🟢" : "🔴";
      const ageLabel   = buildAgeLabel(validation.ageSeconds);
      const ageWarning = buildAgeWarning(validation.ageSeconds);

      const msg =
`${emoji} ${signal.type}

📊 Asset: ${symbol}
📈 Trend: ${trend}
📉 RSI: ${signal.rsi.toFixed(2)}
💰 Price: ${fmtPrice(signal.price, symbol)}

🕒 Candle: ${signal.candleTime} UTC
⏱ Age: ${ageLabel}

⚡ Entry: Next 1m candle open${ageWarning}`;

      console.log(msg);
      await sendAlert(msg);

    } catch (e) {
      console.error(`[${symbol}] Error:`, e.message);
    }
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────
console.log("🤖 Quotex signal bot started");
run();
setInterval(run, 90_000);
