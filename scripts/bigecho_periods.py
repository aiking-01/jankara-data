"""ビッグエコーの元データの、前回と今回の表の比べ（validate_data.py が使う。通信もファイルの読み書きもしない）。

公式の店ページには「【12/14～12/20】昼【30分料金】」のような日付つきの表が並び、終わった期間の表は公式がいつか落とす。前回の記録
（隔離した店では「最後に検査を通った記録」）には終わった表が残っているので、表の数をそのまま 60% と比べると、正しい取得が
「大量欠落」になる。そこで、今回取った日（今回の記録の checked_at）でまだ終わっていない表どうしを比べる（cotedazur_periods.py と同じ考え方）。

表の日付（Table）:
- 日付の読み方（date_lists・dates_of）と年の決め方（base_day）は scripts/v3/bigecho.mjs の日付つきの表と同じ答えになる
  （tests/test_bigecho_periods.py が突き合わせる）。変換は 30 分料金の表だけを読むが、ここではフリータイム・パックの表も同じ読み方で見る。
- 見る欄は、見出し・時間帯・題・列見出しと、注記のうち「12/1～12/25は上記料金となります」のようにその表の期間を言う文。
  「12/29～1/3は特別料金となります」のような告知の文、除く日、「12/21～」のような終わりの無い期間は、表の終わりとして使わない。
- 終わったとみなすのは、全部の欄の日付を読めて、その最後の日が取った日より前のときだけ。日付を読めない表（公式の打ち間違い
  「12//7～12/13」など）・日付のある列と無い列が混ざる表は、終わったとみなさない。取った日が分からない記録も同じ。

欠けているとみなすもの（compare）:
- 終わっていない表の数が、前回の終わっていない表の 60% を下回る。
- 新しい表が 1 つも無く、日付の無い表だけ、または終わっていない日付つきの表だけが 60% を下回る（元が 3 つ以上のとき）。
- 表の数（終わった表も数える）が 60% を下回ったときは、終わった表が落ちただけだと確かめられなければ欠け。取った日とその後の
  前回の表のある日ごとに、その日の表の数が 60% 以上あること。前回の表がほとんど終わっていて新しい表が載っているときは、
  1 日あたりの表の数が、前回のいちばん多い日の 60% 以上あること。終わった表だけのページは、載っている最後の期間の日の表の数が 60% 以上あること。
  新しい表かどうかは、見出し・時間帯・題・列見出しと、その表の期間を言う注記の文で決める（注記の日付だけを書き替える店があるため）。
- 表が 1 つも無い（前回の表が全部終わっていても同じ。外しても金額が出ないのは変わらず、通すと、比べる記録が空になって次の壊れた取得が通る）。
見分けられないもの: 期間が替わって前回の表がほとんど終わった店では、新しいページに表がいくつあるはずかは分からない。1 日あたりの数が前回の
60% 以上なら、一部しか読めていない取得も通る（通常の表に戻ったページの先頭の半分など。公式が本当に 8 → 4 に減らした店もある）。
表の数が大きく減っていない店で、公式が通常の表を期間ごとの表に組み直したもの（表の数は増え、1 日あたりの数は減る）は欠けとしない。

表を減らした理由がページに書いてある店（料金欄の見出しに文がある。表が 1 つも無い店は、お知らせの年末年始などの料金の告知でもよい）を
通すかどうかは validate_data.py が決める。一部の表だけが無く、お知らせにだけ告知がある取得は、ページの一部しか読めていない取得と
見分けられないので、ここで比べる。
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache

JST = timezone(timedelta(hours=9))
KEEP = 0.6  # 表の数がこの割合を下回ったら「大量欠落」

# ---- 日付の読み方（scripts/v3/bigecho.mjs の dateLists・datesOfListsWhy（lenient でないほう）・datedSectionBase と同じ） ----

_PAREN = r"(?:\(([月火水木金土日祝・]{1,5})\))?"
_MONTH_DAY = r"(?:(20[0-9]{2})年)?([0-9]{1,2})月([0-9]{1,2})日|(?:(20[0-9]{2})/)?([0-9]{1,2})/([0-9]{1,2})"
_NEXT = r"(?=$|[\s・,、~〜\-ー)\]】」(【]|迄|まで|から)"
_NOT_NUMBER = r"(?:(?<=[0-9]:[0-9][0-9]:)|(?<![0-9])(?<![0-9][/.:]))"  # 数・時刻の続きでない所
_FREE = re.compile(rf"{_NOT_NUMBER}[0-9]")
_START = re.compile(rf"{_NOT_NUMBER}(?:{_MONTH_DAY}){_PAREN}{_NEXT}")
_ONLY = re.compile(rf"{_NOT_NUMBER}([0-9]{{1,2}})日?{_PAREN}{_NEXT}")
_RANGE = re.compile(r"\s?(?:[~〜\-ー]|から)\s?")
_MARK = re.compile(r"\s?[・,、]\s?")
_SPACE = re.compile(r"\s")
_UNTIL = re.compile(r"\s?(?:迄|まで)")
_BROKEN = re.compile(r"\0\s?[~〜\-ー]|[~〜\-ー]\s?\0")
_MONTH_DAYS = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
_WRAP_DAYS = 7
_FIRST_BACK, _FIRST_AHEAD, _SPAN_MAX = 60, 90, 120
_WEEK = "月火水木金土日"


def _flat(text) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", text if isinstance(text, str) else "")).strip()


def _date_list_at(text: str, pos: int):
    """text の pos から日付の並びを 1 つ読む。(項目 [((年, 月, 日, 曜日), 終わりか None)], 次の位置, 迄, 読み切れない項目がある) か None"""
    items, month, last, bad = [], None, None, False

    def month_day(m):
        y, mo, d = (m[1], m[2], m[3]) if m[2] else (m[4], m[5], m[6])
        return (int(y) if y else None, int(mo), int(d), m[7])

    def day_only(m):
        nonlocal bad
        day, at = int(m[1]), month
        if last is not None and day < last:  # 「12/28~31・1~3」のように日が戻れば翌月
            if not 1 <= month <= 12 or _MONTH_DAYS[month - 1] - last + day > _WRAP_DAYS:
                bad = True
            at = month % 12 + 1
        return (None, at, day, m[2])

    while True:
        found = _START.match(text, pos)
        if found:
            a = month_day(found)
        else:
            found = _ONLY.match(text, pos) if items else None
            if not found:
                return None
            a = day_only(found)
        pos, month, last, b = found.end(), a[1], a[2], None
        sep = _RANGE.match(text, pos)
        if sep:
            found = _START.match(text, sep.end())
            b = month_day(found) if found else None
            if not found:
                found = _ONLY.match(text, sep.end())
                b = day_only(found) if found else None
            if b:
                pos, month, last = found.end(), b[1], b[2]
        items.append((a, b))
        mark = _MARK.match(text, pos)
        if mark and (_START.match(text, mark.end()) or _ONLY.match(text, mark.end())):
            pos = mark.end()
            continue
        space = _SPACE.match(text, pos)
        if space and _START.match(text, space.end()):
            pos = space.end()
            continue
        break
    until = _UNTIL.match(text, pos)
    return items, (until.end() if until else pos), bool(until), bad


def date_lists(text) -> dict:
    """文の中の日付の並び。lists: [(項目, 読み切れない項目がある)]、rest: 並びを \\0 に置いた文、until: 1 日だけの日付に「迄」が
    続く並びがある、broken: 範囲を読み切れていない"""
    s = _flat(text)
    lists, rest, until, i = [], [], False, 0
    while i < len(s):
        found = _date_list_at(s, i) if _FREE.match(s, i) else None
        if found:
            items, i, ends, bad = found
            lists.append((items, bad))
            until = until or (ends and items[-1][1] is None)
            rest.append("\0")
            continue
        rest.append(s[i])
        i += 1
    rest = "".join(rest)
    return {"lists": lists, "rest": rest, "until": until, "broken": bool(_BROKEN.search(rest))}


def _day(year: int, month: int, day: int) -> date | None:
    try:
        return date(year, month, day)
    except ValueError:
        return None


@lru_cache(maxsize=None)
def holidays(year: int) -> frozenset:
    """祝日（common.mjs の nationalHolidays と同じ決まり）。「(祝)」と書いた日の照合に使う"""
    def monday(month, nth):
        first = date(year, month, 1)
        return first + timedelta(days=(7 - first.weekday()) % 7 + 7 * (nth - 1))

    def equinox(month, start):
        return date(year, month, int(start + 0.242194 * (year - 1980)) - (year - 1980) // 4)

    base = {date(year, m, d) for m, d in ((1, 1), (2, 11), (2, 23), (4, 29), (5, 3), (5, 4), (5, 5), (8, 11), (11, 3), (11, 23))}
    base |= {monday(1, 2), monday(7, 3), monday(9, 3), monday(10, 2), equinox(3, 20.8431), equinox(9, 23.2488)}
    found = set(base)
    for day in base:
        if day.weekday() == 6:  # 振替休日
            while day in base:
                day += timedelta(days=1)
            found.add(day)
    for day in base:  # 祝日に挟まれた平日
        middle = day + timedelta(days=1)
        if middle + timedelta(days=1) in base and middle not in found and middle.weekday() != 6:
            found.add(middle)
    return frozenset(found)


def _place(item, after: date | None, ref: date) -> date | None:
    """月日を after より後の日（並びの最初なら ref の 60 日前〜90 日後にちょうど 1 回入る年）に置く"""
    year, month, day, _ = item
    low, high = ref - timedelta(days=_FIRST_BACK), ref + timedelta(days=_FIRST_AHEAD)
    if year:
        found = _day(year, month, day)
        return found if found and (low <= found <= high if after is None else found > after) else None
    if after is None:
        fits = [found for y in (ref.year - 1, ref.year, ref.year + 1) if (found := _day(y, month, day)) and low <= found <= high]
        return fits[0] if len(fits) == 1 else None
    return next((found for y in (after.year, after.year + 1) if (found := _day(y, month, day)) and found > after), None)


def _weekday_fits(day: date, marks: str | None) -> bool:
    return not marks or any(day in holidays(day.year) if mark == "祝" else _WEEK[day.weekday()] == mark
                            for mark in marks.replace("・", ""))


def dates_of(lists, ref: date) -> frozenset | None:
    """日付の並びの日の集合。1 つでも読めなければ None"""
    days = set()
    for items, bad in lists:
        if bad:
            return None
        cursor = first = None
        for a, b in items:
            start = _place(a, cursor, ref)
            stop = start and (_place(b, start - timedelta(days=1), ref) if b else start)
            if not stop or not _weekday_fits(start, a[3]) or (b and not _weekday_fits(stop, b[3])):
                return None
            first, cursor = first or start, stop
            if (stop - first).days > _SPAN_MAX:
                return None
            days.update(start + timedelta(days=n) for n in range((stop - start).days + 1))
    return frozenset(days)


def section_key(section: dict) -> str:
    """表の鍵（update_chain_prices.py の section_key・bigecho.mjs の datedSectionKey と同じ値。取得の部品を読み込まずに使う）"""
    def text(value):
        return value if isinstance(value, str) else None

    header, rows = section.get("header"), section.get("rows")
    payload = [text(section.get("heading")), text(section.get("time")), text(section.get("title")),
               [text(value) for value in header] if isinstance(header, list) else [],
               [[text(cell) for cell in row] if isinstance(row, list) else [] for row in rows] if isinstance(rows, list) else []]
    return hashlib.sha256(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()[:16]


def _clock(value) -> int | None:
    return value if type(value) is int and value > 0 else None


def fetched(record: dict) -> date | None:
    """記録を取った日（日本時間）"""
    try:
        at = _clock(record.get("checked_at"))
        return datetime.fromtimestamp(at, timezone.utc).astimezone(JST).date() if at else None
    except (ValueError, OverflowError, OSError):
        return None


def base_day(record: dict, section: dict) -> date | None:
    """表の日付の年を決める日。その表を最初に見た日（dated_since）、無ければ表の内容が変わった日（content_at）、無ければ取った日"""
    checked = _clock(record.get("checked_at"))
    if not checked:
        return None
    since = record.get("dated_since")
    for at in (_clock(since.get(section_key(section))) if isinstance(since, dict) else None, _clock(record.get("content_at"))):
        if at and at <= checked:
            return fetched({"checked_at": at})
    return fetched(record)


# ---- 表の日付 ----

# 見出し・時間帯・題・列見出しの日付が、その表の期間を言っていない文（「月～金(12/29～1/3除く)」「※12/1～1/3は料金が変更となります」）
_NOT_PERIOD = re.compile(r"除|以外|含|変更|異な|となり|なります|につき|問い?合|実施|以降|以後|開始|予定|\0\s?(?:から|より|は)")
_DATE_LEFT = re.compile(r"[0-9]\s*[/月]\s*[0-9]|[0-9]日|[0-9]/")
# 注記・題で、その表の期間を言う文（「12/1～12/25は上記料金となります」「上記料金は【1月3日までの料金】」「12/1～12/25の料金となります」）
_SENTENCE = re.compile(r"[。※★☆■◆●○]")
_SELF = re.compile(r"(?:上記|こちら|表示)[^\0]{0,12}\0(?:の期間)?\s?の?(?:特別)?料金|\0\s?は、?\s?上記の?(?:特別)?料金"
                   r"|^(?:[\s、,・/]*\0)+\s?の(?:特別)?料金(?:です|となります|になります)")
# 日付のすぐ後の字（「12/25は」「12/25の」「12/25★」「12/25特別料金」）。変換の読み方は区切りの無い日付を読まないので、間をあけて渡す
_GLUED = re.compile(r"((?<![0-9/.:])(?:[0-9]{1,2}月[0-9]{1,2}日|[0-9]{1,2}/[0-9]{1,2}|[0-9]{1,2}日)(?:\([月火水木金土日祝・]+\))?)(?=[はの★特])")


def _read(text) -> dict:
    return date_lists(_GLUED.sub(r"\1 ", _flat(text)))


class Table:
    """1 つの表の日付。days は書いてある日（None は、日付が無い・読めない・終わりが分からない表）、until は「〜まで」の最後の日"""

    def __init__(self, section, record: dict):
        self.days, self.until = None, None
        section = section if isinstance(section, dict) else {}
        header = section.get("header") if isinstance(section.get("header"), list) else []
        ref = base_day(record, section)
        if ref is None:
            return
        days, untils, plain = set(), [], 0
        for name, texts in (("label", [section.get("heading"), section.get("time"), section.get("title")]), ("column", header[1:]),
                            ("note", self._note(section.get("note")))):
            for text in texts:
                read = _read(text)
                if not read["lists"]:
                    if _DATE_LEFT.search(read["rest"]):
                        return
                    plain += name == "column"
                    continue
                found = dates_of(read["lists"], ref)
                if found is None or read["broken"] or _DATE_LEFT.search(read["rest"]) or (
                        _NOT_PERIOD.search(read["rest"]) and not _SELF.search(read["rest"])):
                    return
                if name != "column":
                    plain = -99  # 表全体の日付があれば、日付の無い列もその日付
                if read["until"]:
                    untils.append(max(found))
                else:
                    days |= found
        if plain > 0 or not (days or untils):
            return
        self.days, self.until = frozenset(days), max(untils, default=None)

    @staticmethod
    def _note(note) -> list[str]:
        """その表の期間を言う文。上の表の話なのに日付を読めない文も返す（表の終わりを決めないように）"""
        found = []
        for part in _SENTENCE.split(_flat(note)):
            rest = _read(part)["rest"]
            if _SELF.search(rest) or (_DATE_LEFT.search(rest) and re.search("上記|こちら|表示", part)):
                found.append(part)
        return found

    @property
    def last(self) -> date | None:
        return None if self.days is None else max([*self.days, *([self.until] if self.until else [])])

    def covers(self, day: date) -> bool:
        if self.days is None or day in self.days:
            return True
        # 「12/26～1/3」の見出しに「1月3日まで」の注記もある表は、期間の始まりより前の日の表ではない（数えると 1 日あたりの表が倍になる）
        return self.until is not None and day <= self.until and (not self.days or day >= min(self.days))

    def ended(self, today: date | None) -> bool:
        return today is not None and self.last is not None and self.last < today


def tables(record: dict) -> list[Table]:
    sections = record.get("sections")
    return [Table(section, record) for section in (sections if isinstance(sections, list) else [])]


# ---- 前回と今回の比べ ----

# お知らせ（notice）の、料金が変わる時期の告知（「11/27～1/3は年末特別料金」）。表を全部外した店の説明に使う
_ANNOUNCE = re.compile(r"年末年始|(?:料金|価格).*(?:特別|年末|年始|変更|改定|異な|繁忙)|(?:特別|年末|年始|変更|改定|異な|繁忙).*(?:料金|価格)")
_AHEAD = 60  # 新しく載った表の期間を探す幅（日）
_FEW = 3  # 日付の無い表がこれより少ない店では、期間中に公式が外すことがある


def _label(section) -> str:
    section = section if isinstance(section, dict) else {}
    header = section.get("header") if isinstance(section.get("header"), list) else []
    # 期間を注記だけで言う表は、公式が注記の日付だけを書き替える。見出しが同じでも新しい期間の表として数える
    return "|".join([*(_flat(text) for text in [section.get("heading"), section.get("time"), section.get("title"), *header]),
                     *Table._note(section.get("note"))])


def announced(record: dict) -> bool:
    """料金欄の見出しに文がある、またはお知らせに料金が変わる時期の告知がある"""
    notice = record.get("notice")
    return bool(record.get("price_notes")) or any(_ANNOUNCE.search(line) for line in _flat_lines(notice))


def _flat_lines(text) -> list[str]:
    return [_flat(line) for line in text.split("\n")] if isinstance(text, str) else []


def compare(record: dict, old: dict) -> str | None:
    """今回の記録 record の表が、前回の（または隔離した）記録 old より大きく欠けていれば、その説明。無ければ None"""
    before, after = tables(old), tables(record)
    today = fetched(record)
    alive = [table for table in before if not table.ended(today)]
    fresh = [table for table in after if not table.ended(today)]
    known = {_label(section) for section in old.get("sections") or []}
    added = [table for section, table in zip(record.get("sections") or [], after) if _label(section) not in known]
    if before and not after:
        return f"表が 1 つも無い（{len(before)} → 0）"  # 理由の書いてある取得は validate_data.py が先に通す
    fewer = len(after) < len(before) * KEEP
    if (fewer or not added) and len(fresh) < len(alive) * KEEP:
        return f"終わっていない表 {len(alive)} → {len(fresh)}"
    if len(after) < len(before) and not added:  # 片方の種類の表だけが欠けた。新しい表が代わりに載っていれば、公式の組み直し
        for word, undated in (("日付の無い表", True), ("終わっていない日付つきの表", False)):
            was, now = (sum((table.days is None) == undated for table in side) for side in (alive, fresh))
            if was >= _FEW and now < was * KEEP:
                return f"{word} {was} → {now}"
    if not fewer or today is None:
        return None
    # 表の数は大きく減った。終わった表が落ちただけだと確かめられるときだけ通す
    dated = {day for table in before if table.days is not None for day in [*table.days, table.last]}
    for day in sorted({today} | {day for day in dated if day >= today}):
        was, now = (sum(table.covers(day) for table in side) for side in (alive, fresh))
        if now < was * KEEP:
            return f"{day:%Y-%m-%d} の表 {was} → {now}"
    # 終わった表だけのページ（公式がまだ替えていない）は、載っている最後の期間の日で比べる
    shown = max((table.last for table in after if table.last), default=None)
    if not fresh and shown:
        was, now = (sum(table.covers(shown) for table in side) for side in (before, after))
        if now < was * KEEP:
            return f"{shown:%Y-%m-%d} の表 {was} → {now}"
    # 比べる表がほとんど残っていないのに新しい期間の表が載っているときは、前回のいちばん多い日の表の数を相手にする。
    # いちばん少ない日だと、1 つだけ期間の長い表がある店で 1 になり、一部しか読めていない取得が通る
    if len(alive) < _FEW and dated and any(not table.ended(today) for table in added):
        usual = max(sum(table.covers(day) for table in before) for day in dated)
        most = max(sum(table.covers(today + timedelta(days=n)) for table in fresh) for n in range(_AHEAD))
        if most < usual * KEEP:
            return f"新しく載った期間の表が少ない（1 日あたり {usual} → {most}）"
    return None
