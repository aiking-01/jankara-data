#!/usr/bin/env python3
"""ビッグエコーの料金表（30 分料金、フリータイム、パック）と営業時間を公式サイトから取得して保存する。

金額への変換は画面側 (web/bigecho.js) の 1 箇所で行うので、ここでは表をそのまま取り出すだけにする。
表のほかに、店舗からのお知らせと、料金欄の中の表のない見出し（「12/1～1/5は特別料金となります」など）も残す。
変換はこれを読んで、料金が変わる期間の告知がある店の金額を出さない。

公式サイトに止められたとき（429・503、または別々の店で 403 が 3 店続いたとき。数えるのは店のページと店舗 API（POINT_API）の
403。1 店だけの 403 は店ごとの失敗で、あいだに店のページの応答（403・429・503 以外。店のページと確かめられなかった応答も含む）が
1 回でも取れれば数え直す。前から失敗している店の 403 は、その回に応答が 1 回でも取れた後は数えも数え直しもしない。403 は読み直さない。
1 回の実行で 403 が 10 回に達したら、止めの記録は書かずに残りを取らない）は、その回の残りを取らず、そのあと 2 日（続けば 7 日・30 日）は
ビッグエコーを取りに行かない（site_stop.py。記録は source/chain_prices.json の最上位の stopped。店の一覧 update.py も取り直さない）。
待ちが明けた後も、最後に止められてから 60 日のあいだは、1 回に取る店は普段の割り当て（3 日に 1 回分）まで。

前回の値を残すのは、通信の失敗（タイムアウト、接続エラー、本文の欠け、5xx、429）と、取れたページがその店の
店舗ページだと確かめられないとき（トップへの転送、料金欄も店の情報もないページ）だけ。どちらも確認日時が
進まないので、14 日たつと publish.py が配らなくなる。
その店の店舗ページだと確かめられたのに表がない店は、その日のうちに表なしで保存する（前回の金額を残さない）。

使い方:
    python update_chain_prices.py                  # 期限の来た店を更新（crawl_plan.py）
    python update_chain_prices.py --from-cache DIR # 保存済みの HTML (be-XXXX.html) から作る
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import requests
from bs4 import BeautifulSoup

import crawl_plan
import net
import site_stop
import update_chains

DATA_FILE = Path(__file__).resolve().parents[1] / "source" / "chain_prices.json"
USER_AGENT = update_chains.USER_AGENT
SCHEMA_VERSION = 1
# 公式サイトへのリクエストの間隔。読み直しも含め、全部のスレッドを合わせて守る。
# 1 秒より少し長くして、スレッドの切り替えで送信が数十ミリ秒ずれても 1 秒を割らないようにする
DELAY = 1.1
PARALLEL = 4  # 利用者の要望で同時に取得する。間隔は DELAY で全体として守る
FETCH_PAUSE = 2.0  # 通信に失敗したときに読み直すまでの待ち時間（net.Fetcher）
THROTTLED_CODES = (429, 503)  # 公式サイトに制限されたら、残りの店は取りに行かない
GONE_CODES = (404, 410)
ATTEMPTS = 2  # 5xx のときの取り直し（接続の失敗は net.Fetcher が読み直す）
SAVE_EVERY = 20
# 保存した表の範囲。30 分料金だけを保存していた頃の店は、日時に関係なく取り直す
SCOPE = "all"
POINT_API = "https://shop.big-echo.jp/api/point/"
ALLOWED_PAGE_HOSTS = ("https://big-echo.jp/", "https://shop.big-echo.jp/")
SHORT_URL = "https://big-echo.jp/?p={}"
# 短縮 URL（https://big-echo.jp/?p=N）は、2026-12 から http の URL（http://big-echo.jp/p/?p=N）へ転送される。https でない
# 転送は追わない（require_https）ので、転送先と同じ場所を https で取りに行く（そこからの転送は https のまま店のページへ行く。
# 2026-12-10 に 1 店で確かめた）。取れたページがその店のものかは、今までどおり read_page が確かめる
SHORT_FORM = re.compile(r"https://big-echo\.jp/\?p=([0-9]+)")
SHORT_TARGET = "https://big-echo.jp/p/?p={}"


def fetch_url(short: str) -> str:
    """短縮 URL を取りに行くときの URL。知らない形はそのまま返す。"""
    match = SHORT_FORM.fullmatch(short.strip())
    return SHORT_TARGET.format(match[1]) if match else short


# 保存した URL が店舗ページでなくなった店（店名の変更など）は店舗 API で URL を調べ直す。サイトの改修で
# 一度に多くの店が当てはまるとリクエストが倍になるので、1 回の実行ではこの店数までにする
RESOLVE_LIMIT = 5


class Throttled(Exception):
    pass


class Forbidden(Exception):
    """店のページが HTTP 403。1 店だけなら店ごとの失敗（読み直さない）。別々の店で続いたら止められたとみなす（site_stop.Streak）"""


class NotShopPage(Exception):
    """取れたページがその店の店舗ページだと確かめられない（トップへの転送、料金欄も店の情報もない、別の店のページ）"""


class SiteChanged(Exception):
    """URL を調べ直しても店舗ページだと確かめられない。前回の値を残す（確認日時は進まないので 14 日で配らなくなる）"""


class Gone(Exception):
    """店舗 API にない店。閉店した店として料金なしにする"""


class InsecureRedirect(requests.RequestException):
    """転送の途中か最後が https でない（http:// に落ちた）。平文の区間で書き換えられうるので、中身を使わない。
    通信の失敗と同じく、その店は前回の値を残す（確認日時は進まない。SEC-08）"""


def require_https(response) -> None:
    """要求から最後の応答まで、どの段も https だったか。requests は https から http への転送もたどるので確かめる"""
    for hop in (*response.history, response):
        if urlsplit(hop.url).scheme != "https":
            raise InsecureRedirect(f"https でない転送 ({hop.url})")


def clean(text: str | None) -> str:
    return " ".join((text or "").split())


def lines_of(node) -> str:
    """改行を残して空白を詰める。お知らせは行ごとに別の話題が並ぶため"""
    lines = (clean(line) for line in node.get_text("\n").splitlines())
    return "\n".join(line for line in lines if line)


def post_id(url: str | None) -> str:
    """「https://big-echo.jp/?p=22446」の 22446。店ごとに決まっていて、店名が変わっても変わらない"""
    if not url:
        return ""
    values = parse_qs(urlsplit(url).query).get("p") or [""]
    return values[0] if values[0].isdigit() else ""


def shop_url(soup: BeautifulSoup) -> str:
    """ページの JSON-LD（LocalBusiness）にある店の URL。なければ空"""
    for script in soup.select('script[type="application/ld+json"]'):
        try:
            data = json.loads(script.string or "", strict=False)  # 説明文に改行がそのまま入っている
        except ValueError:
            continue
        if isinstance(data, dict):
            data = data.get("@graph", [data])
        for item in data if isinstance(data, list) else []:
            if isinstance(item, dict) and item.get("@type") == "LocalBusiness" and isinstance(item.get("url"), str):
                return item["url"]
    return ""


def dd_after(soup: BeautifulSoup, word: str):
    label = next((dt for dt in soup.find_all("dt") if word in dt.get_text()), None)
    return label.find_next_sibling("dd") if label else None


# 表の文字のほかに料金があるかもしれない所（変換は中身を料金として読まない。「何も無い」と言えるかだけに使う）
EXTRA_LIMIT = 40
EXTRA_EMBEDS = "iframe,object,embed,video,canvas,svg"


def price_extra(*roots) -> list[dict]:
    """料金欄とお知らせにある、1 列だけの表・画像・リンク・埋め込み。[{"kind", "text", "url"}]。何も無ければ []。

    1 列だけの表は sections に入らず、画像とリンク先は文字に残らないので、見出しだけが残った店で「料金が無い」のか
    「取れていない」のかを区別できなかった。通信は増やさない（リンク先は開かない）
    """
    found = []

    def add(kind, text, url=""):
        found.append({"kind": kind, "text": clean(text)[:300], "url": clean(url)[:500]})

    for root in roots:
        if root is None:
            continue
        for node in root.select(f"table,img,a[href],[style],{EXTRA_EMBEDS}"):
            if node.name == "table":
                if all(len(tr.select("th,td")) < 2 for tr in node.select("tr")):
                    add("table", node.get_text(" "))
            elif node.name == "img":
                add("image", node.get("alt") or "", node.get("src") or node.get("data-src") or "")
            elif node.name == "a":
                add("link", node.get_text(" "), node["href"])
            elif node.name in EXTRA_EMBEDS.split(","):
                add("embed", node.get("title") or "", node.get("src") or node.get("data") or "")
            elif "url(" in node.get("style", "").lower():
                add("image", "", node["style"])
    return found[:EXTRA_LIMIT]


def parse_soup(soup: BeautifulSoup) -> dict:
    """料金欄の表、表のない見出し、店舗からのお知らせ、営業時間、JSON-LD の店の URL を取り出す"""
    root = soup.select_one("#price")
    sections = []
    notes = []  # 表の付いていない見出し（「※12/1～1/5は特別料金となります。」など）
    if root is not None:
        heading = time_text = ""
        heading_used = time_used = True
        for node in root.select("h3,h4,table"):
            if node.name == "h3":
                if not heading_used and heading:
                    notes.append(heading)
                if not time_used and time_text:
                    notes.append(time_text)
                heading, time_text = clean(node.get_text()), ""
                heading_used = time_used = False
            elif node.name == "h4":
                if not time_used and time_text:
                    notes.append(time_text)
                time_text, time_used = clean(node.get_text()), False
            else:
                rows = [[clean(cell.get_text()) for cell in tr.select("th,td")] for tr in node.select("tr")]
                body = [row for row in rows if len(row) > 1]
                if not body:
                    continue
                heading_used = time_used = True
                single = [row[0] for row in rows if len(row) == 1 and row[0]]
                title = single[0] if single else ""
                sections.append({"heading": heading, "time": time_text, "title": title, "note": " ".join(single[1:]),
                                 "header": body[0], "rows": body[1:]})
        if not heading_used and heading:
            notes.append(heading)
        if not time_used and time_text:
            notes.append(time_text)
        # 見出しと表の外に書かれた文も残す（料金の告知が <p> などで書かれることがある）
        rest = BeautifulSoup(str(root), "html.parser")
        for node in rest.select("h3,h4,table,script,style"):
            node.decompose()
        notes.extend(line for line in lines_of(rest).split("\n") if line)
    hours = dd_after(soup, "営業時間")
    notice = dd_after(soup, "店舗からのお知らせ")
    return {"hours": clean(hours.get_text()) if hours else "", "sections": sections,
            "notice": lines_of(notice) if notice else "", "price_notes": notes,
            "price_extra": price_extra(root, notice),
            "shop_url": shop_url(soup), "price_area": root is not None}


def parse_page(html: str) -> dict | None:
    """料金欄の表、表のない見出し、店舗からのお知らせ、営業時間を取り出す。料金欄がなければ None。"""
    parsed = parse_soup(BeautifulSoup(html, "html.parser"))
    if not parsed.pop("price_area"):
        return None
    parsed.pop("shop_url")
    return parsed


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


def shop_ids() -> list[str]:
    return [shop["id"] for shop in update_chains.load_previous().values() if shop["chain"] == "ビッグエコー"]


class Pacer:
    """全部のスレッドを合わせて、リクエストの間を DELAY 秒以上あける"""

    def __init__(self):
        self._lock = threading.Lock()
        self._next = 0.0

    def wait(self) -> None:
        with self._lock:
            now = time.monotonic()
            start = max(now, self._next)
            self._next = start + DELAY
        if start > now:
            time.sleep(start - now)


class PacedFetcher(net.Fetcher):
    """net.Fetcher の読み直しも含めて、すべてのリクエストの前に Pacer で間をあける"""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.pacer = Pacer()

    def session(self) -> requests.Session:
        self.pacer.wait()
        return super().session()


class Budget:
    """1 回の実行で URL を調べ直す店の数"""

    def __init__(self, limit: int):
        self._lock = threading.Lock()
        self.left = limit

    def take(self) -> bool:
        with self._lock:
            if self.left <= 0:
                return False
            self.left -= 1
            return True


def check(response: requests.Response) -> None:
    if response.status_code in THROTTLED_CODES:
        raise Throttled(f"HTTP {response.status_code}")
    if response.status_code == 403:
        raise Forbidden("HTTP 403")
    response.raise_for_status()


def resolve(fetcher: net.Fetcher, shop_id: str) -> str:
    """店舗 API から店舗ページの短縮 URL を調べる"""
    response = fetcher.get(POINT_API + shop_id.removeprefix("be-"))
    require_https(response)
    if response.status_code in GONE_CODES:
        raise Gone(f"店舗 API にない店 (HTTP {response.status_code})")
    check(response)
    url = response.json()["短縮ＵＲＬ"]
    if not isinstance(url, str) or not url.startswith(ALLOWED_PAGE_HOSTS):
        raise ValueError(f"想定外の接続先: {url}")
    return fetch_url(url)


def same_shop(found: str, expected: str, final: str, requested: str, via_api: bool, price_area: bool) -> bool:
    """取れたページがその店の店舗ページか。found は JSON-LD の店の番号、expected は保存した短縮 URL の番号"""
    if found and expected:
        return found == expected  # 店名の付け替えなどで、保存した URL が別の店のページになっていないか
    if via_api:
        return bool(found) or price_area  # 店舗 API が教えた URL から、公式サイトの中だけで転送された
    if unquote(final) != unquote(requested):
        return False  # 保存した URL から別のページへ転送された（店名の変更でトップへ転送など）
    return bool(found) or price_area


def read_page(fetcher: net.Fetcher, url: str, expected: str, *, via_api: bool = False) -> dict:
    """店舗ページを読む。その店の店舗ページだと確かめられなければ NotShopPage。"""
    response = fetcher.get(url, html=True)
    require_https(response)
    if response.status_code in GONE_CODES:
        raise NotShopPage(f"HTTP {response.status_code}")
    check(response)
    response.encoding = "utf-8"
    final = response.url
    if not final.startswith(ALLOWED_PAGE_HOSTS):
        raise NotShopPage(f"公式サイトの外へ転送 ({final})")
    parsed = parse_soup(BeautifulSoup(response.text, "html.parser"))
    found = post_id(parsed.pop("shop_url"))
    price_area = parsed.pop("price_area")
    if not same_shop(found, post_id(expected), final, url, via_api, price_area):
        raise NotShopPage(f"別の店のページ (?p={found})" if found and post_id(expected) else f"店舗ページではない ({final})")
    # 店の番号（短縮 URL）を覚えて、次回から JSON-LD と比べる。転送の先を覚えて、次回から 1 回の通信で済ませる
    number = found or post_id(expected)
    return {**parsed, "page": final, **({"short": SHORT_URL.format(number)} if number else {}),
            "scope": SCOPE, "checked_at": int(time.time())}


def gone_record(record: dict) -> dict:
    """店舗 API にない店の記録。前回の金額は残さない"""
    kept = {key: record[key] for key in ("page", "short") if record.get(key)}
    return {"hours": "", "sections": [], "notice": "", "price_notes": [], **kept, "scope": SCOPE,
            "checked_at": int(time.time())}


def fetch_shop(fetcher: net.Fetcher, shop_id: str, record: dict, budget: Budget, log=print) -> dict:
    """1 店を読む。店舗ページだと確かめられなければ SiteChanged。"""
    known = record.get("page")
    if known:
        try:
            # 店の番号は保存した短縮 URL から。古い記録で page が「?p=N」の形ならその番号を使う
            return read_page(fetcher, known, record.get("short") or (known if post_id(known) else ""))
        except NotShopPage as reason:
            if not budget.take():
                raise SiteChanged(f"{reason}。URL の調べ直しは今回の上限 ({RESOLVE_LIMIT} 店) に達しました") from reason
            log(f"  {shop_id}: 保存した URL が店舗ページではないので、店舗 API で調べ直します ({reason})")
    try:
        url = resolve(fetcher, shop_id)
    except Gone as reason:
        log(f"  {shop_id}: {reason}。料金なしにします")
        return gone_record(record)
    try:
        return read_page(fetcher, url, url, via_api=True)
    except NotShopPage as reason:
        raise SiteChanged(str(reason)) from reason


# 料金の表。これが前回の記録と同じなら、表が最後に変わった日時（content_at）を引き継ぐ。
# お知らせ（notice）・料金欄の見出し（price_notes）・営業時間（hours）だけの変化では進めない（IMUTATE2-03:
# 進めると、1 年残った年の無い日付つきの表を、進んだ日に近い年＝翌年の日付と読んでしまう）
CONTENT_KEYS = ("sections",)
# 日付が書いてありそうな表の欄（時間帯・題・見出し・2 列目からの列見出し）。v3 の変換（bigecho.mjs の isDatedSlotSection）が
# 日付つきの表と読むものより広く取る（「12/1」「12月1日」「24日」「2026.12.1」。tests/v3_bigecho.test.mjs が実データで確かめる）
DATED_HINT = re.compile(r"\d\s*(?:[/月.]\s*\d|日)")


def _clock(value) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def section_key(section: dict) -> str:
    """表の見出しと日付の欄（heading・time・title・header）と行のセルの文字（rows）の sha256 の先頭 16 文字。dated_since の鍵。

    表のどこかが変われば新しい表として、その日を基準にする（G1-conv-03: 1 年残った同じ見出しの表の金額だけを今年の分に直したとき、
    基準の日が去年のままだと、今年の日付を去年と読んで捨てる）。注記（note）だけの変化では変わらない。
    bigecho.mjs の datedSectionKey と同じ値になる（JSON の並べ方をそろえる。文字列でない値は null、リストでない行は []）。
    """
    def text(value):
        return value if isinstance(value, str) else None

    header = section.get("header")
    rows = section.get("rows")
    payload = [text(section.get("heading")), text(section.get("time")), text(section.get("title")),
               [text(value) for value in header] if isinstance(header, list) else [],
               [[text(cell) for cell in row] if isinstance(row, list) else [] for row in rows] if isinstance(rows, list) else []]
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _maybe_dated(section) -> bool:
    if not isinstance(section, dict):
        return False
    header = section.get("header") if isinstance(section.get("header"), list) else []
    texts = [section.get("time"), section.get("title"), section.get("heading"), *header[1:]]
    return any(isinstance(value, str) and DATED_HINT.search(unicodedata.normalize("NFKC", value)) for value in texts)


def noted_key(section: dict) -> str:
    """日付が注記（note）にしか無い表の鍵。section_key と注記の sha256 の先頭 16 文字（bigecho/rest.mjs の notedKey と同じ値）"""
    note = section.get("note") if isinstance(section.get("note"), str) else None
    raw = json.dumps([section_key(section), note], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


MONTH_DAY = re.compile(r"(\d{1,2})\s*[/月.]\s*(\d{1,2})日?(?:\([^)]{1,6}\))?")
MORE_DAY = re.compile(r"\s*[~〜・,、\-]\s*(\d{1,2})日?(?:\([^)]{1,6}\))?(?!\s*[\d/月.:時円名%])")


def month_days(text) -> set:
    """文字にある日付の {(月, 日)}。「12/25~30」「12月25日・26日」の月の無い続きも同じ月で読む"""
    text = unicodedata.normalize("NFKC", text) if isinstance(text, str) else ""
    found = set()
    for match in MONTH_DAY.finditer(text):
        month = int(match.group(1))
        found.add((month, int(match.group(2))))
        more = MORE_DAY.match(text, match.end())
        while more:
            found.add((month, int(more.group(1))))
            more = MORE_DAY.match(text, more.end())
    return found


def noted_since(record: dict, previous: dict | None, now: int) -> dict:
    """日付が注記にしか無い表（「12/12~12/22は上記料金となります」）を最初に見た日時。{noted_key: 日時}。

    新しいかどうかは、表の中身ではなく注記の日付で決める。前回の記録に表があり、注記の日付のある文のどれにも、前回のどの表にも無かった
    日付があるときだけ今回の時刻を書く。見出し・金額・日付の無い文だけが変わった表、日付の書き方だけが変わった注記は、いつ書かれた日付か
    分からない（1 年残った注記かもしれない）ので新しいと数えない。前回同じ日付の注記に付いていた値だけを引き継ぐ
    """
    def rows(item):
        return [section for section in item.get("sections") or [] if isinstance(section, dict)] if isinstance(item, dict) else []

    def texts(section):
        header = section.get("header") if isinstance(section.get("header"), list) else []
        return [section.get("heading"), section.get("time"), section.get("title"), section.get("note"), *header]

    before = rows(previous)
    seen = previous.get("noted_since") if before and isinstance(previous.get("noted_since"), dict) else {}
    known = {day for section in before for text in texts(section) for day in month_days(text)}
    found = {}
    for section in rows(record) if before else []:
        note = section.get("note")
        if not isinstance(note, str) or _maybe_dated(section) or not DATED_HINT.search(unicodedata.normalize("NFKC", note)):
            continue
        dated = [days for days in map(month_days, re.split(r"[※。●○◎◆◇■□☆★♪\n]", note)) if days]
        if dated and all(days - known for days in dated):
            value = now
        else:
            # 同じ日付の注記が前回いくつもあれば、いちばん古い値。値の無いものが 1 つでもあれば書かない
            same = [_clock(seen.get(noted_key(old))) for old in before if month_days(old.get("note")) == month_days(note)]
            value = min(same) if dated and same and None not in same else None
        if value is not None and value <= now:
            found[noted_key(section)] = value
    return dict(sorted(found.items()))


def with_content_at(record: dict, previous: dict | None) -> dict:
    """新しく取った記録に content_at（料金の表が最後に変わった日時。UNIX 秒）と dated_since（日付の書いてありそうな表ごとの、
    その見出しと日付を最初に見た日時）を付ける。

    v3 の変換は、日付つきの表の年を、その表の dated_since（無ければ content_at）の日で決める（checked_at は内容が同じでも
    毎回進むので、ページが 1 年そのままだと、去年の「11/27~12/3」の表を今年の日付と読んでしまう）。
    content_at: 表（sections）が前回と同じなら前回の content_at、前回に無ければ前回の checked_at（少なくともその時からこの表だった）。
    表が変わった・前回の記録が無いなら今回の時刻。
    dated_since: 鍵は section_key（見出し・日付の欄・行のセル）。前回の dated_since に同じ鍵があればその値。前回の記録に同じ鍵の表が
    あれば（dated_since が入る前の記録）前回の content_at か checked_at。どちらも無い（新しく出た表・金額の変わった表）なら今回の時刻。
    ほかの表やお知らせが変わっても、同じ表の値は変わらない。前回の記録にあって今回無い表の鍵は残さない
    table_since: 全部の表の、同じ鍵の表を続けて見始めた日時。変換は、終わった告知の期間の中で出た表を通常の表にしないために使う
    （content_at では、注記や別の表が変わっただけで進む）。前回の記録が無い店（新しい店・隔離から戻った店）の表と、前回の値が使えない表は、
    今出た表ではなく「遅くともこの時にはあった」だけなので、今の時刻を負の数で書く。同じ表が続く間はその値を引き継ぐ
    """
    now = _clock(record.get("checked_at")) or int(time.time())
    previous = previous if isinstance(previous, dict) else None
    prev_basis = (_clock(previous.get("content_at")) or _clock(previous.get("checked_at"))) if previous else None
    since = None
    if previous and all(record.get(key) == previous.get(key) for key in CONTENT_KEYS):
        since = prev_basis
    out = {**record, "content_at": since if since is not None and since <= now else now}
    seen = previous.get("dated_since") if previous and isinstance(previous.get("dated_since"), dict) else {}
    prev_sections = previous.get("sections") if previous and isinstance(previous.get("sections"), list) else []
    prev_keys = {section_key(section) for section in prev_sections if isinstance(section, dict)}
    dated = {}
    sections = record.get("sections") if isinstance(record.get("sections"), list) else []
    for section in sections:
        if not _maybe_dated(section):
            continue
        key = section_key(section)
        value = _clock(seen.get(key))
        if value is None and key in prev_keys:
            value = prev_basis
        dated[key] = value if value is not None and value <= now else now
    known = previous.get("table_since") if previous else None
    tables = {}
    for key in {section_key(section) for section in sections if isinstance(section, dict)}:
        if previous and key not in prev_keys:
            value = now
        elif isinstance(known, dict):
            value = known.get(key)
        else:
            value = prev_basis if known is None else None
        usable = isinstance(value, int) and not isinstance(value, bool) and 0 < abs(value) <= now
        tables[key] = value if usable else -now
    out["table_since"] = dict(sorted(tables.items()))
    out.pop("dated_since", None)
    if dated:
        out["dated_since"] = dict(sorted(dated.items()))
    out.pop("noted_since", None)
    noted = noted_since(record, previous, now)
    if noted:
        out["noted_since"] = noted
    return out


def has_tables(shops: dict[str, dict]) -> int:
    return sum(1 for shop in shops.values() if shop.get("sections"))


def update(log=print) -> bool:
    """期限の来た店を更新して保存する。全店を読めたら True。通信に失敗した店は前回の値を残す。

    締め切り（CRAWL_DEADLINE）を過ぎたら残りの店は取らずに、そこまでに取れた分を保存して終わる。
    """
    now = int(time.time())
    # 前に止められた記録（site_stop.py）。待っているあいだは、1 回も通信せず、元データも書き換えない
    site, waiting = site_stop.check(stored_stop(), now, log, "ビッグエコー")
    if waiting:
        return True
    previous = load_previous()
    shops = dict(previous)
    fetcher = PacedFetcher(USER_AGENT, label="ビッグエコー", pause=FETCH_PAUSE)
    budget = Budget(RESOLVE_LIMIT)
    failed = 0
    done = 0
    ids = shop_ids()
    # 店ごとに 3 日に 1 回、古い順に取る（crawl_plan.py）。表の範囲が古い店は毎回取る。記録の無い店は force にしない:
    # 新しい店は seen にも無いので crawl_plan が先に取り、検査が隔離した店（記録を外し、seen の日時は残す）は 3 日に 1 回に
    # なる（FIXOPS-02。記録の無い店を「範囲が違う」として毎回取っていた）。止められてから日の浅いあいだ（site_stop.FORGET）は、
    # 待ちが明けても 1 回に取る店は普段の割り当てまで
    # 前から失敗している店は、取る順の後ろに回し、その回に店のページが 1 回取れた後の 403 は数えない（1 店・数店だけがずっと 403 でも
    # チェーン全体を止めない）。数える前に読む（due が今回の店を tried に書くため）
    forbidden = site_stop.Streak(failing=crawl_plan.failing("source/chain_prices.json"))
    due = crawl_plan.due(ids, shops.get, "source/chain_prices.json", now,
                         force=lambda shop_id: shop_id in shops and shops[shop_id].get("scope") != SCOPE,
                         limit=site_stop.quota(site, now, len(ids)), failing_last=True)
    stop = threading.Event()
    late = threading.Event()
    blocks: list[str] = []  # 今回止められた理由（HTTP 429 など）。最初の 1 つを記録する

    def fetch(shop_id: str) -> tuple[str, dict | None, str]:
        if stop.is_set():
            return shop_id, None, ""
        error = ""
        for _ in range(ATTEMPTS):
            try:
                record = fetch_shop(fetcher, shop_id, shops.get(shop_id, {}), budget, log)
                forbidden.ok()
                return shop_id, record, ""
            except net.OutOfTime:
                late.set()
                stop.set()
                return shop_id, None, ""
            except Throttled as limit:
                blocks.append(str(limit))
                stop.set()
                return shop_id, None, f"公式サイトの制限で中止 ({limit})"
            except Forbidden as reason:
                # 1 店だけの 403 は店ごとの失敗（読み直さない）。別々の店で続けて 403 なら、止められたとみなして残りを取らない
                if forbidden.forbidden(shop_id):
                    blocks.append(str(reason))
                    stop.set()
                    return shop_id, None, f"公式サイトに止められたとみなして中止 ({reason}。別々の店で {forbidden.count} 店続きました)"
                if forbidden.exceeded and not stop.is_set():
                    stop.set()  # 止めの記録は書かない（前から失敗している店の 403 が続いているだけかもしれない）
                    log(f"::warning::ビッグエコー: この回の 403 が {forbidden.total} 回に達したので、残りの店は取りません（止めの記録は書きません）")
                return shop_id, None, f"店のページが 403 でした ({forbidden.count} 店続いています。{site_stop.FORBIDDEN_IN_A_ROW} 店続くと止められたとみなします)"
            except SiteChanged as reason:
                forbidden.ok()
                return shop_id, None, f"店舗ページだと確かめられないので前回の値を残します ({reason})"
            except requests.HTTPError as failure:
                error = f"HTTP の失敗 ({failure})"  # 一時的な 502 などがあるので取り直す
            except requests.RequestException as failure:
                return shop_id, None, f"通信の失敗 ({type(failure).__name__}: {failure})"
            except (ValueError, KeyError, TypeError) as failure:
                return shop_id, None, f"店舗 API の応答を読めません ({type(failure).__name__}: {failure})"
        return shop_id, None, error

    before = {shop_id: bool(shops.get(shop_id, {}).get("sections")) for shop_id in due}
    skipped = 0
    not_fetched = []  # 打ち切った回に取らなかった店（失敗に数えない。crawl_plan.release）
    # 取得だけを同時に行い、結果はこのスレッドで順に反映する
    with ThreadPoolExecutor(PARALLEL) as pool:
        for shop_id, shop, error in pool.map(fetch, due):
            if shop is None:
                if error:
                    log(f"  取得失敗 {shop_id} ({error})")
                    failed += 1
                else:
                    skipped += 1
                    not_fetched.append(shop_id)
                continue
            shops[shop_id] = with_content_at(shop, shops.get(shop_id))
            done += 1
            if done % SAVE_EVERY == 0:
                save(shops, last_updated(), site)
    crawl_plan.release("source/chain_prices.json", not_fetched)
    if blocks:
        site = site_stop.after_stop(site, blocks[0], now)
        log(f"ビッグエコー: {site_stop.describe(site)}")
    if late.is_set():
        log(f"締め切りを過ぎたので、残りの {skipped} 店は次の回に取ります")
    elif skipped:
        log(f"公式サイトの制限で {skipped} 店は取りませんでした")
    # 閉店した店は残さない
    shops = {shop_id: shops[shop_id] for shop_id in ids if shop_id in shops}
    lost = [shop_id for shop_id, had in before.items() if had and shop_id in shops and not shops[shop_id].get("sections")]
    if lost:
        # 表を外した店は料金なしになる（年末年始などに表を外す店がある）。誤った金額にはならないので止めない
        log(f"表がなくなった店 {len(lost)} 店: {', '.join(lost[:20])}")
    # 失敗した店や、締め切りで取れなかった店があれば「成功した更新日時」は進めない
    complete = not failed and not skipped
    save(shops, int(time.time()) if complete else last_updated(), site)
    log(f"ビッグエコー: {has_tables(shops)}/{len(ids)} 店 (今回 {done} 店、失敗 {failed}、未取得 {skipped})")
    return not failed


def from_cache(directory: Path) -> None:
    now = int(time.time())
    shops = {}
    for shop_id in shop_ids():
        path = directory / f"{shop_id}.html"
        if not path.exists():
            continue
        parsed = parse_soup(BeautifulSoup(path.read_text(encoding="utf-8"), "html.parser"))
        found = post_id(parsed.pop("shop_url"))
        if parsed.pop("price_area"):
            shops[shop_id] = {**parsed, **({"short": SHORT_URL.format(found)} if found else {}),
                              "scope": SCOPE, "checked_at": now}
    save(shops, now, site_stop.read(stored_stop()))
    print(f"{len(shops)} 店を保存しました")


def main() -> int:
    parser = argparse.ArgumentParser(description="ビッグエコーの料金データ更新")
    parser.add_argument("--from-cache", type=Path, help="保存済みの HTML のフォルダから作る")
    args = parser.parse_args()
    if args.from_cache:
        from_cache(args.from_cache)
        return 0
    return 0 if update(log=lambda line: print(line, flush=True)) else 1


if __name__ == "__main__":
    sys.exit(main())
