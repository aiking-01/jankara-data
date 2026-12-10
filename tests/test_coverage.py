"""台帳（scripts/coverage.py）: 全店を 4 つの組に分けて数える。通信はしない。"""
from __future__ import annotations

import json
import lzma
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import coverage  # noqa: E402


def write(dist: Path, name: str, seq: int, rows: list[dict]) -> dict:
    (dist / "f").mkdir(parents=True, exist_ok=True)
    head = {"format": 3, "kind": "chains" if name == "chains" else "prices", "name": name, "schema": 1}
    body = "\n".join(json.dumps(row, ensure_ascii=False) for row in [head, *rows]) + "\n"
    (dist / "f" / f"{name}.{seq}.jsonl.xz").write_bytes(lzma.compress(body.encode("utf-8")))
    return {"seq": seq, "count": len(rows)}


class LedgerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dist = Path(folder.name)
        files = {
            "chains": write(self.dist, "chains", 5, [
                {"id": "be-1", "chain": "ビッグエコー"}, {"id": "be-2", "chain": "ビッグエコー"},
                {"id": "be-3", "chain": "ビッグエコー"}, {"id": "bb-1", "chain": "BanBan"},
                {"id": "jj-1", "chain": "JOYJOY"}, {"id": "xx-1", "chain": "知らないチェーン"}]),
            # 一覧の 3 店のうち 2 店だけ行がある（1 店は取れていない）
            "bigecho": write(self.dist, "bigecho", 7, [
                {"id": "be-1", "status": "priced"},
                {"id": "be-2", "status": "unknown", "reason": "period_no_table"}]),
            "joyjoy": write(self.dist, "joyjoy", 3, [{"id": "jj-1", "status": "unknown", "reason": "price_hint_only"}]),
            "jankara": write(self.dist, "jankara", 9, [
                {"id": 1, "status": "priced"}, {"id": 2, "status": "unknown", "reason": "unreadable"},
                {"id": 3, "status": "unknown", "reason": "まだ無い理由"}]),
        }
        # 古い番号の本体が残っていても、manifest の番号のものだけを読む
        write(self.dist, "bigecho", 6, [{"id": "be-9", "status": "priced"}])
        (self.dist / "manifest.json").write_text(json.dumps({"format": 3, "rev": 9, "files": files}), encoding="utf-8")

    def test_every_listed_shop_is_counted_once(self):
        doc = coverage.ledger(self.dist)
        chains = doc["chains"]
        self.assertEqual(chains["ビッグエコー"]["total"], 3)
        self.assertEqual(chains["ビッグエコー"]["groups"],
                         {"数字あり": 1, "公式に数字なし": 0, "期間の告知で不明": 1, "読めていない・未収集": 1})
        self.assertEqual(chains["ビッグエコー"]["reasons"]["料金の行が無い"], 1)
        # 料金の本体がまだ無いチェーン・名前を知らないチェーンは、全店が未収集
        for chain in ("BanBan", "知らないチェーン"):
            self.assertEqual(chains[chain]["groups"]["読めていない・未収集"], 1)
        self.assertEqual(chains["JOYJOY"]["groups"]["公式に数字なし"], 1)
        # 知らない理由は「読めていない」に入れる（数字ありや公式に数字なしに数えない）
        self.assertEqual(chains["ジャンカラ"]["groups"],
                         {"数字あり": 1, "公式に数字なし": 0, "期間の告知で不明": 0, "読めていない・未収集": 2})
        for item in chains.values():
            self.assertEqual(sum(item["groups"].values()), item["total"])
        self.assertEqual(sum(item["total"] for item in chains.values()), 9)

    def test_table_has_a_total_row(self):
        text = coverage.markdown(coverage.ledger(self.dist))
        self.assertIn("| **合計** | 9 | 2 | 1 | 1 | 5 | |", text)


if __name__ == "__main__":
    unittest.main()
