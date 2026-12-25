'use strict';

/**
 * Demand sync: alert_follows (keyword + page, Telegram) -> crawl_targets
 * đã gộp trùng + crawl_subscriptions.
 *
 * Quy tắc gói: chỉ Unlimited (kể cả gói cũ personal/business/company)
 * còn hạn + có telegram_links active mới tạo demand. Free/hết hạn/không
 * nối Telegram bị bỏ qua và subscription cũ (nếu có) chuyển paused.
 * Mỗi user tối đa 5 follow được nuôi crawl (cũ nhất trước), khớp giới hạn
 * Unlimited của FE/alerts worker.
 *
 * Phần thuần (extractDemandRows/aggregateTargets) tách khỏi phần IO
 * (syncDemand) để test không cần Supabase thật.
 */

const {
  PLAN_POLICIES,
  planPolicy,
  effectivePlan,
  canEnqueuePlan,
  normalizeKeyword,
  normalizePageName,
  normalizePageId,
  normalizeCountry,
  targetKeyFor,
} = require('./normalize');
const { chunkArray, inFilter, buildQuery } = require('./supabase');

const SOURCE_TYPE = 'alert_follow';
const DEFAULT_PAGE_SIZE = 1000;
const MAX_PAGES = 50; // trần an toàn chống vòng lặp phân trang vô hạn

function toTime(value) {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

/** Filter giữ lại cho matcher; không bao giờ chứa chat_id/thông tin nhạy cảm. */
function filtersSnapshotFor(follow) {
  const f = follow.filters || {};
  const snapshot = {
    only_notable: follow.only_notable ?? (follow.kind === 'keyword'),
  };
  if (f.industry) snapshot.industry = String(f.industry);
  if (f.estimated_spend) snapshot.estimated_spend = String(f.estimated_spend);
  if (f.country) snapshot.country = String(f.country);
  return snapshot;
}

/**
 * Trích demand rows từ follows + trạng thái Telegram + gói từng user.
 *
 * Input:
 *   follows: rows alert_follows (id,user_id,kind,label,filters,is_active,
 *            only_notable,created_at)
 *   telegramUserIds: Set/array user_id có telegram_links status='active'
 *   plansByUserId: Map/object user_id -> gói hiệu lực ('unlimited'|'free')
 *   now: mốc thời gian sync (baseline fallback)
 * Output: { demands, skipped: [{followId, userId, reason}] }
 * reason: inactive | no_telegram | plan_free | over_follow_cap |
 *         invalid_kind | invalid_keyword | invalid_page | unsupported_country
 */
function extractDemandRows({
  follows = [],
  telegramUserIds = new Set(),
  plansByUserId = new Map(),
  now = new Date(),
  supportedCountries,
} = {}) {
  const telegramSet = telegramUserIds instanceof Set
    ? telegramUserIds
    : new Set(telegramUserIds);
  const planOf = (userId) => (plansByUserId instanceof Map
    ? plansByUserId.get(userId)
    : plansByUserId[userId]) || 'free';
  const nowIso = new Date(now).toISOString();

  // Cũ nhất trước để trần follow/user ổn định giữa các lần sync.
  const sorted = [...follows].sort((a, b) => {
    const ta = toTime(a.created_at) ?? 0;
    const tb = toTime(b.created_at) ?? 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });

  const demands = [];
  const skipped = [];
  const acceptedPerUser = new Map();

  for (const follow of sorted) {
    const skip = (reason) => skipped.push({
      followId: follow.id,
      userId: follow.user_id,
      reason,
    });

    if (follow.is_active !== true) { skip('inactive'); continue; }
    if (!telegramSet.has(follow.user_id)) { skip('no_telegram'); continue; }

    const plan = planOf(follow.user_id);
    if (!canEnqueuePlan(plan)) { skip('plan_free'); continue; }

    const filters = follow.filters || {};
    const country = normalizeCountry(filters.country, { supportedCountries });
    if (!country) { skip('unsupported_country'); continue; }

    let demand = null;
    if (follow.kind === 'keyword') {
      const keyword = normalizeKeyword(filters.text);
      if (!keyword) { skip('invalid_keyword'); continue; }
      demand = {
        kind: 'keyword',
        keywordDisplay: keyword.display,
        keywordNorm: keyword.norm,
        pageId: null,
        pageNameDisplay: null,
        pageNameNorm: null,
        identityConfidence: 'exact',
        broad: keyword.broad,
      };
    } else if (follow.kind === 'page') {
      const pageId = normalizePageId(filters.page_id);
      const pageName = normalizePageName(filters.page_name || follow.label);
      if (!pageId && !pageName) { skip('invalid_page'); continue; }
      demand = {
        kind: 'page',
        keywordDisplay: null,
        keywordNorm: null,
        pageId,
        pageNameDisplay: pageName ? pageName.display : null,
        pageNameNorm: pageName ? pageName.norm : null,
        identityConfidence: pageId ? 'exact' : 'name_only',
        broad: false,
      };
    } else {
      skip('invalid_kind');
      continue;
    }

    const cap = planPolicy(plan).maxFollows;
    const accepted = acceptedPerUser.get(follow.user_id) || 0;
    if (cap !== null && cap !== undefined && accepted >= cap) {
      skip('over_follow_cap');
      continue;
    }
    acceptedPerUser.set(follow.user_id, accepted + 1);

    demands.push({
      sourceType: SOURCE_TYPE,
      sourceId: follow.id,
      userId: follow.user_id,
      plan,
      country,
      ...demand,
      targetKey: targetKeyFor({
        kind: demand.kind,
        country,
        keywordNorm: demand.keywordNorm,
        pageId: demand.pageId,
        pageNameNorm: demand.pageNameNorm,
      }),
      filtersSnapshot: filtersSnapshotFor(follow),
      baselineAt: follow.created_at || nowIso,
      followCreatedAt: follow.created_at || null,
    });
  }

  return { demands, skipped };
}

/**
 * Gộp demands thành target rows để upsert theo target_key.
 * Không chứa next_due_at, last_* hay baseline_ready_at: các cột đó thuộc về
 * scheduler/worker, sync ghi đè sẽ phá SLA. Target mới next_due_at = null
 * (đến hạn ngay); target cũ giữ nguyên lịch.
 */
function aggregateTargets(demands) {
  const byKey = new Map();
  for (const demand of demands) {
    let target = byKey.get(demand.targetKey);
    if (!target) {
      target = {
        target_key: demand.targetKey,
        kind: demand.kind,
        keyword_display: demand.keywordDisplay,
        keyword_norm: demand.keywordNorm,
        page_id: demand.pageId,
        page_name_display: demand.pageNameDisplay,
        page_name_norm: demand.pageNameNorm,
        country: demand.country,
        identity_confidence: demand.identityConfidence,
        desired_state: 'active',
        plan_tier: demand.plan,
        demand_count: 0,
        paid_demand_count: 0,
        plan_weight: 0,
        refresh_interval_minutes:
          planPolicy(demand.plan).refreshIntervalMinutes || 720,
        _planCounts: new Map(),
      };
      byKey.set(demand.targetKey, target);
    }
    target.demand_count += 1;
    if (canEnqueuePlan(demand.plan)) target.paid_demand_count += 1;
    target._planCounts.set(
      demand.plan,
      (target._planCounts.get(demand.plan) || 0) + 1,
    );
    // Display có dấu của demand đầu tiên (cũ nhất) thắng; bổ sung page name
    // nếu demand đầu chỉ có page_id.
    if (!target.page_name_display && demand.pageNameDisplay) {
      target.page_name_display = demand.pageNameDisplay;
      target.page_name_norm = demand.pageNameNorm;
    }
  }

  return [...byKey.values()].map((target) => {
    const { _planCounts, ...row } = target;
    // Gói cao nhất theo priorityBase; refresh lấy SLA của gói đó.
    const bestPlan = [..._planCounts.keys()].sort(
      (a, b) => planPolicy(b).priorityBase - planPolicy(a).priorityBase,
    )[0] || 'free';
    row.plan_tier = bestPlan;
    row.refresh_interval_minutes =
      planPolicy(bestPlan).refreshIntervalMinutes || 720;
    // plan_weight có cap để một keyword đông user không nuốt hết queue.
    row.plan_weight = Math.min(
      10,
      [..._planCounts.entries()].reduce(
        (sum, [plan, count]) => sum + planPolicy(plan).planWeight * count,
        0,
      ),
    );
    row.priority_class = row.paid_demand_count > 1 ? 'shared' : bestPlan;
    return row;
  });
}

// ---------------------------------------------------------------------------
// IO: đọc nguồn, upsert target/subscription, pause phần biến mất
// ---------------------------------------------------------------------------

async function fetchAllRows(client, table, baseQuery, pageSize = DEFAULT_PAGE_SIZE) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = buildQuery([
      baseQuery,
      `limit=${pageSize}`,
      `offset=${page * pageSize}`,
    ]);
    const batch = await client.getRows(table, query);
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return rows;
}

/**
 * Đọc gói hiệu lực theo lô từ user_profiles (id=in.(...)).
 * User không có profile -> 'free'. Trả Map user_id -> plan.
 */
async function fetchPlansByUserId(client, userIds, { now = new Date(), chunkSize = 100 } = {}) {
  const plans = new Map();
  const uniqueIds = [...new Set(userIds || [])];
  for (const id of uniqueIds) plans.set(id, 'free');
  for (const chunk of chunkArray(uniqueIds, chunkSize)) {
    if (chunk.length === 0) continue;
    const rows = await client.getRows('user_profiles', buildQuery([
      'select=id,subscription_plan,subscription_status,subscription_end',
      inFilter('id', chunk),
    ]));
    for (const row of rows) plans.set(row.id, effectivePlan(row, now));
  }
  return plans;
}

const SKIP_REASON_TO_SUB_STATUS = Object.freeze({
  plan_free: 'paused_plan',
  over_follow_cap: 'paused_plan',
  no_telegram: 'paused_user',
  invalid_keyword: 'paused_user',
  invalid_page: 'paused_user',
  invalid_kind: 'paused_user',
  unsupported_country: 'paused_user',
  inactive: 'ended',
});

/**
 * Một vòng sync đầy đủ. dryRun=true chỉ đọc + trích xuất, không ghi.
 * Trả summary counts + skippedByReason để log/metric.
 */
async function syncDemand(client, {
  now = new Date(),
  pageSize = DEFAULT_PAGE_SIZE,
  dryRun = false,
  supportedCountries,
} = {}) {
  if (!client || typeof client.getRows !== 'function') {
    throw new Error('syncDemand: client with getRows/upsertRows/patchRows is required');
  }
  const nowDate = new Date(now);
  const nowIso = nowDate.toISOString();

  const follows = await fetchAllRows(
    client,
    'alert_follows',
    'select=id,user_id,kind,label,filters,is_active,only_notable,created_at'
      + '&is_active=eq.true&order=created_at.asc,id.asc',
    pageSize,
  );
  const links = await fetchAllRows(
    client,
    'telegram_links',
    'select=user_id,status&status=eq.active',
    pageSize,
  );
  const telegramUserIds = new Set(links.map((row) => row.user_id));
  const candidateUserIds = [...new Set(
    follows.filter((f) => telegramUserIds.has(f.user_id)).map((f) => f.user_id),
  )];
  const plansByUserId = await fetchPlansByUserId(client, candidateUserIds, { now: nowDate });

  const { demands, skipped } = extractDemandRows({
    follows,
    telegramUserIds,
    plansByUserId,
    now: nowDate,
    supportedCountries,
  });
  const skippedByReason = {};
  for (const item of skipped) {
    skippedByReason[item.reason] = (skippedByReason[item.reason] || 0) + 1;
  }

  const summary = {
    dryRun,
    follows: follows.length,
    telegramUsers: telegramUserIds.size,
    demands: demands.length,
    targets: 0,
    subscriptionsUpserted: 0,
    subscriptionsPaused: 0,
    subscriptionsEnded: 0,
    targetsPaused: 0,
    targetsBlocked: 0,
    skippedByReason,
  };
  if (dryRun) {
    summary.targets = aggregateTargets(demands).length;
    return summary;
  }

  // --- Targets -------------------------------------------------------------
  const targetRows = aggregateTargets(demands);
  summary.targets = targetRows.length;

  // Target bị admin blocked thì sync không được tự kích hoạt lại.
  const existingTargets = [];
  for (const chunk of chunkArray(targetRows.map((t) => t.target_key), 100)) {
    if (chunk.length === 0) continue;
    existingTargets.push(...await client.getRows('crawl_targets', buildQuery([
      'select=id,target_key,desired_state',
      inFilter('target_key', chunk),
    ])));
  }
  const blockedKeys = new Set(
    existingTargets.filter((t) => t.desired_state === 'blocked').map((t) => t.target_key),
  );
  summary.targetsBlocked = blockedKeys.size;
  for (const row of targetRows) {
    if (blockedKeys.has(row.target_key)) row.desired_state = 'blocked';
  }

  const upsertedTargets = [];
  for (const chunk of chunkArray(targetRows, 200)) {
    upsertedTargets.push(
      ...await client.upsertRows('crawl_targets', chunk, { onConflict: 'target_key' }),
    );
  }
  const targetIdByKey = new Map(upsertedTargets.map((t) => [t.target_key, t.id]));
  // Phòng khi PostgREST không trả row (return=representation bị chặn):
  // đọc lại theo target_key.
  const missingKeys = targetRows
    .map((t) => t.target_key)
    .filter((key) => !targetIdByKey.has(key));
  for (const chunk of chunkArray(missingKeys, 100)) {
    if (chunk.length === 0) continue;
    const rows = await client.getRows('crawl_targets', buildQuery([
      'select=id,target_key',
      inFilter('target_key', chunk),
    ]));
    for (const row of rows) targetIdByKey.set(row.target_key, row.id);
  }

  // --- Subscriptions ---------------------------------------------------------
  // Đọc subscription chưa ended (mọi source) để: giữ baseline_at cũ,
  // pause/ended phần biến mất, và biết target nào còn demand từ source khác.
  const existingSubs = await fetchAllRows(
    client,
    'crawl_subscriptions',
    'select=id,target_id,user_id,source_type,source_id,status,baseline_at'
      + '&status=in.(active,paused_plan,paused_user)&order=id.asc',
    pageSize,
  );
  const existingBySourceTarget = new Map(
    existingSubs.map((s) => [`${s.source_type}:${s.source_id}:${s.target_id}`, s]),
  );

  const subscriptionRows = [];
  const currentKeys = new Set();
  for (const demand of demands) {
    const targetId = targetIdByKey.get(demand.targetKey);
    if (!targetId) continue;
    const key = `${SOURCE_TYPE}:${demand.sourceId}:${targetId}`;
    currentKeys.add(key);
    const existing = existingBySourceTarget.get(key);
    subscriptionRows.push({
      target_id: targetId,
      user_id: demand.userId,
      source_type: SOURCE_TYPE,
      source_id: demand.sourceId,
      plan_snapshot: demand.plan,
      filters_snapshot: demand.filtersSnapshot,
      status: 'active',
      // Baseline không bao giờ bị sync đẩy lùi/tiến: giữ mốc cũ nếu đã có.
      baseline_at: existing ? existing.baseline_at : demand.baselineAt,
      ended_at: null,
    });
  }
  for (const chunk of chunkArray(subscriptionRows, 200)) {
    await client.upsertRows('crawl_subscriptions', chunk, {
      onConflict: 'source_type,source_id,target_id',
    });
  }
  summary.subscriptionsUpserted = subscriptionRows.length;

  // --- Pause/ended subscription biến mất ------------------------------------
  const skipReasonByFollow = new Map(skipped.map((s) => [s.followId, s.reason]));
  const activeFollowIds = new Set(follows.map((f) => f.id));
  const idsByStatus = { paused_plan: [], paused_user: [], ended: [] };
  const stillActiveTargetIds = new Set(
    subscriptionRows.map((row) => row.target_id),
  );

  for (const sub of existingSubs) {
    if (sub.source_type !== SOURCE_TYPE) {
      // Demand từ source khác (vd scan_set phase sau): không đụng vào,
      // nhưng target của nó vẫn phải coi là còn demand.
      if (sub.status === 'active') stillActiveTargetIds.add(sub.target_id);
      continue;
    }
    const key = `${sub.source_type}:${sub.source_id}:${sub.target_id}`;
    if (currentKeys.has(key)) continue;
    let nextStatus;
    if (!activeFollowIds.has(sub.source_id)) {
      nextStatus = 'ended'; // follow bị xoá/tắt
    } else {
      nextStatus = SKIP_REASON_TO_SUB_STATUS[skipReasonByFollow.get(sub.source_id)]
        || 'ended'; // follow đổi keyword/country -> target cũ kết thúc
    }
    if (sub.status !== nextStatus) idsByStatus[nextStatus].push(sub.id);
  }

  for (const [status, ids] of Object.entries(idsByStatus)) {
    for (const chunk of chunkArray(ids, 100)) {
      if (chunk.length === 0) continue;
      await client.patchRows(
        'crawl_subscriptions',
        inFilter('id', chunk),
        status === 'ended'
          ? { status, ended_at: nowIso }
          : { status },
      );
    }
  }
  summary.subscriptionsPaused =
    idsByStatus.paused_plan.length + idsByStatus.paused_user.length;
  summary.subscriptionsEnded = idsByStatus.ended.length;

  // --- Pause target không còn demand active ----------------------------------
  const activeTargets = await fetchAllRows(
    client,
    'crawl_targets',
    'select=id,target_key,desired_state&desired_state=eq.active&order=id.asc',
    pageSize,
  );
  const targetIdsToPause = activeTargets
    .filter((t) => !stillActiveTargetIds.has(t.id))
    .map((t) => t.id);
  for (const chunk of chunkArray(targetIdsToPause, 100)) {
    if (chunk.length === 0) continue;
    await client.patchRows('crawl_targets', inFilter('id', chunk), {
      desired_state: 'paused',
      demand_count: 0,
      paid_demand_count: 0,
      plan_weight: 0,
      plan_tier: 'free',
    });
  }
  summary.targetsPaused = targetIdsToPause.length;

  return summary;
}

module.exports = {
  SOURCE_TYPE,
  extractDemandRows,
  aggregateTargets,
  fetchAllRows,
  fetchPlansByUserId,
  syncDemand,
  PLAN_POLICIES,
};
