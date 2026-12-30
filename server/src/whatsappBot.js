// Sending WhatsApp as 07502062804 from a linked session (Baileys).
//
// ── Read this before turning it on ──────────────────────────────────────
//
// This is an UNOFFICIAL client. It links to WhatsApp the way "linked
// devices" does and sends as the account itself, which is against
// WhatsApp's terms, and automated outbound to people who never wrote to you
// first is the single most ban-prone pattern there is. The number that gets
// banned is the business's, and the ban takes its chat history with it.
//
// The owner asked for this over the Cloud API knowing that. Everything below
// is therefore built to keep the send rate indistinguishable from a person
// typing: one message per 15-minute sweep (chatNudge.js), a random pause
// before each one, a check that the number is even on WhatsApp before
// writing to it, and text that varies between recipients rather than the
// same string a thousand times.
//
// WHATSAPP_PROVIDER=cloud switches to the official Meta path in one env var,
// with no other change: whatsapp.js dispatches, and the message text is
// generated the same way.
//
// ── The session ─────────────────────────────────────────────────────────
//
// Credentials live in server/data/wa-auth/. They are as sensitive as the
// phone: anyone holding them can send as this number. Gitignored, and they
// survive a deploy because `git reset --hard` does not remove untracked
// files. Linking is a one-time QR scan from the phone that owns the number
// (Settings → Linked devices), via GET /admin/whatsapp/qr.
//
// ── Staying connected ───────────────────────────────────────────────────
//
// WhatsApp refuses a client whose version it has retired: 405, on every
// attempt, with a perfectly good session. The library ships with a version
// baked in, so every release stops working some months after it is published.
// It happened on 1 Dec 2026: 7.0.0-rc14's version was retired, the bot
// retried every few seconds for a month, and nobody was told. So:
//
//   • the built-in version is used first (it is the one the library was
//     tested with), and a 405 switches to the version WhatsApp Web itself is
//     serving today;
//   • one socket and one retry timer at a time, and the wait grows — see
//     retryDelayMs;
//   • how long it has been down, and when it tries next, is in botStatus()
//     for the dashboard.
//
// Baileys is imported dynamically so a server whose node_modules predate
// this file still boots — the whole feature simply reports itself
// unavailable rather than taking the API down with it.
import fs from 'node:fs';
import path from 'node:path';

const AUTH_DIR = process.env.WHATSAPP_AUTH_DIR || path.resolve('./data/wa-auth');

// Written when WhatsApp logs the session out, removed when the operator
// re-links (unlinkBot wipes AUTH_DIR, and with it this). While it exists the
// bot does not reconnect — not on a sweep, not after a restart. On 3 Oct
// 2026 the session was logged out and every 15-minute sweep reconnected with
// the dead credentials anyway, which is exactly the retry-forever pattern
// that gets a number flagged.
const LOGGED_OUT_MARK = path.join(AUTH_DIR, 'LOGGED_OUT');
const markedLoggedOut = () => { try { return fs.existsSync(LOGGED_OUT_MARK); } catch { return false; } };

// When the session was last known to be up. On disk, because every deploy
// restarts the process, and "down since the last deploy" hides a month.
const LAST_LINKED_MARK = path.join(AUTH_DIR, 'LAST_LINKED');
function readLastLinked() {
  try { return Date.parse(fs.readFileSync(LAST_LINKED_MARK, 'utf8')) || null; } catch { return null; }
}
function noteLinked() {
  try { fs.writeFileSync(LAST_LINKED_MARK, new Date().toISOString()); } catch { /* best effort */ }
}

const SEC = 1000;
const MIN = 60 * SEC;
// A dropped line: usually back at once, so start short.
const DROP_DELAYS = [15 * SEC, 30 * SEC, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 30 * MIN, 60 * MIN];
// WhatsApp answered, and the answer was no. Asking again soon changes
// nothing and looks like a robot.
const REFUSED_DELAYS = [5 * MIN, 15 * MIN, 60 * MIN, 180 * MIN, 360 * MIN];
const VERSION_REFUSED = 405;
const RESTART_REQUIRED = 515;   // normal, right after a QR is scanned
// 403 account refused, 405 version retired, 411 not multi-device, 440 the
// session is open somewhere else.
const REFUSALS = new Set([403, VERSION_REFUSED, 411, 440]);
// A connection that lasted less than this did not really recover.
const STABLE_MS = MIN;

/** How long to wait after the nth failure in a row (n from 1). */
export function retryDelayMs(code, failures) {
  const steps = REFUSALS.has(code) ? REFUSED_DELAYS : DROP_DELAYS;
  return steps[Math.min(Math.max(failures, 1), steps.length) - 1];
}

let loadBaileys = () => import('@whiskeysockets/baileys');
/** Exposed for tests, which must never open a real WhatsApp connection. */
export function _setBaileysForTest(lib) { loadBaileys = async () => lib; }

let sock = null;
let starting = null;
let generation = 0;       // bumped by unlinkBot, so the old session's events are ignored
let retryTimer = null;
let nextRetryAt = null;
let failures = 0;         // in a row, since the last connection that held
let openedAt = 0;
let useLiveVersion = false;  // the built-in version was refused in this process
let liveVersion = null;      // the last one fetched, for when a later fetch fails
let waVersion = null;
let lastQr = null;        // the pairing string, until it is scanned or expires
let lastQrAt = 0;
let connection = markedLoggedOut() ? 'logged_out' : 'idle';  // idle | connecting | open | close | logged_out | unavailable
let lastError = markedLoggedOut() ? 'logged_out' : null;

/** Baileys wants a pino-shaped logger; this is the quietest valid one. */
const silent = {
  level: 'silent',
  child: () => silent,
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

/**
 * Is there a session on disk to reconnect with?
 *
 * This, not `linked`, is what "configured" means for the bot: the socket is
 * opened lazily by sendBotMessage, so asking whether it is open right now —
 * before anything has asked it to open — is a deadlock. It was one: every
 * send returned `unconfigured` after a deploy, because nothing reconnected
 * and nothing could, since the guard ran before the code that connects.
 */
export function botLinkable() {
  try {
    // A logged-out session is credentials WhatsApp no longer accepts: there
    // is nothing to resume until someone re-links.
    if (markedLoggedOut()) return false;
    return fs.existsSync(AUTH_DIR) && fs.readdirSync(AUTH_DIR).some((f) => f.startsWith('creds'));
  } catch { return false; }
}

/** Did WhatsApp log this session out? Read from disk, never from memory. */
export function botLoggedOut() {
  return markedLoggedOut();
}

export function botStatus() {
  return {
    connection,
    linked: connection === 'open',
    linkable: botLinkable(),
    // A QR older than a minute has already expired on WhatsApp's side; say
    // so rather than showing a code that cannot work.
    qr_available: !!lastQr && Date.now() - lastQrAt < 60_000,
    auth_dir_exists: fs.existsSync(AUTH_DIR),
    last_error: lastError,
    failures: connection === 'open' ? 0 : failures,
    next_retry_at: nextRetryAt,
    last_linked_at: connection === 'open' ? Date.now() : readLastLinked(),
    wa_version: waVersion,
  };
}

/** The current pairing string, or null. The admin route renders it as a QR. */
export function botQr() {
  if (!lastQr || Date.now() - lastQrAt > 60_000) return null;
  return lastQr;
}

function cancelRetry() {
  clearTimeout(retryTimer);
  retryTimer = null;
  nextRetryAt = null;
}

function scheduleRetry(delay) {
  cancelRetry();
  nextRetryAt = Date.now() + delay;
  retryTimer = setTimeout(() => { cancelRetry(); startBot().catch(() => {}); }, delay);
  retryTimer.unref?.();
}

const inWords = (ms) => (ms < MIN ? `${Math.round(ms / SEC)}s` : `${Math.round(ms / MIN)} min`);

/** Decide what a closed connection means, and when to try again. */
function onClosed(code, loggedOutCode) {
  const heldFor = openedAt ? Date.now() - openedAt : 0;
  if (openedAt) noteLinked();
  if (heldFor >= STABLE_MS) failures = 0;
  openedAt = 0;
  sock = null;

  if (code === loggedOutCode) {
    lastError = connection = 'logged_out';
    console.warn('[whatsapp-bot] connection closed:', lastError);
    try { fs.writeFileSync(LOGGED_OUT_MARK, new Date().toISOString()); } catch { /* best effort */ }
    console.error('[whatsapp-bot] LOGGED OUT — reminders paused until the number is re-linked from the dashboard');
    // No retry: repeating a logged-out session forever is how a number gets
    // flagged.
    return;
  }

  connection = 'close';
  if (code === RESTART_REQUIRED) { scheduleRetry(SEC); return; }

  lastError = `closed_${code ?? 'unknown'}`;
  if (code === VERSION_REFUSED && !useLiveVersion) {
    useLiveVersion = true;
    console.warn(`[whatsapp-bot] connection closed: ${lastError} — WhatsApp no longer accepts version ${waVersion}; trying the current one`);
    scheduleRetry(DROP_DELAYS[0]);
    return;
  }
  failures += 1;
  const delay = retryDelayMs(code, failures);
  scheduleRetry(delay);
  console.warn(`[whatsapp-bot] connection closed: ${lastError} — failure ${failures} in a row, next try in ${inWords(delay)}`);
}

/**
 * Connect, or return the socket there already is.
 *
 * While waiting out a retry this does nothing: the sweep calls it every
 * fifteen minutes, and a caller that could cut the wait short is how one
 * retry loop became five. `force` is the operator pressing the button.
 *
 * Never throws: a WhatsApp session that cannot come up must not be able to
 * fail a request or a sweep.
 */
export async function startBot({ force = false } = {}) {
  if (sock) return sock;   // open, or still connecting: never a second one
  if (starting) return starting;
  // Logged out: do not knock on WhatsApp's door with dead credentials.
  // Re-linking (unlinkBot, then this) is the only way back.
  if (markedLoggedOut()) { connection = 'logged_out'; lastError = 'logged_out'; return null; }
  if (retryTimer && !force) return null;
  cancelRetry();

  const mine = generation;
  const run = (async () => {
    try {
      const baileys = await loadBaileys();
      const makeWASocket = baileys.default || baileys.makeWASocket;
      const { useMultiFileAuthState, DisconnectReason } = baileys;

      let version = baileys.DEFAULT_CONNECTION_CONFIG?.version;
      if (useLiveVersion) {
        const live = await baileys.fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10 * SEC) });
        if (live.isLatest) liveVersion = live.version;
        version = liveVersion || version;
        if (!live.isLatest) console.warn('[whatsapp-bot] could not fetch the current WhatsApp version:', String(live.error?.message || live.error).slice(0, 160));
      }

      if (mine !== generation) return null;   // unlinked while loading
      fs.mkdirSync(AUTH_DIR, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      if (mine !== generation) return null;

      waVersion = version ? version.join('.') : null;
      connection = 'connecting';
      const s = makeWASocket({
        auth: state,
        logger: silent,
        // Identifies the linked device in the phone's "Linked devices" list,
        // so the owner can see what this is and unlink it there.
        browser: ['iQ Mobile', 'Chrome', '1.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        ...(useLiveVersion ? { version } : {}),
      });
      sock = s;

      // Not tied to `sock`: keys that change as a connection closes still
      // have to be saved. Only an unlinked session's must not come back.
      s.ev.on('creds.update', () => (mine === generation ? saveCreds() : undefined));
      s.ev.on('connection.update', (u) => {
        if (sock !== s) return;   // unlinked, or already closed
        if (u.qr) { lastQr = u.qr; lastQrAt = Date.now(); }
        if (u.connection === 'connecting') connection = 'connecting';
        if (u.connection === 'open') {
          connection = 'open';
          openedAt = Date.now();
          lastQr = null;
          lastError = null;
          noteLinked();
          console.log('[whatsapp-bot] linked');
        }
        if (u.connection === 'close') {
          onClosed(u.lastDisconnect?.error?.output?.statusCode, DisconnectReason?.loggedOut);
        }
      });
      return s;
    } catch (e) {
      if (mine !== generation) return null;
      connection = 'unavailable';
      lastError = String(e?.message || e).slice(0, 200);
      console.error('[whatsapp-bot] start failed:', lastError);
      return null;
    } finally {
      if (starting === run) starting = null;
    }
  })();
  starting = run;
  return run;
}

/** Wipe the session so a different number (or a re-scan) can link. */
export function unlinkBot() {
  generation += 1;
  cancelRetry();
  const old = sock;
  sock = null;       // first, so the close it is about to report is ignored
  starting = null;
  try { old?.end?.(undefined); } catch { /* already gone */ }
  failures = 0;
  openedAt = 0;
  connection = 'idle';
  lastError = null;
  lastQr = null;
  // Takes the LOGGED_OUT mark with it: the next startBot links afresh.
  try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch { /* nothing to remove */ }
}

/** Wait for the socket to be usable, up to `ms`. Returns true if it is. */
async function waitOpen(ms = 20_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (sock && connection === 'open') return true;
    if (connection === 'logged_out' || connection === 'unavailable') return false;
    // Waiting out a refusal: it will not open within this send.
    if (nextRetryAt && nextRetryAt > until) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Send one message.
 *
 * Returns { ok, outcome, detail } and never throws.
 * outcome: sent | not_linked | not_on_whatsapp | rejected
 */
export async function sendBotMessage(e164, text) {
  await startBot();
  if (!(await waitOpen())) {
    return { ok: false, outcome: 'not_linked', detail: connection };
  }

  const digits = String(e164).replace(/\D/g, '');
  try {
    // Asking first costs one round trip and avoids writing into the void —
    // and a burst of sends to numbers with no WhatsApp is itself a signal
    // that this is automated.
    const [probe] = await sock.onWhatsApp(digits);
    if (!probe?.exists) return { ok: false, outcome: 'not_on_whatsapp' };

    // A human pause. The sweep already spaces messages 15 minutes apart;
    // this keeps the ones that do go out from landing on a metronome.
    await new Promise((r) => setTimeout(r, 1500 + Math.random() * 4000));

    const res = await sock.sendMessage(probe.jid, { text });
    return { ok: true, outcome: 'sent', detail: res?.key?.id };
  } catch (e) {
    const detail = String(e?.message || e).slice(0, 160);
    console.warn('[whatsapp-bot] send failed:', detail);
    return { ok: false, outcome: 'rejected', detail };
  }
}
