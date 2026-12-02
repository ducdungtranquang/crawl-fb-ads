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
const MAX_CONTRIBUTORS = 20;
const SEEN_THRESHOLD_MS = 10 * 60 * 1000; // giống crawler: 10 phút mới tăng seen_count
const DETAIL_HISTORY_LIMIT = 200;         // giống crawler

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

function strOrNull(v, maxLen) {
  if (v == null) return null;
  const s = String(v);
  return maxLen && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sanitizeMediaList(list, maxItems) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, maxItems)) {
    if (typeof item === 'string') {
      out.push(item.slice(0, 2000));
    } else if (item && typeof item === 'object') {
      const clean = {};
      for (const k of ['original_image_url', 'url', 'image', 'src', 'video_url', 'video_preview_image_url']) {
        if (typeof item[k] === 'string') clean[k] = item[k].slice(0, 2000);
      }
      if (Object.keys(clean).length > 0) out.push(clean);
    }
  }
  return out;
}

/**
 * Sanitize 1 ad agent gửi lên → object đúng các field crawler trích xuất
 * (extractAds trong crawler-vn.js). Field lạ bị loại bỏ.
 * Trả null nếu ad không hợp lệ tối thiểu.
 */
function sanitizeAd(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const idRaw = raw.ad_archive_id;
  if (typeof idRaw !== 'string' && typeof idRaw !== 'number') return null;
  const adArchiveId = String(idRaw).trim();
  if (!/^\d{5,25}$/.test(adArchiveId)) return null;

  const snap = raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : {};
  const text = strOrNull(raw.text != null ? raw.text : (snap.body && snap.body.text), MAX_TEXT_LEN);
  const headline = strOrNull(raw.headline != null ? raw.headline : snap.title, 2000);
  const description = strOrNull(raw.description != null ? raw.description : snap.link_description, 4000);
  const cta = strOrNull(raw.cta != null ? raw.cta : snap.cta_text, 500);
  const link = strOrNull(raw.link != null ? raw.link : snap.link_url, 2000);
  const images = sanitizeMediaList(raw.images != null ? raw.images : snap.images, MAX_IMAGES);
  const videos = sanitizeMediaList(raw.videos != null ? raw.videos : snap.videos, MAX_VIDEOS);

  const startDate = Number(raw.start_date);
  const endDate = Number(raw.end_date);

  return {
    ad_archive_id: adArchiveId,
    collation_count: Number.isFinite(Number(raw.collation_count)) && Number(raw.collation_count) > 0
      ? Math.floor(Number(raw.collation_count)) : 1,
    page_id: strOrNull(raw.page_id, 100),
    page_name: strOrNull(raw.page_name, 500),
    snapshot: snap,
    text,
    headline,
    description,
    cta,
    link,
    images,
    videos,
    start_date: Number.isFinite(startDate) && startDate > 0 ? Math.floor(startDate) : null,
    end_date: Number.isFinite(endDate) && endDate > 0 ? Math.floor(endDate) : null,
    is_active: raw.is_active === true ? true : (raw.is_active === false ? false : null),
    platforms: Array.isArray(raw.platforms)
      ? raw.platforms.filter((p) => typeof p === 'string').slice(0, 10).map((p) => p.slice(0, 50))
      : [],
    normalized_text: normalizeText(text),
  };
}

/**
 * Validate 1 batch ingest { ads: [...] }.
 * Trả { ok, errors, ads } — ads đã sanitize (chỉ giữ ad hợp lệ).
 * Batch quá lớn / không phải mảng → ok=false (từ chối cả batch).
 * Ad lẻ lỗi → ghi vào errors nhưng vẫn nhận các ad còn lại.
 */
function validateIngestBatch(body) {
  const errors = [];
  const ads = body && Array.isArray(body.ads) ? body.ads : null;
  if (!ads) return { ok: false, errors: ['Body phải có field "ads" là mảng'], ads: [] };
  if (ads.length === 0) return { ok: false, errors: ['Batch rỗng'], ads: [] };
  if (ads.length > MAX_BATCH_ADS) {
    return { ok: false, errors: [`Batch vượt quá ${MAX_BATCH_ADS} quảng cáo`], ads: [] };
  }
  const valid = [];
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
    const clean = sanitizeAd(ad);
    if (!clean) {
      errors.push(`ads[${i}] thiếu ad_archive_id dạng số hợp lệ`);
      continue;
    }
    valid.push(clean);
  }
  return { ok: valid.length > 0, errors, ads: valid };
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
 * (newAdDoc trong saveAdAndDetailDirectly), cộng thêm:
 *   source: 'user_agent', contributors: [email], contributor_count.
 * thumbnail_r2/thumbnail_local để null lúc insert; thumbnail worker
 * điền sau (hoặc video URL tạm nếu ad không có ảnh — xem thumb-worker).
 */
function buildRawDoc(ad, { keyword = null, contributor = null, now = Date.now() } = {}) {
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
    contributors: contributor ? [contributor] : [],
    contributor_count: contributor ? 1 : 0,
  };
}

/**
 * Quyết định upsert cho 1 ad (logic thuần, không chạm DB):
 *  - existing == null → { action: 'insert', doc }
 *  - đã có → { action: 'update', update: { $set, $addToSet? } }
 *    theo đúng crawler: last_seen=now, seen_count tăng nếu cách lần
 *    trước >10 phút, collation_count cập nhật; cộng thêm contributor
 *    (tối đa MAX_CONTRIBUTORS) và keyword_mentions.
 * Trả kèm needsThumbnail: doc trùng mà chưa có thumbnail_r2 thật
 * (null hoặc đang là video URL tạm) thì worker nên thử lấy ảnh.
 */
function decideUpsert(existing, ad, { keyword = null, contributor = null, now = Date.now() } = {}) {
  if (!existing) {
    return { action: 'insert', doc: buildRawDoc(ad, { keyword, contributor, now }), needsThumbnail: true };
  }
  const shouldIncrease = now - (existing.last_seen || 0) > SEEN_THRESHOLD_MS;
  const newCount = shouldIncrease ? (existing.seen_count || 0) + 1 : existing.seen_count;

  const set = {
    last_seen: now,
    seen_count: newCount,
    collation_count: ad.collation_count || 1,
  };
  const addToSet = {};
  if (keyword) addToSet.keyword_mentions = keyword;

  const contributors = Array.isArray(existing.contributors) ? existing.contributors : [];
  if (contributor && !contributors.includes(contributor) && contributors.length < MAX_CONTRIBUTORS) {
    addToSet.contributors = contributor;
    set.contributor_count = contributors.length + 1;
  }

  const update = { $set: set };
  if (Object.keys(addToSet).length > 0) update.$addToSet = addToSet;

  const thumb = existing.thumbnail_r2;
  const needsThumbnail = !thumb || /\.(mp4|mov|webm)(\?|$)/i.test(String(thumb));
  return { action: 'update', update, needsThumbnail };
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
    const u = img.original_image_url || img.url || img.image || img.src;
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
    const u = v.video_url || v.url || v.src;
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
  MAX_CONTRIBUTORS,
  SEEN_THRESHOLD_MS,
  DETAIL_HISTORY_LIMIT,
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
