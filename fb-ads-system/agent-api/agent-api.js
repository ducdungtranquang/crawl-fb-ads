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
 *   POST /agent/ingest  — batch ≤100 ad → upsert vào fb_ads.ads
 *                         đúng shape crawler, ghi agent_jobs,
 *                         enqueue thumbnail worker (R2 phía server)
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
  applyDailyCap,
  resolveDailyCap,
  capProfile,
} = require('./lib/validate');
const { createThumbWorker } = require('./lib/thumb-worker');
const { getR2Status } = require('./lib/r2');

const DEFAULT_DAILY_CAP = 5000;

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
} = {}) {
  if (!db) throw new Error('createHandlers cần db (Mongo Db)');
  const adsCol = db.collection('ads');
  const tokensCol = db.collection('agent_tokens');
  const jobsCol = db.collection('agent_jobs');
  const doFetch = fetchImpl || fetch;
  const sbUrl = supabaseUrl ? String(supabaseUrl).replace(/\/+$/, '') : null;
  const loginMode = sbUrl && supabaseAnonKey ? 'supabase' : (webLoginUrl ? 'web_login_url' : null);

  /** Cap ad/ngày cho user theo gói trong profile (Infinity = không giới hạn). */
  function capForUser(profile) {
    return resolveDailyCap(profile, env, dailyCap);
  }

  async function auth(req) {
    const token = bearerToken(req.headers);
    if (!token) return null;
    const doc = await tokensCol.findOne({ token_hash: hashToken(token) });
    if (!doc) return null;
    // Cập nhật last_used (không chặn response nếu lỗi)
    tokensCol.updateOne({ _id: doc._id }, { $set: { last_used: Date.now() } }).catch(() => {});
    return { userId: doc.user_id, email: doc.email, profile: doc.profile || null };
  }

  async function usedToday(email) {
    const day = dayKeyVN();
    const rows = await jobsCol.aggregate([
      { $match: { email, day } },
      { $group: { _id: null, total: { $sum: '$count' } } },
    ]).toArray();
    return rows.length > 0 ? rows[0].total : 0;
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
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) {
        return { status: 400, body: { error: 'Thiếu email hoặc mật khẩu' } };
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
          res = await doFetch(`${sbUrl}/auth/v1/token?grant_type=password`, {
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
        userId = sbUser.id || email;
        userEmail = String(sbUser.email || email).toLowerCase();

        // Lấy profile (chứa thông tin gói nếu có) — best-effort, không chặn login.
        if (data.access_token && sbUser.id) {
          try {
            const pres = await doFetch(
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
          res = await doFetch(webLoginUrl, {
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
        try { webUser = await res.json(); } catch { /* web trả rỗng vẫn coi như OK nếu 200 */ }
        userId = webUser.user_id || webUser.userId || webUser.id || email;
        userEmail = String(webUser.email || email).toLowerCase();
      }

      const { token, tokenHash } = issueToken();
      const now = Date.now();
      await tokensCol.insertOne({
        token_hash: tokenHash,
        user_id: userId,
        email: userEmail,
        profile,
        created_at: now,
        last_used: now,
      });
      return { status: 200, body: { token, email: userEmail, user_id: userId } };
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
     * POST /agent/ingest — nhận batch ad, upsert vào fb_ads.ads.
     * Body: { keyword?, ads: [...] }
     */
    async ingest(req) {
      const a = await auth(req);
      if (!a) return { status: 401, body: { error: 'Token không hợp lệ' } };

      const v = validateIngestBatch(req.body);
      if (!v.ok) return { status: 400, body: { error: v.errors.join('; ') } };

      const used = await usedToday(a.email);
      const cap = capForUser(a.profile);
      const capResult = applyDailyCap(used, cap, v.ads.length);
      if (capResult.accepted === 0) {
        return {
          status: 429,
          body: {
            error: `Đã đạt giới hạn ${cap} ad/ngày. Quota sẽ reset vào ngày mai.`,
            used_today: used,
            daily_cap: cap,
            remaining: 0,
          },
        };
      }

      const keyword = req.body && req.body.keyword ? String(req.body.keyword).slice(0, 200) : null;
      const acceptedAds = v.ads.slice(0, capResult.accepted);
      const now = Date.now();
      let inserted = 0;
      let updated = 0;

      for (const ad of acceptedAds) {
        const existing = await adsCol.findOne({ ad_archive_id: ad.ad_archive_id });
        const decision = decideUpsert(existing, ad, { keyword, contributor: a.email, now });
        if (decision.action === 'insert') {
          try {
            await adsCol.insertOne(decision.doc);
            inserted++;
          } catch (err) {
            if (err.code !== 11000) throw err; // trùng khóa do race → coi như update
            updated++;
          }
        } else {
          await adsCol.updateOne({ ad_archive_id: ad.ad_archive_id }, decision.update);
          updated++;
        }
        if (decision.needsThumbnail && thumbWorker) {
          thumbWorker.enqueue(ad);
        }
      }

      await jobsCol.insertOne({
        email: a.email,
        user_id: a.userId,
        day: dayKeyVN(now),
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
          accepted: acceptedAds.length,
          inserted,
          updated,
          rejected: v.errors.length,
          errors: v.errors.slice(0, 10),
          truncated: capResult.truncated,
          // Infinity (gói không giới hạn) → null khi serialize JSON
          remaining: Number.isFinite(capResult.remaining) ? capResult.remaining : null,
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

  const thumbWorker = createThumbWorker({ adsCol: db.collection('ads'), concurrency: 3 });
  const handlers = createHandlers({ db, thumbWorker, dailyCap, supabaseUrl, supabaseAnonKey, webLoginUrl, env: process.env });

  const app = express();
  app.use(express.json({ limit: '8mb' }));
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn({ headers: req.headers, body: req.body, params: req.params });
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

module.exports = { createHandlers, startServer, DEFAULT_DAILY_CAP };
