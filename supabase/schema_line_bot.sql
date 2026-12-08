-- ===========================================================================
-- LINE 賽程小幫手：每天台灣時間 07:30 叫醒 line-bot 函式
--
-- 函式自己決定要不要發：
--   星期一      → 發本週賽程
--   其他天      → 當天有比賽才發今日賽程
--   額度快用完  → 先停單日提醒，把額度留給星期一的週報
-- 所以排程每天都跑沒關係，沒比賽的日子不會發訊息、也不會扣則數。
--
-- 為什麼用 pg_cron 不用 GitHub Actions：GitHub 的排程實測每天遲到 5～9 小時，
-- 早上的提醒下午才到就沒用了。
--
-- ⚠ 下面 '你的亂碼' 要換成 Edge Function Secrets 裡 LINE_CRON_SECRET 那一串
--    （引號留著）。跑完請清空 SQL Editor，不要讓那串留在查詢紀錄裡。
-- ===========================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('cpga-line-bot')
where exists (select 1 from cron.job where jobname = 'cpga-line-bot');

-- 23:30 UTC ＝ 台灣隔天 07:30。分鐘不取 0：整點是排程尖峰。
select cron.schedule('cpga-line-bot', '30 23 * * *', $job$
  select net.http_post(
    url     := 'https://tagnpbazcpdjeobjigwx.supabase.co/functions/v1/line-bot',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-secret', '你的亂碼'),
    body    := '{"task":"daily"}'::jsonb,
    -- 要讀 Google 日曆再發 LINE，預設 5 秒可能不夠
    timeout_milliseconds := 30000
  );
$job$);

-- 驗收：應該看到一列 cpga-line-bot、30 23 * * *
select jobname, schedule from cron.job where jobname = 'cpga-line-bot';


-- ===========================================================================
-- 之後要查「今天早上到底有沒有發」：單獨選取下面這段執行
-- status_code 200 且內容有 "sent":true 就是發了；
-- "sent":false 會寫原因（今天沒有比賽／額度不足）。
-- ===========================================================================
-- select created, status_code, content as 結果
-- from net._http_response order by created desc limit 5;
