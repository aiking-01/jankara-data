#!/usr/bin/env python3
"""Fail-closed validation before updating source data or publishing dist/.

The committed Git ref is the trusted comparison point. Do not silently accept
a parser/HTML/PDF/OCR format change merely because the number of shops is stable.
Existing unchanged legacy rows are tolerated, but newly introduced defects are not.
"""
from __future__ import annotations

import argparse
import difflib
import json
import lzma
import math
import os
import re
import subprocess
import sys
import unicodedata
from datetime import date, datetime, timedelta, timezone
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

import bigecho_periods  # scripts/ にある
import cotedazur_periods  # scripts/ にある

ROOT = Path(__file__).resolve().parents[1]
RAW = {
    "chains": "chains.json",
    "prices": "source/prices.json",
    "chain_prices": "source/chain_prices.json",
    "joysound_prices": "source/joysound_prices.json",
    "cotedazur_prices": "source/cotedazur_prices.json",
    "banban_prices": "source/banban_prices.json",
    "maneki_prices": "source/maneki_prices.json",
    "megabig_prices": "source/megabig_prices.json",
    "ocr": "source/ocr.json",
    "joyjoy_prices": "source/joyjoy_prices.json",
    "utahiro_prices": "source/utahiro_prices.json",
}
# 取得を始める前はファイルがない元データ（空として検査する）
OPTIONAL_RAW = {"utahiro_prices"}
BUILT = {"chains": RAW["chains"], "jankara": RAW["prices"],
         "bigecho": "build/bigecho.json", "maneki": "build/maneki.json",
         "megabig": "build/megabig.json",
         "kan": "build/kan.json", "joyjoy": "build/joyjoy.json",
         "joysound": "build/joysound.json", "cotedazur": "build/cotedazur.json", "banban": RAW["banban_prices"],
         "round1": "build/round1.json", "utahiro": "build/utahiro.json"}
PREFIX = {
    "ビッグエコー": ("be-", "shop.big-echo.jp"),
    "カラオケ館": ("kan-", "karaokekan.jp"),
    "まねきねこ": ("mn-", "www.karaokemanekineko.jp"),
    "JOYSOUND": ("js-", "shop.joysound.com"),
    "コート・ダジュール": ("cd-", "www.cotedazur.jp"),
    "ROUND1": ("r1-", "www.round1.co.jp"),
    "BanBan": ("bb-", "karaoke-shin.jp"),
    "JOYJOY": ("jj-", "www.joyjoy.co.jp"),
    "CLUB DAM": ("dam-", "karaokeclub.jp"),
    "歌広場": ("uh-", "www.utahiro.com"),
    "メガビッグ": ("mb-", "megakara.jp"),
}
# verified_at はカラオケ館の画像を確かめた日時（料金の中身ではない）
# content_at: ビッグエコーの「料金の内容が最後に変わった日」。内容が変われば、ほかの欄も変わるので、これだけの違いは変更に数えない
CLOCK = {"updated_at", "checked_at", "changed_at", "verified_at", "content_at", "dated_since", "noted_since", "table_since"}  # page.checked_at（店ページを確かめた時刻）も含む
JAPANESE_REGION = re.compile(r"^(?:北海道|東京都|大阪府|京都府|.{2,3}県)")
NO_HTML = re.compile(r"<(?:html|body|title|script|div|h[1-6]|!doctype)\b|(?:502 Bad Gateway|Access Denied|404 Not Found)", re.I)
PRICE_TEXT = re.compile(r"^(?:[¥￥]?\s*)?(\d{1,3}(?:,\d{3})*|\d+)(?:\s*円)?$")
MINIMUM_PRICE_TEXT = re.compile(r"^[¥￥]\s*(\d[\d,]*)~$")
UTAHIRO_PAGE = re.compile(r"^/shops/st_[a-z0-9_]+/\d+$")
WEEK_KEYS = {"月", "火", "水", "木", "金", "土", "日", "祝前", "日祝"}
# JOYJOY の最低価格としてありうる範囲（update_joyjoy_prices.py と scripts/web/joyjoy.js と同じ）
JOYJOY_SLOT_YEN = (80, 1000)
JOYJOY_FREE_YEN = (300, 5000)
JOYJOY_CHARGES = {"daytime": "お一人様 30分", "nighttime": "お一人様 30分", "freetime": "お一人様 室料"}
JOYJOY_NOTE = "※曜日・人数・時期により、料金が変動致します。詳しくは直接店舗にお問い合わせください。"
JOYJOY_INCLUDED = re.compile(r"☆(?:(?:昼|夜|深夜)\d{1,2}時間フリーは)?ジュース(?:・カクテル・(?:サワー|チューハイ)・ハイボール各種)?"
                             r"飲み放題付き(?: ※土曜・特日を除く)?")
JOYJOY_DAY = re.compile(r"\d{4}-\d{2}-\d{2}")
COTE_PRICE_FIELD = re.compile(r"(?:_30|_tax|_normal|_student|_ordinary)$|^ftfd_")
COTE_PRICE_GROUPS = ("noon_weekday", "noon_weekend", "night_weekday", "night_weekend")
COTE_SWITCH = re.compile(r"(\d{2}):(00|30)(?::00)?")
MAX_ISSUES = 40
# 公開前の修復（--repair）。人の確認を待たずに、異常のあった店かチェーンだけを止めて残りを公開する。
REPAIR = False
WARNINGS: list[str] = []
# issues と同じ順に、どの元データの異常か（RAW の名前）を持つ
ISSUE_SOURCES: list[str] = []
# 修復で外した店（元データの名前 → ID）。店数の減少の判定では、外す前の店数で比べる
REPAIRED: dict[str, set] = {}
# 今の店舗一覧の ID。閉店して一覧から消えた店は、料金の元データの店数の減少に数えない
CURRENT_SHOPS: set[str] = set()
# 修復で外した店の、最後に検査を通った記録。翌日その店が戻ってきたら、新しい店として素通しせずにこれと比べる
QUARANTINE_FILE = "source/quarantine.json"
QUARANTINE: dict[str, dict] = {}
SOURCE_OF_BUILD = {"chains": "chains", "jankara": "prices", "bigecho": "chain_prices", "maneki": "maneki_prices",
                   "megabig": "megabig_prices", "kan": "ocr", "joyjoy": "joyjoy_prices",
                   "joysound": "joysound_prices", "cotedazur": "cotedazur_prices", "banban": "banban_prices",
                   "round1": None, "utahiro": "utahiro_prices"}


class DataRejected(ValueError):
    pass


def _meaning(value):
    if isinstance(value, dict):
        return {k: _meaning(v) for k, v in value.items() if k not in CLOCK}
    if isinstance(value, list):
        return [_meaning(v) for v in value]
    return value


def _json_bytes(raw: bytes, name: str) -> dict:
    try:
        doc = json.loads(raw)
    except (UnicodeError, ValueError) as exc:
        raise DataRejected(f"{name}: JSON を読み取れません: {exc}") from exc
    if not isinstance(doc, dict) or not isinstance(doc.get("shops"), (dict, list)):
        raise DataRejected(f"{name}: shops が配列または辞書ではありません")
    if doc.get("schema_version") not in (None, 1):
        raise DataRejected(f"{name}: 未対応の schema_version")
    if isinstance(doc.get("updated_at", 0), bool) or not isinstance(doc.get("updated_at", 0), int):
        raise DataRejected(f"{name}: updated_at が不正")
    return doc


def _records(doc: dict, name: str, *, allow_empty: bool = False) -> dict:
    shops = doc["shops"]
    found = {}
    if isinstance(shops, dict):
        for key, item in shops.items():
            if not isinstance(key, str) or not key or not isinstance(item, dict):
                raise DataRejected(f"{name}: 店舗 ID またはレコードが不正")
            found[key] = item
    else:
        for item in shops:
            if not isinstance(item, dict) or isinstance(item.get("id"), bool) or not isinstance(item.get("id"), (int, str)):
                raise DataRejected(f"{name}: ID のない店舗データ")
            key = str(item["id"])
            if key in found:
                raise DataRejected(f"{name}: 店舗 ID 重複 {key}")
            found[key] = item
    if not found and not allow_empty and name in ("chains", "prices", "jankara"):
        raise DataRejected(f"{name}: データが空です")
    return found


def _old_bytes(reference: str, path: str) -> bytes:
    result = subprocess.run(["git", "show", f"{reference}:{path}"], cwd=ROOT, capture_output=True)
    if result.returncode:
        raise DataRejected(f"比較元 {reference}:{path} が読み取れません。保護のため中止")
    return result.stdout


def _missing_at_reference(reference: str, path: str) -> bool:
    """Distinguish a newly introduced file from an invalid baseline ref."""
    valid_ref = subprocess.run(["git", "rev-parse", "--verify", reference], cwd=ROOT, capture_output=True)
    if valid_ref.returncode:
        return False
    found = subprocess.run(["git", "cat-file", "-e", f"{reference}:{path}"], cwd=ROOT, capture_output=True)
    return found.returncode != 0


def _string(value, max_len=180):
    return (isinstance(value, str) and 0 < len(value.strip()) <= max_len
            and not NO_HTML.search(value) and "\ufffd" not in value
            and all(ord(char) >= 32 or char == "\n" for char in value))


def _numbers(a, b):
    try:
        values = (float(a), float(b))
        if all(math.isfinite(v) for v in values):
            return values
    except (ValueError, TypeError):
        pass
    return None


def _distance_km(first, second):
    a = _numbers(first.get("lat"), first.get("lng"))
    b = _numbers(second.get("lat"), second.get("lng"))
    if not a or not b:
        return 0
    lat1, lng1 = map(math.radians, a)
    lat2, lng2 = map(math.radians, b)
    x = math.sin((lat2 - lat1) / 2)**2 + math.cos(lat1) * math.cos(lat2) * math.sin((lng2 - lng1) / 2)**2
    return 12742 * math.asin(min(1, math.sqrt(x)))


def _location(item, key, issues, *, chain=False):
    coords = _numbers(item.get("lat"), item.get("lng"))
    if not coords or not (20 <= coords[0] <= 46.5 and 122 <= coords[1] <= 154.5):
        issues.append(f"{key}: 緯度経度が日本国内の範囲外")
    if not _string(item.get("name"), 120):
        issues.append(f"{key}: 店舗名が空・HTML・不正な文字列")
    address = item.get("address")
    pref = item.get("prefecture")
    if not _string(pref, 12) or not JAPANESE_REGION.fullmatch(pref):
        issues.append(f"{key}: 都道府県が不正 ({pref!r})")
    if not _string(address, 180) or address.startswith("〒") or not address.startswith(pref if isinstance(pref, str) else "!!"):
        issues.append(f"{key}: 住所が不正／都道府県が住所と一致しません")
    if chain:
        group = item.get("chain")
        expected = PREFIX.get(group)
        if not expected or not str(key).startswith(expected[0]):
            issues.append(f"{key}: チェーン名と ID のプレフィックスが不一致")
        link = item.get("url")
        if not _string(link, 900):
            issues.append(f"{key}: 店舗 URL が不正")
        else:
            parsed = urlsplit(link)
            if not expected or parsed.scheme != "https" or parsed.hostname != expected[1] or not parsed.path.startswith("/"):
                issues.append(f"{key}: 店舗 URL のドメインがチェーンと不一致")
    else:
        link = item.get("url")
        if link and (urlsplit(link).hostname != "jankara.ne.jp"
                     or not link.startswith(f"https://jankara.ne.jp/shop/{key}/")):
            issues.append(f"{key}: ジャンカラの店舗番号と URL が不一致")


def _identity(old, new, key, issues):
    if not old:
        return
    if old.get("chain") != new.get("chain") and "chain" in old:
        issues.append(f"{key}: 同じ ID でチェーンが変化")
    if old.get("prefecture") and new.get("prefecture") != old.get("prefecture"):
        # Remove a previously leaked postal mark (CLUB DAM 黒磯店 etc.)
        # without treating the correction as a cross-prefecture relocation.
        before = str(old["prefecture"]).lstrip("〒").strip()
        if before != new.get("prefecture"):
            issues.append(f"{key}: 同じ ID で都道府県が変化")
    if _distance_km(old, new) > 10:
        issues.append(f"{key}: 同じ ID の座標が10km以上移動")
    old_address, new_address = old.get("address"), new.get("address")
    if isinstance(old_address, str) and isinstance(new_address, str):
        before = old_address.lstrip("〒").replace(" ", "").replace("　", "")
        after = new_address.lstrip("〒").replace(" ", "").replace("　", "")
        if before and after and before != after:
            ratio = difflib.SequenceMatcher(a=before, b=after).ratio()
            if ratio < 0.42 and _distance_km(old, new) < 1:
                issues.append(f"{key}: 同じ座標で住所が大きく変化 ({old_address!r} → {new_address!r})")
    first, second = old.get("name"), new.get("name")
    if isinstance(first, str) and isinstance(second, str) and first and second and first != second:
        ratio = difflib.SequenceMatcher(a=unicodedata.normalize("NFKC", first),
                                       b=unicodedata.normalize("NFKC", second)).ratio()
        if ratio < 0.30:
            issues.append(f"{key}: 店名が極端に変化 ({first!r} → {second!r})")
    if old.get("url") and new.get("url") and old["url"] != new["url"]:
        if urlsplit(old["url"]).hostname != urlsplit(new["url"]).hostname:
            issues.append(f"{key}: 店舗 URL のホストが変化")


def _price_values(tables, key, issues, *, min_price=0, allow_sparse=False):
    """Validate a source or converted price table.

    Raw HTML tables must have all source header columns. Converted tariffs may
    intentionally omit inapplicable customer types and insert empty day rows to
    stop prices being used outside their valid days. Even in converted tables,
    every populated key must belong to the declared headers, and a plan must
    contain at least one usable price.
    """
    if not isinstance(tables, list):
        issues.append(f"{key}: 料金表が配列ではありません")
        return {}
    found = {}
    for ti, table in enumerate(tables):
        path = f"{key}.table[{ti}]"
        if not isinstance(table, dict) or not isinstance(table.get("plans"), list):
            issues.append(f"{path}: 表・plans が不正")
            continue
        customers = table.get("customers")
        # 変換済みデータは customers が存在しないことがある。
        if customers is not None and (not isinstance(customers, list)
            or not customers or any(not _string(x, 70) for x in customers)
            or len(set(customers)) != len(customers)):
            issues.append(f"{path}: 料金区分の列見出しが不正")
            continue
        for pi, plan in enumerate(table["plans"]):
            rowpath = f"{path}.plans[{pi}]"
            if not isinstance(plan, dict) or not _string(plan.get("name"), 90):
                issues.append(f"{rowpath}: プラン名が不正")
                continue
            days = plan.get("days")
            # 曜日の欄が空の行を読まなかったプラン（ジャンカラの取得の unread_days。行の数）は、残った行が 0 でもよい
            # （配信 v2 はそのプランを外し、v3 の変換は店を不明にする）。印は 1〜20 の整数だけ
            unread = plan.get("unread_days")
            if unread is not None and (type(unread) is not int or not 1 <= unread <= 20):
                issues.append(f"{rowpath}: unread_days が不正")
                continue
            if not isinstance(days, list) or (not days and not unread):
                issues.append(f"{rowpath}: 曜日料金が空")
                continue
            usable_in_plan = False
            for di, day in enumerate(days):
                dp = f"{rowpath}.days[{di}]"
                if not isinstance(day, dict) or not _string(day.get("day"), 100) or not isinstance(day.get("prices"), dict):
                    issues.append(f"{dp}: 曜日または金額列が不正")
                    continue
                values = day["prices"]
                if customers is not None:
                    if allow_sparse:
                        # The converted result is not a rectangular source
                        # table; omitted customer types are intentional.
                        if not set(values).issubset(customers):
                            issues.append(f"{dp}: 定義されていない料金区分が混入")
                    elif set(values) != set(customers):
                        issues.append(f"{dp}: 金額の列数または見出しが一致しません")
                if not values and not allow_sparse:
                    issues.append(f"{dp}: 金額が空")
                bound = 2000 if "30分" in plan["name"] else 30000
                for customer, price in values.items():
                    if not _string(customer, 70):
                        issues.append(f"{dp}: 料金区分名が不正")
                        continue
                    if price is not None and (type(price) is not int or not min_price <= price <= bound):
                        issues.append(f"{dp}/{customer}: 不自然な料金 {price!r} (上限 {bound}円)")
                    else:
                        found[(ti, pi, di, customer)] = price
                        if price is not None:
                            usable_in_plan = True
            if allow_sparse and not usable_in_plan:
                issues.append(f"{rowpath}: 有効な料金がありません")
    return found


def _price_delta(before, after, key, issues):
    for position in before.keys() & after.keys():
        old, new = before[position], after[position]
        if not isinstance(old, int) or not isinstance(new, int) or old < 100:
            continue
        if new > old * 3 and new - old > 400:
            issues.append(f"{key}: 料金が急騰 {old}円 → {new}円 ({position})")
            break
        if 0 < new < old / 4 and old - new > 400:
            issues.append(f"{key}: 料金が急落 {old}円 → {new}円 ({position})")
            break


def _unrepeated(tables):
    """同じ表の並びが k 回繰り返されていれば 1 回分にする。

    2026-11-27〜 の取得は期間タブの表をすべて並べ、全店で 3 重になっていた。直した記録と比べたとき、
    繰り返しの分を「大量に欠落」とみなさないようにする。
    """
    if not isinstance(tables, list):
        return tables
    n = len(tables)
    for size in range(1, n // 2 + 1):
        if n % size == 0 and all(tables[i:i + size] == tables[:size] for i in range(size, n, size)):
            return tables[:size]
    return tables


def _jankara_periods(periods, key, issues):
    """期間ごとの料金タブ（update_prices.parse_period_tabs）。日付の形・順序と、各期間の表の金額を確かめる。"""
    if periods is None:
        return
    if not isinstance(periods, list) or not periods:
        issues.append(f"{key}: period_tables が空か配列ではありません")
        return
    previous_end = None
    for i, period in enumerate(periods):
        path = f"{key}.period_tables[{i}]"
        if not isinstance(period, dict):
            issues.append(f"{path}: 期間が不正")
            continue
        start, end = period.get("from"), period.get("to")
        for value in (start, end):
            if value is None:
                continue
            try:
                if not (isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value)):
                    raise ValueError
                date.fromisoformat(value)
            except ValueError:
                issues.append(f"{path}: 日付が不正 {value!r}")
        if start is None and i > 0 or end is None and i < len(periods) - 1:
            issues.append(f"{path}: 途中の期間に始まりか終わりがありません")
        if start and end and start > end or previous_end and start and start <= previous_end:
            issues.append(f"{path}: 期間の順序が不正")
        previous_end = end
        regular = _price_values(period.get("regular"), f"{path}.regular", issues)
        _price_values(period.get("solo"), f"{path}.solo", issues)
        if not any(v is not None for v in regular.values()):
            issues.append(f"{path}: 通常料金がすべて欠損")


class _Undecided:
    """どの期間の表か決められない記録の印（ほかのどの期間とも、同じ印どうしでも「同じ期間」としない）"""

    def __repr__(self):
        return "<期間を決められない>"


JANKARA_PERIOD_UNDECIDED = _Undecided()


def _jankara_period_of(item):
    """ジャンカラの記録の表が、どの期間タブのものか: 取った日（checked_at の日本時間の日）を含むタブの (from, to)。
    店のページの静的な HTML には、取った時点の「今の期間」の表が入る（2026-12-04 に実際の取得で確認。タブの見出しは同じまま、
    12/4 から 3 つのタブとも 12/4〜12/17 の表に変わった）。期間タブが無い・取った日が分からない・どのタブにも入らなければ None。

    取った日がタブの初日の記録は JANKARA_PERIOD_UNDECIDED（r8 の G2-01）: 初日の朝は、公式の静的な表がまだ前の期間のことがある
    （12-04 は 05:10 の取得で前の表、10:50 で新しい表）ので、前の期間の表か新しい期間の表か決められない。取得（update_prices.py の
    live_tab）と変換（scripts/v3/jankara.mjs の liveTabIndex）の「初日の決まり」と同じ。どのタブにも入らない日でも、どれかのタブの
    終わりの翌日（次のタブがまだ無い境。例: 1/3 までのタブの 1/4）は同じ理由で決めない。
    tests/test_validate_data.py が、同じ記録の組で取得の live_tab と答えを比べる"""
    periods = item.get("period_tables") if isinstance(item, dict) else None
    at = item.get("checked_at") if isinstance(item, dict) else None
    if not isinstance(periods, list) or type(at) is not int:
        return None
    moment = datetime.fromtimestamp(at, timezone.utc) + timedelta(hours=9)
    day = moment.date().isoformat()
    for period in periods:
        if not isinstance(period, dict):
            continue
        start, end = period.get("from"), period.get("to")
        if (start is None or (isinstance(start, str) and start <= day)) and (end is None or (isinstance(end, str) and day <= end)):
            return JANKARA_PERIOD_UNDECIDED if start == day else (start, end)
    yesterday = (moment.date() - timedelta(days=1)).isoformat()
    if any(isinstance(period, dict) and period.get("to") == yesterday for period in periods):
        return JANKARA_PERIOD_UNDECIDED
    return None


def _jankara_same_period(item, old) -> bool:
    """2 つの記録の表が同じ期間のものと言えるか。どちらかの期間を決められない（初日の記録）なら、同じとは言えない"""
    ours, theirs = _jankara_period_of(item), _jankara_period_of(old)
    return ours is not JANKARA_PERIOD_UNDECIDED and theirs is not JANKARA_PERIOD_UNDECIDED and ours == theirs


def _unread_plans(tables, kind) -> set:
    """曜日の欄が空の行を読まなかったプラン（unread_days）の位置 (種類, 表の番号, プランの番号)"""
    return {(kind, ti, pi)
            for ti, table in enumerate(tables if isinstance(tables, list) else [])
            if isinstance(table, dict) and isinstance(table.get("plans"), list)
            for pi, plan in enumerate(table["plans"]) if isinstance(plan, dict) and plan.get("unread_days")}


def _jankara(item, old, key, issues, *, quarantined=False):
    """quarantined: old が、隔離した店の「最後に検査を通った記録」（quarantine.json）のとき True（_validate_doc が決める）"""
    _location(item, key, issues)
    if not str(key).isdigit() or item.get("id") != int(key):
        issues.append(f"{key}: ジャンカラ店舗番号が不一致")
    if type(item.get("closed", False)) is not bool:
        issues.append(f"{key}: closed が boolean ではありません")
    values = {}
    count = 0
    for kind in ("regular", "solo"):
        table = _price_values(item.get(kind), f"{key}.{kind}", issues)
        count += sum(v is not None for v in table.values())
        values.update({(kind,) + k: v for k, v in table.items()})
    if not any(v is not None for k, v in values.items() if k[0] == "regular") and not item.get("closed"):
        issues.append(f"{key}: 通常料金がすべて欠損")
    _jankara_periods(item.get("period_tables"), key, issues)
    if old:
        old_values = {}
        for kind in ("regular", "solo"):
            for k, v in _price_values(_unrepeated(old.get(kind)), f"{key}.old.{kind}", [], min_price=0).items():
                old_values[(kind,) + k] = v
        # 前回と今回で、表の期間（期間タブ）が違うときは、金額の急な変化・表の数の変化を誤りとしない。年末年始の期間の表は、
        # 学生会員のフリータイムなどが通常の 3 倍を超え、プランの数も変わる（2026-12-04 に、正しい表の 10 店が「料金が急騰」で
        # 外されて v2 から消えた）。同じ期間どうし・期間タブの無い記録どうしは、今までどおり比べる。金額の上限などの検査は常に行う。
        # 期間の初日に取った記録は、前の期間の表か新しい期間の表か決められないので、どの記録とも比べない（_jankara_period_of。
        # 初日の朝の記録と翌日の正しい表を同じ期間として比べると、店を外して隔離し、その記録と比べ続けて期間のあいだ配られない）
        # 隔離した店は別（r9 の G2-02。利用者の決め 2026-12-04）: 異常で外した店なので、隔離した記録と期間が違っても・期間を
        # 決められなくても、必ず比べる。比べを省くと、壊れた取得が金額の上限の検査だけで隔離から戻る。比べを通らない取得
        # （年末年始の表のように、正しくても通常の 3 倍を超える表を含む）は外したままにし、人が公式の表を確かめて受け入れる
        if quarantined or _jankara_same_period(item, old):
            if sum(v is not None for v in old_values.values()) >= 5 and count < sum(v is not None for v in old_values.values()) * 0.65:
                issues.append(f"{key}: 料金セルが大量に欠落")
            # 曜日の欄が空の行を読まなかったプランは、残った行の位置が前後で合わない（1 行目が空なら後ろの行が前に詰まり、
            # 平日と休日の金額を比べて「急騰」になる。公式の表が直った回は逆に「急落」）。どちらかの記録に印のあるプランは、
            # 位置ごとの比べから外す（金額の上限などの検査は _price_values が行う。r12 の B-1）
            skipped = set()
            for kind in ("regular", "solo"):
                skipped |= _unread_plans(item.get(kind), kind) | _unread_plans(_unrepeated(old.get(kind)), kind)
            _price_delta({k: v for k, v in old_values.items() if k[:3] not in skipped},
                         {k: v for k, v in values.items() if k[:3] not in skipped}, key, issues)


def _bigecho_raw(item, old, key, issues):
    sections = item.get("sections")
    if not isinstance(sections, list):
        issues.append(f"{key}: sections が配列ではありません")
        return
    notes = item.get("price_notes")
    if notes is not None and (not isinstance(notes, list) or any(not isinstance(note, str) for note in notes)):
        issues.append(f"{key}: 料金欄の見出しの形が不正")
        notes = None
    # 店舗からのお知らせ（notice）と料金欄の見出し（price_notes）は取得が必ず書く（update_chain_prices.py。無ければ ""・[]）。
    # 変換は欄の無い店を「告知なし」とせず読まないので、欠けた記録は取得の異常として止める（C7-07）
    if not isinstance(item.get("notice"), str):
        issues.append(f"{key}: 店舗からのお知らせの形が不正")
    if item.get("price_notes") is None:
        issues.append(f"{key}: 料金欄の見出しがありません")
    # 1 列だけの表・画像・リンクの記録（update_chain_prices.py の price_extra）。変換は [] を「ほかに料金が無い」と読むので、形の崩れを止める
    extra = item.get("price_extra", [])
    if not isinstance(extra, list) or any(not isinstance(row, dict) or any(not isinstance(row.get(name), str) for name in ("kind", "text", "url"))
                                          for row in extra):
        issues.append(f"{key}: 料金欄のほかの要素の形が不正")
    short = item.get("short")
    if short is not None and (not isinstance(short, str) or not re.fullmatch(r"https://big-echo\.jp/\?p=\d+", short)):
        issues.append(f"{key}: 店舗の短縮 URL が異常")
    # 表が減った店。取得スクリプトが店舗ページだと確かめたうえで、表を外して特別料金の見出しなどに替えた店
    # （price_notes に文がある）や、表を全部外してお知らせで料金の変わる時期を告知した店は、変換が金額を出さないので異常にしない。
    # 表が 1 つも無く、その説明も無い取得は、読めていないページと見分けられないので比べる。
    # 公式は終わった日付つきの表を落とすので、今回取った日でまだ終わっていない表どうしを比べる（bigecho_periods.py）
    explained = notes is not None and (bool(notes) or (not sections and bigecho_periods.announced(item)))
    if old and old.get("sections") and not explained:
        lost = bigecho_periods.compare(item, old)
        if lost:
            issues.append(f"{key}: ビッグエコーの料金表が大量欠落（{lost}）")
    for i, section in enumerate(sections):
        if not isinstance(section, dict):
            issues.append(f"{key}: 料金セクションが不正")
            continue
        header, rows = section.get("header"), section.get("rows")
        if not isinstance(header, list) or len(header) < 2 or not isinstance(rows, list):
            issues.append(f"{key}.sections[{i}]: 表・ヘッダーの形式が変化")
            continue
        if any(not isinstance(x, str) for x in header):
            issues.append(f"{key}.sections[{i}]: 見出しの型が不正")
        for row in rows:
            if not isinstance(row, list) or len(row) > max(len(header) + 2, 12) or any(not isinstance(v, str) for v in row):
                issues.append(f"{key}.sections[{i}]: 行列の形が不正")
                continue
            for text in row[1:]:
                match = PRICE_TEXT.fullmatch(unicodedata.normalize("NFKC", text).replace(" ", ""))
                if match and int(match[1].replace(",", "")) > 30000:
                    issues.append(f"{key}.sections[{i}]: 料金に見えない巨大な金額")
    page = item.get("page")
    if page and (urlsplit(page).scheme != "https" or urlsplit(page).hostname not in ("big-echo.jp", "shop.big-echo.jp")):
        issues.append(f"{key}: 料金ページ URL が異常")


MANEKI_STATUS = {"closed", "no-pdf", "several-pdfs", "pdf-missing", "unreadable-pdf", "pdf-unfetched"}


def _maneki_extra(item, key, issues):
    """告知を残すようにした記録（extract 2）の項目の形。変換は形の崩れた記録を読まないが、壊れた取得を早く止める"""
    status = item.get("status")
    if status is not None and status not in MANEKI_STATUS:
        issues.append(f"{key}: まねきねこの記録の状態が不正")
    if "pdfs" in item and (type(item["pdfs"]) is not int or not 0 <= item["pdfs"] <= 50):
        issues.append(f"{key}: PDF の数が不正")
    if "hours" in item and (not isinstance(item["hours"], str) or len(item["hours"]) > 500):
        issues.append(f"{key}: 営業時間の欄が不正")
    if "extract" in item and type(item["extract"]) is not int:
        issues.append(f"{key}: 取り出しの版が不正")
    # 取得は、PDF を読んだ店（状態の無い extract 2 の記録）に、店のページのお知らせ（news）・PDF の告知（notices）・
    # ページの統計（pages）を必ず書く（update_maneki_prices.py。閉店などの状態のある記録は書かないことがある）。変換は欄の無い店を
    # 「告知なし」「絵のページなし」とせず読まないので、欠けた記録は取得の異常として止める（C7-07）
    required = ("news", "notices", "pages") if item.get("extract") == 2 and status is None else ()
    for name in required:
        if name not in item:
            issues.append(f"{key}: まねきねこの記録に {name} がありません")
    for name in ("notices", "news"):
        rows = item.get(name, [])
        if not isinstance(rows, list) or len(rows) > 60:
            issues.append(f"{key}: {name} が配列ではありません")
            continue
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("text"), str) or len(row["text"]) > 6000:
                issues.append(f"{key}: {name} の文が不正")
                break
            if name == "news" and not re.fullmatch(r"(?:\d{4}-\d{2}-\d{2})?", str(row.get("date", ""))):
                issues.append(f"{key}: お知らせの日付が不正")
                break
            if row.get("kind", "special-hours") != "special-hours":
                issues.append(f"{key}: {name} の種類が不正")
                break
    pages = item.get("pages", [])
    if not isinstance(pages, list) or len(pages) > 60:
        issues.append(f"{key}: pages が配列ではありません")
    else:
        for page in pages:
            counts_ok = isinstance(page, dict) and all(type(page.get(k)) is int and page[k] >= 0 for k in ("chars", "paths", "images"))
            area = page.get("image_area") if isinstance(page, dict) else None
            look = page.get("look") if isinstance(page, dict) else None
            since = page.get("since") if isinstance(page, dict) else None
            if (not counts_ok or not isinstance(page.get("table"), bool) or not isinstance(area, (int, float))
                    or not 0 <= area <= 1 or (look is not None and not re.fullmatch(r"[0-9a-f]{16}", str(look)))
                    or (since is not None and (type(since) is not int or since <= 0))):
                issues.append(f"{key}: ページの統計が不正")
                break


def _maneki_raw(item, old, key, issues):
    tables = item.get("tables")
    if not isinstance(tables, list):
        issues.append(f"{key}: PDF tokens が配列ではありません")
        return
    _maneki_extra(item, key, issues)
    # 料金なしになった理由が記録にある店（閉店、PDF がない・2 つ以上・消えた・壊れた・取れなかった）と、PDF を読み直して料金表の
    # ページがなかった店（文字をアウトライン化した PDF など）は、取得の異常ではない。変換は金額を出さない
    explained = item.get("status") in MANEKI_STATUS or (item.get("extract") == 2 and isinstance(item.get("pages"), list))
    if old and old.get("tables") and not tables and not explained:
        issues.append(f"{key}: PDF から料金表が突然消失")
    for page in tables:
        if not isinstance(page, list):
            issues.append(f"{key}: PDF ページが配列ではありません")
            continue
        for token in page:
            if not isinstance(token, list) or len(token) != 5 or not isinstance(token[0], str) or not token[0].strip() or len(token[0]) > 400:
                issues.append(f"{key}: PDF 文字の形式が不正")
                break
            if not all(isinstance(x, (int, float)) and math.isfinite(x) for x in token[1:]):
                issues.append(f"{key}: PDF 文字座標が不正")
                break
            if token[1] > token[3] or token[2] > token[4]:
                issues.append(f"{key}: PDF 文字の座標が逆転")
                break
    pdf = item.get("pdf")
    if pdf and (urlsplit(pdf).scheme != "https" or urlsplit(pdf).hostname != "www.karaokemanekineko.jp"
                or not urlsplit(pdf).path.lower().endswith(".pdf")):
        issues.append(f"{key}: PDF の配布元が不正")


# 営業時間の欄（hours）のある記録がこの数以上あり、時刻の無い記録がこの割合を超えたら止める
MANEKI_HOURS_BLANK = (50, 0.5)


def _maneki_hours(shops, issues):
    """時刻の無い営業時間の欄が半分を超えたら、ページの作りが変わったとみなす（空と、取得が置く「読めない欄」の文。どちらも時刻が無い）。

    知らせるだけでなく止める。店に結び付かない異常なので、修復ではこの元データを前回に戻して ::error:: で知らせる（店舗数の減少と同じ）。
    通すと、欄の読めていた店がまとめて不明になる。戻せば、前回の欄で切った金額が残る（人が直さなければ 14 日で配るのをやめる）。
    """
    hours = [item["hours"] for item in shops.values() if isinstance(item, dict) and isinstance(item.get("hours"), str)]
    blank = sum(1 for text in hours if not re.search(r"\d\s*[:：時]|正午", text))
    if len(hours) >= MANEKI_HOURS_BLANK[0] and blank > len(hours) * MANEKI_HOURS_BLANK[1]:
        issues.append(f"maneki_prices: 営業時間の欄を読めない店が半分を超えています ({blank}/{len(hours)})")


JOYSOUND_SCOPE = "standard-rates-v2"
# 料金を出さない状態（update_joysound_prices.py）。料金表を持たない
JOYSOUND_NO_PRICE = ("contact", "season", "unparsed", "unverified")


def _joysound_moment(value):
    return value is None or (type(value) is int and value > 0)


def _joysound_raw(item, key, issues):
    page = item.get("page")
    parsed = urlsplit(page or "")
    if parsed.scheme != "https" or parsed.hostname != "shop.joysound.com" or not parsed.path.startswith("/shop/"):
        issues.append(f"{key}: JOYSOUND 料金ページ URL が不正")
    # 状態のない旧形式の記録は、期間告知・問い合わせ・飲み物の注記を確かめていないので通さない
    if item.get("scope") != JOYSOUND_SCOPE:
        issues.append(f"{key}: JOYSOUND の記録が旧形式です（状態を確かめていません）")
        return
    status = item.get("status")
    notices = item.get("notices", [])
    if not isinstance(notices, list) or any(
        not isinstance(notice, dict) or not _joysound_moment(notice.get("from"))
        or not _joysound_moment(notice.get("until")) for notice in notices
    ):
        issues.append(f"{key}: JOYSOUND の期間告知が不正")
    if status in JOYSOUND_NO_PRICE:
        if item.get("sections") != []:
            issues.append(f"{key}: 料金なしの状態 ({status}) なのに料金表があります")
        if status == "season" and not _joysound_moment(item.get("season_until")):
            issues.append(f"{key}: 期間告知の終わりの日時が不正")
        return
    if status != "priced":
        issues.append(f"{key}: JOYSOUND の状態が不正 {status!r}")
        return
    if "notices" not in item:
        issues.append(f"{key}: JOYSOUND の期間告知を確かめていません")
    notes = item.get("notes")
    if not isinstance(notes, dict) or any(
        not isinstance(lines, list) or any(not isinstance(line, str) for line in lines) for lines in notes.values()
    ):
        issues.append(f"{key}: JOYSOUND の注記が不正")
    sections = item.get("sections")
    if not isinstance(sections, list) or not sections:
        issues.append(f"{key}: JOYSOUND の料金表がありません")
        return
    valid_slot = False
    for si, section in enumerate(sections):
        if not isinstance(section, dict) or not _string(section.get("period"), 40) or not _string(section.get("day"), 100):
            issues.append(f"{key}.sections[{si}]: 期間または曜日が不正")
            continue
        rows = section.get("rows")
        if not isinstance(rows, list) or not rows:
            issues.append(f"{key}.sections[{si}]: 行がありません")
            continue
        for ri, row in enumerate(rows):
            path = f"{key}.sections[{si}].rows[{ri}]"
            if not isinstance(row, dict) or not _string(row.get("label"), 180):
                issues.append(f"{path}: プラン名が不正")
                continue
            prices = row.get("prices")
            if not isinstance(prices, dict) or not prices or not set(prices).issubset({"学生", "シニア", "会員", "一般"}):
                issues.append(f"{path}: 料金区分が不正")
                continue
            usable = False
            for customer, price in prices.items():
                if price is not None and (type(price) is not int or not 1 <= price <= 30000):
                    issues.append(f"{path}/{customer}: 不自然な料金 {price!r}")
                elif price is not None:
                    usable = True
            if not usable:
                issues.append(f"{path}: 有効な金額がありません")
            valid_slot = valid_slot or ("30分" in row["label"] and usable)
            drinks = row.get("drinks", {})
            if not isinstance(drinks, dict) or not set(drinks).issubset({"学生", "シニア", "会員", "一般"}) or any(
                not isinstance(value, str) for value in drinks.values()
            ):
                issues.append(f"{path}: 飲み物条件が不正")
    if not valid_slot:
        issues.append(f"{key}: 通常の30分料金がありません")


_COTE_RAW_CACHE: dict = {}


def _cotedazur_raw() -> dict:
    """今の元データ（変換に使ったもの）の店。修復で書き換わったら読み直す。読めなければ空"""
    path = ROOT / RAW["cotedazur_prices"]
    try:
        stat = path.stat()
        stamp = (stat.st_mtime_ns, stat.st_size)
        if _COTE_RAW_CACHE.get("stamp") != stamp:
            shops = json.loads(path.read_text(encoding="utf-8")).get("shops")
            _COTE_RAW_CACHE.update(stamp=stamp, shops=shops if isinstance(shops, dict) else {})
        return _COTE_RAW_CACHE["shops"]
    except (OSError, ValueError, AttributeError):
        return {}


def _cotedazur_built(item, key, issues):
    """配る側の形を確かめる。金額の範囲と前回との差は _generated が見る。

    元データが「通常料金」1 期間の店だけが配られていること。昼夜の切り替え時刻は、昼と夜とヒトカラで
    そろっていて、元データの switching_time と一致すること。
    """
    clocks = set()
    for kind in ("regular", "solo"):
        tables = item.get(kind)
        if (not isinstance(tables, list) or len(tables) != 1 or not isinstance(tables[0], dict)
                or not isinstance(tables[0].get("plans"), list) or len(tables[0]["plans"]) != 2
                or any(not isinstance(plan, dict) for plan in tables[0]["plans"])):
            issues.append(f"{key}: {kind} の料金表の形が違います")
            return
        noon, night = tables[0]["plans"]
        day = re.fullmatch(r"開店～(\d{2}:(?:00|30))", str(noon.get("hours", "")))
        evening = re.fullmatch(r"(\d{2}:(?:00|30))～閉店", str(night.get("hours", "")))
        if not day or not evening or day[1] != evening[1] or not 15 <= int(day[1][:2]) <= 21:
            issues.append(f"{key}: {kind} の昼夜の切り替え時刻が不正")
            return
        clocks.add(day[1])
    if len(clocks) != 1:
        issues.append(f"{key}: 通常料金とヒトカラ料金で昼夜の切り替え時刻が違います")
        return
    raw = _cotedazur_raw().get(key)
    if not isinstance(raw, dict):
        return  # 修復で元データから外した直後の店。変換し直した後の検査で消えている
    plans = raw.get("price_plan")
    if not isinstance(plans, list) or len(plans) != 1 or not isinstance(plans[0], dict):
        # 変換は期間別の料金（年末年始など）や料金なしの記録を読まない。配る側にあれば変換の誤り
        issues.append(f"{key}: 元データが通常料金 1 期間ではないのに配られています")
        return
    switch = COTE_SWITCH.fullmatch(str(plans[0].get("switching_time", "")))
    if not switch or f"{switch[1]}:{switch[2]}" not in clocks:
        issues.append(f"{key}: 昼夜の切り替え時刻が元データと一致しません")


def _cotedazur_prices(item, old, key, issues):
    # 配る側（build）の記録は、公式JSONの price_plan と一緒に regular / solo を持つ。形を確かめてから、
    # price_plan は元データと同じく確かめる
    if "regular" in item or "solo" in item:
        _cotedazur_built(item, key, issues)
        if "price_plan" not in item:
            return
    if not key.startswith("cd-") or type(item.get("shop_code")) is not int or str(item["shop_code"]) != key.removeprefix("cd-"):
        issues.append(f"{key}: 店舗コードと料金IDが一致しません")
    if not _string(item.get("shop_name"), 120):
        issues.append(f"{key}: 料金JSONの店舗名が不正")
    if "no_price" in item:
        # 料金JSONがない、または取れたのに読めなかった店。金額を持たないので、配る側には入らない
        if not _string(item.get("no_price"), 120) or item.get("price_plan") != []:
            issues.append(f"{key}: 料金なしの記録が不正")
        return
    plans = item.get("price_plan")
    if not isinstance(plans, list) or not plans or len(plans) > 30:
        issues.append(f"{key}: price_plan が空、または形式が不正")
        return

    for index, plan in enumerate(plans):
        if not isinstance(plan, dict) or not isinstance(plan.get("label_name"), str):
            issues.append(f"{key}.price_plan[{index}]: 料金期間が不正")
            continue
        for group in COTE_PRICE_GROUPS:
            rows = plan.get(group)
            if rows is not None and (not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows)):
                issues.append(f"{key}.price_plan[{index}].{group}: 料金行が不正")

    has_30_minute_price = False

    def visit(value, path="price_plan"):
        nonlocal has_30_minute_price
        if isinstance(value, dict):
            for field, child in value.items():
                child_path = f"{path}.{field}"
                if COTE_PRICE_FIELD.search(field):
                    if child is None or (isinstance(child, str) and child.strip() in ("", "-", "ー", "－")):
                        continue
                    if isinstance(child, bool):
                        issues.append(f"{key}.{child_path}: 金額が boolean です")
                        continue
                    normalized = unicodedata.normalize("NFKC", str(child)).replace(",", "").strip()
                    if not re.fullmatch(r"\d+", normalized):
                        issues.append(f"{key}.{child_path}: 金額の形式が不正 ({child!r})")
                        continue
                    amount = int(normalized)
                    limit = 20000 if field.endswith("_30") else 100000
                    if amount > limit:
                        issues.append(f"{key}.{child_path}: 金額の上限を超えています ({amount})")
                        continue
                    if field.endswith("_30"):
                        has_30_minute_price = True
                elif isinstance(child, (dict, list)):
                    visit(child, child_path)
        elif isinstance(value, list):
            for index, child in enumerate(value):
                visit(child, f"{path}[{index}]")

    visit(plans)
    if not has_30_minute_price:
        issues.append(f"{key}: 30分料金がありません")
    if old:
        # 前回との比べは、今回取った時点で終わっていない期間どうしを、公式の期間の日付で突き合わせる。公式は終わった期間を落として
        # 返すので、並びの番号と全部の金額の数で比べると、正しい取得を「大量に欠落」で外す（cotedazur_periods.py）
        issues.extend(f"{key}: {text}" for text in cotedazur_periods.compare(item, old))


# メガビッグの金額のセルは、取得で数字だけにしたもの（カンマなし）か、その曜日は提供なしの「-」
MEGABIG_CELL = re.compile(r"^(?:\d{1,5}|-)$")
# ページは取れたが料金表がない・読めない店の記録（料金なし）。店数の減少に数えないよう、記録は残す
MEGABIG_MISSING = {"no-price-table", "no-slot-table", "not-found", "unreadable-shop"}


def _megabig_raw(item, old, key, issues):
    page = item.get("page")
    if page and (urlsplit(page).scheme != "https" or urlsplit(page).hostname != "megakara.jp"):
        issues.append(f"{key}: 料金ページ URL が異常")
    sections = item.get("sections")
    if "missing" in item:
        if item["missing"] not in MEGABIG_MISSING or sections != []:
            issues.append(f"{key}: 料金なしの記録が不正")
        return
    if not isinstance(sections, list) or not sections:
        issues.append(f"{key}: 料金表がありません")
        return
    skipped = item.get("skipped", [])
    if not isinstance(skipped, list) or any(not isinstance(entry, dict) or not isinstance(entry.get("reason"), str)
                                            or not isinstance(entry.get("note", ""), str)
                                            for entry in skipped):
        issues.append(f"{key}: 読めなかった表の記録が不正")
        skipped = []
    # 表の外の文（notices）とリンク（links）は取得が必ず書く（update_megabig.py）。変換は欄の無い店を読まない（C7-07）
    for field in ("notices", "links"):
        texts = item.get(field)
        if not isinstance(texts, list) or any(not isinstance(text, str) or len(text) > 2000 for text in texts):
            issues.append(f"{key}: {field} の形式が不正")
    # 読めずに捨てた表も数える（捨てた理由は skipped に残り、変換が警告に出す）
    before = len(old.get("sections") or []) + len(old.get("skipped") or []) if old and "missing" not in old else 0
    if before and len(sections) + len(skipped) < before * 0.6:
        issues.append(f"{key}: メガビッグの料金表が大量欠落")
    has_slot = False
    for i, section in enumerate(sections):
        if not isinstance(section, dict):
            issues.append(f"{key}: 料金セクションが不正")
            continue
        header, rows = section.get("header"), section.get("rows")
        if not isinstance(header, list) or len(header) < 2 or not isinstance(rows, list):
            issues.append(f"{key}.sections[{i}]: 表・ヘッダーの形式が変化")
            continue
        if any(not isinstance(value, str) for value in header):
            issues.append(f"{key}.sections[{i}]: 見出しの型が不正")
        if "30分" in unicodedata.normalize("NFKC", header[0]):
            has_slot = True
        if not rows:
            issues.append(f"{key}.sections[{i}]: 金額行がありません")
        for row in rows:
            if (not isinstance(row, list) or len(row) != len(header)
                    or any(not isinstance(value, str) for value in row)):
                issues.append(f"{key}.sections[{i}]: 金額の列数が見出しと一致しません")
                continue
            for value in row[1:]:
                if not MEGABIG_CELL.fullmatch(value) or (value != "-" and not 0 < int(value) <= 30000):
                    issues.append(f"{key}.sections[{i}]: 金額が不正 ({value!r})")
    if not has_slot:
        issues.append(f"{key}: 30分料金表がありません")


def _text(value, max_len):
    """空でもよい文字列。HTML や壊れた文字が紛れていないこと"""
    return (isinstance(value, str) and len(value) <= max_len and not NO_HTML.search(value)
            and "\ufffd" not in value and all(ord(char) >= 32 or char == "\n" for char in value))


def _utahiro_prices_of(bands) -> dict:
    """表の金額の文字を、位置（帯・コース・表・行・列）ごとの金額にする。金額に見えない文字は飛ばす"""
    values = {}
    for bi, band in enumerate(bands if isinstance(bands, list) else []):
        courses = band.get("courses") if isinstance(band, dict) else None
        for ci, course in enumerate(courses if isinstance(courses, list) else []):
            tables = course.get("tables") if isinstance(course, dict) else None
            for ti, table in enumerate(tables if isinstance(tables, list) else []):
                rows = table.get("rows") if isinstance(table, dict) else None
                for ri, row in enumerate(rows if isinstance(rows, list) else []):
                    for vi, text in enumerate(row[1:] if isinstance(row, list) else [], 1):
                        match = PRICE_TEXT.fullmatch(unicodedata.normalize("NFKC", str(text)).replace(" ", ""))
                        if match:
                            values[(bi, ci, ti, ri, vi)] = int(match[1].replace(",", ""))
    return values


def _utahiro_raw(item, old, key, issues):
    """歌広場の店のページから取った文字。意味（見出し・曜日・告知）は変換器が決まった形だけを読み、知らない形の店は
    配らないので、ここでは形と、HTML や料金に見えない巨大な金額が紛れていないかだけを見る。
    表がなくなった店（閉店や作りの変わったページ）も料金なしの記録として受け入れる（変換器が配らない）。"""
    if not key.startswith("uh-"):
        issues.append(f"{key}: 歌広場以外の料金情報")
        return
    page = item.get("page")
    parsed = urlsplit(page) if isinstance(page, str) else None
    if (not parsed or parsed.scheme != "https" or parsed.hostname != "www.utahiro.com"
            or not UTAHIRO_PAGE.fullmatch(parsed.path)):
        issues.append(f"{key}: 歌広場の店のページ URL が不正")
    if type(item.get("checked_at")) is not int or item["checked_at"] <= 0:
        issues.append(f"{key}: checked_at が不正")
    if not _text(item.get("hours"), 300):
        issues.append(f"{key}: 営業時間が不正")
    if item.get("missing") is not None and not _string(item.get("missing"), 200):
        issues.append(f"{key}: 料金表がない理由が不正")
    for field, limit in (("notices", 400), ("tail", 3000), ("extras", 200)):
        values = item.get(field)
        if not isinstance(values, list) or len(values) > 40 or any(not _string(value, limit) for value in values):
            issues.append(f"{key}: {field} が不正")
    bands = item.get("bands")
    if not isinstance(bands, list) or len(bands) > 10:
        issues.append(f"{key}: 料金表の帯が不正")
        return
    for bi, band in enumerate(bands):
        path = f"{key}.bands[{bi}]"
        if (not isinstance(band, dict) or not _string(band.get("label"), 80) or not isinstance(band.get("courses"), list)
                or not isinstance(band.get("images"), list) or any(not _string(src, 300) for src in band["images"])):
            issues.append(f"{path}: 帯の形式が不正")
            continue
        for ci, course in enumerate(band["courses"]):
            if not isinstance(course, dict) or not _string(course.get("name"), 80) or not isinstance(course.get("tables"), list):
                issues.append(f"{path}.courses[{ci}]: コースの形式が不正")
                continue
            for ti, table in enumerate(course["tables"]):
                where = f"{path}.courses[{ci}].tables[{ti}]"
                header = table.get("header") if isinstance(table, dict) else None
                rows = table.get("rows") if isinstance(table, dict) else None
                if (not isinstance(table, dict) or not _string(table.get("title"), 120)
                        or (header is not None and (not isinstance(header, list) or len(header) > 8
                                                    or any(not _text(cell, 120) for cell in header)))
                        or not isinstance(rows, list) or len(rows) > 12):
                    issues.append(f"{where}: 表の形式が不正")
                    continue
                for row in rows:
                    if not isinstance(row, list) or len(row) > 8 or any(not _text(cell, 60) for cell in row):
                        issues.append(f"{where}: 行の形式が不正")
    values = _utahiro_prices_of(bands)
    huge = sorted(position for position, amount in values.items() if amount > 30000)
    if huge:
        issues.append(f"{key}: 料金に見えない巨大な金額 {huge[0]}")
    if old:
        _price_delta(_utahiro_prices_of(old.get("bands")), values, key, issues)


def _utahiro_built(item, key, issues):
    """配る側の歌広場の店。金額は _generated が見る。アプリは week で開店・閉店を決めるので、その形も見る"""
    week = item.get("week")
    if (not isinstance(week, dict) or set(week) != WEEK_KEYS
            or any(not isinstance(value, list) or len(value) != 2 or any(type(x) is not int for x in value)
                   or not 0 <= value[0] < 1440 or not value[0] < value[1] <= value[0] + 1440 for value in week.values())):
        issues.append(f"{key}: 営業時間（week）が不正")


# カラオケ館の今の画像の印（ocr/plan.py）。sha256 か、画像がないときの印
KAN_LATEST_KEY = re.compile(r"[0-9a-f]{64}|missing|not-image")
# カラオケ館の読んだ画像の URL（店番号と画像の番号。ocr/plan.py の KAN_IMAGE_URL と同じ）
KAN_IMAGE_URL = re.compile(r"https://karaokekan\.net/shop2price/image/([0-9]+)/(0|[1-9][0-9]{0,8})")


def _ocr(item, old, key, issues):
    if item.get("chain") not in ("カラオケ館", "まねきねこ"):
        issues.append(f"{key}: OCR チェーンが不正")
    prefix = "kan-" if item.get("chain") == "カラオケ館" else "mn-"
    if not key.startswith(prefix):
        issues.append(f"{key}: OCR 店舗 ID とチェーンが不一致")
    reads = item.get("reads")
    if not isinstance(reads, list) or not 1 <= len(reads) <= 2:
        issues.append(f"{key}: OCR 回数が不正")
        return
    # カラオケ館は、公式の店ページが 30 分料金のタブに見せている画像を読む（2026-12-20。告知の画像のことがあり、表が無い）。
    # 表の無い読み取りは、変換（scripts/v3/kan.mjs の readNotice）が決まった 1 つの告知の文と 2 回の一致を確かめたときだけ使い、金額は出さない
    table_required = item.get("chain") != "カラオケ館"
    for read in reads:
        if not isinstance(read, str) or not 20 <= len(read) <= 200000 or (table_required and "<table" not in read.lower()):
            issues.append(f"{key}: OCR が料金表 HTML を返していません")
            break
    url = item.get("url")
    if item.get("chain") == "カラオケ館":
        found = KAN_IMAGE_URL.fullmatch(url) if isinstance(url, str) else None
        if not found or key != f"kan-{found.group(1)}":
            issues.append(f"{key}: OCR 取得元 URL がその店の料金の画像ではありません")
    if url and (urlsplit(url).scheme != "https" or urlsplit(url).hostname not in (
        "karaokekan.net", "karaokekan.jp", "www.karaokemanekineko.jp")):
        issues.append(f"{key}: OCR 取得元 URL が不正")
    # カラオケ館の最後に取れた画像の印と、それが読んだ画像と同じだと確かめた時刻（ocr/merge.py が書く）
    latest = item.get("latest_key")
    if latest is not None and (not isinstance(latest, str) or not KAN_LATEST_KEY.fullmatch(latest)):
        issues.append(f"{key}: OCR の今の画像の印が不正")
    verified = item.get("verified_at")
    if verified is not None and (type(verified) is not int or verified <= 0):
        issues.append(f"{key}: OCR の画像を確かめた時刻が不正")
    # カラオケ館の公式の店ページから読んだタブの画像の番号（2〜8 個。ocr/plan.py が読み、merge.py が書く。読めなかった店は tabs の代わりに error）
    page = item.get("page")
    if page is not None:
        ok = isinstance(page, dict) and set(page) in ({"checked_at", "tabs"}, {"checked_at", "tabs", "text"}, {"checked_at", "error"}) \
            and type(page["checked_at"]) is int and page["checked_at"] > 0 \
            and ("text" not in page or isinstance(page["text"], str) and 0 < len(page["text"]) <= 600)
        if ok and "tabs" in page:
            ok = (isinstance(page["tabs"], list) and 2 <= len(page["tabs"]) <= 8
                  and all(type(tab) is int and tab >= 0 for tab in page["tabs"]))
        elif ok:
            ok = isinstance(page["error"], str) and 0 < len(page["error"]) <= 600
        if not ok:
            issues.append(f"{key}: OCR の店ページの記録が不正")


def _generated(item, old, key, issues):
    if not isinstance(item, dict):
        issues.append(f"{key}: 変換済みレコードが不正")
        return
    values = {}
    for kind in ("regular", "solo"):
        if kind in item:
            for position, value in _price_values(item[kind], f"{key}.{kind}", issues, allow_sparse=True).items():
                values[(kind,) + position] = value
    if not any(v is not None for v in values.values()):
        issues.append(f"{key}: 配布する料金が空")
    if old:
        before = {}
        for kind in ("regular", "solo"):
            if kind in old:
                for position, value in _price_values(old[kind], f"{key}.old.{kind}", [], allow_sparse=True).items():
                    before[(kind,) + position] = value
        if before and len(values) < len(before) * 0.65:
            issues.append(f"{key}: 配布料金セルが大量に欠落")
        _price_delta(before, values, key, issues)


def _joyjoy_values(item):
    values = {}
    rates = item.get("rates", []) if isinstance(item, dict) else []
    if not isinstance(rates, list):
        return values
    for rate in rates:
        if not isinstance(rate, dict) or not isinstance(rate.get("windows"), list):
            continue
        for window in rate["windows"]:
            if isinstance(window, dict):
                values[(rate.get("period"), window.get("days", ""), window.get("hours", ""))] = window.get("minimum_yen")
    return values


def _joyjoy(item, old, key, issues, *, require_checked_at=False):
    if not isinstance(item, dict):
        issues.append(f"{key}: JOYJOY料金レコードが不正")
        return
    page = item.get("page")
    parsed = urlsplit(page) if isinstance(page, str) else None
    if (not _string(page, 900) or not parsed or parsed.scheme != "https"
            or parsed.hostname != "www.joyjoy.co.jp" or not parsed.path.startswith("/store/view/")):
        issues.append(f"{key}: JOYJOY公式店舗ページ URL が不正")
    checked = item.get("checked_at")
    if require_checked_at and (type(checked) is not int or checked <= 0):
        issues.append(f"{key}: checked_at が不正")
    rates = item.get("rates")
    withdrawn = item.get("withdrawn")
    # ページは取れたが料金を出せない店（料金なし）。前回の最低価格を残さない記録なので受け入れる
    if rates == [] and require_checked_at:
        if not _string(withdrawn, 200):
            issues.append(f"{key}: JOYJOY料金なしの理由が不正")
        return
    if withdrawn is not None:
        issues.append(f"{key}: 料金なしの理由があるのに料金があります")
    if not isinstance(rates, list) or len(rates) != 3:
        issues.append(f"{key}: JOYJOY料金区分が不正")
        return
    notices = item.get("notices", [])
    if not isinstance(notices, list) or len(notices) > 20 or any(
            not isinstance(notice, dict) or not _string(notice.get("text"), 200)
            or any(notice.get(side) is not None and not (isinstance(notice.get(side), str)
                                                       and JOYJOY_DAY.fullmatch(notice[side]))
                   for side in ("from", "until"))
            for notice in notices):
        issues.append(f"{key}: JOYJOY期間の告知の形式が不正")
    seen = set()
    values = {}
    for ri, rate in enumerate(rates):
        path = f"{key}.rates[{ri}]"
        if not isinstance(rate, dict):
            issues.append(f"{path}: 料金区分が不正")
            continue
        period = rate.get("period")
        if period not in ("daytime", "nighttime", "freetime") or period in seen:
            issues.append(f"{path}: 時間帯が不正または重複")
            continue
        seen.add(period)
        expected_unit = "per_person_per_freetime" if period == "freetime" else "per_person_30_minutes"
        if rate.get("unit") != expected_unit or rate.get("charge") != JOYJOY_CHARGES[period]:
            issues.append(f"{path}: 利用単位が不正")
        windows = rate.get("windows")
        if not isinstance(windows, list) or not 1 <= len(windows) <= 4:
            issues.append(f"{path}: 時間・曜日の行が不正")
            continue
        for wi, window in enumerate(windows):
            wp = f"{path}.windows[{wi}]"
            if not isinstance(window, dict) or not _string(window.get("hours"), 100):
                issues.append(f"{wp}: 時間帯が不正")
                continue
            if period == "freetime" and window.get("days") and not _string(window.get("days"), 100):
                issues.append(f"{wp}: 曜日区分が不正")
            amount = window.get("minimum_yen")
            low, high = JOYJOY_FREE_YEN if period == "freetime" else JOYJOY_SLOT_YEN
            if type(amount) is not int or not low <= amount <= high:
                issues.append(f"{wp}: 最低価格が不正 ({amount!r})")
            display = window.get("price_text")
            if not _string(display, 40):
                issues.append(f"{wp}: 公式価格表記が不正")
            else:
                match = MINIMUM_PRICE_TEXT.fullmatch(unicodedata.normalize("NFKC", display).replace(" ", ""))
                if not match or int(match[1].replace(",", "")) != amount:
                    issues.append(f"{wp}: 公式表記と最低価格が一致しません")
            values[(period, window.get("days", ""), window.get("hours", ""))] = amount
        included = rate.get("included", [])
        if not isinstance(included, list) or any(not isinstance(text, str) or not JOYJOY_INCLUDED.fullmatch(text)
                                                 for text in included):
            issues.append(f"{path}: 付帯サービスの説明が知らない文です")
    if seen != {"daytime", "nighttime", "freetime"}:
        issues.append(f"{key}: DAY・NIGHT・FREE TIMEのいずれかが欠落")
    if item.get("note") != JOYJOY_NOTE:
        issues.append(f"{key}: 公式料金の注記が知らない文です")
    if old:
        before = _joyjoy_values(old)
        _price_delta(before, values, key, issues)
        # _price_delta は 400 円を超える差でしか反応しないので、30 分 100〜300 円台の JOYJOY では倍・半分で見る
        for position in sorted(before.keys() & values.keys(), key=str):
            was, now = before[position], values[position]
            if type(was) is int and type(now) is int and was > 0 and not was / 2 <= now <= was * 2:
                issues.append(f"{key}: JOYJOY最低価格が前回から急に変わりました {was}円 → {now}円 ({position[0]})")
                break


def _validate_doc(name, current, previous, issues, *, allow_empty_old=False, built=False):
    # 配る側（build）は、変換が読まない店や長く確かめていない店を外すので空になってよい
    fresh = _records(current, name, allow_empty=built or name not in ("chains", "prices"))
    old = _records(previous, name, allow_empty=built or allow_empty_old or name in ("megabig_prices", "megabig", "cotedazur_prices", "cotedazur", "utahiro_prices", "utahiro"))
    held = QUARANTINE.get(name, {}) if not built else {}
    # 修復で外した店（この回の REPAIRED と、前の段階で隔離した店）と閉店した店は、減少に数えない
    left_out = (REPAIRED.get(name, set()) | set(held)) & set(old)
    counted_old = {key for key in old if not (CURRENT_SHOPS and name not in ("chains", "prices", "ocr")
                                              and key not in CURRENT_SHOPS)}
    old_count, fresh_count = len(counted_old), len(set(fresh) | (left_out & counted_old))
    # 取得の失敗は元データの店数で止める。配る側（build）の増減は、変換が読む店や、長く確かめていない店を
    # 外した結果なので止めない（0 店になって配らなかったチェーンもある）。異常な金額は店ごとの検査で止める
    if built:
        if old_count and (fresh_count < old_count * 0.5 or fresh_count > old_count * 1.25 + 10):
            WARNINGS.append(f"{name}: 配る店の数が大きく変わりました ({old_count} → {fresh_count})")
    elif not allow_empty_old and fresh_count < old_count * (0.95 if name != "ocr" else 0.90) and old_count - fresh_count > 2:
        issues.append(f"{name}: 店舗数が異常に減少 ({old_count} → {fresh_count})")
    # 隔離から戻る店は、増えた店に数えない（減少の側と同じ）。数えると、まとめて隔離した店が正しい取得で戻る日に元データが丸ごと
    # 前回に戻り、次の日も同じになって戻れない。戻る店も 1 店ずつの検査は通る
    grown = fresh_count - len((set(fresh) & set(held)) - set(old))
    if not built and old_count and not allow_empty_old and grown > old_count * 1.25 + 10:
        issues.append(f"{name}: 店舗数が異常に増加 ({old_count} → {grown})")
    changed = [key for key, value in fresh.items()
               if _meaning(value) != _meaning(old.get(key) if key in old else held.get(key))]
    if old_count > 50 and len(changed) > max(20, old_count * 0.35):
        # 年末の料金や月ごとの PDF の差し替えで全店が変わることがある。修復では店ごとの検査に任せる。
        # 比べる相手は最後に公開できたデータなので、止め続けると差は広がる一方になる
        message = f"{name}: 変更店舗が全体の35%を超えています ({len(changed)}/{old_count})"
        if REPAIR or built:
            WARNINGS.append(message)
        else:
            issues.append(message)
    if name == "maneki_prices":
        _maneki_hours(fresh, issues)
    if name == "chains":
        before = Counter(item.get("chain") for item in old.values())
        after = Counter(item.get("chain") for item in fresh.values())
        for group in PREFIX:
            if before[group] and after[group] < before[group] * 0.93 and before[group] - after[group] >= 3:
                issues.append(f"{name}: {group} の店舗数が7%以上減少 ({before[group]} → {after[group]})")
            if before[group] and after[group] > before[group] * 1.22 + 5:
                issues.append(f"{name}: {group} の店舗数が異常増加")
    for key in changed:
        item, was = fresh[key], (old.get(key) if key in old else held.get(key))
        if name == "chains":
            _location(item, key, issues, chain=True)
            if item.get("id") != key:
                issues.append(f"{key}: 店舗辞書キーと内部 ID が不一致")
            _identity(was, item, key, issues)
        elif name == "prices":
            _jankara(item, was, key, issues, quarantined=key not in old and key in held)
            _identity(was, item, key, issues)
        elif name == "chain_prices":
            if not key.startswith("be-"):
                issues.append(f"{key}: Big Echo 以外の料金情報")
            _bigecho_raw(item, was, key, issues)
        elif name == "maneki_prices":
            if not key.startswith("mn-"):
                issues.append(f"{key}: まねきねこ以外の料金情報")
            _maneki_raw(item, was, key, issues)
        elif name == "cotedazur_prices":
            _cotedazur_prices(item, was, key, issues)
        elif name == "cotedazur":
            _cotedazur_prices(item, was, key, issues)
            _generated(item, was, key, issues)
        elif name == "joysound_prices":
            if not key.startswith("js-"):
                issues.append(f"{key}: JOYSOUND 以外の料金情報")
            _joysound_raw(item, key, issues)
        elif name == "megabig_prices":
            if not key.startswith("mb-"): issues.append(f"{key}: メガビッグ以外の料金情報")
            _megabig_raw(item, was, key, issues)
        elif name == "ocr":
            _ocr(item, was, key, issues)
        elif name in ("banban_prices", "banban"):
            if not key.startswith("bb-"):
                issues.append(f"{key}: BanBan以外の料金情報")
            _generated(item, was, key, issues)
            for special in item.get("specials", []):
                if not isinstance(special, dict) or not _string(special.get("name"), 90) or not _string(special.get("eligible"), 90):
                    issues.append(f"{key}: 条件付きプランの形式が不正")
                    continue
                if type(special.get("stay_minutes")) is not int or not 30 <= special["stay_minutes"] <= 720:
                    issues.append(f"{key}: 条件付きプランの滞在時間が不正")
                days = special.get("days")
                if not isinstance(days, list) or len(days) != 4 or any(not isinstance(d, dict) or not _string(d.get("day")) or type(d.get("price")) is not int or not 100 <= d["price"] <= 30000 for d in days):
                    issues.append(f"{key}: 条件付きプランの日別料金が不正")
        elif name in ("joyjoy_prices", "joyjoy"):
            _joyjoy(item, was, key, issues, require_checked_at=(name == "joyjoy_prices"))
        elif name == "utahiro_prices":
            _utahiro_raw(item, was, key, issues)
        elif name == "utahiro":
            _generated(item, was, key, issues)
            _utahiro_built(item, key, issues)
        else:
            _generated(item, was, key, issues)
    return fresh, len(changed)


def _tag(issues, start, source):
    """issues[start:] がどの元データの異常かを ISSUE_SOURCES に記録する。記録のない異常は None"""
    ISSUE_SOURCES.extend([None] * (start - len(ISSUE_SOURCES)))
    ISSUE_SOURCES.extend([source] * (len(issues) - start))


def run_validation(reference: str, stage: str) -> tuple[list[str], list[str]]:
    issues, summary = [], []
    ISSUE_SOURCES.clear()
    WARNINGS.clear()
    CURRENT_SHOPS.clear()
    raw = {}
    for name, file in RAW.items():
        if name in OPTIONAL_RAW and not (ROOT / file).exists():
            current = {"schema_version": 1, "updated_at": 0, "shops": {}}
        else:
            current = _json_bytes((ROOT / file).read_bytes(), file)
        missing_base = name in ("joyjoy_prices", "joysound_prices", "cotedazur_prices", "banban_prices", "megabig_prices",
                                "utahiro_prices") and _missing_at_reference(reference, file)
        previous = ({"schema_version": 1, "updated_at": 0, "shops": {}} if missing_base
                    else _json_bytes(_old_bytes(reference, file), f"{reference}:{file}"))
        start = len(issues)
        raw[name], changes = _validate_doc(name, current, previous, issues, allow_empty_old=missing_base)
        if name == "chains":
            CURRENT_SHOPS.clear()
            CURRENT_SHOPS.update(raw[name])
        _tag(issues, start, name)
        summary.append(f"{name}: {len(raw[name])} 件 (変更 {changes} 件)")
    known = raw["chains"]
    start = len(issues)
    for kind, group in (("chain_prices", "ビッグエコー"), ("maneki_prices", "まねきねこ"),
                         ("megabig_prices", "メガビッグ"), ("joysound_prices", "JOYSOUND"),
                         ("cotedazur_prices", "コート・ダジュール"), ("banban_prices", "BanBan")):
        for key in raw[kind]:
            if kind in ("joysound_prices", "cotedazur_prices", "banban_prices") and (key not in known or known[key].get("chain") != group):
                issues.append(f"{kind}/{key}: 店舗一覧にない JOYSOUND 料金レコード")
            elif key in known and known[key].get("chain") != group:
                issues.append(f"{kind}/{key}: 店舗一覧とチェーンが矛盾")
            elif key not in known and key not in _records(_json_bytes(_old_bytes(reference, RAW[kind]), RAW[kind]), kind):
                issues.append(f"{kind}/{key}: 店舗一覧にない新規料金レコード")
        _tag(issues, start, kind)
        start = len(issues)
    for key, row in raw["ocr"].items():
        if key in known and known[key].get("chain") != row.get("chain"):
            issues.append(f"ocr/{key}: 店舗一覧とチェーンが矛盾")
    _tag(issues, start, "ocr")
    start = len(issues)
    for key, row in raw["joyjoy_prices"].items():
        if not key.startswith("jj-") or key not in known or known[key].get("chain") != "JOYJOY":
            issues.append(f"joyjoy_prices/{key}: 店舗一覧にないJOYJOY店舗")
        elif known[key].get("url") != row.get("page"):
            issues.append(f"joyjoy_prices/{key}: 料金表URLが店舗一覧と一致しません")
    _tag(issues, start, "joyjoy_prices")
    start = len(issues)
    for key, row in raw["utahiro_prices"].items():
        if not key.startswith("uh-") or key not in known or known[key].get("chain") != "歌広場":
            issues.append(f"utahiro_prices/{key}: 店舗一覧にない歌広場の店")
        elif known[key].get("url") != row.get("page"):
            issues.append(f"utahiro_prices/{key}: 料金表URLが店舗一覧と一致しません")
    _tag(issues, start, "utahiro_prices")
    if stage == "full":
        for name, file in BUILT.items():
            if name in ("chains", "jankara"):
                continue  # raw と同一: 既に検査済み
            old_file = f"dist/{name}.json.xz"
            if name == "round1" and not (ROOT / file).exists():
                if not _missing_at_reference(reference, old_file):
                    issues.append("round1: 以前の配信データが突然消えています")
                continue
            current = _json_bytes((ROOT / file).read_bytes(), file)
            # 配れる店が 0 の回は publish.py が dist の xz を消すので、どのチェーンでも比較元がないことがある
            missing_base = name not in ("chains", "jankara") and _missing_at_reference(reference, old_file)
            if missing_base:
                previous = {"schema_version": 1, "updated_at": 0, "shops": {}}
            else:
                try:
                    previous = _json_bytes(lzma.decompress(_old_bytes(reference, old_file)),
                                           f"{reference}:{old_file}")
                except lzma.LZMAError as exc:
                    raise DataRejected(f"{name}: 前回の公開 XZ が読み取れません") from exc
            start = len(issues)
            fresh, changes = _validate_doc(name, current, previous, issues, allow_empty_old=missing_base, built=True)
            chain = {"bigecho": "ビッグエコー", "maneki": "まねきねこ", "kan": "カラオケ館", "megabig": "メガビッグ",
                     "joyjoy": "JOYJOY", "joysound": "JOYSOUND", "cotedazur": "コート・ダジュール", "banban": "BanBan", "round1": "ROUND1",
                     "utahiro": "歌広場"}[name]
            for key, item in fresh.items():
                if key not in known or known[key].get("chain") != chain:
                    if key not in _records(previous, name, allow_empty=missing_base):
                        issues.append(f"build/{name}/{key}: 店舗一覧に存在しない店舗の料金")
                if name == "joysound":
                    expected = raw["joysound_prices"].get(key, {}).get("sections")
                    if item.get("source_rates") != expected:
                        issues.append(f"build/{name}/{key}: 配布元の全料金行が一致しません")
            _tag(issues, start, SOURCE_OF_BUILD.get(name))
            summary.append(f"build/{name}: {len(fresh)} 件 (変更 {changes} 件)")
        # Removing a source or unexpectedly losing a major part of the published
        # dataset must be stopped, even if the raw shop count stayed constant.
    _tag(issues, len(issues), None)
    CURRENT_SHOPS.clear()  # この検査の中だけで使う
    return issues, summary


def _issue_key(issue: str, source: str, records: dict) -> str | None:
    """「be-0473: …」「build/maneki/mn-x: …」「cd-1.price_plan[0]: …」から店の ID を取り出す。店でなければ None"""
    head = issue.split(": ", 1)[0]
    for part in reversed(head.split("/")):
        key = re.split(r"[.\[]", part, maxsplit=1)[0]
        if key in records:
            return key
    return None


def _keep_site_stop(path: Path, current: bytes, restored: bytes) -> None:
    """丸ごと前回に戻した元データに、いまの版の「公式サイトに止められた記録」（最上位の stopped。site_stop.py）を残す。

    戻すと記録が消え、次の回にまた取りに行ってしまう（止められた回数も 1 からになる）。記録が無い・形が違うときは何もしない。"""
    import site_stop  # scripts/ にある。修復のときだけ使う
    try:
        record = site_stop.read(json.loads(current).get("stopped"))
        doc = json.loads(restored)
    except (ValueError, AttributeError):
        return
    if record is None or not isinstance(doc, dict) or doc.get("stopped") == record:
        return
    # 欄の順は保存のときと同じ（stopped は shops の前）
    kept = {key: value for key, value in doc.items() if key not in ("stopped", "shops")}
    _write_doc(path, {**kept, "stopped": record, **({"shops": doc["shops"]} if "shops" in doc else {})}, restored)


def _write_doc(path: Path, doc: dict, original: bytes) -> None:
    payload = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    if original.endswith(b"\n"):
        payload += "\n"
    path.write_text(payload, encoding="utf-8", newline="")


# 修復で元データを丸ごと前回に戻した元データと、その知らせの文（この実行の中）。店に結び付かない異常で丸ごと戻すと、
# その元データ（chains なら全チェーンの店の一覧）が今回まったく進まないので、::warning:: ではなく ::error:: で知らせる
REVERTED: dict[str, str] = {}
# 隔離した店ごとの、隔離を始めた日時（quarantine.json の since。元データの名前 → ID → epoch 秒）。
# 隔離の状態（数・7 日を超えた店）は seen.quarantine_overview で数え、知らせは monitor_freshness.py の出力にする。
# 知らせたことを覚えておく記録（以前の notice）は書かない（refresh と OCR が別々に書くと git rebase がぶつかる。FIXOPS-05）
QUARANTINE_SINCE: dict[str, dict[str, int]] = {}
SEEN_PATH = "source/seen.json"
# 店の一覧（chains.json）の ID の元データでないもの。ジャンカラ（prices）の番号と OCR（ocr）は一覧の ID ではない
NOT_LISTED = ("chains", "prices", "ocr")
# 隔離した店のうち、店の一覧（chains.json）から消えた店（元データの名前 → ID の組。quarantine.json の unlisted に記録を置く）。
# 記録は消さない（一時的に一覧から抜けた店が戻ったとき、比べる記録の無い新しい店として壊れた表を受け入れないため。
# G1-ops-04・G2-ops-04）。隔離の数・古さ（monitor_freshness.py は sources だけを数える）には数えない（閉店した店で
# 知らせが続かないように。FIXOPS-09）。一覧に戻ったら sources に戻す。検査は QUARANTINE（両方）と比べる
QUARANTINE_UNLISTED: dict[str, set] = {}


def _now() -> int:
    import time  # この部分（修復・隔離の知らせ）だけで使う

    return int(time.time())


def repair(reference: str, issues: list[str]) -> list[str]:
    """異常のあった店を元データから外し、店に結び付かない異常はその元データを比較元に戻す。

    外した店に、最後に検査を通った記録があれば隔離する（QUARANTINE。quarantine.json）。隔離した店は、取り直すたびに
    その記録と比べるので、公式の表が本当に変わった店（表を減らした店など）でも同じ異常でまた外され、自動では戻らない
    （壊れた取得を正しい変化として受け入れない。ジャンカラも、隔離した店は、隔離した記録と期間タブが違う取得・期間を
    決められない取得でも必ず比べる。_jankara の quarantined。r9 の G2-02 の直し）。隔離が 7 日を超えた店は monitor_freshness.py が出力（quarantine_*）に
    出し、ワークフローが別の issue で知らせるので、人が公式の表を確かめて受け入れる（README の「隔離した店」）。
    隔離した店も取得の日時（seen.json）は残し、3 日に 1 回の周期で取り直す（毎回「新しい店」として取らない。各取得
    スクリプトの force は記録のある店だけに効く。ジャンカラは元データにある店だけを選ぶので、隔離した店は週 1 回の全店の回で取る）。最後に検査を通った記録の無い店（新しい店）は、日時を消して次の回に取り直す。
    元データを戻したチェーンは確認日時が進まないので、publish.py が 14 日後に金額を配るのをやめる。店の一覧（chains）を
    戻したときは、取り直しの時刻（seen の lists.chains）は進めたままにし（戻すと翌日また一覧を取り直し、公式サイトへの
    取得が増える）、一覧を受け入れた日時（lists.chains_accepted）を比較元の値に戻す。monitor_freshness.py がその古さで知らせる。
    """
    import seen as seen_state  # scripts/ にある。修復のときだけ使う

    seen_path = ROOT / SEEN_PATH
    state = seen_state.load(seen_path)
    original_state = json.dumps(state, sort_keys=True)
    baseline_seen, baseline_lists = {}, {}
    shown = subprocess.run(["git", "show", f"{reference}:{SEEN_PATH}"], cwd=ROOT, capture_output=True)
    if not shown.returncode:
        try:
            baseline = json.loads(shown.stdout)
            baseline_seen, baseline_lists = baseline.get("files", {}), baseline.get("lists", {})
        except (ValueError, AttributeError):
            baseline_seen, baseline_lists = {}, {}
    if not isinstance(baseline_lists, dict):
        baseline_lists = {}
    drops: dict[str, set] = {}
    reverts: set[str] = set()
    actions = []
    now = _now()
    for issue, source in zip(issues, ISSUE_SOURCES):
        if source is None or source not in RAW:
            continue
        file = RAW[source]
        doc = _json_bytes((ROOT / file).read_bytes(), file)
        key = _issue_key(issue, source, _records(doc, source, allow_empty=True))
        if key is None and _issue_key(issue, source, dict.fromkeys(REPAIRED.get(source, ()))) is not None:
            continue  # 前の回で外した店の、変換し直す前の配信側の異常
        if key is None:
            reverts.add(source)
        else:
            drops.setdefault(source, set()).add(key)
    for source in sorted(reverts):
        file = RAW[source]
        if _missing_at_reference(reference, file):
            continue
        current_bytes = (ROOT / file).read_bytes()
        restored = _old_bytes(reference, file)
        (ROOT / file).write_bytes(restored)
        _keep_site_stop(ROOT / file, current_bytes, restored)
        if file in state["files"]:
            state["files"][file] = baseline_seen.get(file, {})
        if source == "chains":
            accepted = baseline_lists.get(seen_state.LIST_ACCEPTED)
            if type(accepted) is int:
                state["lists"][seen_state.LIST_ACCEPTED] = accepted
            else:
                state["lists"].pop(seen_state.LIST_ACCEPTED, None)
            # 戻した取り直しを、後の段（full は別のプロセス）や翌日の検査が受け入れたことにしないよう残す
            if type(state["lists"].get("chains")) is int:
                state["lists"][seen_state.LIST_REJECTED] = state["lists"]["chains"]
            text = ("chains: 店に結び付かない異常があるので、店の一覧（chains.json）全体を前回に戻しました。全チェーンの"
                    "店の増減が今回は反映されません。次の取り直しは 6 日後です（公式サイトへの取得を増やさないため早めません）。"
                    "上の異常を確かめてください")
        else:
            text = (f"{source}: 店に結び付かない異常があるので、元データ全体を前回に戻しました（今回はこの元データが"
                    "更新されません。上の異常を確かめてください）")
        REVERTED[source] = text
        actions.append(text)
    for source, keys in drops.items():
        if source in reverts:
            continue
        path = ROOT / RAW[source]
        original = path.read_bytes()
        doc = json.loads(original)
        if isinstance(doc["shops"], dict):
            doc["shops"] = {k: v for k, v in doc["shops"].items() if k not in keys}
        else:
            doc["shops"] = [item for item in doc["shops"] if str(item.get("id")) not in keys]
        _write_doc(path, doc, original)
        REPAIRED.setdefault(source, set()).update(keys)
        # 最後に検査を通った記録を残す。翌日戻ってきた店は、これと比べてから配る
        if not _missing_at_reference(reference, RAW[source]):
            good = _records(_json_bytes(_old_bytes(reference, RAW[source]), RAW[source]), source, allow_empty=True)
            for key in keys:
                if key in good and key not in QUARANTINE.get(source, {}):
                    QUARANTINE.setdefault(source, {})[key] = good[key]
                    QUARANTINE_SINCE.setdefault(source, {})[key] = now
        block = state["files"].get(RAW[source])
        if block is not None:
            for key in keys:
                if key not in QUARANTINE.get(source, {}):
                    block.pop(key, None)  # 比べる記録の無い店は、次の回に新しい店として取り直す
        actions.append(f"{source}: {len(keys)} 店を今回は配りません ({', '.join(sorted(keys)[:10])})")
    if json.dumps(state, sort_keys=True) != original_state:
        seen_state.save(state, seen_path)
    return actions


def load_quarantine() -> None:
    """quarantine.json の sources・unlisted・since を読む（以前の版が書いた notice は読まず、次に書くときに消える）。
    unlisted の記録も QUARANTINE に入れる（一覧に戻って取り直した店を、この記録と比べる）"""
    QUARANTINE.clear()
    QUARANTINE_SINCE.clear()
    QUARANTINE_UNLISTED.clear()
    path = ROOT / QUARANTINE_FILE
    if path.exists():
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            QUARANTINE.update({k: dict(v) for k, v in doc.get("sources", {}).items() if isinstance(v, dict)})
            for source, block in (doc.get("unlisted") or {}).items():
                if isinstance(block, dict):
                    held = QUARANTINE.setdefault(source, {})
                    keys = {key for key in block if key not in held}
                    held.update({key: block[key] for key in keys})
                    if keys:
                        QUARANTINE_UNLISTED[source] = keys
                    elif not held:
                        QUARANTINE.pop(source)
            for source, block in (doc.get("since") or {}).items():
                if isinstance(block, dict):
                    QUARANTINE_SINCE[source] = {k: t for k, t in block.items() if type(t) is int and t > 0}
        except (ValueError, AttributeError):
            pass


def _quarantined_since(source: str, key: str, now: int) -> int:
    """隔離の起点（seen.quarantine_start。since の無い古い隔離は、最後に検査を通った記録の確認日時）"""
    import seen as seen_state

    return seen_state.quarantine_start(QUARANTINE.get(source, {}).get(key), QUARANTINE_SINCE.get(source, {}).get(key), now)


def _quarantine_listed() -> dict:
    """隔離のうち、店の一覧から消えた店（QUARANTINE_UNLISTED）を除いたもの（quarantine.json の sources。数・古さを数える）"""
    parts = {source: {key: record for key, record in block.items() if key not in QUARANTINE_UNLISTED.get(source, ())}
             for source, block in QUARANTINE.items()}
    return {source: block for source, block in parts.items() if block}


def quarantine_summary(now: int) -> str:
    """隔離の数・いちばん古い隔離の起点・7 日を超えた店の数の 1 行（毎回出す。知らせにはしない）。店の一覧から消えた店は
    数えず、数だけ添える"""
    import seen as seen_state

    text = seen_state.quarantine_summary(seen_state.quarantine_overview(_quarantine_listed(), QUARANTINE_SINCE, now))
    unlisted = sum(len(keys) for keys in QUARANTINE_UNLISTED.values())
    if unlisted:
        text += f"。店の一覧に無い店の記録: {unlisted} 店（数えない。一覧に戻ったら比べる）"
    return text


def prune_quarantine() -> list[str]:
    """検査を通って配られた店（元データに戻った店）を隔離から外す。店の一覧（chains.json）から消えた店は、記録を残したまま
    QUARANTINE_UNLISTED に分け（隔離の数・古さに数えない）、一覧に戻った店は分けるのをやめる。今回新しく一覧から消えた店を
    「名前/ID」で返す。一覧が空か読めないときは、前回の分け方のまま"""
    try:
        listed = set(_records(_json_bytes((ROOT / RAW["chains"]).read_bytes(), RAW["chains"]), "chains", allow_empty=True))
    except (DataRejected, OSError, ValueError, KeyError, TypeError, AttributeError):
        listed = set()
    moved = []
    for source in list(QUARANTINE):
        if source not in RAW:
            QUARANTINE.pop(source)
            QUARANTINE_UNLISTED.pop(source, None)
            continue
        current = _records(_json_bytes((ROOT / RAW[source]).read_bytes(), RAW[source]), source, allow_empty=True)
        for key in [key for key in QUARANTINE[source] if key in current]:
            QUARANTINE[source].pop(key)
        before = QUARANTINE_UNLISTED.get(source, set()) & set(QUARANTINE[source])
        if source in NOT_LISTED:
            gone = set()
        elif listed:
            gone = {key for key in QUARANTINE[source] if key not in listed}
            moved.extend(f"{source}/{key}" for key in sorted(gone - before))
        else:
            gone = before
        if gone:
            QUARANTINE_UNLISTED[source] = gone
        else:
            QUARANTINE_UNLISTED.pop(source, None)
        if not QUARANTINE[source]:
            QUARANTINE.pop(source)
    for source in [source for source in QUARANTINE_UNLISTED if source not in QUARANTINE]:
        QUARANTINE_UNLISTED.pop(source)
    return moved


def save_quarantine(now: int | None = None) -> None:
    """配られた店を隔離から外し、一覧から消えた店を分けて（prune_quarantine）、sources・unlisted・since を書く。
    since の無い古い隔離は、起点（最後に検査を通った記録の確認日時）を since に書いて、次からはその値を使う"""
    now = _now() if now is None else now
    prune_quarantine()
    since = {source: {key: _quarantined_since(source, key, now) for key in sorted(block)}
             for source, block in sorted(QUARANTINE.items())}
    QUARANTINE_SINCE.clear()
    QUARANTINE_SINCE.update(since)
    path = ROOT / QUARANTINE_FILE
    if QUARANTINE or path.exists():
        doc = {"schema_version": 1, "sources": _quarantine_listed()}
        unlisted = {source: {key: QUARANTINE[source][key] for key in sorted(keys)}
                    for source, keys in sorted(QUARANTINE_UNLISTED.items()) if keys}
        if unlisted:
            doc["unlisted"] = unlisted
        if since:
            doc["since"] = since
        payload = json.dumps(doc, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        if not path.exists() or path.read_text(encoding="utf-8") != payload:
            path.write_text(payload, encoding="utf-8", newline="")


def record_list_acceptance(reference: str) -> None:
    """この実行で店の一覧を取り直し（lists.chains が比較元より新しい）、chains.json を前回に戻さずに検査を通ったら、
    受け入れた日時（lists.chains_accepted）を残す。monitor_freshness.py が、これが古すぎると知らせる（ICRITIC-01）。
    取り直しを戻した回（この実行か、同じ実行の前の段。lists.chains_rejected）と、取り直していない回（翌日・OCR の実行）は
    受け入れたことにしない。"""
    import seen as seen_state

    path = ROOT / SEEN_PATH
    if "chains" in REVERTED or not path.exists():
        return
    state = seen_state.load(path)
    done = state["lists"].get("chains", 0)
    shown = subprocess.run(["git", "show", f"{reference}:{SEEN_PATH}"], cwd=ROOT, capture_output=True)
    try:
        before = json.loads(shown.stdout).get("lists", {}).get("chains", 0) if not shown.returncode else 0
    except (ValueError, AttributeError):
        before = 0
    if type(before) is not int:
        before = 0
    if (done > before and done != state["lists"].get(seen_state.LIST_REJECTED)
            and done > state["lists"].get(seen_state.LIST_ACCEPTED, 0)):
        state["lists"][seen_state.LIST_ACCEPTED] = done
        seen_state.save(state, path)


# ---- v3（build/v3/*.jsonl。publish_v3 の前に確かめる。v2 の検査は上のまま変えない） ----
#
# 何を止めるか（料金を推測しない・誤った金額を出すより出さない、が基準。SPEC 2.4）:
# - 店ごとの異常（lib の行の検査に通らない・金額が範囲の外・期間の年が遠すぎる）: --repair ならその店だけ
#   status unknown にして配る（金額を出さない側に倒す）。修復なしなら止める。
#   「期間の年が遠すぎる」は、変換が足した「注意する幅」の期間（_v3_caution_period。POLICIES.md 4.1）には掛けない
# - 前回の項目を残すのは、新しい本体が作れなかった・信用できない名前だけ（どれも、必須の common・chains・jankara でも
#   任意の名前でも同じ扱い。--repair のとき。SPEC 2.4 の P2）。その名前だけ前回の項目を残し（publish_v3 が残して ::error::
#   で知らせる。v3=partial）、ほかの名前は公開する。残した項目は fresh が進まないので、端末は確認から 14 日で古いと判定する。
#   前回の公開にその名前が無ければ、任意の名前は載せない、必須の名前は v3 の公開を止める（前回の v3 が残る）。修復なしなら止める:
#   - 変換の失敗（build/v3/convert.json の failed。例外・時間切れ・出力なし。本体が無い）
#   - 形の誤り（決まった書き方にできない・見出し・id の型や並び・common や chains の誤り。店ごとに不明へ置き換えられない。
#     publish_v3 が残す）。店を外した後に組み直せない・検査に通らないときも同じ
#   - 行の数の急な減り（V3_COUNT_DROP。店が一覧から消えた）。行は元データの店（か店の一覧）ごとに 1 行なので、元データの検査
#     （店の数の減りは 5〜10% で止める）を通った後に大きく減るのは変換の誤り。chains は、chains.json から外したチェーンの行を
#     前回の数に数えない（配信をやめたチェーン。PIPE2-02）。正しく減ったのに残り続ける名前は、運用者が V3_ACCEPT_DROP（名前を
#     コンマで区切る。refresh.yml を手で動かすときの入力）でその回だけ受け入れる
#   残した項目の名前は build/v3/hold.json に書き、publish_v3 が読む。
# - 新しい本体が作れて形の検査に通った名前は、そのまま公開する（前回の項目に差し替えない）。不明の店は不明のまま配る。
#   前回の項目を残すと、新しい告知が出た店（特に、新しい告知の書き方で変換が店ごとに conversion_error・unreadable にした店）に
#   前回の通常料金を出し続けてしまうため（特別期間に通常料金を出さない）。崩れは知らせる（alerts。v3=partial）:
#   - 異常な店が多い（V3_REPAIR_LIMIT 超え）。この検査が外す店と、変換が書く時点で conversion_error に置き換えた店
#     （writeLines。M1SILENT-01）を合わせて数える。外す店は店ごとに不明にして公開する
#   - 金額なしへの崩れ（_v3_price_alerts）: 金額のある店（と決まった理由で金額の無い店。V3_EXPECTED_UNKNOWN。金額のある店が
#     1 店以上あるときだけ数える）が 0、または v2 の公開（dist/manifest.json の count。5 店以上のとき）の半分未満。
#   - 金額のある店の数が前回の公開から大きく変わった（V3_PRICED_SWING。前回金額のあった店の今の理由の内訳を書く）
#   - 金額のある店の数が、最後に正常だった公開（dist/v3/price_watch.json）の半分未満のまま（前回の公開がすでに崩れた
#     2 回目以降も知らせ続ける。data-3）
#   知らせの文の「主な理由」は、前回金額のあった店の今の理由（崩れが続く回は最後に正常だった公開より増えた理由、どちらも
#   無ければ決まった理由でない金額の無い店）で書く（V3_PERIOD_UNKNOWN・_v3_collapse_by_period。前回を残すかの判断には
#   使わない）。崩れの知らせは ::error::（partial）。主な理由が期間・告知で、前回も同じ原因で崩れていた回だけ ::warning::
#   （ok）に下げる（方針どおり公開した意図した不明。data-4）。壊れが主な理由なら直るまで毎回 ::error::（壊れと決めた回に
#   増えた壊れの理由の店が半分を下回るまで。期間の崩れが終わった後も続ける。_v3_watch_name の「壊れのまま」）。
#   最初の公開（前回の項目が無い）で必須の名前に金額のある店が 0 なら、v3 を公開しない（原因を問わない）。
# - 変換の一覧（convert_v3.mjs の CONVERTERS）から外した名前は build/v3 に無く、変換の失敗にも無い。意図して配信をやめた
#   ものとして、上の関門に掛けず manifest から外れる（端末から消える。P3）。
# - ほかの知らせ: 規則・祝日の一覧の根拠の期限が過ぎた・近い（IFAIL-04。過ぎると common.mjs が規則を unknown にするが、
#   それだけでは誰にも知らされない）。
# - 行の数の大きな増え: 注意（::warning::）。
V3_BUILD = "build/v3"
V3_DIST = "dist/v3"
# 単位料金の上限（未満）を 30 分あたりで。単位の長さに比例させる（v2 の scripts/plausible.mjs の 30 分 2000 円未満と同じ）
V3_UNIT_YEN_PER_30 = 2000
# フリータイム・パックの 1 人 1 回の [下限, 上限)（v2 の plausible.mjs と同じ）
V3_FREE_YEN = (100, 10000)
# 料金（fees）の金額の上限（未満）
V3_FEE_YEN = {"person_visit": 5000, "person_unit": 2000, "room_visit": 30000}
V3_HINT_YEN = 10000
# 期間の始まりが今日からこの日数より先なら、年の読み違いとみなす（近い日付を翌年に読むと 366 日を超える）
V3_PERIOD_AHEAD_DAYS = 366
# 変換が足す「注意する幅」の期間（scripts/v3/lib.mjs の addCautionPeriods。公式に日付の無い「GW・お盆などは料金が違う」の店。
# POLICIES.md 4.1）は、読み取った日付ではない。読んだ年の前の年・その年・次の年の幅と、その先の終わりなしの不明を足すので、
# 今日から 366 日より先に始まるのが正しい。label で見分ける（lib.mjs の CAUTION_TAIL_LABEL と「（公式に日付なし）」。試験が食い違いを見張る）。
# 通すのは不明にするだけの期間（table が "?"・reason が period_unknown）に限る
V3_CAUTION_LABEL_SUFFIX = "（公式に日付なし）"
V3_CAUTION_TAIL_LABEL = "注意する時期の先（取り直すまで不明）"
# 行の数がこの割合より減り、かつこの行数以上減ったら止める
V3_COUNT_DROP = (0.85, 5)
# 金額のある店の数の変化で知らせる（前回が V3_WATCH_LEAST 店以上のとき）。最後に正常だった公開との比べも同じ割合（減りだけ）
V3_PRICED_SWING = (0.5, 1.5)
V3_WATCH_LEAST = 10
# 金額のある店が何回かに分けて減るのを見逃さないための高水位（状態の peak）を持つ日数（OPS-02）。この日数の間は、
# いちばん多かった正常な回の数とも比べる。過ぎたら今の数に置き直す（本当に店が減ったときに、知らせが続かないように）
V3_WATCH_PEAK_DAYS = 14
# 崩れの知らせの状態（SPEC 2.4。dist/v3 に置き、v3 の公開と同じコミットに入る。失敗した回は push_data.sh の restore_v3 が
# 前回のまま戻す）。名前ごとに、最後に正常だった公開（good: 日・金額のある店の数・金額の無い店の理由ごとの数）と、
# 続いている金額なしへの崩れ（collapse: 主な原因 period・broken、始まった日、検査の回数）。端末は読まない
V3_WATCH_FILE = "price_watch.json"
# 行の数の急な減りの関門をその回だけ外す名前（コンマ区切り。運用者が正しい減少を受け入れるとき）
V3_ACCEPT_DROP_ENV = "V3_ACCEPT_DROP"
# 1 つの名前で店ごとに外す数の上限: max(この数, 行の数 × この割合)
V3_REPAIR_LIMIT = (10, 0.25)
# 金額のある店（と決まった理由で金額の無い店）が v2 の公開の店数のこの割合より少なければ知らせる（v2 がこの店数以上のとき）
V3_PRICED_FLOOR = (0.5, 5)
# 決まった理由で金額の無い店の理由（金額なしへの崩れに数えない）。period_undatable・unreadable・conversion_error などは数える
V3_EXPECTED_UNKNOWN = frozenset({"period_no_table", "contact_only", "price_hint_only", "closed", "tax_excluded"})
# 金額なしへの崩れの知らせの文で「主な理由」を書くための分け方（SPEC 2.4 の P2。この一覧はここ 1 か所で持つ）。
# 期間・告知による不明: 変換が「料金の変わる期間・注記の告知があるが、料金を決められない」と判断した店の理由。
# それ以外の理由（conversion_error・unreadable・not_collected・implausible・理由なし など）は壊れによる不明。
# どちらでも新しい本体をそのまま公開する（前回の項目に差し替えない）。分け方は知らせの文だけに使う。
V3_PERIOD_UNKNOWN = frozenset({"period_undatable", "notice_unclear", "period_no_table"})
# 崩れの主な理由を数えるときだけ、期間・告知に入れる理由。contact_only は、まねきねこ・カラオケ館・ビッグエコーでは「期間の料金は
# 店舗に問い合わせ」の告知で付き、期間の始まりに金額のある店がまとめてこれに変わる。壊れと数えると、告知のたびに ::error:: になる
V3_PERIOD_CAUSE = V3_PERIOD_UNKNOWN | {"contact_only"}
# 崩れが続く間・終わる回に、最後に正常だった公開では壊れの理由でなかった店が、この数（max(店数, 行の数 × 割合)）以上
# 壊れの理由になっていれば、::warning:: に下げず、閉じない（崩れの内訳は期間・告知の店が多数のままで、壊れが埋もれるため）
V3_NEW_BROKEN = (3, 0.05)
# 端末が店の金額を古い（stale）とみなす日数（SPEC 6.1 の stale_days の初期値）。前回の項目を残すときの知らせに書く
V3_STALE_DAYS = 14
# 規則・祝日の一覧の根拠の期限がこの日数以内なら知らせる
V3_POLICY_NOTICE_DAYS = 30
V3_POLICIES = "data/v3/policies.json"
# build/v3 の、前回の項目を残す名前の記録（publish_v3.py の CONVERT_FILE・HOLD_FILE と同じ）
V3_CONVERT_FILE = "convert.json"
V3_HOLD_FILE = "hold.json"
V3_INFO_FIELDS = ("name", "url", "prefecture", "address", "lat", "lng", "access", "closed")
V3_ROW_ERROR = re.compile(r"^(\d+) 行目（id .*?） ")


class V3Report:
    """v3 の検査の結果。fatal があれば v3 を公開しない。"""

    def __init__(self):
        self.fatal: list[str] = []        # v3 の公開を止める
        self.deferred: list[str] = []     # publish_v3 が前回の項目を残す名前の異常（--repair のとき）
        self.held: dict[str, str] = {}    # 名前 → 理由。publish_v3 が前回の項目を残す（hold.json に書く）
        self.alerts: list[str] = []       # 止めないが知らせる（::error:: で出し、v3=partial になる）
        self.warnings: list[str] = []
        self.summary: list[str] = []
        self.repaired: dict[str, dict] = {}  # 名前 → {id: (reason, 理由の文)}


def _v3_modules():
    """scripts/v3/format.py と publish_v3.py（lib.mjs の検査を node で動かす部品）を読む。"""
    folder = str(ROOT / "scripts" / "v3")
    if folder not in sys.path:
        sys.path.insert(0, folder)
    import format as v3format  # noqa: E402  scripts/v3/format.py
    import publish_v3  # noqa: E402
    return v3format, publish_v3


def _v3_today(text: str | None) -> date:
    if text:
        return date.fromisoformat(text)
    from datetime import datetime, timedelta, timezone
    return datetime.now(timezone(timedelta(hours=9))).date()


def _v3_previous(reference: str) -> dict | None:
    """比較元の git ref で公開されていた v3。{"manifest": …, "bodies": 名前 → Body を返す関数}。無ければ None。"""
    path = f"{V3_DIST}/manifest.json"
    if _missing_at_reference(reference, path):
        return None
    try:
        manifest = json.loads(_old_bytes(reference, path))
        files = manifest["files"]
    except (ValueError, KeyError, TypeError) as error:
        raise DataRejected(f"比較元 {reference}:{path} を読めません（{error}）") from None
    v3format, _ = _v3_modules()
    cache: dict = {}

    def body(name: str):
        if name not in cache:
            entry = files.get(name) or {}
            try:
                data = _old_bytes(reference, f"{V3_DIST}/f/{name}.{entry['seq']}.jsonl.xz")
                cache[name] = v3format.load(data, name, sha256=entry.get("sha256"), size=entry.get("size"))
            except (DataRejected, KeyError, TypeError, v3format.FormatError):
                cache[name] = None
        return cache[name]

    return {"manifest": manifest, "body": body}


def _v3_cells(values, path: str, low: int, high: int, problems: list[str]) -> None:
    for i, value in enumerate(values):
        if isinstance(value, int) and not isinstance(value, bool) and not low <= value < high:
            problems.append(f"{path}[{i}] {value} 円（{low}〜{high - 1} 円の外）")


def _v3_caution_period(period) -> bool:
    """変換が足した「注意する幅」の期間か（日付を読み取った期間ではないので、始まりが先すぎるかの検査に掛けない）。"""
    label = period.get("label") if isinstance(period, dict) else None
    return (isinstance(label, str) and period.get("table") == "?" and period.get("reason") == "period_unknown"
            and (label == V3_CAUTION_TAIL_LABEL or label.endswith(V3_CAUTION_LABEL_SUFFIX)))


def _v3_row_problems(row: dict, today: date) -> list[tuple[str, str]]:
    """料金の 1 行の、金額の範囲と期間の形の異常。[(理由のコード, 文)]。"""
    found: list[tuple[str, str]] = []
    hint = row.get("price_hint")
    if isinstance(hint, dict) and isinstance(hint.get("min"), int) and not 0 <= hint["min"] < V3_HINT_YEN:
        found.append(("implausible", f"price_hint {hint['min']} 円"))
    if row.get("status") != "priced":
        return found
    amounts: list[str] = []
    for ti, table in enumerate(row.get("tables") or []):
        for pi, plan in enumerate(table.get("plans") or []):
            where = f"tables[{ti}].plans[{pi}]（{plan.get('name')}）"
            if plan.get("kind") == "unit":
                high = V3_UNIT_YEN_PER_30 * int(plan.get("unit") or 30) // 30
                first_high = V3_UNIT_YEN_PER_30 * int(plan.get("first_minutes") or 30) // 30
                for ri, item in enumerate(plan.get("rows") or []):
                    _v3_cells(item.get("prices") or [], f"{where}.rows[{ri}].prices", 0, high, amounts)
                    _v3_cells(item.get("first") or [], f"{where}.rows[{ri}].first", 0, first_high, amounts)
            else:
                for ri, item in enumerate(plan.get("rows") or []):
                    _v3_cells(item.get("prices") or [], f"{where}.rows[{ri}].prices", *V3_FREE_YEN, amounts)
    for fi, fee in enumerate(row.get("fees") or []):
        amount, high = fee.get("amount"), V3_FEE_YEN.get(fee.get("per"), V3_FEE_YEN["person_visit"])
        if isinstance(amount, int) and not isinstance(amount, bool) and not 0 <= amount < high:
            amounts.append(f"fees[{fi}] {amount} 円（0〜{high - 1} 円の外）")
    if amounts:
        found.append(("implausible", f"不自然な金額: {'、'.join(amounts[:3])}"))
    latest = today.toordinal() + V3_PERIOD_AHEAD_DAYS
    for part in ("regular", "solo"):
        schedule = (row.get("schedule") or {}).get(part)
        for pi, period in enumerate(schedule.get("periods") or [] if isinstance(schedule, dict) else []):
            start = period.get("from")
            try:
                ahead = isinstance(start, str) and date.fromisoformat(start).toordinal() > latest
            except ValueError:
                ahead = False  # 実在しない日付は lib の検査が誤りにする
            if ahead and not _v3_caution_period(period):
                found.append(("period_undatable",
                              f"schedule.{part}.periods[{pi}] の始まり {start} が今日から {V3_PERIOD_AHEAD_DAYS} 日より先（年の読み違いの疑い）"))
                break
    return found


def _v3_unknown_row(name: str, row: dict, reason: str, message: str) -> dict:
    fixed = {"id": row["id"], "status": "unknown", "reason": reason,
             "detail": (f"validate_data: {message}")[:200]}
    if name == "jankara":  # ジャンカラの行は店の情報が必須（SPEC 5.2）
        fixed.update({key: row[key] for key in V3_INFO_FIELDS if key in row})
    return fixed


def _v3_converter_errors(rows: list) -> list[int]:
    """変換が書く時点で conversion_error に置き換えた店の行の位置（この検査が書いた validate_data: の行は除く）。"""
    return [index for index, row in enumerate(rows)
            if row.get("status") == "unknown" and row.get("reason") == "conversion_error"
            and not str(row.get("detail") or "").startswith("validate_data:")]


def _v3_chains_in_source(root: Path) -> set | None:
    """chains.json に今あるチェーンの名前。読めなければ None（前回の行を全部数える）。"""
    try:
        shops = json.loads((root / "chains.json").read_text(encoding="utf-8")).get("shops")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(shops, list):
        return None
    return {shop.get("chain") for shop in shops if isinstance(shop, dict) and isinstance(shop.get("chain"), str)}


def _v3_never_priced(rows: list, good_priced) -> bool:
    """もともと金額を配っていない名前（JOYJOY＝公式が最低料金の目安だけ、JOYSOUND 直営＝店に問い合わせ）か。

    金額のある店が 0 で、最後に正常だった公開（状態のファイルの good）にも金額のある店が無く、金額の無い店のほとんどが
    決まった理由（V3_EXPECTED_UNKNOWN）のとき。崩れではないので知らせない（2026-12-02 の最初の公開で、この 2 つが
    毎回 ::error:: になり、実行が毎回「失敗」と表示された）。金額のある店が 1 店でもあった名前は、今までどおり崩れとして知らせる。"""
    if _v3_int(good_priced) or any(row.get("status") == "priced" for row in rows):
        return False
    odd = sum(1 for row in rows if not (row.get("status") == "unknown" and row.get("reason") in V3_EXPECTED_UNKNOWN))
    return odd <= len(rows) // 20


def _v3_price_alerts(name: str, rows: list, v2_count, good_priced=None) -> list[str]:
    """チェーン全体が金額なしに崩れた・v2 の公開より大きく少ない（M1SILENT-01）。前日の公開とは比べない。
    知らせるだけ（前回の項目は残さない。SPEC 2.4 の P2）。原因の文は呼ぶ側が _v3_collapse_cause で足す。"""
    if not rows:
        return []
    if _v3_never_priced(rows, good_priced):
        return []
    priced = sum(1 for row in rows if row.get("status") == "priced")
    # data-3: 決まった理由の店を使える店に数えるのは、その名前に金額のある店が 1 店以上あるときだけ（0 なら崩れ。
    # period_no_table の多いビッグエコーで、金額のある店が全部 unreadable になったのを見逃さない）
    usable = priced + (sum(1 for row in rows if row.get("status") == "unknown"
                           and row.get("reason") in V3_EXPECTED_UNKNOWN) if priced else 0)
    if usable == 0:
        reasons = Counter(str(row.get("reason")) for row in rows)
        shown = "、".join(f"{reason} {count}" for reason, count in reasons.most_common(3))
        return [f"v3/{name}: 金額のある店がありません（{len(rows)} 店すべて不明。{shown}）"]
    ratio, least = V3_PRICED_FLOOR
    if isinstance(v2_count, int) and not isinstance(v2_count, bool) and v2_count >= least and usable < v2_count * ratio:
        return [f"v3/{name}: 金額のある店が v2 の公開より大きく少ない（{usable} / v2 {v2_count} 店）。"
                f"数は決まった理由で金額の無い店を含み、金額ありは {priced} 店"]
    return []


def _v3_lost_rows(rows: list, before: list | None) -> list | None:
    """前回の本体で金額のあった店のうち、今回金額の無い店の行。前回の本体が無ければ None。"""
    if before is None:
        return None
    was = {row.get("id") for row in before if row.get("status") == "priced"}
    return [row for row in rows if row.get("status") != "priced" and row.get("id") in was]


def _v3_int(value) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0


def _v3_unpriced_pool(rows: list, before: list | None = None, baseline: dict | None = None) -> tuple[list, str]:
    """崩れの主な理由を数える店（reason だけを見る）と、その説明。次の順で最初に店のあるもの:
    1. 前回の本体（before）で金額のあった店のうち、今回金額の無い店（もともと不明の店を数えない）
    2. 最後に正常だった公開（状態のファイルの good。baseline）の理由ごとの店の数より増えた分（前回の公開がすでに崩れた
       2 回目以降。呼ぶ側は崩れが続いているとき before を渡さない）
    3. 金額の無い店のうち、決まった理由（V3_EXPECTED_UNKNOWN）でない店（data-3: もともと period_no_table の多い
       ビッグエコーで、壊れを期間・告知と書かない）。そういう店が無ければ金額の無い店全体"""
    lost = _v3_lost_rows(rows, before)
    if lost:
        return lost, f"前回金額のあった店のうち今回金額の無い {len(lost)} 店"
    unpriced = [row for row in rows if row.get("status") != "priced"]
    known = baseline.get("unknown") if isinstance(baseline, dict) else None
    if isinstance(known, dict):
        now = Counter(str(row.get("reason")) for row in unpriced)
        grown = [{"reason": reason} for reason, count in sorted(now.items())
                 for _ in range(count - _v3_int(known.get(reason)))]
        if grown:
            return grown, f"最後に正常だった公開（{baseline.get('day')}）より増えた金額の無い {len(grown)} 店"
    notable = [row for row in unpriced if row.get("reason") not in V3_EXPECTED_UNKNOWN]
    if notable and len(notable) < len(unpriced):
        return notable, (f"金額の無い店のうち決まった理由（{'・'.join(sorted(V3_EXPECTED_UNKNOWN))}）でない "
                         f"{len(notable)} 店")
    return unpriced, f"金額の無い {len(unpriced)} 店"


def _v3_collapse_by_period(rows: list, before: list | None = None,
                           baseline: dict | None = None) -> tuple[bool, int, int]:
    """金額なしへの崩れの主な理由が、期間・告知による不明（V3_PERIOD_CAUSE）か。知らせの文と、知らせを ::error:: に
    するか ::warning:: に下げるか（_v3_watch_name）に使う（前回の項目を残すかの判断には使わない。SPEC 2.4 の P2）。
    (主な理由が期間・告知か, 期間・告知の理由の店の数, 数えた店の数) を返す。数える店は _v3_unpriced_pool。
    その半分以上が期間・告知の理由なら、主な理由は期間・告知。"""
    pool, _ = _v3_unpriced_pool(rows, before, baseline)
    period = sum(1 for row in pool if row.get("reason") in V3_PERIOD_CAUSE)
    return bool(pool) and period * 2 >= len(pool), period, len(pool)


def _v3_collapse_cause(rows: list, before: list | None = None, baseline: dict | None = None) -> str:
    """知らせの文の「主な理由」（POLICY-04: 期間・告知のときに「壊れ」と書かない）。"""
    by_period, period, _ = _v3_collapse_by_period(rows, before, baseline)
    pool, group = _v3_unpriced_pool(rows, before, baseline)
    shown = "、".join(f"{reason} {count}" for reason, count in
                     Counter(str(row.get("reason")) for row in pool).most_common(4))
    detail = f"{group}のうち期間・告知の理由（{'・'.join(sorted(V3_PERIOD_CAUSE))}）が {period} 店。内訳: {shown}"
    if by_period:
        return f"主な理由は期間・告知による不明（{detail}）。特別期間の告知で料金を決められない店です"
    return f"主な理由は壊れによる不明（{detail}）。変換か元データの崩れを疑ってください"


def _v3_read_watch(path: Path, report: V3Report) -> dict:
    """崩れの知らせの状態（SPEC 2.4）の names。無ければ空。読めなければ空にして ::warning:: で知らせる（崩れていれば
    1 回目として ::error:: になる。安全側）。"""
    if not path.exists():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        names = doc.get("names")
        if doc.get("format") != 1 or not isinstance(names, dict):
            raise ValueError("format が 1 でないか、names が表ではありません")
    except (OSError, ValueError, AttributeError) as error:
        report.warnings.append(f"v3: {V3_DIST}/{V3_WATCH_FILE} を読めないので、前回までの金額の無い状態を知らないものとして"
                               f"数えます（{error}）。金額なしへの崩れがあれば 1 回目として ::error:: で知らせます")
        return {}
    return {name: entry for name, entry in names.items() if isinstance(entry, dict)}


def _v3_watch_day(text) -> date | None:
    try:
        return date.fromisoformat(text) if isinstance(text, str) else None
    except ValueError:
        return None


def _v3_watch_good(entry) -> dict | None:
    """最後に正常だった公開（day・priced・unknown）。形が違えば None。"""
    good = entry.get("good") if isinstance(entry, dict) else None
    if not (isinstance(good, dict) and _v3_watch_day(good.get("day")) and isinstance(good.get("priced"), int)
            and not isinstance(good.get("priced"), bool) and good["priced"] >= 0 and isinstance(good.get("unknown"), dict)):
        return None
    return good


def _v3_watch_peak(entry, today: date) -> dict | None:
    """直近 V3_WATCH_PEAK_DAYS 日の、正常な回でいちばん多かった金額のある店の数（day・priced）。形が違う・古ければ None。"""
    peak = entry.get("peak") if isinstance(entry, dict) else None
    if not isinstance(peak, dict) or not _v3_int(peak.get("priced")):
        return None
    day = _v3_watch_day(peak.get("day"))
    if day is None or not 0 <= (today - day).days <= V3_WATCH_PEAK_DAYS:
        return None
    ids = peak.get("broken_ids")  # 金額のある店が少ない名前だけ（_v3_small_drop）
    if isinstance(ids, list) and all(isinstance(i, (int, str)) for i in ids):
        return {"day": peak["day"], "priced": peak["priced"], "broken_ids": ids}
    return {"day": peak["day"], "priced": peak["priced"]}


def _v3_watch_collapse(entry) -> dict | None:
    """続いている金額なしへの崩れ（cause・since・runs）。形が違えば None（1 回目として扱う）。"""
    collapse = entry.get("collapse") if isinstance(entry, dict) else None
    if not (isinstance(collapse, dict) and collapse.get("cause") in ("period", "broken")
            and _v3_watch_day(collapse.get("since")) and _v3_int(collapse.get("runs"))):
        return None
    return collapse


def _v3_broken_reason(reason) -> bool:
    """壊れの理由か（期間・告知の理由 V3_PERIOD_UNKNOWN でも、決まった理由 V3_EXPECTED_UNKNOWN でもない）"""
    return reason not in V3_PERIOD_UNKNOWN and reason not in V3_EXPECTED_UNKNOWN


def _v3_broken_excess(rows: list, good: dict | None) -> int:
    """壊れの理由で金額の無い店のうち、最後に正常だった公開（good）より増えた分（G1-ops-01）。

    ふだんから壊れの理由で不明の店（ビッグエコーの unreadable 18 店、まねきねこの 353 店など。good.unknown に入っている）を
    数えると、新しく壊れた店が直っても「壊れのまま」が解けない。good の無い名前は全部を数える。"""
    now = sum(1 for row in rows if row.get("status") != "priced" and _v3_broken_reason(row.get("reason")))
    if not good:
        return now
    base = sum(_v3_int(count) for reason, count in good["unknown"].items() if _v3_broken_reason(reason))
    return max(0, now - base)


def _v3_broken_phrase(excess: int, held: int, good: dict | None) -> str:
    """「壊れのまま」の知らせの文の中身（数は excess と、壊れと決めた回の数 held）"""
    where = f"最後に正常だった公開（{good['day']}）のあとに {excess} 店増えたままです" if good else f"{excess} 店残っています"
    return f"壊れの理由の店が{where}。壊れと決めた回は {held} 店"


def _v3_broken_ids(rows: list) -> list:
    return [row.get("id") for row in rows if row.get("status") != "priced" and _v3_broken_reason(row.get("reason"))]


def _v3_with_broken_ids(good: dict | None, rows: list, before: list | None) -> dict | None:
    """good に、その時点で壊れの理由だった店の id（broken_ids）を足す。店数の差し引きでは、前から unreadable の店が告知の理由へ
    移った分だけ新しい壊れが隠れるので、店ごとに見分ける。id の無い古い状態は、前回の公開で壊れの理由だった店で埋める
    （前回が正常な回なら同じもの。崩れの途中なら一部で、足りない数は _v3_new_broken が見る）。"""
    if good is None:
        return None
    ids = good.get("broken_ids")
    if not (isinstance(ids, list) and all(isinstance(i, (int, str)) for i in ids)):
        ids = _v3_broken_ids(before if before is not None else rows)
    return {**good, "broken_ids": ids}


def _v3_new_broken(rows: list, before: list | None, good: dict | None, priced: int) -> int:
    """最後に正常だった公開（good）では壊れの理由でなかったのに、今は壊れの理由で金額の無い店の数。
    good の broken_ids が店数（unknown の合計）に足りない古い状態では、残りの店がどれか分からない。告知が終わると金額のある店と
    一緒に戻るはずなので、足りない数のうち、いま金額のある店の数までだけを差し引く。good が無ければ前回の公開と比べる。"""
    ids = _v3_broken_ids(rows)
    if good is None:
        return len(set(ids) - set(_v3_broken_ids(before))) if before is not None else 0
    known = set(good["broken_ids"])
    base = sum(_v3_int(count) for reason, count in good["unknown"].items() if _v3_broken_reason(reason))
    fresh = sum(1 for ident in ids if ident not in known)
    return max(_v3_broken_excess(rows, good), fresh - min(max(0, base - len(known)), priced))


def _v3_many_broken(rows: list, count: int) -> bool:
    return count >= max(V3_NEW_BROKEN[0], int(len(rows) * V3_NEW_BROKEN[1]))


def _v3_small_drop(name: str, rows: list, priced: int, good: dict | None, peak: dict | None) -> list[str]:
    """金額のある店が V3_WATCH_LEAST 未満の名前の崩れ。最後に正常だった公開か高水位（何回かに分けて減った場合）の半分以下で、
    減った数の半分以上を、その回のあとに壊れの理由になった店が占めるとき（割合だけでは 1 店の閉店でも鳴る。告知・閉店で
    減った回は知らせない）。0 店は _v3_price_alerts が知らせる。"""
    for label, was in (("最後に正常だった公開", good), (f"直近 {V3_WATCH_PEAK_DAYS} 日でいちばん多かった公開", peak)):
        if was is None or "broken_ids" not in was or not 0 < was["priced"] < V3_WATCH_LEAST:
            continue
        lost = was["priced"] - priced
        fresh = sum(1 for ident in _v3_broken_ids(rows) if ident not in was["broken_ids"])
        if lost * 2 >= was["priced"] and fresh * 2 >= lost:
            return [f"v3/{name}: 金額のある店が、{label}（{was['day']}）から壊れで大きく減っています（{was['priced']} → {priced}）"]
    return []


def _v3_returning(old, today: date) -> dict | None:
    """崩れが閉じた回に、崩れの前より少ない店しか戻っていなかった名前の、閉じた日（day）と崩れの前の good。V3_WATCH_PEAK_DAYS 日まで。
    この間、崩れの前の店数までの増えは期間の終わりの続きとして ::warning:: にし、残りの店がまとめて壊れたら崩れを開き直す。"""
    entry = old.get("returning") if isinstance(old, dict) else None
    good, day = _v3_watch_good(entry), _v3_watch_day(entry.get("day")) if isinstance(entry, dict) else None
    if good is None or day is None or not 0 <= (today - day).days <= V3_WATCH_PEAK_DAYS:
        return None
    return {"day": entry["day"], "good": good}


def _v3_watch_name(report: V3Report, name: str, rows: list, before_rows: list | None, messages: list[str],
                   swing: tuple[str, bool] | None, old, today: date) -> dict:
    """前回の項目を残さない料金の名前の、金額なしへの崩れの知らせ（P2。data-3・data-4）と、この名前の新しい状態。

    崩れは、_v3_price_alerts の知らせ・金額のある店の数の前回の公開からの大きな減り・最後に正常だった公開（状態の good）
    からの大きな減り（前回の公開がすでに崩れた 2 回目以降も知らせ続けるため）のどれか。崩れの無い回を「正常」として
    good を書き直し、崩れが続く間は good を変えない。知らせは ::error::（alerts。partial）。ただし主な理由が期間・告知で、
    前回も同じ原因で崩れていた（状態の collapse）回は ::warning::（warnings。ok）に下げる（方針どおり公開した意図した
    不明で、特別期間の間ずっと続く）。壊れが主な理由なら、直るまで毎回 ::error::。文には何日続いているかを書く。

    「壊れのまま」（FIXOPS-01・G1-ops-01・G2-ops-01）: 壊れが主な理由と決めた回に、壊れの理由の店のうち good のあとに増えた分
    （_v3_new_broken。店の id で見分ける）を collapse.broken に残す。その後は、増えた分が collapse.broken の半分以上ある間は、累積の内訳が
    期間・告知に戻っても、期間の崩れが終わって金額のある店が戻っても、kind=broken のまま ::error:: を出す（期間の崩れが
    終わった回も collapse を閉じず、good を置き直さない）。半分を下回り、V3_NEW_BROKEN の数にも届かなくなったら、崩れが続いて
    いれば ::warning::（period）に、終わっていれば閉じて good を置き直す。増えた分が V3_NEW_BROKEN の数以上なら、内訳が
    期間・告知でも壊れと決める（毎日少しずつ壊れても、前回との差でなく good との差で数えるので埋もれない）。
    日数では解かない（直すか、正しい変化なら状態のファイルを人が直す）。"""
    priced = sum(1 for row in rows if row.get("status") == "priced")
    good = _v3_with_broken_ids(_v3_watch_good(old), rows, before_rows)
    active = _v3_watch_collapse(old)
    peak = _v3_watch_peak(old, today)
    held_broken = _v3_int(active.get("broken")) if active and active.get("cause") == "broken" else 0
    returning = _v3_returning(old, today) if active is None else None
    if returning:
        was = _v3_with_broken_ids(returning["good"], rows, before_rows)
        if _v3_many_broken(rows, _v3_new_broken(rows, before_rows, was, priced)):
            # 半分ほど戻って閉じたあとに残りの店が壊れた。閉じた回の good と比べると気づけないので、崩れの前の good で開き直す
            good, active = was, {"cause": "broken", "since": today.isoformat(), "runs": 0}
    fresh_broken = _v3_new_broken(rows, before_rows, good, priced)
    many_broken = _v3_many_broken(rows, fresh_broken)
    excess = max(_v3_broken_excess(rows, good), fresh_broken)
    collapse = list(messages)
    rise = None
    if swing is not None:
        if swing[1]:
            collapse.insert(0, swing[0])
        else:
            rise = swing[0]
    if not collapse and good and good["priced"] >= V3_WATCH_LEAST and priced < good["priced"] * V3_PRICED_SWING[0]:
        collapse.append(f"v3/{name}: 金額のある店が、最後に正常だった公開（{good['day']}）から大きく減ったままです"
                        f"（{good['priced']} → {priced}）")
    # 何回かに分けて減った場合（毎回、前回の半分は残る）: 直近の高水位の半分を下回ったら崩れとして知らせる（OPS-02）
    if (not collapse and peak and peak["priced"] >= V3_WATCH_LEAST and (not good or peak["priced"] > good["priced"])
            and priced < peak["priced"] * V3_PRICED_SWING[0]):
        collapse.append(f"v3/{name}: 金額のある店が、直近 {V3_WATCH_PEAK_DAYS} 日でいちばん多かった公開（{peak['day']}）から"
                        f"何回かに分けて大きく減りました（{peak['priced']} → {priced}）")
    if not collapse:
        collapse.extend(_v3_small_drop(name, rows, priced, good, peak))
    if not collapse and active and (many_broken or (held_broken and excess * 2 >= held_broken)):
        # G2-ops-01: 金額のある店は戻った（期間の崩れが終わった）が、壊れと決めた回に壊れた店がまだ半分以上残っている。
        # 閉じて good を置き直すと、壊れた店を含む数が正常になり、二度と知らせない。閉じずに壊れのまま知らせ続ける。
        # 期間の終わりの回に、戻らずにまとめて壊れた店（many_broken）も同じ
        since, runs = active["since"], active["runs"] + 1
        days = max(1, (today - date.fromisoformat(since)).days + 1)
        report.alerts.append(
            f"v3/{name}: 金額のある店は戻りましたが（金額あり {priced} 店）、{_v3_broken_phrase(excess, max(excess, held_broken), good)}。"
            f"変換か元データの崩れを疑ってください。金額の無い状態は {days} 日目（{since} から。{runs} 回目の検査）。"
            "壊れた店が半分を下回り、まとまった数でなくなるまで、この知らせを続けます")
        state = {"collapse": {"cause": "broken", "since": since, "runs": runs, "last": today.isoformat(),
                              "broken": max(excess, held_broken)}}
        if good:
            state["good"] = good
        if peak:
            state["peak"] = peak
        return state
    if not collapse:
        if rise and active:
            report.warnings.append(f"{rise}。{active['since']} から続いた金額の無い状態から戻りました")
        elif rise and returning and priced <= returning["good"]["priced"]:
            report.warnings.append(f"{rise}。{returning['day']} に終わった金額の無い状態の前（{returning['good']['priced']} 店）へ戻る途中です")
        elif rise:
            report.alerts.append(f"{rise}。前回の項目は残さず、新しい本体をそのまま公開します")
        elif active:
            report.warnings.append(f"v3/{name}: {active['since']} から続いた金額の無い状態から戻りました（金額あり {priced} 店）")
        unknown = Counter(str(row.get("reason")) for row in rows if row.get("status") != "priced")
        counts = {"priced": priced, "unknown": dict(sorted(unknown.items()))}
        # 数が前の正常な回と同じなら、日付を進めない（状態のファイルが毎日変わって、中身の変わらない日にもコミットができるのを避ける）。
        # day は「この数になった最初の正常な回の日」
        # 高水位: 今回が同じか多ければ今回に置き直す。少なければ、期限（V3_WATCH_PEAK_DAYS）までは前の高水位を持ち続ける
        high = peak if peak and peak["priced"] > priced else {"day": today.isoformat(), "priced": priced}
        if peak and peak["priced"] == priced:
            high = peak  # 同じ数なら日付を進めない（下の good と同じ理由）
        ids = _v3_broken_ids(rows)
        state = {"good": {"day": today.isoformat(), **counts, "broken_ids": ids}}
        if good and not active and {"priced": good.get("priced"), "unknown": good.get("unknown")} == counts:
            state = {"good": {"day": good["day"], **counts, "broken_ids": ids}}
        if high["priced"] >= V3_WATCH_LEAST:
            state["peak"] = high
        elif high["priced"]:  # 少ない名前は、減った数のうち壊れた店を数えて比べる（_v3_small_drop）ので、id も持つ
            state["peak"] = {**high, "broken_ids": ids if high["priced"] == priced else high.get("broken_ids", ids)}
        if active and good and priced < good["priced"]:
            state["returning"] = {"day": today.isoformat(), "good": good}
        elif not active and returning and priced < returning["good"]["priced"]:
            state["returning"] = returning
        return state
    # 崩れが続いている回は、前回の公開（すでに崩れた本体）と比べず、最後に正常だった公開と比べて主な理由を決める。
    # ただし、崩れが続いている間に、前回の公開から金額のある店がさらに大きく減った回（swing）は、新しく金額を失った店だけで
    # 主な理由を決め直す（OPS-01: 期間・告知の崩れの間に残りの店が壊れても、::warning:: に埋もれさせない）
    fresh_drop = active is not None and swing is not None and swing[1] and before_rows is not None
    before = before_rows if (not active or fresh_drop) else None
    baseline = None if fresh_drop else good
    by_period = _v3_collapse_by_period(rows, before, baseline)[0]
    cause = _v3_collapse_cause(rows, before, baseline)
    kind = "period" if by_period else "broken"
    # 壊れが主な理由と決めた回のあとは、壊れの理由（期間・告知・決まった理由でない不明）の店が減るまで、壊れのままにする。
    # 壊れた翌日は、前回の公開がもう崩れていて新しい大きな減り（swing）が出ないので、累積の内訳（期間・告知が多数）に戻って
    # ::warning:: に下がり、壊れた店が残ったまま知らせが閉じていた（FIXOPS-01）。数えるのは、最後に正常だった公開より増えた
    # 壊れの理由の店（excess。ふだんからある unreadable などを数えると、直っても解けない。G1-ops-01）。
    # 決めた回の数（collapse.broken）の半分を下回ったら戻す
    if kind == "period" and held_broken and excess * 2 >= held_broken:
        kind = "broken"
        cause = f"主な理由は壊れによる不明（{_v3_broken_phrase(excess, held_broken, good)}）。変換か元データの崩れを疑ってください"
    since = active["since"] if active else today.isoformat()
    runs = active["runs"] + 1 if active else 1
    days = max(1, (today - date.fromisoformat(since)).days + 1)
    span = f"金額の無い状態は {days} 日目（{since} から。{runs} 回目の検査）"
    # 壊れが直って期間・告知の崩れだけが残った回（repaired）も、同じ崩れの続きとして ::warning:: にする
    repaired = bool(held_broken) and excess * 2 < held_broken
    # 壊れと記録したのに、増えた壊れの理由の店が無かった（broken が 0。内訳が決まった理由の店だった）回のあとも同じ扱い。
    # 今も good より増えた壊れの理由の店があれば下げない
    repaired = repaired or (not held_broken and not excess and active is not None and active["cause"] == "broken")
    if kind == "period" and many_broken:
        kind = "broken"
        cause += (f"。ただし{'最後に正常だった公開' if good else '前回の公開'}のあとに壊れの理由になった店が {fresh_broken} 店あります。"
                  "変換か元データの崩れを疑ってください")
    repeat = active is not None and kind == "period" and (active["cause"] == "period" or repaired)
    for message in collapse:
        text = f"{message}。{cause}。{span}。前回の項目は残さず、新しい本体（不明の店は不明のまま）をそのまま公開します"
        if repeat:
            report.warnings.append(f"{text}。前回も同じ原因（期間・告知）だったので、2 回目からは ::warning:: で知らせます")
        else:
            report.alerts.append(text)
    state = {"collapse": {"cause": kind, "since": since, "runs": runs, "last": today.isoformat()}}
    if kind == "broken":
        # 壊れと決めた回の、good より増えた壊れの理由の店の数（続く回は、多いほうを持ち続ける）
        state["collapse"]["broken"] = max(excess, held_broken)
    if good:
        state["good"] = good
    if peak:
        state["peak"] = peak
    return state


def _v3_write_watch(path: Path, names: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps({"format": 1, "names": names}, ensure_ascii=False, sort_keys=True, indent=1) + "\n",
                    encoding="utf-8", newline="\n")
    temp.replace(path)


def _v3_kept_note(entry, today: date) -> str:
    """前回の項目を残すときの知らせ（何日前に確かめた項目か、この間の告知は反映されていないこと）。"""
    checked_at = entry.get("checked_at") if isinstance(entry, dict) else None
    if not isinstance(checked_at, int) or isinstance(checked_at, bool) or checked_at <= 0:
        return (f"。残す項目は確認日時が分からず、この間に出た告知・料金の変更は反映されていません"
                f"（端末は確認から {V3_STALE_DAYS} 日で古いと判定します）")
    from datetime import datetime, timedelta, timezone
    days = (today - datetime.fromtimestamp(checked_at, timezone(timedelta(hours=9))).date()).days
    return (f"。残す項目は {days} 日前に確かめたもので、この間に出た告知・料金の変更は反映されていません"
            f"（端末は確認から {V3_STALE_DAYS} 日で古いと判定します）")


def _v3_v2_counts(root: Path) -> dict:
    """v2 の公開（dist/manifest.json）の名前 → 店数。読めなければ空（比べない）。"""
    try:
        files = json.loads((root / "dist" / "manifest.json").read_text(encoding="utf-8")).get("files")
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(files, dict):
        return {}
    return {name: entry.get("count") for name, entry in files.items() if isinstance(entry, dict)}


def _v3_expiry(label: str, text, today: date, expired: list, soon: list) -> None:
    try:
        until = date.fromisoformat(text)
    except (TypeError, ValueError):
        expired.append(f"{label}（期限 {text!r} を読めません）")
        return
    if today > until:
        expired.append(f"{label}（{text}）")
    elif (until - today).days <= V3_POLICY_NOTICE_DAYS:
        soon.append(f"{label}（{text}）")


def _v3_holiday_cover_alert(holidays: dict, settings, today: date) -> str | None:
    """祝日の一覧（holidays.years）が、今日から予約の先（settings.horizon_days）と知らせの余裕（V3_POLICY_NOTICE_DAYS）までを覆うか。
    覆わなければ知らせの文。common.mjs は、一覧に今年が無いと common を作らない（v3 が止まる）。来年が無いときの common.mjs の
    警告は ::warning:: だけで、人の手の無い運用では誰も気づかないので、ここで知らせる（期限の 90 日ほど前から。PLAN 8.2「祝日の一覧」）。
    年は足さない: 翌年の春分・秋分は前の年の 2 月の官報で決まり、その前に足すと推測になる。"""
    years = [year for year in (holidays.get("years") or []) if isinstance(year, int) and not isinstance(year, bool)]
    if not years:
        return f"v3: {V3_POLICIES} の holidays.years を読めません。祝日の一覧が無いと common が作れません"
    horizon = settings.get("horizon_days") if isinstance(settings, dict) else None
    if not isinstance(horizon, int) or isinstance(horizon, bool) or horizon < 0:
        horizon = 60
    last = max(years)
    if today.year not in years:
        return (f"v3: 祝日の一覧（{V3_POLICIES} の holidays.years）に今年（{today.year}）が無いので、common が作れず v3 が止まっています。"
                "内閣府の「国民の祝日」の一覧で確かめて年を足してください")
    if (today + timedelta(days=horizon + V3_POLICY_NOTICE_DAYS)).year > last:
        return (f"v3: 祝日の一覧（{V3_POLICIES} の holidays.years）が {last + 1} 年を含みません。{last + 1}-01-01 から common が作れず "
                f"v3 が止まります（その前から、予約の先の {last + 1} 年の日は祝日を言えません）。内閣府の「国民の祝日」の一覧"
                f"（{last + 1} 年の春分・秋分は {last} 年 2 月の官報）で確かめて、holidays.years に足してください")
    return None


def _v3_policy_alerts(root: Path, today: date) -> list[str]:
    """規則・祝日の一覧の根拠の期限（IFAIL-04）。過ぎると common.mjs が規則を unknown にし、警告を出すだけで終わる。"""
    path = root / V3_POLICIES
    if not path.exists():
        return []
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        chains = doc.get("chains") or {}
        holidays = doc.get("holidays") or {}
        if not isinstance(chains, dict) or not isinstance(holidays, dict):
            raise ValueError("chains・holidays の形が違います")
    except (OSError, ValueError, AttributeError) as error:
        return [f"v3: {V3_POLICIES} を読めないので、規則の根拠の期限を確かめられません（{error}）"]
    expired: list[str] = []
    soon: list[str] = []
    for name, chain in sorted(chains.items()):
        rules = chain.get("rules") if isinstance(chain, dict) else None
        for key, rule in sorted((rules if isinstance(rules, dict) else {}).items()):
            if isinstance(rule, dict) and "expires" in rule:
                _v3_expiry(f"chain/{name} の {key}", rule["expires"], today, expired, soon)
    alerts = []
    if expired:
        alerts.append(f"v3: 規則の根拠の期限を過ぎ、common で unknown になっています（{len(expired)} 件）: "
                      f"{'、'.join(expired[:10])}。根拠を確かめ直して {V3_POLICIES} の expires を延ばしてください")
    if soon:
        alerts.append(f"v3: 規則の根拠の期限が {V3_POLICY_NOTICE_DAYS} 日以内です（{len(soon)} 件）: "
                      f"{'、'.join(soon[:10])}。過ぎると common で unknown になります")
    cover = _v3_holiday_cover_alert(holidays, doc.get("settings"), today)
    if cover:
        alerts.append(cover)
    if "expires" in holidays:
        late, near = [], []
        _v3_expiry("祝日の一覧の照合", holidays["expires"], today, late, near)
        if late:
            alerts.append(f"v3: {late[0]} の期限を過ぎています。内閣府の一覧と照合して holidays.expires を延ばしてください")
        if near:
            alerts.append(f"v3: {near[0]} の期限が {V3_POLICY_NOTICE_DAYS} 日以内です")
    return alerts


def _v3_convert_failed(build: Path) -> dict:
    try:
        failed = json.loads((build / V3_CONVERT_FILE).read_text(encoding="utf-8")).get("failed")
    except (OSError, ValueError, AttributeError):
        return {}
    return failed if isinstance(failed, dict) else {}


def run_v3_validation(reference: str, today: date, *, repair: bool = False, root: Path | None = None,
                      previous: dict | None | bool = False, node: str = "node",
                      accept_drop: frozenset = frozenset(), watch: bool | None = None) -> V3Report:
    """build/v3 の本体を確かめる。repair なら店ごとの異常をその店だけ unknown にして build/v3 を書き直す。

    previous は試験用（False なら reference の dist/v3 を読む）。accept_drop は、行の数の急な減りの関門をこの回だけ
    外す名前（運用者が正しい減少を受け入れる。V3_ACCEPT_DROP）。watch は崩れの知らせの状態（root の
    dist/v3/price_watch.json）を読み、repair なら書くか。None なら previous が False（本番の呼び方）のときだけ。
    """
    import tempfile

    v3format, publish_v3 = _v3_modules()
    root = root or ROOT
    build = root / V3_BUILD
    report = V3Report()
    track = (previous is False) if watch is None else watch
    if previous is False:
        previous = _v3_previous(reference)
    prev_files = (previous or {}).get("manifest", {}).get("files", {}) if previous else {}
    convert_failed = _v3_convert_failed(build)

    names = sorted(path.stem for path in build.glob("*.jsonl") if v3format.NAME_RE.match(path.stem)) \
        if build.is_dir() else []
    for name in v3format.REQUIRED_NAMES:
        if name in names:
            continue
        if repair and name in convert_failed and name in prev_files:
            # P2: 必須の名前でも、前回の項目があれば publish_v3 が残す（ほかの名前は公開する）
            report.deferred.append(f"v3/{name}: 変換に失敗したので（{convert_failed[name]}）、publish_v3 が前回の項目を"
                                   "残します（必須の名前。ほかの名前は公開します）")
        else:
            report.fatal.append(f"v3/{name}: build/v3 に本体がありません（必須の名前。変換が失敗していて、"
                                f"{'前回の公開もありません' if name not in prev_files else '前回の項目を残せません'}）")

    def chain_problem(name: str, messages: list[str]) -> None:
        shown = " / ".join(messages[:5])
        text = f"v3/{name}: 本体が検査に通りません（{len(messages)} 件）: {shown}"
        if not repair:
            report.fatal.append(text)
        elif name in v3format.REQUIRED_NAMES and name not in prev_files:
            report.fatal.append(f"{text}（必須の名前で、前回の公開もありません）")
        else:
            report.deferred.append(f"{text}（publish_v3 が前回の項目を残します）")

    def name_problem(name: str, text: str) -> None:
        """新しい本体を信用できない名前（PIPE-04・P2。行の数の急な減り・店を外した後に組み直せない）。必須の名前でも
        任意の名前でも、その名前だけ前回の項目を残す（hold.json）。前回の公開にその名前が無ければ、任意の名前は publish_v3 が
        載せず、必須の名前は v3 を止める。修復なしなら止める。"""
        if not repair:
            report.fatal.append(f"{text}。v3 を公開しません（前回の v3 が残ります）")
        elif name in v3format.REQUIRED_NAMES and name not in prev_files:
            report.fatal.append(f"{text}。必須の名前で、前回の公開もありません。v3 を公開しません（前回の v3 が残ります）")
        else:
            reason = text[len(f"v3/{name}: "):]
            report.held[name] = f"{report.held[name]} ／ {reason}" if name in report.held else reason
            kept = ("前回の項目を残します" + _v3_kept_note(prev_files[name], today)) if name in prev_files \
                else "前回の項目が無いので manifest に載せません"
            report.deferred.append(f"{text}（v3 全体は止めず、publish_v3 がこの名前だけ{kept}）")

    bodies = {}
    for name in names:
        try:
            bodies[name] = v3format.rebuild((build / f"{name}.jsonl").read_bytes(), name)
        except v3format.FormatError as error:
            chain_problem(name, error.messages)
        except OSError as error:
            chain_problem(name, [str(error)])

    with tempfile.TemporaryDirectory(prefix="validate_v3_") as work:
        work_path = Path(work)

        def lib_errors(selected: dict, precedence: dict) -> dict:
            try:
                return publish_v3.check_bodies(selected, precedence, node=node, lib=publish_v3.LIB, work=work_path)
            except publish_v3.PublishError as error:
                raise DataRejected(str(error)) from None

        common = None
        if "common" in bodies:
            errors = lib_errors({"common": bodies["common"]}, {}).get("common", [])
            if errors:
                chain_problem("common", errors)
                del bodies["common"]
            else:
                common = bodies["common"]
        if common is None and previous and "common" in prev_files:
            common = previous["body"]("common")
        precedence = publish_v3.precedences(common)
        others = {name: body for name, body in bodies.items() if name != "common"}
        checked = lib_errors(others, precedence) if others else {}

        for name in list(others):
            body = bodies[name]
            row_level: dict[int, list[tuple[str, str]]] = {}
            whole: list[str] = []
            for message in checked.get(name, []):
                match = V3_ROW_ERROR.match(message)
                index = int(match.group(1)) - 2 if match else -1
                if body.header.get("kind") == "prices" and 0 <= index < body.count:
                    row_level.setdefault(index, []).append(("conversion_error", message[match.end():]))
                else:
                    whole.append(message)
            if whole:
                chain_problem(name, whole)
                del bodies[name]
                continue
            converted: list[int] = []
            if body.header.get("kind") == "prices":
                for index, row in enumerate(body.rows):
                    problems = _v3_row_problems(row, today)
                    if problems:
                        row_level.setdefault(index, []).extend(problems)
                # 変換が書く時点で conversion_error に置き換えた店（writeLines）も、異常な店に数える（M1SILENT-01）
                converted = [index for index in _v3_converter_errors(body.rows) if index not in row_level]
            listed = [f"v3/{name}/{body.rows[i]['id']}: {row_level[i][0][1]}" for i in sorted(row_level)]
            listed += [f"v3/{name}/{body.rows[i]['id']}: 変換が conversion_error にしました（{body.rows[i].get('detail')}）"
                       for i in converted]
            limit = max(V3_REPAIR_LIMIT[0], int(body.count * V3_REPAIR_LIMIT[1]))
            broken = len(row_level) + len(converted)
            too_many = ""
            if broken > limit:
                too_many = (f"v3/{name}: 異常のある店が多すぎます（{broken} / {body.count} 店、上限 {limit}。"
                            f"うち変換が conversion_error にした店 {len(converted)}）。変換の誤りを疑ってください。"
                            f"例: {' / '.join(listed[:3])}")
                if not repair:
                    report.fatal.append(f"{too_many}。v3 を公開しません（前回の v3 が残ります）")
                    continue
            if not row_level:
                if too_many:
                    # P2 (a): 本体は作れて形の検査に通るので、前回の項目に差し替えない（新しい告知の書き方で店ごとに
                    # conversion_error になった店に、前回の通常料金を出し続けないため）。不明の店のまま公開し、知らせる
                    report.alerts.append(f"{too_many}。前回の項目は残さず、異常のある店を不明にした新しい本体を公開します")
                continue
            if not repair:
                report.fatal.extend(listed[:len(row_level)])
                continue
            rows = list(body.rows)
            fixed: dict = {}
            for index in sorted(row_level):
                reason, message = row_level[index][0]
                rows[index] = _v3_unknown_row(name, rows[index], reason, message)
                fixed[rows[index]["id"]] = (reason, message)
            payload = "".join(v3format.canonical_line(value) for value in [body.header, *rows]).encode("utf-8")
            # data-7: 組み直せないときは前回の項目を残す（name_problem）。上限を超えた知らせはその文に入れ、「前回の項目は
            # 残さず公開します」の知らせは出さない（同じ回で食い違わない）
            over = f"。{too_many[len(f'v3/{name}: '):]}" if too_many else ""
            try:
                repaired = v3format.rebuild(payload, name)
            except v3format.FormatError as error:
                name_problem(name, f"v3/{name}: 店を外した本体を組み直せません（{error}）{over}")
                continue
            again = lib_errors({name: repaired}, precedence).get(name, [])
            if again:
                name_problem(name, f"v3/{name}: 店を外した後も検査に通りません: {' / '.join(again[:5])}{over}")
                continue
            if too_many:
                # P2 (a): 本体は作れて形の検査に通るので、前回の項目に差し替えない（新しい告知の書き方で店ごとに
                # conversion_error になった店に、前回の通常料金を出し続けないため）。異常のある店を不明にして公開し、知らせる
                report.alerts.append(f"{too_many}。前回の項目は残さず、異常のある店を不明にした新しい本体を公開します")
            path = build / f"{name}.jsonl"
            temp = path.with_name(path.name + ".tmp")
            temp.write_bytes(repaired.payload)
            temp.replace(path)
            bodies[name] = repaired
            report.repaired[name] = fixed
            shown = "、".join(f"{key}（{reason}）" for key, (reason, _) in list(fixed.items())[:10])
            report.warnings.append(f"v3/{name}: {len(fixed)} 店を今回は金額なしで配ります: {shown}")
            report.warnings.extend(listed[:MAX_ISSUES])

    # 前回の公開との比べ
    for name in sorted(set(prev_files) - set(names)):
        if name in convert_failed:
            if name not in v3format.REQUIRED_NAMES:  # 必須の名前は上で書いた
                report.warnings.append(f"v3/{name}: 変換に失敗したので、publish_v3 が前回の項目を残します")
        else:
            report.warnings.append(f"v3/{name}: build/v3 に無いので（変換の一覧から外した名前）、manifest から外れて"
                                   "端末から消えます")
    v2_counts = _v3_v2_counts(root)
    watch_path = root / V3_DIST / V3_WATCH_FILE
    watch_old = _v3_read_watch(watch_path, report) if track else {}
    watch_new: dict = {}
    for name, body in sorted(bodies.items()):
        priced = sum(1 for row in body.rows if row.get("status") == "priced") if body.header.get("kind") == "prices" else None
        line = f"v3/{name}: {body.count} 行" + (f"（金額あり {priced}）" if priced is not None else "")
        before_rows = None
        swing = None  # (文, 減ったか)。前回の項目を残さない名前の知らせは _v3_watch_name が出す
        entry = prev_files.get(name)
        if isinstance(entry, dict) and isinstance(entry.get("count"), int):
            old = entry["count"]
            line += f"、前回 {old} 行"
            if name == "chains":
                # 配信をやめて chains.json から外したチェーンの行は、前回の数に数えない（PIPE2-02・P3）
                before_rows = previous["body"](name) if previous else None
                listed_chains = _v3_chains_in_source(root)
                if before_rows is not None and listed_chains is not None:
                    gone = sum(1 for row in before_rows.rows if row.get("chain") not in listed_chains)
                    if gone:
                        old -= gone
                        line += f"（chains.json から外したチェーンの {gone} 行は数えません）"
            ratio, rows_lost = V3_COUNT_DROP
            if body.count < old * ratio and old - body.count >= rows_lost:
                text = f"v3/{name}: 行の数が急に減りました（{old} → {body.count}）"
                if name in accept_drop:
                    report.warnings.append(f"{text}。運用者が {V3_ACCEPT_DROP_ENV} で受け入れたので公開します")
                else:
                    name_problem(name, f"{text}。変換の誤りとみなします（正しい減少なら {V3_ACCEPT_DROP_ENV} で受け入れます）")
            elif body.count > old * 1.25 + 10:
                report.warnings.append(f"v3/{name}: 行の数が大きく増えました（{old} → {body.count}）")
            before = previous["body"](name) if priced is not None and previous else None
            if before is not None:
                before_rows = list(before.rows)
                old_priced = sum(1 for row in before_rows if row.get("status") == "priced")
                line += f"（金額あり {old_priced}）"
                low, high = V3_PRICED_SWING
                if old_priced >= V3_WATCH_LEAST and (priced < old_priced * low or priced > old_priced * high + 10):
                    # M1SILENT-01・IREPLAY-02: 変換の退行で unreadable などに落ちたときも（決まった理由の店が多いチェーンでは
                    # 金額なしへの崩れに当たらない）、ここで知らせる。前回金額のあった店の今の理由を書く
                    text = f"v3/{name}: 金額のある店の数が前回の公開から大きく変わりました（{old_priced} → {priced}）"
                    if name in report.held:
                        report.alerts.append(f"{text}。{_v3_collapse_cause(body.rows, before_rows)}"
                                             if priced < old_priced else text)
                    else:
                        swing = (text, priced < old_priced)
        if priced is not None and name not in report.held:
            # 金額なしへの崩れ（P2）。知らせるだけで、前回の項目は残さない（不明の店は不明のまま配る）。
            # 文の「主な理由」は _v3_collapse_cause（期間・告知か壊れか）。最初の公開で必須の名前に金額のある店が 0 なら止める
            watched = _v3_watch_good(watch_old.get(name))
            messages = _v3_price_alerts(name, body.rows, v2_counts.get(name), watched["priced"] if watched else None)
            first_required = name in v3format.REQUIRED_NAMES and name not in prev_files
            if first_required and priced == 0:
                text = messages[0] if messages else (f"v3/{name}: 金額のある店がありません（{body.count} 店すべて不明）")
                report.fatal.append(f"{text}。必須の名前で、前回の公開もありません。金額のある店が 0 の本体を最初の公開に"
                                    "しないので、v3 を公開しません（前回の v3 が残ります）")
            else:
                if before_rows is None and previous and name in prev_files:
                    before = previous["body"](name)
                    before_rows = list(before.rows) if before is not None else None
                watch_new[name] = _v3_watch_name(report, name, body.rows, before_rows, messages, swing,
                                                 watch_old.get(name), today)
        report.summary.append(line)
    report.alerts.extend(_v3_policy_alerts(root, today))
    if repair and build.is_dir():
        # publish_v3 が読む（前回の項目を残す名前）。毎回書き直し、前の回の名前を残さない
        path = build / V3_HOLD_FILE
        temp = path.with_name(path.name + ".tmp")
        temp.write_text(json.dumps(report.held, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
        temp.replace(path)
    if track and repair and not report.fatal:
        # 前回の項目を残す名前・本体の無い名前（変換の失敗・形の誤り）は、前回の状態を引き継ぐ。変換の一覧から外した名前は消す
        for name, value in watch_old.items():
            if name not in watch_new and (name in names or name in convert_failed):
                watch_new[name] = value
        _v3_write_watch(watch_path, watch_new)
    return report


def _v3_annotate(level: str, message: str) -> None:
    """GitHub Actions の注記は 1 行。% と改行を書き換える（publish_v3・convert_v3 と同じ。IREPLAY-05）。"""
    text = str(message).replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::{level}::{text}", flush=True)


def main_v3(reference: str, repair: bool, today_text: str | None) -> int:
    accept_drop = frozenset(name.strip() for name in os.environ.get(V3_ACCEPT_DROP_ENV, "").split(",") if name.strip())
    try:
        report = run_v3_validation(reference, _v3_today(today_text), repair=repair, accept_drop=accept_drop)
    except (DataRejected, OSError, ValueError) as error:
        _v3_annotate("error", f"v3 のデータ検査を実行できません: {error}")
        return 1
    for line in report.summary:
        print(f"[data-check] {line}", flush=True)
    for warning in report.warnings:
        _v3_annotate("warning", warning)
    for message in report.deferred:
        _v3_annotate("error", message)
    # 止めないが知らせる（push_data.sh がこの出力の ::error:: を見て v3=partial にする）
    for message in report.alerts:
        _v3_annotate("error", message)
    if report.fatal:
        _v3_annotate("error", f"v3 のデータ検査で {len(report.fatal)} 件の異常。v3 は公開せず、前回の v3 を残します。")
        for message in report.fatal[:MAX_ISSUES]:
            _v3_annotate("error", message)
        if len(report.fatal) > MAX_ISSUES:
            print(f"... 以下 {len(report.fatal) - MAX_ISSUES} 件省略", flush=True)
        return 1
    print("[data-check] PASS: v3 の形・金額の範囲・期間の形・行の数を検査", flush=True)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate karaoke source and published data against a trusted git ref")
    parser.add_argument("--baseline", default="HEAD", help="trusted committed git ref, e.g. HEAD or origin/main")
    parser.add_argument("--stage", choices=("sources", "full", "v3"), default="full",
                        help="v3 は build/v3/*.jsonl（v3 の変換の出力）を確かめる。v2 の検査とは別に動く")
    parser.add_argument("--repair", action="store_true",
                        help="異常のあった店またはチェーンだけを外して残りを通す（人の確認を待たない運用）")
    parser.add_argument("--today", default=None, help="v3: 日本時間の今日 YYYY-MM-DD（期間の検査に使う。省略時は今）")
    args = parser.parse_args()
    if args.stage == "v3":
        return main_v3(args.baseline, args.repair, args.today)
    global REPAIR
    REPAIR = args.repair
    load_quarantine()
    REVERTED.clear()
    try:
        issues, summary = run_validation(args.baseline, args.stage)
        # 修復は 4 回まで。外した店が配信側に残らないよう、full では修復のたびに変換し直してから検査する。
        # 修復した後の元データが検査を通らなければ、今までどおり何も公開しない
        for _ in range(4):
            if not (args.repair and issues):
                break
            for issue in issues[:MAX_ISSUES]:
                print(f"::warning::{issue}", flush=True)
            for action in repair(args.baseline, issues):
                # 元データを丸ごと前回に戻したとき（店に結び付かない異常）は、その元データが今回進まないので ::error::
                print(f"::{'error' if action in REVERTED.values() else 'warning'}::{action}", flush=True)
            if args.stage == "full":
                subprocess.run(["node", "scripts/convert.mjs"], cwd=ROOT, check=True)
            issues, summary = run_validation(args.baseline, args.stage)
        saving = args.repair and not issues
        if saving:
            # 数える前に、今回配られた店を外し、一覧から消えた店を分ける（配られた店・閉店した店を「7 日を超えた店」に
            # 数えない。FIXOPS-04・FIXOPS-09。一覧から消えた店の記録は残す。G1-ops-04）
            moved = prune_quarantine()
            if moved:
                print(f"[data-check] 店の一覧から消えた店を隔離の数から外しました（記録は残し、一覧に戻ったら比べます）: "
                      f"{', '.join(moved)}", flush=True)
        # 隔離の状態は毎回 1 行で出すだけ（v2 の失敗の ::error:: にしない。知らせは monitor_freshness.py の出力。FIXOPS-06）
        print(f"[data-check] {quarantine_summary(_now())}", flush=True)
        if saving:
            save_quarantine()
            record_list_acceptance(args.baseline)
    except (DataRejected, OSError) as error:
        print(f"::error::データ検査を実行できません: {error}", file=sys.stderr)
        return 1
    for line in summary:
        print(f"[data-check] {line}", flush=True)
    for warning in WARNINGS:
        print(f"::warning::{warning}", flush=True)
    if issues:
        print(f"::error::データ検査で {len(issues)} 件の異常を検出。既存データは公開せず維持します。",
              file=sys.stderr, flush=True)
        for issue in issues[:MAX_ISSUES]:
            print(f"::error::{issue}", file=sys.stderr)
        if len(issues) > MAX_ISSUES:
            print(f"... 以下 {len(issues) - MAX_ISSUES} 件省略", file=sys.stderr)
        return 1
    print("[data-check] PASS: 形式・値・店舗同一性・差分・公開料金を検査", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
