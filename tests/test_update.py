"""Offline parser and safety tests for the standalone data collector."""
import importlib.util
import json
import re
import sys
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "update.py"
spec = importlib.util.spec_from_file_location("karaoke_update", SCRIPT)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)


class ParsingTests(unittest.TestCase):
    def test_jankara_regular_price_and_location(self):
        html = """
        <h1 class="shopinfo__heading">ジャンカラ テスト店</h1>
        <script type="application/ld+json">{
          "address": {"addressRegion": "大阪府", "streetAddress": "大阪市中央区"},
          "geo": {"latitude": 34.66, "longitude": 135.50}
        }</script>
        <section id="price"><div class="price_table_area">
          <table class="price_table"><tr><th class="price_title">昼</th>
          <th class="attribute">会員</th><th class="attribute">一般</th></tr>
          <tr><td class="price_time">30分<p>10:00～18:00</p></td>
              <td class="wd">平日</td><td class="price">300円</td>
              <td class="price">400円</td></tr></table>
        </div>年末年始は特別料金</section>
        """
        parsed = module.parse_jankara(123, html)
        self.assertEqual(parsed["id"], 123)
        self.assertEqual(parsed["regular"][0]["plans"][0]["days"][0]["prices"]["会員"], 300)
        self.assertEqual(parsed["prefecture"], "大阪府")
        self.assertIn("年末年始", parsed["alerts"])

    def test_invalid_jankara_rejected(self):
        with self.assertRaises(ValueError):
            module.parse_jankara(2, "<html><title>Maintenance</title></html>")

    def test_address_and_big_echo_name_are_normalized(self):
        shop = module.shop_data("x", "x-1", "店", "〒100-0001 東京都千代田区１−２ センタービル", 35, 139, "https://example.test/")
        self.assertEqual("東京都千代田区1-2センタービル", shop["address"])

        class Response:
            def raise_for_status(self):
                pass

            def json(self):
                return {"items": [{"key": "1", "name": "カラオケ ミューズ＆ビッグエコー 与次郎店", "address": "鹿児島県",
                                   "latitude": 31.5, "longitude": 130.5}]}

        with mock.patch.object(module, "request", return_value=Response()), mock.patch.object(module.time, "sleep"):
            self.assertEqual("ミューズ＆ビッグエコー 与次郎店", module.be_shops(None, 0)[0]["name"])

    def test_non_japanese_coordinate_rejected(self):
        self.assertIsNone(module.shop_data("ビッグエコー", "be-test", "Test", "", 0, 0, "https://example.test"))
        self.assertEqual(
            module.shop_data("ビッグエコー", "be-1", "店", "大阪府大阪市", 34.7, 135.5, "https://shop.big-echo.jp/map/1")["prefecture"],
            "大阪府",
        )

    def test_parallel_jankara_preserves_shop_order_and_stopping_rule(self):
        import tempfile
        from unittest.mock import patch

        class Response:
            def __init__(self, shop_id):
                self.status_code = 200 if shop_id in (1, 3) else 404
                self.text = "fixture"

            def raise_for_status(self):
                if self.status_code >= 400 and self.status_code != 404:
                    raise AssertionError("Unexpected status")

        def fake_request(session, url, redirect=False):
            number = int(url.rstrip("/").rsplit("/", 1)[1])
            return Response(number)

        def fake_parse(number, markup):
            return {
                "id": number, "name": f"shop-{number}",
                "regular": [{"plans": [{"days": [{"prices": {"会員": 100}}]}]}],
                "solo": [], "closed": False,
            }

        with tempfile.TemporaryDirectory() as location:
            with patch.object(module, "DATA", Path(location)), \
                 patch.object(module, "request", side_effect=fake_request), \
                 patch.object(module, "worker_session", return_value=object()), \
                 patch.object(module, "parse_jankara", side_effect=fake_parse), \
                 patch.object(module, "RequestPacer"):
                succeeded = module.update_jankara(start=1, end=70, stop_after=3, delay=0.125)

            self.assertTrue(succeeded)
            doc = module.read_json(Path(location) / "prices.json", {})
            self.assertEqual([item["id"] for item in doc["shops"]], [1, 3])
            self.assertTrue(doc["updated_at"])

    def test_skip_retired_sitemap_shop_but_keep_live_shops(self):
        from unittest.mock import patch

        class Page:
            def __init__(self, url):
                self.status_code = 404 if url.endswith("/56") else 200
                self.text = "valid html"

            def raise_for_status(self):
                if self.status_code >= 400:
                    raise AssertionError("404 should be handled before raise_for_status")

        def parse(url, html):
            return {"url": url, "id": url.rsplit("/", 1)[-1]}

        urls = ["https://karaokekan.jp/shop/detail/56"] + [
            f"https://karaokekan.jp/shop/detail/{n}" for n in range(57, 76)
        ]
        with patch.object(module, "request", side_effect=lambda session, url: Page(url)), \
             patch.object(module, "worker_session", return_value=object()), \
             patch.object(module, "RequestPacer"):
            result = module.details(urls, parse, [], object(), 0.2)
        self.assertEqual([s["id"] for s in result], [str(n) for n in range(57, 76)])

    def test_fail_if_most_sitemap_shops_are_unavailable(self):
        from unittest.mock import patch
        class Missing:
            status_code = 404
        urls = [f"https://karaokekan.jp/shop/detail/{n}" for n in range(15)]
        with patch.object(module, "request", return_value=Missing()), \
             patch.object(module, "worker_session", return_value=object()), \
             patch.object(module, "RequestPacer"):
            with self.assertRaisesRegex(ValueError, "Too many unavailable"):
                module.details(urls, lambda u, h: None, [], object(), 0.2)


    def test_new_joysound_shop_and_renovation(self):
        url = "https://shop.joysound.com/shop/joysound-matsuyamaokaido1/"
        markup = """<title>JOYSOUND松山大街道一番町店 | JOYSOUND</title>
        "addressLocality": "松山市大街道", "addressRegion": "愛媛県",
        "streetAddress": "2-4-6 K-10ビル (受付1F)",
        "latitude": "33.8402852", "longitude": "132.7699526" """
        shop = module.parse_joysound(url, markup)
        self.assertEqual(shop["id"], "js-joysound-matsuyamaokaido1")
        self.assertEqual(shop["lat"], 33.840285)
        self.assertIsNone(module.parse_joysound(url, markup.replace("一番町店", "一番町店 リニューアル")))

    def test_cotedazur_xml_directory(self):
        markup = """<root><entry>
        <name>仙台泉店</name><position lat="38.327092" lng="140.883607" />
        <address>〒981-3133&lt;br /&gt;宮城県仙台市泉区泉中央3-2-7</address>
        <page>/branch/detail/10504.html</page></entry></root>"""
        shops = module.parse_cotedazur(markup)
        self.assertEqual(shops[0]["id"], "cd-10504")
        self.assertEqual(shops[0]["address"], "宮城県仙台市泉区泉中央3-2-7")

    def test_round1_only_if_karaoke_facility_is_listed(self):
        url = "https://www.round1.co.jp/shop/tenpo/tochigi-utunomiya.html"
        markup = """<title>【ラウンドワン】ラウンドワンスタジアム 宇都宮店｜店舗紹介</title>
        〒321-0102<br />栃木県宇都宮市江曽島町2072-1 ll=36.540686,139.886893"""
        navigation = '<li><img alt="カラオケ"></li>'
        without = navigation + '<h2>店舗で遊べる施設</h2><p>ボウリング</p><p>お知らせ</p>'
        with_karaoke = navigation + '<h2>店舗で遊べる施設</h2><img alt="カラオケ"><p>お知らせ</p>'
        self.assertIsNone(module.parse_round1(url, markup, without))
        self.assertEqual(module.parse_round1(url, markup, with_karaoke)["id"], "r1-tochigi-utunomiya")

    def test_joysound_uses_lastmod_for_incremental_updates(self):
        from unittest.mock import patch

        url = "https://shop.joysound.com/shop/joysound-new/"
        known = [{"url": url, "id": "js-joysound-new", "modified": "2026-11-03", "reserve": ""}]
        class Response:
            text = f"<loc>{url}</loc><lastmod>2026-11-03</lastmod>"
            def raise_for_status(self):
                pass

        with patch.object(module, "request", return_value=Response()) as fetch:
            result = module.joysound_shops(object(), known, 0.2)
        self.assertEqual(result, known)
        self.assertEqual(fetch.call_count, 1)

    def test_skipped_not_karaoke_facility_is_not_a_failure(self):
        from unittest.mock import patch

        class Response:
            status_code = 200
            text = "example"
            def raise_for_status(self):
                pass

        urls = [f"https://shop.joysound.com/shop/joysound-{n}/" for n in range(12)]
        with patch.object(module, "request", return_value=Response()):
            with patch.object(module, "worker_session", return_value=object()):
                with patch.object(module, "RequestPacer"):
                    shops = module.details(
                        urls,
                        lambda url, markup: None if url.endswith("-0/") else {"url": url},
                        [], object(), 0.2, allow_unlisted=True,
                    )
        self.assertEqual(len(shops), 11)

    def test_reserve_links_come_from_each_official_shop_page(self):
        pages = {
            "まねきねこ": ('<a href="https://reservation.karaokemanekineko.jp/?storeId=669">',
                       "https://reservation.karaokemanekineko.jp/?storeId=669"),
            "カラオケ館": ('<a href="https://liff.line.me/1654959827-EpyGvRJ0/book/oa/@968yujxz/?utm_source=owned_media">',
                      "https://liff.line.me/1654959827-EpyGvRJ0/book/oa/@968yujxz/"),
            "JOYSOUND": ('<a href="https://reserve.joysound.com/reserve/shop_search?prefecture_id=38&amp;location_cd=40">',
                         "https://reserve.joysound.com/reserve/shop_search?prefecture_id=38&location_cd=40"),
            "コート・ダジュール": ('<a href="https://www.hotpepper.jp/strJ000726746/yoyaku/hpds/">',
                           "https://www.hotpepper.jp/strJ000726746/yoyaku/hpds/"),
            "BanBan": ('<a href="https://res-reserve.com/restaurants/banban129743">',
                       "https://res-reserve.com/restaurants/banban129743"),
            "CLUB DAM": ('<a href="https://big-echo.tottokun.com/ownedmedia/ownedmedia_immediately_be/D1Dn8a3HkpBCe9P">',
                         "https://big-echo.tottokun.com/ownedmedia/ownedmedia_immediately_be/D1Dn8a3HkpBCe9P"),
        }
        for chain, (markup, expected) in pages.items():
            self.assertEqual(module.reserve_link(chain, markup), expected, chain)
            self.assertEqual(module.reserve_link(chain, "<a href=\"/reserve/\">"), "", chain)

    def test_utahiroba_reserve_link_is_made_absolute(self):
        url = "https://www.utahiro.com/shops/st_shinjuku/205"
        markup = """<title>新宿三丁目店｜カラオケルーム歌広場</title>
            <iframe src="https://maps?!2d139.70!3d35.69"></iframe>
            >住所</div></div><div><div>東京都新宿区新宿3-1-1</div>
            <a href="/reserve/?store_name=新宿三丁目店">このサイトで予約する</a>"""
        shop = module.parse_utahiroba(url, markup)
        self.assertEqual(shop["reserve"],
                         "https://www.utahiro.com/reserve/?store_name=%E6%96%B0%E5%AE%BF%E4%B8%89%E4%B8%81%E7%9B%AE%E5%BA%97")

    def test_big_echo_reserve_is_asked_only_for_shops_without_one(self):
        from unittest.mock import patch

        class Response:
            def raise_for_status(self):
                pass

            def json(self):
                return {"WEB予約への遷移": "https://big-echo.tottokun.com/ownedmedia/ownedmedia_immediately_be/Yc9JoH3F8cMJEDR"}

        with patch.object(module, "request", return_value=Response()) as fetch:
            pacer = module.RequestPacer(0)
            self.assertEqual(module.be_reserve(object(), "0077", {"reserve": "kept"}, pacer), "kept")
            self.assertEqual(module.be_reserve(object(), "0077", {"id": "be-0077"}, pacer),
                             "https://big-echo.tottokun.com/ownedmedia/ownedmedia_immediately_be/Yc9JoH3F8cMJEDR")
        self.assertEqual(fetch.call_count, 1)

    def test_maneki_page_without_map_link_and_shop_in_preparation(self):
        url = "https://www.karaokemanekineko.jp/locations/yamaguchi/yanai/yanai-store/"
        markup = """<title>柳井店｜カラオケまねきねこ</title>
            "geo": {"@type": "GeoCoordinates", "latitude": 33.962268, "longitude": 132.108396}
            <dt>住所</dt>
            <dd>
                <span>〒742-0031</span><br>
                <span>山口県柳井市南町 4-2-18</span>
            </dd>
            <dt>営業時間</dt><dd><span class="storeDetail__businessHoursRow__time">
                10:00～翌5:00</span></dd>"""
        shop = module.parse_maneki(url, markup)
        self.assertEqual(shop["id"], "mn-yanai-store")
        self.assertEqual(shop["address"], "山口県柳井市南町4-2-18")
        self.assertEqual((shop["lat"], shop["lng"]), (33.962268, 132.108396))
        self.assertIsNone(module.parse_maneki(url, markup.replace("10:00～翌5:00", "準備中")))
        for text in ("平日 9:00～翌5:00 / 土日祝 24時間営業", "月～木 11:00～翌3:00", "全日10時～翌5時"):
            self.assertEqual(module.parse_maneki(url, markup.replace("10:00～翌5:00", text))["hours"], module.normalize(text))
        self.assertEqual(module.parse_maneki(url, markup.replace("10:00～翌5:00", "日によって異なります"))["hours"], "")
        with self.assertRaises(ValueError):
            module.parse_maneki(url, markup.replace("latitude", "x"))

    def test_maneki_hours_keep_the_whole_cell(self):
        """営業時間の欄: <br>・タグをまたいで全部残し、長さで切らない。数字の無い文だけの欄は空。"""
        cell = """<dl><dt>電話番号</dt><dd>03-1234-5678</dd>
            <dt>営業時間</dt><dd><span class="storeDetail__businessHoursRow__time">
                {}</span></dd><dt>定休日</dt><dd>12/31 18:00まで</dd></dl>"""
        long = "平日 9:00～翌5:00、金曜・土曜・祝前日 24時間営業、日曜・祝日 9:00～翌3:00 ※年末年始は営業時間が異なります。12/31は18:00まで、1/1は12:00から"
        notice = "11:00-20:00 ※コラボルームのご予約以外は、アプリ・WEBからのご予約が必要です。前日の18:00までにお願いします"
        for text, expected in (
            ("09:00～翌05:00", None), ("24時間営業", None), ("9:00-23:30", None), (long, None), (notice, None),
            ("【平日】9:00～翌3:00", None), ("(月～木)9:00～翌3:00", None), ("朝9時～翌3時", None), ("通常 9:00～翌3:00", None),
            ("AM9:00～翌5:00", None), ("当面の間 9:00～翌2:00", None), ("※9:00～翌2:00", None), ("９：００～翌５：００", None), ("正午～翌5時", None),
            ("週末 24時間営業 / 平日 9:00～翌3:00", None),
            ("平日 9:00～翌5:00<br>土日祝 9:00～翌3:00", "平日 9:00～翌5:00 土日祝 9:00～翌3:00"),
            ("9:00～翌5:00<br />\n  ※日～木は<b>翌3:00</b>まで", "9:00～翌5:00 ※日～木は 翌3:00 まで"),
            ("9:00～翌5:00</span><span>金土 9:00～翌2:00", "9:00～翌5:00 金土 9:00～翌2:00"),
            ("9:00～<span>翌5:00</span>", "9:00～翌5:00"), ("<!-- 9:00～翌2:00 -->10:00～翌5:00", "10:00～翌5:00"),
            ("10:00&#65374;翌5:00&nbsp;", "10:00～翌5:00"),
            ("日によって異なります", ""), ("日によって異なります。お問い合わせ 03-1234-5678", ""), ("準備中", ""), ("", ""),
        ):
            with self.subTest(text=text):
                self.assertEqual(module.maneki_hours(cell.format(text)), text if expected is None else expected)
        # 欄の終わりのタグが無くても、次の欄までにする。ほかの要素の形（見出しの次の要素）も、その要素の終わりまで
        self.assertEqual(module.maneki_hours("<dt>営業時間<dt>営業時間</dt><dd>9:00～翌5:00<br>金 24時間営業<dt>電話</dt><dd>0120-00-0000"), "9:00～翌5:00 金 24時間営業")
        self.assertEqual(module.maneki_hours("<div>営業時間</div></div><div><div>11:00～</div><div>翌5:00</div></div><p>電話</p>"), "11:00～翌5:00")
        self.assertEqual(module.maneki_hours("<table><tr><th>営業時間</th><td>9:00～翌5:00<br>日 9:00～24:00</td></tr></table>"), "9:00～翌5:00 日 9:00～24:00")
        inner = "<table><tr><th>平日</th><td>9:00～翌5:00</td></tr><tr><th>日</th><td>9:00～24:00</td></tr></table>※12/31は18:00まで"
        for nested in (inner, "<dl><dt>平日</dt><dd>9:00～翌5:00</dd><dt>日</dt><dd>9:00～24:00</dd></dl>※12/31は18:00まで"):
            self.assertEqual(module.maneki_hours(cell.format(nested)), "平日 9:00～翌5:00 日 9:00～24:00 ※12/31は18:00まで")
        self.assertEqual(module.maneki_hours("<p>12:00</p>"), "")
        # 1 つの見出しに欄・段落が続くときは、時短の行を落とさない。次の見出しの欄は混ぜない
        both = "9:00～翌5:00 ※12/31は18:00まで"
        for markup in (
            "<dl><dt>営業時間</dt><dd>9:00～翌5:00</dd>\n<dd>※12/31は18:00まで</dd><dt>電話</dt><dd>03-1234-5678</dd></dl>",
            "<dl><dt>営業時間<dd>9:00～翌5:00<dd>※12/31は18:00まで<dt>定休日<dd>1/1</dl>".replace("<dt>営業時間<dd>", "<dt>営業時間</dt><dd>"),
            "<dt><span>営業時間</span><small>※</small></dt><dd>9:00～翌5:00<br>※12/31は18:00まで</dd>",
            "<h2>営業時間</h2><p>9:00～翌5:00</p><p>※12/31は18:00まで</p><p>電話</p><p>03-1234-5678</p>",
        ):
            with self.subTest(markup=markup):
                self.assertEqual(module.maneki_hours(markup), both)

    def test_maneki_hours_over_the_v3_limit(self):
        """v3 の一覧の上限を超える欄は、店を一覧から外さず、読めない欄だと分かる文（数字があり時刻が無い）にする。"""
        schema = json.loads((Path(module.__file__).resolve().parents[1] / "schema/v3/chains.schema.json").read_text(encoding="utf-8"))
        limit = schema["properties"]["hours"]["maxLength"]
        self.assertEqual(module.HOURS_LIMIT, limit)
        cell = "<dl><dt>営業時間</dt><dd>9:00～翌5:00{}</dd></dl>"
        self.assertEqual(len(module.maneki_hours(cell.format("あ" * (limit - 10)))), limit)
        self.assertEqual(module.maneki_hours(cell.format("あ" * (limit - 9))), module.HOURS_TOO_LONG)
        self.assertRegex(module.HOURS_TOO_LONG, r"\d")
        self.assertNotRegex(module.HOURS_TOO_LONG, r"\d\s*[:：時]")

    def test_maneki_hours_never_drop_later_rows(self):
        """rowspan の表・<div> の並び・終わりのタグの無い欄: 後ろの行も読むか、読めない欄だと分かる文にする。"""
        both = "平日 9:00～翌5:00 日 9:00～24:00"
        phone = "<tr><th>電話</th><td>03-1234-5678</td></tr></table>"
        for markup in (
            f'<table><tr><th rowspan="2">営業時間</th><td>平日 9:00～翌5:00</td></tr><tr><td>日 9:00～24:00</td></tr>{phone}',
            f"<table><tr><th rowspan=2>営業時間</th><td>平日</td><td>9:00～翌5:00<tr><th>日</th><td>9:00～24:00{phone}",
            '<table><tr><td rowspan="2">営業時間</td><td>平日 9:00～翌5:00</td></tr><tr><td>日 9:00～24:00</td></tr><tr><td>定休日</td><td>12/31</td></tr></table>',
            f"<table><tr><th>営業時間</th><td>平日 9:00～翌5:00</td></tr><tr><th>&nbsp;</th><td>日 9:00～24:00</td></tr>{phone}",
            f"<table><tr><th>営業時間</th><td>平日 9:00～翌5:00</td></tr><tr><td>日 9:00～24:00</td></tr>{phone}",
            "<div>営業時間</div><div>平日 9:00～翌5:00</div>\n<div><b>日</b> 9:00～24:00</div><div>定休日</div><div>1/1</div>",
            "<span>営業時間</span><span>平日 9:00～翌5:00</span><br><span>日 9:00～24:00</span><span>電話</span>",
            "<h3>営業時間</h3><p>平日 9:00～翌5:00</p><div>日 9:00～24:00</div><p>電話</p>",
            "<h3>営業時間</h3><p>平日 9:00～翌5:00</p><hr><p>日 9:00～24:00</p><p>電話</p>",
            "<h3>営業時間</h3><p>平日 9:00～翌5:00</p><img src='x.png'><h4>日 9:00～24:00</h4><p>電話</p>",
            "<h3>営業時間</h3><p>平日 9:00～翌5:00</p><p>日 9:00～24:00</p><p>平日フリータイム 10:00～18:00</p>",
            "<dl><dt>営業時間</dt><dd>平日 9:00～翌5:00</dd><dd>日 9:00～24:00</dd><dt>通常料金</dt><dd>10:00～18:00</dd></dl>",
        ):
            with self.subTest(markup=markup):
                self.assertEqual(module.maneki_hours(markup), both)
        # 次の見出しの行は混ぜない
        for row in ("<th>定休日</th><td>12/31</td>", "<td>定休日</td><td>12/31</td>"):
            head = row[1:3]
            self.assertEqual(module.maneki_hours(f"<table><tr><{head}>営業時間</{head}><td>9:00～翌5:00</td></tr><tr>{row}</tr></table>"), "9:00～翌5:00")
        # どこまで欄か決まらない
        for markup in (
            "<dl><dt>営業時間</dt><dd>9:00～翌5:00<br>※12/31は18:00まで",
            "<dl><dt>営業時間</dt><dd><div>9:00～翌5:00</div><div>※12/31は18:00まで</div>",
            "<div>営業時間</div><div>9:00～翌5:00<br>※12/31は18:00まで",
            "<div>営業時間</div><div>9:00～翌5:00</div><div>※12/31は18:00まで",
        ):
            with self.subTest(markup=markup):
                self.assertEqual(module.maneki_hours(markup), module.HOURS_UNREAD)
        self.assertRegex(module.HOURS_UNREAD, r"\d")
        self.assertNotRegex(module.HOURS_UNREAD, r"\d\s*[:：時]")

    def test_maneki_hours_read_day_rows_and_stop_at_other_items(self):
        """曜日だけの要素・空の見出し・「営業時間」だけの行の下も読み、別の項目の時刻は混ぜない。決まらなければ読めない欄の文。"""
        both = "平日 9:00～翌5:00 日曜日 9:00～24:00"
        first, last = "<tr><th>営業時間</th><td>平日 9:00～翌5:00</td></tr>", "<tr><th>電話</th><td>10:00～18:00</td></tr></table>"
        for markup, expected in (
            ("<div>営業時間</div><div>平日</div><div>9:00～翌5:00</div><div></div><div>日曜日</div><div>9:00～24:00</div><div>電話</div>", both),
            ("<div><div>営業時間</div><div>平日 9:00～翌5:00</div></div><div><div>日曜日</div><div>9:00～24:00</div></div>", both),
            ("<p><b>営業時間</b><br>平日 9:00～翌5:00<br>日曜日 9:00～24:00</p><p>電話</p>", both),
            (f'<table><tr><th colspan="2">営業時間</th></tr><tr><th>平日</th><td>9:00～翌5:00</td></tr><tr><th>日曜日</th><td>9:00～24:00</td></tr>{last}', both),
            (f"<table><tr><th>営業時間</th><th>平日</th><td>9:00～翌5:00</td></tr><tr><th></th><th>日曜日</th><td>9:00～24:00</td></tr>{last}", both),
            ("<table><tr><td>営業時間</td><td>平日 9:00～翌5:00</td></tr><tr><td></td><td>日曜日 9:00～24:00</td></tr><tr><td>受付</td><td>10:00</td></tr></table>", both),
            (f"<table>{first}<tr><th>&emsp;</th><td>日曜日 9:00～24:00</td></tr>{last}", both),
            (f"<table>{first}<tr><th><br></th><td>日曜日 9:00～24:00</td></tr>{last}", both),
            (f"<table>{first}<tr><th>日曜日</th><td>9:00～24:00</td></tr>{last}", both),
            ("<dl><dt>営業時間</dt><dd>平日 9:00～翌5:00</dd><dt>日曜日</dt><dd>9:00～24:00</dd><dt>フリータイム</dt><dd>10:00～18:00</dd></dl>", both),
            # rowspan="0" は表の終わりまで。欄の中の別の表では、行を数えない
            (f'<table>{first.replace("<th>", "<th rowspan=0>")}<tr><td>レギュラー</td><td>9:00～24:00</td></tr></table>', "平日 9:00～翌5:00 レギュラー 9:00～24:00"),
            (f'<table>{first.replace("<th>", "<th rowspan=2>").replace("9:00～翌5:00", "<table><tr><td>9:00～翌5:00</td></tr><tr><td>-</td></tr></table>")}<tr><td>日曜日 9:00～24:00</td></tr>{last}', "平日 9:00～翌5:00 - 日曜日 9:00～24:00"),
            (f"<table>{first}<tr><td></td><td>レギュラー 9:00～24:00</td></tr>{last}", "平日 9:00～翌5:00 レギュラー 9:00～24:00"),
            # 別の項目の時刻は営業時間ではない
            ("<div>営業時間</div><div>平日 9:00～翌5:00</div><div>電話受付 10:00～18:00</div>", "平日 9:00～翌5:00"),
            ("<div>営業時間</div><div>平日 9:00～翌5:00</div><div>フリータイム</div><div>10:00～18:00</div>", "平日 9:00～翌5:00"),
            # 続きか別の話か決まらない
            ("<div>営業時間</div><div>平日 9:00～翌5:00</div><div>レギュラー営業 9:00～24:00</div>", module.HOURS_UNREAD),
            ("<div>営業時間</div><div>平日 9:00～翌5:00</div><div>レギュラー 9:00～24:00</div>", module.HOURS_UNREAD),
            ("<div>営業時間</div><div>平日 9:00～翌5:00</div><div>レギュラー</div><div>日 9:00～24:00</div>", module.HOURS_UNREAD),
            (f'<table><tr><th colspan="2">営業時間</th></tr><tr><th>レギュラー</th><td>9:00～翌5:00</td></tr>{last}', module.HOURS_UNREAD),
            ("<table><tr><th>営業時間</th><th>受付</th></tr><tr><td>9:00～翌5:00</td><td>10:00～18:00</td></tr></table>", module.HOURS_UNREAD),
            (f'<table>{first.replace("<th>", "<th rowspan=2>").replace("</td>", "</td><th>電話</th>")}<tr><td>日 9:00～24:00</td></tr></table>', module.HOURS_UNREAD),
            ("<div>営業時間</div><div>9:00～翌5:00</div>" + "<div>※" + "あ" * 3000 + "</div>" + ("<div>※" + "い" * 3000 + "</div>") * 8, module.HOURS_UNREAD),
        ):
            with self.subTest(markup=markup[:200]):
                self.assertEqual(module.maneki_hours(markup), expected)

    def test_maneki_hours_prefer_the_cell_with_times(self):
        """「営業時間」の欄がいくつもあるときは、休みの話の欄のために時刻の欄を落とさない。"""
        for closed, expected in (("店休日はこちら", "10:00～24:00"), ("本日休業", "本日休業 10:00～24:00"), ("営業停止中", "営業停止中 10:00～24:00")):
            with self.subTest(closed=closed):
                self.assertEqual(module.maneki_hours(f"<dl><dt>営業時間</dt><dd>{closed}</dd><dt>営業時間</dt><dd>10:00～24:00</dd></dl>"), expected)

    def test_maneki_hours_keep_closure_without_digits(self):
        """数字が無くても、休み・閉店の話は消さない。年中無休は休みではない。"""
        cell = "<dl><dt>営業時間</dt><dd>{}</dd><dt>電話</dt><dd>03-1234-5678</dd></dl>"
        for text, expected in (("当面の間休業", "当面の間休業"), ("当面の間<br>休業いたします", "当面の間 休業いたします"), ("閉店いたしました", "閉店いたしました"),
                               ("営業停止中", "営業停止中"), ("営業中止", "営業中止"), ("クローズしました", "クローズしました"), ("CLOSE", "CLOSE"),
                               ("年中無休", ""), ("定休日なし", ""), ("準備中", ""), ("日によって異なります", "")):
            with self.subTest(text=text):
                self.assertEqual(module.maneki_hours(cell.format(text)), expected)
        self.assertEqual(module.maneki_hours("<div>営業時間</div><div>9:00～翌5:00</div><div>年末年始は休業</div><div>電話</div>"), "9:00～翌5:00 年末年始は休業")

    def test_banban_page(self):
        url = "https://karaoke-shin.jp/shop-list/00123.html"
        markup = """<title> カラオケBanBan 八雲店 | 店舗</title>
            <iframe src="https://maps?center=42.25,140.26"></iframe>
            〒049-3100<br />北海道二海郡八雲町富士見町47-1<br>営業時間：<b>10:00～翌2:00</b>"""
        shop = module.parse_banban(url, markup)
        self.assertEqual(shop["id"], "bb-00123")
        self.assertEqual(shop["name"], "八雲店")
        self.assertEqual(shop["prefecture"], "北海道")
        self.assertEqual(shop["hours"], "10:00～翌2:00")
        self.assertIsNone(module.parse_banban(url, markup.replace("center=", "x=")))

    def test_joyjoy_prefecture_comes_from_address_or_postal_code(self):
        url = "https://www.joyjoy.co.jp/store/view/sample"
        page = """<h2 class="t">%s<span>x</span></h2>!2d136.9!3d35.1
            <th>ADDRESS <small>住所</small></th>
            <td>%s　<a href="#">MAP</a></td>"""
        shop = module.parse_joyjoy(url, page % ("名駅店", "〒467-0066 名古屋市瑞穂区洲山町1-1"))
        self.assertEqual(shop["prefecture"], "愛知県")
        self.assertTrue(shop["address"].startswith("愛知県名古屋市"))
        shop = module.parse_joyjoy(url, page % ("可児店", "岐阜県可児市川合2607-26"))
        self.assertEqual(shop["address"], "岐阜県可児市川合2607-26")
        self.assertIsNone(module.parse_joyjoy(url, page % ("不明店", "どこか1-1")))
        shop = module.parse_joyjoy(url, page % ("笹島店", "名古屋市中村区名駅4丁目27-7"))
        self.assertEqual(shop["address"], "愛知県名古屋市中村区名駅4丁目27-7")
        shop = module.parse_joyjoy(url, page % ("上田店", "386-0018 長野県上田市常田3丁目5番35"))
        self.assertEqual(shop["address"], "長野県上田市常田3丁目5番35")
        moved = "（新）〒430-0906 静岡県浜松市中央区住吉4-14-5　　（旧）〒430-0906 静岡県浜松市中区住吉4-14-5"
        shop = module.parse_joyjoy(url, page % ("住吉店", moved))
        self.assertEqual(shop["address"], "静岡県浜松市中央区住吉4-14-5")
        self.assertEqual(shop["reserve"], "")
        gadget = """<script data-hpg-hpds-jcode="{'J001248996': 'null'}" src="hpds_variable_pc.js"></script>"""
        shop = module.parse_joyjoy(url, page % ("笹島店", "名古屋市中村区名駅4丁目27-7") + gadget)
        self.assertEqual(shop["reserve"], "https://www.hotpepper.jp/strJ001248996/yoyaku/hpds/")

    def test_club_dam_reads_title_and_either_map_form(self):
        url = "https://karaokeclub.jp/shop/x/"
        page = """<title>カラオケＣＬＵＢ ＤＡＭ &nbsp; カラオケＣＬＵＢ ＤＡＭ宇部店【禁煙】</title>
            %s<dt>住所：</dt><dd>〒755-0042&nbsp;山口県宇部市松島町15-8</dd>"""
        for maps in ("?ll=33.95,131.24&z=1", "embed?pb=!1d66!2d131.24!3d33.95!3m2"):
            shop = module.parse_clubdam(url, page % maps)
            self.assertEqual(shop["name"], "宇部店")
            self.assertEqual((shop["lat"], shop["lng"]), (33.95, 131.24))
        self.assertIsNone(module.parse_clubdam(url, page % ""))

    def test_club_dam_postal_whitespace_is_removed(self):
        url = "https://karaokeclub.jp/shop/kuroiso/"
        postal_forms = (
            "〒 325-0013&nbsp;", "〒&nbsp;325-0013&nbsp;",
            "〒325-0013&nbsp;", "〒　３２５－００１３　", "〒",
        )
        for postal in postal_forms:
            with self.subTest(postal=postal):
                page = ('<title>カラオケＣＬＵＢ ＤＡＭ &nbsp; カラオケＣＬＵＢ ＤＡＭ 黒磯店</title>'
                        f'?ll=36.965419,140.067155<dt>住所：</dt><dd>{postal}栃木県那須塩原市鍋掛1086-202</dd>')
                shop = module.parse_clubdam(url, page)
                self.assertEqual(shop["name"], "黒磯店")
                self.assertEqual(shop["prefecture"], "栃木県")
                self.assertEqual(shop["address"], "栃木県那須塩原市鍋掛1086-202")

    def test_utahiroba_page(self):
        url = "https://www.utahiro.com/shops/detail/1"
        markup = """<title> 新宿三丁目店｜歌広場</title>!2d139.7!3d35.6
            <div>住所</div></div><div><div>東京都新宿区新宿3-1-1</div>
            <div>営業時間</div></div><div><div>11:00～翌5:00</div>"""
        shop = module.parse_utahiroba(url, markup)
        self.assertEqual(shop["name"], "新宿三丁目店")
        self.assertEqual(shop["hours"], "11:00～翌5:00")
        self.assertEqual(shop["prefecture"], "東京都")

    def test_utahiroba_stops_at_the_404_after_the_last_page(self):
        class Page:
            def __init__(self, status_code, text=""):
                self.status_code, self.text = status_code, text

            def raise_for_status(self):
                if self.status_code >= 400:
                    raise AssertionError("must not raise for the page past the end")

        pages = [Page(200, '<a href="/shops/detail/1">'), Page(404)]
        link = re.compile(r'href="(/shops/detail/\d+)"')
        with mock.patch.object(module, "request", side_effect=pages),                 mock.patch.object(module, "RequestPacer"),                 mock.patch.object(module, "UTAHIROBA_LINK", link),                 mock.patch.object(module, "details", side_effect=lambda urls, *a, **k: urls):
            self.assertEqual(module.utahiroba_shops(object(), [], 0),
                             [module.UTAHIROBA_BASE + "/shops/detail/1"])
            # 一覧のページも、料金の取得と同じ 1.5 秒以上の間隔で取る（0.2 秒おきに取らない）
            module.RequestPacer.assert_called_once_with(1.5)
            module.RequestPacer.reset_mock()
            module.request.side_effect = [Page(200, '<a href="/shops/detail/1">'), Page(404)]
            module.utahiroba_shops(object(), [], 4)
            module.RequestPacer.assert_called_once_with(4)


if __name__ == "__main__":
    unittest.main()
