#!/usr/bin/env bash
# 先の日付で落ちる試験を、先に見つける（.github/workflows/future-tests.yml が毎週流す。README「先の日付の試験」）。
#
# 時計を FUTURE_DAYS 日（既定 7・35・100）だけ先にずらして、毎日の関門・公開の段と同じ試験と変換を流す。
# 日付が進んだだけで落ちる試験（refresh.yml の関門が落ちると、巡回も公開もしない）や、期限の来た決まりが、
# 本当にその日になる前に分かる。公式サイトには接続しない・巡回しない・リポジトリに書かない（作業用の写しの dist/ と build/ は
# 変換で書き換わる。コミットも push もしない）。
#
# 使い方: bash scripts/future_tests.sh <出力フォルダ>
#   出力フォルダ/summary.md   落ちたものの一覧とログの末尾（落ちたものが無ければ作らない）
#   出力フォルダ/d<日数>/<段>.log   段ごとの全文
# 終了コード: 0 は全部通った、1 は落ちたものがある（summary.md がある）、2 は流せなかった（faketime が無いなど）
#
# 環境変数: FUTURE_DAYS（既定 "7 35 100"）、FUTURE_FAKETIME（既定 faketime。手元の試しで別のものに差し替える）
set -uo pipefail

# ---- ずらした時計の下で流す部分（外側が faketime の下で自分を --inner で呼ぶ） ----
inner() {
  local out=$1 days=$FUTURE_D
  local dir="$out/d$days"
  mkdir -p "$dir"
  : > "$dir/status"

  # 時計が本当にずれているかを、python と node の両方で確かめる（ずれていない回は、通っても意味が無い）
  python -c 'import os, sys, time
real = int(os.environ["REAL_EPOCH"]); days = int(os.environ["FUTURE_D"])
sys.exit(0 if time.time() - real >= days * 86400 - 3600 else 1)' > "$dir/clock.log" 2>&1
  local py_clock=$?
  node -e 'const real = Number(process.env.REAL_EPOCH), days = Number(process.env.FUTURE_D);
process.exit((Date.now() / 1000 - real) >= days * 86400 - 3600 ? 0 : 1);' >> "$dir/clock.log" 2>&1
  local node_clock=$?
  if [ "$py_clock" != 0 ] || [ "$node_clock" != 0 ]; then
    echo "時計がずれていません（python=$py_clock node=$node_clock）。faketime が効いていないので、この日数の試験は流しません" | tee -a "$dir/clock.log"
    echo "clock 1" >> "$dir/status"
    return 0
  fi
  echo "時計: $(date -u '+%F %T') UTC（+${days} 日）"

  # 段を 1 つ流す。出力は書きながら表示し、全文をログに残す。落ちても次の段を流す
  stage() {
    local name=$1 code
    shift
    echo "---- +${days} 日: ${name} ----"
    timeout -k 30 2400 "$@" 2>&1 | tee "$dir/$name.log"
    code=${PIPESTATUS[0]}
    echo "$name $code" >> "$dir/status"
  }

  # 変換（data-safety.yml・push_data.sh と同じ前準備。試験が build/・dist/ を読む）
  stage convert node scripts/convert.mjs

  # 毎日の関門（refresh.yml の「Test parsers」）と同じ集合: tests/test_*.py から test_v3_* と test_workflow_ci.py を除く
  stage python python - <<'EOF'
import sys
import unittest
from pathlib import Path
sys.path.insert(0, "tests")
names = sorted(path.stem for path in Path("tests").glob("test_*.py")
               if not path.name.startswith("test_v3_") and path.name != "test_workflow_ci.py")
result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromNames(names))
sys.exit(0 if result.wasSuccessful() else 1)
EOF

  # 変換の試験（data-safety.yml と同じ。v3 の試験もここで流れる）
  stage node node --test --test-timeout=600000 tests/*.test.mjs

  # v3 の関門（push_data.sh と同じ: 実データの無い写しで、v3 の試験を V3_GATE=1 で流す）
  local sandbox
  sandbox=$(mktemp -d)
  cp -R scripts tests schema data "$sandbox"/
  (cd "$sandbox" && export V3_GATE=1 && stage v3-python python -m unittest discover -s tests -p "test_v3_*.py")
  # 写しの中で動かした段の記録は、外のフォルダに書いてある（dir は絶対パス）。写しは消す
  rm -rf "$sandbox"

  # v3 の本番の変換（push_data.sh の v3 の段と同じ。build/v3 に書くだけで通信しない）。終了コードが 0 でないのは、規則の期限切れや
  # 祝日の年の不足（2029-01-01 から common を作れない）などで、必須の名前（common・chains・jankara）を作れなくなったとき。
  # 期限の近い・過ぎた知らせ（::warning::）だけのときは 0（その知らせは毎日の v3 の段が issue に書く）
  stage v3-convert node scripts/v3/convert_v3.mjs
}

# ---- 外側（本物の時計） ----
if [ "${1:-}" = "--inner" ]; then
  shift
  inner "$1"
  exit 0
fi

out=${1:-}
if [ -z "$out" ]; then
  echo "使い方: bash scripts/future_tests.sh <出力フォルダ>" >&2
  exit 2
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
faketime_cmd=${FUTURE_FAKETIME:-faketime}
if ! command -v "$faketime_cmd" > /dev/null 2>&1; then
  echo "::error::$faketime_cmd がありません（sudo apt-get install -y faketime）"
  exit 2
fi
repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo" || exit 2

# 試験の出力に出る ::error:: などを、本物の注記にしない（refresh.yml の「Test parsers」と同じ。AUTO-04）。
# GitHub Actions の中だけ、推測できない合言葉で止める
if [ -n "${GITHUB_ACTIONS:-}" ]; then
  stop_token="$(python -I -c 'import secrets; print(secrets.token_hex(16))')"
  echo "::stop-commands::${stop_token}"
  trap 'echo "::${stop_token}::"' EXIT
fi

# 試験は公式サイトに接続しない。巡回の錠・プロキシは使わない
export JANKARA_TESTING=1
# 時計のずれが、待ち時間の計算（単調な時計）を狂わせないようにする（libfaketime の既定は単調な時計もずらす）
export DONT_FAKE_MONOTONIC=1 FAKETIME_DONT_FAKE_MONOTONIC=1
export PYTHONDONTWRITEBYTECODE=1

summary="$out/summary.md"
rm -f "$summary"
failed=0
for days in ${FUTURE_DAYS:-7 35 100}; do
  case "$days" in ''|*[!0-9]*) echo "::error::FUTURE_DAYS は日数（整数）の並びです: $days"; exit 2 ;; esac
  real_epoch=$(date +%s)
  REAL_EPOCH=$real_epoch FUTURE_D=$days "$faketime_cmd" -f "+${days}d" bash "$0" --inner "$out"
  inner_code=$?
  status="$out/d$days/status"
  if [ "$inner_code" != 0 ] || [ ! -s "$status" ]; then
    # 段の記録が無い（faketime や bash が動かなかった）
    mkdir -p "$out/d$days"
    echo "run $inner_code" >> "$status"
  fi
  date_label=$(date -u -d "@$((real_epoch + days * 86400))" +%F 2> /dev/null || echo '?')
  while read -r stage code; do
    [ "$code" = 0 ] && continue
    failed=1
    log="$out/d$days/$stage.log"
    {
      echo "### +${days} 日（${date_label} ごろ）: ${stage}（終了コード ${code}）"
      echo
      if [ -f "$log" ]; then
        # 落ちた試験の名前（unittest は FAIL:/ERROR:、node:test は not ok / ✖）
        names=$(grep -E '^(FAIL|ERROR): |^\s*not ok [0-9]+ - |^\s*✖ ' "$log" | sed -E 's/^\s+//' | sort -u | head -n 40 || true)
        if [ -n "$names" ]; then
          echo "落ちた試験:"
          echo
          printf '%s\n' "$names" | sed 's/^/- `/; s/$/`/'
          echo
        fi
        echo "ログの末尾:"
        echo
        echo '~~~~~text'
        tail -n 40 "$log" | cut -c1-400 | sed 's/~~~~~/~~~~/g'
        echo '~~~~~'
      else
        echo "（この段のログがありません）"
      fi
      echo
    } >> "$summary"
  done < "$status"
done

if [ "$failed" = 1 ]; then
  echo "先の日付で落ちた試験があります（$summary）"
  exit 1
fi
echo "先の日付（${FUTURE_DAYS:-7 35 100} 日後）でも、全部の試験が通りました"
exit 0
