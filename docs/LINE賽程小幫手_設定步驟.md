# LINE 賽程小幫手　設定步驟

群組裡的機器人，每天早上 07:30 自動提醒：

- **星期一**：本週賽程（每場的時間、對局、公證人、記譜員）
- **其他天**：當天有比賽才發「今日賽程」；沒比賽不發
- 群組裡任何人打 **「今天」「明天」「本週」**，機器人會馬上回覆（這種回覆不算則數，免費）

---

## 平常要做的事：在日曆上寫公證人、記譜員

在海峰棋院公開行事曆的那場比賽，**標題後面**接著打就可以，例如：

```
龍星賽決賽(13:00)公證人:陳首廉 記譜：吳若水
```

- 冒號全形、半形都可以；兩項中間空一格
- 同一職務兩個人用頓號：`記譜：吳若水、王小明`
- 也可以寫在行程的「說明」欄，兩處都寫時以說明欄為準
- **官網的賽程表會自動把這段拿掉**，只顯示「龍星賽 決賽」
- 沒寫的話，訊息會顯示「公證人：（尚未填寫）」——看到就知道要補

前一天晚上或當天 07:30 以前寫好就來得及。之後改了，群組裡打「今天」就會看到新的。

---

## 一次性設定（照順序做）

> 金鑰、密碼一律由秘書處本人貼，Claude 不經手。

### 1. 建立 LINE 官方帳號（已經有的跳過）

到 https://entry.line.biz/ → 「建立帳號」→ 用協會的 LINE 帳號登入 → 照表單填。
方案選**免費（輕用量）**即可，原因見最後一節。

### 2. 開啟 Messaging API

1. 到 https://manager.line.biz/ 點進剛剛的官方帳號
2. 右上角「**設定**」（齒輪）→ 左側「**Messaging API**」→「**啟用 Messaging API**」
3. 服務提供者填「中華職業圍棋協會」→ 確定

### 3. 讓機器人可以進群組、不要亂回話

同一個「設定」頁：

- 左側「**帳號設定**」→「功能切換」→ **允許加入群組或多人聊天室** 打開
- 左側「**回應設定**」→ **聊天** 關閉、**自動回應訊息** 關閉、**Webhook** 打開

### 4. 拿兩把金鑰（先不要關掉這頁）

到 https://developers.line.biz/console/ → 點服務提供者 → 點官方帳號那個 channel：

| 名稱 | 在哪一頁 | 怎麼拿 |
|---|---|---|
| Channel secret | 「**Basic settings**」分頁，往下捲 | 旁邊的複製圖示 |
| Channel access token | 「**Messaging API**」分頁，最下面 | 按綠色「**Issue**」再複製 |

### 5. 部署機器人程式（Supabase）

1. Supabase 左側「**Edge Functions**」→ 右上「**Deploy a new function**」→「**Via Editor**」
2. 函式名稱填 `line-bot`
3. 程式內容：`supabase/functions/line-bot/index.ts` 全文（Claude 幫忙貼）
4. 按 **Deploy**（秘書處按）
5. 部署好後，點進 `line-bot` →「**Details**」→ 把 **Enforce JWT verification（Verify JWT）關掉** → Save

### 6. 把金鑰放進 Supabase

左側「**Edge Functions**」→「**Secrets**」→ 一筆一筆新增：

| Name | Value 從哪裡複製 |
|---|---|
| `LINE_CHANNEL_SECRET` | 第 4 步的 Channel secret |
| `LINE_CHANNEL_ACCESS_TOKEN` | 第 4 步的 Channel access token |
| `LINE_CRON_SECRET` | 自己隨便打一長串英數字（20 字以上），**記下來**第 9 步要用 |

### 7. 把網址填回 LINE

回到第 4 步的 LINE Developers 頁面 →「**Messaging API**」分頁 →「**Webhook URL**」→ Edit，貼上：

```
https://tagnpbazcpdjeobjigwx.supabase.co/functions/v1/line-bot
```

按 **Update** → 按 **Verify**（出現 Success 就對了）→ 下面「**Use webhook**」打開。

### 8. 把機器人拉進群組，拿群組代號

1. 用手機 LINE 掃第 4 步「Messaging API」分頁上的 QR code，加官方帳號好友
2. 到那個 11 人的群組 → 邀請 → 選這個官方帳號
3. 機器人一進群組會自己說話，最後一行是「本群組代號」，**C 開頭的一長串**
4. 回到第 6 步，再新增一筆 Secret：`LINE_GROUP_ID` ＝ 那一串

### 9. 開啟每天早上的排程

Supabase「**SQL Editor**」→ 貼上 `supabase/schema_line_bot.sql`（Claude 幫忙貼）
→ 把裡面的 `你的亂碼` 換成第 6 步自己打的 `LINE_CRON_SECRET`（引號留著）
→ 按 **Run**（秘書處按）→ 最下面出現一列 `cpga-line-bot`、`30 23 * * *` 就完成
→ 跑完把 SQL Editor 清空。

### 10. 試一下

在群組裡打「**今天**」或「**本週**」，機器人應該馬上回覆。

---

## 費用：為什麼免費方案大部分月份夠用

LINE 的規定：**推播到群組，群組有幾人就算幾則**。11 人的群組，發一次＝11 則。
免費方案每月 200 則，大約可以推 18 次。

照過去一年（2025-12～2026-11）的日曆試算「週一週報＋有比賽的日子提醒」：

- 大部分月份 22～187 則，**在免費額度內**
- **三月（264 則）、十一月（209 則）會超過**

超過時 LINE 會直接拒絕、**不會扣錢**。為了不讓週報被擋掉，程式會在額度快不夠時
**先停掉單日提醒，把額度留給星期一的週報**（週報列了整週的人，比較重要）。
單日提醒停掉的那幾天，群組裡打「今天」照樣查得到（回覆不算則數）。

如果希望比賽密集的月份也天天提醒，可以改成付費的中用量方案（每月 3,000 則）。
**價格請以 LINE 官方帳號後台顯示為準**——網路上有文章說 2026-11 起漲價，但沒有官方原文可以確認。

---

## 查「今天早上到底有沒有發」

Supabase「SQL Editor」執行：

```sql
select created, status_code, content as 結果
from net._http_response order by created desc limit 5;
```

`"sent":true` 是發了；`"sent":false` 後面會寫原因（今天沒有比賽／額度不足）。
