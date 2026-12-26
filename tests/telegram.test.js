const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const axios = require('axios');
const DatabaseManager = require('../lib/database');
const NotificationService = require('../lib/notificationService');
const RebootScheduler = require('../lib/rebootScheduler');
const telegramRoutes = require('../lib/telegramRoutes');

const botToken = '123456:fake_token-for-tests';
const config = { botToken, chatIds: ['-100123'], enabled: true };
const accepted = { status: 200, data: { ok: true } };

function setup(t) {
  const db = new DatabaseManager(':memory:', 'test encryption key');
  t.after(() => db.close());
  const service = new NotificationService(db);
  const post = t.mock.method(axios, 'post', async () => accepted);
  const get = t.mock.method(axios, 'get', async () => ({ status: 200 }));
  return { db, service, post, get };
}

test('Telegram settings validate, encrypt, redact and retain a saved token', async t => {
  const { db, service, post } = setup(t);
  const app = express();
  app.use(express.json(), telegramRoutes(db, service));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const submit = (body, path = '/') => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const read = async () => (await fetch(base)).json();
  const defaults = { enabled: false, chatIds: [], hasToken: false };
  assert.deepEqual(await read(), defaults);
  const form = { enabled: true, botToken, chatIds: ' 123, -100123,123\n@alerts, @alerts ' };
  for (const invalid of [{ botToken: '' }, { chatIds: '' }, { chatIds: 'abc' },
    { botToken: '123:bad/path' }, { enabled: 'false' }]) {
    assert.equal((await submit({ ...form, ...invalid })).status, 400);
  }
  assert.equal((await submit({ ...form, enabled: false }, '/test')).status, 200);
  assert.equal(post.mock.callCount(), 3);
  assert.deepEqual(await read(), defaults);
  assert.equal((await submit(form)).status, 200);
  assert.deepEqual(await read(), { enabled: true, chatIds: ['123', '-100123', '@alerts'], hasToken: true });
  const row = db.db.prepare('SELECT * FROM telegram_config').get();
  assert.ok(!JSON.stringify(row).includes(botToken));
  assert.equal((await submit({ enabled: false, botToken: '', chatIds: ['123'] })).status, 200);
  assert.equal(db.getTelegramToken(), botToken);
  assert.equal(await service.sendNotificationToAll('disabled'), false);
  assert.equal(post.mock.callCount(), 3);

  post.mock.mockImplementation(async () => { throw new Error('secret URL ' + botToken); });
  const response = await submit({ enabled: false, chatIds: '123' }, '/test');
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    sent: 0, failures: [{ chatId: '123', reason: 'Could not reach Telegram' }]
  });
  assert.equal(post.mock.calls[3].arguments[0], 'https://api.telegram.org/bot' + botToken + '/sendMessage');

  post.mock.mockImplementationOnce(async () => accepted);
  const partial = await submit({ enabled: false, chatIds: '123,456' }, '/test');
  assert.deepEqual(await partial.json(), {
    sent: 1, failures: [{ chatId: '456', reason: 'Could not reach Telegram' }]
  });
  assert.deepEqual(await read(), { enabled: false, chatIds: ['123'], hasToken: true });
});

test('Telegram alone receives group-aware monitoring and reboot alerts', async t => {
  const { db, service, post, get } = setup(t);
  db.saveTelegramConfig(config);
  t.mock.method(db, 'getGroup', () => ({ name: 'Hub' }));
  const device = { name: 'ONU', groupId: 1, notifyRxPower: true, rxPowerThreshold: -27 };
  await service.processMonitoringResult(device, { success: true, data: { currentValue: '-29 dBm' } });
  await new RebootScheduler(db, service).notifyFailure({
    groupName: 'Hub', deviceName: 'ONU', deviceHost: '10.0.0.1'
  }, 'unreachable');
  assert.equal(get.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), 2);
  const [url, payload, options] = post.mock.calls[0].arguments;
  assert.equal(url, 'https://api.telegram.org/bot' + botToken + '/sendMessage');
  assert.equal(payload.chat_id, '-100123');
  assert.match(payload.text, /Low RX Power Alert: Hub - ONU/);
  assert.equal(options.maxRedirects, 0);
  assert.match(post.mock.calls[1].arguments[1].text, /Scheduled reboot failed for Hub - ONU/);
});

test('recipient failures are isolated and a successful channel counts as delivery', async t => {
  const { db, service, post, get } = setup(t);
  db.saveSMSConfig('https://example.test/?phone={phone}&text={message}', '+123');
  assert.equal(await service.sendNotificationToAll('SMS only'), true);
  assert.equal(post.mock.callCount(), 0);
  db.saveTelegramConfig({ ...config, chatIds: ['1', '2', '3'] });
  post.mock.mockImplementation(async (url, body) => {
    if (body.chat_id === '1') throw new Error('timeout');
    if (body.chat_id === '2') return { status: 200, data: { ok: false, error_code: 403 } };
    return accepted;
  });
  get.mock.mockImplementation(async () => { throw new Error('offline'); });
  assert.equal(await service.sendNotificationToAll('Telegram works'), true);
  assert.equal(post.mock.callCount(), 3);
  assert.equal(get.mock.callCount(), 2);
  get.mock.mockImplementation(async () => ({ status: 200 }));
  t.mock.method(db, 'getTelegramToken', () => { throw new Error('decryption failed'); });
  assert.equal(await service.sendNotificationToAll('SMS works'), true);
});

test('offline notification retries after total failure and resets on recovery', async t => {
  const { db, service, post } = setup(t);
  db.saveTelegramConfig(config);
  const state = t.mock.method(db, 'updateDeviceNotificationState', () => true);
  const device = { id: 1, name: 'Test', notifyOffline: true, retryAttempts: 1 };
  post.mock.mockImplementationOnce(async () => ({ status: 401, data: { ok: false } }));
  await service.processMonitoringResult(device, { success: false });
  assert.deepEqual(state.mock.calls[0].arguments, [1, 1, false]);
  await service.processMonitoringResult({ ...device, consecutiveFailures: 1 }, { success: false });
  assert.deepEqual(state.mock.calls[1].arguments, [1, 2, true]);
  await service.processMonitoringResult({ ...device, isOfflineNotified: true }, { success: true, data: {} });
  assert.deepEqual(state.mock.calls[2].arguments, [1, 0, false]);
  assert.match(post.mock.calls[2].arguments[1].text, /Device Online/);
});
