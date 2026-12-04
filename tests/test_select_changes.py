"""select_changes.py: 確認日時だけの変化は元データを前回に戻す。ただしジャンカラは、進めた確認日時で期間タブに表が置ける店が
あれば戻さない（r7 の G1-conv-01。戻すと、期間の初日・前の期間に取った記録が、中身の変わる日まで「今日の料金は不明」のまま残る）"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import select_changes  # noqa: E402
import update_prices as u  # noqa: E402

TABS = [(None, "2026-12-03"), ("2026-12-04", "2026-12-17"), ("2026-12-18", "2027-01-03")]
TABLE = [{"title": "通常", "plans": [{"name": "30分", "days": [{"day": "平日", "prices": {"会員": 100}}]}]}]


def jst(day: str, hour: int = 12, minute: int = 0) -> int:
    return int(datetime.fromisoformat(f"{day}T{hour:02d}:{minute:02d}:00+09:00").timestamp())


def record(number: int, checked: int, *, tabs: bool = True, price: int = 100) -> dict:
    table = json.loads(json.dumps(TABLE).replace("100", str(price)))
    shop = {"id": number, "name": f"店{number}", "checked_at": checked, "changed_at": 0, "regular": table, "solo": []}
    if tabs:
        shop["period_tables"] = [{"from": a, "to": b, "label": "", "regular": table, "solo": []} for a, b in TABS]
    return shop


def document(shops: list[dict], updated_at: int) -> dict:
    return {"updated_at": updated_at, "shops": shops}


class TabsMoved(unittest.TestCase):
    """確認日時だけが進んだとき、表を置ける期間タブが変わる店"""

    def moved(self, old_checked: int, new_checked: int, **kwargs) -> list:
        old = document([record(8, old_checked, **kwargs)], old_checked)
        new = document([record(8, new_checked, **kwargs)], new_checked)
        self.assertEqual(select_changes.without_clock(new), select_changes.without_clock(old))
        return select_changes.tabs_moved(new, old)

    def test_first_day_record_checked_again_inside_the_period_moves(self):
        # 初日（12/4 10:50）に取った記録を、翌日以降に確かめ直した。中身は同じでも、進めれば 12/4〜12/17 に表が置ける
        self.assertEqual(self.moved(jst("2026-12-04", 10, 50), jst("2026-12-05", 5, 10)), [8])
        self.assertEqual(self.moved(jst("2026-12-04", 4, 10), jst("2026-12-07", 5, 10)), [8])

    def test_previous_period_record_checked_again_inside_the_new_period_moves(self):
        # 前の期間（12/2）に取った記録。境で値の変わらない店も、確かめ直せば今日の期間に表が置ける
        self.assertEqual(self.moved(jst("2026-12-02"), jst("2026-12-05", 5, 10)), [8])
        self.assertEqual(self.moved(jst("2026-12-16"), jst("2026-12-19", 5, 10)), [8])

    def test_checked_again_on_a_first_day_does_not_move(self):
        # 初日の朝は、公式の静的な表がまだ前の期間のことがある。進めても表は置けず（first-day）、前の記録のほうが前の期間の表を
        # 置けるので、今までどおり戻す（前の期間の表を新しい期間に置かない）
        self.assertEqual(self.moved(jst("2026-12-02"), jst("2026-12-04", 5, 10)), [])
        self.assertEqual(self.moved(jst("2026-12-04", 5, 10), jst("2026-12-04", 10, 50)), [])
        self.assertEqual(self.moved(jst("2026-12-16"), jst("2026-12-18", 5, 10)), [])

    def test_same_tab_does_not_move(self):
        # 同じ期間の中で確かめ直しただけ（ふつうの日）。今までどおり戻す
        self.assertEqual(self.moved(jst("2026-12-05"), jst("2026-12-08", 5, 10)), [])
        self.assertEqual(self.moved(jst("2026-12-01"), jst("2026-12-03", 5, 10)), [])

    def test_out_of_range_and_shops_without_tabs_do_not_move(self):
        self.assertEqual(self.moved(jst("2026-12-20"), jst("2027-01-05", 5, 10)), [])  # どのタブにも入らない日
        self.assertEqual(self.moved(jst("2026-12-04"), jst("2026-12-05"), tabs=False), [])  # 期間タブの無い店

    def test_only_the_moved_shops_are_listed(self):
        old = document([record(1, jst("2026-12-04", 10)), record(2, jst("2026-12-05")), record(3, jst("2026-12-02"), tabs=False)], 1)
        new = document([record(1, jst("2026-12-06")), record(2, jst("2026-12-06")), record(3, jst("2026-12-06"), tabs=False)], 2)
        self.assertEqual(select_changes.tabs_moved(new, old), [1])

    def test_agrees_with_the_tab_rule_of_the_crawl(self):
        # 動いたと数えるのは、新しい確認日時で update_prices.live_tab が表を置ける（理由なし）と言い、前の記録と答えが違うときだけ
        days = ["2026-12-01", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-17", "2026-12-18", "2026-12-19", "2027-01-03", "2027-01-04"]
        for before in days:
            for after in days:
                if after < before:
                    continue
                with self.subTest(before=before, after=after):
                    old, new = record(8, jst(before)), record(8, jst(after, 13))
                    expected = u.live_tab(new)[1] is None and u.live_tab(new) != u.live_tab(old)
                    self.assertEqual(self.moved(jst(before), jst(after, 13)) == [8], expected)


@unittest.skipUnless(shutil.which("git"), "git が無い")
class MainKeepsOrReverts(unittest.TestCase):
    """main: 実際のリポジトリの形で、戻す・残すを確かめる"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "source").mkdir()
        self.git("init", "-q")
        patcher = mock.patch.object(select_changes, "ROOT", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false",
                        "-c", "commit.gpgsign=false", *args], cwd=self.root, check=True, capture_output=True)

    def write(self, name: str, doc: dict):
        (self.root / name).write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")

    def commit(self, **docs):
        for name, doc in docs.items():
            self.write(name, doc)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "base")

    def run_main(self) -> str:
        import contextlib
        import io
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            select_changes.main()
        return out.getvalue()

    def read(self, name: str) -> dict:
        return json.loads((self.root / name).read_text(encoding="utf-8"))

    def test_clock_only_change_inside_the_same_period_is_reverted(self):
        old = document([record(1, jst("2026-12-05")), record(2, jst("2026-12-06"))], jst("2026-12-06"))
        self.commit(**{"source/prices.json": old})
        self.write("source/prices.json", document([record(1, jst("2026-12-08")), record(2, jst("2026-12-06"))], jst("2026-12-08")))
        self.assertIn("確認日時だけなので前回のまま", self.run_main())
        self.assertEqual(self.read("source/prices.json"), old)

    def test_clock_only_change_that_moves_a_period_tab_is_kept(self):
        # G1-conv-01: 初日に取った店 1 と前の期間に取った店 2 を、12/5 に確かめ直した。どの店の中身も変わっていない
        old = document([record(1, jst("2026-12-04", 10, 50)), record(2, jst("2026-12-02")), record(3, jst("2026-12-03"))], jst("2026-12-04"))
        self.commit(**{"source/prices.json": old})
        new = document([record(1, jst("2026-12-05", 5)), record(2, jst("2026-12-05", 5)), record(3, jst("2026-12-03"))], jst("2026-12-05", 5))
        self.write("source/prices.json", new)
        out = self.run_main()
        self.assertIn("期間タブ", out)
        self.assertNotIn("前回のまま", out)
        self.assertEqual(self.read("source/prices.json"), new)
        # 残した記録は、取得の決まりで今日の期間（12/4〜12/17）に表が置ける
        self.assertEqual([u.live_tab(shop) for shop in new["shops"][:2]], [(1, None), (1, None)])

    def test_clock_only_change_on_a_first_day_is_reverted(self):
        old = document([record(1, jst("2026-12-02")), record(2, jst("2026-12-03"))], jst("2026-12-03"))
        self.commit(**{"source/prices.json": old})
        self.write("source/prices.json", document([record(1, jst("2026-12-04", 5, 10)), record(2, jst("2026-12-03"))], jst("2026-12-04", 5, 10)))
        self.assertIn("確認日時だけなので前回のまま", self.run_main())
        self.assertEqual(self.read("source/prices.json"), old)

    def test_other_sources_are_reverted_as_before(self):
        # ジャンカラ以外は今までどおり（期間タブの形をした記録があっても見ない）
        old = document([record(1, jst("2026-12-04", 10, 50))], jst("2026-12-04"))
        self.commit(**{"source/chain_prices.json": old})
        self.write("source/chain_prices.json", document([record(1, jst("2026-12-05", 5))], jst("2026-12-05", 5)))
        self.assertIn("確認日時だけなので前回のまま", self.run_main())
        self.assertEqual(self.read("source/chain_prices.json"), old)

    def test_real_change_is_kept_as_before(self):
        old = document([record(1, jst("2026-12-05"))], jst("2026-12-05"))
        self.commit(**{"source/prices.json": old})
        new = document([record(1, jst("2026-12-08"), price=120)], jst("2026-12-08"))
        self.write("source/prices.json", new)
        self.assertEqual(self.run_main(), "")
        self.assertEqual(self.read("source/prices.json"), new)

    def test_untouched_file_does_not_load_the_crawl(self):
        # 取得していない回（ほかのワークフロー）は、期間タブの判定（取得のスクリプトの読み込み）をしない
        old = document([record(1, jst("2026-12-04", 10, 50))], jst("2026-12-04"))
        self.commit(**{"source/prices.json": old})
        with mock.patch.object(select_changes, "tabs_moved", side_effect=AssertionError("呼ばれた")):
            self.assertIn("確認日時だけなので前回のまま", self.run_main())

    def test_failure_of_the_tab_rule_keeps_the_file_with_a_warning(self):
        old = document([record(1, jst("2026-12-05"))], jst("2026-12-05"))
        self.commit(**{"source/prices.json": old})
        new = document([record(1, jst("2026-12-08"))], jst("2026-12-08"))
        self.write("source/prices.json", new)
        with mock.patch.object(select_changes, "tabs_moved", side_effect=RuntimeError("boom")):
            out = self.run_main()
        self.assertIn("::warning::", out)
        self.assertEqual(self.read("source/prices.json"), new)


if __name__ == "__main__":
    unittest.main()
