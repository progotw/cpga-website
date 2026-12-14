-- 報名名單的排序方式（每場賽事各自設定）
--
-- 兩種：
--   rank  依段位，同段位依年齡（長者在前）。一般賽事用這個。
--   fee   依該年度「採計」獎金排名。海峰盃、快棋爭霸戰、龍星賽這類
--         「第一場對手安排依對局獎金收入排行決定」的賽事用這個（簡章原文）。
--         用採計而不是總額：總額含限制賽與女子賽，和院方榜單的名次對不上。
--         名次直接取 ranks->'counted'->>'rank'，那是 fetch_fees.py 照院方
--         榜單算好的，並列的處理方式跟著榜單走，這裡不要自己重算。
--
-- 年度一定要能指定，不能用「今年」。海峰盃 12/28 截止、比賽在 2027 年，
-- 用當年度就會去抓 2027 的空資料，名單會整個亂掉而且看不出哪裡錯。
--
-- 注意：依獎金排名會讓棋士看出彼此的收入高低順序（金額仍然看不到）。
-- player_fees 原本的規則是只有本人與管理員讀得到。這是刻意放寬，
-- 僅限於有設定 fee 的賽事，而那些賽事的簡章本來就寫明依此排序編排。

alter table public.tournaments
  add column if not exists roster_order text not null default 'rank',
  add column if not exists roster_fee_year int;

alter table public.tournaments
  drop constraint if exists tournaments_roster_order;
alter table public.tournaments
  add constraint tournaments_roster_order
  check (roster_order in ('rank', 'fee'));

comment on column public.tournaments.roster_order is
  'rank＝依段位（同段位依年齡）；fee＝依對局獎金收入排名（取採計名次）。';
comment on column public.tournaments.roster_fee_year is
  'roster_order 為 fee 時要用哪一年的獎金。跨年度的賽事一定要填。';


create or replace function public.tournament_roster(p_tournament bigint)
returns table (player_id text, display_name text)
language sql
stable
security definer
set search_path = public
as $$
  select e.player_id, e.display_name
  from public.entries e
  left join public.tournaments t on t.id = e.tournament_id
  left join public.player_birthdays b on b.player_id = e.player_id
  left join public.player_fees f
         on f.player_id = e.player_id
        and t.roster_order = 'fee'
        and f.year = coalesce(t.roster_fee_year,
                              extract(year from now() at time zone 'Asia/Taipei')::int)
  where e.tournament_id = p_tournament
    and not e.withdrawn
  order by
    -- 依採計獎金名次，第 1 名在前。沒上採計榜的排最後，
    -- 不要插進中間裝成某個名次。
    case when t.roster_order = 'fee'
          and (f.ranks -> 'counted' ->> 'rank') is not null
         then 0 else 1 end asc,
    case when t.roster_order = 'fee'
         then (f.ranks -> 'counted' ->> 'rank')::int end asc nulls last,
    -- 依段位：段位不在資料庫（在 players.json），由前端排；
    -- 這裡先排好年紀，前端用穩定排序依段位排一次，同段位的年紀順序就留著。
    coalesce(
      b.birth_date::text,
      case when b.birth_year is not null then b.birth_year::text || '-00-00' end,
      '9999-99-99'
    ) asc,
    e.created_at asc;
$$;

comment on function public.tournament_roster(bigint) is
  '某場賽事目前的報名名單，只有姓名與棋士編號。'
  ' 依賽事設定排序：依段位（同段位依年齡）或依採計獎金名次。'
  ' 刻意不回傳備註、生日與金額——那些只在函式內部用來決定順序。';

revoke all on function public.tournament_roster(bigint) from public, anon;
grant execute on function public.tournament_roster(bigint) to authenticated;
