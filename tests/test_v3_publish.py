"""scripts/v3/publish_v3.py と scripts/v3/chains.mjs の試験。

固定データ（schema/v3/examples の本体と、作った seen・元データ）を一時ディレクトリに置いて公開する。
中断・同じ中身・中身の変化・rev が下がらない・名前が消える・片付け・v2 を変えないことを確かめる。node が要る。
"""
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "v3"))

import format as v3  # noqa: E402
import publish  # noqa: E402
import publish_v3  # noqa: E402

EXAMPLES = ROOT / "schema" / "v3" / "examples"
NAMES = ("bigecho", "chains", "common", "cotedazur", "jankara", "kan", "maneki")
NOW = 1796012345  # 例の manifest の published_at
DAY = 86400
# 例の manifest の checked_at・fresh になる確認日時
SEEN = {
    "source/prices.json": {"4": 1796001566, "9999": 1796001566 - 86400},
    "source/chain_prices.json": {"be-example": 1796001911, "be-example2": 1796001911 - 10800},
    "source/cotedazur_prices.json": {"cd-example": 1796004683},
    "source/maneki_prices.json": {"mn-example": 1796003000},
}
KAN = {"kan-example": {"key": "k", "latest_key": "k", "verified_at": 1795980000, "checked_at": 1795000000,
                       "url": "https://karaokekan.net/shop2price/image/999/0"}}
CHAINS_UPDATED_AT = 1795912317


def read_lines(path):
    lines = path.read_text(encoding="utf-8").splitlines()
    return json.loads(lines[0]), [json.loads(line) for line in lines[1:]]


def write_lines(path, header, rows):
    path.write_text("".join(json.dumps(value, ensure_ascii=False) + "\n" for value in [header, *rows]),
                    encoding="utf-8", newline="")


class Fixture:
    """jankara-data と同じ並びの一時ディレクトリ。"""

    def __init__(self, base: Path):
        self.root = base
        self.build = base / "build" / "v3"
        self.out = base / "dist" / "v3"
        self.build.mkdir(parents=True)
        for name in NAMES:
            shutil.copy(EXAMPLES / f"{name}.jsonl", self.build / f"{name}.jsonl")
        (base / "source").mkdir()
        self.write_json("source/seen.json", {"schema_version": 1, "files": SEEN, "tried": {}, "lists": {}})
        self.write_json("source/ocr.json", {"schema_version": 1, "updated_at": 1, "shops": KAN})
        self.write_json("chains.json", {"schema_version": 1, "updated_at": CHAINS_UPDATED_AT, "shops": []})
        # v2 の配信物（触らないことを確かめる）
        (base / "dist").mkdir(exist_ok=True)
        (base / "dist" / "manifest.json").write_bytes(b'{"files":{},"schema_version":2}')
        (base / "dist" / "jankara.json.xz").write_bytes(b"v2 body")

    def write_json(self, rel, value):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")

    def publish(self, now=NOW):
        return publish_v3.publish(self.root, now=now)

    def manifest(self):
        return json.loads((self.out / "manifest.json").read_text(encoding="utf-8"))

    def files(self):
        folder = self.out / "f"
        return sorted(path.name for path in folder.iterdir()) if folder.is_dir() else []

    def snapshot(self):
        return {str(path.relative_to(self.root)): path.read_bytes()
                for path in sorted(self.root.joinpath("dist").rglob("*")) if path.is_file()}


class PublishTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.fx = Fixture(Path(self.temp.name))

    def assertPublished(self, result):
        self.assertEqual(result.code, 0, result.errors)
        manifest = self.fx.manifest()
        self.assertEqual(manifest, result.manifest)
        for name, entry in manifest["files"].items():
            path = self.fx.out / publish_v3.file_path(name, entry["seq"])
            body = v3.load(path.read_bytes(), name, sha256=entry["sha256"], size=entry["size"])
            self.assertEqual((path.stat().st_size, body.count), (entry["xz"], entry["count"]))
        return manifest


class FirstPublishTest(PublishTestCase):
    def test_matches_the_example_manifest(self):
        result = self.fx.publish()
        manifest = self.assertPublished(result)
        self.assertTrue(result.written)
        example = json.loads((EXAMPLES / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual((manifest["format"], manifest["rev"], manifest["published_at"], manifest["requires"]),
                         (3, NOW, NOW, []))
        self.assertEqual(sorted(manifest["files"]), sorted(NAMES))
        for name, entry in manifest["files"].items():
            with self.subTest(name=name):
                expected = dict(example["files"][name])
                if name == "common":  # common は本体の日付（2026-11-30）の 0 時（日本時間）
                    expected["checked_at"] = int(datetime(2026, 11, 30, tzinfo=timezone(timedelta(hours=9))).timestamp())
                self.assertEqual(entry, {**expected, "seq": NOW})
        self.assertEqual(self.fx.files(), sorted(f"{name}.{NOW}.jsonl.xz" for name in NAMES))
        self.assertFalse((self.fx.out / publish_v3.RETIRED_FILE).exists())

    def test_does_not_touch_v2(self):
        before = {key: value for key, value in self.fx.snapshot().items() if not key.startswith("dist\\v3")
                  and not key.startswith("dist/v3")}
        self.assertPublished(self.fx.publish())
        after = {key: value for key, value in self.fx.snapshot().items() if not key.startswith("dist\\v3")
                 and not key.startswith("dist/v3")}
        self.assertEqual(after, before)

    def test_manifest_bytes_are_compact_and_sorted(self):
        self.fx.publish()
        text = (self.fx.out / "manifest.json").read_text(encoding="utf-8")
        self.assertEqual(text, json.dumps(json.loads(text), sort_keys=True, ensure_ascii=False,
                                          separators=(",", ":")) + "\n")

    def test_main_reports_and_returns_code(self):
        with mock.patch("sys.stdout") as stdout:
            code = publish_v3.main(["--root", str(self.fx.root), "--now", str(NOW)])
        self.assertEqual(code, 0)
        printed = "".join(call.args[0] for call in stdout.write.call_args_list)
        self.assertIn(f"rev {NOW}", printed)
        (self.fx.build / "jankara.jsonl").unlink()
        with mock.patch("sys.stdout") as stdout:
            code = publish_v3.main(["--root", str(self.fx.root), "--now", str(NOW + 10)])
        self.assertEqual(code, 1)
        printed = "".join(call.args[0] for call in stdout.write.call_args_list)
        self.assertIn("::error::v3 必須の jankara", printed)


class RepublishTest(PublishTestCase):
    def test_same_content_keeps_manifest_and_rev(self):
        self.fx.publish()
        before = self.fx.snapshot()
        result = self.fx.publish(NOW + 3600)
        self.assertEqual(result.code, 0, result.errors)
        self.assertFalse(result.written)
        self.assertEqual(result.manifest["rev"], NOW)
        self.assertEqual(self.fx.snapshot(), before)

    def test_new_check_time_changes_rev_but_not_seq(self):
        self.fx.publish()
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        seen["files"]["source/chain_prices.json"]["be-example2"] = 1796001911 + 600
        self.fx.write_json("source/seen.json", seen)
        manifest = self.assertPublished(self.fx.publish(NOW + 3600))
        self.assertEqual(manifest["rev"], NOW + 3600)
        entry = manifest["files"]["bigecho"]
        self.assertEqual((entry["seq"], entry["checked_at"], entry["fresh"]), (NOW, 1796001911 + 600, {"be-example": 600}))
        self.assertEqual(len(self.fx.files()), len(NAMES))  # 本体は書き直さない

    def test_changed_body_gets_a_new_path_and_old_one_is_kept_for_a_day(self):
        self.fx.publish()
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        write_lines(self.fx.build / "bigecho.jsonl", header, rows[:1])  # be-example2 を外す
        later = NOW + 3600
        manifest = self.assertPublished(self.fx.publish(later))
        self.assertEqual(manifest["rev"], later)
        self.assertEqual(manifest["files"]["bigecho"]["seq"], later)
        self.assertEqual(manifest["files"]["bigecho"]["count"], 1)
        self.assertEqual({name: entry["seq"] for name, entry in manifest["files"].items() if name != "bigecho"},
                         {name: NOW for name in NAMES if name != "bigecho"})
        old = f"bigecho.{NOW}.jsonl.xz"
        self.assertIn(old, self.fx.files())
        retired = json.loads((self.fx.out / "retired.json").read_text(encoding="utf-8"))
        self.assertEqual(retired, {f"f/{old}": later})
        # 24 時間たつ前は残す（取得中の端末のため）。たったら消す
        result = self.fx.publish(later + DAY - 1)
        self.assertFalse(result.written)
        self.assertIn(old, self.fx.files())
        result = self.fx.publish(later + DAY)
        self.assertEqual(result.deleted, [f"f/{old}"])
        self.assertNotIn(old, self.fx.files())
        self.assertEqual(json.loads((self.fx.out / "retired.json").read_text(encoding="utf-8")), {})
        self.assertEqual(len(self.fx.files()), len(NAMES))

    def test_rev_does_not_go_down(self):
        self.fx.publish()
        manifest = self.fx.manifest()
        manifest["rev"] = NOW + 5000  # 時計の進んだ機械で出した版
        (self.fx.out / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        write_lines(self.fx.build / "bigecho.jsonl", header, rows[:1])
        manifest = self.assertPublished(self.fx.publish(NOW + 10))
        self.assertEqual((manifest["rev"], manifest["published_at"]), (NOW + 5001, NOW + 10))
        self.assertEqual(manifest["files"]["bigecho"]["seq"], NOW + 5001)

    def test_unreadable_previous_manifest_stops(self):
        self.fx.publish()
        (self.fx.out / "manifest.json").write_text("{broken", encoding="utf-8")
        before = self.fx.snapshot()
        result = self.fx.publish(NOW + 10)
        self.assertEqual(result.code, 1)
        self.assertIn("前の manifest を読めません", result.errors[0])
        self.assertEqual(self.fx.snapshot(), before)

    def test_missing_previous_file_gets_a_new_path(self):
        self.fx.publish()
        (self.fx.out / "f" / f"kan.{NOW}.jsonl.xz").unlink()
        manifest = self.assertPublished(self.fx.publish(NOW + 10))
        self.assertEqual(manifest["files"]["kan"]["seq"], NOW + 10)


class NamesTest(PublishTestCase):
    def test_name_removed_from_build_leaves_the_manifest(self):
        self.fx.publish()
        (self.fx.build / "kan.jsonl").unlink()
        result = self.fx.publish(NOW + 60)
        manifest = self.assertPublished(result)
        self.assertNotIn("kan", manifest["files"])
        self.assertEqual(result.dropped, ["kan"])
        self.assertIn(f"kan.{NOW}.jsonl.xz", self.fx.files())
        result = self.fx.publish(NOW + 60 + DAY)
        self.assertEqual(result.deleted, [f"f/kan.{NOW}.jsonl.xz"])

    def test_converter_failure_keeps_previous_entry(self):
        # IINTENT-03: 変換が落ちた名前（convert.json の failed）は、検査に落ちたときと同じく前回の項目を残す
        self.fx.publish()
        old = self.fx.manifest()["files"]["kan"]
        (self.fx.build / "kan.jsonl").unlink()
        self.fx.write_json("build/v3/convert.json", {"today": "2026-12-03", "ok": True, "built": {},
                                                    "failed": {"kan": "変換が終了コード 1 で止まりました"}})
        result = self.fx.publish(NOW + 3 * DAY)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["kan"], old)
        self.assertEqual((result.kept, result.dropped), (["kan"], []))
        self.assertTrue(any(m.startswith("kan: 変換に失敗しました") for m in result.errors), result.errors)
        # 残し続けている日数も知らせる（前回の確認日時から）
        self.assertTrue(any("前回の項目" in m and "日前に確かめた" in m for m in result.errors), result.errors)
        result = self.fx.publish(NOW + 3 * DAY + 60 + DAY)
        self.assertEqual(result.deleted, [], "残した項目のファイルは片付けない")

    def test_converter_failure_without_previous_is_not_listed(self):
        (self.fx.build / "kan.jsonl").unlink()
        self.fx.write_json("build/v3/convert.json", {"failed": {"kan": "x"}})
        result = self.fx.publish()
        manifest = self.assertPublished(result)
        self.assertNotIn("kan", manifest["files"])
        self.assertTrue(any(m.startswith("kan: 変換に失敗しました") for m in result.errors), result.errors)

    def test_held_name_keeps_previous_entry(self):
        # PIPE-04: validate_data --stage v3 --repair が hold.json に書いた名前は、本体が検査に通っても前回の項目を残す
        self.fx.publish()
        old = self.fx.manifest()["files"]["maneki"]
        header, rows = read_lines(self.fx.build / "maneki.jsonl")
        rows[0]["fees"][0]["text"] = "一律価格（変更）"
        write_lines(self.fx.build / "maneki.jsonl", header, rows)
        self.fx.write_json("build/v3/hold.json", {"maneki": "行の数が急に減りました（40 → 1）"})
        result = self.fx.publish(NOW + 60)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["maneki"], old)
        self.assertEqual(result.kept, ["maneki"])
        self.assertTrue(any("maneki: 行の数が急に減りました" in m for m in result.errors), result.errors)
        # hold.json が無ければ（validate が残すと決めていなければ）新しい本体を配る
        (self.fx.build / "hold.json").unlink()
        result = self.fx.publish(NOW + 120)
        self.assertNotEqual(self.assertPublished(result)["files"]["maneki"]["sha256"], old["sha256"])

    def test_unreadable_hold_file_stops_without_writing(self):
        self.fx.publish()
        before = self.fx.snapshot()
        (self.fx.build / "hold.json").write_text("{", encoding="utf-8")
        result = self.fx.publish(NOW + 60)
        self.assertEqual(result.code, 1)
        self.assertEqual(self.fx.snapshot(), before)

    def test_empty_body_is_not_listed(self):
        write_lines(self.fx.build / "maneki.jsonl", v3.header_for("maneki"), [])
        result = self.fx.publish()
        manifest = self.assertPublished(result)
        self.assertNotIn("maneki", manifest["files"])
        self.assertTrue(any("配る店がない" in message for message in result.warnings))

    def test_required_names_must_be_present(self):
        for name in v3.REQUIRED_NAMES:
            for how in ("missing", "empty", "invalid"):
                with self.subTest(name=name, how=how):
                    fx = Fixture(Path(tempfile.mkdtemp(dir=self.temp.name)))
                    path = fx.build / f"{name}.jsonl"
                    if how == "missing":
                        path.unlink()
                    elif how == "empty":
                        write_lines(path, v3.header_for(name), [])
                    else:
                        path.write_text(path.read_text(encoding="utf-8") + "not json\n", encoding="utf-8")
                    before = fx.snapshot()
                    result = fx.publish()
                    self.assertEqual(result.code, 1)
                    self.assertTrue(any(f"必須の {name}" in message for message in result.errors), result.errors)
                    self.assertEqual(fx.snapshot(), before)  # 何も書かない

    def test_required_name_missing_after_first_publish_stops_without_writing(self):
        self.fx.publish()
        before = self.fx.snapshot()
        (self.fx.build / "chains.jsonl").unlink()
        result = self.fx.publish(NOW + 60)
        self.assertEqual(result.code, 1)
        self.assertEqual(self.fx.snapshot(), before)

    def test_invalid_body_keeps_previous_entry(self):
        self.fx.publish()
        old = self.fx.manifest()["files"]["bigecho"]
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        rows[0]["schedule"]["regular"]["base"] = 5  # 無い表を指す（lib の検査で誤り）
        write_lines(self.fx.build / "bigecho.jsonl", header, rows)
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        seen["files"]["source/chain_prices.json"]["be-example"] += 600  # 確認日時も進めない
        self.fx.write_json("source/seen.json", seen)
        result = self.fx.publish(NOW + 60)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["bigecho"], old)
        self.assertEqual(result.kept, ["bigecho"])
        self.assertTrue(any("bigecho: 検査に通りません" in message for message in result.errors))

    def test_invalid_optional_body_without_previous_is_not_listed(self):
        (self.fx.build / "kan.jsonl").write_text("{}\n", encoding="utf-8")
        result = self.fx.publish()
        manifest = self.assertPublished(result)
        self.assertNotIn("kan", manifest["files"])
        self.assertTrue(any("kan: 検査に通りません" in message for message in result.errors))

    def test_name_without_a_time_source_is_not_published(self):
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        write_lines(self.fx.build / "newchain.jsonl", {**header, "name": "newchain"}, rows)
        result = self.fx.publish()
        manifest = self.assertPublished(result)
        self.assertNotIn("newchain", manifest["files"])
        self.assertTrue(any("出どころが決まっていません" in message for message in result.errors))

    def test_bad_file_names_are_ignored(self):
        shutil.copy(self.fx.build / "kan.jsonl", self.fx.build / "Kan-2.jsonl")
        result = self.fx.publish()
        self.assertEqual(sorted(self.assertPublished(result)["files"]), sorted(NAMES))
        self.assertTrue(any("Kan-2.jsonl" in message for message in result.warnings))

    def test_day_precedence_comes_from_common(self):
        # 日曜の行と祝日の行。既定の優先（祝日 > 曜日）なら日曜の祝日は祝日の行で決まるが、
        # 日曜と祝日を同じ段にするチェーンでは 2 行が当たって金額が違うので、検査に通らない
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        rows[0]["tables"][0]["plans"][0]["rows"] = [
            {"days": ["rest"], "label": "平日", "prices": [300, 400]},
            {"days": ["sun"], "label": "日", "prices": [400, 500]},
            {"days": ["hol"], "label": "祝", "prices": [450, 550]},
        ]
        write_lines(self.fx.build / "bigecho.jsonl", header, rows)
        self.assertPublished(self.fx.publish())  # 例の common のビッグエコーの優先（祝前日 > 祝日 > 曜日）なら通る
        common_header, common_rows = read_lines(self.fx.build / "common.jsonl")
        for row in common_rows:
            if row["id"] == "chain/bigecho":
                row["rules"]["day_precedence"]["v"] = [["sat", "mid3"], ["sun", "hol"],
                                                       ["mon", "tue", "wed", "thu", "fri"]]
        write_lines(self.fx.build / "common.jsonl", common_header, common_rows)
        result = self.fx.publish(NOW + 60)
        self.assertEqual(result.code, 0, result.errors)
        self.assertEqual(result.kept, ["bigecho"])
        self.assertTrue(any("同じ優先の行が 2 つ以上" in message for message in result.errors), result.errors)


class InterruptionTest(PublishTestCase):
    def interrupt_at_manifest(self, now):
        real = publish_v3._atomic_write

        def write(path, data):
            if path.name == "manifest.json":
                raise KeyboardInterrupt("中断")
            real(path, data)

        with mock.patch.object(publish_v3, "_atomic_write", write), self.assertRaises(KeyboardInterrupt):
            self.fx.publish(now)

    def change_bigecho(self):
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        write_lines(self.fx.build / "bigecho.jsonl", header, rows[:1])

    def test_interrupted_before_manifest_keeps_the_old_set(self):
        self.fx.publish()
        old_manifest = (self.fx.out / "manifest.json").read_bytes()
        self.change_bigecho()
        self.interrupt_at_manifest(NOW + 60)
        # manifest は前のまま。前の manifest が指すファイルはすべて残っている
        self.assertEqual((self.fx.out / "manifest.json").read_bytes(), old_manifest)
        self.assertPublished(publish_v3.Result(manifest=self.fx.manifest()))
        self.assertIn(f"bigecho.{NOW + 60}.jsonl.xz", self.fx.files())
        # 同じ時刻でやり直すと、同じパスの同じ中身をそのまま使う
        manifest = self.assertPublished(self.fx.publish(NOW + 60))
        self.assertEqual(manifest["files"]["bigecho"]["seq"], NOW + 60)

    def test_orphan_from_interrupted_publish_is_cleaned_after_a_day(self):
        self.fx.publish()
        self.change_bigecho()
        self.interrupt_at_manifest(NOW + 60)
        orphan = f"f/bigecho.{NOW + 60}.jsonl.xz"
        (self.fx.out / "f" / "jankara.1.jsonl.xz.tmp").write_bytes(b"partial")
        manifest = self.assertPublished(self.fx.publish(NOW + 120))
        self.assertEqual(manifest["files"]["bigecho"]["seq"], NOW + 120)
        self.assertNotIn("jankara.1.jsonl.xz.tmp", self.fx.files())  # 書きかけは消す
        retired = json.loads((self.fx.out / "retired.json").read_text(encoding="utf-8"))
        self.assertEqual(retired, {orphan: NOW + 120, f"f/bigecho.{NOW}.jsonl.xz": NOW + 120})
        result = self.fx.publish(NOW + 120 + DAY)
        self.assertEqual(sorted(result.deleted), sorted([orphan, f"f/bigecho.{NOW}.jsonl.xz"]))

    def test_same_path_with_different_bytes_stops(self):
        self.fx.publish()
        self.change_bigecho()
        (self.fx.out / "f" / f"bigecho.{NOW + 60}.jsonl.xz").write_bytes(b"other bytes")
        before = self.fx.snapshot()
        result = self.fx.publish(NOW + 60)
        self.assertEqual(result.code, 1)
        self.assertIn("違う中身が既にあります", result.errors[0])
        self.assertEqual(self.fx.snapshot(), before)

    def test_unknown_files_are_left_alone(self):
        self.fx.publish()
        (self.fx.out / "f" / "README").write_text("x", encoding="utf-8")
        self.fx.publish(NOW + 2 * DAY)
        self.assertIn("README", self.fx.files())


class FreshnessTest(PublishTestCase):
    def test_tracked_chain_uses_newer_of_seen_and_source(self):
        self.fx.write_json("source/prices.json", {"schema_version": 1, "updated_at": 1, "shops": [
            {"id": 4, "checked_at": 1796001566 + 100}, {"id": 9999, "checked_at": 1}]})
        entry = self.assertPublished(self.fx.publish())["files"]["jankara"]
        self.assertEqual((entry["checked_at"], entry["fresh"]), (1796001566 + 100, {"9999": 86500}))

    def test_undated_priced_shop_is_treated_as_never_checked(self):
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        del seen["files"]["source/chain_prices.json"]["be-example"]  # 金額のある店
        self.fx.write_json("source/seen.json", seen)
        result = self.fx.publish()
        entry = self.assertPublished(result)["files"]["bigecho"]
        checked_at = 1796001911 - 10800
        self.assertEqual((entry["checked_at"], entry["fresh"]), (checked_at, {"be-example": checked_at}))
        self.assertTrue(any("確認日時の分からない 1 店" in message for message in result.warnings))

    def test_no_dated_shop_at_all_is_an_error(self):
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        del seen["files"]["source/cotedazur_prices.json"]
        self.fx.write_json("source/seen.json", seen)
        result = self.fx.publish()
        self.assertNotIn("cotedazur", self.assertPublished(result)["files"])
        self.assertTrue(any("cotedazur" in message and "1 店も分かりません" in message for message in result.errors))

    def test_not_collected_and_undated_unknown_shops_are_not_in_fresh(self):
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        rows.append({"id": "be-zz", "status": "unknown", "reason": "not_collected"})
        rows.append({"id": "be-zz2", "status": "unknown", "reason": "unreadable"})
        write_lines(self.fx.build / "bigecho.jsonl", header, rows)
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        seen["files"]["source/chain_prices.json"]["be-zz"] = 1796001911 + 999  # 取得していない店の日時は使わない
        self.fx.write_json("source/seen.json", seen)
        entry = self.assertPublished(self.fx.publish())["files"]["bigecho"]
        self.assertEqual((entry["checked_at"], entry["fresh"]), (1796001911, {"be-example2": 10800}))

    def test_kan_reads_like_ocr_js(self):
        self.assertEqual(publish_v3.kan_last_seen({"verified_at": 5, "checked_at": 7}), 7)
        self.assertEqual(publish_v3.kan_last_seen({"verified_at": 9, "checked_at": 7, "latest_key": "k"}), 9)
        legacy = "https://karaokekan.net/shop2price/image/1/0"
        self.assertEqual(publish_v3.kan_last_seen({"url": legacy, "checked_at": 7}), publish_v3.KAN_LEGACY_VERIFIED_AT)
        self.assertEqual(publish_v3.kan_last_seen({"url": legacy, "checked_at": 7, "latest_key": None}), 7)
        unchecked = "https://karaokekan.net/shop2price/image/123/0"
        self.assertEqual(publish_v3.kan_last_seen({"url": unchecked, "checked_at": 7}), 7)
        self.assertEqual(publish_v3.kan_last_seen({"verified_at": True, "checked_at": -3}), 0)

    def test_kan_constants_match_ocr_js(self):
        text = (ROOT / "scripts" / "web" / "ocr.js").read_text(encoding="utf-8")
        match = re.search(r"const LEGACY_VERIFIED_AT = Date\.UTC\((\d+), (\d+), (\d+), (\d+), (\d+)\) / 1000;", text)
        year, month, day, hour, minute = map(int, match.groups())
        expected = int(datetime(year, month + 1, day, hour, minute, tzinfo=timezone.utc).timestamp())
        self.assertEqual(publish_v3.KAN_LEGACY_VERIFIED_AT, expected)
        match = re.search(r"const LEGACY_UNCHECKED = new Set\(\[([^\]]*)\]\);", text)
        self.assertEqual(publish_v3.KAN_LEGACY_UNCHECKED, frozenset(re.findall(r"'(\d+)'", match.group(1))))
        self.assertIn("Math.max(timeOf(shop.verified_at), timeOf(shop.checked_at))", text)


class ChainsTest(unittest.TestCase):
    def run_chains(self, doc, temp):
        source, output = Path(temp) / "chains.json", Path(temp) / "chains.jsonl"
        source.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run(["node", str(ROOT / "scripts" / "v3" / "chains.mjs"), str(source), str(output)],
                              capture_output=True, text=True, encoding="utf-8")
        return proc, output

    def test_real_chains_match_v2_values(self):
        with tempfile.TemporaryDirectory() as temp:
            proc, output = self.run_chains(json.loads((ROOT / "chains.json").read_text(encoding="utf-8")), temp)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            body = v3.rebuild(output.read_bytes(), "chains")
        document = json.loads((ROOT / "chains.json").read_text(encoding="utf-8"))
        v2 = {shop["id"]: shop for shop in publish.compact(document)["shops"]}
        self.assertEqual(body.count, len(v2))
        self.assertEqual({row["id"]: row for row in body.rows}, v2)

    def test_copies_only_listed_fields_and_skips_jankara(self):
        shop = {"id": "be-1", "chain": "ビッグエコー", "name": "n", "prefecture": "p", "address": "a", "hours": "h",
                "lat": 35.123456789, "lng": 139.1, "url": "u", "reserve": "", "checked_at": 5, "extra": 1}
        doc = {"updated_at": 1, "shops": [shop, {**shop, "id": 4, "chain": "ジャンカラ"}]}
        with tempfile.TemporaryDirectory() as temp:
            proc, output = self.run_chains(doc, temp)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            body = v3.rebuild(output.read_bytes(), "chains")
        expected = {key: value for key, value in shop.items() if key not in ("checked_at", "extra")}
        self.assertEqual(body.rows, [{**expected, "lat": 35.12346}])

    def test_bad_shops_are_skipped_with_a_warning_or_stop_when_many(self):
        good = [{"id": f"be-{i}", "chain": "c", "name": "n", "prefecture": "p", "address": "a", "hours": "h",
                 "lat": 35.0, "lng": 139.0, "url": "u", "reserve": ""} for i in range(10)]
        bad = {**good[0], "id": "be-bad", "lat": "35"}
        with tempfile.TemporaryDirectory() as temp:
            proc, output = self.run_chains({"updated_at": 1, "shops": [*good, bad]}, temp)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("::warning::chains", proc.stdout)
            self.assertEqual(v3.rebuild(output.read_bytes(), "chains").count, 10)
            output.unlink()
            proc, output = self.run_chains({"updated_at": 1, "shops": [*good[:5], bad, {**bad, "id": "be-bad2"}]}, temp)
            self.assertNotEqual(proc.returncode, 0)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
