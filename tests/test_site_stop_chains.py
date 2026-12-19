"""公式サイトに止められたあとの待ち（scripts/site_stop.py）を、歌広場以外の 6 チェーンで確かめる。通信はしない。

歌広場の試験は tests/test_update_utahiro_prices.py（待ちの決まり本体）と tests/test_list_refresh.py（店の一覧）。ここでは
メガビッグ・まねきねこ・コート・ダジュール・ビッグエコー・JOYSOUND・JOYJOY が、同じ決まりで動くことを、合成の元データと偽の通信で確かめる。
- 止められた回に stopped が書かれ、残りを取らない／待っているあいだは通信が 0 回（呼ばれたら落ちる）／明けた回は数が絞られる／
  続けて止められると 7 日・30 日／壊れた記録は無いものとして扱う
- 店のページの 403 は、別々の店で 3 店続いたときだけ止められたとみなす。前から失敗している店の 403 は、その回に店のページが
  1 回でも取れた後は数えない。1 回の実行で 403 が 10 回に達したら、止めの記録は書かずに残りを取らない
- 巡回の記録（seen.json。本物の seen.mark）と時計を進めて 30 日ぶん流す模擬（1 店だけ・数店だけがずっと 403 でもチェーンが止まり続けない、など）
- 店の一覧（update.py）・修復・鮮度の見張り
配信の出力が stopped で変わらないことは tests/test_v3_site_stop_output.py（重いので巡回の関門から外してある）。
"""
from __future__ import annotations

import json
import math
import os
import re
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
import seen  # noqa: E402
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
COUNT = 9  # 1 チェーンの店の数（基本の試験）。割り当て（3 日に 1 回分）は 3 店
QUOTA = math.ceil(COUNT / crawl_plan.EVERY_DAYS)
ORIGINAL_LOAD, ORIGINAL_SAVE = seen.load, seen.save
BE_PAGE = """
<html><head><script type="application/ld+json">{"@type": "LocalBusiness", "url": "https://big-echo.jp/?p=NUMBER"}</script></head><body>
<dl><dt>営業時間</dt><dd><div>月曜日  9:00～2:00</div></dd></dl>
<div id="price"><h3>30分料金（税込）</h3><h4>OPEN～18：00</h4>
<table><tr><th></th><th>月～金</th></tr><tr><th>会員</th><td>200円</td></tr></table></div>
</body></html>
"""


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


def answer(status, ok=None):
    """status（200・403・429・503・"net"）に当たる応答。200 は ok（なければ Resp(200)）。"net" は通信の失敗。"""
    if status == "net":
        return requests.ConnectionError("down")
    if status == 200:
        return ok if ok is not None else Resp(200)
    return Resp(status)


class ChainCase:
    """チェーンごとの試験の共通部分（混ぜて使う）。サブクラスが seed・run_with を書く。

    run_with(status_of, closed=False) は、1 回の取得を動かして (成功か, 取りに行った店の ID の並び) を返す。status_of(店の ID, 何回目か) が
    その店の応答（200・403・429・503・"net"）を決める。取りに行く前に calls へ店を足すので、待っているあいだに通信すれば calls に残る。
    """

    FILE = ""            # source/ の中の元データの名前
    STOP_STATUS = "HTTP 403"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.source = self.dir / "source"
        self.source.mkdir()
        self.seen_path = self.dir / "seen.json"
        self.log = []
        self.count = COUNT
        self.keys = []
        self.start = int(time.time())
        self.now = self.start
        self.base = self.start - 10 * DAY  # 店ごとの確認日時（古い順に i 秒を足す。どの店も取る時期）
        for patcher in (
            mock.patch.object(seen, "load", lambda path=None: {"schema_version": 1, "files": {}, "tried": {}, "lists": {}}),
            mock.patch.object(seen, "save", lambda state, path=None: None),
            mock.patch.object(crawl_plan, "recording", lambda: False),
            # CRAWL_DEADLINE は消す: refresh.yml は本物の時刻で締め切りを置くので、時計を何日も進める試験では
            # 「締め切りを過ぎた」になって 1 店も取らなくなる（2026-12-11 の定期実行が Test parsers で落ちた）
            mock.patch.dict(os.environ, {"CRAWL_ALL": "1", "JANKARA_TESTING": "1", "GITHUB_ACTIONS": "", "CRAWL_DEADLINE": ""}),
            mock.patch("time.sleep", lambda seconds: None),
            mock.patch("time.time", lambda: float(self.now)),
            # どこかが本当に通信しようとしたら落ちる
            mock.patch.object(requests.Session, "request", side_effect=AssertionError("本当の通信をしてはいけません")),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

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

    def seed(self, stopped=None, count=COUNT) -> None:
        raise NotImplementedError

    def run_with(self, status_of, closed=False):
        raise NotImplementedError

    def run_chain(self, mode: str):
        """mode: "ok"（どの店も取れる）・"stop"（店のページが全部 403）・"closed"（通信したら落ちる）。(成功か, 取った店) を返す。"""
        def status_of(key, index):
            if mode == "closed":
                raise AssertionError(f"待っているあいだは通信しないはずです: {key}")
            return 403 if mode == "stop" else 200

        return self.run_with(status_of, closed=mode == "closed")

    def run_sequence(self, statuses: list):
        """店を古い順に取り、i 番目の店の応答を statuses[i] にする（残りは 200）。(成功か, 取った店の数) を返す。"""
        ok, calls = self.run_with(lambda key, index: statuses[index] if index < len(statuses) else 200)
        return ok, len(calls)

    def waiting(self, count=1):
        return {"at": self.now - 60, "until": self.now + 2 * DAY, "count": count, "status": "HTTP 403"}

    def expired(self, count=1):
        """待ちが明けて、日の浅い記録（最後に止められてから 3 日）"""
        return {"at": self.now - 3 * DAY, "until": self.now - DAY, "count": count, "status": "HTTP 403"}

    # --- 止められた回・待ち・明けた後 ---

    def test_a_stop_is_recorded_and_the_rest_is_not_fetched(self):
        self.seed()
        before = self.saved()["shops"]
        ok, calls = self.run_chain("stop")
        self.assertFalse(ok)
        self.assertEqual(len(calls), site_stop.FORBIDDEN_IN_A_ROW, calls)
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
        for _ in range(2):
            ok, calls = self.run_chain("closed")  # 呼ばれたら落ちる偽の通信
            self.assertTrue(ok)
            self.assertEqual(calls, [])
            self.assertTrue(any("取りに行きません" in line for line in self.log), self.log)
            self.assertEqual(self.data_file.read_bytes(), before)  # 元データも書き換えない

    def test_a_wait_that_is_nearly_over_still_waits_and_an_expired_one_fetches(self):
        # 待ちは SLACK（4 時間）だけ早く明ける。あと SLACK + 60 秒あるうちは待ち（通信 0 回）、SLACK - 60 秒になれば取りに行く
        for remaining, waits in ((site_stop.SLACK + 60, True), (site_stop.SLACK - 60, False)):
            with self.subTest(remaining=remaining):
                self.seed({"at": self.now - 2 * DAY + remaining, "until": self.now + remaining, "count": 1, "status": "HTTP 403"})
                ok, calls = self.run_chain("closed" if waits else "ok")
                self.assertEqual(bool(calls), not waits)

    def test_after_the_wait_only_the_usual_share_is_fetched_and_the_record_is_kept(self):
        self.seed()
        ok, calls = self.run_chain("ok")
        self.assertEqual(len(calls), COUNT, calls)  # 記録が無ければ、全店の回は全店を取る
        self.assertNotIn("stopped", self.saved())
        stopped = self.expired()
        self.seed(stopped)
        ok, calls = self.run_chain("ok")
        self.assertEqual(len(calls), QUOTA, calls)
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
                self.assertTrue(calls, "壊れた記録で止まってはいけません")
                self.assertNotIn("取りに行きません", "".join(self.log))

    def test_a_clock_ahead_record_is_not_used_and_not_written_back(self):
        """at が今より先（時計の狂い）の記録は、待たずに取りに行き、保存するときに欄が消える（そのときが来て本当に待たない）"""
        self.seed({"at": self.now + 3 * DAY, "until": self.now + 5 * DAY, "count": 1, "status": "HTTP 403"})
        ok, calls = self.run_chain("ok")
        self.assertTrue(calls)
        self.assertNotIn("stopped", self.saved())

    # --- 403 の数え方 ---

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

    def test_the_run_stops_after_ten_forbidden_responses_without_a_record(self):
        """403 と成功が交互に続いて数え直され続けても、1 回の実行で 403 が 10 回に達したら残りを取らない（止めの記録は書かない）"""
        self.seed(count=24)
        ok, calls = self.run_with(lambda key, index: 403 if index % 2 == 0 else 200)
        self.assertEqual(len(calls), 19)  # 10 回目の 403 は 19 番目の通信
        self.assertNotIn("stopped", self.saved())
        self.assertTrue(any(line.startswith("::warning::") and "10" in line for line in self.log), self.log)

    # --- 前から失敗している店・順番・打ち切った回の数え方 ---

    def persist(self):
        """巡回の記録を一時フォルダの seen.json に本当に書く（crawl_plan.due・seen.mark がそれを読み書きする）。普段の割り当てで取る。"""
        for patcher in (
            mock.patch.object(seen, "load", lambda path=None: ORIGINAL_LOAD(path or self.seen_path)),
            mock.patch.object(seen, "save", lambda state, path=None: ORIGINAL_SAVE(state, path or self.seen_path)),
            mock.patch.object(crawl_plan, "recording", lambda: True),
            mock.patch.dict(os.environ, {"CRAWL_ALL": ""}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def simulate(self, days: int, status_of, count=30, first=0):
        """days 日ぶん、1 日 1 回、本物の seen.mark を挟んで流す。status_of(日, 店, その回の何回目か) が応答。日ごとの結果の一覧を返す。"""
        self.persist()
        self.seed(count=count)
        results = []
        for day in range(first, days):
            self.now = self.start + day * DAY
            before = self.saved().get("stopped")
            ok, calls = self.run_with(lambda key, index, day=day: status_of(day, key, index))
            seen.mark(root=self.dir, path=self.seen_path)
            doc = self.saved()
            stopped = doc.get("stopped")
            results.append({
                "day": day, "calls": calls, "ok": ok,
                "stopped_now": bool(stopped) and stopped != before and stopped["at"] == self.now,
                "stopped": stopped,
                "over14": sum(1 for record in doc["shops"].values() if self.now - record.get("checked_at", 0) > 14 * DAY),
            })
        return results

    def test_one_shop_that_is_always_forbidden_never_stops_the_chain(self):
        """1 店だけ毎回 403、ほかは成功: 止めの記録は 1 度も書かれない"""
        self.persist()
        self.seed(count=30)
        bad = self.keys[0]
        results = self.simulate(30, lambda day, key, index: 403 if key == bad else 200)
        self.assertFalse([r["day"] for r in results if r["stopped"]], "止めの記録が書かれた")
        self.assertTrue(any(bad in r["calls"] for r in results), "その店も取りに行く")
        self.assertTrue(sum(len(r["calls"]) for r in results) >= 25 * 3)

    def test_three_shops_with_the_same_last_checked_day_stop_at_most_once(self):
        """最後に確かめた日が同じ 3 店（いちばん古い店）が毎回 403: 止めは多くて最初の 1 回（count 1）まで。全店が 14 日を超えることは無い"""
        self.persist()
        self.seed(count=30)
        bad = set(self.keys[:3])
        results = self.simulate(30, lambda day, key, index: 403 if key in bad else 200)
        self.assertEqual(max((r["stopped"]["count"] for r in results if r["stopped"]), default=0), 1,
                         [(r["day"], r["stopped"]) for r in results if r["stopped_now"]])
        self.assertLessEqual(sum(r["stopped_now"] for r in results), 1)
        # 14 日を超えるのは、ずっと 403 の 3 店だけ（ほかの店は、いつも通り回って確かめられている）
        self.assertLessEqual(max(r["over14"] for r in results), 3)
        self.assertEqual(results[-1]["over14"], 3)

    def test_from_one_day_on_every_shop_is_forbidden_and_the_wait_grows_to_30_days(self):
        """ある日から全店が 403: 3 回で止まり、2 日 → 7 日 → 30 日と待つ。待ちのあいだの通信は 0。明けた回の通信は 3 回"""
        results = self.simulate(46, lambda day, key, index: 200 if day < 2 else 403)
        fetch_days = [r["day"] for r in results if r["day"] >= 2 and r["calls"]]
        self.assertEqual(fetch_days, [2, 4, 11, 41])
        for r in results:
            if r["day"] >= 2:
                self.assertEqual(len(r["calls"]), 3 if r["day"] in fetch_days else 0, r["day"])
        notes = [(r["stopped"]["count"], r["stopped"]["until"] - r["stopped"]["at"]) for r in results if r["stopped_now"]]
        self.assertEqual(notes, [(1, 2 * DAY), (2, 7 * DAY), (3, 30 * DAY), (4, 30 * DAY)])

    def test_from_the_middle_of_a_run_every_shop_is_forbidden(self):
        """途中から全店が 403（何店か成功した後）: 前回は取れた店が 3 店続いた所で止まる"""
        results = self.simulate(3, lambda day, key, index: 200 if day < 2 or index < 2 else 403)
        last = results[2]
        self.assertEqual(len(last["calls"]), 5)  # 成功 2 店 + 403 の 3 店
        self.assertTrue(last["stopped_now"])
        self.assertEqual(last["stopped"]["count"], 1)

    def test_when_half_of_the_shops_are_forbidden_at_most_ten_responses_a_day(self):
        """半分の店が毎回 403: 1 回の 403 が 10 回を超えない（毎日何十回も 403 を受け続けない）"""
        self.persist()
        self.seed(count=90)
        bad = {key for number, key in enumerate(self.keys) if number % 2 == 0}
        results = self.simulate(30, lambda day, key, index: 403 if key in bad else 200, count=90)
        forbidden = [sum(1 for key in r["calls"] if key in bad) for r in results]
        self.assertLessEqual(max(forbidden), site_stop.MAX_FORBIDDEN_IN_RUN)
        self.assertEqual(forbidden[0], site_stop.MAX_FORBIDDEN_IN_RUN)
        self.assertTrue(any(r["stopped"] is None for r in results[:1]))

    def test_shops_chosen_but_not_fetched_in_a_stopped_run_are_not_counted_as_failures(self):
        """止められた回に選んだだけで取らなかった店は、失敗に数えない（数えると、明けた回に選ぶ店が全部『前から失敗している店』になる）"""
        results = self.simulate(1, lambda day, key, index: 403, count=30)
        self.assertEqual(len(results[0]["calls"]), 3)
        failing = crawl_plan.failing(self.source_name(), ORIGINAL_LOAD(self.seen_path))
        self.assertEqual(failing, set(results[0]["calls"]))

    def source_name(self) -> str:
        return f"source/{self.FILE}"


# --- メガビッグ ---

class MegabigTests(ChainCase, unittest.TestCase):
    FILE = "megabig_prices.json"
    INDEX = mb.INDEX_URL

    def url(self, number):
        return f"https://megakara.jp/shop/{100 + number}/"

    def seed(self, stopped=None, count=COUNT):
        self.count = count
        self.keys = [f"mb-{100 + n}" for n in range(count)]
        rows = [{"id": key, "chain": mb.CHAIN, "name": f"メガビッグ テスト{n}", "url": self.url(n)} for n, key in enumerate(self.keys)]
        (self.dir / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": self.base, "shops": rows}), encoding="utf-8")
        self.put({key: {"hours": "", "sections": [], "missing": "x", "page": self.url(n), "scope": "all",
                        "checked_at": self.base + n} for n, key in enumerate(self.keys)}, stopped)

    def run_with(self, status_of, closed=False, index=None):
        calls = []
        index_page = "".join(f'<a href="/shop/{100 + n}/">{n}</a>' for n in range(self.count))

        def answers(url, number):
            if closed:
                calls.append(url)
                return forbidden_network(url, number)
            if url == self.INDEX:
                return index if index is not None else Resp(200, index_page)
            key = f"mb-{url.rstrip('/').rsplit('/', 1)[1]}"
            calls.append(key)
            return answer(status_of(key, len(calls) - 1), Resp(404))  # 200 は「ページは取れたが料金表がない」（ページがない 404）の応答

        fetcher = Fetcher(answers)
        with mock.patch.multiple(mb, CHAIN_FILE=self.dir / "chains.json", PRICE_FILE=self.data_file):
            ok = mb.update(log=self.log.append, fetcher=fetcher, now=self.now)
        return ok, calls

    def test_an_index_that_is_forbidden_is_a_stop_and_no_shop_is_fetched(self):
        self.seed()
        chains = (self.dir / "chains.json").read_bytes()
        ok, calls = self.run_with(lambda key, index: 200, index=Resp(403))
        self.assertFalse(ok)
        self.assertEqual(calls, [])
        self.assertEqual(self.saved()["stopped"]["status"], "HTTP 403")
        self.assertEqual(len(self.saved()["shops"]), COUNT)
        self.assertEqual((self.dir / "chains.json").read_bytes(), chains)  # 店の一覧 chains.json は前回のまま

    def test_the_list_is_not_read_while_waiting(self):
        self.seed(self.waiting())
        ok, calls = self.run_chain("closed")
        self.assertEqual(calls, [])


# --- コート・ダジュール ---

class CotedazurTests(ChainCase, unittest.TestCase):
    FILE = "cotedazur_prices.json"
    PLAN = [{"label_name": "通常料金", "noon_weekday": [{"price_30": "100"}]}]

    def seed(self, stopped=None, count=COUNT, plan=None):
        self.count = count
        self.keys = [f"cd-{1000 + n}" for n in range(count)]
        rows = [{"id": key, "chain": "コート・ダジュール", "name": f"店{n}", "url": f"https://www.cotedazur.jp/branch/detail/{1000 + n}.html"}
                for n, key in enumerate(self.keys)]
        (self.dir / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": self.base, "shops": rows}), encoding="utf-8")
        self.put({key: {"shop_code": 1000 + n, "shop_name": f"店{n}", "price_plan": plan if plan is not None else [],
                        "no_price": "x", "page": rows[n]["url"], "checked_at": self.base + n}
                  for n, key in enumerate(self.keys)}, stopped)

    def run_with(self, status_of, closed=False):
        calls = []

        def answers(url, number):
            key = f"cd-{re.search(r'/public/(\d+)_price', url).group(1)}"
            calls.append(key)
            return answer(status_of(key, len(calls) - 1), Resp(404))

        fetcher = Fetcher(answers)
        with mock.patch.multiple(cd, DATA_FILE=self.data_file, SHOPS_FILE=self.dir / "chains.json"), \
                mock.patch.object(cd.net, "Fetcher", lambda *args, **kwargs: fetcher):
            ok = cd.update(log=self.log.append)
        return ok, calls

    def test_a_price_change_recheck_is_outside_the_share_after_a_stop(self):
        """料金表が変わると、通常料金の店を今回のうちに取り直す。止められた後の数の絞りの外（前の通常料金を配り続けない）"""
        def run(stopped):
            self.seed(stopped, plan=self.PLAN)
            with mock.patch.dict(os.environ, {"CRAWL_ALL": ""}):  # 普段の割り当て（3 日に 1 回分）で動かす
                return self.run_chain("ok")[1]

        self.assertEqual(len(run(None)), COUNT)  # 1 店目の料金表が変わった（料金なしになった）ので、残りの通常料金の店も取る
        calls = run(self.expired())
        self.assertEqual(len(calls), COUNT)  # 最初の割り当て 3 店 + 取り直し 6 店
        self.assertEqual(len(set(calls)), COUNT)


# --- まねきねこ ---

class FakeStream:
    """requests の stream=True の応答の代わり（with で使える）"""

    def __init__(self, status):
        self.status_code = status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def iter_content(self, size):
        return iter(())

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")


class ManekiTests(ChainCase, unittest.TestCase):
    FILE = "maneki_prices.json"

    def pages(self):
        return {key: f"https://www.karaokemanekineko.jp/locations/a/b/c{key[3:]}-store/" for key in self.keys}

    def seed(self, stopped=None, count=COUNT):
        self.count = count
        self.keys = [f"mn-{n}" for n in range(count)]
        self.put({key: {"modified": "x", "checked_at": self.base + n, "extract": um.EXTRACT, "tables": [], "status": "closed"}
                  for n, key in enumerate(self.keys)}, stopped)

    def run_with(self, status_of, closed=False):
        calls = []

        class Session:
            def get(self, url, timeout=None, stream=False):
                key = f"mn-{re.search(r'/c(\d+)-store/', url).group(1)}"
                calls.append(key)
                status = status_of(key, len(calls) - 1)
                if status == "net":
                    raise requests.ConnectionError("down")
                return FakeStream(404 if status == 200 else status)  # 200 は「閉店したページ」（404）の応答

            def close(self):
                pass

        class Pages(um.PageFetcher):
            """本物の read_page（403 → Forbidden、429・503 → Throttled、404 → 閉店）を通る。通信のところだけ偽物"""

            def session(self):
                return Session()

        with mock.patch.multiple(um, DATA_FILE=self.data_file, shop_pages=self.pages, PageFetcher=Pages):
            ok = um.update(log=self.log.append)
        return ok, calls

    def test_the_real_read_page_maps_the_status_of_a_page(self):
        calls = []

        class Session:
            def __init__(self, status):
                self.status = status

            def get(self, url, timeout=None, stream=False):
                calls.append(url)
                return FakeStream(self.status)

            def close(self):
                pass

        for status, error in ((403, um.Forbidden), (429, um.Throttled), (503, um.Throttled)):
            with self.subTest(status=status):
                fetcher = um.PageFetcher("test")
                fetcher.session = lambda status=status: Session(status)
                before = len(calls)
                with self.assertRaises(error):
                    fetcher.read_page("https://www.karaokemanekineko.jp/locations/a/b/c1-store/", None)
                self.assertEqual(len(calls) - before, 1, "読み直さない")
        self.assertFalse(issubclass(um.Forbidden, um.Throttled))  # 1 店だけの 403 は止めではない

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

    def test_a_stop_keeps_the_shops_already_saved_and_the_record(self):
        self.seed()
        doc = self.saved()
        doc["shops"]["mn-0"]["tables"] = [[["a"]]]
        self.data_file.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
        before = self.saved()["shops"]
        ok, calls = self.run_with(lambda key, index: 429)
        self.assertFalse(ok)
        self.assertEqual(self.saved()["stopped"]["status"], "HTTP 429")
        self.assertEqual(self.saved()["shops"], before)


# --- ビッグエコー ---

class BigechoTests(ChainCase, unittest.TestCase):
    FILE = "chain_prices.json"

    def seed(self, stopped=None, count=COUNT):
        self.count = count
        self.keys = [f"be-{n}" for n in range(count)]
        self.put({key: {"hours": "", "sections": [], "notice": "", "price_notes": [], "scope": cp.SCOPE, "checked_at": self.base + n,
                        "page": f"https://big-echo.jp/shop_info/s{n}", "short": f"https://big-echo.jp/?p={n}"}
                  for n, key in enumerate(self.keys)}, stopped)

    def run_with(self, status_of, closed=False):
        calls = []

        def answers(url, number):
            key = f"be-{re.search(r'/s(\d+)$', url).group(1)}"
            calls.append(key)
            number = key[3:]
            return answer(status_of(key, len(calls) - 1), Resp(200, BE_PAGE.replace("NUMBER", number), url=url))

        fetcher = Fetcher(answers)
        shops = {key: {"id": key, "chain": "ビッグエコー"} for key in self.keys}
        # 本物の fetch_shop・read_page・check を通る。通信のところだけ偽物（1 つずつ順に取る）
        with mock.patch.multiple(cp, DATA_FILE=self.data_file, PARALLEL=1, PacedFetcher=lambda *args, **kwargs: fetcher), \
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
        self.seed(count=60)
        started = []

        def fetch_shop(fetcher, shop_id, record, budget, log=print):
            started.append(shop_id)
            raise cp.Forbidden("HTTP 403")

        shops = {key: {"id": key, "chain": "ビッグエコー"} for key in self.keys}
        with mock.patch.multiple(cp, DATA_FILE=self.data_file, fetch_shop=fetch_shop, PacedFetcher=lambda *a, **k: object()), \
                mock.patch.object(cp.update_chains, "load_previous", lambda: shops):
            cp.update(log=self.log.append)
        self.assertLessEqual(len(started), 3 + cp.PARALLEL - 1, started)
        self.assertEqual(self.saved()["stopped"]["status"], "HTTP 403")


# --- JOYSOUND ---

class JoysoundTests(ChainCase, unittest.TestCase):
    FILE = "joysound_prices.json"

    def url(self, number):
        return f"https://shop.joysound.com/shop/joysound-{number}"

    def seed(self, stopped=None, count=COUNT):
        self.count = count
        self.keys = [f"js-{n}" for n in range(count)]
        shops = [{"id": key, "chain": "JOYSOUND", "url": self.url(n)} for n, key in enumerate(self.keys)]
        (self.dir / "chains.json").write_text(json.dumps({"schema_version": 1, "updated_at": self.base, "shops": shops}), encoding="utf-8")
        self.put({key: {"page": self.url(n), "scope": js.SCOPE, "status": "priced", "sections": [],
                        "checked_at": self.base + n} for n, key in enumerate(self.keys)}, stopped)

    def parse(self, html, page, now=None):
        return {"page": page, "scope": js.SCOPE, "status": "priced", "sections": [], "checked_at": self.now}

    def run_with(self, status_of, closed=False):
        calls = []

        def answers(url, number):
            key = f"js-{url.rsplit('-', 1)[1]}"
            calls.append(key)
            return answer(status_of(key, len(calls) - 1))

        fetcher = Fetcher(answers)
        with mock.patch.multiple(js, ROOT=self.dir, DATA_FILE=self.data_file, parse_page=self.parse):
            ok = js.update(log=self.log.append, fetcher=fetcher, now=self.now)
        return ok, calls

    def test_the_status_of_a_page_becomes_the_matching_exception(self):
        with self.assertRaises(js.Forbidden):
            js.fetch_html(Fetcher(lambda url, n: Resp(403)), self.url(1))
        for status in (429, 503):
            with self.assertRaises(js.Throttled):
                js.fetch_html(Fetcher(lambda url, n, status=status: Resp(status)), self.url(1))
        self.assertTrue(issubclass(js.Forbidden, js.FetchFailed))  # 1 店だけの 403 は、今までどおり店ごとの失敗


# --- JOYJOY ---

class JoyjoyTests(ChainCase, unittest.TestCase):
    FILE = "joyjoy_prices.json"

    def url(self, number):
        return f"https://www.joyjoy.co.jp/store/view/shop{number}"

    def seed(self, stopped=None, count=COUNT):
        self.count = count
        self.keys = [f"jj-shop{n}" for n in range(count)]
        self.put({key: {"page": self.url(n), "rates": [], "withdrawn": "x", "checked_at": self.base + n}
                  for n, key in enumerate(self.keys)}, stopped)

    def parse(self, url, markup, now=None):
        return {"page": url, "rates": [{"period": "daytime", "windows": [{"days": "", "hours": "", "minimum_yen": 100}]}],
                "checked_at": self.now}

    def run_with(self, status_of, closed=False):
        calls = []
        chains = {key: {"id": key, "chain": "JOYJOY", "url": self.url(n)} for n, key in enumerate(self.keys)}

        def answers(url, number):
            key = f"jj-shop{url.rsplit('shop', 1)[1]}"
            calls.append(key)
            return answer(status_of(key, len(calls) - 1))

        fetcher = Fetcher(answers)
        with mock.patch.multiple(jj, DATA_FILE=self.data_file, QUARANTINE_FILE=self.dir / "none.json", parse_page=self.parse), \
                mock.patch.object(jj.update_chains, "load_previous", lambda: chains):
            ok = jj.update(log=self.log.append, fetcher=fetcher, pause=lambda seconds: None)
        return ok, calls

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
        for number in (1, 2, 3):
            doc["shops"][f"jj-gone{number}"] = {"page": "x", "rates": [], "withdrawn": "x", "checked_at": 1}
        self.data_file.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
        ok, calls = self.run_chain("closed")
        self.assertTrue(ok)
        self.assertEqual(calls, [])
        self.assertEqual(self.saved()["stopped"], stopped)
        self.assertNotIn("jj-gone1", self.saved()["shops"])


# --- site_stop.py・crawl_plan.py の共通の部品 ---

class SiteStopPartsTests(unittest.TestCase):
    def test_streak_counts_distinct_shops_and_resets_on_success(self):
        streak = site_stop.Streak()
        self.assertEqual([streak.forbidden("a"), streak.forbidden("a"), streak.forbidden("b")], [False, False, False])
        self.assertTrue(streak.forbidden("c"))
        self.assertTrue(streak.forbidden("d"))  # 数え直すまで止められたまま
        streak.ok()
        self.assertEqual(streak.count, 0)
        self.assertFalse(streak.forbidden("a"))

    def test_a_failing_shop_is_counted_only_until_the_first_success(self):
        streak = site_stop.Streak(failing={"bad1", "bad2", "bad3"})
        # 1 店も取れていないうちは、どの店の 403 も数える（サイト全体が止めているとき）
        self.assertEqual([streak.forbidden("bad1"), streak.forbidden("bad2"), streak.forbidden("bad3")], [False, False, True])
        streak = site_stop.Streak(failing={"bad1", "bad2", "bad3"})
        streak.ok()
        # 取れた後は、前から失敗している店の 403 を数えない（数え直しもしない）
        self.assertEqual([streak.forbidden("bad1"), streak.forbidden("bad2"), streak.forbidden("bad3")], [False, False, False])
        self.assertEqual(streak.count, 0)
        # 前から失敗していない店の 403 は数え、前から失敗している店の 403 は間にあっても数え直さない
        streak.forbidden("new1")
        streak.forbidden("bad1")
        streak.forbidden("new2")
        self.assertEqual(streak.count, 2)
        self.assertTrue(streak.forbidden("new3"))
        self.assertEqual(streak.total, 7)

    def test_streak_stops_the_run_after_ten_forbidden_responses(self):
        streak = site_stop.Streak(failing={"bad"})
        streak.ok()
        for _ in range(site_stop.MAX_FORBIDDEN_IN_RUN - 1):
            streak.forbidden("bad")  # 数えない店でも、受けた 403 の合計には入る
        self.assertFalse(streak.exceeded)
        streak.forbidden("bad")
        self.assertTrue(streak.exceeded)
        self.assertEqual(streak.count, 0)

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

    def test_check_drops_a_record_from_the_future(self):
        now = 1_800_000_000
        future = {"at": now + 3 * DAY, "until": now + 5 * DAY, "count": 1, "status": "HTTP 403"}
        self.assertEqual(site_stop.check(future, now, lambda line: None, "x"), (None, False))
        near = {"at": now + 60, "until": now + 2 * DAY, "count": 1, "status": "HTTP 403"}  # 開始のずれの範囲は使う
        self.assertEqual(site_stop.check(near, now, lambda line: None, "x"), (near, True))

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


class CrawlPlanTests(unittest.TestCase):
    NOW = 1_800_000_000

    def state(self, tried):
        return {"schema_version": 1, "files": {}, "tried": {"source/x.json": tried}, "lists": {}}

    def test_failing_is_the_shops_with_a_failure_count_of_one_or_more(self):
        state = self.state({"a": [5, 1], "b": [5, 3], "c": [5, -1], "d": [5, 0]})  # c は今回の「数える前」の試し
        self.assertEqual(crawl_plan.failing("source/x.json", state), {"a", "b"})
        self.assertEqual(crawl_plan.failing("source/none.json", state), set())

    def test_failing_last_only_reorders(self):
        ids = [f"s{n}" for n in range(12)]
        state = self.state({"s0": [1, 2], "s1": [1, 1]})
        last = {key: self.NOW - 10 * DAY + n for n, key in enumerate(ids)}  # s0 がいちばん古い

        def run(**kwargs):
            return crawl_plan.due(ids, lambda key: {"checked_at": last[key]}, "source/x.json", self.NOW,
                                  state=json.loads(json.dumps(state)), **kwargs)

        plain, reordered = run(), run(failing_last=True)
        self.assertEqual(plain[:2], ["s0", "s1"])
        self.assertEqual(set(plain), set(reordered))
        self.assertEqual(len(plain), len(reordered))
        self.assertEqual(reordered[-2:], ["s0", "s1"])
        self.assertEqual(reordered[:-2], plain[2:])
        # 上限があっても、選ぶ店の集合は変えない
        self.assertEqual(set(run(limit=3)), set(run(limit=3, failing_last=True)))

    def test_release_forgets_the_uncounted_attempts_of_shops_not_fetched(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "seen.json"
            with mock.patch.object(seen, "load", lambda p=None: ORIGINAL_LOAD(path)), \
                    mock.patch.object(seen, "save", lambda state, p=None: ORIGINAL_SAVE(state, path)), \
                    mock.patch.object(crawl_plan, "recording", lambda: True):
                ORIGINAL_SAVE(self.state({"a": [5, -1], "b": [5, -3], "c": [5, 2]}), path)
                crawl_plan.release("source/x.json", ["a", "b", "c", "none"])
                tried = ORIGINAL_LOAD(path)["tried"]["source/x.json"]
                self.assertEqual(tried, {"b": [5, 2], "c": [5, 2]})  # a は消え、b は前の回までの失敗の回数 2 に戻る。c は数え済みなので触らない
                crawl_plan.release("source/x.json", ["b", "c"])
                self.assertEqual(ORIGINAL_LOAD(path)["tried"]["source/x.json"], {"b": [5, 2], "c": [5, 2]})
            # 実際の巡回でなければ書かない
            ORIGINAL_SAVE(self.state({"a": [5, -1]}), path)
            with mock.patch.object(seen, "load", lambda p=None: ORIGINAL_LOAD(path)), mock.patch.object(crawl_plan, "recording", lambda: False):
                crawl_plan.release("source/x.json", ["a"])
            self.assertEqual(ORIGINAL_LOAD(path)["tried"]["source/x.json"], {"a": [5, -1]})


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

    def test_a_403_on_a_new_shop_page_or_an_area_page_is_a_failure_of_the_list_not_a_stop(self):
        """入口のページ（一覧のトップ・サイトマップ・XML・API）以外の 403 は、全チェーンで一覧の失敗（前回の一覧を使う。止めの記録は書かない）"""
        # 新しい店のページ（details）。まねきねこも同じ
        with mock.patch.object(update, "request", lambda session, url, **kwargs: Resp(403)), \
                mock.patch.object(update, "worker_session", lambda: object()):
            with self.assertRaises(ValueError):
                update.details(["https://www.karaokemanekineko.jp/locations/a/b/c-store/"], lambda url, markup: {"id": 1},
                               [], object(), 0)
        # コート・ダジュールの新しい店のページ
        xml = """<shops><shop><shopcode>1</shopcode></shop></shops>"""
        with mock.patch.object(update, "parse_cotedazur", lambda markup: [{"id": "cd-1", "url": "https://www.cotedazur.jp/x.html"}]):
            responses = {"https://www.cotedazur.jp/branch/data/branch/shopinfo.xml": Resp(200, xml)}
            with mock.patch.object(update, "request", lambda session, url, **kwargs: responses.get(url) or Resp(403)):
                with self.assertRaises(requests.HTTPError):
                    update.cotedazur_shops(object(), 0, [])
        # JOYJOY の地域ページ
        pages = {f"{update.JOYJOY_BASE}/": Resp(200, '<a href="/store/index/1">x</a>')}
        with mock.patch.object(update, "request", lambda session, url, **kwargs: pages.get(url) or Resp(403)):
            with self.assertRaises(requests.HTTPError):
                update.joyjoy_shops(object(), [], 0)
        # まねきねこの一覧の「もっと見る」
        session = mock.Mock()
        session.post.return_value = Resp(403)
        with mock.patch.object(update.time, "sleep", lambda seconds: None):
            with self.assertRaises(requests.HTTPError):
                update.maneki_page(session, "nonce", 1, 0)

    def test_the_hand_run_big_echo_entry_is_gone(self):
        """手で動かす update.py bigecho は消した（どのワークフローも使わない。ビッグエコーの料金は update_chain_prices.py が取る）"""
        self.assertFalse(hasattr(update, "update_be_prices"))
        with mock.patch.object(sys, "argv", ["update.py", "bigecho"]), self.assertRaises(SystemExit):
            update.main()

    def test_publish_keeps_stopped(self):
        record = {"at": 1, "until": 2, "count": 1, "status": "HTTP 403"}
        with mock.patch.object(update, "DATA", self.root):
            update.publish("chain_prices.json", {"a": {}}, 5, record)
        self.assertEqual(list(json.loads((self.root / "chain_prices.json").read_text(encoding="utf-8"))),
                         ["schema_version", "updated_at", "stopped", "shops"])


# --- まわり（修復・鮮度の見張り・公開・ホスト） ---

CHAIN_FILES = {"bigecho": "chain_prices.json", "maneki": "maneki_prices.json", "megabig": "megabig_prices.json",
               "joysound": "joysound_prices.json", "joyjoy": "joyjoy_prices.json", "cotedazur": "cotedazur_prices.json",
               "utahiro": "utahiro_prices.json"}
# 止めの記録を見張る・修復で残す元データ。ジャンカラ（prices.json）は update.py が一覧を取るチェーンではないので CHAIN_FILES とは別
WATCHED_FILES = {**CHAIN_FILES, "jankara": "prices.json"}


class SurroundingTests(unittest.TestCase):
    def test_every_chain_with_a_stop_record_is_watched_registered_and_kept_by_repair(self):
        # カラオケ館（ocr.json）の記録は OCR の流れ（ocr/plan.py → ocr/merge.py）が書く。見張るだけで、修復・巡回の記録の対象ではない
        self.assertEqual(monitor_freshness.STOP_FILES, {**WATCHED_FILES, "kan": "ocr.json"})
        # update.py が一覧を取るのはメガビッグ以外の 6 チェーンとカラオケ館（メガビッグは update_megabig.py が一覧も取る。
        # カラオケ館は待っているあいだ一覧を取り直さないだけで、記録は書かない）
        self.assertEqual(sorted(update.STOP_FILES.values()),
                         sorted((set(CHAIN_FILES.values()) - {"megabig_prices.json"}) | {"ocr.json"}))
        raw = {Path(path).name for path in v.RAW.values()}
        self.assertTrue(set(WATCHED_FILES.values()) <= raw)
        # 巡回の記録（seen.py）の元データと同じファイル
        for name, file in WATCHED_FILES.items():
            self.assertEqual(seen.TRACKED[name], f"source/{file}")

    def test_repair_keeps_the_record_of_every_chain(self):
        record = {"at": 1_800_000_000, "until": 1_800_000_000 + 2 * DAY, "count": 1, "status": "HTTP 403"}
        for name, file in WATCHED_FILES.items():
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
        for name, file in WATCHED_FILES.items():
            with self.subTest(chain=name):
                doc = v._json_bytes(json.dumps({"schema_version": 1, "updated_at": 5, "stopped": record, "shops": {}}).encode(), file)
                self.assertEqual(doc["stopped"], record)

    @staticmethod
    def manifest(directory: Path, name: str, now: int, checked_at: int) -> Path:
        import hashlib
        import lzma

        dist, source = directory / "dist", directory / "source"
        dist.mkdir()
        source.mkdir()
        files = {}
        for entry in (*monitor_freshness.REQUIRED, name):
            data = lzma.compress(b'{"schema_version":1,"shops":[{"id":1}]}')
            (dist / f"{entry}.json.xz").write_bytes(data)
            files[entry] = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data), "count": 1,
                            "checked_at": checked_at if entry == name else now}
        (dist / "manifest.json").write_text(json.dumps({"schema_version": 2, "files": files}), encoding="utf-8")
        return dist

    def test_freshness_watch_warns_while_waiting_for_every_chain(self):
        now = 1_800_000_000
        for name, file in WATCHED_FILES.items():
            with self.subTest(chain=name), tempfile.TemporaryDirectory() as directory:
                dist = self.manifest(Path(directory), name, now, now - 5 * DAY)
                source = Path(directory) / "source"
                stale = lambda: [issue for issue in monitor_freshness.inspect(dist, now, 72, source) if name in issue]  # noqa: E731
                self.assertTrue(stale())  # 記録が無ければ、今までどおり失敗
                (source / file).write_text(json.dumps({"stopped": {"at": now - 4 * DAY, "until": now + DAY, "count": 1, "status": "HTTP 403"},
                                                       "shops": {}}), encoding="utf-8")
                self.assertEqual(stale(), [])
                (source / file).write_text(json.dumps({"stopped": {"at": now - 9 * DAY, "until": now - 3 * DAY, "count": 1, "status": "HTTP 403"},
                                                       "shops": {}}), encoding="utf-8")
                self.assertTrue(stale())  # 明けて最初の巡回を過ぎても進んでいなければ失敗

    def test_the_grace_after_the_wait_ends_at_the_first_run_after_it(self):
        """待ちが明けた後の猶予は、明ける時刻（until - 4 時間）から約 28 時間。明けた直後の本当の故障を長く隠さない"""
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)
            until = 1_800_000_000
            (source / "chain_prices.json").write_text(json.dumps({"stopped": {"at": until - 2 * DAY, "until": until, "count": 1,
                                                                              "status": "HTTP 403"}, "shops": {}}), encoding="utf-8")
            grace = until - site_stop.SLACK + monitor_freshness.STOP_GRACE
            self.assertTrue(monitor_freshness.waiting_for_site(source, "bigecho", grace - 60))
            self.assertIsNone(monitor_freshness.waiting_for_site(source, "bigecho", grace + 60))
            self.assertLess(grace - until, 30 * 3600)

    def test_a_stop_repeated_three_times_is_a_failure_just_after_it_is_written(self):
        """止めの回数が 3 回以上の記録が書かれた直後（36 時間以内）は、warning ではなく失敗（issue になる経路）。待ちは解かない"""
        now = 1_800_000_000
        for name, file in WATCHED_FILES.items():
            with self.subTest(chain=name), tempfile.TemporaryDirectory() as directory:
                dist = self.manifest(Path(directory), name, now, now)  # 確認日時は新しい（鮮度の失敗ではない）
                source = Path(directory) / "source"

                def issues(count, age_hours):
                    record = {"at": now - age_hours * 3600, "until": now - age_hours * 3600 + 30 * DAY, "count": count, "status": "HTTP 403"}
                    (source / file).write_text(json.dumps({"stopped": record, "shops": {}}), encoding="utf-8")
                    return [issue for issue in monitor_freshness.inspect(dist, now, 72, source) if name in issue]

                self.assertEqual(issues(2, 1), [])
                self.assertTrue(issues(3, 1))
                self.assertTrue(issues(5, 35))
                self.assertEqual(issues(3, 37), [])  # 36 時間を過ぎたら、今までどおり（待ちのあいだは warning だけ）
                self.assertIsNone(monitor_freshness.repeated_stop(source, name, now))  # 37 時間たった記録
                (source / file).write_text(json.dumps({"stopped": {"at": now - 3600, "until": now + DAY, "count": 3, "status": "HTTP 403"},
                                                       "shops": {}}), encoding="utf-8")
                self.assertIsNotNone(monitor_freshness.repeated_stop(source, name, now))

    def test_a_change_of_only_stopped_is_not_reverted_by_select_changes(self):
        shops = {"a": {"checked_at": 1, "x": 1}}
        old = {"schema_version": 1, "updated_at": 1, "shops": shops}
        with_stop = {"schema_version": 1, "updated_at": 2, "stopped": {"at": 5, "until": 6, "count": 1, "status": "HTTP 403"},
                     "shops": {"a": {"checked_at": 2, "x": 1}}}
        self.assertNotEqual(select_changes.without_clock(with_stop), select_changes.without_clock(old))
        # 確認日時だけが違う回は、今までどおり戻す（stopped が同じなら）
        again = {**with_stop, "updated_at": 3, "shops": {"a": {"checked_at": 3, "x": 1}}}
        self.assertEqual(select_changes.without_clock(again), select_changes.without_clock(with_stop))
        for file in WATCHED_FILES.values():
            self.assertIn(f"source/{file}", select_changes.FILES)

    def test_utahiro_still_stops_at_once_and_does_not_use_the_new_counting(self):
        """歌広場は変えない: crawl_plan.due に failing_last を渡さず、Streak も使わない"""
        source = (ROOT / "scripts" / "update_utahiro_prices.py").read_text(encoding="utf-8")
        self.assertNotIn("failing_last", source)
        self.assertNotIn("Streak", source)
        self.assertNotIn("release", source)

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


if __name__ == "__main__":
    unittest.main()
