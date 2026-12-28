-- ============================================================================
-- Demand crawler MVP — queue/demand schema (2026-12-25)
--
-- Chạy trong Supabase SQL Editor (role postgres). File này:
--   * CHỈ tạo bảng/index/RPC MỚI: crawl_targets, crawl_subscriptions,
--     crawl_jobs, crawl_workers, crawl_profiles, crawl_ingest_batches,
--     crawl_events, alert_deliveries.
--   * KHÔNG sửa/xóa/đổi dữ liệu bảng cũ (alert_follows, telegram_links,
--     user_profiles giữ nguyên). Không có lệnh destructive nào.
--   * Idempotent: chạy lại không lỗi (create ... if not exists,
--     drop trigger if exists + create, create or replace function).
--
-- Gói/SLA: chỉ gói Unlimited được nuôi crawl, refresh mục tiêu 12 giờ
-- (refresh_interval_minutes = 720). Free không được enqueue: RPC
-- enqueue_due_crawl_targets chỉ lấy target có paid_demand_count > 0 và
-- plan_tier <> 'free'. Cột plan (plan_tier/plan_snapshot) là text mở để
-- thêm gói trả phí sau này mà không cần migration đổi check constraint.
--
-- Bảo mật: RLS bật trên mọi bảng mới, không tạo policy nào cho
-- anon/authenticated và revoke toàn bộ quyền của hai role đó + public.
-- Chỉ service_role (scheduler/demand-sync/internal API phía server) đọc/ghi.
-- Crawler worker KHÔNG cầm service_role; nó gọi internal API bằng worker
-- token riêng (hash lưu ở crawl_workers.token_hash).
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- Helper: tự cập nhật updated_at
-- ----------------------------------------------------------------------------
create or replace function public.crawl_set_updated_at()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.crawl_set_updated_at() from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- crawl_targets: một nhu cầu crawl đã gộp trùng (keyword+country / page+country)
-- ----------------------------------------------------------------------------
create table if not exists public.crawl_targets (
  id                        uuid primary key default gen_random_uuid(),
  target_key                text not null unique
                              check (target_key ~ '^[0-9a-f]{64}$'),
  kind                      text not null check (kind in ('keyword', 'page')),
  keyword_display           text,
  keyword_norm              text,
  page_id                   text,
  page_name_display         text,
  page_name_norm            text,
  country                   text not null check (country ~ '^[A-Z]{2}$'),
  identity_confidence       text not null default 'exact'
                              check (identity_confidence in ('exact', 'name_only', 'ambiguous')),
  desired_state             text not null default 'paused'
                              check (desired_state in ('active', 'paused', 'blocked')),
  -- Gói cao nhất trong các subscription đang active ('free' khi không còn
  -- demand trả phí). Text mở: thêm gói mới không cần sửa constraint.
  plan_tier                 text not null default 'free'
                              check (plan_tier ~ '^[a-z][a-z0-9_-]{0,31}$'),
  demand_count              integer not null default 0 check (demand_count >= 0),
  paid_demand_count         integer not null default 0 check (paid_demand_count >= 0),
  plan_weight               numeric(10, 2) not null default 0 check (plan_weight >= 0),
  priority_class            text not null default 'shared'
                              check (priority_class ~ '^[a-z][a-z0-9_-]{0,31}$'),
  -- SLA refresh: Unlimited = 720 phút (12 giờ).
  refresh_interval_minutes  integer not null default 720
                              check (refresh_interval_minutes between 60 and 10080),
  next_due_at               timestamptz,
  last_queued_at            timestamptz,
  last_started_at           timestamptz,
  last_success_at           timestamptz,
  last_partial_at           timestamptz,
  last_failed_at            timestamptz,
  last_error_code           text,
  consecutive_failures      integer not null default 0 check (consecutive_failures >= 0),
  last_ads_seen             integer not null default 0 check (last_ads_seen >= 0),
  last_ads_new              integer not null default 0 check (last_ads_new >= 0),
  last_ads_updated          integer not null default 0 check (last_ads_updated >= 0),
  baseline_ready_at         timestamptz,
  last_checkpoint           jsonb not null default '{}'::jsonb,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  check (
    (kind = 'keyword' and keyword_norm is not null and length(keyword_norm) >= 2)
    or
    (kind = 'page' and (page_id is not null or page_name_norm is not null))
  )
);

create index if not exists crawl_targets_due_idx
  on public.crawl_targets (desired_state, next_due_at);
create index if not exists crawl_targets_keyword_idx
  on public.crawl_targets (kind, country, keyword_norm);
create index if not exists crawl_targets_page_idx
  on public.crawl_targets (kind, country, page_name_norm);
create index if not exists crawl_targets_last_success_idx
  on public.crawl_targets (last_success_at);
create index if not exists crawl_targets_priority_due_idx
  on public.crawl_targets (priority_class, next_due_at);

-- ----------------------------------------------------------------------------
-- crawl_subscriptions: ai đang cần target này (follow/set nào, gói gì)
-- ----------------------------------------------------------------------------
create table if not exists public.crawl_subscriptions (
  id                uuid primary key default gen_random_uuid(),
  target_id         uuid not null references public.crawl_targets (id) on delete cascade,
  user_id           uuid not null,
  source_type       text not null check (source_type in ('alert_follow', 'scan_set')),
  source_id         uuid not null,
  -- Snapshot gói lúc sync; text mở như plan_tier.
  plan_snapshot     text not null default 'free'
                      check (plan_snapshot ~ '^[a-z][a-z0-9_-]{0,31}$'),
  -- industry/estimated_spend/only_notable... KHÔNG chứa chat_id.
  filters_snapshot  jsonb not null default '{}'::jsonb,
  status            text not null default 'active'
                      check (status in ('active', 'paused_plan', 'paused_user', 'ended')),
  -- Không báo ad có first_seen <= baseline_at cho subscription này.
  baseline_at       timestamptz not null default now(),
  last_notified_at  timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  ended_at          timestamptz,
  unique (source_type, source_id, target_id)
);

create index if not exists crawl_subscriptions_user_idx
  on public.crawl_subscriptions (user_id, status);
create index if not exists crawl_subscriptions_target_idx
  on public.crawl_subscriptions (target_id, status);
create index if not exists crawl_subscriptions_source_idx
  on public.crawl_subscriptions (source_type, source_id);

-- ----------------------------------------------------------------------------
-- crawl_workers / crawl_profiles: registry máy crawl + profile/IP health.
-- Không lưu cookie Facebook, proxy password hay token gốc — chỉ hash.
-- ----------------------------------------------------------------------------
create table if not exists public.crawl_workers (
  id                  text primary key check (length(id) between 1 and 128),
  name                text,
  token_hash          text check (token_hash is null or token_hash ~ '^[0-9a-f]{64}$'),
  scopes              text[] not null default '{}'::text[],
  status              text not null default 'active'
                        check (status in ('active', 'paused', 'revoked')),
  max_concurrency     integer not null default 1 check (max_concurrency between 1 and 16),
  last_heartbeat_at   timestamptz,
  version             text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  revoked_at          timestamptz
);

create table if not exists public.crawl_profiles (
  id                  text primary key check (length(id) between 1 and 128),
  worker_id           text not null references public.crawl_workers (id) on delete cascade,
  label               text,
  country_affinity    text check (country_affinity is null or country_affinity ~ '^[A-Z]{2}$'),
  proxy_id            text,
  status              text not null default 'ready'
                        check (status in ('ready', 'busy', 'cooldown', 'quarantined', 'disabled')),
  health_score        numeric(5, 2) not null default 100
                        check (health_score between 0 and 100),
  cooldown_until      timestamptz,
  last_429_at         timestamptz,
  consecutive_429     integer not null default 0 check (consecutive_429 >= 0),
  last_success_at     timestamptz,
  daily_job_cap       integer check (daily_job_cap is null or daily_job_cap >= 0),
  daily_ad_cap        integer check (daily_ad_cap is null or daily_ad_cap >= 0),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists crawl_profiles_worker_idx
  on public.crawl_profiles (worker_id, status);
create index if not exists crawl_profiles_cooldown_idx
  on public.crawl_profiles (cooldown_until);

-- ----------------------------------------------------------------------------
-- crawl_jobs: Postgres queue. Một target tối đa một job đang active.
-- attempt = số lần job đã được claim (tăng khi claim).
-- ----------------------------------------------------------------------------
create table if not exists public.crawl_jobs (
  id                uuid primary key default gen_random_uuid(),
  target_id         uuid not null references public.crawl_targets (id) on delete cascade,
  job_type          text not null default 'refresh'
                      check (job_type in ('baseline', 'refresh', 'retry', 'manual_admin')),
  status            text not null default 'queued'
                      check (status in ('queued', 'leased', 'running',
                                        'succeeded', 'partial', 'failed', 'cancelled')),
  priority_score    numeric(12, 2) not null default 0,
  run_after         timestamptz not null default now(),
  attempt           integer not null default 0 check (attempt >= 0),
  max_attempts      integer not null default 3 check (max_attempts between 1 and 10),
  lease_owner       text,
  -- Chỉ lưu SHA-256 hex của lease token; token gốc chỉ trả về 1 lần lúc claim.
  lease_token_hash  text check (lease_token_hash is null or lease_token_hash ~ '^[0-9a-f]{64}$'),
  lease_expires_at  timestamptz,
  heartbeat_at      timestamptz,
  worker_id         text,
  profile_id        text,
  proxy_id          text,
  idempotency_key   text not null unique check (length(idempotency_key) between 1 and 200),
  -- Checkpoint resume: scroll_round, last_ad_archive_id, ads_seen, batch_no...
  checkpoint        jsonb not null default '{}'::jsonb,
  ads_seen          integer not null default 0 check (ads_seen >= 0),
  ads_sent          integer not null default 0 check (ads_sent >= 0),
  ads_new           integer not null default 0 check (ads_new >= 0),
  ads_updated       integer not null default 0 check (ads_updated >= 0),
  ads_rejected      integer not null default 0 check (ads_rejected >= 0),
  started_at        timestamptz,
  finished_at       timestamptz,
  error_code        text,
  -- Chi tiết lỗi đã sanitize phía server; không chứa cookie/token.
  error_detail      text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- Một job active duy nhất cho mỗi target tại một thời điểm.
create unique index if not exists crawl_jobs_one_active_per_target_idx
  on public.crawl_jobs (target_id)
  where status in ('queued', 'leased', 'running');

create index if not exists crawl_jobs_claim_idx
  on public.crawl_jobs (status, run_after, priority_score desc, created_at);
create index if not exists crawl_jobs_target_status_idx
  on public.crawl_jobs (target_id, status);
create index if not exists crawl_jobs_lease_expiry_idx
  on public.crawl_jobs (lease_expires_at)
  where status in ('leased', 'running');
create index if not exists crawl_jobs_worker_idx
  on public.crawl_jobs (worker_id, status);

-- ----------------------------------------------------------------------------
-- crawl_ingest_batches: sổ idempotency cho từng batch ad worker gửi lên.
-- Không lưu raw payload; chỉ hash + count + mã lỗi.
-- ----------------------------------------------------------------------------
create table if not exists public.crawl_ingest_batches (
  id                uuid primary key default gen_random_uuid(),
  job_id            uuid not null references public.crawl_jobs (id) on delete cascade,
  worker_id         text,
  batch_no          integer not null check (batch_no >= 0),
  idempotency_key   text not null unique check (length(idempotency_key) between 1 and 200),
  payload_hash      text check (payload_hash is null or payload_hash ~ '^[0-9a-f]{64}$'),
  ads_count         integer not null default 0 check (ads_count >= 0),
  accepted_count    integer not null default 0 check (accepted_count >= 0),
  new_count         integer not null default 0 check (new_count >= 0),
  updated_count     integer not null default 0 check (updated_count >= 0),
  rejected_count    integer not null default 0 check (rejected_count >= 0),
  status            text not null default 'received'
                      check (status in ('received', 'processed', 'partial', 'rejected')),
  error_code        text,
  created_at        timestamptz not null default now(),
  processed_at      timestamptz,
  updated_at        timestamptz not null default now(),
  unique (job_id, batch_no)
);

create index if not exists crawl_ingest_batches_job_idx
  on public.crawl_ingest_batches (job_id, created_at);

-- ----------------------------------------------------------------------------
-- crawl_events: outbox cho mini-analyzer / matcher.
-- event_type text mở (ad_ingested, ad_analyzed, target_baseline_ready,
-- target_refresh_completed, ...). status 'processing' = đang được lease xử lý.
-- ----------------------------------------------------------------------------
create table if not exists public.crawl_events (
  id                uuid primary key default gen_random_uuid(),
  event_type        text not null check (event_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  target_id         uuid references public.crawl_targets (id) on delete set null,
  job_id            uuid references public.crawl_jobs (id) on delete set null,
  ad_archive_id     text,
  payload           jsonb not null default '{}'::jsonb,
  status            text not null default 'pending'
                      check (status in ('pending', 'processing', 'processed', 'failed', 'dead')),
  available_at      timestamptz not null default now(),
  attempts          integer not null default 0 check (attempts >= 0),
  max_attempts      integer not null default 5 check (max_attempts between 1 and 20),
  lease_owner       text,
  lease_token_hash  text check (lease_token_hash is null or lease_token_hash ~ '^[0-9a-f]{64}$'),
  lease_expires_at  timestamptz,
  idempotency_key   text unique check (idempotency_key is null or length(idempotency_key) <= 200),
  last_error_code   text,
  created_at        timestamptz not null default now(),
  processed_at      timestamptz,
  updated_at        timestamptz not null default now()
);

create index if not exists crawl_events_outbox_idx
  on public.crawl_events (status, available_at, created_at);
create index if not exists crawl_events_target_idx
  on public.crawl_events (target_id, created_at);
create index if not exists crawl_events_ad_idx
  on public.crawl_events (ad_archive_id);

-- ----------------------------------------------------------------------------
-- alert_deliveries: sổ đã-gửi Telegram, dedupe theo
-- (subscription_id, ad_archive_id, delivery_kind) để retry không báo trùng.
-- ----------------------------------------------------------------------------
create table if not exists public.alert_deliveries (
  id                    uuid primary key default gen_random_uuid(),
  subscription_id       uuid not null
                          references public.crawl_subscriptions (id) on delete cascade,
  follow_id             uuid,
  user_id               uuid not null,
  ad_archive_id         text not null check (length(ad_archive_id) between 1 and 64),
  delivery_kind         text not null
                          check (delivery_kind in ('new', 'notable', 'duplicate_surge', 'digest')),
  status                text not null default 'pending'
                          check (status in ('pending', 'sent', 'failed',
                                            'suppressed_baseline', 'suppressed_quota')),
  telegram_message_id   bigint,
  attempts              integer not null default 0 check (attempts >= 0),
  next_attempt_at       timestamptz,
  sent_at               timestamptz,
  error_code            text,
  payload               jsonb not null default '{}'::jsonb,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (subscription_id, ad_archive_id, delivery_kind)
);

create index if not exists alert_deliveries_user_idx
  on public.alert_deliveries (user_id, status, created_at);
create index if not exists alert_deliveries_pending_idx
  on public.alert_deliveries (status, next_attempt_at);

-- ----------------------------------------------------------------------------
-- updated_at triggers (idempotent)
-- ----------------------------------------------------------------------------
drop trigger if exists crawl_targets_set_updated_at on public.crawl_targets;
create trigger crawl_targets_set_updated_at
  before update on public.crawl_targets
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists crawl_subscriptions_set_updated_at on public.crawl_subscriptions;
create trigger crawl_subscriptions_set_updated_at
  before update on public.crawl_subscriptions
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists crawl_workers_set_updated_at on public.crawl_workers;
create trigger crawl_workers_set_updated_at
  before update on public.crawl_workers
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists crawl_profiles_set_updated_at on public.crawl_profiles;
create trigger crawl_profiles_set_updated_at
  before update on public.crawl_profiles
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists crawl_jobs_set_updated_at on public.crawl_jobs;
create trigger crawl_jobs_set_updated_at
  before update on public.crawl_jobs
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists crawl_ingest_batches_set_updated_at on public.crawl_ingest_batches;
create trigger crawl_ingest_batches_set_updated_at
  before update on public.crawl_ingest_batches
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists crawl_events_set_updated_at on public.crawl_events;
create trigger crawl_events_set_updated_at
  before update on public.crawl_events
  for each row execute function public.crawl_set_updated_at();

drop trigger if exists alert_deliveries_set_updated_at on public.alert_deliveries;
create trigger alert_deliveries_set_updated_at
  before update on public.alert_deliveries
  for each row execute function public.crawl_set_updated_at();

-- ----------------------------------------------------------------------------
-- RLS + grants: bật RLS, không policy cho anon/authenticated, revoke hết,
-- chỉ service_role được đọc/ghi.
-- ----------------------------------------------------------------------------
alter table public.crawl_targets        enable row level security;
alter table public.crawl_subscriptions  enable row level security;
alter table public.crawl_jobs           enable row level security;
alter table public.crawl_workers        enable row level security;
alter table public.crawl_profiles       enable row level security;
alter table public.crawl_ingest_batches enable row level security;
alter table public.crawl_events         enable row level security;
alter table public.alert_deliveries     enable row level security;

revoke all on table public.crawl_targets        from public, anon, authenticated;
revoke all on table public.crawl_subscriptions  from public, anon, authenticated;
revoke all on table public.crawl_jobs           from public, anon, authenticated;
revoke all on table public.crawl_workers        from public, anon, authenticated;
revoke all on table public.crawl_profiles       from public, anon, authenticated;
revoke all on table public.crawl_ingest_batches from public, anon, authenticated;
revoke all on table public.crawl_events         from public, anon, authenticated;
revoke all on table public.alert_deliveries     from public, anon, authenticated;

grant select, insert, update, delete on table public.crawl_targets        to service_role;
grant select, insert, update, delete on table public.crawl_subscriptions  to service_role;
grant select, insert, update, delete on table public.crawl_jobs           to service_role;
grant select, insert, update, delete on table public.crawl_workers        to service_role;
grant select, insert, update, delete on table public.crawl_profiles       to service_role;
grant select, insert, update, delete on table public.crawl_ingest_batches to service_role;
grant select, insert, update, delete on table public.crawl_events         to service_role;
grant select, insert, update, delete on table public.alert_deliveries     to service_role;

-- ============================================================================
-- RPC queue. Tất cả security definer + search_path cố định, chỉ service_role
-- được execute. Lease token sinh trong SQL (2 uuid = 64 hex), DB chỉ lưu
-- SHA-256 hex của token; token gốc chỉ trả về đúng một lần khi claim.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- claim_crawl_jobs: lấy job queued tới hạn bằng FOR UPDATE SKIP LOCKED,
-- tôn trọng max_concurrency của worker, cộng aging chống starvation.
-- Worker chưa có row sẽ được tạo (internal API đã xác thực worker token
-- trước khi gọi RPC bằng service_role); worker paused/revoked nhận 0 job.
-- ----------------------------------------------------------------------------
create or replace function public.claim_crawl_jobs(
  p_worker_id     text,
  p_max_jobs      integer default 1,
  p_lease_seconds integer default 90
)
returns table (
  job_id                    uuid,
  target_id                 uuid,
  target_key                text,
  kind                      text,
  keyword_display           text,
  keyword_norm              text,
  page_id                   text,
  page_name_display         text,
  page_name_norm            text,
  country                   text,
  job_type                  text,
  priority_score            numeric,
  attempt                   integer,
  max_attempts              integer,
  checkpoint                jsonb,
  lease_token               text,
  lease_expires_at          timestamptz,
  refresh_interval_minutes  integer,
  demand_count              integer,
  paid_demand_count         integer,
  plan_tier                 text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_worker_status text;
  v_max_concurrency integer;
  v_active integer;
  v_limit integer;
  v_lease_seconds integer := least(900, greatest(30, coalesce(p_lease_seconds, 90)));
begin
  if p_worker_id is null or length(trim(p_worker_id)) = 0 then
    raise exception 'worker_id_required' using errcode = '22023';
  end if;

  insert into public.crawl_workers (id, last_heartbeat_at)
  values (p_worker_id, now())
  on conflict (id) do update set last_heartbeat_at = now();

  -- Khoá row worker để hai claim đồng thời của cùng worker không cùng
  -- vượt max_concurrency.
  select w.status, w.max_concurrency
    into v_worker_status, v_max_concurrency
    from public.crawl_workers w
   where w.id = p_worker_id
   for update;

  if v_worker_status <> 'active' then
    return;
  end if;

  select count(*) into v_active
    from public.crawl_jobs j
   where j.lease_owner = p_worker_id
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now();

  v_limit := least(
    least(10, greatest(1, coalesce(p_max_jobs, 1))),
    greatest(0, v_max_concurrency - v_active)
  );
  if v_limit <= 0 then
    return;
  end if;

  return query
  with picked as (
    select
      j.id as job_id,
      replace(gen_random_uuid()::text, '-', '')
        || replace(gen_random_uuid()::text, '-', '') as token
    from public.crawl_jobs j
    join public.crawl_targets t on t.id = j.target_id
    where j.status = 'queued'
      and j.run_after <= now()
      and t.desired_state = 'active'
      and t.paid_demand_count > 0
      and t.plan_tier <> 'free'
    order by
      -- priority lúc enqueue + aging: chờ càng lâu điểm càng tăng (cap 50)
      (j.priority_score
        + least(50, extract(epoch from (now() - j.created_at)) / 3600.0 * 2)) desc,
      j.run_after asc,
      j.created_at asc
    for update of j skip locked
    limit v_limit
  ),
  claimed as (
    update public.crawl_jobs j
       set status = 'leased',
           lease_owner = p_worker_id,
           worker_id = p_worker_id,
           lease_token_hash = encode(sha256(convert_to(p.token, 'UTF8')), 'hex'),
           lease_expires_at = now() + make_interval(secs => v_lease_seconds),
           heartbeat_at = now(),
           started_at = coalesce(j.started_at, now()),
           attempt = j.attempt + 1
      from picked p
     where j.id = p.job_id
    returning j.*, p.token as lease_token_plain
  ),
  touched_targets as (
    update public.crawl_targets t
       set last_started_at = now()
      from claimed c
     where t.id = c.target_id
    returning t.id
  )
  select
    c.id,
    c.target_id,
    t.target_key,
    t.kind,
    t.keyword_display,
    t.keyword_norm,
    t.page_id,
    t.page_name_display,
    t.page_name_norm,
    t.country,
    c.job_type,
    c.priority_score,
    c.attempt,
    c.max_attempts,
    c.checkpoint,
    c.lease_token_plain,
    c.lease_expires_at,
    t.refresh_interval_minutes,
    t.demand_count,
    t.paid_demand_count,
    t.plan_tier
  from claimed c
  join public.crawl_targets t on t.id = c.target_id;
end;
$$;

-- ----------------------------------------------------------------------------
-- heartbeat_crawl_job: gia hạn lease + merge checkpoint (shallow).
-- Trả 0 dòng nếu lease không thuộc worker / token sai / lease đã hết hạn —
-- caller phải coi đó là mất lease (HTTP 409) và dừng job.
-- ----------------------------------------------------------------------------
create or replace function public.heartbeat_crawl_job(
  p_job_id        uuid,
  p_worker_id     text,
  p_lease_token   text,
  p_lease_seconds integer default 90,
  p_checkpoint    jsonb default null
)
returns table (
  job_id           uuid,
  status           text,
  lease_expires_at timestamptz,
  heartbeat_at     timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease_seconds integer := least(900, greatest(30, coalesce(p_lease_seconds, 90)));
begin
  update public.crawl_workers
     set last_heartbeat_at = now()
   where id = p_worker_id;

  return query
  update public.crawl_jobs j
     set status = 'running',
         heartbeat_at = now(),
         lease_expires_at = now() + make_interval(secs => v_lease_seconds),
         checkpoint = case
           when p_checkpoint is null then j.checkpoint
           else j.checkpoint || p_checkpoint
         end
   where j.id = p_job_id
     and j.lease_owner = p_worker_id
     and j.lease_token_hash = encode(sha256(convert_to(coalesce(p_lease_token, ''), 'UTF8')), 'hex')
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
  returning j.id, j.status, j.lease_expires_at, j.heartbeat_at;
end;
$$;

-- ----------------------------------------------------------------------------
-- complete_crawl_job: kết thúc một lần chạy.
--   p_status: 'succeeded' | 'partial' | 'failed' | 'retry'
--   'retry' còn lượt (attempt < max_attempts) -> về 'queued' với backoff;
--   hết lượt -> 'failed'. Backoff mặc định theo attempt: 180s/600s/1800s,
--   caller có thể truyền p_retry_after_seconds (vd theo mã lỗi 429).
--   p_stats jsonb: ads_seen/ads_sent/ads_new/ads_updated/ads_rejected.
-- Cập nhật target (last_*, next_due_at theo SLA, baseline) và ghi outbox
-- event target_refresh_completed / target_baseline_ready (idempotent).
-- Trả 0 dòng nếu lease không khớp/đã hết hạn.
-- ----------------------------------------------------------------------------
create or replace function public.complete_crawl_job(
  p_job_id              uuid,
  p_worker_id           text,
  p_lease_token         text,
  p_status              text,
  p_stats               jsonb default '{}'::jsonb,
  p_checkpoint          jsonb default null,
  p_error_code          text default null,
  p_error_detail        text default null,
  p_retry_after_seconds integer default null
)
returns table (
  job_id      uuid,
  target_id   uuid,
  status      text,
  attempt     integer,
  run_after   timestamptz,
  finished_at timestamptz,
  next_due_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_job public.crawl_jobs%rowtype;
  v_target public.crawl_targets%rowtype;
  v_final_status text;
  v_run_after timestamptz;
  v_next_due timestamptz;
  v_baseline_was_ready boolean;
  v_backoff_seconds integer;
begin
  if p_status not in ('succeeded', 'partial', 'failed', 'retry') then
    raise exception 'invalid_complete_status: %', p_status using errcode = '22023';
  end if;

  select * into v_job
    from public.crawl_jobs j
   where j.id = p_job_id
     and j.lease_owner = p_worker_id
     and j.lease_token_hash = encode(sha256(convert_to(coalesce(p_lease_token, ''), 'UTF8')), 'hex')
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
   for update;

  if not found then
    return;
  end if;

  select * into v_target
    from public.crawl_targets t
   where t.id = v_job.target_id
   for update;

  v_baseline_was_ready := v_target.baseline_ready_at is not null;

  if p_status = 'retry' and v_job.attempt < v_job.max_attempts then
    v_final_status := 'queued';
    v_backoff_seconds := least(86400, greatest(30,
      coalesce(p_retry_after_seconds,
        case v_job.attempt when 1 then 180 when 2 then 600 else 1800 end)));
    v_run_after := now() + make_interval(secs => v_backoff_seconds);
    v_next_due := v_target.next_due_at;
  elsif p_status = 'retry' then
    v_final_status := 'failed';
    v_run_after := v_job.run_after;
    v_next_due := now() + make_interval(
      mins => least(v_target.refresh_interval_minutes, 240));
  else
    v_final_status := p_status;
    v_run_after := v_job.run_after;
    if p_status = 'succeeded' then
      v_next_due := now() + make_interval(mins => v_target.refresh_interval_minutes);
    elsif p_status = 'partial' then
      -- Có dữ liệu một phần: thử lại sớm hơn SLA nhưng không dồn dập.
      v_next_due := now() + make_interval(
        mins => least(v_target.refresh_interval_minutes, 60));
    else
      v_next_due := now() + make_interval(
        mins => least(v_target.refresh_interval_minutes, 240));
    end if;
  end if;

  update public.crawl_jobs j
     set status = v_final_status,
         run_after = v_run_after,
         lease_owner = null,
         lease_token_hash = null,
         lease_expires_at = null,
         checkpoint = case
           when p_checkpoint is null then j.checkpoint
           else j.checkpoint || p_checkpoint
         end,
         ads_seen     = coalesce((p_stats ->> 'ads_seen')::integer, j.ads_seen),
         ads_sent     = coalesce((p_stats ->> 'ads_sent')::integer, j.ads_sent),
         ads_new      = coalesce((p_stats ->> 'ads_new')::integer, j.ads_new),
         ads_updated  = coalesce((p_stats ->> 'ads_updated')::integer, j.ads_updated),
         ads_rejected = coalesce((p_stats ->> 'ads_rejected')::integer, j.ads_rejected),
         error_code = p_error_code,
         error_detail = left(p_error_detail, 500),
         finished_at = case when v_final_status = 'queued' then null else now() end
   where j.id = v_job.id;

  update public.crawl_targets t
     set next_due_at = v_next_due,
         last_checkpoint = case
           when p_checkpoint is null then t.last_checkpoint
           else t.last_checkpoint || p_checkpoint
         end,
         last_success_at = case when v_final_status = 'succeeded'
                                then now() else t.last_success_at end,
         last_partial_at = case when v_final_status = 'partial'
                                then now() else t.last_partial_at end,
         last_failed_at = case when v_final_status = 'failed'
                               then now() else t.last_failed_at end,
         last_error_code = case when v_final_status in ('succeeded')
                                then null else coalesce(p_error_code, t.last_error_code) end,
         consecutive_failures = case
           when v_final_status = 'succeeded' then 0
           when v_final_status = 'failed' then t.consecutive_failures + 1
           else t.consecutive_failures
         end,
         last_ads_seen = coalesce((p_stats ->> 'ads_seen')::integer, t.last_ads_seen),
         last_ads_new = coalesce((p_stats ->> 'ads_new')::integer, t.last_ads_new),
         last_ads_updated = coalesce((p_stats ->> 'ads_updated')::integer, t.last_ads_updated),
         baseline_ready_at = case
           when v_final_status = 'succeeded'
             then coalesce(t.baseline_ready_at, now())
           else t.baseline_ready_at
         end
   where t.id = v_target.id;

  if v_final_status in ('succeeded', 'partial') then
    insert into public.crawl_events
      (event_type, target_id, job_id, payload, idempotency_key)
    values
      ('target_refresh_completed', v_target.id, v_job.id,
       jsonb_build_object('status', v_final_status,
                          'ads_new', coalesce((p_stats ->> 'ads_new')::integer, 0)),
       'job:' || v_job.id::text || ':refresh_completed')
    on conflict (idempotency_key) do nothing;

    if v_final_status = 'succeeded' and not v_baseline_was_ready then
      insert into public.crawl_events
        (event_type, target_id, job_id, payload, idempotency_key)
      values
        ('target_baseline_ready', v_target.id, v_job.id, '{}'::jsonb,
         'job:' || v_job.id::text || ':baseline_ready')
      on conflict (idempotency_key) do nothing;
    end if;
  end if;

  return query
  select v_job.id, v_target.id, v_final_status, v_job.attempt,
         v_run_after,
         case when v_final_status = 'queued' then null::timestamptz else now() end,
         v_next_due;
end;
$$;

-- ----------------------------------------------------------------------------
-- requeue_expired_crawl_jobs: worker chết giữa chừng -> lease hết hạn thì
-- đưa job về queued (giữ checkpoint), hết lượt thì failed. Trả số job đã xử lý.
-- ----------------------------------------------------------------------------
create or replace function public.requeue_expired_crawl_jobs(
  p_limit integer default 100
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  with picked as (
    select j.id
      from public.crawl_jobs j
     where j.status in ('leased', 'running')
       and j.lease_expires_at < now()
     order by j.lease_expires_at asc
     for update skip locked
     limit least(1000, greatest(1, coalesce(p_limit, 100)))
  ),
  updated as (
    update public.crawl_jobs j
       set status = case when j.attempt >= j.max_attempts then 'failed' else 'queued' end,
           run_after = case when j.attempt >= j.max_attempts then j.run_after else now() end,
           lease_owner = null,
           lease_token_hash = null,
           lease_expires_at = null,
           error_code = 'lease_expired',
           finished_at = case when j.attempt >= j.max_attempts then now() else null end
      from picked p
     where j.id = p.id
    returning j.id, j.target_id, j.status
  ),
  failed_targets as (
    update public.crawl_targets t
       set last_failed_at = now(),
           last_error_code = 'lease_expired',
           consecutive_failures = t.consecutive_failures + 1,
           next_due_at = now() + make_interval(
             mins => least(t.refresh_interval_minutes, 240))
      from updated u
     where t.id = u.target_id
       and u.status = 'failed'
    returning t.id
  )
  select count(*) into v_count from updated;

  return coalesce(v_count, 0);
end;
$$;

-- ----------------------------------------------------------------------------
-- enqueue_due_crawl_targets: tạo job cho target tới hạn.
-- Chỉ target active + còn demand trả phí (paid_demand_count > 0,
-- plan_tier <> 'free') — Free không bao giờ được enqueue ở đây.
-- Priority khớp lib/normalize.js computePriorityScore:
--   base 25 (Unlimited; gói trả phí khác 20) + log demand (cap 36)
--   + quá hạn/SLA (cap 50) + 20 chưa baseline + bonus ad mới lần trước
--   - phạt failure (cap 20) - phạt keyword quá ngắn/rộng.
-- Idempotency key theo cửa sổ due; partial unique chặn job active trùng.
-- Trả số job đã tạo.
-- ----------------------------------------------------------------------------
create or replace function public.enqueue_due_crawl_targets(
  p_limit integer default 100,
  p_now   timestamptz default now()
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
  v_now timestamptz := coalesce(p_now, now());
begin
  with due as (
    select t.*
      from public.crawl_targets t
     where t.desired_state = 'active'
       and t.paid_demand_count > 0
       and t.plan_tier <> 'free'
       and (t.next_due_at is null or t.next_due_at <= v_now)
       and not exists (
         select 1 from public.crawl_jobs j
          where j.target_id = t.id
            and j.status in ('queued', 'leased', 'running')
       )
     order by t.next_due_at asc nulls first, t.paid_demand_count desc, t.created_at asc
     for update of t skip locked
     limit least(1000, greatest(1, coalesce(p_limit, 100)))
  ),
  inserted as (
    insert into public.crawl_jobs
      (target_id, job_type, status, priority_score, run_after, idempotency_key)
    select
      d.id,
      case when d.baseline_ready_at is null then 'baseline' else 'refresh' end,
      'queued',
      round((
        (case when d.plan_tier = 'unlimited' then 25 else 20 end)
        + least(36, ln(1 + d.paid_demand_count) * 12)
        + least(50, greatest(0,
            extract(epoch from (v_now - coalesce(d.next_due_at, d.created_at))) / 60.0)
            / d.refresh_interval_minutes * 25)
        + (case when d.baseline_ready_at is null then 20 else 0 end)
        + (case when d.last_ads_new > 0
                then least(15, 5 + ln(1 + d.last_ads_new) * 3) else 0 end)
        - least(20, d.consecutive_failures * 5)
        - (case when d.kind = 'keyword' and length(coalesce(d.keyword_norm, '')) <= 3
                then 15 else 0 end)
      )::numeric, 2),
      v_now,
      'target:' || d.id::text || ':due:'
        || floor(extract(epoch from coalesce(d.next_due_at, d.created_at)))::bigint::text
    from due d
    on conflict do nothing
    returning id, target_id
  ),
  touched as (
    update public.crawl_targets t
       set last_queued_at = v_now,
           next_due_at = v_now + make_interval(mins => t.refresh_interval_minutes)
      from inserted i
     where t.id = i.target_id
    returning t.id
  )
  select count(*) into v_count from inserted;

  return coalesce(v_count, 0);
end;
$$;

-- Chỉ service_role được gọi RPC queue.
revoke all on function public.claim_crawl_jobs(text, integer, integer)
  from public, anon, authenticated;
revoke all on function public.heartbeat_crawl_job(uuid, text, text, integer, jsonb)
  from public, anon, authenticated;
revoke all on function public.complete_crawl_job(uuid, text, text, text, jsonb, jsonb, text, text, integer)
  from public, anon, authenticated;
revoke all on function public.requeue_expired_crawl_jobs(integer)
  from public, anon, authenticated;
revoke all on function public.enqueue_due_crawl_targets(integer, timestamptz)
  from public, anon, authenticated;

grant execute on function public.claim_crawl_jobs(text, integer, integer)
  to service_role;
grant execute on function public.heartbeat_crawl_job(uuid, text, text, integer, jsonb)
  to service_role;
grant execute on function public.complete_crawl_job(uuid, text, text, text, jsonb, jsonb, text, text, integer)
  to service_role;
grant execute on function public.requeue_expired_crawl_jobs(integer)
  to service_role;
grant execute on function public.enqueue_due_crawl_targets(integer, timestamptz)
  to service_role;
