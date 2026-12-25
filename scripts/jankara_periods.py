"""ジャンカラの期間ごとの料金タブ（update_prices.parse_period_tabs が読んだ period_tables）から、
ある日の表を選ぶ。取得（update_prices.py）と公開（publish.py）の両方が使う。"""
from __future__ import annotations

import re
from datetime import date

SOLO_MISSING_ALERT = "1名様料金未掲載の期間"
OUT_OF_PERIOD_ALERT = "料金の期間外"
# 曜日の欄が空の行があったプランの印（取得 update_prices.parse_table が、読まなかった行の数を入れる）と、v2 に足す告知の語
UNREAD_DAYS = "unread_days"
UNREAD_PLAN_ALERT = "一部のプラン未掲載"
# アプリの v2（engine.js の labelMatches）が読める曜日の表記。行が 2 つ以上あって
# ほかの表記の行があると、アプリはその日に「平日」の行の金額を推定として出す
READABLE_DAY = re.compile(r"平日|(?:祝前|[月火水木金土日祝])+")


def tables_for_day(periods: list[dict], unperiod: dict, day: date) -> tuple[list, list, list[str]]:
    """配信 v2 の regular / solo を、その日を含む期間の表から作る（公開する日に選び直す）。

    v2 は「1 人だけ不明」を表せない。1 名様のタブが空の期間は、直前の期間の 1 名様の表を使い、
    告知の語を足す（取得の段階の 3 重の並びと同じ金額。アプリは告知を「特別料金の可能性」と出す）。
    その日を含む期間がなければ None を返す呼び出し側で扱う。
    """
    current = current_period(periods, day)
    if current is None:
        raise LookupError("no period")
    alerts = []
    solo = current["solo"]
    if not solo:
        earlier = [p for p in periods if p["solo"] and (p["to"] or "9999") < (current["from"] or "")]
        if earlier or any(p["solo"] for p in periods):
            alerts.append(SOLO_MISSING_ALERT)
        solo = earlier[-1]["solo"] if earlier else []
    return current["regular"] + unperiod["regular"], solo + unperiod["solo"], alerts


def for_publish(shop: dict, day: date) -> dict:
    """公開する日の表を入れた v2 の店の記録。期間タブのない店はそのまま返す。"""
    periods = shop.get("period_tables")
    if not periods:
        return shop
    unperiod = shop.get("unperiod_tables") or {"regular": [], "solo": []}
    shop = dict(shop)
    try:
        shop["regular"], shop["solo"], extra = tables_for_day(periods, unperiod, day)
    except LookupError:
        # 最後の期間が終わった後で、まだ取り直していない。取得した日の表を残し、告知の語を足す
        extra = [OUT_OF_PERIOD_ALERT]
    shop["alerts"] = sorted(set(shop.get("alerts") or []) | set(extra))
    return shop


def unread_plan_keys(shop: dict) -> set:
    """曜日の欄が空の行があったプラン（UNREAD_DAYS の印）と、曜日の表記を読めない行のあるプラン（2026-12-25 のなんば本店の
    「金日祝前祝通」）の (名前, 時間帯) の組。通常・1 名様のどちらの表にあっても数える"""
    def unread(plan: dict) -> bool:
        days = [str(row.get("day") or "") for row in plan.get("days") or [] if isinstance(row, dict)]
        if plan.get(UNREAD_DAYS):
            return True
        # 「全日」の 1 行だけ（曜日の欄の無い表に取得が付ける）は、アプリも全部の日の金額として読む
        return days != ["全日"] and any(not READABLE_DAY.fullmatch(day) for day in days)

    return {(plan.get("name"), plan.get("hours"))
            for kind in ("regular", "solo") for table in shop.get(kind) or [] if isinstance(table, dict)
            for plan in table.get("plans") or [] if isinstance(plan, dict) and unread(plan)}


def without_unread_plans(shop: dict) -> dict:
    """曜日の欄が空の行・曜日の表記を読めない行があったプランを、通常・1 名様の両方の表から外した v2 の記録。そういうプランが無ければ、渡された記録をそのまま返す。

    配信 v2 は「このプランの、この曜日だけ不明」を表せない。読めなかった行だけを外すと、アプリはその曜日に残りの行（平日）の
    金額を出す。1 名様の表のプランだけを外すと、1 名様に通常の金額を出す。名前と時間帯が同じプランを両方の表から外せば、
    出る金額はどれも公式の表のとおりで、そのプランが載らないだけになる（最低額は実際より高く出ることがある）。
    告知の語（UNREAD_PLAN_ALERT）を足して、アプリの画面で分かるようにする。プランが 1 つも残らない表は外す"""
    keys = unread_plan_keys(shop)
    if not keys:
        return shop
    shop = dict(shop)
    for kind in ("regular", "solo"):
        tables = []
        for table in shop.get(kind) or []:
            plans = [plan for plan in table["plans"] if (plan.get("name"), plan.get("hours")) not in keys]
            if plans:
                tables.append({**table, "plans": plans})
        shop[kind] = tables
    shop["alerts"] = sorted(set(shop.get("alerts") or []) | {UNREAD_PLAN_ALERT})
    return shop


def current_period(periods: list[dict], today: date) -> dict | None:
    key = today.isoformat()
    for period in periods:
        if (period["from"] is None or period["from"] <= key) and (period["to"] is None or key <= period["to"]):
            return period
    return None
