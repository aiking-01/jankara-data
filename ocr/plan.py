#!/usr/bin/env python3
"""OCR で読む画像を決めて、作業フォルダに置く。

対象は、カラオケ館の全店の 30 分料金の画像。前回読んだものと同じ画像（画像の sha256 で判断）は読み直さない。
まねきねこは対象にしない（OCR の結果を金額に使う変換がなく、PDF を取り直すだけ公式サイトへの負担になるため）。
maneki_targets は残してあるが呼ばない。source/ocr.json に残っているまねきねこの行は消さない（消すと ocr の店数が
大きく減り、validate_data.py が ocr.json ごと前回に戻してカラオケ館の更新も止まる）。

カラオケ館は、取れた画像の sha256 と取った時刻を kan_checks.json に書く。merge.py がこれを ocr.json の latest_key と
verified_at に移す（画像が読んだものと同じなら verified_at を進める）。scripts/web/ocr.js は、画像が変わったのに
まだ読めていない店と、14 日確かめられていない店を配らない。

あわせて、店ごとに公式の店ページ（karaokekan.jp/shop/detail/<店番号>）を取り（ページを確かめて 2 日たっていない店は取らない。
画像を確かめない店でも、ページの記録が古ければ取る）、料金のタブ（id="tabPriceCont1"〜、2〜8 個）の画像の番号
（.../shop2price/image/<店番号>/<番号>）を読んで kan_checks.json の page（checked_at と tabs）に書く（2026-12-10）。
このサイトは、今読んでいる画像（番号 0）ではなく、告知の画像（「期間の料金は店舗にお問い合わせください」）を 30 分料金のタブに
見せていた（3 店で確認）。scripts/web/ocr.js と scripts/v3/kan.mjs は、タブがちょうど 3 つで、30 分料金のタブ（tabs[0]）の画像が、
読み取った画像（番号 0）だと確かめられた店だけ金額を配る。
- ページは、HTML のコメント・script・style・noscript を除いてから読む。次を全部満たすときだけ tabs を書く: 入れ物 id="tabPriceCont1"〜n が
  順に 1 つずつ（2 ≦ n ≦ 8）／タブ 1 の見出しのボタン（data-bs-target="#tabPriceCont1"）の文字が「30分料金」／各タブに <img> がちょうど 1 つで、
  その src が https://karaokekan.net/shop2price/image/<その店の番号>/<番号> と全体で一致／ページ全体でもこの形の URL が n 回／
  タブ 1 に srcset・source・picture・iframe・object・embed・video・canvas・svg・style=・data-src が無い／タブ 1 に文字が無い
  （文字で期間の告知を出した店を配らないため）。タブが 3 つでない店は読めたことにして tabs の長さで残し、変換の側で配らない
- ページが取れない・形が想定と違う・画像の URL の店番号が違うなど、読めなかった店は、page に error を書く
  （tabs が無い記録＝読めなかった。前回の成功の記録を新しい成功として延ばさない）。ページがない（404・410）も同じ。理由の文は 200 字で切る
- ページの取得の通信の失敗（タイムアウトなど）は書かない。前回の記録が残り、14 日で配られなくなる
- ページの形の失敗（404・410 を含む）が続けて MASS_GONE 店あれば、サイトの作りが変わったとみなして、取るのをやめ、この回に確かめる予定だった
  残りの店のページに、通信せずに error を書く（前回の成功の記録を残さない＝その日から配らない）。通信の失敗が続けて MASS_GONE 店あれば、
  取るのをやめるが、何も書かない（前回の記録が残り、14 日で配られなくなる）
- 403・429・503 は断られているので、karaokekan.net（画像）と karaokekan.jp（店ページ）を 1 つのサイトとして、残りのページも画像も取らない
  （別の経路では試さない。前回の記録は残る）
- 30 分料金のタブの画像が番号 0 でない店（その店のページの記録は、この回に読めたものか保存してあるもの）は、その回の画像を取らない
  （配らない店の画像を確かめても意味が無く、公式への通信も減る）。ページが読めなかった店・記録の無い店の画像は取る
- 店は、確かめた時刻の古い順（min(画像を確かめた時刻, ページを確かめた時刻)。記録の無い店が先、ページが読めなかった店は後ろ）に回す。
  締め切りで届かなかった店は、次の回の先頭になる
- 1 回の実行で増える通信は、店の数（195）回まで（画像の取得と同じ間隔 DELAY。通信の失敗の読み直し、最大 3 回を除く。
  ページを確かめてから MIN_AGE 以内の店は取らない）
- 通信の失敗（タイムアウト、接続エラー、本文の欠け、5xx など）の店は書かない。前回の記録が残り、14 日で配られなくなる
- 画像がもうない（404・410）か画像でない応答は、その日のうちに料金なしにする（読んだ画像と一致しない印を書く）。
  ただし、それが 1 回の実行で多い（続けて 5 店、または取った店の 1 割を超えて 5 店以上）ときは、サイトの作り替えや
  200 で返る遮断のページとみなして通信の失敗と同じに扱い、その回の印は書かず、残りの画像も取らない
- 確かめてから 2 日たっていない店は取らない（3 日に 1 回の定期実行の間に手で動かしても、取り直さない）
- CRAWL_DEADLINE を過ぎたら残りは取らず、取れた分で続ける。届かなかったカラオケ館の店の数をログと targets: 行に出す

使い方: python ocr/plan.py <作業フォルダ>
作業フォルダに targets.json と kan_checks.json と画像を置く。
"""
from __future__ import annotations

import hashlib
import html as htmllib
import io
import json
import re
import subprocess
import sys
import time
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image, UnidentifiedImageError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import net  # noqa: E402

OCR_FILE = ROOT / "source" / "ocr.json"
USER_AGENT = "jankara-price-navi/1.0 (personal price comparison)"
DELAY = 1.0
LONG_SIDE = 1800  # 縦長の料金表を、数字が潰れない大きさにそろえる
KAN_IMAGE = "https://karaokekan.net/shop2price/image/{number}/0"  # 読み取る画像。公式のページが 30 分料金のタブに見せているとは限らない
KAN_PAGE = "https://karaokekan.jp/shop/detail/{number}"
# 店ページの料金のタブ。入れ物（div の id）は 1 から順に 2〜8 個。HTML のコメント・script・style・noscript は、先に取り除いてから読む
PAGE_HIDDEN = re.compile(r"<!--.*?-->|<(script|style|noscript)\b[^>]*>.*?</\1\s*>", re.S | re.I)
TAG_BODY = r"""(?:[^<>"']|"[^"]*"|'[^']*')*"""
PAGE_CONTAINER = re.compile(r"<div\b" + TAG_BODY + ">", re.I)
PAGE_TAG = re.compile(r"<[/!]?[A-Za-z]" + TAG_BODY + ">")
PAGE_IMG = re.compile(r"<img\b(" + TAG_BODY + ")>", re.I)
ATTR_ID = re.compile(r"""(?<![\w-])id\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)
ATTR_SRC = re.compile(r"""(?<![\w-])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))""", re.I)
ATTR_TARGET = re.compile(r"""(?<![\w-])data-bs-target\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)
BUTTON = re.compile(r"<button\b(" + TAG_BODY + ")>", re.I)
# 画像の URL（全体が一致するものだけ。後ろに .jpg・?x・#x・小数などが付くものは読まない）。ページ全体では、この形が出る回数も数える
PAGE_IMAGE = re.compile(r"https?://karaokekan\.net/shop2price/image/([0-9]+)/([0-9]+)(?![0-9/])")
PAGE_IMAGE_SRC = re.compile(r"https?://karaokekan\.net/shop2price/image/([0-9]+)/(0|[1-9][0-9]*)")
# 30 分料金のタブ（タブ 1）に、画像以外の見せ方や背景の画像があれば読まない
PAGE_FIRST_TAB_FORBIDDEN = re.compile(r"srcset|<source|<picture|<iframe|<object|<embed|<video|<canvas|<svg|style\s*=|data-src", re.I)
PAGE_TAB_MIN, PAGE_TAB_MAX = 2, 8  # タブの数。3 つでない店は、読めたことにして変換の側で配らない
PAGE_ERROR_LIMIT = 200  # error の文の長さ（merge.py の valid_page の上限）
FIRST_TAB_LABEL = "30分料金"
# 文字の読めない PDF は確かめる手段が OCR しかないので、2 通りに読んで一致を確かめる
TWICE = {"no-text", "covered-number"}
# 画像がもうないとき。ocr.json の key（sha256）とは一致しないので、その店は配られなくなる
GONE = {404, 410}
# 断られているとき。残りの画像も取らない
REFUSED = {403, 429, 503}
# 画像がない・画像でない応答がこれだけ続くか、取った店の GONE_SHARE を超えてこれ以上あれば、サイト全体の異常とみなす。
# 1 回の異常で全店の印を書くと館が 0 店になり、配信から一度に消えるため（閉店した店は店舗一覧から外れるので、ふだんはまれ）
MASS_GONE = 5
GONE_SHARE = 0.10
# 確かめてからこの秒数がたっていない店は取らない（定期実行は 3 日に 1 回。開始時刻のずれを見込んで 2 日）
MIN_AGE = 2 * 86400


class FetchFailed(Exception):
    """通信の失敗。前回の記録を残す。"""


class Refused(Exception):
    """公式サイトに断られた。残りの画像は取らない。"""


def load_stored() -> dict:
    if not OCR_FILE.exists():
        return {}
    return json.loads(OCR_FILE.read_text(encoding="utf-8")).get("shops", {})


def fetch(fetcher: net.Fetcher, url: str, *, pdf: bool = False, html: bool = False):
    """本文を返す。画像や PDF、ページがもうなければ None。通信の失敗は FetchFailed。締め切りは net.OutOfTime。"""
    time.sleep(DELAY)
    try:
        response = fetcher.get(url, pdf=pdf, html=html) if html else fetcher.get(url, pdf=pdf)
    except net.OutOfTime:
        raise
    except Exception as error:  # タイムアウト、接続エラー、本文の欠け
        raise FetchFailed(f"{type(error).__name__}: {error}") from error
    if response.status_code in GONE:
        return None
    if response.status_code in REFUSED:
        raise Refused(f"HTTP {response.status_code}")
    if response.status_code != 200:
        raise FetchFailed(f"HTTP {response.status_code}")
    return response.content


def kan_image(data: bytes) -> Image.Image | None:
    """カラオケ館の画像を開く。画像でなければ None（料金を読めない）。途中で切れた画像は通信の失敗。"""
    if data.startswith(b"\xff\xd8") and b"\xff\xd9" not in data[-64:]:
        raise FetchFailed(f"画像が途中までしか届いていません ({len(data)} バイト)")
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except UnidentifiedImageError:
        return None
    except Exception as error:  # 壊れた画像
        raise FetchFailed(f"画像を開けません: {error}") from error
    return image.convert("RGB")


def render_pdf(data: bytes) -> Image.Image:
    import pypdfium2  # まねきねこの PDF だけで使う

    document = pypdfium2.PdfDocument(data)
    try:
        page = document[0]
        return page.render(scale=LONG_SIDE / max(page.get_size())).to_pil().convert("RGB")
    finally:
        document.close()


def maneki_targets() -> list[dict]:
    unread = json.loads(subprocess.run(["node", str(ROOT / "ocr" / "unread.mjs")], capture_output=True, check=True).stdout)
    shops = json.loads((ROOT / "source" / "maneki_prices.json").read_text(encoding="utf-8"))["shops"]
    targets = []
    for item in unread:
        shop = shops[item["id"]]
        if not shop.get("pdf"):
            continue
        targets.append({
            "id": item["id"],
            "chain": "まねきねこ",
            "url": shop["pdf"],
            "key": f"{shop['pdf']}#{shop.get('etag') or shop.get('modified') or ''}",
            "reads": 2 if item["reason"] in TWICE else 1,
        })
    return targets


def kan_targets() -> list[dict]:
    document = json.loads((ROOT / "chains.json").read_text(encoding="utf-8"))
    shops = document["shops"].values() if isinstance(document["shops"], dict) else document["shops"]
    return [{
        "id": shop["id"],
        "chain": "カラオケ館",
        "url": KAN_IMAGE.format(number=shop["id"].removeprefix("kan-")),
        "key": None,  # 画像を取得してから決める
        "reads": 2,
    } for shop in shops if shop.get("chain") == "カラオケ館"]


def recently_verified(record: dict | None, now: float) -> bool:
    """読んだ画像と同じだと MIN_AGE 以内に確かめた店か。画像が変わってまだ読めていない店は毎回取る"""
    if not record or record.get("latest_key") != record.get("key"):
        return False
    verified = record.get("verified_at")
    return isinstance(verified, int) and now - verified < MIN_AGE


class PageShape(Exception):
    """店ページの形が想定と違う（読めなかったと記録する）。"""


def _plain(fragment: str) -> str:
    """タグを除き、文字の参照を戻し、NFKC にして、空白を除いた文字"""
    text = unicodedata.normalize("NFKC", htmllib.unescape(PAGE_TAG.sub("", fragment)))
    return re.sub(r"\s+", "", text)


def read_kan_page(text: str, number: str) -> list[int]:
    """店ページの料金のタブの画像の番号を、タブの順に返す（2〜8 個。3 個でない店の扱いは変換の側）。形が想定と違えば PageShape。

    HTML のコメント・script・style・noscript を除いてから読む。入れ物 id="tabPriceCont1"〜n が 1 つずつこの順にあり、
    タブ 1 の見出しのボタンの文字が「30分料金」で、各タブの中に <img> が 1 つだけあってその src が店番号 number の画像の URL と
    全体で一致し、ページ全体でもこの形の URL が n 回のときだけ読む。タブ 1 に、画像以外の見せ方（srcset・iframe・背景の画像など）や
    文字があれば読まない（文字で期間の告知を出した店を配らないため）。"""
    text = PAGE_HIDDEN.sub("", text)
    if re.search(r"<!--|<(?:script|style|noscript)\b", text, re.I):
        raise PageShape("閉じていないコメントか script があります")
    containers = []  # (名前の番号, 開始タグの始まり, 開始タグの終わり)
    for match in PAGE_CONTAINER.finditer(text):
        found = ATTR_ID.search(match.group(0))
        name = (found.group(1) if found and found.group(1) is not None else found.group(2) if found else "") or ""
        if name.startswith("tabPriceCont"):
            containers.append((name[len("tabPriceCont"):], match.start(), match.end()))
    count = len(containers)
    if not (PAGE_TAB_MIN <= count <= PAGE_TAB_MAX and [name for name, _, _ in containers] == [str(n) for n in range(1, count + 1)]):
        raise PageShape(f"料金のタブの入れ物が 1 から順に {PAGE_TAB_MIN}〜{PAGE_TAB_MAX} 個ありません（{count} 個）")
    # タブ 1 の見出し（ボタン）が「30分料金」。位置だけで 30 分料金と決めない
    headings = []
    for match in BUTTON.finditer(text):
        target = ATTR_TARGET.search(match.group(1))
        if target and (target.group(1) if target.group(1) is not None else target.group(2)) == "#tabPriceCont1":
            headings.append(match)
    if len(headings) != 1:
        raise PageShape(f"タブ 1 の見出しのボタンが 1 つではありません（{len(headings)} 個）")
    close = re.search(r"</button\s*>", text[headings[0].end():], re.I)
    label = _plain(text[headings[0].end():headings[0].end() + close.start()]) if close else ""
    if label != FIRST_TAB_LABEL:
        raise PageShape(f"タブ 1 の見出しが「{FIRST_TAB_LABEL}」ではありません（{label[:30]}）")
    # 各タブの範囲: 入れ物の開始タグの終わりから、次の入れ物の開始タグの手前まで。最後のタブは、入れ物の div が閉じるまで
    ranges = []
    for index, (_, _, begin) in enumerate(containers):
        if index + 1 < count:
            end = containers[index + 1][1]
        else:
            depth, end = 1, len(text)
            for tag in re.finditer(r"<(/?)div\b", text[begin:], re.I):
                depth += -1 if tag.group(1) else 1
                if depth == 0:
                    end = begin + tag.start()
                    break
        ranges.append(text[begin:end])
    first = ranges[0]
    forbidden = PAGE_FIRST_TAB_FORBIDDEN.search(first)
    if forbidden:
        raise PageShape(f"30 分料金のタブに画像の見せ方が想定と違う部品があります（{forbidden.group(0)[:20]}）")
    letters = _plain(first)
    if letters:
        raise PageShape(f"30 分料金のタブに文字があります: {letters[:60]}")
    images = list(PAGE_IMAGE.finditer(text))
    if len(images) != count:
        raise PageShape(f"料金の画像の URL が {count} 個ではありません（{len(images)} 個）")
    numbers = []
    for position, fragment in enumerate(ranges, 1):
        if len(re.findall(r"<img", fragment, re.I)) != 1:
            raise PageShape(f"タブ {position} の画像のタグが 1 つではありません（{len(re.findall(r'<img', fragment, re.I))} 個）")
        tag = PAGE_IMG.search(fragment)
        sources = [value for found in ATTR_SRC.finditer(tag.group(1)) for value in found.groups() if value is not None] if tag else []
        if len(sources) != 1:
            raise PageShape(f"タブ {position} の画像の src が 1 つではありません（{len(sources)} 個）")
        matched = PAGE_IMAGE_SRC.fullmatch(sources[0])
        if not matched:
            raise PageShape(f"タブ {position} の画像の URL が想定の形ではありません")
        if matched.group(1) != number:
            raise PageShape(f"タブ {position} の画像の店番号が違います（{matched.group(1)[:20]}）")
        numbers.append(int(matched.group(2)))
    return numbers


def recently_page_checked(record: dict | None, now: float) -> bool:
    """店ページを読めた MIN_AGE 以内の店か（読めなかった記録は毎回取り直す）"""
    page = (record or {}).get("page")
    if not isinstance(page, dict) or not isinstance(page.get("tabs"), list):
        return False
    checked = page.get("checked_at")
    return isinstance(checked, int) and 0 <= now - checked < MIN_AGE


def check_page(fetcher: net.Fetcher, shop_id: str, pages: dict) -> bool:
    """カラオケ館の 1 店のページを取り、タブの画像の番号（読めなかったときは理由）を pages に書く。読めたら True。
    通信の失敗は FetchFailed、断られたときは Refused（pages には書かない）。"""
    number = shop_id.removeprefix("kan-")
    data = fetch(fetcher, KAN_PAGE.format(number=number), html=True)
    now = int(time.time())
    if data is None:
        pages[shop_id] = {"checked_at": now, "error": "店のページがありません (404・410)"}
        print(f"::warning::{shop_id}: 店のページがありません", flush=True)
        return False
    try:
        pages[shop_id] = {"checked_at": now, "tabs": read_kan_page(data.decode("utf-8", errors="replace"), number)}
    except PageShape as error:
        pages[shop_id] = {"checked_at": now, "error": str(error)}
        print(f"::warning::{shop_id}: 店のページを読めません ({error})", flush=True)
        return False
    return True


def kan_order(record: dict | None) -> tuple:
    """回す順番の鍵。記録の無い店が先、確かめた時刻（画像かページの古いほう）の古い店が先、ページが読めなかった店は後ろ"""
    record = record if isinstance(record, dict) else {}
    page = record.get("page") if isinstance(record.get("page"), dict) else {}

    def at(value) -> int:
        return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0

    return (1 if "error" in page else 0, min(at(record.get("verified_at")), at(page.get("checked_at"))))


def shows_other_image(page) -> bool:
    """店ページの記録が、30 分料金のタブ（tabs[0]）に読み取る画像（番号 0）とは別の画像を見せているか"""
    tabs = page.get("tabs") if isinstance(page, dict) else None
    return isinstance(tabs, list) and bool(tabs) and isinstance(tabs[0], int) and not isinstance(tabs[0], bool) and tabs[0] != 0


def check_kan(fetcher: net.Fetcher, target: dict, stored: dict, checks: dict, work: Path) -> bool:
    """カラオケ館の 1 店の画像を取り、確かめた結果を checks に書く。読む対象なら画像を置いて True。"""
    data = fetch(fetcher, target["url"])
    image = kan_image(data) if data is not None else None
    if image is None:
        # 画像は取れたが料金がない。読んだ画像とは一致しない印を書き、その日のうちに料金なしにする
        checks[target["id"]] = {"key": "missing" if data is None else "not-image", "at": int(time.time())}
        print(f"::warning::{target['id']}: 料金の画像がありません ({'なし' if data is None else '画像でない応答'})", flush=True)
        return False
    target["key"] = hashlib.sha256(data).hexdigest()
    checks[target["id"]] = {"key": target["key"], "at": int(time.time())}
    if stored.get(target["id"], {}).get("key") == target["key"]:
        return False
    target["file"] = f"{target['id']}.jpg"
    image.save(work / target["file"], quality=92)
    return True


SHAPE_STOPPED = "店のページの形の失敗が続いたので、確かめていません"


def main() -> None:
    work = Path(sys.argv[1])
    work.mkdir(parents=True, exist_ok=True)
    stored = load_stored()
    fetcher = net.Fetcher(USER_AGENT, label="ocr/plan")
    chosen, checks, failed, skipped, notice_skipped = [], {}, 0, 0, 0
    now = time.time()
    page_host = urlsplit(KAN_PAGE).hostname
    # 店ページ（karaokekan.jp）と画像（karaokekan.net）は 1 つのサイトとして扱う。どちらかに断られたら、両方とも取らない
    site_hosts = {page_host, urlsplit(KAN_IMAGE.format(number=0)).hostname}
    refused = set()  # 断られたサイト。残りの店ページも画像も取らない
    gone, streak, site_down = [], 0, False  # 画像がない・画像でない応答の店、その続いた数、サイト全体の異常か
    pages = {}  # 店ページから読んだタブの画像の番号（店ごと）。読めなかった店は error
    page_streak, page_net_streak, pages_stopped = 0, 0, False  # ページの形の失敗・通信の失敗の続いた数、ページの取得をやめたか

    def stored_page(target):
        record = stored.get(target["id"])
        return record.get("page") if isinstance(record, dict) else None

    def page_wanted(target) -> bool:
        """この店のページを（今の状態で）取るか"""
        return (target["chain"] == "カラオケ館" and not pages_stopped and page_host not in refused and target["id"] not in pages
                and not recently_page_checked(stored.get(target["id"]), now))

    def image_wanted(target) -> bool:
        return not (target["chain"] == "カラオケ館" and recently_verified(stored.get(target["id"]), now))

    # 確かめた時刻の古い店から回す（締め切りで届かなかった店が、次の回の先頭になる）。同じ鍵の店は chains.json の順のまま
    targets = sorted(kan_targets(), key=lambda target: kan_order(stored.get(target["id"])))
    position, unreached = 0, 0
    try:
        for position, target in enumerate(targets):
            is_kan = target["chain"] == "カラオケ館"
            need_image = image_wanted(target)
            need_page = page_wanted(target)
            if not need_image and not need_page:
                skipped += 1
                continue
            if need_page:
                # 公式の店ページが 30 分料金のタブに見せている画像の番号を確かめる（画像より先に）
                try:
                    if check_page(fetcher, target["id"], pages):
                        page_streak = page_net_streak = 0
                    else:
                        page_streak += 1
                        page_net_streak = 0
                except FetchFailed as error:  # 通信の失敗。前回の記録を残す
                    failed += 1
                    page_net_streak += 1
                    print(f"::warning::{target['id']}: 店のページ: {error}", flush=True)
                except Refused as error:  # 前回の記録は残る。残りのページも画像も取らない
                    failed += 1
                    pages_stopped = True
                    refused |= site_hosts
                    print(f"::warning::{target['id']}: {page_host} に断られたので ({error})、残りの店のページも画像も取りません", flush=True)
                if max(page_streak, page_net_streak) >= MASS_GONE and not pages_stopped:
                    pages_stopped = True
                    if page_streak >= MASS_GONE:
                        # 形の失敗が続いた＝サイトの作りが変わった印。この回に確かめる予定だった残りの店は、前回の成功の記録を残さない
                        stamp = int(time.time())
                        later = [other for other in targets[position + 1:]
                                 if other["chain"] == "カラオケ館" and other["id"] not in pages
                                 and not recently_page_checked(stored.get(other["id"]), now)]
                        for other in later:
                            pages[other["id"]] = {"checked_at": stamp, "error": SHAPE_STOPPED}
                        print(f"::warning::店のページの形の失敗が {page_streak} 店続いたので、残りの店のページは取らず、"
                              f"{len(later)} 店に確かめていない印を書きます", flush=True)
                    else:
                        print(f"::warning::店のページの通信の失敗が {page_net_streak} 店続いたので、残りの店のページは取りません", flush=True)
            if need_image and is_kan and shows_other_image(pages.get(target["id"]) or stored_page(target)):
                # 30 分料金のタブが別の画像（告知など）の店は配らないので、画像を確かめる意味が無い
                notice_skipped += 1
                need_image = False
            host = urlsplit(target["url"]).hostname
            if not need_image or host in refused:
                continue
            try:
                if is_kan:
                    chosen_now = check_kan(fetcher, target, stored, checks, work)
                    if checks.get(target["id"], {}).get("key") in ("missing", "not-image"):
                        gone.append(target["id"])
                        streak += 1
                        if streak >= MASS_GONE:
                            site_down = True
                            refused.add(host)
                            print(f"::warning::{host} の画像がない・画像でない応答が {streak} 店続いたので、残りは取りません", flush=True)
                    else:
                        streak = 0
                    if not chosen_now:
                        continue
                else:
                    data = fetch(fetcher, target["url"], pdf=True)
                    if data is None:
                        continue
                    target["file"] = f"{target['id']}.jpg"
                    render_pdf(data).save(work / target["file"], quality=92)
            except FetchFailed as error:  # 1 店の失敗で残りを止めない。前回の結果と記録は残る
                failed += 1
                print(f"::warning::{target['id']}: {error}", flush=True)
                continue
            except Refused as error:  # 前回の結果と記録は残る。店ページも取らない
                failed += 1
                refused |= site_hosts
                print(f"::warning::{target['id']}: {host} に断られたので ({error})、残りの店のページも画像も取りません", flush=True)
                continue
            except net.OutOfTime:
                raise
            except Exception as error:  # 画像の変換などの失敗。前回の結果を残す
                failed += 1
                print(f"::warning::{target['id']}: {type(error).__name__}: {error}", flush=True)
                continue
            chosen.append(target)
    except net.OutOfTime:
        unreached = sum(1 for target in targets[position:] if target["chain"] == "カラオケ館" and (
            page_wanted(target) or (image_wanted(target) and not shows_other_image(pages.get(target["id"]) or stored_page(target)))))
        print(f"::warning::締め切りを過ぎたので、残りの画像は取らずに、取れた分で続けます（カラオケ館の {unreached} 店は届きませんでした。"
              "次の回は、確かめた時刻の古いその店から取ります）", flush=True)
    kan_checked = sum(1 for key in checks if key.startswith("kan-"))  # 画像を確かめた店（ページだけの店は後で足す）
    if gone and (site_down or (len(gone) >= MASS_GONE and len(gone) > kan_checked * GONE_SHARE)):
        # サイト全体の異常。通信の失敗と同じく前回の記録を残す（確かめた日時は進まないので、14 日で配らなくなる）
        for key in gone:
            checks.pop(key, None)
        print(f"::warning::画像がない・画像でない応答が {len(gone)} 店あり、サイト全体の異常とみなして、この回の印は書きません", flush=True)
    for key, page in pages.items():  # ページの記録は、画像の記録と同じ店の記録に足す
        checks.setdefault(key, {})["page"] = page
    (work / "targets.json").write_text(json.dumps(chosen, ensure_ascii=False), encoding="utf-8")
    (work / "kan_checks.json").write_text(json.dumps(checks, ensure_ascii=False, sort_keys=True), encoding="utf-8")
    reads = sum(target["reads"] for target in chosen)
    unread = sum(1 for page in pages.values() if "tabs" not in page)
    # 30 分料金のタブが読み取る画像（番号 0）の店（この回に読めたページか、保存してあるページ。配るかは変換が決める）
    ready = 0
    for target in targets:
        page = pages.get(target["id"]) or stored_page(target)
        tabs = page.get("tabs") if isinstance(page, dict) else None
        ready += isinstance(tabs, list) and bool(tabs) and tabs[0] == 0 and not isinstance(tabs[0], bool)
    print(f"targets: {len(chosen)} images, {reads} reads, {failed} failed, {kan_checked} kan images checked, "
          f"{skipped} kan shops skipped (checked recently), {notice_skipped} kan images skipped (tab 1 is not the read image), "
          f"{len(pages)} kan pages checked ({unread} unreadable), {ready} kan shops with the read image in tab 1, "
          f"{unreached} kan shops not reached, {fetcher.bytes:,} bytes", flush=True)


if __name__ == "__main__":
    main()
