'use strict';
/**
 * scan-store.js — Supabase (service_role) cho bộ quét. VM là nơi chứa toàn bộ
 * state; BFF Next.js chỉ xác thực user rồi forward. Bảng scan_* bật RLS và
 * KHÔNG có policy client (xem sql migration) nên chỉ service_role chạm được.
 *
 * Mọi phần tranh chấp (trần số bộ, quota lượt thủ công, idempotency, quota
 * Telegram, finish run + sổ chống trùng) đi qua RPC SQL nguyên tử —
 * KHÔNG count-rồi-insert ở JS.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (thiếu => scan tắt với lỗi
 * cấu hình rõ ràng, không default bí mật).
 */
const { ScanError, SCAN_SUPABASE_TIMEOUT_MS } = require('./scan-config');

// RPC trả {error:{code,...details}} cho lỗi nghiệp vụ (không raise) để details
// limit/used/run_id/date đi nguyên vẹn tới API theo CONTRACT §5.
const RPC_ERRORS = {
  SET_LIMIT_REACHED: [403, 'Đã đạt giới hạn số bộ quét của gói hiện tại.'],
  MANUAL_RUN_LIMIT_REACHED: [429, 'Bạn đã dùng hết lượt Quét ngay hôm nay.'],
  SCAN_ALREADY_RUNNING: [409, 'Bộ quét này đang có một lần quét đang chạy.'],
  SCAN_SET_NOT_FOUND: [404, 'Không tìm thấy bộ quét.'],
  SCAN_RUN_NOT_FOUND: [404, 'Không tìm thấy lần quét.'],
};

function unwrapRpc(data) {
  const d = Array.isArray(data) ? data[0] : data;
  if (d && d.error && d.error.code) {
    const { code, ...details } = d.error;
    const [http, msg] = RPC_ERRORS[code] || [500, 'Lỗi hệ thống, thử lại sau.'];
    throw new ScanError(http, code, msg, Object.keys(details).length ? details : undefined);
  }
  return d;
}

function mapSupabaseError(status, text) {
  console.error('[Scan] Supabase lỗi', status, String(text || '').slice(0, 200));
  return new ScanError(500, 'INTERNAL_ERROR', 'Lưu trữ bộ quét đang lỗi, thử lại sau.');
}

function createSupabaseRest({ supabaseUrl, serviceRoleKey, fetchFn = fetch, timeoutMs }) {
  const base = String(supabaseUrl).replace(/\/+$/, '');
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs)
    : (Number(process.env.SCAN_SUPABASE_TIMEOUT_MS) > 0
      ? Math.min(60000, Number(process.env.SCAN_SUPABASE_TIMEOUT_MS)) : SCAN_SUPABASE_TIMEOUT_MS);
  async function request(method, path, body, extraHeaders) {
    // Trần thời gian cứng: trước đây fetch Supabase không timeout, một kết
    // nối treo làm Quét ngay treo 10-15 phút và run kẹt running.
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), budget) : null;
    let res;
    let text;
    try {
      const work = (async () => {
        const r = await fetchFn(`${base}${path}`, {
          method,
          headers: {
            apikey: serviceRoleKey,
            Authorization: `Bearer ${serviceRoleKey}`,
            'Content-Type': 'application/json',
            ...(extraHeaders || {}),
          },
          ...(ctrl ? { signal: ctrl.signal } : {}),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { r, t: await r.text().catch(() => '') };
      })();
      work.catch(() => {});
      let raceTimer;
      const out = await Promise.race([
        work,
        new Promise((_, reject) => {
          raceTimer = setTimeout(
            () => reject(Object.assign(new Error('supabase timeout'), { code: 'SCAN_OP_TIMEOUT' })), budget + 500);
        }),
      ]).finally(() => clearTimeout(raceTimer));
      res = out.r; text = out.t;
    } catch (e) {
      const timedOut = e && (e.code === 'SCAN_OP_TIMEOUT' || e.name === 'AbortError');
      console.error('[Scan] Không gọi được Supabase:', timedOut ? `timeout ${budget}ms` : String((e && e.message) || e).slice(0, 200));
      throw new ScanError(timedOut ? 504 : 500, timedOut ? 'SCAN_TIMEOUT' : 'INTERNAL_ERROR',
        timedOut ? 'Lưu trữ bộ quét phản hồi quá lâu, thử lại sau.' : 'Không gọi được lưu trữ bộ quét.');
    } finally { if (timer) clearTimeout(timer); }
    if (!res.ok) throw mapSupabaseError(res.status, text);
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    const range = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-range') : null;
    const count = range && range.includes('/') ? Number(range.split('/')[1]) : null;
    return { data, count: Number.isFinite(count) ? count : null, status: res.status };
  }
  return { request };
}

const enc = encodeURIComponent;
const SET_COLS = 'id,user_id,name,criteria,criteria_version,telegram_enabled,is_active,baseline_version,baseline_done_version,created_at,updated_at,last_run_at,last_run_status';
const RUN_COLS = 'id,scan_set_id,user_id,trigger,status,criteria_version,criteria_snapshot,data_analyzed_at,data_last_seen_max,candidate_count,result_count,new_count,renotified_count,truncated,error,started_at,finished_at';

function createScanStore({ supabaseUrl, serviceRoleKey, fetchFn, timeoutMs } = {}) {
  if (!supabaseUrl || !serviceRoleKey) return null;
  const sb = createSupabaseRest({ supabaseUrl, serviceRoleKey, fetchFn, timeoutMs });
  const get = async (path) => (await sb.request('GET', path)).data || [];
  const rpc = async (name, args) => unwrapRpc((await sb.request('POST', `/rest/v1/rpc/${name}`, args)).data);

  async function countRows(path) {
    const r = await sb.request('GET', path, undefined, { Prefer: 'count=exact', Range: '0-0' });
    return r.count != null ? r.count : (Array.isArray(r.data) ? r.data.length : 0);
  }

  return {
    async getProfile(userId) {
      const rows = await get(`/rest/v1/user_profiles?select=id,subscription_plan,subscription_status,subscription_end&id=eq.${enc(userId)}&limit=1`);
      return rows[0] || null;
    },
    listSets: (userId) => get(`/rest/v1/scan_sets?select=${SET_COLS}&user_id=eq.${enc(userId)}&order=updated_at.desc&limit=100`),
    async getSet(userId, id) {
      const rows = await get(`/rest/v1/scan_sets?select=${SET_COLS}&id=eq.${enc(id)}&user_id=eq.${enc(userId)}&limit=1`);
      return rows[0] || null;
    },
    createSet: async (a) => (await rpc('scan_create_set', {
      p_user_id: a.user_id, p_name: a.name, p_criteria: a.criteria,
      p_telegram_enabled: a.telegram_enabled, p_is_active: a.is_active, p_set_limit: a.set_limit,
    })).set,
    updateSet: async (a) => (await rpc('scan_update_set', {
      p_user_id: a.user_id, p_set_id: a.id, p_name: a.name, p_criteria: a.criteria,
      p_telegram_enabled: a.telegram_enabled, p_is_active: a.is_active,
    })).set,
    async deleteSet(userId, id) {
      const r = await sb.request('DELETE',
        `/rest/v1/scan_sets?id=eq.${enc(id)}&user_id=eq.${enc(userId)}`, undefined,
        { Prefer: 'return=representation' });
      return Array.isArray(r.data) && r.data.length > 0;
    },
    startManualRun: (a) => rpc('scan_start_manual_run', {
      p_user_id: a.user_id, p_set_id: a.set_id, p_idempotency_key: a.idempotency_key,
      p_daily_limit: a.daily_limit, p_quota_date: a.quota_date,
    }),
    startScheduledRun: (a) => rpc('scan_start_scheduled_run', {
      p_set_id: a.set_id, p_data_analyzed_at: a.data_analyzed_at, p_data_last_seen_max: a.data_last_seen_max,
    }),
    finishRun: async (a) => (await rpc('scan_finish_run', {
      p_run_id: a.run_id, p_status: a.status, p_candidate_count: a.candidate_count,
      p_result_count: a.result_count, p_new_count: a.new_count,
      p_renotified_count: a.renotified_count, p_truncated: a.truncated, p_error: a.error,
      p_data_analyzed_at: a.data_analyzed_at, p_data_last_seen_max: a.data_last_seen_max,
      p_results: a.results, p_states: a.states, p_baseline_done_version: a.baseline_done_version,
    })).run,
    async getRun(userId, id) {
      const rows = await get(`/rest/v1/scan_runs?select=${RUN_COLS}&id=eq.${enc(id)}&user_id=eq.${enc(userId)}&limit=1`);
      return rows[0] || null;
    },
    async getRunResults(runId) {
      const rows = await get(`/rest/v1/scan_run_results?select=item,position&run_id=eq.${enc(runId)}&order=position.asc&limit=200`);
      return rows.map((r) => r.item);
    },
    listRuns(userId, setId, limit, before) {
      let p = `/rest/v1/scan_runs?select=${RUN_COLS}&scan_set_id=eq.${enc(setId)}&user_id=eq.${enc(userId)}&order=started_at.desc&limit=${limit}`;
      if (before) p += `&started_at=lt.${enc(before)}`;
      return get(p);
    },
    getStates: (setId, version) => get(
      `/rest/v1/scan_results?select=product_key,ad_archive_id,duplicate_group_key,first_seen_at,last_matched_at,baseline_duplicate,reference_duplicate,last_notified_at,last_notified_duplicate,last_duplicate&scan_set_id=eq.${enc(setId)}&criteria_version=eq.${version}&limit=5000`),
    async usage(userId, date) {
      const [sets, manual, counters] = await Promise.all([
        countRows(`/rest/v1/scan_sets?select=id&user_id=eq.${enc(userId)}`),
        // Chỉ succeeded tính quota (CONTRACT §7); failed/running không tăng usage.
        countRows(`/rest/v1/scan_runs?select=id&user_id=eq.${enc(userId)}&trigger=eq.manual&quota_date=eq.${date}&status=eq.succeeded`),
        get(`/rest/v1/scan_telegram_counters?select=sent_count&user_id=eq.${enc(userId)}&quota_date=eq.${date}&limit=1`),
      ]);
      return {
        sets, manual_runs_today: manual,
        telegram_messages_today: counters[0] ? counters[0].sent_count : 0,
      };
    },
    async getTelegramLink(userId) {
      const rows = await get(`/rest/v1/telegram_links?select=user_id,chat_id,status&user_id=eq.${enc(userId)}&limit=1`);
      return rows[0] || null;
    },
    async markTelegramBlocked(userId) {
      await sb.request('PATCH', `/rest/v1/telegram_links?user_id=eq.${enc(userId)}`,
        { status: 'blocked' }, { Prefer: 'return=minimal' });
    },
    reserveTelegram: (userId, date, limit) => rpc('scan_reserve_telegram', { p_user_id: userId, p_quota_date: date, p_limit: limit }),
    releaseTelegram: (userId, date) => rpc('scan_release_telegram', { p_user_id: userId, p_quota_date: date }),
    async logTelegram(row) {
      await sb.request('POST', '/rest/v1/scan_telegram_log', row, { Prefer: 'return=minimal' });
    },
    async getLandingChecks(hashes) {
      if (!hashes.length) return [];
      return get(`/rest/v1/scan_landing_checks?select=url_hash,url,status,http_status,checked_at,expires_at&url_hash=in.(${hashes.join(',')})&limit=500`);
    },
    async putLandingCheck(row) {
      await sb.request('POST', '/rest/v1/scan_landing_checks', row,
        { Prefer: 'resolution=merge-duplicates,return=minimal' });
    },
    async listScheduledSets() {
      const out = [];
      for (let offset = 0; ; offset += 500) {
        // is_active thôi: bộ không bật Telegram vẫn có run lịch sử (CONTRACT §9).
        const rows = await get(`/rest/v1/scan_sets?select=${SET_COLS}&is_active=eq.true&order=created_at.asc&limit=500&offset=${offset}`);
        out.push(...rows);
        if (rows.length < 500) break;
      }
      return out;
    },
  };
}

/** Plan từ user_profiles (service role). KHÔNG user_metadata, KHÔNG tin client. */
function planFromProfile(row, nowMs = Date.now()) {
  if (!row) return 'free';
  const raw = String(row.subscription_plan || row.subscription_status || '').trim().toLowerCase();
  let plan = 'free';
  if (raw === 'ultra') plan = 'ultra';
  else if (['unlimited', 'business', 'company', 'personal'].includes(raw)) plan = 'unlimited';
  if (plan !== 'free' && row.subscription_end) {
    const end = Date.parse(row.subscription_end);
    if (!Number.isNaN(end) && end < nowMs) return 'free';
  }
  return plan;
}

module.exports = { createScanStore, createSupabaseRest, planFromProfile, mapSupabaseError, unwrapRpc };
