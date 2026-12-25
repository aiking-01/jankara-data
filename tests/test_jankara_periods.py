"""ジャンカラの期間ごとの料金タブ（2026-11-30・2026-12-02 の公式ページ）を読む。"""
import copy
import json
import re
import sys
import unicodedata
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


# 2026-12-02 に取った公式ページ（タブの形の違う 5 店）。期間タブは 3 つ（12/3 まで・12/4〜12/17・12/18〜1/3）
PAGES_1202 = {
    262: "jankara_shop262_24h_nosolo_20261202.html",   # 24 時間営業・1 名様の欄なし
    277: "jankara_shop277_nosolo_20261202.html",       # 1 名様の欄なし
    115: "jankara_shop115_weekday_hours_20261202.html",  # 平日だけ営業時間が違う
    253: "jankara_shop253_super_20261202.html",        # スーパージャンカラ（div.sjkprice の表）
    68: "jankara_shop68_packs_20261202.html",          # パックの多い店
}
DAY_1202 = date(2026, 12, 2)
V2_ONLY = {"period_tables", "unperiod_tables", "alert_texts", "soft_drink_included"}


def page_1202(number):
    return (ROOT / "tests" / "fixtures" / PAGES_1202[number]).read_text(encoding="utf-8")


class Pages20261202Test(unittest.TestCase):
    NOTICE = "12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。"
    RESUME = "※1月4日以降は通常料金です。"

    def test_super_jankara_tables_are_read_per_tab(self):
        # スーパージャンカラの表は <table> でなく div.sjkprice。期間タブの中にあるので、タブごとの通常料金にする
        # （タブに入れないと、どのタブにも通常料金が無く、3 つのタブの表が全部「期間の外」に入っていた）
        shop = u.parse_shop(253, page_1202(253), DAY_1202)
        self.assertEqual([[t["band"] for t in p["regular"]] for p in shop["period_tables"]],
                         [["昼", "夜", "深夜", "朝フリータイム"]] * 3)
        self.assertEqual([len(p["solo"]) for p in shop["period_tables"]], [4, 0, 0])
        self.assertEqual(shop["unperiod_tables"], {"regular": [], "solo": []})
        # v2 の regular は今日の期間の 4 表（3 つのタブの写しを並べない）
        self.assertEqual(shop["regular"], shop["period_tables"][0]["regular"])
        first = shop["regular"][0]["plans"][0]
        self.assertEqual((first["name"], first["hours"], first["days"][0]["prices"]["学生会員"]), ("30分", "8時～19時", 280))

    def test_super_jankara_passes_the_validator(self):
        shop = u.parse_shop(253, page_1202(253), DAY_1202)
        shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
        issues = []
        validate_data._jankara(shop, None, "253", issues)
        self.assertEqual(issues, [])

    def test_pages_read_the_tabs_and_the_notice(self):
        spans = [(None, "2026-12-03"), ("2026-12-04", "2026-12-17"), ("2026-12-18", "2027-01-03")]
        for number in PAGES_1202:
            with self.subTest(number=number):
                shop = u.parse_shop(number, page_1202(number), DAY_1202)
                self.assertEqual([(p["from"], p["to"]) for p in shop["period_tables"]], spans)
                self.assertTrue(all(p["regular"] for p in shop["period_tables"]))
                # 253 番は「です」の「で」が分解された字（て＋濁点 U+3099）。v3 の変換は NFKC で読む
                self.assertEqual([unicodedata.normalize("NFKC", t) for t in shop["alert_texts"]],
                                 [unicodedata.normalize("NFKC", t) for t in (self.NOTICE, self.RESUME)])
                # 期間タブの中の表を regular に重ねない（今日の期間の表と、期間の外の表だけ）
                self.assertEqual(len(shop["regular"]),
                                 len(shop["period_tables"][0]["regular"]) + len(shop["unperiod_tables"]["regular"]))
                # v2 の公開には新しい欄が出ない
                self.assertFalse(V2_ONLY & set(publish.compact_shop(shop, 0)))
                shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
                issues = []
                validate_data._jankara(shop, None, str(number), issues)
                self.assertEqual(issues, [])

    # G1-conv-01: 取得は tables_at（表の変わった時刻）を付けない（v3 の変換は期間の初日の記録に表を置かないので、要らない）。
    # 付けていれば v2 の公開に出てしまう（publish.py は外さない）ので、取得した記録にも公開にも無いことを確かめる
    def test_crawl_does_not_add_tables_at(self):
        shop = u.parse_shop(253, page_1202(253), DAY_1202)
        u.stamp(shop, None, 1796185081)
        self.assertNotIn("tables_at", shop)
        self.assertNotIn("tables_at", publish.compact_shop(shop, 0))
        # r7 G2-conv-05: 前の版の取得が付けた欄が記録に残っていても、配信 v2 には出さない
        self.assertNotIn("tables_at", publish.compact_shop({**shop, "tables_at": 1}, 0))

    def test_v3_fixture_is_what_the_parser_reads(self):
        # tests/fixtures/v3/jankara/period_tabs_shops_20261202.json（v3 の変換の試験の入力）は、この 5 ページを
        # parse_shop で読んだものに、取得の記録（checked_at など）を足したもの
        fixture = json.loads((ROOT / "tests" / "fixtures" / "v3" / "jankara" / "period_tabs_shops_20261202.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(sorted(fixture), sorted(str(n) for n in PAGES_1202))
        for number in PAGES_1202:
            with self.subTest(number=number):
                record = dict(fixture[str(number)])
                for key in ("checked_at", "changed_at", "missing_strike", "closed"):
                    record.pop(key)
                self.assertEqual(record, json.loads(json.dumps(u.parse_shop(number, page_1202(number), DAY_1202))))


def _with_solo_content(number, inner_html):
    """1 つ目の 1 名様のタブ（data-hk-content="1"）の中身を inner_html にした 2026-12-02 のページ"""
    from bs4 import BeautifulSoup
    soup = BeautifulSoup(page_1202(number), "html.parser")
    content = soup.select_one('.HitokaraPriceTab-content[data-hk-content="1"]')
    content.clear()
    content.append(BeautifulSoup(inner_html, "html.parser"))
    return str(soup), soup


class SoloTabTablesTest(unittest.TestCase):
    """CJ-04: 1 名様のタブの中の表。div.sjkprice も読み、表らしいものがあるのに読めないタブは「読めていない」と記録する"""

    def test_super_jankara_table_in_the_solo_tab_is_read(self):
        from bs4 import BeautifulSoup
        original = BeautifulSoup(page_1202(253), "html.parser")
        sjk = original.select_one("#tab1 div.sjkprice")
        html, _ = _with_solo_content(253, str(sjk))
        shop = u.parse_shop(253, html, DAY_1202)
        first = shop["period_tables"][0]
        self.assertEqual(first["solo"], [u.parse_sjk_table(sjk)])
        self.assertNotIn("solo_unread", first)
        # 1 名様のタブの中の表を、期間の外の通常の表に入れない
        self.assertEqual(shop["unperiod_tables"], {"regular": [], "solo": []})
        self.assertEqual(shop["solo"], first["solo"])

    def test_solo_tab_with_an_unreadable_table_is_marked(self):
        for inner in ('<table class="hitokara"><tr><td>30分</td><td>330円</td></tr></table>',
                      '<div class="sjkprice__wrapper"><p>30分 ¥330</p></div>',
                      '<p>1名様 30分 330円</p>'):
            with self.subTest(inner=inner):
                html, _ = _with_solo_content(253, inner)
                shop = u.parse_shop(253, html, DAY_1202)
                first = shop["period_tables"][0]
                self.assertEqual(first["solo"], [])
                self.assertIs(first["solo_unread"], True)
                # 後のタブ（静的には空）は「読めていない」にしない
                self.assertEqual([p.get("solo_unread") for p in shop["period_tables"][1:]], [None, None])
                # v2 の公開には新しい欄が出ない（period_tables ごと外す）
                self.assertFalse(V2_ONLY & set(publish.compact_shop(shop, 0)))
                self.assertNotIn("solo_unread", json.dumps(publish.compact_shop(shop, 0)))
                # 検査（validate_data）は印のある記録も通す
                shop.update({"checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False})
                issues = []
                validate_data._jankara(shop, None, "253", issues)
                self.assertEqual(issues, [])

    def test_empty_solo_tabs_are_not_marked(self):
        # 1 名様の欄が無い店（262）・後のタブが空の店は印を付けない（v2 の入力と changed_at の比較を変えない）
        for number in PAGES_1202:
            with self.subTest(number=number):
                shop = u.parse_shop(number, page_1202(number), DAY_1202)
                self.assertFalse(any("solo_unread" in p for p in shop["period_tables"]))
        html, _ = _with_solo_content(253, '<p>1名様料金は通常料金と同じです。</p>')
        self.assertFalse(any("solo_unread" in p for p in u.parse_shop(253, html, DAY_1202)["period_tables"]))


class OldSourceShapeTest(unittest.TestCase):
    def test_publish_of_the_current_source_is_unchanged(self):
        # source/prices.json のうち、期間タブを読む前の形の記録（period_tables が無い）は、公開する日の表の選び直しで変わらない。
        # 期間タブを読んだ記録（2026-12-02 の巡回から入り始めた）は、日によって表が変わるのが正しいので外す
        path = ROOT / "source" / "prices.json"
        if not path.exists():
            self.skipTest("source/prices.json が無い")
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["shops"] = [shop for shop in doc["shops"] if "period_tables" not in shop]
        if not doc["shops"]:
            self.skipTest("期間タブを読む前の形の記録がもう無い")
        before = publish.json_bytes(publish.compact(copy.deepcopy(doc)))
        for now in (1796310000, 1797433200):  # 2026-12-04 00:00 JST・2026-12-17 00:00 JST
            self.assertEqual(publish.json_bytes(publish.compact(publish.with_todays_periods(copy.deepcopy(doc), now))), before)


UNREAD_TABLE = """<div class="price_table_area"><table class="price_table"><thead><tr class="price_name">
<th colspan="2" class="price_title">昼<br><span>ドリンク飲み放題</span></th>
<th class="price_width attribute brw">会員</th><th class="price_width attribute">一般</th></tr></thead>
<tr class="btg"><td rowspan="2" class="price_time"> 30分 <p>10時～19時</p> </td><td class="wd">平日</td>
<td class="price brg">¥<span class="fontPrice">410</span></td><td class="price">¥<span class="fontPrice">630</span></td></tr>
<tr class=""><td class="hd">金土日祝祝前</td>
<td class="price bgHdp brg">¥<span class="fontPrice">700</span></td><td class="price bgHdp">¥<span class="fontPrice">950</span></td></tr>
<tr class="btg"><td rowspan="2" class="price_time"> 夕方フリータイム <p>16時～21時</p> <p>最終受付<br>19時</p> </td><td class="wd">平日</td>
<td class="price brg">¥<span class="fontPrice">1,980</span></td><td class="price">¥<span class="fontPrice">2,530</span></td></tr>
<tr class=""><td class="hd">HD_LABEL</td>
<td class="price bgHdp brg">¥<span class="fontPrice">3,960</span></td><td class="price bgHdp">¥<span class="fontPrice">4,460</span></td></tr>
</table><p class="price_note">※土曜日の夕方フリータイムは実施しておりません。</p></div>"""


class UnreadDayRowsTest(unittest.TestCase):
    """2026-12-05: なんば本店（96）・四条大宮駅前店（187）の 1 名様の表で、「夕方フリータイム」の 2 行目の曜日の欄が空だった
    （公式のページの側。通常の表の同じプランは「金日祝祝前」）。検査が店ごと外し、配布済みのアプリから店が消えた。
    曜日を推測で埋めず、行を読まずに印を付け、配信 v2 ではそのプランを通常・1 名様の両方から外す。v3 の変換は店を不明にする"""

    @staticmethod
    def table(label=""):
        from bs4 import BeautifulSoup
        return u.parse_table(BeautifulSoup(UNREAD_TABLE.replace("HD_LABEL", label), "html.parser").table)

    def shop(self, *, regular_label="金日祝祝前", solo_label=""):
        return {"id": 96, "name": "なんば本店", "prefecture": "大阪府", "address": "大阪府大阪市中央区難波千日前12-28",
                "lat": 34.66, "lng": 135.50, "url": "https://jankara.ne.jp/shop/96/", "alerts": ["年末年始"],
                "regular": [self.table(regular_label)], "solo": [self.table(solo_label)],
                "checked_at": 1, "changed_at": 0, "missing_strike": 0, "closed": False}

    def test_row_with_an_empty_day_is_not_read_and_the_plan_is_marked(self):
        table = self.table("")
        self.assertEqual([plan["name"] for plan in table["plans"]], ["30分", "夕方フリータイム"])
        self.assertNotIn("unread_days", table["plans"][0])
        self.assertEqual(table["plans"][1]["unread_days"], 1)
        self.assertEqual(table["plans"][1]["days"], [{"day": "平日", "prices": {"会員": 1980, "一般": 2530}}])
        # 曜日の書いてある表は今までどおり（印を付けない）
        full = self.table("金日祝祝前")
        self.assertNotIn("unread_days", json.dumps(full))
        self.assertEqual([day["day"] for day in full["plans"][1]["days"]], ["平日", "金日祝祝前"])
        # 空白・改行だけの欄も空
        self.assertEqual(self.table(" \n&nbsp; ")["plans"][1]["unread_days"], 1)

    def test_super_jankara_column_with_an_empty_day_is_not_read(self):
        from bs4 import BeautifulSoup
        section = BeautifulSoup(page_1202(253), "html.parser").select_one("#tab1 div.sjkprice")
        before = u.parse_sjk_table(section)
        self.assertNotIn("unread_days", json.dumps(before))
        course = section.select(".sjkprice__wrapper--course")[0]
        cells = course.select(".sjkprice__cell--blue, .sjkprice__cell--pink")
        self.assertGreaterEqual(len(cells), 2)
        cells[-1].string = ""
        after = u.parse_sjk_table(section)
        self.assertEqual(after["plans"][0]["unread_days"], 1)
        # 残った曜日の金額は、元の同じ曜日の金額のまま（列がずれない）
        self.assertEqual(after["plans"][0]["days"], before["plans"][0]["days"][:-1])
        self.assertEqual(after["plans"][1:], before["plans"][1:])

    def test_validator_accepts_the_marked_plan_and_rejects_a_broken_mark(self):
        shop = self.shop()
        issues = []
        validate_data._jankara(shop, None, "96", issues)
        self.assertEqual(issues, [])
        # 行が 1 つも残らないプランも、印があれば通す（v2 では外れ、v3 は不明）。印が無ければ今までどおり止める
        empty = copy.deepcopy(shop)
        empty["solo"][0]["plans"][1]["days"] = []
        issues = []
        validate_data._jankara(empty, None, "96", issues)
        self.assertEqual(issues, [])
        del empty["solo"][0]["plans"][1]["unread_days"]
        issues = []
        validate_data._jankara(empty, None, "96", issues)
        self.assertTrue(any("曜日料金が空" in issue for issue in issues), issues)
        for bad in (0, -1, 21, True, "1", 1.0, [1]):
            with self.subTest(bad=bad):
                broken = copy.deepcopy(shop)
                broken["solo"][0]["plans"][1]["unread_days"] = bad
                issues = []
                validate_data._jankara(broken, None, "96", issues)
                self.assertTrue(any("unread_days が不正" in issue for issue in issues), issues)

    def test_v2_drops_the_plan_from_both_tables(self):
        shop = self.shop()
        out = jankara_periods.without_unread_plans(shop)
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["regular"]], [["30分"]])
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["solo"]], [["30分"]])
        self.assertEqual(out["alerts"], ["一部のプラン未掲載", "年末年始"])
        self.assertNotIn("unread_days", json.dumps(out))
        # 元の記録は書き換えない（元データに印を残す）
        self.assertEqual(shop["solo"][0]["plans"][1]["unread_days"], 1)
        self.assertEqual(len(shop["regular"][0]["plans"]), 2)
        # 通常の表の側に印があっても、両方から外す。プランが残らない表は表ごと外す
        other = self.shop(regular_label="", solo_label="金日祝祝前")
        other["solo"][0]["plans"] = other["solo"][0]["plans"][1:]
        out = jankara_periods.without_unread_plans(other)
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["regular"]], [["30分"]])
        self.assertEqual(out["solo"], [])
        # 名前が同じでも時間帯の違うプランは外さない
        apart = self.shop()
        apart["regular"][0]["plans"][1]["hours"] = "17時～22時"
        out = jankara_periods.without_unread_plans(apart)
        self.assertEqual([plan["name"] for plan in out["regular"][0]["plans"]], ["30分", "夕方フリータイム"])
        self.assertEqual([plan["name"] for plan in out["solo"][0]["plans"]], ["30分"])

    def test_v2_drops_the_plan_with_an_unreadable_day_label(self):
        # 2026-12-25 のなんば本店: 1 名様の 2 行目が「金日祝前祝通」。アプリの v2 は、読めない表記の日に平日の金額を推定として出す
        shop = self.shop(solo_label="金日祝前祝通")
        self.assertNotIn("unread_days", json.dumps(shop))
        out = jankara_periods.without_unread_plans(shop)
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["regular"]], [["30分"]])
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["solo"]], [["30分"]])
        self.assertEqual(out["alerts"], ["一部のプラン未掲載", "年末年始"])
        self.assertEqual(len(shop["solo"][0]["plans"]), 2)
        # アプリが読める表記の店は、渡した記録のまま
        for label in ("金日祝祝前", "金土日祝祝前", "日祝", "土"):
            with self.subTest(label=label):
                same = self.shop(solo_label=label)
                self.assertIs(jankara_periods.without_unread_plans(same), same)
        # 曜日の欄の無い表（全日同じ料金）は 1 行だけの「全日」。アプリが読めるので残す。ほかの行と並ぶ「全日」は決められないので外す
        every = self.shop(solo_label="金日祝祝前")
        for kind in ("regular", "solo"):
            for plan in every[kind][0]["plans"]:
                plan["days"] = [{**plan["days"][0], "day": "全日"}]
        self.assertIs(jankara_periods.without_unread_plans(every), every)
        mixed = self.shop(solo_label="全日")
        self.assertEqual([plan["name"] for plan in jankara_periods.without_unread_plans(mixed)["solo"][0]["plans"]], ["30分"])

    def test_position_compare_skips_marked_plans(self):
        # r12 の B-1: 1 行目の曜日の欄が空だと、後ろの行が前に詰まる。位置ごとの比べが平日と休日の金額を比べて店を外さないこと
        def shop_with(days, unread=None, other=1000):
            plan = {"name": "夕方フリータイム", "hours": "16時～21時", "last_entry": "", "days": days}
            if unread:
                plan["unread_days"] = unread
            table = {"band": "昼", "customers": ["会員", "一般"], "note": "", "plans": [
                {"name": "昼フリータイム", "hours": "10時～19時", "last_entry": "",
                 "days": [{"day": "平日", "prices": {"会員": other, "一般": other + 50}}]}, plan]}
            return {**self.shop(), "regular": [table], "solo": []}

        weekday = {"day": "平日", "prices": {"会員": 400, "一般": 450}}
        holiday = {"day": "金土日祝祝前", "prices": {"会員": 2000, "一般": 2100}}
        full, shifted = shop_with([weekday, holiday]), shop_with([holiday], unread=1)
        for new, old in ((shifted, full), (full, shifted)):  # 印が付いた回・公式の表が直った回
            issues = []
            validate_data._jankara(new, old, "96", issues)
            self.assertEqual(issues, [])
        # 印の無いプランは今までどおり比べる（印のあるプランがあっても、ほかのプランの急騰・急落は止める）
        for new, old, word in ((shop_with([holiday], unread=1, other=3500), full, "急騰"),
                               (shop_with([holiday], unread=1), shop_with([weekday, holiday], other=4400), "急落")):
            issues = []
            validate_data._jankara(new, old, "96", issues)
            self.assertTrue(any(word in issue for issue in issues), issues)
        # 印の無い記録どうしの位置のずれは、今までどおり止める
        issues = []
        validate_data._jankara(shop_with([holiday]), full, "96", issues)
        self.assertTrue(any("急騰" in issue for issue in issues), issues)

    def test_later_period_without_solo_tables_still_drops_the_plan(self):
        # 12/18 以降: 1 名様のタブが空の期間は、直前の期間の 1 名様の表（印つき）を使う。その日の通常の表からも同じプランを外す
        tabbed = self.shop()
        later = [self.table("金日祝祝前")]
        tabbed["period_tables"] = [{"label": "12/17まで の料金", "from": None, "to": "2026-12-17",
                                    "regular": tabbed["regular"], "solo": tabbed["solo"]},
                                   {"label": "12/18〜1/3 の料金", "from": "2026-12-18", "to": "2027-01-03",
                                    "regular": later, "solo": []}]
        tabbed["unperiod_tables"] = {"regular": [], "solo": []}
        dec20 = 1797692400  # 2026-12-20 00:00 JST
        out = publish.compact(publish.with_todays_periods({"updated_at": 0, "shops": [copy.deepcopy(tabbed)]}, dec20))["shops"][0]
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["regular"]], [["30分"]])
        self.assertEqual([[plan["name"] for plan in table["plans"]] for table in out["solo"]], [["30分"]])
        self.assertIn("一部のプラン未掲載", out["alerts"])
        # 公開する日の表に印が無ければ（印は後の期間タブにだけある）、その日の出力は印の無い記録と同じ
        future = self.shop(solo_label="金日祝祝前")
        future["period_tables"] = [{"label": "12/17まで の料金", "from": None, "to": "2026-12-17",
                                    "regular": future["regular"], "solo": future["solo"]},
                                   {"label": "12/18〜1/3 の料金", "from": "2026-12-18", "to": "2027-01-03",
                                    "regular": [self.table("")], "solo": []}]
        future["unperiod_tables"] = {"regular": [], "solo": []}
        dec10 = 1796828400
        got = publish.compact(publish.with_todays_periods({"updated_at": 0, "shops": [copy.deepcopy(future)]}, dec10))["shops"][0]
        self.assertEqual(publish.json_bytes(got), publish.json_bytes(publish.compact_shop(
            jankara_periods.for_publish(copy.deepcopy(future), date(2026, 12, 10)), 0)))
        self.assertNotIn("一部のプラン未掲載", got["alerts"])

    def test_fetch_lists_the_shops_with_unread_rows(self):
        marked, plain = self.shop(), self.shop(solo_label="金日祝祝前")
        deep = self.shop(solo_label="金日祝祝前")
        deep["period_tables"] = [{"label": "x", "from": None, "to": "2026-12-17", "regular": [self.table("")], "solo": []}]
        self.assertEqual(u.unread_day_shops({96: marked, 4: plain, 187: deep}), [96, 187])

    def test_unmarked_shop_is_returned_as_it_is(self):
        shop = self.shop(solo_label="金日祝祝前")
        self.assertIs(jankara_periods.without_unread_plans(shop), shop)
        for number in PAGES_1202:
            with self.subTest(number=number):
                parsed = u.parse_shop(number, page_1202(number), DAY_1202)
                self.assertNotIn("unread_days", json.dumps(parsed))
                self.assertIs(jankara_periods.without_unread_plans(parsed), parsed)

    def test_publish_applies_it_after_choosing_the_tables_of_the_day(self):
        # 期間タブの店: 公開する日の期間の表に印があれば外す。期間タブの無い店も同じ
        tabbed = self.shop()
        tabbed["period_tables"] = [{"label": "12/17まで の料金", "from": None, "to": "2026-12-17",
                                    "regular": tabbed["regular"], "solo": tabbed["solo"]},
                                   {"label": "12/18〜1/3 の料金", "from": "2026-12-18", "to": "2027-01-03",
                                    "regular": [self.table("金日祝祝前")], "solo": []}]
        tabbed["unperiod_tables"] = {"regular": [], "solo": []}
        plain = {**self.shop(), "id": 187, "url": "https://jankara.ne.jp/shop/187/"}
        clean_shop = {**self.shop(solo_label="金日祝祝前"), "id": 4, "url": "https://jankara.ne.jp/shop/4/"}
        doc = {"updated_at": 0, "shops": [tabbed, plain, clean_shop]}
        dec10 = 1796828400  # 2026-12-10 00:00 JST
        out = publish.compact(publish.with_todays_periods(copy.deepcopy(doc), dec10))["shops"]
        for shop in out[:2]:
            self.assertEqual([[plan["name"] for plan in table["plans"]] for table in shop["regular"]], [["30分"]])
            self.assertEqual([[plan["name"] for plan in table["plans"]] for table in shop["solo"]], [["30分"]])
            self.assertIn("一部のプラン未掲載", shop["alerts"])
        self.assertNotIn("unread_days", json.dumps(out))
        # 印の無い店の出力は、この直しの前と同じ
        self.assertEqual(publish.json_bytes(out[2]), publish.json_bytes(publish.compact_shop(copy.deepcopy(clean_shop), 0)))


if __name__ == "__main__":
    unittest.main()
