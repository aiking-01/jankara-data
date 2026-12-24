#!/usr/bin/env bash
# 先の日付で落ちる試験を、先に見つける（.github/workflows/future-tests.yml が毎週流す。README「先の日付の試験」）。
#
# 時計を FUTURE_DAYS 日（既定 7・35・100）だけ先にずらして、毎日の関門・公開の段と同じ試験と変換を流す。
# 日付が進んだだけで落ちる試験（refresh.yml の関門が落ちると、巡回も公開もしない）や、期限の来た決まりが、
# 本当にその日になる前に分かる。公式サイトには接続しない・巡回しない・リポジトリに書かない（作業用の写しの dist/ と build/ は
# 変換で書き換わる。コミットも push もしない）。
#
# 使い方: bash scripts/future_tests.sh <出力フォルダ>
#   出力フォルダ/summary.md         日数ごとの一覧・落ちた試験・流せなかったもの（どちらも無ければ作らない）
#   出力フォルダ/d<日数>/<段>.log   段ごとの全文
#   出力フォルダ/d<日数>/status     段ごとの結果（「段 終了コード」。流せなかった段は「段 NA 理由」）
#   出力フォルダ/incomplete         全部の日数を流し終える前は在る（時間切れで途中で止まった週の目印）
# 終了コード: 0 は全部通った。1 は落ちた試験がある。2 は流せなかったものがある（時計がずれない・段の記録が無い・
#   試験が 0 件・faketime が無い・日数が無いなど。落ちた試験が無いとき）。落ちた試験と流せなかったものの両方があるときは 1
#   （落ちた試験を先に知らせる）。段が時間切れで打ち切られたときは、落ちた試験として 1
#
# 環境変数: FUTURE_DAYS（既定 "7 35 100"。毎週の実行はワークフローが 7 の倍数でない日数を渡す）、FUTURE_FAKETIME（既定 faketime。手元の試しで別のものに差し替える）
set -uo pipefail

# 時計の確かめが通った日数に、記録がそろっているはずの段（時計がずれた日数は clock だけ）
ALL_STAGES="convert python node v3-python v3-node v3-convert"

# 段の記録を書く。引数: 段 終了コード（流せなかったときは NA と理由）
record_stage() {
  echo "$*" >> "$FUTURE_STATUS"
}

# ログから、試験の件数を取り出す。python は「Ran N tests」、node は TAP の「# tests N」か spec の「ℹ tests N」。読めなければ空
count_tests() {
  local kind=$1 log=$2
  [ -f "$log" ] || return 0
  case "$kind" in
    python) tr -d '\r' < "$log" | grep -E '^Ran [0-9]+ tests? in ' | tail -n 1 | sed -E 's/^Ran ([0-9]+) .*/\1/' ;;
    node) tr -d '\r' < "$log" | grep -E '^(# |ℹ )tests [0-9]+' | tail -n 1 | sed -E 's/^[^0-9]*([0-9]+).*/\1/' ;;
  esac
  return 0
}

# 段の名前から、ログの種類（件数の数え方と、落ちた中身の取り出し方）
kind_of() {
  case "$1" in
    python | v3-python) echo python ;;
    node | v3-node) echo node ;;
    *) echo none ;;
  esac
}

# summary に載せる 1 つの段の書き出し（文字数で切る・UTF-8 の読みは errors="replace"・各行を 4 つの空白で字下げ（囲みが壊れない）・
# @ の後ろにゼロ幅の空白を入れる（通知にならない）・落ちた中身の取り出し）。引数: failed か unrun、種類、ログ
IFS= read -r -d '' EXCERPT_PY <<'PY'
import re
import sys

mode, kind, path = sys.argv[1:4]
sys.stdout.reconfigure(encoding="utf-8", newline="\n")
LIMIT = 400
ZWSP = "​"


def clean(line):
    line = "".join(ch for ch in line.rstrip("\r\n") if ch == "\t" or ch >= " ")
    if len(line) > LIMIT:
        line = line[:LIMIT] + " …"
    return line.replace("@", "@" + ZWSP)


def block(rows):
    print()
    for row in rows:
        print("    " + clean(row))
    print()


try:
    with open(path, encoding="utf-8", errors="replace") as handle:
        lines = handle.read().splitlines()
except OSError:
    print("（この段のログがありません）")
    sys.exit(0)

if mode == "failed":
    pattern = re.compile(r"^(FAIL|ERROR): |^\s*not ok [0-9]+ - |^\s*✖ ")
    names = sorted({re.sub(r"^\s+", "", line.rstrip("\r")) for line in lines if pattern.search(line)})[:40]
    if names:
        print("落ちた試験:")
        print()
        for name in names:
            print("- `" + clean(name[:300]).replace("`", "'") + "`")
        print()
    body = []
    to_end = False
    if kind == "node":
        # node:test は、落ちた試験（not ok）の直後に失敗の中身（YAML。... で終わる）を出す
        i = 0
        while i < len(lines):
            if re.match(r"\s*not ok [0-9]+", lines[i]):
                j = i + 1
                while j < len(lines) and j - i < 30:
                    if re.match(r"\s*\.\.\.\s*$", lines[j]):
                        j += 1
                        break
                    if re.match(r"\s*(ok|not ok) [0-9]+", lines[j]):
                        break
                    j += 1
                body.extend(lines[i:j])
                i = j
            else:
                i += 1
        if not body:
            for index, line in enumerate(lines):
                if "✖ failing tests" in line:
                    body = lines[index:]
                    break
    elif kind == "python":
        # unittest は、落ちた試験の中身を ===== の行から、最後の件数の前に出す
        for index, line in enumerate(lines):
            if re.match(r"^={50,}\s*$", line):
                body = lines[index:]
                to_end = True
                break
    if body:
        print("失敗の中身:")
        cut = len(body) > 60
        if cut:
            body = body[:60] + ["…（以降は省略。全文は実行ログ）"]
        block(body)
        if cut or not to_end:
            print("ログの末尾:")
            block(lines[-15:])
    else:
        print("ログの末尾:")
        block(lines[-40:])
else:
    print("ログの末尾:")
    block(lines[-15:])
PY

# ---- ずらした時計の下で流す部分（外側が faketime の下で自分を --inner で呼ぶ） ----
inner() {
  local out=$1 days=$FUTURE_D
  local dir="$out/d$days"
  mkdir -p "$dir"
  export FUTURE_STATUS="$dir/status"
  : > "$FUTURE_STATUS"

  # 時計が本当にずれているかを、python と node の両方で確かめる（ずれていない回は、通っても意味が無い。流せなかった日数として記録する）
  timeout -k 5 60 python -c 'import os, sys, time
real = int(os.environ["REAL_EPOCH"]); days = int(os.environ["FUTURE_D"])
sys.exit(0 if time.time() - real >= days * 86400 - 3600 else 1)' > "$dir/clock.log" 2>&1
  local py_clock=$?
  timeout -k 5 60 node -e 'const real = Number(process.env.REAL_EPOCH), days = Number(process.env.FUTURE_D);
process.exit((Date.now() / 1000 - real) >= days * 86400 - 3600 ? 0 : 1);' >> "$dir/clock.log" 2>&1
  local node_clock=$?
  if [ "$py_clock" != 0 ] || [ "$node_clock" != 0 ]; then
    echo "時計がずれていません（python=$py_clock node=$node_clock）。faketime が効いていないので、この日数の試験は流しません" | tee -a "$dir/clock.log"
    record_stage clock NA "時計がずれていません（python=$py_clock node=$node_clock）。faketime が効いていないので、この日数の試験は流していません"
    return 0
  fi
  echo "時計: $(date -u '+%F %T') UTC（+${days} 日）"

  # 段を 1 つ流す。引数: 段の名前 種類（python・node・none。件数の数え方）打ち切りの秒数 コマンド...
  # 出力は書きながら表示し、全文をログに残す。落ちても次の段を流す。
  # 終了コードが 0 でも、試験が 0 件・件数が読めないときは、通ったとは扱わず、流せなかった段として記録する
  stage() {
    local name=$1 kind=$2 limit=$3 code count began=$SECONDS
    shift 3
    echo "---- +${days} 日: ${name} ----"
    timeout -k 10 "$limit" "$@" 2>&1 | tee "$dir/$name.log"
    code=${PIPESTATUS[0]}
    # 所要時間を実行ログに残す（打ち切りの値を実測で見直すため）
    echo "---- +${days} 日: ${name} 終了コード ${code}・$((SECONDS - began)) 秒（打ち切り ${limit} 秒） ----"
    # 打ち切られた段（124。-k の強制終了は 137）は、件数が 0・読めなくても、落ちた段として記録する
    if [ "$kind" = none ] || [ "$code" = 124 ] || [ "$code" = 137 ]; then
      record_stage "$name" "$code"
      return 0
    fi
    count=$(count_tests "$kind" "$dir/$name.log")
    if [ "$count" = 0 ]; then
      record_stage "$name" NA "試験が 0 件でした（終了コード $code）"
    elif [ -z "$count" ] && [ "$code" = 0 ]; then
      record_stage "$name" NA "ログから試験の件数を読めません（終了コード 0）"
    else
      record_stage "$name" "$code"
    fi
  }

  # 段ごとの打ち切りは、手元の所要時間（python の関門 約 5 分・node 約 3 分）に余裕を足した値。
  # 全部を足して 3 日数を掛けても、ワークフローの「Run tests」の段（120 分）に収まる（時計の確かめ 2 分を含めて 1 日 35 分）

  # 変換（data-safety.yml・push_data.sh と同じ前準備。試験が build/・dist/ を読む）
  stage convert none 240 node scripts/convert.mjs

  # 毎日の関門（refresh.yml の「Test parsers」）と同じ集合: tests/test_*.py から test_v3_* と test_workflow_ci.py を除く
  stage python python 720 python - <<'EOF'
import sys
import unittest
from pathlib import Path
sys.path.insert(0, "tests")
names = sorted(path.stem for path in Path("tests").glob("test_*.py")
               if not path.name.startswith("test_v3_") and path.name != "test_workflow_ci.py")
result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromNames(names))
sys.exit(0 if result.wasSuccessful() else 1)
EOF

  # 変換の試験（data-safety.yml と同じ。v3 の試験もここで流れる。実データの v3 の試験は毎日の流れでは知らせるだけ）
  stage node node 480 node --test --test-timeout=600000 tests/*.test.mjs

  # v3 の関門（push_data.sh と同じ: 実データの無い写しで、v3 の試験を V3_GATE=1 で流す。python と node の両方）
  local sandbox rc
  sandbox=$(mktemp -d)
  if cp -R scripts tests schema data "$sandbox"/ 2> "$dir/v3-sandbox.log"; then
    (
      cd "$sandbox" || exit 99
      export V3_GATE=1
      stage v3-python python 240 python -m unittest discover -s tests -p "test_v3_*.py"
      stage v3-node node 240 node --test --test-timeout=120000 tests/v3_*.test.mjs
    )
    rc=$?
    # 写しの中で動かした段の記録は、外のフォルダに書いてある（dir は絶対パス）
    if [ "$rc" = 99 ]; then
      echo "写しの中へ移れませんでした（$sandbox）" | tee "$dir/v3-python.log" > "$dir/v3-node.log"
      record_stage v3-python 1
      record_stage v3-node 1
    fi
  else
    echo "v3 の関門の写しを作れませんでした（cp -R scripts tests schema data の失敗）" | tee -a "$dir/v3-sandbox.log" > /dev/null
    cp "$dir/v3-sandbox.log" "$dir/v3-python.log"
    cp "$dir/v3-sandbox.log" "$dir/v3-node.log"
    record_stage v3-python 1
    record_stage v3-node 1
  fi
  # 写しは消す
  rm -rf "$sandbox"

  # v3 の本番の変換（push_data.sh の v3 の段と同じ。build/v3 に書くだけで通信しない）。終了コードが 0 でない（2）のは、名前を
  # 1 つ以上作れなかったとき（必須の名前 common・chains・jankara でも、必須でない名前でも 2。例: 祝日の年の不足で 2029-01-01 から
  # common を作れない）。期限の近い・過ぎた知らせ（::warning::）だけのときは 0（その知らせは毎日の v3 の段が issue に書く）
  stage v3-convert none 120 node scripts/v3/convert_v3.mjs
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
  echo "::error::$faketime_cmd がありません（sudo apt-get install -y faketime）。試験は流せませんでした"
  exit 2
fi
script_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo" || exit 2

# 日数: 整数の並び。1 つも無い（空白だけ）のも、流せなかった扱い
day_list=()
for days in ${FUTURE_DAYS:-7 35 100}; do
  case "$days" in ''|*[!0-9]*) echo "::error::FUTURE_DAYS は日数（整数）の並びです: $days"; exit 2 ;; esac
  day_list+=("$days")
done
if [ "${#day_list[@]}" = 0 ]; then
  echo "::error::FUTURE_DAYS に日数がありません。試験は流せませんでした"
  exit 2
fi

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
list_file="$out/list.md"
failed_file="$out/details_failed.md"
unrun_file="$out/details_unrun.md"
rm -f "$summary" "$list_file" "$failed_file" "$unrun_file"
: > "$list_file"
: > "$failed_file"
: > "$unrun_file"
# 最後まで流し終えたら消す。残っていれば、時間切れなどで途中で止まった週
: > "$out/incomplete"

# summary.md は日数が済むたびに作り直す（途中で止まっても、そこまでの結果が残る）。
# 先頭は日数ごとの一覧（数行。本文を切られても残る）、そのあとに落ちた試験と流せなかったものの詳細
write_summary() {
  if [ ! -s "$failed_file" ] && [ ! -s "$unrun_file" ]; then
    rm -f "$summary"
    return 0
  fi
  {
    echo "## 日数ごとの結果"
    echo
    cat "$list_file"
    echo
    if [ -s "$failed_file" ]; then
      echo "## 落ちた試験"
      echo
      cat "$failed_file"
    fi
    if [ -s "$unrun_file" ]; then
      echo "## 流せなかったもの"
      echo
      cat "$unrun_file"
    fi
  } > "$summary.part"
  mv "$summary.part" "$summary"
}

failed=0
unrun=0
for days in "${day_list[@]}"; do
  real_epoch=$(date +%s)
  rm -rf "$out/d$days"
  mkdir -p "$out/d$days"
  status="$out/d$days/status"
  REAL_EPOCH=$real_epoch FUTURE_D=$days "$faketime_cmd" -f "+${days}d" bash "$script_path" --inner "$out"
  inner_code=$?
  # 試験が流れたことを確かめる。記録が無い・足りない段は、流せなかった段として書く（0 を書かない）
  if [ ! -s "$status" ]; then
    echo "run NA 時計をずらした手順が何も記録しませんでした（終了コード $inner_code）" >> "$status"
  else
    if grep -q '^clock ' "$status"; then expected="clock"; else expected=$ALL_STAGES; fi
    for name in $expected; do
      grep -q "^$name " "$status" || echo "$name NA 記録がありません（手順が途中で止まりました）" >> "$status"
    done
    if [ "$inner_code" != 0 ]; then
      echo "run NA 時計をずらした手順が終了コード $inner_code で終わりました" >> "$status"
    fi
  fi
  date_label=$(date -u -d "@$((real_epoch + days * 86400))" +%F 2> /dev/null || echo '?')
  day_failed=""
  day_unrun=""
  while read -r stage code reason; do
    [ -z "$stage" ] && continue
    [ "$code" = 0 ] && continue
    log="$out/d$days/$stage.log"
    [ "$stage" = clock ] && log="$out/d$days/clock.log"
    kind=$(kind_of "$stage")
    if [ "$code" = NA ]; then
      unrun=1
      day_unrun="${day_unrun:+$day_unrun、}${stage}"
      {
        echo "### +${days} 日（${date_label} ごろ）: ${stage}"
        echo
        echo "流せませんでした: ${reason}"
        echo
        if [ -f "$log" ]; then python -I -c "$EXCERPT_PY" unrun "$kind" "$log"; fi
      } >> "$unrun_file"
    else
      failed=1
      note=""
      case "$code" in
        124) note="。時間切れで打ち切りました" ;;
        137) note="。時間切れで強制終了したか、外から強制終了されました（メモリ不足など）" ;;
      esac
      day_failed="${day_failed:+$day_failed、}${stage}（${code}）"
      {
        echo "### +${days} 日（${date_label} ごろ）: ${stage}（終了コード ${code}${note}）"
        echo
        python -I -c "$EXCERPT_PY" failed "$kind" "$log"
        echo
      } >> "$failed_file"
    fi
  done < "$status"
  line="- +${days} 日（${date_label} ごろ）:"
  if [ -z "$day_failed" ] && [ -z "$day_unrun" ]; then
    line="$line 全部通った"
  else
    [ -n "$day_failed" ] && line="$line 落ちた試験の段: ${day_failed}。"
    [ -n "$day_unrun" ] && line="$line 流せなかった: ${day_unrun}。"
  fi
  echo "$line" >> "$list_file"
  write_summary
done

# 最後まで流し終えた
rm -f "$out/incomplete"
# ここから先の ::error:: は本物の注記にする（試験の出力はもう出ない）。止めていた注記を先に戻す
if [ -n "${stop_token:-}" ]; then
  trap - EXIT
  echo "::${stop_token}::"
fi
if [ "$failed" = 1 ]; then
  echo "::error::先の日付で落ちた試験があります（$summary）"
  [ "$unrun" = 1 ] && echo "流せなかった日数・段もあります（同じ summary に書いてあります）"
  exit 1
fi
if [ "$unrun" = 1 ]; then
  echo "::error::先の日付の試験の一部を流せませんでした（$summary）。通ったとは扱いません"
  exit 2
fi
echo "先の日付（${FUTURE_DAYS:-7 35 100} 日後）でも、全部の試験が通りました"
exit 0
