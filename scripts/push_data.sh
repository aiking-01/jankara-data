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
# v3（dist/v3。schema/v3/SPEC.md）は v2 の公開の後に作る。v3 の試験・変換・検査・公開のどれかが失敗しても、
# v2 は公開する。失敗した回は dist/v3 を前回のまま戻し（前回の v3 が配られ続ける）、::error:: で知らせる。
# 結果は GitHub Actions の出力 v3（ok・partial・failed）に書く（refresh.yml と ocr.yml が通知に使う）。
# partial は、公開はしたが、変換が一部の名前を外した（端末から消える）か、publish_v3 が一部の名前を前回のまま残した
# （::error:: を出した）回。検査が店ごとに金額を外した（unknown にした）だけの回は ok（v2 の修復と同じく ::warning:: だけ）。
set -euo pipefail

message=$1
shift
ATTEMPTS=5
v3_state=failed

finish() {
  # 出力は最後に 1 回だけ書く（再試行のたびに書くと、どれが使われるか分からない）
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "v3=$v3_state" >> "$GITHUB_OUTPUT"
  fi
  echo "v3: $v3_state"
}
trap finish EXIT

# v3 を作って dist/v3 に書く。0 は公開できた、1 は v3 を公開しない（dist/v3 は前回のまま）、
# 2 は一部の名前を外したか前回のまま残して公開した。
# || の左で呼ぶので set -e は効かない。1 つずつ終了コードを確かめる
build_v3() {
  local tests=(tests/v3_*.test.mjs)
  if [ -e "${tests[0]}" ] && ! node --test "${tests[@]}"; then
    echo "::error::v3: v3 の試験に通らないので、今回は v3 を公開しません（v2 は公開します）"
    return 1
  fi
  # 0 は全部作れた、2 は一部の名前を外した（外した名前は manifest から外れる。公開は続けて partial で知らせる）
  local convert=0
  node scripts/v3/convert_v3.mjs || convert=$?
  if [ "$convert" != 0 ] && [ "$convert" != 2 ]; then
    echo "::error::v3: 必須の名前（common・chains・jankara）を変換できないので、今回は v3 を公開しません（v2 は公開します）"
    return 1
  fi
  if ! python scripts/validate_data.py --stage v3 --baseline origin/main --repair; then
    echo "::error::v3: v3 のデータ検査に通らないので、今回は v3 を公開しません（v2 は公開します）"
    return 1
  fi
  local log
  log=$(mktemp)
  if ! python scripts/v3/publish_v3.py > "$log" 2>&1; then
    cat "$log"
    rm -f "$log"
    echo "::error::v3: publish_v3.py が失敗したので、今回は v3 を公開しません（v2 は公開します）"
    return 1
  fi
  cat "$log"
  if [ "$convert" = 2 ] || grep -q '^::error::' "$log"; then
    rm -f "$log"
    return 2
  fi
  rm -f "$log"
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

for attempt in $(seq 1 "$ATTEMPTS"); do
  git fetch -q origin main
  git rebase -q origin/main

  node scripts/convert.mjs
  # v2 の試験（v3 の試験 tests/v3_*.test.mjs は v3 の手順で動かす。v3 の失敗で v2 を止めない）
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

  # v3（v2 と同じ、検査を通った元データから作る）。失敗しても v2 の公開は続ける
  code=0
  build_v3 || code=$?
  case "$code" in
    0) v3_state=ok ;;
    2) v3_state=partial
       echo "::error::v3: 一部の名前を外したか前回のまま残して公開しました（上の ::warning::・::error:: を見てください）" ;;
    *) v3_state=failed
       restore_v3 ;;
  esac

  git add dist
  built=0
  if ! git diff --cached --quiet; then
    git commit -q -m "data: publish"
    built=1
  fi

  if git push -q origin HEAD:main; then
    echo "pushed on attempt $attempt"
    exit 0
  fi

  echo "::warning::main moved during the push (attempt $attempt); rebuilding dist on the latest data"
  if [ "$built" = 1 ]; then
    git reset -q --hard HEAD~1
  else
    git checkout -q -- dist
  fi
  # 公開できなかった回の v3 の新しいファイル（まだ git に入っていない f/ など）を残さない
  restore_v3
  v3_state=failed
  sleep $((attempt * 15))
done

echo "::error::could not push after $ATTEMPTS attempts"
exit 1
