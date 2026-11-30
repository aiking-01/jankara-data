"""ジャンカラの期間ごとの料金タブ（2026-11-30 の公式ページ）を読む。"""
import re
import sys
import unittest
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import jankara_periods  # noqa: E402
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
        tab1, tab2 = on_dec10["period_tables"][:2]
        self.assertEqual(on_dec10["regular"], tab2["regular"])
        # v2 は 1 人だけ不明を表せない。空の期間は直前の期間の 1 名様の表（告知の語は公開のときに足す）
        self.assertEqual(on_dec10["solo"], tab1["solo"])

    def test_publish_reselects_tables_for_the_publish_day(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        tab1, tab2, tab3 = shop["period_tables"]
        on_dec3 = jankara_periods.for_publish(shop, date(2026, 12, 3))
        self.assertEqual(on_dec3["regular"], tab1["regular"])
        self.assertEqual(on_dec3["solo"], tab1["solo"])
        self.assertEqual(on_dec3["alerts"], ["年末年始"])
        on_dec4 = jankara_periods.for_publish(shop, date(2026, 12, 4))
        self.assertEqual(on_dec4["regular"], tab2["regular"])
        self.assertEqual(on_dec4["solo"], tab1["solo"])
        self.assertEqual(on_dec4["alerts"], ["1名様料金未掲載の期間", "年末年始"])
        on_dec18 = jankara_periods.for_publish(shop, date(2026, 12, 18))
        self.assertEqual(on_dec18["regular"], tab3["regular"])
        # 最後の期間の後、取り直すまでは取得した日の表のまま「料金の期間外」を出す
        on_jan4 = jankara_periods.for_publish(shop, date(2027, 1, 4))
        self.assertEqual(on_jan4["regular"], shop["regular"])
        self.assertIn("料金の期間外", on_jan4["alerts"])
        # 期間タブのない店は変えない
        plain = dict(shop, period_tables=None)
        self.assertIs(jankara_periods.for_publish(plain, date(2026, 12, 4)), plain)

    def test_publish_uses_jst_day(self):
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        # 2026-12-03 15:00 UTC = 12-04 00:00 JST
        doc = publish.with_todays_periods({"updated_at": 0, "shops": [shop]}, 1796310000)
        self.assertEqual(doc["shops"][0]["regular"], shop["period_tables"][1]["regular"])
        self.assertNotIn("period_tables", publish.compact(doc)["shops"][0])
        self.assertNotIn("unperiod_tables", publish.compact(doc)["shops"][0])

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


    def test_alert_texts_keep_the_notice_sentences(self):
        # v3 の変換が年末年始の日付を読めるよう、告知の原文を残す（alerts は語だけ）
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        self.assertEqual(shop["alerts"], ["年末年始"])
        self.assertEqual(shop["alert_texts"], [
            "12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。",
            "※1月4日以降は通常料金です。",
        ])
        other = (ROOT / "tests" / "fixtures" / "jankara_shop226_two_ldjson_20261130.html").read_text(encoding="utf-8")
        self.assertEqual(u.parse_shop(226, other, date(2026, 11, 30))["alert_texts"], shop["alert_texts"])
        # 告知のない店（告知の欄が空）は空。表の中の注記（※金・土・祝前日の…）や料金表の見出しは入れない
        bare = re.sub(r'<div class="ex">[^<]*(?:<br>)?</div>', "", self.html)
        self.assertNotIn("年末年始料金", bare)
        plain = u.parse_shop(4, bare, date(2026, 11, 30))
        self.assertEqual(plain["alerts"], [])
        self.assertEqual(plain["alert_texts"], [])

    NOTICE_DIV = '<div class="ex">12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。<br></div>'
    NOTICE = "12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。"

    def test_alert_texts_join_a_sentence_split_by_tags(self):
        # CONVA-01: 告知の文が <br>・<span> や塊の境で切れても、後ろの断片だけを残さず、1 つの文として残す
        self.assertIn(self.NOTICE_DIV, self.html)
        for split in (
            '<div class="ex">12月の金土日、<br>\n\t\t12月21日～1月3日は年末年始料金を適用いたします。<br></div>',
            '<div class="ex"><span>12月の金土日、</span><strong>12月21日～1月3日</strong>は年末年始料金を適用いたします。</div>',
            '<div class="ex">12月の金土日、</div>\n<div class="ex">12月21日～1月3日は年末年始料金を適用いたします。</div>',
        ):
            shop = u.parse_shop(4, self.html.replace(self.NOTICE_DIV, split), date(2026, 11, 30))
            self.assertEqual(shop["alert_texts"], [self.NOTICE, "※1月4日以降は通常料金です。"], split)
            self.assertEqual(shop["alerts"], ["年末年始"])

    def test_alert_texts_keep_notices_with_other_names(self):
        # CONVA-06: 告知の語（ALERT_WORDS）に無い名前の特別料金も残す。v3（readSeasons）は、料金の語か日付のある文を
        # 期間として読み、読めなければ店を不明にする。日付も料金の語も無い文だけを読まない（CONV2-01）
        html = self.html.replace("年末年始料金を適用", "クリスマス料金を適用")
        shop = u.parse_shop(4, html, date(2026, 11, 30))
        self.assertEqual(shop["alerts"], [])
        self.assertEqual(shop["alert_texts"][0], "12月の金土日、12月21日～1月3日はクリスマス料金を適用いたします。")
        # 告知の欄（price-special__txt）の文は、語にかかわらずすべて残す
        boxed = self.html.replace(self.NOTICE_DIV, '<div class="ex">12月24日はクリスマス料金となります。</div>')
        self.assertEqual(u.parse_shop(4, boxed, date(2026, 11, 30))["alert_texts"],
                         ["12月24日はクリスマス料金となります。", "※1月4日以降は通常料金です。"])
        # 料金の欄の、告知の欄の外にある文は今までどおり（1 名様の追加料金の案内などは入れない）
        self.assertNotIn("1名様は追加料金が発生する時間帯がございます。", shop["alert_texts"])

    def test_alert_texts_keep_long_and_plain_sentences_in_the_box(self):
        # CONV2-01: 告知の欄の文は、料金の語が無くても（日付つきの休止・閉店の告知）、300 字を超えても黙って落とさない
        plain = "12月24日・25日はフリータイムのご利用を休止いたします。"
        long = "12月24日は" + "ご" * 300 + "休止いたします。"
        self.assertGreater(len(long), 300)
        html = self.html.replace(self.NOTICE_DIV, f'<div class="ex">{plain}</div><div class="ex">{long}</div>')
        self.assertEqual(u.parse_shop(4, html, date(2026, 11, 30))["alert_texts"],
                         [plain, long, "※1月4日以降は通常料金です。"])

    def test_alert_texts_are_none_when_the_price_section_is_not_read(self):
        # M1SILENT-02: 料金の欄（id="price"）が無い・告知が欄の外に移った店は、告知を読めていない（None）。
        # 「告知なし」（空のリスト）にしない。v2 の alerts は今までどおり
        self.assertEqual(self.html.count('id="price"'), 1)
        no_section = u.parse_shop(4, self.html.replace('id="price"', 'id="price-moved"'), date(2026, 11, 30))
        self.assertIsNone(no_section["alert_texts"])
        self.assertEqual(no_section["alerts"], [])
        self.assertTrue(no_section["regular"])
        moved = self.html.replace(self.NOTICE_DIV, "").replace("</body>", self.NOTICE_DIV + "</body>")
        shop = u.parse_shop(4, moved, date(2026, 11, 30))
        self.assertIsNone(shop["alert_texts"])
        self.assertEqual(shop["alerts"], [])
        # コメントの中の「年末年始」（今の公式ページにある）は数えない
        self.assertEqual(u.parse_shop(4, self.html, date(2026, 11, 30))["alert_texts"][0], self.NOTICE)
        # v2 の公開には出ない
        no_section.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
        self.assertNotIn("alert_texts", publish.compact_shop(no_section, 0))

    def test_alert_texts_do_not_change_the_v2_output(self):
        # 配信 v2 の出力（dist/jankara.json.xz の元）は、alert_texts があってもなくてもバイト単位で同じ
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
        without = {key: value for key, value in shop.items() if key != "alert_texts"}
        self.assertIn("alert_texts", shop)
        self.assertNotIn("alert_texts", publish.compact_shop(shop, 0))
        self.assertEqual(publish.json_bytes(publish.compact({"updated_at": 0, "shops": [shop]})),
                         publish.json_bytes(publish.compact({"updated_at": 0, "shops": [without]})))
        self.assertEqual(publish.encode(publish.compact({"updated_at": 0, "shops": [shop]})),
                         publish.encode(publish.compact({"updated_at": 0, "shops": [without]})))

    def test_soft_drink_included_reads_the_sentence(self):
        # 「全プランでソフトドリンクが無料飲み放題」の文がある店は True（v3 の変換が drink_bar: true にする。07 §5）
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        self.assertIs(shop["soft_drink_included"], True)
        other = (ROOT / "tests" / "fixtures" / "jankara_shop226_two_ldjson_20261130.html").read_text(encoding="utf-8")
        self.assertIs(u.parse_shop(226, other, date(2026, 11, 30))["soft_drink_included"], True)
        # 文の途中に改行・タグがあっても読む。文が無い店は False
        broken = self.html.replace("全プランでソフトドリンクが", "全プランで<br>\n ソフトドリンクが")
        self.assertIs(u.parse_shop(4, broken, date(2026, 11, 30))["soft_drink_included"], True)
        plain = self.html.replace("全プランでソフトドリンクが無料飲み放題", "")
        self.assertIs(u.parse_shop(4, plain, date(2026, 11, 30))["soft_drink_included"], False)

    def test_soft_drink_included_does_not_change_the_v2_output(self):
        # 配信 v2 の出力は、soft_drink_included があってもなくてもバイト単位で同じ
        shop = u.parse_shop(4, self.html, date(2026, 11, 30))
        shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
        without = {key: value for key, value in shop.items() if key != "soft_drink_included"}
        self.assertNotIn("soft_drink_included", publish.compact_shop(shop, 0))
        self.assertEqual(publish.encode(publish.compact({"updated_at": 0, "shops": [shop]})),
                         publish.encode(publish.compact({"updated_at": 0, "shops": [without]})))


if __name__ == "__main__":
    unittest.main()
