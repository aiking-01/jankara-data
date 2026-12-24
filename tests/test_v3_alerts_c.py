"""v3 の崩れの知らせ（validate_data.py の _v3_watch_name）: 壊れと記録されたままの状態から抜ける・期間の崩れの中の壊れ・
期間の終わり・金額のある店が少ない名前。状態の形と店数はカラオケ館・メガビッグ・うたひろの公開の記録に合わせている。"""
import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import validate_data as v  # noqa: E402

TODAY = date(2026, 12, 24)


def rows(*groups):
    """(reason または "priced", 店数) の並びから行を作る。id は並びの順。"""
    reasons = [reason for reason, count in groups for _ in range(count)]
    return [{"id": i, "status": "priced"} if reason == "priced" else {"id": i, "status": "unknown", "reason": reason}
            for i, reason in enumerate(reasons)]


def run(name, now, before, old, today=TODAY):
    """run_v3_validation の 1 名前分の呼び方（前回の公開との大きな変化 swing も同じ条件で作る）。"""
    report = v.V3Report()
    priced = sum(1 for row in now if row["status"] == "priced")
    was = sum(1 for row in before if row["status"] == "priced")
    low, high = v.V3_PRICED_SWING
    swing = None
    if was >= v.V3_WATCH_LEAST and (priced < was * low or priced > was * high + 10):
        swing = (f"v3/{name}: 金額のある店の数が前回の公開から大きく変わりました（{was} → {priced}）", priced < was)
    watched = v._v3_watch_good(old)
    messages = v._v3_price_alerts(name, now, None, watched["priced"] if watched else None)
    state = v._v3_watch_name(report, name, now, before, messages, swing, old, today)
    return report, state


def moved(before, *changes):
    """before の写しで、(id の並び, 理由か "priced") の順に店の理由を変えたもの。"""
    now = {row["id"]: dict(row) for row in before}
    for ids, reason in changes:
        for i in ids:
            now[i] = {"id": i, "status": "priced"} if reason == "priced" else {"id": i, "status": "unknown", "reason": reason}
    return list(now.values())


def flow(name, bodies, old=None, start=TODAY):
    """本体を 1 日ずつ流し、各日の (::error:: があるか, 状態) を返す。bodies の先頭は前回の公開。"""
    days = []
    for number, (before, now) in enumerate(zip(bodies, bodies[1:])):
        report, old = run(name, now, before, old, start + timedelta(days=number))
        days.append((bool(report.alerts), old))
    return days


def errors(days):
    return [alert for alert, _ in days]


def collapsed(good, cause="broken", broken=0):
    return {"collapse": {"cause": cause, "since": "2026-12-11", "runs": 18, "last": "2026-12-23", "broken": broken},
            "good": good}


KAN_GOOD = {"day": "2026-12-05", "priced": 172, "unknown": {"unreadable": 23}}
KAN_NOW = (("priced", 1), ("contact_only", 189), ("unreadable", 4), ("notice_unclear", 1))
MEGABIG_GOOD = {"day": "2026-12-03", "priced": 1, "unknown": {"not_collected": 1, "period_no_table": 7, "unreadable": 2}}
MEGABIG_NOW = (("unreadable", 5), ("period_no_table", 5), ("not_collected", 1))


class StuckBrokenTests(unittest.TestCase):
    def test_broken_record_with_zero_broken_shops_becomes_a_warning(self):
        now = rows(*KAN_NOW)
        report, state = run("kan", now, now, collapsed(KAN_GOOD))
        self.assertEqual(report.alerts, [])
        self.assertIn("期間・告知", report.warnings[0])
        self.assertEqual(state["collapse"]["cause"], "period")
        self.assertEqual({key: state["good"][key] for key in KAN_GOOD}, KAN_GOOD)

    def test_zero_record_is_not_enough_when_broken_shops_grew(self):
        now = rows(("priced", 1), ("contact_only", 160), ("unreadable", 34))
        report, _ = run("kan", now, now, collapsed(KAN_GOOD))
        self.assertTrue(report.alerts)

    def test_recorded_broken_shops_still_alert_every_run(self):
        now = rows(*MEGABIG_NOW)
        old = collapsed(MEGABIG_GOOD, broken=3)
        for day in range(3):
            report, old = run("megabig", now, now, old, TODAY + timedelta(days=day))
            self.assertIn("主な理由は壊れによる不明", report.alerts[0])
            self.assertEqual(old["collapse"]["cause"], "broken")


class BreakageInsidePeriodCollapseTests(unittest.TestCase):
    def test_newly_broken_shops_are_not_hidden_by_the_period_majority(self):
        before = rows(*KAN_NOW)
        # 前からの unreadable が告知に移ると、good との差は増えないまま別の店が壊れうる
        now = [dict(row) for row in before]
        for row in now[1:13]:
            row["reason"] = "unreadable"
        report, state = run("kan", now, before, collapsed(KAN_GOOD, "period"))
        self.assertIn("壊れの理由になった店が 11 店", report.alerts[0])
        self.assertEqual(state["collapse"]["cause"], "broken")

    def test_a_couple_of_new_unreadable_shops_stay_a_warning(self):
        before = rows(*KAN_NOW)
        now = [dict(row) for row in before]
        for row in now[1:3]:
            row["reason"] = "unreadable"
        report, _ = run("kan", now, before, collapsed(KAN_GOOD, "period"))
        self.assertEqual(report.alerts, [])

    def test_period_start_alerts_once_then_warns(self):
        before = rows(("priced", 172), ("unreadable", 23))
        now = rows(("priced", 1), ("contact_only", 189), ("unreadable", 5))
        report, state = run("kan", now, before, {"good": KAN_GOOD})
        self.assertTrue(report.alerts)
        report, state = run("kan", now, now, state, TODAY + timedelta(days=1))
        self.assertEqual(report.alerts, [])
        self.assertTrue(report.warnings)


class PeriodEndTests(unittest.TestCase):
    def test_prices_returning_after_the_period_are_only_a_warning(self):
        before = rows(*KAN_NOW)
        now = rows(("priced", 172), ("unreadable", 23))
        report, state = run("kan", now, before, collapsed(KAN_GOOD, "period"), date(2027, 1, 12))
        self.assertEqual(report.alerts, [])
        self.assertIn("戻りました", report.warnings[0])
        self.assertNotIn("collapse", state)

    def test_partial_return_with_the_same_unreadable_shops_is_not_broken(self):
        before = rows(*KAN_NOW)
        now = rows(("priced", 60), ("contact_only", 112), ("unreadable", 23))
        report, state = run("kan", now, before, collapsed(KAN_GOOD, "period"), date(2027, 1, 4))
        self.assertEqual(report.alerts, [])
        self.assertEqual(state["collapse"]["cause"], "period")

    def test_shops_broken_while_returning_are_alerted(self):
        before = rows(*KAN_NOW)
        now = rows(("priced", 100), ("unreadable", 95))
        report, state = run("kan", now, before, collapsed(KAN_GOOD, "period"), date(2027, 1, 12))
        self.assertIn("壊れの理由の店が", report.alerts[0])
        self.assertEqual((state["collapse"]["cause"], state["good"]["priced"]), ("broken", 172))
        for day in range(13, 16):  # 直っていないあいだは、閉じずに毎回知らせる
            report, state = run("kan", now, now, state, date(2027, 1, day))
            self.assertTrue(report.alerts)
        fixed = moved(now, (range(100, 172), "priced"))
        report, state = run("kan", fixed, now, state, date(2027, 1, 16))
        self.assertEqual(report.alerts, [])
        self.assertNotIn("collapse", state)


class BrokenShopsByIdTests(unittest.TestCase):
    """壊れた店を店数の差し引きでなく id で見分ける。カラオケ館の形（0〜171 は金額あり、172〜194 はふだんから unreadable）"""
    normal = rows(("priced", 172), ("unreadable", 23))
    period = moved(normal, (range(1, 191), "contact_only"))  # 期間の間。ふだんから unreadable の 19 店も告知の理由になる

    def test_breakage_keeps_alerting_while_steady_shops_hide_it(self):
        broken = moved(self.period, (range(1, 16), "unreadable"))  # 壊れは 19 店で、ふだんの 23 店より少ない
        days = flow("kan", [self.normal, self.normal, self.period, self.period, broken, broken, broken, self.period])
        self.assertEqual(errors(days), [False, True, False, True, True, True, False])
        self.assertEqual(days[5][1]["collapse"]["broken"], 15)
        self.assertEqual(days[6][1]["collapse"]["cause"], "period")

    def test_breakage_keeps_alerting_from_the_state_without_ids(self):
        before = rows(*KAN_NOW)
        broken = moved(before, (range(1, 16), "unreadable"))
        days = flow("kan", [before, broken, broken, broken], collapsed(KAN_GOOD))
        self.assertEqual(errors(days), [True, True, True])

    def test_breakage_on_the_first_day_of_a_notice_keeps_alerting(self):
        # まねきねこの形: 金額のあった 140 店が壊れ、120 店と、前から unreadable の 200 店が告知の理由になる
        normal = rows(("priced", 405), ("unreadable", 227))
        broken = moved(normal, (range(140), "unreadable"), (range(140, 260), "notice_unclear"), (range(405, 605), "notice_unclear"))
        days = flow("maneki", [normal, normal, broken, broken, broken, broken])
        self.assertEqual(errors(days), [False, True, True, True, True])
        self.assertEqual(days[-1][1]["collapse"]["broken"], 140)

    def test_one_returned_price_does_not_excuse_breakage(self):
        broken = moved(self.period, ([1], "priced"), (range(2, 20), "unreadable"))
        self.assertEqual(errors(flow("kan", [self.normal, self.normal, self.period, self.period, broken, broken])),
                         [False, True, False, True, True])
        before = rows(*KAN_NOW)  # id の無い古い状態からも同じ
        broken = moved(before, ([1], "priced"), (range(2, 20), "unreadable"))
        self.assertEqual(errors(flow("kan", [before, broken, broken], collapsed(KAN_GOOD, "period"))), [True, True])

    def test_shops_breaking_little_by_little_are_alerted(self):
        for first, old in ((self.period, None), (rows(*KAN_NOW), collapsed(KAN_GOOD, "period"))):
            bodies = [first]
            for step in range(8):
                bodies.append(moved(bodies[-1], (range(1 + step * 8, 9 + step * 8), "unreadable")))
            if old is None:
                old = flow("kan", [self.normal, self.normal, self.period, self.period])[-1][1]
            self.assertEqual(errors(flow("kan", bodies, old)), [False] + [True] * 7)

    def test_steady_unreadable_shops_coming_back_first_are_not_broken(self):
        back = moved(self.period, (range(172, 190), "unreadable"))
        days = flow("kan", [self.normal, self.normal, self.period, self.period, back, back, self.normal])
        self.assertEqual(errors(days), [False, True, False, False, False, False])
        self.assertNotIn("collapse", days[-1][1])

    def test_return_in_two_steps_is_a_warning_up_to_the_count_before(self):
        half = moved(self.period, (range(1, 90), "priced"))
        days = flow("kan", [self.normal, self.normal, self.period, self.period, half, half, self.normal])
        self.assertEqual(errors(days), [False, True, False, False, False, False])
        self.assertNotIn("returning", days[-1][1])
        old = days[3][1]
        more = moved(self.normal, (range(172, 195), "priced"))  # 崩れの前（172 店）より多い増えは、今までどおり知らせる
        self.assertEqual(errors(flow("kan", [half, more], old)), [True])
        self.assertEqual(errors(flow("kan", [half, self.normal], old, TODAY + timedelta(days=30))), [True], "期限の後")

    def test_rest_breaking_after_a_half_return_reopens_the_collapse(self):
        half = moved(self.period, (range(1, 90), "priced"))
        broken = moved(half, (range(90, 172), "unreadable"))
        days = flow("kan", [self.normal, self.normal, self.period, half, broken, broken, self.normal])
        self.assertEqual(errors(days), [False, True, False, True, True, False])
        self.assertEqual(days[4][1]["good"]["priced"], 172)

    def test_malformed_ids_are_filled_from_the_previous_publication(self):
        old = {"good": {**KAN_GOOD, "broken_ids": [{"id": 1}]}}
        broken = moved(self.normal, (range(100), "unreadable"))
        state = flow("kan", [self.normal, broken], old)[0][1]
        self.assertEqual(state["good"]["broken_ids"], list(range(172, 195)))
        self.assertEqual(state["collapse"]["broken"], 100)


class SmallNameTests(unittest.TestCase):
    good = {"day": "2026-12-19", "priced": 8, "unknown": {"period_no_table": 51, "unreadable": 7}}

    def test_breakage_of_most_prices_is_alerted_until_fixed(self):
        before = rows(("priced", 8), ("period_no_table", 51), ("unreadable", 7))
        now = rows(("priced", 1), ("unreadable", 7), ("period_no_table", 51), ("unreadable", 7))
        report, state = run("utahiro", now, before, {"good": self.good})
        self.assertIn("壊れで大きく減っています", report.alerts[0])
        self.assertEqual(state["good"]["priced"], 8)
        report, state = run("utahiro", now, now, state, TODAY + timedelta(days=1))
        self.assertTrue(report.alerts)
        self.assertEqual(state["good"]["priced"], 8)

    def test_prices_lost_in_several_steps_are_alerted(self):
        normal = rows(("priced", 8), ("period_no_table", 51), ("unreadable", 7))
        steps = [moved(normal, (range(n), "unreadable")) for n in (4, 6, 7, 7)]
        self.assertEqual(errors(flow("utahiro", [normal, normal, *steps])), [False, True, True, True, True])
        steps = [moved(normal, (range(n), "unreadable")) for n in (3, 5, 5)]  # 8 → 5 → 3: 前回との比べでは半分を超える
        days = flow("utahiro", [normal, normal, *steps])
        self.assertEqual(errors(days), [False, False, True, True])

    def test_breakage_hidden_by_steady_shops_does_not_close_the_next_day(self):
        normal = rows(("priced", 8), ("period_no_table", 51), ("unreadable", 7))
        broken = moved(normal, (range(5), "unreadable"), (range(59, 64), "notice_unclear"))
        days = flow("utahiro", [normal, normal, broken, broken, broken, normal])
        self.assertEqual(errors(days), [False, True, True, True, False])

    def test_drop_by_period_notice_or_closing_is_not_called_broken(self):
        before = rows(("priced", 8), ("period_no_table", 51), ("unreadable", 7))
        for reason in ("period_no_table", "closed", "contact_only"):
            now = rows(("priced", 1), (reason, 7), ("period_no_table", 51), ("unreadable", 7))
            report, state = run("utahiro", now, before, {"good": self.good})
            self.assertEqual(report.alerts, [], reason)
            self.assertNotIn("collapse", state)

    def test_one_priced_shop_lost(self):
        good = {"day": "2026-12-03", "priced": 1, "unknown": {"period_no_table": 7, "unreadable": 3}}
        before = rows(("priced", 1), ("period_no_table", 7), ("unreadable", 3))
        for reason, kind in (("unreadable", "broken"), ("period_no_table", "period")):
            now = rows((reason, 1), ("period_no_table", 7), ("unreadable", 3))
            report, state = run("megabig", now, before, {"good": good})
            self.assertTrue(report.alerts, "金額のある店が 0 になった回は知らせる")
            self.assertEqual(state["collapse"]["cause"], kind)
            report, _ = run("megabig", now, now, state, TODAY + timedelta(days=1))
            self.assertEqual(bool(report.alerts), kind == "broken")


if __name__ == "__main__":
    unittest.main()
