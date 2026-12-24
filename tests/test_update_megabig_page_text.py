"""30 分の表の無いページは料金なしの記録のまま、料金の欄の文・リンク・画像・表を page_text に残す（update_megabig.py）。通信はしない。"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import update_megabig as mb  # noqa: E402
from bs4 import BeautifulSoup  # noqa: E402
import validate_data as v  # noqa: E402

NOW = 1795000000
URL = "https://megakara.jp/shop/0907/"


def record(price: str) -> dict:
    markup = f"<html><body><section id='price'>{price}</section></body></html>"
    return mb.price_record(BeautifulSoup(markup, "html.parser"), URL, "", NOW)


class PageTextTests(unittest.TestCase):
    def test_keeps_the_text_and_links_without_prices(self):
        got = record("<h3>年末年始料金を導入しております</h3><!-- <p>去年の告知</p> -->"
                     "<a href='/price/2026winter/'>料金はこちら</a><img src='/img/price.png'>")
        self.assertEqual(got["missing"], "no-slot-table")
        self.assertEqual(got["sections"], [])  # 金額の読み取りに使う欄には入れない
        self.assertNotIn("notices", got)
        text = got["page_text"]
        self.assertIn("年末年始料金を導入しております", text["notices"])
        self.assertNotIn("去年の告知", "".join(text["notices"]))
        self.assertEqual(text["links"], ["https://megakara.jp/price/2026winter/"])
        self.assertEqual(text["images"], ["https://megakara.jp/img/price.png"])
        self.assertEqual(text["tables"], 0)
        issues: list[str] = []
        v._megabig_raw(got, None, "mb-0907", issues)
        self.assertEqual(issues, [])

    def test_keeps_tables_other_than_the_slot_table(self):
        got = record("<div class='tbl-wrap'><div class='tbl-ttl'>フリータイム OPEN〜19:00</div><table class='tbl'>"
                     "<tr class='fttitle'><th>フリータイム</th><th>全日</th></tr>"
                     "<tr class='pricebox'><th>一般</th><td>1000</td></tr></table></div>")
        self.assertEqual((got["missing"], got["sections"]), ("no-slot-table", []))
        self.assertEqual(got["page_text"]["sections"][0]["rows"], [["一般", "1000"]])
        self.assertEqual(got["page_text"]["tables"], 1)

    def test_keeps_the_cells_of_a_dropped_slot_table(self):
        got = record("<div class='tbl-wrap'><div class='tbl-ttl'>OPEN〜18:00</div><table class='tbl'>"
                     "<tr class='fttitle'><th>30分</th><th>月〜金</th></tr>"
                     "<tr class='pricebox'><th>一般</th><td>1000円※2</td></tr></table></div><!-- 去年の表 -->"
                     "<script>var a = 1;</script>")
        self.assertEqual((got["missing"], got["sections"]), ("no-slot-table", []))  # 金額としては残さない
        text = got["page_text"]
        self.assertEqual(text["skipped"][0]["reason"], "price-cell")
        self.assertEqual(text["text"].split("\n"), ["OPEN〜18:00", "30分", "月〜金", "一般", "1000円※2"])
        self.assertEqual(text["text_length"], len(text["text"]))

    def test_cuts_a_long_text_and_says_so(self):
        text = record("<p>" + "あ" * (mb.PAGE_TEXT_MAX + 5) + "</p>")["page_text"]
        self.assertEqual((len(text["text"]), text["text_length"]), (mb.PAGE_TEXT_MAX, mb.PAGE_TEXT_MAX + 5))

    def test_keeps_the_real_url_of_lazy_images(self):
        site = "https://megakara.jp"
        for markup, expected in (
            ("<img data-src='/a.png' src='data:image/gif;base64,AAAA'>", [site + "/a.png"]),
            ("<img data-original='/a.jpg?v=1' data-id='12' src='/dummy.gif'>", [site + "/a.jpg?v=1", site + "/dummy.gif"]),
            ("<img src='/a.png' data-src='/a.png'>", [site + "/a.png"]),
            ("<img srcset='data:image/gif;base64,AAAA 1x, /a.png 2x,/b.png 3x'>", [site + "/a.png", site + "/b.png"]),
            ("<picture><source srcset='/a.webp'><img src='/a.png'></picture>", [site + "/a.webp", site + "/a.png"]),
            ("<img src='' alt='x'><img class='a b'>", []),
        ):
            self.assertEqual(record(markup)["page_text"]["images"], expected, markup)

    def test_a_broken_url_does_not_lose_the_shop(self):
        text = record("<a href='http://[x'>料金</a><img src='http://[y'>")["page_text"]
        self.assertEqual((text["links"], text["images"]), (["http://[x"], ["http://[y"]))


class ClosedNameTests(unittest.TestCase):
    def test_reads_the_same_names_as_the_conversion(self):
        """変換（scripts/v3/megabig.mjs の closedShops）の試験と同じ店名。"""
        for name, expected in (("天満本店【２０２６/９/２９閉店】", True), ("天満本店【２０２６/9/２９閉店】", True),
                               ("天満本店【２０２６／９／２９閉店】", False), ("天満本店【２０２６/２/３０閉店】", False),
                               ("天満本店[2026/9/29閉店]", False)):
            self.assertEqual(mb.closed({"name": name}, 1798069656), expected, name)


if __name__ == "__main__":
    unittest.main()
