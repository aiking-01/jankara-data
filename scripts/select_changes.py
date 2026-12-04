#!/usr/bin/env python3
"""確認日時しか変わっていない元データは、コミットせず前回のものに戻す。

ただしジャンカラ（source/prices.json）は、進めた確認日時で期間タブに表を置ける店があり、その期間の初日より後に表の変わった店
（公式の静的な表が切り替わった証拠）が元データにあれば戻さない（tabs_moved。r7 の G1-conv-01、r8 の G1-01）。v3 の変換は、
表を置く期間タブを店の checked_at の日で決めるので、確認日時は v3 の出力を決める中身でもある。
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


def tabs_moved(new: dict, old: dict) -> tuple[list, list, list]:
    """ジャンカラの元データで、確認日時だけが進んだ結果、表を置ける期間タブが変わる店（new は今回、old は前回のコミット）。
    返す値: (確認日時を進めてよい店, 切り替わった証拠を待つ店, 判定できない記録の店) の番号。

    v3 の変換（scripts/v3/jankara.mjs の liveTabIndex）は、店のページの静的な表を「取得した日（checked_at の日本時間の日）を含む
    期間タブ」だけに置き、取得した日がタブの初日の記録には置かない。ページの中身が同じでも、期間の境の後に確かめ直した店は、
    確認日時を進めれば今日の期間に表が置ける。それを戻すと、初日に取った記録・前の期間に取った記録が、その回に取ったどれかの店の
    中身が変わる日まで（最悪で期間いっぱい）「今日の料金は不明」のまま残る（r7 の G1-conv-01）。

    候補は、進めた確認日時で表が置ける（update_prices.live_tab の理由が無い）うえ、その答えが前回の記録と違う店。
    - 同じ期間の中で確かめ直しただけの店（ふつうの日）は候補にしない（今までどおり戻す。毎日の公開を増やさない）
    - 期間の初日に確かめた店・どのタブにも入らない日に確かめた店・そのタブが空の店は候補にしない（進めても表は置けない。初日の朝は
      公式の静的な表がまだ前の期間のことがあり、前回の記録のままなら前の期間の表を前の期間に置ける）

    候補の確認日時を進めてよいのは、公式の静的な表が切り替わった証拠があるときだけ（r8 の G1-01）。境の後に確かめ直しても中身が
    前回と同じなのは、「この店は境で値が変わらない」の印でもあり、「公式の表がまだ前の期間のまま」の印でもある。後者で確認日時を
    進めると、変換は前の期間の表を新しい期間に確定で置く。証拠は、そのタブの初日より後の日（日本時間）に表の変わった店
    （changed_at。update_prices.stamp が、表が前回の記録と違った取得の時刻を入れる）が元データに 1 店でもあること。初日の変化は
    証拠にしない（初日の朝に取った表は前の期間のことがある）。始まりの無いタブには境が無いので、証拠を待たない。
    - 境で値の変わる店が 1 店でもあれば、その店を境の翌日以降に取った回は中身の変化として全店の確認日時ごとコミットされ、
      その店の changed_at が次の回からの証拠になる（2026-12-04 の境では、初日に取り直した 61 店とも表が変わった）
    - 証拠が無いあいだ、候補の店は「今日の料金は不明」のまま（main が ::warning:: で知らせる）。境で 1 店も値が変わらなければ、
      その期間いっぱい続く（確かめられないことを確定で出さない）
    - 証拠は元データ全体で 1 つ（店ごとには持てない）。公式の切り替えが店によってずれる・境と関係のない改定が初日より後に
      1 店だけある、という場合は見分けられない

    期間の境ごとに、境の翌日から全店が一巡するまでの数回（3 日ほど）は、中身が同じでも元データをコミットする。取得に失敗して
    間をあけた店・隔離から戻った店が後から初めて取れた回も同じ（その 1 店のために確認日時だけのコミットと v2 の更新が走る。
    r8 の G2-05）。タブの全日が料金の告知の日（12/18〜1/3。変換は tab-all-notice で不明のまま）でも数える（r8 の G1-02。
    v3 は良くならないが、告知の日の集合をここに持ち込まない。境の後の 3 回ほどのコミットは許す）"""
    import update_prices  # 取得と同じ決まり（live_tab。変換と同じことは tests/test_update_prices.py の SameRuleAsTheConverter が見張る）

    shops = [shop for shop in new.get("shops") or [] if isinstance(shop, dict)]
    before = {str(shop.get("id")): shop for shop in old.get("shops") or [] if isinstance(shop, dict)}
    changed = [day for day in (update_prices._jst_day(shop.get("changed_at")) for shop in shops) if day is not None]
    moved, waiting, failed = [], [], []
    for shop in shops:
        try:
            live = update_prices.live_tab(shop)
            if live[1] is not None:
                continue
            previous = before.get(str(shop.get("id")))
            if previous is not None and update_prices.live_tab(previous) == live:
                continue
            start = update_prices._iso_day(shop["period_tables"][live[0]].get("from"))
        except Exception:  # noqa: BLE001  判定できない形の記録は数えない（その 1 店でファイル全体の判定を止めない。r8 の G2-02）
            failed.append(shop.get("id"))
            continue
        (moved if start is None or any(day > start for day in changed) else waiting).append(shop.get("id"))
    return moved, waiting, failed


def _listed(numbers: list) -> str:
    return ", ".join(str(number) for number in numbers[:10]) + (" ほか" if len(numbers) > 10 else "")


def keeps_clock(name: str, new: dict, old: dict) -> bool:
    """確認日時だけの変化でも、戻さずにコミットする元データか"""
    if name != JANKARA or new == old:  # 取得していない回（中身も日時も前回と同じ）は判定しない
        return False
    try:
        moved, waiting, failed = tabs_moved(new, old)
    except Exception as error:  # noqa: BLE001  判定そのものができないときは、今までどおり戻す（進めると前の期間の表を新しい期間に
        # 確定で置きうる。戻しても不明が残るだけ。r8 の G2-02）
        print(f"::warning::{name}: 期間タブの判定ができないので、確認日時だけの変化は今までどおり戻します ({error!r})", flush=True)
        return False
    if failed:
        print(f"::warning::{name}: 期間タブを判定できない記録が {len(failed)} 店あります（数えません。{_listed(failed)}）", flush=True)
    if waiting and not moved:
        print(f"::warning::{name}: 期間の境の後に確かめ直した店が {len(waiting)} 店ありますが、その期間の初日より後に表の変わった店が"
              f"まだ無いので、確認日時を進めません（公式の表がまだ前の期間のままかもしれません。これらの店は今日の料金が不明のまま。"
              f"{_listed(waiting)}）", flush=True)
    if moved:
        print(f"{name}: 確認日時だけの変化だが、期間タブに表を置ける店が {len(moved)} 店あるので戻さない ({_listed(moved)})", flush=True)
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
