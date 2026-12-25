# Runbook Demand Crawler MVP

## Điều kiện trước khi bật
1. Chốt máy crawler riêng + IP/proxy/profile. Không chạy Playwright trên VM_DB_Core.
2. Rotate secret đã lộ; gắn R2 key nếu muốn thumbnail `.jpg` ngay.
3. Backup Supabase schema và raw `fb_ads` theo quy trình hiện có.
4. Đối chiếu production có `alert_follows`, `telegram_links`, `user_profiles` đúng cột code đang đọc.

## Migration (Bryan chạy, agent không tự chạy)
Chạy `sql/2026-12-25-demand-crawler.sql` trong Supabase SQL Editor. File chỉ tạo bảng/index/RPC mới, bật RLS, revoke anon/authenticated; không sửa/xóa bảng cũ. Kiểm tra 8 bảng `crawl_*`/`alert_deliveries` và RPC claim/heartbeat/complete/requeue/enqueue.

Tạo worker token ngẫu nhiên ngoài chat, chỉ lưu SHA-256 vào `crawl_workers.token_hash`, scopes `["crawl:claim","crawl:ingest","crawl:complete"]`, status `active`. Token gốc chỉ ở env máy crawler.

## Server VM_DB_Core
```bash
cd ~/crawl-fb-ads/fb-ads-system/demand-crawler
npm install --omit=dev
# nạp env từ file server-only, không commit
set -a; . ./.env; set +a
DEMAND_CRAWLER_ENABLED=0 node server.js
```
Health: `GET /health`. Khi migration/env/worker sẵn sàng mới đặt `DEMAND_CRAWLER_ENABLED=1`, chạy PM2 process riêng `demand-api`, không restart `ads-api` nếu không cần. Route nội bộ qua Cloudflare Tunnel hostname riêng tới port 5005; admin metrics cần `DEMAND_ADMIN_TOKEN`.

## Máy crawler
```bash
cd fb-ads-system/demand-crawler
npm install
npx playwright install chromium
# env: DEMAND_API_URL, DEMAND_WORKER_TOKEN, DEMAND_PROFILE_DIRS, DEMAND_PROXY_LIST
node worker.js
```
MVP 1 máy, 1–2 profile, concurrency theo profile. 429/captcha/login-wall cooldown profile; không giải captcha, không dùng account user.

## Telegram/cron
Sau khi demand matcher chạy ổn, thay cron alerts cũ 04:00 bằng safety matcher của demand service hoặc tắt cron cũ để tránh báo trùng; `alert_deliveries` unique là sổ dedupe. Quiet hours mặc định 23:00–07:00 Asia/Saigon, quota digest 5 tin/user/ngày.

## Verify sau deploy
- Tạo follow keyword + page bằng tài khoản Unlimited test; target/subscription xuất hiện, Free không tạo demand.
- Job baseline được claim, heartbeat/checkpoint, batch ingest idempotent; ad cũ không bị sửa nội dung.
- Mini-analyzer tạo analyzed/ES provisional; baseline không spam ad cũ.
- Ad mới sau baseline tạo đúng một delivery; digest gửi một lần.
- Metrics admin: queue lag, target quá SLA 12h, 429/profile cooldown, outbox lag, delivery failed.
- Tắt nhanh: `DEMAND_CRAWLER_ENABLED=0` + dừng worker; queue/dữ liệu giữ nguyên để resume.
