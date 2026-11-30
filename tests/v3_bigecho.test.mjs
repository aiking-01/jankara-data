// ビッグエコーの v3 変換（scripts/v3/bigecho.mjs）。tests/fixtures/v3/bigecho の固定の見本だけを読む（公式には行かない）。
// 実行: node --test tests/v3_bigecho.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Current from '../scripts/web/bigecho.js';
import * as Frozen from './fixtures/v3/bigecho/bigecho_v2_frozen.mjs';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { shops } = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/shops.json', import.meta.url), 'utf8'));
const TODAY = '2026-11-30';
const rows = new Map(V.convertAll({ shops }, { today: TODAY }).map((row) => [row.id, row]));
const row = (id) => rows.get(id);
const periodsOf = (r, part = 'regular') => r.schedule[part].periods.map((p) => [p.from, p.to, p.table]);
// 日本時間のその日の正午（UNIX 秒）
const noonOf = (date) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 3, 0, 0) / 1000;
// 見本の店の写しに、告知とページを取った日を付けた店
const withNotice = (notice, fetched, base = 'be-0117', extra = {}) => ({
  ...structuredClone(shops[base]), notice, price_notes: [], checked_at: noonOf(fetched), ...extra,
});
const convert = (shop, today = TODAY) => V.convertShop('be-test', shop, { today });

// ---- v2 を変えない（06 §3） ----

const DATES = ['2026-11-30', '2026-12-15', '2027-01-10', '2027-06-01'];
const v2 = (module, shop, today) => JSON.stringify(module.convertBigEcho(shop.sections, shop.hours,
  { notice: shop.notice, priceNotes: shop.price_notes, today }));

test('v2 の変換の出力は、凍結した写し（変更前の scripts/web/bigecho.js）とバイト単位で同じ（見本の全店 × 4 日）', () => {
  for (const [id, shop] of Object.entries(shops)) {
    for (const today of DATES) assert.equal(v2(Current, shop, today), v2(Frozen, shop, today), `${id} ${today}`);
  }
});

test('v2 の出力は、今の元データの全店でも凍結した写しとバイト単位で同じ（convert.mjs が書く build/bigecho.json と同じ中身）', (t) => {
  const path = join(ROOT, 'source', 'chain_prices.json');
  if (!existsSync(path)) return t.skip('source/chain_prices.json がない');
  const source = JSON.parse(readFileSync(path, 'utf8'));
  for (const today of DATES) {
    const build = (module) => JSON.stringify(Object.entries(source.shops).map(([id, shop]) => [id, v2(module, shop, today)]));
    assert.equal(build(Current), build(Frozen), today);
  }
});

test('v2 のまま（オプションなし）の読み方は変わらない: 期間の告知で店ごと外し、飲み物の条件違いのプランを落とす', () => {
  assert.equal(Current.convertBigEcho(shops['be-0321'].sections, shops['be-0321'].hours,
    { notice: shops['be-0321'].notice, priceNotes: shops['be-0321'].price_notes, today: TODAY }).reason, 'special-period');
  const shop = shops['be-0408'];
  const names = (result) => result.regular.flatMap((table) => table.plans).filter((plan) => plan.name === 'フリータイム').length;
  const v2result = Current.convertBigEcho(shop.sections, shop.hours, { notice: shop.notice, priceNotes: shop.price_notes, today: TODAY });
  const kept = Current.convertBigEcho(shop.sections, shop.hours,
    { notice: shop.notice, priceNotes: shop.price_notes, today: TODAY, keepAmbiguous: true });
  assert.ok(names(kept) > names(v2result));
});

// ---- 年の決め方（R6） ----

test('時制: 過去形と未来形', () => {
  assert.equal(V.tenseOf('5/7(木)より、料金の改定をいたしました'), 'past');
  assert.equal(V.tenseOf('12/1より料金を改定いたします'), 'future');
  assert.equal(V.tenseOf('12/1~1/3は年末年始料金となります'), null);
  assert.equal(V.tenseOf('11/27より年末年始料金で営業させて頂いております'), null);
});

test('過去形の「5/7 より改定をいたしました」は、直近の過去（2026-05-07）。2027-05-07 とは読まない（be-1116）', () => {
  const [item] = Current.periodItems('5/7(木)より、料金の改定をいたしました', true);
  const ref = L.dayNumber('2026-11-30');
  const [from, to] = V.resolveItem(item, ref, V.tenseOf('5/7(木)より、料金の改定をいたしました'));
  assert.equal(L.fromDayNumber(from), '2026-05-07');
  assert.equal(to, Infinity);
  // 時制が無いと、一番近い回（v2 の読み方）。未来形なら直近の未来
  assert.equal(L.fromDayNumber(V.resolveItem(item, ref, null)[0]), '2027-05-07');
  assert.equal(L.fromDayNumber(V.resolveItem(item, ref, 'future')[0]), '2027-05-07');
});

test('年のない期間は、取った日に一番近い回。年をまたぐ', () => {
  const [item] = Current.periodItems('11/27~1/3は年末年始料金となります', true);
  const [from, to] = V.resolveItem(item, L.dayNumber('2026-11-30'), null);
  assert.deepEqual([L.fromDayNumber(from), L.fromDayNumber(to)], ['2026-11-27', '2027-01-03']);
  const [late] = V.resolveItem(item, L.dayNumber('2027-01-10'), null);
  assert.equal(L.fromDayNumber(late), '2026-11-27');
});

test('日だけの続き（12/4~6,11~13）に月を補う。月は引き継ぎ、日が戻れば翌月', () => {
  assert.equal(V.expandDayLists('12/4~6,11~13,18~20'), '12/4~6,12/11~12/13,12/18~12/20');
  assert.equal(V.expandDayLists('11/27,30,12/1~3,7~10,31~1/3'), '11/27,11/30,12/1~3,12/7~12/10,12/31~1/3');
  assert.equal(V.expandDayLists('12月4日~6日・13日~17日'), '12月4日~6日,12/13~12/17');
  assert.equal(V.expandDayLists('11/28,29'), '11/28,11/29');
  // 日付でない数の並び、桁の続き（1/1~312/4）は触らない
  for (const text of ['1ドリンク,3名様', '12/1~12/3、10名様限定', '料金は1,540円', '10:00~12/4']) assert.equal(V.expandDayLists(text), text, text);
  assert.equal(V.expandDayLists('1/1~312/4~6,11~30'), '1/1~312/4~6,11~30'); // 数字がくっついた「312/4」は読まない
});

// ---- 告知の整理 ----

test('取った日より前に終わった期間は捨てる。重なる・隣り合う期間は 1 つにする', () => {
  const day = (date) => L.dayNumber(date);
  const items = [
    { from: day('2026-11-01'), to: day('2026-11-10'), text: '終わった期間', tense: null },
    { from: day('2026-12-04'), to: day('2026-12-06'), text: 'A', tense: null },
    { from: day('2026-12-07'), to: day('2026-12-10'), text: 'B（隣り合う）', tense: null },
    { from: day('2026-12-09'), to: day('2026-12-12'), text: 'C（重なる）', tense: null },
    { from: day('2027-01-01'), to: day('2027-01-03'), text: 'D', tense: null },
  ];
  const { periods, notices } = V.arrangeAnnouncements(items, day('2026-11-30'));
  assert.deepEqual(periods.map((p) => [L.fromDayNumber(p.from), L.fromDayNumber(p.to)]), [['2026-12-04', '2026-12-12'], ['2027-01-01', '2027-01-03']]);
  assert.equal(notices.length, 4);
});

test('過去形で始まりが取った日以前の終わりのない告知は、期間にしない（取った表に入っている変更）。特別な時期の語があれば期間にする', () => {
  const day = (date) => L.dayNumber(date);
  const past = { from: day('2026-05-07'), to: Infinity, text: '5/7より料金の改定をいたしました', tense: 'past' };
  assert.deepEqual(V.arrangeAnnouncements([past], day('2026-11-30')).periods, []);
  const season = { ...past, text: '11/27より年末年始料金に変更いたしました' };
  assert.equal(V.arrangeAnnouncements([season], day('2026-11-30')).periods.length, 1);
  const future = { from: day('2026-12-07'), to: Infinity, text: '12/7より料金を改定いたします', tense: 'future' };
  assert.equal(V.arrangeAnnouncements([future], day('2026-11-30')).periods.length, 1);
});

// ---- 1 店の変換: 告知と取った日 ----

test('告知の前に取った通常の表: 通常の表（base）と、告知の期間（表は "?"）', () => {
  const r = row('be-0321'); // 2026年12月4日~2027年1月3日まで年末年始料金となります。11/30 に取った
  assert.equal(r.status, 'priced');
  assert.deepEqual(periodsOf(r), [['2026-12-04', '2027-01-03', '?']]);
  assert.equal(r.schedule.regular.periods[0].reason, 'period_unknown');
  assert.equal(r.schedule.regular.base, 0);
  assert.ok(r.notices.some((n) => n.from === '2026-12-04' && n.to === '2027-01-03'));
});

test('期間の中で取った日付のない表は、通常の表とみなさない（R4(b) は採らない）: period_no_table', () => {
  const r = row('be-0077'); // 11月27日から1月3日まで料金変更致します。11/30 に取った
  assert.deepEqual([r.status, r.reason], ['unknown', 'period_no_table']);
  assert.match(r.detail, /fetched 2026-11-30 inside/);
  // 同じ店でも、期間の前に取っていれば通常の表になる
  const before = convert({ ...structuredClone(shops['be-0077']), checked_at: noonOf('2026-11-20') });
  assert.equal(before.status, 'priced');
  assert.deepEqual(periodsOf(before), [['2026-11-27', '2027-01-03', '?']]);
});

test('期間の外で取った表と、期間が終わった後の日付: 告知の期間は終わりの翌日から通常の表に戻る（日付の外は base）', () => {
  const shop = withNotice('2026年12月1日~2026年12月30日まで年末年始料金となります', '2026-11-25');
  const r = convert(shop);
  assert.deepEqual(periodsOf(r), [['2026-12-01', '2026-12-30', '?']]);
  const ok = (date) => V.quotable(r, date).ok;
  assert.equal(ok('2026-11-30'), true);
  assert.equal(ok('2026-12-01'), false);
  assert.equal(ok('2026-12-30'), false);
  assert.equal(ok('2026-12-31'), false); // 12/29〜1/3 は注意する時期（店のデータが通常どおりと言っていない）
  assert.equal(ok('2027-01-04'), true);
});

test('取った日より前に終わった期間は、取った表に関係しない（取った日が期間の外）', () => {
  const r = convert(withNotice('11/10~11/20は特別料金となります', '2026-11-25'));
  assert.equal(r.status, 'priced');
  assert.deepEqual(periodsOf(r), []);
});

test('終わりのない告知（「12月1日より…改定させていただきます」）: 始まりから先は不明、前は通常の表', () => {
  const r = row('be-1330');
  assert.equal(r.status, 'priced');
  assert.deepEqual(periodsOf(r), [['2026-12-01', null, '?']]);
  assert.equal(V.quotable(r, '2026-11-30').ok, true);
  assert.equal(V.quotable(r, '2027-06-01').ok, false);
});

test('過去形の改定告知（be-1116）は期間にしない。通常の表を出す', () => {
  const r = row('be-1116');
  assert.equal(r.status, 'priced');
  assert.deepEqual(periodsOf(r), []);
  assert.ok(r.notices.some((n) => n.from === '2026-05-07' && n.to === null));
});

test('日だけの続き（12/4~6,11~13）も期間にする: 通常の金額を出さない', () => {
  const r = convert(withNotice('12/4~6,11~13は特別料金となります', '2026-11-28'));
  assert.equal(r.status, 'priced');
  assert.deepEqual(periodsOf(r).map(([a, b]) => [a, b]), [['2026-12-04', '2026-12-06'], ['2026-12-11', '2026-12-13']]);
  assert.equal(V.quotable(r, '2026-12-12').ok, false);
  assert.equal(V.quotable(r, '2026-12-08').ok, true);
});

test('告知の日付を読めない店（「年末年始料金期間」だけなど）は unknown（period_undatable）', () => {
  for (const id of ['be-0563', 'be-0944']) {
    assert.deepEqual([row(id).status, row(id).reason], ['unknown', 'period_undatable'], id);
  }
  const r = convert(withNotice('年末年始料金のお知らせ', '2026-11-25'));
  assert.deepEqual([r.status, r.reason], ['unknown', 'period_undatable']);
});

test('日付の付いた表（年末料金の表）しか無く期間の中で取った店は period_no_table。日付つきの表を通常の表に使わない', () => {
  for (const id of ['be-0489', 'be-0602', 'be-1007', 'be-0764', 'be-0810']) {
    assert.deepEqual([row(id).status, row(id).reason], ['unknown', 'period_no_table'], id);
  }
});

test('表が無い・読めない店は、v2 と同じ理由で unknown（unreadable）。営業時間が読めれば hours は残す', () => {
  for (const [id, detail] of [['be-0473', 'no-slot-table'], ['be-0534', 'unreadable-table'], ['be-0600', 'solo-note'],
    ['be-0577', 'no-hours'], ['be-0973', 'overlap'], ['be-0791', 'unreadable-days']]) {
    assert.deepEqual([row(id).status, row(id).reason, row(id).detail], ['unknown', 'unreadable', detail], id);
  }
  assert.ok(row('be-0473').hours?.week);
  assert.equal(row('be-0577').hours, undefined);
});

test('v2 で出ていた店は、v3 でも出る（v3 の方が出る店が多い）', () => {
  const v2ok = Object.entries(shops).filter(([, shop]) => !Frozen.convertBigEcho(shop.sections, shop.hours,
    { notice: shop.notice, priceNotes: shop.price_notes, today: TODAY }).reason).map(([id]) => id);
  assert.ok(v2ok.length >= 20);
  for (const id of v2ok) assert.equal(row(id).status, 'priced', id);
  const priced = [...rows.values()].filter((r) => r.status === 'priced').length;
  assert.ok(priced > v2ok.length);
});

test('出力は today に依存しない（年と期間の判定は取った日で決める）', () => {
  const a = JSON.stringify(V.convertAll({ shops }, { today: '2026-11-30' }));
  assert.equal(JSON.stringify(V.convertAll({ shops }, { today: '2026-12-15' })), a);
  assert.equal(JSON.stringify(V.convertAll({ shops }, { today: '2027-01-10' })), a);
});

// ---- 表の中身 ----

const allPlans = (r) => r.tables.flatMap((table) => table.plans);

test('30 分料金・フリータイム・パック・最終受付・営業時間（be-0117）', () => {
  const r = row('be-0117');
  const [regular, solo] = r.tables;
  assert.deepEqual(regular.bands, [{ from: 'OPEN', to: '18:00' }, { from: '18:00', to: 'CLOSE' }]);
  const day = regular.plans[0];
  assert.deepEqual([day.kind, day.unit, day.band, day.drink], ['unit', 30, 0, 'ドリンクバー付']);
  assert.deepEqual(day.rows.find((x) => x.label === '土日祝').days, ['sat', 'sun', 'hol']);
  assert.deepEqual(day.rows.find((x) => x.label === '平日').days, ['rest']);
  const pack = regular.plans.find((plan) => plan.kind === 'pack');
  assert.deepEqual([pack.name, pack.minutes, pack.last_entry, pack.window], ['3時間パック', 180, '15:00', { from: 'OPEN', to: '19:00' }]);
  const free = regular.plans.find((plan) => plan.name === '深夜フリータイム');
  assert.deepEqual(free.window, { from: '22:00', to: 'CLOSE' });
  assert.equal(free.category, 'free');
  assert.deepEqual(r.hours.week.fri, ['09:00', '29:00']);
  assert.deepEqual(r.hours.week.hol, r.hours.week.sun);
  // 1 名様の表: 1 名様の欄に載るプランだけ置き換え、区分は会員だけ。載らないプランは通常の表を写す
  assert.deepEqual(r.schedule.solo, { base: 1, periods: [] });
  const soloDay = solo.plans[0];
  assert.deepEqual(soloDay.customers ?? solo.customers, ['会員']);
  assert.equal(soloDay.rows.find((x) => x.label === '平日').prices[0], 320);
  assert.equal(soloDay.rows.find((x) => x.label === '土日祝').prices[0], 530);
});

test('飲み物の条件が違うプランはコースで分け、1 ドリンク別は注文の条件にする（金額に足さない）（be-0408）', () => {
  const r = row('be-0408');
  const [regular] = r.tables;
  const units = regular.plans.filter((plan) => plan.kind === 'unit' && plan.band === 0);
  assert.deepEqual(units.map((plan) => plan.course).sort(), ['1ドリンク別', 'ドリンクバー付']);
  const one = units.find((plan) => plan.course === '1ドリンク別');
  assert.deepEqual(one.customers, ['会員', '一般']);
  assert.deepEqual(one.order_requirements, [{ code: 'one_drink', text: '1ドリンク別（ワンドリンクの注文が必要）' }]);
  const bar = units.find((plan) => plan.course === 'ドリンクバー付');
  assert.deepEqual(bar.customers, ['学生会員', '学生']);
  assert.equal(bar.order_requirements, undefined);
  // 同じ名前・同じ窓のフリータイムも、v2 のように落とさずコースで分ける
  const free = regular.plans.filter((plan) => plan.name === 'フリータイム' && plan.window.to === '18:00');
  assert.deepEqual(free.map((plan) => plan.course).sort(), ['1ドリンク別', 'ドリンクバー付']);
  // 1 ドリンク別の 1 名様の料金は、その条件のプランだけを置き換える
  const solo = r.tables[1];
  const soloOne = solo.plans.find((plan) => plan.kind === 'unit' && plan.band === 0 && plan.course === '1ドリンク別');
  assert.deepEqual(soloOne.rows.map((x) => x.prices[0]), [330, 300]);
});

test('学生・シニアだけ飲み物が違うときは drink_for に残す', () => {
  const found = [...rows.values()].filter((r) => r.status === 'priced').flatMap(allPlans).filter((plan) => plan.drink_for);
  assert.ok(found.length > 0);
  for (const plan of found) {
    assert.equal(plan.drink, '1ドリンク別');
    assert.match(plan.order_requirements[0].text, /は/);
    for (const key of Object.keys(plan.drink_for)) assert.ok(['学生会員', '学生', 'シニア'].includes(key));
  }
});

test('祝日の記載がない表は、祝日の行を "?"（不明）で残す。一部の曜日だけの表の残りは、単位料金は "?"、フリータイム・パックは null（be-0613, be-0514）', () => {
  const unit = row('be-0613').tables[0].plans.find((plan) => plan.band === 1);
  assert.deepEqual(unit.rows.find((x) => x.label === '祝').prices, ['?', '?', '?']);
  assert.deepEqual(unit.rows.find((x) => x.days.includes('rest')).prices, ['?', '?', '?']);
  const night = row('be-0514').tables[0].plans.find((plan) => plan.name === 'フリータイム' && plan.window.from === '23:00');
  assert.deepEqual(night.rows.find((x) => x.label === '祝').prices, ['?', '?', '?', '?']);
  assert.deepEqual(night.rows.find((x) => x.days.includes('rest')).prices, [null, null, null, null]);
});

test('v2 の読みで金額がある行は、v3 でも同じ金額（祝日の月曜が「月火水木祝前」の行に取られる v2 の癖を除く）', () => {
  const K = { mon: '月', tue: '火', wed: '水', thu: '木', fri: '金', sat: '土', sun: '日' };
  const pickV2 = (plan, attrs) => {
    const tokens = new Set(attrs.map((a) => (a === 'hol' ? '祝' : a === 'pre_hol' ? '祝前' : K[a])).filter(Boolean));
    const match = (label) => (label.match(/祝前|[月火水木金土日祝]/g) ?? []).some((t) => tokens.has(t)) || label === '全日';
    if (plan.days.length === 1) {
      const only = plan.days[0];
      const hit = only.day === '平日' ? !['土', '日', '祝'].some((t) => tokens.has(t)) : match(only.day);
      return hit ? only : { prices: {} };
    }
    return plan.days.find((r) => r.day !== '平日' && match(r.day)) ?? plan.days.find((r) => r.day === '平日') ?? { prices: {} };
  };
  let compared = 0;
  const differing = new Set();
  for (const [id, shop] of Object.entries(shops)) {
    const old = Frozen.convertBigEcho(shop.sections, shop.hours, { notice: shop.notice, priceNotes: shop.price_notes, today: TODAY });
    if (old.reason) continue;
    const table = row(id).tables[row(id).schedule.regular.base];
    for (const v2table of old.regular) {
      for (const plan of v2table.plans) {
        const found = table.plans.find((p) => p.name === plan.name && (p.kind === 'unit') === (v2table.band === '30分')
          && JSON.stringify(p.kind === 'unit' ? table.bands[p.band] : p.window) === JSON.stringify(L.parseWindow(plan.hours))
          && (p.drink ?? '') === plan.drink);
        assert.ok(found, `${id} ${plan.name} ${plan.hours}`);
        for (const attrs of L.attrCombos()) {
          if (attrs.includes('hol') && attrs.includes('pre_hol')) continue; // 祝日かつ祝前日: 規則（pre_hol が先）の違いだけ
          const want = pickV2(plan, attrs);
          const chosen = L.pickRows(found.rows, attrs, V.PRECEDENCE).chosen[0];
          (found.customers ?? table.customers).forEach((customer, i) => {
            const a = want.prices[customer];
            const b = chosen?.prices[i];
            compared += 1;
            if (a === undefined ? typeof b === 'number' : a !== b) differing.add(`${id}:${plan.name}:${plan.hours}:${attrs}`);
          });
        }
      }
    }
  }
  assert.ok(compared > 5000);
  // 違うのは be-1091 だけ: 「月火水木祝前」の行がある表で、v2 は祝日の月曜に平日の金額を使う。v3 は祝日を曜日より先にする
  assert.deepEqual([...new Set([...differing].map((x) => x.split(':')[0]))], ['be-1091']);
  assert.ok([...differing].every((x) => x.includes('hol') && /mon|tue|wed|thu/.test(x)));
});

// ---- 入力の日に金額を出せる店 ----

test('入力の日ごとに金額を出せる店（見本の店）', () => {
  const priced = [...rows.values()].filter((r) => r.status === 'priced');
  const count = (date, options) => priced.filter((r) => V.quotable(r, date, options).ok).length;
  // 11/30: 期間が始まっていない店だけ。12/15 は年末年始の期間の店が外れる。1/10 は 1/11 までの期間の店が外れる
  assert.equal(count('2026-11-30'), priced.length - priced.filter((r) => r.schedule.regular.periods.some((p) => p.from <= '2026-11-30' && (p.to === null || p.to >= '2026-11-30'))).length);
  assert.ok(count('2026-12-15') < count('2026-11-30'));
  assert.ok(count('2027-01-10') > count('2026-12-15'));
  assert.equal(count('2026-12-15', { people1: true }), count('2026-12-15'));
  const r = row('be-0321');
  assert.deepEqual(['2026-11-30', '2026-12-03', '2026-12-04', '2027-01-03', '2027-01-04'].map((d) => V.quotable(r, d).ok), [true, true, false, false, true]);
  assert.equal(V.quotable(r, '2026-12-10').reason, 'period_unknown');
  assert.equal(V.quotable(row('be-0563'), '2026-11-30').reason, 'period_undatable');
});

// ---- 書き出し ----

test('全店を writeLines で書いて検査に通る。id の順。見出しは str', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3-bigecho-'));
  try {
    const out = join(dir, 'bigecho.jsonl');
    const result = L.writeLines(out, 'bigecho', [...rows.values()], { precedence: V.PRECEDENCE });
    assert.equal(result.count, rows.size);
    const back = L.readLines(out, { name: 'bigecho', precedence: V.PRECEDENCE });
    assert.deepEqual(back.header, { format: 3, id_type: 'str', kind: 'prices', name: 'bigecho', schema: 1 });
    assert.deepEqual(back.rows.map((r) => r.id), [...rows.keys()].sort((a, b) => L.compareIds(a, b)));
    assert.equal(L.checkLines(readFileSync(out, 'utf8'), { name: 'bigecho', precedence: V.PRECEDENCE }).errors.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('コマンド: 元データから build の本体を書き、lib の検査に通る。理由ごとの店数を出す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3-bigecho-cmd-'));
  try {
    const out = join(dir, 'bigecho.jsonl');
    const text = execFileSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'bigecho.mjs'), '--today', TODAY,
      '--source', fileURLToPath(new URL('./fixtures/v3/bigecho/shops.json', import.meta.url)), '--out', out], { encoding: 'utf8' });
    assert.match(text, /bigecho v3: 48 店/);
    assert.match(text, /"priced":31/);
    const check = execFileSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'lib.mjs'), 'check', out], { encoding: 'utf8' });
    assert.match(check, /: ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('壊れた店 1 つで全店を止めない（conversion_error の行にする）', () => {
  const bad = { ...structuredClone(shops['be-0117']), sections: [{ heading: 1, time: {}, title: null, note: null, header: 'x', rows: 7 }] };
  const result = V.convertAll({ shops: { 'be-bad': bad, 'be-0117': shops['be-0117'] } }, { today: TODAY });
  assert.equal(result.length, 2);
  assert.equal(result.find((r) => r.id === 'be-0117').status, 'priced');
  assert.equal(result.find((r) => r.id === 'be-bad').status, 'unknown');
});

// ---- 飲み物（jankara/docs/report/07-drink-display.md §5）----

test('飲み物: 「ドリンクバー付」は drink_bar true・義務なし、「1ドリンク別」は false と one_drink、区分で違う・書いていないものは "?"', () => {
  const seen = { true: 0, false: 0, '?': 0 };
  for (const r of rows.values()) {
    if (r.status !== 'priced') continue;
    assert.deepEqual(L.validateRow(r, { name: 'bigecho', idType: 'str', precedence: V.PRECEDENCE }), [], r.id);
    assert.equal(r.drink_bar, undefined, r.id); // プランごとに書く
    for (const table of r.tables) {
      for (const plan of table.plans) {
        const values = new Set([plan.drink ?? '', ...Object.values(plan.drink_for ?? {})]);
        const codes = (plan.order_requirements ?? []).map((item) => item.code);
        seen[String(plan.drink_bar)] += 1;
        if (plan.drink_bar === true) {
          assert.deepEqual([...values], ['ドリンクバー付'], `${r.id} ${plan.name}`);
          assert.deepEqual(codes, []);
        } else if (plan.drink_bar === false) {
          assert.deepEqual([...values], ['1ドリンク別'], `${r.id} ${plan.name}`);
          assert.deepEqual(codes, ['one_drink']);
        } else {
          assert.equal(plan.drink_bar, '?', `${r.id} ${plan.name}`);
          assert.ok(values.size > 1 || !['ドリンクバー付', '1ドリンク別'].includes([...values][0]), `${r.id} ${plan.name}`);
          assert.equal(codes.length, 1);
          assert.ok(['one_drink', 'unknown'].includes(codes[0]));
        }
      }
    }
  }
  assert.ok(seen.true > 0 && seen.false > 0, JSON.stringify(seen));
});

test('飲み物: 学生だけドリンクバー付のプランは "?"（1 つのプランに区分ごとの値は書けない）、飲み物の書いていないプランは "?" と unknown', () => {
  const table = V.tableFromV2([{ band: '30分', plans: [
    { name: '30分', hours: 'OPEN~19:00', drink: '1ドリンク別', student_drink: 'ドリンクバー付', senior_drink: '', days: [{ day: '全日', prices: { 会員: 300, 学生: 200 } }] },
    { name: '30分', hours: '19:00~CLOSE', drink: '', student_drink: '', senior_drink: '', days: [{ day: '全日', prices: { 会員: 400, 学生: 300 } }] },
  ] }]);
  const [mixed, blank] = table.plans;
  assert.equal(mixed.drink_bar, '?');
  assert.deepEqual(mixed.order_requirements.map((item) => item.code), ['one_drink']);
  assert.equal(blank.drink_bar, '?');
  assert.deepEqual(blank.order_requirements, [{ code: 'unknown', text: '注文の条件は公式の表で確認' }]);
});
