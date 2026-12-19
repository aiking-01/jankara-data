#!/usr/bin/env python3
"""ジャンカラ各店の料金表を取得して data/ に保存する。

https://jankara.ne.jp/shop/<number>/ の <number> を 1 から順に試し、
200 が返った店舗の料金を保存する。店舗番号は連番ではないため、
見つからない番号が --stop-after 回続いた時点で走査を終える。
料金が前回と変わった店舗には changed_at を記録する。

公式サイトに止められたとき（403・429・503。site_stop.py）:
- 429・503 は 1 回で止める（読み直さない）。店のページの 403 は、その店の失敗にして、別々の店で続けて 3 店になったとき
  止められたとみなす（site_stop.Streak）。止められたら、その回の残りの番号を取らず、取れた店だけを保存し、
  source/prices.json の最上位の stopped に記録して、2 日（続けば 7 日・30 日）は 1 回も通信せずに終わる。
- 500・502・504 と通信の例外は、今までどおり読み直す。

使い方:
    python update_prices.py                 # 全店更新
    python update_prices.py --start 100 --end 110 --dry-run
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests

import crawl_plan
import site_stop
from jankara_periods import UNREAD_DAYS, current_period, tables_for_day  # noqa: F401  (for_publish は publish.py が使う)
from bs4 import BeautifulSoup, NavigableString

BASE_URL = "https://jankara.ne.jp/shop/{}/"
USER_AGENT = "jankara-price-navi/1.0 (personal price comparison)"
DATA_DIR = Path(__file__).resolve().parents[1] / "source"
SCHEMA_VERSION = 1
# 有効な店舗数・料金セル数が前回からこの割合を下回ったら、サイト変更とみなして保存しない
MIN_SHOP_RATIO = 0.95
MIN_PRICE_RATIO = 0.90
# この回数の全巡回で連続して消えていたら閉店扱いにする
CLOSED_AFTER_MISSES = 3
RETRIES = 3
SOURCE = "source/prices.json"  # crawl_plan・seen.py が使う名前
ALERT_WORDS = re.compile("特別料金|年末年始|お盆|GW|ゴールデンウィーク|繁忙|特定日")
# 特別料金の期間を言う文に続けて書かれる「N 月 M 日以降は通常料金です」も残す（v3 の変換が期間を読む）
RESUME_SENTENCE = re.compile(r"\d{1,2}月\d{1,2}日.*通常料金")
# 店のページの「全プランでソフトドリンクが無料飲み放題となっております。ルーム料金のみでご利用いただける…」。
# v3 の変換（scripts/v3/jankara.mjs）が、この文のある店をドリンクバー込み・注文の義務なしにする（jankara/docs/report/07-drink-display.md §5）
SOFT_DRINK_SENTENCE = re.compile("全プランでソフトドリンクが無料飲み放題")
# 料金比較に関わる項目。ここが変わったら「料金変更」とみなす
PRICE_KEYS = ("regular", "solo", "period_tables")


class PageError(Exception):
    """200 が返ったのに店舗ページではなかった（メンテナンス画面など）。"""


class Throttled(Exception):
    """店のページが 429・503。読み直さず、その回の残りを取らない（site_stop.py）。status は "HTTP 429" など。"""

    def __init__(self, status: str):
        super().__init__(status)
        self.status = status


class Forbidden(requests.HTTPError):
    """店のページが 403。その店の失敗にして、別々の店で続いたときだけ止められたとみなす（site_stop.Streak）。"""


class Stopped(Exception):
    """この回の残りを取らずに終える。status が "HTTP 403" などなら公式サイトに止められた（記録を書く）。
    None なら 403 が 1 回の上限に達しただけ（記録は書かない）。そこまでの結果と、取らなかった番号（numbers を使った回）を持つ。"""

    def __init__(self, status: str | None, shops: dict, failed: list, missing: list, unreached: list):
        super().__init__(status or "403 が上限に達した")
        self.status, self.shops, self.failed, self.missing, self.unreached = status, shops, failed, missing, unreached


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\xa0", " ")).strip()


def own_text(tag) -> str:
    """子要素を除いた、タグ直下の最初の文字列。"""
    for text in tag.find_all(string=True, recursive=False):
        if text.strip():
            return clean(text)
    return ""


def parse_price(cell) -> int | None:
    digits = re.sub(r"\D", "", cell.get_text())
    return int(digits) if digits else None


def parse_table(table) -> dict:
    title = table.select_one("th.price_title")
    band = own_text(title) if title else ""
    if not band and title:
        band = clean(title.get_text(" ").split("ドリンク")[0])
    customers = [clean(th.get_text()) for th in table.select("th.attribute")]
    if not customers or len(customers) != len(set(customers)):
        raise PageError("料金表の区分見出しが欠損または重複しています")

    plans = []
    plan = None
    for row in table.find_all("tr"):
        if "price_name" in (row.get("class") or []):
            continue
        time_cell = row.find("td", class_="price_time")
        if time_cell:
            notes = [clean(p.get_text()) for p in time_cell.find_all("p")]
            plan = {
                "name": own_text(time_cell),
                "hours": next((n for n in notes if not n.startswith("最終受付")), ""),
                "last_entry": next(
                    (n.replace("最終受付", "").strip() for n in notes if n.startswith("最終受付")),
                    "",
                ),
                "days": [],
            }
            plans.append(plan)
        cells = row.find_all("td", class_="price")
        if plan is None or not cells:
            continue
        if len(cells) != len(customers):
            raise PageError(f"料金表の列数が不一致: {len(customers)} 区分 / {len(cells)} 金額")
        day = row.find("td", class_=["wd", "hd"])
        label = clean(day.get_text()) if day else "全日"
        if not label:
            # 曜日の欄が空の行（2026-12 のなんば本店・四条大宮駅前店の 1 名様の表「夕方フリータイム」の 2 行目）。
            # どの曜日の金額か公式のページから決まらないので、行を読まずにプランに印を付ける（UNREAD_DAYS。曜日を推測で埋めない）
            plan[UNREAD_DAYS] = plan.get(UNREAD_DAYS, 0) + 1
            continue
        plan["days"].append({"day": label, "prices": dict(zip(customers, map(parse_price, cells)))})

    area = table.find_parent(class_="price_table_area")
    note = area.find("p", class_="price_note") if area else None
    return {
        "band": band,
        "customers": customers,
        "plans": plans,
        "note": clean(note.get_text()) if note else "",
    }


def parse_sjk_table(section) -> dict:
    """スーパージャンカラの料金表。<table> ではなく div で組まれている。"""
    title = section.select_one(".sjkprice__header--title")
    customers = [clean(div.get_text()) for div in
                 section.select_one(".sjkprice__wrapper--header").select(".sjkprice__header")]

    plans = []
    for course in section.select(".sjkprice__wrapper--course"):
        cell = course.select_one(".sjkprice__cell--course")
        hours, _, last_entry = " ".join(clean(p.get_text()) for p in cell.find_all("p")).partition("最終受付")
        days = [clean(d.get_text()) for d in course.select(
            ".sjkprice__cell--blue, .sjkprice__cell--pink")]
        price_row = course.find_next_sibling(class_="sjkprice__wrapper--price")
        if price_row is None or not customers or not days:
            raise PageError("スーパージャンカラの料金表の見出し・金額がありません")
        prices = list(map(parse_price, price_row.select(".sjkprice__cell--price")))
        if len(prices) != len(days) * len(customers):
            raise PageError(f"スーパージャンカラの列数が不一致: 予想 {len(days) * len(customers)} / 実際 {len(prices)}")
        plan = {
            "name": own_text(cell),
            "hours": hours.strip(),
            "last_entry": last_entry.strip(),
            "days": [
                {
                    "day": day,
                    "prices": dict(zip(customers, prices[i * len(customers):])),
                }
                for i, day in enumerate(days) if day
            ],
        }
        if "" in days:  # 曜日の欄が空の列は読まずに印を付ける（parse_table と同じ）
            plan[UNREAD_DAYS] = days.count("")
        plans.append(plan)

    note = section.find("p", class_="price_note")
    return {
        "band": clean(title.get_text()).split(" ")[0] if title else "",
        "customers": customers,
        "plans": plans,
        "note": clean(note.get_text()) if note else "",
    }


PERIOD_CONTENT_CLASSES = ["PriceTab-content", "HitokaraPriceTab-content"]
PERIOD_LABEL = re.compile(r"^\s*(?:(\d{1,2})/(\d{1,2}))?\s*(?:[〜～~\-]\s*(\d{1,2})/(\d{1,2}))?\s*(まで|から|以降)?\s*の(?:1名様)?料金\s*$")
JST = timezone(timedelta(hours=9))


def jst_today() -> date:
    return datetime.now(JST).date()


def near_date(month: int, day: int, today: date) -> date:
    """年の書かれていない月日を、今日に最も近い年の日付にする。"""
    candidates = []
    for year in (today.year - 1, today.year, today.year + 1):
        try:
            candidates.append(date(year, month, day))
        except ValueError:
            continue
    if not candidates:
        raise PageError(f"料金の期間タブの日付が読めません: {month}/{day}")
    return min(candidates, key=lambda d: abs((d - today).days))


def parse_period_label(label: str, today: date) -> dict:
    """「12/3まで の料金」「12/4〜12/17 の料金」「12/18〜1/3 の1名様料金」を開始日・終了日にする。

    読めない書き方はその店を読まない（PageError）。期間を推測しない。
    """
    m = PERIOD_LABEL.match(label)
    if not m or not (m.group(1) or m.group(3)):
        raise PageError(f"料金の期間タブの見出しが読めません: {label!r}")
    m1, d1, m2, d2, suffix = m.groups()
    start = end = None
    if m1 and m2:
        if suffix:
            raise PageError(f"料金の期間タブの見出しが読めません: {label!r}")
        start = near_date(int(m1), int(d1), today)
        end = date(start.year, int(m2), int(d2))
        if end < start:
            end = date(start.year + 1, int(m2), int(d2))
    elif m1 and suffix == "まで":
        end = near_date(int(m1), int(d1), today)
    elif m1 and suffix in ("から", "以降"):
        start = near_date(int(m1), int(d1), today)
    else:
        raise PageError(f"料金の期間タブの見出しが読めません: {label!r}")
    return {"label": clean(label), "from": start.isoformat() if start else None,
            "to": end.isoformat() if end else None}


# 表らしいものの印: <table>・スーパージャンカラの表の部品（class が sjkprice で始まる）・金額の文字（「330円」「¥330」）
PRICE_TEXT = re.compile(r"\d[\d,]*\s*円|[¥￥]\s*\d")


def _tab_tables(content) -> list[dict]:
    """期間タブ（通常・1 名様）の中の料金表。<table class="price_table"> の後に div.sjkprice を並べる"""
    return ([parse_table(t) for t in content.select("table.price_table")]
            + [parse_sjk_table(s) for s in content.select("div.sjkprice")])


def _looks_like_price_table(content) -> bool:
    """タブの中に、読めなかった表らしいものがあるか（静的なページで空の後のタブは False）"""
    if content.find("table") or content.find(class_=re.compile(r"^sjkprice")):
        return True
    return bool(PRICE_TEXT.search(content.get_text(" ", strip=True)))


def parse_period_tabs(soup, today: date) -> list[dict] | None:
    """期間ごとの料金タブを読む。通常料金のタブ（.PriceTab）と 1 名様のタブ（.HitokaraPriceTab）を
    見出しの期間で合わせる。タブがなければ None。中身が空のタブは「その期間の表なし」（空のリスト）。"""
    buttons = soup.select(".PriceTabs .PriceTab")
    if not buttons:
        if soup.select(".PriceTab-content, .HitokaraPriceTab-content"):
            raise PageError("料金の期間タブの見出しがありません")
        return None
    periods = []
    for button in buttons:
        content = soup.find(id=button.get("data-tab") or "")
        if content is None or "PriceTab-content" not in (content.get("class") or []):
            raise PageError(f"料金の期間タブの中身がありません: {button.get_text(' ', strip=True)!r}")
        period = parse_period_label(button.get_text(" ", strip=True), today)
        # スーパージャンカラの表（div.sjkprice）もタブの中にある。タブの外と同じく <table> の後に並べる。
        # 期間タブを読むようになった取得から、スーパージャンカラのタブがある店の v2 の regular は、3 つのタブの表を並べた 12 表から
        # 今日の期間の 4 表に変わる（--repair で外されていた店も戻る）。v2 の出力を変えないのは「同じ元データなら」の約束で、
        # この変化は取得の直しによる意図したもの（CJ-05。tests/test_jankara_periods.py の test_super_jankara_tables_are_read_per_tab）。
        # なおタブの中身は、ページを開いた後にスクリプトが読み込む。静的な HTML では、どのタブの入れ物にも取得した時点の期間の表が
        # 入っているので、v3 の変換は取得した日を含むタブの期間だけに表を置き、ほかは "?" にする（CJ-01・FIXCONV-02。live_tab）。
        # 取得した日がタブの初日なら、表がまだ前の期間のことがあるので、どのタブにも置かない（G1-conv-01）。
        # v2 は今までどおり、その日の期間のタブの表を使う
        period["regular"] = _tab_tables(content)
        period["solo"] = []
        periods.append(period)
    solo_buttons = soup.select(".HitokaraPriceTabs .HitokaraPriceTab")
    solo_contents = soup.select(".HitokaraPriceTab-content")
    if len(solo_buttons) != len(solo_contents):
        raise PageError("1 名様料金の期間タブの見出しと中身の数が合いません")
    by_range = {(p["from"], p["to"]): p for p in periods}
    for button, content in zip(solo_buttons, solo_contents):
        span = parse_period_label(button.get_text(" ", strip=True), today)
        period = by_range.get((span["from"], span["to"]))
        if period is None:
            raise PageError(f"1 名様料金の期間が通常料金の期間と合いません: {span['label']!r}")
        # 1 名様のタブにもスーパージャンカラの表（div.sjkprice）を読む（CJ-04）。表らしいものがあるのに 1 つも読めないタブは、
        # 「1 名様の表なし」と区別できるよう solo_unread を付ける（v3 の変換はその期間の 1 名様を "?" にする。v2 は period_tables ごと外す）
        period["solo"] = _tab_tables(content)
        if not period["solo"] and _looks_like_price_table(content):
            period["solo_unread"] = True
    spans = sorted(periods, key=lambda p: (p["from"] or "", p["to"] or "9999"))
    for a, b in zip(spans, spans[1:]):
        if a["to"] is None or b["from"] is None or a["to"] >= b["from"]:
            raise PageError("料金の期間タブの期間が重なっているか、終わりがありません")
    return spans


# 「…料金を適用」「…料金を実施」の告知（ALERT_WORDS に無い名前の特別料金も残す。v3 の変換が期間を読む）
APPLY_SENTENCE = re.compile(r"料金を(?:適用|実施)")
# 料金の欄の中で、特別料金の告知が書かれる欄（今の公式ページの「例外店舗」の欄）。この欄の文は語にかかわらず残す
NOTICE_BOX_CLASS = "price-special__txt"
# 文の塊の境になる要素。これ以外（<br>・<span>・<strong> など）は文の途中に入っても文を切らない
BLOCK_TAGS = {"address", "article", "aside", "blockquote", "dd", "div", "dl", "dt", "figure", "footer", "form",
              "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main", "nav", "ol", "p", "section", "ul"}


def _block_texts(section) -> list[tuple[str, bool]]:
    """料金の欄の文字を、塊（div・p・li など）ごとにつないだ (文字, 告知の欄の中か) の並び。

    <br>・<span> などは文を切らない（文字の間の空白も除く）。読点（、）で終わる塊は、次の塊とつなぐ
    （「12月の金土日、</div><div>12月21日～…」の後ろだけを読まない）。"""
    blocks: list[list] = []
    current = None
    for text in section.find_all(string=True):
        if type(text) is not NavigableString or not text.strip():
            continue  # コメント・CDATA など
        block = next((parent for parent in text.parents if parent is section or parent.name in BLOCK_TAGS), section)
        if block is not current:
            current = block
            in_box = any(NOTICE_BOX_CLASS in (parent.get("class") or []) for parent in [block, *block.parents]
                         if getattr(parent, "get", None))
            blocks.append(["", in_box])
        blocks[-1][0] += re.sub(r"\s+", "", text.replace("\xa0", " "))
    joined: list[tuple[str, bool]] = []
    for text, in_box in blocks:
        if joined and re.search(r"[、，,]$", joined[-1][0]):
            joined[-1] = (joined[-1][0] + text, joined[-1][1] or in_box)
        else:
            joined.append((text, in_box))
    return joined


def alert_sentences(section) -> list[str]:
    """料金表の外に書かれた特別料金の告知の文（「12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。」など）。

    alerts は語だけで、期間の日付が残らない。v3 の変換（scripts/v3/jankara.mjs）が日付を読めるよう、原文を残す。
    ALERT_WORDS を含む文・「…料金を適用」の文・日付つきの「通常料金」の文と、告知の欄の文すべて（料金の語の無い
    「12月24日はフリータイムを休止」なども）を、出てきた順に重複なく返す。長さでは落とさない（CONV2-01。落とすと v3 の
    変換が「告知なし」と区別できない）。どの文を期間として読み、どれを店の不明にするかは v3 の変換（readSeasons）が決める。
    """
    sentences: list[str] = []
    for text, in_box in _block_texts(section):
        for sentence in re.split(r"(?<=。)", text):
            sentence = sentence.strip()
            if not sentence or sentence in sentences:
                continue
            if (in_box or ALERT_WORDS.search(sentence) or RESUME_SENTENCE.search(sentence)
                    or APPLY_SENTENCE.search(sentence)):
                sentences.append(sentence)
    return sentences


def alert_words_outside(soup, section) -> bool:
    """料金の欄の外（コメント・script・style を除く）に告知の語があるか。告知が欄の外に移った疑い"""
    for text in soup.find_all(string=ALERT_WORDS):
        if type(text) is not NavigableString or text.parent.name in ("script", "style", "noscript", "title"):
            continue
        if section is None or section not in text.parents:
            return True
    return False


def parse_shop(number: int, html: str, today: date | None = None) -> dict:
    today = today or jst_today()
    soup = BeautifulSoup(html, "html.parser")
    heading = soup.select_one("h1.shopinfo__heading")
    address = soup.select_one("address.shopinfo__detail-address")
    hours = soup.select_one("i.fa-clock-o")
    hours = hours.find_next("p") if hours else None

    prefecture = street = ""
    lat = lng = None
    # 構造化データが 2 つある店がある（西中洲店: 1 つ目の streetAddress は都道府県と市区町村がない）。
    # 都道府県から始まる住所を優先し、なければ都道府県・市区町村を前に付ける
    found = []
    for script in soup.find_all("script", type="application/ld+json"):
        try:
            info = json.loads(script.string or "")
        except json.JSONDecodeError:
            continue
        if isinstance(info, dict) and isinstance(info.get("address"), dict):
            found.append(info)
    if found:
        best = next((i for i in found if i["address"].get("addressRegion")
                     and i["address"].get("streetAddress", "").startswith(i["address"]["addressRegion"])),
                    found[0])
        prefecture = best["address"].get("addressRegion", "")
        street = best["address"].get("streetAddress", "")
        locality = best["address"].get("addressLocality", "")
        if prefecture and not street.startswith(prefecture):
            street = prefecture + ("" if street.startswith(locality) else locality) + street
        geo = next((i.get("geo") for i in [best] + found if i.get("geo")), None) or {}
        lat, lng = geo.get("latitude"), geo.get("longitude")

    access = ""
    if address:
        lines = [clean(s) for s in address.stripped_strings]
        access = lines[-1] if len(lines) >= 3 else ""

    # 空白を除いて探す（文の途中に <br> や改行が入っても読めるように）。表や告知の処理で soup を変える前に読む
    soft_drink_included = bool(SOFT_DRINK_SENTENCE.search(re.sub(r"\s+", "", soup.get_text())))

    periods = parse_period_tabs(soup, today)
    regular, solo = [], []
    for table in soup.select("table.price_table"):
        if periods is not None and table.find_parent(class_=PERIOD_CONTENT_CLASSES):
            continue  # 期間タブの中の表は periods に入れた。今日の期間の表を下で regular / solo にする
        target = solo if table.find_parent(id="price-special") else regular
        target.append(parse_table(table))
    regular.extend(parse_sjk_table(section) for section in soup.select("div.sjkprice")
                   if periods is None or not section.find_parent(class_=PERIOD_CONTENT_CLASSES))
    unperiod = None
    if periods is not None:
        current = current_period(periods, today)
        if current is None:
            raise PageError("料金の期間タブに今日を含む期間がありません")
        unperiod = {"regular": regular, "solo": solo}
        regular, solo, _ = tables_for_day(periods, unperiod, today)

    # 料金表の外に書かれた特別料金の告知を拾う（表は解析済みなので取り除く）
    # alert_texts が None の店は、告知を読めていない（料金の欄が無い・告知の語が欄の外にある）。
    # v3 の変換は「告知なし」とせず、店を不明にする。v2 の alerts は今までどおり料金の欄の中だけ
    alerts = []
    alert_texts: list[str] | None = None
    section = soup.find(id="price")
    if section:
        for tag in section.find_all(["style", "script", "table"]):
            tag.decompose()
        alerts = sorted(set(ALERT_WORDS.findall(section.get_text())))
        alert_texts = alert_sentences(section)
    if alert_words_outside(soup, section):
        alert_texts = None

    return {
        "id": number,
        "name": clean(heading.get_text()) if heading else "",
        "url": BASE_URL.format(number),
        "prefecture": prefecture,
        "address": street,
        "access": access,
        "hours": clean(hours.get_text()) if hours else "",
        "lat": lat,
        "lng": lng,
        "alerts": alerts,
        # 告知の原文（期間の日付は v3 の変換が読む）。読めていなければ None。配信 v2 では外す
        "alert_texts": alert_texts,
        # 「全プランでソフトドリンクが無料飲み放題」の文があるか（v3 の変換が読む）。配信 v2 では外す
        "soft_drink_included": soft_drink_included,
        "regular": regular,
        "solo": solo,
        # 期間ごとの料金タブ（「12/3まで」「12/4〜12/17」など）。タブのない店は None。
        # regular / solo は今日を含む期間の表（古いアプリ向け）。配信 v2 では外す
        "period_tables": periods,
        # 期間タブの外にある表（スーパージャンカラの表など）。期間タブのない店は None
        "unperiod_tables": unperiod,
    }


offline = False  # True なら通信しない（待っているあいだの --cache-dir の実行。キャッシュにある番号だけ読む）


def fetch(session: requests.Session, number: int, cache_dir: Path | None,
          timeout: int = 30, retries: int = RETRIES) -> str | None:
    """店舗の HTML を返す。店舗が無ければ None、通信失敗なら例外。429・503 は Throttled、403 は Forbidden（どちらも読み直さない）。
    500・502・504 と通信の例外は retries 回まで読み直す。"""
    cached = cache_dir / f"{number}.html" if cache_dir else None
    if cached and cached.exists():
        return cached.read_text(encoding="utf-8")
    missing = cached.with_suffix(".missing") if cached else None
    if missing and missing.exists():
        return None
    if offline:
        # 公式サイトに止められて待っているあいだの調整用の実行（--cache-dir）。キャッシュに無い番号は取りに行かない
        raise requests.ConnectionError(f"{number}: 公式サイトに止められて待っているあいだなので、キャッシュに無い番号は取りに行きません")

    url = BASE_URL.format(number)
    attempt = 0
    while attempt < retries:
        try:
            # 休止番号は 302 で店舗検索へ飛ぶので、リダイレクトは追わない
            response = session.get(url, timeout=timeout, allow_redirects=False)
        except requests.RequestException:
            if attempt == retries - 1:
                raise
        else:
            if response.status_code in (429, 503):
                raise Throttled(f"HTTP {response.status_code}")
            if response.status_code < 500:
                break
            if attempt == retries - 1:
                response.raise_for_status()
        time.sleep(5 * (attempt + 1))
        attempt += 1

    if response.status_code in (301, 302, 303, 307, 308, 404, 410):
        if missing:
            missing.touch()
        return None
    if response.status_code == 403:
        raise Forbidden("HTTP 403")
    if response.status_code != 200:  # 403 などを未使用番号と誤認すると閉店扱いになる
        raise requests.HTTPError(f"HTTP {response.status_code}")
    response.encoding = "utf-8"
    if cached:
        cached.write_text(response.text, encoding="utf-8")
    return response.text


def load_previous() -> dict[int, dict]:
    path = DATA_DIR / "prices.json"
    if not path.exists():
        return {}
    return {shop["id"]: shop for shop in json.loads(path.read_text(encoding="utf-8"))["shops"]}


def now_epoch() -> int:
    return int(time.time())


def stored_stop():
    """元データの最上位の stopped（site_stop.py）。まだ読む前の値（site_stop.read で形を確かめる）。"""
    try:
        return json.loads((DATA_DIR / "prices.json").read_text(encoding="utf-8")).get("stopped")
    except (OSError, ValueError, AttributeError):
        return None


def unrepeated(tables: list) -> list:
    """同じ表の並びが k 回繰り返されていれば 1 回分にする。

    2026-11-27〜11-30 の取得は、期間タブ（「12/3まで」「12/4〜12/17」…）の表をすべて並べ、全店で 3 重になっていた。
    直した読み取り（今日を含む期間の表だけ）と件数を比べるとき、繰り返しの分を「料金が大量に消えた」とみなさない。
    """
    n = len(tables)
    for size in range(1, n // 2 + 1):
        if n % size == 0 and all(tables[i:i + size] == tables[:size] for i in range(size, n, size)):
            return tables[:size]
    return tables


def count_prices(shop: dict) -> int:
    return sum(
        1
        for table in unrepeated(shop["regular"]) + unrepeated(shop["solo"])
        for plan in table["plans"]
        for day in plan["days"]
        for price in day["prices"].values()
        if price is not None
    )


def is_valid(shop: dict) -> bool:
    """店舗名・位置情報があり、通常料金が 1 つでも読めている。"""
    has_regular_price = any(
        price is not None
        for table in shop["regular"]
        for plan in table["plans"]
        for day in plan["days"]
        for price in day["prices"].values()
    )
    return bool(shop["name"] and shop["lat"] and shop["lng"] and has_regular_price)


def stamp(shop: dict, previous: dict | None, checked_at: int) -> bool:
    """確認日時と料金変更日時を記録し、料金が変わったかを返す。"""
    changed = bool(previous) and any(shop.get(k) != previous.get(k) for k in PRICE_KEYS)
    shop["checked_at"] = checked_at
    shop["changed_at"] = checked_at if changed else (previous or {}).get("changed_at", 0)
    shop["missing_strike"] = 0
    shop["closed"] = False
    return changed


def parse_page(number: int, html: str) -> dict:
    shop = parse_shop(number, html)
    if not is_valid(shop):
        raise PageError(f"{number}: 店舗ページとして解析できません")
    return shop


def newer(candidate: dict, current: dict | None, now: int) -> bool:
    """checked_at が新しい方を残す。端末時刻の異常で未来になった値は信用しない。"""
    if current is None:
        return True
    current_at = current.get("checked_at", 0)
    if current_at > now + 3600:
        return True
    return candidate.get("checked_at", 0) >= current_at


def write_atomic(path: Path, text: str) -> None:
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(text, encoding="utf-8", newline="")
    os.replace(temp, path)


def csv_rows(shops: list[dict]):
    yield ["店舗番号", "店舗名", "都道府県", "料金種別", "時間帯", "プラン", "利用時間",
           "最終受付", "曜日", "区分", "料金(税込)"]
    for shop in shops:
        for kind, tables in (("通常", shop["regular"]), ("1名", shop["solo"])):
            for table in tables:
                for plan in table["plans"]:
                    for day in plan["days"]:
                        for customer, price in day["prices"].items():
                            yield [shop["id"], shop["name"], shop["prefecture"], kind,
                                   table["band"], plan["name"], plan["hours"],
                                   plan["last_entry"], day["day"], customer,
                                   "" if price is None else price]


def save(shops: list[dict], updated_at: int, stopped: dict | None = None) -> None:
    """stopped は止められた記録（site_stop.py）。最上位の stopped（shops の前）に書く。None なら欄は付けない。"""
    DATA_DIR.mkdir(exist_ok=True)
    payload = json.dumps(site_stop.place({"schema_version": SCHEMA_VERSION, "updated_at": updated_at, "shops": shops}, stopped),
                         ensure_ascii=False, separators=(",", ":"))
    write_atomic(DATA_DIR / "prices.json", payload)

    temp = DATA_DIR / "prices.csv.tmp"
    with temp.open("w", encoding="utf-8-sig", newline="") as file:  # Excel 向けに BOM 付き
        csv.writer(file).writerows(csv_rows(shops))
    os.replace(temp, DATA_DIR / "prices.csv")


# 番号を 1 から順に全部読むのは週 1 回（日曜、UTC）。新しい店と閉店はこの日に見つける
FULL_SWEEP_WEEKDAY = 6


def _jst_day(epoch) -> date | None:
    if isinstance(epoch, int) and not isinstance(epoch, bool) and epoch > 0:
        return datetime.fromtimestamp(epoch, JST).date()
    return None


def _iso_day(text) -> date | None:
    try:
        return date.fromisoformat(text) if isinstance(text, str) else None
    except ValueError:
        return None


def live_tab(shop: dict) -> tuple[int, str | None]:
    """記録の静的な表が本物として当たる期間タブの番号と、当たらない理由。v3 の変換（scripts/v3/jankara.mjs の liveTabIndex と
    pricedRow）と同じ決まり（tests/test_update_prices.py の SameRuleAsTheConverter が、同じ記録の組で変換の結果と比べる）。

    店のページの静的な HTML では、どのタブの入れ物にも「取得した時点の期間」の表が入っている（タブの表が互いに違う記録も同じ扱い）。
    本物は取得した日（checked_at の日本時間の日）を含むタブ（無ければ -1 と "out-of-range"）。そのタブの初日に取った記録は、表がまだ
    前の期間のままのことがある（2026-12-04 は 05:10 の取得で前の表、10:50 で新しい表）ので、どのタブにも当たらない（-1 と
    "first-day"。G1-conv-01）。そのタブの表が空なら（番号と "empty"）。期間タブが無い・どのタブにも表が無い・checked_at が無い記録は (-1, "no-tabs")"""
    tabs = shop.get("period_tables") or []
    day = _jst_day(shop.get("checked_at"))
    if not any(tab.get("regular") for tab in tabs) or day is None:
        return -1, "no-tabs"
    for index, tab in enumerate(tabs):
        start, end = _iso_day(tab.get("from")), _iso_day(tab.get("to"))
        if (start is None or start <= day) and (end is None or day <= end):
            if start == day:
                return -1, "first-day"
            return index, (None if tab.get("regular") else "empty")
    return -1, "out-of-range"


def tables_stale_from(shop: dict) -> date | None:
    """記録の本物の表が当たる期間の、次の日（その日から今の記録では料金が "?" になる）。当たり続ける・期間タブが無い店は None。

    取得した日を含むタブ（live_tab）があれば、その終わりの翌日。どのタブにも当たらない記録（取得した日がタブの初日・どのタブにも
    入らない・そのタブが空）は、取得した日。取り直しの順を決めるだけに使う（v2 の公開・v3 の変換はこれを読まない）"""
    index, why = live_tab(shop)
    if why == "no-tabs":
        return None
    if why is not None:
        return _jst_day(shop.get("checked_at"))
    end = _iso_day((shop.get("period_tables") or [])[index].get("to"))
    return None if end is None else end + timedelta(days=1)


def prefer_before(shop: dict | None, now: int) -> int | None:
    """取り直しで先に選ぶ店なら、その印の期限（この時刻より前に確かめた店だけを先にする）。FIXCONV-02・G1-conv-01。

    記録の本物の表が今日を含まない店を、割り当ての中で先に取る。ただし期間の初日（tables_stale_from が今日）は先にしない:
    初日の朝の取得は、公式の静的な表がまだ前の期間のことがあるので、取っても必ず不明になる（変換は初日の記録に表を置かない）。
    翌日からは、初日の翌日の 0 時（日本時間）より前に確かめた店（初日に取った店も）を先にする。それより後に一度確かめれば
    初日ではない記録になって表が当たるので、同じ店が割り当てを使い続けない（中身が前回と同じ店も、表を置けるタブが変わり、
    公式の表が切り替わった証拠があれば、select_changes.py が確認日時を戻さない。tabs_moved。証拠が無いうちは戻るが、
    確かめた日時は seen.json に残るので、同じ店を毎回は取り直さない）。取得した日がどのタブにも入らない記録・その日のタブが
    空の記録は、取り直しても直らないことが多い（公式のタブがまだ無い・空）ので先にしない（ふつうの古い順に任せる。G1-conv-05）"""
    shop = shop or {}
    if live_tab(shop)[1] in ("out-of-range", "empty"):
        return None
    stale = tables_stale_from(shop)
    today = datetime.fromtimestamp(now, JST).date()
    if stale is None or stale >= today:
        return None
    nextday = datetime.combine(stale + timedelta(days=1), datetime.min.time(), JST)
    return int(nextday.timestamp())


def numbers_today(previous: dict[int, dict], now: int, site: dict | None = None) -> list[int] | None:
    """今回読む店の番号。番号を順に全部読む日は None。

    ほかの日は、営業中の既知の店を 3 日に 1 回、古い順に読む（crawl_plan.py）。公式サイトへの
    リクエストを抑えるためで、料金はめったに変わらない。ただし、記録の表が今日の期間に当たらない店（期間タブの境を過ぎた店）は、
    境の翌日から、1 日の割り当ての中で先に読む（prefer_before。割り当ての数は変えない。FIXCONV-02）。境では全店が同時に当たるので、
    この順は境の後に全店がそろう日（境から 3 日目）を早めない。初日に取って不明になった店を、取っていない店より後に回すだけ。

    公式サイトに止められた後（site は止められた記録。待ちが明けても最後に止められてから site_stop.FORGET のあいだ）は、番号を順に全部読む
    日（日曜・CRAWL_ALL=1）にせず、1 回に読む店を site_stop.quota までにする（crawl_plan.due の limit は CRAWL_ALL=1 のときも効く）。"""
    limited = site_stop.recent(site, now)
    if not previous or (not limited and (os.environ.get("CRAWL_ALL") == "1" or time.gmtime(now).tm_wday == FULL_SWEEP_WEEKDAY)):
        return None
    known = [number for number, shop in previous.items() if not shop.get("closed")]
    return crawl_plan.due(known, previous.get, SOURCE, now,
                          prefer_before=lambda number: prefer_before(previous.get(number), now),
                          limit=site_stop.quota(site, now, len(known)),
                          # 前から失敗している店は後ろに回す。due は古い順なので、取れないままの店ほど先頭に来る。403 を返し続ける店が先頭に
                          # 3 店並ぶと、その回の最初の成功より前に数えられ、チェーン全体を止めてしまう（site_stop.Streak）
                          failing_last=True)


def sweep(start: int = 1, end: int = 2000, stop_after: int = 60, delay: float = 1.0,
          cache_dir: Path | None = None, log=print,
          on_progress=None, numbers: list[int] | None = None,
          forbidden: site_stop.Streak | None = None) -> tuple[dict[int, dict], list[int], list[int]]:
    """番号を順に取得し、(店舗, 取得失敗の番号, 未使用の番号) を返す。numbers を渡すとその番号だけを読む。

    429・503 は 1 回で、店のページの 403 は別々の店で続いたとき（forbidden。site_stop.Streak）、残りを取らずに Stopped で返す
    （そこまでの結果を持つ）。1 回の 403 が上限に達したときも Stopped（status は None）。1 店だけの 403 は、その店の失敗。"""
    forbidden = site_stop.Streak() if forbidden is None else forbidden
    session = requests.Session()
    session.headers["User-Agent"] = USER_AGENT
    previous = load_previous()
    known_max = max(previous, default=0)
    checked_at = now_epoch()

    shops: dict[int, dict] = {}
    failed: list[int] = []
    missing: list[int] = []
    misses = 0
    sequence = numbers if numbers is not None else range(start, end + 1)
    for position, number in enumerate(sequence):
        if on_progress:
            on_progress(number)
        unreached = list(numbers[position + 1:]) if numbers is not None else []  # 止まったとき、取らなかった番号
        try:
            html = fetch(session, number, cache_dir)
            forbidden.ok()  # 403・429・503 以外の応答が取れた（未使用番号の 302・404 も）。ページが読めたかは別
            shop = parse_page(number, html) if html is not None else None
        except Throttled as stop:
            log(f"{number:>4}: サイトから {stop.status} が返りました。残りは取りません")
            raise Stopped(stop.status, shops, failed, missing, unreached) from stop
        except Forbidden as error:  # その店の失敗。別々の店で続いたときだけ、止められたとみなす
            log(f"{number:>4}: 取得失敗 ({error})")
            failed.append(number)
            misses = 0
            if forbidden.forbidden(number):
                log(f"サイトから 403 が別々の店で {site_stop.FORBIDDEN_IN_A_ROW} 店続きました。残りは取りません")
                raise Stopped("HTTP 403", shops, failed, missing, unreached) from error
            if forbidden.exceeded:
                log(f"::warning::ジャンカラ: この回の 403 が {forbidden.total} 回に達したので、残りの店は取りません（止めの記録は書きません）")
                raise Stopped(None, shops, failed, missing, unreached) from error
        except (requests.RequestException, PageError) as error:
            log(f"{number:>4}: 取得失敗 ({error})")
            failed.append(number)
            misses = 0
        else:
            if shop is None:
                missing.append(number)
                misses += 1
                # 既知の番号より先でだけ打ち切る（途中に大きな欠番があっても止まらない）
                if numbers is None and misses >= stop_after and number > known_max:
                    log(f"{stop_after} 件連続で未使用のため {number} で終了")
                    break
            else:
                misses = 0
                if stamp(shop, previous.get(number), checked_at):
                    log(f"{number:>4}: 料金変更あり {shop['name']}")
                shops[number] = shop
                log(f"{number:>4}: {shop['name']} ({shop['prefecture']}) "
                    f"通常{len(shop['regular'])}表 / 1名{len(shop['solo'])}表")
        if not (cache_dir and (cache_dir / f"{number + 1}.html").exists()):
            time.sleep(delay)
    return shops, failed, missing


def merge(current: dict[int, dict], fetched: dict[int, dict], missing: list[int],
          now: int) -> dict[int, dict]:
    """巡回結果を現在のデータへマージする。取得できなかった店は前回の値を残す。"""
    merged = dict(current)
    for number, shop in fetched.items():
        if newer(shop, merged.get(number), now):
            merged[number] = shop
    for number in missing:
        if number in merged and number not in fetched:
            shop = dict(merged[number])
            shop["missing_strike"] = shop.get("missing_strike", 0) + 1
            shop["closed"] = shop["missing_strike"] >= CLOSED_AFTER_MISSES
            merged[number] = shop
    return merged


def validate(new: dict[int, dict], old: dict[int, dict]) -> None:
    """正常なデータを壊れたデータで上書きしないための検証。異常なら ValueError。"""
    new_shops = [s for s in new.values() if not s.get("closed") and is_valid(s)]
    old_shops = [s for s in old.values() if not s.get("closed") and is_valid(s)]
    if not new_shops or len(new_shops) < len(old_shops) * MIN_SHOP_RATIO:
        raise ValueError(f"有効な店舗数が異常です (前回 {len(old_shops)} → 今回 {len(new_shops)})")
    new_prices = sum(map(count_prices, new_shops))
    old_prices = sum(map(count_prices, old_shops))
    if new_prices < old_prices * MIN_PRICE_RATIO:
        raise ValueError(f"料金の件数が異常です (前回 {old_prices} → 今回 {new_prices})")


_KEEP = object()


def commit(shops: dict[int, dict], missing: list[int] | None = None, stopped=_KEEP) -> None:
    """取得結果を検証して保存する。異常なら ValueError。stopped は元データに書く止められた記録（None なら欄を付けない）。
    渡さなければ、今のファイルの記録を消さずに書き続ける。"""
    now = now_epoch()
    previous = load_previous()
    merged = merge(previous, shops, missing or [], now)
    validate(merged, previous)
    if stopped is _KEEP:
        stopped = site_stop.read(stored_stop())
    save([merged[number] for number in sorted(merged)], now, stopped)


def unread_notices(shops: dict[int, dict]) -> list[int]:
    """告知を読めなかった（alert_texts が None の）店の番号。閉店の店は数えない"""
    return sorted(number for number, shop in shops.items()
                  if "alert_texts" in shop and shop["alert_texts"] is None and not shop.get("closed"))


def unread_day_shops(shops: dict[int, dict]) -> list[int]:
    """曜日の欄が空の行を読まなかったプラン（UNREAD_DAYS）が、記録のどこか（期間タブの表を含む）にある店の番号"""
    return sorted(number for number, shop in shops.items() if f'"{UNREAD_DAYS}"' in json.dumps(shop))


def main() -> int:
    parser = argparse.ArgumentParser(description="ジャンカラ料金表の自動更新")
    parser.add_argument("--start", type=int, default=1, help="開始番号 (既定: 1)")
    parser.add_argument("--end", type=int, default=2000, help="終了番号の上限 (既定: 2000)")
    parser.add_argument("--stop-after", type=int, default=60,
                        help="未使用番号がこの回数続いたら終了 (既定: 60)")
    parser.add_argument("--delay", type=float, default=1.0, help="リクエスト間隔の秒数 (既定: 1)")
    parser.add_argument("--dry-run", action="store_true", help="保存せず結果だけ表示")
    parser.add_argument("--cache-dir", type=Path, help="取得した HTML の保存先 (解析の調整用)")
    args = parser.parse_args()

    if args.delay < 0.5:
        parser.error("サイトへの負荷を避けるため --delay は 0.5 以上にしてください")
    if args.cache_dir:
        args.cache_dir.mkdir(parents=True, exist_ok=True)

    now = now_epoch()
    log = lambda line: print(line, flush=True)  # noqa: E731
    # 前に止められた記録（site_stop.py）。待つ時期なら、1 回も通信せず、元データも書き換えない。
    # --cache-dir（解析の調整用）は、待つ時期でもキャッシュにある番号だけ読む（キャッシュに無い番号は取得失敗にして、通信しない）
    site, waiting = site_stop.check(stored_stop(), now, log, "ジャンカラ")
    if waiting and not args.cache_dir:
        return 0
    global offline
    offline = waiting

    # 店のページの 403 の数え方。前から失敗している店の一覧は、crawl_plan.due が今回の店を数える前に読む
    forbidden = site_stop.Streak(failing=() if args.cache_dir else crawl_plan.failing(SOURCE))
    halted: Stopped | None = None
    try:
        numbers = None if args.cache_dir else numbers_today(load_previous(), now, site)
        if numbers is not None:
            print(f"今回は {len(numbers)} 店を読みます（番号を順に全部読むのは日曜）", flush=True)
        shops, failed, missing = sweep(args.start, args.end, args.stop_after, args.delay,
                                       args.cache_dir, log, numbers=numbers, forbidden=forbidden)
    except Stopped as stop:
        halted = stop
        shops, failed, missing = stop.shops, stop.failed, stop.missing
        # 選んだが取らなかった番号は、失敗に数えない（次の回に回す。待ちが明けた回に、選ぶ店が全部「前から失敗している店」にならないように）
        crawl_plan.release(SOURCE, stop.unreached)

    record = site
    if halted and halted.status:
        record = site_stop.after_stop(site, halted.status, now)
        print(f"ジャンカラ: {site_stop.describe(record)}", flush=True)

    print(f"\n店舗 {len(shops)} 件 / 取得失敗 {len(failed)} 件")
    unread = unread_notices(shops)
    if unread:
        # 料金の欄が無い・告知が欄の外に移った店。v3 の変換はこれらの店を不明（period_undatable）にする
        print(f"::warning::特別料金の告知を読めなかった店 {len(unread)} 件（料金の欄が無いか、告知の語が欄の外にある）: "
              f"{unread[:20]}", flush=True)
    marked = unread_day_shops(shops)
    if marked:
        # 配信 v2 はそのプランだけ載せず、v3 の変換は店を不明にする。多くの店で出たら、表の型が変わった疑いがある
        print(f"::warning::曜日の欄が空の行があって読まなかったプランのある店 {len(marked)} 件: {marked[:20]}", flush=True)
    if failed:
        print(f"取得失敗の番号: {failed}", file=sys.stderr)
    if args.dry_run:
        return 1 if halted else 0
    try:
        commit(shops, missing, record)
    except ValueError as error:
        print(f"{error}。保存を中止しました。", file=sys.stderr)
        if halted and halted.status:
            # 取れた店は保存しないが、止められた記録だけは書く（書かないと翌日にまた取りに行く）。店の中身は変えない
            site_stop.record_into(DATA_DIR / "prices.json", halted.status, now)
        return 1
    print(f"保存しました: {DATA_DIR}")
    return 1 if failed or halted else 0


if __name__ == "__main__":
    sys.exit(main())
