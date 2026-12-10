"""公式サイトに止められたあとの待ち（scripts/site_stop.py）を、歌広場以外の 6 チェーンで確かめる。通信はしない。

歌広場の試験は tests/test_update_utahiro_prices.py（待ちの決まり本体）と tests/test_list_refresh.py（店の一覧）。ここでは
メガビッグ・まねきねこ・コート・ダジュール・ビッグエコー・JOYSOUND・JOYJOY が、同じ決まりで動くことを、合成の元データと偽の通信で確かめる。
- 止められた回に stopped が書かれ、残りを取らない／待っているあいだは通信が 0 回（呼ばれたら落ちる）／明けた回は数が絞られる／
  続けて止められると 7 日・30 日／壊れた記録は無いものとして扱う
- ビッグエコー・JOYSOUND・JOYJOY の 403 は、別々の店で 3 店続いたときだけ止められたとみなす
- 店の一覧（update.py）・修復・鮮度の見張り・配信の出力
"""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

import requests

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import crawl_plan  # noqa: E402
import monitor_freshness  # noqa: E402
import net  # noqa: E402
import select_changes  # noqa: E402
import site_stop  # noqa: E402
import update  # noqa: E402
import update_chain_prices as cp  # noqa: E402
import update_cotedazur_prices as cd  # noqa: E402
import update_joyjoy_prices as jj  # noqa: E402
import update_joysound_prices as js  # noqa: E402
import update_maneki_prices as um  # noqa: E402
import update_megabig as mb  # noqa: E402
import update_utahiro_prices as uh  # noqa: E402
import validate_data as v  # noqa: E402

DAY = 86400
COUNT = 9  # 1 チェーンの店の数。割り当て（3 日に 1 回分）は 3 店
QUOTA = math.ceil(COUNT / crawl_plan.EVERY_DAYS)


class Resp:
    """requests.Response の代わり（必要な欄だけ）"""

    def __init__(self, status=200, text="<html></html>", url="", headers=None):
        self.status_code = status
        self.text = text
        self.content = text.encode("utf-8")
        self.url = url
        self.headers = headers or {}
        self.history = []
        self.encoding = "utf-8"

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class Fetcher:
    """偽の通信。answers(url, 何回目か) が Resp か例外を返す。calls に取りに行った URL が残る。"""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []
        self.bytes = 0

    def get(self, url, **kwargs):
        self.calls.append(url)
        answer = self.answers(url, len(self.calls) - 1)
        if isinstance(answer, BaseException):
            raise answer
        answer.url = answer.url or url
        return answer


def forbidden_network(url, index):
    raise AssertionError(f"待っているあいだは通信しないはずです: {url}")


def record_of(stopped=None, **kwargs):
    return {"at": 0, "until": 0, "count": 1, "status": "HTTP 403", **kwargs} if stopped is None else stopped


class ChainCase:
    """チェーンごとの試験の共通部分（混ぜて使う）。サブクラスが seed・run_chain を書く。"""

    FILE = ""            # source/ の中の元データの名前
    STOP_CALLS = 1       # 止められた回に通信する数（店のページ）。403 が 3 店続いたとき止まるチェーンは 3
    STOP_STATUS = "HTTP 403"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.source = self.dir / "source"
        self.source.mkdir()
        self.log = []
        for patcher in (
            mock.patch.object(crawl_plan.seen, "load", lambda *args: {"schema_version": 1, "files": {}, "tried": {}, "lists": {}}),
            mock.patch.object(crawl_plan, "recording", lambda: False),
            mock.patch.dict(os.environ, {"CRAWL_ALL": "1", "JANKARA_TESTING": "1", "GITHUB_ACTIONS": ""}),
            mock.patch("time.sleep", lambda seconds: None),
            # どこかが本当に通信しようとしたら落ちる
            mock.patch.object(requests.Session, "request", side_effect=AssertionError("本当の通信をしてはいけません")),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.now = int(time.time())
        self.base = self.now - 10 * DAY  # 店ごとの確認日時（古い順に i を足す。どの店も取る時期）

    @property
    def data_file(self) -> Path:
        return self.source / self.FILE

    def saved(self) -> dict:
        return json.loads(self.data_file.read_text(encoding="utf-8"))

    def put(self, shops: dict, stopped=None) -> None:
        doc = {"schema_version": 1, "updated_at": self.base, "shops": shops}
        if stopped is not None:
            doc = site_stop.place(doc, stopped)
        self.data_file.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")

    def seed(self, stopped=None) -> None:
        raise NotImplementedError

    def run_chain(self, mode: str):
        """mode: "ok"（どの店も取れる）・"stop"（店のページが止められる）・"closed"（通信したら落ちる）。(成功か, 通信した URL) を返す。"""
        raise NotImplementedError

    def shop_calls(self, calls: list) -> list:
        return calls

    def waiting(self, count=1):
        return {"at": self.now - 60, "until": self.now + 2 * DAY, "count": count, "status": "HTTP 403"}

    def expired(self, count=1):
        """待ちが明けて、日の浅い記録（最後に止められてから 3 日）"""
        return {"at": self.now - 3 * DAY, "until": self.now - DAY, "count": count, "status": "HTTP 403"}

    # --- 共通の試験 ---

    def test_a_stop_is_recorded_and_the_rest_is_not_fetched(self):
        self.seed()
        before = self.saved()["shops"]
        ok, calls = self.run_chain("stop")
        self.assertFalse(ok)
        self.assertEqual(len(self.shop_calls(calls)), self.STOP_CALLS, calls)
        doc = self.saved()
        stopped = doc["stopped"]
        self.assertEqual((stopped["count"], stopped["status"]), (1, self.STOP_STATUS))
        self.assertEqual(stopped["until"], stopped["at"] + 48 * 3600)
        self.assertEqual(list(doc)[-2:], ["stopped", "shops"])  # 欄の順は stopped が shops の前
        self.assertEqual(set(doc["shops"]), set(before))  # 取れなかった店の記録は消えない
        for key, record in before.items():
            self.assertEqual(doc["shops"][key], record, key)

    def test_nothing_is_fetched_while_waiting(self):
        self.seed(self.waiting())
        before = self.data_file.read_bytes()
        for later in (0, 1):
            ok, calls = self.run_chain("closed")  # 呼ばれたら落ちる偽の通信
            self.assertTrue(ok)
            self.assertEqual(calls, [])
            self.assertTrue(any("取りに行きません" in line for line in self.log), self.log)
            self.assertEqual(self.data_file.read_bytes(), before)  # 元データも書き換えない

    def test_a_wait_that_is_nearly_over_still_waits_and_an_expired_one_fetches(self):
        record = {"at": self.now - 2 * DAY + 3600, "until": self.now + 3600 + site_stop.SLACK - 1800 + 1800, "count": 1,
                  "status": "HTTP 403"}
        record["until"] = self.now + site_stop.SLACK - 60  # 開始のずれの分だけ早く明けているので、もう待たない
        self.seed(record)
        ok, calls = self.run_chain("ok")
        self.assertTrue(self.shop_calls(calls))

    def test_after_the_wait_only_the_usual_share_is_fetched_and_the_record_is_kept(self):
        self.seed()
        ok, calls = self.run_chain("ok")
        self.assertEqual(len(self.shop_calls(calls)), self.EXPECTED_ALL, calls)  # 記録が無ければ、全店の回は全店を取る
        self.assertNotIn("stopped", self.saved())
        stopped = self.expired()
        self.seed(stopped)
        ok, calls = self.run_chain("ok")
        self.assertEqual(len(self.shop_calls(calls)), QUOTA, calls)
        self.assertEqual(self.saved()["stopped"], stopped)  # うまく取れた回も記録は消さない（次に止められたら回数を続ける）

    def test_repeated_stops_wait_longer_and_longer(self):
        self.seed(self.expired(count=1))
        ok, _ = self.run_chain("stop")
        self.assertFalse(ok)
        second = self.saved()["stopped"]
        self.assertEqual((second["count"], second["until"] - second["at"]), (2, 7 * DAY))
        self.seed(self.expired(count=2))
        self.run_chain("stop")
        third = self.saved()["stopped"]
        self.assertEqual((third["count"], third["until"] - third["at"]), (3, 30 * DAY))
        self.seed(self.expired(count=3))
        self.run_chain("stop")
        self.assertEqual(self.saved()["stopped"]["until"] - self.saved()["stopped"]["at"], 30 * DAY)
        # 60 日たてば数え直す
        self.seed({"at": self.now - 61 * DAY, "until": self.now - 54 * DAY, "count": 2, "status": "HTTP 403"})
        self.run_chain("stop")
        self.assertEqual(self.saved()["stopped"]["count"], 1)

    def test_a_broken_record_is_treated_as_none(self):
        for broken in ({"at": self.now - 60, "until": (self.now + DAY) * 1000, "count": 1, "status": "HTTP 403"},
                       {"at": self.now - 60, "until": self.now - 120, "count": 1, "status": "HTTP 403"},
                       {"at": self.now - 60, "until": self.now + 90 * DAY, "count": 1, "status": "HTTP 403"},
                       {"at": 1}, "stopped", 7, []):
            with self.subTest(broken=broken):
                self.seed(broken)
                self.log.clear()
                ok, calls = self.run_chain("ok")
                self.assertTrue(self.shop_calls(calls), "壊れた記録で止まってはいけません")
                self.assertNotIn("取りに行きません", "".join(self.log))

    def test_a_clock_ahead_record_is_not_used(self):
        self.seed({"at": self.now + 3 * DAY, "until": self.now + 5 * DAY, "count": 1, "status": "HTTP 403"})
        ok, calls = self.run_chain("ok")
        self.assertTrue(self.shop_calls(calls))


# --- メガビッグ ---

class MegabigTests(ChainCase, unittest.TestCase):
    FILE = "megabig_prices.json"
    EXPECTED_ALL = COUNT
    INDEX = mb.INDEX_URL

    def url(self, number):
        return f"https://megakara.jp/shop/{100 + number}/"

    def seed(self, stopped=None):
        rows = [{"id": f"mb-{100 + n}", "chain": mb.CHAIN, "name": f"メガビッグ テスト{n}", "url": self.url(n)} for n in range(COUNT)]
        (self.dir / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": self.base, "shops": rows}), encoding="utf-8")
        self.put({f"mb-{100 + n}": {"hours": "", "sections": [], "missing": "x", "page": self.url(n), "scope": "all",
                                    "checked_at": self.base + n} for n in range(COUNT)}, stopped)

    def run_chain(self, mode, index=None):
        index_page = "".join(f'<a href="/shop/{100 + n}/">{n}</a>' for n in range(COUNT))

        def answers(url, number):
            if mode == "closed":
                return forbidden_network(url, number)
            if url == self.INDEX:
                return index if index is not None else Resp(200, index_page)
            return Resp(403 if mode == "stop" else 404)

        fetcher = Fetcher(answers)
        with mock.patch.multiple(mb, CHAIN_FILE=self.dir / "chains.json", PRICE_FILE=self.data_file):
            ok = mb.update(log=self.log.append, fetcher=fetcher, now=self.now)
        return ok, fetcher.calls

    def shop_calls(self, calls):
        return [url for url in calls if url != self.INDEX]

    def test_an_index_that_is_forbidden_is_a_stop_and_no_shop_is_fetched(self):
        self.seed()
        chains = (self.dir / "chains.json").read_bytes()
        ok, calls = self.run_chain("ok", index=Resp(403))
        self.assertFalse(ok)
        self.assertEqual(calls, [self.INDEX])
        self.assertEqual(self.saved()["stopped"]["status"], "HTTP 403")
        self.assertEqual(len(self.saved()["shops"]), COUNT)
        self.assertEqual((self.dir / "chains.json").read_bytes(), chains)  # 店の一覧 chains.json は前回のまま

    def test_the_list_is_not_read_while_waiting(self):
        self.seed(self.waiting())
        ok, calls = self.run_chain("closed")
        self.assertEqual(calls, [])

    def test_429_and_503_also_stop(self):
        for status in (429, 503):
            with self.subTest(status=status):
                self.seed()
                fetcher = Fetcher(lambda url, n: Resp(200, "".join(f'<a href="/shop/{100 + i}/">x</a>' for i in range(COUNT)))
                                  if url == self.INDEX else Resp(status))
                with mock.patch.multiple(mb, CHAIN_FILE=self.dir / "chains.json", PRICE_FILE=self.data_file):
                    mb.update(log=self.log.append, fetcher=fetcher, now=self.now)
                self.assertEqual(self.saved()["stopped"]["status"], f"HTTP {status}")


# --- コート・ダジュール ---

class CotedazurTests(ChainCase, unittest.TestCase):
    FILE = "cotedazur_prices.json"
    EXPECTED_ALL = COUNT

    PLAN = [{"label_name": "通常料金", "noon_weekday": [{"price_30": "100"}]}]

    def seed(self, stopped=None, plan=None):
        rows = [{"id": f"cd-{1000 + n}", "chain": "コート・ダジュール", "name": f"店{n}", "url": f"https://www.cotedazur.jp/branch/detail/{1000 + n}.html"}
                for n in range(COUNT)]
        (self.dir / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": self.base, "shops": rows}), encoding="utf-8")
        self.put({f"cd-{1000 + n}": {"shop_code": 1000 + n, "shop_name": f"店{n}", "price_plan": plan if plan is not None else [],
                                     "no_price": "x", "page": rows[n]["url"], "checked_at": self.base + n} for n in range(COUNT)}, stopped)

    def run_chain(self, mode):
        def answers(url, number):
            if mode == "closed":
                return forbidden_network(url, number)
            return Resp(403 if mode == "stop" else 404)

        fetcher = Fetcher(answers)
        with mock.patch.multiple(cd, DATA_FILE=self.data_file, SHOPS_FILE=self.dir / "chains.json"), \
                mock.patch.object(cd.net, "Fetcher", lambda *args, **kwargs: fetcher):
            ok = cd.update(log=self.log.append)
        return ok, fetcher.calls

    def test_a_price_change_does_not_widen_the_share_after_a_stop(self):
        """料金表が変わると、通常料金の店を今回のうちに取り直す。待ちが明けた後は、その分も含めて割り当てまで。"""
        def run(stopped):
            self.seed(stopped, plan=self.PLAN)
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("CRAWL_ALL", None)  # 普段の割り当て（3 日に 1 回分）で動かす
                return self.run_chain("ok")[1]

        usual = run(None)
        self.assertEqual(len(usual), COUNT)  # 1 店目の料金表が変わった（料金なしになった）ので、残りの通常料金の店も取る
        self.assertEqual(len(run(self.expired())), QUOTA)


# --- まねきねこ ---

class ManekiTests(ChainCase, unittest.TestCase):
    FILE = "maneki_prices.json"
    EXPECTED_ALL = COUNT

    def pages(self):
        return {f"mn-{n}": f"https://www.karaokemanekineko.jp/locations/a/b/c{n}-store/" for n in range(COUNT)}

    def seed(self, stopped=None):
        self.put({key: {"modified": "x", "checked_at": self.base + n, "extract": um.EXTRACT, "tables": [], "status": "closed"}
                  for n, key in enumerate(self.pages())}, stopped)

    def run_chain(self, mode):
        calls = []

        class Page:
            def __init__(self, *args, **kwargs):
                pass

            def read_page(self, url, known):
                calls.append(url)
                if mode == "closed":
                    raise AssertionError(f"待っているあいだは通信しないはずです: {url}")
                if mode == "stop":
                    raise um.Throttled("HTTP 403")
                return um.Page(404, "", None, 0)

        with mock.patch.multiple(um, DATA_FILE=self.data_file, shop_pages=self.pages, PageFetcher=Page):
            ok = um.update(log=self.log.append)
        return ok, calls

    def test_pdf_403_is_no_pdf_but_429_and_503_stop(self):
        old = {"etag": "e"}
        for status, stops in ((403, False), (404, False), (429, True), (503, True)):
            with self.subTest(status=status):
                fetcher = Fetcher(lambda url, n, status=status: Resp(status))
                reader = um.PdfReader(fetcher, self.log.append)
                if stops:
                    with self.assertRaises(um.Throttled):
                        reader.read("https://www.karaokemanekineko.jp/wp-content/uploads/a.pdf", old)
                else:
                    self.assertEqual(reader.read("https://www.karaokemanekineko.jp/wp-content/uploads/a.pdf", old), ("gone", None))

    def test_a_stop_keeps_the_record_even_when_the_shops_fetched_so_far_are_not_accepted(self):
        """料金表を読めた店が理由なく減る保存の拒否（accept）の回でも、止められた記録は書く（書かないと翌日また取りに行く）"""
        self.seed()
        doc = self.saved()
        doc["shops"]["mn-0"]["tables"] = [[["a"]]]
        self.data_file.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
        before = self.saved()["shops"]
        ok, calls = self.run_chain("stop")
        self.assertFalse(ok)
        self.assertEqual(self.saved()["stopped"]["count"], 1)
        self.assertEqual(self.saved()["shops"], before)


# --- 403 が別々の店で 3 店続いたときだけ止められたとみなすチェーン ---

class ThreeInARowCase(ChainCase):
    STOP_CALLS = site_stop.FORBIDDEN_IN_A_ROW
    EXPECTED_ALL = COUNT

    def run_sequence(self, statuses: list):
        """店を古い順に取り、i 番目の店の応答を statuses[i]（200・403・429・503・500・"net"）にする。残りは 200。(成功か, 取った店の数) を返す。"""
        raise NotImplementedError

    def test_one_or_two_forbidden_shops_do_not_stop(self):
        for statuses in ([403], [403, 403], [403, 200, 403], [200, 403, 403, 200, 200]):
            with self.subTest(statuses=statuses):
                self.seed()
                ok, fetched = self.run_sequence(statuses)
                self.assertEqual(fetched, COUNT, "止まらず全店を取りに行く")
                self.assertNotIn("stopped", self.saved())

    def test_three_forbidden_shops_in_a_row_stop(self):
        self.seed()
        ok, fetched = self.run_sequence([403, 403, 403])
        self.assertFalse(ok)
        self.assertEqual(fetched, 3)
        self.assertEqual(self.saved()["stopped"]["status"], "HTTP 403")

    def test_a_success_in_between_starts_the_count_again(self):
        self.seed()
        ok, fetched = self.run_sequence([403, 403, 200, 403, 403])
        self.assertEqual(fetched, COUNT)
        self.assertNotIn("stopped", self.saved())
        self.seed()
        ok, fetched = self.run_sequence([403, 403, 200, 403, 403, 403])
        self.assertEqual(fetched, 6)
        self.assertEqual(self.saved()["stopped"]["count"], 1)

    def test_429_and_503_stop_at_once(self):
        for status in (429, 503):
            with self.subTest(status=status):
                self.seed()
                ok, fetched = self.run_sequence([200, status])
                self.assertFalse(ok)
                self.assertEqual(fetched, 2)
                self.assertEqual(self.saved()["stopped"]["status"], f"HTTP {status}")

    def test_a_failure_that_is_not_a_403_does_not_reset_the_count(self):
        self.seed()
        ok, fetched = self.run_sequence([403, "net", 403, 403])
        self.assertEqual(fetched, 4)
        self.assertIn("stopped", self.saved())


class BigechoTests(ThreeInARowCase, unittest.TestCase):
    FILE = "chain_prices.json"

    def seed(self, stopped=None):
        self.put({f"be-{n}": {"hours": "", "sections": [], "notice": "", "price_notes": [], "scope": cp.SCOPE,
                              "checked_at": self.base + n} for n in range(COUNT)}, stopped)

    def run_sequence(self, statuses):
        order = []

        def fetch_shop(fetcher, shop_id, record, budget, log=print):
            order.append(shop_id)
            status = statuses[len(order) - 1] if len(order) <= len(statuses) else 200
            if status == 403:
                raise cp.Forbidden("HTTP 403")
            if status in (429, 503):
                raise cp.Throttled(f"HTTP {status}")
            if status == "net":
                raise requests.ConnectionError("down")
            return {"hours": "", "sections": [], "notice": "", "price_notes": [], "scope": cp.SCOPE, "checked_at": self.now}

        shops = {f"be-{n}": {"id": f"be-{n}", "chain": "ビッグエコー"} for n in range(COUNT)}
        with mock.patch.multiple(cp, DATA_FILE=self.data_file, PARALLEL=1, fetch_shop=fetch_shop,
                                 PacedFetcher=lambda *args, **kwargs: object()), \
                mock.patch.object(cp.update_chains, "load_previous", lambda: shops):
            ok = cp.update(log=self.log.append)
        return ok, len(order)

    def run_chain(self, mode):
        calls = []

        def fetch_shop(fetcher, shop_id, record, budget, log=print):
            calls.append(shop_id)
            if mode == "closed":
                raise AssertionError("待っているあいだは通信しないはずです")
            if mode == "stop":
                raise cp.Forbidden("HTTP 403")
            return {"hours": "", "sections": [], "notice": "", "price_notes": [], "scope": cp.SCOPE, "checked_at": self.now}

        def paced(*args, **kwargs):
            if mode == "closed":
                raise AssertionError("待っているあいだは通信の準備もしないはずです")
            return object()

        shops = {f"be-{n}": {"id": f"be-{n}", "chain": "ビッグエコー"} for n in range(COUNT)}
        with mock.patch.multiple(cp, DATA_FILE=self.data_file, PARALLEL=1, fetch_shop=fetch_shop, PacedFetcher=paced), \
                mock.patch.object(cp.update_chains, "load_previous", lambda: shops):
            ok = cp.update(log=self.log.append)
        return ok, calls

    def test_the_status_of_a_page_becomes_the_matching_exception(self):
        with self.assertRaises(cp.Forbidden):
            cp.check(Resp(403))
        for status in (429, 503):
            with self.assertRaises(cp.Throttled):
                cp.check(Resp(status))
        cp.check(Resp(200))

    def test_a_forbidden_page_is_not_read_again(self):
        """403 は読み直さない（5xx の取り直しの対象にしない）"""
        fetcher = Fetcher(lambda url, n: Resp(403))
        with self.assertRaises(cp.Forbidden):
            cp.read_page(fetcher, "https://big-echo.jp/p/?p=1", "")
        self.assertEqual(len(fetcher.calls), 1)

    def test_four_parallel_workers_stop_after_three_forbidden_shops(self):
        """同時に 4 店を取るときも、403 が 3 店続いたら残りの店は取り始めない（始めた分だけは終わる）"""
        self.seed()
        started = []

        def fetch_shop(fetcher, shop_id, record, budget, log=print):
            started.append(shop_id)
            raise cp.Forbidden("HTTP 403")

        shops = {f"be-{n}": {"id": f"be-{n}", "chain": "ビッグエコー"} for n in range(60)}
        with mock.patch.multiple(cp, DATA_FILE=self.data_file, fetch_shop=fetch_shop, PacedFetcher=lambda *a, **k: object()), \
                mock.patch.object(cp.update_chains, "load_previous", lambda: shops):
            cp.update(log=self.log.append)
        self.assertLessEqual(len(started), 3 + cp.PARALLEL - 1, started)
        self.assertEqual(self.saved()["stopped"]["status"], "HTTP 403")


class JoysoundTests(ThreeInARowCase, unittest.TestCase):
    FILE = "joysound_prices.json"

    def url(self, number):
        return f"https://shop.joysound.com/shop/joysound-{number}"

    def seed(self, stopped=None):
        shops = [{"id": f"js-{n}", "chain": "JOYSOUND", "url": self.url(n)} for n in range(COUNT)]
        (self.dir / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": self.base, "shops": shops}), encoding="utf-8")
        self.put({f"js-{n}": {"page": self.url(n), "scope": js.SCOPE, "status": "priced", "sections": [],
                              "checked_at": self.base + n} for n in range(COUNT)}, stopped)

    def parse(self, html, page, now=None):
        return {"page": page, "scope": js.SCOPE, "status": "priced", "sections": [], "checked_at": self.now}

    def run_with(self, answers):
        fetcher = Fetcher(answers)
        with mock.patch.multiple(js, ROOT=self.dir, DATA_FILE=self.data_file, parse_page=self.parse):
            ok = js.update(log=self.log.append, fetcher=fetcher, now=self.now)
        return ok, fetcher

    def run_sequence(self, statuses):
        def answers(url, index):
            status = statuses[index] if index < len(statuses) else 200
            return requests.ConnectionError("down") if status == "net" else Resp(status)

        ok, fetcher = self.run_with(answers)
        return ok, len(fetcher.calls)

    def run_chain(self, mode):
        def answers(url, index):
            if mode == "closed":
                return forbidden_network(url, index)
            return Resp(403 if mode == "stop" else 200)

        ok, fetcher = self.run_with(answers)
        return ok, fetcher.calls

    def test_the_status_of_a_page_becomes_the_matching_exception(self):
        with self.assertRaises(js.Forbidden):
            js.fetch_html(Fetcher(lambda url, n: Resp(403)), self.url(1))
        for status in (429, 503):
            with self.assertRaises(js.Throttled):
                js.fetch_html(Fetcher(lambda url, n, status=status: Resp(status)), self.url(1))
        self.assertTrue(issubclass(js.Forbidden, js.FetchFailed))  # 1 店だけの 403 は、今までどおり店ごとの失敗


class JoyjoyTests(ThreeInARowCase, unittest.TestCase):
    FILE = "joyjoy_prices.json"

    def url(self, number):
        return f"https://www.joyjoy.co.jp/store/view/shop{number}"

    def seed(self, stopped=None):
        self.put({f"jj-shop{n}": {"page": self.url(n), "rates": [], "withdrawn": "x", "checked_at": self.base + n}
                  for n in range(COUNT)}, stopped)

    def parse(self, url, markup, now=None):
        return {"page": url, "rates": [{"period": "daytime", "windows": [{"days": "", "hours": "", "minimum_yen": 100}]}],
                "checked_at": self.now}

    def run_with(self, answers):
        chains = {f"jj-shop{n}": {"id": f"jj-shop{n}", "chain": "JOYJOY", "url": self.url(n)} for n in range(COUNT)}
        fetcher = Fetcher(answers)
        with mock.patch.multiple(jj, DATA_FILE=self.data_file, QUARANTINE_FILE=self.dir / "none.json", parse_page=self.parse), \
                mock.patch.object(jj.update_chains, "load_previous", lambda: chains):
            ok = jj.update(log=self.log.append, fetcher=fetcher, pause=lambda seconds: None)
        return ok, fetcher

    def run_sequence(self, statuses):
        def answers(url, index):
            status = statuses[index] if index < len(statuses) else 200
            return requests.ConnectionError("down") if status == "net" else Resp(status)

        ok, fetcher = self.run_with(answers)
        return ok, len(fetcher.calls)

    def run_chain(self, mode):
        def answers(url, index):
            if mode == "closed":
                return forbidden_network(url, index)
            return Resp(403 if mode == "stop" else 200)

        ok, fetcher = self.run_with(answers)
        return ok, fetcher.calls

    def test_the_status_of_a_page_becomes_the_matching_exception(self):
        with self.assertRaises(jj.Forbidden):
            jj.fetch_shop(Fetcher(lambda url, n: Resp(403)), self.url(1), self.now)
        for status in (429, 503):
            with self.assertRaises(jj.Throttled):
                jj.fetch_shop(Fetcher(lambda url, n, status=status: Resp(status)), self.url(1), self.now)

    def test_the_early_save_for_closed_shops_keeps_the_record(self):
        """閉店した店を外すだけの回（取らない回）も、止められた記録は消さない"""
        stopped = self.expired()
        self.seed(stopped)
        doc = self.saved()
        doc["shops"]["jj-gone1"] = {"page": "x", "rates": [], "withdrawn": "x", "checked_at": 1}
        doc["shops"]["jj-gone2"] = {"page": "x", "rates": [], "withdrawn": "x", "checked_at": 1}
        doc["shops"]["jj-gone3"] = {"page": "x", "rates": [], "withdrawn": "x", "checked_at": 1}
        self.data_file.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
        ok, calls = self.run_chain("closed")
        self.assertTrue(ok)
        self.assertEqual(calls, [])
        self.assertEqual(self.saved()["stopped"], stopped)
        self.assertNotIn("jj-gone1", self.saved()["shops"])


# --- site_stop.py の共通の部品 ---

class SiteStopPartsTests(unittest.TestCase):
    def test_streak_counts_distinct_shops_and_resets_on_success(self):
        streak = site_stop.Streak()
        self.assertEqual([streak.forbidden("a"), streak.forbidden("a"), streak.forbidden("b")], [False, False, False])
        self.assertTrue(streak.forbidden("c"))
        self.assertTrue(streak.forbidden("d"))  # 数え直すまで止められたまま
        streak.ok()
        self.assertEqual(streak.count, 0)
        self.assertFalse(streak.forbidden("a"))

    def test_place_puts_stopped_before_shops_and_drops_it_without_a_record(self):
        doc = {"schema_version": 1, "updated_at": 5, "stopped": {"x": 1}, "shops": {"a": {}}}
        record = {"at": 1, "until": 2, "count": 1, "status": "HTTP 403"}
        self.assertEqual(list(site_stop.place(doc, record)), ["schema_version", "updated_at", "stopped", "shops"])
        self.assertEqual(list(site_stop.place(doc, None)), ["schema_version", "updated_at", "shops"])
        self.assertEqual(list(site_stop.place({"shops": {}, "updated_at": 1}, record)), ["updated_at", "stopped", "shops"])

    def test_quota_is_the_usual_share_only_after_a_stop(self):
        now = 1_800_000_000
        recent = {"at": now - 3 * DAY, "until": now - DAY, "count": 1, "status": "HTTP 403"}
        self.assertEqual(site_stop.quota(recent, now, 10), 4)
        self.assertEqual(site_stop.quota(recent, now, 9), 3)
        self.assertIsNone(site_stop.quota(None, now, 10))
        self.assertIsNone(site_stop.quota({**recent, "at": now - 61 * DAY, "until": now - 54 * DAY}, now, 10))

    def test_record_into_keeps_the_other_fields_and_the_trailing_newline(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "x.json"
            path.write_text('{"schema_version":1,"updated_at":5,"shops":{"a":{"n":"あ"}}}\n', encoding="utf-8", newline="")
            now = 1_800_000_000
            record = site_stop.record_into(path, "HTTP 429", now)
            self.assertEqual(record, {"at": now, "until": now + 48 * 3600, "count": 1, "status": "HTTP 429"})
            text = path.read_text(encoding="utf-8")
            self.assertTrue(text.endswith("}\n"))
            self.assertEqual(json.loads(text), {"schema_version": 1, "updated_at": 5, "stopped": record, "shops": {"a": {"n": "あ"}}})
            self.assertEqual(list(json.loads(text)), ["schema_version", "updated_at", "stopped", "shops"])
            self.assertIn("あ", text)
            self.assertEqual(site_stop.record_into(path, "HTTP 503", now + 3 * DAY)["count"], 2)
            # ファイルが無い・壊れている・形が違うときは何も書かない
            self.assertIsNone(site_stop.record_into(Path(directory) / "none.json", "HTTP 429", now))
            for body in ("broken", "[]", '{"shops": 1}'):
                path.write_text(body, encoding="utf-8")
                self.assertIsNone(site_stop.record_into(path, "HTTP 429", now))
                self.assertEqual(path.read_text(encoding="utf-8"), body)


# --- 店の一覧（update.py） ---

LISTS = {  # チェーン → (update.py の一覧の関数の名前, 元データ)
    "ビッグエコー": ("be_shops", "chain_prices.json"),
    "まねきねこ": ("maneki_urls", "maneki_prices.json"),
    "JOYSOUND": ("joysound_shops", "joysound_prices.json"),
    "コート・ダジュール": ("cotedazur_shops", "cotedazur_prices.json"),
    "JOYJOY": ("joyjoy_shops", "joyjoy_prices.json"),
}


class ListTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / "source").mkdir()
        self.now = int(time.time())

    def refresh(self, chain, lister, stopped=None, file=None, raw=None):
        """update_chains を、chain の一覧の関数だけ lister にして流す。(一覧の関数を呼んだ数, publish に渡した店) を返す"""
        name, source = LISTS.get(chain, ("utahiroba_shops", "utahiro_prices.json"))
        (self.root / "source" / source).write_text(
            raw or json.dumps({"schema_version": 1, "updated_at": 0, **({"stopped": stopped} if stopped else {}), "shops": {}}) + "\n",
            encoding="utf-8")
        old = [{"id": "x-1", "chain": chain, "name": "a", "url": "https://example.invalid/1"}]
        (self.root / "chains.json").write_text(json.dumps({"updated_at": 1, "shops": old}), encoding="utf-8")
        failing = mock.Mock(side_effect=ValueError("not this test"))
        calls = []

        def listing(*args, **kwargs):
            calls.append(1)
            return lister()

        names = {"be_shops", "joysound_shops", "cotedazur_shops", "round1_shops", "banban_shops", "joyjoy_shops",
                 "clubdam_shops", "maneki_urls", "utahiroba_shops"}
        patched = {key: failing for key in names}
        patched[name] = listing
        publish = mock.Mock()
        with mock.patch.multiple(update, ROOT=self.root, DATA=self.root, request=failing, publish=publish, **patched):
            update.update_chains(delay=0)
        shops = publish.call_args.args[1] if publish.call_args else None
        return len(calls), shops

    def stop_of(self, chain):
        return json.loads((self.root / "source" / LISTS[chain][1]).read_text(encoding="utf-8")).get("stopped")

    def test_list_of_a_waiting_chain_is_not_read_and_the_old_list_is_kept(self):
        for chain in LISTS:
            with self.subTest(chain=chain):
                record = {"at": self.now - 60, "until": self.now + DAY, "count": 1, "status": "HTTP 403"}
                calls, shops = self.refresh(chain, lambda: self.fail("一覧を取ってはいけません"), record)
                self.assertEqual(calls, 0)
                self.assertEqual([row["id"] for row in shops if row["chain"] == chain], ["x-1"])
                self.assertEqual(self.stop_of(chain), record)
                # 壊れた記録・待ちの明けた記録のときは、普段どおり取りに行く
                for broken in ({"at": 1}, {"at": self.now - 7200, "until": self.now - 60, "count": 1, "status": "HTTP 403"}):
                    calls, shops = self.refresh(chain, lambda: [{"id": "x-1", "chain": chain, "name": "a"}], broken)
                    self.assertEqual(calls, 1)

    def test_a_stopped_list_is_recorded_in_the_source_of_that_chain(self):
        for chain in LISTS:
            for error, status in ((update.FetchStopped("429 https://x", "HTTP 429"), "HTTP 429"),
                                  (update.ListBlocked("403 https://x"), "HTTP 403")):
                with self.subTest(chain=chain, status=status):
                    def lister(error=error):
                        raise error

                    calls, shops = self.refresh(chain, lister)
                    self.assertEqual(calls, 1)
                    record = self.stop_of(chain)
                    self.assertEqual((record["count"], record["status"]), (1, status))
                    self.assertEqual(record["until"] - record["at"], 48 * 3600)
                    self.assertEqual([row["id"] for row in shops], ["x-1"])  # 一覧は前回のまま

    def test_other_failures_are_not_a_stop(self):
        for chain in LISTS:
            for error in (ValueError("読めない"), requests.ConnectionError("down"), requests.HTTPError("HTTP 500")):
                with self.subTest(chain=chain, error=error):
                    def lister(error=error):
                        raise error

                    self.refresh(chain, lister)
                    self.assertIsNone(self.stop_of(chain))

    def test_utahiro_list_stop_is_not_recorded_as_before(self):
        """歌広場は、一覧が止められても記録しない（同じ回の料金の取得が 1 件目で受けて記録する）"""
        def lister():
            raise update.ListBlocked("403 https://x")

        self.refresh("歌広場", lister)
        doc = json.loads((self.root / "source" / "utahiro_prices.json").read_text(encoding="utf-8"))
        self.assertNotIn("stopped", doc)

    def test_a_missing_or_broken_source_file_is_left_alone(self):
        (self.root / "source" / "chain_prices.json").write_text("broken", encoding="utf-8")
        with mock.patch.object(update, "ROOT", self.root):
            update.note_stop("ビッグエコー", update.ListBlocked("403 x"))
            update.note_stop("まねきねこ", update.ListBlocked("403 x"))  # ファイルが無い
        self.assertEqual((self.root / "source" / "chain_prices.json").read_text(encoding="utf-8"), "broken")
        self.assertFalse((self.root / "source" / "maneki_prices.json").exists())

    def test_request_turns_403_into_a_stop_only_for_entry_pages(self):
        session = mock.Mock()
        session.get.return_value = Resp(403)
        self.assertEqual(update.request(session, "https://x", entry=False).status_code, 403)
        with self.assertRaises(update.ListBlocked) as caught:
            update.request(session, "https://x", entry=True)
        self.assertEqual(caught.exception.status, "HTTP 403")
        self.assertEqual(session.get.call_count, 2)  # 読み直さない
        for status in (429, 503):
            session.get.return_value = Resp(status)
            with self.assertRaises(update.FetchStopped) as caught:
                update.request(session, "https://x")
            self.assertEqual(caught.exception.status, f"HTTP {status}")

    def test_maneki_new_shop_page_403_stops_but_other_chains_new_shop_403_is_a_failure(self):
        old = []

        def run(stop_on_403):
            with mock.patch.object(update, "request", lambda session, url, **kwargs: Resp(403)), \
                    mock.patch.object(update, "worker_session", lambda: object()):
                update.details(["https://www.karaokemanekineko.jp/locations/a/b/c-store/"], lambda url, markup: {"id": 1},
                               old, object(), 0, stop_on_403=stop_on_403)

        with self.assertRaises(update.FetchStopped) as caught:
            run(True)
        self.assertEqual(caught.exception.status, "HTTP 403")
        with self.assertRaises(ValueError):  # 今までどおり、その店の取得の失敗（前回の一覧を残す）
            run(False)

    def test_the_hand_run_big_echo_entry_does_not_fetch_while_waiting(self):
        record = {"at": self.now - 60, "until": self.now + DAY, "count": 1, "status": "HTTP 403"}
        (self.root / "source" / "chain_prices.json").write_text(
            json.dumps({"schema_version": 1, "updated_at": 0, "stopped": record, "shops": {}}), encoding="utf-8")
        with mock.patch.multiple(update, ROOT=self.root, DATA=self.root, request=mock.Mock(side_effect=AssertionError("通信しない"))):
            self.assertTrue(update.update_be_prices(delay=0))

    def test_publish_keeps_stopped(self):
        record = {"at": 1, "until": 2, "count": 1, "status": "HTTP 403"}
        with mock.patch.object(update, "DATA", self.root):
            update.publish("chain_prices.json", {"a": {}}, 5, record)
        self.assertEqual(list(json.loads((self.root / "chain_prices.json").read_text(encoding="utf-8"))),
                         ["schema_version", "updated_at", "stopped", "shops"])


# --- まわり（修復・鮮度の見張り・公開・配信の出力・ホスト） ---

CHAIN_FILES = {"bigecho": "chain_prices.json", "maneki": "maneki_prices.json", "megabig": "megabig_prices.json",
               "joysound": "joysound_prices.json", "joyjoy": "joyjoy_prices.json", "cotedazur": "cotedazur_prices.json",
               "utahiro": "utahiro_prices.json"}


class SurroundingTests(unittest.TestCase):
    def test_every_chain_with_a_stop_record_is_watched_registered_and_kept_by_repair(self):
        self.assertEqual(monitor_freshness.STOP_FILES, CHAIN_FILES)
        # update.py が一覧を取るのはメガビッグ以外の 6 チェーン（メガビッグは update_megabig.py が一覧も取る）
        self.assertEqual(sorted(update.STOP_FILES.values()), sorted(set(CHAIN_FILES.values()) - {"megabig_prices.json"}))
        raw = {Path(path).name for path in v.RAW.values()}
        self.assertTrue(set(CHAIN_FILES.values()) <= raw)
        # 巡回の記録（seen.py）の元データと同じファイル
        import seen
        for name, file in CHAIN_FILES.items():
            self.assertEqual(seen.TRACKED[name], f"source/{file}")

    def test_repair_keeps_the_record_of_every_chain(self):
        record = {"at": 1_800_000_000, "until": 1_800_000_000 + 2 * DAY, "count": 1, "status": "HTTP 403"}
        for name, file in CHAIN_FILES.items():
            with self.subTest(chain=name), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / file
                current = json.dumps({"schema_version": 1, "updated_at": 9, "stopped": record, "shops": {"x": {"new": 1}}}).encode()
                restored = json.dumps({"schema_version": 1, "updated_at": 5, "shops": {"x": {"old": 1}}}).encode()
                path.write_bytes(restored)
                v._keep_site_stop(path, current, restored)
                doc = json.loads(path.read_text(encoding="utf-8"))
                self.assertEqual((doc["stopped"], doc["shops"], doc["updated_at"]), (record, {"x": {"old": 1}}, 5))

    def test_a_stop_record_is_accepted_by_the_shape_check_of_every_source(self):
        record = {"at": 1_800_000_000, "until": 1_800_000_000 + 2 * DAY, "count": 1, "status": "HTTP 403"}
        for name, file in CHAIN_FILES.items():
            with self.subTest(chain=name):
                doc = v._json_bytes(json.dumps({"schema_version": 1, "updated_at": 5, "stopped": record, "shops": {}}).encode(), file)
                self.assertEqual(doc["stopped"], record)

    def test_freshness_watch_warns_while_waiting_for_every_chain(self):
        import hashlib
        import lzma

        now = 1_800_000_000
        for name, file in CHAIN_FILES.items():
            with self.subTest(chain=name), tempfile.TemporaryDirectory() as directory:
                dist = Path(directory) / "dist"
                source = Path(directory) / "source"
                dist.mkdir()
                source.mkdir()
                files = {}
                for entry in (*monitor_freshness.REQUIRED, name):
                    data = lzma.compress(b'{"schema_version":1,"shops":[{"id":1}]}')
                    (dist / f"{entry}.json.xz").write_bytes(data)
                    files[entry] = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data), "count": 1,
                                    "checked_at": now - 5 * DAY if entry == name else now}
                (dist / "manifest.json").write_text(json.dumps({"schema_version": 2, "files": files}), encoding="utf-8")
                stale = lambda: [issue for issue in monitor_freshness.inspect(dist, now, 72, source) if name in issue]  # noqa: E731
                self.assertTrue(stale())  # 記録が無ければ、今までどおり失敗
                (source / file).write_text(json.dumps({"stopped": {"at": now - 4 * DAY, "until": now + DAY, "count": 1, "status": "HTTP 403"},
                                                       "shops": {}}), encoding="utf-8")
                self.assertEqual(stale(), [])
                (source / file).write_text(json.dumps({"stopped": {"at": now - 9 * DAY, "until": now - 3 * DAY, "count": 1, "status": "HTTP 403"},
                                                       "shops": {}}), encoding="utf-8")
                self.assertTrue(stale())  # 明けて 36 時間を過ぎても進んでいなければ失敗

    def test_a_change_of_only_stopped_is_not_reverted_by_select_changes(self):
        shops = {"a": {"checked_at": 1, "x": 1}}
        old = {"schema_version": 1, "updated_at": 1, "shops": shops}
        with_stop = {"schema_version": 1, "updated_at": 2, "stopped": {"at": 5, "until": 6, "count": 1, "status": "HTTP 403"},
                     "shops": {"a": {"checked_at": 2, "x": 1}}}
        self.assertNotEqual(select_changes.without_clock(with_stop), select_changes.without_clock(old))
        # 確認日時だけが違う回は、今までどおり戻す（stopped が同じなら）
        again = {**with_stop, "updated_at": 3, "shops": {"a": {"checked_at": 3, "x": 1}}}
        self.assertEqual(select_changes.without_clock(again), select_changes.without_clock(with_stop))
        for file in CHAIN_FILES.values():
            self.assertIn(f"source/{file}", select_changes.FILES)

    def test_no_two_chains_share_a_host(self):
        """同じホストを取るチェーンは無い（あれば、片方が止められたらもう片方も待つ作りが要る）"""
        def host(url):
            return urlsplit(url).hostname

        hosts = {
            "メガビッグ": {host(mb.INDEX_URL)},
            "ビッグエコー": {host(cp.POINT_API), host(cp.SHORT_URL), *(host(prefix) for prefix in cp.ALLOWED_PAGE_HOSTS),
                            host(update.BIGECHO_API)},
            "まねきねこ": {host(update.MANEKI_URL), host(update.MANEKI_AJAX), host(um.PDF_URL.pattern.replace("\\", "").split("[")[0])},
            "コート・ダジュール": {host(cd.BASE_URL), host(update.COTE_BASE)},
            "JOYSOUND": {host(update.JOYSOUND_SITEMAP)},
            "JOYJOY": {jj.ALLOWED_HOST, host(update.JOYJOY_BASE)},
            "歌広場": {uh.HOST, host(update.UTAHIROBA_BASE)},
        }
        self.assertEqual(hosts["JOYSOUND"], {"shop.joysound.com"})
        names = list(hosts)
        for i, first in enumerate(names):
            for second in names[i + 1:]:
                self.assertFalse(hosts[first] & hosts[second], (first, second, hosts[first] & hosts[second]))
        # チェーンの中の複数のホスト（ビッグエコー）は 1 つの記録で扱う
        self.assertEqual(hosts["ビッグエコー"], {"shop.big-echo.jp", "big-echo.jp"})


@unittest.skipUnless(shutil.which("node"), "node が無い")
class OutputUnchangedTests(unittest.TestCase):
    """stopped があっても無くても、配信（v2 の build・publish、v3 の変換）の出力は 1 バイトも変わらない。"""

    def build(self, directory: Path, with_stop: bool) -> dict:
        shutil.copytree(ROOT / "scripts", directory / "scripts", ignore=shutil.ignore_patterns("__pycache__", "node_modules"))
        shutil.copytree(ROOT / "schema", directory / "schema")
        shutil.copytree(ROOT / "source", directory / "source")
        shutil.copy(ROOT / "chains.json", directory / "chains.json")
        if with_stop:
            now = 1_800_000_000
            record = {"at": now, "until": now + 2 * DAY, "count": 1, "status": "HTTP 403"}
            for file in CHAIN_FILES.values():
                path = directory / "source" / file
                if path.exists():
                    doc = json.loads(path.read_text(encoding="utf-8"))
                    path.write_text(json.dumps(site_stop.place(doc, record), ensure_ascii=False, separators=(",", ":")) + "\n",
                                    encoding="utf-8")
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "CONVERT_DATE": "2026-12-10", "CONVERT_TODAY": "2026-12-10"}
        env.pop("GITHUB_ACTIONS", None)
        subprocess.run(["node", "scripts/convert.mjs"], cwd=directory, env=env, check=True, capture_output=True)
        subprocess.run([sys.executable, "scripts/publish.py"], cwd=directory, env=env, check=True, capture_output=True)
        # v3 は、いまの元データでは必須のジャンカラが金額なしなので終了コード 2（一部だけ作った）になる。0 か 2 で、出力と知らせが同じことを見る
        v3 = subprocess.run(["node", "scripts/v3/convert_v3.mjs", "--today", "2026-12-10"], cwd=directory, env=env,
                            capture_output=True)
        self.assertIn(v3.returncode, (0, 2), v3.stderr.decode("utf-8", "replace")[-500:])
        notice = (v3.stdout + v3.stderr).replace(directory.name.encode(), b"<tmp>")  # 知らせの中の作業フォルダの名前は回ごとに違う
        out = {"v3 の終了コードと知らせ": bytes([v3.returncode]) + notice}
        for folder, pattern in (("build", "*.json"), ("build/v3", "*.jsonl"), ("dist", "*.xz")):
            for path in sorted((directory / folder).glob(pattern)):
                out[f"{folder}/{path.name}"] = path.read_bytes()
        return out

    def test_build_and_convert_output_do_not_depend_on_stopped(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            plain = self.build(Path(first), False)
            stopped = self.build(Path(second), True)
        self.assertTrue(any(name.startswith("build/v3/") for name in plain), sorted(plain))
        self.assertTrue(any(name.startswith("dist/") for name in plain), sorted(plain))
        self.assertEqual(sorted(plain), sorted(stopped))
        for name in plain:
            self.assertEqual(plain[name], stopped[name], name)


if __name__ == "__main__":
    unittest.main()
