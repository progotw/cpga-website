"""
從海峰棋院「公開行事曆」的 iCal 網址抓取賽程，輸出 schedule.json。

與 calendar-viewer/calendar_list.py 的差別：
  - 讀公開 .ics 網址，**不需要 Google OAuth 憑證**，因此可以在 GitHub Actions 等雲端環境執行。
  - 輸出格式與欄位刻意維持一致，網站端不需要任何改動。
時間推定規則與系列配色規則皆沿用原程式，確保兩者輸出相同。
"""
import argparse, base64, datetime as dt, io, json, os, re, sys, urllib.parse, urllib.request, zlib

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')

CALENDAR_ID = '6f9383c72bcf4264f8e5ce4c2fdccd29749f288176d5f8dee1d412a2990d6666@group.calendar.google.com'
CALENDAR_NAME = '海峰棋院公開行事曆'
JSON_SCHEMA_VERSION = 1
TZ = dt.timezone(dt.timedelta(hours=8))  # Asia/Taipei

# 開賽時間規則（由協會確認）：
#   職業賽一律 11:00；標題註明「(上午)」「(下午)」者為當天兩場，分別 10:00 與 14:00。
#
# 這個慣例只適用於 SERIES_RULES 認得的職業賽事。業餘賽（例如北區長青賽）
# 的開賽時間各辦各的，套 11:00 等於憑空生出一個資料沒有的時間，
# 反而會害人算錯出門時間——寧可空著。
DEFAULT_TIME = '11:00'

SERIES_RULES = [
    (r'棋王(?:循環圈)?', '棋王循環圈'),
    (r'玄樂[杯盃]', '玄樂杯'),
    (r'(?:中環)?碁聖賽?', '中環碁聖'),
    (r'(?:中環)?國手賽?', '國手賽'),      # 日曆上有時只寫「國手」
    # 2026-12-14：原本只認得四個系列，海峰職業賽總覽上的其餘賽事
    # （名人、天元、快棋爭霸、女子最強、新人王、海峰盃）全都漏在外面，
    # 日曆上沒寫時間的場次因此顯示「整天」。照總覽頁補齊。
    # 大森盃要排在名人賽前面：它的全名裡也有「名人」，順序顛倒會被併成同一系列。
    (r'(?:中環)?天元(?:賽|循環圈)?', '中環天元'),
    # 2026-12-15：原本寫成「名人賽」，但日曆上的場次叫「名人資格賽」
    # 「名人初賽勝部1回」，中間隔著字，認不出來——結果 11:00 沒補上去顯示
    # 「整天」，系列也被拆成三個各自一個顏色。改成只認「名人」。
    (r'大森[杯盃].*名人|女子(?:職業)?(?:圍棋)?名人', '大森盃女子名人賽'),
    (r'名人', '名人賽'),
    (r'快棋(?:爭霸)?戰', '快棋爭霸戰'),
    (r'女子(?:圍棋)?最強戰', '女子最強戰'),
    (r'新人王賽?', '新人王賽'),
    (r'海峰[杯盃]', '海峰盃'),
    (r'龍星賽?', '龍星賽'),
    # 已停辦，舊資料與舊棋譜還會出現
    (r'中日精英賽', '中日精英賽'),
    (r'聯電[杯盃]', '聯電盃'),
    (r'友士[杯盃]|十段賽', '友士盃十段賽'),
    # 非公式戰與交流賽：不在海峰的職業賽總覽上，但都是職業棋士的對局，
    # 一樣會排進日曆。秘書處不是 11:00 時會寫明，寫明的優先採用。
    (r'霸王[賽戰]', '霸王賽'),
    (r'韓國.{0,8}交流賽', '韓國交流賽'),
    (r'(?:臺|台)灣日本精銳交流', '臺日精銳交流'),
]
# 要大於 SERIES_RULES 的長度：series_slot 以 SERIES_SLOTS - len(fixed)
# 取餘數，兩者相等時會變成除以零。
SERIES_SLOTS = 32
ROUND_MARKER = re.compile(r'第|本賽|預賽|複賽|決賽|挑戰|循環|\d')

# 小編可在日曆標題加註場次，全形/半形括號、有無括號都認得。
#   (上下午) = 當天兩局，10:00 與 14:00
#   (上午) / (下午) = 當天只有該時段一局
# 「上下午」必須排在「下午」前面，否則會被後者先比對到。
#
# 2026-11-19：日曆上寫的是「(上、下午)」，中間多一個頓號，
# 只認「上下午」就比對不到，結果被後面的「下午」接走，一天兩局變成只剩 14:00。
# 小編怎麼寫都有可能，所以兩個時段中間允許頓號、逗號、斜線、「與」「及」「和」、
# 空白，也允許寫成「上午、下午」。
_SEP = r'\s*[、,，/／~～\-－和與及＋+]?\s*'
AMPM = re.compile(
    r'[（(]?\s*('
    r'上午' + _SEP + r'下午|'      # 上午、下午
    r'上' + _SEP + r'下午|'        # 上、下午 / 上下午
    r'上午|早上|下午'
    r')\s*[）)]?')
AMPM_SESSIONS = {
    '上午': ['10:00'],
    '早上': ['10:00'],
    '下午': ['14:00'],
}


def ampm_sessions(word):
    """把比對到的時段字樣換成開賽時間。

    「上、下午」這種中間夾符號的寫法去掉符號才查得到，
    去掉後就是「上下午」＝當天兩局。"""
    key = re.sub(r'[^一-鿿]', '', word)
    if key in ('上下午', '上午下午'):
        return ['10:00', '14:00']
    return AMPM_SESSIONS.get(key)


# 小編也會直接把時間寫在標題裡，例如「龍星賽決賽(13:00)」。
# 這種是寫明的時間，不是我們推定的，優先於下面任何慣例。
# 時與分都限定在合理範圍，才不會把「20屆」之類的數字誤認成時間。
CLOCK = re.compile(r'[（(]?\s*([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)\s*[）)]?')


def clock_of(title):
    """標題寫明的時間，依出現順序回傳 ['10:30', …]，一個都沒有就 None。"""
    got = ['%02d:%s' % (int(h), mi) for h, mi in CLOCK.findall(title)]
    return got or None


def sessions_of(title):
    """標題若註明場次，回傳該場次的開賽時間清單，否則 None。

    寫明的時間優先：「(下午)」會被當成 14:00，但小編若寫的是「(13:00)」，
    就照 13:00，不要被時段註記蓋掉。

    兩者混寫也認得：「(上午10:30、下午)」是上午改 10:30、下午照慣例 14:00，
    不是只有 10:30 一場——寫明的時間只蓋掉它所屬的那個時段。
    """
    exact = clock_of(title)
    # 時段要全部掃：「上午10:30、下午」中間隔著時間，上午與下午是兩次比對，
    # 只取第一個會漏掉下午那場。
    slots = []
    for m in AMPM.finditer(title):
        for t in ampm_sessions(m.group(1)) or []:
            if t not in slots:
                slots.append(t)
    slots.sort()
    if not slots:
        return exact
    if not exact:
        return slots
    # 時段與寫明時間並存：12 點前的算上午，12 點後的算下午，各自取代慣例時間。
    am = [t for t in exact if t < '12:00']
    pm = [t for t in exact if t >= '12:00']
    out = []
    for slot in slots:
        pool = am if slot < '12:00' else pm
        out.append(pool.pop(0) if pool else slot)
    return out


# 公證人、記譜員：秘書處會寫在行程標題裡給 LINE 賽程小幫手讀，例如
#   「龍星賽決賽(13:00)公證人:陳首廉 記譜：吳若水」（2026-12-08 起）
# 官網只要賽事名稱，這段要拿掉，不然賽程表上的輪次會變成一長串人名。
# 規則跟 supabase/functions/line-bot/index.ts 的 STAFF 相同，兩邊要一起改。
STAFF = re.compile(r'(公證人?|記譜員?)\s*[:：]?\s*((?:(?!公證|記譜)[^\s:：,，;；/／|()（）])+)')


def strip_staff(title):
    t = STAFF.sub('', title)
    t = re.sub(r'[\s/／|，,、;；\-]+$', '', t)
    return re.sub(r'\s{2,}', ' ', t).strip()


def clean_title(title):
    """去掉「(上午)」「(13:00)」與公證人、記譜員這類註記，讓賽事名與輪次不會夾雜它。

    沒有去掉的話輪次會變成「決賽(13:00)」，畫面上時間會出現兩次。

    「(上午10:30、下午)」這種混寫，拿掉時段與時間後會剩下分隔符號，
    結尾的要掃乾淨，不然輪次會變成「1、2輪、」。
    """
    t = CLOCK.sub('', AMPM.sub('', strip_staff(title)))
    t = re.sub(r'[（(]\s*[、,，/／\s]*\s*[）)]', '', t)   # 只剩符號的空括號
    t = re.sub(r'[\s/／|，,、;；\-]+$', '', t)
    return re.sub(r'\s{2,}', ' ', t).strip()


def split_title(title):
    for pattern, _label in SERIES_RULES:
        m = re.search(pattern, title)
        if m:
            rest = (title[:m.start()] + ' ' + title[m.end():]).strip()
            return m.group(0), rest
    m = ROUND_MARKER.search(title)
    if m and m.start() > 0:
        return title[:m.start()].strip(), title[m.start():].strip()
    return title, ''


def is_pro_series(title):
    """標題是否屬於有開賽時間慣例的職業賽系列。"""
    return any(re.search(pattern, title) for pattern, _label in SERIES_RULES)


def series_of(title):
    for pattern, label in SERIES_RULES:
        if re.search(pattern, title):
            return label
    return split_title(title)[0] or title


def series_slot(label):
    fixed = [lbl for _pat, lbl in SERIES_RULES]
    if label in fixed:
        return fixed.index(label)
    return len(fixed) + zlib.crc32(label.encode('utf-8')) % (SERIES_SLOTS - len(fixed))


def group_by_day(events):
    days = {}
    for e in events:
        days.setdefault(e['start'].date(), []).append(e)
    return sorted(days.items())


def infer_times(events):
    """為整天行程補上開賽時間。

    標題註明「(上下午)」→ 當天兩局，10:00 與 14:00；
    「(上午)」→ 10:00、「(下午)」→ 14:00。這些是日曆上寫明的，照辦。
    沒有註明時，只有職業賽系列才套用 11:00 的慣例；業餘賽留空不猜。
    跨多天的行程（例如為期一週的活動）不適用單日開賽時間，維持「整天」。
    日曆上本來就填了時間的行程不受影響，render_json 會優先採用真實時間。
    """
    for e in events:
        if not e['all_day']:
            continue
        if (e['end'].date() - e['start'].date()).days > 1:
            continue
        exact = clock_of(e['summary'])
        # sessions_of 已經會把寫明的時間蓋到對應時段上，不要在這裡先搶答——
        # 「(上午10:30、下午)」只取 exact 會漏掉下午那場。
        hint = sessions_of(e['summary'])
        if not hint and is_pro_series(e['summary']):
            hint = [DEFAULT_TIME]
        if hint:
            e['session_hint'] = hint
            # 標題寫明的時間不是推定的，不該跟著「時間多為推定」那句話。
            # 只有一半寫明（上午 10:30、下午沒寫）時仍算推定，不要講得太篤定。
            e['session_exact'] = bool(exact) and len(exact) >= len(hint)
    return events


# ---- iCal 解析 ----

def unfold(text):
    """iCal 的折行：續行以空白或 tab 開頭，要接回上一行。"""
    return re.sub(r'\r?\n[ \t]', '', text)


def unescape(v):
    return (v.replace('\\n', '\n').replace('\\N', '\n')
             .replace('\\,', ',').replace('\\;', ';').replace('\\\\', '\\'))


def parse_ics_dt(prop, value):
    """回傳 (datetime, is_all_day)。"""
    if 'VALUE=DATE' in prop:
        d = dt.datetime.strptime(value, '%Y%m%d')
        return d.replace(tzinfo=TZ), True
    if value.endswith('Z'):
        d = dt.datetime.strptime(value, '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)
        return d.astimezone(TZ), False
    d = dt.datetime.strptime(value, '%Y%m%dT%H%M%S')
    return d.replace(tzinfo=TZ), False


def event_link(uid):
    """由 UID 還原 Google 日曆事件連結（與 API 回傳的 htmlLink 相同）。"""
    src = uid.split('@')[0] + ' ' + CALENDAR_ID.split('@')[0] + '@g'
    eid = base64.urlsafe_b64encode(src.encode()).decode().rstrip('=')
    return 'https://www.google.com/calendar/event?eid=' + eid


def fetch_ics(calendar_id):
    enc = urllib.parse.quote(calendar_id, safe='')
    url = f'https://calendar.google.com/calendar/ical/{enc}/public/basic.ics'
    req = urllib.request.Request(url, headers={'User-Agent': 'CPGA-site-builder/1.1 (+https://cpga.org.tw; CPGA official site data sync)'})
    return urllib.request.urlopen(req, timeout=60).read().decode('utf-8', 'replace')


def parse_events(ics):
    events = []
    for block in unfold(ics).split('BEGIN:VEVENT')[1:]:
        block = block.split('END:VEVENT')[0]
        fields = {}
        for line in block.splitlines():
            if ':' not in line:
                continue
            prop, value = line.split(':', 1)
            fields.setdefault(prop.split(';')[0], []).append((prop, value.strip()))

        def one(key):
            return fields.get(key, [(None, None)])[0]

        if 'DTSTART' not in fields or 'SUMMARY' not in fields:
            continue
        sprop, sval = one('DTSTART')
        start, all_day = parse_ics_dt(sprop, sval)
        eprop, eval_ = one('DTEND')
        end = parse_ics_dt(eprop, eval_)[0] if eval_ else start

        uid = one('UID')[1] or ''
        events.append({
            'summary': unescape(one('SUMMARY')[1] or '').strip(),
            'start': start,
            'end': end,
            'all_day': all_day,
            'location': unescape(one('LOCATION')[1] or '').strip(),
            'link': event_link(uid) if uid else '',
            'sources': [CALENDAR_NAME],
        })
    return events


def render_json(events, time_min, time_max, out_path):
    items = []
    for e in events:
        # title 保留日曆原文；name/round/series 用去掉場次註記後的版本
        clean = clean_title(e['summary'])
        name, rest = split_title(clean)
        series = series_of(clean)
        day = e['start'].date()
        hint = e.get('session_hint')
        items.append({
            'date': day.isoformat(),
            'weekday': day.weekday(),
            'title': e['summary'],
            'name': name,
            'round': rest,
            'series': series,
            'series_slot': series_slot(series),
            # sessions：當天的開賽時間清單，「(上下午)」會有兩個
            'sessions': hint or ([] if e['all_day'] else [e['start'].strftime('%H:%M')]),
            'time': (hint[0] if hint else (None if e['all_day'] else e['start'].strftime('%H:%M'))),
            'time_inferred': bool(hint) and not e.get('session_exact'),
            'end_time': None if e['all_day'] else e['end'].strftime('%H:%M'),
            'all_day': e['all_day'],
            'end_date': e['end'].date().isoformat(),
            'location': e['location'],
            'link': e['link'],
            'calendars': e['sources'],
        })

    payload = {
        'schema_version': JSON_SCHEMA_VERSION,
        'generated': dt.datetime.now(TZ).isoformat(timespec='seconds'),
        'source': CALENDAR_NAME,
        'range': {'from': time_min.date().isoformat(),
                  'to': (time_max - dt.timedelta(seconds=1)).date().isoformat()},
        'count': len(items),
        'events': items,
    }
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, 'w', encoding='utf-8', newline='') as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write('\n')
    return payload


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('out', help='輸出的 schedule.json 路徑')
    ap.add_argument('--days', type=int, default=60)
    ap.add_argument('--min-events', type=int, default=1,
                    help='抓到的筆數低於此值就中止，不覆蓋既有檔案')
    args = ap.parse_args()

    today = dt.datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    time_min, time_max = today, today + dt.timedelta(days=args.days)

    ics = fetch_ics(CALENDAR_ID)
    total = ics.count('BEGIN:VEVENT')
    if total == 0:
        sys.exit('中止：iCal 內容沒有任何事件，可能是日曆權限或網址變更。未覆蓋既有檔案。')

    events = [e for e in parse_events(ics) if time_min <= e['start'] < time_max]
    # 只依開始時間排序：sort 是穩定的，同一天的多場會保留日曆原始順序，
    # 這關係到一天兩場時 10:00／14:00 的指派對象。
    events.sort(key=lambda e: e['start'])
    infer_times(events)

    if len(events) < args.min_events:
        sys.exit(f'中止：期間內只解析到 {len(events)} 筆（日曆共 {total} 筆），'
                 f'低於門檻 {args.min_events}。未覆蓋既有檔案。')

    payload = render_json(events, time_min, time_max, args.out)
    print(f'完成：{payload["count"]} 筆（{payload["range"]["from"]} ~ {payload["range"]["to"]}）→ {args.out}')
    from collections import Counter
    for name, n in Counter(i['series'] for i in payload['events']).most_common():
        print(f'  {name}: {n}')
    report_unmatched(payload['events'])


def report_unmatched(events):
    """列出沒有對應到 SERIES_RULES 的場次。

    這類場次不會被當成職業賽，於是拿不到 11:00 的預設開賽時間（畫面顯示
    「整天」），系列也會各自成一國、各自一個顏色。業餘賽（北區長青賽）與
    典禮本來就該落在這裡，不是錯誤；真正的問題是日曆標題的寫法跟規則表
    對不上，例如規則寫「名人賽」而日曆寫「名人資格賽」。

    這種漏接不會拋錯，只會靜靜地少掉時間，所以要主動報出來。
    用 GitHub Actions 的 ::warning 標注，在執行結果頁面上看得到，
    但不讓整個流程變成失敗——漏接一場的嚴重性不到停掉當天的資料更新。
    """
    unmatched = sorted({e['series'] for e in events if not is_pro_series(e['title'])})
    if not unmatched:
        print('系列比對：全部場次都對應到已知的職業賽系列。')
        return
    print(f'系列比對：{len(unmatched)} 個名稱沒有對應到已知的職業賽系列'
          f'（顯示為整天、各自一個顏色）：')
    for name in unmatched:
        print(f'  ？ {name}')
        print(f'::warning title=賽程未歸類::「{name}」沒有對應到已知的職業賽系列，'
              f'開賽時間會顯示「整天」。業餘賽與典禮屬正常；'
              f'若這是職業賽，請在 scripts/scrape_schedule.py 的 SERIES_RULES 補上寫法。')


if __name__ == '__main__':
    main()
