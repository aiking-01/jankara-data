// ビッグエコーの日付つきの 30 分表を使う前に、店ページの文が「表の金額を変えると言っていないか」を見る（bigecho.mjs が呼ぶ。通信しない）。
//
// 決まり: 危ない言い方を並べて止めるのではなく、読んでよい文のほうを決める。料金に触れる文は、次のどれかだけを通す。
//   1. 季節の料金の告知（SEASON。「(期間)は年末年始特別料金となります」）。日付のある告知は、表の列の日を分けないときだけ（呼ぶ側が見る）
//   2. 完全一致の決まった文（READABLE）
//   3. 日付も時期の語も無く、料金の差（CHANGE）も言わない文（「会員料金です」「税込価格です」）
//   4. 日付も時期の語も無く、差を言うすべての節の主語が 1 名様・子ども・飲み物・コース・特別な部屋に限られる文（SUBJECT）
//   5. フリータイム・パック・コースの金額だけを言う文（PLAN）。室料・割増・中止などを一緒に言わないとき
// 残りは「知らない文」。呼ぶ側は、日付があればその日を、無ければ店ごと使わない。
// 店の id は見ない。

const MARK = /[※★☆♪♬◆◇■□●○〇◎♦。！!？?\n]/;
// 日付で言い換えられる日（「大晦日・元旦は別料金」）。すでに日付の後の括弧にあるもの（「12/31(大晦日)」）は消す
const NAMED = [[/大晦日|大みそか/g, ' 12/31 '], [/元日|元旦/g, ' 1/1 '], [/クリスマス(?:・|\s)?(?:イブ|イヴ)/g, ' 12/24 '], [/クリスマス|X'?mas/gi, ' 12/24~12/25 ']];
// 日付の後の曜日の書き方をそろえる（「1/19 (火)」「1月19日（火曜日）」「1/1(金・元日)」「1/19火」→「1/19(火)」）。並びの途中の「翌20日」「19日(火)終日、20日」も続きとして読む
const WEEKDAY_WORDS = /^(?:([月火水木金土日祝])(?:曜日?)?|(祝日)|元日|元旦|大晦日|大みそか|祝前日?|振替休日|成人の日|クリスマス(?:イブ|イヴ)?|(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?)$/i;
const WEEK_EN = { sun: '日', mon: '月', tue: '火', wed: '水', thu: '木', fri: '金', sat: '土' };
export function evenDays(raw) {
  return String(raw ?? '')
    .replace(/(?<=(?:(?<![\d:：])\d{1,2}|\d{1,2}[/月]\d{1,2})日?)\s*[(（]\s*([^()（）]{1,12}?)\s*[)）]/g, (all, inner) => {
      const words = inner.split(/[・、,/\s]+/).filter(Boolean).map((word) => WEEKDAY_WORDS.exec(word));
      const marks = words.map((found) => found?.[1] ?? (found?.[2] ? '祝' : WEEK_EN[found?.[3]?.toLowerCase()] ?? '')).filter(Boolean);
      // 「12/14~12/20(金曜・土曜・日曜)」は、期間のうちの曜日の限定。日付の曜日ではない
      return words.includes(null) || !marks.length || marks.filter((mark) => mark !== '祝').length > 1 ? all : `(${marks.join('・')})`;
    })
    .replace(/(?<=\d{1,2}[/月]\d{1,2}日?|\d日)\s?([月火水木金土日])曜日?(?![~〜・月火水木金土日])/g, '($1)')
    .replace(/(?<=\d日?(?:\([月火水木金土日祝・]{1,5}\))?[、,・]\s?\d{1,2})([月火水木金土日])曜日?(?![~〜・月火水木金土日])/g, '($1)')
    .replace(/(?<=\d\/\d{1,2}|\d日)([月火水木金土])(?=[、,・\s~〜は]|$)(?![・、,~〜][月火水木金土日祝])/g, '($1)')
    .replace(/(?<=\d日?(?:\([月火水木金土日祝・]{1,5}\))?[、,・]\s?\d{1,2})([火水木金土])(?=[、,・\s~〜は]|$)(?![・、,~〜][月火水木金土日祝])/g, '($1)')
    .replace(/(?<=\d日?(?:\([月火水木金土日祝・]{1,5}\))?\s?(?:[、,・と&/／や|｜]|及び|および|並びに|ならびに)\s?)翌(?=\d{1,2}(?:日|\())/g, '')
    .replace(/(?<=\d日?(?:\([月火水木金土日祝・]{1,5}\))?)\s?(?:終日|全日)(?=\s?[、,・]\s?\d{1,2}[日/月(])/g, '');
}
// 日付を抜いた文に、読み切れなかった日（「\u0000、20日」「\u0000・20休業」「\u0000と翌日」）が残っているか
const LEFT_DAY = new RegExp([
  // 月の付いた日（「1/20(水)」「1月20日」）は除く。時刻の後の「/20(水)」「同月20日」は日。「2日間」「は1日休業」「3日連続」は日付ではない
  String.raw`(?<!(?<![\d:])\d{1,2}(?:\/|月\s?)|\d:|\d|\.)\d{1,2}(?:日(?!\s?(?:間|前|目|以内|分|中|限定|連続|続けて|とも|\d))|\([月火水木金土日祝・]{1,5}\))(?<!(?:は、?\s?|丸)1日(?=\s?(?:休|貸し?切|中)))`,
  String.raw`\u0000[^\d。]{1,8}\d{1,2}(?=\s|$|[・、,と&(]|[月火水木金土日]曜|休|閉|臨|店休|定休|貸|短|特別|は|の|を|も|に)`,
  // 日付から離れていても、別の日の話。「翌日より通常営業」は除く
  String.raw`(?:翌々?日|次の日|翌営業日)(?!の?(?:早?朝|午前|AM|\d))|明日|翌朝(?!の?\d|まで|迄)|翌々?週|(?:翌|次の)[月火水木金土日]曜|同月|(?<!祝)前日(?!まで|迄|の?予約|の?\d{1,2}時まで)`,
  String.raw`\u0000[・、,と&]\s?(?:翌|次の)?[月火水木金土日]曜日?[^。]{0,8}(?:休|貸し?切|閉店|短縮)`,
].join('|'));
// 「翌日は通常営業」「20日(水)、21日(木)は通常営業いたします」「翌日より営業いたします」で話が終われば、その日の時間を変えない。「通常営業時間を短縮」「通常営業いたしません」「通常営業(18時開店)」は残す
const USUAL_DAY = new RegExp(String.raw`(?:翌々?日|次の日|翌営業日|(?<![\d/月:])\d{1,2}(?:日(?:\([月火水木金土日祝・]{1,5}\))?|\([月火水木金土日祝・]{1,5}\)))(?:[・、]\s?(?:翌々?日|次の日|翌営業日|(?<![\d/月:])\d{1,2}(?:日(?:\([月火水木金土日祝・]{1,5}\))?|\([月火水木金土日祝・]{1,5}\))))*\s?(?:は|も|から|より|以降)+、?(?:(?:通常|平常)(?:(?:通り|どおり|の)?\s?営業|通り|どおり)|(?<=(?:から|より|以降)は?、?)営業(?:を?再開)?)(?:(?:いた|致)?します|です|(?:と|に)(?:なります|戻ります|させていただきます|させて頂きます))?(?=[、。)!！」\s]|$)(?![^。]*(?:\d時|\d:\d|閉店|開店|短縮))`, 'g');
export const leavesDay = (rest) => LEFT_DAY.test(rest.replace(USUAL_DAY, ''));
// 月の無い日だけの行（「20日」「・20日(水)」）
export const DAY_ROW = /^[\s・、,*~〜]*翌?\d{1,2}(?:日(?:\([月火水木金土日祝・]{1,5}\))?|\([月火水木金土日祝・]{1,5}\))[、,・は]?$/;
const ENDS_IN_DAY = /(?:\d{1,2}[/月]\d{1,2}日?|\d日|[、・]\d{1,2})(?:\([月火水木金土日祝・]{1,5}\))?[、,・]?$/;

export function namedDays(raw) {
  let text = evenDays(String(raw ?? '').normalize('NFKC')).replace(/((?:\d日?|\([月火水木金土日祝・]{1,5}\)))\s?\((?:大晦日|大みそか|元日|元旦|クリスマス(?:イブ|イヴ)?)\)/g, '$1');
  for (const [pattern, date] of NAMED) text = text.replace(pattern, date);
  return text.replace(/(\d{1,2}(?:\/\d{1,2}|月\d{1,2}日)(?:\([^)]*\))?):(?=\d{1,2}:\d{2})/g, '$1 '); // 「12/31:10:00~20:00」の日付と時刻を切る
}

// 料金に触れる語（どれも無い文は、休みの日のほかは金額を変えない）
const PRICE = /料金|価格|室料|部屋代|代金|金額|値|円(?!滑)|¥|割|割増|増(?!台|設|量|大)|加算|加え|(?<![a-z])UP(?![a-z])|アップ|倍|プラス|\+\d+(?![\d/月])|引き|改定|改訂|変更|変わ|異な|違い(?!な)|違います|別途|別に|無料|半額|OFF|オフ|30分|特別|上記|下記|表示|表記|記載|掲載|現在の|問い?合わ?せ/i;
// 時期の語
const TIME = /年末|年の瀬|年始|年内|年明|年越|新年|正月|三が日|三ケ日|三ヶ日|三箇日|カウントダウン|連休|祝|週末|週始|土日|平日|曜|期間|本日|当日(?!の?(?:入会|アプリ|でも))|冬|繁忙|ピーク|最終日|(?:^|[^\d])[月火水木金土日](?:[~・/、][月火水木金土日])+|(?<!\d)(?:\d{2}日(?!前|間)|\d日(?!前|間|に|いつ))|(?<![\d.])\d{1,2}\.\d{1,2}(?![\d.円])|[一二三四五六七八九十]+[月日](?![~・木金土日])/;
// 料金の差・額を言う語
const CHANGE = /異な|違い(?!な)|違います|変更|変わ(?!らぬ|らず)|改定|改訂|加算|加え|増(?!台|量|設|大)|割増|(?<![a-z])UP(?![a-z])|アップ|プラス|\+\d+(?![\d/月])|倍|別料金|別途|追加料金|値上|上乗せ|頂戴|(?:30分|室料|料金|価格)[^、]{0,8}\d+円|\d円(?:引|増)/i;
// 室料そのものの話
const ROOM = /30分|室料|部屋代|料金|価格|割増|増し|加算|(?<![a-z])UP(?![a-z])|アップ|倍|プラス|\+/i;
const PLAN = /フリー|FT|パック|コース|プラン|パスポート|飲み放題|食べ放題|歌い放題|食事|ランチ|ポテト|ダーツ/;
// コースの説明（「3時間室料無料+お食事付き 2500円」）に混ざれば、室料の差かもしれない言い方
const ROOM_SHIFT = /30分|割増|増し|加算|(?<![a-z])UP(?![a-z])|アップ|倍|プラス|異な|変更|改定|改訂|頂戴|(?:室料|料金)[^、]{0,4}\d+円/i;
const PLAN_OFF = /中止|休止|未実施|終了|なし|無し|ありません|ございません|できません|出来ません|頂けません|いただけません|不可|以外|除/;

const S = String.raw;
const TO_SHOP = S`(?:お手数(?:です|をおかけいたします)が、)?(?:直接)?店舗(?:へ|に|まで|の方まで)(?:直接)?(?:お?問い?合わ?せ(?:(?:を)?お願い(?:いた|致)?します|くださ(?:い(?:ませ)?|いますようお願い(?:申し上げます|いたします))|下さい(?:ませ)?|頂けますでしょうか)|ご確認(?:ください(?:ませ)?|お願い(?:いた|致)します))`;
const KEIGO = S`(?:いただ|頂)(?:きます|いております)`;
// 季節の料金の名前と述べ方。「異なります」「改定」「場合がございます」「+100円」は入れない
const SEASON_NAME = S`(?:一部)?(?:年末年始|年末|冬[季期])?(?:の)?(?:特別)?(?:の)?(?:期間)?(?:の)?(?:年末年始料金の)?(?:特別)?料金(?:期間)?(?:・営業時間|・システム|内容)?`;
const SEASON_SAY = S`(?:(?:と|に)(?:なります|なっております|させて${KEIGO})|(?:で|にて)の?(?:ご案内|運営|営業)(?:します|と(?:なります|させて${KEIGO})|を?(?:いたします|させて${KEIGO}))?|のご案内|のお知らせ|(?:の|を)?実施(?:を?しております|(?:いた|致)します|ございます|中(?:です)?)?|を適用させて${KEIGO}|として営業いたします|でございます|(?:が|を)?変更(?:となります|(?:いた|致)?します|しております|して営業いたします|させて${KEIGO}))?`;
const SPAN = S`(?:さらに|また|なお)?、?(?:金曜日?の夜・土日・|土曜日及び|新年)?\u0000[~〜]?(?:まで|迄|から|より)?(?:の)?(?:上記の?)?(?:期間|間)?中?(?:につきまして(?:は)?|は)?、?`;
const SEASON_DATED = new RegExp(S`^(?:年末年始料金(?:期間)?のご案内[~\-]*)?${SPAN}${SEASON_NAME}${SEASON_SAY}$`);
// 「【特別料金】12/19、12/25~1/3」のように、料金の名前と日付だけを並べた文
const SEASON_NAMED = /^(?:(?:年末年始|年末|特別)料金(?:期間)?\u0000(?:\(\u0000を除く\))?、?)+$/;
// 「5/7(木)より、料金の改定をいたしました」（済んだ改定）・「年末年始特別営業期間となります」
const SEASON_OTHER = /^(?:誠に勝手ながら)?\u0000より、?料金の改定をいたしました$|^\u0000は年末年始特別営業期間となります$/;
const SEASON_UNDATED = new RegExp(S`^(?:(?:上記|下記|ただいま)?の?期間中?(?:は|につきまして(?:は)?)、?)?[昼夜]?${SEASON_NAME}\d?${SEASON_SAY}$`);

const SOLO = S`(?:お?ひとり|お?一人|お?1人)様?(?!あたり|当たり|につき|様?(?:あたり|当たり|につき|30分|\d))`;
const CLASSES = S`(?:(?:学割|学生|シニア|一般|非会員|フリータイム)(?:様|の方)?(?:料金)?[・、,/の]?)*`;
// 時期・日付・差の語があるが、2 名以上の 30 分の金額を変えないと文で決まるもの（完全一致。空白と括弧「【】「」」を除いた形。\u0000 は日付）
const READABLE = [
  // 店舗への問い合わせ（時期の無い「料金の詳細」と、パック・1 名様の料金）
  new RegExp(S`^(?:なお、|また)?(?:週末(?:および|の)|期間中の|年末料金期間中の)*(?:年末年始期間の|特別料金期間中の)?(?:週末)?(?:[\d,]+時間パック|・|フリータイム)+の?(?:実施状況(?:、?および|・)?)?(?:料金)?は${TO_SHOP}$`),
  new RegExp(S`^(?:週末は)?お(?:ひとり|一人)様料金を?は?別途ご用意しておりますので${TO_SHOP}$`),
  new RegExp(S`^(?:別途)?(?:学割・シニア・)?一般料金は${TO_SHOP}$`),
  /^(?:\u0000)?記載の料金以外(?:は|につきましては、)店舗までお問い合わせください$/,
  /^上記(?:期間)?以外(?:の料金)?(?:については|は)、?店舗(?:へ|まで)お問い合わせください$/,
  /^以前の料金(?:や通常料金)?を知りたい方は店舗へご確認お願い致します$/,
  // 日付つきの表がある店の、告知の見出しと、表に書いた料金の説明
  /^年末年始期間中の料金変更について$/, /^\u0000より年末年始期間中、一部の料金を改定させていただきます$/, /^年末年始期間中、一部の料金を改定させていただきます$/,
  /^会員様料金でドリンクバーは30分毎に\+\d+円でご利用頂けます$/, /^お得な、おはカラ\d時間パックは、期間中でも毎日実施しております$/,
  // 次の期間の掲載の予告
  /^\u0000以降の(?:通常週末)?料金(?:については、ホームページにて順次|は\u0000に)掲載(?:いたします|させていただきます)$/,
  /^料金はホームページにて随時更新(?:いた|致)します$/,
  // 時期の無い断り書き
  /^(?:表記料金表および|表示料金及び)?料金は(?:予告|告知)?(?:無く|なく)?変更(?:に|と)?(?:なる|する)場合が(?:ございます|あります|御座います)$/,
  /^(?:下記の期間は)?通常時と料金が異なります$/,
  /^その他サービスに関しましては料金表欄にてご確認ください$/,
  // 告知の見出し・つなぎ
  /^(?:年末年始|年末|特別)料金(?:期間)?のお知らせ$/, /^年末年始料金期間のご案内~*昼\u0000夜\u0000上記期間中につきまして年末年始料金となります$/,
  /^特別料金の価格となります$/,
  // 曜日の扱い（wideNotices・columnsOnDay が見る）
  /^\u0000の期間中は週末料金でのご案内となります$/, /^期間中、平日18:00以降は週末料金でのご案内となります$/,
  // 区分・飲み物の説明
  new RegExp(S`^[月火水木金土日](?:~|・)[月火水木金土日](?:・祝日|・祝前日)の学割料金はドリンクバー付き料金(?:です|となります)$`),
  /^土\/日\/祝日は2名様以上利用とおひとり様利用料金が別となります$/,
  /^上記一般と記載の料金(?:になります)?$/,
  /^(?:会員・一般様|大人会員・大人一般様)は室料\+\d+円(?:となります|で時間無制限ドリンクバー飲み放題となります)$/,
  /^ドリンクバーは室料\+\d+円でご利用いただけます$/, /^会員様よりお得な料金となっております$/,
  new RegExp(S`^${CLASSES}お?(?:ひとり|一人|1人)様(?:での|の)?ご?利用(?:時|の場合)?(?:の|は)?、?料金[はが]異な(?:ります|ることがあります)(?:。?|ので(?:詳細は)?${TO_SHOP})$`),
  new RegExp(S`^${CLASSES}お?(?:ひとり|一人|1人)様(?:での|の)?ご?利用(?:時|の場合)?(?:の|は)?、?料金が異なりますので(?:詳細は)?${TO_SHOP}$`),
  /^学生パスポート利用時平日:学生会員\d+円週末学生会員:\d+円$/,
  // 部屋の種類・飲み物・子どもの追加料金
  /^(?:シングル|デュアル)?プロジェクターのご?利用は、お一人様30分\+\d+円(?:、3時間パック・フリータイムご利用時は\+\d+円)?となります$/,
  /^室料\+ソフトドリンクバー込みの料金です$/, /^ルーム料金\+1ドリンクの代金$/, /^30分室料\+別途ドリンク注文が必要なプランです$/, /^期間によって受付可能な時間帯が異なります$/,
  /^[月火水木金土日祝前曜~・]*\d時間パック上記料金で\d時間ご利用いただけます$/, /^会員学生\/シニアの一人カラオケ料金は、平日\d+円週末\d+円$/, /^1ドリンクオーダー制とは、室料とは別料金でお一人様一品以上のドリンクのご注文をいただく制度です$/,
  /^(?:ムチャチャくらぶ\(キッズルーム\)利用は)?\d歳(?:~|から)室料の半額を頂戴しております$/, /^1人あたり\+\d+円でご利用いただけます$/,
  // 見出し
  /^お一人様30分料金\((?:年末年始)?特別料金\)$/, /^期間限定おはカラパック\d時間\+ドリンクバー$/,
  // 予約・営業の案内
  /^上記期間はWEB事前予約がお得です$/, /^上記期間は閉店時間がございません$/,
  // 商品・子ども・系列・店名・営業時間の決まった文
  /^\u0000(?:~\d{1,2})?:\d{3}円\(税込\)$/, /^年末年始期間の\u0000は全日\d+円での実施となります$/, /^このたび、当店は\u0000より、店名を.+へ変更することとなりました$/, /^毎週水曜日は700円→600円、1200円→1000円に割引です$/, /^週末は\+1,000円$/, /^平日:室料\d+%週末:室料\d+%$/,
  /^ドリンクバー付き\d時間1人\d+円のモーニングパックや1人\d+円~の学割\d時間パックなどお得なプラン実施中$/,
  /^学生特別料金は全員アプリ会員の登録が必須です$/, /^特別料金の為クーポンの利用はできません$/, /^特別料金実施期間は最大6時間までとなります$/,
  /^お盆・特別期間は(?:特別料金になります|50円UPとさせていただきます)$/, // 幅のある時期は collectCautions が不明にする
];

const compact = (text) => String(text ?? '').normalize('NFKC').replace(/[\s【】「」『』<>〈〉]/g, '').replace(/〜/g, '~').replace(/^[・\-*~:)]+(?!\u0000)|^[・\-*:)]+|[・\-*:]+$|(?<!\u0000)~+$/g, '');
const unwrap = (z) => (/^\([^()]*(?:\([^()]*\)[^()]*)*\)$/.test(z) ? z.slice(1, -1) : z);
// 節に分ける。「お一人様でのご利用の場合、」「ひとりカラオケにつきましては、」のような主題は次の節と 1 つに読む
const clausesOf = (z) => z.split(/[、;]|(?<!\d),|(?<=です|ます|ません)が/).filter(Boolean)
  .reduce((out, clause) => (/(?:は|場合|際|料金」?として)$/.test(out.at(-1) ?? '') ? [...out.slice(0, -1), out.at(-1) + clause] : [...out, clause]), []);
const SUBJECT = new RegExp(S`^(?:別途|上記の?|表記の|→)*(?:${CLASSES}(?:「?${SOLO})|小学生|未就学|就学児|お子様|親御様|保護者|キッズ|3名以上のお子様|(?:別途)?(?:1|ワン)ドリンク|ドリンク|ソフトドリンク|アルコール|飲み放題|\+\d+円(?:\(税込\))?でドリンク|持ち?込み|ポテト|LINE|アプリ|クーポン|割引|他の割引|パーティー|コース|${PLAN.source}|(?:シングル|デュアル)?プロジェクター|プロジェクタールーム|ラグジュアリー|コラボルーム|推し色|ファンタジー|駐車|ビリヤード|店名|グループの半数以上から、?飲み放題)`);

// 日付を除いた文 z（日付は \u0000）の種類
//   'none': 料金に触れない／'season': 季節の料金の告知／'ok': 読んでよい文／'unknown': 知らない文
export const readExactly = (z) => READABLE.some((pattern) => pattern.test(z)) || SEASON_UNDATED.test(z);
export function sentenceKind(rest) {
  const z = unwrap(compact(rest));
  const dated = z.includes('\u0000');
  if (!PRICE.test(z)) return 'none';
  if (dated ? SEASON_DATED.test(z) || SEASON_NAMED.test(z) || SEASON_OTHER.test(z) : SEASON_UNDATED.test(z)) return 'season';
  if (READABLE.some((pattern) => pattern.test(z))) return 'ok';
  const clauses = clausesOf(z).filter((clause) => PRICE.test(clause));
  if (clauses.every((clause) => PLAN.test(clause) && !ROOM.test(clause)) && !PLAN_OFF.test(z)) return 'ok';
  if (dated || TIME.test(z)) return 'unknown';
  if (!CHANGE.test(z)) return 'ok';
  if (PLAN.test(z) && !ROOM_SHIFT.test(z)) return 'ok';
  return clauses.filter((clause) => CHANGE.test(clause)).every((clause) => SUBJECT.test(clause)) ? 'ok' : 'unknown';
}
export const mentionsPrice = (text) => PRICE.test(compact(text));
export const saysChange = (text) => CHANGE.test(compact(text));

// 文に分ける。途中で折り返した文と、日付だけの行（前後の料金の行と 1 つの文）をつなぐ。続いた日付だけの行は、全部で 1 つの日付の行として扱う。
// 前の行・次の行の話にも、催しやプランの日の一覧にもつながらない日付だけの行は、日付だけの文のまま返す（呼ぶ側がその日を使わない）
// isDateOnly: 日付だけ（「の期間は」までを含む）の文か
const HAS_DATE = /\d{1,2}(?:\/\d{1,2}|月\d{1,2})/;
const HEAD_ONLY = /の(?:お知らせ|ご案内)$/; // 見出しは、前の行の日付の話とは限らない
const WRAPPED = /[、,]$|フリータイムや$|料金は$/;
// 「期間：」「【対象日】」の後に日付だけが続く行（日付は「12/1」「12月1日」の形で始まる）。見出しを外せば日付だけの行
export const DATES_HEAD = /^[\s・*【「『[(（<〈■●◆〇○]*(?:(?:対象|実施|開催|該当|適用)(?:日時|日程|日|期間)?|日程|日時|期間|期日)(?:[\s】」』\])）>〉:：/は]+)(?=(?:20\d{2}\s?[年/]\s?)?\d{1,2}\s?[月/]\s?\d)/;
const DATE_LABEL = /^(?:対象|実施|開催|該当)日(?:時|程)?$|^(?:日程|日時|期間|期日)$/; // 日付の行の見出し
const ENDS_IN_DATE = /(?:\d日?|\([月火水木金土日祝・]{1,5}\)|まで|迄|から|より)[)】」]*$/;
// 日の一覧の前後にあれば、その日の 30 分の料金も開いている時間も変えない話（催し・プラン・24 時間営業の日）
// 「リニューアル工事に伴う営業時間変更のお知らせ」は、催しの語があっても店の時間の話
const SHORTER = (z) => (CLOSED_DAY.test(z) || /短縮|時短|(?:営業|閉店|開店|営業開始)時間の?変更|営業(?:の|を)?(?:一時)?(?:休止|停止|中止)|(?:休止|停止)営業/.test(z)) && !/24時間営業/.test(z);
const LISTS_DAYS = (z) => (EVENT.test(z) || PLAN.test(z) || /24時間営業|パーティー/.test(z)) && !CLOSED_DAY.test(z) && !(HEAD_ONLY.test(z) && SHORTER(z));
// 続いた日付だけの行をまとめる（「・1/19(火)」「・1/20(水)」→「・1/19(火)、1/20(水)」）
function joinDates(parts, rows, isDateOnly) {
  const out = { parts: [], rows: [], dates: [] };
  parts.forEach((part, index) => {
    const last = out.dates.at(-1) ? out.parts.at(-1) : null;
    const own = part.replace(/^[\s・、,]+/, '');
    // 月の無い日だけの行は、日付で終わる前の行の続き（「休業日:1月19日」の次の「20日」）
    if (DAY_ROW.test(part) && ENDS_IN_DAY.test(out.parts.at(-1) ?? '')) {
      out.parts.push(`${out.parts.pop().replace(/[、,・]+$/, '')}${/^[~〜]/.test(own) ? '' : '、'}${own.replace(/^翌/, '')}`);
      out.dates[out.dates.length - 1] = isDateOnly(out.parts.at(-1));
      return;
    }
    const joined = last && (/^[~〜]/.test(own) || /[~〜]$/.test(last) ? last + own : `${last.replace(/[\s・、,]+$/, '')}、${own}`);
    if (joined && isDateOnly(joined)) {
      out.parts[out.parts.length - 1] = joined;
      return;
    }
    out.parts.push(part);
    out.rows.push(rows[index]);
    out.dates.push(isDateOnly(part));
  });
  return out;
}
// 見出しつきの日付の行（index）が、どの行の話か。上の 4 行までにある、休み・短縮・貸切・営業時間・室料の行。先に催し・プラン・飲食の行があれば、その話
const SHOP_LINE = (part) => { const z = compact(part); return !LISTS_DAYS(z) && !/[杯個枚本皿]|フード|メニュー|ドリンク|ビール|ポテト|ソフトクリーム/.test(z) && (saysOpening(part) || /料金|価格|室料|30分/.test(z)); };
// 間に催し・プランの行があっても、日付の無い休み・短縮・貸切の行が上にあれば、その話かもしれない（「短縮営業のお知らせ／フリータイムは実施いたしません／【期間】…」）。
// 24 時間営業の一覧と、ほかの日付の行の向こうは見ない
const NO_HOLIDAY = /(?:定休日?|店休日?)[はも:、]*(?:なし|無し|ございません|ありません)/;
function shorterAbove(parts, index, dated) {
  for (let at = index - 1; at >= Math.max(0, index - 5); at -= 1) {
    const z = compact(parts[at]);
    if (dated[at] || HAS_DATE.test(parts[at]) || /24時間営業/.test(z)) return null;
    // 「貸切も承ります」「定休日：なし」は、休みの話ではない
    if (SHORTER(z) && !PLAN.test(z) && !(/貸し?切/.test(z) && /可能|承|でき|コース|パーティー|宴会|予約/.test(z) && !/営業|休|短縮|お知らせ|のため|につき/.test(z)) && !NO_HOLIDAY.test(z)) return parts[at];
  }
  return null;
}
function topicOf(parts, index, dated) {
  for (let at = index - 1; at >= Math.max(0, index - 4); at -= 1) {
    const z = compact(parts[at]);
    if (dated[at] || DATE_LABEL.test(z) || NO_HOLIDAY.test(z)) continue;
    if (SHOP_LINE(parts[at])) return { line: parts[at] };
    if (SHORTER(z) && !PLAN.test(z) && !/貸し?切/.test(z)) return { line: parts[at] }; // 「新機種導入のため短縮営業とさせていただきます」
    if (LISTS_DAYS(z) || /円|無料|半額|OFF|割引/i.test(z)) { const line = shorterAbove(parts, at, dated); return line ? { line } : { other: true }; }
  }
  return {};
}
export function unitsOf(text, { joinLines, isDateOnly }) {
  const pieces = [];
  const lines = []; // 文のある行の番号
  for (const [row, raw] of joinLines(String(text ?? '')).split('\n').flatMap((line, i) => line.split(MARK).map((piece) => [i, piece]))) {
    const part = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!compact(part)) continue;
    if (pieces.length && WRAPPED.test(pieces.at(-1))) pieces[pieces.length - 1] += part;
    else lines[pieces.push(part) - 1] = row;
  }
  const { parts, rows, dates: dated } = joinDates(pieces, lines, isDateOnly);
  const headed = parts.map((part, index) => dated[index] && DATES_HEAD.test(part));
  const dates = dated.map((on, index) => on && !headed[index]);
  // 日付だけの行の隣の料金の行。次の行は日付と 1 つの文として読む（単独では読まない）。前の行（見出し）は単独でも読む
  const near = (other) => other !== undefined && !isDateOnly(other) && !/\d{1,2}[/月]\d{1,2}/.test(other) && PRICE.test(compact(other)) && !HEAD_ONLY.test(compact(other));
  // 次の行は、休み・営業時間・時刻・入れない話でもつなぐ（「【12/31】」の次の行の「20時閉店」）
  const next = (other) => near(other) || (other !== undefined && !isDateOnly(other) && !/\d{1,2}[/月]\d{1,2}/.test(other) && saysOpening(other));
  const headOf = (index) => { // 日付の行の見出し（「【対象日】」は飛ばす）
    let at = index - 1;
    while (at >= 0 && DATE_LABEL.test(compact(parts[at]))) at -= 1;
    return at;
  };
  // 日付の行 index の話が、次の行に続くか。催し・24 時間営業の日などの見出しがある一覧には、休み・短縮・料金の変わる話だけをつなぐ
  const goesOn = (index) => next(parts[index + 1]) && (!LISTS_DAYS(compact(parts[headOf(index)])) || dates[headOf(index)]
    || [CLOSED_DAY, CHANGE, /閉店(?!時間[がは](?:ございません|ありません))|短縮|時短/].some((pattern) => pattern.test(compact(parts[index + 1]))));
  const out = [];
  parts.forEach((part, index) => {
    // 「短縮営業のお知らせ」の下に日付も時刻も無ければ、いつの話か分からない（「臨時休業のお知らせ」と同じ）
    if (!dated[index] && HEAD_ONLY.test(compact(part)) && /短縮|時短|貸し?切り?営業|貸し?切[^、]*お知らせ/.test(compact(part)) && !HAS_DATE.test(part)
      && !parts.slice(index + 1, index + 7).some((other, n) => dated[index + 1 + n] || HAS_DATE.test(other) || HAS_CLOCK.test(compact(other)))) out.push('営業時間を短縮しております');
    if (headed[index]) {
      const after = parts[index + 1];
      const { line: topic, other } = topicOf(parts, index, dated);
      // 次の行の時刻・料金は、催し・プランの期間なら、その話（「【期間】12/4～12/31」の次の「【受付】18:30まで」）。休み・短縮の行だけをつなぐ
      const follows = after !== undefined && !dated[index + 1] && !HAS_DATE.test(after) && SHOP_LINE(after) && !/閉店時間[がは](?:ございません|ありません)/.test(compact(after))
        && !((other || topic) && HEAD_ONLY.test(compact(after))) // 次の見出しは、別の話の始まり
        && (!other || [CLOSED_DAY, /閉店|短縮|時短/].some((pattern) => pattern.test(compact(after))));
      if (topic) out.push(HAS_DATE.test(topic) ? `${topic}、${part}` : `${part} ${topic}`);
      if (follows) out.push(`${part} ${after}`);
      if (!topic && !follows) out.push(part);
      return;
    }
    if (dates[index]) {
      const before = out.length;
      const follows = goesOn(index);
      if (near(parts[index - 1])) out.push(`${part} ${parts[index - 1]}`);
      const at = headOf(index);
      const head = dates[at] ? '' : parts[at] ?? '';
      const about = compact(head);
      const talks = saysOpening(head) && !LISTS_DAYS(about);
      if (HAS_DATE.test(head)) {
        // 日付つきの休み・短縮・料金の行の続きの日（「【臨時休業】1/19(火)」の次の行の「1/20(水)」）。「1/1は休業」の次の「1/2」は、次の行に自分の話があればそちら
        if ((talks || (PRICE.test(about) && !PLAN.test(about))) && (!follows || ENDS_IN_DATE.test(head))) out.push(`${head}、${part}`);
      } else if (talks && !dates[at - 1] && (!LISTS_DAYS(compact(parts[at - 1])) || CLOSED_DAY.test(about) || /短縮|時短|営業時間の?変更/.test(about)) && (!follows || (CLOSED_DAY.test(about) && HEAD_ONLY.test(about)))) out.push(`${part} ${head}`); // 「臨時休業のお知らせ」の下の日付
      if (out.length === before && !follows) { const line = shorterAbove(parts, index, dated); if (line) out.push(`${part} ${line}`); }
      const around = [...parts.slice(Math.max(0, at - 3), at + 1), parts[index + 1] ?? ''].map(compact);
      if (out.length === before && !follows && (!around.some(LISTS_DAYS) || around.some((z) => CLOSED_DAY.test(z)))) out.push(part);
      return;
    }
    const joined = index > 0 && dates[index - 1] && goesOn(index - 1);
    if (joined) out.push(`${parts[index - 1]} ${part}`);
    // 日付のある催しの文と同じ行の、すぐ後ろの、日付の無い休み・時刻・入店制限の文（「12/31はイベント開催!20時閉店」）は、その日の話としても読む。
    // 季節の料金の告知（期間の全体）の後ろの受付の案内などは、店のふだんの案内なのでつながない
    else if (index > 0 && rows[index] === rows[index - 1] && HAS_DATE.test(parts[index - 1]) && !PRICE.test(compact(parts[index - 1])) && !HAS_DATE.test(part) && !PRICE.test(compact(part)) && !PLAN.test(compact(part)) && saysOpening(part)) out.push(`${parts[index - 1]}、${part}`);
    // 時期の語が自分にもある行（「年末は50円引き」）は、前の行の日付の話とは限らないので、単独でも読む
    // 日付の行に自分の見出し（「24時間営業日」）があるなら、次の行はその日の話とは限らない
    if (!joined || TIME.test(compact(part)) || /(?:営業|実施|対象|開催|休業)日$/.test(compact(parts[index - 2] ?? ''))) out.push(part);
  });
  return out;
}
export const DATE_ONLY = /^[()~・]*\u0000(?:まで|迄)?(?:の期間|期間)?中?(?:につきまして)?(?:は|も)?[、:()]*$/;
export const compactRest = compact;

// ---- 料金の語の無い、日付のある文 ----

// 催し・設備・商品の話（30 分の金額も開いている時間も変えない）
const EVENT = /コラボ|キャンペーン|感謝祭|イベント|フェア|START|スタート|(?:グランド|リニューアル)オープン|新登場|導入|設置|増設|増台|改装|リニューアル|[綺奇]麗|入荷|開催|発売|販売|配信|配布|プレゼント|お年玉|福袋|応援券|チケット(?!制)|抽選|景品|持ち?込|混雑/i;
// 金額や、30 分の料金で入れるかどうかを変える言い方。料金の語（PRICE）に無いもの
const LIMITS = /プライス|サービス料|チャージ|席料|入場料|チケット制|(?:様|方|者|組|グループ|予約|会員|営業|利用)(?:の?(?:み|方))?限定|限定(?:営業|で(?:の)?(?:ご案内|営業))|以外|予約制|(?:ご|御)?遠慮|工事|点検|停電|断水|清掃|棚卸|メンテナンス|最低\d|(?<!\u0000)のみ(?:$|の?(?:ご案内|ご利用|利用|受付|営業|実施|と|です|に|で))|(?:一般|通常|当日|フリー)の?(?:お客様|ご利用|ご案内|お部屋|ルーム)[^、]*(?:ません|不可|お断り|中止|休止)/;
// 部屋に入れないと言う文（プラン・割引の可否ではない）
const NO_ENTRY = /(?:利用|案内|入店|入室|入場|来店|受付)[^、]*(?:いただけません|頂けません|できません|出来ません|不可|お断り|中止|休止)/;
const EXCEPT = /除く|除き|除外|対象外/;
// 日付の無い文（reading.mjs）でも使う: 部屋に入れない・人を限る・室料のほかに取る料金。プラン・割引・年齢・飲食の持ち込みの可否は、30 分の料金で入れるかどうかを変えない
export const refusesEntry = (z) => (LIMITS.test(z) && !PLAN.test(z) && !/\d歳|\d才|専用ルーム|組数|クーポン|割引|アルコール|酒類|喫煙|持ち?込/.test(z))
  || (NO_ENTRY.test(z) && !PLAN.test(z) && !/クーポン|割引|キッズ|ダーツ|ビリヤード|\d歳|\d才|アルコール|酒類|高校生|併用|画像|持ち?込/.test(z));
// 曜日の扱いを変える文（「(日付)はイベント開催のため全日休日扱い」）と、表・区分が今のものでないと言う文（「(日付)でシニアの設定は終了」）。催しの語があっても先に見る
const DAY_AS = /(?<!取り?)扱い(?!開始|中)|(?:休日|祝日|土日祝?|週末|平日|[月火水木金土日]曜日?)(?:と同(?:じ|様)|ダイヤ|に準)/;
const NOT_NOW = /(?:シニア|学生|学割|会員|一般|区分|内容|表|ページ)[^、]{0,14}(?:設定|終了|廃止|更新|差し?替|切り?替|昨年|もの(?:です|と|に))|昨年の|旧(?:料金|価格|プラン)/;
// 日付のある、料金に触れない文 z の種類。'stop': 止める／'table': 表・区分が今のものか分からない（店ごと使わない）／'ok': 読んでよい文／'unknown': 知らない文（日付つきの表では止める）
// 日付のある料金の文のうち、表そのものがもう今のものでないと言う形（「料金表の内容は12月20日で終了しました」）
const TABLE_ENDED = /(?:料金表?|価格表?|内容|表|ページ|区分)[^、。]{0,12}(?:終了|廃止|昨年|古い|無効)|昨年の|旧(?:料金|価格|プラン)/;
export const saysNotNow = (rest) => TABLE_ENDED.test(compactRest(rest).replace(/終了(?:時間|時刻)|受付終了|なくなり次第終了/g, ''));
export function datedOther(rest) {
  const z = unwrap(compact(rest));
  if (DAY_AS.test(z)) return 'stop';
  if (NOT_NOW.test(z)) return 'table';
  if (LIMITS.test(z) || (NO_ENTRY.test(z) && !PLAN.test(z) && !/クーポン|割引|キッズ|ダーツ|ビリヤード/.test(z)) || (EXCEPT.test(z) && !PLAN.test(z) && !EVENT.test(z) && !/クーポン|割引/.test(z))) return 'stop';
  if (EVENT.test(z) || PLAN.test(z) || /クーポン|割引|ハッピーアワー|キッズルーム/.test(z)) return 'ok';
  if (/24時間営業|営業時間を(?:拡大|延長)|も(?:元気に|休まず|お?休みなく|通常(?:通り|どおり))?営業(?:します|(?:いた|致)します|しております|中)?$|通常(?:通り|どおり)営業|年中無休|休まず営業/.test(z)) return 'ok';
  // 日付だけの行（「期間D」「対象日:12/4・D」「12月の金曜日・土曜日+D」「さらにD」「Dは実施無し」）
  return /^(?:さらに|また|期間|対象日?|開催日?|実施日?|\d{1,2}[月/]\d{0,2}の?|[月火水木金土日祝前曜]|の|中|は|[・:+~、()/]|\u0000)*(?:実施(?:無し|なし|中)?)?$/.test(z) ? 'ok' : 'unknown';
}

// 日付のある知らない文が、その日だけの話か。'day': その日だけ（「12/31は通常の1.2倍」）／'from': その日から後も（「12/28に料金を改定いたします」）／
// 'no': 決められない（「料金表は12/28までのものです」「12/28までの料金表です」。有効な終わりか、特別な料金の終わりかが文から分からない）。
// until: 日付の後に「まで」があった。ranged: 日付が範囲。other: 料金に触れない文（「まで」は、その日までの話として呼ぶ側が読む）
const RENEWS = /改定|改訂|更新|切り?替|差し?替|入れ?替|値上|値下|見直|移行|新(?:料金|価格|体系|システム)|新しく|新体系/;
const VARIES = /変更|変わ|変動/;
const OF_DAY = /\u0000(?:の期間|の間|当日)?中?(?:に関しましては|につきまして(?:は)?|は|も|のみ|だけ)/;
export function scopeOf(rest, { until = false, ranged = false, other = false } = {}) {
  const z = compact(rest);
  if (!ranged && (RENEWS.test(z) || (VARIES.test(z) && !OF_DAY.test(z)))) return until ? 'no' : 'from';
  if (other) return 'day';
  if ((until && !ranged) || /\u0000(?:まで|迄|以前|前|頃|ごろ|限り|を?もって|をもちまして)|料金表|価格表|内容|ページ|表(?:です|と|に|は)|もの(?:です|と|に)/.test(z) || /\d月/.test(z)) return 'no';
  return 'day';
}
// 日の無い月の名前（「1月以降」「12月中」）
export const namesMonth = (text) => /(?<!\d)\d{1,2}月(?!\d)/.test(compact(text));
// フリータイム・パック・コースの話だけで、30 分の料金に触れない文
export const onlyAboutPlans = (text) => PLAN.test(compact(text)) && !ROOM.test(compact(text));
// その日はプランのほかに案内しないと言う文（「特別プランのみのご案内です」）。30 分の料金で入れない
export const plansOnly = (text) => /(?:プラン|パック|コース|フリータイム)のみ(?:$|の?(?:ご案内|ご利用|利用|受付|営業|実施|販売)|と|です|に|で)/.test(compact(text));

// 表の金額が通常期のものだと言う文（「上記に記載の料金は、通常期の料金です」）。日付つきの表にあれば、その金額は期間の料金とは言えない
const NORMAL_PRICE = /(?:上記|下記|表示|表記|記載|掲載|こちら|^表の|本表)[^、]{0,8}(?:料金|価格|室料)?(?:は|、|は、)通常(?:期|時)?の?(?:料金|価格|室料)/;
export const saysNormalPrice = (text) => NORMAL_PRICE.test(compact(text));

// ---- 休みの日・営業時間の変わる日 ----

const CLOSED_DAY = /休業|休館|店休|定休|休店|臨時休|(?<![春夏秋冬])休み|貸し?切|営業(?:は|を)?(?:(?:いた|致)?しません|(?:いた|致)?しておりません|ございません|ありません|お?休)/;
// 時刻だけの文（「12/31 10:00~20:00」「12/31は15時から営業致します」）も営業時間の話として読む。「2時間から」は時刻ではない
// 営業時間の文は、全部の語を読めたときだけ使う（下の hoursSentence）。時刻と開店・閉店の組だけを抜き、残りが決まった語（FILLER）だけなら読めた文。
// 語を拾うだけだと「CLOSE 20:00」を開店と読む・「18:00~20:00 設備点検」を営業時間と読む・催しの話に混ざった閉店を見落とす
const HOURS_TALK = /営業時間|(?:開店|営業開始)時間の?変更|閉店|CLOSE|クローズ|時短|短縮|早仕舞|早じまい|早終い|ラストオーダー|営業(?:停止|を停止)/i;
const HAS_CLOCK = /\d:\d{2}|\d時(?!間)/;
const CLOCK = S`(\d{1,2})(?::(\d{2})|時(?!間)(?:(\d{1,2})分|(半))?)`;
const SHUT = S`(?:閉店|CLOSE|クローズ)`;
const START = S`(?:開店|OPEN|オープン|スタート|START|営業開始|開始)`;
const NEXT = S`(翌日?朝?|朝)?`;
const HOURS_PARTS = [
  ['range', new RegExp(S`(?:${START}|朝)?:?${CLOCK}(?:に?${START})?(?:~|から|より|\/|・|、)(?:${SHUT}):?${NEXT}${CLOCK}|(?:朝)?${CLOCK}(?:に?${START})?(?:~|から|より|\-)${NEXT}${CLOCK}(?:まで|迄|に?(?:て)?${SHUT})?`, 'i')],
  ['close', new RegExp(S`${SHUT}(?:時間|時刻)?(?:は|:)?${NEXT}${CLOCK}`, 'i')],
  ['close', new RegExp(S`(?:${NEXT}${CLOCK})(?:まで|迄|に?(?:て)?${SHUT})`, 'i')],
  ['close', new RegExp(S`~${NEXT}${CLOCK}`, 'i')],
  ['open', new RegExp(S`${START}(?:時間|時刻)?(?:は|:)?(?:朝)?${CLOCK}(?:~(?:${SHUT})?)?`, 'i')],
  ['open', new RegExp(S`(?:朝)?${CLOCK}(?:(?:に|から|より|~|の)?${START}|(?:から|より)|~(?:${SHUT})?)`, 'i')],
];
const FILLER = /^(?:\u0000|誠に勝手ながら|年末年始|年末|年始|お正月|当店(?:は|の)|\d{1,2}月(?:中|の)?|\d{1,2}日|[月火水木金土日祝](?:曜日?|日)?(?=[はの、・~\u0000]|まで|より|から|$)|土日祝?|祝前日?|平日|週末|24時間営業|にて|営業時間(?:のお知らせ|のご案内|変更)?|時短|短縮|営業|(?:拡大|延長)(?:し(?:て)?|(?:いた|致)し(?:まして)?)?|特別|開店|オープン|OPEN|全日|毎日|連日|終日|期間|通常|\d時間(?:早い|早く|遅い|遅く|延長)?|早い|早く|まで|より|から|させて(?:いただ|頂)(?:きます|いております)|(?:いた|致)します|(?:いた|致)しております|しております|(?:(?:いた|致)?し|なり)ました|します|なります|なっております|でございます|です|実施中|実施|中|[のはもがにでをと、・:。!~\/])*$/i;
// 時刻のある節のうち、店の営業時間の話ではないと言えるもの: プランの受付（「パーティーコースの最終開始時間を18時まで」）と、催しの始まり（「イベント 22時スタート」）
const EVENT_START = /(?:コラボ|キャンペーン|感謝祭|イベント|フェア|発売|販売|配信|抽選|LIVE|ライブ)[^、]*\d(?::\d{2}|時半?)(?:に|から|より|~)?(?:スタート|START|開始|開演|発売|販売開始|配信開始)(?:です|します|(?:いた|致)します|となります)?$/i;
const otherClock = (clause) => !HOURS_TALK.test(clause) && !/営業|開店/.test(clause) && (PLAN.test(clause) || EVENT_START.test(clause));
// 営業を止める・縮める・終える話（「12/31まで営業を停止」を「12/31まで営業」と読まない）
const HALT = /営業[^、]*(?:停止|休止|中止|自粛|見合わせ|見合せ|縮小|短縮|終了|終わ|終え)|(?:停止|休止|縮小)営業/;
const saysOpening = (text) => {
  const z = compact(text);
  return CLOSED_DAY.test(z) || HOURS_TALK.test(z) || HAS_CLOCK.test(z) || HALT.test(z) || LIMITS.test(z) || NO_ENTRY.test(z);
};
const minutes = (h, m) => Number(h) * 60 + Number(m || 0);
// 午後・PM を 24 時間に直す。直せない言い方（夕方・深夜・正午…）が残れば null
function plainClock(z) {
  const out = z.replace(/(?<=\d|時|分|半)[\u2010-\u2015\u2212ー](?=翌|朝|\d)/g, '~').replace(/(?:午後|P\.?M\.?):?(\d{1,2})(?=時|:)/gi, (_, h) => String(Number(h) % 12 + 12)).replace(/(?:午前|A\.?M\.?):?(?=\d)/gi, '')
    .replace(/(?:早朝|朝)の?(?=\d)/g, '朝').replace(/翌(?:日の?|朝の?)?(?:朝の?)?(?=\d)/g, '翌');
  return /(?:夕方?|夜|深夜|夜中|昼|午後|午前)の?\d|\d時?(?:AM|PM)|A\.?M\b|P\.?M\b|正午|零時/i.test(out) ? null : out;
}
const ENDS_DAY = /\u0000(?:をもって|をもちまして|を以て|で|にて)[^、]*(?:閉店|閉館|営業を?(?:終了|終え))/;
const LAST_OPEN = /(?:最終営業日?|営業最終日)[は:]?、?\u0000/;
const ENDS_SHOP = new RegExp([
  S`\u0000(?:\([^()]*\))?の?(?:営業)?(?:\d{1,2}(?:時|:\d{2}))?(?:をもって|をもちまして|を以て|を以って|を以ちまして|を持って|を持ちまして)、?(?:[^。]*(?:閉店|閉館|営業を?(?:終了|終え)))`,
  S`\u0000(?:\([^()]*\))?[をがは](?:もって)?(?:当店の?)?最終(?:の?営業日?|日)[^。]*(?:閉店|閉館|営業を?(?:終了|終え))`,
  // 「当店の営業は(日付)をもちまして終了」「(日付)をもちまして当店の営業は終了」「閉業」「閉鎖」「移転」
  S`営業[はをが]?[^。]{0,6}\u0000[^。]{0,8}(?:をもって|をもちまして|を以て|を以って|を以ちまして|を持って|を持ちまして|で|にて|限りで)[^。]*(?:終了|終わり|終え)`,
  S`\u0000(?:\([^()]*\))?[^はも\d。]{0,8}(?:をもって|をもちまして|を以て|を以って|を以ちまして|を持って|を持ちまして)[^。]*(?:営業[はをが]?、?(?:全て)?(?:終了|終わり|終え)|閉業|閉鎖|クローズ|移転|閉店|休業|休館)`,
  S`\u0000の営業(?:をもって|をもちまして|で|にて|を最後に)[^。]*(?:終了|終わり|終え)`, S`(?:営業最終日|最終営業日?|閉店日時?|閉業日)[は:、]*\u0000`,
].join('|'));
// 時刻の無い「閉店」（「閉店時間」「閉店まで」ではない）。その日だけの話か、店を閉める話か決まらない
const CLOSES_SHOP = { test: (z) => /(?:閉店|閉館)(?!時間|時刻|まで|迄|後|前|間際|作業|日|が早|\d)|営業を?終了/.test(z) && !/早め|早く|早ま|早仕舞|早じまい|臨時|本日|深夜|通常より|早期|終日|点検/.test(z) }; // 後ろは、その日だけの早い閉店
// 営業時間を言う日付のある文。{ closed }（休み）か { until }（その日で営業を終える）か { open, close }（分。書いていないほうは null）か
// { unread }（営業時間の話だが読めない）か null（営業時間の話でない・24 時間営業）。
// 1 文に時刻や日付がいくつもあるときは、いちばん短くなる組（遅い開店・早い閉店）に loose を付ける（どの日の話かは分けない）。everyDay: 曜日の話もある
// lastDay: 日付の後に「まで」があった（呼ぶ側の日付の読み取りが取り除いている）
export function hoursSentence(rest, { lastDay = false } = {}) {
  const z = unwrap(compact(rest));
  if (!z.includes('\u0000')) return null;
  // 店を閉める話（「(日付)をもって、閉店させていただく」「(日付)の営業をもちまして閉店」「(日付)24時をもちまして閉店」「(日付)を最終営業日とし」）。その日の時刻も決まらないので、その日から後
  if (ENDS_SHOP.test(z) && (HAS_CLOCK.test(z) || !(ENDS_DAY.test(z) || LAST_OPEN.test(z)))) return { until: true, from: true };
  // 「(日付)以降…放課後パックはお休み」は店の休みではない（プランの話の節を除いて見る）。「休みなく営業」は休みではない
  if (clausesOf(z).some((clause) => CLOSED_DAY.test(clause.replace(/(?:お?休み|休業)(?:なく|無く|なし|無し)/g, '')) && !PLAN.test(clause))) return { closed: true };
  // その日で営業を終える: 「(日付)まで営業します」「年内の営業は(日付)まで」「(日付)をもって閉店・営業を終了」
  const clock = HAS_CLOCK.test(z);
  const till = lastDay ? S`\u0000(?:まで|迄)?` : S`\u0000(?:まで|迄)`;
  const does = S`(?:です|と?(?:(?:いた|致)?し|なり)ます|とさせて(?:いただ|頂)きます)?$`;
  if (!clock && (new RegExp(S`${till}(?:の|で)?営業${does}`).test(z) || new RegExp(S`営業(?:日)?は、?${till}${does}`).test(z)
    || LAST_OPEN.test(z) || /\u0000[がは]?(?:当店の|年内の?)?(?:最終営業|営業最終日)/.test(z) || ENDS_DAY.test(z))) return { until: true };
  if (!clock && CLOSES_SHOP.test(z) && !PLAN.test(z)) return { until: true, from: true };
  if (HALT.test(z)) return { unread: true };
  const talk = HOURS_TALK.test(z);
  if (!talk && !clock) return null;
  if (PRICE.test(z.replace(/\d時\d{1,2}分/g, ''))) return null; // 「23時30分閉店」の「30分」は料金の語ではない
  // プラン・受付の時刻と、長くなるだけの話。閉店・短縮を一緒に言うなら読めない文
  const shorter = /閉店|CLOSE|クローズ|短縮|時短|早仕舞|早じまい|早終い|停止/i.test(z);
  if (!clock) return !shorter && /営業時間を?(?:拡大|延長)|24時間営業/.test(z) ? null : (PLAN.test(z) && /閉店まで/.test(z)) ? null : { unread: true };
  if (clausesOf(z).filter((clause) => HAS_CLOCK.test(clause)).every(otherClock)) return null;
  const plain = plainClock(z.replace(/\((?![^)]*\d)[^()]*\)/g, '').replace(/\u0000~/g, '\u0000、')); // 「12/1~9時open」の「~」は日付の側
  let left = plain;
  let open = null;
  let close = null;
  const everyDay = /[月火水木金土日祝]曜|土日|祝|平日|週末|\d日(?!間)/.test(z);
  let loose = everyDay || (z.match(/\u0000/g) ?? []).length !== 1 || /24時間営業/.test(z);
  // 遅い開店・早い閉店のほうを残す
  const put = (from, to) => {
    if ((from !== null && open !== null) || (to !== null && close !== null)) loose = true;
    if (from !== null) open = Math.max(open ?? 0, from);
    if (to !== null) close = Math.min(close ?? Infinity, to);
  };
  const work = plain === null ? [] : HOURS_PARTS.flatMap((part) => Array(6).fill(part)); // 1 つの形は 6 回まで
  for (const [kind, pattern] of work) {
    const found = pattern.exec(left);
    if (!found) continue;
    left = `${left.slice(0, found.index)}、${left.slice(found.index + found[0].length)}`;
    const g = found.slice(1);
    // [時, 分(:), 分, 半, 翌, 時, 分(:), 分, 半] の並び（range は 2 つの形）
    const at = (i) => minutes(g[i], g[i + 1] ?? g[i + 2] ?? (g[i + 3] ? 30 : 0));
    const late = (value, next) => (value < 1440 && (next || value < 540) ? value + 1440 : value);
    if (kind === 'range') {
      const i = g[0] !== undefined ? 0 : 9;
      const from = at(i);
      const to = at(i + 5);
      put(from, to < 1440 && (g[i + 4] || to <= from) ? to + 1440 : to);
    } else if (kind === 'close') {
      put(null, late(at(1), g[0]));
    } else put(at(0), null);
  }
  if (plain !== null && (open !== null || close !== null) && FILLER.test(left)) return { open, close, ...(loose ? { loose, everyDay } : {}) };
  // 時刻があるのに、営業時間としても、ほかの話（otherClock）としても読めない
  return { unread: true };
}

// 日を指す言い方のうち、日付として読めないもの（「三が日」「年越し」「31日」「12.31」「十二月三十一日」）。曜日・平日・期間は、通常期の案内にも普通に出るので含めない
const NAMES_DAY = /年内|年明|年越|年の瀬|(?<![\d/月.])\d{1,2}\([月火水木金土日](?:・?祝)?\)|(?<![\d\-])\d{1,2}-\d{1,2}(?![\d\-人名歳円%分時])|(?:建国記念|天皇誕生|春分|昭和|憲法記念|みどり|こども|海|山|敬老|秋分|スポーツ|文化|勤労感謝|成人)の?日|三が日|三ケ日|三ヶ日|三箇日|カウントダウン|(?<!\d)(?:\d{2}日(?!前|間)|\d日(?!前|間|に|いつ))|(?<![\d.])\d{1,2}\.\d{1,2}(?![\d.円])|[一二三四五六七八九十]+月[一二三四五六七八九十]+日/;
export const namesDay = (text) => NAMES_DAY.test(compact(text));
export const namesWinter = (text) => /年内|年明|年越|年の瀬|三が日|三ケ日|三ヶ日|三箇日|カウントダウン/.test(compact(text));
// 日の決まる名前の、1/1 からの日の差（「三が日」= 0〜2、「年越し」= -1〜0）。決まらない名前（年内・年明け）は null
export const winterSpan = (text) => (NAMES_DAY.test(compact(text).replace(/三が日|三ケ日|三ヶ日|三箇日|年越し?|カウントダウン/g, '')) ? null // 「三が日と成人の日」は、ほかの日の話もある
  : /三が日|三ケ日|三ヶ日|三箇日/.test(compact(text)) ? [0, 2] : /年越|カウントダウン/.test(compact(text)) ? [-1, 0] : null);
