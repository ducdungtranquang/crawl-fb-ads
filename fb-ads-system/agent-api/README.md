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
| POST | `/agent/ingest` | `{ads:[...], keyword}` batch ≤100 → ad mới insert allowlist đã validate, ad cũ chỉ `$max last_seen`; cap giữ chỗ atomic ở `agent_usage`, ghi `agent_jobs`, thumbnail chỉ cho insert thành công |

Auth: `Authorization: Bearer <agentToken>` (trừ login/health).
Server chỉ lưu SHA-256 hash của token trong collection
`agent_tokens` (DB `fb_ads`). Token sống **30 ngày** (`expires_at`;
token cũ chưa có field này tính hạn theo `created_at` + 30 ngày);
thu hồi = đặt `revoked_at` hoặc xóa doc. Rate limit mặc định:
login 20 lần/15 phút theo IP+email, ingest 120 request/phút theo
email (app gửi batch 100 tuần tự nên không chạm mức này); gọi
Supabase/legacy có timeout 10 giây.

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

- Ingest coi dữ liệu client là không tin cậy. Ad **mới**: chỉ field
  allowlist đã validate (ID số không 0 ở đầu, bắt buộc page +
  text/headline/media, `collation_count` kẹp 1..100, start/end
  epoch giây 2015..now+1 ngày, link http/https, media https host
  `fbcdn.net`, platform enum FACEBOOK/INSTAGRAM), `snapshot` dựng
  lại từ field đã validate chứ không lưu bản thô, `source:
  'user_agent'`, không ghi email user vào `ads` (audit ở
  `agent_jobs`/`agent_usage`). Ad **cũ**: chỉ `$max last_seen`
  bằng giờ server — không sửa nội dung/tín hiệu/thumbnail, không
  có đường delete/`$unset`/replace. Các mức trên là mặc định, đổi
  được trong `lib/validate.js`.
- Cap ngày giữ chỗ **atomic** ở `agent_usage` (unique
  `{email, day}`) trước khi ghi ad; lỗi giữa batch không hoàn
  quota. Doc usage đầu tiên của ngày được khởi tạo từ `agent_jobs`
  hôm đó nên deploy giữa ngày không reset quota đã dùng.
- Thumbnail chỉ cho insert thành công, do worker phía server tải
  lên R2 (key `thumbnails/<md5(URL ảnh)>.jpg`, HEAD trước PUT):
  redirect thủ công và validate lại host từng bước, stream trần
  5MB + magic bytes, queue trần 1.000, ghi có điều kiện
  (`source: 'user_agent'` + thumbnail còn rỗng) — app không bao
  giờ cầm key R2, server không fetch URL tùy ý.
- Rủi ro còn lại: user đã đăng nhập vẫn tạo được ad mới không có
  thật trong cap (server chưa kiểm chứng với Meta), làm mới được
  `last_seen` của ad cũ đã biết ID, và nhiều tài khoản thì nhân
  cap. `source` + audit giúp phát hiện/cách ly.
- Server không nhận credential/session Facebook của user; proxy
  của user không rời máy user.
- File `.env` thật phải git-ignored, không commit.
