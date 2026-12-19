"""実行: python -m unittest discover tests"""
import os
import shutil
import sys
import unittest
from datetime import date, datetime
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import update_prices as u  # noqa: E402


def shop(number=1, price=100, checked_at=1000, **extra):
    table = {"band": "昼", "customers": ["一般"], "note": "", "plans": [
        {"name": "30分", "hours": "8時～19時", "last_entry": "",
         "days": [{"day": "平日", "prices": {"一般": price}}]}]}
    return {"id": number, "name": "店", "lat": 34.0, "lng": 135.0, "alerts": [],
            "regular": [table], "solo": [], "checked_at": checked_at, **extra}


PAGE = """<html><body><h1 class="shopinfo__heading">テスト店</h1><div id="price">
<p>年末年始は特別料金です</p><style>.GW{}</style>
<table class="price_table"><tr class="price_name"><th class="price_title">昼</th><th class="attribute">一般</th></tr>
<tr><td class="price_time">30分<p>10時～19時</p></td><td class="wd">平日</td><td class="price">¥<span>100</span></td></tr></table>
</div></body></html>"""


class Alerts(unittest.TestCase):
    def test_notice_outside_table_is_detected(self):
        shop = u.parse_shop(1, PAGE)
        self.assertEqual(shop["alerts"], ["年末年始", "特別料金"])

    def test_words_in_style_are_ignored(self):
        self.assertNotIn("GW", u.parse_shop(1, PAGE)["alerts"])


class Merge(unittest.TestCase):
    def test_keeps_newer_single_shop_update(self):
        current = {1: shop(price=200, checked_at=2000)}
        merged = u.merge(current, {1: shop(price=100, checked_at=1000)}, [], 3000)
        self.assertEqual(merged[1]["checked_at"], 2000)

    def test_future_timestamp_does_not_block_updates(self):
        current = {1: shop(checked_at=999999)}
        merged = u.merge(current, {1: shop(checked_at=1000)}, [], 2000)
        self.assertEqual(merged[1]["checked_at"], 1000)

    def test_failed_shop_keeps_previous_value(self):
        merged = u.merge({1: shop(), 2: shop(2)}, {1: shop(checked_at=2000)}, [], 3000)
        self.assertIn(2, merged)
        self.assertEqual(merged[2].get("missing_strike", 0), 0)

    def test_closed_after_three_misses(self):
        data = {1: shop()}
        for expected in (False, False, True):
            data = u.merge(data, {}, [1], 3000)
            self.assertEqual(data[1]["closed"], expected)

    def test_returning_shop_is_reopened(self):
        new = shop(checked_at=2000)
        u.stamp(new, shop(missing_strike=2, closed=True), 2000)
        self.assertEqual(new["missing_strike"], 0)
        self.assertFalse(new["closed"])


class Validate(unittest.TestCase):
    def test_rejects_many_lost_shops(self):
        old = {i: shop(i) for i in range(1, 101)}
        with self.assertRaises(ValueError):
            u.validate({i: shop(i) for i in range(1, 90)}, old)

    def test_rejects_many_lost_prices(self):
        old = {i: shop(i) for i in range(1, 101)}
        new = {i: shop(i, price=None if i < 50 else 100) for i in range(1, 101)}
        with self.assertRaises(ValueError):
            u.validate(new, old)

    def test_accepts_small_change(self):
        old = {i: shop(i) for i in range(1, 101)}
        u.validate({i: shop(i) for i in range(1, 98)}, old)

    def test_accepts_records_that_stop_repeating_the_period_tabs(self):
        # 2026-12-01 の定期実行: 前回の記録は期間タブの表が 3 重、直した読み取りは 1 つ。71 店を読んだだけで
        # 「料金の件数が異常です (56489 → 46271)」となり、ジャンカラの保存が毎回止まっていた
        def tripled(number):
            record = shop(number)
            record["regular"] = record["regular"] * 3
            return record
        old = {i: tripled(i) for i in range(1, 101)}
        new = {i: (shop(i) if i <= 33 else tripled(i)) for i in range(1, 101)}
        u.validate(new, old)  # 例外にならない
        self.assertEqual(u.count_prices(tripled(1)), u.count_prices(shop(1)))
        # 本当に料金が消えた記録は、3 重の記録と比べても止める
        lost = {i: (shop(i, price=None) if i <= 50 else tripled(i)) for i in range(1, 101)}
        with self.assertRaises(ValueError):
            u.validate(lost, old)

    def test_rejects_non_shop_page(self):
        with self.assertRaises(u.PageError):
            u.parse_page(1, "<html><title>メンテナンス中</title></html>")


class Changed(unittest.TestCase):
    def test_price_change_is_detected(self):
        new = shop(price=150)
        self.assertTrue(u.stamp(new, shop(price=100), 5))
        self.assertEqual(new["changed_at"], 5)

    def test_alert_change_is_not_price_change(self):
        new = shop(alerts=["GW"])
        self.assertFalse(u.stamp(new, shop(changed_at=3), 5))
        self.assertEqual(new["changed_at"], 3)


class NoTablesAt(unittest.TestCase):
    """G1-conv-01: 取得は tables_at（表の変わった時刻）を付けない。見出しの変化・前回の記録が無い店・取得の形の変更でも進み、
    期間の初日に前の期間の表を新しい期間の表として置かせていたので、欄ごと無くした（v3 の変換は初日の記録に表を置かない）"""

    def test_stamp_never_adds_tables_at(self):
        for previous in (None, shop(checked_at=4000), shop(tables_at=3000, checked_at=4000), shop(price=150, checked_at=4000)):
            with self.subTest(previous=previous):
                new = shop()
                u.stamp(new, previous, 5000)
                self.assertNotIn("tables_at", new)
        self.assertFalse(hasattr(u, "TABLE_KEYS") or hasattr(u, "tables_at"))


def _jst(day: str, hour: int = 12, minute: int = 0) -> int:
    return int(datetime.fromisoformat(f"{day}T{hour:02d}:{minute:02d}:00+09:00").timestamp())


TABS_1204 = [(None, "2026-12-03"), ("2026-12-04", "2026-12-17"), ("2026-12-18", "2027-01-03")]


def _tabbed(checked_day: str, *, hour: int = 12, tables_at: int | None = None, differ: bool = False, number: int = 1,
            empty: int | None = None) -> dict:
    """期間タブ 3 つ（12/3まで・12/4〜12/17・12/18〜1/3）の記録。differ なら 3 つ目のタブだけ違う表。empty のタブは表が空"""
    record = shop(number, checked_at=_jst(checked_day, hour))
    record["period_tables"] = [{"from": a, "to": b, "label": "", "regular": [] if i == empty else shop(price=200 if differ and i == 2 else 100)["regular"],
                                "solo": []} for i, (a, b) in enumerate(TABS_1204)]
    if tables_at is not None:
        record["tables_at"] = tables_at  # 直す前の取得が付けていた欄（今は読まない）
    return record


class TablesStale(unittest.TestCase):
    """記録の本物の表が当たる期間（v3 の liveTabIndex・pricedRow と同じ決まり）の次の日"""

    def test_the_tab_with_the_read_day(self):
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-02")), date(2026, 12, 4))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-05")), date(2026, 12, 18))

    def test_first_day_is_never_covered(self):
        # G1-conv-01: 取得した日がタブの初日の記録は、表がその日に変わったように見えても、どのタブにも当たらない
        for tables_at in (None, _jst("2026-12-02"), _jst("2026-12-04", 4), _jst("2026-12-04", 10)):
            with self.subTest(tables_at=tables_at):
                self.assertEqual(u.tables_stale_from(_tabbed("2026-12-04", hour=4, tables_at=tables_at)), date(2026, 12, 4))
        # 翌日に取れば、そのタブの終わりまで当たる
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-05", hour=4)), date(2026, 12, 18))

    def test_first_day_records_from_the_crawl_are_not_covered(self):
        # 見出しだけ変わった記録・前回の記録が無い店・表が本当に変わった記録を、初日（12/4 04:10）に取った形を stamp で作る
        previous = _tabbed("2026-12-02")
        headings = _tabbed("2026-12-02")
        for tab in headings["period_tables"]:
            tab["label"] = "見出しだけ変わった"
        changed = _tabbed("2026-12-02", differ=True)
        for tab in changed["period_tables"]:
            tab["regular"] = shop(price=300)["regular"]
        for name, new, prev in (("headings", headings, previous), ("new-shop", _tabbed("2026-12-02"), None), ("changed", changed, previous)):
            with self.subTest(name=name):
                u.stamp(new, prev, _jst("2026-12-04", 4, 10))
                self.assertEqual(u.tables_stale_from(new), date(2026, 12, 4))
                self.assertEqual(u.live_tab(new), (-1, "first-day"))
                # 翌日（12/5）に取り直せば当たる
                again = {**new, "period_tables": new["period_tables"]}
                u.stamp(again, new, _jst("2026-12-05", 4, 10))
                self.assertEqual(u.tables_stale_from(again), date(2026, 12, 18))

    def test_tabs_with_different_tables_follow_the_same_rule(self):
        # G1-conv-04・G2-conv-03（期待を変えた）: 前は「タブの表が互いに違えば最後のタブの終わりまで当たる」としていたが、
        # v3 の変換は表が違っても取得した日のタブだけに表を置くので、同じ決まりにした
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-02", differ=True)), date(2026, 12, 4))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-05", differ=True)), date(2026, 12, 18))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-04", differ=True, tables_at=_jst("2026-12-04", 10))), date(2026, 12, 4))

    def test_out_of_range_empty_and_no_tabs(self):
        self.assertEqual(u.tables_stale_from(_tabbed("2027-01-05")), date(2027, 1, 5))
        self.assertEqual(u.live_tab(_tabbed("2027-01-05")), (-1, "out-of-range"))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-08", empty=1)), date(2026, 12, 8))
        self.assertEqual(u.live_tab(_tabbed("2026-12-08", empty=1)), (1, "empty"))
        self.assertIsNone(u.tables_stale_from(shop()))
        self.assertIsNone(u.tables_stale_from(_tabbed("2026-12-08", empty=0) | {"period_tables": [{"from": None, "to": None, "regular": []}]}))


class PreferStaleTables(unittest.TestCase):
    """numbers_today: 記録の表が今日の期間に当たらない店を、1 日の割り当ての中で先に選ぶ（FIXCONV-02）。期間の初日は先にしない"""
    NOW = _jst("2026-12-05", 4)  # 2026-12-04 19:00 UTC（金曜。番号を全部読む日曜ではない）。期間 12/4〜 の翌日

    def plan(self, previous, last_seen, now):
        state = {"files": {"source/prices.json": {str(k): v for k, v in last_seen.items()}}}
        with mock.patch.object(u.crawl_plan.seen, "load", return_value=state), \
                mock.patch.object(u.crawl_plan, "recording", return_value=False), \
                mock.patch.dict("os.environ", {"CRAWL_ALL": ""}):
            return u.numbers_today(previous, now)

    def test_stale_shops_go_first_within_the_quota(self):
        # 期間タブの無い店 6 つ（古い順では先）と、12/2 に取った期間タブの店 3 つ（12/4 からは表が当たらない）
        previous = {n: shop(n, checked_at=_jst("2026-11-29")) for n in range(1, 7)}
        previous.update({n: _tabbed("2026-12-02", number=n) for n in range(7, 10)})
        due = self.plan(previous, {}, self.NOW)
        self.assertEqual(len(due), 3)  # 9 店の 3 分の 1。数は増えない
        self.assertEqual(sorted(due), [7, 8, 9])
        # 古い順だけなら期間タブの無い店が先だった
        with mock.patch.object(u, "prefer_before", return_value=None):
            self.assertEqual(sorted(self.plan(previous, {}, self.NOW)), [1, 2, 3])

    def test_more_stale_shops_than_the_quota_are_taken_oldest_first(self):
        previous = {n: _tabbed("2026-12-02", number=n) for n in range(1, 10)}
        last = {n: _jst("2026-12-02", 1) + n * 60 for n in range(1, 10)}
        self.assertEqual(self.plan(previous, last, self.NOW), [1, 2, 3])

    def test_stale_shops_do_not_starve_the_others(self):
        # 公式のページがいつまでも切り替わらない（取り直しても表が同じで、記録が 12/2 のまま）店が割り当てより多くても、
        # 1 日の数は増えず、ほかの店も 7 日（割り当てを超えて取る枠）を待たずに取られる
        previous = {n: _tabbed("2026-12-02", number=n) for n in range(1, 8)}       # 7 店がいつまでも当たらない
        previous.update({n: shop(n, checked_at=_jst("2026-12-01")) for n in range(8, 13)})  # 期間タブの無い店 5 つ
        last = {n: _jst("2026-12-02", 1) for n in range(1, 13)}
        quota = 4  # 12 店の 3 分の 1
        now = self.NOW
        for day in range(21):
            due = self.plan(previous, last, now)
            if due is None:  # 日曜（UTC）は番号を全部読む
                due = list(previous)
            else:
                self.assertLessEqual(len(due), quota, day)
            for number in due:
                last[number] = now
            for number, seen_at in last.items():
                self.assertLess(now - seen_at, 7 * 86400, (day, number))
            now += 86400
        # 当たらない店も、先に取るのは境の後の 2 回まで（その後は古い順の 3 日に 1 回）
        self.assertTrue(all(now - last[n] < 4 * 86400 for n in range(8, 13)))

    def test_prefer_before_starts_the_day_after_the_first_day(self):
        stale = _tabbed("2026-12-02")
        # 期間の初日（12/4）は先にしない: 初日の取得は、表がまだ前の期間のことがあるので必ず不明（G1-conv-01）
        self.assertIsNone(u.prefer_before(stale, _jst("2026-12-04", 4)))
        # 翌日からは、初日より前の 0 時を過ぎてから確かめていない店を先にする（初日に取った店も）
        self.assertEqual(u.prefer_before(stale, self.NOW), _jst("2026-12-05", 0))
        self.assertEqual(u.prefer_before(stale, _jst("2026-12-09", 4)), _jst("2026-12-05", 0))
        self.assertEqual(u.prefer_before(_tabbed("2026-12-04", hour=4), self.NOW), _jst("2026-12-05", 0))
        self.assertEqual(u.prefer_before(_tabbed("2026-12-04", hour=4, tables_at=_jst("2026-12-04", 4)), self.NOW), _jst("2026-12-05", 0))
        self.assertIsNone(u.prefer_before(_tabbed("2026-12-05"), _jst("2026-12-06", 4)))
        self.assertIsNone(u.prefer_before(shop(), self.NOW))

    def test_records_that_a_refetch_does_not_fix_are_not_preferred(self):
        # G1-conv-05・G2-conv-04: 取得した日がどのタブにも入らない記録・その日のタブが空の記録は、取り直しても直らないことが多い。
        # 毎日先に選ぶと割り当てを使い続けるので、ふつうの順（古い順）に任せる
        self.assertIsNone(u.prefer_before(_tabbed("2027-01-05"), _jst("2027-01-06", 4)))
        self.assertIsNone(u.prefer_before(_tabbed("2026-12-08", empty=1), _jst("2026-12-09", 4)))
        self.assertIsNone(u.prefer_before(_tabbed("2026-12-08", empty=1), _jst("2026-12-20", 4)))

    def test_first_day_is_not_preferred_in_the_plan(self):
        # 期間タブの無い店 6 つ（古い順では先）と、12/2 に取った期間タブの店 3 つ。初日（12/4）は古い順のまま
        previous = {n: shop(n, checked_at=_jst("2026-11-29")) for n in range(1, 7)}
        previous.update({n: _tabbed("2026-12-02", number=n) for n in range(7, 10)})
        self.assertEqual(sorted(self.plan(previous, {}, _jst("2026-12-04", 4))), [1, 2, 3])


@unittest.skipUnless(shutil.which("node"), "jankara.mjs の変換に node が要ります")
class SameRuleAsTheConverter(unittest.TestCase):
    """tables_stale_from・live_tab（取り直しの順）と、v3 の変換（scripts/v3/jankara.mjs の convertShop）の決まりが同じこと。
    同じ記録の組で、変換が表を置く最後の日の翌日が tables_stale_from になり、置けない記録は理由と日が合う"""

    SCRIPT = r"""
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const J = await import(pathToFileURL(process.env.JANKARA_MJS).href); // argv で渡すと jankara.mjs の main が動く
const cases = JSON.parse(readFileSync(0, 'utf8'));
const days = [];
for (let t = Date.UTC(2026, 10, 20); t <= Date.UTC(2027, 1, 28); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10));
const out = cases.map((shop) => {
  const row = J.convertShop(shop, { today: '2026-12-04' });
  if (row.status !== 'priced') return { status: row.status, reason: row.reason, detail: row.detail };
  const part = row.schedule.regular;
  const tableOn = (date) => { const p = part.periods.find((q) => (q.from === null || q.from <= date) && (q.to === null || date <= q.to)); return p ? p.table : part.base; };
  return { status: row.status, covered: days.filter((date) => tableOn(date) !== '?') };
});
process.stdout.write(JSON.stringify(out));
"""

    def convert(self, records):
        import json
        import subprocess
        root = Path(__file__).resolve().parent.parent
        env = {**os.environ, "JANKARA_MJS": str(root / "scripts" / "v3" / "jankara.mjs")}
        proc = subprocess.run([shutil.which("node"), "--input-type=module", "-e", self.SCRIPT], env=env,
                              input=json.dumps(records, ensure_ascii=False), capture_output=True, text=True, encoding="utf-8", check=True)
        return json.loads(proc.stdout)

    def test_same_answers_for_the_same_records(self):
        import json
        root = Path(__file__).resolve().parent.parent
        fixture = json.loads((root / "tests" / "fixtures" / "v3" / "jankara" / "period_tabs_shop8_20261202_20261204.json").read_text(encoding="utf-8"))
        moments = [("2026-12-02", 13, 0), ("2026-12-03", 23, 0), ("2026-12-04", 4, 10), ("2026-12-04", 10, 56), ("2026-12-05", 4, 10),
                   ("2026-12-08", 4, 10), ("2026-12-17", 12, 0), ("2026-12-18", 4, 10), ("2026-12-19", 4, 10), ("2027-01-03", 12, 0),
                   ("2027-01-04", 4, 10), ("2027-01-05", 4, 10)]
        records, labels = [], []
        for base in ("20261202", "20261204"):
            for day, hour, minute in moments:
                for variant in ("plain", "legacy-tables-at", "differ", "empty-live"):
                    record = json.loads(json.dumps(fixture[base]))
                    record["alert_texts"] = []  # 告知（変換だけが読む）を外して、タブの決まりだけを比べる
                    record["alerts"] = []
                    record["checked_at"] = _jst(day, hour, minute)
                    if variant == "legacy-tables-at":
                        record["tables_at"] = record["checked_at"]
                    elif variant == "differ":
                        record["period_tables"][2]["regular"] = record["period_tables"][2]["regular"][:-1]
                    elif variant == "empty-live":
                        index, _ = u.live_tab(record)
                        if index < 0:
                            continue
                        record["period_tables"][index]["regular"] = []
                    records.append(record)
                    labels.append(f"{base} {day} {hour}:{minute:02d} {variant}")
        results = self.convert(records)
        self.assertEqual(len(results), len(records))
        whys = set()
        for label, record, result in zip(labels, records, results):
            with self.subTest(label):
                index, why = u.live_tab(record)
                stale = u.tables_stale_from(record)
                read_day = datetime.fromtimestamp(record["checked_at"], u.JST).date()
                whys.add(why)
                if why is None:
                    self.assertEqual(result["status"], "priced", result)
                    end = record["period_tables"][index]["to"]
                    self.assertEqual(stale, date.fromisoformat(end) + u.timedelta(days=1))
                    self.assertEqual(max(result["covered"]), end)
                    self.assertTrue(all(day < stale.isoformat() for day in result["covered"]))
                else:
                    self.assertEqual((result["status"], result.get("reason"), result.get("detail")),
                                     ("unknown", "period_no_table", f"tab-{why} {read_day.isoformat()}"))
                    self.assertEqual(stale, read_day)
        self.assertEqual(whys, {None, "first-day", "out-of-range", "empty"})


class NoticeTexts(unittest.TestCase):
    def test_page_without_price_section_is_not_read_as_no_notice(self):
        # M1SILENT-02: 料金の欄（id="price"）が無いページは、告知が無いのではなく読めていない（None）
        page = PAGE.replace('<div id="price">', '<div id="charge">')
        shop_ = u.parse_shop(1, page)
        self.assertIsNone(shop_["alert_texts"])
        self.assertEqual(shop_["alerts"], [])
        self.assertEqual(u.parse_shop(1, PAGE)["alert_texts"], ["年末年始は特別料金です"])

    def test_unread_notices_are_counted_for_the_warning(self):
        shops = {1: shop(1, alert_texts=None), 2: shop(2, alert_texts=[]), 3: shop(3),
                 4: shop(4, alert_texts=None, closed=True)}
        self.assertEqual(u.unread_notices(shops), [1])

    def test_unread_notices_print_a_warning(self):
        import contextlib
        import io
        from unittest import mock
        out = io.StringIO()
        with mock.patch.object(u, "sweep", return_value=({1: shop(1, alert_texts=None)}, [], [])),                 mock.patch.object(u, "numbers_today", return_value=None),                 mock.patch.object(u, "load_previous", return_value={}), mock.patch.object(u, "stored_stop", return_value=None),                 mock.patch("sys.argv", ["update_prices.py", "--dry-run"]), contextlib.redirect_stdout(out):
            self.assertEqual(u.main(), 0)
        self.assertIn("::warning::特別料金の告知を読めなかった店 1 件", out.getvalue())


if __name__ == "__main__":
    unittest.main()
