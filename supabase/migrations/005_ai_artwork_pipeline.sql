-- ==============================================================================
-- JTEC MUSIC (TARGET: jtec_main ONLY) — AUTOMATIC AI ARTWORK PIPELINE & CLOUDFLARE SECRETS
-- ==============================================================================
-- Run this script in the `jtec_main` Supabase SQL Editor ONLY AFTER:
--   1. `supabase/migrations/001_secure_admin_auth.sql`
--   2. `supabase/migrations/002_jtec_main_music_manager.sql`
--   3. `supabase/migrations/004_ai_music_manager_secrets.sql`
--
-- Security guarantees:
-- 1. Expands `public.admin_server_secrets` to store Cloudflare Workers AI
--    credentials (`cloudflare_account_id`, `cloudflare_api_token`) strictly
--    server-side with RLS FORCED and zero client access.
-- 2. Adds `public.ai_artwork_settings` and `public.ai_artwork_jobs` strictly
--    locked to `service_role` (`music-admin` Edge Function) for resilient,
--    duplicate-free background artwork generation across Love & Chill,
--    Afrobeat, Nasheed, and JTEC Main.
-- ==============================================================================

begin;

do $$
begin
  if pg_catalog.to_regclass('public.admin_server_secrets') is null then
    raise exception 'Prerequisites missing on jtec_main. Apply 004_ai_music_manager_secrets.sql first.';
  end if;
end
$$;

-- 1. Expand `public.admin_server_secrets.key_name` constraint for Cloudflare credentials
do $$
declare
  c_name text;
begin
  for c_name in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'admin_server_secrets'
      and con.contype = 'c'
  loop
    execute format('alter table public.admin_server_secrets drop constraint if exists %I', c_name);
  end loop;
end
$$;

alter table public.admin_server_secrets
  add constraint admin_server_secrets_key_name_check
  check (key_name in ('gemini_api_key', 'cloudflare_account_id', 'cloudflare_api_token'));

-- 2. Server-only global pipeline settings & quota cooldown state
create table if not exists public.ai_artwork_settings (
  id text primary key default 'default',
  auto_enabled boolean not null default true,
  cloudflare_daily_blocked_until timestamptz,
  cloudflare_last_error text,
  cloudflare_ratelimit_remaining integer,
  cloudflare_ratelimit_reset_at timestamptz,
  updated_at timestamptz not null default pg_catalog.timezone('utc', pg_catalog.now()),
  updated_by uuid references auth.users(id) on delete set null
);

alter table public.ai_artwork_settings enable row level security;
alter table public.ai_artwork_settings force row level security;
revoke all on table public.ai_artwork_settings from public, anon, authenticated;

drop policy if exists "Deny all client access to ai_artwork_settings" on public.ai_artwork_settings;
create policy "Deny all client access to ai_artwork_settings"
  on public.ai_artwork_settings
  as restrictive
  for all
  to public
  using (false)
  with check (false);

-- 3. Persistent Supabase-backed AI artwork job queue
create table if not exists public.ai_artwork_jobs (
  id uuid primary key default gen_random_uuid(),
  target_project text not null check (target_project in ('jtec_main', 'nasheed', 'love_chill', 'afrobeat')),
  song_id text not null,
  song_title text,
  song_artist text,
  song_genre text,
  file_name text,
  status text not null default 'pending'
    check (status in ('pending', 'analyzing', 'generating', 'saving', 'completed', 'retry_wait', 'failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  next_retry_at timestamptz,
  error_message text,
  generated_cover_path text,
  generated_cover_url text,
  analyzed_genre text,
  analyzed_mood text,
  prompt_summary text,
  force_regenerate boolean not null default false,
  created_at timestamptz not null default pg_catalog.timezone('utc', pg_catalog.now()),
  started_at timestamptz,
  updated_at timestamptz not null default pg_catalog.timezone('utc', pg_catalog.now()),
  completed_at timestamptz
);

-- Strict duplicate prevention: at most one active job per (catalog, song_id)
create unique index if not exists idx_ai_artwork_jobs_active_unique
  on public.ai_artwork_jobs (target_project, song_id)
  where status in ('pending', 'analyzing', 'generating', 'saving', 'retry_wait');

create index if not exists idx_ai_artwork_jobs_queue
  on public.ai_artwork_jobs (status, next_retry_at, created_at);

create index if not exists idx_ai_artwork_jobs_created_desc
  on public.ai_artwork_jobs (created_at desc);

alter table public.ai_artwork_jobs enable row level security;
alter table public.ai_artwork_jobs force row level security;
revoke all on table public.ai_artwork_jobs from public, anon, authenticated;

drop policy if exists "Deny all client access to ai_artwork_jobs" on public.ai_artwork_jobs;
create policy "Deny all client access to ai_artwork_jobs"
  on public.ai_artwork_jobs
  as restrictive
  for all
  to public
  using (false)
  with check (false);

commit;
