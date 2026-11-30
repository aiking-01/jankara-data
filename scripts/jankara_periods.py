"""ジャンカラの期間ごとの料金タブ（update_prices.parse_period_tabs が読んだ period_tables）から、
ある日の表を選ぶ。取得（update_prices.py）と公開（publish.py）の両方が使う。"""
from __future__ import annotations

from datetime import date

SOLO_MISSING_ALERT = "1名様料金未掲載の期間"
OUT_OF_PERIOD_ALERT = "料金の期間外"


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


def current_period(periods: list[dict], today: date) -> dict | None:
    key = today.isoformat()
    for period in periods:
        if (period["from"] is None or period["from"] <= key) and (period["to"] is None or key <= period["to"]):
            return period
    return None
