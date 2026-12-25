'use strict';
/**
 * scan-service.js — Nghiệp vụ bộ quét dùng chung cho routes (Quét ngay) và
 * worker sau FULL. Một engine, một sổ chống trùng, không nhân đôi logic.
 * Contract: CONTRACT.md (2026-12-14) + DEVIATIONS.md.
 *
 * SEMANTICS BASELINE / CHỐNG TRÙNG:
 *  - Run đầu của một criteria_version là baseline: mọi kết quả state=baseline,
 *    mốc duplicate (reference_duplicate) = duplicate hiện tại, KHÔNG Telegram.
 *    baseline_version (API) luôn bằng criteria_version; cột nội bộ
 *    baseline_done_version cho biết baseline đã chạy chưa (DEVIATIONS §2).
 *    Sửa criteria khác nội dung chuẩn hóa => cả hai version +1, run kế baseline mới.
 *  - Manual sau baseline: sản phẩm chưa thấy là new nhưng ghi sổ ngay (đã thấy
 *    trong tool) nên Telegram không báo lại; sản phẩm cũ vượt +50% và +>=2 là
 *    renotified và mốc dời lên duplicate hiện tại.
 *  - Scheduled có Telegram: chỉ new + renotified vào digest; chỉ khi GỬI ĐƯỢC
 *    mới ghi/dời mốc cho chúng (lỗi/hết quota/không link => FULL sau thử lại).
 *  - Scheduled không Telegram: vẫn có run lịch sử, ghi sổ như đã thấy (DEVIATIONS §4).
 *  - Mốc renotify = baseline/đã thấy tay/lần báo gần nhất (DEVIATIONS §1).
 */
const {
  SCAN_COUNTRIES, SCAN_INDUSTRIES, KEYWORD_MODES, SCAN_STATUSES, SCAN_DESTINATIONS,
  SCAN_MEDIA_TYPES, SCAN_SPEND_TIERS, SCAN_SIGNALS, SCAN_SIGNAL_MODES,
  SCAN_SORT_FIELDS, SCAN_SORT_ORDERS, MAX_PAGE_DOMAIN_ITEMS,
  LANDING_CACHE_TTL_MS, limitsForPlan, publicLimits, quotaDate, ScanError,
  DEFAULT_MIN_DUPLICATE, DUPLICATE_SEMANTICS, NEAR_PHRASE_SLOP, SCAN_CANDIDATE_CAP,
} = require('./scan-config');
const { validateCriteria, validateName, assertKnownKeys } = require('./scan-criteria');
const { shouldRenotify } = require('./scan-text');
const { planFromProfile } = require('./scan-store');
const { urlHash } = require('./landing-checker');

const SET_BODY_KEYS = ['name', 'criteria', 'telegram_enabled', 'is_active'];

const SET_FIELDS = ['id', 'name', 'criteria', 'criteria_version', 'telegram_enabled',
  'is_active', 'baseline_version', 'created_at', 'updated_at', 'last_run_at', 'last_run_status'];
const RUN_FIELDS = ['id', 'scan_set_id', 'trigger', 'status', 'criteria_version',
  'criteria_snapshot', 'data_analyzed_at', 'data_last_seen_max', 'candidate_count',
  'result_count', 'new_count', 'renotified_count', 'truncated', 'error',
  'started_at', 'finished_at'];
function pick(row, fields) {
  return Object.fromEntries(fields.map((f) => [f, row[f] === undefined ? null : row[f]]));
}
function publicSet(row) { return row ? pick(row, SET_FIELDS) : null; }
function publicRun(row, results, diagnostics) {
  if (!row) return null;
  const rest = pick(row, RUN_FIELDS);
  // data_as_of = last_seen mới nhất trong kho lúc chạy (không cần migration).
  rest.data_as_of = row.data_last_seen_max || null;
  if (diagnostics !== undefined) rest.diagnostics = diagnostics;
  return results === undefined ? rest : { ...rest, results };
}
function withTimeout(promise, ms, label) {
  let timer;
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  return Promise.race([
    guarded,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(
        new Error(`scan ${label} timeout`), { code: 'SCAN_OP_TIMEOUT' })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function createScanService({ store, engine, landingChecker = null, nowFn = Date.now, log = console }) {
  const landingInFlight = new Set();

  async function getPlan(userId) {
    return planFromProfile(await store.getProfile(userId), nowFn());
  }

  async function meta(userId) {
    const plan = await getPlan(userId);
    return {
      plan,
      limits: publicLimits(plan),
      enums: {
        countries: SCAN_COUNTRIES, industries: SCAN_INDUSTRIES,
        keyword_modes: KEYWORD_MODES, statuses: SCAN_STATUSES, destinations: SCAN_DESTINATIONS,
        media_types: SCAN_MEDIA_TYPES, spend_tiers: SCAN_SPEND_TIERS,
        signals: SCAN_SIGNALS, signal_modes: SCAN_SIGNAL_MODES,
        sort_fields: SCAN_SORT_FIELDS, sort_orders: SCAN_SORT_ORDERS,
      },
      // Field nang cao vang mat = trung tinh. Spend/reach/score la uoc tinh
      // cua tool; active/last_seen chi la lan cuoi kho thay ad.
      // Mặc định bộ mới + ngữ nghĩa nhãn (24/12/2026): duplicate = số bản
      // sao cùng Page + creative; 1 = không yêu cầu nhân bản. Bộ cũ giữ
      // nguyên min_duplicate đã lưu.
      defaults: {
        min_duplicate: DEFAULT_MIN_DUPLICATE, status: 'active', destination: 'all',
        keyword_mode: 'any', physical_only: true,
      },
      duplicate_semantics: {
        field: 'min_duplicate', meaning: DUPLICATE_SEMANTICS,
        label: 'Số bản sao cùng Page + creative',
        note: 'Đếm lại trong kho lúc quét; 1 = không yêu cầu nhân bản. Bộ đã tạo trước đây giữ nguyên ngưỡng đã lưu.',
      },
      keyword_match: {
        exact_phrase_first: true, near_phrase_slop: NEAR_PHRASE_SLOP,
        near_fallback_when_zero: true, same_field_only: true, accent_insensitive: true,
        or_partial_tokens: false,
      },
      candidate_cap: SCAN_CANDIDATE_CAP,
      advanced_filters: {
        defaults: { media_type: 'all', signal_mode: 'any', sort_by: 'duplicates', sort_order: 'desc' },
        ranges: {
          duplicate: { min: 1, max: 1000 }, last_seen_age_days: { min: 0, max: 45 },
          ad_age_days: { min: 0, max: 3650 }, run_days: { min: 1, max: 365 },
          page_domain_items: { max: MAX_PAGE_DOMAIN_ITEMS },
        },
        post_filter_fields: ['media_type', 'destination', 'page_ads_min', 'page_ads_max', 'domain_ads_min', 'domain_ads_max'],
      },
      data: await engine.getDataMarks(),
    };
  }

  async function quota(userId) {
    const plan = await getPlan(userId);
    const date = quotaDate(nowFn());
    return { plan, limits: publicLimits(plan), usage: await store.usage(userId, date), date };
  }

  async function assertTelegram(userId, plan, limits, requested) {
    if (requested !== true) return;
    if (!limits.telegram_enabled) {
      throw new ScanError(403, 'UPGRADE_REQUIRED',
        'Thông báo Telegram chỉ dành cho gói Unlimited và Ultra.', { plan });
    }
    const link = await store.getTelegramLink(userId);
    if (!link || link.status !== 'active') {
      throw new ScanError(409, 'TELEGRAM_NOT_CONNECTED',
        'Chưa kết nối Telegram. Kết nối Telegram trước khi bật thông báo cho bộ quét.');
    }
  }

  function boolField(body, field, dflt) {
    if (body[field] === undefined) return dflt;
    if (typeof body[field] !== 'boolean') {
      throw new ScanError(400, 'VALIDATION_ERROR', 'Dữ liệu không hợp lệ.', { fields: { [field]: 'phải là boolean' } });
    }
    return body[field];
  }

  async function createSet(userId, body) {
    assertKnownKeys(body || {}, SET_BODY_KEYS, 'body');
    const plan = await getPlan(userId);
    const limits = limitsForPlan(plan);
    await assertTelegram(userId, plan, limits, body.telegram_enabled);
    const row = await store.createSet({
      user_id: userId,
      name: validateName(body.name),
      criteria: validateCriteria(body.criteria, limits),
      telegram_enabled: boolField(body, 'telegram_enabled', false),
      is_active: boolField(body, 'is_active', true),
      set_limit: limits.sets,
    });
    return { set: publicSet(row) };
  }

  async function requireSet(userId, id) {
    const row = await store.getSet(userId, id);
    if (!row) throw new ScanError(404, 'SCAN_SET_NOT_FOUND', 'Không tìm thấy bộ quét.');
    return row;
  }

  async function updateSet(userId, id, body) {
    assertKnownKeys(body || {}, SET_BODY_KEYS, 'body');
    if (!SET_BODY_KEYS.some((k) => body[k] !== undefined)) {
      throw new ScanError(400, 'VALIDATION_ERROR', 'Cần ít nhất một field để sửa.',
        { fields: { body: 'ít nhất một trong name, criteria, telegram_enabled, is_active' } });
    }
    const existing = await requireSet(userId, id);
    const plan = await getPlan(userId);
    const limits = limitsForPlan(plan);
    await assertTelegram(userId, plan, limits, body.telegram_enabled);
    const row = await store.updateSet({
      user_id: userId, id,
      name: body.name !== undefined ? validateName(body.name) : existing.name,
      criteria: body.criteria !== undefined ? validateCriteria(body.criteria, limits) : existing.criteria,
      telegram_enabled: boolField(body, 'telegram_enabled', existing.telegram_enabled),
      is_active: boolField(body, 'is_active', existing.is_active),
    });
    return { set: publicSet(row) };
  }

  // --- Landing cache (Supabase scan_landing_checks, TTL 24h) ---
  async function applyLandingCache(items) {
    const landing = items.filter((i) => i.destination === 'landing' && i.landing_url);
    if (!landing.length) return [];
    let rows = [];
    try { rows = await store.getLandingChecks(landing.map((i) => urlHash(i.landing_url))); } catch { rows = []; }
    const byHash = new Map(rows.map((r) => [r.url_hash, r]));
    const misses = [];
    for (const item of landing) {
      const row = byHash.get(urlHash(item.landing_url));
      if (row && Date.parse(row.expires_at) > nowFn()) item.landing_status = row.status;
      else misses.push(item);
    }
    return misses;
  }

  async function saveLanding(url, result) {
    const now = nowFn();
    await store.putLandingCheck({
      url_hash: urlHash(url), url, status: result.status,
      http_status: result.http_status, final_url: result.final_url || null,
      checked_at: new Date(now).toISOString(),
      expires_at: new Date(now + LANDING_CACHE_TTL_MS).toISOString(),
    }).catch(() => {});
  }

  function kickBackgroundLanding(items) {
    if (!landingChecker) return;
    const urls = [...new Set(items.map((i) => i.landing_url).filter(Boolean))]
      .filter((u) => !landingInFlight.has(u)).slice(0, 20);
    if (!urls.length) return;
    urls.forEach((u) => landingInFlight.add(u));
    landingChecker.checkMany(urls, 3)
      .then(async (map) => { for (const [u, r] of map) await saveLanding(u, r); })
      .catch((e) => log.warn && log.warn('[Scan] Landing check nền lỗi:', e && e.message))
      .finally(() => urls.forEach((u) => landingInFlight.delete(u)));
  }

  /**
   * Engine + trạng thái + (scheduled) notify + finish nguyên tử.
   * delivery: 'manual' | 'telegram' | 'none' (scheduled không Telegram).
   * notifyHandler(notifyItems, items, marks) -> { sent }
   */
  async function performRunInner({ set, run, trigger, limits, marks, persist = true, delivery, notifyHandler = null }) {
    const deliver = delivery || (trigger === 'manual' ? 'manual' : 'telegram');
    const criteria = validateCriteria(set.criteria, null);
    const dataMarks = marks || await engine.getDataMarks();
    let outcome;
    try {
      outcome = await engine.run(criteria, { resultLimit: limits.results_per_run, marks: dataMarks });
    } catch (raw) {
      const e = raw instanceof ScanError ? raw
        : new ScanError(503, 'SCAN_ENGINE_UNAVAILABLE', 'Dữ liệu quét đang lỗi, thử lại sau.');
      if (!(raw instanceof ScanError)) log.warn && log.warn('[Scan] Engine lỗi không lường:', String((raw && raw.message) || raw).slice(0, 200));
      if (persist && run) {
        run.__scanFinishAttempted = true;
        await store.finishRun({
          run_id: run.id, status: 'failed', candidate_count: 0, result_count: 0,
          new_count: 0, renotified_count: 0, truncated: false,
          error: { code: e.code, message: e.message },
          data_analyzed_at: dataMarks.analyzed_at, data_last_seen_max: dataMarks.last_seen_max,
          results: [], states: [], baseline_done_version: null,
        }).catch(() => {});
        e.details = { ...(e.details || {}), run_id: run.id };
      }
      throw e;
    }

    const nowIso = new Date(nowFn()).toISOString();
    const items = outcome.results;
    const cacheMisses = await applyLandingCache(items);
    if (trigger === 'manual') kickBackgroundLanding(cacheMisses);

    const priorRows = await store.getStates(set.id, set.criteria_version);
    const prior = new Map(priorRows.map((r) => [r.product_key, r]));
    const isBaseline = set.baseline_done_version !== set.criteria_version;

    for (const item of items) {
      const p = prior.get(item.product_key);
      item.first_seen_at = (p && p.first_seen_at) || nowIso;
      item.last_notified_at = (p && p.last_notified_at) || null;
      item.previous_duplicate_count = p ? p.reference_duplicate : null;
      if (isBaseline) item.state = 'baseline';
      else if (!p) item.state = 'new';
      else if (shouldRenotify(p.reference_duplicate, item.duplicate_count)) item.state = 'renotified';
      else item.state = 'seen';
    }

    const notifyItems = deliver === 'telegram' && !isBaseline
      ? items.filter((i) => i.state === 'new' || i.state === 'renotified') : [];

    if (deliver === 'telegram' && landingChecker && notifyItems.length) {
      const need = notifyItems.filter((i) => i.destination === 'landing' && i.landing_url && i.landing_status === 'not_checked').slice(0, 20);
      if (need.length) {
        const map = await withTimeout(landingChecker.checkMany(need.map((i) => i.landing_url), 3), 20000, 'landing')
          .catch(() => new Map());
        for (const item of need) {
          const r = map.get(item.landing_url);
          if (r) { item.landing_status = r.status; if (persist) await saveLanding(item.landing_url, r); }
        }
      }
    }

    let sent = false;
    if (notifyItems.length && notifyHandler) {
      const res = await withTimeout(notifyHandler(notifyItems, items, dataMarks), 20000, 'notify')
        .catch((e) => { log.warn && log.warn('[Scan] Notify lỗi/timeout:', String((e && e.message) || e).slice(0, 160)); return { sent: false }; });
      sent = !!(res && res.sent);
      if (sent) for (const i of notifyItems) i.last_notified_at = nowIso;
    }
    const recordAsSeen = deliver !== 'telegram'; // manual + scheduled không Telegram

    const states = [];
    for (const item of items) {
      const p = prior.get(item.product_key);
      const base = {
        product_key: item.product_key, ad_archive_id: item.ad_archive_id,
        duplicate_group_key: item.duplicate_group_key,
        first_seen_at: item.first_seen_at, last_matched_at: nowIso,
        last_duplicate: item.duplicate_count,
      };
      if (item.state === 'baseline' || (item.state === 'new' && recordAsSeen)) {
        states.push({ ...base, baseline_duplicate: item.duplicate_count, reference_duplicate: item.duplicate_count, last_notified_at: null, last_notified_duplicate: null });
      } else if (item.state === 'new') {
        if (sent) states.push({ ...base, baseline_duplicate: item.duplicate_count, reference_duplicate: item.duplicate_count, last_notified_at: nowIso, last_notified_duplicate: item.duplicate_count });
      } else if (item.state === 'renotified' && recordAsSeen) {
        states.push({ ...base, baseline_duplicate: p.baseline_duplicate, reference_duplicate: item.duplicate_count, last_notified_at: p.last_notified_at, last_notified_duplicate: p.last_notified_duplicate });
      } else if (item.state === 'renotified' && sent) {
        states.push({ ...base, baseline_duplicate: p.baseline_duplicate, reference_duplicate: item.duplicate_count, last_notified_at: nowIso, last_notified_duplicate: item.duplicate_count });
      } else {
        states.push({ ...base, baseline_duplicate: p.baseline_duplicate, reference_duplicate: p.reference_duplicate, last_notified_at: p.last_notified_at, last_notified_duplicate: p.last_notified_duplicate });
      }
    }

    const diagnostics = {
      ...(outcome.diagnostics || {}),
      candidate_count: outcome.candidate_count,
      es_total: outcome.es_total == null ? null : outcome.es_total,
      verified_count: outcome.verified_count == null ? items.length : outcome.verified_count,
      truncated: outcome.truncated,
      // Phân biệt rõ: result_count = số hiển thị lượt này; new/renotified/
      // baseline/seen là phân loại chống trùng, không phải tổng kết quả.
      result_count: items.length,
      new_count: items.filter((i) => i.state === 'new').length,
      renotified_count: items.filter((i) => i.state === 'renotified').length,
      baseline_count: items.filter((i) => i.state === 'baseline').length,
      seen_count: items.filter((i) => i.state === 'seen').length,
      is_baseline: isBaseline,
    };
    const summary = {
      candidate_count: outcome.candidate_count, result_count: items.length,
      new_count: diagnostics.new_count,
      renotified_count: diagnostics.renotified_count,
      baseline_count: diagnostics.baseline_count,
      seen_count: diagnostics.seen_count,
      truncated: outcome.truncated, is_baseline: isBaseline,
      diagnostics,
      notify_items: notifyItems, sent, items, marks: outcome.marks || dataMarks,
    };
    if (!persist) return summary;

    run.__scanFinishAttempted = true;
    summary.run = await store.finishRun({
      run_id: run.id, status: 'succeeded',
      candidate_count: summary.candidate_count, result_count: summary.result_count,
      new_count: summary.new_count, renotified_count: summary.renotified_count,
      truncated: summary.truncated, error: null,
      data_analyzed_at: (outcome.marks || dataMarks).analyzed_at,
      data_last_seen_max: (outcome.marks || dataMarks).last_seen_max,
      results: items, states,
      baseline_done_version: isBaseline ? set.criteria_version : null,
    });
    return summary;
  }

  /**
   * Bọc performRunInner: BẤT KỲ lỗi nào sau khi run đã tạo (engine, đọc sổ,
   * landing, notify, lưu kết quả) đều chốt run=failed thay vì kẹt running
   * (trước đây chỉ lỗi engine mới cleanup; lỗi storage làm run treo và
   * idempotency replay trả 202 mãi). Không ghi đè nếu finish đã được thử
   * (response có thể mất sau khi DB đã commit).
   */
  async function performRun(args) {
    try {
      return await performRunInner(args);
    } catch (raw) {
      const e = raw instanceof ScanError ? raw
        : new ScanError(500, 'INTERNAL_ERROR', 'Lần quét gặp lỗi hệ thống, thử lại sau.');
      if (!(raw instanceof ScanError)) {
        log.warn && log.warn('[Scan] performRun lỗi:', String((raw && raw.message) || raw).slice(0, 200));
      }
      const { run, persist = true, marks } = args || {};
      if (persist && run && !run.__scanFinishAttempted) {
        run.__scanFinishAttempted = true;
        await withTimeout(store.finishRun({
          run_id: run.id, status: 'failed', candidate_count: 0, result_count: 0,
          new_count: 0, renotified_count: 0, truncated: false,
          error: { code: e.code, message: e.message },
          data_analyzed_at: marks ? marks.analyzed_at : null,
          data_last_seen_max: marks ? marks.last_seen_max : null,
          results: [], states: [], baseline_done_version: null,
        }), 15000, 'finish_failed').catch(() => {});
      }
      if (run) e.details = { ...(e.details || {}), run_id: run.id };
      throw e;
    }
  }

  /** Trả { httpStatus, data:{run} } — 201 mới / 200 replay đã xong / 202 đang chạy. */
  async function runManual(userId, setId, body) {
    assertKnownKeys(body || {}, ['idempotency_key'], 'body');
    const key = body && body.idempotency_key;
    if (typeof key !== 'string' || key.trim().length < 8 || key.trim().length > 128) {
      throw new ScanError(400, 'VALIDATION_ERROR', 'idempotency_key phải là chuỗi 8–128 ký tự.',
        { fields: { idempotency_key: 'chuỗi 8–128 ký tự' } });
    }
    const set = await requireSet(userId, setId); // is_active=false vẫn Quét ngay được
    const plan = await getPlan(userId);
    const limits = limitsForPlan(plan);
    const started = await store.startManualRun({
      user_id: userId, set_id: setId, idempotency_key: key.trim(),
      daily_limit: limits.manual_runs_per_day, quota_date: quotaDate(nowFn()),
    });
    const run = started && started.run;
    if (!run) throw new ScanError(500, 'INTERNAL_ERROR', 'Không tạo được lần quét.');
    if (started.existing) {
      // Run running quá 3 phút với trần quét cứng ~30s + storage có timeout
      // là run chết (process restart/treo cũ): chốt failed để user quét lại
      // bằng key mới, không trả 202 mãi. SQL cũng tự hết hạn ở 10 phút.
      const startedMs = Date.parse(run.started_at || '');
      if (run.status === 'running' && Number.isFinite(startedMs) && nowFn() - startedMs > 180000) {
        const finished = await withTimeout(store.finishRun({
          run_id: run.id, status: 'failed', candidate_count: 0, result_count: 0,
          new_count: 0, renotified_count: 0, truncated: false,
          error: { code: 'SCAN_TIMEOUT', message: 'Lần quét bị gián đoạn, hãy quét lại.' },
          data_analyzed_at: run.data_analyzed_at || null,
          data_last_seen_max: run.data_last_seen_max || null,
          results: [], states: [], baseline_done_version: null,
        }), 15000, 'finish_stale').catch(() => null);
        if (finished) return { httpStatus: 200, data: { run: publicRun(finished, []) } };
      }
      const results = run.status === 'succeeded' ? await store.getRunResults(run.id) : [];
      return { httpStatus: run.status === 'running' ? 202 : 200, data: { run: publicRun(run, results) } };
    }
    const summary = await performRun({ set, run, trigger: 'manual', limits });
    return {
      httpStatus: 201,
      data: {
        run: publicRun(summary.run || run, summary.items, summary.diagnostics),
        diagnostics: summary.diagnostics,
      },
    };
  }

  return {
    getPlan, meta, quota, createSet, updateSet, requireSet, runManual, performRun,
    listSets: async (userId) => ({ sets: (await store.listSets(userId)).map(publicSet) }),
    getSet: async (userId, id) => ({ set: publicSet(await requireSet(userId, id)) }),
    async deleteSet(userId, id) {
      if (!(await store.deleteSet(userId, id))) {
        throw new ScanError(404, 'SCAN_SET_NOT_FOUND', 'Không tìm thấy bộ quét.');
      }
      return { deleted: true, id };
    },
    async listRuns(userId, setId, limit, before) {
      await requireSet(userId, setId);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
        throw new ScanError(400, 'VALIDATION_ERROR', 'limit phải là số nguyên 1–50.', { fields: { limit: '1–50' } });
      }
      const lim = limit === undefined ? 20 : limit;
      let beforeIso = null;
      if (before) {
        const ms = Date.parse(before);
        if (Number.isNaN(ms)) {
          throw new ScanError(400, 'VALIDATION_ERROR', 'before phải là ISO 8601.', { fields: { before: 'ISO 8601' } });
        }
        beforeIso = new Date(ms).toISOString();
      }
      const rows = await store.listRuns(userId, setId, lim + 1, beforeIso);
      const page = rows.slice(0, lim);
      return {
        runs: page.map((r) => publicRun(r)),
        next_before: rows.length > lim ? page[page.length - 1].started_at : null,
      };
    },
    async getRun(userId, id) {
      const row = await store.getRun(userId, id);
      if (!row) throw new ScanError(404, 'SCAN_RUN_NOT_FOUND', 'Không tìm thấy lần quét.');
      return { run: publicRun(row, row.status === 'succeeded' ? await store.getRunResults(row.id) : []) };
    },
  };
}

module.exports = { createScanService, publicSet, publicRun };
