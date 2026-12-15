const axios = require("axios");

// ── Data source: Twelve Data ──────────────────────────────────────────────────
// This file uses ONLY the Twelve Data REST API (https://api.twelvedata.com).
// There is no Binance integration anywhere in this project.
// API key is read from process.env.TWELVEDATA_API_KEY via .env.

/**
 * Fetches OHLC candles from Twelve Data.
 *
 * The returned array is ordered oldest → newest (order: "ASC").
 * The LAST element [len-1] is the currently FORMING candle (incomplete).
 * The SECOND-TO-LAST element [len-2] is the last CLOSED candle.
 * strategy.js accounts for this: signal evaluation uses index [-2].
 *
 * @param {string} symbol     - e.g. "EUR/USD", "GBP/USD"
 * @param {string} interval   - "1min" | "5min" | "15min" | "1h"
 * @param {number} outputsize - number of candles (max 500 on free tier)
 * @returns {Promise<Array>}
 */
async function fetchCandles(symbol, interval = "1min", outputsize = 500) {
  const { data } = await axios.get("https://api.twelvedata.com/time_series", {
    params: {
      symbol,
      interval,
      outputsize,
      order:  "ASC",
      timezone: "UTC",
      apikey: process.env.TWELVEDATA_API_KEY,
    },
  });

  if (data.status === "error" || data.code) {
    throw new Error(`Twelve Data error for ${symbol}: ${data.message}`);
  }

  return data.values.map(k => ({
    open:  parseFloat(k.open),
    high:  parseFloat(k.high),
    low:   parseFloat(k.low),
    close: parseFloat(k.close),
    time:  k.datetime,   // "YYYY-MM-DD HH:mm:ss" in UTC
  }));
}

module.exports = { fetchCandles };
