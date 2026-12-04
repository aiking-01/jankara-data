#!/usr/bin/env python3
"""確認日時しか変わっていない元データは、コミットせず前回のものに戻す。

ただしジャンカラ（source/prices.json）は、進めた確認日時で期間タブに表を置ける店が 1 店でもあれば戻さない（tabs_moved。
r7 の G1-conv-01）。v3 の変換は、表を置く期間タブを店の checked_at の日で決めるので、確認日時は v3 の出力を決める中身でもある。
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = ("chains.json", "source/prices.json", "source/chain_prices.json",
         "source/maneki_prices.json", "source/megabig_prices.json", "source/joyjoy_prices.json",
         "source/joysound_prices.json", "source/cotedazur_prices.json", "source/banban_prices.json",
         "source/utahiro_prices.json")
CLOCK_KEYS = {"updated_at", "checked_at", "etag", "last_modified"}
JANKARA = "source/prices.json"


def without_clock(value):
    if isinstance(value, dict):
        return {key: without_clock(item) for key, item in value.items() if key not in CLOCK_KEYS}
    if isinstance(value, list):
        return [without_clock(item) for item in value]
    return value


def tabs_moved(new: dict, old: dict) -> list:
    """ジャンカラの元データで、確認日時だけが進んだ結果、表を置ける期間タブが変わる店の番号（new は今回、old は前回のコミット）。

    v3 の変換（scripts/v3/jankara.mjs の liveTabIndex）は、店のページの静的な表を「取得した日（checked_at の日本時間の日）を含む
    期間タブ」だけに置き、取得した日がタブの初日の記録には置かない。ページの中身が同じでも、期間の境の後に確かめ直した店は、
    確認日時を進めれば今日の期間に表が置ける。それを戻すと、初日に取った記録・前の期間に取った記録が、その回に取ったどれかの店の
    中身が変わる日まで（最悪で期間いっぱい）「今日の料金は不明」のまま残る（r7 の G1-conv-01）。

    数えるのは、進めた確認日時で表が置ける（update_prices.live_tab の理由が無い）うえ、その答えが前回の記録と違う店だけ。
    - 同じ期間の中で確かめ直しただけの店（ふつうの日）は数えない（今までどおり戻す。毎日の公開を増やさない）
    - 期間の初日に確かめた店・どのタブにも入らない日に確かめた店・そのタブが空の店は数えない（進めても表は置けない。初日の朝は
      公式の静的な表がまだ前の期間のことがあり、前回の記録のままなら前の期間の表を前の期間に置ける）
    期間の境ごとに、境の翌日から全店が一巡するまでの数回（3 日ほど）だけ、中身が同じでも元データをコミットする"""
    import update_prices  # 取得と同じ決まり（live_tab。変換と同じことは tests/test_update_prices.py の SameRuleAsTheConverter が見張る）

    before = {str(shop.get("id")): shop for shop in old.get("shops") or [] if isinstance(shop, dict)}
    moved = []
    for shop in new.get("shops") or []:
        if not isinstance(shop, dict):
            continue
        live = update_prices.live_tab(shop)
        if live[1] is not None:
            continue
        previous = before.get(str(shop.get("id")))
        if previous is None or update_prices.live_tab(previous) != live:
            moved.append(shop.get("id"))
    return moved


def keeps_clock(name: str, new: dict, old: dict) -> bool:
    """確認日時だけの変化でも、戻さずにコミットする元データか"""
    if name != JANKARA or new == old:  # 取得していない回（中身も日時も前回と同じ）は判定しない
        return False
    try:
        moved = tabs_moved(new, old)
    except Exception as error:  # noqa: BLE001  判定できないときは戻さない（戻すと不明が残りうる。残しても金額は変わらない）
        print(f"::warning::{name}: 期間タブの判定ができないので、確認日時だけの変化を戻しません ({error!r})", flush=True)
        return True
    if moved:
        print(f"{name}: 確認日時だけの変化だが、期間タブに表を置ける店が {len(moved)} 店あるので戻さない "
              f"({', '.join(str(number) for number in moved[:10])})", flush=True)
    return bool(moved)


def main() -> None:
    for name in FILES:
        shown = subprocess.run(["git", "show", f"HEAD:{name}"], cwd=ROOT, capture_output=True)
        if shown.returncode != 0:
            continue
        new = json.loads((ROOT / name).read_text(encoding="utf-8"))
        old = json.loads(shown.stdout)
        if without_clock(new) == without_clock(old) and not keeps_clock(name, new, old):
            print(f"{name}: 確認日時だけなので前回のまま", flush=True)
            subprocess.run(["git", "checkout", "HEAD", "--", name], cwd=ROOT, check=True)


if __name__ == "__main__":
    main()
