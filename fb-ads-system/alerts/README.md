# alerts-worker — Job gửi báo Telegram ("Theo dõi")

Job one-shot: chạy 1 lần rồi thoát. Cron hệ thống gọi lại mỗi đêm sau FULL.
Bot: **@ads_spy_tool_bot** (`t.me/ads_spy_tool_bot`).

## Nó làm gì

1. Đọc watermark = lần chạy thành công gần nhất (bảng Supabase `alert_runs`,
   lần đầu: 24h trước).
2. Lấy `alert_follows` đang active + `telegram_links` status active + plan từng
   user (bảng Supabase `user_profiles` — xem `PLAN_SOURCE` trong code).
   Quy tắc 1 user = tối đa 1 Telegram đang liên kết: `telegram_links.user_id`
   là PRIMARY KEY nên mỗi user chỉ có 1 chat nhận báo (worker gom theo
   user_id); FE chặn link mới khi đang active với chat khác — xem DESIGN.md.
3. Quét `analyzed_ads` (Mongo `fb_ads_analyzer`) lấy ad có `first_seen` trong
   cửa watermark, khớp từng follow (chỉ khớp **cụm đúng**, không fallback
   token-AND — xem NOTES.md). **Cổng "chỉ báo ad nổi bật"**: theo dõi **từ
   khóa** mặc định chỉ báo ad nổi bật (nhân bản ≥ 2 bản, `score` ≥ 12, hoặc cờ
   `is_weekly_winner`/`is_ready_to_scale`); theo dõi **page** báo mọi ad mới
   nhưng tin nhắn đánh dấu ad nổi bật kèm lý do. Cờ đọc từ cột
   `alert_follows.only_notable` (follow cũ chưa có cột thì mặc định theo
   kind: từ khóa → true, page → false).
4. Gom theo user, kiểm tra plan, gửi qua Telegram Bot API:
   - **Unlimited**: tối đa 5 follow, đúng **1 tin digest**.
   - **Ultra**: không giới hạn follow, báo từng ad + 1 tin tóm tắt, tối đa
     **10 tin/user/lần chạy**.
   - **Free / gói thấp hơn**: bỏ qua, không gửi.
5. Ghi `alert_runs`. Chỉ tiến watermark khi chạy thành công.

## Deploy (VM_DB_Core)

```bash
cd ~/crawl-fb-ads/fb-ads-system/alerts
npm install --omit=dev
```

### 1. SQL Supabase — chạy TRƯỚC lần chạy đầu (FE tạo 4 bảng này)

4 bảng theo `~/workspace/telegram-alerts-design-2026-12-10/DESIGN.md` §4:
`telegram_links`, `telegram_link_tokens`, `alert_follows`, `alert_runs`.
Worker chỉ đọc/ghi qua service_role key, không tự tạo bảng.

### 2. Env — file `.env` (KHÔNG commit)

```bash
TELEGRAM_BOT_TOKEN=<token bot @ads_spy_tool_bot — lấy từ BotFather, KHÔNG gửi qua chat>
MONGO_URI=mongodb://localhost:27017
SUPABASE_URL=https://zhkeeabqrorawmmlbrmz.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service_role key — lấy từ dashboard Supabase>
```

Thiếu 1 biến là worker thoát lỗi ngay, không dùng giá trị mặc định.
Code đọc `process.env` trực tiếp (không dotenv) — chạy bằng:

```bash
set -a; source .env; set +a
node alerts-worker.js
```

### 3. Cron — 03:00 +07 hàng ngày (sau FULL 23:00, thường xong ~02:00–02:30)

```cron
0 3 * * * cd ~/crawl-fb-ads/fb-ads-system/alerts && set -a; source .env; set +a; /usr/bin/node alerts-worker.js >> alerts-worker.log 2>&1
```

### 4. Chạy tay (test)

```bash
# Khô: chỉ log tin sẽ gửi, không gửi thật, không tiến watermark
ALERTS_DRY_RUN=1 node alerts-worker.js

# Ép cửa quét (test/backfill): ISO hoặc ms epoch
ALERTS_FORCE_SINCE=2026-12-09T00:00:00+07:00 ALERTS_DRY_RUN=1 node alerts-worker.js
```

## Xem log / kiểm chứng

```sql
-- Supabase SQL editor: các lần chạy gần nhất
select run_at, watermark_from, watermark_to, matches_found, sent, failed, error
from alert_runs order by run_at desc limit 10;
```

- `sent` tăng + user nhận được tin Telegram = chạy đúng.
- `error` khác null + `watermark_to = watermark_from` = lần chạy lỗi,
  watermark không tiến, lần sau quét bù.
- User kêu không nhận được báo: soi `alert_runs` (có match không, `failed`
  bao nhiêu) → kiểm tra `telegram_links.status` của user (`blocked` =
  user đã chặn bot, phải kết nối lại).

## Lưu ý

- "Báo tức thì" của Ultra = báo ngay sau job chạy sau FULL đêm, **không phải
  real-time từng phút** (dữ liệu mới nhất chỉ có sau FULL).
- **Ad mới thường chưa kịp có cờ winner/scale** (FULL tính cờ theo tuổi ad),
  nên tín hiệu nổi bật thực tế chủ yếu là **nhân bản ≥ 2 bản** và **score ≥
  12**. Ad mới lên chưa ai nhân bản thì dù hay cũng chưa được báo ở chế độ
  chỉ-nổi-bật — đó là đánh đổi cố tình để tránh spam list ad mới.
- Worker KHÔNG làm PayOS auto-recovery như route `/api/user/search-quota` của
  FE (route đó tự sửa profile khi phát hiện thanh toán đã về). Worker đọc
  profile đúng như nó đang là — nếu profile chưa cập nhật thì user bị tính
  Free cho tới khi FE sửa.
- Giới hạn đọc Supabase mỗi lần: 1000 follow / 1000 link (PostgREST mặc định).
  Vượt thì cần phân trang — v1 chưa làm (xem NOTES.md).
- Tin nhắn là text thuần (không ảnh, không HTML parse mode) để tránh lỗi
  escape với nội dung ad.
