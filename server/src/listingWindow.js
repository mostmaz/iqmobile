// What a finished listing looks like to buyers: marked «منتهي» or «مباع» and
// placed after everything they can still buy, never gone (owner's call,
// 30 Dec 2026).
//
// The feed and the shop pages always asked for sold and expired rows, then
// dropped every row past its expires_at. An expired row is past it by
// definition, so with expiry switched on none of them was ever shown and a
// seller whose post ran out saw it vanish.
//
// Hidden shops are the exception: the price book and the store are
// catalogues, and a lapsed row there is an old price, not somebody's phone.

/**
 * How many listings a shop page carries. The app and the web page build their
 * brand filter from this one array, so a cap under a shop's real stock hides
 * whole brands. The price book holds about 440 devices.
 */
export const SHOP_PAGE_MAX = 1000;

const dot = (alias) => (alias ? `${alias}.` : '');

/**
 * SQL condition with one `?`, the current time.
 * @param alias   table alias of phone_listings, or '' for none
 * @param hidden  SQL for the seller's shop_hidden flag (a column or 0/1)
 */
export const stillShown = (alias, hidden) =>
  `(${dot(alias)}expires_at > ? OR (${dot(alias)}status IN ('sold','expired') AND ${hidden} = 0))`;

/** Leading ORDER BY key: finished listings after the ones on sale. */
export const finishedLast = (alias, now) =>
  `(${dot(alias)}status = 'expired' OR (${dot(alias)}status = 'sold' AND ${dot(alias)}expires_at <= ${Number(now)})) ASC`;
