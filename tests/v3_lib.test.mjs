// scripts/v3/lib.mjs の試験。通信しない。日付は引数で渡す（今日に頼らない）。
// 実行: node --test tests/v3_lib.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as L from '../scripts/v3/lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLES = join(ROOT, 'schema', 'v3', 'examples');
const LIB = join(ROOT, 'scripts', 'v3', 'lib.mjs');
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const readExample = (name) => readFileSync(join(EXAMPLES, `${name}.jsonl`), 'utf8');
const rowsOf = (name) => readExample(name).trimEnd().split('\n').slice(1).map((line) => JSON.parse(line));
const rowOf = (name, id) => structuredClone(rowsOf(name).find((row) => row.id === id));
const holidays = new Set(rowsOf('common').filter((row) => row.kind === 'holidays').flatMap((row) => row.dates));
const hasError = (errors, pattern) => errors.some((message) => pattern.test(message));

// ---- 曜日の表記 ----

test('v2 の 21 の曜日の表記を days に読む', () => {
  const expected = {
    平日: ['rest'],
    土日祝: ['sat', 'sun', 'hol'],
    金土日祝祝前: ['fri', 'sat', 'sun', 'hol', 'pre_hol'],
    金土祝前: ['fri', 'sat', 'pre_hol'],
    月火水木: ['mon', 'tue', 'wed', 'thu'],
    日祝: ['sun', 'hol'],
    全日: WEEK,
    祝: ['hol'],
    月火水木日祝: ['mon', 'tue', 'wed', 'thu', 'sun', 'hol'],
    月火水木日: ['mon', 'tue', 'wed', 'thu', 'sun'],
    土日祝祝前: ['sat', 'sun', 'hol', 'pre_hol'],
    金祝前: ['fri', 'pre_hol'],
    金土日祝前: ['fri', 'sat', 'sun', 'pre_hol'],
    金土祝祝前: ['fri', 'sat', 'hol', 'pre_hol'],
    月火水木金祝前: ['mon', 'tue', 'wed', 'thu', 'fri', 'pre_hol'],
    土: ['sat'],
    土日祝前: ['sat', 'sun', 'pre_hol'],
    月火水木祝前: ['mon', 'tue', 'wed', 'thu', 'pre_hol'],
    月火水木金: ['mon', 'tue', 'wed', 'thu', 'fri'],
    金土日祝: ['fri', 'sat', 'sun', 'hol'],
    金日祝: ['fri', 'sun', 'hol'],
  };
  assert.equal(Object.keys(expected).length, 21);
  for (const [label, days] of Object.entries(expected)) {
    assert.deepEqual(L.labelToDays(label, { paired: true }), days, label);
  }
});

test('「平日」は 1 行だけなら月〜金、ほかの行と並べば rest', () => {
  assert.deepEqual(L.labelToDays('平日'), ['mon', 'tue', 'wed', 'thu', 'fri']);
  assert.deepEqual(L.labelToDays('平日', { paired: true }), ['rest']);
});

test('ROUND1 の表記は一般の読み方になる（「土」の 3 連休の中日は変換が足す）', () => {
  assert.deepEqual(L.labelToDays('月火水木', { paired: true }), ['mon', 'tue', 'wed', 'thu']);
  assert.deepEqual(L.labelToDays('金祝前', { paired: true }), ['fri', 'pre_hol']);
  assert.deepEqual(L.labelToDays('土', { paired: true }), ['sat']);
  assert.deepEqual(L.labelToDays('日祝', { paired: true }), ['sun', 'hol']);
});

test('公式の表記の揺れを読む', () => {
  const cases = {
    '月～木': ['mon', 'tue', 'wed', 'thu'],
    '月〜金': ['mon', 'tue', 'wed', 'thu', 'fri'],
    '月曜～木曜': ['mon', 'tue', 'wed', 'thu'],
    '金～月': ['mon', 'fri', 'sat', 'sun'],
    '土・日・祝': ['sat', 'sun', 'hol'],
    '土日祝日': ['sat', 'sun', 'hol'],
    '（土日祝）': ['sat', 'sun', 'hol'],
    '金曜日': ['fri'],
    '祝前日': ['pre_hol'],
    '祝日前日': ['pre_hol'],
    '金・土・祝前日': ['fri', 'sat', 'pre_hol'],
    '祝祭日': ['hol'],
    '三連休中日': ['mid3'],
    '3連休中日': ['mid3'],
    '毎日': WEEK,
    ' 土 日 ': ['sat', 'sun'],
  };
  for (const [label, days] of Object.entries(cases)) assert.deepEqual(L.labelToDays(label, { paired: true }), days, label);
});

test('読めない曜日の表記は null', () => {
  for (const label of ['', '平日（月～金）', '週末', '特定日', '月火X', '土日祝※', null]) {
    assert.equal(L.labelToDays(label, { paired: true }), null, String(label));
  }
});

// ---- 時刻 ----

test('時刻の表記を分にする', () => {
  assert.equal(L.parseClock('19時'), 1140);
  assert.equal(L.parseClock('19:00'), 1140);
  assert.equal(L.parseClock('翌5:00'), 1740);
  assert.equal(L.parseClock('翌朝5時'), 1740);
  assert.equal(L.parseClock('5時30分'), 330);
  assert.equal(L.parseClock('9時半'), 570);
  assert.equal(L.parseClock('２４：００'), 1440);
  assert.equal(L.parseClock('27:00'), 1620);
  assert.equal(L.parseClock('48:00'), 2880);
  for (const text of ['', '49:00', '19:60', 'abc', '19時頃', '-1:00']) assert.equal(L.parseClock(text), null, text);
  assert.equal(L.clockToMinutes('29:00'), 1740);
  assert.equal(L.minutesToClock(1740), '29:00');
  assert.equal(L.minutesToClock(5), '00:05');
  assert.throws(() => L.clockToMinutes('5:00'));
  assert.throws(() => L.clockToMinutes('48:01'));
  assert.throws(() => L.minutesToClock(2881));
});

test('窓の表記を 24 時を超える時計にする', () => {
  const cases = {
    '開店～19時': ['OPEN', '19:00'],
    '19時～閉店': ['19:00', 'CLOSE'],
    '18時～5時': ['18:00', '29:00'],
    '24:00～5:00': ['24:00', '29:00'],
    '0:30～8:00': ['24:30', '32:00'], // 5:00 より前に始まる窓は前の営業日の深夜（SPEC-01）
    '2:30～8:00': ['26:30', '32:00'],
    '22時～10時': ['22:00', '34:00'],
    '18:00～0:00': ['18:00', '24:00'],
    '18:00～24:00': ['18:00', '24:00'],
    '18:00～29:00': ['18:00', '29:00'],
    '18:00～05:00': ['18:00', '29:00'],
    '10:00～翌5:00': ['10:00', '29:00'],
    '開店～2時': ['OPEN', '26:00'],
    '開店～10時': ['OPEN', '10:00'],
    '2:30～閉店': ['26:30', 'CLOSE'],
    'OPEN~19:00': ['OPEN', '19:00'],
    '19:00〜翌朝5時': ['19:00', '29:00'],
    '開店～閉店': ['OPEN', 'CLOSE'],
    '10時～5時': ['10:00', '29:00'],
  };
  for (const [text, [from, to]] of Object.entries(cases)) assert.deepEqual(L.parseWindow(text), { from, to }, text);
  for (const text of ['', '※土日祝は10時～22時', '19時', '開店～閉店～', '10時～翌12時']) assert.equal(L.parseWindow(text), null, text);
});

test('最終受付の表記を窓の中の時刻にする', () => {
  const night = { from: '23:00', to: '29:00' };
  const evening = { from: '18:00', to: '29:00' };
  const day = { from: 'OPEN', to: '19:00' };
  assert.equal(L.parseLastEntry('', night), null);
  assert.equal(L.parseLastEntry('16:30', { from: '11:00', to: '19:00' }), '16:30');
  assert.equal(L.parseLastEntry('3時', night), '27:00');
  assert.equal(L.parseLastEntry('27:00', { from: '18:00', to: 'CLOSE' }), '27:00');
  assert.deepEqual(L.parseLastEntry('3時※金土祝前 2:30', night), [
    { days: ['rest'], at: '27:00' }, { days: ['fri', 'sat', 'pre_hol'], at: '26:30' }]);
  assert.deepEqual(L.parseLastEntry('3時※金土祝前2:30', night), L.parseLastEntry('3時※金土祝前 2:30', night));
  assert.deepEqual(L.parseLastEntry('2:30※金土祝前 21:45', evening), [
    { days: ['rest'], at: '26:30' }, { days: ['fri', 'sat', 'pre_hol'], at: '21:45' }]);
  assert.deepEqual(L.parseLastEntry('16時※土日祝 16:30', day), [
    { days: ['rest'], at: '16:00' }, { days: ['sat', 'sun', 'hol'], at: '16:30' }]);
  assert.deepEqual(L.parseLastEntry('2時※金土日祝祝前 22:45', evening), [
    { days: ['rest'], at: '26:00' }, { days: ['fri', 'sat', 'sun', 'hol', 'pre_hol'], at: '22:45' }]);
  assert.equal(L.parseLastEntry('10時', { from: '11:00', to: '19:00' }), undefined, '窓の外');
  assert.equal(L.parseLastEntry('3時※平日 2時', night), undefined, '例外に rest は書けない');
  assert.equal(L.parseLastEntry('閉店の1時間前', night), undefined);
});

// ---- 行の組み立て ----

test('v2 の行を区分の順の配列にする（キーの無い区分と、既定では null も "?"）', () => {
  const v2 = [
    { day: '平日', prices: { 会員: 300, 一般: null } },
    { day: '土日祝', prices: { 会員: 400 } },
  ];
  const customers = L.presentCustomers(v2);
  assert.deepEqual(customers, ['会員', '一般']);
  assert.deepEqual(L.rowsFromV2(v2, customers), [
    { label: '平日', days: ['rest'], prices: [300, '?'] },
    { label: '土日祝', days: ['sat', 'sun', 'hol'], prices: [400, '?'] },
  ]);
  assert.deepEqual(L.rowsFromV2(v2, customers, { nullAs: null })[0].prices, [300, null]);
  assert.throws(() => L.pricesArray({}, customers, { nullAs: 0 }));
  assert.equal(L.rowsFromV2([{ day: '週末', prices: {} }], customers), null);
});

test('覆っていない曜日の行を足す', () => {
  const rows = [{ label: '平日', days: ['mon', 'tue', 'wed', 'thu', 'fri'], prices: [300, 400] }];
  assert.deepEqual(L.completeRows(rows, null)[1], { label: '（表に記載なし）', days: ['sat', 'sun', 'hol'], prices: [null, null] });
  assert.deepEqual(L.completeRows([{ label: '土日', days: ['sat', 'sun'], prices: [1] }], '?')[1].days, ['mon', 'tue', 'wed', 'thu', 'fri']);
  const withRest = [{ label: '平日', days: ['rest'], prices: [1] }, { label: '土日祝', days: ['sat', 'sun', 'hol'], prices: [2] }];
  assert.equal(L.completeRows(withRest, null), withRest);
  assert.throws(() => L.completeRows(rows, 0));
});

test('プランの種類を v2 と同じに分ける', () => {
  assert.equal(L.categoryOf('30分', 'unit'), 'slot');
  assert.equal(L.categoryOf('エンドレスフリータイム', 'free'), 'endless');
  assert.equal(L.categoryOf('ナイトパック', 'free'), 'night');
  assert.equal(L.categoryOf('3時間パック', 'pack'), 'pack');
  assert.equal(L.categoryOf('昼フリータイム', 'free'), 'free');
});

test('同じ中身の表を 1 つにまとめる（キーの順は問わない）', () => {
  const a = { customers: ['一般'], bands: [], plans: [{ kind: 'free', name: 'x' }] };
  const b = { customers: ['会員'], bands: [], plans: [] };
  const a2 = { plans: [{ name: 'x', kind: 'free' }], bands: [], customers: ['一般'] };
  const { tables, index } = L.dedupeTables([a, b, a2, b]);
  assert.equal(tables.length, 2);
  assert.deepEqual(index, [0, 1, 0, 1]);
});

test('日ごとの対応を期間にまとめる', () => {
  const days = [
    { date: '2026-12-02', table: 0, label: '通常' },
    { date: '2026-12-01', table: 0, label: '通常' },
    { date: '2026-12-03', table: '?', label: '特別', reason: 'period_unknown' },
    { date: '2026-12-05', table: '?', label: '特別', reason: 'period_unknown' },
    { date: '2026-12-06', table: [1, 2], label: '日付' },
    { date: '2026-12-07', table: [1, 2], label: '日付' },
  ];
  assert.deepEqual(L.periodsFromDays(days), [
    { from: '2026-12-01', to: '2026-12-02', table: 0, label: '通常' },
    { from: '2026-12-03', to: '2026-12-03', table: '?', label: '特別', reason: 'period_unknown' },
    { from: '2026-12-05', to: '2026-12-05', table: '?', label: '特別', reason: 'period_unknown' },
    { from: '2026-12-06', to: '2026-12-07', table: [1, 2], label: '日付' },
  ]);
  assert.throws(() => L.periodsFromDays([{ date: '2026-12-01', table: 0, label: 'a' }, { date: '2026-12-01', table: 0, label: 'a' }]));
  assert.throws(() => L.periodsFromDays([{ date: '2026-02-30', table: 0, label: 'a' }]));
  assert.deepEqual(L.mergePeriods([
    { from: null, to: '2026-12-03', table: 0, label: 'a' },
    { from: '2026-12-04', to: '2026-12-10', table: 0, label: 'a' },
    { from: '2026-12-11', to: null, table: 1, label: 'b' },
  ]), [{ from: null, to: '2026-12-10', table: 0, label: 'a' }, { from: '2026-12-11', to: null, table: 1, label: 'b' }]);
});

// ---- 日付と行の選び方 ----

test('日付の属性（祝日・祝前日・3 連休の中日）', () => {
  assert.deepEqual(L.dateAttrs('2026-12-31', holidays), ['thu', 'pre_hol']);
  assert.deepEqual(L.dateAttrs('2027-01-01', holidays), ['fri', 'hol']);
  assert.deepEqual(L.dateAttrs('2027-01-02', holidays), ['sat', 'mid3']);
  assert.deepEqual(L.dateAttrs('2027-01-03', holidays), ['sun']);
  assert.deepEqual(L.dateAttrs('2026-05-04', holidays), ['mon', 'hol', 'pre_hol', 'mid3']);
  assert.deepEqual(L.dateAttrs('2026-09-22', holidays), ['tue', 'hol', 'pre_hol', 'mid3']);
  assert.deepEqual(L.dateAttrs('2026-11-22', holidays), ['sun', 'pre_hol', 'mid3']);
  assert.equal(L.weekdayOf('2026-11-30'), 'mon');
  assert.equal(L.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(L.addDays('2028-03-01', -1), '2028-02-29');
  assert.equal(L.jstDate(1796001566), '2026-11-30');
  assert.ok(L.isDate('2028-02-29'));
  assert.ok(!L.isDate('2026-02-29'));
  assert.ok(!L.isDate('2026-13-01'));
  assert.ok(L.isMonthDay('02-29'));
  assert.ok(!L.isMonthDay('02-30'));
});

const R = (label, days) => ({ label, days, prices: [0] });

test('行の選び方（既定の優先: 祝日 > 曜日。祝前・中日は決めない）', () => {
  const weekday = R('平日', ['rest']);
  const weekend = R('土日祝', ['sat', 'sun', 'hol']);
  const pick = (rows, date) => L.pickRows(rows, L.dateAttrs(date, holidays));
  // 祝日の月曜（11/23）: 土日祝
  assert.deepEqual(pick([weekday, weekend], '2026-11-23'), { chosen: [weekend], extra: [], level: 0 });
  const sunHol = R('日祝', ['sun', 'hol']);
  const friSatPre = R('金土祝前', ['fri', 'sat', 'pre_hol']);
  // 祝日の月曜の前の日曜（11/22）: 日祝。金土祝前（祝前で当たる）は外せない
  assert.deepEqual(pick([sunHol, friSatPre], '2026-11-22'), { chosen: [sunHol], extra: [friSatPre], level: 1 });
  // 5/4（祝日で翌日も祝日）: 日祝。金土祝前は外せない
  assert.deepEqual(pick([sunHol, friSatPre], '2026-05-04'), { chosen: [sunHol], extra: [friSatPre], level: 0 });
  // 祝日の水曜（2027-08-11）: 平日（rest）
  assert.deepEqual(pick([weekday, friSatPre], '2027-08-11'), { chosen: [weekday], extra: [], level: null });
  // 12/31（木）は 1/1 の前日なので祝前日: 金土日祝祝前の行
  const weekendPre = R('金土日祝祝前', ['fri', 'sat', 'sun', 'hol', 'pre_hol']);
  assert.deepEqual(pick([weekday, weekendPre], '2026-12-31'), { chosen: [weekendPre], extra: [], level: null });
  // 祝日の金曜（2027-01-01）: 日祝。金土祝前は曜日（優先に宣言した属性）で当たるので外す
  assert.deepEqual(pick([sunHol, friSatPre], '2027-01-01'), { chosen: [sunHol], extra: [], level: 0 });
  // 表に無い曜日: 空（day_not_listed）
  assert.deepEqual(pick([R('土日', ['sat', 'sun'])], '2026-12-02'), { chosen: [], extra: [], level: null });
});

test('行の選び方（チェーンの優先を渡す）', () => {
  const round1 = [['sat', 'mid3'], ['sun', 'hol'], ['fri', 'pre_hol'], ['mon', 'tue', 'wed', 'thu']];
  const sat = R('土', ['sat', 'mid3']);
  const sunHol = R('日祝', ['sun', 'hol']);
  const friPre = R('金祝前', ['fri', 'pre_hol']);
  const weekday = R('月火水木', ['mon', 'tue', 'wed', 'thu']);
  const rows = [weekday, friPre, sat, sunHol];
  // 11/22（日、祝前日、3 連休の中日）: 土（中日）
  assert.deepEqual(L.pickRows(rows, L.dateAttrs('2026-11-22', holidays), round1), { chosen: [sat], extra: [], level: 0 });
  // 12/31（木、祝前日）: 金祝前
  assert.deepEqual(L.pickRows(rows, L.dateAttrs('2026-12-31', holidays), round1), { chosen: [friPre], extra: [], level: 2 });
  const bigecho = [['pre_hol'], ['hol'], WEEK];
  const be = [R('日祝', ['sun', 'hol']), R('金土祝前', ['fri', 'sat', 'pre_hol'])];
  assert.deepEqual(L.pickRows(be, L.dateAttrs('2026-11-22', holidays), bigecho).chosen, [be[1]]);
});

test('理由コードの一覧が schema と同じ', () => {
  const defs = JSON.parse(readFileSync(join(ROOT, 'schema', 'v3', 'defs.schema.json'), 'utf8')).$defs;
  assert.deepEqual([...L.SHOP_REASONS].sort(), [...defs.shop_reason.enum].sort());
  assert.deepEqual([...L.PERIOD_REASONS].sort(), [...defs.period_reason.enum].sort());
  for (const [code, reason] of Object.entries(L.REASONS)) {
    assert.match(code, /^[a-z][a-z0-9_]*$/);
    assert.ok(['unknown', 'range', 'note'].includes(reason.certainty), code);
    assert.ok(['shop', 'period', 'quote'].includes(reason.scope), code);
    assert.ok(reason.text.length > 0, code);
  }
  assert.deepEqual(defs.attr_token.enum, L.ATTRS);
  assert.deepEqual(defs.customer.enum, L.CUSTOMERS);
});

// ---- 並びとバイト列 ----

test('id の並び（整数は数の順、文字列は UTF-8 のバイト順）', () => {
  assert.deepEqual([10, 2, 213, 4].sort(L.compareIds), [2, 4, 10, 213]);
  const ids = ['kan-1', 'be-0077', 'dam-Resort Do Music Café 松江駅前通り店', 'cd-10101', 'Z', 'dam-Resort Do Music Cafe'];
  assert.deepEqual([...ids].sort(L.compareIds), ['Z', 'be-0077', 'cd-10101', 'dam-Resort Do Music Cafe', 'dam-Resort Do Music Café 松江駅前通り店', 'kan-1']);
  // UTF-16 の順（JS の既定の sort）と UTF-8 の順が違う例: U+FF5E と U+1F600
  assert.ok(L.compareIds('a～', 'a😀') < 0);
  assert.ok('a～' > 'a😀');
  assert.throws(() => L.compareIds(1, '1'));
});

test('決まった並びの JSON（Python の sort_keys・ensure_ascii=False と同じ）', () => {
  assert.equal(L.canonicalJson({ b: 1, a: [1, 'é', null, '?'], '～': true, z: undefined, 'A': { y: 2, x: 'ジャンカラ' } }),
    '{"A":{"x":"ジャンカラ","y":2},"a":[1,"é",null,"?"],"b":1,"～":true}');
  assert.equal(L.canonicalJson('改行\n"引用"\u0001'), '"改行\\n\\"引用\\"\\u0001"');
  assert.equal(L.canonicalJson(35.0439), '35.0439');
  assert.throws(() => L.canonicalJson(NaN));
  assert.throws(() => L.canonicalJson('\ud800'));
  assert.throws(() => L.canonicalJson(() => 1));
});

// ---- 検査（例がすべて通る） ----

test('例のファイルがすべて検査を通る', () => {
  for (const name of ['jankara', 'bigecho', 'cotedazur', 'maneki', 'kan', 'chains', 'common']) {
    const { errors, header, rows } = L.checkLines(readExample(name), { name });
    assert.deepEqual(errors, [], name);
    assert.deepEqual(header, L.headerFor(name));
    assert.ok(rows.length >= 1);
  }
  const manifest = JSON.parse(readFileSync(join(EXAMPLES, 'manifest.json'), 'utf8'));
  assert.deepEqual(L.validateManifest(manifest), []);
  for (const [name, entry] of Object.entries(manifest.files)) {
    const text = readExample(name);
    assert.equal(entry.size, Buffer.byteLength(text), name);
    assert.equal(entry.count, text.split('\n').length - 2, name);
  }
});

test('例の飲み物の欄が SPEC 5.9・6.4・10 の今の約束に合う', () => {
  // common の chain/maneki に order_min_yen（data/v3/policies.json の値。common.mjs の出力と同じく expires を持たない形）
  const maneki = rowsOf('common').find((row) => row.id === 'chain/maneki');
  const policies = JSON.parse(readFileSync(join(ROOT, 'data', 'v3', 'policies.json'), 'utf8'));
  assert.equal(maneki.rules.order_min_yen.v, 451);
  // 実ファイルの今の値との一致は、毎日の関門（V3_GATE）では見ない（policies.json の保守で v3 の公開を止めないため。data-safety では見る。POLICY-05）
  if (!process.env.V3_GATE) assert.equal(maneki.rules.order_min_yen.v, policies.chains.maneki.rules.order_min_yen.v);
  assert.deepEqual(Object.keys(maneki.rules.order_min_yen).sort(), ['basis', 'checked', 'src', 'v']);
  // 10.4: まねきねこは店の行で drink_bar false と 1ドリンク
  const mn = rowOf('maneki', 'mn-example');
  assert.equal(mn.drink_bar, false);
  assert.deepEqual(mn.order_requirements.map((item) => item.code), ['one_drink']);
  // 10.5: カラオケ館は 1ドリンク制のコースが false と one_drink、ドリンクバー付きのコースが true で義務なし
  for (const table of rowOf('kan', 'kan-example').tables) {
    for (const plan of table.plans) {
      const drink = plan.course === 'ドリンクバー付き';
      assert.equal(plan.drink_bar, drink, plan.course);
      assert.deepEqual((plan.order_requirements ?? []).map((item) => item.code), drink ? [] : ['one_drink'], plan.course);
    }
  }
  // 10.2: ビッグエコーの be-example はどのプランもドリンクバー付（true・義務なし）
  for (const plan of rowOf('bigecho', 'be-example').tables[0].plans) {
    assert.equal(plan.drink_bar, true, plan.name);
    assert.equal(plan.order_requirements, undefined, plan.name);
  }
  // 飲み物の注文の義務は one_drink・one_order・unknown。other は金額に関わらない条件だけ（ENG-01）
  for (const name of ['jankara', 'bigecho', 'cotedazur', 'maneki', 'kan']) {
    for (const row of rowsOf(name)) {
      const lists = [row.order_requirements, ...(row.tables ?? []).flatMap((table) => table.plans.map((plan) => plan.order_requirements))];
      for (const item of lists.filter(Boolean).flat()) {
        assert.ok(['one_drink', 'one_order', 'unknown', 'other'].includes(item.code), `${name} ${item.code}`);
        if (item.code === 'other') assert.doesNotMatch(item.text, /ドリンク|オーダー|注文|飲み放題/, name);
      }
    }
  }
});

test('ジャンカラ 4 番の例: 注記の日は不明、1 名様は期間のタブに表が無ければ不明', () => {
  const row = rowOf('jankara', 4);
  const periods = row.schedule.regular.periods;
  assert.equal(row.schedule.regular.base, '?');
  assert.deepEqual(periods.map((p) => [p.from, p.to, p.table]), [
    [null, '2026-12-03', 0], ['2026-12-04', '2026-12-06', '?'], ['2026-12-07', '2026-12-10', 0],
    ['2026-12-11', '2026-12-13', '?'], ['2026-12-14', '2026-12-17', 0], ['2026-12-18', '2027-01-03', '?']]);
  assert.deepEqual(row.schedule.solo.periods.map((p) => p.table), [1, '?', '?']);
  const night = row.tables[0].plans.find((plan) => plan.name === '深夜フリータイム');
  assert.deepEqual(night.window, { from: '23:00', to: '29:00' });
  assert.deepEqual(night.last_entry, [{ days: ['rest'], at: '27:00' }, { days: ['fri', 'sat', 'pre_hol'], at: '26:30' }]);
});

const priced = () => rowOf('bigecho', 'be-example');
const errorsOf = (row, options = { name: 'bigecho', idType: 'str' }) => L.validateRow(row, options);

test('誤った行を見つける: 期間・日付', () => {
  let row = priced();
  row.schedule.regular.periods.push({ from: '2027-01-02', to: '2027-01-10', table: 0, label: 'x' });
  assert.ok(hasError(errorsOf(row), /期間が重なって/));
  row = priced();
  row.schedule.regular.periods[0].from = '2026-02-30';
  assert.ok(hasError(errorsOf(row), /実在しない日付/));
  row = priced();
  row.schedule.regular.periods[0].from = '2027-02-01';
  assert.ok(hasError(errorsOf(row), /from が to より後/));
  row = priced();
  row.schedule.regular.periods.unshift({ from: '2026-11-01', to: null, table: 0, label: 'x' });
  assert.ok(hasError(errorsOf(row), /to が null の期間は最後/));
  row = priced();
  row.schedule.regular.periods[0].table = 0;
  assert.ok(hasError(errorsOf(row), /reason は table が "\?" の期間/));
  row = priced();
  row.schedule.regular.periods[0].table = 3;
  assert.ok(hasError(errorsOf(row), /tables に無い番号/));
  row = priced();
  row.schedule.regular.periods[0].reason = 'stale';
  assert.ok(hasError(errorsOf(row), /書ける値ではありません/));
  row = priced();
  row.notices[0].to = '2026-11-31';
  assert.ok(hasError(errorsOf(row), /実在しない日付/));
});

test('誤った行を見つける: セル・行・曜日', () => {
  let row = priced();
  row.tables[0].plans[0].rows[0].prices = [300];
  assert.ok(hasError(errorsOf(row), /長さが区分の数/));
  row = priced();
  row.tables[0].plans[0].rows[0].prices = [300, -1];
  assert.ok(errorsOf(row).length > 0);
  row = priced();
  row.tables[0].plans[0].rows[0].prices = [300, '-'];
  assert.ok(errorsOf(row).length > 0);
  row = priced();
  row.tables[0].plans[0].rows[0].prices = [300, 1.5];
  assert.ok(errorsOf(row).length > 0);
  // 誤ったデータでも検査は投げずに誤りを返す
  row = priced();
  row.tables[0].plans[0].unit = NaN;
  row.tables[0].plans[0].rows[0].prices = [undefined, NaN];
  assert.ok(errorsOf(row).length > 0);
  row = priced();
  row.tables[0].plans[0].rows = [R('土日', ['sat', 'sun'])].map((r) => ({ ...r, prices: [1, 2] }));
  assert.ok(hasError(errorsOf(row), /mon,tue,wed,thu,fri に当たる行がありません/));
  row = priced();
  row.tables[0].plans[0].rows.push({ label: '土', days: ['sat'], prices: [999, 999] });
  assert.ok(hasError(errorsOf(row), /同じ優先の行が 2 つ以上当たり/));
  row = priced();
  row.tables[0].plans[0].rows.push({ label: '平日', days: ['rest'], prices: [1, 1] });
  assert.ok(hasError(errorsOf(row), /rest の行は 1 つまで/));
  row = priced();
  row.tables[0].plans[0].rows[0].days = ['rest', 'mon'];
  assert.ok(hasError(errorsOf(row), /rest は単独/));
  row = priced();
  row.tables[0].plans[0].first_minutes = 60;
  assert.ok(hasError(errorsOf(row), /first が要ります/));
  row = priced();
  row.tables[0].plans[0].rows[0].first = [1, 2];
  assert.ok(hasError(errorsOf(row), /first_minutes の無いプラン/));
});

test('誤った行を見つける: 表・時間帯・窓・最終受付', () => {
  let row = priced();
  row.tables.push(structuredClone(row.tables[0]));
  assert.ok(hasError(errorsOf(row), /どの schedule からも指されていません/));
  row = priced();
  row.tables[0].plans[0].band = 5;
  assert.ok(hasError(errorsOf(row), /bands に無い番号/));
  row = priced();
  row.tables[0].plans[1].band = 0;
  assert.ok(hasError(errorsOf(row), /同じ時間帯・同じコースの単位料金/));
  row = priced();
  row.tables[0].plans[1].band = 0;
  row.tables[0].plans[1].course = 'ドリンクバー';
  assert.ok(hasError(errorsOf(row), /コースの区別のある単位料金と無い単位料金/));
  row = priced();
  row.tables[0].bands = [{ from: '18:00', to: 'CLOSE' }, { from: 'OPEN', to: '18:00' }];
  assert.ok(hasError(errorsOf(row), /OPEN は最初の時間帯/));
  row = priced();
  row.tables[0].bands = [{ from: '10:00', to: '19:00' }, { from: '18:00', to: '29:00' }];
  assert.ok(hasError(errorsOf(row), /時間帯が重なって/));
  row = priced();
  row.tables[0].bands = [{ from: '06:00', to: '19:00' }, { from: '19:00', to: '31:00' }];
  assert.ok(hasError(errorsOf(row), /翌日の最初の時間帯に重なって/));
  row = priced();
  row.tables[0].plans[2].window = { from: '19:00', to: '18:00' };
  assert.ok(hasError(errorsOf(row), /終わりが始まりより後/));
  row = priced();
  row.tables[0].plans[2].window = { from: '05:00', to: '30:00' };
  assert.ok(hasError(errorsOf(row), /24 時間より長い/));
  row = priced();
  row.tables[0].plans[2].window = { from: 'CLOSE', to: '18:00' };
  assert.ok(errorsOf(row).length > 0);
  row = priced();
  row.tables[0].plans[2].window = { from: '11:00', to: '18:00' };
  row.tables[0].plans[2].last_entry = '10:00';
  assert.ok(hasError(errorsOf(row), /窓の始まりより前/));
  row = priced();
  row.tables[0].plans[3].minutes = 720;
  row.tables[0].plans[3].window = { from: '18:00', to: '29:00' };
  assert.ok(hasError(errorsOf(row), /窓より長いパック/));
  row = priced();
  row.tables[0].bands[0].to = '25:00';
  assert.ok(errorsOf(row).length > 0);
  row = priced();
  row.tables[0].bands[0].to = '7:00';
  assert.deepEqual(errorsOf(row), ['tables[0].bands[0].to: 書ける形のどれにも合いません（"7:00"）']);
  row = priced();
  row.tables[0].plans[2].window = { from: 'CLOSE', to: '18:00' };
  assert.ok(hasError(errorsOf(row), /OPEN は from に、CLOSE は to にだけ/));
});

test('誤った行を見つける: 店の情報・id・欄・料金', () => {
  let row = priced();
  row.name = '駅前店';
  assert.ok(hasError(errorsOf(row), /ジャンカラ以外の行には店の情報を書きません/));
  const jankara = rowOf('jankara', 4);
  delete jankara.lat;
  assert.ok(hasError(L.validateRow(jankara, { name: 'jankara', idType: 'int' }), /ジャンカラの行には店の情報が要ります/));
  assert.ok(hasError(errorsOf(priced(), { name: 'bigecho', idType: 'int' }), /整数の id/));
  row = priced();
  row.price = 300;
  assert.ok(hasError(errorsOf(row), /知らない欄/));
  row = priced();
  row.fees = [{ code: 'solo_extra', text: '+50', per: 'person_unit', amount: 50 }];
  assert.ok(hasError(errorsOf(row), /applies_to: \["unit"\]/));
  row = priced();
  row.hours.week.mon = ['11:00', '10:00'];
  assert.ok(hasError(errorsOf(row), /閉店は開店より後/));
  const unknown = rowOf('bigecho', 'be-example2');
  unknown.reason = 'guessed';
  assert.ok(errorsOf(unknown).length > 0);
  delete unknown.reason;
  assert.ok(errorsOf(unknown).length > 0);
  assert.deepEqual(errorsOf(rowOf('bigecho', 'be-example2')), []);
});

test('飲み物の欄（SPEC.md 5.9）: drink_bar は true・false・"?"、min_yen は整数、code unknown は最低額なしで 1 つだけ', () => {
  const plan0 = (row) => row.tables[0].plans[0];
  // 書ける形
  let row = priced();
  row.drink_bar = '?';
  row.order_requirements = [{ code: 'unknown', text: '注文の条件は公式の表で確認' }];
  plan0(row).drink_bar = false;
  plan0(row).order_requirements = [{ code: 'one_drink', text: 'ワンドリンク制（451円以上）', min_yen: 451 }];
  assert.deepEqual(errorsOf(row), []);
  row = priced();
  row.drink_bar = true;
  assert.deepEqual(errorsOf(row), []);
  // 型の誤り
  for (const value of ['true', 'yes', null, 1]) {
    row = priced();
    row.drink_bar = value;
    assert.ok(errorsOf(row).length > 0, String(value));
    row = priced();
    plan0(row).drink_bar = value;
    assert.ok(errorsOf(row).length > 0, String(value));
  }
  for (const value of [451.5, -1, '451', null]) {
    row = priced();
    row.order_requirements = [{ code: 'one_drink', text: '1ドリンク', min_yen: value }];
    assert.ok(errorsOf(row).length > 0, String(value));
  }
  row = priced();
  row.order_requirements = [{ code: 'free_drink', text: '?' }];
  assert.ok(errorsOf(row).length > 0);
  // unknown は最低額を持たず、ほかの義務と並べない
  row = priced();
  row.order_requirements = [{ code: 'unknown', text: '確認', min_yen: 0 }];
  assert.ok(hasError(errorsOf(row), /code unknown の義務に最低額は書きません/));
  row = priced();
  plan0(row).order_requirements = [{ code: 'unknown', text: '確認' }, { code: 'one_drink', text: '1ドリンク' }];
  assert.ok(hasError(errorsOf(row), /code unknown の義務は 1 つだけ/));
  // ENG-01: other は金額に関わらない条件（会員証の提示など）だけ。飲み物の注文を思わせる文は one_drink・one_order・unknown で書く
  for (const text of ['ドリンクオプション制', '1オーダー制', '飲み物のご注文をお願いします', 'ソフトドリンク飲み放題+590円']) {
    for (const where of ['row', 'plan']) {
      row = priced();
      const list = [{ code: 'other', text }];
      if (where === 'row') row.order_requirements = list;
      else plan0(row).order_requirements = list;
      assert.ok(hasError(errorsOf(row), /code other/), `${where} ${text}`);
    }
  }
  row = priced();
  row.order_requirements = [{ code: 'other', text: '入室時に会員証を提示' }];
  assert.deepEqual(errorsOf(row), []);
  // ドリンクバー込みのプランに、プラン自身の 1 ドリンクの義務（店の行の既定が true のときも）
  for (const where of ['plan', 'row']) {
    row = priced();
    if (where === 'plan') plan0(row).drink_bar = true;
    else row.drink_bar = true;
    plan0(row).order_requirements = [{ code: 'one_order', text: '1オーダー' }];
    assert.ok(hasError(errorsOf(row), /drink_bar が true のプランに 1 ドリンクの注文の義務/), where);
  }
  // プランの false は店の行の true より優先する
  row = priced();
  row.drink_bar = true;
  plan0(row).drink_bar = false;
  plan0(row).order_requirements = [{ code: 'one_drink', text: '1ドリンク' }];
  assert.deepEqual(errorsOf(row), []);
});

test('本体の検査: 並び・改行・見出し', () => {
  const text = readExample('bigecho');
  const lines = text.trimEnd().split('\n');
  assert.ok(hasError(L.checkLines([lines[0], lines[2], lines[1]].join('\n') + '\n').errors, /id の順/));
  assert.ok(hasError(L.checkLines([lines[0], lines[1], lines[1]].join('\n') + '\n').errors, /同じ id/));
  assert.ok(hasError(L.checkLines(text.trimEnd()).errors, /改行で終わります/));
  assert.ok(hasError(L.checkLines(text.replace(/\n/g, '\r\n')).errors, /LF/));
  assert.ok(hasError(L.checkLines(`﻿${text}`).errors, /BOM/));
  assert.ok(hasError(L.checkLines(text, { name: 'kan' }).errors, /kan のファイルの見出しではありません/));
  assert.ok(hasError(L.checkLines(`${lines[0]}\n`).errors, /店の行がありません/));
  assert.ok(hasError(L.checkLines(`${lines[0]}\n{"id":\n`).errors, /JSON として読めません/));
  const wrongKind = JSON.stringify({ ...JSON.parse(lines[0]), kind: 'common' });
  assert.ok(hasError(L.checkLines(`${wrongKind}\n${lines[1]}\n`).errors, /kind: bigecho は prices/));
  const wrongType = JSON.stringify({ ...JSON.parse(lines[0]), id_type: 'int' });
  assert.ok(hasError(L.checkLines(`${wrongType}\n${lines[1]}\n`).errors, /id_type: bigecho は str/));
});

test('common の検査', () => {
  const rows = rowsOf('common');
  const holidays2026 = structuredClone(rows.find((row) => row.id === 'holidays/2026'));
  holidays2026.dates = ['2026-01-12', '2026-01-01'];
  assert.ok(hasError(L.validateCommonLine(holidays2026), /昇順/));
  holidays2026.dates = ['2027-01-01'];
  assert.ok(hasError(L.validateCommonLine(holidays2026), /2026 年の実在する日付/));
  holidays2026.id = 'holidays/2027';
  assert.ok(hasError(L.validateCommonLine(holidays2026), /holidays\/2026 です/));
  const maneki = structuredClone(rows.find((row) => row.id === 'chain/maneki'));
  maneki.rules.customers.v.map = { 会員: '一般' };
  assert.ok(hasError(L.validateCommonLine(maneki), /チェーンにある区分なので置き換えません/));
  maneki.rules.customers.v.map = { 学生: '学生会員' };
  assert.ok(hasError(L.validateCommonLine(maneki), /チェーンに無い区分です/));
  const bigecho = structuredClone(rows.find((row) => row.id === 'chain/bigecho'));
  bigecho.rules.day_precedence.v = [['hol'], ['hol', 'sun']];
  assert.ok(hasError(L.validateCommonLine(bigecho), /同じ属性を 2 つの段/));
  bigecho.rules.day_precedence = { v: [['hol']] };
  assert.ok(L.validateCommonLine(bigecho).length > 0, '根拠の無い規則は書けない');
  bigecho.rules.day_precedence = 'unknown';
  delete bigecho.rules.solo;
  assert.ok(hasError(L.validateCommonLine(bigecho), /solo: 欠けています/));
  const seasons = structuredClone(rows.find((row) => row.id === 'seasons'));
  seasons.seasons[0].to = '02-30';
  assert.ok(hasError(L.validateCommonLine(seasons), /実在しない月日/));
  const header = readExample('common').split('\n')[0];
  const withoutSettings = readExample('common').split('\n').filter((line) => !line.includes('"id":"settings"')).join('\n');
  assert.ok(hasError(L.checkLines(withoutSettings).errors, /settings: 行が要ります/));
  const gap = rows.filter((row) => row.id !== 'holidays/2027').map((row) => JSON.stringify(row));
  gap.push(JSON.stringify({ ...rows.find((row) => row.id === 'holidays/2027'), id: 'holidays/2028', year: 2028, dates: ['2028-01-01'] }));
  assert.ok(hasError(L.checkLines(`${header}\n${gap.join('\n')}\n`).errors, /年が続いていません/));
});

test('manifest の検査', () => {
  const manifest = JSON.parse(readFileSync(join(EXAMPLES, 'manifest.json'), 'utf8'));
  let m = structuredClone(manifest);
  m.rev = m.published_at - 1;
  assert.ok(hasError(L.validateManifest(m), /published_at 以上/));
  m = structuredClone(manifest);
  m.files.kan.seq = m.rev + 1;
  assert.ok(hasError(L.validateManifest(m), /rev 以下/));
  m = structuredClone(manifest);
  m.files.kan.d = { [String(m.files.kan.seq - 1)]: { xz: Math.floor((m.files.kan.xz - 1) / 2), size: 300 } };
  assert.deepEqual(L.validateManifest(m), [], '差分の一覧');
  m.files.kan.d = { [String(m.files.kan.seq)]: { xz: 10, size: 300 } };
  assert.ok(hasError(L.validateManifest(m), /seq より前の版/));
  m.files.kan.d = { [String(m.files.kan.seq - 1)]: { xz: Math.ceil(m.files.kan.xz / 2), size: 300 } };
  assert.ok(hasError(L.validateManifest(m), /半分未満/));
  for (const d of [{ '01': { xz: 1, size: 1 } }, { 5: { xz: 1 } }, { 5: { xz: 1, size: 1, extra: 1 } }, { 5: [] },
    Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((seq) => [String(seq), { xz: 1, size: 1 }]))]) {
    m.files.kan.d = d;
    assert.ok(L.validateManifest(m).length > 0, JSON.stringify(d));
  }
  m = structuredClone(manifest);
  delete m.files.jankara;
  assert.ok(hasError(L.validateManifest(m), /jankara: 欠けています/));
  // fresh: 店の行に 1 文字ずつ。common・chains は空
  m = structuredClone(manifest);
  m.files.bigecho.fresh = '0';
  assert.ok(hasError(L.validateManifest(m), /長さ 1 が count 2/));
  m.files.bigecho.fresh = '0z-';
  assert.ok(hasError(L.validateManifest(m), /長さ 3 が count 2/));
  for (const fresh of ['0A', '0 ', '0.', { 'be-example': 1 }, 12]) {
    m.files.bigecho.fresh = fresh;
    assert.ok(L.validateManifest(m).length > 0, JSON.stringify(fresh));
  }
  m.files.bigecho.fresh = 'z-';
  assert.deepEqual(L.validateManifest(m), []);
  m = structuredClone(manifest);
  m.files.common.fresh = '0';
  assert.ok(hasError(L.validateManifest(m), /common・chains は ""/));
  assert.deepEqual(L.freshDays('09az-'), [0, 9, 10, 35, null]);
  assert.throws(() => L.freshDays('A'));
  m = structuredClone(manifest);
  m.files['Bad-Name'] = m.files.kan;
  assert.ok(L.validateManifest(m).length > 0);
  m = structuredClone(manifest);
  m.files.kan.sha256 = 'ABC';
  assert.ok(L.validateManifest(m).length > 0);
  m = structuredClone(manifest);
  m.format = 2;
  assert.ok(L.validateManifest(m).length > 0);
});

// ---- 書き出しとコマンド ----

test('行を id の順に書き、strict なら誤りがあれば書かない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3lib-'));
  try {
    const path = join(dir, 'v3', 'bigecho.jsonl');
    const rows = rowsOf('bigecho').reverse();
    assert.deepEqual(L.writeLines(path, 'bigecho', rows), { count: 2, bytes: Buffer.byteLength(readExample('bigecho')), replaced: [] });
    assert.equal(readFileSync(path, 'utf8'), readExample('bigecho'));
    assert.deepEqual(L.readLines(path).rows.map((row) => row.id), ['be-example', 'be-example2']);
    const bad = join(dir, 'v3', 'kan.jsonl');
    const broken = rowOf('kan', 'kan-example');
    broken.tables[0].plans[0].rows[0].prices = [1];
    assert.throws(() => L.writeLines(bad, 'kan', [broken], { strict: true }), /本体に誤りがあるので書きません/);
    assert.ok(!existsSync(bad));
    assert.throws(() => L.writeLines(bad, 'kan', [rowOf('kan', 'kan-example'), rowOf('kan', 'kan-example')]), /同じ id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('コマンド check: 例は 0、誤りがあれば 1 で終わる', () => {
  const ok = spawnSync(process.execPath, [LIB, 'check', join(EXAMPLES, 'manifest.json'), join(EXAMPLES, 'jankara.jsonl'), join(EXAMPLES, 'common.jsonl')], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const dir = mkdtempSync(join(tmpdir(), 'v3lib-'));
  try {
    const bad = join(dir, 'kan.jsonl');
    writeFileSync(bad, readExample('kan').replace('"base":0', '"base":7'));
    const ng = spawnSync(process.execPath, [LIB, 'check', bad], { encoding: 'utf8' });
    assert.equal(ng.status, 1);
    assert.match(ng.stdout, /tables に無い番号/);
    const usage = spawnSync(process.execPath, [LIB], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- レビューの指摘（SPEC-01・SPEC-02・SPEC-06・CONVC-13） ----

test('SPEC-01: 両端が時刻で 5:00 より前に始まる窓は、前日の営業日の窓（24:00 以降）にする', () => {
  // 暦日の 02:00〜08:00 のままだと、エンジンは 0 時以降の曜日の規則（overnight_day）を見ずに暦日で確定させる
  assert.deepEqual(L.parseWindow('2:00～8:00'), { from: '26:00', to: '32:00' });
  assert.deepEqual(L.parseWindow('2:30～8:00'), { from: '26:30', to: '32:00' });
  assert.deepEqual(L.parseWindow('0:30～8:00'), { from: '24:30', to: '32:00' });
  assert.deepEqual(L.parseWindow('0:00～5:00'), { from: '24:00', to: '29:00' });
  assert.deepEqual(L.parseWindow('4:59～6:00'), { from: '28:59', to: '30:00' });
  // 5:00 ちょうどは営業日の始まり（ジャンカラの「5時～10時」）なので変えない
  assert.deepEqual(L.parseWindow('5時～10時'), { from: '05:00', to: '10:00' });
  assert.deepEqual(L.parseWindow('翌2:00～翌8:00'), { from: '26:00', to: '32:00' });
  // 最終受付も同じ窓の中の時刻にする
  const night = L.parseWindow('2:00～8:00');
  assert.equal(L.parseLastEntry('7時', night), '31:00');
  assert.equal(L.parseLastEntry('2:30', night), '26:30');
  assert.equal(L.parseLastEntry('1:30', night), undefined, '窓の始まりより前');
  // 書いた行が検査に通る（窓の向き・長さ）
  const row = rowOf('bigecho', 'be-example');
  const plan = row.tables[0].plans.find((item) => item.kind === 'free');
  assert.ok(plan, '例に free のプランがある');
  plan.window = night;
  plan.last_entry = L.parseLastEntry('5時', night);
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str' }), []);
});

test('SPEC-06: completeRows は表記の揺れた『平日』（括弧・空白・全角）にも祝日の行を足す', () => {
  for (const label of ['平日', '（平日）', '(平日)', '平日 ', ' 平 日', '【平日】']) {
    const days = L.labelToDays(label);
    assert.deepEqual(days, ['mon', 'tue', 'wed', 'thu', 'fri'], label);
    const rows = L.completeRows([{ label, days, prices: [300] }], null);
    assert.deepEqual(rows[1].days, ['sat', 'sun', 'hol'], label);
  }
  // 月〜金と書いた行は今までどおり祝日を足さない（祝日を含むかは公式の表記で決まらない。変換が読む）
  assert.deepEqual(L.completeRows([{ label: '月~金', days: ['mon', 'tue', 'wed', 'thu', 'fri'], prices: [300] }], null)[1].days, ['sat', 'sun']);
});

test('SPEC-02: writeLines は検査に通らない店だけ conversion_error の unknown にして、残りの店を書く', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3lib-'));
  try {
    const path = join(dir, 'kan.jsonl');
    const good = rowOf('kan', 'kan-example');
    const broken = { ...rowOf('kan', 'kan-example'), id: 'kan-example2' };
    broken.tables[0].plans[0].rows[0].prices = [1];
    const logs = [];
    const result = L.writeLines(path, 'kan', [broken, good], { log: (line) => logs.push(line) });
    assert.equal(result.count, 2);
    assert.deepEqual(result.replaced, ['kan-example2']);
    const { rows } = L.readLines(path, { name: 'kan' });
    assert.deepEqual(rows[0], good);
    assert.equal(rows[1].id, 'kan-example2');
    assert.equal(rows[1].status, 'unknown');
    assert.equal(rows[1].reason, 'conversion_error');
    assert.match(rows[1].detail, /長さ/);
    assert.equal(rows[1].tables, undefined);
    assert.ok(logs.some((line) => /^::warning::kan: /.test(line) && line.includes('kan-example2')), logs.join('\n'));
    // strict なら今までどおり書かずに例外
    const strictPath = join(dir, 'strict', 'kan.jsonl');
    assert.throws(() => L.writeLines(strictPath, 'kan', [broken, good], { strict: true }), /本体に誤りがあるので書きません/);
    assert.ok(!existsSync(strictPath));
    // 本体の形の誤り（同じ id）は店だけ外せないので、今までどおり書かない
    assert.throws(() => L.writeLines(path, 'kan', [good, good], { log: () => {} }), /同じ id/);
    // 全部が通るときは replaced が空
    assert.deepEqual(L.writeLines(path, 'kan', [good]).replaced, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SPEC-02: ジャンカラの行は店の情報を残して unknown にする（店の情報はジャンカラの行に必須）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3lib-'));
  try {
    const path = join(dir, 'jankara.jsonl');
    const source = rowsOf('jankara');
    const broken = structuredClone(source.find((row) => row.status === 'priced'));
    broken.tables[0].bands = [{ from: '19:00', to: '10:00' }];
    const rows = source.map((row) => (row.id === broken.id ? broken : row));
    const result = L.writeLines(path, 'jankara', rows, { log: () => {} });
    assert.deepEqual(result.replaced, [broken.id]);
    const back = L.readLines(path, { name: 'jankara' }).rows.find((row) => row.id === broken.id);
    assert.equal(back.status, 'unknown');
    assert.equal(back.reason, 'conversion_error');
    for (const key of ['name', 'url', 'prefecture', 'address', 'lat', 'lng']) assert.equal(back[key], broken[key], key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CONVC-13: notes が上限（32 件）を超えた行も、その店だけ unknown にして書く（超えた欄は落とす）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3lib-'));
  try {
    const path = join(dir, 'kan.jsonl');
    const many = { ...rowOf('kan', 'kan-example'), id: 'kan-example2' };
    many.notes = Array.from({ length: 33 }, (_, i) => `注記 ${i}`);
    // 変換がすでに unknown にした行でも notes が多すぎれば同じ（megabig の finalizeRow は notes をそのまま写す）
    const unknownMany = { id: 'kan-example3', status: 'unknown', reason: 'conversion_error', detail: 'x', notes: many.notes };
    const result = L.writeLines(path, 'kan', [rowOf('kan', 'kan-example'), many, unknownMany], { log: () => {} });
    assert.deepEqual(result.replaced, ['kan-example2', 'kan-example3']);
    const rows = L.readLines(path, { name: 'kan' }).rows;
    for (const row of rows.slice(1)) {
      assert.equal(row.status, 'unknown');
      assert.equal(row.reason, 'conversion_error');
      assert.equal(row.notes, undefined);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 注意する幅（U-04。addCautionPeriods・cautionWordsOf） ----

const CAUTIONS = [
  { id: 'haru', label: '春季・春休み', from: '03-15', to: '04-10', basis: 'x' },
  { id: 'gw', label: 'ゴールデンウィーク', from: '04-25', to: '05-10', basis: 'x' },
  { id: 'natsu', label: '夏季・夏休み', from: '07-15', to: '08-31', basis: 'x' },
  { id: 'obon', label: 'お盆', from: '08-05', to: '08-20', basis: 'x' },
  { id: 'fuyu', label: '冬季・年末年始', from: '11-20', to: '01-12', basis: 'x' },
];
const add = (periods, ids, readDate = '2026-12-10', base = 0) => L.addCautionPeriods(periods, base, ids, CAUTIONS, readDate);
const brief = (periods) => periods.map((p) => [p.from, p.to, p.table, p.label]);
const caution = (from, to, label) => ({ from, to, table: '?', label, reason: 'period_unknown' });
const SUFFIX = '（公式に日付なし）';
// 期間の検査（SPEC 5.8）を通る行に入れて確かめる
const checkedPeriods = (periods) => {
  const row = rowOf('kan', 'kan-example');
  row.schedule.regular = { ...row.schedule.regular, periods };
  return L.validateRow(row, { name: 'kan', idType: 'str' });
};

test('注意する幅: id が空・base が "?" なら何も変えない（同じ配列の中身）', () => {
  const periods = [{ from: '2026-12-01', to: '2026-12-05', table: 0, label: 'a' }];
  assert.deepEqual(add(periods, []), periods);
  assert.deepEqual(add([], []), []);
  assert.deepEqual(add(periods, ['gw'], '2026-12-10', '?'), periods);
  assert.deepEqual(add(periods, ['gw'], '2026-12-10', '?'), [{ from: '2026-12-01', to: '2026-12-05', table: 0, label: 'a' }]);
});

test('注意する幅: 期間が無い店は、読んだ日の年の前後 1 年の幅と尻尾ができる（年をまたぐ幅は翌年まで。読んだ日で絞らない）', () => {
  const out = add([], ['gw', 'fuyu']);
  assert.deepEqual(brief(out), [
    ['2025-04-25', '2025-05-10', '?', `ゴールデンウィーク${SUFFIX}`],
    ['2025-11-20', '2026-01-12', '?', `冬季・年末年始${SUFFIX}`],
    ['2026-04-25', '2026-05-10', '?', `ゴールデンウィーク${SUFFIX}`],
    ['2026-11-20', '2027-01-12', '?', `冬季・年末年始${SUFFIX}`],
    ['2027-04-25', '2027-05-10', '?', `ゴールデンウィーク${SUFFIX}`],
    ['2027-11-20', '2028-01-12', '?', `冬季・年末年始${SUFFIX}`],
    ['2028-04-25', null, '?', L.CAUTION_TAIL_LABEL],
  ]);
  for (const period of out) assert.ok(period.reason === 'period_unknown');
  assert.deepEqual(checkedPeriods(out), []);
  // 読んだ日が違っても、同じ年なら同じ（読んだ日で絞らない）
  assert.deepEqual(add([], ['gw', 'fuyu'], '2026-01-02'), add([], ['gw', 'fuyu'], '2026-12-31'));
});

test('注意する幅: 年またぎ。読んだ日が 1 月上旬なら前の年の冬の幅が過去として入り、12 月なら翌年の 1/12 まで', () => {
  const january = add([], ['fuyu'], '2027-01-05');
  assert.deepEqual(brief(january).map((p) => [p[0], p[1]]), [
    ['2026-11-20', '2027-01-12'], ['2027-11-20', '2028-01-12'], ['2028-11-20', '2029-01-12'], ['2029-11-20', null],
  ]);
  const december = add([], ['fuyu'], '2026-12-31');
  assert.deepEqual(brief(december).map((p) => [p[0], p[1]]), [
    ['2025-11-20', '2026-01-12'], ['2026-11-20', '2027-01-12'], ['2027-11-20', '2028-01-12'], ['2028-11-20', null],
  ]);
});

test('注意する幅: 夏と盆は重なるので 1 つにまとめ、label は policies の順に「・」でつなぐ', () => {
  const out = add([], ['natsu', 'obon']);
  assert.deepEqual(brief(out).slice(0, 3), [
    ['2025-07-15', '2025-08-31', '?', `夏季・夏休み・お盆${SUFFIX}`],
    ['2026-07-15', '2026-08-31', '?', `夏季・夏休み・お盆${SUFFIX}`],
    ['2027-07-15', '2027-08-31', '?', `夏季・夏休み・お盆${SUFFIX}`],
  ]);
  // お盆だけなら、お盆の幅だけ
  assert.deepEqual(brief(add([], ['obon'])).slice(0, 2), [
    ['2025-08-05', '2025-08-20', '?', `お盆${SUFFIX}`], ['2026-08-05', '2026-08-20', '?', `お盆${SUFFIX}`],
  ]);
  // ids の順は関係ない
  assert.deepEqual(add([], ['obon', 'natsu']), out);
});

test('注意する幅: 5 つ全部。年ごとに 春・GW・夏盆・冬 の 4 つ、尻尾は Y+2 の春の初日から', () => {
  const out = add([], L.CAUTION_IDS);
  assert.equal(out.length, 3 * 4 + 1);
  assert.deepEqual(out.at(-1), { from: '2028-03-15', to: null, table: '?', label: L.CAUTION_TAIL_LABEL, reason: 'period_unknown' });
  assert.deepEqual(checkedPeriods(out), []);
});

test('注意する幅: いまある期間が勝つ。幅の途中にある公式の期間で前後に割れる', () => {
  const official = { from: '2027-04-28', to: '2027-05-02', table: '?', label: '公式', reason: 'period_unknown' };
  const out = add([official], ['gw']);
  assert.deepEqual(brief(out).filter((p) => p[0] >= '2027-04-01' && p[0] < '2027-06-01'), [
    ['2027-04-25', '2027-04-27', '?', `ゴールデンウィーク${SUFFIX}`],
    ['2027-04-28', '2027-05-02', '?', '公式'],
    ['2027-05-03', '2027-05-10', '?', `ゴールデンウィーク${SUFFIX}`],
  ]);
  assert.deepEqual(out.find((p) => p.label === '公式'), official);
  assert.deepEqual(checkedPeriods(out.map((p) => ({ ...p }))), []);
  // 番号の表の期間も同じ（公式の表のある日は番号のまま）
  const numbered = { from: '2027-04-28', to: '2027-05-02', table: 0, label: '公式の表' };
  const out2 = add([numbered], ['gw']);
  assert.deepEqual(out2.find((p) => p.table === 0), numbered);
  assert.equal(out2.filter((p) => p.label.startsWith('ゴールデンウィーク') && p.from.startsWith('2027')).length, 2);
});

test('注意する幅: 幅を全部覆う公式の期間があれば、その幅は足さない。端がずれた期間は、はみ出た日だけ足す', () => {
  const cover = { from: '2026-04-20', to: '2026-05-15', table: '?', label: '公式', reason: 'period_unknown' };
  const out = add([cover], ['gw']);
  assert.ok(!out.some((p) => p.from >= '2026-04-01' && p.from <= '2026-06-01' && p.label !== '公式'));
  const edge = { from: '2026-05-01', to: '2026-05-31', table: 1, label: '公式の表' };
  const out2 = add([edge], ['gw']);
  assert.deepEqual(brief(out2).filter((p) => p[0].startsWith('2026')), [
    ['2026-04-25', '2026-04-30', '?', `ゴールデンウィーク${SUFFIX}`],
    ['2026-05-01', '2026-05-31', 1, '公式の表'],
  ]);
});

test('注意する幅: from が null の最初の期間・to が null の最後の期間を正しく扱う', () => {
  const head = { from: null, to: '2026-05-05', table: '?', label: '始まりなし', reason: 'period_unknown' };
  const out = add([head], ['gw']);
  assert.deepEqual(out[0], head);
  assert.ok(!out.some((p) => p.from <= '2026-05-05' && p !== head), '2025 年の幅も、始まりなしの期間に覆われる');
  assert.deepEqual(out[1], caution('2026-05-06', '2026-05-10', `ゴールデンウィーク${SUFFIX}`));
  assert.deepEqual(checkedPeriods(out), []);
  // 終わりなしの最後の期間があれば、尻尾は足さず、その期間より後の幅も足さない
  const tail = { from: '2027-01-01', to: null, table: '?', label: '終わりなし', reason: 'calendar_end' };
  const out2 = add([tail], ['gw', 'fuyu']);
  assert.deepEqual(out2.at(-1), tail);
  assert.ok(out2.every((p) => p === out2.at(-1) || p.to !== null));
  assert.ok(!out2.some((p) => p.label === L.CAUTION_TAIL_LABEL));
  assert.ok(out2.every((p, i) => i === 0 || out2[i - 1].to < p.from || p.from === null));
  assert.deepEqual(checkedPeriods(out2), []);
  // 前からも後ろからも覆う: 何も足さない
  const whole = { from: null, to: null, table: '?', label: '全部', reason: 'calendar_end' };
  assert.deepEqual(add([whole], L.CAUTION_IDS), [whole]);
});

test('注意する幅: 入れた期間の配列を書き換えない。2/29 の幅はうるう年でない年の 2/28', () => {
  const input = [{ from: '2027-04-28', to: '2027-05-02', table: 0, label: '公式の表' }];
  const copy = structuredClone(input);
  add(input, ['gw']);
  assert.deepEqual(input, copy);
  const leap = [{ id: 'haru', label: '春', from: '02-29', to: '03-02', basis: 'x' }];
  const out = L.addCautionPeriods([], 0, ['haru'], leap, '2027-06-01');
  assert.deepEqual(out.map((p) => [p.from, p.to]), [['2026-02-28', '2026-03-02'], ['2027-02-28', '2027-03-02'], ['2028-02-29', '2028-03-02'], ['2029-02-28', null]]);
});

test('注意する語: 文の語から幅の id を決める（NFKC。名前の無い言い方・「など」「等」は 5 つ全部。決められない語は undatable）', () => {
  const words = (text) => L.cautionWordsOf(text);
  assert.deepEqual(words('ゴールデンウイークは料金が異なります').ids, ['gw']);
  assert.deepEqual(words('ＧＷは料金が異なります').ids, ['gw']);
  assert.deepEqual(words('大型連休は料金が異なります'), { ids: ['gw'], undatable: false, found: true });
  assert.deepEqual(words('春休み・夏休みは料金が異なります').ids, ['haru', 'natsu']);
  assert.deepEqual(words('冬期・正月は料金が異なります').ids, ['fuyu']);
  assert.deepEqual(words('お盆は料金が異なります').ids, ['obon']);
  assert.deepEqual(words('お盆・年末年始などは料金が異なります').ids, L.CAUTION_IDS);
  assert.deepEqual(words('お盆期間・年末年始等は料金が異なります').ids, L.CAUTION_IDS);
  for (const nameless of ['特別期間', '特別料金期間', '繁忙期', '繁忙期間', '繁忙時期', '特定日']) assert.deepEqual(words(`${nameless}は料金が異なります`).ids, L.CAUTION_IDS, nameless);
  assert.deepEqual(words('シルバーウィークは料金が異なります'), { ids: [], undatable: true, found: true });
  assert.equal(words('周辺施設イベントにより料金が異なります').undatable, true);
  // クリスマスは冬の幅（11/20〜1/12）の中の日なので fuyu
  assert.deepEqual([words('クリスマスは料金が異なります').ids, words('クリスマスは料金が異なります').undatable], [['fuyu'], false]);
  assert.equal(words('祝祭日は料金が異なります').found, false);
  assert.deepEqual(words('土日祝日は料金が異なります'), { ids: [], undatable: false, found: false });
  assert.deepEqual(words('GW・シルバーウィークは料金が異なります'), { ids: ['gw'], undatable: true, found: true });
});
