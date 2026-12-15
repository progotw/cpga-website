-- ===========================================================================
-- 投票匿名：把原始票的排列順序打散
--
-- 在 Supabase 的 SQL Editor 貼上執行。可重複執行。
-- 需先執行過 schema_polls.sql（與 schema_polls_election.sql）。
--
-- 原本的漏洞：
--   票拆成兩張表本來是為了匿名——poll_voters 只記「誰投過了」，
--   poll_ballots 只記「投了什麼」，兩張表沒有任何欄位對得起來。
--   但資料列在資料庫裡是照寫入順序排的。poll_ballots 雖然沒有時間欄位，
--   它的實體順序就是投票順序；poll_voters 又有 voted_at。
--   兩邊各自排開、第 N 筆對第 N 筆，單選的票選等於整份名單還原。
--
--   做得到這件事的只有能直接下 SQL 的人（也就是秘書處自己），
--   網站、後台頁面、API 都讀不到 poll_ballots。但信上寫著
--   「秘書處看不到您投了什麼」，那句話就該是真的。
--
-- 補法：
--   每次有人投票，就把那張投票單的所有票刪掉、以隨機順序寫回去，
--   順便換一輪新的 id。寫完之後實體順序與投票順序再也對不上。
--   票數不受影響——poll_counts() 只是數數量，跟順序無關。
--
-- 補不到的部分（要誠實講）：
--   這只擋得住「看一次就還原全部」。能持續監看資料庫的人，
--   仍然可以比對前後兩次的差異，推出中間那一票是誰投的、投了什麼。
--   那是這套設計的極限，不是這支 SQL 修得掉的。
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 把一張投票單的票重新隨機排列
--
-- 先讀進記憶體再刪再寫，是因為「邊讀邊刪同一張表」在同一個語句裡
-- 讀到的是舊快照，寫回去的順序不保證。拆成三步比較笨，但看得懂。
-- 整支函式在一個交易裡，中途失敗就全部回復，不會掉票。
-- 同一張投票單一次只准一個交易進來，理由見函式裡的註解。
-- ---------------------------------------------------------------------------
create or replace function public.shuffle_ballots(p_poll uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare v_choices text[];
begin
  -- 兩個人同時投票會各自跑一次打散。沒有這道鎖的話：
  -- 後面那個交易是用「刪除前的快照」算出要寫回去的內容，
  -- 等前一個交易提交之後，它會把前一個已經寫回去的票再寫一次，
  -- 票數就會憑空變多。鎖要在讀之前拿，拿到之後的查詢才看得到新狀態。
  perform pg_advisory_xact_lock(hashtextextended(p_poll::text, 0));

  select array_agg(b.choice order by random())
    into v_choices
  from public.poll_ballots b
  where b.poll_id = p_poll;

  if v_choices is null then
    return;
  end if;

  delete from public.poll_ballots where poll_id = p_poll;

  -- id 也重新產生：舊 id 留著的話，看過前一次快照的人可以用 id 把
  -- 每一列認回去，等於順序沒有真的打散。
  insert into public.poll_ballots (id, poll_id, choice)
  select gen_random_uuid(), p_poll, c
  from unnest(v_choices) c;
end;
$$;

revoke all on function public.shuffle_ballots(uuid) from public, anon, authenticated;


-- ---------------------------------------------------------------------------
-- 每次投票之後自動打散
--
-- 用「語句層級」的觸發器：複選的票一次寫進好幾列，一個語句打散一次就夠。
-- pg_trigger_depth() 的檢查是必要的——函式自己會再 insert 一次，
-- 沒有這道檢查就會無限遞迴。
-- ---------------------------------------------------------------------------
create or replace function public.shuffle_ballots_after_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare r record;
begin
  if pg_trigger_depth() > 1 then
    return null;
  end if;
  for r in select distinct poll_id from new_rows loop
    perform public.shuffle_ballots(r.poll_id);
  end loop;
  return null;
end;
$$;

drop trigger if exists poll_ballots_shuffle on public.poll_ballots;
create trigger poll_ballots_shuffle
  after insert on public.poll_ballots
  referencing new table as new_rows
  for each statement execute function public.shuffle_ballots_after_insert();


-- ---------------------------------------------------------------------------
-- 既有的票也要打散一次
--
-- 這支 SQL 之前投下的票，實體順序還是投票順序。
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  for r in select id from public.polls loop
    perform public.shuffle_ballots(r.id);
  end loop;
end;
$$;


-- ---------------------------------------------------------------------------
-- 驗收
--
-- 1. 票數有沒有被動到（應該與打散前完全相同）
-- 2. 觸發器在不在
-- ---------------------------------------------------------------------------
select p.title as 表決,
       (select count(*) from public.poll_ballots b where b.poll_id = p.id) as 票數,
       (select count(*) from public.poll_voters v where v.poll_id = p.id) as 投票人數
from public.polls p
order by p.closes_at;

select tgname as 觸發器, tgenabled as 啟用中
from pg_trigger
where tgrelid = 'public.poll_ballots'::regclass and not tgisinternal;
