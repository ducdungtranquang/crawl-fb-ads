# Demand Crawler MVP

Bot crawl tập trung cho keyword/page user set trong Theo dõi Telegram. Chỉ gói **Unlimited**, refresh mục tiêu **12 giờ**; Free không enqueue.

Luồng: `alert_follows` → demand sync 5 phút → `crawl_targets/subscriptions` → Postgres queue (`SKIP LOCKED`, lease/heartbeat) → Playwright worker máy riêng → internal ingest → raw Mongo + observations/outbox → mini-analyzer/ES provisional → `alert_deliveries` dedupe/baseline → Telegram digest. FULL 23:00 vẫn chuẩn hoá toàn cục.

An toàn dữ liệu: validator agent-api, ad mới insert `source=demand_crawler`, ad cũ chỉ `$max last_seen`, không delete/replace/sửa nội dung cũ. Thumbnail chỉ JPEG/poster R2, không lưu video. Crawler không nhận Supabase service-role, Mongo URI hay R2 secret.

Xem `RUNBOOK.md` trước khi migration/deploy. Mặc định `DEMAND_CRAWLER_ENABLED=0`.
