"""実行: python -m unittest discover tests"""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import net  # noqa: E402
import update_chain_prices as u  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "bigecho"

PAGE = """
<html><head><script type="application/ld+json">{"@type": "LocalBusiness", "url": "https://big-echo.jp/?p=1"}</script></head><body>
<dl><dt>営業時間</dt><dd><div>月曜日  9:00～2:00</div><div>日曜・祝祭日  9:00～2:00</div></dd></dl>
<div id="price">
  <h3>30分料金（税込）</h3>
  <h4>OPEN～18：00</h4>
  <table>
    <tr><th colspan="3">1ドリンクオーダー制</th></tr>
    <tr><th></th><th>月～金</th><th>土・日・祝日</th></tr>
    <tr><th>ひとりカラオケ<br>(会員の場合)</th><td>200円</td><td>300円</td></tr>
    <tr><td colspan="3">※注意書き</td></tr>
  </table>
  <h3>フリータイム</h3>
  <h4>OPEN～20：00</h4>
  <table><tr><th></th><th>全日</th></tr><tr><th>会員</th><td>900円</td></tr></table>
</div>
</body></html>
"""
# 表を外して特別料金の見出しだけにした店舗ページ（その店の JSON-LD はある）
SPECIAL = """
<html><head><script type="application/ld+json">{"@type": "LocalBusiness", "url": "https://big-echo.jp/?p=1"}</script></head><body>
<dl><dt>店舗からのお知らせ</dt><dd>11/27（金）～1/3（日）期間中、年末特別料金での営業となります。<br>詳しくは店舗まで</dd></dl>
<div id="price"><h3>※12/1～1/5は特別料金となります。料金は店舗へ直接お問い合わせください。</h3></div>
</body></html>
"""
TOP = "<html><body>トップページ</body></html>"


def page(stem: str) -> str:
    return (FIXTURES / f"{stem}.html").read_text(encoding="utf-8")


class ParsePage(unittest.TestCase):
    def test_reads_every_table_and_hours(self):
        parsed = u.parse_page(PAGE)
        self.assertEqual(parsed["hours"], "月曜日 9:00～2:00日曜・祝祭日 9:00～2:00")
        self.assertEqual(len(parsed["sections"]), 2)
        self.assertEqual(parsed["sections"][1]["heading"], "フリータイム")
        section = parsed["sections"][0]
        self.assertEqual(section["time"], "OPEN～18：00")
        self.assertEqual(section["title"], "1ドリンクオーダー制")
        self.assertEqual(section["note"], "※注意書き")
        self.assertEqual(section["header"], ["", "月～金", "土・日・祝日"])
        self.assertEqual(section["rows"], [["ひとりカラオケ(会員の場合)", "200円", "300円"]])
        self.assertEqual(parsed["notice"], "")
        self.assertEqual(parsed["price_notes"], [])

    def test_page_without_prices(self):
        self.assertIsNone(u.parse_page("<html><body>メンテナンス中</body></html>"))

    def test_reads_notice_of_price_change(self):
        parsed = u.parse_page(page("be-1343"))
        self.assertEqual(len(parsed["sections"]), 8)
        self.assertIn("2026年12月1日より年末年始期間中、一部の料金を改定させていただきます。", parsed["notice"].split("\n"))

    def test_keeps_headings_without_tables(self):
        parsed = u.parse_page(page("be-0473"))
        self.assertEqual(parsed["sections"], [])
        self.assertEqual(parsed["price_notes"], ["※12/1～1/5は特別料金となります。料金は店舗へ直接お問い合わせください。"])
        parsed = u.parse_page(page("be-1198"))
        self.assertEqual(parsed["sections"], [])
        self.assertEqual(parsed["price_notes"], ["◆３０分料金", "◆３時間パック・フリータイム"])
        self.assertTrue(parsed["notice"].startswith("★11/27（金）～1/3（日）の期間は一部料金を変更して営業致します。"))

    def test_empty_price_area_keeps_notice(self):
        parsed = u.parse_page(page("be-1135"))
        self.assertEqual(parsed["sections"], [])
        self.assertEqual(parsed["price_notes"], [])
        self.assertIn("年末特別料金", parsed["notice"])

    def test_reads_shop_url_from_json_ld(self):
        from bs4 import BeautifulSoup
        self.assertEqual(u.shop_url(BeautifulSoup(page("be-1323-new"), "html.parser")), "https://big-echo.jp/?p=22446")
        self.assertEqual(u.shop_url(BeautifulSoup(page("be-1323-old"), "html.parser")), "")
        self.assertEqual(u.post_id("https://big-echo.jp/?p=22446"), "22446")
        self.assertEqual(u.post_id("https://big-echo.jp/shop_info/a"), "")


def response(text="", payload=None, status=200, url="https://big-echo.jp/?p=1", history=()):
    # history は requests の Response.history と同じ（転送の途中の応答。最初の要求の URL から順に）
    result = mock.Mock(status_code=status, text=text, url=url, content=text.encode("utf-8"), headers={},
                       history=list(history))
    result.json.return_value = payload
    result.raise_for_status.side_effect = None if status < 400 else u.requests.HTTPError(str(status))
    return result


class Update(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for target, attribute, value in [
            (u, "DATA_FILE", Path(folder.name) / "chain_prices.json"),
            (u, "DELAY", 0),
            (u, "FETCH_PAUSE", 0),
        ]:
            patcher = mock.patch.object(target, attribute, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        # 巡回の記録（source/seen.json）は読まず、書かない
        empty = {"schema_version": 1, "files": {}, "tried": {}, "lists": {}}
        for patcher in (mock.patch.object(u.crawl_plan.seen, "load", side_effect=lambda path=None: json.loads(json.dumps(empty))),
                        mock.patch.object(u.crawl_plan, "recording", return_value=False),
                        mock.patch.dict(os.environ, {"CRAWL_DEADLINE": "", "CRAWL_ALL": "", "HTTPS_PROXY": "", "HTTP_PROXY": "",
                                                     "https_proxy": "", "http_proxy": ""})):
            patcher.start()
            self.addCleanup(patcher.stop)

    def stored(self, shops, updated_at=1):
        u.save(shops, updated_at)

    def read(self):
        return json.loads(u.DATA_FILE.read_text(encoding="utf-8"))

    def run_update(self, ids, get):
        session = mock.Mock(headers={})
        session.get.side_effect = lambda url, **kwargs: get(url)
        with mock.patch.object(u, "shop_ids", return_value=ids), mock.patch.object(u.requests, "Session", return_value=session):
            ok = u.update(log=lambda line: None)
        return ok, session

    @staticmethod
    def urls(session):
        return [call.args[0] for call in session.get.call_args_list]

    def test_short_url_is_fetched_at_its_https_target(self):
        # 短縮 URL（/?p=N）は http へ転送されるようになった。転送先と同じ場所を https で取りに行く
        self.assertEqual(u.fetch_url("https://big-echo.jp/?p=5246"), "https://big-echo.jp/p/?p=5246")
        self.assertEqual(u.fetch_url(" https://big-echo.jp/?p=7\n"), "https://big-echo.jp/p/?p=7")
        for other in ("https://big-echo.jp/shop_info/a", "https://big-echo.jp/p/?p=1", "http://big-echo.jp/?p=1",
                      "https://big-echo.jp/?p=1&x=2", "https://shop.big-echo.jp/?p=1", "https://big-echo.jp/?p=abc",
                      "https://big-echo.jp/?p=１２", "https://big-echo.jp/?p=1#x", "https://BIG-ECHO.jp/?p=1"):
            self.assertEqual(u.fetch_url(other), other)

        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"})
            return response(PAGE, url="https://big-echo.jp/shop_info/a")
        ok, session = self.run_update(["be-0001"], get)
        self.assertTrue(ok)
        self.assertEqual(self.urls(session)[-1], "https://big-echo.jp/p/?p=1")
        shop = self.read()["shops"]["be-0001"]
        # 保存する短縮 URL と店のページは今までどおり
        self.assertEqual((shop["page"], shop["short"]), ("https://big-echo.jp/shop_info/a", "https://big-echo.jp/?p=1"))

    def test_http_redirect_is_still_refused(self):
        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"})
            hop = response(status=301, url="http://big-echo.jp/p/?p=1")
            return response(PAGE, url="https://big-echo.jp/shop_info/a", history=[hop])
        ok, session = self.run_update(["be-0001"], get)
        self.assertFalse(ok)
        self.assertEqual(self.urls(session)[-1], "https://big-echo.jp/p/?p=1")
        self.assertNotIn("be-0001", self.read()["shops"] if u.DATA_FILE.exists() else {})

    def test_fetches_and_remembers_page_url(self):
        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"})
            return response(PAGE, url="https://big-echo.jp/shop_info/a")
        ok, session = self.run_update(["be-0001"], get)
        self.assertTrue(ok)
        shop = self.read()["shops"]["be-0001"]
        self.assertEqual(shop["page"], "https://big-echo.jp/shop_info/a")
        self.assertEqual(shop["short"], "https://big-echo.jp/?p=1")
        self.assertEqual(len(shop["sections"]), 2)
        self.assertEqual(shop["scope"], "all")
        self.assertGreater(self.read()["updated_at"], 1)
        # 次回は保存した URL を使い、API を呼ばない
        shops = self.read()["shops"]
        shops["be-0001"]["checked_at"] = 0
        self.stored(shops)
        _, session = self.run_update(["be-0001"], lambda url: response(PAGE, url=url))
        self.assertEqual(self.urls(session), ["https://big-echo.jp/shop_info/a"])

    def test_remembers_redirect_target_within_https(self):
        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"})
            return response(PAGE, url="https://big-echo.jp/shop_info/a", history=[response(url=url, status=301)])
        ok, _ = self.run_update(["be-0001"], get)
        self.assertTrue(ok)
        self.assertEqual(self.read()["shops"]["be-0001"]["page"], "https://big-echo.jp/shop_info/a")

    def test_page_reached_over_http_is_not_used(self):
        # SEC-08: 転送が http:// に落ちたページは、平文の区間（プロキシの出口など）で書き換えられうるので中身を使わない。
        # 通信の失敗と同じく前回の値を残し、確認日時を進めない。店舗 API での調べ直しもしない
        known = "https://big-echo.jp/shop_info/a"
        old = {"hours": "h", "sections": [{"time": "old"}], "page": known, "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)
        ok, session = self.run_update(["be-0001"], lambda url: response(
            PAGE, url="http://big-echo.jp/shop_info/a", history=[response(url=url, status=301)]))
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"], old)
        self.assertEqual(self.read()["updated_at"], 5)
        self.assertEqual(self.urls(session), [known])

    def test_redirect_through_http_is_not_used_even_if_it_ends_on_https(self):
        known = "https://big-echo.jp/shop_info/a"
        old = {"hours": "h", "sections": [{"time": "old"}], "page": known, "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)
        # 保存した URL → http:// → 同じ URL（https）と転送された。最後が https でも、途中の平文の区間で転送先を変えられうる
        ok, session = self.run_update(["be-0001"], lambda url: response(
            PAGE, url=url,
            history=[response(url=url, status=301), response(url="http://big-echo.jp/shop_info/a", status=301)]))
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"], old)
        self.assertEqual(self.urls(session), [known])

    def test_shop_api_answer_over_http_is_not_used(self):
        # 店舗 API の応答（店舗ページの URL）も、http:// に落ちた転送の先なら使わない
        old = {"hours": "h", "sections": [{"time": "old"}], "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)

        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"},
                                url="http://shop.big-echo.jp/api/point/0001", history=[response(url=url, status=301)])
            raise AssertionError(url)
        ok, session = self.run_update(["be-0001"], get)
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"], old)
        self.assertEqual(self.urls(session), ["https://shop.big-echo.jp/api/point/0001"])

    def test_redirect_outside_official_site_is_not_remembered(self):
        known = "https://big-echo.jp/shop_info/a"
        self.stored({"be-0001": {"hours": "", "sections": [{}], "page": known, "checked_at": 0}})
        ok, _ = self.run_update(["be-0001"], lambda url: response(PAGE, url="https://example.test/"))
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"]["page"], known)
        self.assertEqual(self.read()["shops"]["be-0001"]["sections"], [{}])

    def test_page_without_json_ld_does_not_save_an_empty_short_url(self):
        known = "https://big-echo.jp/shop_info/a"
        self.stored({"be-0001": {"hours": "", "sections": [{}], "page": known, "checked_at": 0}})
        without = PAGE.replace('"url": "https://big-echo.jp/?p=1"', '"name": "a"')
        ok, _ = self.run_update(["be-0001"], lambda url: response(without, url=known))
        self.assertTrue(ok)
        shop = self.read()["shops"]["be-0001"]
        self.assertEqual(len(shop["sections"]), 2)
        self.assertNotIn("short", shop)

    def test_temporary_error_is_retried_once(self):
        known = "https://big-echo.jp/shop_info/a"
        self.stored({"be-0001": {"hours": "", "sections": [{}], "page": known, "checked_at": 0}})
        replies = [response(status=502), response(PAGE, url=known)]
        ok, session = self.run_update(["be-0001"], lambda url: replies.pop(0))
        self.assertTrue(ok)
        self.assertEqual(session.get.call_count, 2)
        self.assertEqual(len(self.read()["shops"]["be-0001"]["sections"]), 2)

    def test_stops_fetching_when_throttled(self):
        shops = {f"be-{i:04}": {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0} for i in range(50)}
        self.stored(shops, updated_at=5)
        ok, session = self.run_update(list(shops), lambda url: response(status=429))
        self.assertFalse(ok)
        self.assertLess(session.get.call_count, 50)
        self.assertEqual(self.read()["shops"]["be-0030"]["sections"], [{"time": "old"}])
        self.assertEqual(self.read()["updated_at"], 5)

    def test_recent_shops_are_skipped(self):
        self.stored({"be-0001": {"hours": "", "sections": [{}], "page": "https://big-echo.jp/?p=1", "scope": "all", "checked_at": int(time.time())}})
        _, session = self.run_update(["be-0001"], lambda url: response(PAGE))
        session.get.assert_not_called()

    def test_shops_saved_with_30min_tables_only_are_fetched_again(self):
        self.stored({"be-0001": {"hours": "", "sections": [{}], "page": "https://big-echo.jp/?p=1", "checked_at": int(time.time())}})
        _, session = self.run_update(["be-0001"], lambda url: response(PAGE))
        self.assertEqual(session.get.call_count, 1)
        self.assertEqual(len(self.read()["shops"]["be-0001"]["sections"]), 2)

    def test_failure_keeps_previous_and_does_not_advance_timestamp(self):
        old = {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)
        ok, _ = self.run_update(["be-0001"], lambda url: response(status=500))
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"]["sections"], [{"time": "old"}])
        self.assertEqual(self.read()["shops"]["be-0001"]["checked_at"], 0)
        self.assertEqual(self.read()["updated_at"], 5)

    def test_content_at_records_when_the_prices_last_changed(self):
        # v3 は日付つきの表の年を content_at で決める（ページが変わらないまま checked_at だけ進んでも、去年の表を今年と読まない）
        same = {**u.parse_page(PAGE), "page": "https://big-echo.jp/?p=1", "short": "https://big-echo.jp/?p=1", "scope": "all"}
        changed = {**same, "sections": [{"time": "old"}]}
        self.stored({
            "be-0001": {**same, "checked_at": 2000, "content_at": 1000},  # 内容が同じ → 前回の content_at
            "be-0002": {**same, "checked_at": 3000},                      # 前回に content_at が無い → 前回の checked_at
            "be-0003": {**changed, "checked_at": 3000, "content_at": 1000},  # 内容が変わった → 今回の時刻
            # お知らせ・営業時間だけ変わった → 前回の content_at（表の年の基準を進めない。IMUTATE2-03）
            "be-0004": {**same, "notice": "12/1~1/5は特別料金", "checked_at": 3000, "content_at": 1000},
            "be-0005": {**same, "hours": "", "checked_at": 3000, "content_at": 1000},
            "be-0006": {**same, "checked_at": 3000, "content_at": "1000"},  # 型の違う content_at は使わない → 前回の checked_at
        })
        with mock.patch.dict(os.environ, {"CRAWL_ALL": "1"}):  # 3 分の 1 ずつではなく全店を取る
            ok, _ = self.run_update(["be-0001", "be-0002", "be-0003", "be-0004", "be-0005", "be-0006", "be-0007"],
                                    lambda url: response(PAGE, url=url) if "api/point" not in url
                                    else response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"}))
        self.assertTrue(ok)
        shops = self.read()["shops"]
        self.assertEqual(shops["be-0001"]["content_at"], 1000)
        self.assertEqual(shops["be-0002"]["content_at"], 3000)
        self.assertEqual(shops["be-0003"]["content_at"], shops["be-0003"]["checked_at"])
        self.assertGreater(shops["be-0003"]["content_at"], 3000)
        self.assertEqual(shops["be-0004"]["content_at"], 1000)
        self.assertEqual(shops["be-0005"]["content_at"], 1000)
        self.assertEqual(shops["be-0006"]["content_at"], 3000)
        # 前回の記録が無い店は今回の時刻
        self.assertEqual(shops["be-0007"]["content_at"], shops["be-0007"]["checked_at"])

    def test_dated_since_keeps_when_each_dated_table_was_first_seen(self):
        # IMUTATE2-03: 日付の書いてありそうな表ごとに、その見出しと日付を最初に見た日時を残す。ほかの表・金額が変わっても進まない
        dated = {"heading": "30分料金(税込)(11/27~12/3)", "time": "OPEN~18:00", "header": ["", "月～金", "土・日・祝"],
                 "rows": [["会員", "100円", "200円"]]}
        plain = {"heading": "30分料金(税込)", "time": "OPEN~18:00", "header": ["", "月～金", "土・日・祝"], "rows": [["会員", "90円", "190円"]]}
        key = u.section_key(dated)
        # tests/v3_bigecho.test.mjs の datedSectionKey と同じ値（鍵は見出し・日付の欄と行のセルの文字。G1-conv-03）
        self.assertEqual(key, "d2397bddcb77b86a")
        self.assertEqual(u.section_key({}), "a5d5a700cd167c2c")
        self.assertEqual(u.section_key({**dated, "title": None, "rows": [["会員", "100円", None, 3], "x"]}), "87415684963c4935")
        self.assertEqual(u.section_key({"heading": 3, "header": "x", "rows": "x"}), u.section_key({}))
        # 新しく出た表 → 今回の時刻。日付の無い表には付けない
        first = u.with_content_at({"sections": [dated, plain], "checked_at": 5000}, None)
        self.assertEqual(first["dated_since"], {key: 5000})
        # dated_since の入る前の記録に同じ表がある → 前回の content_at（無ければ checked_at）
        old = {"sections": [dated, plain], "checked_at": 3000, "content_at": 1000}
        self.assertEqual(u.with_content_at({"sections": [dated, plain], "checked_at": 5000}, old)["dated_since"], {key: 1000})
        # ほかの表の金額が変わった → content_at は進むが、同じ見出しと日付の表の dated_since は前回の値
        other = {**plain, "rows": [["会員", "95円", "195円"]]}
        again = u.with_content_at({"sections": [dated, other], "checked_at": 9000}, {**old, "dated_since": {key: 800}})
        self.assertEqual(again["content_at"], 9000)
        self.assertEqual(again["dated_since"], {key: 800})
        # 期待を変えた（G1-conv-03）: 同じ見出しと日付の表でも、金額（行のセル）が変われば新しい表として今回の時刻。
        # 1 年残った「12/29～1/3」の表の金額だけを今年の分に直したとき、基準の日が去年のままだと今年の日付を去年と読んで捨てる
        cheaper = {**dated, "rows": [["会員", "80円", "200円"]]}
        self.assertNotEqual(u.section_key(cheaper), key)
        self.assertEqual(u.with_content_at({"sections": [cheaper], "checked_at": 9000}, {**old, "dated_since": {key: 800}})["dated_since"],
                         {u.section_key(cheaper): 9000})
        # 行が同じなら、注記（note）だけが変わっても同じ表
        noted = {**dated, "note": "※お知らせが変わった"}
        self.assertEqual(u.section_key(noted), key)
        self.assertEqual(u.with_content_at({"sections": [noted], "checked_at": 9000}, {**old, "dated_since": {key: 800}})["dated_since"], {key: 800})
        # 日付が変わった表は新しい表（今回の時刻）。前回にあって今回無い表の鍵は残さない
        moved = {**dated, "heading": "30分料金(税込)(11/26~12/2)"}
        new = u.with_content_at({"sections": [moved], "checked_at": 9000}, {**old, "dated_since": {key: 800}})
        self.assertEqual(new["dated_since"], {u.section_key(moved): 9000})
        # おかしい値・今回より後の値は使わない。日付つきの表が無くなったら dated_since を消す
        for bad in ("800", 0, -1, True, 99999):
            self.assertEqual(u.with_content_at({"sections": [dated], "checked_at": 9000}, {"sections": [], "dated_since": {key: bad}})["dated_since"],
                             {key: 9000}, bad)
        self.assertNotIn("dated_since", u.with_content_at({"sections": [plain], "checked_at": 9000}, {**old, "dated_since": {key: 800}}))
        self.assertNotIn("dated_since", u.with_content_at({"sections": None, "checked_at": 9000}, {"dated_since": "x", "sections": "y"}))
        # 列見出しの日付（「12/24」の列）も、全角の数字も拾う
        column = {"heading": "30分料金", "time": "OPEN~CLOSE", "header": ["", "12／24・25", "通常"]}
        self.assertIn(u.section_key(column), u.with_content_at({"sections": [column], "checked_at": 9000}, None)["dated_since"])

    def test_failure_does_not_touch_content_at(self):
        old = {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0}
        self.stored({"be-0001": old, "be-0002": {**old, "content_at": 7}}, updated_at=5)
        ok, _ = self.run_update(["be-0001", "be-0002"], lambda url: response(status=500))
        self.assertFalse(ok)
        self.assertNotIn("content_at", self.read()["shops"]["be-0001"])
        self.assertEqual(self.read()["shops"]["be-0002"]["content_at"], 7)

    def test_truncated_page_is_a_network_failure_and_keeps_previous(self):
        old = {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)
        ok, _ = self.run_update(["be-0001"], lambda url: response(PAGE[: len(PAGE) // 2]))
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"]["sections"], [{"time": "old"}])
        self.assertEqual(self.read()["updated_at"], 5)

    def test_timeout_keeps_previous(self):
        old = {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)

        def get(url):
            raise u.requests.Timeout("timeout")
        ok, _ = self.run_update(["be-0001"], get)
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"], old)

    def test_shop_page_without_tables_drops_previous_values(self):
        # 店舗ページだと確かめられたのに表がない店（年末の特別料金で表を外した）は、表の数に関係なく前回の金額を残さない
        shops = {f"be-{i:04}": {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0} for i in range(10)}
        self.stored(shops, updated_at=5)
        ok, _ = self.run_update(list(shops), lambda url: response(SPECIAL))
        self.assertTrue(ok)
        for shop in self.read()["shops"].values():
            self.assertEqual(shop["sections"], [])
            self.assertEqual(shop["price_notes"], ["※12/1～1/5は特別料金となります。料金は店舗へ直接お問い合わせください。"])
            self.assertIn("年末特別料金", shop["notice"])
            self.assertGreater(shop["checked_at"], 0)
        self.assertGreater(self.read()["updated_at"], 5)

    def test_empty_price_area_on_shop_page_drops_previous_values(self):
        empty = '<html><head><script type="application/ld+json">{"@type": "LocalBusiness", "url": "https://big-echo.jp/?p=1"}</script></head><body><div id="price"></div></body></html>'
        self.stored({"be-0001": {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0}})
        ok, _ = self.run_update(["be-0001"], lambda url: response(empty))
        self.assertTrue(ok)
        self.assertEqual(self.read()["shops"]["be-0001"]["sections"], [])

    def test_shop_page_whose_price_area_is_gone_drops_previous_values(self):
        # 料金欄ごとなくなっても、その店の JSON-LD がある店舗ページなら料金なしにする
        gone = '<html><head><script type="application/ld+json">{"@type": "LocalBusiness", "url": "https://big-echo.jp/?p=1"}</script></head><body>店舗の案内</body></html>'
        self.stored({"be-0001": {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "short": "https://big-echo.jp/?p=1", "checked_at": 0}})
        ok, _ = self.run_update(["be-0001"], lambda url: response(gone))
        self.assertTrue(ok)
        self.assertEqual(self.read()["shops"]["be-0001"]["sections"], [])

    def test_page_that_cannot_be_confirmed_keeps_previous_values(self):
        # 料金欄も店の情報もないページ（サイトの作りの変更、メンテナンス）は、店舗 API で調べ直しても同じなら前回を残す
        old = {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/shop_info/a", "checked_at": 0}
        self.stored({"be-0001": old}, updated_at=5)

        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"})
            return response(TOP, url="https://big-echo.jp/")
        ok, session = self.run_update(["be-0001"], get)
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0001"], old)
        self.assertEqual(self.read()["updated_at"], 5)
        self.assertEqual(len([url for url in self.urls(session) if "api/point" in url]), 1)

    def test_renamed_shop_is_looked_up_again(self):
        # 店名が変わって保存した URL がトップへ転送される（be-1323 の実ページ）。店舗 API で新しい URL を調べる
        old_url = "https://big-echo.jp/shop_info/%E9%95%B7%E5%B4%8E%E6%98%A5%E9%9B%A8"
        new_url = "https://big-echo.jp/shop_info/%E9%95%B7%E5%B4%8E%E9%8A%85%E5%BA%A7"
        self.stored({"be-9323": {"hours": "h", "sections": [{"time": "old"}], "page": old_url, "checked_at": 0}})

        def get(url):
            if url == old_url:
                return response(page("be-1323-old"), url="https://big-echo.jp/")
            if url.endswith("api/point/9323"):
                return response(payload={"name": "長崎銅座店", "短縮ＵＲＬ": "https://big-echo.jp/?p=22446"})
            if url == "https://big-echo.jp/p/?p=22446":  # 短縮 URL の転送先を https で取る（fetch_url）
                return response(page("be-1323-new"), url=new_url)
            raise AssertionError(url)
        ok, session = self.run_update(["be-9323"], get)
        self.assertTrue(ok)
        shop = self.read()["shops"]["be-9323"]
        self.assertEqual(shop["page"], new_url)
        self.assertEqual(shop["short"], "https://big-echo.jp/?p=22446")
        self.assertEqual(len(shop["sections"]), 14)
        self.assertIn("特別料金期間", shop["notice"])
        self.assertEqual(self.urls(session), [old_url, "https://shop.big-echo.jp/api/point/9323", "https://big-echo.jp/p/?p=22446"])

    def test_page_of_another_shop_is_not_saved(self):
        # 保存した URL の先が別の店のページになった（店名の付け替え）。JSON-LD の店の番号で見分ける
        known = "https://big-echo.jp/shop_info/a"
        old = {"hours": "h", "sections": [{"time": "old"}], "page": known, "short": "https://big-echo.jp/?p=2", "checked_at": 0}
        self.stored({"be-0002": old}, updated_at=5)

        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=2"})
            return response(PAGE, url=known)  # どの URL でも ?p=1 の店のページが返る
        ok, _ = self.run_update(["be-0002"], get)
        self.assertFalse(ok)
        self.assertEqual(self.read()["shops"]["be-0002"], old)

    def test_looking_up_again_is_limited_per_run(self):
        shops = {f"be-{i:04}": {"hours": "h", "sections": [{"time": "old"}], "page": f"https://big-echo.jp/shop_info/{i}", "checked_at": 0} for i in range(10)}
        self.stored(shops, updated_at=5)

        def get(url):
            if "api/point" in url:
                return response(payload={"短縮ＵＲＬ": "https://big-echo.jp/?p=1"})
            return response(TOP, url="https://big-echo.jp/")
        ok, session = self.run_update(list(shops), get)
        self.assertFalse(ok)
        self.assertEqual(len([url for url in self.urls(session) if "api/point" in url]), u.RESOLVE_LIMIT)
        self.assertEqual(self.read()["shops"], shops)

    def test_shop_missing_from_api_has_no_prices(self):
        known = "https://big-echo.jp/shop_info/a"
        self.stored({"be-0001": {"hours": "h", "sections": [{"time": "old"}], "page": known, "checked_at": 0}})

        def get(url):
            if "api/point" in url:
                return response(status=404)
            return response(TOP, url="https://big-echo.jp/")
        ok, _ = self.run_update(["be-0001"], get)
        self.assertTrue(ok)
        shop = self.read()["shops"]["be-0001"]
        self.assertEqual(shop["sections"], [])
        self.assertEqual(shop["hours"], "")
        self.assertEqual(shop["page"], known)

    def test_deadline_stops_quietly_and_keeps_what_was_fetched(self):
        shops = {f"be-{i:04}": {"hours": "h", "sections": [{"time": "old"}], "page": "https://big-echo.jp/?p=1", "checked_at": 0} for i in range(3)}
        self.stored(shops, updated_at=5)
        calls = []

        def get(url):
            calls.append(url)
            if len(calls) > 1:
                os.environ["CRAWL_DEADLINE"] = str(int(time.time()) - 1)
            return response(PAGE)
        with mock.patch.object(u, "PARALLEL", 1):
            ok, _ = self.run_update(list(shops), get)
        self.assertTrue(ok)
        saved = self.read()
        self.assertEqual(len(saved["shops"]["be-0000"]["sections"]), 2)
        self.assertEqual(saved["shops"]["be-0002"]["sections"], [{"time": "old"}])
        self.assertEqual(saved["updated_at"], 5)

    def test_closed_shop_is_removed(self):
        recent = int(time.time())
        ids = [f"be-{i:04}" for i in range(10)]
        self.stored({shop_id: {"hours": "", "sections": [{}], "scope": "all", "checked_at": recent} for shop_id in ids})
        self.run_update(ids[:9], lambda url: response(PAGE))
        self.assertEqual(list(self.read()["shops"]), ids[:9])

    def test_unexpected_page_host_is_rejected(self):
        ok, _ = self.run_update(["be-0001"], lambda url: response(payload={"短縮ＵＲＬ": "https://example.test/"}))
        self.assertFalse(ok)

    def test_every_request_waits_including_retries(self):
        # 読み直し（net.Fetcher の中の取り直し）も含めて、すべてのリクエストの前に間をあける
        self.stored({"be-0001": {"hours": "h", "sections": [{}], "page": "https://big-echo.jp/?p=1", "checked_at": 0}})
        replies = [u.requests.Timeout("timeout"), response(PAGE)]

        def get(url):
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply
        with mock.patch.object(u.Pacer, "wait", autospec=True) as wait:
            ok, session = self.run_update(["be-0001"], get)
        self.assertTrue(ok)
        self.assertEqual(session.get.call_count, 2)
        self.assertEqual(wait.call_count, 2)


class Pacing(unittest.TestCase):
    def test_requests_from_all_threads_are_spaced_by_delay(self):
        self.assertGreaterEqual(u.DELAY, 1.0)
        sleeps = []
        with mock.patch.object(u.time, "monotonic", return_value=100.0), \
                mock.patch.object(u.time, "sleep", side_effect=sleeps.append):
            pacer = u.Pacer()
            for _ in range(3):
                pacer.wait()
        self.assertEqual(len(sleeps), 2)
        self.assertAlmostEqual(sleeps[0], u.DELAY)
        self.assertAlmostEqual(sleeps[1], u.DELAY * 2)


class Validate(unittest.TestCase):
    """validate_data.py のビッグエコーの元データの検査"""

    OLD = {"sections": [{"header": ["", "月～金"], "rows": [["会員", "300円"]]}] * 6}

    def check(self, item, old=OLD):
        import validate_data as v
        issues = []
        v._bigecho_raw(item, old, "be-1", issues)
        return issues

    def test_shop_that_took_its_tables_down_is_not_an_anomaly(self):
        # 年末の特別料金で表を外した店。変換は金額を出さないので、修復で外して毎回取り直す店にしない
        self.assertEqual(self.check({"sections": [], "price_notes": ["※12/1～1/5は特別料金となります。"], "notice": ""}), [])
        self.assertEqual(self.check({"sections": [], "price_notes": [], "notice": "11/27～1/3は年末特別料金"}), [])
        self.assertEqual(self.check({"sections": self.OLD["sections"][:2], "price_notes": ["◆夜30分料金"], "notice": ""}), [])

    def test_lost_tables_without_a_reason_on_the_page_are_still_an_anomaly(self):
        self.assertTrue(any("大量欠落" in issue for issue in self.check({"sections": self.OLD["sections"][:2], "price_notes": [], "notice": ""})))
        # 見出しを保存していない古い形の記録
        self.assertTrue(any("大量欠落" in issue for issue in self.check({"sections": []})))

    def test_malformed_notice_fields(self):
        self.assertTrue(self.check({"sections": [], "price_notes": "※特別料金"}))
        self.assertTrue(self.check({"sections": [], "price_notes": [], "notice": 1}))
        self.assertTrue(self.check({"sections": [], "price_notes": [], "short": "https://example.test/?p=1"}))
        self.assertEqual(self.check({"sections": [], "price_notes": [], "notice": "", "short": "https://big-echo.jp/?p=22446"}, None), [])
        # 取得が必ず書く欄の欠け・null（変換は告知なしとせず読まない。C7-07）
        self.assertTrue(self.check({"sections": [], "price_notes": []}, None))
        self.assertTrue(self.check({"sections": [], "price_notes": [], "notice": None}, None))
        self.assertTrue(self.check({"sections": [], "notice": ""}, None))
        self.assertTrue(self.check({"sections": [], "price_notes": None, "notice": ""}, None))


if __name__ == "__main__":
    unittest.main()
