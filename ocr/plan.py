#!/usr/bin/env python3
"""OCR で読む画像を決めて、作業フォルダに置く。

対象は、カラオケ館の全店の 30 分料金の画像。前回読んだものと同じ画像（画像の sha256 で判断）は読み直さない。
2026-12-20 から、取る画像は、公式の店ページが 30 分料金のタブ（tabs[0]）に見せている画像（.../shop2price/image/<店番号>/<番号>。
この回に読めたページ、なければ保存してあるページの記録の番号。ページが読めなかった・記録の無い店は、前に読んだ画像（記録の url）、
それも無ければ番号 0）。告知の画像は多くの店が同じ画像を使うので、同じ画像（sha256 が同じ）は 1 回だけ読む: 写せる読み取り（merge.copyable）が
保存してある画像と、この回に読む画像は、2 店目からは読まず、merge.py が同じ画像の読み取りを写す。kan_checks.json の画像の記録には、取った URL（url）も書く
（読んだ画像と同じなら merge.py が記録の url を直す）。読んだ画像の番号とタブの番号が違う店は、確かめて 2 日たっていなくても取る。
まねきねこは対象にしない（OCR の結果を金額に使う変換がなく、PDF を取り直すだけ公式サイトへの負担になるため）。
maneki_targets は残してあるが呼ばない。source/ocr.json に残っているまねきねこの行は消さない（消すと ocr の店数が
大きく減り、validate_data.py が ocr.json ごと前回に戻してカラオケ館の更新も止まる）。

カラオケ館は、取れた画像の sha256 と取った時刻を kan_checks.json に書く。merge.py がこれを ocr.json の latest_key と
verified_at に移す（画像が読んだものと同じなら verified_at を進める）。scripts/web/ocr.js は、画像が変わったのに
まだ読めていない店と、14 日確かめられていない店を配らない。

あわせて、店ごとに公式の店ページ（karaokekan.jp/shop/detail/<店番号>）を取り（ページを確かめて 2 日たっていない店は取らない。
画像を確かめない店でも、ページの記録が古ければ取る）、料金のタブ（id="tabPriceCont1"〜、2〜8 個）の画像の番号
（.../shop2price/image/<店番号>/<番号>）を読んで kan_checks.json の page（checked_at と tabs）に書く（2026-12-10）。
このサイトは、それまで読んでいた画像（番号 0）ではなく、告知の画像（「期間の料金は店舗にお問い合わせください」）を 30 分料金のタブに
見せていた（3 店で確認）。scripts/web/ocr.js と scripts/v3/kan.mjs は、タブがちょうど 3 つで、30 分料金のタブ（tabs[0]）の画像が、
読み取った画像（記録の url の番号）だと確かめられた店だけ金額を配る（告知の画像の読み方は scripts/v3/kan.mjs の readNotice）。
- ページは、HTML のコメント・script・style・noscript を除いてから読む。次を全部満たすときだけ tabs を書く: 入れ物 id="tabPriceCont1"〜n が
  順に 1 つずつ（2 ≦ n ≦ 8）／各タブの見出しのボタン（data-bs-target="#tabPriceContN"、N は 1〜n）が 1 つずつで、タブがちょうど 3 つなら見出しが
  順に「30分料金」「フリータイム料金」「店舗限定」、3 つでないなら、タブ 1 の見出しが「30分料金」／料金表の区画（class に shop-card-tab-container を
  持つ div のうち、全部の入れ物を含むいちばん外側。div の深さで閉じるまで）から、各入れ物（これも div の深さで閉じるまで）を除いた残りの文字が
  「料金表」と見出しだけで、画像の部品も無い（div で包んだ告知も、タブとタブの間の告知も、ここで見つかる）／区画が閉じてから次の <div までに文字が無い
  （タブの外に期間の告知を出した店を配らないため。区画の外の div の中＝キャンペーンなど＝は見ない）／各タブに <img> がちょうど 1 つで、その src が
  https://karaokekan.net/shop2price/image/<その店の番号>/<番号> と全体で一致／ページ全体でもこの形の URL が n 回／
  タブ 1 に srcset・source・picture・iframe・object・embed・video・canvas・svg・style=・data-src・input・hidden・d-none・invisible・
  visually-hidden・collapse が無い／タブ 1 に文字が無い（文字で期間の告知を出した店を配らないため）。タブが 3 つでない店は読めたことにして
  tabs の長さで残し、変換の側で配らない
- ページが取れない・形が想定と違う・画像の URL の店番号が違うなど、読めなかった店は、page に error を書く
  （tabs が無い記録＝読めなかった。前回の成功の記録を新しい成功として延ばさない）。ページがない（404・410）も同じ。理由の文は PAGE_ERROR_LIMIT 字で切る
- ページの取得の通信の失敗（タイムアウトなど）は書かない。前回の記録が残り、14 日で配られなくなる
- 「サイトの作りが変わった」の印は、保存してある page が成功の記録（tabs がある）の店が、今回は形の失敗（読めない・404・410）になったときだけ数える
  （保存してある記録が無い店・error の店の失敗は、数えもせず、数えを 0 に戻しもしない。持続して読めない店が並ぶだけで止まらないため）。
  読めた店があれば 0 に戻す（通信の失敗は、数えもせず、戻しもしない。作りが変わった回に通信の失敗が混ざっても止まるように）。
  MASS_GONE 店になったら取るのをやめ、この回に確かめる予定だった残りの店のうち、
  保存してある page が成功の記録の店にだけ、通信せずに error を書く（前回の成功の記録を残さない＝その日から配らない）。
  記録の無い店・error の店には書かない（守るべき前回の成功が無い。次の回に普通に取りに行く）。
  通信の失敗が続けて MASS_GONE 店あれば、取るのをやめるが、何も書かない（前回の記録が残り、14 日で配られなくなる）
- 403・429・503（断られた。karaokekan.net（画像）と karaokekan.jp（店ページ）は 1 つのサイトとして扱う）は、別の経路では試さず、
  前回の記録を残す。決まりは scripts/site_stop.py（ほかのチェーンと同じ）:
  - 429・503 は 1 回で止められたとみなす。403 は店ごとの失敗（failed に数える）で、別々の店で FORBIDDEN_IN_A_ROW 店続いたときだけ
    止められたとみなす（site_stop.Streak。同じ店のページと画像の 403 は 1 店。
    ページと画像のどちらかが 403 でない答えを返した店があれば数え直す。403 を返した店の画像は、同じ回には取らない）。
    1 回の 403 が MAX_FORBIDDEN_IN_RUN に達したら残りは取らない（止めの記録は作らない。::warning::）
  - 止められたら、その回の残りのページも画像も取らず、記録 site_stop.after_stop を kan_checks.json の最上位の "stopped" に入れる。
    merge.py が source/ocr.json の最上位の stopped に移す（書くのは OCR の流れ＝この plan.py と merge.py だけ。update.py の refresh は読むだけ。
    refresh も ocr.json を書くと、OCR の積みと rebase でぶつかる。scripts/push_data.sh の冒頭）。それまでに取れた店は、今まで通りに続く
  - 待ちの時期（ocr.json の stopped が active）は、1 回も通信せず、targets.json（[]）と kan_checks.json（{}）だけ書いて終わる（merge は今の stopped を残す）
  - 前から確かめられていない店（記録の無い店と、確かめた時刻がいちばん新しい店より FAILING_GAP 以上古い店。failing_shops）の 403 は、
    その回の最初の答えの前でも数えない（1 回の上限 MAX_FORBIDDEN_IN_RUN には数える。site_stop.Streak の failing_never_counts）。
    回す順（確かめた時刻の古い店が先）では、403 を返し続ける店ほど先頭に来るので、ほかのチェーンのように後ろに回す（failing_last）代わり。
    サイト全体が止めているときは、記録の新しい店の 403 が 3 店続いた時点で止まる。その回に答えが 1 つも無いまま 403 が 1 回の上限に
    達したときも、止められたとみなして記録を作る（途中で止められた回の次は、取れなかった店が failing になって先頭に並ぶため）
  - 待ちが明けた後の 1 回に取る店の上限（site_stop.quota）は、かけない。カラオケ館の実行は 3 日ごとで、普段から 1 回に全店を回すので、
    「普段の割り当て」は全店。全店の 3 分の 1 にすると、2 回目の止めの後から 14 日を超えて配られない店が出る
- 店は、確かめた時刻の古い順に回す（記録の無い店が先）。時刻は min(画像を確かめた時刻, ページを確かめた時刻)
  （2026-12-20 から、どの店もタブの画像を取るので、画像の時刻も進む）。ページが読めなかった店も、同じ鍵で普通に回る（後ろに固めない。
  固めると、締め切りが続く間、毎回取られない）。締め切りで届かなかった店は、次の回の先頭になる
- 1 回の実行の通信は、店ページが店の数（195）回まで、画像も店の数まで（1 店 1 枚。間隔 DELAY。通信の失敗の読み直し、最大 3 回を除く。
  確かめてから MIN_AGE 以内の店は取らない）。12-10〜12-19 は、タブが番号 0 でない店の画像を取らなかったので約 203 回、2026-12-20 から約 390 回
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
import site_stop  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge  # noqa: E402  ocr/merge.py（読み取りを写せる記録の決まり copyable を同じにする）

OCR_FILE = ROOT / "source" / "ocr.json"
USER_AGENT = "jankara-price-navi/1.0 (personal price comparison)"
DELAY = 1.0
LONG_SIDE = 1800  # 縦長の料金表を、数字が潰れない大きさにそろえる
KAN_IMAGE = "https://karaokekan.net/shop2price/image/{number}/{image}"  # 読み取る画像。番号 image は、店ページの 30 分料金のタブ（tabs[0]）の画像
# 店の記録（ocr.json の url）の形。merge.py・scripts/web/ocr.js の kanReadImage と同じ（番号は 9 桁まで）
KAN_IMAGE_URL = re.compile(r"https://karaokekan\.net/shop2price/image/([0-9]+)/(0|[1-9][0-9]{0,8})")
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
PAGE_IMAGE_SRC = re.compile(r"https?://karaokekan\.net/shop2price/image/([0-9]+)/(0|[1-9][0-9]{0,8})")  # 番号は 9 桁まで（merge・検査・変換と同じ）
# 30 分料金のタブ（タブ 1）に、画像以外の見せ方や背景の画像があれば読まない
# （<input type="image"> や、hidden・class で隠した画像も読まない。class の語は、前後が文字・- でないものだけ）
PAGE_FIRST_TAB_FORBIDDEN = re.compile(
    r"srcset|<source|<picture|<iframe|<object|<embed|<video|<canvas|<svg|style\s*=|data-src|<input"
    r"|(?<![\w-])(?:hidden|d-(?:[a-z]+-)?none|invisible|visually-hidden|collapse)(?![\w-])", re.I)
ATTR_CLASS = re.compile(r"""(?<![\w-])class\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)
PAGE_OUTSIDE_MEDIA = re.compile(r"<(?:img|picture|source|iframe|object|embed|video|canvas|svg|input)\b", re.I)  # タブの外にある画像の部品（文字でなくても告知かもしれない）
PAGE_OPEN_TAG = re.compile(r"<[A-Za-z]" + TAG_BODY + ">")
PAGE_TAB_MIN, PAGE_TAB_MAX = 2, 8  # タブの数。3 つでない店は、読めたことにして変換の側で配らない
PAGE_STALE_DAYS = 14  # 店ページの記録で配る日数（scripts/web/ocr.js の STALE_DAYS と同じ）
PAGE_ERROR_LIMIT = 600  # error の文の長さ（merge.py の valid_page の上限）
# 30 分料金のタブの画像に添えた文のうち、料金の期間・休みの話でないと 1 文ずつ確かめた文（2026-12-29。kan-76・114・178 の全文）。
# タブの文字の全部がこの文の並びのときだけ、画像の番号を読み、文を page の text に残す。変換（scripts/web/ocr.js の KAN_TAB_TEXT）と同じ形
TAB_SENTENCES = (
    r"★FirstClassのご利用は上記料金に会員\+\d{1,4}円、一般\+\d{1,4}円となります。(?:\(VIP会員は追加料金無し\))?",
    r"※下記に該当するプランの最大割引は会員様料金までとさせていただいております。\(FirstClass・フリータイム・パック料金・学生料金\)",
    r"★ひとりカラオケ\(\d{1,2}:\d{2}~\d{1,2}:\d{2}\)のご利用は上記料金\+\d{1,3}円\(税込\d{1,3}円\)となります。",
    r"◎学生料金で入室されるお客様は、学生証もしくは学生として証明できる物のご提示をお願いいたします。",
    r"◎シニア料金は\d{2}歳以上となります。",
    r"★混雑時はご利用を制限、またはご利用をお断りさせていただく場合がございます。",
)
TAB_TEXT = re.compile("(?:" + "|".join(TAB_SENTENCES) + ")+", re.ASCII)
FIRST_TAB_LABEL = "30分料金"
THREE_TAB_LABELS = ("30分料金", "フリータイム料金", "店舗限定")  # タブがちょうど 3 つのときの見出し（順）
SECTION_CLASS = "shop-card-tab-container"  # 料金表の区画。「料金表」の見出しとタブの入れ物を含む
SECTION_HEADING = "料金表"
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
    """公式サイトに断られた（403・429・503）。status は "HTTP 403" など（止められた記録に書く）。"""

    def __init__(self, status: str):
        super().__init__(status)
        self.status = status
        self.forbidden = status.endswith(" 403")  # 403 だけは、別々の店で続いたときに止められたとみなす（site_stop.Streak）


def load_stored() -> dict:
    if not OCR_FILE.exists():
        return {}
    return json.loads(OCR_FILE.read_text(encoding="utf-8")).get("shops", {})


def load_stopped():
    """source/ocr.json の最上位の `stopped`（公式サイトに止められた記録。形は site_stop.read が確かめる）。無い・読めないときは None"""
    try:
        document = json.loads(OCR_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return document.get("stopped") if isinstance(document, dict) else None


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
        "url": KAN_IMAGE.format(number=shop["id"].removeprefix("kan-"), image=0),  # 取る前に、店ページの記録で決め直す（image_url）
        "key": None,  # 画像を取得してから決める
        "reads": 2,
    } for shop in shops if shop.get("chain") == "カラオケ館"]


def recently_verified(record: dict | None, now: float, url: str | None = None) -> bool:
    """読んだ画像と同じだと MIN_AGE 以内に確かめた店か。画像が変わってまだ読めていない店と、
    読んだ画像（記録の url）が今取るべき画像（url。30 分料金のタブの画像）と違う店は毎回取る"""
    if not record or record.get("latest_key") != record.get("key"):
        return False
    # url の欄の無い記録は番号 0 の画像を読んだもの（前の読み方。scripts/web/ocr.js の kanReadImage と同じ）
    if url is not None and record.get("url", re.sub(r"/[0-9]+$", "/0", url)) != url:
        return False
    verified = record.get("verified_at")
    return isinstance(verified, int) and now - verified < MIN_AGE


class PageShape(Exception):
    """店ページの形が想定と違う（読めなかったと記録する）。"""


def _plain(fragment: str) -> str:
    """タグを除き、文字の参照を戻し、NFKC にして、空白を除いた文字"""
    text = unicodedata.normalize("NFKC", htmllib.unescape(PAGE_TAG.sub("", fragment)))
    return re.sub(r"\s+", "", text)


def _div_close(text: str, start: int) -> tuple[int, int] | None:
    """start にある <div の開始タグに対応する閉じタグの（始まり, 終わりの次）。div の深さで数える。閉じていなければ None"""
    depth = 0
    for tag in re.compile(r"<(/?)div\b", re.I).finditer(text, start):
        depth += -1 if tag.group(1) else 1
        if depth == 0:
            end = text.find(">", tag.end())
            return (tag.start(), end + 1) if end >= 0 else None
    return None


def read_kan_page(text: str, number: str, said: list | None = None) -> list[int]:
    """店ページの料金のタブの画像の番号を、タブの順に返す（2〜8 個。3 個でない店の扱いは変換の側）。形が想定と違えば PageShape。

    HTML のコメント・script・style・noscript を除いてから読む。入れ物 id="tabPriceCont1"〜n が 1 つずつこの順にあり、
    各タブの見出しのボタン（data-bs-target="#tabPriceContN"）が 1 つずつで、タブがちょうど 3 つなら見出しが順に
    「30分料金」「フリータイム料金」「店舗限定」、3 つでないならタブ 1 の見出しが「30分料金」であること、
    料金表の区画（div の深さで閉じるまで）から各入れ物（同じく閉じるまで）を除いた残りの文字が「料金表」と見出しだけで、画像の部品も無く、
    区画が閉じた後も次の <div までに文字が無いこと（タブの外の文字で期間の告知を出した店を配らないため）、各タブの中に <img> が 1 つだけあってその src が店番号 number の画像の URL と
    全体で一致し、ページ全体でもこの形の URL が n 回のときだけ読む。タブ 1 に、画像以外の見せ方（srcset・iframe・背景の画像・input・
    隠す class など）や文字があれば読まない（文字で期間の告知を出した店を配らないため）。文字の全部が TAB_SENTENCES の並びなら読み、
    その文を said に足す。"""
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
    # 各タブの見出し（ボタン）。N 番のタブにちょうど 1 つ。位置だけで 30 分料金と決めない
    headings = {str(n): [] for n in range(1, count + 1)}
    for match in BUTTON.finditer(text):
        target = ATTR_TARGET.search(match.group(1))
        value = (target.group(1) if target.group(1) is not None else target.group(2)) if target else ""
        if value.startswith("#tabPriceCont") and value[len("#tabPriceCont"):] in headings:
            headings[value[len("#tabPriceCont"):]].append(match)
    labels, first_button = [], len(text)
    for position in range(1, count + 1):
        found = headings[str(position)]
        if len(found) != 1:
            raise PageShape(f"タブ {position} の見出しのボタンが 1 つではありません（{len(found)} 個）")
        close = re.search(r"</button\s*>", text[found[0].end():], re.I)
        labels.append(_plain(text[found[0].end():found[0].end() + close.start()]) if close else "")
        first_button = min(first_button, found[0].start())
    if count == len(THREE_TAB_LABELS):
        if labels != [_plain(label) for label in THREE_TAB_LABELS]:
            raise PageShape(f"3 つのタブの見出しが「{'・'.join(THREE_TAB_LABELS)}」ではありません（{'・'.join(labels)[:60]}）")
    elif labels[0] != _plain(FIRST_TAB_LABEL):
        raise PageShape(f"タブ 1 の見出しが「{FIRST_TAB_LABEL}」ではありません（{labels[0][:30]}）")
    # 各タブの範囲: 入れ物の div が、div の深さで閉じるまで。入れ物どうしは重ならない
    spans = []  # (開始タグの始まり, 開始タグの終わり, 閉じタグの始まり, 閉じタグの終わりの次)
    for position, (_, start, begin) in enumerate(containers, 1):
        closed = _div_close(text, start)
        if closed is None:
            raise PageShape(f"タブ {position} の入れ物が閉じていません" if position < count else "最後のタブの入れ物が閉じていません")
        if spans and spans[-1][3] > start:
            raise PageShape(f"タブ {position} の入れ物が、前のタブの入れ物の中にあります")
        spans.append((start, begin, closed[0], closed[1]))
    ranges = [text[begin:end] for _, begin, end, _ in spans]
    # 料金表の区画: 最初の見出しのボタンより前にある、class に shop-card-tab-container を持つ div のうち、全部の入れ物を含む
    # いちばん外側（最初に現れるもの）。区画から各入れ物を除いた残りの文字は「料金表」と見出しだけで、画像の部品も無い
    # （div で包んだ告知、タブとタブの間・最後のタブの後ろ・タブの入れ物の後ろの告知を、ここで見つける）
    section = None  # (開始タグの終わり, 閉じタグの始まり, 閉じタグの終わりの次)
    for tag in PAGE_OPEN_TAG.finditer(text, 0, first_button):
        found = ATTR_CLASS.search(tag.group(0))
        classes = ((found.group(1) if found.group(1) is not None else found.group(2)) if found else "").split()
        if SECTION_CLASS in classes and re.match(r"<div\b", tag.group(0), re.I):
            closed = _div_close(text, tag.start())
            if closed is not None and tag.end() <= spans[0][0] and closed[0] >= spans[-1][3]:
                section = (tag.end(), closed[0], closed[1])
                break
    if section is None:
        raise PageShape(f"料金表の区画（class に {SECTION_CLASS} を持ち、全部のタブを含む div）がありません")
    pieces, cursor = [], section[0]
    for start, _, _, after in spans:
        pieces.append(text[cursor:start])
        cursor = after
    pieces.append(text[cursor:section[1]])
    # 「料金表」と見出しは入れ物 1 より前にあり、入れ物と入れ物の間・最後の入れ物の後ろには文字が無い
    outside = [_plain(piece) for piece in pieces]
    if (outside[0] != _plain(SECTION_HEADING) + "".join(labels) or any(outside[1:])
            or any(PAGE_OUTSIDE_MEDIA.search(piece) for piece in pieces)):
        raise PageShape(f"料金表の区画に、見出し以外の文字か画像の部品があります（{''.join(outside)[:60]}）")
    # 区画が閉じてから、次の <div の開始タグ（閉じタグは飛ばす）までに文字があれば、区画の外の告知かもしれない
    following = re.compile(r"<div\b", re.I).search(text, section[2])
    tail = text[section[2]:following.start() if following else len(text)]
    if _plain(tail) or PAGE_OUTSIDE_MEDIA.search(tail):
        raise PageShape(f"料金表の区画の後ろに文字か画像の部品があります: {_plain(tail)[:60]}")
    first = ranges[0]
    forbidden = PAGE_FIRST_TAB_FORBIDDEN.search(text[containers[0][1]:containers[0][2]] + first)
    if forbidden:
        raise PageShape(f"30 分料金のタブに画像の見せ方が想定と違う部品があります（{forbidden.group(0)[:20]}）")
    letters = _plain(first)
    if letters and len(letters) <= PAGE_ERROR_LIMIT and TAB_TEXT.fullmatch(letters):
        if said is not None:
            said.append(letters)
    elif letters:
        # 文の全部（記録の上限まで）と、タブの画像の番号を残す。どう読むかは、記録を見てから変換の側で決める（POLICIES 2.5）
        shown = []
        for tag in PAGE_IMG.finditer(first):
            found = [PAGE_IMAGE_SRC.fullmatch(value) for src in ATTR_SRC.finditer(tag.group(1)) for value in src.groups() if value is not None]
            shown.append(found[0].group(2) if len(found) == 1 and found[0] and found[0].group(1) == number else "?")
        names = ",".join(shown) or "なし"
        names = names if len(names) <= 12 else f"{names[:11]}…"
        raise PageShape(f"30 分料金のタブに文字があります: {letters[:PAGE_ERROR_LIMIT - 40]} / 画像 {names}")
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
        said = []
        pages[shop_id] = {"checked_at": now, "tabs": read_kan_page(data.decode("utf-8", errors="replace"), number, said)}
        if said:
            pages[shop_id]["text"] = said[0]
    except PageShape as error:
        pages[shop_id] = {"checked_at": now, "error": str(error)[:PAGE_ERROR_LIMIT]}
        print(f"::warning::{shop_id}: 店のページを読めません ({error})", flush=True)
        return False
    return True


def kan_order(record: dict | None) -> int:
    """回す順番の鍵（小さいほうが先）。記録の無い店が先、確かめた時刻の古い店が先（画像とページの古いほう）。
    ページが読めなかった店も同じ鍵で普通に回る。2026-12-20 から、どの店も 30 分料金のタブの画像を取るので、画像の時刻も毎回進む
    （前は、タブが番号 0 でない店の画像を取らなかったので、その店はページの時刻だけを見ていた）"""
    record = record if isinstance(record, dict) else {}
    page = record.get("page") if isinstance(record.get("page"), dict) else {}

    def at(value) -> int:
        return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0

    # 保存してあるページのタブの画像が、記録の url の画像と違う店は、ページの時刻だけを見る。12-19 までの決まりで画像を取らなかった店
    # （移行の 1 回目の 187 店）は画像の時刻が古いまま。それで「前から確かめられていない店」（failing_shops）に入ると、その店の 403 を
    # 数えず、サイトに止められても 3 店で止まらない。1 回取れば url とタブがそろい、画像とページの古いほうに戻る
    shown = tab_image(page)
    if shown is not None and shown != stored_image(record):
        return at(page.get("checked_at"))
    return min(at(record.get("verified_at")), at(page.get("checked_at")))


def stored_image(record: dict) -> int | None:
    """記録の url の画像の番号。url の欄の無い記録は番号 0（前の読み方）、形の違う url は None"""
    if "url" not in record:
        return 0
    url = record.get("url")
    found = KAN_IMAGE_URL.fullmatch(url) if isinstance(url, str) else None
    return int(found.group(2)) if found else None


FAILING_GAP = 86400  # 確かめた時刻が、いちばん新しい店よりこれだけ古い店は「前から確かめられていない店」（実行は 3 日ごと）


def failing_shops(targets: list, stored: dict) -> set:
    """前から確かめられていない店（ID）: 記録の無い店と、確かめた時刻（kan_order の鍵）が、いちばん新しい店より FAILING_GAP 以上古い店。
    ほかのチェーンの crawl_plan.failing（seen.json の失敗の回数）の代わり（カラオケ館は seen.json を使わない）。403 を返し続ける店は、
    記録が進まないので古いまま残り、並べ方（確かめた時刻の古い順）では毎回先頭に来る。その店の 403 を数えると、その回の最初の答えより前に
    3 店で止められたとみなし、チェーン全体を止め続ける（待ちが 2 日・7 日・30 日と伸び、全店が配られなくなる）。
    締め切りで届かなかった店もここに入るが、数えないだけで、回す順（先頭）は変えない"""
    orders = {target["id"]: kan_order(stored.get(target["id"])) for target in targets if target["chain"] == "カラオケ館"}
    newest = max(orders.values(), default=0)
    return {key for key, at in orders.items() if at == 0 or at < newest - FAILING_GAP}


def tab_image(page) -> int | None:
    """店ページの記録の、30 分料金のタブ（tabs[0]）の画像の番号。読めた記録（tabs があり error が無い）でなければ None"""
    if not isinstance(page, dict) or "error" in page:
        return None
    tabs = page.get("tabs")
    if isinstance(tabs, list) and tabs and isinstance(tabs[0], int) and not isinstance(tabs[0], bool) and tabs[0] >= 0:
        return tabs[0]
    return None


def image_url(shop_id: str, page, record) -> str:
    """取る画像の URL。店ページの記録（この回に読んだものか保存してあるもの）の 30 分料金のタブの画像。
    ページが読めなかった・記録の無い店は、前に読んだ画像（記録の url。同じ店の形のときだけ）、それも無ければ番号 0"""
    number = shop_id.removeprefix("kan-")
    shown = tab_image(page)
    if shown is None:
        url = record.get("url") if isinstance(record, dict) else None
        found = KAN_IMAGE_URL.fullmatch(url) if isinstance(url, str) else None
        shown = int(found.group(2)) if found and found.group(1) == number else 0
    return KAN_IMAGE.format(number=number, image=shown)


def has_page_success(page) -> bool:
    """保存してある page が、成功の記録（tabs がある）か。読めなかった記録（error）・記録の無い店は、守るべき前回の成功が無い"""
    return isinstance(page, dict) and isinstance(page.get("tabs"), list)


def check_kan(fetcher: net.Fetcher, target: dict, stored: dict, checks: dict, work: Path, known: set | None = None) -> bool:
    """カラオケ館の 1 店の画像（target["url"]）を取り、確かめた結果（sha256・時刻・取った URL）を checks に書く。読む対象なら画像を置いて True。
    known は、読み取りを写せる画像の sha256（保存してある記録で写せるもの・この回に読む画像）。同じ画像は読まずに False を返し、
    merge.py が同じ画像の読み取りを写す（告知の画像は多くの店が同じ画像を使う）。known に無い画像を読むときは known に足す"""
    data = fetch(fetcher, target["url"])
    image = kan_image(data) if data is not None else None
    if image is None:
        # 画像は取れたが料金がない。読んだ画像とは一致しない印を書き、その日のうちに料金なしにする
        checks[target["id"]] = {"key": "missing" if data is None else "not-image", "at": int(time.time()), "url": target["url"]}
        print(f"::warning::{target['id']}: 料金の画像がありません ({'なし' if data is None else '画像でない応答'})", flush=True)
        return False
    target["key"] = hashlib.sha256(data).hexdigest()
    checks[target["id"]] = {"key": target["key"], "at": int(time.time()), "url": target["url"]}
    record = stored.get(target["id"])
    if isinstance(record, dict) and record.get("key") == target["key"]:
        return False  # 読んだ画像と同じ（URL が替わっていれば、merge.py が記録の url を直す）
    if known is not None and target["key"] in known:
        return False
    target["file"] = f"{target['id']}.jpg"
    image.save(work / target["file"], quality=92)
    if known is not None:
        known.add(target["key"])  # 置けた後に足す（置けなければ、同じ画像の次の店が読む）
    return True


SHAPE_STOPPED = "店のページの形の失敗が続いたので、確かめていません"


def main() -> None:
    work = Path(sys.argv[1])
    work.mkdir(parents=True, exist_ok=True)
    now = time.time()
    # 公式サイトに止められて待っているあいだ（site_stop.py）は、1 回も通信しない。空の targets と checks を置いて、後ろの段（read・merge）を
    # いつも通りに流す（merge は、今の ocr.json の stopped をそのまま残す）
    stopped, waiting = site_stop.check(load_stopped(), int(now), lambda message: print(message, flush=True), "カラオケ館")
    if waiting:
        (work / "targets.json").write_text("[]", encoding="utf-8")
        (work / "kan_checks.json").write_text("{}", encoding="utf-8")
        print("targets: 0 images, 0 reads, 0 failed, 0 kan images checked, 0 kan shops skipped (checked recently), "
              "0 kan images copied from the same image, 0 kan pages checked (0 unreadable), "
              "0 kan shops with an image other than 0 in tab 1, 0 kan shops not reached, 0 bytes", flush=True)
        return
    stored = load_stored()
    fetcher = net.Fetcher(USER_AGENT, label="ocr/plan")
    chosen, checks, failed, skipped, copied = [], {}, 0, 0, 0
    # 読み取りを写せる画像の sha256（merge.copyable と同じ決まり。同じ画像は 1 回だけ読む）
    known = {record["key"] for record in stored.values() if merge.copyable(record)}
    page_host = urlsplit(KAN_PAGE).hostname
    # 店ページ（karaokekan.jp）と画像（karaokekan.net）は 1 つのサイトとして扱う。どちらかに断られたら、両方とも取らない
    site_hosts = {page_host, urlsplit(KAN_IMAGE.format(number=0, image=0)).hostname}
    refused = set()  # 断られたサイト。残りの店ページも画像も取らない
    stop_status = None  # 止められた理由（"HTTP 429" など）。あれば止めの記録を作る
    answered = denied = False  # いまの店で、断られずに答えが取れたか・断られたか（次の店の前に、続いた数へ反映する）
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

    def current_url(target) -> str:
        """この店で取る画像の URL（店ページの記録が見せている 30 分料金のタブの画像）"""
        return image_url(target["id"], pages.get(target["id"]) or stored_page(target), stored.get(target["id"]))

    def image_wanted(target) -> bool:
        return not (target["chain"] == "カラオケ館" and recently_verified(stored.get(target["id"]), now, current_url(target)))

    # 確かめた時刻の古い店から回す（締め切りで届かなかった店が、次の回の先頭になる）。同じ鍵の店は chains.json の順のまま
    targets = sorted(kan_targets(), key=lambda target: kan_order(stored.get(target["id"])))
    # 403 は、全チェーンと同じく別々の店のページ・画像で続いたときだけ「止められた」（1 店だけの 403 はその店の失敗）。429・503 は 1 回で止められたとみなす。
    # 前から確かめられていない店（failing_shops）の 403 は数えない（1 回の上限には数える）。この並べ方では、403 を返し続ける店ほど先頭に来るため
    forbidden = site_stop.Streak(failing=failing_shops(targets, stored), failing_never_counts=True)
    position, unreached = 0, 0

    def contacts(target) -> bool:
        """この店は、いまの状態でページか画像を取りに行くか"""
        return page_wanted(target) or image_wanted(target)

    def not_reached(start: int) -> int:
        return sum(1 for target in targets[start:] if target["chain"] == "カラオケ館" and contacts(target))

    def refuse(target, error: Refused, what: str) -> bool:
        """公式サイトに断られた。残りの店のページも画像も取らないなら True（403 が 1 店だけなら False。その店の失敗で、前回の記録は残る）"""
        nonlocal failed, stop_status, denied
        failed += 1
        denied = True
        if error.forbidden:
            if forbidden.forbidden(target["id"]):
                stop_status = error.status
                reason = (f"別々の店で {forbidden.count} 店続いた" if forbidden.count >= site_stop.FORBIDDEN_IN_A_ROW
                          else f"この回は答えが 1 つも無いまま 403 が {forbidden.total} 回に達した")
                print(f"::warning::{target['id']}: {what}が 403 で、{reason}ので、公式サイトに止められたとみなします。"
                      "残りの店のページも画像も取りません", flush=True)
            elif forbidden.exceeded:
                print(f"::warning::カラオケ館: この回の 403 が {forbidden.total} 回に達したので、残りの店のページも画像も取りません"
                      "（止めの記録は書きません）", flush=True)
            else:
                print(f"::warning::{target['id']}: {what}が 403 でした（別々の店で {forbidden.count} 店続いています。"
                      f"{site_stop.FORBIDDEN_IN_A_ROW} 店続くと止められたとみなします）。この店は前回の記録を残します", flush=True)
                return False
        else:
            stop_status = error.status
            print(f"::warning::{target['id']}: {what}が {error} で、公式サイトに断られたので、残りの店のページも画像も取りません", flush=True)
        refused.update(site_hosts)
        return True

    try:
        for position, target in enumerate(targets):
            if answered and not denied:
                forbidden.ok()  # 前の店は、断られずに答えが取れた（同じ店のページか画像のどちらかが 403 なら、数え直さない）
            answered = denied = False
            is_kan = target["chain"] == "カラオケ館"
            need_image = image_wanted(target)
            need_page = page_wanted(target)
            if not need_image and not need_page:
                skipped += 1
                continue
            if need_page:
                # 公式の店ページが 30 分料金のタブに見せている画像の番号を確かめる（画像より先に）
                had_success = has_page_success(stored_page(target))
                try:
                    done = check_page(fetcher, target["id"], pages)
                    answered = True
                    if done:
                        page_streak = page_net_streak = 0
                    else:
                        page_net_streak = 0
                        if had_success:  # 前回は読めた店が読めなくなった＝作りが変わった印。記録の無い店・前回も読めなかった店は数えない
                            page_streak += 1
                except FetchFailed as error:  # 通信の失敗。前回の記録を残す。形の失敗の数えは、増やしも戻しもしない
                    failed += 1
                    page_net_streak += 1
                    print(f"::warning::{target['id']}: 店のページ: {error}", flush=True)
                except Refused as error:  # 前回の記録は残る。429・503 と、別々の店で続いた 403 は、残りのページも画像も取らない
                    if refuse(target, error, "店のページ"):
                        break
                    continue  # 403 が 1 店だけ。同じ店の画像も取りに行かない（403 を返した相手に詰めて取りに行かない）
                if max(page_streak, page_net_streak) >= MASS_GONE and not pages_stopped:
                    pages_stopped = True
                    if page_streak >= MASS_GONE:
                        # 前回は読めた店の形の失敗が続いた＝サイトの作りが変わった印。この回に確かめる予定だった残りの店のうち、
                        # 前回の成功の記録がある店だけ、その記録を残さない。記録の無い店・error の店には書かない（次の回に普通に取りに行く）
                        stamp = int(time.time())
                        later = [other for other in targets[position + 1:]
                                 if other["chain"] == "カラオケ館" and other["id"] not in pages
                                 and has_page_success(stored_page(other))
                                 and not recently_page_checked(stored.get(other["id"]), now)]
                        for other in later:
                            pages[other["id"]] = {"checked_at": stamp, "error": SHAPE_STOPPED}
                        print(f"::warning::店のページの形の失敗が {page_streak} 店続いたので、残りの店のページは取らず、"
                              f"{len(later)} 店に確かめていない印を書きます", flush=True)
                    else:
                        print(f"::warning::店のページの通信の失敗が {page_net_streak} 店続いたので、残りの店のページは取りません", flush=True)
            if is_kan:
                # 店ページが 30 分料金のタブに見せている画像を取る（この回に読んだページ、なければ保存してあるページの記録）。
                # 番号が替わった店は、前に確かめた時刻に関わらず取る
                target["url"] = current_url(target)
                need_image = image_wanted(target)
            host = urlsplit(target["url"]).hostname
            if not need_image or host in refused:
                continue
            try:
                if is_kan:
                    chosen_now = check_kan(fetcher, target, stored, checks, work, known)
                    answered = True
                    found = checks.get(target["id"], {}).get("key")
                    record = stored.get(target["id"])
                    if not chosen_now and found in known and not (isinstance(record, dict) and record.get("key") == found):
                        copied += 1  # 同じ画像の読み取りを merge.py が写す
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
            except Refused as error:  # 前回の結果と記録は残る。429・503 と、別々の店で続いた 403 は、店のページも取らない
                if refuse(target, error, "画像"):
                    break
                continue
            except net.OutOfTime:
                raise
            except Exception as error:  # 画像の変換などの失敗。前回の結果を残す
                failed += 1
                print(f"::warning::{target['id']}: {type(error).__name__}: {error}", flush=True)
                continue
            chosen.append(target)
    except net.OutOfTime:
        unreached = not_reached(position)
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
    if stop_status is not None:
        # 止められた記録。merge.py が ocr.json の最上位の stopped に移す（店の鍵は "kan-…" なので "stopped" とぶつからない）
        checks["stopped"] = site_stop.after_stop(stopped, stop_status, int(time.time()))
        print(f"カラオケ館: {site_stop.describe(checks['stopped'])}", flush=True)
    (work / "targets.json").write_text(json.dumps(chosen, ensure_ascii=False), encoding="utf-8")
    (work / "kan_checks.json").write_text(json.dumps(checks, ensure_ascii=False, sort_keys=True), encoding="utf-8")
    reads = sum(target["reads"] for target in chosen)
    unread = sum(1 for page in pages.values() if "tabs" not in page)
    # 30 分料金のタブが番号 0 でない画像を見せている店（この回に読めたページか保存してあるページで、確かめてから 14 日以内）。
    # 年末年始などの告知の画像のことが多い（2026-12-10 に 3 店で確かめた）
    other = 0
    for target in targets:
        page = pages.get(target["id"]) or stored_page(target)
        checked = page.get("checked_at") if isinstance(page, dict) else None
        fresh = isinstance(checked, int) and not isinstance(checked, bool) and -86400 <= now - checked <= PAGE_STALE_DAYS * 86400
        other += bool(fresh and tab_image(page) not in (None, 0))
    print(f"targets: {len(chosen)} images, {reads} reads, {failed} failed, {kan_checked} kan images checked, "
          f"{skipped} kan shops skipped (checked recently), {copied} kan images copied from the same image, "
          f"{len(pages)} kan pages checked ({unread} unreadable), {other} kan shops with an image other than 0 in tab 1, "
          f"{unreached} kan shops not reached, {fetcher.bytes:,} bytes", flush=True)


if __name__ == "__main__":
    main()
