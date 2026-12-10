#!/usr/bin/env python3
"""台帳: 扱う全店を「数字あり／公式に数字なし／期間の告知で不明／読めていない・未収集」に分けて数える。通信はしない。

    python scripts/coverage.py [--dist dist/v3] [--json]

読むもの: v3 の配信（dist/v3/manifest.json と dist/v3/f/<名前>.<番号>.jsonl.xz）。店の一覧（chains）に載っていて料金の
行が無い店は「未収集」に数える。分け方は v3 の行の status と reason（schema/v3/SPEC.md）による:

- 数字あり: status が priced（店の中の一部のプラン・期間が不明のものを含む）
- 公式に数字なし: 公式が数字を出していないと記録した店（contact_only・price_hint_only・closed）
- 期間の告知で不明: 期間料金の告知があって、その期間の数字を出せていない店（period_no_table・period_undatable・
  notice_unclear）。公式に数字が無い店と、数字はあるのに取れていない店が混ざる
- 読めていない・未収集: unreadable・not_collected・conversion_error と、料金の行そのものが無い店

完成の判定（docs の計画）は、下の 2 つが 0 になり、「期間の告知で不明」の店に根拠が付いていること。
"""
from __future__ import annotations

import argparse
import json
import lzma
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GROUPS = ("数字あり", "公式に数字なし", "期間の告知で不明", "読めていない・未収集")
NO_NUMBERS = {"contact_only", "price_hint_only", "closed"}
PERIOD = {"period_no_table", "period_undatable", "notice_unclear"}
# 店の一覧（chains）のチェーン名 → 料金の本体の名前。ジャンカラは店の一覧も本体（jankara）が兼ねる
CHAIN_FILES = {"ビッグエコー": "bigecho", "まねきねこ": "maneki", "カラオケ館": "kan", "コート・ダジュール": "cotedazur",
               "歌広場": "utahiro", "メガビッグ": "megabig", "JOYJOY": "joyjoy", "JOYSOUND": "joysound",
               "BanBan": "banban", "ROUND1": "round1", "CLUB DAM": "clubdam"}


def group_of(row: dict) -> str:
    if row.get("status") == "priced":
        return GROUPS[0]
    reason = row.get("reason")
    if reason in NO_NUMBERS:
        return GROUPS[1]
    if reason in PERIOD:
        return GROUPS[2]
    return GROUPS[3]


def rows_of(dist: Path, manifest: dict, name: str) -> list[dict]:
    entry = manifest["files"].get(name)
    if not entry:
        return []
    text = lzma.open(dist / "f" / f"{name}.{entry['seq']}.jsonl.xz").read().decode("utf-8")
    return [row for row in map(json.loads, text.splitlines()) if "id" in row]


def ledger(dist: Path) -> dict:
    manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
    listed = Counter(row.get("chain") for row in rows_of(dist, manifest, "chains"))
    chains = {"ジャンカラ": "jankara", **{chain: CHAIN_FILES.get(chain, "") for chain in listed}}
    result = {}
    for chain, name in chains.items():
        rows = rows_of(dist, manifest, name) if name else []
        groups = Counter(group_of(row) for row in rows)
        reasons = Counter(row.get("reason") or "priced" for row in rows)
        total = max(listed.get(chain, 0), len(rows))
        missing = total - len(rows)
        if missing:
            groups[GROUPS[3]] += missing
            reasons["料金の行が無い"] += missing
        result[chain] = {"total": total, "groups": {group: groups.get(group, 0) for group in GROUPS},
                         "reasons": dict(sorted(reasons.items()))}
    return {"rev": manifest.get("rev"), "chains": dict(sorted(result.items(), key=lambda item: -item[1]["total"]))}


def markdown(doc: dict) -> str:
    lines = ["| チェーン | 全店 | " + " | ".join(GROUPS) + " | 理由の内訳 |", "|---|---|" + "---|" * (len(GROUPS) + 1)]
    sums = Counter()
    for chain, item in doc["chains"].items():
        sums.update({"total": item["total"], **item["groups"]})
        reasons = "、".join(f"{key} {value}" for key, value in item["reasons"].items() if key != "priced")
        lines.append(f"| {chain} | {item['total']} | " + " | ".join(str(item["groups"][group]) for group in GROUPS)
                     + f" | {reasons} |")
    lines.append(f"| **合計** | {sums['total']} | " + " | ".join(str(sums[group]) for group in GROUPS) + " | |")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="全店の料金の台帳（数えるだけ。通信しない）")
    parser.add_argument("--dist", type=Path, default=ROOT / "dist" / "v3")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    doc = ledger(args.dist)
    print(json.dumps(doc, ensure_ascii=False, indent=1) if args.json else markdown(doc), end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
