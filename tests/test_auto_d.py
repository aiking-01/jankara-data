"""人の手なしで続くための守りの試験（4）: 今日の金額がある店の数・祝日の一覧と規則の期限・先の日付の試験の日数。通信はしない。

毎日の関門（refresh.yml の Test parsers）で流れるので、日付はどれも固定で渡し、今日の日付・実データ・実ファイルの期限に依らない。
"""
from __future__ import annotations

import contextlib
import io
import json
import lzma
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import monitor_freshness as monitor  # noqa: E402
import price_ledger as ledger  # noqa: E402
import today_prices  # noqa: E402
import validate_data as v  # noqa: E402

NODE = shutil.which("node")
FIXED = ROOT / "tests" / "fixtures" / "v3" / "policies_fixed.json"
JST = timezone(timedelta(hours=9))
HOLIDAYS = {2026: ["2026-11-03", "2026-11-23"], 2027: ["2027-01-01", "2027-01-11"], 2028: ["2028-01-01"]}
COMMON = [{"kind": "settings", "horizon_days": 60, "stale_days": 14},
          {"kind": "seasons", "seasons": [{"id": "nenmatsu", "label": "年末年始", "from": "12-29", "to": "01-03"}]},
          *({"kind": "holidays", "year": year, "dates": dates} for year, dates in HOLIDAYS.items()),
          {"kind": "chain", "name": "jankara", "rules": {"day_precedence": "unknown"}}]


def unit(*rows, **extra):
    return {"kind": "unit", "name": "30分", "unit": 30, "rows": [{"days": list(days), "prices": list(prices)} for days, prices in rows], **extra}


def shop(ident=1, base=0, periods=(), plans=None, seasons=None, **extra):
    """通常の表 0 と期間の表 1 を持つ店。periods は (始まり, 終わり, 表)。"""
    regular = {"base": base, "periods": [{"from": a, "to": b, "table": table} for a, b, table in periods]}
    if seasons:
        regular["seasons"] = seasons
    plans = plans or [unit((["rest"], [100, 200]))]
    return {"id": ident, "status": "priced", "schedule": {"regular": regular},
            "tables": [{"customers": ["会員", "一般"], "plans": plans}] * 2, **extra}


def why(row, day, seen=None, common=None, today=None):
    day = date.fromisoformat(day)
    seen = date.fromisoformat(seen) if seen else day
    return today_prices.price_on(row, day, seen, today or max(day, seen), common or today_prices.Common(COMMON), "jankara")


class PriceOnTests(unittest.TestCase):
    """その日の 30 分の金額があるか（SPEC 9.3・9.4 と同じ決まり）。"""

    def test_the_last_day_of_a_period_and_the_day_after(self):
        row = shop(base="?", periods=[("2026-12-18", "2027-01-12", 1)], seasons=["nenmatsu"])
        self.assertEqual(why(row, "2027-01-12"), "")
        self.assertEqual(why(row, "2027-01-13"), "base_unknown")
        self.assertEqual(why(row, "2026-12-17"), "base_unknown")

    def test_a_special_period_without_a_table_has_no_price_even_with_a_regular_table(self):
        row = shop(periods=[("2026-12-05", "2026-12-06", "?")])
        self.assertEqual([why(row, day) for day in ("2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07")],
                         ["", "period_unknown", "period_unknown", ""])
        row["schedule"]["regular"]["periods"][0]["reason"] = "calendar_end"
        self.assertEqual(why(row, "2026-12-05"), "calendar_end")

    def test_new_year_needs_a_period_or_the_shops_own_word(self):
        days = ("2026-12-28", "2026-12-29", "2027-01-03", "2027-01-04")
        self.assertEqual([why(shop(), day) for day in days], ["", "season_unconfirmed", "season_unconfirmed", ""])
        self.assertEqual([why(shop(seasons=["nenmatsu"]), day) for day in days], [""] * 4)
        self.assertEqual(why(shop(periods=[("2026-12-29", "2027-01-03", 1)]), "2026-12-31"), "")

    def test_unreadable_cells_other_plans_and_old_checks_are_not_prices(self):
        weekend = [unit((["rest"], [100, 200]), (["sat", "sun", "hol"], ["?", None]))]
        self.assertEqual([why(shop(plans=weekend), day) for day in ("2026-12-04", "2026-12-05", "2026-11-23")],
                         ["", "cell_unknown", "cell_unknown"])
        self.assertEqual(why(shop(plans=[{**unit((["rest"], [900, 900])), "kind": "free"}]), "2026-12-04"), "no_unit")
        self.assertEqual(why(shop(plans=[unit((["rest"], [100, 200]), conditions=[{"code": "coupon"}])]), "2026-12-04"), "no_unit")
        self.assertEqual(why(shop(plans=[unit((["rest"], [100, 200]), last_entry="?")]), "2026-12-04"), "cell_unknown")
        # 祝日と曜日の優先が分からず 2 つの行が当たりうる日は、どちらの行にも金額があるときだけ
        for sunday, expected in ((500, ""), ("?", "cell_unknown")):
            both = shop(plans=[unit((["sun"], [sunday, sunday]), (["pre_hol"], [300, 400]))])
            self.assertEqual(why(both, "2026-11-22"), expected)
        self.assertEqual(why(shop(), "2026-12-15", seen="2026-12-01"), "")
        self.assertEqual(why(shop(), "2026-12-16", seen="2026-12-01"), "stale")
        self.assertEqual(why(shop(), "2027-01-31", seen="2026-12-01", today=date(2026, 12, 1)), "beyond_horizon")
        self.assertEqual(why({"id": 1, "status": "priced"}, "2026-12-04"), "shape")
        # 金額の決まらない料金が必ず掛かる店・その日が休みの店
        fee = {"code": "other", "per": "person_visit", "amount": "?"}
        self.assertEqual(why(shop(fees=[fee]), "2026-12-04"), "cell_unknown")
        self.assertEqual(why(shop(fees=[{**fee, "when": {"people": 1}}]), "2026-12-04"), "")
        closed = shop(hours={"week": {"fri": None, "sat": "?"}})
        self.assertEqual([why(closed, day) for day in ("2026-12-04", "2026-12-05")], ["closed", ""])

    def test_holiday_hours_and_dated_closures_come_before_the_weekday(self):
        open_ = ["11:00", "29:00"]
        # 2026-11-22 は祝前日の日曜、11-23 は祝日の月曜
        for key, day, weekday in (("hol", "2026-11-23", "mon"), ("pre_hol", "2026-11-22", "sun")):
            self.assertEqual(why(shop(hours={"week": {weekday: open_, key: None}}), day), "closed", key)
            self.assertEqual(why(shop(hours={"week": {weekday: None, key: open_}}), day), "", key)
        hours = {"week": {"fri": open_, "sat": None}, "overrides": [{"from": "2026-12-04", "to": "2026-12-04", "hours": None},
                                                                   {"from": "2026-12-05", "to": "2026-12-05", "hours": open_}]}
        self.assertEqual([why(shop(hours=hours), day) for day in ("2026-12-04", "2026-12-05", "2026-12-11", "2026-12-12")],
                         ["closed", "", "", "closed"])

    def test_first_charges_overlapping_fees_and_plans_for_three_or_more(self):
        first = unit((["rest"], [100, 200]))
        first["rows"][0]["first"] = ["?", "?"]
        self.assertEqual(why(shop(plans=[first]), "2026-12-04"), "cell_unknown")
        first["rows"][0]["first"] = [300, 400]
        self.assertEqual(why(shop(plans=[first]), "2026-12-04"), "")
        # 2 つの料金が同時に掛かる店は、両方を足すと書いてあるときだけ金額が決まる
        fees = [{"code": "other", "per": "person_visit", "amount": amount} for amount in (100, 200)]
        self.assertEqual(why(shop(fees=fees), "2026-12-04"), "cell_unknown")
        self.assertEqual(why(shop(fees=fees, fee_overlap="unknown"), "2026-12-04"), "cell_unknown")
        self.assertEqual(why(shop(fees=fees, fee_overlap="sum"), "2026-12-04"), "")
        self.assertEqual([why(shop(plans=[unit((["rest"], [100, 200]), people_min=least)]), "2026-12-04") for least in (2, 3)], ["", "no_unit"])

    def test_the_chains_own_day_precedence_is_used(self):
        # 祝前日の日曜: チェーンの優先が祝前日なら、読めない日曜の行は使わない。優先が分からなければ両方が当たりうる
        row = shop(plans=[unit((["sun"], ["?", "?"]), (["pre_hol"], [300, 400]))])
        day = date(2026, 11, 22)
        for rule, expected in ({"v": [["pre_hol"], ["hol"], list(today_prices.WEEK)]}, ""), ("unknown", "cell_unknown"):
            common = today_prices.Common([*COMMON[:-1], {"kind": "chain", "name": "jankara", "rules": {"day_precedence": rule}}])
            self.assertEqual(today_prices.price_on(row, day, day, day, common, "jankara"), expected)

    def test_a_period_that_could_be_either_of_two_tables_needs_a_price_in_both(self):
        row = shop(periods=[("2026-12-05", "2026-12-06", [0, 1])])
        self.assertEqual(why(row, "2026-12-05"), "")
        row["tables"] = [row["tables"][0], {"customers": ["会員", "一般"], "plans": [unit((["rest"], ["?", "?"]))]}]
        self.assertEqual(why(row, "2026-12-05"), "cell_unknown")

    @unittest.skipUnless(NODE, "node が要ります")
    def test_the_day_rules_are_the_same_as_the_converters(self):
        """日の属性と行の選び方が、変換の手本（scripts/v3/lib.mjs の dateAttrs・pickRows）と同じ。"""
        rows = [{"n": 0, "days": ["rest"]}, {"n": 1, "days": ["fri", "sat", "pre_hol"]}, {"n": 2, "days": ["sun", "hol"]}, {"n": 3, "days": ["mid3"]}]
        orders = [[["hol"], list(today_prices.WEEK)], [["pre_hol"], ["hol"], list(today_prices.WEEK)]]
        days = [(date(2026, 10, 30) + timedelta(days=n)).isoformat() for n in range(90)]
        code = ("import { readFileSync } from 'node:fs'; import { pathToFileURL } from 'node:url';"
                "const { lib, rows, orders, days, holidays } = JSON.parse(readFileSync(0, 'utf8'));"
                "const L = await import(pathToFileURL(lib).href); const set = new Set(holidays);"
                "console.log(JSON.stringify(days.map((d) => { const a = L.dateAttrs(d, set); return [[...a].sort(), orders.map((o) => {"
                "const p = L.pickRows(rows, a, o); return [...p.chosen, ...p.extra].map((r) => r.n).sort(); })]; })));")
        payload = {"lib": str(ROOT / "scripts" / "v3" / "lib.mjs"), "rows": rows, "orders": orders, "days": days,
                   "holidays": [day for dates in HOLIDAYS.values() for day in dates]}
        proc = subprocess.run([NODE, "--input-type=module", "-e", code], input=json.dumps(payload), capture_output=True, text=True,
                              encoding="utf-8", timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        common = today_prices.Common(COMMON)
        for day, (attrs, picks) in zip(days, json.loads(proc.stdout)):
            [mine] = common.attrs(date.fromisoformat(day))
            self.assertEqual((day, sorted(mine)), (day, attrs))
            self.assertEqual((day, [sorted(row["n"] for row in today_prices.picked(rows, mine, order)) for order in orders]), (day, picks))


@unittest.skipUnless(NODE, "node が要ります")
class SoloCopyExpiryTests(unittest.TestCase):
    """ジャンカラの 1 名様の表: 規則 solo: overlay の根拠の期限が切れた後に読んだ店では、通常の表から写した金額を確定にしない（SPEC 5.8）。"""

    CODE = """
import { readFileSync } from 'node:fs'; import { pathToFileURL } from 'node:url';
const { script, cases } = JSON.parse(readFileSync(0, 'utf8'));
const J = await import(pathToFileURL(script).href);
console.log(JSON.stringify({ rule: J.jankaraSoloRule(), rows: cases.map(({ shop, ...options }) => J.convertShop(shop, options)) }));
"""
    RULE = {"v": "overlay", "expires": "2027-05-31"}

    @classmethod
    def setUpClass(cls):
        source = json.loads((ROOT / "tests/fixtures/v3/jankara/source_shops.json").read_text(encoding="utf-8"))
        # 告知の日付の読み方と混ざらないよう、告知の無い店にする
        cls.shops = {shop["id"]: {**shop, "alerts": [], "alert_texts": []} for shop in source["shops"]}

    def convert(self, *cases):
        payload = {"script": str(ROOT / "scripts" / "v3" / "jankara.mjs"), "cases": cases}
        proc = subprocess.run([NODE, "--input-type=module", "-e", self.CODE], input=json.dumps(payload), capture_output=True, text=True,
                              encoding="utf-8", timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def case(self, shop, read, today="2027-06-10", **extra):
        at = int(datetime.fromisoformat(read + "T12:00:00+09:00").timestamp())
        return {"shop": {**shop, "checked_at": at, "changed_at": 0}, "today": today, "soloRule": self.RULE, **extra}

    def tables(self, row, day="2027-06-10"):
        """(通常の表, 1 名様の表か "?") の、その日に使う方。"""
        self.assertEqual(row["status"], "priced", row)
        found = []
        for part in ("regular", "solo"):
            schedule = row["schedule"][part]
            number = next((item["table"] for item in schedule["periods"] if (item["from"] or "") <= day <= (item["to"] or "9999")), schedule["base"])
            found.append(number if number == "?" else row["tables"][number])
        return found

    @staticmethod
    def cells(table):
        return {(plan["group"], plan["name"], plan.get("band")): [cell for row in plan["rows"] for cell in row["prices"]] for plan in table["plans"]}

    def test_only_the_copied_plans_become_unknown_after_the_expiry(self):
        for ident in (4, 25, 56, 274):  # 1 名様の欄が一部の時間帯だけの店
            shop = self.shops[ident]
            own = {table["band"] for table in shop["solo"]}
            before, after = self.convert(self.case(shop, "2027-05-31"), self.case(shop, "2027-06-01"))["rows"]
            (regular, solo), (regular_after, solo_after) = self.tables(before), self.tables(after)
            self.assertEqual(regular, regular_after, ident)
            old, new = self.cells(solo), self.cells(solo_after)
            self.assertEqual(set(old), set(new), ident)
            copied = [key for key in old if key[0] not in own]
            self.assertTrue(copied, ident)
            for key in old:
                if key[0] in own:
                    self.assertEqual(old[key], new[key], (ident, key))
                else:
                    self.assertEqual(old[key], self.cells(regular)[key], (ident, key))  # 期限までは今までどおり写す
                    self.assertEqual(set(new[key]), {"?"}, (ident, key))

    def test_a_partly_copied_band_is_unknown_too(self):
        # 欄の名前が違い、欄の中の 1 つのプランだけが 1 名様の欄にある形（残りのプランは写し）
        shop = json.loads(json.dumps(self.shops[4]))
        target = next(table for table in shop["regular"] if table["band"] not in {item["band"] for item in shop["solo"]} and len(table["plans"]) > 1)
        shop["solo"].append({**target, "band": "別の欄", "plans": target["plans"][:1]})
        before, after = self.convert(self.case(shop, "2027-05-31"), self.case(shop, "2027-06-01"))["rows"]
        old, new = (self.cells(self.tables(row)[1]) for row in (before, after))
        rest = [key for key in old if key[0] == target["band"]]
        self.assertEqual(len(rest), len(target["plans"]) - 1)
        for key in rest:
            self.assertNotEqual(set(old[key]), {"?"})
            self.assertEqual(set(new[key]), {"?"})

    def test_period_tabs_follow_the_same_expiry(self):
        def tabbed(shop, solo):
            tabs = [{"label": "6/30まで", "from": None, "to": "2027-06-30", "regular": shop["regular"], "solo": solo}]
            return {**shop, "period_tables": tabs, "unperiod_tables": {"regular": [], "solo": []}}
        some, none = tabbed(self.shops[4], self.shops[4]["solo"]), tabbed(self.shops[4], [])
        rows = self.convert(*(self.case(shop, read) for shop in (some, none) for read in ("2027-05-31", "2027-06-01")))["rows"]
        some_before, some_after, none_before, none_after = (self.tables(row)[1] for row in rows)
        copied = [key for key in self.cells(some_before) if key[0] != "昼"]
        self.assertTrue(copied)
        for key in copied:
            self.assertNotIn("?", self.cells(some_before)[key])
            self.assertEqual(set(self.cells(some_after)[key]), {"?"})
        # 1 名様の欄がどこにも無い記録で通常の表を使う根拠も、同じ規則
        self.assertEqual(none_before, self.tables(rows[2])[0])
        self.assertEqual(none_after, "?")

    def test_the_output_follows_the_day_the_shop_was_read_not_the_day_of_conversion(self):
        for read in ("2027-05-31", "2027-06-01"):
            rows = self.convert(*(self.case(self.shops[4], read, today) for today in ("2027-05-31", "2027-06-01", "2027-12-31")))["rows"]
            self.assertEqual(rows[0], rows[1])
            self.assertEqual(rows[0], rows[2])

    def test_a_shop_whose_page_did_not_change_expires_too(self):
        # 中身が前と同じ回は、元データの checked_at が前のまま戻る（select_changes.py）。確かめた日は source/seen.json にだけ残る
        seen = [int(datetime.fromisoformat(day + "T12:00:00+09:00").timestamp()) for day in ("2027-05-31", "2027-06-01")]
        read = "2027-05-20"
        plain, before, after, late = self.convert(self.case(self.shops[4], read), *(self.case(self.shops[4], read, seenAt=at) for at in seen),
                                                  self.case(self.shops[4], "2027-06-01"))["rows"]
        self.assertEqual(plain, before)
        self.assertNotEqual(before, after)
        self.assertEqual(self.tables(after)[1], self.tables(late)[1])

    def test_the_command_reads_the_seen_file(self):
        code = (ROOT / "scripts" / "v3" / "jankara.mjs").read_text(encoding="utf-8")
        self.assertIn("seen: loadSeen('source/prices.json')", code)
        seen = json.loads((ROOT / "source" / "seen.json").read_text(encoding="utf-8"))
        self.assertTrue(set(seen["files"]["source/prices.json"]) & {str(shop["id"]) for shop in self.shops.values()})

    def test_without_a_proven_overlay_rule_nothing_is_copied(self):
        rules = ("unknown", None, {"v": "same", "expires": "2027-05-31"}, {"v": "overlay"})
        for rule, row in zip(rules, self.convert(*(self.case(self.shops[4], "2026-12-24", soloRule=rule) for rule in rules))["rows"]):
            for key, cells in self.cells(self.tables(row)[1]).items():
                self.assertEqual("?" in cells, key[0] != "昼", (rule, key))

    def test_the_real_rule_is_the_one_in_the_policies_file(self):
        policies = json.loads((ROOT / "data" / "v3" / "policies.json").read_text(encoding="utf-8"))
        rule = policies["chains"]["jankara"]["rules"]["solo"]
        self.assertEqual(self.convert()["rule"], rule)
        if not isinstance(rule, dict) or rule.get("v") != "overlay":
            return
        # 規則を渡さない（本番の）変換も、ファイルの期限の翌日に読んだ店から写さない
        limit = date.fromisoformat(rule["expires"])
        cases = [self.case(self.shops[4], (limit + timedelta(days=shift)).isoformat()) for shift in (0, 1)]
        for case in cases:
            del case["soloRule"]
        before, after = (self.cells(self.tables(row, "2099-01-01")[1]) for row in self.convert(*cases)["rows"])
        copied = [key for key in before if key[0] != "昼"]
        self.assertTrue(all("?" not in before[key] for key in copied))
        self.assertTrue(all(set(after[key]) == {"?"} for key in copied))


class HolidayAndRuleExpiryTests(unittest.TestCase):
    """祝日の一覧（2026〜2028 年）と規則の根拠の期限（2027-05-31・照合は 06-30）が切れたとき。固定の写し policies_fixed.json で確かめる。"""

    def common(self, today):
        """(終了コード, 本体の行か None, 出力)。scripts/v3/common.mjs を、書き出し先だけ変えて流す。"""
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "common.jsonl"
            proc = subprocess.run([NODE, str(ROOT / "scripts" / "v3" / "common.mjs"), "--policies", str(FIXED), "--today", today,
                                   "--out", str(out)], capture_output=True, text=True, encoding="utf-8", timeout=120)
            rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()[1:]] if out.exists() else None
            return proc.returncode, rows, proc.stdout + proc.stderr

    def alerts(self, today):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / v.V3_POLICIES
            target.parent.mkdir(parents=True)
            shutil.copyfile(FIXED, target)
            return v._v3_policy_alerts(Path(folder), date.fromisoformat(today))

    @unittest.skipUnless(NODE, "node が要ります")
    def test_after_the_expiry_no_rule_of_common_keeps_its_value(self):
        # 規則の値で作った本体の金額（ジャンカラの 1 名様の写し）は SoloCopyExpiryTests
        _, before, _ = self.common("2027-05-31")
        code, after, output = self.common("2027-06-01")
        self.assertEqual(code, 0, output)
        rules = {row["name"]: row["rules"] for row in after if row["kind"] == "chain"}
        self.assertTrue(rules)
        for name, chain in rules.items():
            for key, rule in chain.items():
                self.assertEqual((name, key, rule), (name, key, "unknown"))
        self.assertTrue(any(rule != "unknown" for row in before if row["kind"] == "chain" for rule in row["rules"].values()))
        # 規則のほか（祝日・時期・日数）は変わらない
        self.assertEqual([row for row in before if row["kind"] != "chain"], [row for row in after if row["kind"] != "chain"])

    @unittest.skipUnless(NODE, "node が要ります")
    def test_years_are_never_added_and_a_year_outside_the_list_writes_nothing(self):
        code, rows, output = self.common("2028-12-31")
        self.assertEqual(code, 0, output)
        self.assertEqual([row["year"] for row in rows if row["kind"] == "holidays"], [2026, 2027, 2028])
        code, rows, output = self.common("2029-01-01")
        self.assertEqual((code, rows), (1, None))  # 前に公開した common が残る（2029 年は祝日の一覧の外のまま）
        self.assertIn("::error::", output)

    def test_people_are_told_every_day_before_each_expiry(self):
        def told(today, word):
            return any(word in text for text in self.alerts(today))
        rule, holiday, year = "規則の根拠の期限が", "祝日の一覧の照合（2027-06-30）", "2029 年を含みません"
        self.assertFalse(told("2027-04-30", rule))
        for shift in range(31):
            self.assertTrue(told((date(2027, 5, 1) + timedelta(days=shift)).isoformat(), rule), shift)
        self.assertTrue(told("2027-06-01", "規則の根拠の期限を過ぎ"))
        self.assertEqual([told(day, holiday) for day in ("2027-05-30", "2027-05-31", "2027-06-30", "2027-07-01", "2028-06-01")],
                         [False, True, True, True, True])
        # 祝日の一覧の年は、予約の先（60 日）の日が一覧の外に出る 30 日前から
        self.assertEqual([told(day, year) for day in ("2028-10-02", "2028-10-03", "2028-12-31")], [False, True, True])
        self.assertTrue(told("2029-01-01", "今年（2029）が無い"))

    def test_a_day_outside_the_holiday_list_has_a_price_only_when_holidays_do_not_matter(self):
        # 2029-01-08 は、一覧に無い年の月曜。祝日かどうかで金額が変わる店は、金額があると数えない
        day = {"seen": "2029-01-05"}
        split = [unit((["rest"], [100, 200]), (["sat", "sun", "hol"], [300, 400]))]
        self.assertEqual(why(shop(plans=split), "2029-01-08", **day), "holiday_unlisted")
        self.assertEqual(why(shop(plans=[unit((["rest"], [100, 200]))]), "2029-01-08", **day), "")
        self.assertEqual(why(shop(plans=split), "2028-01-17", seen="2028-01-17"), "")  # 一覧の中の年
        # 1/1 の前日（祝前日かどうかが、一覧の外の年で決まる）
        eve = [unit((["rest"], [100, 200]), (["pre_hol"], [300, 400]))]
        self.assertEqual(why(shop(plans=eve, seasons=["nenmatsu"]), "2028-12-31"), "holiday_unlisted")


class TodayCountTests(unittest.TestCase):
    """チェーンごとの数と、知らせる境（元データが新しいのに 0 になったチェーンだけ）。"""

    def count(self, rows, seen, today):
        return today_prices.count_today(rows, [date.fromisoformat(day) for day in seen], date.fromisoformat(today),
                                        today_prices.Common(COMMON), "jankara")

    def test_the_drop_at_the_end_of_a_period_is_visible_but_not_an_alert(self):
        rows = [shop(n, base="?", periods=[("2026-12-04", "2027-01-12", 1)], seasons=["nenmatsu"]) for n in range(30)] + [shop(99)]
        counts = self.count(rows, ["2027-01-13"] * 31, "2027-01-13")
        self.assertEqual((counts["rows"], counts["today"], counts["held"], counts["why"]), (31, 1, 0, {"base_unknown": 30}))
        self.assertIsNone(today_prices.alert("X", counts))  # 1 店でも残っていれば表示だけ
        text = today_prices.markdown({"X": counts, "Y": None})
        self.assertIn("| X | 31 | 1 | 0 | 期間の外で通常の表が無い 30 |", text)
        self.assertIn("| Y | - |", text)

    def test_the_same_body_read_as_yesterday_is_not_shown_as_yesterdays_count(self):
        # 取り直した店の本体は、読んだ日より前が不明。その本体をきのうの日付で読んだ数は、きのう配った数ではない
        rows = [shop(n, base="?", periods=[(None, "2027-01-13", "?"), ("2027-01-14", "2027-02-10", 1)]) for n in range(12)]
        counts = self.count(rows, ["2027-01-14"] * 12, "2027-01-14")
        self.assertEqual((counts["today"], "yesterday" in counts), (12, False))
        self.assertNotIn("きのう", today_prices.markdown({"X": counts}))
        gone = self.count([shop(n, base="?", periods=[(None, "2027-01-13", "?")]) for n in range(12)], ["2027-01-14"] * 12, "2027-01-14")
        self.assertNotIn("きのう", today_prices.alert("X", gone))

    def test_a_chain_whose_tables_are_all_gone_stays_in_the_table_as_zero(self):
        common = today_prices.Common(COMMON)
        gone = today_prices.count_today([], [], date(2027, 1, 14), common, "jankara", 212)
        never = today_prices.count_today([], [], date(2027, 1, 14), common, "jankara")
        text = today_prices.markdown({"X": gone, "Y": never})
        self.assertIn("| X | 0 | 0 | 212 |  |", text)
        self.assertNotIn("| Y |", text)
        self.assertIsNone(today_prices.alert("X", gone))  # 表の数の減りは price_watch が前の公開と比べて知らせる

    def test_zero_is_an_alert_only_when_the_pages_were_read_after_the_price_was_gone(self):
        rows = [shop(n, base="?", periods=[("2026-12-04", "2027-01-12", 1)], seasons=["nenmatsu"]) for n in range(10)]
        read_after = self.count(rows, ["2027-01-13"] * 10, "2027-01-14")
        self.assertIn("X: 金額の表がある 10 店のどれにも、今日の 30 分の金額がありません", today_prices.alert("X", read_after))
        # 期間の境の後にまだ取り直していないだけの日（どのチェーンも期間が変わるたびに起きる）は知らせない
        self.assertIsNone(today_prices.alert("X", self.count(rows, ["2027-01-12"] * 10, "2027-01-13")))
        # 確かめたのが古い（取りに行けていない。鮮度の検査が別に知らせる）・店が少ない
        self.assertIsNone(today_prices.alert("X", self.count(rows, ["2027-01-13"] * 10, "2027-01-17")))
        self.assertIsNone(today_prices.alert("X", self.count(rows[:9], ["2027-01-13"] * 9, "2027-01-14")))
        self.assertIsNone(today_prices.alert("X", self.count([], [], "2027-01-14")))
        self.assertIsNone(today_prices.alert("X", None))

    def test_new_year_days_that_are_unknown_by_rule_are_not_an_alert(self):
        counts = self.count([shop(n) for n in range(20)], ["2026-12-30"] * 20, "2026-12-30")
        self.assertEqual((counts["today"], counts["why"]), (0, {"season_unconfirmed": 20}))
        self.assertIsNone(today_prices.alert("X", counts))


class MonitorTests(unittest.TestCase):
    """台帳と監視が、配っている本体から数えて出す。監視は失敗にしない。"""

    TODAY = date(2027, 1, 14)
    NOW = int(datetime(2027, 1, 14, 5, 0, tzinfo=JST).timestamp())

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.dist = self.root / "dist"
        ended = [shop(n, base="?", periods=[("2026-12-04", "2027-01-12", 1)], seasons=["nenmatsu"]) for n in range(1, 13)]
        self.files = {"common": self.write("common", COMMON, ""), "chains": self.write("chains", [{"id": "be-1", "chain": "ビッグエコー"}], ""),
                      "jankara": self.write("jankara", [*ended, {"id": 90, "status": "unknown", "reason": "unreadable"}, shop(91)], "0" * 13 + "z"),
                      "bigecho": self.write("bigecho", [shop("be-1"), shop("be-9")], "00")}
        self.save()

    def write(self, name, rows, fresh):
        (self.dist / "v3" / "f").mkdir(parents=True, exist_ok=True)
        body = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in [{"format": 3, "name": name}, *rows])
        (self.dist / "v3" / "f" / f"{name}.1.jsonl.xz").write_bytes(lzma.compress(body.encode("utf-8")))
        return {"seq": 1, "count": len(rows), "checked_at": self.NOW - 3600, "fresh": fresh}

    def save(self):
        (self.dist / "v3" / "manifest.json").write_text(json.dumps({"format": 3, "rev": 1, "files": self.files}), encoding="utf-8")

    def report(self, **env):
        printed = io.StringIO()
        clean = {key: value for key, value in os.environ.items() if key != "GITHUB_STEP_SUMMARY"}
        with mock.patch.dict(os.environ, {**clean, **env}, clear=True), contextlib.redirect_stdout(printed):
            monitor.report_today(self.dist, self.NOW)
        return printed.getvalue()

    def test_the_ledger_counts_listed_fresh_priced_shops_only(self):
        doc = ledger.ledger(self.dist / "v3", self.TODAY)
        jankara, bigecho = doc["chains"]["ジャンカラ"]["today"], doc["chains"]["ビッグエコー"]["today"]
        # 確認の古い店（91）・金額の無い店（90）・一覧に無い店（be-9）は入れない
        self.assertEqual((jankara["rows"], jankara["today"], jankara["checked"]), (12, 0, 12))
        self.assertEqual((bigecho["rows"], bigecho["today"]), (1, 1))
        self.assertEqual((jankara["held"], bigecho["held"]), (1, 0))  # 確認の古い店。読めていない店（90）は入れない
        # 先の日・前の日の数も --today で分かる
        self.assertEqual(ledger.ledger(self.dist / "v3", date(2027, 1, 12))["chains"]["ジャンカラ"]["today"]["today"], 12)

    def test_shops_without_a_table_because_of_a_period_or_an_old_check_are_counted_apart(self):
        rows = [shop(1), *({"id": n, "status": "unknown", "reason": reason} for n, reason in
                           enumerate(("period_no_table", "period_undatable", "notice_unclear", "unreadable", "contact_only"), 2))]
        self.files["jankara"] = self.write("jankara", rows, "0" * 6)
        self.save()
        counts = ledger.ledger(self.dist / "v3", self.TODAY)["chains"]["ジャンカラ"]["today"]
        self.assertEqual((counts["rows"], counts["today"], counts["held"]), (1, 1, 3))
        # 全店の確認が古くなった日も、行は消えない
        late = ledger.ledger(self.dist / "v3", date(2027, 3, 1))
        self.assertIn("| ジャンカラ | 0 | 0 | 4 |  |", ledger.today_table(late))

    def test_the_monitor_prints_the_table_records_it_and_warns_only_the_empty_chain(self):
        summary = self.root / "summary.md"
        output = self.report(GITHUB_STEP_SUMMARY=str(summary))
        self.assertIn("2027-01-14 の 30 分の金額がある店", output)
        self.assertIn("| ビッグエコー | 1 | 1 | 0 |  |", output)
        warnings = [line for line in output.splitlines() if line.startswith("::")]
        self.assertEqual(len(warnings), 1, output)
        self.assertTrue(warnings[0].startswith("::warning::v3 の知らせ（失敗にはしません）: ジャンカラ: "), warnings)
        self.assertIn("| ジャンカラ | 12 | 0 | 1 |", summary.read_text(encoding="utf-8"))

    def test_the_monitor_never_fails_because_of_the_count(self):
        (self.dist / "v3" / "f" / "bigecho.1.jsonl.xz").write_bytes(b"broken")
        self.assertIn("::warning::今日の金額がある店を数えられません", self.report())
        del self.files["chains"]
        self.save()
        self.assertIn("::warning::今日の金額がある店を数えられません", self.report())
        shutil.rmtree(self.dist / "v3")
        self.assertEqual(self.report(), "")

    def test_without_the_common_body_the_count_is_unknown_not_zero(self):
        del self.files["common"]
        self.save()
        output = self.report()
        self.assertIn("| ジャンカラ | - | - | - |", output)
        self.assertNotIn("::warning::", output)


# ワークフローの書き方の試験で巡回を止めない（FIXWF-05）。毎日の関門では飛ばし、data-safety.yml・future-tests.yml が流す。
# 関門には PyYAML が無いので、文字のまま読む
@unittest.skipIf(os.environ.get("GITHUB_WORKFLOW") == "Refresh shop data", "ワークフローの作りの試験は、毎日の関門では流さない")
class FutureDaysTests(unittest.TestCase):
    """先の日付の試験（future-tests.yml）の日数: 週に 1 回同じ曜日に動くので、7 の倍数だと、ずらした先の曜日もいつも同じになる。"""

    def setUp(self):
        self.text = (ROOT / ".github" / "workflows" / "future-tests.yml").read_text(encoding="utf-8")
        # 段ごとに分ける（段の名前 → 中身）
        parts = re.split(r"^      - name: (.+)$", self.text, flags=re.M)
        self.steps = dict(zip(parts[1::2], parts[2::2]))

    def days(self, step):
        [found] = re.findall(r"^          FUTURE_DAYS: '([0-9 ]+)'$", self.steps[step], re.M)
        return [int(day) for day in found.split()]

    def test_the_days_reach_different_weekdays_including_the_weekend(self):
        days = self.days("Run tests with the clock moved forward")
        self.assertEqual(len(days), 3)  # 段の打ち切り（120 分）は 3 日数で見積もっている
        self.assertFalse([day for day in days if day % 7 == 0])
        [(hour, weekday)] = re.findall(r"^    - cron: '\d+ (\d+) \* \* (\d)'$", self.text, re.M)
        # 変換と監視の「今日」は日本時間。cron は UTC なので 9 時間進めた曜日で見る（0 は日曜）
        start = int(weekday) + (int(hour) + 9) // 24
        weekdays = {(start + day) % 7 for day in days}
        self.assertEqual(len(weekdays), 3)
        self.assertLessEqual({0, 6}, weekdays, "日本時間の日曜と土曜を含む")
        self.assertGreaterEqual(min(days), 7, "次の週の実行より先を見る")
        self.assertGreaterEqual(max(days), 90)

    def test_the_report_names_the_same_days(self):
        report = self.steps["Report failures and recovery"]
        self.assertEqual(self.days("Run tests with the clock moved forward"), self.days("Report failures and recovery"))
        self.assertIn("先の日付（${days_label} 日後）でも", report)
        # 指定が無いときの日数は、流すスクリプトの既定と同じ
        script = (ROOT / "scripts" / "future_tests.sh").read_text(encoding="utf-8")
        [default] = set(re.findall(r"\$\{FUTURE_DAYS:-([^}]*)\}", report))
        self.assertIn("for days in ${FUTURE_DAYS:-%s}; do" % default, script)


if __name__ == "__main__":
    unittest.main()
