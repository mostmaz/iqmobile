// How long a listing runs. One rule for every place that creates, renews or
// publishes one; it used to be written out nine times.
//
// People's posts: listing_ttl_days (30). The two hidden shops, the price book
// and our own store, are catalogues rather than somebody's phone, and theirs
// stay a year and a half (owner's call, 31 Dec 2026): catalogue_ttl_days.
import { db, getSetting } from './db.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const days = (key, fallback) => Number(getSetting(key)) || fallback;

/** Milliseconds a listing of this seller runs for. */
export function ttlMsFor(sellerId) {
  const catalogue = db.prepare('SELECT 1 FROM users WHERE id=? AND shop_hidden=1').get(sellerId);
  return (catalogue ? days('catalogue_ttl_days', 548) : days('listing_ttl_days', 30)) * DAY_MS;
}
