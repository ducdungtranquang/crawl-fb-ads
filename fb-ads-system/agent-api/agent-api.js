'use strict';

/**
 * agent-api.js — API phía server cho Ads Spy Agent (Electron app).
 *
 * Endpoints:
 *   GET  /agent/health  — kiểm tra server sống (+ trạng thái R2, chế độ login)
 *   POST /agent/login   — {email,password} → xác thực qua Supabase Auth
 *                         (web ads-spy-tool.tech dùng Supabase) → cấp
 *                         agent token (lưu SHA-256 hash). WEB_LOGIN_URL
 *                         là fallback legacy khi chưa có env Supabase.
 *   GET  /agent/me      — thông tin user + usage hôm nay / cap theo gói
 *   POST /agent/ingest  — batch ≤100 ad → ad mới insert field allowlist
 *                         đã validate vào fb_ads.ads, ad cũ CHỈ
 *                         $max last_seen; cap ngày giữ chỗ atomic ở
 *                         agent_usage trước khi ghi, ghi agent_jobs,
 *                         thumbnail chỉ cho insert thành công
 *
 * Cấu hình CHỈ qua env: MONGO_URI, MONGO_DB (mặc định fb_ads), PORT
 * (mặc định 5003), SUPABASE_URL, SUPABASE_ANON_KEY (cùng giá trị
 * NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY phía FE),
 * WEB_LOGIN_URL (legacy, tùy chọn), AGENT_DAILY_AD_CAP (mặc định
 * 5000), AGENT_CAP_<PLAN> (cap theo gói, 0/-1 = không giới hạn),
 * R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET /
 * R2_PUBLIC_BASE_URL. Không hardcode secret nào trong code.
 *
 * Handler viết dạng framework-agnostic ({headers, body} → {status, body})
 * để unit-test bằng Mongo giả; phần gắn Express ở cuối file.
 */

const {
  validateIngestBatch,
  decideUpsert,
  hashToken,
  issueToken,
  dayKeyVN,
  isTokenValid,
  TOKEN_TTL_MS,
  resolveDailyCap,
  capProfile,
} = require('./lib/validate');
const { createThumbWorker } = require('./lib/thumb-worker');
const { getR2Status } = require('./lib/r2');

const DEFAULT_DAILY_CAP = 5000;
const UPSTREAM_TIMEOUT_MS = 10000;
// Rate limit mặc định (có thể đổi): login 20 lần/15 phút theo IP+email;
// ingest 120 request/phút theo email — app gửi batch 100 TUẦN TỰ (mỗi
// batch là 100 lần đọc/ghi Mongo) nên nhịp thật thấp hơn nhiều mức này,
// giới hạn chỉ chặn vòng lặp request. In-memory: đủ cho 1 process;
// chạy nhiều instance thì cần store chung hoặc giới hạn ở proxy.
const RATE_LIMITS = {
  login: { limit: 20, windowMs: 15 * 60 * 1000 },
  ingest: { limit: 120, windowMs: 60 * 1000 },
};

/** Fixed-window rate limiter trong bộ nhớ. check() tiêu 1 lượt nếu còn. */
function createRateLimiter() {
  const buckets = new Map();
  return {
    check(key, { limit, windowMs }, now) {
      if (buckets.size > 10000) {
        for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
      }
      let b = buckets.get(key);
      if (!b || now >= b.resetAt) {
        b = { count: 0, resetAt: now + windowMs };
        buckets.set(key, b);
      }
      if (b.count >= limit) return { ok: false, retryAfterMs: b.resetAt - now };
      b.count++;
      return { ok: true, retryAfterMs: 0 };
    },
  };
}

/** IP client sau tunnel/proxy (chỉ để chia bucket rate limit, không phải auth). */
function clientIp(req) {
  const h = (req && req.headers) || {};
  const fwd = h['cf-connecting-ip'] || h['x-real-ip'] || h['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim().slice(0, 64);
  return (req && req.ip) || 'unknown';
}

function bearerToken(headers) {
  const header = (headers && (headers.authorization || headers.Authorization)) || '';
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : null;
}

/**
 * Tạo bộ handler.
 * deps: { db (Mongo Db), thumbWorker?, dailyCap?, supabaseUrl?,
 *         supabaseAnonKey?, webLoginUrl?, env?, fetchImpl? }
 * Chế độ login: Supabase (khi có đủ SUPABASE_URL + SUPABASE_ANON_KEY)
 * là đường chính; WEB_LOGIN_URL chỉ là fallback legacy khi chưa có
 * env Supabase; không có cả hai → /agent/login trả 501.
 */
function createHandlers({
  db,
  thumbWorker = null,
  dailyCap = DEFAULT_DAILY_CAP,
  supabaseUrl = null,
  supabaseAnonKey = null,
  webLoginUrl = null,
  env = process.env,
  fetchImpl = null,
  nowImpl = Date.now,
  rateLimits = RATE_LIMITS,
  upstreamTimeoutMs = UPSTREAM_TIMEOUT_MS,
} = {}) {
  if (!db) throw new Error('createHandlers cần db (Mongo Db)');
  const adsCol = db.collection('ads');
  const tokensCol = db.collection('agent_tokens');
  const jobsCol = db.collection('agent_jobs');
  const usageCol = db.collection('agent_usage');
  const limiter = createRateLimiter();
  const doFetch = fetchImpl || fetch;
  const sbUrl = supabaseUrl ? String(supabaseUrl).replace(/\/+$/, '') : null;
  const loginMode = sbUrl && supabaseAnonKey ? 'supabase' : (webLoginUrl ? 'web_login_url' : null);

  /** Cap ad/ngày cho user theo gói trong profile (Infinity = không giới hạn). */
  function capForUser(profile) {
    return resolveDailyCap(profile, env, dailyCap);
  }

  /** Fetch upstream (Supabase/legacy) với timeout, không treo process. */
  async function fetchUpstream(url, opts = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), upstreamTimeoutMs);
    try {
      return await doFetch(url, { ...opts, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function auth(req) {
    const token = bearerToken(req.headers);
    if (!token) return null;
    const doc = await tokensCol.findOne({ token_hash: hashToken(token) });
    if (!doc || !isTokenValid(doc, nowImpl())) return null;
    // Cập nhật last_used (không chặn response nếu lỗi)
    tokensCol.updateOne({ _id: doc._id }, { $set: { last_used: nowImpl() } }).catch(() => {});
    return { userId: doc.user_id, email: doc.email, profile: doc.profile || null };
  }

  async function jobsUsed(email, day) {
    const rows = await jobsCol.aggregate([
      { $match: { email, day } },
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]).toArray();
    return rows.length > 0 ? rows[0].total : 0;
  }

  /** Usage hôm nay: agent_usage là nguồn chính; chưa có doc thì đọc agent_jobs. */
  async function usedToday(email, day = dayKeyVN(nowImpl())) {
    const doc = await usageCol.findOne({ email, day });
    if (doc && typeof doc.count === 'number') return doc.count;
    return jobsUsed(email, day);
  }

  /**
   * Tạo doc usage {email, day} nếu chưa có, khởi tạo count từ agent_jobs
   * của hôm nay — deploy giữa ngày không reset quota đã dùng theo cách
   * đếm cũ. Race tạo doc: unique index {email, day} chặn bản trùng
   * (11000 → bỏ qua, doc thắng race là doc dùng chung).
   */
  async function ensureUsage(email, day, now) {
    const existing = await usageCol.findOne({ email, day });
    if (existing) return existing;
    const seed = await jobsUsed(email, day);
    try {
      await usageCol.insertOne({
        email, day, count: seed, seeded_from_jobs: seed, created_at: now, updated_at: now,
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
    return usageCol.findOne({ email, day });
  }

  /**
   * Giữ chỗ quota ATOMIC trước khi ghi ad nào (fail-closed: lỗi giữa
   * batch không hoàn quota). Update có điều kiện count <= cap - n nên
   * request song song không bao giờ vượt cap; không giữ được toàn bộ
   * thì thử lại đúng phần còn lại, tối đa vài vòng. Gói không giới hạn
   * vẫn $inc usage để audit. Trả { accepted, usedAfter }.
   */
  async function reserveQuota(email, day, cap, want, now) {
    await ensureUsage(email, day, now);
    if (!Number.isFinite(cap)) {
      const doc = await usageCol.findOneAndUpdate(
        { email, day },
        { $inc: { count: want }, $set: { updated_at: now } },
        { returnDocument: 'after' },
      );
      const after = doc && doc.value !== undefined ? doc.value : doc;
      return { accepted: want, usedAfter: after ? after.count : want };
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const doc = await usageCol.findOne({ email, day });
      const used = doc && typeof doc.count === 'number' ? doc.count : cap;
      const n = Math.min(want, Math.max(0, cap - used));
      if (n === 0) return { accepted: 0, usedAfter: used };
      const res = await usageCol.findOneAndUpdate(
        { email, day, count: { $lte: cap - n } },
        { $inc: { count: n }, $set: { updated_at: now } },
        { returnDocument: 'after' },
      );
      const after = res && res.value !== undefined ? res.value : res;
      if (after) return { accepted: n, usedAfter: after.count };
      // Request song song vừa lấy quota trước → đọc lại và thử phần còn lại.
    }
    const doc = await usageCol.findOne({ email, day });
    return { accepted: 0, usedAfter: doc && typeof doc.count === 'number' ? doc.count : cap };
  }

  return {
    /** GET /agent/health */
    async health() {
      return {
        status: 200,
        body: {
          ok: true,
          service: 'agent-api',
          r2: getR2Status(),
          thumb: thumbWorker ? thumbWorker.stats() : null,
          login_configured: !!loginMode,
          login_mode: loginMode,
        },
      };
    },

    /**
     * POST /agent/login — xác thực tài khoản ads-spy-tool.tech.
     * Đường chính: Supabase Auth (POST /auth/v1/token?grant_type=password).
     * Đăng nhập thành công thì thử lấy profile từ bảng `profiles`
     * (best-effort — lỗi profile không làm hỏng login) để lưu kèm token
     * phục vụ cap theo gói. Fallback legacy: forward WEB_LOGIN_URL khi
     * chưa có env Supabase. Không có cả hai → 501.
     */
    async login(req) {
      const body = req.body || {};
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email || !password) {
        return { status: 400, body: { error: 'Thiếu email hoặc mật khẩu' } };
      }
      const rl = limiter.check('login:' + clientIp(req) + '|' + email, rateLimits.login, nowImpl());
      if (!rl.ok) {
        return { status: 429, body: { error: 'Đăng nhập quá nhiều lần, thử lại sau', retry_after_ms: rl.retryAfterMs } };
      }
      if (!loginMode) {
        return {
          status: 501,
          body: { error: 'Server chưa cấu hình SUPABASE_URL/SUPABASE_ANON_KEY — chưa thể xác thực tài khoản web. Liên hệ quản trị viên.' },
        };
      }

      let userId;
      let userEmail;
      let profile = null;

      if (loginMode === 'supabase') {
        let res;
        try {
          res = await fetchUpstream(`${sbUrl}/auth/v1/token?grant_type=password`, {
            method: 'POST',
            headers: { apikey: supabaseAnonKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
          });
        } catch {
          return { status: 502, body: { error: 'Không gọi được dịch vụ đăng nhập của web' } };
        }
        if (res.status === 400 || res.status === 401) {
          // Không lộ chi tiết lỗi của Supabase ra client.
          return {
            status: 401,
            body: { success: false, message: 'Sai email hoặc mật khẩu', error: 'Sai email hoặc mật khẩu' },
          };
        }
        if (!res.ok) {
          return { status: 502, body: { error: 'Dịch vụ đăng nhập của web đang lỗi, thử lại sau' } };
        }
        let data = {};
        try { data = await res.json(); } catch { /* body rỗng → coi như lỗi phía dưới */ }
        const sbUser = data.user && typeof data.user === 'object' ? data.user : {};
        if (!sbUser.id || typeof data.access_token !== 'string' || !data.access_token) {
          return { status: 502, body: { error: 'Dịch vụ đăng nhập của web đang lỗi, thử lại sau' } };
        }
        userId = sbUser.id;
        userEmail = String(sbUser.email || email).toLowerCase();

        // Lấy profile (chứa thông tin gói nếu có) — best-effort, không chặn login.
        if (data.access_token && sbUser.id) {
          try {
            const pres = await fetchUpstream(
              `${sbUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(sbUser.id)}&select=*`,
              { headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${data.access_token}` } },
            );
            if (pres.ok) {
              const rows = await pres.json();
              const row = Array.isArray(rows) ? rows[0] : rows;
              profile = capProfile(row);
            }
          } catch { /* profile lỗi → vẫn đăng nhập bình thường */ }
        }
      } else {
        // Fallback legacy: forward {email,password} tới WEB_LOGIN_URL của web.
        let res;
        try {
          res = await fetchUpstream(webLoginUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
          });
        } catch (err) {
          return { status: 502, body: { error: `Không gọi được dịch vụ đăng nhập của web (${err.message})` } };
        }
        if (!res.ok) {
          return { status: 401, body: { error: 'Email hoặc mật khẩu không đúng' } };
        }
        let webUser = {};
        try { webUser = await res.json(); } catch { /* body rỗng → thiếu định danh, từ chối ở dưới */ }
        userId = webUser.user_id || webUser.userId || webUser.id || null;
        if (!userId) {
          return { status: 502, body: { error: 'Dịch vụ đăng nhập của web đang lỗi, thử lại sau' } };
        }
        userEmail = String(webUser.email || email).toLowerCase();
      }

      const { token, tokenHash } = issueToken();
      const now = nowImpl();
      const expiresAt = now + TOKEN_TTL_MS;
      await tokensCol.insertOne({
        token_hash: tokenHash,
        user_id: userId,
        email: userEmail,
        profile,
        created_at: now,
        last_used: now,
        expires_at: expiresAt,
      });
      return { status: 200, body: { token, email: userEmail, user_id: userId, expires_at: expiresAt } };
    },

    /** GET /agent/me — cap tính theo gói trong profile (nếu có). */
    async me(req) {
      const a = await auth(req);
      if (!a) return { status: 401, body: { error: 'Token không hợp lệ' } };
      const used = await usedToday(a.email);
      const cap = capForUser(a.profile);
      const unlimited = !Number.isFinite(cap);
      return {
        status: 200,
        body: {
          email: a.email,
          user_id: a.userId,
          used_today: used,
          daily_cap: unlimited ? null : cap,
          remaining: unlimited ? null : Math.max(0, cap - used),
          unlimited,
        },
      };
    },

    /**
     * POST /agent/ingest — nhận batch ad. Ad mới: insert allowlist đã
     * validate. Ad cũ: chỉ $max last_seen (xem decideUpsert). Quota
     * được giữ chỗ atomic TRƯỚC khi ghi; lỗi giữa batch không hoàn
     * quota (fail-closed). Thumbnail chỉ enqueue khi insert thành công.
     * Body: { keyword?, ads: [...] }
     * Response.accepted = số phần tử ĐẦU batch đã tiêu thụ (gồm ad
     * không hợp lệ bị loại vĩnh viễn trước điểm cắt quota) để hàng đợi
     * của app slice đúng phần còn lại; processed = số ad hợp lệ đã
     * tính quota.
     */
    async ingest(req) {
      const a = await auth(req);
      if (!a) return { status: 401, body: { error: 'Token không hợp lệ' } };

      const now = nowImpl();
      const rl = limiter.check('ingest:' + a.email, rateLimits.ingest, now);
      if (!rl.ok) {
        return { status: 429, body: { error: 'Gửi quá nhiều request, thử lại sau', retry_after_ms: rl.retryAfterMs } };
      }

      const v = validateIngestBatch(req.body, now);
      if (!v.ok) return { status: 400, body: { error: v.errors.join('; ') } };

      const day = dayKeyVN(now);
      const cap = capForUser(a.profile);
      const reservation = await reserveQuota(a.email, day, cap, v.ads.length, now);
      if (reservation.accepted === 0) {
        return {
          status: 429,
          body: {
            error: 'Đã đạt giới hạn ' + cap + ' ad/ngày. Quota sẽ reset vào ngày mai.',
            used_today: reservation.usedAfter,
            daily_cap: cap,
            remaining: 0,
          },
        };
      }

      const keyword = req.body && typeof req.body.keyword === 'string' && req.body.keyword.trim()
        ? req.body.keyword.slice(0, 200) : null;
      const acceptedAds = v.ads.slice(0, reservation.accepted);
      const truncated = reservation.accepted < v.ads.length;
      const consumed = truncated ? v.indices[reservation.accepted - 1] + 1 : v.total;
      let inserted = 0;
      let updated = 0;

      for (const ad of acceptedAds) {
        const existing = await adsCol.findOne({ ad_archive_id: ad.ad_archive_id });
        const decision = decideUpsert(existing, ad, { keyword, now });
        if (decision.action === 'insert') {
          try {
            await adsCol.insertOne(decision.doc);
            inserted++;
            // Chỉ insert THÀNH CÔNG mới có thumbnail; duplicate race
            // (11000) không enqueue media của user lên doc thắng race.
            if (thumbWorker) thumbWorker.enqueue(ad);
          } catch (err) {
            if (err.code !== 11000) throw err;
            await adsCol.updateOne(
              { ad_archive_id: ad.ad_archive_id },
              { $max: { last_seen: now } },
            );
            updated++;
          }
        } else {
          await adsCol.updateOne({ ad_archive_id: ad.ad_archive_id }, decision.update);
          updated++;
        }
      }

      await jobsCol.insertOne({
        email: a.email,
        user_id: a.userId,
        day,
        keyword,
        count: acceptedAds.length,
        inserted,
        updated,
        created_at: now,
      });

      return {
        status: 200,
        body: {
          ok: true,
          accepted: consumed,
          processed: acceptedAds.length,
          inserted,
          updated,
          rejected: v.errors.length,
          errors: v.errors.slice(0, 10),
          truncated,
          remaining: Number.isFinite(cap) ? Math.max(0, cap - reservation.usedAfter) : null,
        },
      };
    },
  };
}

/** Khởi động server thật (Express + MongoDB). Chỉ chạy khi gọi trực tiếp. */
async function startServer() {
  const express = require('express');
  const { MongoClient } = require('mongodb');

  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    console.error('❌ Thiếu env MONGO_URI. Xem .env.example.');
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 5003;
  const dbName = process.env.MONGO_DB || 'fb_ads';
  const dailyCap = Number(process.env.AGENT_DAILY_AD_CAP) > 0
    ? Math.floor(Number(process.env.AGENT_DAILY_AD_CAP)) : DEFAULT_DAILY_CAP;
  const supabaseUrl = process.env.SUPABASE_URL || null;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || null;
  const webLoginUrl = process.env.WEB_LOGIN_URL || null;

  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db(dbName);

  // Index giống crawler (ads.ad_archive_id unique) + index cho agent collections.
  await db.collection('ads').createIndex({ ad_archive_id: 1 }, { unique: true });
  await db.collection('agent_tokens').createIndex({ token_hash: 1 }, { unique: true });
  await db.collection('agent_jobs').createIndex({ email: 1, day: 1 });
  await db.collection('agent_usage').createIndex({ email: 1, day: 1 }, { unique: true });

  const thumbWorker = createThumbWorker({ adsCol: db.collection('ads'), concurrency: 3 });
  const handlers = createHandlers({ db, thumbWorker, dailyCap, supabaseUrl, supabaseAnonKey, webLoginUrl, env: process.env });

  const app = express();
  app.use(express.json({ limit: '8mb' }));
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn({ headers: req.headers, body: req.body, params: req.params, ip: req.ip });
      res.status(out.status).json(out.body);
    } catch (err) {
      console.error('[agent-api] Lỗi handler:', err);
      res.status(500).json({ error: 'Lỗi server nội bộ' });
    }
  };
  app.get('/agent/health', wrap(handlers.health));
  app.post('/agent/login', wrap(handlers.login));
  app.get('/agent/me', wrap(handlers.me));
  app.post('/agent/ingest', wrap(handlers.ingest));

  app.listen(port, () => {
    console.log(`🚀 agent-api chạy ở cổng ${port} (DB ${dbName}, cap mặc định ${dailyCap} ad/user/ngày)`);
    if (supabaseUrl && supabaseAnonKey) {
      console.log('   Đăng nhập: Supabase Auth (SUPABASE_URL + SUPABASE_ANON_KEY đã cấu hình)');
    } else if (webLoginUrl) {
      console.log('   Đăng nhập: fallback WEB_LOGIN_URL (chưa có env Supabase)');
    } else {
      console.log('   Đăng nhập: CHƯA cấu hình SUPABASE_URL/SUPABASE_ANON_KEY — /agent/login trả 501');
    }
    const r2 = getR2Status();
    console.log(`   R2: ${r2.enabled ? `bật (bucket ${r2.bucket})` : `tắt (${r2.reason}) — thumbnail sẽ là null/video tạm`}`);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('❌ agent-api dừng vì lỗi:', err);
    process.exit(1);
  });
}

module.exports = { createHandlers, startServer, createRateLimiter, DEFAULT_DAILY_CAP, RATE_LIMITS, UPSTREAM_TIMEOUT_MS };
