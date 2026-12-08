/**
 * 中華職業圍棋協會　LINE 賽程小幫手（Google Apps Script 版）
 *
 * 做兩件事：
 *   1. 每天早上 7～8 點由時間觸發器叫醒 dailyJob()：
 *        星期一 → 發「本週賽程」（一週每場的公證人、記譜員都列出來）
 *        其他天 → 當天有比賽才發「今日賽程」，沒比賽就不發
 *   2. 部署成網頁應用程式當 LINE 的 Webhook（doPost）：
 *      群組裡有人打「今天」「明天」「本週」就回覆。
 *      回覆（reply）不算 LINE 的訊息則數；主動推播（push）才算，
 *      而且是「群組有幾人就算幾則」。
 *
 * 資料來源：
 *   賽程     海峰棋院公開行事曆（Google 日曆的公開 iCal，跟官網同一本）
 *   公證人   行程標題或說明欄，例：「龍星賽決賽(13:00)公證人:陳首廉 記譜：吳若水」
 *   對局     官網的 pairings.json（抓自海峰的抽籤公告）
 *
 * 開賽時間推定、公證人格式的規則與 scripts/scrape_schedule.py 相同，兩邊要一起改。
 *
 * 指令碼屬性（專案設定 → 指令碼屬性）：
 *   LINE_CHANNEL_ACCESS_TOKEN  LINE Developers → Messaging API → Channel access token
 *   LINE_GROUP_ID              機器人第一次被拉進群組時會自動填入，不用手動抄
 *
 * 限制：Apps Script 讀不到 HTTP 標頭，所以沒辦法驗證 LINE 的簽章。
 * 影響很小——偽造的請求拿不到有效的 replyToken，機器人回覆不出去；
 * 唯一會被偽造請求改動的是「第一次進群組時自動記下群組代號」，
 * 那一步只在 LINE_GROUP_ID 還是空的時候發生。
 *
 * 原始碼存在協會網站的程式庫 gas/line-bot/，改了要同步。
 */

var CALENDAR_ID =
  '6f9383c72bcf4264f8e5ce4c2fdccd29749f288176d5f8dee1d412a2990d6666@group.calendar.google.com';
var PAIRINGS_URL = 'https://cpga.org.tw/assets/data/pairings.json';
var LINE_API = 'https://api.line.me/v2/bot';
var TZ = 'Asia/Taipei';
var WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
var TODO = '（尚未填寫）';

// ---- 開賽時間：與 scripts/scrape_schedule.py 相同的規則 ----------------------

var DEFAULT_TIME = '11:00';
var SERIES = [/棋王(?:循環圈)?/, /玄樂[杯盃]/, /(?:中環)?碁聖賽?/, /(?:中環)?國手賽?/];
var SEP = '\\s*[、,，/／~～\\-－和與及＋+]?\\s*';
var AMPM = new RegExp(
  '[（(]?\\s*(上午' + SEP + '下午|上' + SEP + '下午|上午|早上|下午)\\s*[）)]?');
var CLOCK = /[（(]?\s*([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)\s*[）)]?/;

/* 公證人、記譜員：寫在行程標題或說明欄都可以。
   冒號全形半形、有沒有冒號都認得；兩項之間空一格、或用逗號斜線隔開都行，
   甚至黏在一起（「公證人:陳首廉記譜:吳若水」）也拆得開。
   同一職務多人用頓號：「記譜：吳若水、王小明」。 */
var STAFF_SRC = '(公證人?|記譜員?)\\s*[:：]?\\s*((?:(?!公證|記譜)[^\\s:：,，;；/／|()（）])+)';

function sessionsOf(title, multiDay) {
  if (multiDay) return [];
  var c = title.match(CLOCK);
  if (c) return [('0' + c[1]).slice(-2) + ':' + c[2]];
  var m = title.match(AMPM);
  if (m) {
    var key = m[1].replace(/[^\u4e00-\u9fff]/g, '');
    if (key === '上下午' || key === '上午下午') return ['10:00', '14:00'];
    if (key === '上午' || key === '早上') return ['10:00'];
    if (key === '下午') return ['14:00'];
  }
  return SERIES.some(function (r) { return r.test(title); }) ? [DEFAULT_TIME] : [];
}

function stripStaff(title) {
  return title.replace(new RegExp(STAFF_SRC, 'g'), '')
    .replace(/[\s/／|，,、;；\-]+$/, '')
    .replace(/\s{2,}/g, ' ').trim();
}

function cleanTitle(title) {
  return stripStaff(title).replace(new RegExp(AMPM.source, 'g'), '')
    .replace(new RegExp(CLOCK.source, 'g'), '')
    .replace(/\s{2,}/g, ' ').trim();
}

/* Google 日曆的說明欄常常是 HTML（打字時按 Enter 會變成 <br>）。 */
function plainText(v) {
  return v.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/* 找不到就是空字串，訊息上會顯示「（尚未填寫）」提醒秘書處去補。 */
function staffOf(text) {
  var notary = '', recorder = '';
  var re = new RegExp(STAFF_SRC, 'g'), m;
  var t = plainText(text);
  while ((m = re.exec(t)) !== null) {
    var v = m[2].replace(/、+$/, '');
    if (!v) continue;
    if (m[1].indexOf('公證') === 0) { if (!notary) notary = v; }
    else if (!recorder) recorder = v;
  }
  return { notary: notary, recorder: recorder };
}

// ---- 日期（一律用台灣日期字串 YYYY-MM-DD 計算）--------------------------------

function taipeiToday() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function addDays(date, n) {
  var d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function weekdayOf(date) {
  return new Date(date + 'T00:00:00Z').getUTCDay();
}

function mondayOf(date) {
  return addDays(date, -((weekdayOf(date) + 6) % 7));
}

function md(date) {
  return Number(date.slice(5, 7)) + '/' + Number(date.slice(8, 10)) +
    '（' + WEEKDAY[weekdayOf(date)] + '）';
}

// ---- iCal ------------------------------------------------------------------

function unescapeIcs(v) {
  return v.replace(/\\[nN]/g, '\n').replace(/\\,/g, ',')
    .replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

/* DTSTART 轉成台灣的日期與時間（整天行程 time 為 null）。 */
function icsDate(prop, value) {
  var date = value.slice(0, 4) + '-' + value.slice(4, 6) + '-' + value.slice(6, 8);
  if (prop.indexOf('VALUE=DATE') >= 0 || /^\d{8}$/.test(value)) return { date: date, time: null };
  var iso = date + 'T' + value.slice(9, 11) + ':' + value.slice(11, 13) + ':00';
  // 結尾 Z 是 UTC，要加 8 小時；其他（TZID=Asia/Taipei）本來就是台灣時間
  var t = /Z$/.test(value)
    ? new Date(new Date(iso + 'Z').getTime() + 8 * 3600000).toISOString().slice(0, 16)
    : iso.slice(0, 16);
  return { date: t.slice(0, 10), time: t.slice(11, 16) };
}

function parseIcs(ics) {
  var out = [];
  var blocks = ics.replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT').slice(1);
  blocks.forEach(function (block) {
    var f = {};
    block.split('END:VEVENT')[0].split(/\r?\n/).forEach(function (line) {
      var i = line.indexOf(':');
      if (i < 0) return;
      var prop = line.slice(0, i), key = prop.split(';')[0];
      if (!(key in f)) f[key] = [prop, line.slice(i + 1).trim()];
    });
    if (!f.DTSTART || !f.SUMMARY) return;
    var start = icsDate(f.DTSTART[0], f.DTSTART[1]);
    var end = f.DTEND ? icsDate(f.DTEND[0], f.DTEND[1]) : start;
    var raw = unescapeIcs(f.SUMMARY[1]).trim();
    // 整天行程的結束日是「隔天」，相差超過一天才是跨多天的活動
    var span = (Date.parse(end.date) - Date.parse(start.date)) / 86400000;
    // 說明欄優先，沒寫才看標題
    var staff = staffOf(unescapeIcs(f.DESCRIPTION ? f.DESCRIPTION[1] : '') + '\n' + raw);
    out.push({
      date: start.date,
      title: cleanTitle(raw) || raw,
      rawTitle: raw,
      times: start.time ? [start.time] : sessionsOf(raw, span > 1),
      location: unescapeIcs(f.LOCATION ? f.LOCATION[1] : '').trim(),
      notary: staff.notary,
      recorder: staff.recorder,
      players: []
    });
  });
  return out.sort(function (a, b) {
    return a.date.localeCompare(b.date) ||
      (a.times[0] || '99').localeCompare(b.times[0] || '99');
  });
}

/* 對局組合：pairings 的賽事名稱跟日曆標題寫法不同，不能直接比對字串。
   例：日曆「第19屆棋王挑戰賽第4局」／pairings「第19屆棋王賽」＋「挑戰賽 第4局」。
   當天只有一場就全部歸它；有好幾場時（2026-12-08 同一天有棋王挑戰賽和
   棋王複賽），比對系列名、屆數、階段打分數，最高分要唯一才算數。
   對不上的寧可不列，不要列錯人。 */
var STAGES = ['挑戰', '複賽', '預賽', '本賽', '決賽', '循環', '敗部', '勝部'];

function seriesKey(s) {
  for (var i = 0; i < SERIES.length; i++) {
    var m = s.match(SERIES[i]);
    if (m) return m[0].replace(/中環|賽|循環圈|盃|杯/g, '');
  }
  return '';
}

function pairScore(m, p) {
  var a = m.rawTitle, b = (p.event || '') + ' ' + (p.round || '');
  var sa = seriesKey(a), sb = seriesKey(b);
  if (sa && sb && sa !== sb) return -1;
  var ea = a.match(/(\d+)\s*屆/), eb = b.match(/(\d+)\s*屆/);
  if (ea && eb && ea[1] !== eb[1]) return -1;     // 屆數不同一定不是同一場
  var score = (sa && sa === sb ? 1 : 0) + (ea && eb ? 2 : 0);
  STAGES.forEach(function (s) { if (a.indexOf(s) >= 0 && b.indexOf(s) >= 0) score += 1; });
  return score;
}

function attachPairings(matches, pairings) {
  var byDate = {};
  matches.forEach(function (m) { (byDate[m.date] = byDate[m.date] || []).push(m); });
  pairings.forEach(function (p) {
    var ps = (p.players || []).filter(Boolean);
    var day = byDate[p.date];
    if (!ps.length || !day) return;
    var target = null;
    if (day.length === 1) target = day[0];
    else {
      var scored = day.map(function (m) { return { m: m, s: pairScore(m, p) }; })
        .sort(function (x, y) { return y.s - x.s; });
      if (scored[0].s > 0 && scored[0].s > (scored[1] ? scored[1].s : -1)) target = scored[0].m;
    }
    if (!target) return;
    var key = ps.join('|');
    if (!target.players.some(function (x) { return x.join('|') === key; })) target.players.push(ps);
  });
}

function loadMatches(from, to) {
  var url = 'https://calendar.google.com/calendar/ical/' +
    encodeURIComponent(CALENDAR_ID) + '/public/basic.ics';
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('讀不到日曆：' + res.getResponseCode());
  var all = parseIcs(res.getContentText('UTF-8')).filter(function (m) {
    return m.date >= from && m.date <= to;
  });
  try {
    var p = UrlFetchApp.fetch(PAIRINGS_URL, { muteHttpExceptions: true });
    if (p.getResponseCode() === 200) {
      attachPairings(all, JSON.parse(p.getContentText('UTF-8')).pairings || []);
    }
  } catch (e) {
    // 對局只是附帶資訊，抓不到照樣發賽程
  }
  return all;
}

// ---- 訊息內容 ----------------------------------------------------------------

function matchLines(m) {
  var lines = ['▍' + (m.times.length ? m.times.join('、') + '　' : '') + m.title];
  m.players.forEach(function (p) {
    lines.push('　對局：' + (p.length > 1 ? p.join(' vs ') : p[0] + ' vs 待定'));
  });
  if (m.location) lines.push('　地點：' + m.location);
  lines.push('　公證人：' + (m.notary || TODO));
  lines.push('　記譜員：' + (m.recorder || TODO));
  return lines;
}

function dailyText(date, ms, label) {
  var day = ms.filter(function (m) { return m.date === date; });
  if (!day.length) return md(date) + ' 沒有比賽。';
  var out = ['【' + (label || '今日賽程') + '】' + md(date), ''];
  day.forEach(function (m, i) { if (i) out.push(''); out.push.apply(out, matchLines(m)); });
  return out.join('\n');
}

function weeklyText(monday, ms, today) {
  var sunday = addDays(monday, 6);
  var week = ms.filter(function (m) { return m.date >= monday && m.date <= sunday; });
  var out = ['【本週賽程】' + md(monday) + '～' + md(sunday)];
  if (!week.length) return out.concat('', '本週沒有比賽。').join('\n');
  var last = '';
  week.forEach(function (m) {
    if (m.date !== last) {
      out.push('', '◆ ' + md(m.date) + (m.date === today ? '　今天' : ''));
      last = m.date;
    }
    out.push.apply(out, matchLines(m));
  });
  out.push('', '群組內輸入「今天」「明天」「本週」可隨時查詢。');
  return out.join('\n');
}

// ---- LINE --------------------------------------------------------------------

function prop(name) {
  return PropertiesService.getScriptProperties().getProperty(name) || '';
}

function line(path, body) {
  var opt = {
    method: body ? 'post' : 'get',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + prop('LINE_CHANNEL_ACCESS_TOKEN') },
    muteHttpExceptions: true
  };
  if (body) opt.payload = JSON.stringify(body);
  var res = UrlFetchApp.fetch(LINE_API + path, opt);
  var text = res.getContentText('UTF-8');
  if (res.getResponseCode() >= 300) {
    throw new Error('LINE ' + path + ' ' + res.getResponseCode() + ' ' + text.slice(0, 200));
  }
  return text ? JSON.parse(text) : {};
}

/* LINE 單則文字上限 5000 字。一週比賽再多也到不了，保險起見還是截一下。 */
function textMessage(text) {
  return { type: 'text', text: text.length > 4900 ? text.slice(0, 4890) + '\n…（以下省略）' : text };
}

/* 額度保護。
   免費方案每月 200 則，推到群組是「有幾人算幾則」。比賽密集的月份
   （例如三月）每天都發會超過。超過的那則 LINE 會直接拒絕、不會扣錢，
   但可能剛好擋掉星期一的週報——週報比單日提醒重要（它列了整週的人）。
   所以：發單日提醒前，先把這個月剩下的星期一要用的額度留起來，不夠就不發。 */
function quotaAllows(group, date, isMonday) {
  var q = line('/message/quota');
  if (q.type !== 'limited') return { ok: true, note: '不限則數' };
  var used = line('/message/quota/consumption').totalUsage || 0;
  var cost = line('/group/' + group + '/members/count').count || 0;
  var mondays = 0;
  for (var d = addDays(date, 1); d.slice(0, 7) === date.slice(0, 7); d = addDays(d, 1)) {
    if (weekdayOf(d) === 1) mondays++;
  }
  var reserve = isMonday ? 0 : mondays * cost;
  return {
    ok: q.value - used - cost >= reserve,
    note: '本月已用 ' + used + '/' + q.value + ' 則，這次 ' + cost + ' 則，保留給週報 ' + reserve + ' 則'
  };
}

// ---- 每天早上：由時間觸發器呼叫 ----------------------------------------------

/* 決定今天要發什麼。回傳 null 表示今天不發。 */
function composeFor(date) {
  var monday = mondayOf(date);
  var ms = loadMatches(monday, addDays(monday, 6));
  if (weekdayOf(date) === 1) return weeklyText(monday, ms, date);
  if (ms.some(function (m) { return m.date === date; })) return dailyText(date, ms);
  return null;
}

function dailyJob() {
  var date = taipeiToday();
  var text = composeFor(date);
  if (!text) { console.log(date + ' 沒有比賽，不發。'); return; }

  var group = prop('LINE_GROUP_ID');
  if (!prop('LINE_CHANNEL_ACCESS_TOKEN') || !group) {
    throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_GROUP_ID');
  }
  var q = quotaAllows(group, date, weekdayOf(date) === 1);
  if (!q.ok) { console.warn('額度不足，今天不發：' + q.note); return; }
  line('/message/push', { to: group, messages: [textMessage(text)] });
  console.log('已發送。' + q.note);
}

/* 試看今天早上會發什麼（不會真的發）。在編輯器上方選這個函式按「執行」，
   結果在下方的「執行記錄」。 */
function preview() {
  var date = taipeiToday();
  console.log(composeFor(date) || (date + ' 沒有比賽，今天不發。'));
}

/* 建立每天早上的觸發器。只要執行一次；重複執行也只會留一個。
   Apps Script 的「每天 7 點」實際是 7:00～8:00 之間的某個時間。 */
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailyJob') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyJob').timeBased().everyDays(1).atHour(7)
    .inTimezone(TZ).create();
  console.log('已建立：每天 7:00～8:00 執行 dailyJob');
}

// ---- Webhook：群組裡打關鍵字 -------------------------------------------------

var HELP = '我是協會的賽程小幫手。\n' +
  '輸入「今天」「明天」「本週」查賽程與公證人、記譜員。\n' +
  '每週一早上會發本週賽程，其他天有比賽的早上會再提醒一次。';

// 只認完全相同的關鍵字，群組平常聊天不會被機器人打斷
function answer(text, source) {
  var t = String(text).trim().replace(/[？?！!。]$/, '');
  var today = taipeiToday();
  if (t === '今天' || t === '今日') return dailyText(today, loadMatches(today, today));
  if (t === '明天' || t === '明日') {
    var d = addDays(today, 1);
    return dailyText(d, loadMatches(d, d), '明日賽程');
  }
  if (['本週', '這週', '本周', '這周'].indexOf(t) >= 0) {
    var mon = mondayOf(today);
    return weeklyText(mon, loadMatches(mon, addDays(mon, 6)), today);
  }
  if (t === '群組代號') return source.groupId ? '本群組代號：\n' + source.groupId : '這裡不是群組。';
  if (t === '說明' || t === '小幫手') return HELP;
  return null;
}

function doPost(e) {
  var events = [];
  try { events = JSON.parse(e.postData.contents).events || []; } catch (err) {}
  events.forEach(function (ev) {
    try {
      var text = null, src = ev.source || {};
      if (ev.type === 'join') {
        text = HELP;
        if (src.groupId) {
          // 第一次進群組時自動記下群組代號，秘書處不用手動抄
          if (!prop('LINE_GROUP_ID')) {
            PropertiesService.getScriptProperties().setProperty('LINE_GROUP_ID', src.groupId);
            text += '\n\n（已記下本群組，之後每天早上會在這裡提醒。）';
          }
        }
      } else if (ev.type === 'message' && ev.message && ev.message.type === 'text') {
        text = answer(ev.message.text, src);
      }
      if (text && ev.replyToken) {
        line('/message/reply', { replyToken: ev.replyToken, messages: [textMessage(text)] });
      }
    } catch (err) {
      console.error('webhook ' + (err && err.message ? err.message : err));
    }
  });
  return ContentService.createTextOutput('ok');
}

/* 用瀏覽器打開網頁應用程式網址時看到這行，代表部署成功。 */
function doGet() {
  return ContentService.createTextOutput('CPGA LINE 賽程小幫手運作中');
}
