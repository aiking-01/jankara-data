// 確認日時だけを進めて変換し直した 2 つの行が、「取った日が期間に入った・出た」ことで説明できるかを見る（v3_others.test.mjs で使う）。
// 元データの中身は同じなので、金額そのものは変わらない。変わってよいのは、どの日にどの表を当てるか（または "?" にするか）と、不明の理由だけ
import * as L from '../../../scripts/v3/lib.mjs';
import { endedAsUnknown } from './bigecho/shift_checks.mjs';

const DAYS = 365;
// "?" と金額の入れ替わりを見る日数。これより先は、告知の年の読み直しで期間が動くことがある
const NEAR_DAYS = 90;
// 金額が決まらない店の理由のうち、取った日と告知の期間の前後だけで入れ替わるもの
const NOTICE_REASONS = new Set(['contact_only', 'notice_unclear', 'period_no_table', 'period_undatable']);
const PERIOD_REASONS = new Set(['period_no_table', 'period_undatable']);
// 日に依らない金額と条件の欄
const FLAT = ['price_hint', 'fees', 'fee_overlap', 'order_requirements', 'min_stay', 'drink_bar', 'customers', 'hours'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// その日に当たる表の中身の並び（"?" は空、期間の決まらない 2 つの表は両方）
function tablesOn(row, part, date) {
  const { base, periods } = row.schedule[part];
  const period = periods.find((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to));
  return [period ? period.table : base].flat().filter((n) => n !== '?').map((n) => JSON.stringify(row.tables[n]));
}

// その店の確認日（shopDay）が、前後の行に見える期間（日付つきの表・"?" の日・告知）の境目をまたいだか。期間が 1 つも見えない行どうしは true
// （まねきねこ以外の、表の無い不明の行には期間が載らない）。変換が確認日で切った所（ジャンカラの「取得した日より前…」の終わり）は境目に数えない。
// 終わった告知を翌年の期間と読み直すのは、確認日が期間から半年離れた日
const HALF_YEAR = 365 / 2;
function crossed(rows, shopDay) {
  const spans = rows.flatMap((row) => [...Object.values(row.schedule ?? {}).flatMap((part) => part.periods), ...(row.notices ?? [])]).filter(({ from, to }) => from || to);
  const cuts = new Set(spans.filter(({ label, to }) => to && label?.includes('取得した日より前')).map(({ to }) => L.dayNumber(to) + 1));
  const near = (date, shift) => {
    const day = date ? L.dayNumber(date) + shift : null;
    return day !== null && !cuts.has(day) && (Math.abs(day - shopDay) <= 1 || Math.abs(Math.abs(day - shopDay) - HALF_YEAR) <= 3);
  };
  return !spans.length || spans.some(({ from, to }) => near(from, 0) || near(to, 1));
}
// day が、前の行の、その日に始まった（か続いている）期間の中か。期間は、金額の決まらない予定か告知
function entered(row, day) {
  const spans = [...Object.values(row.schedule).flatMap((part) => part.periods.filter((p) => [p.table].flat().includes('?'))), ...(row.notices ?? [])];
  return spans.some(({ from, to }) => from && L.dayNumber(from) <= day && (!to || day <= L.dayNumber(to) + 1));
}

// まねきねこの、季節の間に日付の無い表を使う日（確かめた日の 2 日後まで。POLICIES 4.2）。確認日が進むと、この前後の日だけ "?" と入れ替わる
const seasonal = (row, part) => row.schedule[part].periods.some((p) => p.label?.startsWith('季節の'));

// 季節の後もしばらく（POLICIES 4.2。14 日）同じ表が出ていた店は、その表が通常の表に戻る。境目は行の期間に出ない
function seasonOver(before, after, part) {
  const [a, b] = [before.schedule[part], after.schedule[part]];
  if (a?.base !== '?' || !b || b.base === '?') return false;
  const used = a.periods.filter((p) => p.label?.startsWith('季節の') && p.table !== '?').flatMap((p) => [p.table].flat()).map((n) => JSON.stringify(before.tables[n]));
  return [b.base].flat().every((n) => used.includes(JSON.stringify(after.tables[n])));
}

// 説明できないときの理由（文字列）。説明できれば null。day は進めた後のいちばん新しい確認日（日の番号）。
// shopDay は進めた後のその店の確認日（無ければ day）。opened: 不明 → 数字あり になってよいと、呼ぶ側が別に確かめた店（期間が終わって、もともと読めない表が残った unreadable も）
export function unexplained(before, after, day, { opened = false, shopDay = day } = {}) {
  if (!before || !after) return '行・本体が無い';
  if (after.reason === 'conversion_error' && before.reason !== 'conversion_error') return '変換の失敗';
  if (before.status !== 'priced' && after.status !== 'priced') {
    if (!same(before.price_hint, after.price_hint)) return '目安の金額が違う';
    // 期間に入った・出た店は、表の読めなさ（unreadable）と期間の理由が入れ替わる。閉店・未収集は入れ替わらない
    const reasons = [before.reason, after.reason];
    return before.reason === after.reason || reasons.every((r) => NOTICE_REASONS.has(r))
      || ((opened || reasons.some((r) => PERIOD_REASONS.has(r))) && reasons.includes('unreadable')) ? null : '不明の理由';
  }
  if (after.status !== 'priced') {
    // 期間に入って「店舗に問い合わせ」になる店は、確認日が前の行の期間の中に入ったときだけ
    const asked = ['contact_only', 'notice_unclear'].includes(after.reason) && entered(before, shopDay);
    return (PERIOD_REASONS.has(after.reason) && crossed([before, after], shopDay)) || asked || endedAsUnknown(before, after, day) ? null : '金額が消えた';
  }
  if (before.status !== 'priced') return (PERIOD_REASONS.has(before.reason) && crossed([before, after], shopDay)) || opened ? null : '金額が現れた';
  const flat = FLAT.find((key) => !same(before[key], after[key]));
  if (flat) return `${flat} が違う`;
  // 1 名様の予定は、通常の表に戻ると無くなる店がある（日付つきの表の間だけ「1 名様は店舗へ」の "?"。be-0865）。1 名様の金額が無い側だけ
  const parts = [...new Set([before, after].flatMap((row) => Object.keys(row.schedule)))];
  const empty = (row, part) => !row.schedule[part] || [row.schedule[part].base, ...row.schedule[part].periods.map((p) => p.table)].flat().every((n) => n === '?');
  if (parts.some((part) => [before, after].some((row) => !row.schedule[part]) && ![before, after].every((row) => empty(row, part)))) return '1 名様の表の有無が違う';
  if (parts.some((part) => (before.schedule[part]?.base === '?') !== (after.schedule[part]?.base === '?') && !seasonOver(before, after, part)) && !crossed([before, after], shopDay)) return '通常の表が理由なく変わった';
  const known = new Set(before.tables.map((table) => JSON.stringify(table)));
  // 期間を出て通常の表が "?" から決まった店は、その表だけが加わる
  const opens = new Set(parts.filter((part) => before.schedule[part]?.base === '?').flatMap((part) => [after.schedule[part]?.base].flat()));
  if (after.tables.some((table, n) => !known.has(JSON.stringify(table)) && !opens.has(n))) return '元の行に無い表';
  for (const part of parts.filter((name) => before.schedule[name] && after.schedule[name])) {
    // 通常の表が前後とも決まっている店・前後とも "?" の店。後のほうは、確認日より前の日は見ない
    const [open, shut] = [before, after].map((row) => row.schedule[part].base === '?');
    const settled = open === shut;
    for (let i = -1; i < DAYS; i += 1) {
      const date = L.fromDayNumber(day + i);
      const [a, b] = [before, after].map((row) => tablesOn(row, part, date));
      if (a.length && b.length && !same(a, b)) return `${date} の表が別の金額`;
      const rolling = Math.abs(day + i - shopDay) <= 2 && [before, after].some((row) => seasonal(row, part));
      if (settled && i <= NEAR_DAYS && (!open || day + i >= shopDay) && !rolling && !a.length !== !b.length) return `${date} の "?" と金額が入れ替わった`;
    }
  }
  return null;
}
