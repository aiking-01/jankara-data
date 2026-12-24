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
// - 24 時間営業は [05:00, 29:00]（営業日の境から次の境まで。jankara.mjs の parseHours と同じ書き方。v2 は 0:00〜24:00）。
// - 知らない形の告知の文が 1 つでもあれば、店を notice_unclear にする（v2 の noticePeriods が null を返すのと同じ守り。CONVC-07）。
// - ほかの店で見つかった料金の告知の期間は、その告知を最初に見た日時より前に確かめた店にも "?" で当てる（v2 の notice-other-shop と
//   同じ考え。3 日に 1 回しか取らないので、全店に出た告知にまだ気づいていないかもしれない）。その店の表を期間の中で取っていれば
//   period_no_table。最後に確かめた日時は、元データの checked_at と source/seen.json の新しいほう（CONVC-01）。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { convertUtahiro, parseUtahiroHours } from '../web/utahiro.js';
import { dedupeTables, jstDate, minutesToClock, parseWindow, writeLines } from './lib.mjs';
import {
  BORROWED_NOTE, ROOT, analyzeNotices, borrowPeriods, finalizeRow, loadSeen as loadSeenOf, mergeDatePeriods, overridesFromEvents, periodsToSchedule,
  registryIds, sightedPeriods as sightedOf, todayJst, unknownRow, withBorrowed,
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

// 24 時間営業の営業時間。営業日の境（5:00）から次の境まで（jankara.mjs の parseHours と同じ。日をまたいでつながる）
const ALL_DAY = Object.freeze(['05:00', '29:00']);
const WEEK_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'hol', 'pre_hol'];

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
  if (/24時間/.test(text)) return [...ALL_DAY];
  const range = /(\d{1,2}(?:時(?:\d{1,2}分)?|:\d{2}))~(翌?\d{1,2}(?:時(?:\d{1,2}分)?|:\d{2}))/.exec(text);
  if (range) {
    const window = parseWindow(`${range[1]}~${range[2]}`);
    // 「0時～24時」は前の夜の続きとも読めるので決めない（24:00 開店にすると、朝に夜の料金が出る）
    if (window && /^\d{2}:/.test(window.from) && window.from < '24:00' && /^\d{2}:/.test(window.to)) return [window.from, window.to];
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

// ---- 土日祝の昼が 3 時間パックの表（2026-12-24。POLICIES 2.8） ----
const PACK_LINE = norm('土・日・祝日は3時間パック');
const PACK_NOTE = '土・日・祝日の昼は3時間パックのため、その日の昼のフリータイムの料金は出していません';

// フリータイムの見出しが「時間」の次の行で土日祝の列を 3 時間パックと言っている表
function isPackTable(table) {
  const title = lines(table?.title);
  return title.length === 3 && title[0] === norm(FREE_TITLE) && title[2] === PACK_LINE
    && lines(table.header?.[2])[0] === norm('土・日・祝日');
}

// v2 の検査に通すための写し（パックの行だけを外す）。パックの表が無い店はそのまま返す
function withoutPackLine(shop) {
  if (!Array.isArray(shop.bands)) return shop;
  let packed = false;
  const bands = shop.bands.map((band) => (!Array.isArray(band?.courses) ? band : {
    ...band,
    courses: band.courses.map((course) => ({
      ...course,
      tables: (course.tables ?? []).map((table) => {
        if (!isPackTable(table)) return table;
        packed = true;
        return { ...table, title: lines(table.title).slice(0, 2).join('\n') };
      }),
    })),
  }));
  return packed ? { ...shop, bands } : shop;
}

// ---- 24 時間営業の日があり、帯が「OPEN~18:00」「18:00~CLOSE」の店（2026-12-25。POLICIES 2.8） ----
// 夜の帯がいつ終わって昼の帯が始まるかが公式の文に無い。決まらない朝（5:00 から昼の帯が確かに始まっている時刻まで）は金額を "?" にし、
// 昼の帯はその時刻から、夜の帯は翌 5:00 まで。昼の帯が確かに始まっている時刻は、ふだんの日の開店と、昼の帯に書いてある
// フリータイムの始まりのうち、いちばん遅いもの（どちらも無ければ読まない）。夜の帯が翌 5:00 まで続くことも、夜のフリータイムの終わりで確かめる
const ONE_RANGE = /^(?:午前)?\d{1,2}:\d{2}~翌?\d{1,2}:\d{2}$/; // 1 行目は時刻だけ。「(水：15:00～)」のような例外が付けば読まない
const MORNING_NOTE = '朝の時間は、昼と夜のどちらの料金か公式に書かれていないため、金額を出していません';
const ALL_DAY_LINE = /^金・土・祝前日:24時間(?:営業)?$/;
const DAWN = 300;
const NEXT_DAWN = 1740;
function openAllDay(shop) {
  const [first, ...rest] = lines(shop.hours);
  const always = first === '24時間営業' && !rest.length;
  if (!always && !(rest.length === 1 && ALL_DAY_LINE.test(rest[0]))) return null;
  if (!always && !ONE_RANGE.test(first)) return null;
  const base = always ? null : parseUtahiroHours(first);
  if (!always && (!base || base.always)) return null;
  const priced = (Array.isArray(shop.bands) ? shop.bands : []).filter((band) => Array.isArray(band?.courses) && band.courses.length);
  if (priced.length !== 2 || norm(priced[1].label) !== '18:00~CLOSE' || norm(priced[0].label) !== 'OPEN~18:00') return null;
  // 帯の表の見出しにあるフリータイムの時刻 [始まり, 終わり]（分）
  const freeTimes = (band) => band.courses.flatMap((course) => (course.tables ?? []).flatMap((table) => lines(table.title).slice(1)
    .flatMap((line) => [...line.matchAll(/(\d{1,2}):(\d{2})~(翌?)(\d{1,2}):(\d{2})/g)]
      .map(([, h1, m1, next, h2, m2]) => [Number(h1) * 60 + Number(m1), Number(h2) * 60 + Number(m2) + (next ? 1440 : 0)]))));
  if (!freeTimes(priced[1]).some(([, end]) => end >= NEXT_DAWN)) return null;
  const starts = freeTimes(priced[0]).map(([start]) => start);
  const [open, close] = always ? [null, NEXT_DAWN] : base.week['月'];
  if (open !== null) starts.push(open);
  if (!starts.length || close < NEXT_DAWN) return null;
  const from = Math.max(...starts);
  const earliest = Math.min(...starts);
  if (earliest <= DAWN || from >= 18 * 60) return null;
  const clock = (value) => `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
  // 24 時間営業の日の次の日（日・祝）は、朝に開いているかが書かれていないので "?"
  const week = Object.fromEntries(WEEK_KEYS.map((key) => {
    if (always || ['fri', 'sat', 'pre_hol'].includes(key)) return [key, [...ALL_DAY]];
    return [key, ['sun', 'hol'].includes(key) ? '?' : [minutesToClock(open), minutesToClock(close)]];
  }));
  return {
    // v2 の検査（告知のほかの全部）に通すための写し。営業時間だけを v2 が読める形にする。24 時間営業の日と次の日（日・祝）は、
    // フリータイムのいちばん早い始まりから。ふだんの日は書いてある開店からなので、開店より早いフリータイムがあれば v2 の検査で落ちる
    shop: { ...shop, hours: always ? `${clock(earliest)}～翌5:00`
      : `${clock(open)}～翌5:00\n金・土・日・祝日・祝前日：${clock(earliest)}～翌5:00` },
    morning: { from: '05:00', to: minutesToClock(from) },
    windows: [{ from: minutesToClock(from), to: '18:00' }, { from: '18:00', to: '29:00' }],
    week,
  };
}

// 1 店の行を作る。shop は source/utahiro_prices.json の 1 店。others はほかの店の料金の告知の期間（sightedPeriods）、
// lastSeen はこの店を最後に確かめた日時（source/seen.json。epoch 秒）
export function utahiroRow(id, shop, { today, others = [], lastSeen = 0 }) {
  const bad = (reason, detail, extra) => unknownRow(id, reason, { detail, ...extra });
  if (!shop || typeof shop !== 'object') return bad('not_collected', 'record');
  // 告知の欄は取得が必ず書く（update_utahiro_prices.py。表の無いページでも []）。欄が無い・null・型が違う店は、
  // 告知が無いと決められないので読まない（C7-07。空の配列だけが「告知なし」）
  if (!Array.isArray(shop.notices) || shop.notices.some((text) => typeof text !== 'string')) return bad('not_collected', 'fields-missing notices');
  const captured = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : null;
  const analysis = analyzeNotices(shop.notices, { today, captured, strict: true });
  const readable = withoutPackLine(shop);
  let v2 = convertUtahiro(readable);
  // 帯が時刻で書いてあり（「8:00~18:00」「18:00~翌8:00」）、どの曜日も開店から閉店までを覆う店は、書いてある時刻のまま帯にする
  // （2026-11-30 の uh-131）。営業時間の変更の告知がある店は、変わった時間を帯が覆うか分からないので今までどおり読まない
  if (v2.reason === 'band-not-open-close' && !analysis.hours.length) v2 = convertUtahiro(readable, { explicitBands: true });
  const allDay = v2.reason === '24h-open-close' || v2.reason === 'hours' ? openAllDay(readable) : null;
  if (allDay) v2 = convertUtahiro(allDay.shop);
  if (v2.reason) return bad(v2.reason === 'missing' ? 'not_collected' : 'unreadable', `v2: ${v2.reason}`);
  if (analysis.reason) return bad(analysis.reason, analysis.detail, { notices: analysis.notices, notes: analysis.notes });
  // ほかの店の告知の期間（megabig.mjs の borrowPeriods。メガビッグと同じ守り）
  const { borrowed, inside } = borrowPeriods(others, { checkedAt: shop.checked_at, lastSeen, today, analysis });
  if (inside) {
    return bad('period_no_table', `ほかの店の告知の期間の中で取った表: ${inside.label}`, { notices: analysis.notices, notes: analysis.notes });
  }
  const allPeriods = withBorrowed(analysis.periods, borrowed);

  const hours = allDay ? null : parseUtahiroHours(shop.hours);
  const week = allDay ? allDay.week : hours.always ? Object.fromEntries(WEEK_KEYS.map((key) => [key, [...ALL_DAY]])) : weekOf(hours.week);
  const priced = shop.bands.filter((band) => Array.isArray(band.courses) && band.courses.length);
  const tables = { regular: { customers: ['学生会員', '一般'], bands: [], plans: [] } };
  const solo = { customers: ['学生会員', '一般'], bands: [], plans: [] };
  let soloDiffers = false;
  if (allDay) {
    tables.regular.bands.push(allDay.morning);
    solo.bands.push(allDay.morning);
  }
  for (const [order, band] of priced.entries()) {
    const bandIndex = allDay ? order + 1 : order;
    const window = allDay ? allDay.windows[order] : parseWindow(norm(band.label));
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
      const pack = !slot && isPackTable(table); // 土日祝の列（1）は金額を "?" にする
      const ranges = slot ? null : pack ? columns.map(() => lines(table.title)[1]) : freeRanges(table.title, columns);
      if (!slot && !ranges) return bad('conversion_error', 'free-title');
      const variants = slot ? [null] : [...new Set(ranges)];
      for (const range of variants) {
        const build = (forSolo) => columns.map((column, index) => {
          const inRange = slot || ranges[index] === range;
          const prices = customers.map((customer) => {
            if (!inRange) return null; // この曜日にこの時間のプランはない
            const cell = rows.find((row) => row.customer === customer).cells[index];
            if (cell !== null && forSolo && column.groupOnly) return null; // 2 名様より受付 → 1 名様は受付なし
            if (cell !== null && pack && index === 1) return '?'; // 3 時間パックの料金はフリータイムの料金ではない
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
        if (allDay && slot && order === 0) { // 朝は、昼と夜のどちらの金額か決まらない
          const unknown = regularRows.map((row) => ({ ...row, prices: row.prices.map(() => '?') }));
          tables.regular.plans.push({ ...plan, band: 0, rows: unknown });
          solo.plans.push({ ...plan, band: 0, rows: unknown });
        }
        tables.regular.plans.push({ ...plan, rows: regularRows });
        solo.plans.push({ ...plan, rows: soloRows });
      }
    }
  }
  // 営業時間の変更で、帯の「OPEN」がいつか決まらない日は金額を出さない（2026-12-25。変更後の時間が読めない日と、24 時間営業になる日。
  // 24 時間営業の日に OPEN を 5:00 と読むと、朝に昼の料金が確定で出る。朝を "?" の帯にした店（allDay）は 24 時間営業のままでよい）
  const overrides = analysis.hours.length ? overridesFromEvents(analysis.hours, (event) => hoursOfEvent(event, week)) : [];
  const openLabel = !allDay && priced.some((band) => /OPEN|CLOSE/.test(norm(band.label)));
  const unsure = overrides.filter(({ hours: value }) => value === '?' || (openLabel && value[0] === ALL_DAY[0]))
    .filter(({ from, to }) => !allPeriods.some((p) => p.from <= from && (p.to === null || p.to >= to))) // 料金の期間の中の日は、もう "?"
    .map(({ from, to, label }) => ({ from, to, label }));
  const closedPeriods = unsure.length ? mergeDatePeriods([...allPeriods, ...unsure]) : allPeriods;
  const periods = periodsToSchedule(closedPeriods);
  const { tables: unique, index } = dedupeTables(soloDiffers ? [tables.regular, solo] : [tables.regular]);
  const schedule = { regular: { base: index[0], periods } };
  if (soloDiffers && index[1] !== index[0]) schedule.solo = { base: index[1], periods: periodsToSchedule(closedPeriods) };

  const notes = [...analysis.notes];
  if (borrowed.length) notes.push(BORROWED_NOTE);
  if (allDay) notes.push(MORNING_NOTE);
  if (priced.some((band) => band.courses.some((course) => course.tables?.some(isPackTable)))) notes.push(PACK_NOTE);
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
  if (overrides.length) hoursField.overrides = overrides;
  row.hours = hoursField;
  if (analysis.notices.length) row.notices = analysis.notices;
  if (notes.length) row.notes = [...new Set(notes)];
  return finalizeRow(row, { name: NAME });
}

// 全店の料金の告知の期間と、その告知のある店を取った日時の最小（megabig.mjs の sightedPeriods。歌広場は店の notices だけを読む）
export function sightedPeriods(records, { today }) {
  return sightedOf(records, { today, blocksOf: (shop) => shop.notices });
}

// 店ごとの最後に確かめた日時（source/seen.json）。読めなければ {}（元データの checked_at だけで判断する）
export function loadSeen(root = ROOT) {
  return loadSeenOf('source/utahiro_prices.json', root);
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
