"""D4（v3 の組み込み）の試験。通信しない。

- scripts/validate_data.py の --stage v3（build/v3 の検査と、店ごとの修復）
- scripts/monitor_freshness.py の inspect_v3（dist/v3 の完全性と、v2 より v3 が遅れていないか）
- scripts/push_data.sh（v2 の公開の後に v3。v3 が失敗しても v2 は公開する）と refresh.yml・ocr.yml の通知

固定データは schema/v3/examples の本体を一時ディレクトリに写して使う。
"""
from __future__ import annotations

import hashlib
import json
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
        report = self.check()
        self.assertEqual(report.fatal, [])
        fixed = self.row("jankara", 4)
        self.assertEqual(fixed["reason"], "implausible")
        for key in ("name", "url", "prefecture", "address", "lat", "lng"):
            self.assertIn(key, fixed)
        self.assertNotIn("tables", fixed)
        self.assertEqual(self.check(repair=False).fatal, [])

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
        report = self.check()
        self.assertEqual((report.fatal, report.deferred), ([], []))
        fixed = self.row("kan", "kan-example")
        self.assertEqual((fixed["status"], fixed["reason"]), ("unknown", "conversion_error"))

    def test_too_many_broken_shops_stop_v3_without_rewriting(self):
        self.edit("bigecho", "be-example", lambda row: row["tables"][0]["plans"][0]["rows"][0]["prices"].__setitem__(0, 2000))
        before = (self.build / "bigecho.jsonl").read_bytes()
        with mock.patch.object(v, "V3_REPAIR_LIMIT", (0, 0)):
            report = self.check()
        self.assertTrue(any("異常のある店が多すぎます" in issue for issue in report.fatal), report.fatal)
        self.assertEqual((self.build / "bigecho.jsonl").read_bytes(), before)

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

    def test_sudden_drop_of_rows_stops_v3(self):
        previous = {"manifest": {"files": {"chains": {"count": 40}, "kan": {"count": 1}}}, "body": lambda name: None}
        report = self.check(previous=previous)
        self.assertTrue(any(m.startswith("v3/chains: 行の数が急に減りました（40 → 5）") for m in report.fatal), report.fatal)
        previous["manifest"]["files"]["chains"]["count"] = 9  # 4 行減っただけ（5 行未満）は止めない
        self.assertEqual(self.check(previous=previous).fatal, [])

    def test_priced_count_swing_and_dropped_names_only_warn(self):
        many = SimpleNamespace(rows=[{"status": "priced"}] * 30)
        previous = {"manifest": {"files": {"bigecho": {"count": 2}, "joyjoy": {"count": 3}}},
                    "body": lambda name: many if name == "bigecho" else None}
        report = self.check(previous=previous)
        self.assertEqual(report.fatal, [])
        self.assertTrue(any("金額のある店の数が大きく変わりました（30 → 1）" in m for m in report.warnings), report.warnings)
        self.assertTrue(any(m.startswith("v3/joyjoy: build/v3 に無いので") for m in report.warnings))

    def test_cli_v3_stage_runs_only_the_v3_check(self):
        report = v.V3Report()
        with mock.patch.object(v, "run_v3_validation", return_value=report) as run, \
                mock.patch.object(v, "run_validation") as v2, \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3", "--baseline", "origin/main",
                                                "--repair", "--today", "2026-11-30"]):
            self.assertEqual(v.main(), 0)
        v2.assert_not_called()
        self.assertEqual(run.call_args.args, ("origin/main", TODAY))
        self.assertEqual(run.call_args.kwargs, {"repair": True})
        report.fatal.append("x")
        with mock.patch.object(v, "run_v3_validation", return_value=report), \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "v3"]):
            self.assertEqual(v.main(), 1)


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
                           "count": body.count, "checked_at": NOW - 7200, "fresh": {}}
        self.manifest = {"format": 3, "rev": NOW - 1800, "published_at": NOW - 1800, "requires": [], "files": files}
        self.save()

    def write_v2(self, checked_at: int, names=("jankara", "chains")) -> None:
        files = {name: {"checked_at": checked_at} for name in names}
        (self.dist / "manifest.json").write_text(json.dumps({"schema_version": 2, "files": files}), encoding="utf-8")

    def save(self) -> None:
        (self.dist / "v3" / "manifest.json").write_text(json.dumps(self.manifest), encoding="utf-8")

    def issues(self):
        return monitor.inspect_v3(self.dist, NOW)

    def test_healthy_v3_is_accepted(self):
        self.assertEqual(self.issues(), [])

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

    def test_v2_inspection_is_unchanged_and_main_adds_v3(self):
        self.assertEqual(monitor.inspect.__code__.co_varnames[:3], ("dist", "now", "max_age_hours"))
        self.manifest["files"]["kan"]["sha256"] = "0" * 64
        self.save()
        with mock.patch.object(monitor, "inspect", return_value=[]), \
                mock.patch.object(monitor.time, "time", return_value=NOW), \
                mock.patch.object(sys, "argv", ["monitor_freshness.py", "--dist", str(self.dist)]):
            self.assertEqual(monitor.main(), 1)


class WorkflowTextTests(unittest.TestCase):
    def test_push_data_publishes_v3_after_v2_and_keeps_v2_tests_apart(self):
        text = (ROOT / "scripts" / "push_data.sh").read_text(encoding="utf-8")
        v2_publish = text.index("PUBLISH_VALIDATED=1 python scripts/publish.py")
        v3_publish = text.index("build_v3 || code=$?")
        add = text.index("git add dist\n")
        self.assertLess(v2_publish, v3_publish)
        self.assertLess(v3_publish, add)
        self.assertIn('case "${file##*/}" in v3_*) ;;', text)
        self.assertIn("node scripts/v3/convert_v3.mjs", text)
        self.assertIn("python scripts/validate_data.py --stage v3 --baseline origin/main --repair", text)
        self.assertIn("python scripts/v3/publish_v3.py", text)

    def test_refresh_notifies_v3_failures(self):
        text = (ROOT / ".github" / "workflows" / "refresh.yml").read_text(encoding="utf-8")
        self.assertLess(text.index("node-version: '22'"), text.index("name: Test parsers"))
        notify = text.split("name: Notify maintainers", 1)[1]
        self.assertIn("steps.publish.outputs.v3", notify)
        fail = text.split("name: Fail run when a step failed", 1)[1]
        self.assertIn("steps.publish.outputs.v3 != 'ok'", fail)

    def test_ocr_passes_the_v3_result_to_the_monitor(self):
        text = (ROOT / ".github" / "workflows" / "ocr.yml").read_text(encoding="utf-8")
        publish = text.split("\n  publish:", 1)[1].split("\n  monitor:", 1)[0]
        self.assertIn("v3: ${{ steps.push.outputs.v3 }}", publish)
        self.assertIn("id: push", publish)
        monitor_job = text.split("\n  monitor:", 1)[1]
        self.assertIn("V3_RESULT: ${{ needs.publish.outputs.v3 }}", monitor_job)
        self.assertIn("needs.publish.outputs.v3 != 'ok'", monitor_job)


# push_data.sh を、検査・変換・公開を偽物にした一時 git リポジトリで動かす
STUB_PY = """import os, pathlib, sys
args = sys.argv[1:]
if "--stage" in args and args[args.index("--stage") + 1] == "v3":
    sys.exit(1 if os.environ.get("STUB_V3_VALIDATE") == "fail" else 0)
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
    pathlib.Path("dist/v3/manifest.json").write_text("v3 new\\n", encoding="utf-8")
    if mode == "partial":
        print("::error::v3 kan: 前回の項目を残します")
"""


@unittest.skipUnless(BASH and GIT and NODE, "bash・git・node が要ります")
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
            "scripts/v3/convert_v3.mjs": "process.exitCode = { fail: 1, partial: 2 }[process.env.STUB_V3_CONVERT] ?? 0;\n",
            "tests/a.test.mjs": "import test from 'node:test';\ntest('v2', () => {});\n",
            "tests/v3_a.test.mjs": ("import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
                                    "test('v3', () => assert.notEqual(process.env.STUB_V3_TEST, 'fail'));\n"),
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
        env = {**os.environ, "GITHUB_OUTPUT": str(self.output), "STUB_V2_CONTENT": self.v2.strip(), **stubs}
        proc = subprocess.run([BASH, "scripts/push_data.sh", "data: test", "source/x.json"], cwd=self.work, env=env,
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        return proc

    def published(self, path: str) -> str:
        return self.git("show", f"origin/main:{path}") if path in self.git("ls-tree", "-r", "--name-only", "origin/main") \
            else ""

    def state(self) -> str:
        return self.output.read_text(encoding="utf-8").strip().splitlines()[-1]

    def test_v3_ok(self):
        proc = self.run_push()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.git("fetch", "-q", "origin")
        self.assertEqual(self.published("dist/manifest.json"), self.v2)
        self.assertEqual(self.published("dist/v3/manifest.json"), "v3 new\n")
        self.assertEqual(self.state(), "v3=ok")

    def test_v2_is_published_even_when_each_v3_step_fails(self):
        for stubs in ({"STUB_V3_TEST": "fail"}, {"STUB_V3_CONVERT": "fail"}, {"STUB_V3_VALIDATE": "fail"},
                      {"STUB_V3_PUBLISH": "fail"}):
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
        for stubs in ({"STUB_V3_PUBLISH": "partial"}, {"STUB_V3_CONVERT": "partial"}):
            with self.subTest(stubs=stubs):
                self.output.unlink(missing_ok=True)
                proc = self.run_push(**stubs)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.git("fetch", "-q", "origin")
                self.assertEqual(self.published("dist/manifest.json"), self.v2)
                self.assertEqual(self.published("dist/v3/manifest.json"), "v3 new\n")
                self.assertEqual(self.state(), "v3=partial")


if __name__ == "__main__":
    unittest.main()
