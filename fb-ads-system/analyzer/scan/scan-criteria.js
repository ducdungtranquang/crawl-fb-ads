'use strict';
/**
 * scan-criteria.js — Validate/chuẩn hóa criteria bộ quét (thuần, không I/O).
 * VM validate LẠI toàn bộ dù BFF đã validate: client không được tin.
 * Lỗi validate => ScanError 400 VALIDATION_ERROR kèm details.fields.
 */
const {
  SCAN_COUNTRIES, SCAN_INDUSTRIES, KEYWORD_MODES, SCAN_STATUSES, SCAN_DESTINATIONS,
  MAX_NAME_LEN, MAX_KEYWORD_LEN, ScanError,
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
  'min_spend_usd', 'min_reach', 'min_scaling', 'physical_only'];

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
    min_duplicate: raw.min_duplicate === undefined || raw.min_duplicate === null
      ? 3 : (intOrNull(raw.min_duplicate, 'min_duplicate', 1, 1000, errors) ?? 3),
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

module.exports = { validateCriteria, validateName, criteriaEqual, assertKnownKeys, CRITERIA_KEYS };
