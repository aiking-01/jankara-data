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


def change_jankara(fx, text):
    """ジャンカラの 9999 番の行だけを変える（差分が小さくなる変更）。"""
    header, rows = read_lines(fx.build / "jankara.jsonl")
    rows[-1]["detail"] = text
    write_lines(fx.build / "jankara.jsonl", header, rows)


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
            # fresh は本体の店の行の数の文字（common・chains は空）
            self.assertEqual(len(entry["fresh"]), 0 if name in ("common", "chains") else body.count)
            self.assertRegex(entry["fresh"], r"^[0-9a-z-]*$")
            # 差分はどれも、前の版に当てると今の版になる
            for base, info in entry.get("d", {}).items():
                delta_path = self.fx.out / publish_v3.delta_path(name, int(base), entry["seq"])
                self.assertEqual(delta_path.stat().st_size, info["xz"])
                self.assertLess(info["xz"] * 2, entry["xz"])
                delta = v3.decompress(delta_path.read_bytes())
                self.assertEqual(len(delta), info["size"])
                old = v3.decompress((self.fx.out / publish_v3.file_path(name, int(base))).read_bytes())
                self.assertEqual(v3.apply_delta(old, delta, name=name, from_seq=int(base), to_seq=entry["seq"],
                                                sha256=entry["sha256"], size=entry["size"]), body.payload)
        return manifest

    def history(self):
        return json.loads((self.fx.out / publish_v3.HISTORY_FILE).read_text(encoding="utf-8"))

    def retired(self):
        path = self.fx.out / publish_v3.RETIRED_FILE
        return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


class FirstPublishTest(PublishTestCase):
    def test_matches_the_example_manifest(self):
        result = self.fx.publish()
        manifest = self.assertPublished(result)
        self.assertTrue(result.written)
        example = json.loads((EXAMPLES / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual((manifest["format"], manifest["rev"], manifest["published_at"], manifest["requires"]),
                         (3, NOW, NOW, []))
        self.assertEqual(sorted(manifest["files"]), sorted(NAMES))
        # 例の manifest は、この固定データを公開したもの（common は本体の日付 2026-11-30 の 0 時（日本時間））
        self.assertEqual(manifest, example)
        self.assertEqual(manifest["files"]["common"]["checked_at"],
                         int(datetime(2026, 11, 30, tzinfo=timezone(timedelta(hours=9))).timestamp()))
        # 4 番は 11-30、9999 番は 11-29 に確かめた（1 日前）
        self.assertEqual(manifest["files"]["jankara"]["fresh"], "01")
        self.assertEqual(self.fx.files(), sorted(f"{name}.{NOW}.jsonl.xz" for name in NAMES))
        self.assertFalse((self.fx.out / publish_v3.RETIRED_FILE).exists())
        self.assertEqual(self.history(), {name: [NOW] for name in NAMES})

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
        self.assertEqual((entry["seq"], entry["checked_at"], entry["fresh"]), (NOW, 1796001911 + 600, "00"))
        self.assertEqual(len(self.fx.files()), len(NAMES))  # 本体は書き直さない

    def test_changed_body_gets_a_new_path_and_a_delta_from_the_previous_version(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        later = NOW + 3600
        manifest = self.assertPublished(self.fx.publish(later))
        self.assertEqual(manifest["rev"], later)
        entry = manifest["files"]["jankara"]
        self.assertEqual(entry["seq"], later)
        self.assertEqual(sorted(entry["d"]), [str(NOW)])
        self.assertEqual({name: entry["seq"] for name, entry in manifest["files"].items() if name != "jankara"},
                         {name: NOW for name in NAMES if name != "jankara"})
        self.assertNotIn("d", manifest["files"]["bigecho"])
        # 差分の中身: 1 行目と、変わった 9999 番の行だけ
        delta = v3.decompress((self.fx.out / publish_v3.delta_path("jankara", NOW, later)).read_bytes())
        meta, *rows = [json.loads(line) for line in delta.decode("utf-8").splitlines()]
        self.assertEqual((meta["jkd"], meta["name"], meta["from"], meta["to"], meta["remove"], meta["to_sha256"]),
                         (1, "jankara", NOW, later, [], entry["sha256"]))
        self.assertEqual([row["id"] for row in rows], [9999])
        # 前の版の本体は差分の基点として残す（片付けの対象にしない）
        old = f"jankara.{NOW}.jsonl.xz"
        self.assertIn(old, self.fx.files())
        self.assertEqual(self.retired(), {})
        self.assertEqual(self.history()["jankara"], [NOW, later])
        result = self.fx.publish(later + 2 * DAY)
        self.assertFalse(result.written)
        self.assertEqual(result.deleted, [])
        self.assertIn(old, self.fx.files())

    def test_unchanged_body_keeps_its_deltas(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        entry = self.assertPublished(self.fx.publish(NOW + 60))["files"]["jankara"]
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        seen["files"]["source/prices.json"]["4"] += 3600  # 確認日時だけ変わる
        self.fx.write_json("source/seen.json", seen)
        manifest = self.assertPublished(self.fx.publish(NOW + 120))
        self.assertEqual(manifest["rev"], NOW + 120)
        self.assertEqual({**manifest["files"]["jankara"], "checked_at": entry["checked_at"]}, entry)

    def test_big_change_has_no_delta(self):
        self.fx.publish()
        header, rows = read_lines(self.fx.build / "bigecho.jsonl")
        rows = [{**row, "id": row["id"] + "-new"} for row in rows]  # 全部の店が入れ替わる
        write_lines(self.fx.build / "bigecho.jsonl", header, rows)
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        files = seen["files"]["source/chain_prices.json"]
        files.update({f"{key}-new": value for key, value in list(files.items())})
        self.fx.write_json("source/seen.json", seen)
        entry = self.assertPublished(self.fx.publish(NOW + 60))["files"]["bigecho"]
        self.assertEqual(entry["seq"], NOW + 60)
        self.assertNotIn("d", entry)
        self.assertFalse(any(name.endswith(".d.xz") for name in self.fx.files()))
        self.assertEqual(self.history()["bigecho"], [NOW, NOW + 60])

    def test_deltas_come_from_the_last_seven_versions(self):
        seqs = []
        for i in range(10):
            change_jankara(self.fx, f"v{i}")
            now = NOW + i * 60
            entry = self.assertPublished(self.fx.publish(now))["files"]["jankara"]
            seqs.append(now)
            self.assertEqual(sorted(map(int, entry.get("d", {}))), seqs[-8:-1])
        self.assertEqual(self.history()["jankara"], seqs[-8:])
        # 直近 7 つから外れた版の本体と、前の版への差分は、manifest から外れてから 24 時間で消す
        retired = self.retired()
        dropped_bodies = {f"f/jankara.{seq}.jsonl.xz" for seq in seqs[:2]}
        self.assertTrue(dropped_bodies <= set(retired), retired)
        old_deltas = {path for path in retired if path.endswith(".d.xz")}
        self.assertTrue(old_deltas)
        self.assertTrue(all(not path.endswith(f"-{seqs[-1]}.d.xz") for path in old_deltas))
        result = self.fx.publish(seqs[-1] + DAY)
        self.assertEqual(set(result.deleted), set(retired))
        names = self.fx.files()
        self.assertEqual(sorted(name for name in names if name.startswith("jankara.") and name.endswith(".jsonl.xz")),
                         sorted(f"jankara.{seq}.jsonl.xz" for seq in seqs[-8:]))
        self.assertEqual(sorted(name for name in names if name.endswith(".d.xz")),
                         sorted(f"jankara.{seq}-{seqs[-1]}.d.xz" for seq in seqs[-8:-1]))
        self.assertPublished(publish_v3.Result(manifest=self.fx.manifest()))

    def test_missing_base_body_gives_no_delta_from_it(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        self.fx.publish(NOW + 60)
        (self.fx.out / "f" / f"jankara.{NOW}.jsonl.xz").unlink()
        change_jankara(self.fx, "v2")
        entry = self.assertPublished(self.fx.publish(NOW + 120))["files"]["jankara"]
        self.assertEqual(sorted(entry["d"]), [str(NOW + 60)])

    def test_unreadable_history_falls_back_to_the_manifest(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        self.fx.publish(NOW + 60)
        (self.fx.out / publish_v3.HISTORY_FILE).write_text("{", encoding="utf-8")
        change_jankara(self.fx, "v2")
        result = self.fx.publish(NOW + 120)
        entry = self.assertPublished(result)["files"]["jankara"]
        # 前の manifest の seq と d から分かる版（NOW+60 と、その差分の基点 NOW）
        self.assertEqual(sorted(entry["d"]), [str(NOW), str(NOW + 60)])
        self.assertTrue(any(publish_v3.HISTORY_FILE in message for message in result.warnings), result.warnings)
        self.assertEqual(self.history()["jankara"], [NOW, NOW + 60, NOW + 120])
        # 読めない記録は書き直す（ほかの名前は今の seq から始め直す）
        self.assertEqual(self.history()["bigecho"], [NOW])

    def test_delta_path_with_different_bytes_is_kept_and_rev_moves_on(self):
        # 差分のパスに違う中身（中断した公開の残り）があれば、書き換えずに rev を進めて作り直す（C7-10）
        self.fx.publish()
        change_jankara(self.fx, "v1")
        path = self.fx.out / publish_v3.delta_path("jankara", NOW, NOW + 60)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"other bytes")
        result = self.fx.publish(NOW + 60)
        manifest = self.assertPublished(result)
        self.assertEqual(path.read_bytes(), b"other bytes")
        self.assertEqual((manifest["rev"], manifest["files"]["jankara"]["seq"]), (NOW + 61, NOW + 61))
        self.assertEqual(sorted(manifest["files"]["jankara"]["d"]), [str(NOW)])
        self.assertTrue(any("違う中身が既にありました" in message for message in result.warnings), result.warnings)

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
        self.assertNotIn("kan", self.history())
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

    def test_kept_entry_keeps_its_deltas_and_files(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        old = self.assertPublished(self.fx.publish(NOW + 60))["files"]["jankara"]
        self.assertIn("d", old)
        change_jankara(self.fx, "v2")
        self.fx.write_json("build/v3/hold.json", {"jankara": "行の数が急に減りました"})
        result = self.fx.publish(NOW + 120 + 2 * DAY)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["jankara"], old)
        self.assertEqual(result.deleted, [])
        self.assertIn(publish_v3.delta_path("jankara", NOW, NOW + 60)[2:], self.fx.files())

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
        old_history = (self.fx.out / publish_v3.HISTORY_FILE).read_bytes()
        change_jankara(self.fx, "v1")
        self.interrupt_at_manifest(NOW + 60)
        # manifest と記録は前のまま。前の manifest が指すファイルはすべて残っている
        self.assertEqual((self.fx.out / "manifest.json").read_bytes(), old_manifest)
        self.assertEqual((self.fx.out / publish_v3.HISTORY_FILE).read_bytes(), old_history)
        self.assertIn(publish_v3.delta_path("jankara", NOW, NOW + 60)[2:], self.fx.files())
        self.assertPublished(publish_v3.Result(manifest=self.fx.manifest()))
        self.assertIn(f"jankara.{NOW + 60}.jsonl.xz", self.fx.files())
        # 同じ時刻でやり直すと、同じパスの同じ中身をそのまま使う
        manifest = self.assertPublished(self.fx.publish(NOW + 60))
        self.assertEqual(manifest["files"]["jankara"]["seq"], NOW + 60)
        self.assertEqual(sorted(manifest["files"]["jankara"]["d"]), [str(NOW)])

    def test_orphan_from_interrupted_publish_is_cleaned_after_a_day(self):
        self.fx.publish()
        self.change_bigecho()
        self.interrupt_at_manifest(NOW + 60)
        orphan = f"f/bigecho.{NOW + 60}.jsonl.xz"
        (self.fx.out / "f" / "jankara.1.jsonl.xz.tmp").write_bytes(b"partial")
        manifest = self.assertPublished(self.fx.publish(NOW + 120))
        self.assertEqual(manifest["files"]["bigecho"]["seq"], NOW + 120)
        self.assertNotIn("jankara.1.jsonl.xz.tmp", self.fx.files())  # 書きかけは消す
        orphans = {orphan, *(f"f/{name}" for name in self.fx.files() if name.endswith(f"-{NOW + 60}.d.xz"))}
        self.assertEqual(self.retired(), {path: NOW + 120 for path in orphans})
        self.assertEqual(self.history()["bigecho"], [NOW, NOW + 120])  # 出していない NOW+60 は基点にしない
        self.assertNotIn(str(NOW + 60), manifest["files"]["bigecho"].get("d", {}))
        result = self.fx.publish(NOW + 120 + DAY)
        self.assertEqual(sorted(result.deleted), sorted(orphans))

    def test_same_path_with_different_bytes_is_kept_and_rev_moves_on(self):
        # 本体のパスに違う中身（中断した公開の残り）があれば、書き換えずに rev を進めて作り直す（C7-10）
        self.fx.publish()
        self.change_bigecho()
        for rev in (NOW + 60, NOW + 61):
            (self.fx.out / "f" / f"bigecho.{rev}.jsonl.xz").write_bytes(b"other bytes")
        result = self.fx.publish(NOW + 60)
        manifest = self.assertPublished(result)
        self.assertEqual((manifest["rev"], manifest["files"]["bigecho"]["seq"]), (NOW + 62, NOW + 62))
        for rev in (NOW + 60, NOW + 61):
            self.assertEqual((self.fx.out / "f" / f"bigecho.{rev}.jsonl.xz").read_bytes(), b"other bytes")
        self.assertTrue(any("違う中身が既にありました" in message for message in result.warnings), result.warnings)
        # 次の回は rev を下げない（時計は前の rev より遅れたまま）
        change_jankara(self.fx, "v1")
        self.assertEqual(self.assertPublished(self.fx.publish(NOW + 60))["rev"], NOW + 63)

    def test_same_path_with_different_bytes_stops_after_retries(self):
        # rev を REV_RETRIES 回進めても空いたパスが無ければ、何も書き換えずに止める
        self.fx.publish()
        self.change_bigecho()
        for rev in range(NOW + 60, NOW + 63):
            (self.fx.out / "f" / f"bigecho.{rev}.jsonl.xz").write_bytes(b"other bytes")
        before = self.fx.snapshot()
        with mock.patch.object(publish_v3, "REV_RETRIES", 2):
            result = self.fx.publish(NOW + 60)
        self.assertEqual(result.code, 1)
        self.assertIn("違う中身が既にあります", result.errors[0])
        self.assertEqual(self.fx.snapshot(), before)

    def test_unknown_files_are_left_alone(self):
        self.fx.publish()
        (self.fx.out / "f" / "README").write_text("x", encoding="utf-8")
        self.fx.publish(NOW + 2 * DAY)
        self.assertIn("README", self.fx.files())


class IntegrityAndPathsTest(PublishTestCase):
    """DELTA-02（前の版を sha256 でも確かめる）、DELTA-07（差分を外す・名前が戻る・同じ秒・history の前で止まる）、
    IFAIL2-02（時計が戻っても 24 時間を待つ）。"""

    def corrupt_same_size(self, rel):
        path = self.fx.out / rel
        data = bytearray(path.read_bytes())
        data[len(data) // 2] ^= 0xFF
        path.write_bytes(bytes(data))

    def test_same_size_corrupt_previous_body_is_not_reused(self):
        self.fx.publish()
        self.corrupt_same_size(f"f/kan.{NOW}.jsonl.xz")
        result = self.fx.publish(NOW + 10)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["kan"]["seq"], NOW + 10, "壊れた本体を指し続けない")

    def test_held_name_with_corrupt_previous_body_is_not_kept(self):
        self.fx.publish()
        self.corrupt_same_size(f"f/kan.{NOW}.jsonl.xz")
        self.fx.write_json("build/v3/hold.json", {"kan": "行の数が急に減りました"})
        result = self.fx.publish(NOW + 10)
        manifest = self.assertPublished(result)
        self.assertNotIn("kan", manifest["files"])
        self.assertEqual((result.kept, result.dropped), ([], ["kan"]))
        # 必須の名前なら、壊れた前回は残せないので公開しない
        self.corrupt_same_size(f"f/jankara.{NOW}.jsonl.xz")
        self.fx.write_json("build/v3/hold.json", {"jankara": "金額のある店がありません"})
        before = self.fx.snapshot()
        result = self.fx.publish(NOW + 20)
        self.assertEqual(result.code, 1)
        self.assertEqual(self.fx.snapshot(), before)

    def test_same_size_corrupt_delta_is_left_out(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        self.assertIn("d", self.assertPublished(self.fx.publish(NOW + 60))["files"]["jankara"])
        self.corrupt_same_size(publish_v3.delta_path("jankara", NOW, NOW + 60))
        manifest = self.assertPublished(self.fx.publish(NOW + 120))
        self.assertNotIn("d", manifest["files"]["jankara"])
        self.assertEqual(manifest["files"]["jankara"]["seq"], NOW + 60)

    def test_kept_entry_drops_deltas_without_files(self):
        # SPEC 2.4: 前回の項目を残すとき、d のうち差分のファイルが無いものは外す
        self.fx.publish()
        change_jankara(self.fx, "v1")
        old = self.assertPublished(self.fx.publish(NOW + 60))["files"]["jankara"]
        (self.fx.out / publish_v3.delta_path("jankara", NOW, NOW + 60)).unlink()
        change_jankara(self.fx, "v2")
        self.fx.write_json("build/v3/hold.json", {"jankara": "x"})
        result = self.fx.publish(NOW + 120)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["jankara"], {key: value for key, value in old.items() if key != "d"})
        self.assertEqual(result.kept, ["jankara"])

    def test_name_back_with_the_same_content_gets_a_new_seq(self):
        self.fx.publish()
        kan = (self.fx.build / "kan.jsonl").read_bytes()
        (self.fx.build / "kan.jsonl").unlink()
        self.assertNotIn("kan", self.assertPublished(self.fx.publish(NOW + 60))["files"])
        (self.fx.build / "kan.jsonl").write_bytes(kan)
        manifest = self.assertPublished(self.fx.publish(NOW + 120))
        self.assertEqual(manifest["files"]["kan"]["seq"], NOW + 120)
        self.assertNotIn("d", manifest["files"]["kan"])
        self.assertEqual(self.history()["kan"], [NOW + 120])

    def test_second_publish_in_the_same_second_raises_rev_by_one(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        manifest = self.assertPublished(self.fx.publish(NOW))
        self.assertEqual((manifest["rev"], manifest["published_at"]), (NOW + 1, NOW))
        self.assertEqual(manifest["files"]["jankara"]["seq"], NOW + 1)
        self.assertEqual(sorted(manifest["files"]["jankara"]["d"]), [str(NOW)])

    def test_stopped_after_manifest_before_history_keeps_the_version_as_a_base(self):
        self.fx.publish()
        change_jankara(self.fx, "v1")
        with mock.patch.object(publish_v3, "_write_history", side_effect=KeyboardInterrupt("中断")), \
                self.assertRaises(KeyboardInterrupt):
            self.fx.publish(NOW + 60)
        self.assertEqual(self.fx.manifest()["rev"], NOW + 60)
        self.assertEqual(self.history()["jankara"], [NOW], "history.json は前のまま")
        change_jankara(self.fx, "v2")
        manifest = self.assertPublished(self.fx.publish(NOW + 120))
        self.assertEqual(sorted(manifest["files"]["jankara"]["d"]), [str(NOW), str(NOW + 60)])
        self.assertEqual(self.history()["jankara"], [NOW, NOW + 60, NOW + 120])

    def test_clock_going_back_does_not_shorten_the_wait(self):
        self.fx.publish()
        (self.fx.build / "kan.jsonl").unlink()
        self.assertNotIn("kan", self.assertPublished(self.fx.publish(NOW - DAY))["files"])  # 時計が 1 日戻った回
        self.assertEqual(self.retired()[f"f/kan.{NOW}.jsonl.xz"], NOW, "外れた時刻は前の rev より前にしない")
        result = self.fx.publish(NOW + 60)
        self.assertEqual(result.deleted, [])
        self.assertIn(f"kan.{NOW}.jsonl.xz", self.fx.files())
        self.assertEqual(self.fx.publish(NOW + DAY).deleted, [f"f/kan.{NOW}.jsonl.xz"])


class FreshnessTest(PublishTestCase):
    def test_tracked_chain_uses_newer_of_seen_and_source(self):
        self.fx.write_json("source/prices.json", {"schema_version": 1, "updated_at": 1, "shops": [
            {"id": 4, "checked_at": 1796001566 + 100}, {"id": 9999, "checked_at": 1}]})
        entry = self.assertPublished(self.fx.publish())["files"]["jankara"]
        self.assertEqual((entry["checked_at"], entry["fresh"]), (1796001566 + 100, "01"))

    def test_undated_priced_shop_is_treated_as_never_checked(self):
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        del seen["files"]["source/chain_prices.json"]["be-example"]  # 金額のある店
        self.fx.write_json("source/seen.json", seen)
        result = self.fx.publish()
        entry = self.assertPublished(result)["files"]["bigecho"]
        self.assertEqual((entry["checked_at"], entry["fresh"]), (1796001911 - 10800, "-0"))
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
        self.assertEqual((entry["checked_at"], entry["fresh"]), (1796001911, "00--"))

    def test_fresh_counts_days_in_japan_time_and_stops_at_z(self):
        midnight = int(datetime(2026, 11, 30, tzinfo=timezone(timedelta(hours=9))).timestamp())
        seen = json.loads((self.fx.root / "source/seen.json").read_text(encoding="utf-8"))
        for be2, expected in ((midnight - 1, "01"), (midnight, "00"), (midnight - 34 * DAY, "0y"),
                              (midnight - 35 * DAY, "0z"), (midnight - 400 * DAY, "0z")):
            with self.subTest(expected=expected):
                fx = Fixture(Path(tempfile.mkdtemp(dir=self.temp.name)))
                seen["files"]["source/chain_prices.json"] = {"be-example": midnight + 600, "be-example2": be2}
                fx.write_json("source/seen.json", seen)
                entry = fx.publish().manifest["files"]["bigecho"]
                self.assertEqual((entry["checked_at"], entry["fresh"]), (midnight + 600, expected))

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


class CollapseTest(PublishTestCase):
    """P2（SPEC 2.4）: 2 回目以降の公開で料金の本体が金額なしに崩れた回。検査（validate_data --stage v3 --repair）と
    publish_v3 を続けて動かす。本体が作れて形の検査に通った名前は、崩れの原因が何でも新しい本体を公開する（前回の通常料金を
    出し続けない）。前回の項目を残すのは、新しい本体が作れなかった名前だけ。"""

    def validate(self, previous_manifest=None):
        import validate_data  # noqa: E402  scripts/validate_data.py

        def body(name):
            entry = previous_manifest["files"][name]
            return v3.load((self.fx.out / publish_v3.file_path(name, entry["seq"])).read_bytes(), name,
                           sha256=entry["sha256"], size=entry["size"])
        previous = {"manifest": previous_manifest, "body": body} if previous_manifest else None
        return validate_data.run_v3_validation("HEAD", datetime(2026, 11, 30).date(), repair=True, root=self.fx.root,
                                               previous=previous)

    def blank_all(self, name, reason, ids=None):
        import validate_data  # noqa: E402
        header, rows = read_lines(self.fx.build / f"{name}.jsonl")
        rows = [{**{key: row[key] for key in validate_data.V3_INFO_FIELDS if key in row},
                 "id": row["id"], "status": "unknown", "reason": reason, "detail": f"試験: {reason}"}
                if ids is None or row["id"] in ids else row for row in rows]
        write_lines(self.fx.build / f"{name}.jsonl", header, rows)

    def collapse(self, reason):
        first = self.assertPublished(self.fx.publish())
        self.blank_all("jankara", reason)
        report = self.validate(first)
        self.assertEqual(report.fatal, [])
        result = self.fx.publish(NOW + 60)
        return first["files"]["jankara"], self.assertPublished(result), report, result

    def published_rows(self, manifest, name):
        entry = manifest["files"][name]
        return v3.load((self.fx.out / publish_v3.file_path(name, entry["seq"])).read_bytes(), name).rows

    def test_collapse_by_period_notices_publishes_the_new_body(self):
        # (1) 全店 period_undatable: 新しい本体（不明の店）を公開し、前回の金額は残らない。検査が知らせる（partial）
        old, manifest, report, result = self.collapse("period_undatable")
        entry = manifest["files"]["jankara"]
        self.assertEqual(entry["seq"], NOW + 60)
        self.assertNotEqual(entry["sha256"], old["sha256"])
        self.assertEqual(result.kept, [])
        rows = self.published_rows(manifest, "jankara")
        self.assertEqual({(row["status"], row["reason"]) for row in rows}, {("unknown", "period_undatable")})
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") for m in report.alerts), report.alerts)

    def test_collapse_by_broken_rows_publishes_the_new_body_without_the_previous_prices(self):
        # (2) 全店 conversion_error（新しい告知の書き方で変換が店ごとに落ちた回など）: 前回の項目に差し替えない。
        # 新しい本体（不明の店）を公開し、前回の金額は残らない。検査が「主な理由は壊れ」と知らせる（partial）
        old, manifest, report, result = self.collapse("conversion_error")
        entry = manifest["files"]["jankara"]
        self.assertEqual(entry["seq"], NOW + 60)
        self.assertNotEqual(entry["sha256"], old["sha256"])
        self.assertEqual((result.kept, report.held), ([], {}))
        rows = self.published_rows(manifest, "jankara")
        self.assertEqual({row["status"] for row in rows}, {"unknown"})
        self.assertFalse(any("tables" in row for row in rows), "前回の金額は残らない")
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") and "主な理由は壊れによる不明" in m
                            for m in report.alerts), report.alerts)

    def test_body_that_could_not_be_made_keeps_the_previous_entry(self):
        # (3) ジャンカラの本体が作れなかった（変換の例外・時間切れ・出力なし）: 前回の項目を残す。知らせに、何日前に
        # 確かめた項目か・この間に出た告知は反映されていないことを書く
        first = self.assertPublished(self.fx.publish())
        (self.fx.build / "jankara.jsonl").unlink()
        self.fx.write_json("build/v3/convert.json", {"failed": {"jankara": "例外: boom"}})
        report = self.validate(first)
        self.assertEqual(report.fatal, [])
        self.assertTrue(any(m.startswith("v3/jankara: 変換に失敗したので") for m in report.deferred), report.deferred)
        result = self.fx.publish(NOW + 3 * DAY)
        manifest = self.assertPublished(result)
        self.assertEqual(manifest["files"]["jankara"], first["files"]["jankara"])
        self.assertEqual(result.kept, ["jankara"])
        kept = next(m for m in result.errors if m.startswith("jankara: 前回の項目"))
        self.assertIn("日前に確かめた項目で、この間に出た告知・料金の変更は反映されていません", kept)
        self.assertIn(f"{publish_v3.STALE_DAYS} 日で古いと判定", kept)

    def test_chain_with_many_unknown_shops_falling_into_period_notices_publishes_the_new_body(self):
        # (4) まねきねこ（不明の店がもともと半分を超える）で、金額のある店が期間・告知の不明に変わった: 新しい本体を公開する
        header, rows = read_lines(self.fx.build / "maneki.jsonl")
        extra = [{"id": f"mn-u{i}", "status": "unknown", "reason": "unreadable", "detail": "試験: 読めない"} for i in range(3)]
        write_lines(self.fx.build / "maneki.jsonl", header, sorted(rows + extra, key=lambda row: row["id"]))
        first = self.assertPublished(self.fx.publish())
        self.blank_all("maneki", "notice_unclear", ids={"mn-example"})
        report = self.validate(first)
        self.assertEqual((report.fatal, report.held), ([], {}))
        self.assertTrue(any(m.startswith("v3/maneki: 金額のある店がありません") and "主な理由は期間・告知による不明" in m
                            for m in report.alerts), report.alerts)
        manifest = self.assertPublished(self.fx.publish(NOW + 60))
        self.assertEqual(manifest["files"]["maneki"]["seq"], NOW + 60)
        self.assertEqual({row["id"]: row.get("reason") for row in self.published_rows(manifest, "maneki")}["mn-example"],
                         "notice_unclear")

    # ---- 日を続けて検査と公開を流す（状態のファイル dist/v3/price_watch.json を使う。data-3・data-4。SPEC 2.4） ----

    def run_day(self, day: int):
        """day 日目の検査（状態のファイルを読み書きする）と公開。前回の公開は今の dist/v3。(report, manifest) を返す。"""
        import validate_data  # noqa: E402
        path = self.fx.out / "manifest.json"
        previous = None
        if path.exists():
            manifest = json.loads(path.read_text(encoding="utf-8"))

            def body(name):
                entry = manifest["files"][name]
                return v3.load((self.fx.out / publish_v3.file_path(name, entry["seq"])).read_bytes(), name,
                               sha256=entry["sha256"], size=entry["size"])
            previous = {"manifest": manifest, "body": body}
        report = validate_data.run_v3_validation("HEAD", datetime(2026, 11, 30).date() + timedelta(days=day), repair=True,
                                                 root=self.fx.root, previous=previous, watch=True)
        self.assertEqual((report.fatal, report.held, report.deferred), ([], {}, []))
        return report, self.assertPublished(self.fx.publish(NOW + day * DAY))

    def watch_state(self):
        import validate_data  # noqa: E402
        return json.loads((self.fx.out / validate_data.V3_WATCH_FILE).read_text(encoding="utf-8"))["names"]

    def write_bigecho(self, unreadable: bool):
        """ビッグエコー: 例の 2 店に、金額のある店 12（例の be-example の写し）と period_no_table の店 20 を足す。
        unreadable なら金額のある店を全部 unreadable にする（変換の退行の模擬）。"""
        header, rows = read_lines(EXAMPLES / "bigecho.jsonl")
        priced, no_table = rows[0], rows[1]
        made = [priced, no_table] + [{**priced, "id": f"be-p{i:02d}"} for i in range(12)] + \
            [{**no_table, "id": f"be-n{i:02d}"} for i in range(20)]
        if unreadable:
            made = [{"id": row["id"], "status": "unknown", "reason": "unreadable", "detail": "試験: 読めない"}
                    if row.get("status") == "priced" else row for row in made]
        write_lines(self.fx.build / "bigecho.jsonl", header, sorted(made, key=lambda row: row["id"]))

    def test_days_with_all_priced_bigecho_shops_unreadable_are_errors_until_fixed(self):
        # (a) data-3: 金額のある店が全部 unreadable のビッグエコーを公開し続けた日は、1 日目も 2 日目も 3 日目も ::error::
        # （alerts。v3=partial）。2 日目以降は前回の公開がすでに崩れているが、状態のファイルと「金額のある店が 0 なら
        # 決まった理由の店を数えない」で知らせ続ける。直った日に止まる
        self.write_bigecho(unreadable=False)
        report, _ = self.run_day(0)
        self.assertFalse(any(m.startswith("v3/bigecho:") for m in report.alerts), report.alerts)
        self.write_bigecho(unreadable=True)
        for day in (1, 2, 3):
            report, manifest = self.run_day(day)
            alert = next((m for m in report.alerts if m.startswith("v3/bigecho: 金額のある店がありません")), None)
            self.assertIsNotNone(alert, (day, report.alerts))
            self.assertIn("主な理由は壊れによる不明", alert)
            self.assertIn(f"{day} 日目（2026-12-01 から", alert)
            self.assertEqual({row.get("reason") for row in self.published_rows(manifest, "bigecho")},
                             {"unreadable", "period_no_table"}, "新しい本体（不明の店は不明のまま）を公開する")
        self.assertEqual(self.watch_state()["bigecho"]["collapse"]["cause"], "broken")
        self.write_bigecho(unreadable=False)
        report, _ = self.run_day(4)
        self.assertEqual(report.alerts, [])
        self.assertNotIn("collapse", self.watch_state()["bigecho"])
        self.assertEqual(self.watch_state()["bigecho"]["good"]["priced"], 13)

    def test_days_with_jankara_unknown_by_period_notices_warn_after_the_first(self):
        # (b) data-4: ジャンカラが期間・告知で全店不明（方針どおり公開した回）。1 日目は ::error::（partial）、同じ原因で
        # 続く 2 日目以降は ::warning:: で、知らせ（alerts）は無い＝v3=ok。何日続いているかを書く。金額が戻った日に状態が戻る
        report, _ = self.run_day(0)
        self.assertEqual(report.alerts, [])
        self.assertEqual(self.watch_state()["jankara"]["good"]["priced"], 1)  # 例の 9999 番は unreadable
        self.blank_all("jankara", "period_undatable")
        report, _ = self.run_day(1)
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") and "1 日目（2026-12-01 から" in m
                            for m in report.alerts), report.alerts)
        for day in (2, 3):
            self.blank_all("jankara", "period_undatable")
            report, manifest = self.run_day(day)
            self.assertEqual(report.alerts, [], "2 回目以降は ::error:: を出さない（v3=ok）")
            warning = next(m for m in report.warnings if m.startswith("v3/jankara: 金額のある店がありません"))
            self.assertIn(f"{day} 日目（2026-12-01 から", warning)
            self.assertIn("主な理由は期間・告知による不明", warning)
            self.assertEqual({row["status"] for row in self.published_rows(manifest, "jankara")}, {"unknown"},
                             "前回の通常料金を出さない")
        shutil.copy(EXAMPLES / "jankara.jsonl", self.fx.build / "jankara.jsonl")
        report, _ = self.run_day(4)
        self.assertEqual(report.alerts, [])
        self.assertFalse(any(m.startswith("v3/jankara: 金額のある店がありません") for m in report.warnings), report.warnings)
        self.assertEqual(self.watch_state()["jankara"], {
            "good": {"day": "2026-12-04", "priced": 1, "unknown": {"unreadable": 1}, "broken_ids": [9999]},
            "peak": {"day": "2026-11-30", "priced": 1, "broken_ids": [9999]}})

    def test_first_publish_without_prices_in_a_required_name_is_not_published(self):
        # (5) 最初の公開（前回の v3 が無い）で、必須の jankara に金額のある店が 0: 検査が止め、v3 を公開しない
        self.blank_all("jankara", "period_undatable")
        report = self.validate()
        self.assertTrue(any(m.startswith("v3/jankara: 金額のある店がありません") and "前回の公開もありません" in m
                            for m in report.fatal), report.fatal)
        self.assertFalse((self.fx.out / "manifest.json").exists())


class ChainsTest(unittest.TestCase):
    def run_chains(self, doc, temp):
        source, output = Path(temp) / "chains.json", Path(temp) / "chains.jsonl"
        source.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run(["node", str(ROOT / "scripts" / "v3" / "chains.mjs"), str(source), str(output)],
                              capture_output=True, text=True, encoding="utf-8")
        return proc, output

    @unittest.skipUnless((ROOT / "chains.json").exists(), "実データ（chains.json）が要ります（毎日の関門の写しには無い）")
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
