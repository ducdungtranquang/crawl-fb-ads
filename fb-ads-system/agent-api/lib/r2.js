'use strict';

/**
 * r2.js — upload thumbnail lên Cloudflare R2 (S3-compatible),
 * theo đúng pattern r2-upload.js của crawler:
 *  - Key = thumbnails/<md5(URL ảnh)>.jpg (dedupe toàn hệ thống)
 *  - HEAD trước: đã có thì dùng luôn URL, khỏi tải/upload lại
 *  - Credentials CHỈ qua env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
 *    R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_BASE_URL.
 *    Thiếu env/SDK → tắt êm (trả null), không crash server.
 */

const crypto = require('crypto');
const { optimizeThumbnail } = require('../../crawler/thumbnail-optimize');

const ACCOUNT_ID = process.env.R2_ACCOUNT_ID || '';
const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const BUCKET = process.env.R2_BUCKET || 'fb-ad-thumbnails';
const PUBLIC_BASE_URL = (process.env.R2_PUBLIC_BASE_URL || 'https://pub-0a8bd04b515a4259b608a0d2478ee892.r2.dev').replace(/\/+$/, '');

let S3Client = null;
let PutObjectCommand = null;
let HeadObjectCommand = null;
try {
  ({ S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3'));
} catch {
  // SDK chưa cài — R2 tắt, log ở getR2Status()
}

const ENABLED = Boolean(
  S3Client && PutObjectCommand && HeadObjectCommand &&
  ACCOUNT_ID && ACCESS_KEY_ID && SECRET_ACCESS_KEY && BUCKET && PUBLIC_BASE_URL
);

let s3 = null;
if (ENABLED) {
  s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
  });
}

function getR2Status() {
  let reason = null;
  if (!S3Client || !PutObjectCommand || !HeadObjectCommand) reason = 'sdk-missing';
  else if (!ACCESS_KEY_ID || !SECRET_ACCESS_KEY) reason = 'keys-missing';
  else if (!ACCOUNT_ID || !BUCKET || !PUBLIC_BASE_URL) reason = 'config-missing';
  return { enabled: ENABLED, reason, bucket: BUCKET, publicBaseUrl: PUBLIC_BASE_URL };
}

/** Key R2 theo hash MD5 của URL ảnh — ad trùng ảnh dùng chung 1 key. */
function thumbnailKeyFor(imageUrl) {
  const hash = crypto.createHash('md5').update(String(imageUrl)).digest('hex');
  return `thumbnails/${hash}.jpg`;
}

function r2PublicUrl(key) {
  return `${PUBLIC_BASE_URL}/${key}`;
}

async function r2ThumbnailExists(key) {
  if (!ENABLED || !key) return false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

let disabledWarned = false;
async function uploadThumbnailToR2(buffer, key) {
  if (!ENABLED || !buffer || !key) {
    if (!ENABLED && !disabledWarned) {
      disabledWarned = true;
      console.warn(`[R2] Upload tắt (${getR2Status().reason}) — thumbnail_r2 sẽ là null. Kiểm tra env R2_* hoặc cài @aws-sdk/client-s3.`);
    }
    return null;
  }
  try {
    const optimized = await optimizeThumbnail(buffer);
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key, // giữ key .jpg tương thích has_real_thumbnail; ContentType theo nội dung thật
      Body: optimized.buffer,
      ContentType: optimized.contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    }));
    return r2PublicUrl(key);
  } catch (err) {
    console.error(`[R2] Upload thumbnail ${key} thất bại:`, err.message);
    return null;
  }
}

module.exports = {
  thumbnailKeyFor,
  r2PublicUrl,
  r2ThumbnailExists,
  uploadThumbnailToR2,
  getR2Status,
  isR2Enabled: () => ENABLED,
};
