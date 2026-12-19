#!/usr/bin/env python3
"""公式サイトに止められた（HTTP 403・429・503）あとの待ち。

止められたチェーン（歌広場・メガビッグ・まねきねこ・コート・ダジュール・ビッグエコー・JOYSOUND・JOYJOY・ジャンカラ・カラオケ館）は、その回の残りを取らないだけでなく、
しばらくチェーン全体を取りに行かない。翌日にまた取りに行くと、
止めている相手に毎日（プロキシを通す回は別の出口から）入り直すことになる。利用者の決まり「アクセス制限の回避は
行わない」「公式サイトへの過剰なアクセスは行わない」のため、止められた側が長く待つ。

- 1 回目は 2 日、続けて 2 回目は 7 日、3 回目からは 30 日、取りに行かない（STOP_HOURS）。
- 最後に止められてから FORGET（60 日）たてば、回数を数え直す。
- 記録は、そのチェーンの元データ（source/<名前>.json）の最上位の `stopped` に置く:
  `{"at": 止められた時刻, "until": 次に取りに行ってよい時刻, "count": 続けて止められた回数, "status": "HTTP 403"}`。
- 待っているあいだ、その店の確認日時は進まない。14 日を過ぎた店は、既存の決まりで配られなくなる（古い金額を出し続けない）。
  例外: 配信 v2 のジャンカラは、14 日を過ぎても配り続ける（publish.py の KEEP_WHEN_STALE。v2 のアプリの表示の判断待ち。v3 は不明にする）。
- 待ちは、定期実行の開始のずれの分（SLACK。4 時間）だけ早く明ける（2 日の待ちが、開始の数分の差で 3 日にならないように）。
- 値のおかしい記録（until が at より前・30 日より先・時刻が 2100 年より後）は、read が無いものとして扱う
  （壊れた記録で永久に止まらない。取りに行って、また止められれば正しい記録に書き直される）。at が今より SLACK を超えて先の
  記録（時計の狂い）は、active・recent が使わない（待たずに取りに行き、止められたら回数は 1 から数える）。
- 待ちが明けた後も、最後に止められてから FORGET のあいだは、1 回に取る数を普段の割り当てまでにする（recent。使う側が見る）。
- 待ちを人が解くとき（公式から取得の了解を得た、など）: 元データの `stopped` の欄を消してコミットする。

どのチェーンも同じ決まりで、使う側（各チェーンの取得スクリプト）は次の順に使う。チェーンごとの「止められた」の定義は README の
「公式サイトに止められたとき」の表。
1. 取りに行く前に `check`（read と active）。待ちの時期なら説明を出して、そのチェーンの公式サイトに 1 回も通信せずに終わる
   （店の一覧の取り直しも飛ばす。update.py）。待ちのあいだは元データのファイルを書き換えない。
2. 待ちが明けた後は、`quota` が返す数まで（recent のあいだ。crawl_plan.due の limit に渡す）。
3. 止められたら、その回の残りを取らず、`after_stop` の記録を `place` で元データの最上位に書く。止められなかった回も、前の記録は
   消さずに書き続ける（recent・回数のため。FORGET を過ぎた記録は、after_stop が回数を数え直し、recent も使わない）。
4. 店のページの 403 は、全チェーンとも `Streak` で数える（歌広場を除く）。1 店だけの 403 は店ごとの失敗のまま、別々の店のページで
   FORBIDDEN_IN_A_ROW 回続いたときだけ止められたとみなす。さらに、前から失敗している店（crawl_plan.failing）の 403 は、その回に店の
   ページが 1 回でも取れた後は数えない（1 店・数店だけがずっと 403 を返しても、チェーン全体を止めない）。1 回の実行で 403 が
   MAX_FORBIDDEN_IN_RUN 回に達したら、その回の残りは取らない（止めの記録は書かない）。429・503 と、一覧・入口のページの 403 は、1 回で止める。
"""
from __future__ import annotations

import json
import math
import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

STOP_HOURS = (48, 7 * 24, 30 * 24)
FORGET = 60 * 86400
SLACK = 4 * 3600  # 定期実行の開始のずれ（crawl_plan.SLACK と同じ）
MAX_WAIT = max(STOP_HOURS) * 3600
MAX_TIME = 4102444800  # 2100-01-01。これより後の時刻は壊れた値として扱う（ミリ秒で書かれた値など）
MAX_COUNT = 1000
FORBIDDEN_IN_A_ROW = 3  # 別々の店のページで 403 がこの数続いたら、止められたとみなす（成功が 1 回あれば数え直す）
MAX_FORBIDDEN_IN_RUN = 10  # 1 回の実行で受ける 403 の数の上限（どの店でも。超えたらその回の残りは取らない。止めの記録は書かない）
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


def check(raw, now: int, log, label: str) -> tuple[dict | None, bool]:
    """元データの最上位の `stopped`（raw）を読み、(使える記録か None, いまは待つ時期か) を返す。待つ時期なら説明を log に出す。"""
    record = read(raw)
    if record and record["at"] > now + SLACK:
        record = None  # 時計の狂い・壊れた値。使わず、書き戻しもしない（place が欄を外す）。そのときが来て本当に待つのを防ぐ
    waiting = active(record, now)
    if waiting:
        log(f"{label}: {describe(record)}")
    return record, waiting


def quota(record: dict | None, now: int, total: int) -> int | None:
    """待ちが明けた後（recent のあいだ）に 1 回に取る数の上限。普段の割り当て（全店の 3 日に 1 回分）。それ以外は None（上限なし）。"""
    import crawl_plan  # scripts/ にある。割り当ての日数（EVERY_DAYS）を二重に持たない

    return math.ceil(total / crawl_plan.EVERY_DAYS) if recent(record, now) else None


def place(payload: dict, record: dict | None) -> dict:
    """元データの内容（schema_version・updated_at・shops …）に、止められた記録を入れた辞書。欄の順は stopped が shops の前。
    record が無ければ stopped の欄は付けない（payload に stopped が入っていても外す）。"""
    out = {key: value for key, value in payload.items() if key not in ("stopped", "shops")}
    if record:
        out["stopped"] = record
    if "shops" in payload:
        out["shops"] = payload["shops"]
    return out


def record_into(path: Path, status: str, now: int) -> dict | None:
    """元データのファイルの最上位に、いま止められた記録を書く（店の一覧を取る update.py が使う）。書いた記録を返す。
    ファイルが無い・読めない・形が違うときは何も書かずに None。ほかの欄はそのまま（欄の順・末尾の改行も）。"""
    path = Path(path)
    try:
        original = path.read_bytes()
        doc = json.loads(original)
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict) or not isinstance(doc.get("shops"), (dict, list)):
        return None
    record = after_stop(read(doc.get("stopped")), status, now)
    text = json.dumps(place(doc, record), ensure_ascii=False, separators=(",", ":"))
    if original.endswith(b"\n"):
        text += "\n"
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(text, encoding="utf-8", newline="")
    os.replace(temporary, path)
    return record


class Streak:
    """店のページの 403 の数え方（歌広場を除くチェーンが使う）。複数のスレッドから使ってよい。

    - 別々の店のページで 403 が limit 店続いたときだけ「止められた」（forbidden が True）。1 店だけの 403 は店ごとの失敗。
      成功（403・429・503 以外のページの応答が取れた。ok）が 1 回でもあれば数え直す。同じ店は 1 回しか数えない。
    - failing（前から失敗している店。crawl_plan.failing）の 403 は、その回に ok が 1 回でもあった後は、数えも数え直しもしない
      （1 店・数店だけがずっと 403 を返しても、そのたびにチェーン全体が止まらない）。ok の前は、どの店の 403 も数える
      （サイト全体が止めているときに、limit 店で止まる）。
    - 403 を受けた数の合計（数えない店の分も）が max_total に達したら exceeded（その回の残りを取らない）。
    - failing_never_counts=True なら、failing の店の 403 は ok の前でも数えない（数え直しもしない。合計には数える）。回す順で failing の店を
      後ろに回せないチェーン（カラオケ館。確かめた時刻の古い店を先にするので、403 を返し続ける店ほど先頭に来る）が使う。
      ただし、その回に ok が 1 回も無いまま合計が max_total に達したら、止められた（True）とする。途中で止められた回の次は、取れなかった店が
      failing になって先頭に並ぶので、これが無いと、サイトが 403 を返し続けても止めの記録が書かれず、待ちが 7 日・30 日に延びない。"""

    def __init__(self, limit: int = FORBIDDEN_IN_A_ROW, failing=(), max_total: int = MAX_FORBIDDEN_IN_RUN,
                 failing_never_counts: bool = False):
        self.limit = limit
        self.max_total = max_total
        self.failing = {str(key) for key in failing}
        self.failing_never_counts = failing_never_counts
        self._shops: list = []
        self._succeeded = False
        self._total = 0
        self._lock = threading.Lock()

    def forbidden(self, shop) -> bool:
        """その店のページが 403 だった。続けて limit 店になったら True（それ以後も、成功が来るまで True）。
        failing_never_counts のときは、ok が 1 回も無いまま合計が max_total に達したときも True（どの店の 403 でも）。"""
        with self._lock:
            self._total += 1
            if self.failing_never_counts and not self._succeeded and self._total >= self.max_total:
                return True  # 答えが 1 つも無いまま 403 だけが上限に達した＝サイト全体に止められた（記録を書き、待ちを延ばす）
            if (self._succeeded or self.failing_never_counts) and str(shop) in self.failing:
                return len(self._shops) >= self.limit  # 前から失敗している店の 403 は数えない（数え直しもしない）
            if shop not in self._shops:
                self._shops.append(shop)
            return len(self._shops) >= self.limit

    def ok(self) -> None:
        """403・429・503 以外のページの応答が取れた。数え直す。"""
        with self._lock:
            self._shops.clear()
            self._succeeded = True

    @property
    def count(self) -> int:
        with self._lock:
            return len(self._shops)

    @property
    def total(self) -> int:
        with self._lock:
            return self._total

    @property
    def exceeded(self) -> bool:
        """この回に受けた 403 が上限に達した（止めの記録は書かず、残りを取らない）。"""
        with self._lock:
            return self._total >= self.max_total
