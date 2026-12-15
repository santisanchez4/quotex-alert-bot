require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");

// polling: false — bot is send-only, no update loop needed
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { polling: false });

/**
 * Sends a Markdown-formatted alert to the configured Telegram chat.
 * Uses parse_mode "Markdown" (v1) — simpler escaping than MarkdownV2.
 * @param {string} message
 */
async function sendAlert(message) {
  try {
    await bot.sendMessage(process.env.TELEGRAM_CHAT_ID, message, {
      parse_mode: "Markdown",
    });
  } catch (error) {
    console.error("Telegram error:", error.message);
  }
}

module.exports = { sendAlert };
