-- Lyra × Supabase 表结构（安全重跑版：先清后建，不怕重复执行）

-- 1. 作品表
create table if not exists works (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text default '无题', author text default '', slug text default '',
  group_id text, sample boolean default false,
  created_at timestamptz default now(), updated_at timestamptz default now(),
  deleted_at timestamptz
);

-- 2. 内容块表
create table if not exists blocks (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  work_id text not null references works(id) on delete cascade,
  type text default 'p', md text default '', ord int default 0,
  tags jsonb default '[]', status text default 'draft',
  created_at timestamptz default now(), updated_at timestamptz default now()
);

-- 3. 项目/分类表
create table if not exists groups (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null, ord int default 0, created_at timestamptz default now()
);

-- 4. 索引
create index if not exists idx_works_user on works(user_id, updated_at desc);
create index if not exists idx_blocks_work on blocks(work_id, ord);
create index if not exists idx_blocks_user on blocks(user_id);
create index if not exists idx_groups_user on groups(user_id, ord);

-- 5. 启用行级权限
alter table works enable row level security;
alter table blocks enable row level security;
alter table groups enable row level security;

-- 6. 先清掉旧策略（防重复报错）
drop policy if exists "own works select" on works;
drop policy if exists "own works insert" on works;
drop policy if exists "own works update" on works;
drop policy if exists "own works delete" on works;
drop policy if exists "own blocks select" on blocks;
drop policy if exists "own blocks insert" on blocks;
drop policy if exists "own blocks update" on blocks;
drop policy if exists "own blocks delete" on blocks;
drop policy if exists "own groups select" on groups;
drop policy if exists "own groups insert" on groups;
drop policy if exists "own groups update" on groups;
drop policy if exists "own groups delete" on groups;

-- 7. 重建策略：每个用户只能操作自己的数据
create policy "own works select" on works for select using (auth.uid() = user_id);
create policy "own works insert" on works for insert with check (auth.uid() = user_id);
create policy "own works update" on works for update using (auth.uid() = user_id);
create policy "own works delete" on works for delete using (auth.uid() = user_id);

create policy "own blocks select" on blocks for select using (auth.uid() = user_id);
create policy "own blocks insert" on blocks for insert with check (auth.uid() = user_id);
create policy "own blocks update" on blocks for update using (auth.uid() = user_id);
create policy "own blocks delete" on blocks for delete using (auth.uid() = user_id);

create policy "own groups select" on groups for select using (auth.uid() = user_id);
create policy "own groups insert" on groups for insert with check (auth.uid() = user_id);
create policy "own groups update" on groups for update using (auth.uid() = user_id);
create policy "own groups delete" on groups for delete using (auth.uid() = user_id);
