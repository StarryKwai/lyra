-- Lyra × Supabase 数据库表结构
-- 在 Supabase Dashboard → SQL Editor 里执行

-- 1. 作品表
create table if not exists works (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text default '无题',
  author text default '',
  slug text default '',
  group_id text,
  sample boolean default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  deleted_at timestamptz
);

-- 2. 内容块表
create table if not exists blocks (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  work_id text not null references works(id) on delete cascade,
  type text default 'p',
  md text default '',
  ord int default 0,
  tags jsonb default '[]',
  status text default 'draft',
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- 3. 项目/分类表
create table if not exists groups (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  ord int default 0,
  created_at timestamptz default now()
);

-- 4. 索引
create index if not exists idx_works_user on works(user_id, updated_at desc);
create index if not exists idx_blocks_work on blocks(work_id, ord);
create index if not exists idx_blocks_user on blocks(user_id);
create index if not exists idx_groups_user on groups(user_id, ord);

-- 5. 行级权限（RLS）：每个用户只能读写自己的数据
alter table works enable row level security;
alter table blocks enable row level security;
alter table groups enable row level security;

-- works 策略
create policy "own works select" on works for select using (auth.uid() = user_id);
create policy "own works insert" on works for insert with check (auth.uid() = user_id);
create policy "own works update" on works for update using (auth.uid() = user_id);
create policy "own works delete" on works for delete using (auth.uid() = user_id);

-- blocks 策略
create policy "own blocks select" on blocks for select using (auth.uid() = user_id);
create policy "own blocks insert" on blocks for insert with check (auth.uid() = user_id);
create policy "own blocks update" on blocks for update using (auth.uid() = user_id);
create policy "own blocks delete" on blocks for delete using (auth.uid() = user_id);

-- groups 策略
create policy "own groups select" on groups for select using (auth.uid() = user_id);
create policy "own groups insert" on groups for insert with check (auth.uid() = user_id);
create policy "own groups update" on groups for update using (auth.uid() = user_id);
create policy "own groups delete" on groups for delete using (auth.uid() = user_id);
