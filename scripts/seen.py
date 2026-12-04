#!/usr/bin/env python3
"""店ごとに、最後に公式の料金表を確かめた日時を source/seen.json に残す。

取得スクリプトは確かめた店の checked_at を進めるが、料金が変わらなければ select_changes.py が
元データを前回のものに戻すので、コミットされた checked_at からは「最近確かめたか」が分からない
（ジャンカラは、進めた確認日時で期間タブに表を置ける店があり、公式の表が切り替わった証拠があれば戻さない。
select_changes.py の tabs_moved）。
そこで select_changes.py の前にこのスクリプトで日時だけを別の小さなファイルに移す。
publish.py は、長く確かめられていない店の金額を配らない（人の確認なしに古い金額を引っ込める）。

tried には、取りに行ったのに確かめられなかった店（通信の失敗など）を {最後に試した日時, 続けて失敗した回数} で残す。
crawl_plan.py は、失敗が続く店を毎回は取りに行かない（公式サイトへの無駄なリクエストを減らす）。
lists には、店の一覧を最後に取り直せた日時を残す（週 1 回の取り直しを、曜日ではなく経過日数で決める）。
lists の chains_accepted は、取り直した一覧が検査を通った（前回に戻されなかった）日時、chains_rejected は検査が
前回に戻した取り直しの日時（どちらも validate_data.py が書く）。
検査が一覧を前回に戻しても lists.chains は進めたままにする（戻すと翌日また一覧を取り直し、公式サイトへの取得が増える）。
戻されたことは、chains_accepted が古くなることで monitor_freshness.py が知らせる。
検査で外して隔離した店（source/quarantine.json）は、元データに無くても日時を残す（毎回「新しい店」として取り直さない）。
隔離の状態（数・いちばん古い隔離・7 日を超えた店）も、ここで数える（validate_data.py の 1 行と monitor_freshness.py の出力）。

使い方:
  python scripts/seen.py mark                 確かめた日時を移し、失敗の記録を更新する
  python scripts/seen.py list-due chains 6    店の一覧を最後に取り直してから 6 日以上なら 0 で終わる
  python scripts/seen.py list-done chains     店の一覧を取り直せた日時を残す
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SEEN_FILE = ROOT / "source" / "seen.json"
SCHEMA_VERSION = 1
QUARANTINE_FILE = "source/quarantine.json"
# 店の一覧を取り直して、検査を通った日時（lists の名前）
LIST_ACCEPTED = "chains_accepted"
# 取り直したが検査が前回に戻した回の lists.chains（その取り直しを後で受け入れたことにしない）
LIST_REJECTED = "chains_rejected"
# 配信名と元データ。カラオケ館（OCR）、BanBan と ROUND1（目視の承認）は巡回の仕組みが別なので含めない
TRACKED = {
    "jankara": "source/prices.json",
    "bigecho": "source/chain_prices.json",
    "maneki": "source/maneki_prices.json",
    "megabig": "source/megabig_prices.json",
    "joysound": "source/joysound_prices.json",
    "cotedazur": "source/cotedazur_prices.json",
    "joyjoy": "source/joyjoy_prices.json",
    "utahiro": "source/utahiro_prices.json",
}


def records(doc: dict) -> dict:
    shops = doc.get("shops")
    if isinstance(shops, dict):
        return {str(key): item for key, item in shops.items() if isinstance(item, dict)}
    return {str(item["id"]): item for item in shops or [] if isinstance(item, dict) and "id" in item}


def checked_at(item: dict) -> int:
    value = item.get("checked_at")
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0


def _ints(block) -> dict:
    return {str(k): v for k, v in block.items() if isinstance(v, int) and not isinstance(v, bool)}         if isinstance(block, dict) else {}


def load(path: Path | None = None) -> dict:
    path = path or SEEN_FILE
    empty = {"schema_version": SCHEMA_VERSION, "files": {}, "tried": {}, "lists": {}}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return empty
    if not isinstance(doc, dict) or not isinstance(doc.get("files"), dict):
        return empty
    tried = {}
    for name, block in (doc.get("tried") or {}).items():
        if isinstance(block, dict):
            tried[name] = {str(k): [int(v[0]), int(v[1])] for k, v in block.items()
                           if isinstance(v, list) and len(v) == 2 and all(isinstance(x, int) for x in v)}
    return {"schema_version": SCHEMA_VERSION,
            "files": {name: _ints(block) for name, block in doc["files"].items() if isinstance(block, dict)},
            "tried": tried, "lists": _ints(doc.get("lists"))}


def save(state: dict, path: Path | None = None) -> None:
    path = path or SEEN_FILE
    payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"
    temp = path.with_suffix(".json.tmp")
    temp.write_text(payload, encoding="utf-8", newline="")
    os.replace(temp, path)


def block_for(doc: dict, previous: dict) -> dict:
    """元データの店ごとに、前回までの日時と今の checked_at の新しい方を残す。閉店した店は消える。"""
    return {key: max(previous.get(key, 0), checked_at(item)) for key, item in records(doc).items()}


def quarantined(root: Path = ROOT) -> dict[str, set]:
    """validate_data.py の修復が元データから外して隔離した店（元データのパス → ID）。読めなければ空。"""
    try:
        sources = json.loads((root / QUARANTINE_FILE).read_text(encoding="utf-8")).get("sources")
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(sources, dict):
        return {}
    return {f"source/{name}.json": set(block) for name, block in sources.items() if isinstance(block, dict)}


# 隔離してこの日数を超えた店を「7 日を超えた店」として知らせる（monitor_freshness.py の出力 quarantine_overdue）
QUARANTINE_ALERT_DAYS = 7
_DAY = 86400
_JST = timezone(timedelta(hours=9))


def week_start(now: int) -> int:
    """now を含む週の初め（月曜 0 時、日本時間）の epoch 秒"""
    days = (now + 9 * 3600) // _DAY  # 日本時間の日の番号。1970-01-01 は木曜
    return (days - (days + 3) % 7) * _DAY - 9 * 3600


def quarantine_start(record, since, now: int) -> int:
    """隔離の起点。隔離した日時（quarantine.json の since）。since の無い古い隔離（since を足す前のもの）は、最後に検査を
    通った記録の確認日時（実際に隔離した日より前になる）"""
    if type(since) is int and since > 0:
        return since
    checked = record.get("checked_at") if isinstance(record, dict) else None
    return checked if type(checked) is int and 0 < checked <= now else now


def quarantine_overview(sources: dict, since: dict, now: int) -> dict:
    """隔離の状態。sources・since は quarantine.json の同じ名前の欄（元データの名前 → ID → 記録・epoch 秒）。

    7 日を超えた店（overdue）は、今ではなく週の初め（月曜 0 時、日本時間）の時点で数える。起点が店ごとにずれていると、
    今で数えた組は毎日 1 店ずつ変わり、組が変わるたびの知らせが毎日になる（IREPLAY-01）。週の初めで数えると、組が増えるのは
    週に 1 回まで（減るのは、受け入れた・配られた・閉店した店が外れたとき）。知らせが最大 7 日遅れるが、隔離した店は
    前回の金額も配っていない（誤った金額は出ない）ので、知らせの数を抑える方を選んだ。
    key は 7 日を超えた店の組を表す短い文字列（組が同じなら同じ。無ければ空）。"""
    held = []
    for source, block in sorted(sources.items()):
        if not isinstance(block, dict):
            continue
        starts = since.get(source) if isinstance(since, dict) and isinstance(since.get(source), dict) else {}
        for key in sorted(block):
            held.append((source, key, quarantine_start(block[key], starts.get(key), now)))
    limit = week_start(now) - QUARANTINE_ALERT_DAYS * _DAY
    overdue = sorted(f"{source}/{key}" for source, key, start in held if start <= limit)
    counts: dict[str, int] = {}
    for source, _, _ in held:
        counts[source] = counts.get(source, 0) + 1
    return {"count": len(held), "counts": counts,
            "oldest": min(held, key=lambda item: (item[2], item[0], item[1])) if held else None,
            "overdue": overdue,
            "key": hashlib.sha256("\n".join(overdue).encode("utf-8")).hexdigest()[:12] if overdue else ""}


def jst_day(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, _JST).date().isoformat()


def quarantine_summary(overview: dict) -> str:
    """隔離の数・いちばん古い隔離の起点・7 日を超えた店の数の 1 行"""
    if not overview["count"]:
        return "隔離（検査で外して配っていない店）: 0 店"
    counts = "・".join(f"{source} {count} 店" for source, count in sorted(overview["counts"].items()))
    source, key, start = overview["oldest"]
    return (f"隔離（検査で外して配っていない店）: {counts}。いちばん古い隔離の起点は {jst_day(start)}（{source}/{key}）。"
            f"{QUARANTINE_ALERT_DAYS} 日を超えた店: {len(overview['overdue'])} 店（週の初め＝月曜 0 時（日本時間）の時点）")


def quarantine_note(overview: dict) -> str:
    """知らせの 1 行（改行を含まない）。7 日を超えた店が無ければ quarantine_summary と同じ"""
    overdue = overview["overdue"]
    if not overdue:
        return quarantine_summary(overview)
    shown = ", ".join(overdue[:10]) + (f" ほか {len(overdue) - 10} 店" if len(overdue) > 10 else "")
    return (f"隔離して {QUARANTINE_ALERT_DAYS} 日を超えた店が {len(overdue)} 店あります（{shown}）。取り直すたびに同じ異常で"
            "外され、配られないままです。公式の表を確かめ、正しい変更なら README の「隔離した店」の手順で受け入れてください。"
            + quarantine_summary(overview))


def mark(root: Path = ROOT, path: Path | None = None) -> dict:
    state = load(path)
    held = quarantined(root)
    for source in TRACKED.values():
        file = root / source
        if not file.exists():
            continue
        doc = json.loads(file.read_text(encoding="utf-8"))
        previous = state["files"].get(source, {})
        state["files"][source] = block = block_for(doc, previous)
        # 隔離した店は元データに無いが、最後に取りに行った日時を残して 3 日に 1 回の周期で取る（AUTO-02）
        for key in held.get(source, ()):
            if key not in block and key in previous:
                block[key] = previous[key]
        # 試した後に確かめられた店は失敗の記録を消す。確かめられなかった店は失敗の回数を 1 つ増やす
        tried = state["tried"].get(source, {})
        for key, (attempt, failures) in list(tried.items()):
            if key not in block or block[key] >= attempt:
                tried.pop(key)
            elif failures < 0:
                tried[key] = [attempt, -failures]  # 試しただけで、まだ結果を数えていない
        if tried:
            state["tried"][source] = tried
        else:
            state["tried"].pop(source, None)
    save(state, path)
    return state


def attempted(state: dict, source: str, keys, now: int) -> None:
    """crawl_plan.py が今回取りに行く店を記録する。結果は mark が数える（失敗なら回数を 1 増やす）"""
    block = state.setdefault("tried", {}).setdefault(source, {})
    for key in keys:
        failures = block.get(str(key), [0, 0])[1]
        block[str(key)] = [now, -(failures + 1)]  # 負の値は「数える前」


def last_seen(state: dict, source: str, key: str, item: dict) -> int:
    return max(state["files"].get(source, {}).get(key, 0), checked_at(item))


def main() -> int:
    args = sys.argv[1:]
    if args[:1] == ["list-due"] and len(args) == 3:
        last = load()["lists"].get(args[1], 0)
        return 0 if time.time() - last >= float(args[2]) * 86400 else 1
    if args[:1] == ["list-done"] and len(args) == 2:
        state = load()
        state["lists"][args[1]] = int(time.time())
        save(state)
        return 0
    if args != ["mark"]:
        print(__doc__, file=sys.stderr)
        return 2
    state = mark()
    for source, block in state["files"].items():
        print(f"seen: {source} {len(block)} 店", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
