"""店の一覧を取り直す回（update.py chains → update_megabig.py → 検査）で、メガビッグの行が落ちないことを確かめる。

2026-12-02 の実行では、update.py が自分の扱う 10 チェーンだけで chains.json を書き直してメガビッグの 11 行を落とし、
update_megabig.py はその日に取った 4 店前後の行だけを書いた。検査が「メガビッグ の店舗数が7%以上減少 (11 → 4)」で
chains.json 全体を前回に戻し、店の一覧が 11-29 から止まった（ICRITIC-01・AUTO-01）。通信はしない。
"""
from __future__ import annotations

import contextlib
import copy
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import requests

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import monitor_freshness as monitor  # noqa: E402
import update_megabig as mb  # noqa: E402
import validate_data as v  # noqa: E402

spec = importlib.util.spec_from_file_location("karaoke_update_list_refresh", SCRIPTS / "update.py")
update = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = update
spec.loader.exec_module(update)

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "megabig"
DAY = 86400
NOW = 1796600000  # 2026-12-07
# update.py が扱うチェーンと、行の ID の頭・公式のホスト（validate_data.PREFIX と同じ）
OTHERS = {chain: v.PREFIX[chain] for chain in v.PREFIX if chain != mb.CHAIN}
FETCHED = ("mb-0907", "mb-1389", "mb-1434")  # 見本の HTML がある店
FAILING = "mb-1101"  # その日の割り当てに入ったが、通信に失敗する店


def page(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


class Response:
    def __init__(self, text: str = "", status: int = 200):
        self.text, self.status_code, self.encoding, self.url = text, status, None, None

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(str(self.status_code))


class Fetcher:
    def __init__(self, answers: dict):
        self.answers, self.calls = answers, []

    def get(self, url, html=False):
        self.calls.append(url)
        answer = self.answers[url]
        if isinstance(answer, BaseException):
            raise answer
        return answer


def write(path: Path, doc: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")


def megabig_data() -> tuple[dict, dict, dict]:
    """メガビッグ 11 店の (一覧の行, 料金の記録, 店の URL)。見本の HTML がある店は、読んだ結果をそのまま前回の記録にする"""
    urls = mb.shop_urls(page("index.html"))
    assert len(urls) == 11, urls
    rows, prices = {}, {}
    template_row, template_record = mb.parse_shop("0907", urls["mb-0907"], page("shop_0907.html"), NOW - 4 * DAY)
    for key, url in urls.items():
        if key in FETCHED:
            row, record = mb.parse_shop(key[3:], url, page(f"shop_{key[3:]}.html"), NOW - 4 * DAY)
        else:
            row, record = copy.deepcopy(template_row), copy.deepcopy(template_record)
            row.update({"id": key, "name": f"テスト{key[3:]}店", "url": url})
            record["page"] = url
        rows[key], prices[key] = row, record
    return rows, prices, urls


class ListRefreshTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = root = Path(self.directory.name)
        self.git("init", "-q")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.git("config", "core.autocrlf", "false")
        rows, self.prices, self.urls = megabig_data()
        shops = list(rows.values())
        for chain, (prefix, host) in OTHERS.items():
            for number in (1, 2):
                shops.append({"id": f"{prefix}{number}", "chain": chain, "name": f"{chain}{number}号店",
                              "prefecture": "大阪府", "address": f"大阪府大阪市北区{number}", "lat": 34.7, "lng": 135.5,
                              "url": f"https://{host}/shop/{number}", "reserve": ""})
        shops.sort(key=lambda row: (row["chain"], row["id"]))
        write(root / "chains.json", {"schema_version": 1, "updated_at": NOW - 7 * DAY, "shops": shops})
        write(root / "source" / "megabig_prices.json",
              {"schema_version": 1, "updated_at": NOW - 4 * DAY, "shops": self.prices})
        write(root / "source" / "prices.json", {"schema_version": 1, "updated_at": NOW - DAY, "shops": [
            {"id": 1, "name": "ジャンカラ テスト店", "regular": [], "solo": []}]})
        for name, file in v.RAW.items():
            if not (root / file).exists():
                write(root / file, {"schema_version": 1, "updated_at": NOW - DAY, "shops": {}})
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        for patcher in (mock.patch.object(v, "ROOT", root), mock.patch.object(update, "DATA", root),
                        mock.patch.object(mb, "CHAIN_FILE", root / "chains.json"),
                        mock.patch.object(mb, "PRICE_FILE", root / "source" / "megabig_prices.json"),
                        mock.patch.dict(os.environ, {"JANKARA_TESTING": "1", "GITHUB_ACTIONS": ""})):
            patcher.start()
            self.addCleanup(patcher.stop)
        os.environ.pop("CRAWL_ALL", None)
        self.addCleanup(v.QUARANTINE.clear)
        self.addCleanup(v.REPAIRED.clear)
        v.QUARANTINE.clear()
        v.REPAIRED.clear()

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def refresh_list(self):
        """update.py chains。どのチェーンも前回と同じ店を返す（公式サイトには取りに行かない）"""
        same = lambda *args, **kwargs: next(arg for arg in args if isinstance(arg, list))  # noqa: E731
        sitemap = Response("<loc>https://karaokekan.jp/shop/detail/1</loc>")
        with mock.patch.multiple(update, be_shops=same, joysound_shops=same, cotedazur_shops=same,
                                 round1_shops=same, banban_shops=same, joyjoy_shops=same, clubdam_shops=same,
                                 utahiroba_shops=same, maneki_urls=lambda *args: [],
                                 details=lambda urls, parser, previous, *args, **kwargs: previous,
                                 request=lambda *args, **kwargs: sitemap):
            self.assertTrue(update.update_chains(delay=0))

    def test_list_of_a_stopped_chain_is_not_refreshed(self):
        """歌広場の料金の取得が公式サイトに止められて待っているあいだは、店の一覧も取りに行かない。"""
        old = [{"id": "uh-1", "chain": "歌広場", "name": "a", "url": "https://www.utahiro.com/shops/st_a/1"}]
        calls = []

        def listing(session, previous, delay):
            calls.append(1)
            return previous

        def run(stopped, raw=None):
            (self.root / "source").mkdir(exist_ok=True)
            (self.root / "source" / "utahiro_prices.json").write_text(
                raw or json.dumps({"schema_version": 1, "updated_at": 0, **({"stopped": stopped} if stopped else {}),
                                   "shops": {}}), encoding="utf-8")
            (self.root / "chains.json").write_text(json.dumps({"updated_at": 1, "shops": old}), encoding="utf-8")
            failing = mock.Mock(side_effect=ValueError("not this test"))
            with mock.patch.multiple(update, ROOT=self.root, DATA=self.root, be_shops=failing, joysound_shops=failing,
                                     cotedazur_shops=failing, round1_shops=failing, banban_shops=failing,
                                     joyjoy_shops=failing, clubdam_shops=failing, maneki_urls=failing,
                                     utahiroba_shops=listing, request=failing, publish=mock.Mock()):
                update.update_chains(delay=0)

        now = int(time.time())
        run({"at": now - 60, "until": now + 86400, "count": 1, "status": "HTTP 403"})
        self.assertEqual(calls, [])
        # 前回の一覧に歌広場の店が無くても、待っているあいだは取りに行かない
        saved = list(old)
        old[:] = [{"id": "mb-1", "chain": "メガビッグ", "name": "m", "url": "https://megakara.jp/shop/1/"}]
        run({"at": now - 60, "until": now + 86400, "count": 1, "status": "HTTP 403"})
        self.assertEqual(calls, [])
        old[:] = saved
        # 元データが壊れているとき・値のおかしい記録のときは、普段どおり取りに行く
        run(None, raw="broken")
        run({"at": now - 60, "until": (now + 86400) * 1000, "count": 1, "status": "HTTP 403"})
        self.assertEqual(calls, [1, 1])
        calls.clear()
        run({"at": now - 7200, "until": now - 60, "count": 1, "status": "HTTP 403"})
        self.assertEqual(calls, [1])
        run(None)
        self.assertEqual(calls, [1, 1])

    def update_megabig(self):
        """update_megabig.py。3 日に 1 回の割り当て（11 店なら 4 店）で、いちばん古い 4 店を取る"""
        state = {"schema_version": 1, "tried": {}, "lists": {}, "files": {mb.SOURCE: {
            key: NOW - (4 * DAY if key in FETCHED or key == FAILING else DAY) for key in self.urls}}}
        answers = {mb.INDEX_URL: Response(page("index.html")),
                   self.urls[FAILING]: requests.ConnectionError("down")}
        answers.update({self.urls[key]: Response(page(f"shop_{key[3:]}.html")) for key in FETCHED})
        fetcher = Fetcher(answers)
        log = []
        with mock.patch.object(mb.crawl_plan.seen, "load", return_value=state), mock.patch.object(mb.time, "sleep"):
            mb.update(log=log.append, fetcher=fetcher, now=NOW)
        self.assertEqual(sorted(fetcher.calls[1:]), sorted(self.urls[key] for key in (*FETCHED, FAILING)), log)
        return log

    def megabig_rows(self) -> list[str]:
        shops = json.loads((self.root / "chains.json").read_text(encoding="utf-8"))["shops"]
        return sorted(row["id"] for row in shops if row["chain"] == mb.CHAIN)

    def test_list_refresh_keeps_every_megabig_shop_and_passes_the_check(self):
        self.refresh_list()
        # update.py は自分の扱わないチェーンの行を前回の一覧から引き継ぐ
        self.assertEqual(self.megabig_rows(), sorted(self.urls))
        self.update_megabig()
        # 一覧にあって今回取らなかった店（7 店）と、取りに行って失敗した店の行も残る
        self.assertEqual(self.megabig_rows(), sorted(self.urls))
        issues, _ = v.run_validation("HEAD", "sources")
        self.assertEqual(issues, [])
        # 検査は通るので、修復で chains.json を前回に戻すことはない
        self.assertEqual(v.repair("HEAD", issues), [])
        self.assertEqual(self.megabig_rows(), sorted(self.urls))

    def test_megabig_takes_its_rows_from_the_committed_list_when_they_were_dropped(self):
        # ほかの道具が chains.json を書き直してメガビッグの行を落としても、最後にコミットした一覧から引き継ぐ
        path = self.root / "chains.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["shops"] = [row for row in doc["shops"] if row["chain"] != mb.CHAIN]
        write(path, doc)
        log = self.update_megabig()
        self.assertEqual(self.megabig_rows(), sorted(self.urls))
        self.assertTrue(any("引き継ぎます" in line for line in log), log)
        issues, _ = v.run_validation("HEAD", "sources")
        self.assertEqual(issues, [])


class RevertedListTests(unittest.TestCase):
    """検査が店の一覧を前回に戻したとき: 取り直しの時刻は進めたまま（取得を増やさない）、受け入れた日時は戻し、::error:: で知らせる"""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = root = Path(self.directory.name)
        git = lambda *args: subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)  # noqa: E731
        git("init", "-q")
        git("config", "user.email", "t@example.com")
        git("config", "user.name", "t")
        self.seen_file = root / "source" / "seen.json"
        write(root / "chains.json", {"schema_version": 1, "updated_at": 1, "shops": [{"id": "mb-1", "chain": mb.CHAIN}]})
        write(self.seen_file, {"schema_version": 1, "files": {}, "tried": {}, "lists": {"chains": 100, "chains_accepted": 100}})
        git("add", "-A")
        git("commit", "-qm", "base")
        # 今回: 一覧を取り直し（list-done）、sources の段の検査が受け入れた後に、full の段で戻される場合
        write(root / "chains.json", {"schema_version": 1, "updated_at": 2, "shops": [{"id": "mb-2", "chain": mb.CHAIN}]})
        write(self.seen_file, {"schema_version": 1, "files": {}, "tried": {}, "lists": {"chains": 200, "chains_accepted": 200}})
        patcher = mock.patch.object(v, "ROOT", root)
        patcher.start()
        self.addCleanup(patcher.stop)
        for cleanup in (v.REVERTED.clear, v.QUARANTINE.clear, v.REPAIRED.clear, v.ISSUE_SOURCES.clear):
            cleanup()
            self.addCleanup(cleanup)

    def lists(self) -> dict:
        return json.loads(self.seen_file.read_text(encoding="utf-8"))["lists"]

    def test_reverting_the_list_keeps_the_refresh_time_and_restores_the_accepted_time(self):
        v.ISSUE_SOURCES[:] = ["chains"]
        actions = v.repair("HEAD", ["chains: メガビッグ の店舗数が7%以上減少 (11 → 4)"])
        chains = json.loads((self.root / "chains.json").read_text(encoding="utf-8"))
        self.assertEqual(chains["updated_at"], 1)  # 一覧は前回に戻る
        # 翌日にまた一覧を取り直さない（lists.chains は進めたまま）。受け入れた日時は比較元の値に戻し、戻した取り直しを残す
        self.assertEqual(self.lists(), {"chains": 200, "chains_accepted": 100, "chains_rejected": 200})
        self.assertEqual(len(actions), 1)
        self.assertIn(actions[0], v.REVERTED.values())
        # 同じ実行の中では、検査を通っても受け入れた日時を進めない
        v.record_list_acceptance("HEAD")
        self.assertEqual(self.lists()["chains_accepted"], 100)
        # 別のプロセス（push_data.sh の full の段）でも進めない
        v.REVERTED.clear()
        v.record_list_acceptance("HEAD")
        self.assertEqual(self.lists()["chains_accepted"], 100)

    def test_accepted_time_follows_only_a_refresh_made_in_this_run(self):
        write(self.seen_file, {"schema_version": 1, "files": {}, "tried": {}, "lists": {"chains": 300, "chains_accepted": 100}})
        v.record_list_acceptance("HEAD")
        self.assertEqual(self.lists(), {"chains": 300, "chains_accepted": 300})

    def test_a_refresh_rejected_before_this_run_is_not_accepted_later(self):
        # 翌日の実行・OCR の実行（一覧を取り直していない）。本番の 12-02 の取り直し（戻された）もこの形
        write(self.seen_file, {"schema_version": 1, "files": {}, "tried": {}, "lists": {"chains": 100}})
        subprocess.run(["git", "commit", "-qam", "day 2"], cwd=self.root, check=True, capture_output=True)
        v.record_list_acceptance("HEAD")
        self.assertEqual(self.lists(), {"chains": 100})

    def test_whole_source_revert_is_an_error_annotation(self):
        calls = []

        def validation(reference, stage):
            calls.append(reference)
            if len(calls) == 1:
                v.ISSUE_SOURCES[:] = ["chains"]
                return ["chains: メガビッグ の店舗数が7%以上減少 (11 → 4)"], []
            v.ISSUE_SOURCES.clear()
            return [], []

        output = io.StringIO()
        with mock.patch.object(v, "run_validation", side_effect=validation), \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "sources", "--repair"]), \
                contextlib.redirect_stdout(output):
            self.assertEqual(v.main(), 0)
        lines = output.getvalue().splitlines()
        self.assertTrue(any(line.startswith("::error::chains: 店に結び付かない異常") for line in lines), lines)
        self.assertTrue(any(line.startswith("::warning::chains: メガビッグ") for line in lines), lines)
        self.assertEqual(self.lists(), {"chains": 200, "chains_accepted": 100, "chains_rejected": 200})


class MonitorSourceTests(unittest.TestCase):
    """monitor_freshness.py: 店の一覧を最後に受け入れた日の古さと、隔離の状態の出力（失敗にはしない）"""

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.source, self.dist = root / "source", root / "dist"
        write(self.dist / "manifest.json", {"schema_version": 2, "files": {"chains": {"checked_at": NOW - 3 * DAY}}})

    def seen(self, lists: dict):
        write(self.source / "seen.json", {"schema_version": 1, "files": {}, "tried": {}, "lists": lists})

    def test_list_accepted_within_ten_days_is_fine(self):
        self.seen({"chains": NOW - 2 * DAY, "chains_accepted": NOW - 9 * DAY})
        self.assertEqual(monitor.inspect_sources(self.source, self.dist, NOW), [])

    def test_list_not_accepted_for_more_than_ten_days_is_reported(self):
        # 取り直し（lists.chains）は進んでいるのに、受け入れた日時が古い＝検査で戻され続けている
        self.seen({"chains": NOW - DAY, "chains_accepted": NOW - 11 * DAY})
        issues = monitor.inspect_sources(self.source, self.dist, NOW)
        self.assertEqual(len(issues), 1)
        self.assertTrue(issues[0].startswith("chains: 店の一覧を 11.0 日受け入れていません"), issues)

    def test_without_the_accepted_time_the_published_list_date_is_used(self):
        self.seen({"chains": NOW - DAY})
        self.assertEqual(monitor.inspect_sources(self.source, self.dist, NOW), [])
        write(self.dist / "manifest.json", {"schema_version": 2, "files": {"chains": {"checked_at": NOW - 12 * DAY}}})
        self.assertEqual(len(monitor.inspect_sources(self.source, self.dist, NOW)), 1)

    def test_without_seen_json_nothing_is_checked(self):
        write(self.dist / "manifest.json", {"schema_version": 2, "files": {"chains": {"checked_at": NOW - 30 * DAY}}})
        self.assertEqual(monitor.inspect_sources(self.source, self.dist, NOW), [])

    def test_quarantine_is_not_a_failure(self):
        # FIXOPS-06: 隔離の知らせは v2 の失敗（issue「Refreshの失敗・配信鮮度の異常」）に入れない
        self.seen({"chains": NOW - DAY, "chains_accepted": NOW - DAY})
        write(self.source / "quarantine.json", {"schema_version": 1, "sources": {"chain_prices": {"be-1": {}}},
                                                "since": {"chain_prices": {"be-1": NOW - 30 * DAY}},
                                                "notice": {"at": NOW - 3600, "keys": ["chain_prices/be-1"], "run": "41"}})
        with mock.patch.dict(os.environ, {"GITHUB_RUN_ID": "41"}):
            self.assertEqual(monitor.inspect_sources(self.source, self.dist, NOW), [])

    def test_quarantine_outputs(self):
        write(self.source / "quarantine.json", {
            "schema_version": 1, "sources": {"chain_prices": {"be-1": {}, "be-2": {}}, "prices": {"251": {}}},
            "since": {"chain_prices": {"be-1": NOW - 30 * DAY, "be-2": NOW - DAY}, "prices": {"251": NOW - 9 * DAY}}})
        values = monitor.quarantine_outputs(self.source, NOW)
        self.assertEqual(set(values), {"quarantine_count", "quarantine_overdue", "quarantine_oldest",
                                       "quarantine_key", "quarantine_note"})
        self.assertEqual(values["quarantine_count"], "3")
        self.assertEqual(values["quarantine_overdue"], "2")
        self.assertEqual(values["quarantine_oldest"], "2026-11-07")
        self.assertRegex(values["quarantine_key"], r"^[0-9a-f]{12}$")
        self.assertIn("隔離して 7 日を超えた店が 2 店あります（chain_prices/be-1, prices/251）", values["quarantine_note"])
        self.assertTrue(all("\n" not in value and "\r" not in value for value in values.values()))
        # 同じ店の組なら同じ key（ワークフローは key が変わったときだけ issue に書く）
        self.assertEqual(monitor.quarantine_outputs(self.source, NOW + DAY)["quarantine_key"], values["quarantine_key"])

    def test_no_quarantine_file_means_zero(self):
        values = monitor.quarantine_outputs(self.source, NOW)
        self.assertEqual((values["quarantine_count"], values["quarantine_overdue"], values["quarantine_oldest"],
                          values["quarantine_key"]), ("0", "0", "", ""))
        (self.source).mkdir(parents=True, exist_ok=True)
        (self.source / "quarantine.json").write_text("{", encoding="utf-8")
        self.assertIsNone(monitor.quarantine_outputs(self.source, NOW))

    def test_main_writes_the_outputs_and_does_not_fail_for_quarantine(self):
        self.seen({"chains": NOW - DAY, "chains_accepted": NOW - DAY})
        write(self.source / "quarantine.json", {"schema_version": 1, "sources": {"chain_prices": {"be-1": {}}},
                                                "since": {"chain_prices": {"be-1": NOW - 30 * DAY}}})
        out = Path(self.directory.name) / "github_output"
        output = io.StringIO()
        with mock.patch.object(monitor, "inspect", return_value=[]), \
                mock.patch.object(monitor, "inspect_v3", return_value=[]), \
                mock.patch.object(monitor.time, "time", return_value=NOW), \
                mock.patch.dict(os.environ, {"GITHUB_OUTPUT": str(out)}), \
                mock.patch.object(sys, "argv", ["monitor_freshness.py", "--dist", str(self.dist)]), \
                contextlib.redirect_stdout(output):
            self.assertEqual(monitor.main(), 0)
        lines = out.read_text(encoding="utf-8").splitlines()
        self.assertEqual([line.split("=", 1)[0] for line in lines],
                         ["quarantine_count", "quarantine_overdue", "quarantine_oldest", "quarantine_key", "quarantine_note"])
        self.assertIn("quarantine_overdue=1", lines)
        printed = output.getvalue().splitlines()
        self.assertTrue(any(line.startswith("::warning::隔離して 7 日を超えた店が 1 店") for line in printed), printed)
        self.assertFalse([line for line in printed if line.startswith("::error::")], printed)

if __name__ == "__main__":
    unittest.main()
