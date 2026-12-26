"""ビッグエコーの取得が記録する、表の文字のほかの要素（price_extra）と、注記の日付を最初に見た日時（noted_since）。通信しない"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import update_chain_prices as u  # noqa: E402
import validate_data as v  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "bigecho"
HEADING = "<h3>◆３０分料金</h3>"


def html(stem: str) -> str:
    return (FIXTURES / f"{stem}.html").read_text(encoding="utf-8")


class PriceExtra(unittest.TestCase):
    def extra(self, inserted: str) -> list:
        source = html("be-1198")
        self.assertIn(HEADING, source)
        return u.parse_page(source.replace(HEADING, HEADING + inserted))["price_extra"]

    def test_pages_without_anything_else_are_recorded_as_empty(self):
        for stem in ("be-0473", "be-0744", "be-0981", "be-1110", "be-1135", "be-1198", "be-1343"):
            self.assertEqual(u.parse_page(html(stem))["price_extra"], [], stem)

    def test_single_column_table_image_link_and_embed_are_recorded(self):
        self.assertEqual(self.extra("<table><tr><td>会員 300円</td></tr><tr><td>一般 400円</td></tr></table>"),
                         [{"kind": "table", "text": "会員 300円 一般 400円", "url": ""}])
        self.assertEqual(self.extra('<img src="/price.png" alt="料金表">'), [{"kind": "image", "text": "料金表", "url": "/price.png"}])
        self.assertEqual(self.extra("<img>"), [{"kind": "image", "text": "", "url": ""}])
        self.assertEqual(self.extra('<p><a href="/a">料金はこちら</a></p>'), [{"kind": "link", "text": "料金はこちら", "url": "/a"}])
        self.assertEqual(self.extra('<iframe src="/b"></iframe>')[0]["kind"], "embed")
        self.assertEqual(self.extra('<div style="background: URL(/c.png)"></div>')[0]["kind"], "image")
        # 2 列以上の表は今までどおり sections に入る
        self.assertEqual(self.extra("<table><tr><th></th><th>全日</th></tr><tr><th>会員</th><td>300円</td></tr></table>"), [])

    def test_links_in_the_notice_are_recorded_too(self):
        source = html("be-1135").replace("<dd>11/27", '<dd><a href="https://big-echo.jp/x">年末年始料金はこちら</a>11/27')
        self.assertEqual(u.parse_page(source)["price_extra"], [{"kind": "link", "text": "年末年始料金はこちら", "url": "https://big-echo.jp/x"}])

    def test_malformed_field_is_an_anomaly(self):
        def check(**extra):
            issues = []
            v._bigecho_raw({"sections": [], "price_notes": [], "notice": "", **extra}, None, "be-1", issues)
            return issues

        self.assertEqual(check(), [])
        self.assertEqual(check(price_extra=[]), [])
        self.assertEqual(check(price_extra=[{"kind": "link", "text": "", "url": ""}]), [])
        for value in (None, {}, "x", [None], [{"kind": "link"}], [{"kind": "link", "text": 1, "url": ""}]):
            self.assertTrue(check(price_extra=value), value)


class NotedSince(unittest.TestCase):
    TABLE = {"heading": "30分料金", "time": "昼", "title": "", "header": ["", "全日"], "rows": [["会員", "300円"]],
             "note": "12/12～12/22は上記料金となります。"}
    PLAIN = {**TABLE, "note": "学生証をご提示ください。"}

    def noted(self, sections, previous, now=5000):
        return u.with_content_at({"sections": sections, "checked_at": now}, previous).get("noted_since")

    def test_key_matches_the_conversion(self):
        self.assertEqual(u.noted_key(self.TABLE), "cd1d4d26594c2469")

    def test_only_notes_known_to_be_new_get_a_time(self):
        key = u.noted_key(self.TABLE)
        # 前回は別の注記 → 今回新しく出た
        self.assertEqual(self.noted([self.TABLE], {"sections": [self.PLAIN], "checked_at": 4000}), {key: 5000})
        # 前からあった注記・前回の記録が無い店・前回に表が無かった店は、いつ書かれたか分からない
        self.assertIsNone(self.noted([self.TABLE], {"sections": [self.TABLE], "checked_at": 4000, "content_at": 4000}))
        self.assertIsNone(self.noted([self.TABLE], None))
        self.assertIsNone(self.noted([self.TABLE], {"sections": [], "checked_at": 4000}))
        # 日付の無い注記・日付が表の見出しにある表（dated_since の仕事）は書かない
        self.assertIsNone(self.noted([self.PLAIN], {"sections": [self.TABLE], "checked_at": 4000}))
        self.assertIsNone(self.noted([{**self.TABLE, "time": "12/12～12/22"}], {"sections": [self.PLAIN], "checked_at": 4000}))

    def test_recorded_time_is_kept_while_the_note_stays(self):
        key = u.noted_key(self.TABLE)
        previous = {"sections": [self.TABLE], "checked_at": 4000, "noted_since": {key: 3000}}
        self.assertEqual(self.noted([self.TABLE], previous), {key: 3000})
        self.assertEqual(self.noted([self.PLAIN, self.TABLE], previous), {key: 3000})
        for broken in ({key: "3000"}, {key: 9000}, {key: True}, "x"):
            self.assertIsNone(self.noted([self.TABLE], {**previous, "noted_since": broken}), broken)
        # 注記が変われば新しい注記
        changed = {**self.TABLE, "note": "12/23～12/30は上記料金となります。"}
        self.assertEqual(self.noted([changed], previous), {u.noted_key(changed): 5000})

    def test_edits_that_leave_the_dates_are_not_new(self):
        # 1 年残った注記（値の無い前回）。見出し・金額・日付の無い文・日付の書き方だけが変わっても、日付がいつ書かれたかは分からない
        old = {"sections": [self.TABLE], "checked_at": 4000}
        same_dates = [
            {**self.TABLE, "heading": "30分料金(税込)"},
            {**self.TABLE, "rows": [["会員", "310円"]]},
            {**self.TABLE, "note": self.TABLE["note"] + " ※持ち込みOK"},
            {**self.TABLE, "note": "12月12日(土)～22日(火)は特別料金です。"},
            {**self.TABLE, "note": "12/22は上記料金となります。"},
        ]
        for table in same_dates:
            self.assertIsNone(self.noted([table], old), table)
            # 前回の値があれば引き継ぐ（今回の時刻にはしない）
            self.assertEqual(self.noted([table], {**old, "noted_since": {u.noted_key(self.TABLE): 3000}}),
                             None if table is same_dates[-1] else {u.noted_key(table): 3000}, table)
        # 前からある日付の文に、新しい日付の文を足した注記も、古い文の年は分からない
        self.assertIsNone(self.noted([{**self.TABLE, "note": self.TABLE["note"] + "※1/2～1/3は+100円となります。"}], old))
        # 前回は見出しにあった日付
        self.assertIsNone(self.noted([self.TABLE], {"sections": [{**self.PLAIN, "title": "12/12・22"}], "checked_at": 4000}))
        # 値のある表と無い表に同じ日付があったなら、書かない
        twin = {**self.TABLE, "time": "夜"}
        self.assertIsNone(self.noted([{**self.TABLE, "rows": []}], {"sections": [self.TABLE, twin], "checked_at": 4000,
                                                                   "noted_since": {u.noted_key(self.TABLE): 3000}}))

    def test_month_days_reads_continued_days(self):
        self.assertEqual(u.month_days("12/25(金)～30(水)、12月31日・1/2・3日"), {(12, 25), (12, 30), (12, 31), (1, 2), (1, 3)})
        self.assertEqual(u.month_days("18:00～22:00 会員300円"), set())
        self.assertEqual(u.month_days(None), set())


class TableSinceTest(unittest.TestCase):
    """表ごとに、続けて見始めた日時（table_since）"""
    A = {"heading": "30分料金", "header": ["", "一般"], "rows": [["昼", "300円"]], "note": "a"}
    B = {"heading": "フリータイム", "header": ["", "一般"], "rows": [["昼", "900円"]]}

    def since(self, sections, previous, now=5000):
        return u.with_content_at({"sections": sections, "checked_at": now}, previous)["table_since"]

    def test_kept_while_the_table_stays(self):
        a, b = u.section_key(self.A), u.section_key(self.B)
        previous = {"sections": [self.A], "checked_at": 4000, "content_at": 3000, "table_since": {a: 2000}}
        self.assertEqual(self.since([self.A, self.B], previous), {a: 2000, b: 5000})
        self.assertEqual(self.since([{**self.A, "note": "b"}], previous), {a: 2000})  # 注記だけの変化
        changed = {**self.A, "rows": [["昼", "400円"]]}
        self.assertEqual(self.since([changed], previous), {u.section_key(changed): 5000})
        self.assertEqual(self.since([self.A], {**previous, "sections": [self.B]}), {a: 5000})  # いったん消えた表

    def test_unknown_start_is_kept_as_negative(self):
        """いつからあるか分からない表は「遅くともこの時にはあった」（負の数）。同じ表が続く間は引き継ぐ"""
        a, b = u.section_key(self.A), u.section_key(self.B)
        self.assertEqual(self.since([self.A], None), {a: -5000})  # 前回の記録が無い（隔離から戻った店・新しい店）
        previous = {"sections": [self.A], "checked_at": 4000, "table_since": {a: -3000}}
        self.assertEqual(self.since([self.A, self.B], previous), {a: -3000, b: 5000})
        for known in ({}, {a: "x"}, {a: 9000}, {a: -9000}, {a: 0}, {a: True}, [], "x"):
            self.assertEqual(self.since([self.A], {"sections": [self.A], "checked_at": 4000, "table_since": known}), {a: -5000}, known)
        # 欄が入る前の記録は、表が最後に変わった日時
        self.assertEqual(self.since([self.A], {"sections": [self.A], "checked_at": 4000, "content_at": 3000}), {a: 3000})


if __name__ == "__main__":
    unittest.main()
