"""公式サイトへのリクエストを抑えるため、今回取り直す店を決める。

料金はめったに変わらないので、店ごとに 3 日に 1 回、毎回は全体の 3 分の 1 ずつ、最後に確かめたのが古い順に取る。
最後に確かめた日時は source/seen.json から読む（料金が同じ日は select_changes.py が元データの checked_at を
前回のものに戻すので、元データだけを見ると毎日全店が古く見えてしまう。ジャンカラの期間タブの境の後は、料金が同じでも
checked_at をコミットする回がある。select_changes.py の tabs_moved）。
publish.py は 14 日確かめられない店を配らないので、7 日以上遅れている店は割り当てを超えても取る。
取りに行っても確かめられない店（通信の失敗が続く店）は、失敗の回数に応じて 1、2、4、7 日あけてから取り直す。
14 日以上確かめられていない店は publish.py がどうせ配らないので、割り当てを超えて急いでは取らない。
CRAWL_ALL=1 のときは全店を取る（手で動かすときや、取得の仕組みを変えた直後に使う）。
今回取る店は seen.json の tried に記録し、seen.py mark が結果を数える。
"""
from __future__ import annotations

import math
import os
import time
from typing import Callable, Iterable

import seen

EVERY_DAYS = 3
MIN_AGE = 20 * 3600  # 中断した実行を続きから進めるとき、確かめたばかりの店は取らない
OVERDUE = 7 * 86400
STALE = 14 * 86400
BACKOFF_DAYS = (1, 2, 4, 7)
SLACK = 4 * 3600  # 定期実行の開始時刻のずれ


def backing_off(state: dict, source: str, key: str, now: int) -> bool:
    attempt, failures = state.get("tried", {}).get(source, {}).get(key, (0, 0))
    if failures <= 0:
        return False
    wait = BACKOFF_DAYS[min(failures, len(BACKOFF_DAYS)) - 1] * 86400
    return now - attempt < wait - SLACK


def due(ids: Iterable, record: Callable[[str], dict | None], source: str, now: int | None = None, *,
        force: Callable[[str], bool] = lambda key: False, every_days: int = EVERY_DAYS,
        state: dict | None = None, prefer_before: Callable[[str], int | None] = lambda key: None,
        limit: int | None = None) -> list:
    """今回取り直す店の ID を、取る順に返す。ids の要素の型（int / str）はそのまま返す。

    prefer_before(key) が時刻（UNIX 秒）を返す店は、最後に確かめたのがその時刻より前なら、割り当ての中で古い順より先に取る
    （割り当ての数は変えない。超えた分は次の回。ジャンカラの期間タブの境。FIXCONV-02）。その時刻の後に一度確かめれば先にしない
    ので、同じ店が割り当てを使い続けて、ほかの店が後回しになり続けることは無い。先にした店どうしは古い順。
    ジャンカラの期間タブの境は全店が同時に当たる（全店が先にする店になる）ので、この順は境の後に全店がそろう日を早めない
    （割り当ての数ずつ、3 日かかる。G1-conv-02）。効くのは、先にする店とそうでない店が混ざるときだけ。"""
    ids = list(ids)
    now = int(time.time()) if now is None else now
    loaded = state is None
    state = seen.load() if loaded else state
    everything = os.environ.get("CRAWL_ALL") == "1"
    last = {key: seen.last_seen(state, source, str(key), record(key) or {}) for key in ids}
    waiting = set() if everything else {key for key in ids if backing_off(state, source, str(key), now)}
    # 新しい店と、取り直しが必要な店（表の範囲や URL が変わった店）は毎回取る（失敗が続く店は間をあける）。force は
    # 記録のある店だけに効かせること（検査が隔離した店は記録が無く、seen の日時で 3 日に 1 回にする。FIXOPS-02）
    first = [key for key in ids if (last[key] == 0 or force(key)) and key not in waiting]
    # 古い順。ただし 7〜14 日の店（割り当てを超えて取る late の枠の店）を先にする。14 日以上の店は publish.py がどうせ
    # 配らないので、late の枠を先に使わせない（まだ配っている店が 14 日を超えて配られなくなるのを防ぐ。AUTO-05）
    preferred = {key for key in ids if (before := prefer_before(key)) is not None and last[key] < before}
    rest = sorted((key for key in ids if key not in first and key not in waiting and now - last[key] >= MIN_AGE),
                  key=lambda key: (not OVERDUE <= now - last[key] < STALE, key not in preferred, last[key]))
    if everything:
        chosen = first + rest
    else:
        quota = math.ceil(len(ids) / max(1, every_days))
        late = sum(1 for key in rest if OVERDUE <= now - last[key] < STALE)
        chosen = first + rest[:max(quota - len(first), late, 0)]
    if limit is not None:
        # 取る数の上限（全店の回・7〜14 日の店を割り当てを超えて取る枠にも効く）。超えた分は「試した」に数えず、次の回に回る。
        # 公式サイトに止められた後の歌広場が使う（update_utahiro_prices.py）
        chosen = chosen[:max(0, limit)]
    seen.attempted(state, source, chosen, now)
    if loaded and recording():
        seen.save(state)
    return chosen


def recording() -> bool:
    """試した記録を source/seen.json に残すのは Actions での実際の巡回だけ（テストや手元の実行では書かない）"""
    return os.environ.get("GITHUB_ACTIONS") == "true" and not os.environ.get("JANKARA_TESTING")
