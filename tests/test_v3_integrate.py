"""D4（v3 の組み込み）の試験。通信しない。

- scripts/validate_data.py の --stage v3（build/v3 の検査と、店ごとの修復）
- scripts/monitor_freshness.py の inspect_v3（dist/v3 の完全性と、v2 より v3 が遅れていないか）
- scripts/push_data.sh（v2 の公開の後に v3。v3 が失敗しても v2 は公開する）と refresh.yml・ocr.yml の通知

固定データは schema/v3/examples の本体を一時ディレクトリに写して使う。
"""
from __future__ import annotations

import hashlib
import json
import base64
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "v3"))
import format as v3format  # noqa: E402  scripts/v3/format.py
import monitor_freshness as monitor  # noqa: E402
import validate_data as v  # noqa: E402

EXAMPLES = ROOT / "schema" / "v3" / "examples"
NAMES = ("bigecho", "chains", "common", "cotedazur", "jankara", "kan", "maneki")
TODAY = date(2026, 11, 30)
NOW = 1_796_025_000  # 2026-11-30 日本時間
NODE = shutil.which("node")
BASH = shutil.which("bash")
GIT = shutil.which("git")


def read_rows(path: Path) -> tuple[dict, list]:
    lines = path.read_text(encoding="utf-8").splitlines()
    return json.loads(lines[0]), [json.loads(line) for line in lines[1:]]


def write_rows(path: Path, header: dict, rows: list) -> None:
    path.write_text("".join(v3format.canonical_line(value) for value in [header, *rows]), encoding="utf-8", newline="")


def shift_years(day: str | None, years: int) -> str | None:
    return None if day is None else f"{int(day[:4]) + years}{day[4:]}"


@unittest.skipUnless(NODE, "lib.mjs の検査に node が要ります")
class ValidateV3Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.build = self.root / "build" / "v3"
        self.build.mkdir(parents=True)
        for name in NAMES:
            shutil.copyfile(EXAMPLES / f"{name}.jsonl", self.build / f"{name}.jsonl")

    def check(self, *, repair=True, previous=None):
        return v.run_v3_validation("HEAD", TODAY, repair=repair, root=self.root, previous=previous)

    def edit(self, name: str, ident, change) -> None:
        path = self.build / f"{name}.jsonl"
        header, rows = read_rows(path)
        for row in rows:
            if row["id"] == ident:
                change(row)
        write_rows(path, header, rows)

    def row(self, name: str, ident) -> dict:
        return next(row for row in read_rows(self.build / f"{name}.jsonl")[1] if row["id"] == ident)

    def test_examples_pass(self):
        report = self.check(repair=False)
        self.assertEqual((report.fatal, report.deferred, report.repaired), ([], [], {}))
        self.assertTrue(any(line.startswith("v3/bigecho: 2 行（金額あり 1）") for line in report.summary), report.summary)

    def test_missing_required_name_stops_v3(self):
        for name in v3format.REQUIRED_NAMES:
            (self.build / f"{name}.jsonl").rename(self.build / f"{name}.off")
            report = self.check()
            self.assertTrue(any(issue.startswith(f"v3/{name}: build/v3 に本体がありません") for issue in report.fatal))
            (self.build / f"{name}.off").rename(self.build / f"{name}.jsonl")

    def test_failed_required_converter_with_a_previous_entry_keeps_it(self):
        # PIPE2-03・P2: 必須の名前の変換が落ちても、前回の項目があれば残してほかの名前は公開する（前回が無ければ止める）
        previous = {"manifest": {"files": {name: {"count": 1} for name in v3format.REQUIRED_NAMES}},
                    "body": lambda name: None}
        for name in v3format.REQUIRED_NAMES:
            with self.subTest(name=name):
                (self.build / f"{name}.jsonl").rename(self.build / f"{name}.off")
                (self.build / "convert.json").write_text(json.dumps({"failed": {name: "x"}}), encoding="utf-8")
                report = self.check(previous=previous)
                self.assertEqual(report.fatal, [])
                self.assertTrue(any(m.startswith(f"v3/{name}: 変換に失敗したので") and "前回の項目を残します" in m
                                    for m in report.deferred), report.deferred)
                self.assertTrue(any(m.startswith(f"v3/{name}: build/v3 に本体がありません") for m in self.check().fatal),
                                "前回が無ければ止める")
                (self.build / f"{name}.off").rename(self.build / f"{name}.jsonl")
                (self.build / "convert.json").unlink()

    def test_out_of_range_unit_price_makes_only_that_shop_unknown(self):
        self.edit("bigecho", "be-example", lambda row: row["tables"][0]["plans"][0]["rows"][0]["prices"].__setitem__(0, 2000))
        other = self.row("bigecho", "be-example2")
        strict = self.check(repair=False)
        self.assertTrue(any(issue.startswith("v3/bigecho/be-example: 不自然な金額") for issue in strict.fatal), strict.fatal)
        self.assertEqual(self.row("bigecho", "be-example")["status"], "priced", "修復なしでは書き換えない")

        report = self.check()
        self.assertEqual(report.fatal, [])
        self.assertEqual(report.repaired["bigecho"]["be-example"][0], "implausible")
        fixed = self.row("bigecho", "be-example")
        self.assertEqual({key: fixed[key] for key in ("id", "status", "reason")},
                         {"id": "be-example", "status": "unknown", "reason": "implausible"})
        self.assertIn("2000 円", fixed["detail"])
        self.assertEqual(self.row("bigecho", "be-example2"), other)
        self.assertTrue(any("1 店を今回は金額なしで配ります" in line for line in report.warnings))
        again = self.check(repair=False)  # 書き直した本体は lib の検査に通る
        self.assertEqual((again.fatal, again.deferred), ([], []))

    def test_free_plan_bounds_and_jankara_keeps_shop_info(self):
        def cheap(row):
            plan = next(plan for plan in row["tables"][0]["plans"] if plan["kind"] == "free")
            plan["rows"][0]["prices"][0] = 99
        self.edit("jankara", 4, cheap)
        # 例のジャンカラは金額のある店が 4 番だけなので、外すと金額なしへの崩れになる（崩れは別の試験で確かめる）。
        # 最初の公開で必須の名前の金額のある店が 0 だと止めるので、前回の公開がある回にする
        no_collapse = mock.patch.object(v, "_v3_price_alerts", return_value=[])
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        with no_collapse:
            report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        fixed = self.row("jankara", 4)
        self.assertEqual(fixed["reason"], "implausible")
        for key in ("name", "url", "prefecture", "address", "lat", "lng"):
            self.assertIn(key, fixed)
        self.assertNotIn("tables", fixed)
        with no_collapse:
            self.assertEqual(self.check(repair=False, previous=previous).fatal, [])

    def test_unit_bound_follows_the_unit_length(self):
        plan = {"kind": "unit", "name": "60分", "unit": 60, "rows": [{"prices": [3999]}]}
        row = {"status": "priced", "tables": [{"plans": [plan]}], "schedule": {"regular": {"base": 0}}}
        self.assertEqual(v._v3_row_problems(row, TODAY), [])
        plan["rows"][0]["prices"] = [4000]
        self.assertEqual(v._v3_row_problems(row, TODAY)[0][0], "implausible")
        row = {"status": "priced", "tables": [], "schedule": {"regular": {"base": 0}},
               "fees": [{"per": "person_visit", "amount": 5000}]}
        self.assertEqual(v._v3_row_problems(row, TODAY)[0][0], "implausible")
        row = {"status": "unknown", "reason": "price_hint_only", "price_hint": {"min": 10000, "text": "x"}}
        self.assertEqual(v._v3_row_problems(row, TODAY)[0][0], "implausible")

    def test_period_too_far_ahead_is_period_undatable(self):
        def later(row):
            for period in row["schedule"]["regular"]["periods"]:
                period["from"], period["to"] = shift_years(period["from"], 2), shift_years(period["to"], 2)
        self.edit("bigecho", "be-example", later)
        report = self.check()
        self.assertEqual(report.fatal, [])
        self.assertEqual(self.row("bigecho", "be-example")["reason"], "period_undatable")
        # 今日から 366 日までは通す（来年の告知はありうる）
        self.assertEqual(v._v3_row_problems({"status": "priced", "schedule": {"regular": {"periods": [
            {"from": "2027-12-01", "to": None, "table": "?"}]}}}, TODAY), [])

    def test_row_that_fails_lib_check_is_conversion_error(self):
        self.edit("kan", "kan-example", lambda row: row["tables"][0]["plans"][0]["rows"][0]["prices"].append(100))
        with mock.patch.object(v, "_v3_price_alerts", return_value=[]):  # 例の館は 1 店だけ（崩れは別の試験）
            report = self.check()
        self.assertEqual((report.fatal, report.deferred), ([], []))
        fixed = self.row("kan", "kan-example")
        self.assertEqual((fixed["status"], fixed["reason"]), ("unknown", "conversion_error"))

    def hold(self) -> dict:
        return json.loads((self.build / "hold.json").read_text(encoding="utf-8"))

    def test_too_many_broken_shops_publish_the_new_body_with_those_shops_unknown(self):
        # P2 (a)・POLICY-01: 本体が作れて形の検査に通るなら、異常な店が多すぎても前回の項目に差し替えない。
        # 異常のある店を不明にした新しい本体を公開し、知らせる（partial）。v3 全体も止めない
        def broken(row):
            row["tables"][0]["plans"][0]["rows"][0]["prices"][0] = 2000
        self.edit("bigecho", "be-example", broken)
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            strict = self.check(repair=False)
        self.assertTrue(any(m.startswith("v3/bigecho: 異常のある店が多すぎます") for m in strict.fatal),
                        "修復なしでは今までどおり止める")
        previous = {"manifest": {"files": {"bigecho": {"count": 2}}}, "body": lambda name: None}
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held, report.deferred), ([], {}, []))
        self.assertEqual(self.hold(), {})
        self.assertTrue(any(m.startswith("v3/bigecho: 異常のある店が多すぎます（1 / 2 店") and "前回の項目は残さず" in m
                            for m in report.alerts), report.alerts)
        fixed = self.row("bigecho", "be-example")
        self.assertEqual((fixed["status"], fixed["reason"]), ("unknown", "implausible"), "不自然な金額は配らない")
        self.assertNotIn("tables", fixed)

    def test_too_many_broken_shops_in_a_required_name(self):
        def cheap(row):
            plan = next(plan for plan in row["tables"][0]["plans"] if plan["kind"] == "free")
            plan["rows"][0]["prices"][0] = 99
        self.edit("jankara", 4, cheap)
        # P2 (c): 最初の公開では、外した後に金額のある店が 0 になるので v3 を公開しない
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            report = self.check()
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") and "前回の公開もありません" in m
                            for m in report.fatal), report.fatal)
        self.assertEqual(report.held, {})
        # P2 (a): 前回の公開があれば、前回の項目に差し替えず、異常な店を不明にした新しい本体を公開して知らせる
        shutil.copyfile(EXAMPLES / "jankara.jsonl", self.build / "jankara.jsonl")
        self.edit("jankara", 4, cheap)
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertEqual(self.hold(), {})
        self.assertTrue(any(m.startswith("v3/jankara: 異常のある店が多すぎます") for m in report.alerts), report.alerts)
        self.assertEqual(self.row("jankara", 4)["reason"], "implausible")

    def converter_error(self, row):
        # writeLines（lib.mjs）が変換の時点で置き換えた行の形
        for key in [key for key in row if key != "id"]:
            del row[key]
        row.update(status="unknown", reason="conversion_error", detail="tables[0]: 誤り")

    def test_rows_replaced_by_the_converter_count_toward_the_limit(self):
        # M1SILENT-01: 変換が書く時点で conversion_error にした店も「異常な店が多すぎる」に数える
        # P2 (a): 数えて知らせるが、前回の項目は残さない（新しい本体の不明の店は不明のまま配る）
        self.edit("bigecho", "be-example", self.converter_error)
        self.assertFalse(any("異常のある店が多すぎます" in m for m in self.check().alerts), "上限以下なら知らせない")
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            report = self.check()
        self.assertEqual((report.fatal, report.held), ([], {}))
        alert = next(m for m in report.alerts if m.startswith("v3/bigecho: 異常のある店が多すぎます"))
        self.assertIn("異常のある店が多すぎます（1 / 2 店", alert)
        self.assertIn("変換が conversion_error にした店 1", alert)
        # この検査が書いた行（detail が validate_data: で始まる）は、変換の置き換えに数えない
        self.edit("bigecho", "be-example", lambda row: row.update(detail="validate_data: 不自然な金額"))
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            self.assertFalse(any("異常のある店が多すぎます" in m for m in self.check().alerts))

    def test_sudden_drop_of_optional_rows_holds_only_that_chain(self):
        # P2 (b): 行の数の急な減り（店が一覧から消えた）は、新しい本体を信用できないので前回の項目を残す
        checked = 1_795_420_200  # 2026-11-23 日本時間（TODAY の 7 日前）
        previous = {"manifest": {"files": {"kan": {"count": 40, "checked_at": checked}}}, "body": lambda name: None}
        report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        self.assertIn("行の数が急に減りました（40 → 1）", report.held["kan"])
        self.assertEqual(self.hold(), {"kan": report.held["kan"]})
        kept = next(m for m in report.deferred if m.startswith("v3/kan: 行の数が急に減りました"))
        self.assertIn("前回の項目を残します。残す項目は 7 日前に確かめたもので、この間に出た告知・料金の変更は反映されていません",
                      kept)
        self.assertIn("14 日で古いと判定", kept)
        # 次の回に異常が無ければ hold.json は空に書き直す（前の回の名前を残さない）
        self.check()
        self.assertEqual(self.hold(), {})

    def test_converter_failure_is_reported_as_kept(self):
        # IINTENT-03: 変換が落ちた名前は publish_v3 が前回の項目を残す。「端末から消えます」とは書かない
        (self.build / "kan.jsonl").unlink()
        (self.build / "convert.json").write_text(json.dumps({"failed": {"kan": "x"}}), encoding="utf-8")
        previous = {"manifest": {"files": {"kan": {"count": 1}, "megabig": {"count": 3}}}, "body": lambda name: None}
        report = self.check(previous=previous)
        self.assertTrue(any(m.startswith("v3/kan: 変換に失敗したので") and "前回の項目を残します" in m
                            for m in report.warnings), report.warnings)
        self.assertTrue(any(m.startswith("v3/megabig: build/v3 に無いので") for m in report.warnings), report.warnings)

    def blank(self, name: str, ident, reason: str) -> None:
        """その店を金額なし（reason）にする。ジャンカラは店の情報を残す（SPEC 5.2）。"""
        def change(row):
            for key in [key for key in row if key not in ("id", *v.V3_INFO_FIELDS)]:
                del row[key]
            row.update(status="unknown", reason=reason, detail=f"試験: {reason}")
        self.edit(name, ident, change)

    def test_whole_required_chain_without_prices_stops_the_first_publish(self):
        # IINTENT-04・P2: 最初の公開（前回の項目が無い）で必須の名前に金額のある店が 0 なら、原因がどちらでも v3 を公開しない
        for reason in ("period_undatable", "period_no_table", "notice_unclear", "conversion_error", "unreadable"):
            with self.subTest(reason=reason):
                for ident in (4, 9999):
                    self.blank("jankara", ident, reason)
                report = self.check()
                self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません（2 店すべて不明")
                                    and "前回の公開もありません" in m for m in report.fatal), report.fatal)
                self.assertNotIn("jankara", report.held)
                self.assertFalse(any(m.startswith("v3/bigecho:") for m in report.fatal + report.alerts + report.deferred))

    def test_required_chain_collapsed_by_period_notices_publishes_the_new_body(self):
        # P2 (a): 2 回目以降で、ジャンカラの全店が期間・告知で不明（period_undatable）になったら、前回の項目を残さず
        # 新しい本体（不明の店）を公開し、知らせる（partial）。前回の通常料金を特別期間に出し続けない
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        for ident in (4, 9999):
            self.blank("jankara", ident, "period_undatable")
        report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        self.assertNotIn("jankara", report.held)
        self.assertEqual(self.hold(), {})
        self.assertFalse(any(m.startswith("v3/jankara:") for m in report.deferred), report.deferred)
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") and "期間・告知" in m
                            and "新しい本体" in m for m in report.alerts), report.alerts)
        # POLICY-04: 主な理由が期間・告知のときは「崩れています」と書かない
        self.assertFalse(any("崩れ" in m for m in report.alerts if m.startswith("v3/jankara:")), report.alerts)

    def test_required_chain_collapsed_by_broken_rows_publishes_the_new_body(self):
        # P2 (a)・POLICY-01・IREPLAY-04: 2 回目以降で、ジャンカラの全店が壊れ（conversion_error）で不明になっても、
        # 前回の項目は残さない。新しい告知の書き方で変換が店ごとに落ちたときに、前回の通常料金を出し続けないため。
        # 新しい本体（不明の店）を公開し、主な理由を「壊れ」と書いて知らせる（partial）
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        for ident in (4, 9999):
            self.blank("jankara", ident, "conversion_error")
        report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held, report.deferred), ([], {}, []))
        self.assertEqual(self.hold(), {})
        alert = next(m for m in report.alerts if m.startswith("v3/jankara: 金額のある店がありません"))
        self.assertIn("主な理由は壊れによる不明", alert)
        self.assertIn("新しい本体", alert)

    def test_conversion_errors_over_the_limit_mixed_with_period_unknown_publish_the_new_body(self):
        # IREPLAY-04: conversion_error が上限を超え、残りが期間・告知の不明でも、前回の項目を残さない
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        self.blank("jankara", 4, "conversion_error")
        self.blank("jankara", 9999, "period_undatable")
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertTrue(any(m.startswith("v3/jankara: 異常のある店が多すぎます") for m in report.alerts), report.alerts)
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") for m in report.alerts), report.alerts)

    def write_body(self, name: str, template: str, priced: list, unknown: dict) -> None:
        """name の本体を作る。priced の id は例の template の店の写し、unknown は {id: 理由}。id の順に並べる。"""
        header, rows = read_rows(EXAMPLES / f"{name}.jsonl")
        sample = next(row for row in rows if row["id"] == template)
        made = [{**sample, "id": ident} for ident in priced]
        made += [{"id": ident, "status": "unknown", "reason": reason, "detail": f"試験: {reason}"}
                 for ident, reason in unknown.items()]
        write_rows(self.build / f"{name}.jsonl", header, sorted(made, key=lambda row: row["id"]))

    def test_chain_with_many_unknown_shops_falling_into_period_notices_publishes_the_new_body(self):
        # POLICY-01: もともと不明の店が多いチェーン（まねきねこ: unreadable・not_collected が半分を超える）で、金額のある店が
        # 特別期間の告知で期間・告知の不明に変わったら、前回の項目を残さず新しい本体を公開する。知らせの主な理由は、
        # 前回金額のあった店の今の理由で書く（もともと不明の店で「壊れ」と書かない）
        priced = [f"mn-{i:03d}" for i in range(12)]
        broken = {f"mn-{i:03d}": ("unreadable" if i % 2 else "not_collected") for i in range(100, 130)}
        self.write_body("maneki", "mn-example", priced, broken)
        before = SimpleNamespace(rows=read_rows(self.build / "maneki.jsonl")[1])
        (self.root / "dist").mkdir()
        (self.root / "dist" / "manifest.json").write_text(json.dumps(
            {"schema_version": 2, "files": {"maneki": {"count": 12}}}), encoding="utf-8")
        self.write_body("maneki", "mn-example", [], {**{ident: "notice_unclear" for ident in priced}, **broken})
        previous = {"manifest": {"files": {"maneki": {"count": 42}}},
                    "body": lambda name: before if name == "maneki" else None}
        report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held, report.deferred), ([], {}, []))
        self.assertEqual(self.hold(), {})
        collapse = next(m for m in report.alerts if m.startswith("v3/maneki: 金額のある店がありません"))
        self.assertIn("主な理由は期間・告知による不明（前回金額のあった店のうち今回金額の無い 12 店", collapse)
        self.assertNotIn("崩れ", collapse)
        swing = next(m for m in report.alerts if m.startswith("v3/maneki: 金額のある店の数が前回の公開から大きく変わりました"))
        self.assertIn("（12 → 0）", swing)
        self.assertIn("notice_unclear 12", swing)

    def test_priced_shops_falling_into_unreadable_in_a_chain_with_many_period_no_table_are_alerted(self):
        # IREPLAY-02: 決まった理由（period_no_table）の店が v2 の半分を超えるチェーン（ビッグエコー）で、金額のある店が全部
        # unreadable に落ちた回。方針 P2 (a) により新しい本体（不明の店）を公開するが、金額のある店の数の変化として、
        # 前回金額のあった店の今の理由（unreadable）を書いて知らせる（partial）
        priced = [f"be-{i:03d}" for i in range(12)]
        no_table = {f"be-{i:03d}": "period_no_table" for i in range(100, 120)}
        self.write_body("bigecho", "be-example", priced, no_table)
        before = SimpleNamespace(rows=read_rows(self.build / "bigecho.jsonl")[1])
        self.write_body("bigecho", "be-example", [], {**{ident: "unreadable" for ident in priced}, **no_table})
        (self.root / "dist").mkdir()
        (self.root / "dist" / "manifest.json").write_text(json.dumps(
            {"schema_version": 2, "files": {"bigecho": {"count": 12}}}), encoding="utf-8")
        previous = {"manifest": {"files": {"bigecho": {"count": 32}}},
                    "body": lambda name: before if name == "bigecho" else None}
        report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertFalse(any(m.startswith("v3/bigecho: 金額のある店が") and "v2" in m for m in report.alerts),
                         "決まった理由の店が多いので、v2 との比べでは崩れに当たらない")
        swing = next(m for m in report.alerts if m.startswith("v3/bigecho: 金額のある店の数が前回の公開から大きく変わりました"))
        self.assertIn("（12 → 0）", swing)
        self.assertIn("主な理由は壊れによる不明", swing)
        self.assertIn("unreadable 12", swing)

    def test_whole_optional_chain_without_prices_is_published_and_alerted(self):
        # P2 (a): 任意の名前も同じ。壊れ（unreadable）でも、前回が有っても無くても新しい本体を公開して知らせる
        self.blank("kan", "kan-example", "unreadable")
        for previous in (None, {"manifest": {"files": {"kan": {"count": 1}}}, "body": lambda name: None}):
            with self.subTest(previous=bool(previous)):
                report = self.check(previous=previous)
                self.assertEqual((report.fatal, report.held), ([], {}))
                self.assertTrue(any(m.startswith("v3/kan: 金額のある店がありません") and "主な理由は壊れ" in m
                                    for m in report.alerts), report.alerts)

    def test_optional_chain_collapsed_by_period_notices_publishes_the_new_body(self):
        # P2 (c): 任意の名前で期間・告知による不明が主な原因なら、前回が有っても無くても新しい本体を公開して知らせる
        self.blank("kan", "kan-example", "notice_unclear")
        for previous in (None, {"manifest": {"files": {"kan": {"count": 1}}}, "body": lambda name: None}):
            with self.subTest(previous=bool(previous)):
                report = self.check(previous=previous)
                self.assertEqual(report.fatal, [])
                self.assertNotIn("kan", report.held)
                self.assertTrue(any(m.startswith("v3/kan: 金額のある店がありません") and "期間・告知" in m
                                    for m in report.alerts), report.alerts)

    def test_first_publish_with_some_prices_left_after_period_notices_is_published(self):
        # 最初の公開でも、金額のある店が 1 店以上あり、v2 の半分未満への崩れの主な原因が期間・告知なら公開して知らせる
        (self.root / "dist").mkdir()
        (self.root / "dist" / "manifest.json").write_text(json.dumps(
            {"schema_version": 2, "files": {"jankara": {"count": 10}}}), encoding="utf-8")
        self.blank("jankara", 9999, "period_undatable")
        report = self.check()
        self.assertEqual(report.fatal, [])
        self.assertNotIn("jankara", report.held)
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店が v2 の公開より大きく少ない（1 / v2 10 店）")
                            for m in report.alerts), report.alerts)
        # P2 (c): 最初の公開で止めるのは、必須の名前に金額のある店が 0 のときだけ。主な理由が壊れでも、金額のある店が
        # 1 店以上あれば公開して知らせる
        self.blank("jankara", 9999, "unreadable")
        report = self.check()
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店が v2 の公開より大きく少ない") and "主な理由は壊れ" in m
                            for m in report.alerts), report.alerts)

    def test_main_cause_of_a_collapse_is_decided_by_half_of_the_shops_without_prices(self):
        def rows(**counts):
            return [{"status": "priced"}] * counts.pop("priced", 0) + [
                {"status": "unknown", "reason": reason} for reason, count in counts.items() for _ in range(count)]
        self.assertEqual(v._v3_collapse_by_period(rows(period_undatable=2, conversion_error=2)), (True, 2, 4))
        # 前回の本体も状態も無いときは、決まった理由（V3_EXPECTED_UNKNOWN）の店を数えない（data-3: もともと period_no_table の
        # 多いビッグエコーで、壊れを期間・告知と書かない）。決まった理由の店しか無ければ、それを数える
        self.assertEqual(v._v3_collapse_by_period(rows(priced=5, notice_unclear=1, period_no_table=1, unreadable=3)),
                         (False, 1, 4))
        self.assertEqual(v._v3_collapse_by_period(rows(period_no_table=199, unreadable=176)), (False, 0, 176))
        self.assertEqual(v._v3_collapse_by_period(rows(period_no_table=3)), (True, 3, 3))
        self.assertEqual(v._v3_collapse_by_period(rows(not_collected=1, contact_only=1)), (False, 0, 1))
        # 状態のファイルの、最後に正常だった公開の理由の数（baseline）があれば、それより増えた店で数える
        baseline = {"day": "2026-11-30", "priced": 176, "unknown": {"period_no_table": 199}}
        self.assertEqual(v._v3_collapse_by_period(rows(period_no_table=199, unreadable=176), baseline=baseline),
                         (False, 0, 176))
        self.assertEqual(v._v3_collapse_by_period(rows(period_no_table=199, period_undatable=176), baseline=baseline),
                         (True, 176, 176))
        self.assertEqual(v._v3_collapse_by_period(rows(priced=3)), (False, 0, 0))
        self.assertEqual(v.V3_PERIOD_UNKNOWN, frozenset({"period_undatable", "notice_unclear", "period_no_table"}))
        # POLICY-01: 前回の本体があれば、前回金額のあった店だけで数える（もともと不明の店が多いチェーンで「壊れ」としない）
        before = [{"id": i, "status": "priced"} for i in range(3)] + [
            {"id": 10 + i, "status": "unknown", "reason": "unreadable"} for i in range(20)]
        now = [{"id": i, "status": "unknown", "reason": "notice_unclear"} for i in range(3)] + before[3:]
        self.assertEqual(v._v3_collapse_by_period(now), (False, 3, 23))
        self.assertEqual(v._v3_collapse_by_period(now, before), (True, 3, 3))
        self.assertIn("主な理由は期間・告知による不明", v._v3_collapse_cause(now, before))
        self.assertNotIn("崩れ", v._v3_collapse_cause(now, before), "POLICY-04: 期間・告知のときに崩れと書かない")
        self.assertIn("主な理由は壊れによる不明", v._v3_collapse_cause(now))

    def test_contact_notices_are_not_reported_as_breakage_and_do_not_hide_breakage(self):
        # 期間の始まりに、金額のある店がまとめて「料金は店舗に問い合わせ」（contact_only）に変わるのは告知。壊れと書かない
        def rows(start, **counts):
            reasons = [reason for reason, count in counts.items() for _ in range(count)]
            return [{"id": start + i, "status": "unknown", "reason": reason} for i, reason in enumerate(reasons)]
        before = [{"id": i, "status": "priced"} for i in range(40)]
        swing = (["v3/bigecho: 金額のある店が大きく減りました"], True)
        for lost, kind in ((rows(0, contact_only=30), "period"), (rows(0, contact_only=14, unreadable=16), "broken")):
            now = lost + before[30:]
            report = v.V3Report()
            state = v._v3_watch_name(report, "bigecho", now, before, swing[0], swing, None, date(2026, 12, 1))
            self.assertEqual(state["collapse"]["cause"], kind)
            self.assertEqual("主な理由は壊れ" in " ".join(report.alerts), kind == "broken", report.alerts)
            self.assertTrue(report.alerts, "1 回目はどちらも ::error:: で知らせる")
        # contact_only は壊れの理由に数えない（続く回の「壊れのまま」に入らない）
        self.assertEqual(v._v3_broken_excess(rows(0, contact_only=5, closed=1, unreadable=2), None), 2)

    def test_price_alerts_compare_with_v2_not_only_the_previous_day(self):
        rows = [{"status": "priced"}] * 3 + [{"status": "unknown", "reason": "unreadable"}] * 7
        self.assertEqual(v._v3_price_alerts("x", rows, None), [])
        self.assertEqual(v._v3_price_alerts("x", rows, 6), [], "v2 の半分以上なら知らせない")
        self.assertTrue(v._v3_price_alerts("x", rows, 10)[0].startswith("v3/x: 金額のある店が v2 の公開より大きく少ない（3 / v2 10 店）"))
        # 決まった理由で金額の無い店（期間の表が無い・問い合わせ・最低料金だけ・閉店・税抜）は、その名前に金額のある店が
        # 1 店以上あるときだけ崩れとみなさない（data-3: 金額のある店が 0 なら崩れ。ビッグエコーの全店 unreadable を見逃さない）
        expected = [{"status": "unknown", "reason": reason} for reason in
                    ("period_no_table", "contact_only", "price_hint_only", "closed", "tax_excluded")]
        self.assertEqual(v._v3_price_alerts("x", [{"status": "priced"}] + expected, 5), [])
        # 金額のある店があったことのある名前（状態の good）が、決まった理由の店だけになったら崩れ
        self.assertTrue(v._v3_price_alerts("x", expected, 5, 3)[0].startswith("v3/x: 金額のある店がありません（5 店すべて不明"))
        # もともと金額を配っていない名前（JOYJOY＝目安だけ、JOYSOUND 直営＝問い合わせ）は崩れではない。
        # 2026-12-02 の最初の公開で、この 2 つが毎回 ::error:: になり、実行が毎回「失敗」と表示された
        self.assertEqual(v._v3_price_alerts("x", expected, 5), [])
        hint = [{"status": "unknown", "reason": "price_hint_only"}] * 104 + [{"status": "unknown", "reason": "closed"}] * 2
        self.assertEqual(v._v3_price_alerts("joyjoy", hint + [{"status": "unknown", "reason": "unreadable"}], 93), [])
        contact = [{"status": "unknown", "reason": "contact_only"}] * 46 + [{"status": "unknown", "reason": "period_no_table"}] * 15
        self.assertEqual(v._v3_price_alerts("joysound", contact, None), [])
        # 読めない店が多い（決まった理由でない店が 5% を超える）なら、金額を配ったことが無くても知らせる
        self.assertTrue(v._v3_price_alerts("x", hint + [{"status": "unknown", "reason": "unreadable"}] * 9, None))
        self.assertTrue(v._v3_never_priced(hint, None))
        self.assertFalse(v._v3_never_priced(hint, 10))
        self.assertFalse(v._v3_never_priced(hint + [{"status": "priced"}], None))
        self.assertTrue(v._v3_price_alerts("x", expected * 40 + [{"status": "unknown", "reason": "unreadable"}] * 30, 126))
        self.assertTrue(v._v3_price_alerts("x", [{"status": "unknown", "reason": "conversion_error"}] * 2, None))
        self.assertEqual(v._v3_price_alerts("x", [], None), [])

    def test_v2_counts_come_from_the_v2_manifest(self):
        (self.root / "dist").mkdir()
        (self.root / "dist" / "manifest.json").write_text(json.dumps(
            {"schema_version": 2, "files": {"bigecho": {"count": 40}, "kan": {"count": 1}}}), encoding="utf-8")
        report = self.check()
        self.assertEqual(report.fatal, [])
        # 例のビッグエコーの金額の無い店は period_no_table だけなので、主な原因は期間・告知（新しい本体を公開して知らせる）
        self.assertTrue(any(m.startswith("v3/bigecho: 金額のある店が v2 の公開より大きく少ない（2 / v2 40 店）")
                            for m in report.alerts), report.alerts)
        self.assertEqual(report.held, {})
        # 金額の無い店が壊れ（unreadable）でも、前回の項目は残さず、主な理由を「壊れ」と書いて知らせる（P2 (a)）
        self.blank("bigecho", "be-example2", "unreadable")
        report = self.check()
        self.assertEqual(report.held, {})
        self.assertTrue(any(m.startswith("v3/bigecho: 金額のある店が v2 の公開より大きく少ない（1 / v2 40 店）")
                            and "主な理由は壊れによる不明" in m for m in report.alerts), report.alerts)

    def write_policies(self, rules: dict, holidays_expires="2027-06-30", years=(2026, 2027), settings=None):
        path = self.root / "data" / "v3" / "policies.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        doc = {"holidays": {"years": list(years), "expires": holidays_expires}, "chains": {"kan": {"rules": rules}}}
        if settings is not None:
            doc["settings"] = settings
        path.write_text(json.dumps(doc), encoding="utf-8")

    def test_holiday_years_that_do_not_cover_the_horizon_are_alerted(self):
        # PLAN 8.2「祝日の一覧」: 一覧に今年が無いと common.mjs が common を作らない（v3 が止まる）。来年が無いときの common.mjs の
        # 警告は ::warning:: だけなので、予約の先（horizon_days）と余裕の 30 日が一覧の外に出た日から、検査が知らせる
        self.write_policies({}, holidays_expires="2099-12-31", years=(2027, 2028), settings={"horizon_days": 60})
        self.assertEqual(v._v3_policy_alerts(self.root, date(2028, 10, 2)), [])  # 10/2 + 90 日 = 12/31
        alerts = v._v3_policy_alerts(self.root, date(2028, 10, 3))
        self.assertEqual(len(alerts), 1, alerts)
        self.assertIn("2029 年を含みません", alerts[0])
        self.assertIn("2029-01-01 から common が作れず", alerts[0])
        alerts = v._v3_policy_alerts(self.root, date(2029, 1, 1))
        self.assertEqual(len(alerts), 1, alerts)
        self.assertIn("今年（2029）が無い", alerts[0])
        # horizon_days が無い・形の違う値は 60 日として読む
        self.write_policies({}, holidays_expires="2099-12-31", years=(2027, 2028), settings={"horizon_days": "x"})
        self.assertEqual(v._v3_policy_alerts(self.root, date(2028, 10, 2)), [])
        self.assertEqual(len(v._v3_policy_alerts(self.root, date(2028, 10, 3))), 1)
        # 長い horizon_days は、その分早く知らせる
        self.write_policies({}, holidays_expires="2099-12-31", years=(2027, 2028), settings={"horizon_days": 120})
        self.assertTrue(v._v3_policy_alerts(self.root, date(2028, 8, 4)))
        self.assertEqual(v._v3_policy_alerts(self.root, date(2028, 8, 2)), [])
        # 年を読めないときも知らせる（common が作れない）
        self.write_policies({}, holidays_expires="2099-12-31", years=())
        self.assertTrue(any("holidays.years を読めません" in m for m in v._v3_policy_alerts(self.root, date(2028, 1, 1))))

    def test_policy_expiry_is_alerted_before_and_after_the_date(self):
        # IFAIL-04: 規則の根拠の期限を過ぎると common が unknown に変わる。過ぎた日も、近づいた日も知らせる
        self.write_policies({"solo": {"v": "x", "expires": "2026-12-15"}, "customers": "unknown",
                             "order_min_yen": {"v": 1, "expires": "2027-05-31"}})
        alerts = v._v3_policy_alerts(self.root, TODAY)
        self.assertEqual(len(alerts), 1, alerts)
        self.assertIn("chain/kan の solo（2026-12-15）", alerts[0])
        self.assertNotIn("order_min_yen", alerts[0])
        alerts = v._v3_policy_alerts(self.root, date(2027, 6, 1))
        self.assertTrue(any("期限を過ぎ" in m and "chain/kan の order_min_yen（2027-05-31）" in m and "solo" in m
                            for m in alerts), alerts)
        self.assertTrue(any("祝日の一覧" in m and "2027-06-30" in m for m in alerts), alerts)
        self.assertEqual(v._v3_policy_alerts(self.root, date(2026, 11, 1)), [])
        report = self.check()
        self.assertTrue(any("chain/kan の solo" in m for m in report.alerts), report.alerts)

    def test_real_policies_are_readable_by_the_expiry_check(self):
        # 実ファイルの今の値（期限の日付）には縛らない。形を読めることだけ確かめる
        self.assertIsInstance(v._v3_policy_alerts(ROOT, TODAY), list)
        self.assertTrue(v._v3_policy_alerts(ROOT, date(2100, 1, 1)), "どの期限も遠い先には過ぎている")

    def test_cli_prints_alerts_as_errors_but_still_passes(self):
        report = v.V3Report()
        report.alerts.append("v3/jankara: 金額のある店がありません")
        with mock.patch.object(v, "run_v3_validation", return_value=report), \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3", "--repair"]), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(v.main(), 0)
        lines = [call.args[0] for call in printed.call_args_list]
        self.assertIn("::error::v3/jankara: 金額のある店がありません", lines)

    def test_cli_escapes_newlines_in_annotations(self):
        # IREPLAY-05: ::error:: の文の改行（変換の失敗の stack trace など）は %0A に書き換え、注記の外にこぼさない
        report = v.V3Report()
        report.deferred.append("v3/kan: 変換に失敗\n    at main (file:///x.mjs:1:1)")
        report.alerts.append("100% の店")
        with mock.patch.object(v, "run_v3_validation", return_value=report), \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3", "--repair"]), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(v.main(), 0)
        lines = [call.args[0] for call in printed.call_args_list]
        self.assertIn("::error::v3/kan: 変換に失敗%0A    at main (file:///x.mjs:1:1)", lines)
        self.assertIn("::error::100%25 の店", lines)
        self.assertFalse(any("\n" in line for line in lines), lines)

    def test_broken_body_is_left_to_publish_v3_which_keeps_the_previous_entry(self):
        (self.build / "kan.jsonl").write_text('{"format":3,"id_type":"str","kind":"prices","name":"maneki","schema":1}\n',
                                              encoding="utf-8", newline="")
        report = self.check()
        self.assertEqual(report.fatal, [])
        self.assertTrue(any(m.startswith("v3/kan: 本体が検査に通りません") and "前回の項目を残します" in m
                            for m in report.deferred), report.deferred)
        self.assertTrue(any(m.startswith("v3/kan:") for m in self.check(repair=False).fatal))

    def test_broken_required_body_without_previous_stops_v3(self):
        path = self.build / "jankara.jsonl"
        path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
        report = self.check()
        self.assertTrue(any(m.startswith("v3/jankara:") and "前回の公開もありません" in m for m in report.fatal))
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        self.assertTrue(any(m.startswith("v3/jankara:") for m in report.deferred))

    def test_common_rules_decide_the_day_precedence(self):
        # common が壊れていれば publish_v3 に任せ、ほかの名前は前回の common の優先で確かめる（前回も無ければ既定）
        path = self.build / "common.jsonl"
        header, rows = read_rows(path)
        write_rows(path, header, [row for row in rows if row["id"] != "settings"])
        previous = {"manifest": {"files": {"common": {"count": 9}}},
                    "body": lambda name: v3format.rebuild((EXAMPLES / "common.jsonl").read_bytes(), "common")}
        report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        self.assertTrue(any(m.startswith("v3/common:") for m in report.deferred))

    def test_sudden_drop_of_required_rows_keeps_the_previous_entry(self):
        # P2: 必須の chains も、前回の項目を残してほかの名前は公開する
        previous = {"manifest": {"files": {"chains": {"count": 40}, "kan": {"count": 1}}}, "body": lambda name: None}
        report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        self.assertTrue(report.held["chains"].startswith("行の数が急に減りました（40 → 5）"), report.held)
        previous["manifest"]["files"]["chains"]["count"] = 9  # 4 行減っただけ（5 行未満）は残さない
        self.assertEqual(self.check(previous=previous).held, {})

    def chains_previous(self, gone: int) -> dict:
        header, rows = read_rows(self.build / "chains.jsonl")
        extra = [{**rows[0], "id": f"zz-{i:03d}", "chain": "やめたチェーン"} for i in range(gone)]
        body = SimpleNamespace(rows=rows + extra, header=header)
        return {"manifest": {"files": {"chains": {"count": len(rows) + gone}}}, "body": lambda name: body}

    def write_chains_json(self, chains):
        (self.root / "chains.json").write_text(json.dumps(
            {"schema_version": 1, "updated_at": 1, "shops": [{"id": f"x-{i}", "chain": c} for i, c in enumerate(chains)]},
            ensure_ascii=False), encoding="utf-8")

    def test_chain_removed_from_chains_json_is_not_a_drop(self):
        # PIPE2-02・P3: 配信をやめて chains.json から外したチェーンの行は、前回の数に数えない（chains が止まり続けない）
        _, rows = read_rows(self.build / "chains.jsonl")
        kept = sorted({row["chain"] for row in rows})
        self.write_chains_json(kept)
        report = self.check(previous=self.chains_previous(30))
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertTrue(any("chains.json から外したチェーンの 30 行" in line for line in report.summary), report.summary)
        # chains.json にまだあるチェーンの行が消えたのは変換の誤り（前回の項目を残す）
        self.write_chains_json(kept + ["やめたチェーン"])
        self.assertIn("行の数が急に減りました", self.check(previous=self.chains_previous(30)).held.get("chains", ""))

    def test_accepted_drop_is_published(self):
        # PIPE2-02: 正しく減ったのに前回の項目を残し続ける名前は、運用者が V3_ACCEPT_DROP でその回だけ受け入れる
        previous = {"manifest": {"files": {"kan": {"count": 40}}}, "body": lambda name: None}
        report = v.run_v3_validation("HEAD", TODAY, repair=True, root=self.root, previous=previous,
                                     accept_drop=frozenset({"kan"}))
        self.assertEqual(report.held, {})
        self.assertTrue(any(m.startswith("v3/kan: 行の数が急に減りました（40 → 1）") and "V3_ACCEPT_DROP" in m
                            for m in report.warnings), report.warnings)
        with mock.patch.dict(os.environ, {"V3_ACCEPT_DROP": " kan , maneki"}), \
                mock.patch.object(v, "run_v3_validation", return_value=v.V3Report()) as run, \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3", "--repair"]), \
                mock.patch("builtins.print"):
            self.assertEqual(v.main(), 0)
        self.assertEqual(run.call_args.kwargs["accept_drop"], frozenset({"kan", "maneki"}))

    def test_priced_count_swing_is_alerted_and_dropped_names_only_warn(self):
        # M1SILENT-01: 金額のある店の数の大きな変化は知らせ（::error::。v3=partial）にする
        many = SimpleNamespace(rows=[{"status": "priced"}] * 30)
        previous = {"manifest": {"files": {"bigecho": {"count": 2}, "joyjoy": {"count": 3}}},
                    "body": lambda name: many if name == "bigecho" else None}
        report = self.check(previous=previous)
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertTrue(any("金額のある店の数が前回の公開から大きく変わりました（30 → 1）" in m for m in report.alerts),
                        report.alerts)
        self.assertTrue(any(m.startswith("v3/joyjoy: build/v3 に無いので") for m in report.warnings))

    def test_cli_v3_stage_runs_only_the_v3_check(self):
        report = v.V3Report()
        # data-2: 運用の環境変数（手で動かした refresh の V3_ACCEPT_DROP）に左右されない。この試験は毎日の関門で流れる
        with mock.patch.dict(os.environ):
            os.environ.pop(v.V3_ACCEPT_DROP_ENV, None)
            with mock.patch.object(v, "run_v3_validation", return_value=report) as run, \
                    mock.patch.object(v, "run_validation") as v2, \
                    mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3", "--baseline", "origin/main",
                                                    "--repair", "--today", "2026-11-30"]):
                self.assertEqual(v.main(), 0)
        v2.assert_not_called()
        self.assertEqual(run.call_args.args, ("origin/main", TODAY))
        self.assertEqual(run.call_args.kwargs, {"repair": True, "accept_drop": frozenset()})
        report.fatal.append("x")
        with mock.patch.object(v, "run_v3_validation", return_value=report), \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3"]):
            self.assertEqual(v.main(), 1)

    def test_cli_tests_pass_while_the_operator_accepts_a_drop(self):
        # data-2: V3_ACCEPT_DROP を入れて手で動かした回でも、関門の python の試験が環境変数を読んで落ちない
        env = {**os.environ, v.V3_ACCEPT_DROP_ENV: "maneki,kan", "PYTHONIOENCODING": "utf-8"}
        proc = subprocess.run([sys.executable, "-m", "unittest",
                               "test_v3_integrate.ValidateV3Tests.test_cli_v3_stage_runs_only_the_v3_check"],
                              cwd=ROOT / "tests", env=env, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    # ---- 崩れの知らせの状態（dist/v3/price_watch.json。data-3・data-4。SPEC 2.4） ----

    def watch(self, previous, today=TODAY):
        return v.run_v3_validation("HEAD", today, repair=True, root=self.root, previous=previous, watch=True)

    def watch_state(self) -> dict:
        return json.loads((self.root / "dist" / "v3" / v.V3_WATCH_FILE).read_text(encoding="utf-8"))

    def test_watch_state_is_not_written_unless_asked(self):
        self.check(previous={"manifest": {"files": {}}, "body": lambda name: None})
        self.assertFalse((self.root / "dist" / "v3" / v.V3_WATCH_FILE).exists())

    def test_period_collapse_is_an_error_once_then_a_warning_with_the_days(self):
        # data-4: 期間・告知による意図した崩れ（方針どおり公開した回）は、最初の 1 回だけ ::error::（alerts。partial）。
        # 同じ原因で続く 2 回目以降は ::warning::（warnings。ok）にし、何日続いているかを書く。戻った日に状態を戻す
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        report = self.watch(previous)
        self.assertFalse(any(m.startswith("v3/jankara:") for m in report.alerts + report.warnings))
        self.assertEqual(self.watch_state()["names"]["jankara"]["good"]["priced"], 1)  # 例の 9999 番は unreadable
        for ident in (4, 9999):
            self.blank("jankara", ident, "period_undatable")
        days = [date(2026, 12, 1), date(2026, 12, 2), date(2026, 12, 3)]
        report = self.watch(previous, days[0])
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") and "期間・告知" in m
                            and "1 日目（2026-12-01 から" in m for m in report.alerts), report.alerts)
        self.assertEqual(self.watch_state()["names"]["jankara"]["collapse"]["cause"], "period")
        for number, day in enumerate(days[1:], start=2):
            report = self.watch(previous, day)
            self.assertFalse(any(m.startswith("v3/jankara:") for m in report.alerts), report.alerts)
            warning = next(m for m in report.warnings if m.startswith("v3/jankara: 金額のある店がありません"))
            self.assertIn(f"{number} 日目（2026-12-01 から", warning)
            self.assertIn("期間・告知", warning)
            self.assertNotIn("崩れ", warning, "POLICY-04: 期間・告知のときに崩れと書かない")
        self.assertEqual(self.watch_state()["names"]["jankara"]["collapse"]["since"], "2026-12-01")
        # 金額が戻った日: 知らせ（::error::）は出さず、状態を戻す（次の崩れはまた 1 回目の ::error::）
        shutil.copyfile(EXAMPLES / "jankara.jsonl", self.build / "jankara.jsonl")
        report = self.watch(previous, date(2026, 12, 4))
        self.assertFalse(any(m.startswith("v3/jankara:") for m in report.alerts), report.alerts)
        self.assertNotIn("collapse", self.watch_state()["names"]["jankara"])
        self.assertEqual(self.watch_state()["names"]["jankara"]["good"]["day"], "2026-12-04")
        for ident in (4, 9999):
            self.blank("jankara", ident, "notice_unclear")
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") for m in
                            self.watch(previous, date(2026, 12, 5)).alerts))

    def test_period_collapse_turning_into_broken_rows_is_an_error_again(self):
        # data-4: 期間・告知の崩れの 2 回目以降でも、主な原因が壊れに変わったら ::error:: に戻す
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        self.watch(previous)
        for ident in (4, 9999):
            self.blank("jankara", ident, "period_undatable")
        self.watch(previous, date(2026, 12, 1))
        self.assertFalse(any(m.startswith("v3/jankara:") for m in self.watch(previous, date(2026, 12, 2)).alerts))
        for ident in (4, 9999):
            self.blank("jankara", ident, "conversion_error")
        report = self.watch(previous, date(2026, 12, 3))
        alert = next(m for m in report.alerts if m.startswith("v3/jankara: 金額のある店がありません"))
        self.assertIn("主な理由は壊れによる不明", alert)
        self.assertIn("3 日目（2026-12-01 から", alert)

    def bigecho_days(self, broken_ids) -> list:
        """ビッグエコー（金額あり 12・period_no_table 20）を、健全な日 → broken_ids を unreadable にした日を 3 日、と流す。
        前回の本体は前の日の本体。各日の report を返す。"""
        priced = [f"be-{i:03d}" for i in range(12)]
        no_table = {f"be-{i:03d}": "period_no_table" for i in range(100, 120)}
        self.write_body("bigecho", "be-example", priced, no_table)
        (self.root / "dist").mkdir(exist_ok=True)
        (self.root / "dist" / "manifest.json").write_text(json.dumps(
            {"schema_version": 2, "files": {"bigecho": {"count": 12}}}), encoding="utf-8")
        state = {"before": None}
        previous = {"manifest": {"files": {"bigecho": {"count": 32}}},
                    "body": lambda name: state["before"] if name == "bigecho" else None}
        reports = [self.watch(previous)]
        state["before"] = SimpleNamespace(rows=read_rows(self.build / "bigecho.jsonl")[1])
        self.write_body("bigecho", "be-example", [i for i in priced if i not in broken_ids],
                        {**{i: "unreadable" for i in broken_ids}, **no_table})
        for day in (date(2026, 12, 1), date(2026, 12, 2), date(2026, 12, 3)):
            reports.append(self.watch(previous, day))
            state["before"] = SimpleNamespace(rows=read_rows(self.build / "bigecho.jsonl")[1])
        return reports

    def bigecho_steps(self, steps, steady: dict | None = None) -> list:
        """ビッグエコー（金額あり 40・period_no_table 20）を、健全な日 → steps の各日の「金額の無い店と理由」に変えて流す。
        steady は、健全な日からずっと金額の無い店と理由（ふだんからある unreadable など。最後に正常だった公開の good.unknown に入る）。
        前回の本体は前の日の本体。各日の report を返す（最初は健全な日）。各日の後の状態は self.states に残す"""
        steady = steady or {}
        priced = [f"be-{i:03d}" for i in range(40)]
        no_table = {f"be-{i:03d}": "period_no_table" for i in range(100, 120)}
        self.write_body("bigecho", "be-example", priced, {**no_table, **steady})
        (self.root / "dist").mkdir(exist_ok=True)
        (self.root / "dist" / "manifest.json").write_text(json.dumps(
            {"schema_version": 2, "files": {"bigecho": {"count": 40}}}), encoding="utf-8")
        state = {"before": None}
        previous = {"manifest": {"files": {"bigecho": {"count": 60 + len(steady)}}},
                    "body": lambda name: state["before"] if name == "bigecho" else None}
        reports = [self.watch(previous)]
        self.states = [self.watch_state()["names"]["bigecho"]]
        for number, lost in enumerate(steps, start=1):
            state["before"] = SimpleNamespace(rows=read_rows(self.build / "bigecho.jsonl")[1])
            self.write_body("bigecho", "be-example", [i for i in priced if i not in lost], {**lost, **no_table, **steady})
            reports.append(self.watch(previous, date(2026, 12, number)))
            self.states.append(self.watch_state()["names"]["bigecho"])
        return reports

    def test_broken_rows_during_a_period_collapse_are_an_error_again(self):
        # OPS-01: 期間・告知の崩れが続いている間（2 回目以降は ::warning::）に、残りの金額のある店が全部壊れたら、
        # 新しく金額を失った店だけで主な理由を決め直して ::error:: に戻す（累積の内訳では期間・告知が多数のまま）
        period = {f"be-{i:03d}": "period_undatable" for i in range(24)}
        broken = {**period, **{f"be-{i:03d}": "unreadable" for i in range(24, 40)}}
        reports = self.bigecho_steps([period, period, broken])
        mine = lambda report, kind: [m for m in getattr(report, kind) if m.startswith("v3/bigecho:")]
        self.assertTrue(any("期間・告知" in m for m in mine(reports[1], "alerts")), reports[1].alerts)  # 1 回目は ::error::
        self.assertEqual(mine(reports[2], "alerts"), [])                                                   # 2 回目は ::warning::
        self.assertTrue(mine(reports[2], "warnings"))
        alerts = mine(reports[3], "alerts")
        self.assertTrue(any("主な理由は壊れによる不明" in m for m in alerts), reports[3].alerts + reports[3].warnings)
        self.assertEqual(self.watch_state()["names"]["bigecho"]["collapse"]["cause"], "broken")

    def test_broken_rows_keep_alerting_until_they_are_repaired(self):
        # FIXOPS-01: 期間の崩れの間に残りの店が壊れた回のあと、壊れた店がそのままなら、翌日も翌々日も ::error::（alerts）のまま。
        # 前は 3 回目から ::warning:: に下がり、v3=ok になって知らせの issue が閉じていた。壊れた店が直ったら ::warning:: に戻る
        period = {f"be-{i:03d}": "period_undatable" for i in range(24)}
        broken = {**period, **{f"be-{i:03d}": "unreadable" for i in range(24, 40)}}
        reports = self.bigecho_steps([period, period, broken, broken, broken, broken, period])
        mine = lambda report, kind: [m for m in getattr(report, kind) if m.startswith("v3/bigecho:")]
        for day in (3, 4, 5, 6):
            self.assertTrue(any("壊れ" in m for m in mine(reports[day], "alerts")), (day, reports[day].alerts, reports[day].warnings))
        self.assertEqual(mine(reports[7], "alerts"), [], reports[7].alerts)  # 壊れた 16 店が金額ありに戻った日
        self.assertTrue(mine(reports[7], "warnings"))
        self.assertEqual(self.watch_state()["names"]["bigecho"]["collapse"]["cause"], "period")

    def test_steady_unreadable_shops_do_not_hold_the_broken_alert_after_repair(self):
        # G1-ops-01: ふだんから unreadable の店（最後に正常だった公開の good.unknown に 18 店。今のビッグエコーと同じ）は、
        # 壊れの数に入れない。期間の崩れの間に壊れた 16 店が直った日に ::warning:: に戻る（前は 18*2 >= 34 で ::error:: が続いた）
        steady = {f"be-{i:03d}": "unreadable" for i in range(200, 218)}
        period = {f"be-{i:03d}": "period_undatable" for i in range(24)}
        broken = {**period, **{f"be-{i:03d}": "unreadable" for i in range(24, 40)}}
        reports = self.bigecho_steps([period, period, broken, broken, period, period], steady)
        mine = lambda report, kind: [m for m in getattr(report, kind) if m.startswith("v3/bigecho:")]
        for day in (3, 4):
            self.assertTrue(any("壊れ" in m for m in mine(reports[day], "alerts")), (day, reports[day].alerts))
            self.assertEqual(self.states[day]["collapse"]["broken"], 16, "ふだんからある 18 店を引いた数")
        self.assertIn("16 店", " ".join(mine(reports[4], "alerts")))
        for day in (5, 6):
            self.assertEqual(mine(reports[day], "alerts"), [], (day, reports[day].alerts))
            self.assertTrue(mine(reports[day], "warnings"), day)
            self.assertEqual(self.states[day]["collapse"]["cause"], "period")

    def test_many_steady_unknown_shops_do_not_hold_the_broken_alert_after_repair(self):
        # G1-ops-01（まねきねこ型）: ふだんから unreadable が金額のある店より多い名前。告知で 24 店が notice_unclear の間に
        # 1 日だけ 16 店が not_collected になり、翌日戻ったら ::warning:: に戻る
        steady = {f"be-{i:03d}": "unreadable" for i in range(200, 260)}
        period = {f"be-{i:03d}": "notice_unclear" for i in range(24)}
        broken = {**period, **{f"be-{i:03d}": "not_collected" for i in range(24, 40)}}
        reports = self.bigecho_steps([period, period, broken, period, period], steady)
        mine = lambda report, kind: [m for m in getattr(report, kind) if m.startswith("v3/bigecho:")]
        self.assertTrue(any("壊れ" in m for m in mine(reports[3], "alerts")), reports[3].alerts)
        self.assertEqual(self.states[3]["collapse"]["broken"], 16)
        for day in (4, 5):
            self.assertEqual(mine(reports[day], "alerts"), [], (day, reports[day].alerts))
            self.assertEqual(self.states[day]["collapse"]["cause"], "period")

    def test_broken_rows_left_when_the_period_collapse_ends_keep_alerting(self):
        # G2-ops-01: 期間の崩れが終わった日（期間で不明だった 24 店が戻り、金額のある店が good の半分以上）に、壊れた 16 店が
        # 残っていれば、崩れの状態を閉じず kind=broken のまま ::error:: を出し続ける（good を壊れた店を含む数に置き直さない）。
        # 壊れた店が直った日に閉じる
        steady = {f"be-{i:03d}": "unreadable" for i in range(200, 218)}
        period = {f"be-{i:03d}": "period_undatable" for i in range(24)}
        left = {f"be-{i:03d}": "unreadable" for i in range(24, 40)}
        reports = self.bigecho_steps([period, period, {**period, **left}, left, left, {}], steady)
        mine = lambda report, kind: [m for m in getattr(report, kind) if m.startswith("v3/bigecho:")]
        self.assertTrue(any("壊れ" in m for m in mine(reports[3], "alerts")), reports[3].alerts)
        for day in (4, 5):
            alerts = mine(reports[day], "alerts")
            self.assertTrue(any("壊れ" in m and "16 店" in m for m in alerts), (day, reports[day].alerts, reports[day].warnings))
            self.assertEqual(self.states[day]["collapse"]["cause"], "broken")
            self.assertEqual(self.states[day]["collapse"]["broken"], 16)
            self.assertEqual(self.states[day]["good"]["priced"], 40, "good を壊れた店を含む数に置き直さない")
            self.assertEqual(self.states[day]["collapse"]["since"], "2026-12-01")
        self.assertEqual(mine(reports[6], "alerts"), [], reports[6].alerts)  # 壊れた 16 店が直った日に閉じる
        self.assertTrue(any("戻りました" in m for m in mine(reports[6], "warnings")), reports[6].warnings)
        self.assertNotIn("collapse", self.states[6])
        self.assertEqual(self.states[6]["good"]["day"], "2026-12-06")

    def test_priced_shops_lost_in_several_steps_are_noticed(self):
        # OPS-02: 金額のある店が、毎回「前回の半分以上は残る」速さで減る（40 → 26 → 17 → 11。店ごとに 3 日に 1 回取るチェーンでは、
        # 形の変化はこう入る）。前回との比べにも、毎回書き直される good との比べにも当たらないので、直近の高水位と比べて知らせる
        ids = [f"be-{i:03d}" for i in range(40)]
        steps = [{i: "unreadable" for i in ids[:n]} for n in (14, 23, 29)]
        reports = self.bigecho_steps(steps)
        mine = lambda report: [m for m in report.alerts if m.startswith("v3/bigecho:")]
        self.assertEqual(mine(reports[1]), [], reports[1].alerts)  # 40 → 26: まだ半分以上
        alerts = mine(reports[2])                                  # 40 → 17: 高水位の半分を下回った
        self.assertTrue(any("何回かに分けて大きく減りました（40 → 17）" in m and "壊れによる不明" in m for m in alerts),
                        reports[2].alerts + reports[2].warnings)
        self.assertTrue(mine(reports[3]), "壊れが主な理由なら、直るまで毎回知らせる")
        state = self.watch_state()["names"]["bigecho"]
        self.assertEqual(state["peak"]["priced"], 40)

    def test_peak_expires_so_a_real_long_term_drop_stops_alerting(self):
        # OPS-02 の歯止め: 高水位は V3_WATCH_PEAK_DAYS 日で今の数に置き直す（本当に店が減ったとき、知らせを続けない）
        old = {"good": {"day": "2026-11-01", "priced": 26, "unknown": {}}, "peak": {"day": "2026-11-01", "priced": 40}}
        rows = [{"id": f"be-{i:03d}", "status": "priced"} for i in range(17)]
        report = v.V3Report()
        state = v._v3_watch_name(report, "bigecho", rows, None, [], None, old, date(2026, 12, 1))
        self.assertEqual(report.alerts, [])
        self.assertEqual(state["peak"], {"day": "2026-12-01", "priced": 17})
        within = v._v3_watch_name(v.V3Report(), "bigecho", rows, None, [], None, old, date(2026, 11, 10))
        self.assertIn("collapse", within)

    def test_priced_shops_all_unreadable_alert_every_day(self):
        # data-3（IREPLAY-02 の残り）: 金額のある店が全部 unreadable になったビッグエコー。決まった理由（period_no_table）の店は、
        # 金額のある店が 0 なら使える店に数えない。前回の公開がすでに崩れた 2 日目以降も、毎回 ::error::（壊れ）で知らせる
        reports = self.bigecho_days([f"be-{i:03d}" for i in range(12)])
        self.assertFalse(any(m.startswith("v3/bigecho:") for m in reports[0].alerts), reports[0].alerts)
        for number, report in enumerate(reports[1:], start=1):
            alert = next((m for m in report.alerts if m.startswith("v3/bigecho: 金額のある店がありません")), None)
            self.assertIsNotNone(alert, (number, report.alerts))
            self.assertIn("主な理由は壊れによる不明", alert)
            self.assertIn("unreadable 12", alert)
            self.assertIn(f"{number} 日目", alert)
            self.assertFalse(any(m.startswith("v3/bigecho:") for m in report.warnings if "金額" in m), report.warnings)

    def test_partial_drop_against_the_last_good_publish_keeps_alerting(self):
        # data-3: 金額のある店が大きく減ったまま（12 → 2）。前回の公開との比べ（1 日目だけ）に頼らず、最後に正常だった公開の
        # 金額のある店の数（状態のファイル）と比べて、2 日目以降も ::error:: で知らせる
        reports = self.bigecho_days([f"be-{i:03d}" for i in range(10)])
        self.assertTrue(any("前回の公開から大きく変わりました（12 → 2）" in m for m in reports[1].alerts), reports[1].alerts)
        for report in reports[2:]:
            alert = next((m for m in report.alerts if "最後に正常だった公開" in m), None)
            self.assertIsNotNone(alert, report.alerts)
            self.assertIn("（12 → 2）", alert)
            self.assertIn("主な理由は壊れによる不明", alert)
        self.assertEqual(self.watch_state()["names"]["bigecho"]["good"]["priced"], 12)

    def test_unreadable_watch_state_is_treated_as_no_previous_collapse(self):
        path = self.root / "dist" / "v3" / v.V3_WATCH_FILE
        path.parent.mkdir(parents=True)
        path.write_text("{", encoding="utf-8")
        previous = {"manifest": {"files": {"jankara": {"count": 2}}}, "body": lambda name: None}
        for ident in (4, 9999):
            self.blank("jankara", ident, "period_undatable")
        report = self.watch(previous)
        self.assertTrue(any(v.V3_WATCH_FILE in m for m in report.warnings), report.warnings)
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") for m in report.alerts), "1 回目として ::error::")
        self.assertEqual(self.watch_state()["names"]["jankara"]["collapse"]["cause"], "period")

    def test_too_many_broken_shops_that_cannot_be_rebuilt_say_the_previous_entry_is_kept(self):
        # data-7: 直す数が上限を超えた回で、店を外した本体を組み直せなければ、「前回の項目は残さず」の知らせを出さない
        # （同じ回の「前回の項目を残します」と食い違わない）。上限を超えたことは残す知らせに書く
        self.edit("bigecho", "be-example", lambda row: row["tables"][0]["plans"][0]["rows"][0]["prices"].__setitem__(0, 2000))
        previous = {"manifest": {"files": {"bigecho": {"count": 2}}}, "body": lambda name: None}
        real = v3format.rebuild

        def rebuild(payload, name):
            if b"validate_data:" in payload:
                raise v3format.FormatError(["組み直せない"])
            return real(payload, name)
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)), mock.patch.object(v3format, "rebuild", rebuild):
            report = self.check(previous=previous)
        self.assertIn("bigecho", report.held)
        self.assertFalse(any(m.startswith("v3/bigecho:") and "前回の項目は残さず" in m for m in report.alerts), report.alerts)
        kept = next(m for m in report.deferred if m.startswith("v3/bigecho:"))
        self.assertIn("異常のある店が多すぎます（1 / 2 店", kept)
        self.assertIn("前回の項目を残します", kept)


class MonitorV3Tests(unittest.TestCase):
    SEQ = NOW - 30 * 3600

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dist = Path(temp.name)
        self.write_v2(NOW - 3600)
        files = {}
        (self.dist / "v3" / "f").mkdir(parents=True)
        for name in NAMES:
            body = v3format.rebuild((EXAMPLES / f"{name}.jsonl").read_bytes(), name)
            data = v3format.compress(body.payload)
            (self.dist / "v3" / "f" / f"{name}.{self.SEQ}.jsonl.xz").write_bytes(data)
            files[name] = {"seq": self.SEQ, "schema": 1, "sha256": body.sha256, "size": body.size, "xz": len(data),
                           "count": body.count, "checked_at": NOW - 7200,
                           "fresh": "" if name in ("common", "chains") else "0" * body.count}
        self.manifest = {"format": 3, "rev": NOW - 1800, "published_at": NOW - 1800, "requires": [], "files": files}
        self.save()

    def write_v2(self, checked_at: int, names=("jankara", "chains")) -> None:
        files = {name: {"checked_at": checked_at} for name in names}
        (self.dist / "manifest.json").write_text(json.dumps({"schema_version": 2, "files": files}), encoding="utf-8")

    def save(self) -> None:
        (self.dist / "v3" / "manifest.json").write_text(json.dumps(self.manifest), encoding="utf-8")

    def issues(self):
        return monitor.inspect_v3(self.dist, NOW)

    def notices(self) -> tuple[list, list]:
        notices: list = []
        return monitor.inspect_v3(self.dist, NOW, notices=notices), notices

    def test_healthy_v3_is_accepted(self):
        self.assertEqual(self.issues(), [])

    def test_a_chain_waiting_after_a_403_is_a_warning_in_v3_too(self):
        # 2026-12-20〜23: 歌広場が 403 の待ち（7 日）のあいだ、v3 の確認日時の遅れだけが失敗になり、毎日の更新が赤くなり続けた
        day = 86400
        held = (monitor.V3_HELD_HOURS + 6) * 3600
        self.manifest["files"]["bigecho"]["checked_at"] = NOW - held
        self.save()
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            path = source / monitor.STOP_FILES["bigecho"]

            def issues(shop_at: int, **record) -> list:
                document = {"shops": {"be-1": {"checked_at": shop_at}}}
                if record:
                    document["stopped"] = {"count": 2, "status": "HTTP 403", **record}
                path.write_text(json.dumps(document), encoding="utf-8")
                return [i for i in monitor.inspect_v3(self.dist, NOW, source=source) if i.startswith("v3/bigecho: 確認日時")]
            waiting = {"at": NOW - 3600, "until": NOW - 3600 + 7 * day}
            self.assertTrue(issues(NOW - held), "止めの記録が無ければ、今までどおり失敗")
            self.assertEqual(issues(NOW - held, **waiting), [])
            self.assertTrue(issues(NOW - 3600, **waiting), "元データは進んでいるのに v3 だけ遅れているなら、待ちのあいだでも失敗")
            self.assertTrue(issues(NOW - held, at=NOW - 9 * day, until=NOW - 3 * day), "待ちが明けて最初の巡回を過ぎても進まなければ失敗")
            # ジャンカラの v2 は、1 店も取れずに止められた回も確認日時が進む。v2 が新しいことだけで失敗にしない
            self.write_v2(NOW - 3600, ("jankara", "chains", "bigecho"))
            self.assertEqual(issues(NOW - held, **waiting), [])
            path.write_text("{", encoding="utf-8")
            self.assertTrue([i for i in monitor.inspect_v3(self.dist, NOW, source=source) if i.startswith("v3/bigecho: 確認日時")])

    def test_before_the_first_v3_publish_nothing_is_reported(self):
        shutil.rmtree(self.dist / "v3")
        self.assertEqual(self.issues(), [])

    def test_broken_xz_is_reported(self):
        path = self.dist / "v3" / "f" / f"kan.{self.SEQ}.jsonl.xz"
        path.write_bytes(b"\xfd7zXZ" + b"0" * (path.stat().st_size - 5))
        self.assertTrue(any(i.startswith("v3/kan:") and "読めません" in i for i in self.issues()), self.issues())
        path.unlink()
        self.assertTrue(any(i.startswith("v3/kan:") and "読めません" in i for i in self.issues()), self.issues())

    def test_mismatched_files_are_reported(self):
        self.manifest["files"]["maneki"]["sha256"] = "0" * 64
        self.manifest["files"]["bigecho"]["count"] = 5
        self.manifest["files"]["cotedazur"]["xz"] += 1
        self.save()
        issues = self.issues()
        self.assertTrue(any(i.startswith("v3/maneki:") and "sha256" in i for i in issues), issues)
        self.assertTrue(any(i.startswith("v3/bigecho:") and "count" in i for i in issues), issues)
        self.assertTrue(any(i.startswith("v3/cotedazur:") and "大きさ" in i for i in issues), issues)

    def test_fresh_must_have_one_character_per_shop(self):
        # fresh は本体の店の行に 1 文字ずつ（common・chains は空）。長さが違えば、どの文字がどの店か分からない
        self.manifest["files"]["bigecho"]["fresh"] = "0"
        self.manifest["files"]["common"]["fresh"] = "0"
        self.save()
        issues = self.issues()
        self.assertTrue(any(i.startswith("v3/bigecho:") and "fresh" in i for i in issues), issues)
        self.assertTrue(any(i.startswith("v3/common:") and "fresh" in i for i in issues), issues)
        for fresh in ({"be-example": 1}, "0A", "0 "):
            with self.subTest(fresh=fresh):
                self.manifest["files"]["bigecho"]["fresh"] = fresh
                self.manifest["files"]["common"]["fresh"] = ""
                self.save()
                self.assertTrue(any(i.startswith("v3/bigecho:") and "fresh" in i for i in self.issues()), self.issues())
        self.manifest["files"]["bigecho"]["fresh"] = "z-"
        self.save()
        self.assertEqual(self.issues(), [])

    def test_size_smaller_than_the_payload_is_rejected_before_hashing(self):
        self.manifest["files"]["chains"]["size"] = 10
        self.save()
        self.assertTrue(any(i.startswith("v3/chains:") and "読めません" in i for i in self.issues()))

    def test_required_names_and_manifest_shape(self):
        del self.manifest["files"]["jankara"]
        self.save()
        self.assertTrue(any(i.startswith("v3/jankara: 必須の項目") for i in self.issues()))
        self.manifest["rev"] = self.manifest["published_at"] - 1
        self.save()
        self.assertEqual(len(self.issues()), 1)
        self.manifest["rev"] = self.manifest["published_at"]
        self.manifest["files"]["../x"] = {}
        self.save()
        self.assertTrue(any("未対応" in i for i in self.issues()))

    def test_v3_rev_stalled_while_v2_moved_is_reported(self):
        self.manifest["published_at"] = self.manifest["rev"] = NOW - 25 * 3600
        self.save()
        self.write_v2(NOW - 600)
        self.assertTrue(any(i.startswith("v3: v2 は") and "進んでいません" in i for i in self.issues()), self.issues())
        self.write_v2(NOW - 2 * 3600 - 600)  # 23 時間ならまだ
        self.assertEqual(self.issues(), [])
        self.write_v2(NOW - 600, names=("chains", "kan"))  # 店の一覧と館の OCR は毎日進まないので比べない
        self.assertEqual(self.issues(), [])

    def replace_body(self, name: str, change) -> None:
        header, rows = read_rows(EXAMPLES / f"{name}.jsonl")
        payload = "".join(v3format.canonical_line(value) for value in [header, *change(rows)]).encode("utf-8")
        body = v3format.rebuild(payload, name)
        data = v3format.compress(body.payload)
        (self.dist / "v3" / "f" / f"{name}.{self.SEQ}.jsonl.xz").write_bytes(data)
        self.manifest["files"][name].update(sha256=body.sha256, size=body.size, xz=len(data), count=body.count)
        self.save()

    def test_published_chain_without_prices_is_a_notice_not_a_failure(self):
        # M1SILENT-01・POLICY-02: 配っている本体が金額なしに崩れていたら、前日と比べずに知らせる。ただし検査が意図して
        # 公開した本体（P2 (a)。特別期間の間ずっと続きうる）なので、失敗（issues）にはせず知らせ（notices）にする
        self.replace_body("jankara", lambda rows: [{"id": row["id"], "status": "unknown", "reason": "period_undatable"}
                                                   for row in rows])
        issues, notices = self.notices()
        self.assertEqual(issues, [])
        self.assertTrue(any(i.startswith("v3/jankara: 金額のある店がありません") for i in notices), notices)
        self.assertFalse(any("崩れています" in i for i in notices), notices)
        self.assertEqual(self.issues(), [], "notices を渡さなければ何も返さない")

    def test_published_chain_far_below_v2_is_a_notice(self):
        files = {"jankara": {"checked_at": NOW - 3600, "count": 2}, "bigecho": {"checked_at": NOW - 3600, "count": 40}}
        (self.dist / "manifest.json").write_text(json.dumps({"schema_version": 2, "files": files}), encoding="utf-8")
        issues, notices = self.notices()
        self.assertEqual(issues, [])
        self.assertEqual(len(notices), 1, notices)
        self.assertTrue(notices[0].startswith("v3/bigecho: 金額のある店が v2 の公開より大きく少ない"), notices)

    def test_published_chain_with_many_converter_errors_is_a_notice(self):
        # M1SILENT-01: 変換が conversion_error にした店が多すぎる本体は、期間の理由の店が多くても見逃さない（知らせ）
        self.replace_body("bigecho", lambda rows: [{"id": row["id"], "status": "unknown", "reason": "conversion_error",
                                                    "detail": "x"} for row in rows])
        with mock.patch.object(monitor, "V3_REPAIR_LIMIT", (1, 0)):
            issues, notices = self.notices()
        self.assertEqual(issues, [])
        self.assertTrue(any(i.startswith("v3/bigecho: 変換が conversion_error にした店が多すぎます（2 / 2 店") for i in notices),
                        notices)
        self.assertFalse(any("conversion_error にした店が多すぎます" in i for i in self.notices()[1]),
                         "上限（10 店）以下なら言わない")

    def test_published_chain_with_only_expected_unknown_shops_is_a_notice(self):
        # data-3: 決まった理由（period_no_table）の店は、金額のある店が 1 店以上あるときだけ使える店に数える（validate と同じ）
        self.replace_body("bigecho", lambda rows: [{"id": row["id"], "status": "unknown",
                                                    "reason": "unreadable" if row.get("status") == "priced" else row["reason"]}
                                                   for row in rows])
        issues, notices = self.notices()
        self.assertEqual(issues, [])
        self.assertTrue(any(i.startswith("v3/bigecho: 金額のある店がありません") for i in notices), notices)

    def test_published_chain_far_below_the_last_good_publish_is_a_notice(self):
        # data-3: 状態のファイル（dist/v3/price_watch.json）の、最後に正常だった公開の金額のある店の数と比べる
        (self.dist / "v3" / monitor.V3_WATCH_FILE).write_text(json.dumps(
            {"format": 1, "names": {"bigecho": {"good": {"day": "2026-11-20", "priced": 12, "unknown": {}},
                                                "collapse": {"cause": "broken", "since": "2026-11-21", "runs": 9}}}}),
            encoding="utf-8")
        issues, notices = self.notices()
        self.assertEqual(issues, [])
        notice = next(i for i in notices if i.startswith("v3/bigecho:"))
        self.assertIn("最後に正常だった公開（2026-11-20）", notice)
        self.assertIn("（12 → 1）", notice)
        (self.dist / "v3" / monitor.V3_WATCH_FILE).write_text("{", encoding="utf-8")
        self.assertEqual(self.notices(), ([], []), "読めない状態のファイルは比べない（失敗にしない）")

    def test_previous_entry_kept_for_days_is_a_failure(self):
        # POLICY-02: 新しい本体が何日も作れず、publish_v3 が前回の項目を残し続けている（checked_at が進まない）のは失敗
        self.manifest["files"]["jankara"]["checked_at"] = NOW - 4 * 86400  # v2 の jankara は NOW - 3600
        self.manifest["files"]["maneki"]["checked_at"] = NOW - 4 * 86400   # v2 に無い名前は今と比べる
        self.manifest["files"]["kan"]["checked_at"] = NOW - 30 * 86400     # 館は変わったときだけ読むので比べない
        self.save()
        issues = self.issues()
        self.assertTrue(any(i.startswith("v3/jankara: 確認日時") and "v2 の確認" in i and "前回の項目を残し続けて" in i
                            for i in issues), issues)
        self.assertTrue(any(i.startswith("v3/maneki: 確認日時") for i in issues), issues)
        self.assertFalse(any(i.startswith("v3/kan:") for i in issues), issues)
        self.assertEqual(len(issues), 2, issues)
        self.manifest["files"]["jankara"]["checked_at"] = NOW - 3600 - 71 * 3600  # 72 時間以内ならまだ
        self.manifest["files"]["maneki"]["checked_at"] = NOW - 7200
        self.save()
        self.assertEqual(self.issues(), [])
        self.write_v2(NOW - 10 * 86400)  # v2 も止まっているなら、v2 の検査（inspect）が知らせる。v3 は v2 と比べて遅れていない
        self.manifest["files"]["jankara"]["checked_at"] = NOW - 10 * 86400
        self.save()
        self.assertFalse(any(i.startswith("v3/jankara: 確認日時") for i in self.issues()), self.issues())

    def test_main_prints_notices_as_warnings_and_passes(self):
        # POLICY-02: 知らせだけなら終了コード 0（freshness を失敗にしない）。v2 の異常と v3 の異常は分けて数える
        self.replace_body("jankara", lambda rows: [{"id": row["id"], "status": "unknown", "reason": "period_undatable"}
                                                   for row in rows])
        with mock.patch.object(monitor, "inspect", return_value=[]), \
                mock.patch.object(monitor.time, "time", return_value=NOW), \
                mock.patch.object(sys, "argv", ["monitor_freshness.py", "--dist", str(self.dist)]), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(monitor.main(), 0)
        lines = [str(call.args[0]) for call in printed.call_args_list]
        self.assertTrue(any(line.startswith("::warning::v3 の知らせ") and "金額のある店がありません" in line for line in lines),
                        lines)
        self.assertFalse(any(line.startswith("::error::") for line in lines), lines)
        with mock.patch.object(monitor, "inspect", return_value=["jankara: 最終正常確認が80.0時間前（上限72時間）"]), \
                mock.patch.object(monitor.time, "time", return_value=NOW), \
                mock.patch.object(sys, "argv", ["monitor_freshness.py", "--dist", str(self.dist)]), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(monitor.main(), 1)
        lines = [str(call.args[0]) for call in printed.call_args_list]
        self.assertIn("::error::配信の異常: v2 1 件・v3 0 件", lines)

    def add_jankara_delta(self) -> tuple[str, dict]:
        """jankara を次の版にし、前の版からの差分を d に載せる。(差分のパス, 項目)。"""
        old = v3format.decompress((self.dist / "v3" / "f" / f"jankara.{self.SEQ}.jsonl.xz").read_bytes())
        header, rows = read_rows(EXAMPLES / "jankara.jsonl")
        rows[-1]["detail"] = "次の版"
        body = v3format.rebuild("".join(v3format.canonical_line(x) for x in [header, *rows]).encode("utf-8"), "jankara")
        seq = self.SEQ + 60
        data = v3format.compress(body.payload)
        (self.dist / "v3" / "f" / f"jankara.{seq}.jsonl.xz").write_bytes(data)
        delta = v3format.make_delta(old, body.payload, name="jankara", from_seq=self.SEQ, to_seq=seq)
        delta_xz = v3format.compress(delta)
        path = self.dist / "v3" / "f" / f"jankara.{self.SEQ}-{seq}.d.xz"
        path.write_bytes(delta_xz)
        entry = self.manifest["files"]["jankara"]
        entry.update(seq=seq, sha256=body.sha256, size=body.size, xz=len(data), count=body.count,
                     d={str(self.SEQ): {"xz": len(delta_xz), "size": len(delta)}})
        self.save()
        return path, entry

    def test_deltas_must_exist_and_match_the_manifest(self):
        # DELTA-04: manifest が指す差分のファイルがあり、大きさ・基点・半分未満が manifest と合うこと
        path, entry = self.add_jankara_delta()
        self.assertEqual(self.issues(), [])
        info = entry["d"][str(self.SEQ)]
        data = path.read_bytes()
        path.write_bytes(data + b"0")
        self.assertTrue(any(i.startswith("v3/jankara:") and "差分" in i and "大きさ" in i for i in self.issues()), self.issues())
        path.unlink()
        self.assertTrue(any(i.startswith("v3/jankara:") and "差分" in i for i in self.issues()), self.issues())
        path.write_bytes(data)
        info["size"] += 1  # 解いた大きさが違う
        self.save()
        self.assertTrue(any(i.startswith("v3/jankara:") and "差分" in i for i in self.issues()), self.issues())
        info["size"] -= 1
        entry["d"] = {str(entry["seq"]): info}  # 基点が seq より前でない
        self.save()
        self.assertTrue(any(i.startswith("v3/jankara:") and "差分" in i for i in self.issues()), self.issues())
        entry["d"] = {str(self.SEQ): {**info, "xz": entry["xz"]}}  # 本体の半分以上
        self.save()
        self.assertTrue(any(i.startswith("v3/jankara:") and "差分" in i for i in self.issues()), self.issues())

    def test_v2_inspection_is_unchanged_and_main_adds_v3(self):
        self.assertEqual(monitor.inspect.__code__.co_varnames[:3], ("dist", "now", "max_age_hours"))
        self.manifest["files"]["kan"]["sha256"] = "0" * 64
        self.save()
        with mock.patch.object(monitor, "inspect", return_value=[]), \
                mock.patch.object(monitor.time, "time", return_value=NOW), \
                mock.patch.object(sys, "argv", ["monitor_freshness.py", "--dist", str(self.dist)]):
            self.assertEqual(monitor.main(), 1)


@unittest.skipUnless((ROOT / ".github").is_dir(), "ワークフローの写しが要ります（毎日の関門の写しには無い）")
class WorkflowTextTests(unittest.TestCase):
    def test_push_data_publishes_v3_after_v2_and_keeps_v2_tests_apart(self):
        # PIPE-02: v2 を commit・push してから v3 を作る（v3 が止まっても殺されても v2 は公開済み）
        text = (ROOT / "scripts" / "push_data.sh").read_text(encoding="utf-8")
        v2_publish = text.index("PUBLISH_VALIDATED=1 python scripts/publish.py")
        v2_push = text.index('git commit -q -m "data: publish"\n')
        v3_build = text.index("timeout -k 30")
        self.assertLess(v2_publish, v2_push)
        self.assertLess(v2_push, v3_build)
        self.assertIn('case "${file##*/}" in v3_*) ;;', text)
        self.assertIn("node scripts/v3/convert_v3.mjs", text)
        self.assertIn("python scripts/validate_data.py --stage v3 --baseline origin/main --repair", text)
        self.assertIn("python scripts/v3/publish_v3.py", text)

    def test_refresh_notifies_v3_failures(self):
        text = (ROOT / ".github" / "workflows" / "refresh.yml").read_text(encoding="utf-8")
        self.assertLess(text.index("node-version: '22'"), text.index("name: Test parsers"))
        notify = text.split("name: Notify maintainers", 1)[1]
        self.assertIn("steps.publish.outputs.v3", notify)
        # PIPE2-08: 通知の本文に v3 の理由を入れる（ocr.yml も同じ）
        self.assertIn("steps.publish.outputs.v3_reasons", notify)
        self.assertIn("v3_reasons: ${{ steps.push.outputs.v3_reasons }}",
                      (ROOT / ".github" / "workflows" / "ocr.yml").read_text(encoding="utf-8"))
        # AUTO-03: v3 の知らせ（partial・failed・skipped）は別の issue に書き（Report v3 notices）、実行は失敗にしない。
        # 振る舞いは tests/test_workflow_ci.py が偽の gh で確かめる
        v3notice = text.split("name: Report v3 notices", 1)[1].split("- name:", 1)[0]
        self.assertIn("V3_RESULT: ${{ steps.publish.outputs.v3 }}", v3notice)
        self.assertIn("V3_REASONS: ${{ steps.publish.outputs.v3_reasons }}", v3notice)
        fail = text.split("name: Fail run when a step failed", 1)[1]
        self.assertNotIn("steps.publish.outputs.v3 != 'ok'", fail)
        # G2-ops-05: v3 の知らせの段（gh の一時的な失敗）では実行を失敗にしない（段は gh の失敗を ::warning:: にして終える）
        self.assertNotIn("steps.v3notice.outcome", fail)
        self.assertIn("steps.publish.outcome == 'failure'", fail)
        # PIPE2-02: 正しい減少の受け入れは、手で動かすときの入力からその回だけ渡す
        self.assertIn("v3_accept_drop:", text.split("schedule:", 1)[0])
        publish = text.split("name: Publish data", 1)[1].split("- name:", 1)[0]
        self.assertIn("V3_ACCEPT_DROP: ${{ inputs.v3_accept_drop }}", publish)

    @unittest.skipUnless(BASH, "bash が要ります")
    def test_refresh_notice_tells_the_v3_reasons(self):
        # AUTO-03: partial は v2 の issue ではなく、v3 の知らせの issue に理由つきで書く。値は env で渡す（SEC-04）
        v2_script = self.step_script("refresh.yml", "Notify maintainers about refresh failure or recovery")
        script = self.step_script("refresh.yml", "Report v3 notices")
        self.assertNotIn("${{", v2_script)
        self.assertNotIn("${{", script)
        with tempfile.TemporaryDirectory() as temp:
            fake = Path(temp) / "bin"
            fake.mkdir()
            log = Path(temp) / "gh.log"
            (fake / "gh").write_text(f'#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "{log.as_posix()}"\n',
                                     encoding="utf-8", newline="\n")
            (fake / "gh").chmod(0o755)
            env = {**os.environ, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}", "GITHUB_RUN_ID": "1",
                   "GITHUB_REPOSITORY": "o/r", "PUBLISH_OUTCOME": "success", "FRESHNESS_OUTCOME": "success",
                   "V3_RESULT": "partial", "V3_REASONS": "実データの試験"}
            proc = subprocess.run([BASH, "-c", v2_script], env=env, capture_output=True, text=True, encoding="utf-8",
                                  errors="replace", timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertNotIn("issue create", log.read_text(encoding="utf-8") if log.exists() else "")
            proc = subprocess.run([BASH, "-c", script], env=env, capture_output=True, text=True, encoding="utf-8",
                                  errors="replace", timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            sent = log.read_text(encoding="utf-8")
        self.assertIn("issue create --title [Data CI] v3 notice", sent)
        self.assertIn("v3 の理由: 実データの試験", sent)
        self.assertIn("v3 は公開しましたが", sent)

    def test_data_safety_runs_the_fixed_v3_tests_without_real_data(self):
        # P1: 毎日の v3 の関門（実データの無い写しで流す固定データの試験）と同じものを、コードの push でも流す
        text = (ROOT / ".github" / "workflows" / "data-safety.yml").read_text(encoding="utf-8")
        step = text.split("name: v3 fixed-data tests", 1)[1].split("- name:", 1)[0]
        self.assertIn("cp -R scripts tests schema data", step)
        self.assertIn("node --test", step)
        push = (ROOT / "scripts" / "push_data.sh").read_text(encoding="utf-8")
        self.assertIn("cp -R \"$dir\"", push)
        self.assertIn("for dir in scripts tests schema data", push)

    @staticmethod
    def step_script(workflow: str, step: str) -> str:
        """ワークフローの手順の run: | の中身（字下げを外したもの）。"""
        text = (ROOT / ".github" / "workflows" / workflow).read_text(encoding="utf-8")
        block = text.split(f"name: {step}\n", 1)[1].split("        run: |\n", 1)[1]
        lines = []
        for line in block.splitlines():
            if line.strip() and not line.startswith("          "):
                break
            lines.append(line[10:])
        return "\n".join(lines) + "\n"

    @unittest.skipUnless(BASH, "bash が要ります")
    def test_ocr_results_are_found_when_only_one_shard_was_read(self):
        # 2026-12-23: 成果物が 1 つだけのとき download-artifact は reads/ の直下に置く。reads/*/reads.json だけを見て、結果を失った
        script = self.step_script("ocr.yml", "Store results")
        stub = ('python() { if [ "$1" = -c ]; then "$REAL_PYTHON" "$@"; else printf "%s\\n" "$@"; fi; }\n')
        cases = [(["reads/reads.json"], "[0]", 0), (["reads/reads-0/reads.json", "reads/reads-1/reads.json"], "[0, 1]", 0),
                 (["reads/reads-0/reads.json"], "[0, 1]", 1), ([], "[0]", 1)]
        for files, shards, code in cases:
            with self.subTest(files=files, shards=shards), tempfile.TemporaryDirectory() as directory:
                (Path(directory) / "reads").mkdir()
                for name in files:
                    (Path(directory) / name).parent.mkdir(parents=True, exist_ok=True)
                    (Path(directory) / name).write_text("[]", encoding="utf-8")
                run = subprocess.run([BASH, "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", stub + script], cwd=directory,
                                     env={**os.environ, "READ_RESULT": "success", "SHARDS": shards,
                                          "REAL_PYTHON": sys.executable.replace("\\", "/")},
                                     capture_output=True, text=True, encoding="utf-8")
                self.assertEqual(run.returncode, code, run.stdout + run.stderr)
                if code == 0:
                    self.assertEqual([line for line in run.stdout.splitlines() if line.endswith("reads.json")], files)
                else:
                    self.assertNotIn("ocr/merge.py", run.stdout)

    @unittest.skipUnless(BASH, "bash が要ります")
    def test_refresh_test_parsers_leave_out_v3_tests(self):
        # PIPE-03: v2 の関門（refresh の Test parsers）に v3 の試験を入れない。v3 の試験は data-safety が流す
        script = self.step_script("refresh.yml", "Test parsers")
        failing = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.fail('x')\n"
        passing = "import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        pass\n"
        with tempfile.TemporaryDirectory() as temp:
            tests = Path(temp) / "tests"
            tests.mkdir()
            (tests / "test_ok.py").write_text(passing, encoding="utf-8")
            (tests / "test_validate_x.py").write_text(passing, encoding="utf-8")
            (tests / "test_v3_broken.py").write_text(failing, encoding="utf-8")
            # FIXWF-05: ワークフローの作りの試験も関門に入れない（data-safety が流す）
            (tests / "test_workflow_ci.py").write_text(failing, encoding="utf-8")
            run = lambda: subprocess.run([BASH, "-c", script], cwd=temp, capture_output=True, text=True,
                                         encoding="utf-8", errors="replace", timeout=120)
            proc = run()
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("Ran 2 tests", proc.stderr, "v3 以外の試験（test_validate_* も）は流す")
            (tests / "test_broken.py").write_text(failing, encoding="utf-8")
            self.assertNotEqual(run().returncode, 0, "v2 の試験の失敗は今までどおり止める")
        data_safety = (ROOT / ".github" / "workflows" / "data-safety.yml").read_text(encoding="utf-8")
        self.assertIn('-p "test_*.py"', data_safety)

    @unittest.skipUnless(BASH, "bash が要ります")
    def test_ocr_notice_tells_when_publish_left_no_v3_result(self):
        # ILIFE-08: publish が動かなかった・途中で止まった回は v3 の結果が空。「v3 の失敗」と読める文にしない
        script = self.step_script("ocr.yml", "Notify maintainers about OCR failure or recovery")
        with tempfile.TemporaryDirectory() as temp:
            fake = Path(temp) / "bin"
            fake.mkdir()
            log = Path(temp) / "gh.log"
            (fake / "gh").write_text(f'#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "{log.as_posix()}"\n',
                                     encoding="utf-8", newline="\n")
            (fake / "gh").chmod(0o755)

            def notify(**results):
                log.unlink(missing_ok=True)
                env = {**os.environ, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}", "PLAN_RESULT": "success",
                       "READ_RESULT": "success", "PUBLISH_RESULT": "success", "SHARDS": "[]",
                       "FRESHNESS_RESULT": "success", "V3_RESULT": "ok", "GITHUB_RUN_ID": "1",
                       "GITHUB_REPOSITORY": "o/r", **results}
                proc = subprocess.run([BASH, "-c", script], env=env, capture_output=True, text=True, encoding="utf-8",
                                      errors="replace", timeout=60)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                return log.read_text(encoding="utf-8") if log.exists() else ""

            empty = notify(PUBLISH_RESULT="failure", V3_RESULT="")
            self.assertIn("issue create", empty)
            self.assertIn("v3 の結果がありません", empty)
            # v2 の失敗に添える v3 の結果の読み方
            failed = notify(FRESHNESS_RESULT="failure", V3_RESULT="failed")
            self.assertIn("v2 は公開できましたが、v3 の公開に失敗", failed)
            self.assertNotIn("v3 の結果がありません", failed)
            self.assertNotIn("issue create", notify())
            # AUTO-03: v2 が健全なら、v3 の失敗・知らせは v2 の issue に書かない（v3 の知らせの issue に書く）
            self.assertNotIn("issue create", notify(V3_RESULT="failed"))
            self.assertNotIn("issue create", notify(V3_RESULT="partial"))

    def test_ocr_passes_the_v3_result_to_the_monitor(self):
        text = (ROOT / ".github" / "workflows" / "ocr.yml").read_text(encoding="utf-8")
        publish = text.split("\n  publish:", 1)[1].split("\n  monitor:", 1)[0]
        self.assertIn("v3: ${{ steps.push.outputs.v3 }}", publish)
        self.assertIn("id: push", publish)
        monitor_job = text.split("\n  monitor:", 1)[1]
        self.assertIn("V3_RESULT: ${{ needs.publish.outputs.v3 }}", monitor_job)
        # AUTO-03: v3 の知らせでは実行を失敗にしない（別の issue に書く）
        v3notice = monitor_job.split("name: Report v3 notices", 1)[1].split("- name:", 1)[0]
        self.assertIn("V3_RESULT: ${{ needs.publish.outputs.v3 }}", v3notice)
        self.assertIn("V3_REASONS: ${{ needs.publish.outputs.v3_reasons }}", v3notice)
        self.assertNotIn("needs.publish.outputs.v3 != 'ok'", monitor_job)
        # FIXWF-01: 知らせの鍵と元の文も渡す
        self.assertIn("v3_alerts: ${{ steps.push.outputs.v3_alerts }}", publish)
        self.assertIn("v3_alert_lines: ${{ steps.push.outputs.v3_alert_lines }}", publish)
        self.assertIn("V3_ALERTS: ${{ needs.publish.outputs.v3_alerts }}", v3notice)
        self.assertIn("V3_ALERT_LINES: ${{ needs.publish.outputs.v3_alert_lines }}", v3notice)
        refresh = (ROOT / ".github" / "workflows" / "refresh.yml").read_text(encoding="utf-8")
        refresh_notice = refresh.split("name: Report v3 notices", 1)[1].split("- name:", 1)[0]
        self.assertIn("V3_ALERTS: ${{ steps.publish.outputs.v3_alerts }}", refresh_notice)
        self.assertIn("V3_ALERT_LINES: ${{ steps.publish.outputs.v3_alert_lines }}", refresh_notice)


# push_data.sh を、検査・変換・公開を偽物にした一時 git リポジトリで動かす。
# 偽物の python は、出力を GitHub Actions（ubuntu。UTF-8）と同じく UTF-8 で書く。Windows で PYTHONIOENCODING も
# PYTHONUTF8 も無いと、管につないだ python の出力はロケールの符号（cp932）になり、試験が UTF-8 として読むと日本語が化ける
STUB_PY = """import os, pathlib, subprocess, sys, time
sys.stdout.reconfigure(encoding="utf-8")
args = sys.argv[1:]
if "--stage" in args and args[args.index("--stage") + 1] == "v3":
    mode = os.environ.get("STUB_V3_VALIDATE", "ok")
    if os.environ.get("V3_ACCEPT_DROP", "") != os.environ.get("STUB_EXPECT_ACCEPT", ""):
        print("::error::検査に V3_ACCEPT_DROP が届きません")
        sys.exit(1)
    if mode == "alert":
        print("::error::v3/jankara: 金額のある店がありません")
    for text in filter(None, os.environ.get("STUB_V3_ALERT_TEXT", "").split("|")):
        print("::error::" + text)
    sys.exit(1 if mode == "fail" else 0)
if sys.argv[0].endswith("/publish.py"):
    pathlib.Path("dist").mkdir(exist_ok=True)
    pathlib.Path("dist/manifest.json").write_text(os.environ["STUB_V2_CONTENT"] + "\\n", encoding="utf-8")
if sys.argv[0].endswith("publish_v3.py"):
    mode = os.environ.get("STUB_V3_PUBLISH", "ok")
    f = pathlib.Path("dist/v3/f")
    f.mkdir(parents=True, exist_ok=True)
    (f / "new.1.jsonl.xz").write_text("new\\n", encoding="utf-8")
    if mode == "fail":
        sys.exit(1)
    if mode == "hang":
        print("::error::v3 途中まで書いた知らせ", flush=True)
        time.sleep(1)  # 書いた行がログに渡ってから、この段に着いた合図を置く
        pathlib.Path(os.environ["STUB_HANG_MARK"]).write_text("1", encoding="utf-8")
        time.sleep(600)
    if mode == "race":
        # 1 回目だけ、ほかのワークフローが先に main を進める（PIPE2-04）
        mark = pathlib.Path(os.environ["STUB_RACE_MARK"])
        if not mark.exists():
            mark.write_text("1", encoding="utf-8")
            (f / "first.1.jsonl.xz").write_text("first\\n", encoding="utf-8")
            clone = os.environ["STUB_RACE_CLONE"]
            for command in (["pull", "-q", "origin", "main"], ["commit", "-q", "--allow-empty", "-m", "other"],
                            ["push", "-q", "origin", "HEAD:main"]):
                subprocess.run(["git", "-C", clone, *command], check=True)
    if mode == "lock":
        pathlib.Path(".git/index.lock").write_text("", encoding="utf-8")
    pathlib.Path("dist/v3/manifest.json").write_text("v3 new\\n", encoding="utf-8")
    if mode == "partial":
        print("::error::v3 kan: 前回の項目を残します")
"""


@unittest.skipUnless(BASH and GIT and NODE, "bash・git・node が要ります")
@unittest.skipIf(os.environ.get("V3_GATE"), "push_data.sh 自身を動かす遅い試験は、毎日の関門（V3_GATE）では流さない（data-safety で流す）")
class PushDataRunTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.origin = base / "origin.git"
        self.work = base / "work"
        self.git("init", "-q", "--bare", "-b", "main", str(self.origin), cwd=base)
        self.git("init", "-q", "-b", "main", str(self.work), cwd=base)
        files = {
            "scripts/push_data.sh": (ROOT / "scripts" / "push_data.sh").read_text(encoding="utf-8"),
            "scripts/validate_data.py": STUB_PY, "scripts/publish.py": STUB_PY,
            "scripts/v3/publish_v3.py": STUB_PY,
            "scripts/convert.mjs": "",
            "scripts/v3/convert_v3.mjs": ("process.exitCode = { fail: 1, partial: 2 }[process.env.STUB_V3_CONVERT] ?? 0;\n"
                                          "if (process.env.STUB_V3_CONVERT_ERROR) console.log('::error::' + process.env.STUB_V3_CONVERT_ERROR);\n"
                                          "if (process.env.STUB_V3_CONVERT === 'hang') setInterval(() => {}, 1000);\n"
                                          # v3 の段（bash -c build_v3）がほかから殺された回（メモリ不足の SIGKILL など）
                                          "if (process.env.STUB_V3_CONVERT === 'kill') process.kill(process.ppid, 'SIGKILL');\n"
                                          "if (process.env.STUB_V3_CONVERT === 'term') process.kill(process.ppid, 'SIGTERM');\n"),
            # python の固定データの試験（関門。POLICY-07）。写し（実データの無い所）で、V3_GATE を付けて流れることを確かめる
            "tests/test_v3_stub.py": ("import os, pathlib, unittest\n"
                                      "class T(unittest.TestCase):\n"
                                      "    def test_gate(self):\n"
                                      "        self.assertEqual(os.environ.get('V3_GATE'), '1')\n"
                                      "        self.assertFalse(pathlib.Path('source').exists(), '実データの無い写しで流す')\n"
                                      "        print('::error::said-in-a-test')\n"
                                      "        print('  ::warning::said-in-a-test', file=__import__('sys').stderr)\n"
                                      "        self.assertNotEqual(os.environ.get('STUB_V3_PYTEST'), 'fail')\n"
                                      # data-2: 運用の環境変数を関門の試験に渡さない
                                      "        for key in ('V3_ACCEPT_DROP', 'GITHUB_OUTPUT', 'V3_REASONS_FILE', 'V3_ALERTS_FILE'):\n"
                                      "            self.assertNotIn(key, os.environ)\n"),
            "tests/a.test.mjs": "import test from 'node:test';\ntest('v2', () => {});\n",
            # 固定データの試験（関門）と、実データ（source/）が無ければ飛ばす試験（知らせるだけ）。P1
            "tests/v3_a.test.mjs": ("import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
                                    "test('v3', () => assert.notEqual(process.env.STUB_V3_TEST, 'fail'));\n"),
            "tests/v3_real.test.mjs": ("import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
                                       "import { existsSync } from 'node:fs';\nimport { dirname, join } from 'node:path';\n"
                                       "import { fileURLToPath } from 'node:url';\n"
                                       "const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');\n"
                                       "test('実データ', { skip: !existsSync(join(ROOT, 'source', 'x.json')) }, () => "
                                       "assert.notEqual(process.env.STUB_V3_REAL, 'fail'));\n"),
            "source/x.json": "1\n", "dist/manifest.json": "v2 old\n", "dist/v3/manifest.json": "v3 old\n",
        }
        for rel, content in files.items():
            path = self.work / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "user.name", "test")
        self.git("config", "user.email", "test@example.invalid")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "init")
        self.git("remote", "add", "origin", str(self.origin))
        self.git("push", "-q", "origin", "HEAD:main")
        self.output = base / "github_output"

    def git(self, *args, cwd=None):
        return subprocess.run([GIT, *args], cwd=cwd or self.work, check=True, capture_output=True, text=True,
                              encoding="utf-8").stdout

    def run_push(self, **stubs):
        """push_data.sh を動かす。v2 の公開物（dist/manifest.json）は回ごとに違う中身にする（self.v2 に入れる）。"""
        self.v2 = f"v2 {time.time_ns()}\n"
        (self.work / "source" / "x.json").write_text(self.v2, encoding="utf-8", newline="")
        env = {**os.environ, "GITHUB_OUTPUT": str(self.output), "STUB_V2_CONTENT": self.v2.strip(), "RETRY_SLEEP": "0",
               **stubs}
        proc = subprocess.run([BASH, "scripts/push_data.sh", "data: test", "source/x.json"], cwd=self.work, env=env,
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        return proc

    def published(self, path: str) -> str:
        return self.git("show", f"origin/main:{path}") if path in self.git("ls-tree", "-r", "--name-only", "origin/main") \
            else ""

    def outputs(self) -> dict:
        lines = self.output.read_text(encoding="utf-8").strip().splitlines()
        return dict(line.split("=", 1) for line in lines)

    def state(self) -> str:
        return f"v3={self.outputs()['v3']}"

    def reasons(self) -> str:
        return self.outputs().get("v3_reasons", "")

    def test_v3_ok(self):
        proc = self.run_push()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/manifest.json"), self.v2)
        self.assertEqual(self.published("dist/v3/manifest.json"), "v3 new\n")
        self.assertEqual(self.state(), "v3=ok")

    def test_v2_is_published_even_when_each_v3_step_fails(self):
        # PIPE2-01・P1: 固定データの試験の失敗は関門（v3 を公開しない。前回の v3 が残る）
        for stubs in ({"STUB_V3_CONVERT": "fail"}, {"STUB_V3_VALIDATE": "fail"}, {"STUB_V3_PUBLISH": "fail"},
                      {"STUB_V3_CONVERT": "hang", "V3_TIME_LIMIT": "3"}, {"STUB_V3_TEST": "fail"}):
            with self.subTest(stubs=stubs):
                self.output.unlink(missing_ok=True)
                proc = self.run_push(**stubs)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn("::error::v3:", proc.stdout)
                self.git("fetch", "-q", "origin")
                self.assertEqual(self.published("dist/manifest.json"), self.v2, "v2 はこの回の中身を公開する")
                self.assertEqual(self.published("dist/v3/manifest.json"), "v3 old\n", "v3 は前回のまま")
                self.assertNotIn("dist/v3/f/new.1.jsonl.xz", self.git("ls-tree", "-r", "--name-only", "origin/main"))
                self.assertFalse((self.work / "dist" / "v3" / "f" / "new.1.jsonl.xz").exists(), "書きかけを残さない")
                self.assertEqual(self.state(), "v3=failed")

    def test_partial_v3_is_published_and_reported(self):
        # publish_v3 が一部の名前を前回のまま残した回と、変換が一部の名前を外した回
        # PIPE2-01・P1: 実データ（source/）に左右される試験の失敗では v3 を止めず、::warning:: と partial で知らせる
        # M1SILENT-01・IFAIL-04: 検査の知らせ（::error::。金額なしへの崩れ・規則の期限）も partial にする
        # PIPE2-08: 理由を出力 v3_reasons に書く（通知の本文に入れる）
        for stubs, reason in (({"STUB_V3_PUBLISH": "partial"}, "公開の知らせ"), ({"STUB_V3_CONVERT": "partial"}, "変換の失敗"),
                              ({"STUB_V3_CONVERT_ERROR": "v3/jankara: 曜日の表記を読めない"}, "変換の知らせ"),
                              ({"STUB_V3_REAL": "fail"}, "実データの試験"), ({"STUB_V3_VALIDATE": "alert"}, "検査の知らせ")):
            with self.subTest(stubs=stubs):
                self.output.unlink(missing_ok=True)
                proc = self.run_push(**stubs)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.git("fetch", "-q", "origin")
                self.assertEqual(self.published("dist/manifest.json"), self.v2)
                self.assertEqual(self.published("dist/v3/manifest.json"), "v3 new\n")
                self.assertEqual(self.state(), "v3=partial")
                self.assertEqual(self.reasons(), reason)
        self.assertIn("::warning::v3: 実データ", self.run_push(STUB_V3_REAL="fail").stdout)

    def alert_table(self) -> list[tuple[str, str]]:
        encoded = self.outputs().get("v3_alert_lines", "")
        text = base64.b64decode(encoded).decode("utf-8") if encoded else ""
        return [tuple(line.split(chr(9), 1)) for line in text.splitlines()]

    def test_v3_alerts_are_keyed_without_numbers(self):
        # FIXWF-01: 検査・変換・publish_v3 の ::error:: の文から、数字を除いた鍵の集合を出力 v3_alerts に書く
        drop = "v3/jankara: 金額のある店が {} 店減りました（{}。前回 {} 店）"
        self.run_push(STUB_V3_ALERT_TEXT=drop.format(12, "2026-12-04", "1,234"))
        self.assertEqual(self.state(), "v3=partial")
        keys = self.outputs()["v3_alerts"].split()
        self.assertEqual(len(keys), 1)
        self.assertRegex(keys[0], r"^[0-9a-f]{8}$")
        self.assertEqual(self.alert_table(), [(keys[0], drop.format(12, "2026-12-04", "1,234"))], "元の文は数字つき")
        # 数・日付だけ違う知らせは同じ鍵
        self.output.unlink()
        self.run_push(STUB_V3_ALERT_TEXT=drop.format(3, "2026-12-05", "987"))
        self.assertEqual(self.outputs()["v3_alerts"], keys[0])
        # 別の知らせ（検査・変換・公開）は別の鍵。同じ知らせは 1 つにまとめ、鍵の順に並べる
        self.output.unlink()
        self.run_push(STUB_V3_ALERT_TEXT=f"{drop.format(1, '2026-12-05', '2')}|{drop.format(5, '2026-12-06', '7')}",
                      STUB_V3_PUBLISH="partial", STUB_V3_CONVERT_ERROR="v3/chains: 変換できません")
        table = self.alert_table()
        self.assertEqual(len(table), 3, table)
        self.assertEqual(self.outputs()["v3_alerts"].split(), [key for key, _ in table])
        self.assertEqual([key for key, _ in table], sorted(key for key, _ in table))
        self.assertIn(keys[0], self.outputs()["v3_alerts"].split())
        texts = [text for _, text in table]
        self.assertIn("v3 kan: 前回の項目を残します", texts)
        self.assertIn("v3/chains: 変換できません", texts)
        # 40 を超えたら全体の鍵 1 つ
        self.output.unlink()
        self.run_push(STUB_V3_ALERT_TEXT="|".join(f"知らせ {chr(0x3042 + i)}" for i in range(41)))
        self.assertRegex(self.outputs()["v3_alerts"], r"^all:[0-9a-f]{16}$")
        self.assertEqual(len(self.alert_table()), 41)
        # 知らせが無い回は空
        self.output.unlink()
        self.run_push()
        self.assertEqual(self.state(), "v3=ok")
        self.assertEqual(self.outputs()["v3_alerts"], "")
        self.assertEqual(self.outputs()["v3_alert_lines"], "")

    def test_annotations_printed_by_the_gate_tests_are_not_real_ones(self):
        # 2027-01-01: 成功した実行に、試験の中の ::error:: が赤い注記として付いていた
        proc = self.run_push()
        self.assertEqual(self.state(), "v3=ok")
        lines = (proc.stdout + proc.stderr).splitlines()
        said = [line for line in lines if "said-in-a-test" in line]
        self.assertEqual(len(said), 2, said)
        self.assertEqual([line for line in said if line.lstrip().startswith("::")], [])

    def test_fixed_python_tests_are_part_of_the_gate(self):
        # POLICY-07: validate・publish_v3 の回帰を捕まえる python の v3 の試験も、写しで流して関門にする
        proc = self.run_push(STUB_V3_PYTEST="fail")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("::error::v3: 固定データの試験（python）に通りません", proc.stdout)
        self.assertEqual(self.state(), "v3=failed")
        self.assertEqual(self.reasons(), "固定データの試験")
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/manifest.json"), self.v2, "v2 は公開済み")
        self.assertEqual(self.published("dist/v3/manifest.json"), "v3 old\n")

    def test_gate_passes_while_the_operator_accepts_a_drop(self):
        # data-2: 手で動かした refresh の V3_ACCEPT_DROP は検査（validate_data.py）にだけ届け、関門の試験には渡さない
        proc = self.run_push(V3_ACCEPT_DROP="maneki", STUB_EXPECT_ACCEPT="maneki")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.state(), "v3=ok", proc.stdout + proc.stderr)
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/v3/manifest.json"), "v3 new\n")

    @unittest.skipIf(sys.platform == "win32", "process.kill の SIGKILL・SIGTERM を親の bash に送れるのは POSIX だけ")
    def test_unexpected_exit_of_the_v3_stage_is_reported_with_a_reason(self):
        # POLICY-06: 想定外の終了コードでも v3_reasons を書く。時間の上限の前の 137 は「時間の上限」としない
        for mode, reason in (("kill", "強制終了（終了コード 137）"), ("term", "想定外の終了（終了コード 143）")):
            with self.subTest(mode=mode):
                self.output.unlink(missing_ok=True)
                proc = self.run_push(STUB_V3_CONVERT=mode)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(self.state(), "v3=failed")
                self.assertEqual(self.reasons(), reason)
                # 知らせの文は「時間の上限の前に強制終了されました」と書くので、語そのものではなく、時間切れの文が出ていないことを確かめる
                self.assertNotIn("を超えて止めた", proc.stdout)
                self.assertNotIn("を使い切った", proc.stdout)
                self.git("fetch", "-q", "origin")
                self.assertEqual(self.published("dist/v3/manifest.json"), "v3 old\n")

    def test_exit_codes_of_the_v3_stage_all_have_a_reason(self):
        # POLICY-06: 終了コードの分け方（文で確かめる。上の試験は POSIX でしか動かない）
        text = (ROOT / "scripts" / "push_data.sh").read_text(encoding="utf-8")
        loop = text.split('timeout -k 30 "$left" bash -c build_v3', 1)[1].split("esac", 1)[0]
        self.assertIn('if [ "$code" = 137 ] && [ "$SECONDS" -ge "$deadline" ]; then code=124; fi', loop)
        self.assertIn('v3_reason "強制終了（終了コード 137）"', loop)
        self.assertIn('v3_reason "想定外の終了（終了コード $code）"', loop)

    def test_fixed_data_tests_run_without_real_data(self):
        # P1: 固定データの試験は実データの無い写しで流す。実データの試験はそこでは飛ばされ、作業場でだけ流れる
        proc = self.run_push(STUB_V3_TEST="fail")
        self.assertEqual(self.state(), "v3=failed")
        self.assertEqual(self.reasons(), "固定データの試験")
        self.assertIn("::error::v3: 固定データの試験に通りません", proc.stdout)
        self.assertNotIn("実データの試験に通りません", proc.stdout)

    def test_v3_push_race_rebuilds_on_the_latest_main(self):
        # PIPE2-04: v3 の push の前に main が進んだら、v3 のコミットを捨てて最新の main の上で作り直す
        clone = self.work.parent / "other"
        self.git("clone", "-q", str(self.origin), str(clone), cwd=self.work.parent)
        self.git("config", "user.name", "other", cwd=clone)
        self.git("config", "user.email", "other@example.invalid", cwd=clone)
        proc = self.run_push(STUB_V3_PUBLISH="race", STUB_RACE_CLONE=str(clone),
                             STUB_RACE_MARK=str(self.work.parent / "race.mark"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("main moved during the v3 push (attempt 1)", proc.stdout)
        self.assertIn("v3 pushed on attempt 2", proc.stdout)
        self.assertEqual(self.state(), "v3=ok")
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.git("log", "--format=%s", "-3", "origin/main").splitlines(),
                         ["data: publish v3", "other", "data: publish"])
        self.assertEqual(self.published("dist/manifest.json"), self.v2, "v2 は公開済みのまま")
        self.assertEqual(self.published("dist/v3/manifest.json"), "v3 new\n")
        tree = self.git("ls-tree", "-r", "--name-only", "origin/main")
        self.assertNotIn("dist/v3/f/first.1.jsonl.xz", tree, "1 回目に作った f/ を公開しない")
        self.assertFalse((self.work / "dist" / "v3" / "f" / "first.1.jsonl.xz").exists(), "1 回目の f/ を作業場に残さない")

    def test_v3_push_rejected_every_time_is_reported(self):
        # PIPE2-05: 5 回とも push できなければ ::error:: で知らせ、最後の回の後は載せ直さない
        hook = self.origin / "hooks" / "pre-receive"
        hook.write_text('#!/bin/sh\nwhile read old new ref; do\n'
                        '  if [ "$(git log -1 --format=%s "$new")" = "data: publish v3" ]; then exit 1; fi\n'
                        'done\nexit 0\n', encoding="utf-8", newline="\n")
        hook.chmod(0o755)
        proc = self.run_push()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(proc.stdout.count("main moved during the v3 push"), 5)
        self.assertIn("::error::v3: 5 回 push できなかったので", proc.stdout)
        self.assertEqual(self.state(), "v3=failed")
        self.assertEqual(self.reasons(), "push できない")
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/manifest.json"), self.v2)
        self.assertEqual(self.published("dist/v3/manifest.json"), "v3 old\n")

    def test_git_failure_in_the_v3_stage_keeps_exit_code_zero(self):
        # PIPE2-07: v3 の段の git の操作の失敗は v3=failed にし、終了コードは 0 のまま（v2 の失敗に見せない）
        lock = self.work / ".git" / "index.lock"
        self.addCleanup(lambda: lock.unlink(missing_ok=True))
        proc = self.run_push(STUB_V3_PUBLISH="lock")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("::error::v3: git の操作", proc.stdout)
        self.assertEqual(self.state(), "v3=failed")
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/manifest.json"), self.v2)

    def test_output_of_a_step_cut_off_by_the_time_limit_is_shown(self):
        # PIPE2-06: 時間の上限で切られた段の出力も、ログに残る（書きながら表示する）
        # 遅い機械では、止まる段（公開）より前の段で上限が来る。そのときは確かめたい場面になっていないので、上限を延ばしてやり直す
        mark = self.work.parent / "hang_mark"
        for limit in ("20", "60", "180"):
            self.output.unlink(missing_ok=True)
            proc = self.run_push(STUB_V3_PUBLISH="hang", V3_TIME_LIMIT=limit, STUB_HANG_MARK=str(mark))
            if mark.exists():
                break
        self.assertTrue(mark.exists(), "公開の段に着く前に時間の上限が来た\n" + proc.stdout + proc.stderr)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("::error::v3 途中まで書いた知らせ", proc.stdout)
        self.assertEqual(self.state(), "v3=failed")
        self.assertEqual(self.reasons(), "時間の上限")

    def test_v2_is_pushed_in_its_own_commit_before_v3(self):
        # PIPE-02: v2 の公開は v3 の段より前に push 済み。v3 は別のコミット
        proc = self.run_push()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.git("fetch", "-q", "origin")
        subjects = self.git("log", "--format=%s", "-3", "origin/main").splitlines()
        self.assertEqual(subjects[:2], ["data: publish v3", "data: publish"])
        self.assertEqual(self.git("show", "--name-only", "--format=", "origin/main~1").split(), ["dist/manifest.json"])
        self.assertLess(proc.stdout.index("pushed on attempt 1"), proc.stdout.index("v3: ok"))

    def test_hanging_v3_is_cut_off_by_the_time_limit(self):
        # PIPE-02: v3 の段が止まっても、時間の上限で切り、v2 の公開（済み）と終了コード 0 を守る
        started = time.monotonic()
        proc = self.run_push(STUB_V3_CONVERT="hang", V3_TIME_LIMIT="3")
        self.assertLess(time.monotonic() - started, 120)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("時間の上限", proc.stdout)
        self.assertEqual(self.state(), "v3=failed")
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/manifest.json"), self.v2)


class CautionPeriodsValidationTests(unittest.TestCase):
    """変換が足す「注意する幅」の期間（POLICIES.md 4.1）が、公開の段の検査で店ごと不明にされないこと。

    2026-12-11 の公開で、be-0411・be-1471（表の注記に日付の無い「お盆・特別期間は…」）の行が、足した先の年の期間
    （始まり 2028-03-15）で「今日から 366 日より先」に当たり、ふだんの日の金額ごと period_undatable になった。
    """

    def test_a_caution_period_far_ahead_is_not_a_misread_year(self):
        def row(period):
            return {"status": "priced", "schedule": {"regular": {"periods": [period]}}}
        tail = {"from": "2028-03-15", "to": None, "table": "?", "reason": "period_unknown", "label": v.V3_CAUTION_TAIL_LABEL}
        width = {"from": "2028-11-20", "to": "2029-01-12", "table": "?", "reason": "period_unknown",
                 "label": "冬季・年末年始" + v.V3_CAUTION_LABEL_SUFFIX}
        self.assertEqual(v._v3_row_problems(row(tail), TODAY), [])
        self.assertEqual(v._v3_row_problems(row(width), TODAY), [])
        # 通すのは、足した幅の label を持つ「不明にするだけの期間」に限る
        for broken in ({**tail, "label": "2028-03-15～: 春の特別料金"}, {**tail, "table": 1}, {**tail, "reason": "period_no_table"},
                       {key: value for key, value in tail.items() if key != "label"}):
            self.assertEqual([code for code, _ in v._v3_row_problems(row(broken), TODAY)], ["period_undatable"], broken)

    def test_the_labels_are_the_ones_the_converter_writes(self):
        lib = (ROOT / "scripts" / "v3" / "lib.mjs").read_text(encoding="utf-8")
        self.assertIn(f"export const CAUTION_TAIL_LABEL = '{v.V3_CAUTION_TAIL_LABEL}';", lib)
        self.assertIn(v.V3_CAUTION_LABEL_SUFFIX + "`", lib)

    @unittest.skipUnless(NODE, "node が要る")
    def test_converted_caution_shops_pass_the_row_check_on_any_day(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "bigecho.jsonl"
            proc = subprocess.run([NODE, "scripts/v3/bigecho.mjs", "--today", "2026-11-30", "--source",
                                   "tests/fixtures/v3/bigecho/shops.json", "--out", str(out)], cwd=ROOT,
                                  capture_output=True, text=True, encoding="utf-8", errors="replace")
            self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
            rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines() if line.strip()]
        rows = [item for item in rows if isinstance(item, dict) and "id" in item]
        cautioned = [item for item in rows if item.get("status") == "priced" and any(
            v._v3_caution_period(period) for period in item["schedule"]["regular"].get("periods") or [])]
        self.assertGreaterEqual(len(cautioned), 5)  # 見本の be-0411・be-0514・be-0554・be-0798・be-1155
        self.assertIn("be-0411", [item["id"] for item in cautioned])
        # 読んだ日のままの日・年が変わった後・1 年後のどの日に公開しても、足した幅の期間で店ごと不明にしない
        for day in (date(2026, 11, 30), date(2026, 12, 11), date(2027, 1, 5), date(2027, 6, 1), date(2027, 12, 1)):
            for item in cautioned:
                self.assertEqual(v._v3_row_problems(item, day), [], (item["id"], day))


if __name__ == "__main__":
    unittest.main()
