-- ===========================================================================
-- 秘書處代為報名
--
-- 在 Supabase 的 SQL Editor 貼上執行。可重複執行。
-- 需先執行過 schema_entries.sql。
--
-- 名錄 139 位職業棋士，開了帳號的只有 56 位。年長的棋士多半不會自己上線，
-- 只收線上報名的話名單會缺一大半，秘書處還是得另外用電話與紙本補。
-- 這裡讓秘書處在後台直接登錄，沒有帳號的棋士也填得進去。
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- user_id 改為可為空
--
-- 原本是 not null，沒有帳號的棋士根本填不進去。
--
-- 順帶解掉一個矛盾：原本同時寫了 not null 與 on delete set null，
-- 帳號一旦被刪除，刪除動作會因為違反 not null 而失敗。改成可為空之後，
-- 棋士帳號刪掉，報名紀錄會留下來並保留 player_id 與 display_name，
-- 這正是當初把姓名也存一份的用意。
-- ---------------------------------------------------------------------------
alter table public.entries alter column user_id drop not null;

-- ---------------------------------------------------------------------------
-- 一人一場仍然只能一筆
--
-- 原本靠 unique (tournament_id, user_id)。user_id 可為空之後這道就失效了
-- ——Postgres 視每個 null 為相異值，代填的幾十筆全是 null，擋不住重複。
-- 改用兩道部分索引：有帳號的用 user_id 擋，代填的用 player_id 擋。
--
-- 兩道同時存在是刻意的：秘書處代填時若那位棋士有帳號，就連 user_id 一起寫，
-- 他自己登入後看得到、也能自行取消；之後他再按一次報名會被 user_id 那道擋下，
-- 不會變成兩筆。
-- ---------------------------------------------------------------------------
alter table public.entries drop constraint if exists entries_once;

create unique index if not exists entries_once_user
  on public.entries (tournament_id, user_id) where user_id is not null;

create unique index if not exists entries_once_player
  on public.entries (tournament_id, player_id) where player_id <> '';

-- ---------------------------------------------------------------------------
-- 分得出是誰報的
--
-- 名單要看得出哪些是棋士自己線上報的、哪些是秘書處打電話問完代填的。
-- 出缺席爭議時這一欄就是依據。
-- ---------------------------------------------------------------------------
alter table public.entries
  add column if not exists by_admin boolean not null default false;

comment on column public.entries.by_admin is
  '秘書處代為報名。棋士自己線上報名的為 false。';

-- ---------------------------------------------------------------------------
-- 棋士不得竄改身分欄位、秘書處註記與代填標記
--
-- 取代 schema_entries.sql 裡的同名函式，多擋一個 by_admin，
-- 並且連 insert 也擋——原本只在 update 時把關，棋士自己線上報名時
-- 大可在那一筆寫上 by_admin = true，名單就分不出是誰報的了。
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
    new.by_admin   := false;
    new.admin_note := '';
    return new;
  end if;

  new.tournament_id := old.tournament_id;
  new.user_id       := old.user_id;
  new.player_id     := old.player_id;
  new.display_name  := old.display_name;
  new.admin_note    := old.admin_note;
  new.by_admin      := old.by_admin;
  new.created_at    := old.created_at;
  return new;
end;
$$;

drop trigger if exists entries_guard on public.entries;
create trigger entries_guard
  before insert or update on public.entries
  for each row execute function public.entries_guard();
