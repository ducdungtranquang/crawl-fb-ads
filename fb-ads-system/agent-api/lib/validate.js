'use strict';

/**
 * validate.js — logic thuần phía server cho agent-api:
 *  - validate + sanitize batch ad agent gửi lên
 *  - dựng raw doc ĐÚNG shape crawler ghi vào fb_ads.ads
 *    (theo saveAdAndDetailDirectly trong crawler-vn.js của Bryan)
 *  - quyết định upsert (insert mới / cập nhật doc trùng)
 *  - hash token, áp cap theo ngày
 * Không require express/mongodb → unit-test được.
 */

const crypto = require('crypto');

const MAX_BATCH_ADS = 100;            // agent gửi batch 100
const MAX_AD_JSON_BYTES = 64 * 1024;  // 1 ad tối đa ~64KB JSON
const MAX_TEXT_LEN = 10000;
const MAX_IMAGES = 20;
const MAX_VIDEOS = 10;
const DETAIL_HISTORY_LIMIT = 200;         // giống crawler
const MAX_COLLATION_COUNT = 100;          // trần mặc định cho ad user gửi (có thể đổi)
const MIN_AD_DATE_SEC = Date.UTC(2015, 0, 1) / 1000; // start/end_date sớm nhất chấp nhận
const MAX_URL_LEN = 2000;
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // agent token sống 30 ngày (mặc định, có thể đổi)
// Enum platform CHỈ gồm giá trị đã thấy trong payload/fixture thật của app
// và crawler (publisher_platform: ['FACEBOOK', 'INSTAGRAM']). Giá trị lạ
// bị bỏ field, không reject cả ad; có bằng chứng payload mới thì bổ sung.
const ALLOWED_PLATFORMS = ['FACEBOOK', 'INSTAGRAM'];
// Host media Meta đã verify từ code/fixture crawler thật trong workspace:
// scontent.*.fna.fbcdn.net, video.*.fna.fbcdn.net, scontent.fbcdn.net,
// video.fbcdn.net. KHÔNG có bằng chứng fbsbx.com trong payload/code đã
// kiểm nên không đưa vào allowlist.
const MEDIA_HOST_SUFFIX = 'fbcdn.net';
const MEDIA_URL_KEYS = [
  'original_image_url', 'resized_image_url', 'watermarked_resized_image_url',
  'url', 'image', 'src',
  'video_url', 'video_hd_url', 'video_sd_url', 'video_preview_image_url',
];

function normalizeText(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function extractDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** Chỉ nhận string thật; sai kiểu → null (không ép object/number thành chuỗi). */
function strOrNull(v, maxLen) {
  if (typeof v !== 'string' || v.length === 0) return null;
  return maxLen && v.length > maxLen ? v.slice(0, maxLen) : v;
}

/** String hợp lệ đầu tiên trong các ứng viên (field top-level rồi snapshot). */
function pickString(maxLen, ...candidates) {
  for (const c of candidates) {
    const s = strOrNull(c, maxLen);
    if (s != null) return s;
  }
  return null;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * URL media Meta hợp lệ: https, không credential, cổng mặc định/443,
 * host là fbcdn.net hoặc subdomain của nó. Trả URL đã parse (href)
 * hoặc null. Dùng cả lúc ingest lẫn trong thumbnail worker (kể cả
 * từng bước redirect) để server không bao giờ fetch URL tùy ý.
 */
function sanitizeMediaUrl(v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_URL_LEN) return null;
  let u;
  try { u = new URL(v.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  const host = u.hostname.toLowerCase();
  if (host !== MEDIA_HOST_SUFFIX && !host.endsWith('.' + MEDIA_HOST_SUFFIX)) return null;
  return u.href;
}

/** Landing link: chỉ http/https parse được, có host, không credential. Sai → null. */
function sanitizeLink(v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_URL_LEN) return null;
  let u;
  try { u = new URL(v.trim()); } catch { return null; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null;
  if (u.username || u.password) return null;
  return u.href;
}

/** ID dạng số: string chữ số không 0 ở đầu; number chỉ khi safe integer. */
function sanitizeNumericId(v, re) {
  let s = null;
  if (typeof v === 'string') s = v.trim();
  else if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) s = String(v);
  return s && re.test(s) ? s : null;
}

/**
 * Epoch giây trong [2015-01-01, giờ server + 1 ngày]. Ngoài khoảng,
 * sai kiểu hoặc không hữu hạn → null (bỏ field nhất quán, không reject ad).
 */
function sanitizeEpochSec(v, now) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const sec = Math.floor(v);
  const max = Math.floor(now / 1000) + 24 * 3600;
  return sec >= MIN_AD_DATE_SEC && sec <= max ? sec : null;
}

function sanitizeMediaList(list, maxItems) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, maxItems)) {
    if (typeof item === 'string') {
      const u = sanitizeMediaUrl(item);
      if (u) out.push(u);
    } else if (isPlainObject(item)) {
      const clean = {};
      for (const k of MEDIA_URL_KEYS) {
        const u = sanitizeMediaUrl(item[k]);
        if (u) clean[k] = u;
      }
      if (Object.keys(clean).length > 0) out.push(clean);
    }
  }
  return out;
}

/**
 * Sanitize 1 ad agent gửi lên → object allowlist đúng các field crawler
 * trích xuất. Dữ liệu client là KHÔNG tin cậy:
 *  - ID string số không 0 ở đầu (number chỉ safe integer);
 *  - bắt buộc page_name hoặc page_id số, và ít nhất text/headline/media;
 *  - sai kiểu thì bỏ field (không ép kiểu), collation kẹp 1..100,
 *    start/end epoch giây 2015..now+1 ngày (end < start → bỏ end),
 *    link http/https, media https host Meta allowlist, platform enum;
 *  - snapshot thô của client KHÔNG được lưu: snapshot tối thiểu được
 *    dựng lại từ field đã validate (đủ các field FE đang đọc:
 *    body.text, title, link_description, cta_text, link_url, page_name,
 *    page_profile_picture_url, images, videos).
 * Trả null nếu ad không đạt tối thiểu.
 */
function sanitizeAd(raw, now = Date.now()) {
  if (!isPlainObject(raw)) return null;
  const adArchiveId = sanitizeNumericId(raw.ad_archive_id, /^[1-9]\d{4,24}$/);
  if (!adArchiveId) return null;

  const snap = isPlainObject(raw.snapshot) ? raw.snapshot : {};
  const snapBody = isPlainObject(snap.body) ? snap.body : {};
  const text = pickString(MAX_TEXT_LEN, raw.text, snapBody.text);
  const headline = pickString(2000, raw.headline, snap.title);
  const description = pickString(4000, raw.description, snap.link_description);
  const cta = pickString(500, raw.cta, snap.cta_text);
  const link = sanitizeLink(raw.link) || sanitizeLink(snap.link_url);
  const images = sanitizeMediaList(Array.isArray(raw.images) ? raw.images : snap.images, MAX_IMAGES);
  const videos = sanitizeMediaList(Array.isArray(raw.videos) ? raw.videos : snap.videos, MAX_VIDEOS);
  const pageId = sanitizeNumericId(raw.page_id, /^[1-9]\d{0,24}$/);
  const pageName = pickString(500, raw.page_name, snap.page_name);
  const pageProfilePictureUrl = sanitizeMediaUrl(snap.page_profile_picture_url);

  const hasPage = Boolean(pageId || (pageName && pageName.trim()));
  const hasContent = Boolean(
    (text && text.trim()) || (headline && headline.trim()) || images.length > 0 || videos.length > 0,
  );
  if (!hasPage || !hasContent) return null;

  const startDate = sanitizeEpochSec(raw.start_date, now);
  let endDate = sanitizeEpochSec(raw.end_date, now);
  if (startDate != null && endDate != null && endDate < startDate) endDate = null;

  const collationRaw = typeof raw.collation_count === 'number' && Number.isFinite(raw.collation_count)
    ? Math.floor(raw.collation_count) : 1;
  const platforms = [];
  if (Array.isArray(raw.platforms)) {
    for (const p of raw.platforms) {
      if (typeof p !== 'string') continue;
      const norm = p.trim().toUpperCase();
      if (ALLOWED_PLATFORMS.includes(norm) && !platforms.includes(norm)) platforms.push(norm);
    }
  }

  return {
    ad_archive_id: adArchiveId,
    collation_count: Math.min(MAX_COLLATION_COUNT, Math.max(1, collationRaw)),
    page_id: pageId,
    page_name: pageName,
    snapshot: {
      body: { text },
      title: headline,
      link_description: description,
      cta_text: cta,
      link_url: link,
      page_name: pageName,
      page_id: pageId,
      page_profile_picture_url: pageProfilePictureUrl,
      images,
      videos,
    },
    text,
    headline,
    description,
    cta,
    link,
    images,
    videos,
    start_date: startDate,
    end_date: endDate,
    is_active: raw.is_active === true ? true : (raw.is_active === false ? false : null),
    platforms,
    normalized_text: normalizeText(text),
  };
}

/**
 * Validate 1 batch ingest { ads: [...] }.
 * Trả { ok, errors, ads } — ads đã sanitize (chỉ giữ ad hợp lệ).
 * Batch quá lớn / không phải mảng → ok=false (từ chối cả batch).
 * Ad lẻ lỗi → ghi vào errors nhưng vẫn nhận các ad còn lại.
 */
function validateIngestBatch(body, now = Date.now()) {
  const errors = [];
  const ads = body && Array.isArray(body.ads) ? body.ads : null;
  if (!ads) return { ok: false, errors: ['Body phải có field "ads" là mảng'], ads: [] };
  if (ads.length === 0) return { ok: false, errors: ['Batch rỗng'], ads: [] };
  if (ads.length > MAX_BATCH_ADS) {
    return { ok: false, errors: [`Batch vượt quá ${MAX_BATCH_ADS} quảng cáo`], ads: [] };
  }
  const valid = [];
  const indices = []; // vị trí gốc của từng ad hợp lệ (để tính phần batch đã tiêu thụ)
  for (let i = 0; i < ads.length; i++) {
    const ad = ads[i];
    try {
      if (JSON.stringify(ad).length > MAX_AD_JSON_BYTES) {
        errors.push(`ads[${i}] vượt quá giới hạn kích thước`);
        continue;
      }
    } catch {
      errors.push(`ads[${i}] không serialize được`);
      continue;
    }
    const clean = sanitizeAd(ad, now);
    if (!clean) {
      errors.push(`ads[${i}] không hợp lệ (id/page/nội dung tối thiểu)`);
      continue;
    }
    valid.push(clean);
    indices.push(i);
  }
  return { ok: valid.length > 0, errors, ads: valid, indices, total: ads.length };
}

/* ---------- Dựng raw doc đúng shape crawler (saveAdAndDetailDirectly) ---------- */

function stableMediaSignature(media = []) {
  return (media || []).map((item) => {
    if (!item) return '';
    if (typeof item === 'string') return item;
    return item.original_image_url || item.url || item.image || item.src || JSON.stringify(item);
  }).join('|');
}

function buildDetailSignature(ad) {
  return JSON.stringify({
    text: ad.text || '',
    headline: ad.headline || '',
    description: ad.description || '',
    cta: ad.cta || '',
    link: ad.link || '',
    images: stableMediaSignature(ad.images || []),
    videos: stableMediaSignature(ad.videos || []),
    page_name: ad.page_name || '',
    normalized_text: normalizeText(ad.text || ''),
  });
}

function buildDetailEntry(ad, keyword, now) {
  return {
    t: now,
    keyword: keyword || null,
    country: 'ALL', // giống crawler: detail country luôn 'ALL', analyzer tự suy luận
    page_name: ad.page_name || null,
    page_id: ad.page_id || null,
    text: ad.text || null,
    headline: ad.headline || null,
    description: ad.description || null,
    cta: ad.cta || null,
    link: ad.link || null,
    domain: extractDomain(ad.link),
    images: ad.images || [],
    videos: ad.videos || [],
    start_date: ad.start_date || null,
    end_date: ad.end_date || null,
    is_active: ad.is_active != null ? ad.is_active : null,
    collation_count: ad.collation_count || 1,
    normalized_text: normalizeText(ad.text || ''),
    signature: buildDetailSignature(ad),
    transparency: null,
  };
}

/**
 * Dựng doc mới cho fb_ads.ads — sao chép đúng cấu trúc crawler ghi
 * (newAdDoc trong saveAdAndDetailDirectly), cộng thêm source: 'user_agent'.
 * KHÔNG ghi email user vào ads (analyzer spread raw doc sang analyzed và
 * detail trả nguyên doc); audit theo user đã có ở agent_jobs/agent_usage.
 * thumbnail_r2/thumbnail_local để null lúc insert; thumbnail worker
 * điền sau (hoặc video URL tạm nếu ad không có ảnh — xem thumb-worker).
 */
function buildRawDoc(ad, { keyword = null, now = Date.now() } = {}) {
  const domain = extractDomain(ad.link);
  const detailEntry = buildDetailEntry({ ...ad, domain }, keyword, now);
  return {
    ...ad,
    domain,
    thumbnail_local: null,
    thumbnail_r2: null,
    first_seen: now,
    last_seen: now,
    seen_count: 1,
    growth_history: [{ t: now, c: 1 }],
    detail_history: [detailEntry],
    keyword_mentions: keyword ? [keyword] : [],
    keyword_history: keyword ? [{ t: now, keyword }] : [],
    domain_history: domain ? [{ t: now, domain }] : [],
    cta_history: ad.cta ? [{ t: now, cta: ad.cta }] : [],
    headline_history: ad.headline ? [{ t: now, headline: ad.headline }] : [],
    media_change_history: [],
    text_change_count: 0,
    headline_change_count: 0,
    domain_change_count: 0,
    cta_change_count: 0,
    creative_change_count: 0,
    last_detail_seen_at: now,
    last_detail_signature: detailEntry.signature,
    last_keyword: keyword,
    current_creative_signature: buildDetailSignature(ad),
    source: 'user_agent',
  };
}

/**
 * Quyết định upsert cho 1 ad (logic thuần, không chạm DB):
 *  - existing == null → { action: 'insert', doc, needsThumbnail: true }
 *  - đã có → CHỈ { $max: { last_seen: now } } bằng giờ server (ms).
 *    User không sửa được nội dung, collation_count, seen_count,
 *    keyword_mentions, contributors hay thumbnail của ad cũ; không có
 *    delete/$unset/replace. $max nên last_seen không bao giờ lùi.
 *    needsThumbnail luôn false cho ad cũ.
 */
function decideUpsert(existing, ad, { keyword = null, now = Date.now() } = {}) {
  if (!existing) {
    return { action: 'insert', doc: buildRawDoc(ad, { keyword, now }), needsThumbnail: true };
  }
  return { action: 'update', update: { $max: { last_seen: now } }, needsThumbnail: false };
}

/* ---------- Token + cap ---------- */

const PLAN_KEYS = ['plan', 'plan_name', 'subscription_plan', 'tier', 'package'];
const PROFILE_MAX_BYTES = 4096;
const PROFILE_STRING_MAX = 256;

/**
 * Tìm tên gói trong profile Supabase (best-effort): quét các key
 * plan/plan_name/subscription_plan/tier/package (không phân biệt
 * hoa thường). Trả chuỗi đã trim hoặc null.
 */
function extractPlan(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const byLowerKey = {};
  for (const [k, v] of Object.entries(profile)) byLowerKey[k.toLowerCase()] = v;
  for (const key of PLAN_KEYS) {
    const v = byLowerKey[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * Tên biến env cap theo gói: 'unlimited' → AGENT_CAP_UNLIMITED,
 * 'Không Giới Hạn' → AGENT_CAP_KHONG_GIOI_HAN (bỏ dấu, viết hoa,
 * ký tự lạ → '_'). Plan rỗng → null.
 */
function planEnvKey(plan) {
  if (!plan) return null;
  const norm = String(plan)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd').replace(/\u0110/g, 'D')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return norm ? `AGENT_CAP_${norm}` : null;
}

/**
 * Cap ad/ngày cho 1 user theo gói trong profile:
 *  - profile có plan + env AGENT_CAP_<PLAN> đặt số > 0 → dùng số đó
 *  - env = 0 hoặc âm (vd -1) → Infinity (không giới hạn)
 *  - không có plan / env chưa đặt / env không phải số → defaultCap
 */
function resolveDailyCap(profile, env = {}, defaultCap = 5000) {
  const key = planEnvKey(extractPlan(profile));
  if (!key) return defaultCap;
  const raw = env ? env[key] : undefined;
  if (raw == null || raw === '') return defaultCap;
  const n = Number(raw);
  if (!Number.isFinite(n)) return defaultCap;
  if (n <= 0) return Infinity;
  return Math.floor(n);
}

/**
 * Rút gọn profile Supabase trước khi lưu vào agent_tokens:
 * chỉ giữ field nguyên thủy (string cắt 256 ký tự), bỏ object/array
 * lồng nhau, và dừng thêm field khi JSON vượt maxBytes.
 * Trả null nếu profile không phải object.
 */
function capProfile(profile, maxBytes = PROFILE_MAX_BYTES) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return null;
  const out = {};
  for (const [k, v] of Object.entries(profile)) {
    let val;
    if (typeof v === 'string') val = v.slice(0, PROFILE_STRING_MAX);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) val = v;
    else continue; // bỏ object/array lồng nhau
    out[k] = val;
    if (JSON.stringify(out).length > maxBytes) {
      delete out[k];
      break;
    }
  }
  return out;
}

/** Hash token để lưu DB (không bao giờ lưu token gốc). */
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Cấp token agent mới (trả token gốc 1 lần cho client + hash để lưu). */
function issueToken() {
  const token = crypto.randomBytes(32).toString('hex');
  return { token, tokenHash: hashToken(token) };
}

/**
 * Token còn hiệu lực? Hết hạn theo expires_at; token legacy chưa có
 * expires_at thì hạn = created_at + 30 ngày. Có revoked_at → từ chối.
 * Thiếu cả expires_at lẫn created_at hợp lệ → từ chối (fail-closed).
 */
function isTokenValid(doc, now = Date.now()) {
  if (!doc || doc.revoked_at) return false;
  const expires = typeof doc.expires_at === 'number' && Number.isFinite(doc.expires_at)
    ? doc.expires_at
    : (typeof doc.created_at === 'number' && Number.isFinite(doc.created_at)
      ? doc.created_at + TOKEN_TTL_MS : null);
  return expires != null && now < expires;
}

/** Ngày theo giờ VN (UTC+7) dạng YYYY-MM-DD — khóa đếm cap theo ngày. */
function dayKeyVN(now = Date.now()) {
  return new Date(now + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Áp cap theo ngày: usedToday đã dùng, cap trần, batchLen số ad sắp nhận.
 * Trả { accepted, remaining, capped }:
 *  - còn quota ≥ batch → nhận hết
 *  - còn quota một phần → nhận đúng phần còn lại (truncated)
 *  - hết quota → accepted 0, capped true (server trả 429)
 */
function applyDailyCap(usedToday, cap, batchLen) {
  const used = Math.max(0, Math.floor(Number(usedToday) || 0));
  const limit = Math.max(0, Math.floor(Number(cap) || 0));
  const len = Math.max(0, Math.floor(Number(batchLen) || 0));
  const remaining = Math.max(0, limit - used);
  const accepted = Math.min(len, remaining);
  return { accepted, remaining: remaining - accepted, capped: accepted === 0 && len > 0, truncated: accepted < len };
}

/** URL ảnh đầu tiên của ad (cho thumbnail worker). */
function firstImageUrl(ad) {
  const imgs = (ad && ad.images) || [];
  for (const img of imgs) {
    if (!img) continue;
    if (typeof img === 'string') return img;
    const u = img.original_image_url || img.resized_image_url || img.url || img.image || img.src;
    if (u) return u;
  }
  return null;
}

/** URL video của ad (fallback thumbnail tạm như crawler). */
function videoUrlForAd(ad) {
  const vids = (ad && ad.videos) || [];
  for (const v of vids) {
    if (!v) continue;
    if (typeof v === 'string') return v;
    const u = v.video_url || v.video_hd_url || v.video_sd_url || v.url || v.src;
    if (u) return u;
  }
  return null;
}

/** URL ảnh preview của video (poster JPG) nếu có. */
function videoPreviewUrlForAd(ad) {
  const vids = (ad && ad.videos) || [];
  for (const v of vids) {
    if (v && typeof v === 'object' && v.video_preview_image_url) return v.video_preview_image_url;
  }
  return null;
}

module.exports = {
  MAX_BATCH_ADS,
  MAX_AD_JSON_BYTES,
  DETAIL_HISTORY_LIMIT,
  MAX_COLLATION_COUNT,
  MIN_AD_DATE_SEC,
  TOKEN_TTL_MS,
  ALLOWED_PLATFORMS,
  sanitizeMediaUrl,
  sanitizeLink,
  normalizeText,
  extractDomain,
  sanitizeAd,
  validateIngestBatch,
  buildDetailSignature,
  buildDetailEntry,
  buildRawDoc,
  decideUpsert,
  hashToken,
  issueToken,
  isTokenValid,
  dayKeyVN,
  applyDailyCap,
  PLAN_KEYS,
  PROFILE_MAX_BYTES,
  extractPlan,
  planEnvKey,
  resolveDailyCap,
  capProfile,
  firstImageUrl,
  videoUrlForAd,
  videoPreviewUrlForAd,
};
