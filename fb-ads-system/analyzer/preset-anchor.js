'use strict';

// ===== DATASET ANCHOR CHO PRESET KHI DỮ LIỆU STALE (18/12/2026) =====
// Vấn đề: bot/crawler dừng (11/12) thì không có last_seen mới, nhưng
// analyzer FULL + search vẫn tính recency preset theo Date.now() mỗi
// lượt chạy/request. Weekly Winner (last_seen trong 14 ngày) cạn dần
// rồi rỗng dù cohort tại thời điểm dữ liệu dừng vẫn còn nguyên; scale
// sống lâu hơn nhờ cổng tươi 45 ngày ở search nhưng cũng sẽ rỗng.
//
// Cách fix: neo recency của PRESET (winner 14 ngày, tươi 45 ngày cho
// preset/badge, tuổi ad mới, điểm tuổi/recent của analyzer) vào
// "dataset anchor" = mốc last_seen đáng tin cậy gần nhất của dataset,
// thay vì now, KHI dữ liệu đã stale quá ngưỡng. Không nới bất kỳ
// ngưỡng duration/score/trending/duplicates/thumbnail nào: cohort
// hiện ra đúng là cohort tại anchor, kèm metadata data_as_of để FE
// gắn nhãn stale. Không có giới hạn stale tối đa: dữ liệu cũ bao lâu
// preset vẫn hiện cohort tại anchor (không tự rỗng theo thời gian).
//
// Anchor robust chống outlier:
// - Chỉ xét last_seen dạng số, > 0 và <= now (doc tương lai bị loại,
//   không kéo anchor về tương lai).
// - Lấy mẫu tối đa ANCHOR_SAMPLE doc mới nhất (index last_seen -1,
//   projection 1 field — query rẻ, searchApi còn cache 10 phút).
// - Nếu mẫu >= ANCHOR_RANK doc: xét doc mới thứ ANCHOR_RANK. Ít hơn
//   ANCHOR_RANK doc tươi bất thường (vd 1 doc last_seen=now lọt vào
//   kho stale, hoặc app quét tay góp vài chục ad) không đủ kéo anchor
//   về now: khi max cách doc thứ ANCHOR_RANK quá ngưỡng stale, anchor
//   = doc thứ ANCHOR_RANK. Ngược lại (ít nhất ANCHOR_RANK doc nằm
//   trong cửa sổ stale tính từ max) dataset coi như đang sống và
//   anchor = max thật.
// - Mẫu < ANCHOR_RANK doc (kho nhỏ/test): anchor = max <= now.
// Đánh đổi: crawler sống nhưng rất thưa (<100 ad trong 48h) có thể bị
// coi là stale và anchor lùi về doc thứ 100; preset khi đó rộng hơn
// tối đa khoảng lùi đó và FE hiện nhãn stale — chấp nhận được so với
// preset rỗng oan, và volume crawl thật (trăm nghìn ad/ngày) không
// chạm trường hợp này.
//
// Ngưỡng stale: anchor cách now > 48 giờ mới neo (preset_anchor_applied
// = true). Trong 48 giờ (FULL chạy hằng ngày, crawler chập chờn ngắn)
// hành vi giữ nguyên 100% theo now. Bước nhảy tại ngưỡng tối đa 48 giờ
// nới cửa sổ recency — nhỏ hơn nhiều so với cửa sổ 14/45 ngày.
//
// "Đang chạy" (active, last_seen 7 ngày) KHÔNG neo: luôn tính theo now
// thật ở cả analyzer (is_active) lẫn search, để không giả danh ad đang
// chạy khi dữ liệu stale. User chọn active + preset stale thì điều
// kiện active theo now thắng (kết quả ít/0 là đúng nghĩa).
//
// Module này dùng chung cho analyzer.js (tính cờ lúc FULL, anchor từ
// raw fb_ads.ads) và searchApi.js (cổng tươi/computed/badge, anchor từ
// analyzed_ads, cache 10 phút) để hai phía không lệch định nghĩa. Sau
// FULL hai anchor hội tụ vì analyzed_ads ghi từ raw.

const DAY_MS = 24 * 3600 * 1000;
const PRESET_STALE_THRESHOLD_MS = 48 * 3600 * 1000;
const ANCHOR_SAMPLE_SIZE = 1000;
const ANCHOR_RANK = 100;

// values: mảng last_seen (ms) bất kỳ thứ tự. Trả anchor ms hoặc null.
function robustAnchorFromSamples(values, nowMs) {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const clean = (Array.isArray(values) ? values : [])
        .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= now)
        .sort((a, b) => b - a);
    if (!clean.length) return null;
    const max = clean[0];
    if (clean.length < ANCHOR_RANK) return max;
    const rankValue = clean[ANCHOR_RANK - 1];
    return (max - rankValue > PRESET_STALE_THRESHOLD_MS) ? rankValue : max;
}

// Quyết định neo từ anchor + now. anchor null/không hợp lệ -> fallback
// now, applied=false (không bao giờ làm preset rỗng vì thiếu anchor).
function resolvePresetAnchor(anchorMs, nowMs) {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const anchor = (typeof anchorMs === 'number' && Number.isFinite(anchorMs) && anchorMs > 0)
        ? Math.min(anchorMs, now)
        : null;
    const staleMs = anchor === null ? null : Math.max(0, now - anchor);
    const applied = staleMs !== null && staleMs > PRESET_STALE_THRESHOLD_MS;
    return {
        anchorMs: anchor,
        nowMs: now,
        // Mốc tham chiếu cho mọi recency preset: anchor khi stale, now khi tươi.
        presetNowMs: applied ? anchor : now,
        applied,
        staleMs,
        staleDays: staleMs === null ? 0 : Math.round((staleMs / DAY_MS) * 100) / 100,
    };
}

// Metadata contract với FE (thêm vào response, không phá client cũ):
// data_as_of ISO|null, data_as_of_ms number|null,
// data_stale_days number (2 chữ số thập phân, 0 khi không có anchor),
// preset_anchor_applied boolean (chỉ true khi response này thật sự neo
// preset/badge vào anchor — caller quyết định qua appliedOverride,
// vd normal search không preset thì false dù dữ liệu stale).
function anchorMetadata(anchorInfo, appliedOverride) {
    const info = anchorInfo && typeof anchorInfo === 'object'
        ? anchorInfo
        : resolvePresetAnchor(null, Date.now());
    const applied = appliedOverride !== undefined ? !!appliedOverride : !!info.applied;
    return {
        data_as_of: info.anchorMs === null ? null : new Date(info.anchorMs).toISOString(),
        data_as_of_ms: info.anchorMs,
        data_stale_days: info.staleDays,
        preset_anchor_applied: applied,
    };
}

// Query anchor từ 1 collection Mongo có index {last_seen: -1}
// (analyzed_ads: idx_last_seen; raw ads: idx_crawler_last_seen).
// Chỉ lấy tối đa ANCHOR_SAMPLE_SIZE giá trị last_seen mới nhất <= now,
// projection 1 field. Lỗi/timeout -> null (caller fallback now),
// không bao giờ throw làm hỏng FULL/request.
async function computeDatasetAnchorMs(col, nowMs) {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    try {
        let cursor = col.find(
            { last_seen: { $gt: 0, $lte: now } },
            { projection: { _id: 0, last_seen: 1 } },
        ).sort({ last_seen: -1 }).limit(ANCHOR_SAMPLE_SIZE);
        if (cursor && typeof cursor.maxTimeMS === 'function') cursor = cursor.maxTimeMS(5000);
        const docs = await cursor.toArray();
        return robustAnchorFromSamples((docs || []).map((d) => d && d.last_seen), now);
    } catch (e) {
        console.warn('[PresetAnchor] Tính dataset anchor lỗi, fallback now:', e && e.message);
        return null;
    }
}

module.exports = {
    DAY_MS,
    PRESET_STALE_THRESHOLD_MS,
    ANCHOR_SAMPLE_SIZE,
    ANCHOR_RANK,
    robustAnchorFromSamples,
    resolvePresetAnchor,
    anchorMetadata,
    computeDatasetAnchorMs,
};
