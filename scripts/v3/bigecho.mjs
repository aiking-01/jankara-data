// ビッグエコーの v3 変換。source/chain_prices.json（店ページの記録）→ build/v3/bigecho.jsonl。
// 仕様は schema/v3/SPEC.md、変換の決まりは scripts/v3/README.md、実装の正は jankara/docs/report/06-integrated-design.md。
//
// 料金表の読み方（30 分料金・フリータイム・パック・1 人の追加料金）は v2 の scripts/web/bigecho.js をそのまま使う（読むだけ）。
// v2 との違いは、料金が変わる期間の告知で店ごと外すのをやめ、告知を期間（表は "?"）として書くこと:
//   - 告知の期間の外で取った日付のない表だけを通常の表（base）とみなす。期間の中で取った表は通常の表とみなさない（R4(b) は採らない）。
//   - 日付の年は、過去形の告知は直近の過去、未来形は直近の未来、時制の無い告知は一番近い回で決める（R6）。
//   - 告知の日付を読めない店は unknown（period_undatable）。
//   - 期間の中で取った表しか無い店は unknown（period_no_table）。
//   - 出力は元データ（店ページと取った日 checked_at）だけで決まり、変換する日（today）に依らない。取った日にも、なるべく依らない
//     （IFAIL2-01。select_changes.py は 1 店でも変われば全店の checked_at を進めるので、中身が同じ店の行が毎日書き換わらないように）:
//     detail に取った日を書かない。取った日より前に終わった期間も捨てない（元データから告知が消えたときだけ消える。先の日の金額は
//     変えない）。料金の告知の段落にある日付だけの文（near）も、取った日からの近さで選ばずにすべて期間 "?" にする。
//     取った日に依るのは、日付の年の決め方（年の無い日付は取った日に一番近い回。時制のある告知は取った日の前か後）と、
//     「期間の中で取った表か」（period_no_table。内容の変わった日が元データに無いので、保守的に取った日で決める）だけ。
//   - 日付の付いた表（見出し・時間帯・題・列見出しに日付がある表）は、通常の表に使わない。
//     日付つきの 30 分表（readDatedTables。DATED_TABLES で切れる）は、書いてある日だけその日の期間の表（DATED_LABEL）にする。
//     少しでも読み切れない表・日付は使わない（読める店が減るのは構わない。書かれていない日・別の列・古い年の金額を出さない）:
//       日付の並びは「M/D」「D」を「・ , 、」でつなぐ形。空白だけの区切りのあとは M/D だけ。月をまたぐ D は 7 日以内（IMUTATE-01・BE-03）。
//       並びに 1 つでも読めない項目があれば、その表の日付は全部使わない。
//       年は並びごとに 1 回だけ決める: 最初の日が基準の日の 60 日前〜90 日後にちょうど 1 回入る年（無ければ使わない）。後の日はその次の日。
//       基準の日は、その表（見出し・日付の欄・行のセル）を最初に見た日（取得が記録する dated_since。datedSectionBase）。無ければ
//       料金の表が最後に変わった日（content_at。datedBaseDay）。どちらも無い記録（各店の次の取得まで）は取った日。
//       並び全体が 120 日を超える・曜日の括弧（「(土)」「(祝)」）が合わない・見出しと行の列数が違う表は使わない（BE-02・IMUTATE-06・03）。
//       ある日の表に無い時間帯（開店から表の最初の帯まで・帯の間・最後の帯から閉店まで）は "?"（ISAMPLE-02・IMUTATE-04）。
//       学生の列は、注記が学割・学生と会員を同じ文で言う店では決められないので "?"（studentRule。ISAMPLE-01）。
//       表全体が会員の料金だと書いた店は、学生・シニアの列を "?"（memberOnlyClasses。FIXCONV-01・G2-conv-02）。
//     通常の表が使えず、上の読み方でも読めない店だけ、広い読み方（readDatedTablesWide）を試す。使うのは「その日に当たる表が全部読めて、
//       列が 1 つに決まる日」だけ。読めない表が当たりうる日（始まりだけの日付はその日から後、終わりだけの日付はその日まで）は全部使わない。
//       日付の無い表は、注記が日を書いているか「特別料金の価格となります」と書いてあるときだけ。告知の期間の中で取ったことは根拠にしない。
//       曜日の扱いを変える文（「12/25-12/30は土曜日料金」）は反映し、どの表・どの日か決められない文の日は使わない。
//     どちらの読み方の表も、使う前に店ページの文を 1 文ずつ見る（watchSentences。bigecho/sentences.mjs）。料金に触れる文は「読んでよい文」だけを
//       通し、知らない文は、日付があればその日を、無ければ店ごと使わない。通常の表を使う店は、日付のある文の日だけを "?" にする（watchedPeriods）。
//     読めなかった日付つきの表の日は、読める範囲で期間（表は "?"）にする。日付も読めなければ店ごと period_undatable（BE-01）。
//     通常の表（base）が使える店では、日付つきの表の日も期間の表になる（その日は base ではなくなる）。通常の表が無い店は base "?" のまま。
//     表が変わらないまま取った日だけ進んだ記録は、基準の日（dated_since・content_at）が古いままなので、表の日付は過去になり使われない
//     （翌年の同じ月日に去年の表を当てない）。お知らせ・営業時間・ほかの表だけが変わっても、その表の基準の日は進まない（IMUTATE2-03）。
//     限界: dated_since も content_at も無い記録（各店の次の取得まで）は取った日に近い年と読む。見出し・日付の欄・金額（行のセル）が
//     1 字でも変わった表は新しい表として、変わった日を基準にする（G1-conv-03）。止めるときは DATED_TABLES を false にする。
//   - 期間の料金の数字が店ページに無い店: 店舗に問い合わせるよう書いた告知の期間の中なら contact_only、書いていなければ理由を変えず
//     detail の決まった形で根拠を残す（台帳だけが読む）。文の読み方と条件は bigecho/absence.mjs。閉店の告知の日を過ぎた店は closed。
//   - 1 名様の注記だけが読めない店は、1 名様の金額だけを言うと決まる文（SOLO_ONLY）に限って外し、1 名様は全部 "?" で表を読む。
//
// 使い方: node scripts/v3/bigecho.mjs [--today YYYY-MM-DD] [--source <chain_prices.json>] [--out <本体.jsonl>] [--policies <policies.json>]
//   書き出しの検査の日の優先は、policies の chain/bigecho の day_precedence（common と同じ。unknown は lib の既定）。
//   today は日本時間の今日（省略時は CONVERT_TODAY、無ければ現在）。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as B from '../web/bigecho.js';
import {
  CAUTION_IDS, CUSTOMERS, addCautionPeriods, addDays, categoryOf, cautionHasEtc, cautionWindows, cautionWordsOf, clockToMinutes, dateAttrs, dayNumber, dedupeTables, fromDayNumber, isDate, jstDate, labelToDays, minutesToClock,
  parseLastEntry, parseWindow, periodsFromDays, pickRows, presentCustomers, pricesArray, unknownOrder, validateRow, weekdayOf, writeLines,
} from './lib.mjs';
import { buildCommonRows, loadCautions, loadPolicies, nationalHolidays } from './common.mjs';
import { absenceWithTables, absenceWithoutTables, closedDay } from './bigecho/absence.mjs';
import { noticesByBlock, plainNotes, readWithColumns, twoDrinksOf } from './bigecho/columns.mjs';
import { agreeMinimum, bandEdges, baseMinimums, cutEdges, orderMinimums, readsBandTime, splitEdges, weeklyCut, withMinimum } from './bigecho/edges.mjs';
import { classesIn, classesSaid, isPlanTable, labelParts, limitsClass, limitsInPlan, readsRegular, readsRegularLabel } from './bigecho/regular.mjs';
import { askedOutside, gapsBetween, normalSections, normalTables, notedAt, omitsFixed, openAsClose, readsNormal, withoutBareHeadings, withoutOddWindows } from './bigecho/rest.mjs';
import { aboutBirthday, aboutBooking, aboutCollabRoom, noticePeriod, opensEarlier, restatesHours, sameAsWeekday, tidySection, withoutLongPlanSpans } from './bigecho/labels.mjs';
import { readsLabel, readsUndated } from './bigecho/reading.mjs';
import { DATE_ONLY, DATES_HEAD, DAY_ROW, compactRest, evenDays, leavesDay, datedOther, hoursSentence, mentionsPrice, namesDay, namesWinter, namedDays, namesMonth, onlyAboutPlans, plansOnly, saysChange, saysNormalPrice, saysNotNow, scopeOf, sentenceKind, unitsOf, winterSpan } from './bigecho/sentences.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

// 書き出しの検査に使う日の優先は、公開する common と同じ規則（data/v3/policies.json の chain/bigecho の day_precedence を
// common.mjs と同じ作り方で読む。期限切れは unknown）。unknown なら undefined（lib の既定 = publish_v3 の precedences と同じ扱い）。
// 固定の優先（祝前 > 祝日 > 曜日）は持たない（2026-11-30 に unknown にした。POLICIES.md 2.2）
export function commonPrecedence(name, { today, policies = loadPolicies() } = {}) {
  const { rows } = buildCommonRows(policies, { today });
  const rule = rows.find((line) => line.kind === 'chain' && line.name === name)?.rules?.day_precedence;
  return rule && rule !== 'unknown' ? rule.v : undefined;
}

const DAY_MS = 86400000;
// 日付つきの 30 分表（「12/1~3・7~10」の列、「【11/27~12/13】」の見出し）を、書かれた日の期間の表として読むか。
// false にすると 770a8c6 より前の動き（日付つきの表は使わず、その日付は期間 "?"）。読み取りに問題が残ったまま出荷するときに切る口
export const DATED_TABLES = true;
const ONE_DRINK_TEXT = '1ドリンク別（ワンドリンクの注文が必要）';
const UNREAD_PLAN_NOTE = '一部のプラン（読み取れなかったフリータイム・パックなど）は掲載していません';
const COURSE_NONE = '飲み物の指定なし';

class Unreadable extends Error {
  constructor(detail, reason = 'unreadable') {
    super(detail);
    this.detail = detail;
    this.reason = reason;
  }
}

// ---- 告知の期間 ----

// 文の時制。過去形（「改定をいたしました」）は直近の過去、未来形（「改定いたします」）は直近の未来の日付として読む（R6）
const PAST = /(?:いたしました|致しました|しました|になりました|となりました|させて(?:いただ|頂)きました|でした)(?!ら)/;
// 「となります」「なります」は現在の状態の言い方にも使うので未来形に数えない
const FUTURE = /予定|(?:いた|致)します|させて(?:いただ|頂)きます|(?:変更|改定|適用)します/;
export function tenseOf(sentence) {
  if (PAST.test(sentence)) return 'past';
  if (FUTURE.test(sentence)) return 'future';
  return null;
}

const monthLast = (y, m) => B.lastDayOf(y, m);
const dayIn = (y, m, d) => dayNumber(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);

// 1 つの日付の項目（kind: single / open / end）を、年を決めて [始まり, 終わり]（日の番号。開いた側は ±Infinity）にする
function resolveSimple(item, refDay, tense) {
  const refYear = new Date(refDay * DAY_MS).getUTCFullYear();
  const years = item.a.y ? [item.a.y] : [refYear - 1, refYear, refYear + 1];
  const options = [];
  for (const y of years) {
    const last = item.a.d ?? monthLast(y, item.a.m);
    if (last > monthLast(y, item.a.m)) continue;
    const first = item.a.d ?? 1;
    const lo = dayIn(y, item.a.m, first);
    const hi = dayIn(y, item.a.m, last);
    const iv = item.kind === 'open' ? [lo, Infinity] : item.kind === 'end' ? [-Infinity, hi] : [lo, hi];
    options.push({ iv, anchor: item.kind === 'end' ? hi : lo });
  }
  if (!options.length) return null;
  const dist = ({ iv: [s, e] }) => (s <= refDay && refDay <= e && item.kind === 'single' ? 0
    : Math.min(Number.isFinite(s) ? Math.abs(s - refDay) : Infinity, Number.isFinite(e) ? Math.abs(e - refDay) : Infinity));
  const gap = (option) => Math.abs(option.anchor - refDay);
  // 月だけの 1 項目（「12月の繁忙日は…させていただきます」）は、取った日がその月の中なら未来形でもその月（月の初めを過ぎただけで
  // 翌年の同じ月に読まない。読み違えると、その月に通常料金を出し、取った日が進むだけで期間が 1 年ずれる。IFAIL2-01）
  const current = ({ iv: [s, e] }) => item.kind === 'single' && s <= refDay && refDay <= e;
  let pool = options;
  if (tense === 'past') pool = options.filter((option) => option.anchor <= refDay);
  else if (tense === 'future') pool = options.filter((option) => option.anchor >= refDay || current(option));
  if (!pool.length) return null; // 時制と合う日付が無い（過去形なのに過去の回が無いなど）は読めないものとして扱う
  return pool.sort((a, b) => (dist(a) - dist(b)) || (gap(a) - gap(b)))[0].iv;
}

// periodItems の 1 項目 → [始まり, 終わり] か null
export function resolveItem(item, refDay, tense) {
  if (item.kind === 'range') return B.resolvePeriod(item, refDay);
  return resolveSimple(item, refDay, tense);
}

const isoOf = (n) => (Number.isFinite(n) ? fromDayNumber(n) : null);

// 日付の直後に続く「,7~10」「・13日~17日」のような日だけの並びに、月を補う（「12/4~6,11~13」→「12/4~6,12/11~12/13」）。
// v2 の読み方は日だけの続きの範囲を拾わない（v2 は 1 つでも重なれば店ごと外すので困らない）。v3 は拾い損ねた期間の日に
// 通常の金額を出してしまうので、続きも期間として読む。月は前の日付から引き継ぎ、日が戻れば翌月にする
const DAY_ITEM = String.raw`(\d{1,2})日?(?:\([^)]{1,6}\))?`;
// 日付の始まる所。数・時刻の続き（「10:1/…」）だけを外し、見出しの「：」「/」「…」（「休業日：1/19」）と、時刻の後の「：」（「24:00：1/19」）の後は読む
const NOT_NUMBER = String.raw`(?:(?<=\d:\d\d:)|(?<!\d)(?<!\d[/.:]))`;
const LIST_HEAD = new RegExp(String.raw`${NOT_NUMBER}(\d{1,2})[/月](\d{1,2})日?(?:\([^)]{1,6}\))?(?:[~〜～\-](?:(\d{1,2})[/月])?(\d{1,2})日?(?:\([^)]{1,6}\))?)?`, 'g');
const LIST_TAIL = new RegExp(String.raw`^([,、・]\s*${DAY_ITEM}(?:[~〜～\-]${DAY_ITEM})?(?![\d/:時分円名歳人月倍%]|\.\d))+`);
const ONE_TAIL = new RegExp(String.raw`[,、・]\s*${DAY_ITEM}(?:[~〜～\-]${DAY_ITEM})?`, 'g');
// 「2026年12/1~2027年1/3」の年つきの M/D を「2026年12月1日」にする。v2 の日付の読み方は「年」と「/」の混ざった形の年を
// 読まず、残った「2027年」が範囲の「~」と日付の間に入って範囲にならない（12/1 と 1/3 の 2 つの日だけになり、間の日に
// 通常の金額が出る。be-1014 など）。v2 の関数は変えず、v3 が渡す文だけを直す
const YEAR_SLASH = /(20\d{2})年(\d{1,2})\/(\d{1,2})(?![\d/])(?:日(?!曜))?/g; // 「2027年1/10日(日)」の「日」も
// 「12/1(火)~翌年1月/7(木)」「12/1~翌年1/7」も同じ（終わりが読めず、期間の中なのに通常の金額が出る。be-0701）。終わりの年は始まりから決まる
const NEXT_YEAR = /([~〜～]|から)\s*翌年\s*(?:(\d{1,2})月\/(?=\d)|(?=\d{1,2}[/月]\d))/g;
export const yearSlashDates = (text) => String(text ?? '').replace(YEAR_SLASH, '$1年$2月$3日').replace(NEXT_YEAR, (_, mark, month) => (month ? `${mark}${month}/` : mark));

// 日付をつなぐ語（「1/19(火)と20(水)」「1月19日および20日」「1/19(火)／20(水)」）を「・」にそろえる。後ろが日付・「N日」・「N(曜)」・「Nは」のときだけ
// （「12/24と2時間」「12/1から3日間」は日付の並びではない）。区切りの無い並びは、後ろが「N(曜)」「N日は」などのときだけ（「1/19(火) 1日フリータイム」は並びではない）
const JOIN_WEEKDAY = String.raw`\([月火水木金土日祝・]{1,5}\)`;
const JOIN_BEFORE = String.raw`(?<=\d{1,2}[/月]\d{1,2}日?(?:${JOIN_WEEKDAY})?|\d日(?:${JOIN_WEEKDAY})?|[・,、~〜\-]\s?\d{1,2}(?:${JOIN_WEEKDAY})?)`;
const JOIN_DAY = String.raw`\d{1,2}(?:日(?!間|前|目)|${JOIN_WEEKDAY})`;
const JOIN_WORD = String.raw`\s?(?:[・,、]\s?)?(?:と|や|及び|および|並びに|ならびに|または|又は|もしくは|そして|それから|&|\+|\||;)\s?`;
const JOINS = [
  new RegExp(String.raw`${JOIN_BEFORE}${JOIN_WORD}(?=(?:20\d{2}[年/])?\d{1,2}[/月]\d{1,2}|${JOIN_DAY}|\d{1,2}\s?(?:[はのも・,、~〜]|$))`, 'g'),
  new RegExp(String.raw`(?<=\d日|\d(?:日)?${JOIN_WEEKDAY})\s?/\s?(?=\d{1,2}[/月]\d{1,2}|${JOIN_DAY})`, 'g'),
  new RegExp(String.raw`(?<=\d日|\d(?:日)?${JOIN_WEEKDAY}|\d/\d{1,2}(?=\s))\s?(?=\d{1,2}(?:日?${JOIN_WEEKDAY}|日(?:[はも・,、~〜]|$)))`, 'g'),
];
export function evenJoins(text) {
  let out = evenDays(text);
  for (let i = 0, before = null; i < 12 && out !== before; i += 1) {
    before = out;
    for (const pattern of JOINS) out = out.replace(pattern, '・');
  }
  return out;
}

export function expandDayLists(text) {
  // v2 の日付の読み方は「/」「.」「10:00:」の直後の日付を読まないので、空白で切る（「休業日/1/19」）
  const src = evenJoins(yearSlashDates(text)).replace(/((?<!\d)[/.]|\d:\d\d:)(?=\d{1,2}[/月]\d)/g, '$1 ');
  let out = '';
  let at = 0;
  LIST_HEAD.lastIndex = 0;
  for (let head = LIST_HEAD.exec(src); head; head = LIST_HEAD.exec(src)) {
    const end = head.index + head[0].length;
    const tail = LIST_TAIL.exec(src.slice(end));
    if (!tail || (head[1] && Number(head[1]) > 12)) continue;
    let month = Number(head[3] ?? head[1]);
    let last = Number(head[4] ?? head[2]);
    const wrap = (day) => {
      if (day < last) month = (month % 12) + 1;
      last = day;
      return `${month}/${day}`;
    };
    const expanded = tail[0].replace(ONE_TAIL, (_, a, b) => {
      const first = wrap(Number(a));
      return b === undefined ? `,${first}` : `,${first}~${wrap(Number(b))}`;
    });
    out += src.slice(at, end) + expanded;
    at = end + tail[0].length;
    LIST_HEAD.lastIndex = at;
  }
  return out + src.slice(at);
}

// 始まりの日付・「～」・終わりの日付が別の行に分かれた告知（「2026年11月27日（金）\n～\n2027年1月3日（日）」）を 1 行にする。
// 文は改行で分けるので、そのままでは日付が 2 つの単日になり、取った日より前の始まりが捨てられて期間が最後の 1 日だけになる（ILIFE-01）。
// つなぐのは、前の行が日付で終わり、次の行が日付で始まるときだけ（「～ お知らせ ～」のような飾りの行はつながない）
const SEP_ONLY = /^(?:[~〜\-‐–—ー]|から)$/;
const ENDS_WITH_DATE = /(?:\d{1,2}日|\d{1,2}月|\d{1,2}[/.]\d{1,2})(?:\([^)]{1,6}\))?$/;
const STARTS_WITH_DATE = /^(?:令和|20\d{2}[年/.\-]|\d{1,2}[/.月]\d)/;
export function joinDateLines(paragraph) {
  const lines = String(paragraph ?? '').split('\n');
  const flat = (line) => B.norm(line ?? '');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const prev = out.length ? flat(out.at(-1)) : '';
    const cur = flat(lines[i]);
    if (prev && SEP_ONLY.test(cur) && ENDS_WITH_DATE.test(prev) && STARTS_WITH_DATE.test(flat(lines[i + 1]))) {
      out[out.length - 1] += `${cur}${lines[i + 1]}`;
      i += 1;
      continue;
    }
    const sepAtEnd = /[~〜]$/.test(prev) && ENDS_WITH_DATE.test(prev.slice(0, -1)) && STARTS_WITH_DATE.test(cur);
    const sepAtStart = ENDS_WITH_DATE.test(prev) && /^[~〜]/.test(cur) && STARTS_WITH_DATE.test(cur.slice(1));
    if (prev && (sepAtEnd || sepAtStart)) {
      out[out.length - 1] += lines[i];
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

// 店ページ全体から、告知の期間を集める。告知の探し方は v2 の specialPeriod と同じ（同じ語・同じ文の分け方）で、
// 「今日から先にあるか」で選ばずにすべて集める。
// 返す値: { items: [{ from, to, text, tense, kind }], undatable: [text] }。undatable は日付を決められなかった告知の文
export function collectAnnouncements(shop, refDay) {
  const notice = shop.notice ?? '';
  const priceNotes = shop.price_notes ?? [];
  const sections = shop.sections ?? [];
  const items = [];
  const undatable = [];
  // 注意する幅（collectCautions）が見るもの: 日付のある文脈で読んだ期間。
  //   intervals: 文自身の日付の期間・同じ段落のほかの文の日付で期間にされた告知の期間（"段落の番号\n文" → [[from, to]]）
  //   datedSections: 期間として読める日付つきの表（始まりも終わりもある期間か、日の並びが読めた表の番号 → その期間）
  const intervals = new Map();
  const datedSections = new Map();
  const noteInterval = (map, key, iv) => map.set(key, [...(map.get(key) ?? []), iv]);
  const seen = new Set();
  const add = (from, to, sentence, tense, kind) => {
    const key = `${from}|${to}|${sentence}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ from, to, text: sentence, tense, kind });
  };
  const push = (item, sentence, tense) => {
    const iv = resolveItem(item, refDay, tense);
    if (!iv) {
      undatable.push(sentence);
      return false;
    }
    add(iv[0], iv[1], sentence, tense, item.kind);
    return iv;
  };
  const paragraphs = [notice, ...priceNotes, ...sections.map(B.sectionParagraph)].map(joinDateLines);
  const posted = 1 + priceNotes.length;
  for (const [index, paragraph] of paragraphs.entries()) {
    const sentences = B.sentencesOf(paragraph).map(expandDayLists);
    let around = null;
    for (const sentence of sentences) {
      const own = B.periodItems(sentence, true);
      if (own.length) {
        // 「12/1(火)から1/3(日)まで冬季料金とさせて頂きます」のように、日付のある文で特別な時期の料金だと言い切ったもの
        // （isSeasonPrice）も期間にする。v2 の isDatedChange は「変更」などの語が無いと拾わず、be-0631・be-0786 は
        // 冬季料金の期間に通常の金額が出ていた（v2 は告知で店ごと外すので困らない）
        if (B.isDatedChange(sentence) || B.isSeasonPrice(sentence)) {
          for (const item of own) {
            const iv = push(item, sentence, tenseOf(sentence));
            if (iv) noteInterval(intervals, `${index}\n${sentence}`, iv);
          }
        }
        continue;
      }
      if (!B.isPriceChange(sentence)) continue;
      // 日付が同じ文にない告知は、同じ段落のほかの文の日付で読む（v2 と同じ）
      around ??= sentences.flatMap((other) => B.periodItems(other, B.isPriceChange(other)).map((item) => ({ item, other })));
      let strong = 0;
      const strongRanges = [];
      for (const { item, other } of around) {
        // 料金の告知でない文の 1 日だけの日付（near）も、すべて期間にする。v2 は今日から 21 日先までに効くものだけ見るが、
        // v3 は取った日で選ぶと取り直すたびに期間が増減する（IFAIL2-01）。多めに "?" にするのは安全側
        if (!item.near) strong += 1;
        const iv = push(item, sentence, tenseOf(other));
        if (iv && !item.near) strongRanges.push(iv);
      }
      // 告知の欄だけ（表の注記は、同じ段落の見出しの日付で期間にされた文でも、今までどおり注意する文のまま）
      if (strong && index < posted) intervals.set(`${index}\n${sentence}`, strongRanges);
      if (index < posted && B.isSeasonPrice(sentence) && !strong) undatable.push(sentence);
    }
  }
  for (const [sectionIndex, section] of sections.entries()) {
    // v2 の tablePeriods と同じ条件（料金表の語があり、人数・学生などの条件の表でない）で、日だけの続きも読む
    const label = B.norm(`${section.heading} ${section.time} ${section.title}`);
    // 日付つきの 30 分表は、見出しや題に「学割」「名様」「限定」などがあっても、その日付を期間にする（BE-01）。
    // 日付つきの表として読めた日は、convertShop がその日の表で置き換える。読めなかった日は "?" のまま（通常の表を当てない）
    const datedSlot = isDatedSlotSection(section);
    if (!datedSlot && (!B.TABLE_WORD.test(label) || B.CONDITIONAL.test(label))) continue;
    const sentence = B.labelsOf(section).join(' ').trim();
    let found = 0;
    for (const text of B.labelsOf(section)) {
      for (const item of B.periodItems(expandDayLists(text), true)) {
        const iv = push(item, sentence, null);
        if (!iv) continue;
        found += 1;
        // 始まりと終わりのある期間か、日が決まった日。月だけ（「2025年4月改定」）・始まりだけ・終わりだけは、表の期間として読まない
        if (Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && (item.kind === 'range' || (item.kind === 'single' && item.a.d !== null))) noteInterval(datedSections, sectionIndex, iv);
      }
    }
    if (!datedSlot) continue;
    // 日付つきの表の読み方（dateLists）でも多めに読む（空白のあとの日だけの続き・離れて戻る日も読む。年は読んだ日に一番近い回）。
    // v2 の読み方が拾わない「12/1~3・7~10」の続きの日も "?" にする
    for (const text of datedTexts(section)) {
      for (const list of dateLists(text, { lenient: true }).lists) {
        const days = datesOfLists([list], refDay, { lenient: true });
        if (!days) continue;
        for (const [from, to] of dayRuns(days)) {
          add(from, to, sentence, null, 'range');
          noteInterval(datedSections, sectionIndex, [from, to]);
        }
        found += 1;
      }
    }
    // 日付つきの表なのに、日付をどちらの読み方でも決められない: どの日が表の日か言えないので店ごと不明
    if (!found) undatable.push(sentence);
  }
  // 特別な時期の料金の表や見出しなのに、期間の日付がどこにもない
  const undated = (paragraph) => !B.sentencesOf(paragraph).some((sentence) => B.dateTokens(sentence).length);
  for (const note of priceNotes) {
    const text = B.norm(note);
    if (B.SEASON_LABEL.test(text) && B.PRICE_WORD.test(text) && !B.MAYBE.test(text) && undated(note)) undatable.push(text);
  }
  for (const section of sections) {
    const label = B.norm(`${section.heading} ${section.time} ${section.title}`);
    if (B.SEASON_LABEL.test(label) && !B.MAYBE.test(label) && undated(B.sectionParagraph(section))) undatable.push(label);
  }
  return { items, undatable: [...new Set(undatable)], intervals, datedSections };
}

// ---- 日付の無い「GW・お盆などは料金が違う」の注記（U-04。POLICIES.md 4.1） ----
// 公式に日付が無いので、金額を推測せず、policies.json の cautions の幅を広めに取って不明（"?" の期間）にする（lib の addCautionPeriods）。
// 判定の単位は文。文を節（「、」「。」「…ますが」）に切り、否定・特別な部屋だけ・商品（ドリンク・メニューなど）の料金の節は、その節だけ取り除いて、残りで判定し直す
// （同じ文の別の節にある料金の差まで捨てない）。
//   - 表の注記（sections[].note）: 時期の語＋料金の差（厳密）、時期の語＋特別料金の言い切り（A-01）、料金の語があって言い方が決められない文（安全側）
//   - 表の見出し・時間帯・題・列見出し: 厳密だけ（表名の「年末年始料金」などは当てない）
//   - 告知の欄（notice・price_notes）: 断り書き（MAYBE）で厳密に当たる文。言い切りは、今までの isSeasonPrice の止めに加え、日付が無く厳密に当たる文も店ごと period_undatable
//   - 日付のある文脈（その文自身の日付・同じ段落のほかの文の日付で期間にされた告知・期間として読める日付つきの表の注記の言い切り）では、
//     その日付の期間が重なる幅の id だけを外し、残りの id は足す（「12/29~1/3は特別料金。お盆・GWなどの特別期間は…」は fuyu だけ外れる）。期間が取れなければ何も外さない
const CAUTION_PRICE = /料金|価格|室料|金額/;
// 料金の差を言う語。否定の形（変わりません・変更はございません）は数えない
const CAUTION_DIFF = /異な(?!り(?:は)?(?:ありません|ございません|ません))|変更(?!(?:は)?(?:ありません|ございません|ません|ない))|変わ(?!り(?:は)?(?:ありません|ございません|ません)|らな)|変動(?!(?:は)?(?:ありません|ございません|ません|ない))|UP|アップ|加算|増|高く?な|高い|上が|値上|割増|別料金/i;
// 「特別料金になります」「特別料金変更の可能性」「50円UP」「+100円」「100円増し」「休日料金となります」の形
const CAUTION_FORM = /特別(?:料金|価格)(?:に|と)(?:なり|なる)|特別(?:料金|価格)の?(?:変更|変わ|異な|変動|UP|アップ)|\d+円(?:UP|アップ|増し)|[+＋]\d+円|プラス\d+円|(?:休日|土日祝?|祝日|週末)料金(?:に|と)な/i;
// 料金の差でない文（クーポン・割引・プランの中止や休止・受付の終了・組数や時間の制限・収容・営業時間）。言い方が決められない文（安全側）の除外
const CAUTION_NOT_PRICE_CORE = /クーポン|割引|中止|休止|受付|終了|組数|\d組|組まで|収容|定員|営業時間|時間制限|時間短縮/;
const CAUTION_NOT_PRICE = new RegExp(`${CAUTION_NOT_PRICE_CORE.source}|利用(?:でき|いただけ|頂け)ません|ご利用(?:でき|いただけ|頂け)`);
// 特別料金の言い切り（「お盆は特別料金です」「特別料金にてご案内」「特別料金適用」）の「特別料金」。
// 「学生／学割／会員／シニア」が前に付く特別料金（会員の価格）は数えない。「特別料金期間」の形は、プランの可否の文（CAUTION_PLAN_OFF）でなければ数える
const CAUTION_SPECIAL = /(?<!学生|学割|会員様?|シニア)特別(?:料金|価格)(期間)?/g;
// 「◯◯は特別料金期間となり、フリータイムは対象外となります」のように、特別料金期間を述語で言い切る形（同じ文にプランの可否があっても料金の差の文）
const CAUTION_SPECIAL_PRED = /特別(?:料金|価格)期間(?:(?:と|に)な|です|でございます|のため|の為|につき)/;
const CAUTION_SPECIAL_BARE = /(?<!学生|学割|会員様?|シニア)特別(?:料金|価格)(?!期間)/;
// プランの可否の言い方（実施していない・利用できない・早まる）。「特別料金期間中は…」の形だけのときは、料金の差の文ではない
const CAUTION_PLAN_OFF = /実施して(?:い|お)ない|実施しておりません|実施いたしません|実施しません|利用(?:いただけ|頂け|でき)(?:ない|ません)|早まる|対象外とな|からの実施/;
// 否定の節（「お盆期間中も通常料金です」「年末年始も料金は変わりません」「特別期間中も料金は同じです」「GW・お盆も同額です」）。通常の料金のままだと言い切る形だけ。
// 「通常通り営業いたしますが、料金は異なります」「土日祝料金と同額です」（＝平日の表と違う）「通常料金ではありません」は否定ではない。
// その節に料金の差の語（特別料金・異なる・UP・加算・割増…）があれば、否定として扱わない
const CAUTION_NEGATION = /[もは]通常(?:料金|価格|室料)(?:です|となります|のまま|にてご案内|でご案内|での営業|で営業)|通常(?:通り|どおり)の(?:料金|価格|室料)|通常(?:料金|価格)?と(?:同じ|同額)|(?:料金|価格|金額|室料)(?:は|も|に|が)?(?:変わり|かわり|変動|変更)(?:は)?(?:ありません|ございません|ません)|(?:料金|価格|金額|室料)(?:は|も|が)?変わらな|も(?:料金|価格|金額|室料)?は?(?:同じ|同額)/;
// 特別な部屋（コラボルームなど）が主語の節は、時期の注意ではない（載せている表はふつうの部屋の料金）。「◯◯ルームのみ、」で終わる節は文末まで部屋の話。
// 「…ルームの料金を含め」「全室」「◯◯ルームも」「◯◯ルームは除き」は部屋だけの話ではない
const CAUTION_ROOM_SUBJECT = /(?:コラボ|コンセプト|パーティー?|VIP|キッズ|ダーツ|プレミアム)ルーム(?:のみ|だけ|は|ご?利用時は)/i;
const CAUTION_ROOM_WIDE = /含め|全室|全ルーム|ルームも|各ルーム|すべてのルーム|除き|除く|以外/;
// 料金の主語が商品（ドリンク・フード・メニュー…）の料金は、部屋の料金の表と関係が無い（その語のまとまりだけ取り除く。節ごと捨てると同じ節の「ルーム料金」も落ちる）
// 部屋と商品が料金の語を分け合う並び（「ルーム・ドリンク料金」「お部屋・ドリンクの料金」）は、商品の語だけを消して料金の語を残す
const CAUTION_ROOM_AND_PRODUCT = /(ルーム|部屋|室|カラオケ)(?:・|･|及び|および|と|や)(?:ドリンク|フード|メニュー|料理|商品|ソフトクリーム|飲み放題|食べ放題)(?:の)?(料金|価格|値段)/g;
const CAUTION_PRODUCT = /(?:ドリンク|フード|メニュー|料理|商品|ソフトクリーム|飲み放題|食べ放題)(?:の)?(?:料金|価格|値段)/g;

const splitClauses = (text) => text.split(/[、,，。]|(?<=です|ます|ません)が/).filter(Boolean);

// 文が「注意する文」か。返す値: null か { ids, undatable, strict }。
//   strict: 時期の語＋料金の差（厳密）がそろう。undatable（幅を決められない語がある。店ごと不明にする）は strict のときだけ
//   inNote: 表の注記の文（A-01 と、言い方が決められない文の安全側を足す）
//   ownDate: その文自身に日付がある（名前の無い言い方「特別料金期間」は日付の期間そのものを指すので、時期の語に数えない）
export function cautionOf(sentence, { inNote = false, ownDate = false } = {}) {
  const s = String(sentence ?? '').normalize('NFKC').replace(/\s+/g, '');
  const wordsOf = (text) => cautionWordsOf(text, { nameless: !ownDate });
  if (!wordsOf(s).found) return null;
  const kept = [];
  const negated = [];
  let roomToEnd = false;
  for (const raw of splitClauses(s)) {
    if (roomToEnd) continue;
    if (CAUTION_NEGATION.test(raw) && !CAUTION_DIFF.test(raw) && !CAUTION_SPECIAL_BARE.test(raw) && !CAUTION_FORM.test(raw)) {
      negated.push(raw);
      continue;
    }
    const room = raw.match(CAUTION_ROOM_SUBJECT);
    if (room && !CAUTION_ROOM_WIDE.test(raw)) {
      // 文末まで部屋の話にするのは、部屋の語の直後が「のみ・だけ」で、節がそれで終わるときだけ（「VIPルームは会員様のみ、…」は最初の節だけ）
      if (/(?:のみ|だけ)$/.test(room[0]) && /(?:のみ|だけ)$/.test(raw)) roomToEnd = true;
      continue;
    }
    // 商品の料金（飲み放題料金など）は、その語だけ取り除く
    const clause = raw.replace(CAUTION_ROOM_AND_PRODUCT, '$1$2').replace(CAUTION_PRODUCT, '');
    if (clause) kept.push(clause);
  }
  const rest = kept.join('、');
  const words = wordsOf(rest);
  if (!words.found) return null;
  // 「特別料金」「特別料金期間」の中の「料金」は、料金の語に数えない。料金の語があるかは、否定の節も含めて見る
  // （「GWは通常料金ですが、年末年始は異なります」の「料金」は否定の節にある）。時期の語と差の語は、取り除いた残りで見る
  const bare = rest.replace(/特別(?:料金|価格)(?:期間)?/g, '');
  const bareAll = [...kept, ...negated].join('、').replace(/特別(?:料金|価格)(?:期間)?/g, '');
  const strict = (CAUTION_PRICE.test(bareAll) && CAUTION_DIFF.test(bare)) || CAUTION_FORM.test(rest);
  // 時期の語は【】の中にあってもよい（「【年末年始】特別料金にて営業いたします」）。「特別料金」が【】の中にしか無い題
  // （「【夏季特別料金のおしらせ】平素より…」）は言い切りの文ではない（日付はその下の文にある）
  const specials = inNote && words.ids.length > 0 ? [...rest.replace(/【[^】]*】/g, '').matchAll(CAUTION_SPECIAL)] : [];
  const special = specials.some((m) => !m[1]) || (specials.length > 0 && CAUTION_SPECIAL_PRED.test(rest))
    || (specials.length > 0 && !CAUTION_PLAN_OFF.test(rest) && !CAUTION_NOT_PRICE_CORE.test(rest));
  const unsure = inNote && /料金|価格|円/.test(bareAll) && !CAUTION_NOT_PRICE.test(rest);
  if (!strict && !special && !unsure) return null;
  const undatable = strict && words.undatable;
  // 否定の節で名前の出た時期（「GWは通常料金ですが、お盆は特別料金です」の GW）も、通常の表を出す側に倒さない
  const ids = CAUTION_IDS.filter((id) => words.ids.includes(id) || negated.some((clause) => wordsOf(clause).ids.includes(id)));
  if (!ids.length && !undatable) return null;
  return { ids, undatable, strict };
}

// 文の先頭の記号（「・」「※」「◆」「★」など）と前後の空白を除く（同じ文を 2 つ並べない）
const stripMarks = (text) => text.replace(/^[\s・･※◆◇◎○●■□▲△▼▽★☆＊*\-‐–—]+/, '').trim();

// 1 店から注意する文を集める。announcements は collectAnnouncements の返す値（intervals: 日付のある文脈の期間 "段落の番号\n文" → [[from, to]]、
// datedSections: 期間として読める日付つきの表の番号 → その期間）。options.cautions・readDate は、日付の期間が重なる幅の id を外すのに使う（無ければ外さない）。
// 返す値: { ids: 幅の id（重複なし）, texts: 文（重複なし）, undatable: 幅を決められない文, definite: 告知の欄の日付の無い言い切り（店ごと period_undatable にする文） }
export function collectCautions(shop, announcements = {}, { cautions = null, readDate = null } = {}) {
  const priceNotes = shop.price_notes ?? [];
  const sections = shop.sections ?? [];
  const posted = 1 + priceNotes.length;
  const intervals = announcements.intervals ?? new Map();
  const datedSections = announcements.datedSections ?? new Map();
  const windows = new Map((cautions ?? []).map((item) => [item.id, cautionWindows(item, readDate)]));
  // 日付の期間が重なる幅の id を外す。期間が取れなかったときは何も外さない
  const without = (ids, ranges) => (!ranges?.length ? ids
    : ids.filter((id) => !windows.get(id)?.some(([lo, hi]) => ranges.some(([from, to]) => from <= hi && to >= lo))));
  const paragraphs = [shop.notice ?? '', ...priceNotes, ...sections.map(B.sectionParagraph)];
  const ids = new Set();
  const texts = [];
  const undatable = [];
  const definite = [];
  for (const [index, text] of paragraphs.entries()) {
    const sentences = B.sentencesOf(joinDateLines(text)).map(expandDayLists);
    const sectionIndex = index - posted;
    const section = sectionIndex >= 0 ? sections[sectionIndex] : null;
    const noteSentences = section ? new Set(B.sentencesOf(joinDateLines(section.note ?? '')).map(expandDayLists)) : null;
    for (const sentence of sentences) {
      const inNote = section ? noteSentences.has(sentence) : false;
      const ranges = intervals.get(`${index}\n${sentence}`);
      // 名前の無い言い方を「日付の期間そのもの」とみなすのは、その文の日付が期間として読めたときだけ（読めなかった日付では、通常の表を出す側に倒さない）
      const found = cautionOf(sentence, { inNote, ownDate: B.dateTokens(sentence).length > 0 && (ranges?.length ?? 0) > 0 });
      if (!found || (!section && !found.strict)) continue;
      let foundIds = found.ids;
      let dated = false;
      // 「…年末年始などの特別期間は…」の断り書きは、書き方そのものが開いているので、近くの日付で時期を外さない（公式の日付つきの期間のある日は、そちらが勝つ）
      const open = B.MAYBE.test(sentence) && cautionHasEtc(sentence);
      if (B.dateTokens(sentence).length || ranges) {
        // その文自身の日付・同じ段落のほかの文の日付で期間にされた告知
        dated = true;
        if (!open) foundIds = without(foundIds, ranges);
      } else if (inNote && !B.MAYBE.test(sentence) && datedSections.has(sectionIndex)) {
        // 期間として読める日付つきの表の注記の言い切りは、その表の期間の話（断り書きは、いつも載せているので足す）
        dated = true;
        if (!open) foundIds = without(foundIds, datedSections.get(sectionIndex));
      }
      if (!section && !dated && !B.MAYBE.test(sentence)) {
        definite.push(sentence);
        continue;
      }
      const stops = found.undatable && !dated;
      if (!foundIds.length && !stops) continue;
      if (stops) undatable.push(sentence);
      for (const id of foundIds) ids.add(id);
      const shown = (stripMarks(sentence) || sentence).slice(0, 300);
      if (!texts.includes(shown)) texts.push(shown);
    }
  }
  return { ids: [...ids], texts, undatable: [...new Set(undatable)], definite: [...new Set(definite)] };
}

// 期間の項目を整理する。
//   - 取った日より前に終わっている期間も捨てない（IFAIL2-01。取った日が進むだけで本体を変えない。過去の期間は先の日の金額を変えない）
//   - 過去形で、始まりが取った日以前の終わりのない告知（「5/7 より改定をいたしました」）は、取った表に取り込まれた変更なので期間にしない
//     （表示用の notices にだけ残す。過去形の日付は取った日以前の回に読むので、この判定は取った日が進んでも変わらない）
// 重なる・隣り合う期間は 1 つにまとめ、label はまとめた後の範囲から作る（CONV2-03 と同じ）。
// 返す値: { periods: [{from, to, label}], notices: [{text, from, to}] }
export function arrangeAnnouncements(items, fetchDay) {
  const kept = [];
  const notices = [];
  for (const item of items) {
    const note = { text: item.text.slice(0, 300), from: isoOf(item.from), to: isoOf(item.to) };
    if (item.tense === 'past' && item.to === Infinity && item.from <= fetchDay && !B.SEASON_LABEL.test(item.text)) {
      notices.push(note);
      continue;
    }
    kept.push(item);
    notices.push(note);
  }
  const sorted = [...kept].sort((a, b) => (a.from - b.from) || (a.to - b.to));
  const periods = [];
  for (const item of sorted) {
    const last = periods.at(-1);
    if (last && item.from <= last.to + 1) {
      if (item.to > last.to) last.to = item.to;
      if (!last.texts.includes(item.text)) last.texts.push(item.text);
      continue;
    }
    periods.push({ from: item.from, to: item.to, texts: [item.text] });
  }
  for (const period of periods) {
    const { texts } = period;
    delete period.texts;
    period.label = mergedLabel(texts, isoOf(period.from), isoOf(period.to));
  }
  const uniqueNotices = [];
  const seenText = new Set();
  for (const note of notices) {
    if (seenText.has(note.text)) continue;
    seenText.add(note.text);
    uniqueNotices.push(note);
  }
  // 32 件で黙って切らない。多すぎる店は lib の検査（writeLines）でその店だけ conversion_error になる
  return { periods, notices: uniqueNotices };
}

// 期間の label。告知 1 つならその文、まとめた期間なら「始まり～終わり: 文 / 文」（範囲と食い違わないように。CONV2-03）
function mergedLabel(texts, from, to) {
  if (texts.length === 1) return texts[0].slice(0, 80);
  return `${from ?? ''}～${to ?? ''}: ${texts.join(' / ')}`.slice(0, 80);
}

// ---- v2 の変換結果 → v3 の表 ----

const clockText = (minutes) => minutesToClock(minutes);

// v2 の week（{月: [開, 閉(分)], 祝前, 日祝, 日}）→ v3 の hours
export function hoursOf(week) {
  const pair = (key) => (week[key] ? [clockText(week[key][0]), clockText(week[key][1])] : '?');
  return {
    text: B.weekHoursText(week),
    week: {
      mon: pair('月'), tue: pair('火'), wed: pair('水'), thu: pair('木'), fri: pair('金'), sat: pair('土'),
      sun: pair('日'), hol: pair('日祝'), ...(week.祝前 ? { pre_hol: pair('祝前') } : {}),
    },
  };
}

const windowOf = (text) => {
  const window = parseWindow(text);
  if (!window) throw new Unreadable(`window:${text}`);
  return window;
};

const edgeKey = (edge) => (edge === 'OPEN' ? -1 : edge === 'CLOSE' ? 9999 : Number(edge.slice(0, 2)) * 60 + Number(edge.slice(3)));

// v2 のプランの days のうち、一部の曜日だけの表の残りを表す空の「平日」の行（v2 の buildPlans が足す。普通の行は金額を持つ）。
// 公式の列から来た行は columnDays を持つ（誤記で金額を空にした列は、提供なしではない）
const fillerFlags = (days) => days.map((row) => row.day === '平日' && !row.columnDays && Object.keys(row.prices).length === 0);

// v2 のプランの days → v3 の rows。fillerNull: 残りの行を null（提供なし）にする。それ以外の空の行（祝日の行など）は "?"
function rowsOf(days, customers, fillerNull, fillers = fillerFlags(days)) {
  const paired = days.length > 1;
  const rows = [];
  days.forEach((row, index) => {
    // v2 が「平日」と名づけた列は、公式の列の曜日（祝前・祝を含む。columnDays）で書く（ILIFE-02）
    const label = row.columnDays ?? row.day;
    const parsed = labelToDays(label, { paired });
    if (!parsed) throw new Unreadable(`day-label:${label}`);
    const empty = Object.keys(row.prices).length === 0;
    let prices;
    if (empty) prices = customers.map(() => (fillerNull && paired && fillers[index] ? null : '?'));
    else prices = pricesArray(row.prices, customers);
    rows.push({ label, days: parsed, prices });
  });
  return withEve(rows, fillers.some(Boolean));
}

// 公式の列に金曜も祝前日も無く、月〜木のどれかがあるプラン（「月～木」「土・日・祝日」など）は、「金・祝前日」の分が表に書かれていない
// （ほかの表や注記にある）。平日の祝前日を曜日の列で月〜木の金額にしないように、祝前日の行を "?" で足す。
// 金曜の列があって祝前日だけ書いていない表は、書いてあるとおり曜日の列で読む
function withEve(rows, partial) {
  const covered = new Set(rows.flatMap((row) => row.days));
  if (!partial || covered.has('fri') || covered.has('pre_hol') || !['mon', 'tue', 'wed', 'thu'].some((day) => covered.has(day))) return rows;
  const eve = { label: '祝前', days: ['pre_hol'], prices: rows[0].prices.map(() => '?') };
  const at = rows.findIndex((row) => row.days.includes('rest'));
  return at < 0 ? [...rows, eve] : [...rows.slice(0, at), eve, ...rows.slice(at)];
}

function drinkParts(plan, customers) {
  const out = {};
  if (plan.drink) out.drink = plan.drink;
  const drinkFor = {};
  for (const customer of customers) {
    if ((customer === '学生会員' || customer === '学生') && plan.student_drink) drinkFor[customer] = plan.student_drink;
    if (customer === 'シニア' && plan.senior_drink) drinkFor[customer] = plan.senior_drink;
  }
  if (Object.keys(drinkFor).length) out.drink_for = drinkFor;
  if (plan.drink === '1ドリンク別') {
    // 注記に最低額のある表（bigecho/edges.mjs）。ドリンクバー込みの区分が混ざるプランには付けない（込みの人にも足されるため）
    const least = out.drink_for ? undefined : plan.order_min;
    const text = least ? `1ドリンク別（${least.yen}円以上の${least.what}が必要）` : out.drink_for
      ? `${ONE_DRINK_TEXT}。${Object.keys(out.drink_for).join('・')}は${[...new Set(Object.values(out.drink_for))].join('・')}`
      : ONE_DRINK_TEXT;
    out.order_requirements = [{ code: 'one_drink', text, ...(least ? { min_yen: least.yen } : {}) }];
  }
  // ソフトドリンクの飲み放題が金額に込みか（jankara/docs/report/07-drink-display.md §5）。「ドリンクバー付」は true、「1ドリンク別」は false。
  // 区分によって違う（学生だけドリンクバー付など）・書いていないプランは決められないので "?"。込みでなく 1ドリンク別とも書いていないプランは、
  // 注文の義務も分からない（code unknown）
  const values = new Set([plan.drink ?? '', ...Object.values(drinkFor)]);
  if (values.size === 1 && values.has('ドリンクバー付')) out.drink_bar = true;
  else if (values.size === 1 && values.has('1ドリンク別')) out.drink_bar = false;
  else out.drink_bar = '?';
  if (!out.order_requirements && out.drink_bar !== true) out.order_requirements = unknownOrder();
  return out;
}

// v2 の表の配列（regular の形。solo は soloTableFromV2 で regular の形にしてから渡す）から v3 の表 1 つを作る。
// 読めない表記（窓・曜日）は Unreadable を投げる。時間帯が重なるなど形で言えない誤りは、呼ぶ側が validateRow で確かめる
export function tableFromV2(v2tables) {
  const unitPlans = [];
  const fixedPlans = [];
  for (const table of v2tables) {
    for (const plan of table.plans) (table.band === '30分' ? unitPlans : fixedPlans).push(plan);
  }
  // 時間帯: 単位料金のプランの窓を、重複なしで始まりの順に並べる
  const windows = [];
  for (const plan of unitPlans) {
    const window = windowOf(plan.hours);
    if (!windows.some((w) => w.from === window.from && w.to === window.to)) windows.push(window);
  }
  windows.sort((a, b) => (edgeKey(a.from) - edgeKey(b.from)) || (edgeKey(a.to) - edgeKey(b.to)));
  const bandOf = (window) => windows.findIndex((w) => w.from === window.from && w.to === window.to);
  const perBand = new Map();
  for (const plan of unitPlans) {
    const index = bandOf(windowOf(plan.hours));
    perBand.set(index, (perBand.get(index) ?? 0) + 1);
  }
  const plans = [];
  for (const plan of unitPlans) {
    const window = windowOf(plan.hours);
    const band = bandOf(window);
    const customers = presentCustomers(plan.days);
    if (!customers.length) continue;
    const out = {
      kind: 'unit', name: plan.name, category: 'slot', band, unit: 30,
      rows: rowsOf(plan.days, customers, false, plan.filler), customers, ...drinkParts(plan, customers),
    };
    if (perBand.get(band) > 1) out.course = plan.drink || COURSE_NONE;
    plans.push(out);
  }
  for (const plan of fixedPlans) {
    const window = windowOf(plan.hours);
    const customers = presentCustomers(plan.days);
    if (!customers.length) continue;
    const pack = /^(\d{1,2})時間パック$/.exec(plan.name);
    const lastEntry = parseLastEntry(plan.last_entry ?? '', window);
    const out = {
      kind: pack ? 'pack' : 'free', name: plan.name, category: categoryOf(plan.name, pack ? 'pack' : 'free'), window,
      ...(pack ? { minutes: Number(pack[1]) * 60 } : {}),
      rows: rowsOf(plan.days, customers, true, plan.filler), customers, ...drinkParts(plan, customers),
    };
    if (lastEntry === undefined) out.last_entry = '?';
    else if (lastEntry !== null) out.last_entry = lastEntry;
    plans.push(out);
  }
  // 同じ名前・同じ窓のフリータイム・パックが飲み物の条件違いで並ぶときは、コースで分ける（同じ条件が 2 つなら読めない）
  const fixedKey = (plan) => `${plan.kind}|${plan.name}|${plan.window.from}|${plan.window.to}`;
  for (const plan of plans) {
    if (plan.kind === 'unit') continue;
    const same = plans.filter((other) => other.kind !== 'unit' && fixedKey(other) === fixedKey(plan));
    if (same.length > 1) plan.course = plan.drink || COURSE_NONE;
  }
  if (!plans.length) throw new Unreadable('no-plan');
  const all = CUSTOMERS.filter((customer) => plans.some((plan) => plan.customers.includes(customer)));
  for (const plan of plans) {
    if (plan.customers.length === all.length && plan.customers.every((customer, i) => customer === all[i])) delete plan.customers;
  }
  return { customers: all, bands: windows, plans };
}

// 通常の表をもとに、1 名様の表を作る。1 名様の欄に載るプラン（名前と時間帯が同じ）は 1 名様の金額にする。1 名様の料金は会員の欄だけなので、区分は会員だけ。
// 1 名様の欄に載らないプランは、チェーンの solo の規則が unknown（policies.json）なので金額を "?" にする（CONVA-03）。
// 一部の曜日だけの表の残り（提供なし）は null のまま。overlay: true（公式で solo: overlay と確かめたときだけ）なら通常の表を写す
export function soloTableFromV2(v2regular, v2solo, { overlay = false } = {}) {
  const key = (table, plan) => `${table.band}|${plan.name}|${plan.hours}|${plan.drink ?? ''}`;
  const soloByKey = new Map();
  for (const table of v2solo) for (const plan of table.plans) soloByKey.set(key(table, plan), plan);
  let replaced = 0;
  const merged = v2regular.map((table) => ({
    ...table,
    plans: table.plans.map((plan) => {
      const solo = soloByKey.get(key(table, plan));
      if (!solo && overlay) return plan;
      if (!solo) {
        const filler = fillerFlags(plan.days);
        const days = plan.days.map((row, index) => ({ ...row, prices: filler[index] ? {} : { 会員: '?' } }));
        return { ...plan, days, student_drink: '', senior_drink: '', filler };
      }
      replaced += 1;
      return { ...plan, days: solo.days, student_drink: '', senior_drink: '', filler: fillerFlags(plan.days) };
    }),
  }));
  return replaced ? merged : null;
}

// ---- 日付つきの 30 分表（期間の表） ----
//
// 告知の期間に公式が載せる、日付の付いた 30 分料金の表（列見出しの「【11/27~12/10】」、時間帯の欄の
// 「昼30分料金【12/4(金)～12/6(日),12/13(日)～12/17(木)】」）を、その日の期間の表として読む。
// 読み違えると誤った金額を確定で出すので、次のどれかに当たる店は日付つきの表をまったく使わない（今までどおり期間は "?"）:
//   - 日付の並びを決まった書き方（M/D・M月D日・日だけの続き・範囲・曜日の括弧）で読み切れない。見出し（h3）・題・注記に日付がある。
//     「11/30迄」のように 1 日だけの日付に「迄」が続く（いつからか分からない）。「本日～」（読んだ日で変わる）
//   - 時間帯の欄に、日付と時間帯と決まった語（昼・夜・30分料金・年末料金など）のほかの文がある（「※11/28~1/3は特別料金となります」）
//   - 時間帯の欄と列見出しの両方に日付があり、食い違う。日付のある列と無い列が混ざる
//   - その日に当たる列の曜日が、その日と合わない（「金・土・日・祝日・祝前日 11/24～11/26」）
//   - 同じ日・同じ時間帯・同じ区分に 2 つの金額がある、営業時間の途中で抜ける（v2 と同じ checkCoverage）
// 日付の無い表は、日付つきの表の日には使わない（その日の通常の表かどうか公式に書いていない）。フリータイム・パックは日付つきの表から読まない
// （店に注記を付ける）。年の無い日付は、読んだ日（checked_at）に一番近い回にする。

const flatText = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const DATED_LABEL = '公式の日付つきの料金表';
// 括弧の曜日（「12/4(金)」）は読み取って、決めた年のその日の曜日と照合する（BE-02）
const WEEKDAY_PAREN = String.raw`(?:\(([月火水木金土日祝・]{1,5})\))?`;
const MONTH_DAY = String.raw`(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日|(?:(20\d{2})/)?(\d{1,2})/(\d{1,2})`;
// 日付の後に続いてよい文字（数・時刻・人数などの続きは日付と読まない）
const D_NEXT = String.raw`(?=$|[\s・,、~〜\-ー)\]】」(【]|迄|まで|から)`;
const D_START = new RegExp(String.raw`${NOT_NUMBER}(?:${MONTH_DAY})${WEEKDAY_PAREN}${D_NEXT}`, 'y');
const D_ONLY = new RegExp(String.raw`${NOT_NUMBER}(\d{1,2})日?${WEEKDAY_PAREN}${D_NEXT}`, 'y');
const D_FREE = new RegExp(String.raw`${NOT_NUMBER}\d`, 'y');
const D_RANGE = /\s?(?:[~〜\-ー]|から)\s?/y;
// 並びの区切り。「・」「,」「、」のあとは月を省いた日も続けてよい。空白だけの区切りのあとは M/D・M月D日の形に限る
// （「12/1~12/3 5」の 5 を 12/5 と読まない。BE-03）
const D_LIST_MARK = /\s?[・,、]\s?/y;
const D_LIST_SPACE = /\s/y;
const D_UNTIL = /\s?(?:迄|まで)/y;
const stick = (re, text, index) => {
  re.lastIndex = index;
  const match = re.exec(text);
  return match ? { match, end: re.lastIndex } : null;
};
const monthDayOf = (m) => (m[2]
  ? { y: m[1] && Number(m[1]), m: Number(m[2]), d: Number(m[3]), w: m[7] }
  : { y: m[4] && Number(m[4]), m: Number(m[5]), d: Number(m[6]), w: m[7] });
// 月ごとの日数（年が決まる前なので 2 月は 29 日。jankara.mjs の MONTH_DAYS と同じ）
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// 月を省いた日が前の日より小さいとき、翌月と読むのは前の日から 7 日以内だけ（SPEC 5.11 のジャンカラの決まりと同じ。IMUTATE-01）
const WRAP_DAYS = 7;

// text の index から日付の並びを 1 つ読む。{ items: [{a, b}], end, until, bad } か null（月の付いた日付で始まらない）。
// bad: 並びの中に読み切れない項目がある（月を省いた日が 7 日より離れて戻る）。lenient: 前の読み方（空白のあとの日だけの続きも読み、
// 日が戻れば離れていても翌月）。告知の期間（表は "?"）を多めに取るときだけ使う
function dateListAt(text, index, { lenient = false } = {}) {
  const items = [];
  let pos = index;
  let month = null;
  let lastDay = null;
  let bad = null;
  const dayOnly = (match) => {
    const day = Number(match[1]);
    let m = month;
    if (lastDay !== null && day < lastDay) {
      if (!lenient && (month < 1 || month > 12 || MONTH_DAYS[month - 1] - lastDay + day > WRAP_DAYS)) bad = 'day-wrap';
      m = (month % 12) + 1; // 「12/28~31・1~3」のように日が戻れば翌月
    }
    return { m, d: day, w: match[2] };
  };
  for (;;) {
    let a;
    const start = stick(D_START, text, pos);
    if (start) {
      a = monthDayOf(start.match);
      pos = start.end;
    } else {
      const only = items.length ? stick(D_ONLY, text, pos) : null;
      if (!only) return null;
      a = dayOnly(only.match);
      pos = only.end;
    }
    month = a.m;
    lastDay = a.d;
    let b = null;
    const range = stick(D_RANGE, text, pos);
    if (range) {
      const end = stick(D_START, text, range.end);
      if (end) {
        b = monthDayOf(end.match);
        pos = end.end;
      } else {
        const only = stick(D_ONLY, text, range.end);
        if (only) {
          b = dayOnly(only.match);
          pos = only.end;
        }
      }
      if (b) {
        month = b.m;
        lastDay = b.d;
      }
    }
    items.push({ a, b });
    const mark = stick(D_LIST_MARK, text, pos);
    if (mark && (stick(D_START, text, mark.end) ?? stick(D_ONLY, text, mark.end))) {
      pos = mark.end;
      continue;
    }
    const space = stick(D_LIST_SPACE, text, pos);
    if (space && (stick(D_START, text, space.end) ?? (lenient ? stick(D_ONLY, text, space.end) : null))) {
      pos = space.end;
      continue;
    }
    break;
  }
  const until = stick(D_UNTIL, text, pos);
  return { items, end: until ? until.end : pos, until: Boolean(until), bad };
}

// 文の中の日付の並びをすべて読む。{ lists: [[{a, b}]], rest（並びを \u0000 に置いた文）, until（1 日だけの日付に「迄」が続く並びがある）,
// broken（範囲を読み切れていない）, bad（並びの中に読み切れない項目がある） }。lenient は dateListAt と同じ
export function dateLists(text, { lenient = false } = {}) {
  const s = flatText(text);
  const lists = [];
  let rest = '';
  let until = false;
  let bad = null;
  for (let i = 0; i < s.length;) {
    const list = stick(D_FREE, s, i) ? dateListAt(s, i, { lenient }) : null;
    if (list?.items.length) {
      // 読み切れない項目のある並びは、並び自体に印を付ける（datesOfLists が読まない）
      if (list.bad) list.items.bad = list.bad;
      lists.push(list.items);
      if (list.until && !list.items.at(-1).b) until = true;
      bad ??= list.bad;
      rest += '\u0000';
      i = list.end;
      continue;
    }
    rest += s[i];
    i += 1;
  }
  // 日付の並びのすぐ前後に範囲の記号が残る（「11/30-~12/3」）のは、範囲を読み切れていない
  const broken = /\u0000\s?[~〜\-ー]|[~〜\-ー]\s?\u0000/.test(rest);
  return { lists, rest, until, broken, bad };
}

// 年の無い月日は、読んだ日に一番近い回の年にする（lenient の読み方だけ。告知の期間 "?" を多めに取るときに使う）
function nearestYear(m, d, refDay) {
  const refYear = new Date(refDay * DAY_MS).getUTCFullYear();
  const options = [refYear - 1, refYear, refYear + 1].filter((y) => d <= monthLast(y, m));
  if (!options.length) return null;
  return options.sort((x, y) => Math.abs(dayIn(x, m, d) - refDay) - Math.abs(dayIn(y, m, d) - refDay))[0];
}

// 日付つきの表の年の決め方（BE-02・IMUTATE-06）: 並びの最初の日が、読んだ日（checked_at）の FIRST_BACK 日前から FIRST_AHEAD 日後に
// 入る年を 1 つだけ選ぶ（入る年が無ければ読まない）。並びの残りの日は、前の日より後になる一番近い年（12/28~31・1/1~3 は年をまたぐ）。
// 並び全体が SPAN_MAX 日を超えたら読まない（「12/7~10・11/30」のような書き順の入れ替わり）。実データ（2026-11-29〜12-01 に取った
// 847 の並び）の最初の日は、読んだ日の -20〜+38 日（8/12 の盆の日付が 12 月に残った be-1423 の 1 つだけ -112 日）
const FIRST_BACK = 60;
const FIRST_AHEAD = 90;
const SPAN_MAX = 120;
const validDay = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= monthLast(y, m);
const yearOfDay = (day) => new Date(day * DAY_MS).getUTCFullYear();
// 月日 md を、after（日の番号。null は並びの最初）より後の日に置く。置けなければ null
function placeDay(md, after, refDay) {
  if (md.y) {
    if (!validDay(md.y, md.m, md.d)) return null;
    const day = dayIn(md.y, md.m, md.d);
    if (after !== null && day <= after) return null;
    if (after === null && (day < refDay - FIRST_BACK || day > refDay + FIRST_AHEAD)) return null;
    return day;
  }
  if (after === null) {
    const refYear = yearOfDay(refDay);
    const fits = [refYear - 1, refYear, refYear + 1].filter((y) => validDay(y, md.m, md.d))
      .map((y) => dayIn(y, md.m, md.d)).filter((day) => day >= refDay - FIRST_BACK && day <= refDay + FIRST_AHEAD);
    return fits.length === 1 ? fits[0] : null;
  }
  for (const y of [yearOfDay(after), yearOfDay(after) + 1]) {
    if (!validDay(y, md.m, md.d)) continue;
    const day = dayIn(y, md.m, md.d);
    if (day > after) return day;
  }
  return null;
}
// 括弧の曜日（「金」「土・祝」）が日 day に合うか。書いていなければ合う
function weekdayFits(day, text) {
  if (!text) return true;
  const marks = text.replace(/・/g, '').split('');
  return marks.some((mark) => (mark === '祝' ? isHoliday(day) : WEEK_JA[new Date(day * DAY_MS).getUTCDay()] === mark));
}

// 日付の並びを日の番号の集合にする。読めなければ null（理由は datesOfListsWhy）。
// lenient: 前の読み方（項目ごとに読んだ日に一番近い年。曜日を照合しない）。告知の期間（表は "?"）を多めに取るときだけ使う
export function datesOfLists(lists, refDay, { lenient = false } = {}) {
  const result = datesOfListsWhy(lists, refDay, { lenient });
  return result.days ?? null;
}

export function datesOfListsWhy(lists, refDay, { lenient = false } = {}) {
  const days = new Set();
  for (const items of lists) {
    if (!lenient && items.bad) return { fail: items.bad };
    let cursor = null;
    let first = null;
    for (const { a, b } of items) {
      let from;
      let to;
      if (lenient) {
        if (a.m < 1 || a.m > 12) return { fail: 'date' };
        const ya = a.y ?? nearestYear(a.m, a.d, refDay);
        if (ya === null || !validDay(ya, a.m, a.d)) return { fail: 'date' };
        from = dayIn(ya, a.m, a.d);
        to = from;
        if (b) {
          if (b.m < 1 || b.m > 12) return { fail: 'date' };
          let yb = b.y ?? ya;
          if (!b.y && (b.m < a.m || (b.m === a.m && b.d < a.d))) yb = ya + 1;
          if (!validDay(yb, b.m, b.d)) return { fail: 'date' };
          to = dayIn(yb, b.m, b.d);
        }
      } else {
        from = placeDay(a, cursor, refDay);
        if (from === null) return { fail: cursor === null ? 'date-year' : 'date-order' };
        to = b ? placeDay(b, from - 1, refDay) : from;
        if (to === null) return { fail: 'date-order' };
        if (!weekdayFits(from, a.w) || (b && !weekdayFits(to, b.w))) return { fail: 'weekday-paren' };
        first ??= from;
        cursor = to;
        if (to - first > SPAN_MAX) return { fail: 'date-span' };
      }
      if (to < from || to - from > SPAN_MAX) return { fail: 'date' };
      for (let day = from; day <= to; day += 1) days.add(day);
    }
  }
  if (lenient) for (const day of days) if (day < refDay - 180 || day > refDay + 300) return { fail: 'date' };
  return { days };
}

// 30 分料金でも条件付きの表（v2 の NOT_REGULAR から日付の語を除いたもの。日付は別に読む）
const NOT_REGULAR_DATED = /パック|フリー|FT|コース|プラン|倶楽部|クラブ|おはカラ|パスポート|学得|限定|ダーツ|アミューズメント|ラグジュアリー|名様|\d時間/;
const TIME_RANGE = /(OPEN|\d{1,2}:\d{2})[~〜～-](?:翌朝?)?(CLOSE|LAST|\d{1,2}:\d{2})/i;
const hourDigitsV3 = (text) => text.replace(/(\d{1,2})時(?!間)/g, '$1:00');
// 時間帯の欄で、日付と時間帯のほかに許す語（これ以外の文があれば読まない）
const TIME_LEFT_OK = /^(?:[【】()[\]「」『』〈〉<>★☆◆■◇・:~\-]|昼|夜|朝|深夜|カラオケ|30分|室料|料金|年末年始|年末|年始|特別|対象日|お1人様|お一人様|税込)*$/;
// 開店・閉店の時刻の説明（v2 の OPEN_NOTE・CLOSE_NOTE の括弧の形。時間帯を読む parseTimeRange が確かめる）
const HOURS_NOTE = /\([月火水木金土日祝前・]+(?:は)?(?:[~〜](?:翌朝?)?|朝)?\d{1,2}:\d{2}(?:[~〜]|から|まで)?\)/g;
const BAND_WORDS = /(?:昼|夜|朝|深夜)?(?:カラオケ)?30分(?:室料)?(?:料金)?(?:室料)?/g;

function timeLabel(text) {
  const { lists, rest, until, broken, bad } = dateLists(text);
  const clean = rest.replace(/※\u0000/g, '\u0000').replace(/\u0000/g, ' ');
  const t = hourDigitsV3(B.norm(clean));
  const range = TIME_RANGE.exec(t);
  const left = (range ? t.replace(range[0], '') : t).replace(HOURS_NOTE, '').replace(/料金[1-9➀-➉]/g, '料金');
  return { lists, until, broken, bad, clean, hasRange: Boolean(range), ok: TIME_LEFT_OK.test(left) };
}

// 列見出し 1 つ。{ lists, until, band（時間帯の列）, clean, days（曜日の Set か null = 全日）, fail }
function columnLabel(text) {
  const { lists, rest, until, broken, bad } = dateLists(text);
  if (broken) return { lists, broken };
  if (bad) return { lists, fail: bad };
  const clean = rest.replace(/\u0000/g, ' ');
  const t = hourDigitsV3(B.norm(clean));
  if (TIME_RANGE.test(t)) return { lists, until, clean, band: true };
  const left = t.replace(/[【】()[\]「」]/g, '').replace(/対象日/g, '').replace(/年末(?:年始)?料金/g, '').replace(BAND_WORDS, '')
    .replace(/^[・,、~\-]+|[・,、~\-]+$/g, '');
  if (!left) return { lists, until, clean, days: null };
  const days = B.parseDays(left);
  return days ? { lists, until, clean, days, dayText: left } : { lists, until, clean, fail: `column:${left}` };
}

const hasDateText = (text) => dateLists(text).lists.length > 0 || B.dateTokens(B.westernYear(B.norm(text))).length > 0;
// 表の日付を書く欄（時間帯・題・見出し・列見出し）
const datedTexts = (section) => [section.time, section.title, section.heading, ...(section.header ?? []).slice(1)];
// 日付の書かれた 30 分表（readDatedSection が読もうとする表と、条件付きのプランなどで読まない表）
export function isDatedSlotSection(section) {
  if (!/30分/.test(B.norm(`${section.heading} ${section.time} ${section.title}`))) return false;
  return datedTexts(section).some(hasDateText);
}
// 日の番号の集合 → 続いた日の範囲 [[from, to]]
function dayRuns(days) {
  const sorted = [...days].sort((a, b) => a - b);
  const runs = [];
  for (const day of sorted) {
    const last = runs.at(-1);
    if (last && last[1] === day - 1) last[1] = day;
    else runs.push([day, day]);
  }
  return runs;
}

// 1 つの表を読む。日付つきの 30 分料金の表でなければ null。読めなければ { fail }。
// 読めれば { columns: [{ hours, drinks, days, prices, solo, dates }], soloExtra, sololess }
function readDatedSection(section, ctx) {
  const label = B.norm(`${section.heading} ${section.time} ${section.title}`);
  if (!/30分/.test(label)) return null;
  const header = section.header ?? [];
  if (![section.time, section.title, section.heading, ...header.slice(1)].some(hasDateText)) return null;
  const time = timeLabel(section.time);
  if (NOT_REGULAR_DATED.test(B.norm(`${time.clean} ${section.title}`))) return null; // 条件付きのプラン（日付つきのパックなど）は読まない
  // 見出し（h3）の日付は、「30分料金(税込)(11/27~12/3)」のように日付と決まった語だけの見出しなら、その下の表の日付として読む
  const heading = hasDateText(section.heading) ? timeLabel(section.heading) : null;
  if (heading && (!heading.ok || heading.hasRange || heading.until || time.lists.length)) return { fail: 'heading-date' };
  if (hasDateText(section.title)) return { fail: 'title-date' };
  if (B.dateTokens(B.westernYear(B.norm(section.note))).length) return { fail: 'note-date' };
  if (time.until) return { fail: 'until' };
  if (time.broken || heading?.broken) return { fail: 'broken-range' };
  // 並びの中に読み切れない項目が 1 つでもあれば、その表の日付を全部使わない（IMUTATE-01・BE-03）
  if (time.bad || heading?.bad) return { fail: time.bad ?? heading.bad };
  if (!time.ok) return { fail: `time:${B.norm(section.time).slice(0, 40)}` };
  // 列見出しの数と各行のセルの数が合わない表は、列がずれて隣の列の金額を読むおそれがあるので使わない（IMUTATE-03）
  if ((section.rows ?? []).some((row) => !Array.isArray(row) || row.length !== header.length)) return { fail: 'row-width' };
  const columns = header.slice(1).map(columnLabel);
  const bad = columns.find((column) => column.fail || column.until || column.broken);
  if (bad) return { fail: bad.fail ?? (bad.until ? 'until' : 'broken-range') };
  let sectionDates = null;
  const sectionLists = heading ? heading.lists : time.lists;
  if (sectionLists.length) {
    const result = datesOfListsWhy(sectionLists, ctx.refDay);
    if (!result.days) return { fail: result.fail };
    sectionDates = result.days;
  }
  const columnResults = columns.map((column) => (column.lists.length ? datesOfListsWhy(column.lists, ctx.refDay) : null));
  const columnFail = columnResults.find((result) => result && !result.days);
  if (columnFail) return { fail: columnFail.fail };
  const columnDates = columnResults.map((result) => result?.days ?? null);
  const dated = columnDates.filter(Boolean);
  if (dated.length && dated.length !== columns.length) return { fail: 'mixed-dates' };
  if (dated.length && sectionDates) {
    const union = new Set(dated.flatMap((set) => [...set]));
    if (union.size !== sectionDates.size || [...union].some((day) => !sectionDates.has(day))) return { fail: 'time-column-dates' };
  }
  if (!dated.length && !sectionDates) return { fail: 'no-dates' };
  const datesOf = (i) => columnDates[i] ?? sectionDates;
  const bands = columns.filter((column) => column.band).length;
  const pieces = [];
  if (bands) {
    // 列ごとに時間帯の違う表（列見出し「OPEN~18:00」「18:00~CLOSE」）。列ごとに 1 つの表にして読む
    if (bands !== columns.length || time.hasRange || TIME_RANGE.test(hourDigitsV3(B.norm(section.title)))) return { fail: 'band-columns' };
    columns.forEach((column, i) => pieces.push({
      section: { ...section, time: column.clean, header: ['', '全日'], rows: section.rows.map((row) => [row[0], row[i + 1]]) },
      dates: [datesOf(i)],
    }));
  } else {
    const anyDays = columns.some((column) => column.days);
    const plain = columns.every((column) => column.days !== undefined);
    if (dated.length && !plain) return { fail: 'column-kind' };
    const newHeader = plain ? [header[0], ...columns.map((column) => (column.days ? column.dayText : '全日'))] : header;
    if (!plain && anyDays) return { fail: 'column-kind' };
    pieces.push({ section: { ...section, time: time.clean, header: newHeader }, dates: columns.map((_, i) => datesOf(i)), plain });
  }
  const out = [];
  let soloExtra = null;
  let sololess = false;
  for (const piece of pieces) {
    if (B.taxExcluded(piece.section, ctx.shopTax)) return { fail: 'tax-excluded' };
    const extra = B.soloNoteExtra(piece.section);
    if (Number.isNaN(extra)) return { fail: 'solo-note' };
    if (typeof extra === 'number') soloExtra = extra;
    const read = B.readSection(piece.section, ctx.allStudents, extra);
    if (!read || !read.length) return { fail: 'table' };
    // 曜日の列なら列ごとの日付、料金の種類の列（「1ドリンク制」）なら表の日付
    const dateSets = read.length === piece.dates.length ? piece.dates : read.map(() => sectionDates);
    if (dateSets.some((set) => !set)) return { fail: 'no-dates' };
    read.forEach((column, i) => out.push({ ...withMinimum(column, ctx.minimums.get(section)), dates: dateSets[i] }));
    if (extra === null && read.every((column) => column.solo === null)) sololess = true;
  }
  return { columns: out, soloExtra, sololess };
}

const WEEK_JA = ['日', '月', '火', '水', '木', '金', '土'];
const holidayCache = new Map();
function isHoliday(day) {
  const iso = fromDayNumber(day);
  const year = Number(iso.slice(0, 4));
  if (!holidayCache.has(year)) holidayCache.set(year, new Set(nationalHolidays(year)));
  return holidayCache.get(year).has(iso);
}
// 日 day が曜日の集合 days（parseDays の Set。null は全日）に当たるか
function dayMatches(day, days) {
  if (!days) return true;
  if (days.has(WEEK_JA[new Date(day * DAY_MS).getUTCDay()])) return true;
  if (days.has('祝') && isHoliday(day)) return true;
  return days.has('祝前') && isHoliday(day + 1);
}

// ---- 学割の列（ISAMPLE-01） ----
//
// v2 の読み方（web/bigecho.js の rowPrices）は、表の「学割」「学生」の行を学生会員の金額にし、注記が STUDENT_IS_MEMBER
// （「学割は会員料金です」の形）に当たらなければ、学生（会員でない学生）にも同じ金額を入れる。通常の表も日付つきの表もこの同じ判定を使う。
// ところが「学生料金は学生会員様の料金です」「学割料金でのご案内には会員登録をお願いしております」「学割ご利用時は学生証と会員証の…」
// のように、学割に会員が要ると書いた注記の多くは STUDENT_IS_MEMBER に当たらず、会員でない学生に学割の金額が確定で出ていた。
// v3 では、注記（表の注記と料金欄の見出し）の 1 つの文に「学割・学生」と「会員」があり、STUDENT_IS_MEMBER に当たらない店は、
// 学割が会員でない学生にも効くか注記から決められないので、学生の列を "?" にする（通常の表・日付つきの表・フリータイム・パックとも）。
// STUDENT_IS_MEMBER に当たる店は今までどおり（学生の列を作らない）。「小学生は会員料金の半額」の小学生と、
// 「会員:1,940円」のような区分の金額の並びは数えない。v2 の出力は変えない。
// FIXCONV-01: 会員の条件が学割とは別の文にある店（「※上記料金は会員価格です」「上記はすべて会員様料金となります。会員登録されていない
// お客様の料金は…お問い合わせください」「※上記は会員料金となります」）も、表全体が会員の料金なので学生の列を "?" にする（MEMBERS_ONLY）。
// 一般（会員でない人）の列は、公式の表に一般の行があるときだけ v2 が作る（行の無い店は列が無く、エンジンは区分が無いと読む）ので、そのまま。
// 「表記おひとり料金は会員料金」のような、ひとりカラオケだけを言う文は数えない（文の頭が「上記・表記…」のときだけ）。
// 「一般は上記と異なります」のように、どの料金のことか決められない文は "?" の側に倒す
const STUDENT_PART = /[。※●■◆□◇☆★!！\n]/;
const MEMBERS_ONLY = [
  /^[\s・\-]*(?:上記|表記|表示|記載|こちら|以上)(?:の)?(?:料金|価格|金額)?(?:は|につきましては)?(?:一般様?以外は)?(?:すべて|全て)?会員(?:様)?(?:の)?(?:料金|価格)/,
  /^[\s・\-]*(?:料金は|価格は)?(?:すべて|全て)会員(?:様)?(?:\(税込\))?(?:の)?(?:料金|価格)/,
  /会員登録(?:を)?(?:され|して)(?:てい|い)?ない/,
  /(?:非会員|会員様?以外|一般様?)(?:の方)?(?:の)?(?:料金|価格)?(?:(?!ひとり|一人)[^。※]){0,30}(?:お問い?合わせ|お問合せ|ご連絡|異な)/,
];
// 注記（表の注記と料金欄の見出し）を文に分けたもの（小学生と「会員:1,940円」の並びは除く）
const noteParts = (shop) => [...(shop.sections ?? []).map((section) => section.note), ...(shop.price_notes ?? [])]
  .flatMap((text) => B.norm(text ?? '').replace(/小学生/g, '').replace(/会員[:：]?[\d,]+円/g, '').split(STUDENT_PART));
// 表全体が会員の料金だと書いた店か（MEMBERS_ONLY）。文の頭の形（「上記は会員料金…」）は、読点の後に続く節も見る
// （be-0613「学割・シニア・ひとり料金には一般料金と会員料金があり、上記は会員料金となります」。G2-conv-02）
export function membersOnlyTable(shop) {
  return noteParts(shop).some((part) => [part, ...part.split(/[、,]/)].some((piece) => MEMBERS_ONLY.some((pattern) => pattern.test(piece.trim()))));
}
export function studentRule(shop) {
  const sections = shop.sections ?? [];
  const noteText = sections.map((section) => B.norm(section.note)).join(' ');
  if (B.STUDENT_IS_MEMBER.test(noteText)) return 'member';
  if (noteParts(shop).some((part) => /学割|学生/.test(part) && /会員/.test(part))) return 'unknown';
  return membersOnlyTable(shop) ? 'unknown' : 'all';
}
// G2-conv-02: 表全体が会員の料金だと書いた店（membersOnlyTable）は、会員が条件の区分のうち、名前に会員の付かない区分（学生・シニア）の
// 列の金額も会員の金額なので "?" にする（会員でない学生・シニアに会員の金額を確定で出さない）。会員・学生会員は名前どおり、一般の列は今までどおり
// （一般の行がある店だけ。POLICIES の FIXCONV-01）。「シニア料金は会員、非会員同一料金」のように、シニアは同じと書いた店はシニアを残す（be-0984）。
// 表全体のことでない店は、学生の列を studentRule で決める（ISAMPLE-01）。シニアの列は、注記の 1 つの文がシニアの料金を会員の料金・
// 会員登録が要る料金だと書いた店（「学割・シニア料金は会員様料金です」「学生・シニア料金をご利用の際は会員登録…が必要」）で "?" にする
// （SENIOR_IS_MEMBER。v2 は学割の文を学生にだけ当て、シニアの列には会員の金額をそのまま入れている。v2 の出力は変えない）。
// 金額の並び（「学生・シニア 2,200円 会員 2,500円」）と、シニアは同じと書いた文は数えない。返す値: "?" にする区分の配列
// 「同じ」と数えるのは、同じ文が会員と非会員（一般）を比べているときだけ（「シニア料金は会員、非会員同一料金です」）。
// 「シニア料金は学生料金と同じです」「シニア料金は全日同じです」は、会員かどうかの話ではないので数えない（r7 の G2-conv-02）
// 会員と非会員（一般）は、読点・中黒・「と」で直接並ぶ形だけ（「会員、非会員」「一般・会員」「会員様と一般」）。読点をまたいだ別の節の「同じ」
// （「シニア・学生料金は会員料金、一般料金は全日同じです」）や「一般会員」（会員の種類）には当てない（r8 の G2-04・G1-04。当たらない側は不明＝安全側）
// 会員・一般が別の料金と同じだと言う文（「会員・一般のお客様とも学生料金と同じです」）にも当てない（r9 の G2-05）。打ち消しは 1 つずつ除かず、
// 「同じ／同一（料金・価格）（です・となります…）」と肯定で言い切って終わる文だけを数える（r10。「同じ料金ではありません」「同一にはなりません」は当たらない）
const SENIOR_SAME = /シニア[^。、]*?(?:会員様?\s*[、・,，\/／と]\s*(?:非会員|一般)|(?:非会員|一般)\s*[、・,，\/／と]\s*会員)(?:(?!料金と|価格と|学生|学割)[^。、]){0,12}?(?:同一|同じ)(?:料金|価格)?(?:です|となります|になります|でございます)?\s*(?:[。！!※]|$)/;
const SENIOR_IS_MEMBER = /シニア[^。]*?(?:料金|価格|割)[^。]*?(?:は|を|には|の際|について)[^。]*?会員/;
const seniorIsMember = (part) => SENIOR_IS_MEMBER.test(part) && !/\d\s*円/.test(part) && !SENIOR_SAME.test(part);
export function memberOnlyClasses(shop) {
  const parts = noteParts(shop);
  const seniorSame = parts.some((part) => SENIOR_SAME.test(part));
  if (membersOnlyTable(shop)) return seniorSame ? ['学生'] : ['学生', 'シニア'];
  const classes = studentRule(shop) === 'unknown' ? ['学生'] : [];
  if (!seniorSame && parts.some(seniorIsMember)) classes.push('シニア');
  return classes;
}

// "?" にする区分の全部。区分の金額を変えると言う文（bigecho/regular.mjs の classesSaid）の区分も足す
const unknownClassesOf = (shop) => [...new Set([...memberOnlyClasses(shop), ...classesSaid(shop, sentenceUnits)])];

// v2 の表（regular・solo の形）の、決めた区分の金額を "?" にする（unknownClassesOf）
export function classesUnknown(v2tables, classes) {
  if (!classes.length) return v2tables;
  const blank = (prices) => Object.fromEntries(Object.entries(prices).map(([who, price]) => [who, classes.includes(who) ? '?' : price]));
  return v2tables.map((table) => ({
    ...table,
    plans: table.plans.map((plan) => ({
      ...plan,
      days: plan.days.map((row) => (classes.some((who) => Object.hasOwn(row.prices ?? {}, who)) ? { ...row, prices: blank(row.prices) } : row)),
    })),
  }));
}
// v2 の表の学生の金額を "?" にする（studentRule が unknown の店）
export const studentUnknown = (v2tables) => classesUnknown(v2tables, ['学生']);

// 日付つきの表の年を決める基準の日（日本時間の日の番号）。取得（update_chain_prices.py）が記録する content_at
// （料金の内容が最後に変わった日時）の日。checked_at は内容が同じでも取るたびに進む（select_changes.py は 1 店でも
// 変われば全店の checked_at を進める）ので、基準にすると、1 年そのままのページの「11/27~12/3」を翌年の日付と読んでしまう。
// content_at が無い（各店の次の取得までの記録）・整数でない・checked_at より後・checked_at が無いときは refDay（取った日）
export function datedBaseDay(shop, refDay) {
  const content = shop.content_at;
  const checked = shop.checked_at;
  const valid = (value) => Number.isInteger(value) && value > 0;
  if (!valid(content) || !valid(checked) || content > checked) return refDay;
  return dayNumber(jstDate(content));
}

// 表の見出しと日付の欄（heading・time・title・header）と行のセルの文字（rows）の sha256 の先頭 16 文字。取得（update_chain_prices.py の
// section_key）と同じ値。表のどこかが変われば新しい表として、変わった日を基準にする（G1-conv-03）。注記（note）だけの変化では変わらない
export function datedSectionKey(section) {
  const text = (value) => (typeof value === 'string' ? value : null);
  const header = Array.isArray(section.header) ? section.header.map(text) : [];
  const rows = Array.isArray(section.rows) ? section.rows.map((row) => (Array.isArray(row) ? row.map(text) : [])) : [];
  return createHash('sha256').update(JSON.stringify([text(section.heading), text(section.time), text(section.title), header, rows])).digest('hex').slice(0, 16);
}

// 日付つきの表 1 つの年を決める基準の日（IMUTATE2-03）。取得が記録する dated_since（表ごとの、その表を最初に見た日時）の
// その表の値の日。ほかの表・お知らせが変わっても進まないので、1 年残った年の無い表を翌年の日付と読まない。
// 値が無い・整数でない・checked_at より後・checked_at が無いときは shopBase（datedBaseDay。content_at か取った日）
export function datedSectionBase(shop, section, shopBase) {
  const since = shop.dated_since;
  const checked = shop.checked_at;
  const valid = (value) => Number.isInteger(value) && value > 0;
  if (!since || typeof since !== 'object' || Array.isArray(since) || !valid(checked)) return shopBase;
  const value = since[datedSectionKey(section)];
  if (!valid(value) || value > checked) return shopBase;
  return dayNumber(jstDate(value));
}

// 店の日付つきの 30 分表を読む。日付つきの表が無い店は null。読めなければ { reason }。
// 読めれば { days: Map<日の番号, 表の鍵>, tables: Map<表の鍵, { regular, solo }>（v2 の表の形）, other（使わなかった表がある） }
export function readDatedTables(shop, refDay, week) {
  const sections = shop.sections ?? [];
  const rule = studentRule(shop);
  const unknownClasses = unknownClassesOf(shop);
  const ctx = {
    refDay,
    minimums: orderMinimums(shop),
    allStudents: rule !== 'member',
    shopTax: sections.some((section) => /税[別抜]/.test(B.norm(`${section.heading} ${section.time} ${section.title} ${section.note}`)))
      || (shop.price_notes ?? []).some((text) => /税[別抜]/.test(B.norm(text))),
  };
  // 年の基準は表ごと（dated_since）。無い表は refDay（datedBaseDay）
  const read = sections.map((section) => readDatedSection(section, { ...ctx, refDay: datedSectionBase(shop, section, refDay) }));
  const used = read.filter(Boolean);
  if (!used.length) return null;
  const failed = used.find((result) => result.fail);
  if (failed) return { reason: failed.fail };
  if (!week) return { reason: 'no-hours' };
  // 1 人の追加料金が注記にある表と、1 人の金額が何も書いていない表が混ざる店は、1 人の金額を決められない（v2 と同じ）
  if (used.some((result) => result.soloExtra !== null) && used.some((result) => result.sololess)) return { reason: 'solo-note' };
  const columns = used.flatMap((result) => result.columns).map((column, id) => ({ ...column, id }));
  const allDays = [...new Set(columns.flatMap((column) => [...column.dates]))].sort((a, b) => a - b);
  const days = new Map();
  const tables = new Map();
  for (const day of allDays) {
    const here = columns.filter((column) => column.dates.has(day));
    const groups = new Map();
    for (const column of here) {
      const key = `${column.hours}|${column.drinks.drink}`;
      groups.set(key, [...(groups.get(key) ?? []), column]);
    }
    for (const group of groups.values()) {
      if (!group.some((column) => dayMatches(day, column.days.size === 9 ? null : column.days))) return { reason: `weekday:${fromDayNumber(day)}` };
    }
    const key = here.map((column) => column.id).join(',');
    if (!tables.has(key)) {
      const built = B.buildPlans(agreeMinimum(here), { keepAmbiguous: true, explicitDays: true });
      if (!built) return { reason: `days:${fromDayNumber(day)}` };
      const problem = B.checkCoverage(built.plans, week, { barApart: true });
      if (problem) return { reason: `${problem}:${fromDayNumber(day)}` };
      const v2table = (plans) => {
        const list = [{ band: '30分', customers: B.CUSTOMERS, plans, note: '' }];
        return classesUnknown(list, unknownClasses);
      };
      tables.set(key, { regular: v2table(built.plans), solo: built.solos.length ? v2table(built.solos) : [] });
    }
    days.set(day, key);
  }
  // 日付つきの 30 分表とも、日付の無い 30 分表とも読まなかった表（フリータイム・パック・条件付きのプラン）がある
  const other = sections.some((section, i) => !read[i] && !B.isSlotSection(section));
  return { days, tables, other, spans: columns.map((column) => column.dates) };
}

// ---- 日付つきの表の広い読み方（組 a） ----
//
// readDatedTables は、日付つきの 30 分表が 1 つでも読めなければ店ごと使わない。通常の表が使えない店だけ、次の決まりでもう一度読む:
//   - 使うのは「その日の表が全部読めた日」だけ。読めない表は、その表が当たりうる日（始まりだけの日付はその日から後、終わりだけの
//     日付はその日まで）を全部使わない。当たりうる日が分からない表が 1 つでもあれば店ごと使わない。
//   - 表の日は、列見出し・時間帯・題・見出し・注記の順に内側の日付を使い、外側に書かれた日付（範囲）に全部入っているときだけ使う。
//   - 注記・見出し・お知らせの日付のある文は、読んでよい形（dateSentence）だけを使う。30 分表の注記・見出しに知らない文があれば
//     その表を使わず、お知らせに料金の知らない文があればその文の日を使わない。
//   - 日付の無い表は、注記が「(日付)は上記料金となります」と書くか、列の名前と注記の「【年末料金】(日付)」が同じか、
//     「特別料金の価格となります」と書いてあって料金の告知の期間がちょうど 1 つのときだけ、その日の表にする。
//   - 曜日の扱いを変える文（「12/25-12/30は土曜日料金」）は、曜日の列のある表に反映する。反映できない形は、その表を使わない。

const CIRCLED = /[①-⑳❶-❿⓪]/g;
const WIDE_WEEKDAY = String.raw`(?:\([月火水木金土日祝・]{1,5}\))?`;
// 日付の書き方の揺れを、dateLists が読める形にそろえる（丸数字は NFKC で数字になるので先に除く。「①12月7日」を「112月7日」と読まない）
export function tidyDates(raw) {
  return evenJoins(String(raw ?? '').replace(CIRCLED, ' ').normalize('NFKC').replace(/\s+/g, ' ').trim())
    .replace(/(20\d{2})年\s?(\d{1,2})\/(\d{1,2})(?![\d/])/g, '$1/$2/$3')
    .replace(/(\d{1,2}\/\d{1,2})日(?!\d)/g, '$1')
    .replace(/(\d{1,2})月\s?(\d{1,2})\s?日?\s?[~〜\-]\s?(\d{1,2})日/g, '$1月$2日~$3日')
    .replace(new RegExp(String.raw`(\d日${WIDE_WEEKDAY})/(?=\d{1,2}[日月])`, 'g'), '$1、')
    .replace(new RegExp(String.raw`((?:\d{1,2}/\d{1,2}|\d{1,2}日)${WIDE_WEEKDAY})(?=[^\d\s・,、~〜\-ー)\]】」(【迄まか/:.])`, 'g'), '$1 ')
    .replace(/([~〜・,、\-]\d{1,2})(?=[はの])/g, '$1 ');
}

// 欄 1 つの日付。{ has, days（書かれた日の Set。始まり・終わりだけなら null）, from, to（範囲の端）, rest（日付を除いた文）, fail }
function wideDates(raw, refDay) {
  const { lists, rest, until, broken, bad } = dateLists(tidyDates(raw));
  const clean = rest.replace(/本日\s?[~〜]\s?\u0000/g, '\u0000').replace(/\u0000\s?(?:[~〜\-ー]|以降)/g, '\u0000').replace(/[~〜\-ー]\s?\u0000/g, '\u0000')
    .replace(/\u0000/g, ' ');
  const out = { has: lists.length > 0, days: null, from: -Infinity, to: Infinity, rest: clean };
  if (!lists.length) return hasDateText(raw) ? { ...out, has: true, fail: 'unread-date' } : out;
  if (bad) return { ...out, fail: bad };
  const single = lists.length === 1 && lists[0].length === 1;
  const before = /[~〜\-ー]\s?\u0000/.test(rest);
  const after = /\u0000\s?(?:[~〜\-ー]|以降)/.test(rest);
  if (before || after || broken || until) {
    if (!single || (before && after)) return { ...out, fail: 'broken-range' };
    const [{ a, b }] = lists[0];
    if (b) return { ...out, fail: 'broken-range' };
    const day = placeDay(a, null, refDay);
    if (day === null || !weekdayFits(day, a.w)) return { ...out, fail: 'open-date' };
    return after ? { ...out, from: day } : { ...out, to: day };
  }
  const result = datesOfListsWhy(lists, refDay);
  return result.days ? { ...out, days: result.days } : { ...out, fail: result.fail };
}
const insideOf = (outer, days) => [...days].every((day) => (outer.days ? outer.days.has(day) : day >= outer.from && day <= outer.to));

// 読めない表が当たりうる日を、多めに決める（day → 使わないか）。日付が 1 つも読めなければ null（店ごと使わない）
function possibleDays(texts, refDay) {
  const tests = [];
  for (const raw of texts) {
    const { lists, rest, until, broken } = dateLists(tidyDates(raw), { lenient: true });
    if (!lists.length) {
      if (hasDateText(raw)) return null;
      continue;
    }
    const result = datesOfListsWhy(lists, refDay, { lenient: true });
    if (!result.days) return null;
    const days = [...result.days];
    const min = Math.min(...days);
    const max = Math.max(...days);
    if (until || /[~〜\-ー]\s?\u0000/.test(rest)) tests.push((day) => day <= max);
    if (/\u0000\s?(?:[~〜\-ー]|以降)/.test(rest) || (broken && !/[~〜\-ー]\s?\u0000/.test(rest))) tests.push((day) => day >= min);
    tests.push((day) => result.days.has(day));
  }
  return tests.length ? (day) => tests.some((test) => test(day)) : null;
}

const SENTENCE_MARK = /[※★☆♪◆◇■□●○〇♦。\n]/;
const CHANGED_KIND = { 土曜: '土', 週末: '週末', 祝日: '祝', 日祝: '祝', 日曜: '日', 平日: '平日' };
// 日付のある文 1 つの種類（読んでよい文だけ）。\u0000 は日付の並び。
//   own: 「12/21~1/3は上記料金となります」「上記料金は【2026年12月25日までの料金】となります」（表の日・表の終わり）
//   after: 「1/12以降の料金は店舗までお問い合わせください」（その日から後は、この表ではない）
//   period: 「12/4~年末年始特別料金を実施しております」（表の日が入っているはずの期間）
//   block: 「12/25~12/30は17時で夜料金になります」（その日は表の時間帯のとおりではないので使わない）
//   change: 「12/25-12/30は土曜日料金になります」（曜日の扱いを変える）
//   plan: フリータイム・パック・営業時間だけの文（30 分の料金の話ではない）
const PLAN_ONLY = /パック|フリー|FT|コース|クーポン|キャンペーン|おはカラ|予約|ポテ放題|ハッピーアワー/;
const HOURS_ONLY = /営業|開店|閉店|OPEN|CLOSE|オープン|クローズ|受付|店休/i;
const SLOT_PRICE = /30分|室料|昼料金|夜料金|[+＋]\d+円/;
const YEAR_END = String.raw`(?:年末(?:年始)?)?(?:特別)?(?:期間)?`;
export function dateSentence(text, refDay) {
  if (aboutBirthday(text)) return { kind: 'plan' };
  const tidy = tidyDates(text);
  const { lists, rest } = dateLists(tidy);
  if (!lists.length) return hasDateText(text) ? { kind: 'unknown' } : null;
  const z = rest.replace(/[\s【】[\]「」『』]/g, '').replace(/^[・\-*~]+(?!\u0000)|^[・\-*]+|[・\-*。]+$/g, '');
  const dates = () => wideDates(text, refDay);
  if (/^\u0000以降の(?:通常)?料金(?:は|に関しては|につきましては)/.test(z) || /^\u0000[~〜]の?料金は店舗(?:へ|まで)/.test(z)) {
    const first = lists.length === 1 && lists[0].length === 1 && !lists[0][0].b ? placeDay(lists[0][0].a, null, refDay) : null;
    return first === null ? { kind: 'unknown' } : { kind: 'after', day: first };
  }
  if (/^(?:上記(?:料金)?は?[、,]?|表示の料金は|こちらは)?\u0000(?:の期間)?(?:は上記|の)?料金(?:と|に)?(?:なります|です)?$/.test(z)
    || /^上記(?:料金)?は?[、,]?\u0000の?特別料金(?:と|に)?(?:なります|です)?$/.test(z)) return { kind: 'own', dates: dates() };
  const change = /^(?:現在、?)?\u0000(?:の期間)?は(?:全日)?(土曜|週末|祝日|日祝|日曜|平日)日?(?:料金|扱い)(?:(?:と|に)なります|です|となる為、?.*)?$/.exec(z);
  if (change) return { kind: 'change', dates: dates(), as: CHANGED_KIND[change[1]] };
  if (new RegExp(String.raw`^\u0000[~〜]?(?:の期間)?(?:中)?(?:は|の間(?:は|、)?|、)?${YEAR_END}料金(?:で|と|を|に)(?:な(?:ります|る)|実施|ござい|のご案内|させて|変更).*$`).test(z)) return { kind: 'period', dates: dates() };
  if (/^現在の料金表は\u0000(?:に|と)なります$/.test(z)) return { kind: 'period', dates: dates(), table: true };
  // 昼と夜の期間を並べた告知（表の日がどちらかに入っていることだけを確かめる）
  if (/^年末年始料金期間のご案内~*昼\u0000夜\u0000上記期間中につきまして年末年始料金となります$/.test(z)) return { kind: 'period', dates: dates() };
  // 「(日付)は17時で夜料金になります」: その日は表の時間帯のとおりではない
  if (/^\u0000は\d{1,2}(?:時|:00)で夜料金に(?:なります|切り替わります)$/.test(z)) return { kind: 'block', dates: dates() };
  if (/^\u0000(?:まで)?の期間(?:は|、)料金(?:が|を)?変更(?:となります|致します|いたします|します)$/.test(z)) return { kind: 'period', dates: dates() };
  if (!SLOT_PRICE.test(z) && (PLAN_ONLY.test(z) || (HOURS_ONLY.test(z) && !/料金|価格/.test(z)))) return { kind: 'plan' };
  return { kind: 'unknown' };
}

// 見出し・時間帯・題・列見出しで、日付のほかに許す語
const HEAD_LEFT_OK = /^(?:[【】()[\]「」『』〈〉<>⦅⦆★☆◆■◇・:~*\-/、,]|昼|夜|朝|深夜|カラオケ|30分|時間制|単位|あたり|室料|料金|通常|年末年始|年末|年始|特別|期間|対象日|お1人様|お一人様|税込|全時間帯|全日|ご?飲食物|持ち?込み?|可|OK!?|ご?利用|割引可能|(?:有料)?(?:1|ワン)ドリンク(?:オーダー)?制?|(?:ソフト)?ドリンクバー(?:付き?|込み?)?)*$/;
const WIDE_HOURS_NOTE = /\([月火水木金土日祝前・]+(?:は)?(?:[~〜])?(?:翌朝?|朝)?\d{1,2}:\d{2}(?:[~〜]|から|まで)?\)/g;
// 時間帯の書き方をそろえる: 「~17:59まで」「17:59まで」→ OPEN から、「18:00以降」→ CLOSE まで。開店・閉店の時刻の説明の括弧は除く
function tidyTime(text) {
  return hourDigitsV3(B.norm(text)).replace(/※/g, '').replace(WIDE_HOURS_NOTE, '')
    .replace(/(?<![\dNn])[~〜](\d{1,2}:\d{2})まで/g, 'OPEN~$1').replace(/(?<![\d:~〜])(\d{1,2}:\d{2})まで/g, 'OPEN~$1')
    .replace(/(?<![\d:~〜])(\d{1,2}:\d{2})以降/g, '$1~CLOSE');
}
const headLeftOk = (text) => {
  const t = tidyTime(text);
  const range = TIME_RANGE.exec(t);
  return HEAD_LEFT_OK.test(range ? t.replace(range[0], '') : t);
};
// 時間帯の欄の「金曜夜・土日および12/24~1/11の期間」「土曜(12/5,12,19)および12/25~1/11」。前は日付の無い曜日（ほかの表の日と
// 重なりうるので loose に返す）、後は曜日を付けた日付の並びにする（曜日の照合に使う）
function weekdayAndDates(raw) {
  let loose = null;
  const text = tidyDates(raw).replace(/の期間中?/g, ' ')
    .replace(/([月火水木金土日])曜日?\((\d{1,2}\/\d{1,2}(?:[・,、]\d{1,2})*)\)(?:および|及び)/g, (_, w, list) => `${list.replace(/(?<=[・,、]|\/)(\d{1,2})(?=$|[・,、])/g, `$1(${w})`)}、`)
    .replace(/((?:[月火水木金土日祝](?:曜日?|日)?[昼夜]?・?)+)(?:および|及び)(?=\d)/g, (_, days) => {
      loose = B.parseDays(days.replace(/[昼夜]/g, '').replace(/曜日?/g, ''));
      return ' ';
    });
  return { text, loose };
}

// 列見出し 1 つ。{ dates, days（曜日の Set か null）, band（時間帯の文）, kind（料金の種類の列）, plus（「12/28~12/31含む」の日）, fail }
function wideColumn(raw, refDay, named) {
  const text = String(raw ?? '');
  if (named) {
    const own = named.get(B.norm(text.replace(CIRCLED, ' ')));
    if (own) return { dates: own, days: null };
  }
  // 「③金土日 ④12月21日~1月3日」: 丸数字ごとに別の条件。日付の無い条件の日は、この列の日にもほかの列の日にも使わない
  const parts = text.split(CIRCLED).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const read = parts.map((part) => wideColumn(part, refDay, null));
    const failed = read.find((part) => part.fail || part.band || part.kind || part.plus || (part.dates && (part.days || !part.dates.days)) || (!part.dates && !part.days));
    if (failed) return { fail: failed.fail ?? 'circled' };
    const days = new Set(read.flatMap((part) => (part.dates ? [...part.dates.days] : [])));
    if (!days.size) return { fail: 'circled' };
    return { dates: { has: true, days, from: -Infinity, to: Infinity, rest: '' }, days: null, loose: read.filter((part) => !part.dates).map((part) => part.days) };
  }
  let label = tidyDates(text).replace(/^[◆※★■]+/, '').replace(/の期間中?/g, ' ');
  let plus = null;
  const plusMatch = /\(([^()]*(?:\([月火水木金土日祝・]{1,5}\)[^()]*)*)含む\)/.exec(label);
  if (plusMatch && hasDateText(plusMatch[1])) {
    const read = wideDates(plusMatch[1], refDay);
    if (!read.days || read.fail || B.norm(read.rest)) return { fail: 'plus' };
    plus = read.days;
    label = label.replace(plusMatch[0], '');
  }
  const dates = wideDates(label, refDay);
  if (dates.fail) return { fail: dates.fail };
  const date = dates.has ? dates : null;
  const t = tidyTime(dates.rest);
  if (!t && date) return { dates: date, days: null, plus };
  if (TIME_RANGE.test(t)) return headLeftOk(t) && !plus ? { dates: date, days: null, band: t } : { fail: 'band' };
  const longRest = /・連休$/.test(t);
  const bare = t.replace(/^【\s*】|\(\s*\)$/g, '').replace(/・連休$/, '');
  const direct = B.parseDays(bare);
  const left = bare.replace(/[【】()[\]「」]/g, '').replace(/対象日/g, '').replace(/(?:年末(?:年始)?|特別)料金/g, '').replace(BAND_WORDS, '').replace(/^[昼夜]$/, '')
    .replace(/^[・,、~\-]+|[・,、~\-]+$/g, '');
  if (!left) return { dates: date, days: null, plus };
  const days = direct ?? B.parseDays(left);
  if (days) return { dates: date, days: days.size === B.ALL_DAYS.length ? null : days, plus, longRest };
  if (!date && /^(?:有料)?(?:1|ワン)ドリンク|ドリンクバー(?:付|込)|^室料$|^通常ルーム(?:料金)?$|^ラグジュアリールーム(?:料金)?$/.test(left)) return { dates: null, days: null, kind: left };
  return { fail: `column:${left}` };
}

// 30 分表の注記の「【年末料金】12月4日~12月24日(12月19日を除く) 【特別料金】12月19日、12月25日~1月3日」→ Map<名前, 日付>。無ければ null
function namedDates(note, refDay) {
  const map = new Map();
  for (const [, name, body] of String(note ?? '').matchAll(/【([^】\d]*料金[^】\d]*)】([^【※]*)/g)) {
    if (!hasDateText(body)) continue;
    const except = /[（(]([^（）()]*)を除く[)）]/.exec(body);
    const main = wideDates(except ? body.replace(except[0], ' ') : body, refDay);
    const skip = except ? wideDates(except[1], refDay) : null;
    const ok = main.days && !main.fail && !B.norm(main.rest) && (!skip || (skip.days && !B.norm(skip.rest) && insideOf(main, skip.days)));
    const key = B.norm(name.replace(CIRCLED, ' '));
    if (!ok || map.has(key)) return { fail: 'named-dates' };
    map.set(key, { ...main, days: new Set([...main.days].filter((day) => !skip?.days.has(day))) });
  }
  if (!map.size) return null;
  const all = [...map.values()].flatMap((item) => [...item.days]);
  return new Set(all).size === all.length ? { map } : { fail: 'named-dates' };
}

const SPECIAL_TABLE = /^(?:年末年始)?特別料金の価格(?:となります|です)$/;
const ASK_YEAR_END = /^年末(?:年始)?(?:特別)?料金は(?:直接)?(?:店舗|お問)/;
const UNDATED_SHIFT = /年末|年始|期間中|正月|三が日|連休|祝/;
const EXTRA_BY_DAY = /(?:年末|年始|期間|正月|三が日|連休|繁忙|週末|土日|祝|[月火水木金土日]曜)[^。]{0,40}(?:(?:\+|プラス)\d+円|割増|割り増し|加算|増し|アップ|UP)/;
const SLOT_PRICE_WORD = /30分|室料|料金|価格/;
const DRINK_BY_DAY = /(?:曜|土日|祝前|週末|平日)[^。※]{0,40}(?:のみ|だけ)[^。※]{0,10}(?:ドリンクバー|DB)/;
const SOLO_ELSEWHERE = /(?:お?ひとり|お?一人|お?1人|1名)様?(?:カラオケ|での|で|の)?[^。※■□●○〇]{0,10}料金[^。※■□●○〇]{0,20}(?:別途|別と|別に|問い?合わ?せ|異な)/;

// 30 分表 1 つ。日付が無く注記にも日が無い表・条件付きの表は null。読めなければ { fail, block（当たりうる日。null は分からない） }
function wideSection(section, ctx) {
  const heading = String(section.heading ?? '');
  if (!/30分/.test(B.norm(`${heading} ${section.time} ${section.title}`))) return null;
  const { refDay } = ctx;
  const header = section.header ?? [];
  const labels = header.slice(1);
  const { text: timeText, loose } = weekdayAndDates(section.time);
  const time = wideDates(openAsClose(timeText), refDay);
  const title = wideDates(section.title, refDay);
  if (NOT_REGULAR_DATED.test(B.norm(`${time.rest} ${title.rest}`)) || /アルコール|朝カラ/.test(B.norm(`${section.time} ${section.title}`))) return null;
  if (labels.length && labels.every((label) => /フリー|パック|FT|コース/.test(B.norm(label)))) return null;
  // 注記と見出しの、日付のある文
  const parts = String(section.note ?? '').split(SENTENCE_MARK);
  const named = namedDates(section.note, refDay);
  const sentences = named ? [] : parts.map((part) => dateSentence(part, refDay)).filter(Boolean);
  const headDates = [];
  let headFail = null;
  const changeInHead = [];
  const headText = heading.replace(/[（(]([^（）()]*は(?:土曜|週末|祝日)日?料金)[)）]/g, (whole, inner) => {
    const read = dateSentence(inner, refDay);
    if (read?.kind !== 'change') return whole;
    changeInHead.push(read);
    return ' ';
  });
  for (const part of headText.split(/[※【】]/)) {
    if (!hasDateText(part) && !dateLists(tidyDates(part)).lists.length) continue;
    const sentence = dateSentence(part, refDay);
    if (sentence && sentence.kind !== 'unknown' && sentence.kind !== 'plan') {
      sentences.push(sentence);
      continue;
    }
    const read = wideDates(part, refDay);
    if (read.fail || !headLeftOk(read.rest)) headFail = 'heading-date';
    else headDates.push(read);
  }
  const special = parts.some((part) => SPECIAL_TABLE.test(B.norm(part)));
  const inHeader = labels.some((label) => hasDateText(label) || dateLists(tidyDates(label)).lists.length);
  const own = sentences.filter((sentence) => sentence.kind === 'own').map((sentence) => sentence.dates);
  const dated = time.has || title.has || headDates.length > 0 || headFail || inHeader;
  if (!dated && !own.length && !named && !(special && ctx.announced)) return null;
  const texts = [timeText, section.title, ...(headFail || headDates.length ? headText.split(/[※【】]/) : []), ...labels, ...(own.length || named ? parts : [])];
  const fail = (reason) => ({ fail: reason, block: possibleDays(texts.filter((text) => text), refDay) });
  if (headFail) return fail(headFail);
  if (named?.fail) return fail(named.fail);
  const badField = [time, title, ...headDates].find((field) => field.fail);
  if (badField) return fail(badField.fail);
  if (sentences.some((sentence) => sentence.kind === 'unknown' || sentence.dates?.fail)) return fail('note-date');
  if (!headLeftOk(time.rest)) return fail(`time:${B.norm(time.rest).slice(0, 40)}`);
  if (title.has && !headLeftOk(title.rest)) return fail('title-date');
  if ((section.rows ?? []).some((row) => !Array.isArray(row) || row.length !== header.length)) return fail('row-width');
  const columns = labels.map((label) => wideColumn(label, refDay, named?.map));
  // 名前と日の対応で 1 つだけ名前が合わない列は、残りの名前の日を使わない
  const blocks = [];
  if (named) for (const column of columns) if (!column.dates) column.fail ??= 'name';
  const unread = columns.filter((column) => column.fail);
  if (named && unread.length && columns.some((column) => column.dates)) {
    const claimed = new Set(columns.filter((column) => column.dates).flatMap((column) => [...column.dates.days]));
    const rest = new Set([...named.map.values()].flatMap((item) => [...item.days]).filter((day) => !claimed.has(day)));
    blocks.push((day) => rest.has(day));
  } else if (unread.length) return fail(unread[0].fail);
  // 表の外側の日付（範囲）と、いちばん内側の表の日
  const fields = [time, title, ...headDates].filter((field) => field.has);
  const outer = [...fields, ...own, ...sentences.filter((sentence) => sentence.kind === 'period').map((sentence) => sentence.dates)];
  const sectionDays = fields.find((field) => field.days)?.days ?? (own.length === 1 ? own[0].days : null) ?? (dated || own.length || named ? null : ctx.announced);
  const after = Math.min(Infinity, ...sentences.filter((sentence) => sentence.kind === 'after').map((sentence) => sentence.day));
  const used = [];
  for (const [index, column] of columns.entries()) {
    if (column.fail) continue;
    // 始まりだけ・終わりだけの列は、当たる日を使わない（終わりが公式の文で決まらない）
    if (column.dates && !column.dates.days) {
      const { from, to } = column.dates;
      blocks.push((day) => day >= from && day <= to);
      continue;
    }
    const days = column.dates?.days ?? sectionDays;
    if (!days) return fail('no-dates');
    if (!outer.every((range) => insideOf(range, days))) return fail('date-conflict');
    if ([...days].some((day) => day >= after)) return fail('after-date');
    if (column.plus && !insideOf({ days }, column.plus)) return fail('plus');
    used.push({ index, column, days });
  }
  if (!used.length) return fail('no-dates');
  if (used.some(({ column }) => column.dates) && used.some(({ column }) => !column.dates)) return fail('mixed-dates');
  for (const sentence of sentences) {
    if (sentence.kind !== 'block') continue;
    if (!sentence.dates.days) return fail('note-date');
    blocks.push((day) => sentence.dates.days.has(day));
  }
  if (loose) blocks.push((day) => dayMatches(day, loose) && !used.some(({ days }) => days.has(day)));
  for (const { column } of used) for (const days of column.loose ?? []) blocks.push((day) => dayMatches(day, days) && !used.some((item) => item.days.has(day)));
  // 表の形ごとに readSection（v2 の読み方）へ渡す
  const cleanTime = tidyTime(time.rest);
  const cleanTitle = title.has ? title.rest : String(section.title ?? '').replace(CIRCLED, ' ');
  const titleTime = TIME_RANGE.test(tidyTime(cleanTitle)) ? tidyTime(cleanTitle) : cleanTitle;
  // 「料金」の「金」を v2 の readSection が曜日と読むので除く（料金の種類の列の表）
  const noPriceWord = (text) => text.replace(/料金/g, '');
  const pick = (index) => section.rows.map((row) => [row[0], row[index + 1]]);
  const pieces = [];
  // 「1ドリンクオーダー制/学割・シニアはソフトドリンク飲み放題付」: v2 の drinkOf が読む語（ドリンクバー）にそろえる
  const barWord = (text) => String(text ?? '').normalize('NFKC').replace(/((?:学割|学生|シニア)[^。※\n]{0,12}?)ソフトドリンク飲み放題(?=付|込)/g, '$1ドリンクバー');
  const base = { ...section, heading: headText, time: noPriceWord(cleanTime), title: barWord(noPriceWord(titleTime)), note: barWord(section.note) };
  if (used.some(({ column }) => column.band)) {
    if (used.some(({ column }) => !column.band) || TIME_RANGE.test(cleanTime) || TIME_RANGE.test(titleTime)) return fail('band-columns');
    for (const item of used) pieces.push({ item, section: { ...base, time: `${item.column.band}`, header: ['', '全日'], rows: pick(item.index) } });
  } else if (used.some(({ column }) => column.kind)) {
    if (used.some(({ column }) => !column.kind) || unread.length) return fail('column-kind');
    const room = used.find(({ column }) => /^通常ルーム/.test(column.kind));
    if (room) pieces.push({ item: room, section: { ...base, header: ['', '全日'], rows: pick(room.index) } });
    else if (used.some(({ column }) => /ルーム/.test(column.kind))) return fail('column-kind');
    else pieces.push({ item: used[0], section: { ...base, header } });
  } else {
    for (const item of used) pieces.push({ item, section: { ...base, header: ['', '全日'], rows: pick(item.index) } });
  }
  const out = [];
  let soloExtra = null;
  let sololess = false;
  let soloUnknown = false;
  for (const { item, section: piece } of pieces) {
    if (B.taxExcluded(piece, ctx.shopTax)) return fail('tax-excluded');
    // 1 人の追加料金を読めない注記（「入室時に+200円」）の表は、1 人の金額だけを不明にする
    let extra = B.soloNoteExtra(piece);
    if (Number.isNaN(extra)) {
      soloUnknown = true;
      extra = null;
    }
    if (typeof extra === 'number') soloExtra = extra;
    const read = B.readSection(piece, ctx.allStudents, extra);
    if (!read?.length || read.length !== 1) return fail('table');
    out.push({ ...withMinimum(read[0], ctx.minimums.get(section)), days: item.column.days, longRest: Boolean(item.column.longRest), plus: item.column.plus ?? null, dates: item.days });
    if (extra === null && read[0].solo === null) sololess = true;
  }
  // 「12/28~12/31含む」の列がある表は、その日はその列だけを使う
  const changes = [...sentences, ...changeInHead].filter((sentence) => sentence.kind === 'change');
  if (changes.some((change) => change.dates.fail || !change.dates.days)) return fail('change-date');
  return { columns: out.map((column) => ({ ...column, changes })), blocks, soloExtra, sololess, soloUnknown, seniorDrink: DRINK_BY_DAY.test(B.norm(section.note)), special: !dated && !own.length && !named };
}

// お知らせ・ほかの表の注記の、曜日の扱いを言う文。{ blocks, changes（曜日の扱い。曜日の列のある表に効く）, unclear }
// 料金を変えると言うほかの文は、読めた表の全部に watchSentences を掛けて止める
const WEEKDAY_SHIFT = /(?:土曜|週末|祝日|日祝|土日祝?|休日|日曜|平日)日?(?:料金|扱い)/;
function wideNotices(shop, refDay) {
  const blocks = [];
  const changes = [];
  const unclear = []; // 曜日の扱いを変えるが、どの表のことか・どの日か決められない文の日
  const slotNote = (section) => /30分/.test(B.norm(`${section.heading} ${section.time} ${section.title}`));
  const slotHeadings = new Set((shop.sections ?? []).filter(slotNote).map((section) => section.heading)); // 30 分表の見出しは wideSection が読む
  const texts = [[shop.notice, true], ...(shop.price_notes ?? []).map((text) => [text, true]),
    ...(shop.sections ?? []).filter((section) => !slotNote(section)).flatMap((section) => [slotHeadings.has(section.heading) ? '' : section.heading, section.time, section.title, section.note, ...(section.header ?? []).slice(1)].map((text) => [text, false]))];
  for (const [text, own] of texts) {
    for (const part of String(text ?? '').split(SENTENCE_MARK)) {
      const sentence = dateSentence(part.replace(/^[（(]([^（）()]*(?:[（(][^（）()]*[)）][^（）()]*)*)[)）]$/, '$1'), refDay);
      const plain = B.norm(part);
      if (!sentence) {
        if (/年末|年始|期間中/.test(plain) && WEEKDAY_SHIFT.test(plain)) unclear.push(() => true);
        continue;
      }
      if (sentence.kind === 'change') {
        if (own && sentence.dates.days && !sentence.dates.fail) changes.push(sentence);
        else unclear.push(possibleDays([part], refDay) ?? (() => true));
      } else if (WEEKDAY_SHIFT.test(plain)) unclear.push(possibleDays([part], refDay) ?? (() => true));
      if (!own) continue;
      if (sentence.kind === 'after') blocks.push((day) => day >= sentence.day);
    }
  }
  return { blocks, changes, unclear };
}

const matchesKind = (days, kind) => (kind === '週末' ? days.has('土') && days.has('日') && !days.has('月') : kind === '平日' ? days.has('月') : days.has(kind));
// ある日の、同じ時間帯・同じ飲み物の列から 1 つの列を決める。そのまま組めるときは group、決められなければ null
function columnsOnDay(group, day, notice) {
  const whole = (column) => [{ ...column, days: new Set(B.ALL_DAYS), id: `${column.id}!` }];
  if (group.length === 1 && !group[0].days) {
    // 曜日の列が無い表は「(日付)は週末料金」を反映できない
    return [...group[0].changes, ...notice.changes].some((change) => change.dates.days.has(day)) ? null : whole(group[0]);
  }
  if (group.some((column) => !column.days)) return null;
  const plus = group.filter((column) => column.plus?.has(day));
  if (plus.length) return plus.length === 1 ? whole(plus[0]) : null;
  // 曜日の扱いが決まらない日でも、金額がどの列も同じなら 1 つに決まる
  const text = (column) => JSON.stringify([column.prices, column.solo]);
  if (group.every((column) => text(column) === text(group[0])) && group.some((column) => dayMatches(day, column.days))) return whole(group[0]);
  // 表の注記・見出しが曜日の扱いを書いていれば、その表はそれだけに従う（昼の表は 12/26 から、夜の表は 12/25 からの店がある）
  const own = group.flatMap((column) => column.changes);
  if (!own.length && notice.unclear.some((test) => test(day))) return null;
  // 表に書いていない日を、お知らせが「(日付)は週末料金」と言うときは、どちらに従うか決められない
  if (own.length && !own.some((change) => change.dates.days.has(day)) && notice.changes.some((change) => change.dates.days.has(day))) return null;
  const kinds = new Set((own.length ? own : notice.changes).filter((change) => change.dates.days.has(day)).map((change) => change.as));
  if (kinds.size > 1) return null;
  if (kinds.size) {
    const [kind] = kinds;
    const fit = group.filter((column) => matchesKind(column.days, kind));
    return fit.length === 1 ? whole(fit[0]) : null;
  }
  if (isHoliday(day) && !group.some((column) => column.days.has('祝'))) return null; // 祝日の記載が無い
  // 「金~日・祝日・連休」: 祝日の隣の平日は、連休に入るか決められない
  if (group.some((column) => column.longRest) && !isHoliday(day) && (isHoliday(day - 1) || isHoliday(day + 1))) return null;
  const fit = group.filter((column) => dayMatches(day, column.days));
  if (fit.length === 1) return whole(fit[0]);
  // 祝日が平日に当たる日（1/1（金））は、「土・日・祝日」のように祝日を土日と同じ列に書いた表だけ、その列にする
  if (isHoliday(day) && !isHoliday(day + 1)) {
    const holiday = group.filter((column) => column.days.has('祝'));
    if (holiday.length === 1 && holiday[0].days.has('土') && holiday[0].days.has('日')) return whole(holiday[0]);
  }
  // 平日の祝前日のように 2 つの列に当たる日は、どちらか決められない（当たる列の金額が全部同じなら 1 つにする）
  return fit.length && fit.every((column) => text(column) === text(fit[0])) ? whole(fit[0]) : null;
}

// お知らせに年つきで書かれた日付（「2026年11月27日~2027年1月11日は年末年始特別料金となります」）の日
function writtenYearDays(shop, refDay) {
  const days = new Set();
  for (const text of [shop.notice, ...(shop.price_notes ?? [])]) {
    for (const part of String(text ?? '').split(SENTENCE_MARK)) {
      if (!/20\d{2}/.test(part.normalize('NFKC'))) continue;
      const read = wideDates(part, refDay);
      if (read.days && !read.fail) for (const day of read.days) days.add(day);
    }
  }
  return days;
}

// 店の日付つきの 30 分表を、広い読み方で読む。返す値は readDatedTables と同じ形（soloUnknown: 1 人の金額は全部の日で不明）
export function readDatedTablesWide(shop, refDay, week, periods = []) {
  const sections = shop.sections ?? [];
  if (!week) return { reason: 'no-hours' };
  const unknownClasses = unknownClassesOf(shop);
  // 「特別料金の価格となります」の表に当てる期間: 料金の告知の期間がちょうど 1 つで、始まり・終わりがあり、年の決め方が表と同じとき
  const [only] = periods;
  const announced = periods.length === 1 && Number.isFinite(only.from) && Number.isFinite(only.to) && /特別料金/.test(B.norm(only.label))
    && only.from >= refDay - FIRST_BACK && only.from <= refDay + FIRST_AHEAD && only.to - only.from <= SPAN_MAX
    ? new Set(Array.from({ length: only.to - only.from + 1 }, (_, i) => only.from + i)) : null;
  const ctx = {
    announced,
    minimums: orderMinimums(shop),
    allStudents: studentRule(shop) !== 'member',
    shopTax: sections.some((section) => /税[別抜]/.test(B.norm(`${section.heading} ${section.time} ${section.title} ${section.note}`)))
      || (shop.price_notes ?? []).some((text) => /税[別抜]/.test(B.norm(text))),
  };
  const slotParts = sections.filter((section) => /30分/.test(B.norm(`${section.heading} ${section.time} ${section.title}`)))
    .flatMap((section) => String(section.note ?? '').split(SENTENCE_MARK)).map((part) => B.norm(part));
  if (slotParts.some((part) => ASK_YEAR_END.test(part))) return { reason: 'ask-year-end' };
  // 日付の無い文で、日によって料金を変える（「年末年始は週末料金」「土日は+50円」）。どの日の金額か決められないので使わない
  if (slotParts.some((part) => !hasDateText(part) && UNDATED_SHIFT.test(part) && WEEKDAY_SHIFT.test(part))) return { reason: 'undated-shift' };
  if (slotParts.some((part) => EXTRA_BY_DAY.test(part))) return { reason: 'extra-by-day' };
  if ([shop.notice, ...(shop.price_notes ?? [])].flatMap((text) => String(text ?? '').split(SENTENCE_MARK)).map((part) => B.norm(part))
    .some((part) => EXTRA_BY_DAY.test(part) && SLOT_PRICE_WORD.test(part) && !PLAN_ONLY.test(part))) return { reason: 'extra-by-day' };
  const written = writtenYearDays(shop, refDay);
  // 見出しの書き方の揺れ（bigecho/labels.mjs）。年の基準・表の鍵は、公式の文字のままの表で決める
  const period = noticePeriod(shop.notice, (text) => wideDates(text, refDay));
  const tidied = (section, base) => {
    const tidy = tidySection(section, { period, isoOf, datesIn: (text) => wideDates(text, base) });
    if (ctx.minimums.has(section)) ctx.minimums.set(tidy, ctx.minimums.get(section)); // 1 ドリンクの最低額は元の表で決める（表そのものが鍵）
    return tidy;
  };
  const read = sections.map((section) => {
    const noted = isDatedSlotSection(section) ? null : notedAt(shop, section, datedSectionKey(section));
    const base = noted === null ? datedSectionBase(shop, section, refDay) : dayNumber(jstDate(noted));
    const result = wideSection(tidied(section, base), { ...ctx, refDay: base });
    if (!result || result.fail || isDatedSlotSection(section) || noted !== null) return result;
    // 日付が注記にしか無い表は、最初に見た日（dated_since）が記録されない。1 年残った注記を翌年の日付と読まないように、
    // 注記の年・曜日の括弧か、お知らせの年つきの期間で、年が公式の文から決まるときだけ使う
    const days = new Set(result.columns.flatMap((column) => [...column.dates]));
    if ([...days].every((day) => written.has(day))) return result;
    const next = result.special ? null : wideSection(tidied(section, base + 365), { ...ctx, refDay: base + 365 });
    if (next && (next.fail || next.columns.every((column) => [...column.dates].every((day) => days.has(day))))) return result;
    return { fail: 'note-year', block: (day) => days.has(day) || result.blocks.some((block) => block(day)) };
  });
  const good = read.filter((result) => result && !result.fail);
  if (!good.length) return read.some(Boolean) ? { reason: read.find(Boolean).fail } : null;
  const lost = read.find((result) => result?.fail && !result.block);
  if (lost) return { reason: lost.fail };
  // 「特別料金の価格」と書いた表を使うのは、日付の無い 30 分表の全部にそう書いてあるときだけ
  if (good.some((result) => result.special) && sections.some((section, i) => !read[i] && B.isSlotSection(section))) return { reason: 'special-part' };
  const notice = wideNotices(shop, refDay);
  const blocks = [...read.flatMap((result) => (result?.fail ? [result.block] : result?.blocks ?? [])), ...notice.blocks];
  // 「お一人様料金は別途ご用意しております」と書いて 1 人の金額の行が無い店は、1 人の金額を不明にする（2 人以上の金額を 1 人に出さない）
  const soloRow = good.some((result) => result.columns.some((column) => column.solo !== null));
  const elsewhere = [shop.notice, ...(shop.price_notes ?? []), ...sections.map((section) => section.note)].some((text) => SOLO_ELSEWHERE.test(B.norm(text ?? '')));
  const soloUnknown = (!soloRow && elsewhere) || good.some((result) => result.soloUnknown) || (good.some((result) => result.soloExtra !== null) && good.some((result) => result.sololess));
  const classes = [...new Set([...unknownClasses, ...(good.some((result) => result.seniorDrink) ? ['シニア'] : [])])];
  const columns = good.flatMap((result) => result.columns).map((column, id) => ({ ...column, id, solo: soloUnknown ? null : column.solo }));
  const days = new Map();
  const tables = new Map();
  for (const day of [...new Set(columns.flatMap((column) => [...column.dates]))].sort((a, b) => a - b)) {
    if (blocks.some((block) => block(day))) continue;
    const groups = new Map();
    for (const column of columns.filter((item) => item.dates.has(day))) {
      const key = `${column.hours}|${column.drinks.drink}`;
      groups.set(key, [...(groups.get(key) ?? []), column]);
    }
    const chosen = [...groups.values()].map((group) => columnsOnDay(group, day, notice));
    if (chosen.some((group) => !group)) continue;
    const here = chosen.flat();
    // 開店・閉店の時刻が違う日は別の表にする（completeBands が時間帯の無い所を "?" で埋めるときに、日によって違うと使えない）
    const key = `${here.map((column) => column.id).join(',')}|${JSON.stringify(hoursOnDay(day, week))}`;
    if (!tables.has(key)) {
      const built = B.buildPlans(agreeMinimum(here), { keepAmbiguous: true, explicitDays: true });
      const problem = built?.plans.length ? B.checkCoverage(built.plans, week, { barApart: true }) : 'empty';
      if (problem && !(problem === 'gap' && gapsBetween(here, columns))) {
        tables.set(key, null);
      } else {
        const v2table = (plans) => classesUnknown([{ band: '30分', customers: B.CUSTOMERS, plans, note: '' }], classes);
        tables.set(key, { regular: v2table(built.plans), solo: built.solos.length ? v2table(built.solos) : [] });
      }
    }
    if (tables.get(key)) days.set(day, key);
  }
  for (const [key, table] of tables) if (!table) tables.delete(key);
  if (!days.size) return { reason: 'no-days' };
  const other = sections.some((section, i) => !read[i] && !B.isSlotSection(section));
  return { days, tables, other, wide: true, soloUnknown, spans: columns.map((column) => column.dates) };
}

// 通常の表として読める（日付の無い）30 分表に、期間の料金だと書いてあるか（「特別料金の価格となります」「12/12~12/22は上記料金となります」）。
// 告知の期間が過ぎたあとも表がそのまま残っていれば、取った日が期間の外でも通常の表にしない
function seasonalBase(shop, refDay) {
  return (shop.sections ?? []).some((section) => B.isSlotSection(section) && String(section.note ?? '').split(SENTENCE_MARK)
    .some((part) => SPECIAL_TABLE.test(B.norm(part)) || dateSentence(part, refDay)?.kind === 'own'));
}

// 告知の期間（日の番号。開いた側は ±Infinity）から、日付つきの表のある日を抜き、その日を表の期間にする。
// dayTable: Map<日の番号, 表の番号か "?">。期間は from の順で、重ならない
function periodsWithDays(periods, dayTable) {
  const days = [...dayTable.keys()].sort((a, b) => a - b);
  const out = [];
  for (const period of periods) {
    let from = period.from;
    for (const day of days) {
      if (day < period.from || day > period.to) continue;
      if (day > from) out.push({ from, to: day - 1, table: '?', label: period.label });
      from = day + 1;
    }
    if (from <= period.to) out.push({ from, to: period.to, table: '?', label: period.label });
  }
  let run = null;
  for (const day of days) {
    const table = dayTable.get(day);
    if (run && run.to === day - 1 && run.table === table) {
      run.to = day;
      continue;
    }
    run = { from: day, to: day, table, label: DATED_LABEL };
    out.push(run);
  }
  return out.sort((a, b) => a.from - b.from).map((period) => ({
    from: Number.isFinite(period.from) ? fromDayNumber(period.from) : null,
    to: Number.isFinite(period.to) ? fromDayNumber(period.to) : null,
    table: period.table, label: period.label, ...(period.table === '?' ? { reason: 'period_unknown' } : {}),
  }));
}

// ---- 日付つきの表を使う前の、店ページの文の確認（文の読み方は bigecho/sentences.mjs） ----

const ABOUT_TABLE = /上記|下記|表示|表記|記載|掲載|現在|こちら|この料金/;
const LAST_DAY = /終了|限り|最終/;
const ROOM_IN_OTHER = /室料|(?<!\d時)30分|全(?:て|部)?の?(?:プラン|料金)/;
// 部屋の種類の追加料金（「ラグジュアリールームは30分+50円」）。通常の部屋の金額だけを出すので、文を notes に残す
const ROOM_EXTRA = /(?:ルーム|プロジェクター)[^。]*\+\d+円/;

const PAST_CHANGE = /(\d{4})[年/](\d{1,2})[月/](\d{1,2})日?(?:\([^)]*\))?\s*(?:より|から)[^。]*(?:しました|致しました|になりました|となりました)$/;
function pastChange(unit, refDay) {
  const found = PAST_CHANGE.exec(B.norm(unit));
  return Boolean(found) && (unit.match(/\d{1,2}[月/]\d{1,2}/g) ?? []).length === 1
    && Date.UTC(Number(found[1]), Number(found[2]) - 1, Number(found[3])) / DAY_MS <= refDay;
}

// spans: 読めた表の列ごとの日の集合。返す値は { fail } か { blocks（使わない日の判定）, hours（Map<日, { open, close }>。営業時間の変わる日）,
//   hoursText（Map<日, 文>）, rooms（部屋の種類の追加料金の文） }
// wide: 広い読み方の表（曜日の扱いを columnsOnDay が見る）。undated が false なら通常の表の店。日付の無い文は、日付つきの表と同じ決まりに
//   通常期のページの文を足して読む（bigecho/rest.mjs の readsNormal）
// week: 店の営業時間（短くなる日だけを止める）。handled: 日付の無い文を、時期の注意の決まりが期間にしたか。onlyDated: 通常の表が無い店の日付つきの表
const EN_DAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:days?)?';
const EN_CLOSED = new RegExp(`closed(?:on|every|:)*${EN_DAY}|${EN_DAY}:?closed`, 'i'); // 「Closed on Wednesday」
const weeklyClosed = (unit) => {
  const text = B.norm(unit).replace(/(?:店休日?|定休日?|休業日?|お?休み)[はが:]?(?:なく|無く|なし|無し|ありません|ございません)/g, '');
  return /定休/.test(text) || EN_CLOSED.test(text) || (/毎週|毎月|隔週|第[\d一二三四五]|[月火水木金土日]曜/.test(text) && /休業|休館|店休|休店|(?<![春夏秋冬])休み|お休み/.test(text) && !/\d{1,2}[月/]\d{1,2}/.test(text));
};

// 30 分表でない表（パック・フリータイムなど）の注記でも、店の休み・日付のある営業時間の話は確かめる（「1/19は休業いたします」「水曜定休」「12/31は18時閉店」）。
// プラン・受付・利用の時間の話と、日付の無い閉店の時刻（帯の端の読み方 bandEdges が見る）は、ここでは見ない
const PLAN_SAID = /フリータイム|パック|受付時間|利用時間|プラン|コース|実施|宴会|飲み?放題|クーポン|割引/;
const USE_SAID = /受付|入室|入店|ラスト|利用|料金|円/;
const SHOP_CUT = /(?<![~〜～])(?:閉店|閉館|CLOSE|クローズ)(?!まで|迄|時間|時刻|の?\d|\d)|短縮|時短/i;
const SHOP_REST = /休業|休館|店休|定休|休店|(?<![春夏秋冬])休み|貸し?切|閉館|(?:営業|深夜)[^、。]{0,6}(?:休止|中止|停止|見合わせ|取り?やめ)|営業(?:は|を)?(?:いた|致)?し(?:ません|ておりません)/;
const SHOP_TIME = /営業|閉店|開店|閉館|開館|短縮|時短|オープン|OPEN|CLOSE|クローズ/i;
// 店の休み・短縮を理由に言う文（「1/19は店休日のためフリータイム実施なし」）は、プランの語があっても店の話
const REST_CAUSE = /(?:休業|休館|店休|定休|休店|貸し?切)[^、。,]{0,8}(?:ため|為|につき|により|に伴い|なので)/;
const CUT_CAUSE = /(?:短縮|時短|閉店|閉館)[^、。,]{0,8}(?:ため|為|につき|により|に伴い|なので)/;
// 理由と、その後ろの話に分ける。{ head: 理由までの文, headDated, tailDated, plain: 後ろがプランを行わない話だけか, planned } か null（理由を言う文でない）
const TAIL_MORE = /\d|翌|次の日|前日|同日|当日|以降|曜|平日|週末|土日|祝|料金|価格|円|室料|割|入店|入室|来店|利用|案内|営業|時間|時短|短縮|閉|休[業館店]|貸し?切|お断り|変更/;
function causeOf(unit) {
  const found = REST_CAUSE.exec(unit) ?? CUT_CAUSE.exec(unit);
  if (!found) return null;
  const [word] = /^(?:休業日?|休館日?|店休日?|定休日?|休店日?|貸し?切|短縮|時短|閉店|閉館)/.exec(found[0]);
  const [head, tail] = [unit.slice(0, found.index + word.length), unit.slice(found.index + found[0].length)];
  const datedText = (text) => dateLists(tidyDates(text)).lists.length > 0;
  return { head, headDated: datedText(head), tailDated: datedText(tail), planned: PLAN_SAID.test(tail), plain: PLAN_SAID.test(tail) && !TAIL_MORE.test(tail.normalize('NFKC')) };
}
function shopTalkInOther(unit) {
  const text = B.norm(unit).replace(/(?:店休日?|定休日?|休業日?|休館日?|お?休み)(?:[はが:]?(?:なく|無く|なし|無し|ありません|ございません)|[はを]?(?:除く|除き|除外))|年中無休/g, '');
  if (DAY_ROW.test(unit) || REST_CAUSE.test(text) || (CUT_CAUSE.test(text) && (hasDateText(unit) || dateLists(tidyDates(unit)).lists.length > 0))) return true;
  const clauses = text.split(/[、。,]/).filter((clause) => !PLAN_SAID.test(clause));
  if (clauses.some((clause) => SHOP_REST.test(clause))) return true;
  return clauses.some((clause) => SHOP_CUT.test(clause) || (SHOP_TIME.test(clause) && !USE_SAID.test(clause))) && (hasDateText(unit) || dateLists(tidyDates(unit)).lists.length > 0);
}

// 文の分け方。帯の端の読み方（bandEdges）にも同じものを渡す
const sentenceUnits = (text) => unitsOf(namedDays(text), { joinLines: joinDateLines, isDateOnly: (part) => bareDates(dateLists(tidyDates(part.replace(DATES_HEAD, ''))).rest) });

// 日付だけの文か（unitsOf が、何の日か分からない日付の行だけをこの形で返す）
const bareDates = (rest) => DATE_ONLY.test(rest.replace(/[\s【】「」『』<>〈〉]/g, ''));

// 日付のある文が、その日を休み・読めない営業時間として全部止める文か（下の dated の blocks.push(days) と同じ読み方）。bandEdges が、すぐ下の時刻の行をその日だけの話とみなすのに使う
function stopsOwnDays(unit, text) {
  const { lists, rest, until } = dateLists(tidyDates(yearSlashDates(unit)));
  if (bareDates(rest)) return true;
  if (!lists.length || until || aboutBirthday(unit) || aboutBooking(unit, text) || opensEarlier(unit) || !possibleDays([unit], 0)) return false;
  const time = hoursSentence(rest);
  return Boolean(time && (time.closed || time.unread) && !time.until);
}

function watchSentences(shop, refDay, spans, { wide = false, undated = true, skip = () => false, week = null, handled = () => false, onlyDated = false } = {}) {
  const blocks = [];
  const hours = new Map();
  const hoursText = new Map();
  const rooms = [];
  const restOf = (text) => dateLists(tidyDates(text));
  const units = sentenceUnits;
  const twoDrinks = twoDrinksOf(shop);
  // 日付のある文 1 つ。読んでよい文なら true、日を止めたら true、日も決められなければ false
  const dated = (unit, inSlot) => {
    const { lists, rest, until } = restOf(unit);
    // 読み切れなかった日が 1 つでも残れば、読めた日だけを止めて済ませない（書き方を 1 つずつ足しても、知らない書き方の 2 日目に金額が残るため）。
    // どの日の金額も変えない文（催し・どの日も短くならない営業時間・読んでよいプランの文）は、残っていてもよい
    const left = leavesDay(rest);
    // 当たりうる日。「(日付)より・から」はその日から後、「土曜日及び(日付)」は土曜も
    const test = () => {
      const days = possibleDays([unit], refDay);
      if (!days) return null;
      const open = /\u0000\s?(?:より|から)/.test(rest) ? Math.min(...datesOfListsWhy(lists, refDay, { lenient: true }).days) : Infinity;
      const weekend = /土曜日?及び|土日・/.test(rest) ? (/土日/.test(rest) ? ['土', '日'] : ['土']) : [];
      return (day) => days(day) || day >= open || weekend.includes(WEEK_JA[new Date(day * DAY_MS).getUTCDay()]);
    };
    // 料金の語の無い文は、月だけの言い方（「12月中は全日10時OPEN」）も、その月の全部の日として読む
    const monthOr = () => {
      const whole = B.norm(unit);
      const months = [...whole.matchAll(/(\d{1,2})月(?=中|の|は|も|・|、|に|限定)/g)].map((m) => Number(m[1]));
      // 「12月より」はその月の 1 日から（取った日にいちばん近い年）
      const since = /(\d{1,2})月(?:から|より|以降)/.exec(whole);
      if (since && !months.length && !/\d{1,2}(?:月\d|\/\d)/.test(whole)) {
        const first = [-1, 0, 1].map((n) => dayIn(yearOfDay(refDay) + n, Number(since[1]), 1)).sort((a, b) => Math.abs(a - refDay) - Math.abs(b - refDay))[0];
        return test() ?? ((day) => day >= first);
      }
      return test() ?? (months.length && !/\d{1,2}(?:月\d|\/\d)|\d月(?:から|より|以降|末|まで|~)/.test(whole) ? (day) => months.includes(new Date(day * DAY_MS).getUTCMonth() + 1) : null);
    };
    // その日だけの話なら、その日を使わない。改定・更新・切り替えの日なら、その日から後を全部使わない。どちらとも決まらなければ店ごと使わない
    const pushScoped = (days) => {
      const scope = scopeOf(rest, { until: Boolean(until), ranged: lists.some((list) => list.some(({ b }) => b)), other: !mentionsPrice(rest) });
      const first = scope === 'from' ? Math.min(...(datesOfListsWhy(lists, refDay, { lenient: true }).days ?? [])) : null;
      if (scope === 'no' || first === Infinity) return false;
      blocks.push(first === null ? days : (day) => day >= first || days(day));
      return true;
    };
    // 何の日か分からない日付の行（「1/19(火)」だけ）は、その日を使わない
    if (bareDates(rest)) {
      const days = test();
      if (days) blocks.push(days);
      return Boolean(days);
    }
    const time = hoursSentence(rest.includes('\u0000') ? rest : `\u0000${rest}`, { lastDay: Boolean(until) && lists.length === 1 && lists[0].length === 1 && !lists[0][0].b });
    if (time) {
      const timed = !time.closed && !time.unread && !time.until;
      const shorter = (day) => !week || hoursOnDay(day, week).some(([from, to]) => (time.open !== null && from < time.open) || (time.close !== null && to > time.close));
      // どの曜日・祝日の営業時間も短くならない時刻なら、日が決まらなくても（「12月より全日10時オープン」）金額は変わらない
      if (timed && week && !Array.from({ length: 400 }, (_, i) => refDay + i).some(shorter)) return true;
      if (left) return false;
      const days = monthOr();
      if (!days) return false;
      if (time.until) {
        const last = lists.length === 1 && lists[0].length === 1 && !lists[0][0].b ? placeDay(lists[0][0].a, null, refDay) : null;
        const first = time.from ? Math.min(...(datesOfListsWhy(lists, refDay, { lenient: true }).days ?? [])) : last;
        if (first === null || !Number.isFinite(first)) return false;
        blocks.push((day) => (time.from ? day >= first || days(day) : day > first));
        return true;
      }
      if (time.closed || time.unread) blocks.push(days);
      else if (!undated && time.loose) blocks.push((day) => (time.everyDay || days(day)) && shorter(day));
      else if (!undated) blocks.push((day) => days(day) && shorter(day));
      else {
        for (const day of new Set(spans.flatMap((span) => [...span]))) {
          if (!days(day) && !(time.loose && time.everyDay)) continue;
          const now = hours.get(day) ?? { open: null, close: null };
          hours.set(day, { open: time.open === null ? now.open : Math.max(now.open ?? 0, time.open), close: time.close === null ? now.close : Math.min(now.close ?? Infinity, time.close) });
          hoursText.set(day, unit);
        }
      }
      return true;
    }
    if (!mentionsPrice(rest)) {
      // 料金の語の無い文。読んでよい形だけを通し、ほかはその日を止める
      const other = datedOther(rest);
      if (other === 'ok') return true;
      if (other === 'table' || left) return false;
      // 年つきの日付が全部、取った日より前の話（「2025年9月1日に…」）は、もう済んでいる
      const years = [...B.norm(unit).matchAll(/(\d{4})[年/](\d{1,2})[月/](\d{1,2})/g)];
      if (years.length && years.length === (B.norm(unit).match(/\d{1,2}[月/]\d{1,2}(?!\d)/g) ?? []).length && !/から|より|以降|~/.test(B.norm(unit))
        && years.every((m) => Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS < refDay)) return true;
      const days = monthOr();
      if (!days) return false;
      return pushScoped(days);
    }
    if (saysNotNow(rest)) return false;
    const sentence = dateSentence(unit, refDay);
    if (sentence?.kind === 'after') {
      if (left) return false;
      blocks.push((day) => day >= sentence.day);
      return true;
    }
    const kind = sentenceKind(rest);
    if (left && (kind !== 'ok' || sentence?.kind === 'own')) return false;
    if (sentence?.kind === 'own' || /^現在の料金表は\u0000(?:に|と)なります$/.test(compactRest(rest))) {
      // 注記の「(日付)は上記料金となります」は表の読み方が見る。お知らせに書いた「表示の料金は(日付)まで」は、その外の日を使わない
      const { dates } = sentence;
      if (inSlot) return true;
      if (dates.fail) return false;
      blocks.push((day) => (dates.days ? !dates.days.has(day) : day < dates.from || day > dates.to));
      return true;
    }
    // 月だけの日付（「1月以降の料金は未定です」）は、その月から（その月を）使わない。月の範囲が決まらなければ店ごと使わない
    if (kind !== 'season' && !lists.length && namesMonth(rest) && !onlyAboutPlans(rest)) {
      const month = monthOr();
      if (month) blocks.push(month);
      return Boolean(month);
    }
    if (kind === 'ok' && !(lists.length && plansOnly(rest))) return true;
    const days = test();
    if (!days) return false;
    // 「12/31は週末料金となります」: 広い読み方は曜日の列のある表に反映する（columnsOnDay。曜日の列が無ければその日を使わない）
    if (sentence?.kind === 'change' && wide) return true;
    // 季節の料金の告知は、表の列の日を分けないときだけ読む。分けるなら、告知が指す日の金額は表から決まらない（表の日の途中から
    // 始まる「12/31~1/3は特別料金」は、その日を使わない。表の最初の日と、表の日の半分より多くに当たる告知は、期間全体の告知と読む）
    if (kind === 'season') {
      // 通常の表の店では、告知の期間（もう "?" の日）から漏れた日も止める（「1/19(火) 20(水)は特別料金」）
      if (!undated) {
        blocks.push(days);
        return true;
      }
      const all = [...new Set(spans.flatMap((span) => [...span]))];
      const whole = days(Math.min(...all)) && all.filter(days).length * 2 > all.length;
      if (!whole && spans.some((span) => [...span].some(days) && ![...span].every(days))) blocks.push(days);
      return true;
    }
    // 「表示の料金は12/30までです」「上記料金は12/30で終了します」: その日より後を使わない
    if (lists.length === 1 && lists[0].length === 1 && !lists[0][0].b && (until || /\u0000(?:で|をもって|をもちまして)終了/.test(compactRest(rest)))
      && /^(?:上記|表示|表記|記載|掲載|現在|こちら)の?(?:料金|価格|室料)は、?\u0000(?:まで|迄)?(?:(?:で|をもって|をもちまして)終了)?(?:です|(?:と|に)なります|(?:(?:いた|致)?し)?ます|となっております)?$/.test(compactRest(rest))) {
      const last = placeDay(lists[0][0].a, null, refDay);
      if (last === null || !weekdayFits(last, lists[0][0].a.w)) return false; // 曜日が合わない文は、別の年の書き残しかもしれない
      blocks.push((day) => day > last);
      return true;
    }
    // 「記載の料金は12/30まで…」のほかの形: 止める日の向きが決まらない
    if (ABOUT_TABLE.test(rest) && (until || LAST_DAY.test(rest)) && lists.every((list) => list.every(({ b }) => !b))) return false;
    return pushScoped(days);
  };
  // 告知の読み方が 1 日だけの期間にした文でも、改定・更新の日（「12/28に料金を改定いたします」）なら、その日から後を見直す
  const onward = (unit) => {
    const { lists, rest, until } = restOf(unit);
    return lists.length === 1 && lists[0].length === 1 && !lists[0][0].b && !/\u0000\s?(?:より|から|以降)/.test(rest) && scopeOf(rest, { until: Boolean(until), other: !mentionsPrice(rest) }) !== 'day';
  };
  // label: 表の見出しの欄か（条件の名前だけ。区分の断りは見る）。ownNote: 30 分表の注記か
  const watch = (said, inSlot, text, tableDated = false, section = null, { label = false, ownNote = false } = {}) => {
    let unit = yearSlashDates(said); // 「～翌年1月/7」も日付の範囲
    const cause = causeOf(unit);
    if (cause?.headDated) {
      // 「1/19は店休日のため…」: 理由の日は店の休み。後ろにもほかの日があれば、どちらの日の話か決まらない
      if (cause.tailDated || leavesDay(restOf(unit).rest)) return false;
      if (cause.plain) unit = cause.head;
      else if (!watch(cause.head, inSlot, text, tableDated, section, { label, ownNote })) return false;
    } else if (cause?.tailDated && cause.planned) { // 「店休日のため1/19はフリータイムなし」
      const days = possibleDays([unit], refDay);
      if (!days || leavesDay(restOf(unit).rest)) return false;
      blocks.push(Object.assign((day) => days(day), { text: unit }));
    }
    // 「毎週水曜日は定休日です」: 曜日ごとの休みは日付の並びにならないので、店ごと使わない
    if (weeklyClosed(unit) || DAY_ROW.test(unit)) return false;
    // 年つきの日付で済んだ変更（「2024年4月1日より税込表示に変更しました」）は、今の表に入っている
    if (skip(unit) && leavesDay(restOf(unit).rest) && !readsUndated(unit)) return false; // 告知の期間にした文でも、読み切れなかった日が残れば使わない
    if ((skip(unit) && !onward(unit)) || pastChange(unit, refDay) || aboutBirthday(unit) || aboutBooking(unit, text) || opensEarlier(unit)) return true;
    if (onlyDated && saysNormalPrice(unit)) return false;
    if (classesIn(unit)) return true; // その区分の列を "?" にする（unknownClassesOf）
    if (limitsClass(unit, { twoDrinks: label || (section && isPlanTable(section)) ? '' : twoDrinks, own: inSlot && ownNote }) && !(!undated && readsRegular(unit, text, section))) { // 誰がどの列を使えるか決まらない断り。日付があればその日を、無ければ店ごと使わない
      const days = possibleDays([unit], refDay);
      if (days) blocks.push(Object.assign((day) => days(day), { text: unit }));
      return Boolean(days);
    }
    if (!undated && readsRegular(unit, text, section)) return true; // 通常期のページの文の足し分（bigecho/regular.mjs）
    const from = blocks.length;
    const ok = restOf(unit).lists.length || hasDateText(unit) ? dated(unit, inSlot)
      : undated ? sentenceKind(unit) !== 'unknown' && readsUndated(unit) // 読んでよい文か（bigecho/reading.mjs）
        : (sentenceKind(unit) !== 'unknown' || !namesDay(unit) || handled(unit)) && readsNormal(unit, { text, inSlot, tableDated, handled: handled(unit), closes: (from, to) => closesBy(week, from, to) }); // 同じ決まり（bigecho/rest.mjs）
    for (const block of blocks.slice(from)) block.text = unit;
    return ok;
  };
  for (const text of [shop.notice, ...(shop.price_notes ?? [])]) {
    for (const unit of units(text)) if (!aboutCollabRoom(unit, text) && !watch(unit, false, text)) return { fail: 'sentence', text: unit };
  }
  for (const section of shop.sections ?? []) {
    const slot = /30分/.test(B.norm(`${section.heading} ${section.time} ${section.title}`));
    for (const unit of units(section.note)) {
      if (!slot && limitsInPlan(unit)) { // パック・フリータイムの表の注記に書いた、30 分の列の断り
        if (!watch(unit, true, section.note, false, section)) return { fail: 'sentence', text: unit };
        continue;
      }
      const partly = !slot && /特別|料金/.test(unit) && !PLAN_SAID.test(unit) && restOf(unit).lists.length > 0 && leavesDay(restOf(unit).rest); // 「1/19と同月20日は特別料金」: 読めた日だけを止めて済ませない
      if (!slot && !partly && !shopTalkInOther(unit) && (!ROOM_IN_OTHER.test(unit) || dateSentence(unit, refDay)?.kind === 'own')) continue;
      if (slot && readsBandTime(unit, section, week)) continue; // 帯の端は bandEdges が使う
      if (slot && undated && (restatesHours(unit, section, week) || sameAsWeekday(unit, section, shop.sections))) continue;
      if (!watch(unit, true, section.note, [section.heading, section.time, section.title, ...(section.header ?? [])].some((label) => hasDateText(label)), section, { ownNote: slot })) return { fail: 'sentence', text: unit };
      if (slot && ROOM_EXTRA.test(B.norm(unit)) && !rooms.includes(unit)) rooms.push(unit);
    }
    if (!slot) continue;
    // 見出し・時間帯・題・列見出しの日付は表の読み方が見る。ここでは、日付の無い所の料金の差と、大晦日・元旦などの名前だけ
    for (const part of labelParts(section)) {
      if (hasDateText(part) || dateLists(tidyDates(part)).lists.length || (namedDays(part) === part.normalize('NFKC') && !saysChange(part) && readsLabel(part))) continue;
      if (readsRegularLabel(part, section, undated)) continue;
      if (!watch(namedDays(part), true, part, false, null, { label: true })) return { fail: 'sentence', text: part };
    }
  }
  return { blocks, hours, hoursText, rooms };
}

// 読めた日付つきの表に、文の確認を掛ける。止めた日は、通常の表がある店では "?" の日にし（通常の表も当てない）、無い店では外す。
// 日を決められない文があれば null（日付つきの表を使わない）
function watchedTables(dated, shop, refDay, week, baseUsable) {
  const watch = watchSentences(shop, refDay, dated.spans, { wide: Boolean(dated.wide), onlyDated: !baseUsable, week });
  if (watch.fail) return null;
  const days = new Map();
  const tables = new Map(dated.tables);
  const cuts = new Map();
  const texts = [];
  for (const [day, key] of dated.days) {
    if (watch.blocks.some((test) => test(day))) {
      if (baseUsable) days.set(day, '?');
      continue;
    }
    const own = hoursOnDay(day, week);
    const time = watch.hours.get(day);
    const open = time?.open != null && own.some(([from]) => from < time.open) ? time.open : null;
    const close = time?.close != null && own.some(([, to]) => to > time.close) ? time.close : null;
    if (open === null && close === null) {
      days.set(day, key);
      continue;
    }
    // 開いている時間が短い日は、閉まっている時間の金額を "?" にした別の表にする
    const cut = `${key}|${open}~${close}`;
    tables.set(cut, dated.tables.get(key));
    cuts.set(cut, { open, close });
    days.set(day, cut);
    if (!texts.includes(watch.hoursText.get(day))) texts.push(watch.hoursText.get(day));
  }
  if (![...days.values()].some((key) => key !== '?')) return null;
  for (const key of tables.keys()) if (![...days.values()].includes(key)) tables.delete(key);
  return { ...dated, days, tables, cuts, texts: [...(dated.wide ? watch.rooms : []), ...texts] };
}

// 通常の表を使う店で、日付のある知らない文（「12/31は通常の1.2倍」「12/31は休業いたします」）の日を期間（表は "?"）に足す。
// 告知の期間（collectAnnouncements）が拾った日はそのまま。日を決められない文があれば { fail }
const WATCH_BACK = 180;
const WATCH_AHEAD = 300;
function watchedPeriods(shop, refDay, periods, items, week, cautionInfo) {
  // 告知の読み方が日付つきで拾った文（期間になっている）は見直さない
  const read = items.map((item) => B.norm(item.text));
  // 「三が日」のように日の決まる名前で、その日が全部もう期間（"?"）に入っていれば、止める日は足りている
  const covered = (unit) => {
    const span = winterSpan(unit);
    if (!span) return false;
    const year = yearOfDay(refDay + 180);
    const first = dayIn(year, 1, 1);
    return Array.from({ length: span[1] - span[0] + 1 }, (_, i) => first + span[0] + i).every((day) => periods.some((period) => period.from <= day && day <= period.to));
  };
  // 日付の無い文は、隣の文の日付を借りて期間になっただけかもしれないので、飛ばさずに見る（「5/7より改定」の段落の「三が日は料金が異なります」）
  const watch = watchSentences(shop, refDay, [], {
    undated: false,
    week,
    skip: (unit) => hasDateText(unit) && read.some((text) => text.includes(B.norm(unit))),
    handled: (unit) => covered(unit) || cautionInfo.texts.some((text) => B.norm(text).includes(B.norm(unit))) && (!namesWinter(unit) || cautionInfo.ids.includes('fuyu')),
  });
  if (watch.fail) return { fail: watch.text };
  const out = [...periods];
  let run = null;
  for (let day = refDay - WATCH_BACK; day <= refDay + WATCH_AHEAD; day += 1) {
    const hit = watch.blocks.find((test) => test(day));
    if (!hit || periods.some((period) => period.from <= day && day <= period.to)) {
      run = null;
      continue;
    }
    if (run?.label !== hit.text.slice(0, 80)) {
      run = { from: day === refDay - WATCH_BACK ? -Infinity : day, to: day, label: hit.text.slice(0, 80) };
      out.push(run);
    }
    // 始まりだけの文（「12/29より料金改定」）は終わりを決めない
    run.to = day === refDay + WATCH_AHEAD && !periods.some((period) => period.from > day) ? Infinity : day;
  }
  return { periods: out.sort((a, b) => a.from - b.from) };
}

// 帯を open〜close（分。null は変えない）に切る。外の帯は completeBands が "?" で埋める
function cutBands(table, cut) {
  if (!cut) return table;
  const at = (edge) => (edge === 'OPEN' ? -Infinity : edge === 'CLOSE' ? Infinity : clockToMinutes(edge));
  const bands = [];
  const index = new Map();
  table.bands.forEach((band, i) => {
    const from = cut.open !== null && at(band.from) < cut.open ? minutesToClock(cut.open) : band.from;
    const to = cut.close !== null && at(band.to) > cut.close ? minutesToClock(cut.close) : band.to;
    if (at(from) >= at(to)) return;
    index.set(i, bands.length);
    bands.push({ ...band, from, to });
  });
  return { ...table, bands, plans: table.plans.filter((plan) => plan.kind !== 'unit' || index.has(plan.band)).map((plan) => (plan.kind === 'unit' ? { ...plan, band: index.get(plan.band) } : plan)) };
}

// ---- 1 店の変換 ----

const REASON_OF_V2 = {
  'no-hours': 'unreadable', 'no-slot-table': 'unreadable', 'unreadable-table': 'unreadable', 'unreadable-days': 'unreadable',
  overlap: 'unreadable', gap: 'unreadable', 'solo-note': 'unreadable', 'tax-excluded': 'tax_excluded', error: 'conversion_error',
};

function unknownRow(id, reason, detail, extra = {}) {
  return { id, status: 'unknown', reason, detail: String(detail).slice(0, 200), ...extra };
}

// 読めなかったフリータイム・パックの数（v2 と同じ読み方で読めず、落としたもの。落とした店には注記を付ける）
function droppedFixed(shop) {
  const sections = shop.sections ?? [];
  const noteText = sections.map((section) => B.norm(section.note)).join(' ');
  const allStudents = !B.STUDENT_IS_MEMBER.test(noteText);
  const shopTax = sections.some((section) => /税[別抜]/.test(B.norm(`${section.heading} ${section.time} ${section.title} ${section.note}`)))
    || (shop.price_notes ?? []).some((text) => /税[別抜]/.test(B.norm(text)));
  let failed = 0;
  const columns = [];
  for (const section of sections) {
    const read = B.readFixed(section, allStudents, shopTax);
    if (read.columns) columns.push(...read.columns);
    else if (['day-hours', 'last-entry', 'table', 'solo-note', 'price-range', 'tax-excluded'].includes(read.reason)) failed += 1;
  }
  const groups = new Set(columns.map((column) => `${column.name}|${column.hours}|${column.lastEntry}|${column.drinks.drink}`));
  const built = B.buildFixed(columns, { keepAmbiguous: true, explicitDays: true }).plans.length;
  return failed + (groups.size - built);
}

// 日付つきの表のある日に、その表の時間帯が営業時間の始まり（OPEN）から終わり（CLOSE）までを覆っていないとき（昼か夜の片方だけの日。
// ISAMPLE-02・IMUTATE-04）、覆っていない時間に金額 "?" の 30 分のプランを足す（エンジンが「単位料金なし」ではなく不明と読む）。
// days はその表を使う日の番号、week は v2 の営業時間（分）。足すかどうかが日によって違う（その表を使う日の開店が、ある日は表の始まりより
// 前で、ある日は同じ）ときは null（呼ぶ側がその日を "?" にする）
const GAP_PLAN_NAME = '30分料金（日付つきの表に記載なし）';
function hoursOnDay(day, week) {
  const list = [];
  const own = week[WEEK_JA[new Date(day * DAY_MS).getUTCDay()]];
  if (own) list.push(own);
  if (isHoliday(day) && week.日祝) list.push(week.日祝);
  if (isHoliday(day + 1) && week.祝前) list.push(week.祝前);
  return list;
}
// 曜日 marks（「日」「祝」…）の営業が、どの日も閉店時刻 minute より後に続かないか（「日曜・祝日は翌3時までとなります」が営業時間の欄と合うか）
function closesBy(week, marks, minute) {
  if (!week) return false;
  const spans = (mark) => (mark === '祝' ? [week.日祝] : mark === '祝前' ? [week.祝前] : [week[mark]]);
  return marks.flatMap(spans).every((span) => span && span[1] <= minute);
}
export function completeBands(table, days, week) {
  const spans = days.flatMap((day) => hoursOnDay(day, week));
  const { bands } = table;
  if (!bands.length || !spans.length) return table;
  const minutes = (edge) => clockToMinutes(edge);
  const out = [];
  const first = bands[0];
  if (first.from !== 'OPEN') {
    const need = spans.map(([open]) => open < minutes(first.from));
    if (need.every(Boolean)) out.push({ from: 'OPEN', to: first.from, fill: true });
    else if (need.some(Boolean)) return null;
  }
  bands.forEach((band, index) => {
    out.push({ from: band.from, to: band.to, index });
    const next = bands[index + 1];
    if (next && band.to !== 'CLOSE' && next.from !== 'OPEN' && minutes(band.to) < minutes(next.from)) {
      out.push({ from: band.to, to: next.from, fill: true });
    }
  });
  const last = bands.at(-1);
  if (last.to !== 'CLOSE') {
    const need = spans.map(([, close]) => close > minutes(last.to));
    if (need.every(Boolean)) out.push({ from: last.to, to: 'CLOSE', fill: true });
    else if (need.some(Boolean)) return null;
  }
  if (!out.some((band) => band.fill)) return table;
  const newIndex = new Map(out.map((band, i) => [band.index, i]).filter(([index]) => index !== undefined));
  const plans = table.plans.map((plan) => (plan.kind === 'unit' ? { ...plan, band: newIndex.get(plan.band) } : plan));
  const width = table.customers.length;
  out.forEach((band, i) => {
    if (!band.fill) return;
    plans.push({
      kind: 'unit', name: GAP_PLAN_NAME, category: 'slot', band: i, unit: 30,
      rows: [{ label: '全日', days: labelToDays('全日'), prices: Array(width).fill('?') }],
      drink_bar: '?', order_requirements: unknownOrder(),
    });
  });
  return { ...table, bands: out.map(({ from, to }) => ({ from, to })), plans };
}

// ---- 1 名様の注記だけが読めない店 ----

// 1 名様の金額だけを言う決まった文（全角の空白・記号は B.norm でそろえた形）。ほかの人数の金額を変えないと文で決まるものだけ
const YEN_ADD = String.raw`\+\d{2,3}円`;
const ADD_DAYS = String.raw`[月火水木金土日](?:~[月火水木金土日])?(?:・(?:土|日|祝日|祝前日))*`;
const SOLO_ONLY = [
  new RegExp(`^おひとり様でのご利用の場合「ひとりカラオケ料金」として、(?:有料1ドリンクオーダー制${YEN_ADD})?ドリンクバー付き${YEN_ADD}となります。(?:学生料金はドリンクバー付きのプランからあります。)?$`),
  /^学生シニアの会員おひとり様利用は、(?:【平日】\d{2,4}円【週末】)?\d{2,4}円となります。$/,
  new RegExp(`^ひとりカラオケ:(?:${ADD_DAYS}${YEN_ADD}、${ADD_DAYS})?${YEN_ADD}になります。$`),
];
// 1 名様の文を注記から外した写し。1 つも無ければ null。外した店の 1 名様は、金額を読まずに全部 "?" にする（convertShop の soloUnread）
function withoutSoloNotes(shop) {
  let removed = 0;
  const sections = shop.sections.map((section) => {
    const parts = B.norm(section.note).replace(/〜/g, '~').split(/(?=[※□■◆◇●○〇☆★・](?!祝|土|日))/);
    const kept = parts.filter((part) => !SOLO_ONLY.some((pattern) => pattern.test(part.replace(/^[※□■◆◇●○〇☆★・]/, ''))));
    removed += parts.length - kept.length;
    return kept.length === parts.length ? section : { ...section, note: kept.join('') };
  });
  return removed ? { ...shop, sections } : null;
}

// ---- 公式に数字が無い店（bigecho/absence.mjs）に渡す部品 ----

// 「2026年12月1日(火)~2027年1月11日(月)」だけの文字を [始まり, 終わり]（日の番号）に。ほかの形は null
const rangeIn = (refDay) => (text) => {
  const items = B.periodItems(yearSlashDates(text), true);
  if (items.length !== 1 || items[0].kind !== 'range') return null;
  return resolveItem(items[0], refDay, null);
};
// 料金の表が最後に変わった日（取得が記録した content_at）。使えない値は null（datedBaseDay と違い、取った日で代えない）
function contentDayOf(shop) {
  const { content_at: content, checked_at: checked } = shop;
  return Number.isInteger(content) && Number.isInteger(checked) && content > 0 && content <= checked ? dayNumber(jstDate(content)) : null;
}
// 告知の期間が終わった後のページに残っている表が、期間の料金表のままかもしれないか（2026-12-26）。
// 「12/1～1/11 は特別料金」の告知を消していないページで、表を最初に見た日が期間の中か、始まりの直前（特別料金の表は数日前に
// 差し替わることがある）なら、その表は特別料金の表かもしれないので、通常の表とみなさない。表が変わるか、告知が消えれば戻る。
// 最初に見た日は表ごと（取得の table_since）。content_at は注記や別の表が変わっただけでも進むので、table_since の無い記録だけで使う。
// 新しい店・隔離から戻った店の表は、「遅くともこの日にはあった」ことしか分からない（table_since が負の数）。その日が期間の始まりの
// 14 日前より前なら期間の前からの表、それより後なら期間の表かもしれないとみる。期間は、表を見た日の年で読む（1 年近く後に読んでも
// 翌年の期間と取り違えない）。
// 期間の中で取っても通常の表だと明記のある店（通常期の表・特別料金は店舗に問い合わせ）は使う。「詳しくは店舗まで」だけの店は、
// 期間の数日前に特別料金の表へ差し替えた店（2026-11-29 の be-1231）があるので、明記とみない
const EARLY_TABLE_DAYS = 14;
const ORDINARY_SAID = /（(?:店ページの表は通常[期時]の料金と明記|特別料金は店舗に問い合わせと明記)）$/;
// 表を見た日 { day, sure }。sure は「その日に出た」（false は「遅くともその日にはあった」）。day の null は使えない値
// 料金の表が最後に変わった日。欄の無い古い記録は空（見ない）
const contentDays = (shop) => (shop.content_at === undefined ? [] : [{ day: contentDayOf(shop), sure: true }]);
// 日付つきの 30 分表のほかの表を最初に見た日
function tableDays(shop) {
  const { table_since: since, checked_at: checked } = shop;
  if (since === undefined) return contentDays(shop);
  const known = since && typeof since === 'object' && !Array.isArray(since);
  const seen = new Map();
  for (const section of Array.isArray(shop.sections) ? shop.sections : []) {
    if (!section || isDatedSlotSection(section)) continue;
    const value = known ? since[datedSectionKey(section)] : null;
    const day = Number.isInteger(value) && value !== 0 && Math.abs(value) <= checked ? dayNumber(jstDate(Math.abs(value))) : null;
    const sure = day !== null && value > 0;
    seen.set(`${day} ${sure}`, { day, sure });
  }
  return [...seen.values()];
}
// 「・現在の料金表は12/6～12/17になります」「表示の料金は12/6～12/17の料金となります」: ページの表そのものの期間
function ownPeriods(shop, day) {
  return [shop.notice, ...(shop.price_notes ?? [])].flatMap((text) => sentenceUnits(text ?? '')).flatMap((unit) => {
    const sentence = dateSentence(unit, day);
    if (sentence?.kind !== 'own' && !sentence?.table) return [];
    const { days, from, to } = sentence.dates ?? {};
    return days?.size ? [{ from: Math.min(...days), to: Math.max(...days), own: true }] : Number.isFinite(to) ? [{ from: from ?? -Infinity, to, own: true }] : [];
  });
}
// 表を見た日（seen）のどれかを含む（か、その直後に始まる）、もう終わった告知の期間 [{ period, day }]。読めなければ null
function endedPeriods(shop, refDay, seen) {
  try {
    return seen.filter(({ day }) => day === null || day < refDay).flatMap(({ day, sure }) => {
      const at = day ?? refDay;
      const { periods } = arrangeAnnouncements(collectAnnouncements(shop, at).items, at);
      return [...periods, ...ownPeriods(shop, at)].filter((period) => (day === null || period.from - EARLY_TABLE_DAYS <= day)
        && (day === null || !sure || day <= period.to) && (period.to < refDay || (day !== null && !Number.isFinite(period.to))))
        .map((period) => ({ period, day: day ?? period.to }));
    });
  } catch {
    return null;
  }
}
export function tableFromPeriod(id, shop, refDay, options) {
  const ended = endedPeriods(shop, refDay, tableDays(shop));
  if (!ended) return true; // 読めなければ、通常の表だと言えない
  // 期間の中（終わりの日。終わりの無い告知は、翌年の期間と読み替わった後なので、表を最初に見た日か始まりの日の遅いほう）に取ったとして読み、通常の表だと言えるか。言えない期間が 1 つでもあれば使わない
  return !ended.every(({ period, day }) => {
    if (period.own) return false;
    let inside;
    try {
      inside = convertShop(id, { ...shop, checked_at: Date.parse(`${fromDayNumber(Number.isFinite(period.to) ? period.to : Math.max(day, period.from))}T12:00:00+09:00`) / 1000 }, options);
    } catch {
      return false;
    }
    return inside.status === 'priced' ? inside.schedule.regular.base !== '?' : inside.reason === 'contact_only' && ORDINARY_SAID.test(inside.detail ?? '');
  });
}
function absenceRow(shop, announcements, refDay) {
  const closed = closedDay(shop, refDay, { dayOf: (y, m, d) => {
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return isDate(iso) ? dayNumber(iso) : null;
  } });
  if (closed !== null) return { reason: 'closed', detail: `店ページの告知: ${fromDayNumber(closed)} で閉店` };
  return absenceWithoutTables(withoutBareHeadings(shop), announcements, refDay, { joinLines: joinDateLines, isoOf, resolveRange: rangeIn(refDay) });
}

function scheduleOf(base, periods) {
  const list = periods.map((period) => ({
    from: Number.isFinite(period.from) ? fromDayNumber(period.from) : null,
    to: Number.isFinite(period.to) ? fromDayNumber(period.to) : null,
    table: '?', label: period.label, reason: 'period_unknown',
  }));
  return { base, periods: list };
}

// 1 店を v3 の行にする。年と「期間の中で取った表か」は、店ページを取った日（checked_at。日本時間）で決める。today は取った日が無いときだけ使う。
// detail に取った日を書かない（取った日だけが進んでも行を変えない。IFAIL2-01）
// datedTables: 日付つきの 30 分表を読むか（既定は DATED_TABLES。false は 770a8c6 より前の動き: 日付つきの表を使わず、その日付は期間 "?"）
export function convertShop(id, shop, { today, precedence, datedTables = DATED_TABLES, cautions = loadCautions(), updatedAt = null }) {
  // 告知を読む欄（店舗からのお知らせ notice・料金欄の見出し price_notes）は取得が必ず書く（update_chain_prices.py）。
  // 欄が無い・null・型が違う店は、告知が無いと決められないので読まない（C7-07。空の文字列・空の配列だけが「告知なし」）。
  // 表の欄（見出し・時間帯・題・注記・列・行）と確認日時も同じ: 時間帯の「12/11、12/13～」や注記の「特別料金となります」が消えた表を、
  // 通常の表と読まない（2026-12-26）。checked_at は、欄が無いときだけ代わりの日（下の fetchDate）を使う
  const text = (value) => typeof value === 'string';
  const whole = (section) => section && typeof section === 'object' && [section.heading, section.time, section.title, section.note].every(text)
    && Array.isArray(section.header) && section.header.every(text)
    && Array.isArray(section.rows) && section.rows.every((row) => Array.isArray(row) && row.every(text));
  const unread = [['notice', typeof shop?.notice === 'string'],
    ['price_notes', Array.isArray(shop?.price_notes) && shop.price_notes.every(text)],
    ['sections', shop?.sections === undefined || (Array.isArray(shop.sections) && shop.sections.every(whole))],
    ['checked_at', shop?.checked_at === undefined || (Number.isInteger(shop.checked_at) && shop.checked_at >= 0)]]
    .filter(([, ok]) => !ok).map(([key]) => key);
  if (unread.length) return unknownRow(id, 'not_collected', `fields-missing ${unread.join(',')}`);
  // 読んだ日: 店の checked_at、無ければ元データの updated_at、どちらも無ければ today（変換した日。まねきねこの readDateOf と同じ順）
  const fetchDate = Number.isInteger(shop.checked_at) && shop.checked_at > 0 ? jstDate(shop.checked_at)
    : Number.isInteger(updatedAt) && updatedAt > 0 ? jstDate(updatedAt) : today;
  const refDay = dayNumber(fetchDate);
  let announcements;
  try {
    announcements = collectAnnouncements(shop, refDay);
  } catch (error) {
    return unknownRow(id, 'conversion_error', `announcements:${error.message}`);
  }
  const { periods: announced, notices } = arrangeAnnouncements(announcements.items, refDay);
  let periods = announced;
  // 見出しで分かれたお知らせの告知は、同じ見出しの期間を付ける（表示だけ。bigecho/columns.mjs）
  const shownNotices = (list) => noticesByBlock(shop, list, { resolveRange: rangeIn(refDay), isoOf });
  const noticeField = notices.length ? { notices: shownNotices(notices) } : {};
  let base;
  let baseShop = shop; // 通常の表を読む元。soloUnread なら、1 名様の注記を外した写し
  let soloUnread = false;
  try {
    const plainRead = (from) => B.convertBigEcho(from.sections, from.hours, { notice: from.notice, priceNotes: from.price_notes, today, periodCheck: false, keepAmbiguous: true, explicitDays: true });
    const read = (from) => readWithColumns(plainRead, from);
    base = read(shop);
    const plain = base.reason === 'solo-note' ? withoutSoloNotes(shop) : null;
    const again = plain ? read(plain) : null;
    // 新しく読む店は、30 分表が 1 つでも読めなければ使わない（読めない夜の 30 分表が黙って落ち、フリータイムだけに見えるのを防ぐ。be-0853）
    if (again && !again.reason && plain.sections.every((section) => read({ ...plain, sections: [section] }).reason !== 'unreadable-table')) {
      base = { ...again, solo: [] };
      baseShop = plain;
      soloUnread = true;
    }
  } catch (error) {
    return unknownRow(id, 'conversion_error', error.message, noticeField);
  }
  // 公式の利用できる時間が時間帯と違うフリータイム・パックは使わない（「ご入室～最大5時間」を閉店までと読まない）
  let oddFixed = false;
  if (!base.reason) ({ base, dropped: oddFixed } = withoutOddWindows(base, baseShop));
  if (!base.reason) base = { ...base, regular: baseMinimums(base.regular, shop) };
  // 学割が会員でない学生にも効くか注記から決められない店は、学生の列を "?"（ISAMPLE-01。日付つきの表も同じ）。
  // 表全体が会員の料金だと書いた店は、シニアの列も "?"（G2-conv-02）
  const unknownClasses = unknownClassesOf(shop);
  if (!base.reason && unknownClasses.length) base = { ...base, regular: classesUnknown(base.regular, unknownClasses), solo: classesUnknown(base.solo ?? [], unknownClasses) };
  const week = B.parseWeekHours(shop.hours);
  const hours = week ? { hours: hoursOf(week) } : {};
  const inPeriod = periods.some((period) => period.from <= refDay && refDay <= period.to);
  // 閉店した店・料金表が無く告知だけの店（bigecho/absence.mjs。文を確かめきれない店は今までどおり）
  const absent = absenceRow(shop, announcements, refDay);
  if (absent) return unknownRow(id, absent.reason, absent.detail, { ...hours, ...noticeField });
  // 告知の日付が読めない店は、どの日が不明か言えない。日付つきの表だけは、通常の表を使わずに（表の日の外は全部 "?"）試す
  let undatable = announcements.undatable.length
    ? unknownRow(id, 'period_undatable', announcements.undatable[0], { ...hours, ...noticeField }) : null;
  // 日付の無い「GW・お盆などは料金が違う」の注記。告知の欄の日付の無い言い切りも、どの日が不明か言えない
  let cautionInfo;
  try {
    cautionInfo = collectCautions(shop, announcements, { cautions, readDate: fetchDate });
  } catch (error) {
    return unknownRow(id, 'conversion_error', `cautions:${error.message}`);
  }
  // 日付の無い言い切りがある店も、日付つきの表だけは同じように試す
  if (cautionInfo.definite.length) undatable ??= unknownRow(id, 'period_undatable', cautionInfo.definite[0], { ...hours, ...noticeField });
  const extra = { ...hours, ...noticeField };
  // 通常の表（期間の外の表）が無いとき・使えないときの行（日付つきの表も使えないとき）
  const withoutBase = () => {
    if (undatable) return undatable;
    if (base.reason) {
      const reason = REASON_OF_V2[base.reason] ?? 'unreadable';
      if (asked) return asked;
      // 期間の中で取ったページに通常の表が無い（期間の表だけ・表なし）とき。期間が終わっても表が変わっていないページも同じ
      if (base.reason === 'no-slot-table' && periods.length && (inPeriod || endedPeriods(shop, refDay, contentDays(shop))?.length)) {
        return unknownRow(id, 'period_no_table', `${base.reason}; ${periods[0].label}`, extra);
      }
      if (datedOver && ['no-slot-table', 'unreadable-table'].includes(base.reason)) return unknownRow(id, 'period_no_table', `dated-over; ${base.reason}`, extra);
      return unknownRow(id, reason, base.reason, extra);
    }
    if (seasonal) return unknownRow(id, 'period_no_table', 'seasonal table', extra);
    // 表が通常期のものだと言えて、期間の料金は店舗に問い合わせと書いてある店
    const contact = absenceWithTables(shop, announcements, refDay, { joinLines: joinDateLines, isoOf, resolveRange: rangeIn(refDay), contentDay: contentDayOf(shop) });
    if (contact) return unknownRow(id, contact.reason, contact.detail, extra);
    if (asked) return asked;
    if (leftover) return unknownRow(id, 'period_no_table', `table-from-period; ${periods.map((p) => p.label).join(' | ')}`, extra);
    // 1 名様の注記を外して読んだ店は、最初の期間だけを書く（「12/26以降」のような日付の年が取った日で変わり、label の並びが変わる店がある。be-0707）
    if (soloUnread) return unknownRow(id, 'period_no_table', `inside; ${periods[0].label}`, extra);
    // 期間の中で取った日付のない表は、通常の表とみなさない（R4(b) は採らない）。
    // どの期間の中で取ったかは書かない（取った日が別の期間に移るだけで行が変わるため）。期間の label を並べる
    return unknownRow(id, 'period_no_table', `inside; ${periods.map((p) => p.label).join(' | ')}`, extra);
  };
  const seasonal = !base.reason && !inPeriod && seasonalBase(shop, datedBaseDay(shop, refDay));
  const leftover = !base.reason && !undatable && !inPeriod && !seasonal && tableFromPeriod(id, shop, refDay, { today, precedence, datedTables, cautions, updatedAt });
  // 期間の中で取った表でも、通常の料金と公式に明記された表は、期間の外の日の通常の表に使う（期間の日は "?"。bigecho/rest.mjs）。
  // 期間の料金を店舗に聞く店（今までの contact_only）も、通常期の表と明記されていれば同じ
  const rest = { joinLines: joinDateLines, resolveRange: rangeIn(refDay) };
  const normal = !base.reason && inPeriod && !undatable && !seasonalBase(shop, datedBaseDay(shop, refDay)) && normalTables(shop, periods, refDay, rest);
  // 明記の無い表（学生限定のパックなど）は、期間の中で取った行には載せない
  const stated = normal ? normalSections(shop) : shop;
  if (stated !== shop) {
    const again = withoutOddWindows(readWithColumns((from) => B.convertBigEcho(from.sections, from.hours, { notice: from.notice, priceNotes: from.price_notes, today, periodCheck: false, keepAmbiguous: true, explicitDays: true }), stated), stated).base;
    if (again.reason) return unknownRow(id, 'unreadable', again.reason, { ...hours, ...noticeField });
    base = { ...again, regular: classesUnknown(again.regular, unknownClasses), solo: classesUnknown(again.solo ?? [], unknownClasses) };
    baseShop = stated;
    oddFixed = true;
  }
  const askedAt = undatable ? null : askedOutside(shop, refDay, rest);
  const asked = askedAt && unknownRow(id, 'contact_only', `店ページの告知: ${isoOf(askedAt.span[0])}〜${isoOf(askedAt.span[1])} の料金は店舗に問い合わせ（${askedAt.why}）`, extra);
  const baseUsable = !base.reason && !undatable && ((!inPeriod && !seasonal && !leftover) || normal);
  // 日付つきの 30 分表（期間の表）。読めない店は使わない（今までどおり期間は "?"）。
  // 年は取った日ではなく、料金の内容が最後に変わった日（content_at）で決める（datedBaseDay）
  let dated = null;
  let datedOver = false;
  try {
    dated = datedTables ? readDatedTables(shop, datedBaseDay(shop, refDay), week) : null;
  } catch {
    dated = null;
  }
  if (dated?.reason) dated = null;
  // 通常の表が無い店で、上の読み方（表が 1 つでも読めなければ店ごと使わない）で読めないときだけ、広い読み方を試す
  if (!dated && datedTables && !baseUsable) {
    try {
      dated = readDatedTablesWide(shop, datedBaseDay(shop, refDay), week, periods);
    } catch {
      dated = null;
    }
    if (dated?.reason) dated = null;
  }
  try {
    dated = dated && watchedTables(dated, shop, datedBaseDay(shop, refDay), week, baseUsable);
  } catch {
    dated = null;
  }
  // 通常の表が無い店は、読んだ日の前日より後に日付つきの表の日が無ければ使えない（SPEC 5.8 のコート・ダジュールと同じ）
  // 日付つきの表が読めていて、日が全部過ぎただけなら、壊れ（unreadable）ではなく期間の表が終わったこと（period_no_table）にする
  if (dated && !baseUsable && ![...dated.days.keys()].some((day) => day >= refDay - 1)) {
    datedOver = dated.days.size > 0;
    dated = null;
  }
  if (!baseUsable && !dated) return withoutBase();
  // 見出しの曜日つきの端（「17:00～CLOSE(金・土・祝前は翌8：00）」）が営業時間の欄と食い違う時間は "?"（bigecho/edges.mjs）
  const edges = bandEdges(shop, sentenceUnits, stopsOwnDays);
  if (!edges) return unknownRow(id, 'unreadable', 'band-edge', extra);
  if (dated) dated = splitEdges(dated, edges, week, { hoursOnDay, isHoliday });
  const baseCut = weeklyCut(edges, week, baseUsable ? base.regular : []);
  // 通常の表が無い店の期間は、表の日のほかが "?" だと書くためだけに使う。パックの注記の書き誤り（「12/11～11/3」）で延ばさない（be-1177）
  const cut = baseUsable ? null : withoutLongPlanSpans(shop);
  if (cut) {
    const again = arrangeAnnouncements(collectAnnouncements(cut, refDay).items, refDay);
    periods = again.periods;
    extra.notices = shownNotices(again.notices);
  }
  // 表を出せる店で、幅を決められない時期の語（シルバーウィーク・イベントなど）で料金差を言うなら、店ごと不明（ほかの理由で不明の店の理由は変えない）
  if (cautionInfo.undatable.length) return unknownRow(id, 'period_undatable', cautionInfo.undatable[0], extra);
  if (baseUsable) {
    let watched;
    try {
      watched = watchedPeriods(shop, refDay, periods, announcements.items, week, cautionInfo);
    } catch (error) {
      return unknownRow(id, 'conversion_error', `sentences:${error.message}`, extra);
    }
    if (watched.fail) return unknownRow(id, 'period_undatable', watched.fail, extra);
    periods = watched.periods;
  }
  const build = (useDated) => {
    const list = [];
    let baseRegular = null;
    let baseSolo = null;
    if (baseUsable) {
      baseRegular = list.push(cutEdges(tableFromV2(base.regular), baseCut)) - 1;
      const soloMerged = base.solo?.length ? soloTableFromV2(base.regular, base.solo) : null;
      if (soloMerged) baseSolo = list.push(cutEdges(tableFromV2(soloMerged), baseCut)) - 1;
    }
    const keyIndex = new Map();
    if (useDated) {
      const daysOfKey = new Map();
      for (const [day, key] of dated.days) daysOfKey.set(key, [...(daysOfKey.get(key) ?? []), day]);
      for (const [key, entry] of dated.tables) {
        // 片方の時間帯だけの日は、無い時間帯を "?" にする。日によって決められない表は、その日を "?"（keyIndex に null）
        const regularTable = completeBands(cutBands(tableFromV2(entry.regular), dated.cuts.get(key)), daysOfKey.get(key) ?? [], week);
        const soloMerged = entry.solo.length && !soloUnread ? soloTableFromV2(entry.regular, entry.solo) : null;
        const soloTable = soloMerged ? completeBands(cutBands(tableFromV2(soloMerged), dated.cuts.get(key)), daysOfKey.get(key) ?? [], week) : null;
        if (!regularTable || (soloMerged && !soloTable)) {
          keyIndex.set(key, null);
          continue;
        }
        const cut = dated.edges?.get(key);
        const regular = list.push(cutEdges(regularTable, cut)) - 1;
        keyIndex.set(key, { regular, solo: soloTable ? list.push(cutEdges(soloTable, cut)) - 1 : null });
      }
    }
    const unique = dedupeTables(list);
    const at = (position) => (position === null ? null : unique.index[position]);
    if (!useDated) {
      return {
        tables: unique.tables,
        schedule: {
          regular: scheduleOf(at(baseRegular), periods),
          ...(baseSolo !== null ? { solo: scheduleOf(at(baseSolo), periods) } : soloUnread ? { solo: scheduleOf('?', periods) } : {}),
        },
      };
    }
    const regularDays = new Map();
    const soloDays = new Map();
    for (const [day, key] of dated.days) {
      const entry = keyIndex.get(key);
      regularDays.set(day, entry ? at(entry.regular) : '?');
      soloDays.set(day, entry?.solo == null ? '?' : at(entry.solo));
    }
    const hasSolo = soloUnread || baseSolo !== null || Boolean(dated.soloUnknown) || [...keyIndex.values()].some((entry) => entry && entry.solo !== null);
    const regular = { base: baseRegular === null ? '?' : at(baseRegular), periods: periodsWithDays(periods, regularDays) };
    const solo = hasSolo ? { base: baseSolo === null ? '?' : at(baseSolo), periods: periodsWithDays(periods, soloDays) } : null;
    return { tables: unique.tables, schedule: { regular, ...(solo ? { solo } : {}) } };
  };
  const attempt = (useDated) => {
    let built;
    try {
      built = build(useDated);
    } catch (error) {
      if (error instanceof Unreadable) return unknownRow(id, error.reason, error.detail, extra);
      return unknownRow(id, 'conversion_error', error.message, extra);
    }
    // 注意する文のある店だけ、注意する幅（読んだ日の年で決める）を不明の期間にして、文を notes に残す
    if (cautionInfo.ids.length) {
      const withCautions = (part) => ({ ...part, periods: addCautionPeriods(part.periods, part.base, cautionInfo.ids, cautions, fetchDate) });
      built.schedule = Object.fromEntries(Object.entries(built.schedule).map(([key, part]) => [key, key === 'seasons' ? part : withCautions(part)]));
    }
    const row = { id, status: 'priced', tables: built.tables, schedule: built.schedule, ...extra };
    const notes = [
      ...((useDated && dated.other) || (baseUsable && (oddFixed || droppedFixed(baseShop) || omitsFixed(shop, B.readFixed, joinDateLines))) ? [UNREAD_PLAN_NOTE] : []),
      ...cautionInfo.texts,
      ...(useDated ? dated.texts : []),
    ].slice(0, 32);
    notes.push(...plainNotes(shop, 32 - notes.length).filter((text) => !notes.includes(text)));
    if (notes.length) row.notes = notes;
    const errors = validateRow(row, { name: 'bigecho', idType: 'str', precedence });
    // 行の検査に落ちた店は conversion_error（SPEC 5.9。公式の表が読めない unreadable とは分ける）
    if (errors.length) return unknownRow(id, 'conversion_error', `v3:${errors[0]}`, extra);
    return row;
  };
  if (dated) {
    const row = attempt(true);
    if (row.status === 'priced') return row;
    // 日付つきの表で行を作れなければ、日付つきの表を使わない（今までどおり）
    if (!baseUsable) return withoutBase();
  }
  return attempt(false);
}

// ---- 全店 ----

// precedence: 書き出しの検査に使う日の優先（commonPrecedence の値。省略は lib の既定）
export function convertAll(source, { today, precedence, datedTables = DATED_TABLES, cautions = loadCautions() }) {
  const rows = [];
  for (const [id, shop] of Object.entries(source.shops)) {
    try {
      rows.push(convertShop(id, shop, { today, precedence, datedTables, cautions, updatedAt: source.updated_at ?? null }));
    } catch (error) {
      rows.push(unknownRow(id, 'conversion_error', error.message));
    }
  }
  return rows;
}

// ---- 入力の日に金額を出せるか（SPEC 9.4 の期間の選び方。数えるための関数。エンジンではない） ----

// 通常（regular）か 1 名様（solo）の schedule で、日付 date に使う表。{table: 番号 | null, reason}
export function tableFor(part, date, { seasons = [] } = {}) {
  for (const period of part.periods) {
    if ((period.from === null || period.from <= date) && (period.to === null || date <= period.to)) {
      if (period.table === '?') return { table: null, reason: period.reason ?? 'period_unknown' };
      if (Array.isArray(period.table)) return { table: null, reason: 'period_choice' };
      return { table: period.table, reason: null };
    }
  }
  const md = date.slice(5);
  for (const season of seasons) {
    const inSeason = season.from <= season.to ? md >= season.from && md <= season.to : md >= season.from || md <= season.to;
    if (inSeason && !(part.seasons ?? []).includes(season.id)) return { table: null, reason: 'season_unconfirmed' };
  }
  if (part.base === '?') return { table: null, reason: 'base_unknown' };
  return { table: part.base, reason: null };
}

export const SEASONS = Object.freeze([{ id: 'nenmatsu', from: '12-29', to: '01-03' }]);

// 行が日付 date に金額を出せるか。1 人のとき people1 = true（solo があればそれ、無ければ regular）
export function quotable(row, date, { people1 = false } = {}) {
  if (row.status !== 'priced') return { ok: false, reason: row.reason };
  const part = people1 && row.schedule.solo ? row.schedule.solo : row.schedule.regular;
  const { table, reason } = tableFor(part, date, { seasons: SEASONS });
  return { ok: table !== null, reason };
}

export { Unreadable, pickRows, dateAttrs, addDays, isDate, weekdayOf, periodsFromDays };

// ---- コマンド ----

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const today = args.today ?? (/^\d{4}-\d{2}-\d{2}$/.test(process.env.CONVERT_TODAY ?? '') ? process.env.CONVERT_TODAY : jstDate(Math.floor(Date.now() / 1000)));
  const sourcePath = args.source ?? join(ROOT, 'source', 'chain_prices.json');
  const out = args.out ?? join(ROOT, 'build', 'v3', 'bigecho.jsonl');
  if (!existsSync(sourcePath)) throw new Error(`元データがありません: ${sourcePath}`);
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
  const policies = args.policies ? loadPolicies(args.policies) : loadPolicies();
  const precedence = commonPrecedence('bigecho', { today, policies });
  const rows = convertAll(source, { today, precedence, cautions: policies.cautions });
  const reasons = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `${row.reason}`;
    reasons[key] = (reasons[key] ?? 0) + 1;
  }
  const { count, bytes } = writeLines(out, 'bigecho', rows, { precedence });
  console.log(`bigecho v3: ${count} 店 ${bytes} バイト（today=${today}）`, JSON.stringify(reasons));
  console.log(`  書き出しの検査の day_precedence=${precedence ? JSON.stringify(precedence) : 'unknown（lib の既定）'}`);
}
