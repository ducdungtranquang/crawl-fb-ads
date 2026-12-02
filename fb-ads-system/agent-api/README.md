# agent-api — API nhận dữ liệu từ Ads Spy Agent (Electron)

Service phía server cho tính năng **user tự quét FB Ads bằng app
desktop** (Ads Spy Agent). App chạy trên máy user (Electron,
Win/Mac), quét Ads Library bằng IP/proxy của user rồi gửi quảng cáo
về đây theo batch; service upsert vào `fb_ads.ads` **đúng shape
crawler ghi** để FULL analyzer 23:00 xử lý như ad thường — không
cần sửa analyzer/searchApi/crawler.

## Endpoints

| Method | Path | Mô tả |
|---|---|---|
| GET | `/agent/health` | Kiểm tra server sống (+ trạng thái R2, chế độ login) |
| POST | `/agent/login` | `{email,password}` → xác thực qua **Supabase Auth** (cùng tài khoản web ads-spy-tool.tech) → cấp agent token. Sai mật khẩu → 401. Chưa cấu hình env → 501 |
| GET | `/agent/me` | Thông tin user + usage hôm nay / cap theo gói (`unlimited: true` nếu gói không giới hạn) |
| POST | `/agent/ingest` | `{ads:[...], keyword}` batch ≤100 → upsert `fb_ads.ads`, ghi `agent_jobs`, enqueue thumbnail worker |

Auth: `Authorization: Bearer <agentToken>` (trừ login/health).
Server chỉ lưu SHA-256 hash của token trong collection
`agent_tokens` (DB `fb_ads`); thu hồi token = xóa doc tương ứng.

Đăng nhập: gọi `POST {SUPABASE_URL}/auth/v1/token?grant_type=password`
với header `apikey: {SUPABASE_ANON_KEY}`. Thành công thì thử đọc
bảng `profiles` (`/rest/v1/profiles?id=eq.<user.id>`) và lưu profile
rút gọn kèm token để tính cap theo gói — lỗi bước này không làm
hỏng đăng nhập. `WEB_LOGIN_URL` là fallback legacy, chỉ dùng khi
chưa đặt env Supabase.

## Cấu hình (chỉ qua env — xem `.env.example`)

| Env | Bắt buộc | Ghi chú |
|---|---|---|
| `MONGO_URI` | ✅ | vd `mongodb://localhost:27017` |
| `MONGO_DB` | | mặc định `fb_ads` |
| `PORT` | | mặc định `5003` |
| `SUPABASE_URL` | ✅ (để login) | = `NEXT_PUBLIC_SUPABASE_URL` phía FE |
| `SUPABASE_ANON_KEY` | ✅ (để login) | = `NEXT_PUBLIC_SUPABASE_ANON_KEY` phía FE (anon key public, vẫn chỉ để trong `.env` server) |
| `WEB_LOGIN_URL` | | fallback legacy, tùy chọn |
| `AGENT_DAILY_AD_CAP` | | cap mặc định ad/user/ngày (giờ VN), mặc định 5000 |
| `AGENT_CAP_<PLAN>` | | cap theo gói, vd `AGENT_CAP_FREE=1000`, `AGENT_CAP_UNLIMITED=0` (0/-1 = không giới hạn) |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET` / `R2_PUBLIC_BASE_URL` | | thumbnail lên R2 phía server; thiếu → thumbnail để null/video tạm |

Cap theo gói: nếu profile Supabase có field gói
(`plan`/`plan_name`/`subscription_plan`/`tier`/`package`) thì
service đọc env `AGENT_CAP_<GÓI VIẾT HOA, BỎ DẤU>` tương ứng
(vd gói "Không Giới Hạn" → `AGENT_CAP_KHONG_GIOI_HAN`).

## Deploy (VM_DB_Core)

```bash
cd fb-ads-system/agent-api
npm install --omit=dev
cp .env.example .env        # điền MONGO_URI, SUPABASE_URL, SUPABASE_ANON_KEY, R2_*
set -a; source .env; set +a
pm2 start agent-api.js --name agent-api
pm2 save
curl localhost:5003/agent/health
```

App gọi `https://ads-spy-tool.tech/agent/...` nên cần nginx route
`/agent/` → cổng 5003:

```nginx
location /agent/ {
    proxy_pass http://127.0.0.1:5003;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

Kiểm tra sau khi route: `curl https://ads-spy-tool.tech/agent/health`
phải trả `login_mode: "supabase"`.

## Ghi chú vận hành

- Ingest ghi `source: 'user_agent'` + `contributors` vào doc để
  lọc/đối chiếu chất lượng; trùng `ad_archive_id` thì cập nhật
  `last_seen`/`seen_count` (ngưỡng 10 phút như crawler), không
  nhân bản.
- Thumbnail do worker phía server tải lên R2 (key
  `thumbnails/<md5(URL ảnh)>.jpg`, HEAD trước PUT) — app không
  bao giờ cầm key R2.
- Server không nhận credential/session Facebook của user; proxy
  của user không rời máy user.
- File `.env` thật phải git-ignored, không commit.
