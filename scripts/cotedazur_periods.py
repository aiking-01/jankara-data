"""コート・ダジュールの元データの、前回と今回の比べ（validate_data.py が使う。通信もファイルの読み書きもしない）。

公式の料金 JSON（price_plan）は「日付ごとの料金カレンダー」で、終わった期間は公式がいつか落とす。前回の記録（隔離した店では
「最後に検査を通った記録」）には終わった期間が残っているので、全部の金額の数を比べると、正しい取得が「大量に欠落」になる
（2026-12-13〜21 に延べ 17 店が外れた）。並びの番号で金額を比べるのも、先頭の期間が落ちると別の期間どうしになる。
そこで、今回取った時点（今回の記録の checked_at）でまだ終わっていない期間だけを、公式の期間の日付で突き合わせる。

期間の日付:
- 始まりと終わりは、期間の名前（label_name。「12月26日～1月3日」）から読む。読み方は scripts/v3/cotedazur.mjs の parseLabel と同じ
  （tests/test_cotedazur_periods.py が答えを比べる）。start_date_time は全部の期間で同じ値（2026-10-01 10:00）で、始まりを表さない。
- 「終わった」は、名前の最後の日が過ぎていて、end_date_time（最後の営業日の翌日の閉店時刻）も過ぎているときだけ。どちらかが
  読めない・片方だけ過ぎている（公式の打ち間違いが実際にある。「12月26日～1月3日」の終わりが 2026-12-04）ときは、終わったと
  みなさない。取った時刻が分からない記録も同じ。end_date_time が空の期間（2026-11 の公式は多くが空だった）は、名前の最後の日の
  翌日の正午（閉店時刻が分からないので、どの店も閉まっている時刻）を終わりとする。

誤りにするもの（compare）:
- 終わっていない期間の日が、今回のどの日付つきの期間にも無い。まとめ直し（「1月4日～7日」と「1月8日」→「1月4日～8日」）や
  延長（「1月9日～10日」→「1月9日～11日」）は公式が実際にするので、期間の名前ではなく日ごとに見る。日付つきの期間の日を
  「通常料金」だけが埋める取得も誤りにする（通常料金を特別期間の料金として配らない）。
  例外は、終わりの日の無い「1月12日以降」だけ。特別期間が明けた後の料金なので、公式が「通常料金」に戻したらそれを相手として
  金額の数と金額を比べる（認めないと、最後の日が無くいつまでも終わらないので、隔離から戻れない）。まだ始まっていなければ、
  落としただけでも誤りにせず（公式は 2026-11〜12 に 70 を超える店で落とした）、全体の金額の数（下）に数える（落ちた後の日は、
  変換が「不明」にする）。
- 同じ日の期間どうしで、金額の数が 65% を下回る・金額が急に変わった。終わっていない期間を合わせた数が 65% を下回る。
- 期間の日付だけが変わった: 全部の期間が同じ日数だけずれた（_shifted）・前回は無かった日付の重なり・同じ名前なのに
  end_date_time が別の日になった。
- 前回に相手の無い、新しく足された期間が、前回の全部の期間の幅から離れている（_outside。次の段の後ろ 2 つと同じ）。

終わっていない期間が 1 つも無い（比べる日が無い）ときは、ほかの検査だけでは壊れた取得（金額が 3 倍・表が半分）を通すので、
次を全部満たすときだけ通す（_without_match）:
- 今日の料金の期間が今回ある。
- 今回のどの期間も、金額の数が前回のいちばん少ない期間の 65% 以上で、前回のどの期間にもあった欄（昼・夜・1 名様の昼と夜）がある。
- どの金額も、前回の全部の期間（終わったものも）の同じ欄の幅から急に離れていない（いちばん高い金額の 3 倍以上・いちばん安い金額の
  4 分の 1 未満）。前回の記録は年末年始と平日の両方を含むので、季節の違いは幅に入る。
限界: 幅の上は年末年始の金額なので、30 分料金だけが 3〜3.5 倍になった取得は多くの店で通る（2026-12 の記録と 11-05 の通常料金では
77 店のうち 75 店・64 店。4 倍と、全部の金額が 3 倍以上の取得は全店が外れる）。
通らない店は隔離したまま（配らない側）で、人が公式の表を確かめる。
"""
from __future__ import annotations

import re
import unicodedata
from datetime import date, datetime, timedelta, timezone
from statistics import median

JST = timezone(timedelta(hours=9))
FIELD = re.compile(r"(?:_30|_tax|_normal|_student|_ordinary)$|^ftfd_")  # validate_data.COTE_PRICE_FIELD と同じ
SHIFT_DAYS = 31  # 日付がそろってずれたかを確かめる幅（日）
KEEP = 0.65  # 金額の数がこの割合を下回ったら「大量に欠落」
_DATE = r"(?:(\d{1,2})月)?(\d{1,2})日|(\d{1,2})/(\d{1,2})"
_SEGMENT = re.compile(rf"(本日|{_DATE})(?:~({_DATE}))?(以降|以後|まで)?", re.ASCII)
_MOMENT = re.compile(r"(20\d{2})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?", re.ASCII)


def _norm(value) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", "" if value is None else str(value))).strip()


def _moment(value) -> datetime | None:
    """「2026-12-26 05:00」。時刻が無ければその日の終わり。空・読めないものは None"""
    match = _MOMENT.fullmatch(_norm(value))
    if not match:
        return None
    try:
        day = datetime(int(match[1]), int(match[2]), int(match[3]), tzinfo=JST)
        return day + timedelta(days=1) if match[4] is None else day.replace(hour=int(match[4]), minute=int(match[5]))
    except ValueError:
        return None


def _last_day(value) -> date | None:
    """end_date_time の最後の営業日（12 時より前の時刻なら前日。cotedazur.mjs の officialLastDay と同じ）"""
    moment = _moment(value)
    return None if moment is None else (moment - timedelta(hours=12)).date()


def _nearest(month: int, day: int, ref: date) -> date | None:
    found = []
    for year in (ref.year - 1, ref.year, ref.year + 1):
        try:
            found.append(date(year, month, day))
        except ValueError:
            pass
    return min(found, key=lambda value: abs((value - ref).days), default=None)


def parse_label(label, ref: date) -> list[tuple[date, date | None]] | str | None:
    """期間の名前の日付。[(始まり, 終わり。None は終わりなし)]、「通常料金」は "regular"、読めなければ None。

    年は書かれていないので、ref（その記録を取った日）にいちばん近い年にする。"""
    text = re.sub(r"[〜～]", "~", _norm(label).replace(" ", ""))
    if text == "通常料金":
        return "regular"
    ranges, month = [], None
    for part in re.split(r"[、,]", text.removesuffix("の料金")):
        match = _SEGMENT.fullmatch(part)
        if not match:
            return None
        ends = []
        for whole, jm, jd, sm, sd in (match.group(1, 2, 3, 4, 5), match.group(6, 7, 8, 9, 10)):
            if whole is None:
                ends.append(None)
            elif whole == "本日":
                ends.append(ref)
            else:
                month = int(jm or sm) if jm or sm else month
                value = _nearest(month, int(jd or sd), ref) if month else None
                if value is None:
                    return None
                ends.append(value)
        (first, last), suffix = ends, match[11]
        if last is None:
            if suffix in ("以降", "以後"):
                ranges.append((first, None))
            elif suffix == "まで" or match[1] == "本日":
                return None
            else:
                ranges.append((first, first))
            continue
        if suffix in ("以降", "以後"):
            return None
        if last < first and match[1] != "本日":  # 「12月26日～1月3日」
            try:
                last = last.replace(year=first.year + 1)
            except ValueError:
                return None
        ranges.append((first, last))
    return ranges


def _cells(plan: dict) -> dict:
    """期間の中の金額。位置（noon_weekday[0].normal_30 など）→ 円。空と読めないものは数えない（今回の分の形は validate_data.py が見る）"""
    found = {}

    def visit(value, path):
        if isinstance(value, dict):
            for field, child in value.items():
                if FIELD.search(field):
                    text = "" if child is None or isinstance(child, bool) else _norm(child).replace(",", "")
                    if re.fullmatch(r"\d{1,9}", text, re.ASCII):
                        found[f"{path}.{field}"] = int(text)
                else:
                    visit(child, f"{path}.{field}" if path else field)
        elif isinstance(value, list):
            for index, child in enumerate(value):
                visit(child, f"{path}[{index}]")

    visit(plan, "")
    return found


class _Period:
    def __init__(self, plan: dict, ref: date | None):
        self.name = _norm(plan.get("label_name"))
        self.end = plan.get("end_date_time")
        self.by_day = plan.get("day_of_week_select") is True  # 平日側と週末側を曜日で使い分ける期間
        self.cells = _cells(plan)
        ranges = parse_label(self.name, ref) if ref else None
        self.regular = ranges == "regular"
        self.ranges = ranges if isinstance(ranges, list) else []
        if self.regular:
            start = _moment(plan.get("start_date_time"))
            self.ranges = [(start.date() if start else date.min, _last_day(self.end))]

    @property
    def open_from(self) -> date | None:
        """終わりのない範囲（「1月12日以降」・終わりの無い通常料金）の始まり"""
        return next((start for start, last in self.ranges if last is None), None)

    @property
    def last(self) -> date | None:
        """名前の最後の日。終わりがない・読めないなら None"""
        return max(last for _, last in self.ranges) if self.ranges and self.open_from is None else None

    def ended(self, now: datetime | None) -> bool:
        if now is None or self.last is None or self.last >= now.date():
            return False
        if not _norm(self.end):
            return datetime(self.last.year, self.last.month, self.last.day, 12, tzinfo=JST) + timedelta(days=1) <= now
        moment = _moment(self.end)
        return moment is not None and moment <= now

    def covers(self, day: date) -> bool:
        return any(start <= day and (last is None or day <= last) for start, last in self.ranges)

    def days(self, today: date) -> frozenset:
        """今日からの日（終わりのない範囲は、始まりか今日の 1 日だけ）"""
        found = set()
        for start, last in self.ranges:
            first = max(start, today)
            stop = first if last is None else min(last, first + timedelta(days=400))  # 桁違いの年で止まらないように
            found.update(first + timedelta(days=n) for n in range((stop - first).days + 1))
        return frozenset(found)


def _fetched(record: dict) -> datetime | None:
    at = record.get("checked_at")
    if type(at) is not int or at <= 0:
        return None
    try:
        return datetime.fromtimestamp(at, timezone.utc).astimezone(JST)
    except (ValueError, OverflowError, OSError):
        return None


def _periods(record: dict, now: datetime | None) -> list[_Period]:
    plans = record.get("price_plan")
    return [_Period(plan, now.date() if now else None) for plan in (plans if isinstance(plans, list) else []) if isinstance(plan, dict)]


def _spans(days) -> str:
    ordered = sorted(days)
    return f"{ordered[0]:%Y-%m-%d}" + (f"～{ordered[-1]:%Y-%m-%d}" if len(ordered) > 1 else "")


def _jump(before: int, after: int) -> str | None:
    """validate_data._price_delta とほぼ同じ幅（前回 100 円以上で、3 倍以上かつ 400 円超の値上がり・4 分の 1 未満かつ 400 円超の
    値下がり）。ちょうど 3 倍も数える"""
    if before >= 100 and after >= before * 3 and after - before > 400:
        return "急騰"
    if before >= 100 and 0 < after < before / 4 and before - after > 400:
        return "急落"
    return None


def _comparable(was: _Period, now: _Period) -> tuple[dict, dict]:
    """比べる金額。曜日で分けない期間は平日側だけを全部の日に使う（週末側は空）ので、形の違う期間どうしは、分けないほうの平日側を
    週末側にも当てて比べる。今回が分けない期間なら、週末側は使われないので平日側だけを見る"""
    if was.by_day and now.by_day:
        return was.cells, now.cells
    before, after = ({k: v for k, v in p.cells.items() if "_weekend[" not in k} for p in (was, now))
    if not now.by_day:  # 分けない期間どうしでも、週末側に使われない残り物がある店がある（cd-10111 の 1 名様）
        return before, after
    return {**before, **{k.replace("_weekday[", "_weekend["): v for k, v in before.items()}}, now.cells


def _fewer(was: _Period, now: _Period) -> tuple[int, int]:
    """金額の数（前回、今回）。曜日の分け方が違う期間どうしは、平日側と週末側の数を別々に見て、減り方の大きいほう
    （合わせて数えると、片側だけが欠けた取得が 65% を上回って通る）"""
    before, after = _comparable(was, now)
    if was.by_day == now.by_day:
        return len(before), len(after)
    week = [sum("_weekend[" in k for k in cells) for cells in (before, after)]
    sides = [(len(before) - week[0], len(after) - week[1]), (week[0], week[1])]
    return max(sides, key=lambda side: side[0] * KEEP - side[1])


def _pair_issues(was: _Period, now: _Period) -> list[str]:
    """同じ日の期間どうしの、金額の数と金額"""
    before, after = _comparable(was, now)
    issues = []
    count = _fewer(was, now)
    if count[1] < count[0] * KEEP:
        issues.append(f"料金セルが大量に欠落（{was.name}: {count[0]} → {count[1]}）")
    for position in before:
        word = _jump(before[position], after[position]) if position in after else None
        if word:
            issues.append(f"料金が{word} {before[position]}円 → {after[position]}円（{now.name} {position}）")
            break
    return issues


def _shifted(alive: list[_Period], after: list[_Period], today: date) -> int | None:
    """前回の期間が、全部同じ日数だけずれた形で今回あるなら、その日数。

    1 日だけの期間が並ぶと、ずれた「1月3日」が前回の「1月3日」と偶然一致するので、一致の有無ではなく全部を動かして比べる。
    名前の始まりも見るので、期間が 1 つだけ残っていても、延長（「1月9日～10日」→「1月9日～11日」）とは分かれる。始まりが取った日で
    動く「本日～」と、終わりのない期間は使わない。前へのずれは、最後の期間の終わりの日が消えるので compare の日の抜けで外れる。"""
    before = [p for p in alive if p.last is not None and p.last >= today and not p.regular and "本日" not in p.name]
    now = {tuple(p.ranges) for p in after}
    if all(tuple(p.ranges) in now for p in before):
        return None
    for days in range(1, SHIFT_DAYS + 1):
        step = timedelta(days=days)
        if all(tuple((start + step, last + step) for start, last in p.ranges) in now for p in before):
            return days
    return None


def _overlaps(periods: list[_Period], today: date) -> set:
    """2 つ以上の日付つきの期間に入っている日"""
    seen, twice = set(), set()
    for period in periods:
        if not period.regular:
            days = period.days(today)
            twice |= seen & days
            seen |= days
    return twice


def _groups(cells: dict) -> frozenset:
    """金額のある欄（noon_weekday・solo_night_weekday など。飲み物の欄は、料金に込みで空の期間があるので数えない）"""
    return frozenset(position.split("[")[0] for position in cells if "_drink[" not in position)


def _without_match(before: list[_Period], after: list[_Period], now: datetime) -> list[str]:
    """前回の期間が全部終わっていて、日付で比べるものが無いとき（冒頭の説明の最後）"""
    today = now.date()
    issues = []
    current = [p for p in after if not p.ended(now) and p.covers(today)]
    if not current:
        issues.append("前回の期間はすべて終わっていて、今回の取得に今日の料金の期間がありません")
    return issues + _outside(before, [p for p in after if not p.ended(now)])


def _outside(before: list[_Period], fresh: list[_Period]) -> list[str]:
    """日付で比べる相手の無い今回の期間 fresh が、前回の全部の期間（終わったものも）の幅から離れていないか。

    前回が「通常料金」や「以降」だけなら、季節の幅が分からない。正しい年末年始の料金でも、1 つの金額だけなら通常料金の 3.9 倍に
    なる（2026-11-27 の切り替え。76 店のうち 6 店で 3 倍以上）ので、1 つずつではなく中央値で見る（同じ切り替えで最大 2.19 倍）。"""
    issues = []
    seasonal = any(was.cells and not was.regular and was.open_from is None for was in before)
    for period in fresh:
        pairs = [_comparable(was, period) for was in before if was.cells]
        least, count = min((_fewer(was, period) for was in before if was.cells), key=lambda side: side[0] * KEEP - side[1])
        if count < least * KEEP:
            issues.append(f"料金セルが大量に欠落（{period.name}: 前回の期間はどれも {least} 個以上、今回 {count} 個）")
        missing = frozenset.intersection(*(_groups(known) - _groups(cells) for known, cells in pairs))
        if missing:
            issues.append(f"前回のどの期間にもあった料金がありません（{period.name}: {'・'.join(sorted(missing))}）")
        known = {}
        for was, _ in pairs:
            for position, yen in was.items():
                if position in period.cells:
                    known.setdefault(position, []).append(yen)
        if seasonal:
            for position, yens in known.items():
                yen = period.cells[position]
                if _jump(max(yens), yen) == "急騰" or _jump(min(yens), yen) == "急落":
                    issues.append(f"料金が前回のどの期間からも離れています {min(yens)}～{max(yens)}円 → {yen}円（{period.name} {position}）")
                    break
            continue
        for name, half_hour in (("30分料金", True), ("30分料金のほか", False)):
            up, down = ([period.cells[position] / pick(yens) for position, yens in known.items()
                         if position.endswith("_30") == half_hour and min(yens) >= 100] for pick in (max, min))
            if up and (median(up) >= 3 or median(down) < 1 / 4):
                issues.append(f"料金が前回のどの期間からも離れています（{period.name} の{name}: 中央値で {median(up):.2f} 倍）")
    return issues


def compare(record: dict, old: dict) -> list[str]:
    """今回の記録 record を、前回の（または隔離した）記録 old と比べる。異常の文の並び（店の ID は付けない）。無ければ空"""
    now = _fetched(record)
    today = now.date() if now else date.min
    before, after = _periods(old, _fetched(old)), _periods(record, now)
    if not any(p.cells for p in before):
        return []
    alive = [p for p in before if not p.ended(now)]
    if not alive:
        return _without_match(before, after, now)
    issues, pairs = [], []
    dropped = 0  # 公式が落とした「1月12日以降」の金額の数
    unnamed = list(after)
    for period in alive:
        days = period.days(today) if now else frozenset()
        if not days:  # 名前の日付を読めない・名前の日は過ぎたが終わっていない（終わりの時刻の前・終わりの打ち間違い）
            twin = next((p for p in unnamed if p.name == period.name), None)
            if twin is None:
                issues.append(f"終わっていない期間が消えました（{period.name}）")
            else:
                unnamed.remove(twin)
                pairs.append((period, twin))
            continue
        lost = []
        for day in sorted(days):
            found = [p for p in after if p.covers(day) and (period.regular or not p.regular)]
            if not found and period.open_from is not None and day >= period.open_from:
                found = [p for p in after if p.regular and p.covers(day)]  # 終わりのない「以降」を、公式が「通常料金」に戻した
            twin = next((p for p in found if p.name == period.name), found[0] if found else None)
            if twin is None:
                lost.append(day)
            elif (period, twin) not in pairs:
                pairs.append((period, twin))
        if lost and not period.regular and period.open_from is not None and lost == [period.open_from] and lost[0] > today:
            dropped += len(period.cells)
        elif lost:
            issues.append(f"終わっていない期間が消えました（{period.name} の {_spans(lost)}）")
    if now:
        days = _shifted(alive, after, today)
        if days:
            issues.append(f"期間の日付がそろって {days} 日後ろにずれています")
        doubled = _overlaps(after, today) - _overlaps(before, today)
        if doubled:
            issues.append(f"同じ日に 2 つの期間があります（{_spans(doubled)}）")
    for was, new in pairs:
        if was.name == new.name and was.last is not None and _last_day(was.end) == was.last and _last_day(new.end) != new.last:
            issues.append(f"期間の終わりの日付が名前と合わなくなりました（{new.name}: {was.end} → {new.end}）")
        issues.extend(_pair_issues(was, new))
    if now:  # 新しく足された期間。壊れたまま通すと、次の回からそれが比べる基準になる
        matched = {id(new) for _, new in pairs}
        issues.extend(_outside(before, [p for p in after if id(p) not in matched and not p.ended(now)]))
    if dropped and sum(len(new.cells) for _, new in pairs) < (sum(len(was.cells) for was, _ in pairs) + dropped) * KEEP:
        issues.append("料金セルが大量に欠落（終わっていない期間の合計）")
    return issues
