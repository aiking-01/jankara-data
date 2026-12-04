// ビッグエコーの v3 変換（scripts/v3/bigecho.mjs）。tests/fixtures/v3/bigecho の固定の見本だけを読む（公式には行かない）。
// 実行: node --test tests/v3_bigecho.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
// 書き出しの検査に使う優先: ビッグエコーの common の規則は unknown（POLICIES.md 2.2）なので lib の既定（祝日 > 曜日）
const PREC = L.DEFAULT_PRECEDENCE;
// 2026-11-30 の写し（tests/fixtures/v3/policies_fixed.json）にある、前の確定値（祝前 > 祝日 > 曜日。v2 の並べ方）
const FIXED_POLICIES = fileURLToPath(new URL('./fixtures/v3/policies_fixed.json', import.meta.url));
const OLD_PREC = [['pre_hol'], ['hol'], ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']];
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

test('取った日より前に終わった期間も捨てない（IFAIL2-01: 取った日で本体を変えない）。重なる・隣り合う期間は 1 つにする', () => {
  const day = (date) => L.dayNumber(date);
  const items = [
    { from: day('2026-11-01'), to: day('2026-11-10'), text: '終わった期間', tense: null },
    { from: day('2026-12-04'), to: day('2026-12-06'), text: 'A', tense: null },
    { from: day('2026-12-07'), to: day('2026-12-10'), text: 'B（隣り合う）', tense: null },
    { from: day('2026-12-09'), to: day('2026-12-12'), text: 'C（重なる）', tense: null },
    { from: day('2027-01-01'), to: day('2027-01-03'), text: 'D', tense: null },
  ];
  const { periods, notices } = V.arrangeAnnouncements(items, day('2026-11-30'));
  assert.deepEqual(periods.map((p) => [L.fromDayNumber(p.from), L.fromDayNumber(p.to)]),
    [['2026-11-01', '2026-11-10'], ['2026-12-04', '2026-12-12'], ['2027-01-01', '2027-01-03']]);
  assert.equal(notices.length, 5);
  // まとめた期間の label は、まとめた後の範囲を書く（CONV2-03 と同じ。先頭の告知の文のまま残さない）
  assert.match(periods[1].label, /^2026-12-04～2026-12-12: A \/ B（隣り合う） \/ C（重なる）/);
  assert.equal(periods[2].label, 'D', 'まとめていない期間は告知の文のまま');
  // 取った日を変えても同じ
  assert.deepEqual(V.arrangeAnnouncements(items, day('2026-12-20')), { periods, notices });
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
  assert.match(r.detail, /^inside; 11月27日から1月3日まで料金変更致します/);
  assert.doesNotMatch(r.detail, /\d{4}-\d{2}-\d{2}/, 'detail に取った日を入れない（IFAIL2-01）');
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

test('取った日より前に終わった期間は、取った表に関係しない（取った日が期間の外）。期間は捨てずに残し、先の日の金額は変えない', () => {
  const r = convert(withNotice('11/10~11/20は特別料金となります', '2026-11-25'));
  assert.equal(r.status, 'priced');
  assert.deepEqual(periodsOf(r), [['2026-11-10', '2026-11-20', '?']]);
  assert.equal(V.quotable(r, '2026-11-25').ok, true);
  assert.equal(V.quotable(r, '2026-12-15').ok, true);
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

test('日付の付いた表（年末料金の表）しか無く期間の中で取った店で、表の日付を読み切れない店は period_no_table。日付つきの表を通常の表に使わない', () => {
  // be-0489 は表の日が重なる、be-0602 は表の曜日がその日に合わない、be-1007 は 1 つの表に日付の形が混ざる、
  // be-0810 は注記に日付がある（どの日の表か決められない）
  for (const id of ['be-0489', 'be-0602', 'be-1007', 'be-0810']) {
    assert.deepEqual([row(id).status, row(id).reason], ['unknown', 'period_no_table'], id);
  }
  // be-0764 は「★30分室料料金★(11/27~12/3迄)」の表だけ。その 7 日だけ表を当て、通常の表（base）は "?"、残りの告知の期間も "?"
  const r = row('be-0764');
  assert.equal(r.status, 'priced');
  assert.equal(r.schedule.regular.base, '?');
  assert.deepEqual(periodsOf(r), [['2026-11-27', '2026-12-03', 0], ['2026-12-04', '2027-01-11', '?']]);
});

test('表が無い・読めない店は、v2 と同じ理由で unknown（unreadable）。営業時間が読めれば hours は残す', () => {
  for (const [id, detail] of [['be-0473', 'no-slot-table'], ['be-0534', 'unreadable-table'], ['be-0600', 'solo-note'],
    ['be-0577', 'no-hours'], ['be-0791', 'unreadable-days']]) {
    assert.deepEqual([row(id).status, row(id).reason, row(id).detail], ['unknown', 'unreadable', detail], id);
  }
  // be-0973 は、1ドリンク別（月〜金・祝前日）とドリンクバー付（月〜木）の曜日が違うので v2 は重なり（overlap）で外す。
  // v3 は両方をコースで分けて残す（ILIFE-04）。ドリンクバー付の表に無い金曜は "?"
  const shop = shops['be-0973'];
  assert.equal(Current.convertBigEcho(shop.sections, shop.hours, { notice: shop.notice, priceNotes: shop.price_notes, today: TODAY }).reason, 'special-period');
  assert.equal(Current.convertBigEcho(shop.sections, shop.hours, { today: TODAY, periodCheck: false }).reason, 'overlap');
  const bar = row('be-0973').tables[0].plans.find((plan) => plan.kind === 'unit' && plan.band === 0 && plan.course === 'ドリンクバー付');
  assert.deepEqual(bar.rows.find((x) => x.days.includes('rest')).prices, ['?', '?', '?', '?']);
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
  // 公式の「月～金・祝前日」の列は、祝前を残した曜日で書く（v2 の「平日」にしない。ILIFE-02）
  assert.deepEqual(day.rows.find((x) => x.label === '月火水木金祝前').days, ['mon', 'tue', 'wed', 'thu', 'fri', 'pre_hol']);
  const pack = regular.plans.find((plan) => plan.kind === 'pack');
  assert.deepEqual([pack.name, pack.minutes, pack.last_entry, pack.window], ['3時間パック', 180, '15:00', { from: 'OPEN', to: '19:00' }]);
  const free = regular.plans.find((plan) => plan.name === '深夜フリータイム');
  assert.deepEqual(free.window, { from: '22:00', to: 'CLOSE' });
  assert.equal(free.category, 'free');
  assert.deepEqual(r.hours.week.fri, ['09:00', '29:00']);
  assert.deepEqual(r.hours.week.hol, r.hours.week.sun);
  // 1 名様の表: 1 名様の欄に載るプランは 1 名様の金額、区分は会員だけ（載らないプランは "?"。CONVA-03 の試験）
  assert.deepEqual(r.schedule.solo, { base: 1, periods: [] });
  const soloDay = solo.plans[0];
  assert.deepEqual(soloDay.customers ?? solo.customers, ['会員']);
  assert.equal(soloDay.rows.find((x) => x.label === '月火水木金祝前').prices[0], 320);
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
  // ドリンクバー付の会員・一般の金額も、1ドリンク別の表と同じ区分だからと消さない（ILIFE-04）
  assert.equal(bar.customers, undefined);
  assert.deepEqual(regular.customers, ['学生会員', '学生', '会員', '一般']);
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

test('v2 の読みで金額がある行は、祝日・祝前日でない日は v3 でも同じ金額。祝日・祝前日も v2 の列のどれかの金額で、新しい金額を作らない', () => {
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
          const chosen = L.pickRows(found.rows, attrs, PREC).chosen[0];
          // 祝日・祝前日は、v2 が「平日」にまとめた列の祝前・祝を v3 が残すので、宣言した優先で選ぶ列が v2 と違いうる（ILIFE-02）。
          // その日も、金額は v2 の同じプランのどれかの列の金額
          const holiday = attrs.includes('hol') || attrs.includes('pre_hol');
          (found.customers ?? table.customers).forEach((customer, i) => {
            const b = chosen?.prices[i];
            // v2 がドリンクバー付のプランから消した区分（1ドリンク別の表と同じ区分）は、v3 は公式の金額を残す（ILIFE-04。別の試験）
            if (plan.drink === 'ドリンクバー付' && !plan.days.some((r) => Object.hasOwn(r.prices, customer))) return;
            // 学割が会員でない学生にも効くか注記から決められない店は、v3 は学生の列を "?" にする（ISAMPLE-01。別の試験）
            if (customer === '学生' && b === '?' && V.studentRule(shop) === 'unknown') return;
            // 表全体が会員の料金だと書いた店は、会員が条件の区分（学生・シニア）を "?" にする（G2-conv-02。別の試験）
            if (b === '?' && V.memberOnlyClasses(shop).includes(customer)) return;
            compared += 1;
            if (holiday) {
              if (typeof b === 'number' && !plan.days.some((r) => r.prices[customer] === b)) differing.add(`${id}:${plan.name}:${plan.hours}:${attrs}:new`);
              return;
            }
            const a = pickV2(plan, attrs).prices[customer];
            if (a === undefined ? typeof b === 'number' : a !== b) differing.add(`${id}:${plan.name}:${plan.hours}:${attrs}`);
          });
        }
      }
    }
  }
  assert.ok(compared > 5000);
  assert.deepEqual([...differing], []);
});

// ---- 入力の日に金額を出せる店 ----

test('入力の日ごとに金額を出せる店（見本の店）', () => {
  const priced = [...rows.values()].filter((r) => r.status === 'priced');
  const count = (date, options) => priced.filter((r) => V.quotable(r, date, options).ok).length;
  // 11/30: 期間が始まっていない店（通常の表がある店）と、11/30 に日付つきの表がある店（be-0764）。12/15 は年末年始の期間の
  // 店が外れる。1/10 は 1/11 までの期間の店が外れる
  const on1130 = (r) => r.schedule.regular.periods.find((p) => p.from <= '2026-11-30' && (p.to === null || p.to >= '2026-11-30'));
  assert.equal(count('2026-11-30'), priced.filter((r) => (on1130(r) ? Number.isInteger(on1130(r).table) : r.schedule.regular.base !== '?')).length);
  assert.ok(V.quotable(row('be-0764'), '2026-11-30').ok);
  assert.equal(V.quotable(row('be-0764'), '2026-12-04').ok, false);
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
    // strict: 検査に通らない店を置き換えずに例外にする（置き換えで黙って通さない）
    const result = L.writeLines(out, 'bigecho', [...rows.values()], { precedence: PREC, strict: true });
    assert.equal(result.count, rows.size);
    assert.deepEqual(L.writeLines(out, 'bigecho', [...rows.values()], { precedence: PREC }).replaced ?? [], []);
    const back = L.readLines(out, { name: 'bigecho', precedence: PREC });
    assert.deepEqual(back.header, { format: 3, id_type: 'str', kind: 'prices', name: 'bigecho', schema: 1 });
    assert.deepEqual(back.rows.map((r) => r.id), [...rows.keys()].sort((a, b) => L.compareIds(a, b)));
    assert.equal(L.checkLines(readFileSync(out, 'utf8'), { name: 'bigecho', precedence: PREC }).errors.length, 0);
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
    assert.match(text, /"priced":32/);
    // コマンドは strict でない writeLines で書く。検査に通らない店を conversion_error に置き換えていない（置き換えで黙って通さない）
    assert.doesNotMatch(text, /conversion_error/);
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
    assert.deepEqual(L.validateRow(r, { name: 'bigecho', idType: 'str', precedence: PREC }), [], r.id);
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

// ---- 独立レビューの指摘（ILIFE-01・ILIFE-02/CONVA-11・ILIFE-04/CONVA-02・CONVA-03/ILIFE-03）----

const BE0989_NOTICE = shops['be-0989'].notice; // 「2026年11月27日（金）\n～\n2027年1月3日（日）\n上記期間中は…特別料金…」

test('ILIFE-01: 日付・「～」・日付が別の行に分かれた告知（be-0989）は 1 つの期間 11/27〜1/3。期間の中で取った表は通常の表にしない', () => {
  const r = row('be-0989'); // 11/28 に取った
  assert.deepEqual([r.status, r.reason], ['unknown', 'period_no_table']);
  assert.match(r.detail, /^inside; /);
  // 期間の前に取った表なら通常の表で、期間は 11/27〜1/3 の全体（最後の 1 日だけにしない）
  const before = convert(withNotice(BE0989_NOTICE, '2026-11-20', 'be-0989'));
  assert.equal(before.status, 'priced');
  assert.deepEqual(periodsOf(before), [['2026-11-27', '2027-01-03', '?']]);
  assert.deepEqual(periodsOf(before, 'solo'), [['2026-11-27', '2027-01-03', '?']]);
  for (const date of ['2026-11-30', '2026-12-05', '2026-12-28']) assert.equal(V.quotable(before, date).ok, false, date);
  assert.equal(V.quotable(before, '2027-01-05').ok, true);
});

test('ILIFE-01: 「～」が前の行の終わり・次の行の始まりにある形も 1 つの期間。日付の無い「～ お知らせ ～」の行はつながない', () => {
  const body = '\n上記期間中は、日程やご利用状況により\n一部、特別料金でのご案内となる場合がございます。';
  for (const text of ['2026年11月27日（金）～\n2027年1月3日（日）', '2026年11月27日（金）\n～2027年1月3日（日）',
    '12/4(金)\n〜\n12/20(日)', '2026年11月27日（金）\n～\n2027年1月3日（日）']) {
    const r = convert(withNotice(`【年末年始料金適用期間】\n${text}${body}`, '2026-11-20', 'be-0989'));
    const want = text.startsWith('12/4') ? [['2026-12-04', '2026-12-20', '?']] : [['2026-11-27', '2027-01-03', '?']];
    assert.deepEqual(periodsOf(r), want, text);
  }
  assert.equal(V.joinDateLines('年末年始料金のお知らせ\n～ 年末年始料金のお知らせ ～\nいつも'), '年末年始料金のお知らせ\n～ 年末年始料金のお知らせ ～\nいつも');
  assert.equal(V.joinDateLines('営業時間\n～\n24時'), '営業時間\n～\n24時');
});

// 2027-01-10（日）は翌日が成人の日、2027-03-20（土）は翌日が春分の日、2027-01-11（月）は祝日
const HOLIDAYS = new Set(['2027-01-01', '2027-01-11', '2027-02-11', '2027-03-21', '2027-03-22']);
// 優先 precedence でその日に選ぶ行の金額。chosen が 1 つで extra の金額が同じなら数、extra の金額が違えば [chosen, ...extra]（幅）
const priceOn = (plan, customers, date, precedence = PREC, customer = '会員') => {
  const { chosen, extra } = L.pickRows(plan.rows, L.dateAttrs(date, HOLIDAYS), precedence);
  assert.equal(chosen.length, 1, `${plan.name} ${date}`);
  const at = (x) => x.prices[(plan.customers ?? customers).indexOf(customer)];
  const others = [...new Set(extra.map(at))].filter((value) => value !== at(chosen[0]));
  return others.length ? [at(chosen[0]), ...others] : at(chosen[0]);
};

test('ILIFE-02/CONVA-11: 「月～金・祝前日」「日～木・祝日」の列は祝前・祝を残す。common の優先が unknown（既定）なら祝前の日は幅（be-1457）', () => {
  const r = row('be-1457');
  const table = r.tables[r.schedule.regular.base];
  const day = table.plans.find((plan) => plan.kind === 'unit' && plan.band === 0 && plan.drink === '1ドリンク別');
  const night = table.plans.find((plan) => plan.kind === 'unit' && plan.band === 1 && plan.drink === '1ドリンク別');
  // 公式の列: 昼「月～金・祝前日」80/80/100/90・「土・日・祝日」110/110/130/120、夜「日～木・祝日」・「金・土・祝前日」
  assert.ok(day.rows.some((x) => x.days.includes('pre_hol') && x.days.includes('mon')), JSON.stringify(day.rows));
  assert.ok(night.rows.some((x) => x.days.includes('hol') && x.days.includes('sun')), JSON.stringify(night.rows));
  assert.ok(day.rows.every((x) => !x.days.includes('rest')));
  // 既定の優先（祝日 > 曜日）: 祝前の日曜（2027-01-10）・祝前の土曜（2027-03-20）は、曜日の列と祝前の列の金額が違うので幅。片方を確定にしない
  assert.deepEqual(priceOn(day, table.customers, '2027-01-10'), [130, 100]);
  assert.deepEqual(priceOn(night, table.customers, '2027-01-10'), [490, 560]);
  assert.deepEqual(priceOn(day, table.customers, '2027-03-20'), [130, 100]);
  // 祝日の月曜（2027-01-11）は祝日の列
  assert.equal(priceOn(night, table.customers, '2027-01-11'), 490);
  assert.equal(priceOn(day, table.customers, '2027-01-11'), 130);
  // ふつうの日は優先に依らない
  for (const precedence of [PREC, OLD_PREC]) {
    assert.equal(priceOn(day, table.customers, '2027-01-13', precedence), 100);
    assert.equal(priceOn(day, table.customers, '2027-01-16', precedence), 130);
    assert.equal(priceOn(night, table.customers, '2027-01-15', precedence), 560);
    assert.equal(priceOn(night, table.customers, '2027-01-14', precedence), 490);
  }
  // 2026-11-30 の写しの値（祝前 > 祝日 > 曜日）なら、祝前の日は祝前日の列で確定（昼も夜も祝前の列。食い違った組み合わせにしない）
  assert.equal(priceOn(day, table.customers, '2027-01-10', OLD_PREC), 100);
  assert.equal(priceOn(night, table.customers, '2027-01-10', OLD_PREC), 560);
  assert.equal(priceOn(day, table.customers, '2027-03-20', OLD_PREC), 100);
  // 書き出しの検査はどちらの優先でも通る
  for (const precedence of [PREC, OLD_PREC]) assert.deepEqual(L.validateRow(r, { name: 'bigecho', idType: 'str', precedence }), []);
});

test('書き出しの検査の優先は common の規則と同じ（policies.json → common の作り方。unknown・期限切れは lib の既定）', () => {
  assert.equal(V.PRECEDENCE, undefined, '固定の優先（祝前 > 祝日 > 曜日）を書き出しの検査に渡さない');
  const fixed = JSON.parse(readFileSync(FIXED_POLICIES, 'utf8'));
  // 写しの値（確定）ならその値、unknown なら undefined（lib の既定 = publish_v3 の precedences と同じ）
  assert.deepEqual(V.commonPrecedence('bigecho', { today: TODAY, policies: fixed }), OLD_PREC);
  const unknown = structuredClone(fixed);
  unknown.chains.bigecho.rules.day_precedence = 'unknown';
  assert.equal(V.commonPrecedence('bigecho', { today: TODAY, policies: unknown }), undefined);
  // 根拠の期限を過ぎた規則は common と同じく unknown
  assert.equal(V.commonPrecedence('bigecho', { today: '2027-06-01', policies: fixed }), undefined);
  // 優先は検査に渡る: 祝前と土曜を同じ段にした優先では、be-1457 の昼の 2 列が祝前の土曜に同じ段で当たり、検査に通らない
  const shop = shops['be-1457'];
  assert.equal(V.convertShop('be-1457', shop, { today: TODAY }).status, 'priced');
  const bad = V.convertShop('be-1457', shop, { today: TODAY, precedence: [['pre_hol', 'sat'], ['mon', 'tue', 'wed', 'thu', 'fri', 'sun']] });
  assert.deepEqual([bad.status, bad.reason], ['unknown', 'conversion_error']);
  assert.match(bad.detail, /^v3:/);
  assert.equal(V.convertAll({ shops: { 'be-1457': shop } }, { today: TODAY, precedence: [['pre_hol', 'sat'], ['mon', 'tue', 'wed', 'thu', 'fri', 'sun']] })[0].reason, 'conversion_error');
});

test('コマンド: 書き出しの検査に使う優先（common の規則）を知らせる。--policies で元の規則を選べる', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3-bigecho-prec-'));
  try {
    const out = join(dir, 'bigecho.jsonl');
    const run = (...extra) => execFileSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'bigecho.mjs'), '--today', TODAY,
      '--source', fileURLToPath(new URL('./fixtures/v3/bigecho/shops.json', import.meta.url)), '--out', out, ...extra], { encoding: 'utf8' });
    assert.match(run('--policies', FIXED_POLICIES), /day_precedence=\[\["pre_hol"\],\["hol"\],/);
    const unknown = JSON.parse(readFileSync(FIXED_POLICIES, 'utf8'));
    unknown.chains.bigecho.rules.day_precedence = 'unknown';
    const path = join(dir, 'policies.json');
    writeFileSync(path, JSON.stringify(unknown));
    assert.match(run('--policies', path), /day_precedence=unknown（lib の既定）/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ILIFE-04/CONVA-02: 1ドリンク別と同じ時間帯・曜日のドリンクバー付の 30 分料金も、コースで分けて残す（be-1116, be-1457）', () => {
  const r = row('be-1116');
  const table = r.tables[r.schedule.regular.base];
  const units = table.plans.filter((plan) => plan.kind === 'unit' && plan.band === 0);
  assert.deepEqual(units.map((plan) => plan.course).sort(), ['1ドリンク別', 'ドリンクバー付']);
  const bar = units.find((plan) => plan.course === 'ドリンクバー付');
  assert.equal(bar.drink_bar, true);
  // 公式: ドリンクバー付 30分 会員 300/340・一般 350/410（平日/土日祝）
  const cols = bar.customers ?? table.customers;
  const weekday = bar.rows.find((x) => x.days.includes('mon'));
  const weekend = bar.rows.find((x) => x.days.includes('sat'));
  assert.deepEqual([weekday.prices[cols.indexOf('会員')], weekday.prices[cols.indexOf('一般')]], [300, 350]);
  assert.deepEqual([weekend.prices[cols.indexOf('会員')], weekend.prices[cols.indexOf('一般')]], [340, 410]);
  const r2 = row('be-1457');
  const bars = r2.tables[0].plans.filter((plan) => plan.kind === 'unit' && plan.drink_bar === true);
  assert.deepEqual(bars.map((plan) => plan.band).sort(), [0, 1]);
});

test('CONVA-03/ILIFE-03: 1 名様の規則が unknown なので、1 名様の欄に無いプランは通常の金額を写さず "?"（be-1226, be-0117）', () => {
  for (const id of ['be-1226', 'be-0117']) {
    const r = row(id);
    const solo = r.tables[r.schedule.solo.base];
    const regular = r.tables[r.schedule.regular.base];
    assert.notEqual(r.schedule.solo.base, r.schedule.regular.base, id);
    for (const plan of solo.plans) {
      const cols = plan.customers ?? solo.customers;
      assert.deepEqual(cols, ['会員'], `${id} ${plan.name}`);
    }
  }
  const r = row('be-1226');
  const solo = r.tables[r.schedule.solo.base];
  const free = solo.plans.find((plan) => plan.name === 'フリータイム');
  // 夜のフリータイムは 1 名様の欄に無い: 金額は "?"、一部の曜日だけの表の残り（提供なし）は null のまま
  assert.deepEqual(free.rows.map((x) => x.prices), [['?'], ['?'], [null]]);
  // 1 名様の欄にある 30 分料金はそのまま
  assert.deepEqual(solo.plans.find((plan) => plan.kind === 'unit' && plan.band === 0).rows.map((x) => x.prices[0]).sort(), [132, 242]);
});

test('ILIFE-02: 祝前日が 2 つの列にある表（「月〜金・祝前日」と「土・日・祝前日・祝日」。be-0806）は、決められない祝前を相方の列に任せ、店を外さない', () => {
  const { shop } = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/be-0806.json', import.meta.url), 'utf8'));
  const r = V.convertShop('be-0806', shop, { today: TODAY });
  assert.equal(r.status, 'priced', r.detail);
  const day = r.tables[0].plans.find((plan) => plan.kind === 'unit' && plan.band === 0);
  assert.deepEqual(day.rows.map((x) => [x.label, x.days.join(',')]),
    [['土日祝祝前', 'sat,sun,hol,pre_hol'], ['月火水木金', 'mon,tue,wed,thu,fri']]);
  // 祝日の記載が 1 つの列にだけある夜の表は、祝・祝前をそのまま残す
  const night = r.tables[0].plans.find((plan) => plan.kind === 'unit' && plan.band === 1);
  assert.deepEqual(night.rows.map((x) => x.days.join(',')), ['fri,sat,sun,hol,pre_hol', 'mon,tue,wed,thu']);
});

test('告知を上限（64 件）で黙って切らない。多すぎる店は lib の検査（writeLines）でその店だけ conversion_error', () => {
  const day = (date) => L.dayNumber(date);
  const items = Array.from({ length: 65 }, (_, i) => ({
    from: day('2026-12-01') + i * 2, to: day('2026-12-01') + i * 2, text: `特別料金の日（その${i + 1}）`, tense: null,
  }));
  const { notices } = V.arrangeAnnouncements(items, day('2026-11-30'));
  assert.equal(notices.length, 65, '65 件のまま');
  const r = { ...structuredClone(row('be-0117')), notices };
  const dir = mkdtempSync(join(tmpdir(), 'v3-bigecho-notices-'));
  try {
    const out = join(dir, 'bigecho.jsonl');
    const result = L.writeLines(out, 'bigecho', [r], { log: () => {} });
    assert.deepEqual(result.replaced, ['be-0117']);
    const [back] = L.readLines(out, { name: 'bigecho' }).rows;
    assert.deepEqual([back.status, back.reason], ['unknown', 'conversion_error']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- IFAIL2-01: 取った日（checked_at）だけが進んでも、中身が同じなら行を変えない ----

const PAIR = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/history_pair.json', import.meta.url), 'utf8'));

test('IFAIL2-01: 実履歴の 2 版（1652a9b→91b29a0。中身が同じで checked_at だけ進んだ店）で v3 の行が同じ', () => {
  for (const [id, shop] of Object.entries(PAIR.shops)) {
    const before = V.convertShop(id, shop, { today: TODAY, precedence: PREC });
    const after = V.convertShop(id, { ...structuredClone(shop), checked_at: PAIR.checked_after[id] }, { today: TODAY, precedence: PREC });
    if (id === 'be-0837') {
      // 期間（11/30〜1/3）の前に取った表が、期間の中で取り直した表になった。期間の中で取った表は通常の表とみなさない
      // （SPEC 10.2 の be-example2。取った日に依るのはここだけで、内容の変わった日が元データに無いので保守的に倒す）
      assert.deepEqual([before.status, after.status, after.reason], ['priced', 'unknown', 'period_no_table']);
      continue;
    }
    assert.deepEqual(after, before, id);
  }
});

test('IFAIL2-01: 未来形の月だけの告知（「12月の繁忙日は…させていただきます」）は、その月の中で取っても翌年に読まない', () => {
  const item = { kind: 'single', a: { m: 12, d: null } };
  const iso = (iv) => iv.map((n) => L.fromDayNumber(n));
  assert.deepEqual(iso(V.resolveItem(item, L.dayNumber('2026-11-30'), 'future')), ['2026-12-01', '2026-12-31']);
  assert.deepEqual(iso(V.resolveItem(item, L.dayNumber('2026-12-03'), 'future')), ['2026-12-01', '2026-12-31']);
  assert.deepEqual(iso(V.resolveItem(item, L.dayNumber('2027-01-05'), 'future')), ['2027-12-01', '2027-12-31'], '月が過ぎたら次の回');
  const notice = '12月の繁忙日につきましては、フリータイムの料金を変更させていただきます';
  assert.deepEqual(convert(withNotice(notice, '2026-12-03')).notices, convert(withNotice(notice, '2026-11-29')).notices);
});

test('IFAIL2-01: 料金の告知の段落にある遠い日付（21 日より先）も、取った日に依らず期間 "?" にする', () => {
  const notice = '料金変更のお知らせ\n12月28日はイベントのため貸切営業となります';
  const early = convert(withNotice(notice, '2026-11-20'));
  const late = convert(withNotice(notice, '2026-12-10'));
  assert.equal(early.status, 'priced');
  assert.deepEqual(periodsOf(early), [['2026-12-28', '2026-12-28', '?']], '取った日から 21 日より先でも期間にする（特別な日に通常料金を出さない）');
  assert.deepEqual(late, early);
});

// 取った日 day が、店の告知の期間（ref の日を基準に読んだもの）の中か（convertShop の inPeriod と同じ求め方）
const fetchedInside = (shop, day, ref = day) => {
  const { periods } = V.arrangeAnnouncements(V.collectAnnouncements(shop, ref).items, ref);
  return periods.some((p) => p.from <= day && day <= p.to);
};
// 取った日 day の前日より後に、日付つきの 30 分表の日があるか（convertShop の日付つきの表の使い方と同じ求め方）
const datedCurrent = (shop, day) => {
  try {
    const dated = V.readDatedTables(shop, day, Current.parseWeekHours(shop.hours));
    return Boolean(dated?.days && [...dated.days.keys()].some((n) => n >= day - 1));
  } catch {
    return false;
  }
};
// checked_at だけを days 日進めて、行が変わった店のうち、取った日が期間に入った・出たことで説明できないもの
function unexplainedShifts(source, days, options) {
  const bad = [];
  for (const [id, shop] of Object.entries(source)) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const before = V.convertShop(id, shop, options);
    const moved = { ...shop, checked_at: shop.checked_at + days * 86400 };
    const after = V.convertShop(id, moved, options);
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    // 変わってよいのは、取り直した日が告知の期間に入った（または出た）ときだけ（期間の中で取った表は通常の表とみなさない）
    // （元の取った日で読んだ期間でも、取り直した日で読んだ期間でも、入った・出たなら説明がつく。時制のある告知の日付を
    // 過ぎてから取った表は period_undatable になる）
    const [day0, day1] = [shop, moved].map((s) => L.dayNumber(L.jstDate(s.checked_at)));
    // 期間の中で取った店は、通常の表を "?"（base_unknown）にして日付つきの表の日だけを出すか、period_no_table にする
    const baseless = (r) => r.reason === 'period_no_table' || r.reason === 'period_undatable' || r.schedule?.regular?.base === '?';
    const crossed = (fetchedInside(shop, day0) !== fetchedInside(shop, day1, day0) || fetchedInside(shop, day0) !== fetchedInside(moved, day1))
      && [before, after].some(baseless);
    // 通常の表の無い店は、取った日の前日より後に日付つきの表の日が無くなったら period_no_table（コート・ダジュールと同じ）
    // 表が日付つきの表だけの店（be-1197: 表はどれも 11/27〜12/5）は、日付がすべて過ぎると使える表が無くなる（unreadable・no-slot-table）
    const noTable = (r) => r.reason === 'period_no_table' || (r.reason === 'unreadable' && r.detail === 'no-slot-table');
    const datedEnded = datedCurrent(shop, day0) !== datedCurrent(moved, day1) && [before, after].some(noTable);
    if (datedEnded) continue;
    if (!crossed) bad.push(`${id} +${days}日: ${before.status}/${before.reason ?? ''} -> ${after.status}/${after.reason ?? ''}`);
  }
  return bad;
}

test('IFAIL2-01: 見本の全店で checked_at だけを 1・2・7 日進めても、取った日が期間に入った・出た店のほかは行が同じ', () => {
  for (const days of [1, 2, 7]) assert.deepEqual(unexplainedShifts(shops, days, { today: TODAY }), [], `+${days}日`);
});

test('実データ: ビッグエコーの全店で checked_at だけを 1・3・7 日進めても、取った日が期間に入った・出た店のほかは行が同じ', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const precedence = V.commonPrecedence('bigecho', { today: TODAY });
  for (const days of [1, 3, 7]) assert.deepEqual(unexplainedShifts(source.shops, days, { today: TODAY, precedence }), [], `+${days}日`);
});

// ---- 日付つきの 30 分表（「12/1~3・7~10」の列、「【11/27~12/3迄】」の見出し）を、その日の期間の表にする（SPEC 7 の表の
// 「日付つきの表→その日の期間」）。実データ（2026-11-29〜12-01 に取った店）の写し ----

const DATED = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/dated_tables_20261201.json', import.meta.url), 'utf8')).shops;
const datedRow = (id, today = TODAY) => V.convertShop(id, DATED[id], { today, precedence: PREC });
const WEEK_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
// date の 30 分の金額の一覧（from に始まる時間帯、customer の列）。その日の期間の表、無ければ base。表が "?" なら "?"
function slotPrices(r, date, from, customer = '会員') {
  const period = r.schedule.regular.periods.find((p) => p.from <= date && (p.to === null || date <= p.to));
  const index = period ? period.table : r.schedule.regular.base;
  if (!Number.isInteger(index)) return index;
  const table = r.tables[index];
  const band = table.bands.findIndex((b) => b.from === from);
  const day = WEEK_KEYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const column = table.customers.indexOf(customer);
  return [...new Set(table.plans.filter((p) => p.kind === 'unit' && p.band === band)
    .flatMap((p) => p.rows.filter((x) => x.days.includes(day)).map((x) => x.prices[column])))];
}

test('日付つきの表: 日付の並び（日だけの続き・月をまたぐ範囲・年つき）を読む。「迄」の 1 日・崩れた範囲・無い日は印を付ける', () => {
  const ref = L.dayNumber('2026-12-01');
  const days = (text) => [...V.datesOfLists(V.dateLists(text).lists, ref)].sort((a, b) => a - b).map((n) => L.fromDayNumber(n));
  assert.deepEqual(days('12/1~3・7~10'), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']);
  assert.deepEqual(days('12/31~1/3'), ['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepEqual(days('11/30・12/1~3・1/5~7'), ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2027-01-05', '2027-01-06', '2027-01-07']);
  assert.deepEqual(days('12月5日・6日'), ['2026-12-05', '2026-12-06']);
  assert.deepEqual(days('2027年1/1~1/3'), ['2027-01-01', '2027-01-02', '2027-01-03']);
  // 「11/30-~12/3」（be-0725）は範囲を読み切れていない。11/30 と 12/3 の 2 日だけにしない
  assert.equal(V.dateLists('11/30-~12/3').broken, true);
  // 「12/3迄」は始まりが分からない
  assert.equal(V.dateLists('12/3迄').until, true);
  assert.equal(V.datesOfLists(V.dateLists('12/32').lists, ref), null);
});

test('日付つきの表: 通常の表の無い店（期間の中で取った be-0920）は、列の日付の日だけ公式の金額。base と書かれていない日は "?"', () => {
  const r = datedRow('be-0920');
  assert.equal(r.status, 'priced');
  assert.equal(r.schedule.regular.base, '?', '期間の中で取った表を通常の表にしない');
  // 公式: 昼(OPEN~19:00) 12/1~3・7~10 250円、12/4・11・14~18・21~22・31 300円、12/5・6 370円、12/12・13・19・20・23~30 500円
  //       夜(19:00~CLOSE) 12/1~3・7~10 630円、12/4~6・13~17・21~24・31 700円、12/11・12・18・19・25~30 850円（会員）
  for (const [date, noon, night] of [['2026-12-01', 250, 630], ['2026-12-04', 300, 700], ['2026-12-05', 370, 700],
    ['2026-12-11', 300, 850], ['2026-12-12', 500, 850], ['2026-12-24', 500, 700], ['2026-12-31', 300, 700]]) {
    assert.deepEqual([slotPrices(r, date, 'OPEN'), slotPrices(r, date, '19:00')], [[noon], [night]], date);
  }
  // 12/20 は夜の列のどこにも無い（公式の書き漏れ）。昼の金額で夜を埋めず、夜は "?"（不明。「単位料金なし」にしない。ISAMPLE-02）
  assert.deepEqual(slotPrices(r, '2026-12-20', 'OPEN'), [500]);
  assert.deepEqual(slotPrices(r, '2026-12-20', '19:00'), ['?']);
  // 表の日付の外（1 月）は "?"
  assert.equal(slotPrices(r, '2027-01-05', 'OPEN'), '?');
  assert.ok(r.schedule.regular.periods.filter((p) => p.table !== '?').every((p) => p.label === '公式の日付つきの料金表'));
});

test('日付つきの表: 期間の前に取った店（be-1193）は、通常の表を残し、期間の日は日付つきの表。どの表にも無い 1/10 は "?"', () => {
  const r = datedRow('be-1193');
  assert.equal(r.status, 'priced');
  assert.equal(r.schedule.regular.base, 0);
  // 公式: 11/30・12/1~3・7~10・1/5~7 は 8:00~18:00 200円・18:00~翌8:00 450円、12/5・12・19・25~30・1/2~4・9 は 350円・500円、
  //       12/6・13・20~24・31~1/1・1/11 は 250円・475円
  for (const [date, day, night] of [['2026-11-30', 200, 450], ['2026-12-05', 350, 500], ['2026-12-24', 250, 475], ['2027-01-09', 350, 500]]) {
    assert.deepEqual([slotPrices(r, date, '08:00'), slotPrices(r, date, '18:00')], [[day], [night]], date);
  }
  assert.deepEqual(periodsOf(r).find(([from]) => from === '2027-01-10'), ['2027-01-10', '2027-01-10', '?']);
  // 期間の外（11/29 以前）は通常の表
  assert.equal(periodsOf(r)[0][0], '2026-11-30');
});

test('日付つきの表: 日付を読み切れない表は使わず、通常の表の無い店は period_no_table（金額を推測しない）', () => {
  const week = (id) => Current.parseWeekHours(DATED[id].hours);
  const reasonOf = (id) => V.readDatedTables(DATED[id], L.dayNumber(L.jstDate(DATED[id].checked_at)), week(id))?.reason;
  // be-0725「11/30-~12/3」: 範囲が崩れている。be-0827: 時間帯の欄（12/11~12/12）と列（12/12~12/13）の日付が食い違う。
  // be-0664: 「月~金」の列に土曜の日が入る。be-1467「11/30迄」: 始まりが分からない
  assert.deepEqual(['be-0725', 'be-0827', 'be-0664', 'be-1467'].map(reasonOf),
    ['broken-range', 'time-column-dates', 'weekday:2026-11-24', 'until']);
  for (const id of ['be-0725', 'be-0827', 'be-0664', 'be-1467']) {
    assert.deepEqual([datedRow(id).status, datedRow(id).reason], ['unknown', 'period_no_table'], id);
  }
});

test('日付つきの表: 変換する日（--today）を変えても行は同じ。年は公式を読んだ日で決める', () => {
  for (const id of Object.keys(DATED)) {
    const base = datedRow(id, '2026-11-30');
    for (const today of ['2026-12-15', '2027-01-20', '2027-06-01']) assert.deepEqual(datedRow(id, today), base, `${id} ${today}`);
  }
});

test('告知の「2026年12/1~2027年1/3」（年つきの M/D の範囲）は 1 つの期間。12/1 と 1/3 の 2 日だけにして間の日に通常の金額を出さない', () => {
  assert.equal(V.yearSlashDates('2026年12/1~2027年1/3'), '2026年12月1日~2027年1月3日');
  for (const notice of ['2026年12/1~2027年1/3は年末年始料金となります', '12/1~2027年1/3は年末年始料金となります']) {
    assert.deepEqual(periodsOf(convert(withNotice(notice, '2026-11-25'))), [['2026-12-01', '2027-01-03', '?']], notice);
  }
  // be-1014 の告知（「2026年12/1㈫～2027年1/3㈰の期間につきまして、年末年始期間料金…」）は、取った日が 1 日進んでも同じ
  const shop = DATED['be-1014'];
  const later = V.convertShop('be-1014', { ...shop, checked_at: shop.checked_at + 86400 }, { today: TODAY, precedence: PREC });
  assert.deepEqual(later, datedRow('be-1014'));
  assert.ok(datedRow('be-1014').notices.some((n) => n.from === '2026-12-01' && n.to === '2027-01-03'));
});

test('告知の「12/1(火)から1/3(日)まで冬季料金とさせて頂きます」（「変更」の語の無い、日付のある特別な時期の料金の文）も期間 "?"。通常の金額を出さない', () => {
  const SEASON = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/season_notice_20261130.json', import.meta.url), 'utf8')).shops;
  // 実データ: be-0631「12/1(火)から1/3(日)まで冬季料金とさせて頂きます」、be-0786「12月1日~1月3日期間は冬季料金とさせていただきます」。
  // どちらも 11/30（期間の前）に取ったので、通常の表は残し、12/1〜1/3 は "?"
  for (const id of ['be-0631', 'be-0786']) {
    const r = V.convertShop(id, SEASON[id], { today: TODAY, precedence: PREC });
    assert.equal(r.status, 'priced', id);
    assert.equal(r.schedule.regular.base, 0, id);
    assert.deepEqual(periodsOf(r), [['2026-12-01', '2027-01-03', '?']], id);
    assert.equal(V.quotable(r, '2026-12-15').reason, 'period_unknown', id);
    assert.ok(V.quotable(r, '2026-11-30').ok, id);
  }
  // 季節の語があっても料金の文でないもの（「・1/1(元日)9:00~5:00」の営業時間、「年末感謝祭も開始」）は期間にしない
  for (const notice of ['年末年始の営業時間\n・1/1(元日)9:00~5:00', '12月1日より年末感謝祭も開始♪先着2000名様にお得な抽選会実施!!']) {
    assert.deepEqual(periodsOf(convert(withNotice(notice, '2026-11-25'))), [], notice);
  }
});

// ---- 独立レビュー 4 回目の指摘（日付つきの 30 分表の読み違い）。どれも、直す前のコードで落ちることを確かめてから直した ----

const R4 = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/review4_dated_20261202.json', import.meta.url), 'utf8')).shops;
const REF_1201 = L.dayNumber('2026-12-01');
const daysOf = (text, ref = REF_1201) => {
  const set = V.datesOfLists(V.dateLists(text).lists, ref);
  return set && [...set].sort((a, b) => a - b).map((n) => L.fromDayNumber(n));
};
const weekOf = (shop) => Current.parseWeekHours(shop.hours);
const refOf = (shop) => L.dayNumber(L.jstDate(shop.checked_at));
const datedReason = (shop) => V.readDatedTables(shop, refOf(shop), weekOf(shop))?.reason;
const DATED_PERIOD = '公式の日付つきの料金表';

test('BE-03: 空白だけの区切りのあとは M/D の形に限る。「12/1~12/3 5」の 5 を 12/5 と読まない', () => {
  assert.deepEqual(daysOf('12/1~12/3 5'), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.equal(V.dateLists('12/1~12/3 5').rest.includes('5'), true, '読まなかった 5 は残りの文に残る（表の欄の検査で落ちる）');
  // 空白で区切った M/D の並び（be-0854 の「11/27~28 12/1~3 12/7~10」）は今までどおり読む
  assert.deepEqual(daysOf('11/27~28 12/1~3'), ['2026-11-27', '2026-11-28', '2026-12-01', '2026-12-02', '2026-12-03']);
  // 列見出しに残った「5」は曜日でも日付でもないので、その表を使わない
  const shop = structuredClone(DATED['be-0920']);
  shop.sections[0].header[1] = '12/1～3・7～10 5';
  assert.equal(datedReason(shop), 'column:5');
});

test('IMUTATE-01: 月を省いた日が前の日から 7 日を超えて戻る並びは翌月と読まない。並びに 1 つでもあれば、その表は使わない', () => {
  for (const text of ['12/7~10・1~3', '12/6~4', '12/14~17・21~22・13', '12/4・11・14~18・21~22・3']) {
    assert.equal(V.dateLists(text).bad, 'day-wrap', text);
    assert.equal(daysOf(text), null, text);
  }
  // 7 日以内の戻り（年末から年始）は翌月
  assert.deepEqual(daysOf('12/28~31・1~3'), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepEqual(daysOf('12/30~3'), ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']);
  // be-0920 の列見出し「12/1～3・7～10」を「12/7～10・1～3」に並べ替えると、直す前は 2027-01-01〜03 に確定の金額を出していた
  const shop = structuredClone(DATED['be-0920']);
  let changed = 0;
  for (const section of shop.sections) {
    section.header = section.header.map((label) => {
      if (label !== '12/1～3・7～10') return label;
      changed += 1;
      return '12/7～10・1～3';
    });
  }
  assert.ok(changed >= 2);
  assert.equal(datedReason(shop), 'day-wrap');
  const r = V.convertShop('be-0920', shop, { today: TODAY, precedence: PREC });
  for (const date of ['2027-01-01', '2027-01-02', '2027-01-03']) assert.equal(V.quotable(r, date).ok, false, date);
  // 実データ be-0854 の時間帯の欄「OPEN~18:00【12/6~4 12/13~17】」（公式の誤記）は、食い違いの検査より先に、並びとして読まない
  assert.equal(datedReason(R4['be-0854']), 'day-wrap');
});

test('BE-02・IMUTATE-06: 年は並びごとに 1 回だけ決め、最初の日が読んだ日の 60 日前〜90 日後に入らなければ読まない。括弧の曜日は照合する', () => {
  // 2026 年の GW の表が残ったページを 11/20 に読んでも、2027-05-02〜06 に当てない
  assert.equal(daysOf('5/2(土)~5/6(水)', L.dayNumber('2026-11-20')), null);
  assert.equal(daysOf('5/2~5/6', L.dayNumber('2026-11-20')), null);
  // 1 つの並びを 2 つの年に割らない
  assert.equal(daysOf('11/30~12/4・7~10', L.dayNumber('2027-06-01')), null);
  // 書き順が入れ替わった並び（年をまたいで 120 日を超える）は読まない
  assert.equal(daysOf('12/7~10・11/30'), null);
  // 括弧の曜日: 2026-12-04 は金曜
  assert.equal(daysOf('12/4(土)'), null);
  assert.deepEqual(daysOf('12/4(金)~12/6(日)'), ['2026-12-04', '2026-12-05', '2026-12-06']);
  assert.deepEqual(daysOf('12/31(木)~1/1(祝)'), ['2026-12-31', '2027-01-01']);
  assert.equal(daysOf('12/1(祝)'), null);
  // 1 年後に同じ表を読んでも、曜日の書いてある表は翌年に当たらない（2027-12-04 は土曜）
  assert.equal(daysOf('12/4(金)~12/6(日)', L.dayNumber('2027-12-03')), null);
  // 実データ be-1326 の列「11/28(土)･11/30(日)」（公式の誤記。11/30 は月曜）
  assert.equal(datedReason(R4['be-1326']), 'weekday-paren');
});

test('IMUTATE-03: 列見出しの数と行のセルの数が合わない日付つきの表は使わない（隣の列の金額を読まない）', () => {
  const shop = structuredClone(R4['be-1071']);
  const index = shop.sections.findIndex((s) => s.time === 'OPEN〜18:00' && s.header.includes('11/27～12/3'));
  assert.ok(index >= 0);
  // 見出しのセルが 1 つ欠けた（結合セルなど）: 直す前は 12/8 の OPEN〜18:00 の会員が 400 ではなく 380（11/27〜12/3 の列）になった
  shop.sections[index].header.splice(1, 1);
  assert.equal(datedReason(shop), 'row-width');
  const r = V.convertShop('be-1071', shop, { today: TODAY, precedence: PREC });
  assert.ok(r.status !== 'priced' || !slotPrices(r, '2026-12-08', 'OPEN').includes(380));
});

test('BE-01: 題に「学割」がある日付つきの 30 分表（be-0695・be-1326）の日付も期間にする。告知が無く期間の前に取り、表を読めなくても、表の日に通常の表を出さない', () => {
  for (const id of ['be-0695', 'be-1326']) {
    const shop = { ...structuredClone(R4[id]), notice: '', price_notes: [], checked_at: noonOf('2026-11-20') };
    const r = V.convertShop(id, shop, { today: TODAY, precedence: PREC });
    if (r.status !== 'priced') continue;
    for (const date of ['2026-11-28', '2026-12-01', '2026-12-05', '2026-12-12', '2026-12-25', '2027-01-02']) {
      const { table } = V.tableFor(r.schedule.regular, date);
      const dated = r.schedule.regular.periods.some((p) => p.label === DATED_PERIOD && p.from <= date && date <= p.to);
      assert.ok(table === null || dated, `${id} ${date}: 通常の表を出した`);
    }
  }
  // 日付つきの 30 分表なのに日付を決められない（「12/32」）店は、どの日が表の日か言えないので period_undatable
  const shop = structuredClone(DATED['be-1193']);
  const section = shop.sections.find((s) => /30分/.test(`${s.heading}${s.time}${s.title}`) && s.header.length > 1);
  section.header = ['', ...section.header.slice(1).map(() => '12/32')];
  assert.equal(V.convertShop('be-1193', shop, { today: TODAY, precedence: PREC }).reason, 'period_undatable');
});

test('ISAMPLE-02・IMUTATE-04: 日付つきの表に昼か夜の片方しか無い日は、無い時間帯を "?"（不明）にする。「単位料金なし」にしない', () => {
  // be-1071 の 12/6（日）は夜（18:00〜CLOSE）の列にだけある
  const r = V.convertShop('be-1071', R4['be-1071'], { today: TODAY, precedence: PREC });
  assert.equal(r.status, 'priced');
  assert.deepEqual(slotPrices(r, '2026-12-06', 'OPEN'), ['?']);
  assert.deepEqual(slotPrices(r, '2026-12-06', '18:00'), [700]);
  // 両方ある日は今までどおり
  assert.deepEqual([slotPrices(r, '2026-12-08', 'OPEN'), slotPrices(r, '2026-12-08', '18:00')], [[400], [700]]);
  // 日付つきの表は、どれも時間帯が途切れずに並ぶ
  for (const p of r.schedule.regular.periods.filter((x) => x.label === DATED_PERIOD)) {
    const { bands } = r.tables[p.table];
    bands.slice(1).forEach((band, i) => assert.equal(band.from, bands[i].to, `${p.from} の表の時間帯の間`));
  }
});

test('ISAMPLE-01: 学割に会員が要ると注記にある店（「会員登録をお願い」「会員様の料金」）は、学生（会員でない学生）の列を "?"。通常の表も日付つきの表も同じ', () => {
  const rule = (note, priceNotes = []) => V.studentRule({ sections: [{ note }], price_notes: priceNotes });
  assert.equal(rule('※学割料金でのご案内には会員登録をお願いしております'), 'unknown');
  assert.equal(rule('※学生・シニア料金は学生会員・シニア会員様の料金です'), 'unknown');
  assert.equal(rule('◆学割ご利用時は学生証と会員証(アプリ・LINE)のご提示をお願いいたします'), 'unknown');
  assert.equal(rule('', ['上記『学割』は会員様の料金となります']), 'unknown');
  // v2 の判定に当たる店は今までどおり（学生の列を作らない）
  assert.equal(rule('※学割料金は会員料金です'), 'member');
  // 会員の決まりを書いていない注記
  assert.equal(rule('【金・祝前日料金】学割・シニア:1,780円会員:1,940円一般:2,400円'), 'all');
  assert.equal(rule('■小学生は会員、一般料金より室料半額'), 'all');
  assert.equal(rule('学割はドリンクバーの料金込み'), 'all');
  // 日付つきの表（be-0920: 「学割料金でのご案内には会員登録をお願いしております」）
  const r = datedRow('be-0920');
  assert.deepEqual([slotPrices(r, '2026-12-01', 'OPEN', '学生会員'), slotPrices(r, '2026-12-01', 'OPEN', '学生')], [[170], ['?']]);
  // 通常の表（見本の be-0857: 「□会員学生/シニアの一人カラオケ料金は…」）
  const normal = row('be-0857');
  const table = normal.tables[normal.schedule.regular.base];
  assert.ok(table.customers.includes('学生'));
  let seen = 0;
  for (const plan of table.plans) {
    const column = (plan.customers ?? table.customers).indexOf('学生');
    if (column < 0) continue;
    for (const line of plan.rows) {
      if (line.prices[column] === null) continue;
      assert.equal(line.prices[column], '?', `${plan.name} ${line.label}`);
      seen += 1;
    }
  }
  assert.ok(seen > 0);
});

test('FIXCONV-01: 学割とは別の文で表全体が会員の料金だと書いてある店も、学生（会員でない学生）の列を "?"。ひとりカラオケだけを言う文は数えない', () => {
  const rule = (note, priceNotes = []) => V.studentRule({ sections: [{ note }], price_notes: priceNotes });
  for (const note of [
    '※上記料金は会員価格です',
    '□上記はすべて会員様料金となります□会員登録されていないお客様の料金は店舗へ直接お問い合わせください',
    '※上記は会員料金となります',
    '※上記料金は会員様価格になります',
    '料金はすべて会員料金となります',
    '◆すべて会員(税込)料金、ドリンクバー付です◆非会員料金は店舗までご連絡下さい',
    'お一人様料金、一般様料金(当日会員入会可能)につきましては、店舗までお問い合わせ下さいませ',
    // どの料金のことか決められない文は "?" の側に倒す
    '・表記おひとり料金は会員料金です・学生/一般は上記と異なります',
  ]) assert.equal(rule(note), 'unknown', note);
  for (const note of [
    // ひとりカラオケの料金だけを言う文（文の頭が「上記・表記…会員」でない）
    '「ひとりカラオケ」料金の表示価格は会員料金です',
    '一般の方のひとりカラオケ料金は店舗までお問い合わせください',
    '上記料金は税込表示となります',
    '■小学生は会員、一般料金より室料半額',
  ]) assert.equal(rule(note), 'all', note);
  // v2 の判定（学割は会員料金）が先
  assert.equal(rule('※学割料金は会員料金です※上記料金は会員価格です'), 'member');
});

test('実データ FIXCONV-01: 「上記料金は会員価格」などの店（be-0701・be-0931・be-0994・be-1010・be-1416・be-0823）は学生の列が "?" で、学生の金額を出さない。一般の列は公式の表に一般の行がある店だけ', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const shops = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8')).shops;
  const ids = ['be-0701', 'be-0931', 'be-0994', 'be-1010', 'be-1416', 'be-0823'].filter((id) => shops[id]);
  assert.ok(ids.length >= 4, '元データに対象の店が少なすぎる');
  for (const id of ids) {
    assert.equal(V.studentRule(shops[id]), 'unknown', id);
    const r = V.convertShop(id, shops[id], { today: TODAY, precedence: PREC });
    if (r.status !== 'priced') continue;
    // be-0823 は「※上記は会員料金となります」とありながら一般の行もある。一般の行のある店はそのまま（一般の行の金額を出す）
    const hasGeneralRow = (shops[id].sections ?? []).some((section) => (section.rows ?? []).some((line) => /^一般/.test(Current.norm(line[0] ?? ''))));
    for (const table of r.tables) {
      if (table === '?') continue;
      if (!hasGeneralRow) assert.ok(!table.customers.includes('一般'), `${id} に一般の列`);
      for (const plan of table.plans) {
        const column = (plan.customers ?? table.customers).indexOf('学生');
        if (column < 0) continue;
        for (const line of plan.rows) assert.ok(line.prices[column] === null || line.prices[column] === '?', `${id} ${plan.name} ${line.label} 学生 ${line.prices[column]}`);
      }
    }
  }
  // ひとりカラオケだけを言う店は今までどおり（be-0408: 「ひとりカラオケ」料金の表示価格は会員料金）
  if (shops['be-0408']) assert.equal(V.studentRule(shops['be-0408']), 'all');
});

test('G2-conv-02: 表全体が会員の料金だと書いた店は、会員が条件の区分（学生・シニア）を "?"。一般の列は今までどおり。シニアは同じと書いた店はシニアを残す', () => {
  const classes = (note, priceNotes = []) => V.memberOnlyClasses({ sections: [{ note }], price_notes: priceNotes });
  for (const note of [
    '※上記料金は会員価格です',
    '□上記はすべて会員様料金となります□会員登録されていないお客様の料金は店舗へ直接お問い合わせください',
    '※上記料金は会員様価格になります',
    // be-0613: 学割の文（v2 の「学割は会員料金」）の中の「、上記は会員料金となります」
    '※学割・シニア・ひとり料金には一般料金と会員料金があり、上記は会員料金となります。',
    '※非会員料金は店舗までお問い合わせ下さい',
  ]) assert.deepEqual(classes(note), ['学生', 'シニア'], note);
  // シニアは会員・非会員で同じと書いた店は、シニアを残す
  assert.deepEqual(classes('□上記はすべて会員様料金となります・シニア料金は会員、非会員同一料金です'), ['学生']);
  assert.deepEqual(classes('□上記はすべて会員様料金となります・シニア料金は一般・会員とも同じです'), ['学生']);
  // r7 G2-conv-02: 会員と非会員を比べていない「同じ」は、会員かどうかの話ではない。会員の金額をシニアに確定で残さない
  for (const same of ['シニア料金は学生料金と同じです', 'シニア料金は全日同じです', 'シニア料金は平日・休日同一料金です']) {
    assert.deepEqual(classes(`※上記はすべて会員様料金となります※${same}`), ['学生', 'シニア'], same);
    assert.deepEqual(classes(`※学割・シニア料金は会員様料金です※${same}`).includes('シニア'), true, same);
  }
  // r8 G2-04・G1-04: 「同じ」と数えるのは、会員と非会員（一般）が読点・中黒などで直接並ぶ形だけ。読点をまたいだ別の節の「同じ」や、
  // 「一般会員」（会員の種類）には当てない（当てると、表全体が会員料金の店でシニアに会員の金額を確定で残す）
  for (const other of ['シニア・学生料金は会員料金、一般料金は全日同じです', 'シニア料金は一般会員料金と同じです',
    'シニアは会員料金、学生は一般料金と同じです', 'シニア料金は会員料金です。一般・会員とも同じ部屋です',
    // r9 G2-05: 打ち消しの文と、会員・一般が「別の料金と同じ」と言っている文
    'シニア料金は一般と会員で同じではありません', 'シニア料金は会員・一般のお客様とも学生料金と同じです', 'シニア料金は会員、非会員同一ではございません',
    // r10: 打ち消しを 1 つずつ除くのをやめ、肯定の言い切りで終わる文だけを数える
    'シニア料金は会員・非会員とも同じ料金ではありません', 'シニア料金は会員、非会員同一料金ではございません', 'シニア料金は会員・非会員同一にはなりません',
    'シニア料金は会員と一般で同じになりません', 'シニア料金は会員、非会員同一料金の場合があります']) {
    assert.deepEqual(classes(`※上記はすべて会員様料金となります※${other}`), ['学生', 'シニア'], other);
  }
  for (const same of ['シニア料金は会員・非会員とも同一料金です', 'シニア料金は非会員、会員同一です', 'シニア料金は会員様と一般のお客様で同じです',
    'シニア料金は会員、非会員同一料金となります。', 'シニア料金は会員・非会員同一価格', 'シニア料金は会員、非会員同一料金です※一部店舗を除く']) {
    assert.deepEqual(classes(`※上記はすべて会員様料金となります※${same}`), ['学生'], same);
  }
  // 表全体のことでない文は今までどおり（学生だけを決める studentRule）
  assert.deepEqual(classes('・上記の学割・ひとり料金は会員価格です・シニア料金は会員、非会員同一料金です'), []);
  assert.deepEqual(classes('※学割は会員料金となります'), []);
  assert.deepEqual(classes('学割ご利用時は学生証と会員証の提示が必要です'), ['学生']);
  assert.deepEqual(classes('「ひとりカラオケ」料金の表示価格は会員料金です'), []);
  assert.deepEqual(classes('ひとりカラオケ料金は、会員様料金となります'), []);
  // v2 の表の形で、決めた区分だけを "?" にする（一般・会員・学生会員は残す）
  const v2 = [{ band: '30分', customers: ['学生会員', '学生', '会員', 'シニア', '一般'], note: '', plans: [{ name: '30分', hours: '', days: [{ day: '平日', prices: { 学生会員: 100, 学生: 100, 会員: 120, シニア: 110, 一般: 150 } }] }] }];
  assert.deepEqual(V.classesUnknown(v2, ['学生', 'シニア'])[0].plans[0].days[0].prices, { 学生会員: 100, 学生: '?', 会員: 120, シニア: '?', 一般: 150 });
});

test('実データ G2-conv-02: be-0613・be-0701・be-0994 はシニアの金額を出さない。be-0984（シニアは会員・非会員同一）はシニアを残す', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const shops = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8')).shops;
  const numeric = (row, who) => row.status === 'priced' && row.tables.some((t) => t !== '?' && t.plans.some((p) => {
    const c = (p.customers ?? t.customers).indexOf(who);
    return c >= 0 && (p.rows ?? []).some((r) => typeof r.prices[c] === 'number');
  }));
  let checked = 0;
  for (const id of ['be-0613', 'be-0701', 'be-0994']) {
    if (!shops[id]) continue;
    assert.ok(V.memberOnlyClasses(shops[id]).includes('シニア'), id);
    const row = V.convertShop(id, shops[id], { today: TODAY, precedence: PREC });
    assert.equal(numeric(row, 'シニア'), false, id);
    assert.equal(numeric(row, '学生'), false, id);
    if (row.status === 'priced') checked += 1;
  }
  assert.ok(checked >= 2, `金額のある対象の店 ${checked}`);
  if (shops['be-0984']) {
    assert.ok(!V.memberOnlyClasses(shops['be-0984']).includes('シニア'));
    const row = V.convertShop('be-0984', shops['be-0984'], { today: TODAY, precedence: PREC });
    if (row.status === 'priced' && (shops['be-0984'].sections ?? []).some((s) => (s.rows ?? []).some((r) => /シニア/.test(r[0] ?? '')))) assert.ok(numeric(row, 'シニア'));
  }
});

test('シニアの料金が会員の料金だと書いた店は、表全体のことでなくてもシニアを "?"（会員でないシニアに会員の金額を確定で出さない）', () => {
  const classes = (note, priceNotes = []) => V.memberOnlyClasses({ sections: [{ note }], price_notes: priceNotes });
  // v2 の「学割は会員料金」に当たる店（学生の列は作らない）: シニアだけ "?"
  for (const note of [
    '※学割・シニア料金は会員様料金です',
    '※学割・シニア料金・ひとりカラオケ料金は会員様料金です',
    '上記の学割・シニア・一人カラオケ料金は会員価格となります',
    '上記「学生料金・シニア料金」・「ひとりカラオケ料金」は、会員様料金となります',
    '学生、シニア、ひとりカラオケの料金は会員様料金の表記です',
    '※学割・シニア料金は会員ソフトドリンクバー付き料金です',
  ]) assert.ok(classes(note).includes('シニア'), note);
  // 学割が会員でない学生にも効くか決められない店（学生も "?"）
  for (const note of [
    '学生・シニア料金は学生・シニア会員様の料金です',
    '学生・シニア料金をご利用の際は会員登録・提示が必要となります',
    '学生・シニア様料金をご利用するには会員登録が必要となります',
    '学割、シニアの料金は会員様向け料金です',
  ]) assert.deepEqual(classes(note), ['学生', 'シニア'], note);
  // シニアの料金のことでない文・金額の並び・シニアは同じと書いた店は、今までどおり
  for (const note of [
    '・シニア料金は会員、非会員同一料金です',
    '・上記の学割・ひとり料金は会員価格です・シニア料金は会員、非会員同一料金です',
    '日・祝日 18:00~フリータイム 学生・シニア 2,200円 会員 2,500円 一般 3,100円',
    '金曜・祝前日はシニア様、会員様共に税込880円となります',
    '・朝カラはアプリ会員様・LINE会員様・シニア様が対象となります ・朝カラ実施時間に各種フリータイムをご利用の場合は、 朝カラ料金+各種フリータイム料金でのご案内となります',
    'ひとりカラオケ料金は、会員様料金となります',
    'シニア料金は60歳以上の方が対象です。会員登録は無料です',
  ]) assert.ok(!classes(note).includes('シニア'), note);
  assert.deepEqual(classes('・学生会員様、シニア会員様はワンドリンク不要'), ['学生']);   // 学生は今までどおり（studentRule）。シニアは料金の文でない
});

test('実データ: 「学割・シニア料金は会員様料金です」の店（be-0845・be-1001・be-0696）はシニアの金額を出さない。会員・一般は残る', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const shops = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8')).shops;
  const numeric = (row, who) => row.status === 'priced' && row.tables.some((t) => t !== '?' && t.plans.some((p) => {
    const c = (p.customers ?? t.customers).indexOf(who);
    return c >= 0 && (p.rows ?? []).some((r) => typeof r.prices[c] === 'number');
  }));
  let checked = 0;
  for (const id of ['be-0845', 'be-1001', 'be-0696']) {
    if (!shops[id]) continue;
    assert.ok(V.memberOnlyClasses(shops[id]).includes('シニア'), id);
    const row = V.convertShop(id, shops[id], { today: TODAY, precedence: PREC });
    assert.equal(numeric(row, 'シニア'), false, id);
    if (row.status === 'priced') { checked += 1; assert.ok(numeric(row, '会員'), id); }
  }
  assert.ok(checked >= 1, `金額のある対象の店 ${checked}`);
});

test('切り替えの口: datedTables false（DATED_TABLES を切ったとき）は日付つきの表を使わず、その日付は期間 "?"（770a8c6 より前の動き）', () => {
  assert.equal(V.DATED_TABLES, true);
  const off = (id, shop = DATED[id]) => V.convertShop(id, shop, { today: TODAY, precedence: PREC, datedTables: false });
  assert.deepEqual([off('be-0920').status, off('be-0920').reason], ['unknown', 'period_no_table']);
  const r = off('be-1193');
  assert.equal(r.status, 'priced');
  assert.equal(r.schedule.regular.base, 0);
  assert.ok(r.schedule.regular.periods.every((p) => p.table === '?'));
  for (const date of ['2026-11-30', '2026-12-05', '2026-12-24', '2027-01-09']) assert.equal(V.quotable(r, date).ok, false, date);
  assert.ok(V.quotable(r, '2026-11-29').ok);
  // どの店も、切ると日付つきの表の期間が無くなり、金額の出る日は切らないときより多くならない
  for (const [id, shop] of [...Object.entries(DATED), ...Object.entries(R4)]) {
    const a = off(id, shop);
    const b = V.convertShop(id, shop, { today: TODAY, precedence: PREC });
    if (a.status === 'priced') assert.ok(a.schedule.regular.periods.every((p) => p.label !== DATED_PERIOD), id);
    for (let day = L.dayNumber('2026-11-25'); day <= L.dayNumber('2027-01-31'); day += 1) {
      const date = L.fromDayNumber(day);
      if (V.quotable(a, date).ok) assert.ok(V.quotable(b, date).ok, `${id} ${date}`);
    }
  }
  // 全店の変換（convertAll）にも渡る
  assert.equal(V.convertAll({ shops: { 'be-0920': DATED['be-0920'] } }, { today: TODAY, datedTables: false })[0].reason, 'period_no_table');
});

// checked_at を n 日進めて読み直したとき、日付つきの表（label が公式の日付つきの料金表）が、元の読みの日付つきの日の外に当たらず、
// 同じ日は同じ表。元の日付つきの日（読み直した日の前日以降）に、通常の表（元と違う金額）を出さない
function datedShiftProblems(source, shifts) {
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
    const before = V.convertShop(id, shop, { today: TODAY, precedence: PREC });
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

test('BE-02: checked_at を 1・3・7・30・200 日進めても、日付つきの表は別の年・別の日に当たらず、期間の中で通常の金額を出さない（見本）', () => {
  assert.deepEqual(datedShiftProblems({ ...DATED, ...R4 }, [1, 3, 7, 30, 200]), []);
});

test('実データ: checked_at を 1・3・7・30・200 日進めても、日付つきの表は別の年・別の日に当たらず、期間の中で通常の金額を出さない', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const bigecho = Object.fromEntries(Object.entries(source.shops).filter(([id]) => id.startsWith('be-')));
  assert.deepEqual(datedShiftProblems(bigecho, [1, 3, 7, 30, 200]), []);
});

// ---- content_at（料金の内容が最後に変わった日時）で日付つきの表の年を決める ----
// ページが変わらないまま checked_at だけ進んだ記録（content_at は元の取った日のまま）で、日付つきの表が翌年の同じ月日に当たらない
function staleShiftProblems(source, shifts, move = (shop, n) => ({ ...shop, content_at: shop.checked_at, checked_at: shop.checked_at + n * 86400 })) {
  const problems = [];
  let shops = 0;
  const parts = (row) => [row.schedule.regular, ...(row.schedule.solo ? [row.schedule.solo] : [])];
  for (const [id, shop] of Object.entries(source)) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const before = V.convertShop(id, shop, { today: TODAY, precedence: PREC });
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

test('content_at: 内容が同じまま checked_at だけ 200・370 日進んでも、日付つきの表は翌年の日に当たらない（見本）', () => {
  const { shops, problems } = staleShiftProblems({ ...DATED, ...R4 }, [200, 370]);
  assert.ok(shops >= 4, `日付つきの表を読む見本の店 ${shops}`);
  assert.deepEqual(problems, []);
});

test('実データ: content_at が同じまま checked_at だけ 200・370 日進んでも、日付つきの表は翌年の日に当たらない', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const bigecho = Object.fromEntries(Object.entries(source.shops).filter(([id]) => id.startsWith('be-')));
  const { shops, problems } = staleShiftProblems(bigecho, [200, 370]);
  assert.ok(shops >= 40, `日付つきの表を読む店 ${shops}`);
  assert.deepEqual(problems, []);
});

test('content_at: 内容の変わった記録（content_at が取った日と同じか少し前）は今までどおり読む。おかしい content_at は使わない', () => {
  const source = { ...DATED, ...R4 };
  let compared = 0;
  for (const [id, shop] of Object.entries(source)) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const plain = JSON.stringify(V.convertShop(id, shop, { today: TODAY, precedence: PREC }));
    const same = (extra, label) => assert.equal(JSON.stringify(V.convertShop(id, { ...shop, ...extra }, { today: TODAY, precedence: PREC })), plain, `${id} ${label}`);
    same({ content_at: shop.checked_at }, '取った日と同じ');
    same({ content_at: shop.checked_at - 3600 }, '1 時間前');
    same({ content_at: shop.checked_at + 86400 * 3 }, '取った日より後（使わない）');
    same({ content_at: String(shop.checked_at - 86400 * 400) }, '文字列（使わない）');
    same({ content_at: 0 }, '0（使わない）');
    const noChecked = { ...shop, checked_at: undefined };
    assert.equal(JSON.stringify(V.convertShop(id, { ...noChecked, content_at: shop.checked_at - 86400 * 400 }, { today: TODAY, precedence: PREC })),
      JSON.stringify(V.convertShop(id, noChecked, { today: TODAY, precedence: PREC })), `${id} checked_at が無い（使わない）`);
    compared += 1;
  }
  assert.ok(compared >= 10);
  // 内容が変わって取り直した記録（content_at = 新しい checked_at）は、1 年後でもその年の表として読む
  const shop = R4['be-1071'];
  const later = shop.checked_at + 364 * 86400;
  const row = V.convertShop('be-1071', { ...shop, checked_at: later, content_at: later }, { today: TODAY, precedence: PREC });
  assert.equal(row.status, 'priced');
  assert.ok(row.schedule.regular.periods.some((p) => p.label === DATED_PERIOD && p.table !== '?' && p.from >= '2027-11-01'));
});

// ---- dated_since（表ごとの、その見出しと日付を最初に見た日時。IMUTATE2-03） ----
// ほかの表・金額・お知らせが変わって content_at が進んでも、同じ見出しと日付の表は最初に見た日を基準にする
const keepDatedSince = (shop, n) => {
  const later = shop.checked_at + n * 86400;
  const since = Object.fromEntries((shop.sections ?? []).filter(V.isDatedSlotSection).map((section) => [V.datedSectionKey(section), shop.checked_at]));
  return { ...shop, checked_at: later, content_at: later, dated_since: since };
};
const changedElsewhere = (shop, n) => ({ ...shop, checked_at: shop.checked_at + n * 86400, content_at: shop.checked_at + n * 86400 });

test('dated_since: ほかの表が変わって content_at が進んでも、同じ見出しと日付の表は翌年の日に当たらない（見本）', () => {
  const { shops, problems } = staleShiftProblems({ ...DATED, ...R4 }, [200, 330, 370], keepDatedSince);
  assert.ok(shops >= 4, `日付つきの表を読む見本の店 ${shops}`);
  assert.deepEqual(problems, []);
  // dated_since が無いと（content_at だけ）翌年の日に当たる店がある（この試験が効いていることの確かめ）
  assert.ok(staleShiftProblems({ ...DATED, ...R4 }, [330, 370], changedElsewhere).problems.length > 0);
});

test('実データ: ほかの表が変わって content_at が進んでも、dated_since のある日付つきの表は翌年の日に当たらない', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const bigecho = Object.fromEntries(Object.entries(source.shops).filter(([id]) => id.startsWith('be-')));
  const { shops, problems } = staleShiftProblems(bigecho, [200, 330, 370], keepDatedSince);
  assert.ok(shops >= 40, `日付つきの表を読む店 ${shops}`);
  assert.deepEqual(problems, []);
});

test('dated_since: 取った日と同じ値は今までどおり。おかしい値・ほかの表の鍵・checked_at の無い記録は使わない（content_at に戻る）', () => {
  let compared = 0;
  for (const [id, shop] of Object.entries({ ...DATED, ...R4 })) {
    if (!Number.isInteger(shop.checked_at)) continue;
    const keys = (shop.sections ?? []).filter(V.isDatedSlotSection).map(V.datedSectionKey);
    if (!keys.length) continue;
    const plain = JSON.stringify(V.convertShop(id, shop, { today: TODAY, precedence: PREC }));
    const same = (since, label, extra = {}) => assert.equal(JSON.stringify(V.convertShop(id, { ...shop, dated_since: since, ...extra }, { today: TODAY, precedence: PREC })), plain, `${id} ${label}`);
    const all = (value) => Object.fromEntries(keys.map((key) => [key, value]));
    same(all(shop.checked_at), '取った日と同じ');
    same(all(shop.checked_at + 86400 * 3), '取った日より後（使わない）');
    same(all(String(shop.checked_at - 86400 * 400)), '文字列（使わない）');
    same(all(0), '0（使わない）');
    same({ '0000000000000000': shop.checked_at - 86400 * 400 }, 'ほかの表の鍵（使わない）');
    same([shop.checked_at - 86400 * 400], '配列（使わない）');
    const noChecked = { ...shop, checked_at: undefined };
    assert.equal(JSON.stringify(V.convertShop(id, { ...noChecked, dated_since: all(shop.checked_at - 86400 * 400) }, { today: TODAY, precedence: PREC })),
      JSON.stringify(V.convertShop(id, noChecked, { today: TODAY, precedence: PREC })), `${id} checked_at が無い（使わない）`);
    compared += 1;
  }
  assert.ok(compared >= 4);
});

test('dated_since の鍵: update_chain_prices.py の section_key と同じ値（tests/test_update_chain_prices.py も同じ値を確かめる）', () => {
  // 鍵は見出し・日付の欄と行のセルの文字（G1-conv-03: 同じ見出しの表の金額だけを今年の分に直したら、新しい表として基準の日を進める）
  const dated = { heading: '30分料金(税込)(11/27~12/3)', time: 'OPEN~18:00', title: null, header: ['', '月～金', '土・日・祝'], rows: [['会員', '100円', '200円']] };
  assert.equal(V.datedSectionKey(dated), 'd2397bddcb77b86a');
  assert.equal(V.datedSectionKey({}), 'a5d5a700cd167c2c');
  assert.equal(V.datedSectionKey({ ...dated, rows: [['会員', '100円', null, 3], 'x'] }), '87415684963c4935');
  // 文字列でない値は null と同じ
  assert.equal(V.datedSectionKey({ heading: 3, header: 'x', rows: 'x' }), V.datedSectionKey({}));
  // 金額が変われば別の鍵。注記（note）だけの変化では変わらない
  assert.notEqual(V.datedSectionKey({ ...dated, rows: [['会員', '80円', '200円']] }), V.datedSectionKey(dated));
  assert.equal(V.datedSectionKey({ ...dated, note: '※お知らせ' }), V.datedSectionKey(dated));
});

test('実データ: 取得が dated_since を付ける表（update_chain_prices.py の DATED_HINT）は、変換が日付つきの表と読むものを全部含む', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const py = readFileSync(join(ROOT, 'scripts', 'update_chain_prices.py'), 'utf8');
  const hint = new RegExp(/^DATED_HINT = re\.compile\(r"(.+)"\)$/m.exec(py)[1]);
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  let dated = 0;
  for (const [id, shop] of Object.entries(source.shops)) {
    if (!id.startsWith('be-')) continue;
    for (const section of shop.sections ?? []) {
      if (!V.isDatedSlotSection(section)) continue;
      dated += 1;
      const texts = [section.time, section.title, section.heading, ...(Array.isArray(section.header) ? section.header.slice(1) : [])];
      assert.ok(texts.some((text) => typeof text === 'string' && hint.test(text.normalize('NFKC'))), `${id} ${section.heading} ${section.time}`);
    }
  }
  assert.ok(dated >= 40, `日付つきの表 ${dated}`);
});
