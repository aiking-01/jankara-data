// まねきねこ: 日付の無い料金表を、季節の時期（policies.json の cautions の幅）をまたいで使わない（maneki.mjs が呼ぶ。通信しない）。
//
// 年末に向けて、期間を書かないまま金額だけを上げた料金表に何度も差し替える店がある（2026-12 の松山大街道など。夜の 30 分が
// 330 → 450 → 500 円）。その表を通常の表（base）にすると、2 月の日にも年末の金額が出る。逆に、季節の前の表を先の年末の日に使うと、
// 安い金額が出る（2026-12-01 の記録で、日付の無い表の 83 店のうち 70 店は、12/26 の夜の金額が後で上がった）。
//   1. 季節の間に差し替わった表: 差し替わった日から、確かめた日の KEEP_DAYS 日後までだけ使う。季節の後もしばらく（TAIL_DAYS）は、
//      年末の表を出し続けている店があるので同じ。それを過ぎても公式が見せていれば通常の表に戻す
//   2. 季節の前からの表: 通常の表のまま、季節の幅の日だけ、確かめた日の KEEP_DAYS 日後までのほかは不明にする
import { addCautionPeriods, dayNumber, fromDayNumber, isDate, jstDate } from '../lib.mjs';

// 確かめた後、その表を使う日数（3 日で一巡するので、次に確かめる日の前日まで）。差し替えは予告なしに起きるので、延ばすほど外れる
// （2026-11〜12 の記録で、後の公式と違った割合は 当日 0/205・1 日後 4/199・2 日後 15/192・3 日後 31/181）
export const KEEP_DAYS = 2;
const LEAD_DAYS = 7; // 季節の始まりより前に差し替わる日数
const TAIL_DAYS = 14; // 季節の後に、季節の表を出し続けることのある日数
// 年末年始の日（schema/v3 の seasons の nenmatsu と同じ）。この間に差し替わったと分かる表のほかは使わない
const NENMATSU = ['12-29', '01-03'];
// PDF の名前が期間の料金表だと言っているもの（「2026年末年始料金」）
const SPECIAL_NAME = /年末|年始|特別料金|期間料金|ゴールデンウ[イィ]ーク|お盆/;
const LABEL = '季節の時期の、日付の無い料金表（確かめた日の前後だけ）';

const yearsAround = (date) => [-1, 0, 1].map((n) => Number(date.slice(0, 4)) + n);
const span = (year, from, to) => [dayNumber(`${year}-${from}`), dayNumber(`${from <= to ? year : year + 1}-${to}`)];
const inside = (day) => ([from, to]) => from <= day && day <= to;

// 確かめた日の前後の年の、季節の幅（重なる幅はまとめる）
function seasonsAround(date, cautions) {
  const out = [];
  for (const [from, to] of yearsAround(date).flatMap((year) => cautions.map((caution) => span(year, caution.from, caution.to))).sort((a, b) => a[0] - b[0])) {
    if (out.length && from <= out.at(-1)[1] + 1) out.at(-1)[1] = Math.max(out.at(-1)[1], to);
    else out.push([from, to]);
  }
  return out;
}

function nameOf(shop) {
  const last = String(shop.pdf ?? '').split('/').pop();
  try {
    return decodeURIComponent(last).normalize('NFKC');
  } catch {
    return last;
  }
}

// days（日の番号）のうち、まだ期間の無い日を、表 table の期間にして足す
function withDays(periods, days, table) {
  const taken = periods.map((period) => [period.from === null ? -Infinity : dayNumber(period.from), period.to === null ? Infinity : dayNumber(period.to)]);
  const made = [];
  for (const day of days.filter((value) => !taken.some(inside(value)))) {
    if (made.length && made.at(-1)[1] === day - 1) made.at(-1)[1] = day;
    else made.push([day, day]);
  }
  return [...periods, ...made.map(([from, to]) => ({ from: fromDayNumber(from), to: fromDayNumber(to), table, label: LABEL }))]
    .sort((a, b) => ((a.from ?? '') < (b.from ?? '') ? -1 : 1));
}

// 使わなくなった表を外して番号を詰める。金額の表が 1 つも残らなければ false
function dropUnused(row) {
  const parts = Object.values(row.schedule);
  const used = [...new Set(parts.flatMap((part) => [part.base, ...part.periods.map((period) => period.table)]).filter(Number.isInteger))].sort((a, b) => a - b);
  row.tables = used.map((at) => row.tables[at]);
  for (const part of parts) {
    if (Number.isInteger(part.base)) part.base = used.indexOf(part.base);
    part.periods = part.periods.map((period) => (Number.isInteger(period.table) ? { ...period, table: used.indexOf(period.table) } : period));
  }
  return used.length > 0;
}

// row: priced の行。base が番号の part を上の 1・2 にする。返す値は行か、{ undatable }（いつの料金か決まらない理由）
export function boundSeasonal(row, shop, readDate, cautions) {
  const parts = Object.values(row.schedule ?? {}).filter((part) => Number.isInteger(part?.base));
  if (row.status !== 'priced' || !parts.length || !isDate(readDate ?? '')) return row;
  const read = dayNumber(readDate);
  const seasons = seasonsAround(readDate, cautions);
  const season = seasons.find(([from, to]) => from - LEAD_DAYS <= read && read <= to + TAIL_DAYS);
  const special = SPECIAL_NAME.test(nameOf(shop));
  if (special && !(season && read <= season[1])) return { undatable: `pdf-name ${nameOf(shop)}` };
  // 差し替わった日。無い・確かめた日より後なら分からないとし、季節の間なら季節の間に差し替わったものとみなす
  const time = Date.parse(shop.last_modified ?? '');
  const written = Number.isFinite(time) ? dayNumber(jstDate(Math.floor(time / 1000))) : null;
  const known = written !== null && written <= read;
  const changed = known ? written : read;
  const seasonal = Boolean(season) && (special || (changed >= season[0] - LEAD_DAYS && changed <= season[1]));
  const closed = yearsAround(readDate).map((year) => span(year, ...NENMATSU)).filter((range) => !(known && inside(changed)(range)));
  const from = special ? Math.max(changed, season[0]) : seasonal ? changed : read;
  // 季節の間に確かめた表を、季節の終わりの先へ延ばさない
  const last = season && read <= season[1] ? Math.min(read + KEEP_DAYS, season[1]) : read + KEEP_DAYS;
  const days = Array.from({ length: Math.max(0, last - from + 1) }, (_, i) => from + i)
    .filter((day) => !closed.some(inside(day)) && (seasonal || seasons.some(inside(day))));
  for (const part of parts) {
    part.periods = withDays(part.periods, days, part.base);
    if (seasonal) part.base = '?';
    else part.periods = addCautionPeriods(part.periods, part.base, cautions.map(({ id }) => id), cautions, readDate);
  }
  return dropUnused(row) ? row : { undatable: 'season-table' };
}
