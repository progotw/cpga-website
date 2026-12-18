-- ===========================================================================
-- 業餘與國外選手報名
--
-- 在 Supabase 的 SQL Editor 貼上執行。可重複執行。
-- 需先執行過 schema_entries.sql 與 schema_entries_proxy.sql。
--
-- 交流賽與邀請賽會有不在職業棋士名錄裡的人：業餘棋手、國外棋士。
-- 原本整套報名只認名錄，這種人填不進去，秘書處只能另外用紙本。
--
-- 資料結構其實早就容得下——schema_entries_proxy.sql 把 user_id 放寬為可空，
-- 當初是為了代年長棋士報名。缺的只有「單位／國籍」這一欄與後台的入口。
-- ===========================================================================

alter table public.entries
  add column if not exists affiliation text not null default '';

comment on column public.entries.affiliation is
  '單位／國籍。業餘與國外選手用，例如「韓國」「台灣大學」「業餘」。職業棋士留空。';

alter table public.entries drop constraint if exists entries_affil_len;
alter table public.entries
  add constraint entries_affil_len check (length(affiliation) <= 60);

-- ---------------------------------------------------------------------------
-- 刻意不加「同一場不得同名」的唯一索引
--
-- 職業棋士靠棋士編號擋重複（entries_once_player），業餘與國外選手沒有編號，
-- 只有姓名字串。硬擋同名會把真的兩個同名的業餘選手擋成一個——
-- 業餘的參賽基數大，同名遠比職業棋士常見，而這種誤擋在報名截止前
-- 沒有人會發現，等到現場才知道少一個人。
--
-- 另一方面，這種列只有管理員加得進來（棋士自助報名那條路寫不出
-- player_id 為空的列），不會有人從外面亂塞。
--
-- 所以改成後台在加入前先查一次、跳出提醒，由承辦人判斷是不是同一個人。
-- 秘書處 2026-12-18 確認採這個做法。
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 棋士不得竄改 affiliation
--
-- 取代 schema_entries_proxy.sql 裡的同名函式，只多擋一個欄位。
-- 不擋的話，棋士自己線上報名時可以在那一筆寫上任意單位，
-- 而這一欄會直接印在對外的文宣名單上。
-- ---------------------------------------------------------------------------
create or replace function public.entries_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.by_admin    := false;
    new.admin_note  := '';
    new.affiliation := '';
    return new;
  end if;

  new.tournament_id := old.tournament_id;
  new.user_id       := old.user_id;
  new.player_id     := old.player_id;
  new.display_name  := old.display_name;
  new.admin_note    := old.admin_note;
  new.by_admin      := old.by_admin;
  new.affiliation   := old.affiliation;
  new.created_at    := old.created_at;
  return new;
end;
$$;

drop trigger if exists entries_guard on public.entries;
create trigger entries_guard
  before insert or update on public.entries
  for each row execute function public.entries_guard();

-- 驗收
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'entries'
      and column_name = 'affiliation')            as 有_affiliation_欄,
  (select count(*) from pg_trigger
    where tgname = 'entries_guard' and not tgisinternal) as 有_guard_觸發器;
