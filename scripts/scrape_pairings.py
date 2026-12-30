"""
從海峰的「抽籤結果公告」抓出每輪的對戰組合，輸出 site/assets/data/pairings.json。

職業棋士專區用這份資料顯示「我的賽程」：只列出該棋士接下來還要下的對局。
淘汰之後不會再有新的對戰組合，個人賽程自然就空了，不需要額外記錄輸贏。

資料來源是公告正文的純文字，格式大致如下（四種變體都見過，都能解析）：

    9/22(二)10:00資格賽對陣：
    徐銘均初段 vs 林聖弈三段
    9/29(二)10:00初賽(左半區)1回對陣：(上、下午各一局)
    林彥丞五段 vs (黃柏人初段 vs 柯沛辰初段)勝者

姓名後面黏著段位或頭銜（「盧奕銓新人王」），用棋士名錄做最長前綴比對切出來。

雙來源交叉比對：若設定了環境變數 PAIRINGS_FEED（指向賽程操作台輸出的
JSON，格式見 docs/賽程資料交換規格.md），會與公告解析的結果比對：

    兩邊一致            → 正常顯示
    只有一邊有          → 顯示，標示來源
    對手或日期不一致    → 不顯示，寫進 conflicts 供後台確認

最後一種是比對的主要理由：棋士會依這份資料安排當天行程，
顯示錯誤的對手或時間比顯示不足更嚴重。

用法：
    python scripts/scrape_pairings.py site
    PAIRINGS_FEED=https://… python scripts/scrape_pairings.py site
"""
import os, sys, io, re, json, time, html, datetime, hashlib
import urllib.request, urllib.error

UA = {'User-Agent': 'CPGA-site-builder/1.1 (+https://cpga.org.tw; CPGA official site data sync)'}

# 解析不到任何對局就中止，不要用空資料覆蓋既有檔案
MIN_PAIRS = 10

# 「1/8」「2027/01/08」「1月8日」「2027年1月8日」
DATE = re.compile(
    r'(?<!\d)(?:\d{4}\s*[/年]\s*)?(\d{1,2})\s*(?:/|月)\s*(\d{1,2})(?!\d)\s*日?')
TIME = re.compile(r'(\d{1,2})[:：](\d{2})')
VS = re.compile(r'^(.+?)\s*vs[.．]?\s*(.+)$', re.I)
# 沒有日期的分段標題，例如「【第19屆海峰盃職業圍棋賽 64強對陣】」
STAGE_HEAD = re.compile(r'^【.*?(\d+強)[^】]*對陣】$')
# 有日期、又不超過這個長度的行就當成日期標題。再長的多半是說明文字，
# 例如「…初賽將於2027年1月4日(一)11:00舉行，本屆參賽棋士共80名…」
HEAD_MAX = 40
NOT_GAME_DAY = re.compile(r'公告|報名|截止|抽籤(?:時間|日期|日|於)|(?:進行|舉行).{0,8}抽籤')


def get(url, tries=3):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            return urllib.request.urlopen(req, timeout=40).read().decode('utf-8', 'replace')
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(2)


def body_lines(url):
    h = get(url)
    m = re.search(r'(?is)<div class="editor">(.*?)</div>\s*</div>', h)
    seg = m.group(1) if m else h
    seg = re.sub(r'(?is)<(script|style)[^>]*>.*?</\1>', ' ', seg)
    seg = re.sub(r'(?i)<br\s*/?>', '\n', seg)
    seg = re.sub(r'(?i)</(p|li|div|tr)>', '\n', seg)
    t = html.unescape(re.sub(r'(?s)<[^>]+>', '', seg))
    return [re.sub(r'\s+', ' ', l).strip() for l in t.split('\n') if l.strip()]


# 業餘棋士在公告裡用阿拉伯數字寫段位（「賴宥丞7段」），職業棋士用國字（「林彥丞六段」）
AMATEUR = re.compile(
    r'(?:^|(?<=[、，,：:；;\s.。(（)）]))([\u4e00-\u9fff]{2,4})\s*[（(]?\s*(?:業餘)?\s*[1-9１-９]\s*段')


# 兩字姓名常為了對齊寫成「黃 偉」「黃　偉」，單獨一個字後面的空白要拿掉才認得出來
SPACED_NAME = re.compile(r'(?<![\u4e00-\u9fff])([\u4e00-\u9fff])[ \t\u00a0\u3000]+(?=[\u4e00-\u9fff])')


def close_name(text):
    return SPACED_NAME.sub(r'\1', text)


def find_amateurs(lines):
    """從公告正文找出業餘棋士的姓名（名單公告會列「業餘外卡3名：…」）。"""
    out = set()
    for line in lines:
        out.update(n for n in AMATEUR.findall(close_name(line)) if '業餘' not in n and '外卡' not in n)
    return out


def make_matcher(players_path, amateurs=()):
    names = sorted({p['name'] for p in json.load(
        io.open(players_path, encoding='utf-8'))['players']}, key=len, reverse=True)
    roster = set(names)
    extra = sorted(set(amateurs) - roster, key=len, reverse=True)

    def match(raw):
        """切出棋士姓名。條件式對手「(A vs B)勝者」回傳 None，表示待定。

        業餘棋士不在名錄裡，但對手要看得到名字，所以也認。
        與職業棋士同名的業餘棋士（張庭維就有兩位）要加註「（業餘）」，
        否則那盤棋會出現在同名職業棋士的個人賽程裡。
        """
        s = close_name(raw.strip())
        if s.startswith('(') or s.startswith('（'):
            return None
        s = re.sub(r'^[（(]|[）)]\s*勝者$', '', s)
        s = re.sub(r'^(?:業餘)?(?:外卡)?[：:\s]*', '', s)
        m = AMATEUR.match(s)
        if m and '業餘' not in m.group(1):
            return m.group(1) + ('（業餘）' if m.group(1) in roster else '')
        for n in names:
            if s.startswith(n):
                if re.match(r'\s*[（(]?\s*業餘', s[len(n):]):
                    return n + '（業餘）'
                return n
        for n in extra:
            if s.startswith(n):
                return n
        return None

    return match


def resolve_year(month, day, announced):
    """公告只寫月/日。以公告日期的年份為基準，跨年時往後推一年。"""
    y = announced.year
    try:
        d = datetime.date(y, month, day)
    except ValueError:
        return None
    # 公告在 12 月、對局在 1 月 → 下一年
    if (announced.month - month) > 6:
        d = datetime.date(y + 1, month, day)
    # 公告在 1 月、對局在 12 月 → 上一年（補賽或延後公告）
    elif (month - announced.month) > 6:
        d = datetime.date(y - 1, month, day)
    return d


def is_date_head(line, announced):
    """這一行是不是「以下對局在哪一天」的標題。

    不能只認「對陣」兩字，也不能規定要寫時間：公告是人打的，寫法每次不同。
    漏認一個標題，底下的對局就會沿用上一個日期——第19屆海峰盃的 64 強寫成
    「1/18(一) 11:00｜左半區」，32 盤因此全被標成初賽的 1/4
    （2026-12-29 使用者回報）。
    """
    d = DATE.search(line)
    if VS.match(line) or not d:
        return False
    if '對陣' in line:
        return True
    # 沒寫「對陣」的，要排除發布日期、抽籤時間、報名截止這些不是比賽日的行
    if len(line) > HEAD_MAX or NOT_GAME_DAY.search(line):
        return False
    day = resolve_year(int(d.group(1)), int(d.group(2)), announced)
    return bool(day and day > announced)


def parse_pairs(lines, announced, match):
    """從公告正文的每一行解析出對局。a、b 是兩邊的姓名，認不出來是 None。"""
    out = []
    cur_date, cur_time, cur_round, stage = None, '', '', ''
    for line in lines:
        sm = STAGE_HEAD.match(line)
        if sm:
            # 換了一段就不能沿用上一段的日期，等下一個日期標題再開始收
            stage, cur_date = sm.group(1), None
            continue

        if is_date_head(line, announced):
            d = DATE.search(line)
            cur_date = resolve_year(int(d.group(1)), int(d.group(2)), announced)
            tm = TIME.search(line)
            cur_time = ('%02d:%s' % (int(tm.group(1)), tm.group(2))) if tm else ''
            # 輪次：去掉日期、時間與標點後剩下的描述
            r = DATE.sub('', line)
            r = re.sub(r'\(?\d{1,2}[:：]\d{2}\)?', '', r)
            r = re.sub(r'[（(][^）)]*[）)]', '', r)
            r = re.sub(r'[【】]|開賽\s*$', '', r)
            cur_round = re.sub(r'[：:對陣\s]+$', '', r).strip('：: 　｜|')
            if stage and stage not in cur_round:
                cur_round = '%s(%s)' % (stage, cur_round) if cur_round else stage
            continue

        if not cur_date:
            continue
        vm = VS.match(line)
        if not vm:
            continue
        a, b = match(vm.group(1)), match(vm.group(2))
        if not a and not b:
            continue
        out.append({
            'date': cur_date.isoformat(),
            'time': cur_time,
            'round': cur_round,
            'players': [x for x in (a, b) if x],
            'pending_opponent': not (a and b),
            'a': a, 'b': b,
        })
    return out


def unwrap_feed(raw):
    """接受兩種來源格式。

    方案 A（靜態檔）直接就是規格的 JSON；方案 B（Firestore 公開文件）
    會把同一份 JSON 包在 fields.json.stringValue 這個字串欄位裡。
    兩種都收，上游換做法時這支程式不必動。
    """
    if isinstance(raw, dict):
        f = (raw.get('fields') or {}).get('json')
        if isinstance(f, dict) and 'stringValue' in f:
            return json.loads(f['stringValue'])
    return raw


def fetch_reschedules(url, key):
    """讀取協會後台登錄的改期紀錄。讀不到時回空字典，不中斷整個流程。"""
    if not url or not key:
        return {}
    try:
        req = urllib.request.Request(
            url.rstrip('/') + '/rest/v1/reschedules?select=pairing_id,new_date,new_time,orig_date,players',
            headers={'apikey': key, 'Authorization': 'Bearer ' + key, 'Accept': 'application/json'})
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read().decode('utf-8'))
        return {r['pairing_id']: r for r in rows if r.get('pairing_id') and r.get('new_date')}
    except Exception as e:
        print('改期紀錄讀取失敗，本次沿用原訂日期：%s' % e)
        return {}


def fetch_manual(url, key):
    """秘書處手動補登的對局。讀不到時回空清單，不中斷整個流程。"""
    if not url or not key:
        return []
    try:
        req = urllib.request.Request(
            url.rstrip('/') + '/rest/v1/manual_pairings'
            '?select=id,date,time,event,round,players,note&order=date',
            headers={'apikey': key, 'Authorization': 'Bearer ' + key,
                     'Accept': 'application/json'})
        return json.loads(urllib.request.urlopen(req, timeout=30).read().decode('utf-8'))
    except Exception as e:
        print('手動場次讀取失敗，本次略過：%s' % e)
        return []


def add_manual(rows, manual):
    """把手動補登的對局加進來。

    番棋的挑戰賽不經過抽籤，操作台也未必輸入，當事人反而看不到自己
    最重要的那一盤，所以留一個手動補登的入口。

    官方來源之後補上同一盤棋時要自動讓位：同一天、同樣兩位棋士就視為
    同一盤，手動那筆略過。否則棋士會看到同一場對局出現兩次。
    """
    have = set()
    for p in rows:
        names = frozenset(x for x in (p.get('players') or []) if x)
        if names:
            have.add((p.get('date'), names))

    # 只填一位的「對手未定」場次要讓位給真正的對戰組合：官方公布之後
    # 同一天同一人會同時出現「對手尚未產生」和真正的那一盤，看起來像兩場。
    have_one = set()
    for p in rows:
        for x in (p.get('players') or []):
            if x:
                have_one.add((p.get('date'), x))

    added = skipped = 0
    for m in manual:
        names = frozenset(x for x in (m.get('players') or []) if x)
        date = str(m.get('date') or '')
        if not date or not names:
            continue
        if len(names) == 1 and (date, next(iter(names))) in have_one:
            skipped += 1
            continue
        if (date, names) in have:
            skipped += 1
            continue
        have.add((date, names))
        # 編號給改期功能用：reschedule.html 會跳過沒有編號的場次，
        # 沒有這一行，手動補登的對局就改不了期。用資料庫主鍵，
        # 改期紀錄才不會因為重新抓取而對不上。
        rows.append({
            'id': ('manual:%s' % m['id']) if m.get('id') is not None else '',
            'date': date,
            'time': m.get('time') or '',
            'event': m.get('event') or '',
            'round': m.get('round') or '',
            'players': sorted(names),
            'pending_opponent': len(names) < 2,
            'status': 'drawn',
            'candidates': [],
            'winner': None,
            'source': 'manual',
        })
        added += 1
    if added or skipped:
        print('手動補登場次：加入 %d 筆，官方已有而略過 %d 筆' % (added, skipped))
    return rows


def find_warnings(rows):
    """找出同一盤棋可能被當成兩筆的情形，供後台檢視。

    同樣兩位棋士、同樣的輪次，卻一筆來自公告、一筆來自操作台，日期還不一樣——
    多半是操作台把日期改了而公告沒重發，或是改期沒有登錄。
    這種情況程式無法自動判斷哪個才對（真的可能同一組人下兩次），
    所以不自動刪，只列出來讓秘書處看一眼。

    同一個來源內部的重複不算：那是同一輪的不同空格，本來就該各自存在。
    """
    def norm(s):
        return re.sub(r'\s+', '', str(s or ''))

    groups = {}
    for r in rows:
        names = [x for x in (r.get('players') or []) if x]
        if len(names) < 2:
            continue
        key = (tuple(sorted(names)), norm(r.get('round')))
        groups.setdefault(key, []).append(r)

    out = []
    for (names, _round), items in groups.items():
        dates = {r.get('date') for r in items}
        sources = {r.get('source') for r in items}
        if len(dates) > 1 and len(sources) > 1:
            out.append({
                'players': list(names),
                'round': items[0].get('round', ''),
                'rows': sorted(
                    ({'date': r.get('date', ''), 'time': r.get('time', ''),
                      'event': r.get('event', ''), 'source': r.get('source', '')}
                     for r in items),
                    key=lambda x: x['date']),
            })
    out.sort(key=lambda w: w['rows'][0]['date'])
    return out


def apply_reschedules(feed, over):
    """把改期套到操作台的資料上，並回報要從公告那邊剔除的舊日期對局。

    操作台給的是原訂日期、而且它不提供改期。若只改操作台這邊，公告裡
    原訂日期的同一盤棋還在，同一場對局就會在新舊兩個日期各出現一次。
    """
    suppress = set()
    n = 0
    for p in feed:
        o = over.get(p.get('id'))
        if not o:
            continue
        names = [x for x in (p.get('players') or []) if x]
        orig = str(o.get('orig_date') or p.get('date') or '')
        suppress.add((orig, frozenset(names)))
        # 留下原訂日期：棋士手機裡記的是舊日期，只換成新的會讓人
        # 以為自己記錯或系統出錯，要看得到「本來是哪天」才安心。
        if orig and orig != str(o['new_date']):
            p['rescheduled_from'] = orig
        p['date'] = str(o['new_date'])
        if o.get('new_time'):
            p['time'] = o['new_time']
        n += 1
    if n:
        print('已套用 %d 筆改期' % n)
    return feed, suppress


def apply_rest(rows, over, already):
    """公告與手動補登的對局，補套用改期。

    apply_reschedules 只處理操作台那一份，而且在合併與補登之前就跑完了，
    公告與手動的場次因此從來沒被套用過。它們現在都有對局編號、在改期頁
    上也登記得成功，但產生賽程檔時沒人去套用，棋士看到的還是舊日期——
    登記成功卻靜悄悄沒生效，比完全看不到更難發現。
    """
    n = 0
    for p in rows:
        pid = p.get('id')
        if not pid or pid in already:
            continue
        o = over.get(pid)
        if not o:
            continue
        orig = str(o.get('orig_date') or p.get('date') or '')
        if orig and orig != str(o['new_date']):
            p['rescheduled_from'] = orig
        p['date'] = str(o['new_date'])
        if o.get('new_time'):
            p['time'] = o['new_time']
        n += 1
    if n:
        print('已套用 %d 筆改期（公告與手動補登）' % n)
    return rows


def merge(announced, feed, suppress=None):
    """合併兩個來源。以（日期, 棋士）為鍵比對對手；衝突者剔除並回報。

    只在兩邊都有同一位棋士同一天的對局時才算衝突——
    某一邊沒有資料是常態（公告沒貼、或操作台尚未輸入），不是錯誤。
    """
    def norm(p, source):
        return {
            # 操作台給的固定對局編號。規格沒有，但同一盤棋從對手未定到標出勝負
            # 都不會變，是日後做「改期」唯一可靠的指定方式，所以保留。
            'id': p.get('id', ''),
            'date': p.get('date', ''),
            'time': p.get('time', '') or '',
            'event': p.get('event', ''),
            'round': p.get('round', ''),
            'players': [x for x in (p.get('players') or []) if x],
            'pending_opponent': len([x for x in (p.get('players') or []) if x]) < 2,
            # 日期已排定但對手要看前一輪結果的場次，操作台標成 scheduled。
            # 公告來源沒有這個欄位，視同 drawn。
            'status': p.get('status') or 'drawn',
            # candidates：這個空格可能會來下的人，操作台依晉級路線推出來的。
            # 有了它才知道這筆預排場次該顯示給誰看——players 是空的。
            'candidates': [x for x in (p.get('candidates') or []) if x],
            'winner': p.get('winner') or None,
            'source': source,
        }

    def norm2(p, source):
        r = norm(p, source)
        # norm 會重建整個欄位集合，沒有明確帶過來的欄位都會消失。
        # apply_reschedules 標上的原訂日期就是這樣被丟掉的，
        # 害操作台來的改期在畫面上標不出來。
        if p.get('rescheduled_from'):
            r['rescheduled_from'] = p['rescheduled_from']
        return r

    # 輪空沒有要下的棋，列進去會變成假的出席通知
    feed_rows = [norm2(p, 'schedule-app') for p in feed
                 if p.get('date') and '輪空' not in (p.get('round') or '')]
    # 已改期的對局，公告上那筆是舊日期，要剔除，否則同一場會出現兩次
    sup = suppress or set()
    ann_rows = [dict(p, source='announcement') for p in announced
                if (p.get('date', ''), frozenset(x for x in p['players'] if x)) not in sup]
    dropped = len(announced) - len(ann_rows)
    if dropped:
        print('因改期而剔除公告中的舊日期對局：%d 組' % dropped)

    # 索引：(日期, 棋士) → 對手
    def index(rows):
        ix = {}
        for r in rows:
            for i, n in enumerate(r['players']):
                opp = r['players'][1 - i] if len(r['players']) > 1 else None
                ix.setdefault((r['date'], n), []).append((opp, r))
        return ix

    ia, ifd = index(ann_rows), index(feed_rows)
    conflicts, bad_keys = [], set()

    for key in set(ia) & set(ifd):
        opps_a = {o for o, _ in ia[key] if o}
        opps_f = {o for o, _ in ifd[key] if o}
        # 只有兩邊互相不包含才算矛盾。
        # 同一天上下午兩局時，公告可能只貼了其中一局，
        # 若用「集合不相等」判斷，會把這種涵蓋範圍不同誤判成衝突。
        if opps_a and opps_f and not (opps_a <= opps_f or opps_f <= opps_a):
            conflicts.append({
                'date': key[0], 'player': key[1],
                'announced': '、'.join(sorted(opps_a)),
                'feed': '、'.join(sorted(opps_f)),
            })
            bad_keys.add(key)

    def clean(rows):
        out = []
        for r in rows:
            if any((r['date'], n) in bad_keys for n in r['players']):
                continue
            out.append(r)
        return out

    # 操作台為上游，同一組對局以它為準；公告補足它沒有的
    def pair_key(r):
        return (r['date'], r['time'], tuple(sorted(r['players'])))

    # 跨來源比對時不能把時間算進去：公告常常只寫日期不寫開賽時間，
    # 操作台則一定有，同一盤棋因此被當成兩筆，棋士會看到自己同一天
    # 要跟同一個人下兩場（2026-11-02 使用者回報第20屆棋王賽複賽勝部1回）。
    # 同一天同兩人真的下兩盤（番棋兩日制）時，操作台兩筆都在，不受影響。
    def day_key(r):
        return (r['date'], tuple(sorted(r['players'])))

    merged, seen_id, seen_pair = [], set(), set()

    # 操作台：用它自己的對局編號去重。
    # 不能用（日期, 時間, 棋士）——預排場次的 players 是空的，
    # 同一天同一輪的好幾筆鍵會完全相同，會被壓成一筆，等於少掉半場比賽。
    for r in clean(feed_rows):
        k = r['id'] or pair_key(r)
        if k in seen_id:
            continue
        seen_id.add(k)
        # 只有雙方都確定的才拿來擋公告，否則空的 players 會把
        # 公告裡「對手未定」那類也一起擋掉
        if len(r['players']) >= 2:
            seen_pair.add(day_key(r))
        merged.append(r)

    # 公告沒有天然的對局編號，但改期功能要靠編號指定是哪一盤，
    # 沒有就整筆被 reschedule.html 跳過，根本改不了期。所以自己湊一組。
    #
    # 刻意不含日期與時間：改期改的就是那兩項，含進去編號會跟著變，
    # 之前登記的改期紀錄就對不上了。賽事＋輪次＋兩位棋士實務上
    # 足以識別一盤棋（2026-12 全部 136 筆公告對局，零碰撞）。
    def ann_id(r):
        raw = '\x1f'.join((r.get('event', ''), r.get('round', ''),
                           '/'.join(sorted(r['players']))))
        return 'ann:' + hashlib.sha1(raw.encode('utf-8')).hexdigest()[:12]

    # 公告：操作台已經有的就不重複收
    seen_ann = set()
    for r in clean(ann_rows):
        k = day_key(r)
        if k in seen_pair:
            continue
        seen_pair.add(k)
        aid = ann_id(r)
        if aid in seen_ann:
            # 兩筆湊出同一個編號時寧可不給。給錯比沒有更糟——
            # 改期會套用到另一盤棋上，而且不會有人發現。
            print('公告對局編號重複，這筆不給編號（改不了期）：%s %s %s'
                  % (r.get('date', ''), r.get('event', ''),
                     '、'.join(r['players'])))
            r['id'] = ''
        else:
            seen_ann.add(aid)
            r['id'] = aid
        merged.append(r)

    merged.sort(key=lambda p: (p['date'], p['time']))
    return merged, conflicts


def main():
    site = sys.argv[1] if len(sys.argv) > 1 else 'site'
    news_path = os.path.join(site, 'assets', 'data', 'news.json')
    players_path = os.path.join(site, 'assets', 'data', 'players.json')
    for p in (news_path, players_path):
        if not os.path.exists(p):
            sys.exit('中止：找不到 %s，請先執行其他抓取程式。' % p)

    news = json.load(io.open(news_path, encoding='utf-8'))
    items = news.get('items') or news.get('news') or []

    # 抽籤公告就在已抓取的最新消息裡，不必另外搜尋原站
    sources = [n for n in items if '抽籤' in (n.get('title') or '') and n.get('url')]
    print('最新消息中的抽籤公告：%d 則' % len(sources))
    if not sources:
        sys.exit('中止：news.json 裡找不到抽籤公告，無法產生對戰資料。')

    # 先把每則公告讀完再解析：業餘外卡的名單常寫在另一則公告裡
    bodies = [body_lines(n['url']) for n in sources]
    amateurs = set().union(*(find_amateurs(b) for b in bodies))
    if amateurs:
        print('公告中的業餘棋士：%s' % '、'.join(sorted(amateurs)))
    match = make_matcher(players_path, amateurs)

    seen, pairs = set(), []

    for n, lines in zip(sources, bodies):
        announced = None
        try:
            announced = datetime.date.fromisoformat((n.get('date') or '')[:10])
        except Exception:
            announced = datetime.date.today()

        found = 0
        for p in parse_pairs(lines, announced, match):
            key = (p['date'], p['time'], p.pop('a') or '', p.pop('b') or '')
            if key in seen:
                continue
            seen.add(key)
            p['event'] = n.get('title', '')
            p['source'] = n['url']
            pairs.append(p)
            found += 1
        print('  %-52s %d 組' % ((n.get('title') or '')[:52], found))

    # ---- 第二來源（選配）----
    feed_url = os.environ.get('PAIRINGS_FEED', '').strip()
    conflicts = []
    # 改期資料提前讀：公告與手動補登的場次也要套用，留到最後補一輪。
    # 讀不到時回空字典，不會中斷流程。
    over = fetch_reschedules(os.environ.get('SUPABASE_URL', ''),
                             os.environ.get('SUPABASE_ANON_KEY', ''))
    applied = set()
    if feed_url:
        try:
            feed = unwrap_feed(json.loads(get(feed_url)))
            rows = feed.get('pairings') or []
            rows, suppress = apply_reschedules(rows, over)
            applied = {p.get('id') for p in rows if p.get('id') in over}
            pairs, conflicts = merge(pairs, rows, suppress)
            print('\n已與賽程操作台比對：合併後 %d 組，不一致 %d 組'
                  % (len(pairs), len(conflicts)))
            for c in conflicts[:10]:
                print('  ⚠ %s %s：公告「%s」／操作台「%s」'
                      % (c['date'], c['player'], c['announced'], c['feed']))
        except Exception as e:
            # 第二來源壞掉不該讓整份資料消失，退回只用公告
            print('\n第二來源讀取失敗，僅使用公告資料：%s' % e)

    if len(pairs) < MIN_PAIRS:
        sys.exit('中止：只解析到 %d 組對局（門檻 %d）。原站格式可能已改，既有資料未被覆蓋。'
                 % (len(pairs), MIN_PAIRS))

    # 手動補登的場次最後再加：官方兩個來源都合併完了，才知道哪幾盤已經有了
    pairs = add_manual(pairs, fetch_manual(os.environ.get('SUPABASE_URL', ''),
                                           os.environ.get('SUPABASE_ANON_KEY', '')))

    # 公告與手動補登的改期，到這裡才補套用
    pairs = apply_rest(pairs, over, applied)

    pairs.sort(key=lambda p: (p['date'], p['time']))
    out = {
        '_說明': '各輪對戰組合，抓自海峰的抽籤結果公告，供職業棋士專區顯示個人賽程。'
                 'players 只列得以辨識的棋士；pending_opponent 為 true 表示對手尚未產生。',
        'schema_version': 1,
        'source': '海峰棋院 抽籤結果公告',
        'count': len(pairs),
        'pairings': pairs,
        # conflicts：同一位棋士同一天，兩個來源寫的對手不一樣
        'conflicts': conflicts,
        # warnings：同一盤棋可能被排在兩個不同日期（公告與操作台對不起來）
        'warnings': find_warnings(pairs),
    }
    dest = os.path.join(site, 'assets', 'data', 'pairings.json')
    with io.open(dest, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write('\n')

    today = datetime.date.today().isoformat()
    future = [p for p in pairs if p['date'] >= today]
    print('\n完成：%d 組對局 → %s（其中 %d 組在今天之後）' % (len(pairs), dest, len(future)))


if __name__ == '__main__':
    # 只在直接執行時換 stdout。被匯入時若也換，會關掉呼叫端的輸出
    # （與 render_content.py 同一個坑）。
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
    main()
