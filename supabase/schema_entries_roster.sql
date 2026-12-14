-- 棋士互相看得到報名名單
--
-- entries 的讀取規則是 user_id = auth.uid() or is_admin()，棋士只讀得到
-- 自己那一列。要讓大家看到彼此，不能去放寬那條規則——放寬了，棋士自填的
-- 備註（「1/25不方便出席」這類私人行程）和秘書處註記會跟著一起看得到，
-- RLS 是列級的，擋不住個別欄位。
--
-- 改成開一個函式，只回姓名與棋士編號。備註從源頭就不在回傳值裡，
-- 前端怎麼寫都拿不到。
--
-- 排序：同段位的依年紀，長者在前。
-- 段位不在資料庫裡（在 players.json），所以段位由前端排；這裡先把年紀
-- 排好，前端再用穩定排序依段位排一次，同段位的年紀順序就留著了。
-- 生日是個人資料，只在這個函式裡面用來決定順序，不出現在回傳值。
-- 公開簡介雖然也寫了出生年，但 146 位裡只有 63 位寫得出來，不夠用。

create or replace function public.tournament_roster(p_tournament bigint)
returns table (player_id text, display_name text)
language sql
stable
security definer
set search_path = public
as $$
  select e.player_id, e.display_name
  from public.entries e
  left join public.player_birthdays b on b.player_id = e.player_id
  where e.tournament_id = p_tournament
    and not e.withdrawn
  order by
    coalesce(
      b.birth_date::text,
      -- 只知道年份的，排在該年最前面（00-00 比任何月日都小）
      case when b.birth_year is not null then b.birth_year::text || '-00-00' end,
      -- 查不到生日的排最後，不要插進中間裝成某個年紀
      '9999-99-99'
    ) asc,
    e.created_at asc;
$$;

comment on function public.tournament_roster(bigint) is
  '某場賽事目前的報名名單，只有姓名與棋士編號，依年紀排序（長者在前）。'
  ' 刻意不回傳備註：那是棋士自填的私人行程，只有秘書處該看到。'
  ' 也不回傳生日：生日只在函式內部用來決定順序。';

-- 未登入者看不到。報名名單是專區內的東西，不對外公開。
revoke all on function public.tournament_roster(bigint) from public, anon;
grant execute on function public.tournament_roster(bigint) to authenticated;
