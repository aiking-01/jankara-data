#!/usr/bin/env python3
"""公式のメガビッグ店舗ページから店舗情報と料金表を取得する。金額への変換は web/megabig.js が行う。

- 店の一覧（/shop/）は毎回 1 回読む。店のページは crawl_plan.py で 3 日に 1 回ずつ、古い順に読む。
  リクエストの間は 1 秒以上あける。閉店の日付を過ぎた店（店名の【YYYY/M/D閉店】）は読まない。
- 通信の失敗（タイムアウト、接続エラー、本文の欠け、5xx、429）では前回の記録を残す。確認日時は進まないので、
  続けば 14 日で publish.py が配らなくなる。429・503 のとき、店の一覧の 403 のとき、店のページの 403 が別々の 3 店続いた
  とき（前から失敗している店の 403 は、その回に店のページが 1 回でも取れた後は数えない）は、残りの店も取らず、そのあと 2 日
  （続けば 7 日・30 日）はメガビッグを取りに行かない（site_stop.py。記録は source/megabig_prices.json の最上位の stopped。
  店の一覧も読まない）。1 店だけの 403 は、その店の失敗（前回の記録を残す）。1 回の実行で 403 が 10 回に達したら、残りは取らない。
  待ちが明けた後も、最後に止められてから 60 日のあいだは、1 回に取る店は普段の割り当て（3 日に 1 回分）まで。
- ページは読めたのに料金表がない・読めない（404 も含む）ときは、その日のうちに料金なしの記録（missing）にする。
  前回の金額は残さない。記録は残すので、店数の減少として検査に止められない。
- 一覧から消えた店と閉店した店は料金の記録を消す（店の一覧 chains.json の行は残す。理由は MAX_REMOVED を参照）。
- 料金のセルは数字（とカンマと円）だけを読む。「-」はその曜日は提供なしとして残す。読めないセルのある表は捨て、
  備考と一緒に skipped に残す（変換はその店を出さず、警告に出す）。
- #price の HTML コメントは読む前に取り除く（去年の告知がコメントで残っている）。表の外の文（notices）と
  #price のリンク（links）も残し、変換で期間料金の告知を判定する。
- CRAWL_DEADLINE を過ぎたら残りの店は取らずに、そこまでの分を保存して終わる。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup, Comment

sys.path.insert(0, str(Path(__file__).resolve().parent))
import crawl_plan  # noqa: E402
import net  # noqa: E402
import site_stop  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
CHAIN_FILE = ROOT / "chains.json"
PRICE_FILE = ROOT / "source" / "megabig_prices.json"
SOURCE = "source/megabig_prices.json"
INDEX_URL = "https://megakara.jp/shop/"
CHAIN = "メガビッグ"
USER_AGENT = "karaoke-auto-getter/1.0 (public price data; GitHub Actions)"
DELAY = 1.0  # リクエストの間隔（秒）
PREFIX = "mb-"
# 公式サイトに断られたとみなして残りを取らない状態
STOP_CODES = (403, 429, 503)
# ページがない。料金なしの記録にする
GONE_CODES = (404, 410)
# 1 回に消す料金の記録の数。validate_data.py は小さいチェーンでも 3 店以上の減少を異常として、
# チェーンの元データ全体を前回に戻す。それより多く一覧から消えたときは、一覧の読み違いとみなして消さない
MAX_REMOVED = 2
PREFECTURE = re.compile(r"^(北海道|東京都|大阪府|京都府|.{2,3}県)")
SHOP_PATH = re.compile(r"^/shop/(\d{3,6})/?$")
MAP_COORDINATES = re.compile(r"!2d(-?\d+(?:\.\d+)?)!3d(-?\d+(?:\.\d+)?)")
CLOSED = re.compile(r"【(\d{4})/(\d{1,2})/(\d{1,2})閉店】")
PRICE_CELL = re.compile(r"[¥]?(\d{1,3}(?:,\d{3})+|\d+)円?")
# page_text（30 分の表の無いページの控え）に残す文字の長さの上限と、画像の URL の読み方
PAGE_TEXT_MAX = 20000
SRCSET_SPLIT = re.compile(r",\s+|(?<=\d[xw]),")
IMAGE_PATH = re.compile(r"\.(?:png|jpe?g|gif|webp|svg|avif)(?:[?#]|$)", re.I)
DASHES = {"-", "‐", "‑", "‒", "–", "—", "―", "−", "ー"}
# 表の外の文として読む要素（入れ子は外側だけ）
JST = timezone(timedelta(hours=9))
BLOCKS = ("h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "dt", "dd", "caption", "figcaption", "blockquote")


class Stopped(Exception):
    """公式サイトに断られた（403・429・503）。残りの店は取らない。status は止めの記録（site_stop.py）に書く。"""

    def __init__(self, message: str, status: str = ""):
        super().__init__(message)
        self.status = status or message.split(":")[0]


class Forbidden(Exception):
    """店のページが 403。その店の失敗にするか、別々の店で続いたとき止められたとみなす（site_stop.Streak）。"""


class Failed(Exception):
    """通信の失敗（5xx など）。前回の記録を残す。"""


class Gone(Exception):
    """ページがない（404・410）。料金なしの記録にする。"""


def clean(value: str | None) -> str:
    return " ".join((value or "").replace("\xa0", " ").split())


def fetch(fetcher: net.Fetcher, url: str, entry: bool = False) -> str:
    """HTML を読む。通信の失敗は requests の例外か Failed、締め切りは net.OutOfTime を投げる。
    429・503 は Stopped。403 は、入口（店の一覧。entry=True）なら Stopped、店のページなら Forbidden。"""
    response = fetcher.get(url, html=True)
    if response.status_code in STOP_CODES and (entry or response.status_code != 403):
        raise Stopped(f"HTTP {response.status_code}: {url}", f"HTTP {response.status_code}")
    if response.status_code == 403:
        raise Forbidden(f"HTTP 403: {url}")
    if response.status_code in GONE_CODES:
        raise Gone(f"HTTP {response.status_code}: {url}")
    if response.status_code != 200:
        raise Failed(f"HTTP {response.status_code}: {url}")
    # 閉店した店のページが一覧などへ転送されると、別の店の情報を読んでしまう
    final = getattr(response, "url", None) or url
    if urlsplit(final).path.rstrip("/") != urlsplit(url).path.rstrip("/"):
        raise Gone(f"別のページへ転送されました: {final}")
    response.encoding = "utf-8"
    return response.text


def field_text(soup: BeautifulSoup, label: str) -> str:
    for term in soup.select("dt"):
        if clean(term.get_text(" ", strip=True)).startswith(label):
            definition = term.find_next_sibling("dd")
            return clean(definition.get_text(" ", strip=True)) if definition else ""
    return ""


def cell_text(cell) -> str | None:
    """金額のセルを数字だけの文字列にする。「-」は "-"。それ以外（「980円※2」など）は None。"""
    text = re.sub(r"\s+", "", unicodedata.normalize("NFKC", cell.get_text("", strip=True)))
    if text in DASHES:
        return "-"
    match = PRICE_CELL.fullmatch(text)
    return match.group(1).replace(",", "") if match else None


def parse_sections(root) -> tuple[list[dict], list[dict]]:
    """#price の .tbl-wrap を表にする。読めない表は捨てて (時間帯, 見出し, 備考, 理由) を返す。
    捨てた表の備考も残す（期間料金や 1 人の料金の文が書いてあれば、変換で店ごと判定に使う）。"""
    sections, skipped = [], []
    for wrapper in root.select(".tbl-wrap"):
        table = wrapper.select_one("table.tbl")
        titlebar = wrapper.select_one(".tbl-ttl")
        head = table.select_one("tr.fttitle") if table else None
        cells = head.select("th,td") if head else []
        time_text = clean(titlebar.get_text(" ", strip=True)) if titlebar else ""
        title = clean(cells[0].get_text("", strip=True)) if cells else ""
        note = clean(" ".join(p.get_text(" ", strip=True) for p in table.select("tr.txtbox p"))) if table else ""

        def skip(reason: str) -> None:
            skipped.append({"time": time_text, "title": title, "note": note, "reason": reason})

        if not table or not titlebar or len(cells) < 2:
            skip("shape")
            continue
        header = [title]
        header.extend(clean(cell.get_text(" ", strip=True)) for cell in cells[1:])
        rows, reason = [], ""
        for row in table.select("tr.pricebox"):
            name = row.find("th")
            values = [cell_text(cell) for cell in row.select("td")]
            if not name or len(values) != len(header) - 1:
                reason = "shape"
                break
            if any(value is None for value in values):
                reason = "price-cell"
                break
            rows.append([clean(name.get_text(" ", strip=True)), *values])
        if reason or not rows:
            skip(reason or "no-rows")
            continue
        heading = next((clean(h.get_text(" ", strip=True)) for h in wrapper.find_all_previous("h3")
                        if clean(h.get_text(" ", strip=True))), "")
        sections.append({
            "heading": heading,
            "time": time_text,
            "title": title,
            "note": note,
            "header": header,
            "rows": rows,
        })
    return sections, skipped


def notices_of(root) -> list[str]:
    """表の外の文（見出し、お知らせ）を要素ごとに返す。期間料金の告知は変換で判定する。"""
    copy = BeautifulSoup(str(root), "html.parser")
    for wrapper in copy.select(".tbl-wrap"):
        wrapper.decompose()
    texts = []
    outer = [element for element in copy.find_all(BLOCKS) if not element.find_parent(BLOCKS)]
    for element in outer:
        text = clean(element.get_text(" ", strip=True))
        if text and text not in texts:
            texts.append(text)
        element.decompose()
    rest = clean(copy.get_text(" ", strip=True))
    if rest and rest not in texts:
        texts.append(rest)
    return texts


def price_record(soup: BeautifulSoup, url: str, hours: str, now: int) -> dict:
    """料金の記録。料金表がない・読めないときは missing の付いた記録（料金なし）。"""
    root = soup.select_one("#price")
    if root is None:
        return missing_record(url, hours, now, "no-price-table")
    for comment in root.find_all(string=lambda value: isinstance(value, Comment)):
        comment.extract()
    sections, skipped = parse_sections(root)
    if not any("30分" in unicodedata.normalize("NFKC", section["title"]) for section in sections):
        return {**missing_record(url, hours, now, "no-slot-table"), "page_text": page_text(root, url, sections, skipped)}
    links = []
    for anchor in root.select("a[href]"):
        link = urljoin(url, anchor.get("href", ""))
        if link not in links:
            links.append(link)
    record = {
        "hours": hours,
        "sections": sections,
        "notices": notices_of(root),
        "links": links,
        "page": url,
        "scope": "all",
        "checked_at": now,
    }
    if skipped:
        record["skipped"] = skipped
    # .tbl-wrap の外の表は読んでいない料金表かもしれない（期間料金など）
    extra = [table for table in root.find_all("table") if not table.find_parent(class_="tbl-wrap")]
    if extra:
        record["unread_tables"] = len(extra)
    return record


def absolute_url(url: str, value: str) -> str:
    """絶対の URL。URL として読めない値はそのまま返す（控えを残すだけの所で、店ごと読めなくしない）。"""
    try:
        return urljoin(url, value)
    except ValueError:
        return value


def image_urls(root, url: str) -> list[str]:
    """画像の URL。遅延読み込みの画像は、src が仮の画像で、本当の URL は data-src などにある。data: の中身は残さない。"""
    found = []
    for image in root.select("img,source"):
        for name, value in image.attrs.items():
            if not isinstance(value, str):
                continue
            if name.endswith("srcset"):
                values = [part.split()[0] for part in SRCSET_SPLIT.split(value) if part.strip()]
            elif name == "src" or (name.startswith("data-") and ("src" in name or IMAGE_PATH.search(value))):
                values = [value.strip()]
            else:
                continue
            for item in values:
                link = absolute_url(url, item)
                if item and not item.lower().startswith("data:") and link not in found:
                    found.append(link)
    return found


def page_text(root, url: str, sections: list, skipped: list) -> dict:
    """30 分の表の無いページの #price に何が書いてあったか。今の変換は読まない。
    告知・リンク・ほかの表を残しておかないと、公式に数字が無いのか、読めていないだけかを元データから確かめられない。
    text は #price の全部の文字（1 行に 1 つ）。notices は .tbl-wrap を除き、skipped はセルを持たないので、捨てた表の中身はここにだけ残る。
    PAGE_TEXT_MAX で切る。切ったかどうかは text_length（切る前の長さ）で分かる。"""
    links = []
    for anchor in root.select("a[href]"):
        link = absolute_url(url, anchor.get("href", ""))
        if link not in links:
            links.append(link)
    text = "\n".join(filter(None, (clean(part) for part in root.stripped_strings)))
    return {
        "text": text[:PAGE_TEXT_MAX],
        "text_length": len(text),
        "notices": notices_of(root),
        "links": links,
        "images": image_urls(root, url),
        "sections": sections,
        "skipped": skipped,
        "tables": len(root.find_all("table")),
    }


def missing_record(url: str, hours: str, now: int, reason: str) -> dict:
    return {"hours": hours, "sections": [], "missing": reason, "page": url, "scope": "all", "checked_at": now}


def shop_info(shop_id: str, url: str, soup: BeautifulSoup) -> dict | None:
    """店の一覧の行。店名・住所・営業時間・地図のどれかが読めなければ None。"""
    heading = next((h for h in soup.select("h1,h2")
                    if "メガビッグ" in clean(h.get_text(" ", strip=True))), None)
    if heading is None:
        return None
    name = clean(heading.get_text(" ", strip=True))
    name = re.sub(r"^カラオケ\s*メガビッグ\s*", "", name)
    address = unicodedata.normalize("NFKC", field_text(soup, "住所"))
    address = re.sub(r"〒?\s*\d{3}-\d{4}", "", address)
    address = re.sub(r"\s+", "", address)
    prefecture = PREFECTURE.match(address)
    hours = field_text(soup, "営業時間")
    map_frame = soup.select_one('iframe[src*="google.com/maps/embed"]')
    map_src = map_frame.get("src", "") if map_frame else ""
    coordinates = MAP_COORDINATES.search(map_src)
    if not name or not prefecture or not address or not hours or not coordinates:
        return None
    booking = next((urljoin(url, a.get("href", "")) for a in soup.select("a[href]")
                    if "WEB予約" in clean(a.get_text(" ", strip=True))
                    and urlsplit(urljoin(url, a.get("href", ""))).scheme == "https"), "")
    return {
        "id": PREFIX + shop_id,
        "chain": CHAIN,
        "name": name,
        "prefecture": prefecture.group(1),
        "address": address,
        "hours": hours,
        "lat": round(float(coordinates.group(2)), 6),
        "lng": round(float(coordinates.group(1)), 6),
        "url": url,
        "reserve": booking,
    }


def parse_shop(shop_id: str, url: str, markup: str, now: int | None = None) -> tuple[dict | None, dict]:
    """(店の一覧の行か None, 料金の記録) を返す。料金表が読めなければ missing の付いた記録。"""
    now = int(time.time()) if now is None else now
    soup = BeautifulSoup(markup, "html.parser")
    shop = shop_info(shop_id, url, soup)
    if shop is None:
        return None, missing_record(url, "", now, "unreadable-shop")
    return shop, price_record(soup, url, shop["hours"], now)


def shop_urls(markup: str) -> dict[str, str]:
    """一覧の店の ID と URL。読めなければ空。"""
    soup = BeautifulSoup(markup, "html.parser")
    found = {}
    for link in soup.select("a[href]"):
        absolute = urljoin(INDEX_URL, link.get("href", ""))
        if urlsplit(absolute).hostname != "megakara.jp":
            continue
        match = SHOP_PATH.fullmatch(urlsplit(absolute).path)
        if match:
            found[PREFIX + match.group(1)] = f"https://megakara.jp/shop/{match.group(1)}/"
    return dict(sorted(found.items()))


def closed(row: dict | None, now: int) -> bool:
    """店名の【YYYY/M/D閉店】の日付を過ぎた店（アプリも表示しない）。"""
    match = CLOSED.search((row or {}).get("name", ""))
    if not match:
        return False
    try:
        end = datetime(*map(int, match.groups()), tzinfo=JST) + timedelta(days=1)
    except ValueError:
        return False
    return now >= end.timestamp()


def read_json(path: Path, default: dict) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else default


def write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n",
                         encoding="utf-8")
    os.replace(temporary, path)


def committed_rows() -> dict:
    """最後にコミットした chains.json（git の HEAD）のメガビッグの行。読めなければ空。"""
    try:
        shown = subprocess.run(["git", "show", f"HEAD:./{CHAIN_FILE.name}"], cwd=CHAIN_FILE.parent,
                               capture_output=True, timeout=60)
        doc = json.loads(shown.stdout) if not shown.returncode else {}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}
    shops = doc.get("shops") if isinstance(doc, dict) else None
    return {row["id"]: row for row in shops or [] if isinstance(row, dict) and row.get("chain") == CHAIN and row.get("id")}


def update(log=print, fetcher: net.Fetcher | None = None, now: int | None = None) -> bool:
    """取得して保存する。通信の失敗がなければ True（締め切りで残した店は失敗に数えない）。

    一覧の行は前回の chains.json から引き継ぎ、今回取った店の行だけを読んだ内容に替える（取らなかった店・失敗した店の
    行はそのまま残る）。"""
    now = int(time.time()) if now is None else now
    old_chains = read_json(CHAIN_FILE, {"schema_version": 1, "updated_at": 0, "shops": []})
    old_prices = read_json(PRICE_FILE, {"schema_version": 1, "updated_at": 0, "shops": {}})
    previous = {row["id"]: row for row in old_chains.get("shops", []) if row.get("chain") == CHAIN}
    prices = dict(old_prices.get("shops", {}))
    # 前に止められた記録（site_stop.py）。待っているあいだは、店の一覧も含めて 1 回も通信せず、元データも書き換えない
    stopped, waiting = site_stop.check(old_prices.get("stopped"), now, log, CHAIN)
    if waiting:
        return True
    if not previous and prices:
        # 料金の記録はあるのに一覧の行がない＝ほかの手順が chains.json を書き直して行を落とした。その日に取った店の行だけを
        # 書くと、検査が店の数の減少で chains.json 全体を前回に戻してしまう（ICRITIC-01）
        previous = committed_rows()
        if previous:
            log(f"メガビッグ: chains.json に行がないので、最後にコミットした一覧の {len(previous)} 店の行を引き継ぎます")
    rows = dict(previous)
    fetcher = fetcher or net.Fetcher(USER_AGENT, label="メガビッグ")

    try:
        listed = shop_urls(fetch(fetcher, INDEX_URL, entry=True))
    except net.OutOfTime:
        log("メガビッグ: 締め切りを過ぎたので取りません")
        return True
    except Stopped as error:
        # 入口（店の一覧）で止められた。残りは取らず、止められた記録だけを書く（店の一覧 chains.json と料金は前回のまま）
        stopped = site_stop.after_stop(stopped, error.status, now)
        log(f"メガビッグ: 公式サイトに止められたので店の一覧も取りません ({error})")
        log(f"メガビッグ: {site_stop.describe(stopped)}")
        write_json(PRICE_FILE, site_stop.place(old_prices, stopped))
        return False
    except (Failed, Gone, requests.RequestException) as error:
        log(f"メガビッグ: 店の一覧を取れないので前回の記録を残します ({error})")
        return False
    earlier = {key: row.get("url") or f"https://megakara.jp/shop/{key[len(PREFIX):]}/"
               for key, row in previous.items() if key in prices}
    vanished = sorted(key for key in prices if listed and key not in listed)
    removed: list[str] = []
    if not listed:
        log("メガビッグ: 店の一覧から店を読めないので、前回の店を取り直します")
        urls = earlier
    elif len(vanished) > MAX_REMOVED:
        log(f"メガビッグ: 一覧から {len(vanished)} 店が消えたので、一覧の読み違いとみなして消しません")
        urls = {**earlier, **listed}
    else:
        removed.extend(vanished)
        urls = dict(listed)
    for key in sorted(key for key in urls if closed(previous.get(key), now)):
        if key in prices and len(removed) < MAX_REMOVED:
            removed.append(key)
    for key in removed:
        prices.pop(key, None)
        log(f"メガビッグ {key}: 一覧にないか閉店したので料金の記録を消します（店の一覧の行は残します）")
    targets = sorted(key for key in urls if key not in removed and not closed(previous.get(key), now))

    # 店ごとに 3 日に 1 回、古い順に取る（crawl_plan.py）。表の外の文を残していない古い形の記録は毎回取る
    def stale_format(key: str) -> bool:
        record = prices.get(key)
        return record is not None and "missing" not in record and "notices" not in record

    # 止められてから日の浅いあいだ（site_stop.FORGET）は、待ちが明けても 1 回に取る店は普段の割り当てまで
    # 前から失敗している店は、取る順の後ろに回し、その回に店のページが 1 回取れた後の 403 は数えない（1 店・数店だけがずっと 403 でも
    # チェーン全体を止めない）。数える前に読む（due が今回の店を tried に書くため）
    streak = site_stop.Streak(failing=crawl_plan.failing(SOURCE))
    due = crawl_plan.due(targets, prices.get, SOURCE, now, force=stale_format, limit=site_stop.quota(stopped, now, len(targets)),
                         failing_last=True)
    failed = []
    reached = 0  # 取りに行った店の数（打ち切った回に取らなかった店は、失敗に数えない。crawl_plan.release）
    for number, key in enumerate(due):
        time.sleep(DELAY)  # 一覧を読んだ直後も含め、リクエストの間を 1 秒以上あける
        url = urls[key]
        reached = number + 1
        try:
            markup = fetch(fetcher, url)
        except net.OutOfTime:
            reached = number
            log(f"メガビッグ: 締め切りを過ぎたので残りの {len(due) - number} 店は次回に取ります")
            break
        except Stopped as error:
            failed.extend(due[number:])
            stopped = site_stop.after_stop(stopped, error.status, now)
            log(f"メガビッグ {key}: 公式サイトに断られたので残りの店は前回の記録を残します ({error})")
            log(f"メガビッグ: {site_stop.describe(stopped)}")
            break
        except Forbidden as error:
            failed.append(key)
            if streak.forbidden(key):
                failed.extend(due[number + 1:])
                stopped = site_stop.after_stop(stopped, "HTTP 403", now)
                log(f"メガビッグ {key}: 別々の店のページが続けて 403 なので残りの店は前回の記録を残します ({error})")
                log(f"メガビッグ: {site_stop.describe(stopped)}")
                break
            log(f"メガビッグ {key}: 店のページが 403 のため前回の記録を残します ({error})")
            if streak.exceeded:
                failed.extend(due[number + 1:])
                log(f"::warning::メガビッグ: この回の 403 が {streak.total} 回に達したので、残りの店は取りません（止めの記録は書きません）")
                break
            continue
        except Gone as error:
            streak.ok()
            if key in rows:  # 店の一覧にない店の料金の記録は作らない
                prices[key] = missing_record(url, (prices.get(key) or {}).get("hours", ""), now, "not-found")
            log(f"メガビッグ {key}: ページがないので料金なしにします ({error})")
            continue
        except (Failed, requests.RequestException) as error:
            failed.append(key)
            log(f"メガビッグ {key}: 通信の失敗のため前回の記録を残します ({type(error).__name__}: {error})")
            continue
        streak.ok()
        try:
            shop, record = parse_shop(key[len(PREFIX):], url, markup, now)
        except (ValueError, KeyError, AttributeError, TypeError) as error:
            shop, record = None, missing_record(url, "", now, "unreadable-shop")
            log(f"メガビッグ {key}: ページを読めません ({type(error).__name__}: {error})")
        if shop is not None:
            rows[key] = shop
        elif key not in rows:
            log(f"メガビッグ {key}: 新しい店の情報を読めないので今回は加えません")
            continue
        prices[key] = record
        if record.get("missing"):
            log(f"メガビッグ {key}: 料金表がないので料金なしにします ({record['missing']})")
        for item in record.get("skipped", []):
            log(f"メガビッグ {key}: 読めない表を捨てました ({item['time'] or item['title']}: {item['reason']})")

    crawl_plan.release(SOURCE, due[reached:])
    chain_rows = [row for row in old_chains.get("shops", []) if row.get("chain") != CHAIN]
    chain_rows.extend(rows.values())
    chain_rows.sort(key=lambda row: (row.get("chain", ""), row.get("id", "")))
    write_json(CHAIN_FILE, {
        "schema_version": old_chains.get("schema_version", 1),
        "updated_at": old_chains.get("updated_at", 0) if failed else now,
        "shops": chain_rows,
    })
    write_json(PRICE_FILE, site_stop.place({
        "schema_version": 1,
        "updated_at": old_prices.get("updated_at", 0) if failed else now,
        "shops": dict(sorted(prices.items())),
    }, stopped))
    readable = sum(1 for record in prices.values() if not record.get("missing"))
    log(f"メガビッグ: 今回 {len(due)} 店を確認、料金表 {readable}/{len(prices)} 店 (失敗 {len(failed)})")
    return not failed


def main() -> int:
    try:
        return 0 if update(log=lambda line: print(line, flush=True)) else 1
    except (ValueError, KeyError, TypeError, OSError) as error:
        print(f"メガビッグの更新を中止: {error}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
