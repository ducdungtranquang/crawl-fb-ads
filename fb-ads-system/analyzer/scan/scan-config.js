'use strict';
/**
 * scan-config.js — Hằng số duy nhất của "Bộ quét ads 1 nút bấm".
 * Đổi giới hạn theo gói thì sửa ĐÚNG file này (routes/worker/test đều đọc ở đây).
 */

// Tên field ĐÚNG CONTRACT.md §6.4/§7. candidate_cap gắn khi trả API (publicLimits).
const SCAN_LIMITS = {
  free: { sets: 1, manual_runs_per_day: 5, keywords_per_set: 5, exclude_keywords_per_set: 10, results_per_run: 20, telegram_messages_per_day: 0, telegram_enabled: false, scheduled: false },
  unlimited: { sets: 5, manual_runs_per_day: 50, keywords_per_set: 10, exclude_keywords_per_set: 20, results_per_run: 50, telegram_messages_per_day: 5, telegram_enabled: true, scheduled: true },
  ultra: { sets: 20, manual_runs_per_day: 200, keywords_per_set: 20, exclude_keywords_per_set: 30, results_per_run: 100, telegram_messages_per_day: 10, telegram_enabled: true, scheduled: true },
};

// Trần ứng viên ES xét trong 1 lần quét. Chạm trần mà còn ứng viên => truncated=true.
const SCAN_CANDIDATE_CAP = 1000;
const SCAN_BATCH_SIZE = 200;
// Nới lỏng 24/12/2026 (Bryan duyệt): bộ MỚI / criteria thiếu min_duplicate
// mặc định 1 (= không yêu cầu nhân bản). Bộ cũ đã lưu min_duplicate tường
// minh trong JSONB nên không bị đổi ngầm.
const DEFAULT_MIN_DUPLICATE = 1;
// duplicate = số bản sao cùng Page + creative (duplicate_group_key), đếm lại
// trong kho lúc quét; không phải số lần crawl thấy ad.
const DUPLICATE_SEMANTICS = 'same_page_creative_copies';
// Keyword: đúng cụm trước; 0 kết quả trong tập đã lọc mới nới near-phrase
// slop 2 cùng field, không dấu. Không OR token rời.
const NEAR_PHRASE_SLOP = 2;
// Dữ liệu cũ hơn 48 giờ: neo cửa sổ seen/active vào data_as_of (last_seen
// mới nhất trong kho) thay vì now thật, và báo stale rõ ràng.
const STALE_ANCHOR_AFTER_MS = 48 * 3600 * 1000;
// Trần thời gian cứng mọi khâu (trước đây Supabase/Mongo/aggregate không trần
// riêng nên bộ rộng treo 10-15 phút rồi INTERNAL_ERROR, run kẹt running).
const SCAN_OVERALL_TIMEOUT_MS = 30000;
const SCAN_ES_TIMEOUT_MS = 8000;
const SCAN_MONGO_TIMEOUT_MS = 8000;
const SCAN_SUPABASE_TIMEOUT_MS = 10000;
const SCAN_PROBE_TIMEOUT_MS = 5000;
const SCAN_TIMEZONE = 'Asia/Ho_Chi_Minh';

const SCAN_COUNTRIES = ['VN', 'TH', 'LA', 'KH', 'ID', 'OTHER'];
// 16 giá trị industry thật của analyzer/searchApi (INDUSTRIES searchApi.js).
// LƯU Ý: FE hiện liệt kê 14 (thiếu toys/plants) — BE nhận đủ 16, meta trả đủ 16.
const SCAN_INDUSTRIES = [
  'beauty_health', 'electronics', 'fashion', 'home_living', 'food_beverage',
  'toys', 'plants', 'real_estate', 'finance', 'education', 'automotive',
  'pets', 'travel', 'entertainment', 'gambling', 'other',
];
// Ngành bị loại khi physical_only=true, TRỪ KHI user chọn chính ngành đó.
const PHYSICAL_EXCLUDED_INDUSTRIES = ['education', 'travel', 'finance', 'real_estate', 'entertainment', 'gambling'];

const KEYWORD_MODES = ['any', 'all'];
const SCAN_STATUSES = ['active', 'paused', 'all'];
const SCAN_DESTINATIONS = ['messenger', 'landing', 'unknown', 'all'];
// Bo loc nang cao 16/12/2026. Chi field analyzer ghi that va ES schema v2 da
// co (tru media/page-domain counts/destination: post-verify Mongo trong tran
// ung vien hien co). Khong them FULL/index.
const SCAN_MEDIA_TYPES = ['all', 'image', 'video'];
const SCAN_SPEND_TIERS = ['LOW', 'MEDIUM', 'HIGH', 'VERY HIGH'];
const SCAN_SIGNALS = ['new', 'weekly_winner', 'ready_to_scale'];
const SCAN_SIGNAL_MODES = ['any', 'all'];
const SCAN_SORT_FIELDS = ['duplicates', 'spend', 'reach', 'score', 'trending', 'scaling', 'last_seen', 'start_date', 'run_days'];
const SCAN_SORT_ORDERS = ['desc', 'asc'];
const MAX_PAGE_DOMAIN_ITEMS = 20;
const TEXT_FIELDS = ['text', 'headline', 'description']; // KHÔNG page_name

const MAX_NAME_LEN = 120;
const MAX_KEYWORD_LEN = 100; // CONTRACT §6.1
const MAX_IDEMPOTENCY_KEY_LEN = 128;

const LANDING_CACHE_TTL_MS = 24 * 3600 * 1000;
const DIGEST_MAX_ITEMS = 10; // 1 tin digest/bộ/lần chạy, liệt kê tối đa 10, còn lại xem trong tool

function limitsForPlan(plan) {
  return SCAN_LIMITS[plan] || SCAN_LIMITS.free;
}

/** Object limits trả API đúng CONTRACT §6.4 (không lộ field nội bộ scheduled). */
function publicLimits(plan) {
  const l = limitsForPlan(plan);
  return {
    sets: l.sets, manual_runs_per_day: l.manual_runs_per_day,
    keywords_per_set: l.keywords_per_set, exclude_keywords_per_set: l.exclude_keywords_per_set,
    results_per_run: l.results_per_run, telegram_messages_per_day: l.telegram_messages_per_day,
    telegram_enabled: l.telegram_enabled, candidate_cap: SCAN_CANDIDATE_CAP,
  };
}

/** Ngày quota theo Asia/Ho_Chi_Minh, dạng YYYY-MM-DD. */
function quotaDate(nowMs = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SCAN_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(nowMs));
}

class ScanError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

module.exports = {
  SCAN_LIMITS, SCAN_CANDIDATE_CAP, SCAN_BATCH_SIZE, SCAN_TIMEZONE,
  DEFAULT_MIN_DUPLICATE, DUPLICATE_SEMANTICS, NEAR_PHRASE_SLOP,
  STALE_ANCHOR_AFTER_MS, SCAN_OVERALL_TIMEOUT_MS, SCAN_ES_TIMEOUT_MS,
  SCAN_MONGO_TIMEOUT_MS, SCAN_SUPABASE_TIMEOUT_MS, SCAN_PROBE_TIMEOUT_MS,
  SCAN_COUNTRIES, SCAN_INDUSTRIES, PHYSICAL_EXCLUDED_INDUSTRIES,
  KEYWORD_MODES, SCAN_STATUSES, SCAN_DESTINATIONS, TEXT_FIELDS,
  SCAN_MEDIA_TYPES, SCAN_SPEND_TIERS, SCAN_SIGNALS, SCAN_SIGNAL_MODES,
  SCAN_SORT_FIELDS, SCAN_SORT_ORDERS, MAX_PAGE_DOMAIN_ITEMS,
  MAX_NAME_LEN, MAX_KEYWORD_LEN, MAX_IDEMPOTENCY_KEY_LEN,
  LANDING_CACHE_TTL_MS, DIGEST_MAX_ITEMS,
  limitsForPlan, publicLimits, quotaDate, ScanError,
};
