// 確認日時だけを進めて変換し直した 2 つの行が、「取った日が期間に入った・出た」ことで説明できるかを見る（v3_others.test.mjs で使う）。
// 元データの中身は同じなので、金額そのものは変わらない。変わってよいのは、どの日にどの表を当てるか（または "?" にするか）と、不明の理由だけ
import * as L from '../../../scripts/v3/lib.mjs';
import { endedAsUnknown } from './bigecho/shift_checks.mjs';

const DAYS = 365;
// 金額が決まらない店の理由のうち、取った日と告知の期間の前後だけで入れ替わるもの
const NOTICE_REASONS = new Set(['contact_only', 'notice_unclear', 'period_no_table', 'period_undatable']);
const PERIOD_REASONS = new Set(['period_no_table', 'period_undatable']);
// 日に依らない金額と条件の欄
const FLAT = ['price_hint', 'fees', 'fee_overlap', 'order_requirements', 'min_stay', 'drink_bar', 'customers'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// その日に当たる表の中身の並び（"?" は空、期間の決まらない 2 つの表は両方）
function tablesOn(row, part, date) {
  const { base, periods } = row.schedule[part];
  const period = periods.find((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to));
  return [period ? period.table : base].flat().filter((n) => n !== '?').map((n) => JSON.stringify(row.tables[n]));
}

// 説明できないときの理由（文字列）。説明できれば null。day は進めた後のいちばん新しい確認日（日の番号）。
// opened: 不明 → 数字あり になってよいと、呼ぶ側が別に確かめた店（期間が終わって、もともと読めない表が残った unreadable も）
export function unexplained(before, after, day, { opened = false } = {}) {
  if (!before || !after) return '行・本体が無い';
  if (after.reason === 'conversion_error' && before.reason !== 'conversion_error') return '変換の失敗';
  if (before.status !== 'priced' && after.status !== 'priced') {
    if (!same(before.price_hint, after.price_hint)) return '目安の金額が違う';
    // 期間に入った・出た店は、表の読めなさ（unreadable）と期間の理由が入れ替わる。閉店・未収集は入れ替わらない
    const reasons = [before.reason, after.reason];
    return before.reason === after.reason || reasons.every((r) => NOTICE_REASONS.has(r))
      || ((opened || reasons.some((r) => PERIOD_REASONS.has(r))) && reasons.includes('unreadable')) ? null : '不明の理由';
  }
  if (after.status !== 'priced') return PERIOD_REASONS.has(after.reason) || endedAsUnknown(before, after, day) ? null : '金額が消えた';
  if (before.status !== 'priced') return PERIOD_REASONS.has(before.reason) || opened ? null : '金額が現れた';
  const flat = FLAT.find((key) => !same(before[key], after[key]));
  if (flat) return `${flat} が違う`;
  // 1 名様の予定は、通常の表に戻ると無くなる店がある（日付つきの表の間だけ「1 名様は店舗へ」の "?"。be-0865）。1 名様の金額が無い側だけ
  const parts = [...new Set([before, after].flatMap((row) => Object.keys(row.schedule)))];
  const empty = (row, part) => !row.schedule[part] || [row.schedule[part].base, ...row.schedule[part].periods.map((p) => p.table)].flat().every((n) => n === '?');
  if (parts.some((part) => [before, after].some((row) => !row.schedule[part]) && ![before, after].every((row) => empty(row, part)))) return '1 名様の表の有無が違う';
  const known = new Set(before.tables.map((table) => JSON.stringify(table)));
  if (after.tables.some((table) => !known.has(JSON.stringify(table)))) return '元の行に無い表';
  for (const part of parts.filter((name) => before.schedule[name] && after.schedule[name])) {
    for (let i = -1; i < DAYS; i += 1) {
      const date = L.fromDayNumber(day + i);
      const [a, b] = [before, after].map((row) => tablesOn(row, part, date));
      if (a.length && b.length && !same(a, b)) return `${date} の表が別の金額`;
    }
  }
  return null;
}
