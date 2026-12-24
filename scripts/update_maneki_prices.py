#!/usr/bin/env python3
"""まねきねこの料金表 PDF の文字を座標つきで取り出して保存する。金額への変換は web/maneki.js が行う。

PDF は複数ページのものが多い。料金表のページは文字を座標つきで残す。全ページの文（特別料金や年末年始の告知など）と、
ページごとの文字・図形・画像の量も残し、料金表のページと画像が中心のページには見た目の指紋（look）を付ける。店のページのお知らせ、
全店共通でない料金の注記、特別営業時間の欄も残す。変換は告知の期間や画像のページを見て、金額を出すかを決める。
店の URL は /locations/ の「もっと見る」と同じ一覧から得る。

robots.txt は PDF の置き場所 /wp-content/uploads/ を巡回の対象外としているが、利用者の判断で全店を確認する。
負荷を抑えるため 1 秒に 1 件ずつ順に取得し、店のページの更新日時が変わった店の PDF だけを取る。
更新日時が同じでも、PDF を最後に確かめてから 8 日以上たっていれば（3 日ごとの巡回なら 3 回に 1 回、9 日ごと）、店のページを
最後まで読み、PDF を If-None-Match で確かめる（同じ URL のまま PDF を差し替えたり、お知らせだけを足したりしても見逃さないため。
変わっていなければ 304 で本文は来ない。304 が返らないと分かったら、その回の残りは HEAD で比べる）。
ふだんの増え方は 1 日あたり約 81 店（726 店 ÷ 9 日）で、店のページの残り約 130KB と、本文のない 304 が 1 件ずつ。

告知を残すようにする前の記録（版が EXTRACT より古い）は変換が読まない。1 回に BACKFILL 店ずつ、最後に確かめたのが
古い順に PDF を取り直して埋める（全店を一度に取り直さない）。パターンごと料金の表のページを料金表として残していない記録
（料金表の判定を広げる前に取り出したもの。2026-12-02 の元データで 22 店）も同じ割り当てで取り直す（PDF の置き場所は今までと同じ）。

公式サイトに止められたとき（店のページが 429・503、PDF の置き場所が 429・503、店のページの 403 が別々の 3 店続いたとき。
前から失敗している店の 403 は、その回に店のページが 1 回でも取れた後は数えない。PDF の置き場所の 403 は「PDF がない」で、
止められたに数えない）は、その回の残りを取らず、そのあと 2 日（続けば 7 日・30 日）はまねきねこを取りに行かない（site_stop.py。
記録は source/maneki_prices.json の最上位の stopped。店の一覧 update.py も取り直さない）。1 店だけの 403 は、その店の失敗（前回の
記録を残す）。1 回の実行で 403 が 10 回に達したら、残りは取らない。待ちが明けた後も、最後に止められてから 60 日のあいだは、
1 回に取る店は普段の割り当て（3 日に 1 回分）まで。

通信の失敗（タイムアウト、接続エラー、本文の欠け、5xx）の店は前回の記録を残す（確かめた日時は進まないので、
14 日たてば publish.py が配らなくなる）。ただし、店のページが変わった（PDF の URL か更新日時が変わった）と分かった後に
PDF を取れなかったときは、前回の金額を残さずに料金なしの記録（pdf-unfetched）にし、確かめた日時は進めずに次の回に取り直す。
ページは取れたのに料金表が読めない店（PDF がない、2 つ以上ある、PDF が消えた、PDF でない、壊れている、文字がない）は、
その日のうちに料金なしの記録にする。閉店（店のページが 404/410）は失敗に数えず、料金なしの記録にする
（店の一覧から消えたら記録も消える）。CRAWL_DEADLINE を過ぎたら残りの店は取らずに、そこまでの分を保存して正常に終える。

使い方:
    python update_maneki_prices.py                  # 3 日に 1 回の割り当てぶんを更新
    python update_maneki_prices.py --from-cache DIR # 保存済みの mn-*.html と mn-*.pdf から作る
"""
from __future__ import annotations

import argparse
import email.utils
import html as html_lib
import json
import os
import re
import sys
import time
import unicodedata
from pathlib import Path
from typing import NamedTuple

import requests

import crawl_plan
import net
import seen
import site_stop
import update as shop_list
import update_chains

try:
    import pypdfium2
    import pypdfium2.raw as pdfium_c
except ImportError:  # PC 版は PDF を読めないときも他のチェーンの更新を続ける
    pypdfium2 = None

DATA_FILE = Path(__file__).resolve().parents[1] / "source" / "maneki_prices.json"
SOURCE = "source/maneki_prices.json"
USER_AGENT = update_chains.USER_AGENT
SCHEMA_VERSION = 1
# 取り出しの版。告知と各ページの統計を残すようにしたので 2。web/maneki.js の EXTRACT_VERSION と同じ値にする
EXTRACT = 2
BACKFILL = 100  # 1 回で約 130MB。読める約 500 店が 5 日ほどで戻る（総量は同じで、日数だけが変わる）
# 3 日ごとの巡回の 3 回に 1 回（9 日ごと）。開始時刻のずれがあっても 9 日目に確かめるよう、9 日より少し短くする。
# publish.py の 14 日の取り下げより短い
PDF_RECHECK = 8 * 86400
DELAY = 1.0
THROTTLED_CODES = (403, 429, 503)
PDF_THROTTLED = (429, 503)  # PDF の置き場所（S3）は、ない PDF に 403 を返すことがある
GONE = (404, 410)
PDF_GONE = (403, 404, 410)
MIN_RATIO = 0.8
SAVE_EVERY = 20
CHUNK = 4096
MAX_PDF_BYTES = 20 * 1024 * 1024
MAX_TEXT = 6000  # 1 つの文の長さ。これより長ければ切って印を付け、変換は読まない
OPTION_HEAD = "オプション"
FOOTNOTE_START = "※ご利用は"
NOISE = ("円", "~", "～")
# 画像が中心のページ（web/maneki.js の isVisual と同じ条件）
VISUAL_AREA = 0.15
# 同じ画像とみなす見た目の指紋の違い（web/maneki.js の LOOK_DISTANCE と同じ値）
LOOK_DISTANCE = 4
MODIFIED = re.compile(rb'article:modified_time" content="([^"]+)"')
PDF_URL = re.compile(r"https://www\.karaokemanekineko\.jp/wp-content/uploads/[^\"'\s<>]+\.pdf")
NEWS_ITEM = re.compile(r'<li class="storeDetail__info__news__item"[^>]*>(.*?)</li>', re.S)
NEWS_DATE = re.compile(r'<time datetime="(\d{4}-\d{2}-\d{2})"')
NEWS_BODY = re.compile(r'class="storeDetail__info__news__body"[^>]*>(.*?)</p>', re.S)
REMARKS = re.compile(r'class="storeDetail__price__remarks"[^>]*>(.*?)</ul>', re.S)
REMARK = re.compile(r"<li[^>]*>(.*?)</li>", re.S)
# 特別営業時間の欄（ふだんは空）。中身の作りが分からないので、次の欄までの文をそのまま残す。
# 変換は、この欄に文があれば、書かれた日付がすべて過ぎるまで読まない（kind で見分ける）
SPECIAL_HOURS = re.compile(r'class="storeDetail__info__specialHours__wrap[^"]*"[^>]*>(.*?)<div class="storeDetail__wrap"', re.S)
SPECIAL_HOURS_MARK = "storeDetail__info__specialHours"
SPECIAL_KIND = "special-hours"
# いまの作り（2026-12-24 に見つけた）: 営業時間・定休日・電話番号の並びに「特別<br>営業時間」の見出しがあり、日付ごとの行が続く
INFO_NOISE = re.compile(r"<!--.*?-->|<(script|style)\b.*?</\1\s*>", re.S | re.I)
INFO_ROW = re.compile(r"<dt\b[^>]*>(.*?)</dt\s*>(.*?)(?=<dt\b|</dl\s*>|\Z)", re.S | re.I)
SPECIAL_LABEL = re.compile(r"(?:(?:臨時|特別|年末年始)の?)+営業時間")
CLOSED_LABEL = re.compile(r"(?:定休|店休|休業)日")
HOURS_LABEL = re.compile(r"営業|休業|休館|店休|定休|臨時休|閉店|年末|年始")
NEVER_CLOSED = re.compile(r"(?:年中無休|365日|24時間営業|無休|特に|なし|無し|無|ありません|ございません|です|[-ー―・()。、!])*")
SPECIAL_UNREAD = "特別営業時間の欄を読めません"
# 料金表の下の注記は全店で同じ文。これ以外の文が載ったときだけ告知として残す
STANDARD_REMARKS = {
    "朝うた料金は、30分あたりの金額となります。",
    "上記料金表および料金は予告なく変更になる場合がございます。",
    "上記以外の料金プランは、ご利用の店舗へお問い合わせください。",
    "ワンドリンクオーダー制は、室料とは別に451円(税込)以上のドリンクを1品ご注文いただきます。詳しくは店舗へお問合せください。",
    "カラオケまねきねこは全店会員制でございます。入会の際、指定の身分証明書(運転免許証・健康保険証など)の確認が必要となりますのでご持参ください。(会員証は、全国の店舗にてご利用いただけます。)",
    "ご利用は1時間からとなります。(延長は30分単位で可能)",
    "ゴールデンウィーク・夏休み期間・年末年始などの特別期間は料金が異なる場合がございます。",
    "混雑時には、ご利用時間を制限させていただく場合がございます。(フリータイムを含む。)",
    "お一人様でご利用の場合は、料金が異なる場合がございます。詳しくは店舗へお問い合わせください。",
}
# PDF から取り出したもの。PDF が変わっていなければ（304）前回の値を使う。版（extract）も PDF とともに残す
PDF_FIELDS = ("pdf", "etag", "last_modified", "length", "extract", "tables", "notices", "pages", "status")


class Throttled(Exception):
    pass


class Forbidden(Exception):
    """店のページが 403。その店の失敗にするか、別々の店で続いたとき止められたとみなす（site_stop.Streak）。"""


class PdfUnfetched(Exception):
    """店のページは読めたが、PDF を通信の失敗で取れなかった。

    ページが変わっていれば、前回の金額は古い PDF のものなので残さない。変わっていず、営業時間の欄（hours）だけが前回と違えば、
    前回の記録に欄だけを入れる。保存する記録（確かめた日時は前回のまま）を持ち、
    呼び出し側はこの店を失敗として数える（seen.json の tried で次の回に取り直す）。
    """

    def __init__(self, record: dict, size: int, error: Exception):
        super().__init__(f"{type(error).__name__}: {error}")
        self.record = record
        self.size = size


class Page(NamedTuple):
    status: int
    modified: str
    html: str | None  # 更新日時が前回と同じで途中で切ったときは None
    size: int


class PageFetcher(net.Fetcher):
    """店のページは、更新日時が前回と同じなら先頭の数 KB で切る。net.Fetcher.get は本文を全部読むので、ここだけ流し読みする。"""

    def read_page(self, url: str, known: str | None) -> Page:
        last: Exception | None = None
        for attempt in range(self.attempts):
            net.check_deadline()
            time.sleep(DELAY)
            session = self.session()
            try:
                with session.get(url, timeout=self.timeout, stream=True) as response:
                    if response.status_code == 403:
                        raise Forbidden("HTTP 403")
                    if response.status_code in THROTTLED_CODES:
                        raise Throttled(f"HTTP {response.status_code}")
                    if response.status_code in GONE:
                        return Page(response.status_code, "", None, 0)
                    response.raise_for_status()  # 5xx などは通信の失敗として前回の記録を残す
                    body = bytearray()
                    modified = None
                    for chunk in response.iter_content(CHUNK):
                        body += chunk
                        if modified is None and (match := MODIFIED.search(body)):
                            modified = match.group(1).decode("ascii", "replace")
                            if known and modified == known:
                                self._read(len(body))
                                return Page(200, modified, None, len(body))
                    if b"</html>" not in bytes(body[-4096:]).lower():
                        raise net.Incomplete(f"本文が途中までしか届いていません ({len(body)} バイト)")
                    self._read(len(body))
                    return Page(200, modified or "", body.decode("utf-8", "replace"), len(body))
            except requests.exceptions.ProxyError as error:
                if "407" in str(error):
                    raise
                last = error
            except (requests.ConnectionError, requests.Timeout) as error:
                last = error
            finally:
                session.close()
            self._failed(last)
            if attempt + 1 < self.attempts:
                time.sleep(self.pause * (attempt + 1))
        assert last is not None
        raise last

    def _read(self, size: int) -> None:
        with self._lock:
            self.failures = 0
            self.bytes += size


def char_runs(page) -> list[list]:
    """ページの文字を、空白で切れ目のない並びごとにまとめる。"""
    height = page.get_height()
    text = page.get_textpage()
    runs: list[list] = []
    current = None
    for index in range(text.count_chars()):
        char = text.get_text_range(index, 1)
        if not char or char.isspace():
            current = None
            continue
        left, bottom, right, top = text.get_charbox(index)
        y0, y1 = height - top, height - bottom
        size = y1 - y0
        joins = (
            current is not None
            and -2 < left - current[3] < max(4, size * 0.6)
            and abs((y0 + y1) / 2 - (current[2] + current[4]) / 2) < size * 0.6
        )
        if joins:
            current[0] += char
            current[3] = max(current[3], right)
            current[2] = min(current[2], y0)
            current[4] = max(current[4], y1)
        else:
            current = [char, left, y0, right, y1]
            runs.append(current)
    return runs


def keep_tokens(runs: list[list]) -> list[list]:
    """オプションの欄より上の文字と末尾の注記を、描かれた順のまま返す。"""
    option_y = min((run[2] for run in runs if run[0] == OPTION_HEAD), default=None)
    note_y = min((run[2] for run in runs if run[0].startswith(FOOTNOTE_START)), default=None)
    kept = [
        run for run in runs
        if run[0] not in NOISE
        and (option_y is None or run[2] < option_y or (note_y is not None and run[2] >= note_y - 2))
    ]
    return [[run[0], round(run[1], 1), round(run[2], 1), round(run[3], 1), round(run[4], 1)] for run in kept]


def pattern_page(text: str) -> bool:
    """パターンごと料金の表のページか（題と「コース名」の見出しがある）。空白を除いた文で見る"""
    joined = re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))
    return "パターンごと料金" in joined and "コース名" in joined


def is_price_table(runs: list[list]) -> bool:
    words = [unicodedata.normalize("NFKC", run[0]) for run in runs]
    if "30分" in words and any("会員" in word for word in words):
        return True
    # パターンごと料金の表（v3 の変換が読む）。「30分ごと」が 1 つの文字で「30分」が無い表や、「会員」の語が無い表もある
    return pattern_page("".join(words))


def page_stats(page) -> dict:
    """文字をアウトライン化した図形や、画像だけの告知のページを見分けるための量。image_area は最も大きい画像の面積の割合"""
    width, height = page.get_size()
    paths = images = 0
    area = 0.0
    for item in page.get_objects():
        if item.type == pdfium_c.FPDF_PAGEOBJ_PATH:
            paths += 1
        elif item.type == pdfium_c.FPDF_PAGEOBJ_IMAGE:
            images += 1
            left, bottom, right, top = item.get_bounds()
            area = max(area, (right - left) * (top - bottom) / (width * height))
    return {"paths": paths, "images": images, "image_area": round(min(max(area, 0.0), 1.0), 3)}


def visual(stats: dict) -> bool:
    return not stats["table"] and (stats["image_area"] >= VISUAL_AREA
                                   or (stats["chars"] < 20 and (stats["paths"] >= 100 or stats["images"] >= 10)))


def look(page) -> str:
    """ページの見た目の指紋（縦 8 × 横 9 に縮めた明るさの差の 64 ビット）。同じ案内の画像は、作り直した PDF でもほぼ同じ値になる"""
    width, height = page.get_size()
    bitmap = page.render(scale=96 / max(width, height), grayscale=True)
    columns, rows = 9, 8
    pixels, stride = bytes(bitmap.buffer), bitmap.stride
    grid = []
    for row in range(rows):
        y0 = row * bitmap.height // rows
        y1 = max((row + 1) * bitmap.height // rows, y0 + 1)
        line = []
        for column in range(columns):
            x0 = column * bitmap.width // columns
            x1 = max((column + 1) * bitmap.width // columns, x0 + 1)
            total = sum(pixels[y * stride + x] for y in range(y0, y1) for x in range(x0, x1))
            line.append(total / ((y1 - y0) * (x1 - x0)))
        grid.append(line)
    bits = 0
    for line in grid:
        for column in range(columns - 1):
            bits = bits << 1 | (line[column] > line[column + 1])
    return f"{bits:016x}"


def page_text(runs: list[list]) -> str:
    return unicodedata.normalize("NFKC", " ".join(run[0] for run in runs))


def extract(pdf: bytes | str | Path) -> dict:
    """料金表のページの文字（座標つき）、全ページの文、ページごとの量を返す。文字のない PDF は tables が空。"""
    document = pypdfium2.PdfDocument(pdf if isinstance(pdf, bytes) else str(pdf))
    tables, notices, pages = [], [], []
    try:
        for index in range(len(document)):
            page = document[index]
            runs = char_runs(page)
            table = is_price_table(runs)
            if table:
                tables.append(keep_tokens(runs))
            text = page_text(runs)
            if text:
                notice = {"page": index + 1, "table": table, "text": text[:MAX_TEXT]}
                if len(text) > MAX_TEXT:
                    notice["cut"] = True
                notices.append(notice)
            stats = {"table": table, "chars": sum(len(run[0]) for run in runs), **page_stats(page)}
            # 料金表のページの見た目も残す。変換は、料金表に似た画像のページ（画像にした料金表）を見分けるのに使う
            if table or visual(stats):
                stats["look"] = look(page)
            pages.append(stats)
    finally:
        document.close()
    return {"tables": tables, "notices": notices, "pages": pages}


def _look_distance(first: str, second: str) -> int:
    return bin(int(first, 16) ^ int(second, 16)).count("1")


def uploaded_at(last_modified: str | None, now: int) -> int:
    """PDF の Last-Modified（置き場所に上げた日時）。読めなければ今"""
    try:
        value = int(email.utils.parsedate_to_datetime(last_modified).timestamp())
    except (TypeError, ValueError, IndexError):
        return now
    return value if 0 < value <= now else now


def with_since(pages: list[dict], old: dict, uploaded: int) -> list[dict]:
    """画像が中心のページに、その店にその画像が載り始めた日時（since）を付ける。

    前回の PDF に同じ見た目の画像のページがあればその日時を引き継ぎ、なければ PDF を上げた日時にする。
    変換は、前から多くの店に載っている画像だけを全店共通の案内として通す（新しく全店に入れた画像の告知は通さない）。
    """
    previous = []
    if old.get("extract") == EXTRACT:
        previous = [page for page in old.get("pages") or [] if isinstance(page, dict) and not page.get("table")
                    and re.fullmatch(r"[0-9a-f]{16}", str(page.get("look"))) and type(page.get("since")) is int]
    for page in pages:
        if page.get("table") or not page.get("look") or not visual(page):
            continue
        known = [item["since"] for item in previous if _look_distance(item["look"], page["look"]) <= LOOK_DISTANCE]
        page["since"] = min(known + [uploaded])
    return pages


def tables_of(pdf: bytes | str | Path) -> list[list]:
    """料金表のページの文字をページごとに返す。文字のない PDF は空。"""
    return extract(pdf)["tables"]


def _clean(markup: str) -> str:
    text = html_lib.unescape(re.sub(r"<[^>]+>", " ", markup))
    return " ".join(unicodedata.normalize("NFKC", text).split())


def special_hours(markup: str) -> list[str]:
    """特別営業時間・定休日の欄の文（欄ごとに 1 つ）。読めない欄・知らない見出しの欄は SPECIAL_UNREAD で始まる文。

    文の意味は読まない（v3 の変換の maneki/special.mjs が決める）。ふだんの「営業時間」の欄は maneki_hours が読む。
    """
    out = []
    special = SPECIAL_HOURS.search(markup)
    if special and _clean(special.group(1)):
        out.append(_clean(special.group(1)))
    elif not special and SPECIAL_HOURS_MARK in markup:
        out.append(SPECIAL_UNREAD)
    plain = INFO_NOISE.sub(" ", markup)
    heads = {}
    for row in INFO_ROW.finditer(plain):
        label, cell = _clean(row.group(1)).replace(" ", ""), row.group(2)
        heads.setdefault(label, row)
        text = _clean(cell)
        # 営業時間と電話番号の間なら、知らない見出し（「お正月」「備考」）でも、日付・時刻・休みを書いていれば読めない欄
        inside = "営業時間" in heads and "電話番号" not in heads and re.search(r"\d\s*[/月:時]|休|営業|閉店", text)
        if label == "営業時間" or not (HOURS_LABEL.search(label) or inside):
            continue
        whole = bool(re.search(r"</dd\s*>\s*\Z", cell, re.I))  # 欄の終わりまで取れた（中に別の見出しが入っていない）
        if CLOSED_LABEL.fullmatch(label) and whole:
            if not NEVER_CLOSED.fullmatch(text.replace(" ", "")):
                out.append(f"定休日: {text}")
        elif SPECIAL_LABEL.fullmatch(label) and whole and text:
            out.append(text)
        else:
            out.append(f"{SPECIAL_UNREAD} {label}: {text}")
    # 営業時間から電話番号までの間に、見出しと欄の組でない文があれば、何の話か分からない
    if "営業時間" in heads and "電話番号" in heads:
        left = _clean(INFO_ROW.sub(" ", plain[heads["営業時間"].start():heads["電話番号"].start()]))
        if left:
            out.append(f"{SPECIAL_UNREAD} {left}")
    return out


def store_notices(markup: str) -> list[dict]:
    """店のページのお知らせ、特別営業時間・定休日の欄、全店共通でない料金の注記。date はお知らせの掲載日（ほかは空）。

    特別営業時間の欄の文には kind: special-hours を付ける。欄はあるのに読めないとき（ページの作りが変わった）は、
    日付のない文として残し、変換は読まない側に倒す。
    """
    notices = []
    for item in NEWS_ITEM.findall(markup):
        date = NEWS_DATE.search(item)
        body = NEWS_BODY.search(item)
        text = _clean(body.group(1) if body else item)
        if text:
            notices.append({"date": date.group(1) if date else "", "text": text[:MAX_TEXT], **({"cut": True} if len(text) > MAX_TEXT else {})})
    for text in special_hours(markup):
        notices.append({"date": "", "kind": SPECIAL_KIND, "text": text[:MAX_TEXT], **({"cut": True} if len(text) > MAX_TEXT else {})})
    remarks = REMARKS.search(markup)
    for item in REMARK.findall(remarks.group(1) if remarks else ""):
        text = _clean(item)
        if text and text.replace(" ", "") not in STANDARD_REMARKS:
            notices.append({"date": "", "text": text[:MAX_TEXT]})
    return notices


def pdf_links(markup: str) -> list[str]:
    return list(dict.fromkeys(PDF_URL.findall(markup)))


def load_previous() -> dict[str, dict]:
    if not DATA_FILE.exists():
        return {}
    return json.loads(DATA_FILE.read_text(encoding="utf-8")).get("shops", {})


def save(shops: dict[str, dict], updated_at: int, stopped: dict | None = None) -> None:
    payload = json.dumps(site_stop.place({"schema_version": SCHEMA_VERSION, "updated_at": updated_at, "shops": shops}, stopped),
                         ensure_ascii=False, separators=(",", ":"))
    temp = DATA_FILE.with_suffix(".json.tmp")
    temp.write_text(payload, encoding="utf-8", newline="")
    os.replace(temp, DATA_FILE)


def last_updated() -> int:
    if not DATA_FILE.exists():
        return 0
    return json.loads(DATA_FILE.read_text(encoding="utf-8")).get("updated_at", 0)


def stored_stop():
    """元データの最上位の stopped（site_stop.py）。まだ読む前の値（read で形を確かめる）。"""
    if not DATA_FILE.exists():
        return None
    return json.loads(DATA_FILE.read_text(encoding="utf-8")).get("stopped")


def shop_pages() -> dict[str, str]:
    return {shop["id"]: shop["url"] for shop in update_chains.load_previous().values() if shop["chain"] == "まねきねこ"}


def _same_tag(first: str | None, second: str | None) -> bool:
    plain = lambda tag: (tag or "").removeprefix("W/")
    return bool(first) and plain(first) == plain(second)


class PdfReader:
    """PDF を取る。前回と同じ PDF なら本文は受け取らない（If-None-Match → 304）。

    304 が返らない（送った ETag と同じ ETag で 200 が返る）と分かったら、その回の残りは HEAD の
    ETag、Last-Modified、Content-Length で比べてから取る。
    """

    def __init__(self, fetcher: net.Fetcher, log=print):
        self.fetcher = fetcher
        self.log = log
        self.use_head = False
        self.downloads = 0
        self.unchanged = 0

    def read(self, url: str, old: dict | None) -> tuple[str, requests.Response | None]:
        """("same", None)、("gone", None)、("new", 応答) のどれかを返す。old は同じ URL の前回の記録（なければ本文ごと取る）"""
        if old and self.use_head and self._unchanged_by_head(url, old):
            self.unchanged += 1
            return "same", None
        time.sleep(DELAY)
        headers = {"If-None-Match": old["etag"]} if old and old.get("etag") else None
        # 本文が PDF でない 200（HTML や XML のエラーページ）は、取り直しても PDF にならないので、すぐに PDF でないものとして返す。
        # PDF なのに末尾の %%EOF がない本文だけを欠けとみなし、新しい接続で読み直す（net.Fetcher の pdf=True）
        response = self.fetcher.get(url, headers=headers)
        if response.status_code == 200 and response.content[:4] == b"%PDF" and not net.complete(response, pdf=True):
            time.sleep(DELAY)
            response = self.fetcher.get(url, pdf=True, headers=headers)
        if response.status_code == 304:
            self.unchanged += 1
            return "same", None
        if response.status_code in PDF_THROTTLED:
            raise Throttled(f"HTTP {response.status_code}")
        if response.status_code in PDF_GONE:
            return "gone", None
        response.raise_for_status()
        self.downloads += 1
        if headers and _same_tag(response.headers.get("ETag"), old.get("etag")) and not self.use_head:
            self.use_head = True
            self.log("PDF の If-None-Match に 304 が返らないので、この回の残りは HEAD で比べます")
        return "new", response

    def _unchanged_by_head(self, url: str, old: dict) -> bool:
        net.check_deadline()
        time.sleep(DELAY)
        session = self.fetcher.session()
        try:
            response = session.head(url, timeout=self.fetcher.timeout, allow_redirects=True)
        finally:
            session.close()
        if response.status_code in PDF_THROTTLED:
            raise Throttled(f"HTTP {response.status_code}")
        if response.status_code != 200:
            return False
        headers = response.headers
        if not _same_tag(headers.get("ETag"), old.get("etag")):
            return False
        if old.get("last_modified") and headers.get("Last-Modified") != old["last_modified"]:
            return False
        # HEAD は圧縮しない長さを返す。記録の length も展開した本文の長さ
        if old.get("length") and not headers.get("Content-Encoding") and headers.get("Content-Length") != str(old["length"]):
            return False
        return True


def fetch_shop(fetcher: PageFetcher, reader: PdfReader, url: str, old: dict, *, refresh: bool = False) -> tuple[dict, int]:
    """1 店を確かめて、保存する内容と通信量を返す。通信の失敗は例外（呼び出し側で前回の記録を残す）。
    ページが変わったと分かった後に PDF の取得だけが通信の失敗になったときは PdfUnfetched（料金なしの記録を持つ）。

    refresh は古い版の記録を取り直す店。ページを最後まで読み、PDF も本文ごと取り直す。
    """
    now = int(time.time())
    current = old.get("extract") == EXTRACT
    # PDF を最後に確かめた日時。時刻だけの変更として select_changes.py と validate_data.py が無視するよう、入れ子の checked_at に置く
    check = old.get("pdf_check")
    checked = check.get("checked_at", 0) if isinstance(check, dict) else 0
    # 前回 PDF を取れなかった店は、ページが変わっていなくても PDF を取り直す
    # 営業時間の欄（hours）を残す前の記録も、1 回だけページを最後まで読む
    full = (refresh or not old.get("modified") or (current and "hours" not in old) or old.get("status") == "pdf-unfetched"
            or (current and now - checked >= PDF_RECHECK))
    page = fetcher.read_page(url, None if full else old.get("modified"))
    if page.status in GONE:
        # 閉店した店。失敗には数えず、料金なしの記録にする（店の一覧から消えたら記録も消える）
        return {"status": "closed", "checked_at": now, "extract": EXTRACT, "tables": []}, page.size
    if page.html is None:
        return {**old, "checked_at": now}, page.size
    links = pdf_links(page.html)
    # 前は読めた営業時間の欄が空になったら（ページの作りが変わった・数字の無い文になった）、空で上書きしない。空だと変換が
    # 「何も言えない」とみなし、閉店の後の金額が出る。読めない欄の文なら店ごと不明になる
    found_hours = shop_list.maneki_hours(page.html)
    record = {"modified": page.modified, "checked_at": now, "pdfs": len(links), "news": store_notices(page.html),
              "hours": found_hours or (shop_list.HOURS_UNREAD if old.get("hours") else ""),
              "pdf_check": {"checked_at": now}}
    if len(links) != 1:
        # 料金表の PDF が 2 つ以上あれば、どれが通常の料金か分からない（期間限定の PDF を通常料金として読まない）
        return {**record, "extract": EXTRACT, "status": "several-pdfs" if links else "no-pdf", "tables": []}, page.size
    pdf = links[0]
    # 前回と同じ PDF なら If-None-Match で確かめる。古い版の記録も、取り直しの割り当て（refresh）でなければ同じ
    same_pdf = not refresh and pdf == old.get("pdf") and not old.get("status") and isinstance(old.get("tables"), list)
    try:
        result, response = reader.read(pdf, old if same_pdf else None)
    except (Throttled, net.OutOfTime):
        raise
    except requests.RequestException as error:
        # 通信の失敗。ページが変わった（PDF の URL か更新日時が変わった）と分かった後なら、前回の金額は古い PDF のものなので残さない。
        # 確かめた日時は進めないので、巡回は失敗として数えて次の回に取り直す。ページが変わっていなければ前回の記録を残す
        if current and (pdf != old.get("pdf") or page.modified != old.get("modified")):
            unfetched = {**record, "extract": EXTRACT, "pdf": pdf, "status": "pdf-unfetched", "tables": [],
                         "checked_at": old.get("checked_at", 0), "pdf_check": old.get("pdf_check", {})}
            raise PdfUnfetched(unfetched, page.size, error) from error
        # 前回の金額のまま、読めた営業時間の欄とお知らせ（特別営業時間を含む）は残す。片方だけ残すと、次の回にページを最後まで読まず、休みの日が抜ける
        fresh = {"news": record["news"], **({"hours": found_hours} if found_hours else {})}
        if current and any(old.get(key, []) != value for key, value in fresh.items()):
            raise PdfUnfetched({**old, **fresh}, page.size, error) from error
        raise
    if result == "same":
        return {**record, **{key: old[key] for key in PDF_FIELDS if key in old}}, page.size
    if result == "gone":
        return {**record, "extract": EXTRACT, "pdf": pdf, "status": "pdf-missing", "tables": []}, page.size
    body = response.content
    last_modified = response.headers.get("Last-Modified", "")
    record.update({"pdf": pdf, "etag": response.headers.get("ETag"),
                   "last_modified": last_modified, "length": len(body), "extract": EXTRACT})
    size = page.size + len(body)
    if body[:4] != b"%PDF" or len(body) > MAX_PDF_BYTES:
        return {**record, "status": "unreadable-pdf", "tables": []}, size
    try:
        found = extract(body)
    except pypdfium2.PdfiumError:
        return {**record, "status": "unreadable-pdf", "tables": []}, size
    found["pages"] = with_since(found["pages"], old, uploaded_at(last_modified, now))
    return {**record, **found}, size


def readable(shops: dict[str, dict]) -> int:
    return sum(1 for shop in shops.values() if shop.get("tables"))


def explained(shop: dict) -> bool:
    """料金表がない理由が記録から分かるか（閉店、PDF がない・2 つ以上・消えた・PDF でない・取れなかった、
    告知を残す版で PDF を読み直して料金表のページがなかった）。validate_data.py の _maneki_raw と同じ考え"""
    return bool(shop.get("status")) or (shop.get("extract") == EXTRACT and isinstance(shop.get("pages"), list))


def accept(previous: dict[str, dict], shops: dict[str, dict]) -> bool:
    """料金表を読めた店が、理由の分からないまま 2 割より多く消えたら保存しない（取得や読み取りの壊れを疑う）。

    理由の分かる消え方（年末年始に多くの店が PDF を差し替えた、PDF のリンクが 2 つになった など）は数えない。
    そこで保存をやめると、前回の通常料金が最長 14 日残ってしまうため。
    """
    lost = sum(1 for key, shop in previous.items()
               if shop.get("tables") and not (shops.get(key) or {}).get("tables") and not explained(shops.get(key) or {}))
    return readable(previous) - lost >= readable(previous) * MIN_RATIO


def pattern_not_kept(shop: dict) -> bool:
    """今の版の記録で、パターンごと料金の表のページを料金表として残していない（料金表の判定を広げる前に取り出した）。
    取り直せばそのページは料金表になり（is_price_table と同じ pattern_page で見る）、次の回からは選ばない"""
    return shop.get("extract") == EXTRACT and any(
        isinstance(notice, dict) and not notice.get("table") and pattern_page(str(notice.get("text", "")))
        for notice in shop.get("notices") or [])


def backfill(pages: dict[str, str], shops: dict[str, dict], state: dict) -> set[str]:
    """古い版の記録と、パターンごと料金の表を残していない記録のうち BACKFILL 店。PDF ごと取り直す。

    料金表の文字がある店（埋めれば配れる店）を先に、その中で最後に確かめたのが古い順に選ぶ。
    """
    old = [shop_id for shop_id in pages if shop_id in shops
           and (shops[shop_id].get("extract") != EXTRACT or pattern_not_kept(shops[shop_id]))]
    old.sort(key=lambda shop_id: (not shops[shop_id].get("tables"), seen.last_seen(state, SOURCE, shop_id, shops[shop_id])))
    return set(old[:BACKFILL])


def update(log=print) -> bool:
    """更新して保存する。通信に失敗した店は前回の値を残す。失敗がなければ True（締め切りで打ち切ったときも True）。"""
    if pypdfium2 is None:
        log("pypdfium2 がないのでまねきねこの料金を更新できません")
        return False
    now = int(time.time())
    # 前に止められた記録（site_stop.py）。待っているあいだは、1 回も通信せず、元データも書き換えない
    site, waiting = site_stop.check(stored_stop(), now, log, "まねきねこ")
    if waiting:
        return True
    previous = load_previous()
    shops = dict(previous)
    fetcher = PageFetcher(USER_AGENT, label="まねきねこ")
    reader = PdfReader(fetcher, log)
    pages = shop_pages()
    refresh = backfill(pages, shops, seen.load())
    # 店ごとに 3 日に 1 回、古い順に取る（crawl_plan.py）。古い版の記録の取り直しは割り当ての中で先に取る。
    # 止められてから日の浅いあいだ（site_stop.FORGET）は、待ちが明けても 1 回に取る店は普段の割り当てまで
    # 前から失敗している店は、取る順の後ろに回し、その回に店のページが 1 回取れた後の 403 は数えない（1 店・数店だけがずっと 403 でも
    # チェーン全体を止めない）。数える前に読む（due が今回の店を tried に書くため）
    forbidden = site_stop.Streak(failing=crawl_plan.failing(SOURCE))
    due = crawl_plan.due(list(pages), shops.get, SOURCE, now, force=refresh.__contains__,
                         limit=site_stop.quota(site, now, len(pages)), failing_last=True)
    failed = closed = 0
    total = 0
    finished = True
    reached = 0  # 取りに行った店の数（打ち切った回に取らなかった店は、失敗に数えない。crawl_plan.release）
    try:
        for number, shop_id in enumerate(due, 1):
            reached = number
            try:
                shops[shop_id], size = fetch_shop(fetcher, reader, pages[shop_id], shops.get(shop_id, {}),
                                                  refresh=shop_id in refresh)
                total += size
                closed += shops[shop_id].get("status") == "closed"
                forbidden.ok()
            except (Throttled, net.OutOfTime):
                raise
            except Forbidden as error:  # その店の失敗。別々の店で続いたときだけ、止められたとみなす
                log(f"  店のページが 403 のため前回の記録を残します {shop_id} ({error})")
                failed += 1
                if forbidden.forbidden(shop_id):
                    raise Throttled("HTTP 403") from error
                if forbidden.exceeded:
                    log(f"::warning::まねきねこ: この回の 403 が {forbidden.total} 回に達したので、残りの店は取りません（止めの記録は書きません）")
                    finished = False
                    break
            except PdfUnfetched as unfetched:  # 料金なし（ページが変わっていなければ前回の金額）の記録を残し、失敗として数える（次の回に取り直す）
                forbidden.ok()  # 店のページは取れている
                shops[shop_id] = unfetched.record
                total += unfetched.size
                kept = "前回の金額を残します" if unfetched.record.get("tables") else "今回は料金なし"
                log(f"  PDF を取れないので{kept} {shop_id} ({unfetched})")
                failed += 1
            except Exception as failure:  # 1 店の異常で残りを止めない。前回の記録を残す
                log(f"  取得失敗 {shop_id} ({type(failure).__name__}: {failure})")
                failed += 1
            if number % SAVE_EVERY == 0 and accept(previous, shops):
                save(shops, last_updated(), site)
    except Throttled as stop:
        crawl_plan.release(SOURCE, due[reached:])
        log(f"公式サイトに制限されたので中止します ({stop})")
        site = site_stop.after_stop(site, str(stop), now)
        log(f"まねきねこ: {site_stop.describe(site)}")
        # ここまでに取れた店は、いままでどおり（料金表が異常に減っていなければ）保存する。減っていて保存しないときも、
        # 止められた記録だけは書く（書かないと翌日にまた取りに行く）
        save(shops if accept(previous, shops) else previous, last_updated(), site)
        return False
    except net.OutOfTime:
        reached -= 1
        log("締め切りを過ぎたので、残りの店は次の回に取ります")
        finished = False
    crawl_plan.release(SOURCE, due[reached:])
    shops = {shop_id: shops[shop_id] for shop_id in pages if shop_id in shops}
    if not accept(previous, shops):
        log(f"料金表を読めた店が理由の分からないまま異常に減ったので前回の値を残します ({readable(previous)} → {readable(shops)})")
        return False
    save(shops, int(time.time()) if finished and not failed else last_updated(), site)
    stale = sum(1 for shop in shops.values() if shop.get("extract") != EXTRACT)
    log(f"まねきねこ: {readable(shops)}/{len(pages)} 店 (確認 {len(due)}, 失敗 {failed}, 閉店 {closed}, "
        f"PDF 取得 {reader.downloads}, 304 {reader.unchanged}, 古い版の記録 {stale}, 通信 {total / 1e6:.1f}MB)")
    return not failed


def from_cache(directory: Path) -> None:
    now = int(time.time())
    index_path = directory / "index_all.json"
    index = json.loads(index_path.read_text(encoding="utf-8")) if index_path.exists() else {}
    shops = {}
    for shop_id in shop_pages():
        path = directory / f"{shop_id}.pdf"
        page = directory / f"{shop_id}.html"
        if not path.exists() or not page.exists():
            continue
        html = page.read_text(encoding="utf-8", errors="ignore")
        modified = MODIFIED.search(html.encode())
        row = index.get(shop_id, {})
        links = pdf_links(html)
        shops[shop_id] = {
            "modified": modified.group(1).decode() if modified else "",
            "checked_at": now,
            "pdfs": len(links),
            "news": store_notices(html),
            "pdf": row.get("url") or (links[0] if links else ""),
            "etag": row.get("etag"),
            "length": path.stat().st_size,
            "extract": EXTRACT,
            "pdf_check": {"checked_at": now},
            **extract(path),
        }
        shops[shop_id]["pages"] = with_since(shops[shop_id]["pages"], {}, now)
        if len(links) != 1:
            shops[shop_id].update({"status": "several-pdfs" if links else "no-pdf", "tables": []})
    save(shops, now, site_stop.read(stored_stop()))
    print(f"{len(shops)} 店を保存しました ({readable(shops)} 店は文字あり)")


def main() -> int:
    parser = argparse.ArgumentParser(description="まねきねこの料金データ更新")
    parser.add_argument("--from-cache", type=Path, help="保存済みの HTML と PDF のフォルダから作る")
    args = parser.parse_args()
    if args.from_cache:
        from_cache(args.from_cache)
        return 0
    return 0 if update(log=lambda line: print(line, flush=True)) else 1


if __name__ == "__main__":
    sys.exit(main())
