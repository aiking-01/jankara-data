// コート・ダジュールの v3 変換。source/cotedazur_prices.json（公式の料金 JSON）→ build/v3/cotedazur.jsonl
//
// 公式の JSON は、店ごとに「日付ごとの料金カレンダー」（10〜23 項目。label_name が「12月5日～6日」
// 「12月11日、14日～17日」「1月12日以降」「本日～11月23日」など）になっている。v2（scripts/web/cotedazur.js）は
// 通常料金 1 項目の店しか読めない。この変換は label_name を日付の集合にして、日付で効く表（schedule.periods）にする。
//
// 決まり（SPEC.md 5 章・06 §2）:
// - 料金を推測しない。読めないものは "?"、読めない店は unknown。
// - 本日～X は、変換する日（引数 today）から（R8）。X が今日より前なら、昨日の営業日の続き（前日の夜）に使う 1 日だけ残す。
// - カレンダーの最後の日より後は、終わりのない項目（「1月12日以降」）があればその表、無ければ "?"（calendar_end。R7）。
// - day_of_week_select（曜日で分けるか）:
//   true  … 昼・夜それぞれ、平日側・週末側の金額を公式の曜日の区分どおりに使う。
//   それ以外（'' か false。日付つきの項目はすべてこちら）… 公式の JSON では週末側が空で、平日側（noon_weekday・night_weekday）に
//          その日付の金額が 1 つだけ入っている（日付が土日でも変わらない。例: 12月4日（金）と12月7日～10日（月～木）が同じ金額、
//          12月5日～6日（土日）だけ違う）。そこで「曜日で分けず、平日側の金額をその日付の全日に使う」と読む。
//          週末側にも金額があって平日側と違う項目（cd-10231 の 1 名様の昼）は、どちらの側か決まらないので、
//          平日側の金額の表と週末側の金額の表の 2 つを作り、期間の table を配列（幅）にする。
//          この読み方は公式の pricelist.js で確かめていない（SPEC.md 12 章の 4）。
// - 曜日の区分（昼: 土日祝／月火水木金祝前、夜: 金土日祝祝前／月火水木）は、同じ日に両方当たる日（土日が祝前日など）を
//   避けるため、土日祝・金土日祝祝前を明記し、もう片方は rest（ほかのすべての日）にする。公式の表記と同じ結果になる
//   （土日が祝前日のとき、昼は土日祝＝週末側が先。v2 のコメントと同じ判断）。
// - 持たないもの: 飲み放題付きフリータイム（ftfd_*。窓と内容が公式の表に書かれていない）、学生・中高生・大学生限定の
//   フリータイム（student_only_*。金額の意味が決まらない）、朝カラのうち 3 時間＋ドリンクの形でないもの。
//   持たない数は report.skipped に出す。
//
// 使い方: node scripts/v3/cotedazur.mjs [--today YYYY-MM-DD] [--source source/cotedazur_prices.json]
//                                       [--chains chains.json] [--out build/v3/cotedazur.jsonl]

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addDays, canonicalJson, categoryOf, dayNumber, dedupeTables, fromDayNumber, isDate, jstDate, minutesToClock,
  parseLastEntry, parseWindow, periodsFromDays, writeLines,
} from './lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CUSTOMERS = ['学生会員', '会員', '一般']; // student_30 → 学生会員、normal_30 → 会員、ordinary_30 → 一般
const SLOT_FIELDS = ['student_30', 'normal_30', 'ordinary_30'];
const freeFields = (i) => [`freetime${i}_student`, `freetime${i}_normal`, `freetime${i}_ordinary`];
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAYPARTS = [{ key: 'noon', name: '昼' }, { key: 'night', name: '夜' }];
const SOURCE_FILE = 'source/cotedazur_prices.json';
const TAX_EXCLUDED = /税抜|税別|外税|\+税/;
// 期間の告知とみなす言葉（scripts/web/cotedazur.js と同じ）。注記（annotation_note）だけを見る
const NOTICE = /年末|年始|年明け|大晦日|クリスマス|特別料金|特別期間|特別営業|特定日|改定|改訂|値上げ|値下げ|料金変更|繁忙|お盆|ゴールデンウィーク|GW|期間中|期間限定|別料金|料金が異な|料金が変|臨時|イベント/;
const DATED = /\d{1,2}月\d{1,2}日|(?:^|[^\d.,/])\d{1,2}[/.]\d{1,2}(?![\d.,/])/;
const MAX_TABLES = 64;

const norm = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const clip = (text, length = 200) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

// ---------------------------------------------------------------- 金額のセル

// 公式の金額（数・"1,610"・空）→ {state: 'num'|'blank'|'bad', n}
function readCell(value) {
  if (value === null || value === undefined) return { state: 'blank' };
  const text = norm(value).replace(/,/g, '');
  if (!text) return { state: 'blank' };
  if (/^\d+$/.test(text) && Number(text) <= 100000) return { state: 'num', n: Number(text) };
  return { state: 'bad' };
}

// 金額の配列（CUSTOMERS の順）。数でないものは "?"（空も読めないものも。公式の「－」は無いので null にしない）
const cellsOf = (group, fields) => fields.map((field) => {
  const cell = readCell(group?.[field]);
  return cell.state === 'num' ? cell.n : '?';
});
const hasNumber = (cells) => cells.some((cell) => typeof cell === 'number');
const isBlank = (group, fields) => fields.every((field) => readCell(group?.[field]).state === 'blank');

// ---------------------------------------------------------------- label_name → 日付の集合

const DATE_PART = String.raw`(?:(\d{1,2})月)?(\d{1,2})日|(\d{1,2})/(\d{1,2})`;
const SEGMENT = new RegExp(String.raw`^(本日|${DATE_PART})(?:~(${DATE_PART}))?(以降|以後|まで)?$`);

// 年のない月日は、基準の日（データを取った日）にいちばん近い年にする
function nearestDate(month, day, ref) {
  const base = Number(ref.slice(0, 4));
  let best = null;
  for (const year of [base - 1, base, base + 1]) {
    const text = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!isDate(text)) continue;
    if (best === null || Math.abs(dayNumber(text) - dayNumber(ref)) < Math.abs(dayNumber(best) - dayNumber(ref))) best = text;
  }
  return best;
}

// 公式の label_name を、項目の種類と日付の範囲にする。
// 返す値: {regular: true}（「通常料金」）／{ranges: [{from, to}]}（from: 日付か 'TODAY'、to: 日付か null = 終わりなし）／null（読めない）
export function parseLabel(label, ref) {
  let text = norm(label).replace(/\s/g, '').replace(/[〜～]/g, '~');
  if (text === '通常料金') return { regular: true };
  text = text.replace(/の料金$/, '');
  const ranges = [];
  let month = null;
  for (const part of text.split(/[、,]/)) {
    const m = SEGMENT.exec(part);
    if (!m) return null;
    // グループ: 1 始まり全体、2・3 月日（日本語）、4・5 月日（スラッシュ）、6 終わり全体、7・8、9・10、11 接尾
    const read = (whole, jm, jd, sm, sd) => {
      if (whole === '本日') return 'TODAY';
      const dayText = jd ?? sd;
      const monthText = jm ?? sm;
      const monthValue = monthText !== undefined ? Number(monthText) : month;
      if (!monthValue) return undefined;
      month = monthValue;
      return { month: monthValue, day: Number(dayText) };
    };
    const first = read(m[1], m[2], m[3], m[4], m[5]);
    if (first === undefined) return null;
    const last = m[6] === undefined ? null : read(m[6], m[7], m[8], m[9], m[10]);
    if (last === undefined) return null;
    const suffix = m[11];
    const resolve = (value) => (value === 'TODAY' ? 'TODAY' : nearestDate(value.month, value.day, ref));
    const from = resolve(first);
    if (from === null) return null;
    if (last === null) {
      if (suffix === '以降' || suffix === '以後') ranges.push({ from, to: null });
      else if (suffix === 'まで' || from === 'TODAY') return null; // 終わりだけ・始まりだけの書き方は読まない
      else ranges.push({ from, to: from });
      continue;
    }
    if (suffix === '以降' || suffix === '以後') return null;
    let to = resolve(last);
    if (to === null) return null;
    if (from !== 'TODAY' && to < from) {
      // 「12月26日～1月3日」: 終わりが始まりより前なら翌年
      const next = `${Number(from.slice(0, 4)) + 1}-${to.slice(5)}`;
      to = isDate(next) ? next : null;
      if (to === null) return null;
    }
    ranges.push({ from, to });
  }
  return ranges.length ? { ranges } : null;
}

// ---------------------------------------------------------------- 時間帯・プランの題名

// フリータイム・パックの題名。「フリータイム OPEN〜20:00 (18:00まで受付)」「夕方フリータイム 14:00〜21:00 (18:00まで受付)」
// 「3時間パック OPEN〜20:00 (17:00まで受付)」「フリータイム 23:00～CLOSE (日･祝は18:00～CLOSE)」
// 返す値: {ident} か {error}。ident: {kind, name, window, last_entry?, qualifier?}
const TITLE = /^(昼|夕方|夜|深夜)?(フリータイム|3時間パック)\s*(OPEN|\d{1,2}:\d{2})\s*[~〜～]\s*(CLOSE|COSE|翌\d{1,2}:\d{2}|\d{1,2}:\d{2})\s*(.*)$/;

export function parseTitle(raw) {
  const text = norm(raw).replace(/[〜～]/g, '~');
  const m = TITLE.exec(text.replace(/COSE/g, 'CLOSE'));
  if (!m) return { error: '題名の形が想定外です' };
  const window = parseWindow(`${m[3]}~${m[4]}`);
  if (!window) return { error: '窓を読めません' };
  let rest = m[5];
  let lastText = null;
  const last = /\((\d{1,2}:\d{2})まで受付\)/.exec(rest);
  if (last) {
    lastText = last[1];
    rest = rest.replace(last[0], '').trim();
  }
  const kind = m[2] === '3時間パック' ? 'pack' : 'free';
  const ident = { kind, name: `${m[1] ?? ''}${m[2]}`, window };
  if (kind === 'pack') ident.minutes = 180;
  if (lastText !== null) {
    const entry = parseLastEntry(lastText, window);
    ident.last_entry = entry === undefined ? '?' : entry;
  }
  if (rest) ident.qualifier = clip(rest.replace(/~/g, '～'));
  return { ident };
}

// 朝カラ。「受付：OPEN～10:00 カラオケ3時間＋ドリンクバー付き」だけを読む（時間つきの形。窓は受付の終わり＋3 時間）
const ASAKARA = /^受付[:：]\s*(OPEN|\d{1,2}:\d{2})~(\d{1,2}:\d{2})\s*カラオケ3時間[+＋](?:ドリンクバー付き|ドリンクバー込み|ドリンクバー込|1ドリンク込み)$/;

// 上の形でない朝の料金（「受付：AM9:00～11:29 30分130円+1ドリンクオーダー制 …」）。金額の意味を決められないので、
// 窓だけを読み、金額を "?" にしたフリータイムのプランにする（朝の入店のとき、最安を誤って言わないため）
const ASAKARA_OTHER = /^受付[:：]\s*(?:AM)?(OPEN|\d{1,2}:\d{2})~(\d{1,2}:\d{2})\s*(.*)$/;

function parseAsakaraOther(raw) {
  const m = ASAKARA_OTHER.exec(norm(raw).replace(/[〜～]/g, '~'));
  if (!m) return null;
  const window = parseWindow(`${m[1]}~${m[2]}`);
  if (!window) return null;
  return { kind: 'free', name: clip(`朝の料金 ${m[3]}`.trim()), window, unpriced: true };
}

function parseAsakara(raw) {
  const text = norm(raw).replace(/[〜～]/g, '~');
  const m = ASAKARA.exec(text);
  if (!m) return null;
  const parseClock = (value) => { const [h, mi] = value.split(':').map(Number); return h * 60 + mi; };
  const end = parseClock(m[2]);
  const from = m[1] === 'OPEN' ? 'OPEN' : minutesToClock(parseClock(m[1]));
  if (typeof from === 'string' && from !== 'OPEN' && parseClock(from) >= end) return null;
  if (end + 180 > 2880) return null;
  return {
    kind: 'pack', name: '朝カラ（3時間）', minutes: 180,
    window: { from, to: minutesToClock(end + 180) }, last_entry: minutesToClock(end),
  };
}

// ---------------------------------------------------------------- 飲み物の条件・注記

// 注文の義務（SPEC.md 5.9）。「1ドリンクオーダー」は one_order、ほかの 1 ドリンク制は one_drink、ドリンクバー無料は義務なし、
// 飲み物の条件が無いものは unknown、それ以外は other（表示のみ。最低額が分からないので見方 minimum では不明）
function drinkRequirement(plan, key) {
  const drink = plan[`${key}_drink`]?.[0];
  const type = norm(drink?.drink_type);
  const extra = norm(drink?.drink_type_text);
  if (!drink || (!type && !extra)) return { code: 'unknown', text: '飲み物の条件は公式の料金表で確認' };
  const text = clip(extra ? `${type}${type ? '（' : ''}${extra}${type ? '）' : ''}` : type);
  if (/1ドリンク|1オーダー|ワンオーダー|ワンドリンク/.test(type)) return { code: /オーダー/.test(type) ? 'one_order' : 'one_drink', text };
  if (/ドリンクバー無料/.test(type) && (!extra || /^ソフトクリーム付き?ドリンクバー$/.test(extra))) return null;
  return { code: 'other', text };
}

// ソフトドリンクの飲み放題が金額に込みか（jankara/docs/report/07-drink-display.md §5。公式 JSON の drink_type と drink_type_text）。
// 「ドリンクバー無料」は true、1 ドリンク制は false。区分によって違う（「学生会員はドリンクバー無料」）・ドリンクバー無料と言いながら
// ドリンクバーに追加料金が書いてある・飲み物の条件が無いものは "?"
export function drinkBarOf(plan, key) {
  const drink = plan[`${key}_drink`]?.[0];
  const type = norm(drink?.drink_type).replace(/\s+/g, '');
  const extra = norm(drink?.drink_type_text).replace(/\s+/g, '');
  if (!drink || (!type && !extra)) return '?';
  if (/1ドリンク|1オーダー|ワンオーダー|ワンドリンク/.test(type)) return /学生.*無料/.test(extra) ? '?' : false;
  if (/ドリンクバー無料/.test(type)) return /ドリンクバー\+\d/.test(extra) ? '?' : true;
  return '?';
}

const noteLines = (...values) => {
  const lines = [];
  for (const value of values) {
    for (const raw of String(value ?? '').split('\n')) {
      const line = norm(raw).replace(/^[・･]\s*/, '');
      if (line && !lines.includes(line)) lines.push(line);
    }
  }
  return lines;
};

// 注記（*_annotation_note）の文字列
function annotationTexts(plan) {
  const found = [];
  const visit = (value, key) => {
    if (typeof value === 'string') {
      if (key.endsWith('annotation_note')) found.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => visit(item, key));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(plan, '');
  return found;
}

function allStrings(value, found = []) {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) value.forEach((item) => allStrings(item, found));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => allStrings(item, found));
  return found;
}

// ---------------------------------------------------------------- 1 項目（1 つの label_name）の表

const WEEKEND_NOON = ['sat', 'sun', 'hol'];
const WEEKEND_NIGHT = ['fri', 'sat', 'sun', 'hol', 'pre_hol'];

const groupOf = (plan, prefix, key, side) => {
  const value = plan[`${prefix}${key}_${side}`]?.[0];
  return value && typeof value === 'object' ? value : {};
};

const DATA_FIELDS = [...SLOT_FIELDS, ...freeFields(1), ...freeFields(2), 'freetime1_title', 'freetime2_title', 'asakara_text', 'asakara_tax'];
const hasData = (group) => DATA_FIELDS.some((field) => norm(group?.[field]) !== '');
const comparable = (group) => canonicalJson(DATA_FIELDS.map((field) => {
  const cell = readCell(group?.[field]);
  return cell.state === 'num' ? cell.n : norm(group?.[field]);
}));

// 昼・夜ごとの「行の作り方」。{noon: [{label, days, g}], night: [...]}。読み方が決まらない項目は 2 通り
function variantsOf(plan, prefix) {
  const single = (group, label = '全日') => [{ label, days: WEEK, g: group }];
  if (plan.day_of_week_select === true) {
    return [{
      specs: {
        noon: [
          { label: '土日祝', days: WEEKEND_NOON, g: groupOf(plan, prefix, 'noon', 'weekend') },
          { label: '月火水木金祝前', days: ['rest'], g: groupOf(plan, prefix, 'noon', 'weekday') },
        ],
        night: [
          { label: '金土日祝祝前', days: WEEKEND_NIGHT, g: groupOf(plan, prefix, 'night', 'weekend') },
          { label: '月火水木', days: ['rest'], g: groupOf(plan, prefix, 'night', 'weekday') },
        ],
      },
      ambiguous: false,
    }];
  }
  const weekdayOnly = {};
  const weekendSide = {};
  let ambiguous = false;
  for (const { key } of DAYPARTS) {
    const wk = groupOf(plan, prefix, key, 'weekday');
    const we = groupOf(plan, prefix, key, 'weekend');
    if (hasData(we) && comparable(we) !== comparable(wk)) {
      ambiguous = true;
      weekdayOnly[key] = single(wk, '全日（平日側の金額）');
      weekendSide[key] = single(we, '全日（週末側の金額）');
    } else {
      weekdayOnly[key] = single(wk);
      weekendSide[key] = weekdayOnly[key];
    }
  }
  const variants = [{ specs: weekdayOnly, ambiguous }];
  if (ambiguous) variants.push({ specs: weekendSide, ambiguous, side: 'weekend' });
  return variants;
}

// プランの行（specs ごと）を作る。cellsFor(spec) が null なら提供なし
const rowsFor = (specs, cellsFor) => specs.map((spec) => {
  const cells = cellsFor(spec);
  return { label: spec.label, days: spec.days, prices: cells ?? Array(CUSTOMERS.length).fill(null) };
});

function withOptional(plan, extra) {
  for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== null) plan[key] = value;
  return plan;
}

// 昼または夜 1 つ分のプラン。持たなかったものは tally に数える
function plansForDaypart(plan, prefix, dp, specs, tally) {
  const drink = drinkRequirement(plan, dp.key);
  const drinkExtra = { order_requirements: drink ? [drink] : undefined, drink_bar: drinkBarOf(plan, dp.key) };
  const out = [];
  const band = dp.key === 'noon' ? 0 : 1;
  const slotRows = rowsFor(specs, (spec) => cellsOf(spec.g, SLOT_FIELDS));
  out.push(withOptional({
    kind: 'unit', name: '30分', category: 'slot', band, unit: 30, group: dp.name, rows: slotRows,
  }, drinkExtra));

  // フリータイム・3 時間パック（freetime1・freetime2）
  const entries = new Map(); // 識別 → {ident, perSpec: [cells|null]}
  // 題名の無い側の金額に使う題名。この項目の平日側・週末側の同じ番号の題名から探す
  const otherIdents = (idx) => ['weekday', 'weekend'].flatMap((side) => {
    const title = norm(groupOf(plan, prefix, dp.key, side)[`freetime${idx}_title`]);
    if (!title) return [];
    const parsed = parseTitle(title);
    return parsed.ident ? [parsed.ident] : [];
  });
  specs.forEach((spec, specIndex) => {
    const usedHere = new Set();
    for (const idx of [1, 2]) {
      const title = norm(spec.g[`freetime${idx}_title`]);
      const fields = freeFields(idx);
      const blank = isBlank(spec.g, fields);
      if (!title && blank) continue;
      let ident;
      let cells = cellsOf(spec.g, fields);
      if (title) {
        const parsed = parseTitle(title);
        if (!parsed.ident) {
          tally.freeUnreadable.push(`${dp.name}/${title}`);
          continue;
        }
        ident = parsed.ident;
      } else {
        // 題名が無いのに金額がある（公式の入力の欠け）。同じ番号の題名が他の側にあればそのプランの "?"、無ければ持たない
        const candidates = otherIdents(idx);
        const keys = new Set(candidates.map((item) => canonicalJson(item)));
        if (keys.size !== 1) {
          tally.freeOrphan += 1;
          continue;
        }
        ident = candidates[0];
        cells = Array(CUSTOMERS.length).fill('?');
      }
      const key = canonicalJson(ident);
      if (usedHere.has(key)) {
        tally.freeDuplicate += 1;
        continue;
      }
      usedHere.add(key);
      if (!entries.has(key)) entries.set(key, { ident, perSpec: specs.map(() => null) });
      entries.get(key).perSpec[specIndex] = cells;
    }
  });
  for (const { ident, perSpec } of entries.values()) {
    const rows = specs.map((spec, i) => ({ label: spec.label, days: spec.days, prices: perSpec[i] ?? Array(CUSTOMERS.length).fill(null) }));
    out.push(freePlan(ident, rows, dp, drinkExtra));
  }

  // 朝カラ（noon の group だけ。3 時間＋ドリンクの形のものだけ）
  if (dp.key === 'noon') {
    const asakara = new Map();
    specs.forEach((spec, specIndex) => {
      const text = norm(spec.g.asakara_text);
      if (!text) return;
      let ident = parseAsakara(text);
      if (!ident) {
        ident = parseAsakaraOther(text);
        tally.asakaraUnread.push(text);
        if (!ident) return;
      }
      const price = readCell(spec.g.asakara_tax);
      // 公式の注記「会員以外のお客様は＋500円が加算されます」を 一般 の金額にする（学生会員・会員は会員の金額）。
      // 注記の形が違えば一般は不明
      const surcharge = /会員以外のお客様は[+＋](\d+)円が加算されます/.exec(norm(spec.g.asakara_annotation_note));
      const cells = price.state === 'num' && !ident.unpriced
        ? [price.n, price.n, surcharge ? price.n + Number(surcharge[1]) : '?']
        : Array(CUSTOMERS.length).fill('?');
      const key = canonicalJson(ident);
      if (!asakara.has(key)) asakara.set(key, { ident, perSpec: specs.map(() => null) });
      asakara.get(key).perSpec[specIndex] = cells;
    });
    for (const { ident, perSpec } of asakara.values()) {
      const rows = specs.map((spec, i) => ({ label: spec.label, days: spec.days, prices: perSpec[i] ?? Array(CUSTOMERS.length).fill(null) }));
      out.push(freePlan(ident, rows, dp, drinkExtra));
    }
  }
  return out;
}

function freePlan(ident, rows, dp, drinkExtra) {
  const pack = ident.kind === 'pack';
  let prices = rows;
  // パックは「受付の終わり＋時間 = 窓の終わり」でなければ、窓で切る数え方と合わない。金額を出さない
  if (pack && ident.last_entry && ident.last_entry !== '?') {
    const [lh, lm] = ident.last_entry.split(':').map(Number);
    const [wh, wm] = (ident.window.to === 'CLOSE' ? '99:00' : ident.window.to).split(':').map(Number);
    if (lh * 60 + lm + ident.minutes !== wh * 60 + wm) {
      prices = rows.map((row) => ({ ...row, prices: row.prices.map((cell) => (cell === null ? null : '?')) }));
    }
  }
  const plan = {
    kind: ident.kind, name: ident.name, category: pack ? 'pack' : categoryOf(ident.name, 'free'),
    window: ident.window, group: dp.name, rows: prices,
  };
  if (pack) plan.minutes = ident.minutes;
  if (ident.last_entry !== undefined) plan.last_entry = ident.last_entry;
  if (ident.qualifier) plan.conditions = [{ code: 'other', text: ident.qualifier }];
  return withOptional(plan, drinkExtra);
}

// 切り替え時刻（昼は開店から、夜は閉店まで。v2 と同じく 15:00〜21:30 だけ読む）
function switchingClock(plan) {
  if (plan.switching_noon !== 'OPEN' || plan.switching_night !== 'CLOSE') return null;
  const m = typeof plan.switching_time === 'string' ? /^(\d{2}):(00|30)(?::00)?$/.exec(plan.switching_time) : null;
  if (!m || Number(m[1]) < 15 || Number(m[1]) > 21) return null;
  return `${m[1]}:${m[2]}`;
}

// 1 項目 × 通常か 1 名様 → 表の配列（1 つ、または読み方が決まらないとき 2 つ）。作れなければ null
function tablesFor(plan, prefix, tally) {
  const clock = switchingClock(plan);
  if (!clock) return null;
  const variants = variantsOf(plan, prefix);
  const notes = noteLines(plan[`${prefix}all_annotation_note`], plan[`${prefix}price_under_annotation_note`]);
  const tables = [];
  for (const variant of variants) {
    const plans = DAYPARTS.flatMap((dp) => plansForDaypart(plan, prefix, dp, variant.specs[dp.key], tally));
    const slotCells = plans.filter((item) => item.kind === 'unit').flatMap((item) => item.rows.flatMap((row) => row.prices));
    if (!hasNumber(slotCells)) return null; // 30 分の金額が 1 つも読めない項目は使わない
    const table = {
      customers: CUSTOMERS,
      bands: [{ from: 'OPEN', to: clock }, { from: clock, to: 'CLOSE' }],
      plans,
    };
    const tableNotes = [...notes];
    if (variant.ambiguous) {
      tableNotes.push(variant.side === 'weekend'
        ? '公式の金額に平日側と週末側があり、どちらを使うか公式で決まらないため、週末側の金額で全曜日を計算した表（もう一方は平日側）'
        : '公式の金額に平日側と週末側があり、どちらを使うか公式で決まらないため、平日側の金額で全曜日を計算した表（もう一方は週末側）');
    }
    if (tableNotes.length) table.notes = tableNotes.slice(0, 32).map((line) => clip(line, 2000));
    tables.push(table);
  }
  if (variants.some((variant) => variant.ambiguous)) tally.ambiguousItems += 1;
  return tables;
}

// ---------------------------------------------------------------- 1 店

const unknownRow = (id, reason, detail) => ({ id, status: 'unknown', reason, ...(detail ? { detail: clip(detail) } : {}) });

function officialDay(text) {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(norm(text));
  if (!m) return null;
  const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return isDate(date) ? date : null;
}

const newTally = () => ({
  freeUnreadable: [], freeOrphan: 0, freeDuplicate: 0, asakaraUnread: [], ambiguousItems: 0,
  ftfd: false, studentOnly: false,
});

const FTFD_FIELDS = ['ftfd_premium', 'ftfd_casual', 'ftfd_soft', 'ftfd_light'];
const STUDENT_ONLY_FIELDS = ['student_only_freetime1_text', 'student_only_freetime2_text'];

// 持たない料金（飲み放題付きフリー・学生限定フリー）が、使う項目にあるか
function noteUnrepresented(plan, tally) {
  for (const prefix of ['', 'solo_']) {
    for (const { key } of DAYPARTS) {
      for (const side of ['weekday', 'weekend']) {
        const group = groupOf(plan, prefix, key, side);
        if (FTFD_FIELDS.some((field) => norm(group[field]) !== '')) tally.ftfd = true;
        if (STUDENT_ONLY_FIELDS.some((field) => norm(group[field]) !== '')) tally.studentOnly = true;
      }
    }
  }
}

/**
 * 1 店を v3 の行にする。{row, tally, items}。today は変換する日（日本時間 YYYY-MM-DD）。
 * ref は label の年を決める基準の日（データを取った日。無ければ today）。
 */
export function convertShop(id, shop, { today, ref } = {}) {
  if (!isDate(today)) throw new TypeError('today は YYYY-MM-DD で渡します');
  const tally = newTally();
  const result = (row) => ({ row, tally, items: 0 });
  if (!shop || shop.no_price) return result(unknownRow(id, 'not_collected', shop?.no_price || '公式の料金 JSON が無い'));
  const plans = shop.price_plan;
  if (!Array.isArray(plans) || !plans.length) return result(unknownRow(id, 'not_collected', 'price_plan が空'));

  // 税込の確認（v2 と同じ）。1 項目でも税抜の文字があれば店ごと不明
  for (const plan of plans) {
    if (allStrings(plan).some((text) => TAX_EXCLUDED.test(norm(text)))) return result(unknownRow(id, 'tax_excluded', '税抜の料金が含まれる'));
    const soloNote = norm(plan.solo_all_annotation_note);
    if (!norm(plan.all_annotation_note).includes('税込') || (soloNote && !soloNote.includes('税込'))) {
      return result(unknownRow(id, 'notice_unclear', '税込と書かれていない'));
    }
    // 注記に期間の告知があれば、その期間が表のどこかは注記から決められない
    for (const text of annotationTexts(plan)) {
      for (const line of norm(String(text).replace(/\n/g, ' ')).split(/。/)) {
        if (NOTICE.test(line) || DATED.test(line)) return result(unknownRow(id, 'notice_unclear', `注記に期間の告知: ${line.slice(0, 60)}`));
      }
    }
  }

  const refDate = isDate(ref) ? ref : today;
  const items = [];
  for (const plan of plans) {
    const parsed = parseLabel(plan.label_name, refDate);
    if (!parsed) return result(unknownRow(id, 'period_undatable', `label_name を読めない: ${norm(plan.label_name)}`));
    items.push({ plan, label: clip(String(plan.label_name ?? '').replace(/\s+/g, ' ').trim()), parsed });
  }

  const regularItems = items.filter((item) => item.parsed.regular);
  if (regularItems.length && items.length > 1) return result(unknownRow(id, 'period_undatable', '通常料金と日付つきの項目が混ざっている'));

  const tables = [];
  const refs = { regular: [], solo: [] };
  const labels = [];
  const kept = [];
  let soloUsable = false;
  const keep = (item, ranges) => {
    const regularTables = tablesFor(item.plan, '', tally);
    const soloTables = tablesFor(item.plan, 'solo_', tally);
    const refOf = (list) => {
      if (!list) return '?';
      const numbers = list.map((table) => { tables.push(table); return tables.length - 1; });
      return numbers.length === 1 ? numbers[0] : numbers;
    };
    noteUnrepresented(item.plan, tally);
    kept.push({ item, ranges, regular: refOf(regularTables), solo: refOf(soloTables) });
    if (soloTables) soloUsable = true;
    labels.push(item.label);
  };

  let base = '?';
  let basePeriods = null;
  if (regularItems.length) {
    const item = regularItems[0];
    const startDay = officialDay(item.plan.start_date_time);
    const endDay = officialDay(item.plan.end_date_time);
    const startsLater = startDay !== null && startDay > today;
    keep(item, []);
    const ref0 = kept[0];
    if (!startsLater && endDay === null) {
      base = 'TABLE';
    } else {
      basePeriods = { from: startsLater ? startDay : null, to: endDay, label: item.label, ref0 };
    }
  } else {
    for (const item of items) {
      const ranges = [];
      for (const range of item.parsed.ranges) {
        let { from, to } = range;
        if (from === 'TODAY') {
          // R8: 本日 = 変換した日。終わりが昨日なら、前日の夜の続きに使う昨日 1 日だけ残す
          if (to >= today) from = today;
          else if (to === addDays(today, -1)) from = to;
          else continue;
        } else if (to !== null && to < addDays(today, -1)) {
          continue; // 昨日より前に終わった項目は使わない（昨日の営業日の続きだけ残す）
        }
        if (to !== null && from > to) continue;
        ranges.push({ from, to });
      }
      if (ranges.length) keep(item, ranges);
    }
    if (!kept.length) return result(unknownRow(id, 'period_no_table', 'カレンダーに今日以降の料金が無い'));
  }

  if (!tables.length) return result(unknownRow(id, 'unreadable', '昼夜の切り替え・30 分の金額を読めない'));

  const { tables: unique, index } = dedupeTables(tables);
  if (unique.length > MAX_TABLES) return result(unknownRow(id, 'conversion_error', `表が ${unique.length} 個になる`));
  const remap = (ref0) => (ref0 === '?' ? '?' : Array.isArray(ref0) ? [...new Set(ref0.map((n) => index[n]))] : index[ref0]);
  const simplify = (ref0) => (Array.isArray(ref0) && ref0.length === 1 ? ref0[0] : ref0);

  const schedule = {};
  for (const part of ['regular', 'solo']) {
    if (part === 'solo' && !soloUsable) continue;
    const partRefs = kept.map((entry) => ({ ...entry, ref: simplify(remap(entry[part])) }));
    if (base === 'TABLE') {
      schedule[part] = { base: partRefs[0].ref, periods: [] };
      continue;
    }
    if (basePeriods) {
      const entry = partRefs[0];
      schedule[part] = {
        base: '?',
        periods: [{
          from: basePeriods.from, to: basePeriods.to, table: entry.ref, label: basePeriods.label,
          ...(entry.ref === '?' ? { reason: 'period_unknown' } : {}),
        }],
      };
      continue;
    }
    schedule[part] = calendarPart(partRefs);
  }

  // どの期間からも指されない表（重なった日の表が不明になったときなど）は外して、番号を詰める
  const used = new Set();
  for (const part of Object.values(schedule)) {
    for (const ref0 of [part.base, ...part.periods.map((period) => period.table)]) {
      if (ref0 !== '?') for (const n of [].concat(ref0)) used.add(n);
    }
  }
  const renumber = new Map([...used].sort((a, b) => a - b).map((n, i) => [n, i]));
  const mapRef = (ref0) => (ref0 === '?' ? '?' : Array.isArray(ref0) ? ref0.map((n) => renumber.get(n)) : renumber.get(ref0));
  for (const part of Object.values(schedule)) {
    part.base = mapRef(part.base);
    for (const period of part.periods) period.table = mapRef(period.table);
  }
  const finalTables = unique.filter((_, n) => used.has(n));
  const row = { id, status: 'priced', tables: finalTables, schedule };
  return { row, tally, items: kept.length };
}

// 日付の対応 → periods。項目ごとの {ranges, ref, item.label}
function calendarPart(entries) {
  const byDay = new Map(); // 日付 → [{ref, label}]
  const opens = [];
  let last = null;
  const addDay = (date, entry) => {
    if (!byDay.has(date)) byDay.set(date, []);
    byDay.get(date).push(entry);
    if (last === null || date > last) last = date;
  };
  for (const entry of entries) {
    for (const range of entry.ranges) {
      if (range.to === null) opens.push({ from: range.from, entry });
      else for (let n = dayNumber(range.from); n <= dayNumber(range.to); n += 1) addDay(fromDayNumber(n), entry);
    }
  }
  for (const open of opens) if (last === null || open.from > last) last = open.from;
  for (const open of opens) {
    for (let n = dayNumber(open.from); n <= dayNumber(last); n += 1) addDay(fromDayNumber(n), open.entry);
  }
  const merged = (list) => {
    const tablesSeen = [];
    let unknown = false;
    for (const { ref } of list) {
      if (ref === '?') unknown = true;
      else for (const n of [].concat(ref)) if (!tablesSeen.includes(n)) tablesSeen.push(n);
    }
    if (unknown || tablesSeen.length > 4) return '?';
    tablesSeen.sort((a, b) => a - b);
    return tablesSeen.length === 1 ? tablesSeen[0] : tablesSeen;
  };
  const days = [...byDay.entries()].map(([date, list]) => {
    const table = merged(list);
    const label = [...new Set(list.map((entry) => entry.item.label))].join('／');
    return { date, table, label, ...(table === '?' ? { reason: 'period_unknown' } : {}) };
  });
  const periods = periodsFromDays(days);
  // カレンダーの最後の日より後
  const openEntries = opens.map((open) => open.entry);
  if (openEntries.length) {
    const table = merged(openEntries);
    const label = [...new Set(openEntries.map((entry) => entry.item.label))].join('／');
    const tail = periods.at(-1);
    const sameAsTail = tail && tail.to === last && canonicalJson(tail.table) === canonicalJson(table) && tail.label === label;
    if (sameAsTail) tail.to = null;
    else periods.push({ from: addDays(last, 1), to: null, table, label, ...(table === '?' ? { reason: 'period_unknown' } : {}) });
  } else if (last !== null) {
    periods.push({ from: addDays(last, 1), to: null, table: '?', label: '公式の料金カレンダーの外', reason: 'calendar_end' });
  }
  return { base: '?', periods };
}

// ---------------------------------------------------------------- 全店

export function todayJst(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * source（{shops: {id: 店の記録}}）→ {rows, report}。chainIds はチェーンの全店の id（source に無い店は not_collected の行にする）
 */
export function convertCotedazur(source, { today = process.env.CONVERT_TODAY || todayJst(), chainIds = [] } = {}) {
  if (!source || typeof source.shops !== 'object' || Array.isArray(source.shops)) throw new TypeError('source.shops がありません');
  const rows = [];
  const report = {
    today, shops: 0, priced: 0, unknown: {}, periods: 0, tables: 0, items: 0, ambiguousItems: 0,
    skipped: { freeUnreadable: 0, freeOrphan: 0, freeDuplicate: 0, asakaraUnread: 0 },
    notRepresented: { ftfdShops: 0, studentOnlyShops: 0, asakaraUnreadShops: 0 },
    unreadableTitles: {}, unreadableAsakara: {}, perShop: {},
  };
  const ids = [...new Set([...Object.keys(source.shops), ...chainIds])];
  for (const id of ids) {
    const shop = source.shops[id];
    report.shops += 1;
    if (shop === undefined) {
      rows.push(unknownRow(id, 'not_collected', 'source に無い'));
      report.unknown.not_collected = (report.unknown.not_collected ?? 0) + 1;
      continue;
    }
    const ref = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : undefined;
    const { row, tally, items } = convertShop(id, shop, { today, ref });
    rows.push(row);
    if (row.status === 'unknown') {
      report.unknown[row.reason] = (report.unknown[row.reason] ?? 0) + 1;
      continue;
    }
    report.priced += 1;
    report.items += items;
    report.tables += row.tables.length;
    report.periods += row.schedule.regular.periods.length;
    report.ambiguousItems += tally.ambiguousItems;
    report.skipped.freeUnreadable += tally.freeUnreadable.length;
    report.skipped.freeOrphan += tally.freeOrphan;
    report.skipped.freeDuplicate += tally.freeDuplicate;
    report.skipped.asakaraUnread += tally.asakaraUnread.length;
    if (tally.ftfd) report.notRepresented.ftfdShops += 1;
    if (tally.studentOnly) report.notRepresented.studentOnlyShops += 1;
    if (tally.asakaraUnread.length) report.notRepresented.asakaraUnreadShops += 1;
    for (const title of tally.freeUnreadable) report.unreadableTitles[title] = (report.unreadableTitles[title] ?? 0) + 1;
    for (const text of tally.asakaraUnread) report.unreadableAsakara[text] = (report.unreadableAsakara[text] ?? 0) + 1;
    report.perShop[id] = { items: items, tables: row.tables.length, periods: row.schedule.regular.periods.length };
  }
  return { rows, report };
}

// ---------------------------------------------------------------- コマンド

function chainShopIds(path) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const records = Array.isArray(doc.shops) ? doc.shops : Object.values(doc.shops);
  return records.filter((shop) => shop.chain === 'コート・ダジュール').map((shop) => shop.id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : fallback;
  };
  const source = JSON.parse(readFileSync(option('source', join(ROOT, SOURCE_FILE)), 'utf8'));
  const chainsPath = option('chains', join(ROOT, 'chains.json'));
  const today = option('today', process.env.CONVERT_TODAY || todayJst());
  const { rows, report } = convertCotedazur(source, { today, chainIds: chainShopIds(chainsPath) });
  const out = option('out', join(ROOT, 'build', 'v3', 'cotedazur.jsonl'));
  const written = writeLines(out, 'cotedazur', rows);
  console.log(JSON.stringify({ out, ...written, ...report, perShop: undefined }, null, 2));
}
