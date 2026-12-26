# scripts/v3 — v3 の変換を書く人への手引き

仕様の正は [schema/v3/SPEC.md](../../schema/v3/SPEC.md)、形は `schema/v3/*.schema.json`、例は `schema/v3/examples/`。
この手引きと SPEC.md が食い違うときは SPEC.md に従う。SPEC.md・`lib.mjs`・`schema/v3/` は Spec 担当だけが変える。
直してほしいところがあれば、自分の報告に書く。

## 大原則

料金を推測しない。公式から確定できないものは unknown。特別期間の表が無ければ、その期間に通常料金を出さない。
誤った金額を出すより、出さないほうがよい。迷ったら `"?"`（セル・期間）か、行ごと `status: "unknown"` にする。

## v2 を変えない

次のファイルと、その出力を変えない（06 §3）。v2 の関数は読むだけなら import してよい。

- `scripts/web/*.js`、`scripts/convert.mjs`、`scripts/publish.py` の v2 の部分
- `build/*.json`、`dist/manifest.json`、`dist/*.json.xz`

v3 の変換は `scripts/v3/<チェーン>.mjs`（か `.py`）に置き、`build/v3/<name>.jsonl` だけを書く。`dist/` には書かない
（`dist/v3/` は `publish_v3` が書く）。

## 入力

| 入れるもの | 置き場所 | 注意 |
|---|---|---|
| 公式から取った元データ | `source/prices.json`（ジャンカラ）、`source/<チェーン>_prices.json`、`source/ocr.json`（カラオケ館）など | **こちらを優先する。** 期間・注記・「－」の区別は元データにしか残っていない |
| v2 の変換の結果 | `build/<チェーン>.json` | 読むだけ。v2 の `null` は「－」（提供なし）と「読めない」を区別していない。期間の外の情報も落ちている |
| 確認日時 | `source/seen.json` | `publish_v3` が manifest の `fresh` に使う。変換では、メガビッグ（`megabig.mjs`）と歌広場（`utahiro.mjs`）だけが `loadSeen` で読む（下の「確認日時と変換する日」） |

変換は通信しない。今日の日付は引数で受け取る（`{ today: 'YYYY-MM-DD' }`、日本時間）。「本日～」の起点は変換した日ではなく、公式を読んだ日（下の 4）。

### 確認日時と変換する日（本体を変えてよい条件）

同じ元データなら、変換する日（`today`）が進んでも本体を変えない（06 §1。行単位の差分配信が効くように）。`select_changes.py` は
1 店でも中身が変われば同じファイルの全店の `checked_at` を進めるので、確認日時だけが進んでも、なるべく本体を変えない。

- 終わった期間・終わった告知も捨てない。元データから告知が消えたときだけ消える（過去の期間は先の日の金額を変えない）。
  ビッグエコー・メガビッグ・歌広場・JOYSOUND・コート・ダジュールがこの形。
- 年の無い日付は、変換する日ではなく、表を取った日（店の `checked_at` の日）に一番近い年に読む。`today` を使うのは、店に
  `checked_at` が無いときの代わりだけ。
- `detail` に取った日を書かない（ビッグエコーの `period_no_table` は `inside; <期間の label>`）。
- 確認日時で本体が変わってよいのは次の場合だけ:
  - 取った日が告知の期間に入った（出た）とき。期間の中で取った表は通常の表とみなさない（`period_no_table`。内容が変わった日が
    元データに無いので、保守的に取った日で決める）。ビッグエコーで、未来形の告知（「12月1日より改定いたします」）の日付を過ぎて
    から取った表は `period_undatable`。
  - 年の無い日付の年が、取った日の移動で変わるとき（取った日から半年ほど離れた日付だけ）。
  - メガビッグ・歌広場の「ほかの店の告知」（CONVC-01）: ほかの店で見つけた料金の告知の期間は、その告知を最初に見た日時
    （告知のある店の `checked_at` の最小）より前に確かめた店に `"?"` で当てる。最後に確かめた日時は、元データの `checked_at` と
    `source/seen.json` の新しいほう。`seen.json` の日時が告知を最初に見た日時を越えたとき（その店を確かめ直したとき）に、
    当てた期間と注記が外れる。この 1 回だけで、その後 `seen.json` が何度進んでも本体は変わらない（試験 ILIFE2-03）。
    当てた期間は、期間が終わっても外さない（変換する日に依らない）。
- 試験: `tests/v3_others.test.mjs` の「実データ: 全チェーンの変換は、today を 30 日進めても・確認日時…」が、実データの写しで
  `convert_v3.mjs` を動かして確かめる（変わった店と欄を diagnostic に出す）。ビッグエコーは `tests/v3_bigecho.test.mjs` の IFAIL2-01（見本）と `tests/v3_bigecho_real_checked.test.mjs`（実データ。金額の見え方で比べる）。

元データの癖（lib で今の元データ全体を読んでみて見つけたもの）:

- ジャンカラの `source/prices.json` には、`period_tables` の無い店で `regular` に期間タブの欄（昼・夜・深夜）が続けて入っているものがある。
  そのまま 1 つの表にすると時間帯が重なり、検査に通らない。タブの切れ目は `update_prices.parse_period_tabs` と `scripts/jankara_periods.py` を読む。
- ジャンカラの元データには、欄の `band` にプラン名（「エンドレスフリータイム」「昼3時間パック」）、プランの `name` に窓の表記（「開店～閉店」）が入り、
  `hours` が空の欄がある。
- ビッグエコーなどでは、同じ時間帯に `drink`（「1ドリンク別」「ドリンクバー付」）の違う 30 分の料金が並び、区分の列もプランごとに違う
  （例 be-0408: 1ドリンク別は会員・一般だけ、ドリンクバー付は学生会員・学生・会員・一般）。v3 では時間帯を 1 つにし、`course` と、プランの `customers` で分ける。
  v2（`scripts/web/bigecho.js`）は 1ドリンク別と同じ区分をドリンクバー付から消すが、v3 は消さない（`keepAmbiguous`。ドリンクバー込みの金額も公式の金額）。
- 窓の読めないプラン（「※土日祝は10時～22時」など）を黙って落とさない。落とすと、ほかのプランを誤って「最安」と言いうる。
  店を `unknown`（`unreadable`）にするか、落とすならその理由と店の数を報告に書く。

## 出力

- `build/v3/<name>.jsonl`。`<name>` は manifest の名前（`jankara`・`bigecho`・`maneki` など。`^[a-z0-9_]{1,32}$`）。
- **チェーンの全店を 1 行ずつ書く。** 金額を出せない店も `{"id": …, "status": "unknown", "reason": "<コード>"}` で書く
  （理由のコードは SPEC.md 8 章）。行の無い店は「取得していない」（`not_collected`）として扱われる。
- id は v2 と同じ値・同じ型（ジャンカラは整数、ほかは文字列）。
- 書き出しは必ず `writeLines` を使う。id の順に並べる。検査に通らない店の行は、その店だけ `conversion_error` の不明に置き換えて
  残りを書き、`::warning::` を出す（置き換えた id は戻り値の `replaced`）。本体の形の誤り（同じ id など）と common・chains の誤りは、
  書かずに例外を投げる（SPEC.md 2.4）。試験では `{ strict: true }` を渡して、店の行の誤りでも例外にする（置き換えで誤りを見逃さない）。

```js
import { writeLines } from './lib.mjs';
writeLines('build/v3/bigecho.jsonl', 'bigecho', rows, { precedence: CHAIN_PRECEDENCE });
```

`precedence` はそのチェーンの `day_precedence`（common の規則。決まっていなければ省く＝既定 `[["hol"], [月〜日]]`）。

## lib.mjs の部品

| 部品 | すること |
|---|---|
| `labelToDays(label, { paired })` | 曜日の表記 → `days`。読めなければ `null`。「平日」は同じプランにほかの行があれば `["rest"]`、1 行だけなら月〜金 |
| `rowsFromV2(v2rows, customers, { nullAs })` | v2 のプランの `days` → v3 の `rows`。キーの無い区分は `"?"`。**v2 の `null` は既定で `"?"`**。元データで「－」と確かめた変換だけ `{ nullAs: null }` |
| `presentCustomers(v2rows)`、`pricesArray(prices, customers)` | 区分の並びと、金額の配列 |
| `completeRows(rows, fill)` | 覆っていない曜日（1 行だけの「平日」なら土・日・祝日）の行を足す。`fill` は `null`（公式の表から提供なしと言える）か `"?"` |
| `parseWindow(text)` | 「開店～19時」「18時～5時」→ `{from: "18:00", to: "29:00"}`。24 時を超える時計。読めなければ `null` |
| `parseLastEntry(text, window)` | 「3時※金土祝前 2:30」→ `[{days:["rest"],at:"27:00"},{days:["fri","sat","pre_hol"],at:"26:30"}]`。空なら `null`、読めなければ `undefined`（そのときはプランの `last_entry` を `"?"` にする） |
| `parseClock`、`clockToMinutes`、`minutesToClock` | 時刻と分 |
| `categoryOf(name, kind)` | v2 と同じプランの種類（`slot`・`free`・`night`・`endless`・`pack`） |
| `dedupeTables(tables)` | 同じ中身の表を 1 つにまとめ、`{tables, index}` を返す。期間の `table` は `index` で付け替える |
| `periodsFromDays(days)`、`mergePeriods(periods)` | 日ごとの対応 `{date, table, label, reason?}` を期間にまとめる |
| `isDate`、`addDays`、`weekdayOf`、`dateAttrs(date, holidaysSet)`、`pickRows(rows, attrs, precedence)` | 日付と行の選び方（エンジンと同じ決まり。試験に使う） |
| `REASONS`、`SHOP_REASONS`、`PERIOD_REASONS` | 理由のコード |
| `validateRow(row, { name, idType, precedence })` | 1 行の検査。誤りの文の配列（空なら合格） |
| `checkLines(text, { name, precedence })`、`readLines(path)` | 本体全体の検査と読み込み |
| `canonicalJson`、`compareIds`、`headerFor`、`writeLines(path, name, rows, { precedence, strict, log })` | 決まった書き方と書き出し。戻り値 `{count, bytes, replaced}` |
| `conversionErrorRow(row, problems, options)` | 検査に通らない行を、その店だけ `conversion_error` の不明の行にする（`writeLines` が使う） |

コマンド: `node scripts/v3/lib.mjs check build/v3/*.jsonl` で検査できる（誤りがあれば終了コード 1）。チェーンの `day_precedence` は
受け取らず既定の優先で確かめる。公開（publish_v3）は `checkLines` に common の優先を渡して確かめるので、結果が違いうる。

## 変換の決まり（SPEC.md 5 章の要点）

1. **表 1 つ = ある期間・パターンの料金表の全部。** v2 の「昼・夜・深夜」の欄は 1 つの表にまとめる。単位料金の時間帯は `bands`、
   フリータイム・パックは `window`。表を作ったら `dedupeTables` でまとめる。どの表も `schedule` から指す。
2. **曜日:** `labelToDays` で読む。ROUND1 の「土」は公式の意味（土曜と 3 連休の中日）なので、変換が `["sat", "mid3"]` にする。
   読めない表記がある表は、その店を `unknown`（`unreadable`）にする。
3. **金額のセル:** 整数（税込の円）・`null`（公式に「－」）・`"?"`（欄はあるが読めない）。税抜しか書いていない表は、店を
   `unknown`（`tax_excluded`）にする。
4. **期間:**
   - 告知の期間に表が無い → その期間を `{"table": "?", "reason": "period_unknown"}`。
   - 告知の期間の中で取った表しか無い（期間の表か通常の表か分からない）→ 店を `unknown`（`period_no_table`）。
   - 告知の日付が読めない → 店を `unknown`（`period_undatable`）。
   - カレンダー（まねきねこ・コート・ダジュール）→ 日ごとの対応を `periodsFromDays` でまとめ、最後の日の翌日から
     `{"to": null, "table": "?", "reason": "calendar_end"}` を足す（終わりのない項目「1月12日以降」があればそれを使う）。
   - 「本日～」（コート・ダジュール）は、公式を読んだ日（元データの店の `checked_at` の日。無ければ引数の `today`）から。その項目が期間の最初なら
     `from: null`（始まりなし）。本体が変換した日に依らないようにする（SPEC.md 5.8）。
   - 期間の外の表（`base`）は、公式に終わりのない通常の表があるときだけ番号。無ければ `"?"`。
   - 列の見出しが期間の表（まねきねこの年末年始の PDF。30 分の行の列が「12月11日～12月25日」「12月26日～1月11日」。2026-12-19）→
     期間ごとに、その期間の見出しを「全日」にし、ほかの期間の見出しとその列の 30 分の金額のマスを消した写しを、古い形の表と同じ読み方・
     検査に通す。表はその期間の日にだけ置き、`base` は `"?"`。読めない・金額の検査に通らない期間は `"?"`。1 名様の欄が一部の期間にしか
     無ければ（読めない期間があるときも）、欄の無い期間の 1 名様は `"?"`。料金表のページの文から消すのは見出しの数だけの期間の文字で、文の中の同じ期間は告知として読む。
     列の見出しでない期間だけの文字（下に金額のマスが無い）がある表は店を `unknown`（`range-columns-stray`）。
     見出しの行に期間と曜日が混ざる表・別の帯に曜日の見出しが残る表は店を `unknown`（`range-columns-mixed`）、読んだ日にどの期間も
     終わっていれば `period_no_table`（`range-columns-ended`）。年は PDF の日付に最も近い年で、表の文の「YYYY/M/D時点」から決めても
     同じ年でなければ `unknown`（`range-columns-year`）（`scripts/v3/maneki.mjs` の `rowFromRangeColumns`）。
5. **ジャンカラの年末年始:** 注記「12月の金土日、12月21日～1月3日は年末年始料金を適用」の日付の集合を作る。その日のタブの表が、
   注記の無い期間の表と同じならその日は `"?"`、違えばその表（06 §2）。取得した日のタブの全部の日が注記の日なら、そのタブの表をその範囲の日にだけ置く
   （SPEC.md 5.8 の「告知の期間のタブ」、POLICIES.md 7 章）。例は `schema/v3/examples/jankara.jsonl` の 4 番。
6. **1 名様:** 公式に 1 名様の料金があれば `schedule.solo` に完全な表を作る。1 名様の欄に載る時間帯は 1 名様の金額。載らない時間帯は、
   チェーンの規則が `solo: overlay`（今はジャンカラだけ）なら通常の表を写し、`unknown`（ビッグエコーなど）なら `"?"`（提供なしの `null` はそのまま）。
   店に 1 名様の料金があるのに、ある期間のタブに 1 名様の欄が無ければ、その期間の `solo` は `"?"`。
7. **料金と注文の条件:** 金額が決まっていて必ず掛かるもの（一律価格など）は `fees`。1ドリンク制・1ドリンク別は `order_requirements`
   （最低額は `min_yen` か common の `order_min_yen`。エンジンが見方 `minimum` のとき足す）。飲み物の込みは `drink_bar`（SPEC.md 5.9）。クーポン・アプリ・予約限定などは `conditions`（見積りに使わない）。
8. **注記:** `notes` は表示だけ。金額に関わる注記は、変換が `"?"`・期間・店の `unknown`（`notice_unclear`）に直してから入れる。
9. **店の情報**（名前・住所・緯度経度など）はジャンカラの行だけに書く。ほかのチェーンは `chains` にある。

## 試験の書き方

- `tests/v3_<チェーン>.test.mjs`（Python なら `tests/test_v3_<チェーン>.py`）。`node:test` と `node:assert/strict` を使う。
- 入力は小さな固定データ（`tests/fixtures/v3/<チェーン>/`）。公式に取りに行かない。今日の日付は引数で渡す。
- 出力は `writeLines` で一時ディレクトリ（`mkdtempSync`）に書いて、検査に通ることを確かめる。
- 金額だけでなく、`"?"`・期間・`unknown` の理由になる場面（読めない表記、期間の表が無い、税抜など）を必ず入れる。
- 実行は自分の試験だけ: `node --test tests/v3_<チェーン>.test.mjs`。lib の試験は `node --test tests/v3_lib.test.mjs`。
