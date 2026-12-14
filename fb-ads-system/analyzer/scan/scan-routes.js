'use strict';
/**
 * scan-routes.js — HTTP /api/scan/* trên VM.
 *
 * Cổng: route mount SAU checkSpecialHeader của searchApi (x-fb-internal-token).
 * BFF Next.js xác thực Supabase user rồi forward kèm x-scan-user-id (UUID đã
 * xác thực). VM KHÔNG nhận user_id/plan từ body; plan đọc lại từ user_profiles
 * bằng service_role.
 *
 * Envelope: thành công {ok:true,data}; lỗi {ok:false,error:{code,message,details?}}
 * với HTTP thật. Mọi response Cache-Control: no-store.
 */
const { ScanError } = require('./scan-config');
const { createScanEngine } = require('./scan-engine');
const { createScanStore } = require('./scan-store');
const { createScanService } = require('./scan-service');
const { createLandingChecker } = require('./landing-checker');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUserId(req) {
  const id = req.headers && req.headers['x-scan-user-id'];
  if (typeof id !== 'string' || !UUID_RE.test(id.trim())) {
    // Lỗi lập trình BFF, không phải lỗi user (CONTRACT §2/§5).
    throw new ScanError(400, 'SCAN_USER_REQUIRED', 'Thiếu định danh người dùng đã xác thực.');
  }
  return id.trim();
}
// ID là chuỗi mờ với FE; DB hiện dùng uuid nên dạng khác chắc chắn không tồn tại => 404.
function requireUuidParam(v, code) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(v || '')) || !UUID_RE.test(String(v))) {
    throw new ScanError(404, code, 'Không tìm thấy.');
  }
  return String(v);
}

function sendError(res, e) {
  if (e instanceof ScanError) {
    return res.status(e.status).json({
      ok: false,
      error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) },
    });
  }
  console.error('[Scan] Lỗi không lường:', e && e.stack || e);
  return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Lỗi hệ thống, thử lại sau.' } });
}

/** deps: { adsCol, esClient, index, helpers, service? (test), env? } */
function mountScanRoutes(app, deps) {
  const env = deps.env || process.env;
  let service = deps.service || null;
  if (!service) {
    const store = createScanStore({
      supabaseUrl: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
    });
    if (store) {
      service = createScanService({
        store,
        engine: createScanEngine({ esClient: deps.esClient, index: deps.index, adsCol: deps.adsCol, helpers: deps.helpers, env }),
        landingChecker: createLandingChecker(),
      });
    }
  }
  const disabled = ['0', 'false', 'off'].includes(String(env.SCAN_ENGINE || '').trim().toLowerCase());

  const wrap = (fn, status = 200) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (disabled) throw new ScanError(503, 'SCAN_ENGINE_UNAVAILABLE', 'Bộ quét đang tạm tắt trên máy chủ.');
      if (!service) throw new ScanError(500, 'SCAN_NOT_CONFIGURED', 'Bộ quét chưa được cấu hình trên máy chủ.');
      if (Number(req.headers['content-length']) > 64 * 1024) {
        throw new ScanError(413, 'PAYLOAD_TOO_LARGE', 'Dữ liệu gửi lên quá lớn.');
      }
      const out = await fn(requireUserId(req), req);
      // runManual trả {httpStatus,data}; các route khác trả data thẳng.
      if (out && out.httpStatus && out.data) return res.status(out.httpStatus).json({ ok: true, data: out.data });
      return res.status(status).json({ ok: true, data: out });
    } catch (e) { return sendError(res, e); }
  };

  app.get('/api/scan/meta', wrap((u) => service.meta(u)));
  app.get('/api/scan/quota', wrap((u) => service.quota(u)));
  app.get('/api/scan/sets', wrap((u) => service.listSets(u)));
  app.post('/api/scan/sets', wrap((u, req) => service.createSet(u, req.body || {}), 201));
  app.get('/api/scan/sets/:id', wrap((u, req) => service.getSet(u, requireUuidParam(req.params.id, 'SCAN_SET_NOT_FOUND'))));
  app.patch('/api/scan/sets/:id', wrap((u, req) => service.updateSet(u, requireUuidParam(req.params.id, 'SCAN_SET_NOT_FOUND'), req.body || {})));
  app.delete('/api/scan/sets/:id', wrap((u, req) => service.deleteSet(u, requireUuidParam(req.params.id, 'SCAN_SET_NOT_FOUND'))));
  app.post('/api/scan/sets/:id/run', wrap((u, req) => service.runManual(
    u, requireUuidParam(req.params.id, 'SCAN_SET_NOT_FOUND'), req.body || {})));
  app.get('/api/scan/sets/:id/runs', wrap((u, req) => service.listRuns(
    u, requireUuidParam(req.params.id, 'SCAN_SET_NOT_FOUND'),
    req.query.limit === undefined ? undefined : Number(req.query.limit),
    req.query.before || null)));
  app.get('/api/scan/runs/:id', wrap((u, req) => service.getRun(u, requireUuidParam(req.params.id, 'SCAN_RUN_NOT_FOUND'))));
  return { configured: !!service && !disabled };
}

module.exports = { mountScanRoutes, requireUserId };
