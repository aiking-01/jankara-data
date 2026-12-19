#!/usr/bin/env python3
"""並列のジョブが読んだ結果と、plan.py が確かめたカラオケ館の画像を source/ocr.json にまとめる。

使い方: python ocr/merge.py [--checks <kan_checks.json>] <結果ファイル>...
読めなかった店は前回の結果を残す。金額への変換は scripts/convert.mjs が行う。
カラオケ館は、最後に取れた画像の sha256 を latest_key に、それが読んだ画像（key）と同じだと確かめた時刻を
verified_at に書く。変換は、画像が変わったのにまだ読めていない店（latest_key が key と違う）と、
verified_at が古い店を配らない。読み取りの結果がない回（変わった画像がない回）も、この記録は積む。
あわせて、plan.py が公式の店ページから読んだ 30 分料金などのタブの画像の番号を、店の page に移す
（checked_at＝確かめた時刻、tabs＝タブの画像の番号（2〜8 個）。読めなかった店は tabs の代わりに error）。変換は、タブが 3 つで、
30 分料金のタブ（tabs[0]）の画像が読み取った画像（番号 0）だと確かめられた店だけ配る。読み取りの結果で店を置き換えても、page は残す。
page は、新しい記録の checked_at が今の記録以上のときだけ移す（古い実行のやり直しで新しい記録を戻さない）。
公式サイトに止められた記録（scripts/site_stop.py）は、ocr.json の最上位の `stopped` に置く。plan.py が止められたときだけ、
kan_checks.json の最上位の鍵 "stopped" に新しい記録を入れる（店の鍵は "kan-…" なのでぶつからない。load_checks は key も page も無い
"stopped" を店として読まない）。merge は、その記録の形が合い、今の ocr.json の記録より at が新しいときだけ移す（古い実行のやり直しで
新しい記録を戻さない）。そうでなければ今の記録を残す（recent・回数のため。待っているあいだの回も残す）。どちらも無ければ `stopped` の欄は
書かない（欄の順は site_stop.place のとおり、stopped が shops の前）。ocr.json を書くのは、この merge.py だけ（refresh の update.py は読むだけ）。
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import site_stop  # noqa: E402

OCR_FILE = ROOT / "source" / "ocr.json"
SCHEMA_VERSION = 1
# plan.py が書く今の画像の印。sha256 か、画像がないときの印
LATEST_KEY = re.compile(r"^(?:[0-9a-f]{64}|missing|not-image)$")


def _positive_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def valid_page(page) -> bool:
    """店ページの記録の形。checked_at と、tabs（2〜8 個の画像の番号。3 個でない店は変換の側で配らない）か
    error（読めなかった理由）のどちらか 1 つ"""
    if not isinstance(page, dict) or set(page) not in ({"checked_at", "tabs"}, {"checked_at", "error"}):
        return False
    if not _positive_int(page["checked_at"]):
        return False
    if "tabs" in page:
        tabs = page["tabs"]
        return (isinstance(tabs, list) and 2 <= len(tabs) <= 8
                and all(isinstance(tab, int) and not isinstance(tab, bool) and tab >= 0 for tab in tabs))
    return isinstance(page["error"], str) and 0 < len(page["error"]) <= 200


def load_checks(path: Path) -> dict:
    """plan.py の kan_checks.json を読む。形の違う記録は使わない（前回の記録が残る）。
    画像の記録（key・at）と店ページの記録（page）は、それぞれ形が合うものだけ使う"""
    if not path.exists():
        print(f"::warning::{path} がないので、画像を確かめた記録は進めません", flush=True)
        return {}
    checks = {}
    for key, check in json.loads(path.read_text(encoding="utf-8")).items():
        if not isinstance(check, dict):
            continue
        kept = {}
        if (isinstance(check.get("key"), str) and LATEST_KEY.match(check["key"]) and _positive_int(check.get("at"))):
            kept.update(key=check["key"], at=check["at"])
        if valid_page(check.get("page")):
            kept["page"] = check["page"]
        if kept:
            checks[key] = kept
    return checks


def load_stopped(path: Path) -> dict | None:
    """plan.py の kan_checks.json の最上位の "stopped"（止められた記録）。無い・形が違うときは None"""
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return site_stop.read(document.get("stopped")) if isinstance(document, dict) else None


def newer_stopped(current: dict | None, found: dict | None, now: int | None = None) -> dict | None:
    """ocr.json に残す止められた記録。checks の記録のほうが新しい（at が大きい）ときだけ置き換え、そうでなければ今の記録を残す。
    at が今より SLACK を超えて先の記録（時計の狂い・壊れた値）は、どちらも無いものとして扱う（site_stop.check と同じ。残すと、
    本当に止められた新しい記録を捨て、その時刻が来てから根拠の無い待ちに入る）"""
    now = int(time.time()) if now is None else now
    current, found = ((record if record and record["at"] <= now + site_stop.SLACK else None) for record in (current, found))
    if found and (current is None or found["at"] > current["at"]):
        return found
    return current


def apply_checks(shops: dict, checks: dict) -> tuple[int, int]:
    """確かめた画像の印と店ページの記録を店に移す。読んだ画像と同じなら verified_at を進める。
    移した画像の印の数と、移した店ページの記録の数を返す。
    店ページの記録は、今の記録より確かめた時刻が古くないときだけ移す（古い実行のやり直しで、新しい記録を戻さない）"""
    images = pages = 0
    for key, check in checks.items():
        shop = shops.get(key)
        if not shop or shop.get("chain") != "カラオケ館":
            continue  # 読めた結果がまだない店は、変換の対象にならない
        if "page" in check:
            current = shop.get("page")
            current_at = current.get("checked_at") if isinstance(current, dict) else None
            if not (valid_page(current) and isinstance(current_at, int)) or check["page"]["checked_at"] >= current_at:
                shop["page"] = check["page"]  # 読めなかった記録も書く（前の成功の記録を残さない）
                pages += 1
        if "key" in check:
            shop["latest_key"] = check["key"]
            if check["key"] == shop.get("key"):
                verified = shop.get("verified_at")
                shop["verified_at"] = max(verified if isinstance(verified, int) else 0, check["at"])
            images += 1
    return images, pages


def main() -> None:
    args = sys.argv[1:]
    checks, found = {}, None
    if args[:1] == ["--checks"]:
        checks = load_checks(Path(args[1]))
        found = load_stopped(Path(args[1]))
        args = args[2:]
    document = json.loads(OCR_FILE.read_text(encoding="utf-8")) if OCR_FILE.exists() else {}
    shops = document["shops"] if OCR_FILE.exists() else {}
    stopped = newer_stopped(site_stop.read(document.get("stopped")), found)
    added = 0
    for name in args:
        for result in json.loads(Path(name).read_text(encoding="utf-8")):
            key = result.pop("id")
            page = shops.get(key, {}).get("page")
            if page is not None and "page" not in result:
                result["page"] = page  # 読み取りで置き換えても、店ページの記録は残す
            shops[key] = result
            added += 1
    # 読んだ結果で店を置き換えた後に移す（読んだ画像と今の画像が同じなら、その場で確かめたことになる）
    checked, pages = apply_checks(shops, checks)
    payload = json.dumps(site_stop.place({"schema_version": SCHEMA_VERSION, "updated_at": int(time.time()),
                                          "shops": dict(sorted(shops.items()))}, stopped),
                         ensure_ascii=False, separators=(",", ":"))
    temp = OCR_FILE.with_suffix(".json.tmp")
    temp.write_text(payload, encoding="utf-8", newline="")
    os.replace(temp, OCR_FILE)
    print(f"ocr: {added} updated, {checked} kan images checked, {pages} kan pages recorded, {len(shops)} stored"
          + (f", stopped {stopped['status']} x{stopped['count']}" if stopped else ""), flush=True)


if __name__ == "__main__":
    main()
