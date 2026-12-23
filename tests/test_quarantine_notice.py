"""検査で外して隔離した店（source/quarantine.json）の扱いを確かめる（AUTO-02・FIXOPS-02/04/05/06/09・IREPLAY-01）。通信はしない。

- 隔離した店も取得の日時（seen.json）を残し、各取得スクリプトの force を通しても 3 日に 1 回の周期で取る
- 隔離の数・いちばん古い隔離・7 日を超えた店（毎週月曜 0 時の時点）を出す。v2 の失敗（::error::）にはしない
- 配られた店は隔離から外す。店の一覧から消えた店は、記録を残したまま隔離の数・古さに数えない（unlisted。一覧に戻ったら
  その記録と比べる。G1-ops-04）。知らせを覚えておく記録（notice）は書かない
- 自動では受け入れない（壊れた取得を正しい変化として受け入れない）
"""
from __future__ import annotations

import contextlib
import io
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


class Stop(Exception):
    """取る店を決めたところで、取得の前に止める"""


class ForcedShopTests(unittest.TestCase):
    """各取得スクリプトの実際の force を通して、隔離した店（元データに記録が無く、seen に日時がある店）が、取った翌日に
    また選ばれないことを確かめる（FIXOPS-02。記録の無い店を force が「表の範囲・URL が違う店」として毎回取っていた）。
    新しい店（seen にも無い店）と、記録の形や URL が変わった店は、今までどおり毎回取る。"""

    def setUp(self):
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("CRAWL_ALL", None)

    def plan(self, source: str, ids: dict, run) -> list:
        """ids: 役目 → ID。q は昨日取って隔離した店、s は記録の形（URL）が変わった店、new は新しい店、a〜d は普通の店"""
        files = {ids["q"]: NOW - DAY, ids["s"]: NOW - 2 * 3600}
        files.update({ids[name]: NOW - (2 + index) * DAY for index, name in enumerate("dcba")})  # a がいちばん古い
        state = {"schema_version": 1, "files": {source: files}, "tried": {}, "lists": {}}
        chosen = []
        real = crawl_plan.due

        def due(shops, record, src, now, *, force=lambda key: False, **_):
            self.assertEqual(src, source)
            chosen.extend(real(shops, record, src, now, force=force, state=state))
            raise Stop

        with mock.patch.object(crawl_plan, "due", side_effect=due), self.assertRaises(Stop):
            run()
        return chosen

    def expect(self, chosen: list, ids: dict) -> None:
        # 割り当ては 7 店の 3 分の 1 で 3 店。new と s で 2 店、残りの 1 店はいちばん古い a。隔離した q は 3 日たつまで取らない
        self.assertEqual(sorted(chosen), sorted([ids["new"], ids["s"], ids["a"]]))
        self.assertNotIn(ids["q"], chosen)

    def test_bigecho(self):
        import update_chain_prices as prices

        ids = {name: f"be-{name}" for name in ("new", "q", "s", "a", "b", "c", "d")}
        records = {ids[name]: {"scope": prices.SCOPE, "sections": []} for name in "abcd"}
        records[ids["s"]] = {"scope": "old", "sections": []}
        # update は今の時刻を自分で読む。試験の時刻（NOW）に固定する（固定しないと、実際の日付が NOW の 3 日後を過ぎた
        # 2026-12-09 23:33 UTC から、b が「7 日を超えた店」の枠に入って落ちる）
        with mock.patch.object(prices, "load_previous", return_value=records), \
                mock.patch.object(prices, "shop_ids", return_value=list(ids.values())), \
                mock.patch.object(prices.time, "time", return_value=NOW):
            chosen = self.plan("source/chain_prices.json", ids, lambda: prices.update(log=lambda *_: None))
        self.expect(chosen, ids)

    def test_joysound(self):
        import update_joysound_prices as prices

        ids = {name: f"js-{name}" for name in ("new", "q", "s", "a", "b", "c", "d")}
        url = {key: f"https://shop.joysound.com/shop/{key}/" for key in ids.values()}
        records = {ids[name]: {"scope": prices.SCOPE, "page": url[ids[name]], "status": "priced"} for name in "abcd"}
        records[ids["s"]] = {"scope": prices.SCOPE, "page": "https://shop.joysound.com/shop/moved/", "status": "priced"}
        listing = {"shops": [{"id": key, "chain": "JOYSOUND", "url": url[key]} for key in ids.values()]}

        def load_json(path, default):
            return listing if Path(path).name == "chains.json" else {"updated_at": 1, "shops": records}

        with mock.patch.object(prices, "load_json", side_effect=load_json):
            chosen = self.plan("source/joysound_prices.json", ids,
                               lambda: prices.update(log=lambda *_: None, fetcher=object(), now=NOW))
        self.expect(chosen, ids)

    def test_utahiro(self):
        import update_utahiro_prices as prices

        ids = {name: f"uh-{name}" for name in ("new", "q", "s", "a", "b", "c", "d")}
        url = {key: f"https://utahiroba.jp/shops/{key}/" for key in ids.values()}
        records = {ids[name]: {"page": url[ids[name]]} for name in "abcd"}
        records[ids["s"]] = {"page": "https://utahiroba.jp/shops/moved/"}
        listed = {key: {"id": key, "chain": prices.CHAIN, "url": url[key]} for key in ids.values()}
        with mock.patch.object(prices, "load", return_value={"updated_at": 1, "shops": records}), \
                mock.patch.object(prices.update_chains, "load_previous", return_value=listed):
            chosen = self.plan(prices.SEEN_SOURCE, ids,
                               lambda: prices.update(log=lambda *_: None, now=NOW, fetcher=object()))
        self.expect(chosen, ids)


def since_days(week: int, days: float) -> int:
    return int(week - days * DAY)


class OverviewTests(unittest.TestCase):
    """隔離の状態（seen.quarantine_overview）。validate_data.py の 1 行と monitor_freshness.py の出力が同じものを使う"""

    def test_week_starts_on_monday_midnight_in_japan(self):
        from datetime import datetime, timedelta, timezone

        week = seen.week_start(NOW)  # NOW は 2026-12-07（月）08:33（日本時間）
        start = datetime.fromtimestamp(week, timezone(timedelta(hours=9)))
        self.assertEqual((start.weekday(), start.hour, start.minute), (0, 0, 0))
        self.assertEqual(start.date().isoformat(), "2026-12-07")
        self.assertEqual(seen.week_start(week), week)
        self.assertEqual(seen.week_start(week - 1), week - 7 * DAY)

    def test_counts_oldest_and_shops_past_seven_days_at_the_start_of_the_week(self):
        week = seen.week_start(NOW)
        sources = {"chain_prices": {"be-1": table(9), "be-2": table(9), "be-3": table(9)}, "prices": {"251": {}}}
        since = {"chain_prices": {"be-1": since_days(week, 9), "be-2": since_days(week, 7),
                                  "be-3": since_days(week, 6.9)},
                 "prices": {"251": since_days(week, 1)}}
        overview = seen.quarantine_overview(sources, since, NOW)
        self.assertEqual(overview["count"], 4)
        self.assertEqual(overview["counts"], {"chain_prices": 3, "prices": 1})
        self.assertEqual(overview["oldest"][:2], ("chain_prices", "be-1"))
        # be-3 は今（月曜の朝）には 7 日を超えているが、週の初め（月曜 0 時）には超えていないので、来週に数える
        self.assertEqual(overview["overdue"], ["chain_prices/be-1", "chain_prices/be-2"])
        self.assertRegex(overview["key"], r"^[0-9a-f]{12}$")
        summary = seen.quarantine_summary(overview)
        self.assertTrue(summary.startswith("隔離（検査で外して配っていない店）: chain_prices 3 店・prices 1 店。"
                                           "いちばん古い隔離の起点は "), summary)
        self.assertIn("7 日を超えた店: 2 店", summary)
        note = seen.quarantine_note(overview)
        self.assertIn("隔離して 7 日を超えた店が 2 店あります（chain_prices/be-1, chain_prices/be-2）", note)
        self.assertNotIn("\n", note)

    def test_nothing_quarantined(self):
        overview = seen.quarantine_overview({}, {}, NOW)
        self.assertEqual((overview["count"], overview["overdue"], overview["key"], overview["oldest"]), (0, [], "", None))
        self.assertEqual(seen.quarantine_summary(overview), "隔離（検査で外して配っていない店）: 0 店")

    def test_shops_crossing_seven_days_on_different_days_change_the_set_once_a_week(self):
        # IREPLAY-01: 起点が店ごとにずれている（since の無い古い隔離を最後に検査を通った日で埋めた本番の 12-04 の状態）と、
        # 7 日を超えた店が毎日 1 店ずつ増え、毎日知らせていた。週の初めの時点で数えるので、組が変わるのは週に 1 回まで
        week = seen.week_start(NOW)
        sources = {"chain_prices": {f"be-{day}": table(9) for day in range(2, 13)}}
        since = {"chain_prices": {f"be-{day}": since_days(week, day) for day in range(2, 13)}}
        samples = []
        for hour in range(0, 21 * 24, 6):
            now = week + 4 * 3600 + hour * 3600
            samples.append((seen.week_start(now), seen.quarantine_overview(sources, since, now)["key"]))
        changes = [(before, after) for before, after in zip(samples, samples[1:]) if before[1] != after[1]]
        # 1 週目は 7〜12 日前の店、2 週目からは全部（3 週目も同じ組）。組が変わるのは 2 週目の初めの 1 回だけ
        self.assertEqual(len(changes), 1, changes)
        self.assertNotEqual(changes[0][0][0], changes[0][1][0])  # 週の境でだけ変わる
        # 今で数えると、同じ 3 週の間に組が 5 回変わっていた（毎日 1 店ずつ 7 日を超える）
        daily = [sorted(key for key, start in since["chain_prices"].items() if now - start >= 7 * DAY)
                 for now in (week + 4 * 3600 + hour * 3600 for hour in range(0, 21 * 24, 6))]
        self.assertEqual(sum(1 for before, after in zip(daily, daily[1:]) if before != after), 5)

    def test_old_quarantine_without_since_counts_from_its_last_good_check(self):
        sources = {"chain_prices": {"be-1": table(9)}}  # table の checked_at は NOW の 10 日前
        overview = seen.quarantine_overview(sources, {}, NOW)
        self.assertEqual(overview["oldest"], ("chain_prices", "be-1", NOW - 10 * DAY))
        self.assertEqual(overview["overdue"], ["chain_prices/be-1"])


class SaveTests(unittest.TestCase):
    """quarantine.json: 配られた店を外し、店の一覧から消えた店は記録を残して数えない。知らせの記録（notice）は書かない"""

    def setUp(self):
        for cleanup in (v.QUARANTINE.clear, v.QUARANTINE_SINCE.clear, v.QUARANTINE_UNLISTED.clear, v.REVERTED.clear,
                        v.REPAIRED.clear, v.ISSUE_SOURCES.clear):
            cleanup()
            self.addCleanup(cleanup)
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = root = Path(self.directory.name)
        write(root / "chains.json", {"schema_version": 1, "updated_at": 1,
                                     "shops": [{"id": key, "chain": "ビッグエコー"} for key in ("be-1", "be-2", "be-3")]})
        write(root / "source" / "chain_prices.json", {"updated_at": 1, "shops": {"be-1": table(1)}})
        write(root / "source" / "prices.json", {"updated_at": 1, "shops": []})
        patcher = mock.patch.object(v, "ROOT", root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def saved(self) -> dict:
        return json.loads((self.root / v.QUARANTINE_FILE).read_text(encoding="utf-8"))

    def test_file_keeps_since_drops_the_old_notice_and_reads_back(self):
        write(self.root / v.QUARANTINE_FILE, {
            "schema_version": 1, "sources": {"chain_prices": {"be-1": table(9), "be-2": table(9)}},
            "since": {"chain_prices": {"be-1": NOW - DAY}},
            "notice": {"at": NOW, "keys": ["chain_prices/be-2"], "run": "41"}})
        v.load_quarantine()
        v.save_quarantine(NOW)
        saved = self.saved()
        # 配られた be-1 は隔離から外れ、since も消える。be-2 の since は最後に検査を通った記録の確認日時で埋める
        self.assertEqual(list(saved["sources"]["chain_prices"]), ["be-2"])
        self.assertEqual(saved["since"], {"chain_prices": {"be-2": NOW - 10 * DAY}})
        # 知らせを覚えておく記録は書かない（refresh と OCR が別々に書いて git rebase がぶつかった。FIXOPS-05・FIXOPS-08）
        self.assertNotIn("notice", saved)
        v.load_quarantine()
        self.assertEqual(v.QUARANTINE_SINCE, {"chain_prices": {"be-2": NOW - 10 * DAY}})

    def test_shops_gone_from_the_list_keep_their_record_but_are_not_counted(self):
        # G1-ops-04: chains.json から消えた be-9 の記録は消さない（一時的に一覧から抜けただけなら、戻ったときにこの記録と
        # 比べる）。ただし隔離の数・古さには数えない（閉店した店で知らせが続かない。FIXOPS-09）。
        # ジャンカラ（prices）の番号は chains.json に無いので、一覧では分けない
        v.QUARANTINE.update({"chain_prices": {"be-2": table(9), "be-9": table(9)}, "prices": {"251": table(9)}})
        self.assertEqual(v.prune_quarantine(), ["chain_prices/be-9"])
        self.assertEqual(v.QUARANTINE, {"chain_prices": {"be-2": table(9), "be-9": table(9)}, "prices": {"251": table(9)}})
        self.assertEqual(v.QUARANTINE_UNLISTED, {"chain_prices": {"be-9"}})
        self.assertEqual(v.prune_quarantine(), [], "2 回目は新しく消えた店ではない")
        v.save_quarantine(NOW)
        saved = self.saved()
        self.assertEqual(saved["sources"], {"chain_prices": {"be-2": table(9)}, "prices": {"251": table(9)}})
        self.assertEqual(saved["unlisted"], {"chain_prices": {"be-9": table(9)}})
        self.assertIn("be-9", saved["since"]["chain_prices"])
        # monitor_freshness.py の出力（隔離の知らせ）は sources だけを数える
        import monitor_freshness
        self.assertEqual(monitor_freshness.quarantine_outputs(self.root / "source", NOW)["quarantine_count"], "2")
        self.assertIn("店の一覧に無い店の記録: 1 店", v.quarantine_summary(NOW))
        self.assertIn("chain_prices 1 店", v.quarantine_summary(NOW))

    def test_a_shop_back_on_the_list_is_compared_with_its_record(self):
        # G1-ops-04: 一覧に戻った be-9 は、読み戻した記録（unlisted）と比べる（新しい店として壊れた表を受け入れない）。
        # 一覧に戻ったら sources に戻し、また数える
        write(self.root / v.QUARANTINE_FILE, {
            "schema_version": 1, "sources": {"chain_prices": {"be-2": table(9)}},
            "unlisted": {"chain_prices": {"be-9": table(9)}},
            "since": {"chain_prices": {"be-2": NOW - DAY, "be-9": NOW - 2 * DAY}}})
        v.load_quarantine()
        self.assertEqual(v.QUARANTINE, {"chain_prices": {"be-2": table(9), "be-9": table(9)}})
        self.assertEqual(v.QUARANTINE_UNLISTED, {"chain_prices": {"be-9"}})
        # 一覧に戻って取り直した be-9 の表が大きく欠けていたら、記録と比べて異常にする（記録が無ければ新しい店として通る）
        issues = []
        v._validate_doc("chain_prices", {"updated_at": 1, "shops": {"be-1": table(1), "be-9": table(1)}},
                        {"updated_at": 1, "shops": {"be-1": table(1)}}, issues)
        self.assertIn("be-9: ビッグエコーの料金表が大量欠落（終わっていない表 9 → 1）", issues)
        write(self.root / "chains.json", {"schema_version": 1, "updated_at": 1,
                                         "shops": [{"id": key, "chain": "ビッグエコー"} for key in ("be-1", "be-2", "be-9")]})
        v.save_quarantine(NOW)
        saved = self.saved()
        self.assertEqual(saved["sources"], {"chain_prices": {"be-2": table(9), "be-9": table(9)}})
        self.assertNotIn("unlisted", saved)
        self.assertEqual(saved["since"]["chain_prices"]["be-9"], NOW - 2 * DAY)

    def test_an_empty_or_unreadable_list_changes_nothing(self):
        v.QUARANTINE.update({"chain_prices": {"be-9": table(9)}})
        write(self.root / "chains.json", {"schema_version": 1, "updated_at": 1, "shops": []})
        self.assertEqual(v.prune_quarantine(), [])
        (self.root / "chains.json").write_text("{", encoding="utf-8")
        self.assertEqual(v.prune_quarantine(), [])
        self.assertEqual(v.QUARANTINE, {"chain_prices": {"be-9": table(9)}})
        self.assertEqual(v.QUARANTINE_UNLISTED, {})
        # 前回一覧に無いと分けた店は、一覧が読めない回もそのまま分けておく
        v.QUARANTINE_UNLISTED["chain_prices"] = {"be-9"}
        self.assertEqual(v.prune_quarantine(), [])
        self.assertEqual(v.QUARANTINE_UNLISTED, {"chain_prices": {"be-9"}})

    def run_main(self) -> list[str]:
        output = io.StringIO()
        with mock.patch.object(v, "run_validation", return_value=([], [])), \
                mock.patch.object(v, "record_list_acceptance"), \
                mock.patch.object(v, "_now", return_value=NOW), \
                mock.patch.object(sys, "argv", ["validate_data.py", "--stage", "sources", "--repair"]), \
                contextlib.redirect_stdout(output):
            self.assertEqual(v.main(), 0)
        return output.getvalue().splitlines()

    def test_main_counts_after_removing_delivered_and_closed_shops_and_does_not_raise_an_error(self):
        # FIXOPS-04: 今回配られるようになった be-1 と、一覧から消えた be-9 を、7 日を超えた店に数えない（be-9 の記録は残す）
        write(self.root / v.QUARANTINE_FILE, {
            "schema_version": 1, "sources": {"chain_prices": {"be-1": table(9), "be-2": table(9), "be-9": table(9)}},
            "since": {"chain_prices": {"be-1": NOW - 30 * DAY, "be-2": NOW - DAY, "be-9": NOW - 30 * DAY}}})
        lines = self.run_main()
        self.assertIn("[data-check] 店の一覧から消えた店を隔離の数から外しました（記録は残し、一覧に戻ったら比べます）: "
                      "chain_prices/be-9", lines)
        self.assertTrue(any(line.startswith("[data-check] 隔離（検査で外して配っていない店）: chain_prices 1 店。")
                            and "7 日を超えた店: 0 店" in line for line in lines), lines)
        # 隔離の知らせは v2 の失敗と混ぜない（::error:: にしない。monitor_freshness.py が出力に出す。FIXOPS-06）
        self.assertFalse([line for line in lines if line.startswith("::error::")], lines)
        self.assertEqual(self.saved()["since"], {"chain_prices": {"be-2": NOW - DAY, "be-9": NOW - 30 * DAY}})
        self.assertEqual(list(self.saved()["unlisted"]["chain_prices"]), ["be-9"])


if __name__ == "__main__":
    unittest.main()
