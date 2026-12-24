-- ===========================================================================
-- 手動補登：允許只填一位棋士（對手未定）
--
-- 在 Supabase 的 SQL Editor 貼上執行。可重複執行。
-- 需先執行過 schema_manual_pairings.sql。
--
-- 淘汰賽的種子選手直接進四強，那一盤一定要下、時間地點都定了，
-- 只有對手要等前一輪結果。原本限制「剛好兩位」，這種場次填不進去，
-- 當事人的「我的賽程」那天就是一片空白，等於不知道要到場。
--
-- 畫面本來就處理得了：member/home.html 取對手是
--   var opp = p.players.filter(n => n !== myName)[0];
--   '對手：' + esc(opp || '尚未產生')
-- 只放一位時會顯示「對手：尚未產生」。缺的只是讓資料存得進去。
-- ===========================================================================

alter table public.manual_pairings
  drop constraint if exists manual_pairings_players_len;

alter table public.manual_pairings
  add constraint manual_pairings_players_len
  check (array_length(players, 1) between 1 and 2);

-- 驗收：應該回 between 1 and 2
select pg_get_constraintdef(oid) as 目前的限制
  from pg_constraint
 where conname = 'manual_pairings_players_len';
