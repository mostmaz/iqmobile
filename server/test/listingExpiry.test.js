// A post whose time ran out is shown as expired, after everything still on
// sale, and nothing deletes it. It used to disappear from the feed, the shop
// page and its own link the moment it expired.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iq-expiry-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.JWT_SECRET = 'test-expiry-secret';

const { default: express } = await import('express');
const { db, setSettingValue } = await import('../src/db.js');
const { issueToken } = await import('../src/auth.js');
const { default: listings } = await import('../src/routes/listings.js');
const { default: shops } = await import('../src/routes/shops.js');
const { default: webShop } = await import('../src/routes/webShop.js');
const { default: webListing } = await import('../src/routes/webListing.js');
const { tick } = await import('../src/expirer.js');
const { ttlMsFor } = await import('../src/listingTtl.js');
const { applyImport } = await import('../src/storeImport.js');

const app = express();
app.use(express.json());
app.use('/listings', listings);
app.use(shops);
app.use('/l', webListing);
app.use(webShop);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const BASE = `http://127.0.0.1:${server.address().port}`;
const get = async (p, token) => {
  const r = await fetch(BASE + p, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await r.text();
  let data = text; try { data = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, data };
};

const DAY = 86400000;
const NOW = Date.now();
setSettingValue('listings_never_expire', '0');
setSettingValue('listing_ttl_days', 30);

const user = (id, extra = {}) => db.prepare(
  `INSERT INTO users(id, phone, password_hash, display_name, governorate, seller_type, shop_name, shop_hidden, created_at)
   VALUES(?, ?, 'x', ?, 'Baghdad', ?, ?, ?, ?)`,
).run(id, `0770000${id}`, `U${id}`, extra.type || 'individual', extra.type ? `Shop ${id}` : null, extra.hidden || 0, NOW);
user(1001); user(1002, { type: 'shop' }); user(1003, { type: 'shop', hidden: 1 });

let seq = 0;
const post = (seller, status, ageDays, extra = {}) => {
  const created = NOW - ageDays * DAY - (seq += 1);
  return Number(db.prepare(
    `INSERT INTO phone_listings(seller_id, brand, model, condition, asking_price, governorate, status,
                                contact_phone, stale_since, featured_until, boosted_at, bumped_at,
                                created_at, updated_at, expires_at)
     VALUES(?, 'Apple', ?, 'used', 400000, 'Baghdad', ?, '07700000999', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(seller, extra.model || 'iPhone 13', status, extra.stale || null, extra.featured || null,
    extra.featured ? NOW : null, extra.bumped || null, created, created, extra.expires ?? created + 30 * DAY).lastInsertRowid);
};
const status = (id) => db.prepare('SELECT status FROM phone_listings WHERE id=?').get(id).status;
const ids = (rows) => rows.map((x) => x.id);

const fresh = post(1001, 'active', 1);
const day29 = post(1001, 'active', 29);
const day31 = post(1001, 'active', 31);
const reserved31 = post(1001, 'reserved', 31);
const soldOld = post(1001, 'sold', 50);
// Expired, yet bumped yesterday: still belongs below what can be bought.
const bumpedOld = post(1001, 'expired', 40, { bumped: NOW - DAY });
const deleted = post(1001, 'removed', 5);

test('a post stays on sale for 30 days, then expires instead of disappearing', async () => {
  tick();
  assert.equal(status(day29), 'active');
  assert.equal(status(day31), 'expired');
  assert.equal(status(reserved31), 'expired');
  const feed = (await get('/listings')).data;
  assert.deepEqual(ids(feed).slice(0, 2), [fresh, day29], 'what is on sale leads');
  assert.deepEqual(new Set(ids(feed)), new Set([fresh, day29, day31, reserved31, soldOld, bumpedOld]));
  assert.ok(!ids(feed).includes(deleted), 'deleted is still deleted');
  assert.equal(feed.find((l) => l.id === day31).status, 'expired');
});

test('views that promise something to buy leave expired posts out', async () => {
  for (const q of ['?available_only=1', '?sort=price_asc', '?sort=viewed']) {
    assert.deepEqual(new Set(ids((await get(`/listings${q}`)).data)), new Set([fresh, day29]), q);
  }
});

test('paging walks through live and expired posts once each', async () => {
  const seen = [];
  for (let offset = 0; offset < 8; offset += 2) seen.push(...ids((await get(`/listings?limit=2&offset=${offset}`)).data));
  assert.equal(seen.length, 6);
  assert.equal(new Set(seen).size, 6);
});

test('search finds an expired post, but does not count it as supply', async () => {
  const old = post(1001, 'expired', 60, { model: 'Nokia 3310' });
  assert.deepEqual(ids((await get('/listings?q=nokia%203310')).data), [old]);
  const logged = db.prepare("SELECT result_count FROM events WHERE type='search' ORDER BY id DESC LIMIT 1").get();
  assert.equal(logged.result_count, 0);
});

test('an expired post cannot take a featured slot', async () => {
  const old = post(1001, 'expired', 45, { featured: NOW + DAY, model: 'Pixel 7' });
  const feed = (await get('/listings')).data;
  assert.equal(feed[0].id, fresh);
  assert.ok(ids(feed).indexOf(old) > ids(feed).indexOf(day29));
});

test('its page opens without the seller\'s number, and the seller can renew it for 30 days', async () => {
  const page = await get(`/listings/${day31}`);
  assert.equal(page.status, 200);
  assert.equal(page.data.status, 'expired');
  assert.ok(!page.data.contact_phone);
  const r = await fetch(`${BASE}/listings/${day31}/renew`, {
    method: 'POST', headers: { authorization: `Bearer ${issueToken({ id: 1001 })}` },
  });
  const renewed = await r.json();
  assert.equal(renewed.status, 'active');
  assert.ok(Math.abs(renewed.expires_at - (Date.now() + 30 * DAY)) < 60000);
});

test('a shared link to an expired post opens and says so', async () => {
  const { status: code, data } = await get(`/l/${bumpedOld}`);
  assert.equal(code, 200);
  assert.match(data, /منتهي/);
  assert.match(data, /noindex/);
  assert.match(data, /OutOfStock/);
  assert.notEqual((await get(`/l/${deleted}`)).status, 200);
});

test('a shop page keeps expired posts after its stock; the price book does not', async () => {
  const old = post(1002, 'expired', 60); const live = post(1002, 'active', 2);
  assert.deepEqual(ids((await get('/shops/1002')).data.listings), [live, old]);
  const web = (await get('/shop/1002')).data;
  assert.ok(web.indexOf(`/l/${live}"`) > 0 && web.indexOf(`/l/${live}"`) < web.indexOf(`/l/${old}"`));

  const oldPrice = post(1003, 'expired', 60); const price = post(1003, 'active', 2);
  assert.deepEqual(ids((await get('/shops/1003')).data.listings), [price]);
  assert.ok(!ids((await get('/listings?q=iphone%2013')).data).includes(oldPrice));
});

test('the price book and the store run a year and a half, everyone else 30 days', () => {
  assert.equal(ttlMsFor(1001), 30 * DAY);
  assert.equal(ttlMsFor(1002), 30 * DAY, 'an ordinary shop');
  assert.equal(ttlMsFor(1003), 548 * DAY);
  setSettingValue('listing_ttl_days', 12);
  assert.equal(ttlMsFor(1001), 12 * DAY);
  assert.equal(ttlMsFor(1003), 548 * DAY, 'the posts setting does not touch the catalogues');
  setSettingValue('listing_ttl_days', 30);
});

test('renewing a catalogue item gives it the catalogue time', async () => {
  const id = post(1003, 'expired', 60);
  const r = await fetch(`${BASE}/listings/${id}/renew`, {
    method: 'POST', headers: { authorization: `Bearer ${issueToken({ id: 1003 })}` },
  });
  assert.ok(Math.abs((await r.json()).expires_at - (Date.now() + 548 * DAY)) < 60000);
});

test('a price sheet imported into a catalogue creates items with the catalogue time', () => {
  applyImport([{ line: 2, brand: 'Apple', model: 'iPhone 17', storage: null, color: null, price: 900000,
    preorder: false, condition: 'new', note: null, action: 'create', ids: [] }], 1003);
  const made = db.prepare("SELECT created_at, expires_at FROM phone_listings WHERE seller_id=1003 AND model='iPhone 17'").get();
  assert.equal(made.expires_at - made.created_at, 548 * DAY);
});

test('a shop page carries the whole price book, not the first 300', async () => {
  user(1004, { type: 'shop', hidden: 1 });
  post(1004, 'expired', 90);
  db.transaction(() => { for (let i = 0; i < 450; i++) post(1004, 'active', 2, { model: `Model ${i}` }); })();
  assert.equal((await get('/shops/1004')).data.listings.length, 450);
  const web = (await get('/shop/1004')).data;
  assert.equal(web.match(/class="card"/g).length, 450);
  assert.match(web, /450 إعلان/, 'the count is what the page shows, without lapsed prices');
});

test('a price nobody has quoted for half a year expires, it is not deleted', () => {
  const id = post(1003, 'active', 200, { stale: NOW - 183 * DAY, expires: NOW + 100 * DAY });
  tick();
  assert.equal(status(id), 'expired');
});
