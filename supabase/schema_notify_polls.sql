-- ===========================================================================
-- 表決提醒：截止前 3 天自動通知還沒投票的棋士
--
-- 在 Supabase 的 SQL Editor 貼上執行。可重複執行。
-- 需先執行過 schema_notify_queue.sql、schema_polls.sql、
-- schema_polls_election.sql、schema_polls_exclude.sql。
--
-- 為什麼要做：
--   原本的佇列只認賽事（notify_queue.tournament_id 不可為空），表決完全沒有
--   通知管道。2026 年度的 MVP 與最佳新秀票選開了兩週，61 位有資格的棋士
--   只有 1 位投票——不是不想投，是沒人知道有這件事。
--
-- 作法：
--   把佇列改成「一列對一場賽事，或對一個表決」，兩者只能有一個。
--   寄送上限、每日額度、重複保護全部沿用原本那一套，不另外開一條管道。
--   提醒的時機、對象判斷也比照賽事：截止前 3 天、只寄給還沒投的人。
--
-- 刻意不做「表決開始時公告」：
--   表決多半跟著賽事或年度作業走，開始時通常已經有別的信在講。
--   要公告的話秘書處自己寄，不佔用每天 80 封的額度。
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 佇列改成也收表決
-- ---------------------------------------------------------------------------

alter table public.notify_queue
  alter column tournament_id drop not null;

alter table public.notify_queue
  add column if not exists poll_id uuid references public.polls(id) on delete cascade;

comment on column public.notify_queue.poll_id is
  '表決提醒的對象。與 tournament_id 二擇一，不會同時有值。';

-- kind 多一種
alter table public.notify_queue drop constraint if exists notify_queue_kind_check;
alter table public.notify_queue
  add constraint notify_queue_kind_check
  check (kind in ('announce', 'remind', 'poll_remind'));

-- 賽事通知一定有 tournament_id，表決提醒一定有 poll_id，而且只能有一個。
-- 少了這條，程式寫錯就會排出兩邊都空的資料列，要等到寄的時候才發現。
alter table public.notify_queue drop constraint if exists notify_queue_target;
alter table public.notify_queue
  add constraint notify_queue_target check (
    (kind in ('announce', 'remind')
       and tournament_id is not null and poll_id is null)
    or
    (kind = 'poll_remind'
       and poll_id is not null and tournament_id is null)
  );

-- 原本的 notify_queue_once 是 unique (kind, tournament_id, user_id)。
-- 表決的資料列 tournament_id 是 null，而 null 在 unique 裡彼此不相等，
-- 那條限制擋不住重複，所以表決要自己一條。
create unique index if not exists notify_queue_poll_once
  on public.notify_queue (kind, poll_id, user_id)
  where poll_id is not null;


-- ---------------------------------------------------------------------------
-- 截止前 3 天：把還沒投票、而且有資格投的棋士排進佇列
--
-- 資格用 poll_voter_ok()，跟投票、投票率分母、催票名單是同一個判斷，
-- 所以被年齡或 exclude_players 排除的人不會收到信。
-- ---------------------------------------------------------------------------
create or replace function public.enqueue_poll_reminders()
returns int
language plpgsql security definer set search_path = public
as $$
declare n int;
begin
  insert into public.notify_queue (kind, poll_id, user_id, email)
  select 'poll_remind', p.id, au.id, au.email
  from public.polls p
  cross join public.profiles pr
  join auth.users au on au.id = pr.id
  where p.active
    and p.opens_at <= now()
    and p.closes_at > now()
    and p.closes_at <= now() + interval '3 days'
    and pr.role = 'player'
    and coalesce(pr.player_id, '') <> ''
    and au.email is not null
    and public.poll_voter_ok(p.id, pr.player_id)
    and not exists (
      select 1 from public.poll_voters v
      where v.poll_id = p.id and v.player_id = pr.player_id)
  on conflict (kind, poll_id, user_id) where poll_id is not null do nothing;
  get diagnostics n = row_count;
  return n;
end;
$$;


-- ---------------------------------------------------------------------------
-- 掛進每天早上的排程
--
-- 排程（cron.job 'cpga-notify-queue'）呼叫的是 enqueue_reminders()，
-- 而那個排程的內容裡寫著 NOTIFY_SECRET。重建排程就得再貼一次那串，
-- 會留在 SQL Editor 的查詢紀錄裡。所以這裡不動排程，
-- 改成讓 enqueue_reminders() 自己順便把表決也排進去。
--
-- 回傳值因此變成「賽事提醒 + 表決提醒」的總筆數。
-- ---------------------------------------------------------------------------
create or replace function public.enqueue_reminders()
returns int
language plpgsql security definer set search_path = public
as $$
declare n int;
begin
  insert into public.notify_queue (kind, tournament_id, user_id, email)
  select 'remind', t.id, r.user_id, r.email
  from public.tournaments t
  cross join public.player_recipients() r
  where t.published
    and t.closes_at is not null
    and t.closes_at > now()
    and t.closes_at <= now() + interval '3 days'
    and (t.opens_at is null or t.opens_at <= now())
    and not exists (
      select 1 from public.entries e
      where e.tournament_id = t.id and e.user_id = r.user_id)
    and not exists (
      select 1 from public.notify_queue q
      where q.kind = 'announce' and q.tournament_id = t.id and q.user_id = r.user_id
        and (q.status = 'pending' or q.sent_at > now() - interval '1 day'))
  on conflict on constraint notify_queue_once do nothing;
  get diagnostics n = row_count;

  return n + public.enqueue_poll_reminders();
end;
$$;


-- ---------------------------------------------------------------------------
-- 驗收
--
-- 「現在會排幾封」是試算：這個查詢不寫入任何東西，只算出如果現在跑排程，
-- 表決提醒會排出幾封。要真的排要等排程，或手動 select enqueue_poll_reminders();
-- ---------------------------------------------------------------------------
select p.title as 表決,
       to_char(p.closes_at at time zone 'Asia/Taipei', 'MM/DD HH24:MI') as 截止,
       count(*) as 還沒投票且有資格,
       (p.closes_at <= now() + interval '3 days') as 已進入提醒期間
from public.polls p
cross join public.profiles pr
where p.active
  and p.closes_at > now()
  and pr.role = 'player'
  and coalesce(pr.player_id, '') <> ''
  and public.poll_voter_ok(p.id, pr.player_id)
  and not exists (
    select 1 from public.poll_voters v
    where v.poll_id = p.id and v.player_id = pr.player_id)
group by p.id, p.title, p.closes_at
order by p.closes_at;
