/**
 * 中華職業圍棋協會　LINE 賽程小幫手（Google Apps Script 版）
 *
 * 做兩件事：
 *   1. 自動提醒（時間由秘書處 2026-12-08 指定）：
 *        每天 09:00   當天有比賽才發「今日賽程」
 *        星期四 17:00 發「下週賽程」（下週一～日每場的公證、記譜）
 *   2. 部署成網頁應用程式當 LINE 的 Webhook（doPost）：
 *      群組裡有人打「今天」「明天」「本週」「下週」就回覆；
 *      打「提醒 12/20 10:00 內容」可以手動排一則提醒。
 *      回覆（reply）不算 LINE 的訊息則數；主動推播（push）才算，
 *      而且是「群組有幾人就算幾則」。
 *
 * 資料來源：
 *   賽程     海峰棋院公開行事曆（Google 日曆的公開 iCal，跟官網同一本）
 *   公證     行程標題或說明欄，例：「龍星賽決賽(13:00)公證:陳首廉 記譜：陳天宸」
 *            「公證人」「記譜員」這種寫法也讀得出來
 *   對局     官網的 pairings.json（抓自海峰的抽籤公告）
 *
 * 開賽時間推定、公證格式的規則與 scripts/scrape_schedule.py 相同，兩邊要一起改。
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
var SERIES = [/棋王(?:循環圈)?/, /玄樂[杯盃]/, /(?:中環)?碁聖賽?/, /(?:中環)?國手賽?/,
              /(?:中環)?天元(?:賽|循環圈)?/, /名人賽/, /快棋(?:爭霸)?戰/,
              /女子(?:圍棋)?最強戰/, /新人王賽?/, /海峰[杯盃]/, /龍星賽?/,
              /中日精英賽/, /聯電[杯盃]/, /友士[杯盃]|十段賽/,
              /霸王[賽戰]/, /韓國.{0,8}交流賽/, /(?:臺|台)灣日本精銳交流/];
var SEP = '\\s*[、,，/／~～\\-－和與及＋+]?\\s*';
var AMPM = new RegExp(
  '[（(]?\\s*(上午' + SEP + '下午|上' + SEP + '下午|上午|早上|下午)\\s*[）)]?');
var CLOCK = /[（(]?\s*([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)\s*[）)]?/;

/* 公證、記譜：寫在行程標題或說明欄都可以，寫成「公證人」「記譜員」也行。
   冒號全形半形、有沒有冒號都認得；兩項之間空一格、或用逗號斜線隔開都行，
   甚至黏在一起（「公證人:陳首廉記譜:吳若水」）也拆得開。
   同一職務多人用頓號：「記譜：吳若水、王小明」。 */
var STAFF_SRC = '(公證人?|記譜員?)\\s*[:：]?\\s*((?:(?!公證|記譜)[^\\s:：,，;；/／|()（）])+)';

function ampmSlots_(word) {
  var key = word.replace(/[^一-鿿]/g, '');
  if (key === '上下午' || key === '上午下午') return ['10:00', '14:00'];
  if (key === '上午' || key === '早上') return ['10:00'];
  if (key === '下午') return ['14:00'];
  return [];
}

/* 「(上午10:30、下午)」是上午改 10:30、下午照慣例 14:00，不是只有 10:30 一場。
   時段要全部掃——中間夾著時間時，上午與下午是兩次比對，只取第一個會漏掉下午。 */
function sessionsOf(title, multiDay) {
  if (multiDay) return [];
  var exact = [], c, re = new RegExp(CLOCK.source, 'g');
  while ((c = re.exec(title))) exact.push(('0' + c[1]).slice(-2) + ':' + c[2]);

  var slots = [], m, ra = new RegExp(AMPM.source, 'g');
  while ((m = ra.exec(title))) {
    ampmSlots_(m[1]).forEach(function (t) { if (slots.indexOf(t) < 0) slots.push(t); });
  }
  slots.sort();

  if (!slots.length) {
    if (exact.length) return exact;
    return SERIES.some(function (r) { return r.test(title); }) ? [DEFAULT_TIME] : [];
  }
  if (!exact.length) return slots;

  // 寫明的時間只蓋掉它所屬的那個時段：12 點前算上午，12 點後算下午。
  var am = exact.filter(function (t) { return t < '12:00'; });
  var pm = exact.filter(function (t) { return t >= '12:00'; });
  return slots.map(function (s) {
    var pool = s < '12:00' ? am : pm;
    return pool.length ? pool.shift() : s;
  });
}

function stripStaff(title) {
  return title.replace(new RegExp(STAFF_SRC, 'g'), '')
    .replace(/[\s/／|，,、;；\-]+$/, '')
    .replace(/\s{2,}/g, ' ').trim();
}

/* 「(上午10:30、下午)」拿掉時段與時間後會剩下分隔符號，
   結尾的要掃乾淨，不然輪次會變成「1、2輪、」。 */
function cleanTitle(title) {
  return stripStaff(title).replace(new RegExp(AMPM.source, 'g'), '')
    .replace(new RegExp(CLOCK.source, 'g'), '')
    .replace(/[（(]\s*[、,，/／\s]*\s*[）)]/g, '')
    .replace(/[\s/／|，,、;；\-]+$/, '')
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
  return groupSameTime(out.sort(function (a, b) {
    return a.date.localeCompare(b.date) ||
      (a.times[0] || '99').localeCompare(b.times[0] || '99');
  }));
}

/* 同一天同一個開賽時間有好幾場時，把同系列的排在一起。
   2026-12-18 日曆給的順序是「霸王賽補賽、交流賽、霸王賽補賽」，
   兩場補賽被交流賽夾在中間（秘書處 2026-12-17 反映）。
   依「系列第一次出現的順序」重排，不用系列名的字母序——
   字母序會讓其他日子的排法無緣無故跟著變。 */
function groupSameTime(ms) {
  var out = [], i = 0;
  while (i < ms.length) {
    var j = i;
    while (j < ms.length && ms[j].date === ms[i].date &&
           (ms[j].times[0] || '') === (ms[i].times[0] || '')) j++;
    var order = [], by = {};
    ms.slice(i, j).forEach(function (m) {
      var k = seriesKey(m.rawTitle) || m.title;
      if (!by[k]) { by[k] = []; order.push(k); }
      by[k].push(m);
    });
    order.forEach(function (k) { out.push.apply(out, by[k]); });
    i = j;
  }
  return out;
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
  /* 日曆標題直接寫出對戰雙方時（補賽常這樣寫：
     「霸王賽第6輪補賽：張哲豪vs.陳天宸」），那就是決定性證據。
     沒有這一條的話，同一天兩場補賽的分數會完全一樣，
     程式分不出哪盤是哪場，結果兩場都不列對陣。 */
  var names = (p.players || []).filter(Boolean);
  var byName = names.length > 1 && names.every(function (n) { return a.indexOf(n) >= 0; });

  var score = (sa && sa === sb ? 1 : 0) + (ea && eb ? 2 : 0) + (byName ? 5 : 0);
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
    /* 連 time 與 round 一起留著。原本只存名字，一天兩輪的賽事
       （交流賽、霸王賽）二十幾組混在一起列，看不出哪盤是上午哪盤是下午。 */
    if (!target.players.some(function (x) { return x.names.join('|') === key; })) {
      target.players.push({ names: ps, time: p.time || '', round: p.round || '' });
    }
  });
}

// 日曆偶爾回 429（太多人抓）或 5xx，等一下再試通常就好了。
function fetchWithRetry_(url, tries) {
  var wait = 2000, res = null;
  for (var i = 0; i < (tries || 3); i++) {
    if (i) { Utilities.sleep(wait); wait *= 3; }
    res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    var code = res.getResponseCode();
    if (code === 200) return res;
    if (code !== 429 && code < 500) return res;   // 真的錯了，再試也沒用
  }
  return res;
}

function loadMatches(from, to) {
  var url = 'https://calendar.google.com/calendar/ical/' +
    encodeURIComponent(CALENDAR_ID) + '/public/basic.ics';
  var res = fetchWithRetry_(url);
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

/* 週報裡一天列到幾十組對局就要滑很久，想找自己那盤反而難找。
   場次多的日子週報只報組數，當天早上的提醒照樣一組一組列出來。
   門檻 8：2026 年的抽籤資料每天中位數 6 組，平常的日子不受影響。 */
var PAIRS_BRIEF = 8;

function pairText(p) {
  return p.names.length > 1 ? p.names.join(' vs ') : p.names[0] + ' vs 待定';
}

/* 一場賽事橫跨兩個時段時，對陣照時段分開列（秘書處 2026-12-17 反映：
   交流賽一天 21 組全部黏成一片，找不到自己那盤是上午還下午）。
   只有真的跨兩個以上時段才分組——平常的日子只有一個時段，
   維持原本「　對局：A vs B」的樣子，不要多一層縮排。
   時間不明的排最後，不要讓空字串跑到 10:30 前面。 */
function groupBySession(ps) {
  var order = [], by = {};
  ps.forEach(function (p) {
    var t = p.time || '';
    if (!by[t]) { by[t] = []; order.push(t); }
    by[t].push(p);
  });
  if (order.length < 2) return null;
  order.sort(function (a, b) {
    if (a && b) return a < b ? -1 : a > b ? 1 : 0;
    return a ? -1 : 1;
  });
  return order.map(function (t) { return { time: t, list: by[t] }; });
}

function matchLines(m, brief) {
  var lines = ['▍' + (m.times.length ? m.times.join('、') + '　' : '') + m.title];
  if (brief && m.players.length > PAIRS_BRIEF) {
    lines.push('　對局：共 ' + m.players.length + ' 組（當天早上會列出）');
  } else {
    var groups = groupBySession(m.players);
    if (groups) {
      groups.forEach(function (g) {
        var rounds = [];
        g.list.forEach(function (p) {
          if (p.round && rounds.indexOf(p.round) < 0) rounds.push(p.round);
        });
        lines.push('　' + (g.time || '時間未定') +
          (rounds.length === 1 ? '　' + rounds[0] : '') +
          '（' + g.list.length + ' 組）');
        g.list.forEach(function (p) { lines.push('　　' + pairText(p)); });
      });
    } else {
      m.players.forEach(function (p) { lines.push('　對局：' + pairText(p)); });
    }
  }
  if (m.location) lines.push('　地點：' + m.location);
  // 公證每場都要有，沒指派時留著待辦提醒秘書處。
  lines.push('　公證：' + (m.notary || TODO));
  /* 記譜大多數對局都沒有。一律顯示「（尚未填寫）」的話，每一則訊息都掛著
     一行待辦，反而看不出哪幾場是真的還沒指派。沒寫就整行不顯示。
     標題寫「記譜：無」是明講沒有，同樣不必佔一行。 */
  if (m.recorder && !/^(無|沒有|不記譜|免)$/.test(m.recorder)) {
    lines.push('　記譜：' + m.recorder);
  }
  return lines;
}

function dailyText(date, ms, label) {
  var day = ms.filter(function (m) { return m.date === date; });
  if (!day.length) return md(date) + ' 沒有比賽。';
  var out = ['【' + (label || '今日賽程') + '】' + md(date), ''];
  day.forEach(function (m, i) { if (i) out.push(''); out.push.apply(out, matchLines(m)); });
  return out.join('\n');
}

function weeklyText(monday, ms, today, label) {
  var sunday = addDays(monday, 6);
  var week = ms.filter(function (m) { return m.date >= monday && m.date <= sunday; });
  var name = label || '本週賽程';
  var out = ['【' + name + '】' + md(monday) + '～' + md(sunday)];
  if (!week.length) return out.concat('', name.slice(0, 2) + '沒有比賽。').join('\n');
  var last = '';
  week.forEach(function (m) {
    if (m.date !== last) {
      out.push('', '◆ ' + md(m.date) + (m.date === today ? '　今天' : ''));
      last = m.date;
    }
    out.push.apply(out, matchLines(m, true));
  });
  out.push('', '群組內輸入「今天」「明天」「本週」「下週」可隨時查詢。');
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

function groupOrThrow() {
  var group = prop('LINE_GROUP_ID');
  if (!prop('LINE_CHANNEL_ACCESS_TOKEN') || !group) {
    throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_GROUP_ID');
  }
  return group;
}

/* 額度保護。
   免費方案每月 200 則，推到群組是「有幾人算幾則」。比賽密集的月份
   （例如三月）每天都發會超過。超過的那則 LINE 會直接拒絕、不會扣錢，
   但可能剛好擋掉星期四的週報——週報比單日提醒重要（它列了整週的人）。
   所以：發單日提醒前，先把這個月還沒發的星期四週報要用的額度留起來，不夠就不發。
   當天如果是星期四，下午 5 點的週報也還沒發，一樣要留。
   手動提醒是秘書處自己要發的，不受這個限制。 */
function quotaAllows(group, date, isWeekly) {
  var q = line('/message/quota');
  if (q.type !== 'limited') return { ok: true, note: '不限則數' };
  var used = line('/message/quota/consumption').totalUsage || 0;
  var cost = line('/group/' + group + '/members/count').count || 0;
  var thursdays = 0;
  for (var d = date; d.slice(0, 7) === date.slice(0, 7); d = addDays(d, 1)) {
    if (weekdayOf(d) === 4) thursdays++;
  }
  var reserve = isWeekly ? 0 : thursdays * cost;
  return {
    ok: q.value - used - cost >= reserve,
    note: '本月已用 ' + used + '/' + q.value + ' 則，這次 ' + cost + ' 則，保留給週報 ' + reserve + ' 則'
  };
}

function push(text) {
  line('/message/push', { to: groupOrThrow(), messages: [textMessage(text)] });
}

// ---- 自動提醒 ----------------------------------------------------------------
//
// 時間（秘書處 2026-12-08 指定）：
//   每天 09:00   當天有比賽才發「今日賽程」
//   星期四 17:00 發「下週賽程」（下週一～日），下週沒比賽就不發
//
// Apps Script 的「每天 9 點」觸發器實際是 9:00～10:00 之間隨便一個時間，不夠準。
// 所以改成：每天半夜 planDay() 先跑一次，替當天排好「準時」的單次觸發器
// （09:00、星期四 17:00、當天的手動提醒），單次觸發器誤差大約一分鐘。

function dailyText_(date) {
  var ms = loadMatches(date, date);
  return ms.length ? dailyText(date, ms) : null;
}

function weeklyText_(date) {
  var next = addDays(mondayOf(date), 7);
  var ms = loadMatches(next, addDays(next, 6));
  return ms.length ? weeklyText(next, ms, null, '下週賽程') : null;
}

function dailyJob() {
  var date = taipeiToday();
  var text = dailyText_(date);
  if (!text) { console.log(date + ' 沒有比賽，不發。'); return; }
  var q = quotaAllows(groupOrThrow(), date, false);
  if (!q.ok) { console.warn('額度不足，今天不發：' + q.note); return; }
  push(text);
  console.log('已發送今日賽程。' + q.note);
}

function weeklyJob() {
  var date = taipeiToday();
  var text = weeklyText_(date);
  if (!text) { console.log('下週沒有比賽，不發。'); return; }
  var q = quotaAllows(groupOrThrow(), date, true);
  if (!q.ok) { console.warn('額度不足，週報沒發：' + q.note); return; }
  push(text);
  console.log('已發送下週賽程。' + q.note);
}

/* 台灣時間的某日某時，例 at_('2026-12-10', '09:00') */
function at_(date, hhmm) {
  return new Date(date + 'T' + hhmm + ':00+08:00');
}

var JOBS = ['planDay', 'dailyJob', 'weeklyJob', 'reminderJob'];

/* 每天半夜跑：把當天的單次觸發器排好。 */
function planDay() {
  var date = taipeiToday(), now = new Date();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var h = t.getHandlerFunction();
    if (h !== 'planDay' && JOBS.indexOf(h) >= 0) ScriptApp.deleteTrigger(t);
  });
  var made = [];
  function once(handler, hhmm) {
    var when = at_(date, hhmm);
    if (when > now) {
      ScriptApp.newTrigger(handler).timeBased().at(when).create();
      made.push(hhmm + ' ' + handler);
    }
  }
  once('dailyJob', '09:00');
  if (weekdayOf(date) === 4) once('weeklyJob', '17:00');
  var times = {};
  loadReminders().forEach(function (r) { if (r.at.slice(0, 10) === date) times[r.at.slice(11)] = 1; });
  Object.keys(times).sort().forEach(function (t) { once('reminderJob', t); });
  console.log(date + ' 已排：' + (made.join('、') || '（今天沒有要發的）'));
}

/* 設定一次就好：每天 0～1 點跑 planDay，並且馬上替今天排好。重複執行不會重複排。 */
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (JOBS.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('planDay').timeBased().everyDays(1).atHour(0).inTimezone(TZ).create();
  planDay();
}

/* 試看會發什麼（不會真的發）。在編輯器上方選這個函式按「執行」，
   結果在下方的「執行記錄」。 */
function preview() {
  var date = taipeiToday();
  console.log('【今天 09:00】\n' + (dailyText_(date) || date + ' 沒有比賽，不發。'));
  console.log('【星期四 17:00 會發的】\n' + (weeklyText_(date) || '下週沒有比賽，不發。'));
  var rs = loadReminders();
  console.log('【手動提醒】\n' + (rs.length ? reminderList_(rs) : '目前沒有。'));
}

// ---- 手動提醒：在群組裡打「提醒 12/20 10:00 內容」------------------------------
//
// 存在指令碼屬性 REMINDERS（JSON），不用另外開試算表、也不用多要 Google 權限。
// 新增時如果是今天，馬上排觸發器；以後的日子由 planDay 當天半夜排。

function loadReminders() {
  try { return JSON.parse(prop('REMINDERS') || '[]'); } catch (e) { return []; }
}

function saveReminders(rs) {
  rs.sort(function (a, b) { return a.at.localeCompare(b.at); });
  PropertiesService.getScriptProperties().setProperty('REMINDERS', JSON.stringify(rs));
}

function reminderList_(rs) {
  return rs.map(function (r) {
    return r.id + '. ' + md(r.at.slice(0, 10)) + ' ' + r.at.slice(11) + '　' + r.text;
  }).join('\n');
}

/* 「12/20」「12月20日」「2027/1/5」「今天」「明天」「後天」→ YYYY-MM-DD。
   沒寫年份時取今天以後最近的那一天（12 月打 1/5 就是明年）。 */
function parseDay_(s, today) {
  if (s === '今天') return today;
  if (s === '明天') return addDays(today, 1);
  if (s === '後天') return addDays(today, 2);
  var m = s.match(/^(?:(\d{4})[\/\-.年])?(\d{1,2})[\/\-.月](\d{1,2})日?$/);
  if (!m) return null;
  var y = m[1] ? Number(m[1]) : Number(today.slice(0, 4));
  var mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  var pad = function (n) { return ('0' + n).slice(-2); };
  var iso = y + '-' + pad(mo) + '-' + pad(d);
  if (addDays(iso, 0) !== iso) return null;                // 2/30 之類不存在的日子
  if (!m[1] && iso < today) iso = (y + 1) + iso.slice(4);
  return iso;
}

/* 「10:00」「10：00」「9點」「下午3點」「下午3點半」「15:30」→ HH:MM */
function parseTime_(s) {
  var m = s.match(/^(上午|早上|中午|下午|晚上)?(\d{1,2})(?:[:：](\d{2})|點(半|(\d{1,2})分?)?)$/);
  if (!m) return null;
  var h = Number(m[2]);
  var mi = m[3] ? Number(m[3]) : (m[4] === '半' ? 30 : (m[5] ? Number(m[5]) : 0));
  if ((m[1] === '下午' || m[1] === '晚上') && h < 12) h += 12;
  if (m[1] === '中午' && h < 11) h += 12;
  if (h > 23 || mi > 59) return null;
  return ('0' + h).slice(-2) + ':' + ('0' + mi).slice(-2);
}

var REMIND_USAGE = '格式：提醒 12/20 10:00 記得帶棋鐘\n' +
  '（日期可寫「明天」，時間可寫「下午3點」）';

function addReminder_(body) {
  var parts = body.trim().split(/\s+/);
  if (parts.length < 3) return REMIND_USAGE;
  var today = taipeiToday();
  var day = parseDay_(parts[0], today), time = parseTime_(parts[1]);
  var text = parts.slice(2).join(' ');
  if (!day) return '看不懂日期「' + parts[0] + '」。\n' + REMIND_USAGE;
  if (!time) return '看不懂時間「' + parts[1] + '」。\n' + REMIND_USAGE;
  if (at_(day, time) <= new Date()) return '這個時間已經過了。';

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var rs = loadReminders();
    var id = rs.reduce(function (n, r) { return Math.max(n, r.id); }, 0) + 1;
    rs.push({ id: id, at: day + 'T' + time, text: text });
    saveReminders(rs);
    // 今天的要馬上排，不能等半夜。同一時間排到兩個也沒關係，reminderJob 只會發一次。
    if (day === today) ScriptApp.newTrigger('reminderJob').timeBased().at(at_(day, time)).create();
    return '好，' + md(day) + ' ' + time + ' 會在群組提醒：\n' + text +
      '\n（編號 ' + id + '，取消請打「取消提醒 ' + id + '」）';
  } finally {
    lock.releaseLock();
  }
}

function cancelReminder_(idText) {
  var id = Number(idText);
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var rs = loadReminders();
    var hit = rs.filter(function (r) { return r.id === id; })[0];
    if (!hit) return '找不到編號 ' + idText + ' 的提醒。打「提醒清單」可以看全部。';
    saveReminders(rs.filter(function (r) { return r.id !== id; }));
    return '已取消：' + md(hit.at.slice(0, 10)) + ' ' + hit.at.slice(11) + '　' + hit.text;
  } finally {
    lock.releaseLock();
  }
}

/* 時間到了：把「已經到點」的提醒發出去並刪掉。
   一次把到點的全部發完，同一時間的好幾則合成一則（省則數）。
   同一時間被排了兩個觸發器也沒關係，第二次跑時已經沒有到點的了。 */
function reminderJob() {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var now = new Date(), rs = loadReminders();
    var due = rs.filter(function (r) { return at_(r.at.slice(0, 10), r.at.slice(11)) <= new Date(now.getTime() + 60000); });
    if (!due.length) return;
    push('【提醒】\n' + due.map(function (r) { return r.text; }).join('\n'));
    saveReminders(rs.filter(function (r) { return due.indexOf(r) < 0; }));
    console.log('已發送提醒 ' + due.length + ' 則');
  } finally {
    lock.releaseLock();
  }
}

// ---- Webhook：群組裡打關鍵字 -------------------------------------------------

var HELP = '我是協會的賽程小幫手。\n' +
  '・輸入「今天」「明天」「本週」「下週」查賽程與公證、記譜\n' +
  '・每週四下午 5 點發下週賽程；有比賽的日子早上 9 點再提醒一次\n' +
  '・手動提醒：提醒 12/20 10:00 記得帶棋鐘\n' +
  '・「提醒清單」看還沒發的、「取消提醒 2」取消第 2 則';

// 只認開頭完全相同的關鍵字，群組平常聊天不會被機器人打斷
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
  if (['下週', '下周'].indexOf(t) >= 0) {
    var next = addDays(mondayOf(today), 7);
    return weeklyText(next, loadMatches(next, addDays(next, 6)), today, '下週賽程');
  }
  if (t === '提醒清單') {
    var rs = loadReminders();
    return rs.length ? '還沒發的提醒：\n' + reminderList_(rs) : '目前沒有手動提醒。';
  }
  var c = t.match(/^取消提醒\s*(\d+)$/);
  if (c) return cancelReminder_(c[1]);
  if (t === '提醒') return REMIND_USAGE;
  if (/^提醒\s/.test(t)) return addReminder_(t.replace(/^提醒\s+/, ''));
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
            text += '\n\n（已記下本群組，之後的提醒都會發在這裡。）';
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
