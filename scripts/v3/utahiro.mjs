// 歌広場の v3 変換（D3f）。仕様は schema/v3/SPEC.md、共通の部品は megabig.mjs。
//
// 読むもの: source/utahiro_prices.json。v2 の scripts/web/utahiro.js（convertUtahiro の検査と営業時間の読み）は import するだけで、変えない。
// 書くもの: build/v3/utahiro.jsonl だけ。
//
// v2 との違い:
// - 「2026年12月4日(金)～2027年1月8日(金)まで、一部料金を変更させていただきます」のような料金の告知は、店ごと外さず、期間を "?" にする。
//   表を告知の始まりより前に取っていれば、期間の外は通常の表。期間の中で取った表は period_no_table（R4(b) は採らない）。
// - 「営業時間・オープン時間を変更」の告知は、料金の告知と区別して hours.overrides にする（変更後の時間が読めなければ "?"）。
// - 使うのは v2 と同じ「ソフトドリンク飲み放題」の表だけ。アルコール飲み放題と、画像のウタ学プランは含めず、注記に書く。
// - 「※2名様より受付」の列は、2 名以上の料金として表に書き、1 名様（schedule.solo）では null（受付なし）にする。
//   v2 は金額を出さなかった（エンジンに人数の条件がなかったため）。
// - 列が「-」の日は null（公式に提供なし）。
// - 知らない形の告知の文が 1 つでもあれば、店を notice_unclear にする（v2 の noticePeriods が null を返すのと同じ守り。CONVC-07）。
// - ほかの店で見つかった料金の告知の期間は、その告知を最初に見た日時より前に確かめた店にも "?" で当てる（v2 の notice-other-shop と
//   同じ考え。3 日に 1 回しか取らないので、全店に出た告知にまだ気づいていないかもしれない）。その店の表を期間の中で取っていれば
//   period_no_table。最後に確かめた日時は、元データの checked_at と source/seen.json の新しいほう（CONVC-01）。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { convertUtahiro, parseUtahiroHours } from '../web/utahiro.js';
import { addDays, dedupeTables, jstDate, minutesToClock, parseWindow, writeLines } from './lib.mjs';
import {
  ROOT, analyzeNotices, finalizeRow, mergeDatePeriods, overridesFromEvents, periodsToSchedule, registryIds, todayJst, unknownRow,
} from './megabig.mjs';

export const NAME = 'utahiro';

const norm = (text) => String(text ?? '').normalize('NFKC').replace(/[～〜]/g, '~').replace(/[ \t]+/g, ' ').trim();
const lines = (text) => String(text ?? '').split('\n').map(norm).filter(Boolean);
const cut = (text, n = 200) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

// 列見出し → v3 の days。同じ段（昼・夜）の 2 列は、1 列目が「ほかの日すべて」(rest)、2 列目が明記の曜日
const COLUMN_DAYS = new Map([
  ['月~金(祝日を除く)', ['rest']], ['土・日・祝日', ['sat', 'sun', 'hol']],
  ['日~木(祝前日を除く)', ['rest']], ['金・土・祝前日', ['fri', 'sat', 'pre_hol']],
  ['月~木(祝日・祝前日を除く)', ['rest']], ['金・土・日・祝日・祝前日', ['fri', 'sat', 'sun', 'hol', 'pre_hol']],
]);
const CUSTOMER = new Map([['ウタ学', '学生会員'], ['一般', '一般']]);
const SOFT = 'ソフトドリンク飲み放題';
const SLOT_TITLE = 'お一人様30分料金';
const FREE_TITLE = 'お一人様フリータイム料金';
const GROUP_ONLY = /^※\d名様より受付$/;
const RANGE = /\d{1,2}:\d{2}~翌?\d{1,2}:\d{2}/;

const priceOf = (text) => {
  const value = norm(text);
  if (value === '-') return null; // 公式に提供なし
  return Number(value.replace(/,/g, ''));
};

// 表の列 [{label, days, groupOnly}]
function columnsOf(header) {
  return header.slice(1).map((cell) => {
    const [head, ...notes] = lines(cell);
    return { label: head, days: COLUMN_DAYS.get(head), groupOnly: notes.some((note) => GROUP_ONLY.test(note)) };
  });
}

// フリータイムの見出しから、列ごとの時間（v2 の freeRanges と同じ 3 つの形）
function freeRanges(title, columns) {
  const [, base, extra] = lines(title);
  if (extra === undefined) return columns.map(() => base);
  let match = /^土日祝(\d{1,2}:\d{2}~翌?\d{1,2}:\d{2})$/.exec(extra);
  if (match && columns[1].days.includes('sat')) return [base, match[1]];
  match = /^\(金・土・祝前日 (\d{1,2}:\d{2}~翌?\d{1,2}:\d{2})\)$/.exec(extra);
  if (match) return [base, match[1]];
  return null;
}

const MINUTES = (pairValue) => pairValue;

// v2 の week（分）→ v3 の hours.week。歌広場は祝日・祝前日の営業時間を v2 が曜日ごとに狭い方で出している
function weekOf(week) {
  const pair = (value) => (Array.isArray(value) && value[1] > value[0] && value[1] - value[0] <= 1440 && value[1] <= 2880
    ? [minutesToClock(value[0]), minutesToClock(value[1])] : '?');
  const out = {};
  for (const [kanji, key] of Object.entries({ 月: 'mon', 火: 'tue', 水: 'wed', 木: 'thu', 金: 'fri', 土: 'sat', 日: 'sun', 日祝: 'hol', 祝前: 'pre_hol' })) {
    out[key] = pair(MINUTES(week?.[kanji]));
  }
  return out;
}

// 営業時間の変更の告知から、変更後の時間。読めなければ "?"
function hoursOfEvent(event, week) {
  const text = norm(event.text);
  if (/24時間/.test(text)) return ['00:00', '24:00'];
  const range = /(\d{1,2}時(?:\d{1,2}分)?)~(翌?\d{1,2}時(?:\d{1,2}分)?)/.exec(text);
  if (range) {
    const window = parseWindow(`${range[1]}~${range[2]}`);
    if (window && /^\d{2}:/.test(window.from) && /^\d{2}:/.test(window.to)) return [window.from, window.to];
    return '?';
  }
  const open = /オープン時間を(\d{1,2})時(?:へ|に)変更/.exec(text);
  if (open) {
    // 閉店は変わらない。曜日で閉店が違う店は、どの閉店か決められない
    const closes = new Set(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((key) => (Array.isArray(week[key]) ? week[key][1] : '?')));
    if (closes.size !== 1 || closes.has('?')) return '?';
    const from = `${String(Number(open[1])).padStart(2, '0')}:00`;
    const [to] = [...closes];
    return from < to ? [from, to] : '?';
  }
  return '?';
}

const stamp = (value) => (Number.isInteger(value) && value > 0 ? value : 0);

// ほかの店の告知の期間のうち、この店に当てるもの。others: [{from, to, at, label}]（at は告知を最初に見た日時、epoch 秒）。
// checked はこの店を最後に確かめた日時（epoch 秒）。終わった期間（最後の日の翌日より前）、自分の告知にある期間、
// 自分の期間（ownPeriods）にすっぽり入る期間は当てない
function otherPeriods(others, { checked, today, own, ownPeriods }) {
  const ownKeys = new Set(own.map((p) => `${p.from}|${p.to}`));
  const inOwn = (p) => ownPeriods.some((o) => o.from <= p.from && (o.to === null || (p.to !== null && p.to <= o.to)));
  return others.filter((p) => checked < p.at && (p.to === null || p.to >= addDays(today, -1))
    && !ownKeys.has(`${p.from}|${p.to}`) && !inOwn(p));
}

// 1 店の行を作る。shop は source/utahiro_prices.json の 1 店。others はほかの店の料金の告知の期間（sightedPeriods）、
// lastSeen はこの店を最後に確かめた日時（source/seen.json。epoch 秒）
export function utahiroRow(id, shop, { today, others = [], lastSeen = 0 }) {
  const bad = (reason, detail, extra) => unknownRow(id, reason, { detail, ...extra });
  if (!shop || typeof shop !== 'object') return bad('not_collected', 'record');
  const v2 = convertUtahiro(shop);
  if (v2.reason) return bad(v2.reason === 'missing' ? 'not_collected' : 'unreadable', `v2: ${v2.reason}`);
  const captured = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : null;
  const analysis = analyzeNotices(shop.notices ?? [], { today, captured, strict: true });
  if (analysis.reason) return bad(analysis.reason, analysis.detail, { notices: analysis.notices, notes: analysis.notes });
  const checked = Math.max(stamp(shop.checked_at), stamp(lastSeen));
  const borrowed = otherPeriods(others, { checked, today, own: analysis.sighted, ownPeriods: analysis.periods });
  const checkedDay = checked ? jstDate(checked) : null;
  const inside = borrowed.find((p) => checkedDay === null || (checkedDay >= p.from && (p.to === null || checkedDay <= p.to)));
  if (inside) {
    return bad('period_no_table', `ほかの店の告知の期間の中で取った表: ${inside.label}`, { notices: analysis.notices, notes: analysis.notes });
  }
  const allPeriods = mergeDatePeriods([
    ...analysis.periods,
    ...borrowed.map((p) => ({ from: p.from, to: p.to, label: cut(`ほかの店の告知: ${p.label}`, 80) })),
  ]);

  const hours = parseUtahiroHours(shop.hours);
  const week = weekOf(hours.week);
  const priced = shop.bands.filter((band) => Array.isArray(band.courses) && band.courses.length);
  const tables = { regular: { customers: ['学生会員', '一般'], bands: [], plans: [] } };
  const solo = { customers: ['学生会員', '一般'], bands: [], plans: [] };
  let soloDiffers = false;
  for (const [bandIndex, band] of priced.entries()) {
    const window = parseWindow(norm(band.label));
    if (!window) return bad('conversion_error', `band: ${band.label}`);
    tables.regular.bands.push(window);
    solo.bands.push(window);
    const course = band.courses.find((item) => norm(item.name) === SOFT);
    for (const table of course.tables) {
      const columns = columnsOf(table.header);
      if (columns.some((column) => !column.days)) return bad('conversion_error', 'column');
      const title = norm(table.title);
      const slot = title === SLOT_TITLE;
      const rows = (table.rows ?? []).map((row) => ({ customer: CUSTOMER.get(norm(row[0])), cells: row.slice(1).map(priceOf) }));
      const customers = ['学生会員', '一般'].filter((customer) => rows.some((row) => row.customer === customer));
      const ranges = slot ? null : freeRanges(table.title, columns);
      if (!slot && !ranges) return bad('conversion_error', 'free-title');
      const variants = slot ? [null] : [...new Set(ranges)];
      for (const range of variants) {
        const build = (forSolo) => columns.map((column, index) => {
          const inRange = slot || ranges[index] === range;
          const prices = customers.map((customer) => {
            if (!inRange) return null; // この曜日にこの時間のプランはない
            const cell = rows.find((row) => row.customer === customer).cells[index];
            if (cell !== null && forSolo && column.groupOnly) return null; // 2 名様より受付 → 1 名様は受付なし
            return cell;
          });
          return { label: column.label, days: column.days, prices };
        });
        const regularRows = build(false);
        const soloRows = build(true);
        if (JSON.stringify(regularRows) !== JSON.stringify(soloRows)) soloDiffers = true;
        const plan = { drink: 'ドリンクバー付' };
        if (customers.length !== 2) plan.customers = customers;
        if (slot) {
          Object.assign(plan, { kind: 'unit', name: '30分', category: 'slot', band: bandIndex, unit: 30 });
        } else {
          const w = parseWindow(range);
          if (!w) return bad('conversion_error', `free-range: ${range}`);
          Object.assign(plan, { kind: 'free', name: `フリータイム ${range.replace(/~/g, '～')}`, category: 'free', window: w });
        }
        tables.regular.plans.push({ ...plan, rows: regularRows });
        solo.plans.push({ ...plan, rows: soloRows });
      }
    }
  }
  const periods = periodsToSchedule(allPeriods);
  const { tables: unique, index } = dedupeTables(soloDiffers ? [tables.regular, solo] : [tables.regular]);
  const schedule = { regular: { base: index[0], periods } };
  if (soloDiffers && index[1] !== index[0]) schedule.solo = { base: index[1], periods: periodsToSchedule(allPeriods) };

  const notes = [...analysis.notes];
  if (borrowed.length) {
    notes.push('ほかの店に料金の変更の告知があり、この店の告知をまだ確かめていないため、その期間の金額を表示していません');
  }
  if (priced.some((band) => band.courses.some((course) => norm(course.name) !== SOFT))) {
    notes.push('アルコール飲み放題コースの料金は含めていません（ソフトドリンク飲み放題の料金です）');
  }
  if (shop.bands.some((band) => !band.courses?.length)) notes.push('ウタ学のアプリ会員限定プラン（画像で掲載）は含めていません');
  if ((shop.tail ?? []).some((text) => /混雑時、フリータイムのご利用は制限/.test(norm(text).replace(/\s/g, '')))) {
    notes.push('混雑時、フリータイムのご利用は制限される場合があります');
  }
  // 載せるのはソフトドリンク飲み放題のコース（SOFT）の料金だけなので、全プランがドリンクバー込みで注文の義務なし（07 §5）
  const row = { id, status: 'priced', tables: unique, schedule, drink_bar: true };
  const hoursField = { text: cut(norm(shop.hours).replace(/\n/g, ' / '), 2000), week };
  if (analysis.hours.length) hoursField.overrides = overridesFromEvents(analysis.hours, (event) => hoursOfEvent(event, week));
  row.hours = hoursField;
  if (analysis.notices.length) row.notices = analysis.notices;
  if (notes.length) row.notes = [...new Set(notes)];
  return finalizeRow(row, { name: NAME });
}

// 全店の料金の告知の期間と、その告知のある店を取った日時の最小（v2 の convertUtahiroShops の seenAt と同じ）。
// 期間の中で取った店・期間の後で取った店の告知も数える（取った日で捨てる前の期間）
export function sightedPeriods(records, { today }) {
  const seenAt = new Map();
  for (const shop of Object.values(records ?? {})) {
    if (!shop || typeof shop !== 'object' || !Array.isArray(shop.notices)) continue;
    let analysis;
    try {
      analysis = analyzeNotices(shop.notices, { today, captured: null });
    } catch {
      continue;
    }
    const at = stamp(shop.checked_at);
    for (const period of analysis.sighted) {
      if (period.from === null || !period.price) continue;
      const key = `${period.from}|${period.to}`;
      const known = seenAt.get(key);
      if (!known || at < known.at) seenAt.set(key, { from: period.from, to: period.to, at, label: `${period.from}～${period.to ?? ''}` });
    }
  }
  return [...seenAt.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.at - b.at));
}

// 店ごとの最後に確かめた日時（source/seen.json）。読めなければ {}（元データの checked_at だけで判断する）
export function loadSeen(root = ROOT) {
  try {
    const seen = JSON.parse(readFileSync(join(root, 'source', 'seen.json'), 'utf8'));
    const files = seen?.files?.['source/utahiro_prices.json'];
    return files && typeof files === 'object' && !Array.isArray(files) ? files : {};
  } catch {
    return {};
  }
}

// records: source/utahiro_prices.json の shops。ids: chains.json の歌広場の店の id（元データに無い店は not_collected）。
// seen: 店ごとの最後に確かめた日時（loadSeen）
export function utahiroRows(records, { today, ids = [], seen = {} } = {}) {
  const rows = [];
  const others = sightedPeriods(records, { today });
  for (const id of new Set([...Object.keys(records ?? {}), ...ids])) {
    let row;
    try {
      row = records?.[id]
        ? utahiroRow(id, records[id], { today, others, lastSeen: seen?.[id] })
        : unknownRow(id, 'not_collected', { detail: 'source にありません' });
    } catch (error) {
      row = unknownRow(id, 'conversion_error', { detail: `例外: ${error?.message ?? error}` });
    }
    rows.push(row);
  }
  return rows;
}

export function run({ root = ROOT, today = todayJst(), out = join(root, 'build', 'v3', `${NAME}.jsonl`) } = {}) {
  const source = JSON.parse(readFileSync(join(root, 'source', 'utahiro_prices.json'), 'utf8'));
  const ids = existsSync(join(root, 'chains.json')) ? registryIds('歌広場', root) : [];
  const rows = utahiroRows(source.shops, { today, ids, seen: loadSeen(root) });
  return { rows, today, ...writeLines(out, NAME, rows) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv.indexOf('--today');
  const today = arg > 0 ? process.argv[arg + 1] : todayJst();
  const { rows, count } = run({ today });
  const by = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `unknown:${row.reason}`;
    by[key] = (by[key] ?? 0) + 1;
  }
  console.log(`utahiro v3: ${count} 店 (${today})`, JSON.stringify(by));
}
