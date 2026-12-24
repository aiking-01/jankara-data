// まねきねこのパターンの表で、"?" にしていた時間・日のうち、公式の文字で 1 通りに決まるもの（2026-12-24。maneki.mjs・rownotes.mjs・notes.mjs・layouts.mjs が呼ぶ。通信しない）。
//
// 金額は 1 つも作らない。表の昼通常・夜通常の行の金額を、公式がその時刻まで（その時刻から）と書いた日・列だけに広げる。店の id は見ない。
//   1. 開店か閉店のどちらの読み方でも同じ金額の時間は残す（eitherWay・fromDoubt）。違う時間だけ "?"
//   2. 1 日ずつ、"?" の帯を決める（settleTimes）。書いてある文が 1 つも無い日・2 つの文が食い違う日・ほかに営業時間の文がある店は "?" のまま:
//      - マスの「翌3:00 550円」と、暦の題の「B、Dについては翌3:00閉店」が、同じ列・同じ時刻のとき、その列の帯の終わり
//      - 暦の日ごとの「営業時間 翌3:00 …」の行（1 週 7 個そろうとき）。早い終わりの日は、その後を時間帯に入れない
//      - 「営業時間:12月25日~1月3日まで9時~翌5時の営業」の期間の日
//      - 夜の終わりの「日~木 金・土」「(平日)(土日祝)」。遅いほうの日だけ。「金・土」は祝日・祝前日に当たるか書いていないので、その日は "?"
//      - 昼の始まりの「B・D/11:00 A・C/12:00」。早く始まる列だけ
//      - マスの「(金曜のみ14時~)」「(12/25は14時~)」「(12/13・20・1/11は翌5時まで)」
//   3. 7 日の週に見出しが 6 個で、足りない数が休業日の数と同じ・残りが全部同じ見出しの週（closedInWeek）
import { addDays, dayNumber, dedupeTables } from '../lib.mjs';
import { nationalHolidays } from '../common.mjs';

const DAY = 1440;
const flat = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/[〜∼～]/g, '~');
const minutes = (clock) => (clock === 'CLOSE' ? Infinity : Number(clock.slice(0, -3)) * 60 + Number(clock.slice(-2)));
const isHoliday = (date) => nationalHolidays(Number(date.slice(0, 4))).includes(date);
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = 日
const monthDay = (month, day) => `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

// ---- 1. どちらの読み方でも同じ金額の時間 ----

// 営業時間が cut（{ open?, close? }）か、表の時間帯のとおりかが決まらない日: 開店より前と閉店より後だけを決めない（notes.mjs の dayCuts・cutTable の形）
export const eitherWay = ({ open, close }) => ({ ...(open === undefined ? {} : { doubtUntil: open }), ...(close === undefined ? {} : { doubtFrom: close }) });
// cutTable の 1 つの時間 [始まり, 終わり, 決まらないか] のうち、until より前を決まらない時間にする
export const beforeDoubt = ([from, to, doubt], until) => (to <= until ? [[from, to, true]] : from < until ? [[from, until, true], [until, to, doubt]] : [[from, to, doubt]]);

// ---- 2. 行の時刻の印（rownotes.mjs の readNoteRow が行に付ける） ----

// 「12/13・20・1/11」→ ['12-13', '12-20', '01-11']
function listedDays(text) {
  let month = null;
  return text.split('・').map((part) => {
    const [a, b] = part.split('/');
    if (b !== undefined) month = a;
    return monthDay(month, b ?? a);
  });
}
const CELL_TIME = /^[\d,]+円\((?:(\d{1,2}\/\d{1,2}(?:・\d{1,2}(?:\/\d{1,2})?)*)(以外)?は|(金曜のみ))(?:(\d{1,2})時~|翌(\d{1,2})時まで)\)$/;
const CELL_AFTER = /^(?:翌(\d{1,2}):(\d{2})[\d,]+円|[\d,]+円翌(\d{1,2}):(\d{2}))$/;

// 昼通常・夜通常の 1 行の印。{ ends（早い終わりと遅い終わり）, starts（列 → 始まり）, cells（列ごとの条件） }。
// tokens は時間帯の欄の文字（上から。初めの before 個は前の行の終わり）、names は行の名前の文字。cells は列の順の、マスの文字
export function rowMarks({ times, tokens, names, cells, labels }) {
  const y = (token) => (token.top + token.bottom) / 2;
  const marks = { ends: null, starts: null, cells: [] };
  if (times.late !== null) marks.ends = { from: times.to, to: times.late };
  if (times.first < times.from) {
    // 「B・D/11:00」「A・C/12:00」「18:00」。前の行の終わりの時刻でないことを、この行の名前が時刻の真ん中にあることで確かめる
    const own = [...tokens].sort((a, b) => y(a) - y(b)).slice(times.before);
    const middle = (Math.min(...names.map(y)) + Math.max(...names.map(y))) / 2;
    const starts = new Map();
    let sure = own.length > 1 && Math.abs(middle - (y(own[0]) + y(own.at(-1))) / 2) <= 4;
    for (const token of own.slice(0, -1)) {
      const m = /^([A-Z](?:・[A-Z])*)\/(\d{1,2}):(\d{2})$/.exec(token.text);
      for (const label of m ? m[1].split('・') : [null]) {
        if (label === null || starts.has(label)) sure = false;
        else starts.set(label, Number(m[2]) * 60 + Number(m[3]));
      }
    }
    if (sure && labels.every((label) => starts.has(label))) marks.starts = starts;
  }
  labels.forEach((label, i) => {
    let m = CELL_TIME.exec(cells[i]);
    if (m) marks.cells.push({ label, days: m[1] ? listedDays(m[1]) : null, except: Boolean(m[2]), ...(m[4] ? { start: Number(m[4]) * 60 } : { end: DAY + Number(m[5]) * 60 }) });
    m = CELL_AFTER.exec(cells[i]);
    if (m) marks.cells.push({ label, after: DAY + Number(m[1] ?? m[3]) * 60 + Number(m[2] ?? m[4]) });
  });
  return marks.ends || marks.starts || marks.cells.length ? marks : null;
}

// ---- 2. 1 日ずつ決める ----

const COLUMN_CLOSE = /^([A-Z](?:[、・][A-Z])*)については翌(\d{1,2}):(\d{2})閉店となります$/;
const SPAN_HOURS = /^営業時間:(\d{1,2})月(\d{1,2})日~(\d{1,2})月(\d{1,2})日まで(\d{1,2})時~翌(\d{1,2})時の営業となります$/;
const ALL_DAY_PATTERN = /^[A-Z]は24時間営業\((\d{1,2})\/(\d{1,2})は翌\d{1,2}:\d{2}閉店です\)$/;
const PLAN_WORDS = /フリータイム|パック|まふ|ZERO|小中学生|朝うた/;
const hoursTalk = (text) => /営業|開店|閉店|まで|から|OPEN|CLOSE|オープン/i.test(text) && /\d時(?!間)|\d:\d{2}|24時間|24h/i.test(text)
  && !(PLAN_WORDS.test(text) && !/営業|開店|閉店|OPEN|CLOSE|オープン/i.test(text));
// 営業時間が変わる・日によって違うという文。「当面の間、営業時間を短縮しております」のように、いつ・何時までかが書いてないものも含む。
// お知らせ（news）と行の文のどちらかに 1 つでもあれば、時間を広げない
const hoursChange = (text) => flat(text).split(/[。!※]/).some((part) => /営業|開店|閉店|オープン|OPEN|CLOSE/i.test(part) && /短縮|時短|変更|変わ|異な|早め|早ま|繰り?上|営業時間のお知らせ/.test(part));

// 暦の日ごとの「営業時間」の行。月日 → 閉店（分）。日付 7 つに時刻が 7 つそろう週だけ。同じ月日に違う時刻があれば null
export function dailyCloses(shop) {
  const out = new Map();
  for (const notice of shop.notices ?? []) {
    const text = String(notice?.text ?? '').normalize('NFKC').replace(/\s+/g, ' ');
    if (!text.includes('特別料金表カレンダー')) continue;
    for (const [, dates, closes] of text.matchAll(/((?:(?<![\d/])\d{1,2}\/\d{1,2} )+)営業時間 ((?:翌?:?\d[\d:]* )+)/g)) {
      const days = dates.trim().split(' ');
      const values = closes.trim().split(' ').map((clock) => /^翌(\d{1,2}):(\d{2})$/.exec(clock));
      if (days.length !== 7 || values.length !== 7) continue;
      days.forEach((day, i) => {
        const key = monthDay(...day.split('/'));
        const value = values[i] ? DAY + Number(values[i][1]) * 60 + Number(values[i][2]) : null;
        out.set(key, out.has(key) && out.get(key) !== value ? null : value);
      });
    }
  }
  return out;
}

// 行の文を、使う文と、知らない営業時間の文に分ける
function readSentences(texts) {
  const out = { columns: [], spans: [], exceptions: new Set(), other: false };
  for (const text of new Set(texts.map((item) => flat(item).replace(/^※/, '').replace(/。$/, '')))) {
    let m;
    if ((m = COLUMN_CLOSE.exec(text))) out.columns.push({ labels: m[1].split(/[、・]/), close: DAY + Number(m[2]) * 60 + Number(m[3]) });
    else if ((m = SPAN_HOURS.exec(text))) out.spans.push({ from: monthDay(m[1], m[2]), to: monthDay(m[3], m[4]), open: Number(m[5]) * 60, close: DAY + Number(m[6]) * 60 });
    else if ((m = ALL_DAY_PATTERN.exec(text))) out.exceptions.add(monthDay(m[1], m[2]));
    else if (hoursTalk(text)) out.other = true;
  }
  return out;
}

// 行に付いた印 settle（maneki.mjs の rowFromCalendar・rowFromReadableCopy が付ける。出力には残さない）から、"?" の帯を日ごとに決める。
// settle: { rows: { regular, solo }（昼通常・夜通常の行。marks を持つことがある）, texts（表と暦の、行に属さない文）, blanks（夜の 2 つの終わり { from, to, tag }） }
export function settleTimes(row, shop) {
  const { settle, ...out } = row;
  if (!settle || out.status !== 'priced' || out.hours) return out;
  const said = readSentences(settle.texts);
  if (said.other || [...settle.texts, ...(shop.news ?? []).map((notice) => notice?.text)].some(hoursChange)) return out;
  const closes = dailyCloses(shop);
  // 日付 → 暦のパターン（表のある日だけ）
  const labelOf = new Map();
  for (const period of out.schedule.regular.periods) {
    const label = /^パターン([A-Z])$/.exec(period.label ?? '')?.[1];
    if (label && period.from && period.to) for (let date = period.from; date <= period.to; date = addDays(date, 1)) labelOf.set(date, label);
  }
  const dated = new Map(); // 月日 → 日付
  for (const date of labelOf.keys()) dated.set(date.slice(5), date);
  const spans = said.spans.map((span) => ({ ...span, from: dated.get(span.from), to: dated.get(span.to) }));
  if (spans.some((span) => !span.from || !span.to || span.from > span.to)) return out;

  // その日の "?" の帯 band をどうするか: 'price'（隣の帯の金額が続く）・'none'（時間帯に入らない）・'?'。文が無ければ何も入れない
  function votes({ date, label, group, from, to, first, marks, blanks }) {
    const list = [];
    const ends = [...(marks?.ends ? [marks.ends] : []), ...blanks].filter((item) => group === '夜' && item.from === from && item.to === to);
    if (ends.length) {
      const until = (close) => list.push(close === from ? 'none' : close === to ? 'price' : '?');
      const daily = closes.get(date.slice(5));
      if (daily !== undefined) until(daily ?? NaN);
      for (const span of spans) if (span.from <= date && date <= span.to) until(span.open <= first ? span.close : NaN);
      const day = weekday(date);
      for (const { tag } of ends) {
        if (tag === '日~木|金・土' && day >= 5) list.push(isHoliday(date) || isHoliday(addDays(date, 1)) ? '?' : 'price');
        if (tag === '平日|土日祝' && (day === 0 || day === 6 || isHoliday(date))) list.push('price');
      }
      if (said.exceptions.has(date.slice(5))) list.push('?');
    }
    if (group === '昼' && marks?.starts?.get(label) === from && [...marks.starts.values()].includes(to)) list.push('price');
    for (const cell of marks?.cells ?? []) {
      if (cell.label !== label) continue;
      if (cell.after !== undefined) {
        // 暦の題の文の列と、時刻の付いたマスの列が、全部同じこと
        const named = marks.cells.filter((item) => item.after === to).map((item) => item.label).sort().join();
        if (group === '夜' && cell.after === to && said.columns.length === 1 && said.columns[0].close === to && [...said.columns[0].labels].sort().join() === named) list.push('price');
        continue;
      }
      if (!(cell.start !== undefined ? group === '昼' && cell.start === to : group === '夜' && cell.end === from)) continue;
      if (cell.days === null) list.push(weekday(date) !== 5 ? 'price' : isHoliday(date) ? '?' : 'none');
      // 書かれた日が、どれも暦のその列の日であること
      else if (cell.days.some((day) => labelOf.get(dated.get(day)) !== label)) list.push('?');
      else list.push(cell.days.includes(date.slice(5)) !== cell.except ? 'none' : 'price');
    }
    return list;
  }

  const tables = [...out.tables];
  const made = new Map();
  const schedule = {};
  for (const [name, part] of Object.entries(out.schedule)) {
    const rows = settle.rows[name] ?? [];
    const periods = [];
    for (const period of part.periods) {
      const label = /^パターン([A-Z])$/.exec(period.label ?? '')?.[1];
      if (!Number.isInteger(period.table) || !label || !period.from || !period.to || dayNumber(period.to) - dayNumber(period.from) > 400) { periods.push(period); continue; }
      const table = out.tables[period.table];
      const blanks = blankBands(table);
      const first = Math.min(...table.bands.map((band) => minutes(band.from)));
      let last = null;
      for (let date = period.from; date <= period.to; date = addDays(date, 1)) {
        const choice = blanks.map(({ at, group }) => {
          const marks = rows.filter((item) => item.group === group).map((item) => item.marks).filter(Boolean);
          const list = votes({ date, label, group, from: minutes(table.bands[at].from), to: minutes(table.bands[at].to), first, marks: marks.length === 1 ? marks[0] : null, blanks: settle.blanks ?? [] });
          return new Set(list).size === 1 ? list[0] : '?';
        });
        const key = `${period.table} ${choice.join()}`;
        if (!made.has(key)) made.set(key, choice.every((item) => item === '?') ? period.table : tables.push(settled(table, blanks, choice)) - 1);
        if (last?.table === made.get(key)) last.to = date;
        else periods.push(last = { ...period, from: date, to: date, table: made.get(key) });
      }
    }
    schedule[name] = { ...part, periods };
  }
  if ([...made].every(([key, at]) => key.startsWith(`${at} `))) return out;
  const unique = dedupeTables(tables);
  const origin = new Map([...made].map(([key, at]) => [unique.index[at], Number(key.split(' ')[0])]).reverse());
  const spots = Object.values(schedule).flatMap((part) => [part.base, ...part.periods.map((period) => period.table)]).filter(Number.isInteger).map((at) => unique.index[at]);
  const kept = [...new Set(spots)].sort((a, b) => (origin.get(a) ?? a) - (origin.get(b) ?? b) || a - b);
  const place = (at) => (Number.isInteger(at) ? kept.indexOf(unique.index[at]) : at);
  for (const part of Object.values(schedule)) {
    part.base = place(part.base);
    part.periods = part.periods.map((period) => ({ ...period, table: place(period.table) }));
  }
  return { ...out, tables: kept.map((at) => unique.tables[at]), schedule };
}

const isBlank = (plan) => plan.rows.every((row) => row.prices.every((price) => price === '?'));
const plansOf = (table, at) => table.plans.filter((plan) => plan.band === at);
// 金額の決まらない帯のうち、続きの帯（昼は後ろ、夜は前。同じ昼・夜で、時刻がつながり、金額が 1 つ以上決まる）があるもの
function blankBands(table) {
  return table.bands.flatMap((band, at) => {
    const own = plansOf(table, at);
    if (own.length !== 1 || !isBlank(own[0])) return [];
    const { group } = own[0];
    const near = group === '昼' ? at + 1 : at - 1;
    const donor = table.bands[near] && plansOf(table, near);
    const joined = donor?.length === 1 && donor[0].group === group && (group === '昼' ? table.bands[near].from === band.to : table.bands[near].to === band.from);
    return joined && donor[0].rows.some((row) => Number.isInteger(row.prices[0])) ? [{ at, near, group }] : [];
  });
}
// 決めた帯を、続きの帯に足す（price）か外す（none）
function settled(table, blanks, choice) {
  const bands = table.bands.map((band) => ({ ...band }));
  const gone = new Set();
  blanks.forEach(({ at, near, group }, i) => {
    if (choice[i] === '?') return;
    gone.add(at);
    if (choice[i] === 'price') bands[near][group === '昼' ? 'from' : 'to'] = bands[at][group === '昼' ? 'from' : 'to'];
  });
  const order = bands.map((_, at) => at).filter((at) => !gone.has(at));
  return {
    ...table,
    bands: order.map((at) => bands[at]),
    plans: table.plans.filter((plan) => !gone.has(plan.band)).map((plan) => ({ ...plan, band: order.indexOf(plan.band), rows: structuredClone(plan.rows) })),
  };
}

// ---- 3. 休業日の分だけ見出しの足りない週 ----

// 暦の文 text（文字の間の空白は 1 つ）。日付が 7 つで、見出しが、休業と書かれた日の数だけ足りず、残りが全部同じ字の週に、休業日の分の見出しを補う。
// closed は休業日の文か確かめる正規表現。{ text, days（補った週の休業日「1/1」。使う側がその日を "?" にする） } か null
export function closedInWeek(text, closed) {
  const at = text.indexOf('※');
  if (at < 0) return null;
  const off = new Set(text.slice(at).split(/(?=※)/).map((part) => flat(part).replace(/^※/, '').replace(/。$/, ''))
    .filter((part) => closed.test(part)).map((part) => /^(\d{1,2})月(\d{1,2})日/.exec(part)).filter(Boolean).map((m) => `${Number(m[1])}/${Number(m[2])}`));
  if (!off.size) return null;
  const days = [];
  const body = text.slice(0, at).replace(/((?:(?<![\d/])\d{1,2}\/\d{1,2} )+)((?:[A-Z] )+)(?=\d{1,2}\/\d{1,2} |日 月 火 |$)/g, (all, dates, labels) => {
    const [week, letters] = [dates, labels].map((part) => part.trim().split(' '));
    const own = week.filter((date) => off.has(date));
    if (week.length !== 7 || !own.length || letters.length !== 7 - own.length || new Set(letters).size !== 1) return all;
    days.push(...own);
    return `${dates}${week.map(() => letters[0]).join(' ')} `;
  });
  return days.length ? { text: body + text.slice(at), days } : null;
}
