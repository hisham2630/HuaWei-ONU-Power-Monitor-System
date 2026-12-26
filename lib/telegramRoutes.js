const express = require('express');

function parseConfig(body, hasToken, testing) {
  const { enabled, botToken = '', chatIds = '' } = body || {};
  const recipients = Array.isArray(chatIds) ? chatIds : [chatIds];
  if (typeof enabled !== 'boolean' || typeof botToken !== 'string' ||
      recipients.some(id => typeof id !== 'string')) {
    return { error: 'Invalid Telegram settings' };
  }

  const token = botToken.trim();
  if (token && !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    return { error: 'Enter the bot token from BotFather' };
  }
  if ((enabled || testing) && !token && !hasToken) {
    return { error: 'A Telegram bot token is required' };
  }

  const ids = recipients.join(',').split(/[,\n]/).map(id => id.trim()).filter(Boolean);
  if ((enabled || testing) && !ids.length) {
    return { error: 'Enter at least one Telegram chat ID' };
  }
  if (ids.some(id => !/^(?:-?[1-9]\d*|@[A-Za-z0-9_]+)$/.test(id))) {
    return { error: 'Use numeric chat IDs or public @channel names separated by commas or new lines' };
  }
  const uniqueIds = new Map(ids.map(id => [id.toLowerCase(), id]));
  return { enabled, botToken: token, chatIds: [...uniqueIds.values()] };
}

module.exports = function telegramRoutes(db, notifications) {
  const router = express.Router();

  router.get('/', (req, res) => {
    res.json(db.getTelegramConfig());
  });

  router.post('/', (req, res) => {
    const config = parseConfig(req.body, db.getTelegramConfig().hasToken, false);
    if (config.error) return res.status(400).json(config);
    db.saveTelegramConfig(config);
    res.json({ success: true });
  });

  // Test the current form without enabling alerts or overwriting saved settings.
  router.post('/test', async (req, res) => {
    try {
      const config = parseConfig(req.body, db.getTelegramConfig().hasToken, true);
      if (config.error) return res.status(400).json(config);
      const token = config.botToken || db.getTelegramToken();
      if (!token) return res.status(400).json({ error: 'Please re-enter the bot token' });
      const result = await notifications.sendTelegram(
        token, config.chatIds, 'ONU Power Monitor — Telegram test notification'
      );
      res.status(result.sent ? 200 : 502).json(result);
    } catch {
      res.status(500).json({ error: 'Could not test Telegram. Check the saved bot token.' });
    }
  });

  return router;
};
