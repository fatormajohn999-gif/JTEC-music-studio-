-- Optional SQL migration to manage App Promotions remotely from Developer Portal
-- Applies the same public-SELECT / strict Admin-AAL2-write security model as public.app_config.

begin;

create table if not exists public.app_promotions (
  id text primary key,
  app_name text not null,
  tagline text,
  description text not null default '',
  image_url text not null default './images/promos/omnidrop.jpg',
  download_url text not null,
  button_text text,
  enabled boolean not null default true,
  display_order integer not null default 1,
  version_name text,
  version_code integer not null default 1,
  expected_size_bytes bigint not null default 0,
  category_label text,
  package_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.app_promotions enable row level security;
alter table public.app_promotions force row level security;

revoke all on table public.app_promotions from public, anon;
grant select on table public.app_promotions to anon, authenticated;
grant insert, update, delete on table public.app_promotions to authenticated;

drop policy if exists "Allow public read on app_promotions" on public.app_promotions;
create policy "Allow public read on app_promotions"
  on public.app_promotions
  for select
  to anon, authenticated
  using (enabled = true or public.is_jtec_admin_aal2());

drop policy if exists "Admin insert app_promotions" on public.app_promotions;
create policy "Admin insert app_promotions"
  on public.app_promotions
  for insert
  to authenticated
  with check (public.is_jtec_admin_aal2());

drop policy if exists "Admin update app_promotions" on public.app_promotions;
create policy "Admin update app_promotions"
  on public.app_promotions
  for update
  to authenticated
  using (public.is_jtec_admin_aal2())
  with check (public.is_jtec_admin_aal2());

drop policy if exists "Admin delete app_promotions" on public.app_promotions;
create policy "Admin delete app_promotions"
  on public.app_promotions
  for delete
  to authenticated
  using (public.is_jtec_admin_aal2());

insert into public.app_promotions (
  id,
  app_name,
  tagline,
  description,
  image_url,
  download_url,
  button_text,
  enabled,
  display_order,
  version_name,
  version_code,
  category_label,
  package_id
) values (
  'omnidrop',
  'OmniDrop',
  'Video & Media Downloader',
  'Download videos, reels, and media clips fast in clean quality so you can save and enjoy them offline anytime.',
  './images/promos/omnidrop.jpg',
  'https://github.com/fatormajohn999-gif/OmniDrop/releases/latest/download/OmniDrop.apk',
  'Install OmniDrop',
  true,
  1,
  'Latest Release',
  1,
  'Media Downloader',
  'com.omnidrop.app'
)
on conflict (id) do nothing;

commit;
