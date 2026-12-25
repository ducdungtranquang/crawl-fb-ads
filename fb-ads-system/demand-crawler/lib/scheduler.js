'use strict';

/**
 * Scheduler cho demand crawler: quyết định target nào đến hạn, thứ tự ưu
 * tiên, SLA refresh 12 giờ cho Unlimited, và enqueue job.
 *
 * Đường chính là RPC enqueue_due_crawl_targets (atomic trong Postgres,
 * partial unique chặn job active trùng). Đường REST dự phòng chỉ dùng khi
 * caller bật fallbackToRest (vd chưa chạy migration RPC) — nó đọc target
 * đến hạn rồi insert job với ignore-duplicates.
 *
 * Free không bao giờ được enqueue ở cả hai đường: target phải còn
 * paid_demand_count > 0 và plan_tier khác 'free'.
 */

const {
  PLAN_POLICIES,
  planPolicy,
  computePriorityScore,
  isBroadKeyword,
} = require('./normalize');
const {
  buildJobRow,
  requeueExpiredJobs,
  enqueueDueTargetsRpc,
  backoffSecondsForAttempt,
} = require('./queue');
const { chunkArray, inFilter, buildQuery } = require('./supabase');

const UNLIMITED_SLA_MINUTES = PLAN_POLICIES.unlimited.refreshIntervalMinutes; // 720 = 12h

function toMs(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Target có được phép enqueue không (chưa xét đến hạn). */
function isEnqueueableTarget(target) {
  if (!target) return false;
  if (target.desired_state !== 'active') return false;
  if (!(target.paid_demand_count > 0)) return false;
  if (!target.plan_tier || target.plan_tier === 'free') return false;
  return true;
}

/** Đến hạn: chưa từng xếp lịch (next_due_at null) hoặc next_due_at <= now. */
function isTargetDue(target, now = new Date()) {
  if (!isEnqueueableTarget(target)) return false;
  const dueMs = toMs(target.next_due_at);
  if (dueMs === null) return true;
  return dueMs <= new Date(now).getTime();
}

function overdueMinutes(target, now = new Date()) {
  const dueMs = toMs(target && target.next_due_at);
  if (dueMs === null) return 0;
  return Math.max(0, (new Date(now).getTime() - dueMs) / 60000);
}

/** Điểm ưu tiên của target tại thời điểm now (cùng công thức SQL). */
function priorityScoreForTarget(target, now = new Date()) {
  return computePriorityScore({
    plan: target.plan_tier || 'unlimited',
    paidDemandCount: target.paid_demand_count || 0,
    overdueMinutes: overdueMinutes(target, now),
    refreshIntervalMinutes: target.refresh_interval_minutes || UNLIMITED_SLA_MINUTES,
    hasBaseline: Boolean(target.baseline_ready_at),
    recentNewAds: target.last_ads_new || 0,
    consecutiveFailures: target.consecutive_failures || 0,
    broad: target.kind === 'keyword' && isBroadKeyword(target.keyword_norm),
  });
}

/**
 * Lọc target đến hạn + sắp xếp: điểm cao trước, rồi đến hạn sớm hơn,
 * rồi tạo sớm hơn. Không sửa mảng gốc.
 */
function sortDueTargets(targets, now = new Date()) {
  return (targets || [])
    .filter((target) => isTargetDue(target, now))
    .map((target) => ({ target, score: priorityScoreForTarget(target, now) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const dueA = toMs(a.target.next_due_at) ?? 0;
      const dueB = toMs(b.target.next_due_at) ?? 0;
      if (dueA !== dueB) return dueA - dueB;
      return (toMs(a.target.created_at) ?? 0) - (toMs(b.target.created_at) ?? 0);
    })
    .map((entry) => entry.target);
}

/** Mốc due tiếp theo sau một lần crawl thành công, theo SLA của gói. */
function nextDueAfterSuccess(now = new Date(), plan = 'unlimited') {
  const minutes = planPolicy(plan).refreshIntervalMinutes || UNLIMITED_SLA_MINUTES;
  return new Date(new Date(now).getTime() + minutes * 60000);
}

/**
 * Interval refresh thích ứng quanh SLA gốc (phút):
 *   - lần trước có ad mới: rút 25%, sàn 6 giờ;
 *   - >= 3 lần liên tiếp không ad mới: giãn 1.5x, trần 24 giờ;
 *   - keyword rộng: không nhanh hơn SLA gốc.
 * SQL complete_crawl_job dùng refresh_interval_minutes đã lưu trên target;
 * hàm này để scheduler/admin điều chỉnh cột đó khi cần.
 */
function adaptiveIntervalMinutes({
  baseMinutes = UNLIMITED_SLA_MINUTES,
  lastAdsNew = 0,
  emptyStreak = 0,
  broad = false,
} = {}) {
  let minutes = baseMinutes;
  if (lastAdsNew > 0) minutes = Math.max(360, Math.round(baseMinutes * 0.75));
  else if (emptyStreak >= 3) minutes = Math.min(1440, Math.round(baseMinutes * 1.5));
  if (broad) minutes = Math.max(minutes, baseMinutes);
  return minutes;
}

/**
 * Enqueue qua REST dự phòng: đọc target active còn demand trả phí,
 * lọc/sắp xếp ở JS, insert job ignore-duplicates, rồi đẩy next_due_at
 * của target đã tạo job. Trả số job thực sự được tạo.
 */
async function enqueueDueTargetsRest(client, { limit = 100, now = new Date() } = {}) {
  const nowDate = new Date(now);
  const candidates = await client.getRows('crawl_targets', buildQuery([
    'select=id,target_key,kind,keyword_norm,country,desired_state,plan_tier,'
      + 'demand_count,paid_demand_count,refresh_interval_minutes,next_due_at,'
      + 'baseline_ready_at,last_ads_new,consecutive_failures,created_at',
    'desired_state=eq.active',
    'paid_demand_count=gt.0',
    'plan_tier=neq.free',
    'order=next_due_at.asc.nullsfirst',
    `limit=${Math.max(limit * 5, limit)}`,
  ]));
  const due = sortDueTargets(candidates, nowDate).slice(0, limit);
  if (due.length === 0) return 0;

  const jobRows = due.map((target) => buildJobRow(target, { now: nowDate }));
  const inserted = await client.insertRows('crawl_jobs', jobRows, {
    onConflict: 'idempotency_key',
    ignoreDuplicates: true,
  });
  const insertedTargetIds = [...new Set(inserted.map((row) => row.target_id))];

  for (const chunk of chunkArray(insertedTargetIds, 100)) {
    if (chunk.length === 0) continue;
    // next_due_at theo SLA từng target: nhóm theo refresh_interval_minutes.
    const byInterval = new Map();
    for (const target of due) {
      if (!chunk.includes(target.id)) continue;
      const minutes = target.refresh_interval_minutes || UNLIMITED_SLA_MINUTES;
      if (!byInterval.has(minutes)) byInterval.set(minutes, []);
      byInterval.get(minutes).push(target.id);
    }
    for (const [minutes, ids] of byInterval.entries()) {
      await client.patchRows('crawl_targets', inFilter('id', ids), {
        last_queued_at: nowDate.toISOString(),
        next_due_at: new Date(nowDate.getTime() + minutes * 60000).toISOString(),
      });
    }
  }
  return inserted.length;
}

/**
 * Enqueue target đến hạn. Mặc định qua RPC; fallbackToRest=true thì khi
 * RPC lỗi sẽ chuyển sang REST và ghi rõ mode trong kết quả (không nuốt lỗi
 * lặng lẽ: kết quả kèm rpcError).
 */
async function enqueueDueTargets(client, {
  limit = 100,
  now = new Date(),
  fallbackToRest = false,
} = {}) {
  try {
    const enqueued = await enqueueDueTargetsRpc(client, { limit, now });
    return { enqueued, mode: 'rpc' };
  } catch (err) {
    if (!fallbackToRest) throw err;
    const enqueued = await enqueueDueTargetsRest(client, { limit, now });
    return { enqueued, mode: 'rest', rpcError: String((err && err.message) || err) };
  }
}

/**
 * Một vòng scheduler: thu hồi lease hết hạn trước, rồi enqueue target
 * đến hạn (để target vừa bị thu hồi không bị tạo job trùng).
 */
async function runSchedulerOnce(client, {
  limit = 100,
  requeueLimit = 100,
  now = new Date(),
  fallbackToRest = false,
} = {}) {
  const requeued = await requeueExpiredJobs(client, { limit: requeueLimit });
  const { enqueued, mode, rpcError } = await enqueueDueTargets(client, {
    limit,
    now,
    fallbackToRest,
  });
  return { requeued, enqueued, mode, ...(rpcError ? { rpcError } : {}) };
}

module.exports = {
  UNLIMITED_SLA_MINUTES,
  isEnqueueableTarget,
  isTargetDue,
  overdueMinutes,
  priorityScoreForTarget,
  sortDueTargets,
  nextDueAfterSuccess,
  adaptiveIntervalMinutes,
  backoffSecondsForAttempt,
  enqueueDueTargetsRest,
  enqueueDueTargets,
  runSchedulerOnce,
};
