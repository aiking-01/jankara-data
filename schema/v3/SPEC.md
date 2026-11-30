# v3 料金データの仕様（本体の schema 1）

## 0. この文書について

- 正は `jankara/docs/report/06-integrated-design.md`（以下 06）。この文書は、06 をほかの担当が迷わず実装できる細かさに書き下したもの。
  04（中身）と 05（運び方）は根拠と測定の記録。食い違うときは 06、次にこの文書に従う。
- 形は `schema/v3/*.schema.json`、形で言えない検査（期間の重なり、日付の実在、行の覆い方、番号の範囲など）は
  `scripts/v3/lib.mjs`。3 つが食い違うときはこの文書が正。**この文書・schema・lib は Spec 担当だけが変える。**
- 例は `schema/v3/examples/`（どれも `node scripts/v3/lib.mjs check` に通る）。ジャンカラ 4 番は実データから作った。
  ほかのチェーンの例の id は `-example` で終わり、金額は例示（公式の値ではない）。
- **大原則:** 料金を推測しない。公式から確定できないものは unknown。特別期間の表が無ければ、その期間に通常料金を出さない。
  誤った金額を出すより、出さないほうがよい。

## 1. 全体

```
dist/manifest.json, dist/*.json.xz      v2。中身も作り方も変えない
dist/v3/manifest.json                   v3 の目録（2 章）
dist/v3/f/<name>.<seq>.jsonl.xz         本体（3 章）。版ごとのパス。一度出したら変えない
dist/v3/f/<name>.<from>-<seq>.d.xz      差分（2.6）。前の版 from から seq への行の差分。一度出したら変えない
dist/v3/history.json, retired.json      公開の記録（2.2）。端末は読まない
build/v3/<name>.jsonl                   変換の出力（xz にしていない本体）。publish_v3 が読む
```

- 名前（`name`、`^[a-z0-9_]{1,32}$`）: `common`（祝日・注意する時期・チェーンの規則）、`chains`（店の一覧）、`jankara`、
  ほかのチェーン名（`bigecho`・`megabig`・`maneki`・`kan`・`joyjoy`・`banban`・`round1`・`joysound`・`cotedazur`・`utahiro` など）。
- **必須は `common`・`chains`・`jankara` の 3 つだけ。** ほかは任意。manifest に無い名前は端末から消す（05-MISS-05）。
- 本体の種類（`kind`）は名前で決まる: `common` → `common`、`chains` → `chains`、それ以外 → `prices`。
- 書く担当（06 §4）: `common` は D2、チェーンの `prices` は D3、`chains` は D4（か D1）、manifest と `f/` は D1 の `publish_v3`。
- `meta.json` は作らない。店ごとの確認日は manifest の `fresh`（2.3）。

## 2. manifest（`dist/v3/manifest.json`、`manifest.schema.json`）と差分

### 2.1 形

```jsonc
{
  "format": 3,
  "rev": 1796012345,             // 版。max(前の rev + 1, published_at)。下がらない
  "published_at": 1796012345,    // 公開した時刻（UNIX 秒）
  "requires": [],                // 読む側が知っていなければならない機能の名前。今は空
  "files": {
    "jankara": {
      "seq": 1796012345,         // 本体が最後に変わった公開の rev。パスに使う
      "schema": 1,               // 本体の形の版（見出し行の schema と同じ）
      "sha256": "…64 桁…",       // xz を解いた本体のバイト列の sha256
      "size": 5206,              // xz を解いた本体のバイト数（32 MiB まで）
      "xz": 1216,                // f/jankara.1796012345.jsonl.xz のバイト数（8 MiB まで）
      "count": 2,                // 本体の行数 − 1（見出しを除いた店の数。1〜100000）
      "checked_at": 1796001566,  // 店の確認日時の最大（2.3）
      "fresh": "01",             // 店の行の順に 1 文字。確認日が checked_at の日より何日前か（2.3）
      "d": {                     // 差分の一覧（2.6）。前の版の seq → 差分の大きさ。差分が 1 つも無ければ書かない
        "1795926000": {"xz": 476, "size": 561}
      }
    }
    // "common", "chains" と任意のチェーンが続く
  }
}
```

- epoch は無い（05-MISS-C2）。版の比較は `rev` だけで行う。
- manifest は Python の `json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":"))` と改行 1 つ。

### 2.2 rev・seq・パス・片付け

- `rev = max(前の manifest の rev + 1, published_at)`。
- 名前ごとに、本体の sha256 が前の manifest と同じなら `seq`・`xz`・`d` を変えない。違えば `seq = rev` にして、
  `f/<name>.<seq>.jsonl.xz` と差分 `f/<name>.<from>-<seq>.d.xz`（2.6）を書く。
- `f/` のパス（本体も差分も）に、違うバイト列を上書きしない（同じパスが既にあり中身が違えば公開を止める）。
  `f/` を書いてから manifest を書き、最後に `dist/v3/history.json` を書く。
- `files` が前の manifest とまったく同じなら、manifest を書き直さない（新しい rev を出さない。05-MISS-C3）。
- `dist/v3/history.json`（`{"<name>": [seq, …]}`。古い順）: 名前ごとに、manifest が指したことのある `seq` の新しい 8 つ（今の `seq` を含む）。
  差分の基点（2.6）と、残す本体を決める。読むときは前の manifest の `seq` と `d` の基点も足す（manifest を書いてから
  history.json を書く前に止まった公開の分）。読めなければ `::warning::` で知らせ、前の manifest だけから作り直す。
  manifest から外れた名前は消す（端末からも消えるので基点は要らない）。
- 片付け: 次のものは消さない。今の manifest が指す本体と差分、`history.json` の版の本体（差分の基点）。
  それ以外の `f/` の本体と差分は、そこから外れてから 24 時間は消さない（取得中の端末のため）。外れた時刻は
  `dist/v3/retired.json`（`{"f/<file>": 外れた UNIX 秒}`）に残し、記録の無いファイル（中断した公開の残りなど）は見つけた時刻から数える。
  記録する時刻は前の manifest の `rev` より前にしない（公開する機械の時計が戻った回に早く消さない）。
- **前の版の本体は `dist/v3/f/` に残したものを読む。git の履歴は読まない**（公開の作業場は浅い clone のことがあり、
  上の片付けで基点の本体は残るので要らない）。
- 取り消しは新しい rev で出し直して行う。`dist/v3` の git revert と削除はしない（06 §1）。
- xz は v2 と同じ設定: LZMA2、preset 9 | extreme、dict 2 MiB（`1 << 21`）、lc 4・lp 0・pb 0、検査は CRC32（`scripts/publish.py` の `XZ_FILTERS`）。
  差分の xz も同じ設定。

### 2.3 checked_at と fresh

- 店ごとの確認日時 `last_seen`（UNIX 秒）の出どころ（06 §1、04-MISS-05）:
  - `source/seen.json` で追っているチェーン（ジャンカラを含む）: その店の `last_seen`（元データの `checked_at` の新しい方）。
  - カラオケ館など seen の外のチェーン: 元データの確認日時（カラオケ館は `scripts/web/ocr.js:438-445` と同じく `max(verified_at, checked_at)`）。
- `checked_at` = その本体の店の `last_seen` の最大（秒）。
- `fresh` は**本体の店の行の順（見出しを除いた 2 行目から）に 1 文字ずつ**の文字列。長さは `count`。
  - その店の `last_seen` の日本時間の日が、`checked_at` の日本時間の日より何日前かを 36 進の 1 文字にする: `0`〜`9`、`a`（10）〜`z`（35）。
    **35 日以上はすべて `z`**。
  - 確認日時の無い店（取得していない `not_collected` の店、確認日時の分からない店）は `-`。
- `common`・`chains` は、元データを確かめた時刻を `checked_at` にし、`fresh` は `""`。
- 読む側: i 番目の店（本体の i+2 行目）の確認日 `last_seen の日 = checked_at の日（日本時間） − fresh[i] の日数`。`-` は確認日なし。
  秒は持たない（古さ `stale_days`（14）と先の日付の上限 `horizon_days`（60）の判定は日単位で足りる。`z` で丸めた店は 35 日以上前なので
  必ず `stale` になる。`stale_days` を 35 以上にするときは文字を増やす）。
  - 確認日の無い店で金額のある行は、エンジンが `stale`（不明）にする（9.4）。
- **`fresh` の長さが本体の店の行の数（`count`）と違えば誤り**（lib の `validateManifest`、`publish_v3`、`monitor_freshness.py`、読む側のどこでも）。
  読む側はその名前を使わない（必須の名前なら前の完全な組を使い続ける。2.5 の 5）。
- 例: ジャンカラの例の本体は 4 番・9999 番の順。4 番を 11-30、9999 番を 11-29 に確かめたので `checked_at` は 4 番の時刻、`fresh` は `"01"`。

### 2.4 公開（publish_v3、D1）の手順

1. `build/v3/<name>.jsonl` を読み、lib の `checkLines(text, { name, precedence })` に通す。`precedence` は、作った common の
   `chain/<name>` の `day_precedence` の `v`（`unknown` なら渡さない＝既定）。コマンドの `node scripts/v3/lib.mjs check <file>` は
   `precedence` を受け取らず既定の優先で確かめるので、公開の検査とは結果が違いうる（人が手で確かめるとき用）。通らない名前は、
   その名前の項目を前回のまま残し（`seq`・`sha256`・`checked_at`・`fresh`・`d` も前回のまま）、`::error::` で知らせる。
   - 店の行の誤りは、変換が書く時点で `writeLines` が**その店だけ** `status: unknown`・`reason: conversion_error` の行に置き換え
     （`detail` に最初の誤り。金額・表・注文の条件は写さない。店の情報と、検査に通る `hours`・`changed_at`・`price_hint`・`notices`・`notes` だけ写す）、
     ほかの店を書いて `::warning::` で知らせる。1 店の誤りでチェーン全体を端末から消さないため。
   - 変換が本体を作れなかった名前（変換の例外・時間切れ・本体の形の誤り＝見出し・id の並び・同じ id）は、`convert_v3` が
     `build/v3/convert.json` の `failed` に書き（必須の名前でも、ほかの名前は作る。終了コード 2）、下の P2 のとおりに扱う。
   - **名前ごとの異常の扱い（P2）。** 名前ごとの異常は次の 5 つ: 変換の失敗（上）、形の誤り（`checkLines` の誤り）、行の数の急な減り、
     異常な店が多すぎる（検査が外す店と、変換が `conversion_error` にした店を合わせて数える。上限は 10 店か 25% の大きいほう）、
     金額なしへの崩れ（金額のある店と、決まった理由で金額の無い店＝`period_no_table`・`contact_only`・`price_hint_only`・`closed`・
     `tax_excluded` を合わせて 0、または v2 の公開の店の数の半分未満。ただし原因で下の 2 つに分ける）。異常のある名前は、**必須でも任意でも**
     その名前の項目を前回のまま残し（`::error::`。残した項目が何日前に確かめたものかを書く）、ほかの名前は公開する（`partial`）。
     前回の項目が無いときは、任意の名前は manifest に載せず、必須の `common`・`chains`・`jankara` は v3 を公開しない（`failed`。
     前回の v3 が残る）。このため最初の公開は、必須の 3 つがどれも異常の無い回にだけ起きる。
     検査（`validate_data.py --stage v3 --repair`）は、残す名前を `build/v3/hold.json`（名前 → 理由）に書く。`hold.json` は検査が
     毎回書き直し、`convert_v3` が始めに消す（前の回の名前を残さない）。
   - **金額なしへの崩れの 2 つの原因。** 前回の項目を残すと、特別期間の間も前回の通常料金を出し続けてしまう（特別期間に通常料金を
     出さない、に反する）。そこで崩れた名前の本体を、店の `reason` で分ける。一覧は `validate_data.py` の `V3_PERIOD_UNKNOWN` の 1 か所。
     - **期間・告知による不明**: `period_undatable`・`notice_unclear`・`period_no_table`（変換が「料金の変わる期間・注記の告知があるが、
       料金を決められない」と判断した店）。店の理由に季節（注意する時期）のコードは無い（`season_unconfirmed` は見積りの理由）。
     - **壊れによる不明**: それ以外のすべての理由（`conversion_error`・`unreadable`・`not_collected`・`implausible` など）。
     - **主な原因の決め方**: 金額の無い店（`status` が `priced` でない店。決まった理由の店も含む）のうち、期間・告知の理由の店が
       **半分以上**（期間・告知の店の数 × 2 ≥ 金額の無い店の数）なら、主な原因は期間・告知。そうでなければ壊れ。
     - 主な原因が期間・告知なら、異常として扱わない: 新しい本体（不明の店）をそのまま公開し、`::error::` で知らせる（`partial`。
       前回の項目は残さない。前回が無くても載せる）。主な原因が壊れなら、上の異常（前回の項目を残す。前回が無ければ任意の名前は載せず、
       必須の名前は `failed`）。
     - **最初の公開**（その必須の名前の前回の項目が無い）で、必須の名前（`jankara`。料金の本体）に金額のある店（`status: priced`）が
       0 なら、原因がどちらでも v3 を公開しない（`failed`）。決まった理由の店だけの本体もここで止まる。金額のある店が 1 店以上あれば、
       v2 の半分未満への崩れは上の 2 つの規則に従う（期間・告知なら公開して知らせ、壊れなら `failed`）。
     - 行の数の急な減り・異常な店が多すぎる（`conversion_error` の数）・形の誤り・変換の失敗は、原因を分けずに前回の項目を残す。
   - 行の数の急な減りは前回の公開と比べる。chains は、`chains.json` から外したチェーンの前回の行を数えない（意図して外したもの）。
     正しい減少は、手で動かす `refresh.yml` の入力 `v3_accept_drop`（環境変数 `V3_ACCEPT_DROP`、名前をカンマ区切り）でその回だけ
     受け入れる（`::warning::` で公開する）。金額のある店の数が前回の公開から大きく変わったときは止めずに `::error::` で知らせる。
   - **意図した停止（P3）。** 変換の一覧（`convert_v3.mjs` の `CONVERTERS`）から外した名前は、行の数の減りや崩れの検査に掛けず、
     manifest から外す（端末から消える）。manifest から外れるのは、この名前と、店が 0 行の名前だけ。
   - 前回の項目を残すときは、前回の本体を読み直して xz の大きさ・`size`・`sha256` を確かめる（合わなければ残さない。必須の名前なら
     公開しない）。`d` は、差分のファイルがあり、xz の大きさと解いた大きさと 1 行目（`name`・`from`・`to`・`to_sha256`）が合うものだけ残す。
   - **試験の分け方（P1）。** 毎日の v3 の段（`scripts/push_data.sh`）は v3 の試験（`tests/v3_*.test.mjs`）を 2 回流す。
     まず実データ（`source/`・`build/`・`dist/`・`chains.json`）を含まない写し（`scripts`・`tests`・`schema`・`data`）で流す。
     これが**固定データの試験で、関門**: 落ちたら v3 は `failed`（前回の v3 が残る）。実データが無いと飛ばす試験は、そこでは飛ばされる。
     次に作業場で流し直し、落ちたら実データに左右される試験として `::warning::` と `partial` で知らせるだけにする。分け方は機械的で、
     実データが無いときに飛ばす試験が実データの試験。`data-safety.yml` もコードの push で同じ写しの試験を流す。v2 の関門
     （`refresh.yml` の Test parsers）には v3 の試験を入れない。
2. 各行を決まった書き方（3.5）で書き直したバイト列から、`sha256`・`size`・`count` を出す。
3. 2.2 と 2.3 で `seq`・`checked_at`・`fresh` を決める。`schema` は 1、`requires` は `[]`。本体の変わった名前は 2.6 で差分を作り、`d` を書く。
4. 書く manifest を lib の `validateManifest` と同じ決まりで確かめる（`fresh` の長さ、`d` の基点が `seq` より前、差分の xz が本体の xz の半分未満を含む）。
5. `f/` の本体を読み直して `sha256`・`size` を確かめ、差分は前の版の本体に当てて今の版の `sha256`・`size` になることを確かめてから manifest を書く。

v3 の段の結果（`scripts/push_data.sh` が GitHub Actions の出力 `v3` に書き、理由を出力 `v3_reasons`（「、」でつなぐ）に書く。
`refresh.yml`・`ocr.yml` が知らせの本文に入れる）:

| 結果 | 意味 |
|---|---|
| `ok` | v3 を公開した（`dist/v3` が前回と同じで push しなかった回を含む）。検査が店ごとに金額を外した（`unknown` にした）だけの回もここ（`::warning::` だけ） |
| `partial` | 公開したが知らせることがある。実データの試験に通らない（P1）、変換が一部の名前を作れない（`convert_v3` の終了コード 2）、検査か `publish_v3` が `::error::` を出した（P2 で前回の項目を残した名前、期間・告知による金額なしへの崩れで新しい本体を公開した名前、金額のある店の数の大きな変化、規則・祝日の一覧の根拠の期限が過ぎた・30 日以内） |
| `failed` | v3 を公開しなかった（`dist/v3` は前回のまま。前回の v3 が配られ続ける）。固定データの試験に通らない（P1）、`convert_v3` が入口で止まった（終了コード 1）、検査が止めた（前回の項目の無い必須の名前の異常、最初の公開で必須の名前に金額のある店が 0 など。P2）、`publish_v3` が失敗した（終了コード 1 は manifest を書き換えていない）、時間の上限（`V3_TIME_LIMIT`、既定 900 秒）を超えた、最新の main に載せ直せない、5 回 push できない、v3 の段の git の操作に失敗した |
| `skipped` | v2 を公開できず、v3 の段に進まなかった（`push_data.sh` は 0 以外で終わる） |

`v3_reasons` に書く理由: 固定データの試験・実データの試験・変換の失敗・変換の入口・検査で止めた・検査の知らせ・公開の失敗・
公開の知らせ・時間の上限・push できない・main に載せ直せない・git の操作。

v3 の段は v2 の公開（元データと `dist` の commit・push）が済んでから別のコミットで動く。v3 のどの結果でも v2 の公開は取り消さない。

### 2.5 読む側（A2・A3・A4）の決まり

1. manifest を `If-None-Match`（ETag）で取る。
2. 200 のとき: `format` が 3 でない、または `requires` に知らない名前がある → v3 を使わず v2 に戻る。
   `rev` が手元の rev より小さい → 取り込まない（手元のまま）。
3. 名前ごとに、手元の本体の sha256 と manifest の `sha256` を比べる。違う・無いときだけ取り直す:
   手元に本体があり、その `seq`（手元の本体を取ったときの manifest の `seq`）が `d` のキーにあれば、差分を取って当てる（2.6 の端末の手順）。
   `d` に無い・差分の取得か当て込みか照合に失敗した → `f/<name>.<seq>.jsonl.xz` を丸ごと取り、xz を解いて `size` と `sha256` を確かめる。
   どちらの道でも、最後に見出し行（3.2）と、`count`（店の行の数）と `fresh` の長さが合うことを確かめる。
4. **304 のときも、rev が同じときも、保存した remote の manifest と手元の各本体の sha256 を毎回照合する**（05-MISS-07）。
   合わない・欠けている名前は取り直す（3 と同じ。手元の本体が壊れているなら差分は使わず丸ごと）。
5. 必須の 3 つのどれかがそろわなければ、前の完全な組を使い続ける（切り替えは全部そろってから原子的に。05 の `current.json`）。
   任意の名前の失敗は、その名前だけを使わない。
6. manifest に無い名前は端末から消す。
7. `files.<name>.schema` が読む側の知っている版より大きい名前は使わない（必須の名前なら v3 を使わない）。
8. 知らない欄は無視する。

### 2.6 差分（`f/<name>.<from>-<to>.d.xz`）

本体は 1 行目が見出しで、あとは店ごとに 1 行・id の順（3 章）。差分は「消す id の一覧」と「入れ替える・足す行（今の版のバイト列そのまま）」。

**ファイルの形**（xz を解いた後。UTF-8・LF・最後も改行。xz の設定は本体と同じ）:

```jsonc
// 1 行目（キーは決まった書き方 3.5 の順）
{"from":1795926000,                    // 前の版の seq（manifest の d のキーと同じ数）
 "from_sha256":"d4b8…",                 // 前の版の本体の sha256
 "header":{"format":3,"id_type":"int","kind":"prices","name":"jankara","schema":1},  // 今の版の見出し行
 "jkd":1,                               // 差分の形の版。1 でなければ使わない
 "name":"jankara",
 "remove":[8],                          // 前の版から消す id（前の版の id を型もそのまま。前の版の行の順）
 "to":1796012345,                       // 今の版の seq
 "to_sha256":"d4c1…"}                   // 今の版の本体の sha256（manifest の sha256 と同じ）
// 2 行目から: 前の版と違う行・前の版に無い店の行を、今の版の本体のバイト列のまま、id の順に
{"address":"（例）","detail":"example: no price table on the page","id":9999,…}
```

- 1 行目の欄はこの 8 つだけ。行が 1 つも変わらない（見出しだけ変わった）ときは 1 行目だけ。
- 例: `schema/v3/examples/delta/`（10.6）。

**端末の手順**（手元の版の `seq` を `F`、manifest の項目を `E` とする）:

1. `E.d` に `String(F)` のキーが無ければ丸ごと取る。あれば `f/<name>.<F>-<E.seq>.d.xz` を取る（大きさは `E.d[F].xz`）。
2. xz を解く（展開後が `E.d[F].size` を超えたら失敗）。1 行目を読み、`jkd == 1`、`name == <name>`、`from == F`、`to == E.seq`、
   `from_sha256 ==` 手元の本体の sha256、`to_sha256 == E.sha256` を確かめる。
3. 手元の本体を行に分け、2 行目からを `id → 行のバイト列`（改行まで、そのまま）にする。
4. `remove` の id を消す（手元に無い id があれば失敗）。差分の 2 行目からの各行の `id` を読み、その id の行をその行のバイト列で
   入れ替えるか足す（`remove` と同じ id・差分の中で同じ id が 2 回は失敗。id の型は `header.id_type` のとおり）。
5. id の順（3.3。整数は数の順、文字列は UTF-8 のバイト順）に並べ直し、先頭に `header` を決まった書き方（3.5）にした行を付ける。
   行の中身は書き直さない（差分の行も手元の行も、本体のバイト列のまま）。
6. できたバイト列の大きさが `E.size`、sha256 が `E.sha256` と合うことを確かめる。**合わなければ、どこで失敗しても本体を丸ごと取る。**
   安全の保証はこの照合で、差分の作り方の誤りや取り違えは、ここで丸ごとの取得に落ちる。
7. 差分を連鎖させて当てない（`F` から直接の差分だけを使う）。

参照実装は `scripts/v3/format.py` の `make_delta`・`apply_delta`（`tests/test_v3_format.py` で、行の追加・削除・変更・見出しの変更・
整数と文字列の id・全行の入れ替え・空の差分と、壊れた差分・違う版の差分・照合の失敗を試す）。

**公開の側**（`publish_v3`）:

- 本体の変わった名前について、`history.json` のその名前の版のうち新しい 7 つ（今の版より前）それぞれから、今の版への差分を作る。
- 前の版の本体は `dist/v3/f/<name>.<from>.jsonl.xz` から読む（2.2）。無い・読めない版からは作らない。
- 作った差分は `apply_delta` で当てて、今の版の sha256 になることを確かめる。
- **差分の xz が本体の xz の半分以上になる組は作らない**（丸ごと取るほうが単純）。
- `d` は `{"<from の seq>": {"xz": 差分のファイルのバイト数, "size": 解いた後のバイト数}}`。7 つまで。差分が 1 つも無ければ `d` を書かない。
- 本体が変わらない名前は `d` も変えない（新しい差分は作らない）。
- 古い差分（`to` が今の `seq` でないもの、`from` が直近 7 つから外れたもの）は manifest から外れるので、2.2 の片付けで 24 時間後に消える。

## 3. 本体（JSON Lines）

### 3.1 バイト列

- UTF-8（BOM なし）、改行は LF、各行が 1 つの JSON の object、最後の行も改行で終わる。空行を入れない。
- 1 行目は見出し（3.2）。2 行目から 1 行に 1 店（common は 1 行に 1 項目）。`count = 行数 − 1`。
- 1 行は 1 MiB まで、本体は 32 MiB まで、xz は 8 MiB まで、店は 1〜100000。0 店の名前は manifest に載せない。
- 数は整数だけ。例外は緯度・経度（小数 5 桁まで。publish_v3 が丸める）。
- object のキーは ASCII。例外は common の `labels` と、プランの `drink_for` のキー（区分の名前）。

### 3.2 見出し行（`header.schema.json`）

```json
{"format":3,"id_type":"int","kind":"prices","name":"jankara","schema":1}
```

- `kind` は 1 章の決まり、`id_type` はジャンカラだけ `int`、ほかは `str`。読む側は `name`・`kind`・`schema` を manifest と照合する。

### 3.3 id

- 値と型は v2 と同じ: **ジャンカラは整数（店番号）、ほかのチェーンと `chains` は文字列**（`be-0077`、`dam-Resort Do Music Café 松江駅前通り店` など）。
  文字列の id は 1〜128 文字で、改行・制御文字を含まない。
- common の id: `settings`・`seasons`・`holidays/<年>`・`chain/<name>`。
- 並び: 整数は数の順、文字列は UTF-8 のバイト順（= コードポイント順。JS の既定の `sort` とは違う。lib の `compareIds`）。重ねない。

### 3.4 読む側の組み立て（05-MISS-06 への答え）

- 読む側は行を `Map(id → 行)` にするか、ファイルの順の配列にする。id の型を変えない（`4` を `"4"` にしない）。
- **v2 の形（`{schema_version, shops}`、辞書）へ組み直さない。** v2 の `chains`・`jankara` は配列で、並びも id のバイト順ではない
  （ジャンカラは 4, 5, 8, 10…の数の順）。v2 と v3 を、バイト列・並び・件数の一致で比べる自己検査は作らない。
- v2 と v3 の比較は、id（型込み）ごとの値で行う（04 §7.2 の影で動かす比較）。

### 3.5 決まった書き方と sha256

- 各行を Python の `json.dumps(v, sort_keys=True, ensure_ascii=False, separators=(",", ":"))` にして `"\n"` を足したもの。
  キーは UTF-8 のバイト順（Python の `sort_keys` と同じ）。
- lib の `canonicalJson` は、整数・文字列・真偽・null・配列・object で、これと同じ文字列になる（例の 7 ファイルで確かめた）。
  **sha256 は publish_v3 が Python で書き直したバイト列から取る**ので、変換が書く `build/v3/*.jsonl` のバイト列は一致しなくてよい。

## 4. 共通の値（`defs.schema.json`）

| 名前 | 形 | 意味 |
|---|---|---|
| date | `YYYY-MM-DD` | 日本時間の暦の日付。実在する日付（lib が確かめる） |
| month_day | `MM-DD` | 毎年くり返す日付（注意する時期）。`02-29` も書ける |
| clock | `HH:MM`（`00:00`〜`48:00`） | 営業日の時計。営業日 d の 0:00 からの時刻。24:00 を超える値は d+1 の暦日 |
| edge | clock か `OPEN`・`CLOSE` | 窓・時間帯の端。`OPEN` は開店、`CLOSE` は閉店（9.5 で営業時間から決める） |
| window | `{from, to}` | 営業日 d の `[d+from, d+to)`。`from < to`、長さは 24 時間まで。`OPEN` は from だけ、`CLOSE` は to だけ |
| open_close | `[開店, 閉店]` | その日の営業時間。閉店は開店より後で、開店から 24 時間以内 |
| cell | 整数・`null`・`"?"` | 整数は税込の円（0〜100000）。`null` は公式の表で提供なし（「－」）。`"?"` は欄はあるが読めない・載っていない |
| customers | 区分の配列 | アプリの 5 つの区分 `学生会員`・`学生`・`会員`・`シニア`・`一般` から 1〜5 個、重ねない |
| days | 語の配列 | 下の表。1〜10 個、重ねない |

日付の属性（`days` に書ける語）:

| 語 | 意味 |
|---|---|
| `mon`〜`sun` | 曜日 |
| `hol` | 祝日（common の祝日の一覧。振替休日・国民の休日を含む。年末年始を理由に祝日にしない: 12/29〜1/3 で祝日なのは 1/1 と、1/1 が日曜の年の 1/2（振替休日）だけ） |
| `pre_hol` | 翌日が `hol`。例: 12/31 は 1/1 の前日なので祝前日 |
| `mid3` | 前日・当日・翌日がどれも休み（土・日・`hol`）。3 連休以上の中日 |
| `rest` | 同じ `rows` のほかの行に当たらない日すべて。単独で、1 つの `rows` に 1 つまで |

時刻の正規化（lib の `parseWindow`・`parseLastEntry`）:

- 「18時～5時」→ `18:00`〜`29:00`、「24:00～5:00」→ `24:00`〜`29:00`、「22時～10時」→ `22:00`〜`34:00`、「18:00～0:00」→ `18:00`〜`24:00`。
- 終わりが始まり以前なら終わりに 24 時間を足す。
- 両端が時刻で、始まりが 5:00 より前（「0:30～8:00」「2:30～8:00」「0:00～5:00」）は、前の営業日の深夜の窓として**両端に** 24 時間を足す
  （→ `24:30`〜`32:00`、`26:30`〜`32:00`、`24:00`〜`29:00`）。暦日の `02:30` のまま書くと、エンジンが 0 時以降の曜日の規則（`overnight_day`）を
  見ずに暦日の曜日で確定させるため（レビュー SPEC-01）。`overnight_day` が `unknown` なら、エンジンは営業日 d と暦日 d+1 の両方で計算して幅にする。
  5:00 ちょうど（「5時～10時」）は営業日の始まりなので変えない。
- 片方が `OPEN`・`CLOSE` のとき、5:00 より前の時刻は次の暦日として読む（「開店～2時」→ `OPEN`〜`26:00`）。
- 最終受付は窓の中の時刻にする（窓の始まりより前なら +24 時間。窓が `OPEN` で始まるなら 5:00 より前を +24 時間）。
  「3時※金土祝前 2:30」（窓 23:00〜29:00）→ `[{"days":["rest"],"at":"27:00"},{"days":["fri","sat","pre_hol"],"at":"26:30"}]`。

## 5. 料金の行（`kind: prices`、`shop.schema.json`）

### 5.1 status

| status | 必須 | 意味 |
|---|---|---|
| `priced` | `id`・`status`・`tables`・`schedule` | 表がある店。日付や条件によっては不明になる（9 章） |
| `unknown` | `id`・`status`・`reason` | 金額を出せない店。`reason` は 8 章の店の理由。任意で `detail`（変換の内部の理由。画面に出さない）・`price_hint`（「〜円から」。見積りではなく、価格順に使わない）・`hours`・`notes`・`notices` |

- 変換はチェーンの全店を書く。行の無い店は `not_collected` として扱う（画面は「料金不明（取得していません）」）。
- 両方に任意で `changed_at`（その店の本体の中身が最後に変わった UNIX 秒）。
- `priced` に任意で `order_requirements`（5.9）・`drink_bar`（5.9。その店のプランの既定。省くと `"?"`）。

### 5.2 店の情報（ジャンカラの行だけ）

`name`・`url`（`https://`）・`prefecture`・`address`・`lat`・`lng` は**ジャンカラの行に必須**、`access`・`closed` は任意。
**ほかのチェーンの行には書かない**（`chains` にある）。lib が両方を確かめる。

### 5.3 表（`tables`）

- 表 1 つ = ある期間・パターン・1 名様の、料金表の全部。v2 の「昼・夜・深夜」の欄は 1 つの表にまとめる（`group` に欄の名前を残す）。
- `{customers, bands, plans, notes?}`。`customers` は表の区分の並びで、プランが `customers` を持てばそちらを使う。
- 表は 1〜64 個。同じ中身の表は 1 つにまとめる（lib の `dedupeTables`）。**どの表も `schedule` のどこかから指す**（指されない表は誤り）。

### 5.4 時間帯（`bands`）

- 単位料金のプランだけが使う時間帯の窓（12 個まで）。`from` の順に並べ、重ねない。最後の時間帯は翌日の最初の時間帯に重ねない
  （`last.to − 24:00 ≤ first.from`）。
- `OPEN` は最初の時間帯の `from` だけ、`CLOSE` は最後の時間帯の `to` だけに書ける。時間帯の間のすき間は「単位料金なし」。

### 5.5 プラン（`plans`）

| kind | 必須 | 意味 |
|---|---|---|
| `unit` | `name`・`category: "slot"`・`band`・`unit`・`rows` | 単位料金。`unit` は 10・15・30・60 分。`first_minutes`（5 の倍数）があれば初回だけその長さで、各行に `first` が要る |
| `free` | `name`・`category`・`window`・`rows` | フリータイム。窓の終わり（と閉店）まで |
| `pack` | `name`・`category`・`window`・`minutes`・`rows` | 時間パック。`minutes`（30〜720）だけ居られ、窓の終わりと閉店で切る。`minutes` は窓より長くしない |

- `category` は v2 の `planCategory` と同じ（lib の `categoryOf`）: 単位料金は `slot`、名前に「エンドレス」→ `endless`、
  「ナイトパック」→ `night`、「時間パック」→ `pack`、それ以外 → `free`。
- 共通の任意の欄: `group`（表示の欄の名前）、`customers`、`course`（「1ドリンク制」「ドリンクバー付き」など、利用者が選ぶもの）、
  `last_entry`（5.7）、`people_min`（2〜30。満たさなければプランを作らない）、`conditions`、`drink`・`drink_for`（表示）、
  `order_requirements`・`drink_bar`（5.9。`drink_bar` を省くと店の行の値）。
- 単位料金で、同じ `band` と同じ `course` のプランは 1 つ。同じ `band` に `course` のあるプランと無いプランを並べない
  （コースの区別のない重なりは変換で止める。04 §2）。

### 5.6 行（`rows`）

```json
{"label":"金土祝前","days":["fri","sat","pre_hol"],"prices":[2720,2930,3080,3080,3400]}
```

- `label` は公式の表記（表示用）、`days` は 4 章の語、`prices` は `customers` の順のセル。`unit` は 1 単位、`free`・`pack` は 1 回の
  1 人あたりの金額。`first` は `first_minutes` のあるプランの初回の金額。
- 覆い方: `rest` の行があるか、7 つの曜日がどれかの行に入っていること（lib が確かめる）。
- 「平日」: 同じプランにほかの行があれば `["rest"]`。1 行だけなら月〜金で、土・日・祝日の行を変換が足す（lib の `completeRows`。
  `null` か `"?"` を変換が選ぶ。迷ったら `"?"`）。「全日」は 7 つの曜日。
- ROUND1 の「土」は、公式の意味（土曜と 3 連休の中日）なので変換が `["sat", "mid3"]` にする。
- 同じ優先の段（9.3）で 2 つ以上の行が当たり、値が違う表は誤り（lib の検査。チェーンの優先は `writeLines` の `precedence` で渡す）。
- v2 の `null` は「－」と「読めない」を区別していない。lib の `rowsFromV2` は既定で `"?"` にする。

### 5.7 最終受付（`last_entry`）

- プランの `last_entry`:
  - 書かない・`null`: プランの最終受付の記載なし。
  - `"HH:MM"`: 全日同じ。窓の中の時刻にする。
  - `{"before_close": 分}`: 閉店の何分前か。
  - `"?"`: 記載はあるが読めない → **そのプランはどの入店時刻でも不明**（`last_entry_unknown`）。
  - 配列 `[{days, at}]`: 曜日ごと。行と同じ選び方（9.3）。
- 店の `last_entry`: 全プランに効く。`"?"` は注記（`last_entry_unread`）だけで、確かさは変えない。

### 5.8 schedule

```jsonc
"schedule": {
  "regular": {"base": 0, "periods": [...], "seasons": ["nenmatsu"]},   // 必須
  "solo":    {"base": 1, "periods": [...]}                             // 任意。1 名様
}
```

- `base`: 期間の外の表の番号。`"?"` は期間の外も不明（`base_unknown`）。
- `periods`: `{from, to, table, label, reason?}`。日付は両端を含む。`from` の順に並べ、重ねない。`from: null`（始まりなし）は最初の
  期間だけ、`to: null`（終わりなし）は最後の期間だけ。
  - `table`: 番号はその表。`"?"` は不明（`reason` は `period_unknown`（既定）か `calendar_end`）。番号の配列（2〜4 個）は
    「どれかだが公式で決まらない」（幅、`period_choice`）。`reason` は `"?"` の期間にだけ書く。
  - `label`: 公式のタブ名・パターン名など（表示用）。
- `seasons`: 店のデータが「この時期も通常どおり」と明示している注意する時期（6.2）の id。無ければその時期は不明になる（9.4）。
- 本体に `until` は書かない。先の日付の上限は common の日数で決める（06 §2）。

変換の決まり:

| 場面 | 書き方 |
|---|---|
| 告知の期間に表が無い | その期間を `{"table": "?", "reason": "period_unknown"}` |
| 告知の期間の中で取った表しか無い | 店を `unknown`（`period_no_table`）。期間の外で取り直すまで通常の表も不明（R4(b) は採らない） |
| 告知の日付が読めない | 店を `unknown`（`period_undatable`） |
| 日ごとのカレンダー | 日→表の対応を `periodsFromDays` でまとめ、最後の日の翌日から `{"to": null, "table": "?", "reason": "calendar_end"}`（終わりのない項目があればそれ） |
| 「本日～」（コート・ダジュール） | 公式を読んだ日（元データの店の `checked_at` の日、日本時間。無ければ元データの `updated_at` の日、それも無ければ変換した日）から。その項目が期間の最初なら `from: null`（始まりなし） |
| 終わった項目（コート・ダジュール） | 捨てない。公式の JSON に残っている間は期間に残し、公式から消えたら消える（元データに従う）。エンジンは日付で期間を選ぶので、過去の期間は先の日の金額を変えない。読んだ日の前日より後に使える項目が 1 つも無い店だけ `unknown`（`period_no_table`） |
| 通常料金の始まり（コート・ダジュール） | `start_date_time` があれば、その前日までを `{"from": null, "table": "?", "reason": "period_unknown"}` にし、終わりが無ければ表は `base`（変換した日で `base` と期間を切り替えない） |
| 変換した日（全チェーン共通） | 本体は元データ（`source/` の記録と、その店を公式で読んだ日＝店の `checked_at`・PDF の日付・画像を確かめた日など）だけで決まり、変換した日（`--today`）に依らない。同じ元データなら毎日バイト単位で同じ本体になる（06 §1。確認日時だけの変化・日付が進んだだけでは本体を変えず、確認日時は manifest に入れる。行単位の差分が効く）。年の無い日付・「本日」・告知が終わったか・画像が載ってからの日数（まねきねこの共通の画像）は、変換した日ではなく読んだ日を基準に読む。読んだ日に終わっていなかった期間は、変換した日が過ぎても捨てない（元データから消えたら消える。エンジンは日付で期間を選ぶので、過去の期間は先の日の金額を変えない）。期間の中で取った表の店（`period_no_table`）・告知が続いている店は、期間が終わっても読み直すまで `unknown` のまま（変換した日で通常の表に戻さない）。変換した日を使うのは、店の読んだ日も元データの `updated_at` も無いときの代わりだけ |
| 期間の外 | 公式に終わりのない通常の表があるときだけ `base` に番号。無ければ `"?"` |
| ジャンカラの年末年始（06 §2） | 注記「12月の金土日、12月21日～1月3日は年末年始料金を適用」の日付の集合を作り、その日のタブの表が注記の無い期間の表と同じなら `"?"`、違えばその表 |

1 名様（`solo`）:

- 公式に 1 名様の料金がある店は、`schedule.solo` に**完全な表**を作る。1 名様の欄に載る時間帯（`group`）のプランは 1 名様の金額にする。
  1 名様の欄に載らないプランは、チェーンの規則が `solo: overlay` のとき（今はジャンカラだけ）だけ通常の表を写す。規則が `unknown` のチェーン
  （ビッグエコーなど）は金額を `"?"` にする（一部の曜日だけの表の残り＝提供なしの `null` はそのまま）。写すと、公式に載っていない 1 人の金額を確定で出すため。
- 店に 1 名様の料金があるのに、ある期間のタブに 1 名様の欄が無い → その期間の `solo` は `"?"`（06 §3 の「未掲載」と同じ考え）。
- 1 名様の欄が別の金額の足し算で書かれている（カラオケ館の「お一人様のご利用は上記金額+¥50」）→ 足した表を作り、注記の文を
  表の `notes` に残す（例 10.5）。

### 5.9 料金（`fees`）・注文の条件・条件

- `fees`（金額が決まっていて必ず掛かるもの。足す）:
  `{code: flat|solo_extra|room|course|other, text, per, amount, when?, applies_to?}`
  - `per`: `person_visit`（1 人 1 回）、`person_unit`（1 人 1 単位ごと。`applies_to: ["unit"]` だけ）、`room_visit`（1 部屋 1 回。1 人あたりは ÷ 人数）。
  - `amount`: 整数か `"?"`（当てはまれば `fee_unknown`）。
  - `when`: すべて満たすときだけ掛かる。`people`（人数がちょうど）、`people_min`（以上）、`customers`（選んだ区分がこの中）、`course`（プランのコース）。
  - `applies_to`: `unit`・`free`・`pack` のどれに掛かるか（書かなければ全部）。
- `fee_overlap`: 2 つ以上の `fees` が当てはまるとき。`sum` は全部足す。`"?"`（書かないときも）は不明（`fee_overlap`）。
- `order_requirements`（店とプランの両方に書ける）: `{code: one_drink|one_order|other|unknown, text, min_yen?}`。必ず表示する（06 §2）。
  - code の使い方（ENG-01）: **飲み物の注文の義務は `one_drink`・`one_order`・`unknown` で書く。** `one_drink`・`one_order` は
    義務があると公式で確かめたもの。義務があるか・最低額がいくらかが公式の文から決まらないもの（まねきねこの「ドリンクオプション制」、
    コート・ダジュールの「ドリンクバー無料」なのに「ドリンクバー＋590円／学生会員は無料」とあるもの）は `unknown`（文は `text` に残す）。
    `other` は**金額に関わらない条件**（「入室時に会員証を提示」など）だけに使う。`other` の `text` に飲み物の注文を思わせる語
    （ドリンク・オーダー・注文・飲み放題）があれば変換の誤りとし、lib の検査でその店を `conversion_error` にする（5.12）。
    義務ではない飲み物の案内（コート・ダジュールの「ドリンクバー無料・ソフトクリーム有料（ソフトクリーム食べ放題＋100円）」）は
    `order_requirements` に入れず、`notes` か `drink_bar` に書く。
  - `min_yen`: 義務を満たす最低額（整数、税込・1 人あたり）。公式に書いてあるときだけ。無ければ common の `order_min_yen`（6.4）。
    `order_min_yen` を当てるのは `one_drink`・`one_order` だけ（`other`・`unknown` には当てない）。
  - **エンジンは見方 `minimum`（既定）のとき、室料に最低額を足す**（1 人分。義務が複数あれば最も高い 1 つ。同じ 1 品で満たせるため）。
    `other` は `min_yen` があるときだけ足し、無ければ金額に関わらない（守りとして、`min_yen` の無い `other` の文に上の語があれば `order_unknown`）。
  - 最低額の決まらない義務（`one_drink`・`one_order` で `min_yen` も `order_min_yen` も無い。理由 `drink_price_unknown`）と `code: "unknown"`
    （理由 `order_unknown`）は、**不明ではなく「下限だけ分かる幅」**にする: `certainty: "range"`、`min` は室料 ＋ 分かっている飲み物代、
    `max` は `null`（上が開いている。9.1・9.11。jankara/docs/report/07-drink-display.md §5.1）。見方 `drink_bar` では足さない。
  - 義務が無いと書けるのは、**義務が無いと公式で確かめたときだけ**。確かめていない店・プランは
    `[{"code": "unknown", "text": "注文の条件は公式の表で確認"}]` を置く。`unknown` は `min_yen` を持たず、同じ並びにほかの義務と並べない（lib が確かめる）。
- `drink_bar`（店の行とプラン）: `true`・`false`・`"?"`。そのプランの金額（当てはまる `fees` を足した後）にソフトドリンクの飲み放題が
  含まれるか。プランで省くと店の行の値、店の行で省くと `"?"`。読めない・決められない（区分によって違う、など）ものは `"?"`。推測で `true` にしない。
  `true` のプランに、プラン自身の `one_drink`・`one_order` の義務を書かない（lib が確かめる）。
  エンジンは見方 `drink_bar` のとき `true` の選択肢だけを候補にし、`"?"` は不明（`drink_bar_unknown`）、`false` は候補から外す。
  - チェーンごとの書き方（07 §5）: ジャンカラは店のページに「全プランでソフトドリンクが無料飲み放題」の文があれば店の行を `true`・義務なし、
    文が無い・記録が無い店は `"?"` と `unknown`。メガビッグ（飲み放題込み）・歌広場（ソフトドリンク飲み放題のコース）は `true`・義務なし。
    ビッグエコー・JOYSOUND は「ドリンクバー付」のプランが `true`、「1ドリンク別」が `false` と `one_drink`。カラオケ館はドリンクバー付きの
    コース（追加料金は `fees` の course）が `true`、1ドリンク制が `false` と `one_drink`。コート・ダジュールは「ドリンクバー無料」が `true`
    （「ドリンクバー無料・ソフトクリーム有料」も `true`・義務なしで、ソフトクリームの追加料金は店の `notes`）、「1ドリンクオーダー」が `false` と
    `one_order`、「ドリンクバー無料」なのに追加の文にドリンクバーの追加料金・学生会員だけ無料とあるものは `"?"` と `unknown`。
    まねきねこは「1ドリンク別」が `false` と `one_drink`（最低額は common の 451、表の題に「N円以上」があれば `min_yen`）、
    表の題の「ドリンクオプション制」は `"?"` と `unknown`。飲み物の条件が書いていないプランは `"?"` と `unknown`。
    JOYJOY は金額を出さない（店の行が `unknown`）。
- `conditions`（プラン）: `{code: coupon|app|reservation|campaign|other, text}`。条件のあるプランは見積りに使わない
  （今の「条件付きプラン（見積り対象外）」に出す。04 §2.11）。

### 5.10 営業時間・最低利用時間

- `hours`: `{text?, week?, overrides?}`。
  - `week`: `mon`〜`sun`・`hol`・`pre_hol` → `[開店, 閉店]`・`null`（休み）・`"?"`（分からない）。キーは任意。
  - `overrides`: `[{from, to, hours, label?}]`。期間の営業時間（両端を含む、並べて重ねない）。
  - 営業日 d の引き方: d を含む `overrides` → `hol`（d が祝日）→ `pre_hol`（d が祝前日）→ d の曜日。キーが無ければ次へ。
  - 24 時間営業（「24時間営業」「24時間」）は、`week` の全曜日（`mon`〜`sun`。`hol`・`pre_hol` は書かなくてよい）を `["05:00", "29:00"]` と書く。
    営業日の境（5:00）から次の境までで、日をまたいでつながる。`["00:00", "24:00"]` とは書かない（0〜5 時が前の営業日と切れる）。`overrides` の期間の営業時間も同じ。
- `min_stay`: 最低利用時間（分）。単位料金は `max(滞在, min_stay)` で数える。

### 5.11 注記と告知

- `notes`（店・表）: 表示だけ。**金額を変えない。** 金額に関わる注記は、変換が `"?"`・期間・店の `unknown`（`notice_unclear`）に直す。
- `notices`: `{text, from, to}`。期間の告知の原文と読めた期間（表示用）。効き方は `schedule` に書く。

ジャンカラの告知の文の読み方（取得 `scripts/update_prices.py`、変換 `scripts/v3/jankara.mjs` の `readSeasons`）:

- 取得は、料金の欄（`#price`。表を除く）の文字を塊（`div`・`p`・`li` など）ごとにつなぎ（`<br>`・`<span>` は文を切らない。読点で終わる塊は次の塊とつなぐ）、
  「。」で文に分ける。告知の語（特別料金・年末年始・お盆・GW・ゴールデンウィーク・繁忙・特定日）を含む文、「…料金を適用／実施」の文、
  日付つきの「通常料金」の文、告知の欄（`price-special__txt`）の文（料金の語が無い文も）を、出てきた順に `alert_texts` に残す。
  長さでは落とさない（落とすと変換が「告知なし」と区別できない。CONV2-01）。
- 料金の欄が無い店と、料金の欄の外に告知の語がある店（告知が欄の外に移った疑い）は、`alert_texts` を `null` にする。
  変換は `alert_texts` が配列でない店（`null` と、欄を持たない古い記録）を「告知なし」とせず、店ごと `unknown`（`period_undatable`）にする。
- 変換が期間として読む文は、告知の語か「料金」を含む文（語に無い名前の特別料金も読む）。日付つきの「通常料金」の文（「1月4日以降は通常料金です」）と、
  通常に戻る日だけを言う文（「1月4日以降は通常営業となります」）は、告知の語が無ければ期間を作らない。
- 料金・告知の語は無いが日付（「M月」「M/D」）を含む文（「12月24日・25日はフリータイムのご利用を休止いたします」「12月31日は22:00閉店となります」）も
  捨てない（CONV2-01）。プランの有無・営業時間が変わる日なので、「<日付>(、<日付>)*は…」の型（日付は「M月D日」「D日」「M月D日～(N月)E日」「M/D」
  「N月の<曜日>」。「・」で並べてよい）で読めれば、その日を期間 `"?"`（`period_unknown`、label「告知のある日（公式に表なし）」）にして `notices` に残す。
  日付も料金・告知の語も無い文だけを読まない。
- 読点で始まる・終わる文（タグで切れた文の断片）、期間の型（「<項目>(、<項目>)*は<…料金>を適用」）に当たらない料金の文、上の型に当たらない日付つきの文、
  日付を読めない文、告知の語（`alerts`）があるのにその語の文が無い店は、店ごと `unknown`（`period_undatable`）。推測で期間を作らない。

### 5.12 lib の `validateRow` が確かめること

schema に合う / id の型（見出しの `id_type`）/ ジャンカラだけ店の情報 / 日付の実在と `from ≤ to` / 期間の並びと重なり・`null` の位置 /
表の番号の範囲 / 指されない表 / `reason` は `"?"` の期間だけ / 注文の義務の `unknown`（最低額なし・1 つだけ）/
`code: "other"` の `text` に飲み物の注文の語（ドリンク・オーダー・注文・飲み放題）があれば誤り（5.9。飲み物の注文の義務は `one_drink`・`one_order`・`unknown`）/
`drink_bar: true` のプランの 1 ドリンクの義務 / 時間帯の並び・重なり・`OPEN`・`CLOSE` の位置 / 窓の向きと長さ /
パックの長さ / `band` の範囲 / 同じ時間帯・コースの単位料金 / セルの数（区分の数と同じ）/ `first` と `first_minutes` /
`rest` の書き方・行の覆い方・同じ優先の段での食い違い / 最終受付が窓の中 / `person_unit` の `applies_to` / 営業時間の向き。
本体全体（`checkLines`）: 見出し、id の順と重なり、改行・BOM、1 行の大きさ、common の必須の行と祝日の年の続き。

## 6. common（`kind: common`、`common.schema.json`）

```jsonl
{"format":3,"id_type":"str","kind":"common","name":"common","schema":1}
{"id":"chain/jankara","kind":"chain","label":"ジャンカラ","name":"jankara","rules":{…}}
{"dates":["2026-01-01",…],"id":"holidays/2026","kind":"holidays","retrieved":"2026-11-30","source":"内閣府「国民の祝日」","year":2026}
{"id":"seasons","kind":"seasons","seasons":[{"from":"12-29","id":"nenmatsu","label":"年末年始","to":"01-03"}]}
{"horizon_days":60,"id":"settings","kind":"settings","stale_days":14}
```

### 6.1 settings

- `horizon_days`（60）: 店を最後に公式で確かめた日 ＋ この日数より先の日付は不明（`beyond_horizon`）。06 §2 の N。
- `stale_days`（14）: 店を最後に確かめてからこの日数を過ぎたら、その店の金額は全部不明（`stale`）。publish.py の `STALE_DAYS` と同じ。

### 6.2 seasons（注意する時期）

- `{id, label, from: MM-DD, to: MM-DD}`。`from > to` は年をまたぐ。初期値は `nenmatsu` 12-29〜01-03 だけ。
- その時期の日付で、店の期間に当たらず、店の `schedule.<part>.seasons` にその id が無ければ不明（`season_unconfirmed`）。

### 6.3 holidays

- 1 年に 1 行。`dates` はその年の国民の祝日・振替休日・国民の休日（内閣府の一覧）を昇順。`source`・`retrieved`（取った日）。
- 年は続ける。今年は必ず含む（無ければ common を作らずに止める）。来年が無ければ警告（`::warning::`）。2 年先まで入れておく。
  前年は入れなくてよい（入れていない。前年の日付が要るのは年明けの深夜の営業日などで、一覧の外として下の扱いになる）。**一覧の外の年**に当たる日付は、`hol`・`pre_hol`・`mid3` のありなしを両方試し、
  金額が違えば不明（`holiday_unlisted`）。計算で祝日を出さない。

### 6.4 チェーンの規則（`chain/<name>`）

各規則は `"unknown"` か `{"v": 値, "basis": 公式の記述の要約か引用, "src": URL か資料の場所, "checked": 確かめた日}`。
根拠は、公式の記述か、HANDOFF 2.5 の照合（公式の表と照合して誤りがなかった読み方）か、表そのもの（06 §2）。根拠のない推測は `"unknown"`。

| 規則 | v | 決まっているとき | `unknown` のとき |
|---|---|---|---|
| `customers` | `{classes, map}` | 店の表にその区分の列があればそれ。無ければ `map[区分]` の列。`map` のキーはチェーンに**無い**区分、値はある区分 | 列が無ければ不明（`class_missing`） |
| `solo` | `same`・`overlay` | `schedule.solo` の無い店で、1 名様は通常の表。`overlay` は「1 名様の欄に載らない時間帯は通常の表」で、変換が完全な表を作る根拠にもなる | `schedule.solo` の無い店の 1 名様は不明（`solo_unknown`） |
| `unit_boundary` | `start` | 時間帯の境をまたぐ単位は、始まりの時間帯の金額 | 始まりと終わりの両方で計算し、違えば幅（`unit_boundary`） |
| `overnight_day` | `band_start`・`calendar` | 24:00 以降の単位の曜日・祝日を、営業日 d で見るか、暦日 d+1 で見るか | 両方で計算し、違えば幅（`overnight_day`） |
| `period_day` | `band_start`・`calendar` | 24:00 以降の単位の期間（表）を、d で見るか d+1 で見るか | 両方で表を選び、違えば幅（`period_day`）。片方でも不明なら不明 |
| `day_precedence` | 属性の段の配列 | 9.3 の優先 | 既定 `[["hol"], ["mon",…,"sun"]]`（04 §5.3） |
| `after_plan` | `unit_price` | フリータイム・パックの後の滞在は単位料金（9.7）で足す | 足さない。`covers_stay: false`、「X 時まで」 |
| `horizon_days`（任意） | 日数 | settings の `horizon_days` の代わり | settings の値 |
| `order_min_yen`（任意） | 整数（税込・1 人あたり）か `null` | `min_yen` の無い注文の義務（5.9）の最低額。まねきねこ 451（全店共通の注記）、ほかは `null` | `null`・`unknown`・書かないときは最低額が分からない（見方 `minimum` でその選択肢は不明） |

- `customers.map` は、そのチェーンの**全店の表にその区分の列が無い**と言えるときだけ書く（学生の列が無いチェーンで学生は一般、など）。
  列が店によってあったり無かったりするなら書かない（06 §2）。lib はキーが `classes` に無いこと・値が `classes` にあることを確かめる。
- 単位の数え方（始めた単位は 1 単位分払う）は定義で、規則ではない（04 §2.7）。
- 想定の値（D2 が公式で確かめて決める）: ビッグエコー `day_precedence` `[["pre_hol"],["hol"],[月〜日]]`（根拠が祝前日の土日に及ばないので、
  今は `unknown`。POLICIES.md 2.2）、ROUND1
  `[["sat","mid3"],["sun","hol"],["fri","pre_hol"],["mon","tue","wed","thu"]]`、ジャンカラ `solo: overlay`。
- `labels`: 公式の列の見出し → アプリの区分（変換の記録。エンジンは読まない。例: コート・ダジュール `student_30` → 学生会員）。

## 7. chains の行（`kind: chains`、`chains.schema.json`）

- v2 の `chains` の店の記録と同じ欄・同じ値: `id`・`chain`・`name`・`prefecture`・`address`・`hours`（文）・`lat`・`lng`・`url`・`reserve`、
  任意で `modified`。これ以外の欄は写さない。ジャンカラの店は入れない（ジャンカラの行が持つ）。

## 8. 理由のコード

画面の文はアプリが持つ（下の文は lib の `REASONS` の既定）。データは店・期間のコードだけを持ち、見積りのコードはエンジンが付ける。

| コード | どこ | 確かさ | 意味 |
|---|---|---|---|
| `not_collected` | 店 | 不明 | 公式の料金を取得していない（行が無い店もこれ） |
| `unreadable` | 店 | 不明 | 公式の料金表を読み取れない |
| `period_undatable` | 店 | 不明 | 料金が変わる期間の告知があり、日付を読めない |
| `period_no_table` | 店 | 不明 | 料金が変わる期間の中で、公式に期間の料金が載っていない |
| `notice_unclear` | 店 | 不明 | 料金に関わる注記を読めない |
| `contact_only` | 店 | 不明 | 料金は店舗への問い合わせ |
| `price_hint_only` | 店 | 不明 | 公式には最低料金（〜円から）だけ |
| `tax_excluded` | 店 | 不明 | 公式の表が税抜の金額だけ |
| `implausible` | 店 | 不明 | 読んだ金額が不自然 |
| `closed` | 店 | 不明 | 閉店・休業中 |
| `conversion_error` | 店 | 不明 | 変換で誤りが出た |
| `period_unknown` | 期間 | 不明 | 特別期間で、公式に料金が載っていない |
| `calendar_end` | 期間 | 不明 | 公式の料金カレンダーの外 |
| `stale` | 見積り | 不明 | `stale_days` を過ぎて確かめていない |
| `beyond_horizon` | 見積り | 不明 | 最後に確かめた日 ＋ `horizon_days` より先 |
| `season_unconfirmed` | 見積り | 不明 | 注意する時期で、店のデータが通常どおりと言っていない |
| `base_unknown` | 見積り | 不明 | 期間の外で `base` が `"?"` |
| `solo_unknown` | 見積り | 不明 | 1 名様の料金が無い（`detail.cause` に元の理由） |
| `class_missing` | 見積り | 不明 | 選んだ区分の列が無く、`map` も無い |
| `cell_unknown` | 見積り | 不明 | 使うセルが `"?"` |
| `fee_unknown` | 見積り | 不明 | 当てはまる料金の `amount` が `"?"` |
| `fee_overlap` | 見積り | 不明 | 料金が 2 つ以上当てはまり、`fee_overlap` が `sum` でない |
| `last_entry_unknown` | 見積り | 不明 | プランの `last_entry` が `"?"` |
| `day_not_listed` | 見積り | 不明 | その日に当たる行が無い（lib の検査で覆い方を確かめるので、通常は起きない） |
| `period_conflict` | 見積り | 不明 | 期間が重なる（lib の検査で防ぐ。エンジンの守り） |
| `holiday_unlisted` | 見積り | 不明 | 祝日の一覧の外の年で、祝日かどうかで金額が変わる |
| `too_ambiguous` | 見積り | 不明 | 読み方の組み合わせが 8 通りを超える |
| `unit_boundary` | 見積り | 幅 | 時間帯の境をまたぐ単位の数え方が決まらない |
| `overnight_day` | 見積り | 幅 | 0 時以降の曜日の数え方が決まらない |
| `period_day` | 見積り | 幅 | 0 時以降の期間の数え方が決まらない |
| `day_rule_ambiguous` | 見積り | 幅 | 祝日・祝前日・曜日のどの行か決まらない |
| `period_choice` | 見積り | 幅 | 期間の表が番号の配列（どれかだが決まらない） |
| `hours_unknown` | 見積り | 注記 | 営業時間が分からず、閉店を判定していない |
| `last_entry_unread` | 見積り | 注記 | 店の最終受付を読めない |

## 9. 確かさとエンジン（A1 の `web/engine3.js`）

### 9.1 3 つの確かさ

| certainty | 意味 | 価格順・「最安」 |
|---|---|---|
| `confirmed` | 公式の表と確かめた規則だけで 1 つの金額に決まる | 価格順と「最安」は confirmed だけで比べる |
| `range` | 公式の金額のどれかだが、どれかが決まらない（最小〜最大）。または下限だけ分かる（`max: null`） | confirmed の後に置く |
| `unknown` | 公式から決められない | 安い順に出さない |

- 1 つの選択肢の確かさは、使った部分のうち最も弱いもの（unknown ＜ range ＜ confirmed）。
- 幅の理由が付いても、読み方のどれでも金額が同じならその理由は付けず confirmed のまま。
- range は `min < max`、または `max` が `null`。
- **下限だけ分かる幅**: 見方 `minimum` で、室料は決まるが飲み物の注文の義務の最低額が決まらない（`drink_price_unknown`）か、
  義務が分からない（`order_unknown`。code `unknown`）だけのとき。`min` は室料 ＋ 分かっている飲み物代、`max` は `null`（上が開いている）。
  不明（unknown）ではない。幅の中では上が閉じた幅より後ろに並べる（9.12）。見方 `drink_bar` で `drink_bar` が `"?"` のときは不明。
- unknown の選択肢は `min`・`max` を `null` にする（金額を出さない）。

### 9.2 入力

`quote3(row, common, ctx)`。すべて端末の中のデータで、通信しない。

- `row`: 本体の 1 行。`common`: common の本体（祝日・時期・settings・そのチェーンの規則）。
- `ctx`: `{chain, entry, stay, people, customer, plan, today, last_seen}`。`entry` は入店の絶対分（日本時間の 1970-01-01 0:00 からの分。v2 の `toAbs`
  と同じ）、`stay` は分か `null`（未定）、`customer` はアプリの区分、`plan` はプランの種類の絞り込みか `null`、`today` は端末の今日（日本時間）、
  `last_seen` は 2.3 の店の確認日（日本時間の日。`fresh` が `-` の店は無し）。エンジンは日付だけを使うので、秒で受け取る実装には
  その日の 0:00（日本時間）の UNIX 秒を渡せば同じ結果になる。

### 9.3 日付の属性と行の選び方（lib の `dateAttrs`・`pickRows` が手本）

```
候補 = rest でない行のうち、その日の属性のどれかを days に含む行
候補が無い → rest の行（無ければ day_not_listed）
for level in day_precedence:
    この段の属性で当たる候補があれば chosen = それら、終わり
どの段でも当たらない → chosen = 候補すべて
extra = chosen でない候補のうち、優先の宣言に無い属性（既定では pre_hol・mid3）で当たる行
chosen と extra の金額（first を含む）が違えば 幅（day_rule_ambiguous）
```

例（既定の優先 `[["hol"], [月〜日]]`。祝日は 2026〜2027 の一覧）:

| 日 | 行 | 結果 |
|---|---|---|
| 祝日の月曜（11/23） | 平日（rest）／土日祝 | 土日祝 |
| 祝日の月曜の前の日曜（11/22） | 日祝／金土祝前 | 日祝。金土祝前（祝前で当たる）の金額が違えば幅 |
| 5/4（祝日で翌日も祝日） | 日祝／金土祝前 | 日祝。金土祝前と違えば幅 |
| 祝日の金曜（2027-01-01） | 日祝／金土祝前 | 日祝（金土祝前は曜日で当たり、曜日は祝日より下の段） |
| 祝日の水曜（2027-08-11） | 平日（rest）／金土祝前 | 平日 |
| 12/31（木。1/1 の前日なので祝前日） | 平日（rest）／金土日祝祝前 | 金土日祝祝前（04 §5.3 の表の「平日」は誤り） |

### 9.4 表の選び方

```
table_for(part, 日付 d):              // part は schedule.regular か schedule.solo
    d > last_seen の日付 + horizon_days → 不明(beyond_horizon)
    d を含む期間がある:
        table が番号 → その表
        table が "?" → 不明(期間の reason。無ければ period_unknown)
        table が配列 → 幅(period_choice)。表ごとに計算する
    d が注意する時期で、part.seasons にその id が無い → 不明(season_unconfirmed)
    base が番号 → その表、"?" → 不明(base_unknown)
```

- 店全体: `row.status` が `unknown` → その `reason`。確認日が無い（`fresh` が `-`）か、`today − last_seen の日付 > stale_days` → 不明（`stale`）。
- 1 名（`people == 1`）: `schedule.solo` があればそれで選ぶ（不明はすべて `solo_unknown`、元の理由は `detail.cause`）。無ければ
  チェーンの `solo` が `same`・`overlay` なら `regular`、`unknown` なら `solo_unknown`。
- 24:00 以降の時刻の日付 d は `period_day`（表）と `overnight_day`（曜日・祝日）で決める（6.4）。

### 9.5 営業日・時間帯・営業時間

- 窓と時間帯は営業日 d ごとに `[d+from, d+to)`（絶対分）に置く。時刻 t を含む窓は、t の暦日とその前日の両方で探し、
  両方にあれば前日（続いている営業日）を使う。
- `OPEN`・`CLOSE` は d の営業時間（5.10）の開店・閉店。`null`（休み）の日は窓を作らない。分からない（`"?"`・キーが無い・`hours` が無い）
  ときは `OPEN = 05:00`、`CLOSE = 29:00` で計算し、注記 `hours_unknown` を付ける（閉店で切らない。今の v2 と同じ）。
- 滞在が閉店を越えれば閉店で切る（`covers_stay: false`）。ただし次の営業日の開店が今の閉店と同じか前なら、営業はつながっているとして
  次の営業日の閉店まで延ばす（最大 8 日先まで。途中に分からない日があれば閉店は分からない）。24 時間営業（5.10。`["05:00", "29:00"]`）は
  毎日 5:00 でつながるので、5:00 で切らない。

### 9.6 区分と人数

1. 列: 表（かプラン）の `customers` に `ctx.customer` があればその列。無ければ `customers.map[ctx.customer]` の列（規則が決まっているとき）。
   それも無ければ不明（`class_missing`）。
2. `people_min` を満たさないプランは作らない。`conditions` のあるプランは作らない。
3. セル: 整数はその金額。`null` は提供なし（単位料金はそこで終わり、フリータイム・パックは作らない）。`"?"` は不明（`cell_unknown`）。

### 9.7 単位料金

```
stay = max(stay ?? 120, min_stay ?? 0)              // 未定は v2 と同じく 120 分で比べる
t = entry; 初回は first_minutes（あれば）、以降は unit
while t < entry + stay:
    t を含む時間帯（9.5）。無ければ終わり（covers_stay: false）
    表は 9.4、行は 9.3、列は 9.6
    単位 [t, t+長さ) が時間帯の境をまたぎ、金額が違う → unit_boundary の規則
    プランの最終受付を過ぎた単位は始めない
    金額を足し、t += 長さ                            // 始めた単位は 1 単位分
```

コースのあるプランは、コースごとに別の選択肢にする（同じ時刻の別のコースを混ぜない）。

### 9.8 フリータイム・パック

- 入店が窓（9.5）の中で、プランの最終受付（5.7）より前のときだけ作る。
- 含む時間: `free` は窓の終わりと閉店の早い方まで、`pack` は `minutes`（窓の終わりと閉店で切る）。
- 金額: 入店の日付で表（9.4）と行（9.3）を選んだセル。
- 滞在が含む時間より長いとき: `after_plan` が `unit_price` なら、残りを 9.7 で足す。`unknown` なら足さず `covers_stay: false`、
  `until` = プランの終わり。

### 9.9 料金と注文の条件

- 当てはまる `fees`（5.9）を足す。`room_visit` は ÷ 人数（並べ替えは割った値、表示は円未満を切り上げ）。
  `amount: "?"` に当たれば `fee_unknown`、2 つ以上当たり `fee_overlap` が `sum` でなければ `fee_overlap`。
- `order_requirements`（店とプラン）は選択肢に入れて表示する。見方 `minimum`（既定）では最低額（5.9）を足す。最低額が決まらない
  （`drink_price_unknown`）・義務が分からない（`order_unknown`）ときは、不明ではなく下限だけ分かる幅（9.1。`max: null`）。
  code `other` は `min_yen` があるときだけ足す（5.9）。見方 `drink_bar` では足さず、`drink_bar`（5.9）で候補を選ぶ（07 §5.1）。

### 9.10 幅の組み合わせ

- 決まらない読み方（`unit_boundary`・`overnight_day`・`period_day`・`day_rule_ambiguous`・`period_choice`・`holiday_unlisted`）を次元とし、
  **読み方の組み合わせごとに合計を出して、その最小と最大**を `min`・`max` にする（部分ごとの最小・最大を足さない。04 §5.8）。
- 次元は、実際に金額が変わったものだけを数える。組み合わせが 8 通りを超えたら不明（`too_ambiguous`）。
- 組み合わせのどれかが不明なら、その選択肢は不明。`holiday_unlisted` で金額が違えば、幅ではなく不明。

### 9.11 出力

```jsonc
{
  "status": "ok" | "unknown",        // unknown: 行が unknown、stale、beyond_horizon（入店の日）
  "reasons": ["stale"],              // 店全体の理由
  "options": [{
    "plan": {"table": 0, "index": 3, "kind": "free", "name": "夜フリータイム", "category": "free", "course": null, "group": "夜"},
    "certainty": "confirmed" | "range" | "unknown",
    "min": 3080, "max": 3080,        // 1 人あたり税込の円。confirmed は同じ値、range は min < max か max が null（下限だけ分かる。9.1）、unknown は null
    "reasons": [],                   // 確かさを下げた理由のコード（unknown の理由 → 幅の理由の順）
    "detail": {},                    // 理由ごとの補い（solo_unknown の cause など。任意）
    "notes": ["hours_unknown"],      // 注記のコード（確かさを変えない）
    "covers_stay": true,
    "until": 29600000,               // 居られる終わり（絶対分）
    "parts": [{"kind": "free", "from": 0, "to": 0, "date": "2026-12-05", "table": 0, "row": "金土祝前", "count": 1, "min": 3080, "max": 3080}],
    "fees": [{"code": "flat", "text": "一律価格", "min": 330, "max": 330}],
    "order_requirements": [{"code": "one_drink", "text": "1ドリンク別（ワンドリンクの注文が必要）"}]
  }],
  "main": 0,                         // 主表示の options の添字（null あり）
  "lowest": 0,                       // 「最安」の印（null あり）
  "summary": {"certainty": "confirmed", "min": 3080, "max": 3080, "option": 0, "covers_stay": true},  // 店の要約（下）
  "reference": {"customer": "一般", "summary": {"certainty": "confirmed", "min": 3300, "max": 3300, "option": 0, "covers_stay": true}}  // 任意（下）
}
```

`parts` の細かい欄は A1 が決めてよい（金額の内訳を画面と試験で使える形）。上の欄の名前と意味は変えない。
`status` は、見方 `drink_bar` でドリンクバー込みの候補が 1 つも無いとき `no_drink_bar`（不明とは分ける。安い順に出さず、近い順に出す）。

- `summary`（店の要約。一覧の金額と価格順に使う）: 滞在を賄う confirmed・range の選択肢だけを見る（無ければ賄わない confirmed・range から）。
  `min` はその中の下限の最小、`max` は上限の最小（confirmed は金額、range は `max`。`null` の上限は数えない。全部 `null` なら `null`）。
  `min === max` でその値が confirmed の選択肢なら `confirmed`、そうでなければ `range`。候補が無ければ `unknown`（`min`・`max` は `null`）。
  `option` は `max` を決めた選択肢（無ければ `min` を決めた選択肢）の添字、`covers_stay` は賄う選択肢があるか。
- `reference`（区分を替えた参考。任意）: 選んだ区分の列が表に無く（`class_missing`）、店の `summary` が `unknown` のときだけ、
  区分を替えて計算し直す（学生会員 → 会員 → 一般、学生・会員・シニア → 一般の順。替えた区分の列も無ければ次）。
  替えた区分で `summary` が confirmed で滞在を賄うときだけ `{customer, summary}` を付ける。参考なので、`summary`・`main`・`lowest`・
  並べ順・「最安」には使わない。

### 9.12 並べ方と「最安」（06 §2、04 §5.9・§5.10）

- 店の中: 滞在を賄う → 確かさ（confirmed・range・unknown）→ range の中では上が閉じた幅を先、下限だけ分かる幅（`max: null`）を後
  → 金額（confirmed は金額、range は `max`、`max` が `null` なら `min`）。
- 主表示: 賄う confirmed の最安。無ければ range、それも無ければ unknown。
- 「最安」の印: 賄う選択肢がすべて confirmed か、range の `min` が候補の金額以上のときだけ。賄う選択肢に unknown が 1 つでもあれば付けない。
- 損益分岐は confirmed どうしだけ。
- 一覧の安い順: 1) confirmed で滞在を賄う店を金額順 2) confirmed で途中まで 3) range の店を近い順。unknown の店は出さない
  （ジャンカラも同じ）。近い順の一覧では unknown の店も出し「料金不明」と書く。

## 10. 例（`schema/v3/examples/`）

| ファイル | 中身 |
|---|---|
| `manifest.json` | 例の 7 本体を公開した manifest（sha256・size・xz・count・checked_at・fresh。`tests/test_v3_publish.py` の固定データで `publish_v3` が出すものと同じ） |
| `delta/jankara.1795926000.jsonl`・`delta/jankara.1795926000-1796012345.d.jsonl` | ジャンカラの前の版と、そこから例の `jankara.jsonl` への差分（xz を解いた後。10.6） |
| `jankara.jsonl` | 4 番（洛北店。2026-11 の元データから lib で作った）と、`unknown` の 9999 番 |
| `bigecho.jsonl` | 告知の期間の前に取った店（期間は `"?"`）と、期間の中で取った店（`period_no_table`） |
| `cotedazur.jsonl` | 日付→表のカレンダー。日付の項目は幅。「本日～」の期間は始まりなし（`from: null`） |
| `maneki.jsonl` | パターンのカレンダー、`calendar_end`、一律価格、最低 60 分、1ドリンク別（`drink_bar: false`） |
| `kan.jsonl` | 2 つのコース（1ドリンク制は `drink_bar: false`、ドリンクバー付きは `true`）と、1 名様の昼 +50 円の表 |
| `chains.jsonl`・`common.jsonl` | 店の一覧と common（`chain/maneki` に `order_min_yen` 451 円。形は `data/v3/policies.json` から `common.mjs` が書くものと同じで、`expires` は持たない） |

### 10.1 ジャンカラ 4 番（期間タブと年末年始の注記）

元データのタブは「12/3まで」「12/4〜12/17」「12/18〜1/3」の 3 つで、通常の表は 3 つとも同じ。1 名様の欄は「12/3まで」だけにある。
注記「12月の金土日、12月21日～1月3日は年末年始料金を適用」の日は、タブの表が注記の無い期間の表と同じなので不明。

```jsonc
"tables": [ /* 0: 通常（昼・夜・深夜の 5 プラン） */, /* 1: 0 の昼の 2 プランを 1 名様の金額にした表 */ ],
"schedule": {
  "regular": {"base": "?", "periods": [
    {"from": null,         "to": "2026-12-03", "table": 0,   "label": "12/3まで の料金"},
    {"from": "2026-12-04", "to": "2026-12-06", "table": "?", "label": "年末年始料金（公式に表なし）", "reason": "period_unknown"},
    {"from": "2026-12-07", "to": "2026-12-10", "table": 0,   "label": "12/4〜12/17 の料金"},
    {"from": "2026-12-11", "to": "2026-12-13", "table": "?", "label": "年末年始料金（公式に表なし）", "reason": "period_unknown"},
    {"from": "2026-12-14", "to": "2026-12-17", "table": 0,   "label": "12/4〜12/17 の料金"},
    {"from": "2026-12-18", "to": "2027-01-03", "table": "?", "label": "年末年始料金（公式に表なし）", "reason": "period_unknown"}]},
  "solo": {"base": "?", "periods": [
    {"from": null,         "to": "2026-12-03", "table": 1,   "label": "12/3まで の料金"},
    {"from": "2026-12-04", "to": "2026-12-17", "table": "?", "label": "12/4〜12/17 の料金", "reason": "period_unknown"},
    {"from": "2026-12-18", "to": "2027-01-03", "table": "?", "label": "12/18〜1/3 の料金", "reason": "period_unknown"}]}
}
```

- 深夜フリータイム: `window` `23:00`〜`29:00`、`last_entry` `[{"days":["rest"],"at":"27:00"},{"days":["fri","sat","pre_hol"],"at":"26:30"}]`。
- 1/4 以降はどのタブにも無いので `base: "?"`（12 章の 1）。

### 10.2 ビッグエコー（告知の期間）

- `be-example`: 告知「12月4日〜1月3日は年末年始料金」の前に取った表。`base: 0`、期間 12-04〜01-03 は `"?"`（`period_unknown`）。
  `notices` に原文。12/4 より前は確定、期間の中は不明。
  プランはどれも「ドリンクバー付」（`drink_bar: true`、注文の義務なし）。
- `be-example2`: 期間の中で取り、期間の表が無い店 → `{"status":"unknown","reason":"period_no_table"}`。

### 10.3 コート・ダジュール（カレンダー）

```jsonc
"schedule": {"regular": {"base": "?", "periods": [
  {"from": null,         "to": "2026-12-04", "table": 0,      "label": "本日～12月4日"},     // 「本日」は公式を読んだ日。期間の最初なので始まりなし
  {"from": "2026-12-05", "to": "2026-12-06", "table": [1, 2], "label": "12月5日～6日"},      // 日付の項目: 平日側と週末側の幅
  {"from": "2026-12-11", "to": "2026-12-11", "table": [1, 2], "label": "12月11日、14日～17日"},
  {"from": "2026-12-14", "to": "2026-12-17", "table": [1, 2], "label": "12月11日、14日～17日"},
  {"from": "2026-12-18", "to": "2027-01-11", "table": [1, 2], "label": "12月18日～1月11日"},
  {"from": "2027-01-12", "to": null,         "table": 0,      "label": "1月12日以降"}]}}
```

12/7〜12/10 はカレンダーに無いので `base: "?"` で不明（`base_unknown`）。表 1・2 は日付の項目の平日側・週末側の金額を全曜日に置いた表。
変換した日が進んで項目が終わっても、公式の JSON に残っている間はこの期間を捨てない（本体が変換した日に依らない。5.8）。

### 10.4 まねきねこ（パターンのカレンダー）

- 表 0 通常・1 パターン A・2 パターン B（「※非会員の場合、料金が異なる場合がございます」があるので一般の列は `"?"`）。
- 期間: 11-28〜12-18 通常、12-19〜20 A、12-21〜23 通常、12-24〜25 B、12-26〜01-03 A、01-04〜01-17 通常、
  `{"from":"2027-01-18","to":null,"table":"?","reason":"calendar_end"}`。`base: "?"`。
- `fees`: 一律価格 330 円（1 人のとき）と 330 円（一般のとき）、どちらも `applies_to: ["unit"]`、`fee_overlap: "?"`（1 人の一般は不明）。
- `min_stay: 60`、`drink_bar: false`、`order_requirements: [{"code":"one_drink","text":"1ドリンク別（ワンドリンクの注文が必要）"}]`（見方 `minimum` で common の `order_min_yen` 451 円を足す）。

### 10.5 カラオケ館（1 名様 +50 円）

- 表 0: 昼・夜 × コース「1ドリンク制」（`drink_bar: false`、`order_requirements` に one_drink）と「ドリンクバー付き」（`drink_bar: true`、義務なし）の 4 つの単位料金。
  1ドリンク制の one_drink は、common の `chain/kan` に `order_min_yen` が無いので最低額の決まらない義務（9.9 の下限だけ分かる幅）。
- 表 1: 表 0 の昼（`band` 0）の 2 つのコースの全セルに 50 円を足した表。注記「★会員・一般(OPEN~19:00)のお一人様のご利用は上記金額+¥50となります。」を
  表 0・1 の `notes` に残す。`schedule`: `regular {base: 0}`、`solo {base: 1}`。

### 10.6 差分（ジャンカラ）

- 前の版 `delta/jankara.1795926000.jsonl`: 4 番（今の版と同じ）、8 番（閉店。今の版に無い）、9999 番（`detail` が今と違う）。
- 差分 `delta/jankara.1795926000-1796012345.d.jsonl`（xz を解いた後。配るのは xz にした `f/jankara.1795926000-1796012345.d.xz`）:
  1 行目の `remove` は `[8]`、2 行目に今の版の 9999 番の行。4 番は同じなので入らない。
- 前の版にこの差分を 2.6 の手順で当てると、`jankara.jsonl` と同じバイト列（`manifest.json` の jankara の `sha256`・`size`）になる。
  例の `manifest.json` は 1 回目の公開なので `d` を持たない（2.1 の例は、この差分を載せたときの形）。

## 11. 変換と公開の担当へ

- 変換の書き方・lib の部品・試験の書き方は `scripts/v3/README.md`。
- v2（`dist/manifest.json`・`dist/*.json.xz`・`scripts/web/*.js`・`scripts/convert.mjs`・`build/*.json`）の出力を変えない。
- 変換は `build/v3/<name>.jsonl` を `writeLines` で書く。検査に通らない店の行は、その店だけ `conversion_error` の不明になる（2.4）。
  本体の形の誤り（見出し・id の並び・同じ id・店が 0 行）と、common・chains の誤りは書かれない。試験では `{ strict: true }` を渡すと、
  店の行の誤りでも置き換えずに例外を投げる（変換の誤りを試験で見つけるため）。

## 12. 公式で確かめること・未決のこと

公式で確かめること（この仕様を書く間、公式サイトには行っていない）:

1. **ジャンカラ:** 期間タブの最後（1/3）より後の料金。例では `base: "?"`（公式に書いていない）にしたので、1/4 以降の日はタブが
   増えて取り直すまで不明になる。店ごとの取り直しは 3 日に 1 回（`crawl_plan.py` の `EVERY_DAYS`）なので、タブの境の翌日に
   取り直す計画（D4）が無いと、1/4〜1/6 に不明の店が出る。
2. **ジャンカラ:** 期間タブに 1 名様の欄が無いとき、1 名様は「未掲載」か「通常と同じ」か（例では `"?"`）。注記「12月の金土日…」が全店で同じか。
3. **ジャンカラ:** `solo: overlay`（1 名様の欄に載らない時間帯は通常の料金）の根拠（HANDOFF 2.5 の実機照合で足りるか）。
4. **コート・ダジュール:** 日付の項目の `day_of_week_select`（`''`・`False`）の意味（例では平日側と週末側の幅）。
5. **まねきねこ:** 一律価格が「1 人」と「非会員」の両方に当たるときに両方掛かるか（`fee_overlap`）、一律価格が 30 分の料金だけに掛かるか。
6. **カラオケ館:** 「+¥50」の範囲（曜日・時間帯・区分）が店ごとに注記どおりか。
7. **チェーンの規則（D2）:** `unit_boundary`・`overnight_day`・`period_day`・`day_precedence`・`after_plan`・`solo`・`customers.map` を
   公式の記述で確かめて書く。既定の優先（祝日 > 曜日）は 04 の既定で、公式の根拠は無い（04 の反論で C 以下とされた）。
8. **祝日:** 例の 2027 年の春分・秋分は計算した値。D2 が内閣府の CSV から作る。
9. **曜日の表記「金土日祝前」:** 金・土・日・祝前日（祝日を含まない）と読んだ。使っているチェーンの公式の意味。
10. **ビッグエコーなど、コースごとに区分の列が違う表:** 「1ドリンク別」に会員・一般の列だけがあり、「ドリンクバー付」には学生会員・学生・会員・一般の
    列がある店（be-0408 など）。v3 はドリンクバー付のプランの区分を消さずに残す（v2 は 1ドリンク別と同じ区分を消していた）ので、会員・一般は
    両方のコース、学生会員・学生はドリンクバー付だけが金額を持つ。学生の 1ドリンク別は不明（`class_missing`）。学生が 1ドリンク別を使えるか
    （使えるなら何の料金か）を公式で確かめれば、プランの作り方で確定にできる。

未決（この仕様で決めたが、利用者か実装で見直す余地があるもの）:

- `stale_days` は 14（配信の `STALE_DAYS` と同じ）。v2 のアプリの 21 日とは違う（04-MISS-02 は 21 に触れている）。
- 祝日の一覧の外は、04 の「計算して幅」ではなく「金額が違えば不明」（`holiday_unlisted`）。一覧は 2 年先まであるので、60 日の上限の中では起きない。
- プランの `last_entry: "?"` は、04 の「終わりの前のプランの長さの間だけ不明」より厳しく、どの入店時刻でも不明。
- パックの窓は「入店できる時間」かつ「終わりを切る時間」とした（v2 に区別が無い）。
- 例の金額（ジャンカラ 4 番以外）は例示。チェーンの例の表の作りは、D3 がそのチェーンの元データで決める。
