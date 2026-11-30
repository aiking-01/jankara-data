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
import { buildCommonRows, loadPolicies } from './common.mjs';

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
export function expandDayLists(text) {
  const src = String(text ?? '');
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
        if (B.isDatedChange(sentence)) for (const item of own) push(item, sentence, tenseOf(sentence));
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
  if (base.reason) {
    const reason = REASON_OF_V2[base.reason] ?? 'unreadable';
    // 期間の中で取ったページに通常の表が無い（期間の表だけ・表なし）とき
    if (base.reason === 'no-slot-table' && periods.length && inPeriod) {
      return unknownRow(id, 'period_no_table', `${base.reason}; ${periods[0].label}`, { ...hours, ...noticeField });
    }
    return unknownRow(id, reason, base.reason, { ...hours, ...noticeField });
  }
  // 期間の中で取った日付のない表は、通常の表とみなさない（R4(b) は採らない）
  if (inPeriod) {
    // どの期間の中で取ったかは書かない（取った日が別の期間に移るだけで行が変わるため）。期間の label を並べる
    return unknownRow(id, 'period_no_table', `inside; ${periods.map((p) => p.label).join(' | ')}`,
      { ...hours, ...noticeField });
  }
  let tables;
  let regularIndex;
  let soloIndex = null;
  try {
    const list = [tableFromV2(base.regular)];
    const soloMerged = base.solo?.length ? soloTableFromV2(base.regular, base.solo) : null;
    if (soloMerged) list.push(tableFromV2(soloMerged));
    const unique = dedupeTables(list);
    tables = unique.tables;
    [regularIndex] = unique.index;
    if (soloMerged) soloIndex = unique.index[1];
  } catch (error) {
    if (error instanceof Unreadable) return unknownRow(id, error.reason, error.detail, { ...hours, ...noticeField });
    return unknownRow(id, 'conversion_error', error.message, { ...hours, ...noticeField });
  }
  const row = {
    id, status: 'priced', tables,
    schedule: { regular: scheduleOf(regularIndex, periods), ...(soloIndex === null ? {} : { solo: scheduleOf(soloIndex, periods) }) },
    ...hours, ...noticeField,
  };
  if (droppedFixed(shop)) row.notes = [UNREAD_PLAN_NOTE];
  const errors = validateRow(row, { name: 'bigecho', idType: 'str', precedence });
  // 行の検査に落ちた店は conversion_error（SPEC 5.9。公式の表が読めない unreadable とは分ける）
  if (errors.length) return unknownRow(id, 'conversion_error', `v3:${errors[0]}`, { ...hours, ...noticeField });
  return row;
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
