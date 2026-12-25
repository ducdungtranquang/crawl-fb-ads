'use strict';

/**
 * thumb-worker.js — hàng đợi xử lý thumbnail cho ad ingest từ agent.
 *
 * Chỉ ad INSERT thành công mới được enqueue (agent-api quyết định).
 * Chạy trong cùng process agent-api, concurrency 3, queue có trần:
 *  1. Lấy URL ảnh của ad (ảnh đầu tiên, hoặc poster của video) — URL
 *     phải qua allowlist media Meta (https + fbcdn.net) một lần nữa
 *     ở đây, kể cả khi ingest đã validate (phòng thủ nhiều lớp).
 *  2. Tính key R2 = thumbnails/<md5(URL)>.jpg; HEAD đã có → dùng luôn.
 *  3. Chưa có → tải ảnh an toàn: redirect THỦ CÔNG tối đa 3 lần và
 *     validate lại scheme/host ở từng bước (chống SSRF), đọc stream
 *     và dừng ngay khi vượt 5MB, kiểm magic bytes JPEG/PNG/WebP/GIF
 *     (không chỉ tin Content-Type) → PUT lên R2.
 *  4. Ad không có ảnh mà có video → thumbnail_r2 = video URL tạm,
 *     nhưng chỉ khi video URL qua cùng allowlist media.
 *  5. Ghi có điều kiện: đúng ad_archive_id, source 'user_agent' và
 *     thumbnail_r2 vẫn rỗng/thiếu — worker chậm không đè ảnh crawler
 *     hay ảnh đã có, và không chạm doc của nguồn khác.
 * Lỗi ở bất kỳ bước nào chỉ log, không làm fail ingest.
 */

const { firstImageUrl, videoUrlForAd, videoPreviewUrlForAd, sanitizeMediaUrl } = require('./validate');
const { thumbnailKeyFor, r2PublicUrl, r2ThumbnailExists, uploadThumbnailToR2, isR2Enabled } = require('./r2');

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;
const MAX_QUEUE = 1000; // trần mặc định; đầy thì bỏ thumbnail, không phình RAM
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Magic bytes ảnh thật: JPEG, PNG, WebP, GIF. */
function hasImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return true; // PNG
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true;
  const gif = buf.toString('ascii', 0, 6);
  return gif === 'GIF87a' || gif === 'GIF89a';
}

/** Đọc body dạng stream, hủy ngay khi vượt trần (không tải hết vào RAM). */
async function readStreamCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    throw new Error('Response không có stream body');
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* đã dừng đọc là đủ */ }
      throw new Error(`Ảnh quá lớn (vượt ${maxBytes} bytes khi đang stream)`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Tải 1 ảnh media Meta an toàn. URL đầu và MỌI bước redirect đều phải
 * qua sanitizeMediaUrl; host lạ/localhost bị chặn trước khi fetch.
 * deps cho phép inject fetch giả khi test.
 */
async function downloadImage(url, deps = {}) {
  const doFetch = deps.fetchImpl || fetch;
  const timeoutMs = deps.timeoutMs || DOWNLOAD_TIMEOUT_MS;
  const maxBytes = deps.maxBytes || MAX_IMAGE_BYTES;
  const maxRedirects = deps.maxRedirects == null ? MAX_REDIRECTS : deps.maxRedirects;

  let current = sanitizeMediaUrl(url);
  if (!current) throw new Error('URL ảnh không thuộc allowlist media Meta');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      const res = await doFetch(current, { signal: controller.signal, redirect: 'manual' });
      if (REDIRECT_STATUSES.has(res.status)) {
        if (res.body && res.body.cancel) { try { await res.body.cancel(); } catch { /* bỏ body redirect */ } }
        if (hop >= maxRedirects) throw new Error(`Quá ${maxRedirects} lần redirect`);
        const location = res.headers.get('location');
        if (!location) throw new Error('Redirect thiếu Location');
        let next = null;
        try { next = sanitizeMediaUrl(new URL(location, current).href); } catch { next = null; }
        if (!next) throw new Error('Redirect tới URL ngoài allowlist media Meta');
        current = next;
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.startsWith('image/')) throw new Error(`Content-Type không phải ảnh: ${contentType}`);
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`Ảnh quá lớn (Content-Length ${declared} bytes)`);
      }
      const buf = await readStreamCapped(res, maxBytes);
      if (buf.length === 0) throw new Error('Ảnh rỗng');
      if (!hasImageMagic(buf)) throw new Error('Nội dung không phải ảnh JPEG/PNG/WebP/GIF (magic bytes)');
      return buf;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Xử lý thumbnail cho 1 ad vừa insert. Trả { thumbnail_r2, thumbnail_local }
 * khi đã ghi được (hoặc khi không truyền adsCol), null nếu không có
 * media hợp lệ hoặc doc không còn đủ điều kiện ghi.
 * r2Deps cho phép inject giả khi test.
 */
async function processThumbnail(ad, adsCol, r2Deps = {}) {
  const exists = r2Deps.r2ThumbnailExists || r2ThumbnailExists;
  const upload = r2Deps.uploadThumbnailToR2 || uploadThumbnailToR2;
  const download = r2Deps.downloadImage || downloadImage;
  const enabled = r2Deps.isR2Enabled ? r2Deps.isR2Enabled() : isR2Enabled();

  const imageUrl = sanitizeMediaUrl(firstImageUrl(ad)) || sanitizeMediaUrl(videoPreviewUrlForAd(ad));
  let thumb = null;

  if (imageUrl && enabled) {
    const key = thumbnailKeyFor(imageUrl);
    if (await exists(key)) {
      thumb = { thumbnail_r2: r2PublicUrl(key), thumbnail_local: null };
    } else {
      const buffer = await download(imageUrl);
      const url = await upload(buffer, key);
      if (url) thumb = { thumbnail_r2: url, thumbnail_local: null };
    }
  }

  if (!thumb) {
    // Không có ảnh tải được → fallback video URL tạm như crawler,
    // chỉ khi video URL qua cùng allowlist media Meta.
    const videoUrl = sanitizeMediaUrl(videoUrlForAd(ad));
    if (videoUrl) thumb = { thumbnail_r2: videoUrl, thumbnail_local: null };
  }

  if (thumb && adsCol) {
    const res = await adsCol.updateOne(
      {
        ad_archive_id: ad.ad_archive_id,
        source: { $in: ['user_agent', 'demand_crawler'] },
        $or: [{ thumbnail_r2: null }, { thumbnail_r2: { $exists: false } }],
      },
      { $set: { thumbnail_r2: thumb.thumbnail_r2, thumbnail_local: thumb.thumbnail_local } },
    );
    // Doc đã có thumbnail / không phải doc user_agent hoặc demand_crawler → không ghi đè.
    if (res && res.matchedCount === 0) return null;
  }
  return thumb;
}

/** Hàng đợi đơn giản với concurrency cố định và trần độ dài. */
function createThumbWorker({ adsCol, concurrency = 3, maxQueue = MAX_QUEUE, onError, processImpl } = {}) {
  const queue = [];
  let running = 0;
  let processed = 0;
  let failed = 0;
  let dropped = 0;
  const runOne = processImpl || ((ad) => processThumbnail(ad, adsCol));

  function pump() {
    while (running < concurrency && queue.length > 0) {
      const ad = queue.shift();
      running++;
      Promise.resolve()
        .then(() => runOne(ad))
        .then(() => { processed++; })
        .catch((err) => {
          failed++;
          if (onError) onError(err, ad);
          else console.error(`[thumb] Ad ${ad && ad.ad_archive_id}:`, err.message);
        })
        .finally(() => {
          running--;
          pump();
        });
    }
  }

  return {
    /** Trả false khi queue đầy (thumbnail bị bỏ, ingest không bị ảnh hưởng). */
    enqueue(ad) {
      if (queue.length >= maxQueue) {
        dropped++;
        return false;
      }
      queue.push(ad);
      pump();
      return true;
    },
    stats: () => ({ queued: queue.length, running, processed, failed, dropped }),
  };
}

module.exports = {
  createThumbWorker,
  processThumbnail,
  downloadImage,
  hasImageMagic,
  MAX_IMAGE_BYTES,
  MAX_REDIRECTS,
  MAX_QUEUE,
};
