// Everything the operator app needs to decide one report, and to open the
// post behind it — including posts that have no public page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'iqmobile-reportdetail-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.JWT_SECRET = 'test-secret';

const { default: express } = await import('express');
const { db } = await import('../src/db.js');
const { issueToken } = await import('../src/auth.js');
const { default: adminRoutes } = await import('../src/routes/admin/index.js');

const app = express();
app.use(express.json());
app.use('/admin', adminRoutes);
const server = http.createServer(app);
await new Promise((res) => server.listen(0, res));
const BASE = `http://127.0.0.1:${server.address().port}`;
const admin = issueToken({ id: 1, kind: 'admin', username: 'admin' });
const get = (p, token = admin) => fetch(BASE + p, {
  headers: token ? { authorization: `Bearer ${token}` } : {},
}).then(async (r) => ({ status: r.status, data: await r.json() }));

const NOW = Date.now();
const DAY = 86400000;
const POSTED = NOW - 5 * DAY;
for (const [id, name, phone] of [
  [10, 'Buyer', '07700000010'], [11, 'Seller', '07700000011'], [12, 'Stranger', '07700000012'],
]) {
  db.prepare(`INSERT INTO users(id, phone, password_hash, display_name, governorate, created_at)
              VALUES(?,?, 'x', ?, 'Baghdad', ?)`).run(id, phone, name, NOW - 30 * DAY);
}
const listing = (id, status, extra = {}) => db.prepare(`
  INSERT INTO phone_listings(id, seller_id, brand, model, condition, asking_price, governorate, status,
                             description, accessories_json, condition_details_json, review_hold,
                             created_at, updated_at, expires_at)
  VALUES(?, 11, 'Apple', 'iPhone 13', 'used', 400000, 'Baghdad', ?, 'نظيف', ?, ?, ?, ?, ?, ?)`)
  .run(id, status, extra.accessories ?? '["كفر"]', extra.details ?? '{"screen":"clean"}', extra.hold ?? 0,
    POSTED, NOW, NOW + 30 * DAY);
listing(5, 'active');
listing(6, 'removed', { hold: 1, accessories: 'broken json' });
db.prepare("INSERT INTO listing_images(listing_id, image_path, position, created_at) VALUES(5,'/uploads/b.jpg',1,?),(5,'/uploads/a.jpg',0,?)").run(NOW, NOW);
db.prepare(`INSERT INTO listing_inspections(listing_id, verdict, confidence, defects_json, status, created_at)
            VALUES(6, 'defective', 'high', '[{"kind":"cracked_back","evidence":"شرخ"}]', 'pending', ?)`).run(NOW);
db.prepare('INSERT INTO chats(id, listing_id, buyer_id, seller_id, created_at, last_message_at) VALUES(7, 5, 10, 11, ?, ?)').run(NOW, NOW);
for (let i = 1; i <= 6; i++) {
  db.prepare('INSERT INTO chat_messages(chat_id, sender_id, body, masked, created_at) VALUES(7, ?, ?, 0, ?)')
    .run(i % 2 ? 11 : 10, `m${i}`, NOW + i);
}
const report = (id, by, kind, target, reason, status = 'open') => db.prepare(`
  INSERT INTO reports(id, reporter_id, target_kind, target_id, reason, status, created_at) VALUES(?,?,?,?,?,?,?)`)
  .run(id, by, kind, target, reason, status, NOW + id);
report(1, 10, 'chat', 7, 'scam_attempt');
report(2, 10, 'chat', 7, 'inappropriate_chat');
report(3, 12, 'listing', 5, 'fake_listing', 'dismissed');
report(4, 11, 'chat', 7, 'other');       // the seller reports back
report(5, 12, 'chat', 7, 'other');       // someone outside the thread
report(6, 12, 'listing', 999, 'wrong_specs'); // post is gone

test('a chat report names the other side, with the thread and the post', async () => {
  const { status, data } = await get('/admin/reports/1');
  assert.equal(status, 200);
  assert.equal(data.report.reason, 'scam_attempt');
  assert.equal(data.accused.id, 11, 'the buyer reported, so the seller is accused');
  assert.equal(data.reporter.id, 10);
  assert.equal(data.accused.phone, '07700000011');
  assert.equal(data.chat.message_count, 6);
  assert.deepEqual(data.chat.last_messages.map((m) => m.body), ['m3', 'm4', 'm5', 'm6']);
  assert.equal(data.listing.id, 5);
  assert.equal(data.listing.created_at, POSTED);
});

test('reported by the seller, the buyer is the accused', async () => {
  assert.equal((await get('/admin/reports/4')).data.accused.id, 10);
});

test('a report from outside the thread accuses nobody', async () => {
  const { status, data } = await get('/admin/reports/5');
  assert.equal(status, 200);
  assert.equal(data.accused, null);
  assert.deepEqual(data.against, []);
});

test('other reports are split: same target, then the rest against that person', async () => {
  const { data } = await get('/admin/reports/1');
  assert.deepEqual(data.same_target.map((x) => x.id).sort(), [2, 4, 5]);
  assert.deepEqual(data.against.map((x) => x.id), [3], 'the post report, and nothing listed twice');
});

test('reports against someone count posts and chats, never their own', async () => {
  const { data } = await get('/admin/reports/1');
  // 1, 2, 5 on the chat and 3 on the post; 4 is the seller's own.
  assert.equal(data.accused.reports_against, 4);
  assert.equal(data.accused.reports_made, 1);
  assert.equal(data.accused.active_listings, 1, 'the held post is not live');
  assert.equal(data.accused.total_listings, 2);
});

test('a report on a post that is gone still opens', async () => {
  const { status, data } = await get('/admin/reports/6');
  assert.equal(status, 200);
  assert.equal(data.listing, null);
  assert.equal(data.accused, null);
  assert.equal(data.reporter.id, 12);
  assert.equal((await get('/admin/reports/12345')).status, 404);
});

test('the post opens whole: photos in order, answers parsed, seller, its reports', async () => {
  const { status, data } = await get('/admin/listings/5');
  assert.equal(status, 200);
  assert.deepEqual(data.images.map((i) => i.image_path), ['/uploads/a.jpg', '/uploads/b.jpg']);
  assert.deepEqual(data.listing.accessories, ['كفر']);
  assert.deepEqual(data.listing.condition_details, { screen: 'clean' });
  assert.equal(data.listing.created_at, POSTED);
  assert.equal(data.seller.id, 11);
  assert.equal(data.chat_count, 1);
  assert.deepEqual(data.reports.map((x) => x.id), [3]);
  assert.equal(data.inspection, null);
});

test('a held post opens too, with what the check saw', async () => {
  const { status, data } = await get('/admin/listings/6');
  assert.equal(status, 200);
  assert.equal(data.listing.review_hold, 1);
  assert.equal(data.inspection.defects[0].kind, 'cracked_back');
  assert.deepEqual(data.listing.accessories, [], 'unreadable JSON is empty, not a crash');
  assert.equal((await get('/admin/listings/999')).status, 404);
});

test('the fixed-word listing routes still win over the id route', async () => {
  assert.equal((await get('/admin/listings/by-phone?phone=07700000011')).data.count, 1);
  assert.ok(Array.isArray((await get('/admin/listings/name-review')).data.listings));
});

test('the queues carry the date of the post, not only of the row', async () => {
  const q = await get('/admin/inspection/queue?status=pending');
  assert.equal(q.data.find((x) => x.listing_id === 6).listing_created_at, POSTED);
  db.prepare("INSERT INTO device_suggestions(user_id, brand, model, device_type, listing_id, status, created_at) VALUES(11,'Apple','iPhone 13','phone',5,'pending',?)").run(NOW);
  const d = await get('/admin/device-suggestions?status=pending');
  assert.equal(d.data[0].listing_created_at, POSTED);
  const reports = await get('/admin/reports?status=open');
  assert.equal(reports.data.length, 5);
  assert.equal((await get('/admin/chats/7/messages')).data.listing.created_at, POSTED);
  assert.equal((await get('/admin/chats/7/messages')).data.reports.length, 4);
});

test('neither page opens without an admin token', async () => {
  const user = issueToken({ id: 10, kind: 'user' });
  for (const p of ['/admin/reports/1', '/admin/listings/5']) {
    assert.equal((await get(p, null)).status, 401);
    assert.ok([401, 403].includes((await get(p, user)).status));
  }
});

test.after(() => { server.close(); db.close(); });
