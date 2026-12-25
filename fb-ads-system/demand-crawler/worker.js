'use strict';

/**
 * Demand crawler worker (Playwright).
 *
 * Runs on a SEPARATE machine from the API/DB: it only claims jobs over the
 * internal API, crawls Facebook Ads Library with 1-2 persistent browser
 * profiles, and streams ads back in batches. It never touches Mongo/ES.
 *
 * Scope: Unlimited plan only, SLA 12 hours, keyword + page jobs.
 * Eligibility and priority are decided server-side at claim time.
 *
 * Env:
 *   DEMAND_API_URL            internal API base, e.g. https://api.internal
 *   DEMAND_WORKER_TOKEN       bearer token for the internal API (secret)
 *   DEMAND_API_BASE_PATH      default /internal/demand
 *   DEMAND_WORKER_ID          default: hostname (alias DEMAND_WORKER_NAME)
 *   DEMAND_PROFILE_DIRS       JSON array or comma/semicolon/newline list of
 *                             persistent profile dirs (1-2 used, extra ignored)
 *                             default: ./demand-profile-1 next to this file
 *   DEMAND_PROFILE_IDS        optional JSON/list aligned with profile dirs
 *   DEMAND_PROXIES            optional (alias DEMAND_PROXY_LIST), aligned by
 *                             profile index. JSON array
 *                             of "http://user:pass@host:port" strings or
 *                             {server, username, password, bypass} objects,
 *                             or a semicolon/newline separated list of URLs.
 *                             Credentials are never logged.
 *   DEMAND_STATE_FILE         circuit-breaker state file
 *                             default: ./.demand-worker-state.json
 *   DEMAND_HEADLESS           default true; set false to log a profile in
 *   DEMAND_EXECUTABLE_PATH    optional Chrome/Chromium executable
 *   DEMAND_BATCH_SIZE         clamped to 50-100, default 50
 *   DEMAND_JOB_TIMEOUT_MS     per-job timeout, clamped by resolveCaps
 *   DEMAND_MAX_SCROLLS        clamped to <= 25
 *   DEMAND_POLL_INTERVAL_MS   idle claim interval, default 15000
 *   DEMAND_HEARTBEAT_MS       heartbeat/checkpoint interval, default 30000
 *   DEMAND_SCROLL_DELAY_MS    base delay between scrolls, default 2200
 *   DEMAND_RESTART_EVERY_JOBS browser restart cadence per profile, default 20
 *   DEMAND_COUNTRY            default country when a job has none (VN)
 *
 * Playwright is required lazily inside launchProfile(), so importing this
 * module (and running the unit tests) does not need Playwright installed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  SLA_HOURS,
  BLOCK_COOLDOWN_MS,
  clampInt,
  normalizeJob,
  resolveCaps,
  resolveBatchSize,
  sanitizeCountry,
  isSlaBreached,
  buildSearchUrl,
  extractAdsFromText,
  dedupeAds,
  filterAdsForJob,
  classifyBlock,
} = require('./lib/crawler-extract');
const { createWorkerClient, computeBackoffMs, redactSecrets } = require('./lib/worker-client');

const MAX_PROFILES = 2;
const MAX_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const NO_NEW_ADS_SCROLL_LIMIT = 4;

function log(scope, message) {
  console.log(`[${new Date().toISOString()}] [demand-worker:${scope}] ${message}`);
}

// ---------------------------------------------------------------------------
// Config parsing (pure)
// ---------------------------------------------------------------------------

/** Parse a JSON array or a separated list into an array of strings/objects. */
function parseListEnv(value, separators = /[,\n;]/) {
  if (value === null || value === undefined || String(value).trim() === '') return [];
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through to list parsing
    }
  }
  return text.split(separators).map((item) => item.trim()).filter(Boolean);
}

/**
 * Parse one proxy entry into Playwright's proxy shape
 * {server, username?, password?, bypass?}, or null when empty/invalid.
 * Accepts a URL string with optional credentials or an object.
 */
function parseProxy(entry) {
  if (!entry) return null;
  if (typeof entry === 'object') {
    if (!entry.server) return null;
    const proxy = { server: String(entry.server) };
    if (entry.username) proxy.username = String(entry.username);
    if (entry.password) proxy.password = String(entry.password);
    if (entry.bypass) proxy.bypass = String(entry.bypass);
    return proxy;
  }
  const text = String(entry).trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    const proxy = { server: `${url.protocol}//${url.host}` };
    if (url.username) proxy.username = decodeURIComponent(url.username);
    if (url.password) proxy.password = decodeURIComponent(url.password);
    return proxy;
  } catch {
    return null;
  }
}

/** Log-safe proxy description: server only, never credentials. */
function redactProxy(proxy) {
  if (!proxy) return 'none';
  return redactSecrets(proxy.server);
}

function parseProfiles(env = {}, baseDir = __dirname) {
  let dirs = parseListEnv(env.DEMAND_PROFILE_DIRS).map(String);
  if (dirs.length === 0) dirs = [path.join(baseDir, 'demand-profile-1')];
  const ids = parseListEnv(env.DEMAND_PROFILE_IDS).map(String);
  // Proxies may contain commas inside passwords, so list form splits on
  // semicolon/newline only; JSON array form is preferred.
  const proxies = parseListEnv(env.DEMAND_PROXIES || env.DEMAND_PROXY_LIST, /[;\n]/);

  const profiles = dirs.slice(0, MAX_PROFILES).map((dir, index) => ({
    id: ids[index] || `profile-${index + 1}`,
    dir: path.isAbsolute(dir) ? dir : path.join(baseDir, dir),
    proxy: parseProxy(proxies[index]),
  }));
  return { profiles, ignoredProfileDirs: Math.max(0, dirs.length - MAX_PROFILES) };
}

function parseConfig(env = process.env, baseDir = __dirname) {
  const { profiles, ignoredProfileDirs } = parseProfiles(env, baseDir);
  const stateFileRaw = env.DEMAND_STATE_FILE || '.demand-worker-state.json';
  return {
    apiUrl: env.DEMAND_API_URL || null,
    apiBasePath: env.DEMAND_API_BASE_PATH || '/internal/demand',
    token: env.DEMAND_WORKER_TOKEN || null,
    workerId: env.DEMAND_WORKER_ID || env.DEMAND_WORKER_NAME || os.hostname(),
    profiles,
    ignoredProfileDirs,
    stateFile: path.isAbsolute(stateFileRaw) ? stateFileRaw : path.join(baseDir, stateFileRaw),
    headless: !['false', '0', 'no', 'off'].includes(String(env.DEMAND_HEADLESS ?? 'true').trim().toLowerCase()),
    executablePath: env.DEMAND_EXECUTABLE_PATH || null,
    batchSize: resolveBatchSize(env.DEMAND_BATCH_SIZE),
    jobTimeoutMs: env.DEMAND_JOB_TIMEOUT_MS ? Number(env.DEMAND_JOB_TIMEOUT_MS) : null,
    maxScrolls: env.DEMAND_MAX_SCROLLS ? Number(env.DEMAND_MAX_SCROLLS) : null,
    pollIntervalMs: clampInt(env.DEMAND_POLL_INTERVAL_MS || env.DEMAND_POLL_MS, 1000, 300000, 15000),
    heartbeatMs: clampInt(env.DEMAND_HEARTBEAT_MS, 5000, 300000, 30000),
    scrollDelayMs: clampInt(env.DEMAND_SCROLL_DELAY_MS, 250, 30000, 2200),
    restartEveryJobs: clampInt(env.DEMAND_RESTART_EVERY_JOBS, 1, 1000, 20),
    defaultCountry: sanitizeCountry(env.DEMAND_COUNTRY) || 'VN',
    slaHours: SLA_HOURS,
  };
}

/** Config summary safe to log: no token, no proxy credentials. */
function configSummary(config) {
  return {
    workerId: config.workerId,
    apiUrl: config.apiUrl,
    apiBasePath: config.apiBasePath,
    slaHours: config.slaHours,
    batchSize: config.batchSize,
    headless: config.headless,
    profiles: config.profiles.map((p) => ({ id: p.id, dir: p.dir, proxy: redactProxy(p.proxy) })),
    ignoredProfileDirs: config.ignoredProfileDirs,
    stateFile: config.stateFile,
  };
}

function validateConfig(config) {
  const problems = [];
  if (!config.apiUrl) problems.push('DEMAND_API_URL is required');
  if (!config.token) problems.push('DEMAND_WORKER_TOKEN is required');
  if (!config.profiles || config.profiles.length === 0) problems.push('at least one profile dir is required');
  if (config.profiles && config.profiles.length > MAX_PROFILES) {
    problems.push(`at most ${MAX_PROFILES} profiles are supported`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Circuit breaker / cooldown state (persisted to a local JSON file)
// ---------------------------------------------------------------------------

function createEmptyState() {
  return { version: 1, profiles: {} };
}

function profileState(state, profileId) {
  return (state.profiles && state.profiles[profileId]) || {
    consecutiveBlocks: 0,
    cooldownUntil: 0,
    lastBlockKind: null,
    lastBlockAt: null,
    jobsCompleted: 0,
    jobsSinceRestart: 0,
    updatedAt: null,
  };
}

/**
 * Record a block and return a NEW state with an escalating cooldown:
 * base(kind) * 2^(consecutiveBlocks-1), capped at MAX_COOLDOWN_MS,
 * plus jitter. Pure: pass now/random for deterministic tests.
 */
function applyBlock(state, profileId, kind, now = Date.now(), random = Math.random) {
  const prev = profileState(state, profileId);
  const consecutiveBlocks = (prev.consecutiveBlocks || 0) + 1;
  const base = BLOCK_COOLDOWN_MS[kind] || BLOCK_COOLDOWN_MS.rate_limited;
  const escalated = Math.min(MAX_COOLDOWN_MS, base * 2 ** (consecutiveBlocks - 1));
  const jitter = Math.floor(random() * Math.min(60000, escalated * 0.1));
  const next = {
    ...prev,
    consecutiveBlocks,
    cooldownUntil: now + escalated + jitter,
    lastBlockKind: kind,
    lastBlockAt: now,
    updatedAt: now,
  };
  return { state: { ...state, profiles: { ...state.profiles, [profileId]: next } }, profile: next };
}

/** Record a finished job; a clean completion resets the breaker. */
function applyJobOutcome(state, profileId, { blocked = false } = {}, now = Date.now()) {
  const prev = profileState(state, profileId);
  const next = {
    ...prev,
    consecutiveBlocks: blocked ? prev.consecutiveBlocks || 0 : 0,
    cooldownUntil: blocked ? prev.cooldownUntil || 0 : 0,
    jobsCompleted: (prev.jobsCompleted || 0) + 1,
    jobsSinceRestart: (prev.jobsSinceRestart || 0) + 1,
    updatedAt: now,
  };
  return { ...state, profiles: { ...state.profiles, [profileId]: next } };
}

function resetJobsSinceRestart(state, profileId, now = Date.now()) {
  const prev = profileState(state, profileId);
  const next = { ...prev, jobsSinceRestart: 0, updatedAt: now };
  return { ...state, profiles: { ...state.profiles, [profileId]: next } };
}

function isCoolingDown(state, profileId, now = Date.now()) {
  return (profileState(state, profileId).cooldownUntil || 0) > now;
}

function cooldownRemainingMs(state, profileId, now = Date.now()) {
  return Math.max(0, (profileState(state, profileId).cooldownUntil || 0) - now);
}

function loadState(stateFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.profiles) return parsed;
  } catch {
    // missing or corrupt state file: start clean rather than crash-loop
  }
  return createEmptyState();
}

/** Atomic save: write temp file in the same dir, then rename over. */
function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, stateFile);
}

// ---------------------------------------------------------------------------
// Browser lifecycle (Playwright required lazily)
// ---------------------------------------------------------------------------

async function launchProfile(config, profile) {
  // Lazy require: unit tests and --check style imports must not need
  // Playwright installed on the machine.
  const { chromium } = require('playwright');
  fs.mkdirSync(profile.dir, { recursive: true });
  const context = await chromium.launchPersistentContext(profile.dir, {
    headless: config.headless,
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    ...(config.executablePath ? { executablePath: config.executablePath } : {}),
    ...(profile.proxy ? { proxy: profile.proxy } : {}),
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
  log(profile.id, `browser launched (proxy=${redactProxy(profile.proxy)}, headless=${config.headless})`);
  return context;
}

async function closeQuietly(context) {
  if (!context) return;
  try { await context.close(); } catch { /* already closed/crashed */ }
}

function interruptibleSleep(ms, shouldStop) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (shouldStop() || Date.now() - started >= ms) return resolve();
      setTimeout(tick, Math.min(500, Math.max(10, ms - (Date.now() - started))));
    };
    tick();
  });
}

// ---------------------------------------------------------------------------
// One crawl job
// ---------------------------------------------------------------------------

/**
 * Crawl one normalized job in an existing browser context, streaming
 * batches to the API as ads are collected. Returns a result object for
 * client.complete(); never throws for crawl-level failures.
 */
async function runJob({ config, client, profile, context, job, shouldStop }) {
  const caps = resolveCaps(job, { timeoutMs: config.jobTimeoutMs, maxScrolls: config.maxScrolls });
  const startedAt = Date.now();
  const deadline = startedAt + caps.timeoutMs;
  const seen = new Set();
  const queue = [];
  const stats = {
    collected: 0,
    sent: 0,
    batches_sent: 0,
    scrolls: 0,
    cap: caps.maxAds,
    max_scrolls: caps.maxScrolls,
    country: job.country,
    type: job.type,
    truncated: false,
    partial: false,
    sla_breached_at_start: isSlaBreached(job, startedAt),
    duration_ms: 0,
  };
  let block = null;
  let timedOut = false;
  let seq = 0;
  let sendChain = Promise.resolve();
  let sendError = null;

  const checkpoint = () => ({
    collected: stats.collected,
    sent: stats.sent,
    batches_sent: stats.batches_sent,
    scrolls: stats.scrolls,
    cap: caps.maxAds,
    checkpoint_at: new Date().toISOString(),
  });

  // Batches are sent as collected, strictly in seq order. A failed batch
  // (after client retries) is remembered and stops further sends; the job
  // then completes as failed/partial so the server can requeue it — the
  // deterministic batch ids make a re-crawl's resends safe to dedupe.
  const flushQueue = (force = false) => {
    while (queue.length >= config.batchSize || (force && queue.length > 0)) {
      const batch = queue.splice(0, config.batchSize);
      const batchSeq = seq++;
      sendChain = sendChain.then(async () => {
        if (sendError) return;
        try {
          await client.sendBatch(job.id, profile.id, batchSeq, batch, job.leaseToken);
          stats.sent += batch.length;
          stats.batches_sent += 1;
          log(profile.id, `job ${job.id} batch ${batchSeq} sent (${batch.length} ads, total sent ${stats.sent})`);
          client.heartbeat(job.id, profile.id, checkpoint(), job.leaseToken).catch(() => {});
        } catch (err) {
          sendError = err;
          log(profile.id, `job ${job.id} batch ${batchSeq} failed: ${redactSecrets(err.message, [config.token])}`);
        }
      });
    }
    return sendChain;
  };

  const ingest = (ads) => {
    if (block) return;
    const fresh = dedupeAds(filterAdsForJob(ads, job), seen);
    for (const ad of fresh) {
      if (stats.collected >= caps.maxAds) { stats.truncated = true; break; }
      queue.push(ad);
      stats.collected += 1;
    }
    if (queue.length >= config.batchSize) flushQueue(false);
  };

  const page = await context.newPage();
  const pendingResponses = new Set();
  const onResponse = (res) => {
    const task = (async () => {
      try {
        if (!res.url().includes('graphql')) return;
        const text = await res.text().catch(() => '');
        const classified = classifyBlock({ status: res.status(), url: res.url(), text });
        if (classified) { block = block || classified; return; }
        if (text.includes('collated_results')) ingest(extractAdsFromText(text));
      } catch {
        // response body gone (navigation/crash): the scroll loop decides
      }
    })();
    pendingResponses.add(task);
    task.finally(() => pendingResponses.delete(task));
  };
  page.on('response', onResponse);

  const heartbeatTimer = setInterval(() => {
    client.heartbeat(job.id, profile.id, checkpoint(), job.leaseToken).catch(() => {});
  }, config.heartbeatMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();

  const pageBlockCheck = async () => {
    try {
      const [url, title, text] = await Promise.all([
        Promise.resolve(page.url()),
        page.title().catch(() => ''),
        page.evaluate(() => (document.body ? document.body.innerText.slice(0, 4000) : '')).catch(() => ''),
      ]);
      return classifyBlock({ url, title, text });
    } catch {
      return null;
    }
  };

  try {
    const url = buildSearchUrl(job);
    log(profile.id, `job ${job.id} ${job.type} ${job.type === 'keyword' ? JSON.stringify(job.keyword) : (job.page_id || JSON.stringify(job.page_name))} country=${job.country} cap=${caps.maxAds} scrolls<=${caps.maxScrolls}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(60000, caps.timeoutMs) });
    await page.waitForTimeout(3000).catch(() => {});
    try { await page.click('text=OK', { timeout: 2000 }); } catch { /* no dialog */ }

    block = block || (await pageBlockCheck());

    let scrollsWithoutNew = 0;
    let lastCollected = stats.collected;
    while (
      !block &&
      !shouldStop() &&
      stats.collected < caps.maxAds &&
      stats.scrolls < caps.maxScrolls &&
      scrollsWithoutNew < NO_NEW_ADS_SCROLL_LIMIT
    ) {
      if (Date.now() > deadline) { timedOut = true; break; }
      await page.evaluate(() => window.scrollBy(0, Math.floor(window.innerHeight * 0.9))).catch(() => {});
      stats.scrolls += 1;
      const jitter = Math.floor(Math.random() * 800);
      await page.waitForTimeout(config.scrollDelayMs + jitter).catch(() => {});
      // Let in-flight GraphQL handlers land before judging progress.
      await Promise.race([
        Promise.allSettled([...pendingResponses]),
        interruptibleSleep(3000, shouldStop),
      ]);
      if (stats.collected === lastCollected) scrollsWithoutNew += 1;
      else { scrollsWithoutNew = 0; lastCollected = stats.collected; }
      if (stats.scrolls % 5 === 0) block = block || (await pageBlockCheck());
    }
    if (!block && Date.now() > deadline && stats.collected < caps.maxAds) timedOut = true;
    if (stats.scrolls >= caps.maxScrolls && stats.collected >= caps.maxAds) stats.truncated = true;
  } catch (err) {
    if (!block) {
      const classified = classifyBlock({ text: String(err && err.message) });
      if (classified) block = classified;
      else if (Date.now() > deadline) timedOut = true;
      else {
        stats.duration_ms = Date.now() - startedAt;
        stats.partial = stats.sent > 0 || stats.collected > 0;
        return {
          status: 'failed',
          errorCode: 'crawl_error',
          errorMessage: redactSecrets(err && err.message, [config.token]),
          stats,
          block: null,
        };
      }
    }
  } finally {
    clearInterval(heartbeatTimer);
    page.off('response', onResponse);
    await Promise.race([
      Promise.allSettled([...pendingResponses]),
      interruptibleSleep(3000, () => false),
    ]);
    try { await page.close(); } catch { /* context may be gone */ }
  }

  // Flush whatever was collected (final partial batch included), even on
  // block/timeout/shutdown: partial data already paid for in crawl time.
  await flushQueue(true);
  stats.duration_ms = Date.now() - startedAt;
  stats.partial = Boolean(block || timedOut || shouldStop() || sendError);

  if (sendError) {
    return {
      status: 'failed',
      errorCode: 'batch_send_failed',
      errorMessage: redactSecrets(sendError.message, [config.token]),
      stats,
      block,
    };
  }
  if (block) {
    return { status: 'blocked', errorCode: block.kind, errorMessage: `blocked: ${block.signal}`, stats, block, retryAfterSeconds: Math.ceil(block.cooldownMs / 1000) };
  }
  if (shouldStop()) {
    return { status: 'failed', errorCode: 'worker_shutdown', errorMessage: 'worker shutting down', stats, block: null, retryAfterSeconds: 60 };
  }
  if (timedOut) {
    return { status: 'failed', errorCode: 'timeout', errorMessage: `job exceeded ${caps.timeoutMs}ms`, stats, block: null, retryAfterSeconds: 180 };
  }
  return { status: 'completed', errorCode: null, errorMessage: null, stats, block: null };
}

// ---------------------------------------------------------------------------
// Worker: one slot per profile (1-2), claim -> crawl -> complete loop
// ---------------------------------------------------------------------------

function createWorker({ config, client, launch = launchProfile, random = Math.random } = {}) {
  if (!config) throw new Error('config is required');
  if (!client) throw new Error('client is required');
  let state = loadState(config.stateFile);
  let stopping = false;
  const shouldStop = () => stopping;

  const persist = () => {
    try { saveState(config.stateFile, state); }
    catch (err) { log('state', `failed to persist state: ${err.message}`); }
  };

  async function runSlot(profile) {
    let context = null;
    let claimFailures = 0;
    try {
      while (!stopping) {
        if (isCoolingDown(state, profile.id)) {
          const wait = Math.min(cooldownRemainingMs(state, profile.id), 60000);
          log(profile.id, `cooling down (${profileState(state, profile.id).lastBlockKind}), ${Math.ceil(cooldownRemainingMs(state, profile.id) / 1000)}s left`);
          await interruptibleSleep(wait, shouldStop);
          continue;
        }

        let rawJob = null;
        try {
          rawJob = await client.claim(profile.id);
          claimFailures = 0;
        } catch (err) {
          claimFailures += 1;
          const delay = computeBackoffMs(claimFailures - 1, { baseMs: config.pollIntervalMs, capMs: 300000, random });
          log(profile.id, `claim failed (${redactSecrets(err.message, [config.token])}), retry in ${delay}ms`);
          await interruptibleSleep(delay, shouldStop);
          continue;
        }

        if (!rawJob) {
          await interruptibleSleep(config.pollIntervalMs + Math.floor(random() * 3000), shouldStop);
          continue;
        }
        if (stopping) break; // lease expires server-side; do not start new work

        let job;
        try {
          job = normalizeJob(rawJob);
          if (!rawJob.country) job.country = config.defaultCountry;
        } catch (err) {
          const badId = rawJob && (rawJob.id ?? rawJob.job_id);
          log(profile.id, `invalid job ${badId}: ${err.message}`);
          if (badId) {
            await client.complete(String(badId), profile.id, {
              status: 'failed', errorCode: 'invalid_job', errorMessage: err.message, stats: {},
              leaseToken: rawJob.lease_token || null,
            }).catch(() => {});
          }
          continue;
        }

        // (Re)launch the browser when needed: first job, after a block,
        // after a crash, or every restartEveryJobs jobs.
        const sinceRestart = profileState(state, profile.id).jobsSinceRestart || 0;
        if (context && sinceRestart >= config.restartEveryJobs) {
          log(profile.id, `restarting browser after ${sinceRestart} jobs`);
          await closeQuietly(context);
          context = null;
          state = resetJobsSinceRestart(state, profile.id);
          persist();
        }
        if (!context) {
          try {
            context = await launch(config, profile);
          } catch (err) {
            log(profile.id, `browser launch failed: ${redactSecrets(err.message, [config.token])}`);
            await client.complete(job.id, profile.id, {
              status: 'failed', errorCode: 'browser_launch_failed',
              errorMessage: redactSecrets(err.message, [config.token]), stats: {},
              leaseToken: job.leaseToken, retryAfterSeconds: 180,
            }).catch(() => {});
            await interruptibleSleep(config.pollIntervalMs, shouldStop);
            continue;
          }
        }

        let result;
        try {
          result = await runJob({ config, client, profile, context, job, shouldStop });
        } catch (err) {
          // runJob handles crawl failures; reaching here means the context
          // itself is broken. Drop it so the next job relaunches.
          log(profile.id, `job ${job.id} crashed the context: ${redactSecrets(err.message, [config.token])}`);
          await closeQuietly(context);
          context = null;
          result = {
            status: 'failed', errorCode: 'context_crashed',
            errorMessage: redactSecrets(err.message, [config.token]), stats: {}, block: null,
          };
        }

        try {
          await client.complete(job.id, profile.id, { ...result, leaseToken: job.leaseToken });
        } catch (err) {
          log(profile.id, `complete for job ${job.id} failed: ${redactSecrets(err.message, [config.token])} (lease will expire server-side)`);
        }
        log(profile.id, `job ${job.id} ${result.status}${result.errorCode ? ` (${result.errorCode})` : ''} collected=${result.stats.collected ?? 0} sent=${result.stats.sent ?? 0}`);

        if (result.block) {
          const applied = applyBlock(state, profile.id, result.block.kind, Date.now(), random);
          state = applied.state;
          log(profile.id, `circuit breaker: ${result.block.kind} x${applied.profile.consecutiveBlocks}, cooldown until ${new Date(applied.profile.cooldownUntil).toISOString()}`);
          // A blocked profile gets a fresh browser after cooldown.
          await closeQuietly(context);
          context = null;
          state = resetJobsSinceRestart(state, profile.id);
        }
        state = applyJobOutcome(state, profile.id, { blocked: Boolean(result.block) });
        persist();
      }
    } finally {
      await closeQuietly(context);
    }
  }

  return {
    async start() {
      log('main', `starting worker ${config.workerId} (Unlimited only, SLA ${SLA_HOURS}h, ${config.profiles.length} profile(s))`);
      log('main', JSON.stringify(configSummary(config)));
      await Promise.all(config.profiles.map((profile) => runSlot(profile)));
      log('main', 'all profile slots stopped');
    },
    stop() {
      if (!stopping) log('main', 'shutdown requested: finishing current batches, not claiming new jobs');
      stopping = true;
    },
    isStopping: shouldStop,
    getState: () => state,
  };
}

async function main() {
  const config = parseConfig(process.env);
  const problems = validateConfig(config);
  if (problems.length > 0) {
    console.error(`[demand-worker] config error: ${problems.join('; ')}`);
    process.exitCode = 2;
    return;
  }
  const client = createWorkerClient({
    baseUrl: config.apiUrl,
    token: config.token,
    workerId: config.workerId,
    basePath: config.apiBasePath,
  });
  const worker = createWorker({ config, client });

  let signals = 0;
  const onSignal = (signal) => {
    signals += 1;
    if (signals > 1) {
      console.error(`[demand-worker] second ${signal}, exiting now`);
      process.exit(130);
    }
    worker.stop();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  await worker.start();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[demand-worker] fatal: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
}

module.exports = {
  MAX_PROFILES,
  MAX_COOLDOWN_MS,
  parseListEnv,
  parseProxy,
  redactProxy,
  parseProfiles,
  parseConfig,
  configSummary,
  validateConfig,
  createEmptyState,
  profileState,
  applyBlock,
  applyJobOutcome,
  resetJobsSinceRestart,
  isCoolingDown,
  cooldownRemainingMs,
  loadState,
  saveState,
  launchProfile,
  runJob,
  createWorker,
  main,
};
