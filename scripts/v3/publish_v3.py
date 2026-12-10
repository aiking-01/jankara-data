#!/usr/bin/env python3
"""v3 の配信物を作る: dist/v3/manifest.json、dist/v3/f/<name>.<seq>.jsonl.xz（本体）と
dist/v3/f/<name>.<from>-<to>.d.xz（差分）（schema/v3/SPEC.md 2 章）。

入力は変換の出力 build/v3/<name>.jsonl（common・chains・jankara とチェーン）。v2（dist/manifest.json・dist/*.json.xz）には
一切触れない。

手順:
1. build/v3/<name>.jsonl を決まった書き方に組み直し（format.py）、lib.mjs の checkLines で確かめる。
   チェーンの day_precedence は、公開する common の chain/<name> の規則を渡す。
   - manifest から外す（端末から消える）のは 2 つだけ: build/v3 に無く、変換の失敗（convert.json の failed）にも無い名前
     （変換の一覧＝convert_v3.mjs の CONVERTERS から外した名前）と、店が 0 行の名前。
   - 検査に通らない名前は、前回の項目をそのまま残し（seq・sha256・checked_at・fresh も前回のまま）、::error:: で知らせる。
   - 次の名前も同じく前回の項目を残す（前回が無ければ載せない）。どちらも ::error:: で、前回の確認から何日たつかも書く。
     必須の common・chains・jankara でも同じ（P2。前回の項目を残してほかの名前は公開する）。
     - 変換が落ちた名前（build/v3/convert.json の failed にあり、本体が無い）。一時的な失敗で端末から消さない。
     - validate_data.py --stage v3 --repair が残すと決めた名前（build/v3/hold.json。行の数の急な減りなど、新しい本体を
       信用できない名前。v3 全体は止めない。SPEC 2.4 の P2）。本体が作れて形の検査に通った名前は、金額なしに崩れていても、
       conversion_error・unreadable の店が多くても、検査は残さず、ここでは新しい本体を公開する（前回の通常料金を出し続けない）。
   - 前回の項目を残すのは、前回の本体が f/ にあり、xz の大きさ・解いた大きさ・sha256 が前回の項目と合うときだけ（DELTA-02）。
     d のうち、差分のファイルが無いか、大きさ・1 行目（name・from・to・to_sha256）が合わないものは外す。
   - 必須の common・chains・jankara がそろわなければ（前回の項目でも埋められなければ）、manifest を書かずに失敗する。
2. 店ごとの確認日時から checked_at と fresh を決める（2.3）。fresh は本体の店の行の順に 1 文字ずつ: 店の確認日（日本時間）が
   checked_at の日より何日前かを 36 進の 1 文字（35 日以上は z）、確認日時の無い店は "-"。common・chains は ""。
   - source/seen.json で追うチェーン（ジャンカラを含む）は、seen の最終確認日時と元データの checked_at の新しい方
     （scripts/seen.py の last_seen。v2 の publish.py と同じ）。
   - seen の外: カラオケ館は source/ocr.json（scripts/web/ocr.js の convertKanShop と同じ読み方）、BanBan・ROUND1 は元データの checked_at。
   - 確認日時の分からない店と not_collected の店は "-"（読む側は確認日が無いとみなし、金額のある店は stale になる）。
   - chains は chains.json の updated_at、common は本体に書かれた日付（祝日の retrieved・規則の checked）の最も新しい日の 0 時（日本時間）。
3. rev = max(前の rev + 1, 公開の時刻)。本体の sha256 が前回と同じ名前は seq（と d）を変えず、違えば seq = rev にして f/ に書く。
   変わった名前は、その名前の前の版（dist/v3/history.json の、manifest が指したことのある seq の新しい 7 つ）それぞれから
   差分を作り、自分で当てて今の版になることを確かめ、xz が本体の xz の半分未満なら f/<name>.<from>-<rev>.d.xz に書いて
   項目の d に {"<from>": {"xz", "size"}} を載せる。前の版の本体は dist/v3/f/ に残したものを読む（git の履歴は読まない）。
   同じパスに違うバイト列（manifest を書く前に止まった公開の残り）があれば、そのパスは書き換えず、rev を 1 つ進めて作り直す
   （REV_RETRIES 回まで。超えたら何も書き換えずに失敗する）。f/ を書いてから manifest を書き、それから history.json を書く。
   files が前回とまったく同じなら manifest を書き直さない（新しい rev を出さない）。
4. 古い f/ を片付ける。今の manifest が指す本体と差分、history.json の版の本体（差分の基点）、manifest から外れて 24 時間以内のものは残す。
   外れた時刻は dist/v3/retired.json（{"f/<file>": 外れた UNIX 秒}）に残す。記録の無いファイルは、見つけた時刻から数える。
   時刻は前の manifest の rev より前にしない（実行機の時計が戻った回に、24 時間を待たずに消さない。IFAIL2-02）。

使い方: python scripts/v3/publish_v3.py [--root <jankara-data>] [--now <UNIX 秒>]
終了コード: 0 は manifest が正しい組を指している（検査に通らず前回のまま残した名前があっても 0。::error:: で知らせる）。
1 は manifest を書き換えていない（前回の manifest が指す組はそのまま。必須の名前がそろわない、前の manifest が読めない、
rev を進めても同じパスに違う中身、lib を動かせない、書いた f/ を読み直せない）。f/ に書いた新しいファイルは残りうるが、manifest から
指されないので、片付けが 24 時間後に消す（CI では push_data.sh が dist/v3 を前回に戻す）。manifest を書いた後の
history.json・retired.json の書き込みで止まった回も、manifest は正しい組を指している（次の回が前の manifest から作り直す）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
for _path in (HERE.parent, HERE):  # scripts/（seen.py）と scripts/v3/（format.py）
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import format as v3  # noqa: E402  scripts/v3/format.py
import seen as seen_state  # noqa: E402  scripts/seen.py

ROOT = HERE.parents[1]
LIB = HERE / "lib.mjs"
JST = timezone(timedelta(hours=9))
RETIRE_SECONDS = 24 * 3600
# 書くパスに違う中身が既にある（中断した公開の残り）とき、rev を 1 つずつ進めてやり直す回数の上限（C7-10）。
# 残りは中断 1 回につき 1 つの rev にしかできないので、これを超えるのは中断が続いた・外から書かれたときだけ（公開を止める）
REV_RETRIES = 50
RETIRED_FILE = "retired.json"
# build/v3 の、前回の項目を残す名前の記録（convert_v3.mjs と validate_data.py --stage v3 --repair が書く）
CONVERT_FILE = "convert.json"
HOLD_FILE = "hold.json"
# 端末が店の金額を古い（stale）とみなす日数（SPEC 6.1 の stale_days の初期値）。前回の項目を残すときの知らせに書く
STALE_DAYS = 14
FILE_RE = re.compile(r"^([a-z0-9_]{1,32})\.([1-9][0-9]{0,15})\.jsonl\.xz$")
DELTA_RE = re.compile(r"^([a-z0-9_]{1,32})\.([1-9][0-9]{0,15})-([1-9][0-9]{0,15})\.d\.xz$")
# 名前ごとに、manifest が指したことのある seq（新しい順に HISTORY_KEEP 個。今の seq を含む）。差分の基点と、残す本体を決める
HISTORY_FILE = "history.json"
DELTA_BASES = 7                   # 差分を作る前の版の数
HISTORY_KEEP = DELTA_BASES + 1

# カラオケ館の確認日時。scripts/web/ocr.js の convertKanShop の中の、verified_at を読む所（LEGACY_VERIFIED_AT・LEGACY_UNCHECKED）と同じ読み方で、定数も同じ
# （同じことを tests/test_v3_publish.py が ocr.js を読んで確かめる）
KAN_LEGACY_VERIFIED_AT = int(datetime(2026, 11, 25, 22, 10, tzinfo=timezone.utc).timestamp())
KAN_LEGACY_UNCHECKED = frozenset({"123", "167", "205", "24", "63", "84"})
KAN_IMAGE_RE = re.compile(r"/shop2price/image/(\d+)/")


def _time(value) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0


def kan_last_seen(item: dict) -> int:
    """画像が読んだもの（key）と同じだと最後に確かめた時刻。latest_key の無い古い店は 11-25 に確かめた扱い。"""
    seen = max(_time(item.get("verified_at")), _time(item.get("checked_at")))
    match = KAN_IMAGE_RE.search(str(item.get("url") or ""))
    if "latest_key" not in item and match and match.group(1) not in KAN_LEGACY_UNCHECKED:
        seen = max(seen, KAN_LEGACY_VERIFIED_AT)
    return seen


# seen の外のチェーン: 元データと、店の確認日時の読み方
OUTSIDE_SEEN = {
    "kan": ("source/ocr.json", kan_last_seen),
    "banban": ("source/banban_prices.json", seen_state.checked_at),
    "round1": ("source/round1_b30.json", seen_state.checked_at),
}

# lib.mjs の checkLines と validateManifest を 1 つの node で動かす
NODE_CHECK = """\
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const lib = await import(pathToFileURL(job.lib).href);
const out = { bodies: {}, manifest: null };
for (const item of job.bodies ?? []) {
  const text = readFileSync(item.file, 'utf8');
  out.bodies[item.name] = lib.checkLines(text, { name: item.name, precedence: item.precedence ?? undefined }).errors;
}
if (job.manifest) out.manifest = lib.validateManifest(job.manifest);
process.stdout.write(JSON.stringify(out));
"""


class PublishError(Exception):
    """公開を止める誤り（何も書き換えない）。"""


@dataclass
class Result:
    code: int = 0
    manifest: dict | None = None          # 公開した（か、変わらなかった）manifest
    written: bool = False                  # manifest を書き直したか
    errors: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    kept: list = field(default_factory=list)      # 検査に通らず前回の項目を残した名前
    dropped: list = field(default_factory=list)   # manifest から外した名前
    deleted: list = field(default_factory=list)   # 片付けで消した f/ のファイル


def file_path(name: str, seq: int) -> str:
    return f"f/{name}.{seq}.jsonl.xz"


def delta_path(name: str, base: int, seq: int) -> str:
    return f"f/{name}.{base}-{seq}.d.xz"


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_bytes(data)
    os.replace(temp, path)


def _json_bytes(value) -> bytes:
    return (json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def read_previous(path: Path) -> dict | None:
    """前の manifest。無ければ None。読めない・形が違うときは PublishError（rev を下げないため、推測で進めない）。"""
    if not path.exists():
        return None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise PublishError(f"{path}: 前の manifest を読めません（{error}）") from None
    if (not isinstance(doc, dict) or doc.get("format") != v3.FORMAT or not _is_int(doc.get("rev"))
            or doc["rev"] < 1 or not isinstance(doc.get("files"), dict)):
        raise PublishError(f"{path}: 前の manifest の形が違います")
    for name, entry in doc["files"].items():
        if (not isinstance(entry, dict) or not v3.NAME_RE.match(name) or not _is_int(entry.get("seq"))
                or not _is_int(entry.get("xz")) or not isinstance(entry.get("sha256"), str)
                or not isinstance(entry.get("d", {}), dict)
                or not all(isinstance(base, str) and base.isdigit() for base in entry.get("d", {}))):
            raise PublishError(f"{path}: 前の manifest の files.{name} の形が違います")
    return doc


def _records(path: Path) -> dict:
    """元データの店（id の文字列 → 記録）。ファイルが無ければ空。"""
    if not path.exists():
        return {}
    return seen_state.records(json.loads(path.read_text(encoding="utf-8")))


def shop_times(name: str, root: Path, state: dict) -> dict | None:
    """店の id（文字列）→ 最後に公式で確かめた UNIX 秒。出どころの決まっていない名前は None。"""
    if name in seen_state.TRACKED:
        source = seen_state.TRACKED[name]
        records = _records(root / source)
        keys = set(records) | set(state["files"].get(source, {}))
        return {key: seen_state.last_seen(state, source, key, records.get(key, {})) for key in keys}
    if name in OUTSIDE_SEEN:
        source, reader = OUTSIDE_SEEN[name]
        return {key: reader(item) for key, item in _records(root / source).items()}
    return None


def shop_freshness(body: v3.Body, times: dict) -> tuple[int, str, int]:
    """料金の本体の (checked_at, fresh, 確認日時の分からない金額のある店の数)。

    fresh は本体の店の行の順に 1 文字: 店の確認日（日本時間）が checked_at の日より何日前か（36 進、35 日以上は z）。
    取得していない店（not_collected）と確認日時の分からない店は "-"（読む側で確認日が無い＝金額のある店は stale）。
    """
    seen_by_row, undated = [], 0
    for row in body.rows:
        if row.get("status") == "unknown" and row.get("reason") == "not_collected":
            seen_by_row.append(0)  # 取得していない店に確認日時は無い
            continue
        seen = times.get(str(row["id"]), 0)
        seen_by_row.append(seen if seen > 0 else 0)
        if seen <= 0 and row.get("status") != "unknown":
            undated += 1
    checked_at = max(seen_by_row, default=0)
    if undated and checked_at == 0:
        raise PublishError("金額のある店の確認日時が 1 店も分かりません")
    latest = v3.jst_day(checked_at) if checked_at else None
    fresh = "".join(v3.fresh_char((latest - v3.jst_day(seen)).days if seen else None) for seen in seen_by_row)
    return checked_at, fresh, undated


def common_checked_at(body: v3.Body) -> int:
    """common の確認日時: 本体に書かれた日付（祝日の retrieved・規則の checked）の最も新しい日の 0 時（日本時間）。"""
    days = []
    for row in body.rows:
        if isinstance(row.get("retrieved"), str):
            days.append(row["retrieved"])
        for rule in (row.get("rules") or {}).values():
            if isinstance(rule, dict) and isinstance(rule.get("checked"), str):
                days.append(rule["checked"])
    if not days:
        raise PublishError("確かめた日付（retrieved・checked）が 1 つもありません")
    latest = max(date.fromisoformat(day) for day in days)
    return int(datetime(latest.year, latest.month, latest.day, tzinfo=JST).timestamp())


def chains_checked_at(root: Path) -> int:
    try:
        updated_at = json.loads((root / "chains.json").read_text(encoding="utf-8")).get("updated_at")
    except (OSError, ValueError, AttributeError) as error:
        raise PublishError(f"chains.json を読めません（{error}）") from None
    if not _time(updated_at):
        raise PublishError("chains.json に updated_at がありません")
    return updated_at


def precedences(common: v3.Body | None) -> dict:
    """チェーンの名前 → day_precedence の v（common の chain/<name>。unknown の名前は入れない＝lib の既定）。"""
    result = {}
    for row in common.rows if common else []:
        rule = (row.get("rules") or {}).get("day_precedence") if row.get("kind") == "chain" else None
        if isinstance(rule, dict) and isinstance(row.get("name"), str):
            result[row["name"]] = rule.get("v")
    return result


def run_lib(job: dict, *, node: str, lib: Path, work: Path) -> dict:
    """lib.mjs の検査を node で動かす。動かせなければ PublishError。"""
    script, job_file = work / "check.mjs", work / "job.json"
    script.write_text(NODE_CHECK, encoding="utf-8")
    job_file.write_text(json.dumps({**job, "lib": str(lib)}, ensure_ascii=False), encoding="utf-8")
    try:
        proc = subprocess.run([node, str(script), str(job_file)], capture_output=True, text=True,
                              encoding="utf-8", timeout=600)
    except (OSError, subprocess.SubprocessError) as error:
        raise PublishError(f"lib.mjs の検査を動かせません（{error}）") from None
    if proc.returncode != 0:
        raise PublishError(f"lib.mjs の検査を動かせません（{proc.stderr.strip()[-500:]}）")
    try:
        return json.loads(proc.stdout)
    except ValueError:
        raise PublishError(f"lib.mjs の検査の結果を読めません（{proc.stdout[:200]}）") from None


def check_bodies(bodies: dict, prec: dict, *, node: str, lib: Path, work: Path) -> dict:
    """名前 → lib の checkLines の誤り。決まった書き方に直したバイト列（配るもの）を確かめる。"""
    items = []
    for name, body in bodies.items():
        path = work / f"{name}.jsonl"
        path.write_bytes(body.payload)
        items.append({"file": str(path), "name": name, "precedence": prec.get(name)})
    if not items:
        return {}
    return run_lib({"bodies": items}, node=node, lib=lib, work=work)["bodies"]


def _read_names(path: Path, key: str | None) -> dict:
    """{名前: 理由の文}。ファイルが無ければ空。読めないときは PublishError（残すべき名前を落とさない）。"""
    if not path.exists():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        names = doc.get(key, {}) if key else doc
        if not isinstance(names, dict):
            raise ValueError("名前の表ではありません")
    except (OSError, ValueError, AttributeError) as error:
        raise PublishError(f"{path}: 前回の項目を残す名前を読めません（{error}）") from None
    return {str(name): str(reason) for name, reason in names.items()}


def held_names(build: Path) -> tuple[dict, dict]:
    """(変換が落ちた名前, validate が残すと決めた名前)。どちらも {名前: 理由}。"""
    return _read_names(build / CONVERT_FILE, "failed"), _read_names(build / HOLD_FILE, None)


def _kept_age(entry: dict, now: int) -> str:
    checked_at = entry.get("checked_at")
    if _is_int(checked_at) and 0 < checked_at <= now:
        return (f"。{(now - checked_at) // 86400} 日前に確かめた項目で、この間に出た告知・料金の変更は反映されていません"
                f"（fresh が進まないので、端末は確認から {STALE_DAYS} 日で古いと判定します）")
    return "。確認日時の分からない項目で、この間に出た告知・料金の変更は反映されていません"


def _previous_file_ok(out: Path, name: str, entry: dict) -> bool:
    """前の版の本体が前回の項目どおりか: xz の大きさ、解いた大きさ、sha256（DELTA-02。同じ大きさの別のバイト列を
    指し続けない。壊れていれば、同じ中身でも新しい seq で書き直し、残す項目としては使わない）。"""
    path = out / file_path(name, entry["seq"])
    try:
        if not path.is_file() or path.stat().st_size != entry["xz"]:
            return False
        payload = v3.decompress(path.read_bytes())
    except (OSError, v3.FormatError):
        return False
    size = entry.get("size")
    return (size is None or len(payload) == size) and hashlib.sha256(payload).hexdigest() == entry["sha256"]


def _previous_common(out: Path, entry: dict | None) -> v3.Body | None:
    if not entry or not _previous_file_ok(out, "common", entry):
        return None
    try:
        return v3.load((out / file_path("common", entry["seq"])).read_bytes(), "common",
                       sha256=entry["sha256"], size=entry.get("size"))
    except v3.FormatError:
        return None


def read_history(out: Path, previous_files: dict, result: Result) -> dict:
    """名前 → manifest が指したことのある seq（古い順、HISTORY_KEEP 個まで）。前の manifest の seq と d の基点も足す
    （history.json を書く前に止まった公開の分）。読めなければ前の manifest だけから作り、::warning:: で知らせる。"""
    path = out / HISTORY_FILE
    loaded: dict = {}
    if path.exists():
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(doc, dict) or not all(
                    isinstance(seqs, list) and all(_is_int(seq) and seq > 0 for seq in seqs) for seqs in doc.values()):
                raise ValueError("名前 → seq の配列ではありません")
            loaded = doc
        except (OSError, ValueError) as error:
            result.warnings.append(f"{HISTORY_FILE} を読めないので、前の manifest の seq と d から作り直します（{error}）")
    history = {}
    for name, entry in previous_files.items():
        seqs = set(loaded.get(name, [])) | {entry["seq"]} | {int(base) for base in entry.get("d", {})}
        history[name] = sorted(seq for seq in seqs if seq <= entry["seq"])[-HISTORY_KEEP:]
    return history


def next_history(history: dict, files: dict) -> dict:
    """公開した files を足した記録。manifest に無い名前は消す（端末から消えるので基点は要らない）。"""
    return {name: sorted(set(history.get(name, [])) | {entry["seq"]})[-HISTORY_KEEP:] for name, entry in files.items()}


def referenced(files: dict, history: dict) -> set:
    """片付けない f/ のパス: manifest が指す本体と差分、記録にある版の本体（差分の基点）。"""
    paths = set()
    for name, entry in files.items():
        paths.add(file_path(name, entry["seq"]))
        paths.update(delta_path(name, int(base), entry["seq"]) for base in entry.get("d", {}))
        paths.update(file_path(name, seq) for seq in history.get(name, []))
    return paths


def _write_history(out: Path, history: dict) -> None:
    data = _json_bytes(history)
    path = out / HISTORY_FILE
    if not path.exists() or path.read_bytes() != data:
        _atomic_write(path, data)


def _existing_deltas(out: Path, name: str, entry: dict) -> dict:
    """項目の d のうち、差分のファイルがあり、xz の大きさ・解いた大きさ・1 行目（name・from・to・to_sha256）が合うもの
    （DELTA-02。合わない差分は外す。端末は丸ごと取る）。"""
    kept = {}
    for base, info in entry.get("d", {}).items():
        path = out / delta_path(name, int(base), entry["seq"])
        if not (isinstance(info, dict) and _is_int(info.get("size")) and path.is_file()
                and path.stat().st_size == info.get("xz")):
            continue
        try:
            delta = v3.decompress(path.read_bytes(), limit=info["size"])
            meta = json.loads(delta.split(b"\n", 1)[0])
        except (OSError, v3.FormatError, ValueError):
            continue
        if (len(delta) == info["size"] and isinstance(meta, dict) and meta.get("name") == name
                and meta.get("from") == int(base) and meta.get("to") == entry["seq"]
                and meta.get("to_sha256") == entry["sha256"]):
            kept[base] = info
    return kept


def _with_deltas(entry: dict, deltas: dict) -> dict:
    fixed = {key: value for key, value in entry.items() if key != "d"}
    if deltas:
        fixed["d"] = deltas
    return fixed


def _differs(path: Path, data: bytes) -> bool:
    """path に data と違う中身が既にあるか。"""
    return path.exists() and path.read_bytes() != data


def make_deltas(out: Path, name: str, body: v3.Body, body_xz: int, seq: int, bases: list) -> tuple[dict, dict]:
    """前の版 bases から今の版（seq）への差分。(d, {パス: xz のバイト列})。

    前の版の本体が無い・読めない組、差分の xz が本体の xz の半分以上になる組は作らない（端末は本体を丸ごと取る）。
    作った差分は参照実装で当て、今の版の sha256 になることを確かめる。
    """
    d, writes = {}, {}
    for base in sorted(bases):
        path = out / file_path(name, base)
        if base >= seq or not path.is_file():
            continue
        try:
            old = v3.decompress(path.read_bytes())
            delta = v3.make_delta(old, body.payload, name=name, from_seq=base, to_seq=seq)
            v3.apply_delta(old, delta, name=name, from_seq=base, to_seq=seq, sha256=body.sha256, size=body.size)
        except (OSError, v3.FormatError):
            continue
        data = v3.compress(delta)
        if len(data) * 2 >= body_xz:
            continue
        d[str(base)] = {"size": len(delta), "xz": len(data)}
        writes[delta_path(name, base, seq)] = data
    return d, writes


def collect_garbage(out: Path, current: set, previous: set, now: int, result: Result, floor: int = 0) -> None:
    """current（referenced）に無い f/ の本体と差分を、外れてから 24 時間たったら消す。
    外れた時刻は floor（前の manifest の rev）より前にしない（時計が戻った回に早く消さない。IFAIL2-02）。"""
    stamp = max(now, floor)
    retired_path = out / RETIRED_FILE
    retired: dict = {}
    broken = False
    if retired_path.exists():
        try:
            loaded = json.loads(retired_path.read_text(encoding="utf-8"))
            retired = {path: when for path, when in loaded.items() if isinstance(path, str) and _is_int(when)}
            broken = len(retired) != len(loaded)
        except (OSError, ValueError, AttributeError):
            broken = True
            result.warnings.append(f"{RETIRED_FILE} を読めないので、manifest の外のファイルは今から 24 時間残します")
    before = dict(retired)
    for path in previous - current:
        retired.setdefault(path, stamp)
    for path in current:
        retired.pop(path, None)
    folder = out / "f"
    if folder.is_dir():
        for file in sorted(folder.iterdir()):
            rel = f"f/{file.name}"
            if file.name.endswith(".tmp") and file.is_file():
                file.unlink()  # 中断した書き込みの残り（公開は 1 つずつ動く）
                continue
            if not (FILE_RE.match(file.name) or DELTA_RE.match(file.name)) or rel in current:
                continue
            since = retired.setdefault(rel, stamp)  # 記録の無いファイル（中断した公開の残りなど）は今から数える
            if now - since >= RETIRE_SECONDS:
                file.unlink()
                retired.pop(rel)
                result.deleted.append(rel)
    retired = {path: when for path, when in retired.items() if (out / path).exists()}
    if retired != before or broken:
        _atomic_write(retired_path, _json_bytes(retired))


def publish(root: Path = ROOT, *, now: int | None = None, node: str = "node", lib: Path = LIB,
            out: Path | None = None) -> Result:
    """build/v3 から dist/v3 を作る。結果の code が 0 なら manifest は正しい組を指している。"""
    now = int(time.time()) if now is None else now
    out = out or root / "dist" / "v3"
    build = root / "build" / "v3"
    manifest_path = out / "manifest.json"
    result = Result()
    try:
        previous = read_previous(manifest_path)
        with tempfile.TemporaryDirectory(prefix="publish_v3_") as work:
            _publish(root, build, out, manifest_path, previous, now, node, lib, Path(work), result)
    except PublishError as error:
        result.errors.append(str(error))
        result.code = 1
    return result


def _publish(root, build, out, manifest_path, previous, now, node, lib, work, result) -> None:
    previous_files = previous["files"] if previous else {}
    history = read_history(out, previous_files, result)
    convert_failed, hold = held_names(build)
    names = []
    for path in sorted(build.glob("*.jsonl")) if build.is_dir() else []:
        if v3.NAME_RE.match(path.stem):
            names.append(path.stem)
        else:
            result.warnings.append(f"{path.name}: 名前が ^[a-z0-9_]{{1,32}}$ ではないので配りません")

    # 1. 組み直しと検査（validate が残すと決めた名前は、本体が通っても前回の項目を残す）
    bodies, failed, empty = {}, {}, set()
    for name in names:
        if name in hold:
            failed[name] = [hold[name]]
            continue
        try:
            body = v3.rebuild((build / f"{name}.jsonl").read_bytes(), name)
        except v3.FormatError as error:
            failed[name] = error.messages
            continue
        except OSError as error:
            failed[name] = [str(error)]
            continue
        if body.count == 0:
            empty.add(name)
        else:
            bodies[name] = body
    # common を先に確かめ、公開する common のチェーンの規則（day_precedence）でほかを確かめる
    if "common" in bodies:
        errors = check_bodies({"common": bodies["common"]}, {}, node=node, lib=lib, work=work).get("common", [])
        if errors:
            failed["common"] = errors
            del bodies["common"]
    common = bodies.get("common") or _previous_common(out, previous_files.get("common"))
    others = {name: body for name, body in bodies.items() if name != "common"}
    for name, errors in check_bodies(others, precedences(common), node=node, lib=lib, work=work).items():
        if errors:
            failed[name] = errors
            del bodies[name]

    # 2. 確認日時
    state = seen_state.load(root / "source" / "seen.json")
    times = {}
    for name, body in list(bodies.items()):
        try:
            if name == "common":
                times[name] = (common_checked_at(body), "")
            elif name == "chains":
                times[name] = (chains_checked_at(root), "")
            else:
                shops = shop_times(name, root, state)
                if shops is None:
                    raise PublishError("店の確認日時の出どころが決まっていません（publish_v3.py の OUTSIDE_SEEN に足します）")
                checked_at, fresh, undated = shop_freshness(body, shops)
                if undated:
                    result.warnings.append(f"{name}: 確認日時の分からない {undated} 店は、読む側で古い金額（stale）として扱われます")
                times[name] = (checked_at, fresh)
        except (PublishError, OSError, ValueError, TypeError, AttributeError, KeyError) as error:
            failed[name] = [f"確認日時を決められません（{error}）"]
            del bodies[name]

    # 3. manifest の項目
    files, changed = {}, {}
    for name in sorted(set(names) | set(previous_files) | set(convert_failed)):
        prev = previous_files.get(name)
        prev_ok = prev is not None and _previous_file_ok(out, name, prev)
        if name in bodies:
            body = bodies[name]
            checked_at, fresh = times[name]
            entry = {"schema": v3.SCHEMA, "sha256": body.sha256, "size": body.size, "count": body.count,
                     "checked_at": checked_at, "fresh": fresh}
            if prev_ok and prev["sha256"] == body.sha256:
                entry.update(seq=prev["seq"], xz=prev["xz"])
                entry = _with_deltas(entry, _existing_deltas(out, name, prev))
            else:
                data = v3.compress(body.payload)
                if len(data) > v3.MAX_XZ:
                    failed[name] = [f"xz が 8 MiB を超えています（{len(data)} バイト）"]
                else:
                    entry.update(seq=None, xz=len(data))
                    changed[name] = data
            if name not in failed:
                files[name] = entry
                continue
        if name not in names and name in convert_failed:
            failed[name] = [convert_failed[name]]
            result.errors.append(f"{name}: 変換に失敗しました（{convert_failed[name]}）")
        elif name in hold:
            result.errors.append(f"{name}: {hold[name]}（validate_data --stage v3 がこの名前だけ前回の項目を残すと決めました）")
        elif name in failed:
            shown = "\n  ".join(failed[name][:20])
            result.errors.append(f"{name}: 検査に通りません（{len(failed[name])} 件）\n  {shown}")
        if name in failed:
            if prev_ok:
                files[name] = _with_deltas(prev, _existing_deltas(out, name, prev))
                result.kept.append(name)
                result.errors.append(f"{name}: 前回の項目（seq {prev['seq']}）をそのまま残します{_kept_age(prev, now)}")
            elif prev is not None:
                result.errors.append(f"{name}: 前回のファイルも無いので manifest に載せません")
                result.dropped.append(name)
        elif name in empty:
            result.warnings.append(f"{name}: 配る店がないので manifest に載せません")
            if prev is not None:
                result.dropped.append(name)
        elif name not in names:
            result.warnings.append(f"{name}: build/v3 に無いので manifest から外します（端末から消えます）")
            result.dropped.append(name)
    missing = [name for name in v3.REQUIRED_NAMES if name not in files]
    if missing:
        raise PublishError(f"必須の {', '.join(missing)} を配れないので、公開しません")

    # 4. 変わっていなければ manifest を書き直さない
    previous_paths = referenced(previous_files, history)
    if previous and not changed and files == previous_files and previous.get("requires") == []:
        result.manifest = previous
        new_history = next_history(history, files)
        _write_history(out, new_history)
        collect_garbage(out, referenced(files, new_history), previous_paths, now, result, previous["rev"])
        return
    # 書くパス（f/<name>.<rev>.jsonl.xz と f/<name>.<from>-<rev>.d.xz）に違う中身が既にあれば、それは前の manifest より新しい
    # rev の、manifest を書く前に止まった公開の残り（前の manifest・history の seq は前の rev 以下なので、指されていない）。
    # 同じパスは書き換えず、rev を 1 つ進めて作り直す（時計が前の rev より遅れている間は rev が前の rev + 1 に決まり、
    # 中断の後に本体が変わると、時計が追いつくまで同じパスにぶつかり続けるため。C7-10）。同じ中身ならそのまま使う
    rev = max((previous["rev"] if previous else 0) + 1, now)
    planned = {name: files[name] for name in changed}
    clashes = []
    for _ in range(REV_RETRIES + 1):
        writes, delta_writes = {}, {}
        clash = next((out / file_path(name, rev) for name, data in changed.items()
                      if _differs(out / file_path(name, rev), data)), None)
        if clash is None:
            for name, data in changed.items():
                bases = [seq for seq in history.get(name, []) if seq < rev][-DELTA_BASES:]
                deltas, found = make_deltas(out, name, bodies[name], len(data), rev, bases)
                files[name] = _with_deltas({**planned[name], "seq": rev}, deltas)
                for rel, delta in sorted(found.items()):
                    delta_writes[out / rel] = (name, delta)
                writes[out / file_path(name, rev)] = (name, data)
            clash = next((path for path, (_, data) in delta_writes.items() if _differs(path, data)), None)
        if clash is None:
            break
        clashes.append(f"f/{clash.name}")
        rev += 1
    else:
        raise PublishError(f"{clashes[-1]} に違う中身が既にあります（同じパスは書き換えません。rev を {REV_RETRIES} 回進めても"
                           f"空いたパスがありません: {', '.join(clashes[:3])} ほか）")
    if clashes:
        result.warnings.append(f"{', '.join(clashes[:3])}{' ほか' if len(clashes) > 3 else ''} に違う中身が既にありました"
                               f"（manifest を書く前に止まった公開の残り）。書き換えずに rev を {rev} まで進めて公開します")
    manifest = {"format": v3.FORMAT, "rev": rev, "published_at": now, "requires": [], "files": files}
    errors = run_lib({"manifest": manifest}, node=node, lib=lib, work=work)["manifest"]
    if errors:
        raise PublishError("manifest が lib の validateManifest に通りません: " + " / ".join(errors[:20]))

    # 5. f/ の本体と差分を書いて読み直し、それから manifest、最後に記録を書く
    for path, (name, data) in writes.items():
        if not path.exists():
            _atomic_write(path, data)
        entry = files[name]
        try:
            v3.load(path.read_bytes(), name, sha256=entry["sha256"], size=entry["size"])
        except v3.FormatError as error:
            raise PublishError(f"{path.name}: 書いたファイルを読み直せません（{error}）") from None
    for path, (name, data) in delta_writes.items():
        if not path.exists():
            _atomic_write(path, data)
        entry = files[name]
        base = int(DELTA_RE.match(path.name).group(2))
        try:
            delta = v3.decompress(path.read_bytes())
            old = v3.decompress((out / file_path(name, base)).read_bytes())
            v3.apply_delta(old, delta, name=name, from_seq=base, to_seq=entry["seq"], sha256=entry["sha256"],
                           size=entry["size"])
        except (OSError, v3.FormatError) as error:
            raise PublishError(f"{path.name}: 書いた差分を当てても今の版になりません（{error}）") from None
    _atomic_write(manifest_path, _json_bytes(manifest))
    result.manifest, result.written = manifest, True
    new_history = next_history(history, files)
    _write_history(out, new_history)
    collect_garbage(out, referenced(files, new_history), previous_paths, now, result,
                    previous["rev"] if previous else 0)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="v3 の配信物（dist/v3）を作る")
    parser.add_argument("--root", type=Path, default=ROOT, help="jankara-data の場所")
    parser.add_argument("--now", type=int, default=None, help="公開の時刻（UNIX 秒。試験用）")
    args = parser.parse_args(argv)
    result = publish(args.root, now=args.now)
    # GitHub Actions の注記は 1 行。% と改行を書き換える
    def annotate(level: str, message: str) -> None:
        text = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
        print(f"::{level}::v3 {text}", flush=True)

    for message in result.warnings:
        annotate("warning", message)
    for message in result.errors:
        annotate("error", message)
    if result.code == 0 and result.manifest:
        files = result.manifest["files"]
        state = "書き直しました" if result.written else "変わっていないので書き直しません"
        print(f"v3: rev {result.manifest['rev']}、{len(files)} 本（{', '.join(sorted(files))}）。manifest を{state}", flush=True)
        deltas = sum(len(entry.get("d", {})) for entry in files.values())
        print(f"v3: 差分 {deltas} 本（{', '.join(sorted(name for name, entry in files.items() if entry.get('d')))}）", flush=True)
        for rel in result.deleted:
            print(f"v3: 古い {rel} を消しました", flush=True)
    return result.code


if __name__ == "__main__":
    sys.exit(main())
