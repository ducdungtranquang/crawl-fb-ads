'use strict';
/**
 * alerts-worker.js — Job gửi báo Telegram cho tính năng "Theo dõi" (ads-spy-tool.tech).
 *
 * Chạy ONE-SHOT: quét 1 lần rồi thoát. Cron hệ thống gọi lại (vd 03:00 +07 hàng ngày,
 * sau FULL analyzer 23:00). Không phải server chạy thường trú, không có node-cron.
 *
 * Luồng 1 lần chạy:
 *   1. Đọc watermark `last_alert_run_at` (lần chạy thành công gần nhất; lần đầu: 24h trước).
 *   2. Qua Supabase REST (service_role) lấy `alert_follows` đang active +
 *      `telegram_links` status active + plan từng user (xem getUserPlan).
 *   3. Quét `analyzed_ads` (Mongo) lấy ad có `first_seen > watermark`, khớp từng follow.
 *      Theo dõi từ khóa mặc định CHỈ báo ad nổi bật (xem NOTABLE_* ở dưới);
 *      theo dõi page báo mọi ad mới nhưng tin nhắn đánh dấu ad nổi bật.
 *   4. Gom theo user, kiểm tra giới hạn plan, gửi qua Telegram Bot API.
 *   5. Ghi `alert_runs`. CHỈ tiến watermark khi chạy thành công — lỗi nghiêm trọng
 *      (Supabase/Mongo lỗi trước hoặc trong lúc quét) thì watermark đứng yên để
 *      lần sau quét bù. Lỗi gửi tin của 1 user không chặn user khác và không
 *      chặn watermark tiến (đã ghi vào cột `failed` của alert_runs).
 *
 * Env bắt buộc (thiếu 1 cái là thoát lỗi ngay, KHÔNG giá trị mặc định cho token/key):
 *   TELEGRAM_BOT_TOKEN, MONGO_URI, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 * Env tùy chọn (chỉ để test tay):
 *   ALERTS_DRY_RUN=1        — chỉ log tin sẽ gửi, không gửi thật, không tiến watermark.
 *   ALERTS_FORCE_SINCE=<ISO|ms> — ép watermark bắt đầu (test/backfill), bỏ qua lần chạy trước.
 *
 * Không hardcode token/secret/key nào trong file này.
 */

const SITE_URL = 'https://ads-spy-tool.tech';
const SEARCH_PATH = '/facebook-ads-search';
const TELEGRAM_API = 'https://api.telegram.org';

// ---------- Nguồn plan của user (ĐỌC KỸ TRƯỚC KHI ĐỔI) ----------
// PLAN_SOURCE = bảng `user_profiles` trên Supabase — XÁC MINH từ code FE thật
// (repo Youtube-ads-library, nhánh `ui`):
//   - lib/search-quota.ts: SearchQuotaManager.getPlan(user, profile)
//   - app/api/user/search-quota/route.ts: đọc .from('user_profiles')
//     .select('subscription_plan, subscription_status, subscription_end, ...')
//   - lib/supabase.ts: type Profile { subscription_status, subscription_plan,
//     subscription_start, subscription_end, ... }
// Thứ tự ưu tiên giống hệt FE: subscription_plan -> subscription_status ->
// user_metadata.subscription_plan (qua Auth Admin API) -> 'free'.
// Gói cũ 'personal'/'business'/'company' FE quy về 'unlimited' — worker giữ nguyên.
// Hết hạn (subscription_end đã qua) -> 'free'. Toàn bộ logic đọc plan nằm trong
// ĐÚNG 1 hàm getUserPlan() dưới đây — đối chiếu với plan-source.md của FE
// trước khi tạo PR nếu FE cập nhật nguồn plan.
const PLAN_SOURCE = 'user_profiles';

// ---------- Hằng số phân tầng / giới hạn (v1 đã chốt) ----------
const PLAN_UNLIMITED_FOLLOWS = 5; // Unlimited: tối đa 5 theo dõi (FE cũng chặn lúc tạo; worker chặn lại)
const MAX_MSGS_PER_USER = 10; // tối đa tin/user/lần chạy (Ultra: tối đa 9 tin ad + 1 digest)
const MAX_ADS_PER_DIGEST = 10; // tối đa ad liệt kê trong 1 tin digest
const MAX_MATCHES_PER_FOLLOW = 50; // tối đa ad giữ lại cho 1 follow (mới nhất trước)
const MAX_WINDOW_DOCS = 200000; // tối đa doc Mongo đọc trong 1 cửa watermark
const CHAT_MIN_INTERVAL_MS = 1000; // Bot API: tối đa 1 tin/giây cho mỗi chat
const GLOBAL_MIN_INTERVAL_MS = 35; // ~28 tin/giây toàn bot (giới hạn ~30/giây)
const SEND_MAX_ATTEMPTS = 3; // 1 lần gửi + 2 lần retry
const MAX_RETRY_AFTER_S = 60; // chờ 429 tối đa 60s/lần
const WATERMARK_FALLBACK_MS = 24 * 3600 * 1000; // lần chạy đầu: quét 24h gần nhất
const MONGO_DB = 'fb_ads_analyzer';
const ADS_COLLECTION = 'analyzed_ads';
const SUPABASE_PAGE_LIMIT = 1000; // PostgREST mặc định trả tối đa 1000 dòng/lần đọc

// ---------- Cổng "chỉ báo ad nổi bật" (patch 2026-12-10, lên PR #77) ----------
// User quan tâm hàng win / ad nổi bật chứ không cần list ad mới:
//   - Theo dõi từ khóa: mặc định CHỈ báo ad nổi bật.
//   - Theo dõi page: báo mọi ad mới, nhưng tin nhắn đánh dấu ad nổi bật.
// Lưu ý: ad mới thường chưa kịp có cờ winner/scale (FULL tính theo tuổi ad),
// nên tín hiệu thực tế chủ yếu là nhân bản >= 2 và score.
const NOTABLE_MIN_DUPLICATES = 2; // duplicate_group_size >= 2 = đang được nhân bản
const NOTABLE_MIN_SCORE = 12; // score >= 12 (cùng ngưỡng Weekly Winner)

// ---------------------------------------------------------------------------
// Tiện ích nhỏ
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** Cắt chuỗi an toàn (không chẻ đôi emoji/surrogate), tối đa maxLen ký tự. */
function truncateText(s, maxLen) {
  const str = String(s || '').replace(/\s+/g, ' ').trim();
  if (!str) return '';
  const chars = Array.from(str);
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : str;
}

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------
function loadEnv(env = process.env) {
  const required = ['TELEGRAM_BOT_TOKEN', 'MONGO_URI', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];
  const missing = required.filter((k) => !env[k] || !String(env[k]).trim());
  if (missing.length > 0) {
    throw new Error(
      `Thiếu biến môi trường: ${missing.join(', ')}. Điền đủ vào .env rồi chạy lại — worker không dùng giá trị mặc định cho token/key.`
    );
  }
  return {
    telegramBotToken: String(env.TELEGRAM_BOT_TOKEN).trim(),
    mongoUri: String(env.MONGO_URI).trim(),
    supabaseUrl: String(env.SUPABASE_URL).trim().replace(/\/+$/, ''),
    supabaseServiceRoleKey: String(env.SUPABASE_SERVICE_ROLE_KEY).trim(),
    dryRun: String(env.ALERTS_DRY_RUN || '') === '1',
    forceSince: String(env.ALERTS_FORCE_SINCE || '').trim() || null,
  };
}

// ---------------------------------------------------------------------------
// Supabase REST client (fetch thuần, KHÔNG thêm dependency)
// ---------------------------------------------------------------------------
function createSupabaseClient({ supabaseUrl, serviceRoleKey, fetchFn = fetch }) {
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
  };
  async function request(method, path, body) {
    const res = await fetchFn(`${supabaseUrl}${path}`, {
      method,
      headers: {
        ...headers,
        ...(method === 'GET' ? {} : { Prefer: 'return=minimal' }),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Supabase ${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (method === 'GET') return res.json();
    return null;
  }
  return {
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    patch: (path, body) => request('PATCH', path, body),
  };
}

// ---------------------------------------------------------------------------
// Plan của user — ĐÚNG 1 HÀM này đọc plan, không rải ra chỗ khác.
// ---------------------------------------------------------------------------
function normalizePlan(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'ultra') return 'ultra';
  if (v === 'unlimited' || v === 'business' || v === 'company' || v === 'personal') return 'unlimited';
  return 'free';
}

function isExpired(subscriptionEnd) {
  if (!subscriptionEnd) return false;
  const ms = Date.parse(subscriptionEnd);
  return !Number.isNaN(ms) && ms < Date.now();
}

/**
 * Đọc plan của user từ PLAN_SOURCE (`user_profiles`), ưu tiên giống hệt FE.
 * Lỗi đọc ở 1 nguồn thì thử nguồn sau, cuối cùng trả 'free' — KHÔNG throw,
 * để 1 user lỗi plan không làm chết cả lần chạy (user đó chỉ bị bỏ qua).
 */
async function getUserPlan(sb, userId) {
  let rawPlan = null;
  let subscriptionEnd = null;
  try {
    const rows = await sb.get(
      `/rest/v1/${PLAN_SOURCE}?select=subscription_plan,subscription_status,subscription_end&id=eq.${encodeURIComponent(userId)}`
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row) {
      rawPlan = row.subscription_plan || row.subscription_status || null;
      subscriptionEnd = row.subscription_end || null;
    }
  } catch (e) {
    console.warn(`[Plan] Không đọc được ${PLAN_SOURCE} cho user ${userId}: ${(e && e.message) || e}`);
  }
  if (!rawPlan) {
    try {
      const u = await sb.get(`/auth/v1/admin/users/${encodeURIComponent(userId)}`);
      rawPlan = (u && u.user_metadata && u.user_metadata.subscription_plan) || null;
    } catch (e) {
      console.warn(`[Plan] Không đọc được auth user ${userId}: ${(e && e.message) || e}`);
    }
  }
  const plan = normalizePlan(rawPlan);
  if (plan !== 'free' && isExpired(subscriptionEnd)) return 'free';
  return plan;
}

// ---------------------------------------------------------------------------
// Matching ad với follow (xấp xỉ search — xem NOTES.md)
// ---------------------------------------------------------------------------
/** Bỏ dấu tiếng Việt + thường hóa (giống asciifolding của ES): giá -> gia, Đ -> d. */
function normalizeText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Text dùng để khớp: text + headline + description + page_name (+ normalized_text nếu có). */
function adSearchText(ad) {
  return normalizeText(
    [ad.text, ad.headline, ad.description, ad.page_name, ad.normalized_text].filter(Boolean).join(' ')
  );
}

/**
 * Khớp từ khóa — CHỈ KHỚP CỤM ĐÚNG (phrase), không fallback token-AND như search.
 * Lý do: báo đẩy cần chính xác — token-AND từng gây spam sai nghĩa ("ĐỒNG GIÁ"
 * khớp "Đồng hồ ... giảm giá", PR #75 đã sửa ở search). Cụm 1 từ thì phải khớp
 * dạng từ độc lập (tránh "ao" khớp "bao"/"cao").
 */
function matchesKeyword(ad, queryText) {
  const q = normalizeText(queryText);
  if (!q) return true; // follow không có text -> chỉ lọc theo country/industry/spend
  const hay = adSearchText(ad);
  if (!hay) return false;
  const tokens = q.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1) {
    const words = new Set(hay.split(/[^a-z0-9]+/).filter(Boolean));
    return words.has(tokens[0]);
  }
  return hay.includes(q); // cụm nhiều từ phải xuất hiện liền nhau, đúng thứ tự
}

/** Khớp tên page: chứa tên (không phân biệt hoa/thường, không dấu). */
function matchesPage(ad, pageName) {
  const hay = normalizeText(ad.page_name);
  const q = normalizeText(pageName);
  return Boolean(hay && q) && hay.includes(q);
}

/** Lọc có cấu trúc: country / industry / spend (khớp chính xác giá trị đã lưu). */
function matchesStructured(ad, filters) {
  if (!filters) return true;
  if (filters.country) {
    const c = String(filters.country).trim().toLowerCase();
    if (c === 'other') {
      if (!ad.filter_signals || ad.filter_signals.is_other !== true) return false;
    } else if (c) {
      const list = Array.isArray(ad.countries_lower) ? ad.countries_lower : [];
      if (!list.map((x) => String(x).toLowerCase()).includes(c)) return false;
    }
  }
  if (filters.industry && ad.industry !== String(filters.industry).trim()) return false;
  if (filters.estimated_spend) {
    const want = String(filters.estimated_spend).trim().toUpperCase().replace(/_/g, ' ');
    if (String(ad.estimated_spend || '').toUpperCase() !== want) return false;
  }
  return true;
}

/** Ad nổi bật = có tín hiệu win: đang được nhân bản, hoặc score cao, hoặc đã
 * vào cờ winner/scale của FULL. Thỏa BẤT KỲ điều kiện nào là đủ. */
function isNotableAd(ad) {
  if (!ad) return false;
  const dup = typeof ad.duplicate_group_size === 'number' ? ad.duplicate_group_size : 0;
  if (dup >= NOTABLE_MIN_DUPLICATES) return true;
  const score = typeof ad.score === 'number' ? ad.score : 0;
  if (score >= NOTABLE_MIN_SCORE) return true;
  const fs = ad.filter_signals || {};
  return fs.is_weekly_winner === true || fs.is_ready_to_scale === true;
}

/** Lý do nổi bật — dòng ngắn hiện trong tin nhắn. Lấy lý do đầu tiên thỏa,
 * theo thứ tự: nhân bản -> score -> cờ winner/scale. Ad thường -> null. */
function notableReason(ad) {
  if (!isNotableAd(ad)) return null;
  const dup = typeof ad.duplicate_group_size === 'number' ? ad.duplicate_group_size : 0;
  if (dup >= NOTABLE_MIN_DUPLICATES) return `🔥 Đang nhân bản: ${dup} bản`;
  const score = typeof ad.score === 'number' ? ad.score : 0;
  if (score >= NOTABLE_MIN_SCORE) return `Điểm ${score}`;
  const fs = ad.filter_signals || {};
  if (fs.is_weekly_winner === true) return 'Winner tuần';
  if (fs.is_ready_to_scale === true) return 'Sẵn sàng scale';
  return null;
}

/** Cờ "chỉ báo ad nổi bật" của 1 follow: cột `only_notable` có giá trị thì
 * theo cột; follow cũ (chưa có cột / null) thì từ khóa mặc định true,
 * page mặc định false. */
function onlyNotableForFollow(follow) {
  return follow.only_notable ?? (follow.kind === 'keyword');
}

function matchesFollow(ad, follow) {
  const f = follow.filters || {};
  if (!matchesStructured(ad, f)) return false;
  if (follow.kind === 'page') {
    if (!matchesPage(ad, f.page_name || follow.label || '')) return false;
  } else if (!matchesKeyword(ad, f.text || '')) {
    return false;
  }
  // Cổng "chỉ báo ad nổi bật": follow bật chế độ này mà ad không nổi bật thì
  // không khớp. Mặc định theo kind (từ khóa true / page false) khi follow cũ
  // chưa có cột only_notable — xem onlyNotableForFollow().
  if (onlyNotableForFollow(follow) && !isNotableAd(ad)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Mongo: lấy ad mới trong cửa watermark (1 query duy nhất cho cả lần chạy)
// ---------------------------------------------------------------------------
function buildWindowQuery(watermarkMs) {
  return {
    first_seen: { $gt: watermarkMs },
    is_group_rep: true, // như search: chỉ lấy đại diện nhóm, tránh báo trùng 13 bản của 1 ad
    creative_rank: { $in: [0, 1, 2] }, // như search: chặn cờ bạc/spam (rank 3/4)
  };
}

const ADS_PROJECTION = {
  _id: 0,
  ad_archive_id: 1,
  text: 1,
  headline: 1,
  description: 1,
  page_name: 1,
  normalized_text: 1,
  first_seen: 1,
  start_date: 1,
  industry: 1,
  estimated_spend: 1,
  countries_lower: 1,
  duplicate_group_size: 1, // cổng "chỉ báo ad nổi bật": đang nhân bản >= 2
  score: 1, // cổng "chỉ báo ad nổi bật": score >= 12
  filter_signals: 1, // is_other + is_weekly_winner + is_ready_to_scale
};

async function fetchWindowAds(col, watermarkMs) {
  const docs = await col
    .find(buildWindowQuery(watermarkMs), { projection: ADS_PROJECTION })
    .sort({ first_seen: -1 })
    .limit(MAX_WINDOW_DOCS)
    .toArray();
  // Lớp phòng thủ thứ 2 (dù query đã lọc): chỉ giữ ad thật sự trong cửa.
  return docs.filter((d) => typeof d.first_seen === 'number' && d.first_seen > watermarkMs);
}

// ---------------------------------------------------------------------------
// Link về trang search đã lọc sẵn (param đúng tên FE dùng: text/country/
// industry/estimated_spend/page_name — xem facebook-ads-search-client.tsx)
// ---------------------------------------------------------------------------
function buildSearchLink(filters) {
  const params = new URLSearchParams();
  if (filters.text) params.set('text', String(filters.text));
  if (filters.country) params.set('country', String(filters.country));
  if (filters.industry) params.set('industry', String(filters.industry));
  if (filters.estimated_spend) params.set('estimated_spend', String(filters.estimated_spend));
  if (filters.page_name) params.set('page_name', String(filters.page_name));
  const qs = params.toString();
  return `${SITE_URL}${SEARCH_PATH}${qs ? `?${qs}` : ''}`;
}

function truncateMsg(text) {
  const chars = Array.from(String(text || ''));
  return chars.length > 4000 ? chars.slice(0, 4000).join('') + '…' : String(text || '');
}

function buildAdMessage(ad, follow) {
  const f = follow.filters || {};
  const reason = notableReason(ad); // ad nổi bật thì có dòng lý do; ad thường thì không
  const lines = [
    `🆕 Ad mới • ${ad.page_name || 'Page'}`,
    reason || null,
    truncateText(ad.text || ad.headline || ad.description || '', 150),
    `Theo dõi: ${follow.label || follow.kind}`,
    `🔗 ${buildSearchLink(f)}`,
  ];
  return truncateMsg(lines.filter(Boolean).join('\n'));
}

/** Digest chi tiết (Unlimited): liệt kê ad, tối đa MAX_ADS_PER_DIGEST ad. */
function buildDigestMessage(groups, totalMatched) {
  const lines = [`📬 Ad mới hôm nay: ${totalMatched} ad mới`];
  for (const g of groups) {
    lines.push(`\n— ${g.follow.label || g.follow.kind} (${g.ads.length} ad)`);
    for (const ad of g.ads.slice(0, MAX_ADS_PER_DIGEST)) {
      // Theo dõi page báo mọi ad mới: dòng lý do là dấu để user biết ad nào
      // đáng xem. Theo dõi từ khóa (chỉ nổi bật) thì mọi ad đều có dòng này.
      const reason = notableReason(ad);
      lines.push(
        `• ${ad.page_name || 'Page'} — ${truncateText(ad.text || ad.headline || '', 80)}${reason ? ` — ${reason}` : ''}`
      );
    }
  }
  lines.push(`\n🔗 Xem trên web: ${buildSearchLink(groups[0].follow.filters || {})}`);
  return truncateMsg(lines.join('\n'));
}

/** Digest tóm tắt (Ultra): ad chi tiết đã gửi riêng từng tin, đây chỉ tóm tắt. */
function buildSummaryMessage(groups, totalMatched, sentDetailCount) {
  const lines = [
    `📬 Tóm tắt: ${totalMatched} ad mới hôm nay (đã gửi ${sentDetailCount} tin chi tiết)`,
  ];
  for (const g of groups) {
    lines.push(`• ${g.follow.label || g.follow.kind}: ${g.ads.length} ad`);
  }
  lines.push(`\n🔗 Xem trên web: ${buildSearchLink(groups[0].follow.filters || {})}`);
  return truncateMsg(lines.join('\n'));
}

/**
 * Gom tin cho 1 user theo plan. Trả tối đa MAX_MSGS_PER_USER tin.
 * groups: [{ follow, ads }] — ads đã dedupe theo ad_archive_id ở tầng gọi.
 */
function buildMessagesForUser(plan, groups, totalMatched) {
  if (plan === 'ultra') {
    const flat = [];
    for (const g of groups) {
      for (const ad of g.ads) flat.push({ ad, follow: g.follow });
    }
    flat.sort((a, b) => (b.ad.first_seen || 0) - (a.ad.first_seen || 0));
    const detail = flat.slice(0, MAX_MSGS_PER_USER - 1);
    const msgs = detail.map(({ ad, follow }) => buildAdMessage(ad, follow));
    msgs.push(buildSummaryMessage(groups, totalMatched, detail.length));
    return msgs;
  }
  // unlimited: đúng 1 digest
  return [buildDigestMessage(groups, totalMatched)];
}

// ---------------------------------------------------------------------------
// Gửi Telegram (pacing + retry 429 + nhận diện 403)
// ---------------------------------------------------------------------------
function createTelegramSender({ botToken, fetchFn = fetch, sleepFn = sleep, nowFn = Date.now }) {
  let lastGlobal = 0;
  const lastByChat = new Map();
  async function sendMessage(chatId, text) {
    const now = nowFn();
    const wait = Math.max(
      0,
      GLOBAL_MIN_INTERVAL_MS - (now - lastGlobal),
      CHAT_MIN_INTERVAL_MS - (now - (lastByChat.get(chatId) || 0))
    );
    if (wait > 0) await sleepFn(wait);
    let res;
    try {
      res = await fetchFn(`${TELEGRAM_API}/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      });
    } catch (e) {
      return { ok: false, networkError: String((e && e.message) || e) };
    }
    const at = nowFn();
    lastGlobal = at;
    lastByChat.set(chatId, at);
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.ok && body && body.ok) {
      return { ok: true, messageId: body.result && body.result.message_id };
    }
    const code = (body && body.error_code) || res.status;
    const retryAfter =
      body && body.parameters && typeof body.parameters.retry_after === 'number'
        ? body.parameters.retry_after
        : null;
    return {
      ok: false,
      code,
      retryAfter,
      description: (body && body.description) || `HTTP ${res.status}`,
    };
  }
  return { sendMessage };
}

async function sendWithRetry(sender, chatId, text, sleepFn = sleep) {
  let lastErr = null;
  for (let attempt = 1; attempt <= SEND_MAX_ATTEMPTS; attempt++) {
    const r = await sender.sendMessage(chatId, text);
    if (r.ok) return { ok: true, attempts: attempt };
    if (r.code === 403) return { ok: false, blocked: true, attempts: attempt };
    lastErr = r;
    if (attempt < SEND_MAX_ATTEMPTS) {
      const waitMs =
        r.code === 429 && r.retryAfter
          ? Math.min(r.retryAfter, MAX_RETRY_AFTER_S) * 1000
          : 1000;
      await sleepFn(waitMs);
    }
  }
  return { ok: false, attempts: SEND_MAX_ATTEMPTS, error: lastErr };
}

// ---------------------------------------------------------------------------
// Supabase: đọc/ghi các bảng alerts
// ---------------------------------------------------------------------------
async function fetchFollows(sb) {
  return sb.get(
    `/rest/v1/alert_follows?select=id,user_id,kind,label,filters,is_active,only_notable,created_at&is_active=eq.true&order=created_at.asc&limit=${SUPABASE_PAGE_LIMIT}`
  );
}

async function fetchLinks(sb) {
  return sb.get(
    `/rest/v1/telegram_links?select=user_id,chat_id,status&status=eq.active&limit=${SUPABASE_PAGE_LIMIT}`
  );
}

async function readWatermark(sb, nowMs) {
  try {
    const rows = await sb.get(
      `/rest/v1/alert_runs?select=watermark_to&error=is.null&order=run_at.desc&limit=1`
    );
    const last = Array.isArray(rows) ? rows[0] : null;
    if (last && last.watermark_to) {
      const ms = Date.parse(last.watermark_to);
      if (!Number.isNaN(ms)) return ms;
    }
  } catch (e) {
    console.warn(`[Watermark] Không đọc được alert_runs, dùng fallback 24h: ${(e && e.message) || e}`);
  }
  return nowMs - WATERMARK_FALLBACK_MS;
}

async function writeRun(sb, row) {
  await sb.post('/rest/v1/alert_runs', row);
}

async function markLinkBlocked(sb, userId) {
  await sb.patch(`/rest/v1/telegram_links?user_id=eq.${encodeURIComponent(userId)}`, {
    status: 'blocked',
  });
}

async function touchLastMessage(sb, userId, nowMs) {
  try {
    await sb.patch(`/rest/v1/telegram_links?user_id=eq.${encodeURIComponent(userId)}`, {
      last_message_at: iso(nowMs),
    });
  } catch (e) {
    console.warn(`[Link] Không cập nhật được last_message_at cho user ${userId}: ${(e && e.message) || e}`);
  }
}

// ---------------------------------------------------------------------------
// Orchestration: 1 lần chạy
// ---------------------------------------------------------------------------
/**
 * deps: { env, sb, adsCollection, telegramFetch, sleepFn, nowFn, log }
 * Trả summary. Throw khi lỗi nghiêm trọng (watermark KHÔNG tiến).
 */
async function runWorker(deps) {
  const { env, sb, adsCollection } = deps;
  const telegramFetch = deps.telegramFetch || fetch;
  const sleepFn = deps.sleepFn || sleep;
  const nowFn = deps.nowFn || Date.now;
  const log = deps.log || console;

  const startedAt = nowFn();
  let watermarkFrom = await readWatermark(sb, startedAt);
  if (env.forceSince) {
    const forced = /^\d+$/.test(env.forceSince) ? Number(env.forceSince) : Date.parse(env.forceSince);
    if (!Number.isNaN(forced)) {
      log.warn(`[Run] ALERTS_FORCE_SINCE: ép watermark bắt đầu = ${iso(forced)} (chỉ dùng test tay)`);
      watermarkFrom = forced;
    } else {
      log.warn(`[Run] ALERTS_FORCE_SINCE không parse được (${env.forceSince}), bỏ qua`);
    }
  }
  const watermarkTo = startedAt;

  let matchesFound = 0;
  let sent = 0;
  let failed = 0;

  try {
    const [follows, links] = await Promise.all([fetchFollows(sb), fetchLinks(sb)]);
    const linksByUser = new Map((links || []).map((l) => [l.user_id, l]));
    log.info(`[Run] ${follows.length} follow active, ${links.length} link Telegram active, cửa ${iso(watermarkFrom)} -> ${iso(watermarkTo)}`);

    // Plan trước, khớp sau: user Free/gói thấp thì bỏ qua luôn, khỏi tốn công khớp.
    const userIds = [...new Set(follows.map((f) => f.user_id).filter((id) => linksByUser.has(id)))];
    const plans = new Map();
    await Promise.all(
      userIds.map(async (uid) => {
        plans.set(uid, await getUserPlan(sb, uid));
      })
    );

    const ads = await fetchWindowAds(adsCollection, watermarkFrom);
    log.info(`[Run] ${ads.length} ad mới trong cửa watermark`);

    // Khớp từng follow, gom theo user.
    const perUser = new Map(); // userId -> { chatId, groups: Map(followId -> {follow, ads}) }
    for (const f of follows) {
      const link = linksByUser.get(f.user_id);
      if (!link) continue; // chưa kết nối Telegram
      const plan = plans.get(f.user_id);
      if (plan !== 'unlimited' && plan !== 'ultra') continue; // Free/gói thấp: bỏ qua
      const matched = ads.filter((ad) => matchesFollow(ad, f)).slice(0, MAX_MATCHES_PER_FOLLOW);
      if (matched.length === 0) continue;
      if (!perUser.has(f.user_id)) {
        perUser.set(f.user_id, { userId: f.user_id, chatId: link.chat_id, plan, groups: [] });
      }
      perUser.get(f.user_id).groups.push({ follow: f, ads: matched });
      matchesFound += matched.length;
    }

    const sender = createTelegramSender({
      botToken: env.telegramBotToken,
      fetchFn: telegramFetch,
      sleepFn,
      nowFn,
    });

    for (const u of perUser.values()) {
      // Unlimited: tối đa 5 follow (cũ nhất trước — follows đã order created_at asc).
      const groups =
        u.plan === 'unlimited' ? u.groups.slice(0, PLAN_UNLIMITED_FOLLOWS) : u.groups;
      // Dedupe ad trùng giữa các follow của cùng 1 user (tính theo ad_archive_id).
      const seen = new Set();
      const dedupedGroups = groups
        .map((g) => ({
          follow: g.follow,
          ads: g.ads.filter((ad) => {
            const key = String(ad.ad_archive_id || '');
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
          }),
        }))
        .filter((g) => g.ads.length > 0);
      const totalMatched = dedupedGroups.reduce((n, g) => n + g.ads.length, 0);
      if (totalMatched === 0) continue;

      const messages = buildMessagesForUser(u.plan, dedupedGroups, totalMatched);
      let userSent = 0;
      for (const text of messages) {
        if (env.dryRun) {
          log.info(`[DryRun] user=${u.userId} plan=${u.plan} chat=${u.chatId} tin: ${truncateText(text, 200)}`);
          continue;
        }
        const r = await sendWithRetry(sender, u.chatId, text, sleepFn);
        if (r.ok) {
          sent++;
          userSent++;
        } else if (r.blocked) {
          failed++;
          log.warn(`[Send] user=${u.userId} bị 403 (chặn bot) -> đánh link blocked, dừng gửi user này`);
          await markLinkBlocked(sb, u.userId).catch((e) =>
            log.warn(`[Send] Không đánh được blocked cho user ${u.userId}: ${(e && e.message) || e}`)
          );
          break; // dừng gửi user này, sang user khác
        } else {
          failed++;
          log.warn(
            `[Send] user=${u.userId} gửi lỗi sau ${r.attempts} lần: ${JSON.stringify(r.error || {})}`
          );
        }
      }
      if (userSent > 0 && !env.dryRun) await touchLastMessage(sb, u.userId, nowFn());
    }
  } catch (e) {
    // Lỗi nghiêm trọng: watermark KHÔNG tiến, ghi run lỗi rồi throw để main exit 1.
    const msg = (e && e.message) || String(e);
    log.error(`[Run] LỖI NGHIÊM TRỌNG, watermark không tiến: ${msg}`);
    try {
      await writeRun(sb, {
        run_at: iso(startedAt),
        watermark_from: iso(watermarkFrom),
        watermark_to: iso(watermarkFrom),
        matches_found: matchesFound,
        sent,
        failed,
        error: msg.slice(0, 500),
      });
    } catch (we) {
      log.error(`[Run] Không ghi được alert_runs lỗi: ${(we && we.message) || we}`);
    }
    throw e;
  }

  if (!env.dryRun) {
    await writeRun(sb, {
      run_at: iso(startedAt),
      watermark_from: iso(watermarkFrom),
      watermark_to: iso(watermarkTo),
      matches_found: matchesFound,
      sent,
      failed,
      error: null,
    });
  } else {
    log.info('[DryRun] Không gửi thật, không ghi alert_runs, watermark không tiến.');
  }

  return { watermarkFrom, watermarkTo, matchesFound, sent, failed, advanced: !env.dryRun };
}

// ---------------------------------------------------------------------------
// main() — chỉ chạy khi gọi trực tiếp `node alerts-worker.js`
// ---------------------------------------------------------------------------
function createMongoCollection(mongoUri) {
  // require lười: test require file này không cần mongodb đã cài.
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(mongoUri);
  return {
    client,
    collection: client.db(MONGO_DB).collection(ADS_COLLECTION),
  };
}

async function main() {
  let env;
  try {
    env = loadEnv();
  } catch (e) {
    console.error(`[Fatal] ${(e && e.message) || e}`);
    process.exitCode = 1;
    return;
  }
  const sb = createSupabaseClient({
    supabaseUrl: env.supabaseUrl,
    serviceRoleKey: env.supabaseServiceRoleKey,
  });
  let mongo = null;
  try {
    mongo = createMongoCollection(env.mongoUri);
    await mongo.client.connect();
    const summary = await runWorker({
      env,
      sb,
      adsCollection: mongo.collection,
    });
    console.log(`[Done] ${JSON.stringify(summary)}`);
  } catch (e) {
    console.error(`[Fatal] ${(e && e.message) || e}`);
    process.exitCode = 1;
  } finally {
    if (mongo) {
      await mongo.client.close().catch(() => {});
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  PLAN_SOURCE,
  PLAN_UNLIMITED_FOLLOWS,
  NOTABLE_MIN_DUPLICATES,
  NOTABLE_MIN_SCORE,
  MAX_MSGS_PER_USER,
  MAX_ADS_PER_DIGEST,
  MAX_MATCHES_PER_FOLLOW,
  MAX_WINDOW_DOCS,
  loadEnv,
  createSupabaseClient,
  getUserPlan,
  normalizePlan,
  isExpired,
  normalizeText,
  adSearchText,
  matchesKeyword,
  matchesPage,
  matchesStructured,
  isNotableAd,
  notableReason,
  onlyNotableForFollow,
  matchesFollow,
  buildWindowQuery,
  fetchWindowAds,
  buildSearchLink,
  buildAdMessage,
  buildDigestMessage,
  buildSummaryMessage,
  buildMessagesForUser,
  createTelegramSender,
  sendWithRetry,
  runWorker,
};
