// The bot stays connected when it can, and waits properly when it cannot.
//
// 1–30 Dec 2026: WhatsApp retired the client version built into Baileys
// 7.0.0-rc14 and answered every connection with 405. The session was fine.
// The bot retried 358,498 times in a month, every 2 to 14 seconds, because
// each caller of startBot opened another socket with a retry timer of its
// own, and the dashboard said only "retrying".
//
// The closes below have the shape the real library reports: captured on
// 30 Dec 2026 by connecting rc14 with an empty session (405, "Connection
// Failure").
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'iqmobile-wa-re-'));
const AUTH = path.join(tmp, 'wa-auth');
process.env.WHATSAPP_AUTH_DIR = AUTH;
process.env.WHATSAPP_PROVIDER = 'bot';
process.env.DB_PATH = path.join(tmp, 'test.db');

const bot = await import('../src/whatsappBot.js');

const SEC = 1000;
const MIN = 60 * SEC;
const BUILT_IN = [2, 3000, 1043857760];
const CURRENT = [2, 3000, 1061152258];

let sockets;      // every socket opened, in order
let live;         // what fetchLatestWaWebVersion answers
let saved;        // how many times credentials were saved

const fakeLib = {
  default: (config) => {
    const handlers = {};
    const s = {
      config,
      ev: { on: (name, fn) => { handlers[name] = fn; } },
      emit: (name, arg) => handlers[name]?.(arg),
      open: () => s.emit('connection.update', { connection: 'open' }),
      close: (statusCode) => s.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { message: 'Connection Failure', output: { statusCode } } },
      }),
      // The real one reports its own close when it is ended.
      end: () => s.close(428),
      onWhatsApp: async () => [{ exists: true, jid: 'x@s.whatsapp.net' }],
      sendMessage: async () => { throw new Error('no test sends a message'); },
    };
    sockets.push(s);
    return s;
  },
  DEFAULT_CONNECTION_CONFIG: { version: BUILT_IN },
  DisconnectReason: { loggedOut: 401 },
  useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => { saved += 1; } }),
  fetchLatestWaWebVersion: async () => live,
};
bot._setBaileysForTest(fakeLib);

const settle = () => new Promise((r) => setImmediate(r));
const pass = async (ms) => { mock.timers.tick(ms); await settle(); };
const last = () => sockets.at(-1);

beforeEach(async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 30, 12) });
  bot.unlinkBot();
  sockets = [];
  saved = 0;
  live = { version: CURRENT, isLatest: true };
  fs.mkdirSync(AUTH, { recursive: true });
  fs.writeFileSync(path.join(AUTH, 'creds.json'), '{}');
});
afterEach(() => { bot.unlinkBot(); mock.timers.reset(); });

// Order matters for this one: the switch lasts as long as the process.
test('a retired version is replaced by the current one, and it links', async () => {
  await bot.startBot();
  assert.equal(last().config.version, undefined, 'the built-in version is tried first');
  assert.equal(bot.botStatus().wa_version, BUILT_IN.join('.'));

  last().close(405);
  assert.equal(bot.botStatus().last_error, 'closed_405');
  assert.equal(bot.botLinkable(), true, 'the session is kept: nothing to re-scan');

  await pass(15 * SEC);
  assert.equal(sockets.length, 2);
  assert.deepEqual(last().config.version, CURRENT);

  last().open();
  const st = bot.botStatus();
  assert.equal(st.linked, true);
  assert.equal(st.last_error, null);
  assert.equal(st.wa_version, CURRENT.join('.'));
});

test('when the current version cannot be fetched, the last one that was is used', async () => {
  live = { version: BUILT_IN, isLatest: false, error: new Error('offline') };
  await bot.startBot();
  assert.deepEqual(last().config.version, CURRENT);
});

test('a repeated refusal waits minutes, then hours, and says so', async () => {
  await bot.startBot();
  for (const [i, wait] of [5, 15, 60, 180, 360, 360].entries()) {
    last().close(405);
    const st = bot.botStatus();
    assert.equal(st.failures, i + 1);
    assert.equal(st.next_retry_at, Date.now() + wait * MIN, `failure ${i + 1}`);
    await pass(wait * MIN - SEC);
    assert.equal(sockets.length, i + 1, 'not a second early');
    await pass(SEC);
    assert.equal(sockets.length, i + 2);
  }
});

test('the month of December, again: a handful of attempts a day', async () => {
  await bot.startBot();
  const day = 24 * 60 * MIN;
  const started = Date.now();
  while (Date.now() - started < 30 * day) {
    if (bot.botStatus().next_retry_at === null) last().close(405);
    await bot.startBot();            // the sweep, every fifteen minutes
    await pass(15 * MIN);
  }
  assert.ok(sockets.length < 30 * 5, `${sockets.length} attempts in 30 days`);
});

test('nobody can cut the wait short except the operator', async () => {
  await bot.startBot();
  last().close(405);
  assert.equal(await bot.startBot(), null);
  const r = await bot.sendBotMessage('+9647700000001', 'test');
  assert.equal(r.outcome, 'not_linked');
  assert.equal(sockets.length, 1, 'neither opened a socket');

  await bot.startBot({ force: true });
  assert.equal(sockets.length, 2);
  await pass(5 * MIN);
  assert.equal(sockets.length, 2, 'and the wait it replaced is gone');
});

test('one socket at a time, however many ask', async () => {
  await Promise.all([bot.startBot(), bot.startBot(), bot.startBot({ force: true })]);
  await bot.startBot();                 // still connecting
  await bot.startBot({ force: true });
  assert.equal(sockets.length, 1);
  last().open();
  await bot.startBot();
  assert.equal(sockets.length, 1);
});

test('a dropped line comes back in seconds, and a flapping one slows down', async () => {
  await bot.startBot();
  last().open();
  await pass(10 * MIN);
  last().close(428);
  assert.equal(bot.botStatus().next_retry_at, Date.now() + 15 * SEC);
  await pass(15 * SEC);

  // Opens, then drops at once, over and over: that is not recovering.
  last().open();
  last().close(503);
  assert.equal(bot.botStatus().next_retry_at, Date.now() + 30 * SEC);
  await pass(30 * SEC);

  // This one holds, so the count starts again.
  last().open();
  await pass(10 * MIN);
  last().close(503);
  assert.equal(bot.botStatus().next_retry_at, Date.now() + 15 * SEC);
});

test('the restart WhatsApp asks for after a scan is not a failure', async () => {
  await bot.startBot();
  last().close(515);
  assert.equal(bot.botStatus().failures, 0);
  await pass(SEC);
  assert.equal(sockets.length, 2);
});

test('logged out: marked on disk, no retry', async () => {
  await bot.startBot();
  last().close(401);
  assert.equal(bot.botStatus().connection, 'logged_out');
  assert.equal(bot.botStatus().next_retry_at, null);
  assert.equal(fs.existsSync(path.join(AUTH, 'LOGGED_OUT')), true);
  await pass(24 * 60 * MIN);
  assert.equal(sockets.length, 1);
});

test('when it was last linked survives a restart of the server', async () => {
  await bot.startBot();
  last().open();
  await pass(3 * 60 * MIN);
  const droppedAt = Date.now();
  last().close(405);
  await pass(MIN);
  assert.equal(bot.botStatus().last_linked_at, droppedAt);
  assert.equal(Date.parse(fs.readFileSync(path.join(AUTH, 'LAST_LINKED'), 'utf8')), droppedAt);
});

test('unlinking ends the old session for good', async () => {
  await bot.startBot();
  const old = last();
  old.open();
  bot.unlinkBot();
  assert.equal(bot.botStatus().connection, 'idle');
  assert.equal(bot.botStatus().next_retry_at, null, 'its own close schedules nothing');
  old.emit('creds.update');
  assert.equal(saved, 0, 'and its credentials do not come back');
  await pass(60 * MIN);
  assert.equal(sockets.length, 1);
});

// The fakes above prove nothing if the installed library stops looking like
// them, so check the real one. No connection is made.
test('the installed library has what the bot calls', async () => {
  const real = await import('@whiskeysockets/baileys');
  assert.equal(typeof real.default, 'function');
  assert.equal(typeof real.useMultiFileAuthState, 'function');
  assert.equal(typeof real.fetchLatestWaWebVersion, 'function');
  assert.equal(real.DisconnectReason.loggedOut, 401);
  assert.equal(real.DisconnectReason.restartRequired, 515);
  const { version } = real.DEFAULT_CONNECTION_CONFIG;
  assert.equal(version.length, 3);
  assert.ok(version[2] > BUILT_IN[2], 'newer than the one WhatsApp retired on 1 Dec 2026');
});
