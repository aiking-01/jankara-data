#!/usr/bin/env python3
"""Fetch public karaoke shop and tariff data. No application/server code required."""
from __future__ import annotations

import argparse
import html as html_lib
import json
import os
import re
import sys
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, unquote, urljoin

import requests
from bs4 import BeautifulSoup

# 同じフォルダの部品。ファイルの場所から読み込まれたとき（tests/test_update.py）にも見つかるようにする
sys.path.insert(0, str(Path(__file__).resolve().parent))
import site_stop  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT
USER_AGENT = "karaoke-auto-getter/1.0 (public price data; GitHub Actions)"
DELAY = 0.20  # per-site gap; up to 5 requests/second
WORKERS = 8
JANKARA_URL = "https://jankara.ne.jp/shop/{}/"
BIGECHO_API = "https://shop.big-echo.jp/api/point"
MANEKI_URL = "https://www.karaokemanekineko.jp/locations/"
MANEKI_AJAX = "https://www.karaokemanekineko.jp/wpcore/wp-admin/admin-ajax.php"
MANEKI_PATTERN = re.compile(r"https://www\.karaokemanekineko\.jp/locations/[a-z0-9-]+/[a-z0-9-]+/[a-z0-9-]+-store/?")
JOYSOUND_SITEMAP = "https://shop.joysound.com/shop-sitemap.xml"
JOYSOUND_ENTRY = re.compile(r"<loc>(https://shop\.joysound\.com/shop/joysound-[^<]+)</loc>\s*<lastmod>([^<]+)</lastmod>")
COTE_BASE = "https://www.cotedazur.jp"
BANBAN_BASE = "https://karaoke-shin.jp"
BANBAN_LINK = re.compile(r'href="(https://karaoke-shin\.jp/shop-list/\d+\.html)">カラオケBanBan')
JOYJOY_BASE = "https://www.joyjoy.co.jp"
JOYJOY_LINK = re.compile(r"/store/view/([A-Za-z0-9_-]+)")
# 一部の店だけホットペッパーの予約窓口を載せている。ほかの店は電話予約のみ
JOYJOY_HOTPEPPER = re.compile(r"data-hpg-hpds-jcode=\"\{'J(\d+)'")
JOYJOY_POSTAL = {
    "長野県": ("38", "39"), "山梨県": ("40",), "静岡県": ("41", "42", "43"),
    "愛知県": ("44", "45", "46", "47", "48", "49"), "岐阜県": ("50",), "三重県": ("51",), "滋賀県": ("52",),
    "大阪府": ("53", "54", "55", "56", "57", "58", "59"), "福井県": ("91",), "石川県": ("92",), "富山県": ("93",),
}
CLUBDAM_LIST = "https://karaokeclub.jp/shop/"
CLUBDAM_LINK = re.compile(r'<h3><a href="(https://karaokeclub\.jp/shop/[^"#]+)"')
UTAHIROBA_BASE = "https://www.utahiro.com"
UTAHIROBA_LINK = re.compile(r'href="(/shops/st_[a-z0-9_-]+/\d+)"')
COTE_ENTRY = re.compile(
    r'<entry>\s*<name>([^<]+)</name>\s*<position lat="([\d.]+)" lng="([\d.]+)"\s*/>\s*'
    r"<address>([^<]*)</address>\s*<page>(/branch/detail/(\d+)\.html)</page>"
)
ROUND1_BASE = "https://www.round1.co.jp/shop"
ROUND1_AREAS = 7
ROUND1_LINK = re.compile(r'href="tenpo/([a-z0-9-]+)\.html')
ROUND1_ERROR = "ご指定のページは見つかりませんでした"
SPECIAL = re.compile(r"特別料金|年末年始|お盆|GW|ゴールデンウィーク|繁忙|特定日")
PREFECTURE = re.compile(r"^(北海道|東京都|大阪府|京都府|.{2,3}県)")
# 店ごとの公式の予約ページ。まねきねこは公式アプリが入っていればアプリの予約画面が開く
RESERVE = {
    "まねきねこ": re.compile(r"https://reservation\.karaokemanekineko\.jp/\?storeId=\d+"),
    "カラオケ館": re.compile(r"https://liff\.line\.me/[\w-]+/book/oa/@[\w-]+/"),
    "ビッグエコー": re.compile(r"https://big-echo\.tottokun\.com/ownedmedia/ownedmedia_immediately_be/\w+"),
    "JOYSOUND": re.compile(r"https://reserve\.joysound\.com/reserve/shop_search\?prefecture_id=\d+(?:&(?:amp;)?location_cd=\d+)?"),
    "コート・ダジュール": re.compile(r"https://www\.hotpepper\.jp/strJ\d+/yoyaku/hpds/"),
    "BanBan": re.compile(r"https://res-reserve\.com/restaurants/banban\d+"),
    "CLUB DAM": re.compile(r"https://big-echo\.tottokun\.com/ownedmedia/ownedmedia_immediately_be/\w+"),
    "歌広場": re.compile(r"(?<=href=\")(?:https://www\.utahiro\.com)?/reserve/\?store_name=[^\"'<>\s]+"),
}
# ROUND1 は店を選ぶ前の共通の予約ページしかない
ROUND1_RESERVE = "https://www.round1.co.jp/yoyaku/"


class FetchStopped(RuntimeError):
    """Remote service rate-limited the crawler. status は止められた理由（"HTTP 429" など。分かるときだけ。site_stop.py の記録に書く）"""

    def __init__(self, message="", status=""):
        super().__init__(message)
        self.status = status


class ListBlocked(FetchStopped):
    """店の一覧・入口のページ（update_chains が読む一覧）が HTTP 403 だった。公式サイトに止められたとみなす（site_stop.py）。"""

    def __init__(self, message=""):
        super().__init__(message, "HTTP 403")


def normalize(value):
    return " ".join(str(value or "").replace("\xa0", " ").split())


def numeric_price(tag):
    text = re.sub(r"[^0-9]", "", tag.get_text(" ", strip=True))
    return int(text) if text else None


def initial_text(tag):
    if tag is None:
        return ""
    return next((normalize(v) for v in tag.find_all(string=True, recursive=False) if v.strip()), "")


def read_json(path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def publish(filename, shops, updated_at, stopped=None):
    DATA.mkdir(parents=True, exist_ok=True)
    destination = DATA / filename
    temporary = destination.with_suffix(".json.tmp")
    payload = site_stop.place({"schema_version": 1, "updated_at": updated_at, "shops": shops}, stopped)
    temporary.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    os.replace(temporary, destination)


def http_session():
    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})
    return session


_thread_local = threading.local()


def worker_session():
    """Reuse HTTP/TLS connections per worker without sharing a Session."""
    if not hasattr(_thread_local, "session"):
        _thread_local.session = http_session()
    return _thread_local.session


class RequestPacer:
    """Space out requests globally for a source, even with multiple threads."""

    def __init__(self, interval):
        self.interval = max(0.125, interval)
        self.next_at = 0.0
        self.lock = threading.Lock()

    def wait(self):
        with self.lock:
            due = max(time.monotonic(), self.next_at)
            self.next_at = due + self.interval
        duration = due - time.monotonic()
        if duration > 0:
            time.sleep(duration)


def request(session, url, *, redirect=True, entry=False):
    # Raise on throttling; never interpret blocked pages as deleted stores.
    # entry=True は店の一覧・入口のページ。403 も止められたとみなして ListBlocked を投げる（読み直さない）
    for attempt in range(3):
        try:
            response = session.get(url, timeout=35, allow_redirects=redirect)
            if response.status_code in (429, 503):
                raise FetchStopped(f"{response.status_code} {url}", f"HTTP {response.status_code}")
            if entry and response.status_code == 403:
                raise ListBlocked(f"403 {url}")
            if response.status_code in (500, 502, 504):
                raise requests.HTTPError(f"{response.status_code} {url}")
            # Some shop pages omit the charset; requests otherwise uses Latin-1.
            if not response.encoding or response.encoding.lower() == "iso-8859-1":
                response.encoding = "utf-8"
            return response
        except requests.RequestException:
            if attempt == 2:
                raise
            time.sleep(3 * (attempt + 1))
    raise AssertionError("unreachable")


def table_from_html(table):
    title = table.select_one("th.price_title")
    band = initial_text(title) or normalize(title.get_text(" ", strip=True).split("ドリンク")[0] if title else "")
    customers = [normalize(node.get_text(" ", strip=True)) for node in table.select("th.attribute")]
    plans = []
    active = None
    for row in table.select("tr"):
        if "price_name" in row.get("class", []):
            continue
        time_cell = row.select_one("td.price_time")
        if time_cell:
            notes = [normalize(p.get_text(" ", strip=True)) for p in time_cell.select("p")]
            active = {
                "name": initial_text(time_cell),
                "hours": next((s for s in notes if not s.startswith("最終受付")), ""),
                "last_entry": next((s.replace("最終受付", "", 1).strip() for s in notes if s.startswith("最終受付")), ""),
                "days": [],
            }
            plans.append(active)
        cells = row.select("td.price")
        if active is None or not cells:
            continue
        day = row.select_one("td.wd, td.hd")
        active["days"].append({
            "day": normalize(day.get_text(" ", strip=True)) if day else "全日",
            "prices": dict(zip(customers, (numeric_price(cell) for cell in cells))),
        })
    container = table.find_parent(class_="price_table_area")
    note = container.select_one("p.price_note") if container else None
    return {"band": band, "customers": customers, "plans": plans,
            "note": normalize(note.get_text(" ", strip=True)) if note else ""}


def super_jankara_table(section):
    header = section.select_one(".sjkprice__wrapper--header")
    customers = [normalize(node.get_text(" ", strip=True)) for node in header.select(".sjkprice__header")] if header else []
    title = section.select_one(".sjkprice__header--title")
    note = section.select_one("p.price_note")
    plans = []
    for course in section.select(".sjkprice__wrapper--course"):
        cell = course.select_one(".sjkprice__cell--course")
        prices_section = course.find_next_sibling(class_="sjkprice__wrapper--price")
        if not cell or not prices_section or not customers:
            continue
        details = " ".join(normalize(p.get_text(" ", strip=True)) for p in cell.select("p"))
        hours, _, last_entry = details.partition("最終受付")
        days = course.select(".sjkprice__cell--blue, .sjkprice__cell--pink")
        numbers = [numeric_price(el) for el in prices_section.select(".sjkprice__cell--price")]
        plans.append({
            "name": initial_text(cell), "hours": hours.strip(), "last_entry": last_entry.strip(),
            "days": [
                {"day": normalize(day.get_text(" ", strip=True)),
                 "prices": dict(zip(customers, numbers[index * len(customers):(index + 1) * len(customers)]))}
                for index, day in enumerate(days)
            ],
        })
    return {"band": normalize(title.get_text(" ", strip=True)).split(" ")[0] if title else "",
            "customers": customers, "plans": plans,
            "note": normalize(note.get_text(" ", strip=True)) if note else ""}


def parse_jankara(shop_id, markup):
    soup = BeautifulSoup(markup, "html.parser")
    heading = soup.select_one("h1.shopinfo__heading")
    address = soup.select_one("address.shopinfo__detail-address")
    clock = soup.select_one("i.fa-clock-o")
    hours = clock.find_next("p") if clock else None
    region, street, lat, lng = "", "", None, None
    for script in soup.select('script[type="application/ld+json"]'):
        try:
            obj = json.loads(script.string or "")
        except (ValueError, TypeError):
            continue
        entries = obj if isinstance(obj, list) else [obj]
        for item in entries:
            if not isinstance(item, dict) or not isinstance(item.get("address"), dict):
                continue
            region = item["address"].get("addressRegion", "")
            street = item["address"].get("streetAddress", "")
            geo = item.get("geo") or {}
            lat, lng = geo.get("latitude"), geo.get("longitude")
            break
        if lat is not None:
            break

    regular, solo = [], []
    for table in soup.select("table.price_table"):
        (solo if table.find_parent(id="price-special") else regular).append(table_from_html(table))
    regular.extend(super_jankara_table(el) for el in soup.select("div.sjkprice"))
    price_section = soup.select_one("#price")
    alerts = []
    if price_section:
        for element in price_section.select("script,style,table"):
            element.decompose()
        alerts = sorted(set(SPECIAL.findall(price_section.get_text(" ", strip=True))))
    access_lines = [normalize(s) for s in address.stripped_strings] if address else []
    result = {
        "id": shop_id, "name": normalize(heading.get_text(" ", strip=True)) if heading else "",
        "url": JANKARA_URL.format(shop_id), "prefecture": region, "address": street,
        "access": access_lines[-1] if len(access_lines) >= 3 else "",
        "hours": normalize(hours.get_text(" ", strip=True)) if hours else "",
        "lat": lat, "lng": lng, "alerts": alerts,
        "regular": regular, "solo": solo,
    }
    if not result["name"] or lat is None or lng is None or not count_prices(result["regular"]):
        raise ValueError("Not a complete Jankara price page")
    return result


def count_prices(tables):
    return sum(price is not None for table in tables for plan in table["plans"]
               for day in plan["days"] for price in day["prices"].values())


def update_jankara(start=1, end=2000, stop_after=60, delay=DELAY):
    """Fetch in short parallel batches while preserving ordered missing-ID checks."""
    old_doc = read_json(DATA / "prices.json", {"updated_at": 0, "shops": []})
    old = {int(item["id"]): item for item in old_doc["shops"]}
    known_max = max(old, default=0)
    checked = int(time.time())
    fresh, missing, failures = {}, [], []
    miss_count = 0
    pacer = RequestPacer(delay)
    cancelled = threading.Event()

    def fetch_one(number):
        if cancelled.is_set():
            return number, None, "stopped", None
        pacer.wait()
        if cancelled.is_set():
            return number, None, "stopped", None
        try:
            resp = request(worker_session(), JANKARA_URL.format(number), redirect=False)
            if resp.status_code in (301, 302, 303, 307, 308, 404, 410):
                return number, None, "missing", None
            resp.raise_for_status()
            resp.encoding = "utf-8"
            return number, parse_jankara(number, resp.text), "found", None
        except FetchStopped as exc:
            cancelled.set()
            return number, None, "limited", exc
        except (requests.RequestException, ValueError) as exc:
            return number, None, "failed", exc

    finished = False
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for chunk_start in range(start, end + 1, 32):
            ids = range(chunk_start, min(end + 1, chunk_start + 32))
            # map preserves number ordering although page requests run concurrently.
            for number, shop, status, error in pool.map(fetch_one, ids):
                if status in ("stopped", "limited"):
                    cancelled.set()
                    raise FetchStopped(f"Jankara request limit at #{number}: {error}")
                if status == "missing":
                    missing.append(number)
                    miss_count += 1
                elif status == "found":
                    previous = old.get(number, {})
                    shop["checked_at"] = checked
                    shop["changed_at"] = (
                        checked if previous and any(shop[k] != previous.get(k) for k in ("regular", "solo"))
                        else previous.get("changed_at", 0)
                    )
                    shop["missing_strike"] = 0
                    shop["closed"] = False
                    fresh[number] = shop
                    miss_count = 0
                else:
                    failures.append(number)
                    miss_count = 0
                    print(f"Jankara #{number}: {error}", flush=True)
                if number % 50 == 0:
                    print(f"Jankara: checked {number}, found {len(fresh)}", flush=True)
                if miss_count >= stop_after and number > known_max:
                    finished = True
                    break
            if finished:
                break

    merged = dict(old)
    merged.update(fresh)
    for number in missing:
        if number in old:
            item = dict(merged[number])
            item["missing_strike"] = item.get("missing_strike", 0) + 1
            item["closed"] = item["missing_strike"] >= 3
            merged[number] = item
    active = [item for item in merged.values() if not item.get("closed")]
    old_active = [item for item in old.values() if not item.get("closed")]
    prices = sum(count_prices(x["regular"]) + count_prices(x["solo"]) for x in active)
    old_prices = sum(count_prices(x["regular"]) + count_prices(x["solo"]) for x in old_active)
    if not active or len(active) < 0.95 * len(old_active) or prices < 0.9 * old_prices:
        raise ValueError("Jankara validation failed: unexpected shop/price count decrease")
    publish("prices.json", [merged[n] for n in sorted(merged)],
            checked if not failures else old_doc["updated_at"])
    print(f"Jankara: {len(active)} active shops; failed={len(failures)}", flush=True)
    return not failures


def reserve_link(chain, text):
    """店のページなどから公式の予約ページを探す。なければ空。"""
    found = RESERVE[chain].search(text or "")
    return html_lib.unescape(found.group()) if found else ""


def shop_data(chain, ident, name, address, lat, lng, url, hours="", reserve=""):
    try:
        latitude, longitude = float(lat), float(lng)
    except (ValueError, TypeError):
        return None
    if not (20 <= latitude <= 46.5 and 122 <= longitude <= 154.5):
        return None
    address = unicodedata.normalize("NFKC", html_lib.unescape(unquote(address)))
    address = re.sub(r"〒?\s*\d{3}-\d{4}", "", address)
    address = re.sub(r"^\s*〒\s*", "", address)
    address = re.sub(r"(?<=\d)[−ー](?=\d)", "-", address)
    address = re.sub(r"<br\s*/?>", "", address, flags=re.I)
    address = re.sub(r"\s+", "", address)
    pref = PREFECTURE.match(address)
    return {
        "id": ident, "chain": chain, "name": normalize(html_lib.unescape(name)),
        "prefecture": pref.group() if pref else "", "address": address,
        "hours": normalize(hours), "lat": round(latitude, 6),
        "lng": round(longitude, 6), "url": url, "reserve": reserve,
    }


def be_reserve(session, key, old, pacer):
    """予約ページは店ごとの API にある。前回分を使い、まだ分からない店だけ聞く。"""
    if old and "reserve" in old:
        return old["reserve"]
    pacer.wait()
    response = request(session, f"{BIGECHO_API}/{key}")
    response.raise_for_status()
    return reserve_link("ビッグエコー", response.json().get("WEB予約への遷移", ""))


def be_shops(session, delay, previous=()):
    old = {shop["id"]: shop for shop in previous}
    pacer = RequestPacer(delay)
    time.sleep(delay)
    response = request(session, BIGECHO_API, entry=True)
    response.raise_for_status()
    items = response.json()["items"]
    output = []
    for item in items:
        title = re.sub(r"^カラオケ\s*", "", item.get("name", ""))
        title = re.sub(r"^(ビッグエコー|BIG\s*ECHO)\s*", "", title, flags=re.I)
        ident = "be-" + str(item["key"])
        shop = shop_data("ビッグエコー", ident, title, item.get("address", ""),
                         item.get("latitude"), item.get("longitude"),
                         f"https://shop.big-echo.jp/map/{item['key']}")
        if shop:
            shop["reserve"] = be_reserve(session, item["key"], old.get(ident), pacer)
            output.append(shop)
    return output


def parse_kan(url, markup):
    title = re.search(r"<title>\s*([^|<]+)", markup)
    lat = re.search(r"!3d([0-9]{2}\.[0-9]+)", markup)
    lng = re.search(r"!2d(1[0-9]{2}\.[0-9]+)", markup)
    address = re.search(r'query=[^"+]*\+〒?[\d-]*\s*([^"]+?)"', markup)
    if not all((title, lat, lng, address)):
        return None
    return shop_data("カラオケ館", "kan-" + url.rsplit("/", 1)[-1],
                     title.group(1), address.group(1), lat.group(1), lng.group(1), url,
                     reserve=reserve_link("カラオケ館", markup))


HOURS_LIMIT = 500  # schema/v3/chains.schema.json の hours の上限。超えた店は v3 の一覧から外れるので、原文の代わりに下の文を置く
HOURS_TOO_LONG = "営業時間の欄が長いため（500字を超える）、公式のページで確かめてください"  # 数字があり時刻が無いので、変換は「読めない欄」として扱う

HOURS_UNREAD = "営業時間の欄の終わりが分からず1行目だけでは決まらないため、公式のページで確かめてください"  # 上と同じく「読めない欄」
HOURS_LOOK = 30000  # 見出しの後ろを見る長さ
HOURS_TIME = r"\d\s*[:時]|正午|[一二三四五六七八九十]時"
HOURS_CLOSED = r"休|閉|停止|中止|クローズ|(?i:close)"  # 数字が無くても残す、営業していない話
# 続く行・要素が営業時間の続きだと分かる始まり（曜日・時刻・日付・時期・断り）と、別の項目だと分かる始まり
HOURS_DAY = (r"(?:平日|休日|週末|全日|毎日|通常|年末|年始|大晦日|元[日旦]|お盆|連休|特定日|当面|本日|祝|祭|[月火水木金土日](?=$|[\s曜~・、,:(\-/はの月火水木金土日祝祭※]))")
HOURS_START = rf"[\s・、,(【\[「★☆■●◆*]*(?:{HOURS_DAY}|※|\d{{1,4}}\s*[:時/年月日]|正午|(?:翌朝?|朝|深夜|夜|午前|午後|[ap]m)\s*\d|open|close|オープン(?!日)|クローズ|開店(?!日)|閉店|営業|臨時)"
HOURS_OTHER = (r"[\s・(【\[「★☆■●◆※*]*(?:電話|TEL|FAX|受付|最終受付|ご?予約|お?問い?合|お?料金|価格|フリータイム|パック|住所|所在地|〒|アクセス|最寄|交通|定休|店休|駐車|駐輪|設備|部屋|ルーム|座席|席数|お?支払|決済|"
               r"サービス|備考|メニュー|キャンペーン|地図|MAP|開業|営業(?:担当|所)|オープン日|開店日|ランチ|コース|会員|機種|お知らせ|詳細|営業時間\s*[:※*]*$)")

# 「平日フリータイム 10:00～18:00」「通常料金」: 曜日・時期の語の後が別の項目
HOURS_OTHER = rf"(?:[\s・(【\[「★☆■●◆※*]*(?:平日|休日|週末|全日|毎日|通常|年末年始|祝前日|祝日|祝|[月火水木金土日](?:曜日?)?)[\s・、~のは]*)*{HOURS_OTHER}"


def hours_text(cell):
    """欄の HTML の文字だけ（全角の数字・記号は半角にする）。続きの欄かどうかを見るため。"""
    return unicodedata.normalize("NFKC", normalize(html_lib.unescape(re.sub(r"<[^>]*>", " ", cell)))).strip().replace("〜", "~")


def hours_day_only(text):
    """「平日」「日・祝」「(金土)」のように、時刻の無い曜日・日付だけの文字か。"""
    return bool(re.match(HOURS_START, text, re.I)) and not re.search(HOURS_TIME, text) and not re.sub(rf"{HOURS_DAY}|[\d曜前日年月始末・、,:/~()【】\[\]「」\-\s]", "", text)


def hours_open(rest):
    """終わりのタグが無い欄。後ろの行がどこまで欄かは決まらないので、時刻か休みの話があれば読めない欄の文にする。"""
    if "<" not in rest:
        return rest
    return HOURS_UNREAD if re.search(rf"\d|{HOURS_CLOSED}", hours_text(rest)[:80]) else ""


def hours_cells(rest, tag):
    """開いた tag の後ろを、表・一覧（dl）の終わりまで行ごとの欄に分ける。(行の番号, タグ, 中身, 終わりが分かるか) の列。欄の中の別の表は分けない。"""
    cells, depth, row = [], 1, 0
    opened = None if tag == "tr" else (row, tag, 0)
    for found in re.finditer(r"<(/?)(dl|table|dd|dt|td|th|tr)\b[^>]*>", rest, re.I):
        name = found.group(2).lower()
        if name in ("dl", "table"):
            depth += -1 if found.group(1) else 1
            if depth:
                continue
        elif depth > 1:
            continue
        if opened:  # 終わりのタグは省けるので、次の欄の始まりも終わりとみなす
            cells.append((opened[0], opened[1], rest[opened[2]:found.start()], True))
            opened = None
        if not depth:
            return cells
        if not found.group(1):
            row += name in ("tr", "dt")
            opened = None if name == "tr" else (row, name, found.end())
    return cells + [(opened[0], opened[1], rest[opened[2]:], False)] if opened else cells


def hours_rows(before, rest, tag):
    """表・一覧の「営業時間」の見出しに続く欄。見出しの rowspan の行と、見出しが無い・空・曜日の行までを返す。"""
    head = re.search(r"(?is).*<(t[hd]|dt)\b([^>]*)>", before)
    span = re.search(r"(?i)\browspan\s*=\s*[\"']?\s*(\d+)", head.group(2)) if head else None
    left = (int(span.group(1)) or 1000) - 1 if span else 0  # rowspan="0" は表の終わりまで
    rows = {}
    for row, name, cell, ended in hours_cells(rest, tag):
        rows.setdefault(row, []).append((name, cell, ended, hours_text(cell)))
    kept = []
    for row, cells in rows.items():
        name, text = cells[0][0], next((cell[3] for cell in cells if cell[3]), "")
        own = row + (tag == "tr") <= left
        same = row == 0 and tag != "tr"  # 「営業時間」と同じ行
        if not own and text:
            blank = not cells[0][3]
            if re.match(HOURS_OTHER, text, re.I):
                break
            if not (blank or re.match(HOURS_START, text, re.I)):
                if tag == "tr" and re.search(HOURS_TIME, " ".join(cell[3] for cell in cells)):
                    return HOURS_UNREAD  # 「営業時間」だけの行の下の、知らない見出し
                if name in ("th", "dt") or len(cells) > 1 or not re.search(rf"\d|{HOURS_CLOSED}", text):
                    break
        for at, (name, cell, ended, text) in enumerate(cells):
            other = text and not re.match(HOURS_START, text, re.I)
            if same and at == 0 and other and name in ("th", "dt"):  # 見出しが横に並ぶ表。下の行のどの欄が営業時間か決まらない
                return HOURS_UNREAD if name == "th" and re.search(HOURS_TIME, hours_text(rest)) else ""
            if at and (same or not own) and (re.match(HOURS_OTHER, text, re.I) or (same and other and name in ("th", "dt"))):
                return HOURS_UNREAD if left else " ".join(kept)  # 同じ行に別の見出しがあり、下の行もあると、どの欄が続きか決まらない
            if not ended:
                cell = hours_open(cell)
                if cell == HOURS_UNREAD:
                    return cell
            kept.append(cell)
    return " ".join(kept)


def hours_element(rest, tag):
    """開いた要素の中身の終わりと、終わりのタグの後ろの位置。閉じていなければ None。"""
    depth = 1
    for found in re.finditer(rf"<(/?){tag}\b[^>]*>", rest, re.I):
        depth += -1 if found.group(1) else 1
        if not depth:
            return found.start(), found.end()
    return None


def hours_next(rest, at):
    """at の後ろの次の要素か、タグの外の文字。(中身, 後ろの位置, 終わりが分かるか, 親の要素をまたいだか)。無ければ None。"""
    gap = re.compile(r"(?:\s|&nbsp;|&emsp;|&#160;|<(?:br|hr|img|wbr)\b[^>]*>|</[a-z][^>]*>)*", re.I).match(rest, at)
    more = re.compile(r"<(p|div|span|small|ul|ol|li|b|strong|em|font|section|dl|table|h[1-6])\b[^>]*>", re.I).match(rest, gap.end())
    crossed = "</" in gap.group(0)
    if not more:
        text = re.compile(r"[^<]+").match(rest, gap.end())
        return (text.group(0), text.end(), True, crossed) if text else None
    end = hours_element(rest[more.end():], more.group(1))
    if not end:
        return rest[more.end():more.end() + 200], len(rest), False, crossed
    return rest[more.end():more.end() + end[0]], more.end() + end[1], True, crossed


def hours_siblings(rest, tag):
    """見出しの次の要素と、続けて並ぶ要素（<div>・<p>・<span> など）・文字のうち、曜日・時刻・日付・断り・休みのあるもの。

    曜日だけ・空の要素は続きとみなす。知らない語で始まる時刻は、営業時間か別の話か決まらないので、読めない欄の文にする。
    """
    if tag in ("br", "img", "hr", "input", "wbr"):
        cell, at = "", 0
    else:
        end = hours_element(rest, tag)
        if not end:
            return hours_open(rest)
        cell, at = rest[:end[0]], end[1]
    while more := hours_next(rest, at):
        inner, at, ended, crossed = more
        text = hours_text(inner)
        if not text:
            continue
        starts = re.match(HOURS_START, text, re.I)
        timed = re.search(HOURS_TIME, text)
        if re.match(HOURS_OTHER, text, re.I) or (crossed and not (starts and (timed or hours_day_only(text)))):
            break
        if not (starts and (timed or hours_day_only(text))) and not re.search(rf"\d\s*/|※|営業|{HOURS_CLOSED}", text):
            after = hours_next(rest, at)
            later = hours_text(after[0]) if after and not after[3] else ""
            if timed or (re.match(HOURS_START, later, re.I) and re.search(HOURS_TIME, later)):
                return HOURS_UNREAD
            break
        if not ended or len(cell) > 40 * HOURS_LIMIT or (timed and not starts):
            return HOURS_UNREAD
        cell = f"{cell} {inner}"
    return cell


def maneki_hours(markup):
    """店のページの「営業時間」の欄（<dt>営業時間</dt><dd>…</dd>）の文字を、<br> やタグをまたいで全部返す。

    長さでは切らない（後ろの行の「年末年始は 18:00 まで」が黙って消えると、閉店後の金額が出る）。書き方を知らない欄も、数字があれば
    原文のまま残す。読めるかどうかは v3 の変換（maneki/open-hours.mjs の pageHours）が決める。
    数字の無い文だけの欄（「準備中」「日によって異なります」）と、欄の無いページは空。ただし休み・閉店・停止・中止の話（「当面の間休業」「営業停止中」）は
    原文を残す。電話番号の数字は数えない。「営業時間」の欄がいくつもあれば、時刻のある欄を先に選び、休業・閉店の欄があればその前につなぐ。
    1 つの見出しに欄が続くとき（<dd>…</dd><dd>12/31は…</dd>、見出しの後の <p>・<div> の並び、rowspan の 2 行目以降、見出しが空・曜日だけの行、
    「営業時間」だけの行の下）は、つないで返す。別の項目（電話・受付・料金・フリータイム・住所・定休日など）で始まる行・要素からは続きにしない。
    どこまで欄か決まらないとき（終わりのタグが無い・知らない語で始まる時刻が続く）は、読めない欄だと分かる文（HOURS_UNREAD）を返す。
    """
    markup = re.sub(r"(?is)<!--.*?-->|<(script|style)\b.*?</\1\s*>", " ", markup)
    cells, others = [], []
    for label in re.finditer(r"営業時間[※＊*:：\s]*(?:(?:</[^>]+>|<(small|span|sup)\b[^>]*>[^<\d]{0,20}</\1>)\s*)+<([a-z][a-z0-9]*)\b[^>]*>", markup, re.I):
        tag, rest = label.group(2).lower(), markup[label.end():label.end() + HOURS_LOOK]
        if tag in ("td", "th", "tr", "dd", "dt"):
            cells.append(hours_rows(markup[max(0, label.start() - 1000):label.start()], rest, tag))
        else:
            others.append(hours_siblings(rest, tag))
    timed, closed = [], []
    for cell in cells + others:
        text = normalize(html_lib.unescape(re.sub(r"<[^>]*>", " ", cell)))
        plain = re.sub(r"0\d{1,4}[-(]\d{1,4}[-)]\d{3,4}", "", unicodedata.normalize("NFKC", text))
        text = re.sub(r"\s*([～〜~])\s*", r"\1", text)
        if re.search(r"\d|正午|[一二三四五六七八九十]時", plain):
            timed.append(text)
        elif re.search(HOURS_CLOSED, re.sub(r"無休|定休日\s*:?\s*(?:なし|無し)", "", plain)):
            closed.append(text)
    if not timed:
        text = closed[0] if closed else ""
    else:
        text = next((text for text in timed if text == HOURS_UNREAD or re.search(HOURS_TIME, unicodedata.normalize("NFKC", text))), timed[0])
        if text != HOURS_UNREAD:
            text = " ".join([*dict.fromkeys(note for note in closed if re.search(r"休業|休館|臨時休|閉店|閉館|停止|中止|クローズ|(?i:close)", note)), text])
    return text if len(text) <= HOURS_LIMIT else HOURS_TOO_LONG


def parse_maneki(url, markup):
    """Skip shops still being prepared; read pages without a map link from their structured data."""
    if re.search(r"businessHoursRow__time\">\s*準備中", markup):
        return None
    title = re.search(r"<title>\s*([^｜|<]+)", markup)
    coords = (re.search(r"ll=([0-9]{2}\.[0-9]+),(1[0-9]{2}\.[0-9]+)", markup)
              or re.search(r'"latitude":\s*([0-9]{2}\.[0-9]+),\s*"longitude":\s*(1[0-9]{2}\.[0-9]+)', markup))
    if not title or not coords:
        raise ValueError("Shop page format changed")
    name = normalize(title.group(1))
    query = re.search(r'''maps[^"']*?[?&;]q=([^"'&]+)''', markup)
    if query:
        address = unquote(query.group(1)).replace("+", " ")
        address = re.sub(rf"^.*?{re.escape(name)}\s*", "", address)
    else:
        listed = re.search(r"住所</dt>\s*<dd>\s*(?:<span>〒[^<]*</span>\s*<br>\s*)?<span>([^<]+)</span>", markup)
        address = normalize(listed.group(1)) if listed else ""
    return shop_data("まねきねこ", "mn-" + url.rstrip("/").split("/")[-1], name,
                     address, coords.group(1), coords.group(2), url,
                     maneki_hours(markup), reserve_link("まねきねこ", markup))


MANEKI_ATTEMPTS = 3
MANEKI_DELAY = 1.0  # まねきねこへのリクエストは 1 秒以上あける


def maneki_page(session, nonce, page, delay):
    """店一覧の「もっと見る」の 1 ページ（読むだけの POST）。

    プロキシが途中で止まることがあるので、読み取りの失敗と 500/502/504 は新しい接続で 3 回まで読み直す。
    それでも取れなければ例外を投げ、呼び出し側は前回の一覧を残す（途中までの一覧で閉店と誤らない）。
    """
    for attempt in range(MANEKI_ATTEMPTS):
        time.sleep(max(delay, MANEKI_DELAY) + 3 * attempt)
        try:
            response = session.post(MANEKI_AJAX, data={
                "action": "loc_load_more", "nonce": nonce, "page": page,
                "paged": page, "per_page": 30, "pref": "", "city": "", "q": "",
            }, timeout=(10, 30))
            if response.status_code in (429, 503):
                raise FetchStopped(f"Manekineko HTTP {response.status_code}", f"HTTP {response.status_code}")
            if response.status_code in (500, 502, 504):
                raise requests.HTTPError(f"Manekineko HTTP {response.status_code} (page {page})")
            response.raise_for_status()
            return response.json()["data"]
        except (requests.ConnectionError, requests.Timeout, requests.HTTPError, ValueError) as error:
            if isinstance(error, requests.HTTPError) and error.response is not None and error.response.status_code < 500:
                raise
            if attempt == MANEKI_ATTEMPTS - 1:
                raise
            print(f"まねきねこ: 店一覧の {page} ページ目を読み直します ({type(error).__name__})", flush=True)
            session.close()  # 次は新しい接続で読む
    raise AssertionError("unreachable")


def maneki_urls(session, delay):
    time.sleep(max(delay, MANEKI_DELAY))
    html = request(session, MANEKI_URL, entry=True).text
    found = re.search(r"LOC_AJAX\s*=\s*(\{.*?\})", html)
    if not found:
        raise ValueError("Manekineko pagination token missing")
    nonce = json.loads(found.group(1))["nonce"]
    urls = dict.fromkeys(MANEKI_PATTERN.findall(html))
    page = 1
    for _ in range(200):  # bound pagination on a broken API
        # 失敗したページは maneki_page の中で読み直し、取れたらそのページから続ける（最初のページからやり直さない）
        data = maneki_page(session, nonce, page, delay)
        urls.update(dict.fromkeys(MANEKI_PATTERN.findall(data["html"])))
        if not data.get("has_more"):
            return list(urls)
        next_page = int(data.get("next_page", page + 1))
        if next_page <= page:
            raise ValueError("Manekineko pagination did not advance")
        page = next_page
    raise ValueError("Manekineko exceeded pagination limit")


def details(urls, parser, previous, session, delay, *, allow_unlisted=False, pacer=None):
    """Skip known shop pages, fetch only new shops concurrently, preserve order.
    店のページの 429・503 だけが「公式サイトに止められた」（FetchStopped）。403 は、その店の失敗（一覧は前回のまま）。"""
    urls = list(dict.fromkeys(urls))
    # 予約ページを読む前に保存した店は、1 回だけ読み直す。
    # ただし古いパーサーで郵便マークが混入した店は、reserveの有無にかかわらず
    # 現行パーサーで再取得しないと誤った都道府県が配信に残り続ける。
    known = {
        item["url"]: item for item in previous
        if "reserve" in item
        and not str(item.get("prefecture", "")).startswith("〒")
        and not str(item.get("address", "")).startswith("〒")
    }
    unknown = [url for url in urls if url not in known]
    found = {}
    failures = []
    unavailable = []
    unlisted = []
    cancelled = threading.Event()
    limited = []
    pacer = pacer or RequestPacer(delay)

    def fetch_one(url):
        if cancelled.is_set():
            return url, None, "stopped"
        pacer.wait()
        if cancelled.is_set():
            return url, None, "stopped"
        try:
            resp = request(worker_session(), url)
            # The site's sitemap can contain retired stores. A genuine 404/410
            # is not a parser/network failure; only skip this individual URL.
            if resp.status_code in (404, 410):
                return url, None, "unavailable"
            resp.raise_for_status()
            result = parser(url, resp.text)
            if result is None:
                if allow_unlisted:
                    return url, None, "unlisted"
                raise ValueError("Shop page format changed")
            return url, result, ""
        except FetchStopped as exc:
            limited.append(exc)
            cancelled.set()
            return url, None, f"limited: {exc}"
        except (requests.RequestException, ValueError) as exc:
            return url, None, str(exc)

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for index, (url, shop, error) in enumerate(pool.map(fetch_one, unknown), 1):
            if error == "unlisted":
                unlisted.append(url)
            elif error == "unavailable":
                unavailable.append(url)
                print(f"Shop no longer available (404/410): {url}", flush=True)
            elif error:
                failures.append(url)
                print(f"Shop detail failed ({url}): {error}", flush=True)
            else:
                found[url] = shop
            if index % 50 == 0:
                print(f"New shop details: {index}/{len(unknown)}", flush=True)
    if cancelled.is_set():
        raise FetchStopped("Shop detail requests were rate-limited", limited[0].status if limited else "")
    if failures:
        raise ValueError(f"{len(failures)} shop details failed; keeping previous chain data")
    # Fail closed if too many URLs disappeared: probable broken sitemap or blocking.
    if len(unavailable) > max(5, int(len(unknown) * 0.05)):
        raise ValueError(f"Too many unavailable shop pages: {len(unavailable)}/{len(unknown)}")
    output = [known[url] if url in known else found[url] for url in urls
              if url not in unavailable and url not in unlisted]
    minimum = 0.6 if allow_unlisted else 0.8
    if urls and len(output) < len(urls) * minimum:
        raise ValueError(f"Shop listing unexpectedly shrank: {len(urls)} -> {len(output)}")
    return output



def parse_joysound(url, markup):
    """Exclude closed stores without geo or stores renovated into other brands."""
    title = re.search(r"<title>\s*JOYSOUND([^|<]+)", markup)
    geo = re.search(r'"latitude":\s*"([\d.]+)",\s*"longitude":\s*"([\d.]+)"', markup)
    region = re.search(r'"addressRegion":\s*"([^"]*)"', markup)
    locality = re.search(r'"addressLocality":\s*"([^"]*)"', markup)
    street = re.search(r'"streetAddress":\s*"([^"]*)"', markup)
    if not all((title, geo, region, locality, street)) or "リニューアル" in title.group(1):
        return None
    slug = url.rstrip("/").rsplit("/", 1)[1]
    return shop_data("JOYSOUND", f"js-{slug}", title.group(1),
                     region.group(1) + locality.group(1) + street.group(1),
                     geo.group(1), geo.group(2), url, reserve=reserve_link("JOYSOUND", markup))


def joysound_shops(session, previous, delay):
    """Recheck newly listed or modified shops, retaining unchanged entries."""
    resp = request(session, JOYSOUND_SITEMAP, entry=True)
    resp.raise_for_status()
    modified = dict(JOYSOUND_ENTRY.findall(resp.text))
    if not modified:
        raise ValueError("JOYSOUND sitemap returned no shop URLs")
    unchanged = [s for s in previous if modified.get(s["url"]) == s.get("modified")]
    shops = details(list(modified), parse_joysound, unchanged, session, delay,
                    allow_unlisted=True)
    return [{**shop, "modified": modified[shop["url"]]} for shop in shops]


def parse_cotedazur(markup):
    shops = []
    for name, lat, lng, address, page, number in COTE_ENTRY.findall(markup):
        item = shop_data("コート・ダジュール", f"cd-{number}", name, address,
                         lat, lng, COTE_BASE + page)
        if item:
            shops.append(item)
    return shops


def cotedazur_shops(session, delay, previous=()):
    """一覧の XML に予約ページがないので、まだ分からない店だけ店のページを読む。"""
    resp = request(session, f"{COTE_BASE}/branch/data/branch/shopinfo.xml", entry=True)
    resp.raise_for_status()
    shops = parse_cotedazur(resp.text)
    if not shops:
        raise ValueError("Cote d'Azur shop XML contains no valid entries")
    old = {shop["id"]: shop for shop in previous}
    pacer = RequestPacer(delay)
    for shop in shops:
        if "reserve" in old.get(shop["id"], {}):
            shop["reserve"] = old[shop["id"]]["reserve"]
            continue
        pacer.wait()
        page = request(session, shop["url"])  # 新しい店のページの 403 は一覧の失敗（前回の一覧を使う）。止めの記録は書かない
        if page.status_code in (404, 410):
            continue
        page.raise_for_status()
        shop["reserve"] = reserve_link("コート・ダジュール", page.text)
    return shops


def round1_has_karaoke(markup):
    """Ignore karaoke links outside the 'facilities available' section."""
    without_scripts = re.sub(r"(?is)<!--.*?-->|<(script|style).*?</\1>", " ", markup)
    without_scripts = re.sub(r'<img[^>]*alt="([^"]*)"[^>]*>', r" \1 ", without_scripts)
    content = re.sub(r"<[^>]+>", " ", without_scripts)
    section = re.search(
        r"店舗で遊べる施設(?!.*店舗で遊べる施設)(.*?)(?:お知らせ|Posts by)",
        content, re.S
    )
    return bool(section) and "カラオケ" in section.group(1)


def parse_round1(url, markup, facility_markup):
    if ROUND1_ERROR in markup or not round1_has_karaoke(facility_markup):
        return None
    title = re.search(
        r"<title>(?:【ラウンドワン】|ラウンドワン\s*\|\s*)?(?:ラウンドワン\s*)?([^｜|<]+)",
        markup,
    )
    coords = re.search(r"(\d{2}\.\d{4,})\s*,\s*(1\d{2}\.\d{4,})", markup)
    address = re.search(r"〒\d{3}[-－]\d{4}\s*(?:<br\s*/?>)?\s*([^<&]+)", markup)
    if not all((title, coords, address)):
        return None
    slug = url.rsplit("/", 1)[1].removesuffix(".html")
    return shop_data("ROUND1", f"r1-{slug}", title.group(1),
                     address.group(1), coords.group(1), coords.group(2), url, reserve=ROUND1_RESERVE)


def round1_shops(session, previous, delay):
    """Discover new facilities and check the known ones for actual closure."""
    pacer = RequestPacer(delay)
    slugs = {}
    for area in range(1, ROUND1_AREAS + 1):
        pacer.wait()
        resp = request(session, f"{ROUND1_BASE}/area0{area}.html")
        resp.raise_for_status()
        slugs.update(dict.fromkeys(ROUND1_LINK.findall(resp.text)))
    if not slugs:
        raise ValueError("ROUND1 area pages contained no store links")
    urls = [f"{ROUND1_BASE}/tenpo/{slug}.html" for slug in slugs]
    listed = set(urls)
    known = [{**shop, "reserve": ROUND1_RESERVE} for shop in previous if shop["url"] in listed]

    def is_live(shop):
        pacer.wait()
        try:
            resp = worker_session().head(shop["url"], timeout=25, allow_redirects=False)
            if resp.status_code in (429, 503):
                raise FetchStopped(f"ROUND1 throttled: HTTP {resp.status_code}")
            return shop, resp.status_code not in (301, 302, 404, 410)
        except requests.RequestException as exc:
            # A timeout or 5xx cannot be used as evidence for a closure.
            print(f"ROUND1 HEAD inconclusive {shop['id']}: {exc}", flush=True)
            return shop, True

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        retained = [shop for shop, live in pool.map(is_live, known) if live]

    def parse_new(url, markup):
        if ROUND1_ERROR in markup:
            return None
        pacer.wait()
        resp = request(worker_session(), url.replace("/tenpo/", "/facility/"))
        if resp.status_code in (404, 410):
            return None
        resp.raise_for_status()
        return parse_round1(url, markup, resp.text)

    return details(urls, parse_new, retained, session, delay,
                   allow_unlisted=True, pacer=pacer)


def parse_banban(url, markup):
    name = re.search(r"<title>\s*カラオケBanBan\s*([^|<]+)", markup)
    coords = re.search(r"center=(\d{2}\.\d+),(1\d{2}\.\d+)", markup)
    address = re.search(r"〒\d{3}-\d{4}\s*(?:<br\s*/?>)?\s*([^<]+)", markup)
    hours = re.search(r"営業時間[:：]\s*(?:<[^>]+>\s*)*([^<]{3,40})", markup)
    if not all((name, coords, address)):
        return None
    number = url.rsplit("/", 1)[1].removesuffix(".html")
    return shop_data("BanBan", f"bb-{number}", name.group(1), address.group(1),
                     coords.group(1), coords.group(2), url, hours.group(1) if hours else "",
                     reserve_link("BanBan", markup))


def banban_shops(session, previous, delay):
    """The area pages also list sister brands such as カラオケALL; keep BanBan only."""
    pacer = RequestPacer(delay)
    urls = []
    for area in range(1, 48):
        pacer.wait()
        resp = request(session, f"{BANBAN_BASE}/shop-area/{area:02d}.html")
        if resp.status_code == 404:
            continue
        resp.raise_for_status()
        urls.extend(BANBAN_LINK.findall(resp.text))
    if not urls:
        raise ValueError("BanBan area pages contained no store links")
    # A few pages have no map; those shops cannot be placed and are left out
    return details(urls, parse_banban, previous, session, delay, allow_unlisted=True, pacer=pacer)


def joyjoy_prefecture(postal):
    for prefecture, prefixes in JOYJOY_POSTAL.items():
        if postal[:2] in prefixes:
            return prefecture
    return None


def parse_joyjoy(url, markup):
    """Some addresses omit the prefecture, so it comes from the postal code."""
    name = re.search(r"<h2[^>]*>\s*([^<]+?)\s*<span>", markup)
    lat = re.search(r"!3d(\d{2}\.\d+)", markup)
    lng = re.search(r"!2d(1\d{2}\.\d+)", markup)
    address = re.search(r"ADDRESS.*?<td>\s*(?:（新）\s*)?(?:〒?(\d{3})-\d{4}\s*)?([^<]+)", markup, re.S)
    if not all((name, lat, lng, address)):
        return None
    # Moved addresses read "（新）〒... new （旧）〒... old"
    text = normalize(address.group(2).split("（旧）")[0])
    if not PREFECTURE.match(text):
        prefecture = "愛知県" if text.startswith("名古屋市") else joyjoy_prefecture(address.group(1) or "")
        if not prefecture:
            return None
        text = prefecture + text
    slug = url.rsplit("/", 1)[1]
    hotpepper = JOYJOY_HOTPEPPER.search(markup)
    reserve = f"https://www.hotpepper.jp/strJ{hotpepper.group(1)}/yoyaku/hpds/" if hotpepper else ""
    return shop_data("JOYJOY", f"jj-{slug}", name.group(1), text, lat.group(1), lng.group(1), url,
                     reserve=reserve)


def joyjoy_shops(session, previous, delay):
    pacer = RequestPacer(delay)
    pacer.wait()
    top = request(session, f"{JOYJOY_BASE}/", entry=True)
    top.raise_for_status()
    slugs = {}
    for area in dict.fromkeys(re.findall(r'href="/store/index/(\d+)"', top.text)):
        pacer.wait()
        resp = request(session, f"{JOYJOY_BASE}/store/index/{area}")  # 地域ページの 403 は一覧の失敗（止めの記録は書かない）
        resp.raise_for_status()
        slugs.update(dict.fromkeys(JOYJOY_LINK.findall(resp.text)))
    if not slugs:
        raise ValueError("JOYJOY area pages contained no store links")
    # 予約窓口は後から載ることがあるので、まだない店は毎回読み直す
    previous = [shop for shop in previous if shop.get("reserve")]
    shops = details([f"{JOYJOY_BASE}/store/view/{slug}" for slug in slugs], parse_joyjoy,
                    previous, session, delay, allow_unlisted=True, pacer=pacer)
    # The same page is linked under more than one spelling of its slug
    return list({shop["address"]: shop for shop in reversed(shops)}.values())[::-1]


def parse_clubdam(url, markup):
    title = re.search(r"<title>[^<]*?&nbsp;\s*([^<]+)", markup)
    coords = re.search(r"[?&;]ll=(\d{2}\.\d+),(1\d{2}\.\d+)", markup)
    latlng = coords.groups() if coords else None
    embed = re.search(r"!2d(1\d{2}\.\d+)!3d(\d{2}\.\d+)", markup)
    if embed and not latlng:
        latlng = embed.group(2), embed.group(1)
    address = re.search(r"住所：</dt>\s*<dd>\s*(?:〒(?:\s|&nbsp;)*\d{3}-\d{4})?(?:&nbsp;)?\s*([^<]+)", markup)
    if not all((title, latlng, address)):
        return None
    name = unicodedata.normalize("NFKC", html_lib.unescape(title.group(1)))
    name = re.sub(r"^カラオケ\s*CLUB\s*DAM\s*", "", name)
    name = re.sub(r"\s*(?:\(セルフカラオケ\)|【[^】]*】)", "", name).strip()
    return shop_data("CLUB DAM", f"dam-{name}", name, address.group(1),
                     latlng[0], latlng[1], url, reserve=reserve_link("CLUB DAM", markup))


def clubdam_shops(session, previous, delay):
    time.sleep(delay)
    resp = request(session, CLUBDAM_LIST)
    resp.raise_for_status()
    urls = CLUBDAM_LINK.findall(resp.text)
    if not urls:
        raise ValueError("CLUB DAM shop list contained no store links")
    return details(urls, parse_clubdam, previous, session, delay)


def parse_utahiroba(url, markup):
    # 予約フォームへのリンクは相対パスで、店名が日本語のまま書かれている
    reserve = reserve_link("歌広場", markup)
    name = re.search(r"<title>\s*([^｜|<]+)", markup)
    lat = re.search(r"!3d(\d{2}\.\d+)", markup)
    lng = re.search(r"!2d(1\d{2}\.\d+)", markup)
    address = re.search(r">住所</div>\s*</div>\s*<div[^>]*>\s*<div[^>]*>\s*([^<]+)", markup)
    hours = re.search(r">営業時間</div>\s*</div>\s*<div[^>]*>\s*<div[^>]*>\s*([^<]{3,60})", markup)
    if not all((name, lat, lng, address)):
        return None
    return shop_data("歌広場", "uh-" + url.rsplit("/", 1)[1], name.group(1), address.group(1),
                     lat.group(1), lng.group(1), url, hours.group(1) if hours else "",
                     urljoin(UTAHIROBA_BASE, quote(reserve, safe=":/?=&%")) if reserve else "")


# 歌広場の一覧のページは 1.5 秒以上あけて取る（料金の取得 update_utahiro_prices.py の INTERVAL と同じ）。新しい店のページは
# 並列（WORKERS）で、開始の間隔を同じ 1.5 秒にする（通信の失敗の読み直しは、この間隔の外で起きることがある）。
# 一覧の取得が 403 を受けても止めの記録は書かない（同じ回の料金の取得が、1 件目で受けて記録する）
UTAHIROBA_DELAY = 1.5


def utahiroba_shops(session, previous, delay):
    pacer = RequestPacer(max(delay, UTAHIROBA_DELAY))
    paths = {}
    for page in range(1, 40):  # bound pagination on a broken site
        pacer.wait()
        resp = request(session, f"{UTAHIROBA_BASE}/shops/search?ible-categoryselectbox1=&page={page}")
        if resp.status_code == 404 and paths:  # past the last page
            break
        resp.raise_for_status()
        found = dict.fromkeys(UTAHIROBA_LINK.findall(resp.text))
        if not found.keys() - paths.keys():
            break
        paths.update(found)
    if not paths:
        raise ValueError("Utahiroba search pages contained no store links")
    return details([UTAHIROBA_BASE + path for path in paths], parse_utahiroba, previous,
                   session, delay, pacer=pacer)


# 公式サイトに止められたとき（site_stop.py）の記録がある元データ（source の中）。チェーン → ファイル名。
# 待っているあいだは、そのチェーンの店の一覧も取り直さない
# カラオケ館の記録は source/ocr.json（OCR の流れの ocr/plan.py が作り、ocr/merge.py が書く）。refresh は、待っているあいだ読むだけで書かない
# （refresh も ocr.json を書くと、OCR の積みと rebase でぶつかる。scripts/push_data.sh の冒頭）
STOP_FILES = {"ビッグエコー": "chain_prices.json", "まねきねこ": "maneki_prices.json", "JOYSOUND": "joysound_prices.json",
              "コート・ダジュール": "cotedazur_prices.json", "JOYJOY": "joyjoy_prices.json", "歌広場": "utahiro_prices.json",
              "カラオケ館": "ocr.json"}
# 店の一覧の取得が止められたとき、止められた記録を元データに書かないチェーン。歌広場は同じ回の料金の取得が 1 件目で受けて記録する。
# カラオケ館は ocr.json を書くのが OCR の流れだけなので、一覧の取得が止められても書かない（待ちは書かれず、次の回にまた一覧を取りに行く。
# 画像・ページの取得が止められれば OCR の流れが記録する）
NO_STOP_NOTE = ("歌広場", "カラオケ館")


def note_stop(chain, error):
    """店の一覧の取得が公式サイトに止められた（429・503、または一覧・入口が 403）。そのチェーンの元データに記録して、
    同じ回の料金の取得と次の回からの一覧・料金の取得を待たせる（site_stop.py）。ファイルが無い・読めないときは書かない。"""
    if chain not in STOP_FILES or chain in NO_STOP_NOTE:
        return
    record = site_stop.record_into(ROOT / "source" / STOP_FILES[chain], getattr(error, "status", "") or "HTTP 429/503",
                                   int(time.time()))
    if record:
        print(f"{chain}: {site_stop.describe(record)}", flush=True)


def update_chains(delay=DELAY):
    old_doc = read_json(DATA / "chains.json", {"updated_at": 0, "shops": []})
    old = old_doc["shops"]
    session = http_session()
    results = []
    failures = []
    chains = ("ビッグエコー", "カラオケ館", "まねきねこ",
              "JOYSOUND", "コート・ダジュール", "ROUND1",
              "BanBan", "JOYJOY", "CLUB DAM", "歌広場")
    for chain in chains:
        previous = [s for s in old if s["chain"] == chain]
        try:
            # 料金の取得が公式サイトに止められて待っているあいだ（site_stop.py）は、店の一覧も取り直さない
            stopped = site_stop.load_from(ROOT / "source" / STOP_FILES[chain]) if chain in STOP_FILES else None
            if site_stop.active(stopped, int(time.time())):
                print(f"{chain}: {site_stop.describe(stopped)}。店の一覧も取り直しません", flush=True)
                current = previous
            elif chain == "ビッグエコー":
                current = be_shops(session, delay, previous)
            elif chain == "カラオケ館":
                time.sleep(delay)
                xml = request(session, "https://karaokekan.jp/sitemap.xml")
                xml.raise_for_status()
                urls = re.findall(r"<loc>(https://karaokekan\.jp/shop/detail/\d+)</loc>", xml.text)
                if not urls:
                    raise ValueError("Karaoke-kan sitemap contains no store URLs")
                current = details(urls, parse_kan, previous, session, delay)
            elif chain == "まねきねこ":
                current = details(maneki_urls(session, delay), parse_maneki, previous, session, delay,
                                  allow_unlisted=True)
            elif chain == "JOYSOUND":
                current = joysound_shops(session, previous, delay)
            elif chain == "コート・ダジュール":
                current = cotedazur_shops(session, delay, previous)
            elif chain == "ROUND1":
                current = round1_shops(session, previous, delay)
            elif chain == "BanBan":
                current = banban_shops(session, previous, delay)
            elif chain == "JOYJOY":
                current = joyjoy_shops(session, previous, delay)
            elif chain == "CLUB DAM":
                current = clubdam_shops(session, previous, delay)
            elif chain == "歌広場":
                current = utahiroba_shops(session, previous, delay)
            else:
                raise AssertionError(f"Unsupported chain {chain}")
            if not current or len(current) < 0.8 * len(previous):
                raise ValueError(f"Shop count decreased: {len(previous)} -> {len(current)}")
        except (FetchStopped, requests.RequestException, ValueError, KeyError, TypeError, AttributeError) as exc:
            failures.append(chain)
            current = previous
            print(f"{chain}: failed ({exc}); old data retained", flush=True)
            if isinstance(exc, FetchStopped):
                note_stop(chain, exc)
        print(f"{chain}: {len(current)} shops", flush=True)
        results.extend(current)
    # ここで取り直さないチェーン（メガビッグは update_megabig.py が毎回一覧を読む）の行は前回の一覧から引き継ぐ。
    # 落とすと update_megabig.py の前回の行が空になり、検査が店の数の減少で chains.json 全体を前回に戻す（ICRITIC-01）
    others = [shop for shop in old if shop.get("chain") not in chains]
    if others:
        print(f"other chains: {len(others)} shops kept from the previous list", flush=True)
        results.extend(others)
    if not results:
        raise ValueError("No chain shops available")
    publish("chains.json", results, old_doc["updated_at"] if failures else int(time.time()))
    return not failures


def main():
    argp = argparse.ArgumentParser(description="Update karaoke price JSON files from public shop pages")
    argp.add_argument("target", choices=("all", "jankara", "chains"))
    argp.add_argument("--delay", type=float, default=DELAY, help="Minimum per-source request spacing; default 0.20s")
    args = argp.parse_args()
    if args.delay < 0.125:
        argp.error("--delay must be at least 0.125 seconds to avoid excessive request volume")
    actions = {
        "jankara": lambda: update_jankara(delay=args.delay),
        "chains": lambda: update_chains(delay=args.delay),
    }
    all_ok = True
    if args.target == "all":
        # Independent site groups run simultaneously. The Big Echo prices are fetched by update_chain_prices.py.
        with ThreadPoolExecutor(max_workers=2) as pool:
            chain_future = pool.submit(update_chains, delay=args.delay)
            jankara_future = pool.submit(update_jankara, delay=args.delay)
            futures = {
                "jankara": jankara_future,
                "chains": chain_future,
            }
            for name, future in futures.items():
                try:
                    if not future.result():
                        all_ok = False
                except (FetchStopped, requests.RequestException, ValueError, KeyError, TypeError) as exc:
                    all_ok = False
                    print(f"{name} aborted: {exc}", file=sys.stderr, flush=True)
    else:
        try:
            all_ok = actions[args.target]()
        except (FetchStopped, requests.RequestException, ValueError, KeyError, TypeError) as exc:
            all_ok = False
            print(f"{args.target} aborted: {exc}", file=sys.stderr, flush=True)
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
