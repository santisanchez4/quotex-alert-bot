const { RSI, EMA, ADX, ATR, SMA } = require("technicalindicators");

// ── Asset helpers ─────────────────────────────────────────────────────────────

const FOREX_PAIRS = new Set(["EUR/USD", "GBP/USD"]);

/**
 * Returns "forex" or "crypto" based on the base currency of the symbol.
 * Extend CRYPTO_BASES if you add crypto pairs.
 * @param {string} symbol - e.g. "EUR/USD", "BTC/USD"
 * @returns {"forex"|"crypto"}
 */
function getAssetType(symbol) {
  return FOREX_PAIRS.has(symbol) ? "forex" : "crypto";
}

/**
 * Returns the pip size for a forex pair.
 *   JPY-quoted pairs (e.g. USD/JPY, EUR/JPY): 1 pip = 0.01
 *   All other forex pairs:                    1 pip = 0.0001
 * @param {string} symbol - e.g. "EUR/USD", "USD/JPY"
 * @returns {number}
 */
function getPipSize(symbol) {
  const quote = (symbol.split("/")[1] || "").toUpperCase();
  return quote === "JPY" ? 0.01 : 0.0001;
}

// ── Signal tradability check ──────────────────────────────────────────────────

/**
 * Validates whether a signal is still worth trading.
 * Called after analyze() returns a signal, before sending the Telegram alert.
 *
 * Two checks:
 *   1. Age: the closed candle must be <= 90 seconds old. Beyond that, the
 *      entry window on a 1m chart has narrowed too much for a 3–5 min binary.
 *
 *   2. Price drift: if price has already run far from the signal price,
 *      entering now captures less of the expected move.
 *      - Forex:  tolerance = 5 pips (adjusted per pip size — handles JPY pairs)
 *      - Crypto: tolerance = 0.5× ATR (relative to local volatility)
 *
 * currentPrice should be the forming candle's close — no extra API call needed.
 *
 * @param {Object} signal       - from analyze(); price and atr must be raw numbers
 * @param {number} currentPrice - close of candles1m[len-1] at time of check
 * @param {string} symbol       - e.g. "EUR/USD", "BTC/USD"
 * @returns {{ tradable: boolean, ageSeconds: number, reason: string }}
 */
function isSignalTradable(signal, currentPrice, symbol) {
  // 1. Age check
  const candleDt   = new Date(signal.candleTime.replace(" ", "T") + "Z");
  const ageSeconds = Math.round((Date.now() - candleDt.getTime()) / 1000);

  if (ageSeconds > 90) {
    return { tradable: false, ageSeconds, reason: `stale — ${ageSeconds}s since candle close` };
  }

  // 2. Price drift check
  const drift     = Math.abs(currentPrice - signal.price);
  const assetType = getAssetType(symbol);

  if (assetType === "forex") {
    const driftPips = drift / getPipSize(symbol);
    if (driftPips > 5) {
      return { tradable: false, ageSeconds, reason: `price moved ${driftPips.toFixed(1)} pips (max 5)` };
    }
  } else {
    // crypto: tolerance relative to ATR, not a fixed pip count
    const driftAtr = drift / signal.atr;
    if (driftAtr > 0.5) {
      return { tradable: false, ageSeconds, reason: `price moved ${driftAtr.toFixed(2)}× ATR (max 0.5)` };
    }
  }

  return { tradable: true, ageSeconds, reason: "ok" };
}

// ── Trend filter (5m) ─────────────────────────────────────────────────────────

/**
 * Trend filter on 5m candles.
 *
 * Requires EMA50 > EMA200 with minimum separation AND ADX >= 20.
 * The separation guard prevents false trend labels when EMA50 and EMA200
 * are nearly flat and crossing each other repeatedly in a range.
 *
 * @param {Array} candles - 5m OHLC candles, oldest first
 * @returns {"bullish"|"bearish"|null}
 */
function getTrend(candles) {
  const closes = candles.map(c => Number(c.close));
  const highs  = candles.map(c => Number(c.high));
  const lows   = candles.map(c => Number(c.low));

  const ema50   = EMA.calculate({ values: closes, period: 50 });
  const ema200  = EMA.calculate({ values: closes, period: 200 });
  const adxVals = ADX.calculate({ high: highs, low: lows, close: closes, period: 14 });

  const lastEma50  = ema50[ema50.length - 1];
  const lastEma200 = ema200[ema200.length - 1];
  const lastAdx    = adxVals[adxVals.length - 1];

  if (!lastEma50 || !lastEma200 || !lastAdx) return null;

  // Require >= 0.05% separation (~5 pips on EUR/USD) to confirm a real trend
  const separation = Math.abs(lastEma50 - lastEma200) / lastEma200;
  if (separation < 0.0005) return null;

  if (lastAdx.adx < 20) return null;

  if (lastEma50 > lastEma200) return "bullish";
  if (lastEma50 < lastEma200) return "bearish";

  return null;
}

// ── Entry signal (1m) ─────────────────────────────────────────────────────────

/**
 * Entry signal on 1m candles — pullback-to-EMA20 bounce strategy.
 *
 * Setup logic:
 *   - Price pulls back and touches EMA20 within a 4-candle window.
 *   - The last CLOSED candle (index len-2) bounces off EMA20 with a real body.
 *   - This enters at the start of the next leg, not after a breakout has run.
 *
 * Candle indexing:
 *   candles[len-1] = currently forming candle — INTENTIONALLY IGNORED.
 *   candles[len-2] = last closed candle        — used as the signal candle.
 *   All indicator arrays follow the same convention: last element = candles[len-1],
 *   so index [-2] always aligns with the last closed candle.
 *
 * Returned signal fields (price, rsi, ema, adx, atr) are raw numbers.
 * Format them for display in the caller — never store pre-formatted strings.
 *
 * @param {Array}  candles1m - 1m OHLC candles, oldest first
 * @param {string} trend     - "bullish" | "bearish"
 * @param {string} symbol    - for console logging only
 * @returns {Object|null}
 */
function analyze(candles1m, trend, symbol = "") {
  if (!candles1m || candles1m.length < 60) return null;

  const closes = candles1m.map(c => Number(c.close));
  const highs  = candles1m.map(c => Number(c.high));
  const lows   = candles1m.map(c => Number(c.low));

  const rsiValues = RSI.calculate({ values: closes, period: 14 });
  const ema20Vals = EMA.calculate({ values: closes, period: 20 });
  const atrVals   = ATR.calculate({ high: highs, low: lows, close: closes, period: 14 });
  const adxVals   = ADX.calculate({ high: highs, low: lows, close: closes, period: 14 });

  if (!rsiValues.length || !ema20Vals.length || !atrVals.length || !adxVals.length) return null;

  const atrSma = SMA.calculate({ values: atrVals, period: 10 });
  if (!atrSma.length) return null;

  const len  = candles1m.length;
  const last = candles1m[len - 2];   // last closed candle
  const prev = candles1m[len - 3];
  if (!last || !prev) return null;

  const price  = Number(last.close);
  const openP  = Number(last.open);
  const highP  = Number(last.high);
  const lowP   = Number(last.low);

  const body      = Math.abs(price - openP);
  const upperWick = highP - Math.max(openP, price);
  const lowerWick = Math.min(openP, price) - lowP;

  // Index [-2] on each indicator array aligns with candles[len-2] (last closed)
  const lastRsi    = rsiValues[rsiValues.length - 2];
  const lastEma    = ema20Vals[ema20Vals.length - 2];
  const lastAtr    = atrVals[atrVals.length - 2];
  const lastAdxObj = adxVals[adxVals.length - 2];
  const atrAvg     = atrSma[atrSma.length - 2];

  if (!lastRsi || !lastEma || !lastAtr || !lastAdxObj || !atrAvg) return null;

  const lastAdx = Number(lastAdxObj.adx);
  const plusDI  = Number(lastAdxObj.pdi);
  const minusDI = Number(lastAdxObj.mdi);

  console.log(
    `[${symbol}] trend=${trend} rsi=${lastRsi.toFixed(2)} adx=${lastAdx.toFixed(2)}` +
    ` +DI=${plusDI.toFixed(2)} -DI=${minusDI.toFixed(2)}` +
    ` atr=${lastAtr.toFixed(5)} atrAvg=${atrAvg.toFixed(5)}` +
    ` price=${price.toFixed(5)} ema20=${lastEma.toFixed(5)}`
  );

  // Common filters: 1m must be trending and showing above-average volatility
  if (lastAdx < 25)      return null;
  if (lastAtr <= atrAvg) return null;

  // Pullback window: 4 closed candles immediately before the signal candle
  // candles[len-6] through candles[len-3], EMA values aligned at the same offsets
  const pullbackWindow = [
    { c: candles1m[len - 6], ema: ema20Vals[ema20Vals.length - 6] },
    { c: candles1m[len - 5], ema: ema20Vals[ema20Vals.length - 5] },
    { c: candles1m[len - 4], ema: ema20Vals[ema20Vals.length - 4] },
    { c: candles1m[len - 3], ema: ema20Vals[ema20Vals.length - 3] },
  ].filter(({ c, ema }) => c && ema);

  // ── CALL ──────────────────────────────────────────────────────────────────
  if (trend === "bullish" && plusDI > minusDI && lastRsi >= 45 && lastRsi <= 62) {
    const pulledBack = pullbackWindow.some(({ c, ema }) => Number(c.low) <= ema);
    const bounced    = (
      price > lastEma &&
      price > openP   &&
      body  > lastAtr * 0.35 &&
      upperWick <= body * 0.8
    );

    if (pulledBack && bounced) {
      return {
        type:       "CALL",
        price,                  // raw number — format in caller
        candleTime: last.time,  // "YYYY-MM-DD HH:mm:ss" UTC from Twelve Data
        rsi:        lastRsi,    // raw number
        ema:        lastEma,    // raw number
        adx:        lastAdx,    // raw number
        atr:        lastAtr,    // raw number — required for isSignalTradable (crypto)
      };
    }
  }

  // ── PUT ───────────────────────────────────────────────────────────────────
  if (trend === "bearish" && minusDI > plusDI && lastRsi >= 38 && lastRsi <= 55) {
    const pulledBack = pullbackWindow.some(({ c, ema }) => Number(c.high) >= ema);
    const bounced    = (
      price < lastEma &&
      price < openP   &&
      body  > lastAtr * 0.35 &&
      lowerWick <= body * 0.8
    );

    if (pulledBack && bounced) {
      return {
        type:       "PUT",
        price,
        candleTime: last.time,
        rsi:        lastRsi,
        ema:        lastEma,
        adx:        lastAdx,
        atr:        lastAtr,
      };
    }
  }

  return null;
}

module.exports = { analyze, getTrend, isSignalTradable, getAssetType, getPipSize };
