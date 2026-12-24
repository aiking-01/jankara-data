"""Offline regression tests for fail-closed source and dist validation."""
from __future__ import annotations

import json
import lzma
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import validate_data as v  # noqa: E402


def chain_shop(**extra):
    record = {
        "id": "dam-黒磯店", "chain": "CLUB DAM", "name": "黒磯店",
        "prefecture": "栃木県", "address": "栃木県那須塩原市鍋掛1086-202",
        "lat": 36.965419, "lng": 140.067155,
        "url": "https://karaokeclub.jp/shop/kuroiso/",
    }
    return {**record, **extra}


def tariff(price=300, *, customers=None, rows=None):
    customers = customers if customers is not None else ["会員", "一般"]
    rows = rows if rows is not None else {"会員": price, "一般": price + 100}
    return [{
        "band": "昼", "customers": customers, "plans": [{
            "name": "30分", "hours": "10:00～18:00",
            "days": [{"day": "月～金", "prices": rows}],
        }],
    }]


def jankara(price=300, **extra):
    return {
        "id": 1, "name": "新宿東口店", "prefecture": "東京都",
        "address": "東京都新宿区新宿1-2-3", "lat": 35.69, "lng": 139.70,
        "url": "https://jankara.ne.jp/shop/1/",
        "regular": tariff(price), "solo": [],
        **extra,
    }


class IdentityTests(unittest.TestCase):
    def test_correcting_legacy_postal_mark_does_not_trigger_identity_alarm(self):
        old = chain_shop(prefecture="〒栃木県", address="〒栃木県那須塩原市鍋掛1086-202")
        fresh = chain_shop()
        issues = []
        v._location(fresh, fresh["id"], issues, chain=True)
        v._identity(old, fresh, fresh["id"], issues)
        self.assertEqual(issues, [])

    def test_legacy_row_is_not_rejected_until_it_changes(self):
        old = chain_shop(prefecture="〒栃木県", address="〒栃木県那須塩原市鍋掛1086-202")
        doc = {"shops": {"dam-黒磯店": old}}
        issues = []
        _, changes = v._validate_doc("chains", doc, doc, issues)
        self.assertEqual(changes, 0)
        self.assertEqual(issues, [])

    def test_new_broken_address_rejected(self):
        original = chain_shop()
        broken = chain_shop(address="〒栃木県那須塩原市鍋掛1086-202")
        issues = []
        v._validate_doc("chains", {"shops": {"dam-黒磯店": broken}}, {"shops": {"dam-黒磯店": original}}, issues)
        self.assertTrue(any("住所が不正" in issue for issue in issues))

    def test_unauthorized_domain_and_wrong_id(self):
        broken = chain_shop(id="mn-fake", url="https://evil.example/shop/")
        issues = []
        v._location(broken, "dam-黒磯店", issues, chain=True)
        self.assertTrue(any("ドメイン" in issue for issue in issues))

    def test_other_store_coordinates_rejected(self):
        issues = []
        v._identity(chain_shop(), chain_shop(lat=35.69, lng=139.70), "dam-黒磯店", issues)
        self.assertTrue(any("10km" in issue for issue in issues))

    def test_same_coordinates_but_unrelated_address_rejected(self):
        issues = []
        v._identity(chain_shop(), chain_shop(address="栃木県宇都宮市別の住所1-2-3"), "dam-黒磯店", issues)
        self.assertTrue(any("住所が大きく変化" in issue for issue in issues))


class PricesTests(unittest.TestCase):
    def test_header_count_mismatch_rejected(self):
        issues = []
        v._price_values(tariff(customers=["会員", "一般"], rows={"会員": 300}),
                        "one", issues)
        self.assertTrue(any("列数" in issue for issue in issues))

    def test_gigantic_slot_price_rejected(self):
        issues = []
        v._jankara(jankara(30000), jankara(300), "1", issues)
        self.assertTrue(any("不自然な料金" in issue for issue in issues))

    def test_price_spike_rejected_even_if_shop_count_unchanged(self):
        issues = []
        v._jankara(jankara(1400), jankara(200), "1", issues)
        self.assertTrue(any("急騰" in issue for issue in issues))

    def test_price_spike_across_period_tabs_is_accepted(self):
        # 2026-12-04: 公式のページが年末年始の期間（12/4〜12/17）の表に切り替わり、正しい表の 10 店が「料金が急騰」で外された。
        # 前回と今回で表の期間（取った日を含む期間タブ）が違うときは、急な変化を誤りとしない。同じ期間の中の急騰は今までどおり止める
        tabs = [{"label": "12/3まで の料金", "from": None, "to": "2026-12-03", "regular": [], "solo": []},
                {"label": "12/4〜12/17 の料金", "from": "2026-12-04", "to": "2026-12-17", "regular": [], "solo": []}]
        dec2, dec4, dec5 = 1796180000, 1796351000, 1796440000  # 12-02 14:53・12-04 14:23・12-05 15:06（日本時間）
        dec8 = dec5 + 3 * 86400
        self.assertEqual(v._jankara_period_of({"period_tables": tabs, "checked_at": dec2}), (None, "2026-12-03"))
        self.assertEqual(v._jankara_period_of({"period_tables": tabs, "checked_at": dec5}), ("2026-12-04", "2026-12-17"))
        old = {**jankara(200), "period_tables": tabs, "checked_at": dec2}
        new = {**jankara(1400), "period_tables": tabs, "checked_at": dec4}
        issues = []
        v._jankara(new, old, "1", issues)
        self.assertFalse(any("急騰" in issue or "欠落" in issue for issue in issues), issues)
        # 同じ期間の中（12/5 に取った記録と 12/8 に取った記録）の急騰は止める
        issues = []
        v._jankara({**new, "checked_at": dec8}, {**jankara(200), "period_tables": tabs, "checked_at": dec5}, "1", issues)
        self.assertTrue(any("急騰" in issue for issue in issues), issues)
        # 期間が違っても、金額の上限の検査は効く
        issues = []
        v._jankara({**jankara(30000), "period_tables": tabs, "checked_at": dec4}, old, "1", issues)
        self.assertTrue(any("不自然な料金" in issue for issue in issues), issues)

    def test_first_day_record_is_not_compared_as_the_same_period(self):
        # r8 の G2-01: 期間の初日の朝に取った記録は、表がまだ前の期間のことがある（取得・変換の「初日の決まり」）。
        # その記録と、翌日に取った新しい期間の正しい表を「同じ期間」として比べると、年末年始の値上がりを「料金が急騰」として
        # 店を外し、隔離した初日の記録と比べ続けて、期間のあいだ店が配られない
        tabs = [{"label": "12/4〜12/17 の料金", "from": "2026-12-04", "to": "2026-12-17", "regular": [], "solo": []},
                {"label": "12/18〜1/3 の料金", "from": "2026-12-18", "to": "2027-01-03", "regular": [], "solo": []}]
        at = lambda day, hour=5: int(datetime.fromisoformat(f"{day}T{hour:02d}:10:00+09:00").timestamp())  # noqa: E731
        first = {"period_tables": tabs, "checked_at": at("2026-12-18")}
        self.assertIs(v._jankara_period_of(first), v.JANKARA_PERIOD_UNDECIDED)
        self.assertIs(v._jankara_period_of({**first, "checked_at": at("2026-12-18", 23)}), v.JANKARA_PERIOD_UNDECIDED)
        self.assertEqual(v._jankara_period_of({**first, "checked_at": at("2026-12-19")}), ("2026-12-18", "2027-01-03"))
        self.assertEqual(v._jankara_period_of({**first, "checked_at": at("2026-12-17", 23)}), ("2026-12-04", "2026-12-17"))
        # 最後のタブの終わりの翌日（1/4。次のタブがまだ無い）も、表がまだ年末年始のことがあるので決めない。その先は期間なし
        self.assertIs(v._jankara_period_of({**first, "checked_at": at("2027-01-04")}), v.JANKARA_PERIOD_UNDECIDED)
        self.assertIsNone(v._jankara_period_of({**first, "checked_at": at("2027-01-05")}))
        cases = [
            # (前回の日・金額, 今回の日・金額, 急な変化として止めるか)
            (("2026-12-18", 200), ("2026-12-19", 1400), False),  # 初日の朝（前の表）→ 翌日（年末年始の表）
            (("2026-12-18", 200), ("2026-12-18", 1400), False),  # 初日の朝 → 初日の昼（手で動かした回）
            (("2026-12-18", 200), ("2026-12-25", 1400), False),  # 隔離した初日の記録と、後の日の取得
            (("2026-12-17", 200), ("2026-12-18", 1400), False),  # 前の期間 → 初日
            (("2027-01-04", 1400), ("2027-01-05", 200), False),  # 逆向き: 年末年始の表のままの 1/4 → 通常の表（急落）
            (("2027-01-03", 1400), ("2027-01-04", 200), False),
            (("2026-12-19", 200), ("2026-12-22", 1400), True),   # 同じ期間の中は今までどおり止める
            (("2026-12-19", 1400), ("2026-12-22", 200), True),
            (("2027-01-05", 200), ("2027-01-08", 1400), True),   # どのタブにも入らない日どうしも今までどおり
        ]
        for (old_day, old_price), (new_day, new_price), stopped in cases:
            with self.subTest(old=old_day, new=new_day):
                issues = []
                v._jankara({**jankara(new_price), "period_tables": tabs, "checked_at": at(new_day)},
                           {**jankara(old_price), "period_tables": tabs, "checked_at": at(old_day)}, "1", issues)
                self.assertEqual(any("急騰" in issue or "急落" in issue for issue in issues), stopped, issues)
        # 期間タブの無い記録どうしは今までどおり比べる。初日の記録と期間タブの無い記録は比べない
        issues = []
        v._jankara(jankara(1400), jankara(200), "1", issues)
        self.assertTrue(any("急騰" in issue for issue in issues))
        issues = []
        v._jankara(jankara(1400), {**jankara(200), **first}, "1", issues)
        self.assertFalse(any("急騰" in issue for issue in issues), issues)
        # 初日の記録でも、金額の上限の検査は効く
        issues = []
        v._jankara({**jankara(30000), "period_tables": tabs, "checked_at": at("2026-12-19")}, {**jankara(200), **first}, "1", issues)
        self.assertTrue(any("不自然な料金" in issue for issue in issues), issues)

    def test_period_rule_agrees_with_the_crawl(self):
        # 検査の期間の判定は、取得（update_prices.live_tab）・変換（jankara.mjs の liveTabIndex）と同じ決まり:
        # 取得が「初日」と言う記録は決めない、表を置けると言う記録はそのタブ、どのタブにも入らない記録は期間なし（終わりの翌日は決めない）
        import update_prices as u
        tabs = [{"label": "", "from": a, "to": b, "regular": tariff(), "solo": []}
                for a, b in ((None, "2026-12-03"), ("2026-12-04", "2026-12-17"), ("2026-12-18", "2027-01-03"))]
        day = datetime(2026, 11, 28, 12, tzinfo=timezone(timedelta(hours=9)))
        seen = set()
        while day.date().isoformat() <= "2027-01-08":
            for hour in (0, 5, 12, 23):
                record = {"period_tables": tabs, "checked_at": int(day.replace(hour=hour).timestamp())}
                index, why = u.live_tab(record)
                period = v._jankara_period_of(record)
                seen.add(why)
                with self.subTest(day=day.date().isoformat(), hour=hour):
                    if why == "first-day":
                        self.assertIs(period, v.JANKARA_PERIOD_UNDECIDED)
                    elif why is None:
                        self.assertEqual(period, (tabs[index]["from"], tabs[index]["to"]))
                    else:
                        self.assertEqual(why, "out-of-range")
                        expected = v.JANKARA_PERIOD_UNDECIDED if day.date().isoformat() == "2027-01-04" else None
                        self.assertIs(period, expected)
            day += timedelta(days=1)
        self.assertEqual(seen, {None, "first-day", "out-of-range"})

    def test_quarantined_shop_is_compared_with_its_held_record_in_any_period(self):
        # r9 の G2-02（利用者の決め 2026-12-04）: 隔離した店は、隔離した記録と期間が違う取得・期間を決められない取得でも必ず比べる。
        # 比べを省くと、壊れた取得が金額の上限の検査だけで隔離から戻る（期間タブの無い記録で隔離した 226・251・253 が実例）
        tabs = [{"label": "12/4〜12/17 の料金", "from": "2026-12-04", "to": "2026-12-17", "regular": tariff(), "solo": []},
                {"label": "12/18〜1/3 の料金", "from": "2026-12-18", "to": "2027-01-03", "regular": tariff(), "solo": []}]
        at = lambda day, hour=5: int(datetime.fromisoformat(f"{day}T{hour:02d}:10:00+09:00").timestamp())  # noqa: E731
        wide = lambda price: tariff(rows={name: price for name in "abcdef"}, customers=list("abcdef"))  # noqa: E731
        cases = [
            # (隔離した記録, 取り直した記録, 外したままにする異常)
            ({"checked_at": at("2026-11-29")}, {"period_tables": tabs, "checked_at": at("2026-12-07")}, "急騰"),   # 期間タブの無い記録
            ({"period_tables": tabs, "checked_at": at("2026-12-07")}, {"period_tables": tabs, "checked_at": at("2026-12-21")}, "急騰"),  # 境をまたいだ
            ({"period_tables": tabs, "checked_at": at("2026-12-07")}, {"period_tables": tabs, "checked_at": at("2026-12-18")}, "急騰"),  # 初日に取った
            ({"period_tables": tabs, "checked_at": at("2026-12-18")}, {"period_tables": tabs, "checked_at": at("2026-12-21")}, "急騰"),  # 隔離した記録が初日
            # 特別な期間の記録で隔離し、期間が明けてから取った（どのタブにも入らない日・期間タブの無くなった記録）。この向きは、
            # 表が正しくても「急落」で外したままになりうる（人が受け入れる。README の「隔離した店」）
            ({"period_tables": tabs, "checked_at": at("2026-12-21")}, {"period_tables": tabs, "checked_at": at("2027-01-05")}, "急騰"),
            ({"period_tables": tabs, "checked_at": at("2026-12-21")}, {"checked_at": at("2027-01-12")}, "急騰"),
        ]
        for held, fetched, word in cases:
            with self.subTest(held=held["checked_at"], fetched=fetched["checked_at"]):
                for quarantined, stopped in ((True, True), (False, False)):  # 隔離していない店は今までどおり（期間が違えば比べない）
                    issues = []
                    v._jankara({**jankara(1400), **fetched}, {**jankara(200), **held}, "1", issues, quarantined=quarantined)
                    self.assertEqual(any(word in issue for issue in issues), stopped, issues)
                    issues = []
                    v._jankara({**jankara(200), **fetched}, {**jankara(1400), **held}, "1", issues, quarantined=quarantined)
                    self.assertEqual(any("急落" in issue for issue in issues), stopped, issues)
                    issues = []
                    v._jankara({**jankara(), "regular": tariff(300), **fetched}, {**jankara(), "regular": wide(300), **held}, "1", issues,
                               quarantined=quarantined)
                    self.assertEqual(any("欠落" in issue for issue in issues), stopped, issues)
                # 比べを通る取得（ふつうの幅の変化）は、期間が違っても隔離から戻る
                issues = []
                v._jankara({**jankara(260), **fetched}, {**jankara(200), **held}, "1", issues, quarantined=True)
                self.assertEqual(issues, [])
        # 実際の 251・253 の形: 隔離した記録は、同じ表を 3 回繰り返した古い形（期間タブ無し）。繰り返しを欠落に数えず、ふつうの幅なら戻る
        repeated = {**jankara(), "regular": wide(300) * 3, "checked_at": at("2026-11-29")}
        issues = []
        v._jankara({**jankara(), "regular": wide(320), "period_tables": tabs, "checked_at": at("2026-12-07")}, repeated, "1", issues,
                   quarantined=True)
        self.assertEqual(issues, [])

    def test_validation_marks_only_held_records_as_quarantined(self):
        # 検査の入口（_validate_doc）: 比較元に無く、隔離にある店だけを「隔離した店」として比べる。比較元にある店は今までどおり
        self.addCleanup(v.QUARANTINE.clear)
        tabs = [{"label": "12/4〜12/17 の料金", "from": "2026-12-04", "to": "2026-12-17", "regular": tariff(), "solo": []}]
        dec7 = int(datetime.fromisoformat("2026-12-07T05:10:00+09:00").timestamp())
        nov29 = int(datetime.fromisoformat("2026-11-29T09:32:00+09:00").timestamp())
        shop = lambda number, price: {**jankara(price), "id": number, "url": f"https://jankara.ne.jp/shop/{number}/"}  # noqa: E731
        fetched = lambda number, price: {**shop(number, price), "period_tables": tabs, "checked_at": dec7}  # noqa: E731
        before = lambda number: {**shop(number, 200), "checked_at": nov29}  # noqa: E731
        v.QUARANTINE["prices"] = {"251": before(251), "7": before(7)}
        issues = []
        # 251: 隔離中（比較元に無い）→ 比べる。7: 比較元にも隔離にもある → 比較元と比べる（期間が違うので比べない）。8: 比較元だけ
        v._validate_doc("prices", {"updated_at": 1, "shops": [fetched(251, 1400), fetched(7, 1400), fetched(8, 1400)]},
                        {"updated_at": 1, "shops": [before(7), before(8)]}, issues)
        self.assertEqual([issue.split(":")[0] for issue in issues if "急騰" in issue], ["251"], issues)
        # 比べを通る取得は、隔離した店でも異常なし
        issues = []
        v._validate_doc("prices", {"updated_at": 1, "shops": [fetched(251, 260), fetched(8, 260)]},
                        {"updated_at": 1, "shops": [before(8)]}, issues)
        self.assertEqual(issues, [])

    def test_price_change_in_normal_range_is_accepted(self):
        issues = []
        v._jankara(jankara(350), jankara(300), "1", issues)
        self.assertFalse(issues, issues)

    def test_lost_table_rejected(self):
        bad = jankara()
        bad["regular"] = []
        issues = []
        v._jankara(bad, jankara(), "1", issues)
        self.assertTrue(issues)

    def test_duplicate_ids_rejected(self):
        doc = {"shops": [jankara(), jankara()]}
        with self.assertRaisesRegex(v.DataRejected, "重複"):
            v._records(doc, "prices")


class RawAndPublishedTests(unittest.TestCase):
    def test_big_echo_missing_sections(self):
        issues = []
        v._bigecho_raw({"sections": []}, {"sections": [{"header": ["a", "b"], "rows": []}]}, "be-1", issues)
        self.assertTrue(any("大量欠落" in issue for issue in issues))

    def test_maneki_pdf_empty_after_previous_success(self):
        issues = []
        v._maneki_raw({"tables": []}, {"tables": [[["30分", 1, 2, 3, 4]]]}, "mn-x", issues)
        self.assertTrue(any("突然消失" in issue for issue in issues))

    def test_maneki_store_hours_lost_in_most_shops_is_a_source_failure(self):
        """営業時間の欄の無い店が半分を超えたら、店に結び付かない異常（修復では元データを前回に戻す）にする。"""
        def check(texts):
            shops = {f"mn-{i}": {"tables": [], "status": "no-pdf", **({} if text is None else {"hours": text})} for i, text in enumerate(texts)}
            issues = []
            v._validate_doc("maneki_prices", {"shops": shops}, {"shops": shops}, issues)
            return issues
        unread = "営業時間の欄の終わりが分からず1行目だけでは決まらないため、公式のページで確かめてください"
        lost = check(["09:00～翌05:00", "24時間営業"] * 20 + ["", unread] * 21)
        self.assertEqual(lost, ["maneki_prices: 営業時間の欄を読めない店が半分を超えています (42/82)"])
        self.assertIsNone(v._issue_key(lost[0], "maneki_prices", {"mn-0": {}}))
        # 半分まで・欄を残した記録が少ない回・欄を残す前の記録は通す
        for texts in (["09:00～翌05:00", ""] * 40, [""] * 49, [None] * 200):
            self.assertEqual(check(texts), [])

    def test_announcement_fields_are_required(self):
        # C7-07: 変換は告知の欄の無い店を「告知なし」とせず読まないので、取得が必ず書く欄の欠けは取得の異常にする（空の値は通す）
        page = {"chars": 10, "paths": 0, "images": 0, "table": True, "image_area": 0.0}
        cases = [
            (v._bigecho_raw, "be-1", {"sections": [], "notice": "", "price_notes": []}, ("notice", "price_notes")),
            (v._maneki_raw, "mn-x", {"tables": [], "extract": 2, "pdfs": 1, "notices": [], "news": [], "pages": [page]},
             ("notices", "news", "pages")),
            (v._megabig_raw, "mb-1", None, ("notices", "links")),
        ]
        megabig = {"sections": [{"header": ["30分", "会員"], "rows": [["月～金", "300"]]}], "notices": [], "links": []}
        for check, key, record, fields in cases:
            record = record or megabig
            issues = []
            check(record, None, key, issues)
            self.assertEqual(issues, [], key)
            for field in fields:
                for broken in ({k: x for k, x in record.items() if k != field}, {**record, field: None}):
                    issues = []
                    check(broken, None, key, issues)
                    self.assertTrue(issues, f"{key} {field}")
        # 状態のある記録（PDF を読んでいない）は欄が無くてよい（閉店の記録は取得が news も書かない）
        issues = []
        v._maneki_raw({"tables": [], "extract": 2, "status": "no-pdf", "pdfs": 0, "news": []}, None, "mn-x", issues)
        v._maneki_raw({"status": "closed", "checked_at": 1, "extract": 2, "tables": []}, None, "mn-x", issues)
        self.assertEqual(issues, [])

    def test_ocr_output_without_table_rejected(self):
        # まねきねこの読み取りは料金表の HTML でなければならない
        issues = []
        v._ocr({"chain": "まねきねこ", "reads": ["Gateway timeout and this is not a price table"], "url": "https://www.karaokemanekineko.jp/x.pdf"},
               None, "mn-1", issues)
        self.assertTrue(any("料金表 HTML" in issue for issue in issues))
        # カラオケ館はタブの画像が告知のことがあるので表を求めない（2026-12-20）。代わりに url がその店の画像の形であることを求める
        issues = []
        v._ocr({"chain": "カラオケ館", "reads": ["Gateway timeout and this is not a price table"], "url": "https://karaokekan.net/x"},
               None, "kan-1", issues)
        self.assertFalse(any("料金表 HTML" in issue for issue in issues))
        self.assertTrue(any("料金の画像ではありません" in issue for issue in issues))

    def test_converted_big_echo_sparse_customer_columns_are_valid(self):
        # Big Echo's converter declares all customer types but intentionally
        # emits only applicable ones; empty rows prevent holiday mispricing.
        table = tariff(customers=["学生会員", "学生", "会員", "シニア", "一般"],
                       rows={"会員": 350, "一般": 450})
        table[0]["plans"][0]["days"].insert(0, {"day": "祝", "prices": {}})
        old_table = tariff(customers=["学生会員", "学生", "会員", "シニア", "一般"],
                           rows={"会員": 300, "一般": 400})
        old_table[0]["plans"][0]["days"].insert(0, {"day": "祝", "prices": {}})
        issues = []
        v._generated({"regular": table, "solo": []},
                     {"regular": old_table, "solo": []}, "be-0141", issues)
        self.assertEqual(issues, [])

    def test_converted_price_unknown_customer_still_rejected(self):
        table = tariff(customers=["会員", "一般"], rows={"他店舗の区分": 300})
        issues = []
        v._generated({"regular": table, "solo": []}, None, "be-0141", issues)
        self.assertTrue(any("定義されていない料金区分" in issue for issue in issues))

    def test_converted_plan_with_only_empty_days_is_rejected(self):
        table = tariff(customers=["会員", "一般"], rows={})
        issues = []
        v._generated({"regular": table, "solo": []}, None, "be-0141", issues)
        self.assertTrue(any("有効な料金がありません" in issue for issue in issues))

    def test_source_price_columns_remain_strict(self):
        issues = []
        v._price_values(tariff(customers=["会員", "一般"], rows={"会員": 300}), "raw", issues)
        self.assertTrue(any("列数" in issue for issue in issues))

    def test_generated_amounts_and_missing_cells(self):
        issues = []
        good = {"regular": tariff(250), "solo": []}
        bad = {"regular": tariff(12500), "solo": []}
        v._generated(bad, good, "be-1", issues)
        self.assertTrue(any("不自然な料金" in issue for issue in issues))

    def test_many_changed_shops_trigger_format_change_alarm(self):
        old = {"shops": {f"be-{i}": {"sections": [], "hours": "9:00"} for i in range(100)}}
        new = {"shops": {f"be-{i}": {"sections": [], "hours": "10:00" if i < 40 else "9:00"}
                          for i in range(100)}}
        issues = []
        v._validate_doc("chain_prices", new, old, issues)
        self.assertTrue(any("35%" in issue for issue in issues))

    def test_unchanged_clock_not_counted_as_change(self):
        old = {"shops": {"be-1": {"sections": [], "checked_at": 10}}}
        new = {"shops": {"be-1": {"sections": [], "checked_at": 20}}}
        issues = []
        _, changes = v._validate_doc("chain_prices", new, old, issues)
        self.assertEqual(changes, 0)

    def test_baseline_lookup_failure_does_not_silently_skip_comparison(self):
        with mock.patch.object(v.subprocess, "run", return_value=mock.Mock(returncode=1, stdout=b"")):
            with self.assertRaises(v.DataRejected):
                v._old_bytes("unknown-ref", "chains.json")


if __name__ == "__main__":
    unittest.main()
