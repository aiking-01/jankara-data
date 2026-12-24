// まねきねこのパターンの表のうち、一部の時間・一部の日だけが公式の文から決まらない店の読み方（2026-12-24。maneki.mjs・notes.mjs・layouts.mjs が呼ぶ。通信しない）。
//
// 決まり: 決まらない時間・日だけを "?" にし、決まる所の金額はそのまま使う。店の id では分けない。
//   1. 昼通常と夜通常の時間帯が重なる表（昼 11:00〜20:00 と夜 18:00〜翌5:00）: 重なる時間はどちらの料金か書いていないので "?"
//   2. 平日だけ開店が遅い・閉店が早い表: 平日の時間帯を、書かれた時刻で切る。「平日」が祝日・年末年始（12/29〜1/3）を含むかは書いていないので、その日は時間の違う所だけ "?"
//   3. 期間を書いた閉店の時刻: 書かれた日の時間帯を、その時刻で切る

import { eitherWay } from './cell-times.mjs';

const LATE = 1440;
const minutes = (clock) => (/^\d/.test(clock) ? Number(clock.slice(0, -3)) * 60 + Number(clock.slice(-2)) : Infinity);
const norm = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');

// ---- 1. 昼と夜の時間帯の重なり ----

// out は昼通常・夜通常の 2 行（始まりの順）。重なる時間を "?" の行にした 3 行を返す。昼が先に始まって先に終わる、全部の列で同じ時間帯の表だけ。
// ほかの形（列ごとに時間帯が違う・CLOSE で終わる・片方がもう片方に入る）は null（今までどおり読まない）
export function splitOverlap(out) {
  if (out.length !== 2 || out.some((row) => row.parts) || out[0].group !== '昼' || out[1].group !== '夜') return null;
  const [day, night] = out;
  const [from, start, to, end] = [day.window.from, night.window.from, day.window.to, night.window.to].map(minutes);
  if (!(from < start && start < to && to < end && Number.isFinite(end) && end - LATE <= from)) return null;
  return [
    { ...day, window: { from: day.window.from, to: night.window.from } },
    { group: '昼', window: { from: night.window.from, to: day.window.to }, cells: day.cells.map(() => '?') },
    { ...night, window: { from: day.window.to, to: night.window.to } },
  ];
}

// ---- 2. 平日だけの開店・閉店 ----

// 「平日」の日の時間帯を cut（{ open } か { close }。分）で切る決まり（notes.mjs の dayCuts が使う）
const weekdayRule = (cut) => ({
  labels: [],
  at: ({ weekday, holiday, yearEnd }) => (weekday < 1 || weekday > 5 ? null : holiday || yearEnd ? eitherWay(cut) : cut),
});

// 行の名前「昼(平日15時開店)通常」「夜(平日29時閉店)通常」。{ name, weekday } か null
export function weekdaySlotName(text) {
  const m = /^(昼|夜)\(平日(\d{1,2})時(開店|閉店)\)通常$/.exec(text);
  if (!m || (m[1] === '昼') !== (m[3] === '開店')) return null;
  return { name: `${m[1]}通常`, weekday: { [m[3] === '開店' ? 'open' : 'close']: Number(m[2]) * 60 } };
}
// 名前の最後の「通常」が、次の行の名前の文字と重なって描かれ、隠れた文字として外れている行。元の文字 raw（[文字, 左, 上, 右, 下]）の
// 名前のすぐ下に「通常」があるときだけ、つないで読む
export function overlappedSlotName(name, raw) {
  const text = name.map((token) => token.text).join('');
  const last = name.at(-1);
  if (!last || !text.endsWith(')') || !raw.some((token) => norm(token[0]) === '通常' && token[1] > last.left - 15 && token[3] < last.right + 15 && token[2] > last.top && token[2] < last.bottom + 10)) return null;
  return weekdaySlotName(`${text}通常`);
}
// その行の時間帯 window の中の時刻なら決まり。外なら null（行の時刻と合わないので読まない）
export function weekdaySlotRule({ open, close }, window) {
  const at = open ?? close;
  return minutes(window.from) < at && at < minutes(window.to) ? weekdayRule(open === undefined ? { close } : { open }) : null;
}

const WEEKDAY_OPEN = /^※平日は(\d{1,2})時OPENとなります。?$/;
const openOf = (text) => {
  const hour = Number(WEEKDAY_OPEN.exec(text)?.[1] ?? 0);
  return hour >= 5 && hour <= 18 ? hour : null;
};

// 見出しの「時間帯」のすぐ下の「※平日は」「12時OPEN」と、朝うたの行の名前の下の「※平日は未実施」を外す（layouts.mjs。token は [文字, 左, 上, 右, 下]）。
// 表の下に同じ時刻の「※平日は12時OPENとなります」があるときだけ（その文が、平日の時間帯を切る）。{ raw, notes } か null
export function withoutWeekdayHead(raw, head) {
  const cx = (token) => (token[1] + token[3]) / 2;
  const cy = (token) => (token[2] + token[4]) / 2;
  const hours = raw.map((token) => (cy(token) > head.y + 40 ? openOf(norm(token[0])) : null)).filter(Boolean);
  if (hours.length !== 1) return null;
  const under = raw.filter((token) => Math.abs(cx(token) - head.timeX) < 20 && cy(token) > head.y && cy(token) < head.y + 20).sort((a, b) => cy(a) - cy(b));
  if (under.map((token) => norm(token[0])).join('') !== `※平日は${hours[0]}時OPEN`) return null;
  const names = raw.filter((token) => Math.abs(cx(token) - head.nameX) < 25 && cy(token) > head.y + 4).sort((a, b) => cy(a) - cy(b));
  const morning = names.filter((token, i) => norm(token[0]) === '※平日は未実施' && norm(names[i - 1]?.[0]) === '朝うた' && cy(token) - cy(names[i - 1]) < 18
    && (!names[i + 1] || cy(names[i + 1]) - cy(token) > 24));
  const drop = new Set([...under, ...morning]);
  return { raw: raw.filter((token) => !drop.has(token)), notes: morning.length ? ['朝うた ※平日は未実施'] : [] };
}

// ---- 2・3. 表の下の文 ----

const DATED_CLOSE = /^※(\d{1,2})月(\d{1,2})日~(\d{1,2})月(\d{1,2})日は翌(\d{1,2})時までの営業です。?$/;
const pad = (n) => String(n).padStart(2, '0');

// 表の下の営業時間の文 → 決まりの並び（notes.mjs の dayNote が使う）。決まった形でなければ null
export function partialRules(text) {
  const hour = openOf(text);
  if (hour) return [weekdayRule({ open: hour * 60 })];
  const m = DATED_CLOSE.exec(text);
  if (!m || Number(m[5]) < 1 || Number(m[5]) > 12) return null;
  const [first, last] = [`${pad(m[1])}-${pad(m[2])}`, `${pad(m[3])}-${pad(m[4])}`];
  const close = LATE + Number(m[5]) * 60;
  const span = (days) => [first, last].map((md) => days.find((day) => day.date.slice(5) === md)?.date);
  return [{
    labels: [],
    // 期間の両端が暦にあり、表の時間帯の終わりより早い閉店のときだけ。遅い閉店なら、ほかの日の閉店が表の終わりより早いかもしれない
    fits: (days, latestEnd) => { const [from, to] = span(days); return Boolean(from && to && from <= to) && close < latestEnd; },
    at: ({ date }) => { const md = date.slice(5); return (first <= last ? first <= md && md <= last : md >= first || md <= last) ? { close } : null; },
  }];
}
