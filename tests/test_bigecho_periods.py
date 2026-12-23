"""ビッグエコーの前回との比べ（scripts/bigecho_periods.py と、それを使う validate_data.py の検査）。通信はしない。

公式は終わった期間の日付つきの表を落とす。正しい取得を「大量欠落」で外さないことと、壊れた取得を今までどおり外すことを、
検査の入口（_validate_doc）から確かめる。見本は公式の店ページの記録（2026-11〜12）。
実行: python -m unittest discover -s tests -p "test_bigecho_periods.py"
"""
from __future__ import annotations

import copy
import json
import random
import shutil
import subprocess
import sys
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import bigecho_periods as periods  # noqa: E402
import update_chain_prices as chain  # noqa: E402
import validate_data as v  # noqa: E402

SAMPLES = json.loads((ROOT / "tests" / "fixtures" / "bigecho_tables_2026.json").read_text(encoding="utf-8"))
HELD, REGULAR, CHANGES = SAMPLES["held"], SAMPLES["regular"], SAMPLES["real_changes"]
RENEWED = SAMPLES["renewed"]  # before: 2026-12-23 の記録（be-1137 は隔離した記録）、regular: 2026-11-05 の通常の表
NODE = shutil.which("node")
LOST = "ビッグエコーの料金表が大量欠落"


def clock(when: str) -> int:
    return int(datetime.fromisoformat(when + "+09:00").timestamp())


def check(record: dict, old: dict, *, quarantined=False) -> list[str]:
    """検査の入口。quarantined なら、old は隔離した記録（元データには無い）"""
    issues, key = [], "be-9001"
    with mock.patch.object(v, "QUARANTINE", {"chain_prices": {key: old}} if quarantined else {}), \
            mock.patch.object(v, "CURRENT_SHOPS", None):
        v._validate_doc("chain_prices", {"updated_at": 1, "shops": {key: record}},
                        {"updated_at": 1, "shops": {} if quarantined else {key: old}}, issues, allow_empty_old=True)
    return issues


def table(time="昼30分料金", *, heading="", title="", header=("", "全日"), note="") -> dict:
    return {"heading": heading, "time": time, "title": title, "note": note, "header": list(header), "rows": [["会員", "300円"]]}


def page(sections, when="2026-12-20T09:00", **extra) -> dict:
    return {"sections": sections, "hours": "10:00～翌5:00", "notice": "", "price_notes": [], "checked_at": clock(when), **extra}


def last(section: dict, when="2026-12-20T09:00", **extra) -> date | None:
    return periods.Table(section, page([section], when, **extra)).last


def fetch(record: dict, when: str) -> dict:
    """when に取った、正しい取得: 終わった表だけを公式が落とした記録"""
    fresh = copy.deepcopy(record)
    fresh["checked_at"] = clock(when)
    day = datetime.fromisoformat(when).date()
    fresh["sections"] = [section for section in fresh["sections"]
                         if (end := periods.Table(section, record).last) is None or end >= day]
    return fresh


class RealChanges(unittest.TestCase):
    def test_pages_that_only_lost_ended_tables_pass(self):
        # 履歴にある実際の変化（どちらの版も検査を通って配っていた）。隔離していた店なら、前の検査は「大量欠落」で外し続けた
        for key, change in CHANGES.items():
            before, after = change["before"], change["after"]
            with self.subTest(key):
                self.assertLess(len(after["sections"]), len(before["sections"]) * 0.6)
                self.assertEqual(check(after, before), [])
                self.assertEqual(check(after, before, quarantined=True), [])

    def test_clock_moved_past_the_new_year(self):
        for key, record in HELD.items():
            for when in ("2026-12-26T09:00", "2026-12-29T09:00", "2027-01-04T09:00", "2027-01-06T09:00", "2027-01-12T09:00"):
                with self.subTest(key, when=when):
                    self.assertEqual(check(fetch(record, when), record), [])

    def test_quarantined_shops_return_with_the_regular_tables(self):
        # 期間が明けて通常の表（2026-11-05 の記録）に戻った取得で、隔離から戻れる
        for key, record in HELD.items():
            with self.subTest(key):
                self.assertEqual(check({**REGULAR[key], "notice": "", "price_notes": [], "checked_at": clock("2027-01-12T09:00")}, record, quarantined=True), [])

    def test_a_table_is_in_force_until_the_end_of_its_last_day(self):
        record = page([table(f"【12/14~12/20】{i}") for i in range(4)] + [table(f"【12/21~12/25】{i}") for i in range(4)], "2026-12-15T09:00")
        dropped = record["sections"][4:]
        self.assertTrue(any(LOST in issue for issue in check(page(dropped[:2], "2026-12-20T23:00"), record)))
        self.assertEqual(check(page(dropped, "2026-12-21T00:10"), {**record, "sections": record["sections"][:4] * 2 + dropped}), [])


class Broken(unittest.TestCase):
    def assertLost(self, record, old):
        for quarantined in (False, True):
            issues = check(record, old, quarantined=quarantined)
            self.assertTrue(any(LOST in issue for issue in issues), issues)

    def test_half_or_nothing_of_the_tables_still_in_force(self):
        for key, record in HELD.items():
            for when in ("2026-12-18T09:00", "2026-12-24T09:00", "2027-01-06T09:00"):
                right = fetch(record, when)
                if len(right["sections"]) < 4:
                    continue
                half = right["sections"][:len(right["sections"]) // 2]
                with self.subTest(key, when=when):
                    self.assertLost({**right, "sections": half}, record)
                    self.assertLost({**right, "sections": [], "notice": ""}, record)
                    # 終わった表は残っていて、終わっていない表だけが欠けた
                    ended = [section for section in record["sections"] if section not in right["sections"]]
                    self.assertLost({**right, "sections": ended + half}, record)

    def test_only_one_kind_of_table_is_gone(self):
        plain = [table(f"{name}30分料金") for name in ("朝", "昼", "夕方", "夜")]
        dated = [table(f"【12/21~1/3】{name}") for name in ("朝", "昼", "夕方", "夜", "深夜", "パック", "学生", "早朝")]
        old = page(plain + dated)
        self.assertLost(page(dated, "2026-12-23T09:00"), old)
        self.assertLost(page(plain + dated[:4], "2026-12-23T09:00"), old)
        self.assertLost(page(dated, "2027-01-06T09:00"), old)  # 期間が明けたのに、終わった表だけのページ
        self.assertEqual(check(page(plain, "2027-01-06T09:00"), old), [])

    def test_a_notice_does_not_explain_a_page_read_in_part(self):
        # お知らせにだけ告知があり、一部の表だけが無い取得は、ページの一部しか読めていない取得と見分けられない
        old = page([table(f"{i}") for i in range(8)])
        notice = "12月1日～1月7日 上記期間は年末年始料金での営業となります。"
        self.assertLost(page(old["sections"][:3], notice=notice), old)
        self.assertEqual(check(page([], notice=notice), old), [])
        self.assertEqual(check(page(old["sections"][:3], price_notes=["※12/1～1/5は特別料金となります。"]), old), [])

    def test_no_table_without_a_reason(self):
        old = page([table(f"{i}") for i in range(8)])
        self.assertLost(page([]), old)
        self.assertLost(page([], notice="最新機種 LIVE DAM WAO! 導入♪"), old)
        self.assertLost(page([]), page([table()]))

    def test_renewed_page_read_in_half(self):
        # 前回の表が全部終わっていて、次の期間の表が半分しか無い（1 日あたり 8 → 4）
        old = page([table(f"【{span}】{i}") for span in ("12/7~12/13", "12/14~12/20") for i in range(8)], "2026-12-10T09:00")
        fresh = [table(f"【12/21~1/3】{i}") for i in range(8)]
        self.assertEqual(check(page(fresh, "2026-12-21T09:00"), old), [])
        self.assertLost(page(fresh[:4], "2026-12-21T09:00"), old)

    def test_real_pages_back_to_the_regular_tables_read_in_part(self):
        # 日ごとに表の数が違う店（be-0710 は 1/1〜1/3 の表が 1 つだけ）。いちばん少ない日を相手にすると 1 表だけの取得が通った
        for key, broken in (("be-0710", (1, 3, 4)), ("be-0720", (1,)), ("be-1137", (1, 4, 5))):
            before, regular = RENEWED[key]["before"], RENEWED[key]["regular"]
            for when in ("2027-01-06T09:00", "2027-01-12T09:00"):
                right = page(regular, when)
                with self.subTest(key, when=when):
                    self.assertEqual(check(right, before), [])
                    self.assertEqual(check(right, before, quarantined=True), [])
                    for count in broken:
                        self.assertLost({**right, "sections": regular[:count]}, before)

    def test_until_note_does_not_reach_before_the_period(self):
        # 見出しの期間と「1月3日まで」の注記が両方ある店（be-0951・be-1022 の形）。始まりの前の日まで数えると、1 日 8 表が 16 表になり、
        # 次の 1 期間の表に替わった正しい取得が外れる
        def period(name, until, count=8):
            return [table(f"{n}時", heading=f"【{name}】", note=f"※上記料金は【{until}までの料金】") for n in range(count)]
        before = page(period("12/7～12/13", "12月13日") + period("12/14～12/20", "12月20日"), "2026-12-12T09:00")
        self.assertEqual(check(page(period("12/21～12/25", "12月25日"), "2026-12-21T09:00"), before), [])
        self.assertLost(page(period("12/21～12/25", "12月25日", 4), "2026-12-21T09:00"), before)

    def test_only_the_dates_in_the_notes_are_new(self):
        # 期間を注記だけに書く店。公式は見出しを変えずに注記の日付だけを書き替える（履歴の 2026-12-12 の版に 5 店）
        for key, span, when, broken in (("be-1118", "12/26～1/3", "2026-12-26T09:00", (1, 4)),
                                        ("be-0669", "1/3～1/11の料金となります。", "2027-01-06T09:00", (1, 2))):
            # be-1118 は料金欄の見出しに催しの文があり、検査が比べない店なので、見出しの無い形にして確かめる
            before = {**RENEWED[key]["before"], "price_notes": []}
            fresh = copy.deepcopy(before["sections"])
            for section in fresh:
                if key == "be-1118":
                    section["note"] = section["note"].replace("12/12～12/22", span).replace("11/27～12/25", span)
                else:
                    section["note"] = span
            with self.subTest(key):
                self.assertEqual(check(page(fresh, when), before), [])
                for count in broken:
                    self.assertLost(page(fresh[:count], when), before)

    def test_no_table_even_after_every_period_ended(self):
        # 表が全部終わっていても、理由の無い「表なし」は外す（通すと、比べる記録が空になって次の壊れた取得が通る）
        for key in ("be-0710", "be-0720", "be-1137"):
            before = RENEWED[key]["before"]
            for when in ("2026-12-26T09:00", "2027-01-06T09:00", "2027-01-12T09:00"):
                with self.subTest(key, when=when):
                    self.assertLost(page([], when), before)
                    self.assertEqual(check(page([], when, notice="12月1日～1月11日は年末年始料金となります。"), before), [])

    def test_ended_tables_left_on_the_page(self):
        # 公式がまだ替えていないページ。終わった表がそろっていれば通し、その一部だけなら外す
        old = page([table(f"【{span}】{i}") for span in ("12/7~12/13", "12/14~12/20") for i in range(8)], "2026-12-10T09:00")
        for sections in (old["sections"], old["sections"][8:]):
            self.assertEqual(check(page(sections, "2026-12-21T09:00"), old), [])
        self.assertLost(page(old["sections"][:1], "2026-12-21T09:00"), old)
        self.assertLost(page(old["sections"][8:12], "2026-12-21T09:00"), old)

    def test_tables_that_only_say_until(self):
        old = page([table(f"{i}(12/20まで)") for i in range(8)], "2026-12-10T09:00")
        fresh = [table(f"【12/21~1/3】{i}") for i in range(8)]
        self.assertEqual(check(page(fresh, "2026-12-21T09:00"), old), [])
        self.assertLost(page(fresh[:3], "2026-12-21T09:00"), old)

    def test_a_missing_day_ahead(self):
        # 今日の表はそろっているが、まだ終わっていない先の期間の表が消えた
        old = page([table(f"【{span}】{i}") for span in ("12/7~12/13", "12/14~12/20", "12/21~1/3") for i in range(6)], "2026-12-10T09:00")
        self.assertLost(page(old["sections"][6:12], "2026-12-15T09:00"), old)

    def test_unknown_time_compares_all_tables(self):
        old = page([table(f"【12/7~12/13】{i}") for i in range(5)] + [table(f"{i}") for i in range(3)], "2026-12-10T09:00")
        record = page(old["sections"][5:], "2026-12-20T09:00")
        self.assertEqual(check(record, old), [])
        for broken in (None, 0, "1797000000", True):
            self.assertLost({**record, "checked_at": broken}, old)


class Dates(unittest.TestCase):
    def test_which_text_ends_a_table(self):
        end = date(2026, 12, 25)
        for section in (table("【12/14~12/25】昼【30分料金】"), table(heading="フリータイム・3時間パック(12/14~12/25)"),
                        table(title="12/14~12/25"), table(header=("", "12/14(月)~12/18(金)", "12/19(土)~12/25(金)")),
                        table(note="※12/14~12/25は上記料金となります。※18歳未満は22時まで"),
                        table(note="※学割は会員料金です。※上記料金は【2026年12月25日までの料金】となります。"),
                        table("昼(12/25まで)"), table("【12/14~12/20】", header=("", "12/18(金)~12/25(金)")),
                        table("【12/14~12/25】", header=("", "3時間パック", "フリータイム"))):
            with self.subTest(section=section):
                self.assertEqual(last(section), end)

    def test_text_that_never_ends_a_table(self):
        for section in (table(), table("【12//14~12/25】昼"), table("【12/14~】昼"), table("12/14から"), table("12/25以降"),
                        table("【本日~12/25】"), table("30分料金※12/14~12/25は特別料金となります。"),
                        table(header=("", "月~金(12/14~12/25除く)")), table(header=("", "土・日・祝日(12/14~12/25含む)")),
                        table(header=("", "月~金", "12/14~12/25")), table("【12/14~12/20】", header=("", "12/14(月)~12/8(金)")),
                        table("12/14(火)~12/25(金)"), table("【12/14~12/20】", note="上記料金は12//25までの料金"),
                        table(note="※12/14~12/25は年末特別料金となります。"), table(note="※12/25以降の料金は店舗までお問い合わせください")):
            with self.subTest(section=section):
                self.assertIsNone(last(section))
        self.assertIsNone(periods.Table(table("【12/14~12/25】"), {"sections": []}).last)
        self.assertIsNone(periods.Table("壊れた表", page([])).last)

    def test_year_comes_from_the_day_the_table_was_first_seen(self):
        section = table("【12/26~1/3】昼")
        self.assertEqual(last(section), date(2027, 1, 3))
        self.assertIsNone(last(section, "2027-04-01T09:00"))  # 取った日から離れすぎていて決められない
        self.assertEqual(last(section, "2027-04-01T09:00", dated_since={periods.section_key(section): clock("2026-12-20T09:00")}), date(2027, 1, 3))
        self.assertEqual(last(section, "2027-04-01T09:00", content_at=clock("2026-12-20T09:00")), date(2027, 1, 3))
        self.assertIsNone(last(section, "2027-04-01T09:00", content_at=clock("2027-04-02T09:00")))


@unittest.skipUnless(NODE, "node が無い")
class SameAsConversion(unittest.TestCase):
    """日付の読み方・年の決め方が、変換（scripts/v3/bigecho.mjs）と同じ答えになる"""

    CODE = """
import { readFileSync } from 'node:fs';
import * as B from './scripts/v3/bigecho.mjs';
import { nationalHolidays } from './scripts/v3/common.mjs';
const { texts, shops } = JSON.parse(readFileSync(0, 'utf8'));
const DAY = 86400000;
const iso = (n) => new Date(n * DAY).toISOString().slice(0, 10);
const num = (text) => Date.parse(`${text}T00:00:00Z`) / DAY;
const read = texts.map(([text, ref]) => {
  const got = B.dateLists(text);
  const days = B.datesOfLists(got.lists, num(ref));
  return [got.lists.length, got.rest, got.until, got.broken, days && [...days].sort((a, b) => a - b).map(iso)];
});
const base = shops.map(([shop, ref]) => shop.sections.map((section) => [B.datedSectionKey(section), iso(B.datedSectionBase(shop, section, B.datedBaseDay(shop, num(ref))))]));
const holidays = Object.fromEntries(Array.from({ length: 30 }, (_, i) => 2022 + i).map((year) => [year, [...nationalHolidays(year)].sort()]));
console.log(JSON.stringify({ read, base, holidays }));
"""

    @classmethod
    def setUpClass(cls):
        records = [*HELD.values(), *REGULAR.values(), *(record for change in CHANGES.values() for record in change.values())]
        cls.shops = [(record, str(periods.fetched(record))) for record in records if periods.fetched(record)]
        texts = {}
        for record, ref in cls.shops:
            for section in record["sections"]:
                for text in (section["heading"], section["time"], section["title"], section["note"], *section["header"]):
                    if any(mark.isdigit() for mark in text):
                        texts[text, ref] = None
        for text in SAMPLES["texts"]:  # 2026-12-23 の全店の、日付のある文（数字を除いた形ごとに 1 つ）
            for ref in ("2026-12-01", "2026-12-23", "2027-02-20"):
                texts[text, ref] = None
        rng = random.Random(20261224)
        parts = ["12/28", "12/31", "1/1", "1月3日", "12月30日(水)", "31", "3日", "2026/12/30", "2027年1月1日(祝)", "1/11(月・祝)", "2/29", "13/1", "~", "〜",
                 "～", "-", "・", "、", ",", " ", "から", "まで", "迄", "(土)", "（金）", "18:00", "は", "【", "】", "以降", "5", "/", "２／３"]
        for _ in range(4000):
            texts["".join(rng.choices(parts, k=rng.randint(1, 8))), str(date(2026, 11, 20) + timedelta(days=rng.randint(0, 70)))] = None
        cls.texts = list(texts)
        done = subprocess.run([NODE, "--input-type=module", "-e", cls.CODE], cwd=ROOT, capture_output=True, encoding="utf-8",
                              input=json.dumps({"texts": cls.texts, "shops": cls.shops}))
        if done.returncode:
            raise AssertionError(done.stderr[-2000:])
        cls.answer = json.loads(done.stdout)

    def test_dates(self):
        read_some = 0
        for (text, ref), expected in zip(self.texts, self.answer["read"]):
            got = periods.date_lists(text)
            days = periods.dates_of(got["lists"], date.fromisoformat(ref))
            read_some += bool(days)
            self.assertEqual([len(got["lists"]), got["rest"], got["until"], got["broken"], None if days is None else [str(day) for day in sorted(days)]],
                             expected, (text, ref))
        self.assertGreater(read_some, 500)

    def test_year_base_and_key(self):
        for (record, _), expected in zip(self.shops, self.answer["base"]):
            self.assertEqual([[periods.section_key(section), str(periods.base_day(record, section))] for section in record["sections"]], expected)
            self.assertEqual([periods.section_key(section) for section in record["sections"]], [chain.section_key(section) for section in record["sections"]])

    def test_holidays(self):
        for year, expected in self.answer["holidays"].items():
            self.assertEqual([str(day) for day in sorted(periods.holidays(int(year)))], expected)


if __name__ == "__main__":
    unittest.main()
