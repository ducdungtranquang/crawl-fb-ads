'use strict';
/**
 * scan-criteria.js — Validate/chuẩn hóa criteria bộ quét (thuần, không I/O).
 * VM validate LẠI toàn bộ dù BFF đã validate: client không được tin.
 * Lỗi validate => ScanError 400 VALIDATION_ERROR kèm details.fields.
 */
const {
  SCAN_COUNTRIES, SCAN_INDUSTRIES, KEYWORD_MODES, SCAN_STATUSES, SCAN_DESTINATIONS,
  SCAN_MEDIA_TYPES, SCAN_SPEND_TIERS, SCAN_SIGNALS, SCAN_SIGNAL_MODES,
  SCAN_SORT_FIELDS, SCAN_SORT_ORDERS, MAX_PAGE_DOMAIN_ITEMS,
  MAX_NAME_LEN, MAX_KEYWORD_LEN, DEFAULT_MIN_DUPLICATE, ScanError,
} = require('./scan-config');
const { foldedTokens } = require('./scan-text');

function bad(fields) {
  throw new ScanError(400, 'VALIDATION_ERROR', 'Tiêu chí bộ quét không hợp lệ.', { fields });
}

function cleanKeywordList(raw, field, maxItems, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { errors[field] = 'phải là mảng chuỗi'; return []; }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') { errors[field] = 'mỗi từ khóa phải là chuỗi'; continue; }
    const kw = item.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (!kw) continue;
    if (kw.length > MAX_KEYWORD_LEN) { errors[field] = `từ khóa tối đa ${MAX_KEYWORD_LEN} ký tự`; continue; }
    const toks = foldedTokens(kw);
    if (!toks.length) { errors[field] = 'từ khóa phải có ít nhất 1 từ chữ/số'; continue; }
    const key = toks.join(' '); // dedupe không dấu: "Đồng giá" = "dong gia"
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
  }
  // Vượt trần gói là 403 CRITERIA_LIMIT_EXCEEDED (CONTRACT §5), không phải 400.
  if (maxItems != null && out.length > maxItems && !Object.keys(errors).length) {
    throw new ScanError(403, 'CRITERIA_LIMIT_EXCEEDED',
      'Số từ khóa vượt giới hạn của gói hiện tại.', { field, limit: maxItems, used: out.length });
  }
  return out;
}

function enumList(raw, field, allowed, errors, upper) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { errors[field] = 'phải là mảng'; return []; }
  const out = [];
  for (const v of raw) {
    const s = upper ? String(v).trim().toUpperCase() : String(v).trim().toLowerCase();
    if (!allowed.includes(s)) { errors[field] = `giá trị không hợp lệ: ${String(v).slice(0, 40)}`; continue; }
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function intOrNull(raw, field, min, max, errors) {
  if (raw === undefined || raw === null) return null;
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    errors[field] = max > 1e9 ? `phải là số nguyên >= ${min} hoặc null` : `phải là số nguyên ${min}..${max} hoặc null`;
    return null;
  }
  return raw;
}

function numOrNull(raw, field, min, max, errors) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    errors[field] = `phải là số hữu hạn >= ${min} hoặc null`;
    return null;
  }
  return raw;
}

function stringList(raw, field, errors, normalize, maxLen) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) { errors[field] = 'phải là mảng chuỗi'; return []; }
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') { errors[field] = 'mỗi phần tử phải là chuỗi'; continue; }
    const value = normalize(item);
    if (!value) { errors[field] = 'không được để trống hoặc sai định dạng'; continue; }
    if (value.length > maxLen) { errors[field] = 'mỗi phần tử tối đa ' + maxLen + ' ký tự'; continue; }
    if (!out.includes(value)) out.push(value);
  }
  if (out.length > MAX_PAGE_DOMAIN_ITEMS) {
    errors[field] = 'tối đa ' + MAX_PAGE_DOMAIN_ITEMS + ' phần tử';
  }
  return out.sort();
}

function normalizePageName(v) {
  // Analyzer ghi page_name_lower = page_name.toLowerCase(); chi trim dau/cuoi
  // o input, khong collapse/NFC de term ES con khop ten that.
  return String(v).trim().toLowerCase();
}

function normalizeDomain(v) {
  let d = String(v).trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  d = d.replace(/^\.+|\.+$/g, '');
  if (d.startsWith('www.')) d = d.slice(4);
  // Hostname thật: nhãn chữ/số/gạch nối, có ít nhất một dấu chấm, không port/userinfo.
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return '';
  return d;
}

function boolOrFalse(raw, field, errors) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') { errors[field] = 'phải là boolean'; return false; }
  return raw;
}

function enumOrDefault(raw, field, allowed, dflt, errors) {
  if (raw === undefined || raw === null) return dflt;
  if (!allowed.includes(raw)) { errors[field] = `phải là một trong: ${allowed.join(', ')}`; return dflt; }
  return raw;
}

/**
 * @param {object} raw criteria từ client/DB
 * @param {object|null} limits giới hạn gói (keywords/exclude); null = không ép trần gói
 *   (dùng khi đọc lại criteria đã lưu để chạy — hạ gói không làm bộ cũ thành lỗi 400,
 *   trần gói chỉ ép lúc tạo/sửa; số bộ/lượt/kết quả vẫn ép theo gói hiện tại).
 */
const CRITERIA_KEYS = ['keywords', 'exclude_keywords', 'keyword_mode', 'countries', 'industries',
  'min_duplicate', 'run_days_min', 'run_days_max', 'status', 'destination',
  'min_spend_usd', 'min_reach', 'min_scaling', 'physical_only',
  // Nâng cao 16/12/2026. Tất cả tùy chọn; vắng mặt = trung tính. Criteria
  // chuẩn hóa KHÔNG ghi field trung tính mới, nên bộ cũ giữ nguyên JSONB,
  // không bump criteria_version chỉ vì deploy code này và không cần migration.
  'max_duplicate', 'last_seen_age_days_min', 'last_seen_age_days_max',
  'ad_age_days_min', 'ad_age_days_max', 'media_type', 'require_real_thumbnail',
  'max_spend_usd', 'max_reach', 'max_scaling', 'spend_tiers',
  'min_score', 'max_score', 'min_trending', 'max_trending',
  'signals', 'signal_mode', 'product_only', 'require_country_label',
  'exclude_industries', 'include_pages', 'exclude_pages',
  'include_domains', 'exclude_domains', 'page_ads_min', 'page_ads_max',
  'domain_ads_min', 'domain_ads_max', 'sort_by', 'sort_order'];

/** Key lạ => VALIDATION_ERROR (CONTRACT §6.1, không sanitize âm thầm). */
function assertKnownKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) bad({ [label]: 'phải là object' });
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.length) bad(Object.fromEntries(unknown.map((k) => [k, 'field không được hỗ trợ'])));
}

function validateCriteria(raw, limits) {
  const errors = {};
  assertKnownKeys(raw, CRITERIA_KEYS, 'criteria');

  const keywords = cleanKeywordList(raw.keywords, 'keywords', limits ? limits.keywords_per_set : null, errors);
  if (!keywords.length && !errors.keywords) errors.keywords = 'cần ít nhất 1 từ khóa';
  const exclude = cleanKeywordList(raw.exclude_keywords, 'exclude_keywords', limits ? limits.exclude_keywords_per_set : null, errors);

  // Cụm vừa là keyword vừa loại trừ (không dấu) => bộ không bao giờ có kết quả: báo lỗi rõ.
  const kwKeys = new Set(keywords.map((k) => foldedTokens(k).join(' ')));
  if (exclude.some((k) => kwKeys.has(foldedTokens(k).join(' ')))) {
    errors.exclude_keywords = 'không thể vừa tìm vừa loại trừ cùng một cụm';
  }

  const criteria = {
    keywords,
    exclude_keywords: exclude,
    keyword_mode: enumOrDefault(raw.keyword_mode, 'keyword_mode', KEYWORD_MODES, 'any', errors),
    // Sort để JSON canonical: SQL so jsonb <> để quyết định bump criteria_version.
    countries: enumList(raw.countries, 'countries', SCAN_COUNTRIES, errors, true).sort(),
    industries: enumList(raw.industries, 'industries', SCAN_INDUSTRIES, errors, false).sort(),
    // Mặc định 1 cho bộ mới/criteria thiếu field (24/12/2026). Bộ cũ đã lưu
    // giá trị tường minh (vd 3) nên đọc lại để chạy vẫn giữ nguyên ngưỡng cũ.
    min_duplicate: raw.min_duplicate === undefined || raw.min_duplicate === null
      ? DEFAULT_MIN_DUPLICATE
      : (intOrNull(raw.min_duplicate, 'min_duplicate', 1, 1000, errors) ?? DEFAULT_MIN_DUPLICATE),
    run_days_min: intOrNull(raw.run_days_min, 'run_days_min', 1, 365, errors),
    run_days_max: intOrNull(raw.run_days_max, 'run_days_max', 1, 365, errors),
    status: enumOrDefault(raw.status, 'status', SCAN_STATUSES, 'active', errors),
    destination: enumOrDefault(raw.destination, 'destination', SCAN_DESTINATIONS, 'all', errors),
    min_spend_usd: numOrNull(raw.min_spend_usd, 'min_spend_usd', 0, Infinity, errors),
    min_reach: intOrNull(raw.min_reach, 'min_reach', 0, Number.MAX_SAFE_INTEGER, errors),
    min_scaling: numOrNull(raw.min_scaling, 'min_scaling', 0, Infinity, errors),
    physical_only: raw.physical_only === undefined ? true : raw.physical_only,
  };
  if (typeof criteria.physical_only !== 'boolean') errors.physical_only = 'phải là boolean';

  const advanced = {
    max_duplicate: intOrNull(raw.max_duplicate, 'max_duplicate', 1, 1000, errors),
    last_seen_age_days_min: intOrNull(raw.last_seen_age_days_min, 'last_seen_age_days_min', 0, 45, errors),
    last_seen_age_days_max: intOrNull(raw.last_seen_age_days_max, 'last_seen_age_days_max', 0, 45, errors),
    ad_age_days_min: intOrNull(raw.ad_age_days_min, 'ad_age_days_min', 0, 3650, errors),
    ad_age_days_max: intOrNull(raw.ad_age_days_max, 'ad_age_days_max', 0, 3650, errors),
    max_spend_usd: numOrNull(raw.max_spend_usd, 'max_spend_usd', 0, 1e12, errors),
    max_reach: intOrNull(raw.max_reach, 'max_reach', 0, Number.MAX_SAFE_INTEGER, errors),
    max_scaling: numOrNull(raw.max_scaling, 'max_scaling', 0, 10000, errors),
    min_score: numOrNull(raw.min_score, 'min_score', 0, 10000, errors),
    max_score: numOrNull(raw.max_score, 'max_score', 0, 10000, errors),
    min_trending: numOrNull(raw.min_trending, 'min_trending', 0, 10000, errors),
    max_trending: numOrNull(raw.max_trending, 'max_trending', 0, 10000, errors),
    page_ads_min: intOrNull(raw.page_ads_min, 'page_ads_min', 0, 10000000, errors),
    page_ads_max: intOrNull(raw.page_ads_max, 'page_ads_max', 0, 10000000, errors),
    domain_ads_min: intOrNull(raw.domain_ads_min, 'domain_ads_min', 0, 10000000, errors),
    domain_ads_max: intOrNull(raw.domain_ads_max, 'domain_ads_max', 0, 10000000, errors),
  };
  for (const [k, v] of Object.entries(advanced)) if (v !== null) criteria[k] = v;

  const mediaType = enumOrDefault(raw.media_type, 'media_type', SCAN_MEDIA_TYPES, 'all', errors);
  if (mediaType !== 'all') criteria.media_type = mediaType;
  for (const field of ['require_real_thumbnail', 'product_only', 'require_country_label']) {
    if (boolOrFalse(raw[field], field, errors)) criteria[field] = true;
  }
  const spendTiers = enumList(raw.spend_tiers, 'spend_tiers', SCAN_SPEND_TIERS, errors, true);
  if (spendTiers.length) criteria.spend_tiers = SCAN_SPEND_TIERS.filter((x) => spendTiers.includes(x));
  const signals = enumList(raw.signals, 'signals', SCAN_SIGNALS, errors, false);
  const signalMode = enumOrDefault(raw.signal_mode, 'signal_mode', SCAN_SIGNAL_MODES, 'any', errors);
  if (signals.length) {
    criteria.signals = SCAN_SIGNALS.filter((x) => signals.includes(x));
    if (signalMode !== 'any') criteria.signal_mode = signalMode;
  }
  const excludeIndustries = enumList(raw.exclude_industries, 'exclude_industries', SCAN_INDUSTRIES, errors, false).sort();
  if (excludeIndustries.length) criteria.exclude_industries = excludeIndustries;
  const lists = {
    include_pages: stringList(raw.include_pages, 'include_pages', errors, normalizePageName, 200),
    exclude_pages: stringList(raw.exclude_pages, 'exclude_pages', errors, normalizePageName, 200),
    include_domains: stringList(raw.include_domains, 'include_domains', errors, normalizeDomain, 253),
    exclude_domains: stringList(raw.exclude_domains, 'exclude_domains', errors, normalizeDomain, 253),
  };
  for (const [k, v] of Object.entries(lists)) if (v.length) criteria[k] = v;
  const sortBy = enumOrDefault(raw.sort_by, 'sort_by', SCAN_SORT_FIELDS, 'duplicates', errors);
  const sortOrder = enumOrDefault(raw.sort_order, 'sort_order', SCAN_SORT_ORDERS, 'desc', errors);
  if (sortBy !== 'duplicates' || sortOrder !== 'desc') {
    criteria.sort_by = sortBy;
    criteria.sort_order = sortOrder;
  }

  const rangePairs = [
    ['min_duplicate', 'max_duplicate'], ['last_seen_age_days_min', 'last_seen_age_days_max'],
    ['ad_age_days_min', 'ad_age_days_max'], ['min_spend_usd', 'max_spend_usd'],
    ['min_reach', 'max_reach'], ['min_scaling', 'max_scaling'],
    ['min_score', 'max_score'], ['min_trending', 'max_trending'],
    ['page_ads_min', 'page_ads_max'], ['domain_ads_min', 'domain_ads_max'],
  ];
  for (const [lo, hi] of rangePairs) {
    if (criteria[lo] != null && criteria[hi] != null && criteria[lo] > criteria[hi]) {
      errors[hi] = hi + ' phải >= ' + lo;
    }
  }
  if (excludeIndustries.some((x) => criteria.industries.includes(x))) {
    errors.exclude_industries = 'không thể vừa chọn vừa loại trừ cùng một ngành';
  }
  if (lists.exclude_pages.some((x) => lists.include_pages.includes(x))) {
    errors.exclude_pages = 'không thể vừa chọn vừa loại trừ cùng một page';
  }
  if (lists.exclude_domains.some((x) => lists.include_domains.includes(x))) {
    errors.exclude_domains = 'không thể vừa chọn vừa loại trừ cùng một domain';
  }
  if (criteria.run_days_min != null && criteria.run_days_max != null
      && criteria.run_days_min > criteria.run_days_max) {
    errors.run_days_max = 'run_days_max phải >= run_days_min';
  }
  if (Object.keys(errors).length) bad(errors);
  return criteria;
}

function validateName(raw) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').trim().replace(/\s+/g, ' ') : '';
  if (!name || name.length > MAX_NAME_LEN) {
    bad({ name: `tên bộ quét 1..${MAX_NAME_LEN} ký tự` });
  }
  return name;
}

/** So criteria đã chuẩn hóa (thứ tự mảng đã ổn định theo đầu vào; so JSON là đủ cho version bump). */
function criteriaEqual(a, b) {
  const norm = (c) => JSON.stringify({
    ...c,
    countries: [...(c.countries || [])].sort(),
    industries: [...(c.industries || [])].sort(),
  });
  return norm(a) === norm(b);
}

module.exports = {
  validateCriteria, validateName, criteriaEqual, assertKnownKeys, CRITERIA_KEYS,
  normalizePageName, normalizeDomain,
};
