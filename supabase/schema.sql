-- =========================================================
-- P2P Drawing : データベース設定
-- Supabase の「SQL Editor」にこのファイルを全部貼り付けて「Run」してください。
-- （何度実行しても大丈夫なように書いてあります）
-- =========================================================

-- ---------- テーブル ----------

-- ペア（招待コードを持つ）
create table if not exists public.pairs (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,
  created_by  uuid not null default auth.uid(),
  created_at  timestamptz not null default now()
);

-- ペアのメンバー（1人1ペアまで）
create table if not exists public.pair_members (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  pair_id    uuid not null references public.pairs(id) on delete cascade,
  joined_at  timestamptz not null default now()
);
create index if not exists pair_members_pair_id_idx on public.pair_members(pair_id);

-- 各メンバーの画面の背景（user_id = その背景が表示される人）
create table if not exists public.screens (
  pair_id          uuid not null references public.pairs(id) on delete cascade,
  user_id          uuid not null,
  background_path  text,
  updated_by       uuid default auth.uid(),
  updated_at       timestamptz not null default now(),
  primary key (pair_id, user_id)
);

-- 描いた線（座標は画面の幅を 1 とした値）
create table if not exists public.strokes (
  id          uuid primary key,
  pair_id     uuid not null references public.pairs(id) on delete cascade,
  user_id     uuid not null default auth.uid(),
  color       text not null,
  width       real not null,
  erase       boolean not null default false,
  points      jsonb not null,
  created_at  timestamptz not null default now()
);
create index if not exists strokes_pair_created_idx on public.strokes(pair_id, created_at);

-- ---------- アプリ（ログイン済みユーザー）に表の使用を許可 ----------
-- どの「行」を触れるかは、下のアクセスルール（RLS）でさらに絞り込む
grant usage on schema public to authenticated;
grant select                 on public.pairs        to authenticated;
grant select                 on public.pair_members to authenticated;
grant select, insert, update on public.screens      to authenticated;
grant select, insert, delete on public.strokes      to authenticated;

-- ---------- 補助関数 ----------

-- ログイン中の人が所属するペアのID
create or replace function public.my_pair_id()
returns uuid
language sql stable security definer
set search_path = public
as $$
  select pair_id from public.pair_members where user_id = auth.uid()
$$;

-- ---------- アクセスルール（Row Level Security） ----------

alter table public.pairs        enable row level security;
alter table public.pair_members enable row level security;
alter table public.screens      enable row level security;
alter table public.strokes      enable row level security;

drop policy if exists "pairs: members read" on public.pairs;
create policy "pairs: members read" on public.pairs
  for select to authenticated using (id = public.my_pair_id());

drop policy if exists "pair_members: members read" on public.pair_members;
create policy "pair_members: members read" on public.pair_members
  for select to authenticated using (pair_id = public.my_pair_id());

drop policy if exists "screens: members read" on public.screens;
create policy "screens: members read" on public.screens
  for select to authenticated using (pair_id = public.my_pair_id());

drop policy if exists "screens: members insert" on public.screens;
create policy "screens: members insert" on public.screens
  for insert to authenticated with check (
    pair_id = public.my_pair_id()
    and user_id in (select m.user_id from public.pair_members m where m.pair_id = public.my_pair_id())
  );

drop policy if exists "screens: members update" on public.screens;
create policy "screens: members update" on public.screens
  for update to authenticated
  using (pair_id = public.my_pair_id())
  with check (
    pair_id = public.my_pair_id()
    and user_id in (select m.user_id from public.pair_members m where m.pair_id = public.my_pair_id())
  );

drop policy if exists "strokes: members read" on public.strokes;
create policy "strokes: members read" on public.strokes
  for select to authenticated using (pair_id = public.my_pair_id());

drop policy if exists "strokes: members insert own" on public.strokes;
create policy "strokes: members insert own" on public.strokes
  for insert to authenticated with check (pair_id = public.my_pair_id() and user_id = auth.uid());

drop policy if exists "strokes: members delete" on public.strokes;
create policy "strokes: members delete" on public.strokes
  for delete to authenticated using (pair_id = public.my_pair_id());

-- ---------- ペアを作る / 参加する / 解除する ----------

create or replace function public.create_pair()
returns json
language plpgsql security definer
set search_path = public
as $$
declare
  v_code text;
  v_pair uuid;
begin
  if auth.uid() is null then
    raise exception 'ログインしていません';
  end if;
  if exists (select 1 from pair_members where user_id = auth.uid()) then
    raise exception 'すでにペアに参加しています';
  end if;

  loop
    select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
      into v_code from generate_series(1, 6);
    exit when not exists (select 1 from pairs where code = v_code);
  end loop;

  insert into pairs (code, created_by) values (v_code, auth.uid()) returning id into v_pair;
  insert into pair_members (user_id, pair_id) values (auth.uid(), v_pair);
  return json_build_object('pair_id', v_pair, 'code', v_code);
end;
$$;

create or replace function public.join_pair(p_code text)
returns json
language plpgsql security definer
set search_path = public
as $$
declare
  v_pair uuid;
  v_mine uuid;
begin
  if auth.uid() is null then
    raise exception 'ログインしていません';
  end if;

  select id into v_pair from pairs where code = upper(trim(p_code));
  if v_pair is null then
    raise exception 'コードが見つかりません';
  end if;

  select pair_id into v_mine from pair_members where user_id = auth.uid();
  if v_mine = v_pair then
    return json_build_object('pair_id', v_pair);
  elsif v_mine is not null then
    raise exception 'すでに別のペアに参加しています';
  end if;

  -- 同時参加を防ぐためにペアをロック
  perform 1 from pairs where id = v_pair for update;
  if (select count(*) from pair_members where pair_id = v_pair) >= 2 then
    raise exception 'このペアはもう2人そろっています';
  end if;

  insert into pair_members (user_id, pair_id) values (auth.uid(), v_pair);
  return json_build_object('pair_id', v_pair);
end;
$$;

create or replace function public.leave_pair()
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_pair uuid;
begin
  delete from pair_members where user_id = auth.uid() returning pair_id into v_pair;
  if v_pair is not null and not exists (select 1 from pair_members where pair_id = v_pair) then
    delete from pairs where id = v_pair;  -- 誰もいなくなったら線や背景の記録ごと削除
  end if;
end;
$$;

revoke all on function public.my_pair_id()        from public, anon;
revoke all on function public.create_pair()       from public, anon;
revoke all on function public.join_pair(text)     from public, anon;
revoke all on function public.leave_pair()        from public, anon;
grant execute on function public.my_pair_id()     to authenticated;
grant execute on function public.create_pair()    to authenticated;
grant execute on function public.join_pair(text)  to authenticated;
grant execute on function public.leave_pair()     to authenticated;

-- ---------- リアルタイム通信（同じペアの人だけ送受信できる） ----------

drop policy if exists "realtime: pair members receive" on realtime.messages;
create policy "realtime: pair members receive" on realtime.messages
  for select to authenticated
  using ((select realtime.topic()) = 'pair:' || public.my_pair_id()::text);

drop policy if exists "realtime: pair members send" on realtime.messages;
create policy "realtime: pair members send" on realtime.messages
  for insert to authenticated
  with check ((select realtime.topic()) = 'pair:' || public.my_pair_id()::text);

-- ---------- 背景画像の保存場所（非公開） ----------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('backgrounds', 'backgrounds', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

drop policy if exists "backgrounds: members read" on storage.objects;
create policy "backgrounds: members read" on storage.objects
  for select to authenticated
  using (bucket_id = 'backgrounds' and (storage.foldername(name))[1] = public.my_pair_id()::text);

drop policy if exists "backgrounds: members upload" on storage.objects;
create policy "backgrounds: members upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'backgrounds' and (storage.foldername(name))[1] = public.my_pair_id()::text);

drop policy if exists "backgrounds: members delete" on storage.objects;
create policy "backgrounds: members delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'backgrounds' and (storage.foldername(name))[1] = public.my_pair_id()::text);
