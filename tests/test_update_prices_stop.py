"""ジャンカラ（scripts/update_prices.py）が公式サイトに止められたときの待ち（scripts/site_stop.py）を確かめる。
通信は偽物（実サイトには通信しない）。記録は source/prices.json の最上位の stopped。実行: python -m pytest -q tests/test_update_prices_stop.py"""
from __future__ import annotations

import calendar
import contextlib
import io
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import crawl_plan  # noqa: E402
import seen  # noqa: E402
import site_stop  # noqa: E402
import update_prices as u  # noqa: E402

DAY = 86400
NOW = calendar.timegm((2026, 12, 16, 3, 0, 0))  # 水曜（UTC）。番号を順に全部読む日曜ではない
SUNDAY = calendar.timegm((2026, 12, 20, 3, 0, 0))
SOURCE = "source/prices.json"


def shop(number, checked_at):
    table = {"band": "昼", "customers": ["一般"], "note": "", "plans": [
        {"name": "30分", "hours": "8時～19時", "last_entry": "",
         "days": [{"day": "平日", "prices": {"一般": 100}}]}]}
    return {"id": number, "name": f"店{number}", "prefecture": "大阪府", "lat": 34.0, "lng": 135.0, "alerts": [], "regular": [table], "solo": [],
            "checked_at": checked_at, "changed_at": 0, "missing_strike": 0, "closed": False}


class Response:
    def __init__(self, status):
        self.status_code, self.headers, self.text, self.encoding = status, {}, "<html></html>", None

    def raise_for_status(self):
        if self.status_code >= 400:
            import requests
            raise requests.HTTPError(f"HTTP {self.status_code}")


class Case(unittest.TestCase):
    """prices.json を一時の場所に置き、偽の通信で main() を動かす。status_of(番号, 何回目か) がその番号の応答（200・403・429・503）を決める。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.source = Path(self.tmp.name) / "source"
        self.source.mkdir()
        self.file = self.source / "prices.json"
        self.calls: list[int] = []
        self.known = 0
        self.status_of = lambda number, index: 200
        self.release = mock.Mock()
        owner = self

        class Session:
            def __init__(self):
                self.headers = {}

            def get(self, url, **kwargs):
                number = int(re.search(r"/shop/(\d+)/", url).group(1))
                owner.calls.append(number)
                if number > owner.known:
                    return Response(302)  # 未使用番号
                return Response(owner.status_of(number, len(owner.calls) - 1))

        for patcher in (
            mock.patch.object(u, "DATA_DIR", self.source),
            mock.patch.object(u, "now_epoch", lambda: NOW),
            mock.patch.object(u.requests, "Session", Session),
            mock.patch.object(u, "parse_page", lambda number, html: shop(number, 0)),
            mock.patch.object(u.time, "sleep", lambda seconds: None),
            mock.patch.object(seen, "load", lambda path=None: {"schema_version": 1, "files": {}, "tried": {}, "lists": {}}),
            mock.patch.object(seen, "save", lambda state, path=None: None),
            mock.patch.object(crawl_plan, "recording", lambda: False),
            mock.patch.object(crawl_plan, "release", self.release),
            mock.patch.dict(os.environ, {"CRAWL_ALL": "", "GITHUB_ACTIONS": "", "JANKARA_TESTING": "1"}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def seed(self, count=9, stopped=None, age_days=5):
        """店 1..count（番号が小さいほど古い）。割り当ては 3 日に 1 回分（count の 3 分の 1）"""
        self.known = count
        doc = {"schema_version": 1, "updated_at": NOW - age_days * DAY,
               "shops": [shop(n, NOW - age_days * DAY + n) for n in range(1, count + 1)]}
        self.file.write_text(json.dumps(site_stop.place(doc, stopped), ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    def saved(self) -> dict:
        return json.loads(self.file.read_text(encoding="utf-8"))

    def run_main(self, *args) -> tuple[int, str]:
        out = io.StringIO()
        with mock.patch("sys.argv", ["update_prices.py", *args]), contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(io.StringIO()):
            return u.main(), out.getvalue()

    def waiting(self, count=1):
        return {"at": NOW - 60, "until": NOW + 2 * DAY, "count": count, "status": "HTTP 403"}

    def expired(self, count=1):
        """待ちが明けて、日の浅い記録（最後に止められてから 3 日）"""
        return {"at": NOW - 3 * DAY, "until": NOW - DAY, "count": count, "status": "HTTP 429"}


class StopTests(Case):
    def test_during_the_wait_nothing_is_fetched_and_nothing_is_written(self):
        self.seed(stopped=self.waiting())
        before = self.file.read_bytes()
        self.status_of = lambda number, index: self.fail("待っているあいだは通信しないはずです")
        code, out = self.run_main()
        self.assertEqual(code, 0)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.file.read_bytes(), before)
        self.assertFalse((self.source / "prices.csv").exists())
        self.assertIn("ジャンカラ: 公式サイトに止められた", out)

    def test_an_adjustment_run_with_a_cache_dir_reads_only_the_cache_during_the_wait(self):
        self.seed(count=3, stopped=self.waiting())
        cache = Path(self.tmp.name) / "cache"
        cache.mkdir()
        for number in (1, 2, 3):
            (cache / f"{number}.html").write_text("<html></html>", encoding="utf-8")
        for number in (4,):
            (cache / f"{number}.missing").touch()
        code, out = self.run_main("--cache-dir", str(cache), "--start", "1", "--end", "4", "--stop-after", "1")
        self.assertEqual((code, self.calls), (0, []))
        self.assertIn("店舗 3 件", out)
        self.assertEqual(self.saved()["stopped"], self.waiting())  # 記録は消えない
        # キャッシュに無い番号は、待っているあいだは取りに行かない（取得失敗）
        (cache / "3.html").unlink()
        code, out = self.run_main("--cache-dir", str(cache), "--start", "1", "--end", "4", "--stop-after", "1", "--dry-run")
        self.assertEqual((code, self.calls), (0, []))
        self.assertIn("取得失敗 1 件", out)
        u.offline = False
        # 待っていなければ、今までどおりキャッシュに無い番号を取りに行く
        self.seed(count=3)
        self.run_main("--cache-dir", str(cache), "--start", "1", "--end", "4", "--stop-after", "1", "--dry-run")
        self.assertEqual(self.calls, [3])

    def test_429_stops_at_once_and_the_record_is_written(self):
        self.seed()
        before = self.saved()["shops"]
        self.status_of = lambda number, index: 429
        code, out = self.run_main()
        self.assertEqual(code, 1)
        self.assertEqual(self.calls, [1])  # 1 回で止める。読み直さない・残りを取らない
        doc = self.saved()
        self.assertEqual(doc["stopped"], {"at": NOW, "until": NOW + 48 * 3600, "count": 1, "status": "HTTP 429"})
        self.assertEqual(list(doc), ["schema_version", "updated_at", "stopped", "shops"])  # 欄の順は stopped が shops の前
        self.assertEqual(doc["shops"], before)
        self.assertIn("公式サイトに止められた（HTTP 429。続けて 1 回目）", out)
        # 選んだが取らなかった番号は、失敗に数えない
        self.release.assert_called_once_with(SOURCE, [2, 3])

    def test_503_stops_at_once_in_the_same_way(self):
        self.seed()
        self.status_of = lambda number, index: 503 if number == 2 else 200
        code, _ = self.run_main()
        self.assertEqual((code, self.calls), (1, [1, 2]))
        doc = self.saved()
        self.assertEqual((doc["stopped"]["status"], doc["stopped"]["count"]), ("HTTP 503", 1))
        self.release.assert_called_once_with(SOURCE, [3])
        # 取れた店 1 は保存され、止められた店 2 の前回の値は残る
        shops = {item["id"]: item for item in doc["shops"]}
        self.assertEqual(shops[1]["checked_at"], NOW)
        self.assertEqual(shops[2]["checked_at"], NOW - 5 * DAY + 2)
        self.assertEqual(len(shops), 9)

    def test_a_403_of_one_shop_is_its_own_failure_and_the_crawl_goes_on(self):
        self.seed(count=12)
        self.status_of = lambda number, index: 403 if number == 1 else 200
        code, _ = self.run_main()
        self.assertEqual((code, self.calls), (1, [1, 2, 3, 4]))
        doc = self.saved()
        self.assertNotIn("stopped", doc)
        shops = {item["id"]: item for item in doc["shops"]}
        self.assertEqual(shops[1]["checked_at"], NOW - 5 * DAY + 1)  # 前回の値を残す
        self.assertEqual([shops[n]["checked_at"] for n in (2, 3, 4)], [NOW] * 3)
        self.release.assert_not_called()  # 取らなかった番号は無い

    def test_a_403_that_is_not_in_a_row_is_counted_again_after_a_success(self):
        self.seed(count=12)
        self.status_of = lambda number, index: 403 if number in (1, 2, 4) else 200
        code, _ = self.run_main()
        self.assertEqual((code, self.calls), (1, [1, 2, 3, 4]))
        self.assertNotIn("stopped", self.saved())

    def test_a_403_in_three_different_shops_in_a_row_stops_and_keeps_the_rest_unfetched(self):
        self.seed(count=12)
        before = self.saved()["shops"]
        self.status_of = lambda number, index: 403
        code, out = self.run_main()
        self.assertEqual((code, self.calls), (1, [1, 2, 3]))
        doc = self.saved()
        self.assertEqual(doc["stopped"], {"at": NOW, "until": NOW + 48 * 3600, "count": 1, "status": "HTTP 403"})
        self.assertEqual(doc["shops"], before)
        self.assertIn("HTTP 403", out)
        self.release.assert_called_once_with(SOURCE, [4])

    def test_too_many_403_in_one_run_stops_the_run_without_a_record(self):
        self.seed(count=60)  # 割り当て 20 店
        self.status_of = lambda number, index: 200 if index % 3 == 2 else 403  # 403 が 2 店ずつ続き、成功で数え直す
        code, out = self.run_main()
        self.assertEqual(code, 1)
        self.assertEqual(len(self.calls), 14)  # 403 の 10 回目で残りを取らない
        self.assertNotIn("stopped", self.saved())
        self.assertIn("::warning::ジャンカラ: この回の 403 が 10 回に達した", out)
        self.assertEqual(self.release.call_args.args[1], list(range(15, 21)))

    def test_shops_fetched_before_the_stop_are_saved_with_the_record(self):
        self.seed()
        self.status_of = lambda number, index: 429 if number == 3 else 200
        code, _ = self.run_main()
        self.assertEqual(code, 1)
        doc = self.saved()
        shops = {item["id"]: item for item in doc["shops"]}
        self.assertEqual([shops[n]["checked_at"] for n in (1, 2)], [NOW, NOW])
        self.assertEqual(shops[3]["checked_at"], NOW - 5 * DAY + 3)
        self.assertEqual(doc["stopped"]["status"], "HTTP 429")
        self.assertTrue((self.source / "prices.csv").exists())

    def test_the_record_is_written_even_when_the_check_refuses_the_shops(self):
        self.seed()
        original = self.saved()
        self.status_of = lambda number, index: 200 if number == 1 else 429
        with mock.patch.object(u, "validate", side_effect=ValueError("有効な店舗数が異常です")):
            code, _ = self.run_main()
        self.assertEqual(code, 1)
        doc = self.saved()
        self.assertEqual(doc["shops"], original["shops"])  # 取れた店は保存しない。既存の店の中身は変えない
        self.assertEqual(doc["updated_at"], original["updated_at"])
        self.assertEqual(doc["stopped"], {"at": NOW, "until": NOW + 48 * 3600, "count": 1, "status": "HTTP 429"})
        self.assertEqual(list(doc), ["schema_version", "updated_at", "stopped", "shops"])

    def test_a_second_stop_in_the_recent_days_waits_longer(self):
        self.seed(stopped=self.expired())
        self.status_of = lambda number, index: 503
        self.run_main()
        stopped = self.saved()["stopped"]
        self.assertEqual((stopped["count"], stopped["until"] - stopped["at"]), (2, 7 * DAY))

    def test_a_dry_run_that_is_stopped_writes_nothing_and_fails(self):
        self.seed()
        before = self.file.read_bytes()
        self.status_of = lambda number, index: 429
        code, _ = self.run_main("--dry-run")
        self.assertEqual((code, self.file.read_bytes()), (1, before))


class KeepTests(Case):
    def test_an_ordinary_save_keeps_the_record(self):
        self.seed(stopped=self.expired(count=2))
        code, _ = self.run_main()
        self.assertEqual(code, 0)
        doc = self.saved()
        self.assertEqual(doc["stopped"], self.expired(count=2))  # 消さずに書き続ける（recent・回数のため）
        self.assertEqual(list(doc), ["schema_version", "updated_at", "stopped", "shops"])
        self.assertEqual(doc["updated_at"], NOW)

    def test_commit_without_a_record_argument_keeps_the_record_in_the_file(self):
        self.seed(stopped=self.expired())
        u.commit({1: shop(1, NOW)}, [])
        self.assertEqual(self.saved()["stopped"], self.expired())

    def test_a_clock_skewed_record_is_not_written_back(self):
        future = {"at": NOW + 5 * DAY, "until": NOW + 7 * DAY, "count": 1, "status": "HTTP 403"}
        self.seed(stopped=future)
        code, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertGreater(len(self.calls), 0)  # 待たずに取りに行く
        self.assertNotIn("stopped", self.saved())

    def test_no_record_means_no_field(self):
        self.seed()
        self.run_main()
        self.assertNotIn("stopped", self.saved())


class QuotaTests(Case):
    def test_while_recent_every_number_is_never_read_even_on_sunday_or_with_crawl_all(self):
        previous = {n: shop(n, NOW - 5 * DAY + n) for n in range(1, 13)}
        recent = self.expired()
        self.assertIsNone(u.numbers_today(previous, SUNDAY))  # 普段の日曜は全部読む
        self.assertIsNone(u.numbers_today(previous, SUNDAY, {"at": SUNDAY - 70 * DAY, "until": SUNDAY - 68 * DAY, "count": 1,
                                                             "status": "HTTP 403"}))  # 60 日たてば普段どおり
        numbers = u.numbers_today(previous, SUNDAY, {**recent, "at": SUNDAY - 3 * DAY, "until": SUNDAY - DAY})
        self.assertEqual(numbers, [1, 2, 3, 4])  # 12 店の 3 分の 1
        with mock.patch.dict(os.environ, {"CRAWL_ALL": "1"}):
            self.assertIsNone(u.numbers_today(previous, NOW))
            self.assertEqual(u.numbers_today(previous, NOW, recent), [1, 2, 3, 4])  # CRAWL_ALL でも上限が効く

    def test_main_reads_only_the_quota_while_recent_even_with_crawl_all(self):
        self.seed(count=12, stopped=self.expired())
        with mock.patch.dict(os.environ, {"CRAWL_ALL": "1"}):
            code, _ = self.run_main()
        self.assertEqual((code, self.calls), (0, [1, 2, 3, 4]))
        # 比べる: 記録が無ければ CRAWL_ALL は番号を順に全部読む（既知の店の先の未使用番号を stop-after 回まで）
        self.calls.clear()
        self.seed(count=12)
        with mock.patch.dict(os.environ, {"CRAWL_ALL": "1"}):
            self.run_main("--stop-after", "5")
        self.assertEqual(self.calls, list(range(1, 18)))

    def test_the_numbers_not_read_are_left_for_the_next_run(self):
        self.seed(count=12, stopped=self.expired())
        self.run_main()
        shops = {item["id"]: item for item in self.saved()["shops"]}
        self.assertEqual([shops[n]["checked_at"] for n in (1, 2, 3, 4)], [NOW] * 4)
        self.assertTrue(all(shops[n]["checked_at"] < NOW for n in range(5, 13)))  # 古いまま。次の回の先頭になる


class FailingLastTests(Case):
    def test_shops_failing_before_go_last_so_their_403_does_not_stop_the_chain(self):
        # due は古い順なので、取れないままの店（1・2・3）ほど先頭に来る。その店がずっと 403 を返しても、先に取れる店で
        # サイトが開いていることを確かめてから試すので、チェーン全体を止めない（failing_last。6 チェーンと同じ）
        self.seed(count=12)  # 割り当ては 4 店（1〜4）
        tried = {SOURCE: {str(n): (NOW - 10 * DAY, 1) for n in (1, 2, 3)}}  # 前の回に失敗した店（間あけ 1 日は過ぎた）
        self.status_of = lambda number, index: 403 if number in (1, 2, 3) else 200
        with mock.patch.object(seen, "load", lambda path=None: {"schema_version": 1, "files": {}, "tried": tried, "lists": {}}):
            code, out = self.run_main()
        self.assertEqual(self.calls, [4, 1, 2, 3])
        self.assertNotIn("stopped", self.saved())
        self.assertEqual(code, 1)  # 3 店の失敗はある（止めではない）


class MonitorTests(unittest.TestCase):
    def test_jankara_is_watched_for_the_wait_and_the_repeated_stops(self):
        import monitor_freshness
        self.assertEqual(monitor_freshness.STOP_FILES["jankara"], "prices.json")
        self.assertEqual(monitor_freshness.STOP_FILES["kan"], "ocr.json")
        self.assertIn("jankara", monitor_freshness.REQUIRED)
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            record = {"at": NOW - 3600, "until": NOW + 2 * DAY, "count": 3, "status": "HTTP 403"}
            (source / "prices.json").write_text(json.dumps({"stopped": record, "shops": []}), encoding="utf-8")
            self.assertTrue(monitor_freshness.waiting_for_site(source, "jankara", NOW))
            self.assertTrue(monitor_freshness.repeated_stop(source, "jankara", NOW))


if __name__ == "__main__":
    unittest.main()
