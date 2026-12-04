-- ===========================================================================
-- 棋士內部表決
--
-- 只有「有棋士帳號」的人能投，一人一票，匿名計票。
--
-- 匿名是靠「把票拆成兩張表」做到的：
--   poll_voters  只記「誰投過了」，不記投了什麼 → 可以算投票率、可以催票
--   poll_ballots 只記「投了什麼」，不記是誰     → 計票用
-- 兩張表沒有任何欄位可以互相對應（ballots 連時間都不存，id 是隨機 uuid，
-- 所以也不能用先後順序推回去）。秘書處從後台看到的就是這兩份互不相干的資料。
--
-- 寫入一律經過 cast_vote()，網頁不能直接 insert 任何一張表——
-- 開放直接寫入的話，兩張表就可能被湊成一張（同一個請求、同一個時間）。
--
-- 票數在截止前不公開（包括秘書處），避免看到風向才投。
-- 截止前看得到的只有投票率。
-- ===========================================================================

-- --- 表 -------------------------------------------------------------------

create table if not exists public.polls (
  id         uuid primary key default gen_random_uuid(),
  title      text not null,
  body       text not null default '',          -- 說明，可空白
  options    jsonb not null,                    -- 例：'["贊成","反對","棄權"]'
  opens_at   timestamptz not null default now(),
  closes_at  timestamptz not null,
  active     boolean not null default true,     -- 設 false 等於撤下，棋士看不到
  created_at timestamptz not null default now()
);

-- 誰投過了（不含投了什麼）。主鍵就是「一人一票」的保證，
-- 不是靠前端擋——前端擋得住手滑，擋不住重送。
create table if not exists public.poll_voters (
  poll_id   uuid not null references public.polls(id) on delete cascade,
  player_id text not null,
  voted_at  timestamptz not null default now(),
  primary key (poll_id, player_id)
);

-- 投了什麼（不含是誰）。刻意沒有時間欄位。
create table if not exists public.poll_ballots (
  id      uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.polls(id) on delete cascade,
  choice  text not null
);

create index if not exists poll_ballots_poll_idx on public.poll_ballots (poll_id);

alter table public.polls       enable row level security;
alter table public.poll_voters enable row level security;
alter table public.poll_ballots enable row level security;

-- --- 權限 -----------------------------------------------------------------

-- 投票單本身：登入者讀得到（進得了棋士專區的只有棋士和管理員）。
-- 新增／修改一律在 SQL Editor 做，網頁沒有開。
drop policy if exists polls_read on public.polls;
create policy polls_read on public.polls
  for select to authenticated
  using (active);

-- 「誰投過了」：本人看得到自己那一列（用來顯示「您已投票」），
-- 管理員看得到全部（用來催票）。兩邊都只能讀。
drop policy if exists poll_voters_read_own on public.poll_voters;
create policy poll_voters_read_own on public.poll_voters
  for select to authenticated
  using (player_id = public.my_player_id());

drop policy if exists poll_voters_admin_read on public.poll_voters;
create policy poll_voters_admin_read on public.poll_voters
  for select to authenticated
  using (public.is_admin());

-- poll_ballots 故意不給任何政策：開了 RLS 又沒有政策，
-- 等於網頁端誰都讀不到原始票。票數一律經過底下的 poll_counts()。

-- --- 投票 -----------------------------------------------------------------

create or replace function public.cast_vote(p_poll uuid, p_choice text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player text;
  v_poll   public.polls%rowtype;
begin
  v_player := public.my_player_id();
  if v_player is null or v_player = '' then
    -- 管理員也會走到這裡：管理員沒有棋士編號，所以不能投票，只能看。
    return '沒有對應的棋士編號，不能投票。請洽秘書處。';
  end if;

  select * into v_poll from public.polls where id = p_poll;
  if not found or not v_poll.active then
    return '找不到這個表決。';
  end if;
  if now() < v_poll.opens_at then
    return '這個表決還沒開始。';
  end if;
  if now() > v_poll.closes_at then
    return '這個表決已經截止了。';
  end if;

  -- 選項必須是這張投票單上有的。前端送什麼來都一樣要檢查。
  if not exists (
    select 1 from jsonb_array_elements_text(v_poll.options) o(v) where o.v = p_choice
  ) then
    return '選項不正確。';
  end if;

  -- 先記「誰投過了」。重複投票會在這一步被主鍵擋下來，
  -- 整個函式是一個交易，擋下來的話票也不會進 ballots。
  begin
    insert into public.poll_voters (poll_id, player_id) values (p_poll, v_player);
  exception when unique_violation then
    return '您已經投過票了。';
  end;

  insert into public.poll_ballots (poll_id, choice) values (p_poll, p_choice);
  return 'ok';
end;
$$;

revoke all on function public.cast_vote(uuid, text) from public;
grant execute on function public.cast_vote(uuid, text) to authenticated;

-- --- 投票率（截止前也看得到）---------------------------------------------

create or replace function public.poll_turnout(p_poll uuid)
returns table (voted integer, eligible integer)
language sql
security definer
set search_path = public
as $$
  select
    (select count(*)::int from public.poll_voters where poll_id = p_poll),
    -- 有帳號、而且綁了棋士編號的人才投得了票，分母就只能算這些人。
    (select count(*)::int from public.profiles
      where role = 'player' and coalesce(player_id, '') <> '');
$$;

revoke all on function public.poll_turnout(uuid) from public;
grant execute on function public.poll_turnout(uuid) to authenticated;

-- --- 票數（截止之後才回答）-----------------------------------------------

create or replace function public.poll_counts(p_poll uuid)
returns table (choice text, votes integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_poll public.polls%rowtype;
begin
  select * into v_poll from public.polls where id = p_poll;
  if not found then
    return;
  end if;
  -- 截止前誰問都不給，管理員也一樣。
  if now() <= v_poll.closes_at then
    return;
  end if;

  return query
    select o.v, (select count(*)::int from public.poll_ballots b
                  where b.poll_id = p_poll and b.choice = o.v)
    from jsonb_array_elements_text(v_poll.options) o(v);
end;
$$;

revoke all on function public.poll_counts(uuid) from public;
grant execute on function public.poll_counts(uuid) to authenticated;

-- --- 催票名單（只有管理員）-----------------------------------------------

create or replace function public.poll_pending(p_poll uuid)
returns table (player_id text, display_name text)
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    return;
  end if;
  return query
    select p.player_id, p.display_name
    from public.profiles p
    where p.role = 'player'
      and coalesce(p.player_id, '') <> ''
      and not exists (
        select 1 from public.poll_voters v
        where v.poll_id = p_poll and v.player_id = p.player_id)
    order by p.display_name;
end;
$$;

revoke all on function public.poll_pending(uuid) from public;
grant execute on function public.poll_pending(uuid) to authenticated;

-- --- 自我檢查 -------------------------------------------------------------

select '政策檢查' as 檢查項目,
       count(*) filter (where tablename = 'poll_ballots') as 原始票的政策_應為0,
       count(*) filter (where cmd <> 'SELECT') as 可寫入的政策_應為0,
       count(*) filter (where 'anon' = any (roles) or 'public' = any (roles)) as 開放匿名_應為0
from pg_policies
where schemaname = 'public'
  and tablename in ('polls', 'poll_voters', 'poll_ballots');
