"""v3 の差分（format.py）と公開（publish_v3.py）の性質の試験（ファズ）。

期待値は schema/v3/SPEC.md の 2 章・3 章から作る（実装の書き方からは作らない）:
- 差分を当てた結果は、新しい版の本体のバイト列と同じ（2.6）。壊した差分は誤り（FormatError）になり、違うバイト列を返さない。
- 決まった書き方（3.5）は Python の json.dumps(sort_keys, ensure_ascii=False, separators) で、lib.mjs の canonicalJson と同じ文字列。
- 公開を何度・どんな順で動かしても: manifest が指すファイルは全部あり、sha256・size が合い、差分を当てると今の版になる。
  rev と seq は下がらない。f/ の同じパスの中身は変わらない（2.2）。

種は環境変数 FUZZ_SEED（既定 20261202）。DEEP=1 で回数を増やす（公開の筋書きは 200 回）。失敗したときは種・回・入力を出す。
見つけた不具合（直していないもの）は expectedFailure にしてある（直ったら外す）。
"""
from __future__ import annotations

import hashlib
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "v3"))

import format as v3  # noqa: E402
import publish_v3  # noqa: E402

SEED = int(os.environ.get("FUZZ_SEED", "20261202"))
DEEP = os.environ.get("DEEP") == "1"
NODE = shutil.which("node")
LIB = ROOT / "scripts" / "v3" / "lib.mjs"
EXAMPLES = ROOT / "schema" / "v3" / "examples"
DAY = 86400


# ---- 乱数の値 ----

# 文字の候補: 決まった書き方で扱いの分かれやすいもの（引用符・逆斜線・制御文字・DEL・行区切り・BMP の上のほう・サロゲートの組・結合文字）
CHARS = (list("abcXYZ019 -_/.:,{}[]") + ['"', "\\", "\n", "\t", "\r", "\b", "\f", "\x00", "\x1f", "\x7f", "\x85",
         " ", " ", " ", "　", "あ", "東", "ｱ", "﻿", "￿", "", "😀", "𠮷", "é", "é"])
KEY_CHARS = list("abcdefghijklmnopqrstuvwxyz_0123456789")


def rand_text(r: random.Random, lo: int = 0, hi: int = 12) -> str:
    return "".join(r.choice(CHARS) for _ in range(r.randint(lo, hi)))


def rand_value(r: random.Random, depth: int = 0):
    k = r.random()
    if depth > 3 or k < 0.25:
        return r.choice([r.randint(-10**6, 10**6), r.randint(0, 2**53 - 1), -r.randint(0, 2**53 - 1), 0])
    if k < 0.5:
        return rand_text(r)
    if k < 0.6:
        return r.choice([True, False, None])
    if k < 0.8:
        return [rand_value(r, depth + 1) for _ in range(r.randint(0, 4))]
    keys = {r.choice(["", "a", "A", "Z", "_", "あ", "😀", "é", "Ａ", "aa", "a_b"]) + "".join(r.choice(KEY_CHARS) for _ in range(r.randint(0, 5)))
            for _ in range(r.randint(0, 4))}
    return {key: rand_value(r, depth + 1) for key in keys}


def rand_row(r: random.Random, ident, *, coords: bool):
    row = {"id": ident}
    for _ in range(r.randint(0, 5)):
        row[r.choice(["status", "reason", "detail", "notes", "tables", "x", "drink_for", "名前"])] = rand_value(r)
    if coords and r.random() < 0.7:
        # 小数 5 桁まで（publish_v3 が丸める桁）。1e-4 未満は書き方（指数）が JS と Python で違うので外す（3.5 は整数だけを約束）
        # 整数の値の小数（25.0）は JS が "25" と書き、Python は "25.0" と書く。SPEC 3.5 は整数でない数の一致を約束しないので外す
        row["lat"] = round(r.uniform(20, 46), r.randint(1, 5)) or 35.5
        row["lng"] = round(r.uniform(122, 154), r.randint(1, 5)) or 139.5
        for key in ("lat", "lng"):
            if row[key] == int(row[key]):
                row[key] += 0.5
    return row


def rand_ids(r: random.Random, id_type: str, n: int) -> list:
    ids = set()
    while len(ids) < n:
        if id_type == "int":
            ids.add(r.choice([r.randint(0, 50), r.randint(0, 2**31 - 1)]))
        else:
            ids.add(r.choice(["be-", "mn-", "", "z", "あ", "😀"]) + "".join(r.choice(CHARS[:20] + ["あ", "😀", "￿", "é"]) for _ in range(r.randint(1, 8))).replace("\n", "n"))
    return list(ids)


def body_bytes(name: str, rows: list) -> bytes:
    """SPEC 3.5 のとおりに本体を書く（ここで決まりを持つ。id の順は 3.3: 整数は数の順、文字列は UTF-8 のバイト順）。"""
    id_type = "int" if name == "jankara" else "str"
    header = {"format": 3, "id_type": id_type, "kind": "prices", "name": name, "schema": 1}
    ordered = sorted(rows, key=lambda row: row["id"] if id_type == "int" else row["id"].encode("utf-8"))
    dump = lambda v: json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":"))  # noqa: E731
    return "".join(dump(v) + "\n" for v in [header, *ordered]).encode("utf-8")


def rand_body(r: random.Random, name: str, n: int | None = None) -> tuple[bytes, list]:
    id_type = "int" if name == "jankara" else "str"
    rows = [rand_row(r, ident, coords=False) for ident in rand_ids(r, id_type, n if n is not None else r.randint(0, 12))]
    return body_bytes(name, rows), rows


def edit_rows(r: random.Random, name: str, rows: list) -> list:
    """行の追加・削除・変更（同じ id のまま中身だけ）。"""
    id_type = "int" if name == "jankara" else "str"
    out = [dict(row) for row in rows]
    for _ in range(r.randint(0, 4)):
        k = r.random()
        if k < 0.3 and out:
            out.pop(r.randrange(len(out)))
        elif k < 0.6:
            used = {row["id"] for row in out}
            fresh = [i for i in rand_ids(r, id_type, 3) if i not in used]
            if fresh:
                out.append(rand_row(r, fresh[0], coords=False))
        elif out:
            target = out[r.randrange(len(out))]
            target["detail"] = rand_value(r)
    return out


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---- (2) 差分 ----

class DeltaRoundTripTest(unittest.TestCase):
    """make_delta → apply_delta が新しい版と同じバイト列になる。壊した差分は FormatError（違うバイト列を返さない）。"""

    def test_round_trip_on_random_bodies(self):
        r = random.Random(SEED)
        rounds = 3000 if DEEP else 400
        for i in range(rounds):
            name = r.choice(["jankara", "bigecho", "maneki"])
            old, rows = rand_body(r, name)
            new = body_bytes(name, edit_rows(r, name, rows))
            from_seq, to_seq = r.randint(1, 2**40), None
            to_seq = from_seq + r.randint(1, 10**6)
            with self.subTest(seed=SEED, round=i):
                delta = v3.make_delta(old, new, name=name, from_seq=from_seq, to_seq=to_seq)
                got = v3.apply_delta(old, delta, name=name, from_seq=from_seq, to_seq=to_seq, sha256=sha(new), size=len(new))
                self.assertEqual(got, new, f"種 {SEED} 回 {i}\nold={old!r}\nnew={new!r}")
                # 差分の 1 行目の欄は 8 つ（2.6）、2 行目からは今の版の行のバイト列そのまま・id の順
                lines = delta[:-1].split(b"\n")
                meta = json.loads(lines[0])
                self.assertEqual(set(meta), {"jkd", "name", "from", "to", "from_sha256", "to_sha256", "header", "remove"})
                new_lines = set(new.split(b"\n")[1:])
                for line in lines[1:]:
                    self.assertIn(line, new_lines)

    def test_corrupted_delta_never_yields_other_bytes(self):
        """1 バイトの反転・行の入れ替え・行の重複・切り詰め・from の違い。誤り（FormatError）か、新しい版そのもの。"""
        r = random.Random(SEED + 1)
        rounds = 4000 if DEEP else 600
        wrong, other_errors, accepted = [], [], {}
        for i in range(rounds):
            name = r.choice(["jankara", "bigecho"])
            old, rows = rand_body(r, name, r.randint(1, 10))
            new = body_bytes(name, edit_rows(r, name, rows))
            if new == old:
                continue
            from_seq, to_seq = 1795926000, 1796012345
            delta = v3.make_delta(old, new, name=name, from_seq=from_seq, to_seq=to_seq)
            kind = r.choice(["flip", "swap", "dup", "truncate", "from", "to", "drop_line", "old_changed"])
            args = dict(name=name, from_seq=from_seq, to_seq=to_seq, sha256=sha(new), size=len(new))
            base = old
            lines = delta[:-1].split(b"\n")
            if kind == "flip":
                at = r.randrange(len(delta))
                bad = delta[:at] + bytes([delta[at] ^ (1 << r.randrange(8))]) + delta[at + 1:]
            elif kind == "swap":
                if len(lines) < 2:
                    continue
                a, b = r.sample(range(len(lines)), 2)
                lines[a], lines[b] = lines[b], lines[a]
                bad = b"\n".join(lines) + b"\n"
            elif kind == "dup":
                lines.insert(r.randrange(len(lines) + 1), r.choice(lines))
                bad = b"\n".join(lines) + b"\n"
            elif kind == "truncate":
                bad = delta[:r.randrange(len(delta))]
            elif kind == "drop_line":
                if len(lines) < 2:
                    continue
                lines.pop(r.randrange(1, len(lines)))
                bad = b"\n".join(lines) + b"\n"
            elif kind == "from":
                bad = delta
                args["from_seq"] = from_seq + r.choice([-1, 1, 86400])
            elif kind == "to":
                bad = delta
                args["to_seq"] = to_seq + r.choice([-1, 1])
            else:
                # 手元の版が差分の作られた版と違う（取り違え）
                bad = delta
                other_rows = edit_rows(r, name, rows)
                base = body_bytes(name, other_rows)
                if base == old:
                    continue
            try:
                got = v3.apply_delta(base, bad, **args)
            except v3.FormatError:
                continue
            except BaseException as error:  # noqa: BLE001 - 想定外の例外も数える
                other_errors.append(f"{kind}（回 {i}）: {type(error).__name__}: {error}")
                continue
            if got != new:
                wrong.append(f"{kind}（回 {i}）: 違うバイト列\n  old={old!r}\n  delta={bad!r}")
            else:
                accepted[kind] = accepted.get(kind, 0) + 1
        self.assertEqual(wrong, [], f"種 {SEED + 1}")
        self.assertEqual(other_errors[:5], [], f"種 {SEED + 1}")
        # 行の入れ替え・重複のうち、当てた結果が同じになるもの（2 行目からの順を変えただけ）は受け入れてよい（照合 6 が守る）
        self.assertEqual({k: v for k, v in accepted.items() if k not in ("swap",)}, {}, f"種 {SEED + 1}: 壊したのに通った差分")

    def test_lines_out_of_id_order_in_delta(self):
        """SPEC 2.6: 差分の 2 行目からは id の順。順の違う差分を参照実装は受け入れる（結果は照合で守られる）。記録のための試験。"""
        old = body_bytes("bigecho", [{"id": "a"}, {"id": "b"}])
        new = body_bytes("bigecho", [{"id": "a", "x": 1}, {"id": "b", "x": 2}])
        delta = v3.make_delta(old, new, name="bigecho", from_seq=1, to_seq=2)
        lines = delta[:-1].split(b"\n")
        swapped = b"\n".join([lines[0], lines[2], lines[1]]) + b"\n"
        got = v3.apply_delta(old, swapped, name="bigecho", from_seq=1, to_seq=2, sha256=sha(new), size=len(new))
        self.assertEqual(got, new)


class DeepNestingTest(unittest.TestCase):
    """深い入れ子の行は誤り（FormatError）にし、RecursionError で公開全体を止めない（SPEC 2.4: 名前ごとに前回の項目を残す）。"""

    def deep(self, n: int) -> str:
        return "[" * n + "]" * n

    def test_rebuild_deeply_nested_line_is_format_error(self):
        header = json.dumps(v3.header_for("bigecho"), sort_keys=True, separators=(",", ":"))
        for n in (1500, 100000):
            data = f'{header}\n{{"id":"a","notes":{self.deep(n)},"reason":"closed","status":"unknown"}}\n'.encode()
            with self.assertRaises(v3.FormatError):
                v3.rebuild(data, "bigecho")
        # 上限の少し手前は json.loads が読め、呼ぶ側の深さしだいで _floats・決まった書き方の再帰で深さが尽きる（C7-01）。
        # 組み直せるか FormatError のどちらかで、ほかの例外を出さない（形の検査は lib の validateRow）
        def call_at_depth(depth, fn):
            return fn() if depth == 0 else call_at_depth(depth - 1, fn)

        outcomes = set()
        for extra in (0, 50, 150, 300):
            for n in (700, 900, 990):
                data = f'{header}\n{{"id":"a","notes":{self.deep(n)},"reason":"closed","status":"unknown"}}\n'.encode()
                try:
                    body = call_at_depth(extra, lambda: v3.rebuild(data, "bigecho"))
                    self.assertEqual(body.payload, data)
                    outcomes.add("ok")
                except v3.FormatError:
                    outcomes.add("error")
        self.assertEqual(outcomes, {"ok", "error"})

    def test_apply_delta_with_deeply_nested_line_is_format_error(self):
        old = body_bytes("bigecho", [{"id": "a"}])
        new = body_bytes("bigecho", [{"id": "b"}])
        delta = v3.make_delta(old, new, name="bigecho", from_seq=1, to_seq=2)
        bad = delta + f'{{"id":"c","x":{self.deep(100000)}}}\n'.encode()
        with self.assertRaises(v3.FormatError):
            v3.apply_delta(old, bad, name="bigecho", from_seq=1, to_seq=2, sha256=sha(new), size=len(new))
        # 差分の 1 行目（見出し）が深い入れ子のときも同じ
        meta, rest = delta.split(b"\n", 1)
        for n in (100000, 990, 900):
            deep_meta = meta.replace(b'"id_type":"str"', b'"id_type":"str","x":' + self.deep(n).encode(), 1)
            self.assertNotEqual(deep_meta, meta)
            with self.assertRaises(v3.FormatError):
                v3.apply_delta(old, deep_meta + b"\n" + rest, name="bigecho", from_seq=1, to_seq=2,
                               sha256=sha(new), size=len(new))

    @unittest.skipUnless(NODE, "node がありません")
    def test_publish_keeps_previous_entry_for_deeply_nested_body(self):
        # publish_v3 は組み直しの FormatError を名前ごとの失敗として扱い、その名前だけ前回の項目を残してほかを公開する（SPEC 2.4）。
        # RecursionError で公開全体を止めない（C7-01）
        with tempfile.TemporaryDirectory() as temp:
            sc = Scenario(Path(temp), random.Random(SEED + 6))
            result, _ = sc.publish()
            self.assertEqual(result.code, 0, result.errors)
            before = json.loads((sc.out / "manifest.json").read_text(encoding="utf-8"))
            for n in (1500, 990):
                sc.true_time += 60
                sc.change_body("maneki")
                path = sc.build / "bigecho.jsonl"
                lines = path.read_bytes().split(b"\n")
                lines.insert(1, b'{"id":"","notes":' + self.deep(n).encode() + b',"reason":"closed","status":"unknown"}')
                path.write_bytes(b"\n".join(lines))
                result, stopped = sc.publish()
                self.assertIsNone(stopped)
                self.assertIn("bigecho", result.kept, result.errors)
                manifest = json.loads((sc.out / "manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["files"]["bigecho"]["sha256"], before["files"]["bigecho"]["sha256"])
                self.assertNotEqual(manifest["files"]["maneki"]["sha256"], before["files"]["maneki"]["sha256"])
                before = manifest
                lines.pop(1)
                path.write_bytes(b"\n".join(lines))


@unittest.skipUnless(NODE, "node がありません")
class CanonicalAgreesWithLibTest(unittest.TestCase):
    """lib.mjs の canonicalJson で書いた本体を format.rebuild に通すと、同じバイト列・同じ sha256 になる（SPEC 3.5）。"""

    NODE_SCRIPT = r"""
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [libPath, inPath, outPath] = process.argv.slice(2);
const L = await import(pathToFileURL(libPath).href);
const jobs = JSON.parse(readFileSync(inPath, 'utf8'));
const out = jobs.map(({ name, lines }) => {
  try {
    const values = lines.map((line) => JSON.parse(line));
    const [header, ...rows] = values;
    rows.sort((a, b) => L.compareIds(a.id, b.id));
    return { ok: true, text: [header, ...rows].map((v) => L.canonicalJson(v) + '\n').join('') };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
});
writeFileSync(outPath, JSON.stringify(out));
"""

    def test_lib_canonical_bytes_equal_python_rebuild(self):
        r = random.Random(SEED + 2)
        jobs, expected = [], []
        for _ in range(600 if DEEP else 150):
            name = r.choice(["jankara", "bigecho", "chains"])
            id_type = "int" if name == "jankara" else "str"
            rows = [rand_row(r, ident, coords=name != "bigecho") for ident in rand_ids(r, id_type, r.randint(1, 8))]
            header = v3.header_for(name)
            # 入力はわざと決まった書き方にしない（キーの順を乱し、空白を入れ、ASCII に逃がす）
            lines = []
            for value in [header, *r.sample(rows, len(rows))]:
                items = list(value.items())
                r.shuffle(items)
                lines.append(json.dumps(dict(items), ensure_ascii=r.random() < 0.5, separators=(", ", ": ")))
            jobs.append({"name": name, "lines": lines})
            expected.append((name, header, rows))
        with tempfile.TemporaryDirectory() as work:
            script = Path(work) / "canon.mjs"
            script.write_text(self.NODE_SCRIPT, encoding="utf-8")
            src, dst = Path(work) / "in.json", Path(work) / "out.json"
            src.write_text(json.dumps(jobs, ensure_ascii=True), encoding="utf-8")
            proc = subprocess.run([NODE, str(script), str(LIB), str(src), str(dst)], capture_output=True, text=True, encoding="utf-8", timeout=120)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            results = json.loads(dst.read_text(encoding="utf-8"))
        problems = []
        for i, ((name, header, rows), result) in enumerate(zip(expected, results)):
            if not result["ok"]:
                problems.append(f"回 {i}: lib が書けません（{result['error']}）")
                continue
            data = result["text"].encode("utf-8")
            body = v3.rebuild(data, name)
            id_type = header["id_type"]
            ordered = sorted(rows, key=lambda row: row["id"] if id_type == "int" else row["id"].encode("utf-8"))
            mine = "".join(json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n" for v in [header, *ordered]).encode("utf-8")
            if body.payload != data or sha(data) != body.sha256 or data != mine:
                at = next((k for k in range(min(len(data), len(mine))) if data[k] != mine[k]), min(len(data), len(mine)))
                problems.append(f"回 {i}（{name}）: lib {data[max(0, at - 40):at + 40]!r}\n  py  {mine[max(0, at - 40):at + 40]!r}")
        self.assertEqual(problems[:5], [], f"種 {SEED + 2}: {len(problems)} 件")


# ---- (3) 公開の筋書き ----

class Interrupt(BaseException):
    """公開の途中で止める（publish_v3 のどの except にも捕まらない）。"""


NAMES = ("bigecho", "chains", "common", "cotedazur", "jankara", "kan", "maneki")
OPTIONAL = ("bigecho", "cotedazur", "kan", "maneki")
SEEN = {
    "source/prices.json": {"4": 1796001566, "9999": 1796001566 - 86400},
    "source/chain_prices.json": {"be-example": 1796001911, "be-example2": 1796001911 - 10800},
    "source/cotedazur_prices.json": {"cd-example": 1796004683},
    "source/maneki_prices.json": {"mn-example": 1796003000},
}
KAN = {"kan-example": {"key": "k", "latest_key": "k", "verified_at": 1795980000, "checked_at": 1795000000,
                       "url": "https://karaokekan.net/shop2price/image/999/0"}}
START = 1796012345


def read_lines(path: Path):
    lines = path.read_bytes().decode("utf-8").split("\n")[:-1]
    return json.loads(lines[0]), [json.loads(line) for line in lines[1:]]


def write_lines(path: Path, header, rows):
    path.write_bytes("".join(json.dumps(v, ensure_ascii=False) + "\n" for v in [header, *rows]).encode("utf-8"))


class Scenario:
    """jankara-data と同じ並びの一時ディレクトリで、公開を乱数の筋書きで続ける。"""

    def __init__(self, base: Path, r: random.Random):
        self.r = r
        self.root = base
        self.build = base / "build" / "v3"
        self.out = base / "dist" / "v3"
        self.spare = base / "spare"
        self.build.mkdir(parents=True)
        self.spare.mkdir()
        for name in NAMES:
            header, rows = read_lines(EXAMPLES / f"{name}.jsonl")
            if name in ("bigecho", "maneki", "jankara"):
                rows = rows + self.filler(name, rows, 120)
            write_lines(self.build / f"{name}.jsonl", header, sorted(rows, key=self.sort_key(header)))
        (base / "source").mkdir()
        self.seen = json.loads(json.dumps(SEEN))
        self.write_seen()
        (base / "source" / "ocr.json").write_text(json.dumps({"schema_version": 1, "updated_at": 1, "shops": KAN}), encoding="utf-8")
        (base / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": 1795912317, "shops": []}), encoding="utf-8")
        self.true_time = START   # 本当の時刻（下がらない）
        self.skew = 0            # 公開する機械の時計の遅れ（秒。0 以上）

    @staticmethod
    def sort_key(header):
        return (lambda row: row["id"]) if header["id_type"] == "int" else (lambda row: row["id"].encode("utf-8"))

    def filler(self, name, rows, n):
        """差分が効く大きさにするための不明の店（検査に通る行）。"""
        out = []
        if name == "jankara":
            template = next(row for row in rows if row.get("status") == "unknown")
            for i in range(n):
                row = dict(template, id=100000 + i, detail=f"filler {i} " + "x" * self.r.randint(10, 80))
                out.append(row)
        else:
            prefix = "be" if name == "bigecho" else "mn"
            for i in range(n):
                out.append({"id": f"{prefix}-z{i:04d}", "status": "unknown", "reason": "unreadable", "detail": f"filler {i} " + "y" * self.r.randint(10, 80)})
        return out

    def write_seen(self):
        (self.root / "source" / "seen.json").write_text(
            json.dumps({"schema_version": 1, "files": self.seen, "tried": {}, "lists": {}}), encoding="utf-8")

    # 筋書きの 1 歩
    def change_body(self, name):
        path = self.build / f"{name}.jsonl"
        header, rows = read_lines(path)
        unknown = [row for row in rows if row.get("status") == "unknown"]
        k = self.r.random()
        if k < 0.5 and unknown:
            self.r.choice(unknown)["detail"] = f"変更 {self.r.randint(0, 10**9)}"
        elif k < 0.7 and len(unknown) > 1:
            rows.remove(self.r.choice(unknown))
        else:
            if name == "jankara":
                template = dict(unknown[0]) if unknown else None
                if template is None:
                    return
                used = {row["id"] for row in rows}
                ident = self.r.choice([i for i in range(200000, 200050) if i not in used] or [None])
                if ident is None:
                    return
                rows.append(dict(template, id=ident, detail="足した店"))
            elif name in ("bigecho", "maneki", "cotedazur", "kan"):
                prefix = {"bigecho": "be", "maneki": "mn", "cotedazur": "cd", "kan": "kan"}[name]
                used = {row["id"] for row in rows}
                ident = f"{prefix}-n{self.r.randint(0, 60):03d}"
                if ident in used:
                    return
                rows.append({"id": ident, "status": "unknown", "reason": "unreadable", "detail": "足した店"})
            else:
                return
        write_lines(path, header, sorted(rows, key=self.sort_key(header)))

    def toggle_name(self, name):
        path, spare = self.build / f"{name}.jsonl", self.spare / f"{name}.jsonl"
        if path.exists():
            shutil.move(str(path), str(spare))
        elif spare.exists():
            shutil.move(str(spare), str(path))

    def touch_seen(self):
        source = self.r.choice(list(self.seen))
        key = self.r.choice(list(self.seen[source]))
        self.seen[source][key] += self.r.randint(0, 3 * DAY)
        self.write_seen()

    def now(self):
        return self.true_time - self.skew

    def publish(self, interrupt_at: int | None = None, tmp_only: bool = False):
        real = publish_v3._atomic_write
        calls = {"n": 0}

        def write(path, data):
            calls["n"] += 1
            if interrupt_at is not None and calls["n"] == interrupt_at:
                if tmp_only:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.with_name(path.name + ".tmp").write_bytes(data[: len(data) // 2])
                raise Interrupt(f"{path.name} を書く前に止めました")
            real(path, data)

        with mock.patch.object(publish_v3, "_atomic_write", write):
            try:
                return publish_v3.publish(self.root, now=self.now()), None
            except Interrupt as stop:
                return None, str(stop)


class PublishScenarioTest(unittest.TestCase):
    """乱数の筋書き（名前の追加と削除・本体の変化・同じ秒での 2 回・時計の戻り・途中での中断）で公開を続け、毎回確かめる。"""

    @unittest.skipUnless(NODE, "node がありません")
    def test_random_scenario_keeps_manifest_consistent(self):
        steps = 200 if DEEP else int(os.environ.get("FUZZ_PUBLISH_STEPS", "15"))
        r = random.Random(SEED + 3)
        with tempfile.TemporaryDirectory() as temp:
            sc = Scenario(Path(temp), r)
            log: list[str] = []
            seen_bytes: dict[str, bytes] = {}       # f/ のパス → 最初に見た中身
            last_rev, last_manifest = 0, None
            last_seq: dict[str, int] = {}
            referenced_since: dict[str, int] = {}  # manifest が指しているパス → 指し始めた本当の時刻
            unreferenced_at: dict[str, int] = {}   # manifest から外れたパス → 外れた本当の時刻
            failures: list[str] = []
            early_deleted: list[str] = []
            stuck = 0
            for step in range(steps):
                # 1. 筋書き
                action = r.choice(["change", "change", "change", "toggle", "seen", "same_second", "clock_back", "clock_fix", "idle"])
                if action == "change":
                    for name in r.sample(["jankara", "bigecho", "maneki", "cotedazur", "kan"], r.randint(1, 2)):
                        if (sc.build / f"{name}.jsonl").exists():
                            sc.change_body(name)
                elif action == "toggle":
                    sc.toggle_name(r.choice(OPTIONAL))
                elif action == "seen":
                    sc.touch_seen()
                elif action == "clock_back":
                    sc.skew += r.choice([1, 60, 3600, DAY, 2 * DAY])
                elif action == "clock_fix":
                    sc.skew = 0
                if action != "same_second":
                    sc.true_time += r.choice([1, 60, 3600, 6 * 3600, DAY, 2 * DAY])
                interrupt = r.random() < 0.25
                result, stopped = sc.publish(interrupt_at=r.randint(1, 6) if interrupt else None, tmp_only=r.random() < 0.5)
                where = f"種 {SEED + 3} 回 {step}（{action}、本当の時刻 {sc.true_time}、遅れ {sc.skew}）"
                log.append(f"{where}: {'中断 ' + stopped if stopped else ('code ' + str(result.code) + ' ' + '; '.join(result.errors)[:200])}")
                if result is not None and result.code != 0:
                    stuck += 1
                # 2. 確かめる
                folder = sc.out / "f"
                files = {f"f/{p.name}": p.read_bytes() for p in folder.iterdir()} if folder.is_dir() else {}
                for path, data in files.items():
                    if path.endswith(".tmp"):
                        continue
                    if path in seen_bytes and seen_bytes[path] != data:
                        failures.append(f"{where}: {path} の中身が変わりました")
                    seen_bytes.setdefault(path, data)
                manifest_path = sc.out / "manifest.json"
                if not manifest_path.exists():
                    continue
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                if manifest["rev"] < last_rev:
                    failures.append(f"{where}: rev が下がりました（{last_rev} → {manifest['rev']}）")
                if last_manifest is not None and manifest != last_manifest and manifest["rev"] <= last_rev:
                    failures.append(f"{where}: manifest が変わったのに rev が上がっていません")
                if manifest["published_at"] > manifest["rev"]:
                    failures.append(f"{where}: published_at が rev より大きい")
                for name in ("common", "chains", "jankara"):
                    if name not in manifest["files"]:
                        failures.append(f"{where}: 必須の {name} がありません")
                current = set()
                for name, entry in manifest["files"].items():
                    if name in last_seq and entry["seq"] < last_seq[name]:
                        failures.append(f"{where}: {name} の seq が下がりました（{last_seq[name]} → {entry['seq']}）")
                    if entry["seq"] > manifest["rev"]:
                        failures.append(f"{where}: {name} の seq が rev より大きい")
                    rel = publish_v3.file_path(name, entry["seq"])
                    current.add(rel)
                    if rel not in files:
                        failures.append(f"{where}: manifest が指す {rel} がありません")
                        continue
                    try:
                        body = v3.load(files[rel], name, sha256=entry["sha256"], size=entry["size"])
                    except v3.FormatError as error:
                        failures.append(f"{where}: {rel} が manifest と合いません（{error}）")
                        continue
                    if len(files[rel]) != entry["xz"] or body.count != entry["count"]:
                        failures.append(f"{where}: {rel} の xz・count が manifest と合いません")
                    if name not in ("common", "chains") and len(entry["fresh"]) != entry["count"]:
                        failures.append(f"{where}: {name} の fresh の長さが count と違います")
                    for base, info in entry.get("d", {}).items():
                        drel = publish_v3.delta_path(name, int(base), entry["seq"])
                        brel = publish_v3.file_path(name, int(base))
                        current.add(drel)
                        if drel not in files:
                            failures.append(f"{where}: manifest が指す差分 {drel} がありません")
                            continue
                        if len(files[drel]) != info["xz"]:
                            failures.append(f"{where}: {drel} の xz が manifest と合いません")
                        if not int(base) < entry["seq"]:
                            failures.append(f"{where}: {drel} の基点が seq 以上です")
                        if brel not in files:
                            failures.append(f"{where}: 差分の基点の本体 {brel} がありません（publish の検証も端末の手元の版も確かめられない）")
                            continue
                        try:
                            delta = v3.decompress(files[drel])
                            old = v3.decompress(files[brel])
                            got = v3.apply_delta(old, delta, name=name, from_seq=int(base), to_seq=entry["seq"], sha256=entry["sha256"], size=entry["size"])
                            if got != body.payload or len(delta) != info["size"]:
                                failures.append(f"{where}: {drel} を当てた結果が今の版と違います")
                        except v3.FormatError as error:
                            failures.append(f"{where}: {drel} を当てられません（{error}）")
                # 片付け: manifest から外れたパスは、外れてから本当の時刻で 24 時間は残っている（SPEC 2.2。取得中の端末のため）
                for path in current:
                    referenced_since.setdefault(path, sc.true_time)
                    unreferenced_at.pop(path, None)
                for path in list(referenced_since):
                    if path not in current:
                        unreferenced_at.setdefault(path, sc.true_time)
                        referenced_since.pop(path)
                for path, since in list(unreferenced_at.items()):
                    if path not in files:
                        if sc.true_time - since < DAY:
                            early_deleted.append(f"{where}: {path} が外れてから {sc.true_time - since} 秒で消えました")
                        unreferenced_at.pop(path)
                last_rev, last_manifest = manifest["rev"], manifest
                last_seq = {name: entry["seq"] for name, entry in manifest["files"].items()}
            interrupted = sum("中断" in line for line in log)
            print(f"\n[公開の筋書き] 種 {SEED + 3}・{steps} 回・中断 {interrupted} 回・止まった回 {stuck}"
                  f"・確かめた f/ のパス {len(seen_bytes)}・早く消えた {len(early_deleted)}")
            if early_deleted:
                print("[報告] 本当の時刻で 24 時間より早く消えたファイル:\n" + "\n".join(early_deleted[:10]))
            if stuck:
                print("[報告] 止まった回:\n" + "\n".join(line for line in log if "code 1" in line)[:2000])
            self.assertEqual(failures[:10], [], "\n".join(log[-15:]))
            # 公開が止まり続けない（中断の後のやり直しで、同じパスの違う中身に当たって止まる回を数える）
            self.assertLess(stuck, max(3, steps // 5), "\n".join(line for line in log if "code 1" in line)[:3000])


class PublishClockBackTest(unittest.TestCase):
    """時計が前回の rev より遅れている間に公開が中断し、本体が変わっても、同じパスの違う中身で止まり続けない（C7-10。rev を進めてやり直す）。"""

    @unittest.skipUnless(NODE, "node がありません")
    def test_publish_recovers_after_interrupt_while_clock_is_behind(self):
        r = random.Random(SEED + 4)
        with tempfile.TemporaryDirectory() as temp:
            sc = Scenario(Path(temp), r)
            result, _ = sc.publish()
            self.assertEqual(result.code, 0, result.errors)
            sc.skew = 3600            # 時計が 1 時間遅れる
            sc.true_time += 60
            sc.change_body("bigecho")
            result, stopped = sc.publish(interrupt_at=3)   # f/ を書いたあと manifest の前で止まる
            self.assertIsNotNone(stopped)
            codes = []
            for _ in range(3):        # 元データが変わり、1 分おきにやり直す（時計はまだ遅れている）
                sc.true_time += 60
                sc.change_body("bigecho")
                result, _ = sc.publish()
                codes.append((result.code, result.errors[:1]))
            self.assertEqual([code for code, _ in codes], [0, 0, 0], codes)


if __name__ == "__main__":
    unittest.main()
