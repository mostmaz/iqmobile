import 'dotenv/config';

// Sentry must be initialised before any module that might throw. DSN
// comes from the .env file; empty/missing DSN = SDK is a noop. We do
// this before importing Express so the global error handlers are
// active for module-load failures too.
import * as Sentry from '@sentry/node';
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'production',
    // 10% of requests sampled for performance traces — keeps Sentry
    // quota usage low while still surfacing perf regressions.
    tracesSampleRate: 0.1,
    // Don't auto-capture every console.log — just unhandled errors +
    // explicit captureException() calls.
    integrations: [],
  });
  console.log('[iqmobile] sentry initialised');
}

import express from 'express';
import compression from 'compression';
import cors from 'cors';
import { db } from './db.js';
import { readLimits } from './limits.js';
import authRoutes from './routes/auth.js';
import listingsRoutes from './routes/listings.js';
import boostRoutes from './routes/boosts.js';
import chatsRoutes from './routes/chats.js';
import dealsRoutes from './routes/deals.js';
import ratingsRoutes from './routes/ratings.js';
import reportsRoutes from './routes/reports.js';
import notificationsRoutes from './routes/notifications.js';
import eventsRoutes from './routes/events.js';
import savedSearchRoutes from './routes/savedSearches.js';
import priceWatchRoutes from './routes/priceWatches.js';
import wishlistRoutes from './routes/wishlist.js';
import phoneRequestRoutes from './routes/phoneRequests.js';
import deviceCatalogRoutes from './routes/deviceCatalog.js';
import ordersRoutes from './routes/orders.js';
import shopAdminRoutes from './routes/shopAdmin.js';
import storefrontRoutes from './routes/storefront.js';
import adminRoutes from './routes/admin/index.js';
import brandsRoutes from './routes/brands.js';
import webListingRoutes from './routes/webListing.js';
import webShopRoutes from './routes/webShop.js';
import webHomeRoutes from './routes/webHome.js';
import seoFileRoutes from './routes/seoFiles.js';
import appConfigRoutes from './routes/appConfig.js';
import { activityTracker } from './activity.js';
import getAppRoutes from './routes/getApp.js';
import bannersRoutes from './routes/banners.js';
import featuresRoutes from './routes/features.js';
import shopsRoutes from './routes/shops.js';
import { startExpirer } from './expirer.js';
import { startBot, botLinkable } from './whatsappBot.js';
import { startShopJobs } from './shopJobs.js';
import { warmAdmobKeys } from './admobSsv.js';
import path from 'node:path';
import fs from 'node:fs';

// Hard-fail on missing JWT_SECRET in production. The fallback in
// auth.js is the literal string 'dev-secret' — anyone who reads our
// open-source code could forge a token. Earlier this was a warning
// (so an unset env var wouldn't crash an already-deployed prod box)
// but the droplet's .env now has JWT_SECRET set, so we can refuse to
// start without it and prevent silent regression on future deploys.
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET env var is required when NODE_ENV=production. Set it in server/.env (openssl rand -hex 32) and restart.');
  process.exit(1);
}

const app = express();

// No software banner, and the basic browser protections (3 Oct 2026). The
// "X-Powered-By: Express" header told every scanner what to try first.
// HSTS only on HTTPS requests (nginx sets X-Forwarded-Proto, trusted below),
// and without includeSubDomains so no other subdomain is bound by it.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

// Trust the single nginx hop in front of us so express-rate-limit (and
// Sentry IP attribution) keys on the real client IP via X-Forwarded-For.
// Without this every request looks like it came from 127.0.0.1 and a
// single bad actor would block every legit user behind the same NAT.
app.set('trust proxy', 1);

// CORS: native mobile clients send no Origin header so they're always
// allowed (the function below resolves with `false`, which still lets
// the request through but omits Access-Control-Allow-Origin — fine for
// native fetch). Browser-origin requests must match the explicit
// allowlist; anything else gets no Allow-Origin header back, which the
// browser then blocks at the preflight without us needing to return
// a 4xx — and crucially WITHOUT throwing into the 500 handler.
//
// Localhost is always allowed: a victim's browser will never send
// `Origin: http://localhost:*` for a malicious site, so allowing it is
// safe even in production and makes dev painless.
const CORS_ORIGINS = new Set([
  'https://iqmobile.org',
  'https://www.iqmobile.org',
  'http://localhost:4000',
  'http://localhost:8081',
  'http://localhost:19006',
  // Used by the Import-Queue image scraper: an admin opens a Facebook
  // photo URL in their already-logged-in Chrome (via the Claude-in-
  // Chrome extension), and the injected script POSTs the rendered
  // image bytes directly to /admin/import/:id/images. Safe to allow
  // because dashboard auth is Bearer-token-only — the browser does
  // NOT auto-attach Authorization headers on cross-origin requests,
  // so a malicious FB page can't replay the admin token even with
  // CORS open. Only a script that explicitly carries the token (i.e.
  // our injected one) can authenticate.
  // Used when releasing: Play Console's page fetches our release .aab from
  // /static so it can be attached to the upload form in-browser (Chrome's
  // Private Network Access blocks fetching it from localhost). Same safety
  // argument as the Facebook entries below: auth here is Bearer-only, and
  // browsers never auto-attach Authorization cross-origin, so an allowlisted
  // origin gains nothing beyond what anonymous requests already get.
  'https://play.google.com',
  'https://web.facebook.com',
  'https://www.facebook.com',
]);
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (CORS_ORIGINS.has(origin)) return cb(null, true);
    // Resolve with `false`, NOT new Error(...). Throwing here bubbles
    // into our global 500 handler and leaks the failure reason in the
    // response body. `false` makes cors() omit the Allow-Origin header
    // and let the request through unchanged — the browser will block
    // its own preflight on the missing header, which is the correct
    // outcome with zero info-leak.
    return cb(null, false);
  },
}));

// Compress every response before it leaves the process.
//
// Nothing in the chain was doing this. nginx has `gzip on` but the stock
// Ubuntu config leaves BOTH `gzip_types` and `gzip_proxied` commented out —
// the first means it only ever compresses text/html, the second means it
// skips proxied responses entirely, and every route here is proxied. So the
// dashboard's 714 KB JS bundle went over the wire raw on every cold load,
// against 208 KB gzipped. On an Iraqi mobile connection that is the whole
// difference between "fine" and "slow".
//
// Done here rather than in nginx so it ships with the app and survives a
// server rebuild or a certbot-rewritten config.
app.use(compression());

app.use(express.json({ limit: '256kb' }));
app.use('/uploads', express.static('./uploads', {
  maxAge: '7d',
  // Uploaded files are served from our origin; stop the browser sniffing a
  // different content-type than we set. The extension allowlist already
  // blocks SVG/HTML, so this is defense in depth.
  setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
}));

// Public static pages (privacy policy, etc.). Nginx fronts both
// api.iqmobile.org and iqmobile.org with the same upstream, so this
// URL works at both — Play Store wants iqmobile.org/privacy.
// Search Console's verification file. Served from ./static like the rest,
// but called out because it is the one file here whose NAME is the payload —
// renaming or tidying it away silently un-verifies the domain, and the only
// symptom is that Search Console stops reporting weeks later.
app.use(express.static('./static', { maxAge: '1h' }));
app.get('/privacy', (_req, res) => res.sendFile('privacy.html', { root: './static' }));
app.get('/terms', (_req, res) => res.sendFile('terms.html', { root: './static' }));

// Moderator console — a phone-shaped client for the same /admin API the
// dashboard uses. It ships no secrets and does nothing at all until an admin
// logs in, but there is no reason for it to be crawled or linked, so it is
// noindex and deliberately absent from every public footer.
// no-store on the shell, not just noindex: once the console is added to a
// home screen it IS the app, and a heuristically-cached copy would leave a
// moderator running a build from days ago with no visible way to refresh it.
// The page is a few KB, so revalidating every launch costs nothing.
app.get('/mod', (_req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  res.sendFile('mod.html', { root: './static' });
});
app.get('/mod/manifest.webmanifest', (_req, res) => {
  res.type('application/manifest+json');
  res.set('Cache-Control', 'no-store');
  res.sendFile('mod-manifest.webmanifest', { root: './static' });
});

// ── Deep-link domain association (free Universal Links / App Links) ──
// These tell iOS/Android that this domain is owned by the app, so tapping
// https://api.iqmobile.org/l/:id opens the app straight to the listing when
// it's installed (and falls back to the /l/:id web page otherwise). Android
// verifies against the Play app-signing key; iOS needs the Apple Team ID
// (set APPLE_TEAM_ID in .env to enable the iOS side — Android works without).

// Play re-signs uploads, so a Play install presents Google's app-signing key
// while an APK we hand out directly presents our own release key. They are
// different certificates for the same app, and Android matches on the exact
// (package, fingerprint) pair — so an entry for one does nothing for the
// other. Listing both is how a directly-distributed APK gets working links.
const PLAY_SIGNING_SHA256 =
  '9B:1F:3F:7A:FE:66:48:32:6E:D9:FF:12:84:AE:B8:C6:60:74:B5:7A:BE:A6:EA:33:52:22:36:3C:55:43:4E:4E';
const LOCAL_RELEASE_SHA256 =
  '07:36:E0:E2:F8:AF:BA:FF:20:C4:4D:DA:70:64:E5:F7:5D:29:07:BA:75:97:62:0C:A8:1A:A6:1D:19:EC:17:3F';

const androidLink = (pkg, fps) => ({
  relation: ['delegate_permission/common.handle_all_urls'],
  target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps },
});

app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.json([
    androidLink('org.iqmobile.app', [PLAY_SIGNING_SHA256, LOCAL_RELEASE_SHA256]),
    // The side-by-side test build (build-test-apk.sh adds `.test`). Without
    // this entry a test APK can never verify — different package AND a
    // different signing key from the Play entry, either of which is enough
    // for Android to refuse — so tapping a shared link opened Chrome and
    // there was no way to test deep links before shipping them.
    androidLink('org.iqmobile.app.test', [LOCAL_RELEASE_SHA256]),
  ]);
});
app.get('/.well-known/apple-app-site-association', (_req, res) => {
  const team = process.env.APPLE_TEAM_ID;
  if (!team) return res.status(404).end();
  res.type('application/json').send(JSON.stringify({
    // Every path the app can open: listings (/l/:id, the share button) and
    // shops (/shop/:id, the printed QR sticker). A path missing here opens
    // Safari with the app installed — which is what the sticker did.
    applinks: { apps: [], details: [{ appID: `${team}.org.iqmobile.app`, paths: ['/l/*', '/shop/*'] }] },
  }));
});

app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

// Daily-active tracking. Mounted before the routes so it sees every API call,
// and decodes the token itself since auth here is per-route. No-op for
// anonymous and admin traffic.
app.use(activityTracker());
// Read limits on the marketplace data a scraper wants (limits.js). Before
// the routers, so it covers every GET under these paths whoever mounts them.
app.use(['/listings', '/shops', '/phone-requests', '/users'], readLimits);

app.use('/auth', authRoutes);
app.use('/listings', listingsRoutes);
// Rewarded-ad boosts. Mounted at the root: it owns /listings/:id/boost* AND
// the public /admob/ssv callback Google calls, which is not under /listings.
app.use('/', boostRoutes);
app.use('/brands', brandsRoutes);
app.use('/l', webListingRoutes);  // public shareable listing pages: /l/:id
// Public shop page at /shop/:id — the browser fallback for the shop banner
// deep-link on app builds older than 0.1.6, which have no in-app intercept.
// Singular /shop, so it does not collide with the /shops JSON API below.
app.use('/', appConfigRoutes);  // mounts /app-config — update floor + home overlay
// Before the web pages: /robots.txt and /sitemap*.xml are files, not
// marketplace routes, and webHome's '/' would otherwise swallow them.
app.use('/', seoFileRoutes);
app.use('/', webHomeRoutes);   // iqmobile.org root: store redirect on phones, marketplace on desktop
app.use('/', webShopRoutes);
app.use('/', getAppRoutes);       // mounts /get — the store smart link for bios
app.use('/banners', bannersRoutes);
app.use('/', shopsRoutes);     // mounts /shops, /shops/:id, /shops/register
app.use('/', featuresRoutes);  // mounts /features/tiers, /listings/:id/feature-request, /features/mine
// chats + messages + deals are split across these routers but share URL space
app.use('/', chatsRoutes);   // mounts /listings/:id/chat, /chats, /chats/:id/messages, /messages/inbox, /quick-messages
app.use('/', dealsRoutes);   // mounts /chats/:id/propose-price, /deals/:id/...
app.use('/', ratingsRoutes); // mounts /deals/:id/rating, /users/:id/ratings
app.use('/reports', reportsRoutes);
app.use('/notifications', notificationsRoutes);
app.use('/events', eventsRoutes);
app.use('/', savedSearchRoutes); // mounts /saved-searches
app.use('/', priceWatchRoutes);  // mounts /listings/:id/price-watch
app.use('/', wishlistRoutes);    // mounts /wishlist
app.use('/', phoneRequestRoutes); // mounts /phone-requests (+ /:id/offers)
app.use('/', deviceCatalogRoutes); // mounts /device-catalog/*, /device-suggestions
app.use('/', ordersRoutes);        // mounts /orders, /orders/mine, /orders/:id
app.use('/', shopAdminRoutes);     // merchant panel: /shop-admin/*
app.use('/', storefrontRoutes);    // mounts /storefront/:id, /products, /product
app.use('/admin', adminRoutes);

// Browser apps served from the same Express process: the admin dashboard at
// /dashboard and the operator app (admin-app's web build) at /admin-app. Both
// are committed builds outside server/; resolve them from this file's CWD
// (server/) so pm2 cwd quirks don't break it.
//
// NOTE: a new build only deploys if its folder is listed under `paths` in
// .github/workflows/deploy.yml.
function mountBrowserApp(base, dist) {
  if (!fs.existsSync(dist)) {
    console.log(`[iqmobile] ${base} not built (${dist} missing) — 404s until built`);
    return;
  }
  // The bundlers fingerprint every asset (index-__-5vRPf.js), so an asset URL
  // can never change contents — cache it for a year. index.html is the
  // opposite: it names the current hashes, so it must never be cached or a
  // deploy stays invisible until the browser's copy lapses. The old blanket
  // `maxAge: 1h` got both wrong, and had the operator re-downloading the
  // whole bundle every hour. The manifest has a fixed name, so same as the page.
  app.use(base, (_req, res, next) => {
    // Nothing works without an admin login, but neither belongs in a search.
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  }, express.static(dist, {
    maxAge: '1y',
    immutable: true,
    index: false,
    setHeaders(res, filePath) {
      if (/\.(html|webmanifest)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  // SPA fallback: every path under the base serves index.html so deep links
  // and a browser refresh on an inner screen both work.
  app.get(`${base}/*`, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(dist, 'index.html'));
  });
  console.log(`[iqmobile] ${base} mounted`);
}
mountBrowserApp('/dashboard', path.resolve('./../admin-web/dist'));
mountBrowserApp('/admin-app', path.resolve('./../admin-app/web-dist'));

// Sentry's Express handler must come AFTER all routes + BEFORE our
// catch-all. It captures any error that the app threw before bubbling
// it on to our own 500 responder. Safe to call when Sentry isn't
// initialised — it just no-ops.
if (process.env.SENTRY_DSN) Sentry.setupExpressErrorHandler(app);

app.use((err, _req, res, _next) => {
  console.error(err);
  // In production, never surface raw error messages to clients — they
  // can leak SQLite constraint names, stack frames, secret-rotation
  // hints, etc. Sentry has the full detail server-side; the client only
  // needs to know "something broke, try again". The Arabic UI maps
  // 'internal' to a generic apology via ar.errors.
  const isProd = process.env.NODE_ENV === 'production';
  if (isProd) {
    res.status(500).json({ error: 'internal' });
  } else {
    res.status(500).json({ error: 'internal', detail: String(err.message || err) });
  }
});

const PORT = Number(process.env.PORT) || 4000;
app.listen(PORT, () => {
  console.log(`[iqmobile] server on :${PORT}, db path = ${process.env.DB_PATH || './data/iqmobile.db'}`);
  console.log(`[iqmobile] users in db: ${db.prepare('SELECT COUNT(*) AS n FROM users').get().n}`);
});

startExpirer();

// Reconnect the WhatsApp session on boot.
//
// The credentials survive a deploy (untracked files in server/data), but the
// socket does not — and nothing else brings it back, because the sweep only
// asks for a socket when it already has a message to send. Without this,
// every restart silently stopped the nudges until someone opened the
// dashboard page. Only when there is a session to resume: a server with no
// linked number must not sit there generating QR codes nobody will scan.
if ((process.env.WHATSAPP_PROVIDER || 'bot').toLowerCase() === 'bot' && botLinkable()) {
  setTimeout(() => { startBot().catch((e) => console.error('[whatsapp-bot] boot reconnect failed', e?.message)); }, 5000);
}
startShopJobs();
// Fetch Google's SSV verifier keys once at boot, so the first real reward is
// not also the first network round trip to gstatic.
warmAdmobKeys();
