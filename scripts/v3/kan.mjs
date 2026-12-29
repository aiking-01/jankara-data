// カラオケ館の v3 変換。source/ocr.json の「2 回一致した」OCR の読み取りから build/v3/kan.jsonl を作る。
// 実行: node scripts/v3/kan.mjs [--today YYYY-MM-DD] [--source source/ocr.json] [--out build/v3/kan.jsonl] [--last-seen 店ごとの確認日時.json]
//
// 方針（jankara/docs/report/06-integrated-design.md、schema/v3/SPEC.md）
// - 料金を推測しない。読めないものは "?" か、店ごと unknown。誤った金額を出すより出さない。
// - OCR の 2 回一致は緩めない。金額・時間帯・曜日・区分・注記の読みが 2 回で完全に同じときだけ使う。
//   飲み物の見出しをどの列に掛けるか（表示用の drink_for とコース）は、2 回が同じ読みのときだけ使い、違えば「不明」に落とす。
// - v2（scripts/web/ocr.js と convert.mjs、build/kan.json）の読み方は変えない（2026-12-10 に、公式の店ページの確かめ kanPageProblem を
//   ocr.js に足した。v3 も同じ関数を呼ぶ。2026-12-20 に、番号 0 でない画像は配らない tab-image を足した）。ocr.js が公開している関数（convertKanShop・kanPageProblem・withoutPeriods）はそのまま呼び、
//   公開していない部品（正規表現など）は、読み方を同じにするためにここへ写してある。ocr.js の読み方を変えたら、ここも見直す。
// - v2 が読める店は、v3 でも同じ金額で読める（試験で v2 の金額と突き合わせる）。v2 が読めなかった形のうち、v3 の形で表せるものだけを足す。
// - 出力は、元データ（OCR の読み取りと、その画像が今の画像だと確かめた日 kanLastSeen）と、変換する時刻 now だけで決まる。
//   now（UNIX 秒）は、公式の店ページを確かめた記録（page.checked_at）の古さ（14 日）を見る基準で、同じ元データでも 14 日たつと店が
//   不明に変わる。画像の中の期間の告知（withoutPeriods）が終わったか・年の無い日付の年は、変換する日（today）ではなく確かめた日を
//   基準に読む（期間が終わっても、確かめ直すまで店は unknown のまま）。today を使うのは、確かめた日も元データの updated_at も無いときの
//   代わりだけ。コマンドは --today を与えても now は実際の時刻のまま（today は読む日の代わりにしか効かない）。
//
// v3 で足したもの
// 1. 「1ドリンク制 or ドリンクバー+¥N」を 2 つのコース（1ドリンク制 / ドリンクバー付き）にする。ドリンクバーの料金 N は
//    fees の course（1 人 1 回、コースがドリンクバー付きで、追加料金の掛かる列の区分のとき）。追加料金の掛かる区分が
//    別の時間帯で「ドリンクバー付」（込み）なら、時間帯で分けて書けないのでコースにしない。
// 2. 「別途ドリンクバー¥N をご注文」（朝の時間帯で必須）は、その時間帯をドリンクバー付きのコースだけにして、同じ fees を掛ける。
// 3. 「ひとりカラオケ +¥N」: 時間帯・曜日・区分が分かる注記は、1 名様の表（schedule.solo）に足した金額で表す。
//    全時間帯・全曜日・全区分に掛かる注記だけ fees の solo_extra（1 人のとき 1 単位ごと）。時間帯のない注記や、読めない上乗せの文は、
//    1 名様だけを不明（schedule.solo の base が "?"）にして、2 名以上の金額は出す。
// 4. 学生・シニアの列の「0円 120分 延長30分…」（平日の学生向けの別のプラン）や空のセルは、その列だけ "?"。
// 5. 学生・シニアの列の検算（平日が土日祝より高くない、会員の 1/4 から 一般の 1.5 倍の間）。合わなければ店ごと unknown。
// 6. 2026-12 の集中開発で足した表の形（どれも v2 では店ごと読めなかった形。2 回の一致・検算・7 曜日の確かめはそのまま）:
//    金額の行の片側だけの余分な空のセル（fit）、「学生|会員|学生|会員」で金額が 3 つの行、曜日の欄に付いた 1 つ目の金額、
//    時間帯・見出し・区分が 3 行に分かれた見出し、見出しの下の時間帯だけの行、飲み物の条件だけの知らない見出し（列に掛けない）、
//    区分の行の下の 1 セルの飲み物の見出し（列に掛けない）、「ドリンクバー付学生」のように 1 セルに入った見出しと区分、
//    朝の表の「ドリンクバー付」の下だけの「学生」、帯の後ろの「土・日・祝(9:00~18:00)」（広いだけ）、
//    ダーツのフリータイムの注記、学生が 3 時間パックと同料金になる日の注記（学生の列を "?"）。
//    資料: jankara/docs/_work/intensive/chain-kan-ocr.md
// 7. 30 分料金のタブの告知の画像（2026-12-20。ocr/plan.py はタブが見せている画像を読む）: 2 回の読み取りが、どちらも決まった 1 文
//    「〜までの料金につきましては、店舗に直接お問い合わせください。」だけ（読み取りの最初か最後の、許す形のマスコットの絵の区画は外す）で期間が同じなら、画像を確かめた日が期間の中のとき contact_only、
//    前は period_no_table、後は notice_unclear（readNotice・noticeRow。scripts/v3/POLICIES.md 2.5）。金額を出すのは番号 0 の画像の料金表だけで、
//    番号 0 でない画像の料金表は期間用の表かもしれないので notice_unclear（tab-table）。ocr.js から kanReadImage・periodDays も呼ぶ

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convertKanShop, kanPageProblem, kanReadImage, kanTabSolo, kanTabText, periodDays, todayJst, withoutPeriods } from '../web/ocr.js';
import { CUSTOMERS, dedupeTables, jstDate, labelToDays, parseWindow, unknownOrder, writeLines } from './lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NAME = 'kan';

const MAX_SLOT_PRICE = 1500;
const DAY_SECONDS = 86400;
const STALE_DAYS = 14;
// ocr.js の LEGACY_*（確かめた記録がまだない店は、2026-11-25 22:10 UTC の実行で確かめたとみなす。12-10 に切れる）
const LEGACY_VERIFIED_AT = Date.UTC(2026, 10, 25, 22, 10) / 1000;
const LEGACY_UNCHECKED = new Set(['123', '167', '205', '24', '63', '84']);
const UNKNOWN_DRINK = 'ドリンク条件は公式の表で確認';
const COURSE_ONE = '1ドリンク制';
const COURSE_BAR = 'ドリンクバー付き';
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// ---- 文字（ocr.js と同じ） ----

const norm = (text) => (text ?? '').normalize('NFKC').replace(/\s+/g, '');
const PICTURE = /<[a-z][^>]*?\s(?:alt|title|aria-label)=(?:"([^"]*)"|'([^']*)')[^>]*>|<img\b[^>]*>/gi;
const pictureOf = (html) => html.replace(PICTURE, (tag, double, single) => `${tag} 〔画像:${(double ?? single ?? '').replace(/[〔〕<>]/g, '')}〕 `);
const textOf = (html) => pictureOf(html).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');

// <table> を行ごとのセルの配列にする（ocr.js の tablesOf に colspan を足したもの）
export function tablesOf(html) {
  return [...html.matchAll(/<table>([\s\S]*?)<\/table>/g)].map((table) => [...table[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
    .map((row) => [...row[1].matchAll(/<(t[hd])([^>]*)>([\s\S]*?)<\/t[hd]>/g)]
      .map((cell) => ({ head: cell[1] === 'th', rowspan: /rowspan/.test(cell[2]), text: norm(textOf(cell[0])) }))));
}

function strayInTable(html) {
  return [...html.matchAll(/<table>([\s\S]*?)<\/table>/g)].some(([, inner]) =>
    norm(textOf(inner.replace(/<(th|td)(?:\s[^>]*)?>[\s\S]*?<\/t[hd]>/g, ''))) !== ''
    || (inner.match(/<tr\b/g) ?? []).length !== (inner.match(/<tr>/g) ?? []).length);
}

// ---- 読み取りの部品（ocr.js から写したもの） ----

const RANGE = /^(\d{1,2}:\d{2})~(\d{1,2}:\d{2})/;
const KAN_PRICE = /^¥(\d{1,3}(?:,\d{3})?)$/;
const TAXED_PRICE = /^¥(\d{1,3}(?:,\d{3})?)\(税込¥(\d{1,3}(?:,\d{3})?)\)$/;
// 列の見出し → アプリの区分
const KAN_CUSTOMER = {
  学生: ['学生会員', '学生'],
  '学生・シニア': ['学生会員', '学生', 'シニア'],
  学生シニア: ['学生会員', '学生', 'シニア'],
  シニア: ['シニア'],
  会員: ['会員'],
  '会員・シニア': ['会員', 'シニア'],
  一般: ['一般'],
};
const customerOf = (name) => (Object.hasOwn(KAN_CUSTOMER, name) ? KAN_CUSTOMER[name] : null);
const isStudentColumn = (name) => ['学生', '学生・シニア', '学生シニア', 'シニア'].includes(name);
const DAY_LABEL = /^(?:全日|[月火水木金土日祝前・~]+)$/;
const DRINK_HEAD = /^(?:ドリンクバー付|ソフトドリンク飲み放題|(?:ドリンクバー付)?1ドリンク制(?:or(?:ドリンクバー|ソフトドリンク飲み放題)(?:\+¥\d{3}(?:\(税込¥\d{3}\))?|付))?)$/;
// 飲み物の条件だけを書いた、DRINK_HEAD にない見出し（「1ドリンク制(月~木ドリンクバー付)」「ドリンクバー+アルコール11種飲み放題」
// 「1ドリンク制orドリンクバー+¥660(土・日・祝ドリンクバー+¥660)」など）。飲み物の語・or・+・ドリンクバーの金額と、括弧の中の曜日・学生だけでできていること。
// 人数割引（名様・円引）・時間（分）・室料などの語があれば当たらない（店ごと読まない）。どの列にどう掛かるか決められないので、
// その表の飲み物の見出しは列に掛けない（headOf の kind が null → attributeHeads・leadAttrs が全部 null）
const DRINK_WORD = '(?:1ドリンク制|ソフトドリンク飲み放題|ソフトドリンク|ドリンクバー|アルコールバー|アルコール(?:\\d{1,2}種)?飲み放題|アルコール|ソフトクリーム(?:食べ放題)?|飲み放題)';
const DRINK_PART = String.raw`(?:${DRINK_WORD}|付き?|\[?or\]?|\+|[・&]|¥\d{3}(?:\(税込¥\d{3}\))?)`;
const DRINK_ONLY = new RegExp(String.raw`^(?:${DRINK_PART}|\((?:${DRINK_PART}|[月火水木金土日祝前~]|学生|シニア|は)+\))+$`);
const isDrinkOnly = (text) => text.length <= 60 && /ドリンク|アルコール/.test(text) && DRINK_ONLY.test(text);
const isDrinkHead = (text) => text === '' || DRINK_HEAD.test(text) || isDrinkOnly(text);
// 1 つのセルに入った見出しと区分（「ドリンクバー付学生」「1ドリンク制会員」）。分けられなければ null
function splitHead(text) {
  const match = /^(.+?)(学生・シニア|学生シニア|学生|シニア|会員・シニア|会員|一般)$/.exec(text);
  return match && DRINK_HEAD.test(match[1]) ? { head: { text: match[1] }, name: { text: match[2] } } : null;
}

const BAR_ONLY = /★?(\d{1,2}:\d{2})~(\d{1,2}:\d{2})まで(?:は)?、?ドリンクバーのみの営業となります。?/g;
const REQUIRED_WORD = /別途(?:ドリンクバー|ソフトドリンク飲み放題)/;

const YEN = String.raw`¥\d{3}(?:\(税込¥\d{3}\))?`;
const DAYS_WORD = '(?:月~金|月~木|日~木・祝|金・土・祝前日|金・土・日|土・日・祝)';
const STUDENT_DRINK = String.raw`但し、?(?:1ドリンク制、もしくは)?(?:${DAYS_WORD}?\+?${YEN}、?)+で(?:ドリンクバー|ソフトドリンク飲み放題)`
  + String.raw`(?:付?をご注文いただきます。?|付?・ソフトクリーム(?:食べ放題)?付|付?&ソフトクリーム付|付き?)?`;
const STUDENT_CONDITION = String.raw`(?:[\[【]?${STUDENT_DRINK}[\]】]?`
  + String.raw`|但し、?月~金は1ドリンク制、もしくは\+${YEN}でドリンクバー付をご注文、土・日・祝\+${YEN}でドリンクバー付をご注文いただきます。?`
  + String.raw`|(?:${DAYS_WORD}\+${YEN}、?)+でドリンクバー付)`;
const STUDENT_NOTE = new RegExp(String.raw`★?中学生は\d{1,2}時、高校生は\d{1,2}時まで(?:\(土・日・祝は\d{1,2}時まで\))?、?`
  + String.raw`(?:月~[金土])?(?:[室堂宝全会生料有実]料|料金)¥?0(?:\(土・日・祝は2名様以上対象\))?(?:${STUDENT_CONDITION})?`
  + String.raw`(?:\(2名様以上対象\))?(?:\(土・日・祝の実施時間は(?:OPEN~\d{1,2}時\/)?\d{1,2}時~\d{1,2}時とさせて頂きます。?`
  + String.raw`(?:[^()★|]{1,20}店は、実施時間に制限はございません。)?\))?`, 'g');
const MORNING_NOTE = new RegExp(String.raw`(?:モーニングパック実施中!!)?(?:オープン~12時の間で最大3時間まで利用可能)?`
  + String.raw`※他のサービスとの併用はできません。OPEN~12:00※最終受付11:00カラオケ\+ドリンクバー`
  + String.raw`(?:平日|土日・?祝|\d{3}(?:円\(税込\)|\(税込\)円|円))*\+350(?:円\(税込\)|\(税込\)円)でモーニングメニュー1品!!`, 'g');
// 「月~金・祝前日学生のお客様は3時間パックorフリータイムと同料金となります」（kan-183）。その日の学生の 30 分料金は表の金額ではない。
// 祝前日がどの行か（日曜が祝前日の日など）を表から決められないので、学生の列を全部の表で "?" にする（会員・一般には掛からない）
const STUDENT_PACK = /★?(?:月~金・祝前日|月~金|月~木)学生のお客様は3時間パックorフリータイムと同料金となります。?/g;
const KNOWN_NOTES = [
  /~?お1[人名]様30分(?:税込)?(?:料金)?~?/g,
  /★?混雑時はご利用(?:時間)?を制限(?:させていただく場合がございます|、?又は?(?:ご利用を|ご制限を|お制限を)?お断りさせて(?:頂く場合がございます|いただく場合がございます|頂きます))。?/g,
  STUDENT_NOTE,
  MORNING_NOTE,
  // ダーツのフリータイムの上乗せ（「[但しフリータイムは会員+¥330/一般+¥440となります]」。kan-204）は、ダーツの文の続きのときだけ
  /★?ダーツのご利用は、?投げ放題で(?:上記同一料金|30分料金は上記同一|上記料金\+¥\d{2,3})となります。?(?:\[但しフリータイムは会員\+¥\d{3}\/一般\+¥\d{3}となります\])?/g,
  /★?ドリンクバー選択の(?:学生の)?お客様はソフトクリーム食べ放題となります。?/g,
  /ドリンクバー飲み放題利用でソフトクリーム\+120円で食べ放題!!/g,
  STUDENT_PACK,
];
const DECORATION = /〔画像:(?:illustrationof)?a?(?:swirlof)?(?:soft-?serve|swirl)?icecream(?:cone)?(?:onacone)?(?:illustration)?〕/gi;
// 消した後に残ってよい文字（区切りと、消した文の括弧の片方）
const LEFTOVER = /^[|★、。・※()\[\]]*$/;

const SOLO_NOTE = /★?(会員・一般)?\(?(土・?日・?祝)?[(:]?((?:O?OPEN|\d{1,2}:\d{2})~\d{1,2}:\d{2})?\)?の?、?(?:お一人様|ひとりカラオケ)(?:での?|の)ご利用は上記(?:金額|料金)\+¥(\d{1,3})となります。?/g;
const SOLO_WORD = /お一人様|ひとりカラオケ|お?1[人名]様での/;
const DARTS = /ダーツのご利用は[^★。]*?となります/g;
const STUDENT_SOLO = /\(?学生は上記(?:金額|料金)\+¥?\d{2,3}となります。?\)?/;

// 帯に付く括弧は曜日ごとの時刻。帯より狭い曜日があれば読まない
const minutesOf = (clock) => clock.split(':').reduce((hours, minutes) => Number(hours) * 60 + Number(minutes));
function spanOf(start, end) {
  const from = minutesOf(start);
  let to = minutesOf(end);
  if (to <= from) to += 1440;
  return [from, to];
}
function narrowed(start, end, text) {
  const [from, to] = spanOf(start, end);
  // 「11:00~18:00土・日・祝(9:00~18:00)」は「11:00~18:00(土・日・祝9:00~18:00)」と同じ（曜日ごとの時刻の括弧）
  const rest = text.replace(/^([月火水木金土日祝・]+)\(((?:\d{1,2}:\d{2})?~(?:\d{1,2}:\d{2})?)\)$/, '($1$2)');
  const notes = [...rest.matchAll(/\(([^()]*)\)/g)].map((match) => match[1]);
  if (rest.replace(/\([^()]*\)/g, '') !== '') return true;
  for (const note of notes) {
    const parts = [...note.matchAll(/(\d{1,2}:\d{2})?~(\d{1,2}:\d{2})?/g)];
    if (!parts.length || parts.some((part) => !part[1] && !part[2])) return true;
    for (const [, noteFrom, noteTo] of parts) {
      if (noteFrom && minutesOf(noteFrom) > from) return true;
      if (noteTo && spanOf(start, noteTo)[1] < to) return true;
    }
  }
  return false;
}

function priceOf(text) {
  const plain = KAN_PRICE.exec(text);
  if (plain) return Number(plain[1].replace(',', ''));
  const taxed = TAXED_PRICE.exec(text);
  if (!taxed) return null;
  const base = Number(taxed[1].replace(',', ''));
  const total = Number(taxed[2].replace(',', ''));
  return Math.abs(total - base * 1.1) < 1 ? total : null;
}

// 「月~金」と「祝前日」が 2 行に分かれて「月~金祝前日」と読まれる
const dayText = (text) => text.replace(/^([月火水木金土日]~[月火水木金土日])(祝前日?|祝日?)$/, '$1・$2');
// 曜日の欄の文字 → days（v3 の語）。読めなければ null
function daysOf(text) {
  if (!DAY_LABEL.test(text ?? '')) return null;
  return labelToDays(dayText(text));
}

// 学生・シニアの列の、30 分料金ではないセル（平日の学生向けの別のプラン、空）
const STUDENT_SPECIAL = /^(?:(?:\d{2,3}分)?0円(?:\d{2,3}分)?(?:延長30分¥?\d{2,3}円)?)?$/;

// ---- 飲み物の見出し ----

function headOf(text) {
  if (/^(?:ドリンクバー付|ソフトドリンク飲み放題)$/.test(text)) return { kind: 'incl', label: text };
  if (text === '1ドリンク制') return { kind: 'one', label: COURSE_ONE };
  const choice = /^1ドリンク制or(ドリンクバー|ソフトドリンク飲み放題)(?:\+¥(\d{3})(?:\(税込¥(\d{3})\))?|付)$/.exec(text);
  if (choice) {
    let amount = '?';
    if (choice[2] !== undefined) {
      amount = Number(choice[2]);
      if (choice[3] !== undefined) amount = Math.abs(Number(choice[3]) - amount * 1.1) < 1 ? Number(choice[3]) : '?';
    }
    return { kind: 'or', amount, label: `1ドリンク制 or ${choice[1]}${typeof amount === 'number' ? `+¥${amount}` : ''}` };
  }
  return { kind: null, label: text };
}

// 表の外か中の「別途ドリンクバー¥N をご注文いただきます」。who: null=全員、'mg'=会員・一般、'stu'=学生・シニア。
// 曜日で金額が違う形（月~金¥480 土・日・祝¥560）は、学生・シニアの列を "?" にするときだけ許す（金額は使わない）
const REQUIRED_SENTENCE = new RegExp(String.raw`^(会員・一般|学生・シニア|学生|平日学生0円プランをご利用)?(?:のお客様は、?)?別途(?:ドリンクバー|ソフトドリンク飲み放題)\+?`
  + String.raw`(¥\d{3}(?:\(税込¥\d{3}\))?|月~金¥\d{3}土・日・祝¥\d{3})をご注文いただきます。?$`);
function requiredOf(sentence) {
  const match = REQUIRED_SENTENCE.exec(sentence.replace(/^[|★]+/, ''));
  if (!match) return null;
  const who = match[1] === undefined ? null : match[1] === '会員・一般' ? 'mg' : 'stu';
  const simple = /^¥(\d{3})(?:\(税込¥(\d{3})\))?$/.exec(match[2]);
  let amount = null;
  if (simple) {
    amount = Number(simple[1]);
    if (simple[2] !== undefined) amount = Math.abs(Number(simple[2]) - amount * 1.1) < 1 ? Number(simple[2]) : null;
  }
  if (amount === null && who !== 'stu') return null;
  return { who, amount };
}

// 飲み物の見出しを列に対応づける。決められない列は null（その列の飲み物は不明）。
// - 見出し 1 つ: 会員・一般の列だけの表なら全部の列に。学生・シニアの列もある表では、OCR が学生の列だけに掛かる見出しを
//   全部の列に広げることがあるので、1ドリンク制と「or ドリンクバー」は会員・一般の列へ、ドリンクバー付は学生・シニアの列へだけ掛ける
// - 見出し 2 つ: 先頭から学生・シニアの列、後ろが会員・一般の列に並ぶときだけ、1 つずつ掛ける。分けられない並びは全部 null
function attributeHeads(headTexts, columns) {
  const attrs = columns.map(() => null);
  const heads = headTexts.map(headOf);
  if (!heads.length || heads.some((head) => head.kind === null)) return attrs;
  const isStudent = columns.map((column) => isStudentColumn(column.name));
  const lastStudent = isStudent.lastIndexOf(true);
  const firstMember = isStudent.indexOf(false);
  const studentsFirst = lastStudent === -1 || firstMember === -1 || lastStudent < firstMember;
  const members = isStudent.map((value) => !value);
  const assign = (head, picks) => picks.forEach((pick, index) => { if (pick) attrs[index] = head; });
  if (heads.length === 1) {
    if (isStudent.every((value) => !value)) assign(heads[0], members);
    else if (heads[0].kind === 'incl') assign(heads[0], isStudent);
    else assign(heads[0], members);
  } else if (heads.length === 2 && studentsFirst && isStudent.some(Boolean) && members.some(Boolean)) {
    assign(heads[0], isStudent);
    assign(heads[1], members);
  }
  return attrs;
}

// 1 行目に区分（2 行にまたがる見出し）がある表。区分の後ろの見出しは、2 行目の列（区分の列でない列）の上にある。
// 見出しが 1 つのときだけ、その列に掛ける。区分の列と、2 つ以上の見出しは決められないので null（CONVB-05 の (b)）
function leadAttrs(headTexts, columns, leadCount) {
  const attrs = columns.map(() => null);
  if (headTexts.length !== 1) return attrs;
  const head = headOf(headTexts[0]);
  if (head.kind === null) return attrs;
  return attrs.map((_, index) => (index < leadCount ? null : head));
}

// 「別途ドリンクバー」の文を表に付ける。付けられなければ false
function applyRequired(table, requirement) {
  if (requirement.who === 'stu') {
    // 学生・シニアの列に、ドリンクバーの注文が別に要る。表せないので、その列は "?"。見出しの「ドリンクバー付」も掛けない（CONVB-05）
    table.columns.forEach((column, index) => {
      if (!isStudentColumn(column.name)) return;
      table.rows.forEach((row) => { row.cells[index] = '?'; });
      table.attrs[index] = null;
    });
    return true;
  }
  table.required = requirement;
  let ok = true;
  table.columns.forEach((column, index) => {
    if (requirement.who !== null && isStudentColumn(column.name)) return;
    const attr = table.attrs[index];
    if (attr && attr.kind !== 'or') ok = false;
    else table.attrs[index] = { kind: 'req', amount: requirement.amount, label: `ドリンクバー付き（別途 +¥${requirement.amount}）` };
  });
  return ok;
}

// ---- 1 つの表 ----

// 「別途ドリンクバー」の文がある表（朝の帯）は、形が読めなくても時間帯だけ分かれば、その時間帯の金額を "?" にして残す
// （v2 は、その表を丸ごと外していた）
function blankOf(table, why) {
  return {
    start: table.start, end: table.end, columns: [], rows: [], required: { who: 'blank', amount: null }, requirement: null,
    headless: false, attrs: [], blank: true, why,
  };
}

const isEmpty = (cell) => cell.text === '';
const isRangeCell = (cell) => RANGE.test(cell?.text ?? '');

// 金額の行のセルが区分の数より多く、余分が片側の空のセルだけなら外す（OCR が空の列を前か後ろに足す読み。kan-112・kan-206）。
// 両側とも空のときは、どちらへずれたか決められないので外さない（後で price-count）
function fit(cells, count) {
  if (cells.length <= count) return cells;
  const extra = cells.length - count;
  const lead = cells.slice(0, extra).every(isEmpty);
  const tail = cells.slice(count).every(isEmpty);
  if (lead === tail) return cells;
  return lead ? cells.slice(extra) : cells.slice(0, count);
}

// 見出しの行の読み方の揺れを、今の読み方の形に直す（kept をその場で書き換える）。
// どれも、直さなければ読めなかった形（no-range・unknown-head・customer-head・day-label）だけに当たる。
// 戻り値: loose は飲み物の見出しを列に掛けてはいけないか（どの列の見出しか分からない読み）、under は (4) の形か
function reshape(kept) {
  let loose = false;
  let under = false;
  // (1) 1 行目が時間帯だけ、2 行目が飲み物の見出しだけ、3 行目が区分（kan-25・kan-88）→ 1 行目に時間帯と見出しを並べる
  if (kept.length > 3 && kept[0].length === 1 && isRangeCell(kept[0][0])
    && kept[1].length && kept[1].every((cell) => !isEmpty(cell) && isDrinkHead(cell.text))
    && kept[2].some((cell) => customerOf(cell.text))) {
    kept.splice(0, 2, [kept[0][0], ...kept[1]]);
  }
  // (2) 見出しの 1〜2 行の下に「時間帯 | 空 | 空…」の行がある（kan-44・kan-53・kan-106）→ 1 行目の先頭の空いたセルに時間帯を移す
  const at = kept.findIndex((row, index) => index >= 1 && index <= 2 && isRangeCell(row[0]) && row.length > 1 && row.slice(1).every(isEmpty));
  if (at > 0 && kept[0][0] && isEmpty(kept[0][0])
    && !kept.slice(0, at).some((row) => row.some((cell) => isRangeCell(cell) || daysOf(cell.text)))) {
    const [range] = kept.splice(at, 1);
    kept[0] = [range[0], ...kept[0].slice(1)];
  }
  // (3) 1 行目に「ドリンクバー付学生」「1ドリンク制会員」のように見出しと区分が 1 つのセルに入り、2 行目から金額の行（kan-74）
  //     → 見出しを前に、区分を後ろに並べる（区分の行のない 1 行の見出しの形）
  if (kept.length > 1 && isRangeCell(kept[0][0]) && daysOf(kept[1][0]?.text)
    && kept[0].slice(1).some((cell) => !customerOf(cell.text) && splitHead(cell.text))) {
    const heads = [];
    const names = [];
    for (const cell of kept[0].slice(1)) {
      const parts = customerOf(cell.text) ? null : splitHead(cell.text);
      if (customerOf(cell.text)) names.push(cell);
      else if (parts) {
        heads.push(parts.head);
        names.push(parts.name);
      } else heads.push(cell);
    }
    kept[0] = [kept[0][0], ...heads, ...names];
  }
  // (4) 朝の表の「時間帯 | ドリンクバー付 | 会員 | 一般」「(空) | 学生 | (空)…」。会員・一般は 2 行にまたがり、
  //     2 行目の区分は 1 行目のただ 1 つの飲み物の見出しの下にある（kan-44・kan-62・kan-66・kan-67）
  //     → 「時間帯 | 見出し」「(空) | 学生 | 会員 | 一般」にする。見出しが「ドリンクバー付」で下が学生の列のときだけ見出しを列に掛ける
  if (kept.length > 2 && isRangeCell(kept[0][0]) && daysOf(kept[2][0]?.text)) {
    const named = kept[0].slice(1).filter((cell) => !isEmpty(cell));
    const below = kept[1].filter((cell) => !isEmpty(cell));
    if (named.length >= 2 && !customerOf(named[0].text) && isDrinkHead(named[0].text)
      && named.slice(1).every((cell) => customerOf(cell.text)) && below.length === 1 && customerOf(below[0].text)
      && !named.some((cell) => cell.text === below[0].text) && !kept[1].some((cell) => isRangeCell(cell) || daysOf(cell.text))) {
      if (!(headOf(named[0].text).kind === 'incl' && isStudentColumn(below[0].text))) loose = true;
      under = true;
      kept[0] = [kept[0][0], named[0]];
      kept[1] = [{ text: '' }, below[0], ...named.slice(1)];
    }
  }
  // (5) 区分の行の下に、飲み物の見出しだけの 1 セルの行（kan-28・kan-77）→ 1 行目の見出しに足すが、どの列の見出しか分からない
  if (kept.length > 3 && isRangeCell(kept[0][0]) && kept[1].some((cell) => customerOf(cell.text))
    && kept[2].length === 1 && !isEmpty(kept[2][0]) && isDrinkHead(kept[2][0].text) && daysOf(kept[3][0]?.text)) {
    const [row] = kept.splice(2, 1);
    kept[0] = [...kept[0], row[0]];
    loose = true;
  }
  return { loose, under };
}

export function readTable(rows) {
  const result = readTableMain(rows);
  if (!result.reason || !rows.some((row) => row.some((cell) => REQUIRED_WORD.test(cell.text)))) return result;
  const rangeCell = [rows[0]?.[0], rows[1]?.[0]].find((cell) => cell && RANGE.test(cell.text));
  const range = rangeCell && RANGE.exec(rangeCell.text);
  // 曜日ごとの時刻の括弧（帯より狭い）があっても、金額を出さない帯なので、括弧は読まなくてよい
  if (!range) return result;
  return blankOf({ start: range[1], end: range[2] }, result.reason);
}

function readTableMain(rows) {
  // 表の中の「別途ドリンクバー」の文（セルか行）を取り出す
  const required = [];
  const kept = [];
  for (const row of rows) {
    const cells = [];
    for (const cell of row) {
      if (!REQUIRED_WORD.test(cell.text)) {
        cells.push(cell);
        continue;
      }
      const found = requiredOf(cell.text);
      if (!found) return { reason: 'required-bar' };
      required.push(found);
    }
    if (cells.length) kept.push(cells);
  }
  if (required.length > 1) return { reason: 'required-bar' };
  const { loose, under } = reshape(kept);
  let [first, second, ...body] = kept;
  if (!first || !second) return { reason: 'table-shape' };
  let rangeCell = first[0];
  let heads = first.slice(1);
  let headRow = second;
  if (!RANGE.test(first[0]?.text ?? '') && RANGE.test(second[0]?.text ?? '') && !first.some((cell) => RANGE.test(cell.text))) {
    rangeCell = second[0];
    heads = first;
    headRow = [{ text: '' }, ...second.slice(1)];
  }
  const range = RANGE.exec(rangeCell?.text ?? '');
  if (!range) return { reason: 'no-range' };
  if (narrowed(range[1], range[2], rangeCell.text.slice(range[0].length))) return { reason: 'band-note' };
  // 区分の見出しが 1 行目に並ぶ表。区分の前に、飲み物の見出しがあってもよい
  let flat = false;
  let dropped = 0;
  if (headRow === second && daysOf(second[0]?.text)) {
    let split = heads.length;
    while (split > 0 && customerOf(heads[split - 1].text)) split -= 1;
    if (split === heads.length) return { reason: 'customer-head' };
    const drinkHeads = heads.slice(0, split);
    if (!drinkHeads.every((cell) => isDrinkHead(cell.text))) return { reason: 'unknown-head' };
    flat = true;
    headRow = [{ text: '' }, ...heads.slice(split)];
    dropped = drinkHeads.length;
    heads = drinkHeads;
    body = [second, ...body];
  }
  if (!body.length) return { reason: 'table-shape' };
  let skip = 0;
  while (skip < headRow.length && (headRow[skip].text === '' || /ドリンク/.test(headRow[skip].text))) skip += 1;
  // 2 行目の先頭から足した飲み物の見出しは、1 行目の見出しの後ろに並ぶが、列の並びでは前にある（CONVB-05 の (a)）
  const appended = headRow.slice(0, skip).some((cell) => cell.text !== '');
  heads = [...heads, ...headRow.slice(0, skip)];
  let customers = headRow.slice(skip).map((cell) => cell.text);
  // 1 行目に入った区分（2 行にまたがる見出し。学生など）は、飲み物の見出しより前にあるときだけ、列の先頭に読む
  const classAt = heads.map((cell, index) => (cell.text !== '' && customerOf(cell.text) ? index : -1)).filter((index) => index >= 0);
  const lead = classAt.map((index) => heads[index].text);
  if (classAt.length) {
    const firstDrink = heads.findIndex((cell) => cell.text !== '' && !customerOf(cell.text));
    if (firstDrink !== -1 && classAt.some((index) => index > firstDrink)) return { reason: 'unknown-head' };
    heads = heads.filter((_, index) => !classAt.includes(index));
    customers = [...lead, ...customers];
  }
  if (!heads.every((cell) => isDrinkHead(cell.text))) return { reason: 'unknown-head' };
  // 飲み物の見出しごとに「学生 会員 一般」を 2 回繰り返す読み方がある。後ろ半分が空か前半と同じなら前半を使う
  const half = customers.length / 2;
  const texts = (cells) => cells.map((cell) => cell.text).join('|');
  // 繰り返しの後ろに余分な空のセルが付く読み（kan-207）も、fit で外してから比べる
  const fitted = (row) => [row[0], ...fit(row.slice(1), customers.length)];
  if (!lead.length && Number.isInteger(half) && half > 1 && customers.slice(0, half).join() === customers.slice(half).join()
    && body.map(fitted).every((row) => row.length === customers.length + 1 && (row.slice(1 + half).every((cell) => cell.text === '')
      || texts(row.slice(1 + half)) === texts(row.slice(1, 1 + half))))) {
    customers = customers.slice(0, half);
    body = body.map((row) => fitted(row).slice(0, 1 + half));
  }
  // 「ドリンクバー付[学生] | 1ドリンク制[会員 一般]」の夜の表を「学生|会員|学生|会員」と読むことがある。
  // 金額が 3 つと空のセル 1 つの行のほか、金額が 3 つだけの行（kan-143）と、会員の列が「会員・シニア」の表（kan-210）も同じに読む。
  // 3 つ目が一般であることは、下の会員と一般の検算（4/3 倍）で全行を確かめる
  if (!lead.length && !flat && headRow === second && first.length === 3 && customers.length === 4
    && customers[0] === customers[2] && /^学生/.test(customers[0]) && customers[1] === customers[3] && ['会員', '会員・シニア'].includes(customers[1])
    && body.every((row) => (row.length === 5 && row[4].text === '') || row.length === 4)) {
    customers = [customers[0], customers[1], '一般'];
    body = body.map((row) => row.slice(0, 4));
  }
  if (!customers.length || !customers.every((name) => customerOf(name)) || new Set(customers).size !== customers.length) {
    return { reason: 'customer-head' };
  }
  // 会員と一般の列がない表は検算できないので読まない
  if (!customers.includes('一般') || !customers.some((name) => customerOf(name).includes('会員'))) return { reason: 'ratio' };
  const parsed = [];
  for (const row of body) {
    let [label, ...cells] = row;
    // 曜日の欄に 1 つ目の金額が付いた読み（「月~木¥200」。kan-146）は、金額が 1 つ足りない行のときだけ分ける
    const joined = /^(.+?)(¥\d{1,3}(?:,\d{3})?(?:\(税込¥\d{1,3}(?:,\d{3})?\))?)$/.exec(label?.text ?? '');
    if (joined && !daysOf(label.text) && daysOf(joined[1]) && cells.length === customers.length - 1) {
      label = { text: joined[1] };
      cells = [{ text: joined[2] }, ...cells];
    }
    const days = daysOf(label?.text);
    if (!days) return { reason: 'day-label' };
    if (flat && cells.length === customers.length + dropped && cells.slice(0, dropped).every((cell) => cell.text === '')) {
      cells = cells.slice(dropped);
    }
    cells = fit(cells, customers.length);
    if (cells.length !== customers.length) return { reason: 'price-count' };
    const values = [];
    for (const [index, cell] of cells.entries()) {
      const value = priceOf(cell.text);
      if (value !== null) {
        if (value < 1 || value > MAX_SLOT_PRICE) return { reason: 'price-range' };
        values.push(value);
      } else if (isStudentColumn(customers[index]) && STUDENT_SPECIAL.test(cell.text)) {
        values.push('?');
      } else {
        return { reason: 'price-text' };
      }
    }
    // 一般は会員の 4/3 倍（1 円未満切り捨て）。どの店のどの行もこの関係なので、合わなければ読み違い
    const by = {};
    for (const [index, value] of values.entries()) for (const name of customerOf(customers[index])) by[name] = value;
    if (by.一般 !== Math.floor(by.会員 * 4 / 3)) return { reason: 'ratio' };
    parsed.push({ label: label.text, days, cells: values });
  }
  // 曜日の欄: 7 曜日を覆い、同じ曜日を 2 つの行に書かず、祝日の扱いが分かること
  const union = new Set(parsed.flatMap((row) => row.days));
  if (!WEEK.every((day) => union.has(day))) return { reason: 'days' };
  if (WEEK.some((day) => parsed.filter((row) => row.days.includes(day)).length > 1)) return { reason: 'days' };
  if (!union.has('hol') && !parsed.some((row) => row.days.includes('mon') && row.days.includes('sun'))) return { reason: 'days' };
  const columns = customers.map((name) => ({ name, classes: customerOf(name) }));
  const bad = studentCheck(columns, parsed);
  if (bad) return { reason: 'implausible', detail: bad };
  const headTexts = heads.map((cell) => cell.text).filter((text) => text !== '');
  return {
    start: range[1],
    end: range[2],
    columns,
    rows: parsed,
    required: null,
    requirement: required[0] ?? null,
    headless: !headTexts.length && !required.length,
    attrs: lead.length ? leadAttrs(headTexts, columns, lead.length) : attributeHeads(headTexts, columns),
    // 2 行目から見出しを足した読みは、見出しの並びと列の並びが対応しない。見出しは列に掛けない（CONVB-05 の (a)）。
    // 「別途ドリンクバー」の文との食い違いを見るまでは attrs を残し、見た後で消す（readHtml）
    unplaced: appended || loose,
    // (4) の形の表は、会員・一般の列に飲み物の見出しがない。「別途ドリンクバー」の文が見つからなければ、その文を落とした読みかもしれない（readHtml）
    under,
  };
}

// 学生・シニアの列の検算。平日が土日祝より高くなく、値が会員の 1/4 から一般の 1.5 倍の間にあること
// （v2 が配っている 124 店のどの行もこの範囲に入る）。特別なプラン・空のセル（"?"）は見ない
function studentCheck(columns, rows) {
  const at = (name) => columns.findIndex((column) => column.classes.includes(name));
  const member = at('会員');
  const general = at('一般');
  for (const [index, column] of columns.entries()) {
    if (!isStudentColumn(column.name)) continue;
    for (const row of rows) {
      const value = row.cells[index];
      if (value === '?') continue;
      if (value < row.cells[member] / 4 || value > row.cells[general] * 1.5) return `${column.name} ${row.label} ${value} 円`;
    }
    const weekday = rows.find((row) => row.days.includes('mon') && !row.days.includes('sat'));
    const weekend = rows.find((row) => row.days.includes('sat') && row.days.includes('sun'));
    if (weekday && weekend && typeof weekday.cells[index] === 'number' && typeof weekend.cells[index] === 'number'
      && weekday.cells[index] > weekend.cells[index]) return `${column.name} の平日が土日祝より高い`;
  }
  return null;
}

// ---- 1 回分の読み取り ----

export function readOne(html, today = todayJst()) {
  return readHtml(html, today);
}

function readHtml(html, today) {
  const text = norm(textOf(html));
  if (!/30分/.test(text)) return { reason: 'not-30min' };
  if (/税[別抜]/.test(text)) return { reason: 'tax-excluded' };
  const tables = tablesOf(html);
  if (!tables.length) return { reason: 'no-table' };
  if (strayInTable(html)) return { reason: 'table-shape' };
  const segments = html.split(/<table>[\s\S]*?<\/table>/g).map((part) => norm(textOf(part)).replace(DECORATION, ''));
  const read = [];
  for (const rows of tables) {
    const table = readTable(rows);
    if (table.reason) return table;
    read.push(table);
  }
  // 表の外の文。「別途ドリンクバー」の文は、すぐ上の表のもの
  const outside = read.map(() => null);
  let soloUnknown = false;
  const flags = new Set();
  for (const [at, segment] of segments.entries()) {
    const kept = withoutPeriods(segment, today);
    if (kept === null) return { reason: 'period' };
    let rest = '';
    for (const sentence of kept.split(/(?=★)|(?<=[|。])/)) {
      if (!REQUIRED_WORD.test(sentence)) {
        rest += sentence;
        continue;
      }
      const found = requiredOf(sentence);
      if (!found || at === 0 || outside[at - 1]) return { reason: 'required-bar' };
      outside[at - 1] = found;
    }
    rest = rest.replace(new RegExp(SOLO_NOTE.source, 'g'), '').replace(new RegExp(BAR_ONLY.source, 'g'), '');
    for (const pattern of KNOWN_NOTES) {
      const again = new RegExp(pattern.source, 'g');
      if (pattern === STUDENT_NOTE && again.test(rest)) flags.add('student_room');
      if (pattern === MORNING_NOTE && new RegExp(pattern.source, 'g').test(rest)) flags.add('morning_pack');
      if (pattern === STUDENT_PACK && new RegExp(pattern.source, 'g').test(rest)) flags.add('student_pack');
      rest = rest.replace(new RegExp(pattern.source, 'g'), '');
    }
    if (LEFTOVER.test(rest)) continue;
    // 1 人用の上乗せらしい文は、1 名様だけを不明にする。ほかの文は、料金に掛かる条件かもしれないので店ごと読まない
    for (const sentence of rest.split(/(?=★)|(?<=[|。])/)) {
      if (LEFTOVER.test(sentence)) continue;
      if (SOLO_WORD.test(sentence) || /^★?\(?学生は上記[^★。]*?\+¥?\d/.test(sentence)) soloUnknown = true;
      else return { reason: 'unknown-note', detail: sentence };
    }
  }
  for (const [at, table] of read.entries()) {
    if (table.blank) continue;
    if (table.requirement && outside[at]) return { reason: 'required-bar' };
    const requirement = table.requirement ?? outside[at];
    delete table.requirement;
    // 表の飲み物の見出しと食い違う（付いているはずの見出しと、必須の注文が合わない）ときは、その時間帯の金額を "?" にして残す
    if (requirement && !applyRequired(table, requirement)) read[at] = blankOf(table, 'required-conflict');
    // 見出しのない会員・一般の列の朝の表（reshape の (4)）で、会員・一般の「別途ドリンクバー」の文が無ければ、その時間帯の金額を出さない
    else if (table.under && !(requirement && requirement.who !== 'stu')) read[at] = blankOf(table, 'required-missing');
  }
  for (const table of read) {
    if (table.unplaced) table.attrs = table.attrs.map((attr) => (attr?.kind === 'req' ? attr : null));
    delete table.unplaced;
    delete table.under;
  }
  // 学生が 3 時間パック・フリータイムと同料金になる日のある店（STUDENT_PACK）は、学生の列を全部の表で "?" にする
  if (flags.has('student_pack')) {
    for (const table of read) {
      if (table.blank) continue;
      table.columns.forEach((column, index) => {
        if (!isStudentColumn(column.name)) return;
        table.rows.forEach((row) => { row.cells[index] = '?'; });
        table.attrs[index] = null;
      });
    }
  }
  // 飲み物の見出しのない表は、必須のドリンクバーの見出しを落とした読み方かもしれない（ocr.js と同じ）
  if (read.some((table) => table.headless) && REQUIRED_WORD.test(text)) return { reason: 'required-bar' };
  const spans = read.map((table) => spanOf(table.start, table.end));
  // ドリンクバーの注文が必須の表は朝の帯にしかない。後ろの帯の表に付いていたら、注記が隣の表に移った読み違いかもしれない
  const barStarts = read.flatMap((table, index) => (table.required ? [spans[index][0]] : []));
  const keptStarts = read.flatMap((table, index) => (table.required ? [] : [spans[index][0]]));
  if (barStarts.length && (!keptStarts.length || Math.max(...barStarts) > Math.min(...keptStarts))) return { reason: 'required-bar' };
  for (const [index, span] of spans.entries()) {
    if (spans.some(([from, to], other) => other < index && span[0] < to && from < span[1])) return { reason: 'band-overlap' };
  }
  // 「ドリンクバーのみの営業」の時間は料金がない。帯の始めから途中までならその分を削り、それ以外は読まない
  for (const match of text.matchAll(new RegExp(BAR_ONLY.source, 'g'))) {
    const [from, to] = spanOf(match[1], match[2]);
    for (const [index, table] of read.entries()) {
      const [begin, finish] = spans[index];
      if (to <= begin || finish <= from) continue;
      if (from !== begin || to >= finish) return { reason: 'bar-only' };
      table.start = match[2];
      spans[index] = [to, finish];
    }
  }
  if (/ドリンクバーのみ/.test(text.replace(new RegExp(BAR_ONLY.source, 'g'), ''))) return { reason: 'bar-only' };
  const solo = soloOf(text, spans, soloUnknown);
  if (solo.reason) return solo;
  return { tables: read, solo: solo.solo, notes: [...flags].sort() };
}

// 注記から 1 人の上乗せを読む。時間帯のない注記や読めない文は 1 名様を不明にする
function soloOf(text, spans, unknown) {
  const notes = [];
  let state = unknown ? 'unknown' : 'none';
  for (const match of text.matchAll(new RegExp(SOLO_NOTE.source, 'g'))) {
    const [, customers, days, window, extra] = match;
    if (!window) {
      state = 'unknown';
      continue;
    }
    const [from, to] = window.split('~');
    const start = /OPEN/.test(from) ? Math.min(...spans.map(([begin]) => begin)) : minutesOf(from);
    let end = minutesOf(to);
    if (end <= start) end += 1440;
    const inside = spans.map(([begin, finish]) => start <= begin && finish <= end);
    const touches = spans.map(([begin, finish]) => begin < end && start < finish);
    if (!touches.some(Boolean)) {
      state = 'unknown';
      continue;
    }
    notes.push({ inside, touches, days: days ? '土日祝' : null, customers: customers ? ['会員', '一般'] : null, extra: Number(extra) });
  }
  let rest = text.replace(new RegExp(SOLO_NOTE.source, 'g'), '').replace(new RegExp(DARTS.source, 'g'), '');
  // 「ひとりカラオケ…上記料金+¥40（学生は上記料金+¥110）」。学生の上乗せも、1 人の上乗せの続きなので 1 名様を不明にする
  if (SOLO_WORD.test(text) && STUDENT_SOLO.test(rest)) {
    rest = rest.replace(new RegExp(STUDENT_SOLO.source, 'g'), '');
    state = 'unknown';
  }
  if (SOLO_WORD.test(rest)) state = 'unknown';
  else if (/上記[^★。]*?\+¥?\d/.test(rest)) return { reason: 'surcharge-note' };
  if (state === 'unknown') return { solo: { state: 'unknown' } };
  return notes.length ? { solo: { state: 'notes', notes } } : { solo: { state: 'none' } };
}

// ---- 2 回の読み取りが一致するか ----

// 金額・時間帯・曜日・区分・注記の読みに、飲み物の見出しの対応づけは入れない
const moneyKey = (read) => JSON.stringify({
  solo: read.solo,
  notes: read.notes,
  tables: read.tables.map((table) => ({
    start: table.start, end: table.end, columns: table.columns, rows: table.rows, required: table.required,
  })),
});

// 2 回とも読めて、金額などが完全に同じときだけ使う（ocr.js の convertKanOcr と同じ）。
// today は画像の中の期間の告知を読む基準の日（convertShop は画像を読んだ日 readDateOf を渡す）。
// 飲み物の見出しの対応づけは、2 回が同じ列に同じ読みを付けたときだけ使い、違えば「不明」にする
export function readShop(reads, { today = todayJst() } = {}) {
  if (!reads || reads.length < 2) return { reason: 'single-read' };
  const results = reads.map((html) => readHtml(html, today));
  const failed = results.find((result) => result.reason);
  if (failed) return failed;
  // 「別途ドリンクバー」の表が片方の読みで読めなかったら、2 回の一致が確かめられないので、その時間帯は金額を出さない
  // （時間帯は 2 回で同じでなければならない）
  const count = results[0].tables.length;
  if (results.some((result) => result.tables.length !== count)) return { reason: 'reads-differ' };
  for (let at = 0; at < count; at += 1) {
    const tables = results.map((result) => result.tables[at]);
    if (!tables.some((table) => table.blank)) continue;
    if (tables.some((table) => table.start !== tables[0].start || table.end !== tables[0].end)) return { reason: 'reads-differ' };
    for (const result of results) result.tables[at] = blankOf(tables[0], 'reads-differ');
  }
  const [first, ...others] = results;
  if (others.some((other) => moneyKey(other) !== moneyKey(first))) return { reason: 'reads-differ' };
  const merged = structuredClone(first);
  merged.tables.forEach((table, at) => {
    table.attrs = table.attrs.map((attr, index) => (results.every((result) => JSON.stringify(result.tables[at].attrs[index]) === JSON.stringify(attr))
      ? attr : null));
  });
  return merged;
}

// ---- v3 の行にする ----

const ordered = (classes) => CUSTOMERS.filter((name) => classes.includes(name));
const classesOf = (table, pick = () => true) => ordered([...new Set(table.columns.filter((_, index) => pick(table.attrs[index]))
  .flatMap((column) => column.classes))]);

function bandOf(table) {
  const window = parseWindow(`${table.start}~${table.end}`);
  if (!window) throw new Error(`時間帯を読めません: ${table.start}~${table.end}`);
  return window;
}

// 区分の順の金額の配列（同じ区分を 2 つの列が覆うときは、後ろの列を使う。ocr.js と同じ）
function cellsFor(table, row, classes) {
  const by = {};
  table.columns.forEach((column, index) => { for (const name of column.classes) by[name] = row.cells[index]; });
  return classes.map((name) => (Object.hasOwn(by, name) ? by[name] : '?'));
}

// ドリンクバーの追加料金（or の見出し・別途の注文）があるときだけコースにする。すべての列の飲み物が決まり、
// 会員・一般の列にドリンクバー付が無く、追加料金が 1 種類のとき。決められない店は、コースにしない（必須の注文があれば店ごと不明）
function courseMode(read) {
  if (read.tables.some((table) => table.blank)) return { mode: 'plain' };
  const attrs = read.tables.flatMap((table) => table.attrs);
  const paid = attrs.filter((attr) => attr && (attr.kind === 'or' || attr.kind === 'req'));
  if (!paid.length) return { mode: 'plain' };
  const amounts = new Set(paid.map((attr) => attr.amount));
  const memberIncluded = read.tables.some((table) => table.columns.some((column, index) => !isStudentColumn(column.name)
    && table.attrs[index]?.kind === 'incl'));
  if (attrs.some((attr) => !attr) || memberIncluded || amounts.size !== 1) return { mode: 'plain' };
  const customers = ordered([...new Set(read.tables.flatMap((table) => classesOf(table, (attr) => ['or', 'req'].includes(attr?.kind))))]);
  // 追加料金（fees の course）は時間帯で分けられない。ある時間帯で追加料金の掛かる区分が、別の時間帯で「ドリンクバー付」（込み）なら、
  // 込みの時間帯にも追加料金を足してしまうので、コースにしない（CONVB-03）
  const included = read.tables.flatMap((table) => classesOf(table, (attr) => attr?.kind === 'incl'));
  if (included.some((name) => customers.includes(name))) return { mode: 'plain' };
  return { mode: 'course', amount: [...amounts][0], customers };
}

// コースにできないとき、ドリンクバーが必須の時間帯は、掛かる区分の金額を "?" にする（追加料金を足せない）
function withoutRequired(read) {
  const copy = structuredClone(read);
  for (const table of copy.tables) {
    if (table.blank || !table.required) continue;
    table.columns.forEach((column, index) => {
      if (table.required.who !== null && isStudentColumn(column.name)) return;
      table.rows.forEach((row) => { row.cells[index] = '?'; });
      table.attrs[index] = null;
    });
    table.required = null;
  }
  return copy;
}

function plansFor(table, band, mode, change, shopClasses) {
  const group = `${table.start}~${table.end}`;
  if (table.blank) {
    return [{
      kind: 'unit', name: '30分', category: 'slot', band, unit: 30, group, customers: shopClasses, drink: UNKNOWN_DRINK,
      rows: [{ label: '読み取れません', days: ['rest'], prices: shopClasses.map(() => '?') }],
      drink_bar: '?', order_requirements: unknownOrder(),
    }];
  }
  const rowsFor = (classes) => table.rows.map((row) => {
    const cells = cellsFor(table, row, classes);
    return { label: row.label, days: row.days, prices: change ? change(row, cells, classes) : cells };
  });
  const base = { kind: 'unit', name: '30分', category: 'slot', band, unit: 30, group };
  if (mode.mode === 'course') {
    const plans = [];
    const one = classesOf(table, (attr) => ['one', 'or'].includes(attr?.kind));
    const bar = classesOf(table, (attr) => ['incl', 'or', 'req'].includes(attr?.kind));
    if (one.length) {
      plans.push({
        ...base, course: COURSE_ONE, customers: one, order_requirements: [{ code: 'one_drink', text: COURSE_ONE }], rows: rowsFor(one), drink_bar: false,
      });
    }
    // ドリンクバー付きのコースは、追加料金（fees の course）を足した後の金額にドリンクバーが込み（07 §5）
    if (bar.length) plans.push({ ...base, course: COURSE_BAR, customers: bar, rows: rowsFor(bar), drink_bar: true });
    return plans;
  }
  const every = classesOf(table);
  const labels = {};
  table.columns.forEach((column, index) => { if (table.attrs[index]) for (const name of column.classes) labels[name] = table.attrs[index].label; });
  const plan = { ...base, customers: every, rows: rowsFor(every) };
  if (Object.keys(labels).length) plan.drink_for = Object.fromEntries(ordered(Object.keys(labels)).map((name) => [name, labels[name]]));
  if (Object.keys(labels).length < every.length) plan.drink = UNKNOWN_DRINK;
  if (table.attrs.every((attr) => attr?.kind === 'one')) plan.order_requirements = [{ code: 'one_drink', text: COURSE_ONE }];
  // ソフトドリンクの飲み放題が込みか（07 §5）。全部の列が 1ドリンク制なら false、全部の列がドリンクバー付・ソフトドリンク飲み放題なら true。
  // 列によって違う・見出しを掛けられない列があるときは "?"（1 つのプランに区分ごとの値は書けない）。1ドリンク制とも決まらなければ注文の義務も分からない
  if (table.attrs.length && table.attrs.every((attr) => attr?.kind === 'one')) plan.drink_bar = false;
  else if (table.attrs.length && table.attrs.every((attr) => attr?.kind === 'incl')) plan.drink_bar = true;
  else plan.drink_bar = '?';
  if (!plan.order_requirements && plan.drink_bar !== true) plan.order_requirements = unknownOrder();
  return [plan];
}

// changeFor(読み取りの表の番号) が、行の金額を書き換える関数（1 名様の表）か null
function buildTable(read, mode, changeFor) {
  const order = read.tables.map((_, index) => index)
    .sort((a, b) => spanOf(read.tables[a].start, read.tables[a].end)[0] - spanOf(read.tables[b].start, read.tables[b].end)[0]);
  const bands = order.map((index) => bandOf(read.tables[index]));
  const plans = [];
  const shopClasses = ordered([...new Set(read.tables.filter((table) => !table.blank).flatMap((table) => classesOf(table)))]);
  order.forEach((index, band) => plans.push(...plansFor(read.tables[index], band, mode, changeFor ? changeFor(index) : null, shopClasses)));
  const classes = ordered([...new Set(plans.flatMap((plan) => plan.customers))]);
  for (const plan of plans) {
    if (plan.customers.length === classes.length && plan.customers.every((name, at) => name === classes[at])) delete plan.customers;
  }
  return { customers: classes, bands, plans };
}

// 1 人の上乗せ（時間帯・曜日・区分が決まる注記）を足す。注記の時間帯が帯の途中までしか掛からない帯と、
// 曜日の行が注記の曜日と合わない行は、掛かる区分の金額を "?" にする
function soloChange(notes) {
  return (index) => (row, cells, classes) => {
    const out = [...cells];
    const weekend = row.days.length === 3 && ['sat', 'sun', 'hol'].every((day) => row.days.includes(day));
    const weekdayOnly = !row.days.some((day) => ['sat', 'sun', 'hol'].includes(day));
    for (const note of notes) {
      if (!note.touches[index]) continue;
      // 注記の曜日（土日祝）に当たる行だけ足す。月~金だけの行は掛からない。それ以外の行は、掛かるか決められない
      const kind = !note.days || weekend ? 'applies' : weekdayOnly ? 'none' : 'unclear';
      if (kind === 'none') continue;
      for (const [at, name] of classes.entries()) {
        if ((note.customers && !note.customers.includes(name)) || typeof out[at] !== 'number') continue;
        out[at] = kind === 'applies' && note.inside[index] ? out[at] + note.extra : '?';
      }
    }
    return out;
  };
}

const NOTE_TEXT = {
  student_room: '中学生・高校生の室料 0 円の条件は公式の表で確認',
  morning_pack: 'モーニングパック（OPEN~12:00、別料金のプラン）は公式の表で確認',
  student_pack: '学生は 3 時間パック・フリータイムと同料金になる日がある（学生の 30 分料金は公式の表で確認）',
};

// 読み取りの結果（readShop）から v3 の行を作る。作れなければ { reason }
export function buildRow(id, original) {
  const mode = courseMode(original);
  const read = mode.mode === 'course' ? original : withoutRequired(original);
  const tables = [buildTable(read, mode, null)];
  const schedule = { regular: { base: 0, periods: [] } };
  const fees = [];
  if (mode.mode === 'course') {
    fees.push({
      code: 'course',
      text: typeof mode.amount === 'number' ? `ドリンクバー付きのコース +¥${mode.amount}` : 'ドリンクバー付きのコースの追加料金',
      per: 'person_visit',
      amount: mode.amount,
      when: { course: COURSE_BAR, customers: mode.customers },
    });
  }
  const { solo } = read;
  if (solo.state === 'unknown') {
    schedule.solo = { base: '?', periods: [] };
  } else if (solo.state === 'none') {
    schedule.solo = { base: 0, periods: [] };
  } else {
    const uniform = solo.notes.length === 1 && solo.notes[0].days === null && solo.notes[0].customers === null
      && solo.notes[0].inside.every(Boolean);
    if (uniform) {
      const { extra } = solo.notes[0];
      fees.push({ code: 'solo_extra', text: `ひとりカラオケ +¥${extra}`, per: 'person_unit', amount: extra, when: { people: 1 }, applies_to: ['unit'] });
      schedule.solo = { base: 0, periods: [] };
    } else {
      tables.push(buildTable(read, mode, soloChange(solo.notes)));
      schedule.solo = { base: 1, periods: [] };
    }
  }
  const dedupe = dedupeTables(tables);
  schedule.regular.base = dedupe.index[0];
  if (typeof schedule.solo?.base === 'number') schedule.solo.base = dedupe.index[schedule.solo.base];
  const row = { id, status: 'priced', tables: dedupe.tables, schedule };
  if (fees.length) {
    row.fees = fees;
    if (fees.length > 1) row.fee_overlap = 'sum';
  }
  const notes = read.notes.map((code) => NOTE_TEXT[code]).filter(Boolean);
  if (notes.length) row.notes = notes;
  return { row };
}

// ---- 店ごと ----

const timeOf = (value) => (Number.isInteger(value) && value > 0 ? value : 0);

// 店の確認日時（UNIX 秒）。ocr.js の convertKanShop と同じ（manifest の checked_at・fresh に使う）
export function kanLastSeen(shop) {
  let verified = Math.max(timeOf(shop.verified_at), timeOf(shop.checked_at));
  const number = /\/shop2price\/image\/(\d+)\//.exec(shop.url ?? '')?.[1];
  if (shop.latest_key === undefined && number && !LEGACY_UNCHECKED.has(number)) verified = Math.max(verified, LEGACY_VERIFIED_AT);
  return verified;
}

// 画像を読んだ日（日本時間 YYYY-MM-DD）: その画像が今の画像だと確かめた日（kanLastSeen）、無ければ元データの updated_at、
// どちらも無ければ today（変換する日）。画像の中の期間の告知を読む基準の日
export function readDateOf(shop, { updatedAt = null, today = todayJst() } = {}) {
  const seen = kanLastSeen(shop);
  if (seen > 0) return jstDate(seen);
  if (Number.isInteger(updatedAt) && updatedAt > 0) return jstDate(updatedAt);
  return today;
}

// ---- 30 分料金のタブの告知の画像（2026-12-20） ----
// 公式の店ページが 30 分料金のタブに、料金表の代わりに「2026年11月27日〜2027年1月11日までの料金につきましては、店舗に直接お問い合わせください。」
// の画像を見せる店がある（2026-12-10 に 3 店で確かめた。同じ画像を多くの店が使う）。ocr/plan.py はタブが見せている画像を取って 2 回読む。
// 2 回の読み取りの文が、どちらもこの 1 つの文だけ（タグ・空白を除き NFKC）で、期間（始めと終わりの日付）が同じときだけ告知と読む。
// ほかの文が 1 文字でもあれば告知と読まない（その店は配らないまま。readNotice は null）。表（<table）が 1 つでもあれば、中身が空でも絵だけでも読まない
// 例外はマスコットの絵だけ（2026-12-20 の最初の実行で分かった）: OCR は告知の画像のマスコットの絵を、読み取りの最後の区画
// <div data-bbox="…" data-label="Image"><img alt="Three mascot characters …" /></div>（英語の絵の説明。2 回で言い回しが違う）で書き出す。
// 外すのは、許す形にぴったり合う絵だけ（形も説明の語も許可で決める。禁止語の一覧は、独立レビューのたびに抜けが見つかった）:
//   - 区画の並びの最初か最後にある Image の区画で、中身が img 1 つだけ（文の中・Text や Table の区画の中・閉じていない区画の中・区画の外の img は外さない）
//   - img の属性は alt・title・aria-label だけで、値は二重引用符の中（src・data-* などがあれば外さない）
//   - 説明に「mascot」の語があり、説明の語がすべて許可リスト（NOTICE_MASCOT_WORDS。実データの 5 通りの説明の語）の中（数字・記号・ほかの語が 1 つでもあれば外さない）
// 外さなかった絵は、今までどおり〔画像:…〕の文字になり、告知と読まない（安全側。言い回しが変われば notice_unclear に戻り、detail に文の頭が出る）
const NOTICE_DATE = String.raw`(?:(\d{4})[年/])?(\d{1,2})[月/](\d{1,2})日?(?:\([月火水木金土日祝]\))?`;
const NOTICE = new RegExp(String.raw`^${NOTICE_DATE}(?:~|〜|-|ー|から)${NOTICE_DATE}までの料金につきましては、?店舗に直接お問い?合わせ(?:ください|下さい)。?$`);
const NOTICE_IMAGE_BLOCK = String.raw`<div\s+data-bbox="[0-9 ]*"\s+data-label="Image"\s*>\s*(<img(?:\s+(?:alt|title|aria-label)="[^"<>]*")+\s*/?>)(?:\s*</img>)?\s*</div>`;
const NOTICE_IMAGE_FIRST = new RegExp(String.raw`^\s*${NOTICE_IMAGE_BLOCK}`, 'i');
const NOTICE_IMAGE_LAST = new RegExp(String.raw`${NOTICE_IMAGE_BLOCK}\s*$`, 'i');
const NOTICE_PICTURE_TEXT = /\s(?:alt|title|aria-label)="([^"]*)"/gi;
// 説明の語の許可リスト: 12-20 の実データの 5 通りの説明の語（とその単数・複数、冠詞、色）だけ。1 語でもほかの語・数字・記号があれば外さない。
// 禁止語の一覧にしない（独立レビューと確認で、料金・値引き・文字を載せる物の語の抜けが毎回見つかった）。言い回しが変われば notice_unclear に戻る（安全側）
const NOTICE_MASCOT_WORDS = new Set(('a an the and with on its of three mascot mascots character characters standing side-by-side side by '
  + 'rabbit-like bear-like rabbit bear bow bows ear ears eye eyes closed tie ties cape capes small white pink blue red black yellow green orange purple brown').split(' '));
const quietPicture = (img) => {
  const said = [...img.matchAll(NOTICE_PICTURE_TEXT)].map((attr) => attr[1]).join(' ').normalize('NFKC').toLowerCase();
  const words = said.replace(/[,.:;]/g, ' ').split(/\s+/).filter(Boolean);
  return words.includes('mascot') || words.includes('mascots') ? words.every((word) => NOTICE_MASCOT_WORDS.has(word)) : false;
};
// 読み取りの最初と最後から、許す形のマスコットの絵の区画を外す（いくつ続いても。合わない区画で止まる）
function withoutMascots(html) {
  let text = html;
  for (let changed = true; changed;) {
    changed = false;
    for (const edge of [NOTICE_IMAGE_FIRST, NOTICE_IMAGE_LAST]) {
      const found = edge.exec(text);
      if (!found || !quietPicture(found[1])) continue;
      const before = text.slice(0, found.index).trim();
      const after = text.slice(found.index + found[0].length).trim();
      // 区画の並びの端にあること（最後の区画なら前が閉じた区画、最初の区画なら後ろが新しい区画）。閉じていない区画の中の絵は外さない
      if (edge === NOTICE_IMAGE_LAST ? before && !/<\/div>$/i.test(before) : after && !/^<div\b/i.test(after)) continue;
      text = `${before} ${after}`;
      changed = true;
    }
  }
  return text;
}
const noticeTextOf = (html) => textOf(withoutMascots(html));
const NOTICE_MAX_DAYS = 400; // これより長い期間は年の読み違いとみなして読まない
const NOTICE_OVERNIGHT = 1; // 夜の帯は翌朝まで続くので、終わりの日の翌日も期間の中とみなす（ocr.js の OVERNIGHT_DAYS と同じ）
const dayOf = (date) => Date.UTC(...date.split('-').map((part, at) => Number(part) - (at === 1 ? 1 : 0))) / (DAY_SECONDS * 1000);
const isoOf = (day) => new Date(day * DAY_SECONDS * 1000).toISOString().slice(0, 10);

// 告知の画像の 2 回の読み取りから期間を読む。readDate は画像を読んだ日（年の無い日付の年を決める基準）。
// 告知と読めなければ null。2 回とも告知の文で期間が違えば { reason: 'notice-differ' }。読めれば { from, to }（YYYY-MM-DD）
export function readNotice(reads, readDate) {
  if (!Array.isArray(reads) || reads.length < 2 || !reads.every((html) => typeof html === 'string')) return null;
  if (reads.some((html) => /<table/i.test(html))) return null;  // 表があれば、中身が空でも絵だけでも告知と読まない
  const periods = [];
  for (const html of reads) {
    const match = NOTICE.exec(norm(noticeTextOf(html)));
    if (!match) return null;
    // 終わりの年だけが書いてあれば、始めの年は終わりの年（始めの月日が終わりより後なら前の年）。periodDays は年の無い始めを
    // 読んだ日に近い年から選ぶので、「12月27日〜2027年1月11日」を 1 年早い期間と読むことがある
    if (match[1] === undefined && match[4] !== undefined) {
      const later = Number(match[2]) * 100 + Number(match[3]) > Number(match[5]) * 100 + Number(match[6]);
      match[1] = String(Number(match[4]) - (later ? 1 : 0));
    }
    const period = periodDays(match, readDate);
    if (!period || period[1] - period[0] > NOTICE_MAX_DAYS) return null;
    periods.push(period);
  }
  if (periods.some(([from, to]) => from !== periods[0][0] || to !== periods[0][1])) return { reason: 'notice-differ' };
  return { from: isoOf(periods[0][0]), to: isoOf(periods[0][1]) };
}

// 料金表と読めなかった店で、読み取りが告知の画像かを見る。告知・読めない別の画像なら unknown の行、そうでなければ null（今までの理由のまま）。
//   期間の後（変換する時刻 now の日本時間の日か読んだ日が、終わりの翌日より後）: notice_unclear（終わった告知。読み直すまで）。
//   today ではなく now で見る（today は読んだ日の代わりにしか使わない約束。本番では同じ日）
//   画像を確かめてから STALE_DAYS を過ぎた: notice_unclear（今も告知か分からない）
//   期間の前（読んだ日が始めより前）: period_no_table（期間の告知だけを見せていて、今の料金表を見せていない）
//   期間の中（読んだ日が始め〜終わりの翌日）: contact_only（公式に数字なし。期間と確かめた日を detail に）
//   2 回の期間が違う・番号 0 でない画像で 2 回の読み取りに表も告知の文も無い: notice_unclear（unreadable は v3 の見張りが壊れに数える。番号 0 の画像は今までどおり）
function noticeRow(id, shop, readDate, now) {
  const number = kanReadImage(shop, id);
  const where = `公式の店ページの 30 分料金のタブ（画像 番号 ${number}）`;
  const row = (reason, detail) => ({ id, status: 'unknown', reason, detail: detail.slice(0, 190) });
  const notice = readNotice(shop.reads, readDate);
  if (notice?.reason) return { row: row('notice_unclear', `${where}の告知の 2 回の読み取りで、期間が違います`), reason: 'notice-differ' };
  if (notice) {
    const span = `${notice.from}〜${notice.to}`;
    const day = dayOf(readDate);
    const end = dayOf(notice.to) + NOTICE_OVERNIGHT;
    if (day > end || dayOf(jstDate(now)) > end) {
      return { row: row('notice_unclear', `${where}は、期間（${span}）の終わった告知を見せています（確かめた日 ${readDate}）`), reason: 'notice-ended' };
    }
    const seen = kanLastSeen(shop);
    if (!seen || now - seen > STALE_DAYS * DAY_SECONDS) {
      return { row: row('notice_unclear', `${where}の告知（${span}）を確かめてから ${STALE_DAYS} 日を過ぎています（確かめた日 ${readDate}）`), reason: 'notice-stale' };
    }
    if (day < dayOf(notice.from)) {
      return { row: row('period_no_table', `${where}は、料金表の代わりに告知を見せています: ${span} の料金は店舗に直接お問い合わせ（期間の前。確かめた日 ${readDate}）`), reason: 'notice-before' };
    }
    return { row: row('contact_only', `${where}の告知: ${span} の料金は店舗に直接お問い合わせ（2 回の読み取りが一致。確かめた日 ${readDate}）`), reason: 'notice' };
  }
  const openEnd = openEndNoticeRow(shop, readDate, now, where, row);
  if (openEnd) return openEnd;
  const reads = Array.isArray(shop.reads) ? shop.reads.filter((html) => typeof html === 'string') : [];
  if (number !== 0 && reads.length >= 2 && !reads.some((html) => /<table/i.test(html))) {
    return { row: row('notice_unclear', `${where}の画像を読みましたが、料金表とも決まった告知の文とも読めません: ${norm(noticeTextOf(reads[0])).slice(0, 60)}`), reason: 'tab-unread' };
  }
  return null;
}

// ---- 終わりの日付が始めより前の告知（2026-12-24。POLICIES 2.5 の終わり） ----
// 「2026年11月29日~2026年1月11日までの料金につきましては、店舗に直接お問い合わせください。」のように、書かれた終わりが始めより前の告知
// （kan-182）。公式の誤記か、2 回とも同じ読み違いかは記録から決められない。直した期間は作らない（readNotice は今までどおり null）。決めるのは「タブが料金表の代わりに
// 問い合わせを案内している」ことだけ。読むのは、始めが 11・12 月、終わりが 1 月、2 つの年が書いてあって同じ形だけ（ほかの逆順は読まない）。
// writtenFrom は書かれた始め。stop は、書かれた始めより後で最初に来る、終わりと同じ月日。期間の終わりとしてではなく、
// これより後は公式に数字なしと言わない（不明の側へ戻す）ためだけに使う。金額は出さない
// 書かれた始めが、画像を読んだ日（checked_at。同じ画像は読み直さないので、確かめ直しても進まない）より OPEN_END_AHEAD_DAYS を超えて先なら、
// 始めの年も信じられない（いまの期間の告知の年が 2 つとも 1 年後の形。始めは 10 か月以上先になる）ので読まない（notice_unclear のまま）
const OPEN_END_AHEAD_DAYS = 60;
export function readOpenEndNotice(reads) {
  if (!Array.isArray(reads) || reads.length < 2 || !reads.every((html) => typeof html === 'string')) return null;
  if (reads.some((html) => /<table/i.test(html))) return null;
  const found = [];
  for (const html of reads) {
    const match = NOTICE.exec(norm(noticeTextOf(html)));
    if (!match) return null;
    const [, year1, month1, day1, year2, month2, day2] = match;
    if (year1 === undefined || year1 !== year2) return null;
    if (Number(month1) < 11 || Number(month2) !== 1) return null;
    const date = (year, month, day) => `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const writtenFrom = date(year1, month1, day1);
    const writtenTo = date(year2, month2, day2);
    const stop = date(String(Number(year1) + 1), month2, day2);
    // 暦に無い日付は読まない
    if ([writtenFrom, writtenTo, stop].some((value) => isoOf(dayOf(value)) !== value)) return null;
    found.push({ writtenFrom, writtenTo, stop });
  }
  return found.every((one) => JSON.stringify(one) === JSON.stringify(found[0])) ? found[0] : null;
}

// 判定は noticeRow の告知と同じ順（終わった・確かめてから時間がたった・始まる前・中）
function openEndNoticeRow(shop, readDate, now, where, row) {
  const notice = readOpenEndNotice(shop.reads);
  if (!notice) return null;
  const { writtenFrom, writtenTo, stop } = notice;
  const readAt = timeOf(shop.checked_at);
  if (!(readAt > 0) || dayOf(writtenFrom) - dayOf(jstDate(readAt)) > OPEN_END_AHEAD_DAYS) return null;
  const written = `${writtenFrom} から（終わりの表記 ${writtenTo} は始めより前で、期間の終わりは不明）`;
  const last = dayOf(stop) + NOTICE_OVERNIGHT;
  if (dayOf(readDate) > last || dayOf(jstDate(now)) > last) {
    return { row: row('notice_unclear', `${where}の告知 ${written}は、古くなった告知かもしれません（確かめた日 ${readDate}）`), reason: 'notice-ended' };
  }
  const seen = kanLastSeen(shop);
  if (!seen || now - seen > STALE_DAYS * DAY_SECONDS) {
    return { row: row('notice_unclear', `${where}の告知 ${written}を確かめてから ${STALE_DAYS} 日を過ぎています（確かめた日 ${readDate}）`), reason: 'notice-stale' };
  }
  if (dayOf(readDate) < dayOf(writtenFrom)) {
    return { row: row('period_no_table', `${where}は、料金表の代わりに告知を見せています: ${written}の料金は店舗に直接お問い合わせ（始まる前。確かめた日 ${readDate}）`), reason: 'notice-before' };
  }
  return { row: row('contact_only', `${where}の告知: ${written}の料金は店舗に直接お問い合わせ（2 回の読み取りが一致。確かめた日 ${readDate}）`), reason: 'notice-open-end' };
}

const SHOP_REASON = {
  'image-changed': 'unreadable',
  // 公式の店ページが 30 分料金のタブに、読み取った画像とは別の画像を見せている店（タブの画像が替わり、まだ取れていない・読めていない）。
  // 期間の料金の告知の可能性があるが、画像の中身は読んでいないので断定しない。
  // unreadable にすると v3 の見張り（validate_data.py の _v3_broken_reason）が壊れと数え、告知の期間のあいだ毎回 ::error:: になる
  'page-image': 'notice_unclear',
  // 番号 0 でない画像の料金表（タブの期間用の枠。期間の料金表かもしれないので金額にしない。2026-12-20）
  'tab-table': 'notice_unclear',
  'single-read': 'unreadable',
  'reads-differ': 'unreadable',
  period: 'period_undatable',
  'tax-excluded': 'tax_excluded',
  implausible: 'implausible',
};

// today は変換する日。画像を読んだ日（readDateOf）が分からないときだけ使う。now（UNIX 秒）は店ページを確かめた時刻の古さを見る基準
export function convertShop(id, shop, { today = todayJst(), updatedAt = null, now = Math.floor(Date.now() / 1000) } = {}) {
  const unknown = (reason, detail) => ({ id, status: 'unknown', reason: SHOP_REASON[reason] ?? 'unreadable', detail: String(detail ?? reason).slice(0, 190) });
  // 画像が変わったのに読めていない店は、読んだ金額が今の画像のものと限らない
  if (shop.latest_key !== undefined && shop.latest_key !== shop.key) return { row: unknown('image-changed') };
  // 公式の店ページが 30 分料金のタブに見せている画像が、読み取った画像だと確かめられていない店は、金額を出さず不明にする。
  // 画像の中身は読んでいないので、期間料金の告知とは断定しない。別の画像を見せている店（page-image）は notice_unclear、ほかは unreadable（理由は detail）
  const problem = kanPageProblem(shop, now, id);
  if (problem) return { row: unknown(problem.reason, problem.detail), reason: problem.reason };
  const readDate = readDateOf(shop, { updatedAt, today });
  const read = readShop(shop.reads, { today: readDate });
  if (read.reason) return noticeRow(id, shop, readDate, now) ?? { row: unknown(read.reason, read.detail ?? read.reason), reason: read.reason };
  const number = kanReadImage(shop, id);
  if (number !== 0) {
    return { row: unknown('tab-table', `公式の店ページの 30 分料金のタブの画像（番号 ${number}）は料金表ですが、番号 0 でない画像は期間用の表のことがあるので、金額は番号 0 の画像からだけ出します`), reason: 'tab-table' };
  }
  let built;
  try {
    // タブの文にも「ひとりカラオケ(9:00~18:00)…+50円」がある店は、画像の「お一人様+¥55」と時間の範囲が違うので、1 名様だけを不明にする
    built = buildRow(id, kanTabSolo(shop.page) ? { ...read, solo: { state: 'unknown' } } : read);
    const said = kanTabText(shop.page);
    // 金額が変わる条件の文だけを告知の欄に載せる（アプリはこの欄を警告として見せる）。学生証・混雑時などは注記に足す
    const extra = said.filter((text) => /^★(?:FirstClass|ひとりカラオケ)/.test(text));
    const rest = said.filter((text) => !extra.includes(text));
    if (built.row && extra.length) built.row.notices = extra.map((text) => ({ text, from: null, to: null }));
    if (built.row && rest.length) built.row.notes = [...(built.row.notes ?? []), ...rest];
  } catch (error) {
    return { row: unknown('conversion_error', error.message), reason: 'conversion_error' };
  }
  if (built.reason) return { row: unknown(built.reason), reason: built.reason };
  return { row: built.row, read };
}

// source/ocr.json 全体 → 行と集計
export function convertKan(source, { today = todayJst(), now = Math.floor(Date.now() / 1000) } = {}) {
  const rows = [];
  const lastSeen = {};
  const reasons = {};
  for (const [key, shop] of Object.entries(source.shops ?? {})) {
    // 記録が壊れた店（null・型の違い・読みが文字列でない）は、その店だけ変換の失敗にする。1 店のせいで館の全店を止めない（C7-06）
    const broken = !shop || typeof shop !== 'object' || Array.isArray(shop);
    if (broken ? !String(key).startsWith('kan-') : shop.chain !== 'カラオケ館') continue;
    let result;
    try {
      if (broken) throw new TypeError('店の記録が object ではありません');
      result = convertShop(key, shop, { today, updatedAt: source.updated_at ?? null, now });
      lastSeen[key] = kanLastSeen(shop);
    } catch (error) {
      result = { row: { id: key, status: 'unknown', reason: 'conversion_error', detail: String(error?.message ?? error).slice(0, 190) }, reason: 'conversion_error' };
      lastSeen[key] = 0;
    }
    rows.push(result.row);
    if (result.row.status === 'unknown') reasons[result.reason ?? result.row.detail] = (reasons[result.reason ?? result.row.detail] ?? 0) + 1;
  }
  return { rows, lastSeen, reasons };
}

// v2 が読める店か（試験・報告用）
export function v2Reads(shop, { today, now }) {
  return !convertKanShop(shop, { today, now }).reason;
}

// ---- コマンド ----

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const today = option('today', todayJst());
  const sourcePath = resolve(ROOT, option('source', 'source/ocr.json'));
  const out = resolve(ROOT, option('out', 'build/v3/kan.jsonl'));
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
  const { rows, reasons, lastSeen } = convertKan(source, { today });
  const priced = rows.filter((row) => row.status === 'priced').length;
  const result = writeLines(out, NAME, rows);
  // 店ごとの確認日時（manifest の checked_at・fresh 用）。--last-seen で書き出す
  const lastSeenPath = option('last-seen', null);
  if (lastSeenPath) writeFileSync(resolve(ROOT, lastSeenPath), `${JSON.stringify(lastSeen, null, 1)}
`, 'utf8');
  console.log(`kan: ${priced} / ${rows.length} 店を配ります（${result.bytes} バイト）`);
  for (const [reason, count] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) console.log(`  ${reason}: ${count}`);
}
