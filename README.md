# jankara-data

カラオケナビが使う店舗と料金のデータを公開するリポジトリです。
GitHub Actions が毎日 04:10（日本時間）に各チェーンの公式サイトから作ります。

## アプリへ配るもの（`dist/`）

| ファイル | 内容 |
|---|---|
| `manifest.json` | 各ファイルの sha256、大きさ、店の数、確認日時 |
| `chains.json.xz` | 11 チェーンの店舗（名前・住所・座標・公式の予約ページ） |
| `jankara.json.xz` | ジャンカラの料金 |
| `bigecho.json.xz` | ビッグエコーの金額（変換できた店だけ） |
| `maneki.json.xz` | まねきねこの金額（変換できた店だけ） |
| `megabig.json.xz` | メガビッグの金額（変換できた店だけ） |
| `utahiro.json.xz` | 歌広場の金額（変換できた店だけ。料金・営業時間の変更の告知があり、その期間がまだ終わっていない店と、終わった後に確かめていない店は配らない。配れる店がなければ manifest に載せない） |
| `kan.json.xz` | カラオケ館の金額（変換できた店だけ） |
| `joysound.json.xz` | JOYSOUND 直営店の料金。比較用料金と、昼・夜の公式料金表全行（`source_rates`） |
| `joyjoy.json.xz` | JOYJOY公式ページの最低料金（「～」付き。確定料金ではありません） |
| `cotedazur.json.xz` | コート・ダジュールの公式料金JSONと30分の `regular` / `solo` 料金 |
| `banban.json.xz` | BanBanの通常・ヒトカラ料金（画像で確認できた店舗のみ） |
| `round1.json.xz` | ラウンドワンの確認済み30分料金（最初の承認店舗登録後に作成） |

通信量を抑えるため、アプリは毎日 `manifest.json` だけを読み、sha256 が変わったファイルだけをダウンロードします。
確認日時は `manifest.json` にあり、確認できなかった店にだけ店ごとの `checked_at` が残ります。

料金は参考情報です。正しい料金は各チェーンの公式サイトで確認してください。

## 作り方

- `chains.json` と `source/` は公式サイトから読んだ元データです。確認日時だけの変更はコミットしません（ジャンカラだけは、期間タブの境の後に確かめ直した店があり、その期間の初日以降に表の変わった店＝公式の表が切り替わった証拠が元データにあれば、中身が同じでも確認日時をコミットします。v3 の変換が、表を置く期間を確認日で決めるため。証拠が無い回は戻して実行のログに `::warning::` を出し、その店は今日の料金が不明のままです。`scripts/select_changes.py`）。
- `scripts/convert.mjs` が料金表を金額へ変換し、読めない表は配りません。
- `scripts/update_megabig.py` がメガビッグの公式店舗一覧と料金表を取得します。
- `scripts/update_utahiro_prices.py` が歌広場の店のページから料金表・営業時間・告知の文字を取得します（店ごとに 3 日に 1 回、1.5 秒ずつあけて）。`scripts/web/utahiro.js` は決まった形の表だけを金額にし、知らない形（料金表の末尾の知らない注記を含む）・「※2名様より受付」の列は配りません。告知の期間がまだ終わっていない店は、始まる日が先でも配りません（アプリは何日先の入店日でも選べるため）。期間が終わった店も、終わった後に確かめた記録（`source/seen.json` の最終確認日時も見る）になるまで配りません。
- `scripts/update_joyjoy_prices.py` がJOYJOY各店舗の公式料金表を毎日取得し、時間帯・利用単位と「～」付き最低価格を保存します。金額は確定料金として扱わず、公式ページの注記も残します。
- `scripts/update_joysound_prices.py` が JOYSOUND 公式の各店舗ページから税込料金を取得します。比較用の30分料金・フリータイムに加え、条件付きプランやパックを含む昼・夜の料金表全行も `source_rates` に保存します。「JOY学」など条件付きの価格は比較料金には含めず、元の料金表データとして配信します。
- `scripts/publish.py` が xz で圧縮して `dist/` に置きます。店の数が 1 割以上減ったファイルは前回のものを残します。
- `scripts/web/bigecho.js` はアプリ本体と同じものです。変更するときは両方を直します。

コート・ダジュールの店舗ページは `pricelist.js` から `/public/{shop_code}_price.json` を読み込んで料金表を表示します。`scripts/update_cotedazur_prices.py` はこの公式JSONを毎日取得し、ETag による変更確認と金額検査を行います。`scripts/web/cotedazur.js` は30分料金を通常利用の `regular` と1人利用の `solo` に分けます。全フリータイム・コース料金も元の `price_plan` として残します。アプリは1人で利用するとき `solo` を選べます。公開データは `cotedazur.json.xz` です。

2026-11-05 時点では 78 店中 77 店に料金JSONがあり、高砂店（10457）は公式スクリプトが画像を代替表示します。画像から料金を推測しないため、この1店は料金データから除外し、店舗一覧と公式リンクには残します。JSONが後から公開されれば自動で取り込みます。

## 安全な更新とデータの異常検査

`refresh.yml` と `ocr.yml` は共通の `scripts/push_data.sh` を経由し、更新前と圧縮前に `scripts/validate_data.py` で検査します。検査が 1 件でも失敗したら **push しません**。最新の `main` を比較元とし、更新内容が安全なことを確認できなければ `dist/` とデータを前回のまま維持します。

- 各チェーンの ID・店舗名・住所と都道府県・日本国内の座標・公式の店舗 URL を検査
- 店舗数（チェーンごと）と前回との差分、座標・店名・住所が突然別店舗になっていないかを検査
- ジャンカラの料金表：プラン／曜日／料金区分の列数・料金の異常値・大幅な価格変動・セル欠落を検査
- ビッグエコーの HTML 表、まねきねこの PDF 文字座標、カラオケ館等の OCR 出力を検査
- 配布データも前回公開した XZ と比較し、変換結果の異常な金額・大量欠落を検出

既存の未変更レコードは検査の基準に使い、更新・追加されたレコードを厳格に検査します。これにより、従来の不備が更新を妨げることを防ぎながら、新しい不正データは拒否します。

手動検査：`python scripts/validate_data.py --stage sources --baseline HEAD`（ソース更新後）／`python scripts/validate_data.py --stage full --baseline origin/main`（変換後）。実際の移転・料金改定で検出された場合は公式サイトを確認し、必要なら検証ロジックを調整してください。自動的な閾値緩和はしません。

### 知らせ（issue）

- v2 の公開・OCR・配信の鮮度の失敗は、issue「[Data CI] Refresh requires attention」（`refresh.yml`）・「[Data CI] OCR or delivery freshness requires attention」（`ocr.yml`）に書き、実行も失敗（赤）にします。直った回に閉じます。
- v3（`dist/v3`）の知らせ（`partial`＝公開はしたが知らせることがある、`failed`＝公開できず前回の v3 が配られ続ける、`skipped`＝v2 を公開できず v3 に進まなかった）は、別の issue「[Data CI] v3 notice」・「[Data CI] v3 notice (OCR)」に書き、実行は失敗にしません（v3 を読むアプリはまだ配っていないため）。書き足すのは、前回書いた回に比べて結果が変わった・理由の分類が増えた・前回に無い知らせ（v3 の検査・変換・公開が出した `::error::` の文。数・日付だけが違う文は同じ知らせとみなす）が出たとき、または同じ知らせのまま 7 日たったときだけです。知らせが消えただけの回は書き足しません。本文には新しく出た文（最大 10 行）を載せます。`ok` の回に閉じます。issue の読み書き（gh）が一時的に失敗しても `::warning::` を出すだけで、実行は失敗にしません（v2 の公開・配信の確認・v2 の通知の失敗は、今までどおり実行を失敗にします）。
  - 分かっている限界（今は直していません）: 知らせの鍵は文から数字を除いただけなので、内訳の並び（理由の多い順）や例に挙げる店の ID が日によって変わると別の知らせとみなし、書き足しが増えることがあります。印には最後に書いた回の鍵しか残らないので、一度消えた知らせが issue が開いたままの間にまた出ても、次の 7 日の書き足しまで書きません（実行のログの `::error::` には毎回出ます）。
  - 金額の無い店への崩れの見張り（`dist/v3/price_watch.json`。SPEC 2.4）: 壊れ（`unreadable` など）が主な理由と決めた回のあとは、最後に正常だった公開より増えた壊れの理由の店が、その回の半分を下回るまで `::error::` を出し続けます（特別期間の崩れが終わった後も）。日数では解けません。正しい変化なら、直すか状態のファイルの `collapse` を人が消します。壊れた店は店ごとではなく数の差で数えるので、ふだんから読めない店が同じころに特別期間の理由へ移ると、新しく壊れた店がその分だけ隠れ、逆に別の店が読めない理由へ移ると、直っても解けないことがあります（分かっている限界。今は直していません。特別期間の間は、実行のログの v3 の内訳で `unreadable`・`conversion_error` の数を見てください）。高水位（`peak`）は同じ数の回に日付を進めないので、同じ数が 14 日を超えて続いた後に何回かに分けて減ると、知らせが遅れることがあります。
- 隔離して 7 日を超えた店（下の「隔離した店」）は、別の issue「[Data CI] 隔離した店」（`refresh.yml`）に書きます。7 日を超えた店の組が変わったときだけ書き足し、7 日を超えた店が無くなった回に閉じます。実行は失敗にしません。

### 外部の部品

- pip の部品は `requirements.txt`・`requirements-ocr.txt`・`requirements-tesseract.txt` から入れ、版を `==` で固定しています（`requirements-banban.txt` はまだ範囲の指定）。上げるときは試験（`data-safety.yml`）を通してから変えます。
- `ocr.yml` の llama.cpp は、展開の前に `ocr/llama.sha256` で照合します。`LLAMA_TAG` を変えるときは、GitHub のリリースの API（`gh api repos/ggml-org/llama.cpp/releases/tags/<版>` の assets の digest）にある `llama-<版>-bin-ubuntu-x64.tar.gz` の sha256 と、ファイル名の版を `ocr/llama.sha256` に書きます。片方だけ変えると照合で止まります。

### 隔離した店（source/quarantine.json）

店ごとの異常（ビッグエコーの表の大量欠落、ジャンカラの通常料金の欠損など）で外した店は、最後に検査を通った記録を `source/quarantine.json` の `sources.<元データの名前>.<店の ID>` に残し（隔離）、隔離した日時を `since.<名前>.<ID>` に残します（2026-12-04 より前からの隔離は、最後に検査を通った記録の日時）。隔離した店も、ほかの店と同じく 3 日に 1 回取り直し（ジャンカラは番号の読み直しの周期）、そのたびに残した記録と比べます。壊れた取得を正しい変化として受け入れないため、公式の表が本当に変わった店も自動では戻りません。ただしジャンカラは、隔離した記録と同じ期間タブで比べられない取得（期間の境をまたいだ・期間の初日に取った・隔離した記録に期間タブが無い）は、金額の上限の検査だけで隔離から戻ります（分かっている限界。SPEC 5.8）。

7 日を超えた店があるとき、refresh.yml は issue「[Data CI] 隔離した店」に書きます（超えた店の組が変わったときだけ。0 になったら閉じます。v2 の公開の失敗の issue とは別です）。

- 検査（`validate_data.py`）は毎回、隔離の数・いちばん古い隔離の起点・7 日を超えた店の数を 1 行で出します。知らせ（`::error::`）にはしません。
- `monitor_freshness.py` は、隔離して 7 日を超えた店があると `::warning::` を出し（実行は失敗にしません）、`GITHUB_OUTPUT` に `quarantine_count`（隔離の数）・`quarantine_overdue`（7 日を超えた店の数）・`quarantine_oldest`（いちばん古い起点の日）・`quarantine_key`（7 日を超えた店の組を表す 12 文字）・`quarantine_note`（1 行の説明）を出します。ワークフローはこれを v2 の失敗とは別の issue「[Data CI] 隔離した店」に、組が変わったときだけ書き、7 日を超えた店が無くなったら閉じます。
- 「7 日を超えた」は、週の初め（月曜 0 時、日本時間）の時点で数えます。店ごとに隔離した日がずれていても、組が増えるのは週に 1 回までです（知らせは最大 7 日遅れます）。
- 店の一覧（`chains.json`）から消えた店は、記録を `unlisted.<名前>.<ID>` に移し、隔離の数・7 日を超えた店に数えません（閉店した店で知らせが続かないように）。記録は消さないので、一時的に一覧から抜けた店が戻ったときも、その記録と比べてから配ります（戻ると `sources` に戻ります）。ジャンカラは一覧の ID ではないので分けません。閉店した店の記録は残り続けます（数は少なく、要らなければ手で消せます）。

公式の表を確かめて正しい変更なら、`source/quarantine.json` から `sources.<名前>.<ID>`（一覧から消えた店は `unlisted.<名前>.<ID>`）と `since.<名前>.<ID>` を消してコミットします。その店は次の取り直し（3 日以内。ジャンカラは日曜の全番号の読み直し）で、比べる記録の無い店として受け入れられ、次の週の初めの数えから外れます。

### 店の一覧の受け入れ

店の一覧（`chains.json`）は 6 日に 1 回取り直します。取り直した一覧が検査で前回に戻されても、取り直しの時刻（`source/seen.json` の `lists.chains`）は進めたままにし（公式サイトへの取得を増やさない）、検査を通った日時を `lists.chains_accepted` に残します。前回に戻したときは `::error::` を出し、`chains_accepted` が 10 日より古くなると `monitor_freshness.py` が失敗にして知らせます。

1 つのチェーンで 3 店以上かつ 7% 以上の閉店のように、正しい変化でも検査が一覧全体を戻し続けるときは、手で受け入れます。

1. 公式サイトで、その閉店（減った店）が本当か確かめます。
2. 手元で `python scripts/update.py chains` を流し、`git diff chains.json` で減った店が確かめた店だけであることを見てから、`chains.json` をコミットして push します。
3. refresh を手で動かします（手で動かす回は必ず一覧を取り直します）。前の手順のコミットと比べるので検査を通り、`chains_accepted` が進みます。

## BanBanの画像料金をGitHub Actionsで更新

通常料金（平日・土日祝）とヒトカラ料金（平日・土日祝）の4枚をOCRします。画像なしで料金を推定したり、自動更新することはありません。

### 方法A：画像をコミットして自動更新

source/banban_images/bb-00075/ 以下に次の4枚のPNG画像を置いてmainにコミットすると、BanBan image OCR / price publishing が動きます。

- weekday.png：通常・平日
- weekend.png：通常・土日祝
- solo_weekday.png：ヒトカラ・平日
- solo_weekend.png：ヒトカラ・土日祝

### 方法B：GitHub Actionsで手動実行

1. Actions → BanBan image OCR / price publishing → Run workflow を開く。
2. shop_id は bb-00075 を指定。
3. weekday / weekend / solo_weekday / solo_weekend に画像パスか公開HTTPS画像URLを指定する。GitHubや公式サイト系のホストのみ許可。
4. 実行後、Python・Tesseractで画像を解析し、データ検証に通った場合のみ料金JSONとXZ配信を更新する。結果JSONはActionsのArtifactsにも出力する。

各画像入力を省略すると方法Aの配置先を使います。どれか1枚欠けていれば失敗して既存データを維持します。料金が同じ場合は確認日時だけの変更をコミットしません。

**重要：** このチャットにアップロードされた4枚の画像はGitHubには自動転送されません。Actionsで実行するにはリポジトリに画像をコミットするか、公開画像のURLを指定してください。

### ローカルでの実行

    python -m pip install -r requirements-banban.txt
    # Ubuntuなどでは先に tesseract-ocr をインストール
    python scripts/run_banban_ocr.py --shop-id bb-00075

画像形式・セル配置・金額範囲の異常があれば途中で止まり、料金を更新しません。

## ラウンドワン（ROUND1）B-30 型料金画像の自動OCR

`.github/workflows/round1-b30.yml` は毎日 **07:50 JST** と手動実行で、4曜日の料金画像を確認します。

1. `chains.json` に存在するラウンドワン店舗ID `r1-...` の店舗IDと、公式サイトの4画像URLを `ocr/round1_b30_targets.json` の `shops` に登録します。
2. `verified` には `ocr/round1_b30_reviewed/r1-XXXX.json` のような目視確認済み料金JSONのパスを指定します。最初は `null` でも構いません。
3. Actions の **Read ROUND1 B-30 price images** を実行します。未確認または変更された画像は **round1-b30-review** 成果物内の `to_review.json` と元画像で全セルを確認し、必要なら修正して指定の `verified` パスへコミットします。
4. 再実行後、画像のSHA256と確認済みJSONが一致すれば `source/round1_b30.json` を更新し、従来の安全検査を通して `dist/round1.json.xz` に反映します。画像が更新されたときは自動承認せず、前回の料金を維持します。

設定例（画像URLは必ず公式の実在する4画像への直リンクに置き換えてください。以下は架空の例です）：

```json
{
  "schema_version": 1,
  "shops": {
    "r1-1234": {
      "images": {
        "weekday": "https://www.round1.co.jp/REPLACE_WITH_ACTUAL_weekday-image.png",
        "friday": "https://www.round1.co.jp/REPLACE_WITH_ACTUAL_friday-image.png",
        "saturday": "https://www.round1.co.jp/REPLACE_WITH_ACTUAL_saturday-image.png",
        "sunday": "https://www.round1.co.jp/REPLACE_WITH_ACTUAL_sunday-image.png"
      },
      "verified": "ocr/round1_b30_reviewed/r1-1234.json"
    }
  }
}
```

**注意:** ラウンドワンの通常料金は初回30分・延長15分単位です。アプリ側の計算ロジックも対応が必要です。画像内のフリータイム欄から分かるのは「その金額が適用される入室時間帯」であり、必ずしも退室期限ではありません。終了時刻・最終受付が確認できない間は誤った見積もりを防ぐため、配布JSONに**30分料金だけ**を反映します。フリータイム料金はOCRの確認用成果物で保持します。また、三連休中日の独立した料金判定はアプリ側で未対応です。
