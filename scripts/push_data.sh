#!/usr/bin/env bash
# 元データを積み、最新の main の上で dist を作り直してプッシュする。
#
# 使い方: bash scripts/push_data.sh <コミットメッセージ> <元データのパス>...
#
# refresh.yml と ocr.yml は別々に動き、どちらも dist を書き換える。dist は圧縮ファイルなので、
# 後からプッシュする側は rebase でぶつかる。元データはおおむねワークフローごとに別のファイルなのでぶつからない。
# そこで元データだけを先に積み、プッシュに失敗したら dist を捨てて、相手の結果を含む最新の上で作り直す。
# ただし source/seen.json と source/quarantine.json は、どちらのワークフローも積む（下の git add。検査の修復と
# 隔離の知らせが書き換える）。重なった 2 つの実行が両方とも書き換えると、後の側の rebase がぶつかって止まり、
# その回は何も push しない（set -e。翌回に戻る。FIXOPS-05。まれ）
# 検査は --repair で動かす。異常のあった店は今回は配らず、店に結び付かない異常はそのチェーンだけ前回の
# 元データに戻して、残りのチェーンは公開する（1 件の異常で全部を止めると、人が直すまで何も更新されない）。
# 修復した後も検査に通らなければ、何もプッシュせずに失敗する。publish.py が失敗した場合も一切プッシュしない。
#
# v3（dist/v3。schema/v3/SPEC.md）は、v2 の公開（元データと dist の commit・push）が済んでから、別のコミットで作って
# プッシュする。v3 の段（試験・変換・検査・公開・push）には全体の時間の上限 V3_TIME_LIMIT（秒）を付ける。v3 のどの段が
# 失敗しても、止まって上限で切られても、ジョブごと殺されても、v2 の公開とその回の巡回の結果は push 済みで残る。
# 失敗した回は dist/v3 を前回のまま戻し（前回の v3 が配られ続ける）、::error:: で知らせる。v3 の段の失敗では終了コードは 0。
# 結果は GitHub Actions の出力 v3（ok・partial・failed・skipped）と v3_reasons（理由を「、」でつないだもの）に書く
# （refresh.yml と ocr.yml が通知に使う。SPEC 2.4）。あわせて、v3 の検査・publish_v3・convert_v3 が出した ::error:: の一覧を
# v3_alerts（知らせごとの鍵を空白でつないだ 1 行）と v3_alert_lines（「鍵<TAB>元の文」の行を base64 にした 1 行）に
# 書く。通知は、前回書いた鍵に無い知らせが出たときだけ issue に書き足す（FIXWF-01）。
# - 試験は 2 つに分ける（SPEC 2.4 の P1）。固定データの試験は関門: 実データ（source/・build/・dist/・chains.json）を
#   含まない写し（scripts・tests・schema・data）で、node の v3 の試験（tests/v3_*.test.mjs）と python の v3 の試験
#   （tests/test_v3_*.py。validate・publish_v3・monitor の回帰。この関数自身を動かす遅い試験は V3_GATE で飛ばす。node にも V3_GATE を渡す）を流し、
#   落ちたら v3 は failed。実データが無いと飛ばす試験は、そこでは飛ばされる。次に作業場で node の試験を流し直し、落ちたら
#   知らせるだけ（::warning:: と partial）。固定データの試験は写しで通っているので、ここで落ちるのは主に実データ（作業場の
#   source/・build/・dist/・chains.json）に左右される試験。関門の試験には運用の環境変数（V3_OPERATOR_ENV。V3_ACCEPT_DROP
#   など）を渡さない（V3_ACCEPT_DROP を入れて手で動かした回に、関門が落ちて v3 が公開されないことが無いように）。
# - 新しい本体が作れなかった・信用できない名前（変換の失敗・形の誤り・行数の急な減少）だけ、検査と publish_v3 がその名前の
#   前回の項目を残し、ほかを公開する（partial。SPEC 2.4 の P2）。前回の項目が無い必須の名前（common・chains・jankara）に
#   この異常があれば、検査が止め、v3 は failed。本体が作れて形の検査に通った名前は、金額なしに崩れていても、
#   conversion_error・unreadable の店が多くても、前回の項目に差し替えずに新しい本体を公開して知らせる（partial。前回の
#   通常料金を特別期間に出し続けない）。最初の公開で必須の名前に金額のある店が 0 なら failed。
# - partial は、公開はしたが知らせることがある回: 実データの試験に通らない、変換が一部の名前を作れない、検査か
#   publish_v3 が ::error:: を出した（前回の項目を残した名前・金額なしへの崩れ・異常な店の多さ・金額のある店の数の
#   大きな変化・規則の根拠の期限）。金額なしへの崩れの主な原因が期間・告知で、前回も同じ原因で崩れていた回は、検査が
#   ::warning:: に下げるので ok（dist/v3/price_watch.json で判定する。SPEC 2.4）。壊れが主な原因なら毎回 partial。
# - 検査が店ごとに金額を外した（unknown にした）だけの回は ok（v2 の修復と同じく ::warning:: だけ）。
# - skipped は v2 を公開できず、v3 の段に進まなかった回（このときスクリプトは 0 以外で終わる）。
set -euo pipefail

message=$1
shift
ATTEMPTS=5
# 再試行の前に待つ秒（attempt 回目は attempt × RETRY_SLEEP 秒）
RETRY_SLEEP=${RETRY_SLEEP:-15}
# v3 の段全体の時間の上限（秒）。refresh は巡回の締め切りの後に約 30 分、ocr の publish ジョブは全部で 30 分しかない
V3_TIME_LIMIT=${V3_TIME_LIMIT:-900}
v3_state=skipped
V3_REASONS_FILE=$(mktemp)
export V3_REASONS_FILE
# v3 の検査・publish_v3・convert_v3 が出した ::error:: の行（v3_step が足す。出力 v3_alerts・v3_alert_lines）
V3_ALERTS_FILE=$(mktemp)
export V3_ALERTS_FILE
# 運用の環境変数（手で動かした refresh の入力 V3_ACCEPT_DROP、GitHub Actions の出力、この段の理由と知らせのファイル）。
# 固定データの試験（関門）には渡さない（試験が読んで落ちたり、出力に書いたりしない。data-2）。検査には渡す
V3_OPERATOR_ENV="V3_ACCEPT_DROP GITHUB_OUTPUT V3_REASONS_FILE V3_ALERTS_FILE"
export V3_OPERATOR_ENV

# v3 の ::error:: の行を、1 行ずつ「鍵<TAB>元の文」にする（FIXWF-01）。鍵は、先頭の ::error:: と数字（数・日付・
# 日数。2027-05-31・12/31・1,234 なども 1 つの数字として）を除き、空白を詰めた文の sha256 の先頭 8 文字。数だけが
# 変わった知らせは同じ鍵になる。同じ鍵は 1 行にまとめて鍵で並べる。元の文は 500 文字まで、全部で 200 行まで
v3_alert_table() {
  local line norm key
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    line=${line#::error::}
    norm=$(printf '%s' "$line" | sed -E 's|[0-9]+([.,:/-][0-9]+)*|#|g; s/[[:space:]]+/ /g; s/^ //; s/ $//')
    key=$(printf '%s' "$norm" | sha256sum | cut -c1-8)
    printf '%s\t%s\n' "$key" "${line:0:500}"
  done < "$1" | sort -t "$(printf '\t')" -k1,1 -u | awk 'NR <= 200'
}

finish() {
  # 出力は最後に 1 回だけ書く（再試行のたびに書くと、どれが使われるか分からない）。
  # EXIT の trap の中なので、失敗しうる命令には || true を付ける（途中で止まると出力が書かれない）
  local reasons="" table="" alerts="" count=0 lines=""
  if [ -f "$V3_REASONS_FILE" ]; then
    reasons=$(awk '!seen[$0]++ { out = out (n++ ? "、" : "") $0 } END { print out }' "$V3_REASONS_FILE")
    rm -f "$V3_REASONS_FILE"
  fi
  if [ -f "$V3_ALERTS_FILE" ]; then
    table=$(v3_alert_table "$V3_ALERTS_FILE" || true)
    rm -f "$V3_ALERTS_FILE"
  fi
  if [ -n "$table" ]; then
    count=$(printf '%s\n' "$table" | wc -l | tr -d ' ' || true)
    alerts=$(printf '%s\n' "$table" | cut -f1 | tr '\n' ' ' | sed 's/ $//' || true)
    # 40 を超えたら、全体の鍵 1 つにする（出力と印を短く保つ）
    if [ "$count" -gt 40 ]; then
      alerts="all:$(printf '%s\n' "$table" | cut -f1 | sha256sum | cut -c1-16 || true)"
    fi
  fi
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "v3=$v3_state" >> "$GITHUB_OUTPUT"
    echo "v3_reasons=$reasons" >> "$GITHUB_OUTPUT"
    echo "v3_alerts=$alerts" >> "$GITHUB_OUTPUT"
    # 元の文には任意の文字が入りうるので、1 行の base64 にする（区切りの行や改行で出力を壊さない）。
    # 通知の段は環境変数で受ける（1 つの環境変数は 128KB まで）ので、元の文は行の切れ目で 48KB までにする
    lines=""
    if [ -n "$table" ]; then
      lines=$(printf '%s\n' "$table" | LC_ALL=C awk '{ n += length($0) + 1; if (n > 49152) exit; print }' | base64 | tr -d '\n' || true)
    fi
    echo "v3_alert_lines=$lines" >> "$GITHUB_OUTPUT"
  fi
  echo "v3: $v3_state"
  if [ -n "$reasons" ]; then echo "v3 の理由: $reasons"; fi
  if [ "$count" -gt 0 ]; then echo "v3 の知らせ: $count 種類（鍵: $alerts）"; fi
}
trap finish EXIT

# v3 を知らせる理由を 1 つ足す（出力 v3_reasons。同じ理由は 1 回だけ書く）
v3_reason() {
  printf '%s\n' "$1" >> "$V3_REASONS_FILE"
}

# 段を動かす。出力は書きながら表示し（時間の上限で切られても途中までがログに残る。PIPE2-06）、$1 のファイルにも残す
# ::error:: の行は V3_ALERTS_FILE にも足す（出力 v3_alerts。FIXWF-01）
v3_step() {
  local log=$1 code
  shift
  "$@" 2>&1 | tee "$log"
  code=${PIPESTATUS[0]}
  if [ -n "${V3_ALERTS_FILE:-}" ]; then grep '^::error::' "$log" >> "$V3_ALERTS_FILE" || true; fi
  return "$code"
}

# v3 を作って dist/v3 に書く。0 は公開できた、1 は v3 を公開しない（dist/v3 は前回のまま）、
# 2 は公開したが知らせることがある（partial）。理由は v3_reason で書く。
# timeout の下の別の bash で動かす（export -f）。set -e は効かないので 1 つずつ終了コードを確かめる
build_v3() {
  local alert=0 log sandbox dir
  : > "$V3_REASONS_FILE"
  : > "$V3_ALERTS_FILE"
  local tests=(tests/v3_*.test.mjs)
  if [ -e "${tests[0]}" ]; then
    # 固定データの試験（関門）。実データを含まない写しで流す
    sandbox=$(mktemp -d)
    for dir in scripts tests schema data; do
      if [ -d "$dir" ] && ! cp -R "$dir" "$sandbox/"; then
        rm -rf "$sandbox"
        echo "::error::v3: 固定データの試験の写し（$dir）を作れないので、今回は v3 を公開しません（v2 は公開済み）"
        v3_reason 固定データの試験
        return 1
      fi
    done
    if ! (cd "$sandbox" && unset $V3_OPERATOR_ENV && V3_GATE=1 node --test --test-timeout=120000 "${tests[@]}"); then
      rm -rf "$sandbox"
      echo "::error::v3: 固定データの試験に通りません。今回は v3 を公開しません（v2 は公開済み。前回の v3 が配られ続けます）"
      v3_reason 固定データの試験
      return 1
    fi
    # python の v3 の試験（validate_data.py の v3 の部分・publish_v3.py・monitor の回帰。POLICY-07）。同じ写しで流す
    local py_tests=(tests/test_v3_*.py)
    # 試験が出す ::error:: などを、成功した実行の本物の注記にしない（行の頭に印を付けるだけ。合否は pipefail で今までどおり）。
    # sed は出力の口が閉じるまで待つので、関門の試験は、出力を引き継いだまま残る子を作らないこと
    if [ -e "${py_tests[0]}" ] && ! (cd "$sandbox" && unset $V3_OPERATOR_ENV && set -o pipefail && JANKARA_TESTING=1 V3_GATE=1 \
        python -m unittest discover -s tests -p "test_v3_*.py" 2>&1 | sed -u 's/^[[:space:]]*::/試験の出力 &/'); then
      rm -rf "$sandbox"
      echo "::error::v3: 固定データの試験（python）に通りません。今回は v3 を公開しません（v2 は公開済み。前回の v3 が配られ続けます）"
      v3_reason 固定データの試験
      return 1
    fi
    rm -rf "$sandbox"
    # 実データの試験（知らせるだけ）。固定データの試験は上の写しで通ったので、ここで落ちるのは主に実データに左右される試験
    # 全店を何度も変換するので、上限（1 ファイルごと）は関門より長くする（2026-12-25 に 120 秒を超えて、正しいデータで知らせが出た）
    # 段の全体の上限（V3_TIME_LIMIT）を使い切って公開が止まらないように、この試験だけの上限も付ける
    if ! timeout -k 10 420 node --test --test-timeout=240000 "${tests[@]}"; then
      echo "::warning::v3: 実データの試験に通りません。データの検査を通った分は公開を続けます（試験か変換を直してください）"
      v3_reason 実データの試験
      alert=1
    fi
  fi
  # 0 は全部作れた、2 は一部の名前を作れない（検査と publish_v3 がその名前だけ前回の項目を残すか、止める）、1 は入口の誤り
  local convert=0
  log=$(mktemp)
  v3_step "$log" node scripts/v3/convert_v3.mjs || convert=$?
  # 変換は終わったが知らせがある（ジャンカラの曜日の表記を多くの店で読めない、など）
  if [ "$convert" = 0 ] && grep -q '^::error::' "$log"; then
    v3_reason 変換の知らせ
    alert=1
  fi
  rm -f "$log"
  case "$convert" in
    0) ;;
    2) v3_reason 変換の失敗
       alert=1 ;;
    *) echo "::error::v3: convert_v3.mjs が何も作らずに止まった（終了コード $convert）ので、今回は v3 を公開しません（v2 は公開済み）"
       v3_reason 変換の入口
       return 1 ;;
  esac
  log=$(mktemp)
  if ! v3_step "$log" python scripts/validate_data.py --stage v3 --baseline origin/main --repair; then
    rm -f "$log"
    echo "::error::v3: v3 のデータ検査で止めたので、今回は v3 を公開しません（v2 は公開済み。前回の v3 が配られ続けます）"
    v3_reason 検査で止めた
    return 1
  fi
  # 検査の知らせ（前回の項目を残す名前・金額のある店の数の大きな変化・規則の期限）
  if grep -q '^::error::' "$log"; then
    v3_reason 検査の知らせ
    alert=1
  fi
  if ! v3_step "$log" python scripts/v3/publish_v3.py; then
    rm -f "$log"
    echo "::error::v3: publish_v3.py が失敗したので、今回は v3 を公開しません（v2 は公開済み）"
    v3_reason 公開の失敗
    return 1
  fi
  if grep -q '^::error::' "$log"; then
    v3_reason 公開の知らせ
    alert=1
  fi
  rm -f "$log"
  if [ "$alert" = 1 ]; then return 2; fi
  return 0
}

# v3 の失敗で書きかけになった dist/v3 を、HEAD（前回の公開）に戻す
restore_v3() {
  git checkout -q HEAD -- dist/v3 2>/dev/null || true
  git clean -fdq -- dist/v3 2>/dev/null || true
}

# v3 の段の git の操作の失敗（PIPE2-07）。v2 は公開済みなので終了コードは 0 のまま、v3 だけ failed にする
v3_git_failed() {
  echo "::error::v3: git の操作（$1）に失敗したので、今回は v3 を公開しません（v2 は公開済み）"
  v3_reason "git の操作"
  v3_state=failed
  restore_v3
}

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

# Validate working tree before even creating a local source-data commit.
python scripts/validate_data.py --stage sources --baseline HEAD --repair

git add -- "$@"
[ -f source/seen.json ] && git add -- source/seen.json
[ -f source/quarantine.json ] && git add -- source/quarantine.json
git diff --cached --quiet || git commit -q -m "$message"

# 1. v2（元データと dist。dist/v3 には触れない）
pushed=0
for attempt in $(seq 1 "$ATTEMPTS"); do
  git fetch -q origin main
  git rebase -q origin/main

  node scripts/convert.mjs
  # v2 の試験（v3 の試験 tests/v3_*.test.mjs は v3 の段で動かす。v3 の失敗で v2 を止めない）
  v2_tests=()
  for file in tests/*.test.mjs; do
    case "${file##*/}" in v3_*) ;; *) v2_tests+=("$file") ;; esac
  done
  node --test "${v2_tests[@]}"
  # Validate against latest main; scripts and OCR runs share the same gate.
  # 修復したときは、検査の中で変換し直してから検査をやり直すので、build はここで修復後の元データと一致している
  python scripts/validate_data.py --stage full --baseline origin/main --repair
  # 修復で元データが変わったら、その元データを積む（外した店の記録 quarantine.json も）
  if [ -n "$(git status --porcelain -- chains.json source)" ]; then
    git add -- chains.json source
    git commit -q -m "data: leave out shops that failed the data check"
  fi
  # 検査を通った元データの店数で公開する。変換が読まなくなった店（期間限定の料金など）で減っても前回を残さない
  # Publish must succeed completely: never push partial/old manifest data.
  PUBLISH_VALIDATED=1 python scripts/publish.py

  git add -A -- dist ':(exclude)dist/v3'
  built=0
  if ! git diff --cached --quiet; then
    git commit -q -m "data: publish"
    built=1
  fi

  if git push -q origin HEAD:main; then
    echo "pushed on attempt $attempt"
    pushed=1
    break
  fi

  echo "::warning::main moved during the push (attempt $attempt); rebuilding dist on the latest data"
  if [ "$built" = 1 ]; then
    git reset -q --hard HEAD~1
  else
    git checkout -q -- dist
  fi
  sleep $((attempt * RETRY_SLEEP))
done

if [ "$pushed" != 1 ]; then
  echo "::error::could not push after $ATTEMPTS attempts"
  exit 1
fi

# 2. v3（v2 と同じ、検査を通った元データから作る）。ここから先の失敗では v2 の公開を取り消さず、終了コードも 0 のまま
v3_state=failed
export -f build_v3 v3_reason v3_step
deadline=$((SECONDS + V3_TIME_LIMIT))
for attempt in $(seq 1 "$ATTEMPTS"); do
  left=$((deadline - SECONDS))
  if [ "$left" -le 0 ]; then
    echo "::error::v3: 時間の上限（${V3_TIME_LIMIT} 秒）を使い切ったので、今回は v3 を公開しません（v2 は公開済み）"
    v3_reason 時間の上限
    v3_state=failed
    break
  fi
  code=0
  timeout -k 30 "$left" bash -c build_v3 || code=$?
  # 137（SIGKILL）は、時間の上限の後に TERM で止まらず KILL した回と、メモリ不足などでほかから殺された回がある。
  # 上限の時刻を過ぎていれば時間の上限、過ぎていなければ強制終了として分ける（POLICY-06）
  if [ "$code" = 137 ] && [ "$SECONDS" -ge "$deadline" ]; then code=124; fi
  case "$code" in
    0) v3_state=ok ;;
    2) v3_state=partial
       echo "::error::v3: 公開しましたが、知らせることがあります（上の ::error::・::warning:: を見てください）" ;;
    1) # build_v3 が理由を書いて止めた
       v3_state=failed
       restore_v3
       break ;;
    124)
       echo "::error::v3: 時間の上限（${V3_TIME_LIMIT} 秒）を超えて止めたので、今回は v3 を公開しません（v2 は公開済み）"
       v3_reason 時間の上限
       v3_state=failed
       restore_v3
       break ;;
    137)
       echo "::error::v3: v3 の段が時間の上限の前に強制終了されました（終了コード 137。メモリ不足などで殺された）。今回は v3 を公開しません（v2 は公開済み）"
       v3_reason "強制終了（終了コード 137）"
       v3_state=failed
       restore_v3
       break ;;
    *) echo "::error::v3: v3 の段が想定外の終了コード $code で止まりました（関数を読み込めない 127・シグナル 128 以上など）。今回は v3 を公開しません（v2 は公開済み）"
       v3_reason "想定外の終了（終了コード $code）"
       v3_state=failed
       restore_v3
       break ;;
  esac

  if ! git add -A -- dist/v3; then
    v3_git_failed "add"
    break
  fi
  if git diff --cached --quiet; then
    echo "v3: dist/v3 は前回と同じです"
    break
  fi
  if ! git commit -q -m "data: publish v3"; then
    v3_git_failed "commit"
    break
  fi
  if git push -q origin HEAD:main; then
    echo "v3 pushed on attempt $attempt"
    break
  fi

  echo "::warning::main moved during the v3 push (attempt $attempt); rebuilding v3 on the latest data"
  v3_state=failed
  if ! git reset -q --hard HEAD~1; then
    v3_git_failed "reset"
    break
  fi
  # 公開できなかった回の v3 の新しいファイル（まだ git に入っていない f/ など）を残さない
  restore_v3
  if [ "$attempt" = "$ATTEMPTS" ]; then
    # 最後の回の後は待たず、載せ直さない（PIPE2-05）
    echo "::error::v3: $ATTEMPTS 回 push できなかったので、今回は v3 を公開しません（v2 は公開済み。前回の v3 が配られ続けます）"
    v3_reason "push できない"
    break
  fi
  sleep $((attempt * RETRY_SLEEP))
  if ! git fetch -q origin main || ! git rebase -q origin/main; then
    git rebase --abort 2>/dev/null || true
    echo "::error::v3: 最新の main に載せ直せないので、今回は v3 を公開しません（v2 は公開済み）"
    v3_reason "main に載せ直せない"
    break
  fi
done
exit 0
