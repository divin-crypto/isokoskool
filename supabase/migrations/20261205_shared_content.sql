-- =====================================================================
-- SokoSkool — one database for everything a student posts
--
-- Every screen of the app writes rows here, so what one student posts is
-- seen by every other student at once and is still there tomorrow:
--   profiles (class, badge, who they follow, verification request)
--   products, stories, shorts, ratings, game_orders      → what was posted
--   likes, comments                                     → likes and comments
--   notifications                                       → the bell
--   settings                                            → shared payment text
--
-- Run this once on a new project: Supabase → SQL Editor → paste → Run.
-- It is safe to run twice (every statement is idempotent).
-- This is exactly what was applied to the live project on 2026-12-06.
-- =====================================================================

-- 1. Profiles: class, verified badge, who a student follows, payment request.
alter table public.profiles
  add column if not exists class_name text not null default '',
  add column if not exists verified boolean not null default false,
  add column if not exists following jsonb not null default '[]'::jsonb,
  add column if not exists verification jsonb not null default '{}'::jsonb;

update public.profiles p
set class_name = coalesce(
  nullif(u.raw_user_meta_data->>'class_name', ''),
  nullif(u.raw_user_meta_data->>'className', ''),
  ''
)
from auth.users u
where u.id = p.id and coalesce(p.class_name, '') = '';

update public.profiles
set verified = true, class_name = 'Administrator'
where lower(username) = 'adelte';

-- 2. Games: price, cover, folder name, file count, and the pieces of a big ZIP.
alter table public.games
  add column if not exists price bigint not null default 0,
  add column if not exists cover text,
  add column if not exists folder_name text,
  add column if not exists file_count integer,
  add column if not exists seed_id text,
  add column if not exists file_parts jsonb;

-- 3. Chat: a big attachment that arrived in pieces.
alter table public.messages
  add column if not exists seed_id text,
  add column if not exists file_parts jsonb;

-- 4. Shared content.
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid,
  seller_name text not null,
  title text not null,
  price bigint not null default 0,
  discount integer not null default 0,
  photo text,
  photo_path text,
  created_at timestamptz not null default now()
);
create index if not exists products_seller_idx on public.products (seller_name);

create table if not exists public.stories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  author_name text not null,
  media text not null,
  media_path text,
  kind text not null default 'image',
  viewed_by jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists stories_author_idx on public.stories (author_name);

create table if not exists public.shorts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  author_name text not null,
  media text not null,
  media_path text,
  poster text,
  caption text,
  created_at timestamptz not null default now()
);
create index if not exists shorts_author_idx on public.shorts (author_name);

create table if not exists public.ratings (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid,
  seller_name text not null,
  rater_id uuid,
  rater_name text not null,
  stars integer not null default 5,
  created_at timestamptz not null default now()
);
create unique index if not exists ratings_one_per_rater on public.ratings (seller_name, rater_name);

create table if not exists public.game_orders (
  id uuid primary key default gen_random_uuid(),
  game_id uuid,
  buyer_id uuid,
  buyer_name text not null,
  owner_id uuid,
  owner_name text,
  status text not null default 'pending',
  method text,
  reference text,
  note text,
  game jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists game_orders_buyer_idx on public.game_orders (buyer_name);

create table if not exists public.likes (
  id uuid primary key default gen_random_uuid(),
  target_type text not null,
  target_id uuid not null,
  user_id uuid,
  user_name text not null,
  created_at timestamptz not null default now()
);
create unique index if not exists likes_once on public.likes (target_type, target_id, user_name);
create index if not exists likes_target_idx on public.likes (target_type, target_id);

create table if not exists public.comments (
  id uuid primary key default gen_random_uuid(),
  target_type text not null,
  target_id uuid not null,
  user_id uuid,
  user_name text not null,
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists comments_target_idx on public.comments (target_type, target_id);

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid,
  recipient_name text not null,
  actor_name text,
  type text not null default 'info',
  text text not null,
  target_type text,
  target_id uuid,
  read boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists notifications_recipient_idx on public.notifications (recipient_name, created_at desc);

create table if not exists public.settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 5. Access: same model as the original four tables. Only a signed-in student
--    may read or write; the app decides what each student is shown.
alter table public.products enable row level security;
alter table public.stories enable row level security;
alter table public.shorts enable row level security;
alter table public.ratings enable row level security;
alter table public.game_orders enable row level security;
alter table public.likes enable row level security;
alter table public.comments enable row level security;
alter table public.notifications enable row level security;
alter table public.settings enable row level security;

drop policy if exists "products public access" on public.products;
create policy "products public access" on public.products for all to public using (true) with check (true);
drop policy if exists "stories public access" on public.stories;
create policy "stories public access" on public.stories for all to public using (true) with check (true);
drop policy if exists "shorts public access" on public.shorts;
create policy "shorts public access" on public.shorts for all to public using (true) with check (true);
drop policy if exists "ratings public access" on public.ratings;
create policy "ratings public access" on public.ratings for all to public using (true) with check (true);
drop policy if exists "game_orders public access" on public.game_orders;
create policy "game_orders public access" on public.game_orders for all to public using (true) with check (true);
drop policy if exists "likes public access" on public.likes;
create policy "likes public access" on public.likes for all to public using (true) with check (true);
drop policy if exists "comments public access" on public.comments;
create policy "comments public access" on public.comments for all to public using (true) with check (true);
drop policy if exists "notifications public access" on public.notifications;
create policy "notifications public access" on public.notifications for all to public using (true) with check (true);
drop policy if exists "settings public access" on public.settings;
create policy "settings public access" on public.settings for all to public using (true) with check (true);

grant select, insert, update, delete on
  public.products, public.stories, public.shorts, public.ratings, public.game_orders,
  public.likes, public.comments, public.notifications, public.settings
to authenticated;

-- 6. Live updates: every change reaches the open tabs at once.
do $$
declare t text;
begin
  foreach t in array array['products', 'stories', 'shorts', 'ratings', 'game_orders',
                            'likes', 'comments', 'notifications', 'settings'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- 7. Games shared peer to peer (nothing is stored by Supabase).
--    `p2p` says the file lives on the owner's device, `peer_key` names the
--    copy kept there, so the owner's browser knows what to send.
alter table public.games add column if not exists p2p boolean not null default false;
alter table public.games add column if not exists peer_key text;
