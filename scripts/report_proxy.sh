#!/usr/bin/env bash
# プロキシにつながらなかった回を issue「[Data CI] プロキシにつながらない」に知らせる（refresh.yml・ocr.yml・round1-b30.yml の
# 段「Report proxy trouble」。値は env で受け取る）。巡回は止めない（scripts/proxy_env.py は、通らないときは直接つなぐ）。
#   PROXY_STATE : proxy_env.py の結果。ok（通った）・down（Secrets はあるのに、どの方式も通らなかった）・none（Secrets が無い）・空
#   PROXY_NOTE  : 方式ごとの結果を 1 行で（URL・認証・接続先は入らない）
#   GH_TOKEN・GH_REPO（gh 用）、GITHUB_REPOSITORY・GITHUB_RUN_ID・GITHUB_WORKFLOW
#   PROXY_NOTICE_WEEK : 試験用。YYYY-Www の形のときだけ、今週の代わりに使う
# 動き: down は issue を作る（開いた同じ題の issue があれば、今週まだ書いていないときだけ書き足す。続いているあいだは週に 1 回）。
#   ok は開いた同じ題の issue を全部閉じる（閉じてからコメントする）。none と空と知らない値は何もしない（Secrets が無いのは持ち主の設定。開いた issue も閉じない）。
# この段は実行を失敗にしない（どの道でも終了 0。gh の失敗は ::warning:: にする。refresh.yml の「Report quarantined shops」と同じ）
set -uo pipefail

title='[Data CI] プロキシにつながらない'
state="${PROXY_STATE:-}"
run_url="https://github.com/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}"

give_up() {
  echo "::warning::issue「${title}」を更新できませんでした（$1）。この実行はプロキシの知らせでは失敗にしません"
  exit 0
}

# 本文に入れる文字を、英数字・空白・: / , . _ - だけに絞る（Markdown・メンション・印・コマンド置換にならないように）
clean_text() {
  printf '%s' "$1" | tr '\r\n\t' '   ' | LC_ALL=C tr -cd 'A-Za-z0-9 :/,._-'
}

case "$state" in
  '')
    echo "プロキシの結果がありません（段が動かなかったか、巡回しなかった回です）。issue「${title}」には触れません"
    exit 0 ;;
  none)
    echo "プロキシの Secrets がありません。issue「${title}」には触れません（Secrets は持ち主の設定です）"
    exit 0 ;;
  ok | down) ;;
  *)
    shown="$(clean_text "$state")"
    echo "::warning::プロキシの結果が知らない値です（${shown:0:30}）。issue「${title}」には触れません"
    exit 0 ;;
esac

# ワークフローの名前（本文に入れる前に、印・メンション・コードの囲みを崩す文字を落とす）
workflow="$(printf '%s' "${GITHUB_WORKFLOW:-}" | tr -d '\r\n`<>@')"
workflow="${workflow:0:100}"
if [[ -z "${workflow//[[:space:]]/}" ]]; then workflow='（不明）'; fi

# 開いている同じ題の issue の番号（新しい順）。1 回で読み、down はいちばん上の 1 つ、ok は全部を使う
numbers="$(gh issue list --state open --limit 100 --json number,title \
  --jq '.[] | select(.title=="[Data CI] プロキシにつながらない") | .number')" || give_up 'issue の一覧'
numbers="${numbers//$'\r'/}"

if [[ "$state" == "ok" ]]; then
  # 重複して作られた issue も残さない。1 つずつ閉じる
  while IFS= read -r number; do
    [[ "$number" =~ ^[0-9]+$ ]] || continue
    # 先に閉じてからコメントする（コメントだけ付いて開いたまま残ると、同じ週に down に戻った回に書き足さなくなる）
    if ! gh issue close "$number" --reason completed < /dev/null; then
      echo "::warning::issue #${number}「${title}」を閉じられませんでした（次にプロキシが通った回に閉じます）。この実行はプロキシの知らせでは失敗にしません"
    elif gh issue comment "$number" --body "プロキシが通りました（${workflow}）: ${run_url}" < /dev/null; then
      echo "プロキシが通ったので、issue #${number} を閉じました"
    else
      echo "::warning::issue #${number}「${title}」は閉じましたが、コメントを書けませんでした。この実行はプロキシの知らせでは失敗にしません"
    fi
  done <<< "$numbers"
  exit 0
fi

# ここから down
current="${numbers%%$'\n'*}"
[[ "$current" =~ ^[0-9]+$ ]] || current=''

week="$(date -u +%G-W%V)"
if [[ "${PROXY_NOTICE_WEEK:-}" =~ ^[0-9]{4}-W[0-9]{2}$ ]]; then week="$PROXY_NOTICE_WEEK"; fi
marker="<!-- proxy-notice: week=${week}; -->"

if [[ -n "$current" ]]; then
  last="$(gh issue view "$current" --json body,comments \
    --jq '[.body] + [.comments[].body] | map(select(contains("<!-- proxy-notice:"))) | last // ""')" || give_up 'issue の読み込み'
  last="${last//$'\r'/}"
  # 印の中身まで決めて拾う（1 行に印が 2 つあっても、いちばん後ろの 1 つを読む）
  prev="$(printf '%s\n' "$last" | grep -o '<!-- proxy-notice: week=[0-9]\{4\}-W[0-9]\{2\}; -->' | tail -n 1 || true)"
  if [[ "$prev" == "$marker" ]]; then
    echo "プロキシにつながらない状態が続いています（今週 ${week} はもう書きました）。issue #${current} には書き足しません"
    exit 0
  fi
fi

echo "::warning::プロキシにつながりませんでした。issue「${title}」に書きます"
note="$(clean_text "${PROXY_NOTE:-}")"
note="${note:0:200}"
if [[ -z "${note//[[:space:]]/}" ]]; then note='（記録なし）'; fi
body="$(printf 'プロキシの Secret（PROXY_USERNAME・PROXY_TOKEN・PROXY_ENDPOINT）は設定されていますが、http・socks5h のどちらの方式も通りませんでした。この回は公式サイトへ直接つなぎました（巡回は止めていません）。\n\nワークフロー: %s\n実行ログ: %s\n方式ごとの結果: %s\n\n影響: 直接つなぐと、GitHub の実行機の IP を断るサイトでは 403 が続き、そのチェーンに止めの記録（48 時間 → 7 日 → 30 日）が付くことがあります。README の「公式サイトに止められたとき」を見てください。\n\n対応: プロキシの契約・残高・接続先と、Secret（PROXY_USERNAME・PROXY_TOKEN・PROXY_ENDPOINT）は、持ち主が確かめてください（保守担当は Secret と契約に触りません）。確かめるには、Actions の「Proxy probe」を手で流します。プロキシが通った回に、この issue は自動で閉じます。続いているあいだは、週に 1 回だけ書き足します。\n\n%s\n' \
  "$workflow" "$run_url" "$note" "$marker")"
if [[ -z "$current" ]]; then
  gh issue create --title "$title" --body "$body" || give_up '作成'
else
  gh issue comment "$current" --body "$body" || give_up 'コメント'
fi
exit 0
