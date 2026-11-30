#!/usr/bin/env bash
# 元データを積み、最新の main の上で dist を作り直してプッシュする。
#
# 使い方: bash scripts/push_data.sh <コミットメッセージ> <元データのパス>...
#
# refresh.yml と ocr.yml は別々に動き、どちらも dist を書き換える。dist は圧縮ファイルなので、
# 後からプッシュする側は rebase でぶつかる。元データはワークフローごとに別のファイルなのでぶつからない。
# そこで元データだけを先に積み、プッシュに失敗したら dist を捨てて、相手の結果を含む最新の上で作り直す。
# 検査は --repair で動かす。異常のあった店は今回は配らず、店に結び付かない異常はそのチェーンだけ前回の
# 元データに戻して、残りのチェーンは公開する（1 件の異常で全部を止めると、人が直すまで何も更新されない）。
# 修復した後も検査に通らなければ、何もプッシュせずに失敗する。publish.py が失敗した場合も一切プッシュしない。
#
# v3（dist/v3。schema/v3/SPEC.md）は、v2 の公開（元データと dist の commit・push）が済んでから、別のコミットで作って
# プッシュする。v3 の段（試験・変換・検査・公開・push）には全体の時間の上限 V3_TIME_LIMIT（秒）を付ける。v3 のどの段が
# 失敗しても、止まって上限で切られても、ジョブごと殺されても、v2 の公開とその回の巡回の結果は push 済みで残る。
# 失敗した回は dist/v3 を前回のまま戻し（前回の v3 が配られ続ける）、::error:: で知らせる。
# 結果は GitHub Actions の出力 v3（ok・partial・failed・skipped）に書く（refresh.yml と ocr.yml が通知に使う）。
# - partial は、公開はしたが知らせることがある回: v3 の試験に通らない（データの値に縛られた試験もあるので、v3 は止めない。
#   データは検査と lib の検査が守る）、変換が一部の名前を作れない、検査か publish_v3 が ::error:: を出した（一部の名前を
#   前回のまま残した・チェーンが金額なしに崩れた・規則の根拠の期限が過ぎた／近い）。
# - 検査が店ごとに金額を外した（unknown にした）だけの回は ok（v2 の修復と同じく ::warning:: だけ）。
# - skipped は v2 を公開できず、v3 の段に進まなかった回（終了コードは 1）。
set -euo pipefail

message=$1
shift
ATTEMPTS=5
# v3 の段全体の時間の上限（秒）。refresh は巡回の締め切りの後に約 30 分、ocr の publish ジョブは全部で 30 分しかない
V3_TIME_LIMIT=${V3_TIME_LIMIT:-900}
v3_state=skipped

finish() {
  # 出力は最後に 1 回だけ書く（再試行のたびに書くと、どれが使われるか分からない）
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "v3=$v3_state" >> "$GITHUB_OUTPUT"
  fi
  echo "v3: $v3_state"
}
trap finish EXIT

# v3 を作って dist/v3 に書く。0 は公開できた、1 は v3 を公開しない（dist/v3 は前回のまま）、
# 2 は公開したが知らせることがある（partial）。
# timeout の下の別の bash で動かす（export -f）。set -e は効かないので 1 つずつ終了コードを確かめる
build_v3() {
  local alert=0
  local tests=(tests/v3_*.test.mjs)
  # v3 の試験は v3 を止めない（policies.json の保守などデータの変化で落ちる試験がある。PIPE-01）。落ちたら partial で知らせる
  if [ -e "${tests[0]}" ] && ! node --test --test-timeout=120000 "${tests[@]}"; then
    echo "::error::v3: v3 の試験に通りません。データの検査を通った分は公開を続けます（試験か変換を直してください）"
    alert=1
  fi
  # 0 は全部作れた、2 は一部の名前を作れない（publish_v3 がその名前だけ前回の項目を残す）
  local convert=0
  node scripts/v3/convert_v3.mjs || convert=$?
  if [ "$convert" != 0 ] && [ "$convert" != 2 ]; then
    echo "::error::v3: 必須の名前（common・chains・jankara）を変換できないので、今回は v3 を公開しません（v2 は公開済み）"
    return 1
  fi
  if [ "$convert" = 2 ]; then alert=1; fi
  local log
  log=$(mktemp)
  if ! python scripts/validate_data.py --stage v3 --baseline origin/main --repair > "$log" 2>&1; then
    cat "$log"
    rm -f "$log"
    echo "::error::v3: v3 のデータ検査に通らないので、今回は v3 を公開しません（v2 は公開済み）"
    return 1
  fi
  cat "$log"
  # 検査の知らせ（前回の項目を残す名前・金額なしへの崩れ・規則の期限）
  if grep -q '^::error::' "$log"; then alert=1; fi
  if ! python scripts/v3/publish_v3.py > "$log" 2>&1; then
    cat "$log"
    rm -f "$log"
    echo "::error::v3: publish_v3.py が失敗したので、今回は v3 を公開しません（v2 は公開済み）"
    return 1
  fi
  cat "$log"
  if grep -q '^::error::' "$log"; then alert=1; fi
  rm -f "$log"
  if [ "$alert" = 1 ]; then return 2; fi
  return 0
}

# v3 の失敗で書きかけになった dist/v3 を、HEAD（前回の公開）に戻す
restore_v3() {
  git checkout -q HEAD -- dist/v3 2>/dev/null || true
  git clean -fdq -- dist/v3 2>/dev/null || true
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
  sleep $((attempt * 15))
done

if [ "$pushed" != 1 ]; then
  echo "::error::could not push after $ATTEMPTS attempts"
  exit 1
fi

# 2. v3（v2 と同じ、検査を通った元データから作る）。ここから先の失敗では v2 の公開を取り消さず、終了コードも 0 のまま
v3_state=failed
export -f build_v3
deadline=$((SECONDS + V3_TIME_LIMIT))
for attempt in $(seq 1 "$ATTEMPTS"); do
  left=$((deadline - SECONDS))
  if [ "$left" -le 0 ]; then
    echo "::error::v3: 時間の上限（${V3_TIME_LIMIT} 秒）を使い切ったので、今回は v3 を公開しません（v2 は公開済み）"
    v3_state=failed
    break
  fi
  code=0
  timeout -k 30 "$left" bash -c build_v3 || code=$?
  case "$code" in
    0) v3_state=ok ;;
    2) v3_state=partial
       echo "::error::v3: 公開しましたが、知らせることがあります（上の ::error::・::warning:: を見てください）" ;;
    124|137)
       echo "::error::v3: 時間の上限（${V3_TIME_LIMIT} 秒）を超えて止めたので、今回は v3 を公開しません（v2 は公開済み）"
       v3_state=failed
       restore_v3
       break ;;
    *) v3_state=failed
       restore_v3
       break ;;
  esac

  git add -A -- dist/v3
  if git diff --cached --quiet; then
    echo "v3: dist/v3 は前回と同じです"
    break
  fi
  git commit -q -m "data: publish v3"
  if git push -q origin HEAD:main; then
    echo "v3 pushed on attempt $attempt"
    break
  fi

  echo "::warning::main moved during the v3 push (attempt $attempt); rebuilding v3 on the latest data"
  git reset -q --hard HEAD~1
  # 公開できなかった回の v3 の新しいファイル（まだ git に入っていない f/ など）を残さない
  restore_v3
  v3_state=failed
  sleep $((attempt * 15))
  if ! git fetch -q origin main || ! git rebase -q origin/main; then
    git rebase --abort 2>/dev/null || true
    echo "::error::v3: 最新の main に載せ直せないので、今回は v3 を公開しません（v2 は公開済み）"
    break
  fi
done
exit 0
