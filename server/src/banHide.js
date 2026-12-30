// A banned account's posts leave the market with it (owner's call, 30 Dec
// 2026: until then a ban only stopped the account from using the app, and
// its listings stayed up with a phone number on them).
//
// Same trick as drafts and held listings: status='removed' is invisible to
// every public query already. `ban_hidden_status` remembers what the listing
// was, which is what separates "hidden with its owner" from "deleted", and
// what lifting the ban puts back. Anything that deletes a listing on purpose
// has to clear it (forgetBanHide), or the next unban would resurrect it.
import { db, now } from './db.js';
import { BANNED } from './notBanned.js';

// Every status a buyer can see. Sold and expired count: the feed and the shop
// pages show both, marked.
const VISIBLE = "('active','reserved','sold','expired')";

/** Ban: take the account's visible listings down. Returns how many. */
export function hideListingsOf(userId, t = now()) {
  return db.prepare(
    `UPDATE phone_listings SET ban_hidden_status=status, status='removed', updated_at=?
      WHERE seller_id=? AND status IN ${VISIBLE}`,
  ).run(t, userId).changes;
}

/** Ban lifted: put back exactly what the ban took down. Returns how many. */
export function restoreListingsOf(userId, t = now()) {
  return db.prepare(
    `UPDATE phone_listings SET status=ban_hidden_status, ban_hidden_status=NULL, updated_at=?
      WHERE seller_id=? AND status='removed' AND ban_hidden_status IS NOT NULL`,
  ).run(t, userId).changes;
}

/**
 * Call after anything that may have made a listing visible. If its seller is
 * banned it goes straight back into hiding, to appear when the ban is lifted.
 * Returns true when it did.
 */
export function rehideIfBanned(listingId, t = now()) {
  return db.prepare(
    `UPDATE phone_listings SET ban_hidden_status=status, status='removed', updated_at=?
      WHERE id=? AND status IN ${VISIBLE} AND seller_id IN ${BANNED}`,
  ).run(t, listingId).changes > 0;
}

/** The listing was deleted or sold on purpose: an unban must not revive it. */
export function forgetBanHide(listingId) {
  db.prepare('UPDATE phone_listings SET ban_hidden_status=NULL WHERE id=? AND ban_hidden_status IS NOT NULL').run(listingId);
}
