'use strict';

/**
 * Internal API client for the demand crawler worker.
 *
 * The worker runs on a separate machine from the API and talks to it over
 * HTTP with a shared worker token:
 *   DEMAND_API_URL       e.g. https://api.example.internal (no path needed)
 *   DEMAND_WORKER_TOKEN  bearer token, never logged
 *
 * Contract (base path configurable, default /internal/demand):
 *   POST {base}/claim                 {worker_id, profile_id, capacity, sla_hours}
 *                                     -> 200 {job:{...}} | 200 {job:null} | 204
 *   POST {base}/jobs/:id/heartbeat    {worker_id, profile_id, lease_token, checkpoint:{...}}
 *   POST {base}/jobs/:id/batches      {worker_id, profile_id, lease_token, batch_id, seq, ads:[...]}
 *                                     header Idempotency-Key: <batch_id>
 *   POST {base}/jobs/:id/complete     {worker_id, profile_id, lease_token, status, stats,
 *                                      error_code, checkpoint, retry_after_seconds}
 *                                     status: completed | blocked | failed
 *
 * Idempotency: batch_id is derived deterministically from
 * (job_id, seq, ad_archive_ids), so a retried send of the same batch
 * carries the same Idempotency-Key and the server can drop the duplicate.
 * Claim is NOT retried automatically: if a claim response is lost, a blind
 * retry could claim a second job; the poll loop simply claims again next
 * cycle and the orphaned lease expires server-side.
 */

const crypto = require('crypto');
const { SLA_HOURS } = require('./crawler-extract');

const DEFAULT_BASE_PATH = '/internal/demand';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_CAP_MS = 30000;
const MAX_RETRY_AFTER_MS = 60000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Exponential backoff with full jitter:
 *   delay = random() * min(cap, base * 2^attempt)   (attempt starts at 0)
 */
function computeBackoffMs(attempt, options = {}) {
  const base = options.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const cap = options.capMs ?? DEFAULT_BACKOFF_CAP_MS;
  const random = options.random || Math.random;
  const ceiling = Math.min(cap, base * 2 ** Math.max(0, attempt));
  return Math.floor(random() * ceiling);
}

/** Parse a Retry-After header (seconds or HTTP date) into ms, or null. */
function parseRetryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000));
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now));
  return null;
}

/** Deterministic batch id: same job + seq + ad ids => same id, always. */
function makeBatchId(jobId, seq, ads) {
  const ids = (ads || []).map((ad) => String(ad && ad.ad_archive_id)).join(',');
  const hash = crypto.createHash('sha256').update(`${jobId}|${seq}|${ids}`).digest('hex');
  return `batch-${hash.slice(0, 32)}`;
}

/** Remove secrets from a string before it reaches a log or error message. */
function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && String(secret).length >= 4) {
      out = out.split(String(secret)).join('[redacted]');
    }
  }
  // Bearer tokens / proxy credentials that might appear in echoed bodies.
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  out = out.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1[redacted]@');
  return out;
}

class WorkerApiError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'WorkerApiError';
    this.status = status;
    this.retryable = retryable;
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function unwrapJob(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.job !== undefined) return payload.job || null;
  if (payload.data && typeof payload.data === 'object') return unwrapJob(payload.data);
  // A bare job object.
  if (payload.id || payload.job_id) return payload;
  return null;
}

/**
 * @param {object} options
 * @param {string} options.baseUrl   DEMAND_API_URL
 * @param {string} options.token     DEMAND_WORKER_TOKEN
 * @param {string} options.workerId
 * @param {string} [options.basePath]
 * @param {Function} [options.fetchImpl]  injectable for tests
 * @param {Function} [options.sleepImpl]  injectable for tests
 * @param {Function} [options.random]     injectable for tests
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxRetries]   retries after the first attempt
 */
function createWorkerClient(options = {}) {
  const {
    baseUrl,
    token,
    workerId,
    basePath = DEFAULT_BASE_PATH,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    random = Math.random,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    backoffCapMs = DEFAULT_BACKOFF_CAP_MS,
  } = options;

  if (!baseUrl) throw new Error('DEMAND_API_URL is required');
  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error('DEMAND_API_URL is not a valid URL');
  }
  if (!/^https?:$/.test(parsedBase.protocol)) {
    throw new Error('DEMAND_API_URL must be http(s)');
  }
  if (!token) throw new Error('DEMAND_WORKER_TOKEN is required');
  if (!workerId) throw new Error('workerId is required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available (Node >= 18 required)');

  const root = `${String(baseUrl).replace(/\/+$/, '')}/${String(basePath).replace(/^\/+|\/+$/g, '')}`;

  async function request(path, body, { retryable = true, idempotencyKey = null } = {}) {
    const attempts = retryable ? maxRetries + 1 : 1;
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const retryAfter = lastError && lastError.retryAfterMs;
        const delay = retryAfter !== null && retryAfter !== undefined
          ? retryAfter
          : computeBackoffMs(attempt - 1, { baseMs: backoffBaseMs, capMs: backoffCapMs, random });
        await sleepImpl(delay);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-worker-id': String(workerId),
        };
        if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

        const res = await fetchImpl(`${root}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (res.status === 204) return null;

        const text = typeof res.text === 'function' ? await res.text() : '';
        let payload = null;
        if (text) {
          try { payload = JSON.parse(text); } catch { payload = null; }
        }

        if (res.status >= 200 && res.status < 300) return payload;

        const err = new WorkerApiError(
          redactSecrets(
            `demand API ${path} failed with HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
            [token],
          ),
          { status: res.status, retryable: isRetryableStatus(res.status) },
        );
        err.retryAfterMs = parseRetryAfterMs(
          res.headers && typeof res.headers.get === 'function'
            ? res.headers.get('retry-after')
            : null,
        );
        if (!err.retryable) throw err;
        lastError = err;
      } catch (err) {
        if (err instanceof WorkerApiError && !err.retryable) throw err;
        // Network error / abort / retryable HTTP status: retry with backoff.
        lastError = err instanceof WorkerApiError
          ? err
          : new WorkerApiError(
            redactSecrets(`demand API ${path} network error: ${err && err.message}`, [token]),
            { status: 0, retryable: true },
          );
        if (attempt === attempts - 1) throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  const leaseTokens=new Map();
  return {
    /** Claim one job for a profile slot. Returns the raw job or null. */
    async claim(profileId) {
      const payload = await request(
        '/claim',
        { worker_id: workerId, profile_id: profileId, capacity: 1, sla_hours: SLA_HOURS },
        { retryable: false },
      );
      const job=unwrapJob(payload); if(job&&(job.id||job.job_id)&&job.lease_token)leaseTokens.set(String(job.id||job.job_id),job.lease_token); return job;
    },

    async heartbeat(jobId, profileId, checkpoint = {}, leaseToken = null) {
      return request(`/jobs/${encodeURIComponent(jobId)}/heartbeat`, {
        worker_id: workerId,
        profile_id: profileId,
        lease_token: leaseToken || leaseTokens.get(String(jobId)) || '',
        checkpoint,
      });
    },

    /**
     * Send one batch of ads as collected. seq is the per-job batch sequence
     * (0, 1, 2, ...). Retries reuse the same deterministic batch_id /
     * Idempotency-Key.
     */
    async sendBatch(jobId, profileId, seq, ads, leaseToken = null) {
      const batchId = makeBatchId(jobId, seq, ads);
      const payload = await request(
        `/jobs/${encodeURIComponent(jobId)}/batches`,
        {
          worker_id: workerId,
          profile_id: profileId,
          lease_token: leaseToken || leaseTokens.get(String(jobId)) || '',
          batch_id: batchId,
          seq,
          ads,
        },
        { idempotencyKey: batchId },
      );
      return { batchId, payload };
    },

    async complete(jobId, profileId, result = {}) {
      const idempotencyKey = `complete-${jobId}`;
      const stats = { ...(result.stats || {}) };
      // Server-side stats vocabulary (complete_crawl_job).
      if (stats.ads_seen === undefined && stats.collected !== undefined) stats.ads_seen = stats.collected;
      if (stats.ads_sent === undefined && stats.sent !== undefined) stats.ads_sent = stats.sent;
      return request(
        `/jobs/${encodeURIComponent(jobId)}/complete`,
        {
          worker_id: workerId,
          profile_id: profileId,
          lease_token: result.leaseToken || leaseTokens.get(String(jobId)) || '',
          status: result.status || 'completed',
          retry_after_seconds: result.retryAfterSeconds ?? null,
          checkpoint: result.checkpoint || {
            collected: stats.collected ?? null,
            sent: stats.sent ?? null,
            batches_sent: stats.batches_sent ?? null,
            scrolls: stats.scrolls ?? null,
          },
          error_code: result.errorCode || null,
          error_message: result.errorMessage
            ? redactSecrets(result.errorMessage, [token]).slice(0, 500)
            : null,
          stats,
        },
        { idempotencyKey },
      );
    },
  };
}

module.exports = {
  DEFAULT_BASE_PATH,
  computeBackoffMs,
  parseRetryAfterMs,
  makeBatchId,
  redactSecrets,
  isRetryableStatus,
  unwrapJob,
  WorkerApiError,
  createWorkerClient,
};
