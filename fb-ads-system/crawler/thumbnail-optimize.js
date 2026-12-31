'use strict';
/**
 * thumbnail-optimize.js — tối ưu thumbnail trước khi lưu/upload R2.
 * Resize tối đa 320px chiều ngang, WebP quality 75 (env chỉnh được).
 * Lỗi Sharp/ảnh hỏng → trả buffer gốc, không làm fail crawler.
 * Tắt bằng THUMBNAIL_OPTIMIZE=0.
 */
let sharp = null;
try { sharp = require('sharp'); } catch { /* fallback gốc */ }

const metrics = { total: 0, optimized: 0, fallback: 0, skipped: 0, originalBytes: 0, outputBytes: 0, savedBytes: 0 };

function enabled(env = process.env) {
  return !['0', 'false', 'off', 'no'].includes(String(env.THUMBNAIL_OPTIMIZE ?? '1').toLowerCase());
}
function intEnv(env, name, fallback, min, max) {
  const n = Number.parseInt(env[name], 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

async function optimizeThumbnail(buffer, deps = {}) {
  const env = deps.env || process.env;
  const originalBytes = Buffer.isBuffer(buffer) ? buffer.length : 0;
  const result = { buffer, contentType: deps.contentType || 'image/jpeg', optimized: false, originalBytes, outputBytes: originalBytes, savedBytes: 0 };
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return result;
  metrics.total++; metrics.originalBytes += originalBytes;
  if (!enabled(env)) { metrics.skipped++; metrics.outputBytes += originalBytes; return result; }
  const sharpImpl = deps.sharpImpl || sharp;
  if (!sharpImpl) { metrics.fallback++; metrics.outputBytes += originalBytes; return result; }
  try {
    const width = intEnv(env, 'THUMBNAIL_MAX_WIDTH', 320, 16, 2048);
    const quality = intEnv(env, 'THUMBNAIL_WEBP_QUALITY', 75, 1, 100);
    const out = await sharpImpl(buffer, { failOn: 'none' })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();
    // Chỉ dùng bản nén khi thật sự nhỏ hơn; ảnh nhỏ giữ gốc tránh phình.
    if (!out || out.length >= buffer.length) {
      metrics.skipped++; metrics.outputBytes += originalBytes; return result;
    }
    metrics.optimized++; metrics.outputBytes += out.length; metrics.savedBytes += buffer.length - out.length;
    if (metrics.optimized % 100 === 0) {
      console.log(`[thumbnail] optimized=${metrics.optimized} saved=${(metrics.savedBytes / 1048576).toFixed(1)}MB avg=${Math.round(metrics.savedBytes / metrics.optimized)}B/img`);
    }
    return { buffer: out, contentType: 'image/webp', optimized: true, originalBytes, outputBytes: out.length, savedBytes: buffer.length - out.length };
  } catch {
    metrics.fallback++; metrics.outputBytes += originalBytes; return result;
  }
}

module.exports = { optimizeThumbnail, getThumbnailMetrics: () => ({ ...metrics }), _metrics: metrics };
