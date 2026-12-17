-- ==============================================================================
-- JTEC MUSIC (TARGET: jtec_main ONLY) — AI MUSIC MANAGER SECRETS & MOOD COLUMN
-- ==============================================================================
-- Run this script in the `jtec_main` Supabase SQL Editor ONLY AFTER:
--   1. `supabase/migrations/001_secure_admin_auth.sql` has been applied.
--   2. `supabase/migrations/002_jtec_main_music_manager.sql` has been applied.
--
-- Security guarantees:
-- 1. Stores runtime server-only API credentials (e.g. `gemini_api_key`) in
--    `public.admin_server_secrets` with RLS enabled + FORCED and zero privileges
--    for `public`, `anon`, or `authenticated`.
-- 2. Only `service_role` inside the privileged `music-admin` Edge Function can
--    read, write, or delete rows in `public.admin_server_secrets`.
-- 3. Non-destructively adds an optional `mood` column to `public.songs`.
-- ==============================================================================

begin;

do $$
begin
  if pg_catalog.to_regclass('public.admin_users') is null
     or pg_catalog.to_regclass('public.admin_audit_logs') is null
     or pg_catalog.to_regprocedure('public.is_jtec_owner_aal2()') is null then
    raise exception 'Prerequisites missing on jtec_main. Apply 001_secure_admin_auth.sql and 002_jtec_main_music_manager.sql first.';
  end if;
end
$$;

-- 1. Strictly server-only secrets table (service_role only; zero client reads/writes)
create table if not exists public.admin_server_secrets (
  key_name text primary key check (key_name in ('gemini_api_key')),
  secret_value text not null,
  key_hint text,
  updated_at timestamptz not null default pg_catalog.timezone('utc', pg_catalog.now()),
  updated_by uuid references auth.users(id) on delete set null
);

alter table public.admin_server_secrets enable row level security;
alter table public.admin_server_secrets force row level security;

revoke all on table public.admin_server_secrets from public, anon, authenticated;

drop policy if exists "Deny all client access to admin_server_secrets" on public.admin_server_secrets;
create policy "Deny all client access to admin_server_secrets"
  on public.admin_server_secrets
  as restrictive
  for all
  to public
  using (false)
  with check (false);

-- 2. Optional `mood` metadata column on `public.songs` (non-destructive)
alter table if exists public.songs add column if not exists mood text;

commit;
