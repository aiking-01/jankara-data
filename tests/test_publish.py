import json
import lzma
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import publish


def document(count, updated_at=1000000):
    return {"updated_at": updated_at, "shops": [{"id": str(i), "checked_at": updated_at, "lat": 35.123456789} for i in range(count)]}


class CompactTest(unittest.TestCase):
    def test_current_shop_drops_checked_at_and_rounds_coordinates(self):
        shop = publish.compact_shop({"checked_at": 1000000, "lat": 35.123456789, "lng": 135.0}, 1000000)
        self.assertEqual(shop, {"lat": 35.12346, "lng": 135.0})

    def test_shop_left_unchecked_keeps_its_date(self):
        shop = publish.compact_shop({"checked_at": 1000}, 1000000)
        self.assertEqual(shop["checked_at"], 1000)

    def test_clock_alone_does_not_change_the_file(self):
        self.assertEqual(publish.encode(publish.compact(document(3, 1000000))),
                         publish.encode(publish.compact(document(3, 1086400))))

    def test_dict_shops_keep_their_shape(self):
        result = publish.compact({"updated_at": 5, "shops": {"a": {"checked_at": 5, "regular": []}}})
        self.assertEqual(result, {"schema_version": 1, "shops": {"a": {"regular": []}}})

    def test_encoded_file_is_xz_json_without_clock(self):
        decoded = json.loads(lzma.decompress(publish.encode(publish.compact(document(1)))))
        self.assertEqual(set(decoded), {"schema_version", "shops"})


class PublishFileTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dist = Path(temp.name)

    def test_writes_file_and_entry(self):
        entry, ok = publish.publish_file("jankara", document(10), None, self.dist)
        self.assertTrue(ok)
        self.assertEqual(entry["count"], 10)
        self.assertEqual(entry["size"], (self.dist / "jankara.json.xz").stat().st_size)
        data = (self.dist / "jankara.json.xz").read_bytes()
        self.assertEqual(entry["json_sha256"],
                         __import__("hashlib").sha256(lzma.decompress(data)).hexdigest())

    def test_sharp_drop_keeps_previous(self):
        old = {"sha256": "x", "size": 1, "count": 100, "checked_at": 5}
        entry, ok = publish.publish_file("jankara", document(89), old, self.dist)
        self.assertFalse(ok)
        self.assertIs(entry, old)
        self.assertFalse((self.dist / "jankara.json.xz").exists())

    def test_checked_at_never_goes_back(self):
        old = {"sha256": "x", "size": 1, "count": 3, "checked_at": 2000000}
        entry, _ = publish.publish_file("jankara", document(3, 1000000), old, self.dist)
        self.assertEqual(entry["checked_at"], 2000000)


    def test_v2_required_chain_at_zero_keeps_previous_file(self):
        old = {"sha256": "x", "size": 1, "count": 5, "checked_at": 5}
        (self.dist / "megabig.json.xz").write_bytes(b"old")
        entry, ok = publish.publish_file("megabig", document(0), old, self.dist, trust_count=True)
        self.assertTrue(ok)
        self.assertIs(entry, old)
        self.assertEqual((self.dist / "megabig.json.xz").read_bytes(), b"old")

    def write_previous(self, name, shops):
        data = publish.encode({"schema_version": 1, "shops": shops})
        (self.dist / f"{name}.json.xz").write_bytes(data)
        return {"sha256": __import__("hashlib").sha256(data).hexdigest(), "size": len(data), "count": len(shops), "checked_at": 5}

    def test_price_only_required_chain_at_zero_publishes_the_previous_shops_without_prices(self):
        # 2026-12 のメガビッグ: 全店が期間料金の告知で配れなくなったのに、前回の金額（11 月まで）を残して配り続けた
        priced = {"regular": [{"band": "30分", "customers": ["会員"], "plans": [
            {"name": "30分", "hours": "開店～18:00", "last_entry": "", "days": [{"day": "平日", "prices": {"会員": 250}}]}]}],
            "solo": [], "alerts": [], "week": {"月": [540, 1740]}, "checked_at": 3}
        for name in ("megabig", "bigecho", "maneki", "kan"):
            with self.subTest(name=name):
                old = self.write_previous(name, {"mb-0937": priced, "mb-0001": priced})
                entry, ok = publish.publish_file(name, {"updated_at": 7, "shops": {}}, old, self.dist,
                                                 confirmed_at=9000, trust_count=True)
                self.assertTrue(ok)
                data = (self.dist / f"{name}.json.xz").read_bytes()
                self.assertEqual(json.loads(lzma.decompress(data)), {"schema_version": 1, "shops": {
                    "mb-0001": {"regular": [], "solo": []}, "mb-0937": {"regular": [], "solo": []}}})
                self.assertNotIn(b"250", lzma.decompress(data))
                self.assertEqual(entry["count"], 2)
                self.assertEqual(entry["size"], len(data))
                self.assertEqual(entry["sha256"], __import__("hashlib").sha256(data).hexdigest())
                self.assertEqual(entry["checked_at"], 9000)  # 公式を確かめた回は、確認日時を進める
                # 次の回も 0 店なら、同じ中身のまま（確認日時だけ進む）
                again, ok = publish.publish_file(name, {"updated_at": 8, "shops": {}}, entry, self.dist,
                                                 confirmed_at=9999, trust_count=True)
                self.assertTrue(ok)
                self.assertEqual((again["sha256"], again["count"], again["checked_at"]), (entry["sha256"], 2, 9999))
                # 確かめられなかった回（confirmed_at 0）は、確認日時を進めない
                stale, _ = publish.publish_file(name, {"updated_at": 8, "shops": {}}, again, self.dist, trust_count=True)
                self.assertEqual(stale["checked_at"], 9999)
                # その店の公式のページを最後に確かめた日時（seen）まで進める。確かめた記録の無い店は数えない
                seen, _ = publish.publish_file(name, {"updated_at": 8, "shops": {}}, stale, self.dist, trust_count=True,
                                               seen_at=12345)
                self.assertEqual((seen["checked_at"], seen["sha256"]), (12345, entry["sha256"]))

    def test_zero_is_loud_only_on_the_run_that_loses_the_prices(self):
        import contextlib
        import io as _io
        priced = {"regular": [{"band": "30分"}], "solo": []}
        old = self.write_previous("megabig", {"mb-0937": priced})
        out = _io.StringIO()
        with contextlib.redirect_stdout(out):
            entry, _ = publish.publish_file("megabig", {"updated_at": 7, "shops": {}}, old, self.dist, trust_count=True)
        self.assertIn("::error::megabig: 配れる店が 0", out.getvalue())
        out = _io.StringIO()
        with contextlib.redirect_stdout(out):
            publish.publish_file("megabig", {"updated_at": 8, "shops": {}}, entry, self.dist, trust_count=True)
        self.assertIn("::warning::megabig: 配れる店が 0", out.getvalue())
        self.assertNotIn("::error::", out.getvalue())

    def test_main_uses_the_latest_seen_time_of_the_whole_chain(self):
        # 前回配った店（mb-0937）の取得が止まっても、同じチェーンのほかの店を確かめていれば確認日時は進む。先の時刻は使わない
        import os
        from unittest import mock
        root = self.dist.parent / (self.dist.name + "_root")
        (root / "build").mkdir(parents=True)
        dist = root / "dist"
        dist.mkdir()
        files = {}
        for name, shops in (("chains", [{"id": "mb-0937"}]), ("jankara", [{"id": 4, "checked_at": 100}]),
                            ("megabig", {"mb-0937": {"regular": [{"band": "30分"}], "solo": []}})):
            data = publish.encode({"schema_version": 1, "shops": shops})
            (dist / f"{name}.json.xz").write_bytes(data)
            files[name] = {"sha256": __import__("hashlib").sha256(data).hexdigest(), "size": len(data),
                           "count": len(shops), "checked_at": 5}
            (root / "build" / f"{name}.json").write_text(json.dumps({"updated_at": 7, "shops": shops}), encoding="utf-8")
        (root / "build" / "megabig.json").write_text(json.dumps({"updated_at": 7, "shops": {}}), encoding="utf-8")
        (dist / "manifest.json").write_text(json.dumps({"schema_version": 2, "files": files}), encoding="utf-8")
        now = int(__import__("time").time())
        state = {"files": {"source/megabig_prices.json": {"mb-0937": 1000, "mb-1101": now - 3600, "mb-9999": now + 10 ** 6}},
                 "lists": {}, "tried": {}}
        sources = {name: root / "build" / f"{name}.json" for name in ("chains", "jankara", "megabig")}
        real = publish.publish_file  # 既定の出力先（本物の dist）に書かせない
        with mock.patch.object(publish, "DIST", dist), mock.patch.object(publish, "SOURCES", sources), \
                mock.patch.object(publish, "publish_file",
                                  lambda name, document, old, **kw: real(name, document, old, dist, **kw)), \
                mock.patch.object(publish.seen_state, "load", return_value=state), \
                mock.patch.dict(os.environ, {"PUBLISH_VALIDATED": "1"}):
            self.assertEqual(publish.main(), 0)
        manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))["files"]
        self.assertEqual(json.loads(lzma.decompress((dist / "megabig.json.xz").read_bytes()))["shops"],
                         {"mb-0937": {"regular": [], "solo": []}})
        self.assertGreaterEqual(manifest["megabig"]["checked_at"], now - 3600)
        self.assertLessEqual(manifest["megabig"]["checked_at"], now + 60)

    def test_zero_keeps_the_previous_file_when_it_must(self):
        priced = {"regular": [{"band": "30分"}], "solo": []}
        # 元データの検査の前（trust_count なし）は、金額だけのファイルも前回のものを残す
        old = self.write_previous("megabig", {"mb-0937": priced})
        before = (self.dist / "megabig.json.xz").read_bytes()
        entry, ok = publish.publish_file("megabig", {"updated_at": 7, "shops": {}}, old, self.dist)
        self.assertTrue(ok)
        self.assertIs(entry, old)
        self.assertEqual((self.dist / "megabig.json.xz").read_bytes(), before)
        # 店の一覧を兼ねるファイル（chains・jankara）は、検査の後でも前回のものを残す
        for name, empty in (("jankara", []), ("chains", [])):
            with self.subTest(name=name):
                data = publish.encode({"schema_version": 1, "shops": [{"id": 4}]})
                (self.dist / f"{name}.json.xz").write_bytes(data)
                old = {"sha256": "x", "size": len(data), "count": 1, "checked_at": 5}
                entry, ok = publish.publish_file(name, {"updated_at": 7, "shops": empty}, old, self.dist, trust_count=True)
                self.assertTrue(ok)
                self.assertIs(entry, old)
                self.assertEqual((self.dist / f"{name}.json.xz").read_bytes(), data)
        # 前回のファイルの形が違う（店が配列・店が無い）ときも残す
        for shops in ([{"id": "mb-0937"}], {}):
            with self.subTest(shops=shops):
                data = publish.encode({"schema_version": 1, "shops": shops})
                (self.dist / "kan.json.xz").write_bytes(data)
                old = {"sha256": "x", "size": len(data), "count": 1, "checked_at": 5}
                entry, ok = publish.publish_file("kan", {"updated_at": 7, "shops": {}}, old, self.dist, trust_count=True)
                self.assertIs(entry, old)
                self.assertEqual((self.dist / "kan.json.xz").read_bytes(), data)

    def test_optional_chain_at_zero_is_dropped(self):
        old = {"sha256": "x", "size": 1, "count": 5, "checked_at": 5}
        (self.dist / "joyjoy.json.xz").write_bytes(b"old")
        entry, ok = publish.publish_file("joyjoy", document(0), old, self.dist, trust_count=True)
        self.assertTrue(ok)
        self.assertIsNone(entry)
        self.assertFalse((self.dist / "joyjoy.json.xz").exists())


if __name__ == "__main__":
    unittest.main()
