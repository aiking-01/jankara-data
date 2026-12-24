"""台帳（scripts/price_ledger.py）: 全店を 4 つの組に分けて数える。通信はしない。"""
from __future__ import annotations

import json
import lzma
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import price_ledger as ledger  # noqa: E402

TODAY = date(2026, 12, 10)
CHECKED = int(datetime(2026, 12, 10, 3, 0, tzinfo=timezone(timedelta(hours=9))).timestamp())


def write(dist: Path, name: str, seq: int, rows: list[dict], fresh: str | None = None) -> dict:
    (dist / "f").mkdir(parents=True, exist_ok=True)
    head = {"format": 3, "kind": "chains" if name == "chains" else "prices", "name": name, "schema": 1}
    body = "\n".join(json.dumps(row, ensure_ascii=False) for row in [head, *rows]) + "\n"
    (dist / "f" / f"{name}.{seq}.jsonl.xz").write_bytes(lzma.compress(body.encode("utf-8")))
    return {"seq": seq, "count": len(rows), "checked_at": CHECKED,
            "fresh": "" if name == "chains" else ("0" * len(rows) if fresh is None else fresh)}


class LedgerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dist = Path(folder.name)
        self.files = {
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
        self.save()

    def save(self):
        (self.dist / "manifest.json").write_text(json.dumps({"format": 3, "rev": 9, "files": self.files}), encoding="utf-8")

    def chains(self, today=TODAY):
        return ledger.ledger(self.dist, today)["chains"]

    def test_every_listed_shop_is_counted_once(self):
        chains = self.chains()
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
            self.assertEqual(sum(item["reasons"].values()), item["total"])
        self.assertEqual(sum(item["total"] for item in chains.values()), 9)
        self.assertIn("| **合計** | 9 | 2 | 1 | 1 | 5 | |", ledger.markdown(ledger.ledger(self.dist, TODAY)))

    def test_shops_are_matched_by_id_not_by_number(self):
        # 一覧に無い行（be-9）と、行の無い一覧の店（be-2・be-3）が同時にあっても、行の無い店を数え漏らさない
        self.files["bigecho"] = write(self.dist, "bigecho", 8, [
            {"id": "be-1", "status": "priced"}, {"id": "be-9", "status": "priced"}, {"id": "be-8", "status": "priced"}])
        # 一覧に同じ店が 2 回あっても 1 店。一覧にジャンカラの行が入っても、ジャンカラは料金の本体の店で数える
        self.files["chains"] = write(self.dist, "chains", 6, [
            {"id": "be-1", "chain": "ビッグエコー"}, {"id": "be-2", "chain": "ビッグエコー"},
            {"id": "be-3", "chain": "ビッグエコー"}, {"id": "be-3", "chain": "ビッグエコー"}, {"id": 1, "chain": "ジャンカラ"}])
        self.save()
        chains = self.chains()
        item = chains["ビッグエコー"]
        self.assertEqual((item["total"], item["groups"]["数字あり"], item["groups"]["読めていない・未収集"]), (3, 1, 2))
        self.assertEqual(item["unlisted_rows"], 2)
        self.assertEqual(chains["ジャンカラ"]["total"], 3)
        self.assertIn("一覧に無い行 2", ledger.markdown(ledger.ledger(self.dist, TODAY)))

    def test_priced_rows_that_are_too_old_are_not_counted_as_numbers(self):
        # fresh は行の順に 1 文字（checked_at の日より何日前か。36 進）。14 日を過ぎた店・確認日の無い店は、端末で不明になる
        self.files["jankara"] = write(self.dist, "jankara", 10, [
            {"id": 1, "status": "priced"}, {"id": 2, "status": "priced"}, {"id": 3, "status": "priced"},
            {"id": 4, "status": "priced"}, {"id": 5, "status": "unknown", "reason": "closed"}], fresh="0ef-z")
        self.save()
        item = self.chains()["ジャンカラ"]
        self.assertEqual(item["groups"], {"数字あり": 2, "公式に数字なし": 1, "期間の告知で不明": 0, "読めていない・未収集": 2})
        self.assertEqual(item["reasons"]["stale"], 2)
        # 日が進めば、確かめ直していない店は古くなる
        self.assertEqual(self.chains(TODAY + timedelta(days=1))["ジャンカラ"]["groups"]["数字あり"], 1)
        self.assertEqual(self.chains(TODAY + timedelta(days=15))["ジャンカラ"]["groups"]["数字あり"], 0)
        # fresh の長さが合わない・確認日時が無いときは、どの行も数字ありに数えない
        for broken in ({"fresh": "0"}, {"checked_at": None}, {"fresh": None}):
            with self.subTest(broken=broken):
                self.files["jankara"] = {**write(self.dist, "jankara", 10, [{"id": 1, "status": "priced"},
                                                                            {"id": 2, "status": "priced"}]), **broken}
                self.save()
                self.assertEqual(self.chains()["ジャンカラ"]["groups"]["数字あり"], 0)

    def test_reasons_that_are_not_official_absence_stay_uncollected(self):
        self.files["jankara"] = write(self.dist, "jankara", 11, [
            {"id": 1, "status": "unknown", "reason": "tax_excluded"}, {"id": 2, "status": "unknown", "reason": "implausible"},
            {"id": 3, "status": "unknown"}, {"id": 4}])
        self.save()
        item = self.chains()["ジャンカラ"]
        self.assertEqual(item["groups"]["読めていない・未収集"], 4)
        self.assertEqual(item["reasons"], {"implausible": 1, "tax_excluded": 1, "理由なし": 2})

    def test_checked_absence_is_counted_as_official_absence_only_in_the_fixed_form(self):
        mark = ledger.ABSENCE_MARK
        rows = [("period_no_table", mark + "2026-12-01〜2027-01-03: 年末年始料金となります"), ("period_undatable", mark + "ただいまの期間は"),
                ("period_no_table", "no-slot-table; 12/1~1/3は年末年始料金"), ("period_no_table", "x " + mark), ("period_no_table", mark.strip()[:-1]),
                ("period_no_table", None), ("notice_unclear", mark + "文"), ("unreadable", mark + "文"), ("contact_only", "店ページの告知")]
        self.files["jankara"] = write(self.dist, "jankara", 12, [
            {"id": i, "status": "unknown", "reason": reason, **({} if detail is None else {"detail": detail})}
            for i, (reason, detail) in enumerate(rows, start=1)])
        self.save()
        item = self.chains()["ジャンカラ"]
        self.assertEqual(item["groups"], {"数字あり": 0, "公式に数字なし": 3, "期間の告知で不明": 5, "読めていない・未収集": 1})
        self.assertEqual(item["reasons"]["period_no_table（数字なしを確認）"], 1)
        self.assertEqual(item["reasons"]["period_undatable（数字なしを確認）"], 1)
        # 確認日が古ければ「無い」と言えないので、期間の告知で不明に戻る
        old = self.chains(TODAY + timedelta(days=15))["ジャンカラ"]
        self.assertEqual((old["groups"]["公式に数字なし"], old["groups"]["期間の告知で不明"]), (1, 7))

    def test_priced_rows_whose_periods_are_over_are_not_counted_as_numbers(self):
        def row(ident, base, *periods, **parts):
            regular = {"base": base, "periods": [{"from": a, "to": b, "table": table} for a, b, table in periods]}
            return {"id": ident, "status": "priced", "schedule": {"regular": regular, **parts}}
        rows = [row(1, "?", ("2026-12-01", "2026-12-09", 0)),  # きのうで終わった
                row(2, "?", ("2026-12-01", "2026-12-10", 0)),  # 今日まで
                row(3, "?", ("2026-12-01", "2026-12-09", 0), ("2026-12-10", "2026-12-20", "?")),  # 先の日は不明だけ
                row(4, "?", ("2026-12-01", None, 0)), row(5, 0, ("2026-12-01", "2026-12-20", "?")),  # 終わりが無い・通常の表がある
                row(6, "?", ("2026-12-20", "2026-12-25", 1)),  # これから
                {"id": 7, "status": "priced"}]
        self.files["jankara"] = write(self.dist, "jankara", 13, rows)
        self.save()
        item = self.chains()["ジャンカラ"]
        self.assertEqual(item["groups"], {"数字あり": 5, "公式に数字なし": 0, "期間の告知で不明": 2, "読めていない・未収集": 0})
        self.assertEqual(item["reasons"], {"priced": 5, ledger.PAST_ONLY: 2})
        # 日が進めば、期間の終わった店が移る
        self.assertEqual(self.chains(TODAY + timedelta(days=1))["ジャンカラ"]["reasons"][ledger.PAST_ONLY], 3)

    def test_absence_mark_is_the_same_text_as_the_converter(self):
        code = (Path(ledger.__file__).parent / "v3" / "bigecho" / "absence.mjs").read_text(encoding="utf-8")
        self.assertIn(f"export const ABSENCE_MARK = '{ledger.ABSENCE_MARK}';", code)

    def test_missing_list_or_body_is_an_error_not_a_smaller_count(self):
        (self.dist / "f" / "bigecho.7.jsonl.xz").unlink()
        with self.assertRaises(OSError):
            self.chains()
        del self.files["chains"]
        self.save()
        with self.assertRaises(SystemExit):
            self.chains()


if __name__ == "__main__":
    unittest.main()
