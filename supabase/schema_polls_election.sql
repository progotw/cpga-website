-- ===========================================================================
-- 表決加上「選舉」：一張票可以投好幾個人
--
-- 棋士會委員選舉用的。跟一般表決的差別只有兩個：
--   1. 選項是棋士（poll_candidates），不是自己打的字；
--   2. 一張票可以勾 min_picks ~ max_picks 位（委員選舉是 1~7）。
--
-- 年齡限制也放在這裡。規則是「以某一天為基準日，未滿幾歲不能投也不能被選」，
-- 基準日和歲數都存在投票單上（age_cutoff、min_age），不是寫死在程式裡——
-- 下次改成別的歲數或別的基準日就不用再改一次程式。
--
-- 年齡來自 player_birthdays（只有管理員讀得到的那張表）。
-- **沒有生日資料的人不能投、也不能被選**：系統不能用猜的決定誰有投票權。
-- 真的漏了誰，補一筆生日進 player_birthdays 就會自動恢復。
--
-- 匿名的做法跟一般表決完全一樣：poll_voters 記誰投過、poll_ballots 記投了什麼，
-- 兩張表對不起來。投 7 個人就是 7 列獨立的 ballots，**不記哪 7 列是同一張票**，
-- 所以也看不出某個人的那一組名單。
-- ===========================================================================

-- --- 投票單加欄位 ---------------------------------------------------------

alter table public.polls
  add column if not exists min_picks  int  not null default 1,
  add column if not exists max_picks  int  not null default 1,
  add column if not exists min_age    int,            -- null = 不限年齡
  add column if not exists age_cutoff date;           -- 算年齡的基準日

comment on column public.polls.max_picks is
  '一張票最多可以勾幾個。一般表決是 1，委員選舉是 7。';
comment on column public.polls.age_cutoff is
  '年齡以這一天計算。例：2027-01-01 搭配 min_age=20，就是 2007-01-01（含）以前出生的人有資格。';

-- --- 候選人 ---------------------------------------------------------------

-- name 和 rank 是「當下的樣子」，故意存起來不另外去抓：
-- 選舉是有時間點的紀錄，事後有人升段或離開名錄，票上的名字不該跟著變。
create table if not exists public.poll_candidates (
  poll_id   uuid not null references public.polls(id) on delete cascade,
  player_id text not null,
  name      text not null,
  rank      text not null default '',
  sort      int  not null default 0,
  primary key (poll_id, player_id)
);

alter table public.poll_candidates enable row level security;

drop policy if exists poll_candidates_read on public.poll_candidates;
create policy poll_candidates_read on public.poll_candidates
  for select to authenticated
  using (exists (select 1 from public.polls p where p.id = poll_id and p.active));

-- --- 有沒有資格（年齡）---------------------------------------------------

create or replace function public.poll_age_ok(p_poll uuid, p_player text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when p_player is null or p_player = '' then false
    when (select min_age from public.polls where id = p_poll) is null then true
    else exists (
      select 1
      from public.polls p
      join public.player_birthdays b on b.player_id = p_player
      where p.id = p_poll
        -- 只知道年份的人，用那一年的 12/31 算（往小的算，不會高估年齡）
        and coalesce(b.birth_date, make_date(b.birth_year, 12, 31))
            <= (coalesce(p.age_cutoff, current_date) - (p.min_age || ' years')::interval)
    )
  end;
$$;

revoke all on function public.poll_age_ok(uuid, text) from public;
grant execute on function public.poll_age_ok(uuid, text) to authenticated;

-- --- 投票（可複選）-------------------------------------------------------

create or replace function public.cast_votes(p_poll uuid, p_choices text[])
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_player text;
  v_poll   public.polls%rowtype;
  v_n      int;
  v_c      text;
begin
  v_player := public.my_player_id();
  if v_player is null or v_player = '' then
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

  if not public.poll_age_ok(p_poll, v_player) then
    return '您不符合這次投票的資格。如果您認為有誤，請洽秘書處。';
  end if;

  -- 先去掉重複：同一個人勾兩次只能算一票
  select array_agg(distinct x) into p_choices
  from unnest(coalesce(p_choices, array[]::text[])) x;
  v_n := coalesce(array_length(p_choices, 1), 0);

  if v_n < v_poll.min_picks then
    return '至少要選 ' || v_poll.min_picks || ' 位。';
  end if;
  if v_n > v_poll.max_picks then
    return '最多只能選 ' || v_poll.max_picks || ' 位。';
  end if;

  -- 每一個選擇都必須在這張票上。前端送什麼來都一樣要檢查。
  foreach v_c in array p_choices loop
    if exists (select 1 from public.poll_candidates where poll_id = p_poll) then
      if not exists (select 1 from public.poll_candidates
                      where poll_id = p_poll and player_id = v_c) then
        return '名單上沒有這個人。';
      end if;
    else
      if not exists (select 1 from jsonb_array_elements_text(v_poll.options) o(v)
                      where o.v = v_c) then
        return '選項不正確。';
      end if;
    end if;
  end loop;

  -- 一人一票：重複投票會在這一步被主鍵擋下來。
  -- 整個函式是一個交易，擋下來的話票也不會進 ballots。
  begin
    insert into public.poll_voters (poll_id, player_id) values (p_poll, v_player);
  exception when unique_violation then
    return '您已經投過票了。';
  end;

  -- 勾了幾位就寫幾列，彼此之間不留任何「同一張票」的記號。
  insert into public.poll_ballots (poll_id, choice)
  select p_poll, x from unnest(p_choices) x;

  return 'ok';
end;
$$;

revoke all on function public.cast_votes(uuid, text[]) from public;
grant execute on function public.cast_votes(uuid, text[]) to authenticated;

-- --- 票數（截止之後才回答）-----------------------------------------------
-- 改寫成也看得懂候選人：有候選人名單就回姓名，照得票數排序。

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
  if now() <= v_poll.closes_at then      -- 截止前誰問都不給，管理員也一樣
    return;
  end if;

  if exists (select 1 from public.poll_candidates where poll_id = p_poll) then
    return query
      select c.name || '　' || c.rank,
             (select count(*)::int from public.poll_ballots b
               where b.poll_id = p_poll and b.choice = c.player_id)
      from public.poll_candidates c
      where c.poll_id = p_poll
      order by 2 desc, c.sort;
  else
    return query
      select o.v, (select count(*)::int from public.poll_ballots b
                    where b.poll_id = p_poll and b.choice = o.v)
      from jsonb_array_elements_text(v_poll.options) o(v);
  end if;
end;
$$;

-- --- 投票率：分母要扣掉沒資格的人 ----------------------------------------

create or replace function public.poll_turnout(p_poll uuid)
returns table (voted integer, eligible integer)
language sql
security definer
set search_path = public
as $$
  select
    (select count(*)::int from public.poll_voters where poll_id = p_poll),
    (select count(*)::int from public.profiles p
      where p.role = 'player'
        and coalesce(p.player_id, '') <> ''
        and public.poll_age_ok(p_poll, p.player_id));
$$;

-- --- 催票名單：同樣只算有資格的人 ----------------------------------------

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
      and public.poll_age_ok(p_poll, p.player_id)
      and not exists (
        select 1 from public.poll_voters v
        where v.poll_id = p_poll and v.player_id = p.player_id)
    order by p.display_name;
end;
$$;

-- --- 自我檢查 -------------------------------------------------------------

select '政策檢查' as 檢查項目,
       count(*) filter (where tablename = 'poll_ballots') as 原始票的政策_應為0,
       count(*) filter (where cmd <> 'SELECT') as 可寫入的政策_應為0,
       count(*) filter (where 'anon' = any (roles) or 'public' = any (roles)) as 開放匿名_應為0
from pg_policies
where schemaname = 'public'
  and tablename in ('polls', 'poll_voters', 'poll_ballots', 'poll_candidates');
