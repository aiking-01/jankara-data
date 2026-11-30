"""ジャンカラの期間ごとの料金タブ（2026-11-30 の公式ページ）を読む。"""
import sys
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import publish  # noqa: E402
import update_prices as u  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "jankara_shop4_period_tabs_20261130.html"


class PeriodTabsTest(unittest.TestCase):
    def setUp(self):
        self.html = FIXTURE.read_text(encoding="utf-8")

    def test_tabs_are_not_tripled(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        self.assertEqual([t["band"] for t in shop["regular"]], ["昼", "夜", "深夜"])
        self.assertEqual(len(shop["solo"]), 1)

    def test_periods_have_dates(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        spans = [(p["from"], p["to"]) for p in shop["period_tables"]]
        self.assertEqual(spans, [(None, "2026-12-03"), ("2026-12-04", "2026-12-17"), ("2026-12-18", "2027-01-03")])
        # 1 名様料金はタブ 2・3 が空。空は「その期間の表なし」で、ほかの期間の表で埋めない
        self.assertEqual([len(p["solo"]) for p in shop["period_tables"]], [1, 0, 0])

    def test_today_picks_matching_period(self):
        on_dec10 = u.parse_shop(4, self.html, date(2026, 12, 10))
        tab2 = on_dec10["period_tables"][1]
        self.assertEqual(on_dec10["regular"], tab2["regular"])
        self.assertEqual(on_dec10["solo"], [])

    def test_no_period_for_today_is_an_error(self):
        with self.assertRaises(u.PageError):
            u.parse_shop(4, self.html, date(2027, 1, 10))

    def test_labels(self):
        today = date(2026, 11, 30)
        self.assertEqual(u.parse_period_label("1/4から の料金", today), {"label": "1/4から の料金", "from": "2027-01-04", "to": None})
        self.assertEqual(u.parse_period_label("12/18〜1/3 の料金", date(2027, 1, 2))["from"], "2026-12-18")
        for bad in ("年末年始 の料金", "12/4〜12/17まで の料金", "通常料金"):
            with self.assertRaises(u.PageError):
                u.parse_period_label(bad, today)

    def test_v2_publish_drops_period_tables(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        self.assertNotIn("period_tables", publish.compact_shop(shop, 0))


if __name__ == "__main__":
    unittest.main()
