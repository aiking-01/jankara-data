"""scripts/v3/format.py の試験（決まった書き方・sha256・xz）。固定データだけを使う。"""
import hashlib
import json
import lzma
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "v3"))

import format as v3  # noqa: E402
import publish  # noqa: E402

EXAMPLES = ROOT / "schema" / "v3" / "examples"


def body_bytes(name, rows, header=None):
    header = v3.header_for(name) if header is None else header
    return "".join(json.dumps(value, ensure_ascii=False) + "\n" for value in [header, *rows]).encode("utf-8")


def chain_row(shop_id, **extra):
    return {"id": shop_id, "status": "unknown", "reason": "not_collected", **extra}


class XzSettingsTest(unittest.TestCase):
    def test_same_filters_as_v2(self):
        self.assertEqual(v3.XZ_FILTERS, publish.XZ_FILTERS)

    def test_compress_is_deterministic_and_uses_crc32(self):
        payload = body_bytes("bigecho", [chain_row("be-1")])
        data = v3.compress(payload)
        self.assertEqual(data, v3.compress(payload))
        self.assertEqual(lzma.decompress(data), payload)
        # xz のストリームの見出し: 6 バイトの magic の後の 2 バイトが flags。下位 4 ビットが検査の種類（1 = CRC32）
        self.assertEqual(data[:6], b"\xfd7zXZ\x00")
        self.assertEqual(data[7] & 0x0F, 0x01)
        # v2 の publish.py と同じバイト列になる
        self.assertEqual(data, lzma.compress(payload, format=lzma.FORMAT_XZ, check=lzma.CHECK_CRC32,
                                             filters=publish.XZ_FILTERS))


class ExamplesTest(unittest.TestCase):
    """Spec 担当が lib.mjs で作った例の manifest と、sha256・size・xz・count が一致する。"""

    def test_examples_reproduce_manifest(self):
        manifest = json.loads((EXAMPLES / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(len(manifest["files"]), 7)
        for name, entry in manifest["files"].items():
            with self.subTest(name=name):
                body = v3.rebuild((EXAMPLES / f"{name}.jsonl").read_bytes(), name)
                self.assertEqual(body.sha256, entry["sha256"])
                self.assertEqual(body.size, entry["size"])
                self.assertEqual(body.count, entry["count"])
                self.assertEqual(len(v3.compress(body.payload)), entry["xz"])
                # 例は lib の決まった書き方で書かれているので、組み直してもバイト列が変わらない
                self.assertEqual(body.payload, (EXAMPLES / f"{name}.jsonl").read_bytes())


class RebuildTest(unittest.TestCase):
    def test_rewrites_to_canonical_bytes(self):
        data = ('{"schema": 1, "name": "bigecho", "kind": "prices", "id_type": "str", "format": 3}\n'
                '{"status": "unknown", "id": "be-1", "reason": "not_collected", "detail": "ｶﾗｵｹ \\u3042"}\n').encode()
        body = v3.rebuild(data, "bigecho")
        expected = ('{"format":3,"id_type":"str","kind":"prices","name":"bigecho","schema":1}\n'
                    '{"detail":"ｶﾗｵｹ あ","id":"be-1","reason":"not_collected","status":"unknown"}\n').encode()
        self.assertEqual(body.payload, expected)
        self.assertEqual(body.sha256, hashlib.sha256(expected).hexdigest())
        self.assertEqual((body.size, body.count, body.ids), (len(expected), 1, ["be-1"]))

    def test_rounds_coordinates_like_v2(self):
        row = {"id": "x", "chain": "c", "name": "n", "prefecture": "p", "address": "a", "hours": "h",
               "lat": 35.123456789, "lng": 135.0, "url": "", "reserve": ""}
        body = v3.rebuild(body_bytes("chains", [row]), "chains")
        self.assertEqual(body.rows[0]["lat"], 35.12346)
        self.assertEqual(body.rows[0]["lat"], publish.compact_shop({"lat": 35.123456789}, 0)["lat"])
        self.assertIn(b'"lat":35.12346,', body.payload)
        self.assertIn(b'"lng":135.0,', body.payload)

    def test_rejects_other_fractions(self):
        for name, row in (("bigecho", chain_row("be-1", price=1.5)),
                          ("bigecho", chain_row("be-1", nested={"lat": 35.1})),
                          ("common", {"id": "settings", "kind": "settings", "horizon_days": 60.0, "stale_days": 14}),
                          ("common", {"id": "settings", "lat": 35.1})):
            with self.subTest(row=row), self.assertRaises(v3.FormatError) as caught:
                v3.rebuild(body_bytes(name, [row]), name)
            self.assertIn("整数でない数", str(caught.exception))

    def test_rejects_nan_and_duplicate_keys(self):
        header = json.dumps(v3.header_for("bigecho")).encode()
        for line in (b'{"id":"be-1","x":NaN}', b'{"id":"be-1","x":Infinity}', b'{"id":"be-1","id":"be-2"}'):
            with self.subTest(line=line), self.assertRaises(v3.FormatError):
                v3.rebuild(header + b"\n" + line + b"\n", "bigecho")

    def test_rejects_wrong_bytes(self):
        good = body_bytes("bigecho", [chain_row("be-1")])
        cases = {
            "bom": b"\xef\xbb\xbf" + good,
            "crlf": good.replace(b"\n", b"\r\n"),
            "no final newline": good[:-1],
            "blank line": good + b"\n",
            "not utf-8": good.replace(b"be-1", b"be-\xff"),
            "lone surrogate": good.replace(b"be-1", b"be-\\ud800"),
            "not an object": body_bytes("bigecho", [["be-1"]]),
        }
        for label, data in cases.items():
            with self.subTest(label), self.assertRaises(v3.FormatError):
                v3.rebuild(data, "bigecho")

    def test_header_must_match_the_name(self):
        rows = [chain_row("be-1")]
        cases = [
            {**v3.header_for("bigecho"), "name": "maneki"},
            {**v3.header_for("bigecho"), "kind": "chains"},
            {**v3.header_for("bigecho"), "id_type": "int"},
            {**v3.header_for("bigecho"), "schema": True},
            {**v3.header_for("bigecho"), "extra": 1},
        ]
        for header in cases:
            with self.subTest(header=header), self.assertRaises(v3.FormatError):
                v3.rebuild(body_bytes("bigecho", rows, header), "bigecho")
        with self.assertRaises(v3.FormatError):
            v3.rebuild(body_bytes("bigecho", rows), "Big-Echo")

    def test_id_types_and_order(self):
        # ジャンカラは整数の数の順（4, 5, 10）。文字列の順ではない
        body = v3.rebuild(body_bytes("jankara", [{"id": 4}, {"id": 5}, {"id": 10}]), "jankara")
        self.assertEqual(body.ids, [4, 5, 10])
        for rows in ([{"id": "4"}], [{"id": True}], [{"id": 5}, {"id": 4}], [{"id": 4}, {"id": 4}]):
            with self.subTest(rows=rows), self.assertRaises(v3.FormatError):
                v3.rebuild(body_bytes("jankara", rows), "jankara")
        # 文字列は UTF-8 のバイト順（U+FF5E < U+1F600。JS の既定の sort（UTF-16）とは逆）
        body = v3.rebuild(body_bytes("bigecho", [chain_row("a\uff5e"), chain_row("a\U0001F600")]), "bigecho")
        self.assertEqual(body.ids, ["a\uff5e", "a\U0001F600"])
        for rows in ([chain_row("a\U0001F600"), chain_row("a\uff5e")], [chain_row(4)], [chain_row("b"), chain_row("b")]):
            with self.subTest(rows=rows), self.assertRaises(v3.FormatError):
                v3.rebuild(body_bytes("bigecho", rows), "bigecho")

    def test_header_only_body_has_no_shops(self):
        self.assertEqual(v3.rebuild(body_bytes("maneki", []), "maneki").count, 0)

    def test_line_limit(self):
        row = chain_row("be-1", detail="あ" * 350000)  # 1 MiB を超える 1 行
        with self.assertRaises(v3.FormatError) as caught:
            v3.rebuild(body_bytes("bigecho", [row]), "bigecho")
        self.assertIn("1 MiB", str(caught.exception))


class LoadTest(unittest.TestCase):
    def test_round_trip(self):
        body = v3.rebuild(body_bytes("bigecho", [chain_row("be-1"), chain_row("be-2")]), "bigecho")
        loaded = v3.load(v3.compress(body.payload), "bigecho", sha256=body.sha256, size=body.size)
        self.assertEqual((loaded.payload, loaded.rows), (body.payload, body.rows))

    def test_rejects_wrong_sha_size_and_non_canonical(self):
        body = v3.rebuild(body_bytes("bigecho", [chain_row("be-1")]), "bigecho")
        data = v3.compress(body.payload)
        with self.assertRaises(v3.FormatError):
            v3.load(data, "bigecho", sha256="0" * 64)
        with self.assertRaises(v3.FormatError):
            v3.load(data, "bigecho", size=body.size + 1)
        with self.assertRaises(v3.FormatError):
            v3.load(b"not xz", "bigecho")
        with self.assertRaises(v3.FormatError):
            v3.load(v3.compress(body_bytes("bigecho", [chain_row("be-1")])), "bigecho")  # 空白の入った書き方


if __name__ == "__main__":
    unittest.main()
