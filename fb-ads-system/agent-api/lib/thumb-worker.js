'use strict';

/**
 * thumb-worker.js — hàng đợi xử lý thumbnail cho ad ingest từ agent.
 *
 * Chạy trong cùng process agent-api, concurrency 3:
 *  1. Lấy URL ảnh của ad (ảnh đầu tiên, hoặc poster của video).
 *  2. Tính key R2 = thumbnails/<md5(URL)>.jpg; HEAD đã có → dùng luôn.
 *  3. Chưa có → tải ảnh (timeout 15s, tối đa 5MB, chỉ nhận image/*)
 *     → PUT lên R2 → ghi thumbnail_r2 (URL công khai) + thumbnail_local=null
 *     lên raw doc trong fb_ads.ads (R2-only như crawler).
 *  4. Ad không có ảnh mà có video → thumbnail_r2 = video URL tạm
 *     (giống fallback của crawler, FE render <video>).
 * Lỗi ở bất kỳ bước nào chỉ log, không làm fail ingest.
 */

const { firstImageUrl, videoUrlForAd, videoPreviewUrlForAd } = require('./validate');
const { thumbnailKeyFor, r2PublicUrl, r2ThumbnailExists, uploadThumbnailToR2, isR2Enabled } = require('./r2');

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;

async function downloadImage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) throw new Error(`Content-Type không phải ảnh: ${contentType}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error('Ảnh rỗng');
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`Ảnh quá lớn (${buf.length} bytes)`);
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Xử lý thumbnail cho 1 ad. Trả { thumbnail_r2, thumbnail_local } | null.
 * adsCol: Mongo collection fb_ads.ads (để ghi lại doc).
 * r2Deps cho phép inject giả khi test.
 */
async function processThumbnail(ad, adsCol, r2Deps = {}) {
  const exists = r2Deps.r2ThumbnailExists || r2ThumbnailExists;
  const upload = r2Deps.uploadThumbnailToR2 || uploadThumbnailToR2;
  const download = r2Deps.downloadImage || downloadImage;
  const enabled = r2Deps.isR2Enabled ? r2Deps.isR2Enabled() : isR2Enabled();

  const imageUrl = firstImageUrl(ad) || videoPreviewUrlForAd(ad);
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
    // Không có ảnh tải được → fallback video URL tạm như crawler
    const videoUrl = videoUrlForAd(ad);
    if (videoUrl) thumb = { thumbnail_r2: videoUrl, thumbnail_local: null };
  }

  if (thumb && adsCol) {
    await adsCol.updateOne(
      { ad_archive_id: ad.ad_archive_id },
      { $set: { thumbnail_r2: thumb.thumbnail_r2, thumbnail_local: thumb.thumbnail_local } },
    );
  }
  return thumb;
}

/** Hàng đợi đơn giản với concurrency cố định. */
function createThumbWorker({ adsCol, concurrency = 3, onError } = {}) {
  const queue = [];
  let running = 0;
  let processed = 0;
  let failed = 0;

  function pump() {
    while (running < concurrency && queue.length > 0) {
      const ad = queue.shift();
      running++;
      processThumbnail(ad, adsCol)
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
    enqueue(ad) {
      queue.push(ad);
      pump();
    },
    stats: () => ({ queued: queue.length, running, processed, failed }),
  };
}

module.exports = { createThumbWorker, processThumbnail, downloadImage, MAX_IMAGE_BYTES };
