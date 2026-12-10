#!/usr/bin/env python3
"""公式サイトに止められた（HTTP 403・429・503）あとの待ち。

止められたチェーンは、その回の残りを取らないだけでなく、しばらくチェーン全体を取りに行かない。翌日にまた取りに行くと、
止めている相手に毎日（プロキシを通す回は別の出口から）入り直すことになる。利用者の決まり「アクセス制限の回避は
行わない」「公式サイトへの過剰なアクセスは行わない」のため、止められた側が長く待つ。

- 1 回目は 2 日、続けて 2 回目は 7 日、3 回目からは 30 日、取りに行かない（STOP_HOURS）。
- 最後に止められてから FORGET（60 日）たてば、回数を数え直す。
- 記録は、そのチェーンの元データ（source/<名前>.json）の最上位の `stopped` に置く:
  `{"at": 止められた時刻, "until": 次に取りに行ってよい時刻, "count": 続けて止められた回数, "status": "HTTP 403"}`。
- 待っているあいだ、その店の確認日時は進まない。14 日を過ぎた店は、既存の決まりで配られなくなる（古い金額を出し続けない）。
- 待ちは、定期実行の開始のずれの分（SLACK。4 時間）だけ早く明ける（2 日の待ちが、開始の数分の差で 3 日にならないように）。
- 値のおかしい記録（until が at より前・30 日より先・時刻が 2100 年より後）は、read が無いものとして扱う
  （壊れた記録で永久に止まらない。取りに行って、また止められれば正しい記録に書き直される）。at が今より SLACK を超えて先の
  記録（時計の狂い）は、active・recent が使わない（待たずに取りに行き、止められたら回数は 1 から数える）。
- 待ちが明けた後も、最後に止められてから FORGET のあいだは、1 回に取る数を普段の割り当てまでにする（recent。使う側が見る）。
- 待ちを人が解くとき（公式から取得の了解を得た、など）: 元データの `stopped` の欄を消してコミットする。
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

STOP_HOURS = (48, 7 * 24, 30 * 24)
FORGET = 60 * 86400
SLACK = 4 * 3600  # 定期実行の開始のずれ（crawl_plan.SLACK と同じ）
MAX_WAIT = max(STOP_HOURS) * 3600
MAX_TIME = 4102444800  # 2100-01-01。これより後の時刻は壊れた値として扱う（ミリ秒で書かれた値など）
MAX_COUNT = 1000
_JST = timezone(timedelta(hours=9))


def _positive(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def read(record) -> dict | None:
    """形の合っている記録だけを返す。無い・形が違うものは None。"""
    if not (isinstance(record, dict) and _positive(record.get("at")) and _positive(record.get("until"))
            and _positive(record.get("count")) and isinstance(record.get("status"), str)):
        return None
    at, until = record["at"], record["until"]
    if not (at <= MAX_TIME and at < until <= at + MAX_WAIT):
        return None
    return {"at": at, "until": until, "count": min(record["count"], MAX_COUNT), "status": record["status"][:40]}


def load_from(path: Path) -> dict | None:
    """元データのファイルの `stopped`。ファイルが無い・読めないときは None。"""
    try:
        return read(json.loads(Path(path).read_text(encoding="utf-8")).get("stopped"))
    except (OSError, ValueError, AttributeError):
        return None


def active(record: dict | None, now: int) -> bool:
    """いまは取りに行かない時期か。at が今より先の記録（時計の狂い・壊れた値）は使わない。"""
    return bool(record) and record["at"] <= now + SLACK and now < record["until"] - SLACK


def recent(record: dict | None, now: int) -> bool:
    """最後に止められてから日が浅いか（待ちが明けた後も、控えめに取るあいだ）。"""
    return bool(record) and -SLACK <= now - record["at"] < FORGET


def after_stop(record: dict | None, status: str, now: int) -> dict:
    """いま止められた。次に取りに行ってよい時刻を決めた新しい記録。"""
    count = min((record["count"] if recent(record, now) else 0) + 1, MAX_COUNT)
    hours = STOP_HOURS[min(count, len(STOP_HOURS)) - 1]
    return {"at": now, "until": now + hours * 3600, "count": count, "status": str(status)[:40]}


def describe(record: dict) -> str:
    until = datetime.fromtimestamp(record["until"], _JST).strftime("%Y-%m-%d %H:%M")
    return (f"公式サイトに止められた（{record['status']}。続けて {record['count']} 回目）ので、"
            f"{until}（日本時間）まで取りに行きません")
