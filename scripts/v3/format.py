#!/usr/bin/env python3
"""v3 の本体（JSON Lines）を決まった書き方に組み直し、sha256 を取り、xz にする（schema/v3/SPEC.md 3 章）。

- 変換（scripts/v3/*.mjs など）が書いた build/v3/<name>.jsonl を読み、各行を
  json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n" に書き直す。
  sha256・size・count は、この書き直したバイト列から取る（変換が書いたバイト列と一致しなくてよい）。
- 緯度・経度（料金と店の一覧の行の lat・lng）だけは小数を許し、小数 5 桁に丸める（v2 の publish.py と同じ round）。
  それ以外の小数・NaN・Infinity・同じキーの重なりは誤りにする。
- 意味の検査（期間・行の覆い方など）は lib.mjs の checkLines が受け持つ。ここでは書き直しに要る形だけを確かめる。
- xz の設定は v2 と同じ（scripts/publish.py の XZ_FILTERS。同じことを tests/test_v3_format.py が確かめる）。
"""
from __future__ import annotations

import hashlib
import json
import lzma
import re
from dataclasses import dataclass

FORMAT = 3
SCHEMA = 1
REQUIRED_NAMES = ("common", "chains", "jankara")
NAME_RE = re.compile(r"^[a-z0-9_]{1,32}$")
LINE_BYTES = 1 << 20      # 1 行は 1 MiB まで
MAX_SIZE = 32 << 20       # 本体は 32 MiB まで
MAX_XZ = 8 << 20          # xz は 8 MiB まで
MAX_COUNT = 100000        # 店は 100000 まで
COORD_KEYS = ("lat", "lng")
COORD_DIGITS = 5          # v2 の publish.COORD_DIGITS と同じ（約 1m）
# v2 と同じ設定（LZMA2、preset 9 | extreme、辞書 2 MiB、lc 4・lp 0・pb 0、検査は CRC32）。
# 辞書を小さくしておくと、端末が展開するときのメモリも辞書の大きさで済む
XZ_FILTERS = [{"id": lzma.FILTER_LZMA2, "preset": 9 | lzma.PRESET_EXTREME, "dict_size": 1 << 21,
               "lc": 4, "lp": 0, "pb": 0}]
XZ_CHECK = lzma.CHECK_CRC32


class FormatError(ValueError):
    """本体を決まった書き方に組み直せない。messages に理由を並べる。"""

    def __init__(self, messages: list[str]):
        self.messages = list(messages)
        super().__init__("; ".join(self.messages[:20]))


def kind_of(name: str) -> str:
    return "common" if name == "common" else "chains" if name == "chains" else "prices"


def header_for(name: str) -> dict:
    """見出し行（SPEC 3.2）。lib.mjs の headerFor と同じ。"""
    return {"format": FORMAT, "id_type": "int" if name == "jankara" else "str", "kind": kind_of(name),
            "name": name, "schema": SCHEMA}


def canonical_line(value) -> str:
    """1 行の決まった書き方（改行を含む）。"""
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n"


def _no_constant(text: str):
    raise ValueError(f"{text} は JSON の値にできません")


def _unique_object(pairs: list) -> dict:
    keys = [key for key, _ in pairs]
    if len(set(keys)) != len(keys):
        duplicated = sorted({key for key in keys if keys.count(key) > 1})
        raise ValueError(f"同じキーが 2 つあります: {duplicated}")
    return dict(pairs)


def _parse_line(line: str):
    return json.loads(line, parse_constant=_no_constant, object_pairs_hook=_unique_object)


def _floats(value, path: str, allowed: set[str], found: list[str]) -> None:
    """整数でない数の場所を found に入れる（allowed の場所は除く）。"""
    if isinstance(value, float):
        if path not in allowed:
            found.append(path)
    elif isinstance(value, dict):
        for key, item in value.items():
            _floats(item, f"{path}.{key}" if path else key, allowed, found)
    elif isinstance(value, list):
        for i, item in enumerate(value):
            _floats(item, f"{path}[{i}]", allowed, found)


def _round_coords(row: dict) -> dict:
    """v2 の publish.compact_shop と同じく、緯度・経度の小数を 5 桁に丸める。"""
    fixed = dict(row)
    for key in COORD_KEYS:
        if isinstance(fixed.get(key), float):
            fixed[key] = round(fixed[key], COORD_DIGITS)
    return fixed


def _id_key(value, id_type: str):
    return value if id_type == "int" else value.encode("utf-8")


@dataclass(frozen=True)
class Body:
    """組み直した本体。payload は配るバイト列（xz を解いたもの）。"""
    name: str
    header: dict
    rows: list
    payload: bytes

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.payload).hexdigest()

    @property
    def size(self) -> int:
        return len(self.payload)

    @property
    def count(self) -> int:
        return len(self.rows)

    @property
    def ids(self) -> list:
        return [row["id"] for row in self.rows]


def rebuild(data: bytes, name: str) -> Body:
    """変換が書いた本体のバイト列を読み、決まった書き方に組み直す。形が合わなければ FormatError。

    店が 0 の本体も返す（count 0）。0 店の名前を manifest に載せないかどうかは公開の側が決める。
    """
    if not NAME_RE.match(name):
        raise FormatError([f"名前 {name!r} は ^[a-z0-9_]{{1,32}}$ ではありません"])
    errors: list[str] = []
    if data.startswith(b"\xef\xbb\xbf"):
        errors.append("BOM を付けません")
    if b"\r" in data:
        errors.append("改行は LF だけです")
    if not data.endswith(b"\n"):
        errors.append("最後の行も改行で終わります")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise FormatError([*errors, f"UTF-8 として読めません（{error}）"]) from None
    if errors:
        raise FormatError(errors)
    lines = text[:-1].split("\n")
    values = []
    for i, line in enumerate(lines, 1):
        if not line:
            errors.append(f"{i} 行目: 空行を入れません")
            continue
        try:
            values.append((i, _parse_line(line)))
        except ValueError as error:
            errors.append(f"{i} 行目: JSON として読めません（{error}）")
    if errors:
        raise FormatError(errors)
    (_, header), rows_with_line = values[0], values[1:]
    expected = header_for(name)
    # 文字列で比べる（Python では True == 1 なので、値の比較では真偽と数を取り違える）
    if canonical_line(header) != canonical_line(expected):
        raise FormatError([f"1 行目: 見出しは {canonical_line(expected).strip()} です（{canonical_line(header).strip()}）"])
    kind, id_type = expected["kind"], expected["id_type"]
    allowed = set(COORD_KEYS) if kind in ("prices", "chains") else set()
    rows, previous = [], None
    for i, row in rows_with_line:
        if not isinstance(row, dict):
            errors.append(f"{i} 行目: object ではありません")
            continue
        found: list[str] = []
        _floats(row, "", allowed, found)
        if found:
            errors.append(f"{i} 行目: 整数でない数があります（{', '.join(found[:5])}）")
        ident = row.get("id")
        if id_type == "int" and type(ident) is not int or id_type == "str" and type(ident) is not str:
            errors.append(f"{i} 行目: id {ident!r} の型が {id_type} ではありません")
            continue
        try:
            key = _id_key(ident, id_type)
        except UnicodeEncodeError:
            errors.append(f"{i} 行目: id に対になっていないサロゲートがあります")
            continue
        if previous is not None and key <= previous:
            errors.append(f"{i} 行目: id {ident!r} が id の順に並んでいないか、同じ id があります")
        previous = key
        rows.append(_round_coords(row) if allowed else row)
    if len(rows) > MAX_COUNT:
        errors.append(f"店が多すぎます（{len(rows)} 店。{MAX_COUNT} 店まで）")
    if errors:
        raise FormatError(errors)
    try:
        lines_out = [canonical_line(value) for value in [header, *rows]]
        payload = "".join(lines_out).encode("utf-8")
    except (ValueError, UnicodeEncodeError) as error:
        raise FormatError([f"決まった書き方にできません（{error}）"]) from None
    long_lines = [i for i, line in enumerate(lines_out, 1) if len(line.encode("utf-8")) - 1 > LINE_BYTES]
    if long_lines:
        errors.append(f"1 MiB を超える行があります（{long_lines[:5]} 行目）")
    if len(payload) > MAX_SIZE:
        errors.append(f"本体が 32 MiB を超えています（{len(payload)} バイト）")
    if errors:
        raise FormatError(errors)
    return Body(name=name, header=header, rows=rows, payload=payload)


def compress(payload: bytes) -> bytes:
    """v2 と同じ設定で xz にする。同じ入力からは同じバイト列になる。"""
    return lzma.compress(payload, format=lzma.FORMAT_XZ, check=XZ_CHECK, filters=XZ_FILTERS)


def load(xz_data: bytes, name: str, *, sha256: str | None = None, size: int | None = None) -> Body:
    """配った xz を解き、sha256・size を確かめて本体を組み直す（読む側と同じ手順。公開の後の読み直しに使う）。"""
    try:
        payload = lzma.decompress(xz_data, format=lzma.FORMAT_XZ)
    except lzma.LZMAError as error:
        raise FormatError([f"xz を解けません（{error}）"]) from None
    if size is not None and len(payload) != size:
        raise FormatError([f"size が合いません（{len(payload)} と {size}）"])
    if sha256 is not None and hashlib.sha256(payload).hexdigest() != sha256:
        raise FormatError(["sha256 が合いません"])
    body = rebuild(payload, name)
    if body.payload != payload:
        raise FormatError(["決まった書き方になっていません"])
    return body
