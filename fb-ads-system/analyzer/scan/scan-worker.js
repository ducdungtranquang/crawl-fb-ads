'use strict';
/**
 * scan-worker.js — One-shot sau FULL cho bộ quét. Cron gọi, chạy xong thoát.
 *   node scan/scan-worker.js            # chạy thật
 *   node scan/scan-worker.js --dry-run  # chỉ log, không ghi DB, không Telegram
 * (SCAN_DRY_RUN=1 tương đương --dry-run.)
 *
 * Luật (CONTRACT §7-§9):
 *  - Chỉ bộ is_active=true của gói trả phí (đọc lại plan lúc chạy); bộ
 *    telegram_enabled=false vẫn có run lịch sử, không gửi.
 *  - Idempotent theo (bộ, data_analyzed_at): chạy lại cùng mốc FULL không tạo
 *    run/báo trùng. Run failed cùng mốc được chạy lại.
 *  - 1 digest text/bộ/lần chạy, chỉ new+renotified, trần tin/ngày theo gói
 *    (Asia/Ho_Chi_Minh, RPC nguyên tử). 429 retry theo retry_after, 403 đánh
 *    dấu link blocked và đi tiếp — 1 user lỗi không chết cả job.
 *  - Ảnh: digest text là lõi, link tool có ảnh (xem scan-telegram.js).
 *
 * Env: MONGO_URI, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TELEGRAM_BOT_TOKEN
 * (dry-run không cần bot token), ELASTICSEARCH_URL/INDEX, PUBLIC_APP_URL.
 * Không hardcode secret, không log token/URL Telegram đầy đủ.
 */
const { limitsForPlan, quotaDate } = require('./scan-config');
const { buildDigest } = require('./scan-telegram');

async function runScanWorker(deps) {
  const {
    store, service, engine, telegramSender, sendWithRetryFn,
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowFn = Date.now, log = console, dryRun = false,
    publicAppUrl = 'https://ads-spy-tool.tech',
  } = deps;
  const summary = { sets: 0, ran: 0, skipped: 0, sent: 0, failed: 0, dry_run: dryRun };
  const marks = await engine.getDataMarks();
  if (!marks.analyzed_at) {
    log.warn('[ScanWorker] Không đọc được mốc analyzed_at — không chạy (tránh run không idempotent).');
    return summary;
  }
  const sets = await store.listScheduledSets();
  const planCache = new Map();
  const date = quotaDate(nowFn());

  for (const set of sets) {
    summary.sets++;
    try {
      if (!planCache.has(set.user_id)) planCache.set(set.user_id, await service.getPlan(set.user_id));
      const plan = planCache.get(set.user_id);
      const limits = limitsForPlan(plan);
      if (!limits.scheduled) { summary.skipped++; continue; } // Free/hạ gói: lịch ngừng

      const delivery = set.telegram_enabled ? 'telegram' : 'none';
      const makeNotify = (runId) => async (notifyItems, items, dataMarks) => {
        const text = buildDigest({ set, runId, items: notifyItems, marks: dataMarks, publicAppUrl });
        if (dryRun) {
          log.log(`[ScanWorker][dry-run] Bộ ${set.id} sẽ gửi digest ${notifyItems.length} sản phẩm:\n${text}`);
          return { sent: false };
        }
        const link = await store.getTelegramLink(set.user_id);
        if (!link || link.status !== 'active') {
          await store.logTelegram({ user_id: set.user_id, scan_set_id: set.id, run_id: runId, quota_date: date, status: 'no_link', item_count: notifyItems.length, error: null }).catch(() => {});
          return { sent: false };
        }
        const reserved = await store.reserveTelegram(set.user_id, date, limits.telegram_messages_per_day);
        if (!reserved) {
          await store.logTelegram({ user_id: set.user_id, scan_set_id: set.id, run_id: runId, quota_date: date, status: 'quota_exceeded', item_count: notifyItems.length, error: null }).catch(() => {});
          return { sent: false };
        }
        const res = await sendWithRetryFn(telegramSender, link.chat_id, text, sleepFn);
        if (res.ok) {
          summary.sent++;
          await store.logTelegram({ user_id: set.user_id, scan_set_id: set.id, run_id: runId, quota_date: date, status: 'sent', item_count: notifyItems.length, error: null }).catch(() => {});
          return { sent: true };
        }
        await store.releaseTelegram(set.user_id, date).catch(() => {});
        if (res.blocked) await store.markTelegramBlocked(set.user_id).catch(() => {});
        await store.logTelegram({
          user_id: set.user_id, scan_set_id: set.id, run_id: runId, quota_date: date,
          status: res.blocked ? 'blocked' : 'failed', item_count: notifyItems.length,
          error: String((res.error && (res.error.description || res.error.networkError)) || (res.blocked ? '403 blocked' : 'send failed')).slice(0, 200),
        }).catch(() => {});
        return { sent: false };
      };

      if (dryRun) {
        const r = await service.performRun({
          set, run: null, trigger: 'scheduled', limits, marks, persist: false,
          delivery, notifyHandler: makeNotify(null),
        });
        log.log(`[ScanWorker][dry-run] Bộ ${set.id}: ${r.result_count} kết quả, ${r.new_count} mới, ${r.renotified_count} báo lại, baseline=${r.is_baseline}`);
        summary.ran++;
        continue;
      }

      const started = await store.startScheduledRun({
        set_id: set.id, data_analyzed_at: marks.analyzed_at, data_last_seen_max: marks.last_seen_max,
      });
      if (!started || !started.run || started.existing) { summary.skipped++; continue; }
      await service.performRun({
        set, run: started.run, trigger: 'scheduled', limits, marks,
        delivery, notifyHandler: makeNotify(started.run.id),
      });
      summary.ran++;
    } catch (e) {
      summary.failed++;
      log.warn(`[ScanWorker] Bộ ${set.id} lỗi (đi tiếp bộ khác):`, (e && e.message) || e);
    }
  }
  log.log('[ScanWorker] Xong:', JSON.stringify(summary));
  return summary;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run') || String(process.env.SCAN_DRY_RUN || '') === '1';
  const required = ['MONGO_URI', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', ...(dryRun ? [] : ['TELEGRAM_BOT_TOKEN'])];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`Thiếu biến môi trường: ${missing.join(', ')} (chỉ tên, điền vào .env trên VM).`);

  const { MongoClient } = require('mongodb');
  const { Client } = require('@elastic/elasticsearch');
  const helpers = require('../searchApi');
  const { createTelegramSender, sendWithRetry } = require('../../alerts/alerts-worker');
  const { createScanEngine } = require('./scan-engine');
  const { createScanStore } = require('./scan-store');
  const { createScanService } = require('./scan-service');
  const { createLandingChecker } = require('./landing-checker');

  const client = new MongoClient(process.env.MONGO_URI);
  await client.connect();
  try {
    const adsCol = client.db('fb_ads_analyzer').collection('analyzed_ads');
    const engine = createScanEngine({
      esClient: new Client({ node: process.env.ELASTICSEARCH_URL || 'http://localhost:9200' }),
      index: process.env.ELASTICSEARCH_INDEX || 'fb_ads_analyzer',
      adsCol, helpers,
    });
    const store = createScanStore({
      supabaseUrl: process.env.SUPABASE_URL, serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    });
    const service = createScanService({ store, engine, landingChecker: createLandingChecker() });
    await runScanWorker({
      store, service, engine, dryRun,
      telegramSender: dryRun ? null : createTelegramSender({ botToken: process.env.TELEGRAM_BOT_TOKEN }),
      sendWithRetryFn: sendWithRetry,
      publicAppUrl: process.env.PUBLIC_APP_URL || 'https://ads-spy-tool.tech',
    });
  } finally { await client.close().catch(() => {}); }
}

if (require.main === module) {
  main().catch((e) => { console.error('[ScanWorker] Fatal:', (e && e.message) || e); process.exit(1); });
}

module.exports = { runScanWorker };
