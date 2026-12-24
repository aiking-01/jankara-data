// ビッグエコー: 日付の無い時刻の行（お知らせ・料金欄の見出し・表の注記）の書き方をそろえ、「店の営業時間の話でない」と決まった形で言えるかを見る
// （edges.mjs の bandEdges が呼ぶ。通信しない）。
//
// 決まり: 時刻のある行は、店の開店・閉店として読むか（edges.mjs の hoursLine・saidWhole）、下の形で店の時刻でないと言えるか、どちらでもなければ
// 読めない行（band-edge）として店の帯を使わない。知らない言い方を黙って捨てると、閉まっている時間に金額が残る。
// 店の id は見ない。OFFICIAL は公式のページに実際にあった文で、数字のほかは完全一致。言い換えは読まない。
const S = String.raw;
const T = S`翌?朝?\d{1,2}:\d{2}`;

// ---- 書き方をそろえる ----

const DIGIT = '一二三四五六七八九';
const HOUR_WORD = new RegExp(S`([${DIGIT}]?十[${DIGIT}]?|[${DIGIT}])時(?=半|\d|から|より|まで|迄|に|~|-|閉|開|オープン|OPEN|CLOSE|$)`, 'gi');
const numberOf = (word) => {
  const [tens, ones] = word.includes('十') ? word.split('十') : [null, word];
  return (tens === null ? 0 : (DIGIT.indexOf(tens || '一') + 1) * 10) + (ones ? DIGIT.indexOf(ones) + 1 : 0);
};
// 漢数字の時刻・正午・零時。時刻の「時」を「:00」にする前に掛ける
export const kanjiClocks = (text) => String(text ?? '').normalize('NFKC').replace(/[^\S\n]+/g, ' ').replace(HOUR_WORD, (_, word) => `${numberOf(word)}時`).replace(/正午/g, '12:00').replace(/零時/g, '0時');

const EDGE_WORD = '(?:OPEN|CLOSE|オープン|開店|閉店)';
const AFTER_WORD = '(?<=^|[^A-Z]|OPEN|CLOSED?|LAST)'; // 「OPEN PM1:00」（空白を除くとつながる）
const NO_LETTER = '(?!(?!OPEN|CLOSE|LAST)[A-Z]|\\d)';
const LAST_CALL = S`(?:L\.?O\.?|LASTORDER|ラストオーダー|最終受付|最終入[店室])(?:時間)?[は:]?${T}(?:まで|迄)?`;
const glue = (before, text) => (/\d/.test(before) ? `${before}、${text}` : before + text); // 「10:00PM11:00」の数字をつなげない
// 時刻の書き方をそろえた文（edges.mjs の clocks の結果）の、AM・PM・夜 11 時・矢印と長い横線・LAST・CLOSED をそろえる。受付の終わり（L.O.）は店の開店・閉店ではないので外す
export function evenClocks(z) {
  const minutes = (h, m) => `${h}:${m}`;
  const night = (h) => (h === 12 ? 24 : h > 4 && h < 12 ? h + 12 : h);
  return z.replace(/A\.M\.?/gi, 'AM').replace(/P\.M\.?/gi, 'PM').replace(/午前の?/g, 'AM').replace(/午後の?/g, 'PM')
    .replace(new RegExp(S`${AFTER_WORD}([AP]M):?(\d{1,2})(?![\d:])`, 'gi'), '$1$2:00').replace(new RegExp(S`(?<![\d:])(\d{1,2})([AP]M)${NO_LETTER}`, 'gi'), '$1:00$2')
    .replace(new RegExp(S`(?<![\d:])(\d{1,2}):(\d{2})([AP]M)${NO_LETTER}`, 'gi'), (_, h, m, half) => half.toUpperCase() + minutes(h, m))
    .replace(new RegExp(S`(.?)${AFTER_WORD}PM:?(\d{1,2}):(\d{2})`, 'gi'), (_, before, h, m) => glue(before, minutes(Number(h) % 12 + 12, m)))
    .replace(/(.?)(?:(?<!深)夜|晩|夕方?)の?(\d{1,2}):(\d{2})/g, (_, before, h, m) => glue(before, (Number(h) < 5 ? '翌' : '') + minutes(night(Number(h)), m)))
    .replace(/深夜の?(9|1[0-2]):(\d{2})/g, (_, h, m) => minutes(night(Number(h)), m)).replace(/昼の?([1-5]):(\d{2})/g, (_, h, m) => minutes(Number(h) + 12, m))
    .replace(new RegExp(S`\(${LAST_CALL}\)|(?<![A-Z])${LAST_CALL}|(?<![~\-\d:])\d{1,2}:\d{2}(?:が|まで)?(?:最終受付|ラストオーダー|L\.?O\.?(?![A-Z]))`, 'gi'), '')
    .replace(/(?<![A-Z])CLOSED(?![A-Z])/gi, 'CLOSE').replace(/クローズ/g, '閉店').replace(/(?<![A-Z])LAST(?![A-Z])/gi, 'CLOSE').replace(/ラスト(?!オーダー)/g, 'CLOSE')
    .replace(new RegExp(S`(?:(?<=\d|OPEN|オープン|開店)[\u2010-\u2015\u2212\u2500\u2501ー\-]+>?|(?<=\d)[→⇒➡➔➜⇨►▶>]+\uFE0F?)(?=翌|朝|深夜|\d|[AP]M|CLOSE|閉店)`, 'gi'), '~')
    // 「12-24」だけの行、「CLOSE 24」「OPEN 10～CLOSE 24」
    .replace(/^(\d{1,2})[~-](\d{1,2})$/, '$1:00~$2:00')
    .replace(new RegExp(S`(${EDGE_WORD}[:~]?)(\d{1,2})(?=$|[~\-/()、,・!]|${EDGE_WORD}|まで|から)`, 'gi'), '$1$2:00').replace(new RegExp(S`(?<=^|[~、,(])(\d{1,2})(?=${EDGE_WORD})`, 'gi'), '$1:00');
}

// 終わりの時刻が朝か夜か決まらないか（「CLOSE 11:00」「10:00～12:00」）。next: 翌・朝・深夜・AM の語。latest: 営業時間の欄のいちばん遅い閉店（分）
export const vagueClose = (next, h, latest) => !next && (Number(h) === 12 || (Number(h) < 12 && Number(h) * 60 + 1440 > latest));
// 始まりの時刻が朝か昼か決まらないか（「OPEN 1:00」）
export const vagueOpen = (h) => Number(h) < 5;

// ---- 店の営業時間の話でない行 ----

const PLAN_WORD = /パック|フリータイム|プラン|コース|ランチ|ハッピーアワー/;
const PLAN_NAME = /(?:パック|フリータイム|プラン|コース|ランチ(?:タイム)?|ハッピーアワー)$/;
const DAYS = S`(?:(?:[月火水木金土日](?:曜日?)?|祝日|祝前日?|祝|平日|週末|全日|毎日)[~・、]?)+`;
// 公式のページにあった文。飲食の提供・持ち込みの時刻、プランの名前か割引と一緒に書いた時刻、料金の時刻（文の確認が見る）
const OFFICIAL = [
  S`平日の${T}まではフライヤーを使用する食べ物につきましては`, S`OPEN~${T}までは、フライヤーを使用しないメニューのみ提供になります`, S`${DAYS}は${T}~${T}までフードの提供を行っておりませんのでご了承くださいませ`,
  S`フードメニューの提供は${T}からとさせていただきます`, S`${T}よりフード・ドリンク持ち込みOK`,
  S`${T}~${T}は\d+円ランチ実施中です`, S`週末\(土日\)${T}~${T}早得歌い放題プラン`, S`平日夜フリータイムが${T}~開始`, S`${T}~${T}まで(?:ロング)?フリータイム`, S`${T}~${T}夕方フリータイム`,
  S`昼フリータイムが${T}までご利用いただけるようになりました`, S`学割フリータイム平日${T}~週末${T}~実施中`, S`平日夕方、${T}~${T}(?:まで|迄)の受付で`, S`OPEN~${T}ソフトドリンク飲み放題付き`,
  S`OPEN~${T}\d時間パック`, S`OPEN~${T}\(土日祝は${T}(?:まで|迄)\)おはカラフリータイム`,
  S`(?:\d{1,2}日\([月火水木金土日]\)まで)?月~木限定で、${T}より\d時間\(\d+円\)からご利用可能な学生放課後大満足パックフライドポテト・クランチポテト食べ放題も開催しております`,
  S`期間中、平日${T}以降は週末料金でのご案内となります`, S`${T}までのご利用開始で(?:コース代金から)?早割り?\d+%OFF`, S`${DAYS}は${T}~${T}までフリータイム実施中(?:\(最大\d+時間利用可能!?\))?`, S`${DAYS}の${T}までの入室で利用可能`,
  S`特別料金期間も${T}まではどなたでもドリンクバー無料`, S`${T}以降の夜営業から閉店までのフリータイムはご利用頂けます`, S`OPEN~${T}(?:まで|迄)おひとり様\d+円(?:\(税込\))?`, S`システム仕様により全日${T}~${T}通常の受付と異なる場合も御座います`,
].map((source) => new RegExp(S`^${source}$`));
// すぐ前の 4 行までにプランの名前があるときだけの文（受付の時刻と値段）
const UNDER_PLAN = [S`OPEN~${T}まで受付`, S`受付OPEN~${T}までの入室`, S`OPEN~${T}まで\d+円`].map((source) => new RegExp(S`^${source}$`));
const PLAN_START = /最終開始時間を?$/; // 「パーティーコースの最終開始時間を」の次の行の「18時まで」
const BARE_RANGE = new RegExp(S`^(?:${DAYS}は?)?(?:${T}|OPEN)~(?:${T}|CLOSE)(?:まで|迄)?$`);
const bare = (z) => z.replace(/[【】「」『』♪♬!★☆◆■<>\s]/g, '').replace(/^[・※]+|。$/g, '');

// 料金欄の見出しの時間帯（「18:00~CLOSE」）。表の時間帯と同じ名前かを比べる
export const spanName = (z) => new RegExp(S`(?:OPEN|${T})~(?:CLOSE|${T})`).exec(z)?.[0].replace(/[翌朝]/g, '') ?? null;
// 料金欄の見出しが、プランの名前と一緒に書いた時間（「昼3時間パック(OPEN~20:00)」）か
export const planHeading = (z) => PLAN_WORD.test(z) && !/営業|閉店|開店|オープン/.test(z);

// z: 書き方をそろえた行。before: 前の行（近い順）、after: 次の行（どちらも空白を除いた文）
export function notShopHours(z, before, after) {
  const line = bare(z);
  const [last = ''] = before.map(bare);
  return OFFICIAL.some((pattern) => pattern.test(line))
    || (UNDER_PLAN.some((pattern) => pattern.test(line)) && before.slice(0, 4).some((text) => PLAN_WORD.test(text)))
    || (PLAN_START.test(last) && new RegExp(S`^${T}(?:まで|迄)?$`).test(line))
    || (PLAN_NAME.test(last) && !/営業|閉店|開店|\d:\d/.test(last) && BARE_RANGE.test(line))
    || (new RegExp(S`^${T}以降$`).test(line) && /^飲食物持ち込み利用OK/.test(bare(after ?? '')));
}

// 前の行が、時刻の行を店の全部の日の話と言えなくする見出しか: 'season'（時期・月）・'plan'（催し・プラン・割引）・null
const SEASON = /年末|年始|正月|連休|期間|祝日|年越|カウントダウン|繁忙|ハロウィン|お盆|GW|ゴールデンウィーク|(?<!\d)\d{1,2}月/;
const EVENT = /イベント|コラボ|キャンペーン|フェア|感謝祭|貸し?切|限定|お得|実施中|開催|割引?|モーニング|タイム|カラ(?!オケ)|受付|対象/;
export const headingKind = (text) => (SEASON.test(text) ? 'season' : PLAN_WORD.test(text) || EVENT.test(text) ? 'plan' : null);
