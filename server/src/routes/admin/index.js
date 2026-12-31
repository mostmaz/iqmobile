import { houseShopId } from '../../storefrontCard.js';
import { retentionExperimentReport } from '../../retentionPolicy.js';
import { searchQuality } from '../../searchQuality.js';
import { listingContactAnalytics } from '../../listingContactAnalytics.js';
import { growthAnalytics } from '../../growthAnalytics.js';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { db, now, getSetting, setSettingValue } from '../../db.js';
import { parseShopPhones, sanitizeUrl, shopImages } from '../shops.js';
import { issueToken, requireAdmin } from '../../auth.js';
import { registerStoreRoutes } from './store.js';
import { applyStatusToStock, restoreStockForOrder } from '../../stock.js';
import { ORDER_STATUSES, ORDER_NEXT } from '../../orderFlow.js';
import { audit } from '../../auditLog.js';
import { resolveListingName, resetCatalogCache } from '../../listingNameNormalize.js';
import {
  parseGsmParts, partsFromHtml, fetchGsmPage, gsmPagePath, upsertSpecSheet, mapModelToSpec, devicesMissingSpecs,
} from '../../deviceSpecsWrite.js';
import { pushTo } from '../../push.js';
import { pushToAdmins, ADMIN_PUSH_KINDS } from '../../adminPush.js';
import { ttlMsFor } from '../../listingTtl.js';
import { forgetBanHide, hideListingsOf, rehideIfBanned, restoreListingsOf } from '../../banHide.js';
import { Expo } from 'expo-server-sdk';
import { authLimiter } from '../../limits.js';
import { getBrandsWithCounts, invalidateBrandsCache, isBrand, brandNames } from '../../brands.js';
import { normalizeGovernorate } from '../../governorates.js';
import { parseCsvRow, detectBrand } from '../../importParse.js';
import { bufferConfigured, bufferChannels, publishToChannels } from '../../buffer.js';
import { composeShareImage, facebookCaption } from '../../social.js';
import { notify, notifyShopReview, hasNotified, versionAtLeast } from '../../notify.js';
import { tierFor } from '../../featureTiers.js';
import { applyFeature } from '../../featuring.js';
import { post as walletPost } from '../../wallet.js';
import { arabicNormalizeSql, expandQuery } from '../../searchNormalize.js';
import { alertOnPriceChange } from '../priceWatches.js';
import {
  inspectionConfigured, inspectionEnabled, inspectListingAsync, resolveInspection,
  MODEL as inspectionModel, keyEnvFor as inspectionKeyEnv,
  isValidModelId as isValidInspectionModel, MODEL_CATALOG as inspectionCatalog,
  DEFAULT_MODEL as inspectionDefaultModel, testConnection as testInspectionConnection,
  apiKeyFor as inspectionApiKey, apiKeySourceFor as inspectionKeySource,
} from '../../listingInspect.js';
import { norm as modelNorm } from '../savedSearches.js';
import { listingsAnsweringRequest } from '../../requestMatch.js';
import {
  REQUEST_COLS, decorateRequests, requestOverview, requestSummary,
} from '../../requestInsights.js';
import { panelInviteMessage, panelInvitePayload, sendPanelInvite, PANEL_URL } from '../../shopPanelInvite.js';
import {
  advanceSticker, decideStickerProof, stickerPageUrl, activeListingCount, stickerScans,
  STICKER_STATUSES, REWARD_DAYS, REWARD_MIN_LISTINGS,
} from '../../shopSticker.js';
import { pendingNudges, withinSendingHours, nudgeOutcomes } from '../../chatNudge.js';
import { sendWhatsApp, utilityProvider } from '../../whatsapp.js';
import { startBot, botQr, botStatus, unlinkBot, botLoggedOut } from '../../whatsappBot.js';

// Iraqi phone normaliser — duplicated from routes/listings.js so the
// admin quick-add accepts the same input shapes (+964, 00964, with
// spaces/dashes, etc.) and persists the canonical 0XXXXXXXXXX form.
// Kept local rather than exported to avoid cross-router coupling.
function normalizeIraqiPhone(input) {
  if (!input) return null;
  let d = String(input).replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('00964')) d = d.slice(5);
  else if (d.startsWith('964')) d = d.slice(3);
  if (!d.startsWith('0')) d = '0' + d;
  if (d.length < 10 || d.length > 12) return null;
  return d;
}

const r = Router();

// In-memory multer for the Import upload — the CSV is parsed inline,
// rows go straight into import_jobs as JSON. Cap at 5 MB; a single CSV
// of 1000+ FB posts is typically well under 1 MB.
const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Disk multer for the per-job image upload. Same hygiene as
// routes/chats.js + routes/listings.js — block SVG-renamed-to-jpeg
// and any extension/MIME we don't recognise (stored-XSS class
// vulnerability if the mobile <Image> ever falls back to a webview).
const UPLOADS = path.resolve('./uploads');
fs.mkdirSync(UPLOADS, { recursive: true });
// Total photos a listing may hold. Must stay in sync with MAX_IMAGES in
// routes/listings.js — the mobile gallery and the seller-facing upload
// endpoint both assume the same ceiling.
const MAX_LISTING_IMAGES = 10;
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
function pickSafeExt(originalname, mimetype) {
  const ext = (path.extname(originalname || '') || '').toLowerCase();
  if (ALLOWED_IMAGE_EXT.has(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  if (mimetype === 'image/png') return '.png';
  if (mimetype === 'image/webp') return '.webp';
  return '.jpg';
}
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS),
    filename: (_req, file, cb) => {
      // Same filename shape as the Samsung seed staging
      // (`lst_<16hex>.<ext>`) so all listing-image files share a
      // recognisable prefix.
      const ext = pickSafeExt(file.originalname, file.mimetype);
      cb(null, 'lst_' + crypto.randomBytes(12).toString('hex') + ext);
    },
  }),
  // 5 MB × 10 files per request matches what the mobile create-listing
  // flow caps at. We expect the admin to drop 1-5 images per FB post.
  limits: { fileSize: 5 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME.has(file.mimetype)) return cb(new Error('not_image'));
    const ext = (path.extname(file.originalname || '') || '').toLowerCase();
    if (ext && !ALLOWED_IMAGE_EXT.has(ext)) return cb(new Error('not_image'));
    cb(null, true);
  },
});

// Admin login uses the same rate limit as user login — five attempts per
// minute. A leaked admin username without this would be brute-forceable
// in seconds.
r.post('/auth/login', authLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing_fields' });
  const row = db.prepare('SELECT * FROM admins WHERE username=?').get(username);
  if (!row || !bcrypt.compareSync(password, row.password_hash))
    return res.status(401).json({ error: 'bad_credentials' });
  const token = issueToken({ id: row.id, kind: 'admin', username: row.username });
  res.json({ token, admin: { id: row.id, username: row.username } });
});

// Cheap token check. The operator app calls this on cold start: a stored
// token can be expired or revoked, and without verifying it the app opens
// onto a shell of screens that each 401 separately.
r.get('/me', requireAdmin, (req, res) => {
  res.json({ admin: { id: req.admin.id, username: req.admin.username } });
});

// ─── Operator app: device registration ───────────────────────────────
//
// The app posts its Expo token after login and on every cold start (the
// token can rotate). Upsert on the TOKEN, so signing in as a different admin
// on the same handset moves the row instead of leaving a stale one that
// would keep buzzing for someone who logged out.
r.post('/devices', requireAdmin, (req, res) => {
  const token = String(req.body?.expo_push_token || '').trim();
  if (!Expo.isExpoPushToken(token)) return res.status(400).json({ error: 'bad_token' });
  const platform = ['ios', 'android'].includes(req.body?.platform) ? req.body.platform : null;
  const ts = now();
  db.prepare(
    `INSERT INTO admin_devices(expo_push_token, admin_id, platform, created_at, seen_at)
     VALUES(?,?,?,?,?)
     ON CONFLICT(expo_push_token) DO UPDATE SET
       admin_id=excluded.admin_id, platform=excluded.platform, seen_at=excluded.seen_at`,
  ).run(token, req.admin.id, platform, ts, ts);
  const row = db.prepare(
    'SELECT muted_kinds FROM admin_devices WHERE expo_push_token=?',
  ).get(token);
  res.json({ ok: true, muted_kinds: String(row?.muted_kinds || '').split(',').filter(Boolean) });
});

// Sign-out, and the "stop buzzing me" switch. Deleting on logout matters:
// the operator app is the only thing that can tell us the device is done.
r.delete('/devices', requireAdmin, (req, res) => {
  const token = String(req.body?.expo_push_token || req.query?.expo_push_token || '').trim();
  if (!token) return res.status(400).json({ error: 'bad_token' });
  db.prepare('DELETE FROM admin_devices WHERE expo_push_token=?').run(token);
  res.json({ ok: true });
});

// Per-device mute list, so a second device can stay quiet without silencing
// the phone in your pocket.
r.patch('/devices/prefs', requireAdmin, (req, res) => {
  const token = String(req.body?.expo_push_token || '').trim();
  if (!token) return res.status(400).json({ error: 'bad_token' });
  const raw = Array.isArray(req.body?.muted_kinds) ? req.body.muted_kinds : [];
  const muted = raw.filter((k) => ADMIN_PUSH_KINDS.includes(k));
  const info = db.prepare(
    'UPDATE admin_devices SET muted_kinds=?, seen_at=? WHERE expo_push_token=?',
  ).run(muted.join(','), now(), token);
  if (!info.changes) return res.status(404).json({ error: 'not_registered' });
  res.json({ ok: true, muted_kinds: muted });
});

// ─── settings ────────────────────────────────────────────────────────
r.get('/settings', requireAdmin, (_req, res) => {
  res.json({
    listing_ttl_days: Number(getSetting('listing_ttl_days')) || 30,
    reserve_on_confirm: getSetting('reserve_on_confirm') === '1',
    // Default on when unset. Toggle off to re-cap shops at the 8/min limit.
    shops_unlimited_listings: getSetting('shops_unlimited_listings') !== '0',
    // Default on: show every listing regardless of TTL (nothing expires).
    listings_never_expire: getSetting('listings_never_expire') !== '0',

    // Update floor. '0' = nothing enforced.
    min_supported_version: getSetting('min_supported_version') || '0',
    nag_below_version: getSetting('nag_below_version') || '0',

    // Home overlay.
    overlay_enabled: getSetting('overlay_enabled') === '1',
    overlay_title: getSetting('overlay_title') || '',
    overlay_body: getSetting('overlay_body') || '',
    overlay_image: getSetting('overlay_image') || '',
    overlay_cta_label: getSetting('overlay_cta_label') || '',
    overlay_cta_url: getSetting('overlay_cta_url') || '',
    overlay_version: getSetting('overlay_version') || '1',
    overlay_frequency: getSetting('overlay_frequency') || 'once',

    // Rewarded-ad boost. Off until an operator turns it on AND has pasted
    // the AdMob unit IDs; empty IDs make the app watch Google's test ads,
    // which are safe but are not revenue.
    rewarded_boost_enabled: getSetting('rewarded_boost_enabled') === '1',
    rewarded_boost_max_per_24h: Number(getSetting('rewarded_boost_max_per_24h')) || 2,
    rewarded_boost_min_interval_hours: Number(getSetting('rewarded_boost_min_interval_hours')) || 4,
    rewarded_boost_highlight_hours: Number(getSetting('rewarded_boost_highlight_hours')) || 4,
    rewarded_boost_top_threshold: Number(getSetting('rewarded_boost_top_threshold')) || 20,
    admob_rewarded_unit_android: getSetting('admob_rewarded_unit_android') || '',
    admob_rewarded_unit_ios: getSetting('admob_rewarded_unit_ios') || '',

    // The unanswered-chat WhatsApp, and how hard each platform insists on
    // notification permission.
    chat_nudge_enabled: getSetting('chat_nudge_enabled') === '1',
    chat_nudge_dry_run: getSetting('chat_nudge_dry_run') !== '0',
    chat_nudge_per_run: Number(getSetting('chat_nudge_per_run')) || 1,
    chat_nudge_daily_cap: Number(getSetting('chat_nudge_daily_cap')) || 200,
    chat_nudge_only_no_push: getSetting('chat_nudge_only_no_push') !== '0',
    push_gate_android: getSetting('push_gate_android') || 'hard',
    push_gate_ios: getSetting('push_gate_ios') || 'soft',
  });
});

r.patch('/settings', requireAdmin, (req, res) => {
  const { listing_ttl_days, reserve_on_confirm, shops_unlimited_listings, listings_never_expire } = req.body || {};
  if (listing_ttl_days != null) {
    const n = Number(listing_ttl_days);
    if (!Number.isFinite(n) || n <= 0) return res.status(400).json({ error: 'bad_ttl' });
    setSettingValue('listing_ttl_days', n);
  }
  if (reserve_on_confirm != null) {
    setSettingValue('reserve_on_confirm', reserve_on_confirm ? '1' : '0');
  }
  if (shops_unlimited_listings != null) {
    setSettingValue('shops_unlimited_listings', shops_unlimited_listings ? '1' : '0');
  }
  if (listings_never_expire != null) {
    setSettingValue('listings_never_expire', listings_never_expire ? '1' : '0');
  }
  // The nudge. dry_run is deliberately independent of enabled: turning the
  // sweep on only starts it PICKING rows; it does not start it sending.
  if (req.body?.chat_nudge_enabled != null) {
    setSettingValue('chat_nudge_enabled', req.body.chat_nudge_enabled ? '1' : '0');
  }
  if (req.body?.chat_nudge_dry_run != null) {
    setSettingValue('chat_nudge_dry_run', req.body.chat_nudge_dry_run ? '1' : '0');
  }
  if (req.body?.chat_nudge_only_no_push != null) {
    setSettingValue('chat_nudge_only_no_push', req.body.chat_nudge_only_no_push ? '1' : '0');
  }
  for (const key of ['chat_nudge_per_run', 'chat_nudge_daily_cap']) {
    if (req.body?.[key] != null) {
      const n = Number(req.body[key]);
      if (!Number.isFinite(n) || n < 1) return res.status(400).json({ error: `bad_${key}` });
      setSettingValue(key, String(Math.floor(n)));
    }
  }
  for (const key of ['push_gate_android', 'push_gate_ios']) {
    if (req.body?.[key] != null) {
      if (!['hard', 'soft', 'off'].includes(req.body[key])) return res.status(400).json({ error: `bad_${key}` });
      setSettingValue(key, req.body[key]);
    }
  }

  // AI listing inspection. Auto-reject is deliberately independent: turning
  // inspection on only starts flagging, never removing.
  if (req.body?.listing_inspection_enabled != null) {
    setSettingValue('listing_inspection_enabled', req.body.listing_inspection_enabled ? '1' : '0');
  }
  if (req.body?.listing_inspection_decide != null) {
    setSettingValue('listing_inspection_decide', req.body.listing_inspection_decide ? '1' : '0');
  }
  // Vendor API keys pasted into the dashboard. Stored as-is; an empty
  // string removes one. A key in .env still wins over these. Never echoed
  // back — the status route reports presence and the last four characters.
  for (const vendor of ['openai', 'anthropic']) {
    const field = `listing_inspection_key_${vendor}`;
    if (req.body?.[field] == null) continue;
    const key = String(req.body[field]).trim();
    if (key.length > 400 || /\s/.test(key)) return res.status(400).json({ error: 'bad_key' });
    setSettingValue(field, key);
  }
  // The judging model. Empty string = back to the .env / built-in default.
  // Only ids with a vendor prefix we can route are stored; a typo here would
  // otherwise turn every inspection into an error row.
  if (req.body?.listing_inspection_model != null) {
    const id = String(req.body.listing_inspection_model).trim();
    if (id && !isValidInspectionModel(id)) return res.status(400).json({ error: 'bad_model' });
    setSettingValue('listing_inspection_model', id);
  }
  // Update floor + home overlay. Free-text so the operator controls copy,
  // link and image without a deploy; stored verbatim and escaped at render.
  for (const k of [
    'min_supported_version', 'nag_below_version',
    'overlay_title', 'overlay_body', 'overlay_image',
    'overlay_cta_label', 'overlay_cta_url', 'overlay_version', 'overlay_frequency',
  ]) {
    if (req.body?.[k] != null) setSettingValue(k, String(req.body[k]).slice(0, 500));
  }
  if (req.body?.overlay_enabled != null) {
    setSettingValue('overlay_enabled', req.body.overlay_enabled ? '1' : '0');
  }
  // Rewarded boost. Numbers are floored at 1 rather than rejected: an
  // operator who types 0 into "boosts per day" means "off", and the switch
  // beside it is where they should say so.
  for (const [k, min, max] of [
    ['rewarded_boost_max_per_24h', 1, 20],
    ['rewarded_boost_min_interval_hours', 0, 24],
    ['rewarded_boost_highlight_hours', 1, 48],
    ['rewarded_boost_top_threshold', 0, 500],
  ]) {
    if (req.body?.[k] != null) {
      const n = Math.round(Number(req.body[k]));
      if (!Number.isFinite(n) || n < min || n > max) return res.status(400).json({ error: `bad_${k}` });
      setSettingValue(k, n);
    }
  }
  for (const k of ['admob_rewarded_unit_android', 'admob_rewarded_unit_ios']) {
    if (req.body?.[k] != null) setSettingValue(k, String(req.body[k]).trim().slice(0, 120));
  }
  if (req.body?.rewarded_boost_enabled != null) {
    setSettingValue('rewarded_boost_enabled', req.body.rewarded_boost_enabled ? '1' : '0');
  }
  res.json({ ok: true });
});

// ─── users ────────────────────────────────────────────────────────────
r.get('/users', requireAdmin, (req, res) => {
  // Cap q to 64 chars before LIKE-wrapping. Without a cap, a 10KB q
  // gets concatenated into the SQL bind and travels to better-sqlite3
  // for every comparison — pointless work that a typo or fuzz call
  // can trigger.
  const q = req.query.q ? String(req.query.q).slice(0, 64) : '';
  let sql = 'SELECT id, phone, display_name, governorate, city, rating_avg, rating_count, verified, suspended_at, created_at FROM users';
  const params = [];
  if (q) {
    sql += ' WHERE phone LIKE ? OR display_name LIKE ?';
    const like = '%' + q + '%';
    params.push(like, like);
  }
  sql += ' ORDER BY created_at DESC LIMIT 200';
  const rows = db.prepare(sql).all(...params).map((u) => ({
    ...u, verified: !!u.verified,
    // The dashboard reads suspended_at, the operator app reads `suspended`.
    // Neither was sent until 30 Dec 2026, so both always offered to ban and
    // a ban could not be lifted from the users list.
    suspended: !!u.suspended_at,
  }));
  res.json(rows);
});

r.patch('/users/:id(\\d+)/verify', requireAdmin, (req, res) => {
  const verified = req.body?.verified ? 1 : 0;
  const r2 = db.prepare('UPDATE users SET verified=? WHERE id=?').run(verified, req.params.id);
  if (r2.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

// ─── listings ─────────────────────────────────────────────────────────
r.get('/listings', requireAdmin, (req, res) => {
  const { status } = req.query;
  const q = String(req.query.q || '').trim().slice(0, 60);

  const conds = [];
  const params = [];
  if (status) { conds.push('l.status=?'); params.push(status); }
  // Scope to one seller — how the storefront page loads just its own stock
  // instead of paging through the whole marketplace.
  const sellerId = Number(req.query.seller_id);
  if (Number.isInteger(sellerId) && sellerId > 0) { conds.push('l.seller_id=?'); params.push(sellerId); }

  // Search across the things an operator actually has to hand: a listing id
  // from a report, a phone number from a complaint, or a device name. Run in
  // SQL rather than filtering the loaded page — the list is capped at 200 of
  // ~700 listings, so client-side filtering could never reach an older one,
  // which is exactly when someone needs to find it.
  if (q) {
    const like = `%${q}%`;
    // A bare number is almost always a listing id being looked up; still
    // OR it against the text columns so "13" also finds "iPhone 13".
    const idMatch = /^\d+$/.test(q) ? 'l.id = ? OR ' : '';
    conds.push(`(${idMatch}l.brand LIKE ? OR l.model LIKE ? OR l.description LIKE ?
                 OR u.display_name LIKE ? OR u.phone LIKE ?
                 OR ${arabicNormalizeSql('l.model')} LIKE ?)`);
    if (idMatch) params.push(Number(q));
    params.push(like, like, like, like, like);
    // Arabic-normalised copy of the query, matched against the identically
    // normalised model column, so "ايفون" finds a model stored "أيفون".
    const norm = (expandQuery(q).pop() || q).toLowerCase().replace(/\s+/g, '');
    params.push(`%${norm}%`);
  }

  const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
  // Cover photo + photo count come along on the list itself. The moderator
  // console renders a thumbnail per card, and fetching /listings/:id/images
  // for each of 200 rows would be 200 extra round-trips over mobile data.
  const sql = `
    SELECT l.*, u.display_name AS seller_name, u.phone AS seller_phone,
           (SELECT image_path FROM listing_images
             WHERE listing_id = l.id ORDER BY position ASC, id ASC LIMIT 1) AS cover_image,
           (SELECT COUNT(*) FROM listing_images WHERE listing_id = l.id) AS image_count,
           (SELECT cost_price FROM listing_costs WHERE listing_id = l.id) AS cost_price
    FROM phone_listings l JOIN users u ON u.id = l.seller_id${where}
    ORDER BY l.created_at DESC LIMIT ? OFFSET ?`;
  // Paged, because the operator app browses this list rather than only
  // searching it. Same response shape as before — a bare array — so the
  // dashboard and every existing caller keep working; page callers just
  // pass offset and keep going until a short page comes back.
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 200);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  res.json(db.prepare(sql).all(...params, limit, offset));
});

// Quick-add: create a listing from the admin dashboard. Find-or-create
// the seller user keyed on phone (same logic as the import-approve
// handler below) so the operator can type a phone + brand + model +
// price and have the listing live in one POST. Used by the "Quick Add"
// form on the admin Listings page.
r.post('/listings', requireAdmin, (req, res) => {
  const phone = normalizeIraqiPhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'bad_phone' });

  const brand = String(req.body?.brand || '').trim();
  const model = String(req.body?.model || '').trim().slice(0, 80);
  const askingPrice = Number(req.body?.asking_price);
  const governorate = normalizeGovernorate(req.body?.governorate);
  const condition = String(req.body?.condition || 'used').trim();
  const storage = String(req.body?.storage || '').trim().slice(0, 16);
  const color = String(req.body?.color || '').trim().slice(0, 30);
  const city = String(req.body?.city || '').trim().slice(0, 60);
  const description = String(req.body?.description || '').trim().slice(0, 2000);
  const wa = req.body?.contact_whatsapp ? normalizeIraqiPhone(req.body.contact_whatsapp) : null;
  const displayNameInput = String(req.body?.display_name || '').trim();
  // Price-only listings (e.g. the El Ryan website source in the aggregator):
  // no contact at all. The app hides the call/WhatsApp row when both contact
  // fields are null, so this creates a pure price entry with no buy button.
  const noContact = !!req.body?.no_contact;

  if (!brand || !model || !governorate) return res.status(400).json({ error: 'missing_fields' });
  if (!isBrand(brand)) return res.status(400).json({ error: 'bad_brand' });
  // Same "Other" → real-brand upgrade as the mobile create path, so a
  // quick-add typed as Other but with a recognisable model still lands
  // under the right brand.
  let finalBrand = brand;
  if (brand === 'Other') {
    const guess = detectBrand(`${model} ${description}`, null);
    if (guess && guess !== 'Other' && isBrand(guess)) finalBrand = guess;
  }
  if (!Number.isFinite(askingPrice) || askingPrice <= 0) return res.status(400).json({ error: 'bad_price' });
  // No thousands correction here. This endpoint stocks OUR storefronts from
  // the dashboard and importers, where the price is a real figure typed by
  // someone who meant it — the correction is for the seller typing on a
  // phone. See priceScale.js.
  if (!['new', 'used', 'repaired', 'refurbished'].includes(condition)) return res.status(400).json({ error: 'bad_condition' });
  if (req.body?.contact_whatsapp && !wa) return res.status(400).json({ error: 'bad_contact_whatsapp' });

  // find-or-create the seller. Mirrors the /admin/import/:id/approve path.
  let seller = db.prepare('SELECT * FROM users WHERE phone=?').get(phone);
  if (!seller) {
    const displayName = (displayNameInput || `مستخدم ${phone.slice(-4)}`).slice(0, 50);
    const id = db.prepare(
      `INSERT INTO users(phone, password_hash, display_name, governorate,
                          seller_type, is_guest, created_at)
       VALUES(?, '', ?, ?, 'individual', 0, ?)`,
    ).run(phone, displayName, governorate, now()).lastInsertRowid;
    seller = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  }

  const TTL_MS = ttlMsFor(seller.id);
  const t = now();
  const listingId = db.prepare(`
    INSERT INTO phone_listings(
      seller_id, brand, model, storage, color, condition,
      battery_health, warranty_status, accessories_json, asking_price,
      governorate, city, description, status,
      contact_phone, contact_whatsapp,
      created_at, expires_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    seller.id, finalBrand, model, storage || null, color || null, condition,
    null, null, '[]', askingPrice,
    governorate, city || null, description || null, 'active',
    noContact ? null : phone, noContact ? null : wa,
    t, t + TTL_MS, t,
  ).lastInsertRowid;

  res.json({ ok: true, listing_id: listingId, seller_id: seller.id });
});

// Edit an existing listing from the dashboard. Partial update — only the
// keys actually present in the body are touched, so the UI can send just
// the fields the operator changed without having to round-trip the whole
// row. Every field reuses the same validators as POST /listings above so
// an edit can't write a value the create path would have rejected.
//
// Deliberately NOT editable here: seller_id (moving a listing between
// accounts would orphan chats/deals that reference the original seller)
// and the featured_* columns (those have their own endpoint below, which
// also maintains the boost schedule).
r.patch('/listings/:id(\\d+)', requireAdmin, (req, res) => {
  const listing = db.prepare('SELECT * FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'not_found' });

  const b = req.body || {};
  const fields = [];
  const params = [];
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);

  if (has('brand')) {
    const brand = String(b.brand || '').trim();
    if (!brand) return res.status(400).json({ error: 'missing_fields' });
    if (!isBrand(brand)) return res.status(400).json({ error: 'bad_brand' });
    fields.push('brand=?'); params.push(brand);
  }
  if (has('model')) {
    const model = String(b.model || '').trim().slice(0, 80);
    if (!model) return res.status(400).json({ error: 'missing_fields' });
    fields.push('model=?'); params.push(model);
  }
  if (has('asking_price')) {
    const price = Number(b.asking_price);
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json({ error: 'bad_price' });
    // Deliberately unscaled — an admin edit is the tool used to FIX a
    // wrongly-corrected price, so it has to be able to write any value.
    // A price somebody just typed is today's, no longer the last known one.
    fields.push('asking_price=?', 'stale_since=NULL'); params.push(price);
  }
  if (has('governorate')) {
    const gov = normalizeGovernorate(b.governorate);
    if (!gov) return res.status(400).json({ error: 'bad_governorate' });
    fields.push('governorate=?'); params.push(gov);
  }
  if (has('condition')) {
    const condition = String(b.condition || '').trim();
    if (!['new', 'used', 'repaired', 'refurbished'].includes(condition)) {
      return res.status(400).json({ error: 'bad_condition' });
    }
    fields.push('condition=?'); params.push(condition);
  }
  if (has('status')) {
    // Same set the mobile PATCH /listings/:id accepts. 'expired' is
    // excluded on purpose — that transition is owned by the expirer job,
    // so letting an operator set it by hand would be immediately undone.
    if (!['active', 'reserved', 'sold', 'removed'].includes(b.status)) {
      return res.status(400).json({ error: 'bad_status' });
    }
    fields.push('status=?'); params.push(b.status);
    // Same sale stamp as the seller-side PATCH — see routes/listings.js.
    if (b.status !== listing.status) {
      if (b.status === 'sold') { fields.push('sold_at=?'); params.push(now()); }
      else if (listing.status === 'sold') { fields.push('sold_at=?'); params.push(null); }
    }
  }
  if (has('contact_whatsapp')) {
    // Empty string clears the number; anything non-empty must normalise.
    const raw = String(b.contact_whatsapp || '').trim();
    if (!raw) { fields.push('contact_whatsapp=?'); params.push(null); }
    else {
      const wa = normalizeIraqiPhone(raw);
      if (!wa) return res.status(400).json({ error: 'bad_contact_whatsapp' });
      fields.push('contact_whatsapp=?'); params.push(wa);
    }
  }
  if (has('contact_phone')) {
    // Same empty→NULL semantics. Used to turn a listing "price-only" (no call
    // button) when a no-contact source like El Ryan becomes its cheapest price.
    const raw = String(b.contact_phone || '').trim();
    if (!raw) { fields.push('contact_phone=?'); params.push(null); }
    else {
      const cp = normalizeIraqiPhone(raw);
      if (!cp) return res.status(400).json({ error: 'bad_contact_phone' });
      fields.push('contact_phone=?'); params.push(cp);
    }
  }
  // Free-text columns: trimmed, length-capped, empty → NULL so the
  // mobile client's `field || fallback` checks behave consistently.
  for (const [key, max] of [['city', 60], ['storage', 16], ['color', 30], ['description', 2000]]) {
    if (!has(key)) continue;
    const v = String(b[key] ?? '').trim().slice(0, max);
    fields.push(`${key}=?`); params.push(v || null);
  }

  // Units in stock. Explicit null/'' clears it back to UNTRACKED, which is
  // different from 0 (0 means sold out and hides the product).
  // Key specs. Written to EVERY variant of this product in this shop, not
  // just the row being edited: screen/chipset/battery don't change with
  // storage, and asking the operator to retype them per capacity guarantees
  // the 128GB and 256GB rows eventually disagree.
  let specsOp = null;
  if (has('specs')) {
    const raw = Array.isArray(b.specs) ? b.specs : null;
    if (raw === null) return res.status(400).json({ error: 'bad_specs' });
    const clean = raw
      .map((x) => ({
        label: String(x?.label ?? '').trim().slice(0, 40),
        value: String(x?.value ?? '').trim().slice(0, 120),
      }))
      .filter((x) => x.label && x.value)
      .slice(0, 20);
    specsOp = clean.length ? JSON.stringify(clean) : null;
  }

  if (has('price_on_request')) {
    fields.push('price_on_request=?'); params.push(b.price_on_request ? 1 : 0);
  }
  if (has('stock_qty')) {
    const raw = b.stock_qty;
    if (raw === null || raw === '') { fields.push('stock_qty=?'); params.push(null); }
    else {
      const n = Math.floor(Number(raw));
      if (!Number.isFinite(n) || n < 0 || n > 100000) return res.status(400).json({ error: 'bad_stock' });
      fields.push('stock_qty=?'); params.push(n);
    }
  }

  // cost_price is NOT a column on phone_listings — see the listing_costs
  // table in db.js. Public listing routes spread a SELECT-star row into
  // their response, so a cost column there would leak the shop's supplier
  // price to buyers. Written separately, below the main update.
  let costOp = null;
  if (has('cost_price')) {
    const raw = b.cost_price;
    if (raw === null || raw === '') costOp = { clear: true };
    else {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n) || n < 0 || n > 1000000000) return res.status(400).json({ error: 'bad_cost' });
      costOp = { value: n };
    }
  }

  if (fields.length === 0 && !costOp && specsOp === null && !has('specs')) {
    return res.status(400).json({ error: 'no_fields' });
  }

  if (has('specs')) {
    const n = db.prepare(
      `UPDATE phone_listings SET specs_json=?, updated_at=?
        WHERE seller_id=? AND brand=? AND LOWER(TRIM(model))=LOWER(TRIM(?))`,
    ).run(specsOp, now(), listing.seller_id, listing.brand, listing.model).changes;
    if (!fields.length && !costOp) {
      const only = db.prepare('SELECT * FROM phone_listings WHERE id=?').get(listing.id);
      return res.json({ ok: true, listing: only, specs_applied_to: n });
    }
  }

  if (costOp) {
    if (costOp.clear) db.prepare('DELETE FROM listing_costs WHERE listing_id=?').run(listing.id);
    else {
      db.prepare(
        `INSERT INTO listing_costs(listing_id, cost_price, updated_at) VALUES(?,?,?)
         ON CONFLICT(listing_id) DO UPDATE SET cost_price=excluded.cost_price, updated_at=excluded.updated_at`,
      ).run(listing.id, costOp.value, now());
    }
  }
  if (fields.length === 0) {
    const only = db.prepare('SELECT * FROM phone_listings WHERE id=?').get(listing.id);
    return res.json({ ok: true, listing: only });
  }

  fields.push('updated_at=?'); params.push(now());
  params.push(listing.id);
  db.prepare(`UPDATE phone_listings SET ${fields.join(', ')} WHERE id=?`).run(...params);
  if (has('status') && b.status !== listing.status) {
    // An operator's status replaces the one the ban was keeping. Set live
    // while the seller is banned, it waits for the unban like the rest.
    forgetBanHide(listing.id);
    rehideIfBanned(listing.id);
  }

  const updated = db.prepare(`
    SELECT l.*, u.display_name AS seller_name, u.phone AS seller_phone
    FROM phone_listings l JOIN users u ON u.id = l.seller_id
    WHERE l.id=?
  `).get(listing.id);
  // Dashboard price cut? Same alert fan-out as the seller edit path
  // (listing watchers + saved searches + wish lists), post-response.
  if (updated.asking_price < listing.asking_price) {
    setImmediate(() => alertOnPriceChange(updated, listing.asking_price));
  }
  res.json({ ok: true, listing: updated });
});

// (POST /listings/:id/ingest-image lives further down, next to the shop
// ingest it mirrors. Two copies of this route existed for a while — Express
// matches the first, so the later, stricter one was dead code.)

// Attach images to a listing created via Quick Add. The admin web
// compresses each photo client-side (canvas → JPEG q=0.8 @ max 1600px)
// before uploading, so the server only needs to validate MIME + write
// to disk + add listing_images rows. Per-position is appended at the
// end of any existing images. Returns the full list back so the UI can
// confirm what landed.
r.post('/listings/:id(\\d+)/images', requireAdmin, imageUpload.array('images', 10), (req, res) => {
  const listing = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  // Multer may have already written files before we know the listing
  // doesn't exist — clean them up so we don't leak orphans on the
  // disk that uploads/ lives on.
  const cleanup = () => { for (const f of req.files || []) { try { fs.unlinkSync(f.path); } catch {} } };
  if (!listing) { cleanup(); return res.status(404).json({ error: 'not_found' }); }
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'no_files' });

  // Multer's array('images', 10) only caps a SINGLE request. Adding photos
  // from the edit modal is repeatable, so without a total check a listing
  // could drift past the 10 the mobile client (and its gallery) expects.
  const existing = db.prepare('SELECT COUNT(*) AS n FROM listing_images WHERE listing_id=?')
    .get(listing.id).n;
  if (existing + req.files.length > MAX_LISTING_IMAGES) {
    cleanup();
    return res.status(400).json({ error: 'too_many_images', existing, max: MAX_LISTING_IMAGES });
  }

  const t = now();
  const startPos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM listing_images WHERE listing_id=?')
    .get(listing.id).next;
  const ins = db.prepare(
    'INSERT INTO listing_images(listing_id, image_path, position, created_at) VALUES(?,?,?,?)',
  );
  const added = [];
  req.files.forEach((f, idx) => {
    const imagePath = `/uploads/${f.filename}`;
    const id = ins.run(listing.id, imagePath, startPos + idx, t).lastInsertRowid;
    // Return the row id too — the edit modal needs it to delete a photo
    // it just added without having to refetch the whole list.
    added.push({ id, image_path: imagePath, position: startPos + idx });
  });
  db.prepare('UPDATE phone_listings SET updated_at=? WHERE id=?').run(t, listing.id);
  res.json({ ok: true, added });
});

// Images currently attached to a listing. The edit modal fetches this on
// open so the operator can see what's there before adding/removing.
r.get('/listings/:id(\\d+)/images', requireAdmin, (req, res) => {
  const listing = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'not_found' });
  const images = db.prepare(
    `SELECT id, image_path, position FROM listing_images
     WHERE listing_id=? ORDER BY position ASC, id ASC`,
  ).all(listing.id);
  res.json({ images, max: MAX_LISTING_IMAGES });
});

// Remove a single photo. Mirrors the seller-facing
// DELETE /listings/:id/images/:imageId — unlink from disk first (best
// effort; a missing file shouldn't block the row delete) then drop the
// row. Remaining positions are re-packed so the gallery doesn't end up
// with gaps that shift the cover photo unexpectedly.
r.delete('/listings/:id(\\d+)/images/:imageId(\\d+)', requireAdmin, (req, res) => {
  const listing = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'not_found' });
  const img = db.prepare('SELECT * FROM listing_images WHERE id=? AND listing_id=?')
    .get(req.params.imageId, listing.id);
  if (!img) return res.status(404).json({ error: 'not_found' });

  try { fs.unlinkSync(path.join(UPLOADS, path.basename(img.image_path))); } catch {}
  db.transaction(() => {
    db.prepare('DELETE FROM listing_images WHERE id=?').run(img.id);
    const rest = db.prepare(
      'SELECT id FROM listing_images WHERE listing_id=? ORDER BY position ASC, id ASC',
    ).all(listing.id);
    const setPos = db.prepare('UPDATE listing_images SET position=? WHERE id=?');
    rest.forEach((row, i) => setPos.run(i, row.id));
  })();
  db.prepare('UPDATE phone_listings SET updated_at=? WHERE id=?').run(now(), listing.id);
  res.json({ ok: true });
});

// Lookup endpoint for the quick-add form's duplicate-phone indicator —
// returns the count of non-removed listings the typed phone already owns,
// plus a short list so the operator can verify before submitting.
r.get('/listings/by-phone', requireAdmin, (req, res) => {
  const phone = normalizeIraqiPhone(req.query?.phone);
  if (!phone) return res.json({ count: 0, listings: [] });
  const rows = db.prepare(`
    SELECT l.id, l.brand, l.model, l.status, l.asking_price, l.created_at
    FROM phone_listings l
    JOIN users u ON u.id = l.seller_id
    WHERE u.phone = ? AND l.status != 'removed'
    ORDER BY l.created_at DESC
    LIMIT 10
  `).all(phone);
  res.json({ count: rows.length, listings: rows });
});

// Batch soft-delete. Body: { ids: [number, ...] }. Returns how many
// rows actually changed (some ids may have already been status='removed'
// or never existed — server doesn't fail the whole batch for those).
// Wrapped in a transaction so a typo on row 50 doesn't leave 49 already
// updated.
r.patch('/listings/remove-batch', requireAdmin, (req, res) => {
  const raw = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (!raw || raw.length === 0) return res.status(400).json({ error: 'missing_ids' });
  // Defensive coercion — accept stringy numbers from JSON, drop anything
  // that doesn't look like a positive integer. Caps batch at 500 so a
  // runaway client can't hammer one giant statement.
  const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  if (ids.length === 0) return res.status(400).json({ error: 'no_valid_ids' });
  const t = now();
  const placeholders = ids.map(() => '?').join(',');
  const stmt = db.prepare(
    `UPDATE phone_listings SET status='removed', ban_hidden_status=NULL, updated_at=?
     WHERE id IN (${placeholders}) AND (status != 'removed' OR ban_hidden_status IS NOT NULL)`,
  );
  const result = db.transaction(() => stmt.run(t, ...ids))();
  res.json({ ok: true, removed: result.changes });
});

// Mark/clear the "last known price" flag on a batch of listings. Used by the
// price-aggregator refresh: stale=true greys a device that dropped off every
// source's price list ("آخر سعر معروف · غير متوفر حالياً"); stale=false
// revives one that came back. Stamping only touches rows not already stale so
// a long-unavailable device keeps its original drop-off date (which drives the
// expirer's 6-month auto-removal).
r.patch('/listings/stale-batch', requireAdmin, (req, res) => {
  const raw = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (!raw || raw.length === 0) return res.status(400).json({ error: 'missing_ids' });
  const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000);
  if (ids.length === 0) return res.status(400).json({ error: 'no_valid_ids' });
  const stale = !!req.body?.stale;
  const t = now();
  const placeholders = ids.map(() => '?').join(',');
  const sql = stale
    ? `UPDATE phone_listings SET stale_since=?, updated_at=? WHERE id IN (${placeholders}) AND stale_since IS NULL`
    : `UPDATE phone_listings SET stale_since=NULL, updated_at=? WHERE id IN (${placeholders}) AND stale_since IS NOT NULL`;
  const params = stale ? [t, t, ...ids] : [t, ...ids];
  const changed = db.prepare(sql).run(...params).changes;
  res.json({ ok: true, stale, changed });
});

// Manual feature/unfeature — for sellers who pay directly (WhatsApp / cash)
// without filing an in-app request. days>0 features from now for that many
// days (boost cadence defaults to 3×/day); days=0 clears the featured state.
r.patch('/listings/:id(\\d+)/feature', requireAdmin, (req, res) => {
  const l = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not_found' });
  const days = Number(req.body?.days);
  if (!Number.isFinite(days) || days < 0) return res.status(400).json({ error: 'bad_days' });
  const t = now();
  if (days === 0) {
    db.prepare(
      `UPDATE phone_listings
       SET featured_until=NULL, feature_tier=NULL, boosted_at=NULL, next_boost_at=NULL, boost_interval_ms=NULL
       WHERE id=?`,
    ).run(l.id);
    return res.json({ ok: true, featured_until: null });
  }
  const bpd = Number(req.body?.boosts_per_day) > 0 ? Math.floor(Number(req.body.boosts_per_day)) : 3;
  const interval = Math.floor(DAY_MS / bpd);
  const until = t + days * DAY_MS;
  db.prepare(
    `UPDATE phone_listings
     SET featured_until=?, feature_tier='manual', boosted_at=?, next_boost_at=?, boost_interval_ms=?
     WHERE id=?`,
  ).run(until, t, t + interval, interval, l.id);
  res.json({ ok: true, featured_until: until });
});

r.patch('/listings/:id(\\d+)/remove', requireAdmin, (req, res) => {
  // Return 404 when the listing doesn't exist so the admin UI doesn't
  // silently 200 on probes or fat-finger IDs. Matches the
  // /users/:id/verify pattern above.
  const r2 = db.prepare("UPDATE phone_listings SET status='removed', ban_hidden_status=NULL, updated_at=? WHERE id=?")
    .run(now(), req.params.id);
  if (r2.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

// ─── judging a post or a person ───────────────────────────────────────
// What an operator needs to know about someone before banning them or
// believing them. Shared by the chat review, the report page and the post
// page, so the same person never shows two different numbers.
//
// "Against" covers all three kinds of report — on their account, on a chat
// they are in, on a post of theirs — and never counts one they filed.
const AGAINST_SQL = `r.reporter_id != @uid AND (
     (r.target_kind='user' AND r.target_id=@uid)
  OR (r.target_kind='chat' AND r.target_id IN (SELECT id FROM chats WHERE buyer_id=@uid OR seller_id=@uid))
  OR (r.target_kind='listing' AND r.target_id IN (SELECT id FROM phone_listings WHERE seller_id=@uid)))`;

function personCard(id) {
  const u = db.prepare(`
    SELECT id, display_name, shop_name, phone, seller_type, is_guest, suspended_at, created_at,
           shop_hidden, governorate, city, verified, rating_avg, rating_count
      FROM users WHERE id=?`).get(id);
  if (!u) return { id, name: '(محذوف)', phone: null, missing: true };
  const one = (sql) => db.prepare(sql).get({ uid: id }).n;
  return {
    id: u.id, name: u.shop_name || u.display_name || '', phone: u.is_guest ? null : u.phone,
    is_guest: !!u.is_guest, seller_type: u.seller_type, suspended_at: u.suspended_at,
    joined_at: u.created_at, governorate: u.governorate, city: u.city, verified: !!u.verified,
    rating_avg: u.rating_avg, rating_count: u.rating_count,
    reports_against: one(`SELECT COUNT(*) AS n FROM reports r WHERE ${AGAINST_SQL}`),
    reports_made: one('SELECT COUNT(*) AS n FROM reports WHERE reporter_id=@uid'),
    reports_made_dismissed: one("SELECT COUNT(*) AS n FROM reports WHERE reporter_id=@uid AND status='dismissed'"),
    active_listings: one("SELECT COUNT(*) AS n FROM phone_listings WHERE seller_id=@uid AND status IN ('active','reserved')"),
    // Down only because of the ban; back when it is lifted.
    ban_hidden_listings: one('SELECT COUNT(*) AS n FROM phone_listings WHERE seller_id=@uid AND ban_hidden_status IS NOT NULL'),
    total_listings: one('SELECT COUNT(*) AS n FROM phone_listings WHERE seller_id=@uid'),
    sold_listings: one("SELECT COUNT(*) AS n FROM phone_listings WHERE seller_id=@uid AND (status='sold' OR ban_hidden_status='sold')"),
    protected: protectedAccount(u),
  };
}

// The thin card a post is shown as wherever it is mentioned.
const POST_STRIP_SQL = `
  SELECT l.id, l.brand, l.model, l.storage, l.asking_price, l.status, l.ban_hidden_status, l.seller_id, l.created_at,
         (SELECT image_path FROM listing_images
           WHERE listing_id = l.id ORDER BY position ASC, id ASC LIMIT 1) AS cover_image
    FROM phone_listings l WHERE l.id=?`;
const postStrip = (id) => (id ? db.prepare(POST_STRIP_SQL).get(id) || null : null);

const jsonOr = (text, fallback) => {
  try { return JSON.parse(text) ?? fallback; } catch { return fallback; }
};

// One post, whole, whatever its status — a held or deleted one has no public
// page, and those are exactly the ones being judged.
r.get('/listings/:id(\\d+)', requireAdmin, (req, res) => {
  const l = db.prepare(`
    SELECT id, seller_id, brand, model, storage, color, condition, battery_health, warranty_status,
           accessories_json, condition_details_json, asking_price, price_mode, price_on_request,
           governorate, city, description, status, review_hold, ban_hidden_status, is_draft, product_type,
           contact_phone, contact_whatsapp, video_path, sold_at, featured_until,
           created_at, updated_at, expires_at
      FROM phone_listings WHERE id=?`).get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not_found' });
  const { accessories_json, condition_details_json, ...listing } = l;
  const ins = db.prepare(`
    SELECT id, verdict, confidence, defects_json, status, action, error, operator_note, created_at, reviewed_at
      FROM listing_inspections WHERE listing_id=?`).get(l.id);
  const { defects_json, ...inspection } = ins || {};
  res.json({
    listing: {
      ...listing,
      accessories: jsonOr(accessories_json, []),
      condition_details: jsonOr(condition_details_json, {}),
    },
    images: db.prepare(
      'SELECT id, image_path FROM listing_images WHERE listing_id=? ORDER BY position ASC, id ASC',
    ).all(l.id),
    seller: personCard(l.seller_id),
    inspection: ins ? { ...inspection, defects: jsonOr(defects_json, []) } : null,
    chat_count: db.prepare('SELECT COUNT(*) AS n FROM chats WHERE listing_id=?').get(l.id).n,
    reports: db.prepare(`
      SELECT id, reason, detail, status, created_at FROM reports
       WHERE target_kind='listing' AND target_id=? ORDER BY created_at DESC LIMIT 50`).all(l.id),
  });
});

// ─── reports ──────────────────────────────────────────────────────────
// One report with everything needed to decide it: the cause, the post or the
// chat, both people, and what else has been reported about them.
r.get('/reports/:id(\\d+)', requireAdmin, (req, res) => {
  const report = db.prepare('SELECT * FROM reports WHERE id=?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'not_found' });

  let listing = null;
  let chat = null;
  let accusedId = null;
  if (report.target_kind === 'listing') {
    listing = postStrip(report.target_id);
    accusedId = listing?.seller_id ?? null;
  } else if (report.target_kind === 'chat') {
    const c = db.prepare('SELECT * FROM chats WHERE id=?').get(report.target_id);
    if (c) {
      const last = db.prepare(`
        SELECT id, sender_id, body, image_path, created_at FROM chat_messages
         WHERE chat_id=? ORDER BY created_at DESC, id DESC LIMIT 4`).all(c.id).reverse();
      chat = {
        id: c.id, buyer_id: c.buyer_id, seller_id: c.seller_id, created_at: c.created_at,
        last_message_at: c.last_message_at, last_messages: last,
        message_count: db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id=?').get(c.id).n,
      };
      listing = postStrip(c.listing_id);
      // The other side of the thread. A report from outside the thread
      // accuses nobody in particular, so nobody is named.
      if (report.reporter_id === c.buyer_id) accusedId = c.seller_id;
      else if (report.reporter_id === c.seller_id) accusedId = c.buyer_id;
    }
  } else {
    accusedId = report.target_id;
  }

  const sameTarget = db.prepare(`
    SELECT id, reason, detail, status, target_kind, target_id, reporter_id, created_at FROM reports
     WHERE target_kind=? AND target_id=? AND id != ? ORDER BY created_at DESC LIMIT 20`)
    .all(report.target_kind, report.target_id, report.id);
  const seen = new Set([report.id, ...sameTarget.map((x) => x.id)]);
  const against = accusedId ? db.prepare(`
    SELECT r.id, r.reason, r.detail, r.status, r.target_kind, r.target_id, r.reporter_id, r.created_at
      FROM reports r WHERE ${AGAINST_SQL} ORDER BY r.created_at DESC LIMIT 40`)
    .all({ uid: accusedId }).filter((x) => !seen.has(x.id)).slice(0, 20) : [];

  res.json({
    report,
    listing,
    chat,
    accused: accusedId ? personCard(accusedId) : null,
    reporter: personCard(report.reporter_id),
    same_target: sameTarget,
    against,
  });
});

r.get('/reports', requireAdmin, (req, res) => {
  const status = req.query.status || 'open';
  const rows = db.prepare(
    `SELECT r.*, u.display_name AS reporter_name, u.phone AS reporter_phone
     FROM reports r JOIN users u ON u.id = r.reporter_id
     WHERE r.status=? ORDER BY r.created_at DESC LIMIT 200`,
  ).all(status);
  // Attach the reported LISTING so the operator can judge and act (delete)
  // without hunting for it. reports store target_kind/target_id, not a
  // listing_id column — surface listing_id + a thin listing card for the
  // 'listing' reports, null for user/chat reports.
  const listStmt = db.prepare(POST_STRIP_SQL);
  // Same for chat reports: who is in the thread, so the row says more than
  // "chat #4312" and the operator can open it straight from here.
  const chatStmt = db.prepare(`
    SELECT c.id, c.buyer_id, c.seller_id, c.listing_id,
           COALESCE(b.shop_name, b.display_name) AS buyer_name, b.suspended_at AS buyer_suspended_at,
           COALESCE(se.shop_name, se.display_name) AS seller_name, se.suspended_at AS seller_suspended_at,
           l.brand, l.model,
           (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id) AS message_count
      FROM chats c JOIN users b ON b.id = c.buyer_id JOIN users se ON se.id = c.seller_id
      LEFT JOIN phone_listings l ON l.id = c.listing_id
     WHERE c.id=?`);
  const out = rows.map((r2) => ({
    ...r2,
    listing_id: r2.target_kind === 'listing' ? r2.target_id : null,
    listing: r2.target_kind === 'listing' ? (listStmt.get(r2.target_id) || null) : null,
    chat: r2.target_kind === 'chat' ? (chatStmt.get(r2.target_id) || null) : null,
  }));
  res.json(out);
});

r.patch('/reports/:id(\\d+)', requireAdmin, (req, res) => {
  const { status } = req.body || {};
  if (!['reviewed','dismissed','open'].includes(status)) return res.status(400).json({ error: 'bad_status' });
  // Same 404-on-no-row treatment as /listings/:id/remove.
  const r2 = db.prepare('UPDATE reports SET status=? WHERE id=?').run(status, req.params.id);
  if (r2.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

// ─── deals ────────────────────────────────────────────────────────────
r.get('/deals', requireAdmin, (req, res) => {
  const status = req.query.status || 'seller_confirmed';
  const rows = db.prepare(
    `SELECT d.*, l.brand, l.model, l.created_at AS listing_created_at,
            b.display_name AS buyer_name, s.display_name AS seller_name
     FROM deals d
     JOIN phone_listings l ON l.id = d.listing_id
     JOIN users b ON b.id = d.buyer_id
     JOIN users s ON s.id = d.seller_id
     WHERE d.status=? ORDER BY d.updated_at DESC LIMIT 200`,
  ).all(status);
  res.json(rows);
});

// ─── bypass attempts ─────────────────────────────────────────────────
r.get('/bypass-attempts', requireAdmin, (_req, res) => {
  const rows = db.prepare(
    `SELECT b.id, b.chat_id, b.user_id, b.raw_text, b.matched_pattern, b.created_at,
            u.display_name AS user_name, u.phone AS user_phone
     FROM bypass_attempts b JOIN users u ON u.id = b.user_id
     ORDER BY b.created_at DESC LIMIT 200`,
  ).all();
  res.json(rows);
});

// OTP activity — somewhere to look when the [otp][ALERT] line fires.
//
// There is no global spend ceiling by design (a breaker that misfires during
// real growth locks out every new user), so this view IS the global control:
// it is how a distributed flood becomes visible. Per-phone limits cannot see
// that shape — every number stays under its own cap while the total climbs.
r.get('/otp-activity', requireAdmin, (_req, res) => {
  const t = Date.now();
  const HOUR = 3600000;

  const perHour = db.prepare(
    `SELECT (created_at / ?) AS bucket,
            SUM(CASE WHEN outcome='sent' THEN 1 ELSE 0 END) AS sent,
            SUM(CASE WHEN outcome LIKE 'blocked%' THEN 1 ELSE 0 END) AS blocked
       FROM otp_send_log WHERE created_at > ?
      GROUP BY bucket ORDER BY bucket DESC`,
  ).all(HOUR, t - 48 * HOUR)
    .map((r2) => ({ hour_start: r2.bucket * HOUR, sent: r2.sent, blocked: r2.blocked }));

  // Phone shown in full: an operator investigating abuse needs to know WHICH
  // number is being hammered, and this route is already behind requireAdmin.
  const topPhones = db.prepare(
    `SELECT phone, COUNT(*) AS n,
            SUM(CASE WHEN outcome LIKE 'blocked%' THEN 1 ELSE 0 END) AS blocked
       FROM otp_send_log WHERE created_at > ?
      GROUP BY phone ORDER BY n DESC LIMIT 25`,
  ).all(t - 24 * HOUR);

  const topIps = db.prepare(
    `SELECT ip, COUNT(*) AS n, COUNT(DISTINCT phone) AS distinct_phones
       FROM otp_send_log WHERE created_at > ? AND ip IS NOT NULL
      GROUP BY ip ORDER BY n DESC LIMIT 25`,
  ).all(t - 24 * HOUR);

  const totals = db.prepare(
    `SELECT SUM(CASE WHEN outcome='sent' THEN 1 ELSE 0 END) AS sent_24h,
            SUM(CASE WHEN outcome LIKE 'blocked%' THEN 1 ELSE 0 END) AS blocked_24h,
            SUM(CASE WHEN outcome='sent' AND channel='sms' THEN 1 ELSE 0 END) AS sms_24h
       FROM otp_send_log WHERE created_at > ?`,
  ).get(t - 24 * HOUR);

  // Indicative only — the real figure is ARQAM's. WhatsApp $0.02, SMS
  // $0.08-$0.18 depending on carrier; $0.13 is a mid estimate, so treat this
  // as an order of magnitude and check the provider for the truth.
  const estSpend = ((totals.sent_24h || 0) - (totals.sms_24h || 0)) * 0.02
    + (totals.sms_24h || 0) * 0.13;

  res.json({
    ...totals,
    est_spend_24h_usd: Math.round(estSpend * 100) / 100,
    alert_threshold_per_hour: 60,
    per_hour: perHour,
    top_phones: topPhones,
    top_ips: topIps,
  });
});

// ─── push notifications ──────────────────────────────────────────────
// Send a one-off test push to a specific user. Useful for verifying
// the pipeline end-to-end after device pairing — admin curls this with
// their own user_id and checks the phone.
r.post('/push/test', requireAdmin, async (req, res) => {
  const { user_id, title, body, data } = req.body || {};
  const id = Number(user_id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad_user_id' });
  const t = title || 'iQ Mobile';
  const b = body || 'إشعار تجريبي من السيرفر';
  await pushTo([id], t, b, data || { kind: 'broadcast' });
  res.json({ ok: true, user_id: id });
});

// Broadcast a push to every non-guest user with a registered token.
// Use sparingly — Expo's free push quota is generous but not infinite.
//
// Two-step flow to make a typo expensive:
//   1) Call with ?dry=1 (or { dry: true } in body). Returns the recipient
//      count + a preview echo of the title/body. No notifications are sent.
//   2) Call without dry=1 AND with ?confirm=1 in the query. Sends the
//      broadcast. Missing confirm flag = 400 instead of a quiet send.
//
// The two-step guards against the case where someone hits Enter on a
// draft push without re-reading — a single typo otherwise reaches every
// installed device with no recall.
r.post('/push/broadcast', requireAdmin, async (req, res) => {
  const { title, body, data } = req.body || {};
  if (!title || !body) return res.status(400).json({ error: 'missing_fields' });
  const isDry = req.query.dry === '1' || req.body?.dry === true;
  const isConfirmed = req.query.confirm === '1';
  // Deduped by token: two rows sharing one device must not double-send.
  const rows = db.prepare(
    `SELECT id FROM (
       SELECT id, is_guest, ROW_NUMBER() OVER (
         PARTITION BY expo_push_token ORDER BY is_guest ASC, id DESC) AS rn
       FROM users
       WHERE expo_push_token IS NOT NULL AND expo_push_token <> ''
     ) WHERE rn = 1 AND is_guest = 0`,
  ).all();
  const ids = rows.map((r) => r.id);

  if (isDry) {
    return res.json({ ok: true, dry: true, would_send_to: ids.length, title, body });
  }
  if (!isConfirmed) {
    return res.status(400).json({
      error: 'confirm_required',
      hint: 'add ?confirm=1 to actually send, or ?dry=1 for a recipient-count preview',
      would_send_to: ids.length,
    });
  }

  await pushTo(ids, title, body, data || { kind: 'broadcast' });
  res.json({ ok: true, recipients: ids.length });
});

// ─── weekly top-deals push ───────────────────────────────────────────
// Marketing push: the week's most-viewed listings, prices in the text,
// tap opens the app. Same dry-run + ?confirm=1 ritual as the broadcast,
// plus a HARD 5-day cooldown enforced here — a weekly deals push is
// useful, a daily one gets the app uninstalled, so the cap lives in
// code rather than in habit.
//
// Recipients include guests (unlike /push/broadcast): guests ARE the
// browse audience this push exists to bring back.
const WEEKLY_DEALS_COOLDOWN_MS = 5 * 24 * 3600 * 1000;
r.post('/push/weekly-deals', requireAdmin, async (req, res) => {
  const isDry = req.query.dry === '1' || req.body?.dry === true;
  const isConfirmed = req.query.confirm === '1';

  const last = Number(db.prepare(
    "SELECT value FROM app_settings WHERE key='weekly_deals_last_sent'",
  ).get()?.value || 0);
  const nextAllowed = last + WEEKLY_DEALS_COOLDOWN_MS;
  if (!isDry && Date.now() < nextAllowed) {
    return res.status(429).json({ error: 'too_soon', next_allowed_at: nextAllowed });
  }

  // Top-viewed active listings of the last 7 days from real sellers,
  // with light sanity filters so a junk-named or junk-priced listing
  // never headlines a push (model has letters+substance, price >= the
  // marketplace floor, not price-on-request).
  const picks = db.prepare(`
    SELECT l.id, l.brand, l.model, l.asking_price, COUNT(*) AS views
    FROM events e JOIN phone_listings l ON l.id = e.listing_id
    JOIN users u ON u.id = l.seller_id
    WHERE e.type = 'view' AND e.created_at > ?
      AND l.status = 'active' AND l.condition != 'new'
      AND l.price_on_request = 0 AND l.asking_price >= 100000
      AND LENGTH(TRIM(l.model)) >= 3
      AND u.seller_type != 'shop' AND u.phone NOT LIKE 'seed:%'
    GROUP BY l.id ORDER BY views DESC LIMIT 6`).all(Date.now() - 7 * 86400000);
  if (picks.length < 2) return res.status(409).json({ error: 'not_enough_deals' });

  // Two headliners with distinct model names.
  const seen = new Set();
  const head = [];
  for (const p of picks) {
    const key = p.model.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    head.push(p);
    if (head.length === 2) break;
  }
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const name = (p) => (p.brand.toLowerCase() === 'apple' && !/iphone/i.test(p.model))
    ? `iPhone ${p.model}` : p.model;
  const title = req.body?.title?.trim() || 'أفضل أسعار الأسبوع 📱';
  const body = req.body?.body?.trim()
    || `${name(head[0])} بـ ${fmt(head[0].asking_price)} · ${name(head[1] || head[0])} بـ ${fmt((head[1] || head[0]).asking_price)} د.ع — شوف باقي العروض 👀`;

  // One recipient per DEVICE, not per user row — reinstalls and the
  // guest->register flow leave the same token on several rows, which
  // sent duplicate copies of the same notification to one phone.
  const ids = db.prepare(
    `SELECT id FROM (
       SELECT id, ROW_NUMBER() OVER (
         PARTITION BY expo_push_token ORDER BY is_guest ASC, id DESC) AS rn
       FROM users
       WHERE expo_push_token IS NOT NULL AND expo_push_token <> ''
     ) WHERE rn = 1`,
  ).all().map((r2) => r2.id);

  const preview = { recipients: ids.length, title, body,
    picks: head.map((p) => ({ id: p.id, model: p.model, price: p.asking_price, views: p.views })) };
  if (isDry) return res.json({ ok: true, dry: true, ...preview, next_allowed_at: nextAllowed });
  if (!isConfirmed) {
    return res.status(400).json({
      error: 'confirm_required',
      hint: 'add ?confirm=1 to actually send, or ?dry=1 for a preview',
      ...preview,
    });
  }

  db.prepare(`INSERT INTO app_settings(key, value) VALUES('weekly_deals_last_sent', ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(Date.now()));
  await pushTo(ids, title, body, { kind: 'weekly.deals' });
  res.json({ ok: true, sent: ids.length, ...preview });
});

// ─── quiet-listings outreach ─────────────────────────────────────────
// Nudge sellers whose RECENT listings drew no contact at all — no call
// tap, no WhatsApp tap, no chat thread. One notification per seller
// (their newest quiet listing carries the tap target), never repeated
// for the same listing (hasNotified guard).
//
// Same two-step ritual as /push/broadcast: ?dry=1 previews the audience,
// ?confirm=1 actually sends. `days` bounds the listing age window —
// default 7, so week-old-or-newer listings only; a listing posted an
// hour ago hasn't had time to be contacted and is excluded via min_age
// (12h) rather than nudged absurdly early.
//
// Delivery per seller mirrors notifyShopReview's version gate:
//   - builds >= 0.3.7 know the 'listing.quiet' inbox label → notify()
//     writes the inbox row (and pushes when a token exists).
//   - older builds get push only (server text renders on any build);
//     no token on file = nothing, rather than a raw-key inbox row.
const QUIET_UI_MIN_VERSION = '0.3.7';
r.post('/push/quiet-listings', requireAdmin, async (req, res) => {
  const days = Math.max(1, Math.min(90, Number(req.body?.days) || 7));
  const minAgeMs = 12 * 3600 * 1000;
  const title = (req.body?.title || '').trim() || 'إعلانك ما وصله تواصل بعد';
  const body = (req.body?.body || '').trim()
    || 'جرّب تحسين الصور أو مراجعة السعر — أو ميّز إعلانك ليظهر بأعلى النتائج.';
  const isDry = req.query.dry === '1' || req.body?.dry === true;
  const isConfirmed = req.query.confirm === '1';

  const now = Date.now();
  const rows = db.prepare(
    `SELECT l.id AS listing_id, l.created_at, l.seller_id,
            u.expo_push_token,
            (SELECT d.app_version FROM user_active_days d
              WHERE d.user_id = u.id ORDER BY d.day DESC LIMIT 1) AS app_version
     FROM phone_listings l
     JOIN users u ON u.id = l.seller_id
     WHERE l.status = 'active'
       AND l.created_at >= ? AND l.created_at <= ?
       AND u.seller_type != 'shop'
       AND u.phone NOT LIKE 'seed:%'
       AND NOT EXISTS (SELECT 1 FROM events e
                       WHERE e.listing_id = l.id
                         AND e.type IN ('contact_call','contact_whatsapp'))
       AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.listing_id = l.id)
     ORDER BY l.created_at DESC`,
  ).all(now - days * 86400000, now - minAgeMs);

  // One entry per seller — newest quiet listing wins the tap target.
  // Skip sellers whose newest quiet listing was already nudged.
  const bySeller = new Map();
  for (const row of rows) {
    if (!bySeller.has(row.seller_id)) bySeller.set(row.seller_id, row);
  }
  const targets = [...bySeller.values()]
    .filter((t) => !hasNotified(t.seller_id, 'listing.quiet', t.listing_id));

  const withInbox = targets.filter((t) => versionAtLeast(t.app_version, QUIET_UI_MIN_VERSION));
  const withToken = targets.filter((t) => t.expo_push_token);
  const reachable = targets.filter(
    (t) => versionAtLeast(t.app_version, QUIET_UI_MIN_VERSION) || t.expo_push_token,
  );

  const preview = {
    days,
    quiet_listings: rows.length,
    sellers: targets.length,
    inbox_capable: withInbox.length,
    push_capable: withToken.length,
    reachable: reachable.length,
    title, body,
  };
  if (isDry) return res.json({ ok: true, dry: true, ...preview });
  if (!isConfirmed) {
    return res.status(400).json({
      error: 'confirm_required',
      hint: 'add ?confirm=1 to actually send, or ?dry=1 for a preview',
      ...preview,
    });
  }

  for (const t of reachable) {
    if (versionAtLeast(t.app_version, QUIET_UI_MIN_VERSION)) {
      notify(t.seller_id, 'listing.quiet', { listing_id: t.listing_id }, { title, body });
    } else {
      await pushTo([t.seller_id], title, body, { kind: 'listing.quiet', listing_id: t.listing_id })
        .catch((err) => console.error('[quiet-listings] pushTo failed', err));
    }
  }
  res.json({ ok: true, sent: reachable.length, skipped_unreachable: targets.length - reachable.length, ...preview });
});

// ─── brands CRUD ─────────────────────────────────────────────────────
// Brands moved from a hardcoded array (governorates.js) to the `brands`
// table so the dashboard can manage them at runtime. CRUD invalidates
// the in-memory cache in brands.js so mobile callers see the new list
// on their next /brands fetch.

// Validation: short, ASCII-ish brand identifier matching what mobile
// expects (no weird punctuation, no overlong strings).
const BRAND_NAME_RE = /^[A-Za-z0-9 +\-/.]{1,30}$/;

r.get('/brands', requireAdmin, (_req, res) => {
  res.json(getBrandsWithCounts());
});

r.post('/brands', requireAdmin, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const display_ar = req.body?.display_ar ? String(req.body.display_ar).trim().slice(0, 60) : null;
  const positionInput = Number(req.body?.position);
  if (!BRAND_NAME_RE.test(name)) return res.status(400).json({ error: 'bad_name' });

  // Uniqueness check up front so we can return a clean 409 instead of a
  // raw SQLite constraint error.
  const exists = db.prepare('SELECT id FROM brands WHERE name=?').get(name);
  if (exists) return res.status(409).json({ error: 'brand_exists' });

  // Default position = last in the list so admins don't have to manage
  // ordering on first add.
  const lastPos = db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM brands').get().p;
  const position = Number.isFinite(positionInput) && positionInput > 0 ? Math.floor(positionInput) : lastPos + 1;

  const id = db.prepare(
    'INSERT INTO brands(name, display_ar, position, created_at) VALUES(?,?,?,?)',
  ).run(name, display_ar, position, now()).lastInsertRowid;
  invalidateBrandsCache();
  res.json({ id, name, display_ar, position, count: 0 });
});

r.patch('/brands/:id(\\d+)', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM brands WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'not_found' });

  const fields = [];
  const params = [];
  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!BRAND_NAME_RE.test(name)) return res.status(400).json({ error: 'bad_name' });
    if (name !== row.name) {
      const dup = db.prepare('SELECT id FROM brands WHERE name=?').get(name);
      if (dup) return res.status(409).json({ error: 'brand_exists' });
    }
    fields.push('name=?');
    params.push(name);
  }
  if (req.body?.display_ar !== undefined) {
    const ar = req.body.display_ar ? String(req.body.display_ar).trim().slice(0, 60) : null;
    fields.push('display_ar=?');
    params.push(ar);
  }
  if (req.body?.position !== undefined) {
    const p = Number(req.body.position);
    if (!Number.isFinite(p) || p < 1) return res.status(400).json({ error: 'bad_position' });
    fields.push('position=?');
    params.push(Math.floor(p));
  }
  if (req.body?.logo_path !== undefined) {
    // Only a path we serve. An off-site URL here would put a third-party
    // host in every buyer's brand grid, and null is how a logo is removed.
    const lp = req.body.logo_path === null ? null : String(req.body.logo_path).trim();
    if (lp !== null && !/^\/uploads\/[\w.-]+$/.test(lp)) {
      return res.status(400).json({ error: 'bad_logo_path' });
    }
    fields.push('logo_path=?');
    params.push(lp);
  }
  if (fields.length === 0) return res.json(row);

  // Atomic rename: when `name` changes, ALSO update every phone_listings
  // row that used the old name. Otherwise existing listings become
  // orphaned (their `brand` doesn't match any row in the brands table).
  const newName = req.body?.name !== undefined ? String(req.body.name).trim() : row.name;
  db.transaction(() => {
    db.prepare(`UPDATE brands SET ${fields.join(', ')} WHERE id=?`).run(...params, id);
    if (newName !== row.name) {
      db.prepare('UPDATE phone_listings SET brand=? WHERE brand=?').run(newName, row.name);
    }
  })();
  invalidateBrandsCache();
  const updated = db.prepare('SELECT * FROM brands WHERE id=?').get(id);
  res.json(updated);
});

// Brand logo for the request funnel's brand grid.
//
// Upload only — the app ships no logos and never will: these are
// manufacturer trademarks, and which ones may be used is the operator's
// call, not something to bake into the binary. Until one is uploaded the
// brand renders as a name+count card, which is why logo_path is nullable
// and the grid has a fallback rather than a broken-image box.
r.post('/brands/:id(\\d+)/logo', requireAdmin, imageUpload.single('image'), (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT id FROM brands WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (!req.file) return res.status(400).json({ error: 'missing_file' });
  const logoPath = `/uploads/${req.file.filename}`;
  db.prepare('UPDATE brands SET logo_path=? WHERE id=?').run(logoPath, id);
  invalidateBrandsCache();
  res.json({ ok: true, logo_path: logoPath });
});

r.delete('/brands/:id(\\d+)', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM brands WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'not_found' });

  // Refuse to drop a brand if any listing still references it — would
  // orphan those listings (their `brand` no longer matches any row).
  // Caller's job to rename / remove the listings first.
  const inUse = db.prepare(
    "SELECT COUNT(*) AS n FROM phone_listings WHERE brand=? AND status != 'removed'",
  ).get(row.name).n;
  if (inUse > 0) {
    return res.status(409).json({ error: 'brand_in_use', listings: inUse });
  }

  db.prepare('DELETE FROM brands WHERE id=?').run(id);
  invalidateBrandsCache();
  res.json({ ok: true });
});

// ─── user suspend toggle ─────────────────────────────────────────────
// Sets/clears users.suspended_at. While set, requireAuth() returns 403
// `user_suspended` for that user's token. Reverses by passing the same
// endpoint again.
// Ban / unban. With { suspended: true|false } it SETS the state, so a double
// click from the chat review cannot ban and then unban; with no body it
// toggles, as the Users page has always called it. A suspended account is
// refused by requireAuth (403 user_suspended) on every app request, and its
// posts are hidden until the ban is lifted (banHide.js).
// The business's own accounts — the house storefront and the hidden price
// shop — answer customers and carry the catalogue. Banning one by mistake
// from a chat review would take the store offline, so it is refused here,
// not merely hidden in the dashboard.
function protectedAccount(u) {
  // Hidden accounts are the business's by definition (the store and the price
  // shop are both hidden), whatever seller_type says — on 14 Oct 2026 the
  // store's row read 'individual', and a shop-only rule left it bannable.
  return !!u && (u.id === houseShopId() || !!u.shop_hidden);
}

r.patch('/users/:id(\\d+)/suspend', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT id, suspended_at, seller_type, shop_hidden FROM users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: 'not_found' });
  const want = typeof req.body?.suspended === 'boolean' ? req.body.suspended : !u.suspended_at;
  if (want && protectedAccount(u)) return res.status(400).json({ error: 'protected_account' });
  const t = now();
  const next = want ? (u.suspended_at || t) : null;
  // One transaction: a ban whose posts stayed up, or an unban whose posts
  // stayed down, is the state nobody would think to look for.
  const listings = db.transaction(() => {
    db.prepare('UPDATE users SET suspended_at=? WHERE id=?').run(next, id);
    return want ? hideListingsOf(id, t) : restoreListingsOf(id, t);
  })();
  audit('admin', req.admin?.id ?? null, next ? 'user.suspend' : 'user.unsuspend', { kind: 'user', id },
    { from: req.body?.from || null, listings });
  res.json({ id, suspended_at: next, listings_hidden: want ? listings : 0, listings_restored: want ? 0 : listings });
});

// ─── overview / KPI dashboard ────────────────────────────────────────
// One round-trip that the dashboard's landing page renders into KPI
// cards + bar charts. All queries are cheap counts over indexed columns.
r.get('/overview', requireAdmin, (_req, res) => {
  const week = now() - 7 * 24 * 60 * 60 * 1000;
  const month = now() - 30 * 24 * 60 * 60 * 1000;

  const userTotals = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN is_guest=0 THEN 1 ELSE 0 END) AS real_users,
      SUM(CASE WHEN is_guest=1 THEN 1 ELSE 0 END) AS guests,
      SUM(CASE WHEN suspended_at IS NOT NULL THEN 1 ELSE 0 END) AS suspended,
      SUM(CASE WHEN registered_at >= ? THEN 1 ELSE 0 END) AS new_7d,
      SUM(CASE WHEN registered_at >= ? THEN 1 ELSE 0 END) AS new_30d
    FROM users
  `).get(week, month);

  const listingTotals = db.prepare(`
    SELECT
      SUM(CASE WHEN status='active'  THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status='sold'    THEN 1 ELSE 0 END) AS sold,
      SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END) AS expired,
      SUM(CASE WHEN status='removed' THEN 1 ELSE 0 END) AS removed,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_7d,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_30d
    FROM phone_listings
  `).get(week, month);

  const by_brand = db.prepare(`
    SELECT brand AS name, COUNT(*) AS count
    FROM phone_listings WHERE status='active'
    GROUP BY brand ORDER BY count DESC
  `).all();

  const by_governorate = db.prepare(`
    SELECT governorate AS name, COUNT(*) AS count
    FROM phone_listings WHERE status='active'
    GROUP BY governorate ORDER BY count DESC
  `).all();

  const by_condition = db.prepare(`
    SELECT condition AS name, COUNT(*) AS count
    FROM phone_listings WHERE status='active'
    GROUP BY condition ORDER BY count DESC
  `).all();

  const recent_listings = db.prepare(`
    SELECT l.id, l.brand, l.model, l.asking_price, l.governorate, l.created_at,
           u.display_name AS seller_name
    FROM phone_listings l
    JOIN users u ON u.id = l.seller_id
    WHERE l.status='active'
    ORDER BY l.created_at DESC LIMIT 8
  `).all();

  const recent_signups = db.prepare(`
    SELECT id, display_name, is_guest, created_at
    FROM users
    ORDER BY created_at DESC LIMIT 8
  `).all().map((u) => ({ ...u, is_guest: !!u.is_guest }));

  res.json({
    growth: growthAnalytics(db, now(), 30),
    // Buyer demand, beside the supply numbers rather than on a page of its
    // own: "310 active listings" and "42 open requests nobody answered" are
    // the same question asked from the two ends, and reading one without the
    // other is how a catalogue grows in the wrong direction.
    requests: requestOverview(db, modelNorm, { now: now() }),
    users: {
      total: userTotals.total || 0,
      real: userTotals.real_users || 0,
      guest: userTotals.guests || 0,
      suspended: userTotals.suspended || 0,
      new_7d: userTotals.new_7d || 0,
      new_30d: userTotals.new_30d || 0,
    },
    listings: {
      active: listingTotals.active || 0,
      sold: listingTotals.sold || 0,
      expired: listingTotals.expired || 0,
      removed: listingTotals.removed || 0,
      new_7d: listingTotals.new_7d || 0,
      new_30d: listingTotals.new_30d || 0,
    },
    by_brand,
    by_governorate,
    by_condition,
    recent_listings,
    recent_signups,
  });
});

// ─── device requests («أدور على…») ────────────────────────────────────
//
// The buyer-demand side of the console. Listings say what the site HAS;
// these say what people came looking for and could not find, which is the
// only signal that tells an operator what to import next.
//
// Every screen here answers one question in two halves, and the halves must
// not be merged: how many DEVICES already on the site match the request, and
// how many SELLERS actually answered it. Matched-with-no-offers is a
// broadcast that failed; no-match-at-all is stock we do not carry. Read as a
// single "unanswered" number they look identical and lead to opposite work.
//
// Read-only by design. A request belongs to the buyer who posted it, and the
// close/fulfil paths carry his own rate limits and notifications — an admin
// button that quietly reached past them is a bug waiting to be filed.

const REQUEST_LIST_LIMIT = 50;
const REQUEST_LIST_MAX = 200;
// `unmatched=1` cannot be expressed in SQL — the model fold runs in JS — so
// it filters a scanned window instead of the whole table. The response says
// when that window was hit rather than implying the site is smaller than it
// is.
const REQUEST_FILTER_SCAN = 500;

const REQUEST_STATUS_FILTERS = new Set(['live', 'open', 'fulfilled', 'closed', 'expired', 'all']);

r.get('/requests/summary', requireAdmin, (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  res.json(requestSummary(db, modelNorm, { now: now(), days }));
});

r.get('/requests', requireAdmin, (req, res) => {
  const t = now();
  const status = REQUEST_STATUS_FILTERS.has(String(req.query.status)) ? String(req.query.status) : 'live';
  const limit = Math.min(REQUEST_LIST_MAX, Math.max(1, Number(req.query.limit) || REQUEST_LIST_LIMIT));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const q = String(req.query.q || '').trim();

  const conds = [];
  const params = [];
  // 'live' is the default because it is the only status a seller can still
  // act on: `open` also contains rows the lazy expirer has not swept yet,
  // and the board already hides those.
  if (status === 'live') { conds.push('r.status=? AND r.expires_at > ?'); params.push('open', t); }
  else if (status !== 'all') { conds.push('r.status=?'); params.push(status); }

  const gov = normalizeGovernorate(req.query.governorate);
  if (gov) { conds.push('r.governorate=?'); params.push(gov); }

  const brand = String(req.query.brand || '').trim();
  if (brand) { conds.push('r.brand=?'); params.push(brand); }

  // Requests carrying an offer nobody can act on — a price typed in
  // thousands. The buyer sees «400 د.ع» on a phone worth 400,000 and
  // reasonably concludes the site is broken.
  if (req.query.invalid_offers === '1') {
    conds.push("EXISTS(SELECT 1 FROM request_offers o WHERE o.request_id=r.id AND o.status='sent' AND o.invalid_reason IS NOT NULL)");
  }

  // Posted with a ceiling far under what the device sells for. Nobody could
  // fill these, so «unanswered» is the wrong place to look for them.
  if (req.query.low_budget === '1') conds.push('COALESCE(r.low_budget,0)=1');

  if (req.query.unanswered === '1') {
    conds.push("NOT EXISTS(SELECT 1 FROM request_offers o WHERE o.request_id=r.id AND o.status='sent')");
  }

  // Same search surface the listings page offers, for the same reason: the
  // operator is holding a phone number from a complaint or a device name
  // from a chat, not a request id.
  if (q) {
    const like = `%${q}%`;
    const idMatch = /^\d+$/.test(q) ? 'r.id = ? OR ' : '';
    conds.push(`(${idMatch}r.brand LIKE ? OR r.model LIKE ? OR r.note LIKE ?
                 OR u.display_name LIKE ? OR u.phone LIKE ?
                 OR ${arabicNormalizeSql('r.model')} LIKE ?)`);
    if (idMatch) params.push(Number(q));
    params.push(like, like, like, like, like);
    params.push(`%${(expandQuery(q).pop() || q).toLowerCase().replace(/\s+/g, '')}%`);
  }

  const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM phone_requests r JOIN users u ON u.id=r.buyer_id${where}`)
    .get(...params).n;

  const sql = `SELECT ${REQUEST_COLS} FROM phone_requests r JOIN users u ON u.id=r.buyer_id${where}
               ORDER BY r.created_at DESC LIMIT ? OFFSET ?`;

  // The supply filters run after the fold, so they page in JS over a scanned
  // window. Everything else pages in SQL.
  const supplyFilter = req.query.unmatched === '1' ? 'unmatched'
    : (req.query.matched === '1' ? 'matched' : null);

  if (!supplyFilter) {
    const rows = db.prepare(sql).all(...params, limit, offset);
    return res.json({
      requests: decorateRequests(db, rows, modelNorm, { now: t }),
      total, limit, offset, scan_capped: false,
    });
  }

  const scanned = db.prepare(
    `SELECT ${REQUEST_COLS} FROM phone_requests r JOIN users u ON u.id=r.buyer_id${where}
      ORDER BY r.created_at DESC LIMIT ?`,
  ).all(...params, REQUEST_FILTER_SCAN + 1);
  const capped = scanned.length > REQUEST_FILTER_SCAN;
  const decorated = decorateRequests(db, scanned.slice(0, REQUEST_FILTER_SCAN), modelNorm, { now: t })
    .filter((x) => (supplyFilter === 'unmatched' ? x.matched_devices === 0 : x.matched_devices > 0));

  res.json({
    requests: decorated.slice(offset, offset + limit),
    total: decorated.length,
    limit,
    offset,
    scan_capped: capped,
  });
});

// One request in full: who asked, who answered, and every device on the site
// that could have answered — including whose it is, so "seven sellers hold
// this phone and none of them replied" is readable rather than inferred.
r.get('/requests/:id(\\d+)', requireAdmin, (req, res) => {
  const t = now();
  const row = db.prepare(
    `SELECT ${REQUEST_COLS} FROM phone_requests r JOIN users u ON u.id=r.buyer_id WHERE r.id=?`,
  ).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });

  const [request] = decorateRequests(db, [row], modelNorm, { now: t });

  const offers = db.prepare(`
    SELECT o.id, o.price, o.note, o.status, o.created_at, o.listing_id,
           u.id AS seller_id, u.display_name, u.shop_name, u.seller_type,
           u.governorate, u.phone, u.shop_phone, u.rating_avg, u.rating_count, u.verified
      FROM request_offers o JOIN users u ON u.id = o.seller_id
     WHERE o.request_id=?
     ORDER BY (o.status='sent') DESC, o.price ASC, o.created_at ASC
  `).all(row.id).map((o) => ({
    id: o.id,
    price: o.price,
    note: o.note || null,
    status: o.status,
    created_at: o.created_at,
    // How long the buyer waited for THIS answer. The list's median is built
    // from the first one; the spread is only visible per offer.
    waited_ms: o.created_at - row.created_at,
    above_budget: o.price > row.max_price,
    listing_id: o.listing_id ?? null,
    seller: {
      id: o.seller_id,
      name: o.seller_type === 'shop' ? (o.shop_name || o.display_name) : o.display_name,
      is_shop: o.seller_type === 'shop',
      governorate: o.governorate,
      phone: (o.seller_type === 'shop' ? o.shop_phone : null) || o.phone || null,
      rating_avg: o.rating_avg,
      rating_count: o.rating_count,
      verified: !!o.verified,
    },
  }));

  const matches = listingsAnsweringRequest(db, row, modelNorm, { limit: 60 });
  const ids = matches.map((m) => m.id);
  const sellers = new Map();
  const images = new Map();
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    for (const s of db.prepare(
      `SELECT u.id, u.display_name, u.shop_name, u.seller_type, u.phone, u.shop_phone
         FROM users u WHERE u.id IN (SELECT seller_id FROM phone_listings WHERE id IN (${marks}))`,
    ).all(...ids)) sellers.set(s.id, s);
    // The cover: SQLite's bare-column rule hands back the image_path from the
    // row MIN(position) picked, which is the gallery's first photo.
    for (const img of db.prepare(
      `SELECT listing_id, MIN(position) AS pos, image_path FROM listing_images
        WHERE listing_id IN (${marks}) GROUP BY listing_id`,
    ).all(...ids)) images.set(img.listing_id, img.image_path);
  }
  const answered = new Set(offers.filter((o) => o.status === 'sent').map((o) => o.seller.id));

  const matched_listings = matches.map((m) => {
    const s = sellers.get(m.seller_id);
    return {
      id: m.id,
      brand: m.brand,
      model: m.model,
      storage: m.storage ?? null,
      color: m.color ?? null,
      condition: m.condition ?? null,
      asking_price: m.asking_price,
      status: m.status,
      governorate: m.governorate,
      created_at: m.created_at,
      above_budget: m.above_budget,
      call_for_price: m.call_for_price,
      image_path: images.get(m.id) || null,
      seller: s ? {
        id: s.id,
        name: s.seller_type === 'shop' ? (s.shop_name || s.display_name) : s.display_name,
        is_shop: s.seller_type === 'shop',
        phone: (s.seller_type === 'shop' ? s.shop_phone : null) || s.phone || null,
      } : null,
      // The line that makes the screen worth opening: this seller holds the
      // phone the buyer asked for and said nothing.
      seller_answered: answered.has(m.seller_id),
    };
  });

  res.json({
    request,
    offers,
    matched_listings,
    stats: {
      matched_sellers: new Set(matches.map((m) => m.seller_id)).size,
      matched_sellers_answered: new Set(matches.map((m) => m.seller_id).filter((id) => answered.has(id))).size,
      // Drift between the denormalised counter the app renders and the rows
      // themselves. Zero everywhere means the create/withdraw paths are
      // holding; anything else is a bug with a request id attached to it.
      offer_count_drift: (request.offer_count_stored || 0) - request.offers,
    },
  });
});

// ─── import queue ─────────────────────────────────────────────────────
//
// Workflow:
//   1. Admin uploads a CSV (Facebook-marketplace scrape format) via
//      POST /admin/import/upload?source=<name>. Each row is parsed by
//      importParse.parseCsvRow and inserted as a pending job.
//   2. GET /admin/import/queue?status=pending returns the parsed jobs.
//   3. Admin edits any field via PATCH /admin/import/:id.
//   4. POST /admin/import/:id/approve creates the user (if needed,
//      keyed on phone) and the phone_listings row, marks the job
//      approved + links to listing_id.
//   5. POST /admin/import/:id/reject marks the job rejected.
//
// Naïve CSV parser inline below — no quotes-with-embedded-newlines
// support because the FB scrape format doesn't use them. Each line is
// split on commas honouring "..." quoted fields. If we ever need full
// RFC 4180 handling, swap in `csv-parse`.
function csvParseLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') { inQ = false; }
      else cur += c;
    } else {
      if (c === '"') inQ = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
  }
  out.push(cur);
  return out;
}
function csvParse(text) {
  // Split on actual line breaks — but a quoted cell can contain newlines.
  // We walk char-by-char to handle that. Reuses csvParseLine per row.
  const rows = [];
  let cur = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { inQ = !inQ; cur += c; }
    else if (c === '\n' && !inQ) { rows.push(cur); cur = ''; }
    else if (c === '\r' && !inQ) { /* skip */ }
    else cur += c;
  }
  if (cur.trim()) rows.push(cur);
  if (rows.length === 0) return [];
  const headers = csvParseLine(rows[0]);
  return rows.slice(1).map((line) => {
    const cells = csvParseLine(line);
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = cells[idx] ?? ''; });
    return obj;
  });
}

r.post('/import/upload', requireAdmin, csvUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_file' });
  const source = (req.query.source || req.body?.source || 'csv').toString().slice(0, 80);
  let text;
  try { text = req.file.buffer.toString('utf8'); }
  catch { return res.status(400).json({ error: 'not_utf8' }); }
  let rows;
  try { rows = csvParse(text); }
  catch (e) { return res.status(400).json({ error: 'csv_parse_failed', detail: String(e?.message || e) }); }
  if (rows.length === 0) return res.status(400).json({ error: 'empty_csv' });

  const ins = db.prepare(
    'INSERT INTO import_jobs(source, raw_json, parsed_json, status, created_at) VALUES(?,?,?,?,?)',
  );
  const t = now();
  const txn = db.transaction(() => {
    for (const row of rows) {
      const parsed = parseCsvRow(row);
      ins.run(source, JSON.stringify(row), JSON.stringify(parsed), 'pending', t);
    }
  });
  txn();
  res.json({ inserted: rows.length, source });
});

// Short-lived, upload-only token. Used by the FB-scrape pipeline: an
// admin browser session needs to POST images to the import endpoint
// from a cross-origin page (web.facebook.com) without carrying the
// long-lived admin Bearer token through the URL/JS. The admin pulls
// one of these via curl (Authorization header), then passes it to the
// in-page script as a query param.
//
// Scope: works only for POST /admin/import/:id/images (no other admin
// action). Lifetime: 30 minutes. Single-use: marked used on first
// successful upload. Stored in-memory (Map) — fine because admin
// sessions are short and a server restart simply invalidates pending
// tokens; the admin re-issues one.
const uploadTokens = new Map(); // token → { expiresAt, used: bool }
function newUploadToken() {
  const t = crypto.randomBytes(24).toString('hex');
  uploadTokens.set(t, { expiresAt: Date.now() + 30 * 60 * 1000, used: false });
  // Garbage-collect expired entries each issue, so the Map can't grow
  // unboundedly if an admin spams the endpoint.
  const cutoff = Date.now();
  for (const [k, v] of uploadTokens) {
    if (v.expiresAt < cutoff) uploadTokens.delete(k);
  }
  return t;
}
function consumeUploadToken(t) {
  const e = uploadTokens.get(t);
  if (!e) return false;
  if (e.expiresAt < Date.now()) { uploadTokens.delete(t); return false; }
  // Note: We deliberately do NOT mark used + delete here — the same
  // admin run uploads many images, and burning the token per-image
  // means re-issuing for every image. Instead the token expires by
  // wall-clock 30 min. Single-job batches finish in seconds.
  return true;
}

r.post('/import/upload-token', requireAdmin, (_req, res) => {
  res.json({ token: newUploadToken(), expires_in: 1800 });
});

// Attach images to a pending job. Files are saved to uploads/ with the
// same lst_<hex>.<ext> shape as listing images created via the mobile
// flow; the paths are appended to parsed.uploaded_images on the job.
// On approve the existing handler walks that array and inserts a row
// per image into listing_images.
//
// We deliberately accept multipart on a pending job *without* writing
// to listing_images directly — the job might still be edited/rejected,
// and we don't want orphaned listing_images pointing at a phantom
// listing_id. Storing the paths on the job lets them be discarded
// trivially on reject (or kept as audit, see comment in reject route).
// Middleware that accepts either:
//   - Authorization: Bearer <adminToken>  (normal admin auth)
//   - ?ut=<uploadToken>                   (short-lived alternate)
// Used only on the image-upload route so the FB-scrape pipeline can
// authenticate from web.facebook.com without exposing the admin token
// in URLs / JS.
function requireAdminOrUploadToken(req, res, next) {
  const ut = req.query.ut;
  if (ut && typeof ut === 'string' && consumeUploadToken(ut)) return next();
  return requireAdmin(req, res, next);
}

r.post('/import/:id(\\d+)/images', requireAdminOrUploadToken, imageUpload.array('images', 10), (req, res) => {
  const job = db.prepare('SELECT * FROM import_jobs WHERE id=?').get(req.params.id);
  // Clean up any files multer already wrote if the job lookup fails or
  // the job isn't pending — otherwise we leak orphan files on disk.
  const cleanupFiles = () => {
    for (const f of req.files || []) {
      try { fs.unlinkSync(f.path); } catch {}
    }
  };
  if (!job) { cleanupFiles(); return res.status(404).json({ error: 'not_found' }); }
  if (job.status !== 'pending') { cleanupFiles(); return res.status(400).json({ error: 'not_pending' }); }
  const parsed = JSON.parse(job.parsed_json || '{}');
  parsed.uploaded_images = parsed.uploaded_images || [];
  for (const f of req.files || []) {
    parsed.uploaded_images.push(`/uploads/${f.filename}`);
  }
  db.prepare('UPDATE import_jobs SET parsed_json=? WHERE id=?').run(JSON.stringify(parsed), job.id);
  res.json({ ok: true, uploaded: (req.files || []).length, images: parsed.uploaded_images });
});

// Remove one staged image from a pending job by its array index.
// Best-effort unlink — if the file is already gone (e.g. uploads/ got
// wiped) we still update the JSON to keep the queue consistent.
r.delete('/import/:id(\\d+)/images/:idx(\\d+)', requireAdmin, (req, res) => {
  const job = db.prepare('SELECT * FROM import_jobs WHERE id=?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'not_found' });
  if (job.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  const parsed = JSON.parse(job.parsed_json || '{}');
  const idx = parseInt(req.params.idx, 10);
  if (!Array.isArray(parsed.uploaded_images) || idx < 0 || idx >= parsed.uploaded_images.length) {
    return res.status(404).json({ error: 'image_not_found' });
  }
  const [removed] = parsed.uploaded_images.splice(idx, 1);
  if (removed && removed.startsWith('/uploads/')) {
    // path.resolve(removed) would escape the uploads dir; use basename
    // join so a malicious path can't traverse out.
    const filename = path.basename(removed);
    try { fs.unlinkSync(path.join(UPLOADS, filename)); } catch {}
  }
  db.prepare('UPDATE import_jobs SET parsed_json=? WHERE id=?').run(JSON.stringify(parsed), job.id);
  res.json({ ok: true });
});

r.get('/import/queue', requireAdmin, (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status)
    ? req.query.status : 'pending';
  const rows = db.prepare(
    `SELECT id, source, raw_json, parsed_json, status, notes, created_at,
            reviewed_at, listing_id
     FROM import_jobs WHERE status=? ORDER BY created_at DESC, id DESC LIMIT 500`,
  ).all(status);
  res.json(rows.map((row) => ({
    ...row,
    raw: JSON.parse(row.raw_json || '{}'),
    parsed: JSON.parse(row.parsed_json || '{}'),
  })));
});

r.patch('/import/:id(\\d+)', requireAdmin, (req, res) => {
  const job = db.prepare('SELECT * FROM import_jobs WHERE id=?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'not_found' });
  if (job.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  // Merge incoming fields into parsed_json. Whitelist keys so the
  // operator can't sneak in arbitrary listing columns via this PATCH.
  const allowed = ['phone', 'whatsapp', 'display_name', 'brand', 'model',
                   'storage', 'asking_price', 'governorate', 'city',
                   'description', 'image_urls', 'warnings'];
  const cur = JSON.parse(job.parsed_json || '{}');
  for (const k of allowed) {
    if (k in (req.body || {})) cur[k] = req.body[k];
  }
  db.prepare('UPDATE import_jobs SET parsed_json=? WHERE id=?')
    .run(JSON.stringify(cur), job.id);
  res.json({ ok: true, parsed: cur });
});

r.post('/import/:id(\\d+)/reject', requireAdmin, (req, res) => {
  const job = db.prepare('SELECT * FROM import_jobs WHERE id=?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'not_found' });
  if (job.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  const notes = (req.body?.notes || '').toString().slice(0, 500);
  db.prepare('UPDATE import_jobs SET status=?, notes=?, reviewed_at=? WHERE id=?')
    .run('rejected', notes || null, now(), job.id);
  res.json({ ok: true });
});

r.post('/import/:id(\\d+)/approve', requireAdmin, (req, res) => {
  const job = db.prepare('SELECT * FROM import_jobs WHERE id=?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'not_found' });
  if (job.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  const p = JSON.parse(job.parsed_json || '{}');

  // Validate the minimum required fields so we don't approve junk into
  // phone_listings. The admin must fix the row first.
  const missing = [];
  if (!p.phone) missing.push('phone');
  if (!p.brand) missing.push('brand');
  if (!p.model) missing.push('model');
  if (!Number.isInteger(p.asking_price) || p.asking_price <= 0) missing.push('asking_price');
  if (!p.governorate) missing.push('governorate');
  if (missing.length) return res.status(400).json({ error: 'missing_required', missing });

  // find-or-create the seller user keyed on phone (same logic as the
  // createUsersFromListingPhones.js migration). If a user with this
  // phone exists, reuse them; if not, create a non-guest account with
  // no password (phone-login is the only entry — same shape as the
  // batch-migrated accounts).
  let seller = db.prepare('SELECT * FROM users WHERE phone=?').get(p.phone);
  if (!seller) {
    const displayName = (p.display_name && p.display_name.trim())
      || `مستخدم ${p.phone.slice(-4)}`;
    const id = db.prepare(
      `INSERT INTO users(phone, password_hash, display_name, governorate,
                          seller_type, is_guest, created_at)
       VALUES(?, '', ?, ?, 'individual', 0, ?)`,
    ).run(p.phone, displayName.slice(0, 50), p.governorate, now()).lastInsertRowid;
    seller = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  }

  // Insert the listing. We don't have condition/battery_health from the
  // CSV — default condition='used' (most-common case for FB resale) and
  // leave the other detail fields null. The admin can edit the listing
  // later via the Listings page if needed.
  const TTL_MS = 730 * 24 * 60 * 60 * 1000; // 2 years, same as Samsung seed
  const t = now();
  const insListing = db.prepare(`
    INSERT INTO phone_listings(
      seller_id, brand, model, storage, color, condition,
      battery_health, warranty_status, accessories_json, asking_price,
      governorate, city, description, status,
      contact_phone, contact_whatsapp,
      created_at, expires_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const listingId = insListing.run(
    seller.id, p.brand, p.model, p.storage || null, null, 'used',
    null, null, '[]', p.asking_price,
    p.governorate, p.city || null, (p.description || '').slice(0, 4000), 'active',
    p.phone, p.whatsapp || null,
    t, t + TTL_MS, t,
  ).lastInsertRowid;

  // Attach any staged images uploaded via /admin/import/:id/images.
  // The files are already on disk under uploads/; we just need to
  // record one listing_images row per path with sequential position.
  if (Array.isArray(p.uploaded_images) && p.uploaded_images.length > 0) {
    const insImage = db.prepare(
      'INSERT INTO listing_images(listing_id, image_path, position, created_at) VALUES(?,?,?,?)',
    );
    p.uploaded_images.forEach((imgPath, idx) => {
      insImage.run(listingId, imgPath, idx, t);
    });
  }

  db.prepare('UPDATE import_jobs SET status=?, reviewed_at=?, listing_id=? WHERE id=?')
    .run('approved', t, listingId, job.id);
  res.json({
    ok: true,
    listing_id: listingId,
    seller_id: seller.id,
    images_attached: (p.uploaded_images || []).length,
  });
});

// ─── banners CRUD ────────────────────────────────────────────────────
// Promotional banners shown on the mobile feed (placement='home', injected
// at slot 2) and on brand-filtered views (placement='brand'; brand=NULL =
// "every brand", a brand name = that brand only). Image is uploaded to
// /uploads through the same multer pipeline as listing images. Public read
// surface is routes/banners.js (enabled rows only).
const BANNER_PLACEMENTS = new Set(['home', 'brand']);
// 'feed' is a VIRTUAL placement (in-feed slot every 5 listings): the table's
// CHECK only allows home|brand and SQLite can't extend one without a rebuild,
// so feed banners are stored as home + in_feed=1 and translated at the edges.
const bannerIn = (p) => (p === 'feed' ? { placement: 'home', in_feed: 1 } : { placement: p, in_feed: 0 });
const bannerOut = (row) => (row && Number(row.in_feed) === 1 ? { ...row, placement: 'feed' } : row);
const BANNER_LINK_TYPES = new Set(['listing', 'external']);

// Best-effort cleanup of a just-uploaded file when validation rejects the
// request — otherwise a bad POST/PATCH leaves an orphan in /uploads.
function dropUpload(file) {
  if (file && file.path) { try { fs.unlinkSync(file.path); } catch { /* ignore */ } }
}

// `enabled` arrives as a string from multipart create ('0'/'1') and as a
// JSON number/bool from the toggle PATCH (0/1, false/true) — treat all the
// falsey shapes as "off".
function isOff(v) {
  return v === 0 || v === '0' || v === false || v === 'false';
}

// A listing link must point at a real listing; an external link must be a
// plain http(s) URL. Returns an error code string, or null when valid.
function validateBannerLink(link_type, link_value) {
  if (!link_value) return 'bad_link';
  if (link_type === 'listing') {
    const lid = Number(link_value);
    if (!Number.isInteger(lid) || lid <= 0) return 'bad_link';
    const exists = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(lid);
    return exists ? null : 'listing_not_found';
  }
  return /^https?:\/\/.+/i.test(link_value) ? null : 'bad_link';
}

// ─── duplicate-photo fraud guard ─────────────────────────────────────
// The same image file (same SHA-256) uploaded by TWO DIFFERENT sellers is
// the classic stolen-photo scam. This groups such hashes and returns the
// clashing listings so an operator can judge which is the copy. Only
// active/reserved listings — a sold original legitimately sharing a photo
// with its own relist isn't fraud, and cross-SELLER is the real signal
// (one seller reusing a photo across their own ads is fine).
r.get('/duplicate-photos', requireAdmin, (_req, res) => {
  const clashes = db.prepare(
    `SELECT li.image_hash AS hash, COUNT(DISTINCT l.seller_id) AS sellers, COUNT(*) AS uses
       FROM listing_images li
       JOIN phone_listings l ON l.id = li.listing_id
      WHERE li.image_hash IS NOT NULL AND l.status IN ('active','reserved')
      GROUP BY li.image_hash
      HAVING sellers > 1
      ORDER BY sellers DESC, uses DESC
      LIMIT 100`,
  ).all();
  const out = clashes.map((c) => ({
    hash: c.hash,
    sellers: c.sellers,
    listings: db.prepare(
      `SELECT DISTINCT l.id, l.brand, l.model, l.asking_price, l.status, l.created_at,
              li.image_path, u.id AS seller_id, u.display_name AS seller_name, u.phone AS seller_phone
         FROM listing_images li
         JOIN phone_listings l ON l.id = li.listing_id
         LEFT JOIN users u ON u.id = l.seller_id
        WHERE li.image_hash = ? AND l.status IN ('active','reserved')
        ORDER BY l.created_at ASC`,
    ).all(c.hash),
  }));
  res.json(out);
});

// ─── listing videos: the review queue ────────────────────────────────
// A pending clip is invisible to buyers until someone here watches it and
// decides. Approve publishes it on the listing; reject deletes the file
// and clears the slot so the seller can try a different clip.
r.get('/videos', requireAdmin, (req, res) => {
  const status = ['pending', 'approved'].includes(req.query.status) ? req.query.status : 'pending';
  res.json(db.prepare(
    `SELECT l.id, l.brand, l.model, l.storage, l.asking_price, l.governorate,
            l.video_path, l.video_status, l.video_uploaded_at,
            u.display_name AS seller_name, u.phone AS seller_phone,
            (SELECT image_path FROM listing_images
              WHERE listing_id = l.id ORDER BY position ASC, id ASC LIMIT 1) AS cover_image
       FROM phone_listings l
       LEFT JOIN users u ON u.id = l.seller_id
      WHERE l.video_status = ?
      ORDER BY l.video_uploaded_at DESC LIMIT 200`,
  ).all(status));
});

r.post('/videos/:listingId(\\d+)/approve', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM phone_listings WHERE id=?').get(req.params.listingId);
  if (!row || !row.video_path) return res.status(404).json({ error: 'not_found' });
  db.prepare("UPDATE phone_listings SET video_status='approved', updated_at=? WHERE id=?").run(now(), row.id);
  if (row.seller_id && db.prepare('SELECT 1 FROM users WHERE id=?').get(row.seller_id)) {
    notify(row.seller_id, 'video.approved', { listing_id: row.id },
      { title: 'تمت الموافقة على الفيديو ✅', body: `${row.brand} ${row.model} — الفيديو ظاهر الآن على إعلانك` });
  }
  res.json({ ok: true });
});

r.post('/videos/:listingId(\\d+)/reject', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM phone_listings WHERE id=?').get(req.params.listingId);
  if (!row || !row.video_path) return res.status(404).json({ error: 'not_found' });
  // Delete the file, not just the flag — a rejected clip has no business
  // occupying droplet disk, and clearing the slot lets the seller retry.
  try { fs.unlinkSync(path.join(UPLOADS, path.basename(row.video_path))); } catch {}
  db.prepare('UPDATE phone_listings SET video_path=NULL, video_status=NULL, video_uploaded_at=NULL, updated_at=? WHERE id=?')
    .run(now(), row.id);
  if (row.seller_id && db.prepare('SELECT 1 FROM users WHERE id=?').get(row.seller_id)) {
    notify(row.seller_id, 'video.rejected', { listing_id: row.id },
      { title: 'لم تتم الموافقة على الفيديو', body: `${row.brand} ${row.model} — يمكنك رفع فيديو آخر من تعديل الإعلان` });
  }
  res.json({ ok: true });
});

r.get('/banners', requireAdmin, (_req, res) => {
  res.json(db.prepare('SELECT * FROM banners ORDER BY placement ASC, position ASC, id ASC').all().map(bannerOut));
});

// Per-banner impressions / clicks over a window, keyed by banner id so the
// dashboard can decorate its existing list rather than render a second one.
// Impressions arrive only from app builds that carry the beacon (0.3.3+),
// so first_impression_at is returned per banner — it is the honest "counting
// since" line, and before any beacon lands the whole map is simply empty.
r.get('/banners/analytics', requireAdmin, (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
  const since = Date.now() - days * 86400000;
  const rows = db.prepare(
    `SELECT banner_id,
            SUM(CASE WHEN type='banner_impression' THEN 1 ELSE 0 END) AS impressions,
            SUM(CASE WHEN type='banner_click' THEN 1 ELSE 0 END) AS clicks,
            MIN(CASE WHEN type='banner_impression' THEN created_at END) AS first_impression_at
       FROM events
      WHERE banner_id IS NOT NULL
        AND type IN ('banner_impression','banner_click')
        AND created_at >= ?
      GROUP BY banner_id`,
  ).all(since);
  res.json({ window_days: days, banners: rows });
});

r.post('/banners', requireAdmin, imageUpload.single('image'), (req, res) => {
  const b = req.body || {};
  const fail = (code) => { dropUpload(req.file); return res.status(400).json({ error: code }); };

  if (!req.file) return res.status(400).json({ error: 'image_required' });

  const reqPlacement = String(b.placement || '').trim();
  const { placement, in_feed } = bannerIn(reqPlacement);
  if (!BANNER_PLACEMENTS.has(placement)) return fail('bad_placement');

  // brand only applies to brand placement; blank = "every brand" (NULL).
  const brand = (placement === 'brand' && b.brand) ? String(b.brand).trim() : null;
  if (brand && !isBrand(brand)) return fail('bad_brand');

  // governorate applies to every placement; blank = all governorates (NULL).
  const govRaw = b.governorate ? String(b.governorate).trim() : '';
  const governorate = govRaw ? normalizeGovernorate(govRaw) : null;
  if (govRaw && !governorate) return fail('bad_governorate');

  const link_type = String(b.link_type || '').trim();
  if (!BANNER_LINK_TYPES.has(link_type)) return fail('bad_link_type');

  const link_value = String(b.link_value || '').trim();
  const linkErr = validateBannerLink(link_type, link_value);
  if (linkErr) return fail(linkErr);

  const lastPos = db.prepare('SELECT COALESCE(MAX(position),0) AS p FROM banners').get().p;
  const position = (b.position !== undefined && Number.isFinite(Number(b.position)) && Number(b.position) >= 0)
    ? Math.floor(Number(b.position)) : lastPos + 1;
  const enabled = isOff(b.enabled) ? 0 : 1;
  const image_path = `/uploads/${req.file.filename}`;

  const id = db.prepare(
    `INSERT INTO banners(placement, brand, governorate, image_path, link_type, link_value, enabled, position, created_at, in_feed)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(placement, brand, governorate, image_path, link_type, link_value, enabled, position, now(), in_feed).lastInsertRowid;

  res.json(bannerOut(db.prepare('SELECT * FROM banners WHERE id=?').get(id)));
});

r.patch('/banners/:id(\\d+)', requireAdmin, imageUpload.single('image'), (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM banners WHERE id=?').get(id);
  if (!row) { dropUpload(req.file); return res.status(404).json({ error: 'not_found' }); }

  const b = req.body || {};
  const fail = (code) => { dropUpload(req.file); return res.status(400).json({ error: code }); };
  const fields = [];
  const params = [];

  const reqPlacement = b.placement !== undefined ? String(b.placement).trim()
    : (Number(row.in_feed) === 1 ? 'feed' : row.placement);
  const { placement, in_feed } = bannerIn(reqPlacement);
  if (b.placement !== undefined) {
    if (!BANNER_PLACEMENTS.has(placement)) return fail('bad_placement');
    fields.push('placement=?'); params.push(placement);
    fields.push('in_feed=?'); params.push(in_feed);
  }
  if (b.brand !== undefined) {
    const brand = b.brand ? String(b.brand).trim() : null;
    if (brand && !isBrand(brand)) return fail('bad_brand');
    // brand is meaningless for the home placement — store NULL there.
    fields.push('brand=?'); params.push(placement === 'brand' ? brand : null);
  }
  if (b.governorate !== undefined) {
    const govRaw = b.governorate ? String(b.governorate).trim() : '';
    const governorate = govRaw ? normalizeGovernorate(govRaw) : null;
    if (govRaw && !governorate) return fail('bad_governorate');
    fields.push('governorate=?'); params.push(governorate);
  }
  const link_type = b.link_type !== undefined ? String(b.link_type).trim() : row.link_type;
  if (b.link_type !== undefined) {
    if (!BANNER_LINK_TYPES.has(link_type)) return fail('bad_link_type');
    fields.push('link_type=?'); params.push(link_type);
  }
  if (b.link_value !== undefined) {
    const linkErr = validateBannerLink(link_type, String(b.link_value).trim());
    if (linkErr) return fail(linkErr);
    fields.push('link_value=?'); params.push(String(b.link_value).trim());
  } else if (b.link_type !== undefined) {
    // Type changed but value left as-is — make sure the old value still fits.
    const linkErr = validateBannerLink(link_type, row.link_value);
    if (linkErr) return fail(linkErr);
  }
  if (b.enabled !== undefined) {
    fields.push('enabled=?'); params.push(isOff(b.enabled) ? 0 : 1);
  }
  if (b.position !== undefined) {
    const p = Number(b.position);
    if (!Number.isFinite(p) || p < 0) return fail('bad_position');
    fields.push('position=?'); params.push(Math.floor(p));
  }

  // A new file replaces the image; we unlink the old one after the update.
  let oldImage = null;
  if (req.file) {
    fields.push('image_path=?'); params.push(`/uploads/${req.file.filename}`);
    oldImage = row.image_path;
  }

  if (fields.length === 0) return res.json(row);
  db.prepare(`UPDATE banners SET ${fields.join(', ')} WHERE id=?`).run(...params, id);
  if (oldImage) { try { fs.unlinkSync(path.join(UPLOADS, path.basename(oldImage))); } catch { /* ignore */ } }
  res.json(bannerOut(db.prepare('SELECT * FROM banners WHERE id=?').get(id)));
});

r.delete('/banners/:id(\\d+)', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM banners WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  db.prepare('DELETE FROM banners WHERE id=?').run(id);
  try { fs.unlinkSync(path.join(UPLOADS, path.basename(row.image_path))); } catch { /* ignore */ }
  res.json({ ok: true });
});

// ─── featured-listing requests ───────────────────────────────────────
// Sellers transfer airtime to the owner and file a request (routes/features.js).
// The owner reconciles the transfer, then approves here — which pins the
// listing (featured_until + the boost schedule) — or rejects it.
const DAY_MS = 24 * 60 * 60 * 1000;

r.get('/feature-requests', requireAdmin, (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status)
    ? req.query.status : 'pending';
  const rows = db.prepare(
    `SELECT f.*, l.brand, l.model, l.asking_price, l.governorate, l.featured_until,
            l.created_at AS listing_created_at,
            u.display_name AS user_name, u.phone AS user_phone,
            (SELECT i.image_path FROM listing_images i
              WHERE i.listing_id = l.id ORDER BY i.position, i.id LIMIT 1) AS cover_image
     FROM feature_requests f
     JOIN phone_listings l ON l.id = f.listing_id
     JOIN users u ON u.id = f.user_id
     WHERE f.status=? ORDER BY f.created_at DESC LIMIT 300`,
  ).all(status);
  res.json(rows);
});

r.post('/feature-requests/:id(\\d+)/approve', requireAdmin, (req, res) => {
  const fr = db.prepare('SELECT * FROM feature_requests WHERE id=?').get(req.params.id);
  if (!fr) return res.status(404).json({ error: 'not_found' });
  if (fr.status !== 'pending') return res.status(400).json({ error: 'not_pending' });

  const applied = applyFeature(fr);
  if (!applied) return res.status(404).json({ error: 'listing_gone' });
  const { featured_until, at: t } = applied;
  db.prepare('UPDATE feature_requests SET status=?, reviewed_at=? WHERE id=?')
    .run('approved', t, fr.id);

  // Promotion bonus, credited on approval. Only for a request paid by real
  // transfer: crediting a wallet-funded purchase would let 5000 of credit buy
  // 10000 of credit, and then do it again. walletPost is idempotent on
  // (feature_request, id, promo_bonus), so a re-approval cannot double it.
  const tierDef = tierFor(fr.tier);
  const bonus = (tierDef?.bonus > 0 && fr.carrier !== 'balance') ? tierDef.bonus : 0;
  const credited = bonus > 0 && walletPost({
    userId: fr.user_id, delta: bonus, reason: 'promo_bonus',
    refType: 'feature_request', refId: fr.id, note: tierDef.label_ar,
    actor: `admin:${req.admin?.id ?? ''}`,
  });

  notify(fr.user_id, 'feature.approved',
    { listing_id: fr.listing_id, tier: fr.tier, featured_until, bonus: credited ? bonus : 0 },
    credited
      ? { title: 'تم تفعيل إعلانك المميّز ✨', body: `إعلانك الآن في أعلى القائمة · وأُضيف ${bonus.toLocaleString('en-US')} د.ع إلى رصيدك` }
      : { title: 'تم تفعيل إعلانك المميّز ✨', body: 'إعلانك الآن في أعلى القائمة' });

  res.json({ ok: true, listing_id: fr.listing_id, featured_until, bonus: credited ? bonus : 0 });
});

r.post('/feature-requests/:id(\\d+)/reject', requireAdmin, (req, res) => {
  const fr = db.prepare('SELECT * FROM feature_requests WHERE id=?').get(req.params.id);
  if (!fr) return res.status(404).json({ error: 'not_found' });
  if (fr.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  db.prepare('UPDATE feature_requests SET status=?, reviewed_at=? WHERE id=?')
    .run('rejected', now(), fr.id);
  notify(fr.user_id, 'feature.rejected', { listing_id: fr.listing_id },
    { title: 'طلب التمييز', body: 'لم تتم الموافقة على طلب تمييز إعلانك — تواصل معنا للمزيد' });
  res.json({ ok: true });
});

// ─── shops ────────────────────────────────────────────────────────────
// Shops are users with seller_type='shop'. Admin can list them, flag an
// account as a shop (find-or-create by phone), edit the shop profile, grant a
// featured window (shop_featured_until), or revert to an individual account.
// Set (or clear, with empty strings) a shop's merchant-panel login. The
// username must be unique across shops; the password is stored bcrypt-hashed
// and never readable back.
r.post('/shops/:id(\\d+)/dash-credentials', requireAdmin, (req, res) => {
  const shop = db.prepare("SELECT id FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'not_found' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username && !password) {
    db.prepare('UPDATE users SET shop_dash_username=NULL, shop_dash_password_hash=NULL WHERE id=?').run(shop.id);
    return res.json({ ok: true, cleared: true });
  }
  if (username.length < 3) return res.status(400).json({ error: 'bad_username' });
  if (password.length < 6) return res.status(400).json({ error: 'bad_password' });
  const taken = db.prepare('SELECT id FROM users WHERE shop_dash_username=? AND id != ?').get(username, shop.id);
  if (taken) return res.status(409).json({ error: 'username_taken' });
  db.prepare('UPDATE users SET shop_dash_username=?, shop_dash_password_hash=? WHERE id=?')
    .run(username, bcrypt.hashSync(password, 10), shop.id);
  res.json({ ok: true, username });
});

// ─── advanced-dashboard tier requests (spec §1, §3) ──────────────────
// The queue shows each request WITH its computed signals, so approval is a
// decision made against evidence rather than a name.
r.get('/tier-requests', requireAdmin, (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status)
    ? req.query.status : 'pending';
  const rows = db.prepare(`
    SELECT t.*, u.shop_name, u.display_name, u.governorate AS shop_governorate,
           u.phone AS account_phone, u.shop_tier, u.verified,
           -- The shop's stored flag, not the one typed on the form: this is
           -- the value qualification actually reads, so the evidence panel
           -- must show it or "qualifies" looks like it came from nowhere.
           COALESCE(u.shop_sells_new, 0) AS shop_sells_new,
           s.active_listings, s.listings_30d, s.contacts_30d,
           s.whatsapp_30d, s.chat_30d, s.call_30d, s.qualifies
      FROM shop_tier_requests t
      JOIN users u ON u.id = t.shop_id
      LEFT JOIN shop_signals s ON s.shop_id = t.shop_id
     WHERE t.status=? ORDER BY t.created_at DESC LIMIT 200
  `).all(status);
  // Shops flagged by the 60-day rule ride along — the spec asks for review,
  // not revocation, and this is where a human would look.
  const flagged = db.prepare(`
    SELECT u.id, u.shop_name, u.display_name, u.shop_tier_flagged_at,
           s.active_listings, s.listings_30d, s.contacts_30d
      FROM users u LEFT JOIN shop_signals s ON s.shop_id = u.id
     WHERE u.shop_tier='advanced' AND u.shop_tier_flagged_at IS NOT NULL
     ORDER BY u.shop_tier_flagged_at ASC LIMIT 50
  `).all();
  res.json({ requests: rows, flagged });
});

r.post('/tier-requests/:id(\\d+)/:action(approve|reject)', requireAdmin, (req, res) => {
  const tr = db.prepare('SELECT * FROM shop_tier_requests WHERE id=?').get(req.params.id);
  if (!tr) return res.status(404).json({ error: 'not_found' });
  if (tr.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  const approve = req.params.action === 'approve';
  const note = String(req.body?.note || '').trim().slice(0, 500) || null;
  const t = now();

  db.transaction(() => {
    db.prepare('UPDATE shop_tier_requests SET status=?, admin_note=?, reviewed_at=?, reviewed_by=? WHERE id=?')
      .run(approve ? 'approved' : 'rejected', note, t, req.admin?.id ?? null, tr.id);
    if (approve) {
      db.prepare(`UPDATE users SET shop_tier='advanced', shop_tier_state='approved',
                    shop_tier_reviewed_at=?, shop_tier_rejected_at=NULL, shop_tier_flagged_at=NULL
                  WHERE id=?`).run(t, tr.shop_id);
    } else {
      db.prepare(`UPDATE users SET shop_tier_state='rejected', shop_tier_reviewed_at=?,
                    shop_tier_rejected_at=? WHERE id=?`).run(t, t, tr.shop_id);
    }
  })();

  audit('admin', req.admin?.id ?? null, approve ? 'tier.approve' : 'tier.reject',
    { kind: 'shop', id: tr.shop_id }, { request_id: tr.id, note });
  // The approval message carries the panel's ADDRESS and what the tier
  // unlocks — see shopPanelInvite.js. Telling a merchant they have been
  // given a panel without saying where it is was the whole gap.
  if (approve) {
    // Push AND thread: the push says it happened, the thread is where the
    // address still is tomorrow.
    sendPanelInvite(tr.shop_id);
  } else {
    notify(tr.shop_id, 'shop.review.rejected', { kind: 'tier' }, {
      title: 'لم يُقبل طلب الترقية',
      body: note || 'تواصل معنا للتفاصيل.',
    });
  }
  res.json({ ok: true });
});

// ─── printed QR sticker requests ─────────────────────────────────────
// The fulfilment queue: who asked, where it goes, and a link to the exact
// page that gets printed. Each row carries the shop's address and phone
// because the operator hands both to the courier, and joining them here
// saves a second lookup per request.
r.get('/sticker-requests', requireAdmin, (req, res) => {
  const status = STICKER_STATUSES.includes(req.query.status) ? req.query.status : 'pending';
  const rows = db.prepare(`
    SELECT t.*, u.shop_name, u.display_name, u.governorate AS shop_governorate,
           u.phone AS account_phone, u.shop_phone, u.shop_whatsapp,
           u.shop_tier, u.verified,
           (SELECT COUNT(*) FROM shop_sticker_requests p
             WHERE p.shop_id = t.shop_id AND p.status='shipped') AS shipped_before
      FROM shop_sticker_requests t
      JOIN users u ON u.id = t.shop_id
     WHERE t.status=? ORDER BY t.created_at DESC LIMIT 200
  `).all(status);
  const counts = {};
  for (const s of STICKER_STATUSES) {
    counts[s] = db.prepare('SELECT COUNT(*) AS n FROM shop_sticker_requests WHERE status=?').get(s).n;
  }

  // The free-week claims ride along, whatever fulfilment state they are in —
  // they are a different decision (is the sticker really up?) made by the
  // same person on the same visit, and a shop can send the photo before we
  // have marked its sticker shipped.
  const proofs = db.prepare(`
    SELECT t.id, t.shop_id, t.proof_image_path, t.proof_at, t.proof_listings, t.proof_note,
           t.sticker_kind, t.status, u.shop_name, u.display_name,
           u.governorate AS shop_governorate, u.shop_phone, u.shop_whatsapp,
           u.shop_featured_until
      FROM shop_sticker_requests t
      JOIN users u ON u.id = t.shop_id
     WHERE t.proof_status='pending' ORDER BY t.proof_at ASC LIMIT 100
  `).all();

  const withEvidence = (r2) => ({
    ...r2,
    sticker_url: stickerPageUrl(r2.shop_id),
    // Live counts, read now rather than stored: both are the evidence the
    // operator is deciding on, and a snapshot would go stale in the queue.
    active_listings: activeListingCount(r2.shop_id),
    scans: stickerScans(r2.shop_id),
  });

  res.json({
    requests: rows.map(withEvidence),
    proofs: proofs.map(withEvidence),
    counts,
    reward: { days: REWARD_DAYS, min_listings: REWARD_MIN_LISTINGS },
  });
});

// The free week: grant it or send the shop back for a better photo.
r.post('/sticker-requests/:id(\\d+)/proof/:action(grant|reject)', requireAdmin, (req, res) => {
  const out = decideStickerProof(
    Number(req.params.id), req.params.action, req.admin?.id ?? null, req.body?.note || '',
  );
  if (out.error) return res.status(out.status).json(out);
  res.json(out);
});

r.post('/sticker-requests/:id(\\d+)/:action(printing|shipped|reject)', requireAdmin, (req, res) => {
  const out = advanceSticker(
    Number(req.params.id), req.params.action, req.admin?.id ?? null, req.body?.note || '',
  );
  if (out.error) return res.status(out.status).json(out);
  res.json({ ok: true });
});

// ─── the two-hour unanswered-chat WhatsApp ───────────────────────────
// Who it would write to RIGHT NOW, with the transport's own state beside
// them. This exists so the switch is never flipped blind: the first real run
// writes to strangers' WhatsApp from the business number, and a bad selection
// there is not something an apology fixes.
r.get('/chat-nudge/preview', requireAdmin, (_req, res) => {
  const at = Date.now();
  res.json({
    transport: utilityProvider(),
    enabled: getSetting('chat_nudge_enabled') === '1',
    dry_run: getSetting('chat_nudge_dry_run') !== '0',
    within_sending_hours: withinSendingHours(at),
    // The whole queue, not the next batch: the sweep's own limit is one per
    // run, and a preview that showed one name changing every quarter hour
    // read as a bug rather than as a queue.
    due: pendingNudges(db, at, { limit: 200, onlyNoPush: getSetting('chat_nudge_only_no_push') !== '0' }),
    // Messages, not ledger rows: a batched message writes one row for each
    // chat it named, and those are not extra sends.
    sent_so_far: db.prepare("SELECT COUNT(*) AS n FROM chat_nudges WHERE outcome != 'batched'").get().n,
    by_outcome: db.prepare('SELECT outcome, COUNT(*) AS n FROM chat_nudges GROUP BY outcome').all(),
  });
});

// What came of the reminders: opened within a day, answered, and how fast
// against the same kind of question before the reminders existed.
r.get('/chat-nudge/outcomes', requireAdmin, (req, res) => {
  const days = Math.min(365, Math.max(1, parseInt(String(req.query.days || '30'), 10) || 30));
  res.json(nudgeOutcomes(db, Date.now(), { days }));
});

// ─── linking the WhatsApp number ─────────────────────────────────────
// The one-time pairing. The dashboard polls this and draws the code; the
// operator scans it from the phone that owns 07502062804 (WhatsApp →
// Settings → Linked devices → Link a device). The session then lives in
// server/data/wa-auth and survives deploys.
//
// The QR is rendered HERE, with the qrcode dependency, and never handed to
// an external image service: the pairing string is a credential — whoever
// scans it links a device to the account — and posting it to a third party
// to be drawn would be posting the key.
r.get('/whatsapp/status', requireAdmin, async (_req, res) => {
  const st = botStatus();
  const qr = botQr();
  let qr_svg = null;
  if (qr) {
    try {
      qr_svg = await QRCode.toString(qr, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    } catch (e) { console.warn('[whatsapp] qr render failed', e?.message); }
  }
  res.set('Cache-Control', 'no-store').json({ ...st, qr_svg });
});

// Start connecting (and so start producing a QR) without waiting for the
// first message to need it.
r.post('/whatsapp/connect', requireAdmin, async (req, res) => {
  // A logged-out session will never connect again; clear it so this press
  // produces a fresh QR to scan instead of a dead end. Decided by the mark
  // on disk, not by in-memory state that can lag behind a fresh re-link —
  // wiping a session that was just scanned would undo the operator's work.
  if (botLoggedOut()) {
    unlinkBot();
    audit('admin', req.admin?.id ?? null, 'whatsapp.relink', { kind: 'system', id: 0 }, {});
  }
  // The operator asked, so do not sit out the retry wait.
  await startBot({ force: true });
  res.json(botStatus());
});

// Unlink: wipes the session so a different number can be paired. The phone
// side stays linked until it is removed there too, so say that.
r.post('/whatsapp/unlink', requireAdmin, (req, res) => {
  unlinkBot();
  audit('admin', req.admin?.id ?? null, 'whatsapp.unlink', { kind: 'system', id: 0 }, {});
  res.json({ ok: true, note: 'احذف «iQ Mobile» من الأجهزة المرتبطة بالهاتف أيضاً.' });
});

// One real message to one number — the only way to prove the Cloud API
// credentials, the template name and its parameter count all line up before
// a sweep sends dozens. Ignores the dry-run setting on purpose: a test that
// does not send tests nothing.
r.post('/chat-nudge/test', requireAdmin, async (req, res) => {
  const phone = String(req.body?.phone || '').trim();
  if (!phone) return res.status(400).json({ error: 'phone_required' });
  // user_id picks the wording: the text is hashed from the recipient's id
  // (whatsapp.js), so previewing a different variant means asking as a
  // different recipient. Without this the test could only ever show one of
  // the sixty-four.
  const out = await sendWhatsApp(
    phone,
    {
      name: String(req.body?.name || 'صاحب المتجر'),
      device: String(req.body?.device || 'iPhone 13'),
      waiting: Number(req.body?.waiting) || 1,
      userId: Number(req.body?.user_id) || 1,
      role: req.body?.role === 'buyer' ? 'buyer' : 'seller',
    },
    { dryRun: false },
  );
  audit('admin', req.admin?.id ?? null, 'chat_nudge.test', { kind: 'phone', id: 0 }, { phone, outcome: out.outcome });
  res.status(out.ok ? 200 : 502).json(out);
});

// Send a shop its panel link again.
//
// Two shops were promoted before the approval message carried the address,
// so they hold a tier they were never told how to reach. Also the answer to
// "the owner lost the link" — which, for a web panel reached from a phone
// notification, is a question that will keep being asked.
//
// Advanced shops only: the link works for any shop, but an invite listing
// bulk edit and quick replies sent to a shop that has neither is a promise
// the panel will not keep.
r.post('/shops/:id(\\d+)/panel-invite', requireAdmin, (req, res) => {
  const u = db.prepare("SELECT id, shop_tier FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!u) return res.status(404).json({ error: 'not_found' });
  if (u.shop_tier !== 'advanced') return res.status(400).json({ error: 'not_advanced' });

  sendPanelInvite(u.id);
  audit('admin', req.admin?.id ?? null, 'tier.panel_invite', { kind: 'shop', id: u.id }, {});
  res.json({ ok: true, panel_url: PANEL_URL });
});

// Manual grant / revoke, bypassing every signal (spec §1).
r.post('/shops/:id(\\d+)/tier', requireAdmin, (req, res) => {
  const tier = String(req.body?.tier || '');
  if (!['simple', 'advanced'].includes(tier)) return res.status(400).json({ error: 'bad_tier' });
  const u = db.prepare("SELECT id FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!u) return res.status(404).json({ error: 'not_found' });
  db.prepare('UPDATE users SET shop_tier=?, shop_tier_reviewed_at=?, shop_tier_flagged_at=NULL WHERE id=?')
    .run(tier, now(), u.id);
  audit('admin', req.admin?.id ?? null, tier === 'advanced' ? 'tier.grant' : 'tier.revoke',
    { kind: 'shop', id: u.id }, { manual: true });
  if (tier === 'advanced') {
    sendPanelInvite(u.id);
  } else {
    notify(u.id, 'shop.review.approved', { kind: 'tier' }, {
      title: 'تغيّرت صلاحيات لوحتك', body: 'راجعنا للتفاصيل.',
    });
  }
  res.json({ ok: true, tier });
});

// ─── customer chat console ───────────────────────────────────────────
// Every buyer/seller conversation in the marketplace, readable and
// answerable from the admin dashboard. Replies are sent AS THE SELLER
// account of that thread, which is how the operator app already answers
// store chats — the buyer sees one consistent counterpart.
r.get('/chats', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const rows = db.prepare(`
    SELECT c.*, b.display_name AS buyer_name, b.phone AS buyer_phone,
           se.display_name AS seller_name, se.shop_name AS seller_shop,
           l.brand, l.model, l.status AS listing_status
      FROM chats c
      JOIN users b ON b.id = c.buyer_id
      JOIN users se ON se.id = c.seller_id
      LEFT JOIN phone_listings l ON l.id = c.listing_id
     ORDER BY c.last_message_at DESC LIMIT 300
  `).all();
  const lastMsg = db.prepare(
    'SELECT sender_id, body, image_path, created_at FROM chat_messages WHERE chat_id=? ORDER BY created_at DESC LIMIT 1',
  );
  let out = rows.map((c) => {
    const m = lastMsg.get(c.id);
    return {
      id: c.id,
      buyer_id: c.buyer_id,
      buyer_name: c.buyer_name,
      seller_id: c.seller_id,
      seller_name: c.seller_shop || c.seller_name,
      listing_id: c.listing_id,
      listing_label: c.brand ? `${c.brand} ${c.model}` : null,
      listing_status: c.listing_status,
      last_message: m ? (m.body || '📷 صورة') : null,
      last_message_at: c.last_message_at,
      closed: !!c.closed_at,
      // Unread from the SELLER's side — the operator's question is always
      // "is a customer waiting on someone".
      awaiting_seller: !!(m && m.sender_id === c.buyer_id
        && (!c.seller_last_read_at || m.created_at > c.seller_last_read_at)),
    };
  });
  if (q) {
    out = out.filter((c) =>
      (c.buyer_name || '').toLowerCase().includes(q)
      || (c.seller_name || '').toLowerCase().includes(q)
      || (c.listing_label || '').toLowerCase().includes(q));
  }
  if (req.query.awaiting === '1') out = out.filter((c) => c.awaiting_seller);
  res.json(out);
});

r.get('/chats/:id(\\d+)/messages', requireAdmin, (req, res) => {
  const chat = db.prepare('SELECT * FROM chats WHERE id=?').get(req.params.id);
  if (!chat) return res.status(404).json({ error: 'not_found' });
  const rows = db.prepare(`
    SELECT m.id, m.chat_id, m.sender_id, m.body, m.image_path, m.created_at,
           u.display_name AS sender_name
      FROM chat_messages m JOIN users u ON u.id = m.sender_id
     WHERE m.chat_id=? ORDER BY m.created_at ASC LIMIT 500
  `).all(chat.id);
  // Who is in the thread, with what the operator needs to decide a ban.
  const parties = [['buyer', chat.buyer_id], ['seller', chat.seller_id]]
    .map(([role, id]) => ({ role, ...personCard(id) }));
  // When each report was filed, so the reader can see which messages came
  // before it.
  const reports = db.prepare(`
    SELECT id, reason, detail, status, reporter_id, created_at FROM reports
     WHERE target_kind='chat' AND target_id=? ORDER BY created_at ASC`).all(chat.id);
  res.json({ chat, messages: rows, parties, listing: postStrip(chat.listing_id), reports });
});

r.post('/chats/:id(\\d+)/messages', requireAdmin, (req, res) => {
  const chat = db.prepare('SELECT * FROM chats WHERE id=?').get(req.params.id);
  if (!chat) return res.status(404).json({ error: 'not_found' });
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'empty_message' });
  const t = now();
  const ins = db.prepare(
    'INSERT INTO chat_messages(chat_id, sender_id, body, image_path, masked, created_at) VALUES(?,?,?,NULL,0,?)',
  ).run(chat.id, chat.seller_id, body, t);
  db.prepare('UPDATE chats SET last_message_at=?, seller_last_read_at=? WHERE id=?').run(t, t, chat.id);
  const msg = db.prepare(`
    SELECT m.id, m.chat_id, m.sender_id, m.body, m.image_path, m.created_at,
           u.display_name AS sender_name
      FROM chat_messages m JOIN users u ON u.id = m.sender_id WHERE m.id=?
  `).get(ins.lastInsertRowid);
  notify(chat.buyer_id, 'chat.message', { chat_id: chat.id, message: msg }, {
    title: 'رسالة جديدة', body: body.slice(0, 80),
  });
  audit('admin', req.admin?.id ?? null, 'chat.reply', { kind: 'chat', id: chat.id });
  res.json(msg);
});

// Shop-level requests raised from the merchant panel: ميّز متجري (paid
// featuring) and توثيق (verification). Approving featuring extends
// shop_featured_until by the tier's days; approving verification sets the
// badge. Both notify the shop so it sees the result in its own app.
r.get('/shop-requests', requireAdmin, (_req, res) => {
  const feature = db.prepare(`
    SELECT f.*, u.shop_name, u.display_name, u.governorate
      FROM shop_feature_requests f JOIN users u ON u.id = f.shop_id
     WHERE f.status='pending' ORDER BY f.created_at DESC LIMIT 100`).all();
  const verification = db.prepare(`
    SELECT v.*, u.shop_name, u.display_name, u.governorate, u.shop_image_path,
           (SELECT COUNT(*) FROM shop_images si WHERE si.shop_id = u.id) AS gallery_count,
           u.shop_lat, u.shop_lng
      FROM shop_verification_requests v JOIN users u ON u.id = v.shop_id
     WHERE v.status='pending' ORDER BY v.created_at DESC LIMIT 100`).all();
  res.json({ feature, verification });
});

r.post('/shop-requests/feature/:id(\\d+)/:action(approve|reject)', requireAdmin, (req, res) => {
  const fr = db.prepare('SELECT * FROM shop_feature_requests WHERE id=?').get(req.params.id);
  if (!fr) return res.status(404).json({ error: 'not_found' });
  if (fr.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  const t = now();
  const approve = req.params.action === 'approve';
  db.prepare('UPDATE shop_feature_requests SET status=?, reviewed_at=? WHERE id=?')
    .run(approve ? 'approved' : 'rejected', t, fr.id);
  if (approve) {
    const cur = db.prepare('SELECT shop_featured_until FROM users WHERE id=?').get(fr.shop_id)?.shop_featured_until || 0;
    const base = Math.max(cur, t);
    db.prepare('UPDATE users SET shop_featured_until=? WHERE id=?')
      .run(base + fr.days * 86400000, fr.shop_id);
  }
  notify(fr.shop_id, approve ? 'shop.review.approved' : 'shop.review.rejected', { kind: 'feature' }, {
    title: approve ? 'تم تمييز متجرك ✨' : 'لم يُقبل طلب التمييز',
    body: approve ? `متجرك مميّز لمدة ${fr.days} يوم` : 'راجعنا الطلب — تواصل معنا للتفاصيل.',
  });
  res.json({ ok: true });
});

r.post('/shop-requests/verification/:id(\\d+)/:action(approve|reject)', requireAdmin, (req, res) => {
  const vr = db.prepare('SELECT * FROM shop_verification_requests WHERE id=?').get(req.params.id);
  if (!vr) return res.status(404).json({ error: 'not_found' });
  if (vr.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  const approve = req.params.action === 'approve';
  db.prepare('UPDATE shop_verification_requests SET status=?, reviewed_at=? WHERE id=?')
    .run(approve ? 'approved' : 'rejected', now(), vr.id);
  if (approve) db.prepare('UPDATE users SET verified=1 WHERE id=?').run(vr.shop_id);
  notify(vr.shop_id, approve ? 'shop.review.approved' : 'shop.review.rejected', { kind: 'verification' }, {
    title: approve ? 'تم توثيق متجرك ✔️' : 'لم يُقبل طلب التوثيق',
    body: approve ? 'شارة التوثيق ظهرت على صفحة متجرك.' : 'تأكد من الشعار والصور والموقع ثم أعد الطلب.',
  });
  res.json({ ok: true });
});

r.get('/shops', requireAdmin, (req, res) => {
  const q = req.query.q ? String(req.query.q).slice(0, 64) : '';
  let sql = `
    SELECT u.id, u.phone, u.display_name, u.shop_name, u.governorate, u.city,
           u.shop_phone, u.shop_whatsapp, u.shop_bio, u.shop_address,
           u.shop_image_path, u.profile_image_path, u.shop_featured_until, u.verified, u.created_at,
           COALESCE(u.shop_hidden,0) AS shop_hidden,
           COALESCE(u.shop_no_contact,0) AS shop_no_contact,
           COALESCE(u.shop_orders_enabled,0) AS shop_orders_enabled,
           COALESCE(u.shop_cod_enabled,1) AS shop_cod_enabled,
           u.shop_dash_username, u.shop_origin,
           COALESCE(u.shop_shipping_fee,5000) AS shop_shipping_fee,
           COALESCE(u.shop_delivery_days_min,2) AS shop_delivery_days_min,
           COALESCE(u.shop_delivery_days_max,4) AS shop_delivery_days_max,
           (SELECT COUNT(*) FROM phone_listings l
            WHERE l.seller_id = u.id AND l.status != 'removed') AS listing_count
    FROM users u WHERE u.seller_type='shop'`;
  const params = [];
  if (q) {
    sql += ' AND (u.phone LIKE ? OR u.display_name LIKE ? OR u.shop_name LIKE ?)';
    const like = '%' + q + '%';
    params.push(like, like, like);
  }
  sql += ' ORDER BY (CASE WHEN u.shop_featured_until > ? THEN 1 ELSE 0 END) DESC, u.created_at DESC LIMIT 300';
  params.push(now());
  res.json(db.prepare(sql).all(...params).map((u) => ({
    ...u,
    verified: !!u.verified,
    is_featured: !!(u.shop_featured_until && u.shop_featured_until > now()),
  })));
});

r.post('/shops', requireAdmin, (req, res) => {
  const phone = normalizeIraqiPhone(req.body?.phone);
  if (!phone) return res.status(400).json({ error: 'bad_phone' });
  const shop_name = String(req.body?.shop_name || '').trim().slice(0, 60);
  if (shop_name.length < 2) return res.status(400).json({ error: 'bad_shop_name' });
  const governorate = normalizeGovernorate(req.body?.governorate);
  if (!governorate) return res.status(400).json({ error: 'bad_governorate' });
  const shop_bio = req.body?.shop_bio ? String(req.body.shop_bio).trim().slice(0, 500) : null;
  const shop_address = req.body?.shop_address ? String(req.body.shop_address).trim().slice(0, 200) : null;
  const shop_phone = req.body?.shop_phone ? normalizeIraqiPhone(req.body.shop_phone) : null;
  const shop_whatsapp = req.body?.shop_whatsapp ? normalizeIraqiPhone(req.body.shop_whatsapp) : null;

  let user = db.prepare('SELECT * FROM users WHERE phone=?').get(phone);
  const t = now();
  if (!user) {
    const id = db.prepare(
      `INSERT INTO users(phone, password_hash, display_name, governorate,
                          seller_type, is_guest, created_at,
                          shop_name, shop_bio, shop_phone, shop_whatsapp, shop_address, shop_created_at,
                          shop_origin)
       VALUES(?, '', ?, ?, 'shop', 0, ?, ?, ?, ?, ?, ?, ?, 'admin')`,
    ).run(phone, shop_name, governorate, t, shop_name, shop_bio, shop_phone, shop_whatsapp, shop_address, t).lastInsertRowid;
    user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  } else {
    db.prepare(
      `UPDATE users SET seller_type='shop', shop_name=?, shop_bio=?, shop_phone=?,
              shop_whatsapp=?, shop_address=?, governorate=?,
              shop_created_at=COALESCE(shop_created_at, ?),
              shop_origin=COALESCE(shop_origin, 'admin')
       WHERE id=?`,
    ).run(shop_name, shop_bio, shop_phone, shop_whatsapp, shop_address, governorate, t, user.id);
    user = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
  }
  res.json({ ok: true, id: user.id });
});

r.patch('/shops/:id(\\d+)', requireAdmin, (req, res) => {
  const u = db.prepare("SELECT * FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!u) return res.status(404).json({ error: 'not_found' });
  const fields = [];
  const params = [];
  const b = req.body || {};
  if (b.shop_name !== undefined) {
    const v = String(b.shop_name).trim().slice(0, 60);
    if (v.length < 2) return res.status(400).json({ error: 'bad_shop_name' });
    fields.push('shop_name=?'); params.push(v);
  }
  if (b.shop_bio !== undefined) { fields.push('shop_bio=?'); params.push(b.shop_bio ? String(b.shop_bio).trim().slice(0, 500) : null); }
  if (b.shop_address !== undefined) { fields.push('shop_address=?'); params.push(b.shop_address ? String(b.shop_address).trim().slice(0, 200) : null); }
  if (b.shop_phone !== undefined) {
    const p = b.shop_phone ? normalizeIraqiPhone(b.shop_phone) : null;
    if (b.shop_phone && !p) return res.status(400).json({ error: 'bad_shop_phone' });
    fields.push('shop_phone=?'); params.push(p);
  }
  if (b.shop_whatsapp !== undefined) {
    const p = b.shop_whatsapp ? normalizeIraqiPhone(b.shop_whatsapp) : null;
    if (b.shop_whatsapp && !p) return res.status(400).json({ error: 'bad_shop_whatsapp' });
    fields.push('shop_whatsapp=?'); params.push(p);
  }
  if (b.shop_phones !== undefined) {
    const list = parseShopPhones(b.shop_phones);
    fields.push('shop_phones=?'); params.push(JSON.stringify(list));
    fields.push('shop_phone=?'); params.push(list[0] || null); // keep legacy primary in sync
  }
  if (b.shop_facebook !== undefined) { fields.push('shop_facebook=?'); params.push(sanitizeUrl(b.shop_facebook)); }
  if (b.shop_instagram !== undefined) { fields.push('shop_instagram=?'); params.push(sanitizeUrl(b.shop_instagram)); }
  if (b.shop_hidden !== undefined) { fields.push('shop_hidden=?'); params.push(b.shop_hidden ? 1 : 0); }
  if (b.shop_no_contact !== undefined) { fields.push('shop_no_contact=?'); params.push(b.shop_no_contact ? 1 : 0); }
  // 'admin' = call button only on the shop page and its listings; 'self' =
  // every channel the shop allows. Null clears to the pre-column default
  // (reads as self). See contactChannels.js.
  if (b.shop_origin !== undefined) {
    const v = b.shop_origin == null || b.shop_origin === '' ? null : String(b.shop_origin);
    if (v !== null && v !== 'admin' && v !== 'self') return res.status(400).json({ error: 'bad_shop_origin' });
    fields.push('shop_origin=?'); params.push(v);
  }
  // Delegate the shop's inbox to a personal account, addressed by phone
  // (that's what the operator knows — nobody knows their own user id).
  // Empty string clears the delegation. The target must be an existing,
  // different account: pointing a shop at itself would make notify()'s
  // fan-out a no-op in the best case and a loop risk in the worst.
  if (b.shop_manager_phone !== undefined) {
    if (!b.shop_manager_phone) { fields.push('shop_manager_id=?'); params.push(null); }
    else {
      const p = normalizeIraqiPhone(b.shop_manager_phone);
      const mgr = p && db.prepare('SELECT id FROM users WHERE phone=?').get(p);
      if (!mgr) return res.status(400).json({ error: 'manager_not_found' });
      if (mgr.id === u.id) return res.status(400).json({ error: 'manager_is_shop' });
      fields.push('shop_manager_id=?'); params.push(mgr.id);
    }
  }
  // Storefront mode: add-to-cart + COD checkout on this shop's listings.
  if (b.shop_cod_enabled !== undefined) {
    fields.push('shop_cod_enabled=?'); params.push(b.shop_cod_enabled ? 1 : 0);
  }
  if (b.shop_orders_enabled !== undefined) {
    fields.push('shop_orders_enabled=?'); params.push(b.shop_orders_enabled ? 1 : 0);
  }
  if (b.shop_shipping_fee !== undefined) {
    const fee = Math.round(Number(b.shop_shipping_fee));
    // 0 is legitimate (free delivery); negative or non-numeric is not.
    if (!Number.isFinite(fee) || fee < 0) return res.status(400).json({ error: 'bad_shipping_fee' });
    fields.push('shop_shipping_fee=?'); params.push(fee);
  }
  // Delivery window in days. Stated to the buyer beside the fee, because
  // "how much" was answered three times over and "when" never once.
  for (const [key, col] of [['shop_delivery_days_min', 'shop_delivery_days_min'],
                            ['shop_delivery_days_max', 'shop_delivery_days_max']]) {
    if (b[key] === undefined) continue;
    const d = Math.round(Number(b[key]));
    if (!Number.isFinite(d) || d < 1 || d > 60) return res.status(400).json({ error: 'bad_delivery_days' });
    fields.push(`${col}=?`); params.push(d);
  }
  if (b.shop_delivery_days_min !== undefined && b.shop_delivery_days_max !== undefined
      && Number(b.shop_delivery_days_min) > Number(b.shop_delivery_days_max)) {
    return res.status(400).json({ error: 'bad_delivery_range' });
  }
  if (b.governorate !== undefined) {
    const g = normalizeGovernorate(b.governorate);
    if (!g) return res.status(400).json({ error: 'bad_governorate' });
    fields.push('governorate=?'); params.push(g);
  }
  // featured_days: number of days to feature from now (0 / null clears it).
  if (b.featured_days !== undefined) {
    const d = Number(b.featured_days);
    if (!Number.isFinite(d) || d < 0) return res.status(400).json({ error: 'bad_featured_days' });
    fields.push('shop_featured_until=?'); params.push(d > 0 ? now() + d * DAY_MS : null);
  }
  if (fields.length === 0) return res.json({ ok: true });
  params.push(u.id);
  db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id=?`).run(...params);
  res.json({ ok: true });
});

// Admin-managed shop price-list images (append / remove). Mirrors the
// self-serve /shops/me/images endpoints but keyed by shop id.
r.post('/shops/:id(\\d+)/images', requireAdmin, imageUpload.array('images', 12), (req, res) => {
  const cleanup = () => { for (const f of req.files || []) { try { fs.unlinkSync(f.path); } catch {} } };
  const u = db.prepare("SELECT id FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!u) { cleanup(); return res.status(404).json({ error: 'not_found' }); }
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'no_files' });
  const existing = db.prepare('SELECT COUNT(*) AS n FROM shop_images WHERE shop_id=?').get(u.id).n;
  if (existing + req.files.length > 20) { cleanup(); return res.status(400).json({ error: 'too_many_images' }); }
  const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS p FROM shop_images WHERE shop_id=?').get(u.id).p;
  const ins = db.prepare('INSERT INTO shop_images(shop_id, image_path, position, created_at) VALUES(?,?,?,?)');
  const t = now();
  req.files.forEach((f, i) => ins.run(u.id, '/uploads/' + f.filename, maxPos + 1 + i, t));
  res.json({ ok: true, images: shopImages(u.id) });
});

r.delete('/shops/:id(\\d+)/images/:imgId(\\d+)', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT id, image_path FROM shop_images WHERE id=? AND shop_id=?').get(req.params.imgId, req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  db.prepare('DELETE FROM shop_images WHERE id=?').run(row.id);
  try { fs.unlinkSync(path.join(UPLOADS, path.basename(row.image_path))); } catch {}
  res.json({ ok: true, images: shopImages(req.params.id) });
});

// Ingest a shop image (logo or gallery) from a remote URL. The server
// fetches the bytes itself, so it isn't subject to the browser's CORS wall
// on Facebook's CDN — used to seed a shop's page from its public FB photos.
// `as:'logo'` sets shop_image_path; anything else appends to the shop_images
// gallery (price-list boards). Validates content-type is a real image and
// writes it under the shared lst_<hex> filename shape.
r.post('/shops/:id(\\d+)/ingest-image', requireAdmin, async (req, res) => {
  const u = db.prepare("SELECT id FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!u) return res.status(404).json({ error: 'not_found' });
  const url = String(req.body?.url || '').trim();
  const as = req.body?.as === 'logo' ? 'logo' : 'gallery';
  if (!/^https:\/\/\S+$/i.test(url)) return res.status(400).json({ error: 'bad_url' });
  const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IQMobileBot/1.0)' }, redirect: 'follow' });
    if (!resp.ok) return res.status(400).json({ error: 'fetch_failed', status: resp.status });
    const ctype = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!MIME_EXT[ctype]) return res.status(400).json({ error: 'not_image', ctype });
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100 || buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'bad_size', bytes: buf.length });
    const filename = 'lst_' + crypto.randomBytes(12).toString('hex') + MIME_EXT[ctype];
    fs.writeFileSync(path.join(UPLOADS, filename), buf);
    // Store the public URL prefix the app resolves via fullImageUrl
    // (getBaseUrl()+path), same shape as listing images: /uploads/<file>.
    const storedPath = '/uploads/' + filename;
    if (as === 'logo') {
      db.prepare('UPDATE users SET shop_image_path=? WHERE id=?').run(storedPath, u.id);
      return res.json({ ok: true, as, image_path: storedPath });
    }
    const existing = db.prepare('SELECT COUNT(*) AS n FROM shop_images WHERE shop_id=?').get(u.id).n;
    if (existing >= 20) { try { fs.unlinkSync(path.join(UPLOADS, filename)); } catch {} return res.status(400).json({ error: 'too_many_images' }); }
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS p FROM shop_images WHERE shop_id=?').get(u.id).p;
    db.prepare('INSERT INTO shop_images(shop_id, image_path, position, created_at) VALUES(?,?,?,?)').run(u.id, storedPath, maxPos + 1, now());
    return res.json({ ok: true, as, image_path: storedPath, images: shopImages(u.id) });
  } catch (e) {
    return res.status(500).json({ error: 'ingest_failed', message: String((e && e.message) || e).slice(0, 200) });
  }
});

// Pull a device photo into a listing from a URL. Same hygiene as the shop
// ingest above (https only, real image content-type, size bounds) — used to
// give catalogue-style listings a product shot when the source had none.
// `replace` swaps the existing photos rather than appending, so re-running a
// backfill doesn't stack duplicates.
r.post('/listings/:id(\\d+)/ingest-image', requireAdmin, async (req, res) => {
  const l = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not_found' });
  const url = String(req.body?.url || '').trim();
  if (!/^https:\/\/\S+$/i.test(url)) return res.status(400).json({ error: 'bad_url' });
  const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IQMobileBot/1.0)' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) return res.status(400).json({ error: 'fetch_failed', status: resp.status });
    const ctype = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!MIME_EXT[ctype]) return res.status(400).json({ error: 'not_image', ctype });
    const buf = Buffer.from(await resp.arrayBuffer());
    // Lower bound is deliberately well above the shop ingest's: search results
    // sometimes hand back a tracking pixel or a spinner, and those pass the
    // content-type check while being useless as a product photo.
    if (buf.length < 4000 || buf.length > 8 * 1024 * 1024) {
      return res.status(400).json({ error: 'bad_size', bytes: buf.length });
    }
    const filename = 'lst_' + crypto.randomBytes(12).toString('hex') + MIME_EXT[ctype];
    fs.writeFileSync(path.join(UPLOADS, filename), buf);
    const storedPath = '/uploads/' + filename;
    if (req.body?.replace) {
      for (const old of db.prepare('SELECT image_path FROM listing_images WHERE listing_id=?').all(l.id)) {
        if (old.image_path?.startsWith('/uploads/')) {
          try { fs.unlinkSync(path.join(UPLOADS, path.basename(old.image_path))); } catch {}
        }
      }
      db.prepare('DELETE FROM listing_images WHERE listing_id=?').run(l.id);
    }
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS p FROM listing_images WHERE listing_id=?').get(l.id).p;
    db.prepare('INSERT INTO listing_images(listing_id, image_path, position, created_at) VALUES(?,?,?,?)')
      .run(l.id, storedPath, maxPos + 1, now());
    db.prepare('UPDATE phone_listings SET updated_at=? WHERE id=?').run(now(), l.id);
    return res.json({ ok: true, listing_id: l.id, image_path: storedPath, bytes: buf.length });
  } catch (e) {
    return res.status(500).json({ error: 'ingest_failed', message: String((e && e.message) || e).slice(0, 200) });
  }
});

// Set/replace a shop's logo (shop_image_path) from an uploaded file. Stored
// with the /uploads/ prefix the app resolves via fullImageUrl.
r.post('/shops/:id(\\d+)/logo', requireAdmin, imageUpload.single('image'), (req, res) => {
  const u = db.prepare("SELECT id, shop_image_path FROM users WHERE id=? AND seller_type='shop'").get(req.params.id);
  if (!u) { if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} } return res.status(404).json({ error: 'not_found' }); }
  if (!req.file) return res.status(400).json({ error: 'no_file' });
  // Drop the previous logo file (only if it lived in our uploads dir).
  if (u.shop_image_path && u.shop_image_path.startsWith('/uploads/')) {
    try { fs.unlinkSync(path.join(UPLOADS, path.basename(u.shop_image_path))); } catch {}
  }
  const p = '/uploads/' + req.file.filename;
  db.prepare('UPDATE users SET shop_image_path=? WHERE id=?').run(p, u.id);
  res.json({ ok: true, image_path: p });
});

r.post('/shops/:id(\\d+)/unshop', requireAdmin, (req, res) => {
  const u = db.prepare('SELECT id FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'not_found' });
  db.prepare("UPDATE users SET seller_type='individual', shop_featured_until=NULL WHERE id=?").run(u.id);
  res.json({ ok: true });
});

// Shops registered since a timestamp — drives the dashboard's "new shop"
// notification. The client passes the last-seen shop_created_at it has, and
// gets back anything newer. shop_created_at is stamped once, on first
// registration, so this is exactly the "a new shop just joined" signal.
r.get('/shops/recent', requireAdmin, (req, res) => {
  const since = Number(req.query.since) || 0;
  const shops = db.prepare(
    `SELECT id, shop_name, display_name, governorate, phone, shop_created_at
     FROM users
     WHERE seller_type='shop' AND shop_created_at IS NOT NULL AND shop_created_at > ?
     ORDER BY shop_created_at DESC LIMIT 50`,
  ).all(since);
  res.json({ shops, count: shops.length });
});

// ─── Contact & Demand analytics ──────────────────────────────────────
// One endpoint feeds the whole "تحليل التواصل والطلب" page so it re-fetches
// once per filter change. Query params:
//   period      = today | 7d | 30d   (rolling window over ACTIVITY)
//   governorate = optional English gov name
//   brand       = optional brand name
//
// Model:
//   • Base listing set = all non-removed listings (gov/brand filtered). Not
//     period-bound — a listing from weeks ago can still be contacted today.
//   • Contact = chat (from `chats`, retroactive) + call + WhatsApp (from
//     `events`; those two stay 0 until the app ships tap-reporting).
//   • Demand (searches) is global (period only) — tying a free-text search
//     to a governorate/brand isn't meaningful, and the spec asked for that
//     linkage only "لو أمكن".
r.get('/analytics', requireAdmin, (req, res) => {
  const DAYS = { today: 1, '7d': 7, '30d': 30 };
  const period = DAYS[req.query.period] ? req.query.period : '7d';
  const since = Date.now() - DAYS[period] * 86400000;

  const gov = normalizeGovernorate(req.query.governorate) || null;
  const brand = req.query.brand && isBrand(String(req.query.brand)) ? String(req.query.brand) : null;

  // Base listing filter (shared shape for the listing-anchored sections).
  const lConds = ["l.status != 'removed'"];
  const lp = {};
  if (gov) { lConds.push('l.governorate = @gov'); lp.gov = gov; }
  if (brand) { lConds.push('l.brand = @brand'); lp.brand = brand; }
  const lWhere = lConds.join(' AND ');

  const listings = db.prepare(
    `SELECT l.id, l.brand, l.model, l.governorate, l.status, l.created_at, l.sold_at,
            u.display_name AS seller_name, u.phone AS seller_phone
     FROM phone_listings l JOIN users u ON u.id = l.seller_id
     WHERE ${lWhere}`,
  ).all(lp);
  const byId = new Map(listings.map((l) => [l.id, { ...l, calls: 0, whatsapps: 0, chats: 0 }]));

  // Chat contact — retroactive, straight from the chats table.
  for (const c of db.prepare('SELECT listing_id, COUNT(*) AS n FROM chats WHERE created_at >= ? GROUP BY listing_id').all(since)) {
    const row = byId.get(c.listing_id); if (row) row.chats = c.n;
  }
  // Call / WhatsApp contact — from the event log.
  for (const e of db.prepare(
    "SELECT listing_id, type, COUNT(*) AS n FROM events WHERE type IN ('contact_call','contact_whatsapp') AND created_at >= ? GROUP BY listing_id, type",
  ).all(since)) {
    const row = byId.get(e.listing_id); if (!row) continue;
    if (e.type === 'contact_call') row.calls = e.n; else row.whatsapps = e.n;
  }

  const rows = [...byId.values()].map((l) => ({ ...l, total: l.calls + l.whatsapps + l.chats }));
  const withContact = rows.filter((l) => l.total > 0);
  const totalContacts = rows.reduce((a, l) => a + l.total, 0);
  // Sold WITHIN THE SELECTED PERIOD. This used to be a plain
  // `status === 'sold'` count over every listing ever, so the KPI showed
  // the same all-time number whether you picked today, 7d or 30d while
  // every metric beside it moved — it looked broken because it was.
  // Rows sold before sold_at existed carry a backfilled approximation
  // (see db.js); `sold_total` is the honest all-time figure.
  const soldCount = rows.filter((l) => l.status === 'sold' && l.sold_at && l.sold_at >= since).length;
  const soldTotal = rows.filter((l) => l.status === 'sold').length;

  const kpis = {
    total_listings: rows.length,
    listings_with_contact: withContact.length,
    listings_with_contact_pct: rows.length ? Math.round((withContact.length / rows.length) * 1000) / 10 : 0,
    listings_without_contact: rows.length - withContact.length,
    avg_contact_attempts: rows.length ? Math.round((totalContacts / rows.length) * 100) / 100 : 0,
    sold_count: soldCount,
    sold_total: soldTotal,
  };

  // Most-contacted listings (the engaged ones), and the at-risk list of
  // ACTIVE listings with zero contact — oldest first, since a listing that's
  // sat longest without a single tap is the seller most likely to give up.
  const contact_per_listing = withContact
    .sort((a, b) => b.total - a.total)
    .slice(0, 50)
    .map((l) => ({ id: l.id, brand: l.brand, model: l.model, governorate: l.governorate, calls: l.calls, whatsapps: l.whatsapps, chats: l.chats, total: l.total }));

  const noContactAll = rows.filter((l) => l.status === 'active' && l.total === 0)
    .sort((a, b) => a.created_at - b.created_at);
  const listings_without_contact = noContactAll.slice(0, 100)
    .map((l) => ({ id: l.id, brand: l.brand, model: l.model, governorate: l.governorate, seller_name: l.seller_name, seller_phone: l.seller_phone, created_at: l.created_at }));

  // ── Demand (global, period only) ──
  const top_searches = db.prepare(
    "SELECT query, COUNT(*) AS n FROM events WHERE type='search_submit' AND created_at >= ? AND query IS NOT NULL AND query != '' GROUP BY query ORDER BY n DESC LIMIT 25",
  ).all(since);
  const zero_result_searches = db.prepare(
    "SELECT query, COUNT(*) AS n FROM events WHERE type='search_submit' AND created_at >= ? AND result_count = 0 AND query IS NOT NULL AND query != '' GROUP BY query ORDER BY n DESC LIMIT 25",
  ).all(since);

  // Most-viewed — join view events back to current listings, honouring the
  // gov/brand filter through the listing set.
  const viewRows = db.prepare(
    "SELECT listing_id, COUNT(*) AS n FROM events WHERE type='view' AND created_at >= ? GROUP BY listing_id ORDER BY n DESC",
  ).all(since);
  const most_viewed = [];
  for (const v of viewRows) {
    const l = byId.get(v.listing_id);
    if (!l) continue; // filtered out by gov/brand, or a since-removed listing
    most_viewed.push({ id: l.id, brand: l.brand, model: l.model, governorate: l.governorate, views: v.n });
    if (most_viewed.length >= 20) break;
  }

  // Sellers who registered (real accounts) but never posted a live listing —
  // the nudge list. Not gov/brand or period bound (they have no listings).
  const sellersWithout = db.prepare(
    `SELECT u.id, u.display_name, u.phone, u.created_at
     FROM users u
     WHERE u.is_guest = 0
       AND NOT EXISTS (SELECT 1 FROM phone_listings l WHERE l.seller_id = u.id AND l.status != 'removed')
     ORDER BY u.created_at DESC LIMIT 100`,
  ).all();
  const sellersWithoutTotal = db.prepare(
    `SELECT COUNT(*) AS n FROM users u
     WHERE u.is_guest = 0
       AND NOT EXISTS (SELECT 1 FROM phone_listings l WHERE l.seller_id = u.id AND l.status != 'removed')`,
  ).get().n;

  res.json({
    first_contact: listingContactAnalytics(db, Date.now(), { days: DAYS[period], governorate: gov, brand, threshold: [10,25,50].includes(Number(req.query.view_threshold)) ? Number(req.query.view_threshold) : 25 }),
    filters: { period, governorate: gov, brand },
    kpis,
    contact_per_listing,
    listings_without_contact,
    listings_without_contact_total: noContactAll.length,
    demand: { search_quality: searchQuality(db, since, Date.now()), top_searches, zero_result_searches, most_viewed },
    sellers_without_listings: sellersWithout,
    sellers_without_listings_total: sellersWithoutTotal,
  });
});

// ─── Work queue ──────────────────────────────────────────────────────
// Every "someone is waiting on you" count in one call, so the overview can
// lead with outstanding work instead of the operator having to remember to
// visit five pages. One request rather than five also means the header can
// poll it cheaply.
//
// Only genuinely actionable things belong here. A number that can't be
// cleared trains people to ignore the whole row.
r.get('/work-queue', requireAdmin, (_req, res) => {
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  res.json({
    tier_requests: db.prepare("SELECT COUNT(*) AS n FROM shop_tier_requests WHERE status='pending'").get().n,
    // Stickers to print and post. 'printing' is deliberately excluded — it
    // means an operator already picked the job up, and a count that cannot
    // be cleared by acting is the exact kind of number this queue avoids.
    sticker_requests: db.prepare("SELECT COUNT(*) AS n FROM shop_sticker_requests WHERE status='pending'").get().n,
    shop_requests: db.prepare("SELECT COUNT(*) AS n FROM shop_feature_requests WHERE status='pending'").get().n
      + db.prepare("SELECT COUNT(*) AS n FROM shop_verification_requests WHERE status='pending'").get().n,
    // Flagged listings awaiting a human verdict. Matches the الفحص queue's
    // filter — a 'clean' verdict is logged for audit, never for review, but
    // a HELD listing is always counted: its seller is waiting on this number.
    inspection: count(
      `SELECT COUNT(*) AS n FROM listing_inspections i JOIN phone_listings l ON l.id=i.listing_id
        WHERE i.status='pending' AND (i.verdict != 'clean' OR l.review_hold=1)`,
    ),
    // Recent failures only — see /inspection/status.
    inspection_errors: count("SELECT COUNT(*) AS n FROM listing_inspections WHERE status='error' AND created_at > ?", Date.now() - 7 * 24 * 60 * 60 * 1000),
    devices: count("SELECT COUNT(*) AS n FROM device_suggestions WHERE status='pending'"),
    reports: count("SELECT COUNT(*) AS n FROM reports WHERE status='open'"),
    feature_requests: count("SELECT COUNT(*) AS n FROM feature_requests WHERE status='pending'"),
    // Orders nobody has acted on yet. The most time-critical queue here —
    // a COD customer is waiting on a phone call.
    orders: count("SELECT COUNT(*) AS n FROM orders WHERE status='pending'"),
    // Seller-uploaded listing videos awaiting a watch-and-decide. Held
    // clips are invisible to buyers, so every hour here is seller goodwill
    // burning.
    videos: count("SELECT COUNT(*) AS n FROM phone_listings WHERE video_status='pending'"),
    // Distinct image hashes shared across >1 seller among live listings —
    // the stolen-photo queue. Each is a pair (or more) for a human to judge.
    dup_photos: count(`SELECT COUNT(*) AS n FROM (
      SELECT li.image_hash FROM listing_images li
      JOIN phone_listings l ON l.id = li.listing_id
      WHERE li.image_hash IS NOT NULL AND l.status IN ('active','reserved')
      GROUP BY li.image_hash HAVING COUNT(DISTINCT l.seller_id) > 1)`),
    // Shops waiting on a review decision. This used to be "registered in the
    // last 7 days", which was a soft signal that decayed on its own whether
    // or not anyone acted. Now that registration actually blocks on review,
    // the number means work outstanding — it only goes down when someone
    // decides something.
    new_shops: count(
      "SELECT COUNT(*) AS n FROM users WHERE seller_type='shop' AND COALESCE(shop_status,'approved')='pending'",
    ),
  });
});

// ─── Daily users ─────────────────────────────────────────────────────
// Two series, because "active users" means two different things and the gap
// between them IS the signal:
//   opened  — made any API call that day (user_active_days, one row per
//             user per Baghdad day)
//   engaged — searched, viewed a listing, or tapped call/WhatsApp (events)
// A wide opened/engaged gap means people are launching the app and bouncing.
//
// Days are Baghdad days so the dashboard's "today" matches the operator's.
r.get('/analytics/daily', requireAdmin, (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 180);
  const OFFSET = 3 * 60 * 60 * 1000; // Baghdad, UTC+3, no DST
  const dayOf = (ts) => new Date(ts + OFFSET).toISOString().slice(0, 10);

  // Build the full date axis first so days with zero activity are real zeros
  // rather than gaps the chart would silently interpolate over.
  const today = dayOf(Date.now());
  const axis = [];
  for (let i = days - 1; i >= 0; i--) axis.push(dayOf(Date.now() - i * 86400000));
  const blank = () => Object.fromEntries(axis.map((d) => [d, 0]));
  // Epoch ms for 00:00 Baghdad on the first day of the window.
  const windowStart = new Date(axis[0] + 'T00:00:00Z').getTime() - OFFSET;

  const opened = blank();
  for (const r2 of db.prepare(
    'SELECT day, COUNT(DISTINCT user_id) AS n FROM user_active_days WHERE day >= ? GROUP BY day',
  ).all(axis[0])) if (r2.day in opened) opened[r2.day] = r2.n;

  // 'engaged' is derived from events with a user_id. Anonymous events exist
  // (guests browse before signing in) and are counted separately rather than
  // silently dropped or double-counted as a user.
  // Distinct users per day, so a set per day rather than a running count —
  // one person searching twenty times is one engaged user.
  const engaged = blank();
  const ENGAGED_TYPES = "('search','search_submit','view','contact_call','contact_whatsapp')";
  const engagedSets = new Map(axis.map((d) => [d, new Set()]));
  for (const r2 of db.prepare(
    `SELECT created_at, user_id FROM events
      WHERE type IN ${ENGAGED_TYPES} AND user_id IS NOT NULL AND created_at >= ?`,
  ).all(windowStart)) {
    engagedSets.get(dayOf(r2.created_at))?.add(r2.user_id);
  }
  for (const d of axis) engaged[d] = engagedSets.get(d).size;

  const listings = blank();
  for (const r2 of db.prepare('SELECT created_at FROM phone_listings WHERE created_at >= ?').all(windowStart)) {
    const d = dayOf(r2.created_at);
    if (d in listings) listings[d] += 1;
  }

  const growth = growthAnalytics(db, Date.now(), days);
  const registrationDays = new Map(growth.registrations_by_day.map(r => [r.day, r.registrations]));
  const guestDays = new Map(growth.guests_by_day.map(r => [r.day, r.guests]));
  const series = axis.map((d) => ({
    registrations: registrationDays.get(d) || 0, guests: guestDays.get(d) || 0,
    day: d, opened: opened[d], engaged: engaged[d],
    signups: registrationDays.get(d) || 0, listings: listings[d],
  }));

  // Rolling reach. WAU/MAU come from the same table, counted over windows
  // rather than summed from the daily series (a user active on 5 days is one
  // weekly user, not five).
  const windowUsers = (n) => db.prepare(
    'SELECT COUNT(DISTINCT user_id) AS n FROM user_active_days WHERE day >= ?',
  ).get(dayOf(Date.now() - (n - 1) * 86400000)).n;

  const dau = opened[today] || 0;
  const mau = windowUsers(30);
  res.json({
    retention_experiment: retentionExperimentReport(db, Date.now()),
    growth,
    series,
    totals: {
      dau,
      engaged_today: engaged[today] || 0,
      wau: windowUsers(7),
      mau,
      // Stickiness: what share of the monthly base shows up on a given day.
      // 20%+ is strong for a marketplace; low single digits means people come
      // back only when they happen to need a phone.
      dau_mau_pct: mau ? Math.round((dau / mau) * 1000) / 10 : 0,
    },
    platforms: db.prepare(
      `SELECT COALESCE(platform,'unknown') AS platform, COUNT(DISTINCT user_id) AS users
         FROM user_active_days WHERE day >= ? GROUP BY 1 ORDER BY users DESC`,
    ).all(dayOf(Date.now() - 29 * 86400000)),
    app_versions: db.prepare(
      `SELECT COALESCE(app_version,'unknown') AS version, COUNT(DISTINCT user_id) AS users
         FROM user_active_days WHERE day >= ? GROUP BY 1 ORDER BY users DESC LIMIT 12`,
    ).all(dayOf(Date.now() - 29 * 86400000)),
  });
});

// ─── Social publishing (Buffer → Facebook + Instagram) ───────────────
// Daily cap: number of publish actions allowed per calendar day. One action
// = one listing pushed to all connected channels. Tunable via the
// SOCIAL_DAILY_CAP env (default 7 — one per slot below) so it can change
// without a deploy.
function socialDailyCap() {
  const n = Number(process.env.SOCIAL_DAILY_CAP);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 7;
}
function socialStartOfDay() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function socialUsedToday() {
  return db.prepare('SELECT COUNT(*) AS n FROM social_posts WHERE created_at >= ?')
    .get(socialStartOfDay()).n;
}

// Daily posting slots, in Baghdad local time. Iraq is UTC+3 year-round (no
// DST), so a Baghdad hour H maps to UTC hour H-3. Each publish is scheduled
// at the earliest upcoming slot not already claimed by a pending post, so a
// full day of publishes lands every two hours from 10:00 to 22:00 exactly.
const SOCIAL_SLOTS_BAGHDAD = [10, 12, 14, 16, 18, 20, 22];
const BAGHDAD_OFFSET_MS = 3 * 60 * 60 * 1000;
function nextSocialSlot() {
  const now = Date.now();
  const taken = new Set(
    db.prepare('SELECT scheduled_for FROM social_posts WHERE scheduled_for IS NOT NULL AND scheduled_for > ?')
      .all(now).map((r) => r.scheduled_for),
  );
  const bagh = new Date(now + BAGHDAD_OFFSET_MS); // read Y/M/D as they are in Baghdad
  for (let d = 0; d < 21; d++) {
    for (const h of SOCIAL_SLOTS_BAGHDAD) {
      const slot = Date.UTC(bagh.getUTCFullYear(), bagh.getUTCMonth(), bagh.getUTCDate() + d, h - 3, 0, 0);
      if (slot > now + 2 * 60 * 1000 && !taken.has(slot)) return slot;
    }
  }
  return now + 60 * 60 * 1000; // safety fallback: 1h out
}

// Status for the dashboard: whether Buffer is wired up, which channels are
// connected, and how much of today's quota is left. Drives the button state.
r.get('/social/status', requireAdmin, (_req, res) => {
  const cap = socialDailyCap();
  const used = socialUsedToday();
  res.json({
    configured: bufferConfigured(),
    channels: (() => { const c = bufferChannels(); return { facebook: !!c.fb, instagram: !!c.ig }; })(),
    cap,
    used_today: used,
    remaining: Math.max(0, cap - used),
  });
});

// ─── operator-app publishing ─────────────────────────────────────────
//
// The dashboard composes its branded share image on an HTML canvas. The
// operator app has no canvas, so these two endpoints move the composition
// server-side: preview asks for the finished image + caption, publish sends
// the previewed image out through the same Buffer flow as the dashboard.

// Compose a branded preview from one of the listing's own photos.
r.post('/listings/:id(\\d+)/social-preview', requireAdmin, async (req, res) => {
  const listing = db.prepare('SELECT * FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'not_found' });

  // The photo must be THIS listing's — a bare path from the client could
  // otherwise point the composer at any file the server can read.
  const imagePath = String(req.body?.image_path || '');
  const owned = db.prepare(
    'SELECT 1 FROM listing_images WHERE listing_id=? AND image_path=?',
  ).get(listing.id, imagePath);
  if (!owned) return res.status(400).json({ error: 'not_this_listings_image' });

  const abs = path.join(UPLOADS, path.basename(imagePath));
  if (!fs.existsSync(abs)) return res.status(404).json({ error: 'image_file_missing' });

  // Sweep stale previews while we're here — event-driven, so no timer to
  // maintain, and a preview that led nowhere disappears within a day of
  // the next one being made. Published images are renamed social_*, which
  // this glob deliberately does not touch.
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(UPLOADS)) {
      if (!f.startsWith('social_tmp_')) continue;
      const st = fs.statSync(path.join(UPLOADS, f));
      if (st.mtimeMs < cutoff) fs.unlinkSync(path.join(UPLOADS, f));
    }
  } catch { /* best-effort */ }

  try {
    const buf = await composeShareImage(listing, abs);
    const name = `social_tmp_${listing.id}_${Date.now()}.jpg`;
    fs.writeFileSync(path.join(UPLOADS, name), buf);
    const base = (process.env.PUBLIC_BASE_URL || 'https://api.iqmobile.org').replace(/\/+$/, '');
    const cap = socialDailyCap();
    res.json({
      image_path: `/uploads/${name}`,
      image_url: `${base}/uploads/${name}`,
      caption: facebookCaption(listing),
      status: {
        configured: bufferConfigured(),
        cap,
        used_today: socialUsedToday(),
        remaining: Math.max(0, cap - socialUsedToday()),
      },
    });
  } catch (e) {
    console.warn(`[social] compose failed listing=${listing.id}: ${e?.message}`);
    res.status(500).json({ error: 'compose_failed' });
  }
});

// Publish a previously previewed image. Same cap, same slots, same Buffer
// flow and same audit row as the dashboard's multipart route — the only
// difference is the image is already on disk.
r.post('/listings/:id(\\d+)/publish-hosted', requireAdmin, async (req, res) => {
  if (!bufferConfigured()) return res.status(400).json({ error: 'buffer_not_configured' });

  const cap = socialDailyCap();
  if (socialUsedToday() >= cap) return res.status(429).json({ error: 'daily_cap_reached', cap });

  const listing = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'not_found' });

  const caption = String(req.body?.caption || '').slice(0, 5000);
  if (!caption.trim()) return res.status(400).json({ error: 'no_caption' });

  // Only a preview THIS flow produced is publishable — the filename shape
  // is the proof, and basename() strips any path games.
  const name = path.basename(String(req.body?.image_path || ''));
  if (!/^social_tmp_\d+_\d+\.jpg$/.test(name)) return res.status(400).json({ error: 'bad_image_path' });
  const tmpAbs = path.join(UPLOADS, name);
  if (!fs.existsSync(tmpAbs)) return res.status(404).json({ error: 'preview_expired' });

  // Rename out of the tmp namespace FIRST, so the stale-preview sweep can
  // never delete an image Buffer has been told to fetch.
  const finalName = name.replace(/^social_tmp_/, 'social_');
  fs.renameSync(tmpAbs, path.join(UPLOADS, finalName));
  const imagePath = `/uploads/${finalName}`;
  const base = (process.env.PUBLIC_BASE_URL || 'https://api.iqmobile.org').replace(/\/+$/, '');
  const imageUrl = `${base}${imagePath}`;

  const slot = nextSocialSlot();
  const dueAt = new Date(slot).toISOString();
  const { any, results } = await publishToChannels(caption, imageUrl, dueAt);
  if (!any) {
    console.warn(`[social] publish-hosted failed listing=${listing.id} img=${imageUrl} :: ${JSON.stringify(results)}`);
    try { fs.unlinkSync(path.join(UPLOADS, finalName)); } catch {}
    return res.status(502).json({ error: 'publish_failed', results });
  }
  console.log(`[social] published(app) listing=${listing.id} due=${dueAt} :: ${results.map((r2) => `${r2.channel}:${r2.ok ? 'ok' : r2.error}`).join(', ')}`);

  db.prepare(
    'INSERT INTO social_posts(listing_id, image_path, caption, channels, scheduled_for, created_at) VALUES(?,?,?,?,?,?)',
  ).run(listing.id, imagePath, caption, JSON.stringify(results), slot, now());

  res.json({ ok: true, results, scheduled_for: dueAt, remaining: Math.max(0, cap - socialUsedToday()) });
});

// One-click publish: the dashboard sends the composed branded image + the
// caption; we host the image (Buffer fetches it by URL), post to every
// connected channel, and log the action for the cap + audit.
r.post('/listings/:id(\\d+)/publish', requireAdmin, imageUpload.single('image'), async (req, res) => {
  const cleanup = () => { if (req.file) try { fs.unlinkSync(req.file.path); } catch {} };

  if (!bufferConfigured()) { cleanup(); return res.status(400).json({ error: 'buffer_not_configured' }); }

  const cap = socialDailyCap();
  if (socialUsedToday() >= cap) { cleanup(); return res.status(429).json({ error: 'daily_cap_reached', cap }); }

  const listing = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) { cleanup(); return res.status(404).json({ error: 'not_found' }); }
  if (!req.file) return res.status(400).json({ error: 'no_image' });

  const caption = String(req.body?.caption || '').slice(0, 5000);
  if (!caption.trim()) { cleanup(); return res.status(400).json({ error: 'no_caption' }); }

  // Public URL Buffer will fetch. The dashboard is served from the same
  // host, so the default matches; override with PUBLIC_BASE_URL if the API
  // ever moves behind a different public origin.
  const base = (process.env.PUBLIC_BASE_URL || 'https://api.iqmobile.org').replace(/\/+$/, '');
  const imagePath = `/uploads/${req.file.filename}`;
  const imageUrl = `${base}${imagePath}`;

  // Schedule at the next free 10am / 3pm / 6pm Baghdad slot so posts land at
  // good engagement times and spread out instead of all firing at once. We
  // reserve the slot in social_posts.scheduled_for so back-to-back publishes
  // step to the following slot.
  const slot = nextSocialSlot();
  const dueAt = new Date(slot).toISOString();

  const { any, results } = await publishToChannels(caption, imageUrl, dueAt);
  if (!any) {
    // Every channel failed — log the exact per-channel reasons + the image
    // URL Buffer was asked to fetch (diagnostic; Buffer errors are opaque
    // from the client side), then drop the image so we don't leave an orphan
    // for a post that never went out.
    console.warn(`[social] publish failed listing=${listing.id} img=${imageUrl} :: ${JSON.stringify(results)}`);
    cleanup();
    return res.status(502).json({ error: 'publish_failed', results });
  }
  console.log(`[social] published listing=${listing.id} due=${dueAt} :: ${results.map((r) => `${r.channel}:${r.ok ? 'ok' : r.error}`).join(', ')}`);

  db.prepare(
    'INSERT INTO social_posts(listing_id, image_path, caption, channels, scheduled_for, created_at) VALUES(?,?,?,?,?,?)',
  ).run(listing.id, imagePath, caption, JSON.stringify(results), slot, now());

  res.json({ ok: true, results, scheduled_for: dueAt, remaining: Math.max(0, cap - socialUsedToday()) });
});

// ─── orders (COD storefront) ──────────────────────────────────────────
// Fulfilment queue for order-enabled shops. The lifecycle is deliberately
// linear — pending → confirmed → shipped → delivered — with cancel available
// until it's delivered. Anything else (delivered → shipped, resurrecting a
// cancelled order) is a mistake, not a workflow, so the transition map
// rejects it rather than letting the dashboard write an impossible state.
// Lifecycle map moved to src/orderFlow.js — shared with the merchant panel.

r.get('/orders', requireAdmin, (req, res) => {
  const status = ORDER_STATUSES.includes(req.query.status) ? req.query.status : '';
  const q = String(req.query.q || '').trim().slice(0, 60);
  const conds = [];
  const params = [];
  if (status) { conds.push('o.status=?'); params.push(status); }
  if (q) {
    const like = `%${q}%`;
    conds.push('(o.code LIKE ? OR o.customer_name LIKE ? OR o.customer_phone LIKE ? OR o.address LIKE ?)');
    params.push(like, like, like, like);
  }
  const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM orders o${where}`).get(...params).n;
  const rows = db.prepare(
    `SELECT o.*, u.shop_name, u.display_name AS shop_display_name
       FROM orders o JOIN users u ON u.id = o.shop_id${where}
      ORDER BY o.created_at DESC LIMIT 200`,
  ).all(...params);
  const items = db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY id ASC');
  res.json({
    total,
    // Counts per status drive the tab badges, and must ignore the status
    // filter itself or every tab would read as the one you're looking at.
    counts: Object.fromEntries(ORDER_STATUSES.map((s) => [
      s, db.prepare('SELECT COUNT(*) AS n FROM orders WHERE status=?').get(s).n,
    ])),
    orders: rows.map((o) => ({ ...o, shop_name: o.shop_name || o.shop_display_name, items: items.all(o.id) })),
  });
});

r.patch('/orders/:id(\\d+)', requireAdmin, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return res.status(404).json({ error: 'not_found' });
  const next = String(req.body?.status || '');
  if (!ORDER_STATUSES.includes(next)) return res.status(400).json({ error: 'bad_status' });
  if (next === o.status) return res.json({ ok: true, order: o });
  if (!ORDER_NEXT[o.status].includes(next)) {
    return res.status(409).json({ error: 'bad_transition', from: o.status, to: next });
  }
  const reason = next === 'cancelled'
    ? (String(req.body?.cancel_reason || '').trim().slice(0, 200) || 'cancelled_by_admin')
    : null;
  const t = now();
  // Cancelling gives the reserved units back to stock (see src/stock.js).
  applyStatusToStock(o, next);
  db.prepare('UPDATE orders SET status=?, cancel_reason=?, updated_at=? WHERE id=?')
    .run(next, reason, t, o.id);
  // Stamp the delivery. 'delivered' alone is a current-state flag; without a
  // timestamp no report can ask what was DELIVERED in a window, only what
  // was ordered in one — the same hole sold_at filled for listings.
  if (next === 'delivered') {
    db.prepare('UPDATE orders SET delivered_at=? WHERE id=? AND delivered_at IS NULL').run(t, o.id);
  }

  // Keep the customer informed. Guest orders have user_id NULL — skip
  // rather than throwing on the notifications FK.
  if (o.user_id) {
    const AR = {
      confirmed: 'تم تأكيد طلبك',
      shipped: 'طلبك في الطريق',
      delivered: 'تم تسليم طلبك',
      cancelled: 'أُلغي طلبك',
    };
    if (AR[next]) {
      // The body was just the order code. "IQ-1042" alone tells the customer
      // nothing on a lock screen — the amount is what they actually need to
      // have ready when the courier knocks.
      const money = `${Number(o.total || 0).toLocaleString('en-US')} د.ع`;
      const body = next === 'shipped' || next === 'confirmed'
        ? `${o.code} · ${money} تُدفع عند الاستلام`
        : `${o.code} · ${money}`;
      notify(o.user_id, 'order.' + next, { order_id: o.id, code: o.code, status: next },
        { title: AR[next], body });
    }
  }
  res.json({ ok: true, order: db.prepare('SELECT * FROM orders WHERE id=?').get(o.id) });
});

// Courier / tracking / real delivery cost. Separate from the status PATCH
// because these are edited while an order sits in one state — the operator
// types the courier name at dispatch, the real fee when the courier invoices
// — and folding them into a transition endpoint would mean pretending a
// status changed just to save a note.
r.patch('/orders/:id(\\d+)/fulfilment', requireAdmin, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return res.status(404).json({ error: 'not_found' });
  const b = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const fields = [];
  const params = [];

  for (const [key, max] of [['courier', 60], ['tracking_note', 200]]) {
    if (!has(key)) continue;
    const v = String(b[key] ?? '').trim().slice(0, max);
    fields.push(`${key}=?`); params.push(v || null);
  }
  if (has('delivery_cost')) {
    const raw = b.delivery_cost;
    if (raw === null || raw === '') { fields.push('delivery_cost=?'); params.push(null); }
    else {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n) || n < 0 || n > 10000000) return res.status(400).json({ error: 'bad_delivery_cost' });
      fields.push('delivery_cost=?'); params.push(n);
    }
  }
  if (!fields.length) return res.status(400).json({ error: 'no_fields' });
  fields.push('updated_at=?'); params.push(now(), o.id);
  db.prepare(`UPDATE orders SET ${fields.join(', ')} WHERE id=?`).run(...params);
  res.json({ ok: true, order: db.prepare('SELECT * FROM orders WHERE id=?').get(o.id) });
});

// A return: the order WAS delivered and came back. Modelled as a flag rather
// than a sixth status because orders.status carries a CHECK constraint that
// SQLite can't alter, and rebuilding a live orders table to add an enum
// value is a bad trade. The delivery history stays true; revenue subtracts.
const RETURN_REASONS = ['refused', 'wrong_item', 'damaged', 'changed_mind', 'other'];
r.post('/orders/:id(\\d+)/return', requireAdmin, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o) return res.status(404).json({ error: 'not_found' });
  if (o.status !== 'delivered') return res.status(409).json({ error: 'not_delivered' });
  if (o.returned_at) return res.status(409).json({ error: 'already_returned' });
  const reason = RETURN_REASONS.includes(req.body?.reason) ? req.body.reason : 'other';
  const t = now();
  // The devices are physically back, so the units are sellable again.
  restoreStockForOrder(o.id);
  db.prepare('UPDATE orders SET returned_at=?, return_reason=?, updated_at=? WHERE id=?')
    .run(t, reason, t, o.id);
  // Tell the customer too — a return recorded silently is how a refund
  // dispute starts.
  if (o.user_id) {
    notify(o.user_id, 'order.returned', { order_id: o.id, code: o.code, reason },
      { title: 'تم تسجيل إرجاع طلبك', body: o.code });
  }
  res.json({ ok: true, order: db.prepare('SELECT * FROM orders WHERE id=?').get(o.id) });
});

// ─── listing-name review queue ────────────────────────────────────────
// The daily name cleanup auto-applies only what it can match against the
// device catalogue with confidence. What's left lands here: names where the
// seller typed the whole ad into the model box, or a device the catalogue
// doesn't know yet. Each row arrives with its transliteration so the
// operator can see WHY it wasn't matched, and the suggestion (when there is
// one) is one click to accept.
// ─── shop review ──────────────────────────────────────────────────────
//
// Shops used to be public the moment they registered. Now a first
// registration lands here. Approving publishes the shop's identity — the
// directory entry, the متجر badge, the shop page. It does NOT touch the
// owner's listings, which were live all along.

/** The queue, newest first, with enough to judge without opening each one. */
r.get('/shops/review', requireAdmin, (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status))
    ? String(req.query.status) : 'pending';
  const rows = db.prepare(
    `SELECT u.id, u.shop_name, u.display_name, u.phone, u.shop_phone, u.shop_whatsapp,
            u.shop_bio, u.shop_address, u.governorate, u.shop_image_path,
            u.shop_status, u.shop_review_note, u.shop_reviewed_at, u.shop_created_at,
            (SELECT COUNT(*) FROM phone_listings l
              WHERE l.seller_id = u.id AND l.status='active') AS listing_count,
            (SELECT COUNT(*) FROM shop_review_messages m
              WHERE m.shop_id = u.id) AS message_count,
            (SELECT COUNT(*) FROM shop_review_messages m
              WHERE m.shop_id = u.id AND m.author='shop' AND m.read_by_admin_at IS NULL)
              AS unread_from_shop,
            -- What build the owner was last seen on. A reviewer needs this:
            -- below 0.3.0 he cannot see the in-app banner or thread at all,
            -- so the note has to reach him by push or phone.
            (SELECT d.app_version FROM user_active_days d
              WHERE d.user_id = u.id ORDER BY d.day DESC LIMIT 1) AS app_version,
            -- Whether a push would actually land. On a build with no review
            -- screen the push IS the only delivery, so a shop with no token
            -- receives NOTHING when the reviewer writes — and the reviewer
            -- has to know that before typing, not after.
            (CASE WHEN u.expo_push_token IS NOT NULL AND u.expo_push_token <> ''
                  THEN 1 ELSE 0 END) AS has_push
       FROM users u
      WHERE u.seller_type='shop' AND COALESCE(u.shop_status,'approved')=?
      ORDER BY u.shop_created_at DESC LIMIT 200`,
  ).all(status);

  const counts = db.prepare(
    `SELECT COALESCE(shop_status,'approved') AS s, COUNT(*) AS n
       FROM users WHERE seller_type='shop' GROUP BY s`,
  ).all().reduce((a, r2) => ({ ...a, [r2.s]: r2.n }), {});

  res.json({ status, shops: rows, counts });
});

/** One shop's full review thread. */
r.get('/shops/:id(\\d+)/review', requireAdmin, (req, res) => {
  const shop = db.prepare(
    `SELECT id, shop_name, shop_status, shop_review_note, shop_reviewed_at
       FROM users WHERE id=? AND seller_type='shop'`,
  ).get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'not_found' });

  const messages = db.prepare(
    `SELECT id, author, body, created_at FROM shop_review_messages
      WHERE shop_id=? ORDER BY created_at ASC LIMIT 200`,
  ).all(shop.id);

  db.prepare(
    `UPDATE shop_review_messages SET read_by_admin_at=?
      WHERE shop_id=? AND author='shop' AND read_by_admin_at IS NULL`,
  ).run(Date.now(), shop.id);

  res.json({ shop, messages });
});

/** Approve / reject / send back for changes. */
r.patch('/shops/:id(\\d+)/review', requireAdmin, (req, res) => {
  const shop = db.prepare(
    "SELECT id, shop_name, shop_status FROM users WHERE id=? AND seller_type='shop'",
  ).get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'not_found' });

  const status = String(req.body?.status || '');
  if (!['pending', 'approved', 'rejected'].includes(status)) {
    return res.status(400).json({ error: 'bad_status' });
  }
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 1000) : null;

  db.prepare(
    'UPDATE users SET shop_status=?, shop_review_note=?, shop_reviewed_at=? WHERE id=?',
  ).run(status, note, Date.now(), shop.id);

  // The note is also a message, so the owner sees one conversation rather
  // than a banner saying one thing and a thread saying another.
  if (note) {
    db.prepare(
      `INSERT INTO shop_review_messages(shop_id, author, admin_id, body, created_at)
       VALUES(?, 'admin', ?, ?, ?)`,
    ).run(shop.id, req.user?.id ?? null, note, Date.now());
  }

  const TITLE = {
    approved: 'تم قبول متجرك ✅',
    rejected: 'لم يتم قبول متجرك',
    pending: 'متجرك قيد المراجعة',
  };
  const BODY = {
    approved: 'متجرك ظاهر الآن في دليل المتاجر.',
    rejected: note || 'راجع التفاصيل داخل التطبيق.',
    pending: note || 'سنراجع متجرك ونعلمك قريباً.',
  };
  // Push carries the whole message on purpose. Every shop owner is currently
  // on a build with no review screen, so the push IS the product for them —
  // the in-app thread only starts mattering once they update.
  notifyShopReview(shop.id, status, TITLE[status], BODY[status]);

  res.json({ ok: true, status });
});

/** Reviewer writes to the owner without changing the decision. */
r.post('/shops/:id(\\d+)/review/messages', requireAdmin, (req, res) => {
  const shop = db.prepare(
    "SELECT id, shop_name FROM users WHERE id=? AND seller_type='shop'",
  ).get(req.params.id);
  if (!shop) return res.status(404).json({ error: 'not_found' });
  const body = String(req.body?.body || '').trim().slice(0, 1000);
  if (!body) return res.status(400).json({ error: 'empty' });

  db.prepare(
    `INSERT INTO shop_review_messages(shop_id, author, admin_id, body, created_at)
     VALUES(?, 'admin', ?, ?, ?)`,
  ).run(shop.id, req.user?.id ?? null, body, Date.now());

  notifyShopReview(shop.id, 'message', 'رسالة من إدارة iQ Mobile', body.slice(0, 140));
  res.json({ ok: true });
});

r.get('/listings/name-review', requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
  const includeSkipped = String(req.query.include_skipped || '') === '1';
  const rows = db.prepare(
    `SELECT l.id, l.brand, l.model, l.status, l.asking_price, l.created_at,
            u.display_name AS seller_name
       FROM phone_listings l JOIN users u ON u.id = l.seller_id
      WHERE l.status='active'
        -- Skipped rows drop out, but only while nobody has touched them
        -- since. A seller who renames a skipped listing puts it back in the
        -- queue, which is the whole reason this is a timestamp and not a
        -- boolean. include_skipped=1 shows them again so a mis-tap on
        -- "تخطي" isn't permanent and invisible.
        AND (? = 1 OR l.name_review_skipped_at IS NULL
             OR l.name_review_skipped_at < l.updated_at)
      ORDER BY l.created_at DESC LIMIT 2000`,
  ).all(includeSkipped ? 1 : 0);

  const ARABIC = /[\u0600-\u06FF]/;
  const out = [];
  for (const l of rows) {
    if (!ARABIC.test(l.model || '')) continue;
    const r2 = resolveListingName(l.brand, l.model);
    out.push({
      ...l,
      tokens: r2.tokens.join(' '),
      suggestion: r2.model || null,
      suggested_brand: r2.brand && r2.brand !== l.brand ? r2.brand : null,
      confidence: r2.confidence,
    });
    if (out.length >= limit) break;
  }
  // How many are hidden right now, so the page can offer to show them
  // rather than leaving the reviewer wondering where a row went.
  const skipped = db.prepare(
    `SELECT COUNT(*) AS n FROM phone_listings
      WHERE status='active' AND name_review_skipped_at IS NOT NULL
        AND name_review_skipped_at >= updated_at`,
  ).get().n;
  res.json({ total: out.length, listings: out, skipped });
});

// Skip / unskip a name. Writes the timestamp the queue filters on.
r.patch('/listings/:id(\\d+)/name-review-skip', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  const skip = req.body?.skip !== false;
  // Deliberately does NOT touch updated_at: that column is the seller's
  // "last edited", and bumping it here would make the row look freshly
  // renamed and march it straight back into the queue it just left.
  db.prepare('UPDATE phone_listings SET name_review_skipped_at=? WHERE id=?')
    .run(skip ? Date.now() : null, row.id);
  res.json({ ok: true, skipped: skip });
});

// ─── device catalog ───────────────────────────────────────────────────
// The post-listing dropdown is driven by `device_catalog` (seeded from a
// GSMArena snapshot). When a seller can't find their device they type it
// manually and a row lands in `device_suggestions` for review here.
// Approving copies the device into the catalog so the next seller finds it.
//
// Until now approving a suggestion was the ONLY way a device entered the
// catalog, which meant fixing a typo in one of the ~4000 seeded names, or
// adding a model nobody had asked for yet, was a SQL job. The CRUD below
// makes the catalog directly editable from the dashboard.

const DEVICE_TYPES = ['phone', 'tablet', 'watch'];

// Shared validation for create + edit so an edit can never write a value the
// create path would have rejected — same principle as PATCH /listings/:id.
function readDeviceFields(body, { partial }) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);

  if (!partial || has('brand')) {
    const brand = String(body?.brand || '').trim();
    if (!brand) return { error: 'brand_required' };
    // Same guard the suggestion-approve path uses: a catalog entry under a
    // brand the listing form doesn't offer is unreachable in the dropdown.
    if (!isBrand(brand)) return { error: 'unknown_brand' };
    out.brand = brand;
  }
  if (!partial || has('model')) {
    const model = String(body?.model || '').trim().slice(0, 80);
    if (!model) return { error: 'model_required' };
    // A model whose own text names a DIFFERENT brand is filed wrong, and the
    // mistake is invisible afterwards: "Infinix gt 30 pro" sat in the Apple
    // dropdown, offered to every seller picking an iPhone. Only refuse when
    // the foreign brand leads the name — "Galaxy S24 vs iPhone" style
    // comparison text is not a model name anyone types here, but a trailing
    // brand word ("… for Samsung") is a plausible accessory name.
    const brandForCheck = out.brand || String(body?.brand || '').trim();
    const lead = model.toLowerCase().split(/[\s-]+/)[0];
    if (brandForCheck && lead && lead !== brandForCheck.toLowerCase()) {
      const clash = brandNames().find((b) => b.toLowerCase() === lead);
      if (clash) return { error: 'model_names_other_brand' };
    }
    out.model = model;
  }
  if (!partial || has('device_type')) {
    const t = String(body?.device_type || 'phone').trim();
    if (!DEVICE_TYPES.includes(t)) return { error: 'bad_device_type' };
    out.device_type = t;
  }
  if (has('is_active')) out.is_active = body.is_active ? 1 : 0;
  return { fields: out };
}

// UNIQUE(brand, device_type, model) is the only constraint on the table, so a
// SQLITE_CONSTRAINT here always means "this device already exists". Report it
// as 409 rather than letting it surface as a 500.
function isDuplicate(e) {
  return String(e?.code || '').startsWith('SQLITE_CONSTRAINT');
}

r.get('/device-catalog', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  const brand = String(req.query.brand || '').trim();
  const type = DEVICE_TYPES.includes(req.query.type) ? req.query.type : '';
  // 'all' shows deactivated rows too; default hides them the way the app does.
  const active = req.query.active === 'all' ? null : req.query.active === '0' ? 0 : 1;
  const limit = Math.min(Number(req.query.limit) || 200, 500);

  const conds = [];
  const params = [];
  if (brand) { conds.push('brand = ?'); params.push(brand); }
  if (type) { conds.push('device_type = ?'); params.push(type); }
  if (active !== null) { conds.push('is_active = ?'); params.push(active); }
  if (q) {
    // Escape LIKE metacharacters — an operator pasting "iPhone_15" should not
    // turn the _ into a single-character wildcard across 4000 rows.
    const esc = q.replace(/[\\%_]/g, (c) => `\\${c}`);
    conds.push("(model LIKE ? ESCAPE '\\' COLLATE NOCASE OR brand LIKE ? ESCAPE '\\' COLLATE NOCASE)");
    params.push(`%${esc}%`, `%${esc}%`);
  }
  const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';

  // Total is the count BEFORE the limit, so the UI can say "showing 200 of
  // 3972" instead of silently implying the catalog is 200 rows deep.
  const total = db.prepare(`SELECT COUNT(*) AS n FROM device_catalog${where}`).get(...params).n;
  const rows = db.prepare(
    `SELECT id, brand, device_type, model, source, is_active, created_at
       FROM device_catalog${where}
      ORDER BY brand COLLATE NOCASE ASC, model COLLATE NOCASE ASC
      LIMIT ?`,
  ).all(...params, limit);

  res.json({ total, limit, devices: rows });
});

r.post('/device-catalog', requireAdmin, (req, res) => {
  const { error, fields } = readDeviceFields(req.body, { partial: false });
  if (error) return res.status(400).json({ error });
  try {
    const id = db.prepare(
      `INSERT INTO device_catalog(brand, device_type, model, source, is_active, created_at)
       VALUES(?,?,?,'manual',1,?)`,
    ).run(fields.brand, fields.device_type, fields.model, now()).lastInsertRowid;
    // The name matcher holds the catalogue in memory; a new device has to be
    // visible to it immediately or the review queue keeps saying "no match"
    // for a device that now exists.
    resetCatalogCache();
    res.json({ ok: true, device: db.prepare('SELECT * FROM device_catalog WHERE id=?').get(id) });
  } catch (e) {
    if (isDuplicate(e)) return res.status(409).json({ error: 'duplicate' });
    throw e;
  }
});

r.patch('/device-catalog/:id(\\d+)', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM device_catalog WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });

  const { error, fields } = readDeviceFields(req.body, { partial: true });
  if (error) return res.status(400).json({ error });
  const keys = Object.keys(fields);
  if (!keys.length) return res.status(400).json({ error: 'no_fields' });

  try {
    db.prepare(`UPDATE device_catalog SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`)
      .run(...keys.map((k) => fields[k]), row.id);
    resetCatalogCache();
    res.json({ ok: true, device: db.prepare('SELECT * FROM device_catalog WHERE id=?').get(row.id) });
  } catch (e) {
    if (isDuplicate(e)) return res.status(409).json({ error: 'duplicate' });
    throw e;
  }
});

// Hard delete is safe: nothing has a foreign key to device_catalog, and a
// listing stores its model as free text rather than a catalog id. Removing a
// row takes the device out of the picker and leaves every existing listing
// exactly as it was. Deactivating (PATCH is_active=0) is the reversible
// option and is what the UI offers first.
r.delete('/device-catalog/:id(\\d+)', requireAdmin, (req, res) => {
  const r2 = db.prepare('DELETE FROM device_catalog WHERE id=?').run(req.params.id);
  resetCatalogCache();
  if (r2.changes === 0) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

r.get('/device-suggestions', requireAdmin, (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status)
    ? req.query.status : 'pending';
  // LEFT JOIN on users: suggestions are FK-free and outlive the account that
  // filed them, so a deleted user must not drop the row from the queue.
  // The listing that prompted the suggestion rides along: the reviewer's
  // real question is usually "what is this ad actually selling", and
  // answering it used to mean hunting the listing down by id.
  const rows = db.prepare(
    `SELECT s.*, u.display_name AS user_name, u.phone AS user_phone,
            -- Named after s.* so it wins the duplicate-column race: callers
            -- get the RESOLVED listing id (stored or recovered), never the
            -- stored null — the app PATCHes whatever id this row carries.
            l.id AS listing_id,
            l.brand AS listing_brand, l.model AS listing_model,
            l.asking_price AS listing_price, l.status AS listing_status,
            l.created_at AS listing_created_at,
            (SELECT image_path FROM listing_images
              WHERE listing_id = l.id ORDER BY position ASC, id ASC LIMIT 1) AS listing_cover
     FROM device_suggestions s
     LEFT JOIN users u ON u.id = s.user_id
     LEFT JOIN phone_listings l ON l.id = COALESCE(
       s.listing_id,
       -- Suggestions are filed from the device picker BEFORE the listing
       -- exists, so listing_id is almost always null. The listing is still
       -- findable: it is the same user's ad carrying the same free-text
       -- model. Newest wins if they posted the device twice.
       (SELECT id FROM phone_listings
         WHERE seller_id = s.user_id AND model = s.model COLLATE NOCASE
         ORDER BY created_at DESC LIMIT 1)
     )
     WHERE s.status=? ORDER BY s.created_at DESC LIMIT 300`,
  ).all(status);
  res.json(rows);
});

// Badge count for the dashboard nav.
r.get('/device-suggestions/count', requireAdmin, (_req, res) => {
  const n = db.prepare("SELECT COUNT(*) AS n FROM device_suggestions WHERE status='pending'").get().n;
  res.json({ pending: n });
});

r.post('/device-suggestions/:id(\\d+)/approve', requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM device_suggestions WHERE id=?').get(req.params.id);
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (s.status !== 'pending') return res.status(400).json({ error: 'not_pending' });

  // The admin can correct the seller's spelling/brand before it enters the
  // catalog — that's the whole point of the review step. Fall back to what
  // the seller submitted when a field isn't overridden.
  const brand = String(req.body?.brand || s.brand).trim();
  let model = String(req.body?.model || s.model).trim();
  const type = ['phone', 'tablet', 'watch'].includes(req.body?.device_type)
    ? req.body.device_type : s.device_type;
  if (!brand || !model) return res.status(400).json({ error: 'brand_and_model_required' });
  // Guard the FK-in-spirit link to `brands`: a catalog entry under a brand
  // the listing form doesn't offer would be unreachable in the dropdown.
  if (!isBrand(brand)) return res.status(400).json({ error: 'unknown_brand' });

  const t = now();
  // A second spelling of a device the catalogue already holds ("ايفون 13
  // برو", "Samsung Galaxy A26") lands on the existing row instead of
  // becoming a near-duplicate every future seller has to choose between.
  const same = resolveListingName(brand, model);
  if (same.model && same.brand === brand) {
    model = same.model;
  } else {
    db.prepare(
      `INSERT OR IGNORE INTO device_catalog(brand, device_type, model, source, created_at)
       VALUES(?,?,?,'suggestion',?)`,
    ).run(brand, type, model, t);
    resetCatalogCache();
  }
  db.prepare('UPDATE device_suggestions SET status=?, reviewed_at=?, brand=?, model=?, device_type=? WHERE id=?')
    .run('approved', t, brand, model, type, s.id);

  // Only notify if the requester still exists. device_suggestions is
  // deliberately FK-free so a row survives its author's deletion — but
  // `notifications` does have an FK to users, so notifying a deleted user
  // throws and would 500 the request *after* the catalog write above has
  // already committed, leaving the admin staring at an error for an
  // approval that actually succeeded.
  const stillThere = s.user_id
    && db.prepare('SELECT 1 FROM users WHERE id=?').get(s.user_id);
  if (stillThere) {
    notify(s.user_id, 'device.approved', { brand, model, device_type: type },
      { title: 'تمت إضافة جهازك ✅', body: `${brand} ${model} صار متوفر في القائمة` });
  }
  res.json({ ok: true, brand, model, device_type: type });
});

// ─── spec sheets for new devices ─────────────────────────────────────
// The bulk GSMArena load (tools/gsmarena + scripts/importDeviceSpecs.js)
// covers the devices that were on sale when it ran. These endpoints let the
// nightly pass keep up afterwards: list the live devices with no sheet,
// reuse a sheet that already exists, or add one parsed from a GSMArena page.
// Automatic mappings are written as 'auto' and never replace a 'manual' one.

r.get('/device-specs/missing', requireAdmin, (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 300);
  const total = db.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT 1 FROM phone_listings l
        LEFT JOIN device_spec_map m
               ON m.brand = l.brand AND m.model_norm = LOWER(TRIM(l.model))
       WHERE l.status IN ('active','reserved') AND m.spec_id IS NULL
       GROUP BY l.brand, LOWER(TRIM(l.model)))`).get().n;
  res.json({ total, devices: devicesMissingSpecs(limit) });
});

// Find an existing sheet by name or page, so a second spelling of a device
// already on file is mapped instead of fetched again.
r.get('/device-specs/sheets', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (!q) return res.json([]);
  const esc = q.replace(/[\\%_]/g, (c) => `\\${c}`);
  res.json(db.prepare(`
    SELECT id, source_name, source_url, brand, display_inches, chipset, battery_mah, announced
      FROM device_specs
     WHERE source_name LIKE ? ESCAPE '\\' COLLATE NOCASE OR source_url LIKE ? ESCAPE '\\' COLLATE NOCASE
     ORDER BY source_name COLLATE NOCASE LIMIT 30`).all(`%${esc}%`, `%${esc}%`));
});

function readSpecTargets(body) {
  const list = Array.isArray(body?.models) ? body.models : [];
  const out = [];
  for (const m of list.slice(0, 20)) {
    const brand = String(m?.brand || '').trim();
    const model = String(m?.model || '').trim();
    if (!brand || !model) return { error: 'bad_models' };
    if (!isBrand(brand)) return { error: 'unknown_brand' };
    out.push({ brand, model });
  }
  if (!out.length) return { error: 'models_required' };
  return { targets: out };
}

r.post('/device-specs/map', requireAdmin, (req, res) => {
  const { error, targets } = readSpecTargets(req.body);
  if (error) return res.status(400).json({ error });
  const spec = db.prepare('SELECT id, source_name FROM device_specs WHERE id=?').get(Number(req.body?.spec_id));
  if (!spec) return res.status(404).json({ error: 'spec_not_found' });
  const confidence = req.body?.confidence === 'manual' ? 'manual' : 'auto';
  const written = targets.filter((t) => mapModelToSpec(t.brand, t.model, spec.id, confidence));
  res.json({ ok: true, spec_id: spec.id, device: spec.source_name, mapped: written });
});

// The sheet comes as one of
//   (nothing) the server fetches the GSMArena page itself — what the nightly
//             pass uses, so nothing has to be carried between browser tabs
//   html:     the page's HTML (or its h1 + highlights + #specs-list fragments)
//   parts:    { ds: {[data-spec]: text}, pairs: [[label, value]], hl }
r.post('/device-specs/gsmarena', requireAdmin, async (req, res) => {
  const { error, targets } = readSpecTargets(req.body);
  if (error) return res.status(400).json({ error });
  const page = gsmPagePath(req.body?.url);
  if (!page) return res.status(400).json({ error: 'bad_gsmarena_url' });
  let parts = req.body?.parts;
  let pageName = '';
  let html = typeof req.body?.html === 'string' ? req.body.html : '';
  if (!html && !parts) {
    const got = await fetchGsmPage(page);
    if (!got.ok) return res.status(502).json({ error: 'gsmarena_fetch_failed', status: got.status });
    html = got.html;
  }
  if (html) ({ parts, name: pageName } = partsFromHtml(html));
  const name = String(req.body?.name || pageName || '').trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: 'name_required' });
  const parsed = parseGsmParts(parts);
  // A page that parsed to nothing is a wrong page or a changed layout —
  // either way a blank sheet under a listing helps nobody.
  if (!parsed.display_inches && !parsed.chipset && !parsed.battery_mah) {
    return res.status(422).json({ error: 'nothing_parsed' });
  }
  const sheet = {
    gsm_url: page,
    gsm_name: name,
    gsm_brand: String(req.body?.gsm_brand || page.split('_')[0]).toLowerCase(),
    ...parsed,
  };
  const confidence = req.body?.confidence === 'manual' ? 'manual' : 'auto';
  const result = db.transaction(() => {
    const id = upsertSpecSheet(sheet);
    const mapped = targets.filter((t) => mapModelToSpec(t.brand, t.model, id, confidence));
    return { id, mapped };
  })();
  res.json({ ok: true, spec_id: result.id, device: name, mapped: result.mapped, sheet: parsed });
});

r.post('/device-suggestions/:id(\\d+)/reject', requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM device_suggestions WHERE id=?').get(req.params.id);
  if (!s) return res.status(404).json({ error: 'not_found' });
  if (s.status !== 'pending') return res.status(400).json({ error: 'not_pending' });
  db.prepare('UPDATE device_suggestions SET status=?, reviewed_at=?, note=? WHERE id=?')
    .run('rejected', now(), String(req.body?.note || '').slice(0, 200) || null, s.id);
  // No push on reject: the seller's listing already went through with their
  // typed model, so nothing broke for them — a rejection notice would just
  // be noise about an internal catalog decision.
  res.json({ ok: true });
});

// ─── AI listing inspection ────────────────────────────────────────────
// Drives the dashboard's switches + review queue. `configured` reports
// whether the model's API key exists at all, so the UI can explain *why* the
// switch is unavailable instead of silently doing nothing when flipped.
r.get('/inspection/status', requireAdmin, (_req, res) => {
  res.json({
    configured: inspectionConfigured(),
    // Which model judges and which env var it needs, so the dashboard can
    // name the missing key rather than guess a vendor.
    model: inspectionModel(),
    key_env: inspectionKeyEnv(),
    // For the picker: what was chosen in the dashboard ('' = default), the
    // default it falls back to, the catalogue, and which keys the server
    // has — presence only, never the values.
    model_setting: getSetting('listing_inspection_model') || '',
    model_default: process.env.LISTING_INSPECT_MODEL || inspectionDefaultModel,
    models: inspectionCatalog,
    // Presence and origin only — the value never leaves the server. The
    // hint is the last four characters, enough to tell two keys apart.
    keys: Object.fromEntries(['gpt-6-luna', 'claude-sonnet-5-5'].map((m) => {
      const k = inspectionApiKey(m);
      return [inspectionKeyEnv(m), {
        present: !!k,
        source: inspectionKeySource(m),
        hint: k ? k.slice(-4) : null,
      }];
    })),
    // Report the EFFECTIVE state, not the raw setting. The switch can be on
    // while the API key is absent, and inspectListingAsync gates on
    // both — so returning the bare setting would have the dashboard announce
    // "الفحص يعمل" for a feature that cannot run.
    enabled: inspectionEnabled(),
    // The stored switch position, so the Settings checkbox still reflects
    // what the operator chose even while the key is missing.
    enabled_setting: getSetting('listing_inspection_enabled') === '1',
    decide: getSetting('listing_inspection_decide') === '1',
    // The last 7 days at a glance, every verdict included — this is the
    // "is the model any good" number, read before switching decide on.
    last7: (() => {
      const since = now() - 7 * 24 * 60 * 60 * 1000;
      const r2 = db.prepare(
        `SELECT COUNT(*) AS checked,
                SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) AS errors,
                SUM(CASE WHEN status!='error' AND verdict='clean' THEN 1 ELSE 0 END) AS clean,
                SUM(CASE WHEN status!='error' AND verdict='suspect' THEN 1 ELSE 0 END) AS suspect,
                SUM(CASE WHEN status!='error' AND verdict='defective' THEN 1 ELSE 0 END) AS defective,
                SUM(CASE WHEN action='held' THEN 1 ELSE 0 END) AS held,
                SUM(CASE WHEN action='rejected' THEN 1 ELSE 0 END) AS rejected
           FROM listing_inspections WHERE created_at >= ?`,
      ).get(since);
      return Object.fromEntries(Object.entries(r2).map(([k, v]) => [k, Number(v) || 0]));
    })(),
    // Must match the queue's filter below. Counting every pending row meant a
    // listing the model judged CLEAN was counted as "awaiting review" while
    // the queue deliberately hid it — the dashboard said 2 waiting and showed
    // an empty list. A clean verdict is recorded for audit, never for review.
    // A held listing is the exception: whatever the latest verdict says, a
    // seller is waiting for an answer on it.
    pending: db.prepare(
      `SELECT COUNT(*) AS n FROM listing_inspections i JOIN phone_listings l ON l.id=i.listing_id
        WHERE i.status='pending' AND (i.verdict != 'clean' OR l.review_hold=1)`,
    ).get().n,
    held: db.prepare('SELECT COUNT(*) AS n FROM phone_listings WHERE review_hold=1').get().n,
    // Failures are only news while they are recent. The all-time count held
    // 373 rows from an August key with no credit and read as "the check is
    // broken" two months later.
    errors: db.prepare("SELECT COUNT(*) AS n FROM listing_inspections WHERE status='error' AND created_at > ?")
      .get(now() - 7 * 24 * 60 * 60 * 1000).n,
    errors_total: db.prepare("SELECT COUNT(*) AS n FROM listing_inspections WHERE status='error'").get().n,
  });
});

// The queue. 'pending' is flagged-and-unreviewed only — a 'clean' verdict is
// not something anyone needs to act on. 'all' is every result the check has
// produced, clean ones included: that is how an operator judges the model
// before letting it decide.
r.get('/inspection/queue', requireAdmin, (req, res) => {
  const status = ['pending', 'approved', 'removed', 'error', 'all'].includes(req.query.status)
    ? req.query.status : 'all';
  const where = status === 'all' ? '1=1' : "i.status=? AND (i.verdict != 'clean' OR i.status='error' OR l.review_hold=1)";
  const params = status === 'all' ? [] : [status];
  const rows = db.prepare(
    `SELECT i.*, l.brand, l.model, l.asking_price, l.governorate, l.description,
            l.condition, l.status AS listing_status, l.review_hold, l.seller_id,
            l.created_at AS listing_created_at,
            u.display_name AS seller_name
       FROM listing_inspections i
       JOIN phone_listings l ON l.id = i.listing_id
       JOIN users u ON u.id = l.seller_id
      WHERE ${where}
      ORDER BY l.review_hold DESC, i.created_at DESC LIMIT 200`,
  ).all(...params);
  res.json(rows.map((r2) => ({
    ...r2,
    defects: (() => { try { return JSON.parse(r2.defects_json); } catch { return []; } })(),
    images: db.prepare('SELECT image_path FROM listing_images WHERE listing_id=? ORDER BY position ASC, id ASC')
      .all(r2.listing_id).map((im) => im.image_path),
  })));
});

// Operator decision on a flagged or held listing. 'approve' clears the flag
// and publishes (or leaves up) the listing; 'remove' takes it down. The
// seller is told either way — see resolveInspection. An optional `reason`
// in the body replaces the model's evidence in that message.
r.post('/inspection/:id(\\d+)/:action(approve|remove)', requireAdmin, (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : null;
  const listingId = resolveInspection(Number(req.params.id), req.params.action, { reason: reason || null });
  if (!listingId) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true, listing_id: listingId });
});

// Re-run the check on one listing — useful after the seller swaps photos, or
// to sanity-check the model on a listing you already know the answer for.
// "Is the key right?" — answered by the vendor, not by whether a variable
// is set. A wrong key, a key without credit, or a model id the account can't
// see all come back here as the vendor's own error text.
r.post('/inspection/test', requireAdmin, async (_req, res) => {
  res.json(await testInspectionConnection());
});

r.post('/inspection/listing/:id(\\d+)/rerun', requireAdmin, (req, res) => {
  // Report the real reason rather than answering "queued" for a call that the
  // gate in inspectListingAsync would silently drop.
  if (!inspectionConfigured()) return res.status(400).json({ error: 'not_configured' });
  if (!inspectionEnabled()) return res.status(400).json({ error: 'not_enabled' });
  const listing = db.prepare('SELECT id FROM phone_listings WHERE id=?').get(req.params.id);
  if (!listing) return res.status(404).json({ error: 'not_found' });
  inspectListingAsync(listing.id, { delayMs: 0 });
  res.json({ ok: true, queued: true });
});

// Store management (KPIs, customers) lives in its own module — this file is
// already the marketplace-wide admin surface and the storefront is a
// different job with different questions.
r.use('/', registerStoreRoutes(requireAdmin, imageUpload, UPLOADS));

export default r;
