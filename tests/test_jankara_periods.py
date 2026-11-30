"""ジャンカラの期間ごとの料金タブ（2026-11-30 の公式ページ）を読む。"""
import sys
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import publish  # noqa: E402
import update_prices as u  # noqa: E402
import validate_data  # noqa: E402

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


    def test_fixed_record_is_not_flagged_against_tripled_one(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
        tripled = dict(shop, regular=shop["regular"] * 3, solo=shop["solo"] * 3)
        issues = []
        validate_data._jankara(shop, tripled, "4", issues)
        self.assertEqual(issues, [])
        # 繰り返しでない本当の欠落は今までどおり見つける
        issues = []
        validate_data._jankara(dict(shop, regular=shop["regular"][:1]), tripled, "4", issues)
        self.assertIn("4: 料金セルが大量に欠落", issues)


    def test_validator_checks_period_tables(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
        issues = []
        validate_data._jankara(shop, None, "4", issues)
        self.assertEqual(issues, [])
        bad = dict(shop, period_tables=[dict(p) for p in shop["period_tables"]])
        bad["period_tables"][2]["to"] = "2027-02-30"
        bad["period_tables"][1]["regular"] = []
        issues = []
        validate_data._jankara(bad, None, "4", issues)
        self.assertIn("4.period_tables[2]: 日付が不正 '2027-02-30'", issues)
        self.assertIn("4.period_tables[1]: 通常料金がすべて欠損", issues)


    def test_address_prefers_full_ldjson(self):
        html = (ROOT / "tests" / "fixtures" / "jankara_shop226_two_ldjson_20261130.html").read_text(encoding="utf-8")
        shop = u.parse_shop(226, html, date(2026, 11, 30))
        self.assertEqual(shop["prefecture"], "福岡県")
        self.assertTrue(shop["address"].startswith("福岡県福岡市中央区西中洲11-5"), shop["address"])
        self.assertIsNotNone(shop["lat"])
        issues = []
        validate_data._location(shop, "226", issues)
        self.assertEqual(issues, [])


if __name__ == "__main__":
    unittest.main()
