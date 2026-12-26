// ビッグエコーの記録の日付を進めて読み直す確かめ（v3_bigecho.test.mjs と v3_bigecho_real_*.test.mjs で使う）
import * as Current from '../../../../scripts/web/bigecho.js';
import * as L from '../../../../scripts/v3/lib.mjs';
import * as V from '../../../../scripts/v3/bigecho.mjs';

export const TODAY = '2026-11-30';
export const PREC = L.DEFAULT_PRECEDENCE;
const OPTIONS = { today: TODAY, precedence: PREC };
// 元の記録（進める前）の変換は、同じ店・同じ条件なら 1 回だけ（全店の変換は GitHub の上で 10 秒以上かかる）
const converted = new WeakMap();
function convertOnce(id, shop, options) {
  const key = `${id} ${JSON.stringify(options)}`;
  if (!converted.has(shop)) converted.set(shop, new Map());
  const rows = converted.get(shop);
  if (!rows.has(key)) rows.set(key, V.convertShop(id, shop, options));
  return rows.get(key);
}

// 取った日 day が、店の告知の期間（ref の日を基準に読んだもの）の中か（convertShop の inPeriod と同じ求め方）
export const fetchedInside = (shop, day, ref = day) => {
  const { periods } = V.arrangeAnnouncements(V.collectAnnouncements(shop, ref).items, ref);
  return periods.some((p) => p.from <= day && day <= p.to);
};
// 取った日 day の前日より後に、日付つきの 30 分表の日があるか（convertShop の日付つきの表の使い方と同じ求め方）
export const datedCurrent = (shop, day) => {
  try {
    const week = Current.parseWeekHours(shop.hours);
    const current = (dated) => Boolean(dated?.days && [...dated.days.keys()].some((n) => n >= day - 1));
    const first = V.readDatedTables(shop, day, week);
    if (first && !first.reason) return current(first);
    const { periods } = V.arrangeAnnouncements(V.collectAnnouncements(shop, day).items, day);
    return current(V.readDatedTablesWide(shop, V.datedBaseDay(shop, day), week, periods));
  } catch {
    return false;
  }
};
// 金額の見え方が同じか: どちらも不明の店か、どちらも priced で、取り直した日の前日から 1 年の、どの日も同じ表（または同じ "?"）に当たる店。
// 実データの試験で使う。取った日が年をまたぐと、日付の無い注意（「お盆・特別期間は特別料金」）に付ける "?" の期間の範囲が変わり、
// 期間の終わりの後に古い告知が残っていると、不明の理由（contact_only・notice_unclear など）が変わる。どちらも見える金額は同じ
const PART_DAYS = 365;
export const samePrices = (before, after, day) => {
  if (before.status !== after.status) return false;
  if (before.status !== 'priced') return true;
  const seen = (row, part, date) => {
    const { periods } = row.schedule[part];
    const choice = periods.find((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to))?.table;
    if (Array.isArray(choice)) return choice.map((n) => row.tables[n]);
    const { table } = V.tableFor(row.schedule[part], date);
    return table === null ? null : row.tables[table];
  };
  const parts = Object.keys(before.schedule);
  if (JSON.stringify([parts, before.hours]) !== JSON.stringify([Object.keys(after.schedule), after.hours])) return false;
  for (const part of parts) {
    for (let i = -1; i < PART_DAYS; i += 1) {
      const date = L.fromDayNumber(day + i);
      if (JSON.stringify(seen(before, part, date)) !== JSON.stringify(seen(after, part, date))) return false;
    }
  }
  return true;
};
// 取り直した日 day に日付つきの表の日が全部過ぎた店が、店ごと不明になってよいか。日付つきの表の読み方（datedCurrent）は確かめる相手の変換なので、
// それだけに頼らず、元の行に、取り直した日の前日から先の金額の日（通常の表の日を含む）が 1 日も残っていないことを見る。
// 不明だった店に金額が出る向き・変換の失敗（conversion_error）は、説明がつくとしない
export const endedAsUnknown = (before, after, day) => {
  if (after.status === 'priced' || !['period_no_table', 'period_undatable', 'unreadable'].includes(after.reason)) return false;
  if (before.status !== 'priced') return true;
  return Object.values(before.schedule).every((part) => {
    for (let i = -1; i < PART_DAYS; i += 1) if (V.tableFor(part, L.fromDayNumber(day + i)).reason === null) return false;
    return true;
  });
};
// checked_at だけを days 日進めて、行が変わった店のうち、取った日が期間に入った・出たことで説明できないもの。
// pricesOnly: 注記・不明の理由だけの違いは数えない（日付の決まっていない実データ用。日付の決まった見本では行の全部を比べる）
export function unexplainedShifts(source, days, options, { pricesOnly = false } = {}) {
  const bad = [];
  for (const [id, shop] of Object.entries(source)) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const before = convertOnce(id, shop, options);
    const moved = { ...shop, checked_at: shop.checked_at + days * 86400 };
    const after = V.convertShop(id, moved, options);
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    const say = () => bad.push(`${id} +${days}日: ${before.status}/${before.reason ?? ''} -> ${after.status}/${after.reason ?? ''}`);
    if (after.reason === 'conversion_error') { // 変換の失敗は、どの日に取っても説明がつかない
      if (before.reason !== 'conversion_error') say();
      continue;
    }
    // 変わってよいのは、取り直した日が告知の期間に入った（または出た）ときだけ（期間の中で取った表は通常の表とみなさない）
    // （元の取った日で読んだ期間でも、取り直した日で読んだ期間でも、入った・出たなら説明がつく。時制のある告知の日付を
    // 過ぎてから取った表は period_undatable になる）
    const [day0, day1] = [shop, moved].map((s) => L.dayNumber(L.jstDate(s.checked_at)));
    // 期間の中で取った店は、通常の表を "?"（base_unknown）にして日付つきの表の日だけを出すか、period_no_table にする
    // 期間の料金を店舗に問い合わせと書いた店は、期間の中で contact_only になる
    const baseless = (r) => r.reason === 'contact_only' || r.reason === 'period_no_table' || r.reason === 'period_undatable' || r.schedule?.regular?.base === '?';
    const crossed = (fetchedInside(shop, day0) !== fetchedInside(shop, day1, day0) || fetchedInside(shop, day0) !== fetchedInside(moved, day1))
      && [before, after].some(baseless);
    // 通常の表の無い店は、取った日の前日より後に日付つきの表の日が無くなったら period_no_table（コート・ダジュールと同じ）
    // 表が日付つきの表だけの店（be-1197: 表はどれも 11/27〜12/5）は、日付がすべて過ぎると使える表が無くなり、店ごと不明になる
    // （理由は残りの表しだい: no-slot-table・unreadable-table〔be-1104〕・period_undatable〔be-1177〕）
    const datedEnded = datedCurrent(shop, day0) !== datedCurrent(moved, day1) && endedAsUnknown(before, after, day1);
    if (datedEnded) continue;
    if (pricesOnly && samePrices(before, after, day1)) continue;
    if (!crossed) say();
  }
  return bad;
}

export const DATED_PERIOD = '公式の日付つきの料金表';

// checked_at を n 日進めて読み直したとき、日付つきの表（label が公式の日付つきの料金表）が、元の読みの日付つきの日の外に当たらず、
// 同じ日は同じ表。元の日付つきの日（読み直した日の前日以降）に、通常の表（元と違う金額）を出さない
export function datedShiftProblems(source, shifts) {
  const problems = [];
  const datedDays = (r) => {
    const out = new Map();
    if (r.status !== 'priced') return out;
    for (const p of r.schedule.regular.periods) {
      if (p.label !== DATED_PERIOD || p.table === '?') continue;
      for (let day = L.dayNumber(p.from); day <= L.dayNumber(p.to); day += 1) out.set(L.fromDayNumber(day), JSON.stringify(r.tables[p.table]));
    }
    return out;
  };
  for (const [id, shop] of Object.entries(source)) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const before = convertOnce(id, shop, OPTIONS);
    const days0 = datedDays(before);
    if (!days0.size) continue;
    for (const n of shifts) {
      const moved = { ...shop, checked_at: shop.checked_at + n * 86400 };
      const after = V.convertShop(id, moved, { today: TODAY, precedence: PREC });
      for (const [date, table] of datedDays(after)) {
        if (days0.get(date) !== table) problems.push(`${id} +${n}日: ${date} に元の読みと違う日付つきの表`);
      }
      if (after.status !== 'priced') continue;
      const ref = L.jstDate(moved.checked_at);
      for (const [date, table] of days0) {
        if (date < L.addDays(ref, -1)) continue;
        const { table: index } = V.tableFor(after.schedule.regular, date);
        const inPeriod = after.schedule.regular.periods.some((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to));
        if (index !== null && !inPeriod && JSON.stringify(after.tables[index]) !== table) problems.push(`${id} +${n}日: ${date}（日付つきの表の日）に通常の表`);
      }
    }
  }
  return problems;
}

// ---- content_at（料金の内容が最後に変わった日時）で日付つきの表の年を決める ----
// ページが変わらないまま checked_at だけ進んだ記録（content_at は元の取った日のまま）で、日付つきの表が翌年の同じ月日に当たらない
export function staleShiftProblems(source, shifts, move = (shop, n) => ({ ...shop, content_at: shop.checked_at, checked_at: shop.checked_at + n * 86400 })) {
  const problems = [];
  let shops = 0;
  const parts = (row) => [row.schedule.regular, ...(row.schedule.solo ? [row.schedule.solo] : [])];
  for (const [id, shop] of Object.entries(source)) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const before = convertOnce(id, shop, OPTIONS);
    if (before.status !== 'priced') continue;
    const dated = new Set();
    for (const p of before.schedule.regular.periods) {
      if (p.label !== DATED_PERIOD || p.table === '?') continue;
      for (let day = L.dayNumber(p.from); day <= L.dayNumber(p.to); day += 1) dated.add(L.fromDayNumber(day));
    }
    if (!dated.size) continue;
    shops += 1;
    for (const n of shifts) {
      const moved = move(shop, n);
      const after = V.convertShop(id, moved, { today: TODAY, precedence: PREC });
      if (after.status !== 'priced') continue; // 店ごと不明
      for (const p of after.schedule.regular.periods) {
        if (p.label !== DATED_PERIOD || p.table === '?') continue;
        for (let day = L.dayNumber(p.from); day <= L.dayNumber(p.to); day += 1) {
          if (!dated.has(L.fromDayNumber(day))) problems.push(`${id} +${n}日: ${L.fromDayNumber(day)} に日付つきの表`);
        }
      }
      // 書いてあった月日の翌年の日に、日付つきの表を使わない（不明か期間 "?"。通常の表 base は日付つきの表の決まりの外なので数えない。
      // 例: be-1193 は +200 日で「期間の外で取った表」になり、base が翌年の日に当たる。期間の中で取った表かは checked_at で決める）
      for (const date of dated) {
        const next = `${Number(date.slice(0, 4)) + 1}${date.slice(4)}`;
        if (!L.isDate(next)) continue;
        for (const part of parts(after)) {
          const { table } = V.tableFor(part, next);
          if (table !== null && table !== part.base) problems.push(`${id} +${n}日: 翌年の ${next} に日付つきの表`);
        }
      }
    }
  }
  return { shops, problems };
}

// ---- dated_since（表ごとの、その見出しと日付を最初に見た日時。IMUTATE2-03） ----
// ほかの表・金額・お知らせが変わって content_at が進んでも、同じ見出しと日付の表は最初に見た日を基準にする
export const keepDatedSince = (shop, n) => {
  const later = shop.checked_at + n * 86400;
  const since = Object.fromEntries((shop.sections ?? []).filter(V.isDatedSlotSection).map((section) => [V.datedSectionKey(section), shop.checked_at]));
  return { ...shop, checked_at: later, content_at: later, dated_since: since };
};
export const changedElsewhere = (shop, n) => ({ ...shop, checked_at: shop.checked_at + n * 86400, content_at: shop.checked_at + n * 86400 });
