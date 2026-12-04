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
from datetime import date, datetime, timedelta, timezone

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
    """1 行を読む。深すぎる入れ子（json の再帰の上限）も、読めない JSON として ValueError にする（C7-01。呼ぶ側が FormatError にする）。"""
    try:
        return json.loads(line, parse_constant=_no_constant, object_pairs_hook=_unique_object)
    except RecursionError:
        raise ValueError("入れ子が深すぎます") from None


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
        try:
            _floats(row, "", allowed, found)
        except RecursionError:
            errors.append(f"{i} 行目: 入れ子が深すぎます")
            continue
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
    except (ValueError, UnicodeEncodeError, RecursionError) as error:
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


def decompress(xz_data: bytes, *, limit: int = MAX_SIZE) -> bytes:
    """xz を解く。解けない・limit バイトを超える・後ろに余分なバイトがあるときは FormatError。"""
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
    try:
        payload = decoder.decompress(xz_data, max_length=limit + 1)
    except lzma.LZMAError as error:
        raise FormatError([f"xz を解けません（{error}）"]) from None
    if len(payload) > limit:
        raise FormatError([f"展開後が {limit} バイトを超えています"])
    if not decoder.eof or decoder.unused_data:
        raise FormatError(["xz を解けません（途中で切れているか、後ろに余分なバイトがあります）"])
    return payload


# ---- 店ごとの確認日（manifest の fresh。SPEC 2.3） ----

JST = timezone(timedelta(hours=9))
FRESH_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz"
FRESH_MAX = len(FRESH_DIGITS) - 1   # 35 日以上は z
FRESH_NONE = "-"                    # 確認日時の無い店
FRESH_RE = re.compile(r"^[0-9a-z-]*$")


def jst_day(seconds: int) -> date:
    """UNIX 秒の日本時間の日付。"""
    return datetime.fromtimestamp(seconds, JST).date()


def fresh_char(days: int | None) -> str:
    """checked_at の日から何日前か → 36 進の 1 文字（35 日以上は z）。None（確認日時が無い）は "-"。"""
    if days is None:
        return FRESH_NONE
    if not isinstance(days, int) or isinstance(days, bool) or days < 0:
        raise ValueError(f"日数 {days!r} は 0 以上の整数です")
    return FRESH_DIGITS[min(days, FRESH_MAX)]


def fresh_days(fresh: str) -> list:
    """fresh の文字列 → 行ごとの日数（"-" は None）。知らない文字は ValueError。"""
    if not isinstance(fresh, str) or not FRESH_RE.match(fresh):
        raise ValueError(f"fresh {fresh!r} は 0-9・a-z・- だけです")
    return [None if char == FRESH_NONE else FRESH_DIGITS.index(char) for char in fresh]


# ---- 差分（SPEC 2.6。f/<name>.<from>-<to>.d.xz を解いた JSON Lines） ----

DELTA_VERSION = 1
DELTA_KEYS = frozenset({"jkd", "name", "from", "to", "from_sha256", "to_sha256", "header", "remove"})


def _id_ok(ident, id_type: str | None) -> bool:
    if id_type is None:
        return type(ident) in (int, str)
    return type(ident) is int if id_type == "int" else type(ident) is str if id_type == "str" else False


def _line_id(line: bytes, number: int, id_type: str | None):
    try:
        value = _parse_line(line.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise FormatError([f"{number} 行目: JSON として読めません（{error}）"]) from None
    if not isinstance(value, dict) or "id" not in value:
        raise FormatError([f"{number} 行目: id のある object ではありません"])
    ident = value["id"]
    if not _id_ok(ident, id_type):
        raise FormatError([f"{number} 行目: id {ident!r} の型が {id_type} ではありません"])
    return ident


def _split_body(payload: bytes) -> tuple[bytes, dict]:
    """決まった書き方の本体 → (見出しの行, {id: 行のバイト列})。行は改行を含み、並びは本体の順。"""
    if not payload.endswith(b"\n"):
        raise FormatError(["本体の最後が改行ではありません"])
    lines = payload[:-1].split(b"\n")
    rows: dict = {}
    for i, line in enumerate(lines[1:], 2):
        ident = _line_id(line, i, None)
        if ident in rows:
            raise FormatError([f"{i} 行目: 同じ id {ident!r} があります"])
        rows[ident] = line + b"\n"
    return lines[0] + b"\n", rows


def _sort_key(ident, id_type: str):
    try:
        return _id_key(ident, id_type)
    except UnicodeEncodeError:
        raise FormatError([f"id {ident!r} に対になっていないサロゲートがあります"]) from None


def make_delta(old: bytes, new: bytes, *, name: str, from_seq: int, to_seq: int) -> bytes:
    """前の版の本体 old から今の版 new への差分（展開後のバイト列）。どちらも決まった書き方の本体。

    1 行目 {"jkd":1,"name","from","to","from_sha256","to_sha256","header":今の版の見出し,"remove":[消す id]}
    （remove は前の版の行の順）、2 行目から、前の版と違う・前の版に無い店の行を、今の版のバイト列のまま id の順に並べる。
    """
    _, old_rows = _split_body(old)
    header_line, new_rows = _split_body(new)
    header = _parse_line(header_line[:-1].decode("utf-8"))
    meta = {"jkd": DELTA_VERSION, "name": name, "from": from_seq, "to": to_seq,
            "from_sha256": hashlib.sha256(old).hexdigest(), "to_sha256": hashlib.sha256(new).hexdigest(),
            "header": header, "remove": [ident for ident in old_rows if ident not in new_rows]}
    upserts = [line for ident, line in new_rows.items() if old_rows.get(ident) != line]
    return canonical_line(meta).encode("utf-8") + b"".join(upserts)


def apply_delta(old: bytes, delta: bytes, *, name: str, from_seq: int, to_seq: int, sha256: str, size: int) -> bytes:
    """端末と同じ手順の参照実装: 手元の版 old に差分（展開後）を当て、id の順に並べ直し、新しい見出しを付けた本体を返す。

    from_seq は手元の版の seq、to_seq・sha256・size は manifest の今の版の値。どこかが合わなければ FormatError
    （端末は本体を丸ごと取る）。
    """
    if not delta.endswith(b"\n"):
        raise FormatError(["差分の最後が改行ではありません"])
    lines = delta[:-1].split(b"\n")
    try:
        meta = _parse_line(lines[0].decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise FormatError([f"差分の 1 行目を読めません（{error}）"]) from None
    if not isinstance(meta, dict) or set(meta) != DELTA_KEYS:
        raise FormatError([f"差分の 1 行目の欄は {sorted(DELTA_KEYS)} です"])
    expected = {"jkd": DELTA_VERSION, "name": name, "from": from_seq, "to": to_seq,
                "from_sha256": hashlib.sha256(old).hexdigest(), "to_sha256": sha256}
    for key, value in expected.items():
        if type(meta[key]) is not type(value) or meta[key] != value:
            raise FormatError([f"差分の {key} が合いません（{meta[key]!r} と {value!r}）"])
    header, remove = meta["header"], meta["remove"]
    if not isinstance(header, dict) or not isinstance(remove, list):
        raise FormatError(["差分の header は object、remove は配列です"])
    id_type = header.get("id_type")
    if id_type not in ("int", "str"):
        raise FormatError([f"見出しの id_type {id_type!r} が分かりません"])
    _, rows = _split_body(old)
    for ident in remove:
        if not _id_ok(ident, None) or ident not in rows:
            raise FormatError([f"消す id {ident!r} が手元の版にありません（同じ id を 2 回消すときも）"])
        del rows[ident]
    removed, upserted = set(remove), set()
    for i, line in enumerate(lines[1:], 2):
        ident = _line_id(line, i, id_type)
        if ident in upserted or ident in removed:
            raise FormatError([f"差分の {i} 行目: id {ident!r} が remove か前の行と重なっています"])
        upserted.add(ident)
        rows[ident] = line + b"\n"
    if not all(_id_ok(ident, id_type) for ident in rows):
        raise FormatError(["当てた後の行に、見出しの id_type と違う型の id があります"])
    ordered = sorted(rows, key=lambda ident: _sort_key(ident, id_type))
    try:
        header_line = canonical_line(header).encode("utf-8")
    except (ValueError, UnicodeEncodeError, RecursionError) as error:
        raise FormatError([f"差分の header を決まった書き方にできません（{error}）"]) from None
    payload = header_line + b"".join(rows[ident] for ident in ordered)
    if len(payload) != size or hashlib.sha256(payload).hexdigest() != sha256:
        raise FormatError(["差分を当てた結果が manifest の size・sha256 と合いません"])
    return payload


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
