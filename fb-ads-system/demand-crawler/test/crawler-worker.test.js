'use strict';

/**
 * Unit tests for the demand crawler worker. No Playwright, no network,
 * no live crawl: node --test test/crawler-worker.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  SLA_HOURS,
  CAPS,
  normalizeJob,
  resolveCaps,
  resolveBatchSize,
  isSlaBreached,
  buildSearchUrl,
  parseGraphQLText,
  extractAdsFromPayload,
  extractAdsFromText,
  dedupeAds,
  filterAdsForJob,
  matchesPageTarget,
  classifyBlock,
} = require('../lib/crawler-extract');
const {
  computeBackoffMs,
  parseRetryAfterMs,
  makeBatchId,
  redactSecrets,
  createWorkerClient,
} = require('../lib/worker-client');
const worker = require('../worker');

function collatedAd(overrides = {}) {
  return {
    ad_archive_id: '1234567890',
    page_id: '555000111',
    page_name: 'Shop ABC',
    start_date: 1766000000,
    end_date: null,
    is_active: true,
    publisher_platform: ['FACEBOOK', 'INSTAGRAM'],
    collation_count: 3,
    snapshot: {
      body: { text: 'Giảm giá 50% hôm nay' },
      title: 'Sale lớn',
      link_description: 'Mua ngay',
      cta_text: 'Shop Now',
      link_url: 'https://shop.example.com/item',
      images: [{ original_image_url: 'https://img.example.com/a.jpg' }],
      videos: [],
    },
    ...overrides,
  };
}

function graphqlPayload(ads) {
  return {
    data: {
      ad_library_main: {
        search_results_connection: {
          edges: ads.map((ad) => ({ node: { collated_results: [ad] } })),
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

test('extract: collated_results are mapped to the stored ad shape', () => {
  const ads = extractAdsFromPayload(graphqlPayload([collatedAd()]));
  assert.equal(ads.length, 1);
  const [ad] = ads;
  assert.equal(ad.ad_archive_id, '1234567890');
  assert.equal(ad.page_id, '555000111');
  assert.equal(ad.page_name, 'Shop ABC');
  assert.equal(ad.text, 'Giảm giá 50% hôm nay');
  assert.equal(ad.headline, 'Sale lớn');
  assert.equal(ad.cta, 'Shop Now');
  assert.equal(ad.link, 'https://shop.example.com/item');
  assert.deepEqual(ad.platforms, ['FACEBOOK', 'INSTAGRAM']);
  assert.equal(ad.is_active, true);
  assert.equal(ad.normalized_text, 'giảm giá 50% hôm nay');
});

test('extract: numeric ids become strings, ads without id are skipped', () => {
  const ads = extractAdsFromPayload(graphqlPayload([
    collatedAd({ ad_archive_id: 987654321, page_id: 111222 }),
    collatedAd({ ad_archive_id: null }),
    { page_name: 'No id at all' },
  ]));
  assert.equal(ads.length, 1);
  assert.equal(ads[0].ad_archive_id, '987654321');
  assert.equal(ads[0].page_id, '111222');
});

test('extract: shape drift still finds collated_results', () => {
  const payload = { data: { something: [{ nested: { collated_results: [collatedAd()] } }] } };
  assert.equal(extractAdsFromPayload(payload).length, 1);
  assert.deepEqual(extractAdsFromPayload(null), []);
  assert.deepEqual(extractAdsFromPayload({ data: {} }), []);
});

test('extract: GraphQL text handles for(;;); prefix and streamed lines', () => {
  const one = JSON.stringify(graphqlPayload([collatedAd()]));
  assert.equal(extractAdsFromText(`for (;;);${one}`).length, 1);

  const two = `${one}\n${JSON.stringify(graphqlPayload([collatedAd({ ad_archive_id: '222' })]))}\n`;
  assert.equal(parseGraphQLText(two).length, 2);
  assert.equal(extractAdsFromText(two).length, 2);
  assert.deepEqual(parseGraphQLText('not json at all'), []);
  assert.deepEqual(parseGraphQLText(''), []);
});

test('extract: dedupe by ad_archive_id across batches', () => {
  const seen = new Set();
  const first = dedupeAds(extractAdsFromPayload(graphqlPayload([collatedAd(), collatedAd()])), seen);
  assert.equal(first.length, 1);
  const second = dedupeAds(
    extractAdsFromPayload(graphqlPayload([collatedAd(), collatedAd({ ad_archive_id: '777' })])),
    seen,
  );
  assert.deepEqual(second.map((a) => a.ad_archive_id), ['777']);
});

test('extract: inactive ads are dropped, unknown activity is kept', () => {
  const job = normalizeJob({ id: 'j1', type: 'keyword', keyword: 'kem', country: 'VN' });
  const ads = extractAdsFromPayload(graphqlPayload([
    collatedAd({ ad_archive_id: '1', is_active: true }),
    collatedAd({ ad_archive_id: '2', is_active: false }),
    collatedAd({ ad_archive_id: '3', is_active: null }),
  ]));
  assert.deepEqual(filterAdsForJob(ads, job).map((a) => a.ad_archive_id), ['1', '3']);
});

// ---------------------------------------------------------------------------
// Jobs, caps, SLA, URLs, page filter
// ---------------------------------------------------------------------------

test('caps: keyword and page hard-cap at 300 ads / 25 scrolls', () => {
  const keywordJob = normalizeJob({ id: 'j1', type: 'keyword', keyword: 'kem', cap: 9999, max_scrolls: 99 });
  assert.deepEqual(
    (({ maxAds, maxScrolls }) => ({ maxAds, maxScrolls }))(resolveCaps(keywordJob)),
    { maxAds: 300, maxScrolls: 25 },
  );
  const pageJob = normalizeJob({ id: 'j2', type: 'page', page_id: '555000111', cap: 5000 });
  assert.equal(resolveCaps(pageJob).maxAds, CAPS.maxAdsPage);
  assert.equal(CAPS.maxAdsKeyword, 300);
  assert.equal(CAPS.maxAdsPage, 300);
  assert.equal(CAPS.maxScrolls, 25);
});

test('caps: a job may ask for less; timeout is clamped', () => {
  const job = normalizeJob({ id: 'j1', type: 'keyword', keyword: 'kem', cap: 40, max_scrolls: 5, timeout_ms: 99999999 });
  const caps = resolveCaps(job);
  assert.equal(caps.maxAds, 40);
  assert.equal(caps.maxScrolls, 5);
  assert.equal(caps.timeoutMs, CAPS.maxJobTimeoutMs);
  assert.equal(resolveCaps(normalizeJob({ id: 'j', type: 'keyword', keyword: 'x' })).timeoutMs, CAPS.defaultJobTimeoutMs);
  // No cap requested at all => full hard caps, not the clamp minimum.
  const defaults = resolveCaps(normalizeJob({ id: 'j', type: 'page', page_name: 'Shop' }));
  assert.equal(defaults.maxAds, 300);
  assert.equal(defaults.maxScrolls, 25);
});

test('caps: batch size clamped to 50-100', () => {
  assert.equal(resolveBatchSize(10), 50);
  assert.equal(resolveBatchSize(50), 50);
  assert.equal(resolveBatchSize(75), 75);
  assert.equal(resolveBatchSize(500), 100);
  assert.equal(resolveBatchSize(undefined), 50);
  assert.equal(resolveBatchSize('nope'), 50);
});

test('job: normalization, aliases and validation', () => {
  const job = normalizeJob({ job_id: 42, kind: 'page', pageName: 'Shop ABC', country: 'vn' });
  assert.equal(job.id, '42');
  assert.equal(job.type, 'page');
  assert.equal(job.page_name, 'Shop ABC');
  assert.equal(job.country, 'VN');
  assert.equal(job.plan, 'unlimited');
  assert.equal(job.slaHours, 12);
  assert.equal(SLA_HOURS, 12);

  assert.throws(() => normalizeJob({ type: 'keyword', keyword: 'x' }), /missing id/);
  assert.throws(() => normalizeJob({ id: '1', type: 'domain', keyword: 'x' }), /unsupported type/);
  assert.throws(() => normalizeJob({ id: '1', type: 'keyword' }), /without keyword/);
  assert.throws(() => normalizeJob({ id: '1', type: 'page' }), /without page_id or page_name/);
  assert.throws(() => normalizeJob({ id: '1', type: 'page', page_id: 'abc' }), /not numeric/);
  // Invalid country falls back instead of crawling a garbage scope.
  assert.equal(normalizeJob({ id: '1', type: 'keyword', keyword: 'x', country: 'Vietnam!' }).country, 'VN');
});

test('sla: 12h deadline from creation or explicit deadline', () => {
  const created = '2026-12-25T00:00:00.000Z';
  const job = normalizeJob({ id: '1', type: 'keyword', keyword: 'x', created_at: created });
  assert.equal(isSlaBreached(job, Date.parse('2026-12-25T11:59:00Z')), false);
  assert.equal(isSlaBreached(job, Date.parse('2026-12-25T12:01:00Z')), true);
  const noDates = normalizeJob({ id: '1', type: 'keyword', keyword: 'x' });
  assert.equal(isSlaBreached(noDates), null);
});

test('url: keyword job searches active ads in the job country', () => {
  const job = normalizeJob({ id: '1', type: 'keyword', keyword: 'kem chống nắng', country: 'TH' });
  const url = new URL(buildSearchUrl(job));
  assert.equal(url.hostname, 'www.facebook.com');
  assert.equal(url.searchParams.get('active_status'), 'active');
  assert.equal(url.searchParams.get('country'), 'TH');
  assert.equal(url.searchParams.get('q'), 'kem chống nắng');
  assert.equal(url.searchParams.get('view_all_page_id'), null);
});

test('url: page job with page_id uses the page view, name job searches the name', () => {
  const byId = new URL(buildSearchUrl(normalizeJob({ id: '1', type: 'page', page_id: '555000111', page_name: 'Shop ABC', country: 'VN' })));
  assert.equal(byId.searchParams.get('view_all_page_id'), '555000111');
  assert.equal(byId.searchParams.get('active_status'), 'active');
  assert.equal(byId.searchParams.get('country'), 'VN');

  const byName = new URL(buildSearchUrl(normalizeJob({ id: '2', type: 'page', page_name: 'Shop ABC', country: 'VN' })));
  assert.equal(byName.searchParams.get('q'), 'Shop ABC');
  assert.equal(byName.searchParams.get('view_all_page_id'), null);
});

test('page filter: page_id matches exactly, ignoring name drift', () => {
  const job = normalizeJob({ id: '1', type: 'page', page_id: '555000111', page_name: 'Old Name' });
  assert.equal(matchesPageTarget({ page_id: '555000111', page_name: 'New Name' }, job), true);
  assert.equal(matchesPageTarget({ page_id: 555000111, page_name: 'Whatever' }, job), true);
  assert.equal(matchesPageTarget({ page_id: '999', page_name: 'Old Name' }, job), false);
  assert.equal(matchesPageTarget({ page_id: null, page_name: 'Old Name' }, job), false);
});

test('page filter: name search keeps only exact normalized page name', () => {
  const job = normalizeJob({ id: '1', type: 'page', page_name: 'Shop  ABC' });
  assert.equal(matchesPageTarget({ page_name: 'shop abc' }, job), true);
  assert.equal(matchesPageTarget({ page_name: ' Shop ABC ' }, job), true);
  assert.equal(matchesPageTarget({ page_name: 'Shop ABC Official' }, job), false);
  assert.equal(matchesPageTarget({ page_name: 'Shop AB' }, job), false);
  assert.equal(matchesPageTarget({ page_name: null }, job), false);

  const keywordJob = normalizeJob({ id: '2', type: 'keyword', keyword: 'shop' });
  assert.equal(matchesPageTarget({ page_name: 'Anyone' }, keywordJob), true);
});

// ---------------------------------------------------------------------------
// Block classification
// ---------------------------------------------------------------------------

test('classify: 429 and rate-limit bodies', () => {
  assert.equal(classifyBlock({ status: 429 }).kind, 'rate_limited');
  assert.equal(classifyBlock({ status: 200, text: '{"error":"Rate limit exceeded"}' }).kind, 'rate_limited');
  assert.equal(classifyBlock({ status: 200, text: 'error code 1675004' }).kind, 'rate_limited');
  assert.equal(classifyBlock({ text: 'You are temporarily blocked' }).kind, 'rate_limited');
  assert.ok(classifyBlock({ status: 429 }).cooldownMs > 0);
});

test('classify: captcha / security check', () => {
  assert.equal(classifyBlock({ text: 'Please complete the security check' }).kind, 'captcha');
  assert.equal(classifyBlock({ text: "Confirm you're human to continue" }).kind, 'captcha');
  assert.equal(classifyBlock({ title: 'Captcha', text: 'enter the code from the image' }).kind, 'captcha');
});

test('classify: login wall and checkpoint', () => {
  assert.equal(classifyBlock({ url: 'https://www.facebook.com/login/?next=/ads/library' }).kind, 'login_wall');
  assert.equal(classifyBlock({ url: 'https://www.facebook.com/checkpoint/123' }).kind, 'login_wall');
  assert.equal(classifyBlock({ text: 'You must log in to continue' }).kind, 'login_wall');
  assert.equal(classifyBlock({ text: 'Log in\nForgot password?' }).kind, 'login_wall');
});

test('classify: normal Ads Library page is not a block', () => {
  assert.equal(classifyBlock({
    status: 200,
    url: 'https://www.facebook.com/ads/library/?q=kem',
    title: 'Ads Library',
    text: 'Log in\nSearch ads\nSee ad details\nActive',
  }), null);
  assert.equal(classifyBlock({}), null);
  assert.equal(classifyBlock({ status: 500, text: 'Internal error' }), null);
});

// ---------------------------------------------------------------------------
// Worker client: idempotency, retry, redaction
// ---------------------------------------------------------------------------

function fakeResponse(status, body, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function makeClient(fetchImpl, sleeps = []) {
  return createWorkerClient({
    baseUrl: 'https://api.internal.example',
    token: 'test-worker-token-123',
    workerId: 'worker-1',
    fetchImpl,
    sleepImpl: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
    maxRetries: 3,
    backoffBaseMs: 1000,
    backoffCapMs: 30000,
  });
}

test('client: claim unwraps job, sends auth + SLA, null when empty', async () => {
  const calls = [];
  const client = makeClient(async (url, opts) => {
    calls.push({ url, opts });
    return fakeResponse(200, { job: { id: 'job-1', type: 'keyword', keyword: 'kem' } });
  });
  const job = await client.claim('profile-1');
  assert.equal(job.id, 'job-1');
  assert.match(calls[0].url, /\/internal\/demand\/claim$/);
  assert.equal(calls[0].opts.headers.authorization, 'Bearer test-worker-token-123');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.profile_id, 'profile-1');
  assert.equal(body.sla_hours, 12);

  const empty = makeClient(async () => fakeResponse(204));
  assert.equal(await empty.claim('profile-1'), null);
  const emptyJson = makeClient(async () => fakeResponse(200, { job: null }));
  assert.equal(await emptyJson.claim('profile-1'), null);
});

test('client: batch id is deterministic per job+seq+ads', () => {
  const ads = [{ ad_archive_id: '1' }, { ad_archive_id: '2' }];
  assert.equal(makeBatchId('job-1', 0, ads), makeBatchId('job-1', 0, ads));
  assert.notEqual(makeBatchId('job-1', 0, ads), makeBatchId('job-1', 1, ads));
  assert.notEqual(makeBatchId('job-1', 0, ads), makeBatchId('job-2', 0, ads));
  assert.notEqual(makeBatchId('job-1', 0, ads), makeBatchId('job-1', 0, [{ ad_archive_id: '3' }]));
});

test('client: batch retry reuses the same Idempotency-Key', async () => {
  const calls = [];
  let attempt = 0;
  const client = makeClient(async (url, opts) => {
    calls.push({ url, opts });
    attempt += 1;
    if (attempt < 3) return fakeResponse(500, { error: 'boom' });
    return fakeResponse(200, { accepted: 2 });
  });
  const ads = [{ ad_archive_id: '1' }, { ad_archive_id: '2' }];
  const { batchId } = await client.sendBatch('job-1', 'profile-1', 0, ads);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.opts.headers['idempotency-key'], batchId);
    assert.equal(JSON.parse(call.opts.body).batch_id, batchId);
    assert.match(call.url, /\/jobs\/job-1\/batches$/);
  }
  assert.equal(batchId, makeBatchId('job-1', 0, ads));
});

test('client: Retry-After is honoured on 429', async () => {
  const sleeps = [];
  let attempt = 0;
  const client = makeClient(async () => {
    attempt += 1;
    if (attempt === 1) return fakeResponse(429, { error: 'slow down' }, { 'retry-after': '7' });
    return fakeResponse(200, { ok: true });
  }, sleeps);
  await client.heartbeat('job-1', 'profile-1', { collected: 10 });
  assert.deepEqual(sleeps, [7000]);
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('9999'), 60000);
  assert.equal(parseRetryAfterMs(null), null);
});

test('client: backoff grows with jitter and respects the cap', () => {
  assert.equal(computeBackoffMs(0, { baseMs: 1000, capMs: 30000, random: () => 0.5 }), 500);
  assert.equal(computeBackoffMs(1, { baseMs: 1000, capMs: 30000, random: () => 0.5 }), 1000);
  assert.equal(computeBackoffMs(10, { baseMs: 1000, capMs: 30000, random: () => 0.5 }), 15000);
  assert.equal(computeBackoffMs(0, { baseMs: 1000, random: () => 0 }), 0);
});

test('client: non-retryable 4xx fails fast, network errors retry', async () => {
  let calls = 0;
  const badRequest = makeClient(async () => { calls += 1; return fakeResponse(400, { error: 'bad batch' }); });
  await assert.rejects(() => badRequest.sendBatch('job-1', 'profile-1', 0, [{ ad_archive_id: '1' }]), /HTTP 400/);
  assert.equal(calls, 1);

  let netCalls = 0;
  const flaky = makeClient(async () => {
    netCalls += 1;
    if (netCalls === 1) throw new Error('ECONNRESET');
    return fakeResponse(200, { ok: true });
  });
  await flaky.complete('job-1', 'profile-1', { status: 'completed', stats: { sent: 3 } });
  assert.equal(netCalls, 2);
});

test('client: claim is not auto-retried (lost response must not double-claim)', async () => {
  let calls = 0;
  const client = makeClient(async () => { calls += 1; return fakeResponse(500, { error: 'boom' }); });
  await assert.rejects(() => client.claim('profile-1'), /HTTP 500/);
  assert.equal(calls, 1);
});

test('client: token never leaks into errors', async () => {
  const client = makeClient(async () => fakeResponse(401, { error: 'bad token test-worker-token-123' }));
  await assert.rejects(
    () => client.heartbeat('job-1', 'profile-1', {}),
    (err) => {
      assert.ok(!err.message.includes('test-worker-token-123'));
      assert.match(err.message, /\[redacted\]/);
      return true;
    },
  );
  assert.equal(
    redactSecrets('proxy http://user:p4ss@host:8080 and Bearer abc.def', []),
    'proxy http://[redacted]@host:8080 and Bearer [redacted]',
  );
});

test('client: config validation', () => {
  assert.throws(() => createWorkerClient({ token: 'x', workerId: 'w' }), /DEMAND_API_URL/);
  assert.throws(() => createWorkerClient({ baseUrl: 'not a url', token: 'x', workerId: 'w' }), /not a valid URL/);
  assert.throws(() => createWorkerClient({ baseUrl: 'https://x.example', workerId: 'w' }), /DEMAND_WORKER_TOKEN/);
});

// ---------------------------------------------------------------------------
// Worker config, profiles/proxies, circuit breaker state
// ---------------------------------------------------------------------------

test('config: 1-2 profiles, extra dirs ignored, proxies aligned by index', () => {
  const config = worker.parseConfig({
    DEMAND_API_URL: 'https://api.internal.example',
    DEMAND_WORKER_TOKEN: 'secret-token-value',
    DEMAND_PROFILE_DIRS: JSON.stringify(['/srv/p1', '/srv/p2', '/srv/p3']),
    DEMAND_PROXIES: JSON.stringify([
      'http://user1:p%40ss@proxy1.example:8080',
      { server: 'http://proxy2.example:3128', username: 'user2', password: 'pw2' },
    ]),
    DEMAND_BATCH_SIZE: '500',
  }, '/base');
  assert.equal(config.profiles.length, 2);
  assert.equal(config.ignoredProfileDirs, 1);
  assert.equal(config.batchSize, 100);
  assert.deepEqual(config.profiles[0].proxy, {
    server: 'http://proxy1.example:8080', username: 'user1', password: 'p@ss',
  });
  assert.equal(config.profiles[1].proxy.server, 'http://proxy2.example:3128');
  assert.deepEqual(worker.validateConfig(config), []);

  const summary = JSON.stringify(worker.configSummary(config));
  assert.ok(!summary.includes('secret-token-value'));
  assert.ok(!summary.includes('p@ss'));
  assert.ok(!summary.includes('pw2'));
  assert.ok(summary.includes('proxy1.example:8080'));
});

test('config: list-form env, defaults, and validation problems', () => {
  const config = worker.parseConfig({
    DEMAND_PROFILE_DIRS: 'profiles/a, profiles/b',
    DEMAND_PROXIES: 'http://h1.example:8080;http://user:pw@h2.example:8080',
  }, '/base');
  assert.equal(config.profiles.length, 2);
  assert.equal(config.profiles[0].dir, path.join('/base', 'profiles/a'));
  assert.equal(config.profiles[0].id, 'profile-1');
  assert.equal(config.profiles[1].proxy.username, 'user');
  assert.equal(worker.redactProxy(config.profiles[1].proxy), 'http://h2.example:8080');
  assert.equal(worker.redactProxy(null), 'none');
  assert.equal(worker.parseProxy('not a url'), null);
  assert.equal(worker.parseProxy(''), null);

  const problems = worker.validateConfig(worker.parseConfig({}, '/base'));
  assert.ok(problems.some((p) => p.includes('DEMAND_API_URL')));
  assert.ok(problems.some((p) => p.includes('DEMAND_WORKER_TOKEN')));
  const defaults = worker.parseConfig({}, '/base');
  assert.equal(defaults.profiles.length, 1);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.slaHours, 12);
});

test('circuit breaker: cooldown escalates, persists, and resets on success', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demand-worker-test-'));
  const stateFile = path.join(dir, 'state.json');
  try {
    let state = worker.createEmptyState();
    const now = 1_000_000;
    const noJitter = () => 0;

    const first = worker.applyBlock(state, 'profile-1', 'rate_limited', now, noJitter);
    state = first.state;
    assert.equal(first.profile.consecutiveBlocks, 1);
    assert.equal(first.profile.cooldownUntil, now + 15 * 60 * 1000);
    assert.equal(worker.isCoolingDown(state, 'profile-1', now + 1000), true);
    assert.equal(worker.isCoolingDown(state, 'profile-2', now + 1000), false);

    const second = worker.applyBlock(state, 'profile-1', 'rate_limited', now, noJitter);
    state = second.state;
    assert.equal(second.profile.consecutiveBlocks, 2);
    assert.equal(second.profile.cooldownUntil, now + 30 * 60 * 1000);

    // Captcha base cooldown is longer; escalation is capped.
    let capped = state;
    for (let i = 0; i < 10; i++) {
      capped = worker.applyBlock(capped, 'profile-1', 'captcha', now, noJitter).state;
    }
    assert.ok(worker.profileState(capped, 'profile-1').cooldownUntil <= now + worker.MAX_COOLDOWN_MS);

    // Persist + reload round-trip (survives a worker restart).
    worker.saveState(stateFile, state);
    const loaded = worker.loadState(stateFile);
    assert.equal(worker.profileState(loaded, 'profile-1').consecutiveBlocks, 2);
    assert.equal(worker.isCoolingDown(loaded, 'profile-1', now + 1000), true);

    // A clean job resets the breaker; a blocked one does not.
    const afterSuccess = worker.applyJobOutcome(loaded, 'profile-1', { blocked: false }, now);
    assert.equal(worker.profileState(afterSuccess, 'profile-1').consecutiveBlocks, 0);
    assert.equal(worker.isCoolingDown(afterSuccess, 'profile-1', now), false);
    const afterBlock = worker.applyJobOutcome(loaded, 'profile-1', { blocked: true }, now);
    assert.equal(worker.profileState(afterBlock, 'profile-1').consecutiveBlocks, 2);

    // Corrupt/missing state file starts clean instead of crashing.
    fs.writeFileSync(stateFile, '{broken');
    assert.deepEqual(worker.loadState(stateFile), worker.createEmptyState());
    assert.deepEqual(worker.loadState(path.join(dir, 'missing.json')), worker.createEmptyState());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker module loads without Playwright installed', () => {
  // Reaching this test at all proves the lazy require: importing worker.js
  // above did not load playwright. launchProfile is the only loader.
  assert.equal(typeof worker.launchProfile, 'function');
  assert.equal(typeof worker.createWorker, 'function');
  assert.equal(typeof worker.runJob, 'function');
});

test('client: lease_token is echoed on heartbeat, batches and complete', async () => {
  const bodies = [];
  const client = makeClient(async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return fakeResponse(200, { ok: true });
  });
  await client.heartbeat('job-1', 'profile-1', { collected: 5 }, 'lease-abc');
  await client.sendBatch('job-1', 'profile-1', 0, [{ ad_archive_id: '1' }], 'lease-abc');
  await client.complete('job-1', 'profile-1', {
    status: 'blocked', errorCode: 'rate_limited', leaseToken: 'lease-abc',
    retryAfterSeconds: 900, stats: { collected: 5, sent: 5 },
  });
  assert.deepEqual(bodies.map((b) => b.lease_token), ['lease-abc', 'lease-abc', 'lease-abc']);
  assert.equal(bodies[2].retry_after_seconds, 900);
  assert.equal(bodies[2].stats.ads_seen, 5);
  assert.equal(bodies[2].stats.ads_sent, 5);
  assert.equal(bodies[2].checkpoint.collected, 5);

  const job = normalizeJob({ id: 'job-1', type: 'keyword', keyword: 'kem', lease_token: 'lease-abc', attempt: 2 });
  assert.equal(job.leaseToken, 'lease-abc');
  assert.equal(job.attempt, 2);
});

test('config: env aliases from the shared .env.example', () => {
  const config = worker.parseConfig({
    DEMAND_WORKER_NAME: 'crawler-1',
    DEMAND_PROXY_LIST: 'http://h1.example:8080',
    DEMAND_POLL_MS: '20000',
    DEMAND_HEADLESS: '1',
  }, '/base');
  assert.equal(config.workerId, 'crawler-1');
  assert.equal(config.profiles[0].proxy.server, 'http://h1.example:8080');
  assert.equal(config.pollIntervalMs, 20000);
  assert.equal(config.headless, true);
  assert.equal(worker.parseConfig({ DEMAND_HEADLESS: '0' }, '/base').headless, false);
});
