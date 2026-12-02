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
//   - 日付の付いた表（見出し・時間帯・題・列見出しに日付がある表）は、通常の表に使わない。その日付は期間（表は "?"）にする。
//     日付つきの表そのものを、その日の期間の表にする読み方は作っていない（表ごとに日付の区切りが違い、読み違えると誤った金額が出る。
//     公式に載る日付つきの表の読み方を店ごとに確かめてから足す。docs の「確かめていないこと」に書いた）。
//
// 使い方: node scripts/v3/bigecho.mjs [--today YYYY-MM-DD] [--source <chain_prices.json>] [--out <本体.jsonl>] [--policies <policies.json>]
//   書き出しの検査の日の優先は、policies の chain/bigecho の day_precedence（common と同じ。unknown は lib の既定）。
//   today は日本時間の今日（省略時は CONVERT_TODAY、無ければ現在）。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as B from '../web/bigecho.js';
import {
  CUSTOMERS, addDays, categoryOf, dateAttrs, dayNumber, dedupeTables, fromDayNumber, isDate, jstDate, labelToDays, minutesToClock,
  parseLastEntry, parseWindow, periodsFromDays, pickRows, presentCustomers, pricesArray, unknownOrder, validateRow, weekdayOf, writeLines,
} from './lib.mjs';
import { buildCommonRows, loadPolicies, nationalHolidays } from './common.mjs';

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
const LIST_HEAD = new RegExp(String.raw`(?<![\d/.:])(\d{1,2})[/月](\d{1,2})日?(?:\([^)]{1,6}\))?(?:[~〜～\-](?:(\d{1,2})[/月])?(\d{1,2})日?(?:\([^)]{1,6}\))?)?`, 'g');
const LIST_TAIL = new RegExp(String.raw`^([,、・]\s*${DAY_ITEM}(?:[~〜～\-]${DAY_ITEM})?(?![\d/:時分円名歳人月倍%]|\.\d))+`);
const ONE_TAIL = new RegExp(String.raw`[,、・]\s*${DAY_ITEM}(?:[~〜～\-]${DAY_ITEM})?`, 'g');
// 「2026年12/1~2027年1/3」の年つきの M/D を「2026年12月1日」にする。v2 の日付の読み方は「年」と「/」の混ざった形の年を
// 読まず、残った「2027年」が範囲の「~」と日付の間に入って範囲にならない（12/1 と 1/3 の 2 つの日だけになり、間の日に
// 通常の金額が出る。be-1014 など）。v2 の関数は変えず、v3 が渡す文だけを直す
const YEAR_SLASH = /(20\d{2})年(\d{1,2})\/(\d{1,2})(?![\d/])/g;
export const yearSlashDates = (text) => String(text ?? '').replace(YEAR_SLASH, '$1年$2月$3日');

export function expandDayLists(text) {
  const src = yearSlashDates(text);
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
  const seen = new Set();
  const push = (item, sentence, tense) => {
    const iv = resolveItem(item, refDay, tense);
    if (!iv) {
      undatable.push(sentence);
      return;
    }
    const key = `${iv[0]}|${iv[1]}|${sentence}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ from: iv[0], to: iv[1], text: sentence, tense, kind: item.kind });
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
        if (B.isDatedChange(sentence) || B.isSeasonPrice(sentence)) for (const item of own) push(item, sentence, tenseOf(sentence));
        continue;
      }
      if (!B.isPriceChange(sentence)) continue;
      // 日付が同じ文にない告知は、同じ段落のほかの文の日付で読む（v2 と同じ）
      around ??= sentences.flatMap((other) => B.periodItems(other, B.isPriceChange(other)).map((item) => ({ item, other })));
      let strong = 0;
      for (const { item, other } of around) {
        // 料金の告知でない文の 1 日だけの日付（near）も、すべて期間にする。v2 は今日から 21 日先までに効くものだけ見るが、
        // v3 は取った日で選ぶと取り直すたびに期間が増減する（IFAIL2-01）。多めに "?" にするのは安全側
        if (!item.near) strong += 1;
        push(item, sentence, tenseOf(other));
      }
      if (index < posted && B.isSeasonPrice(sentence) && !strong) undatable.push(sentence);
    }
  }
  for (const section of sections) {
    // v2 の tablePeriods と同じ条件（料金表の語があり、人数・学生などの条件の表でない）で、日だけの続きも読む
    const label = B.norm(`${section.heading} ${section.time} ${section.title}`);
    if (!B.TABLE_WORD.test(label) || B.CONDITIONAL.test(label)) continue;
    for (const text of B.labelsOf(section)) {
      for (const item of B.periodItems(expandDayLists(text), true)) push(item, B.labelsOf(section).join(' ').trim(), null);
    }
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
  return { items, undatable: [...new Set(undatable)] };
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
  return rows;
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
    const text = out.drink_for
      ? `${ONE_DRINK_TEXT}。${Object.keys(out.drink_for).join('・')}は${[...new Set(Object.values(out.drink_for))].join('・')}`
      : ONE_DRINK_TEXT;
    out.order_requirements = [{ code: 'one_drink', text }];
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
const WEEKDAY_PAREN = String.raw`(?:\([月火水木金土日祝・]{1,5}\))?`;
const MONTH_DAY = String.raw`(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日|(?:(20\d{2})/)?(\d{1,2})/(\d{1,2})`;
// 日付の後に続いてよい文字（数・時刻・人数などの続きは日付と読まない）
const D_NEXT = String.raw`(?=$|[\s・,、~〜\-ー)\]】」(【]|迄|まで|から)`;
const D_START = new RegExp(String.raw`(?<![\d/.:])(?:${MONTH_DAY})${WEEKDAY_PAREN}${D_NEXT}`, 'y');
const D_ONLY = new RegExp(String.raw`(?<![\d/.:])(\d{1,2})日?${WEEKDAY_PAREN}${D_NEXT}`, 'y');
const D_RANGE = /\s?(?:[~〜\-ー]|から)\s?/y;
const D_LIST = /(?:\s?[・,、]\s?|\s)/y;
const D_UNTIL = /\s?(?:迄|まで)/y;
const stick = (re, text, index) => {
  re.lastIndex = index;
  const match = re.exec(text);
  return match ? { match, end: re.lastIndex } : null;
};
const monthDayOf = (m) => (m[2] ? { y: m[1] && Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : { y: m[4] && Number(m[4]), m: Number(m[5]), d: Number(m[6]) });

// text の index から日付の並びを 1 つ読む。{ items: [{a, b}], end, until } か null（月の付いた日付で始まらない）
function dateListAt(text, index) {
  const items = [];
  let pos = index;
  let month = null;
  let lastDay = null;
  const dayOnly = (day) => {
    if (lastDay !== null && day < lastDay) month = (month % 12) + 1; // 「12/28~31・1~3」のように日が戻れば翌月
    lastDay = day;
    return { m: month, d: day };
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
      a = dayOnly(Number(only.match[1]));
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
          b = dayOnly(Number(only.match[1]));
          pos = only.end;
        }
      }
      if (b) {
        month = b.m;
        lastDay = b.d;
      }
    }
    items.push({ a, b });
    const sep = stick(D_LIST, text, pos);
    if (!sep || !(stick(D_START, text, sep.end) ?? stick(D_ONLY, text, sep.end))) break;
    pos = sep.end;
  }
  const until = stick(D_UNTIL, text, pos);
  return { items, end: until ? until.end : pos, until: Boolean(until) };
}

// 文の中の日付の並びをすべて読む。{ lists: [[{a, b}]], rest（並びを \u0000 に置いた文）, until（1 日だけの日付に「迄」が続く並びがある） }
export function dateLists(text) {
  const s = flatText(text);
  const lists = [];
  let rest = '';
  let until = false;
  for (let i = 0; i < s.length;) {
    const list = /\d/.test(s[i]) && (i === 0 || !/[\d/.:]/.test(s[i - 1])) ? dateListAt(s, i) : null;
    if (list?.items.length) {
      lists.push(list.items);
      if (list.until && !list.items.at(-1).b) until = true;
      rest += '\u0000';
      i = list.end;
      continue;
    }
    rest += s[i];
    i += 1;
  }
  // 日付の並びのすぐ前後に範囲の記号が残る（「11/30-~12/3」）のは、範囲を読み切れていない
  const broken = /\u0000\s?[~〜\-ー]|[~〜\-ー]\s?\u0000/.test(rest);
  return { lists, rest, until, broken };
}

// 年の無い月日は、読んだ日に一番近い回の年にする
function nearestYear(m, d, refDay) {
  const refYear = new Date(refDay * DAY_MS).getUTCFullYear();
  const options = [refYear - 1, refYear, refYear + 1].filter((y) => d <= monthLast(y, m));
  if (!options.length) return null;
  return options.sort((x, y) => Math.abs(dayIn(x, m, d) - refDay) - Math.abs(dayIn(y, m, d) - refDay))[0];
}

// 日付の並びを日の番号の集合にする。読めない日付（2/30）・長すぎる範囲・読んだ日から遠すぎる日は null
export function datesOfLists(lists, refDay) {
  const days = new Set();
  for (const items of lists) {
    for (const { a, b } of items) {
      if (a.m < 1 || a.m > 12) return null;
      const ya = a.y ?? nearestYear(a.m, a.d, refDay);
      if (ya === null || a.d < 1 || a.d > monthLast(ya, a.m)) return null;
      const from = dayIn(ya, a.m, a.d);
      let to = from;
      if (b) {
        if (b.m < 1 || b.m > 12) return null;
        let yb = b.y ?? ya;
        if (!b.y && (b.m < a.m || (b.m === a.m && b.d < a.d))) yb = ya + 1;
        if (b.d < 1 || b.d > monthLast(yb, b.m)) return null;
        to = dayIn(yb, b.m, b.d);
      }
      if (to < from || to - from > 120) return null;
      for (let day = from; day <= to; day += 1) days.add(day);
    }
  }
  for (const day of days) if (day < refDay - 180 || day > refDay + 300) return null;
  return days;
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
  const { lists, rest, until, broken } = dateLists(text);
  const clean = rest.replace(/※\u0000/g, '\u0000').replace(/\u0000/g, ' ');
  const t = hourDigitsV3(B.norm(clean));
  const range = TIME_RANGE.exec(t);
  const left = (range ? t.replace(range[0], '') : t).replace(HOURS_NOTE, '').replace(/料金[1-9➀-➉]/g, '料金');
  return { lists, until, broken, clean, hasRange: Boolean(range), ok: TIME_LEFT_OK.test(left) };
}

// 列見出し 1 つ。{ lists, until, band（時間帯の列）, clean, days（曜日の Set か null = 全日）, fail }
function columnLabel(text) {
  const { lists, rest, until, broken } = dateLists(text);
  if (broken) return { lists, broken };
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
  if (!time.ok) return { fail: `time:${B.norm(section.time).slice(0, 40)}` };
  const columns = header.slice(1).map(columnLabel);
  const bad = columns.find((column) => column.fail || column.until || column.broken);
  if (bad) return { fail: bad.fail ?? (bad.until ? 'until' : 'broken-range') };
  let sectionDates = null;
  const sectionLists = heading ? heading.lists : time.lists;
  if (sectionLists.length) {
    sectionDates = datesOfLists(sectionLists, ctx.refDay);
    if (!sectionDates) return { fail: 'date' };
  }
  const columnDates = columns.map((column) => (column.lists.length ? datesOfLists(column.lists, ctx.refDay) : null));
  if (columns.some((column, i) => column.lists.length && !columnDates[i])) return { fail: 'date' };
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
    read.forEach((column, i) => out.push({ ...column, dates: dateSets[i] }));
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

// 店の日付つきの 30 分表を読む。日付つきの表が無い店は null。読めなければ { reason }。
// 読めれば { days: Map<日の番号, 表の鍵>, tables: Map<表の鍵, { regular, solo }>（v2 の表の形）, other（使わなかった表がある） }
export function readDatedTables(shop, refDay, week) {
  const sections = shop.sections ?? [];
  const noteText = sections.map((section) => B.norm(section.note)).join(' ');
  const ctx = {
    refDay,
    allStudents: !B.STUDENT_IS_MEMBER.test(noteText),
    shopTax: sections.some((section) => /税[別抜]/.test(B.norm(`${section.heading} ${section.time} ${section.title} ${section.note}`)))
      || (shop.price_notes ?? []).some((text) => /税[別抜]/.test(B.norm(text))),
  };
  const read = sections.map((section) => readDatedSection(section, ctx));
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
      const built = B.buildPlans(here, { keepAmbiguous: true, explicitDays: true });
      if (!built) return { reason: `days:${fromDayNumber(day)}` };
      const problem = B.checkCoverage(built.plans, week, { barApart: true });
      if (problem) return { reason: `${problem}:${fromDayNumber(day)}` };
      const v2table = (plans) => [{ band: '30分', customers: B.CUSTOMERS, plans, note: '' }];
      tables.set(key, { regular: v2table(built.plans), solo: built.solos.length ? v2table(built.solos) : [] });
    }
    days.set(day, key);
  }
  // 日付つきの 30 分表とも、日付の無い 30 分表とも読まなかった表（フリータイム・パック・条件付きのプラン）がある
  const other = sections.some((section, i) => !read[i] && !B.isSlotSection(section));
  return { days, tables, other };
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
export function convertShop(id, shop, { today, precedence }) {
  const fetchDate = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : today;
  const refDay = dayNumber(fetchDate);
  let announcements;
  try {
    announcements = collectAnnouncements(shop, refDay);
  } catch (error) {
    return unknownRow(id, 'conversion_error', `announcements:${error.message}`);
  }
  const { periods, notices } = arrangeAnnouncements(announcements.items, refDay);
  const noticeField = notices.length ? { notices } : {};
  let base;
  try {
    base = B.convertBigEcho(shop.sections, shop.hours, { notice: shop.notice, priceNotes: shop.price_notes, today, periodCheck: false, keepAmbiguous: true, explicitDays: true });
  } catch (error) {
    return unknownRow(id, 'conversion_error', error.message, noticeField);
  }
  const week = B.parseWeekHours(shop.hours);
  const hours = week ? { hours: hoursOf(week) } : {};
  const inPeriod = periods.some((period) => period.from <= refDay && refDay <= period.to);
  // 告知の日付が読めない店は、どの日が不明か言えない
  if (announcements.undatable.length) {
    return unknownRow(id, 'period_undatable', announcements.undatable[0], { ...hours, ...noticeField });
  }
  const extra = { ...hours, ...noticeField };
  // 通常の表（期間の外の表）が無いとき・使えないときの行（日付つきの表も使えないとき）
  const withoutBase = () => {
    if (base.reason) {
      const reason = REASON_OF_V2[base.reason] ?? 'unreadable';
      // 期間の中で取ったページに通常の表が無い（期間の表だけ・表なし）とき
      if (base.reason === 'no-slot-table' && periods.length && inPeriod) {
        return unknownRow(id, 'period_no_table', `${base.reason}; ${periods[0].label}`, extra);
      }
      return unknownRow(id, reason, base.reason, extra);
    }
    // 期間の中で取った日付のない表は、通常の表とみなさない（R4(b) は採らない）。
    // どの期間の中で取ったかは書かない（取った日が別の期間に移るだけで行が変わるため）。期間の label を並べる
    return unknownRow(id, 'period_no_table', `inside; ${periods.map((p) => p.label).join(' | ')}`, extra);
  };
  const baseUsable = !base.reason && !inPeriod;
  // 日付つきの 30 分表（期間の表）。読めない店は使わない（今までどおり期間は "?"）
  let dated = null;
  try {
    dated = readDatedTables(shop, refDay, week);
  } catch {
    dated = null;
  }
  if (dated?.reason) dated = null;
  // 通常の表が無い店は、読んだ日の前日より後に日付つきの表の日が無ければ使えない（SPEC 5.8 のコート・ダジュールと同じ）
  if (dated && !baseUsable && ![...dated.days.keys()].some((day) => day >= refDay - 1)) dated = null;
  if (!baseUsable && !dated) return withoutBase();
  const build = (useDated) => {
    const list = [];
    let baseRegular = null;
    let baseSolo = null;
    if (baseUsable) {
      baseRegular = list.push(tableFromV2(base.regular)) - 1;
      const soloMerged = base.solo?.length ? soloTableFromV2(base.regular, base.solo) : null;
      if (soloMerged) baseSolo = list.push(tableFromV2(soloMerged)) - 1;
    }
    const keyIndex = new Map();
    if (useDated) {
      for (const [key, entry] of dated.tables) {
        const regular = list.push(tableFromV2(entry.regular)) - 1;
        const soloMerged = entry.solo.length ? soloTableFromV2(entry.regular, entry.solo) : null;
        keyIndex.set(key, { regular, solo: soloMerged ? list.push(tableFromV2(soloMerged)) - 1 : null });
      }
    }
    const unique = dedupeTables(list);
    const at = (position) => (position === null ? null : unique.index[position]);
    if (!useDated) {
      return {
        tables: unique.tables,
        schedule: {
          regular: scheduleOf(at(baseRegular), periods),
          ...(baseSolo === null ? {} : { solo: scheduleOf(at(baseSolo), periods) }),
        },
      };
    }
    const regularDays = new Map();
    const soloDays = new Map();
    for (const [day, key] of dated.days) {
      const { regular, solo } = keyIndex.get(key);
      regularDays.set(day, at(regular));
      soloDays.set(day, solo === null ? '?' : at(solo));
    }
    const hasSolo = baseSolo !== null || [...keyIndex.values()].some((entry) => entry.solo !== null);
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
    const row = { id, status: 'priced', tables: built.tables, schedule: built.schedule, ...extra };
    if ((useDated && dated.other) || (baseUsable && droppedFixed(shop))) row.notes = [UNREAD_PLAN_NOTE];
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
export function convertAll(source, { today, precedence }) {
  const rows = [];
  for (const [id, shop] of Object.entries(source.shops)) {
    try {
      rows.push(convertShop(id, shop, { today, precedence }));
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
  const rows = convertAll(source, { today, precedence });
  const reasons = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `${row.reason}`;
    reasons[key] = (reasons[key] ?? 0) + 1;
  }
  const { count, bytes } = writeLines(out, 'bigecho', rows, { precedence });
  console.log(`bigecho v3: ${count} 店 ${bytes} バイト（today=${today}）`, JSON.stringify(reasons));
  console.log(`  書き出しの検査の day_precedence=${precedence ? JSON.stringify(precedence) : 'unknown（lib の既定）'}`);
}
