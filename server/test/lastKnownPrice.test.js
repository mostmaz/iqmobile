// The price book keeps devices no shop sells any more, marked as a last known
// price. That price must not pass for today's anywhere, and giving the device
// a new price takes the mark off.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iq-lastknown-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.JWT_SECRET = 'test-lastknown-secret';

const { default: express } = await import('express');
const { db } = await import('../src/db.js');
const { issueToken } = await import('../src/auth.js');
const { default: adminRoutes } = await import('../src/routes/admin/index.js');
const { default: shops } = await import('../src/routes/shops.js');
const { default: webShop } = await import('../src/routes/webShop.js');
const { default: webListing } = await import('../src/routes/webListing.js');
const { newPriceFor } = await import('../src/newPriceRef.js');
const { applyImport } = await import('../src/storeImport.js');

const app = express();
app.use(express.json());
app.use('/admin', adminRoutes);
app.use(shops);
app.use('/l', webListing);
app.use(webShop);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
after(async () => {
  await new Promise((r) => server.close(r));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const NOW = Date.now(); const DAY = 86400000;
db.prepare(`INSERT INTO users(id, phone, password_hash, display_name, governorate, seller_type, shop_name, shop_hidden, created_at)
            VALUES(1, '07700000001', 'x', 'Book', 'Baghdad', 'shop', 'Book', 1, ?), (2, '07700000002', 'x', 'S', 'Baghdad', 'individual', NULL, 0, ?)`).run(NOW, NOW);
let seq = 0;
const price = (model, amount, stale) => Number(db.prepare(
  `INSERT INTO phone_listings(seller_id, brand, model, storage, condition, asking_price, governorate, status, stale_since, created_at, updated_at, expires_at)
   VALUES(1, 'Apple', ?, '128GB', 'new', ?, 'Baghdad', 'active', ?, ?, ?, ?)`,
).run(model, amount, stale ? NOW - DAY : null, NOW + (seq += 1), NOW, NOW + 500 * DAY).lastInsertRowid);
const old = price('iPhone 13', 900000, true);
const today = price('iPhone 15', 1200000, false);
// Newer than the current one, so only the mark can put it last.
const oldNewer = price('iPhone 14', 1000000, true);
const used = (model) => ({ id: 99, seller_id: 2, brand: 'Apple', model, storage: '128GB', condition: 'used', asking_price: 500000 });
const page = async (p) => (await fetch(BASE + p)).text();
const staleOf = (id) => db.prepare('SELECT stale_since FROM phone_listings WHERE id=?').get(id).stale_since;

test('an old price is not quoted as what the phone costs new', () => {
  assert.equal(newPriceFor(used('iPhone 13')), null);
  assert.equal(newPriceFor(used('iPhone 15')).new_price, 1200000);
});

test('both web pages say so, and the shop page lists it after current prices', async () => {
  const shop = await page('/shop/1');
  assert.equal(shop.match(/<span class="badge exp">آخر سعر معروف/g).length, 2);
  assert.ok(shop.indexOf(`/l/${today}"`) < shop.indexOf(`/l/${oldNewer}"`));
  assert.match(await page(`/l/${old}`), /<span class="sold"[^>]*>آخر سعر معروف/);
  assert.doesNotMatch(await page(`/l/${today}`), /آخر سعر معروف/);
  const api = JSON.parse(await page('/shops/1')).listings;
  assert.equal(api[0].id, today);
  assert.ok(api.find((l) => l.id === old).stale_since, 'the app draws its badge from this');
});

test('a new price takes the mark off; other edits leave it', async () => {
  const edit = (id, body) => fetch(`${BASE}/admin/listings/${id}`, {
    method: 'PATCH', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${issueToken({ id: 1, kind: 'admin', username: 'admin' })}`, 'content-type': 'application/json' },
  });
  assert.equal((await edit(old, { model: 'iPhone 13' })).status, 200);
  assert.ok(staleOf(old));
  assert.equal((await edit(old, { asking_price: 850000 })).status, 200);
  assert.equal(staleOf(old), null);
  assert.equal(newPriceFor(used('iPhone 13')).new_price, 850000);

  applyImport([{ action: 'update_price', ids: [oldNewer], price: 950000 }], 1);
  assert.equal(staleOf(oldNewer), null);
});
