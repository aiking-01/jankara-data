"""検査で外して隔離した店（source/quarantine.json）の扱いを確かめる（AUTO-02）。通信はしない。

- 隔離した店も取得の日時（seen.json）を残し、3 日に 1 回の周期で取る（毎回「新しい店」として取らない）
- 隔離の数といちばん古い隔離を毎回 1 行で出し、7 日を超えた店があれば ::error:: で知らせる（同じ店の組では週に 1 回まで）
- 自動では受け入れない（壊れた取得を正しい変化として受け入れない）
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import crawl_plan  # noqa: E402
import seen  # noqa: E402
import validate_data as v  # noqa: E402

DAY = 86400
NOW = 1796600000


def write(path: Path, doc: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def table(count: int) -> dict:
    return {"sections": [{"header": ["時間", "一般"], "rows": [["30分", "300円"]]}] * count, "checked_at": NOW - 10 * DAY}


class CrawlDateTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("CRAWL_ALL", None)
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)

    def test_quarantined_shop_keeps_its_crawl_date_and_is_not_fetched_every_day(self):
        root, source = self.root, "source/chain_prices.json"
        write(root / source, {"updated_at": 1, "shops": {"be-1": {"checked_at": NOW - DAY}}})
        write(root / "source" / "quarantine.json", {"schema_version": 1, "sources": {"chain_prices": {"be-2": table(9)}}})
        path = root / "source" / "seen.json"
        recent = NOW - 2 * 3600  # 隔離した be-2 は、今日取りに行って、また検査で外された
        seen.save({"schema_version": 1, "files": {source: {"be-1": NOW - DAY, "be-2": recent, "be-9": NOW - DAY}},
                   "tried": {}, "lists": {}}, path)
        with mock.patch.dict(seen.TRACKED, {"bigecho": source}, clear=True):
            state = seen.mark(root, path)
        # 隔離した be-2 は元データに無くても日時が残る。閉店した be-9 は今までどおり消える
        self.assertEqual(state["files"][source], {"be-1": NOW - DAY, "be-2": recent})
        # 取ったばかりの be-2 は取らない（日時が消えると、毎回「新しい店」として割り当ての先頭で取っていた）
        due = crawl_plan.due(["be-1", "be-2"], lambda key: None, source, NOW, state=state)
        self.assertEqual(due, ["be-1"])

    def test_repair_keeps_the_date_only_for_shops_it_quarantined(self):
        root = self.root
        git = lambda *args: subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)  # noqa: E731
        git("init", "-q")
        git("config", "user.email", "t@example.com")
        git("config", "user.name", "t")
        be = root / "source" / "chain_prices.json"
        write(be, {"updated_at": 1, "shops": {"be-1": table(9), "be-2": table(9)}})
        git("add", "-A")
        git("commit", "-qm", "base")
        write(be, {"updated_at": 2, "shops": {"be-1": table(9), "be-2": table(2), "be-3": table(2)}})
        state_file = root / "source" / "seen.json"
        seen.save({"schema_version": 1, "files": {"source/chain_prices.json": {"be-1": NOW, "be-2": NOW, "be-3": NOW}},
                   "tried": {}, "lists": {}}, state_file)
        self.addCleanup(v.QUARANTINE.clear)
        self.addCleanup(v.QUARANTINE_SINCE.clear)
        self.addCleanup(v.REPAIRED.clear)
        v.ISSUE_SOURCES[:] = ["chain_prices", "chain_prices"]
        self.addCleanup(v.ISSUE_SOURCES.clear)
        with mock.patch.object(v, "ROOT", root), mock.patch.object(v, "_now", return_value=NOW):
            v.repair("HEAD", ["be-2: ビッグエコーの料金表が大量欠落", "be-3: 料金セクションが不正"])
        self.assertEqual(list(json.loads(be.read_text(encoding="utf-8"))["shops"]), ["be-1"])
        # be-2 は最後に検査を通った記録と一緒に隔離し、日時を残す。比べる記録の無い新しい店 be-3 は次の回に取り直す
        self.assertEqual(list(v.QUARANTINE["chain_prices"]), ["be-2"])
        self.assertEqual(v.QUARANTINE_SINCE["chain_prices"], {"be-2": NOW})
        self.assertEqual(seen.load(state_file)["files"]["source/chain_prices.json"], {"be-1": NOW, "be-2": NOW})


class NoticeTests(unittest.TestCase):
    def setUp(self):
        for cleanup in (v.QUARANTINE.clear, v.QUARANTINE_SINCE.clear, v.QUARANTINE_NOTICE.clear):
            cleanup()
            self.addCleanup(cleanup)

    def test_summary_shows_the_count_and_the_oldest_quarantine(self):
        v.QUARANTINE.update({"chain_prices": {"be-1": table(9), "be-2": table(9)}, "prices": {"251": {}}})
        v.QUARANTINE_SINCE.update({"chain_prices": {"be-1": NOW - 2 * DAY, "be-2": NOW - DAY}, "prices": {"251": NOW - DAY}})
        summary, alert = v.quarantine_status(NOW, remember=True)
        self.assertEqual(summary, "隔離（検査で外して配っていない店）: chain_prices 2 店・prices 1 店。"
                                  "いちばん古い隔離の起点は 2026-12-05（chain_prices/be-1）")
        self.assertIsNone(alert)
        v.QUARANTINE.clear()
        self.assertEqual(v.quarantine_status(NOW, remember=True), ("隔離（検査で外して配っていない店）: 0 店", None))

    def test_long_quarantine_is_an_error_once_a_week_or_when_more_shops_join(self):
        v.QUARANTINE.update({"chain_prices": {"be-1": table(9), "be-2": table(9)}})
        v.QUARANTINE_SINCE.update({"chain_prices": {"be-1": NOW - 8 * DAY, "be-2": NOW - 3 * DAY}})
        with mock.patch.dict(os.environ, {"GITHUB_RUN_ID": "41"}):
            _, alert = v.quarantine_status(NOW, remember=True)
        self.assertIn("隔離して 7 日を超えた店が 1 店あります（chain_prices/be-1）", alert)
        self.assertEqual(v.QUARANTINE_NOTICE, {"at": NOW, "keys": ["chain_prices/be-1"], "run": "41"})
        # 翌日は同じ店の組なので鳴らさない
        self.assertIsNone(v.quarantine_status(NOW + DAY, remember=True)[1])
        # 3 日後に be-2 も 7 日を超えたら、店が増えたので知らせる
        _, alert = v.quarantine_status(NOW + 4 * DAY, remember=True)
        self.assertIn("2 店あります（chain_prices/be-1, chain_prices/be-2）", alert)
        self.assertIsNone(v.quarantine_status(NOW + 5 * DAY, remember=True)[1])
        # 同じ組のままでも 7 日たてばもう一度知らせる
        self.assertIsNotNone(v.quarantine_status(NOW + 11 * DAY, remember=True)[1])

    def test_without_remember_the_notice_is_not_recorded(self):
        v.QUARANTINE.update({"chain_prices": {"be-1": table(9)}})
        v.QUARANTINE_SINCE.update({"chain_prices": {"be-1": NOW - 8 * DAY}})
        self.assertIsNotNone(v.quarantine_status(NOW, remember=False)[1])
        self.assertEqual(v.QUARANTINE_NOTICE, {})

    def test_old_quarantine_without_since_counts_from_its_last_good_check(self):
        # since を残し始める前の隔離（本番の 15 店）は、最後に検査を通った記録の確認日時から数える
        v.QUARANTINE.update({"chain_prices": {"be-1": table(9)}})
        _, alert = v.quarantine_status(NOW, remember=False)
        self.assertIn("chain_prices/be-1", alert)

    def test_file_keeps_since_and_notice_and_reads_them_back(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write(root / "source" / "chain_prices.json", {"updated_at": 1, "shops": {"be-1": table(1)}})
            v.QUARANTINE.update({"chain_prices": {"be-1": table(9), "be-2": table(9)}})
            v.QUARANTINE_SINCE.update({"chain_prices": {"be-1": NOW - DAY}})
            v.QUARANTINE_NOTICE.update({"at": NOW, "keys": ["chain_prices/be-2"]})
            with mock.patch.object(v, "ROOT", root):
                v.save_quarantine(NOW)
                saved = json.loads((root / v.QUARANTINE_FILE).read_text(encoding="utf-8"))
                v.load_quarantine()
        # 配られた be-1 は隔離から外れ、since も消える。be-2 の since は最後に検査を通った記録の確認日時で埋める
        self.assertEqual(list(saved["sources"]["chain_prices"]), ["be-2"])
        self.assertEqual(saved["since"], {"chain_prices": {"be-2": NOW - 10 * DAY}})
        self.assertEqual(saved["notice"], {"at": NOW, "keys": ["chain_prices/be-2"]})
        self.assertEqual(v.QUARANTINE_SINCE, {"chain_prices": {"be-2": NOW - 10 * DAY}})
        self.assertEqual(v.QUARANTINE_NOTICE, {"at": NOW, "keys": ["chain_prices/be-2"]})


if __name__ == "__main__":
    unittest.main()
