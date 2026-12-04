"""実行: python -m unittest discover tests"""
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


class TablesAt(unittest.TestCase):
    """tables_at: 料金の表（regular・solo・period_tables・unperiod_tables）が前回の記録から変わった時刻（FIXCONV-02）"""

    def test_new_shop_gets_this_time(self):
        new = shop()
        u.stamp(new, None, 5000)
        self.assertEqual(new["tables_at"], 5000)

    def test_same_tables_keep_the_previous_value(self):
        new = shop(alerts=["GW"])  # 表以外が変わっても引き継ぐ
        u.stamp(new, shop(tables_at=3000, checked_at=4000), 5000)
        self.assertEqual(new["tables_at"], 3000)

    def test_previous_without_tables_at_uses_its_checked_at(self):
        new = shop()
        u.stamp(new, shop(checked_at=4000), 5000)
        self.assertEqual(new["tables_at"], 4000)

    def test_changed_tables_get_this_time(self):
        for key, value in (("regular", []), ("solo", [{"band": "昼"}]), ("period_tables", [{"from": None}]),
                           ("unperiod_tables", {"regular": [], "solo": [{"band": "昼"}]})):
            with self.subTest(key=key):
                new = shop(**{key: value})
                u.stamp(new, shop(tables_at=3000, checked_at=4000), 5000)
                self.assertEqual(new["tables_at"], 5000)

    def test_same_tables_do_not_move_the_value_between_runs(self):
        # 表が変わらなければ値は動かない（select_changes.py が確認日時だけの変化として前回に戻せる）
        first = shop()
        u.stamp(first, None, 5000)
        second = shop()
        u.stamp(second, first, 9000)
        self.assertEqual((second["tables_at"], second["checked_at"]), (5000, 9000))


def _jst(day: str, hour: int = 12) -> int:
    return int(datetime.fromisoformat(f"{day}T{hour:02d}:00:00+09:00").timestamp())


def _tabbed(checked_day: str, *, hour: int = 12, tables_at: int | None = None, differ: bool = False, number: int = 1) -> dict:
    """期間タブ 3 つ（12/3まで・12/4〜12/17・12/18〜1/3）の記録。differ なら 3 つ目のタブだけ違う表"""
    record = shop(number, checked_at=_jst(checked_day, hour))
    tabs = [(None, "2026-12-03"), ("2026-12-04", "2026-12-17"), ("2026-12-18", "2027-01-03")]
    record["period_tables"] = [{"from": a, "to": b, "label": "", "regular": shop(price=200 if differ and i == 2 else 100)["regular"],
                                "solo": []} for i, (a, b) in enumerate(tabs)]
    if tables_at is not None:
        record["tables_at"] = tables_at
    return record


class TablesStale(unittest.TestCase):
    """記録の本物の表が当たる期間（v3 の liveTabIndex と同じ決まり）の次の日"""

    def test_the_tab_with_the_read_day(self):
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-02")), date(2026, 12, 4))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-05")), date(2026, 12, 18))

    def test_first_day_needs_tables_changed_on_that_day(self):
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-04")), date(2026, 12, 4))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-04", tables_at=_jst("2026-12-02"))), date(2026, 12, 4))
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-04", tables_at=_jst("2026-12-04", 10))), date(2026, 12, 18))

    def test_tabs_with_different_tables_cover_to_the_last_tab(self):
        self.assertEqual(u.tables_stale_from(_tabbed("2026-12-02", differ=True)), date(2027, 1, 4))

    def test_out_of_range_and_no_tabs(self):
        self.assertEqual(u.tables_stale_from(_tabbed("2027-01-05")), date(2027, 1, 5))
        self.assertIsNone(u.tables_stale_from(shop()))


class PreferStaleTables(unittest.TestCase):
    """numbers_today: 記録の表が今日の期間に当たらない店を、1 日の割り当ての中で先に選ぶ（FIXCONV-02）"""
    NOW = _jst("2026-12-04", 4)  # 2026-12-03 19:00 UTC（木曜。番号を全部読む日曜ではない）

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

    def test_prefer_before_ends_the_day_after_the_tables_stop_covering(self):
        stale = _tabbed("2026-12-02")
        self.assertEqual(u.prefer_before(stale, self.NOW), _jst("2026-12-05", 0))
        self.assertIsNone(u.prefer_before(_tabbed("2026-12-05"), _jst("2026-12-05", 4)))
        self.assertIsNone(u.prefer_before(shop(), self.NOW))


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
        with mock.patch.object(u, "sweep", return_value=({1: shop(1, alert_texts=None)}, [], [])),                 mock.patch.object(u, "numbers_today", return_value=None),                 mock.patch.object(u, "load_previous", return_value={}),                 mock.patch("sys.argv", ["update_prices.py", "--dry-run"]), contextlib.redirect_stdout(out):
            self.assertEqual(u.main(), 0)
        self.assertIn("::warning::特別料金の告知を読めなかった店 1 件", out.getvalue())


if __name__ == "__main__":
    unittest.main()
