'use strict';

/**
 * Pure domain logic for the demand crawler worker.
 *
 * No I/O, no Playwright, no network in this module: everything here is
 * unit-testable with plain fixtures. worker.js owns the browser/process
 * lifecycle and lib/worker-client.js owns the internal API.
 *
 * Product rules baked in here:
 *  - Demand crawl is for the Unlimited plan only, SLA 12 hours from the
 *    request being accepted (SLA_HOURS). Eligibility/priority is enforced
 *    server-side at claim time; the worker only reports SLA state.
 *  - Two job kinds: "keyword" and "page".
 *  - Hard caps regardless of what a job asks for: 300 ads (keyword and
 *    page alike), 25 scrolls, batches of 50-100 ads.
 *  - Active ads only, scoped to the job's country.
 */

const SLA_HOURS = 12;

const CAPS = Object.freeze({
  maxAdsKeyword: 300,
  maxAdsPage: 300,
  maxScrolls: 25,
  minBatchSize: 50,
  maxBatchSize: 100,
  defaultBatchSize: 50,
  defaultJobTimeoutMs: 240000, // 4 minutes per job, scrolls included
  minJobTimeoutMs: 30000,
  maxJobTimeoutMs: 600000,
});

const DEFAULT_COUNTRY = 'VN';

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function toIdString(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Lowercase, collapse whitespace, trim. Used for exact page-name matching. */
function normalizePageName(value) {
  if (value === null || value === undefined) return '';
  return String(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Returns a 2-letter country code, 'ALL', or null when invalid. */
function sanitizeCountry(value) {
  if (value === null || value === undefined || value === '') return null;
  const c = String(value).trim().toUpperCase();
  if (c === 'ALL') return 'ALL';
  return /^[A-Z]{2}$/.test(c) ? c : null;
}

// ---------------------------------------------------------------------------
// Job normalization / caps / SLA
// ---------------------------------------------------------------------------

/**
 * Normalize a claimed job into the shape the worker runs. Tolerates the
 * field-name aliases an internal API might use, but throws on anything
 * that cannot be crawled so the worker can complete it as invalid_job
 * instead of guessing.
 *
 * Accepted: { id|job_id, type|kind|target_type: 'keyword'|'page',
 *             keyword|query|q, page_id, page_name|pageName|name,
 *             country, cap|max_ads|limit, max_scrolls, timeout_ms,
 *             created_at|requested_at, sla_deadline_at|deadline_at }
 */
function normalizeJob(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('invalid_job: not an object');
  const id = toIdString(raw.id ?? raw.job_id);
  if (!id) throw new Error('invalid_job: missing id');

  const type = String(raw.type ?? raw.kind ?? raw.target_type ?? '').trim().toLowerCase();
  if (type !== 'keyword' && type !== 'page') {
    throw new Error(`invalid_job: unsupported type "${type}"`);
  }

  const keyword = toIdString(raw.keyword ?? raw.query ?? raw.q);
  const pageId = toIdString(raw.page_id ?? raw.pageId);
  const pageName = toIdString(raw.page_name ?? raw.pageName ?? raw.name);

  if (type === 'keyword' && !keyword) throw new Error('invalid_job: keyword job without keyword');
  if (type === 'page' && !pageId && !pageName) {
    throw new Error('invalid_job: page job without page_id or page_name');
  }
  if (pageId && !/^\d+$/.test(pageId)) throw new Error('invalid_job: page_id is not numeric');

  const country = sanitizeCountry(raw.country) || DEFAULT_COUNTRY;

  return {
    id,
    type,
    keyword: type === 'keyword' ? keyword : null,
    page_id: type === 'page' ? pageId : null,
    page_name: type === 'page' ? pageName : null,
    country,
    requestedCap: raw.cap ?? raw.max_ads ?? raw.limit ?? null,
    requestedScrolls: raw.max_scrolls ?? null,
    requestedTimeoutMs: raw.timeout_ms ?? null,
    // Lease token from claim: echoed back on heartbeat/batches/complete so
    // the server can reject stale workers. Never log it.
    leaseToken: raw.lease_token ?? raw.leaseToken ?? null,
    attempt: raw.attempt ?? null,
    createdAt: raw.created_at ?? raw.requested_at ?? null,
    slaDeadlineAt: raw.sla_deadline_at ?? raw.deadline_at ?? null,
    plan: 'unlimited',
    slaHours: SLA_HOURS,
  };
}

/**
 * Resolve effective caps. A job (or env override) may ask for less, never
 * more than the hard caps.
 */
function resolveCaps(job, overrides = {}) {
  const hardMaxAds = job && job.type === 'page' ? CAPS.maxAdsPage : CAPS.maxAdsKeyword;
  const maxAds = clampInt(
    overrides.maxAds ?? (job && job.requestedCap),
    1,
    hardMaxAds,
    hardMaxAds,
  );
  const maxScrolls = clampInt(
    overrides.maxScrolls ?? (job && job.requestedScrolls),
    0,
    CAPS.maxScrolls,
    CAPS.maxScrolls,
  );
  const timeoutMs = clampInt(
    overrides.timeoutMs ?? (job && job.requestedTimeoutMs),
    CAPS.minJobTimeoutMs,
    CAPS.maxJobTimeoutMs,
    CAPS.defaultJobTimeoutMs,
  );
  return { maxAds, maxScrolls, timeoutMs };
}

/** Batch size is always within [50, 100]; the final partial batch may be smaller. */
function resolveBatchSize(value) {
  return clampInt(value, CAPS.minBatchSize, CAPS.maxBatchSize, CAPS.defaultBatchSize);
}

function slaDeadlineMs(job) {
  if (!job) return null;
  if (job.slaDeadlineAt) {
    const t = Date.parse(job.slaDeadlineAt);
    if (Number.isFinite(t)) return t;
  }
  if (job.createdAt) {
    const t = Date.parse(job.createdAt);
    if (Number.isFinite(t)) return t + SLA_HOURS * 60 * 60 * 1000;
  }
  return null;
}

/** True/false when a deadline is known, null when it is not. */
function isSlaBreached(job, now = Date.now()) {
  const deadline = slaDeadlineMs(job);
  if (deadline === null) return null;
  return now > deadline;
}

// ---------------------------------------------------------------------------
// Ads Library URL
// ---------------------------------------------------------------------------

/**
 * Build the Ads Library search URL for a normalized job.
 *  - keyword: keyword search for the term.
 *  - page with page_id: page view via view_all_page_id (exact page).
 *  - page without page_id: keyword search for the page name; results are
 *    then filtered to the exact normalized page name (matchesPageTarget).
 * Always active ads only, scoped to the job country.
 */
function buildSearchUrl(job) {
  const params = new URLSearchParams({
    active_status: 'active',
    ad_type: 'all',
    country: sanitizeCountry(job.country) || DEFAULT_COUNTRY,
    is_targeted_country: 'false',
    media_type: 'all',
  });
  if (job.type === 'page' && job.page_id) {
    params.set('view_all_page_id', job.page_id);
    params.set('search_type', 'page');
  } else if (job.type === 'page') {
    params.set('q', job.page_name);
    params.set('search_type', 'keyword_unordered');
  } else {
    params.set('q', job.keyword);
    params.set('search_type', 'keyword_unordered');
  }
  return `https://www.facebook.com/ads/library/?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// GraphQL extraction
// ---------------------------------------------------------------------------

/**
 * Parse a GraphQL response body into zero or more JSON objects. Facebook
 * may prefix bodies with `for (;;);` and may stream several JSON objects
 * separated by newlines.
 */
function parseGraphQLText(text) {
  if (!text || typeof text !== 'string') return [];
  const body = text.replace(/^\s*for\s*\(\s*;;\s*\)\s*;\s*/, '').trim();
  if (!body) return [];
  try {
    return [JSON.parse(body)];
  } catch {
    // fall through to line-delimited parsing
  }
  const out = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // ignore non-JSON lines (heartbeats, partial chunks)
    }
  }
  return out;
}

function mapCollatedAd(ad) {
  if (!ad || typeof ad !== 'object') return null;
  const adArchiveId = toIdString(ad.ad_archive_id);
  if (!adArchiveId) return null;
  const snap = ad.snapshot && typeof ad.snapshot === 'object' ? ad.snapshot : {};
  return {
    ad_archive_id: adArchiveId,
    page_id: toIdString(ad.page_id),
    page_name: ad.page_name ?? null,
    snapshot: snap,
    text: (snap.body && snap.body.text) || null,
    headline: snap.title || null,
    description: snap.link_description || null,
    cta: snap.cta_text || null,
    link: snap.link_url || null,
    images: Array.isArray(snap.images) ? snap.images : [],
    videos: Array.isArray(snap.videos) ? snap.videos : [],
    start_date: ad.start_date ?? null,
    end_date: ad.end_date ?? null,
    is_active: ad.is_active ?? null,
    platforms: Array.isArray(ad.publisher_platform) ? ad.publisher_platform : [],
    collation_count: ad.collation_count ?? null,
    normalized_text: normalizeText(snap.body && snap.body.text),
  };
}

/**
 * Collect every collated_results array in a parsed GraphQL payload.
 * Primary shape:
 *   data.ad_library_main.search_results_connection.edges[].node.collated_results[]
 * A bounded recursive walk covers shape drift without scanning forever.
 */
function collectCollatedResults(payload, maxDepth = 12) {
  const found = [];
  const seenArrays = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > maxDepth) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (Array.isArray(node.collated_results) && !seenArrays.has(node.collated_results)) {
      seenArrays.add(node.collated_results);
      found.push(node.collated_results);
    }
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(payload, 0);
  return found;
}

/** Extract mapped ads from one parsed GraphQL payload (not deduped). */
function extractAdsFromPayload(payload) {
  const ads = [];
  for (const list of collectCollatedResults(payload)) {
    for (const raw of list) {
      const ad = mapCollatedAd(raw);
      if (ad) ads.push(ad);
    }
  }
  return ads;
}

/** Extract mapped ads from a raw GraphQL response body (not deduped). */
function extractAdsFromText(text) {
  const ads = [];
  for (const payload of parseGraphQLText(text)) {
    ads.push(...extractAdsFromPayload(payload));
  }
  return ads;
}

/**
 * Dedupe by ad_archive_id against a caller-owned Set (mutated). Returns
 * only the ads not seen before, in first-seen order.
 */
function dedupeAds(ads, seen = new Set()) {
  const fresh = [];
  for (const ad of ads || []) {
    if (!ad || !ad.ad_archive_id || seen.has(ad.ad_archive_id)) continue;
    seen.add(ad.ad_archive_id);
    fresh.push(ad);
  }
  return fresh;
}

/**
 * Active-only filter. The search URL already asks for active ads; drop
 * anything explicitly inactive, keep unknown (is_active null) rather than
 * discarding ads the payload simply did not annotate.
 */
function filterActiveAds(ads) {
  return (ads || []).filter((ad) => ad && ad.is_active !== false);
}

/**
 * Page-job filter. With a page_id, only that exact page passes. Without
 * one (name search), only an exact normalized page-name match passes —
 * "Shop ABC" must not collect "Shop ABC Official". Keyword jobs pass all.
 */
function matchesPageTarget(ad, job) {
  if (!job || job.type !== 'page') return true;
  if (job.page_id) return toIdString(ad && ad.page_id) === job.page_id;
  if (job.page_name) {
    return normalizePageName(ad && ad.page_name) === normalizePageName(job.page_name);
  }
  return false;
}

function filterAdsForJob(ads, job) {
  return filterActiveAds(ads).filter((ad) => matchesPageTarget(ad, job));
}

// ---------------------------------------------------------------------------
// Block classification (429 / captcha / login wall)
// ---------------------------------------------------------------------------

const BLOCK_KINDS = Object.freeze({
  RATE_LIMITED: 'rate_limited',
  CAPTCHA: 'captcha',
  LOGIN_WALL: 'login_wall',
});

/** Base cooldown per block kind; the circuit breaker escalates from here. */
const BLOCK_COOLDOWN_MS = Object.freeze({
  rate_limited: 15 * 60 * 1000,
  captcha: 60 * 60 * 1000,
  login_wall: 60 * 60 * 1000,
});

const RATE_LIMIT_PATTERNS = [
  /rate limit exceeded/i,
  /too many requests/i,
  /temporarily blocked/i,
  /1675004/, // Facebook rate-limit error code seen in GraphQL bodies
];
const CAPTCHA_PATTERNS = [
  /captcha/i,
  /security check/i,
  /confirm (that )?you('re| are) (a )?human/i,
  /enter the code (from|in) the image/i,
];
const LOGIN_WALL_PATTERNS = [
  /you must log in/i,
  /log in to continue/i,
  /please log in/i,
  /your session has expired/i,
  /confirm your identity/i,
];

/**
 * Classify a response/page as a block, or null when it looks normal.
 * Deliberately conservative: a bare "Log in" button on the public Ads
 * Library page is NOT a login wall.
 *
 * @param {{status?:number, url?:string, text?:string, title?:string}} input
 * @returns {{kind:string, signal:string, cooldownMs:number}|null}
 */
function classifyBlock(input = {}) {
  const status = Number(input.status) || 0;
  const url = String(input.url || '');
  const haystack = `${input.title || ''}\n${input.text || ''}`;

  const result = (kind, signal) => ({ kind, signal, cooldownMs: BLOCK_COOLDOWN_MS[kind] });

  if (status === 429) return result(BLOCK_KINDS.RATE_LIMITED, 'http_429');
  for (const pattern of RATE_LIMIT_PATTERNS) {
    if (pattern.test(haystack)) return result(BLOCK_KINDS.RATE_LIMITED, String(pattern));
  }

  if (/\/checkpoint(\/|$|\?)/i.test(url)) return result(BLOCK_KINDS.LOGIN_WALL, 'checkpoint_url');
  for (const pattern of CAPTCHA_PATTERNS) {
    if (pattern.test(haystack)) return result(BLOCK_KINDS.CAPTCHA, String(pattern));
  }

  if (/\/(login|login\.php)(\/|$|\?)/i.test(url)) {
    return result(BLOCK_KINDS.LOGIN_WALL, 'login_url');
  }
  for (const pattern of LOGIN_WALL_PATTERNS) {
    if (pattern.test(haystack)) return result(BLOCK_KINDS.LOGIN_WALL, String(pattern));
  }
  // Login form heuristic: both markers together, not either alone.
  if (/forgot (your )?password/i.test(haystack) && /log in/i.test(haystack)) {
    return result(BLOCK_KINDS.LOGIN_WALL, 'login_form');
  }

  return null;
}

module.exports = {
  SLA_HOURS,
  CAPS,
  DEFAULT_COUNTRY,
  BLOCK_KINDS,
  BLOCK_COOLDOWN_MS,
  toIdString,
  clampInt,
  normalizePageName,
  normalizeText,
  sanitizeCountry,
  normalizeJob,
  resolveCaps,
  resolveBatchSize,
  slaDeadlineMs,
  isSlaBreached,
  buildSearchUrl,
  parseGraphQLText,
  mapCollatedAd,
  collectCollatedResults,
  extractAdsFromPayload,
  extractAdsFromText,
  dedupeAds,
  filterActiveAds,
  matchesPageTarget,
  filterAdsForJob,
  classifyBlock,
};
