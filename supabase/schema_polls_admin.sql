-- 後台表決管理
--
-- 原本 polls 與 poll_candidates 只開讀取，註解寫著「新增／修改一律在 SQL Editor 做」。
-- 秘書處要自己開表決，所以把寫入開給管理員。
--
-- 開放寫入就必須補上保護，否則會出現沒有人發現的錯誤：
--   保護一：已經有人投票之後，不准再動候選名單。
--           有人投給某位候選人、候選人卻被移掉，那張票就變成投給不存在的人，
--           票數對不起來，而且畫面上看不出哪裡怪。
--   保護二：同理，投票規則（可選張數、排除名單、選項）也鎖住。
--           標題、說明、截止時間不影響已投出的票，仍然可以改。
--
-- 沒有動到匿名設計：這裡只開 polls 與 poll_candidates，
-- poll_ballots 照舊「開了 RLS 但不給任何政策」，管理員一樣讀不到原始票。

-- --- 讀取：管理員要看得到已撤下的表決 ---------------------------------------
-- 不開的話，撤下（active = false）之後連管理員自己都找不回來，
-- 等於只能撤不能復原。

drop policy if exists polls_read on public.polls;
create policy polls_read on public.polls
  for select to authenticated
  using (active or public.is_admin());

drop policy if exists poll_candidates_read on public.poll_candidates;
create policy poll_candidates_read on public.poll_candidates
  for select to authenticated
  using (
    public.is_admin()
    or exists (select 1 from public.polls p where p.id = poll_id and p.active)
  );

-- --- 寫入：只有管理員 -------------------------------------------------------

drop policy if exists polls_admin_write on public.polls;
create policy polls_admin_write on public.polls
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists poll_candidates_admin_write on public.poll_candidates;
create policy poll_candidates_admin_write on public.poll_candidates
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- --- 保護一：有人投票後就鎖住候選名單 ---------------------------------------

create or replace function public.poll_candidates_locked()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_poll uuid := coalesce(new.poll_id, old.poll_id);
begin
  if exists (select 1 from public.poll_voters where poll_id = v_poll) then
    raise exception '這個表決已經有人投票，不能再更動候選名單。需要改的話請撤下，另外開一個新的表決。';
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists poll_candidates_lock on public.poll_candidates;
create trigger poll_candidates_lock
  before insert or update or delete on public.poll_candidates
  for each row execute function public.poll_candidates_locked();

-- --- 保護二：有人投票後就鎖住投票規則 ---------------------------------------
-- 標題、說明、起訖時間、是否撤下不在此列：那些不會讓已投出的票失去意義。

create or replace function public.poll_rules_locked()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (new.min_picks       is distinct from old.min_picks
      or new.max_picks    is distinct from old.max_picks
      or new.options      is distinct from old.options
      or new.exclude_players is distinct from old.exclude_players)
     and exists (select 1 from public.poll_voters where poll_id = old.id) then
    raise exception '這個表決已經有人投票，不能再更動投票規則（可選張數、排除名單、選項）。標題、說明、截止時間仍然可以改。';
  end if;
  return new;
end;
$$;

drop trigger if exists polls_lock_rules on public.polls;
create trigger polls_lock_rules
  before update on public.polls
  for each row execute function public.poll_rules_locked();
