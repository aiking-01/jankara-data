#!/usr/bin/env python3
"""「今日 30 分の金額がある店」をチェーンごとに数える。通信はしない。price_ledger.py と monitor_freshness.py が使う。

台帳の「数字あり」は、金額の表がある店（きょうから先のどこかの日に金額の表が当たる店）の数で、今日の金額が出るとは限らない。
期間の終わり（1/3・1/12 など）に、次の期間の表がまだ無くて今日の金額が一斉に消えても、「数字あり」の数では分からない。
ここでは、配っている本体を端末と同じ決まり（schema/v3/SPEC.md 5.8・5.10・9.3・9.4）で読み、その日に入店したときの、
2 名・通常の表（schedule.regular）の単位料金が 1 つでも金額になる店を数える。

- 確認日が古い店（stale）・先の日付の上限（beyond_horizon）・"?" の期間・注意する時期（年末年始）で店が通常どおりと言っていない日・
  base が "?" の日・営業時間が休みの日・使うセルが "?" か null だけの日は、金額が無い日に数える（理由を 1 つ付ける）
- 祝日の一覧（common の holidays）の外の年は、祝日かどうかの両方で金額が同じときだけ数える
- 数えるだけで、金額は出さない。入店の時刻（時間帯の外・最終受付の後）は見ない: その日のどこかの時間帯に金額があれば数える
"""
from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta, timezone

_JST = timezone(timedelta(hours=9))
WEEK = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
DEFAULT_PRECEDENCE = (("hol",), WEEK)  # schema/v3/SPEC.md 6.4（day_precedence が unknown のとき）
PEOPLE = 2
UNIT = "unit"
# 金額が無い理由の表示
REASONS = {
    "stale": "確認が古い", "beyond_horizon": "確認した日から先すぎる", "period_unknown": "特別期間で公式に表が無い",
    "calendar_end": "公式のカレンダーの外", "season_unconfirmed": "年末年始で通常どおりか分からない",
    "base_unknown": "期間の外で通常の表が無い", "holiday_unlisted": "祝日の一覧の外", "closed": "休み",
    "no_unit": "30 分の料金のプランが無い", "cell_unknown": "使う金額が読めない", "shape": "表の形を読めない",
}
# 知らせる境（alert）。店の少ないチェーンは 1〜2 店の事情で 0 になる（2026-12-24 の歌広場は 8 店が特別期間で 0）ので、
# validate_data.py の V3_WATCH_LEAST と同じ 10 店からにする
ALERT_LEAST = 10
FRESH_DAYS = 3  # 料金の本体の確認の遅れの上限（monitor_freshness.py の V3_HELD_HOURS＝72 時間）と同じ


class Common:
    """common の本体（祝日・注意する時期・日数・チェーンの日の優先）。"""

    def __init__(self, rows: list[dict]):
        self.horizon, self.stale = 60, 14  # settings が無いときの初期値（SPEC 6.1）
        self.seasons: list[dict] = []
        self.holidays: set[str] = set()
        self.years: set[int] = set()
        self.rules: dict[str, dict] = {}
        for row in rows:
            kind = row.get("kind")
            if kind == "settings":
                self.horizon, self.stale = row.get("horizon_days", self.horizon), row.get("stale_days", self.stale)
            elif kind == "seasons":
                self.seasons = row["seasons"]
            elif kind == "holidays":
                self.years.add(row["year"])
                self.holidays.update(row["dates"])
            elif kind == "chain":
                self.rules[row["name"]] = row.get("rules") or {}

    def rule(self, name: str, key: str, default):
        rule = self.rules.get(name, {}).get(key)
        return rule["v"] if isinstance(rule, dict) and "v" in rule else default

    def attrs(self, day: date) -> list[set[str]]:
        """その日の属性（SPEC 9.3）。祝日の一覧の外の年に当たる日は、祝日かどうかを両方試した組を全部返す。"""
        days = [day + timedelta(days=shift) for shift in (-1, 0, 1)]
        choices = [{()}]
        for item in days:
            known = (item.isoformat() in self.holidays,) if item.year in self.years else (False, True)
            choices.append({(*head, flag) for head in choices[-1] for flag in known})
        result = []
        for flags in sorted(choices[-1]):
            off = [flag or item.weekday() >= 5 for item, flag in zip(days, flags)]
            attrs = {WEEK[day.weekday()]}
            if flags[1]:
                attrs.add("hol")
            if flags[2]:
                attrs.add("pre_hol")
            if all(off):
                attrs.add("mid3")
            result.append(attrs)
        return result


def seen_days(entry: dict, count: int) -> list[date | None]:
    """行ごとの確認日（manifest の checked_at と fresh。SPEC 2.3）。分からない行は None。"""
    fresh, checked_at = entry.get("fresh"), entry.get("checked_at")
    if not isinstance(fresh, str) or len(fresh) != count or type(checked_at) is not int or checked_at <= 0:
        return [None] * count
    checked = datetime.fromtimestamp(checked_at, _JST).date()
    return [checked - timedelta(days=int(mark, 36)) if mark.isalnum() and mark.isascii() else None for mark in fresh]


def _in_season(season: dict, day: date) -> bool:
    here, start, end = day.strftime("%m-%d"), season["from"], season["to"]
    return start <= here <= end if start <= end else here >= start or here <= end


def tables_on(part: dict, day: date, common: Common) -> tuple[list[int], str]:
    """その日に使う表の番号（決まらない配列の期間は全部）と、無いときの理由（SPEC 9.4）。"""
    here = day.isoformat()
    for period in part.get("periods") or []:
        if (period.get("from") is None or period["from"] <= here) and (period.get("to") is None or here <= period["to"]):
            table = period.get("table")
            if table == "?":
                return [], period.get("reason") or "period_unknown"
            return (table if isinstance(table, list) else [table]), ""
    if any(_in_season(season, day) and season["id"] not in (part.get("seasons") or []) for season in common.seasons):
        return [], "season_unconfirmed"
    return ([], "base_unknown") if part.get("base") == "?" else ([part["base"]], "")


def picked(rows: list[dict], attrs: set[str], precedence) -> list[dict]:
    """その日に当たりうる行（SPEC 9.3 の chosen と extra。lib.mjs の pickRows と同じ決まり）。"""
    explicit = [row for row in rows if "rest" not in row["days"] and attrs & set(row["days"])]
    if not explicit:
        return [row for row in rows if "rest" in row["days"]]
    known = {token for level in precedence for token in level}
    for level in precedence:
        hit = attrs & set(level)
        chosen = [row for row in explicit if hit & set(row["days"])]
        if chosen:
            return chosen + [row for row in explicit if row not in chosen and (attrs - known) & set(row["days"])]
    return explicit


def _is_closed(row: dict, attrs: set[str], day: date) -> bool:
    """営業時間（SPEC 5.10）で、その日が休み（null）と決まっているか。分からない日は休みにしない。"""
    hours = row.get("hours")
    if row.get("closed") is True:
        return True
    if not isinstance(hours, dict):
        return False
    here = day.isoformat()
    for item in hours.get("overrides") or []:
        if item["from"] <= here <= item["to"]:
            return item["hours"] is None
    week = hours.get("week") or {}
    for key in (*(key for key in ("hol", "pre_hol") if key in attrs), WEEK[day.weekday()]):
        if key in week:
            return week[key] is None
    return False


def _fees_known(row: dict, plan: dict, customer: str) -> bool:
    """単位料金に必ず足す料金（SPEC 5.9）が決まるか。"""
    hits = []
    for fee in row.get("fees") or []:
        when = fee.get("when") or {}
        if UNIT in fee.get("applies_to", [UNIT]) and when.get("people", PEOPLE) == PEOPLE \
                and when.get("people_min", 0) <= PEOPLE and customer in when.get("customers", [customer]) \
                and when.get("course", plan.get("course")) == plan.get("course"):
            hits.append(fee)
    return all(fee["amount"] != "?" for fee in hits) and (len(hits) < 2 or row.get("fee_overlap") == "sum")


def _prices(row: dict, table: dict, attrs: set[str], precedence) -> tuple[dict, bool]:
    """({(プランの番号, 区分): 当たりうる金額の組}, 単位料金のプランがあるか)。金額の決まらない区分は入れない。"""
    found, any_unit = {}, False
    for number, plan in enumerate(table["plans"]):
        # 条件つき・3 名からのプランは見積りに使わない。最終受付を読めないプランは不明（SPEC 5.5・5.7・9.6）
        if plan["kind"] != UNIT or plan.get("conditions") or plan.get("people_min", 0) > PEOPLE:
            continue
        any_unit = True
        if plan.get("last_entry") == "?":
            continue
        rows = picked(plan["rows"], attrs, precedence)
        for column, customer in enumerate(plan.get("customers") or table["customers"]):
            cells = [value for item in rows for value in (item["prices"][column], *(item["first"][column:column + 1] if "first" in item else ()))]
            if cells and all(type(value) is int for value in cells) and _fees_known(row, plan, customer):
                found[number, customer] = tuple(cells)
    return found, any_unit


def price_on(row: dict, day: date, seen: date | None, today: date, common: Common, name: str) -> str:
    """その日の 30 分の金額があれば空文字、無ければ理由（REASONS の鍵）。row は priced の行。"""
    if seen is None or (today - seen).days > common.stale:
        return "stale"
    if day > seen + timedelta(days=common.rule(name, "horizon_days", common.horizon)):
        return "beyond_horizon"
    try:
        numbers, reason = tables_on(row["schedule"]["regular"], day, common)
        if reason:
            return reason
        precedence = common.rule(name, "day_precedence", DEFAULT_PRECEDENCE)
        kinds = common.attrs(day)
        if all(_is_closed(row, attrs, day) for attrs in kinds):
            return "closed"
        any_unit, results = False, []
        for number in numbers:
            for attrs in kinds:
                prices, unit = _prices(row, row["tables"][number], attrs, precedence)
                any_unit = any_unit or unit
                results.append(prices)
    except (KeyError, IndexError, TypeError, AttributeError, ValueError):
        return "shape"
    if not any_unit:
        return "no_unit"
    if len(kinds) > 1:
        # 祝日の一覧の外: どの読み方でも同じ金額のものがあるときだけ、金額がある
        same = [key for key in results[0] if all(prices.get(key) == results[0][key] for prices in results)]
        return "" if same else "holiday_unlisted"
    return "" if all(results) else "cell_unknown"


def count_today(rows: list[dict], seen: list[date | None], today: date, common: Common, name: str, held: int = 0) -> dict:
    """priced の行（rows と確認日 seen は同じ順。確認の古い行は渡さない）を数える。

    today は今日の 30 分の金額がある店、why は今日の金額が無い理由ごとの数。きのうの数は出さない: 今の本体をきのうの日付で読んでも、
    取り直した店は読んだ日より前が不明なので、きのう配った本体の数にならない（減り方は、毎回のログの数を並べて見る）。
    held は、期間の告知か古い確認のために金額の表が無い店の数（呼ぶ側が数えて渡す。表のある店 rows が減った先が分かる）。checked は、FRESH_DAYS 日以内に公式を確かめていて、確かめた日にもう金額が無かった店の数（年末年始が理由の
    店は除く）。取り直しても金額が戻らない店なので、知らせの根拠にする（期間の境の後にまだ取り直していないだけの店は入らない）"""
    why: Counter = Counter()
    result = {"rows": len(rows), "today": 0, "held": held, "checked": 0}
    for row, last in zip(rows, seen):
        reason = price_on(row, today, last, today, common, name)
        if not reason:
            result["today"] += 1
            continue
        why[reason] += 1
        if reason != "season_unconfirmed" and last is not None and (today - last).days <= FRESH_DAYS \
                and price_on(row, last, last, today, common, name):
            result["checked"] += 1
    return {**result, "why": dict(sorted(why.items()))}


def alert(chain: str, counts: dict | None) -> str | None:
    """知らせる文。元データが新しいのに、今日の金額のある店が 1 店も無いチェーンだけ（減っただけの日は表示だけにする）。

    金額の表がある店そのものが急に減ったこと（表が無くなった店 held が増えた日）は、validate_data.py の price_watch が前の公開と比べて
    知らせる。ここで held を境に足すと、もとから数字の無い店の多いチェーン（歌広場・JOYSOUND）を毎日知らせるので、足さない"""
    if not counts or counts["today"] or counts["checked"] < ALERT_LEAST:
        return None
    return (f"{chain}: 金額の表がある {counts['rows']} 店のどれにも、今日の 30 分の金額がありません。"
            f"うち {counts['checked']} 店は {FRESH_DAYS} 日以内に公式を確かめています。理由: {why_text(counts['why'])}")


def why_text(why: dict) -> str:
    return "、".join(f"{REASONS.get(key, key)} {value}" for key, value in sorted(why.items(), key=lambda item: (-item[1], item[0])))


def markdown(items: dict[str, dict | None]) -> str:
    """チェーン名 → count_today の結果（数えられないときは None）の表。"""
    lines = ["| チェーン | 金額の表がある店 | 今日 30 分の金額がある店 | 期間の告知・古い確認で表が無い店 | 表があるのに今日の金額が無い理由 |",
             "|---|---|---|---|---|"]
    for chain, item in items.items():
        if item is None:
            lines.append(f"| {chain} | - | - | - | 祝日・規則（common）が無いので数えられません |")
        elif item["rows"] or item["held"]:  # 表のある店が 0 になったチェーンも、行を消さずに 0 と出す
            lines.append(f"| {chain} | {item['rows']} | {item['today']} | {item['held']} | {why_text(item['why'])} |")
    return "\n".join(lines) + "\n"
