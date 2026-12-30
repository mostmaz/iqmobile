// Banning an account takes its posts off the market, lifting the ban puts the
// same ones back, and nothing in between can put one back early or bring back
// one that was deleted. Also: every time the AI check blocks a post, the
// operator app is told so.
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iq-ban-hide-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.JWT_SECRET = 'test-ban-hide-secret';
process.env.OPENAI_API_KEY = 'sk-test-never-called';

const { Expo } = await import('expo-server-sdk');
const pushes = [];
mock.method(Expo.prototype, 'sendPushNotificationsAsync', async (chunk) => {
  pushes.push(...chunk);
  return chunk.map((_, i) => ({ status: 'ok', id: `t${i}` }));
});

const { default: express } = await import('express');
const { db, now, setSettingValue } = await import('../src/db.js');
const { issueToken } = await import('../src/auth.js');
const { default: adminRoutes } = await import('../src/routes/admin/index.js');
const { default: listings } = await import('../src/routes/listings.js');
const { default: requests } = await import('../src/routes/phoneRequests.js');
const { default: shopAdmin } = await import('../src/routes/shopAdmin.js');
const { applyInspectionResult, resolveInspection } = await import('../src/listingInspect.js');
const { checkReceipts } = await import('../src/adminPush.js');
const { default: jwt } = await import('jsonwebtoken');

const app = express();
app.use(express.json());
app.use('/admin', adminRoutes);
app.use('/listings', listings);
app.use(requests);
app.use(shopAdmin);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ADMIN = issueToken({ id: 1, kind: 'admin', username: 'admin' });
async function call(method, route, body, token = ADMIN) {
  const r = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}
let n = 0;
const user = (extra = {}) => Number(db.prepare(
  `INSERT INTO users(phone,password_hash,display_name,governorate,seller_type,created_at) VALUES(?,'x',?,'Baghdad',?,?)`,
).run(`0770000${String(1000 + n++)}`, `U${n}`, extra.seller_type || 'individual', now()).lastInsertRowid);
const post = (seller, status = 'active', extra = {}) => Number(db.prepare(
  `INSERT INTO phone_listings(seller_id, brand, model, condition, asking_price, governorate, status,
                              review_hold, inspection_state, created_at, updated_at, expires_at)
   VALUES(?, 'Apple', ?, 'used', 400000, 'Baghdad', ?, ?, ?, ?, ?, ?)`,
).run(seller, extra.model || 'iPhone 13', status, extra.hold || 0, extra.state || null,
  now(), now(), now() + 30 * 86400000).lastInsertRowid);
const row = (id) => db.prepare('SELECT status, ban_hidden_status, review_hold FROM phone_listings WHERE id=?').get(id);
const ban = (id, on) => call('PATCH', `/admin/users/${id}/suspend`, { suspended: on });
const tick = () => new Promise((r) => setTimeout(r, 20));

test('a ban hides everything a buyer could see, and lifting it restores exactly that', async () => {
  const s = user(); const other = user();
  const ids = { active: post(s), reserved: post(s, 'reserved'), sold: post(s, 'sold'), expired: post(s, 'expired'), removed: post(s, 'removed') };
  const theirs = post(other);

  const r = await ban(s, true);
  assert.equal(r.data.listings_hidden, 4);
  assert.deepEqual(row(ids.active), { status: 'removed', ban_hidden_status: 'active', review_hold: 0 });
  assert.equal(row(ids.reserved).ban_hidden_status, 'reserved');
  assert.equal(row(ids.sold).ban_hidden_status, 'sold');
  assert.equal(row(ids.expired).ban_hidden_status, 'expired');
  assert.equal(row(ids.removed).ban_hidden_status, null);
  assert.equal(row(theirs).status, 'active');
  assert.equal((await call('GET', `/listings/${ids.active}`, undefined, null)).status, 404);

  const again = await ban(s, true);
  assert.equal(again.data.listings_hidden, 0);
  assert.equal(row(ids.active).ban_hidden_status, 'active', 'a second ban does not forget the first');

  const un = await ban(s, false);
  assert.equal(un.data.listings_restored, 4);
  assert.equal(row(ids.active).status, 'active');
  assert.equal(row(ids.sold).status, 'sold');
  assert.equal(row(ids.expired).status, 'expired');
  assert.equal(row(ids.reserved).status, 'reserved');
  assert.equal(row(ids.removed).status, 'removed', 'deleted before the ban, still deleted');
  assert.equal((await call('GET', `/listings/${ids.active}`, undefined, null)).status, 200);
});

test('a post an operator deletes during the ban does not come back', async () => {
  const s = user(); const one = post(s); const two = post(s); const three = post(s);
  await ban(s, true);
  await call('PATCH', `/admin/listings/${one}/remove`);
  assert.equal((await call('PATCH', '/admin/listings/remove-batch', { ids: [two] })).data.removed, 1);
  assert.equal((await ban(s, false)).data.listings_restored, 1);
  assert.equal(row(one).status, 'removed');
  assert.equal(row(two).status, 'removed');
  assert.equal(row(three).status, 'active');
});

test('an operator setting a banned seller\'s post live only queues it for the unban', async () => {
  const s = user(); const id = post(s, 'sold');
  await ban(s, true);
  const r = await call('PATCH', `/admin/listings/${id}`, { status: 'active' });
  assert.equal(r.status, 200);
  assert.equal(r.data.listing.status, 'removed');
  assert.equal(row(id).ban_hidden_status, 'active');
  await ban(s, false);
  assert.equal(row(id).status, 'active');
});

test('the check cannot publish a banned seller\'s post, by verdict or by approval', async () => {
  setSettingValue('listing_inspection_enabled', '1');
  setSettingValue('listing_inspection_decide', '1');
  const s = user();
  const clean = post(s, 'removed', { hold: 1, state: 'checking' });
  const held = post(s, 'removed', { hold: 1, state: 'checking' });
  await ban(s, true);

  applyInspectionResult(clean, { verdict: 'clean', confidence: 'high', defects: [] });
  assert.equal(row(clean).status, 'removed');
  assert.equal(row(clean).ban_hidden_status, 'active');

  applyInspectionResult(held, {
    verdict: 'defective', confidence: 'high', defects: [{ kind: 'cracked_screen', source: 'image', evidence: 'شرخ' }],
  });
  const ins = db.prepare('SELECT id FROM listing_inspections WHERE listing_id=?').get(held);
  resolveInspection(ins.id, 'approve');
  assert.equal(row(held).status, 'removed');
  assert.equal(row(held).ban_hidden_status, 'active');
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS n FROM notifications WHERE user_id=? AND kind='listing.review.approved'",
  ).get(s).n, 0);

  assert.equal((await ban(s, false)).data.listings_restored, 2);
});

test('a banned shop is shut out of its web panel', async () => {
  const shop = user({ seller_type: 'shop' });
  const token = jwt.sign({ shop_id: shop, kind: 'shop_admin' }, process.env.JWT_SECRET);
  assert.equal((await call('GET', '/shop-admin/me', undefined, token)).status, 200);
  await ban(shop, true);
  const r = await call('GET', '/shop-admin/me', undefined, token);
  assert.equal(r.status, 403);
  assert.equal(r.data.error, 'user_suspended');
});

test('the requests a banned buyer posted leave the board and return after', async () => {
  const b = user();
  db.prepare(`INSERT INTO phone_requests(buyer_id, brand, model, max_price, governorate, status, created_at, expires_at)
              VALUES(?, 'Apple', 'iPhone 15', 900000, 'Baghdad', 'open', ?, ?)`).run(b, now(), now() + 86400000);
  const board = async () => (await call('GET', '/phone-requests', undefined, null)).data.length;
  const pulse = async () => (await call('GET', '/phone-requests/pulse', undefined, null)).data.count_24h;
  assert.equal(await board(), 1);
  assert.equal(await pulse(), 1);
  await ban(b, true);
  assert.equal(await board(), 0);
  assert.equal(await pulse(), 0);
  await ban(b, false);
  assert.equal(await board(), 1);
});

test('the users list says who is banned, and the post page says why a post is hidden', async () => {
  const s = user(); const id = post(s);
  await ban(s, true);
  const u = (await call('GET', '/admin/users')).data.find((x) => x.id === s);
  assert.equal(u.suspended, true);
  assert.ok(u.suspended_at);
  const page = (await call('GET', `/admin/listings/${id}`)).data;
  assert.equal(page.listing.ban_hidden_status, 'active');
  assert.equal(page.seller.ban_hidden_listings, 1);
  assert.equal(page.seller.active_listings, 0);
});

test('every AI block reaches the operator app, named as a block, with the post to open', async () => {
  db.prepare("INSERT OR IGNORE INTO admins(id, username, password_hash, created_at) VALUES(1,'admin','x',?)").run(now());
  db.prepare(`INSERT INTO admin_devices(expo_push_token, admin_id, platform, muted_kinds, seen_at, created_at)
              VALUES('ExponentPushToken[test]', 1, 'android', '', ?, ?)`).run(now(), now());
  const reviews = () => pushes.filter((p) => p.data?.kind === 'listing.review');
  const bad = { verdict: 'defective', confidence: 'high', defects: [{ kind: 'cracked_screen', source: 'image', evidence: 'شرخ واضح' }] };
  const s = user();

  const fresh = post(s, 'removed', { hold: 1, state: 'checking' });
  applyInspectionResult(fresh, bad);
  await tick();
  assert.equal(reviews().length, 1);
  assert.match(reviews()[0].title, /الفحص حجب/);
  assert.equal(reviews()[0].data.listing_id, fresh);
  assert.equal(reviews()[0].data.inspection_id,
    db.prepare('SELECT id FROM listing_inspections WHERE listing_id=?').get(fresh).id);

  // A live post whose photos changed and now show a sure defect: taken down
  // on the spot, and until 30 Dec 2026 nobody was told.
  const live = post(s);
  applyInspectionResult(live, bad);
  await tick();
  assert.equal(row(live).status, 'removed');
  assert.equal(reviews().length, 2);
  assert.match(reviews()[1].title, /الفحص حذف/);
  assert.equal(reviews()[1].data.listing_id, live);

  applyInspectionResult(post(s, 'removed', { hold: 1, state: 'checking' }), { verdict: 'clean', confidence: 'high', defects: [] });
  await tick();
  assert.equal(reviews().length, 2, 'a clean device is not a block');
});

test('a device the receipt calls gone is forgotten; other failures only get logged', async () => {
  const add = (t) => db.prepare(`INSERT INTO admin_devices(expo_push_token, admin_id, platform, muted_kinds, seen_at, created_at)
    VALUES(?, 1, 'android', '', ?, ?)`).run(t, now(), now());
  add('ExponentPushToken[gone]'); add('ExponentPushToken[busy]');
  const errors = mock.method(console, 'error', () => {});
  await checkReceipts(new Map([['a', 'ExponentPushToken[gone]'], ['b', 'ExponentPushToken[busy]']]), {
    chunkPushNotificationReceiptIds: (ids) => [ids],
    getPushNotificationReceiptsAsync: async () => ({
      a: { status: 'error', details: { error: 'DeviceNotRegistered' } },
      b: { status: 'error', details: { error: 'MessageRateExceeded' } },
    }),
  });
  errors.mock.restore();
  const left = db.prepare('SELECT expo_push_token AS t FROM admin_devices').all().map((x) => x.t);
  assert.ok(!left.includes('ExponentPushToken[gone]'));
  assert.ok(left.includes('ExponentPushToken[busy]'));
  assert.equal(errors.mock.callCount(), 1);
});
