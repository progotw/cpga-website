-- 棋士互相看得到報名名單
--
-- entries 的讀取規則是 user_id = auth.uid() or is_admin()，棋士只讀得到
-- 自己那一列。要讓大家看到彼此，不能去放寬那條規則——放寬了，棋士自填的
-- 備註（「1/25不方便出席」這類私人行程）和秘書處註記會跟著一起看得到，
-- RLS 是列級的，擋不住個別欄位。
--
-- 改成開一個函式，只回姓名與棋士編號。備註從源頭就不在回傳值裡，
-- 前端怎麼寫都拿不到。

create or replace function public.tournament_roster(p_tournament bigint)
returns table (player_id text, display_name text)
language sql
stable
security definer
set search_path = public
as $$
  select e.player_id, e.display_name
  from public.entries e
  where e.tournament_id = p_tournament
    and not e.withdrawn
  order by e.created_at;
$$;

comment on function public.tournament_roster(bigint) is
  '某場賽事目前的報名名單，只有姓名與棋士編號。'
  ' 刻意不回傳備註：那是棋士自填的私人行程，只有秘書處該看到。';

-- 未登入者看不到。報名名單是專區內的東西，不對外公開。
revoke all on function public.tournament_roster(bigint) from public, anon;
grant execute on function public.tournament_roster(bigint) to authenticated;
