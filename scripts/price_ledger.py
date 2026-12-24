#!/usr/bin/env python3
"""台帳: 扱う全店を「数字あり／公式に数字なし／期間の告知で不明／読めていない・未収集」に分けて数える。通信はしない。

    python scripts/price_ledger.py [--dist dist/v3] [--today 2026-12-10] [--json]

読むもの: v3 の配信（dist/v3/manifest.json と dist/v3/f/<名前>.<番号>.jsonl.xz）。数えるのは「端末に数字が出る店」:

- 数字あり: status が priced で、確認日が古くない店（店の中の一部のプラン・期間が不明のものを含む）。
  ただし、通常の表が無く（base が "?"）、金額のある期間が全部きのうまでに終わった店は、今日から先の数字が出ないので
  「期間の告知で不明」に数える（理由は PAST_ONLY。変換は今日の日付で status を変えないので、ここで見る）
- 公式に数字なし: 公式が数字を出していないと記録した店（contact_only・price_hint_only・closed）。
  期間の告知の理由（period_no_table・period_undatable）の行も、変換が「店ページに料金表・室料の数字・ほかの場所への案内が無い」と
  確かめた形（detail が ABSENCE_MARK で始まる。scripts/v3/bigecho/absence.mjs）ならここに数え、理由に「（数字なしを確認）」を付ける
- 期間の告知で不明: 期間料金の告知があって、その期間の数字を出せていない店（period_no_table・period_undatable・
  notice_unclear）。公式に数字が無い店と、数字はあるのに取れていない店が混ざる
- 読めていない・未収集: それ以外の全部。unreadable・not_collected・conversion_error・implausible（金額が範囲の外）・
  tax_excluded（公式の表が税抜だけ。税込を推測で作らない）・知らない理由、確認から STALE_DAYS を過ぎた priced の店
  （理由 stale。端末は金額を不明にする。schema/v3/SPEC.md 6.1）、店の一覧に載っていて料金の行が無い店

店は ID で突き合わせる。店の一覧（chains）の ID の 1 つ 1 つを、料金の行（同じ ID）の組に入れる。一覧に無い料金の行
（閉店した店の残りなど）は全店に数えず、別に数だけ出す。ジャンカラは店の一覧を料金の本体（jankara）が兼ねる。

「数字あり」は表がある店の数で、今日の金額が出るとは限らない。今日 30 分の金額がある店の数は、下の 2 つ目の表に出す
（scripts/today_prices.py。--today で先の日の数も分かる。確かめ直しが無いとしたときの数）。

完成の判定（docs の計画）は、下の 2 つが 0 になり、「期間の告知で不明」の店に根拠が付いていること。
"""
from __future__ import annotations

import argparse
import json
import lzma
import sys
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import today_prices  # scripts/ にある（今日の金額がある店の数）

ROOT = Path(__file__).resolve().parents[1]
GROUPS = ("数字あり", "公式に数字なし", "期間の告知で不明", "読めていない・未収集")
NO_NUMBERS = {"contact_only", "price_hint_only", "closed"}
PERIOD = {"period_no_table", "period_undatable", "notice_unclear"}
# 公式に数字が無いと変換が確かめた行の detail の始まり（scripts/v3/bigecho/absence.mjs の ABSENCE_MARK と同じ文字。先頭が一致する行だけ数える）
ABSENCE_MARK = "公式に数字なし（店ページに料金表・室料の数字・ほかの場所への案内が無い）; "
ABSENCE_REASONS = {"period_no_table", "period_undatable"}
STALE_DAYS = 14  # schema/v3/SPEC.md 6.1 の stale_days・publish.py の STALE_DAYS と同じ
JANKARA = "ジャンカラ"
NO_ROW = "料金の行が無い"
PAST_ONLY = "priced（金額のある期間が終わった）"
# 店の一覧（chains）のチェーン名 → 料金の本体の名前
CHAIN_FILES = {"ビッグエコー": "bigecho", "まねきねこ": "maneki", "カラオケ館": "kan", "コート・ダジュール": "cotedazur",
               "歌広場": "utahiro", "メガビッグ": "megabig", "JOYJOY": "joyjoy", "JOYSOUND": "joysound",
               "BanBan": "banban", "ROUND1": "round1", "CLUB DAM": "clubdam"}
_JST = timezone(timedelta(hours=9))


def has_price_from(row: dict, today: date) -> bool:
    """今日から先に金額の表が当たる日があるか。schedule の無い行は、期間で分けていない店なので「ある」。"""
    schedule = row.get("schedule")
    parts = [part for part in schedule.values() if isinstance(part, dict) and "base" in part] if isinstance(schedule, dict) else []
    if not parts:
        return True
    return any(part["base"] != "?" or any(period.get("table") != "?" and (period.get("to") is None or period["to"] >= today.isoformat())
                                          for period in part.get("periods") or []) for part in parts)


def group_of(row: dict, stale: bool = False, today: date | None = None) -> tuple[str, str]:
    """(組, 理由)。"""
    if row.get("status") == "priced":
        if stale:
            return GROUPS[3], "stale"
        return (GROUPS[0], "priced") if today is None or has_price_from(row, today) else (GROUPS[2], PAST_ONLY)
    reason = row.get("reason")
    reason = reason if isinstance(reason, str) and reason else "理由なし"
    if reason in NO_NUMBERS:
        return GROUPS[1], reason
    detail = row.get("detail")
    # 確認日が古い行の「無い」は今も無いとは言えないので、数えない
    if reason in ABSENCE_REASONS and not stale and isinstance(detail, str) and detail.startswith(ABSENCE_MARK):
        return GROUPS[1], f"{reason}（数字なしを確認）"
    if reason in PERIOD:
        return GROUPS[2], reason
    return GROUPS[3], reason


def rows_of(dist: Path, manifest: dict, name: str) -> list[dict]:
    """その名前の本体の店の行（見出しを除く。行の順は manifest の fresh の順）。manifest に無い名前は空。"""
    entry = manifest["files"].get(name)
    if not entry:
        return []
    with lzma.open(dist / "f" / f"{name}.{entry['seq']}.jsonl.xz") as handle:
        lines = handle.read().decode("utf-8").splitlines()
    return [json.loads(line) for line in lines[1:] if line.strip()]


def stale_flags(entry: dict, count: int, today: date) -> list[bool]:
    """行ごとの「確認日が古い（または分からない）」。fresh の読み方は SPEC 2.3。"""
    fresh, checked_at = entry.get("fresh"), entry.get("checked_at")
    if not isinstance(fresh, str) or len(fresh) != count or type(checked_at) is not int or checked_at <= 0:
        return [True] * count  # 確認日が分からない行は、端末でも不明になる
    checked_day = datetime.fromtimestamp(checked_at, _JST).date()
    flags = []
    for mark in fresh:
        try:
            days = int(mark, 36)
        except ValueError:
            flags.append(True)  # "-"（確認日なし）など
            continue
        flags.append((today - (checked_day - timedelta(days=days))).days > STALE_DAYS)
    return flags


def today_counts(manifest: dict, name: str, rows: list[dict], flags: list[bool], ids: set, today: date, common) -> dict | None:
    """一覧にある店の、確認の古くない priced の行の、今日 30 分の金額がある店の数（today_prices.count_today）。common が無ければ None。"""
    if common is None:
        return None
    seen = today_prices.seen_days(manifest["files"][name], len(rows)) if rows else []
    kept = {row.get("id"): (row, last) for row, last, stale in zip(rows, seen, flags)
            if row.get("status") == "priced" and not stale and row.get("id") in ids}
    held = {row.get("id") for row, stale in zip(rows, flags) if row.get("id") in ids
            and (stale if row.get("status") == "priced" else group_of(row, stale, today)[0] == GROUPS[2])}
    return today_prices.count_today([row for row, _ in kept.values()], [last for _, last in kept.values()], today, common, name,
                                    len(held - set(kept)))


def ledger(dist: Path, today: date) -> dict:
    manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
    if "chains" not in manifest.get("files", {}):
        raise SystemExit("manifest に店の一覧（chains）がありません。全店を数えられません")
    listed: dict[str, set] = {}
    for row in rows_of(dist, manifest, "chains"):
        if row.get("chain") != JANKARA:  # ジャンカラの一覧は料金の本体が兼ねる
            listed.setdefault(row.get("chain"), set()).add(row.get("id"))
    common = today_prices.Common(rows_of(dist, manifest, "common")) if "common" in manifest["files"] else None
    result = {}
    for chain in [JANKARA, *listed]:
        name = "jankara" if chain == JANKARA else CHAIN_FILES.get(chain, "")
        rows = rows_of(dist, manifest, name) if name else []
        flags = stale_flags(manifest["files"][name], len(rows), today) if rows else []
        by_id = {}
        for row, stale in zip(rows, flags):
            by_id[row.get("id")] = group_of(row, stale, today)  # 同じ ID が 2 行あれば後の行（下で数を出す）
        ids = set(by_id) if chain == JANKARA else listed[chain]
        groups, reasons = Counter(), Counter()
        for ident in ids:
            group, reason = by_id.get(ident, (GROUPS[3], NO_ROW))
            groups[group] += 1
            reasons[reason] += 1
        result[chain] = {"total": len(ids), "groups": {group: groups.get(group, 0) for group in GROUPS},
                         "reasons": dict(sorted(reasons.items())),
                         "unlisted_rows": len(set(by_id) - ids), "duplicate_rows": len(rows) - len(by_id),
                         "today": today_counts(manifest, name, rows, flags, ids, today, common)}
    return {"rev": manifest.get("rev"), "today": today.isoformat(),
            "chains": dict(sorted(result.items(), key=lambda item: -item[1]["total"]))}


def markdown(doc: dict) -> str:
    lines = ["| チェーン | 全店 | " + " | ".join(GROUPS) + " | 理由の内訳 |", "|---|---|" + "---|" * (len(GROUPS) + 1)]
    sums = Counter()
    for chain, item in doc["chains"].items():
        sums.update({"total": item["total"], **item["groups"]})
        reasons = [f"{key} {value}" for key, value in item["reasons"].items() if key != "priced"]
        if item["unlisted_rows"]:
            reasons.append(f"（一覧に無い行 {item['unlisted_rows']}。数えていない）")
        if item["duplicate_rows"]:
            reasons.append(f"（同じ ID の行 {item['duplicate_rows']}）")
        lines.append(f"| {chain} | {item['total']} | " + " | ".join(str(item["groups"][group]) for group in GROUPS)
                     + f" | {'、'.join(reasons)} |")
    lines.append(f"| **合計** | {sums['total']} | " + " | ".join(str(sums[group]) for group in GROUPS) + " | |")
    return "\n".join(lines) + "\n"


def today_table(doc: dict) -> str:
    return f"{doc['today']} の 30 分の金額がある店\n\n" + today_prices.markdown(
        {chain: item["today"] for chain, item in doc["chains"].items()})


def main() -> int:
    parser = argparse.ArgumentParser(description="全店の料金の台帳（数えるだけ。通信しない）")
    parser.add_argument("--dist", type=Path, default=ROOT / "dist" / "v3")
    parser.add_argument("--today", type=date.fromisoformat, default=None, help="古さを数える日（日本時間。省略時は今日）")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    doc = ledger(args.dist, args.today or datetime.now(_JST).date())
    print(json.dumps(doc, ensure_ascii=False, indent=1) if args.json else markdown(doc) + "\n" + today_table(doc), end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
