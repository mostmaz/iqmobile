import { api } from './client';

// ─── Types ────────────────────────────────────────────────────────────
export type SellerType = 'individual' | 'shop';

export interface User {
  id: number;
  // Null when this is a guest account (server hides the synthetic
  // identifier). Becomes a real Iraqi mobile once the user upgrades.
  phone: string | null;
  display_name: string;
  governorate: string;
  city?: string | null;
  profile_image_path?: string | null;
  rating_avg: number;
  rating_count: number;
  verified: boolean;
  seller_type: SellerType;
  /** Shops only: 'approved' once registered, 'pending' while under review. */
  shop_status?: 'approved' | 'pending' | 'rejected' | null;
  shop_years?: number | null;
  // Shop-specific fields, populated only when seller_type === 'shop' and
  // the user has completed the shop sub-flow.
  shop_image_path?: string | null;
  shop_lat?: number | null;
  shop_lng?: number | null;
  shop_name?: string | null;
  shop_bio?: string | null;
  shop_address?: string | null;
  shop_phone?: string | null;
  shop_whatsapp?: string | null;
  shop_phones?: string[];
  shop_facebook?: string | null;
  shop_instagram?: string | null;
  is_guest?: boolean;
  // First-login completion gate. Until this is true, the app forces the
  // user into the CompleteProfile screen.
  profile_completed?: boolean;
  // Remaining edits each tracked field has (cap is 2 lifetime edits each).
  // 0 means the field is locked.
  name_edits_remaining?: number;
  shop_image_edits_remaining?: number;
  shop_location_edits_remaining?: number;
}

export type Condition = 'new' | 'like_new' | 'used' | 'repaired' | 'refurbished';
// 'under_review' is only ever seen by the listing's own seller: the AI
// quality check held the ad back and an operator has yet to decide. Buyers
// get a 404 for it, like any removed listing.
export type ListingStatus = 'active' | 'reserved' | 'sold' | 'expired' | 'removed' | 'under_review';

/**
 * The seller-facing state of the AI quality check (apps ≥ 1.0.0 wait for
 * it before a listing goes live):
 *   checking     — the model is looking; poll
 *   under_review — it objected; hidden until an operator decides
 *   published    — live (clean, or approved, or never checked)
 *   rejected     — an operator refused it; `reason` says why
 */
export type ReviewState = 'checking' | 'under_review' | 'published' | 'rejected';
export interface SoldCheckState {
  listing: { id: number; brand: string; model: string; asking_price: number; status: string; device: string };
  rounds: number;
  pending: { id: number; round: number; asked_at: number } | null;
  last_answer: 'sold' | 'still' | null;
}
export interface ListingReview {
  id: number;
  state: ReviewState;
  reason: string | null;
  checked_at: number | null;
  decided_at: number | null;
  listing: {
    id: number; brand: string; model: string; asking_price: number;
    governorate: string; status: string; image: string | null;
  };
}

export interface ListingImage {
  id: number;
  listing_id: number;
  image_path: string;
  position: number;
}

export interface Listing {
  /** Sentinel-priced: no public price, contact the seller (#9). */
  price_on_request?: number | boolean | null;
  /** 'fixed' | 'negotiable'. Absent on rows written before #9. */
  price_mode?: string | null;
  /** Structured condition answers (#7). */
  condition_details?: Record<string, string> | null;
  id: number;
  seller_id: number;
  brand: string;
  model: string;
  storage?: string | null;
  color?: string | null;
  condition: Condition;
  battery_health?: number | null;
  warranty_status?: string | null;
  accessories: string[];
  asking_price: number;
  governorate: string;
  city?: string | null;
  description?: string | null;
  status: ListingStatus;
  /**
   * Where the listing stands with the quality check, for the seller's own
   * views (GET /listings/mine, GET /listings/:id). 'checking' and
   * 'under_review' both ride status 'under_review'; this says which.
   */
  review_state?: ReviewState;
  /** On the create response only: what the app should do next. */
  review?: { state: ReviewState } | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  images: ListingImage[];
  // channels: which contact buttons this seller's listings show (server
  // decides — see contactChannels.js). Absent on older servers = all three.
  seller?: (User & { channels?: { call: boolean; whatsapp: boolean; chat: boolean } }) | null;
  // "Talk to the shop" for price-book listings: when the same device sits
  // in the storefront's live inventory, the server attaches the store's
  // matching listing here so the chat can open against a seller who
  // actually answers. Null everywhere else.
  store_chat?: { listing_id: number; shop_id: number; shop_name: string } | null;
  // Per-listing contact info (always public). `seller_phone` is a legacy
  // alias kept for older mobile builds — server returns `contact_phone`.
  contact_phone?: string | null;
  contact_whatsapp?: string | null;
  seller_phone?: string | null;
  phone_visible?: boolean;
  // Review-gated listing video. Detail endpoint only: approved clips are
  // public, a pending one is visible to its owner (status says so). Feed
  // rows carry has_video instead of the path.
  video?: { path: string; status: 'pending' | 'approved' | 'rejected' } | null;
  has_video?: boolean;
  // Seller-facing engagement counts, attached only by GET /listings/mine.
  stats?: { views: number; contacts: number; saves: number } | null;
  /**
   * What those stats mean, for the owner only. The server never sends a
   * metric without a `reason` and (unless severity is 'ok') an `action`, and
   * ListingAdvice takes the whole object as a required prop so a bare number
   * cannot reach the screen.
   */
  advice?: ListingAdviceData | null;
  // Featured-listing revenue fields. `is_featured` is the server-computed
  // (clock-safe) flag the card badges off; the rest describe the window.
  is_featured?: boolean;
  featured_until?: number | null;
  feature_tier?: string | null;
  // The FREE rewarded boost, a separate mechanism from featuring above: it
  // moves the listing up «الأحدث» and never into a pinned slot. Also
  // server-computed, for the same clock-safety reason.
  is_boosted?: boolean;
  boost_highlight_until?: number | null;
}

export type DealStatus =
  | 'proposed' | 'buyer_accepted' | 'seller_confirmed'
  | 'rejected' | 'cancelled' | 'expired';

export interface Deal {
  id: number;
  chat_id: number;
  listing_id: number;
  buyer_id: number;
  seller_id: number;
  final_price: number;
  status: DealStatus;
  created_at: number;
  updated_at: number;
  seller_phone?: string | null;
  listing?: { id: number; brand: string; model: string; asking_price: number } | null;
  seller?: { id: number; display_name: string; profile_image_path?: string | null; phone?: string | null } | null;
  buyer?: { id: number; display_name: string; profile_image_path?: string | null } | null;
}

export interface Chat {
  // Populated by the list endpoint so the row can show a preview, a
  // timestamp and an unread badge without a fetch per thread.
  last_message?: { preview: string; created_at: number; mine: boolean } | null;
  unread_count?: number;
  id: number;
  listing_id: number;
  buyer_id: number;
  seller_id: number;
  created_at: number;
  last_message_at: number;
  role?: 'buyer' | 'seller';
  listing?: { id: number; brand: string; model: string; asking_price: number; status: ListingStatus; governorate: string; city?: string | null } | null;
  buyer?: User | null;
  seller?: (User & { phone?: string | null }) | null;
  active_deal?: Deal | null;
  phone_visible?: boolean;
}

export interface ChatMessage {
  id: number;
  chat_id: number;
  sender_id: number;
  sender_name?: string;
  body?: string | null;
  image_path?: string | null;
  masked?: number;
  created_at: number;
}

export interface NotificationRow {
  id: number;
  kind: string;
  payload: any;
  read: boolean;
  created_at: number;
  // Server-enriched summaries (see server/src/routes/notifications.js):
  // chat_summary is populated for any notif whose payload carries a
  // chat_id (chat.message + deal.* mostly). listing_summary is the
  // fallback for kinds that ship a bare listing_id (listing.expired,
  // rating.received, …). Either field can be null on rows where the
  // related row was deleted between create + read.
  chat_summary?: {
    chat_id: number;
    other_name: string | null;
    listing_label: string | null;
  } | null;
  listing_summary?: {
    brand: string;
    model: string;
  } | null;
}

export interface RatingRow {
  id: number;
  stars: number;
  comment?: string | null;
  created_at: number;
  reviewer_id: number;
  reviewer_name: string;
  reviewer_image?: string | null;
}

// ─── Auth ─────────────────────────────────────────────────────────────
export const Auth = {
  register: (body: any) => api<{ token: string; user: User }>('/auth/register', { method: 'POST', body: JSON.stringify(body) }),
  login: (phone: string, password: string) =>
    api<{ token: string; user: User }>('/auth/login', { method: 'POST', body: JSON.stringify({ phone, password }) }),
  // Passwordless phone entry. Two possible responses:
  //   - { token, user } → OTP disabled server-side, sign-in complete.
  //   - { otp_required: true, channel } → server sent a WhatsApp code via
  //     ARQAM and expects the client to collect it and POST /auth/otp/verify.
  phoneLogin: (phone: string) =>
    api<{ token?: string; user?: User; otp_required?: boolean; channel?: 'whatsapp' }>(
      '/auth/phone-login',
      { method: 'POST', body: JSON.stringify({ phone }) },
    ),
  otpVerify: (phone: string, code: string) =>
    api<{ token: string; user: User }>('/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ phone, code }),
    }),
  // Anonymous signup — server returns a token for an auto-created user.
  // Used during the "no auth" growth phase so we can populate the app.
  guest: (governorate?: string) =>
    api<{ token: string; user: User }>('/auth/guest', { method: 'POST', body: JSON.stringify({ governorate }) }),
  // `token`: a renewed session the server hands out once ours is a week old.
  me: () => api<{ user: User; token?: string }>('/auth/me'),
  patchMe: (body: any) => api<{ user: User }>('/auth/me', { method: 'PATCH', body: JSON.stringify(body) }),
  // Permanent account deletion. Server cascade-removes the user row
  // and all dependent data (listings, saves, ratings, chats, files).
  // Caller must clear the local token + reset analytics identity
  // right after this resolves.
  deleteMe: () => api('/auth/me', { method: 'DELETE' }),
  // First-login completion lives in upload.ts (multipart). Imported as
  // a separate function from there since the JSON `api()` helper here
  // can't send FormData.
  pushToken: (expo_push_token: string | null) =>
    api('/auth/push-token', { method: 'POST', body: JSON.stringify({ expo_push_token }) }),
  // Temporary diagnostic endpoint. Used by registerPushToken to log each
  // step of the token-registration flow server-side so we can see what
  // fails on devices we can't debug-attach. Safe to swallow errors —
  // it's logging, not control flow.
  pushDebug: (msg: string) =>
    api('/auth/push-debug', { method: 'POST', body: JSON.stringify({ msg }) }).catch(() => {}),
};

// ─── Listings ─────────────────────────────────────────────────────────
// The four orders the feed supports. 'new' is the server's default and is
// sent as nothing at all, so an untouched filter panel produces exactly the
// request it always did.
//
// Note the server narrows the result set for any order but 'new': an
// explicit sort returns buyable stock only, without the sold/expired rows
// the default feed carries for market context.
// 'rank' = featured first, then seller rating, then cheapest — the Shops-tab
// device search. Not offered as a user-picked sort on the main search.
/** Seller-facing verdict on one listing. See server/src/listingAdvice.js. */
export interface ListingAdviceData {
  id: 'unanswered_inquiries' | 'low_views' | 'views_no_inquiry' | 'ok';
  severity: 'urgent' | 'warn' | 'ok';
  /** The number that prompted it — never rendered without `reason`. */
  metric: Record<string, number | null>;
  reason: string;
  /** null only when severity is 'ok'. */
  action: string | null;
}

export type BrowseSort = 'new' | 'price_asc' | 'price_desc' | 'viewed' | 'rank';

/** One labelled, counted way out of a zero-result search. */
export interface SearchAlternative {
  kind: 'storage' | 'governorate' | 'budget' | 'all_governorates';
  label_key: 'other_storage' | 'nearby_governorate' | 'wider_budget' | 'all_governorates';
  value: string | number | null;
  count: number;
  /**
   * Merge into the current filters to apply it. A `null` value CLEARS that
   * filter — `undefined` would not survive JSON, and qs() drops both.
   */
  apply: Partial<Record<keyof BrowseFilters, string | number | null>>;
}

export interface BrowseFilters {
  q?: string;
  sort?: BrowseSort;
  /** Only listings posted within this many days. See SORT_WINDOW_DAYS. */
  max_age_days?: number;
  brand?: string;
  model?: string;
  /**
   * Match `model` exactly (after the server's Arabic/case/space fold) instead
   * of LIKE '%…%'. The request funnel needs this: a chip for "iPhone 13"
   * must not return every "iPhone 13 Pro Max". Search and browse keep LIKE.
   */
  model_exact?: boolean;
  governorate?: string;
  condition?: Condition;
  storage?: string;
  color?: string;
  min_price?: number;
  max_price?: number;
  verified_only?: boolean;
  // Drop the sold/expired rows the default feed carries for market context.
  available_only?: boolean;
  seller_type?: SellerType;
  limit?: number;
  offset?: number;
  // Rotation seed for the capped featured slots (top 2 per view). Bumped on
  // refresh/filter/focus so which featured listings hold the slots rotates,
  // while staying stable across pages of one pagination session.
  seed?: number;
  search_mode?: 'preview' | 'submit';
  search_request_id?: string;
}
function qs(params: BrowseFilters) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    u.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  const s = u.toString();
  return s ? '?' + s : '';
}

/** One row of GET /listings/top-models — a model with stock, ranked by it. */
export interface TopModel {
  /** The spelling sellers use most; what the chip shows and what step 3 filters on. */
  model: string;
  model_key: string;
  count: number;
  /** Ends of the real-price range in the window. Both null when every listing is call-for-price. */
  min_price: number | null;
  /** Middle of what the device actually sells for; null under 4 listings. */
  median_price?: number | null;
  max_price: number | null;
  image_path: string | null;
}

export const Listings = {
  /**
   * A brand's most-listed models over the last `days`, active/reserved only.
   * Ranked by supply in the SAME window the funnel's next step shows, so a
   * chip can never open onto an empty list.
   */
  topModels: (brand: string, days = 60, condition?: Condition | null) =>
    api<TopModel[]>(`/listings/top-models?brand=${encodeURIComponent(brand)}&days=${days}`
      + (condition ? `&condition=${encodeURIComponent(condition)}` : '')),
  suggestions: (q: string, governorate?: string) => api<string[]>('/listings/search-suggestions' + qs({q, governorate})),
  create: (body: any) => api<Listing>('/listings', { method: 'POST', body: JSON.stringify(body) }),
  browse: (f: BrowseFilters = {}) => api<Listing[]>('/listings' + qs(f)),
  mine: (status: 'all' | ListingStatus = 'all') => api<Listing[]>(`/listings/mine?status=${status}`),
  get: (id: number) => api<Listing>(`/listings/${id}`),
  // Two or three listings in one request — the compare table renders them
  // together, so fetching them separately just risks a half-drawn screen.
  compare: (ids: number[]) =>
    api<{ items: Array<Listing & {
      specs?: DeviceSpecSheet | null;
      seller_name?: string;
      price_on_request?: number | boolean;
    }> }>(
      `/listings/compare?ids=${ids.join(',')}`,
    ),
  // Other active listings of the same brand within ±10% of this price —
  // the detail page's "أجهزة مشابهة" rail. Cross-seller by design.
  similar: (id: number) => api<Listing[]>(`/listings/${id}/similar`),
  patch: (id: number, body: any) => api<Listing>(`/listings/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  remove: (id: number) => api(`/listings/${id}`, { method: 'DELETE' }),
  // Media management on an EXISTING listing. The wizard's publish path can
  // now succeed with photos still missing (a flaky link no longer costs the
  // whole listing), so the seller needs somewhere to finish the job.
  removeImage: (id: number, imageId: number) =>
    api<{ ok: boolean }>(`/listings/${id}/images/${imageId}`, { method: 'DELETE' }),
  removeVideo: (id: number) => api<{ ok: boolean }>(`/listings/${id}/video`, { method: 'DELETE' }),
  renew: (id: number) => api<Listing>(`/listings/${id}/renew`, { method: 'POST' }),
  /**
   * The quality gate. `inspect` says "my photos are up, look now" and
   * returns at once; `review` is what the status screen polls and shows.
   * Both are the seller's alone (403 otherwise).
   */
  inspect: (id: number) => api<ListingReview>(`/listings/${id}/inspect`, { method: 'POST' }),
  review: (id: number) => api<ListingReview>(`/listings/${id}/review`),
  /** «انباع الجهاز؟» — the question asked three days after the first contact, and the answer. */
  soldCheck: (id: number) => api<SoldCheckState>(`/listings/${id}/sold-check`),
  answerSoldCheck: (id: number, body: { answer: 'sold' | 'still'; sale_price?: number | null }) =>
    api<SoldCheckState & { ok: boolean }>(`/listings/${id}/sold-check`, { method: 'POST', body: JSON.stringify(body) }),
  save: (id: number) => api(`/listings/${id}/save`, { method: 'POST' }),
  unsave: (id: number) => api(`/listings/${id}/save`, { method: 'DELETE' }),
  /**
   * Open requests in my governorate that this listing of mine answers.
   * Shown on the post-publish screen; 403 for a listing that is not mine.
   */
  matchingRequests: (id: number) =>
    api<Array<PhoneRequest & { above_budget?: boolean }>>(`/listings/${id}/matching-requests`),
  saved: () => api<Listing[]>('/listings/saved/mine'),
  // What ELSE exists, for a search that found nothing. Every option arrives
  // counted and with the exact filter patch to apply, so the number shown is
  // the number the buyer lands on and the client can't assemble a patch that
  // drifts from what the server counted. Applying one is always a tap.
  searchAlternatives: (f: BrowseFilters) =>
    api<{ alternatives: SearchAlternative[] }>('/listings/search-alternatives' + qs({
      brand: f.brand, model: f.model, governorate: f.governorate,
      condition: f.condition, storage: f.storage,
      min_price: f.min_price, max_price: f.max_price,
    } as BrowseFilters)),
  // Report a call/WhatsApp tap. This is what fills the dashboard's contact
  // columns — a tap deep-links out of the app, so the POST is the only signal
  // the server can ever get. Fire-and-forget: never block opening the dialler.
  contact: (id: number, channel: 'call' | 'whatsapp') =>
    api(`/listings/${id}/contact`, { method: 'POST', body: JSON.stringify({ channel }) })
      .catch(() => { /* best-effort analytics */ }),
};

// ─── Saved searches ───────────────────────────────────────────────────
// A user stores browse/search criteria and (when alerts_enabled) gets a
// push the moment a new listing matches. The server validates + normalizes
// the criteria, so we can send whatever subset of these the user narrowed to.
export interface SavedSearchCriteria {
  q?: string;
  brand?: string;
  model?: string;
  governorate?: string;
  condition?: Condition;
  min_price?: number;
  max_price?: number;
}
export interface SavedSearch {
  id: number;
  label: string | null;
  criteria: SavedSearchCriteria;
  alerts_enabled: boolean;
  created_at: number;
}
export const SavedSearches = {
  list: () => api<SavedSearch[]>('/saved-searches'),
  create: (criteria: SavedSearchCriteria, label?: string) =>
    api<SavedSearch>('/saved-searches', { method: 'POST', body: JSON.stringify({ criteria, label }) }),
  setAlerts: (id: number, alerts_enabled: boolean) =>
    api<SavedSearch>(`/saved-searches/${id}`, { method: 'PATCH', body: JSON.stringify({ alerts_enabled }) }),
  remove: (id: number) => api(`/saved-searches/${id}`, { method: 'DELETE' }),
};

// ─── Price watches ──────────────────────────────────────────────────────
// "Tell me if THIS listing gets cheaper." Watch state for the current user
// arrives as is_price_watched on the listing detail response.
export const PriceWatches = {
  watch: (listingId: number) => api(`/listings/${listingId}/price-watch`, { method: 'POST' }),
  unwatch: (listingId: number) => api(`/listings/${listingId}/price-watch`, { method: 'DELETE' }),
};

// ─── Wish list ──────────────────────────────────────────────────────────
// "I want THIS device at THIS price or less." One entry per wanted device
// (exact catalog model) + price ceiling; the server alerts when a matching
// listing appears — newly posted or price-dropped through the ceiling.
export interface WishItem {
  id: number;
  brand: string;
  model: string;
  max_price: number;
  created_at: number;
}
export const Wishlist = {
  list: () => api<WishItem[]>('/wishlist'),
  add: (brand: string, model: string, max_price: number) =>
    api<WishItem>('/wishlist', { method: 'POST', body: JSON.stringify({ brand, model, max_price }) }),
  setMaxPrice: (id: number, max_price: number) =>
    api<WishItem>(`/wishlist/${id}`, { method: 'PATCH', body: JSON.stringify({ max_price }) }),
  remove: (id: number) => api(`/wishlist/${id}`, { method: 'DELETE' }),
};

// ─── Phone requests («أدور على…») ───────────────────────────────────────
// The active counterpart to the wish list. A wish waits silently for a
// listing to appear; a REQUEST is published — it reaches sellers holding a
// matching device, then shops that plausibly stock it, and sits on a public
// board. Sellers answer with offers and the buyer picks.
//
// Who sees what is decided server-side: the buyer gets `offers`, a seller
// gets only `my_offer` (never a rival's price), and an anonymous viewer
// gets neither — nor the buyer's phone number.
export type RequestStatus = 'open' | 'fulfilled' | 'closed' | 'expired';

export interface RequestSeller {
  id: number;
  name: string;
  is_shop: boolean;
  governorate: string;
  city: string | null;
  profile_image_path: string | null;
  shop_image_path: string | null;
  rating_avg: number;
  rating_count: number;
  verified: boolean;
  phone: string | null;
  whatsapp: string | null;
  channels: { call: boolean; whatsapp: boolean; chat: boolean };
}

export interface RequestOffer {
  id: number;
  request_id: number;
  price: number;
  note: string | null;
  created_at: number;
  seller: RequestSeller | null;
  listing: {
    id: number; brand: string; model: string; storage: string | null; color: string | null;
    condition: string; asking_price: number; status: string; governorate: string;
    image_path: string | null;
  } | null;
}

export interface PhoneRequest {
  id: number;
  brand: string;
  model: string;
  condition: string | null;
  max_price: number;
  governorate: string;
  note: string | null;
  status: RequestStatus;
  offer_count: number;
  created_at: number;
  expires_at: number;
  is_mine: boolean;
  /** Buyer accepts stock from outside their governorate. */
  any_governorate: boolean;
  /** The stated ceiling looked far under the market when this was posted. */
  low_budget: boolean;
  buyer: { id: number; display_name: string; profile_image_path: string | null } | null;
  /** Buyer's view only. */
  offers?: RequestOffer[];
  /** A seller's view of his OWN offer on this request. */
  my_offer?: RequestOffer | null;
}

export interface SentOffer extends RequestOffer {
  request: { id: number; brand: string; model: string; max_price: number; governorate: string; status: RequestStatus };
}

/** The feed's quick sorts. `new` is the server's default and is never sent. */
export type RequestSort = 'new' | 'budget' | 'no_offers';

/**
 * How busy the request feature is near you — the ONE source for the الطلبات
 * badge, the feed's subtitle and the invite card's shop count. Three screens
 * quoting three different numbers is the failure this replaces.
 */
export interface RequestPulse {
  /** Open requests posted in your governorate in the last 24 hours. */
  count_24h: number;
  /** Of those, the ones newer than the `since` you sent. Drives the badge. */
  count_new: number;
  governorate: string | null;
  /** Shops in your governorate a request is guaranteed to reach. 0 = unknown. */
  seller_reach: number;
  /** Open requests this seller's live stock could answer and has not. */
  matching_for_me: number;
}

/** What the site can tell a buyer the moment they post. */
export interface RequestSupply { local: number; elsewhere: number; total: number }
export interface RequestBudgetVerdict {
  low: boolean;
  median: number | null;
  suggested_min: number | null;
  suggested_max: number | null;
  message: string | null;
}

export const PhoneRequests = {
  /** The public board. `mineToAnswer` narrows to brands this seller has listed. */
  board: (opts: {
    governorate?: string;
    /** One brand, or several — the board takes a comma-separated list. */
    brand?: string | string[];
    /** Budget band on the buyer's ceiling, IQD. */
    minPrice?: number; maxPrice?: number;
    mineToAnswer?: boolean; sort?: RequestSort;
  } = {}) => {
    const q = new URLSearchParams();
    if (opts.governorate) q.set('governorate', opts.governorate);
    const brands = Array.isArray(opts.brand) ? opts.brand.filter(Boolean) : opts.brand ? [opts.brand] : [];
    if (brands.length) q.set('brand', brands.join(','));
    if (opts.minPrice) q.set('min_price', String(Math.floor(opts.minPrice)));
    if (opts.maxPrice) q.set('max_price', String(Math.floor(opts.maxPrice)));
    if (opts.mineToAnswer) q.set('mine_to_answer', '1');
    if (opts.sort && opts.sort !== 'new') q.set('sort', opts.sort);
    const qs = q.toString();
    return api<PhoneRequest[]>(`/phone-requests${qs ? `?${qs}` : ''}`);
  },
  /** @param since ms timestamp of the last time this device opened the feed. */
  pulse: (opts: { governorate?: string; since?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.governorate) q.set('governorate', opts.governorate);
    if (opts.since) q.set('since', String(Math.floor(opts.since)));
    const qs = q.toString();
    return api<RequestPulse>(`/phone-requests/pulse${qs ? `?${qs}` : ''}`);
  },
  mine: () => api<PhoneRequest[]>('/phone-requests/mine'),
  sentOffers: () => api<SentOffer[]>('/phone-requests/offers/mine'),
  get: (id: number) => api<PhoneRequest>(`/phone-requests/${id}`),
  create: (body: {
    brand: string; model: string; max_price: number;
    governorate?: string; condition?: string | null; note?: string | null;
  }) => api<PhoneRequest & { budget: RequestBudgetVerdict; supply: RequestSupply }>(
    '/phone-requests', { method: 'POST', body: JSON.stringify(body) },
  ),
  /** Opt the request into stock from any governorate, and re-announce it. */
  setAnyGovernorate: (id: number, on: boolean) =>
    api<PhoneRequest>(`/phone-requests/${id}`, {
      method: 'PATCH', body: JSON.stringify({ any_governorate: on }),
    }),
  setStatus: (id: number, status: 'open' | 'closed' | 'fulfilled') =>
    api<PhoneRequest>(`/phone-requests/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  remove: (id: number) => api(`/phone-requests/${id}`, { method: 'DELETE' }),
  /** Re-offering EDITS the seller's existing offer rather than adding one. */
  offer: (id: number, body: {
    price: number; note?: string | null; listing_id?: number | null;
    /** The seller tapped through «سعرك أعلى من سقف المشتري». */
    confirm_above_cap?: boolean;
  }) =>
    api<RequestOffer>(`/phone-requests/${id}/offers`, { method: 'POST', body: JSON.stringify(body) }),
  withdrawOffer: (id: number) => api(`/phone-requests/${id}/offers/mine`, { method: 'DELETE' }),
};

// ─── Device catalog (brand → model) ─────────────────────────────────────
// Powers the post-listing model dropdown and the filter-based search, so a
// seller and a buyer pick the SAME device name. Devices come per brand and
// are searchable server-side (a brand can have 500+ models).
export type DeviceType = 'phone' | 'tablet' | 'watch';
export interface CatalogBrand { brand: string; count: number }
export interface CatalogDevice { id: number; model: string }
export const DeviceCatalog = {
  brands: (type: DeviceType = 'phone') =>
    api<CatalogBrand[]>(`/device-catalog/brands?type=${type}`),
  devices: (brand: string, q = '', type: DeviceType = 'phone') =>
    api<CatalogDevice[]>(`/device-catalog/devices?brand=${encodeURIComponent(brand)}&type=${type}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
  // "My device isn't listed" — queue it for admin review. Never blocks the
  // listing; the free-typed model is already saved on the listing itself.
  suggest: (brand: string, model: string, opts?: { device_type?: DeviceType; listing_id?: number }) =>
    api<{ ok: boolean; already_in_catalog?: boolean; duplicate?: boolean; id?: number }>(
      '/device-suggestions',
      { method: 'POST', body: JSON.stringify({ brand, model, device_type: opts?.device_type || 'phone', listing_id: opts?.listing_id }) },
    ),
};

// ─── Chats ────────────────────────────────────────────────────────────
export const Chats = {
  startForListing: (listingId: number) => api<Chat>(`/listings/${listingId}/chat`, { method: 'POST' }),
  list: (role?: 'buyer' | 'seller') => api<Chat[]>(`/chats${role ? `?role=${role}` : ''}`),
  // Sellers viewing "incoming buyer chats for THIS listing" from their
  // own ListingDetail. Backed by the same GET /chats endpoint with a
  // `listing_id` filter — see server/src/routes/chats.js.
  listForListing: (listingId: number) => api<Chat[]>(`/chats?listing_id=${listingId}`),
  get: (id: number) => api<Chat>(`/chats/${id}`),
  messages: (id: number) => api<ChatMessage[]>(`/chats/${id}/messages`),
  sendText: (id: number, body: string) =>
    api<ChatMessage & { blocked?: boolean }>(`/chats/${id}/messages`, { method: 'POST', body: JSON.stringify({ body }) }),
  inboxSince: (since: number) => api<ChatMessage[]>(`/messages/inbox?since=${since}`),
  quickMessages: () => api<string[]>('/quick-messages'),
};

// ─── Deals ────────────────────────────────────────────────────────────
export const Deals = {
  proposePrice: (chatId: number, finalPrice: number) =>
    api<Deal>(`/chats/${chatId}/propose-price`, { method: 'POST', body: JSON.stringify({ final_price: finalPrice }) }),
  buyerAccept: (id: number) => api<Deal>(`/deals/${id}/buyer-accept`, { method: 'POST' }),
  buyerReject: (id: number) => api<Deal>(`/deals/${id}/buyer-reject`, { method: 'POST' }),
  counter: (id: number, finalPrice: number) =>
    api<Deal>(`/deals/${id}/counter-offer`, { method: 'POST', body: JSON.stringify({ final_price: finalPrice }) }),
  sellerConfirm: (id: number) => api<Deal>(`/deals/${id}/seller-confirm`, { method: 'POST' }),
  cancel: (id: number) => api<Deal>(`/deals/${id}/cancel`, { method: 'POST' }),
  mine: (role?: 'buyer' | 'seller', status: 'all' | DealStatus = 'all') => {
    const q = new URLSearchParams();
    if (role) q.set('role', role);
    if (status) q.set('status', status);
    return api<Deal[]>(`/deals/mine?${q.toString()}`);
  },
  rate: (dealId: number, stars: number, comment?: string) =>
    api(`/deals/${dealId}/rating`, { method: 'POST', body: JSON.stringify({ stars, comment }) }),
};

export const Users = {
  ratings: (id: number) => api<RatingRow[]>(`/users/${id}/ratings`),
};

export const Reports = {
  /**
   * Returns the report's real id. The route used to answer a bare
   * `{ok:true}`, so the app acknowledged optimistically after any 200 and
   * the user was left with nothing to quote if they followed up. `duplicate`
   * is true when this complaint was already open — tapping إبلاغ twice is
   * one report, not two.
   */
  submit: (target_kind: 'listing' | 'user' | 'chat', target_id: number, reason: string, detail?: string) =>
    api<{ ok: boolean; id: number; duplicate?: boolean }>(
      '/reports',
      { method: 'POST', body: JSON.stringify({ target_kind, target_id, reason, detail }) },
    ),
};

// ─── Brands ──────────────────────────────────────────────────────────
// Brand catalog is server-side now (was hardcoded). BrowseScreen reads
// from here on focus, cached 5 min via React Query.
export interface BrandRow {
  /** Uploaded by an operator; null until then. The brand grid falls back
   *  to a name+count card rather than showing a broken image. */
  logo_path?: string | null;
  id: number;
  name: string;
  display_ar: string | null;
  position: number;
  count: number;
}
export const Brands = {
  list: () => api<BrandRow[]>('/brands'),
};

// ─── Banners ─────────────────────────────────────────────────────────
// Dashboard-managed promo banners (enabled-only from the server). `home`
// banners are injected into the feed; `brand` banners show on brand-filtered
// views — the server returns the specific-brand ones first, then any
// "every brand" banners (brand === null).
export interface BannerRow {
  id: number;
  placement: 'home' | 'brand' | 'feed';
  brand: string | null;
  governorate: string | null;
  image_path: string;
  link_type: 'listing' | 'external';
  link_value: string;
  position: number;
}
export const Banners = {
  home: (gov?: string) =>
    api<BannerRow[]>(`/banners?placement=home${gov ? `&gov=${encodeURIComponent(gov)}` : ''}`),
  // In-feed slots: the pool the browse list cycles through, one banner
  // after every 5 listings. Managed from the dashboard like home banners.
  feed: (gov?: string) =>
    api<BannerRow[]>(`/banners?placement=feed${gov ? `&gov=${encodeURIComponent(gov)}` : ''}`),
  brand: (brand?: string, gov?: string) =>
    api<BannerRow[]>(
      `/banners?placement=brand` +
      `${brand ? `&brand=${encodeURIComponent(brand)}` : ''}` +
      `${gov ? `&gov=${encodeURIComponent(gov)}` : ''}`,
    ),
  // Analytics beacon: an impression when a slide actually shows, a click on
  // tap. Fire-and-forget — never awaited by UI code and a failure is
  // swallowed, because no shopper should ever wait on (or see) analytics.
  track: (id: number, kind: 'impression' | 'click') => {
    api(`/banners/${id}/event`, {
      method: 'POST',
      body: JSON.stringify({ kind }),
    }).catch(() => { /* beacon lost — fine */ });
  },
};

// Advanced-dashboard eligibility, asked from the app. The offer used to
// live only in the merchant dashboard, which most shops never open.
export interface ShopTierStatus {
  tier: 'simple' | 'advanced' | string;
  state: string | null;
  eligible: boolean;
  can_request: boolean;
  retry_at: number | null;
  requested_at: number | null;
  signals: { active_listings: number; listings_30d: number; contacts_30d: number };
}

// The printed QR sticker a shop can ask for, and the free week of shop
// featuring it earns once the sticker is up and five devices are listed.
// Every rule lives on the server — the screen renders this and nothing else.
export interface ShopStickerRequest {
  id: number;
  status: 'pending' | 'printing' | 'shipped' | 'rejected' | string;
  sticker_kind: 'window' | 'stand' | string;
  qty: number;
  address: string | null;
  created_at: number;
  printing_at: number | null;
  shipped_at: number | null;
  admin_note: string | null;
  proof_status: 'pending' | 'granted' | 'rejected' | null;
  proof_at: number | null;
  proof_image_path: string | null;
  proof_note: string | null;
  reward_until: number | null;
}

export interface ShopStickerStatus {
  can_request: boolean;
  reason: 'request_open' | 'requests_closed' | null;
  open: ShopStickerRequest | null;
  last: ShopStickerRequest | null;
  shop: { name: string; governorate: string; address: string; phone: string };
  shop_url: string;
  sticker_url: string;
  reward: {
    days: number;
    min_listings: number;
    listings: number;
    listings_ok: boolean;
    whatsapp: string;
    status: 'pending' | 'granted' | 'rejected' | null;
    can_submit: boolean;
    featured_until: number | null;
    scans: number;
  };
}

export type NotificationPreferences = { matches: number; prices: number; chat_push: number; seller_summary: number; daily_limit: number; experiment: number; experiment_group: string | null };
export const Notifications = {
  preferences: () => api<NotificationPreferences>('/notifications/preferences'),
  updatePreferences: (preferences: Record<string, boolean | number>) => api<NotificationPreferences>('/notifications/preferences', { method: 'PATCH', body: JSON.stringify(preferences) }),
  list: () => api<NotificationRow[]>('/notifications'),
  readAll: () => api('/notifications/read-all', { method: 'POST' }),
  read: (id: number) => api(`/notifications/${id}/read`, { method: 'POST' }),
};

// ─── Featured listings ───────────────────────────────────────────────
// No payment gateway: the seller transfers airtime to the owner's number,
// submits a request with the carrier + sending number, and an admin approves
// it from the dashboard (which pins the listing).
export type FeatureCarrier = 'asiacell' | 'korek' | 'qicard';
// How a request is paid. 'balance' is not a carrier — there is no transfer to
// match — so the server keeps it out of the served `carriers` list and the app
// offers it separately, only when the wallet actually covers the tier.
export type FeaturePayMethod = FeatureCarrier | 'balance';
export interface FeatureTier {
  key: string;          // 'bronze' | 'silver' | 'gold'
  amount: number;       // IQD
  days: number;
  boosts_per_day: number;
  label_ar: string;
  /** Wallet credit granted when this tier is approved, if any. */
  bonus?: number;
}
export interface FeatureTiersResponse {
  tiers: FeatureTier[];
  carriers: FeatureCarrier[];
  owner_phone: string;  // primary contact (Asiacell)
  // Per-carrier receiving numbers + USSD dial templates. The app fills
  // {amount} (tier IQD) and {number} (the matching receiving number) and
  // opens the dialer with the result.
  transfer_numbers: Partial<Record<FeatureCarrier, string>>;
  ussd_templates: Partial<Record<FeatureCarrier, string>>;
  qi_card?: { account: string; name: string };
  carrier_prefixes?: Partial<Record<FeatureCarrier, string>>;
  /**
   * How featuring actually works, served rather than hardcoded.
   *
   * `featured_cap` is the number of pinned slots at the top of a view — the
   * rest of the featured pool is DEMOTED to its natural recency position,
   * never hidden. Slots apply only to the default 'new' sort and only to
   * page 1. Optional because an older server does not send them; the UI
   * falls back to describing rotation without a number rather than printing
   * a 2 that may have drifted.
   */
  featured_cap?: number;
  featured_sort?: string;
  featured_first_page_only?: boolean;
}
export interface FeatureRequest {
  id: number;
  listing_id: number;
  tier: string;
  amount: number;
  days: number;
  boosts_per_day: number;
  carrier: string;
  sender_phone: string | null;
  note: string | null;
  status: 'pending' | 'approved' | 'rejected';
  created_at: number;
  reviewed_at: number | null;
  brand?: string;
  model?: string;
  featured_until?: number | null;
  /** Set when the request was paid from the wallet and so needed no review. */
  paid_from_balance?: boolean;
  /** The balance left after a wallet-funded request. */
  balance?: number;
}

// ─── Wallet ──────────────────────────────────────────────────────────
// A signed ledger, so a balance can always be explained by the rows under it.
export interface WalletEntry {
  id: number;
  delta: number;          // IQD, negative when spent
  reason: string;         // 'promo_bonus' | 'feature_spend' | 'admin_adjust'
  ref_type?: string | null;
  ref_id?: number | null;
  note?: string | null;
  created_at: number;
}
export interface WalletState {
  balance: number;
  entries: WalletEntry[];
}
/** One boost attempt's state, plus the seller's allowance. See boostState.ts. */
export interface BoostState {
  enabled: boolean;
  max_per_24h: number;
  used: number;
  remaining: number;
  allowed: boolean;
  reason: 'disabled' | 'daily_limit' | 'cooldown' | null;
  next_available_at: number | null;
  streak: number;
  streak_used_today: boolean;
  day_ends_at: number;
  eligible?: boolean;
  ineligible_reason?: string | null;
  listing?: {
    id: number;
    is_boosted: boolean;
    boost_highlight_until: number | null;
    scheduled_bump_at: number | null;
    bumped_at: number | null;
  } | null;
  last_attempt?: {
    nonce: string; status: string; boost_type: string | null;
    requested_at: number; granted_at: number | null;
  } | null;
}

export interface BoostStart extends BoostState {
  nonce: string;
  ad_unit_id: string;
}

export const Boosts = {
  /**
   * Ask to watch an ad. Costs nothing — the boost is spent only when Google
   * tells our server the video finished, so a failed ad is free.
   */
  start: (id: number) => api<BoostStart>(`/listings/${id}/boost/start`, { method: 'POST' }),
  /** Polled after the ad, because the grant arrives server-to-server. */
  state: (id: number) => api<BoostState>(`/listings/${id}/boost`),
};

export const Wallet = {
  get: () => api<WalletState>('/wallet'),
};
export const Features = {
  tiers: () => api<FeatureTiersResponse>('/features/tiers'),
  request: (listingId: number, body: { tier: string; carrier: FeaturePayMethod; sender_phone?: string; sender_name?: string; note?: string }) =>
    api<FeatureRequest>(`/listings/${listingId}/feature-request`, { method: 'POST', body: JSON.stringify(body) }),
  // Cancels the caller's pending request for this listing — the "لم أحوّل
  // الرصيد بعد" escape hatch when the dial was never completed.
  cancelRequest: (listingId: number) =>
    api(`/listings/${listingId}/feature-request`, { method: 'DELETE' }),
  mine: () => api<FeatureRequest[]>('/features/mine'),
};

// ─── Shops ───────────────────────────────────────────────────────────
export interface ShopCard {
  id: number;
  display_name: string;
  shop_name: string;
  governorate: string;
  city?: string | null;
  profile_image_path?: string | null;
  shop_image_path?: string | null;
  shop_bio?: string | null;
  shop_address?: string | null;
  shop_phone?: string | null;
  shop_whatsapp?: string | null;
  shop_phones?: string[];
  shop_facebook?: string | null;
  shop_instagram?: string | null;
  rating_avg: number;
  rating_count: number;
  verified: boolean;
  is_featured: boolean;
  listing_count: number;
  // Storefront mode — add-to-cart + COD checkout instead of call/WhatsApp.
  orders_enabled?: boolean;
  shipping_fee?: number | null;
  // Per-shop COD promise + house-storefront marker.
  cod_enabled?: boolean;
  is_house?: boolean;
  // Directory enrichment (shops-directory redesign) — derived from ACTIVE
  // listings server-side; all optional so older payloads still typecheck.
  active_count?: number;
  last_posted_at?: number | null;
  new_today_count?: number;
  thumbnails?: string[];
  brands?: string[];
  reply_rate?: number | null;
  reply_median_minutes?: number | null;
  // Positive-only reply signal, decided server-side so a client can never
  // synthesise a "slow" badge out of the raw numbers. null = show nothing.
  reply_badge?: 'fast' | 'same_day' | null;
  // The price book takes no contact: its rows carry other shops' numbers and
  // its account reads no chats. Listings of such a shop carry the same flag.
  contact_suppressed?: boolean;
  // Which contact affordances this shop actually answers on. The server
  // guarantees at least one is true; absent payload = all three (old build).
  channels?: { call: boolean; whatsapp: boolean; chat: boolean };
  // Declared by the shop at registration; null = never declared.
  delivery_available?: boolean | null;
}
export interface ShopImage { id: number; image_path: string; position?: number }
export interface ShopDetail extends ShopCard {
  listings: Listing[];
  shop_images?: ShopImage[];
}
export interface ShopReviewMessage {
  id: number; author: 'admin' | 'shop'; body: string; created_at: number;
}
export interface ShopReview {
  status: 'pending' | 'approved' | 'rejected';
  note: string | null;
  reviewed_at: number | null;
  submitted_at: number | null;
  messages: ShopReviewMessage[];
}

export const Shops = {
  // The owner's own review state + the thread with the admins. 404s with
  // not_a_shop for anyone who isn't a shop, so callers treat a failure as
  // "nothing to show" rather than surfacing an error.
  myReview: () => api<ShopReview>('/shops/me/review'),
  // Same 404 contract as myReview: not a shop → nothing to show.
  myTier: () => api<ShopTierStatus>('/shops/me/tier'),
  requestTier: (body: Record<string, unknown>) =>
    api<{ ok: true; id: number }>('/shops/me/tier-request', { method: 'POST', body: JSON.stringify(body) }),
  // Same 404 contract again: not a shop → nothing to show.
  sticker: () => api<ShopStickerStatus>('/shops/me/sticker'),
  requestSticker: (body: { sticker_kind?: string; qty?: number; address?: string; phone?: string }) =>
    api<{ ok: true; id: number }>('/shops/me/sticker-request', { method: 'POST', body: JSON.stringify(body) }),
  sendReviewMessage: (body: string) =>
    api('/shops/me/review/messages', { method: 'POST', body: JSON.stringify({ body }) }),
  list: (governorate?: string) =>
    api<ShopCard[]>('/shops' + (governorate ? `?governorate=${encodeURIComponent(governorate)}` : '')),
  get: (id: number) => api<ShopDetail>(`/shops/${id}`),
  register: (body: {
    shop_name: string; shop_bio?: string; shop_phone?: string;
    shop_whatsapp?: string; shop_address?: string; governorate?: string;
    shop_phones?: string[]; shop_facebook?: string | null; shop_instagram?: string | null;
    shop_delivery?: boolean;
  }) => api<ShopCard & { shop_images?: ShopImage[] }>('/shops/register', { method: 'POST', body: JSON.stringify(body) }),
  removeImage: (imageId: number) =>
    api<{ ok: boolean; images: ShopImage[] }>(`/shops/me/images/${imageId}`, { method: 'DELETE' }),
};

// ─── COD orders ───────────────────────────────────────────────────────
export type OrderStatus = 'pending' | 'confirmed' | 'shipped' | 'delivered' | 'cancelled';
export interface OrderItem {
  id: number; listing_id: number | null; brand: string; model: string;
  storage: string | null; color: string | null; image_path: string | null;
  unit_price: number; qty: number; line_total: number;
}
export interface Order {
  id: number; code: string; shop_id: number; shop_name: string | null;
  customer_name: string; customer_phone: string; governorate: string;
  address: string; note: string | null;
  subtotal: number; shipping_fee: number; total: number;
  payment_method: 'cod'; status: OrderStatus; cancel_reason: string | null;
  created_at: number; updated_at: number;
  items: OrderItem[];
}
export const Orders = {
  // The server prices the order; we only ever send listing ids + quantities.
  create: (body: {
    items: Array<{ listing_id: number; qty: number }>;
    customer_name: string; customer_phone: string;
    governorate: string; address: string; note?: string;
  }) => api<Order>('/orders', { method: 'POST', body: JSON.stringify(body) }),
  mine: () => api<Order[]>('/orders/mine'),
  get: (id: number) => api<Order>(`/orders/${id}`),
  cancel: (id: number) => api<Order>(`/orders/${id}/cancel`, { method: 'POST' }),
};

// ─── Storefront (shop browsed as a shop, not as a listings feed) ──────
//
// The marketplace's unit is a listing — one device, one price. A storefront's
// unit is a PRODUCT with options ("Realme C100i" in 64/128/256GB). The server
// derives products by grouping the shop's listings on brand + model, so each
// variant here IS a listing and checkout is unchanged.
export interface StoreShop {
  id: number; name: string; phone: string | null; shipping_fee: number;
  // Delivery window in days, set per shop from the dashboard. Null when the
  // shop has not stated one; the UI then says nothing rather than guessing.
  delivery_days_min?: number | null;
  delivery_days_max?: number | null;
}
export interface StoreCategory { brand: string; count: number }
export type StoreType = 'phone' | 'tablet' | 'accessory';
export interface StoreTypeCount { type: StoreType; count: number }
export interface StoreHome {
  shop: StoreShop;
  categories: StoreCategory[];
  // Product kinds actually in stock. Brands alone can't answer "show me
  // tablets" — one brand spans a phone, a tablet and five pairs of earbuds.
  types: StoreTypeCount[];
  product_count: number;
  min_price: number | null;
  max_price: number | null;
}
export interface StoreProductCard {
  key: string;
  brand: string;
  model: string;
  variant_count: number;
  min_price: number;
  max_price: number;
  image_path: string | null;
  lead_id: number;
  // The supplier lists it without a price. Buy is replaced by "call us".
  price_on_request?: boolean;
}
export interface StoreProductPage {
  total: number; limit: number; offset: number; products: StoreProductCard[];
}
export interface StoreVariant {
  id: number; brand: string; model: string;
  storage: string | null; color: string | null; condition: string;
  asking_price: number; description: string | null;
  stock_qty?: number | null;
  price_on_request?: number | boolean;
  images: Array<{ id: number; image_path: string; position: number }>;
}
export interface StoreSpec { label: string; value: string }
// The device's reference spec sheet (display, chipset, RAM, battery, charge
// speed, cameras), resolved server-side from the device the listing names.
// Null whenever the model hasn't been mapped — see tools/gsmarena.
export interface DeviceSpecSheet {
  device?: string | null;
  display_inches?: number | null;
  display_type?: string | null;
  display_resolution?: string | null;
  chipset?: string | null;
  cpu?: string | null;
  ram_gb?: string | null;
  storage_options?: string | null;
  battery_mah?: number | null;
  charge_w?: number | null;
  charge_w_wireless?: number | null;
  camera_main_mp?: number | null;
  camera_main?: string | null;
  camera_selfie_mp?: number | null;
  camera_selfie?: string | null;
  os?: string | null;
  announced?: string | null;
  source?: string | null;
}
export interface StoreProduct {
  brand: string; model: string; description: string | null;
  // Key specs, entered per product in the dashboard.
  specs?: StoreSpec[];
  images: Array<{ id: number; image_path: string; position: number }>;
  min_price: number; max_price: number;
  price_on_request?: boolean;
  storages: string[]; colors: string[];
  device_specs?: DeviceSpecSheet | null;
  variants: StoreVariant[];
  shop: StoreShop;
}
export type StoreSort = 'newest' | 'price_asc' | 'price_desc';
export const Storefront = {
  home: (shopId: number) => api<StoreHome>(`/storefront/${shopId}`),
  // Report a call tap in the store. Same reasoning as Listings.contact: the
  // tap deep-links to the dialler, so this POST is the only signal the server
  // will ever get. listing_id is optional — the store's home screen has a
  // call button with no product behind it. Fire-and-forget; analytics must
  // never delay opening the dialler.
  contact: (shopId: number, listingId?: number) =>
    api(`/storefront/${shopId}/contact`, {
      method: 'POST',
      body: JSON.stringify(listingId ? { listing_id: listingId } : {}),
    }).catch(() => { /* best-effort analytics */ }),
  products: (shopId: number, opts: {
    q?: string; brand?: string; type?: StoreType; sort?: StoreSort;
    min_price?: number; max_price?: number; limit?: number; offset?: number;
  } = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return api<StoreProductPage>(`/storefront/${shopId}/products${s ? `?${s}` : ''}`);
  },
  product: (shopId: number, brand: string, model: string) =>
    api<StoreProduct>(
      // include_sold_out: this build greys out zero-stock variants instead of
      // hiding them. Builds that don't are served in-stock variants only.
      `/storefront/${shopId}/product?brand=${encodeURIComponent(brand)}&model=${encodeURIComponent(model)}&include_sold_out=1`,
    ),
};
