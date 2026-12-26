// scripts/v3/cotedazur.mjs の試験。通信しない。今日の日付は引数で渡す。
// 実行: node --test tests/v3_cotedazur.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as L from '../scripts/v3/lib.mjs';
import { convertCotedazur, convertShop, drinkBarOf, officialLastDay, parseLabel, parseStudentOnly, parseTitle } from '../scripts/v3/cotedazur.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'source', 'cotedazur_prices.json');
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'v3', 'cotedazur');
// 公式の JSON の実データ（2026-12-02 03:50 に読んだ元データから、試験に使う項目だけを写したもの）
const REAL = () => JSON.parse(readFileSync(join(FIXTURES, 'real_items_20261202.json'), 'utf8'));
const REAL_REF = '2026-12-02';
const TODAY = '2026-11-30';
const REF = '2026-11-28'; // データを取った日（label の年を決める）
const NOTE = '・カード会員ご入会の際は、お一人様につき385円頂戴いたします。\n ・価格はすべて税込です。\n ・フリータイムは最低3時間保証、混雑状況に応じてご利用を制限させていただきます。';
const SOLO_NOTE = `${NOTE}\n・曜日・時間帯によって、ひとりカラオケのご利用をお断りさせていただく場合がございます。`;

// ---- 見本のデータ（公式の JSON の形） ----

const blankGroup = () => ({
  student_30: '', normal_30: '', ordinary_30: '',
  freetime1_title: '', freetime1_normal: '', freetime1_student: '', freetime1_ordinary: '',
  freetime2_title: '', freetime2_normal: '', freetime2_student: '', freetime2_ordinary: '',
  ftfd_premium: '', ftfd_casual: '', ftfd_soft: '', ftfd_light: '',
  asakara_text: '', asakara_tax: '', asakara_annotation_note: '',
  student_only_freetime1_text: '', student_only_freetime1_tax: '',
});
const group = (slot, extra = {}) => [{
  ...blankGroup(),
  ...(slot ? { student_30: slot[0], normal_30: slot[1], ordinary_30: slot[2] } : {}),
  ...extra,
}];
const noonFree = (prices, title = 'フリータイム\n OPEN〜20:00\n (18:00まで受付)') => ({
  freetime1_title: title, freetime1_student: prices[0], freetime1_normal: prices[1], freetime1_ordinary: prices[2],
});
const nightFree = (prices, title = 'フリータイム\n 18:00〜CLOSE') => noonFree(prices, title);
const DRINK = [{ drink_type: '1ドリンクオーダー', drink_type_text: 'ソフトクリーム付ドリンクバー', drink_type_tax: '590' }];
const FREE_DRINK = [{ drink_type: 'ソフトクリーム付ドリンクバー無料', drink_type_text: '', drink_type_tax: '' }];

// split: true なら昼夜の平日側・週末側、そうでなければ平日側だけに入れる
function item(label, { split = false, noon = [250, 350, 450], noonWe = [300, 400, 500], night = [330, 430, 530],
  nightWe = [400, 500, 600], solo = null, free = true, switching = '18:00:00', drink = DRINK, note = NOTE } = {}) {
  const soloOf = solo ?? { noon: noon.map((n) => n + 100), noonWe: noonWe.map((n) => n + 100), night: night.map((n) => n + 100), nightWe: nightWe.map((n) => n + 100) };
  const fr = (prices, f) => (free ? f(prices.map((n) => n * 5)) : {});
  const make = (prefix, p) => ({
    [`${prefix}noon_weekday`]: group(p.noon, fr(p.noon, noonFree)),
    [`${prefix}noon_weekend`]: split ? group(p.noonWe, fr(p.noonWe, noonFree)) : group(null),
    [`${prefix}night_weekday`]: group(p.night, fr(p.night, nightFree)),
    [`${prefix}night_weekend`]: split ? group(p.nightWe, fr(p.nightWe, nightFree)) : group(null),
  });
  return {
    label_name: label,
    start_date_time: '2026-10-01 10:00',
    end_date_time: '',
    switching_noon: 'OPEN',
    switching_night: 'CLOSE',
    switching_time: switching,
    day_of_week_select: split ? true : '',
    noon_drink: drink,
    night_drink: drink,
    price_under_annotation_note: '',
    all_annotation_note: note,
    ...make('', { noon, noonWe, night, nightWe }),
    ...make('solo_', soloOf),
    solo_price_under_annotation_note: '',
    solo_all_annotation_note: SOLO_NOTE,
  };
}

const shopOf = (plans, extra = {}) => ({ shop_code: 10101, shop_name: '見本店', price_plan: plans, checked_at: Date.UTC(2026, 10, 28, 3) / 1000, ...extra });
const convert = (shop, today = TODAY) => convertShop('cd-10101', shop, { today, ref: REF });
const rowOf = (shop, today) => convert(shop, today).row;

// 日付 → 表の番号（期間から。lib の pickRows と同じく日付の属性は使わない）
function tableOn(part, date) {
  for (const period of part.periods) {
    if ((period.from === null || period.from <= date) && (period.to === null || date <= period.to)) return period.table;
  }
  return part.base;
}

const CALENDAR = () => [
  item('本日～12月3日までの料金', { split: true }),
  item('12月4日', { noon: [260, 360, 460], night: [350, 500, 600] }),
  item('12月5日～6日', { noon: [270, 370, 470], night: [360, 510, 610] }),
  item('12月11日、14日～17日', { noon: [280, 380, 480], night: [370, 520, 620] }),
  item('1月12日以降の料金', { split: true }),
];

const holidays = new Set(['2026-12-23']); // 試験用の祝日

// ---- label_name ----

test('label_name を日付の集合にする（本日・一覧・年またぎ・以降）', () => {
  const ranges = (label) => parseLabel(label, REF)?.ranges;
  assert.deepEqual(ranges('本日～11月29日までの料金'), [{ from: 'TODAY', to: '2026-11-29' }]);
  assert.deepEqual(ranges('12月4日'), [{ from: '2026-12-04', to: '2026-12-04' }]);
  assert.deepEqual(ranges('12月5日～6日'), [{ from: '2026-12-05', to: '2026-12-06' }]);
  assert.deepEqual(ranges('12月11日、14日～17日'), [
    { from: '2026-12-11', to: '2026-12-11' }, { from: '2026-12-14', to: '2026-12-17' }]);
  assert.deepEqual(ranges('12月12日～13日、19日～20日'), [
    { from: '2026-12-12', to: '2026-12-13' }, { from: '2026-12-19', to: '2026-12-20' }]);
  assert.deepEqual(ranges('12月26日～1月3日'), [{ from: '2026-12-26', to: '2027-01-03' }]);
  assert.deepEqual(ranges('12月31日～1月3日'), [{ from: '2026-12-31', to: '2027-01-03' }]);
  assert.deepEqual(ranges('1月8日'), [{ from: '2027-01-08', to: '2027-01-08' }]);
  assert.deepEqual(ranges('1月12日以降の料金'), [{ from: '2027-01-12', to: null }]);
  assert.deepEqual(ranges('本日～11月23日、29日の料金'), [
    { from: 'TODAY', to: '2026-11-23' }, { from: '2026-11-29', to: '2026-11-29' }]);
  assert.deepEqual(ranges('本日～11月23日、11/25～28日の料金'), [
    { from: 'TODAY', to: '2026-11-23' }, { from: '2026-11-25', to: '2026-11-28' }]);
  assert.deepEqual(parseLabel('通常料金', REF), { regular: true });
});

test('label_name が読めなければ null（日付の無い言葉・月の分からない日・終わりだけ）', () => {
  for (const label of ['特別料金', '14日～17日', '11月29日まで', '本日', '2月30日', '']) {
    assert.equal(parseLabel(label, REF), null, label);
  }
});

test('データを取った日を基準に年を決める（1 月は翌年）', () => {
  assert.deepEqual(parseLabel('1月8日', '2026-11-28').ranges, [{ from: '2027-01-08', to: '2027-01-08' }]);
  assert.deepEqual(parseLabel('11月27日', '2026-11-28').ranges, [{ from: '2026-11-27', to: '2026-11-27' }]);
});

// ---- カレンダー ----

test('カレンダーを日付で効く期間にする（本日は始まりなし、以降は終わりなし）', () => {
  const row = rowOf(shopOf(CALENDAR()));
  assert.equal(row.status, 'priced');
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  const { base, periods } = row.schedule.regular;
  assert.equal(base, '?');
  assert.deepEqual(periods.map((p) => [p.from, p.to, p.label]), [
    [null, '2026-12-03', '本日～12月3日までの料金'],
    ['2026-12-04', '2026-12-04', '12月4日'],
    ['2026-12-05', '2026-12-06', '12月5日～6日'],
    ['2026-12-11', '2026-12-11', '12月11日、14日～17日'],
    ['2026-12-14', '2026-12-17', '12月11日、14日～17日'],
    ['2027-01-12', null, '1月12日以降の料金'],
  ]);
  // カレンダーに無い日（12/7〜12/10、12/18〜1/11）は期間の外 = 不明（base が "?"）
  assert.equal(tableOn(row.schedule.regular, '2026-12-08'), '?');
  assert.equal(tableOn(row.schedule.regular, '2026-12-20'), '?');
  // 以降の項目の表は、本日の項目（split の通常の表）と同じなので 1 つにまとめる
  assert.equal(periods[0].table, periods.at(-1).table);
  assert.equal(L.dayNumber('2027-01-12') > L.dayNumber(periods.at(-2).to), true);
});

test('終わりのない項目が無ければ、最後の日の翌日から calendar_end（不明）', () => {
  const plans = CALENDAR().slice(0, 4);
  const { schedule } = rowOf(shopOf(plans));
  assert.deepEqual(schedule.regular.periods.at(-1), {
    from: '2026-12-18', to: null, table: '?', label: '公式の料金カレンダーの外', reason: 'calendar_end',
  });
  assert.equal(tableOn(schedule.regular, '2027-02-01'), '?');
});

test('終わった項目も捨てない（公式の JSON に残っている間は期間に残す。変換する日で本体を変えない）', () => {
  const plans = [
    item('本日～11月29日までの料金', { split: true }), // 読んだ日（11/28）から 11/29
    item('11月27日'), // 読んだ日より前に終わった項目も残す
    item('11月30日～12月3日'),
  ];
  const { schedule } = rowOf(shopOf(plans));
  assert.deepEqual(schedule.regular.periods.map((p) => [p.from, p.to]), [
    ['2026-11-27', '2026-11-27'], ['2026-11-28', '2026-11-29'], ['2026-11-30', '2026-12-03'], ['2026-12-04', null]]);
  // 変換する日を変えても同じ（項目が終わった後も）
  for (const today of ['2026-11-28', '2026-12-05', '2027-02-01']) {
    assert.equal(L.canonicalJson(rowOf(shopOf(plans), today)), L.canonicalJson(rowOf(shopOf(plans))), today);
  }
});

test('本日～ の期間は変換する日に依らない: 同じ元データなら、項目が終わった後も本体がバイト単位で同じ', () => {
  const shop = shopOf(CALENDAR()); // 本日～12月3日・12月4日・…・1月12日以降
  const rows = Array.from({ length: 60 }, (_, i) => L.canonicalJson(rowOf(shop, L.addDays('2026-11-28', i))));
  assert.equal(new Set(rows).size, 1);
  // 本日の期間は最初の期間で、始まりなし（SPEC 5.8: from null は最初の期間だけ）
  const first = rowOf(shop, '2026-12-05').schedule.regular.periods;
  assert.deepEqual([first[0].from, first[0].to], [null, '2026-12-03']);
  assert.ok(first.slice(1).every((p) => p.from !== null));
  // 「本日」は読んだ日（ref）。最初の期間なので始まりなしになり、読んだ日が違っても同じ
  const later = convertShop('cd-10101', shop, { today: TODAY, ref: '2026-11-30' }).row;
  assert.equal(L.canonicalJson(later), rows[0]);
});

test('本日～ の項目より前に始まる日付の項目があれば、本日の期間は読んだ日から（始まりなしにしない）', () => {
  const plans = [item('本日～12月3日までの料金'), item('11月27日', { noon: [260, 360, 460] })];
  const row = rowOf(shopOf(plans)); // 11/27 は終わった項目でも残る
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to]), [
    ['2026-11-27', '2026-11-27'], ['2026-11-28', '2026-12-03'], ['2026-12-04', null]]);
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
});

test('今の元データ: 変換する日を進めても本体がバイト単位で同じ（以前は 12/1・12/3・12/5 に期間の終わった店の行が変わった）', { skip: !existsSync(SOURCE) }, () => {
  const source = JSON.parse(readFileSync(SOURCE, 'utf8'));
  const chainIds = Object.keys(source.shops);
  const body = (today) => convertCotedazur(source, { today, chainIds }).rows.map((row) => L.canonicalJson(row)).join('\n');
  const first = body(TODAY);
  // 1 日ずつの全部（11/30〜12/31）は時間が掛かるので、以前に変わった日と月末・年明けを見る
  for (const today of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-05', '2026-12-15', '2026-12-31', '2027-01-15']) {
    assert.ok(body(today) === first, `${today} に本体が変わった`);
  }
});

test('読んだ日の前日より後に使える項目が 1 つも無い店は period_no_table（変換する日に依らない）', () => {
  const shop = shopOf([item('11月20日～22日'), item('本日～11月24日')]); // 読んだ日 11/28
  for (const today of [TODAY, '2026-11-21']) {
    assert.deepEqual(rowOf(shop, today), {
      id: 'cd-10101', status: 'unknown', reason: 'period_no_table', detail: 'カレンダーに公式を読んだ日以降の料金が無い',
    });
  }
  // 読んだ日の前日（11/27。前夜の続き）に終わる項目があれば配る
  assert.equal(rowOf(shopOf([item('11月20日～27日')])).status, 'priced');
});

test('読んだ日: 店の checked_at、無ければ元データの updated_at、どちらも無いときだけ変換する日', () => {
  const plans = () => [item('本日～12月3日までの料金'), item('11月20日', { noon: [260, 360, 460] })];
  const todayPeriod = (source, today) => convertCotedazur(source, { today, chainIds: [] }).rows[0].schedule.regular.periods[1];
  const noChecked = shopOf(plans(), { checked_at: undefined });
  const updated = Date.UTC(2026, 10, 25, 3) / 1000; // 2026-11-25 12:00（日本時間）
  assert.equal(todayPeriod({ shops: { 'cd-1': shopOf(plans()) } }, TODAY).from, '2026-11-28');
  assert.equal(todayPeriod({ updated_at: updated, shops: { 'cd-1': noChecked } }, TODAY).from, '2026-11-25');
  assert.equal(todayPeriod({ updated_at: updated, shops: { 'cd-1': noChecked } }, '2026-12-20').from, '2026-11-25');
  assert.equal(todayPeriod({ shops: { 'cd-1': noChecked } }, TODAY).from, TODAY); // どちらも無いときだけ変換する日
});

test('同じ日が 2 つの項目に入っていて表が違えば、期間の table は配列（幅）', () => {
  const plans = [item('12月4日～5日', { noon: [260, 360, 460] }), item('12月5日～6日', { noon: [270, 370, 470] })];
  const { schedule } = rowOf(shopOf(plans));
  assert.deepEqual(schedule.regular.periods.map((p) => [p.from, p.to, Array.isArray(p.table)]), [
    ['2026-12-04', '2026-12-04', false], ['2026-12-05', '2026-12-05', true], ['2026-12-06', '2026-12-06', false],
    ['2026-12-07', null, false]]);
});

// ---- 曜日の区分 ----

test('曜日で分ける項目: 行の曜日は列の見出しどおり（昼 土日祝／月火水木金祝前、夜 金土日祝祝前／月火水木）。rest にしない', () => {
  const row = rowOf(shopOf(CALENDAR()));
  const table = row.tables[row.schedule.regular.periods[0].table];
  const [noon, , night] = [table.plans[0], null, table.plans.find((plan) => plan.group === '夜' && plan.kind === 'unit')];
  assert.deepEqual(noon.rows.map((r) => [r.label, r.days, r.prices]), [
    ['土日祝', ['sat', 'sun', 'hol'], [300, 400, 500]], ['月火水木金祝前', ['mon', 'tue', 'wed', 'thu', 'fri', 'pre_hol'], [250, 350, 450]]]);
  assert.deepEqual(night.rows.map((r) => [r.label, r.days, r.prices]), [
    ['金土日祝祝前', ['fri', 'sat', 'sun', 'hol', 'pre_hol'], [400, 500, 600]], ['月火水木', ['mon', 'tue', 'wed', 'thu'], [330, 430, 530]]]);
  assert.ok([noon, night].every((plan) => plan.rows.every((r) => !r.days.includes('rest'))));
  // 日の優先は common の規則（コート・ダジュールは unknown なので lib の既定。祝日 > 曜日）
  const pick = (plan, date, list = holidays) => {
    const { chosen, extra } = L.pickRows(plan.rows, L.dateAttrs(date, list));
    return [chosen.map((r) => r.label), extra.map((r) => r.label)];
  };
  assert.deepEqual(pick(noon, '2026-12-05'), [['土日祝'], []]); // 土
  assert.deepEqual(pick(noon, '2026-12-23'), [['土日祝'], []]); // 祝日（水）
  assert.deepEqual(pick(noon, '2026-12-22'), [['月火水木金祝前'], []]); // 祝前日の火（昼は平日側の列だけに祝前がある）
  assert.deepEqual(pick(night, '2026-12-03'), [['月火水木'], []]); // 木
  assert.deepEqual(pick(night, '2026-12-04'), [['金土日祝祝前'], []]); // 金
  // 公式の JSON は祝前日の扱いを書いていない（列の名前は weekday・weekend だけ）。2 つの列に当たる祝前日は片方に倒さず、
  // もう一方を extra に残す（金額が違えばエンジンは幅 day_rule_ambiguous）
  assert.deepEqual(pick(night, '2026-12-22'), [['月火水木'], ['金土日祝祝前']]); // 祝前日の火の夜
  assert.deepEqual(pick(noon, '2026-12-05', new Set(['2026-12-06'])), [['土日祝'], ['月火水木金祝前']]); // 祝前日の土の昼
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
});

test('曜日で分けない項目（空文字・false）: 週末側が空なら、平日側の金額を全日に使う', () => {
  const row = rowOf(shopOf(CALENDAR()));
  const table = row.tables[row.schedule.regular.periods[1].table]; // 12月4日
  const unit = table.plans.filter((plan) => plan.kind === 'unit');
  assert.deepEqual(unit.map((plan) => plan.rows), [
    [{ label: '全日', days: L.WEEK, prices: [260, 360, 460] }],
    [{ label: '全日', days: L.WEEK, prices: [350, 500, 600] }],
  ]);
  assert.equal(Array.isArray(row.schedule.regular.periods[1].table), false);
  // false も ''（空）と同じ
  const withFalse = shopOf([{ ...item('12月4日'), day_of_week_select: false }]);
  assert.equal(rowOf(withFalse).schedule.regular.periods[0].table, 0);
});

test('曜日タブの無い項目（day_of_week_select が true でない）は、週末側に違う金額があっても平日側の金額だけを全曜日に使う（公式の pricelist.js）', () => {
  // 公式の料金表の作り方（2026-12-02 に確かめた pricelist.js から、要る 2 行だけを抜き出したもの）: 曜日タブは day_of_week_select === true のときだけ。
  // タブが無いときは平日側（weekday）だけを表示する
  const js = readFileSync(join(FIXTURES, 'pricelist_excerpt_20261202.txt'), 'utf8');
  assert.ok(js.includes('daySelectable: plan.day_of_week_select === true'));
  assert.ok(js.includes("const weekPart = hasDayTabs() ? selectedWeekPart() : 'weekday';"));
  const plan = item('12月4日');
  plan.solo_noon_weekend = group([440, 490, 590], noonFree([1800, 2200, 2700]));
  const { row, tally } = convert(shopOf([plan]));
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  assert.equal(typeof row.schedule.solo.periods[0].table, 'number');
  const solo = row.tables[row.schedule.solo.periods[0].table];
  assert.deepEqual(solo.plans[0].rows, [{ label: '全日', days: L.WEEK, prices: [350, 450, 550] }]); // 平日側
  assert.equal([...(solo.notes ?? []), ...(row.notes ?? [])].some((note) => /どちらを使うか/.test(note)), false);
  assert.equal(tally.weekendIgnoredItems, 1); // 使わなかった週末側の金額は report に数える
  // 週末側が空か平日側と同じなら数えない
  const same = item('12月4日');
  same.noon_weekend = structuredClone(same.noon_weekday);
  assert.equal(convert(shopOf([same])).tally.weekendIgnoredItems, 0);
});

test('実データ（cd-10231 藤岡店 12月4日）: 1 名様の昼の週末側（夜の金額の写し）を使わず、平日側の 320/370/470 を全曜日に使う', () => {
  const shop = REAL().shops['cd-10231'];
  const weekend = shop.price_plan[0].solo_noon_weekend[0];
  assert.deepEqual([weekend.student_30, weekend.normal_30, weekend.ordinary_30].map(Number), [440, 490, 590]);
  const row = convertShop('cd-10231', shop, { ref: REAL_REF }).row;
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  const soloRef = tableOn(row.schedule.solo, '2026-12-04');
  assert.equal(typeof soloRef, 'number');
  const slot = row.tables[soloRef].plans.filter((p) => p.kind === 'unit').map((p) => [p.group, p.rows]);
  assert.deepEqual(slot, [
    ['昼', [{ label: '全日', days: L.WEEK, prices: [320, 370, 470] }]],
    ['夜', [{ label: '全日', days: L.WEEK, prices: [440, 490, 590] }]]]);
  const free = row.tables[soloRef].plans.filter((p) => p.kind === 'free' && p.name === 'フリータイム').map((p) => [p.group, p.rows[0].prices]);
  assert.deepEqual(free, [['昼', [1750, 2030, 2580]], ['夜', [2570, 2790, 3270]]]);
});

// ---- 通常料金 1 項目 ----

test('通常料金 1 項目の店は base に表を置く（年末年始は season_unconfirmed になる）。公式の始まり（start_date_time）より前は不明の期間', () => {
  const row = rowOf(shopOf([item('通常料金', { split: true })])); // start_date_time 2026-10-01 10:00
  assert.equal(L.validateRow(row, { name: 'cotedazur', idType: 'str' }).length, 0);
  const before = { from: null, to: '2026-09-30', table: '?', label: '公式の通常料金が始まる前', reason: 'period_unknown' };
  assert.deepEqual(row.schedule.regular, { base: 0, periods: [before] });
  assert.equal(row.schedule.regular.seasons, undefined);
  assert.deepEqual(row.schedule.solo, { base: 1, periods: [before] });
  // 始まりが無ければ期間なし
  assert.deepEqual(rowOf(shopOf([{ ...item('通常料金', { split: true }), start_date_time: '' }])).schedule.regular, { base: 0, periods: [] });
});

test('通常料金の始まりが先の日でも、変換する日で base と期間を切り替えない（始まる前は不明の期間、始まった後は base）', () => {
  const plan = { ...item('通常料金', { split: true }), start_date_time: '2026-12-10 10:00' };
  const rows = ['2026-11-30', '2026-12-09', '2026-12-10', '2026-12-31'].map((today) => rowOf(shopOf([plan]), today));
  assert.equal(new Set(rows.map((row) => L.canonicalJson(row))).size, 1);
  assert.deepEqual(rows[0].schedule.regular, {
    base: 0, periods: [{ from: null, to: '2026-12-09', table: '?', label: '公式の通常料金が始まる前', reason: 'period_unknown' }],
  });
  assert.equal(tableOn(rows[0].schedule.regular, '2026-12-05'), '?');
  assert.equal(tableOn(rows[0].schedule.regular, '2026-12-10'), 0);
});

test('通常料金でも、終わりが決まっていれば期間にして base は不明。終わりは end_date_time の前日（翌日の閉店時刻なので）', () => {
  const plan = { ...item('通常料金', { split: true }), end_date_time: '2026-12-10 05:00' };
  const row = rowOf(shopOf([plan]));
  assert.equal(row.schedule.regular.base, '?');
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table]), [[null, '2026-09-30', '?'], ['2026-10-01', '2026-12-09', 0]]);
});

test('CONVC-06: end_date_time は最後の営業日の翌日の閉店時刻。12 時より前なら前日を最後の日にする', () => {
  assert.equal(officialLastDay('2026-12-02 5:00'), '2026-12-01');
  assert.equal(officialLastDay('2026-11-30 02:00'), '2026-11-29');
  assert.equal(officialLastDay('2026-11-28 7:00'), '2026-11-27');
  assert.equal(officialLastDay('2026-12-02 23:59'), '2026-12-02');
  assert.equal(officialLastDay('2026-12-02'), '2026-12-02');
  assert.equal(officialLastDay(''), null);
});

test('CONVC-06: 日付つきの項目・「以降」の項目も、end_date_time より後には使わない（以降の後は calendar_end）', () => {
  // 実データの形: 「11月30日～12月1日」の end が 2026-12-02 5:00
  const dated = { ...item('11月30日～12月1日'), end_date_time: '2026-12-02 5:00' };
  const later = { ...item('12月2日以降の料金', { noon: [260, 360, 460] }), end_date_time: '2027-01-12 05:00' };
  const row = rowOf(shopOf([dated, later]));
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.reason ?? null]), [
    ['2026-11-30', '2026-12-01', null], ['2026-12-02', '2027-01-11', null], ['2027-01-12', null, 'calendar_end']]);
  // 公式の終わりが label より前なら、終わりで切る（推測で延ばさない）
  const short = { ...item('12月4日～6日'), end_date_time: '2026-12-06 05:00' };
  assert.deepEqual(rowOf(shopOf([short])).schedule.regular.periods.map((p) => [p.from, p.to]), [
    ['2026-12-04', '2026-12-05'], ['2026-12-06', null]]);
  // 本日～ も同じ（「本日～11月29日」の end が 2026-11-30 02:00）
  const today = { ...item('本日～11月29日までの料金'), end_date_time: '2026-11-30 02:00' };
  assert.deepEqual(rowOf(shopOf([today, item('11月30日～12月3日')])).schedule.regular.periods.map((p) => [p.from, p.to]), [
    [null, '2026-11-29'], ['2026-11-30', '2026-12-03'], ['2026-12-04', null]]);
});

test('通常料金 1 項目で曜日タブが無ければ、週末側に違う金額があっても平日側の表を base に置く（幅にしない）', () => {
  const plan = item('通常料金'); // day_of_week_select が ''
  plan.solo_noon_weekend = group([440, 490, 590], noonFree([1800, 2200, 2700]));
  const row = rowOf(shopOf([plan]));
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  assert.equal(typeof row.schedule.solo.base, 'number');
  assert.deepEqual(row.schedule.solo.periods.map((p) => [p.from, p.to, p.table]), [[null, '2026-09-30', '?']]);
  assert.deepEqual(row.tables[row.schedule.solo.base].plans[0].rows[0].prices, [350, 450, 550]);
  assert.equal(typeof row.schedule.regular.base, 'number');
});

test('CONVC-05: 重なった日の label を「／」でつないでも 200 字に収める（検査に落ちない）', () => {
  const days = Array.from({ length: 31 }, (_, i) => `${i + 1}日`).join("、");
  const plans = [item(`12月${days}`), item(`12月${days}の料金`, { noon: [270, 370, 470] })];
  const row = rowOf(shopOf(plans));
  assert.equal(row.status, 'priced');
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  assert.ok(row.schedule.regular.periods.every((p) => p.label.length <= 200));
});

test('CONVC-05: 検査に通らない店・例外の店は、その店だけ conversion_error にする（チェーン全体を止めない）', () => {
  // 通常料金の始まりが終わりより後（期間の from > to）
  const reversed = { ...item('通常料金'), start_date_time: '2026-12-20 10:00', end_date_time: '2026-12-10 05:00' };
  const throwing = item('12月4日');
  Object.defineProperty(throwing, 'switching_time', { get() { throw new Error('壊れた元データ'); }, enumerable: true });
  const source = { shops: { 'cd-1': shopOf([reversed]), 'cd-2': shopOf([throwing]), 'cd-3': shopOf(CALENDAR()) } };
  const { rows, report } = convertCotedazur(source, { today: TODAY, chainIds: [] });
  assert.deepEqual(rows.map((r) => [r.id, r.status, r.reason ?? null]), [
    ['cd-1', 'unknown', 'conversion_error'], ['cd-2', 'unknown', 'conversion_error'], ['cd-3', 'priced', null]]);
  assert.match(rows[1].detail, /例外: 壊れた元データ/);
  assert.equal(report.unknown.conversion_error, 2);
  const dir = mkdtempSync(join(tmpdir(), 'cd-v3-'));
  try {
    const written = L.writeLines(join(dir, 'cotedazur.jsonl'), 'cotedazur', rows, { strict: true });
    assert.deepEqual(written.replaced, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 店ごとの不明 ----

test('金額を出せない店は unknown と理由', () => {
  const reasonOf = (shop) => convert(shop).row.reason;
  assert.equal(reasonOf({ shop_code: 1, no_price: '公式の料金JSONなし', price_plan: [] }), 'not_collected');
  assert.equal(reasonOf(shopOf([])), 'not_collected');
  assert.equal(reasonOf(shopOf([item('12月4日', { note: '・価格は税抜です。' })])), 'tax_excluded');
  assert.equal(reasonOf(shopOf([item('12月4日', { note: '・カード会員ご入会の際は385円。' })])), 'notice_unclear');
  assert.equal(reasonOf(shopOf([item('特別料金のご案内')])), 'period_undatable');
  assert.equal(reasonOf(shopOf([item('通常料金'), item('12月4日')])), 'period_undatable');
  const notice = item('12月4日');
  notice.price_under_annotation_note = '・12月24日・25日は特別料金となります。';
  assert.equal(reasonOf(shopOf([notice])), 'notice_unclear');
  assert.equal(reasonOf(shopOf([item('12月4日', { switching: '12:00:00' })])), 'unreadable');
  const blank = item('12月4日');
  for (const key of ['noon_weekday', 'night_weekday', 'solo_noon_weekday', 'solo_night_weekday']) blank[key] = group(null);
  assert.equal(reasonOf(shopOf([blank])), 'unreadable');
});

test('1 名様の金額が無い項目は、その期間の solo だけ不明', () => {
  const plans = CALENDAR();
  plans[1] = { ...plans[1], solo_noon_weekday: group(null), solo_night_weekday: group(null) };
  const { schedule } = rowOf(shopOf(plans));
  const period = schedule.solo.periods.find((p) => p.label === '12月4日');
  assert.equal(period.table, '?');
  assert.equal(period.reason, 'period_unknown');
  assert.equal(typeof schedule.regular.periods.find((p) => p.label === '12月4日').table, 'number');
});

// ---- フリータイム・パック・朝カラ・飲み物 ----

test('フリータイムの題名を窓・最終受付・条件に読む', () => {
  assert.deepEqual(parseTitle('フリータイム\n OPEN〜20:00\n (18:00まで受付)').ident, {
    kind: 'free', name: 'フリータイム', window: { from: 'OPEN', to: '20:00' }, last_entry: '18:00' });
  assert.deepEqual(parseTitle('夕方フリータイム 14:00〜21:00 (18:00まで受付)').ident.window, { from: '14:00', to: '21:00' });
  assert.deepEqual(parseTitle('フリータイム 22:00～翌5:00').ident.window, { from: '22:00', to: '29:00' });
  assert.deepEqual(parseTitle('深夜フリータイム 23:00～翌7:00').ident.window, { from: '23:00', to: '31:00' });
  assert.deepEqual(parseTitle('フリータイム 18:00～CLOSE').ident.window, { from: '18:00', to: 'CLOSE' });
  assert.deepEqual(parseTitle('フリータイム 23:00～CLOSE (27日は18:00～COSE)').ident.qualifier, '(27日は18:00～CLOSE)');
  assert.equal(parseTitle('3時間パック OPEN〜20:00 (17:00まで受付)').ident.minutes, 180);
  assert.ok(parseTitle('フリータイム 最大3時間').error);
});

test('フリータイムは窓と最終受付を持つ free のプランになり、昼夜の金額が曜日の行に入る', () => {
  const row = rowOf(shopOf(CALENDAR()));
  const table = row.tables[row.schedule.regular.periods[0].table];
  const free = table.plans.filter((plan) => plan.kind === 'free');
  assert.deepEqual(free.map((plan) => [plan.group, plan.window, plan.last_entry ?? null]), [
    ['昼', { from: 'OPEN', to: '20:00' }, '18:00'], ['夜', { from: '18:00', to: 'CLOSE' }, null]]);
  assert.deepEqual(free[0].rows.map((r) => r.prices), [[1500, 2000, 2500], [1250, 1750, 2250]]);
  assert.equal(free.every((plan) => plan.category === 'free'), true);
});

test('題名に例外の日がある（「9日は 23:00～」）プランは条件付き（見積りに使わない）', () => {
  const plan = item('12月4日');
  plan.night_weekday = group([330, 430, 530], nightFree([1800, 2100, 2600], 'フリータイム\n 23:00～CLOSE\n (9日は18:00～COSE)'));
  const row = rowOf(shopOf([plan]));
  const night = row.tables[0].plans.find((p) => p.kind === 'free' && p.group === '夜');
  assert.deepEqual(night.conditions, [{ code: 'other', text: '(9日は18:00～CLOSE)' }]);
  assert.deepEqual(night.window, { from: '23:00', to: 'CLOSE' });
});

test('読めない題名のフリータイムは持たず、report に数え、店の notes に書く（黙って落とさない。IINTENT-06）', () => {
  const plan = item('12月4日');
  plan.night_weekday = group([330, 430, 530], nightFree([1800, 2100, 2600], 'フリータイム 最大3時間'));
  const { row, tally } = convert(shopOf([plan]));
  assert.equal(row.tables[0].plans.some((p) => p.kind === 'free' && p.group === '夜'), false);
  assert.deepEqual(tally.freeUnreadable, ['夜/フリータイム 最大3時間']);
  assert.ok(row.notes.some((note) => note.includes('「フリータイム 最大3時間」は公式の題名を読み取れない')), row.notes.join('\n'));
});

test('題名の無いフリータイムの金額で、どのプランか決められないものは、店の notes に書く（IINTENT-06）', () => {
  const plan = item('12月4日', { free: false });
  plan.noon_weekday = group([250, 350, 450], { freetime2_student: 900, freetime2_normal: 1000, freetime2_ordinary: 1200 });
  const { row, tally } = convert(shopOf([plan]));
  assert.equal(tally.freeOrphan, 1);
  assert.ok(row.notes.some((note) => note.includes('題名の無いフリータイムの金額')));
});

test('CONVC-04: 学生グループ限定のフリータイムは、学生会員の列だけ "?" のプラン（会員・一般は null）。黙って落とさない', () => {
  const plan = item('12月4日');
  plan.noon_weekday = group([250, 350, 450], {
    ...noonFree([1500, 1700, 2000]),
    student_only_freetime1_text: 'OPEN～20:00（受付18:00まで） ドリンクバー込', student_only_freetime1_tax: '500',
  });
  plan.night_weekday = group([330, 430, 530], {
    ...nightFree([1800, 2100, 2600]),
    student_only_freetime1_text: '受付：18:00～CLOSE ドリンクバー込み', student_only_freetime1_tax: '1300',
  });
  const studentRow = rowOf(shopOf([plan]));
  const table = studentRow.tables[0];
  const student = table.plans.filter((p) => p.name === '学生グループ限定フリータイム');
  assert.deepEqual(student.map((p) => [p.group, p.window, p.last_entry ?? null, p.rows[0].prices, p.drink_bar, p.order_requirements ?? null]), [
    ['昼', { from: 'OPEN', to: '20:00' }, '18:00', ['?', null, null], true, null],
    ['夜', { from: '18:00', to: 'CLOSE' }, null, ['?', null, null], true, null]]);
  assert.ok(studentRow.notes.some((note) => note.includes('学生グループ限定')));
  assert.deepEqual(L.validateRow({ id: 'cd-1', status: 'priced', tables: [table], schedule: { regular: { base: 0, periods: [] } } }), []);
  // 読めない書き方は notes に書く
  assert.equal(parseStudentOnly('学生限定 500円'), null);
  plan.noon_weekday[0].student_only_freetime1_text = '学生限定 500円';
  const odd = rowOf(shopOf([plan]));
  assert.ok(odd.notes.some((note) => note.includes('「学生限定 500円」')));
  assert.equal(odd.tables[0].plans.some((p) => p.group === '昼' && p.name.startsWith('学生グループ限定')), false);
});

test('時間帯の書かれていない学生限定フリータイム（実データ cd-10231・cd-10102）は、昼の欄なので昼の時間帯の学生会員 "?" のプランにする（金額の文は表に入れない）', () => {
  const real = REAL();
  const row = convertShop('cd-10231', real.shops['cd-10231'], { ref: REAL_REF }).row;
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  const studentOf = (table) => table.plans.filter((p) => p.name.startsWith('学生グループ限定'))
    .map((p) => [p.name, p.group, p.window, p.last_entry ?? null, p.rows.map((r) => r.prices), p.drink_bar, (p.order_requirements ?? []).map((o) => o.code)]);
  // 12月5日: 昼は「中学生・高校生限定 室料600円 (ソフトクリーム付ドリンクバー+590円)」「大学生・専門学生限定 1400円 (ドリンクバー込み)」
  for (const part of ['regular', 'solo']) {
    assert.deepEqual(studentOf(row.tables[tableOn(row.schedule[part], '2026-12-05')]), [
      ['学生グループ限定フリータイム（中学生・高校生）', '昼', { from: 'OPEN', to: '18:00' }, null, [['?', null, null]], '?', ['unknown']],
      ['学生グループ限定フリータイム（大学生・専門学生）', '昼', { from: 'OPEN', to: '18:00' }, null, [['?', null, null]], true, []],
      ['学生グループ限定フリータイム', '夜', { from: '18:00', to: 'CLOSE' }, null, [['?', null, null]], true, []]], part);
  }
  // 12月4日（時間帯の書かれた形）は今までどおり
  assert.deepEqual(studentOf(row.tables[tableOn(row.schedule.regular, '2026-12-04')]).map((s) => s.slice(0, 4)), [
    ['学生グループ限定フリータイム', '昼', { from: 'OPEN', to: '20:00' }, '18:00'], ['学生グループ限定フリータイム', '夜', { from: '18:00', to: 'CLOSE' }, null]]);
  // 金額の文を「読めない」として notes に並べない（店の notes は一般の注記 1 つ）
  assert.equal((row.notes ?? []).some((note) => note.includes('室料600円') || note.includes('読み取れない')), false, JSON.stringify(row.notes));
  assert.ok(row.notes.some((note) => note.includes('時間帯の書かれていない学生限定フリータイム')), JSON.stringify(row.notes));
  // 「中学生・高校生グループ限定 室料1,000円 ソフトクリーム付きドリンクバー無料」（cd-10102）はドリンクバー込み
  const other = convertShop('cd-10102', real.shops['cd-10102'], { ref: REAL_REF }).row;
  assert.deepEqual(L.validateRow(other, { name: 'cotedazur', idType: 'str' }), []);
  assert.deepEqual(studentOf(other.tables[tableOn(other.schedule.regular, '2026-12-05')]).slice(0, 1), [
    ['学生グループ限定フリータイム（中学生・高校生）', '昼', { from: 'OPEN', to: '18:00' }, null, [['?', null, null]], true, []]]);
});

test('CONV2-05: 学生グループ限定の「受付：18:00～翌4:00」は受付の範囲（窓は閉店まで、受付の終わりは last_entry）。括弧の日の例外は条件付き', () => {
  const entry = parseStudentOnly('受付：18:00～翌4:00\n ドリンクバー込み');
  assert.deepEqual([entry.window, entry.last_entry, entry.drink], [{ from: '18:00', to: 'CLOSE' }, '28:00', { drink_bar: true }]);
  assert.equal(entry.qualifier, undefined);
  // 「受付：18:00～CLOSE」は閉店まで受付（last_entry なし）。「OPEN～20:00（受付18:00まで）」は窓と受付の終わり（今までどおり）
  const close = parseStudentOnly('受付：18:00～CLOSE\nドリンクバー込み');
  assert.deepEqual([close.window, close.last_entry], [{ from: '18:00', to: 'CLOSE' }, undefined]);
  const open = parseStudentOnly('OPEN～20:00（受付18:00まで）\nドリンクバー込');
  assert.deepEqual([open.window, open.last_entry, open.drink], [{ from: 'OPEN', to: '20:00' }, '18:00', { drink_bar: true }]);
  // 括弧の中の日の例外（「(9日は23:00～COSE)」）: その日だけ窓が違う。日付の条件を表せないので条件付き（見積りに使わない）。飲み物は読む
  const paren = parseStudentOnly('受付：18:00～CLOSE\n(9日は23:00～COSE)\nドリンクバー込み');
  assert.deepEqual([paren.window, paren.qualifier, paren.drink], [{ from: '18:00', to: 'CLOSE' }, '(9日は23:00～CLOSE)', { drink_bar: true }]);
  const plan = item('12月4日');
  plan.night_weekday = group([330, 430, 530], {
    ...nightFree([1800, 2100, 2600]),
    student_only_freetime1_text: '受付：23:00～CLOSE\n(29日は18:00～CLOSE)\nドリンクバー込み', student_only_freetime1_tax: '1300',
  });
  const row = rowOf(shopOf([plan]));
  const student = row.tables[0].plans.find((p) => p.name === '学生グループ限定フリータイム');
  assert.deepEqual(student.conditions, [{ code: 'other', text: '(29日は18:00～CLOSE)' }]);
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
});

test('ENG-01: 飲み物の注文の義務は one_order・unknown で配り、other にしない。義務でない注記（ソフトクリーム有料）は店の notes に移す', () => {
  // ドリンクバー無料と言いながらドリンクバーに追加料金が書いてある: 義務があるか決まらないので unknown（文は残す）
  for (const extra of ['ソフトクリーム付ドリンクバー＋590円\n学生会員はドリンクバー無料', 'ドリンクバー＋590円\n学生会員は無料']) {
    const row = rowOf(shopOf([item('12月4日', { drink: [{ drink_type: 'ソフトクリーム付ドリンクバー無料', drink_type_text: extra, drink_type_tax: '' }] })]));
    const plan = row.tables[0].plans[0];
    assert.equal(plan.order_requirements.length, 1, extra);
    assert.equal(plan.order_requirements[0].code, 'unknown', extra);
    assert.match(plan.order_requirements[0].text, /ドリンクバー無料/);
    assert.equal(plan.drink_bar, '?');
  }
  // 「ドリンクバー無料・ソフトクリーム有料（ソフトクリーム食べ放題＋100円）」: 飲み物の義務は無い（ドリンクバー込み）。
  // ソフトクリームは任意の追加なので order_requirements に入れず、店の notes に書く
  const cream = rowOf(shopOf([item('12月4日', { drink: [{ drink_type: 'ドリンクバー無料・ソフトクリーム有料', drink_type_text: 'ソフトクリーム食べ放題＋100円', drink_type_tax: '' }] })]));
  assert.equal(cream.tables[0].plans[0].order_requirements, undefined);
  assert.equal(cream.tables[0].plans[0].drink_bar, true);
  assert.ok(cream.notes.some((note) => note.includes('ソフトクリーム食べ放題+100円')), JSON.stringify(cream.notes));
  for (const row of [cream]) assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
});

test('飲み放題付きフリータイム（窓の書かれていない ftfd）は、店の notes に書く（IINTENT-06）', () => {
  const plan = item('12月4日');
  plan.night_weekday = group([330, 430, 530], { ...nightFree([1800, 2100, 2600]), ftfd_soft: '2500' });
  const ftfdRow = rowOf(shopOf([plan]));
  assert.ok(ftfdRow.notes.some((note) => note.includes('飲み放題付きフリータイム')));
  assert.equal(rowOf(shopOf([item("12月4日")])).notes.some((note) => note.includes('飲み放題付きフリータイム')), false);
});

test('どの表にもある注記の行は店の notes に 1 回だけ書き、表の notes には表ごとに違う行だけ残す（本体を小さくする。意味は同じ）', () => {
  const lines = NOTE.split('\n').map((line) => line.trim().replace(/^・\s*/, ''));
  const row = rowOf(shopOf(CALENDAR()));
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  assert.deepEqual(row.notes.slice(0, 3), lines);
  const soloTables = new Set(row.schedule.solo.periods.flatMap((p) => (p.table === '?' ? [] : [].concat(p.table))));
  row.tables.forEach((table, n) => {
    if (soloTables.has(n)) assert.deepEqual(table.notes, ['曜日・時間帯によって、ひとりカラオケのご利用をお断りさせていただく場合がございます。'], n);
    else assert.equal(table.notes, undefined, n);
  });
  // 表によって違う行は表に残す（ある項目だけの注記）
  const plans = CALENDAR();
  plans[1].all_annotation_note = `${NOTE}\n・この日は小学生のご利用をお断りします。`;
  const mixed = rowOf(shopOf(plans));
  assert.deepEqual(mixed.notes.slice(0, 3), lines);
  const withLine = mixed.tables.filter((table) => (table.notes ?? []).includes('この日は小学生のご利用をお断りします。'));
  assert.equal(withLine.length, 1);
  assert.equal(mixed.notes.includes('この日は小学生のご利用をお断りします。'), false);
});

test('3時間パックは、受付の終わり＋3 時間が窓の終わりに合うときだけ金額を出す（合わなければ "?"）', () => {
  const make = (accept) => {
    const plan = item('12月4日');
    plan.noon_weekday = group([250, 350, 450], noonFree([1500, 1700, 2000], `3時間パック OPEN〜20:00 (${accept}まで受付)`));
    return rowOf(shopOf([plan])).tables[0].plans.find((p) => p.kind === 'pack');
  };
  const fit = make('17:00');
  assert.equal(fit.minutes, 180);
  assert.deepEqual(fit.rows[0].prices, [1500, 1700, 2000]);
  assert.equal(fit.category, 'pack');
  assert.deepEqual(make('18:00').rows[0].prices, ['?', '?', '?']);
});

test('朝カラ（3時間＋ドリンク）は、窓 = 受付の終わり＋3 時間のパック。会員以外 +500 円は 一般 だけ', () => {
  const plan = item('12月4日');
  plan.noon_weekday = group([250, 350, 450], {
    ...noonFree([1500, 1700, 2000]),
    asakara_text: '受付：OPEN～10:00\n カラオケ3時間＋ドリンクバー付き', asakara_tax: 800,
    asakara_annotation_note: '・会員以外のお客様は＋500円が加算されます。\n・お時間の延長は承っておりません。',
  });
  const pack = rowOf(shopOf([plan])).tables[0].plans.find((p) => p.name === '朝カラ（3時間）');
  assert.deepEqual(pack.window, { from: 'OPEN', to: '13:00' });
  assert.equal(pack.last_entry, '10:00');
  assert.deepEqual(pack.rows[0].prices, [800, 800, 1300]);
  // 注記が違えば 一般 は不明
  plan.noon_weekday[0].asakara_annotation_note = '・お時間の延長は承っておりません。';
  const other = rowOf(shopOf([plan])).tables[0].plans.find((p) => p.name === '朝カラ（3時間）');
  assert.deepEqual(other.rows[0].prices, [800, 800, '?']);
});

test('3時間＋ドリンクの形でない朝の料金は、金額が "?" の朝のプラン（最安を誤って言わない）', () => {
  const plan = item('12月4日');
  plan.noon_weekday = group([250, 350, 450], {
    ...noonFree([1500, 1700, 2000]),
    asakara_text: '受付：AM9:00～11:29\n 30分130円+1ドリンクオーダー制\n (ソフトクリーム付ドリンクバー+600円)', asakara_tax: '',
  });
  const { row, tally } = convert(shopOf([plan]));
  const morning = row.tables[0].plans.find((p) => p.name.startsWith('朝の料金'));
  assert.deepEqual(morning.window, { from: '09:00', to: '11:29' });
  assert.deepEqual(morning.rows[0].prices, ['?', '?', '?']);
  assert.equal(morning.drink_bar, '?');
  assert.equal(morning.order_requirements[0].code, 'unknown');
  assert.equal(tally.asakaraUnread.length, 1);
});

test('CONVC-02: 朝の 30 分料金の文がある店は、30 分の時間帯を朝（OPEN～受付の終わり）で区切り、朝の 30 分を "?" にする', () => {
  // 実データ cd-10505 の形: 朝「受付：AM9:00～11:29 30分130円+1ドリンクオーダー制」、昼 230/320/400
  const plan = item('12月4日', { split: true });
  plan.noon_weekday = group([230, 320, 400], {
    ...noonFree([1290, 1790, 2800]),
    asakara_text: '受付：AM9:00～11:29\n 30分130円+1ドリンクオーダー制\n (ソフトクリーム付ドリンクバー+600円)', asakara_tax: '',
  });
  const row = rowOf(shopOf([plan]));
  assert.deepEqual(L.validateRow(row, { name: 'cotedazur', idType: 'str' }), []);
  const table = row.tables[0];
  assert.deepEqual(table.bands, [{ from: 'OPEN', to: '11:29' }, { from: '11:29', to: '18:00' }, { from: '18:00', to: 'CLOSE' }]);
  const units = table.plans.filter((p) => p.kind === 'unit');
  assert.deepEqual(units.map((p) => [p.band, p.group, p.rows.map((r) => [r.label, r.prices])]), [
    // 朝の文があるのは平日側（月火水木金祝前）だけ。土日祝の朝は昼の金額のまま
    [0, '昼', [['土日祝', [300, 400, 500]], ['月火水木金祝前', ['?', '?', '?']]]],
    [1, '昼', [['土日祝', [300, 400, 500]], ['月火水木金祝前', [230, 320, 400]]]],
    [2, '夜', [['金土日祝祝前', [400, 500, 600]], ['月火水木', [330, 430, 530]]]]]);
  assert.ok(row.notes.some((note) => note.includes('朝の時間帯の30分料金')));
  // 3 時間＋ドリンクの朝カラだけの店は、時間帯を区切らない
  const pack = item('12月4日');
  pack.noon_weekday = group([250, 350, 450], { asakara_text: '受付：OPEN～10:00 カラオケ3時間＋ドリンクバー付き', asakara_tax: 800 });
  assert.equal(rowOf(shopOf([pack])).tables[0].bands.length, 2);
});

test('CONVC-03: 朝カラの飲み物は朝カラの文から読む（ドリンクバー付き・込みは込み、1ドリンク込みは込みでない。どちらも注文の義務なし）', () => {
  const make = (text) => {
    const plan = item('12月4日'); // 昼の欄は 1ドリンクオーダー
    plan.noon_weekday = group([250, 350, 450], { asakara_text: text, asakara_tax: 800 });
    return rowOf(shopOf([plan])).tables[0].plans.find((p) => p.name === '朝カラ（3時間）');
  };
  for (const text of ['受付：OPEN～10:00 カラオケ3時間＋ドリンクバー付き', '受付：OPEN～11:00 カラオケ3時間＋ドリンクバー込み']) {
    const pack = make(text);
    assert.equal(pack.drink_bar, true, text);
    assert.equal(pack.order_requirements, undefined, text);
  }
  const one = make('受付：7:00～11:00 カラオケ3時間＋1ドリンク込み');
  assert.equal(one.drink_bar, false);
  assert.equal(one.order_requirements, undefined);
});

test('飲み物: 1 ドリンクオーダーは one_order と drink_bar false、ドリンクバー無料は義務なしと drink_bar true（07 §5）', () => {
  const one = rowOf(shopOf([item('12月4日')])).tables[0];
  assert.deepEqual(one.plans[0].order_requirements, [{ code: 'one_order', text: '1ドリンクオーダー（ソフトクリーム付ドリンクバー）' }]);
  for (const plan of one.plans) assert.equal(plan.drink_bar, false, plan.name);
  const free = rowOf(shopOf([item('12月4日', { drink: FREE_DRINK })])).tables[0];
  assert.equal(free.plans[0].order_requirements, undefined);
  for (const plan of free.plans) assert.equal(plan.drink_bar, true, plan.name);
  // ドリンクバー無料と言いながらドリンクバーに追加料金がある: 義務があるか決まらないので unknown（ENG-01）、込みかは "?"
  const odd = rowOf(shopOf([item('12月4日', { drink: [{ drink_type: 'ソフトクリーム付ドリンクバー無料', drink_type_text: 'ドリンクバー＋590円\n学生会員は無料', drink_type_tax: '' }] })])).tables[0];
  assert.equal(odd.plans[0].order_requirements[0].code, 'unknown');
  assert.equal(odd.plans[0].drink_bar, '?');
  // 学生会員だけドリンクバー無料（区分で違う）は "?"、ソフトクリームだけ有料のドリンクバー無料は true
  // 全員無料の欄に「学生会員は無料」とだけあると、全員か学生だけか決まらない
  for (const extra of ['（月〜木・祝前日は、学生会員無料）', '学生会員はドリンクバー無料']) assert.equal(drinkBarOf({ x_drink: [{ drink_type: 'ドリンクバー無料', drink_type_text: extra }] }, 'x'), '?', extra);
  const student = rowOf(shopOf([item('12月4日', { drink: [{ drink_type: '1ドリンクオーダー', drink_type_text: 'ソフトクリーム付ドリンクバー＋590円\n学生会員はドリンクバー無料', drink_type_tax: '' }] })])).tables[0];
  assert.equal(student.plans[0].drink_bar, '?');
  assert.equal(student.plans[0].order_requirements[0].code, 'one_order');
  const cream = rowOf(shopOf([item('12月4日', { drink: [{ drink_type: 'ドリンクバー無料・ソフトクリーム有料', drink_type_text: 'ソフトクリーム食べ放題＋100円', drink_type_tax: '' }] })])).tables[0];
  assert.equal(cream.plans[0].drink_bar, true);
  // 飲み物の条件が無い: 込みかも注文の義務も分からない
  const none = rowOf(shopOf([item('12月4日', { drink: [] })])).tables[0];
  assert.equal(none.plans[0].drink_bar, '?');
  assert.equal(none.plans[0].order_requirements[0].code, 'unknown');
  for (const table of [one, free, odd, student, cream, none]) {
    assert.deepEqual(L.validateRow({ id: 'cd-1', status: 'priced', tables: [table], schedule: { regular: { base: 0, periods: [] } } }), []);
  }
  // 金額は足さない: 30 分の金額は公式のまま
  assert.deepEqual(one.plans[0].rows[0].prices, [250, 350, 450]);
});

test('金額が空・数でないセルは "?"（null にしない）。題名の無い側の金額は "?"', () => {
  const plan = item('12月4日');
  plan.noon_weekday = group([250, '', 'ask'], noonFree([1500, '', 2000]));
  const unit = rowOf(shopOf([plan])).tables[0].plans[0];
  assert.deepEqual(unit.rows[0].prices, [250, '?', '?']);
  const free = rowOf(shopOf([plan])).tables[0].plans.find((p) => p.kind === 'free');
  assert.deepEqual(free.rows[0].prices, [1500, '?', 2000]);
  // カンマ付きの文字列は数にする
  plan.noon_weekday = group(['1,250', '300', '400']);
  assert.deepEqual(rowOf(shopOf([plan])).tables[0].plans[0].rows[0].prices, [1250, 300, 400]);
});

// ---- 書き出しと全店 ----

test('convertCotedazur: 全店の行を書き出せる（unknown の店と source に無い店を含む）', () => {
  const source = {
    shops: {
      'cd-10101': shopOf(CALENDAR()),
      'cd-10102': { shop_code: 10102, price_plan: [], no_price: '公式の料金JSONなし' },
    },
  };
  const { rows, report } = convertCotedazur(source, { today: TODAY, chainIds: ['cd-10101', 'cd-10102', 'cd-10103'] });
  assert.deepEqual(rows.map((r) => [r.id, r.status, r.reason ?? null]), [
    ['cd-10101', 'priced', null], ['cd-10102', 'unknown', 'not_collected'], ['cd-10103', 'unknown', 'not_collected']]);
  assert.equal(report.priced, 1);
  assert.deepEqual(report.unknown, { not_collected: 2 });
  const dir = mkdtempSync(join(tmpdir(), 'cd-v3-'));
  try {
    const out = join(dir, 'cotedazur.jsonl');
    L.writeLines(out, 'cotedazur', rows, { strict: true }); // 置き換えずに、検査に通らなければ例外
    assert.deepEqual(L.checkLines(readFileSync(out, 'utf8')).errors, []);
    assert.equal(L.readLines(out).rows.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同じ内容の表は 1 つにまとめ、どの表も期間から指される', () => {
  const row = rowOf(shopOf(CALENDAR()));
  const used = new Set();
  for (const part of Object.values(row.schedule)) {
    for (const ref of [part.base, ...part.periods.map((p) => p.table)]) if (ref !== '?') [].concat(ref).forEach((n) => used.add(n));
  }
  assert.equal(used.size, row.tables.length);
  assert.equal(new Set(row.tables.map((t) => L.canonicalJson(t))).size, row.tables.length);
});

test('ref（読んだ日）か today は YYYY-MM-DD で渡す', () => {
  assert.throws(() => convertShop('cd-1', shopOf(CALENDAR()), { today: '11/30' }), /today/);
  assert.equal(convertShop('cd-1', shopOf(CALENDAR()), { ref: REF }).row.status, 'priced'); // ref があれば today は要らない
});

// ---- 今の元データ（あれば） ----

test('今の元データ: 全店が検査に通り、カレンダーの店は期間の最後が終わりなし', { skip: !existsSync(SOURCE) }, () => {
  const source = JSON.parse(readFileSync(SOURCE, 'utf8'));
  const chainIds = Object.keys(source.shops);
  const { rows, report } = convertCotedazur(source, { today: TODAY, chainIds });
  assert.equal(rows.length, chainIds.length);
  const dir = mkdtempSync(join(tmpdir(), 'cd-v3-'));
  try {
    L.writeLines(join(dir, 'cotedazur.jsonl'), 'cotedazur', rows, { strict: true }); // 検査に通らなければ例外
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const priced = rows.filter((row) => row.status === 'priced');
  assert.equal(priced.length, report.priced);
  // POLICY-03: 今の件数ちょうどには縛らない。配る店が 8 割を下回る大きな崩れだけを見る
  assert.ok(priced.length * 10 >= chainIds.length * 8, `配る店が少なすぎる: ${priced.length} / ${chainIds.length}`);
  for (const row of priced) {
    assert.ok(row.tables.length <= 64);
    for (const [name, part] of Object.entries(row.schedule)) {
      const last = part.periods.at(-1);
      if (!part.periods.length || part.base !== '?') continue; // 通常料金 1 項目の店（base に表。始まる前の不明の期間だけ）
      assert.equal(last.to, null, `${row.id} ${name}`);
      // 終わりのない項目が無い店は、最後が calendar_end
      if (last.table === '?') assert.equal(last.reason, 'calendar_end', `${row.id} ${name}`);
    }
  }
  // 金額の無い店の理由は、取得していない（not_collected。2026-11-30 は高砂店の 1 店）か、期間・告知・閉店の決まった理由だけ。
  // 店の数には縛らない（POLICY-03）。読めない・変換の誤りは変換か公式の JSON の崩れなので落とす
  const expected = new Set(['not_collected', 'period_undatable', 'notice_unclear', 'period_no_table', 'closed']);
  for (const reason of Object.keys(report.unknown)) assert.ok(expected.has(reason), `想定外の理由: ${reason}`);
});

test('注記を 32 件で黙って切らない（表の notes も店の notes も。多すぎる店は lib の検査でその店だけ conversion_error）', () => {
  const extra = (n) => Array.from({ length: n }, (_, i) => `・ご来店の際は会員証をご提示ください（その${i + 1}）`).join('\n');
  const many = `${NOTE}\n${extra(31)}`;
  // 通常・1 名様のどちらの表にもある行は店の notes に移る。34 件のまま
  const shopWide = rowOf(shopOf([{ ...item('12月4日', { note: many }), solo_all_annotation_note: many }]));
  assert.equal(shopWide.notes.length, 34, '店の notes は 34 件のまま');
  // 通常の表だけにある行は表の notes に残る（3 行はどの表にもあるので店へ）。33 件のまま
  const tableOnly = rowOf(shopOf([item('12月4日', { note: `${NOTE}\n${extra(33)}` })]));
  assert.equal(tableOnly.tables[0].notes.length, 33, '表の notes は 33 件のまま');
  const dir = mkdtempSync(join(tmpdir(), 'v3-cotedazur-notes-'));
  try {
    for (const row of [shopWide, tableOnly]) {
      const out = join(dir, 'cotedazur.jsonl');
      const result = L.writeLines(out, 'cotedazur', [row], { log: () => {} });
      assert.deepEqual(result.replaced, [row.id]);
      const [back] = L.readLines(out, { name: 'cotedazur' }).rows;
      assert.deepEqual([back.status, back.reason], ['unknown', 'conversion_error']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
