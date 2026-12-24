// ビッグエコーの「残りの店」の読み方（bigecho.mjs が呼ぶ。通信しない）。どれも公式の文字で決まるときだけで、決まらなければ何も言わない。
//   normalTables:   期間の中で取った表でも、公式が「通常の料金」「期間中は記載の料金と異なる」と書いた表だけを、期間の外の通常の表に使う
//   askedOutside:   期間の料金・表の日より後の料金を店舗に聞くよう、はっきり書いた店（contact_only）
//   gapsBetween:    昼と夜の表の間に、料金の書かれていない時間がある日（その時間だけ "?" にして使う。埋めるのは completeBands）
//   withoutBareHeadings: 取得が「見出しの下に、表・画像・リンクが何も無い」と記録した店で、料金の見出しだけの行を外す（price_extra）
//   withoutOddWindows: 公式の利用できる時間が、読んだ時間帯と違うフリータイム・パックを外す
//   notedAt:        日付が注記にしか無い表を最初に見た日（noted_since）。年を決めるのに使う
//   openAsClose:    「18:00～OPEN」（開店まで）は、営業している間では「18:00～CLOSE」と同じ
import { createHash } from 'node:crypto';
import * as B from '../../web/bigecho.js';
import { POINTER, PRICE_LIKE, SYSTEM_NOTE, TITLE_ONLY, sentencesFor } from './absence.mjs';
import { cautionWordsOf } from '../lib.mjs';
import { doubtsTable, readsCasual, readsUndated } from './reading.mjs';
import { compactRest, datedOther, hoursSentence, mentionsPrice, readExactly, sentenceKind } from './sentences.mjs';

const tilde = (text) => B.norm(text).replace(/〜/g, '~');
const slotTable = (section) => /30分/.test(B.norm(`${section.heading} ${section.time} ${section.title}`));
// ---- 読んでよい見出しと文 ----
// normalTables・askedOutside は「この表は通常の料金」「期間の料金は店舗へ」という公式の文を根拠にする。同じページの別の文や見出しが
// それを打ち消していないと言えるのは、全部を読めたときだけ。危ない語を並べず、読んでよい形を決め、1 つでも外れれば何も言わない。

// 見出し・時間帯・題・列見出し・行の名前に使ってよい語（曜日・時刻・区分・飲み物・プランの名前）。日付・「12月」・時期の語は無いので、あれば外れる
const LABEL_WORDS = [
  String.raw`\d{1,2}:\d{2}|\d{1,2}時間?|\d+分|\+?[\d,]+円|1名様|OPEN|CLOSE|LAST|翌朝?|開店|閉店`,
  '[月火水木金土日](?:曜日?)?|祝日|祝前日?|祝|平日|週末|連休中日|全日',
  'お?(?:一人|1人|ひとり)様|あたり|どなたでも|中学生|高校生|大学生|専門生|学生|学割|シニア|会員|一般|非会員|様|の場合|ひとりカラオケ',
  '通常|単位|室料|料金?|税込|カラオケ|ダーツ|フリータイム|フリー|パック|プラン|おはカラ|なでしこ|早割|遅割|夜得|放課後|お得な?|超?ロング|お?昼|夜|朝|夕方|深夜|時間保障',
  '(?:ソフト)?ドリンクバー|飲み放題|(?:1|ワン)ドリンク|オーダー制|込み?|付き?|持ち込みOK|ご案内|クーポン|使用|不可',
  'ご?入室|最終|受付|終了|最大|限定|以降|から|まで|[のはで]',
  String.raw`[~・、/:※◆■!♪()【】]`,
].join('|');
const LABEL = new RegExp(`^(?:${LABEL_WORDS})*$`);
const plainLabels = (section) => [section.heading, section.time, section.title, ...(section.header ?? []), ...(section.rows ?? []).map((row) => row[0])]
  .every((text) => LABEL.test(tilde(text)));

// 通常期の表の見出しにある断り書き「※土・日・祝日は未実施」を外す。
// 未実施の曜日が列見出しにもある表は、どちらが正しいか決められないので読まない
const WEEK_ORDER = '月火水木金土日';
const daysNamed = (text) => {
  const days = new Set();
  const z = tilde(text).replace(/祝前日?/g, () => { days.add('祝前'); return ' '; }).replace(/祝日/g, '祝');
  for (const [, from, to] of z.matchAll(/([月火水木金土日])(?:曜日?)?(?:~([月火水木金土日]))?/g)) {
    const first = WEEK_ORDER.indexOf(from);
    for (let i = 0; i <= (to ? (WEEK_ORDER.indexOf(to) - first + 7) % 7 : 0); i += 1) days.add(WEEK_ORDER[(first + i) % 7]);
  }
  if (/祝/.test(z)) days.add('祝');
  return days;
};
function withoutAsides(section) {
  const title = tilde(section.title);
  const off = new RegExp(`※(${DAY_LIST})は未実施$`).exec(title);
  if (!off) return section;
  const none = daysNamed(off[1]);
  if ((section.header ?? []).some((text) => [...daysNamed(text)].some((day) => none.has(day)))) return section;
  return { ...section, title: title.slice(0, off.index) };
}

const DATE = String.raw`(?:20\d{2}[年/])?\d{1,2}(?:月\d{1,2}日|/\d{1,2})(?:\([月火水木金土日]\))?`;
const RANGE = `(${DATE} ?(?:~|から) ?${DATE})`;
const DAY_LIST = '(?:(?:[月火水木金土日](?:曜日?)?|祝日|祝前日?|祝|平日|週末)[~・、]?)+';
const YEN_LIST = String.raw`(?:(?:(?:学割|学生|シニア|会員|一般)[・:]?)+[\d,]+円)+`;
const words = (list) => new RegExp(`^(?:${list.join('|')})+$`);
// 料金に触れるが、表の金額が通常のものか期間のものかを変えない文（完全一致。区分・飲み物・割引・子ども・1 名様・税・問い合わせ先）
const READABLE = [
  new RegExp(String.raw`^ひとりカラオケ:?(?:(?:各種料金|${DAY_LIST})?は?\+\d+円(?:、|になります)?)+$`),
  new RegExp(String.raw`^${DAY_LIST}(?:料金|\d時間パック)${YEN_LIST}$`),
  words(['おはカラプランは', '割引クーポン', 'クーポン', 'その他', '割引券', 'サービス券', '割引', '値引', '等', '一切の', '対象外の', 'が出来ない', 'はご利用頂けません',
    '[はの]?(?:使用|適用)不可(?:です|となります)', 'プランとなります', '[は、・]']),
  words(['小学生', '未就学児', '未満', '様', 'のお子様', 'のみでの', 'ご?利用', '保護者同伴(?:にて|で)', '室料', '半額', '無料', '学生料金', '学割料金', '(?:にて|での?)ご案内となります',
    'となります', 'です', '[はの、]']),
  words(['学生', '学割', 'シニア', '会員', '様', '料金', 'ひとりカラオケ', 'ドリンクバー付き', 'となります', 'です', '[はの、・]']),
  /^おひとり様利用の場合は料金が異なります$/, new RegExp(String.raw`^${DAY_LIST}のおひとり様でのご利用は一律\+\d+円頂戴しております$`),
  /^平日は\+\d+円で最大\d+時間ご利用いただけます$/, /^料金は税込となっております$/, /^上記は全て税込価格表記です$/,
  /^こちらの料金は平日限定\(月~金\)の夕方~フリータイムとなります$/, /^別途(?:ワン|1)ドリンクのご注文が必要となります$/,
  /^ドリンクバー付は\d+分のご利用から受付$/, /^ドリンクバーは\+\d+円でご利用いただけます$/, /^特別料金期間も\d+時まではどなたでもドリンクバー無料$/,
  /^(?:(?:料金など)?詳細(?:につきまして)?は|詳しくは)、?(?:店舗まで(?:直接)?)?(?:お問い?合わ?せ(?:ください|下さい)|ご連絡をお願い致します)$/,
  new RegExp(String.raw`^お時間については下記の通りです(?:${DAY_LIST}\d{1,2}:\d{2}~翌?\d{1,2}:\d{2})+$`),
  new RegExp(String.raw`^受付時間\d{1,2}:\d{2}~\d{1,2}:\d{2}${DAY_LIST}限定$`),
  new RegExp(String.raw`^受付時間(?:${DAY_LIST}(?:フリー|\d時間)?\d{1,2}:\d{2}~(?:\d{1,2}:\d{2}|CLOSE))+$`),
  /^(?:学生様)?利用時は学生証や身分証の原本提示が必要です\(写真不可\)$/, /^全員の会員登録\(LINE・アプリ\)が必要となります$/,
  /^(?:LINE)?会員様限定のプランです\(当日(?:無料)?登録可です\)$/, /^年末年始の営業時間変更$/,
];
// 時期・表の差し替えの語。料金の語が無くても、どの時期の表かを言っているかもしれない
const ABOUT_SEASON = /年末|年始|年内|年明|新年|正月|冬|特別|期間|時期|繁忙|シーズン|通常|限り|切り?替|差し?替|入れ?替|更新/;
// 上の語が無くても、読んでよい文だけを通す（「シニアの設定は終了しました」「成人式の日は休日扱いとなります」「この内容は2027年1月までのものです」を通さない）。
// 日付のある文は、営業時間として全部読めたものと、催し・設備の話（datedOther）だけ
const ANY_DATE = new RegExp(`${DATE}(?: ?(?:~|から|・|、) ?${DATE})*`, 'g');
const readTalk = (sentence) => {
  const text = sentence.replace(ANY_DATE, '\u0000');
  if (!text.includes('\u0000')) return readsUndated(sentence);
  if (/\d[年月日](?!間)|\d\/\d/.test(text)) return false;
  const hours = hoursSentence(text);
  return hours ? !hours.unread : datedOther(text) === 'ok';
};
// 料金・時期・表・ほかの場所への案内のどれにも触れない文
const quiet = (sentence) => {
  const text = sentence.replace(/料理/g, '');
  return !TITLE_ONLY.test(text) && !PRICE_LIKE.test(text) && !POINTER.test(text) && !mentionsPrice(text) && !ABOUT_SEASON.test(text) && readTalk(sentence);
};
const readable = (sentence) => READABLE.some((pattern) => pattern.test(sentence)) || quiet(sentence) || readsCasual(sentence);

// 店ページの文の全部。[{ from: 'notice' | 'note', section, sentences }]。注記は改行が残っていないので、行の頭の記号で分ける
const NOTE_MARK = /[※●○〇◎◆◇■□☆★♪♬⚠。!！\n]+|\s・(?=20\d{2}年)/u;
const plain = (text) => tilde(text).replace(/[「」『』【】⚠\uFE0F]/gu, '').replace(/^・+/, '');
function pageText(shop, joinLines, cut = (note) => note) {
  return [
    ...[shop.notice, ...(shop.price_notes ?? [])].map((text) => ({ from: 'notice', sentences: sentencesFor(text, joinLines).map(plain).filter(Boolean) })),
    ...(shop.sections ?? []).map((section) => ({ from: 'note', section, sentences: cut(String(section.note ?? '')).split(NOTE_MARK).map(plain).filter(Boolean) })),
  ];
}

export function openAsClose(text) {
  return String(text ?? '').replace(/(\d{1,2}[:：]\d{2}\s*[~～〜]\s*)(?:OPEN|ＯＰＥＮ)(?![A-Za-z~～〜])/i, '$1CLOSE');
}

// ---- 取得が記録した欄 ----

// 友だち追加のリンク（料金の案内先ではない）
const LINE_LINK = /^https:\/\/(?:lin\.ee|line\.me|page\.line\.me)\//;
// 表の無い店の料金の見出し（「30分単位料金表」）。取得が、1 列だけの表・画像・リンク・埋め込みを探して何も無かったと記録した店（price_extra）
// だけ、見出しの行を外した写しを返す。欄の無い記録は、見出しの下に料金があったか分からないので、そのまま
export function withoutBareHeadings(shop) {
  const extra = shop.price_extra;
  if ((shop.sections ?? []).length || !Array.isArray(extra)) return shop;
  if (!extra.every((item) => item?.kind === 'link' && LINE_LINK.test(item.url))) return shop;
  const bareHeading = (text) => {
    const sentences = sentencesFor(text, (value) => value);
    return sentences.length > 0 && sentences.every((sentence) => TITLE_ONLY.test(sentence));
  };
  return { ...shop, price_notes: shop.price_notes.filter((text) => !bareHeading(text)) };
}

// 日付が注記にしか無い表の鍵（update_chain_prices.py の noted_key と同じ値）。sectionKey は bigecho.mjs の datedSectionKey の値
export function notedKey(section, sectionKey) {
  const note = typeof section.note === 'string' ? section.note : null;
  return createHash('sha256').update(JSON.stringify([sectionKey, note])).digest('hex').slice(0, 16);
}
// その表と注記を最初に見た時刻（UNIX 秒）か null。使えない値は null（年が公式の文から決まらなければ使わない、今までの読み方）
export function notedAt(shop, section, sectionKey) {
  const { noted_since: since, checked_at: checked } = shop;
  if (!since || typeof since !== 'object' || Array.isArray(since)) return null;
  const value = since[notedKey(section, sectionKey)];
  return Number.isInteger(value) && value > 0 && Number.isInteger(checked) && value <= checked ? value : null;
}

// ---- 期間の中で取った、通常の料金と明記された表 ----

// 表の注記の文（完全一致）。「通常期の料金です」と、期間を書いたうえで「上記期間中は料金が異なります」
const SAYS_NORMAL = /^上記に記載の料金は、通常期の料金です$/;
const DIFFERS_IN_SPAN = new RegExp(`年末年始料金期間のお知らせ ?昼の部:${RANGE}まで ?夜の部:${RANGE}まで ?上記期間中は料金が異なりますのでご注意ください`);
// お知らせの文（完全一致）。「11/27（金）～1/11（月）まで冬季特別料金となり、記載の料金とは異なります」
const NOT_LISTED = new RegExp(`^※?${RANGE}まで(?:冬季|年末年始)特別料金(?:期間)?となり、?(?:記載|表記|表示)の料金とは異なります$`);

// 通常の料金だと言う文
const NORMAL_LINES = [SAYS_NORMAL, /^各プランの料金は、通常期の料金です$/];
// お知らせの【年末年始の料金体系変更】の中の行（額は書かれていない。期間の日の話なので、期間の外の表は変えない）と、期間のお知らせの行
const SYSTEM_LINES = [
  /^年末年始の料金体系変更$/, /^(?:平日|週末)料金(?:\+加算)?$/, /^特別料金\(週末料金\+加算(?:\((?:小|大)\))?\)$/, SYSTEM_NOTE,
  /^年末年始料金期間のお知らせ$/, /^上記期間中は料金が異なりますのでご注意ください$/,
];
// 通常の表を使う店（期間の外で取った表）の、日付の無い文 unit を読めるか。決まりは日付つきの表と同じ（readsUndated）で、通常期のページにだけ出る次の文を足す:
//   normalTables が読む通常期の明記の文／期間の行の下にある、期間の料金の名前（UNDER_SPAN。その期間の話）／注意する時期の決まりが幅を不明にした文（handled）／
//   時期の名前があり、料金の差を言わないと cautionOf が読んだ文（お知らせでは、料金に触れないものだけ）
// 日付の無い「冬季料金となります」「期間中、平日18:00以降は週末料金」（readExactly の季節の文）は、期間の行の下にあるときだけ
const UNDER_SPAN = [/^(?:平日|週末)料金(?:\+加算)?$/, /^特別料金\(週末料金\+加算(?:\((?:小|大)\))?\)$/, /^年末年始料金となりますので詳細は店舗までお問い合わせください$/, /^上記期間中は料金が異なりますのでご注意ください$/,
  /^上記期間中は、日程やご利用状況により$/, /^通常とは?料金やプランが異なりますので、詳細は店舗までお問い?合わ?せ(?:くだ|下)さい$/, /^各コース通常月より、30分あたり\/50円\(税別\)UPとさせていただきますのでご理解の程、よろしくお願いいたします$/,
  /^特別料金は店舗までお問い?合わ?せをお願い(?:いた|致)します$/, /^該当期間の料金につきましては(?:お気軽に)?店舗までお問い?合わ?せくださいませ$/, /^(?:上記期間中は)?一部、特別料金でのご案内となる場合が(?:ございます|御座います)$/,
  /^下記の期間・時間帯は通常料金です$/, /^[月火水木金土日]曜日(?:~[月火水木金土日]曜日)?:(?:昼時間帯|終日)通常料金$/];
// 日付の範囲（「12/1(火)～翌年1月7日(木)」も）
const ANY_RANGE = /\d{1,2}(?:月\/?|\/)\d{1,2}日?(?:\([^)]*\))? ?(?:~|から) ?(?:翌年 ?|20\d{2}[年/])?\d{1,2}(?:月\/?|\/)\d{1,2}/;
const BARE_SEASON = /^(?:年末年始|冬季|夏季|春季|特別)+(?:料金|価格)(?:の価格)?(?:です|(?:と|に)なります|でのご案内(?:です|(?:と|に)なります))$/; // いつの話か書いていない「冬季料金となります」
const SPAN_NEAR = 120; // 期間の行から離れた所の文は、その期間の話か分からない
const SEASON_TITLE = /(?:料金|期間|実施|変更)(?:の(?:お知らせ|ご案内)|について)$|^年末年始料金(?:適用)?期間$/; // 見出しは、期間の行の上にある
const SOLO_CLASSES = /^(?:シニア、)?学生(?:\/|、)一般は上記と異なります$/;
const CLOSES = /^((?:(?:[月火水木金土日](?:曜日?)?|祝日|祝前日?|祝)[・、]?)+)(?:のみ|は)、?(翌)?朝?(\d{1,2})(?:時|:00)(?:まで(?:営業しております|(?:と|に)なります|です)?|閉店です)$/;
export function readsNormal(unit, { text, inSlot = false, tableDated = false, handled = false, closes = () => false }) {
  const z = compactRest(unit).replace(/[\p{So}\uFE0F]/gu, '').replace(/^[^\p{L}\p{N}(（【]+|-+$|ー{2,}$/gu, '');
  if (!z) return true; // 飾りの線だけ
  // 曜日ごとの閉店時刻は、営業時間の欄と合うときだけ
  const close = CLOSES.exec(z);
  if (close) {
    const hour = Number(close[3]);
    return closes(close[1].replace(/曜日?|(?<=祝|祝前)日/g, '').match(/祝前|祝|[月火水木金土日]/g), (close[2] || hour < 9 ? hour + 24 : hour) * 60);
  }
  if (handled && !BARE_SEASON.test(z)) return !/現在|今は|只今|ただいま|当面|当分|しばらく|本日/.test(z);
  // 日付のある表の注記なら、その表の話
  if (tableDated && /^(?:年末年始|特別|冬季|冬季特別)料金(?:の価格)?となります$/.test(z)) return true;
  // 「…学生限定の放課後パックは」の次の行
  if (/^お休みと(?:いた|致)します$/.test(z)) return /パックは\s*(?:お休みと|$)/.test(tilde(text));
  if (SEASON_TITLE.test(z) || UNDER_SPAN.some((pattern) => pattern.test(z.replace(/^\P{L}+/u, ''))) || sentenceKind(unit) === 'season' || (readExactly(z) && /期間中|(?:週末|特別)料金/.test(z))) {
    const whole = tilde(text).replace(/\s+/g, ' ');
    const at = whole.indexOf(tilde(unit).replace(/\s+/g, ' ').trim());
    return at >= 0 && (SEASON_TITLE.test(z) ? /\d{1,2}[月/]\d{1,2}/.test(whole) : ANY_RANGE.test(whole.slice(Math.max(0, at - SPAN_NEAR), at)));
  }
  // すぐ前の「表記おひとり料金は会員料金です」の続き（1 名様の学生・一般の話）
  if (SOLO_CLASSES.test(z)) return /表記おひとり料金は会員料金です[。※・ ]*$/.test(tilde(text).split(/(?:シニア、)?学生(?:\/|、)/)[0]);
  if (readsUndated(z) || /^年末年始の料金体系変更$/.test(z) || [...NORMAL_LINES, ...READABLE, ...MORE_NORMAL].some((pattern) => pattern.test(z))) return true;
  return cautionWordsOf(unit).found && !doubtsTable(unit) && (inSlot || !PRICE_LIKE.test(z));
}
const NORMAL_NOW = /^表示の料金は通常時の料金となっております$/;
const MORE_NORMAL = [
  /^多くのお客様にご利用いただけるよう、(?:フリータイムを未実施にするなど、料金プランを変更する場合がございます|期間中はフリータイムは実施しておりません)$/,
  new RegExp(String.raw`^${DAY_LIST}のみおひとり様でのご利用は、?一律\+\d+円頂戴しております$`),
  NORMAL_NOW,
  // 催し・プラン・飲食の料金の話（30 分の表ではない）
  /^(?:貸し?切り?・)?イベント(?:利用の料金は、?店舗へ?お問い?合わ?せ(?:くださ|下さ)い|でのご利用は料金が異なります)$/, /^[^、。]{1,20}プランは料金が異なります$/, /^(?:季節限定|シーズン|期間限定)?(?:メニュー|ドリンク|フード)の価格(?:は店舗にてご確認ください|が変更となりました|を一部変更いたしました)$/,
  // 料金に触れるが、表の金額の意味を変えない案内
  /^料金の詳細につきましては、(?:ご利用前に)?店舗までお気軽にお問い?合わ?せください$/, /^会員証がない場合、一般料金からの割引となります$/, /^ひとりカラオケ料金(?:・学生料金・エルダー料金)?は、会員様?料金(?:の表示)?となります$/, /^(?:お?(?:一人|ひとり)様利用も同じ料金でご利用いただけます)$/,
  /^全時間帯、ドリンクバー込み料金でのご案内となります$/, /^夜は1ドリンク制のご料金もご用意しております$/, /^学生(?:で、会員ではない場合は会員料金です|料金はドリンクバー付きのプランからあります|様の室料30分\d+円~ご用意)$/, /^提携駐車場ご利用で最大\d+円値引き$/, /^別料金の1ドリンクオーダー制です$/,
  /^ワンドリンクオーダー制又はドリンクバー\+\d+円\(税込\)アルコール飲み放題の準備も御座います$/, /^学割は受付の際、学生証をご提示ください$/, /^グループ内全員学生証・会員証のご提示をお願い致します$/, /^(?:OPEN|\d{1,2}:\d{2})~(?:\d{1,2}:\d{2}|CLOSE)(?:まで)?の(?:税込)?料金です$/, /^OPEN~\d{1,2}時までは、フライヤーを使用しないメニューのみ提供になります$/,
  /^[昼夜]:30分料$/, /^(?:小中学生は|月~木曜の)\d{1,2}時まで(?:\(.*\)|の入室で利用可能)$/, /^学割フリータイム平日\d{1,2}時~週末\d{1,2}時~実施中$/,
  /^\(延長は30分単位で可能\)$/, /^ダーツ料金$/, /^時間保障$/, /^\d{1,2}時以降$/, /^90分以上でのご利用に限る$/, /^1時間以上のご利用も可能となっております$/, /^・?\d{1,2}:\d{2}最終受付です$/, /^受付\d{1,2}:\d{2}まで$/, /^更新前に確認したい場合はお手数ですが、店舗までご連絡をお願い致します$/,
  /^人数に合わせてご案内致しますので、順番が前後する場合がございます$/, /^他値割引券との併用不可$/, /^フロントにて外れ無しトランプゲームも開催中$/, /^お車でご来店のお客様が誤って隣地の私道に入られるケースが発生しております$/, /^持ち込み全時間帯可能になりました$/, /^ご注意くださいませ$/, /^アミューズメント$/, /^運営状況により一部フードメニューに変更あり$/,
  /^30分単位料金表$/, /^OPEN時間変更のお知らせ$/, /^無くなり次第終了となります$/, /^【?アクセス】?[^、。]{1,12}駅[^、。]{0,10}改札からすぐ$/, /^(?:90分|\d時間)(?:のご利用となります|からご利用可能となります)$/, /^ご利用は90分~となります$/, /^御座います$/, /^いつもビッグエコーを$/, /^各種提携優待ございます$/, /^18歳の混合グループのみお酒の持込をお断りする場合がございます$/,
  /^お得に楽しめるこの機会にぜひ遊びに来てください$/, /^さらに小学生以下のお子様には、無料おもちゃガチャ実施中$/, /^保護者様同伴にて小学生以下無料キャンペーン実施中$/, /^[^、。]{1,12}大学の学生証掲示で総額\d+%OFF$/, /^昼フリータイムが\d{1,2}時までご利用いただけるようになりました$/, /^深夜ロングフリータイム開始$/, /^当日の居酒屋レシート掲示で$/, /^室料最大\d+%OFF$/,
  /^週末はロングで楽しめる3H・5Hパックもご用意してます$/, /^平日夕方、\d{1,2}:\d{2}~\d{1,2}:\d{2}迄の受付で$/, /^学生証または制服\(ジャージ\)の着用などグループ全員の学生の証明が必要となります$/, /^【?(?:平日|週末)】?\d時間パックOPEN~\d{1,2}:\d{2}$/,
  // プランの紹介
  /^(?:・|\(|当日|ご?入会可|\)|平日|会員様?|限定|大学生応援|お得な|学生|グループ|早得|\d時間|の|パック|プラン|です|となります|!)+(?:\(\d{1,2}:\d{2}~CLOSE\))?$/, /^学生限定(?:室料0円パック|プラン\(\d{1,2}:\d{2}~close\))$/i, /^大人のお客様と一緒にご利用の小学生室料0円のキッズ割新登場$/,
  /^(?:月~木は|金・土・日・祝前日・祝日は|土・日・祝日?は|、|\d時間(?:のドリンクバー付)?|でのご利用となります|・割引・クーポンの併用は不可となります)+$/, /^(?:ビッグエコー自慢の|コース料理付き|\d時間室料無料のお食事付)[^。]*パーティーコース[^。]*$/, /^室料\d時間無料\+コース料理で大満足$/,
  /^お酒飲み放題は1時間[\d,]+円\(税込\)~\(30分\d+円~\)、ドリンクバー&ソフトクリーム付$/,
  new RegExp(String.raw`^${DAY_LIST}は\+\d+円で最大\d時間ご利用いただけます$`), /^連休中日は(?:土日祝料金となります|休日料金です)$/, // 表の列見出しに「連休中日」がある店の説明
];
// 期間を言う行。期間は、明記の期間の中に収まっていること
const SPAN_LINES = [new RegExp(`^(?:期間:)?${RANGE}$`), new RegExp(`^[昼夜]の部:${RANGE}まで$`), NOT_LISTED, new RegExp(`^${RANGE}は年末年始の料金体系となります$`)];
const WINDOW_TALK = /^[月火水木金土日祝・]+(?:曜|日)*(?:は|のみ)翌?\d{1,2}時(?:から|まで)(?:の(?:ご案内|ご利用))?となります$/;
// 通常の料金と明記された表だけの店なら true。periods は告知の期間（日の番号）。明記の期間の全部の日が "?" になるときだけ。
// ページの文と見出しを全部読めたときだけ（「下記の料金表は年末年始料金に更新しました」「※上記は特別料金です」が足された店は使わない）
export function normalTables(shop, periods, refDay, { resolveRange, joinLines }) {
  const sections = shop.sections ?? [];
  if (!sections.length || !sections.some(slotTable) || !sections.map(withoutAsides).every(plainLabels)) return false;
  const spans = [];
  const span = (text) => {
    const read = resolveRange(text.replace(/ /g, ''));
    if (read) spans.push(read);
    return Boolean(read);
  };
  const notes = sections.map((section) => tilde(section.note));
  const notice = sentencesFor(shop.notice, joinLines);
  if (notes.every((note) => note.split(/[◆。]/).some((part) => SAYS_NORMAL.test(part.trim())))) {
    // 期間は同じ注記に書いてある
    for (const note of notes) {
      const found = new RegExp(`${RANGE}は【?年末年始の料金体系】?となります`).exec(note);
      if (!found || !span(found[1])) return false;
    }
  } else if (notes.every((note) => DIFFERS_IN_SPAN.test(note))) {
    for (const note of notes) {
      const [, day, night] = DIFFERS_IN_SPAN.exec(note);
      if (!span(day) || !span(night)) return false;
    }
  } else if (saysNow(shop)) {
    // 30 分表の全部に「表示の料金は通常時の料金」と期間。お知らせの期間も同じ
    const said = [...notes.filter((_, i) => normalNow(sections[i])).map((note) => note.split(NOTE_MARK).map((part) => SPAN_NOTE.exec(part.trim())).find(Boolean)),
      ...notice.map((sentence) => SPAN_ASK.exec(plain(sentence))).filter(Boolean)];
    if (!said.every((match) => match && span(match[1])) || new Set(spans.map(String)).size !== 1) return false;
  } else {
    const found = notice.map((sentence) => NOT_LISTED.exec(tilde(sentence))).filter(Boolean);
    // 同じ告知が 2 回書かれていてもよい。期間が違えば、どちらが正しいか決めない
    if (!found.length || !found.every((match) => span(match[1])) || new Set(spans.map(String)).size !== 1) return false;
  }
  const within = (text) => {
    const read = resolveRange(text.replace(/ /g, ''));
    return Boolean(read) && spans.some(([from, to]) => from <= read[0] && read[1] <= to);
  };
  const known = (sentence, from) => {
    const line = SPAN_LINES.map((pattern) => pattern.exec(sentence)).find(Boolean);
    if (line) return within(line[1]);
    const now = saysNow(shop) && [SPAN_NOTE, SPAN_ASK].map((pattern) => pattern.exec(sentence)).find(Boolean);
    if (now) return within(now[1]);
    if (saysNow(shop) && [NORMAL_NOW, ASK_SPAN_PRICE].some((pattern) => pattern.test(sentence))) return true;
    return NORMAL_LINES.some((pattern) => pattern.test(sentence)) || (from === 'notice' && SYSTEM_LINES.some((pattern) => pattern.test(sentence))) || readable(sentence);
  };
  const page = pageText(shop, joinLines, (note) => tilde(note).replace(DIFFERS_IN_SPAN, '\n'));
  // フリータイム・パックの注記の利用時間の文は、withoutOddWindows がその表を外す
  const windowTalk = (sentence, section) => Boolean(section) && !slotTable(section) && WINDOW_TALK.test(sentence);
  if (!page.every(({ from, section, sentences }) => sentences.every((sentence) => known(sentence, from) || windowTalk(sentence, section)))) return false;
  // 確かめた日が期間の中で、期間のすべての日を告知の期間が覆っている（通常の表を期間の日に出さない）
  const covered = (day) => periods.some((period) => period.from <= day && day <= period.to);
  return spans.some(([from, to]) => from <= refDay && refDay <= to)
    && spans.every(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i).every(covered));
}

// 「表示の料金は通常時の料金となっております」と注記にある表。30 分表の全部にあるときだけ、通常の料金と明記した店と読む
const normalNow = (section) => tilde(section.note).split(NOTE_MARK).some((part) => NORMAL_NOW.test(part.trim()));
const saysNow = (shop) => (shop.sections ?? []).some(slotTable) && (shop.sections ?? []).filter(slotTable).every(normalNow);
// 通常の料金と明記した表だけにした写し（明記の無い学生限定のパックなどは載せない）。外す表が無ければそのまま
export function normalSections(shop) {
  if (!saysNow(shop)) return shop;
  const sections = shop.sections.filter(normalNow);
  return sections.length === shop.sections.length ? shop : { ...shop, sections };
}

// ---- 期間の料金を店舗に聞く店 ----

const ASK_SPECIAL = /^特別料金は店舗までお問い?合わ?せをお願い(?:いた|致)します$/;
const SPECIAL_SPAN = new RegExp(`^${RANGE}まで、?年末(?:年始)?特別料金とさせていただきます$`);
const LISTED_SPAN = new RegExp(`^記載の料金は${RANGE}の料金となります$`);
const AFTER_ASK = new RegExp(`^(${DATE})以降は料金が異なりますので店舗までお問い?合わ?せください$`);
const WHOLE_SPAN = new RegExp(`^${RANGE}まで年末(?:年始)?料金となります$`);
const SPAN_ASK = new RegExp(`^${RANGE}上記期間中は、?年末年始特別料金でのご案内となっております$`);
const ASK_SPAN_PRICE = /^該当期間の料金につきましてはお気軽に店舗までお問い?合わ?せくださいませ$/;

const SPAN_NOTE = new RegExp(`^${RANGE}の期間中は、?年末年始特別料金でのご案内となります$`);
const ASK_KNOWN = [ASK_SPECIAL, AFTER_ASK, NORMAL_NOW, ASK_SPAN_PRICE, /^年末(?:年始)?特別料金のお知らせ$/];
// 「下記の期間・時間帯は通常料金です」「(期間)の 月曜日～木曜日:『終日』通常料金」。その日の金額は店ページの表で分かる
const NORMAL_HEAD = /^下記の期間・時間帯は通常料金です$/;
const NORMAL_DAYS = new RegExp(`^(?:${RANGE}の)?(?:[月火水木金土日]曜日(?:~[月火水木金土日]曜日)?:(?:昼時間帯|終日)通常料金)*$`);
// ダーツの表の注記にある、ダーツのパックの金額の一覧（カラオケの室料ではない）
const PLAN_NAME = String.raw`(?:\d時間パック|[昼夜]フリータイム)`;
const DARTS_LIST = new RegExp(`^(?:${PLAN_NAME}|${DAY_LIST}${YEN_LIST}${PLAN_NAME}?)$`);

// { span: [始まり, 終わり], why } か null。確かめた日の料金が店ページに無く、店舗に聞くよう書いてあるときだけ。
// ページの文と見出しを全部読めて、期間の金額・ほかの案内先・確かめた日から先の「通常料金の日」がどこにも無いこと
export function askedOutside(shop, refDay, { resolveRange, joinLines }) {
  const sections = shop.sections ?? [];
  if (!sections.length || !sections.every(plainLabels)) return null;
  const page = pageText(shop, joinLines);
  const sentences = page[0].sentences;
  const range = (match) => (match ? resolveRange(match[1].replace(/ /g, '')) : null);
  const matches = (pattern, list = sentences) => list.map((sentence) => pattern.exec(sentence)).filter(Boolean);
  // 同じ文が 2 回あってもよい。期間が違えば null
  const only = (pattern) => {
    const found = matches(pattern);
    return found.length && new Set(found.map((match) => String(range(match)))).size === 1 ? range(found[0]) : null;
  };
  const inside = (span) => span && span[0] <= refDay && refDay <= span[1];
  const answer = (span, whole, why) => (clear(whole) ? { span, why } : null);
  // ほかの文に、期間と食い違うこと・読めないことが無いか
  const clear = (span) => page.every(({ section, sentences: list }) => {
    const normal = list.filter((sentence) => NORMAL_HEAD.test(sentence) || NORMAL_DAYS.test(sentence));
    const days = normal.map((sentence) => NORMAL_DAYS.exec(sentence)).filter((match) => match?.[1]).map(range);
    // 夜の帯は翌朝まで続くので、終わりは確かめた日の前の日より前
    if (normal.length && (!days.length || !days.every((read) => read && read[1] < refDay - 1))) return false;
    return list.every((sentence) => {
      const said = [SPECIAL_SPAN, WHOLE_SPAN, SPAN_ASK, SPAN_NOTE].map((pattern) => pattern.exec(sentence)).find(Boolean);
      if (said) return String(range(said)) === String(span);
      return normal.includes(sentence) || ASK_KNOWN.some((pattern) => pattern.test(sentence)) || LISTED_SPAN.test(sentence)
        || (section && /ダーツ/.test(tilde(`${section.time} ${section.title}`)) && DARTS_LIST.test(sentence)) || readable(sentence);
    });
  });
  // 「(期間)まで、年末年始特別料金とさせていただきます」「特別料金は店舗までお問合せをお願い致します」
  const special = only(SPECIAL_SPAN);
  if (inside(special) && matches(ASK_SPECIAL).length) return answer(special, special, '特別料金は店舗に問い合わせと明記');
  // 「記載の料金は(期間)の料金」「(次の日)以降は料金が異なりますので店舗まで」
  const whole = only(WHOLE_SPAN);
  const listed = only(LISTED_SPAN);
  const after = [...new Set(matches(AFTER_ASK).map((match) => match[1]))];
  if (inside(whole) && listed && after.length === 1) {
    const next = resolveRange(`${after[0]}~${after[0]}`);
    if (next && next[0] === listed[1] + 1 && next[0] <= refDay) return answer([next[0], whole[1]], whole, '記載の料金の日より後は店舗に問い合わせと明記');
  }
  // 30 分表の全部に「表示の料金は通常時の料金」、お知らせに「(期間)は特別料金」「該当期間の料金は店舗まで」
  const asked = only(SPAN_ASK);
  if (inside(asked) && matches(ASK_SPAN_PRICE).length
    && page.filter(({ section }) => section && slotTable(section)).every(({ sentences: list }) => matches(NORMAL_NOW, list).length)) {
    return answer(asked, asked, '店ページの表は通常時の料金と明記');
  }
  return null;
}

// ---- フリータイム・パックの利用できる時間 ----

const POINT = String.raw`(?:翌日?朝?)?(?:\d{1,2}:\d{2}|\d{1,2}時(?!間)|OPEN|CLOSE|LAST|開店|閉店)`;
const START_AT = new RegExp(`(${POINT})(?:~|から|より)`, 'g');
const END_AT = new RegExp(`(?:~|から|より)(${POINT})|(${POINT})(?:まで(?!に)|迄)`, 'g');
const minuteOf = (text) => {
  if (/OPEN|開店/.test(text)) return 'OPEN';
  if (/CLOSE|LAST|閉店/.test(text)) return 'CLOSE';
  const [, hour, minute] = /(\d{1,2})(?::(\d{2}))?/.exec(text);
  return (Number(hour) * 60 + Number(minute ?? 0)) % 1440;
};
// 列見出し・題・注記に書いてある利用できる時間（「ご入室～最大5時間」「ご入室～21時まで」「24時からとなります」）が、読んだ時間帯と違うか。
// 日付のある文は告知の側（watchSentences）が見る。受付の時刻は readFixed が読む
function oddWindow(section, column) {
  const [from, to] = tilde(column.hours).split('~').map(minuteOf);
  const pack = /(\d+)時間パック/.exec(column.name)?.[1];
  const texts = [...(section.header ?? []).slice(1), section.title, section.note];
  const parts = texts.flatMap((text) => tilde(text).split(/[※【】()「」。●■◆◇□☆★♪、]/)).filter((part) => part && !/受付/.test(part) && !B.dateTokens(part).length);
  return parts.some((part) => {
    const starts = [...part.matchAll(START_AT)].map((match) => minuteOf(match[1]));
    const ends = [...part.matchAll(END_AT)].map((match) => minuteOf(match[1] ?? match[2]));
    const lengths = [...part.matchAll(/最大(\d+)時間|(\d+)時間まで/g)].map((match) => match[1] ?? match[2]);
    if (starts.some((start) => start !== from) || ends.some((end) => end !== to) || lengths.some((length) => length !== pack)) return true;
    // 入室からの時間を言うのに、終わりを読めない
    return /入室(?:~|から|より|後)/.test(part) && !ends.length && !lengths.length;
  });
}
// 利用できる時間が時間帯と違うフリータイム・パックを外した { base, dropped }。base は convertBigEcho の結果（同じ名前・時間帯・飲み物の表は一緒に外す）
export function withoutOddWindows(base, shop) {
  const keyOf = (name, hours, drink) => `${name}|${hours}|${drink ?? ''}`;
  const odd = new Set((shop.sections ?? []).flatMap((section) => (B.readFixed(section, true, false).columns ?? [])
    .filter((column, _, columns) => columns.some((other) => oddWindow(section, other))).map((column) => keyOf(column.name, column.hours, column.drinks.drink))));
  if (!odd.size) return { base, dropped: false };
  const keep = (tables) => (tables ?? []).map((table) => (table.band === 'フリータイム'
    ? { ...table, plans: table.plans.filter((plan) => !odd.has(keyOf(plan.name, plan.hours, plan.drink))) } : table))
    .filter((table) => table.band !== 'フリータイム' || table.plans.length);
  const solo = keep(base.solo);
  return { base: { ...base, regular: keep(base.regular), solo: solo.some((table) => table.plans.length) ? solo : [] }, dropped: true };
}

// ---- 昼と夜の表の間のすき間 ----

const clock = (text) => {
  const found = /^(\d{1,2}):(\d{2})$/.exec(text);
  return found ? Number(found[1]) * 60 + Number(found[2]) : null;
};
// その日に使う列の時間帯が、飲み物ごとに同じ並びで、重ならず、間だけが空いているか（空いた時間の金額は出さない）。
// all は店の日付つきの列の全部。日によって時間帯が違う店は、時刻の誤記かもしれないので使わない（ほかの日は 18:00 からの夜の表が、1 つだけ 23:00 から）
export function gapsBetween(columns, all) {
  if (new Set(all.map(({ hours }) => tilde(hours))).size !== 2) return false;
  const byDrink = new Map();
  for (const { hours, drinks } of columns) byDrink.set(drinks.drink, [...(byDrink.get(drinks.drink) ?? []), tilde(hours)]);
  const sets = [...byDrink.values()].map((list) => [...list].sort().join('|'));
  if (!sets.length || new Set(sets).size !== 1) return false;
  const bands = [...byDrink.values()][0].map((text) => text.split(/[~～]/));
  if (bands.length !== 2 || bands.some((band) => band.length !== 2)) return false;
  const day = bands.find(([from]) => from === '開店');
  const night = bands.find(([, to]) => to === '閉店');
  if (!day || !night || day === night) return false;
  const [end, start] = [clock(day[1]), clock(night[0])];
  return end !== null && start !== null && end < start;
}

// 名前にフリータイム・パックとある表のうち、v2 の読み方（readFixed）で 1 列も読めないものがあるか。読み方が「対象外」として
// 数えずに飛ばす形（「OPEN〜19:00 ３時間パック」など）も含める。あれば、載せていないプランがあることを行に書く。
// normalTables の 3 つの言い方がある店だけを見る（前からある店の行は変えない）。取った日が期間の中か外かでは変えない
export function omitsFixed(shop, readFixed, joinLines) {
  const notes = (shop.sections ?? []).map((section) => tilde(section.note));
  const stated = notes.every((note) => note.split(/[◆。]/).some((part) => SAYS_NORMAL.test(part.trim())))
    || notes.every((note) => DIFFERS_IN_SPAN.test(note))
    || sentencesFor(shop.notice, joinLines).some((sentence) => NOT_LISTED.test(tilde(sentence)));
  return stated && (shop.sections ?? []).some((section) => /フリータイム|パック/.test(`${section.heading} ${section.time} ${section.title}`.normalize('NFKC'))
    && !readFixed(section, true, false).columns?.length);
}
