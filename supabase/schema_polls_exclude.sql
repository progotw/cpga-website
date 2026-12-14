-- 投票資格：排除特定棋士
--
-- 2026 年度票選要排除 2027 年才入段的 7 位：他們 2026 年度還不是職業棋士，
-- 不該參與 2026 年度的票選。但他們已經有棋士帳號、年齡也沒問題，
-- 既有的 poll_age_ok 只看年齡，擋不掉。
--
-- 資格判斷有三個用處（投票、投票率分母、催票名單），三個都要改。
-- 只改投票的話，被排除的人雖然投不了，仍會被算進分母、也會出現在催票名單上。
--
-- poll_age_ok 保持原樣只管年齡，另外包一層 poll_voter_ok，
-- 名稱才對得上它實際在做的事。

alter table public.polls
  add column if not exists exclude_players text[];   -- null = 不排除任何人

comment on column public.polls.exclude_players is
  '不具投票資格的棋士編號。年度票選用來排除當年度還不是職業棋士的人。';

create or replace function public.poll_voter_ok(p_poll uuid, p_player text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  -- any() 裡不能放 (select ...)：那會被當成子查詢形式，變成拿 text 去比
  -- 整個 text[] 欄位，Postgres 直接報 operator does not exist。
  -- 改成在 exists 裡直接引用欄位，any() 才會當成陣列比對。
  -- exclude_players 是 null 時 any(null) 得 null，exists 為假，等於不排除。
  select public.poll_age_ok(p_poll, p_player)
     and not exists (
       select 1
       from public.polls p
       where p.id = p_poll
         and p_player = any(p.exclude_players)
     );
$$;

revoke all on function public.poll_voter_ok(uuid, text) from public;
grant execute on function public.poll_voter_ok(uuid, text) to authenticated;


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

  if not public.poll_voter_ok(p_poll, v_player) then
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
        and public.poll_voter_ok(p_poll, p.player_id));
$$;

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
      and public.poll_voter_ok(p_poll, p.player_id)
      and not exists (
        select 1 from public.poll_voters v
        where v.poll_id = p_poll and v.player_id = p.player_id)
    order by p.display_name;
end;
$$;
