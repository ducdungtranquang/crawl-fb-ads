const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { Client } = require('@elastic/elasticsearch');
const { resolvePresetAnchor, anchorMetadata, computeDatasetAnchorMs } = require('./preset-anchor');

const app = express();

const PORT = process.env.API_PORT || 5002;
const INTERNAL_SECRET_HEADER = 'x-fb-internal-token';
const INTERNAL_SECRET_VALUE = process.env.INTERNAL_API_TOKEN || 'fb-analyzer-secret-2026';

/**
 * Middleware kiểm tra Header đặc biệt
 */
function checkSpecialHeader(req, res, next) {
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }

    const token = req.headers[INTERNAL_SECRET_HEADER];
    if (!token || token !== INTERNAL_SECRET_VALUE) {
        return res.status(403).json({
            success: false,
            message: 'Forbidden: Invalid or missing internal system sign.'
        });
    }
    next();
}

// ===== MINEA-STYLE FILTER PRESETS =====
// Các preset dùng field do analyzer tính sẵn (duration_days, duplicates_count,
// scaling_score, trending_score, filter_signals). Mọi ngưỡng đều chỉnh được
// qua query param — xem FILTER_DEFAULTS. Ngưỡng mặc định phải khớp
// PRESET_THRESHOLDS trong analyzer.js (nơi tính sẵn cờ filter_signals.*).
const FILTER_DEFAULTS = {
    new_max_days: 5,            // Ads mới lên: chạy <= 5 ngày (du di 3–5 ngày)
    scale_min_days: 3,          // Ready to Scale: chạy 3-7 ngày (giai đoạn trước winner)
    scale_max_days: 7,
    scale_min_duplicates: 2,    // ... + creative đã bị duplicate (đang nhân bản)
    scale_min_scaling_score: 0, // 0 = không ràng buộc scaling_score (chỉ sort theo nó)
    winner_min_days: 7,         // Weekly Winner: chạy 7-14 ngày không tắt (nới cửa sổ từ 7-9; FE hiện vẫn ép 9)
    winner_max_days: 14,        // 14 = nới từ 9, khớp PRESET_THRESHOLDS analyzer.js; FE hiện vẫn ép 9 nên cần đổi FE để có hiệu lực trên web; 0 = không giới hạn trên
    winner_min_duplicates: 2,   // ... + có duplicate (duplicates_count tính cả chính ad)
    winner_min_score: 12,       // ... + (score cao HOẶC trending cao) — nới từ 15/6
    winner_min_trending: 5,
    winner_max_seen_age_days: 14, // ... + còn thấy trong 14 ngày qua (nới từ 7; 0 = không ràng buộc)
};

// ===== DANH MỤC NGÀNH NGHỀ =====
// value: mã chuẩn trong field `industry` do analyzer ghi (xem
// INDUSTRY_CATEGORIES trong analyzer.js). PHẢI KHỚP value hai bên — đổi ở
// đây thì đổi cả bên analyzer. FE map trực tiếp theo `value`, hiển thị theo
// `label`. Chỉ ad nào được analyzer bản mới (có phân loại ngành) chạy qua mới
// có field `industry`; ad cũ chưa có field sẽ không lọt khi lọc theo ngành.
const INDUSTRIES = [
    { value: 'beauty_health', label: 'Làm đẹp & Sức khỏe' },
    { value: 'electronics', label: 'Điện tử & Công nghệ' },
    { value: 'fashion', label: 'Thời trang' },
    { value: 'home_living', label: 'Nhà cửa & Đời sống' },
    { value: 'food_beverage', label: 'Ẩm thực & Đồ uống' },
    { value: 'toys', label: 'Đồ chơi' },
    { value: 'plants', label: 'Hạt giống & Cây giống' },
    { value: 'real_estate', label: 'Bất động sản' },
    { value: 'finance', label: 'Tài chính & Đầu tư' },
    { value: 'education', label: 'Giáo dục & Khóa học' },
    { value: 'automotive', label: 'Ô tô & Xe cộ' },
    { value: 'pets', label: 'Thú cưng' },
    { value: 'travel', label: 'Du lịch & Nghỉ dưỡng' },
    { value: 'entertainment', label: 'Giải trí & Game' },
    { value: 'gambling', label: 'Cá cược & Casino' },
    { value: 'other', label: 'Khác' },
];
const INDUSTRY_VALUES = new Set(INDUSTRIES.map(i => i.value));

// ===== CHUẨN HÓA THAM SỐ ĐẦU VÀO (FIX 2026-11-03) =====
// Test UI 03/11 cho thấy nhiều bộ lọc đứng một mình trả 0 dù dữ liệu có:
// nguyên nhân ở searchApi gồm (1) FE gửi tên/giá trị tham số khác với tên
// searchApi đang đọc, (2) field mới (countries_lower, page_name_lower,
// industry, creative_rank, is_active) chưa có trên doc cũ nên điều kiện
// equality trả rỗng, (3) field is_active analyzer chưa từng ghi. Bản này
// chấp nhận alias + nhãn tiếng Việt + giá trị thay thế, và fallback về
// field gốc khi field mới chưa có (xem schema probe trong handler).
// Mọi điều kiện fallback đều chậm hơn đường nhanh, nhưng TRẢ ĐÚNG kết
// quả; sau khi migration/analyzer chạy xong, probe sẽ tự chuyển sang
// đường nhanh có index. Không thay đổi ngữ nghĩa của đường nhanh.

function normKey(s) {
    return stripViDiacritics(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Mã quốc gia từ tên nước FE có thể gửi (vd "Việt Nam", "Hoa Kỳ").
const COUNTRY_NAME_MAP = {
    'viet nam': 'vn', vietnam: 'vn', 'vn': 'vn',
    'hoa ky': 'us', 'united states': 'us', usa: 'us', 'us': 'us', 'my': 'us',
    'nhat ban': 'jp', japan: 'jp', 'jp': 'jp',
    'thai lan': 'th', thailand: 'th', 'th': 'th',
    'campuchia': 'kh', cambodia: 'kh', 'kh': 'kh',
    'lao': 'la', laos: 'la', 'la': 'la',
    'philippines': 'ph', 'phi lip pin': 'ph', 'ph': 'ph',
    'malaysia': 'my', 'ma lai xi a': 'my',
    'indonesia': 'id', 'indo': 'id', 'in do ne xi a': 'id', 'id': 'id',
    'singapore': 'sg', 'xin ga po': 'sg', 'sg': 'sg',
    'han quoc': 'kr', 'korea': 'kr', 'south korea': 'kr', 'kr': 'kr',
    'anh': 'gb', 'united kingdom': 'gb', 'uk': 'gb', 'gb': 'gb',
    'duc': 'de', germany: 'de', 'de': 'de',
    'phap': 'fr', france: 'fr', 'fr': 'fr',
    'canada': 'ca', 'ca': 'ca',
    'uc': 'au', australia: 'au', 'au': 'au',
    'brazil': 'br', 'br': 'br',
    'mexico': 'mx', 'mx': 'mx',
    'uae': 'ae', 'cac tieu vuong quoc a rap': 'ae', 'ae': 'ae',
    'dai loan': 'tw', taiwan: 'tw', 'tw': 'tw',
    'hong kong': 'hk', 'hong kong': 'hk', 'hk': 'hk',
    'trung quoc': 'cn', china: 'cn', 'cn': 'cn',
    'an do': 'in', india: 'in', 'in': 'in',
    'tay ban nha': 'es', spain: 'es', 'es': 'es',
    'y': 'it', italy: 'it', 'it': 'it',
    'ha lan': 'nl', netherlands: 'nl', 'nl': 'nl',
    'nga': 'ru', russia: 'ru', 'ru': 'ru',
    'tho nhi ky': 'tr', turkey: 'tr', 'tr': 'tr',
};
const COUNTRY_CODE_TO_NAME = { vn: 'vietnam', us: 'united states', jp: 'japan', th: 'thailand', kh: 'cambodia', la: 'laos', ph: 'philippines', my: 'malaysia', id: 'indonesia', sg: 'singapore', kr: 'korea', gb: 'united kingdom', de: 'germany', fr: 'france', ca: 'canada', au: 'australia', br: 'brazil', mx: 'mexico', ae: 'uae', tw: 'taiwan', hk: 'hong kong', cn: 'china', in: 'india', es: 'spain', it: 'italy', nl: 'netherlands', ru: 'russia', tr: 'turkey' };

// Các nước có bộ lọc riêng (27/11/2026, thêm Indo 03/12/2026) — OTHER =
// phần còn lại (gồm EU/Mỹ). Đồng bộ SPECIFIC_COUNTRY_CODES trong
// analyzer.js.
const SPECIFIC_COUNTRY_CODES = ['vn', 'th', 'kh', 'la', 'id'];

// Các dạng tên/bí danh có thể đã lưu trong countries_lower của doc cũ
// (analyzer cũ ghi nguyên giá trị thô, vd 'usa', 'united states') — đảo
// bảng tên để đường lọc nhanh khớp được cả dạng bí danh, không chỉ mã
// ISO. Dạng có dấu ('việt nam') KHÔNG khớp ở đây; analyzer/migrate bản
// mới chuẩn hóa countries_lower về mã ISO nên doc mới không cần.
// Ngoại lệ: 'my' (từ 'Mỹ') KHÔNG đưa vào bí danh của 'us' — 'my' là mã
// của Malaysia, đưa vào sẽ làm lọc US khớp nhầm doc Malaysia.
const COUNTRY_ALIASES = {};
for (const [aliasName, aliasCode] of Object.entries(COUNTRY_NAME_MAP)) {
    if (aliasName === 'my' && aliasCode === 'us') continue;
    (COUNTRY_ALIASES[aliasCode] = COUNTRY_ALIASES[aliasCode] || []).push(aliasName);
}
for (const [aliasCode, aliasName] of Object.entries(COUNTRY_CODE_TO_NAME)) {
    (COUNTRY_ALIASES[aliasCode] = COUNTRY_ALIASES[aliasCode] || []).push(aliasName);
}
// Mọi giá trị countries_lower có thể tương ứng với 1 mã nước.
function countryMatchValues(code) {
    return [...new Set([code, ...(COUNTRY_ALIASES[code] || [])])];
}

function normalizeCountryCodes(countryParam) {
    const out = [];
    for (const raw of String(countryParam || '').split(',')) {
        const t = String(raw).trim();
        if (!t) continue;
        // Mã ISO 2 chữ đúng dạng (vd 'MY') được ưu tiên trước bảng tên:
        // 'MY' (Malaysia) mà đi qua bảng tên sẽ bị nuốt thành 'us' vì từ
        // 'Mỹ' strip dấu cũng ra 'my'. 'Mỹ' viết hoa thành 'MỸ' (không
        // khớp regex ASCII) nên vẫn rơi xuống bảng tên -> 'us' như cũ.
        const upper = t.toUpperCase();
        if (/^[A-Z]{2}$/.test(upper) && COUNTRY_CODE_TO_NAME[upper.toLowerCase()]) {
            const isoCode = upper.toLowerCase();
            if (!out.includes(isoCode)) out.push(isoCode);
            continue;
        }
        const key = normKey(t);
        // 'Các nước khác' = mọi ad không phải Việt Nam (gồm cả ad chưa có
        // nhãn nước): sentinel 'other', xử lý riêng ở buildCountryCondition.
        if (['other', 'others', 'other countries', 'khac', 'cac nuoc khac', 'non vn', 'not vn', 'notvn'].includes(key)) {
            if (!out.includes('other')) out.push('other');
            continue;
        }
        const code = COUNTRY_NAME_MAP[key] || (/^[a-z]{2}$/.test(key) ? key : null);
        if (!code || code === 'all') continue;
        if (!out.includes(code)) out.push(code);
    }
    return out;
}

// Bí danh tiếng Anh ngắn cho param industry gõ tay trên URL
// (?industry=beauty): FE gửi giá trị chuẩn nên chỉ ảnh hưởng param gõ tay.
const INDUSTRY_ALIASES = { beauty: 'beauty_health', home: 'home_living', food: 'food_beverage', realestate: 'real_estate', 'real estate': 'real_estate', auto: 'automotive', cars: 'automotive', pet: 'pets', game: 'entertainment', casino: 'gambling' };

// Nhãn ngành FE gửi (label hiển thị hoặc slug) -> value chuẩn.
function normalizeIndustryValues(industryParam) {
    const out = [];
    for (const raw of String(industryParam || '').split(',')) {
        const t = String(raw).trim();
        if (!t) continue;
        const lower = t.toLowerCase();
        if (INDUSTRY_VALUES.has(lower)) { if (!out.includes(lower)) out.push(lower); continue; }
        const key = normKey(t);
        const alias = INDUSTRY_ALIASES[lower] || INDUSTRY_ALIASES[key];
        if (alias && !out.includes(alias)) { out.push(alias); continue; }
        const hit = INDUSTRIES.find(i => {
            const lk = normKey(i.label);
            return lk === key || lk.startsWith(key) || key.startsWith(lk) || lk.includes(key);
        });
        if (hit && !out.includes(hit.value)) out.push(hit.value);
    }
    return out;
}

// Nhóm chi tiêu: FE gửi nhãn tiếng Việt ("Rất cao") hoặc tier tiếng Anh
// ("VERY HIGH") hoặc slug. Stored values: LOW/MEDIUM/HIGH/VERY HIGH,
// ngưỡng analyzer: LOW < $50, MEDIUM $50-299, HIGH $300-999, VERY HIGH >= $1000
// (estimated_spend_usd). Nhãn không map được thì bỏ qua (không lọc).
const SPEND_TIER_MAP = {
    'rat cao': 'VERY HIGH', 'very high': 'VERY HIGH', veryhigh: 'VERY HIGH', 'very_high': 'VERY HIGH',
    'cao': 'HIGH', high: 'HIGH',
    'trung binh': 'MEDIUM', medium: 'MEDIUM',
    'thap': 'LOW', low: 'LOW',
};
const SPEND_TIER_RANGES = { 'LOW': [0, 50], 'MEDIUM': [50, 300], 'HIGH': [300, 1000], 'VERY HIGH': [1000, Infinity] };

function normalizeSpendTiers(estimatedSpendParam) {
    const out = [];
    for (const raw of String(estimatedSpendParam || '').split(',')) {
        const key = normKey(raw);
        const tier = SPEND_TIER_MAP[key] || SPEND_TIER_MAP[String(raw).trim().toLowerCase()];
        if (tier && !out.includes(tier)) out.push(tier);
    }
    return out;
}

const FUNNEL_MAP = {
    leadgen: 'LEADGEN', lead: 'LEADGEN', 'khach hang tiem nang': 'LEADGEN', 'lead gen': 'LEADGEN',
    dropship: 'DROPSHIP', 'ban hang': 'DROPSHIP', 'drop ship': 'DROPSHIP',
    ecom: 'ECOM', ecommerce: 'ECOM', 'e commerce': 'ECOM', 'thuong mai dien tu': 'ECOM', 'ban le': 'ECOM',
    unknown: 'UNKNOWN', 'khac': 'UNKNOWN', 'chua ro': 'UNKNOWN', 'other': 'UNKNOWN',
};
function normalizeFunnelValues(funnelParam) {
    const out = [];
    for (const raw of String(funnelParam || '').split(',')) {
        const key = normKey(raw);
        const v = FUNNEL_MAP[key] || FUNNEL_MAP[String(raw).trim().toLowerCase()] || String(raw).trim().toUpperCase();
        if (['LEADGEN', 'DROPSHIP', 'ECOM', 'UNKNOWN'].includes(v) && !out.includes(v)) out.push(v);
    }
    return out;
}

// is_active: FE có thể gửi boolean, số, hoặc nhãn trạng thái.
function parseActiveParam(v) {
    if (v === undefined || v === null || v === '') return undefined;
    if (v === true || v === false) return v;
    const key = normKey(v);
    if (['true', '1', 'yes', 'active', 'running', 'dang chay', 'dang chay'].includes(key)) return true;
    if (['false', '0', 'no', 'inactive', 'paused', 'da tat', 'dung', 'ngung'].includes(key)) return false;
    return undefined;
}

// "Đang chạy" = còn thấy trong 7 ngày qua (last_seen, mili giây — đã kiểm
// chứng 01/11). Analyzer bản cũ KHÔNG ghi field is_active nên lọc bằng
// is_active trực tiếp luôn trả 0; dùng last_seen thì đúng cả trước và sau
// khi analyzer ghi field (cùng quy tắc 7 ngày, xem analyzer.js).
// Inactive CHỈ dùng last_seen < cutoff (không kèm nhánh $exists:false):
// nhánh đó bắt Mongo quét toàn collection để chứng minh field vắng mặt
// nên đếm inactive không bao giờ xong (~70s). Bất biến dựa vào: crawler
// + analyzer luôn ghi last_seen cho mọi doc (saveAdAndDetailDirectly ghi
// first_seen/last_seen khi insert; analyzer spread giữ lại). KIỂM CHỨNG
// trước khi deploy: countDocuments({last_seen: {$exists: false}}) phải
// bằng 0; nếu > 0 thì giữ nhánh $or cũ và backfill last_seen trước.
const ACTIVE_WINDOW_MS = 7 * 24 * 3600 * 1000;

// Ad chạy > 35 ngày thì KHÔNG tính là "đang vít mạnh" nữa (analyzer chặn
// điểm scaling lưu trữ ở 11; xem cappedScalingScore bên analyzer.js).
// Guard ở API cho filter có hiệu lực ngay trước lượt FULL: duration_days
// là số ngày chạy (PR #18 ghi run-length; doc cũ là tuổi stale — chặn
// thừa ad cũ cũng đúng vì ad cũ không còn "đang" vít nữa).
const SCALING_HARD_MAX_RUN_DAYS = 35;

// Ad chết cũ (không thấy > 45 ngày) là vô giá trị: ẩn khỏi mọi list
// (search, similar, page ads) + số đếm preset. Dùng last_seen thay vì cờ
// is_active vì cờ có thể cũ; last_seen mới là sự thật (analyzer/crawler
// luôn ghi last_seen cho mọi doc — đã kiểm chứng missing = 0).
// Nới từ 30 ngày lên 45 ngày ngày 19/11/2026 theo yêu cầu Bryan để hiện
// nhiều ad hơn (ad chỉ bị ẩn khi last_seen quá 45 ngày).
const STALE_AD_MAX_AGE_DAYS = 45;
const STALE_AD_MAX_AGE_MS = STALE_AD_MAX_AGE_DAYS * 24 * 3600 * 1000;
function buildFreshAdCondition(nowMs = Date.now()) {
    return { last_seen: { $gte: nowMs - STALE_AD_MAX_AGE_MS } };
}
// Active LUÔN theo now thật, không neo anchor (xem preset-anchor.js):
// dữ liệu stale thì "Đang chạy" ít/0 là đúng nghĩa, không giả danh.
function buildActiveCondition(activeBool, nowMs = Date.now()) {
    const cutoff = nowMs - ACTIVE_WINDOW_MS;
    if (activeBool === true) return { last_seen: { $gte: cutoff } };
    return { last_seen: { $lt: cutoff } };
}

// ===== DATASET ANCHOR (preset khi stale, 18/12/2026) =====
// Anchor từ analyzed_ads (đúng kho list/badge hiển thị), cache 10 phút
// + single-flight để không query mỗi request; query mẫu top-1000
// last_seen qua idx_last_seen là rẻ. Anchor null (kho rỗng/lỗi) cache
// ngắn 60s rồi thử lại, fallback now + applied=false. ES path dùng
// chung anchor Mongo này (không agg ES riêng) để ES/Mongo/badge/list
// không lệch mốc. Định nghĩa robust/ngưỡng 48h ở preset-anchor.js.
const DATASET_ANCHOR_CACHE_TTL_MS = 10 * 60 * 1000;
const DATASET_ANCHOR_NULL_TTL_MS = 60 * 1000;
const datasetAnchorCache = { at: 0, anchorMs: null, hasValue: false, nullAt: 0, inFlight: null };
function resetDatasetAnchorCache() {
    datasetAnchorCache.at = 0; datasetAnchorCache.anchorMs = null;
    datasetAnchorCache.hasValue = false; datasetAnchorCache.nullAt = 0;
    datasetAnchorCache.inFlight = null;
}
async function getDatasetAnchorInfo(adsCol, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    if (datasetAnchorCache.hasValue && now - datasetAnchorCache.at < DATASET_ANCHOR_CACHE_TTL_MS) {
        return resolvePresetAnchor(datasetAnchorCache.anchorMs, now);
    }
    if (datasetAnchorCache.nullAt && now - datasetAnchorCache.nullAt < DATASET_ANCHOR_NULL_TTL_MS) {
        return resolvePresetAnchor(datasetAnchorCache.hasValue ? datasetAnchorCache.anchorMs : null, now);
    }
    if (datasetAnchorCache.inFlight) {
        const anchorMs = await datasetAnchorCache.inFlight;
        return resolvePresetAnchor(anchorMs, now);
    }
    datasetAnchorCache.inFlight = (async () => {
        const anchorMs = await computeDatasetAnchorMs(adsCol, now);
        if (anchorMs === null) {
            datasetAnchorCache.nullAt = now;
            return datasetAnchorCache.hasValue ? datasetAnchorCache.anchorMs : null;
        }
        datasetAnchorCache.at = now;
        datasetAnchorCache.anchorMs = anchorMs;
        datasetAnchorCache.hasValue = true;
        datasetAnchorCache.nullAt = 0;
        return anchorMs;
    })();
    try {
        const anchorMs = await datasetAnchorCache.inFlight;
        return resolvePresetAnchor(anchorMs, now);
    } finally {
        datasetAnchorCache.inFlight = null;
    }
}
// Preset đã biết (new/scale/winner) mới được neo cổng tươi 45 ngày;
// normal search giữ tươi theo now để total không đổi bất ngờ.
function hasKnownPreset(presets) {
    return normalizePresetNames(presets).some((p) => FLAG_PRESET_NAMES.has(p));
}

// Bug 5 (26/11): nhãn Active/Paused trên card phải khớp điều kiện lọc.
// Bộ lọc dùng last_seen (buildActiveCondition) nhưng doc trả về mang
// is_active do analyzer ghi tại thời điểm FULL — cờ cũ dần theo ngày,
// nên lọc "Đã tắt" (is_active=false) vẫn hiện toàn nhãn Active.
// Tính lại is_active từ last_seen ngay trước khi trả response để nhãn
// luôn đúng quy tắc 7 ngày, bất kể FULL chạy lúc nào. Doc thiếu
// last_seen dạng số thì giữ nguyên is_active đã lưu.
function computeIsActive(lastSeenMs, nowMs = Date.now()) {
    if (typeof lastSeenMs !== 'number' || !Number.isFinite(lastSeenMs)) return undefined;
    return lastSeenMs >= nowMs - ACTIVE_WINDOW_MS;
}
function refreshIsActive(docs, nowMs = Date.now()) {
    if (!Array.isArray(docs)) return docs;
    for (const doc of docs) {
        if (!doc || typeof doc !== 'object') continue;
        const v = computeIsActive(doc.last_seen, nowMs);
        if (v !== undefined) doc.is_active = v;
    }
    return docs;
}

// Bug 6 (26/11): strip thumbnail video tạm (.mp4) đã hết hạn token oe
// trước khi trả về — FE hiện placeholder thay vì khung đen. Trước đây
// chỉ search list strip; similar + page ads trả thẳng URL hết hạn.
function stripExpiredVideoThumbs(docs, nowSec = Math.floor(Date.now() / 1000)) {
    if (!Array.isArray(docs)) return docs;
    for (const doc of docs) {
        const t = doc && doc.thumbnail_r2;
        if (typeof t === 'string' && /\.mp4/i.test(t) && !videoUrlFresh(t, nowSec)) doc.thumbnail_r2 = null;
    }
    return docs;
}

// Ngày: nhận ISO (2026-10-27), MM/DD/YYYY, hoặc epoch giây/ms (số thuần).
function parseDateParam(v) {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v).trim();
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n > 1e12 ? Math.floor(n / 1000) : n; // ms -> giây
    }
    const ms = new Date(s).getTime();
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

// Sort: FE gửi nhiều dạng tên. Map về field thật trong analyzed_ads.
// 'scaling'/'điểm scaling' -> scaling_score (không phải score).
const SORT_FIELD_ALIASES = {
    scaling_score: 'scaling_score', scalingscore: 'scaling_score', scaling: 'scaling_score',
    'diem scaling': 'scaling_score', 'diemscaling': 'scaling_score',
    score: 'score', diem: 'score',
    trending_score: 'trending_score', trendingscore: 'trending_score', trending: 'trending_score',
    start_date: 'start_date', startdate: 'start_date', newest: 'start_date', 'moi nhat': 'start_date',
    published: 'start_date', 'moi xuat ban nhat': 'start_date',
    estimated_spend_usd: 'estimated_spend_usd', spend: 'estimated_spend_usd',
    'chi tieu uoc tinh cao nhat': 'estimated_spend_usd', 'chi tieu': 'estimated_spend_usd',
    estimated_reach: 'estimated_reach', reach: 'estimated_reach',
    'luot tiep can uoc tinh': 'estimated_reach',
    last_seen: 'last_seen', seen_count: 'seen_count', 'luot quet thay': 'last_seen',
    analyzed_at: 'analyzed_at', first_seen: 'first_seen',
    relevance: 'relevance', 'lien quan nhat': 'relevance',
};
function normalizeSortField(sortBy) {
    const key = normKey(sortBy);
    if (ALLOWED_SORT_FIELDS.has(String(sortBy))) return String(sortBy);
    return SORT_FIELD_ALIASES[key] || null;
}

// Clamp limit phân trang: parseInt||fallback (0/NaN -> fallback), chặn
// dưới 1, chặn trên max. Dùng cho /api/pages/:page_name/ads (trước đây
// không chặn dưới: limit=-5 -> Mongo limit(-5)).
function normalizePageLimit(value, fallback, max) {
    const n = parseInt(value, 10);
    const base = Number.isFinite(n) && n !== 0 ? n : fallback;
    return Math.min(Math.max(base, 1), max);
}

function normalizeSortOrder(sortOrder) {
    if (sortOrder === undefined || sortOrder === null || sortOrder === '') return -1;
    const raw = String(sortOrder).trim();
    if (raw === '-1' || raw === 'desc' || raw === 'descending') return -1;
    if (raw === '1' || raw === 'asc' || raw === 'ascending') return 1;
    if (typeof sortOrder === 'number') return sortOrder === 1 ? 1 : -1;
    const key = normKey(sortOrder);
    if (['asc', 'tang dan', 'tang', 'ascend'].includes(key)) return 1;
    if (['desc', 'giam dan', 'giam', 'descend'].includes(key)) return -1;
    return -1;
}

// Lấy tham số đầu tiên khác undefined trong danh sách alias.
function firstParam(q, names) {
    for (const n of names) if (q[n] !== undefined && q[n] !== '') return q[n];
    return undefined;
}

// Chuẩn hóa query: alias -> key chuẩn, giữ nguyên mọi key khác (ngưỡng
// preset, tuning params, product_first...). Handler chỉ đọc key chuẩn.
function normalizeQueryParams(raw) {
    const q = { ...raw };
    const text = firstParam(raw, ['text', 'q', 'keyword', 'search', 'search_text', 'query']);
    if (text !== undefined) q.text = text;
    const country = firstParam(raw, ['country', 'countries', 'country_code']);
    if (country !== undefined) q.country = country;
    // NOTE 2026-11-04: 'page' KHÔNG được làm alias của page_name — 'page'
    // là số trang phân trang, route FE luôn gửi page=1 nên alias cũ biến
    // mọi query thành lọc page_name tiền tố "1" (chỉ còn ad của page bắt
    // đầu bằng "1": vũ trụ 335 ad, VN 19 ad, preset ra 0).
    const pageName = firstParam(raw, ['page_name', 'fanpage', 'pageName']);
    if (pageName !== undefined) q.page_name = pageName;
    const domain = firstParam(raw, ['domain', 'landing_domain', 'site']);
    if (domain !== undefined) q.domain = domain;
    const active = firstParam(raw, ['is_active', 'active', 'status', 'trang_thai']);
    if (active !== undefined) q.is_active = active;
    const df = firstParam(raw, ['date_from', 'start_date_from', 'from_date', 'from', 'published_from']);
    if (df !== undefined) q.date_from = df;
    const dt = firstParam(raw, ['date_to', 'start_date_to', 'to_date', 'to', 'published_to']);
    if (dt !== undefined) q.date_to = dt;
    const minS = firstParam(raw, ['min_score', 'score_min', 'minScore']);
    if (minS !== undefined) q.min_score = minS;
    const maxS = firstParam(raw, ['max_score', 'score_max', 'maxScore']);
    if (maxS !== undefined) q.max_score = maxS;
    const mts = firstParam(raw, ['min_trending_score', 'trending_min', 'minTrendingScore']);
    if (mts !== undefined) q.min_trending_score = mts;
    const lvl = firstParam(raw, ['level', 'ad_level']);
    if (lvl !== undefined) q.level = lvl;
    const spend = firstParam(raw, ['estimated_spend', 'spend', 'spend_level', 'spendLevel']);
    if (spend !== undefined) q.estimated_spend = spend;
    const minSpend = firstParam(raw, ['min_spend_usd', 'min_spend', 'spend_min']);
    if (minSpend !== undefined) q.min_spend_usd = minSpend;
    const maxSpend = firstParam(raw, ['max_spend_usd', 'max_spend', 'spend_max']);
    if (maxSpend !== undefined) q.max_spend_usd = maxSpend;
    const funnel = firstParam(raw, ['funnel', 'funnel_stage']);
    if (funnel !== undefined) q.funnel = funnel;
    const filter = firstParam(raw, ['filter', 'preset', 'strategy', 'filter_type']);
    if (filter !== undefined) q.filter = filter;
    const industry = firstParam(raw, ['industry', 'category', 'nganh']);
    if (industry !== undefined) q.industry = industry;
    const hideEnt = firstParam(raw, ['hide_entertainment', 'hideEntertainment', 'no_entertainment', 'exclude_entertainment']);
    if (hideEnt !== undefined) q.hide_entertainment = hideEnt;
    const sortBy = firstParam(raw, ['sort_by', 'sort', 'order_by', 'sortBy']);
    if (sortBy !== undefined) q.sort_by = sortBy;
    const sortOrder = firstParam(raw, ['sort_order', 'order', 'sortOrder', 'direction']);
    if (sortOrder !== undefined) q.sort_order = sortOrder;
    const page = firstParam(raw, ['page', 'page_number']);
    if (page !== undefined) q.page = page;
    const limit = firstParam(raw, ['limit', 'page_size', 'per_page', 'pageSize']);
    if (limit !== undefined) q.limit = limit;
    return q;
}

// Preset từ nhãn FE ("Ads mới lên", "Sẵn sàng Scale", "Weekly Winner",
// "Tất cả Ads") -> tên preset chuẩn. "Tất cả" = không preset.
function normalizePresetNames(filterParam) {
    const out = [];
    for (const raw of String(filterParam || '').split(',')) {
        const key = normKey(raw);
        if (['new_ads', 'new', 'ads moi len', 'moi len', 'ad moi', 'new ads'].includes(key)) out.push('new_ads');
        else if (['ready_to_scale', 'scale', 'san sang scale', 'san sang scale', 'ready to scale'].includes(key)) out.push('ready_to_scale');
        else if (['weekly_winner', 'winner', 'weekly winner'].includes(key)) out.push('weekly_winner');
        else if (['tat ca', 'tat ca ads', 'all', 'all ads'].includes(key)) { /* không preset */ }
        else if (String(raw).trim()) out.push(String(raw).trim().toLowerCase());
    }
    return [...new Set(out)];
}

// ===== SCHEMA PROBE (fallback khi field mới chưa có) =====
// Analyzer chạy FULL 1 lượt và ghi đè toàn bộ doc, nên field mới có hay
// không là "tất cả hoặc không": lấy 3 doc mới thấy nhất (last_seen desc,
// có index) là đủ biết. Probe tối đa 5 phút/lần, lỗi thì mặc định
// fallback (an toàn: trả đúng, chậm hơn). Handler truyền probe vào các
// builder; gọi trực tiếp (test/unit) không truyền schema thì mặc định
// đường nhanh như cũ để không vỡ test cũ.
const SCHEMA_PROBE_TTL_MS = 5 * 60 * 1000;
let schemaProbeCache = { at: 0, probe: { lower: true, country: true, industry: true, rank: true, flags: true, otherFlag: true } };
let schemaProbeInFlight = null;
async function refreshSchemaProbe(adsCol) {
    const now = Date.now();
    if (now - schemaProbeCache.at < SCHEMA_PROBE_TTL_MS) return schemaProbeCache.probe;
    if (schemaProbeInFlight) return schemaProbeInFlight;
    schemaProbeInFlight = (async () => {
        try {
            const docs = await adsCol.find({})
                .project({ page_name_lower: 1, domain_lower: 1, countries_lower: 1, industry: 1, creative_rank: 1, filter_signals: 1, is_group_rep: 1, preset_priority: 1 })
                .sort({ last_seen: -1 }).limit(10).toArray();
            const probe = { lower: true, country: true, industry: true, rank: true, flags: true, groupRep: true, priority: true, otherFlag: true };
            if (!docs.length) {
                Object.assign(probe, { lower: false, country: false, industry: false, rank: false, flags: false, groupRep: false, priority: false, otherFlag: false });
            } else {
                // Đa số thay vì .every(): 1 doc mới nhất thiếu field không
                // lật cả probe về fallback chậm ($ne/regex). Lấy tối đa 10 doc
                // mới nhất, cần >= 8 doc có field (mẫu < 8 doc thì cần tất cả).
                const need = Math.min(8, docs.length);
                const has = (fn) => docs.filter(fn).length >= need;
                probe.lower = has(d => typeof d.page_name_lower === 'string' && typeof d.domain_lower === 'string');
                probe.country = has(d => Array.isArray(d.countries_lower));
                probe.industry = has(d => typeof d.industry === 'string' && d.industry.length > 0);
                probe.rank = has(d => typeof d.creative_rank === 'number');
                probe.flags = has(d => d.filter_signals && typeof d.filter_signals.is_new_ad === 'boolean');
                probe.otherFlag = has(d => d.filter_signals && typeof d.filter_signals.is_other === 'boolean');
                probe.groupRep = has(d => typeof d.is_group_rep === 'boolean');
                probe.priority = has(d => typeof d.preset_priority === 'number');
            }
            schemaProbeCache = { at: Date.now(), probe };
            return probe;
        } catch (e) {
            console.warn('[Search API] Schema probe lỗi, dùng fallback an toàn:', e.message);
            const probe = { lower: false, country: false, industry: false, rank: false, flags: false, groupRep: false, priority: false, otherFlag: false };
            schemaProbeCache = { at: Date.now(), probe };
            return probe;
        } finally {
            schemaProbeInFlight = null;
        }
    })();
    return schemaProbeInFlight;
}

// Từ khóa phân loại ngành (bản sao gọn của INDUSTRY_CATEGORIES trong
// analyzer.js) — CHỈ dùng cho fallback khi doc chưa có field industry.
// Analyzer chạy lại thì fallback không dùng nữa. Từ khóa ngắn (<=3 ký
// tự) phải khớp nguyên từ, cụm dài khớp chuỗi con — cùng quy tắc với
// classifyIndustry sau fix boundary 03/11.
const INDUSTRY_FALLBACK_KEYWORDS = {
    beauty_health: ['mỹ phẩm', 'skincare', 'trị mụn', 'kem', 'serum', 'dược', 'thuốc', 'vitamin', 'beauty', 'health', 'thực phẩm chức năng', 'thực phẩm bảo vệ sức khỏe', 'viên uống', 'collagen', 'giảm cân', 'spa', 'làm đẹp', 'sữa rửa mặt', 'kem chống nắng', 'dầu gội', 'trị nám', 'mọc tóc', 'sữa tắm', 'nước hoa', 'son môi', 'kem dưỡng', 'mặt nạ', 'kem đánh răng', 'bàn chải đánh răng', 'đồ dùng cá nhân', 'ghế massage', 'máy massage', 'massage', 'máy chạy bộ', 'xe đạp tập', 'máy tập', 'yoga'],
    electronics: ['điện thoại', 'iphone', 'samsung', 'laptop', 'macbook', 'tai nghe', 'airpods', 'đồng hồ thông minh', 'smartwatch', 'apple watch', 'máy tính bảng', 'ipad', 'loa bluetooth', 'camera', 'flycam', 'sạc dự phòng', 'bàn phím', 'chuột gaming', 'phụ kiện điện thoại'],
    fashion: ['thời trang', 'quần áo', 'giày', 'túi', 'đồng hồ', 'fashion', 'wear', 'váy', 'đầm', 'áo dài', 'sneaker', 'dép', 'quần jean', 'áo khoác', 'túi xách', 'giày dép', 'mũ', 'khăn choàng', 'thắt lưng', 'kính râm', 'trang sức', 'vòng cổ', 'nhẫn', 'bông tai', 'đồ lót', 'đồ ngủ'],
    home_living: ['nội thất', 'sofa', 'bàn ghế', 'đèn', 'chăn ga', 'gối', 'rèm', 'vệ sinh', 'làm sạch', 'tẩy rửa', 'nước giặt', 'nước rửa chén', 'lau nhà', 'hút bụi', 'máy lọc nước', 'máy lọc không khí', 'đồ gia dụng', 'nhà bếp', 'xoong', 'chảo', 'gia dụng', 'đồ trang trí', 'trang trí', 'decor', 'tranh treo tường', 'gương trang trí', 'thảm trải', 'nến thơm', 'lọ hoa', 'nồi', 'bình giữ nhiệt', 'hộp đựng', 'dụng cụ nhà bếp', 'kệ', 'giá treo'],
    food_beverage: ['nhà hàng', 'quán ăn', 'đồ ăn', 'thực phẩm', 'bánh', 'kẹo', 'cà phê', 'trà sữa', 'đồ uống', 'yến sào', 'hải sản', 'đặc sản', 'ăn vặt', 'thịt bò', 'gạo', 'mật ong', 'hạt dinh dưỡng', 'gia vị', 'nước mắm', 'trà'],
    toys: ['đồ chơi', 'đồ chơi trẻ em', 'lego', 'mô hình', 'búp bê', 'gấu bông', 'xe đồ chơi', 'xếp hình', 'thú nhồi bông', 'robot đồ chơi', 'đồ chơi giáo dục', 'bộ xếp hình'],
    plants: ['hạt giống', 'cây giống', 'cây cảnh', 'cây ăn quả', 'giống cây', 'hạt rau', 'phân bón', 'chậu cây', 'cây trồng', 'rau giống', 'hoa giống'],
    real_estate: ['bất động sản', 'nhà đất', 'căn hộ', 'chung cư', 'đất nền', 'biệt thự', 'nhà phố', 'shophouse', 'cho thuê nhà', 'bán nhà', 'dự án căn hộ'],
    finance: ['tài chính', 'đầu tư', 'crypto', 'forex', 'bank', 'ngân hàng', 'chứng khoán', 'cổ phiếu', 'vay vốn', 'vay tiền', 'bảo hiểm', 'tín dụng', 'coin', 'bitcoin', 'trading', 'lãi suất', 'thẻ tín dụng'],
    education: ['khóa học', 'học tiếng anh', 'đào tạo', 'tuyển sinh', 'luyện thi', 'ielts', 'toeic', 'học online', 'gia sư', 'du học', 'kỹ năng'],
    automotive: ['ô tô', 'xe hơi', 'xe máy', 'xe điện', 'phụ kiện ô tô', 'độ xe', 'lốp xe', 'bảo dưỡng xe', 'mua bán xe', 'xe tải'],
    pets: ['thú cưng', 'thức ăn cho chó', 'thức ăn cho mèo', 'cát mèo', 'phụ kiện thú cưng', 'spa thú cưng', 'chó', 'mèo'],
    travel: ['du lịch', 'tour', 'vé máy bay', 'khách sạn', 'resort', 'nghỉ dưỡng', 'combo du lịch', 'visa', 'hộ chiếu', 'vé tham quan'],
    entertainment: ['game', 'trò chơi', 'phim', 'ca nhạc', 'concert', 'vé xem phim', 'truyện', 'livestream', 'giải trí', 'pubg', 'liên quân', 'nạp game', 'truyện tranh', 'tiểu thuyết', 'webtoon', 'manhwa', 'manga', 'anime', 'hoạt hình', 'truyền hình', 'gameshow', 'chương trình truyền hình', 'show truyền hình', 'phim hoạt hình', 'phim bộ', 'phim lẻ', 'esports', 'streamer', 'ngôn tình', 'xem phim', 'đọc truyện', 'thể thao điện tử', 'game thủ'],
    gambling: ['casino', 'cá cược', 'cá độ', 'nhà cái', 'tài xỉu', 'xóc đĩa', 'bắn cá', 'nổ hũ', 'lô đề', 'đánh bài', 'poker'],
};
function industryFallbackRegex(value) {
    const kws = (INDUSTRY_FALLBACK_KEYWORDS[value] || []).slice().sort((a, b) => b.length - a.length);
    if (!kws.length) return null;
    const parts = kws.map(k => {
        const e = escapeRegExp(k);
        return k.includes(' ') ? e : `(?:^|[^\\p{L}\\p{N}])${e}(?:$|[^\\p{L}\\p{N}])`;
    });
    return new RegExp(parts.join('|'), 'iu');
}
function buildIndustryTextCondition(values) {
    const branches = [];
    for (const v of values) {
        if (v === 'other') continue; // xử lý riêng bên dưới
        const re = industryFallbackRegex(v);
        if (re) branches.push({ $or: [{ normalized_text: re }, { text: re }] });
    }
    if (values.includes('other')) {
        // 'other' = không khớp ngành nào: NOR trên mọi regex ngành, chỉ
        // trên normalized_text để giữ query trong tầm kiểm soát.
        const allRes = Object.keys(INDUSTRY_FALLBACK_KEYWORDS).map(industryFallbackRegex).filter(Boolean);
        branches.push({ $nor: allRes.map(re => ({ normalized_text: re })) });
    }
    if (!branches.length) return null;
    return branches.length === 1 ? branches[0] : { $or: branches };
}


// Điều kiện Mongo cho param `industry` (nhiều giá trị cách nhau bằng dấu
// phẩy; chấp nhận slug lẫn nhãn tiếng Việt, vd "Làm đẹp & Sức khỏe").
// Đường nhanh: equality trên field `industry` do analyzer ghi. Fallback
// khi doc chưa có field industry (schema.industryField=false): regex từ
// khóa trên text — chậm hơn nhưng trả đúng; sau 1 lượt analyzer mới
// thì fallback không dùng nữa. Giá trị lạ bị bỏ qua trong im lặng;
// tất cả lạ thì trả null = không lọc.
function buildIndustryCondition(industryParam, schema) {
    const valid = normalizeIndustryValues(industryParam);
    if (!valid.length) return null;
    const industryField = !schema || schema.industryField !== false;
    if (industryField) return { industry: { $in: valid } };
    return buildIndustryTextCondition(valid);
}

// Điều kiện Mongo cho param `country` (mã quốc gia hoặc tên nước, vd VN,
// "Việt Nam"; nhiều giá trị cách nhau bằng dấu phẩy).
// Đường nhanh: equality trên field chuẩn hóa countries_lower do analyzer
// ghi (xem ghi chú cũ: regex 'i' + $or quét 314168 docs / 50.7s).
// Fallback khi doc chưa có countries_lower (schema.migrated=false):
// equality trên country_mentions / latest_detail_country /
// country_mentions_lower với đủ dạng hoa/thường + tên nước — dùng được
// index đơn field, không regex. 'ALL' không phải mã nước nên bỏ qua.
function buildCountryCondition(countryParam, schema) {
    const codes = normalizeCountryCodes(countryParam);
    if (!codes.length) return null;
    // 'other' = ngoài VN/Thái/Campuchia/Lào/Indo (chốt 27/11/2026, thêm
    // Indo 03/12/2026): fallback {countries_lower: {$nin: [vn, th, kh,
    // la, id + bí danh]}} khớp
    // cả doc có nhãn nước khác VN lẫn doc chưa có nhãn nước (field rỗng
    // hoặc thiếu — $ne khớp cả trường vắng mặt). Giả định: countries_lower
    // đã chuẩn hóa ISO (migrate PR #7 + analyzer ghi ISO).
    if (codes.includes('other')) {
        // Cờ filter_signals.is_other (analyzer ghi sẵn, có index riêng):
        // equality boolean nên COUNT_SCAN được, nhanh hơn $ne 'vn' (vốn
        // không dùng được index -> đếm >25s -> FE route timeout 25s rồi
        // trả 0 — gốc lỗi OTHER=0 ngày 11/11). Khi probe chưa thấy cờ
        // (analyzer chưa FULL bản mới) thì fallback $ne cũ.
        const otherCond = (schema && schema.otherFlag)
            ? { 'filter_signals.is_other': true }
            : { countries_lower: { $nin: SPECIFIC_COUNTRY_CODES.flatMap(countryMatchValues) } };
        const rest = codes.filter((c) => c !== 'other');
        if (!rest.length) return otherCond;
        return { $or: [otherCond, { countries_lower: { $in: rest.flatMap(countryMatchValues) } }] };
    }
    const migrated = !schema || schema.migrated !== false;
    if (migrated) {
        // Khớp cả bí danh đã lưu ở doc cũ ('usa', 'united states', ...):
        // vẫn dùng được index countries_lower, chỉ thêm giá trị $in.
        const values = codes.flatMap(countryMatchValues);
        return { countries_lower: { $in: values } };
    }
    const variants = [];
    for (const c of codes) {
        variants.push(c.toUpperCase(), c.toLowerCase());
        const name = COUNTRY_CODE_TO_NAME[c];
        if (name) variants.push(name);
    }
    const uniq = [...new Set(variants)];
    return {
        $or: [
            { country_mentions_lower: { $in: codes } },
            { country_mentions: { $in: uniq } },
            { latest_detail_country_lower: { $in: codes } },
            { latest_detail_country: { $in: uniq } },
        ],
    };
}

// Điều kiện level: DB lưu kèm prefix emoji ('🏆 LEGEND', '🔥 WINNER',
// '⚡ POTENTIAL', 'REGULAR'). Chấp nhận mã, tên có/không emoji, và nhãn
// tiếng Việt. Regex $in khớp chuỗi con nên 'LEGEND' bắt được '🏆 LEGEND'.
function normalizeLevelWords(levelParam) {
    const LEVEL_MAP = {
        legend: 'LEGEND', 'huyen thoai': 'LEGEND',
        winner: 'WINNER', 'nguoi thang': 'WINNER', 'chien thang': 'WINNER',
        potential: 'POTENTIAL', 'tiem nang': 'POTENTIAL',
        regular: 'REGULAR', 'thuong': 'REGULAR', 'binh thuong': 'REGULAR',
    };
    const words = [];
    for (const raw of String(levelParam || '').split(',')) {
        const t = String(raw).trim();
        if (!t) continue;
        const key = normKey(t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ''));
        words.push(LEVEL_MAP[key] || LEVEL_MAP[String(raw).trim().toLowerCase()] || t);
    }
    return [...new Set(words)].filter(Boolean);
}
function buildLevelCondition(levelParam) {
    const uniq = normalizeLevelWords(levelParam);
    if (!uniq.length) return null;
    return { level: { $in: uniq.map(w => new RegExp(escapeRegExp(w), 'i')) } };
}

// Điều kiện scaling_level: DB chỉ có 3 giá trị chuẩn ('🚀 SCALING HARD',
// '⚡ SCALING', 'NORMAL') do analyzer ghi. Map thẳng sang giá trị chuẩn
// (equality) thay vì regex 'i' — regex không phân biệt hoa thường KHÔNG
// dùng được index nên đếm/tìm scaling trước đây quét toàn collection
// (~50s, đếm không xong). Giá trị đã chuẩn hóa nên equality cho cùng tập
// kết quả với dữ liệu chuẩn; nhãn lạ chưa map vẫn giữ regex ở nhánh cuối.
// Nhiều giá trị -> $or.
function buildScalingCondition(scalingParam) {
    const branches = [];
    for (const raw of String(scalingParam || '').split(',')) {
        const t = String(raw).trim();
        if (!t) continue;
        const key = normKey(t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ''));
        if (key === 'scaling hard' || key === 'rat cao' || key === 'very high') {
            // Chỉ tính "đang vít mạnh" khi ad chạy <= 35 ngày (xem
            // SCALING_HARD_MAX_RUN_DAYS): ad chạy lâu có điểm scaling tích
            // lũy cao dù hiện tại chỉ chạy lai rai.
            branches.push({ $and: [{ scaling_level: '🚀 SCALING HARD' }, { duration_days: { $lte: SCALING_HARD_MAX_RUN_DAYS } }] });
        } else if (key === 'scaling') {
            branches.push({ scaling_level: '⚡ SCALING' });
        } else if (key === 'cao' || key === 'high') {
            branches.push({ scaling_score: { $gte: 6 } });
        } else if (key === 'trung binh' || key === 'medium' || key === 'trung' || key === 'binh thuong' || key === 'normal') {
            branches.push({ scaling_level: 'NORMAL' });
        } else if (key === 'thap' || key === 'low') {
            branches.push({ scaling_level: 'NORMAL', scaling_score: { $lte: 0 } });
        } else {
            branches.push({ scaling_level: new RegExp(escapeRegExp(t), 'i') });
        }
    }
    if (!branches.length) return null;
    return branches.length === 1 ? branches[0] : { $or: branches };
}

// Điều kiện chi tiêu: tier chuẩn (LOW/MEDIUM/HIGH/VERY HIGH) trên field
// estimated_spend + khoảng số trên estimated_spend_usd nếu FE gửi
// min/max bằng số. Hai điều kiện cùng lúc thì AND (cùng 1 số estimated
// spend nên không mâu thuẫn).
function buildSpendCondition(estimatedSpendParam, minSpendUsd, maxSpendUsd) {
    const conds = [];
    const tiers = normalizeSpendTiers(estimatedSpendParam);
    if (tiers.length) conds.push({ estimated_spend: { $in: tiers } });
    const lo = numberParamOrNaN(minSpendUsd);
    const hi = numberParamOrNaN(maxSpendUsd);
    if (Number.isFinite(lo) || Number.isFinite(hi)) {
        const range = {};
        if (Number.isFinite(lo)) range.$gte = lo;
        if (Number.isFinite(hi)) range.$lte = hi;
        conds.push({ estimated_spend_usd: range });
    }
    if (!conds.length) return null;
    return conds.length === 1 ? conds[0] : { $and: conds };
}

function numParam(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Giữ lại để tương thích, nhưng KHÔNG dùng cho lọc page_name/domain
// chính nữa vì regex 'i' không dùng được index (xem lowerPrefixRange).
function prefixRegex(s) {
    return new RegExp(`^${escapeRegExp(String(s).trim())}`, 'i');
}

// Range tiền tố trên field *_lower đã chuẩn hóa (xem analyzer.js):
// Mongo dùng được index cho $gte/$lt trên chuỗi thường, còn regex
// không phân biệt hoa thường thì KHÔNG dùng được index — explain ngày
// 02/11 chứng minh: regex /^Christabel/i + sort start_date, dù đã có
// index {page_name:1, start_date:-1}, vẫn quét 314168 docs trong 50.7s
// để trả 2 ad. Vì vậy page_name/domain KHÔNG lọc bằng regex nữa mà lọc
// bằng range trên page_name_lower/domain_lower (đã toLowerCase sẵn,
// index {page_name_lower:1, start_date:-1}). Chỉ khớp tên bắt đầu bằng
// chuỗi nhập (đã lower), không phân biệt hoa thường, không tìm chuỗi
// con ở giữa tên. Field *_lower phải được migration/analyzer ghi trước
// khi deploy searchApi bản này, nếu không query sẽ trả rỗng.
function lowerPrefixRange(s) {
    const v = String(s).trim().toLowerCase();
    return { $gte: v, $lt: v + '\uffff' };
}

// Lọc theo domain: khớp domain chính XÁC + mọi subdomain của nó.
// Prefix range một mình KHÔNG đủ: nó chỉ khớp domain BẮT ĐẦU bằng chuỗi
// nhập, nên tìm 'kingsport.vn' bỏ sót 'ghemassage.kingsport.vn' —
// domain thật của ad 1470373528353715 (detail báo domain_ads_count 14
// nhưng search domain=kingsport.vn trả total 0, retest 07/11).
// Nhánh 2 là regex hậu tố '.\<domain>$' (đã escape, chỉ khớp cuối
// chuỗi): bắt subdomain, không bắt 'fakekingsport.vn' hay
// 'kingsport.vn.evil.com'. Nhánh prefix dùng được index domain_lower;
// nhánh regex quét index (chấp nhận được cho query đã lọc). Chuẩn hóa
// input: bỏ scheme, path, 'www.' đầu.
function normalizeDomainInput(s) {
    let d = String(s || '').trim().toLowerCase();
    d = d.replace(/^https?:\/\//, '').split('/')[0];
    d = d.replace(/^\.+/, '');
    if (d.startsWith('www.')) d = d.slice(4);
    return d;
}

function buildDomainCondition(domainParam, schema) {
    const d = normalizeDomainInput(domainParam);
    if (!d) return null;
    const suffix = new RegExp(escapeRegExp('.' + d) + '$', 'i');
    if (schema && schema.lower) {
        return { $or: [{ domain_lower: lowerPrefixRange(d) }, { domain_lower: suffix }] };
    }
    return { $or: [{ domain: prefixRegex(d) }, { domain: suffix }] };
}

// Bỏ dấu tiếng Việt để bắt thêm trường hợp text đã strip dấu lúc index.
function stripViDiacritics(s) {
    return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

// Giới hạn số ID lấy từ ES cho 1 text search. Sàn cũ 100 ID làm total
// search text bị trần đúng 100 ("ghế massage" trả total 100 ở cả UI lẫn
// API, retest 07/11) dù ES khớp nhiều hơn: total đếm từ countDocuments
// trên $in: esIds nên không bao giờ vượt số ID lấy được. Sàn mới 1000
// (trần 5000): đủ cho trang 1-10 ở limit 100, vẫn rẻ vì ES chỉ trả _id.
// total thật của ES được đọc qua track_total_hits (xem handler) và báo
// bằng cờ total_capped khi vẫn còn hit chưa lấy.
const TEXT_SEARCH_LIMIT_FLOOR = 1000;
const TEXT_SEARCH_LIMIT_MAX = 5000;
function textSearchLimit(page, limit, multiplier) {
    return Math.min(Math.max(page * limit * multiplier, TEXT_SEARCH_LIMIT_FLOOR), TEXT_SEARCH_LIMIT_MAX);
}

// Query text search cho ES. strict=true: match_phrase (cụm đúng thứ tự) +
// match operator AND (đủ mọi token) — loại kết quả trúng 1 token lẻ
// ("Đà Nẵng", "Đa năng" khi tìm "Thực phẩm chức năng").
// strict=false (fallback khi strict 0 hit): token-AND — mỗi token phải khớp
// ở ít nhất 1 field, và phải đủ tối thiểu max(2, ceil(2/3 số token)) token
// (1 token thì giữ OR như cũ). Test 20/11: OR cũ (minimum_should_match 1)
// trả "tài xỉu" -> "Cute xỉu", "đồng hồ nam" -> VinFast/du học — vì chỉ cần
// trúng 1 token lẻ. Token-AND vẫn cho phép token nằm khác field nhau
// (vd "tài" trong page_name, "xỉu" trong text) nên lỏng hơn match AND
// trong 1 field nhưng chặt hơn OR. 0 hit thì handler rơi tiếp sang regex
// Mongo khớp đúng cụm.
function buildTextSearchQuery(keyword, strict, dedupeEs) {
    const kw = String(keyword).trim();
    const kwAscii = stripViDiacritics(kw);
    const variants = kwAscii !== kw ? [kw, kwAscii] : [kw];
    // Lọc đại diện nhóm ngay trong ES (chỉ khi probe mapping ES đã có field
    // này): total + thứ hạng + phân trang giữ chính xác.
    const filter = dedupeEs ? [{ term: { is_group_rep: true } }] : null;
    const wrap = (should, minimum_should_match) => filter
        ? { bool: { filter, should, minimum_should_match } }
        : { bool: { should, minimum_should_match } };
    if (strict) {
        const should = [];
        for (const v of variants) {
            should.push(
                { match_phrase: { full_text_search: { query: v, boost: 10 } } },
                { match: { full_text_search: { query: v, operator: 'and', boost: 5 } } },
                { match: { text: { query: v, operator: 'and', boost: 3 } } },
                { match: { page_name: { query: v, operator: 'and', boost: 2 } } },
            );
        }
        return wrap(should, 1);
    }
    // Non-strict: tách keyword thành token, mỗi token 1 nhóm should
    // (khớp ở field nào cũng được, kể cả biến thể không dấu).
    const tokens = [...new Set(kw.split(/\s+/).filter(Boolean))];
    if (tokens.length <= 1) {
        const should = [];
        for (const v of variants) {
            should.push(
                { match: { full_text_search: { query: v, boost: 5 } } },
                { match: { text: { query: v, boost: 3 } } },
                { match: { page_name: { query: v, boost: 2 } } },
            );
        }
        return wrap(should, 1);
    }
    const required = Math.max(2, Math.ceil(tokens.length * 2 / 3));
    const groups = tokens.map((tok) => {
        const vs = [...new Set([tok, stripViDiacritics(tok)])];
        const should = [];
        for (const v of vs) {
            should.push(
                { match: { full_text_search: { query: v, boost: 5 } } },
                { match: { text: { query: v, boost: 3 } } },
                { match: { page_name: { query: v, boost: 2 } } },
            );
        }
        return { bool: { should, minimum_should_match: 1 } };
    });
    return wrap(groups, required);
}

// Phrase-first (10/12/2026): lượt 1 chỉ match đúng cụm (match_phrase)
// trên full_text_search, cả 2 variant (có dấu + ASCII không dấu) như lượt
// strict. Lượt strict cũ gộp cả match_phrase lẫn match AND trong 1 should
// với minimum_should_match 1 nên ad chỉ có token rời ("ĐỒNG HỒ" + "giảm
// giá", "Đồng hồ" + "gia dụng" nhờ asciifolding "giá"≡"gia") vẫn lọt.
// Tách phrase ra lượt riêng: có hit thì dừng, 0 hit mới rơi xuống token-AND.
// Không đụng asciifolding (giữ recall cho user gõ không dấu).
function buildPhraseSearchQuery(keyword, dedupeEs) {
    const kw = String(keyword).trim();
    const kwAscii = stripViDiacritics(kw);
    const variants = kwAscii !== kw ? [kw, kwAscii] : [kw];
    const filter = dedupeEs ? [{ term: { is_group_rep: true } }] : null;
    const wrap = (should, minimum_should_match) => filter
        ? { bool: { filter, should, minimum_should_match } }
        : { bool: { should, minimum_should_match } };
    const should = [];
    for (const v of variants) {
        should.push({ match_phrase: { full_text_search: { query: v, boost: 10 } } });
    }
    return wrap(should, 1);
}

// Dedupe list: mặc định BẬT — list chỉ hiện 1 ad gốc mỗi nhóm duplicate
// (cùng page + cùng text, do analyzer gom sẵn). Tắt bằng ?dedupe=0 để
// xem tất cả bản sao. Áp dụng cho cả đường Mongo lẫn ES; khi field nhóm
// chưa có trên doc (analyzer cũ) thì bỏ lọc và báo fallback, không trả rỗng.
function dedupeEnabled(q) {
    const v = q.dedupe;
    if (v === undefined) return true;
    return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

// Probe mapping ES (cache 5 phút): field is_group_rep chỉ có sau khi
// analyzer bản mới sync ES lần đầu. Chưa có thì KHÔNG lọc ở ES — doc cũ
// thiếu field sẽ bị term filter loại hết, làm text search mất kết quả.
// Khi đó lọc ở Mongo sau khi lấy ID từ ES (over-fetch lớn hơn) + cờ
// dedupe_fallback trong response.
const ES_DEDUPE_PROBE_TTL_MS = 5 * 60 * 1000;
let esDedupeProbeCache = { at: 0, available: false };
let esDedupeProbeInFlight = null;
async function refreshEsDedupeProbe(esClient) {
    const now = Date.now();
    if (now - esDedupeProbeCache.at < ES_DEDUPE_PROBE_TTL_MS) return esDedupeProbeCache.available;
    if (esDedupeProbeInFlight) return esDedupeProbeInFlight;
    esDedupeProbeInFlight = (async () => {
        try {
            // maxRetries 0 + timeout tuong minh (nhu probe full-ES): mac dinh
            // client retry co backoff lam request dau khi ES down mat them
            // ~7-9s chi de roi vao fallback Mongo von da co san o catch duoi
            // (do test 100k 11/12). ES song thi getMapping tra nhu cu.
            const mapping = await esClient.indices.getMapping({ index: process.env.ELASTICSEARCH_INDEX || 'fb_ads_analyzer' },
                { requestTimeout: esSearchTimeoutMs(), maxRetries: 0 });
            const first = Object.values(mapping || {})[0];
            const props = first?.mappings?.properties || mapping?.mappings?.properties || {};
            const available = Boolean(props.is_group_rep);
            esDedupeProbeCache = { at: Date.now(), available };
            return available;
        } catch (e) {
            console.warn('[Search API] ES mapping probe lỗi, không lọc dedupe ở ES:', e.message);
            esDedupeProbeCache = { at: Date.now(), available: false };
            return false;
        } finally {
            esDedupeProbeInFlight = null;
        }
    })();
    return esDedupeProbeInFlight;
}

// Các field sort được phép (dùng chung cho handler + resolveSearchSort).
const ALLOWED_SORT_FIELDS = new Set(['score', 'trending_score', 'start_date', 'seen_count', 'analyzed_at', 'first_seen', 'last_seen', 'scaling_score', 'estimated_spend_usd', 'estimated_spend_max_usd', 'estimated_spend_min_usd', 'estimated_reach']);

// Param tinh chỉnh theo từng preset. Một preset dùng đường nhanh cờ khi
// user không truyền param nào, HOẶC mọi param đã truyền đều BẰNG đúng giá
// trị mặc định — trường hợp này hay gặp nhất: route FE luôn ép
// winner_min_days=7&winner_max_days=9, trước đây 2 param đó làm hasAnyParam
// bật đường tính trực tiếp ($or + nhiều range, 5-8s), dù ngưỡng y hệt mặc
// định. So sánh bằng giá trị, không so sự hiện diện, thì URL của FE đi
// đúng đường cờ (1 field boolean có index).
const PRESET_TUNING_KEYS = {
    new_ads: ['new_max_days'],
    ready_to_scale: ['scale_min_days', 'scale_max_days', 'scale_min_duplicates', 'scale_min_scaling_score'],
    weekly_winner: ['winner_min_days', 'winner_max_days', 'winner_min_duplicates', 'winner_min_score', 'winner_min_trending', 'winner_max_seen_age_days'],
};
const PRESET_ALIASES = { new: 'new_ads', scale: 'ready_to_scale', winner: 'weekly_winner' };

function presetUsesFlag(presetName, q) {
    const canonical = PRESET_ALIASES[presetName] || presetName;
    const keys = PRESET_TUNING_KEYS[canonical] || [];
    return keys.every((k) => q[k] === undefined || Number(q[k]) === FILTER_DEFAULTS[k]);
}

// ===== PRESET + TỪ KHÓA: MATCH CHỮ TRONG TẬP ỨNG VIÊN (30/11) =====
// Lỗi cũ: có từ khóa thì ES cắt top-N ID theo relevance TOÀN KHO (sàn 1000,
// trần 5000) rồi Mongo mới lọc preset trên tập đã cắt — ad thuộc preset
// nhưng nằm ngoài top-N theo chữ bị rớt oan (đo live 30/11: DB có 8 ad Sẵn
// sàng Scale chứa "gia dụng", web hiện 1; "dầu gội" + Scale/Bứt phá ra 0).
// Đường mới (chỉ combo preset đường cờ + từ khóa): lấy tập ứng viên theo
// query preset trước (tập nhỏ: Scale ~607, Bứt phá ~159, Ads mới ~61-83k),
// rồi chạy ES text search có lọc ids theo tập đó với size = số ứng viên
// (lấy đủ mọi hit trong tập, không còn trần relevance). ES doc _id ==
// ad_archive_id (analyzer sync bulk với _id: ad_archive_id) nên ids query
// khớp đúng tập ứng viên mà không phụ thuộc mapping field.
const PRESET_KEYWORD_CANDIDATE_MAX = 150000;
// Chunk khi gửi ID ứng viên vào ES: size mỗi request <= chunk (tránh vượt
// index.max_result_window mặc định 10000); gộp hit các chunk theo _score.
const PRESET_KEYWORD_ES_CHUNK = 10000;
const FLAG_PRESET_NAMES = new Set(['new_ads', 'ready_to_scale', 'weekly_winner']);

// Chỉ áp đường mới khi MỌI preset đều là preset đã biết VÀ đi đường cờ
// (schema.flags + presetUsesFlag). Preset lạ hoặc đường tính trực tiếp
// (có tuning param khác mặc định) -> giữ đường cũ 100%.
function presetKeywordFirstPath(q, schemaFlags) {
    if (!q || !schemaFlags) return false;
    const list = normalizePresetNames(q.filter);
    if (!list.length) return false;
    return list.every((p) => FLAG_PRESET_NAMES.has(p) && presetUsesFlag(p, q));
}

// MỞ RỘNG 04/12 (BUG-1): combo text + lọc nước/ngành (không preset) cũng
// đi đường ứng viên-trước. Lỗi cũ: text phổ biến ("a"/"sale") bị ES cắt
// top-1000 ID theo relevance TOÀN KHO rồi Mongo mới lọc nước+ngành trên
// tập đã cắt — tập top-1000 gần như không chứa ad VN+ngành nên ra 0
// (đo live 04/12: "a"+VN+Thời trang = 0 treo 20-30s, trong khi "giày"
// ít hit hơn trần nên ra 519). Ứng viên = query lọc Mongo trước (nước
// + ngành + tươi + rep + rank), rồi match chữ trong tập đó như preset.
// Chỉ mở rộng khi KHÔNG có preset: preset đường cờ đã vào qua
// presetKeywordFirstPath; preset đường tính trực tiếp giữ đường cũ 100%
// như quyết định #61. Không text / không bộ lọc thu hẹp -> đường cũ.
// 04/12 họ A: trigger mở từ nước/ngành sang mọi bộ lọc thu hẹp
// (hasNarrowingFilter) vì cơ chế cắt top-N gây 0 giả cho mọi combo.
// Có ít nhất 1 bộ lọc thu hẹp tập ứng viên (ngoài text/preset) không?
// Mở rộng 04/12 (họ A): đường cũ cắt top-N ID ES theo relevance TOÀN KHO
// rồi mới lọc ở Mongo, nên MỌI combo text + lọc (spend, trạng thái,
// ngày, domain...) đều có thể ra 0 giả khi text phổ biến — không riêng
// nước/ngành (đo live 04/12: "a"+VN+HIGH = 0 dù giao nhau >= 3 ad).
// Tập ứng viên vẫn bị chặn PRESET_KEYWORD_CANDIDATE_MAX và fallback
// đường cũ khi quá lớn, nên mở rộng trigger không đổi các combo lớn.
function hasNarrowingFilter(q) {
    if (!q || typeof q !== 'object') return false;
    if (normalizeCountryCodes(q.country).length) return true;
    if (normalizeIndustryValues(q.industry).length) return true;
    if (normalizeSpendTiers(q.estimated_spend).length) return true;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return true;
    if (q.is_active !== undefined && parseActiveParam(q.is_active) !== undefined) return true;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return true;
    if (isNonEmptyParam(q.domain) || isNonEmptyParam(q.page_name)) return true;
    if (isNonEmptyParam(q.level)) return true;
    if (normalizeFunnelValues(q.funnel).length) return true;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return true;
    if (isFiniteNumberParam(q.min_trending_score)) return true;
    return false;
}

function comboKeywordFirstPath(q, schemaFlags) {
    if (!q) return false;
    if (presetKeywordFirstPath(q, schemaFlags)) return true;
    if (normalizePresetNames(q.filter).length) return false;
    return hasNarrowingFilter(q);
}

// Gắn lọc ids (tập ứng viên) vào query text search ES, giữ nguyên phần
// should/minimum_should_match và filter sẵn có (is_group_rep khi dedupeEs).
function withIdsFilter(esQuery, ids) {
    if (!esQuery || typeof esQuery !== 'object' || !esQuery.bool) return esQuery;
    const bool = { ...esQuery.bool };
    const filter = Array.isArray(bool.filter) ? [...bool.filter] : (bool.filter ? [bool.filter] : []);
    filter.push({ ids: { values: (ids || []).map(String) } });
    bool.filter = filter;
    return { bool };
}

// Text search ES (strict -> token-AND như đường cũ) giới hạn trong tập ID
// ứng viên. Mỗi chunk 1 request (song song), size = số ID của chunk nên
// lấy đủ mọi hit trong tập; gộp hit theo _score giảm dần để giữ thứ hạng
// relevance toàn cục cho esRank. Trả { ids, total } (total = tổng hit ES
// trong tập ứng viên, qua track_total_hits từng chunk).
async function searchTextWithinCandidates(esClient, index, keyword, candidateIds, dedupeEs) {
    const chunks = [];
    for (let i = 0; i < candidateIds.length; i += PRESET_KEYWORD_ES_CHUNK) {
        chunks.push(candidateIds.slice(i, i + PRESET_KEYWORD_ES_CHUNK));
    }
    const runPass = async (query) => {
        // maxRetries 0 (giu requestTimeout mac dinh khi ES song): ES down
        // thi loi ngay de caller fallback, khong treo backoff retry.
        const responses = await Promise.all(chunks.map((chunk) => esClient.search({
            index,
            _source: ['ad_archive_id'],
            size: chunk.length,
            track_total_hits: true,
            query: withIdsFilter(query, chunk),
        }, { maxRetries: 0 })));
        const allHits = [];
        let total = 0;
        for (const resp of responses) {
            const hits = resp.hits?.hits || [];
            allHits.push(...hits);
            const t = resp.hits?.total;
            total += typeof t === 'number' ? t : (t?.value ?? hits.length);
        }
        return { allHits, total };
    };
    // Phrase-first: chỉ match đúng cụm; 0 hit mới rơi xuống token-AND (strict)
    // rồi non-strict như cũ. Total/id trả về là của lượt nào match.
    let { allHits, total } = await runPass(buildPhraseSearchQuery(keyword, dedupeEs));
    if (!allHits.length) ({ allHits, total } = await runPass(buildTextSearchQuery(keyword, true, dedupeEs)));
    if (!allHits.length) ({ allHits, total } = await runPass(buildTextSearchQuery(keyword, false, dedupeEs)));
    allHits.sort((a, b) => (b._score ?? 0) - (a._score ?? 0));
    const ids = [...new Set(allHits.map((hit) => hit?._source?.ad_archive_id || hit?._id).filter(Boolean).map(String))];
    return { ids, total };
}

// Ẩn ad giải trí/phim khỏi kết quả (mặc định BẬT; tắt bằng
// ?hide_entertainment=0, hoặc tự tắt khi user chọn ngành Giải trí &
// Game). Chỉ loại theo creative_rank=2 (creative_kind=entertainment/credit —
// bắt cả ad truyện/phim/tín dụng bị gán nhầm ngành khác, vd truyện ngôn tình
// gán beauty_health, ad vay gán fashion) mà KHÔNG loại theo industry: ad sản phẩm bị gán
// nhầm industry=entertainment (vd TV 'Full HD', 'phim cách nhiệt'
// nếu không có veto) vẫn ở lại vì rank của nó là 0/1. $ne khớp cả
// doc thiếu field nên doc cũ không bị loại oan — NHƯNG 16/11 chứng minh
// $ne làm planner bỏ index tốt, chọn index hẹp + FETCH ~459k doc rồi
// timeout 30s (site ra 0 cả ngày 16/11). Đổi sang $in: [0, 1] để Mongo
// bound được rank; đã kiểm chứng live: đếm $ne và $in đều ra 321.448
// (ép hint trên DB), nên 2 cách tương đương trên dữ liệu thật.
function hideEntertainmentEnabled(q, industryValues) {
    const v = q.hide_entertainment;
    if (v !== undefined && (v === '0' || v === 'false' || v === 'no' || v === 'off')) return false;
    if (Array.isArray(industryValues) && industryValues.includes('entertainment')) return false;
    return true;
}
function buildHideEntertainmentCondition() {
    return { creative_rank: { $in: [0, 1] } };
}
// Chặn cứng cờ bạc/lừa đảo (creative_rank 3/4, xem analyzer 17/11):
// KHÔNG BAO GIỜ hiện, kể cả khi tắt ẩn phim (?hide_entertainment=0).
// Dùng $in [0,1,2] (không dùng $ne) để Mongo bound được rank bằng index,
// cùng lý do như buildHideEntertainmentCondition (vụ $ne timeout 16/11).
function buildHideGamblingCondition() {
    return { creative_rank: { $in: [0, 1, 2] } };
}

// Ưu tiên ad mua sắm/bán sản phẩm (creative_rank 0) lên trước, ad thuần
// giải trí (rank 2) xuống sau, trong các preset. Mặc định BẬT; tắt bằng
// ?product_first=0. Sort tường minh của user vẫn được giữ làm sort thứ 2
// (trong cùng 1 rank thì xếp theo sort đó), không bị ghi đè.
function productFirstEnabled(q) {
    const v = q.product_first;
    if (v === undefined) return true;
    return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

// Sort cho /api/ads/search: rank trước (khi có preset + product_first
// VÀ doc đã có creative_rank — probe nói không có rank thì bỏ rank để
// preset không trả rỗng vì điều kiện $exists), rồi tới sort của preset
// hoặc sort tường minh. opts.hasCreativeRank mặc định true để test cũ
// và gọi trực tiếp không vỡ; handler truyền giá trị từ schema probe.
// sort_by lạ -> null -> fallback 'score'; sort_order nhận cả 'asc'/'desc',
// 'tăng dần'/'giảm dần'.
function resolveSearchSort(presets, q, opts) {
    const hasCreativeRank = !opts || opts.hasCreativeRank !== false;
    const presetList = normalizePresetNames(presets);
    const hasPreset = presetList.length > 0;
    const hasPresetPriority = opts && opts.hasPresetPriority === true;
    const presetSort = resolvePresetSort(presets, q.sort_by !== undefined);
    const normalizedField = q.sort_by !== undefined ? normalizeSortField(q.sort_by) : null;
    // sort_by=relevance: Mongo vẫn sort theo score (ổn định), thứ hạng ES
    // được áp lại ở handler bằng esRank (xem sortInfo.relevance).
    const relevanceRequested = normalizedField === 'relevance';
    const requestedSort = presetSort ? presetSort.field : (normalizedField || 'score');
    const requestedOrder = presetSort ? presetSort.order : normalizeSortOrder(q.sort_order);
    const safeSortField = ALLOWED_SORT_FIELDS.has(String(requestedSort)) ? String(requestedSort) : 'score';
    // Tie-break ổn định cho sort trending/scaling (preset winner/scale
    // mặc định lẫn sort tường minh): điểm trending/scaling hòa nhau rất
    // nhiều (số nguyên nhỏ) nên không tie-break thì phân trang Mongo
    // không xác định, trang sau có thể lặp/bỏ ad. Sau field chính:
    // score desc -> start_date desc -> ad_archive_id asc (duy nhất).
    // ES áp cùng thứ tự này (buildEsSort) nên ES/Mongo nhất quán.
    // Sort khác (start_date/score/spend/relevance...) giữ nguyên như cũ.
    const addTieBreaks = (sortOptions) => {
        if (safeSortField === 'trending_score' || safeSortField === 'scaling_score') {
            if (!('score' in sortOptions)) sortOptions.score = -1;
            if (!('start_date' in sortOptions)) sortOptions.start_date = -1;
            sortOptions.ad_archive_id = 1;
        }
        return sortOptions;
    };
    if (hasPreset && (hasCreativeRank || hasPresetPriority) && productFirstEnabled(q)) {
        // Ưu tiên preset trước: preset_priority (sản phẩm lên trước,
        // giải trí xuống sau), rồi creative_rank, rồi sort của preset.
        // Chỉ đưa key nào probe đã xác nhận có trên doc vào sort để
        // không làm preset trả rỗng khi analyzer chưa chạy lại.
        const sortOptions = {};
        if (hasPresetPriority) sortOptions.preset_priority = 1;
        if (hasCreativeRank) sortOptions.creative_rank = 1;
        sortOptions[safeSortField] = requestedOrder;
        return { sortOptions: addTieBreaks(sortOptions), rankFirst: true, relevance: relevanceRequested };
    }
    return { sortOptions: addTieBreaks({ [safeSortField]: requestedOrder }), rankFirst: false, relevance: relevanceRequested };
}

// Bug 4 (26/11): sort "Điểm Scaling" thuần (không preset) không qua
// buildPresetConditions nên không có REAL_THUMBNAIL_COND — điểm scaling
// tích lũy theo thời gian đẩy ad cũ/Paused/ảnh hết hạn lên top (retest
// 26/11: 0/10 ảnh thật, 20/20 trang 1 placeholder). Khi sort cuối cùng
// là scaling_score mà KHÔNG có preset nào, ép thêm điều kiện ảnh thật
// như preset ready_to_scale. Có preset thì giữ nguyên ngữ nghĩa preset
// (ready_to_scale/weekly_winner đã tự ép ảnh; new_ads không ép).
function shouldForceThumbnailForScalingSort(sortInfo, presetList) {
    if (!sortInfo || !sortInfo.sortOptions || typeof sortInfo.sortOptions !== 'object') return false;
    if (Array.isArray(presetList) && presetList.length) return false;
    return Object.prototype.hasOwnProperty.call(sortInfo.sortOptions, 'scaling_score');
}

// Query ĐẾM: bỏ điều kiện $exists trên field rank (preset_priority /
// creative_rank) khỏi bản sao của query — $exists chặn COUNT_SCAN nên đếm
// phải FETCH toàn bộ doc khớp (đo thực tế trên VM: đếm new_ads có $exists
// 12.2s, bỏ $exists 0.15s, cùng total 82.861). Chỉ bỏ đúng 2 field rank và
// chỉ khi field đó có trong sortOptions (tức probe đã xác nhận field triển
// khai — đúng trạng thái khiến $exists được thêm vào query). Mọi điều kiện
// khác (kể cả $exists khác, $or, $and lồng) giữ nguyên; query gốc không
// đổi nên danh sách trả về giữ nguyên điều kiện $exists. Sau 1 lượt
// analyzer FULL mọi doc đều có cả 2 field nên total đếm == số dòng list;
// doc cũ thiếu field (nếu còn) chỉ làm total cao hơn chút, không ảnh
// hưởng danh sách. Không bao giờ trả về query rỗng: nếu lọc xong $and
// rỗng thì giữ nguyên query gốc.
function stripCountExistsConditions(query, sortOptions) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) return query;
    const rankFields = [];
    if (sortOptions && 'preset_priority' in sortOptions) rankFields.push('preset_priority');
    if (sortOptions && 'creative_rank' in sortOptions) rankFields.push('creative_rank');
    if (!rankFields.length) return query;
    const isExistsTrue = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && v.$exists === true;
    const isRankExists = (c) => {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        return keys.length === 1 && rankFields.includes(keys[0]) && isExistsTrue(c[keys[0]]);
    };
    let changed = false;
    const out = { ...query };
    if (Array.isArray(query.$and)) {
        const rest = query.$and.filter((c) => !isRankExists(c));
        if (rest.length === 0) return query;
        if (rest.length !== query.$and.length) { out.$and = rest; changed = true; }
    }
    for (const f of rankFields) {
        if (isExistsTrue(query[f])) { delete out[f]; changed = true; }
    }
    return changed ? out : query;
}

// Đếm tổng cho /api/ads/search: giới hạn 30s như cũ.
const COUNT_MAX_TIME_MS = 30000;
// List search: chặn find() tối đa 20s (FE timeout 25s) — từ vô nghĩa rơi sang
// regex Mongo COLLSCAN từng kẹt >30s (test 20/11: xyzabc123). Hết giờ thì
// handler trả 500 có giới hạn thay vì treo vô hạn.
const SEARCH_FIND_MAX_TIME_MS = 20000;
// Index phục vụ đếm khi lọc đúng 1 nước (xem isCountryAloneCount).
const COUNTRY_ALONE_COUNT_INDEX = 'idx_countries_rep_start';
// Index phục vụ đếm khi lọc đúng 1 ngành (xem isIndustryAloneCount).
const INDUSTRY_ALONE_COUNT_INDEX = 'idx_industry_rep_start';
// Index phục vụ đếm khi lọc OTHER + mức chi tiêu (xem isOtherSpendCount).
const OTHER_SPEND_COUNT_INDEX = 'idx_other_rep_start';
// Index phục vụ đếm khi lọc 1 nước + preset Ad mới (xem isCountryNewAdsCount).
const COUNTRY_NEW_ADS_COUNT_INDEX = 'idx_new_ad_rep_country_start';
// Index phục vụ đếm khi lọc 1 ngành + mức chi tiêu (xem isIndustrySpendCount).
const INDUSTRY_SPEND_COUNT_INDEX = 'idx_industry_rep_start';
// Index phục vụ đếm khi lọc 1 nước + 1 ngành (+ mức chi tiêu tùy chọn):
// tập ngành nhỏ hơn tập nước nhiều (vd Thời trang VN 25k vs VN 140k) nên
// quét index ngành rồi FETCH kiểm tra nước/spend rẻ hơn (xem
// isCountryIndustryCount).
const COUNTRY_INDUSTRY_COUNT_INDEX = 'idx_industry_rep_start';
// Index phục vụ đếm khi lọc 1 nước + mức chi tiêu (xem isCountrySpendCount).
const COUNTRY_SPEND_COUNT_INDEX = 'idx_countries_rep_start';
// Index phục vụ đếm/lấy ứng viên khi lọc có mức chi tiêu (xem
// isCountryIndustrySpendCount, resolveCandidateFindHint): estimated_spend đứng
// đầu key nên chỉ quét lát HIGH thay vì FETCH toàn bộ ad VN / toàn bộ ad ngành.
// ĐÃ TỒN TẠI từ 26/11 (không cần tạo index mới, không tốn slot 64) nhưng chưa
// từng được hint ở đâu trong searchApi — chỉ được nhắc trong 1 comment.
const SPEND_TIER_COUNT_INDEX = 'idx_spend_tier_rep_start';
// Index compound (nước, mức chi tiêu) cho đếm VN+spend (xem isVietnamSpendCount):
// key {countries_lower, estimated_spend, is_group_rep, creative_rank,
// start_date, last_seen} — đếm covered, chỉ quét lát (VN, tier), không FETCH
// kiểm tra nước như idx_spend_tier_rep_start. ĐÃ CÓ trong create-indexes.js
// từ 12/11 (redefine 17/11, PR #46) nhưng KHÔNG có trong analyzer.js
// ensureIndexes — phải kiểm chứng live bằng getIndexes() trước khi tin
// (xem README gói fix 09/12). Hint sai tên index -> countSearchTotal
// fallback không hint nên an toàn cả khi index chưa có trên DB.
const COUNTRY_SPEND_TIER_COUNT_INDEX = 'idx_country_spend_tier_rep_start';
// Index compound (nước, ngành) cho đếm 1 nước + 1 ngành (+ spend tùy chọn),
// xem isCountryIndustrySpendCount: key {countries_lower, industry,
// is_group_rep, creative_rank, start_date, last_seen} — đếm quét lát
// (nước, ngành) đã biết nhỏ (~19-28k ad VN/ngành, đo 09/12), chỉ FETCH
// kiểm tra spend trong lát đó. Cũng đã có trong create-indexes.js từ 12/11
// (redefine 17/11), cũng KHÔNG có trong analyzer.js ensureIndexes — kiểm
// chứng live bằng getIndexes() (xem README gói fix 09/12).
const COUNTRY_INDUSTRY_COMPOUND_INDEX = 'idx_country_industry_rep_start';

function isNonEmptyParam(v) {
    if (v === undefined || v === null) return false;
    if (typeof v === 'string') return v.trim() !== '';
    if (Array.isArray(v)) return v.some((x) => isNonEmptyParam(x));
    return true;
}
// Param số rỗng (min_score=) là VẮNG MẶT, không phải 0: Number('') === 0
// từng biến min_score= thành {score: {$gte: 0}} (và tắt count hint),
// min_spend_usd= thành {$gte: 0} đẩy tier vào $and.
function numberParamOrNaN(v) {
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return NaN;
    return Number(v);
}
function isFiniteNumberParam(v) {
    return Number.isFinite(numberParamOrNaN(v));
}

// Đếm VN một mình (18/11): planner chọn SAI index cho câu đếm lọc 1 nước
// (explain live: idx_other_rep_start, FETCH 355.817 doc, 203 giây) thay vì
// idx_countries_rep_start (COUNT_SCAN ~2,4s cho 140.429 ad VN) — xóa plan
// cache rồi vẫn chọn sai nên phải hint. Chỉ hint khi query lọc ĐÚNG 1 nước
// và không kèm filter nào khác. Scope hẹp là cố ý: combo nước+spend
// (idx_country_spend_tier_rep_start), nước+ngành
// (idx_country_industry_rep_start), preset (idx_winner_rep_combo, ...) có
// index riêng và planner đang chọn đúng cho chúng — hint bừa sẽ làm chậm
// chúng. Country='other' không có countries_lower nên tự loại (OTHER dùng
// idx_other_rep_start, đúng index của nó).
// Kiểm tra 2 lớp: (1) param q — không filter nào khác có hiệu lực;
// (2) cấu trúc countQuery — top-level chỉ có countries_lower (+ $and mặc
// định) và mọi nhánh $and đều là điều kiện mặc định (rep / tươi / ẩn rank),
// để một filter lạ nào đó lọt qua lớp (1) cũng không hint sai.
function isCountryAloneCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 mã nước, không phải 'other'.
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] === 'other') return false;
    // (1b) Không filter nào khác có hiệu lực. min/max_spend_usd cũng chặn:
    // buildSpendCondition tạo điều kiện chỉ từ 2 số này (không cần tier).
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (normalizeSpendTiers(q.estimated_spend).length) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    if (normalizeIndustryValues(q.industry).length) return false;
    // (2a) countQuery phải có countries_lower dạng object ($in các bí danh).
    const cl = countQuery.countries_lower;
    if (!cl || typeof cl !== 'object' || Array.isArray(cl)) return false;
    // (2b) Top-level chỉ được có countries_lower và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'countries_lower' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and phải là điều kiện mặc định của search list:
    // is_group_rep, last_seen tươi, hoặc creative_rank $in (ẩn phim/cờ bạc).
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        return false;
    }
    return true;
}

// Đếm ngành một mình (20/11): cùng shape lỗi như đếm VN 18/11 — câu đếm lọc
// 1 ngành là $and {industry, is_group_rep, last_seen tươi, creative_rank $in}
// nhưng idx_industry_rep_start cũ không có creative_rank nên planner phải
// FETCH từng doc để lọc rank (Làm đẹp 36.516 ad tải 15-30s, Thời trang 24.885
// ad tải 10-25s ngày 20/11; hôm 19/11 Thời trang còn <5s — tập ad tươi nở
// thêm sau #51 + bot quét căng 100k+ ad nên chi phí FETCH vượt ngưỡng).
// Sau khi redefine index (creative_rank thứ 3) thì hint ép planner dùng đúng
// index đó cho COUNT. Scope hẹp như VN: chỉ hint khi lọc ĐÚNG 1 ngành và
// không kèm filter nào khác (combo ngành+nước có idx_country_industry_rep_start
// riêng, preset có index riêng, planner đang chọn đúng cho chúng).
// Kiểm tra 2 lớp như isCountryAloneCount: (1) param q, (2) cấu trúc countQuery.
function isIndustryAloneCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 giá trị ngành.
    const values = normalizeIndustryValues(q.industry);
    if (values.length !== 1) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (normalizeSpendTiers(q.estimated_spend).length) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    if (normalizeCountryCodes(q.country).length) return false;
    // (2a) countQuery phải có industry dạng object ($in các giá trị).
    const ind = countQuery.industry;
    if (!ind || typeof ind !== 'object' || Array.isArray(ind)) return false;
    // (2b) Top-level chỉ được có industry và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'industry' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and phải là điều kiện mặc định của search list:
    // is_group_rep, last_seen tươi, hoặc creative_rank $in (ẩn phim/cờ bạc).
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        return false;
    }
    return true;
}

// Đếm OTHER + mức chi tiêu (bug 2, retest 26/11 vẫn kẹt "Đang đếm..."):
// câu đếm gồm {filter_signals.is_other: true, estimated_spend: {$in},
// is_group_rep, last_seen tươi, creative_rank $in} — mọi field đều nằm
// trong idx_other_rep_start {is_group_rep, is_other, creative_rank,
// start_date, last_seen, estimated_spend} nên đếm covered được. Nhưng
// planner có thể chọn idx_spend_tier_rep_start (estimated_spend đứng
// đầu) rồi FETCH từng doc để kiểm tra is_other (field không có trong
// index đó) — spend một mình nhanh, OTHER một mình nhanh, combo kẹt.
// Ép hint idx_other_rep_start cho đúng combo này, cùng mẫu 2 lớp kiểm
// tra như đếm VN/ngành một mình. CHỈ áp cho câu ĐẾM; list find() giữ
// nguyên planner (đo lại bằng explain sau deploy trước khi đụng find).
function isOtherSpendCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng nước 'other' và có ít nhất 1 mức chi tiêu (tier).
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] !== 'other') return false;
    if (!normalizeSpendTiers(q.estimated_spend).length) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    if (normalizeIndustryValues(q.industry).length) return false;
    // (2a) countQuery phải có cờ is_other=true và estimated_spend $in.
    if (countQuery['filter_signals.is_other'] !== true) return false;
    const spend = countQuery.estimated_spend;
    if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return false;
    if (!Array.isArray(spend.$in) || !spend.$in.length) return false;
    // (2b) Top-level chỉ được có is_other, estimated_spend và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'filter_signals.is_other' && k !== 'estimated_spend' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and phải là điều kiện mặc định của search list.
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        return false;
    }
    return true;
}


// Đếm OTHER + 1 ngành (bug 10/12: OTHER+home_living chỉ 2.652 ad nhưng đếm
// ~30s): câu đếm gồm {filter_signals.is_other: true, $and: [is_group_rep,
// last_seen tươi, creative_rank $in, industry $in]}. Không predicate nào
// fire cho shape này (isCountryIndustryCount loại 'other'; isIndustryAloneCount
// đòi không lọc nước + industry top-level mà handler không bao giờ tạo;
// isOtherSpendCount đòi spend) nên đếm chạy không hint, planner có thể quét
// lát OTHER ~321k rồi FETCH từng doc kiểm industry (field không có trong
// idx_other_rep_start). Ép hint idx_industry_rep_start: lát ngành nhỏ hơn
// nhiều so với lát OTHER, mọi field trừ is_other đều nằm trong index đó
// (chỉ is_other cần FETCH từng doc). CHỈ áp cho câu ĐẾM; list find() giữ
// nguyên planner (đo lại bằng explain sau deploy trước khi đụng find).
function isOtherIndustryCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng nước 'other' + đúng 1 ngành, KHÔNG spend.
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] !== 'other') return false;
    if (normalizeIndustryValues(q.industry).length !== 1) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (normalizeSpendTiers(q.estimated_spend).length) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    // (2a) countQuery phải có cờ is_other=true top-level.
    if (countQuery['filter_signals.is_other'] !== true) return false;
    // (2b) Top-level chỉ được có is_other và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'filter_signals.is_other' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and là điều kiện mặc định, cộng đúng 1 nhánh industry.
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    let industryBranches = 0;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        if (keys[0] === 'industry') {
            const v = c.industry;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            industryBranches++;
            continue;
        }
        return false;
    }
    return industryBranches === 1;
}

// Đếm 1 nước + preset Ad mới (29/11): explain live cho thấy planner chọn
// idx_countries_rep_start rồi FETCH 158.680 doc VN để kiểm tra is_new_ad
// (đếm 92,6s > trần 30s -> total=null -> FE kẹt "Đang đếm..."). Sau khi
// redefine idx_new_ad_rep_country_start thêm creative_rank + last_seen
// vào cuối, mọi field của câu đếm đều nằm trong index đó -> đếm covered
// được. Ép hint đúng combo này, cùng mẫu 2 lớp như các hint đếm trước.
// Chỉ đường cờ (presetUsesFlag): đường tính trực tiếp dùng duration_days
// không nằm trong index nên không hint. CHỈ áp cho câu ĐẾM.
function isCountryNewAdsCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 mã nước (không phải 'other') + đúng 1 preset new_ads đường cờ.
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] === 'other') return false;
    const presets = normalizePresetNames(q.filter);
    if (presets.length !== 1 || presets[0] !== 'new_ads') return false;
    if (!presetUsesFlag('new_ads', q)) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (normalizeSpendTiers(q.estimated_spend).length) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizeIndustryValues(q.industry).length) return false;
    // (2a) countQuery phải có countries_lower dạng object ($in các bí danh).
    const cl = countQuery.countries_lower;
    if (!cl || typeof cl !== 'object' || Array.isArray(cl)) return false;
    // (2b) Top-level chỉ được có countries_lower và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'countries_lower' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and phải là điều kiện mặc định, cộng đúng 1 nhánh
    // cờ is_new_ad=true (preset đường cờ đẩy vào $and qua andConds).
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    let newAdBranches = 0;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        if (keys[0] === 'filter_signals.is_new_ad') {
            if (c['filter_signals.is_new_ad'] !== true) return false;
            newAdBranches++;
            continue;
        }
        return false;
    }
    return newAdBranches === 1;
}

// Đếm 1 ngành + mức chi tiêu (29/11): explain live — đếm 117,5s vì
// không index nào chứa cả industry + estimated_spend (planner FETCH
// hàng chục nghìn doc); phần list chỉ 248ms nên thẻ chậm trên web là do
// FE chờ đếm. Sau khi append estimated_spend vào cuối
// idx_industry_rep_start, câu đếm covered được (industry equality ở đầu
// index, các field còn lại lọc trong index). Lưu ý shape thật của
// handler: industry nằm trong $and (andConds), estimated_spend
// top-level (Object.assign từ buildSpendCondition). CHỈ áp cho câu ĐẾM.
function isIndustrySpendCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 giá trị ngành + có ít nhất 1 mức chi tiêu (tier).
    const values = normalizeIndustryValues(q.industry);
    if (values.length !== 1) return false;
    if (!normalizeSpendTiers(q.estimated_spend).length) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    if (normalizeCountryCodes(q.country).length) return false;
    // (2a) countQuery phải có estimated_spend $in ở top-level.
    const spend = countQuery.estimated_spend;
    if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return false;
    if (!Array.isArray(spend.$in) || !spend.$in.length) return false;
    // (2b) Top-level chỉ được có estimated_spend và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'estimated_spend' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and phải là điều kiện mặc định, cộng đúng 1 nhánh
    // industry $in (handler đẩy industryCond vào $and qua andConds).
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    let industryBranches = 0;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        if (keys[0] === 'industry') {
            const v = c.industry;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            industryBranches++;
            continue;
        }
        return false;
    }
    return industryBranches === 1;
}

// Đếm 1 nước cụ thể + 1 ngành (+ mức chi tiêu tùy chọn), không text/preset
// (họ A 04/12: VN+home_living+HIGH không text đếm treo >90s "Đang đếm..."
// vì không predicate nào khớp shape 3 chiều, planner quét sai index).
// Hint index ngành: tập ngành nhỏ hơn tập nước (xem const ở trên).
// 'other' bị loại: shape is_other khác (cờ filter_signals.is_other),
// giữ nguyên hành vi cũ cho OTHER+ngành+spend.
function isCountryIndustryCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 mã nước cụ thể + đúng 1 ngành.
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] === 'other') return false;
    if (normalizeIndustryValues(q.industry).length !== 1) return false;
    // (1b) Không filter nào khác có hiệu lực (spend tier được phép).
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    // (2a) countQuery: countries_lower object; estimated_spend $in nếu có tier.
    const cl = countQuery.countries_lower;
    if (!cl || typeof cl !== 'object' || Array.isArray(cl)) return false;
    const hasTier = normalizeSpendTiers(q.estimated_spend).length > 0;
    const spend = countQuery.estimated_spend;
    if (hasTier) {
        if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return false;
        if (!Array.isArray(spend.$in) || !spend.$in.length) return false;
    } else if (spend !== undefined) return false;
    // (2b) Top-level chỉ được có countries_lower, estimated_spend và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'countries_lower' && k !== 'estimated_spend' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and là điều kiện mặc định, cộng đúng 1 nhánh industry.
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    let industryBranches = 0;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        if (keys[0] === 'industry') {
            const v = c.industry;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            industryBranches++;
            continue;
        }
        return false;
    }
    return industryBranches === 1;
}

// Đếm 1 nước cụ thể + mức chi tiêu (không ngành/text/preset) — cùng họ A:
// shape này trước đây không có hint nên planner tự chọn index.
function isCountrySpendCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 mã nước cụ thể + có ít nhất 1 mức chi tiêu (tier).
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] === 'other') return false;
    if (!normalizeSpendTiers(q.estimated_spend).length) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    if (normalizeIndustryValues(q.industry).length) return false;
    // (2a) countQuery: countries_lower object + estimated_spend $in.
    const cl = countQuery.countries_lower;
    if (!cl || typeof cl !== 'object' || Array.isArray(cl)) return false;
    const spend = countQuery.estimated_spend;
    if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return false;
    if (!Array.isArray(spend.$in) || !spend.$in.length) return false;
    // (2b) Top-level chỉ được có countries_lower, estimated_spend và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'countries_lower' && k !== 'estimated_spend' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and là điều kiện mặc định.
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        return false;
    }
    return true;
}

// Đếm VN + mức chi tiêu (không ngành/text/preset) — follow-up của #66,
// SỬA 09/12 (fix-search-hangs): #67 đã deploy (md5 c35cf448 xác nhận trên VM
// 17:44 09/12) nhưng live test sau FULL 17:35-17:43 cho thấy VN+HIGH/MEDIUM
// VẪN treo >75s ở "Đang đếm...", trong khi VN+LOW về 4.342 ad. Gốc: hint
// spend-first (#67) vẫn chưa đủ — idx_spend_tier_rep_start không có
// countries_lower trong key nên đếm phải FETCH từng doc trong lát tier TOÀN
// CỤC để kiểm tra nước; lát HIGH/MEDIUM toàn cục quá lớn nên không xong
// trong 30s (lát LOW nhỏ nên lọt). Hint đúng là index compound
// idx_country_spend_tier_rep_start {countries_lower, estimated_spend, ...}:
// đếm covered, chỉ quét lát (VN, tier). Index này đã có trong
// create-indexes.js từ 12/11 (redefine 17/11) nhưng KHÔNG có trong
// analyzer.js ensureIndexes — kiểm chứng live bằng getIndexes(); nếu chưa
// có trên DB thì tạo theo lệnh trong README gói fix 09/12 (kiểm tra slot
// 64 trước). Hint sai tên -> countSearchTotal fallback không hint nên
// patch này không thể làm tệ hơn trải nghiệm hiện tại.
// CHỈ áp cho VN: VN là nước duy nhất đã chứng minh timeout (206k ad);
// nước nhỏ giữ hint nước cũ vì lát nước của chúng nhỏ hơn lát tier toàn
// cục, đổi hint có thể làm chậm hơn.
function isVietnamSpendCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 mã nước, phải là VN + có ít nhất 1 mức chi tiêu (tier).
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] !== 'vn') return false;
    if (!normalizeSpendTiers(q.estimated_spend).length) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    if (normalizeIndustryValues(q.industry).length) return false;
    // (2a) countQuery: countries_lower object + estimated_spend $in.
    const cl = countQuery.countries_lower;
    if (!cl || typeof cl !== 'object' || Array.isArray(cl)) return false;
    const spend = countQuery.estimated_spend;
    if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return false;
    if (!Array.isArray(spend.$in) || !spend.$in.length) return false;
    // (2b) Top-level chỉ được có countries_lower, estimated_spend và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'countries_lower' && k !== 'estimated_spend' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and là điều kiện mặc định.
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        return false;
    }
    return true;
}

// Đếm 1 nước + 1 ngành + mức chi tiêu (combo 7: VN + home_living + HIGH) —
// cùng shape với isCountryIndustryCount nhưng BẮT BUỘC có spend tier.
// SỬA 09/12 (fix-search-hangs): hint cũ (#66) sang idx_spend_tier_rep_start
// (spend đứng đầu) KHÔNG đủ — live test sau FULL 17:35-17:43: đếm combo này
// treo >75s, list về 0. Gốc: index spend-first không có countries_lower lẫn
// industry trong key nên đếm phải FETCH từng doc trong lát HIGH toàn cục để
// kiểm tra nước+ngành. Hint đúng là index compound
// idx_country_industry_rep_start {countries_lower, industry, is_group_rep,
// creative_rank, start_date, last_seen}: đếm chỉ quét lát (nước, ngành) đã
// biết nhỏ (VN+home_living 23.741 ad, đo 09/12), chỉ FETCH kiểm tra spend
// trong lát đó. Index này đã có trong create-indexes.js từ 12/11 (redefine
// 17/11) nhưng KHÔNG có trong analyzer.js ensureIndexes — kiểm chứng live
// bằng getIndexes() (xem README gói fix 09/12). Kiểm tra 2 lớp như
// isCountryIndustryCount.
function isCountryIndustrySpendCount(q, countQuery) {
    if (!q || typeof q !== 'object') return false;
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    // (1a) Đúng 1 mã nước cụ thể + đúng 1 ngành + có ít nhất 1 mức chi tiêu.
    const codes = normalizeCountryCodes(q.country);
    if (codes.length !== 1 || codes[0] === 'other') return false;
    if (normalizeIndustryValues(q.industry).length !== 1) return false;
    if (!normalizeSpendTiers(q.estimated_spend).length) return false;
    // (1b) Không filter nào khác có hiệu lực.
    if (isNonEmptyParam(q.text)) return false;
    if (isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to)) return false;
    if (isNonEmptyParam(q.level)) return false;
    if (isFiniteNumberParam(q.min_spend_usd) || isFiniteNumberParam(q.max_spend_usd)) return false;
    if (isFiniteNumberParam(q.min_score) || isFiniteNumberParam(q.max_score)) return false;
    if (isFiniteNumberParam(q.min_trending_score)) return false;
    if (normalizeFunnelValues(q.funnel).length) return false;
    if (isNonEmptyParam(q.scaling_level)) return false;
    if (isNonEmptyParam(q.page_name)) return false;
    if (isNonEmptyParam(q.domain)) return false;
    if (q.is_active !== undefined) return false;
    if (normalizePresetNames(q.filter).length) return false;
    // (2a) countQuery: countries_lower object; estimated_spend $in bắt buộc.
    const cl = countQuery.countries_lower;
    if (!cl || typeof cl !== 'object' || Array.isArray(cl)) return false;
    const spend = countQuery.estimated_spend;
    if (!spend || typeof spend !== 'object' || Array.isArray(spend)) return false;
    if (!Array.isArray(spend.$in) || !spend.$in.length) return false;
    // (2b) Top-level chỉ được có countries_lower, estimated_spend và $and.
    for (const k of Object.keys(countQuery)) {
        if (k !== 'countries_lower' && k !== 'estimated_spend' && k !== '$and') return false;
    }
    // (2c) Mọi nhánh $and là điều kiện mặc định, cộng đúng 1 nhánh industry.
    const ands = countQuery.$and;
    if (!Array.isArray(ands) || !ands.length) return false;
    let industryBranches = 0;
    for (const c of ands) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
        const keys = Object.keys(c);
        if (keys.length !== 1) return false;
        if (keys[0] === 'is_group_rep') { if (c.is_group_rep !== true) return false; continue; }
        if (keys[0] === 'last_seen') {
            const v = c.last_seen;
            if (!v || typeof v !== 'object' || !Number.isFinite(v.$gte)) return false;
            continue;
        }
        if (keys[0] === 'creative_rank') {
            const v = c.creative_rank;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            continue;
        }
        if (keys[0] === 'industry') {
            const v = c.industry;
            if (!v || typeof v !== 'object' || !Array.isArray(v.$in) || !v.$in.length) return false;
            industryBranches++;
            continue;
        }
        return false;
    }
    return industryBranches === 1;
}

// Đếm trên tập ad_archive_id $in (đường text qua ES): hint index unique để
// Mongo point-lookup từng ID thay vì quét lát nước/ngành rồi FETCH kiểm tra
// membership (BUG-4: đếm $in + is_new_ad từng 20-40s). Chỉ fire khi $in
// không rỗng; mọi shape không $in giữ nguyên thứ tự predicate cũ.
function isArchiveIdInCount(q, countQuery) {
    if (!countQuery || typeof countQuery !== 'object' || Array.isArray(countQuery)) return false;
    const ids = countQuery.ad_archive_id;
    return !!ids && typeof ids === 'object' && !Array.isArray(ids) && Array.isArray(ids.$in) && ids.$in.length > 0;
}


// ===== HINT RESOLVER DÙNG CHUNG LIST + COUNT + CANDIDATE (11/12/2026) =====
// Vì sao: (1) list không-text trước đây KHÔNG BAO GIỜ có hint — với ~61
// index trên analyzed_ads, planner phải chạy thử (trial) rất nhiều plan
// mỗi khi shape chưa có trong plan cache (restart/FULL/plan cache bị đẩy):
// mock 100k đo được list LA+sort scaling 4.437ms khi không hint so với
// ~10ms khi hint đúng index, cùng tập kết quả; (2) 2 hint count cũ khóa
// nước nhỏ vào index thiếu field lọc (nước+ngành -> index ngành không có
// countries_lower; nước+spend ngoài VN -> index nước không có
// estimated_spend) nên count phải FETCH lát toàn cục/lát nước; (3) mọi
// combo preset+filter thêm/active/date/full bộ lọc mất hint hoàn toàn.
// Resolver này chọn index theo shape THẬT của query (cờ preset đọc từ
// query, không đoán từ param), riêng cho 'list' (ưu tiên index cho sẵn
// thứ tự sort để dừng ở limit) và 'count' (ưu tiên lát hẹp/covered).
// Không đổi query/ngữ nghĩa: hint chỉ đổi đường đi. Index thiếu/đổi tên
// -> caller fallback không hint (trừ timeout, không chạy lại cho chậm gấp
// đôi). Shape không chắc (nhiều nước, $or chữ, OTHER+nước, preset tuned
// có $or...) trả null để planner tự chọn như cũ. scaling_level KHÔNG xét:
// param đó không vào query (đã bỏ 26/11) nên không có lý do tắt hint.
// Các predicate is*Count cũ giữ lại cho tương thích test, không còn quyết
// định hint.
const NEW_AD_COMBO_INDEX = 'idx_new_ad_rep_combo';
const SCALE_COMBO_INDEX = 'idx_scale_rep_combo';
const WINNER_COMBO_INDEX = 'idx_winner_rep_combo';
const OTHER_REP_INDEX = 'idx_other_rep_start';
const PAGE_REP_INDEX = 'idx_page_rep_start';
const DOMAIN_REP_INDEX = 'idx_domain_rep_start';
const GROUP_REP_START_INDEX = 'idx_group_rep_last_seen_start';
// Sort thủ công không preset/không lọc hẹp: quét index sort tới limit rẻ
// hơn FETCH+SORT toàn bộ lát nước (chi phí ~ limit/mật độ, không ~ cỡ nước).
const MANUAL_SORT_INDEXES = {
    scaling_score: 'idx_scaling_score_rep_start',
    estimated_spend_usd: 'idx_group_rep_spend',
    estimated_reach: 'reach_sort',
    trending_score: 'trending_sort',
};
// $exists khi sort rankFirst: chỉ preset_priority. creative_rank đã bị
// bound bởi {creative_rank: {$in: [0,1]}} (hoặc [0,1,2]) trong cùng query
// nên $exists của nó thừa về mặt logic — bỏ để index bound được rank sạch.
const RANK_FIRST_EXISTS_FIELDS = ['preset_priority'];

function queryFlagPresets(query, q) {
    const flags = [];
    const map = { 'filter_signals.is_new_ad': 'new_ads', 'filter_signals.is_ready_to_scale': 'ready_to_scale', 'filter_signals.is_weekly_winner': 'weekly_winner' };
    if (query && Array.isArray(query.$and)) {
        for (const c of query.$and) for (const k of Object.keys(map)) if (c && c[k] === true) flags.push(map[k]);
        return flags;
    }
    // Gọi không kèm query (test cũ): suy từ param như trước.
    return normalizePresetNames(q && q.filter).filter((p) => FLAG_PRESET_NAMES.has(p) && presetUsesFlag(p, q));
}
function hasBlockingOr(node) {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasBlockingOr);
    if (Array.isArray(node.$or)) {
        const domainOr = node.$or.every((b) => b && typeof b === 'object'
            && Object.keys(b).length === 1 && ('domain_lower' in b || 'domain' in b));
        if (!domainOr) return true;
    }
    return Object.values(node).some((v) => v && typeof v === 'object' && !(v instanceof RegExp) && hasBlockingOr(v));
}

// Ngành preset_priority=0 (analyzer.js PRESET_PRIORITY_INDUSTRIES). Combo
// new xếp (preset_priority, rank, start) nên lọc 1 ngành KHÔNG thuộc nhóm
// này buộc phải quét qua toàn bộ lát priority 0 trước khi gặp doc đầu tiên
// (mock 100k: LA+new+pets k5.025, VN+new+gambling k5.062; lát compound
// k73/k85) — chi phí đó lớn theo cỡ kho, không theo limit. Ngành priority 0
// thì combo bắt đầu đúng lát cần thiết.
const NEW_COMBO_PRIORITY_INDUSTRIES = new Set(['beauty_health', 'fashion', 'home_living', 'food_beverage', 'toys', 'plants']);

function resolveSearchHint(q, query, sortOptions, mode) {
    if (!q || typeof q !== 'object') return null;
    if (query && (query.ad_archive_id !== undefined || hasBlockingOr(query))) return null;
    // Query search thật luôn có $and (rep/tươi/rank); shape lạ ngoài route
    // thì không hint.
    if (query && !Array.isArray(query.$and)) return null;
    // Mọi index resolver chọn đều có is_group_rep trong key. dedupe=0 (hoặc
    // schema chưa có rep) làm field đó vắng trong query: index không còn
    // cho sẵn thứ tự sort và list phải SORT cả lát (mock: plain dedupe=0
    // k100.000/d100.000, VN dedupe=0 k25.382 so với planner k100). Không
    // rep thì không hint, để planner như cũ.
    const hasRep = !query || query.$and.some((c) => c && c.is_group_rep === true);
    if (!hasRep && mode === 'list') return null;
    const codes = normalizeCountryCodes(q.country);
    if (codes.length > 1) return null;
    const specific = codes.length === 1 && codes[0] !== 'other';
    const other = codes.length === 1 && codes[0] === 'other';
    // VN là nước cụ thể duy nhất có lát đủ lớn để quét theo limit/mật độ
    // thắng FETCH cả lát; nước cụ thể còn lại đi lát compound (xem dưới).
    // Đây là giả định phân phối, phải verify lại nếu 1 nước khác lớn lên
    // cỡ VN hoặc VN co lại (REPORT 11/12, mục rủi ro production).
    const vietnam = specific && codes[0] === 'vn';
    if (query && specific && !query.countries_lower) return null;
    if (query && other && query['filter_signals.is_other'] !== true) return null; // fallback $nin: không hint
    const hasDomain = isNonEmptyParam(q.domain);
    const industries = normalizeIndustryValues(q.industry);
    const hasIndustry = industries.length > 0; // $in nhiều ngành vẫn bound được compound
    const oneIndustry = industries.length === 1;
    const spendTiers = normalizeSpendTiers(q.estimated_spend);
    const hasSpend = spendTiers.length > 0;
    const flags = queryFlagPresets(query, q);
    const sortKeys = sortOptions ? Object.keys(sortOptions) : [];
    // Field sort chính = key đầu tiên không phải rank/tie-break phụ.
    // (Trước đây lấy key cuối; sort trending/scaling nay có tie-break
    // score/start_date/ad_archive_id ở cuối nên key cuối không còn là
    // field chính — hint phải theo field chính như cũ.)
    const sortField = sortKeys.find((k) => k !== 'preset_priority' && k !== 'creative_rank');
    const isList = mode === 'list';
    const needed = (Math.max(parseInt(q.page, 10) || 1, 1) - 1)
        * Math.min(Math.max(parseInt(q.limit, 10) || 30, 1), 100)
        + Math.min(Math.max(parseInt(q.limit, 10) || 30, 1), 100);
    const hasDate = isNonEmptyParam(q.date_from) || isNonEmptyParam(q.date_to);
    const hasActive = parseActiveParam(q.is_active) !== undefined;
    // Count không rep và không lát lọc nào: index rep-first quét toàn kho.
    if (!hasRep && !specific && !other && !flags.length && !hasIndustry && !hasSpend && !hasDomain) return null;

    // Page: prefix dài (tên đầy đủ khi bấm fanpage) là lát nhỏ nhất. Prefix
    // ngắn có thể khớp phần lớn kho và index page phải SORT cả prefix
    // (mock: "Shop" k58.766/d41.957) nên chỉ hint page khi prefix >= 8 ký
    // tự; ngắn hơn thì đi lát lọc còn lại, không có lát nào thì planner.
    if (query && query.page_name_lower) {
        if (String(q.page_name || '').trim().length >= 8) return PAGE_REP_INDEX;
        if (!specific && !other && !flags.length && !hasIndustry && !hasSpend) return null;
    }

    // Cờ hiếm nhất thắng, kể cả kèm domain: lát (cờ, rep, rank, nước) của
    // scale/weekly nhỏ hơn mọi lát nước/ngành và nhỏ hơn rất nhiều so với
    // quét regex hậu tố trên index domain (mock: OTHER+scale+domain combo
    // k1.089 so với domain k55.933). Thumbnail regex giữ nguyên.
    if (flags.includes('weekly_winner')) return WINNER_COMBO_INDEX;
    if (flags.includes('ready_to_scale')) return SCALE_COMBO_INDEX;
    if (flags.includes('new_ads')) {
        // Combo chỉ cho sẵn thứ tự khi sort ĐÚNG (preset_priority, rank,
        // start_date -1). Sort tăng dần, product_first=0 (chỉ start_date)
        // hay sort tay đều làm combo SORT cả lát new toàn cục (mock
        // k5.025) nên các shape đó, như count, đi lát hẹp.
        const rankDesc = isList && sortField === 'start_date'
            && sortOptions.start_date === -1 && 'preset_priority' in sortOptions;
        if (rankDesc && !hasDomain) {
            if (specific) {
                // Nước nhỏ + ngành/spend: lát compound bị chặn bởi cỡ
                // (nước, ngành/tier) — cùng lát count đã phải FETCH — và
                // không có worst-case quét combo toàn cục khi kết quả ít
                // hơn limit/date/active làm rỗng (mock LA+new+HIGH combo
                // k3.287/d237 so với compound k393/d216; LA+new+home
                // k1.276 so với k387). VN + ngành priority 0 giữ combo
                // (VN+new+home k249/d30 so với compound k1.668/d967);
                // ngành ngoài priority 0 luôn compound (quét hết lát
                // priority 0). Trang sâu (needed lớn) cũng về compound vì
                // chi phí combo tăng theo skip/mật độ, compound cố định.
                if (hasIndustry) {
                    if (vietnam && oneIndustry && !hasSpend && !hasDate && !hasActive
                        && needed <= 300 && NEW_COMBO_PRIORITY_INDUSTRIES.has(industries[0])) return NEW_AD_COMBO_INDEX;
                    return COUNTRY_INDUSTRY_COMPOUND_INDEX;
                }
                if (hasSpend) {
                    if (spendTiers.length >= 3) return NEW_AD_COMBO_INDEX; // gần như new đơn
                    if (vietnam && needed <= 300 && !hasDate && !hasActive
                        && !(spendTiers.length === 1 && spendTiers[0] === 'VERY HIGH')) return NEW_AD_COMBO_INDEX;
                    // Tier lớn (LOW/MEDIUM) có lát nước+tier lớn hơn lát
                    // new của nước; tier nhỏ đi compound spend.
                    if (spendTiers.length === 1 && (spendTiers[0] === 'LOW' || spendTiers[0] === 'MEDIUM')) return COUNTRY_NEW_ADS_COUNT_INDEX;
                    return COUNTRY_SPEND_TIER_COUNT_INDEX;
                }
                // New đơn: combo, trừ khi date/active có thể làm tập khớp
                // rỗng/rất thưa (vd new+inactive) thì lát new của nước.
                if (parseActiveParam(q.is_active) === false || (!vietnam && needed > 90)) return COUNTRY_NEW_ADS_COUNT_INDEX;
                return NEW_AD_COMBO_INDEX;
            }
            // OTHER/không nước: không có compound; ngành priority 0 (và
            // 'other', lát ngành toàn cục rất lớn) đi combo, ngành còn lại
            // đi index ngành thay vì quét hết lát priority 0.
            if (hasIndustry && (hasDate || hasActive || !(oneIndustry
                && (NEW_COMBO_PRIORITY_INDUSTRIES.has(industries[0]) || industries[0] === 'other')))) {
                return INDUSTRY_ALONE_COUNT_INDEX;
            }
            return NEW_AD_COMBO_INDEX;
        }
        if (specific) {
            if (hasIndustry) return COUNTRY_INDUSTRY_COMPOUND_INDEX;
            if (spendTiers.length === 1 && (spendTiers[0] === 'LOW' || spendTiers[0] === 'MEDIUM')) return COUNTRY_NEW_ADS_COUNT_INDEX;
            return hasSpend ? COUNTRY_SPEND_TIER_COUNT_INDEX : COUNTRY_NEW_ADS_COUNT_INDEX;
        }
        if (other) {
            if (hasIndustry) return INDUSTRY_ALONE_COUNT_INDEX;
            if (!isList && spendTiers.length === 1 && (spendTiers[0] === 'HIGH' || spendTiers[0] === 'VERY HIGH')) return SPEND_TIER_COUNT_INDEX;
            return hasSpend && !hasDomain ? OTHER_REP_INDEX : NEW_AD_COMBO_INDEX;
        }
        if (!isList && !hasIndustry && spendTiers.length === 1
            && (spendTiers[0] === 'HIGH' || spendTiers[0] === 'VERY HIGH')) return SPEND_TIER_COUNT_INDEX;
        return hasIndustry && !isList ? INDUSTRY_ALONE_COUNT_INDEX : NEW_AD_COMBO_INDEX;
    }
    // Preset tính trực tiếp (tuning param khác mặc định) / filter lạ: sort
    // vẫn rankFirst nhưng query không có cờ. Không ngành/spend thì planner
    // có index preset_priority/duration tốt hơn lát nước (mock LA computed
    // new 30d: nước d1.418/SORT so với planner d919).
    if (isList && sortOptions && 'preset_priority' in sortOptions && !hasIndustry && !hasSpend) return null;
    if (isList && !specific && !other && oneIndustry && !hasSpend && !hasDomain && !hasDate && !hasActive
        && needed <= 90 && sortField && MANUAL_SORT_INDEXES[sortField]
        && NEW_COMBO_PRIORITY_INDUSTRIES.has(industries[0])) return MANUAL_SORT_INDEXES[sortField];
    if (isList && !hasIndustry && !hasSpend && !hasDomain && sortField && sortField !== 'start_date') {
        // Sort tay trên nước nhỏ kèm date/active hoặc trang sâu: mật độ
        // khớp quá thấp, quét index sort đắt hơn FETCH+SORT lát nước
        // (mock LA+date7 sort reach d6.458 so với lát d423; LA sort reach
        // p10 d21.517 so với d1.418). Trang đầu không lọc thêm vẫn đi
        // index sort: chi phí theo limit/mật độ, không theo cỡ nước.
        if (specific && !vietnam && (hasDate || hasActive || needed > 90)) return COUNTRY_ALONE_COUNT_INDEX;
        if (sortField === 'score') return specific ? 'idx_countries_lower_score' : 'score_analyzed_sort';
        if (MANUAL_SORT_INDEXES[sortField]) return MANUAL_SORT_INDEXES[sortField];
        return null; // sort lạ (analyzed_at/first_seen...): để planner
    }
    if (specific) return hasIndustry ? COUNTRY_INDUSTRY_COMPOUND_INDEX
        : hasSpend ? COUNTRY_SPEND_TIER_COUNT_INDEX : COUNTRY_ALONE_COUNT_INDEX;
    // OTHER lớn hơn lát 1 ngành toàn cục nên ngành vẫn đi index ngành
    // (đo mock: FETCH 2.770 so với 6.820 của index OTHER); còn lại index OTHER,
    // kể cả kèm domain (regex hậu tố quét ~nửa index domain: k55.933).
    if (other) return hasIndustry ? INDUSTRY_ALONE_COUNT_INDEX : OTHER_REP_INDEX;
    if (hasIndustry) return INDUSTRY_ALONE_COUNT_INDEX;
    if (hasSpend) return SPEND_TIER_COUNT_INDEX;
    // Domain đơn độc mới đi index domain; có bất kỳ lát lọc nào ở trên thì
    // lát đó hẹp hơn quét regex hậu tố.
    if (hasDomain) return DOMAIN_REP_INDEX;
    return GROUP_REP_START_INDEX;
}

// Options cho countDocuments của /api/ads/search: luôn maxTimeMS 30s;
// thêm hint idx_countries_rep_start chỉ khi đếm VN một mình,
// hint idx_industry_rep_start chỉ khi đếm ngành một mình,
// hint idx_other_rep_start chỉ khi đếm OTHER + mức chi tiêu,
// hint idx_new_ad_rep_country_start chỉ khi đếm 1 nước + Ad mới,
// hint idx_industry_rep_start chỉ khi đếm 1 ngành + mức chi tiêu,
// hint idx_country_industry_rep_start chỉ khi đếm 1 nước + 1 ngành + mức chi tiêu,
// hint idx_industry_rep_start chỉ khi đếm 1 nước + 1 ngành (không spend, không đổi),
// hint idx_country_spend_tier_rep_start chỉ khi đếm VN + mức chi tiêu (không ngành).
// (SỬA 09/12: 2 hint spend-first của #66/#67 đổi sang index compound — xem
// isVietnamSpendCount / isCountryIndustrySpendCount; index compound đã có
// trong create-indexes.js, kiểm chứng live bằng getIndexes().)
// Các predicate loại trừ lẫn nhau theo cấu trúc param nên thứ tự không
// làm thay đổi hành vi của các shape cũ.
function resolveCountOptions(countQuery, q) {
    const opts = { maxTimeMS: COUNT_MAX_TIME_MS };
    if (isArchiveIdInCount(q, countQuery)) { opts.hint = 'ad_archive_id_unique'; return opts; }
    const hint = resolveSearchHint(q, countQuery, null, 'count');
    if (hint) opts.hint = hint;
    return opts;
}

function isCountTimeoutError(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.code === 50) return true; // MaxTimeMSExpired
    const msg = typeof err.message === 'string' ? err.message : '';
    return /timed out|exceeded time limit|MaxTimeMS/i.test(msg);
}

// Hint cho find lấy tập ứng viên (đường ứng viên-trước): shape lọc 1 nước
// từng bị planner chọn sai index (18/11: FETCH 355k doc) nên ép index khi
// xác định được. Chỉ hint 3 shape đã có bằng chứng/index riêng:
// - preset new_ads đường cờ + 1 nước: idx_new_ad_rep_country_start;
// - không preset + 1 nước + 1 ngành: index ngành (tập nhỏ hơn);
// - không preset + 1 nước, không ngành: index nước.
// Preset khác (winner/scale) và 'other' giữ nguyên không hint.
// Hint lỗi -> chạy lại không hint 1 lần (cùng mẫu countSearchTotal).
function resolveCandidateFindHint(q, query) {
    // Cùng resolver với count: tập ứng viên không sort nên lát hẹp/covered
    // là đúng đường; trước đây 1 ngành bị khóa vào index ngành không nước
    // và preset scale/weekly/OTHER không có hint nào.
    return resolveSearchHint(q, query, null, 'count');
}

// Đếm tổng cho /api/ads/search (thay cho countDocuments trực tiếp ở
// handler). Nếu lần đếm có hint lỗi (vd index bị đổi tên/xóa) thì đếm lại
// 1 lần KHÔNG hint; lỗi timeout thì không đếm lại (đếm lại cũng timeout,
// chỉ tốn thêm 30s). Cả hai lần đều lỗi thì ném lỗi để handler đặt
// countTimeout=true như cũ.
async function countSearchTotal(col, countQuery, q) {
    const opts = resolveCountOptions(countQuery, q);
    try {
        return await col.countDocuments(countQuery, opts);
    } catch (err) {
        if (!opts.hint || isCountTimeoutError(err)) throw err;
        console.warn('[Search API] count hint lỗi, fallback không hint:', err && err.message);
        return await col.countDocuments(countQuery, { maxTimeMS: COUNT_MAX_TIME_MS });
    }
}

// Trả về mảng điều kiện Mongo cho preset (kết hợp AND với các filter khác).
// presets: chuỗi 'new_ads,ready_to_scale' (chấp nhận alias new/scale/winner).
// Đường nhanh: dùng cờ filter_signals.* tính sẵn bởi analyzer (1 field
// boolean có index) khi user không tinh chỉnh ngưỡng — đếm/lọc nhanh hơn
// hàng chục giây so với chạy $or + nhiều range mỗi request. Khi có param
// tinh chỉnh thì fallback sang query tính trực tiếp (chậm hơn nhưng đúng
// ngưỡng mới). Cờ chỉ có trên document sau 1 vòng analyzer bản mới.
function hasAnyParam(q, keys) {
    return keys.some(k => q[k] !== undefined);
}

// [THUMB-ONLY] Chi ad co anh THAT tren R2 moi vao bang winner/scale:
// thumbnail_r2 ton tai, khac rong, va KHONG phai URL video tam .mp4
// (token oe het han sau vai gio). Hai dieu kien tren cung field phai
// nam trong 2 object rieng cua $and (Mongo cam 2 operator tren 1 field
// trong 1 object).
const REAL_THUMBNAIL_COND = { $and: [
    { thumbnail_r2: { $exists: true, $nin: [null, ''] } },
    { thumbnail_r2: { $not: /\.mp4/i } },
] };

function buildPresetConditions(presets, q, opts) {
    const useFlags = !opts || opts.useFlags !== false;
    // Mốc recency preset: presetNow (anchor khi stale) do caller truyền;
    // không truyền thì now như cũ (test/gọi trực tiếp không vỡ).
    const presetNow = (opts && typeof opts.presetNow === 'number') ? opts.presetNow
        : (opts && typeof opts.now === 'number' ? opts.now : Date.now());
    const conds = [];
    const list = normalizePresetNames(presets);
    for (const p of list) {
        if (p === 'new_ads' || p === 'new') {
            if (useFlags && presetUsesFlag(p, q)) {
                conds.push({ 'filter_signals.is_new_ad': true });
            } else {
                conds.push({
                    duration_days: { $lte: numParam(q.new_max_days, FILTER_DEFAULTS.new_max_days) },
                });
            }
        } else if (p === 'ready_to_scale' || p === 'scale') {
            if (useFlags && presetUsesFlag(p, q)) {
                conds.push({ 'filter_signals.is_ready_to_scale': true });
                conds.push(REAL_THUMBNAIL_COND);
            } else {
                // Dấu hiệu sắp scale: còn non (3-7 ngày) nhưng creative đã bị
                // duplicate — nhà quảng cáo đang nhân bản. scaling_score chỉ dùng
                // để sort, không ép ngưỡng vì growth_history mỏng thì điểm này
                // hiếm khi lên cao (trừ khi truyền scale_min_scaling_score > 0).
                const cond = {
                    duration_days: {
                        $gte: numParam(q.scale_min_days, FILTER_DEFAULTS.scale_min_days),
                        $lte: numParam(q.scale_max_days, FILTER_DEFAULTS.scale_max_days),
                    },
                    duplicates_count: { $gte: numParam(q.scale_min_duplicates, FILTER_DEFAULTS.scale_min_duplicates) },
                };
                const minScaling = numParam(q.scale_min_scaling_score, FILTER_DEFAULTS.scale_min_scaling_score);
                if (minScaling > 0) cond.scaling_score = { $gte: minScaling };
                conds.push(cond);
                conds.push(REAL_THUMBNAIL_COND);
            }
        } else if (p === 'weekly_winner' || p === 'winner') {
            if (useFlags && presetUsesFlag(p, q)) {
                conds.push({ 'filter_signals.is_weekly_winner': true });
                conds.push(REAL_THUMBNAIL_COND);
            } else {
                // Winner kiểu Minea: sống lâu (>= 7 ngày không tắt) + còn chạy +
                // bị duplicate + (điểm tổng cao HOẶC đà tăng mạnh). Dùng OR cho
                // score/trending vì ad win theo kiểu bền hoặc kiểu bùng đều tính.
                const durationCond = { $gte: numParam(q.winner_min_days, FILTER_DEFAULTS.winner_min_days) };
                const maxDays = numParam(q.winner_max_days, FILTER_DEFAULTS.winner_max_days);
                if (maxDays > 0) durationCond.$lte = maxDays;
                const parts = [
                    { duration_days: durationCond },
                    { duplicates_count: { $gte: numParam(q.winner_min_duplicates, FILTER_DEFAULTS.winner_min_duplicates) } },
                    { $or: [
                        { score: { $gte: numParam(q.winner_min_score, FILTER_DEFAULTS.winner_min_score) } },
                        { trending_score: { $gte: numParam(q.winner_min_trending, FILTER_DEFAULTS.winner_min_trending) } },
                    ] },
                ];
                const maxSeenAge = numParam(q.winner_max_seen_age_days, FILTER_DEFAULTS.winner_max_seen_age_days);
                if (maxSeenAge > 0) {
                    // Recency winner = last_seen >= presetNow - maxSeenAge
                    // (anchor khi stale, now khi tươi) — đúng định nghĩa cờ
                    // analyzer. Bỏ 2 nhánh OR cũ (is_recently_seen/is_active):
                    // đó là cờ tại thời điểm FULL cũ, khi dữ liệu stale chúng
                    // giữ ad ngoài cửa sổ ở lại / rớt ad trong cửa sổ tùy tuổi
                    // cờ, làm computed lệch flag/badge. last_seen là sự thật
                    // duy nhất, khớp cả 2 đường.
                    parts.push({ last_seen: { $gte: presetNow - maxSeenAge * 24 * 3600 * 1000 } });
                }
                parts.push(REAL_THUMBNAIL_COND);
                conds.push({ $and: parts });
            }
        }
        // preset lạ: bỏ qua trong im lặng (không vỡ request)
    }
    return conds;
}

// Sort mặc định theo preset khi user không truyền sort_by tường minh.
function resolvePresetSort(presets, hasExplicitSortBy) {
    if (hasExplicitSortBy) return null;
    const list = normalizePresetNames(presets);
    if (list.includes('weekly_winner') || list.includes('winner')) return { field: 'trending_score', order: -1 };
    if (list.includes('ready_to_scale') || list.includes('scale')) return { field: 'scaling_score', order: -1 };
    if (list.includes('new_ads') || list.includes('new')) return { field: 'start_date', order: -1 };
    return null;
}

/**
 * Khởi tạo API Server (Đã gỡ bỏ Kafka)
 * @param {import('mongodb').Db} dbInstance 
 */

// ===== ADS TƯƠNG TỰ: TẦNG FALLBACK (module-level để test được) =====
// Tầng theo thứ tự liên quan giảm dần: cùng domain -> cùng page -> cùng
// industry -> mọi ad khác. Mỗi tầng đều loại ad trùng text với ad gốc
// (duplicate theo normalized_text). Từ PR #16: similar thiếu thì trả ít
// hơn (hoặc rỗng) chứ KHÔNG lấp bằng ad trùng text nữa (quyết định
// 06/11). Từ PR #18: $ne còn yêu cầu $exists — $ne ở Mongo khớp cả doc
// THIẾU field, nên ad không có normalized_text từng lọt qua tầng lọc;
// và fillSimilarAds khử trùng thêm theo text/prefix (xem dưới) để cùng
// 1 creative chạy nhiều showroom (chỉ khác địa chỉ/SĐT cuối text) chỉ
// hiện 1 lần.
function similarDupTextOf(ad) {
    return String(ad.normalized_text || ad.text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Độ dài prefix text dùng khử trùng similar: 2 ad cùng 200 ký tự đầu
// thì coi là cùng creative (địa chỉ/SĐT/link showroom nằm ở cuối text).
// Chỉ áp dụng khi text dài hơn 200 ký tự; text ngắn hơn đã khử trùng
// bằng full text. 200 ký tự (~35 từ) đủ dài để 2 creative khác nhau
// khó trùng prefix ngẫu nhiên, nhưng đủ ngắn để bắt các bản showroom
// có body chung ~200+ ký tự rồi mới rẽ sang địa chỉ riêng. Không giới
// hạn theo page: cùng creative chạy ở nhiều page franchise vẫn phải gộp.
const SIMILAR_TEXT_PREFIX_LEN = 200;

// Đếm tổng similar có giới hạn thời gian: union $or trên toàn collection
// có thể quét rất lâu (tầng global khớp gần hết 388k doc) làm treo cả
// response detail/similar. Timeout thì trả null để caller dùng số đã lấy
// được, không treo request. Mặc định 5s: route FE abort sau 10s
// (AbortSignal.timeout(10000) trong app/api/ads/detail/[id]/route.ts),
// nên đếm phải xong sớm hơn để cả response kịp về trước khi FE ngắt.
// Query ĐẾM cho similar: chỉ giữ các điều kiện equality + is_group_rep
// (đều có index) — BỎ $ne trên normalized_text / duplicate_group_key /
// ad_archive_id. Các $ne đó không có index nên countDocuments phải FETCH
// từng doc ứng viên để kiểm tra (tầng global ~337k rep -> nhiều giây),
// trong khi total chỉ cần để phân trang. Đếm này hơi CAO hơn total thật
// (cộng thêm các bản sao cùng text + nhóm của ad gốc + chính ad gốc —
// thường chỉ vài doc); danh sách trả về vẫn khử trùng đúng bằng
// fillSimilarAds. Khi fill đã cạn mọi tầng thì total lấy từ số đã lấy
// (chính xác, xem fetchSimilarAds) nên lệch chỉ xảy ra ở trang còn đủ
// limit.
function buildSimilarCountQuery(tiers) {
    const branches = [];
    for (const t of tiers) {
        const b = {};
        if (t.domain !== undefined) b.domain = t.domain;
        if (t.page_name !== undefined) b.page_name = t.page_name;
        if (t.industry !== undefined) b.industry = t.industry;
        if (t.is_group_rep !== undefined) b.is_group_rep = t.is_group_rep;
        // Giữ cả điều kiện ad tươi (last_seen): total phải khớp list đã
        // loại ad chết cũ, không thì total phình (nhánh global đếm cả ad
        // chết). Nhánh industry có thể FETCH (không có compound index
        // industry+last_seen) nhưng count có timeout 5s + fallback về số
        // đã lấy nên không treo.
        if (t.last_seen !== undefined) b.last_seen = t.last_seen;
        if (Object.keys(b).length) branches.push(b);
    }
    if (!branches.length) return null;
    return branches.length === 1 ? branches[0] : { $or: branches };
}

async function countSimilarTotal(col, unionQuery, maxTimeMS) {
    try {
        return await col.countDocuments(unionQuery, { maxTimeMS: maxTimeMS || 5000 });
    } catch (err) {
        console.warn('[Search API] similar count timeout/lỗi, dùng số đã lấy:', err && err.message);
        return null;
    }
}

// ===== VIDEO PHASE 1 (redirect 302) =====
// Chon URL video tot nhat cua ad: hd truoc, sd sau, roi video_url top-level.
// Tra '' neu ad khong co video.
function pickVideoUrl(ad, quality) {
    if (!ad) return '';
    const vids = Array.isArray(ad.videos) ? ad.videos : [];
    const first = vids[0] || {};
    const q = String(quality || 'hd').toLowerCase();
    if (q === 'sd') return first.video_sd_url || first.video_hd_url || ad.video_url || '';
    return first.video_hd_url || first.video_sd_url || ad.video_url || '';
}

// oe la Unix timestamp dang hex trong query (?oe=6AF61DB2). Tra true neu
// oe co va con han so voi nowSec; khong co oe (URL khong het han theo
// kieu fbcdn) thi coi nhu het han de redirect ve Ad Library cho an toan.
function videoUrlFresh(url, nowSec) {
    if (!url) return false;
    let oe = null;
    try {
        const m = String(url).match(/[?&]oe=([0-9A-Fa-f]+)/);
        if (m) oe = parseInt(m[1], 16);
    } catch (_) { /* bo qua */ }
    return !!(oe && oe > nowSec);
}

function buildSimilarTiers(sourceAd, adId, nowMs = Date.now()) {
    const base = { ad_archive_id: { $ne: adId } };
    const dupText = similarDupTextOf(sourceAd);
    // $exists: true là bắt buộc: $ne khớp cả doc THIẾU normalized_text.
    const noDup = dupText ? { normalized_text: { $ne: dupText, $exists: true } } : {};
    // Chỉ lấy 1 ad cho mỗi creative: is_group_rep != false (true, hoặc
    // thiếu field ở doc cũ) — doc is_group_rep=false là bản sao đã biết.
    // Nhóm của chính ad gốc cũng loại hẳn: xem detail của 1 bản sao thì
    // rep của nó cũng là cùng 1 creative, không được hiện lại.
    const repOnly = { is_group_rep: { $ne: false } };
    const noOwnGroup = sourceAd.duplicate_group_key ? { duplicate_group_key: { $ne: sourceAd.duplicate_group_key } } : {};
    // Ad chết cũ (last_seen > 45 ngày) không vào similar: ảnh hết hạn,
    // vô giá trị dù điểm cao.
    const freshOnly = buildFreshAdCondition(nowMs);
    const tiers = [];
    if (sourceAd.domain) tiers.push({ ...base, domain: sourceAd.domain, ...noDup, ...repOnly, ...noOwnGroup, ...freshOnly });
    if (sourceAd.page_name) tiers.push({ ...base, page_name: sourceAd.page_name, ...noDup, ...repOnly, ...noOwnGroup, ...freshOnly });
    if (sourceAd.industry) tiers.push({ ...base, industry: sourceAd.industry, ...noDup, ...repOnly, ...noOwnGroup, ...freshOnly });
    // KHONG co tang global (moi ad tuoi): tang do khop moi ad tuoi nen
    // total dem $or = ca database (~254k) va list hien ad khong lien quan.
    // Similar chi gom domain/page/industry; het 3 tang thi list ngan lai
    // (total chinh xac), khong lap day bang ad ngau nhien.
    return tiers;
}

// Đếm số ad dùng chung ảnh/video đầu tiên của 1 ad (theo image_keys /
// video_keys đã chuẩn hóa ở analyzer — cùng file re-sign vẫn chung key).
// Đếm GỒM chính ad đó. Lỗi thì trả {} chứ không làm hỏng detail.
async function countMediaUsage(col, ad) {
    const out = {};
    try {
        const imgKey = Array.isArray(ad.image_keys) && ad.image_keys[0];
        const vidKey = Array.isArray(ad.video_keys) && ad.video_keys[0];
        // 2 count chạy song song (trước đây tuần tự): mỗi count khi chưa
        // có index là 1 lần quét collection, detail đỡ đợi gấp đôi.
        const [imgCount, vidCount] = await Promise.all([
            imgKey ? col.countDocuments({ image_keys: imgKey }) : Promise.resolve(null),
            vidKey ? col.countDocuments({ video_keys: vidKey }) : Promise.resolve(null),
        ]);
        if (imgCount !== null) out.image = { key: imgKey, ads_count: imgCount };
        if (vidCount !== null) out.video = { key: vidKey, ads_count: vidCount };
    } catch (err) {
        console.warn('[Search API] media usage lỗi:', err && err.message);
    }
    return out;
}

// Gom đủ (page * limit) ad từ các tầng theo thứ tự, khử trùng theo
// ad_archive_id VÀ duplicate_group_key, rồi cắt đúng cửa sổ trang. col là
// collection Mongo (hoặc fake collection trong test) có
// find().project().sort().limit().
// Khử trùng thêm theo TEXT (PR #18): tầng query chỉ loại text trùng
// VỚI AD GỐC, không loại trùng nhau TRONG list — cùng 1 creative chạy
// nhiều showroom chỉ khác địa chỉ/SĐT cuối text (khác group key vì
// group key dùng full text) nên similar hiện 6× cùng creative (retest
// 07/11: Kingsport "Tâm lý chung cha mẹ..." 6×/15). Vì vậy ở đây giữ
// thêm seenTexts (full text) + seenPrefixes (300 ký tự đầu, chỉ khi
// text dài hơn 300) và loại cả ad có text trùng ad gốc (phòng khi doc
// thiếu normalized_text lọt qua $ne ở tầng query).
async function fillSimilarAds(col, tiers, page, limit, projection, sourceDupText) {
    const seen = new Set();
    const seenGroups = new Set();
    const seenTexts = new Set();
    const seenPrefixes = new Set();
    const picked = [];
    const need = page * limit;
    // Mỗi tầng sau phải loại cả ID đã lấy ở tầng trước: nếu không, tầng
    // sau trả lại đúng những ad điểm cao đã thấy, limit bị tiêu hết mà
    // không thêm được ad mới (lỗi đã bắt bằng test mock).
    const sourceId = tiers[0]?.ad_archive_id?.$ne;
    const sourceText = sourceDupText || tiers[0]?.normalized_text?.$ne || '';
    for (const query of tiers) {
        if (picked.length >= need) break;
        const exclude = [...seen];
        if (sourceId !== undefined) exclude.push(String(sourceId));
        const baseEx = query.ad_archive_id && typeof query.ad_archive_id === 'object' ? query.ad_archive_id : {};
        const q = { ...query, ad_archive_id: { ...baseEx, $nin: exclude } };
        // Lay thua 5 doc moi tang: guard JS ben duoi (loai text trung /
        // prefix trung) co the vut doc da fetch; lay dung need thi tang
        // bi "lang phi" va fill roi xuong tang kem lien quan hon (vd.
        // limit=2 ma doc dau tang page bi loai thi similar toan ad
        // global). Thu them re (query da co index, chi them vai doc).
        const docs = await col.find(q)
            .project(projection)
            .sort({ score: -1 })
            .limit(need - picked.length + 5)
            .toArray();
        for (const d of docs) {
            const key = String(d.ad_archive_id || d._id);
            if (seen.has(key)) continue;
            // Phòng thủ tầng 2: 2 ad cùng duplicate_group_key là cùng 1
            // creative — chỉ giữ ad đầu tiên (điểm cao nhất do sort).
            const gk = d.duplicate_group_key;
            if (gk != null && gk !== '') {
                if (seenGroups.has(gk)) continue;
                seenGroups.add(gk);
            }
            // Khử trùng theo text: cùng full text (kể cả khác page), hoặc
            // cùng 300 ký tự đầu khi text dài (bản sao chỉ khác chi tiết
            // cuối: địa chỉ/SĐT/link showroom). Text của chính ad gốc
            // cũng loại ở đây (doc thiếu normalized_text lọt qua $ne).
            const normText = similarDupTextOf(d);
            const rawText = similarDupTextOf({ normalized_text: '', text: d.text });
            if ((normText && normText === sourceText) || (rawText && rawText === sourceText)) continue;
            if (normText) {
                if (seenTexts.has(normText)) continue;
                seenTexts.add(normText);
                if (normText.length > SIMILAR_TEXT_PREFIX_LEN) {
                    const prefixKey = normText.slice(0, SIMILAR_TEXT_PREFIX_LEN);
                    if (seenPrefixes.has(prefixKey)) continue;
                    seenPrefixes.add(prefixKey);
                }
            }
            seen.add(key);
            picked.push(d);
        }
    }
    // KHÔNG còn phương án cuối lấy ad trùng text: similar thiếu thì trả
    // ít hơn (hoặc rỗng) chứ không hiện duplicate (quyết định 06/11).
    return picked.slice((page - 1) * limit, page * limit);
}

// ===== ĐỘ TƯƠI DỮ LIỆU (10/12/2026): GET /api/freshness =====
// FE hiện "Cập nhật X giờ trước" + "Y ad mới hôm nay" — FE không tự tính
// được 2 số toàn cục này từ 20 doc trên trang nên backend tính sẵn.
// Đơn vị: ms epoch. analyzed_at/first_seen đều là ms (analyzer gán
// analyzed_at = Date.now(); first_seen là ms — analyzer.js dòng 344:
// (Date.now() - first_seen) / (1000*3600) ra số giờ).
// last_updated_at = max(analyzed_at) trên analyzed_ads (thời điểm FULL gần
// nhất xong). new_ads_today = số ad first_seen >= 00:00 hôm nay (giờ
// Asia/Saigon, UTC+7, không DST). Không thêm index trong PR này: query max
// analyzed_at quét collection (index hiện có chỉ có {score:-1,
// analyzed_at:-1}, analyzed_at không đứng đầu) nên lần tính đầu có thể mất
// vài giây — mitigated bằng cache 10 phút + single-flight + maxTimeMS
// (11/12). LƯU Ý: idx_crawler_first_seen là của raw fb_ads.ads, KHÔNG phải
// analyzed_ads — count first_seen ở đây không có index phục vụ.
const FRESHNESS_CACHE_TTL_MS = 10 * 60 * 1000;
const FRESHNESS_COMPUTE_TIMEOUT_MS = 5000;
// Nulls cũng được cache ngắn: trước đây nulls không cache + không chống
// chạy trùng nên khi 2 query này chậm, MỖI lần mở trang search lại phóng
// thêm 1 cặp scan nền không giới hạn thời gian.
const FRESHNESS_NULL_TTL_MS = 60 * 1000;
const SAIGON_OFFSET_MS = 7 * 3600 * 1000;

// 00:00 hôm nay theo giờ Asia/Saigon (ms epoch). Dùng mẹo dịch UTC (+7h)
// để không phụ thuộc múi giờ hệ thống của server.
function startOfTodaySaigonMs(nowMs) {
    const shifted = new Date(nowMs + SAIGON_OFFSET_MS);
    const dayStartShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
    return dayStartShifted - SAIGON_OFFSET_MS;
}

function freshnessTimeoutAfter(ms) {
    return new Promise((_, reject) => setTimeout(() => reject(new Error('freshness compute timeout')), ms));
}

// Tính 2 số tươi từ Mongo. Trả nulls khi lỗi/timeout — không bao giờ throw.
async function computeFreshness(adsCol, nowMs, timeoutMs) {
    try {
        const startOfToday = startOfTodaySaigonMs(nowMs);
        const limitMs = typeof timeoutMs === 'number' ? timeoutMs : FRESHNESS_COMPUTE_TIMEOUT_MS;
        // maxTimeMS để Mongo TỰ DỪNG query phía server: Promise.race ở JS
        // chỉ bỏ chờ, không hủy operation (analyzed_at/first_seen không có
        // index đứng đầu trên analyzed_ads nên scan có thể chạy rất lâu).
        const [latest, newToday] = await Promise.race([
            Promise.all([
                adsCol.find({}, { projection: { analyzed_at: 1 } }).sort({ analyzed_at: -1 }).limit(1).maxTimeMS(limitMs).toArray(),
                adsCol.countDocuments({ first_seen: { $gte: startOfToday } }, { maxTimeMS: limitMs }),
            ]),
            freshnessTimeoutAfter(limitMs),
        ]);
        const lastDoc = Array.isArray(latest) && latest.length ? latest[0] : null;
        const lastUpdatedAt = lastDoc && typeof lastDoc.analyzed_at === 'number' ? lastDoc.analyzed_at : null;
        const newAdsToday = typeof newToday === 'number' ? newToday : null;
        return { last_updated_at: lastUpdatedAt, new_ads_today: newAdsToday };
    } catch (e) {
        console.warn('[Freshness] Tính độ tươi lỗi:', e && e.message);
        return { last_updated_at: null, new_ads_today: null };
    }
}

// Cache in-memory TTL 10 phút cho /api/freshness (module-level; reset để test).
const freshnessCache = { at: 0, value: null, nullAt: 0, inFlight: null };
function resetFreshnessCache() { freshnessCache.at = 0; freshnessCache.value = null; freshnessCache.nullAt = 0; freshnessCache.inFlight = null; }
async function getFreshness(adsCol, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    if (freshnessCache.value && now - freshnessCache.at < FRESHNESS_CACHE_TTL_MS) {
        return freshnessCache.value;
    }
    // Vừa tính ra nulls: chờ hết TTL ngắn mới thử lại, không phóng scan
    // theo từng request. Còn cache cũ thì trả cache cũ.
    if (freshnessCache.nullAt && now - freshnessCache.nullAt < FRESHNESS_NULL_TTL_MS) {
        return freshnessCache.value || { last_updated_at: null, new_ads_today: null };
    }
    // Single-flight: nhiều request đồng thời dùng chung 1 lượt tính.
    if (freshnessCache.inFlight) return freshnessCache.inFlight;
    freshnessCache.inFlight = (async () => {
        try {
            const fresh = await computeFreshness(adsCol, now);
            if (fresh.last_updated_at === null && fresh.new_ads_today === null) {
                freshnessCache.nullAt = now;
                return freshnessCache.value || fresh;
            }
            freshnessCache.at = now;
            freshnessCache.nullAt = 0;
            freshnessCache.value = fresh;
            return fresh;
        } finally {
            freshnessCache.inFlight = null;
        }
    })();
    return freshnessCache.inFlight;
}

// ===== FULL-ES SEARCH (11/12/2026, sau co ES_FULL_SEARCH) =====
// ES loc + dem exact + sort + phan trang trong 1 query (text: cac lop
// can bang goi y, xem buildTextSearchPasses 14/12/2026); Mongo
// chi fetch doc hien thi theo ID (point lookup) va giu thu tu ES. Duong Mongo
// cu o lai nguyen ven lam fallback/rollback: co tat, ES chua san sang
// (mapping thieu / doc chua FULL lai), ES loi/timeout, phan trang sau vuot
// max_result_window, hoac schema Mongo thieu field lower ma query can no.
// Co mac dinh TAT: chi bat ES_FULL_SEARCH=1 SAU khi analyzer ban nay da FULL
// xong (xem IMPLEMENTATION.md). ES_SEARCH_DEBUG=1 them header
// X-Search-Engine + log co cau truc de test chung minh duong ES that; mac
// dinh khong doi response shape, khong log moi request.
// scaling_level: van BI BO QUA co chu dich nhu handler Mongo (26/11), khong
// hoi sinh o duong ES.
const ELASTIC_SCHEMA_VERSION = 2;
const ES_REQUIRED_FIELDS = ['ad_archive_id', 'full_text_search', 'text', 'page_name',
    'countries_lower', 'page_name_lower', 'domain_lower', 'domain_suffixes', 'level_lower',
    'last_seen', 'first_seen', 'analyzed_at', 'creative_rank', 'is_group_rep',
    'preset_priority', 'has_real_thumbnail', 'es_schema_version', 'filter_signals',
    'estimated_spend', 'estimated_spend_usd', 'estimated_spend_min_usd',
    'estimated_spend_max_usd', 'estimated_reach', 'funnel', 'score', 'trending_score',
    'scaling_score', 'duration_days', 'duplicates_count', 'seen_count', 'start_date', 'is_active'];
const SEARCH_PROJECTION = {
    ad_archive_id: 1, ad_library_url: 1, page_name: 1, page_like_count: 1, text: 1, link: 1, domain: 1,
    start_date: 1, seen_count: 1, score: 1, level: 1, trending_score: 1, scaling_score: 1,
    estimated_spend_usd: 1, estimated_spend_min_usd: 1, estimated_spend_max_usd: 1,
    estimated_spend: 1, estimated_spend_source: 1, estimated_spend_capped: 1, country_inferred: 1, estimated_reach: 1, estimated_reach_min: 1, estimated_reach_max: 1,
    duplicates_count: 1, duration_days: 1, cpm_used: 1, spend_diversify: 1, spend_lang_mult: 1, ad_language: 1, filter_signals: 1, industry: 1, creative_kind: 1, creative_rank: 1, thumbnail_r2: 1, duplicate_group_key: 1, duplicate_group_size: 1, is_group_rep: 1, preset_priority: 1,
    scaling_level: 1, funnel: 1, analyzed_at: 1,
    thumbnail_local: 1, is_active: 1, last_seen: 1, images: { $slice: 1 }, videos: { $slice: 1 }
};
function esFullSearchEnabled() {
    return ['1', 'true', 'yes', 'on'].includes(String(process.env.ES_FULL_SEARCH || '').trim().toLowerCase());
}
function esSearchDebugEnabled() {
    return ['1', 'true', 'yes', 'on'].includes(String(process.env.ES_SEARCH_DEBUG || '').trim().toLowerCase());
}
function esSearchTimeoutMs() {
    const n = Number(process.env.ES_SEARCH_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : 10000;
}
function esMaxResultWindow() {
    const n = Number(process.env.ES_MAX_RESULT_WINDOW);
    return Number.isFinite(n) && n > 0 ? n : 10000; // mac dinh ES; KHONG tu nang (RAM heap 1GB)
}
function escapeWildcard(s) {
    return String(s).replace(/[\\*?]/g, '\\$&');
}
function esRange(field, bounds, extra) {
    const r = { ...(extra || {}) };
    for (const [k, v] of Object.entries(bounds)) if (v !== undefined && v !== null) r[k] = v;
    return Object.keys(r).some((k) => ['gte', 'lte', 'gt', 'lt'].includes(k)) ? { range: { [field]: r } } : null;
}

// Preset sang ES: dich 1-1 buildPresetConditions (co khi presetUsesFlag +
// schema.flags, khong thi tinh truc tiep; anh that = has_real_thumbnail da
// tinh luc index dung REAL_THUMBNAIL_COND). now truyen vao de test xac dinh.
function buildEsPresetConditions(presets, q, opts) {
    const useFlags = !opts || opts.useFlags !== false;
    const now = (opts && opts.now) || Date.now();
    const presetNow = (opts && typeof opts.presetNow === 'number') ? opts.presetNow : now;
    const conds = [];
    const thumb = { term: { has_real_thumbnail: true } };
    for (const p of normalizePresetNames(presets)) {
        if (p === 'new_ads' || p === 'new') {
            if (useFlags && presetUsesFlag(p, q)) conds.push({ term: { 'filter_signals.is_new_ad': true } });
            else conds.push({ range: { duration_days: { lte: numParam(q.new_max_days, FILTER_DEFAULTS.new_max_days) } } });
        } else if (p === 'ready_to_scale' || p === 'scale') {
            if (useFlags && presetUsesFlag(p, q)) {
                conds.push({ term: { 'filter_signals.is_ready_to_scale': true } }, thumb);
            } else {
                conds.push(
                    { range: { duration_days: { gte: numParam(q.scale_min_days, FILTER_DEFAULTS.scale_min_days), lte: numParam(q.scale_max_days, FILTER_DEFAULTS.scale_max_days) } } },
                    { range: { duplicates_count: { gte: numParam(q.scale_min_duplicates, FILTER_DEFAULTS.scale_min_duplicates) } } });
                const minScaling = numParam(q.scale_min_scaling_score, FILTER_DEFAULTS.scale_min_scaling_score);
                if (minScaling > 0) conds.push({ range: { scaling_score: { gte: minScaling } } });
                conds.push(thumb);
            }
        } else if (p === 'weekly_winner' || p === 'winner') {
            if (useFlags && presetUsesFlag(p, q)) {
                conds.push({ term: { 'filter_signals.is_weekly_winner': true } }, thumb);
            } else {
                const duration = { gte: numParam(q.winner_min_days, FILTER_DEFAULTS.winner_min_days) };
                const maxDays = numParam(q.winner_max_days, FILTER_DEFAULTS.winner_max_days);
                if (maxDays > 0) duration.lte = maxDays;
                conds.push(
                    { range: { duration_days: duration } },
                    { range: { duplicates_count: { gte: numParam(q.winner_min_duplicates, FILTER_DEFAULTS.winner_min_duplicates) } } },
                    { bool: { should: [
                        { range: { score: { gte: numParam(q.winner_min_score, FILTER_DEFAULTS.winner_min_score) } } },
                        { range: { trending_score: { gte: numParam(q.winner_min_trending, FILTER_DEFAULTS.winner_min_trending) } } },
                    ], minimum_should_match: 1 } });
                const maxSeenAge = numParam(q.winner_max_seen_age_days, FILTER_DEFAULTS.winner_max_seen_age_days);
                if (maxSeenAge > 0) {
                    // Cùng định nghĩa Mongo computed/flag: chỉ last_seen
                    // >= presetNow - maxSeenAge (bỏ OR cờ cũ, xem Mongo).
                    conds.push({ range: { last_seen: { gte: presetNow - maxSeenAge * 24 * 3600 * 1000 } } });
                }
                conds.push(thumb);
            }
        }
        // preset la: khong dieu kien (nhu Mongo), nhung van kich rank-first sort
        // va chan scaling-thumb gate qua presetList o buildEsSearchFilters.
    }
    return conds;
}

function buildEsCountryCondition(countryParam, schema) {
    const codes = normalizeCountryCodes(countryParam);
    if (!codes.length) return null;
    if (codes.includes('other')) {
        // must_not terms khop ca missing/rong nhu $nin Mongo.
        const otherCond = (schema && schema.otherFlag)
            ? { term: { 'filter_signals.is_other': true } }
            : { bool: { must_not: [{ terms: { countries_lower: SPECIFIC_COUNTRY_CODES.flatMap(countryMatchValues) } }] } };
        const rest = codes.filter((c) => c !== 'other');
        if (!rest.length) return otherCond;
        return { bool: { should: [otherCond, { terms: { countries_lower: rest.flatMap(countryMatchValues) } }], minimum_should_match: 1 } };
    }
    return { terms: { countries_lower: codes.flatMap(countryMatchValues) } };
}

// Moi filter khong-text cua /api/ads/search. Tra {unsupported} khi schema
// Mongo chua co field lower ma query dung page_name/domain (duong Mongo cu
// dung regex tren field goc; ES khong co ban lower dang tin thi khong doan).
function buildEsSearchFilters(q, schema, opts) {
    const now = (opts && opts.now) || Date.now();
    const presetNow = (opts && typeof opts.presetNow === 'number') ? opts.presetNow : now;
    const industryField = (opts && opts.industryField) || 'industry';
    const filters = [];
    const push = (c) => { if (c) filters.push(c); };
    if ((q.page_name || q.domain) && !(schema && schema.lower)) {
        return { unsupported: 'schema-lower-missing' };
    }
    if (q.country) push(buildEsCountryCondition(q.country, schema));
    if (q.page_name) push({ prefix: { page_name_lower: String(q.page_name).trim().toLowerCase() } });
    if (q.domain) {
        const d = normalizeDomainInput(q.domain);
        if (d) push({ bool: { should: [
            { prefix: { domain_lower: d } },
            { term: { domain_suffixes: d } }, // = regex \.d$ (subdomain), khong leading wildcard
        ], minimum_should_match: 1 } });
    }
    if (q.is_active !== undefined) {
        const activeBool = parseActiveParam(q.is_active);
        if (activeBool === true) push({ range: { last_seen: { gte: now - ACTIVE_WINDOW_MS } } });
        else if (activeBool === false) push({ range: { last_seen: { lt: now - ACTIVE_WINDOW_MS } } });
    }
    if (q.date_from || q.date_to) {
        // format epoch_second tuong minh: so tran trong range date co the bi
        // hieu la epoch_millis tuy mapping, khong de may rui.
        push(esRange('start_date', { gte: parseDateParam(q.date_from), lte: parseDateParam(q.date_to) }, { format: 'epoch_second' }));
    }
    const minScore = numberParamOrNaN(q.min_score), maxScore = numberParamOrNaN(q.max_score);
    push(esRange('score', { gte: Number.isFinite(minScore) ? minScore : null, lte: Number.isFinite(maxScore) ? maxScore : null }));
    if (q.level) {
        const words = normalizeLevelWords(q.level);
        if (words.length) push({ bool: { should: words.map((w) => ({
            wildcard: { level_lower: { value: `*${escapeWildcard(w.toLowerCase())}*` } },
        })), minimum_should_match: 1 } });
    }
    const tiers = normalizeSpendTiers(q.estimated_spend);
    if (tiers.length) push({ terms: { estimated_spend: tiers } });
    const lo = numberParamOrNaN(q.min_spend_usd), hi = numberParamOrNaN(q.max_spend_usd);
    push(esRange('estimated_spend_usd', { gte: Number.isFinite(lo) ? lo : null, lte: Number.isFinite(hi) ? hi : null }));
    if (Number.isFinite(numberParamOrNaN(q.min_trending_score))) {
        push({ range: { trending_score: { gte: numberParamOrNaN(q.min_trending_score) } } });
    }
    if (q.funnel) {
        const funnelValues = normalizeFunnelValues(q.funnel);
        if (funnelValues.length) push({ terms: { funnel: funnelValues } });
    }
    const presetList = normalizePresetNames(q.filter);
    filters.push(...buildEsPresetConditions(q.filter, q, { useFlags: schema && schema.flags, now, presetNow }));
    const industryValues = normalizeIndustryValues(q.industry);
    const dedupeOn = dedupeEnabled(q);
    let dedupeFallback = null;
    if (dedupeOn) {
        if (schema && schema.groupRep) push({ term: { is_group_rep: true } });
        else dedupeFallback = 'schema';
    }
    // Tuoi 45 ngay luon co: preset da biet thi neo anchor khi stale
    // (presetNow), normal search giu now de total khong doi bat ngo.
    // Active o tren van theo now that nen active+preset stale: active thang.
    push({ range: { last_seen: { gte: (hasKnownPreset(q.filter) ? presetNow : now) - STALE_AD_MAX_AGE_MS } } });
    if (industryValues.length) push({ terms: { [industryField]: industryValues } });
    push({ terms: { creative_rank: hideEntertainmentEnabled(q, industryValues) ? [0, 1] : [0, 1, 2] } });
    const sortInfo = resolveSearchSort(q.filter, q, { hasCreativeRank: schema && schema.rank, hasPresetPriority: schema && schema.priority });
    if (sortInfo.rankFirst) {
        // Khac Mongo cu co chu dich: exists ap cho CA list lan total (Mongo bo
        // exists khi dem nen total co the > vu tru list). Sau FULL moi doc deu
        // co preset_priority nen thuc te khong lech; doc thieu field thi total
        // ES thap hon dung bang so doc khong bao gio hien duoc.
        for (const f of RANK_FIRST_EXISTS_FIELDS) if (f in sortInfo.sortOptions) push({ exists: { field: f } });
    }
    const scalingSortThumbOnly = shouldForceThumbnailForScalingSort(sortInfo, presetList);
    if (scalingSortThumbOnly) push({ term: { has_real_thumbnail: true } });
    return { filters, presetList, industryValues, sortInfo, scalingSortThumbOnly, dedupeOn, dedupeFallback };
}

// Sort ES. Missing theo Mongo (null/missing la nho nhat): asc -> _first,
// desc -> _last. Tie-break ad_archive_id asc (Mongo cu khong co tie-break,
// thu tu hoa khong xac dinh; them de phan trang on dinh).
// Relevance: co text va (khong sort_by hoac sort_by=relevance) thi _score
// TOAN CUC (rank-first thi preset_priority/creative_rank truoc, dung thu tu
// JS re-sort cu) — khac ban cu o cho ban cu chi re-sort TRONG trang Mongo da
// cat theo score, nen trang 1+ co the khac; day la relevance dung nghia.
// sort_order bi bo qua khi relevance (nhu cu) va khi presetSort (resolveSearchSort).
function buildEsSort(sortInfo, q, keyword) {
    const entries = Object.entries(sortInfo.sortOptions);
    const fieldSort = ([field, order]) => ({ [field]: { order: order === 1 ? 'asc' : 'desc', missing: order === 1 ? '_first' : '_last' } });
    const tie = { ad_archive_id: { order: 'asc', missing: '_last' } };
    // sortOptions trending/scaling da co tie-break score/start_date/
    // ad_archive_id (resolveSearchSort) — khong lap lai ad_archive_id.
    const hasIdTie = entries.some(([f]) => f === 'ad_archive_id');
    if (keyword && (q.sort_by === undefined || sortInfo.relevance)) {
        const rankEntries = sortInfo.rankFirst
            ? entries.filter(([f]) => f === 'preset_priority' || f === 'creative_rank') : [];
        return [...rankEntries.map(fieldSort), { _score: { order: 'desc' } }, tie];
    }
    return hasIdTie ? entries.map(fieldSort) : [...entries.map(fieldSort), tie];
}

function buildEsSearchRequest(q, schema, opts) {
    const built = buildEsSearchFilters(q, schema, opts);
    if (built.unsupported) return built;
    const keyword = (opts && opts.keyword) || '';
    const page = (opts && opts.page) || 1;
    const limit = (opts && opts.limit) || 100;
    const bool = { filter: built.filters };
    if (opts && opts.textQuery) bool.must = [opts.textQuery];
    return {
        ...built,
        request: {
            query: { bool },
            sort: buildEsSort(built.sortInfo, q, keyword),
            from: (page - 1) * limit,
            size: limit,
            track_total_hits: true,
            _source: ['ad_archive_id'],
        },
    };
}

// Readiness: mapping du field + du lieu da FULL bang code moi. PUT mapping
// xong ma chua FULL thi field moi trong -> bat co luc do se rong, nen phai
// dem es_schema_version=2 (mac dinh >=90% doc; ES khong xoa doc cu nen khong
// doi 100%, chinh bang ES_FULL_SEARCH_MIN_COVERAGE). Cache 5 phut, 1 query
// size=0 + 1 agg filter.
const ES_FULL_PROBE_TTL_MS = 5 * 60 * 1000;
let esFullProbeCache = { at: 0, index: null, probe: null };
let esFullProbeInFlight = null;
function resetEsFullProbe() { esFullProbeCache = { at: 0, index: null, probe: null }; esFullProbeInFlight = null; }
async function refreshEsFullProbe(esClient, index) {
    const now = Date.now();
    if (esFullProbeCache.probe && esFullProbeCache.index === index && now - esFullProbeCache.at < ES_FULL_PROBE_TTL_MS) return esFullProbeCache.probe;
    if (esFullProbeInFlight) return esFullProbeInFlight;
    esFullProbeInFlight = (async () => {
        let probe;
        try {
            // maxRetries 0 + timeout tuong minh: mac dinh client retry co
            // backoff lam 1 probe ES down mat ~7s (do test 100k 11/12), cong
            // probe dedupe cu thanh request dau ~19s. Fallback Mongo nhanh
            // hon retry. Cung quy tac da ap cho probe dedupe + text ES cu.
            const mapping = await esClient.indices.getMapping({ index },
                { requestTimeout: esSearchTimeoutMs(), maxRetries: 0 });
            const first = Object.values(mapping || {})[0];
            const props = first?.mappings?.properties || mapping?.mappings?.properties || {};
            const missing = ES_REQUIRED_FIELDS.filter((f) => !props[f]);
            const industry = props.industry;
            const industryField = industry && industry.type === 'keyword' ? 'industry'
                : (industry && industry.type === 'text' && industry.fields && industry.fields.keyword ? 'industry.keyword' : null);
            if (!industryField) missing.push('industry(keyword)');
            if (missing.length) {
                probe = { ready: false, reason: `mapping-thieu:${missing.join(',')}`, industryField: industryField || 'industry' };
            } else {
                const resp = await esClient.search({
                    index, size: 0, track_total_hits: true,
                    query: { match_all: {} },
                    aggs: { v2: { filter: { term: { es_schema_version: ELASTIC_SCHEMA_VERSION } } } },
                }, { requestTimeout: esSearchTimeoutMs(), maxRetries: 0 });
                const total = typeof resp.hits?.total === 'number' ? resp.hits.total : (resp.hits?.total?.value ?? 0);
                const v2 = resp.aggregations?.v2?.doc_count ?? 0;
                const minCoverageRaw = Number(process.env.ES_FULL_SEARCH_MIN_COVERAGE);
                const minCoverage = Number.isFinite(minCoverageRaw) && minCoverageRaw >= 0 && minCoverageRaw <= 1 ? minCoverageRaw : 0.9;
                const coverage = total > 0 ? v2 / total : 0;
                probe = total > 0 && coverage >= minCoverage
                    ? { ready: true, industryField, total, v2, coverage }
                    : { ready: false, reason: `chua-full:v2=${v2}/${total}`, industryField, total, v2, coverage };
            }
        } catch (e) {
            probe = { ready: false, reason: `es-loi:${e.message}`, industryField: 'industry' };
        }
        if (!probe.ready) console.warn('[Search API] ES full search chua san sang, fallback Mongo:', probe.reason);
        esFullProbeCache = { at: Date.now(), index, probe };
        return probe;
    })();
    try { return await esFullProbeInFlight; } finally { esFullProbeInFlight = null; }
}

async function esSearchOnce(esClient, index, request) {
    const timeoutMs = esSearchTimeoutMs();
    const resp = await esClient.search(
        { index, timeout: `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`, ...request },
        { requestTimeout: timeoutMs + 2000, maxRetries: 0 });
    const hits = resp.hits?.hits || [];
    const total = typeof resp.hits?.total === 'number' ? resp.hits.total : (resp.hits?.total?.value ?? hits.length);
    return { hits, total, took: resp.took };
}

// Text search can bang goi y (14/12/2026). Bryan: chat hon ban cu nhung
// "ko can qua chat che dau, vi tool van theo ca huong goi y nua. Nhung ko
// duoc qua de dai, co the ko dau: Dong gia = dong gia".
// Contract duong ES khi ES khoe — cac lop chay tuan tu, lop sau CHI chay
// khi moi lop truoc 0 hit trong dung tap da loc, moi lop gom moi filter:
//  1. exact-phrase: dung cum lien nhau, dung thu tu (slop 0), trong CUNG
//     MOT field (text|headline|description|page_name). Mot token = nguyen
//     token. Khong dung full_text_search (copy_to) nen token khong vat qua
//     ranh gioi field va page_name khong tron token voi noi dung; page_name
//     la field rieng boost thap de van tim brand/page. Headline/description
//     khop duoc nhung SEARCH_PROJECTION khong tra 2 field nay nen card co
//     the khong hien cho khop — gioi han hien thi, khong phai sai query.
//  2. near-phrase (chi cum nhieu token): DU MOI token, cung 1 field,
//     match_phrase slop 2 (chen toi da 2 token giua cac token cua cum, vd
//     "dong ho gia" / "dong ho dep gia" cho "dong gia"). Token xa hon,
//     thieu 1 token, hoac chia 2 field thi khong vao. Khong token-AND toan
//     doc, khong non-strict 2/3, khong OR.
//  3. prefix (cuu go do, co guard): match_phrase_prefix rieng tung field,
//     token tru token cuoi phai dung va ke nhau. Mot token chi cuu khi dai
//     >=4 ky tu (collag->collagen; COD 3 ky tu KHONG bung thanh code).
//     Nhieu token chi cuu khi token cuoi >=2 ky tu (cac token truoc da neo
//     cum; "dong gi" co the ra gia/giam/giay nen tap nay rong hon cum dung
//     — chi xuat hien khi 2 lop tren 0, log pass=prefix de soi). Tien to
//     1 ky tu / chi dau cau thi khong cuu. max_expansions 200 chan chi phi (50 cat tien to so ngan nhu 99 trong test 100k).
// Analyzer folded standard+lowercase+asciifolding: khong dau va hoa/thuong
// nhu nhau ("Dong gia" = "dong gia" = "DONG GIA", cung tap trong cung
// filter/sort) — day la lop RECALL, giu nguyen lam must. Uu tien dung dau
// (17/12/2026): moi field co multi-field .exact (analyzer standard giu
// dau, analyzer.js khai mapping + FULL populate). Chi khi query CO dau
// (strip diacritics khac query goc, ke ca đ/Đ) moi them clause
// match_phrase tren <field>.exact cung field/cung slop cua lop dang chay
// lam should boost lon (EXACT_ACCENT_BOOST_MULTIPLIER x boost field) de
// "dép" that xep tren "đẹp"/"dẹp" va cham folded, "đồng giá" tren cum va
// cham. Query khong dau ("dong gia", "dep") KHONG them clause exact:
// query y het ban cu, recall + thu tu khong doi (khong day ad viet khong
// dau len tren ad viet dung dau chi vi user go khong dau).
// Cau truc moi lop khi co dau: bool { must: [folded cu], should: [exact],
// minimum_should_match: 0 }. Exact la should thuan: khong doi tap hit/
// total cua lop, khong tao hit gia chan lop sau (folded exact-phrase 0 hit
// thi van xuong near/prefix du exact clause co khop o dau do — exact chi
// cong diem cho doc da qua must). Truoc khi FULL populate .exact (ke ca
// khi mapping chua co sub-field) clause exact khong khop doc nao, must
// folded van tra ket qua nhu cu, khong loi/0 hit. Sort tuong minh
// (start_date/spend/reach/score...) khong dung _score (buildEsSort) nen
// boost khong chen vao thu tu do; chi sort relevance (sort_by=relevance
// hoac khong sort_by khi co text) moi xep theo _score da cong boost.
// Duong legacy full_text_search/Mongo fallback KHONG co exact boost (giu
// nguyen query cu, khong cham them): chi duong full-ES nay co.
// Query + doc deu normalize NFC (clipboard/macOS NFD: "de\u0301p" boost
// nhu "dép"); hoa/thuong do lowercase o ca 2 analyzer xu ly, đ/Đ giu
// nguyen o .exact (khong fold thanh d).
// Total/phan trang exact theo lop da tra ket qua vi ES dem + cat trang
// trong 1 query, khong over-fetch. 0 hit ca cac lop thi tra 0 cua ES,
// khong regex Mongo cham.
const STRICT_TEXT_FIELDS = [['text', 10], ['headline', 8], ['description', 5], ['page_name', 3]];
const NEAR_PHRASE_SLOP = 2;
// He so boost dung dau so voi boost field folded. 20x: trong cung 1 lop,
// doc dung dau o bat ky field nao (thap nhat page_name 3*20=60) van tren
// doc va cham folded khop ca 4 field (10+8+5+3=26, truoc BM25 tf/idf/
// norm) — dung dau la tin hieu chinh, field/tf/idf folded la phu. Thu tu
// giua cac doc cung dung dau van theo boost field nhu cu (text > headline
// > description > page_name) vi he so nhan chung.
const EXACT_ACCENT_BOOST_MULTIPLIER = 20;
function textQueryTokens(keyword) {
    return String(keyword).normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}
// Query co tin hieu dau hay khong: bo dau (ke ca đ->d) ma khac ban goc.
// Nhan kw da normalize NFC + trim o caller.
function hasAccentSignal(kw) {
    return stripViDiacritics(kw) !== kw;
}
function perFieldTextQuery(makeClause) {
    return { bool: { should: STRICT_TEXT_FIELDS.map(([f, b]) => makeClause(f, b)), minimum_should_match: 1 } };
}
// Boc query folded lam must + clause exact lam should (chi khi co dau).
// Khong dau thi tra nguyen foldedQuery (cau truc y het ban cu).
function withExactAccentBoost(foldedQuery, kw, makeExactClause) {
    if (!hasAccentSignal(kw)) return foldedQuery;
    return {
        bool: {
            must: [foldedQuery],
            should: STRICT_TEXT_FIELDS.map(([f, b]) => makeExactClause(f, b * EXACT_ACCENT_BOOST_MULTIPLIER)),
            minimum_should_match: 0,
        },
    };
}
function buildStrictTextSearchQuery(keyword) {
    const kw = String(keyword).normalize('NFC').trim();
    return withExactAccentBoost(
        perFieldTextQuery((field, boost) => ({ match_phrase: { [field]: { query: kw, slop: 0, boost } } })),
        kw,
        (field, boost) => ({ match_phrase: { [`${field}.exact`]: { query: kw, slop: 0, boost } } }));
}
function buildNearTextSearchQuery(keyword) {
    const kw = String(keyword).normalize('NFC').trim();
    return withExactAccentBoost(
        perFieldTextQuery((field, boost) => ({ match_phrase: { [field]: { query: kw, slop: NEAR_PHRASE_SLOP, boost } } })),
        kw,
        (field, boost) => ({ match_phrase: { [`${field}.exact`]: { query: kw, slop: NEAR_PHRASE_SLOP, boost } } }));
}
function buildPrefixTextSearchQuery(keyword) {
    const kw = String(keyword).normalize('NFC').trim();
    return withExactAccentBoost(
        perFieldTextQuery((field, boost) => ({ match_phrase_prefix: { [field]: { query: kw, max_expansions: 200, boost } } })),
        kw,
        (field, boost) => ({ match_phrase_prefix: { [`${field}.exact`]: { query: kw, max_expansions: 200, boost } } }));
}
// Danh sach lop text theo thu tu; guard nam o day de unit test duoc.
function buildTextSearchPasses(keyword) {
    const tokens = textQueryTokens(keyword);
    const passes = [['exact-phrase', buildStrictTextSearchQuery(keyword)]];
    if (tokens.length > 1) passes.push(['near-phrase', buildNearTextSearchQuery(keyword)]);
    const last = tokens[tokens.length - 1] || '';
    if ((tokens.length === 1 && last.length >= 4) || (tokens.length > 1 && last.length >= 2)) {
        passes.push(['prefix', buildPrefixTextSearchQuery(keyword)]);
    }
    return passes;
}

// Chay duong ES cho /api/ads/search. Tra null = caller chay duong Mongo cu
// nguyen ven (moi ly do fallback deu log). Khong bao gio tra rong am tham khi
// ES chua san sang/loi.
async function runEsFullSearch({ esClient, index, adsCol, q, schema, page, limit, keyword, anchorInfo }) {
    if ((page - 1) * limit + limit > esMaxResultWindow()) {
        console.warn(`[Search API] ES full: from+size=${(page - 1) * limit + limit} vuot max_result_window=${esMaxResultWindow()}, fallback Mongo (FE toi da trang 50 x 30).`);
        return null;
    }
    const probe = await refreshEsFullProbe(esClient, index);
    if (!probe.ready) return null;
    const now = Date.now();
    const anchor = anchorInfo || await getDatasetAnchorInfo(adsCol, now);
    const baseOpts = { now, presetNow: anchor.presetNowMs, industryField: probe.industryField, keyword, page, limit };
    // Text: cac lop can bang goi y (buildTextSearchPasses), lop sau chi
    // khi lop truoc 0 hit. Ban cu phrase -> token-AND -> non-strict 2/3
    // -> regex la qua de dai; ban nay luon du moi token trong 1 field.
    const passes = keyword ? buildTextSearchPasses(keyword) : [[null, null]];
    let built = null, result = null, passUsed = null;
    try {
        for (const [name, textQuery] of passes) {
            built = buildEsSearchRequest(q, schema, { ...baseOpts, textQuery });
            if (built.unsupported) {
                console.warn('[Search API] ES full khong ho tro shape nay, fallback Mongo:', built.unsupported);
                return null;
            }
            result = await esSearchOnce(esClient, index, built.request);
            passUsed = name;
            if (result.total > 0) break;
        }
    } catch (e) {
        console.warn('[Search API] ES full search loi/timeout, fallback Mongo:', e.message);
        return null;
    }
    // Text 0 hit o moi lop khi ES khoe: tra 0 cua ES ngay, khong chay lai
    // duong Mongo regex cu (3 case live 13/12 cham 15-40s UI). ES tat/loi/
    // chua san sang/trang sau vuot window van fallback duong Mongo cu
    // nguyen ven o tren, nen rollback khong doi; doi lai cac duong rollback
    // do van long nhu cu (3 luot + regex), khong phai contract nay.
    const ids = result.hits.map((h) => String(h?._source?.ad_archive_id || h?._id)).filter(Boolean);
    let docs = [];
    if (ids.length) {
        const runFetch = (useHint) => {
            const cursor = adsCol.find({ ad_archive_id: { $in: ids } })
                .project(SEARCH_PROJECTION).maxTimeMS(SEARCH_FIND_MAX_TIME_MS);
            if (useHint) cursor.hint('ad_archive_id_unique');
            return cursor.toArray();
        };
        try { docs = await runFetch(true); } catch (hintErr) {
            if (isCountTimeoutError(hintErr)) throw hintErr;
            console.warn('[Search API] ES full: Mongo fetch hint loi, thu lai khong hint:', hintErr.message);
            docs = await runFetch(false);
        }
    }
    const byId = new Map();
    for (const d of docs) if (d.ad_archive_id != null && !byId.has(String(d.ad_archive_id))) byId.set(String(d.ad_archive_id), d);
    let results = ids.map((id) => byId.get(id)).filter(Boolean);
    if (results.length !== ids.length) {
        // ES khong xoa doc cu (bulk index only): ID con trong ES nhung Mongo
        // da khong con thi trang ngan hon limit, total van la total ES.
        console.warn(`[Search API] ES full: ${ids.length - results.length}/${ids.length} ID khong con trong Mongo (ES stale).`);
    }
    if (built.dedupeOn && results.length > 1) {
        const seenIds = new Set();
        results = results.filter((d) => {
            const rawId = d.ad_archive_id != null ? d.ad_archive_id : d._id;
            if (rawId == null) return true;
            if (seenIds.has(String(rawId))) return false;
            seenIds.add(String(rawId));
            return true;
        });
    }
    stripExpiredVideoThumbs(results);
    refreshIsActive(results);
    if (esSearchDebugEnabled()) {
        console.log(JSON.stringify({ tag: 'es-full-search', pass: passUsed, total: result.total, returned: results.length, took_ms: result.took, page, limit }));
    }
    return {
        engine: 'elasticsearch',
        body: {
            success: true,
            ...anchorMetadata(anchor, anchor.applied && hasKnownPreset(q.filter)),
            applied_presets: built.presetList,
            applied_industries: built.industryValues,
            applied_filters: {
                text: q.text ? String(q.text) : null,
                country: q.country ? normalizeCountryCodes(q.country) : [],
                page_name: q.page_name ? String(q.page_name) : null,
                domain: q.domain ? String(q.domain) : null,
                is_active: q.is_active !== undefined ? parseActiveParam(q.is_active) ?? null : null,
                industry: built.industryValues,
                estimated_spend: normalizeSpendTiers(q.estimated_spend),
                funnel: q.funnel ? normalizeFunnelValues(q.funnel) : [],
                sort_by: built.sortInfo.sortOptions,
                scaling_sort_thumbnail_only: built.scalingSortThumbOnly,
                product_first: productFirstEnabled(q),
                hide_entertainment: hideEntertainmentEnabled(q, built.industryValues),
                dedupe: built.dedupeOn,
            },
            schema_fallback: {
                lower_fields: !schema.lower,
                country_fields: !schema.country,
                industry_field: !schema.industry,
                preset_flags: !schema.flags,
                creative_rank: !schema.rank,
                dedupe_group_fields: !schema.groupRep,
                dedupe_priority: !schema.priority,
            },
            ...(built.dedupeFallback ? { dedupe_fallback: built.dedupeFallback } : {}),
            pagination: { total: result.total, page, limit, pages: Math.ceil(result.total / limit) },
            data: results,
        },
    };
}

// filter-stats tren ES: 1 query size=0 (total = chi tuoi 45 ngay nhu cu,
// KHONG gate rank/rep; 3 preset = tuoi + rank[0,1] + rep khi schema co +
// dieu kien preset). Tra null de fallback Mongo khi chua san sang/loi.
function buildEsFilterStatsRequest(schema, opts) {
    const now = (opts && opts.now) || Date.now();
    const presetNow = (opts && typeof opts.presetNow === 'number') ? opts.presetNow : now;
    // Badge + total filter-stats neo anchor khi stale (endpoint preset):
    // badge khớp list preset global (cùng cổng tươi 45 ngày neo anchor,
    // rank[0,1], rep; ngoài country/industry/status/text).
    const fresh = { range: { last_seen: { gte: presetNow - STALE_AD_MAX_AGE_MS } } };
    const aggs = {};
    for (const name of ['new_ads', 'ready_to_scale', 'weekly_winner']) {
        const filter = [...buildEsPresetConditions(name, {}, { useFlags: schema && schema.flags, now, presetNow }),
            { terms: { creative_rank: [0, 1] } }];
        if (schema && schema.groupRep) filter.push({ term: { is_group_rep: true } });
        aggs[name] = { filter: { bool: { filter } } };
    }
    return { size: 0, track_total_hits: true, query: { bool: { filter: [fresh] } }, aggs };
}
async function runEsFilterStats({ esClient, index, schema, adsCol, anchorInfo }) {
    const probe = await refreshEsFullProbe(esClient, index);
    if (!probe.ready) return null;
    try {
        const timeoutMs = esSearchTimeoutMs();
        const anchor = anchorInfo || (adsCol ? await getDatasetAnchorInfo(adsCol) : resolvePresetAnchor(null, Date.now()));
        const resp = await esClient.search(
            { index, timeout: `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`, ...buildEsFilterStatsRequest(schema, { now: anchor.nowMs, presetNow: anchor.presetNowMs }) },
            { requestTimeout: timeoutMs + 2000, maxRetries: 0 });
        const total = typeof resp.hits?.total === 'number' ? resp.hits.total : (resp.hits?.total?.value ?? 0);
        const presets = {};
        for (const name of ['new_ads', 'ready_to_scale', 'weekly_winner']) presets[name] = resp.aggregations?.[name]?.doc_count ?? 0;
        if (esSearchDebugEnabled()) console.log(JSON.stringify({ tag: 'es-filter-stats', total, presets, took_ms: resp.took }));
        const meta = anchorMetadata(anchor, anchor.applied);
        return { engine: 'elasticsearch', body: { success: true, ...meta, data: { total, presets, ...meta, defaults: FILTER_DEFAULTS, industries: INDUSTRIES, schema_fallback: { preset_flags: !schema.flags, industry_field: !schema.industry } } } };
    } catch (e) {
        console.warn('[Search API] ES filter-stats loi/timeout, fallback Mongo:', e.message);
        return null;
    }
}

function initSearchServer(dbInstance) {
    const esClient = new Client({ node: process.env.ELASTICSEARCH_URL || 'http://localhost:9200' });
    const ELASTIC_INDEX = process.env.ELASTICSEARCH_INDEX || 'fb_ads_analyzer';

    const adsCol = dbInstance.collection('analyzed_ads');

    const imageStoragePath = path.join(__dirname, '..', '..', 'storage', 'images');
    if (!fs.existsSync(imageStoragePath)) {
        fs.mkdirSync(imageStoragePath, { recursive: true });
    }

    app.use(express.json());
    app.use(cors({
        origin: '*',
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'x-fb-internal-token'],
        credentials: true
    }));
    app.use('/static/images', express.static(imageStoragePath));
    app.use(checkSpecialHeader);

    // ===== BO QUET ADS 1 NUT BAM (14/12/2026) =====
    // Engine/state rieng trong ./scan/, mount sau internal token, deps tiem
    // tuong minh (khong circular require). KHONG sua hanh vi search chung:
    // scan co query ES rieng, loi that khi ES chua san sang, khong fallback.
    require('./scan/scan-routes').mountScanRoutes(app, {
        adsCol, esClient, index: ELASTIC_INDEX,
        helpers: { buildEsCountryCondition, countryMatchValues, normalizeCountryCodes,
            refreshEsFullProbe, refreshSchemaProbe, getFreshness, stripExpiredVideoThumbs,
            ACTIVE_WINDOW_MS, STALE_AD_MAX_AGE_MS, SEARCH_FIND_MAX_TIME_MS },
    });

    // ===== ADS TƯƠNG TỰ (dùng chung cho detail + endpoint /similar) =====
    // Tầng similar (xem buildSimilarTiers ở module-level): cùng Domain
    // (khớp chính xác, index domain_score) -> cùng Page (index page_score)
    // -> cùng industry -> mọi ad khác, tầng nào cũng loại duplicate.
    // Không dùng regex ở đây để tránh quét toàn collection như vụ page_name.
    // LOẠI DUPLICATE: ad tương tự phải KHÁC text chuẩn hóa của ad gốc.
    // Đây đúng định nghĩa duplicate mà analyzer dùng để tính
    // duplicates_count: text = normalized_text || normalize(text)
    // (chữ thường, gộp khoảng trắng, giữ dấu), đếm trùng qua textMap,
    // ưu tiên collation_count của Meta; text rỗng không tính là duplicate
    // nên ad gốc text rỗng thì không loại trừ gì thêm. Nhóm collation của
    // Meta không có ID riêng được lưu, nên không lọc trực tiếp theo nhóm
    // đó được — ad cùng nhóm collation chia sẻ cùng creative text nên
    // trong cùng domain/page, lọc theo normalized_text sẽ loại được
    // chúng. Ad cùng hình nhưng khác text thì KHÔNG bị tính là duplicate
    // theo định nghĩa này nên vẫn được giữ lại.
    const SIMILAR_PROJECTION = {
        ad_archive_id: 1, ad_library_url: 1, page_name: 1, text: { $substrCP: ["$text", 0, 150] }, score: 1,
        trending_score: 1, estimated_spend_usd: 1, start_date: 1, duplicates_count: 1, duration_days: 1,
        industry: 1, duplicate_group_size: 1, duplicate_group_key: 1, thumbnail_r2: 1, thumbnail_local: 1, images: { $slice: 1 }, videos: { $slice: 1 }
    };

    async function fetchSimilarAds(sourceAd, adId, page, limit) {
        const tiers = buildSimilarTiers(sourceAd, adId);
        const similarAds = await fillSimilarAds(adsCol, tiers, page, limit, SIMILAR_PROJECTION, similarDupTextOf(sourceAd));
        // Bug 6: thumbnail video tạm hết hạn -> null (placeholder thay
        // vì khung đen), cùng cách search list đã làm.
        stripExpiredVideoThumbs(similarAds);
        let total;
        if (similarAds.length < limit) {
            // Fill đã cạn mọi tầng (số đã lấy < need) -> total chính xác
            // bằng số ad tương tự thật, không cần đếm union (đắt).
            total = (page - 1) * limit + similarAds.length;
        } else {
            // Còn đủ limit -> có thể còn trang sau: đếm bằng query rẻ
            // (chỉ equality + is_group_rep, xem buildSimilarCountQuery).
            const countQuery = buildSimilarCountQuery(tiers);
            total = countQuery ? await countSimilarTotal(adsCol, countQuery) : null;
            if (total === null) total = similarAds.length;
        }
        const effectiveTotal = total === 0 && similarAds.length ? similarAds.length : total;
        return { similarAds, total: effectiveTotal, pages: Math.ceil(effectiveTotal / limit), has_more: page * limit < effectiveTotal };
    }

    /**
     * 🟢 API 1: TÌM KIẾM QUẢNG CÁO (Nâng cấp bộ lọc chuẩn Minea)
     * Thêm param `filter` (preset): new_ads | ready_to_scale | weekly_winner
     * (nhiều preset cách nhau bằng dấu phẩy, kết hợp AND với các filter khác).
     * Thêm param `industry`: beauty_health,fashion,... (xem INDUSTRIES;
     * nhiều giá trị cách nhau bằng dấu phẩy, kết hợp AND với các filter khác).
     * Ngưỡng chỉnh qua: new_max_days, scale_min_days, scale_max_days,
     * scale_min_duplicates, scale_min_scaling_score, winner_min_score,
     * winner_min_trending, winner_min_duplicates, winner_min_days,
     * winner_max_days, winner_max_seen_age_days.
     */
    app.get('/api/ads/search', async (req, res) => {
        try {
            // Chuẩn hóa tham số: chấp nhận alias + nhãn FE (xem
            // normalizeQueryParams). Probe schema 1 lần để biết field mới
            // đã có trên doc chưa — chưa có thì dùng fallback field gốc.
            const q = normalizeQueryParams(req.query);
            const schema = await refreshSchemaProbe(adsCol);
            const anchorInfo = await getDatasetAnchorInfo(adsCol);
            const searchNowMs = anchorInfo.nowMs;
            const dedupeOn = dedupeEnabled(q);
            const esDedupeAvailable = dedupeOn ? await refreshEsDedupeProbe(esClient) : false;
            let dedupeFallback = null; // 'schema' | 'mongo': dedupe bật nhưng chưa lọc được ở tầng đó
            const {
                text,
                country,
                date_from,
                date_to,
                min_score,
                max_score,
                level,
                estimated_spend,
                min_trending_score,
                funnel,
                page_name,     // Lọc theo tên Page
                domain,        // Lọc theo tên miền
                is_active,     // Lọc theo trạng thái quảng cáo (true/false)
                filter,        // Preset kiểu Minea: new_ads | ready_to_scale | weekly_winner
                industry,      // Lọc theo ngành nghề: beauty_health,fashion,... (xem INDUSTRIES)
            } = q;

            const page = Math.max(parseInt(q.page, 10) || 1, 1);
            const limit = Math.min(Math.max(parseInt(q.limit, 10) || 100, 1), 100);
            const skip = (page - 1) * limit;

            const query = {};
            let esRank = null; // thứ hạng ES, dùng sort theo relevance khi không có sort_by tường minh
            let searchFallback = null; // 'mongo' khi ES lỗi/0-hit và phải lọc bằng Mongo
            let esIdsFetched = 0; // số ID ES trả (để phát hiện trang thiếu dòng khi dedupe qua Mongo)
            let esIdsCapped = false;
            let esTotalHits = null; // total thật ES khớp (track_total_hits), null khi không qua ES

            // 1. SEARCH TEXT (Elasticsearch, fallback Mongo khi ES lỗi/0-hit)
            // Chất lượng: match_phrase (cụm đúng thứ tự) + match operator AND (đủ
            // mọi token) để "Thực phẩm chức năng" không trả về "Đà Nẵng"/"Đa năng"
            // (trước đây match OR + minimum_should_match 1 nên trúng 1 token "năng"
            // là đã lọt). Strict mà 0 hit thì fallback sang OR như cũ. ES lỗi
            // hoặc cả 2 lượt đều 0 hit thì fallback sang regex Mongo trên
            // text/page_name thay vì trả 500/rỗng (ES có thể chưa index kịp
            // hoặc đang down — text search vẫn phải chạy).
            //
            // PRESET + TỪ KHÓA (đường cờ): đường trên cắt top-N ID theo
            // relevance TOÀN KHO rồi mới lọc preset ở Mongo — ad thuộc preset
            // nhưng nằm ngoài top-N theo chữ bị rớt oan (đo 30/11: DB có 8 ad
            // Sẵn sàng Scale chứa "gia dụng", web chỉ hiện 1). Combo này hoãn
            // điều kiện chữ tới sau bước 3: lấy tập ứng viên preset trước rồi
            // match chữ trong tập đó (xem khối PRESET-KEYWORD bên dưới).
            // Mọi trường hợp khác giữ nguyên đường cũ qua applyLegacyTextSearch.
            const keyword = text ? (Array.isArray(text) ? text.map(x => String(x).trim()).filter(Boolean).join(" ") : String(text).trim()) : '';
            // FULL-ES (co ES_FULL_SEARCH, mac dinh tat): tra null o moi truong
            // hop chua san sang/loi/shape khong ho tro -> toan bo duong Mongo
            // cu ben duoi chay nguyen ven.
            if (esFullSearchEnabled()) {
                const esOut = await runEsFullSearch({ esClient, index: ELASTIC_INDEX, adsCol, q, schema, page, limit, keyword, anchorInfo });
                if (esOut) {
                    if (esSearchDebugEnabled()) res.set('X-Search-Engine', esOut.engine);
                    return res.json(esOut.body);
                }
                if (esSearchDebugEnabled()) res.set('X-Search-Engine', 'mongodb-fallback');
            }
            // Đường ứng viên-trước: preset đường cờ + từ khóa (#61) HOẶC
            // combo text + lọc nước/ngành không preset (mở rộng 04/12,
            // BUG-1). candidateMatchedTotal: total suy ra từ tập matched
            // của đường ứng viên (xem khối đếm bên dưới) — null khi
            // không dùng được (đường cũ / fallback regex).
            const usePresetFirstPath = Boolean(keyword) && comboKeywordFirstPath(q, schema.flags);
            let presetKeywordPathUsed = false;
            let candidateMatchedTotal = null;

            const applyLegacyTextSearch = async () => {
                if (!keyword) return;
                let esIds = null;
                // NOTE 2026-11-04 (BUG-01): esLimit phải khai báo NGOÀI
                // khối try — trước đây 'const esLimit' nằm trong try nên
                // dòng 'esIds.length >= esLimit' ở ngoài try ném
                // ReferenceError, mọi text search có hit ES đều HTTP 500.
                let esLimit = 5000;
                try {
                    // Dedupe qua Mongo (mapping ES chưa có field): over-fetch
                    // gấp đôi để trang ít bị thiếu dòng sau khi lọc đại diện.
                    const esMultiplier = (dedupeOn && !esDedupeAvailable) ? 10 : 5;
                    esLimit = textSearchLimit(page, limit, esMultiplier);
                    const esParams = {
                        index: ELASTIC_INDEX,
                        _source: ['ad_archive_id'],
                        size: esLimit,
                        track_total_hits: true
                    };

                    // Phrase-first: match đúng cụm trước; 0 hit mới rơi xuống
                    // token-AND (strict) rồi non-strict như cũ.
                    // maxRetries 0 (giu requestTimeout mac dinh khi ES song):
                    // ES down thi loi ngay xuong regex Mongo o catch, khong
                    // treo backoff retry moi request text.
                    let esResponse = await esClient.search({ ...esParams, query: buildPhraseSearchQuery(keyword, esDedupeAvailable) }, { maxRetries: 0 });
                    let hits = esResponse.hits?.hits || [];
                    if (!hits.length) {
                        esResponse = await esClient.search({ ...esParams, query: buildTextSearchQuery(keyword, true, esDedupeAvailable) }, { maxRetries: 0 });
                        hits = esResponse.hits?.hits || [];
                    }
                    if (!hits.length) {
                        esResponse = await esClient.search({ ...esParams, query: buildTextSearchQuery(keyword, false, esDedupeAvailable) }, { maxRetries: 0 });
                        hits = esResponse.hits?.hits || [];
                    }
                    // Total thật ES khớp (để báo total_capped): hits.total
                    // là {value, relation} ở ES 8, số ở bản cũ.
                    const esTotal = esResponse.hits?.total;
                    esTotalHits = typeof esTotal === 'number' ? esTotal : (esTotal?.value ?? null);

                    // _source thiếu ad_archive_id thì dùng _id của ES doc.
                    esIds = [...new Set(hits.map(hit => hit?._source?.ad_archive_id || hit?._id).filter(Boolean).map(String))];
                } catch (esError) {
                    console.warn('[Search API] ES lỗi, fallback Mongo cho text search:', esError.message);
                    searchFallback = 'mongo-after-es-error';
                }
                if (esIds && esIds.length) {
                    esRank = new Map(esIds.map((id, i) => [id, i]));
                    esIdsFetched = esIds.length;
                    esIdsCapped = esIds.length >= esLimit;
                    query.ad_archive_id = { $in: esIds };
                } else {
                    // ES 0 hit hoặc lỗi: regex Mongo (chậm, nhưng đúng).
                    // Dùng cụm đã escape, khớp chuỗi con trên 3 field text.
                    searchFallback = searchFallback || 'mongo';
                    const re = new RegExp(escapeRegExp(keyword), 'i');
                    const textOr = [{ normalized_text: re }, { text: re }, { page_name: re }];
                    // Đường cũ chạy trước mọi filter nên query.$or luôn trống
                    // ở đây; khi fallback từ đường preset (query đã có $or của
                    // country/domain) thì gộp cả hai bằng $and để không ghi đè.
                    if (query.$or) {
                        query.$and = [...(query.$and || []), { $or: query.$or }, { $or: textOr }];
                        delete query.$or;
                    } else {
                        query.$or = textOr;
                    }
                }
            };

            if (!usePresetFirstPath) {
                await applyLegacyTextSearch();
            }

            // 2. CÁC BỘ LỌC CHUẨN MINEA
            // country: equality trên countries_lower khi field đã có,
            // fallback equality trên field gốc khi chưa (probe quyết định).
            // Giá trị lạ (không map được mã/tên nước) -> bỏ qua, không lọc.
            if (country) {
                const countryCond = buildCountryCondition(country, schema);
                if (countryCond) {
                    if (countryCond.$or && query.$or) {
                        // Text fallback cũng dùng $or: gộp cả hai bằng $and
                        // để không ghi đè nhau.
                        const textOr = query.$or;
                        delete query.$or;
                        query.$and = [{ $or: textOr }, countryCond, ...(query.$and || [])];
                    } else Object.assign(query, countryCond);
                }
            }
            // page_name/domain: range trên *_lower khi field đã có, regex
            // tiền tố trên field gốc khi chưa (probe quyết định).
            if (page_name) {
                if (schema.lower) query.page_name_lower = lowerPrefixRange(page_name);
                else query.page_name = prefixRegex(page_name);
            }
            if (domain) {
                const domainCond = buildDomainCondition(domain, schema);
                if (domainCond) {
                    if (domainCond.$or && query.$or) {
                        // Text fallback cũng dùng $or: gộp cả hai bằng $and
                        // để không ghi đè nhau (cùng mẫu với country).
                        const textOr = query.$or;
                        delete query.$or;
                        query.$and = [{ $or: textOr }, domainCond, ...(query.$and || [])];
                    } else Object.assign(query, domainCond);
                }
            }
            // is_active: analyzer cũ không ghi field này -> lọc bằng
            // last_seen trong 7 ngày (cùng quy tắc analyzer bản mới ghi).
            if (is_active !== undefined) {
                const activeBool = parseActiveParam(is_active);
                if (activeBool !== undefined) Object.assign(query, buildActiveCondition(activeBool, searchNowMs));
            }

            if (date_from || date_to) {
                const fromSec = parseDateParam(date_from);
                const toSec = parseDateParam(date_to);
                query.start_date = {};
                if (fromSec !== null) query.start_date.$gte = fromSec;
                if (toSec !== null) query.start_date.$lte = toSec;
                if (Object.keys(query.start_date).length === 0) delete query.start_date;
            }

            const minScore = numberParamOrNaN(min_score), maxScore = numberParamOrNaN(max_score);
            if (Number.isFinite(minScore) || Number.isFinite(maxScore)) {
                query.score = {};
                if (Number.isFinite(minScore)) query.score.$gte = minScore;
                if (Number.isFinite(maxScore)) query.score.$lte = maxScore;
            }

            // level: regex $in trên giá trị có prefix emoji (xem
            // buildLevelCondition).
            if (level) {
                const levelCond = buildLevelCondition(level);
                if (levelCond) Object.assign(query, levelCond);
            }
            const spendCond = buildSpendCondition(estimated_spend, q.min_spend_usd, q.max_spend_usd);
            if (spendCond) {
                if (spendCond.$and) query.$and = [...(query.$and || []), ...spendCond.$and];
                else Object.assign(query, spendCond);
            }
            if (Number.isFinite(numberParamOrNaN(min_trending_score))) query.trending_score = { $gte: numberParamOrNaN(min_trending_score) };
            if (funnel) {
                const funnelValues = normalizeFunnelValues(funnel);
                if (funnelValues.length) query.funnel = { $in: funnelValues };
            }

            // 3. PRESET KIỂU MINEA + LỌC NGÀNH NGHỀ (kết hợp AND với mọi filter trên)
            const presetList = normalizePresetNames(filter);
            const presetConds = buildPresetConditions(filter, q, { useFlags: schema.flags, now: searchNowMs, presetNow: anchorInfo.presetNowMs });
            const industryCond = buildIndustryCondition(industry, schema);
            const industryValues = normalizeIndustryValues(industry);
            const andConds = [...presetConds];
            // Dedupe: chỉ hiện ad đại diện mỗi nhóm (analyzer ghi sẵn).
            // Field nhóm chưa có (analyzer cũ) thì không lọc, báo
            // fallback — list vẫn chạy, chỉ chưa gom nhóm.
            if (dedupeOn) {
                if (schema.groupRep) andConds.push({ is_group_rep: true });
                else dedupeFallback = 'schema';
            }
            // Ad chết cũ (last_seen > 45 ngày) là vô giá trị: ẩn khỏi
            // mọi list search + đếm (total khớp list). Dùng last_seen thay
            // vì cờ is_active vì cờ có thể cũ. Preset đã biết: cổng 45
            // ngày neo anchor khi stale (presetNow) để cohort preset
            // không tự rỗng; normal search giữ now (total không đổi).
            // Active ở trên theo now thật nên active+preset stale thì
            // active thắng.
            andConds.push(buildFreshAdCondition(hasKnownPreset(filter) ? anchorInfo.presetNowMs : searchNowMs));
            if (dedupeOn && esRank && !esDedupeAvailable && schema.groupRep) dedupeFallback = 'mongo';
            if (industryCond) andConds.push(industryCond);
            // Ẩn phim/giải trí (mặc định BẬT, xem hideEntertainmentEnabled).
            // Cờ bạc/lừa đảo (rank 3/4) không bao giờ hiện: ẩn phim BẬT thì
            // [0,1] đã loại cả rank 3/4; ẩn phim TẮT thì dùng [0,1,2] thay
            // vì bỏ hẳn điều kiện rank (xem fix 17/11).
            if (hideEntertainmentEnabled(q, industryValues)) andConds.push(buildHideEntertainmentCondition());
            else andConds.push(buildHideGamblingCondition());
            // 26/11: lọc "Mức độ Scaling" (scaling_level) ĐÃ BỎ theo yêu
            // cầu của Bryan — load chậm, kết hợp filter khác thì hỏng.
            // Param scaling_level FE còn gửi sẽ bị bỏ qua (không lọc,
            // không lỗi). buildScalingCondition giữ lại (export + test)
            // để khôi phục nhanh nếu cần, nhưng handler không gọi nữa.
            // Lưu ý: sort theo scaling_score ("Điểm Scaling") và preset
            // ready_to_scale KHÔNG bị bỏ — đó là cơ chế khác.
            // Sort theo rank chỉ có nghĩa khi doc đã có creative_rank
            // (probe rank=false -> bỏ rank, không thêm điều kiện $exists
            // làm preset trả rỗng như bản cũ khi analyzer chưa chạy lại).
            const sortInfo = resolveSearchSort(filter, q, { hasCreativeRank: schema.rank, hasPresetPriority: schema.priority });
            if (sortInfo.rankFirst) {
                // Chỉ preset_priority: creative_rank đã bị bound $in [0,1]/[0,1,2]
                // ở trên nên $exists của nó thừa (xem RANK_FIRST_EXISTS_FIELDS).
                for (const f of RANK_FIRST_EXISTS_FIELDS) if (f in sortInfo.sortOptions) andConds.push({ [f]: { $exists: true } });
            }
            // Bug 4: sort scaling_score thuần (không preset) ép ảnh thật
            // như preset ready_to_scale — xem shouldForceThumbnailForScalingSort.
            const scalingSortThumbOnly = shouldForceThumbnailForScalingSort(sortInfo, presetList);
            if (scalingSortThumbOnly) andConds.push(REAL_THUMBNAIL_COND);
            if (andConds.length) query.$and = [...(query.$and || []), ...andConds];

            // PRESET + TỪ KHÓA (đường cờ): match chữ trong tập ứng viên preset.
            // Tập ứng viên = query hiện tại (preset + tươi + rep + rank + ảnh
            // + mọi filter khác, CHƯA có điều kiện chữ) — đúng tập mà đếm/list
            // sẽ dùng nên count và list nhất quán. Lấy ID ứng viên trước, rồi
            // ES text search có lọc ids theo tập đó. Mọi lỗi ở đường này đều
            // rơi về applyLegacyTextSearch (đường cũ) + log, không trả rỗng oan.
            if (usePresetFirstPath) {
                let candidateIds = null;
                try {
                    const candHint = resolveCandidateFindHint(q, query);
                    // Count-first gate (fix text-slow 09/12): đếm tập ứng viên
                    // trước khi fetch — đếm qua index (COUNT_SCAN, không FETCH)
                    // nên rẻ, trong khi fetch 150k doc để rồi vượt cap là phí
                    // tới 20s (vd text+VN: tập ~206k, luôn vượt cap 150k).
                    // Đếm > cap thì bỏ qua fetch, rơi thẳng về đường cũ.
                    // Đếm lỗi (kể cả timeout) thì fail-open: lấy như cũ.
                    let candidateOverCap = false;
                    try {
                        const gateOpts = { maxTimeMS: SEARCH_FIND_MAX_TIME_MS };
                        if (candHint) gateOpts.hint = candHint;
                        const candidateCount = await adsCol.countDocuments(query, gateOpts);
                        if (candidateCount > PRESET_KEYWORD_CANDIDATE_MAX) candidateOverCap = true;
                    } catch (gateErr) {
                        console.warn('[Search API] Đếm tập ứng viên lỗi, lấy như cũ:', gateErr.message);
                    }
                    if (candidateOverCap) {
                        console.warn('[Search API] Tập ứng viên quá lớn, bỏ qua fetch, fallback đường cũ.');
                    }
                    const runCandidateFind = (useHint) => {
                        const cursor = adsCol.find(query)
                            .project({ ad_archive_id: 1 })
                            .limit(PRESET_KEYWORD_CANDIDATE_MAX + 1)
                            .maxTimeMS(SEARCH_FIND_MAX_TIME_MS);
                        if (useHint && candHint) cursor.hint(candHint);
                        return cursor.toArray();
                    };
                    let candidateDocs;
                    if (candidateOverCap) {
                        // Bỏ qua fetch: candidateIds giữ null -> fallback đường cũ.
                        candidateDocs = null;
                    } else if (candHint) {
                        try {
                            candidateDocs = await runCandidateFind(true);
                        } catch (hintErr) {
                            if (isCountTimeoutError(hintErr)) throw hintErr;
                            console.warn('[Search API] candidate find hint lỗi, fallback không hint:', hintErr.message);
                            candidateDocs = await runCandidateFind(false);
                        }
                    } else {
                        candidateDocs = await runCandidateFind(false);
                    }
                    if (candidateDocs === null) {
                        // overCap: không lấy ứng viên, fallback đường cũ.
                    } else if (candidateDocs.length > PRESET_KEYWORD_CANDIDATE_MAX) {
                        console.warn('[Search API] Tập ứng viên preset+từ khóa quá lớn, fallback đường cũ:', candidateDocs.length);
                    } else {
                        candidateIds = [...new Set(candidateDocs.map((d) => d.ad_archive_id).filter((v) => v != null).map(String))];
                    }
                } catch (candErr) {
                    console.warn('[Search API] Lấy tập ứng viên preset+từ khóa lỗi, fallback đường cũ:', candErr.message);
                }
                if (candidateIds === null) {
                    await applyLegacyTextSearch();
                } else if (!candidateIds.length) {
                    // Không ad preset nào khớp các filter còn lại: 0 là đúng
                    // dữ liệu (đường cũ cũng ra 0), không cần gọi ES.
                    query.ad_archive_id = { $in: [] };
                    presetKeywordPathUsed = true;
                    candidateMatchedTotal = 0;
                } else {
                    try {
                        const matched = await searchTextWithinCandidates(esClient, ELASTIC_INDEX, keyword, candidateIds, esDedupeAvailable);
                        if (matched.ids.length) {
                            esRank = new Map(matched.ids.map((id, i) => [id, i]));
                            esIdsFetched = matched.ids.length;
                            esIdsCapped = false;
                            esTotalHits = matched.total;
                            query.ad_archive_id = { $in: matched.ids };
                            // Total = đúng số ID matched: tập ứng viên lấy
                            // từ chính `query` (mọi filter, chưa có chữ) và
                            // countQuery chỉ BỎ $exists rank/priority khỏi
                            // query đó (stripCountExistsConditions) nên mọi
                            // doc matched đều thỏa countQuery — đếm lại bằng
                            // countDocuments cho cùng số nhưng tốn thêm 1
                            // lượt quét/FETCH (BUG-4: new_ads+text đếm trên
                            // $in + is_new_ad từng kéo dài 20-40s). Bỏ đếm
                            // ở nhánh này; nhánh fallback regex bên dưới
                            // vẫn đếm như cũ vì chưa biết tập con khớp regex.
                            candidateMatchedTotal = matched.ids.length;
                            if (dedupeOn && !esDedupeAvailable && schema.groupRep) dedupeFallback = 'mongo';
                        } else {
                            // ES 0 hit trong tập ứng viên: regex Mongo như
                            // fallback cũ, nhưng bounded theo tập ứng viên.
                            searchFallback = searchFallback || 'mongo';
                            query.ad_archive_id = { $in: candidateIds };
                            const re = new RegExp(escapeRegExp(keyword), 'i');
                            const textOr = [{ normalized_text: re }, { text: re }, { page_name: re }];
                            if (query.$or) {
                                query.$and = [...(query.$and || []), { $or: query.$or }, { $or: textOr }];
                                delete query.$or;
                            } else {
                                query.$or = textOr;
                            }
                        }
                        presetKeywordPathUsed = true;
                    } catch (esErr) {
                        console.warn('[Search API] ES preset+từ khóa lỗi, fallback đường cũ:', esErr.message);
                        await applyLegacyTextSearch();
                    }
                }
            }

            // Đếm: countDocuments trên query chậm (regex/$or) có thể vượt
            // timeout của proxy FE. Giới hạn 30s; hết giờ thì vẫn trả data
            // với total=null để FE hiện kết quả thay vì lỗi 500 (FE phải
            // chịu được total=null, xem FE brief). Query đếm bỏ $exists
            // trên field rank (xem stripCountExistsConditions) để Mongo
            // dùng COUNT_SCAN thay vì FETCH toàn bộ doc. Đếm qua
            // countSearchTotal để hint idx_countries_rep_start khi lọc
            // đúng 1 nước (planner chọn sai index cho shape này, xem
            // isCountryAloneCount); hint lỗi thì đếm lại không hint.
            const countQuery = stripCountExistsConditions(query, sortInfo.sortOptions);
            // 26/11: đếm và lấy list chạy SONG SONG (trước đây đếm xong mới
            // find — tổng thời gian = count + find, dễ vượt timeout 25s của
            // FE). Lỗi đếm vẫn nuốt như cũ: total=null + count_timeout.
            const countPromise = (async () => {
                // Đường ứng viên + ES matched: total đã biết chính xác
                // (candidateMatchedTotal) — bỏ countDocuments để tránh
                // lượt quét/FETCH thứ hai trên cùng tập (BUG-4).
                if (candidateMatchedTotal !== null) {
                    return { total: candidateMatchedTotal, countTimeout: false };
                }
                try {
                    const t = Object.keys(countQuery).length === 0
                        ? await adsCol.estimatedDocumentCount()
                        : await countSearchTotal(adsCol, countQuery, q);
                    return { total: t, countTimeout: false };
                } catch (countErr) {
                    console.warn('[Search API] countDocuments timeout/lỗi:', countErr.message);
                    return { total: null, countTimeout: true };
                }
            })();

            const sortOptions = sortInfo.sortOptions;

            // Đường ứng viên: tập doc đích đã biết chính xác qua
            // ad_archive_id $in — hint index unique ad_archive_id_unique
            // (analyzer ensureIndexes) để Mongo point-lookup từng ID thay
            // vì quét index nước/ngành rồi FETCH hàng chục nghìn doc kiểm
            // tra membership (BUG-4). Hint lỗi (index đổi tên/thiếu) thì
            // chạy lại không hint 1 lần; lỗi timeout thì không chạy lại
            // (cùng mẫu countSearchTotal). SỬA 09/12 (fix-text-slow): đường cũ
            // (ES trả $in tối đa 5000 ID) cũng hint — cùng shape $in, cùng lý
            // do BUG-4; chỉ khi KHÔNG có $in mới chạy không hint.
            const runFind = (useHint) => {
                const cursor = adsCol.find(query)
                    .project(SEARCH_PROJECTION)
                    .sort(sortOptions).skip(skip).limit(limit).maxTimeMS(SEARCH_FIND_MAX_TIME_MS);
                if (useHint) cursor.hint(useHint);
                return cursor.toArray();
            };
            const findIds = query.ad_archive_id && Array.isArray(query.ad_archive_id.$in) ? query.ad_archive_id.$in : null;
            // 11/12: list không-text cũng có hint (resolveSearchHint) thay vì
            // phó mặc planner chạy thử ~61 index mỗi shape chưa có plan cache.
            // Hint lỗi (index thiếu/đổi tên) -> chạy lại không hint 1 lần;
            // timeout thì KHÔNG chạy lại (chạy lại không hint chỉ chậm gấp đôi).
            const listHint = (findIds && findIds.length) ? 'ad_archive_id_unique'
                : resolveSearchHint(q, query, sortOptions, 'list');
            let results;
            if (listHint) {
                try {
                    results = await runFind(listHint);
                } catch (hintErr) {
                    if (isCountTimeoutError(hintErr)) throw hintErr;
                    console.warn('[Search API] find hint lỗi, fallback không hint:', hintErr.message);
                    results = await runFind(false);
                }
            } else {
                results = await runFind(false);
            }

            const { total, countTimeout } = await countPromise;

            // Khi search text mà user không chọn sort_by, hoặc chọn
            // sort_by=relevance ("Liên quan nhất"): giữ thứ hạng relevance
            // của ES thay vì để analyzer score quyết định thứ tự.
            if (esRank && (q.sort_by === undefined || sortInfo.relevance)) {
                const priorityFirst = sortInfo.rankFirst && 'preset_priority' in sortInfo.sortOptions;
                if (sortInfo.rankFirst) {
                    results.sort((a, b) => (priorityFirst ? (a.preset_priority ?? 1) - (b.preset_priority ?? 1) : 0) || ((a.creative_rank ?? 1) - (b.creative_rank ?? 1)) || ((esRank.get(String(a.ad_archive_id)) ?? Number.MAX_SAFE_INTEGER) - (esRank.get(String(b.ad_archive_id)) ?? Number.MAX_SAFE_INTEGER)));
                } else {
                    results.sort((a, b) => (esRank.get(String(a.ad_archive_id)) ?? Number.MAX_SAFE_INTEGER) - (esRank.get(String(b.ad_archive_id)) ?? Number.MAX_SAFE_INTEGER));
                }
            }

            // Chốt chặn cuối: cùng ad_archive_id không được xuất hiện 2 lần
            // trong 1 trang (doc trùng ID khác kiểu số/chuỗi, hoặc ES +
            // Mongo hợp nhất lệch). Giữ bản đầu tiên theo thứ tự đã sort.
            if (dedupeOn && results.length > 1) {
                const seenIds = new Set();
                results = results.filter((d) => {
                    const rawId = d.ad_archive_id != null ? d.ad_archive_id : d._id;
                    if (rawId == null) return true;
                    const key = String(rawId);
                    if (seenIds.has(key)) return false;
                    seenIds.add(key);
                    return true;
                });
            }

            // Strip thumbnail video tạm đã hết hạn (token oe hết hạn sau
            // vài giờ): trả null để FE hiện placeholder thay vì khung đen.
            stripExpiredVideoThumbs(results);
            // Bug 5: tính lại is_active từ last_seen để nhãn trên card
            // khớp điều kiện lọc (cờ analyzer ghi lúc FULL đã cũ).
            refreshIsActive(results);

            // Echo để FE debug: bộ lọc nào đã áp dụng thật, giá trị nào bị
            // bỏ (lạ), đường fallback nào đang chạy. Chỉ thêm field, không
            // đổi shape cũ (data/pagination giữ nguyên).
            return res.json({
                success: true,
                ...anchorMetadata(anchorInfo, anchorInfo.applied && hasKnownPreset(filter)),
                applied_presets: presetList,
                applied_industries: industryValues,
                applied_filters: {
                    text: text ? String(text) : null,
                    country: country ? normalizeCountryCodes(country) : [],
                    page_name: page_name ? String(page_name) : null,
                    domain: domain ? String(domain) : null,
                    is_active: is_active !== undefined ? parseActiveParam(is_active) ?? null : null,
                    industry: industryValues,
                    estimated_spend: normalizeSpendTiers(estimated_spend),
                    funnel: funnel ? normalizeFunnelValues(funnel) : [],
                    sort_by: sortInfo.sortOptions,
                    scaling_sort_thumbnail_only: scalingSortThumbOnly,
                    product_first: productFirstEnabled(q),
                    hide_entertainment: hideEntertainmentEnabled(q, industryValues),
                    dedupe: dedupeOn,
                },
                schema_fallback: {
                    lower_fields: !schema.lower,
                    country_fields: !schema.country,
                    industry_field: !schema.industry,
                    preset_flags: !schema.flags,
                    creative_rank: !schema.rank,
                    dedupe_group_fields: !schema.groupRep,
                    dedupe_priority: !schema.priority,
                },
                ...(searchFallback ? { search_fallback: searchFallback } : {}),
                ...(presetKeywordPathUsed ? { preset_keyword_path: true } : {}),
                ...(dedupeFallback ? { dedupe_fallback: dedupeFallback } : {}),
                ...(dedupeOn && esRank && !esDedupeAvailable && esIdsCapped && results.length < limit ? { dedupe_partial: true } : {}),
                ...(esTotalHits !== null && esTotalHits > esIdsFetched ? { total_capped: true } : {}),
                ...(countTimeout ? { count_timeout: true } : {}),
                pagination: { total, page, limit, pages: total === null ? null : Math.ceil(total / limit) },
                data: results,
            });
        } catch (error) {
            return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
        }
    });

    /**
     * 🟢 API 1b: SỐ LƯỢNG THEO TỪNG PRESET (để frontend hiển thị badge/đánh giá)
     */
    app.get('/api/ads/filter-stats', async (req, res) => {
        try {
            const schema = await refreshSchemaProbe(adsCol);
            const anchorInfo = await getDatasetAnchorInfo(adsCol);
            if (esFullSearchEnabled()) {
                const esOut = await runEsFilterStats({ esClient, index: ELASTIC_INDEX, schema, adsCol, anchorInfo });
                if (esOut) {
                    if (esSearchDebugEnabled()) res.set('X-Search-Engine', esOut.engine);
                    return res.json(esOut.body);
                }
                if (esSearchDebugEnabled()) res.set('X-Search-Engine', 'mongodb-fallback');
            }
            // Total + badge preset chỉ đếm ad tươi (last_seen trong 45
            // ngày tính từ presetNow: anchor khi stale, now khi tươi) để
            // khớp list preset global; total cũ dùng
            // estimatedDocumentCount đếm cả ad chết nên lệch với list.
            const freshCond = buildFreshAdCondition(anchorInfo.presetNowMs);
            const total = await adsCol.countDocuments(freshCond);
            const presets = {};
            for (const name of ['new_ads', 'ready_to_scale', 'weekly_winner']) {
                const conds = buildPresetConditions(name, {}, { useFlags: schema.flags, now: anchorInfo.nowMs, presetNow: anchorInfo.presetNowMs });
                const countQuery = conds.length ? { $and: [...conds, freshCond] } : { ...freshCond };
                // Badge khớp list đã ẩn phim: cùng điều kiện loại giải trí.
                // (Total chung giữ nguyên — đếm nó không có index cover
                // creative_rank nên thêm $ne sẽ FETCH toàn bộ doc tươi.)
                const hideCond = buildHideEntertainmentCondition();
                if (countQuery.$and) countQuery.$and.push(hideCond);
                else Object.assign(countQuery, hideCond);
                // Badge khớp list đã dedupe: chỉ đếm ad đại diện khi field nhóm đã có.
                if (schema.groupRep) countQuery.is_group_rep = true;
                presets[name] = await adsCol.countDocuments(countQuery);
            }
            const meta = anchorMetadata(anchorInfo, anchorInfo.applied);
            return res.json({ success: true, ...meta, data: { total, presets, ...meta, defaults: FILTER_DEFAULTS, industries: INDUSTRIES, schema_fallback: { preset_flags: !schema.flags, industry_field: !schema.industry } } });
        } catch (error) {
            return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
        }
    });

    /**
     * 🟢 API: ĐỘ TƯƠI DỮ LIỆU (10/12/2026) — FE hiện "Cập nhật X giờ
     * trước" + "Y ad mới hôm nay". Auth theo middleware chung
     * checkSpecialHeader (như mọi route khác). Không bao giờ trả 500 hay
     * treo: lỗi/timeout -> nulls (hoặc cache cũ). Cache in-memory 10 phút.
     */
    app.get('/api/freshness', async (req, res) => {
        const fresh = await getFreshness(adsCol);
        return res.json({ last_updated_at: fresh.last_updated_at, new_ads_today: fresh.new_ads_today });
    });

    /**
     * 🟢 API 1c: DANH MỤC NGÀNH NGHỀ (để FE map filter, không cần hardcode)
     */
    app.get('/api/ads/industries', async (req, res) => {
        return res.json({ success: true, data: INDUSTRIES });
    });

    // Tìm ad theo ad_archive_id (chuỗi, FE có thể gửi số) hoặc _id
    // ObjectId khi FE gửi _id của Mongo. Dùng chung cho detail/similar.
    async function findAdById(id) {
        const sid = String(id);
        const byArchive = await adsCol.findOne({ ad_archive_id: sid });
        if (byArchive) return byArchive;
        // Doc cũ có thể lưu ad_archive_id dạng số (analyzer cũ không ép
        // String) — thử cả dạng số trước khi kết luận không tìm thấy.
        if (/^\d+$/.test(sid)) {
            const byNumeric = await adsCol.findOne({ ad_archive_id: Number(sid) });
            if (byNumeric) return byNumeric;
        }
        let ObjectId = null;
        try { ({ ObjectId } = require('mongodb')); } catch (_) { /* test env không có mongodb thật */ }
        if (ObjectId && /^[0-9a-fA-F]{24}$/.test(sid)) {
            try { return await adsCol.findOne({ _id: new ObjectId(sid) }); } catch (_) { return null; }
        }
        return null;
    }

    /**
     * 🟢 API 2: LẤY CHI TIẾT QUẢNG CÁO (KHÔNG kèm similar mặc định)
     * TÁCH similar khỏi detail (PR #19): detail mặc định chỉ trả `data` +
     * `media_usage` + `duplicate_group` để mở nhanh; similar lấy riêng
     * qua endpoint /api/ads/:id/similar (bất đồng bộ, không chặn modal).
     * Muốn kèm similar trong 1 lần gọi: ?include_similar=true (limit
     * từ ?similar_limit, mặc định 10, tối đa 20) hoặc
     * ?similar_page=2 để lấy trang sau. `data` giữ nguyên shape cũ.
     */
    app.get('/api/ads/detail/:id', async (req, res) => {
        try {
            const adId = req.params.id;
            if (!adId) return res.status(400).json({ success: false, message: 'Missing ad archive id parameters.' });

            const adDetail = await findAdById(adId);
            if (!adDetail) return res.status(404).json({ success: false, message: `Không tìm thấy ID: ${adId}` });

            const mediaUsage = await countMediaUsage(adsCol, adDetail);
            // Mặc định KHÔNG kèm similar (tách riêng để detail mở nhanh);
            // chỉ kèm khi gọi tường minh ?include_similar=true (hoặc =1).
            const includeSimilar = req.query.include_similar === 'true' || req.query.include_similar === '1';
            const similarLimit = req.query.similar_limit === undefined
                ? 10
                : Math.min(Math.max(parseInt(req.query.similar_limit, 10) || 0, 0), 20);
            const similarPage = Math.max(parseInt(req.query.similar_page, 10) || 1, 1);
            let similarAds = [];
            let similarPagination = { total: 0, page: similarPage, limit: similarLimit, pages: 0, has_more: false };
            if (includeSimilar && similarLimit > 0) {
                const result = await fetchSimilarAds(adDetail, adDetail.ad_archive_id, similarPage, similarLimit);
                similarAds = result.similarAds;
                similarPagination = { total: result.total, page: similarPage, limit: similarLimit, pages: result.pages, has_more: result.has_more };
            }

            let duplicateGroup = null;
            if (adDetail.duplicate_group_key) {
                const groupAds = await adsCol.find({ duplicate_group_key: adDetail.duplicate_group_key, ad_archive_id: { $ne: adDetail.ad_archive_id } })
                    .project({ ad_archive_id: 1, ad_library_url: 1, page_name: 1, text: { $substrCP: ['$text', 0, 150] }, score: 1, start_date: 1, thumbnail_r2: 1, images: { $slice: 1 } })
                    .sort({ start_date: 1 }).limit(10).toArray();
                duplicateGroup = { key: adDetail.duplicate_group_key, size: adDetail.duplicate_group_size || groupAds.length + 1, ads: groupAds };
            }

            return res.json({ success: true, data: adDetail, media_usage: mediaUsage, similar_ads: similarAds, similar_pagination: similarPagination, duplicate_group: duplicateGroup });
        } catch (error) {
            return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
        }
    });

    /**
     * 🟢 API: VIDEO (Phase 1 — redirect 302)
     * Phát video qua link fbcdn đã lưu nếu token `oe` còn hạn, hết hạn thì
     * chuyển về trang Ad Library. Không chạm Meta từ server, chỉ redirect
     * nên không ảnh hưởng bot crawl. FE dùng làm <video src=".../video">.
     * Chỉ phát được ad mới crawl gần đây (oe thường hết hạn trong giờ);
     * ad cũ tự về Ad Library (giữ hành vi hiện tại). ?quality=hd|sd.
     */
    app.get('/api/ads/:id/video', async (req, res) => {
        try {
            const adId = req.params.id;
            if (!adId) return res.status(400).json({ success: false, message: 'Missing ad archive id parameters.' });
            const ad = await findAdById(adId);
            const libUrl = (ad && ad.ad_library_url) || `https://www.facebook.com/ads/library/?id=${adId}`;
            if (!ad) return res.redirect(302, libUrl);
            const url = pickVideoUrl(ad, req.query.quality);
            if (!url) return res.redirect(302, libUrl);
            // oe la Unix timestamp dang hex trong query (?oe=6AF61DB2).
            // Con han -> redirect toi fbcdn; het han -> Ad Library.
            const nowSec = Math.floor(Date.now() / 1000);
            if (videoUrlFresh(url, nowSec)) return res.redirect(302, url);
            return res.redirect(302, libUrl);
        } catch (error) {
            return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
        }
    });

    /**
     * 🟢 API 3: QUẢNG CÁO TƯƠNG TỰ (SIMILAR ADS) - Tính năng Minea
     * Tìm các quảng cáo chung Domain hoặc chung Page để gợi ý, loại
     * ad có cùng normalized_text với ad gốc (duplicate).
     * Phân trang để lấy thêm: ?page=1&limit=10 (mặc định limit 10, tối đa
     * 50). Response giữ `data` là mảng như cũ, thêm `pagination`.
     */
    app.get('/api/ads/:id/similar', async (req, res) => {
        try {
            const adId = req.params.id;
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
            const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

            const sourceAd = await findAdById(adId);
            if (!sourceAd) return res.status(404).json({ success: false, message: 'Ad not found.' });

            const result = await fetchSimilarAds(sourceAd, sourceAd.ad_archive_id, page, limit);
            return res.json({
                success: true,
                pagination: { total: result.total, page, limit, pages: result.pages, has_more: result.has_more },
                data: result.similarAds
            });
        } catch (error) {
            return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
        }
    });

    /**
     * 🟢 API 4: THỐNG KÊ CHI TIẾT TỪ MỘT PAGE CỤ THỂ (PAGE PROFILE)
     */
    app.get('/api/pages/:page_name/ads', async (req, res) => {
        try {
            const pageName = req.params.page_name;
            const limit = normalizePageLimit(req.query.limit, 20, 100);
            const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
            const skip = (page - 1) * limit;
            // Dedupe mặc định BẬT (như search): 1 creative chỉ hiện 1 lần
            // — trước đây 20 slot đầu của Kingsport có 7× "{{product.brand}}"
            // + 4× cùng creative, total 972 đếm cả bản sao nên số trang
            // không khớp số creative thật. Tắt bằng ?dedupe=0.
            const dedupeOn = req.query.dedupe !== '0' && req.query.dedupe !== 'false';
            // Loại ad đang xem khỏi chính danh sách của page nó (modal
            // detail truyền ?exclude=<ad_archive_id>).
            const excludeId = req.query.exclude ? String(req.query.exclude).trim() : '';
            const query = { page_name: pageName };
            if (dedupeOn) query.is_group_rep = true;
            if (excludeId) {
                query.ad_archive_id = /^\d+$/.test(excludeId)
                    ? { $nin: [excludeId, Number(excludeId)] }
                    : { $ne: excludeId };
            }
            // Ad chết cũ (last_seen > 45 ngày) không hiện trong list page
            // nữa (ảnh hết hạn, vô giá trị) — cả count lẫn list dùng chung
            // query này nên total khớp số creative tươi thật.
            Object.assign(query, buildFreshAdCondition());
            const total = await adsCol.countDocuments(query);

            const ads = await adsCol.find(query)
                .project({
                    ad_archive_id: 1, ad_library_url: 1, text: { $substrCP: ["$text", 0, 150] }, score: 1, level: 1,
                    // Bug 6 (26/11): trước đây projection THIẾU thumbnail_r2
                    // nên mục "cùng Fanpage" chỉ có URL fbcdn gốc đã hết
                    // hạn -> 20/20 mất ảnh. Trả thêm thumbnail R2 bền +
                    // last_seen để tính lại is_active (bug 5).
                    is_active: 1, last_seen: 1, start_date: 1, estimated_spend_usd: 1, estimated_reach: 1,
                    thumbnail_r2: 1, thumbnail_local: 1,
                    images: { $slice: 1 }, videos: { $slice: 1 }
                })
                // Active lên trước (ad đã dừng/không còn trong Library
                // xuống sau — trước đây sort pure score nên 20 ad đầu của
                // Kingsport toàn is_active=false), rồi score, rồi id để
                // phân trang ổn định (score trùng nhau rất nhiều).
                .sort({ is_active: -1, score: -1, ad_archive_id: 1 })
                .skip(skip)
                .limit(limit)
                .toArray();

            // Bug 6 + bug 5: strip video tạm hết hạn, tính lại is_active
            // từ last_seen (sort ở trên vẫn theo cờ đã lưu — chỉ nhãn
            // hiển thị được làm tươi, thứ tự list không đổi).
            stripExpiredVideoThumbs(ads);
            refreshIsActive(ads);

            return res.json({
                success: true,
                pagination: { total, page, limit, pages: Math.ceil(total / limit), dedupe: dedupeOn },
                data: ads
            });
        } catch (error) {
            return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
        }
    });

    const server = app.listen(PORT, () => {
        console.log(`🖥️  API Search Server đang hoạt động tại cổng: http://localhost:${PORT}`);
    });
    server.on('error', (err) => {
        console.error(`❌ [Search API] Không mở được cổng ${PORT}:`, err.message);
        process.exit(1);
    });
}

module.exports = { initSearchServer, buildPresetConditions, resolvePresetSort, resolveSearchSort, presetUsesFlag, productFirstEnabled, hideEntertainmentEnabled, buildHideEntertainmentCondition, buildHideGamblingCondition, FILTER_DEFAULTS, buildTextSearchQuery, buildPhraseSearchQuery, textSearchLimit, stripViDiacritics, INDUSTRIES, buildIndustryCondition, buildCountryCondition, buildDomainCondition, prefixRegex, escapeRegExp, lowerPrefixRange, normalizeQueryParams, normalizeCountryCodes, countryMatchValues, normalizeIndustryValues, normalizeSpendTiers, normalizeFunnelValues, parseActiveParam, buildActiveCondition, parseDateParam, normalizeSortField, normalizeSortOrder, normalizePresetNames, buildLevelCondition, buildScalingCondition, buildSpendCondition, buildIndustryTextCondition, refreshSchemaProbe, dedupeEnabled, buildSimilarTiers, buildSimilarCountQuery, fillSimilarAds, SIMILAR_TEXT_PREFIX_LEN, countSimilarTotal, pickVideoUrl, videoUrlFresh, refreshEsDedupeProbe, stripCountExistsConditions, countMediaUsage, buildFreshAdCondition, SCALING_HARD_MAX_RUN_DAYS, STALE_AD_MAX_AGE_DAYS, STALE_AD_MAX_AGE_MS, isArchiveIdInCount, isCountryAloneCount, isIndustryAloneCount, isOtherSpendCount, isOtherIndustryCount, isCountryNewAdsCount, isIndustrySpendCount, isCountryIndustrySpendCount, isCountryIndustryCount, isCountrySpendCount, isVietnamSpendCount, resolveCountOptions, countSearchTotal, COUNTRY_ALONE_COUNT_INDEX, INDUSTRY_ALONE_COUNT_INDEX, OTHER_SPEND_COUNT_INDEX, COUNTRY_NEW_ADS_COUNT_INDEX, INDUSTRY_SPEND_COUNT_INDEX, COUNTRY_INDUSTRY_COUNT_INDEX, COUNTRY_SPEND_COUNT_INDEX, SPEND_TIER_COUNT_INDEX, COUNTRY_SPEND_TIER_COUNT_INDEX, COUNTRY_INDUSTRY_COMPOUND_INDEX, hasNarrowingFilter, resolveCandidateFindHint, COUNT_MAX_TIME_MS, SEARCH_FIND_MAX_TIME_MS, normalizePageLimit, computeIsActive, refreshIsActive, stripExpiredVideoThumbs, shouldForceThumbnailForScalingSort, ACTIVE_WINDOW_MS, presetKeywordFirstPath, comboKeywordFirstPath, withIdsFilter, searchTextWithinCandidates, PRESET_KEYWORD_CANDIDATE_MAX, PRESET_KEYWORD_ES_CHUNK, startOfTodaySaigonMs, computeFreshness, getFreshness, resetFreshnessCache, FRESHNESS_CACHE_TTL_MS, FRESHNESS_COMPUTE_TIMEOUT_MS, FRESHNESS_NULL_TTL_MS, resolveSearchHint, numberParamOrNaN, RANK_FIRST_EXISTS_FIELDS, normalizeLevelWords, escapeWildcard, buildEsPresetConditions, buildEsCountryCondition, buildEsSearchFilters, buildEsSort, buildEsSearchRequest, buildStrictTextSearchQuery, buildNearTextSearchQuery, buildPrefixTextSearchQuery, buildTextSearchPasses, textQueryTokens, hasAccentSignal, EXACT_ACCENT_BOOST_MULTIPLIER, buildEsFilterStatsRequest, runEsFullSearch, runEsFilterStats, getDatasetAnchorInfo, resetDatasetAnchorCache, hasKnownPreset, refreshEsFullProbe, resetEsFullProbe, esFullSearchEnabled, esMaxResultWindow, ELASTIC_SCHEMA_VERSION, ES_REQUIRED_FIELDS, SEARCH_PROJECTION };

// ===== CHẠY ĐỘC LẬP: node searchApi.js (server search thường trực, pm2) =====
// Analyzer KHÔNG gọi initSearchServer nữa — server tự kết nối Mongo, retry
// có giới hạn rồi thoát lỗi rõ ràng để pm2 restart, không lặp lặng lẽ.
// Chỉ chạy khi file được gọi trực tiếp; khi analyzer (hay test) require thì
// khối này không chạy.
if (require.main === module) {
    const { MongoClient } = require('mongodb');
    const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/?directConnection=true&serverSelectionTimeoutMS=2000&appName=mongosh+2';
    const ANALYZER_DB_NAME = 'fb_ads_analyzer';
    const MAX_ATTEMPTS = parseInt(process.env.SEARCH_START_RETRIES || '5', 10);
    const RETRY_MS = parseInt(process.env.SEARCH_START_RETRY_MS || '3000', 10);

    (async () => {
        let lastErr = null;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                console.log(`🔄 [Search API] Đang kết nối MongoDB (lần ${attempt}/${MAX_ATTEMPTS})...`);
                const client = new MongoClient(MONGO_URI);
                await client.connect();
                console.log('💾 [Search API] Kết nối MongoDB thành công!');
                initSearchServer(client.db(ANALYZER_DB_NAME));
                return;
            } catch (err) {
                lastErr = err;
                console.error(`❌ [Search API] Kết nối thất bại (lần ${attempt}/${MAX_ATTEMPTS}):`, err.message);
                if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_MS));
            }
        }
        console.error(`❌ [Search API] Không kết nối được MongoDB sau ${MAX_ATTEMPTS} lần — thoát để pm2 restart. Lỗi cuối:`, lastErr && lastErr.message);
        process.exit(1);
    })();
}
