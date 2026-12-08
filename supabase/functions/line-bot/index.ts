// LINE 群組的賽程小幫手。
//
// 做兩件事：
//   1. 每天早上由 pg_cron 叫醒一次（見 supabase/schema_line_bot.sql）：
//        星期一 → 發「本週賽程」（一週每場的公證人、記譜員都列出來）
//        其他天 → 當天有比賽才發「今日賽程」，沒比賽就不發
//   2. 當 LINE 的 Webhook：群組裡有人打「今天」「明天」「本週」就回覆。
//      回覆（reply）不算 LINE 的訊息則數，想查幾次都免費；
//      主動推播（push）才算，而且是「群組有幾人就算幾則」。
//
// 資料來源：
//   賽程     海峰棋院公開行事曆（Google 日曆的公開 iCal，跟官網同一本）
//   公證人   該場行程的「說明」欄，寫成一行「公證人：夏大銘」
//   記譜員   同上，寫成一行「記譜：王小明」或「記譜員：王小明」
//   對局     官網的 pairings.json（抓自海峰的抽籤公告）
//
// 為什麼不用 GitHub Actions 排程：GitHub 的排程實測每天遲到 5～9 小時
// （見 .github/workflows/update-data.yml 的註解），早上的提醒下午才到就沒用了。
// pg_cron 是資料庫自己的排程，準時。
//
// 為什麼直接讀 iCal、不讀官網的 schedule.json：
//   schedule.json 一天只更新兩次、而且常遲到，秘書處早上才補的公證人會來不及；
//   而且它沒有收「說明」欄。直接讀 iCal 就是當下日曆上的樣子。
//   開賽時間的推定規則照抄 scripts/scrape_schedule.py，兩邊要一起改。
//
// 需要的 Secrets（Edge Functions → Secrets）：
//   LINE_CHANNEL_SECRET        LINE Developers → Basic settings → Channel secret
//   LINE_CHANNEL_ACCESS_TOKEN  LINE Developers → Messaging API → Channel access token
//   LINE_GROUP_ID              機器人加進群組時會自己回報，C 開頭的一長串
//   LINE_CRON_SECRET           自己打的一串亂碼，跟排程 SQL 裡的要一樣
//
// 部署時「Verify JWT」要關閉：LINE 不會帶 Supabase 的 JWT，
// 這支函式改用 LINE 的簽章（Webhook）和 LINE_CRON_SECRET（排程）驗證來源。

const CALENDAR_ID =
  '6f9383c72bcf4264f8e5ce4c2fdccd29749f288176d5f8dee1d412a2990d6666@group.calendar.google.com';
const PAIRINGS_URL = 'https://cpga.org.tw/assets/data/pairings.json';
const LINE_API = 'https://api.line.me/v2/bot';
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
const TODO = '（尚未填寫）';

// ---- 開賽時間：與 scripts/scrape_schedule.py 相同的規則 ----------------------

const DEFAULT_TIME = '11:00';
const SERIES = [/棋王(?:循環圈)?/, /玄樂[杯盃]/, /(?:中環)?碁聖賽?/, /(?:中環)?國手賽?/];
const SEP = '\\s*[、,，/／~～\\-－和與及＋+]?\\s*';
const AMPM = new RegExp(
  '[（(]?\\s*(上午' + SEP + '下午|上' + SEP + '下午|上午|早上|下午)\\s*[）)]?');
const CLOCK = /[（(]?\s*([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)\s*[）)]?/;

function sessionsOf(title: string, multiDay: boolean): string[] {
  if (multiDay) return [];
  const c = title.match(CLOCK);
  if (c) return [c[1].padStart(2, '0') + ':' + c[2]];
  const m = title.match(AMPM);
  if (m) {
    const key = m[1].replace(/[^\u4e00-\u9fff]/g, '');
    if (key === '上下午' || key === '上午下午') return ['10:00', '14:00'];
    if (key === '上午' || key === '早上') return ['10:00'];
    if (key === '下午') return ['14:00'];
  }
  return SERIES.some((r) => r.test(title)) ? [DEFAULT_TIME] : [];
}

/* 公證人、記譜員：寫在行程標題或說明欄都可以。
   例：「龍星賽決賽(13:00)公證人:陳首廉 記譜：吳若水」（2026-12-08 秘書處的寫法）
   冒號全形半形、有沒有冒號都認得；兩項之間空一格、或用逗號斜線隔開都行，
   甚至黏在一起（「公證人:陳首廉記譜:吳若水」）也拆得開。
   同一職務多人用頓號：「記譜：吳若水、王小明」。
   改這裡要連 scripts/scrape_schedule.py 的 STAFF 一起改。 */
const STAFF = /(公證人?|記譜員?)\s*[:：]?\s*((?:(?!公證|記譜)[^\s:：,，;；/／|()（）])+)/g;

export function stripStaff(title: string): string {
  return title.replace(STAFF, '').replace(/[\s/／|，,、;；\-]+$/, '')
    .replace(/\s{2,}/g, ' ').trim();
}

function cleanTitle(title: string): string {
  return stripStaff(title).replace(new RegExp(AMPM.source, 'g'), '')
    .replace(new RegExp(CLOCK.source, 'g'), '')
    .replace(/\s{2,}/g, ' ').trim();
}

// ---- iCal ------------------------------------------------------------------

export type Match = {
  date: string;          // YYYY-MM-DD（台灣日期）
  title: string;         // 去掉場次註記後的標題
  rawTitle: string;
  times: string[];
  location: string;
  notary: string;
  recorder: string;
  players: string[][];
};

function unescapeIcs(v: string): string {
  return v.replace(/\\[nN]/g, '\n').replace(/\\,/g, ',')
    .replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

/* Google 日曆的說明欄常常是 HTML（打字時按 Enter 會變成 <br>）。 */
function plainText(v: string): string {
  return v.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/* 從文字裡找「公證人：OOO」「記譜：OOO」（規則見上面的 STAFF）。
   找不到就是空字串，訊息上會顯示「（尚未填寫）」提醒秘書處去補。 */
export function staffOf(text: string): { notary: string; recorder: string } {
  let notary = '', recorder = '';
  for (const m of plainText(text).matchAll(STAFF)) {
    const v = m[2].replace(/、+$/, '');
    if (!v) continue;
    if (m[1].startsWith('公證')) notary ||= v;
    else recorder ||= v;
  }
  return { notary, recorder };
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/* 台灣時間的日期。Deno Deploy 的時區是 UTC，不能直接用 getDate()。 */
export function taipeiToday(now = new Date()): string {
  return ymd(new Date(now.getTime() + 8 * 3600_000));
}

function addDays(date: string, n: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}

function weekdayOf(date: string): number {
  return new Date(date + 'T00:00:00Z').getUTCDay();
}

/* DTSTART 轉成台灣的 YYYY-MM-DD 與 HH:MM（整天行程 time 為 null）。 */
function icsDate(prop: string, value: string): { date: string; time: string | null } {
  if (prop.includes('VALUE=DATE') || /^\d{8}$/.test(value)) {
    return { date: `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`, time: null };
  }
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T` +
    `${value.slice(9, 11)}:${value.slice(11, 13)}:00`;
  // 結尾 Z 是 UTC，要加 8 小時；其他（TZID=Asia/Taipei）本來就是台灣時間
  const t = value.endsWith('Z')
    ? new Date(new Date(iso + 'Z').getTime() + 8 * 3600_000).toISOString().slice(0, 16)
    : iso.slice(0, 16);
  return { date: t.slice(0, 10), time: t.slice(11, 16) };
}

export function parseIcs(ics: string): Match[] {
  const out: Match[] = [];
  const text = ics.replace(/\r?\n[ \t]/g, '');
  for (const block of text.split('BEGIN:VEVENT').slice(1)) {
    const body = block.split('END:VEVENT')[0];
    const f: Record<string, [string, string]> = {};
    for (const line of body.split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const prop = line.slice(0, i), key = prop.split(';')[0];
      if (!(key in f)) f[key] = [prop, line.slice(i + 1).trim()];
    }
    if (!f.DTSTART || !f.SUMMARY) continue;
    const start = icsDate(f.DTSTART[0], f.DTSTART[1]);
    const end = f.DTEND ? icsDate(f.DTEND[0], f.DTEND[1]) : start;
    const raw = unescapeIcs(f.SUMMARY[1]).trim();
    // 整天行程的結束日是「隔天」，相差超過一天才是跨多天的活動
    const span = (Date.parse(end.date) - Date.parse(start.date)) / 86400_000;
    const times = start.time ? [start.time] : sessionsOf(raw, span > 1);
    // 說明欄優先，沒寫才看標題
    const staff = staffOf(unescapeIcs(f.DESCRIPTION?.[1] ?? '') + '\n' + raw);
    out.push({
      date: start.date,
      title: cleanTitle(raw) || raw,
      rawTitle: raw,
      times,
      location: unescapeIcs(f.LOCATION?.[1] ?? '').trim(),
      notary: staff.notary,
      recorder: staff.recorder,
      players: [],
    });
  }
  return out.sort((a, b) =>
    a.date.localeCompare(b.date) || (a.times[0] ?? '99').localeCompare(b.times[0] ?? '99'));
}

/* 對局組合：pairings 的賽事名稱跟日曆標題寫法不同，不能直接比對字串。
   例：日曆「第19屆棋王挑戰賽第4局」／pairings「第19屆棋王賽」＋「挑戰賽 第4局」。
   當天只有一場就全部歸它；有好幾場時（2026-12-08 同一天有棋王挑戰賽和
   棋王複賽），比對系列名、屆數、階段（挑戰、複賽…）打分數，
   最高分要唯一才算數。對不上的寧可不列，不要列錯人。 */
type Pairing = { date: string; time?: string; event?: string; round?: string; players?: string[] };

const STAGES = ['挑戰', '複賽', '預賽', '本賽', '決賽', '循環', '敗部', '勝部'];

function seriesKey(s: string): string {
  for (const r of SERIES) {
    const m = s.match(r);
    if (m) return m[0].replace(/中環|賽|循環圈|盃/g, '').replace('杯', '');
  }
  return '';
}

function pairScore(m: Match, p: Pairing): number {
  const a = m.rawTitle, b = (p.event ?? '') + ' ' + (p.round ?? '');
  const sa = seriesKey(a), sb = seriesKey(b);
  if (sa && sb && sa !== sb) return -1;
  const ea = a.match(/(\d+)\s*屆/), eb = b.match(/(\d+)\s*屆/);
  if (ea && eb && ea[1] !== eb[1]) return -1;     // 屆數不同一定不是同一場
  let score = (sa && sa === sb ? 1 : 0) + (ea && eb ? 2 : 0);
  for (const s of STAGES) if (a.includes(s) && b.includes(s)) score += 1;
  return score;
}

export function attachPairings(matches: Match[], pairings: Pairing[]) {
  const byDate = new Map<string, Match[]>();
  for (const m of matches) byDate.set(m.date, [...(byDate.get(m.date) ?? []), m]);
  for (const p of pairings) {
    const ps = (p.players ?? []).filter(Boolean);
    if (!ps.length) continue;
    const day = byDate.get(p.date);
    if (!day) continue;
    let target: Match | undefined;
    if (day.length === 1) target = day[0];
    else {
      const scored = day.map((m) => ({ m, s: pairScore(m, p) })).sort((x, y) => y.s - x.s);
      if (scored[0].s > 0 && scored[0].s > (scored[1]?.s ?? -1)) target = scored[0].m;
    }
    if (!target) continue;
    const key = ps.join('|');
    if (!target.players.some((x) => x.join('|') === key)) target.players.push(ps);
  }
}

async function loadMatches(from: string, to: string): Promise<Match[]> {
  const url = 'https://calendar.google.com/calendar/ical/' +
    encodeURIComponent(CALENDAR_ID) + '/public/basic.ics';
  const res = await fetch(url);
  if (!res.ok) throw new Error(`讀不到日曆：${res.status}`);
  const all = parseIcs(await res.text()).filter((m) => m.date >= from && m.date <= to);
  try {
    const p = await fetch(PAIRINGS_URL);
    if (p.ok) attachPairings(all, (await p.json()).pairings ?? []);
  } catch (_) {
    // 對局只是附帶資訊，抓不到照樣發賽程
  }
  return all;
}

// ---- 訊息內容 ----------------------------------------------------------------

function md(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${WEEKDAY[weekdayOf(date)]}）`;
}

function matchLines(m: Match): string[] {
  const head = (m.times.length ? m.times.join('、') + '　' : '') + m.title;
  const lines = ['▍' + head];
  for (const p of m.players) lines.push('　對局：' + (p.length > 1 ? p.join(' vs ') : p[0] + ' vs 待定'));
  if (m.location) lines.push('　地點：' + m.location);
  lines.push('　公證人：' + (m.notary || TODO));
  lines.push('　記譜員：' + (m.recorder || TODO));
  return lines;
}

export function dailyText(date: string, ms: Match[]): string {
  const day = ms.filter((m) => m.date === date);
  if (!day.length) return `${md(date)} 沒有比賽。`;
  const out = [`【今日賽程】${md(date)}`, ''];
  day.forEach((m, i) => { if (i) out.push(''); out.push(...matchLines(m)); });
  return out.join('\n');
}

export function weeklyText(monday: string, ms: Match[]): string {
  const sunday = addDays(monday, 6);
  const week = ms.filter((m) => m.date >= monday && m.date <= sunday);
  const out = [`【本週賽程】${md(monday)}～${md(sunday)}`];
  if (!week.length) return out.concat('', '本週沒有比賽。').join('\n');
  let last = '';
  for (const m of week) {
    if (m.date !== last) {
      out.push('', '◆ ' + md(m.date) + (m.date === monday ? '　今天' : ''));
      last = m.date;
    }
    out.push(...matchLines(m));
  }
  out.push('', '群組內輸入「今天」「明天」「本週」可隨時查詢。');
  return out.join('\n');
}

function mondayOf(date: string): string {
  return addDays(date, -((weekdayOf(date) + 6) % 7));
}

// ---- LINE --------------------------------------------------------------------

async function line(token: string, path: string, body?: unknown) {
  const res = await fetch(LINE_API + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`LINE ${path} ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

/* LINE 單則文字上限 5000 字。一週比賽再多也到不了，保險起見還是截一下。 */
function textMessage(text: string) {
  return { type: 'text', text: text.length > 4900 ? text.slice(0, 4890) + '\n…（以下省略）' : text };
}

/* 額度保護。
   免費方案每月 200 則，推到群組是「有幾人算幾則」。比賽密集的月份
   （例如三月）每天都發會超過。超過的那則 LINE 會直接拒絕、不會扣錢，
   但可能剛好擋掉星期一的週報——週報比單日提醒重要（它列了整週的人）。
   所以：發單日提醒前，先把這個月剩下的星期一要用的額度留起來，不夠就不發。 */
async function quotaAllows(token: string, group: string, date: string, isMonday: boolean) {
  const q = await line(token, '/message/quota');
  if (q.type !== 'limited') return { ok: true, note: '不限則數' };
  const used = (await line(token, '/message/quota/consumption')).totalUsage ?? 0;
  const cost = (await line(token, `/group/${group}/members/count`)).count ?? 0;
  const left = q.value - used;
  let mondays = 0;
  for (let d = addDays(date, 1); d.slice(0, 7) === date.slice(0, 7); d = addDays(d, 1)) {
    if (weekdayOf(d) === 1) mondays++;
  }
  const reserve = isMonday ? 0 : mondays * cost;
  const note = `本月已用 ${used}/${q.value} 則，這次 ${cost} 則，保留給週報 ${reserve} 則`;
  return { ok: left - cost >= reserve, note };
}

// ---- Webhook：群組裡打關鍵字 -------------------------------------------------

async function validSignature(secret: string, body: string, sig: string | null) {
  if (!sig) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  const expect = btoa(String.fromCharCode(...mac));
  if (expect.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expect.length; i++) diff |= expect.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

const HELP = '我是協會的賽程小幫手。\n' +
  '輸入「今天」「明天」「本週」查賽程與公證人、記譜員。\n' +
  '每週一早上會發本週賽程，其他天有比賽的早上會再提醒一次。';

// 只認完全相同的關鍵字，群組平常聊天不會被機器人打斷
async function answer(text: string, source: { groupId?: string }): Promise<string | null> {
  const t = text.trim().replace(/[？?！!。]$/, '');
  const today = taipeiToday();
  if (t === '今天' || t === '今日') {
    return dailyText(today, await loadMatches(today, today));
  }
  if (t === '明天' || t === '明日') {
    const d = addDays(today, 1);
    return dailyText(d, await loadMatches(d, d)).replace('今日賽程', '明日賽程');
  }
  if (t === '本週' || t === '這週' || t === '本周' || t === '這周') {
    const mon = mondayOf(today);
    return weeklyText(mon, await loadMatches(mon, addDays(mon, 6)))
      .replace('　今天', '').replace(`◆ ${md(today)}`, `◆ ${md(today)}　今天`);
  }
  if (t === '群組代號') return source.groupId ? '本群組代號：\n' + source.groupId : '這裡不是群組。';
  if (t === '說明' || t === '小幫手') return HELP;
  return null;
}

async function webhook(req: Request): Promise<Response> {
  const secret = Deno.env.get('LINE_CHANNEL_SECRET') ?? '';
  const token = Deno.env.get('LINE_CHANNEL_ACCESS_TOKEN') ?? '';
  const raw = await req.text();
  if (!secret || !(await validSignature(secret, raw, req.headers.get('x-line-signature')))) {
    return new Response('bad signature', { status: 401 });
  }
  const events = (JSON.parse(raw).events ?? []) as Array<Record<string, any>>;
  for (const ev of events) {
    try {
      let text: string | null = null;
      if (ev.type === 'join') {
        text = HELP + (ev.source?.groupId
          ? '\n\n（秘書處設定用）本群組代號：\n' + ev.source.groupId : '');
      } else if (ev.type === 'message' && ev.message?.type === 'text') {
        text = await answer(ev.message.text, ev.source ?? {});
      }
      if (text && ev.replyToken) {
        await line(token, '/message/reply', { replyToken: ev.replyToken, messages: [textMessage(text)] });
      }
    } catch (e) {
      console.error('webhook', e instanceof Error ? e.message : e);
    }
  }
  // LINE 只要 200，其他回應內容不看
  return new Response('ok');
}

// ---- 排程：每天早上 -----------------------------------------------------------

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function cron(req: Request): Promise<Response> {
  const secret = Deno.env.get('LINE_CRON_SECRET') ?? '';
  if (!secret || req.headers.get('x-cron-secret') !== secret) return json(401, { error: 'unauthorized' });

  const body = await req.json().catch(() => ({})) as Record<string, string>;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date ?? '') ? body.date : taipeiToday();
  const isMonday = weekdayOf(date) === 1;
  const monday = mondayOf(date);
  const ms = await loadMatches(monday, addDays(monday, 6));

  let text: string | null = null;
  if (isMonday) text = weeklyText(monday, ms);
  else if (ms.some((m) => m.date === date)) text = dailyText(date, ms);

  // task=preview：只回傳內容不發送，給秘書處試看用
  if (body.task === 'preview') return json(200, { date, text: text ?? '（今天不發）' });
  if (!text) return json(200, { date, sent: false, reason: '今天沒有比賽' });

  const token = Deno.env.get('LINE_CHANNEL_ACCESS_TOKEN') ?? '';
  const group = Deno.env.get('LINE_GROUP_ID') ?? '';
  if (!token || !group) return json(500, { error: '尚未設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_GROUP_ID' });

  const q = await quotaAllows(token, group, date, isMonday);
  if (!q.ok) {
    console.warn('額度不足，今天不發：' + q.note);
    return json(200, { date, sent: false, reason: '額度不足', note: q.note });
  }
  await line(token, '/message/push', { to: group, messages: [textMessage(text)] });
  return json(200, { date, sent: true, kind: isMonday ? 'weekly' : 'daily', note: q.note });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return new Response('ok');
  try {
    return req.headers.has('x-line-signature') ? await webhook(req) : await cron(req);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(msg);
    return json(500, { error: msg });
  }
}

// 在 Node 裡 import 這個檔案做測試時不要啟動伺服器
declare const Deno: any;
if (typeof Deno !== 'undefined') Deno.serve(handler);
