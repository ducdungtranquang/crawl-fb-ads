'use strict';

/**
 * Chuẩn hoá demand cho demand crawler: gói, keyword/page, country,
 * target key và điểm ưu tiên.
 *
 * Gói hiện hành: chỉ Unlimited được nuôi crawl với SLA refresh 12 giờ;
 * Free không được enqueue. PLAN_POLICIES là bảng mở — thêm gói trả phí
 * sau này chỉ cần thêm một entry (enqueue/refresh/maxFollows/weight/base)
 * mà không đổi schema (cột plan trong SQL là text tự do có kiểm tra định dạng).
 */

const crypto = require('node:crypto');

const DEFAULT_COUNTRY = 'VN';
const SUPPORTED_COUNTRIES = Object.freeze(['VN', 'TH', 'KH', 'LA', 'ID']);

const PLAN_POLICIES = Object.freeze({
  free: Object.freeze({
    enqueue: false,
    refreshIntervalMinutes: null,
    maxFollows: 0,
    planWeight: 0,
    priorityBase: 0,
  }),
  unlimited: Object.freeze({
    enqueue: true,
    refreshIntervalMinutes: 720, // SLA 12 giờ
    maxFollows: 5,
    planWeight: 1,
    priorityBase: 25,
  }),
});

// Gói trả phí cũ trong user_profiles quy về Unlimited (giống FE/alerts worker).
const LEGACY_PLAN_ALIASES = Object.freeze({
  personal: 'unlimited',
  business: 'unlimited',
  company: 'unlimited',
});

// subscription_status mang nghĩa hết hạn/khoá thì coi như Free,
// kể cả khi subscription_plan vẫn còn ghi gói trả phí.
const INACTIVE_SUBSCRIPTION_STATUSES = new Set([
  'expired',
  'cancelled',
  'canceled',
  'inactive',
  'blocked',
]);

const COUNTRY_NAME_ALIASES = Object.freeze({
  'viet nam': 'VN',
  vietnam: 'VN',
  'thai lan': 'TH',
  thailand: 'TH',
  campuchia: 'KH',
  cambodia: 'KH',
  khmer: 'KH',
  lao: 'LA',
  laos: 'LA',
  indonesia: 'ID',
});

// Keyword một token quá rộng: vẫn crawl nhưng cap/ưu tiên thấp hơn.
const BROAD_KEYWORDS = new Set([
  'ao', 'kem', 'sale', 'dam', 'vay', 'quan', 'giay', 'dep',
  'son', 'tui', 'mu', 'kinh', 'dong', 'gia', 're', 'hot',
]);

function planPolicy(plan, policies = PLAN_POLICIES) {
  return policies[plan] || policies.free;
}

/**
 * Chuẩn hoá tên gói thô -> khóa trong PLAN_POLICIES.
 * Giá trị lạ/không nhận diện được -> 'free' (không enqueue, an toàn mặc định).
 */
function normalizePlan(raw, policies = PLAN_POLICIES) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return 'free';
  if (Object.prototype.hasOwnProperty.call(policies, v)) return v;
  if (Object.prototype.hasOwnProperty.call(LEGACY_PLAN_ALIASES, v)) {
    return LEGACY_PLAN_ALIASES[v];
  }
  return 'free';
}

function isSubscriptionExpired(subscriptionEnd, now = new Date()) {
  if (!subscriptionEnd) return false;
  const ms = Date.parse(subscriptionEnd);
  if (Number.isNaN(ms)) return false;
  return ms < new Date(now).getTime();
}

/**
 * Gói hiệu lực từ một row user_profiles
 * {subscription_plan, subscription_status, subscription_end}.
 * Ưu tiên subscription_plan; subscription_status chỉ dùng làm fallback khi
 * nó tự nó là tên gói (dữ liệu cũ), và trạng thái hết hạn/khoá thắng tất cả.
 */
function effectivePlan(profile, now = new Date()) {
  if (!profile) return 'free';
  const status = String(profile.subscription_status || '').trim().toLowerCase();
  if (INACTIVE_SUBSCRIPTION_STATUSES.has(status)) return 'free';
  const rawPlan = profile.subscription_plan
    || (normalizePlan(status) !== 'free' ? status : null);
  const plan = normalizePlan(rawPlan);
  if (plan !== 'free' && isSubscriptionExpired(profile.subscription_end, now)) {
    return 'free';
  }
  return plan;
}

function canEnqueuePlan(plan, policies = PLAN_POLICIES) {
  return planPolicy(plan, policies).enqueue === true;
}

function refreshIntervalMinutesForPlan(plan, policies = PLAN_POLICIES) {
  return planPolicy(plan, policies).refreshIntervalMinutes;
}

/** Bỏ dấu tiếng Việt + thường hoá: "Đồng giá" -> "dong gia", "Đ" -> "d". */
function stripDiacritics(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd');
}

/** Dạng norm để dedupe/so khớp: chỉ chữ-số thường + khoảng trắng đơn. */
function normalizeText(s) {
  return stripDiacritics(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Dạng hiển thị để crawl: giữ dấu, gộp khoảng trắng, bỏ ký tự điều khiển. */
function cleanDisplay(raw, maxLength) {
  const cleaned = String(raw || '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength).trim() || null;
}

function looksLikeContactOrUrl(display) {
  const v = display.toLowerCase();
  if (v.includes('http://') || v.includes('https://') || v.includes('www.')) return true;
  if (v.includes('@')) return true;
  // Chuỗi số dài kiểu số điện thoại/token không phải keyword sản phẩm.
  if (/\d[\d\s.-]{7,}\d/.test(v)) return true;
  return false;
}

/**
 * Chuẩn hoá keyword follow.
 * Trả {display, norm, broad} hoặc null nếu không dùng được
 * (rỗng, quá ngắn, chứa URL/email/số điện thoại).
 */
function normalizeKeyword(raw) {
  const display = cleanDisplay(raw, 100);
  if (!display) return null;
  if (looksLikeContactOrUrl(display)) return null;
  const norm = normalizeText(display);
  if (norm.replace(/\s/g, '').length < 2) return null;
  return { display, norm, broad: isBroadKeyword(norm) };
}

function isBroadKeyword(norm) {
  const v = String(norm || '').trim();
  if (!v) return false;
  if (BROAD_KEYWORDS.has(v)) return true;
  // Một token rất ngắn (<= 3 ký tự) thường quá rộng.
  return !v.includes(' ') && v.length <= 3;
}

/**
 * Chuẩn hoá tên page. Norm bỏ hậu tố "official" ở cuối chỉ để dedupe;
 * display giữ nguyên để search. pageId (nếu có) là định danh chính xác.
 */
function normalizePageName(raw) {
  const display = cleanDisplay(raw, 120);
  if (!display) return null;
  let norm = normalizeText(display);
  if (norm.endsWith(' official')) norm = norm.slice(0, -' official'.length).trim();
  if (!norm) return null;
  return { display, norm };
}

function normalizePageId(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  // Page id Meta là chuỗi số; nhận cả id dạng chữ-số gạch dưới/gạch ngang
  // để không loại nhầm, nhưng chặn ký tự lạ.
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(v)) return null;
  return v;
}

/**
 * Chuẩn hoá country. Rỗng -> mặc định VN. 'OTHER'/'ALL'/nước ngoài danh sách
 * hỗ trợ -> null (caller bỏ qua kèm lý do unsupported_country, không crawl
 * "toàn bộ" vô hạn).
 */
function normalizeCountry(raw, options = {}) {
  const supported = options.supportedCountries || SUPPORTED_COUNTRIES;
  const fallback = options.defaultCountry || DEFAULT_COUNTRY;
  const text = normalizeText(raw);
  if (!text) return fallback;
  if (text === 'other' || text === 'all' || text === 'global') return null;
  const code = text.length === 2
    ? text.toUpperCase()
    : COUNTRY_NAME_ALIASES[text] || null;
  if (!code) return null;
  return supported.includes(code) ? code : null;
}

/**
 * Khóa gộp trùng target (sha256 hex), khớp cột crawl_targets.target_key.
 *   keyword: sha256("kw|v1|"   + country + "|" + keyword_norm)
 *   page:    sha256("page|v1|" + country + "|" + (page_id || "name:" + page_name_norm))
 * Industry/spend/only_notable KHÔNG vào key: đó là filter lúc match.
 */
function targetKeyFor({ kind, country, keywordNorm, pageId, pageNameNorm }) {
  let seed;
  if (kind === 'keyword') {
    seed = `kw|v1|${country}|${keywordNorm}`;
  } else if (kind === 'page') {
    seed = `page|v1|${country}|${pageId || `name:${pageNameNorm}`}`;
  } else {
    throw new Error(`unknown target kind: ${kind}`);
  }
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Điểm ưu tiên lúc enqueue. Công thức này được mirror trong SQL
 * enqueue_due_crawl_targets — sửa một nơi phải sửa cả hai.
 * Free không bao giờ tới đây (không enqueue); base của Free = 0.
 */
function computePriorityScore({
  plan = 'unlimited',
  paidDemandCount = 0,
  overdueMinutes = 0,
  refreshIntervalMinutes = 720,
  hasBaseline = false,
  recentNewAds = 0,
  consecutiveFailures = 0,
  broad = false,
} = {}) {
  const policy = planPolicy(plan);
  const interval = refreshIntervalMinutes > 0 ? refreshIntervalMinutes : 720;
  let score = policy.priorityBase;
  score += Math.min(36, Math.log1p(Math.max(0, paidDemandCount)) * 12);
  score += Math.min(50, (Math.max(0, overdueMinutes) / interval) * 25);
  if (!hasBaseline) score += 20;
  if (recentNewAds > 0) score += Math.min(15, 5 + Math.log1p(recentNewAds) * 3);
  score -= Math.min(20, Math.max(0, consecutiveFailures) * 5);
  if (broad) score -= 15;
  return round2(score);
}

module.exports = {
  DEFAULT_COUNTRY,
  SUPPORTED_COUNTRIES,
  PLAN_POLICIES,
  LEGACY_PLAN_ALIASES,
  planPolicy,
  normalizePlan,
  isSubscriptionExpired,
  effectivePlan,
  canEnqueuePlan,
  refreshIntervalMinutesForPlan,
  stripDiacritics,
  normalizeText,
  cleanDisplay,
  normalizeKeyword,
  isBroadKeyword,
  normalizePageName,
  normalizePageId,
  normalizeCountry,
  targetKeyFor,
  computePriorityScore,
};
