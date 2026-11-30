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


def canonical(name, rows, header=None):
    header = v3.header_for(name) if header is None else header
    return "".join(v3.canonical_line(value) for value in [header, *rows]).encode("utf-8")


def priced(shop_id, price=100, **extra):
    return {"id": shop_id, "status": "priced", "price": price, **extra}


class FreshTest(unittest.TestCase):
    def test_days_are_one_base36_character(self):
        self.assertEqual([v3.fresh_char(days) for days in (0, 1, 9, 10, 34, 35, 36, 400)],
                         ["0", "1", "9", "a", "y", "z", "z", "z"])
        self.assertEqual(v3.fresh_char(None), "-")
        with self.assertRaises(ValueError):
            v3.fresh_char(-1)

    def test_read_back(self):
        self.assertEqual(v3.fresh_days("0a-z"), [0, 10, None, 35])
        for bad in ("A", " ", "--x!"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                v3.fresh_days(bad)

    def test_jst_day(self):
        # 2026-11-29 15:00 UTC は日本時間の 11-30 0:00
        start = 1795964400
        self.assertEqual(str(v3.jst_day(start)), "2026-11-30")
        self.assertEqual(str(v3.jst_day(start - 1)), "2026-11-29")


class DeltaTest(unittest.TestCase):
    """前の版＋差分＝今の版（sha256 一致）。壊れた差分・違う版の差分は誤り。"""

    def roundtrip(self, old, new, name="bigecho", from_seq=100, to_seq=200):
        delta = v3.make_delta(old, new, name=name, from_seq=from_seq, to_seq=to_seq)
        meta = json.loads(delta.split(b"\n", 1)[0])
        applied = v3.apply_delta(old, delta, name=name, from_seq=from_seq, to_seq=to_seq,
                                 sha256=hashlib.sha256(new).hexdigest(), size=len(new))
        self.assertEqual(applied, new)
        return meta, delta

    def test_add_remove_change_rows_with_string_ids(self):
        old = canonical("bigecho", [priced("a"), priced("b"), priced("c"), priced("d")])
        new = canonical("bigecho", [priced("a"), priced("b", 200), priced("bb"), priced("d"), priced("e")])
        meta, delta = self.roundtrip(old, new)
        self.assertEqual(meta, {"jkd": 1, "name": "bigecho", "from": 100, "to": 200,
                                "from_sha256": hashlib.sha256(old).hexdigest(),
                                "to_sha256": hashlib.sha256(new).hexdigest(),
                                "header": v3.header_for("bigecho"), "remove": ["c"]})
        # 2 行目からは、入れ替える・足す行を本体と同じバイト列で id の順に
        self.assertEqual(delta.split(b"\n", 1)[1],
                         b"".join(v3.canonical_line(row).encode() for row in (priced("b", 200), priced("bb"), priced("e"))))

    def test_integer_ids_are_ordered_by_number(self):
        old = canonical("jankara", [priced(4), priced(10), priced(200)])
        new = canonical("jankara", [priced(4), priced(5), priced(10, 300), priced(1000)])
        meta, _ = self.roundtrip(old, new, name="jankara")
        self.assertEqual(meta["remove"], [200])
        # 文字列の id はバイト順（U+FF5E < U+1F600）
        old = canonical("bigecho", [priced("a～")])
        new = canonical("bigecho", [priced("a～"), priced("a\U0001F600")])
        self.roundtrip(old, new)

    def test_header_change_and_id_type_change_replace_all_rows(self):
        old = canonical("jankara", [priced(4), priced(5)])
        header = {**v3.header_for("jankara"), "id_type": "str", "schema": 2}
        new = canonical("jankara", [priced("4"), priced("5")], header=header)
        meta, delta = self.roundtrip(old, new, name="jankara")
        self.assertEqual((meta["header"], meta["remove"]), (header, [4, 5]))
        self.assertEqual(delta.count(b"\n"), 3)

    def test_header_only_change(self):
        old = canonical("bigecho", [priced("a")])
        new = canonical("bigecho", [priced("a")], header={**v3.header_for("bigecho"), "schema": 2})
        meta, delta = self.roundtrip(old, new)
        self.assertEqual(meta["remove"], [])
        self.assertEqual(delta.count(b"\n"), 1)

    def test_all_rows_replaced(self):
        old = canonical("bigecho", [priced("a"), priced("b")])
        new = canonical("bigecho", [priced("c"), priced("d")])
        meta, _ = self.roundtrip(old, new)
        self.assertEqual(meta["remove"], ["a", "b"])

    def test_empty_delta(self):
        body = canonical("bigecho", [priced("a"), priced("b")])
        meta, delta = self.roundtrip(body, body)
        self.assertEqual((meta["remove"], delta.count(b"\n")), ([], 1))

    def test_real_examples(self):
        # 例の前の版と差分（examples/delta）から、例の jankara.jsonl ができる
        manifest = json.loads((EXAMPLES / "manifest.json").read_text(encoding="utf-8"))
        entry = manifest["files"]["jankara"]
        folder = EXAMPLES / "delta"
        (old_path,) = [path for path in folder.glob("jankara.*.jsonl") if not path.name.endswith(".d.jsonl")]
        (delta_path,) = folder.glob("jankara.*-*.d.jsonl")
        from_seq, to_seq = map(int, delta_path.name.split(".")[1].split("-"))
        self.assertEqual(old_path.name, f"jankara.{from_seq}.jsonl")
        self.assertEqual(to_seq, entry["seq"])
        old = v3.rebuild(old_path.read_bytes(), "jankara").payload
        self.assertEqual(old, old_path.read_bytes())
        new = (EXAMPLES / "jankara.jsonl").read_bytes()
        delta = v3.make_delta(old, new, name="jankara", from_seq=from_seq, to_seq=to_seq)
        self.assertEqual(delta, delta_path.read_bytes())
        self.assertEqual(v3.apply_delta(old, delta, name="jankara", from_seq=from_seq, to_seq=to_seq,
                                        sha256=entry["sha256"], size=entry["size"]), new)

    def test_errors(self):
        old = canonical("bigecho", [priced("a"), priced("b")])
        new = canonical("bigecho", [priced("a", 200), priced("c")])
        good = v3.make_delta(old, new, name="bigecho", from_seq=100, to_seq=200)
        sha, size = hashlib.sha256(new).hexdigest(), len(new)

        def apply(delta, base=old, **changes):
            args = {"name": "bigecho", "from_seq": 100, "to_seq": 200, "sha256": sha, "size": size, **changes}
            return v3.apply_delta(base, delta, **args)

        self.assertEqual(apply(good), new)
        meta_line, rest = good.split(b"\n", 1)
        meta = json.loads(meta_line)

        def with_meta(**changes):
            return v3.canonical_line({**meta, **changes}).encode() + rest

        cases = {
            "other base": dict(delta=good, base=canonical("bigecho", [priced("a")])),
            "other from": dict(delta=good, from_seq=99),
            "other to": dict(delta=good, to_seq=201),
            "other name": dict(delta=good, name="maneki"),
            "result sha differs": dict(delta=good, sha256="0" * 64),
            "result size differs": dict(delta=good, size=size + 1),
            "jkd version": dict(delta=with_meta(jkd=2)),
            "meta from differs": dict(delta=with_meta(**{"from": 99})),
            "meta to_sha256 differs": dict(delta=with_meta(to_sha256="0" * 64)),
            "remove unknown id": dict(delta=with_meta(remove=["b", "zz"])),
            "remove duplicated": dict(delta=with_meta(remove=["b", "b"])),
            "remove and upsert same id": dict(delta=with_meta(remove=["a", "b"])),
            "remove wrong id type": dict(delta=with_meta(remove=[1])),
            "missing key": dict(delta=v3.canonical_line({k: v for k, v in meta.items() if k != "remove"}).encode() + rest),
            "extra key": dict(delta=with_meta(extra=1)),
            "header not object": dict(delta=with_meta(header=[1])),
            "row without id": dict(delta=good + b'{"x":1}\n'),
            "row wrong id type": dict(delta=good + b'{"id":5}\n'),
            "duplicated row": dict(delta=good + v3.canonical_line(priced("c")).encode()),
            "broken json": dict(delta=good + b"{\n"),
            "blank line": dict(delta=good + b"\n"),
            "no final newline": dict(delta=good[:-1]),
            "empty": dict(delta=b""),
            "not utf-8": dict(delta=good.replace(b'"c"', b'"\xff"')),
            "changed row": dict(delta=good.replace(b'"price":200', b'"price":201')),
        }
        for label, case in cases.items():
            with self.subTest(label), self.assertRaises(v3.FormatError):
                apply(**case)

    def test_compressed_round_trip(self):
        old = canonical("bigecho", [priced("a")])
        new = canonical("bigecho", [priced("a", 300)])
        delta = v3.make_delta(old, new, name="bigecho", from_seq=1, to_seq=2)
        self.assertEqual(v3.decompress(v3.compress(delta)), delta)
        with self.assertRaises(v3.FormatError):
            v3.decompress(b"not xz")


if __name__ == "__main__":
    unittest.main()
