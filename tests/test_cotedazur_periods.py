"""コート・ダジュールの前回との比べ（scripts/cotedazur_periods.py と、それを使う validate_data.py の検査）。通信はしない。

公式は終わった期間を落として返す。正しい取得を「大量に欠落」で外さないことと、壊れた取得を今までどおり外すことを、
検査の入口（_validate_doc）から確かめる。
実行: python -m unittest discover -s tests -p "test_cotedazur_periods.py"
"""
from __future__ import annotations

import copy
import json
import shutil
import subprocess
import sys
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import cotedazur_periods as periods  # noqa: E402
import validate_data as v  # noqa: E402

KEY = "cd-10375"
HELD = json.loads((ROOT / "tests" / "fixtures" / "cotedazur_quarantined_20261210.json").read_text(encoding="utf-8"))["shops"][KEY]
NODE = shutil.which("node")


def at(text: str) -> datetime:
    return datetime.fromisoformat(text + "+09:00")


def end_of(plan: dict) -> datetime | None:
    text = plan["end_date_time"]
    return at(text.replace(" ", "T")) if text else None


def fetch(record: dict, when: str) -> dict:
    """when に取った、正しい取得: 終わった期間だけを公式が落とした記録"""
    now = at(when)
    fresh = copy.deepcopy(record)
    fresh["price_plan"] = [plan for plan in fresh["price_plan"] if end_of(plan) is None or end_of(plan) > now]
    fresh["checked_at"] = int(now.timestamp())
    return fresh


def index(record: dict, name: str) -> int:
    return [plan["label_name"] for plan in record["price_plan"]].index(name)


def scale(plan: dict, times: float) -> None:
    for rows in plan.values():
        for row in rows if isinstance(rows, list) else []:
            for field, value in row.items():
                if v.COTE_PRICE_FIELD.search(field) and str(value).isdigit():
                    row[field] = int(int(value) * times)


def halve(plan: dict) -> None:
    for group in ("night_weekday", "solo_night_weekday", "night_drink"):
        plan[group] = []


def shift(plan: dict, days: int, *, label=True, end=True) -> None:
    ranges = periods.parse_label(plan["label_name"], date(2026, 12, 20))
    move = lambda day: f"{(day + timedelta(days=days)).month}月{(day + timedelta(days=days)).day}日"  # noqa: E731
    if label:
        plan["label_name"] = "、".join(move(a) if a == b else f"{move(a)}～{move(b)}" for a, b in ranges)
    if end:
        plan["end_date_time"] = (end_of(plan) + timedelta(days=days)).strftime("%Y-%m-%d %H:%M")


def scale_30(plan: dict, times: float) -> None:
    for rows in plan.values():
        for row in rows if isinstance(rows, list) else []:
            for field, value in row.items():
                if field.endswith("_30") and str(value).isdigit():
                    row[field] = int(int(value) * times)


def regular_plan(source: str = "1月4日～7日") -> dict:
    """「通常料金」の期間。公式の形: 曜日で分けるので、週末側にも金額がある"""
    plan = copy.deepcopy(HELD["price_plan"][index(HELD, source)])
    for group in ("noon", "solo_noon", "night", "solo_night"):
        plan[f"{group}_weekend"] = copy.deepcopy(plan[f"{group}_weekday"])
    plan.update(label_name="通常料金", start_date_time="2026-10-01 10:00", end_date_time="", day_of_week_select=True)
    return plan


def weekend(change):
    """曜日で分ける期間の、週末側だけを壊す"""
    def apply(plan: dict) -> None:
        side = {key: rows for key, rows in plan.items() if key.endswith("_weekend")}
        change(side)
        plan.update(side)
    return apply


def empty(side: dict) -> None:
    for key in side:
        side[key] = []


def calendar(*labels: str) -> dict:
    """HELD の金額で、期間の名前だけを替えた記録（12/20 に取った）。終わりの日時は、最後の日の翌日の 5 時"""
    record = copy.deepcopy(HELD)
    record["checked_at"] = int(at("2026-12-20T08:00").timestamp())
    record["price_plan"] = [copy.deepcopy(HELD["price_plan"][-1 - i % 2]) for i in range(len(labels))]
    for plan, label in zip(record["price_plan"], labels):
        last = periods.parse_label(label, date(2026, 12, 20))[-1][1]
        plan.update(label_name=label, end_date_time=f"{last + timedelta(days=1)} 05:00" if last else "")
    return record


class Base(unittest.TestCase):
    def setUp(self):
        self.addCleanup(v.QUARANTINE.clear)
        v.QUARANTINE.clear()

    def issues(self, fresh: dict, old: dict, *, held: bool) -> list[str]:
        """検査の入口から。held: 隔離した店（比較元に無く、隔離にある）／そうでなければ配っている店（比較元にある）"""
        found: list[str] = []
        v.QUARANTINE.clear()
        if held:
            v.QUARANTINE["cotedazur_prices"] = {KEY: old}
        v._validate_doc("cotedazur_prices", {"shops": {KEY: fresh}}, {"shops": {} if held else {KEY: old}}, found)
        return found

    def assertPasses(self, fresh, old=HELD):
        for held in (False, True):
            with self.subTest(held=held):
                self.assertEqual(self.issues(fresh, old, held=held), [])

    def assertRejected(self, fresh, word, old=HELD):
        for held in (False, True):
            with self.subTest(held=held):
                found = self.issues(fresh, old, held=held)
                self.assertTrue(any(word in issue for issue in found), found)
                self.assertTrue(all(issue.startswith(f"{KEY}: ") for issue in found), found)  # 修復が店を特定できる形


class EndedPeriodsTest(Base):
    def test_periods_dropped_after_their_end_are_not_missing_cells(self):
        # 2026-12-13 の取り直しで実際に隔離された店。その後の日も、終わった期間が落ちただけなら通る
        for when, left in (("2026-12-13T17:50", 8), ("2026-12-26T08:00", 4), ("2026-12-29T08:00", 4), ("2027-01-04T08:00", 3),
                           ("2027-01-06T08:00", 3), ("2027-01-10T08:00", 1)):
            with self.subTest(when=when):
                fresh = fetch(HELD, when)
                self.assertEqual(len(fresh["price_plan"]), left)
                self.assertPasses(fresh)

    def test_official_regrouping_of_days_is_accepted(self):
        # 公式が実際にするまとめ直しと延長（2026-12 の履歴）
        fresh = fetch(HELD, "2026-12-26T08:00")
        merged = copy.deepcopy(fresh)
        merged["price_plan"][index(merged, "1月4日～7日")].update(label_name="1月4日～8日", end_date_time="2027-01-09 05:00")
        del merged["price_plan"][index(merged, "1月8日")]
        self.assertPasses(merged)
        old = copy.deepcopy(HELD)
        old["price_plan"][index(old, "1月9日～11日")].update(label_name="1月9日～10日", end_date_time="2027-01-11 05:00")
        self.assertPasses(fresh, old)
        fresh["price_plan"][-1]["end_date_time"] = "2027-01-12 02:00"  # 閉店時刻だけの変更
        self.assertPasses(fresh)

    def test_period_is_not_ended_until_both_dates_have_passed(self):
        # 終わりの時刻の前（12/25 の夜の営業）は、まだ終わっていない
        early = fetch(HELD, "2026-12-26T04:00")
        name = "12月18日、21日～25日"
        self.assertPasses(early)
        del early["price_plan"][index(early, name)]
        self.assertRejected(early, "終わっていない期間が消えました")
        # 公式の打ち間違い（実例: 「12月26日～1月3日」の終わりが 2026-12-04）・読めない終わり・読めない名前は、終わったとみなさない
        for change in ({"end_date_time": "2026-12-04 05:00"}, {"end_date_time": "12/26"}, {"label_name": "年内の土日"}):
            with self.subTest(change=change):
                old = copy.deepcopy(HELD)
                name = "12月26日～1月3日" if change.get("end_date_time") == "2026-12-04 05:00" else "12月19日～20日"
                old["price_plan"][index(old, name)].update(change)
                fresh = fetch(HELD, "2026-12-26T08:00")
                if name in [plan["label_name"] for plan in fresh["price_plan"]]:
                    del fresh["price_plan"][index(fresh, name)]
                self.assertRejected(fresh, "終わっていない期間が消えました", old)
                kept = copy.deepcopy(fresh)
                kept["price_plan"].append(copy.deepcopy(next(p for p, q in zip(old["price_plan"], HELD["price_plan"]) if p != q)))
                self.assertPasses(kept, old)

    def test_unknown_fetch_time_ends_nothing(self):
        fresh = fetch(HELD, "2026-12-26T08:00")
        del fresh["checked_at"]
        self.assertRejected(fresh, "終わっていない期間が消えました")

    def test_blank_end_uses_the_last_day_of_the_name(self):
        old = copy.deepcopy(HELD)
        for plan in old["price_plan"]:
            plan["end_date_time"] = ""
        fresh = fetch(HELD, "2026-12-26T13:00")
        self.assertPasses(fresh, old)
        fresh["checked_at"] = int(at("2026-12-26T08:00").timestamp())  # 閉店時刻が分からないので、翌日の正午までは終わっていない
        self.assertRejected(fresh, "終わっていない期間が消えました", old)


class BrokenFetchTest(Base):
    def setUp(self):
        super().setUp()
        self.fresh = fetch(HELD, "2026-12-26T08:00")

    def test_missing_period(self):
        for i, plan in enumerate(self.fresh["price_plan"]):
            with self.subTest(period=plan["label_name"]):
                broken = copy.deepcopy(self.fresh)
                del broken["price_plan"][i]
                self.assertRejected(broken, "終わっていない期間が消えました")

    def test_half_of_the_cells(self):
        for which in (None, *range(len(self.fresh["price_plan"]))):
            with self.subTest(which=which):
                broken = copy.deepcopy(self.fresh)
                for i, plan in enumerate(broken["price_plan"]):
                    if which in (None, i):
                        halve(plan)
                self.assertRejected(broken, "料金セルが大量に欠落")

    def test_price_jump(self):
        for times, word in ((3, "急騰"), (0.2, "急落")):
            for which in (None, *range(len(self.fresh["price_plan"]))):
                with self.subTest(times=times, which=which):
                    broken = copy.deepcopy(self.fresh)
                    for i, plan in enumerate(broken["price_plan"]):
                        if which in (None, i):
                            scale(plan, times)
                    self.assertRejected(broken, word)

    def test_only_the_dates_moved(self):
        for days in (1, -1, 7, 31):
            for parts in ({}, {"label": False}, {"end": False}):
                for which in (None, *range(len(self.fresh["price_plan"]))):
                    with self.subTest(days=days, parts=parts, which=which):
                        broken = copy.deepcopy(self.fresh)
                        for i, plan in enumerate(broken["price_plan"]):
                            if which in (None, i):
                                shift(plan, days, **parts)
                        self.assertRejected(broken, "")

    def test_shift_hidden_by_the_previous_period(self):
        # 12-29 に取った: ずれた「12月27日～1月4日」が今日を含むので、日の抜けだけでは分からない。並びのずれで外す
        broken = fetch(HELD, "2026-12-29T08:00")
        for plan in broken["price_plan"]:
            shift(plan, 1)
        self.assertRejected(broken, "ずれています")
        doubled = fetch(HELD, "2026-12-29T08:00")
        shift(doubled["price_plan"][0], 1)
        self.assertRejected(doubled, "同じ日に 2 つの期間があります")

    def test_every_date_moved_where_single_days_line_up(self):
        # 1 日だけの期間が並ぶ店（cd-10221・cd-10301 の形）: ずれた「1月9日」が前回の「1月9日」と偶然一致しても外す
        for labels, when in ((("12月21日～24日", "12月25日", "12月26日～1月3日", "1月4日～8日", "1月9日", "1月10日"), "2026-12-24T08:00"),
                             (("12月26日～1月2日", "1月3日", "1月4日", "1月5日～8日", "1月9日～11日"), "2026-12-29T08:00"),
                             (("12月26日～1月3日", "1月4日～11日"), "2027-01-06T08:00"),  # 残りが 1 期間だけ
                             (("1月4日～8日", "1月9日～11日"), "2027-01-10T08:00")):
            old = calendar(*labels)
            fresh = fetch(old, when)
            self.assertPasses(fresh, old)
            for days in (1, 2, -1):
                for parts in ({}, {"end": False}):
                    with self.subTest(labels=labels, days=days, parts=parts):
                        broken = copy.deepcopy(fresh)
                        for plan in broken["price_plan"]:
                            shift(plan, days, **parts)
                        self.assertRejected(broken, "後ろにずれています" if days > 0 else "", old)

    def test_extending_or_regrouping_is_not_a_shift(self):
        old = calendar("12月26日～1月3日", "1月4日～8日", "1月9日", "1月10日")
        for labels in (("12月26日～1月3日", "1月4日～8日", "1月9日", "1月10日～11日"), ("12月26日～1月3日", "1月4日～9日", "1月10日"),
                       ("12月26日～1月3日", "1月4日～8日", "1月9日～10日", "1月11日")):
            with self.subTest(labels=labels):
                fresh = calendar(*labels)
                for plan in fresh["price_plan"]:  # 金額はどの期間も同じにして、日付だけを見る
                    plan.update({k: v for k, v in old["price_plan"][0].items() if isinstance(v, list)})
                self.assertPasses(fetch(fresh, "2026-12-29T08:00"), old)
        # 1 期間だけ残った店の延長。始まりは動かない
        self.assertPasses(fetch(calendar("1月4日～12日"), "2027-01-06T08:00"), calendar("12月26日～1月3日", "1月4日～11日"))

    def test_new_period_is_checked_even_while_old_ones_remain(self):
        # 新しく足された期間だけが壊れた取得。通すと、次の回からその金額が比べる基準になる
        for when, name, end in (("2027-01-06T08:00", "1月12日～31日", "2027-02-01 05:00"), ("2027-01-10T08:00", "通常料金", "")):
            def added(change=lambda plan: None):
                fresh = fetch(HELD, when)
                plan = regular_plan() if name == "通常料金" else copy.deepcopy(HELD["price_plan"][index(HELD, "1月4日～7日")])
                plan.update(label_name=name, end_date_time=end)
                change(plan)
                fresh["price_plan"].append(plan)
                return fresh
            with self.subTest(name=name):
                old = fetch(HELD, "2027-01-03T08:00")
                self.assertPasses(added(), old)
                self.assertRejected(added(halve), "料金セルが大量に欠落" if name != "通常料金" else "前回のどの期間にもあった料金がありません", old)
                for change in (lambda p: scale(p, 5), lambda p: scale_30(p, 5), lambda p: scale(p, 0.1)):
                    self.assertRejected(added(change), "前回のどの期間からも離れています", old)

    def test_regular_price_does_not_stand_in_for_a_special_period(self):
        # 特別料金が取れないとき、通常料金を特別期間の料金として出さない
        broken = copy.deepcopy(self.fresh)
        broken["price_plan"] = broken["price_plan"][-1:]
        broken["price_plan"][0].update(label_name="通常料金", end_date_time="")
        self.assertRejected(broken, "終わっていない期間が消えました")

    def test_future_open_ended_period_counts_only_as_cells(self):
        # 公式は 2026-11〜12 に、まだ始まっていない「1月12日以降」を多くの店で落とした。それだけでは外さず、金額の数に数える
        old = copy.deepcopy(HELD)
        old["price_plan"].append({**copy.deepcopy(old["price_plan"][-1]), "label_name": "1月12日以降の料金", "end_date_time": ""})
        self.assertPasses(self.fresh, old)
        self.assertRejected(fetch(HELD, "2027-01-10T08:00"), "大量に欠落", old)  # 残りの半分が消えた
        late = fetch(HELD, "2027-01-10T08:00")
        late["checked_at"] = int(at("2027-01-12T08:00").timestamp())
        self.assertRejected(late, "終わっていない期間が消えました", old)  # もう始まっている

    def test_open_ended_period_may_return_to_the_regular_price(self):
        # 「1月12日以降」には終わりの日が無い。公式が「通常料金」に戻した正しい取得を外すと、いつまでも隔離から戻れない
        old = copy.deepcopy(HELD)
        old["price_plan"] = [{**copy.deepcopy(HELD["price_plan"][index(HELD, "1月4日～7日")]), "label_name": "1月12日以降の料金", "end_date_time": ""}]
        for when in ("2027-01-20T08:00", "2027-04-20T08:00"):
            with self.subTest(when=when):
                fresh = {**copy.deepcopy(HELD), "price_plan": [regular_plan()], "checked_at": int(at(when).timestamp())}
                self.assertPasses(fresh, old)
                for change, word in ((lambda p: scale(p, 3), "急騰"), (lambda p: scale(p, 0.2), "急落"), (halve, "大量に欠落")):
                    broken = copy.deepcopy(fresh)
                    change(broken["price_plan"][0])
                    self.assertRejected(broken, word, old)
        # 始まる前（1/9～11 が残っている）に戻したときも同じ。日付つきの期間は、通常料金では埋まらない
        old["price_plan"] = [copy.deepcopy(HELD["price_plan"][-1]), *old["price_plan"]]
        fresh = fetch(HELD, "2027-01-10T08:00")
        fresh["price_plan"].append(regular_plan())
        self.assertPasses(fresh, old)
        del fresh["price_plan"][0]
        self.assertRejected(fresh, "終わっていない期間が消えました", old)


class NothingToCompareTest(Base):
    """前回の期間が全部終わっている（1/12 以降の取り直し）"""

    def regular(self) -> dict:
        fresh = fetch(HELD, "2027-01-13T08:00")
        plan = copy.deepcopy(HELD["price_plan"][index(HELD, "1月4日～7日")])
        plan.update(label_name="通常料金", start_date_time="2027-01-12 10:00", end_date_time="")
        fresh["price_plan"] = [plan]
        return fresh

    def test_new_regular_price_is_accepted(self):
        self.assertPasses(self.regular())

    def test_broken_fetch_is_still_rejected(self):
        broken = self.regular()
        halve(broken["price_plan"][0])
        self.assertRejected(broken, "大量に欠落")
        self.assertRejected(broken, "前回のどの期間にもあった料金がありません")
        for times in (4, 0.1):
            broken = self.regular()
            scale(broken["price_plan"][0], times)
            self.assertRejected(broken, "前回のどの期間からも離れています")
        for change in ({"start_date_time": "2027-02-01 10:00"}, {"label_name": "1月9日～11日", "end_date_time": "2027-01-12 05:00"},
                       {"label_name": "読めない名前"}):
            with self.subTest(change=change):
                broken = self.regular()
                broken["price_plan"][0].update(change)
                self.assertRejected(broken, "今日の料金の期間がありません")


class OrdinaryShopTest(Base):
    def test_switch_between_regular_and_calendar(self):
        # 通常料金 1 期間の店が期間別の料金に切り替わる（2026-11 に全店で起きた）のは正しい。今日の料金が無ければ外す
        old = copy.deepcopy(HELD)
        old["price_plan"] = old["price_plan"][-1:]
        old["price_plan"][0].update(label_name="通常料金", end_date_time="")
        fresh = fetch(HELD, "2026-12-26T08:00")
        self.assertPasses(fresh, old)
        del fresh["price_plan"][index(fresh, "12月26日～1月3日")]
        self.assertRejected(fresh, "終わっていない期間が消えました", old)


    def test_calendar_after_a_regular_only_record(self):
        # 前回が通常料金だけなら季節の幅が分からない。正しい期間別の料金（1 つの金額だけなら 3 倍を超える店が実際にある。
        # 週末側は空）は通し、足された期間がまるごと高い・表が半分の取得は外す
        old = {**copy.deepcopy(HELD), "price_plan": [regular_plan()], "checked_at": int(at("2026-11-05T22:00").timestamp())}
        fresh = fetch(HELD, "2026-12-13T17:50")
        year_end = fresh["price_plan"][index(fresh, "12月26日～1月3日")]
        usual = old["price_plan"][0]["noon_weekday"][0]["freetime1_student"]
        year_end["noon_weekday"][0]["freetime1_student"] = int(usual) * 3 + 500
        self.assertPasses(fresh, old)
        for change, word in ((lambda p: scale(p, 6), "中央値"), (lambda p: scale_30(p, 6), "30分料金"), (lambda p: scale(p, 0.05), "中央値"),
                             (halve, "大量に欠落")):
            broken = copy.deepcopy(fresh)
            change(broken["price_plan"][index(broken, "12月26日～1月3日")])
            self.assertRejected(broken, word, old)


class WeekendSideTest(Base):
    """期間別の料金（平日側だけを全部の日に使う）から、曜日で分ける料金に切り替わるとき、週末側だけが壊れた取得を通さない"""

    def test_weekend_side_is_compared_with_the_undivided_period(self):
        def regular(change):
            fresh = {**copy.deepcopy(HELD), "price_plan": [regular_plan()], "checked_at": int(at("2027-01-13T08:00").timestamp())}
            change(fresh["price_plan"][0])
            return fresh

        def added(change):
            fresh = fetch(HELD, "2027-01-10T08:00")
            fresh["price_plan"].append(regular_plan())
            change(fresh["price_plan"][-1])
            return fresh
        open_ended = copy.deepcopy(HELD)
        open_ended["price_plan"] = [{**copy.deepcopy(HELD["price_plan"][index(HELD, "1月4日～7日")]), "label_name": "1月12日以降の料金", "end_date_time": ""}]
        for name, make, old in (("全部終わった後", regular, HELD), ("新しく足された", added, fetch(HELD, "2027-01-03T08:00")), ("以降から", regular, open_ended)):
            with self.subTest(name=name):
                self.assertPasses(make(lambda plan: None), old)
                for change in (lambda p: scale(p, 5), lambda p: scale(p, 0.2)):
                    self.assertRejected(make(weekend(change)), "円", old)
                self.assertRejected(make(weekend(empty)), "欠落", old)


    def test_unused_weekend_cells_of_undivided_periods_are_ignored(self):
        # 曜日で分けない期間の週末側は使われない。残り物のある店（cd-10111 の「1月9日～11日」）を、次の期間に無いからと外さない
        old = fetch(HELD, "2027-01-10T08:00")
        old["price_plan"][0]["solo_noon_weekend"] = copy.deepcopy(old["price_plan"][0]["solo_noon_weekday"])
        fresh = {**copy.deepcopy(HELD), "price_plan": [copy.deepcopy(HELD["price_plan"][index(HELD, "1月4日～7日")])], "checked_at": int(at("2027-01-13T08:00").timestamp())}
        fresh["price_plan"][0].update(label_name="1月12日～22日", end_date_time="2027-01-23 05:00")
        self.assertPasses(fresh, old)


class ManyReturnTest(Base):
    def test_many_quarantined_shops_can_return_on_one_day(self):
        # まとめて隔離した店が正しい取得で戻る日に、「店舗数が異常に増加」で元データを丸ごと前回に戻さない。隔離に無い店が急に増えたら止める
        shops = {f"cd-1{n:04d}": copy.deepcopy(HELD) for n in range(50)}
        old = {"shops": dict(list(shops.items())[:10])}
        for held in (True, False):
            found: list[str] = []
            v.QUARANTINE.clear()
            if held:
                v.QUARANTINE["cotedazur_prices"] = dict(list(shops.items())[10:])
            v._validate_doc("cotedazur_prices", {"shops": shops}, old, found)
            self.assertEqual(any("店舗数が異常に増加" in issue for issue in found), not held, found[:2])


class LabelTest(unittest.TestCase):
    LABELS = ["通常料金", "本日～12月3日までの料金", "本日～11月23日、27日～29日の料金", "12月11日、14日～17日", "12月26日～1月3日",
              "1月12日以降の料金", "1月9日～1月11日", "12月26日～27日、31日", "12/26～1/3", "12月5日 ～ 6日", "11月24日〜26日",
              "年末年始", "本日まで", "12月5日まで", "13月1日", "2月30日", "", "12月5日～以降", "本日", "31日", "12月18日～25日以降"]

    @unittest.skipUnless(NODE, "cotedazur.mjs の parseLabel に node が要ります")
    def test_same_answer_as_the_v3_converter(self):
        ref = date(2026, 12, 12)
        labels = self.LABELS + [plan["label_name"] for plan in HELD["price_plan"]]
        script = ("const [url, ref, labels] = process.argv.slice(1); const m = await import(url);"
                  "console.log(JSON.stringify(JSON.parse(labels).map((x) => m.parseLabel(x, ref))));")
        shown = subprocess.run([NODE, "--input-type=module", "-e", script, (ROOT / "scripts" / "v3" / "cotedazur.mjs").as_uri(),
                                ref.isoformat(), json.dumps(labels)], capture_output=True, check=True)
        for label, theirs in zip(labels, json.loads(shown.stdout)):
            with self.subTest(label=label):
                ours = periods.parse_label(label, ref)
                if ours == "regular":
                    self.assertEqual(theirs, {"regular": True})
                    continue
                expected = None if theirs is None else [
                    (ref if r["from"] == "TODAY" else date.fromisoformat(r["from"]), date.fromisoformat(r["to"]) if r["to"] else None)
                    for r in theirs["ranges"]]
                self.assertEqual(ours, expected)

    def test_price_fields_are_the_ones_the_check_reads(self):
        self.assertEqual(periods.FIELD.pattern, v.COTE_PRICE_FIELD.pattern)


if __name__ == "__main__":
    unittest.main()
