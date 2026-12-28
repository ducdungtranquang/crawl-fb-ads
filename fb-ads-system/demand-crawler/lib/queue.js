'use strict';

/**
 * Queue client cho demand crawler: bọc các RPC Postgres
 * (claim/heartbeat/complete/requeue/enqueue) + helper thuần về
 * idempotency, backoff và dựng job row cho đường REST dự phòng.
 *
 * Queue thật nằm ở Supabase Postgres (FOR UPDATE SKIP LOCKED + lease);
 * module này không giữ state. Mọi hàm nhận `client` kiểu lib/supabase.js
 * (có .rpc/.getRows/.insertRows) để test bằng mock được.
 */

const crypto = require('node:crypto');
const { computePriorityScore, isBroadKeyword } = require('./normalize');

const DEFAULT_LEASE_SECONDS = 90;
const MIN_LEASE_SECONDS = 30;
const MAX_LEASE_SECONDS = 900;
const MAX_CLAIM_JOBS = 10;

// Lỗi đáng retry tự động (mạng/rate-limit/server). Lỗi validation,
// target mơ hồ, captcha/login wall thì không retry mù.
const RETRYABLE_ERROR_CODES = new Set([
  'rate_limited_429',
  'network',
  'proxy_dead',
  'timeout',
  'ingest_unavailable',
  'lease_expired',
  'selector_changed',
]);

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampLeaseSeconds(value) {
  return clampInt(value, DEFAULT_LEASE_SECONDS, MIN_LEASE_SECONDS, MAX_LEASE_SECONDS);
}

function clampMaxJobs(value) {
  return clampInt(value, 1, 1, MAX_CLAIM_JOBS);
}

function isRetryableError(errorCode) {
  return RETRYABLE_ERROR_CODES.has(String(errorCode || ''));
}

/**
 * Backoff giây theo attempt (1-based: attempt vừa fail) và mã lỗi.
 * 429 nghỉ lâu hơn lỗi mạng. jitterRatio 0..1 cộng thêm ngẫu nhiên
 * (truyền random cố định khi test để kết quả xác định).
 */
function backoffSecondsForAttempt(attempt, errorCode, { jitterRatio = 0.2, random = Math.random } = {}) {
  const table = errorCode === 'rate_limited_429'
    ? [180, 600, 1800]
    : [60, 300, 900];
  const idx = Math.min(table.length - 1, Math.max(0, Math.floor(attempt || 1) - 1));
  const base = table[idx];
  const jitter = jitterRatio > 0 ? Math.floor(base * jitterRatio * random()) : 0;
  return base + jitter;
}

/** JSON ổn định (sort key đệ quy) để hash payload không phụ thuộc thứ tự key. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function hashPayload(payload) {
  return sha256Hex(stableStringify(payload));
}

/**
 * Idempotency key cho job enqueue theo cửa sổ due — khớp công thức trong
 * SQL enqueue_due_crawl_targets để hai đường không tạo job trùng cửa sổ.
 */
function idempotencyKeyForTarget(target) {
  const due = target.next_due_at || target.created_at;
  const epochSeconds = due ? Math.floor(Date.parse(due) / 1000) : 0;
  return `target:${target.id}:due:${epochSeconds}`;
}

/** Idempotency key cho một batch ingest: retry cùng batch không insert trùng. */
function batchIdempotencyKey(jobId, batchNo, payloadHash) {
  return `job:${jobId}:batch:${batchNo}:${String(payloadHash || '').slice(0, 16)}`;
}

/**
 * Dựng row crawl_jobs cho đường enqueue qua REST (dự phòng khi chưa chạy
 * được RPC). Priority dùng cùng công thức với SQL.
 */
function buildJobRow(target, { now = new Date(), jobType } = {}) {
  const nowDate = new Date(now);
  const dueMs = target.next_due_at ? Date.parse(target.next_due_at) : null;
  const overdueMinutes = dueMs === null || Number.isNaN(dueMs)
    ? 0
    : Math.max(0, (nowDate.getTime() - dueMs) / 60000);
  return {
    target_id: target.id,
    job_type: jobType || (target.baseline_ready_at ? 'refresh' : 'baseline'),
    status: 'queued',
    priority_score: computePriorityScore({
      plan: target.plan_tier || 'unlimited',
      paidDemandCount: target.paid_demand_count || 0,
      overdueMinutes,
      refreshIntervalMinutes: target.refresh_interval_minutes || 720,
      hasBaseline: Boolean(target.baseline_ready_at),
      recentNewAds: target.last_ads_new || 0,
      consecutiveFailures: target.consecutive_failures || 0,
      broad: target.kind === 'keyword' && isBroadKeyword(target.keyword_norm),
    }),
    run_after: nowDate.toISOString(),
    idempotency_key: idempotencyKeyForTarget(target),
  };
}

function requireClient(client) {
  if (!client || typeof client.rpc !== 'function') {
    throw new Error('queue: client with .rpc(name, args) is required');
  }
  return client;
}

/** Claim job cho worker; trả mảng job kèm lease_token (chỉ có lúc này). */
async function claimJobs(client, { workerId, maxJobs = 1, leaseSeconds } = {}) {
  requireClient(client);
  if (!workerId || !String(workerId).trim()) throw new Error('claimJobs: workerId is required');
  const rows = await client.rpc('claim_crawl_jobs', {
    p_worker_id: String(workerId),
    p_max_jobs: clampMaxJobs(maxJobs),
    p_lease_seconds: clampLeaseSeconds(leaseSeconds),
  });
  return Array.isArray(rows) ? rows : [];
}

/**
 * Gia hạn lease + merge checkpoint. Trả row hoặc null khi mất lease
 * (token sai/lease hết hạn) — caller phải dừng job ngay.
 */
async function heartbeatJob(client, { jobId, workerId, leaseToken, leaseSeconds, checkpoint } = {}) {
  requireClient(client);
  const rows = await client.rpc('heartbeat_crawl_job', {
    p_job_id: jobId,
    p_worker_id: String(workerId || ''),
    p_lease_token: String(leaseToken || ''),
    p_lease_seconds: clampLeaseSeconds(leaseSeconds),
    p_checkpoint: checkpoint || null,
  });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

const COMPLETE_STATUSES = new Set(['succeeded', 'partial', 'failed', 'retry']);

/**
 * Kết thúc một lần chạy job. status 'retry' kèm errorCode retryable sẽ
 * tự tính backoff nếu caller không truyền retryAfterSeconds.
 * Trả row kết quả hoặc null khi lease không khớp.
 */
async function completeJob(client, {
  jobId,
  workerId,
  leaseToken,
  status,
  stats = {},
  checkpoint = null,
  errorCode = null,
  errorDetail = null,
  retryAfterSeconds = null,
  attempt = 1,
  random,
} = {}) {
  requireClient(client);
  if (!COMPLETE_STATUSES.has(status)) {
    throw new Error(`completeJob: invalid status ${JSON.stringify(status)}`);
  }
  let retryAfter = retryAfterSeconds;
  if (status === 'retry' && retryAfter === null) {
    retryAfter = backoffSecondsForAttempt(attempt, errorCode, { random });
  }
  const rows = await client.rpc('complete_crawl_job', {
    p_job_id: jobId,
    p_worker_id: String(workerId || ''),
    p_lease_token: String(leaseToken || ''),
    p_status: status,
    p_stats: stats || {},
    p_checkpoint: checkpoint,
    p_error_code: errorCode,
    p_error_detail: errorDetail ? String(errorDetail).slice(0, 500) : null,
    p_retry_after_seconds: retryAfter,
  });
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

/** Đưa job lease hết hạn về queued (hoặc failed khi hết lượt). Trả số job. */
async function requeueExpiredJobs(client, { limit = 100 } = {}) {
  requireClient(client);
  const out = await client.rpc('requeue_expired_crawl_jobs', {
    p_limit: clampInt(limit, 100, 1, 1000),
  });
  return typeof out === 'number' ? out : Number(out) || 0;
}

/** Tạo job cho target tới hạn qua RPC. Trả số job đã tạo. */
async function enqueueDueTargetsRpc(client, { limit = 100, now = new Date() } = {}) {
  requireClient(client);
  const out = await client.rpc('enqueue_due_crawl_targets', {
    p_limit: clampInt(limit, 100, 1, 1000),
    p_now: new Date(now).toISOString(),
  });
  return typeof out === 'number' ? out : Number(out) || 0;
}

module.exports = {
  DEFAULT_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  MAX_LEASE_SECONDS,
  MAX_CLAIM_JOBS,
  RETRYABLE_ERROR_CODES,
  clampLeaseSeconds,
  clampMaxJobs,
  isRetryableError,
  backoffSecondsForAttempt,
  stableStringify,
  sha256Hex,
  hashPayload,
  idempotencyKeyForTarget,
  batchIdempotencyKey,
  buildJobRow,
  claimJobs,
  heartbeatJob,
  completeJob,
  requeueExpiredJobs,
  enqueueDueTargetsRpc,
};
