"""カラオケ館の料金画像を確かめる手順（ocr/plan.py、ocr/merge.py、ocr.yml）を確かめる。通信はしない。"""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import requests
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ocr"))
sys.path.insert(0, str(ROOT / "scripts"))
import merge  # noqa: E402
import net  # noqa: E402
import plan  # noqa: E402

NOW = 1_800_000_000


def jpeg(color: str = "white") -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), color).save(buffer, "JPEG")
    return buffer.getvalue()


def response(body: bytes, status: int = 200) -> requests.Response:
    result = requests.Response()
    result.status_code = status
    result._content = body
    return result


def pane(position: int, number, tab) -> str:
    return (f'<div class="tab-pane fade" id="tabPriceCont{position}" role="tabpanel" aria-labelledby="tabPrice{position}">'
            f'<div class="tab-pane-content"><div><img src="https://karaokekan.net/shop2price/image/{number}/{tab}" alt="" width="100%"></div>'
            f'<div class="mt-3"></div></div></div>')


def page_html(number, tabs=(0, 3, 6), *, panes=None, extra="", label1="30分料金", labels=None, heading="料金表", head_extra="",
              mid="", trail="", trail2="", section="shop-card-item-block shop-card-tab-container") -> str:
    """公式の店ページ（karaokekan.jp/shop/detail/<番号>）の料金表の区画の形（2026-12-10 に 139・66・1 の 3 店で確かめた）。
    区画（class に shop-card-tab-container）に「料金表」の見出し・見出しのボタン（タブの数だけ。30分料金・フリータイム料金・店舗限定。
    UTF-8 で正しく読める）・タブの入れ物があり、その後ろに別の区画（キャンペーン）の div が続く。extra はその後ろ。
    label1 はタブ 1 の見出し、labels は {番号: 見出し} の差し替え。head_extra は見出しの後ろ、mid は見出しのボタンの後ろ、
    trail は最後のタブの後ろ（タブの入れ物の中）、trail2 はタブの入れ物の後ろ（区画の中）に入れる"""
    body = "".join(panes if panes is not None else [pane(n, number, tab) for n, tab in enumerate(tabs, 1)])
    count = len(re.findall(r'id="tabPriceCont\d+"', re.sub(r"<!--.*?-->", "", body, flags=re.S)))
    names = {1: label1, 2: "フリータイム料金", 3: "店舗限定", **(labels or {})}
    buttons = "".join(f'<li class="nav-item" role="presentation"><button class="nav-link" id="tabPrice{n}" data-bs-toggle="tab" '
                      f'data-bs-target="#tabPriceCont{n}" type="button" role="tab" aria-controls="tabPriceCont{n}" '
                      f'aria-selected="true">{names.get(n, f"タブ{n}")}</button></li>' for n in range(1, count + 1))
    return (f'<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body><div class="shop-card-item-block"><p>店の情報</p></div>'
            f'<div class="{section}"><h4>{heading}</h4>{head_extra}<ul class="nav nav-tabs" id="myTab" role="tablist">'
            f'{buttons}</ul>{mid}<div class="tab-content" id="myTabContent">{body}{trail}</div>{trail2}</div>'
            f'<div class="shop-card-item-block shop-card-campaign"><div class="shop-card-campaign-heads">キャンペーン</div></div>{extra}</body></html>')


def shop_page(number, tabs=(0, 3, 6), **kwargs) -> requests.Response:
    return response(page_html(number, tabs, **kwargs).encode("utf-8"))


class FakeFetcher:
    def __init__(self, result):
        self.result = result
        self.urls = []
        self.bytes = 0

    def get(self, url, **kwargs):
        self.urls.append(url)
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


TARGET = {"id": "kan-61", "chain": "カラオケ館", "url": "https://karaokekan.net/shop2price/image/61/0", "key": None, "reads": 2}


class PlanTests(unittest.TestCase):
    def setUp(self):
        mock.patch.object(plan.time, "sleep").start()
        self.addCleanup(mock.patch.stopall)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)

    def check(self, result, stored=None):
        checks, target = {}, dict(TARGET)
        chosen = plan.check_kan(FakeFetcher(result), target, stored or {}, checks, self.work)
        return chosen, checks, target

    def test_same_image_is_recorded_and_not_read_again(self):
        data = jpeg()
        key = hashlib.sha256(data).hexdigest()
        chosen, checks, _ = self.check(response(data), {"kan-61": {"key": key}})
        self.assertFalse(chosen)
        self.assertEqual(checks["kan-61"]["key"], key)
        self.assertEqual(list(self.work.iterdir()), [])

    def test_changed_image_is_recorded_and_read(self):
        chosen, checks, target = self.check(response(jpeg("black")), {"kan-61": {"key": "a" * 64}})
        self.assertTrue(chosen)
        self.assertEqual(checks["kan-61"]["key"], target["key"])
        self.assertTrue((self.work / "kan-61.jpg").exists())

    def test_missing_or_non_image_answer_removes_the_price_on_the_same_day(self):
        _, checks, _ = self.check(response(b"", 404))
        self.assertEqual(checks["kan-61"]["key"], "missing")
        _, checks, _ = self.check(response(b"<html><body>maintenance</body></html>"))
        self.assertEqual(checks["kan-61"]["key"], "not-image")

    def test_network_failures_keep_the_previous_record(self):
        for result in (requests.ReadTimeout("slow"), net.Incomplete("cut"), response(b"", 502), response(jpeg()[:-200])):
            with self.subTest(result=result), self.assertRaises(plan.FetchFailed):
                self.check(result)
        with self.assertRaises(plan.Refused):
            self.check(response(b"", 429))
        with self.assertRaises(net.OutOfTime):
            self.check(net.OutOfTime("late"))

    def test_recently_verified_images_are_not_fetched_again(self):
        record = {"key": "a" * 64, "latest_key": "a" * 64, "verified_at": NOW - 86400}
        self.assertTrue(plan.recently_verified(record, NOW))
        self.assertFalse(plan.recently_verified({**record, "verified_at": NOW - 3 * 86400}, NOW))
        # 画像が変わってまだ読めていない店と、記録のない店は毎回取る
        self.assertFalse(plan.recently_verified({**record, "latest_key": "b" * 64}, NOW))
        self.assertFalse(plan.recently_verified({"key": "a" * 64}, NOW))

    def test_main_stops_at_the_deadline_and_keeps_what_was_checked(self):
        data = jpeg()
        key = hashlib.sha256(data).hexdigest()
        targets = [dict(TARGET, id=f"kan-{n}", url=f"https://karaokekan.net/shop2price/image/{n}/0") for n in (1, 2, 3)]
        results = iter([response(data), net.OutOfTime("late")])

        class Fetcher:
            bytes = 0

            def __init__(self, *args, **kwargs):
                pass

            def get(self, url, **kwargs):
                if "/shop/detail/" in url:
                    return shop_page(url.rsplit("/", 1)[1])
                result = next(results)
                if isinstance(result, Exception):
                    raise result
                return result

        stored = {"kan-1": {"key": key}}
        with mock.patch.object(plan, "maneki_targets", return_value=[]), \
                mock.patch.object(plan, "kan_targets", return_value=targets), \
                mock.patch.object(plan, "load_stored", return_value=stored), \
                mock.patch.object(plan.net, "Fetcher", Fetcher), \
                mock.patch.object(sys, "argv", ["plan.py", str(self.work)]):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                plan.main()
        self.assertIn("2 kan shops not reached", out.getvalue())  # kan-2 の画像と kan-3
        self.assertEqual(json.loads((self.work / "targets.json").read_text(encoding="utf-8")), [])
        checks = json.loads((self.work / "kan_checks.json").read_text(encoding="utf-8"))
        # kan-2 は店ページを確かめた後、画像の取得で締め切りになった（画像の記録は無く、ページの記録だけ残る）。kan-3 は何も取っていない
        self.assertEqual(sorted(checks), ["kan-1", "kan-2"])
        self.assertEqual(checks["kan-1"]["key"], key)
        self.assertEqual(checks["kan-1"]["page"]["tabs"], [0, 3, 6])
        self.assertEqual(list(checks["kan-2"]), ["page"])

    def run_main(self, answers, stored=None, page=None, shops=None):
        """館の店 kan-1.. に answers を順に返して plan.main を動かし、取った画像の URL の数と kan_checks.json を返す。
        店ページの URL には page(店番号) の答え（例外なら投げる。省略は 30 分料金のタブが番号 0 の正しいページ）を返し、
        取った店ページの URL は self.page_urls に残す"""
        targets = [dict(TARGET, id=f"kan-{n}", url=f"https://karaokekan.net/shop2price/image/{n}/0")
                   for n in range(1, (shops or len(answers)) + 1)]
        results = iter(answers)
        asked = []
        self.page_urls = []
        self.image_urls = asked
        page_of = page or (lambda number: shop_page(number))

        class Fetcher:
            bytes = 0

            def __init__(self, *args, **kwargs):
                pass

            def get(self, url, **kwargs):
                if "/shop/detail/" in url:
                    self.__class__.pages.append(url)
                    answer = page_of(url.rsplit("/", 1)[1])
                    if isinstance(answer, Exception):
                        raise answer
                    return answer
                asked.append(url)
                answer = next(results)
                if isinstance(answer, Exception):
                    raise answer
                return answer

            pages = self.page_urls

        with mock.patch.object(plan, "maneki_targets", return_value=[]), \
                mock.patch.object(plan, "kan_targets", return_value=targets), \
                mock.patch.object(plan, "load_stored", return_value=stored or {}), \
                mock.patch.object(plan.net, "Fetcher", Fetcher), \
                mock.patch.object(sys, "argv", ["plan.py", str(self.work)]):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                plan.main()
        self.output = out.getvalue()
        return len(asked), json.loads((self.work / "kan_checks.json").read_text(encoding="utf-8"))

    def test_a_few_missing_images_remove_only_those_shops(self):
        answers = [response(jpeg())] * 20 + [response(b"", 404)] + [response(jpeg())] * 9
        asked, checks = self.run_main(answers)
        self.assertEqual(asked, 30)
        self.assertEqual(checks["kan-21"]["key"], "missing")
        self.assertEqual(len(checks), 30)

    def test_many_missing_or_non_image_answers_are_treated_as_a_site_failure(self):
        # 200 で返る遮断のページが続いたら、残りは取らず、この回の印も書かない（全店が一度に配られなくならない）
        page = response(b"<html><body>blocked</body></html>")
        asked, checks = self.run_main([response(jpeg())] * 3 + [page] * 10)
        self.assertEqual(asked, 3 + plan.MASS_GONE)
        self.assertEqual(sorted(key for key, check in checks.items() if "key" in check), ["kan-1", "kan-2", "kan-3"])
        # 続かなくても、取った店の 1 割を超えて 5 店以上なら同じ
        answers = [response(jpeg()), response(b"", 404)] * 6
        asked, checks = self.run_main(answers)
        self.assertEqual(asked, 12)
        self.assertEqual({key for key, check in checks.items() if "key" in check}, {f"kan-{n}" for n in range(1, 13, 2)})

    # ---- 公式の店ページ（30 分料金のタブの画像の番号） ----

    def test_page_tabs_are_recorded_for_every_shop_with_the_image_check(self):
        asked, checks = self.run_main([response(jpeg())] * 3)
        self.assertEqual(self.page_urls, [f"https://karaokekan.jp/shop/detail/{n}" for n in (1, 2, 3)])
        for n in (1, 2, 3):
            page = checks[f"kan-{n}"]["page"]
            self.assertEqual((page["tabs"], type(page["checked_at"])), ([0, 3, 6], int))
            self.assertEqual(set(page), {"checked_at", "tabs"})
        # 通信は店の数まで（画像 3 + ページ 3）
        self.assertEqual(asked + len(self.page_urls), 6)

    def test_the_tab_image_number_is_recorded_as_is_and_the_image_of_a_shop_showing_another_image_is_not_fetched(self):
        asked, checks = self.run_main([response(jpeg())] * 3, page=lambda number: shop_page(number, (1, 4, 7)))
        self.assertEqual([checks[f"kan-{n}"]["page"]["tabs"] for n in (1, 2, 3)], [[1, 4, 7]] * 3)
        # 30 分料金のタブが読み取る画像（番号 0）でない店は配らないので、その回の画像は取らない（通信が減る）
        self.assertEqual((asked, [key for check in checks.values() for key in check if key != "page"]), (0, []))
        self.assertIn("3 kan images skipped", self.output)
        self.assertIn("0 kan shops with the read image", self.output)

    def test_the_image_is_skipped_by_the_stored_page_record_too_but_not_when_the_page_is_unreadable_or_missing(self):
        now = int(time.time())
        other = {"checked_at": now - 5 * 86400, "tabs": [1, 4, 7]}  # 古い（ページは取り直す）が、30 分料金のタブは別の画像
        # 保存してある記録が別の画像を見せている店: ページは取り直し、画像は取らない。ページが通信の失敗でも同じ
        for page in (lambda number: shop_page(number, (1, 4, 7)), lambda number: requests.ReadTimeout("slow")):
            asked, _ = self.run_main([response(jpeg())], stored={"kan-1": {"page": other}}, page=page, shops=1)
            self.assertEqual((asked, len(self.page_urls)), (0, 1))
        # この回に番号 0 と読めたら、保存してある記録に関わらず画像を取る
        asked, checks = self.run_main([response(jpeg())], stored={"kan-1": {"page": other}}, shops=1)
        self.assertEqual((asked, checks["kan-1"]["page"]["tabs"]), (1, [0, 3, 6]))
        # ページを読めなかった店（この回・保存してある記録）と、記録の無い店の画像は、今までどおり取る
        asked, _ = self.run_main([response(jpeg())], page=lambda number: shop_page(number, panes=[]), shops=1)
        self.assertEqual(asked, 1)
        asked, _ = self.run_main([response(jpeg())], stored={"kan-1": {"page": {"checked_at": now - 3600, "error": "x"}}},
                                 page=lambda number: requests.ReadTimeout("slow"), shops=1)
        self.assertEqual(asked, 1)
        asked, _ = self.run_main([response(jpeg())], page=lambda number: requests.ReadTimeout("slow"), shops=1)
        self.assertEqual(asked, 1)
        # ページを確かめて間もなく、別の画像と分かっている店: ページも画像も取らない
        recent = {"checked_at": now - 3600, "tabs": [1, 4, 7]}
        asked, checks = self.run_main([], stored={"kan-1": {"page": recent}}, shops=1)
        self.assertEqual((asked, self.page_urls, checks), (0, [], {}))

    def test_an_unreadable_page_is_recorded_as_an_error_without_tabs(self):
        pages = {"1": shop_page(1, panes=[]), "2": response(b"", 404), "3": shop_page(3, (0, 3, 6))}
        _, checks = self.run_main([response(jpeg())] * 3, page=lambda number: pages[number])
        self.assertNotIn("tabs", checks["kan-1"]["page"])
        self.assertIn("入れ物", checks["kan-1"]["page"]["error"])
        self.assertNotIn("tabs", checks["kan-2"]["page"])
        self.assertIn("404", checks["kan-2"]["page"]["error"])
        self.assertEqual(checks["kan-3"]["page"]["tabs"], [0, 3, 6])

    def test_network_failures_of_the_page_write_nothing_and_keep_the_previous_record(self):
        failures = {"1": requests.ReadTimeout("slow"), "2": response(b"", 502), "3": net.Incomplete("cut")}
        asked, checks = self.run_main([response(jpeg())] * 4, page=lambda number: failures.get(number, shop_page(number)))
        self.assertEqual(asked, 4)  # 画像は取れる
        self.assertTrue(all("page" not in checks[f"kan-{n}"] for n in (1, 2, 3)))
        self.assertEqual(checks["kan-4"]["page"]["tabs"], [0, 3, 6])

    def test_a_refusal_by_the_page_site_stops_both_the_pages_and_the_images(self):
        for status in (403, 429, 503):
            with self.subTest(status=status):
                asked, checks = self.run_main([response(jpeg())] * 4, page=lambda number: response(b"", status))
                self.assertEqual(len(self.page_urls), 1)  # 別の経路で試さず、残りの店ページも画像も取らない（karaokekan.jp と .net は 1 つのサイト）
                self.assertEqual(asked, 0)
                self.assertTrue(all("page" not in check for check in checks.values()))

    def test_a_refusal_by_the_image_site_stops_both_the_images_and_the_pages(self):
        for status in (403, 429, 503):
            with self.subTest(status=status):
                asked, checks = self.run_main([response(b"", status)] * 4)
                self.assertEqual((asked, len(self.page_urls)), (1, 1))
                self.assertEqual(checks["kan-1"]["page"]["tabs"], [0, 3, 6])  # 断られる前に読めたページの記録は残る
                self.assertEqual(sorted(checks), ["kan-1"])

    def success(self, days=5):
        """保存してある、成功の記録（ページを読めて days 日たった）だけの店の記録"""
        return {"page": {"checked_at": int(time.time()) - days * 86400, "tabs": [0, 3, 6]}}

    def test_many_unreadable_pages_in_a_row_are_a_site_change_and_the_rest_get_an_error_without_fetching(self):
        # 前回は読めた店が続けて読めなくなったときだけ、サイトの作りが変わった印
        before = {f"kan-{n}": self.success() for n in range(1, 11)}
        asked, checks = self.run_main([response(jpeg())] * 10, stored=before, page=lambda number: shop_page(number, panes=[]))
        self.assertEqual(len(self.page_urls), plan.MASS_GONE)  # 5 店で取るのをやめる
        # この回に確かめる予定だった残りの店（前回の成功の記録がある店）にも、通信せずに error を書く（前回の成功の記録を残さない）
        self.assertEqual(sorted(checks), sorted(f"kan-{n}" for n in range(1, 11)))
        for check in checks.values():
            self.assertEqual(set(check["page"]), {"checked_at", "error"})
            self.assertTrue(0 < len(check["page"]["error"]) <= 200)
        self.assertEqual(checks["kan-10"]["page"]["error"], plan.SHAPE_STOPPED)
        self.assertEqual(asked, 10)  # 画像は取る（ページが読めなかった店の画像は今までどおり）
        # 404・410 も形の失敗に数える
        _, checks = self.run_main([response(jpeg())] * 7, stored={f"kan-{n}": self.success() for n in range(1, 8)},
                                  page=lambda number: response(b"", 404))
        self.assertEqual(len(self.page_urls), plan.MASS_GONE)
        self.assertTrue(all("error" in check["page"] for check in checks.values()) and len(checks) == 7)
        # 保存してある記録が新しい店（ページを確かめて間もない）には書かない。前回の成功が残る
        now = int(time.time())
        fresh = {"key": "a" * 64, "latest_key": "a" * 64, "verified_at": now - 60, "page": {"checked_at": now - 60, "tabs": [0, 3, 6]}}
        _, checks = self.run_main([response(jpeg())] * 10, stored={**before, "kan-9": fresh}, page=lambda number: shop_page(number, panes=[]))
        self.assertNotIn("kan-9", checks)
        self.assertEqual(len(self.page_urls), plan.MASS_GONE)
        # 通信の失敗が続いたときは、取るのをやめるが何も書かない（前回の記録が残り、14 日で配られなくなる）
        _, checks = self.run_main([response(jpeg())] * 10, page=lambda number: requests.ReadTimeout("slow"))
        self.assertEqual(len(self.page_urls), plan.MASS_GONE)
        self.assertTrue(all("page" not in check for check in checks.values()))
        # 続かなければ止めない
        pages = {str(n): shop_page(n, panes=[]) for n in (1, 3, 5, 7, 9)}
        _, checks = self.run_main([response(jpeg())] * 10, stored=before, page=lambda number: pages.get(number, shop_page(number)))
        self.assertEqual(len(self.page_urls), 10)
        self.assertEqual(sum("tabs" in check["page"] for check in checks.values()), 5)

    def test_shops_that_have_never_been_read_do_not_count_as_a_site_change_and_the_shops_behind_them_are_fetched(self):
        # ずっと読めない店（記録が無い・error）が 5 店以上あっても、その後ろの店は取られ、確かめていない error は書かれない
        for failing in ({1, 2, 3, 4, 5}, {1, 2, 3, 4, 5, 6}, {2, 4, 6, 8, 10}, {1, 3, 4, 7, 9, 10, 11}):
            broken = lambda number: response(b"", 404) if int(number) in failing else shop_page(number)  # noqa: E731, B023
            for stored_page in ({}, {"page": {"checked_at": int(time.time()) - 5 * 86400, "error": "x"}}):
                with self.subTest(failing=sorted(failing), stored=bool(stored_page)):
                    stored = {f"kan-{n}": dict(stored_page) for n in failing}
                    self.run_main([response(jpeg())] * 14, stored=stored, page=broken, shops=14)
                    checks = json.loads((self.work / "kan_checks.json").read_text(encoding="utf-8"))
                    self.assertEqual(len(self.page_urls), 14)  # 取るのをやめない
                    for n in range(1, 15):
                        page = checks[f"kan-{n}"]["page"]
                        if n in failing:
                            self.assertIn("404", page["error"])  # その店自身の失敗の理由
                        else:
                            self.assertEqual(page["tabs"], [0, 3, 6])
                    self.assertNotIn(plan.SHAPE_STOPPED, json.dumps(checks, ensure_ascii=False))

    def test_after_a_site_change_only_the_shops_with_a_previous_success_get_the_error(self):
        # kan-1〜5 は前回読めた店が読めなくなった（5 店続けて）。残りのうち、前回の成功がある店（6・9）にだけ error を書く。
        # 記録の無い店（8）・error の店（7）には書かない（守るべき前回の成功が無い。次の回に普通に取りに行く）
        stored = {f"kan-{n}": self.success() for n in (1, 2, 3, 4, 5, 6, 9)}
        stored["kan-7"] = {"page": {"checked_at": int(time.time()) - 5 * 86400, "error": "x"}}
        _, checks = self.run_main([response(jpeg())] * 9, stored=stored, page=lambda number: shop_page(number, panes=[]), shops=9)
        self.assertEqual(len(self.page_urls), plan.MASS_GONE)
        self.assertEqual({n for n in range(1, 10) if checks.get(f"kan-{n}", {}).get("page", {}).get("error") == plan.SHAPE_STOPPED}, {6, 9})
        for n in (7, 8):  # 画像の記録はあるが、ページの記録は書かない
            self.assertNotIn("page", checks.get(f"kan-{n}", {}))
        self.assertIn("2 店に確かめていない印", self.output)

    def test_a_network_failure_between_shape_failures_neither_counts_nor_restarts(self):
        # 前回は読めた店 8 店。1〜3 が形の失敗、4 が通信の失敗、5・6 が形の失敗: 通信の失敗は数えも戻しもしないので、5 店目の形の失敗（kan-6）で止まる
        # （作りが変わった回に通信の失敗が混ざっても止まり、残りの店の前回の成功の記録を残さない）
        stored = {f"kan-{n}": self.success() for n in range(1, 9)}
        timeout = requests.ReadTimeout("slow")
        page = lambda number: timeout if number == "4" else shop_page(number, panes=[] if int(number) <= 6 else None)  # noqa: E731
        _, checks = self.run_main([response(jpeg())] * 8, stored=stored, page=page, shops=8)
        self.assertEqual(len(self.page_urls), 6)
        self.assertEqual([checks[f"kan-{n}"]["page"]["error"] for n in (7, 8)], [plan.SHAPE_STOPPED] * 2)
        self.assertNotIn("page", checks["kan-4"])  # 通信の失敗は書かない（前回の記録が残る）
        # 読めた店があれば数え直す: 1〜3 が形の失敗、4 は読める、5〜7 が形の失敗 → 止まらない
        page = lambda number: shop_page(number, panes=None if number in ("4", "8") else [])  # noqa: E731
        _, checks = self.run_main([response(jpeg())] * 8, stored=stored, page=page, shops=8)
        self.assertEqual(len(self.page_urls), 8)
        self.assertNotIn(plan.SHAPE_STOPPED, json.dumps(checks, ensure_ascii=False))
        # 記録の無い店（kan-4）の失敗は、数えない（5 店目の kan-6 で止まる）・数えを戻さない
        stored = {f"kan-{n}": self.success() for n in (1, 2, 3, 5, 6, 7)}
        _, checks = self.run_main([response(jpeg())] * 8, stored=stored, page=lambda number: shop_page(number, panes=[]), shops=8)
        self.assertEqual(len(self.page_urls), 6)
        self.assertEqual(checks["kan-7"]["page"]["error"], plan.SHAPE_STOPPED)
        self.assertNotIn("page", checks["kan-8"])

    def run_round(self, stored, now, shops, budget, page_of):
        """plan.main を 1 回流す。時計は now から進み、budget 回（None なら無制限）の通信で締め切りになる。
        merge.apply_checks で stored に積み、取った店ページの店番号を返す（締め切りが続くときの順番を見るため）"""
        targets = [dict(TARGET, id=f"kan-{n}", url=f"https://karaokekan.net/shop2price/image/{n}/0") for n in range(1, shops + 1)]
        fetched, gets = [], []
        data = jpeg()

        class Fetcher:
            bytes = 0

            def __init__(self, *args, **kwargs):
                pass

            def get(self, url, **kwargs):
                if budget is not None and len(gets) >= budget:
                    raise net.OutOfTime("late")
                gets.append(url)
                if "/shop/detail/" in url:
                    fetched.append(url.rsplit("/", 1)[1])
                    return page_of(fetched[-1])
                return response(data)

        clock = iter(range(now, now + 100000))
        with mock.patch.object(plan, "maneki_targets", return_value=[]),                 mock.patch.object(plan, "kan_targets", return_value=targets),                 mock.patch.object(plan, "load_stored", return_value=json.loads(json.dumps(stored))),                 mock.patch.object(plan.net, "Fetcher", Fetcher),                 mock.patch.object(plan.time, "time", side_effect=lambda: next(clock)),                 mock.patch.object(sys, "argv", ["plan.py", str(self.work)]):
            with contextlib.redirect_stdout(io.StringIO()):
                plan.main()
        merge.apply_checks(stored, merge.load_checks(self.work / "kan_checks.json"))
        return fetched

    def test_a_shop_that_could_not_be_read_comes_round_again_when_every_run_ends_at_the_deadline(self):
        day, t0, key = 86400, 1_900_000_000, hashlib.sha256(jpeg()).hexdigest()
        stored = {f"kan-{n}": {"chain": "カラオケ館", "key": key, "latest_key": key, "verified_at": t0 - 3 * day} for n in range(1, 9)}
        # 1 回目: サイトの一時的な異常（200 で返るメンテナンスのページ）で、全店のページが読めない
        self.run_round(stored, t0, 8, None, lambda number: response(b"<html><body>maintenance</body></html>"))
        self.assertTrue(all("error" in shop["page"] for shop in stored.values()))
        # 以後は、サイトは直り、毎回 3 店分（6 回）の通信で締め切りになる。3 回で、8 店が全部取り直される
        order = []
        for run in (1, 2, 3):
            order += self.run_round(stored, t0 + run * 3 * day, 8, 6, shop_page)
        self.assertEqual(len(order), 9)  # 3 回 × 3 店。8 店が全部入る
        self.assertEqual(set(order), {str(n) for n in range(1, 9)})
        self.assertTrue(all("tabs" in shop["page"] for shop in stored.values()), {key: shop["page"] for key, shop in stored.items()})

    def test_shops_whose_tab_1_is_another_image_do_not_take_the_front_of_the_order_every_run(self):
        # 別の画像の店（kan-1・2）は画像を確かめないので、画像を確かめた時刻は進まない。それを見ると毎回先頭になり、後ろの店が届かなくなる
        day, t0, key = 86400, 1_900_000_000, hashlib.sha256(jpeg()).hexdigest()
        stored = {}
        for n in range(1, 7):
            stored[f"kan-{n}"] = {"chain": "カラオケ館", "key": key, "latest_key": key, "verified_at": t0 - (30 if n <= 2 else 3) * day,
                                  "page": {"checked_at": t0 - 3 * day, "tabs": [1, 4, 7] if n <= 2 else [0, 3, 6]}}
        page_of = lambda number: shop_page(number, (1, 4, 7) if int(number) <= 2 else (0, 3, 6))  # noqa: E731
        for run in range(3):  # 別の画像の店は 1 回、ほかの店は 2 回の通信。毎回 4 回で締め切り
            self.run_round(stored, t0 + run * 3 * day, 6, 4, page_of)
        self.assertTrue(all(stored[f"kan-{n}"]["page"]["checked_at"] >= t0 for n in range(3, 7)),
                        {key: shop["page"]["checked_at"] - t0 for key, shop in stored.items()})

    def test_the_shops_with_the_read_image_are_counted_like_the_delivery_condition(self):
        # 保存してあるページの記録で数える店（この回は通信の失敗で読めなかった）: 14 日を過ぎた・タブが 3 つでない・error は数えない
        now = int(time.time())
        stored = {"kan-1": {"page": {"checked_at": now - 20 * 86400, "tabs": [0, 3, 6]}},      # 14 日を過ぎた
                  "kan-2": {"page": {"checked_at": now - 5 * 86400, "tabs": [0, 3, 6, 9]}},   # タブが 3 つでない
                  "kan-3": {"page": {"checked_at": now - 5 * 86400, "tabs": [0, 3, 6]}},      # 数える
                  "kan-5": {"page": {"checked_at": now - 5 * 86400, "error": "x"}}}           # 読めなかった
        page = lambda number: shop_page(number) if number == "4" else requests.ReadTimeout("slow")  # noqa: E731
        self.run_main([response(jpeg())] * 5, stored=stored, page=page, shops=5)
        self.assertIn("2 kan shops with the read image in tab 1", self.output.splitlines()[-1])  # kan-3 とこの回に読めた kan-4

    def test_the_error_text_is_cut_by_check_page_itself(self):
        pages = {}
        with mock.patch.object(plan, "read_kan_page", side_effect=plan.PageShape("あ" * 500)):
            self.assertFalse(plan.check_page(FakeFetcher(shop_page(9)), "kan-9", pages))
        self.assertEqual(len(pages["kan-9"]["error"]), plan.PAGE_ERROR_LIMIT)
        self.assertTrue(merge.valid_page(pages["kan-9"]))  # merge が捨てない

    def test_the_stopped_shops_are_not_delivered_by_the_converter(self):
        """形の失敗で書いた error の記録（と、通信の失敗で書かなかった店の前回の成功の記録）を、変換がどう扱うか（node の ocr.js）"""
        now = int(time.time())
        _, checks = self.run_main([response(jpeg())] * 8, stored={f"kan-{n}": self.success() for n in range(1, 9)},
                                  page=lambda number: shop_page(number, panes=[]))
        problems = {}
        for key, check in checks.items():
            script = ("import {kanPageProblem} from '" + (ROOT / "scripts" / "web" / "ocr.js").as_uri() + "';"
                      "console.log(JSON.stringify(kanPageProblem({page: JSON.parse(process.argv[1])}, " + str(now) + ")?.reason ?? null))")
            problems[key] = json.loads(subprocess.run(["node", "--input-type=module", "-e", script, json.dumps(check["page"])],
                                                      capture_output=True, text=True, check=True).stdout)
        self.assertEqual(set(problems.values()), {"page-unread"})
        self.assertEqual(len(problems), 8)

    def test_the_page_is_fetched_once_per_shop_at_most_and_skipped_when_checked_recently(self):
        now = int(time.time())
        done = {"key": "a" * 64, "latest_key": "a" * 64, "verified_at": now - 3600,
                "page": {"checked_at": now - 3600, "tabs": [0, 3, 6]}}
        # 画像もページも確かめて間もない店は、どちらも取らない
        asked, checks = self.run_main([], stored={"kan-1": done}, shops=1)
        self.assertEqual((asked, self.page_urls, checks), (0, [], {}))
        # ページだけ（画像は間もない）。変更を入れた直後は、画像を確かめて間もなくてもページを取る
        no_page = {k: v for k, v in done.items() if k != "page"}
        asked, checks = self.run_main([], stored={"kan-1": no_page}, shops=1)
        self.assertEqual((asked, len(self.page_urls)), (0, 1))
        self.assertEqual(checks["kan-1"]["page"]["tabs"], [0, 3, 6])
        # 読めなかった記録・古い記録は毎回取り直す
        for page in ({"checked_at": now - 3600, "error": "x"}, {"checked_at": now - 3 * 86400, "tabs": [0, 3, 6]}):
            self.run_main([], stored={"kan-1": {**done, "page": page}}, shops=1)
            self.assertEqual(len(self.page_urls), 1, page)
        # 店の数を超えない（195 店でも 195 回まで）
        asked, checks = self.run_main([response(jpeg())] * 195)
        self.assertEqual(len(self.page_urls), 195)

    def test_check_page_records_one_shop(self):
        pages = {}
        self.assertTrue(plan.check_page(FakeFetcher(shop_page(139, (1, 4, 7))), "kan-139", pages))
        self.assertEqual(pages["kan-139"]["tabs"], [1, 4, 7])
        # 画像の URL の店番号が違うページは読めなかったことにする
        self.assertFalse(plan.check_page(FakeFetcher(shop_page(66, (1, 4, 8))), "kan-139", pages))
        self.assertNotIn("tabs", pages["kan-139"])
        with self.assertRaises(plan.Refused):
            plan.check_page(FakeFetcher(response(b"", 403)), "kan-139", {})
        with self.assertRaises(plan.FetchFailed):
            plan.check_page(FakeFetcher(requests.ConnectionError("x")), "kan-139", {})


    def test_shops_are_visited_from_the_oldest_checked(self):
        now = int(time.time())
        day = 86400

        def record(verified, page_at=None, error=False):
            result = {"key": "a" * 64, "latest_key": "b" * 64}  # 画像が変わってまだ読めていない店（毎回取る）
            if verified:
                result["verified_at"] = verified
            if page_at:
                result["page"] = {"checked_at": page_at, "error": "x"} if error else {"checked_at": page_at, "tabs": [0, 3, 6]}
            return result

        stored = {"kan-1": record(now - 20 * day, now - 20 * day, error=True),  # ページを読めなかった店は後ろ
                  "kan-3": record(now - 10 * day, now - 5 * day),              # 画像の確かめがいちばん古い
                  "kan-4": record(now - 4 * day, now - 3 * day)}
        # kan-2・kan-5 は記録が無い（先頭。同じ鍵の店は chains.json の順）。ページを読めなかった kan-1 も、確かめた時刻が古ければ先に回る
        self.run_main([response(jpeg())] * 5, stored=stored, shops=5)
        self.assertEqual([url.rsplit("/", 1)[1] for url in self.page_urls], ["2", "5", "1", "3", "4"])
        self.assertEqual([url.rsplit("/", 2)[1] for url in self.image_urls], ["2", "5", "1", "3", "4"])
        self.assertEqual(plan.kan_order(None), 0)
        self.assertEqual(plan.kan_order({"verified_at": 50, "page": {"checked_at": 70, "tabs": [0, 3, 6]}}), 50)
        self.assertEqual(plan.kan_order({"verified_at": 90, "page": {"checked_at": 70, "tabs": [0, 3, 6]}}), 70)
        # ページが読めなかった店も、同じ鍵（後ろに固めない）
        self.assertEqual(plan.kan_order({"verified_at": 90, "page": {"checked_at": 70, "error": "x"}}), 70)
        self.assertEqual(plan.kan_order({"verified_at": True, "page": "x"}), 0)
        # タブ 1 が番号 0 でない店は、画像を確かめないので、画像を確かめた時刻を見ない
        self.assertEqual(plan.kan_order({"verified_at": 10, "page": {"checked_at": 70, "tabs": [1, 4, 7]}}), 70)
        self.assertEqual(plan.kan_order({"verified_at": 10, "page": {"checked_at": 70, "tabs": [0, 4, 7]}}), 10)

    def test_after_a_deadline_the_next_run_starts_with_the_shops_that_were_not_reached(self):
        answers = [response(jpeg()), response(jpeg()), net.OutOfTime("late")]
        asked, checks = self.run_main(answers, shops=5)
        self.assertEqual(asked, 3)
        self.assertIn("kan shops not reached", self.output)
        self.assertIn("3 kan shops not reached", self.output)  # kan-3 の画像、kan-4、kan-5
        self.assertIn("3 kan shops not reached", self.output.splitlines()[-1])  # targets: 行に出る
        # merge.py が積んだのと同じ形の保存データにして、次の回を流す
        stored = {}
        for key, check in checks.items():
            record = {"page": check["page"]}
            if "key" in check:
                record.update(key=check["key"], latest_key=check["key"], verified_at=check["at"])
            stored[key] = record
        later = int(time.time()) + 3 * 86400
        with mock.patch.object(plan.time, "time", return_value=later):
            self.run_main([response(jpeg())] * 5, stored=stored, shops=5)
        # 届かなかった kan-3・4・5 が先（確かめた時刻が無い店が先）。kan-1・2 は 3 日たっているので、その後ろ
        self.assertEqual([url.rsplit("/", 1)[1] for url in self.page_urls], ["3", "4", "5", "1", "2"])

    def test_the_targets_line_counts_the_shops_by_what_was_found(self):
        self.run_main([response(jpeg())] * 4, page=lambda number: shop_page(number, (0, 3, 6) if int(number) % 2 else (1, 4, 7)))
        line = self.output.splitlines()[-1]
        self.assertTrue(line.startswith("targets: 2 images"), line)
        self.assertIn("2 kan images checked", line)  # ページだけの店は数えない
        self.assertIn("2 kan images skipped", line)
        self.assertIn("4 kan pages checked (0 unreadable)", line)
        self.assertIn("2 kan shops with the read image in tab 1", line)
        self.assertIn("0 kan shops not reached", line)

    def test_the_error_text_of_a_page_is_cut_at_200_characters(self):
        for text in (page_html(9, panes=[pane(1, "9" * 250, 1)] + [pane(n, 9, n) for n in (2, 3)]),
                     page_html(9, panes=[pane(1, 9, 1).replace('<div class="mt-3">', "<p>" + "あ" * 500 + '</p><div class="mt-3">')] + [pane(n, 9, n) for n in (2, 3)])):
            pages = {}
            self.assertFalse(plan.check_page(FakeFetcher(response(text.encode("utf-8"))), "kan-9", pages))
            error = pages["kan-9"]["error"]
            self.assertTrue(0 < len(error) <= 200, len(error))
            self.assertTrue(merge.valid_page(pages["kan-9"]))  # merge が捨てない（前回の成功が残らない）


class PageReadTests(unittest.TestCase):
    """店ページから料金のタブの画像の番号を読む（plan.read_kan_page）。通信はしない"""

    GOOD = [pane(n, 9, tab) for n, tab in enumerate((1, 4, 7), 1)]

    def read(self, text, number="9"):
        return plan.read_kan_page(text, number)

    def test_three_shops_checked_on_2026_12_10(self):
        # 139: 告知の画像が 30 分料金のタブ（番号 1）。66・1 も番号は店で違う
        for number, tabs in ((139, (1, 4, 7)), (66, (1, 4, 8)), (1, (2, 5, 8))):
            self.assertEqual(self.read(page_html(number, tabs), str(number)), list(tabs))

    def test_the_read_image_number_is_returned_when_the_tab_shows_it(self):
        self.assertEqual(self.read(page_html(61, (0, 3, 6)), "61"), [0, 3, 6])

    def test_two_to_eight_tabs_are_read_and_the_number_of_tabs_is_kept(self):
        # 3 つでない店は読めたことにして、番号の数を残す（変換の側で配らない）
        for count in range(2, 9):
            tabs = tuple(range(count))
            self.assertEqual(self.read(page_html(9, tabs)), list(tabs))
        for count in (0, 1, 9, 10):
            with self.subTest(count=count), self.assertRaises(plan.PageShape):
                self.read(page_html(9, panes=[pane(n, 9, n) for n in range(1, count + 1)]))

    def test_surroundings_that_are_not_prices_do_not_matter(self):
        extra = ('<img src="https://karaokekan.net/banner.png"><a href="/shop/detail/9">x</a><div data-id="tabPriceCont9"></div>'
                 '<script>var u = "https://karaokekan.net/shop2price/image/9/0";</script><style>.a{background:url(https://karaokekan.net/shop2price/image/9/0)}</style>'
                 '<noscript><img src="https://karaokekan.net/shop2price/image/9/0"></noscript><!-- <img src="https://karaokekan.net/shop2price/image/9/0"> -->')
        self.assertEqual(self.read(page_html(9, (4, 5, 6), extra=extra)), [4, 5, 6])
        # 属性の順番・引用符・http・大文字のタグ
        pane1 = '<div id="tabPriceCont1" class="x"><div><IMG width="100%" alt=\'\' src=\'http://karaokekan.net/shop2price/image/9/4\'></div></div>'
        self.assertEqual(self.read(page_html(9, panes=[pane1, self.GOOD[1], self.GOOD[2]])), [4, 4, 7])
        # 空白や &nbsp; だけは文字ではない
        spaced = self.GOOD[0].replace('<div class="mt-3">', '<div class="mt-3">&nbsp; \u3000\n')
        self.assertEqual(self.read(page_html(9, panes=[spaced, self.GOOD[1], self.GOOD[2]])), [1, 4, 7])
        # 見出しは全角の数字・タグ・空白が混じっても「30分料金」なら読む
        for label in ("\uff13\uff10\u5206\u6599\u91d1", "<span>30分</span> 料金", "\n 30分料金 \n"):
            self.assertEqual(self.read(page_html(9, label1=label)), [0, 3, 6], label)

    def test_pages_with_another_shape_are_not_read(self):
        good = self.GOOD
        panes = lambda *items: page_html(9, panes=list(items))  # noqa: E731
        cases = {
            "メンテナンスのページ": "<html><body>ただいまメンテナンス中です</body></html>",
            "タブの入れ物が無い（button の aria-controls だけ）": page_html(9, panes=[]),
            "タブが 1 つ": panes(good[0]),
            "タブが 9 つ": panes(*[pane(n, 9, n) for n in range(1, 10)]),
            "順番が違う": panes(good[1], good[0], good[2]),
            "1 から始まらない": panes(good[1], good[2]),
            "同じ番号が 2 つ": panes(good[0], good[0], good[2]),
            "同じ id が 2 回（後ろに付け足し）": page_html(9, panes=good, extra='<div id="tabPriceCont2"></div>'),
            "店番号が違う": panes(pane(1, 9, 1), pane(2, 10, 4), pane(3, 9, 7)),
            "店番号の先頭に 0": panes(pane(1, "09", 1), good[1], good[2]),
            "タブ 1 に画像が 2 枚": panes(good[0].replace('<div class="mt-3">', '<div><img src="https://karaokekan.net/shop2price/image/9/2"></div><div class="mt-3">'), good[1], good[2]),
            "タブ 3 に画像が 2 枚": panes(good[0], good[1], good[2].replace('<div class="mt-3">', '<div><img src="https://karaokekan.net/shop2price/image/9/2"></div><div class="mt-3">')),
            "タブの外に料金の画像": page_html(9, panes=good, extra='<img src="https://karaokekan.net/shop2price/image/9/2">'),
            "タブの外に料金の画像の URL（文字）": page_html(9, panes=good, extra="<p>https://karaokekan.net/shop2price/image/9/2</p>"),
            "タブに画像が無い": panes(good[0], good[1], good[2].replace("shop2price/image/9/7", "other/9/7")),
            "画像の番号が数字でない": panes(good[0], good[1], good[2].replace("/9/7", "/9/x")),
            "タブ 1 の画像が空の src": panes(good[0].replace('src="https://karaokekan.net/shop2price/image/9/1"', 'src=""'), good[1], good[2]),
            "src が無く data-src だけ": panes(good[0].replace(' src=', ' data-src='), good[1], good[2]),
            "src が 2 つ": panes(good[0].replace('<img ', '<img src="https://karaokekan.net/shop2price/image/9/1" '), good[1], good[2]),
            "閉じていないコメント": page_html(9, panes=good, extra="<!-- 古い部品"),
            "閉じていない script": page_html(9, panes=good, extra='<script>var a = "'),
            "全部がコメントの中": page_html(9, panes=["<!--" + "".join(good) + "-->"]),
            "タブ 1 の見出しのボタンが無い": page_html(9, panes=good).replace('data-bs-target="#tabPriceCont1"', 'data-x="#tabPriceCont1"'),
            "タブ 1 の見出しのボタンが 2 つ": page_html(9, panes=good, extra='<button data-bs-target="#tabPriceCont1">30分料金</button>'),
            "タブ 1 の見出しが 30分料金でない": page_html(9, label1="フリータイム料金"),
            "タブ 1 の見出しが空": page_html(9, label1=""),
            "タブ 1 の見出しに文字が付く": page_html(9, label1="30分料金（12/4〜）"),
        }
        for name, text in cases.items():
            with self.subTest(name), self.assertRaises(plan.PageShape):
                self.read(text)

    def test_image_urls_must_match_as_a_whole(self):
        base = "https://karaokekan.net/shop2price/image/9/"
        for url in (base + "1.jpg", base + "1?v=2", base + "1#x", base + "1.5", base + "1/", base + "1x", base + "00", base + "01"):
            with self.subTest(url=url), self.assertRaises(plan.PageShape):
                self.read(page_html(9, panes=[self.GOOD[0].replace(base + "1", url), self.GOOD[1], self.GOOD[2]]))
        for url in ("https://www.karaokekan.net/shop2price/image/9/1", "//karaokekan.net/shop2price/image/9/1", "/shop2price/image/9/1",
                    "https://karaokekan.jp/shop2price/image/9/1", "https://KARAOKEKAN.NET/shop2price/image/9/1", "https://karaokekan.net/shop2price/image/9/-1",
                    "ftp://karaokekan.net/shop2price/image/9/1", " https://karaokekan.net/shop2price/image/9/1"):
            with self.subTest(url=url), self.assertRaises(plan.PageShape):
                self.read(page_html(9, panes=[self.GOOD[0].replace("https://karaokekan.net/shop2price/image/9/1", url), self.GOOD[1], self.GOOD[2]]))

    def test_headings_of_all_tabs_and_the_text_around_the_tabs_are_checked(self):
        # 実物 3 店の形（見出しは 30分料金・フリータイム料金・店舗限定、区画は「料金表」と見出しとタブだけ）は読める
        self.assertEqual(self.read(page_html(9, (1, 4, 7), trail="\n  ", trail2="\n  ", head_extra="\n  ")), [1, 4, 7])
        # タブが 3 つでないときは、タブ 1 の見出しだけを見る（ほかの見出しは自由）。区画の文字は、その見出しを足したものと一致する
        self.assertEqual(self.read(page_html(9, (1, 4), labels={2: "年末年始料金"})), [1, 4])
        self.assertEqual(self.read(page_html(9, (1, 4, 7, 8), labels={3: "A", 4: "B"})), [1, 4, 7, 8])
        sentence = "<p>12/4〜1/3 の料金は店舗へお問い合わせください</p>"
        boxed = '<div class="alert alert-warning">12/4〜1/3 の料金は店舗へお問い合わせください</div>'
        plain_page = page_html(9)
        tabs_list = plain_page[plain_page.index('<ul class="nav nav-tabs"'):plain_page.index("</ul>") + len("</ul>")]
        campaign = '</div></div><div class="shop-card-item-block shop-card-campaign">'
        moved = plain_page.replace(tabs_list, "", 1).replace(campaign, "</div>" + tabs_list + campaign[len("</div>"):])
        self.assertEqual((moved.count(tabs_list), len(moved)), (1, len(plain_page)))
        cases = {
            "2 つめの見出しが年末年始料金": page_html(9, labels={2: "年末年始料金"}),
            "3 つめの見出しが違う": page_html(9, labels={3: "期間限定"}),
            "見出しの順番が違う": page_html(9, labels={2: "店舗限定", 3: "フリータイム料金"}),
            "3 つめの見出しが空": page_html(9, labels={3: ""}),
            "区画の見出しが違う": page_html(9, heading="料金表（12/4〜1/3 は店舗へお問い合わせください）"),
            "区画の見出しが無い": page_html(9, heading=""),
            "区画の見出しの後ろに文": page_html(9, head_extra=sentence),
            "区画の中でタブの前に文": page_html(9, mid=sentence),
            "区画の中でタブの前に画像": page_html(9, mid='<img src="/img/notice.png">'),
            "最後のタブの後ろ（入れ物の中）に文": page_html(9, trail=sentence),
            "最後のタブの後ろ（区画の中）に文": page_html(9, trail2=sentence),
            "最後のタブの後ろに画像": page_html(9, trail='<img src="/img/notice.png">'),
            "最後のタブの後ろ（入れ物の中）に div の告知": page_html(9, trail=boxed),
            "タブの入れ物の後ろ（区画の中）に div の告知": page_html(9, trail2=boxed),
            "タブの前に div の告知": page_html(9, mid=boxed),
            "タブとタブの間に div の告知": page_html(9, panes=[pane(1, 9, 0), boxed, pane(2, 9, 3), pane(3, 9, 6)]),
            "最後のタブの後ろに div で包んだ画像": page_html(9, trail='<div class="alert"><img src="/img/notice.png"></div>'),
            "section で包んだ空の div の後ろに文": page_html(9, trail2="<section><div></div>年末年始は店舗へ</section>"),
            "区画の中にもう 1 つ区画があり、外側に文": page_html(9).replace(
                '<div class="shop-card-item-block shop-card-tab-container">',
                '<div class="shop-card-tab-container"><p>年末年始は店舗へ</p><div class="shop-card-item-block shop-card-tab-container">').replace(
                '<div class="shop-card-item-block shop-card-campaign">', '</div><div class="shop-card-item-block shop-card-campaign">'),
            "見出しのボタンがタブの入れ物の後ろ": moved,
            "区画が div でない": page_html(9).replace('<div class="shop-card-item-block shop-card-tab-container">', '<section class="shop-card-tab-container">'),
            "タブの入れ物が入れ子": page_html(9, panes=[pane(1, 9, 0)[:-len("</div>")], pane(2, 9, 3), "</div>", pane(3, 9, 6)]),
            "区画の直後（次の div の前）に文": page_html(9).replace(
                '<div class="shop-card-item-block shop-card-campaign">', '年末年始は店舗へ<div class="shop-card-item-block shop-card-campaign">'),
            "区画の class が無い": page_html(9, section="shop-card-item-block"),
            "区画の class が別の語": page_html(9, section="shop-card-item-block shop-card-tab-container-x"),
            "タブが 4 つで 4 つめの見出しが無い": page_html(9, panes=[pane(n, 9, n) for n in range(1, 5)]).replace(
                '<li class="nav-item" role="presentation"><button class="nav-link" id="tabPrice4" data-bs-toggle="tab" '
                'data-bs-target="#tabPriceCont4" type="button" role="tab" aria-controls="tabPriceCont4" aria-selected="true">タブ4</button></li>', ""),
            "見出しのボタンが 1 つ多い（タブ 3 つ）": page_html(9).replace(
                "</ul>", '<li><button data-bs-target="#tabPriceCont2">フリータイム料金</button></li></ul>'),
            "最後の入れ物が閉じない（ページが途中で切れた）": page_html(9)[:page_html(9).index('image/9/3"')],
        }
        for name, text in cases.items():
            with self.subTest(name), self.assertRaises(plan.PageShape):
                self.read(text)
        # 区画の中に、もう 1 つ同じ class の区画が入れ子でも、外側に文字が無ければ読める。区画より前の別の区画は見ない
        nested = page_html(9, (0, 4, 7)).replace(
            '<div class="shop-card-item-block shop-card-tab-container">',
            '<div class="shop-card-tab-container"><div class="shop-card-item-block shop-card-tab-container">').replace(
            '<div class="shop-card-item-block shop-card-campaign">', '</div><div class="shop-card-item-block shop-card-campaign">')
        self.assertEqual(self.read(nested), [0, 4, 7])
        earlier = page_html(9, (0, 4, 7)).replace(
            '<div class="shop-card-item-block"><p>店の情報</p></div>', '<div class="shop-card-tab-container"><p>店の情報</p></div>')
        self.assertEqual(self.read(earlier), [0, 4, 7])
        # 区画の外のキャンペーンなどの文字は見ない（実物の店にある。区画の外の div の中の告知は見つけられない＝限界）
        self.assertEqual(self.read(page_html(9, (1, 4, 7), extra="<p>12/4〜1/3 の料金は店舗へ</p>")), [1, 4, 7])

    def test_things_hidden_in_comments_scripts_and_noscript_are_not_read(self):
        # 本物の画像の前の古い部品（コメントの中）は、無いものとして読む
        old = "<!-- " + "".join(pane(n, 9, 0) for n in (1, 2, 3)) + " -->"
        self.assertEqual(self.read(page_html(9, panes=[old] + self.GOOD)), [1, 4, 7])
        # タブ 1 に見える画像は別の URL で、番号 0 の URL はコメント・script・noscript の中にだけある: 0 と読まない（読めない）
        for hidden in ('<!-- <img src="https://karaokekan.net/shop2price/image/9/0"> -->',
                       '<script>document.write(\'<img src="https://karaokekan.net/shop2price/image/9/0">\')</script>',
                       '<noscript><img src="https://karaokekan.net/shop2price/image/9/0"></noscript>'):
            pane1 = pane(1, 9, 1).replace('src="https://karaokekan.net/shop2price/image/9/1"', 'src="/notice.png"').replace('<div class="mt-3">', hidden + '<div class="mt-3">')
            with self.subTest(hidden=hidden), self.assertRaises(plan.PageShape):
                self.read(page_html(9, panes=[pane1, self.GOOD[1], self.GOOD[2]]))
        # コメントの中のタブの入れ物は数えない（本物が 3 つ）
        self.assertEqual(self.read(page_html(9, panes=self.GOOD, extra='<!-- <div id="tabPriceCont4"></div> -->')), [1, 4, 7])

    def test_the_first_tab_must_show_one_plain_image_and_no_text(self):
        pane1 = self.GOOD[0]
        for name, bad in {
            "srcset": pane1.replace('<img ', '<img srcset="/x.png 2x" '),
            "picture と source": pane1.replace('<div><img', '<div><picture><source srcset="/x.png"></picture><img'),
            "source": pane1.replace('<div><img', '<div><source src="/x.png"><img'),
            "iframe": pane1.replace('<div class="mt-3">', '<iframe src="/x.html"></iframe><div class="mt-3">'),
            "object": pane1.replace('<div class="mt-3">', '<object data="/x.png"></object><div class="mt-3">'),
            "embed": pane1.replace('<div class="mt-3">', '<embed src="/x.png">'),
            "video": pane1.replace('<div class="mt-3">', '<video src="/x.mp4"></video>'),
            "canvas": pane1.replace('<div class="mt-3">', '<canvas></canvas>'),
            "svg": pane1.replace('<div class="mt-3">', '<svg><image href="/x.png"/></svg>'),
            "背景の画像（style）": pane1.replace('<div class="mt-3">', '<div style="background-image:url(/x.png)" class="mt-3">'),
            "style の空白": pane1.replace('<div class="mt-3">', '<div style ="color:red" class="mt-3">'),
            "data-src": pane1.replace('<img ', '<img data-src="/x.png" '),
            "input type=image": pane1.replace('<div class="mt-3">', '<input type="image" src="/notice.png"><div class="mt-3">'),
            "input": pane1.replace('<div class="mt-3">', '<INPUT value="x"><div class="mt-3">'),
            "d-none（画像を隠す）": pane1.replace('<img ', '<img class="d-none" '),
            "d-none（ほかの class と並べる）": pane1.replace('<img ', "<img class='w-100 d-none' "),
            "d-md-none": pane1.replace('<img ', '<img class="d-md-none" '),
            "hidden 属性": pane1.replace('<img ', '<img hidden '),
            "hidden 属性（div）": pane1.replace('<div class="mt-3">', '<div hidden class="mt-3">'),
            "invisible": pane1.replace('<img ', '<img class="invisible" '),
            "visually-hidden": pane1.replace('<img ', '<img class="visually-hidden" '),
            "collapse": pane1.replace('<div class="mt-3">', '<div class="collapse mt-3">'),
            "入れ物そのものに hidden": pane1.replace(' role="tabpanel"', ' hidden role="tabpanel"'),
            "入れ物そのものに d-none": pane1.replace('class="tab-pane fade"', 'class="tab-pane fade d-none"'),
        }.items():
            with self.subTest(name), self.assertRaises(plan.PageShape):
                self.read(page_html(9, panes=[bad, self.GOOD[1], self.GOOD[2]]))
        # ほかのタブの背景の画像・隠す class などは、タブ 1 の読み取りに関わらない。語の一部（aria-hidden・my-d-none）も禁止ではない
        other = self.GOOD[1].replace('<div class="mt-3">', '<div style="background-image:url(/x.png)" class="mt-3 d-none">')
        self.assertEqual(self.read(page_html(9, panes=[self.GOOD[0], other, self.GOOD[2]])), [1, 4, 7])
        near = self.GOOD[0].replace('<img ', '<img aria-hidden="true" class="img-fluid my-d-none" ')
        self.assertEqual(self.read(page_html(9, panes=[near, self.GOOD[1], self.GOOD[2]])), [1, 4, 7])

    def test_text_in_the_first_tab_is_not_read_so_that_a_notice_by_text_is_not_missed(self):
        for text in ("12/4〜1/3 の料金は店舗へお問い合わせください", "<b>休止</b>", "&#x4E2D;", "×", "<p>料</p><p>金</p>"):
            bad = self.GOOD[0].replace('<div class="mt-3">', f'<div class="mt-3">{text}')
            with self.subTest(text=text), self.assertRaises(plan.PageShape) as caught:
                self.read(page_html(9, panes=[bad, self.GOOD[1], self.GOOD[2]]))
            self.assertIn("文字があります", str(caught.exception))
        with self.assertRaises(plan.PageShape) as caught:
            self.read(page_html(9, panes=[self.GOOD[0].replace('<div class="mt-3">', '<div class="mt-3">あ' + "い" * 100), self.GOOD[1], self.GOOD[2]]))
        self.assertLessEqual(len(str(caught.exception)), 80)  # 文の先頭 60 字まで
        # ほかのタブの文字は読まない
        other = self.GOOD[1].replace('<div class="mt-3">', '<div class="mt-3">フリータイムは 3 時間')
        self.assertEqual(self.read(page_html(9, panes=[self.GOOD[0], other, self.GOOD[2]])), [1, 4, 7])

    def test_a_large_page_is_read_quickly(self):
        text = page_html(9, panes=self.GOOD, extra="<div class='x' data-a=\"'\">" * 20000 + "<p>" + "a < b " * 20000 + "</p>")
        started = time.time()
        self.assertEqual(self.read(text), [1, 4, 7])
        self.assertLess(time.time() - started, 5)


class MergeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.file = self.dir / "ocr.json"
        patcher = mock.patch.object(merge, "OCR_FILE", self.file)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.file.write_text(json.dumps({"schema_version": 1, "updated_at": 1, "shops": {
            "kan-1": {"chain": "カラオケ館", "key": "a" * 64, "reads": ["x", "y"], "checked_at": NOW - 30 * 86400},
            "kan-2": {"chain": "カラオケ館", "key": "b" * 64, "reads": ["x", "y"], "checked_at": NOW - 30 * 86400,
                      "latest_key": "b" * 64, "verified_at": NOW - 86400},
            "mn-1": {"chain": "まねきねこ", "key": "pdf#1", "reads": ["x"], "checked_at": NOW},
        }}), encoding="utf-8")

    def run_merge(self, checks: dict, *results: list) -> dict:
        args = ["merge.py"]
        if checks is not None:
            (self.dir / "checks.json").write_text(json.dumps(checks), encoding="utf-8")
            args += ["--checks", str(self.dir / "checks.json")]
        for number, result in enumerate(results):
            (self.dir / f"reads{number}.json").write_text(json.dumps(result), encoding="utf-8")
            args.append(str(self.dir / f"reads{number}.json"))
        with mock.patch.object(sys, "argv", args):
            merge.main()
        return json.loads(self.file.read_text(encoding="utf-8"))["shops"]

    def test_run_without_changed_images_still_records_the_check(self):
        shops = self.run_merge({"kan-1": {"key": "a" * 64, "at": NOW}, "kan-2": {"key": "c" * 64, "at": NOW}})
        self.assertEqual(shops["kan-1"]["latest_key"], "a" * 64)
        self.assertEqual(shops["kan-1"]["verified_at"], NOW)
        # 画像が変わった店は確かめた時刻を進めない（変換で外れる）
        self.assertEqual(shops["kan-2"]["latest_key"], "c" * 64)
        self.assertEqual(shops["kan-2"]["verified_at"], NOW - 86400)
        self.assertNotIn("latest_key", shops["mn-1"])

    def test_new_reads_are_verified_by_the_check_of_the_same_run(self):
        result = [{"id": "kan-2", "chain": "カラオケ館", "url": "u", "key": "c" * 64, "reads": ["p", "q"], "checked_at": NOW}]
        shops = self.run_merge({"kan-2": {"key": "c" * 64, "at": NOW - 600}}, result)
        self.assertEqual(shops["kan-2"]["reads"], ["p", "q"])
        self.assertEqual(shops["kan-2"]["latest_key"], "c" * 64)
        self.assertEqual(shops["kan-2"]["verified_at"], NOW - 600)

    def test_malformed_checks_are_ignored(self):
        shops = self.run_merge({"kan-1": {"key": "../x", "at": NOW}, "kan-2": {"key": "b" * 64, "at": "now"}})
        self.assertNotIn("latest_key", shops["kan-1"])
        self.assertEqual(shops["kan-2"]["verified_at"], NOW - 86400)

    def test_page_records_are_moved_to_the_shop(self):
        page = {"checked_at": NOW, "tabs": [1, 4, 7]}
        shops = self.run_merge({"kan-1": {"key": "a" * 64, "at": NOW, "page": page}, "kan-2": {"page": {"checked_at": NOW, "tabs": [0, 3, 6]}}})
        self.assertEqual(shops["kan-1"]["page"], page)
        self.assertEqual(shops["kan-1"]["verified_at"], NOW)
        # 画像の記録のない店（画像は間もなく確かめた）もページの記録だけ移す。画像の記録は触らない
        self.assertEqual(shops["kan-2"]["page"], {"checked_at": NOW, "tabs": [0, 3, 6]})
        self.assertEqual(shops["kan-2"]["verified_at"], NOW - 86400)
        self.assertNotIn("page", shops["mn-1"])

    def test_an_unreadable_page_replaces_the_previous_success(self):
        self.run_merge({"kan-1": {"page": {"checked_at": NOW - 86400, "tabs": [0, 3, 6]}}})
        shops = self.run_merge({"kan-1": {"page": {"checked_at": NOW, "error": "タブの入れ物が 1〜3 の順に 3 つありません（0 個）"}}})
        self.assertNotIn("tabs", shops["kan-1"]["page"])
        self.assertEqual(shops["kan-1"]["page"]["checked_at"], NOW)

    def test_a_run_without_a_page_record_keeps_the_previous_one_and_a_new_read_keeps_it_too(self):
        self.run_merge({"kan-2": {"page": {"checked_at": NOW - 86400, "tabs": [0, 3, 6]}}})
        shops = self.run_merge({"kan-2": {"key": "b" * 64, "at": NOW}})
        self.assertEqual(shops["kan-2"]["page"], {"checked_at": NOW - 86400, "tabs": [0, 3, 6]})
        result = [{"id": "kan-2", "chain": "カラオケ館", "url": "u", "key": "c" * 64, "reads": ["p", "q"], "checked_at": NOW}]
        shops = self.run_merge({"kan-2": {"key": "c" * 64, "at": NOW}}, result)
        self.assertEqual(shops["kan-2"]["reads"], ["p", "q"])
        self.assertEqual(shops["kan-2"]["page"], {"checked_at": NOW - 86400, "tabs": [0, 3, 6]})

    def test_malformed_page_records_are_ignored(self):
        bad = [None, "x", [], {}, {"checked_at": NOW}, {"tabs": [0, 3, 6]}, {"checked_at": 0, "tabs": [0, 3, 6]},
               {"checked_at": True, "tabs": [0, 3, 6]}, {"checked_at": NOW, "tabs": [0]}, {"checked_at": NOW, "tabs": list(range(9))}, {"checked_at": NOW, "tabs": [0, 3, "6"]},
               {"checked_at": NOW, "tabs": [0, 3, -6]}, {"checked_at": NOW, "tabs": [0, 3, True]}, {"checked_at": NOW, "error": ""},
               {"checked_at": NOW, "error": 5}, {"checked_at": NOW, "tabs": [0, 3, 6], "error": "x"}, {"checked_at": NOW, "tabs": [0, 3, 6], "x": 1}]
        for page in bad:
            with self.subTest(page=page):
                shops = self.run_merge({"kan-1": {"key": "a" * 64, "at": NOW, "page": page}})
                self.assertNotIn("page", shops["kan-1"])
                self.assertEqual(shops["kan-1"]["verified_at"], NOW)  # 画像の記録は、ページの記録とは別に使う

    def test_two_to_eight_tabs_are_kept_and_an_older_page_does_not_replace_a_newer_one(self):
        for tabs in ([0, 3], [1, 4, 7, 9], list(range(8))):
            shops = self.run_merge({"kan-1": {"page": {"checked_at": NOW, "tabs": tabs}}})
            self.assertEqual(shops["kan-1"]["page"]["tabs"], tabs)
        newer = {"checked_at": NOW, "tabs": [1, 4, 7]}
        self.run_merge({"kan-1": {"page": newer}})
        # 古い実行のやり直し（古い記録の移し直し）で、新しい記録を戻さない
        for older in ({"checked_at": NOW - 86400, "tabs": [0, 3, 6]}, {"checked_at": NOW - 86400, "error": "x"}):
            shops = self.run_merge({"kan-1": {"key": "a" * 64, "at": NOW - 86400, "page": older}})
            self.assertEqual(shops["kan-1"]["page"], newer)
        # 同じ時刻なら移す。形の違う今の記録（検査で外れたもの）は置き換える
        same = {"checked_at": NOW, "tabs": [0, 3, 6]}
        self.assertEqual(self.run_merge({"kan-1": {"page": same}})["kan-1"]["page"], same)
        shops = json.loads(self.file.read_text(encoding="utf-8"))
        shops["shops"]["kan-1"]["page"] = {"checked_at": "bad", "tabs": [1]}
        self.file.write_text(json.dumps(shops), encoding="utf-8")
        self.assertEqual(self.run_merge({"kan-1": {"page": {"checked_at": NOW - 5, "tabs": [0, 3, 6]}}})["kan-1"]["page"]["checked_at"], NOW - 5)

    def test_the_summary_line_counts_images_and_pages_separately(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.run_merge({"kan-1": {"key": "a" * 64, "at": NOW}, "kan-2": {"page": {"checked_at": NOW, "tabs": [0, 3, 6]}}})
        self.assertIn("1 kan images checked, 1 kan pages recorded", out.getvalue())

    def test_missing_checks_file_keeps_the_previous_record(self):
        with mock.patch.object(sys, "argv", ["merge.py", "--checks", str(self.dir / "none.json")]):
            merge.main()
        shops = json.loads(self.file.read_text(encoding="utf-8"))["shops"]
        self.assertEqual(shops["kan-2"]["verified_at"], NOW - 86400)


class ValidateTests(unittest.TestCase):
    def test_check_fields_are_validated(self):
        import validate_data as v

        base = {"chain": "カラオケ館", "reads": ["<table><tr><td>x</td></tr></table>"] * 2,
                "url": "https://karaokekan.net/shop2price/image/1/0"}
        for fields in ({}, {"latest_key": "a" * 64, "verified_at": NOW}, {"latest_key": "missing"}):
            issues = []
            v._ocr({**base, **fields}, None, "kan-1", issues)
            self.assertEqual(issues, [], fields)
        for fields in ({"latest_key": "../x"}, {"latest_key": 1}, {"verified_at": "now"}, {"verified_at": True}):
            issues = []
            v._ocr({**base, **fields}, None, "kan-1", issues)
            self.assertTrue(issues, fields)

    def test_page_record_is_validated(self):
        import validate_data as v

        base = {"chain": "カラオケ館", "reads": ["<table><tr><td>x</td></tr></table>"] * 2,
                "url": "https://karaokekan.net/shop2price/image/1/0"}
        for page in ({"checked_at": NOW, "tabs": [0, 3, 6]}, {"checked_at": NOW, "tabs": [2, 5, 8]}, {"checked_at": NOW, "tabs": [1, 4]}, {"checked_at": NOW, "tabs": list(range(8))}, {"checked_at": NOW, "error": "タブがありません"}):
            issues = []
            v._ocr({**base, "page": page}, None, "kan-1", issues)
            self.assertEqual(issues, [], page)
        for page in ("x", [], {}, {"checked_at": NOW}, {"checked_at": "now", "tabs": [0, 3, 6]}, {"checked_at": True, "tabs": [0, 3, 6]},
                     {"checked_at": NOW, "tabs": [0]}, {"checked_at": NOW, "tabs": list(range(9))}, {"checked_at": NOW, "tabs": [0, 3, "6"]}, {"checked_at": NOW, "error": ""},
                     {"checked_at": NOW, "error": "x" * 201},
                     {"checked_at": NOW, "tabs": [0, 3, 6], "error": "x"}):
            issues = []
            v._ocr({**base, "page": page}, None, "kan-1", issues)
            self.assertTrue(issues, page)


class WorkflowTests(unittest.TestCase):
    def test_publish_runs_even_when_no_image_changed(self):
        text = (ROOT / ".github" / "workflows" / "ocr.yml").read_text(encoding="utf-8")
        publish = text.split("\n  publish:", 1)[1].split("\n  monitor:", 1)[0]
        condition = next(line for line in publish.splitlines() if line.strip().startswith("if:"))
        self.assertIn("always()", condition)
        self.assertIn("needs.plan.result == 'success'", condition)
        self.assertNotIn("shards", condition)
        self.assertIn("--checks checks/kan_checks.json", publish)
        self.assertIn("name: checks", text.split("\n  read:", 1)[0])


if __name__ == "__main__":
    unittest.main()
