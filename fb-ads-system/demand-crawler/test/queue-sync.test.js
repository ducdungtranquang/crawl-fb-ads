'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const normalize = require('../lib/normalize');
const { createSupabaseClient, SupabaseError } = require('../lib/supabase');
const queue = require('../lib/queue');
const demandSync = require('../lib/demand-sync');
const scheduler = require('../lib/scheduler');

const NOW = new Date('2026-12-25T03:00:00.000Z');
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ---------------------------------------------------------------------------
// Mock Supabase REST client: đủ getRows/upsertRows/insertRows/patchRows/rpc
// với filter eq/in/gt/neq + limit/offset như demand-sync/scheduler dùng.
// ---------------------------------------------------------------------------
class MockSupabase {
  constructor(tables = {}) {
    this.tables = {
      alert_follows: [],
      telegram_links: [],
      user_profiles: [],
      crawl_targets: [],
      crawl_subscriptions: [],
      crawl_jobs: [],
      ...tables,
    };
    this.rpcCalls = [];
    this.rpcImpl = null;
  }

  matches(row, query) {
    const params = new URLSearchParams(query || '');
    for (const [column, raw] of params.entries()) {
      if (['select', 'order', 'limit', 'offset'].includes(column)) continue;
      const dot = raw.indexOf('.');
      const op = raw.slice(0, dot);
      const value = raw.slice(dot + 1);
      const actual = row[column];
      if (op === 'eq' && String(actual) !== value) return false;
      if (op === 'neq' && String(actual) === value) return false;
      if (op === 'gt' && !(Number(actual) > Number(value))) return false;
      if (op === 'in') {
        const list = value.replace(/^\(|\)$/g, '').split(',');
        if (!list.includes(String(actual))) return false;
      }
    }
    return true;
  }

  async getRows(table, query = '') {
    const params = new URLSearchParams(query);
    const offset = Number(params.get('offset') || 0);
    const limit = params.get('limit') ? Number(params.get('limit')) : undefined;
    const rows = this.tables[table].filter((row) => this.matches(row, query));
    return JSON.parse(JSON.stringify(rows.slice(offset, limit ? offset + limit : undefined)));
  }

  async upsertRows(table, rows, { onConflict } = {}) {
    const keys = String(onConflict || '').split(',').filter(Boolean);
    const out = [];
    for (const row of rows) {
      const existing = this.tables[table].find(
        (candidate) => keys.every((key) => candidate[key] === row[key]),
      );
      if (existing) {
        Object.assign(existing, row);
        out.push(existing);
      } else {
        const inserted = {
          id: crypto.randomUUID(),
          created_at: NOW.toISOString(),
          ...row,
        };
        this.tables[table].push(inserted);
        out.push(inserted);
      }
    }
    return JSON.parse(JSON.stringify(out));
  }

  async insertRows(table, rows, { ignoreDuplicates = false } = {}) {
    const out = [];
    for (const row of rows) {
      const duplicateKey = row.idempotency_key && this.tables[table]
        .some((candidate) => candidate.idempotency_key === row.idempotency_key);
      const duplicateActiveJob = table === 'crawl_jobs' && this.tables[table]
        .some((candidate) => candidate.target_id === row.target_id
          && ['queued', 'leased', 'running'].includes(candidate.status));
      if (duplicateKey || duplicateActiveJob) {
        if (ignoreDuplicates) continue;
        throw new Error('duplicate key value violates unique constraint');
      }
      const inserted = { id: crypto.randomUUID(), created_at: NOW.toISOString(), ...row };
      this.tables[table].push(inserted);
      out.push(inserted);
    }
    return JSON.parse(JSON.stringify(out));
  }

  async patchRows(table, query, patch) {
    const out = [];
    for (const row of this.tables[table]) {
      if (this.matches(row, query)) {
        Object.assign(row, patch);
        out.push(row);
      }
    }
    return JSON.parse(JSON.stringify(out));
  }

  async rpc(name, args) {
    this.rpcCalls.push({ name, args });
    if (this.rpcImpl) return this.rpcImpl(name, args);
    return 0;
  }
}

function follow(id, userId, kind, filters, extra = {}) {
  return {
    id,
    user_id: userId,
    kind,
    label: extra.label || null,
    filters,
    is_active: extra.is_active !== false,
    only_notable: extra.only_notable ?? null,
    created_at: extra.created_at || '2026-12-20T00:00:00.000Z',
  };
}

// ---------------------------------------------------------------------------
// normalize: gói, keyword/page, country, target key
// ---------------------------------------------------------------------------

test('plan: legacy paid values map to unlimited, unknown/expired are free', () => {
  assert.equal(normalize.normalizePlan('unlimited'), 'unlimited');
  assert.equal(normalize.normalizePlan('personal'), 'unlimited');
  assert.equal(normalize.normalizePlan('Business'), 'unlimited');
  assert.equal(normalize.normalizePlan('company'), 'unlimited');
  assert.equal(normalize.normalizePlan('free'), 'free');
  assert.equal(normalize.normalizePlan('something-else'), 'free');
  assert.equal(normalize.normalizePlan(null), 'free');

  assert.equal(normalize.effectivePlan(
    { subscription_plan: 'unlimited', subscription_status: 'active', subscription_end: '2027-01-01' },
    NOW,
  ), 'unlimited');
  assert.equal(normalize.effectivePlan(
    { subscription_plan: 'unlimited', subscription_status: 'active', subscription_end: '2026-12-01' },
    NOW,
  ), 'free', 'expired unlimited must be excluded');
  assert.equal(normalize.effectivePlan(
    { subscription_plan: 'business', subscription_status: 'expired', subscription_end: null },
    NOW,
  ), 'free');
  assert.equal(normalize.effectivePlan(null, NOW), 'free');
  assert.equal(normalize.canEnqueuePlan('unlimited'), true);
  assert.equal(normalize.canEnqueuePlan('free'), false);
});

test('keyword dedupe: diacritics/case/spacing collapse to one target key', () => {
  const a = normalize.normalizeKeyword('  Đồng   giá ');
  const b = normalize.normalizeKeyword('dong gia');
  const c = normalize.normalizeKeyword('ĐỒNG GIÁ');
  assert.equal(a.norm, 'dong gia');
  assert.equal(a.norm, b.norm);
  assert.equal(a.norm, c.norm);
  assert.equal(a.display, 'Đồng giá');

  const keyA = normalize.targetKeyFor({ kind: 'keyword', country: 'VN', keywordNorm: a.norm });
  const keyB = normalize.targetKeyFor({ kind: 'keyword', country: 'VN', keywordNorm: b.norm });
  const keyTh = normalize.targetKeyFor({ kind: 'keyword', country: 'TH', keywordNorm: a.norm });
  assert.equal(keyA, keyB);
  assert.notEqual(keyA, keyTh, 'different country is a different target');
  assert.match(keyA, /^[0-9a-f]{64}$/);

  assert.equal(normalize.normalizeKeyword('https://example.com/sale'), null);
  assert.equal(normalize.normalizeKeyword('a'), null);
  assert.equal(normalize.normalizeKeyword('   '), null);
  assert.equal(normalize.isBroadKeyword('kem'), true);
  assert.equal(normalize.isBroadKeyword('kem chong nang'), false);
});

test('page dedupe: name variants merge, page_id is the exact identity', () => {
  const a = normalize.normalizePageName('Shop ABC Official');
  const b = normalize.normalizePageName('shop  abc');
  assert.equal(a.norm, b.norm);

  const byName = normalize.targetKeyFor({
    kind: 'page', country: 'VN', pageId: null, pageNameNorm: a.norm,
  });
  const byName2 = normalize.targetKeyFor({
    kind: 'page', country: 'VN', pageId: null, pageNameNorm: b.norm,
  });
  const byId = normalize.targetKeyFor({
    kind: 'page', country: 'VN', pageId: '123456789', pageNameNorm: a.norm,
  });
  assert.equal(byName, byName2);
  assert.notEqual(byName, byId);
});

test('country: default VN, names map, OTHER/unsupported rejected', () => {
  assert.equal(normalize.normalizeCountry(''), 'VN');
  assert.equal(normalize.normalizeCountry(null), 'VN');
  assert.equal(normalize.normalizeCountry('vn'), 'VN');
  assert.equal(normalize.normalizeCountry('Vietnam'), 'VN');
  assert.equal(normalize.normalizeCountry('Việt Nam'), 'VN');
  assert.equal(normalize.normalizeCountry('TH'), 'TH');
  assert.equal(normalize.normalizeCountry('OTHER'), null);
  assert.equal(normalize.normalizeCountry('US'), null);
});

// ---------------------------------------------------------------------------
// demand extraction: free excluded, keyword+page, cap, aggregate
// ---------------------------------------------------------------------------

test('extract: free/expired/no-telegram excluded, keyword+page kept, dedupe', () => {
  const u1 = uuid(1); const u2 = uuid(2); const u3 = uuid(3);
  const follows = [
    follow(uuid(11), u1, 'keyword', { text: 'Đồng giá', country: 'VN' }),
    follow(uuid(12), u2, 'keyword', { text: 'dong gia', country: 'VN' }),
    follow(uuid(13), u3, 'keyword', { text: 'đồng giá', country: 'VN' }),
    follow(uuid(14), u1, 'page', { page_name: 'Shop ABC', country: 'VN' }),
    follow(uuid(15), u2, 'page', { page_id: '123456789', page_name: 'Brand X' }),
    follow(uuid(16), u1, 'keyword', { text: 'áo mưa', country: 'OTHER' }),
  ];
  const { demands, skipped } = demandSync.extractDemandRows({
    follows,
    telegramUserIds: new Set([u1, u2, u3]),
    plansByUserId: new Map([[u1, 'unlimited'], [u2, 'unlimited'], [u3, 'free']]),
    now: NOW,
  });

  assert.equal(demands.length, 4);
  assert.deepEqual(
    skipped.map((s) => s.reason).sort(),
    ['plan_free', 'unsupported_country'],
  );

  const targets = demandSync.aggregateTargets(demands);
  assert.equal(targets.length, 3, 'two users same keyword share one target');
  const keywordTarget = targets.find((t) => t.keyword_norm === 'dong gia');
  assert.equal(keywordTarget.demand_count, 2);
  assert.equal(keywordTarget.paid_demand_count, 2);
  assert.equal(keywordTarget.plan_tier, 'unlimited');
  assert.equal(keywordTarget.refresh_interval_minutes, 720);
  assert.equal(keywordTarget.priority_class, 'shared');
  assert.equal(keywordTarget.desired_state, 'active');
  assert.equal('next_due_at' in keywordTarget, false, 'sync must not overwrite SLA schedule');

  const pageById = targets.find((t) => t.page_id === '123456789');
  assert.equal(pageById.identity_confidence, 'exact');
  const pageByName = targets.find((t) => t.page_name_norm === 'shop abc');
  assert.equal(pageByName.identity_confidence, 'name_only');
});

test('extract: per-user follow cap keeps oldest five', () => {
  const u1 = uuid(1);
  const follows = Array.from({ length: 7 }, (_, i) => follow(
    uuid(100 + i),
    u1,
    'keyword',
    { text: `keyword number ${i}`, country: 'VN' },
    { created_at: `2026-12-${10 + i}T00:00:00.000Z` },
  ));
  const { demands, skipped } = demandSync.extractDemandRows({
    follows,
    telegramUserIds: new Set([u1]),
    plansByUserId: new Map([[u1, 'unlimited']]),
    now: NOW,
  });
  assert.equal(demands.length, 5);
  assert.equal(skipped.filter((s) => s.reason === 'over_follow_cap').length, 2);
});

// ---------------------------------------------------------------------------
// SLA 12h, priority, backoff
// ---------------------------------------------------------------------------

test('SLA: unlimited refresh is exactly 12 hours, free has none', () => {
  assert.equal(scheduler.UNLIMITED_SLA_MINUTES, 720);
  assert.equal(normalize.refreshIntervalMinutesForPlan('unlimited'), 720);
  assert.equal(normalize.refreshIntervalMinutesForPlan('free'), null);
  const next = scheduler.nextDueAfterSuccess(NOW, 'unlimited');
  assert.equal((next.getTime() - NOW.getTime()) / 3600000, 12);
});

test('priority: demand/overdue/baseline raise score, broad/failures lower it', () => {
  const base = normalize.computePriorityScore({
    plan: 'unlimited', paidDemandCount: 1, hasBaseline: true,
  });
  const shared = normalize.computePriorityScore({
    plan: 'unlimited', paidDemandCount: 10, hasBaseline: true,
  });
  const overdue = normalize.computePriorityScore({
    plan: 'unlimited', paidDemandCount: 1, hasBaseline: true,
    overdueMinutes: 720, refreshIntervalMinutes: 720,
  });
  const fresh = normalize.computePriorityScore({
    plan: 'unlimited', paidDemandCount: 1, hasBaseline: false,
  });
  const broad = normalize.computePriorityScore({
    plan: 'unlimited', paidDemandCount: 1, hasBaseline: true, broad: true,
  });
  const failing = normalize.computePriorityScore({
    plan: 'unlimited', paidDemandCount: 1, hasBaseline: true, consecutiveFailures: 4,
  });
  assert.ok(shared > base, 'more paid demand ranks higher');
  assert.ok(overdue > base, 'overdue target ranks higher');
  assert.ok(fresh > base, 'missing baseline gets a bonus');
  assert.ok(broad < base, 'broad keyword is penalised');
  assert.ok(failing < base, 'repeated failures are penalised');
});

test('backoff: 429 rests longer than network errors, jitter is injectable', () => {
  const noJitter = { jitterRatio: 0 };
  assert.equal(queue.backoffSecondsForAttempt(1, 'rate_limited_429', noJitter), 180);
  assert.equal(queue.backoffSecondsForAttempt(2, 'rate_limited_429', noJitter), 600);
  assert.equal(queue.backoffSecondsForAttempt(3, 'rate_limited_429', noJitter), 1800);
  assert.equal(queue.backoffSecondsForAttempt(9, 'rate_limited_429', noJitter), 1800);
  assert.equal(queue.backoffSecondsForAttempt(1, 'network', noJitter), 60);
  assert.equal(
    queue.backoffSecondsForAttempt(1, 'network', { jitterRatio: 0.5, random: () => 1 }),
    90,
  );
  assert.equal(queue.isRetryableError('rate_limited_429'), true);
  assert.equal(queue.isRetryableError('captcha_or_challenge'), false);
  assert.equal(scheduler.adaptiveIntervalMinutes({ lastAdsNew: 5 }), 540);
  assert.equal(scheduler.adaptiveIntervalMinutes({ emptyStreak: 3 }), 1080);
  assert.equal(scheduler.adaptiveIntervalMinutes({ lastAdsNew: 5, broad: true }), 720);
});

// ---------------------------------------------------------------------------
// queue wrappers + idempotency helpers
// ---------------------------------------------------------------------------

test('queue: claim clamps args, heartbeat/complete map lease results', async () => {
  const client = new MockSupabase();
  client.rpcImpl = (name) => {
    if (name === 'claim_crawl_jobs') return [{ job_id: uuid(50), lease_token: 'tok' }];
    if (name === 'heartbeat_crawl_job') return [];
    if (name === 'complete_crawl_job') return [{ job_id: uuid(50), status: 'queued' }];
    return 0;
  };

  const jobs = await queue.claimJobs(client, { workerId: 'w1', maxJobs: 99, leaseSeconds: 5 });
  assert.equal(jobs.length, 1);
  assert.deepEqual(client.rpcCalls[0].args, {
    p_worker_id: 'w1', p_max_jobs: 10, p_lease_seconds: 30,
  });

  const heartbeat = await queue.heartbeatJob(client, {
    jobId: uuid(50), workerId: 'w1', leaseToken: 'tok',
  });
  assert.equal(heartbeat, null, 'empty RPC result means lease lost');

  await queue.completeJob(client, {
    jobId: uuid(50), workerId: 'w1', leaseToken: 'tok',
    status: 'retry', errorCode: 'rate_limited_429', attempt: 1, random: () => 0,
  });
  const completeArgs = client.rpcCalls.at(-1).args;
  assert.equal(completeArgs.p_retry_after_seconds, 180);

  await assert.rejects(
    () => queue.completeJob(client, { jobId: uuid(50), status: 'bogus' }),
    /invalid status/,
  );
});

test('queue: payload hash and batch idempotency are stable', () => {
  const a = queue.hashPayload({ b: 1, a: [{ d: 4, c: 3 }] });
  const b = queue.hashPayload({ a: [{ c: 3, d: 4 }], b: 1 });
  assert.equal(a, b);
  assert.equal(
    queue.batchIdempotencyKey('job-1', 2, a),
    `job:job-1:batch:2:${a.slice(0, 16)}`,
  );
  const row = queue.buildJobRow({
    id: uuid(60), kind: 'keyword', keyword_norm: 'dong gia', plan_tier: 'unlimited',
    paid_demand_count: 2, refresh_interval_minutes: 720, baseline_ready_at: null,
    next_due_at: '2026-12-25T00:00:00.000Z', created_at: '2026-12-24T00:00:00.000Z',
  }, { now: NOW });
  assert.equal(row.job_type, 'baseline');
  assert.equal(row.status, 'queued');
  assert.match(row.idempotency_key, /^target:.+:due:\d+$/);
});

// ---------------------------------------------------------------------------
// supabase client: headers, rpc path, errors, timeout
// ---------------------------------------------------------------------------

test('supabase client: auth headers, rpc, HTTP error, timeout', async () => {
  const seen = [];
  const client = createSupabaseClient({
    url: 'https://example.supabase.co/',
    serviceRoleKey: 'service-key',
    fetchImpl: async (url, options) => {
      seen.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify([{ id: 1 }]),
      };
    },
  });
  const rows = await client.rpc('claim_crawl_jobs', { p_worker_id: 'w1' });
  assert.deepEqual(rows, [{ id: 1 }]);
  assert.equal(seen[0].url, 'https://example.supabase.co/rest/v1/rpc/claim_crawl_jobs');
  assert.equal(seen[0].options.headers.apikey, 'service-key');
  assert.equal(seen[0].options.headers.Authorization, 'Bearer service-key');

  const failing = createSupabaseClient({
    url: 'https://example.supabase.co',
    serviceRoleKey: 'service-key',
    fetchImpl: async () => ({
      ok: false, status: 500, text: async () => 'boom',
    }),
  });
  await assert.rejects(
    () => failing.getRows('crawl_targets', 'select=id'),
    (err) => err instanceof SupabaseError && err.status === 500,
  );

  const slow = createSupabaseClient({
    url: 'https://example.supabase.co',
    serviceRoleKey: 'service-key',
    timeoutMs: 5,
    fetchImpl: (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  await assert.rejects(() => slow.getRows('crawl_targets', 'select=id'), /timed out/);
});

// ---------------------------------------------------------------------------
// sync end-to-end with mock: upsert, pause missing, baseline preserved
// ---------------------------------------------------------------------------

test('sync: upserts deduped targets/subs, pauses missing demand', async () => {
  const u1 = uuid(1); const u2 = uuid(2); const u3 = uuid(3);
  const u4 = uuid(4); const u5 = uuid(5);
  const client = new MockSupabase({
    alert_follows: [
      follow(uuid(11), u1, 'keyword', { text: 'Đồng giá', country: 'VN' }),
      follow(uuid(12), u2, 'keyword', { text: 'dong gia', country: 'VN' }),
      follow(uuid(13), u3, 'keyword', { text: 'đồng giá', country: 'VN' }),
      follow(uuid(14), u1, 'page', { page_name: 'Shop ABC', country: 'VN' }),
      follow(uuid(15), u4, 'keyword', { text: 'áo mưa', country: 'VN' }),
      follow(uuid(16), u5, 'keyword', { text: 'kem chống nắng', country: 'VN' }),
    ],
    telegram_links: [u1, u2, u3, u4].map((userId) => ({ user_id: userId, status: 'active' })),
    user_profiles: [
      { id: u1, subscription_plan: 'unlimited', subscription_status: 'active', subscription_end: '2027-01-01' },
      { id: u2, subscription_plan: 'business', subscription_status: 'active', subscription_end: '2027-01-01' },
      { id: u3, subscription_plan: 'free', subscription_status: 'active', subscription_end: null },
      { id: u4, subscription_plan: 'unlimited', subscription_status: 'active', subscription_end: '2026-12-01' },
      { id: u5, subscription_plan: 'unlimited', subscription_status: 'active', subscription_end: '2027-01-01' },
    ],
  });

  const first = await demandSync.syncDemand(client, { now: NOW });
  assert.equal(first.demands, 3);
  assert.equal(first.targets, 2);
  assert.equal(first.subscriptionsUpserted, 3);
  assert.equal(first.skippedByReason.plan_free, 2, 'free + expired excluded');
  assert.equal(first.skippedByReason.no_telegram, 1);

  const keywordTarget = client.tables.crawl_targets.find((t) => t.keyword_norm === 'dong gia');
  assert.equal(keywordTarget.demand_count, 2);
  assert.equal(keywordTarget.paid_demand_count, 2);
  assert.equal(keywordTarget.refresh_interval_minutes, 720);
  assert.ok(client.tables.crawl_subscriptions.every((s) => s.status === 'active'));
  assert.ok(client.tables.crawl_subscriptions.every((s) => s.plan_snapshot === 'unlimited'));
  const baselineBefore = client.tables.crawl_subscriptions
    .find((s) => s.source_id === uuid(11)).baseline_at;

  // u2 drops to free, page follow is switched off, f11 created_at moves:
  // baseline must stay put, lost demand must pause/end, empty target pauses.
  client.tables.user_profiles.find((p) => p.id === u2).subscription_plan = 'free';
  client.tables.alert_follows.find((f) => f.id === uuid(14)).is_active = false;
  client.tables.alert_follows.find((f) => f.id === uuid(11)).created_at = '2026-12-24T00:00:00.000Z';

  const second = await demandSync.syncDemand(client, { now: NOW });
  assert.equal(second.demands, 1);
  assert.equal(second.subscriptionsPaused, 1);
  assert.equal(second.subscriptionsEnded, 1);
  assert.equal(second.targetsPaused, 1);

  const subByFollow = new Map(
    client.tables.crawl_subscriptions.map((s) => [s.source_id, s]),
  );
  assert.equal(subByFollow.get(uuid(11)).status, 'active');
  assert.equal(subByFollow.get(uuid(11)).baseline_at, baselineBefore);
  assert.equal(subByFollow.get(uuid(12)).status, 'paused_plan');
  assert.equal(subByFollow.get(uuid(14)).status, 'ended');
  assert.ok(subByFollow.get(uuid(14)).ended_at);

  const pageTarget = client.tables.crawl_targets.find((t) => t.page_name_norm === 'shop abc');
  assert.equal(pageTarget.desired_state, 'paused');
  assert.equal(pageTarget.paid_demand_count, 0);
  assert.equal(keywordTarget.desired_state, 'active');
  assert.equal(keywordTarget.demand_count, 1);
});

// ---------------------------------------------------------------------------
// scheduler: due filtering, REST fallback, RPC order
// ---------------------------------------------------------------------------

test('scheduler: only due paid targets enqueue, next due is +12h', async () => {
  const dueTarget = {
    id: uuid(70), kind: 'keyword', keyword_norm: 'dong gia', country: 'VN',
    desired_state: 'active', plan_tier: 'unlimited', paid_demand_count: 2,
    demand_count: 2, refresh_interval_minutes: 720, baseline_ready_at: null,
    next_due_at: '2026-12-25T02:00:00.000Z', created_at: '2026-12-24T00:00:00.000Z',
    last_ads_new: 0, consecutive_failures: 0,
  };
  const client = new MockSupabase({
    crawl_targets: [
      dueTarget,
      { ...dueTarget, id: uuid(71), next_due_at: '2026-12-25T10:00:00.000Z' },
      { ...dueTarget, id: uuid(72), plan_tier: 'free', paid_demand_count: 0 },
      { ...dueTarget, id: uuid(73), desired_state: 'paused' },
    ],
  });

  assert.equal(scheduler.isTargetDue(dueTarget, NOW), true);
  assert.equal(scheduler.sortDueTargets(client.tables.crawl_targets, NOW).length, 1);

  const enqueued = await scheduler.enqueueDueTargetsRest(client, { now: NOW });
  assert.equal(enqueued, 1);
  assert.equal(client.tables.crawl_jobs.length, 1);
  assert.equal(client.tables.crawl_jobs[0].target_id, uuid(70));
  const updated = client.tables.crawl_targets.find((t) => t.id === uuid(70));
  assert.equal(
    (Date.parse(updated.next_due_at) - NOW.getTime()) / 3600000,
    12,
    'enqueue pushes next due by the 12h SLA',
  );

  // Second run: target no longer due, no duplicate job.
  assert.equal(await scheduler.enqueueDueTargetsRest(client, { now: NOW }), 0);
  assert.equal(client.tables.crawl_jobs.length, 1);
});

test('scheduler: runSchedulerOnce requeues before enqueueing via RPC', async () => {
  const client = new MockSupabase();
  client.rpcImpl = (name) => (name === 'requeue_expired_crawl_jobs' ? 2 : 5);
  const result = await scheduler.runSchedulerOnce(client, { now: NOW });
  assert.deepEqual(result, { requeued: 2, enqueued: 5, mode: 'rpc' });
  assert.deepEqual(
    client.rpcCalls.map((call) => call.name),
    ['requeue_expired_crawl_jobs', 'enqueue_due_crawl_targets'],
  );
});

// ---------------------------------------------------------------------------
// SQL file guard: schema/RPC/RLS present, removed tier absent everywhere
// ---------------------------------------------------------------------------

test('sql: tables, partial unique, RLS, RPCs; no removed-tier copy in part A', () => {
  const root = path.join(__dirname, '..');
  const sql = fs.readFileSync(
    path.join(root, 'sql', '2026-12-25-demand-crawler.sql'),
    'utf8',
  );
  for (const table of [
    'crawl_targets', 'crawl_subscriptions', 'crawl_jobs', 'crawl_workers',
    'crawl_profiles', 'crawl_ingest_batches', 'crawl_events', 'alert_deliveries',
  ]) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${table}\\b`));
    assert.match(sql, new RegExp(`alter table public\\.${table}\\s+enable row level security`));
  }
  for (const fn of [
    'claim_crawl_jobs', 'heartbeat_crawl_job', 'complete_crawl_job',
    'requeue_expired_crawl_jobs', 'enqueue_due_crawl_targets',
  ]) {
    assert.match(sql, new RegExp(`create or replace function public\\.${fn}\\(`));
  }
  assert.match(sql, /for update of j skip locked/i);
  assert.match(sql, /create unique index if not exists crawl_jobs_one_active_per_target_idx/);
  assert.match(sql, /where status in \('queued', 'leased', 'running'\)/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = public/);
  assert.match(sql, /revoke all on table public\.crawl_jobs\s+from public, anon, authenticated/);
  assert.match(sql, /grant execute on function public\.claim_crawl_jobs\(text, integer, integer\)\s+to service_role/);
  assert.match(sql, /lease_token_hash/);
  assert.match(sql, /idempotency_key/);
  assert.match(sql, /checkpoint/);
  assert.doesNotMatch(sql, /\b(drop table|truncate|delete from)\b/i);

  const banned = new RegExp('ult' + 'ra', 'i');
  const partAFiles = [
    'sql/2026-12-25-demand-crawler.sql',
    'lib/normalize.js',
    'lib/supabase.js',
    'lib/queue.js',
    'lib/demand-sync.js',
    'lib/scheduler.js',
    'test/queue-sync.test.js',
  ];
  for (const file of partAFiles) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(content, banned, `${file} must not mention the removed tier`);
  }
});
