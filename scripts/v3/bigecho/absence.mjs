// ビッグエコーの店ページに、期間中の室料の数字が無いと公式の文から言える店を見分ける（bigecho.mjs が呼ぶ。通信しない）。
//
// 決まり（schema/v3/SPEC.md 8 章の理由コードの意味を変えない）:
//   - 店ページの文を 1 文ずつ確かめ、すべての文が次のどれかのときだけ「数字なし」と言う。1 文でも外れれば何も言わない（null。今までの理由のまま）。
//       1. 決まった語（WORDS）だけでできた文。料金の期間・問い合わせ・ご了承など。日付のほかに数字は持てない
//       2. 室料の数字でも料金の案内先でもないと文で決まる、決まった文（HARMLESS。完全一致）
//       3. 料金に関わる語（PRICE_LIKE）も、ほかの場所への案内の語（POINTER。「こちら」「料金表」「ホームページ」など）も無い文
//   - contact_only にするのは、店舗に問い合わせるよう書いてある告知（isAsk）で、期間の始まりと終わりが読め、読んだ日が
//     始め〜終わりの翌日（夜の帯は翌朝まで）のときだけ。期間の前は period_no_table、後は notice_unclear（kan.mjs・maneki.mjs と同じ）。
//   - 問い合わせと書いていない告知・日付を読めない告知は、理由を変えない。detail の先頭に ABSENCE_MARK を付け、台帳
//     （scripts/price_ledger.py の ABSENCE_MARK）だけが「公式に数字なし」に数える。
//   - 表が残っている店は、表が通常期のものだと言えるときだけ: すべての表に「上記に記載の料金は、通常期の料金です」とある店と、
//     表が期間の始まりより前から変わっていない店（content_at）。
// 限界: 元データは店ページの文字だけで、リンク先・画像は記録していない。文字の無いリンクや画像に数字があっても分からない。
import * as B from '../../web/bigecho.js';

// 台帳が数える決まった形（この文字列で始まる detail だけ）。変えるときは scripts/price_ledger.py と同時に変える
export const ABSENCE_MARK = '公式に数字なし（店ページに料金表・室料の数字・ほかの場所への案内が無い）; ';
// 期間の終わりの翌日まで（kan.mjs の NOTICE_OVERNIGHT・maneki.mjs の ASK_OVERNIGHT と同じ）
const OVERNIGHT = 1;

// ---- 文に分ける ----

const DATE_WORD = String.raw`(?:翌年|(?:20\d{2})[年/])?\d{1,2}(?:月\d{1,2}日?|/\d{1,2}日?)(?:\([月火水木金土日](?:曜日?)?\))?`;
const DATE_RANGE_LINE = new RegExp(`^${DATE_WORD}(?:[~〜]|から)${DATE_WORD}(?:まで|迄)$`);
// 行の途中で折り返した文（「…の期間につきましては、」「ご料金、フリータイムや」）
const WRAPPED = /[、,]$|フリータイムや$/;
const SPLIT = /[\n。!♪※★☆◆◇■□●○〇◎▼▲♦]+/u;
const bare = (text) => text.replace(/〜/g, '~').replace(/[「」『』【】]/g, '').replace(/^[・*\-]+|[\-]+$/g, '');

// joinLines: bigecho.mjs の joinDateLines（日付だけの行をつなぐ）
export function sentencesFor(text, joinLines) {
  const lines = [];
  for (const line of joinLines(String(text ?? '')).split('\n').map(B.norm)) {
    if (!line) continue;
    const last = lines.at(-1);
    if (last !== undefined && (WRAPPED.test(last) || DATE_RANGE_LINE.test(bare(last)))) lines[lines.length - 1] += line;
    else lines.push(line);
  }
  return lines.join('\n').split(SPLIT).map(bare).filter(Boolean);
}

// ---- 決まった語だけでできた文 ----

const literal = (list) => list.split('|').map((word) => word.replace(/[()]/g, '\\$&'));
const WORDS = [
  DATE_WORD, '~', '、', '・', '(?:まで|迄)(?:の)?', 'から', 'の', 'は', 'を', 'が', 'に', 'で', 'や', 'より',
  ...literal('につきましては|につきまして|に関しましては|に関しまして|に関しては|については|なので|ので'),
  // 時期と料金。「通常」は下の決まった言い方だけ（「期間も通常料金です」を通さない）
  ...literal('年末年始|年末|冬季|冬期|特別|期間中|期間|ただいまの期間|下記の期間|料金期間|各種|一部|ご料金|料金詳細|料金|金額'),
  ...literal('フリータイム等|フリータイム|パック|プラン等|プラン|コース|など|30分|3時間|営業時間及び|営業時間|営業|年末年始ご料金'),
  ...literal('詳細|詳しい|詳しく|お知らせ|ご案内|重要な|誠に勝手ながら|誠に|勝手ながら'),
  // 通常の料金と違うと言う文
  ...literal('通常とは料金やプランが異なります|通常と料金やプランが異なります|通常時と料金が異なります|通常の料金とは異なります|通常料金とは異なります'),
  ...literal('通常のプラン料金|通常プランの料金|中の為、料金が通常期間中と異なる場合がございます|(|)'),
  // 述べ方
  '(?:と|に)(?:なります|なっております)', 'と(?:させて(?:いただきます|頂きます))', '(?:を)?(?:実施しております|実施ございます|も実施ございます)',
  '(?:を)?(?:運用|適用)させていただきます', '(?:へ|に|にて|を)?変更(?:させていただきます|いたします|しております|して|の場合がございます|ございます)',
  '(?:にて|での)?営業(?:いたします|致します|となります)', '(?:でのご案内|での営業|での)',
  // 問い合わせ先
  ...literal('店舗スタッフまたはお電話にて|店頭スタッフまたはお電話にて|店舗スタッフまで|当店のスタッフまで|スタッフまで|直接店舗に|店舗へ直接|店舗まで|店舗へ|店舗に|お店まで|直接'),
  'お?問い?合わ?せ(?:を)?(?:(?:ください|下さい)(?:ませ)?|お願い(?:いたします|致します|します))',
  'ご(?:連絡|確認)(?:を)?(?:(?:ください|下さい)(?:ませ)?|お願い(?:いたします|致します|します))', 'お聞き(?:ください|下さい)',
  // あいさつ
  '(?:予め|あらかじめ)?ご了承(?:ください|下さい)(?:ませ)?', '(?:予め|あらかじめ)?ご了承くださいますようお願いいたします', 'ご理解ご協力の程お願い申し上げます',
].map((source) => new RegExp(source, 'y'));

// 文の頭から語をつないで終わりまで行けるか（届いた位置だけを進める。後戻りしない）
export function onlyKnownWords(sentence) {
  const reached = new Set([0]);
  for (let at = 0; at < sentence.length; at += 1) {
    if (!reached.has(at)) continue;
    for (const word of WORDS) {
      word.lastIndex = at;
      if (word.test(sentence)) reached.add(word.lastIndex);
    }
  }
  return sentence.length > 0 && reached.has(sentence.length);
}

// 料金に関わる語と、数字が別の場所にあると読める語。どちらかがある文は、上の語だけの文か HARMLESS でなければ「数字なし」と言わない
export const PRICE_LIKE = /料|価格|金額|値段|プライス|ワンコイン|(?:30分|\d時間)\D{0,3}\d{2,}|(?:30分|時間)[、,: ]*[一二三四五六七八九百千]+(?:$|円)|円(?!滑)|¥|%|割|半額|OFF|オフ|無料|加算|増し|増額|プラス|\+|\d倍|(?<![\d:/])[1-9]\d{2,3}(?![\d:/年]|店舗)/i;
export const POINTER = /こちら|コチラ|メニュー(?:表|を|は)|別紙|別途|PDF|画像|写真|下記|以下|上記|前記|右記|左記|次の|記載|掲載|掲示|表|ページ|サイト|HP|WEB|URL|http|(?<!ド)リンク|一覧|ご覧|参照|チェック|ポスター|チラシ|ブログ|SNS|LINE|Twitter|インスタ|Instagram|Facebook|アプリ|QR|店頭|店内|クリック|タップ|添付|カレンダー|公式|詳細|詳し|ご?確認|ご案内の通り|案内図|→|⇒|➡|▶|►|☞|👇|👉|⬇|↓/iu;
// 完全一致。室料でない（飲食・景品・駐車・子ども）か、料金の案内先でないと、その文だけで決まるもの
const HARMLESS = [
  /^ドリンクバー料金税込\d+円$/, /^ソフトクリーム\+\d+円で食べ放題$/, /^アルコール飲み放題半額$|^18時までアルコール飲み放題半額$/,
  /^税込[\d,]+円以上のご利用で$/, /^駐車料金値引きサービス実施中$|^橋本駅前店限定駐車料金値引きサービス実施中$/, /^嬉しい無料駐車場完備$/,
  /^嬉しい家族割$/, /^保護者同伴で中学生まで室料無料$/, /^\(学得パックのみのご利用時は割引き対象外となります\)$/,
  /^\(詳細は各サービスのホームページをご覧ください\)$/, /^以下対象日は最終開始時間を$/, /^WEB予約またはお電話にて、お気軽にお問い合わせください$/,
  /^LINE友(?:だち|達)募集中$/, /^最新情報をLINEで配信中$/, /^LINE限定のお得な(?:クーポンも配信しています|情報をチェックしてください)$/,
  /^年末カウントダウン20\d{2}$/, /^グループ内に1名さまでも会員の方がおられると、皆さま会員料金です$/,
  /^以下のリンクから公式アカウントを友だち追加できます$/, /^ダーツ料金は、お一人様利用も同料金です$/,
];

// 料金の見出しだけが残る店（「30分単位料金表」「お一人様30分室料(税込)」）は通さない。取得（update_chain_prices.py）は 1 列だけの表と画像を
// 記録しないので、見出しの下に料金があったのかどうかを元データから決められない
export const TITLE_ONLY = /^(?:お一人様|お得な|大人気|平日|土日祝?日?|祝日?|MENU|メニュー|PRICE|LIST|通常|各種|30分|\d時間|単位|フリータイム|パック|パーティー|コース|プラン|室料|料金|価格|表|税込み?|[()・])+$/;
const isSafe = (sentence) => (onlyKnownWords(sentence) && !TITLE_ONLY.test(sentence)) || HARMLESS.some((pattern) => pattern.test(sentence))
  || (!TITLE_ONLY.test(sentence) && !PRICE_LIKE.test(sentence) && !POINTER.test(sentence));
// 期間の料金の告知（決まった語だけの文）
const isSeasonNotice = (sentence) => onlyKnownWords(sentence) && /料金/.test(sentence)
  && /年末|冬[季期]|特別|一部料金|異なり/.test(sentence);
const ASK = /(?:店舗|スタッフ|お店|お電話)[^、]*(?:問い?合わ?せ|ご連絡|ご確認|お聞き)/;
// 問い合わせの文と料金の文の間にあってよい文（ご了承・プランの変更）
const isFiller = (sentence) => onlyKnownWords(sentence) && /ご了承|^コース、プランなど変更/.test(sentence) && !ASK.test(sentence);

// 料金を店舗に聞くよう書いているか。「詳細は店舗まで」だけの文は、すぐ前の文（ご了承などを飛ばす）が料金の告知のときだけ
function asksShop(sentences) {
  return sentences.some((sentence, index) => {
    if (!onlyKnownWords(sentence) || !ASK.test(sentence)) return false;
    if (/料金|金額/.test(sentence)) return true;
    let before = index - 1;
    while (before >= 0 && isFiller(sentences[before])) before -= 1;
    return before >= 0 && isSeasonNotice(sentences[before]);
  });
}

// ---- 告知だけの店 ----

const NOW_NOTICE = /^ただいまの期間は年末年始料金を実施しております(?:。ご料金の詳細は、店舗へ直接お問い合わせください。?)?$/;

// 告知の文を確かめて { ask, spans: 期間 [[from, to]], undated: 日付を読めない告知がある, text } を返す。確かめられない文が 1 つでもあれば null
function readNotices(shop, announcements, { joinLines, resolveRange }) {
  const paragraphs = [shop.notice ?? '', ...(shop.price_notes ?? [])].map((text) => sentencesFor(text, joinLines));
  const sentences = paragraphs.flat();
  if (!sentences.every(isSafe)) return null;
  const season = sentences.find(isSeasonNotice);
  if (!season) return null;
  // 期間は、料金の告知の文にある始まりと終わりから読む（営業時間の日付などほかの文の日付は使わない）。文に日付が無い告知だけ、
  // 変換がその文に結び付けた期間（announcements.items）を使う
  const spans = new Map();
  let unread = false;
  for (const sentence of sentences.filter((text) => isSeasonNotice(text) && B.dateTokens(text).length)) {
    const span = resolveRange(sentence.replace(/翌年/g, ''));
    if (span) spans.set(span.join('|'), span);
    else unread = true;
  }
  if (!spans.size && !unread) for (const item of announcements.items) {
    if (item.kind !== 'range' || !Number.isFinite(item.from) || !Number.isFinite(item.to)) continue;
    if (sentencesFor(item.text, (text) => text).some(isSeasonNotice)) spans.set(`${item.from}|${item.to}`, [item.from, item.to]);
  }
  // 「ただいまの期間は…」は日付が無いだけで、ほかの告知の期間と食い違わない
  const undated = unread || announcements.undatable.some((text) => !NOW_NOTICE.test(bare(text)));
  return { ask: paragraphs.some(asksShop), spans: [...spans.values()], undated, text: season };
}

const place = ([from, to], refDay) => (refDay < from ? 'before' : refDay > to + OVERNIGHT ? 'after' : 'inside');

// 料金表の無い店。{ reason, detail } か null（今までの理由のまま）。label は今までの detail
export function absenceWithoutTables(shop, announcements, refDay, { joinLines, isoOf, resolveRange }) {
  if ((shop.sections ?? []).length) return null;
  const read = readNotices(shop, announcements, { joinLines, resolveRange });
  if (!read) return null;
  const undatable = () => ({ reason: 'period_undatable', detail: `${ABSENCE_MARK}${announcements.undatable[0]}` });
  if (read.undated || !read.spans.length) return announcements.undatable.length ? undatable() : null;
  // 違う期間が 2 つある告知は、どちらが正しいか決めない
  if (read.spans.length > 1) return null;
  const span = `${isoOf(read.spans[0][0])}〜${isoOf(read.spans[0][1])}`;
  const where = place(read.spans[0], refDay);
  if (where === 'after') return { reason: 'notice_unclear', detail: `店ページは、期間（${span}）の終わった告知だけで、料金表がありません` };
  if (where === 'before') return { reason: 'period_no_table', detail: `店ページは告知だけで、料金表がありません（期間の前。${span}）: ${read.text}` };
  if (read.ask) return { reason: 'contact_only', detail: `店ページの告知: ${span} の料金は店舗に問い合わせ: ${read.text}` };
  return { reason: 'period_no_table', detail: `${ABSENCE_MARK}${span}: ${read.text}` };
}

// ---- 表が残っている店 ----

const SEASON_IN_TABLE = /特別|年末|年始|冬[季期]|繁忙|期間|お正月/;
const NORMAL_TABLE = /上記に記載の料金は、?通常期の料金です(?:。|$)/;
const NORMAL_PLANS = '各プランの料金は、通常期の料金です';
// 料金の体系の告知の料金の書き方。「加算」は額が書かれていない。加算の無いものは表の数字で決まる日なので、読んだ日から先に残っていれば使わない
const ADDED = /^(?:(?:平日|週末)料金\+加算|特別料金\(週末料金\+加算(?:\((?:小|大)\))?\))$/;
const PLAIN = /^(?:平日|週末|通常)料金$/;
const DAY_WORDS = /^(?:月~木|金|土|日|祝|金曜昼|金曜夜|・)+:$/;
const SYSTEM_ASK = '料金など詳細につきましては、店舗までお問い合わせください';
export const SYSTEM_NOTE = /^多くのお客様にご利用いただけるよう、(?:フリータイムを未実施にするなど、料金プランを変更する場合がございます|フリータイムのご利用を制限する場合がございます|期間中はフリータイムは実施しておりません)$/;
const HOURS_LINE = new RegExp(String.raw`^${DATE_WORD}(?:\(元日\))?(?:[~・]${DATE_WORD})?\d{1,2}:\d{2}~\d{1,2}:\d{2}$`);

// 【年末年始の料金体系変更】の告知を読む。読んだ日（の前の晩）から先の料金がすべて「加算」（額なし）で、問い合わせるよう書いた店だけ [from, to]
function surchargeSpan(notice, refDay, resolveRange) {
  const lines = String(notice).split('\n').map((line) => B.norm(line).replace(/〜/g, '~')).filter(Boolean);
  const start = lines.indexOf('【年末年始の料金体系変更】');
  if (start < 0) return null;
  const whole = /^期間:(.+)$/.exec(lines[start + 1] ?? '');
  const span = whole && resolveRange(whole[1]);
  if (!span) return null;
  const blocks = [];
  let at = start + 2;
  for (; at < lines.length && !lines[at].startsWith('多くのお客様に'); at += 1) {
    const line = lines[at];
    const range = line.startsWith('・') ? resolveRange(line.slice(1)) : null;
    if (range) {
      blocks.push({ range, prices: [] });
      continue;
    }
    const price = /^(.*?)【([^【】]+)】$/.exec(line);
    const days = price ? price[1] : line;
    if (!blocks.length || (days && !DAY_WORDS.test(days))) return null;
    if (price && !ADDED.test(price[2]) && !PLAIN.test(price[2])) return null;
    if (price) blocks.at(-1).prices.push(price[2]);
  }
  // 期間のすべての日がちょうど 1 つの行にあること
  let next = span[0];
  for (const { range, prices } of blocks) {
    if (range[0] !== next || !prices.length) return null;
    next = range[1] + 1;
  }
  if (next !== span[1] + 1) return null;
  if (blocks.some(({ range, prices }) => range[1] >= refDay - OVERNIGHT && !prices.every((price) => ADDED.test(price)))) return null;
  const rest = lines.slice(at).join('\n').split(SPLIT).filter(Boolean);
  if (!SYSTEM_NOTE.test(rest[0] ?? '') || rest[1] !== SYSTEM_ASK) return null;
  const others = [...lines.slice(0, start), ...rest.slice(2)].map(bare).filter(Boolean);
  return others.every((line) => line === '年末年始の営業時間変更' || HOURS_LINE.test(line) || isSafe(line)) ? span : null;
}

// 期間の中で取った、日付の無い表が残っている店。{ reason: 'contact_only', detail } か null
//   contentDay: 料金の表が最後に変わった日（日の番号。分からなければ null）
export function absenceWithTables(shop, announcements, refDay, { joinLines, isoOf, resolveRange, contentDay }) {
  const sections = shop.sections ?? [];
  if (!sections.length || announcements.undatable.length) return null;
  const answer = ([from, to], why) => ({ reason: 'contact_only', detail: `店ページの告知: ${isoOf(from)}〜${isoOf(to)} の料金は店舗に問い合わせ（${why}）` });
  const inside = (span) => span[0] <= refDay && refDay <= span[1];
  // 1. すべての表に「通常期の料金です」と書いてある店
  if (sections.every((section) => NORMAL_TABLE.test(B.norm(section.note)))) {
    if (!(shop.price_notes ?? []).every((text) => bare(B.norm(text)).replace(/。$/, '') === NORMAL_PLANS)) return null;
    const span = surchargeSpan(shop.notice, refDay, resolveRange);
    // 表の注記にある期間が告知と違えば使わない
    if (!span || !inside(span) || announcements.items.some((item) => /料金体系】となります/.test(item.text) && (item.from !== span[0] || item.to !== span[1]))) return null;
    return answer(span, '店ページの表は通常期の料金と明記');
  }
  // 2. 表が期間の始まりより前から変わっていない店。表には時期の語も日付も無いこと
  const read = readNotices(shop, announcements, { joinLines, resolveRange });
  if (!read?.ask || read.undated || read.spans.length !== 1 || !inside(read.spans[0])) return null;
  if (contentDay === null || contentDay >= read.spans[0][0]) return null;
  if (sections.some((section) => SEASON_IN_TABLE.test(B.norm(B.sectionParagraph(section)))
    || B.sentencesOf(B.sectionParagraph(section)).some((sentence) => B.dateTokens(sentence).length))) return null;
  return answer(read.spans[0], '店ページの表は期間の前から同じ');
}

// ---- 閉店 ----

const CLOSED = /^(?:この度、?)?当店は、?(20\d{2})年(\d{1,2})月(\d{1,2})日(?:\(([月火水木金土日])\))?を?(?:もって|もちまして)、?閉店(?:させていただく運びとなりました|(?:いた|致)しました|しました|(?:いた|致)します|させていただきます|となります)$/;
// 閉めたままか分からない言い方（一時の休み・改装・また開いた）。移転の予定だけの文は、この場所の店が閉まったことを変えない
const NOT_CLOSED = /一時|休業|休館|改装|リニューアル|改修|工事|再開|再オープン|延期|撤回|中止|(?:移転|新規|グランド)?(?:OPEN|オープン)(?:いた|致)?しました/i;

// 閉店の日（日の番号）か null。表も営業時間も無い店の告知に、年のある日付で「当店は…閉店」とあり、その日を過ぎているときだけ
export function closedDay(shop, refDay, { dayOf }) {
  if ((shop.sections ?? []).length || B.norm(shop.hours) || (shop.price_notes ?? []).length) return null;
  const sentences = B.sentencesOf(shop.notice);
  if (sentences.some((sentence) => NOT_CLOSED.test(sentence))) return null;
  const found = sentences.map((sentence) => CLOSED.exec(sentence)).filter(Boolean);
  if (found.length !== 1) return null;
  const [, y, m, d, weekday] = found[0];
  const day = dayOf(Number(y), Number(m), Number(d));
  if (day === null || (weekday && '木金土日月火水'[((day % 7) + 7) % 7] !== weekday)) return null;
  return day < refDay ? day : null;
}
