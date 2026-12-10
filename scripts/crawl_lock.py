#!/usr/bin/env python3
"""巡回の錠: 公式サイトを巡回するワークフローを、6 時間に 1 回しか始められないようにする。

    python3 -I scripts/crawl_lock.py acquire <名前>   錠を取る（ワークフローの gate ジョブ）
    python3 -I scripts/crawl_lock.py confirm <名前>   錠がこの実行のものか確かめる（公式サイトに通信するジョブの最初）
    python3 -I scripts/crawl_lock.py status  <名前>   最後に始まった時刻と、次に始められる時刻を出す（読むだけ）

名前は refresh（refresh.yml）・ocr（ocr.yml）・round1（round1-b30.yml）。錠は名前ごとに別で、origin のブランチ
`crawl-lock/<名前>` の `lock.json`（最後に巡回を始めた時刻と、その実行の番号）に置く。

決まり:
- 最後に始めた時刻から MIN_INTERVAL（6 時間）たっていなければ、始めない（定期実行・手動・やり直しのどれでも同じ）。
  間隔は定数で、引数や環境変数では変えられない。
- 錠は、巡回を始める前に、新しいコミットを force なしで push して取る。同時に 2 つの実行が取ろうとしても、git の
  「元の値が同じときだけ書き換える」決まりで 1 つしか通らない。
- 読めない・壊れている・時刻が未来・push の結果が分からないときは、始めない（安全側。エラーで終わり、後のジョブは動かない）。
- 「失敗したジョブだけやり直す」は gate を流し直さないので、通信するジョブの側でも confirm で確かめる。錠の実行の番号と
  やり直しの回数（GITHUB_RUN_ID・GITHUB_RUN_ATTEMPT）が自分と同じでなければ、始めない。

結果は `crawl=yes`（始めてよい）か `crawl=no`（まだ 6 時間たっていない）を GITHUB_OUTPUT に書く。crawl=no は失敗では
ない（終了 0）。エラーは終了 1（crawl=yes は書かない）。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

MIN_INTERVAL = 6 * 60 * 60
# push の後に origin の値を確かめる回数と、その間の待ち（秒）
CHECK_TRIES = 3
CHECK_PAUSE = 5
NAMES = ("refresh", "ocr", "round1")
LOCK_FILE = "lock.json"
# 実行する機械の時計のずれとして許す秒。錠の時刻がこれより先なら、壊れた錠として始めない
CLOCK_SKEW = 300
SCHEMA = 1


class LockError(Exception):
    """錠の状態が分からない。巡回は始めない。"""


def ref_name(name: str) -> str:
    if name not in NAMES:
        raise LockError(f"知らない錠の名前: {name}")
    return f"refs/heads/crawl-lock/{name}"


def git(repo: Path, *args: str, check: bool = True, stdin: str | None = None,
        env: dict | None = None) -> subprocess.CompletedProcess:
    # 入力はバイトのまま渡す（文字のモードだと、Windows で改行が CRLF になり、ファイルの名前に CR が付く）
    raw = subprocess.run(["git", *args], cwd=repo, input=None if stdin is None else stdin.encode("utf-8"),
                         capture_output=True, env={**os.environ, **(env or {})})
    result = subprocess.CompletedProcess(raw.args, raw.returncode, raw.stdout.decode("utf-8", "replace"),
                                         raw.stderr.decode("utf-8", "replace"))
    if check and result.returncode != 0:
        raise LockError(f"git {args[0]} が失敗しました（終了 {result.returncode}）: {result.stderr.strip()[:300]}")
    return result


def remote_sha(repo: Path, remote: str, name: str) -> str | None:
    """origin の錠のブランチの今のコミット。ブランチが無ければ None。分からなければ LockError。"""
    result = git(repo, "ls-remote", "--exit-code", remote, ref_name(name), check=False)
    if result.returncode == 2:
        return None
    if result.returncode != 0:
        raise LockError(f"錠のブランチを読めません（終了 {result.returncode}）: {result.stderr.strip()[:300]}")
    lines = [line.split() for line in result.stdout.splitlines() if line.strip()]
    if len(lines) != 1 or len(lines[0]) != 2 or lines[0][1] != ref_name(name) or len(lines[0][0]) < 40:
        raise LockError(f"錠のブランチの返事が読めません: {result.stdout.strip()[:200]}")
    return lines[0][0]


def read_lock(repo: Path, remote: str, name: str) -> tuple[str | None, dict | None]:
    """(今のコミット, 錠の中身)。まだ 1 回も取られていなければ (None, None)。"""
    sha = remote_sha(repo, remote, name)
    if sha is None:
        return None, None
    # 浅い写し（Actions の checkout の既定）では 1 コミットだけ取る。全履歴の写し（round1-b30.yml の fetch-depth: 0）に
    # --depth を付けると、その写しが浅い写しに変わるので付けない（錠の履歴は小さい）
    shallow = git(repo, "rev-parse", "--is-shallow-repository").stdout.strip() == "true"
    git(repo, "fetch", "--quiet", "--no-tags", *(["--depth=1"] if shallow else []), remote, ref_name(name))
    fetched = git(repo, "rev-parse", "FETCH_HEAD").stdout.strip()
    if fetched != sha:
        # ls-remote と fetch の間に別の実行が錠を取った。新しいほうを読む
        sha = fetched
    text = git(repo, "show", f"{sha}:{LOCK_FILE}").stdout
    try:
        lock = json.loads(text)
    except ValueError as error:
        raise LockError(f"錠の中身が JSON ではありません: {error}") from error
    if not isinstance(lock, dict):
        raise LockError("錠の中身がオブジェクトではありません")
    return sha, lock


def started_at(lock: dict, now: int) -> int:
    value = lock.get("started_at")
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise LockError(f"錠の started_at が不正です: {value!r}")
    if value > now + CLOCK_SKEW:
        # 極端な値（9999 年より後など）は日付にできないので、数のまま書く
        raise LockError(f"錠の started_at が未来です（{value}。今は {now} = {iso(now)}）")
    return value


def wait_seconds(lock: dict | None, now: int) -> int:
    """次に始められるまでの秒。0 なら始めてよい。錠が壊れていれば LockError。"""
    if lock is None:
        return 0
    return max(0, started_at(lock, now) + MIN_INTERVAL - now)


def iso(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_identity(environ=os.environ) -> dict:
    return {"run_id": str(environ.get("GITHUB_RUN_ID", "")), "run_attempt": str(environ.get("GITHUB_RUN_ATTEMPT", "")),
            "event": str(environ.get("GITHUB_EVENT_NAME", "")), "workflow": str(environ.get("GITHUB_WORKFLOW", ""))}


def acquire(repo: Path, remote: str, name: str, now: int, identity: dict) -> tuple[bool, str]:
    """錠を取る。(取れたか, 説明)。取れなかった＝まだ 6 時間たっていないか、別の実行が先に取った。"""
    for key in ("run_id", "run_attempt"):
        if not identity.get(key):
            # GitHub Actions の外（手元）で動かすと、だれのものでもない錠を取って 6 時間の巡回を止めてしまう
            raise LockError(f"この実行の {key} が分かりません（錠を取るのは GitHub Actions の実行だけです。見るだけなら status）")
    old, lock = read_lock(repo, remote, name)
    wait = wait_seconds(lock, now)
    if wait > 0:
        last = started_at(lock, now)
        return False, (f"前の巡回の開始（{iso(last)}）から 6 時間たっていません。"
                       f"次に始められるのは {iso(last + MIN_INTERVAL)}（あと {wait // 60 + 1} 分）")
    body = json.dumps({"schema": SCHEMA, "name": name, "started_at": now, "started_at_iso": iso(now), **identity},
                      ensure_ascii=False, indent=1, sort_keys=True) + "\n"
    blob = git(repo, "hash-object", "-w", "--stdin", stdin=body).stdout.strip()
    tree = git(repo, "mktree", stdin=f"100644 blob {blob}\t{LOCK_FILE}\n").stdout.strip()
    who = {"GIT_AUTHOR_NAME": "crawl-lock", "GIT_AUTHOR_EMAIL": "crawl-lock@users.noreply.github.com",
           "GIT_COMMITTER_NAME": "crawl-lock", "GIT_COMMITTER_EMAIL": "crawl-lock@users.noreply.github.com",
           "GIT_AUTHOR_DATE": f"{now} +0000", "GIT_COMMITTER_DATE": f"{now} +0000"}
    parents = ["-p", old] if old else []
    commit = git(repo, "commit-tree", tree, *parents, "-m", f"crawl-lock: {name} {iso(now)}", env=who).stdout.strip()
    # force なし: origin の今の値が old（無ければ「無い」）のときだけ通る。別の実行が先に取っていれば断られる
    push = git(repo, "push", "--quiet", remote, f"{commit}:{ref_name(name)}", check=False)
    # 結果は origin の今の値で確かめる。読めないときは少し待って読み直す（読めないままなら LockError。巡回は始めない）
    for attempt in range(CHECK_TRIES):
        try:
            current = remote_sha(repo, remote, name)
            break
        except LockError:
            if attempt == CHECK_TRIES - 1:
                raise
            time.sleep(CHECK_PAUSE)
    if current == commit:
        return True, f"錠を取りました（{iso(now)}）。次に始められるのは {iso(now + MIN_INTERVAL)}"
    if push.returncode != 0 and current != old:
        return False, "別の実行が先に錠を取りました"
    raise LockError(f"錠の push の結果が分かりません（終了 {push.returncode}）: {push.stderr.strip()[:300]}")


def confirm(repo: Path, remote: str, name: str, now: int, identity: dict) -> str:
    """錠が、この実行（同じ番号・同じやり直しの回）が取ったものか。違えば LockError。"""
    _, lock = read_lock(repo, remote, name)
    if lock is None:
        raise LockError("錠がまだ取られていません")
    started_at(lock, now)
    for key in ("run_id", "run_attempt"):
        if not identity.get(key):
            raise LockError(f"この実行の {key} が分かりません")
        if str(lock.get(key, "")) != identity[key]:
            raise LockError(f"錠はこの実行のものではありません（錠の {key}={lock.get(key)!r}、この実行は {identity[key]!r}）。"
                            "やり直すときは、実行全体をやり直してください（gate が 6 時間を確かめます）")
    return f"錠はこの実行のものです（開始 {lock.get('started_at_iso')}）"


def write_output(value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(f"crawl={value}\n")


def main(argv: list[str]) -> int:
    # -I で動かすと PYTHONIOENCODING が効かない。注記の日本語を、どの環境でも UTF-8 で出す
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    if len(argv) != 2 or argv[0] not in ("acquire", "confirm", "status"):
        print(__doc__, file=sys.stderr)
        return 2
    command, name = argv
    repo, remote, now = Path.cwd(), "origin", int(time.time())
    try:
        if command == "acquire":
            taken, message = acquire(repo, remote, name, now, run_identity())
            write_output("yes" if taken else "no")
            print(f"::notice::crawl-lock/{name}: {message}" + ("" if taken else "。この実行は巡回しません"))
        elif command == "confirm":
            print(f"crawl-lock/{name}: {confirm(repo, remote, name, now, run_identity())}")
        else:
            _, lock = read_lock(repo, remote, name)
            if lock is None:
                print(f"crawl-lock/{name}: まだ 1 回も取られていません")
            else:
                last = started_at(lock, now)
                wait = wait_seconds(lock, now)
                print(f"crawl-lock/{name}: 最後の開始 {iso(last)}（実行 {lock.get('run_id')}）。"
                      + (f"次に始められるのは {iso(last + MIN_INTERVAL)}（あと {wait // 60 + 1} 分）" if wait else "いま始められます"))
    except LockError as error:
        print(f"::error::crawl-lock/{name}: {error}。巡回は始めません")
        return 1
    except Exception as error:  # noqa: BLE001  思わぬ失敗でも、注記を出して巡回を始めない
        print(f"::error::crawl-lock/{name}: 思わぬ失敗です（{type(error).__name__}: {str(error)[:200]}）。巡回は始めません")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
