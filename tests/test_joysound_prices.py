"""JOYSOUND の料金の取得: 問い合わせのみ・期間告知・読めないページを料金なしにし、通信の失敗だけ前回を残す。

実行: python -m unittest discover -s tests -p "test_*.py"
読むのは tests/fixtures の公式ページの抜粋だけ（source/ のデータは読まない）。
"""
import json
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import crawl_plan  # noqa: E402
import net  # noqa: E402
import seen  # noqa: E402
import update_joysound_prices as u  # noqa: E402
import validate_data as v  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"
JST = timezone(timedelta(hours=9))
CONTACT = (FIXTURES / "joysound_contact.html").read_text(encoding="utf-8")
KANAYAMA = (FIXTURES / "joysound_kanayama.html").read_text(encoding="utf-8")
# 2026-12-02 に取った公式のページ（全文。形を確かめるために 3 ページだけ取った）
REAL = FIXTURES / "v3" / "joysound"
AKITSU_1202 = (REAL / "akitsu_contact_20261202.html").read_text(encoding="utf-8")
AOBADAI_1202 = (REAL / "aobadai_season_20261202.html").read_text(encoding="utf-8")
SHINAGAWA_1202 = (REAL / "shinagawakonanguchi_season_20261202.html").read_text(encoding="utf-8")
HEDGE_1202 = "※年末年始、ゴールデンウィーク、春休み、夏休みなど時期によって料金が異なる場合がございます。"
SEASON_TAG = 'data-from="2026-11-21T06:00:00+09:00" data-until="2027-01-12T06:00:00+09:00"'


def at(text: str) -> int:
    return int(datetime.fromisoformat(text).replace(tzinfo=JST).timestamp())


def page(name: str) -> str:
    return f"https://shop.joysound.com/shop/joysound-{name}/"


def without_season(html: str) -> str:
    """.jt-season の告知を消した金山店（表だけのページ）"""
    start = html.index('<div class="jt-season')
    end = html.index("</div>", start) + len("</div>")
    while html.count("<div", start, end) > html.count("</div>", start, end):
        end = html.index("</div>", end) + len("</div>")
    return html[:start] + html[end:]


def with_note(html: str, note: str) -> str:
    """昼の料金欄の ※ 注記に 1 行足す"""
    return html.replace('<div class="notes">', f'<div class="notes"><p>{note}</p>', 1)


class ParsePageTests(unittest.TestCase):
    def test_contact_only_page_has_no_prices(self):
        record = u.parse_page(CONTACT, page("akitsu"), at("2026-11-26T12:00"))
        self.assertEqual(record["status"], "contact")
        self.assertEqual(record["sections"], [])
        self.assertEqual(record["scope"], u.SCOPE)

    def test_contact_with_other_wording_is_unreadable(self):
        changed = CONTACT.replace("料金は店舗にお問い合わせください", "料金は店舗でご確認ください")
        with self.assertRaises(ValueError):
            u.parse_page(changed, page("akitsu"), at("2026-11-26T12:00"))

    def test_season_notice_hides_the_table_during_the_season(self):
        record = u.parse_page(KANAYAMA, page("kanayama"), at("2026-11-26T12:00"))
        self.assertEqual(record["status"], "season")
        self.assertEqual(record["sections"], [])
        self.assertEqual(record["season_until"], at("2027-01-12T06:00"))

    def test_upcoming_notice_keeps_the_table_and_the_notice(self):
        # 告知の始まり（data-from）より前の日に取った表は、告知の前の通常の表。表を残し、告知は notices に残す。
        # アプリは先の日付をいくらでも選べるが、v2 は告知が終わるまで店を出さず（convertJoysoundShop。tests/v3_others.test.mjs）、
        # v3 は告知の期間を "?" にする。告知が始まった日からは、表を残さない（season）
        for day in ("2026-11-01T12:00", "2026-10-01T12:00", "2026-11-20T23:59"):
            record = u.parse_page(KANAYAMA, page("kanayama"), at(day))
            self.assertEqual(record["status"], "priced", day)
            self.assertEqual(len(record["sections"]), 4, day)
            self.assertEqual([(n["from"], n["until"]) for n in record["notices"]],
                             [(at("2026-11-21T06:00"), at("2027-01-12T06:00"))], day)
            self.assertNotIn("season_until", record, day)
        # 始まりの日は、朝 6 時より前でも期間の中（日の単位で比べる。v3 も表を取った日で比べる）
        for day in ("2026-11-21T03:00", "2026-11-21T07:00", "2026-12-02T12:00"):
            record = u.parse_page(KANAYAMA, page("kanayama"), at(day))
            self.assertEqual(record["status"], "season", day)
            self.assertEqual(record["sections"], [], day)
        # 3/25 に載った GW（4/25〜5/7）の告知: 3/25 の表は残し、4/25 からは残さない。5/8 からは告知のない表
        golden = KANAYAMA.replace(SEASON_TAG, 'data-from="2027-04-25T06:00:00+09:00" data-until="2027-05-07T06:00:00+09:00"')
        record = u.parse_page(golden, page("kanayama"), at("2027-03-25T04:10"))
        self.assertEqual(record["status"], "priced")
        self.assertEqual([(n["from"], n["until"]) for n in record["notices"]], [(at("2027-04-25T06:00"), at("2027-05-07T06:00"))])
        self.assertEqual(u.parse_page(golden, page("kanayama"), at("2027-04-25T12:00"))["status"], "season")
        after = u.parse_page(golden, page("kanayama"), at("2027-05-08T12:00"))
        self.assertEqual((after["status"], after["notices"]), ("priced", []))

    def test_table_comes_back_after_the_season(self):
        # 終わりの日（1/12 の朝 6 時まで）は今日の範囲に入るので、まだ出さない
        self.assertEqual(u.parse_page(KANAYAMA, page("kanayama"), at("2027-01-12T07:00"))["status"], "season")
        record = u.parse_page(KANAYAMA, page("kanayama"), at("2027-01-13T07:00"))
        self.assertEqual(record["status"], "priced")
        self.assertEqual(len(record["sections"]), 4)
        self.assertEqual(record["notices"], [])
        self.assertIn("※全プランワンドリンクオーダー制となります。(ドリンクバー付きプランは除く)", record["notes"]["昼"])

    def test_unreadable_end_of_notice_hides_the_table(self):
        html = KANAYAMA.replace(SEASON_TAG, 'data-from="2026-11-21T06:00:00+09:00" data-until="未定"')
        record = u.parse_page(html, page("kanayama"), at("2027-06-01T12:00"))
        self.assertEqual(record["status"], "season")
        self.assertIsNone(record["season_until"])

    def test_season_words_in_the_notes_hide_the_table(self):
        html = with_note(without_season(KANAYAMA), "※12/29〜1/3は年末年始特別料金となります。")
        self.assertEqual(u.parse_page(without_season(KANAYAMA), page("kanayama"), at("2026-12-10T12:00"))["status"], "priced")
        record = u.parse_page(html, page("kanayama"), at("2026-12-29T12:00"))
        self.assertEqual(record["status"], "season")
        self.assertEqual(record["season_until"], at("2027-01-04T06:00"))
        # 期間より前に取った表は残し、告知を notices に残す（v2 は終わるまで出さない。v3 は期間を "?" にする）
        for day in ("2026-12-10T12:00", "2026-11-01T12:00"):
            early = u.parse_page(html, page("kanayama"), at(day))
            self.assertEqual(early["status"], "priced", day)
            self.assertEqual([(n["from"], n["until"]) for n in early["notices"]], [(at("2026-12-29T00:00"), at("2027-01-04T06:00"))])

    def test_period_across_the_new_year_gets_the_right_years(self):
        html = with_note(without_season(KANAYAMA), "※年末年始(12月27日(日)〜1月5日(火))は特別料金です。")
        record = u.parse_page(html, page("kanayama"), at("2027-01-03T12:00"))
        self.assertEqual(record["status"], "season")
        self.assertEqual((record["notices"][0]["from"], record["notices"][0]["until"]),
                         (at("2026-12-27T00:00"), at("2027-01-06T06:00")))
        # 期間が過ぎたら、終わった告知として表を出す（年のない期間は、今日に最も近い回に置く）
        later = u.parse_page(html, page("kanayama"), at("2027-02-01T12:00"))
        self.assertEqual(later["status"], "priced")
        self.assertEqual(later["notices"], [])
        # 載ったままなら、次の年末のほうが近くなった時点で、次の年末の告知として残す（まだ始まっていないので表も残す）
        again = u.parse_page(html, page("kanayama"), at("2027-08-01T12:00"))
        self.assertEqual(again["status"], "priced")
        self.assertEqual(again["notices"][0]["from"], at("2027-12-27T00:00"))

    def test_notice_with_only_a_start_date_stays_after_it_starts(self):
        # 「12月27日より」を始まった翌日に来年の 12/27 と読むと、特別料金の期間中に通常の表の金額が出てしまう
        for note in ("※12月27日より年末年始特別料金となります。", "※12/27から年末年始特別料金となります。",
                     "※12/27(日)〜年末年始特別料金となります。"):
            html = with_note(without_season(KANAYAMA), note)
            # 始まる前に取った表は残す（告知は終わりの無い期間として notices に残る）
            early = u.parse_page(html, page("kanayama"), at("2026-12-10T12:00"))
            self.assertEqual(early["status"], "priced", note)
            self.assertEqual([(n["from"], n["until"]) for n in early["notices"]], [(at("2026-12-27T00:00"), None)], note)
            for day in ("2026-12-27T12:00", "2026-12-28T12:00", "2027-01-03T12:00", "2027-01-10T12:00"):
                record = u.parse_page(html, page("kanayama"), at(day))
                self.assertEqual(record["status"], "season", (note, day))
                # 終わりが分からないので、期間明けを待って取り直すことはしない（3 日に 1 回の巡回で確かめる）
                self.assertIsNone(record["season_until"], (note, day))
                self.assertEqual(record["notices"][0]["from"], at("2026-12-27T00:00"), (note, day))

    def test_notice_with_only_an_end_date_ends_on_that_date(self):
        html = with_note(without_season(KANAYAMA), "※年末年始特別料金は1月5日まで実施しております。")
        record = u.parse_page(html, page("kanayama"), at("2027-01-03T12:00"))
        self.assertEqual(record["status"], "season")
        self.assertEqual(record["season_until"], at("2027-01-06T06:00"))
        # 過ぎた後に注記が残っていても、来年の 1/5 まで続く告知とは読まない
        for day in ("2027-01-10T12:00", "2027-06-01T12:00"):
            self.assertEqual(u.parse_page(html, page("kanayama"), at(day))["status"], "priced", day)

    def test_season_words_without_dates_hide_the_table(self):
        html = with_note(without_season(KANAYAMA), "※年末年始は特別料金となります。")
        record = u.parse_page(html, page("kanayama"), at("2027-06-01T12:00"))
        self.assertEqual(record["status"], "season")
        self.assertIsNone(record["season_until"])

    def test_dated_sentence_without_season_words_is_a_notice(self):
        # 2026-12-02 の品川港南口店: 「※12月25日（金）～1月3日（日）までは週末料金でのご案内となります」には SEASON_WORDS の
        # 語が無い。.jt-season の告知と日付のない注意書きが無くても、この文だけで 12/25〜1/3 の平日を通常の表にしない
        html = without_season(SHINAGAWA_1202).replace(HEDGE_1202, "")
        self.assertNotIn("jt-season jt-season--js", html)
        self.assertNotIn("異なる場合がございます", html)
        self.assertIn("12月25日（金）～1月3日（日）までは週末料金でのご案内となります", html)
        record = u.parse_page(html, page("shinagawakonanguchi"), at("2026-12-02T12:00"))
        self.assertEqual(record["status"], "priced")  # 始まる前に取った表
        self.assertEqual([(n["from"], n["until"]) for n in record["notices"]], [(at("2026-12-25T00:00"), at("2027-01-04T06:00"))])
        self.assertIn("週末料金", record["notices"][0]["text"])
        during = u.parse_page(html, page("shinagawakonanguchi"), at("2026-12-26T12:00"))
        self.assertEqual((during["status"], during["sections"], during["season_until"]), ("season", [], at("2027-01-04T06:00")))
        # 日付の無い文、時刻や金額だけの文は告知にしない
        self.assertEqual(u.text_notices("※料金・時間は予告なく変更となる場合がございます。※30分 11:00〜18:00 1,210円", date(2026, 12, 2)), [])

    def test_times_and_fractions_are_not_dates(self):
        # BE-05: 料金欄の「19:00/30分」の 00/30 を日付として読まない（期間不明の告知で店がずっと隠れていた）
        today = date(2026, 12, 2)
        self.assertEqual(u.text_notices("※30分 19:00/30分 1,210円", today), [])
        self.assertEqual(u.text_notices("※30分料金 20:00/60分", today), [])
        self.assertEqual(u.text_notices("※1,210円/30分", today), [])
        # 「1/2時間無料」は、2 分の 1 時間か 1/2 の告知か字面で分けられないので、告知として読む（安全側。その日を隠す）
        [notice] = u.text_notices("※1/2時間無料", today)
        self.assertEqual(notice["from"], at("2027-01-02T00:00"))
        # 日付の後に空白と時刻が続く文は、空白を消しても 12/31 と読まない（12/3 の告知）
        [notice] = u.text_notices("※12/3 18:00から特別料金", today)
        self.assertEqual(notice["from"], at("2026-12-03T00:00"))
        [notice] = u.text_notices("※12/1~12/3 18:00まで特別料金", today)
        self.assertEqual((notice["from"], notice["until"]), (at("2026-12-01T00:00"), at("2026-12-04T06:00")))
        # 今までどおり読む形
        [notice] = u.text_notices("※12月25日(金)～1月3日(日)までは週末料金でのご案内となります", today)
        self.assertEqual((notice["from"], notice["until"]), (at("2026-12-25T00:00"), at("2027-01-04T06:00")))
        [notice] = u.text_notices("※2026/12/1~2027/1/3は特別料金", today)
        self.assertEqual((notice["from"], notice["until"]), (at("2026-12-01T00:00"), at("2027-01-04T06:00")))

    def test_date_followed_by_colon_or_hours_is_a_notice(self):
        # FIXCONV-03: 日付のすぐ後の「:」「時間」を外すと、年末年始の休業・短縮営業の告知を落として、その日に通常の料金を出していた
        today = date(2026, 12, 4)
        cases = {
            "※1/1:休業": ("2027-01-01T00:00", "2027-01-02T06:00"),
            "※12/31:18時閉店": ("2026-12-31T00:00", "2027-01-01T06:00"),
            "※12/31:18:00閉店": ("2026-12-31T00:00", "2027-01-01T06:00"),
            "※12/31時間短縮営業": ("2026-12-31T00:00", "2027-01-01T06:00"),
            "※2026/12/31:休業": ("2026-12-31T00:00", "2027-01-01T06:00"),
            "※12/31(木)18時閉店": ("2026-12-31T00:00", "2027-01-01T06:00"),
        }
        for text, (start, end) in cases.items():
            notices = u.text_notices(text, today)
            self.assertEqual(len(notices), 1, text)
            self.assertEqual((notices[0]["from"], notices[0]["until"]), (at(start), at(end)), text)
        # 範囲の終わりの後の「:」も同じ
        [notice] = u.text_notices("※12/30~1/3:短縮営業", today)
        self.assertEqual((notice["from"], notice["until"]), (at("2026-12-30T00:00"), at("2027-01-04T06:00")))

    def test_real_pages_of_2026_12_02(self):
        # 2026-12-02 に取った全文のページ。秋津店は昼・夜とも問い合わせ（年末年始の告知もある）、青葉台店は表と年末年始の告知、
        # 品川港南口店は表と年末年始の告知（「別表よりご確認ください」）と日付のない注意書き
        now = at("2026-12-02T10:30")
        akitsu = u.parse_page(AKITSU_1202, page("akitsu"), now)
        self.assertEqual((akitsu["status"], akitsu["sections"]), ("contact", []))
        aobadai = u.parse_page(AOBADAI_1202, page("aobadai"), now)
        self.assertEqual((aobadai["status"], aobadai["sections"]), ("season", []))
        self.assertEqual([(n["from"], n["until"]) for n in aobadai["notices"]], [(at("2026-11-21T06:00"), at("2027-01-12T06:00"))])
        shinagawa = u.parse_page(SHINAGAWA_1202, page("shinagawakonanguchi"), now)
        self.assertEqual((shinagawa["status"], shinagawa["sections"]), ("season", []))
        spans = {(n["from"], n["until"]) for n in shinagawa["notices"]}
        self.assertIn((at("2026-11-21T06:00"), at("2027-01-12T06:00")), spans)
        self.assertIn((at("2026-12-25T00:00"), at("2027-01-04T06:00")), spans)
        # 告知を消すと、どちらの店も表を読める（表の形は 2026-11 の見本と同じ）
        for html, name in [(without_season(AOBADAI_1202), "aobadai"), (without_season(SHINAGAWA_1202).replace(HEDGE_1202, ""), "shinagawakonanguchi")]:
            record = u.parse_page(html, page(name), now)
            self.assertEqual(record["status"], "priced", name)
            self.assertTrue(record["sections"], name)

    def test_price_block_without_table_or_contact_is_unreadable(self):
        start = KANAYAMA.index('<div aria-label="平日の料金"')
        broken = KANAYAMA[:start].replace('class="jt"', 'class="x"') + KANAYAMA[start:].replace('class="jt"', 'class="x"')
        with self.assertRaises(ValueError):
            u.parse_page(broken, page("kanayama"), at("2027-06-01T12:00"))

    def test_page_of_another_shop_is_unreadable_and_block_page_is_a_fetch_failure(self):
        with self.assertRaises(ValueError):
            u.parse_page(KANAYAMA, page("aobadai"), at("2027-06-01T12:00"))
        with self.assertRaises(u.FetchFailed):
            u.parse_page("<html><body>Access Denied</body></html>", page("kanayama"), at("2027-06-01T12:00"))


class Response:
    def __init__(self, text="", status=200, url=None):
        self.text, self.status_code, self.url, self.encoding = text, status, url, None


class FakeFetcher:
    def __init__(self, replies):
        self.replies = replies
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append(url)
        reply = self.replies[url]
        if isinstance(reply, BaseException):
            raise reply
        return reply


def priced(name, checked_at=1):
    return {"page": page(name), "scope": u.SCOPE, "status": "priced", "checked_at": checked_at, "notices": [],
            "notes": {"昼": [], "夜": []}, "opening_hours": "",
            "sections": [{"period": "昼", "day": "平日",
                          "rows": [{"label": "30分 11:00〜18:00", "prices": {"会員": 200}, "drinks": {"会員": ""}}]}]}


class UpdateTests(unittest.TestCase):
    NAMES = ["akitsu", "kanayama", "timeout", "legacy", "broken", "gone", "redirect"]

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        (root / "chains.json").write_text(json.dumps({"shops": [
            {"id": f"js-joysound-{name}", "chain": "JOYSOUND", "url": page(name)} for name in self.NAMES
        ]}), encoding="utf-8")
        for target, attribute, value in [
            (u, "ROOT", root), (u, "DATA_FILE", root / "source" / "joysound_prices.json"), (u, "DELAY", 0),
            (seen, "SEEN_FILE", root / "source" / "seen.json"), (crawl_plan, "recording", lambda: False),
        ]:
            patcher = mock.patch.object(target, attribute, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_update(self, previous, replies, now):
        u.save(previous, 5)
        fetcher = FakeFetcher(replies)
        lines = []
        ok = u.update(log=lines.append, fetcher=fetcher, now=now)
        return ok, fetcher, json.loads(u.DATA_FILE.read_text(encoding="utf-8")), lines

    def test_states_after_one_run(self):
        legacy = {**priced("legacy"), "scope": "standard-rates-v1"}
        legacy.pop("status")
        previous = {f"js-joysound-{name}": priced(name) for name in ["akitsu", "kanayama", "timeout", "broken", "gone", "redirect"]}
        previous["js-joysound-legacy"] = legacy
        replies = {
            page("akitsu"): Response(CONTACT),
            page("kanayama"): Response(KANAYAMA),
            page("timeout"): u.requests.Timeout("read timed out"),
            page("legacy"): u.requests.ConnectionError("proxy"),
            page("broken"): Response(CONTACT.replace("joysound-akitsu", "joysound-broken").replace("お問い合わせください", "ご確認ください")),
            page("gone"): Response(status=404),
            page("redirect"): Response(CONTACT, url="https://shop.joysound.com/"),
        }
        with mock.patch.dict("os.environ", {"CRAWL_ALL": "1"}):
            ok, fetcher, doc, lines = self.run_update(previous, replies, at("2026-11-26T12:00"))
        shops = doc["shops"]
        self.assertFalse(ok)  # 通信の失敗があった
        self.assertEqual(shops["js-joysound-akitsu"]["status"], "contact")
        self.assertEqual(shops["js-joysound-kanayama"]["status"], "season")
        # 通信の失敗は前回の記録のまま（seen.json の日時が進まないので 14 日で配らなくなる）
        self.assertEqual(shops["js-joysound-timeout"], previous["js-joysound-timeout"])
        # 旧形式の表は、取り直せなくても料金として残さない
        self.assertEqual(shops["js-joysound-legacy"]["status"], "unverified")
        self.assertEqual(shops["js-joysound-legacy"]["sections"], [])
        # ページは取れたのに読めない・ない・転送された店は、前回の金額を残さず料金なし
        for name in ["broken", "gone", "redirect"]:
            self.assertEqual(shops[f"js-joysound-{name}"]["status"], "unparsed", name)
            self.assertEqual(shops[f"js-joysound-{name}"]["sections"], [], name)
        # 読めないページは読み直さない（1 店 1 回）
        self.assertEqual(sorted(fetcher.calls), sorted(page(name) for name in self.NAMES))
        self.assertEqual(doc["updated_at"], 5)
        self.assertTrue(any("料金表 1, 店舗問い合わせ 1, 期間告知中 1, 読めない 3, 未確認 1" in line for line in lines))

    def test_everything_without_prices_is_still_saved(self):
        previous = {f"js-joysound-{name}": priced(name) for name in self.NAMES}
        replies = {page(name): Response(CONTACT.replace("joysound-akitsu", f"joysound-{name}")) for name in self.NAMES}
        with mock.patch.dict("os.environ", {"CRAWL_ALL": "1"}):
            ok, _, doc, _ = self.run_update(previous, replies, at("2026-11-26T12:00"))
        self.assertTrue(ok)
        self.assertEqual({shop["status"] for shop in doc["shops"].values()}, {"contact"})
        self.assertEqual(doc["updated_at"], at("2026-11-26T12:00"))

    def test_deadline_keeps_what_was_fetched(self):
        previous = {f"js-joysound-{name}": priced(name) for name in self.NAMES}
        replies = {page(name): net.OutOfTime("締め切り") for name in self.NAMES}
        replies[page("akitsu")] = Response(CONTACT)
        order = [f"js-joysound-{name}" for name in self.NAMES]
        with mock.patch.object(crawl_plan, "due", return_value=order):
            ok, fetcher, doc, _ = self.run_update(previous, replies, at("2026-11-26T12:00"))
        self.assertTrue(ok)
        self.assertEqual(len(fetcher.calls), 2)
        self.assertEqual(doc["shops"]["js-joysound-akitsu"]["status"], "contact")
        self.assertEqual(doc["shops"]["js-joysound-kanayama"], previous["js-joysound-kanayama"])

    def test_old_and_finished_season_records_are_fetched_again(self):
        now = at("2027-01-13T12:00")
        self.assertTrue(u.needs_refresh({**priced("a"), "scope": "standard-rates-v1"}, page("a"), now))
        self.assertTrue(u.needs_refresh(u.no_price(page("a"), "unverified", 0), page("a"), now))
        season = {**u.no_price(page("a"), "season", 1), "season_until": at("2027-01-12T06:00")}
        self.assertTrue(u.needs_refresh(season, page("a"), now))
        self.assertFalse(u.needs_refresh({**season, "season_until": at("2027-02-01T06:00")}, page("a"), now))
        self.assertFalse(u.needs_refresh(priced("a"), page("a"), now))


class PacingTests(unittest.TestCase):
    def test_requests_are_spaced_out(self):
        self.assertGreaterEqual(u.DELAY, 1)


class ValidateTests(unittest.TestCase):
    def check(self, item):
        issues = []
        v._joysound_raw(item, "js-joysound-a", issues)
        return issues

    def test_states_without_prices_pass(self):
        for status in ("contact", "unparsed", "unverified"):
            self.assertEqual(self.check(u.no_price(page("a"), status, 1)), [], status)
        season = {**u.no_price(page("a"), "season", 1), "season_until": None,
                  "notices": [{"from": at("2026-11-21T06:00"), "until": None, "text": "年末年始特別料金"}]}
        self.assertEqual(self.check(season), [])
        self.assertEqual(self.check({**season, "season_until": at("2027-01-12T06:00")}), [])

    def test_state_without_prices_must_not_carry_a_table(self):
        record = {**priced("a"), "status": "season", "season_until": 1}
        self.assertTrue(any("料金なしの状態" in issue for issue in self.check(record)))
        self.assertTrue(self.check({**u.no_price(page("a"), "season", 1), "season_until": "1/12"}))

    def test_priced_record_passes_and_old_or_unknown_records_do_not(self):
        self.assertEqual(self.check(priced("a")), [])
        # まだ始まっていない告知を持つ表も通る（金額を配るかは変換が決める）
        upcoming = {**priced("a"), "notices": [{"from": at("2026-12-25T00:00"), "until": at("2027-01-04T06:00"), "text": "12月25日～1月3日"}]}
        self.assertEqual(self.check(upcoming), [])
        legacy = {**priced("a"), "scope": "standard-rates-v1"}
        legacy.pop("status")
        self.assertTrue(any("旧形式" in issue for issue in self.check(legacy)))
        self.assertTrue(self.check({**priced("a"), "status": "ok"}))
        without = priced("a")
        without.pop("notices")
        self.assertTrue(self.check(without))
        self.assertTrue(self.check({**priced("a"), "notes": ["※1ドリンク制"]}))

    def test_no_priced_shop_at_all_does_not_stop_the_publish(self):
        self.addCleanup(setattr, v, "REPAIR", False)
        v.REPAIR = True
        issues = []
        old = {"shops": {f"js-joysound-{i}": {"checked_at": 1} for i in range(61)}}
        v._validate_doc("joysound", {"updated_at": 1, "shops": {}}, old, issues, built=True)
        self.assertEqual(issues, [])


if __name__ == "__main__":
    unittest.main()
