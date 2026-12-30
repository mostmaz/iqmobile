import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { GOVERNORATES } from './governorates.js';
import { detectBrand } from './importParse.js';

const dbPath = process.env.DB_PATH || './data/iqmobile.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ─── schema ──────────────────────────────────────────────────────────
// One unified user model — buyer/seller is per-action, not per-account.
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  governorate TEXT NOT NULL,
  city TEXT,
  profile_image_path TEXT,
  rating_avg REAL NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0,
  verified INTEGER NOT NULL DEFAULT 0,
  -- 'individual' = personal seller, 'shop' = a phone store / dealer.
  -- After the unified-account redesign this is no longer surfaced in the
  -- UI; we keep the column to preserve historical signal and to allow
  -- shops to opt back into a "shop badge" feature later.
  seller_type TEXT NOT NULL DEFAULT 'individual' CHECK(seller_type IN ('individual','shop')),
  shop_years INTEGER,
  -- 1 = synthetic account created via /auth/guest. We let guests browse,
  -- post listings, save, and chat freely; we'll prompt them to attach a
  -- real phone number once we make seller signup mandatory.
  is_guest INTEGER NOT NULL DEFAULT 0,
  expo_push_token TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phone_listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand TEXT NOT NULL,
  model TEXT NOT NULL,
  storage TEXT,
  color TEXT,
  -- No CHECK constraint here on purpose. Route-level validation
  -- (CONDITIONS in routes/listings.js) is the source of truth so we can
  -- add new conditions (e.g. repaired) without a migration. The original
  -- DDL had CHECK(condition IN (new,used,sealed,refurbished)) which
  -- rejected repaired until migration v2 ran -- pointlessly racy on a
  -- brand-new DB. Migration v2 below mirrors this same relaxed schema.
  condition TEXT NOT NULL,
  battery_health INTEGER,
  warranty_status TEXT,
  accessories_json TEXT NOT NULL DEFAULT '[]',
  asking_price INTEGER NOT NULL,
  governorate TEXT NOT NULL,
  city TEXT,
  description TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','reserved','sold','expired','removed')),
  -- Contact info captured at post time. Phones are public — buyers can
  -- tap-to-call, tap-to-WhatsApp (when whatsapp is set), or open the
  -- in-app chat. Each listing can have its own contact pair so a seller
  -- can route different listings to different lines.
  contact_phone TEXT,
  contact_whatsapp TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listings_status ON phone_listings(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_listings_seller ON phone_listings(seller_id, status);
CREATE INDEX IF NOT EXISTS idx_listings_brand ON phone_listings(brand, model);
CREATE INDEX IF NOT EXISTS idx_listings_gov ON phone_listings(governorate, status);

CREATE TABLE IF NOT EXISTS listing_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  image_path TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- Shop "price list" images shown on the shop page (e.g. photographed price
-- tables). Owned by the shop's user row; cascade-deleted with the account.
CREATE TABLE IF NOT EXISTS shop_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  image_path TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shop_images_shop ON shop_images(shop_id, position);
CREATE INDEX IF NOT EXISTS idx_listing_images ON listing_images(listing_id, position);

CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  buyer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL,
  UNIQUE(listing_id, buyer_id)
);
CREATE INDEX IF NOT EXISTS idx_chats_buyer ON chats(buyer_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_chats_seller ON chats(seller_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT,
  image_path TEXT,
  masked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON chat_messages(chat_id, created_at);

CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  buyer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  final_price INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'proposed','buyer_accepted','seller_confirmed','rejected','cancelled','expired'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deals_chat ON deals(chat_id, status);
CREATE INDEX IF NOT EXISTS idx_deals_buyer ON deals(buyer_id, status);
CREATE INDEX IF NOT EXISTS idx_deals_seller ON deals(seller_id, status);

CREATE TABLE IF NOT EXISTS ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  reviewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reviewed_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stars INTEGER NOT NULL CHECK(stars BETWEEN 1 AND 5),
  comment TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(deal_id, reviewer_id)
);
CREATE INDEX IF NOT EXISTS idx_ratings_reviewed ON ratings(reviewed_user_id);

CREATE TABLE IF NOT EXISTS saved_listings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, listing_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read, created_at DESC);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('listing','user','chat')),
  target_id INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN (
    'fake_listing','wrong_specs','scam_attempt','inappropriate_chat','bypass_attempt','other'
  )),
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewed','dismissed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);

CREATE TABLE IF NOT EXISTS bypass_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  raw_text TEXT NOT NULL,
  matched_pattern TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bypass_user ON bypass_attempts(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Brand catalog. Moved out of the hardcoded BRANDS array in
-- governorates.js so admin operators can add/rename/remove brands from
-- the dashboard without an APK rebuild. 'name' is the canonical English
-- identifier we store in phone_listings.brand; 'display_ar' is the
-- optional Arabic label the mobile UI prefers when set.
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  display_ar TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_brands_position ON brands(position);

-- Promotional banners, dashboard-managed. Three surfaces driven by
-- (placement, brand):
--   placement='home'                   → the main feed (injected at slot 2)
--   placement='brand', brand=NULL      → shows on EVERY brand-filtered view
--   placement='brand', brand='Samsung' → shows only when that brand is filtered
-- Each banner is an uploaded image that links to either an in-app listing
-- (link_type='listing', link_value=listing id) or an external site
-- (link_type='external', link_value=https URL). The enabled column is the
-- on/off toggle; mobile only ever fetches enabled rows.
CREATE TABLE IF NOT EXISTS banners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  placement TEXT NOT NULL CHECK(placement IN ('home','brand')),
  brand TEXT,
  -- Geo target: NULL = all governorates, else a canonical English name
  -- ('Baghdad', 'Mosul', …). Lets a shop run a Baghdad banner and a
  -- separate Mosul one for the same placement.
  governorate TEXT,
  image_path TEXT NOT NULL,
  link_type TEXT NOT NULL CHECK(link_type IN ('listing','external')),
  link_value TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_banners_lookup ON banners(placement, enabled, position);

-- Listing-import staging queue. The admin uploads a CSV of scraped FB
-- posts; each row lands here as a pending job with a best-effort parse
-- (phone/price/storage/brand). The dashboard's Import page lets an
-- operator review, edit any field inline, then Approve (creates a real
-- phone_listings row + finds-or-creates the seller user keyed on
-- contact_phone) or Reject (just marks done, no listing). Avoids the
-- previous pattern of writing one-off seed scripts per CSV and lets us
-- bring messy Facebook data into a real moderation flow.
--   raw_json:    the original CSV row, JSON-encoded — kept for audit
--   parsed_json: {phone, brand, model, storage, asking_price,
--                 governorate, city, description, display_name,
--                 image_urls[]}
--   status:      pending | approved | rejected
--   listing_id:  set on approve → links to the phone_listings row
CREATE TABLE IF NOT EXISTS import_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  parsed_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  notes TEXT,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  listing_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_import_jobs_status ON import_jobs(status, created_at DESC);

-- Featured-listing payment requests. No gateway: the seller transfers airtime
-- to the owner's number and files a request here; an admin approves it from the
-- dashboard, which pins the listing (sets phone_listings.featured_until etc.).
--   tier:          'bronze' | 'silver' | 'gold' (see featureTiers.js)
--   amount/days/boosts_per_day: snapshot of the tier at request time
--   carrier:       'asiacell' | 'korek' the seller paid from
--   sender_phone:  the number they sent the airtime from (so the owner can
--                  match the incoming transfer)
--   status:        pending | approved | rejected
CREATE TABLE IF NOT EXISTS feature_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tier TEXT NOT NULL,
  amount INTEGER NOT NULL,
  days INTEGER NOT NULL,
  boosts_per_day INTEGER NOT NULL,
  carrier TEXT NOT NULL,
  sender_phone TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_feature_requests_status ON feature_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feature_requests_user ON feature_requests(user_id, created_at DESC);

-- Rewarded-ad boosts. One row per ATTEMPT, not per grant: a seller who starts
-- an ad and closes it early leaves a pending row that never becomes a
-- charge. That is the whole point — a boost is spent only when Google tells
-- our server, from Google's servers, that the ad was watched to the end.
--
-- Two unique indexes carry the anti-abuse weight:
--   nonce              minted here, sent to AdMob as custom_data, and the
--                      only way a callback can name an attempt. Unguessable.
--   ad_transaction_id  Google's id for the reward. UNIQUE means a replayed or
--                      duplicated callback is a no-op at the storage layer
--                      rather than something application code has to notice —
--                      the same trick the wallet uses for idempotent credits.
CREATE TABLE IF NOT EXISTS listing_boosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  nonce TEXT NOT NULL UNIQUE,
  ad_transaction_id TEXT UNIQUE,
  -- pending | reward_earned | boosted | scheduled | completed | failed.
  -- No CHECK: feature_requests.status has one and SQLite cannot extend it
  -- without rebuilding the table, which is a trap worth not repeating.
  status TEXT NOT NULL,
  boost_type TEXT,
  rank_at_request INTEGER,
  requested_at INTEGER NOT NULL,
  reward_earned_at INTEGER,
  granted_at INTEGER,
  failure_reason TEXT
);
-- The allowance query: "this user's grants in the last 24h", hottest path.
CREATE INDEX IF NOT EXISTS idx_listing_boosts_user ON listing_boosts(user_id, granted_at DESC);
CREATE INDEX IF NOT EXISTS idx_listing_boosts_listing ON listing_boosts(listing_id, requested_at DESC);

-- Wallet. A signed ledger, never a mutable balance column: the balance is
-- SUM(delta), so it can always be explained line by line, and a bug can be
-- corrected by posting a compensating row instead of editing history.
--
-- reason:   'promo_bonus'   credit granted when a bonus-bearing tier is approved
--           'feature_spend' debit when a listing is featured from balance
--           'admin_adjust'  manual correction from the dashboard
-- ref:      what the entry is about, so a request can be traced both ways.
CREATE TABLE IF NOT EXISTS wallet_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref_type TEXT,
  ref_id INTEGER,
  note TEXT,
  actor TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wallet_user ON wallet_entries(user_id, created_at DESC);
-- One entry of a given reason per referenced thing. Approving a request twice
-- (a double-clicked dashboard button, a future code path) cannot double-credit.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_ref_once
  ON wallet_entries(ref_type, ref_id, reason) WHERE ref_type IS NOT NULL;

-- Analytics event log for the "Contact & Demand" dashboard. Deliberately
-- schema-light and FK-free: an event is an immutable historical fact, so it
-- must survive deletion of the listing/user it references (a contact attempt
-- on a since-removed listing is still a real data point). brand + governorate
-- are denormalized at write time so the dashboard can filter/group without a
-- join back to a row that may no longer exist.
--   type: 'view' | 'search' | 'contact_call' | 'contact_whatsapp'
--   (chat contact + sold conversions come from the chats / phone_listings
--    tables directly, so they're retroactive and need no event rows.)
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  listing_id INTEGER,
  user_id INTEGER,
  brand TEXT,
  governorate TEXT,
  query TEXT,
  result_count INTEGER,
  created_at INTEGER NOT NULL
);
-- Daily-active users, one row per user per Baghdad day (see src/activity.js).
-- Deliberately NOT an events row per request: this table grows with
-- users×days, so a year of a few thousand users stays small, while a
-- request-level log would be millions of rows nobody queries individually.
CREATE TABLE IF NOT EXISTS user_active_days (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  -- Activity pings, NOT request count: the tracker writes at most once per
  -- user per 10 minutes, so this is roughly "10-minute windows in which the
  -- user was doing something", a rough session-length proxy. Reading it as
  -- requests would undercount by orders of magnitude.
  requests INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  platform TEXT,
  app_version TEXT,
  PRIMARY KEY(user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_active_days_day ON user_active_days(day);

CREATE INDEX IF NOT EXISTS idx_events_type_time ON events(type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_listing ON events(listing_id, type);
CREATE INDEX IF NOT EXISTS idx_events_search ON events(type, query);

-- Saved searches + alerts. A user stores browse criteria (brand, price
-- range, governorate, condition, free-text); when alerts_enabled they get a
-- push the moment a new listing matches. criteria_json holds the same filter
-- shape the browse endpoint accepts. last_notified_at throttles the push so
-- a broad search can't spam on a burst of new listings.
CREATE TABLE IF NOT EXISTS saved_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT,
  criteria_json TEXT NOT NULL,
  alerts_enabled INTEGER NOT NULL DEFAULT 1,
  last_notified_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_searches_user ON saved_searches(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_saved_searches_alerts ON saved_searches(alerts_enabled);

-- Price-drop watches on a specific listing. price_at_watch is the LOWEST
-- price this watcher has been told about (starts at the price when they
-- tapped watch): an alert fires only when the listing's price falls below
-- it, and the column is then updated to the new price. That makes repeat
-- drops alert once per new low, and a seller bouncing the price up and
-- down can't re-trigger the same alert.
CREATE TABLE IF NOT EXISTS price_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  price_at_watch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, listing_id)
);
CREATE INDEX IF NOT EXISTS idx_price_watches_listing ON price_watches(listing_id);

-- Wish list: "I want THIS device at THIS price or less". One row per wanted
-- device (exact catalog model) with the buyer's price ceiling. Fires when a
-- matching listing appears — either newly posted, or an existing listing
-- whose price drops through the ceiling. Distinct from saved_searches:
-- a wish is a specific device + budget, not stored browse filters.
CREATE TABLE IF NOT EXISTS wishlist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand TEXT NOT NULL,
  model TEXT NOT NULL,
  max_price INTEGER NOT NULL,
  last_notified_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, brand, model)
);
CREATE INDEX IF NOT EXISTS idx_wishlist_user ON wishlist_items(user_id, created_at DESC);

-- AI listing inspection results (see src/listingInspect.js). One row per
-- listing — a re-inspection after new photos replaces the previous verdict,
-- hence the UNIQUE. status tracks the human decision on top of the model's:
--   pending  = flagged, waiting for an operator to look
--   approved = operator judged it fine; listing stays up
--   removed  = listing was taken down (by the operator, or auto-reject)
--   error    = the inspection call itself failed; error holds why
CREATE TABLE IF NOT EXISTS listing_inspections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL,
  confidence TEXT NOT NULL,
  defects_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(listing_id)
);
CREATE INDEX IF NOT EXISTS idx_listing_inspections_queue ON listing_inspections(status, created_at DESC);

-- Social publish log. One row per "Publish to FB + IG" action from the
-- dashboard, used both as an audit trail and to enforce the per-day cap
-- (count today's rows). channels holds the per-platform Buffer result JSON.
-- FK-free like events — a publish is a historical fact.
CREATE TABLE IF NOT EXISTS social_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER,
  image_path TEXT,
  caption TEXT,
  channels TEXT,
  scheduled_for INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_social_posts_time ON social_posts(created_at DESC);

-- Structured device catalog (brand → device name), seeded from the bundled
-- GSMArena snapshot in src/data/deviceCatalog.json (2017+ devices). Powers
-- the post-listing "which device?" dropdown: the seller picks a brand, then
-- their exact device, instead of free-typing a model string that then has to
-- be parsed/normalized. Storage and RAM are deliberately NOT catalog rows —
-- they're variants of one device and stay separate form fields.
--   device_type: 'phone' | 'tablet' | 'watch', drives the app's type toggle
--   source:      'gsmarena' (seeded) | 'suggestion' (approved user request)
--   is_active:   lets an admin retire an entry without deleting history
CREATE TABLE IF NOT EXISTS device_catalog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand TEXT NOT NULL,
  device_type TEXT NOT NULL DEFAULT 'phone' CHECK(device_type IN ('phone','tablet','watch')),
  model TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'gsmarena',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(brand, device_type, model)
);
CREATE INDEX IF NOT EXISTS idx_device_catalog_lookup ON device_catalog(brand, device_type, is_active);

-- "My device isn't in the list" queue. When a seller can't find their device
-- they type it manually — the listing still posts with that free-text model,
-- and a row lands here for an admin to review on the dashboard. Approving
-- copies it into device_catalog so the next seller finds it in the dropdown.
-- FK-free like the events table: a suggestion is a historical fact that
-- should outlive deletion of the user or listing that triggered it.
CREATE TABLE IF NOT EXISTS device_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  brand TEXT NOT NULL,
  device_type TEXT NOT NULL DEFAULT 'phone' CHECK(device_type IN ('phone','tablet','watch')),
  model TEXT NOT NULL,
  listing_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  note TEXT,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_suggestions_status ON device_suggestions(status, created_at DESC);

-- ─── direct orders (cash on delivery) ────────────────────────────────
-- The marketplace is otherwise contact-only: a buyer rings the seller and
-- they settle it between themselves. An order-enabled shop is different —
-- the buyer checks out in-app and the shop ships to them.
--
-- Prices are SNAPSHOTTED onto order_items at checkout. A listing's
-- asking_price can change (or the listing can be deleted) long before the
-- order is delivered, and the customer owes what they were quoted, not
-- whatever the row says later. Same reason the device name is copied in:
-- an order must stay readable after its listing is gone.
--
-- Money is stored in whole IQD, matching phone_listings.asking_price. No
-- payment integration — COD only, so the total is what the courier collects.
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Human-facing reference the customer quotes on the phone ("IQ-1042").
  code TEXT NOT NULL UNIQUE,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- NULL for a guest checkout. Orders outlive accounts, so this is
  -- deliberately not a hard requirement.
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  governorate TEXT NOT NULL,
  address TEXT NOT NULL,
  note TEXT,
  subtotal INTEGER NOT NULL,
  shipping_fee INTEGER NOT NULL,
  total INTEGER NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'cod' CHECK(payment_method IN ('cod')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','confirmed','shipped','delivered','cancelled')),
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_shop ON orders(shop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at DESC);

-- listing_id keeps NO foreign key on purpose: deleting a listing must never
-- delete or blank a historical order line. The snapshot columns below are
-- the source of truth once the order exists.
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  listing_id INTEGER,
  brand TEXT NOT NULL,
  model TEXT NOT NULL,
  storage TEXT,
  color TEXT,
  image_path TEXT,
  unit_price INTEGER NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  line_total INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

-- What the shop PAID for a device. Deliberately its own table rather than a
-- column on phone_listings: the public listing routes build their response
-- by spreading a SELECT-star row, so a cost column there would ship the
-- shop's supplier price to every buyer that opens the ad. A separate table
-- cannot leak by accident — it has to be joined in on purpose.
CREATE TABLE IF NOT EXISTS listing_costs (
  listing_id INTEGER PRIMARY KEY REFERENCES phone_listings(id) ON DELETE CASCADE,
  cost_price INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

// Additive column migrations — safe to run every boot (PRAGMA-guarded so
// each no-ops once applied). Used to add new nullable columns to tables
// that already exist in a deployed database. Table/column names here are
// hardcoded literals, never user input.
for (const [table, column, type] of [
  ['banners', 'governorate', 'TEXT'],
  ['social_posts', 'scheduled_for', 'INTEGER'],
]) {
  const has = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!has) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    console.log(`[iqmobile] migration: ${table}.${column} added`);
  }
}

// ─── migrations ──────────────────────────────────────────────────────
// Migration v2: drop the restrictive CHECK on condition so 'repaired' (and
// any future condition) is accepted. Route-level validation handles this now.
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v2_condition'").get();
  if (!done) {
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec('ALTER TABLE phone_listings RENAME TO _phone_listings_v1');
      db.exec(`
        CREATE TABLE phone_listings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          brand TEXT NOT NULL,
          model TEXT NOT NULL,
          storage TEXT,
          color TEXT,
          condition TEXT NOT NULL,
          battery_health INTEGER,
          warranty_status TEXT,
          accessories_json TEXT NOT NULL DEFAULT '[]',
          asking_price INTEGER NOT NULL,
          governorate TEXT NOT NULL,
          city TEXT,
          description TEXT,
          status TEXT NOT NULL CHECK(status IN ('active','reserved','sold','expired','removed')),
          contact_phone TEXT,
          contact_whatsapp TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      // Explicit column list — column order in the physical file may differ
      // from the new schema if contact_phone/whatsapp were added via ALTER.
      db.exec(`
        INSERT INTO phone_listings(
          id, seller_id, brand, model, storage, color, condition,
          battery_health, warranty_status, accessories_json, asking_price,
          governorate, city, description, status,
          contact_phone, contact_whatsapp,
          created_at, expires_at, updated_at
        ) SELECT
          id, seller_id, brand, model, storage, color, condition,
          battery_health, warranty_status, accessories_json, asking_price,
          governorate, city, description, status,
          contact_phone, contact_whatsapp,
          created_at, expires_at, updated_at
        FROM _phone_listings_v1
      `);
      db.exec('DROP TABLE _phone_listings_v1');
    })();
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_listings_status ON phone_listings(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_listings_seller ON phone_listings(seller_id, status);
      CREATE INDEX IF NOT EXISTS idx_listings_brand  ON phone_listings(brand, model);
      CREATE INDEX IF NOT EXISTS idx_listings_gov    ON phone_listings(governorate, status);
    `);
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v2_condition','done')").run();
    console.log('[iqmobile] migration v2: condition CHECK removed');
  }
}

// Migration v3: repair foreign-key references that v2 left dangling. When
// v2 renamed phone_listings → _phone_listings_v1 (then dropped it), SQLite
// rewrote the REFERENCES clauses in dependent tables to point to the
// renamed table. After the drop those references became invalid, breaking
// any INSERT that triggers an FK check (e.g. uploading listing images).
//
// Fix: rewrite sqlite_master.sql in-place via PRAGMA writable_schema to
// flip _phone_listings_v1 back to phone_listings. This is the SQLite-
// recommended escape hatch for FK-reference repair (see sqlite.org docs
// on "Making Other Kinds Of Table Schema Changes").
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v3_fk_repair'").get();
  if (!done) {
    const broken = db.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE sql LIKE '%_phone_listings_v1%'",
    ).get().n;
    if (broken > 0) {
      // better-sqlite3 wraps the C library with a "safe mode" that blocks
      // writes to sqlite_master even when writable_schema is ON. The
      // documented escape hatch is db.unsafeMode(true) — required ONLY
      // for this targeted repair, immediately revoked afterwards.
      db.unsafeMode(true);
      db.pragma('foreign_keys = OFF');
      db.pragma('writable_schema = ON');
      db.exec(
        `UPDATE sqlite_master
         SET sql = REPLACE(sql, '_phone_listings_v1', 'phone_listings')
         WHERE sql LIKE '%_phone_listings_v1%'`,
      );
      db.pragma('writable_schema = OFF');
      db.pragma('foreign_keys = ON');
      db.unsafeMode(false);
      console.log(`[iqmobile] migration v3: repaired ${broken} dangling FK references`);
    }
    db.prepare(
      "INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v3_fk_repair','done')",
    ).run();
  }
}

// Idempotent column adds — reserved for future migrations.
//
// We swallow "duplicate column name" errors (the expected case when the
// column already exists), but log anything else loudly. The previous
// bare `catch {}` masked real failures (disk full, lock contention,
// genuinely bad SQL) and the app would boot into a half-migrated state
// where route code expecting the column crashed later with a confusing
// "no such column" instead of failing at startup.
function addColumnIfMissing(table, columnDef) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  } catch (e) {
    const msg = String(e?.message || e);
    if (/duplicate column name/i.test(msg)) return; // expected, normal idempotent path
    console.error(`[db] addColumnIfMissing ${table}.(${columnDef}) failed:`, msg);
  }
}
addColumnIfMissing('users', 'profile_image_path TEXT');
addColumnIfMissing('users', 'verified INTEGER NOT NULL DEFAULT 0');
// seller_type defaults to 'individual' so existing rows don't need backfill.
addColumnIfMissing('users', "seller_type TEXT NOT NULL DEFAULT 'individual'");
addColumnIfMissing('users', 'shop_years INTEGER');
addColumnIfMissing('users', 'is_guest INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('phone_listings', 'contact_phone TEXT');
addColumnIfMissing('phone_listings', 'contact_whatsapp TEXT');
// Profile-completion flow + edit limits. profile_completed flips to 1
// when the user finishes the first-login form (name, plus shop fields if
// seller_type='shop'). After that, each tracked field can be changed
// at most twice — counters increment on each PATCH that mutates them.
addColumnIfMissing('users', 'profile_completed INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'name_edit_count INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'shop_image_path TEXT');
addColumnIfMissing('users', 'shop_image_edit_count INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'shop_lat REAL');
addColumnIfMissing('users', 'shop_lng REAL');
addColumnIfMissing('users', 'shop_location_edit_count INTEGER NOT NULL DEFAULT 0');
// Hidden shops don't appear in the public Shops directory but stay reachable
// by direct id (e.g. a promo banner deep-linking to an aggregator shop).
addColumnIfMissing('users', 'shop_hidden INTEGER NOT NULL DEFAULT 0');
// Suppresses every contact channel for a seller — the shop page's call/WhatsApp
// buttons and the phone on each of its listings. Built for the aggregator price
// shop, which republishes OTHER shops' numbers: those belong to the source
// shops, so the aggregator must not become a contact channel for them. The
// numbers stay in the DB and are only omitted from responses, so clearing the
// flag restores them. Suppressing server-side also means apps already on the
// stores stop showing the buttons without needing an update.
addColumnIfMissing('users', 'shop_no_contact INTEGER NOT NULL DEFAULT 0');
// A shop operated from someone's personal account. When set on a shop row,
// that user receives every notification addressed to the shop (chat messages
// first and foremost) and can read/reply in the shop's chats from their own
// login. Built for the aggregator price shop: its own login (a placeholder
// phone) is never signed in anywhere, so buyer messages were landing in an
// inbox nobody looked at.
addColumnIfMissing('users', 'shop_manager_id INTEGER');

// Was this notification an INTERRUPTION, or just a row in the inbox?
//
// Without it the two are indistinguishable, which made the saved-search read
// rate unreadable: 14,055 alerts at 1.8% opened looked like people ignoring
// pushes, when most of those rows never pushed at all. The throttle in
// savedSearchThrottle.js counts pushes per person per day, so it needs to
// know which is which.
addColumnIfMissing('notifications', 'pushed INTEGER NOT NULL DEFAULT 0');



// Turns a shop into an order-taking storefront: its listings get an
// add-to-cart button and the app offers COD checkout instead of "call the
// seller". Off for every existing shop, so this changes nothing until a
// shop is explicitly opted in from the dashboard.
addColumnIfMissing('users', 'shop_orders_enabled INTEGER NOT NULL DEFAULT 0');
// Flat delivery charge in IQD, added once per order regardless of basket
// size. Per-shop rather than a global setting so a second storefront can
// price delivery differently later.
addColumnIfMissing('users', 'shop_shipping_fee INTEGER NOT NULL DEFAULT 5000');
// How long delivery takes, in days, as a "min-max" the storefront prints
// next to the fee. Delivery COST was stated three times across the buying
// flow and delivery TIME never once, which is the question a cash-on-
// delivery buyer actually has. Two columns rather than a free-text string
// so the dashboard can validate them and the app can format them itself.
// When each side last opened the thread, so the list can show an unread
// badge. There was no read tracking at all, which is why the chat list had
// no unread state to render — two threads from the same pseudonym looked
// identical whether one held five new messages or none.
// Devices signed in to the operator app. Keyed on the push token rather than
// the admin, because one person signs in on a phone and a tablet and both
// need waking — and because a token that re-registers under a different
// login must MOVE rather than duplicate.
db.exec(`
CREATE TABLE IF NOT EXISTS admin_devices (
  expo_push_token TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  platform TEXT,
  muted_kinds TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_devices_admin ON admin_devices(admin_id);
`);

addColumnIfMissing('chats', 'buyer_last_read_at INTEGER');
addColumnIfMissing('chats', 'seller_last_read_at INTEGER');

// Which shop an event belongs to.
//
// Events were listing-scoped, which cannot express "someone tapped call on
// the storefront" — that tap happens on the shop, and on the store's home
// screen there is no listing at all. Nullable: every marketplace event
// keeps a NULL here and behaves exactly as before.
// When an admin last said "this name is fine, stop showing it to me".
//
// The name-review queue held this in React state, so it survived exactly
// until the next refresh and the reviewer met the same rows again. Stored
// as a TIMESTAMP rather than a flag on purpose: the queue compares it to
// updated_at, so a listing the seller RENAMES after being skipped comes
// back for review, while one nobody has touched stays gone.
// ─── shop review ─────────────────────────────────────────────────────
// New shops are no longer public the instant they submit. 'pending' hides
// the shop's PUBLIC IDENTITY — the directory entry, the متجر badge, the shop
// page to anyone but its owner — while leaving the owner's listings live, so
// review gates promotion rather than trade. Shops are 54% of active
// inventory; holding that on a manual queue would punish honest sellers for
// our response time.
//
// DEFAULT 'approved', not 'pending': this column arrives on a database with
// 51 live shops, and defaulting to pending would silently delist every one
// of them on deploy. New registrations set 'pending' explicitly in the route.
addColumnIfMissing('users', "shop_status TEXT NOT NULL DEFAULT 'approved'");
addColumnIfMissing('users', 'shop_reviewed_at INTEGER');
addColumnIfMissing('users', 'shop_review_note TEXT');

// The review conversation. Not reusing `chats`: that table requires a
// listing_id and is keyed UNIQUE(listing_id, buyer_id), so an admin talking
// to a shop about the shop itself has nowhere to sit.
db.exec(`
CREATE TABLE IF NOT EXISTS shop_review_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'admin' | 'shop'. Not a user_id for the admin side: reviewers are an
  -- account today and could be several tomorrow, and the shop owner should
  -- see "الإدارة" either way.
  author TEXT NOT NULL,
  admin_id INTEGER,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_by_shop_at INTEGER,
  read_by_admin_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shop_review_msgs ON shop_review_messages(shop_id, created_at DESC);
`);

addColumnIfMissing('phone_listings', 'name_review_skipped_at INTEGER');

addColumnIfMissing('events', 'shop_id INTEGER');
// Created here, NOT in the schema block above: that block runs before the
// ALTER TABLE, so indexing shop_id there fails with "no such column" on
// every existing database.
db.exec('CREATE INDEX IF NOT EXISTS idx_events_shop ON events(shop_id, type, created_at DESC)');

// Banner analytics ride the same events table (types banner_impression /
// banner_click) rather than a table of their own — same querying, same
// retention story, and logEvent() already never breaks a request.
addColumnIfMissing('events', 'banner_id INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_events_banner ON events(banner_id, type, created_at DESC)');

addColumnIfMissing('users', 'shop_delivery_days_min INTEGER NOT NULL DEFAULT 2');
addColumnIfMissing('users', 'shop_delivery_days_max INTEGER NOT NULL DEFAULT 4');

// One-time repair: early shop-gallery and logo writes stored a bare filename
// ("lst_x.jpg") instead of the "/uploads/<file>" path the app resolves via
// fullImageUrl(getBaseUrl()+path) — so those images 404'd to a placeholder.
// Prefix any bare path. Idempotent: guards skip already-correct and remote
// (http) values, so re-running on every boot is a no-op.
db.exec(
  `UPDATE shop_images SET image_path='/uploads/'||image_path
   WHERE image_path IS NOT NULL AND image_path NOT LIKE '/uploads/%' AND image_path NOT LIKE 'http%'`,
);
db.exec(
  `UPDATE users SET shop_image_path='/uploads/'||shop_image_path
   WHERE shop_image_path IS NOT NULL AND shop_image_path NOT LIKE '/uploads/%' AND shop_image_path NOT LIKE 'http%'`,
);

// Soft-suspension marker. Non-null = user is banned from the API
// (requireAuth() rejects them with 403 'user_suspended'). null = active.
// Toggled from the admin dashboard's Users page.
addColumnIfMissing('users', 'suspended_at INTEGER');

// ─── revenue: featured listings ──────────────────────────────────────
// A listing is "featured" while featured_until > now. It then sorts above
// non-featured listings in every view it matches, ordered by boosted_at
// (re-stamped boosts_per_day times daily by the expirer). next_boost_at +
// boost_interval_ms drive that re-stamp; feature_tier records which tier
// paid for it. All null = a normal, non-featured listing.
addColumnIfMissing('phone_listings', 'featured_until INTEGER');
addColumnIfMissing('phone_listings', 'feature_tier TEXT');
addColumnIfMissing('phone_listings', 'boosted_at INTEGER');
addColumnIfMissing('phone_listings', 'next_boost_at INTEGER');
addColumnIfMissing('phone_listings', 'boost_interval_ms INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_listings_featured ON phone_listings(featured_until)');

// ─── the rewarded-ad boost ───────────────────────────────────────────
//
// A SECOND, free promotion path, and deliberately a different mechanism from
// the paid one above. Paid featuring buys 2 rotating PINNED slots; a boost
// buys a place back at the top of the ordinary recency stream. They must not
// be confused, which is why none of these columns is named `boost*_at` in the
// old sense — `boosted_at` above belongs to featuring, is re-stamped by the
// expirer every few hours, and is inert on a listing that is not featured.
//
//   bumped_at                     the ranking timestamp. NULL = never boosted,
//                                 in which case created_at ranks it. This is
//                                 the ONLY thing the feed sorts on that a
//                                 seller can move, and created_at is never
//                                 touched — it has to keep meaning "posted".
//   boost_highlight_until         the visual treatment's end. Server compares
//                                 it to the clock and sends `is_boosted`.
//   boost_scheduled_bump_at       Smart Boost: a listing already near the top
//                                 gets its bump LATER, so the reward is not
//                                 spent moving it from rank 3 to rank 1.
//   boost_scheduled_bump_done_at  set once the expirer has acted, so a
//                                 re-run cannot bump twice.
addColumnIfMissing('phone_listings', 'bumped_at INTEGER');
addColumnIfMissing('phone_listings', 'boost_highlight_until INTEGER');
addColumnIfMissing('phone_listings', 'boost_scheduled_bump_at INTEGER');
addColumnIfMissing('phone_listings', 'boost_scheduled_bump_done_at INTEGER');
// The feed's ORDER BY is an expression, so the index has to be one too or
// every browse request falls back to a full scan + sort.
db.exec('CREATE INDEX IF NOT EXISTS idx_listings_rank ON phone_listings(COALESCE(bumped_at, created_at) DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_listings_sched_bump ON phone_listings(boost_scheduled_bump_at) WHERE boost_scheduled_bump_at IS NOT NULL');

// "Last known price" marker for the price-aggregator shop. Set (to the ms
// timestamp it dropped off the sources' price lists) when a device is no
// longer being priced anywhere, so the app can grey the card + badge it
// "آخر سعر معروف · غير متوفر حالياً" instead of pretending it's in stock.
// null = a live, in-stock price. The expirer removes rows stale > 6 months.
addColumnIfMissing('phone_listings', 'stale_since INTEGER');

// What KIND of thing this listing is: 'phone' | 'tablet' | 'accessory'.
// NULL means phone — the marketplace is overwhelmingly phones and every row
// predating this column is one, so the default costs no backfill.
//
// It exists because the storefront sells tablets and earbuds alongside
// phones, and brand chips alone can't express that: "Honor" spans a phone, a
// tablet and five pairs of earbuds. Derived from the model name at import
// time rather than at query time, so the dashboard can correct the guesses —
// the supplier's own sheet files a Reno14F as a tablet.
addColumnIfMissing('phone_listings', 'product_type TEXT');

// Units in stock, for storefront shops that hold real inventory.
//
// NULL means UNTRACKED, and that is the right default for the marketplace:
// a private seller's listing is one physical phone, and "stock" is a
// meaningless idea there — it sells, and the status becomes 'sold'. Only a
// storefront needs a count, and only there does 0 mean "hide it".
addColumnIfMissing('phone_listings', 'stock_qty INTEGER');

// WHEN a listing sold. status='sold' is only a current-state flag, so
// before this column there was no way to ask "how many sold last week" —
// the analytics page's sold KPI silently returned the all-time total for
// every period, and updated_at is no substitute because it moves on any
// edit. Backfilled once from updated_at (approximate, see below).
addColumnIfMissing('phone_listings', 'sold_at INTEGER');

// "Call for price" — the supplier lists a device with no price yet (the Free
// Zone sheet ships Apple rows with a literal ٠). asking_price stays NOT NULL
// and positive because every query in the app sorts and filters on it; this
// flag says "don't show that number, and don't let anyone buy it". Checkout
// rejects these outright, so a placeholder price can never become a charge.
addColumnIfMissing('phone_listings', 'price_on_request INTEGER NOT NULL DEFAULT 0');

// SHA-256 of the uploaded image bytes. Exact-match duplicate detection:
// scammers overwhelmingly re-post the SAME file they downloaded from the
// original ad, so identical hashes across DIFFERENT sellers is a strong
// stolen-photo signal (it won't catch re-compressed copies — that needs a
// perceptual hash and a dependency; this is the zero-cost first line).
addColumnIfMissing('listing_images', 'image_hash TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_listing_images_hash ON listing_images(image_hash)');

// In-feed promo slots: a banner with in_feed=1 appears INSIDE the browse
// list (one every 5 listings) instead of the top carousel. Stored as
// placement='home' purely because the banners CHECK predates the idea and
// SQLite cannot extend a CHECK without rebuilding the table — the routes
// translate it to/from a virtual 'feed' placement so the dashboard and the
// app never see the workaround.
addColumnIfMissing('banners', 'in_feed INTEGER NOT NULL DEFAULT 0');

// Optional seller-uploaded video, ONE per listing. Held for review: the
// public listing shows it only once an operator approves (video_status
// 'pending' → 'approved'), because moderating a 30-second video after it
// went live is too late. Path cleared on rejection so the seller can try
// again with a different clip.
addColumnIfMissing('phone_listings', 'video_path TEXT');
addColumnIfMissing('phone_listings', 'video_status TEXT');
addColumnIfMissing('phone_listings', 'video_uploaded_at INTEGER');

// Key specs shown on the storefront product page: [{label, value}, …].
// A JSON column rather than a table because specs are always read as a whole
// list for one product, never queried or aggregated across products — a
// table would buy nothing and cost a join on every product page.
//
// Written to EVERY variant of a product at once (see the admin PATCH): the
// screen and chipset of a phone don't change with its storage, and making
// the operator retype them for the 128 and 256 GB rows would guarantee they
// drift apart.
addColumnIfMissing('phone_listings', 'specs_json TEXT');

// One-time backfill for rows that were already sold when the column landed.
// updated_at is the closest thing to a sale date we have — it's the last
// edit, which for a sold listing is usually the edit that marked it sold.
// It is an APPROXIMATION and anything older than the column is only as good
// as that assumption; new sales are stamped exactly.
db.prepare(
  "UPDATE phone_listings SET sold_at = updated_at WHERE status='sold' AND sold_at IS NULL",
).run();

// Cost snapshotted onto the order line, so margin history stays true after
// the supplier changes their price — the same reason unit_price is
// snapshotted rather than read back off the listing.
addColumnIfMissing('order_items', 'unit_cost INTEGER');

// ─── fulfilment ──────────────────────────────────────────────────────
// Who is carrying it, and what actually happened at the door.
addColumnIfMissing('orders', 'courier TEXT');
addColumnIfMissing('orders', 'tracking_note TEXT');
// What the courier actually charged. shipping_fee is what the CUSTOMER was
// quoted (flat 5,000); the real cost varies by governorate, and the gap
// between the two is the shop's delivery margin — invisible until both
// numbers exist side by side.
addColumnIfMissing('orders', 'delivery_cost INTEGER');
// WHEN it was delivered. Same lesson as phone_listings.sold_at: 'delivered'
// is a current-state flag, and without a timestamp no report can ask how
// much was delivered in a window — only how much was ORDERED in one.
addColumnIfMissing('orders', 'delivered_at INTEGER');

// A return is a delivered order that came back. It is deliberately NOT a
// sixth status: orders.status carries a CHECK constraint, SQLite cannot
// alter one, and rebuilding a live orders table to add an enum value is a
// bad trade. Flagging it keeps the delivery history intact — the order WAS
// delivered — while letting revenue subtract it.
addColumnIfMissing('orders', 'returned_at INTEGER');
addColumnIfMissing('orders', 'return_reason TEXT');

// ─── revenue: shops ──────────────────────────────────────────────────
// A "shop" is a user with seller_type='shop'. These columns hold the shop
// profile shown in the Shops directory + shop page. shop_featured_until > now
// pins the shop to the top of its governorate (admin-granted, free for now).
addColumnIfMissing('users', 'shop_name TEXT');
addColumnIfMissing('users', 'shop_bio TEXT');
addColumnIfMissing('users', 'shop_phone TEXT');
addColumnIfMissing('users', 'shop_whatsapp TEXT');
addColumnIfMissing('users', 'shop_address TEXT');
addColumnIfMissing('users', 'shop_featured_until INTEGER');
addColumnIfMissing('users', 'shop_created_at INTEGER');
// Extra contact channels for the shop page. shop_phones is a JSON array of
// normalized numbers (shops often have several branch lines); shop_phone
// stays the legacy primary. shop_facebook / shop_instagram hold profile URLs.
addColumnIfMissing('users', 'shop_phones TEXT');
addColumnIfMissing('users', 'shop_facebook TEXT');
addColumnIfMissing('users', 'shop_instagram TEXT');
// Qi Card feature payments carry the sender's account name, not a SIM.
addColumnIfMissing('feature_requests', 'sender_name TEXT');
// When we asked "are you still interested?" about a request that has been
// pending for a day. Stamped rather than derived, so the reminder goes out
// exactly once no matter how often the sweep runs or how long the request
// then sits in the queue.
addColumnIfMissing('feature_requests', 'nudged_at INTEGER');

// Shop-level paid featuring + verification, both requested from the
// merchant panel and approved by the admin. Statuses route-validated
// (pending/approved/rejected) — no CHECK, per the condition-column
// precedent.
db.exec(`CREATE TABLE IF NOT EXISTS shop_feature_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tier TEXT NOT NULL,
  amount INTEGER NOT NULL,
  days INTEGER NOT NULL,
  carrier TEXT NOT NULL,
  sender_phone TEXT,
  sender_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shop_feature_requests ON shop_feature_requests(status, created_at DESC);
CREATE TABLE IF NOT EXISTS shop_verification_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shop_verification_requests ON shop_verification_requests(status, created_at DESC);`);

// ─── Advanced store dashboard (spec §1–§14) ──────────────────────────
// Two tiers: 'simple' (what every shop has) and 'advanced' (inventory
// tooling). Additive by construction — advanced only ever unlocks extra
// surfaces, never removes one.
addColumnIfMissing('users', "shop_tier TEXT NOT NULL DEFAULT 'simple'");
addColumnIfMissing('users', 'shop_tier_state TEXT');          // requested|pending_review|approved|rejected
addColumnIfMissing('users', 'shop_tier_reviewed_at INTEGER');
addColumnIfMissing('users', 'shop_tier_rejected_at INTEGER'); // 30-day re-apply gate
addColumnIfMissing('users', 'shop_tier_flagged_at INTEGER');  // 60 days below every signal
addColumnIfMissing('users', 'shop_sells_new INTEGER');        // qualification signal + §6 gate
// Per-channel contact toggles. NULL counts as ON so existing shops keep
// every channel; the server refuses to turn the last one off.
addColumnIfMissing('users', 'shop_ch_call INTEGER');
addColumnIfMissing('users', 'shop_ch_whatsapp INTEGER');
addColumnIfMissing('users', 'shop_ch_chat INTEGER');
// Who made the shop: 'admin' (dashboard or an import) or 'self' (the owner,
// from the app). An admin-made shop's owner never installed the app, so its
// WhatsApp and chat buttons would reach nobody — the app shows call only
// (see contactChannels.js). NULL is pre-column and reads as self: the safe
// default, every button on.
addColumnIfMissing('users', 'shop_origin TEXT');
// One-time backfill for rows that predate the column. The mark that is
// specific to the admin insert is display_name = shop_name: POST /admin/shops
// writes the shop name into both, while /shops/register never touches
// display_name (the owner keeps the name they signed up with). password_hash
// alone is NOT that mark — signup is OTP-based, so nearly every account has
// it empty; an earlier version of this backfill keyed on it and stamped 76
// shops instead of 17 (2026-09-02). Only self-registration passes review,
// so a reviewed row is self even when the two names match. Anything not
// matched stays NULL (reads as self) rather than guess; new rows are stamped
// at creation, and the dashboard can flip any row by hand.
db.prepare(
  `UPDATE users SET shop_origin='admin'
    WHERE seller_type='shop' AND shop_origin IS NULL
      AND display_name = shop_name
      AND shop_reviewed_at IS NULL
      AND phone NOT LIKE 'guest:%'
      AND COALESCE(shop_no_contact,0)=0`,
).run();
// Upgrade-offer pacing (§2): at most one prompt per 7 days, and «بعدين»
// silences it for 14.
addColumnIfMissing('users', 'shop_offer_last_at INTEGER');
addColumnIfMissing('users', 'shop_offer_dismissed_until INTEGER');

// Drafts deliberately ride status='removed' + is_draft=1 rather than a new
// status value: eleven public queries filter `status != 'removed'`, so a
// 'draft' status would surface unfinished listings in the feed, in search
// and in the shop's public listing_count. This way every existing query
// excludes them already and only the panel goes looking.
addColumnIfMissing('phone_listings', 'is_draft INTEGER NOT NULL DEFAULT 0');
// A listing the AI quality check judged BAD (broken screen, dead touch,
// shattered back, "not working" in the text) is held back from publishing
// until an operator decides. Same trick as drafts, for the same reason:
// status='removed' + review_hold=1 is invisible to every public query
// already; only the seller's own list and the review queue go looking.
// Approve → status='active', review_hold=0. Reject → stays 'removed',
// review_hold=0. See listingInspect.js.
addColumnIfMissing('phone_listings', 'review_hold INTEGER NOT NULL DEFAULT 0');
// Hidden because its seller is banned: the status it had before, to be put
// back if the ban is lifted. NULL for every other listing. See banHide.js.
// The UPDATE settles accounts banned before this column existed, and keeps
// the rule true whatever a script did: banned means nothing on the market.
addColumnIfMissing('phone_listings', 'ban_hidden_status TEXT');
db.prepare(
  `UPDATE phone_listings SET ban_hidden_status=status, status='removed', updated_at=?
    WHERE status IN ('active','reserved','sold','expired')
      AND seller_id IN (SELECT id FROM users WHERE suspended_at IS NOT NULL)`,
).run(Date.now());
// Where a listing stands with the AI quality check, for apps that WAIT for
// the verdict before the listing goes live (≥ 1.0.0; listingInspect.js):
//   awaiting  = created hidden, photos still arriving
//   checking  = the model is looking
//   passed    = clean; published by the check
//   unchecked = published without a verdict (check off, no photos, or the
//               vendor failed — the seller is never blocked by our outage)
//   review    = the model objected; hidden until an operator decides
//   approved  = operator published it
//   rejected  = operator (or a confident auto-reject) refused it
// NULL for every listing that predates the gate or came from an older app.
addColumnIfMissing('phone_listings', 'inspection_state TEXT');
db.exec(`CREATE INDEX IF NOT EXISTS idx_listings_gate
  ON phone_listings(inspection_state, updated_at) WHERE inspection_state IN ('awaiting','checking')`);
// What the AI check DID with its verdict, next to the verdict itself:
//   logged    = check-only mode; the listing was left alone
//   published = decide mode, judged good; live
//   held      = decide mode, unsure; unpublished until an operator decides
//   rejected  = decide mode, judged bad with high confidence; unpublished,
//               seller told, operator can overturn
//   deleted   = the seller deleted the listing while a row was open
addColumnIfMissing('listing_inspections', 'action TEXT');
// Who produced the row: 'model' (a vendor call) or 'words' (the keyword
// gate, retired 2026-10-01 — it queued «ضد الكسر» as a defect and nothing it
// wrote survived review). Only the model writes rows now; 'words' is kept
// so the old rows still say what they were. Old rows are told apart by the
// gate's fixed evidence wording.
addColumnIfMissing('listing_inspections', 'judged_by TEXT');
// What the operator wrote when refusing — shown to the seller on the
// listing's status page, so "لم يُنشر" comes with a why.
addColumnIfMissing('listing_inspections', 'operator_note TEXT');
db.prepare("UPDATE listing_inspections SET judged_by='words' WHERE judged_by IS NULL AND error IS NULL AND defects_json LIKE '%الوصف يذكر: «%'").run();
db.prepare("UPDATE listing_inspections SET judged_by='model' WHERE judged_by IS NULL").run();
// Actual transacted price (§10) — the dataset the marketplace has never had.
addColumnIfMissing('phone_listings', 'sale_price INTEGER');
// Idempotency for POST /listings. The mobile wizard generates one key per
// draft and sends it with the create; a retry of a create whose RESPONSE
// was lost on a flaky link (the listing exists, the phone never heard) hits
// the unique index and gets the existing row back instead of making a
// twin. Scoped per seller so keys never have to be globally unique, and
// partial so the years of rows that predate it don't collide on NULL.
addColumnIfMissing('phone_listings', 'client_key TEXT');

// Structured condition answers (screen / body / repairs / water). One JSON
// column rather than four, following accessories_json: the question set will
// grow, and a migration per question is not a plan. Values are validated
// against conditionDetails.js, which draws them from the SAME vocabulary the
// AI inspector uses — that is what makes a seller's declaration and the
// photo verdict directly comparable instead of prose versus an enum.
// Default '{}' so every existing listing reads as "asked nothing", which is
// true, and is distinct from a seller who answered «غير معروف».
addColumnIfMissing('phone_listings', "condition_details_json TEXT NOT NULL DEFAULT '{}'");

// Is the asking price firm or open to an offer? `price_on_request` already
// covered the third state (no public price) but is a supplier-import concept
// the mobile wizard could never set; this is the everyday one. Default
// 'fixed' so every existing listing keeps meaning exactly what it meant.
addColumnIfMissing('phone_listings', "price_mode TEXT NOT NULL DEFAULT 'fixed'");

// Brand logo for the request funnel's brand grid. Nullable and stays that
// way: the grid falls back to a name+count card, so a brand with no logo is
// a plainer card rather than a hole. That matters because the logos are
// manufacturer trademarks supplied by the operator, not something the app
// ships — brands will be logo-less until someone uploads one.
addColumnIfMissing('brands', 'logo_path TEXT');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_listings_client_key
  ON phone_listings(seller_id, client_key) WHERE client_key IS NOT NULL`);
addColumnIfMissing('chats', 'closed_at INTEGER');

db.exec(`
CREATE TABLE IF NOT EXISTS shop_tier_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_name TEXT,
  governorate TEXT,
  device_count_approx INTEGER,
  sells_new INTEGER NOT NULL DEFAULT 0,
  phone TEXT,
  whatsapp TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  admin_note TEXT,
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  reviewed_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shop_tier_requests ON shop_tier_requests(status, created_at DESC);

-- Materialised qualification signals. Recomputed daily by shopJobs.js —
-- never derived on a dashboard load (spec §14).
CREATE TABLE IF NOT EXISTS shop_signals (
  shop_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  active_listings INTEGER NOT NULL DEFAULT 0,
  listings_30d INTEGER NOT NULL DEFAULT 0,
  contacts_30d INTEGER NOT NULL DEFAULT 0,
  whatsapp_30d INTEGER NOT NULL DEFAULT 0,
  chat_30d INTEGER NOT NULL DEFAULT 0,
  call_30d INTEGER NOT NULL DEFAULT 0,
  qualifies INTEGER NOT NULL DEFAULT 0,
  below_since INTEGER,
  computed_at INTEGER NOT NULL
);

-- Materialised per-listing diagnostics (§7). reason_code is what makes a
-- weak metric actionable; the UI refuses to render a number without one.
CREATE TABLE IF NOT EXISTS listing_diagnostics (
  listing_id INTEGER PRIMARY KEY REFERENCES phone_listings(id) ON DELETE CASCADE,
  seller_id INTEGER NOT NULL,
  views_30d INTEGER NOT NULL DEFAULT 0,
  contacts_30d INTEGER NOT NULL DEFAULT 0,
  last_contact_at INTEGER,
  photo_count INTEGER NOT NULL DEFAULT 0,
  price_delta_pct INTEGER,
  reason_code TEXT,
  computed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listing_diag_seller ON listing_diagnostics(seller_id);

-- Unmet demand (§8): searches that returned nothing, by governorate.
CREATE TABLE IF NOT EXISTS demand_queries (
  governorate TEXT NOT NULL,
  query_norm TEXT NOT NULL,
  searches_7d INTEGER NOT NULL,
  computed_at INTEGER NOT NULL,
  PRIMARY KEY(governorate, query_norm)
);

CREATE TABLE IF NOT EXISTS shop_quick_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_quick_replies_shop ON shop_quick_replies(shop_id, position);

CREATE TABLE IF NOT EXISTS chat_blocks (
  shop_id INTEGER NOT NULL,
  buyer_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(shop_id, buyer_id)
);

-- Bulk undo (§4): the 30-second window. payload_json holds the BEFORE
-- values, so undo is a restore, not an inverse operation — a percentage
-- price change can't be un-applied arithmetically without drift.
CREATE TABLE IF NOT EXISTS bulk_undo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  affected INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bulk_undo_shop ON bulk_undo(shop_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_kind TEXT NOT NULL,        -- admin | shop | system
  actor_id INTEGER,
  action TEXT NOT NULL,
  target_kind TEXT,
  target_id INTEGER,
  detail_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_time ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_target ON audit_log(target_kind, target_id);

-- ─── device spec sheets ──────────────────────────────────────────────
-- Specs belong to the DEVICE, not to the listing: forty sellers of the
-- same iPhone 13 Pro Max share one sheet, and a listing posted tomorrow
-- inherits it without anyone typing anything.
--
-- Sourced from GSMArena, the same place device_catalog came from. Numbers
-- are split out of the prose (display_inches, battery_mah, charge_w) so the
-- app can render a compact spec strip, and the prose is kept beside them so
-- nothing has to be re-fetched to show a detail we didn't parse.
CREATE TABLE IF NOT EXISTS device_specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL DEFAULT 'gsmarena',
  source_url TEXT NOT NULL UNIQUE,
  source_name TEXT NOT NULL,          -- the maker's own name for it
  brand TEXT,
  display_inches REAL,
  display TEXT,
  display_resolution TEXT,
  display_type TEXT,
  chipset TEXT,
  cpu TEXT,
  gpu TEXT,
  ram_gb TEXT,                        -- "8" or "8/12" when it ships in several
  storage_options TEXT,
  battery_mah INTEGER,
  battery TEXT,
  charging TEXT,
  charge_w REAL,                      -- wired; the number a buyer asks about
  charge_w_wireless REAL,
  camera_main TEXT,
  camera_main_video TEXT,
  camera_selfie TEXT,
  camera_selfie_video TEXT,
  os TEXT,
  network TEXT,
  announced TEXT,
  body TEXT,
  sim TEXT,
  raw_json TEXT,
  fetched_at INTEGER NOT NULL
);

-- Which (brand, model) text a real listing carries -> which sheet.
--
-- Deliberately an exact-match table rather than fuzzy matching at read time:
-- the matching is hard (Arabic, "+" vs "Plus", model years) and doing it in
-- two languages would guarantee drift. The importer decides once; the server
-- only ever does an equality lookup, so a listing either resolves or doesn't.
CREATE TABLE IF NOT EXISTS device_spec_map (
  brand TEXT NOT NULL,
  model_norm TEXT NOT NULL,           -- LOWER(TRIM(model))
  spec_id INTEGER NOT NULL,
  confidence TEXT NOT NULL,           -- exact | loose | prefix | manual
  created_at INTEGER NOT NULL,
  PRIMARY KEY (brand, model_norm)
);
CREATE INDEX IF NOT EXISTS idx_device_spec_map_spec ON device_spec_map(spec_id);`);
// Per-shop merchant panel (dormant behind the multi_shop_orders switch):
// each shop can get its own dashboard username/password, scoped to its
// orders only. Set by the admin from the shops page.
// Delivery availability, declared by the shop at registration. NULL =
// never declared (old app builds) — the filter treats only 1 as yes.
addColumnIfMissing('users', 'shop_delivery INTEGER');
// Per-shop COD promise: NULL/1 = الدفع عند الاستلام shown; 0 = payment
// arranged with the shop (order still records 'cod' — cash either way).
addColumnIfMissing('users', 'shop_cod_enabled INTEGER');
addColumnIfMissing('users', 'shop_dash_username TEXT');
addColumnIfMissing('users', 'shop_dash_password_hash TEXT');

// Seed the brands table on first boot. Mirrors the historical hardcoded
// list from governorates.js so existing listings stay valid. Skips if
// any brand row exists (so re-runs / restarts don't double-insert and
// don't fight an admin-edited table).
{
  const have = db.prepare('SELECT COUNT(*) AS n FROM brands').get().n;
  if (have === 0) {
    const ins = db.prepare(
      'INSERT INTO brands(name, display_ar, position, created_at) VALUES(?,?,?,?)',
    );
    const t = Date.now();
    const SEED = [
      'Apple', 'Samsung', 'Xiaomi', 'Realme', 'Tecno', 'Huawei',
      'OPPO', 'Vivo', 'OnePlus', 'Google', 'Nokia', 'Motorola',
      'Honor', 'Infinix', 'POCO', 'Nubia', 'Oukitel', 'Blackview', 'Other',
    ];
    db.transaction(() => {
      SEED.forEach((name, i) => ins.run(name, null, i + 1, t));
    })();
    console.log(`[db] seeded ${SEED.length} brands`);
  }
}

// Migration v4: add POCO/Nubia/Oukitel to the brand catalog + re-file any
// existing "Other" listing whose model text clearly names a real brand.
// Runs AFTER the seed block so a fresh DB seeds its full list first (and
// this then no-ops). On an existing DB the seed is skipped, so this is the
// path that adds the newer brands + backfills. Guarded by a settings flag
// so it runs exactly once. detectBrand is the same keyword matcher the CSV
// importer uses; we only reassign to a brand that actually exists in the
// catalog, so an unknown detection (or a brand we haven't added) stays
// "Other" rather than creating a dangling brand value.
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v4_brand_backfill'").get();
  if (!done) {
    const t = Date.now();
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM brands').get().m;
    const insBrand = db.prepare('INSERT OR IGNORE INTO brands(name, display_ar, position, created_at) VALUES(?,?,?,?)');
    ['Honor', 'Infinix', 'POCO', 'Nubia', 'Oukitel'].forEach((n, i) => insBrand.run(n, null, maxPos + i + 1, t));

    const valid = new Set(db.prepare('SELECT name FROM brands').all().map((r) => r.name));
    const others = db.prepare("SELECT id, model, description FROM phone_listings WHERE brand='Other'").all();
    const upd = db.prepare('UPDATE phone_listings SET brand=?, updated_at=? WHERE id=?');
    let n = 0;
    db.transaction(() => {
      for (const r of others) {
        const guess = detectBrand(`${r.model} ${r.description || ''}`, null);
        if (guess && guess !== 'Other' && valid.has(guess)) { upd.run(guess, t, r.id); n++; }
      }
    })();
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v4_brand_backfill','done')").run();
    console.log(`[iqmobile] migration v4: brand catalog topped up, backfilled ${n} 'Other' listings`);
  }
}

// Migration v5: add Blackview + re-file any "Other" listing that names it.
// Same idempotent shape as v4 — a separate flag so it runs once on existing
// DBs (fresh DBs already seed Blackview above and this no-ops).
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v5_blackview'").get();
  if (!done) {
    const t = Date.now();
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM brands').get().m;
    db.prepare('INSERT OR IGNORE INTO brands(name, display_ar, position, created_at) VALUES(?,?,?,?)')
      .run('Blackview', null, maxPos + 1, t);
    const valid = new Set(db.prepare('SELECT name FROM brands').all().map((r) => r.name));
    const others = db.prepare("SELECT id, model, description FROM phone_listings WHERE brand='Other'").all();
    const upd = db.prepare('UPDATE phone_listings SET brand=?, updated_at=? WHERE id=?');
    let n = 0;
    db.transaction(() => {
      for (const r of others) {
        const guess = detectBrand(`${r.model} ${r.description || ''}`, null);
        if (guess && guess !== 'Other' && valid.has(guess)) { upd.run(guess, t, r.id); n++; }
      }
    })();
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v5_blackview','done')").run();
    console.log(`[iqmobile] migration v5: Blackview added, backfilled ${n} 'Other' listings`);
  }
}

// Migration v6: add Redmi + Itel to the brand catalog. Both ship in the
// device-catalog snapshot below (Redmi alone is ~210 devices — GSMArena
// files it under Xiaomi, but Iraqi buyers shop it as its own brand), so
// without this a seller could pick a Redmi device whose brand doesn't
// exist in `brands` and the listing POST would reject it.
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v6_redmi_itel'").get();
  if (!done) {
    const t = Date.now();
    const maxPos = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM brands').get().m;
    const ins = db.prepare('INSERT OR IGNORE INTO brands(name, display_ar, position, created_at) VALUES(?,?,?,?)');
    ['Redmi', 'Itel'].forEach((n, i) => ins.run(n, null, maxPos + i + 1, t));
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v6_redmi_itel','done')").run();
    console.log('[iqmobile] migration v6: Redmi + Itel brands added');
  }
}

// Migration v7: repair ×1000 price typos. Before the client-side price
// nudge shipped, sellers often typed prices in "thousands" (250 meaning
// 250,000 IQD), and those listings poison the price_asc sort. Multiply
// every sub-1000 price ≥ 40 by 1000 — 999 IQD is below any real device
// price, and ×1000 lands every such row in the realistic market band.
// (The one row below 40 — a placeholder price of 1 — stays untouched:
// ×1000 would still be junk and the real price is unknowable.) Two active
// flagship listings priced 1350/1365 (iPhone 16 Pro Max; market comps
// 1.3–1.45M) are repaired by explicit id, each with a < 2000 guard so
// even a re-run could never multiply them twice.
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v7_price_backfill'").get();
  if (!done) {
    let general, explicit;
    db.transaction(() => {
      general = db.prepare(
        'UPDATE phone_listings SET asking_price = asking_price*1000 WHERE asking_price >= 40 AND asking_price < 1000',
      ).run();
      explicit = db.prepare(
        'UPDATE phone_listings SET asking_price = asking_price*1000 WHERE id IN (738, 727) AND asking_price < 2000',
      ).run();
    })();
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v7_price_backfill','done')").run();
    console.log(`[iqmobile] migration v7: price ×1000 backfill — ${general.changes} sub-1000 rows + ${explicit.changes} explicit rows repaired`);
  }
}

// Price-aggregator source cull (2026-08-23, owner request): the hidden
// price shop (#2548) keeps only prices sourced from Free Zone imports
// (no contact number) and the four approved pages — IQ Mobile, Trend,
// عالم القلعة, Sonic. Listings sourced from Point mobile (07711581025)
// and برج العرب (07722222614) are turned off. Source attribution lives
// in each aggregated listing's contact_whatsapp. Flag-guarded one-shot;
// rows are kept as status='removed' so this is reversible by hand.
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='migration_v8_price_source_cull'").get();
  if (!done) {
    const r = db.prepare(
      `UPDATE phone_listings SET status='removed', updated_at=?
        WHERE seller_id = 2548 AND status='active'
          AND contact_whatsapp IN ('07711581025','07722222614')`,
    ).run(Date.now());
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('migration_v8_price_source_cull','done')").run();
    console.log(`[iqmobile] migration v8: price-source cull — ${r.changes} aggregated listings turned off`);
  }
}

// Seed the device catalog from the bundled GSMArena snapshot (~4k rows for
// 20 brands, 2017→present). One transaction, flag-guarded so it runs exactly
// once. INSERT OR IGNORE means a later re-seed (bump the flag key to
// device_catalog_seed_v2 when shipping a refreshed snapshot) tops up new
// devices without clobbering admin edits, deactivations, or entries that
// came from approved user suggestions.
//
// Path is resolved from import.meta.url rather than cwd — pm2/systemd can
// start us from anywhere, and the repo path contains spaces so the URL must
// go through fileURLToPath (a raw .pathname would keep the %20).
{
  const done = db.prepare("SELECT value FROM app_settings WHERE key='device_catalog_seed_v1'").get();
  if (!done) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'deviceCatalog.json');
    if (!fs.existsSync(file)) {
      console.warn(`[iqmobile] device catalog snapshot missing at ${file} — dropdown will be empty until it ships`);
    } else {
      const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ins = db.prepare(
        `INSERT OR IGNORE INTO device_catalog(brand, device_type, model, source, created_at)
         VALUES(?,?,?,'gsmarena',?)`,
      );
      const t = Date.now();
      let n = 0;
      db.transaction(() => {
        for (const [brand, byType] of Object.entries(snapshot)) {
          for (const [type, models] of Object.entries(byType)) {
            for (const model of models) { ins.run(brand, type, model, t); n++; }
          }
        }
      })();
      db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('device_catalog_seed_v1','done')").run();
      console.log(`[iqmobile] device catalog seeded: ${n} devices across ${Object.keys(snapshot).length} brands`);
    }
  }
}

// seed default settings
const setSetting = db.prepare('INSERT OR IGNORE INTO app_settings(key, value) VALUES(?,?)');
setSetting.run('listing_ttl_days', String(process.env.LISTING_TTL_DAYS || 30));
setSetting.run('catalogue_ttl_days', '548'); // the hidden shops (price book, store): a year and a half — listingTtl.js
setSetting.run('reserve_on_confirm', '1'); // 1 = reserved, 0 = sold
setSetting.run('shops_unlimited_listings', '1'); // 1 = shops bypass the create rate limit, 0 = shops capped like individuals
setSetting.run('listings_never_expire', '1'); // 1 = show all listings, ignore TTL; 0 = expire after listing_ttl_days
// AI listing inspection. Both default OFF: the feature does nothing until an
// operator turns it on in the dashboard (and it needs the model's API key).
// The first switch only CHECKS: every result is recorded and shown in the
// dashboard, every listing stays live. The second lets the AI DECIDE —
// publish, reject, or hold for a human — and is a deliberate separate opt-in
// because a wrong decision costs a seller their ad. (The older
// listing_inspection_hold / _autoreject keys are no longer read.)
setSetting.run('listing_inspection_enabled', '0');
setSetting.run('listing_inspection_decide', '0');
// Which model judges, chosen in the dashboard. Empty = LISTING_INSPECT_MODEL
// from .env, else the built-in default (see listingInspect.js).
setSetting.run('listing_inspection_model', '');

// Rewarded-ad listing boost. OFF by default, like every other new switch
// here: shipping the code must change nothing until an operator says so.
// The ad unit IDs are settings rather than constants so the owner can create
// them in AdMob and paste them into the dashboard without an app release —
// empty means "use Google's official test units", which is what a debug
// build should be watching anyway.
setSetting.run('rewarded_boost_enabled', '0');
setSetting.run('rewarded_boost_max_per_24h', '2');
setSetting.run('rewarded_boost_min_interval_hours', '4');
setSetting.run('rewarded_boost_highlight_hours', '4');
// "Near the top" for Smart Boost. A listing inside this many places does not
// spend its bump now; it gets highlighted now and bumped when the highlight
// ends, so the reward is not wasted moving it from rank 3 to rank 1.
setSetting.run('rewarded_boost_top_threshold', '20');
setSetting.run('admob_rewarded_unit_android', '');
setSetting.run('admob_rewarded_unit_ios', '');

// Minimum supported app version. Both default to '0' = nothing enforced, so
// shipping this changes nothing until an operator sets a floor.
//   min_supported_version — below this the app blocks with an update wall.
//     Set it only for a genuinely breaking change: it locks people out.
//   nag_below_version     — below this the app shows a dismissible prompt.
// Server-controlled so the threshold can move without another release.
setSetting.run('min_supported_version', '0');
setSetting.run('nag_below_version', '0');

// Home overlay — a dashboard-controlled interstitial shown over the listing
// feed (sponsor, promo, service notice). Off by default; everything about it
// is a setting so the copy, link and image change without a deploy.
setSetting.run('overlay_enabled', '0');
setSetting.run('overlay_title', '');
setSetting.run('overlay_body', '');
setSetting.run('overlay_image', '');
setSetting.run('overlay_cta_label', '');
setSetting.run('overlay_cta_url', '');
// Bumping this makes the overlay reappear for everyone who dismissed the
// previous one — without it, editing the copy would show a new message only
// to people who had never seen the old one.
setSetting.run('overlay_version', '1');
// 'once' = until dismissed, 'always' = every cold start. 'always' is for an
// urgent notice only; it is hostile as a permanent setting.
setSetting.run('overlay_frequency', 'once');

// reference: governorate list lives in code; no row needed
void GOVERNORATES;

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
  return row?.value;
}

export function setSettingValue(key, value) {
  db.prepare(
    'INSERT INTO app_settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(key, String(value));
}

export function now() {
  return Date.now();
}

// Preserve unknown historical registration dates; imported sellers are not signups.
addColumnIfMissing('users', 'registered_at INTEGER');
addColumnIfMissing('users', 'guest_created_at INTEGER');
db.exec(`
CREATE TABLE IF NOT EXISTS analytics_metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_users_registered_at ON users(registered_at);
CREATE INDEX IF NOT EXISTS idx_users_guest_created_at ON users(guest_created_at);
`);
db.prepare("INSERT OR IGNORE INTO analytics_metadata(key,value) VALUES('registration_tracking_start',?)").run(Date.now());

// ─── phone requests («أدور على…») ──────────────────────────────────────
//
// The active counterpart to wishlist_items. A wish is private and passive:
// the buyer waits for a listing to appear. A REQUEST is published — it goes
// out to shops that can plausibly fill it, lands on a public board, and
// sellers answer with offers. The buyer then picks.
//
// Why offers are their own table rather than chats: `chats.listing_id` is
// NOT NULL and UNIQUE(listing_id, buyer_id), so a conversation cannot exist
// without a listing, and a request that no one has listed yet has none. An
// offer therefore carries its own price + note, and OPTIONALLY points at a
// listing the seller already has — which is what gives the buyer a route
// into the normal listing → chat/call flow.
//
// max_price is a ceiling, mirroring wishlist_items.max_price, so the same
// "is this listing within budget" comparison works for both.
db.exec(`
CREATE TABLE IF NOT EXISTS phone_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  buyer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand TEXT NOT NULL,
  model TEXT NOT NULL,
  -- NULL = any condition. Not a CHECK: route-level validation owns the
  -- vocabulary, same reasoning as phone_listings.condition.
  condition TEXT,
  max_price INTEGER NOT NULL,
  governorate TEXT NOT NULL,
  note TEXT,
  -- open      = live, accepting offers
  -- fulfilled = buyer got the device (from here or elsewhere)
  -- closed    = buyer withdrew it
  -- expired   = passed expires_at with no close
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','fulfilled','closed','expired')),
  -- Denormalised so the board can sort and render without a per-row COUNT.
  -- Maintained by the offer create/withdraw paths only.
  offer_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_requests_buyer ON phone_requests(buyer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_board ON phone_requests(status, expires_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requests_gov ON phone_requests(governorate, status);
CREATE INDEX IF NOT EXISTS idx_requests_model ON phone_requests(brand, model);

-- Who has already been told about which request.
--
-- The broadcast used to be a one-shot at request-create time, and the
-- reverse path (a new listing answering an old request) deduped on the
-- LISTING — so a seller could be re-told about the same request by posting a
-- second phone, while a request that had no stock the day it was written was
-- never revisited at all. Measured on 18 Sep 2026: of 84 live requests with
-- no offer, 49 had never had a matching seller notified.
--
-- Keyed on the pair, so every path can ask the same question before it
-- pushes: has this person already heard about this request?
CREATE TABLE IF NOT EXISTS request_notifications (
  request_id INTEGER NOT NULL REFERENCES phone_requests(id) ON DELETE CASCADE,
  seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Which direction told them: 'broadcast' (request created/reopened) or
  -- 'listing' (they posted a phone that answers it). Kept for the dashboard,
  -- which needs to tell "nobody was told" apart from "told, ignored".
  source TEXT NOT NULL,
  notified_at INTEGER NOT NULL,
  PRIMARY KEY (request_id, seller_id)
);
CREATE INDEX IF NOT EXISTS idx_reqnotif_seller ON request_notifications(seller_id, notified_at DESC);

CREATE TABLE IF NOT EXISTS request_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES phone_requests(id) ON DELETE CASCADE,
  seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Optional. ON DELETE SET NULL, not CASCADE: a seller deleting the
  -- listing must not silently retract an offer the buyer is looking at.
  listing_id INTEGER REFERENCES phone_listings(id) ON DELETE SET NULL,
  price INTEGER NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'sent' CHECK(status IN ('sent','withdrawn')),
  created_at INTEGER NOT NULL,
  -- One offer per seller per request: a second POST edits the first, so a
  -- shop can correct its price without spamming the buyer's list.
  UNIQUE(request_id, seller_id)
);
CREATE INDEX IF NOT EXISTS idx_offers_request ON request_offers(request_id, price ASC);
CREATE INDEX IF NOT EXISTS idx_offers_seller ON request_offers(seller_id, created_at DESC);
`);

// Idempotency for explicit search submissions (refresh and pagination are not new intent).
addColumnIfMissing('events', 'search_request_id TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_events_search_request ON events(search_request_id) WHERE search_request_id IS NOT NULL');

// Retention preferences preserve explicitly watched buyer alerts. Seller
// summaries and participation in their evaluation require separate opt-ins.
db.exec(`
CREATE TABLE IF NOT EXISTS notification_preferences (
 user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 matches INTEGER NOT NULL DEFAULT 1, prices INTEGER NOT NULL DEFAULT 1,
 chat_push INTEGER NOT NULL DEFAULT 1, seller_summary INTEGER NOT NULL DEFAULT 0,
 daily_limit INTEGER NOT NULL DEFAULT 3, experiment INTEGER NOT NULL DEFAULT 0,
 summary_since INTEGER, experiment_since INTEGER, experiment_group TEXT,
 updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS retention_deliveries (
 id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 dedupe_key TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL,
 push_requested INTEGER NOT NULL, UNIQUE(user_id,dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_retention_user_time ON retention_deliveries(user_id,created_at);
CREATE TABLE IF NOT EXISTS notification_preference_events (
 id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL, preferences_json TEXT NOT NULL
);
`);

// Columns added to the request tables AFTER their CREATE TABLE above.
//
// Placement is load-bearing, not tidiness. addColumnIfMissing is a no-op
// when the table does not exist yet, and these three sat hundreds of lines
// earlier in the file — so they applied on a database that already had the
// tables (production, where a previous boot created them) and silently did
// nothing on a fresh one. The symptom was a 500 on request-create in the
// test suite and nowhere else.
// Why an offer is unusable, or NULL when it is fine.
//
// 16 of the first 43 offers this marketplace carried were under 20,000 IQD —
// prices typed in thousands, reaching the buyer as a handful of dinars.
// offerValidation.js stops new ones; this marks the ones already sitting in
// buyers' lists so the dashboard can filter them and the sellers can be
// asked to resend. Nullable TEXT rather than a flag, because "too low" and
// "absurd" want different messages to the seller.
addColumnIfMissing('request_offers', 'invalid_reason TEXT');
// Does this request accept stock from outside the buyer's governorate?
//
// The broadcast has always been nationwide — a notification costs the buyer
// nothing and whether a phone is worth travelling for is the seller's call —
// but the BUYER was never asked. 67 of 110 live requests on 18 Sep 2026 had
// no match anywhere, and a share of the rest had one only in another
// province, which the buyer was never offered.
addColumnIfMissing('phone_requests', 'any_governorate INTEGER NOT NULL DEFAULT 0');
// Set at create time when the stated ceiling is far under what the device
// actually sells for. Not a block — a buyer may know something the median
// does not — but the operator needs to tell "nobody answered" apart from
// "nobody could have answered at that price".
addColumnIfMissing('phone_requests', 'low_budget INTEGER NOT NULL DEFAULT 0');
// Printed QR stickers a shop asks us to make for its window or counter.
//
// A whole table rather than a couple of columns on `users` because a shop
// can ask more than once — it moves, it opens a second branch, the sticker
// peels off — and each ask has its own address and its own fulfilment
// state. `users` would only ever remember the last one.
//
// Reversible: DROP TABLE shop_sticker_requests (nothing else references it).
db.exec(`
CREATE TABLE IF NOT EXISTS shop_sticker_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sticker_kind TEXT NOT NULL DEFAULT 'window',
  qty INTEGER NOT NULL DEFAULT 1,
  store_name TEXT,
  governorate TEXT,
  address TEXT,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  admin_note TEXT,
  created_at INTEGER NOT NULL,
  printing_at INTEGER,
  shipped_at INTEGER,
  reviewed_at INTEGER,
  reviewed_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_shop_sticker_requests ON shop_sticker_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shop_sticker_requests_shop ON shop_sticker_requests(shop_id, created_at DESC);
`);

// The reward half of the sticker flow: a shop that puts the sticker up AND
// keeps at least five devices listed gets a free week of shop featuring.
//
// These hang off the sticker request rather than a table of their own
// because the thing being proved IS that request's sticker — a proof with
// no request behind it would have no sticker to be a photo of.
//
// Reversible: the columns are nullable, so dropping the feature means
// dropping the table above; nothing reads them elsewhere.
addColumnIfMissing('shop_sticker_requests', 'proof_image_path TEXT');
addColumnIfMissing('shop_sticker_requests', 'proof_at INTEGER');
// none (NULL) | pending | granted | rejected
addColumnIfMissing('shop_sticker_requests', 'proof_status TEXT');
// Active-listing count AT THE MOMENT the photo was sent. Kept because the
// count moves: a shop that qualified on Monday and sold down to three by
// Thursday still earned the week, and the operator should see the number
// the gate actually read rather than today's.
addColumnIfMissing('shop_sticker_requests', 'proof_listings INTEGER');
addColumnIfMissing('shop_sticker_requests', 'proof_note TEXT');
addColumnIfMissing('shop_sticker_requests', 'reward_granted_at INTEGER');
addColumnIfMissing('shop_sticker_requests', 'reward_until INTEGER');

// One WhatsApp nudge per unanswered chat — the ledger that makes it one.
//
// chat_id is the PRIMARY KEY, not an indexed column: "مرة واحدة فقط" for
// something that costs money and lands in a stranger's WhatsApp has to be a
// constraint, not a query someone can forget to write. A second INSERT for
// the same chat cannot happen, whatever the sweep believes.
//
// Reversible: DROP TABLE chat_nudges (nothing else references it).
db.exec(`
CREATE TABLE IF NOT EXISTS chat_nudges (
  chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  phone TEXT,
  outcome TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_nudges_user ON chat_nudges(user_id, created_at DESC);
`);
// One message per person per LISTING, not per chat.
//
// A chat is UNIQUE(listing_id, buyer_id), so three buyers asking about the
// same phone are three chats — and keying the ledger on the chat would have
// sent that seller three WhatsApps about one device. The unique index is the
// rule; the chat_id primary key above merely records which conversation
// triggered it.
addColumnIfMissing('chat_nudges', 'listing_id INTEGER');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_nudges_once ON chat_nudges(user_id, listing_id)');
// What came of it: the first time the person opened the thread the reminder
// named, and the first time they wrote in it, after the reminder. Stamped
// by the chat routes; read by the dashboard's outcomes card.
addColumnIfMissing('chat_nudges', 'opened_at INTEGER');
addColumnIfMissing('chat_nudges', 'replied_at INTEGER');
// One row per (chat, person), not per chat. The table was born with
// chat_id as its PRIMARY KEY, from the days only sellers were reminded.
// Once buyers were too (1 Oct 2026), the buyer's reminder on a chat whose
// seller already had a row could never be written — INSERT … ON CONFLICT
// DO NOTHING swallowed it — so the sweep found the same buyer due again
// every quarter hour and wrote to one person five times in an hour
// (2 Oct 2026, 11:58–12:55 Baghdad). SQLite cannot drop a primary key in
// place, so the table is rebuilt once; the (user_id, listing_id) rule and
// the outcome stamps survive the copy.
if (/chat_id\s+INTEGER\s+PRIMARY\s+KEY/i.test(
  db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chat_nudges'").get()?.sql || '',
)) {
  db.exec(`
    CREATE TABLE chat_nudges_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      listing_id INTEGER,
      phone TEXT,
      outcome TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      opened_at INTEGER,
      replied_at INTEGER,
      UNIQUE(chat_id, user_id)
    );
    INSERT INTO chat_nudges_v2(chat_id, user_id, listing_id, phone, outcome, created_at, opened_at, replied_at)
      SELECT chat_id, user_id, listing_id, phone, outcome, created_at, opened_at, replied_at FROM chat_nudges;
    DROP TABLE chat_nudges;
    ALTER TABLE chat_nudges_v2 RENAME TO chat_nudges;
    CREATE INDEX IF NOT EXISTS idx_chat_nudges_user ON chat_nudges(user_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_nudges_once ON chat_nudges(user_id, listing_id);
  `);
  console.log('[db] chat_nudges rebuilt: one row per (chat, person)');
}
// The other chats a batched message named. One WhatsApp says «٣ محادثات»;
// each of the three gets a row (outcome 'batched', batch_id → the 'sent'
// row) so none of them is chased again by a later sweep. After the rebuild
// above, which would otherwise drop it on a fresh database.
addColumnIfMissing('chat_nudges', 'batch_id INTEGER');

// «انباع الجهاز؟» — one row per question asked (saleCheckin.js). round is
// 1 for the first ask, 2 and 3 for the weekly re-asks after «بعده موجود».
// Reversible: DROP TABLE sale_checkins (nothing else references it).
db.exec(`
CREATE TABLE IF NOT EXISTS sale_checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES phone_listings(id) ON DELETE CASCADE,
  seller_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  asked_at INTEGER NOT NULL,
  answer TEXT,
  answered_at INTEGER,
  sale_price INTEGER,
  UNIQUE(listing_id, round)
);
CREATE INDEX IF NOT EXISTS idx_sale_checkins_seller ON sale_checkins(seller_id, asked_at DESC);
`);

// Notifications are how a seller learns a buyer wrote to them, so the app
// asks for the permission before it will do anything else. Three modes:
//   hard — a full-screen gate; nothing is usable until the OS says yes
//   soft — the app runs, the ask appears where it can be justified
//   off  — never gate
//
// Per platform, and NOT the same value, because the two stores disagree:
// Apple's guideline 4.5.4 says push must not be REQUIRED for an app to
// function, so iOS ships soft. Android has no such rule, so it ships hard.
// Both are settings rather than constants so the answer to a review
// objection is one toggle, not a build and a re-review.
setSetting.run('push_gate_android', 'hard');
setSetting.run('push_gate_ios', 'soft');
// The 24-hour unanswered-chat WhatsApp. Both default to the safe value: off,
// and dry-run once turned on.
setSetting.run('chat_nudge_enabled', '0');
setSetting.run('chat_nudge_dry_run', '1');
// One message per 15-minute sweep, 200 per rolling 24h — see chatNudge.js
// for why the cap is about Meta's tier and the number's quality rating
// rather than throughput.
setSetting.run('chat_nudge_per_run', '1');
// Only people with no push token — the ones no push could ever have reached.
setSetting.run('chat_nudge_only_no_push', '0');
setSetting.run('chat_nudge_daily_cap', '200');
