// scripts/v3/jankara.mjs（ジャンカラの v3 変換）の試験。通信しない。今日の日付は引数で渡す。
// 入力: tests/fixtures/v3/jankara/period_tabs_shops.json（公式ページの 4 番・226 番の HTML を update_prices.parse_shop で読んだもの）、
//       source_shops.json（source/prices.json から抜き出した 16 店）
// 実行: node --test tests/v3_jankara.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as L from '../scripts/v3/lib.mjs';
import * as J from '../scripts/v3/jankara.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'v3', 'jankara');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const tabbed = readJson(join(FIXTURES, 'period_tabs_shops.json'));
const sourceShops = new Map(readJson(join(FIXTURES, 'source_shops.json')).shops.map((shop) => [shop.id, shop]));
const TODAY = '2026-11-30';
const NOTICE = '12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。';
const RESUME = '※1月4日以降は通常料金です。';

const clone = (value) => structuredClone(value);
const convert = (shop, today = TODAY) => J.convertShop(shop, { today });
const priced = (shop, today) => {
  const row = convert(shop, today);
  assert.equal(row.status, 'priced', `${shop.id}: ${row.reason} ${row.detail ?? ''}`);
  return row;
};

// エンジンの表の選び方（SPEC 9.4 の期間の部分）の試験用の写し。期間 → base の順。期間の理由は返さない
function tableFor(part, date) {
  const period = part.periods.find((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to));
  return period ? period.table : part.base;
}

// 合成した v2 の表（update_prices.parse_table の形）
function v2Table(band, plans, extra = {}) {
  return {
    band,
    customers: ['学生会員', '学生', '会員', 'シニア', '一般'],
    note: '',
    plans: plans.map(([name, hours, lastEntry, weekday, weekend, weekendLabel = '土日祝']) => ({
      name,
      hours,
      last_entry: lastEntry,
      days: [
        { day: '平日', prices: price(weekday) },
        { day: weekendLabel, prices: price(weekend) },
      ],
    })),
    ...extra,
  };
}
const price = (n) => Object.fromEntries(['学生会員', '学生', '会員', 'シニア', '一般'].map((c, i) => [c, n === null ? null : n + i * 10]));

function baseShop(overrides = {}) {
  const day = v2Table('昼', [['30分', '開店～19時', '', 280, 310], ['昼フリータイム', '11時～19時', '16:30', 1210, 1500]]);
  const night = v2Table('夜', [['30分', '19時～閉店', '', 420, 620, '金土日祝祝前'], ['夜フリータイム', '18時～5時', '22:45', 1850, 2720, '金土祝前']]);
  return {
    id: 7001, name: '試験店', url: 'https://jankara.ne.jp/shop/7001/', prefecture: '大阪府', address: '大阪府大阪市1-1',
    access: '', hours: '11:00〜5:00', lat: 34.7, lng: 135.5, alerts: [], alert_texts: [],
    regular: [day, night], solo: [], period_tables: null, unperiod_tables: null,
    checked_at: 1795912347, changed_at: 0, missing_strike: 0, closed: false,
    ...overrides,
  };
}

// ---- 告知の文 ----

test('告知の文「12月の金土日、12月21日～1月3日は年末年始料金を適用」を日付の集合として読む', () => {
  const parsed = J.parseNoticeSentence(NOTICE);
  assert.equal(parsed.name, '年末年始料金');
  assert.equal(parsed.items.length, 2);
  const season = J.resolveNotice(parsed, TODAY);
  assert.equal(season.from, '2026-12-04');
  assert.equal(season.to, '2027-01-03');
  // 12 月の金土日 12 日 + 12/21〜1/3 の 14 日 − 重なる 12/25〜27 の 3 日
  assert.equal(season.dates.length, 23);
  for (const date of ['2026-12-04', '2026-12-06', '2026-12-21', '2026-12-31', '2027-01-03']) assert.ok(season.dates.includes(date), date);
  for (const date of ['2026-12-07', '2026-12-10', '2026-12-17', '2027-01-04']) assert.ok(!season.dates.includes(date), date);
});

test('告知の年は今日以降に終わる最初の季節。年をまたぐ間も同じ季節を読む', () => {
  const parsed = J.parseNoticeSentence(NOTICE);
  assert.equal(J.resolveNotice(parsed, '2027-01-02').from, '2026-12-04');
  assert.equal(J.resolveNotice(parsed, '2027-01-02').to, '2027-01-03');
  assert.equal(J.resolveNotice(parsed, '2027-01-03').to, '2027-01-03');
  // 終わった後は次の年末年始（今日 2027-01-04 は 2027-12 の金土日が最初）
  const next = J.resolveNotice(parsed, '2027-01-04');
  assert.equal(next.from, '2027-12-03');
  assert.equal(next.to, '2028-01-03');
});

test('そのほかの型（単独の日付・半角のダッシュ・先頭の※）と、読めない文', () => {
  assert.deepEqual(J.resolveNotice(J.parseNoticeSentence('※12月31日、1月1日は特別料金を適用いたします。'), TODAY).dates, ['2026-12-31', '2027-01-01']);
  const dash = J.resolveNotice(J.parseNoticeSentence('12月28日-1月3日は年末年始料金を適用します'), TODAY);
  assert.equal(dash.from, '2026-12-28');
  assert.equal(dash.to, '2027-01-03');
  const weekdays = J.resolveNotice(J.parseNoticeSentence('12月の金・土は年末年始料金を適用いたします。'), TODAY);
  assert.deepEqual(weekdays.dates.slice(0, 3), ['2026-12-04', '2026-12-05', '2026-12-11']);
  for (const text of [
    '年末年始は特別料金となる場合があります。',
    '12月21日～は年末年始料金を適用いたします。',
    '12月の金土日、年末年始は年末年始料金を適用いたします。',
    '12月21日～1月3日は年末年始料金を適用いたします（一部店舗を除く）。',
    '',
  ]) assert.equal(J.parseNoticeSentence(text), null, text);
  // 存在しない日付は読まない
  assert.equal(J.resolveNotice(J.parseNoticeSentence('2月30日は特別料金を適用します'), TODAY), null);
});

test('告知の語があるのに文が無い・読めない店は period_undatable。告知が無ければ期間なし', () => {
  const noText = baseShop({ alerts: ['年末年始'], alert_texts: undefined });
  const row = convert(noText);
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'period_undatable');
  assert.match(row.detail, /告知の文が残っていない/);
  const unreadable = convert(baseShop({ alerts: ['年末年始'], alert_texts: ['年末年始は特別料金です。'] }));
  assert.equal(unreadable.reason, 'period_undatable');
  assert.match(unreadable.detail, /告知の日付を読めない/);
  // 語の文が別にある（1 つの語は読めたが、もう 1 つの語の文が無い）
  const missing = convert(baseShop({ alerts: ['年末年始', 'お盆'], alert_texts: [NOTICE] }));
  assert.equal(missing.reason, 'period_undatable');
  // 告知が無い店は、期間なし・告知なしの priced
  const plain = priced(baseShop());
  assert.deepEqual(plain.schedule.regular.periods, []);
  assert.equal(plain.notices, undefined);
});

// ---- 公式ページの 4 番（期間タブ 3 つ・1 名様は 1 つ目だけ）----

test('4 番: schema/v3/examples/jankara.jsonl の 4 番と同じ行になる（実データから作った例）', () => {
  const row = priced(tabbed['4']);
  const example = JSON.parse(readFileSync(join(ROOT, 'schema', 'v3', 'examples', 'jankara.jsonl'), 'utf8').split('\n')[1]);
  const { changed_at: changedAt, ...rest } = row;
  delete example.access;
  assert.equal(changedAt, 1795745624);
  // CJ-01: 例のファイルは直す前の変換で作ったもので、2・3 つ目のタブ（1 つ目の表の写し）の期間に表 0 を確定で入れている。
  // 例は manifest・差分の例（examples/delta）と組なので、作り直すまでは schedule だけを別に確かめる（作り直したら元の比較に戻す）。
  // schedule 以外（表・告知・営業時間など）は例と同じ
  assert.equal(L.canonicalJson({ ...rest, schedule: null }), L.canonicalJson({ ...example, schedule: null }));
  const lazy = '（取得した日の期間の表しか読めない）';
  assert.deepEqual(rest.schedule.regular, { base: '?', periods: [
    { from: null, to: '2026-12-03', table: 0, label: '12/3まで の料金' },
    { from: '2026-12-04', to: '2026-12-17', table: '?', label: `12/4〜12/17 の料金${lazy}`, reason: 'period_unknown' },
    { from: '2026-12-18', to: '2027-01-03', table: '?', label: `12/18〜1/3 の料金${lazy}`, reason: 'period_unknown' },
  ] });
  // 1 名様は例と同じ期間・表で、後のタブのラベルに理由が付くだけ
  assert.deepEqual(rest.schedule.solo, { ...example.schedule.solo,
    periods: example.schedule.solo.periods.map((p, i) => (i === 0 ? p : { ...p, label: `${p.label}${lazy}` })) });
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
});

test('4 番: 日ごとの表。注記の日は不明、そうでない日は期間の表、1/4 以降は不明', () => {
  const { schedule } = priced(tabbed['4']);
  const regular = (date) => tableFor(schedule.regular, date);
  assert.equal(regular('2026-12-03'), 0);
  assert.equal(regular('2026-12-04'), '?'); // 金
  // CJ-01: 2・3 つ目のタブの表は、静的な HTML では 1 つ目の表の写し（ページを開いた後にスクリプトが読み込む）なので、
  // 平日（注記の日ではない日）も "?"。以前はここを表 0 の確定にしていた
  assert.equal(regular('2026-12-07'), '?'); // 月
  assert.equal(regular('2026-12-10'), '?'); // 木
  assert.equal(regular('2026-12-11'), '?'); // 金
  assert.equal(regular('2026-12-17'), '?'); // 木。タブの最後の日
  assert.equal(regular('2026-12-18'), '?'); // 12/18〜20 は金土日、12/21〜は年末年始
  assert.equal(regular('2026-12-31'), '?');
  assert.equal(regular('2027-01-03'), '?');
  assert.equal(regular('2027-01-04'), '?'); // どのタブにも無い（base "?"）
  const solo = (date) => tableFor(schedule.solo, date);
  assert.equal(solo('2026-12-03'), 1);
  assert.equal(solo('2026-12-07'), '?'); // 1 名様の欄が無いタブ（未掲載か通常と同じか公式から決まらない）
  assert.equal(solo('2026-12-24'), '?');
  for (const period of [...schedule.regular.periods, ...schedule.solo.periods]) {
    assert.equal(period.reason, period.table === '?' ? 'period_unknown' : undefined);
  }
});

test('4 番: 1 名様の表は、1 名様の欄の時間帯（昼）だけ差し替えた完全な表', () => {
  const { tables } = priced(tabbed['4']);
  assert.equal(tables.length, 2);
  const [regular, solo] = tables;
  assert.equal(regular.plans.length, 5);
  assert.equal(solo.plans.length, 5);
  const byGroup = (table, group) => table.plans.filter((plan) => plan.group === group);
  for (const group of ['夜', '深夜']) assert.deepEqual(byGroup(solo, group), byGroup(regular, group));
  const weekend = (plan) => plan.rows.find((row) => row.days.includes('sun')).prices;
  assert.deepEqual(weekend(byGroup(regular, '昼')[0]), [310, 340, 320, 320, 370]);
  assert.deepEqual(weekend(byGroup(solo, '昼')[0]), [440, 470, 450, 450, 500]);
  assert.deepEqual(weekend(byGroup(solo, '昼')[1]), [2020, 2160, 2060, 2060, 2290]);
});

test('4 番: プランの窓・最終受付・営業時間・告知の原文', () => {
  const row = priced(tabbed['4']);
  const table = row.tables[0];
  assert.deepEqual(table.bands, [{ from: 'OPEN', to: '19:00' }, { from: '19:00', to: 'CLOSE' }]);
  const plan = (name) => table.plans.find((p) => p.name === name);
  assert.deepEqual(plan('夜フリータイム').window, { from: '18:00', to: '29:00' });
  assert.equal(plan('夜フリータイム').last_entry, '22:45');
  assert.deepEqual(plan('深夜フリータイム').window, { from: '23:00', to: '29:00' });
  assert.deepEqual(plan('深夜フリータイム').last_entry, [{ days: ['rest'], at: '27:00' }, { days: ['fri', 'sat', 'pre_hol'], at: '26:30' }]);
  assert.deepEqual(row.hours.week.mon, ['11:00', '29:00']);
  assert.deepEqual(row.notices, [{ from: '2026-12-04', text: '12月の金土日、12月21日～1月3日は年末年始料金を適用', to: '2027-01-03' }]);
  assert.equal(row.lat, 35.0439);
  assert.equal(row.lng, 135.77402);
  assert.equal(row.url, 'https://jankara.ne.jp/shop/4/');
});

test('226 番（構造化データが 2 つある店）: 期間タブの表を読める。表の注記（夕方フリータイムは 21 時終了）は金・土・祝前日を不明にする', () => {
  const row = priced(tabbed['226']);
  assert.equal(row.prefecture, '福岡県');
  assert.ok(row.address.startsWith('福岡県福岡市中央区西中洲11-5'));
  const plan = row.tables[0].plans.find((p) => p.name === '夕方フリータイム');
  assert.deepEqual(plan.window, { from: '15:00', to: '22:00' });
  assert.deepEqual(plan.rows.map((r) => r.days), [['rest'], ['sun'], ['fri', 'sat', 'hol', 'pre_hol']]);
  assert.deepEqual(plan.rows[2].prices, ['?', '?', '?', '?', '?']);
  assert.ok(row.tables[0].notes.includes('※金・土・祝前日の夕方フリータイムは21時終了となります。'));
});

// ---- 期間の分け方（注記の日と期間タブの表）----

const tab = (from, to, label) => ({ from, to, label });
const runs = (...items) => items.map(([from, to]) => ({ from, to, name: '年末年始料金' }));

test('注記の日: 注記の無い期間の表と同じなら不明、違う表ならその表（06 §2）', () => {
  const tabs = [tab(null, '2026-12-03', 'A'), tab('2026-12-04', '2026-12-17', 'B'), tab('2026-12-18', '2027-01-03', 'C')];
  const season = runs(['2026-12-04', '2026-12-06'], ['2026-12-18', '2027-01-03']);
  // B が A と同じ表（0）: 12/4〜6 は不明。C が別の表（1）: 注記の日も 1 を使う
  assert.deepEqual(J.splitTabs(tabs, [0, 0, 1], season).map((p) => [p.from, p.to, p.table]), [
    [null, '2026-12-03', 0], ['2026-12-04', '2026-12-06', '?'], ['2026-12-07', '2026-12-17', 0], ['2026-12-18', '2027-01-03', 1],
  ]);
  // 注記の無い期間（A）が無い（どのタブにも注記の日がある）→ 基準が無いので不明
  const noRef = [tab('2026-12-04', '2026-12-17', 'B'), tab('2026-12-18', '2027-01-03', 'C')];
  assert.deepEqual(J.splitTabs(noRef, [0, 1], season).map((p) => [p.from, p.to, p.table]), [
    ['2026-12-04', '2026-12-06', '?'], ['2026-12-07', '2026-12-17', 0], ['2026-12-18', '2027-01-03', '?'],
  ]);
  // 表の無い期間は不明のまま（reason 付き）
  const empty = J.splitTabs(tabs, [0, '?', 0], season);
  assert.equal(empty[1].table, '?');
  assert.equal(empty[1].reason, 'period_unknown');
  assert.equal(empty[1].label, 'B');
});

test('期間タブの境と注記の日が重なる・始まりも終わりも無いタブ', () => {
  const tabs = [tab(null, '2026-12-05', 'A'), tab('2026-12-06', null, 'B')];
  const pieces = J.splitTabs(tabs, [0, 0], runs(['2026-12-03', '2026-12-08']));
  assert.deepEqual(pieces.map((p) => [p.from, p.to, p.table]), [
    [null, '2026-12-02', 0], ['2026-12-03', '2026-12-08', '?'], ['2026-12-09', null, 0],
  ]);
  // 注記が無ければ期間は、タブのとおり
  assert.deepEqual(J.splitTabs(tabs, [0, 1], []).map((p) => [p.from, p.to, p.table]), [[null, '2026-12-05', 0], ['2026-12-06', null, 1]]);
});

// 期待を変えた（FIXCONV-02 の追加の直し）: 前は「内容違いのタブは別の表の番号で、その期間に確定で置く」だった。
// 表を置くのは取得した日のタブだけ。ほかのタブは、表が違っても "?"
test('期間タブの表が内容違いでも、表を置くのは取得した日のタブだけ（ほかのタブは "?"）。使わない表は残さない', () => {
  const shop = clone(tabbed['4']); // 2026-11-29 に取った記録（1 つ目のタブ）
  const lowered = clone(shop.period_tables[1].regular);
  lowered[0].plans[0].days[0].prices['一般'] = 300;
  shop.period_tables[1].regular = lowered;
  const row = priced(shop);
  assert.equal(row.tables.length, 2); // 0: 通常（12/3 まで）、1: 1 名様
  assert.equal(tableFor(row.schedule.regular, '2026-12-03'), 0);
  for (const date of ['2026-12-04', '2026-12-08', '2026-12-18']) assert.equal(tableFor(row.schedule.regular, date), '?', date);
  assert.equal(row.schedule.regular.periods.find((p) => p.from === '2026-12-04').label, `12/4〜12/17 の料金${J.LAZY_TAB_NOTE}`);
});

test('告知が無い店の期間タブ: 注記の日を作らず、タブどおり。空のタブは不明', () => {
  const shop = clone(tabbed['4']);
  shop.alerts = [];
  shop.alert_texts = [];
  shop.period_tables[1].regular = [];
  const row = priced(shop);
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table]), [
    // 12/18〜1/3 のタブは 1 つ目のタブと同じ表（写しかもしれない。CJ-01）なので "?"。以前は表 0 を確定にしていた
    [null, '2026-12-03', 0], ['2026-12-04', '2026-12-17', '?'], ['2026-12-18', '2027-01-03', '?'],
  ]);
  assert.equal(row.schedule.regular.periods[1].reason, 'period_unknown');
  assert.equal(row.schedule.regular.periods[1].label, '12/4〜12/17 の料金'); // 空のタブ。写しではないので印を付けない
  assert.match(row.schedule.regular.periods[2].label, /^12\/18〜1\/3 の料金（取得した日の期間の表しか読めない）$/);
  assert.equal(row.schedule.regular.base, '?');
  assert.equal(row.notices, undefined);
});

// 期待を変えた（FIXCONV-02 の追加の直し）: 前は後のタブを 1 つ目と違う表にして「各タブの期間に 1 名様の表」を確かめていた。
// 表を置くのは取得した日のタブだけなので、1 名様もその期間だけ
test('1 名様の欄がどのタブにも無く、タブの外に 1 名様の表があれば取得した日のタブの期間で使う。どちらも無ければその期間だけ通常の表で、ほかの期間は "?"', () => {
  const shop = clone(tabbed['4']); // 2026-11-29 に取った記録（1 つ目のタブ）
  const soloTable = clone(shop.period_tables[0].solo);
  shop.period_tables.forEach((p) => { p.solo = []; });
  // AUD-01: 1 名様の欄がどこにも無い店は、取得した日の期間の 1 名様料金は通常の表と同じ。ほかの期間は "?"
  const none = priced(shop);
  assert.equal(none.schedule.solo.base, '?');
  assert.equal(tableFor(none.schedule.solo, '2026-12-02'), tableFor(none.schedule.regular, '2026-12-02'));
  assert.notEqual(tableFor(none.schedule.solo, '2026-12-02'), '?');
  for (const date of ['2026-12-08', '2026-12-22']) assert.equal(tableFor(none.schedule.solo, date), '?', date);
  shop.unperiod_tables = { regular: [], solo: soloTable };
  const row = priced(shop);
  // タブの外の 1 名様の表は、取得した日のタブの通常の表に重ねる
  assert.notEqual(tableFor(row.schedule.solo, '2026-12-02'), '?');
  assert.notEqual(tableFor(row.schedule.solo, '2026-12-02'), tableFor(row.schedule.regular, '2026-12-02'));
  for (const date of ['2026-12-08', '2026-12-22']) assert.equal(tableFor(row.schedule.solo, date), '?', date);
  // 12/8 に取った記録（2 つ目のタブが取得した日の期間。初日ではない）では、その期間にだけ重ねる
  const later = priced({ ...clone(shop), checked_at: Date.UTC(2026, 11, 8, 3) / 1000 }, '2026-12-08');
  assert.notEqual(tableFor(later.schedule.solo, '2026-12-08'), '?');
  for (const date of ['2026-12-02', '2026-12-22']) assert.equal(tableFor(later.schedule.solo, date), '?', date);
});

// ---- 期間タブの無い店（今の元データ）----

test('3 重に並んだ同じ表は 1 つにまとめる。告知が無い店は base だけ', () => {
  const shop = sourceShops.get(262); // 期間タブの表が 3 重のままの店。1 名様の欄が無い
  const once = shop.regular.length / 3;
  assert.ok(Number.isInteger(once) && once >= 1);
  const row = priced({ ...clone(shop), alerts: [], alert_texts: [] });
  assert.equal(row.tables.length, 1);
  assert.deepEqual(row.schedule, { regular: { base: 0, periods: [] } });
  assert.equal(row.tables[0].plans.length, shop.regular.slice(0, once).flatMap((t) => t.plans).length);
});

test('期間タブの無い店の年末年始: 注記の日だけを不明の期間にし、ほかの日は base の表', () => {
  const row = priced(clone(sourceShops.get(262)));
  assert.equal(row.schedule.regular.base, 0);
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]), [
    ['2026-12-04', '2026-12-06', '?', 'period_unknown'],
    ['2026-12-11', '2026-12-13', '?', 'period_unknown'],
    ['2026-12-18', '2027-01-03', '?', 'period_unknown'],
  ]);
  assert.equal(tableFor(row.schedule.regular, '2026-12-08'), 0);
  assert.equal(tableFor(row.schedule.regular, '2026-12-24'), '?');
  assert.equal(row.schedule.solo, undefined);
  const withSolo = priced(clone(sourceShops.get(25)));
  assert.equal(tableFor(withSolo.schedule.solo, '2026-12-08'), 1);
  assert.equal(tableFor(withSolo.schedule.solo, '2026-12-11'), '?');
});

test('同じ欄の表が内容違いで並ぶ店（タブごとに違う表が混ざった古い記録）は period_undatable', () => {
  const shop = baseShop();
  const other = clone(shop.regular[0]);
  other.plans[0].days[0].prices['一般'] = 999;
  shop.regular = [...shop.regular, other];
  const row = convert(shop);
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'period_undatable');
  assert.match(row.detail, /内容違い/);
});

test('閉店した店は unknown（closed）。店の情報は残る', () => {
  const row = convert({ ...baseShop(), closed: true });
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'closed');
  assert.equal(row.closed, true);
  assert.equal(row.name, '試験店');
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
});

// ---- 元データの癖 ----

test('パック・エンドレス・ナイトパック: 欄にプラン名、プラン名に窓の表記が入った型を読む', () => {
  const pack = priced(clone(sourceShops.get(56)));
  const plan = pack.tables[0].plans.find((p) => p.kind === 'pack');
  assert.equal(plan.name, '昼3時間パック');
  assert.equal(plan.category, 'pack');
  assert.equal(plan.minutes, 180);
  assert.deepEqual(plan.window, { from: '10:00', to: '21:00' });
  const two = priced(clone(sourceShops.get(68)));
  assert.deepEqual(two.tables[0].plans.filter((p) => p.kind === 'pack').map((p) => p.minutes), [180, 300]);
  const night = priced(clone(sourceShops.get(8)));
  const nightPack = night.tables[0].plans.find((p) => p.name === 'ナイトパック');
  assert.equal(nightPack.kind, 'free');
  assert.equal(nightPack.category, 'night');
  assert.deepEqual(nightPack.window, { from: '22:00', to: '34:00' });
  const endless = priced(clone(sourceShops.get(174))).tables[0].plans.find((p) => p.category === 'endless');
  assert.equal(endless.name, 'エンドレスフリータイム');
  assert.deepEqual(endless.window, { from: '10:00', to: '29:00' });
  const morning = night.tables[0].plans.find((p) => p.group === '朝');
  assert.deepEqual([morning.name, morning.kind, morning.window], ['朝フリータイム', 'free', { from: '05:00', to: '10:00' }]);
});

test('窓の読めないプラン（※土日祝は10時～22時）は黙って金額を出さず、そのプランだけ全セル "?"（店は priced のまま）。ほかの型の読めないプランは店ごと unknown', () => {
  const row = priced(clone(sourceShops.get(160)));
  const pack = (table) => table.plans.filter((p) => p.name === '昼3時間パック');
  for (const part of ['regular', 'solo']) {
    const [plan, ...more] = pack(row.tables[row.schedule[part].periods.find((p) => typeof p.table === 'number')?.table ?? row.schedule[part].base]);
    assert.equal(more.length, 0);
    assert.deepEqual(plan.rows.map((r) => [r.days, r.prices]), [[['rest'], ['?', '?', '?', '?', '?']]]);
    assert.match(plan.rows[0].label, /窓が曜日で変わる/);
    assert.equal(plan.kind, 'pack');
    assert.equal(plan.minutes, 180);
    assert.deepEqual(plan.window, { from: '10:00', to: '22:00' }); // 11〜22 時と 10〜22 時の和（日ごとの窓は表せない）
  }
  // 1 名様の欄に無いのに通常の欄と重なるプラン（欄の名前の違う 2 つの通常の欄に同じプラン）は不明のまま
  const shop = clone(sourceShops.get(106));
  shop.regular.push({ ...clone(shop.regular[0]), band: '昼2' });
  const overlap = convert(shop);
  assert.equal(overlap.reason, 'unreadable');
  assert.match(overlap.detail, /同じプランが重なっている|同じ欄/);
});

test('1 名様の欄に同じ名前・同じ時間のプランがあれば、欄の名前が違っても通常の欄のそのプランは写さない（253 番の朝フリータイム）', () => {
  // スーパージャンカラあべの（253 番）: 通常は「朝フリータイム」の欄、1 名様は「朝」の欄の中に、朝フリータイム 5時～10時。
  // 1 名様の金額（学生会員 平日 1980 円）を使い、通常の金額（1680 円）を 1 名様の表に写さない（重ねて不明にもしない）
  const row = priced(clone(sourceShops.get(253)));
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  const morningOf = (table) => table.plans.filter((p) => p.name === '朝フリータイム')
    .map((p) => [p.window, p.rows[0].label, p.rows[0].prices[0]]);
  assert.deepEqual(morningOf(row.tables[tableFor(row.schedule.regular, '2026-12-01')]), [[{ from: '05:00', to: '10:00' }, '平日', 1680]]);
  assert.deepEqual(morningOf(row.tables[tableFor(row.schedule.solo, '2026-12-01')]), [[{ from: '05:00', to: '10:00' }, '平日', 1980]]);
});

test('2026-12-02 の公式ページ 5 店（24 時間・1 名様なし・平日の時間違い・スーパージャンカラ・パック）: 期間タブと告知を読み、告知の日は "?"', () => {
  // tests/fixtures/v3/jankara/period_tabs_shops_20261202.json は tests/fixtures/jankara_shop*_20261202.html を parse_shop で読んだもの
  // （tests/test_jankara_periods.py が同じことを確かめる）
  const pages = readJson(join(FIXTURES, 'period_tabs_shops_20261202.json'));
  const day = '2026-12-02';
  // 12/3 までは表。12/4〜12/17・12/18〜1/3 のタブの表は 1 つ目のタブの写し（CJ-01）なので、期間ごと "?"（以前は 12/4〜12/17 の平日を
  // 表 0 の確定にしていた）。1/4 からは期間タブが無いので "?"
  const regular = [[null, '2026-12-03', 'T'], ['2026-12-04', '2026-12-17', '?'], ['2026-12-18', '2027-01-03', '?']];
  const solo = [[null, '2026-12-03', 'T'], ['2026-12-04', '2026-12-17', '?'], ['2026-12-18', '2027-01-03', '?']];
  const shape = (part) => part.periods.map((p) => [p.from, p.to, p.table === '?' ? '?' : 'T']);
  for (const id of ['262', '277', '115', '253', '68']) {
    const row = J.convertShop(clone(pages[id]), { today: day });
    assert.equal(row.status, 'priced', `${id}: ${row.reason} ${row.detail ?? ''}`);
    assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), [], id);
    assert.deepEqual(shape(row.schedule.regular), regular, id);
    assert.equal(row.schedule.regular.base, '?', id);
    // 1 名様の欄が無い店（262・277）も同じ形: 1 つ目のタブの期間は通常の表、後のタブの期間は "?"（AUD-01）
    assert.deepEqual(shape(row.schedule.solo), solo, id);
    if (id === '262' || id === '277') assert.equal(row.schedule.solo.periods[0].table, row.schedule.regular.periods[0].table, id);
  }
  // スーパージャンカラ（div.sjkprice の表）: 12/3 までの表は公式の金額（昼 30分 学生会員 平日 280 円・土日祝 340 円）
  const sjk = J.convertShop(clone(pages['253']), { today: day });
  const slot = sjk.tables[tableFor(sjk.schedule.regular, '2026-12-02')].plans.find((p) => p.kind === 'unit' && p.name === '30分');
  assert.deepEqual(slot.rows.map((r) => r.prices[0]), [280, 340]);
});

// ---- CJ-01: 期間タブの表（静的な HTML では、どのタブにも取得した時点の期間の表の写し。FIXCONV-02）----

const LAZY = '（取得した日の期間の表しか読めない）';
const pages1202 = () => readJson(join(FIXTURES, 'period_tabs_shops_20261202.json'));

test('CJ-01: タブの表がすべて同じ（写し）なら、取得した日（12/2）を含まないタブの期間は "?"。ラベルに理由を書く', () => {
  // 公式の店のページは、タブの中身をページを開いた後に読み込む（tests/fixtures/jankara_shop253_super_20261202.html の
  // loadTab）。取得が読む静的な HTML では、どのタブにも取得した時点の期間の表が入っていて、2026-12-02 の 69 店すべてで 3 つの表が同じだった
  const pages = pages1202();
  for (const id of ['262', '277', '115', '253', '68']) {
    const row = J.convertShop(clone(pages[id]), { today: '2026-12-02' });
    assert.equal(row.status, 'priced', id);
    const periods = row.schedule.regular.periods;
    for (const date of ['2026-12-07', '2026-12-08', '2026-12-10', '2026-12-14', '2026-12-17', '2026-12-21', '2027-01-03']) {
      assert.equal(tableFor(row.schedule.regular, date), '?', `${id} ${date}`);
    }
    assert.notEqual(tableFor(row.schedule.regular, '2026-12-03'), '?', id);
    assert.deepEqual(periods.slice(1).map((p) => [p.label, p.reason]), [
      [`12/4〜12/17 の料金${LAZY}`, 'period_unknown'], [`12/18〜1/3 の料金${LAZY}`, 'period_unknown'],
    ], id);
    // 1 名様の後のタブ（静的には空。AUD-01）も同じ理由
    assert.deepEqual(row.schedule.solo.periods.slice(1).map((p) => [p.table, p.label]), [
      ['?', `12/4〜12/17 の料金${LAZY}`], ['?', `12/18〜1/3 の料金${LAZY}`],
    ], id);
    // 使わなくなった表を残さない（表は 1 つ目のタブの通常と 1 名様だけ）
    const used = new Set([...periods, ...row.schedule.solo.periods].map((p) => p.table).filter((t) => t !== '?'));
    assert.equal(row.tables.length, used.size, id);
  }
});

// 期待を変えた（FIXCONV-02 の追加の直し）: 前は「タブの表が互いに違う記録は、各タブの表をその期間の表として使う」だった。
// 違う形は 12-02・12-04 の全店で 1 度も見ておらず、1 つの入れ物だけ読み取りが欠けた写しでも違って見える。
// 表を置くのは取得した日のタブだけ。ほかのタブは表が違っても "?"
test('CJ-01・FIXCONV-02: タブの表が互いに違う記録も、表を置くのは取得した日のタブだけ。ほかのタブは "?"', () => {
  const shop = clone(pages1202()['253']);
  const tab3 = shop.period_tables[2].regular;
  tab3[0].plans[0].days[0].prices['一般'] = 7777; // 12/18〜1/3 だけ違う表
  const row = J.convertShop(shop, { today: '2026-12-02' });
  assert.equal(row.status, 'priced');
  assert.notEqual(tableFor(row.schedule.regular, '2026-12-02'), '?');
  for (const date of ['2026-12-08', '2026-12-22', '2026-12-25', '2026-12-28']) assert.equal(tableFor(row.schedule.regular, date), '?', date);
  assert.deepEqual(row.schedule.regular.periods.filter((p) => p.label.endsWith(J.LAZY_TAB_NOTE)).map((p) => [p.from, p.to]),
    [['2026-12-04', '2026-12-17'], ['2026-12-18', '2027-01-03']]);
  // 違う表の金額はどこにも出ない
  const odd = tab3[0].plans[0].days[0].prices['一般'];
  assert.ok(!row.tables.some((t) => t.plans.some((p) => p.rows?.some((r) => r.prices.includes(odd)))), String(odd));
  assert.equal(tableFor(row.schedule.solo, '2026-12-22'), '?');
});

// 12-04 の shop 8（2 つ目のタブ 12/4〜12/17 が取得した日の期間）の 3 つ目のタブだけを壊す（v3_fuzz の性質の試験で見つかった形）
const brokenThirdTab = (how) => {
  const shop = clone(shop8()['20261204']);
  const tab3 = shop.period_tables[2].regular;
  if (how === 'delete') tab3.splice(1, 1); // 表を 1 つ消す（入れ物の読み取りが欠けた写し）
  else tab3[1].plans[0].days[0].prices['一般'] = 7777; // 金額を 1 つだけ変える
  return shop;
};

// 12-04 の表を、期間の初日の翌日（12-05 12:00 日本時間）に取った形（初日の記録には表を置かない。G1-conv-01）
const DEC5_JST_1200 = Date.UTC(2026, 11, 5, 3) / 1000;

test('FIXCONV-02: 3 つ目のタブの表を 1 つ消した・1 つの金額だけ変えた記録でも、1 つ目と 3 つ目の期間は "?"（取得した日のタブだけ表）', () => {
  for (const how of ['delete', 'change']) {
    const shop = brokenThirdTab(how);
    shop.checked_at = DEC5_JST_1200;
    const row = J.convertShop(shop, { today: '2026-12-04' });
    assert.equal(row.status, 'priced', `${how} ${row.detail}`);
    assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), [], how);
    const at = (date) => tableFor(row.schedule.regular, date);
    for (const date of ['2026-12-02', '2026-12-03', '2026-12-18', '2026-12-22', '2026-12-28', '2027-01-03']) assert.equal(at(date), '?', `${how} ${date}`);
    for (const date of ['2026-12-08', '2026-12-15']) assert.notEqual(at(date), '?', `${how} ${date}`);
    assert.deepEqual(row.schedule.regular.periods.filter((p) => p.label.endsWith(J.LAZY_TAB_NOTE)).map((p) => [p.from, p.to]),
      [[null, '2026-12-03'], ['2026-12-18', '2027-01-03']], how);
    assert.ok(!row.tables.some((t) => t.plans.some((p) => p.rows?.some((r) => r.prices.includes(7777)))), how);
    for (const date of ['2026-12-03', '2026-12-22']) assert.equal(tableFor(row.schedule.solo, date), '?', `${how} solo ${date}`);
  }
});

test('FIXCONV-02: タブの表が違うとき、取得した日のタブには自分の入れ物の表を置く', () => {
  const shop = clone(shop8()['20261204']);
  shop.checked_at = DEC5_JST_1200;
  shop.period_tables[1].regular[1].plans[0].days[0].prices['一般'] = 7777; // 取得した日のタブ（12/4〜12/17）の入れ物
  shop.period_tables[0].regular[1].plans[0].days[0].prices['一般'] = 8888; // 1 つ目のタブの入れ物
  const row = J.convertShop(shop, { today: '2026-12-04' });
  assert.equal(row.status, 'priced', row.detail);
  const plan = thirtyMinutes(row.tables[tableFor(row.schedule.regular, '2026-12-08')]);
  assert.ok(plan.rows.some((r) => r.prices.includes(7777)), JSON.stringify(plan.rows));
  assert.ok(!row.tables.some((t) => t.plans.some((p) => p.rows?.some((r) => r.prices.includes(8888)))));
  assert.equal(tableFor(row.schedule.regular, '2026-12-03'), '?');
});

test('FIXCONV-02・G1-conv-01: タブの表が違う記録も、初日に取れば（直す前の tables_at があっても）period_no_table', () => {
  for (const how of ['delete', 'change']) {
    for (const tablesAt of [undefined, Date.UTC(2026, 11, 4, 1, 56) / 1000]) {
      const shop = brokenThirdTab(how); // 12-04 10:56 に取った
      if (tablesAt !== undefined) shop.tables_at = tablesAt;
      const row = J.convertShop(shop, { today: '2026-12-04' });
      assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', 'tab-first-day 2026-12-04'], `${how} ${tablesAt}`);
    }
  }
});

test('FIXCONV-02: 取得した日のタブの全日が告知の日（12/18〜1/3）で、表が期間の前（12-04）から変わっていなければ、変換の誤りでなく period_no_table', () => {
  // 12/18〜1/3 は全日が「12月の金土日、12月21日〜1月3日」に入る。この記録の表は 12/4〜12/17 のもの（changed_at 12-04）で、期間が始まってから
  // 変わっていないので、年末年始の料金として置かない（変わっていれば置く。下の「告知の期間のタブ」）。表を置ける日が無い行は作れないので、店を期間による不明にする。
  // 直す前は「tables[0]: どの schedule からも指されていません」で conversion_error になり、全店が壊れと数えられた
  const shop = { ...clone(shop8()['20261204']), checked_at: Date.UTC(2026, 11, 19, 20) / 1000 };
  const row = J.convertShop(shop, { today: '2026-12-20' }); // 12-20 05:00（日本時間）に取った（12/18〜1/3 のタブの 3 日目）
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', 'tab-all-notice 2026-12-20']);
  // 同じ記録でも、告知の日でない日のあるタブ（12/4〜12/17 を 12/8 に取った）は金額が出る
  const mid = { ...clone(shop8()['20261204']), checked_at: Date.UTC(2026, 11, 7, 20) / 1000 };
  assert.equal(J.convertShop(mid, { today: '2026-12-08' }).status, 'priced');
});

// 期待を変えた（FIXCONV-02・G1-conv-01）: 取得した日がタブの初日の記録には表を置かないので、初日の翌日（12/5）に取った形にした
test('CJ-01: 12/5 に取り直した記録（1 つ目のタブが 12/4〜12/17）では、その期間の平日にまた金額が出る', () => {
  // 2026-12-02 の 253 番のページを、12/5 に取り直した形に日付だけ変えたもの（1 つ目のタブがその日の期間。後のタブは写し）
  const shop = clone(pages1202()['253']);
  const [first] = shop.period_tables;
  shop.period_tables = [
    { ...clone(first), from: '2026-12-04', to: '2026-12-17', label: '12/4〜12/17 の料金' },
    { from: '2026-12-18', to: '2027-01-03', label: '12/18〜1/3 の料金', regular: clone(first.regular), solo: [] },
    { from: '2027-01-04', to: null, label: '1/4から の料金', regular: clone(first.regular), solo: [] },
  ];
  shop.checked_at = DEC5_JST_1200;
  for (const today of ['2026-12-04', '2026-12-20', '2027-01-10']) {
    const row = J.convertShop(clone(shop), { today });
    assert.equal(row.status, 'priced', today);
    const at = (date) => tableFor(row.schedule.regular, date);
    for (const date of ['2026-12-07', '2026-12-08', '2026-12-10', '2026-12-14', '2026-12-17']) assert.equal(at(date), 0, `${today} ${date}`);
    // 告知の日（12月の金土日）、取得した日を含まないタブ（12/18〜1/3・1/4〜）は "?"
    for (const date of ['2026-12-04', '2026-12-05', '2026-12-11', '2026-12-18', '2026-12-21', '2027-01-04', '2027-02-01']) assert.equal(at(date), '?', `${today} ${date}`);
    assert.equal(tableFor(row.schedule.solo, '2026-12-08'), 1, today);
    assert.equal(tableFor(row.schedule.solo, '2027-01-04'), '?', today);
  }
});

// ---- FIXCONV-02: 静的な表は取得した時点の期間の表（2026-12-04 の実際の取得で確かめた）----

const shop8 = () => readJson(join(FIXTURES, 'period_tabs_shop8_20261202_20261204.json'));
const DEC4_JST_0005 = Date.UTC(2026, 11, 3, 15, 5) / 1000; // 2026-12-04 00:05（日本時間）
const thirtyMinutes = (table) => table.plans.find((p) => p.kind === 'unit' && p.name === '30分' && p.group === '昼');

test('FIXCONV-02: 12-02 に取った記録は 12/3 までに表、12/4 以降は "?"（取得した日を含まないタブ）', () => {
  const row = J.convertShop(clone(shop8()['20261202']), { today: '2026-12-04' });
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  const at = (date) => tableFor(row.schedule.regular, date);
  for (const date of ['2026-12-02', '2026-12-03']) assert.notEqual(at(date), '?', date);
  for (const date of ['2026-12-04', '2026-12-07', '2026-12-08', '2026-12-14', '2026-12-18', '2027-01-04']) assert.equal(at(date), '?', date);
  assert.deepEqual(row.schedule.regular.periods.filter((p) => p.label.endsWith(J.LAZY_TAB_NOTE)).map((p) => [p.from, p.to]),
    [['2026-12-04', '2026-12-17'], ['2026-12-18', '2027-01-03']]);
  // 12/3 までの表は前の期間の金額（昼 30分 会員 土日祝 200 円）
  const plan = thirtyMinutes(row.tables[at('2026-12-02')]);
  assert.ok(plan.rows.some((r) => r.label === '土日祝' && r.prices.includes(200)), JSON.stringify(plan.rows));
});

test('FIXCONV-02: 12-04 の表を 12-05 に取った記録は 12/7〜10・12/14〜17 に表、12/3 までと 12/18 以降・告知の日は "?"', () => {
  const shop = clone(shop8()['20261204']);
  shop.checked_at = DEC5_JST_1200; // 12-04 10:56 の実際の取得は期間の初日なので、表を置かない（下の試験）。翌日に取った形
  for (const today of ['2026-12-04', '2026-12-20']) {
    const row = J.convertShop(clone(shop), { today });
    assert.equal(row.status, 'priced', row.detail);
    assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
    const at = (date) => tableFor(row.schedule.regular, date);
    for (const date of ['2026-12-07', '2026-12-08', '2026-12-10', '2026-12-14', '2026-12-17']) assert.notEqual(at(date), '?', `${today} ${date}`);
    // 12/3 まで（取得した日を含まないタブ）、12/4〜6・12/11〜13（告知「12月の金土日」。比べる注記の無い期間の表が無いので "?"）、
    // 12/18 以降・1/4 以降は "?"
    for (const date of ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-11', '2026-12-13', '2026-12-18', '2026-12-21', '2027-01-04']) {
      assert.equal(at(date), '?', `${today} ${date}`);
    }
    // 表は 12/4〜12/17 の期間のもの（昼 30分 会員 金土日祝祝前 330 円）
    const plan = thirtyMinutes(row.tables[at('2026-12-08')]);
    assert.ok(plan.rows.some((r) => r.prices.includes(330)), JSON.stringify(plan.rows));
    assert.ok(!plan.rows.some((r) => r.prices.includes(200)), JSON.stringify(plan.rows));
    assert.equal(row.schedule.regular.periods.find((p) => p.to === '2026-12-03').label, `12/3まで の料金${J.LAZY_TAB_NOTE}`);
    // 1 名様（静的な表は 1 つ目のタブの入れ物にあるが、取得した時点の期間のもの）も 12/4〜12/17 の期間に置く
    assert.notEqual(tableFor(row.schedule.solo, '2026-12-08'), '?');
    assert.equal(tableFor(row.schedule.solo, '2026-12-02'), '?');
  }
});

// 期待を変えた（G1-conv-01）: 前は tables_at（表が変わった時刻）の日が初日以上なら初日の記録にも表を置いたが、tables_at は
// 見出しだけの変化・前回の記録が無い店・取得の形の変更でも進み、前の期間の表を新しい期間に確定で置いた。今は初日の記録には置かない
test('G1-conv-01: 期間の初日に取った記録は、見出しだけ変わった・前回の記録が無い・表が本当に変わった、のどれでも period_no_table。翌日に取れば金額', () => {
  const before = clone(shop8()['20261202']); // 前の期間（12/3 まで）の表
  const relabel = (shop) => ({ ...shop, period_tables: shop.period_tables.map((tab) => ({ ...tab, label: `${tab.label}（見出しだけ変わった）` })) });
  const cases = {
    // 表は前の期間のまま、見出しだけ変わった（直す前は tables_at が今回の時刻になった）
    headings: (at) => ({ ...relabel(clone(before)), checked_at: at, tables_at: at }),
    // 前回の記録が無い店（直す前は tables_at が今回の時刻になった）。表は前の期間のまま
    'new-shop': (at) => ({ ...clone(before), checked_at: at, tables_at: at }),
    // 表が本当に変わった（12-04 10:56 の実際の取得。直す前は tables_at が今回の時刻）
    changed: (at) => ({ ...clone(shop8()['20261204']), checked_at: at, tables_at: at }),
    // tables_at の無い記録（今の取得の形）
    plain: (at) => { const shop = { ...clone(shop8()['20261204']), checked_at: at }; delete shop.tables_at; return shop; },
  };
  const firstDay = [DEC4_JST_0005, Date.UTC(2026, 11, 3, 19, 10) / 1000, shop8()['20261204'].checked_at, Date.UTC(2026, 11, 4, 14, 59) / 1000];
  for (const [name, make] of Object.entries(cases)) {
    for (const at of firstDay) {
      const row = J.convertShop(make(at), { today: '2026-12-04' });
      assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', 'tab-first-day 2026-12-04'], `${name} ${at}`);
    }
  }
  // 翌日（12-05 04:10）に取れば、そのタブの表（取得した日の期間）
  const nextDay = Date.UTC(2026, 11, 4, 19, 10) / 1000;
  for (const name of ['changed', 'plain']) {
    const row = J.convertShop(cases[name](nextDay), { today: '2026-12-05' });
    assert.equal(row.status, 'priced', `${name} ${row.detail}`);
    assert.notEqual(tableFor(row.schedule.regular, '2026-12-08'), '?', name);
    assert.equal(tableFor(row.schedule.regular, '2026-12-18'), '?', name);
  }
});

test('FIXCONV-02: 期間の初日に取った記録は、どのタブにも置かない（period_no_table）。初日より後に取った記録はそのタブの表', () => {
  const recent = clone(shop8()['20261202']);
  // 12-04 00:05 に取ったが、表は 12-02 から変わっていない（公式の切り替えは初日の朝のどこか）
  for (const tablesAt of [recent.checked_at, undefined, 0, DEC4_JST_0005]) {
    const shop = { ...clone(recent), checked_at: DEC4_JST_0005, tables_at: tablesAt };
    if (tablesAt === undefined) delete shop.tables_at;
    const row = J.convertShop(shop, { today: '2026-12-04' });
    assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', 'tab-first-day 2026-12-04'], String(tablesAt));
  }
  // 初日より後に取った記録は、そのタブの表（前の期間の表のままなら公式がまだ切り替えていない）
  const later = { ...clone(shop8()['20261204']), checked_at: Date.UTC(2026, 11, 5, 3) / 1000 };
  const row = J.convertShop(later, { today: '2026-12-05' });
  assert.equal(row.status, 'priced', row.detail);
  assert.notEqual(tableFor(row.schedule.regular, '2026-12-08'), '?');
  // 取得した日がどのタブにも入らない記録（最後のタブの後）は period_no_table
  const after = { ...clone(shop8()['20261204']), checked_at: Date.UTC(2027, 0, 5, 3) / 1000 };
  assert.deepEqual([J.convertShop(after, { today: '2027-01-05' }).reason, J.convertShop(after, { today: '2027-01-05' }).detail],
    ['period_no_table', 'tab-out-of-range 2027-01-05']);
});

test('FIXCONV-02・G1-conv-01: liveTabIndex（取得した日を含むタブ。初日はどのタブでもない）', () => {
  const tabs = [{ from: null, to: '2026-12-03' }, { from: '2026-12-04', to: '2026-12-17' }, { from: '2026-12-18', to: '2027-01-03' }];
  assert.deepEqual(J.liveTabIndex(tabs, '2026-12-02'), { index: 0, why: null });
  assert.deepEqual(J.liveTabIndex(tabs, '2026-12-05'), { index: 1, why: null });
  assert.deepEqual(J.liveTabIndex(tabs, '2026-12-04'), { index: -1, why: 'first-day' });
  assert.deepEqual(J.liveTabIndex(tabs, '2026-12-18'), { index: -1, why: 'first-day' });
  assert.deepEqual(J.liveTabIndex(tabs, '2027-01-03'), { index: 2, why: null });
  assert.deepEqual(J.liveTabIndex(tabs, '2027-01-04'), { index: -1, why: 'out-of-range' });
});

// ---- CJ-04: 1 名様のタブの表を読めていない記録 ----

test('CJ-04: 1 名様のタブを読めていない（solo_unread）期間は、1 名様を "?" にする。通常の表で埋めない', () => {
  const shop = clone(pages1202()['262']); // 1 名様の欄が無い店。1 つ目のタブの 1 名様は通常の表（AUD-01）
  const plain = J.convertShop(clone(shop), { today: '2026-12-02' });
  assert.equal(tableFor(plain.schedule.solo, '2026-12-02'), tableFor(plain.schedule.regular, '2026-12-02'));
  shop.period_tables[0].solo_unread = true;
  const row = J.convertShop(shop, { today: '2026-12-02' });
  assert.equal(row.status, 'priced');
  assert.notEqual(tableFor(row.schedule.regular, '2026-12-02'), '?');
  for (const date of ['2026-12-02', '2026-12-08', '2026-12-22']) assert.equal(tableFor(row.schedule.solo, date), '?', date);
  // 1 名様の表があるタブでも、読めていない印があれば "?"
  const sjk = clone(pages1202()['253']);
  sjk.period_tables[0].solo_unread = true;
  sjk.period_tables[0].solo = [];
  const unread = J.convertShop(sjk, { today: '2026-12-02' });
  assert.equal(tableFor(unread.schedule.solo, '2026-12-02'), '?');
});

test('曜日の表記を読めないプランは、そのプランの全セルを "?"（店は priced）。単位料金の表記を読めない店は、今までどおり店ごと不明', () => {
  // 2026-12-25 のなんば本店: 1 名様の夕方フリータイムの行だけが「金日祝前祝通」（通常の表は「金日祝祝前」）
  for (const part of ['regular', 'solo']) {
    const shop = clone(sourceShops.get(106));
    const before = priced(clone(shop), '2026-12-02');
    const free = shop[part].flatMap((table) => table.plans).find((plan) => !/^\d+分$/.test(plan.name));
    free.days.at(-1).day = '金日祝前祝通';
    const row = priced(shop, '2026-12-02');
    let changed = 0;
    row.tables.forEach((table, ti) => table.plans.forEach((plan, pi) => {
      if (JSON.stringify(plan) === JSON.stringify(before.tables[ti]?.plans[pi])) return;
      changed += 1;
      assert.equal(plan.rows.length, 1, part);
      assert.deepEqual(plan.rows[0].days, ['rest'], part);
      assert.ok(plan.rows[0].prices.every((cell) => cell === '?'), part);
      assert.match(plan.rows[0].label, /曜日の表記を読めない/, part);
    }));
    assert.equal(changed, 1, part);
    // 店は priced なので、変換の記録に表記ごとの店を出す（main が知らせる）
    assert.deepEqual([...J.unreadDayShops([row, before]).values()], [[106]], part);
    assert.match([...J.unreadDayShops([row]).keys()][0], /金日祝前祝通/, part);
    // 残りのプランに数字が 1 つも無ければ（全部「－」）、金額ありにしない
    const blank = clone(shop);
    for (const plan of blank[part].flatMap((table) => table.plans)) {
      if (/^\d+分$/.test(plan.name)) for (const day of plan.days) for (const who of Object.keys(day.prices)) day.prices[who] = null;
      else plan.days.at(-1).day = '金日祝前祝通';
    }
    const none = J.convertShop(blank, { today: '2026-12-02' });
    assert.deepEqual([none.status, none.reason], ['unknown', 'unreadable'], part);
    const unit = clone(sourceShops.get(106));
    unit[part].flatMap((table) => table.plans).find((plan) => /^\d+分$/.test(plan.name)).days.at(-1).day = '金日祝前祝通';
    const bad = J.convertShop(unit, { today: '2026-12-02' });
    assert.equal(bad.status, 'unknown', part);
    assert.equal(bad.reason, 'unreadable', part);
  }
});

test('曜日の欄が空の行があったプラン（unread_days）は、そのプランの全セルを "?"（店は priced）。残りの行だけで表を作らず、ほかのプランは今のまま', () => {
  // 2026-12-05 のなんば本店・四条大宮駅前店: 1 名様の表の 1 行の曜日の欄が空だった。取得は行を読まずにプランに印を付ける
  const mark = (tables) => { tables[0].plans[0].unread_days = 1; };
  const cases = [
    ['期間タブの通常の表', pages1202()['68'], (shop) => mark(shop.period_tables[0].regular)],
    ['期間タブの無い店の通常の表', sourceShops.get(106), (shop) => mark(shop.regular)],
    ['期間タブの無い店の 1 名様の表', sourceShops.get(106), (shop) => mark(shop.solo)],
  ];
  for (const [name, source, change] of cases) {
    const shop = clone(source);
    const before = priced(clone(shop), '2026-12-02');
    change(shop);
    const row = priced(shop, '2026-12-02');
    // 印のあるプラン（表の最初のプラン）だけが違う。全セルが "?" の 1 行（曜日は推測しない）で、理由が label に残る
    const diffs = [];
    row.tables.forEach((table, ti) => table.plans.forEach((plan, pi) => {
      const was = before.tables[ti]?.plans[pi];
      if (JSON.stringify(plan) !== JSON.stringify(was)) diffs.push([ti, pi, plan]);
    }));
    assert.ok(diffs.length >= 1, name);
    for (const [, , plan] of diffs) {
      assert.equal(plan.rows.length, 1, name);
      assert.deepEqual(plan.rows[0].days, ['rest'], name);
      assert.ok(plan.rows[0].prices.every((cell) => cell === '?'), name);
      assert.match(plan.rows[0].label, /曜日の欄が空/, name);
    }
    assert.deepEqual(row.schedule.regular, before.schedule.regular, name);
  }
  // 期間タブのある店のいちばん上の表と、取得した日でないタブ（表を置かないタブ）の表は、表を作るのに使わないので、印があっても出力は同じ
  const baseline = priced(clone(pages1202()['68']), '2026-12-02');
  const topOnly = clone(pages1202()['68']);
  mark(topOnly.regular);
  assert.deepEqual(priced(topOnly, '2026-12-02'), baseline, 'いちばん上の表');
  for (const index of [1, 2]) {
    const later = clone(pages1202()['68']);
    assert.ok(later.period_tables[index].regular.length > 0, `タブ ${index} に表がある`);
    mark(later.period_tables[index].regular);
    assert.deepEqual(priced(later, '2026-12-02'), baseline, `取得した日でないタブ ${index}`);
  }
  // 1 名様のタブの表に印があるときも同じ（表のあるタブを持つ記録を作る）
  const tabbedSolo = clone(pages1202()['68']);
  tabbedSolo.period_tables[0].solo = clone(tabbedSolo.period_tables[0].regular);
  mark(tabbedSolo.period_tables[0].solo);
  assert.equal(J.convertShop(tabbedSolo, { today: '2026-12-02' }).status, 'priced');
});

test('v2 の null: 全区分が null の行は提供なし、一部だけ null の行は読めないセル "?"', () => {
  const short = priced(clone(sourceShops.get(106))).tables[0].plans.find((p) => p.name === 'ショートフリータイム');
  const rest = short.rows.find((row) => row.days.includes('rest'));
  assert.deepEqual(rest.prices, [null, null]);
  const partial = priced(clone(sourceShops.get(105)));
  const cells = partial.tables.flatMap((t) => t.plans).flatMap((p) => p.rows).filter((r) => r.prices.includes('?') && r.prices.some((c) => typeof c === 'number'));
  assert.ok(cells.length > 0, '一部だけ null の行が "?" になっていない');
  assert.ok(cells.every((r) => r.prices.every((c) => c === '?' || typeof c === 'number')));
});

test('区分が会員・一般だけの店は、表の区分もその 2 つ', () => {
  const row = priced(clone(sourceShops.get(106)));
  assert.deepEqual(row.tables[0].customers, ['会員', '一般']);
  assert.ok(row.tables[0].plans.every((p) => p.customers === undefined && p.rows.every((r) => r.prices.length === 2)));
});

test('営業時間: 1 つの範囲は全曜日。読めない曜日ごとの表記は文だけ（開店・閉店は分からない扱い）', () => {
  assert.deepEqual(J.parseHours('10:00〜24:00').week.sun, ['10:00', '24:00']);
  assert.deepEqual(J.parseHours('8:00〜5:00').week.fri, ['08:00', '29:00']);
  assert.deepEqual(J.parseHours('11:00〜翌5:00').week.mon, ['11:00', '29:00']);
  assert.equal(J.parseHours(''), null);
  // 曜日ごとの表記（8 店）: 月〜金は 11:00 開店、土・日・祝は前の日からつながる。文だけにすると、エンジンは開店前（木曜 8:30 など）にも
  // 確定の金額を出してしまう（C8 の A。旧形式は 11:00〜5:00 として開店前に出さない）
  const mixed = '月〜木…11:00〜5:00金祝前…11:00〜終日土…24時間営業日祝…〜5:00';
  const weekly = J.parseHours(mixed);
  assert.equal(weekly.text, mixed);
  assert.deepEqual(weekly.week, {
    mon: ['11:00', '29:00'], tue: ['11:00', '29:00'], wed: ['11:00', '29:00'], thu: ['11:00', '29:00'], fri: ['11:00', '29:00'],
    sat: ['05:00', '29:00'], sun: ['05:00', '29:00'], hol: ['05:00', '29:00'],
  });
  assert.equal(weekly.week.pre_hol, undefined, '平日の祝前日は月〜木と同じ値なので書かない');
  // 祝前日が土・日・祝と重なる日は、公式の文から開店が決まらないので "?"（2027-01-10 は成人の日の前の日曜、5/3〜5/4 は祝日が続く）
  const unknownOn = (date) => weekly.overrides.find((item) => item.from <= date && date <= item.to);
  assert.equal(unknownOn('2027-01-10').hours, '?');
  assert.equal(unknownOn('2027-05-03').hours, '?');
  assert.equal(unknownOn('2027-05-04').hours, '?');
  assert.equal(unknownOn('2027-01-11'), undefined, '祝日だけの日（翌日が平日）は hol の値');
  assert.equal(unknownOn('2026-12-22'), undefined);
  assert.ok(weekly.overrides.every((item) => item.hours === '?' && item.label === J.OVERLAP_LABEL));
  // 128 番の形（10:00 開店・6:00 閉店）: 土・日・祝は 6:00 から 24 時間
  const six = J.parseHours('月〜木…10:00〜6:00金祝前…10:00〜終日土…24時間営業日祝…〜6:00');
  assert.deepEqual([six.week.thu, six.week.fri, six.week.sat, six.week.hol], [['10:00', '30:00'], ['10:00', '30:00'], ['06:00', '30:00'], ['06:00', '30:00']]);
  // 形が少しでも違えば読まない（金・祝前日の開店が違う、日・祝の閉店が違う、閉店が 5:00 より前）
  for (const text of ['月〜木…11:00〜5:00金祝前…12:00〜終日土…24時間営業日祝…〜5:00', '月〜木…11:00〜5:00金祝前…11:00〜終日土…24時間営業日祝…〜6:00',
    '月〜木…11:00〜3:00金祝前…11:00〜終日土…24時間営業日祝…〜3:00', '月〜木…11:00〜5:00金祝前…11:00〜終日土…24時間営業']) {
    assert.deepEqual(J.parseHours(text), { text }, text);
  }
  const row115 = priced(clone(sourceShops.get(115)));
  assert.deepEqual(row115.hours.week.thu, ['11:00', '29:00']);
  assert.deepEqual(L.validateRow(row115, { name: 'jankara', idType: 'int' }), []);
  for (const text of ['11:00〜5:00（土日祝10:00〜23:00）', '11:00〜5:00（土日祝は10:00〜）', '11:00〜5:00（年末年始10:00〜）', '11:00〜5:00（土日祝5:00〜）']) {
    assert.deepEqual(J.parseHours(text), { text }, text);
  }
});

test('営業時間（画面で見つけた件）: 「24時間営業」「24時間」は全曜日 05:00〜29:00（営業日の境から次の境まで、日をまたいでつながる）', () => {
  const all = Object.fromEntries(L.WEEK.map((day) => [day, ['05:00', '29:00']]));
  assert.deepEqual(J.parseHours('24時間営業'), { text: '24時間営業', week: all });
  assert.deepEqual(J.parseHours(' 24時間 '), { text: '24時間', week: all });
  // 実データの 24 時間営業の店（8 番）: 行が検査に通り、営業時間を持つ
  const row = priced(clone(sourceShops.get(8)));
  assert.deepEqual(row.hours.week, all);
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
});

test('営業時間（画面で見つけた件）: 「11:00〜5:00（土日祝10:00〜）」は平日 11:00〜29:00、土日・祝日 10:00〜29:00（閉店は書かれた 1 つ）', () => {
  const hours = J.parseHours('11:00〜5:00（土日祝10:00〜）');
  assert.equal(hours.text, '11:00〜5:00（土日祝10:00〜）');
  for (const day of ['mon', 'tue', 'wed', 'thu', 'fri']) assert.deepEqual(hours.week[day], ['11:00', '29:00'], day);
  for (const day of ['sat', 'sun', 'hol']) assert.deepEqual(hours.week[day], ['10:00', '29:00'], day);
  assert.equal(hours.week.pre_hol, undefined);
  assert.deepEqual(J.parseHours('11:00〜5:00（土日祝8:00〜）').week.sun, ['08:00', '29:00']);
  // 実データの 160 番（窓の読めないプランがあって、そのプランだけ "?" の店）
  const row = convert(clone(sourceShops.get(160)));
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.hours.week.sat, ['10:00', '29:00']);
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
});

// ---- 表の注記 ----

const noteTable = (note, plans = [['夕方フリータイム', '15時～22時', '19時', 1000, 1300, '土日祝']]) => v2Table('昼', plans, { note });
const planOf = (table) => table.plans.find((p) => p.name === '夕方フリータイム');

test('注記「金・土・祝前日の…は 21 時終了」: その日の行を "?" にし、祝日の行も "?" にする（祝日の金曜などと重ならないように）', () => {
  const table = J.buildTable([noteTable('※金・土・祝前日の夕方フリータイムは21時終了となります。')]);
  const rows = planOf(table).rows;
  assert.deepEqual(rows.map((r) => r.days), [['rest'], ['sun'], ['fri', 'sat', 'hol', 'pre_hol']]);
  assert.deepEqual(rows[1].prices, [1300, 1310, 1320, 1330, 1340]);
  assert.deepEqual(rows[2].prices, ['?', '?', '?', '?', '?']);
  assert.match(rows[1].label, /注記の日を除く/);
});

test('注記の終わりが窓の終わりと同じなら何も変えない。窓の終わりが違う方向（延長）も、その日は不明', () => {
  const same = J.buildTable([noteTable('※金・土・祝前日の夕方フリータイムは22時終了となります。')]);
  assert.deepEqual(planOf(same).rows.map((r) => r.days), [['rest'], ['sat', 'sun', 'hol']]);
  const longer = J.buildTable([noteTable('※金・土・祝前日の夕方フリータイムは23時終了となります。')]);
  assert.deepEqual(planOf(longer).rows.at(-1).prices, ['?', '?', '?', '?', '?']);
});

test('注記「土曜日の…は実施しておりません」: その日は提供なし（null）、祝日は不明', () => {
  const table = J.buildTable([noteTable('※土曜日の夕方フリータイムは実施しておりません。')]);
  const rows = planOf(table).rows;
  assert.deepEqual(rows.map((r) => r.days), [['rest'], ['sun', 'hol'].filter((d) => d !== 'hol'), ['sat'], ['hol']]);
  assert.deepEqual(rows[2].prices, [null, null, null, null, null]);
  assert.deepEqual(rows[3].prices, ['?', '?', '?', '?', '?']);
  // 検査（同じ優先の段で値の違う行が重ならない）
  const row = { id: 1, status: 'priced', tables: [table], schedule: { regular: { base: 0, periods: [] } },
    name: 'x', url: 'https://x.test/', prefecture: '', address: '', lat: 1, lng: 1 };
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
});

test('読めない表の注記・表に無いプランへの注記は店を notice_unclear にする。金額に関わらない注記は読めないので同じ', () => {
  for (const note of ['※クーポン利用で割引があります。', '※金・土・祝前日のエンドレスフリータイムは実施しておりません。', '※毎週月曜の夕方フリータイムは実施しておりません。']) {
    const row = convert(baseShop({ regular: [noteTable(note)] }));
    assert.equal(row.reason, 'notice_unclear', note);
  }
});

test('単位料金・窓の読めないプラン・知らない区分は unreadable', () => {
  const cases = [
    v2Table('昼', [['30分', '', '', 280, 310]]),
    v2Table('昼', [['45分', '開店～19時', '', 280, 310]]),
    v2Table('昼', [['昼フリータイム', 'いつでも', '', 1200, 1500]]),
    v2Table('昼', [['昼フリータイム', '11時～19時', '', 1200, 1500, 'いつでも']]),
    { ...v2Table('昼', [['昼フリータイム', '11時～19時', '', 1200, 1500]]), customers: ['小学生'] },
  ];
  for (const table of cases) {
    const row = convert(baseShop({ regular: [table] }));
    assert.equal(row.status, 'unknown');
    assert.equal(row.reason, 'unreadable');
  }
});

test('最終受付が読めないプランは "?"（そのプランはどの入店時刻でも不明）。読めれば曜日ごとの配列', () => {
  const table = J.buildTable([v2Table('夜', [['夜フリータイム', '18時～5時', 'いつか', 1850, 2720], ['深夜フリータイム', '23時～5時', '3時※金土祝前 2:30', 1350, 2500, '金土祝前']])]);
  assert.equal(table.plans[0].last_entry, '?');
  assert.deepEqual(table.plans[1].last_entry, [{ days: ['rest'], at: '27:00' }, { days: ['fri', 'sat', 'pre_hol'], at: '26:30' }]);
});

// ---- 読めないプランだけ不明にする（曜日の欄が空の行・窓が曜日で変わるプラン） ----

const Q5 = ['?', '?', '?', '?', '?'];
// 表の中のプランを名前で探す
const findPlans = (row, part, name, date = '2026-12-02') => {
  const index = tableFor(row.schedule[part], date);
  assert.equal(typeof index, 'number', `${part} ${date}`);
  return row.tables[index].plans.filter((p) => p.name === name);
};
const v2plan = (name, hours, lastEntry, days) => ({ name, hours, last_entry: lastEntry, days: days.map(([day, n]) => ({ day, prices: price(n) })) });
const dayTable = (plans, extra = {}) => ({ band: '昼', customers: ['学生会員', '学生', '会員', 'シニア', '一般'], note: '', plans, ...extra });

test('96・187 の型: 1 名様の表の夕方フリータイムの曜日の欄が空の行 → そのプラン・その表だけ全セル "?"。通常の表の同じプランとほかのプランは金額のまま', () => {
  const regular = dayTable([
    v2plan('30分', '開店～19時', '', [['平日', 280], ['金土日祝祝前', 310]]),
    v2plan('夕方フリータイム', '16時～21時', '19時', [['平日', 1710], ['金日祝祝前', 3080]]),
  ], { note: '※土曜日の夕方フリータイムは実施しておりません。' });
  const soloPlan = v2plan('夕方フリータイム', '16時～21時', '19時', [['平日', 1960]]);
  soloPlan.unread_days = 1; // 2 行目の曜日の欄が空
  const solo = dayTable([v2plan('30分', '開店～19時', '', [['平日', 400], ['金土日祝祝前', 500]]), soloPlan], { note: regular.note });
  const row = priced(baseShop({ regular: [regular], solo: [solo] }), '2026-12-02');
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  const [soloEvening] = findPlans(row, 'solo', '夕方フリータイム');
  assert.deepEqual(soloEvening.rows.map((r) => [r.days, r.prices]), [[['rest'], Q5]]); // 曜日を推測しない。注記の土曜の行も足さない
  assert.match(soloEvening.rows[0].label, /曜日の欄が空/);
  assert.deepEqual(soloEvening.window, { from: '16:00', to: '21:00' });
  assert.equal(soloEvening.last_entry, '19:00');
  // 1 名様の表のほかのプランは金額のまま
  const [soloUnit] = findPlans(row, 'solo', '30分');
  assert.deepEqual(soloUnit.rows.map((r) => r.prices[4]), [440, 540]);
  // 通常の表の夕方フリータイムは今までどおり（平日 1710、金日祝祝前 3080、土曜は提供なし）
  const [regEvening] = findPlans(row, 'regular', '夕方フリータイム');
  assert.deepEqual(regEvening.rows.map((r) => [r.days.join(), r.prices[4]]), [['rest', 1750], ['fri,sun,pre_hol', 3120], ['sat', null], ['hol', '?']]);
  // 印をつけない同じデータは、1 名様の夕方フリータイムも金額（印の効果だけを見る）
  soloPlan.unread_days = undefined;
  soloPlan.days.push({ day: '金日祝祝前', prices: price(3300) });
  const same = priced(baseShop({ regular: [regular], solo: [solo] }), '2026-12-02');
  assert.ok(findPlans(same, 'solo', '夕方フリータイム')[0].rows.some((r) => typeof r.prices[4] === 'number'));
});

test('105 の型: hours が「15時～22時【金土日祝祝前】15時～21時」→ 窓は 2 つの和（15〜22 時）、全セル "?"。1 名様の表の同じ名前のプランも全セル "?"。ほかのプランは金額のまま', () => {
  const variant = '15時～22時【金土日祝祝前】15時～21時';
  const regular = dayTable([
    v2plan('30分', '開店～19時', '', [['平日', 210], ['金土日祝祝前', 490]]),
    v2plan('夕方フリータイム', variant, '19時', [['平日', 1300], ['金土日祝祝前', 2480]]),
  ]);
  const solo = dayTable([
    v2plan('30分', '開店～19時', '', [['平日', 280], ['金土日祝祝前', 590]]),
    v2plan('夕方フリータイム', '15時～22時', '19時', [['平日', 1700], ['金土日祝祝前', 2880]]),
  ]);
  const row = priced(baseShop({ regular: [regular], solo: [solo] }), '2026-12-02');
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  for (const part of ['regular', 'solo']) {
    const plans = findPlans(row, part, '夕方フリータイム');
    assert.equal(plans.length, 1, part);
    assert.deepEqual(plans[0].rows.map((r) => [r.days, r.prices]), [[['rest'], Q5]], part);
    assert.deepEqual(plans[0].window, { from: '15:00', to: '22:00' }, part);
    assert.equal(plans[0].last_entry, '19:00', part);
    assert.match(plans[0].rows[0].label, /窓が曜日で変わる/, part);
    assert.ok(findPlans(row, part, '30分')[0].rows.every((r) => r.prices.every((c) => typeof c === 'number')), part);
  }
  // 窓の和: 週末の窓のほうが広い・始まりが違う並びも、いちばん外側
  for (const [hours, from, to] of [['15時～21時【金土日祝祝前】15時～22時', '15:00', '22:00'], ['11時～22時【土日】10時～21時', '10:00', '22:00'], ['10時～5時【金土】12時～6時', '10:00', '30:00']]) {
    const shop = baseShop({ regular: [dayTable([v2plan('夕方フリータイム', hours, '', [['平日', 1300], ['土日祝', 2480]])])], solo: [] });
    const plan = findPlans(priced(shop, '2026-12-02'), 'regular', '夕方フリータイム')[0];
    assert.deepEqual(plan.window, { from, to }, hours);
    assert.deepEqual(plan.rows[0].prices, Q5, hours);
  }
});

test('160 の型: プラン名が窓「11時～22時」、hours が「※金土日祝祝前は10時～22時」→ パック（欄の名前）の窓は和（10〜22 時）、全セル "?"。1 名様の表の同じ欄のパックも全セル "?"', () => {
  const regular = dayTable([v2plan('11時～22時', '※金土日祝祝前は10時～22時', '19時', [['平日', 880], ['金土日祝祝前', 1980]])], { band: '昼3時間パック' });
  const solo = dayTable([v2plan('10時～22時', '', '19時', [['平日', 1080], ['金土日祝祝前', 2460]])], { band: '昼3時間パック' });
  const other = dayTable([v2plan('昼フリータイム', '11時～19時', '16時', [['平日', 1080], ['金土日祝祝前', 1880]])]);
  const row = priced(baseShop({ regular: [other, regular], solo: [solo] }), '2026-12-02');
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  for (const part of ['regular', 'solo']) {
    const plans = findPlans(row, part, '昼3時間パック');
    assert.equal(plans.length, 1, part);
    assert.equal(plans[0].kind, 'pack');
    assert.equal(plans[0].minutes, 180);
    assert.deepEqual(plans[0].window, { from: '10:00', to: '22:00' }, part);
    assert.deepEqual(plans[0].rows.map((r) => [r.days, r.prices]), [[['rest'], Q5]], part);
    assert.ok(findPlans(row, part, '昼フリータイム')[0].rows.every((r) => r.prices.every((c) => typeof c === 'number')), part);
  }
});

test('窓が曜日で変わる型でも、曜日か窓のどちらかを読めない文・窓が 1 つだけの文・単位料金の窓は、今までどおり店ごと unreadable', () => {
  // 2 つの窓が離れている・和が 24 時間を超える・開店／閉店の端を持つ文も、窓を和にせず店ごと unreadable（conversion_error にしない）
  const hoursList = ['15時～22時【金土日祝祝前】', 'いつでも【金土日祝祝前】15時～21時', '15時～22時【あいう】15時～21時', '15時～22時 ※土日祝は',
    '15時～17時【金土日祝祝前】19時～21時', '11時～22時【土】5時～8時', '5時～20時【金土日祝祝前】18時～6時', '開店～19時【金土日祝祝前】開店～18時'];
  for (const hours of hoursList) {
    const row = convert(baseShop({ regular: [dayTable([v2plan('夕方フリータイム', hours, '', [['平日', 1300], ['土日祝', 2480]])])] }));
    assert.equal(row.status, 'unknown', hours);
    assert.equal(row.reason, 'unreadable', hours);
    assert.match(row.detail, /プランの窓を読めない/, hours);
  }
  // 名前が窓の型（160 の型）の離れた窓
  const farNamed = convert(baseShop({ regular: [dayTable([v2plan('11時～13時', '※金土日祝祝前は20時～22時', '', [['平日', 880], ['金土日祝祝前', 1980]])], { band: '昼3時間パック' })] }));
  assert.equal(farNamed.reason, 'unreadable');
  assert.match(farNamed.detail, /プランの窓を読めない/);
  // 接している窓（18 時で終わる窓と 18 時から始まる窓）と重なる窓は和にする
  for (const [hours, from, to] of [['11時～18時【金】18時～22時', '11:00', '22:00'], ['11時～19時【金】17時～22時', '11:00', '22:00'], ['11時～22時【金土】13時～20時', '11:00', '22:00']]) {
    const shop = baseShop({ regular: [dayTable([v2plan('夕方フリータイム', hours, '', [['平日', 1300], ['土日祝', 2480]])])], solo: [] });
    assert.deepEqual(findPlans(priced(shop, '2026-12-02'), 'regular', '夕方フリータイム')[0].window, { from, to }, hours);
  }
  // 同じ名前のプランの窓が、文の窓の和と離れている（1 名様の表の窓が文と重ならない）ときも、店ごと unreadable
  const apart = convert(baseShop({
    regular: [dayTable([v2plan('夕方フリータイム', '15時～22時【金土日祝祝前】15時～21時', '', [['平日', 1300], ['土日祝', 2480]])])],
    solo: [dayTable([v2plan('夕方フリータイム', '5時～8時', '', [['平日', 1700], ['土日祝', 2880]])])],
  }));
  assert.equal(apart.reason, 'unreadable');
  // 窓の文が 1 名様の表だけにあるとき（通常の表は読める）: 両方の表のそのプランが全セル "?"。label は文のある表を事実どおりに言う
  const soloOnly = priced(baseShop({
    regular: [dayTable([v2plan('夕方フリータイム', '15時～22時', '', [['平日', 1000], ['土日祝', 2000]])])],
    solo: [dayTable([v2plan('夕方フリータイム', '15時～22時【金土日祝祝前】15時～21時', '', [['平日', 1300], ['土日祝', 2480]])])],
  }), '2026-12-02');
  const [regOfSolo] = findPlans(soloOnly, 'regular', '夕方フリータイム');
  const [soloOfSolo] = findPlans(soloOnly, 'solo', '夕方フリータイム');
  assert.deepEqual(regOfSolo.rows.map((r) => [r.days, r.prices]), [[['rest'], Q5]]);
  assert.deepEqual(soloOfSolo.rows.map((r) => [r.days, r.prices]), [[['rest'], Q5]]);
  assert.match(regOfSolo.rows[0].label, /^不明: ほかの表（1 名様の表）で窓が曜日で変わる（夕方フリータイム 15時～22時【金土日祝祝前】15時～21時）$/);
  assert.match(soloOfSolo.rows[0].label, /^不明: 窓が曜日で変わる（/);
  // 逆（通常の表だけに文がある）
  const regOnly = priced(baseShop({
    regular: [dayTable([v2plan('夕方フリータイム', '15時～22時【金土日祝祝前】15時～21時', '', [['平日', 1300], ['土日祝', 2480]])])],
    solo: [dayTable([v2plan('夕方フリータイム', '15時～22時', '', [['平日', 1000], ['土日祝', 2000]])])],
  }), '2026-12-02');
  assert.match(findPlans(regOnly, 'solo', '夕方フリータイム')[0].rows[0].label, /^不明: ほかの表（通常の表）で窓が曜日で変わる（/);
  assert.match(findPlans(regOnly, 'regular', '夕方フリータイム')[0].rows[0].label, /^不明: 窓が曜日で変わる（/);
  // 名前の違うプランは巻き込まない
  const mixed = priced(baseShop({
    regular: [dayTable([v2plan('夕方フリータイム', '15時～22時【金土日祝祝前】15時～21時', '', [['平日', 1300], ['土日祝', 2480]]), v2plan('昼フリータイム', '11時～19時', '', [['平日', 1000], ['土日祝', 2000]])])],
    solo: [dayTable([v2plan('夜フリータイム', '19時～5時', '', [['平日', 1500], ['土日祝', 2500]])])],
  }), '2026-12-02');
  assert.ok(findPlans(mixed, 'solo', '夜フリータイム')[0].rows.every((r) => r.prices.every((c) => typeof c === 'number')));
  assert.ok(findPlans(mixed, 'regular', '昼フリータイム')[0].rows.every((r) => r.prices.every((c) => typeof c === 'number')));
});

// ---- 全体 ----

test('16 店を変換して書き出す: 検査に通り、同じ入力は同じバイト列になる', () => {
  const source = readJson(join(FIXTURES, 'source_shops.json'));
  const result = J.convertJankara(source, { today: TODAY });
  assert.equal(result.rows.length, 16);
  assert.deepEqual(result.skipped, []);
  // 160 番（窓の読めないプラン）も priced（そのプランだけ全セル "?"）。253 番（朝フリータイムが 1 名様の欄と重なる）は 2026-12-02 から読める
  assert.deepEqual(result.counts, { priced: 16 });
  const dir = mkdtempSync(join(tmpdir(), 'v3-jankara-'));
  try {
    const first = join(dir, 'a', 'jankara.jsonl');
    const second = join(dir, 'b', 'jankara.jsonl');
    // strict: 検査に通らない行を conversion_error に置き換えずに例外にする（置き換えで試験が通らないように）
    assert.deepEqual(L.writeLines(first, 'jankara', result.rows, { strict: true }).replaced, []);
    L.writeLines(second, 'jankara', J.convertJankara(clone(source), { today: TODAY }).rows.reverse(), { strict: true });
    assert.equal(readFileSync(first, 'utf8'), readFileSync(second, 'utf8'));
    const { errors, rows, header } = L.checkLines(readFileSync(first, 'utf8'), { name: 'jankara' });
    assert.deepEqual(errors, []);
    assert.equal(header.id_type, 'int');
    assert.deepEqual(rows.map((r) => r.id), [...sourceShops.keys()].sort((a, b) => a - b));
    for (const row of rows) assert.ok(typeof row.id === 'number' && row.name && row.url);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('位置情報の無い店は行にせず skipped に数える。変換は元データを書き換えない', () => {
  const source = { shops: [clone(sourceShops.get(262)), { ...clone(sourceShops.get(25)), lat: null }] };
  const before = JSON.stringify(source);
  const result = J.convertJankara(source, { today: TODAY });
  assert.deepEqual(result.skipped, [25]);
  assert.equal(result.rows.length, 1);
  assert.equal(JSON.stringify(source), before);
  assert.throws(() => J.convertShop(sourceShops.get(262), { today: '2026-13-01' }), RangeError);
});

test('コマンド: --source --out --today で書き、lib の検査に通る（dist には書かない）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3-jankara-cli-'));
  try {
    const out = join(dir, 'build', 'v3', 'jankara.jsonl');
    const run = spawnSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'jankara.mjs'), '--source', join(FIXTURES, 'source_shops.json'), '--out', out, '--today', TODAY], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /"priced":16/);
    assert.doesNotMatch(run.stdout, /conversion_error/); // writeLines が検査に通らない行を置き換えていない
    const check = spawnSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'lib.mjs'), 'check', out], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    const bad = spawnSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'jankara.mjs'), '--bogus', 'x'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('告知の年は、変換する日ではなく店を読んだ日（checked_at）で決める（読んだ日が年末年始の後なら次の年末年始）', () => {
  // 4 番は 2026-11-29 に読んだ。変換する日が年末年始の中でも後でも、読んだ日の季節（2026-12〜2027-01-03）のまま
  for (const today of [TODAY, '2027-01-02', '2027-01-10']) {
    const row = priced(clone(tabbed['4']), today);
    assert.equal(row.notices[0].to, '2027-01-03', today);
    // 期間タブの日付は取得した日の年で読まれている（update_prices）。告知は読んだ日基準の季節だけが期間に効く
    assert.equal(tableFor(row.schedule.regular, '2026-12-04'), '?', today);
  }
  const shop = sourceShops.get(262);
  const before = priced(clone(shop), TODAY);
  assert.equal(before.notices[0].from, '2026-12-04');
  // 変換する日が季節を過ぎても、読み直すまで同じ（変換する日で本体を変えない。SPEC 5.8）
  assert.deepEqual(priced(clone(shop), '2027-01-10'), before);
  // 季節の後（2027-01-10）に読み直した記録なら、次の季節
  const reread = priced({ ...clone(shop), checked_at: Date.UTC(2027, 0, 10, 3) / 1000 }, TODAY);
  assert.equal(reread.notices[0].from, '2027-12-03');
  assert.equal(reread.schedule.regular.periods[0].from, '2027-12-03');
  // 読んだ日が無い記録だけ、元データの updated_at、それも無ければ変換する日で代える
  const { checked_at: _, ...unread } = clone(shop);
  assert.equal(J.convertShop(unread, { today: '2027-01-10' }).notices[0].from, '2027-12-03');
  assert.equal(J.convertShop(unread, { today: '2027-01-10', updatedAt: shop.checked_at }).notices[0].from, '2026-12-04');
  assert.equal(J.readDateOf(shop), '2026-11-29');
});

test('変換した日に依らない: 告知の文のある店（4・226 番と 16 店）の出力は、today を 2026-11-30 から 2027-03-31 まで進めてもバイト単位で同じ', () => {
  const source = readJson(join(FIXTURES, 'source_shops.json'));
  const text = (today) => JSON.stringify([
    J.convertJankara(clone(source), { today }).rows,
    ['4', '226'].map((id) => J.convertShop(clone(tabbed[id]), { today })),
  ]);
  const base = text(TODAY);
  assert.ok(base.includes('年末年始料金'));
  const changed = [];
  for (let today = L.addDays(TODAY, 1); today <= '2027-03-31'; today = L.addDays(today, 1)) if (text(today) !== base) changed.push(today);
  assert.deepEqual(changed, []);
});

test('読んだ日・表が変わった日の型が崩れた記録は、金額を出さない。店の記録が null でも全店を止めない', () => {
  assert.equal(J.convertShop(baseShop(), { today: TODAY }).status, 'priced');
  for (const key of ['checked_at', 'changed_at']) {
    for (const value of [null, '1795912347', -1, 1.5, {}]) {
      const row = J.convertShop({ ...baseShop(), [key]: value }, { today: TODAY });
      assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'not_collected', `fields-missing ${key}`], String(value));
    }
  }
  // 期間タブの 1 名様の欄が消えた記録を「1 名様の表なし」と読まない
  const tab = { label: '12/31まで', from: null, to: '2026-12-31', regular: baseShop().regular, solo: [] };
  assert.notEqual(J.convertShop({ ...baseShop(), period_tables: [tab] }, { today: TODAY }).reason, 'not_collected');
  for (const change of [{ solo: undefined }, { solo: {} }, { solo: null }, { regular: undefined }]) {
    assert.equal(J.convertShop({ ...baseShop(), period_tables: [{ ...tab, ...change }] }, { today: TODAY }).detail, 'fields-missing period_tables', JSON.stringify(change));
  }
  for (const broken of [null, 'x', 0, []]) assert.equal(J.convertJankara({ shops: [broken, baseShop()] }, { today: TODAY }).rows.length, 1);
});

test('出力は元データの店の情報（名前・住所・位置）を丸めて持つ。lat・lng は 5 桁、changed_at は 0 なら書かない', () => {
  const row = convert({ ...baseShop(), lat: 35.04390165, lng: 135.7740151 });
  assert.equal(row.lat, 35.0439);
  assert.equal(row.lng, 135.77402);
  assert.equal(row.changed_at, undefined);
  assert.equal(writeCheck(row), true);
});

function writeCheck(row) {
  return L.validateRow(row, { name: 'jankara', idType: 'int' }).length === 0;
}

// ---- 飲み物（jankara/docs/report/07-drink-display.md §5）----

test('飲み物: 「全プランでソフトドリンクが無料飲み放題」の文がある店は drink_bar true・注文の義務なし。無い・記録の無い店は "?" と unknown', () => {
  // 公式ページの 4 番・226 番（どちらも文がある。fixture は update_prices.parse_shop の出力）
  for (const id of ['4', '226']) {
    assert.equal(tabbed[id].soft_drink_included, true, id);
    const row = priced(tabbed[id]);
    assert.equal(row.drink_bar, true, id);
    assert.equal(row.order_requirements, undefined, id);
    for (const table of row.tables) for (const plan of table.plans) assert.equal(plan.drink_bar, undefined, `${id} ${plan.name}`);
  }
  // 文が無い店（false）と、まだ記録の無い店（欄が無い）
  for (const value of [false, undefined]) {
    const shop = baseShop();
    if (value === undefined) delete shop.soft_drink_included;
    else shop.soft_drink_included = value;
    const row = priced(shop);
    assert.equal(row.drink_bar, '?', String(value));
    assert.deepEqual(row.order_requirements, [{ code: 'unknown', text: '注文の条件は公式の表で確認' }], String(value));
    assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  }
  // true 以外の値（文字列など）を込みと読まない
  assert.equal(J.drinkOf({ soft_drink_included: 'true' }).drink_bar, '?');
  // 金額の読めない店（unknown の行）には書かない
  const closed = convert({ ...baseShop(), soft_drink_included: true, closed: true });
  assert.equal(closed.status, 'unknown');
  assert.equal(closed.drink_bar, undefined);
});

// ---- 独立レビューの指摘（G3）----

const seasonDays = (row) => row.schedule.regular.periods.filter((p) => p.table === '?').map((p) => [p.from, p.to]);

test('CONVA-05: 終わりの月を省いた月またぎ「12月28日～4日」は翌月の 4 日まで。同じ月の「12月29日～31日」はその月', () => {
  const crossing = J.resolveNotice(J.parseNoticeSentence('12月28日～4日は年末年始料金を適用いたします。'), TODAY);
  assert.equal(crossing.from, '2026-12-28');
  assert.equal(crossing.to, '2027-01-04');
  assert.equal(crossing.dates.length, 8);
  // 12/4 以降に変換しても、今季の 12/28〜1/4（1 年近くにはしない）
  const later = J.resolveNotice(J.parseNoticeSentence('12月29日～3日は年末年始料金を適用いたします。'), '2026-12-10');
  assert.deepEqual([later.from, later.to], ['2026-12-29', '2027-01-03']);
  const sameMonth = J.resolveNotice(J.parseNoticeSentence('12月29日～31日は年末年始料金を適用いたします。'), TODAY);
  assert.deepEqual([sameMonth.from, sameMonth.to, sameMonth.dates.length], ['2026-12-29', '2026-12-31', 3]);
  // 店の行でも、12/28 と 1/4 が不明の期間に入る
  const row = priced(baseShop({ alerts: ['年末年始'], alert_texts: ['12月28日～4日は年末年始料金を適用いたします。'] }));
  assert.deepEqual(seasonDays(row), [['2026-12-28', '2027-01-04']]);
});

test('CONVA-01: タグで切れた告知の断片（「12月の金土日、」で終わる・「、」で始まる）が残っていれば、後ろだけを読まず period_undatable', () => {
  for (const texts of [
    ['12月の金土日、', '12月21日～1月3日は年末年始料金を適用いたします。'],
    ['12月の金土日', '、12月21日～1月3日は年末年始料金を適用いたします。'],
  ]) {
    const row = convert(baseShop({ alerts: ['年末年始'], alert_texts: texts }));
    assert.equal(row.status, 'unknown', texts.join(' / '));
    assert.equal(row.reason, 'period_undatable', texts.join(' / '));
  }
  // つながった文なら 12 月の金土日も不明の期間に入る（update_prices.py が文をつないで残す）
  const row = priced(baseShop({ alerts: ['年末年始'], alert_texts: [NOTICE, RESUME] }));
  assert.ok(seasonDays(row).some(([from, to]) => from <= '2026-12-04' && '2026-12-04' <= to));
});

test('CONVA-06: 告知の語に無い名前の特別料金（クリスマス料金）も期間として読む。読めない「料金」の文は period_undatable', () => {
  const row = priced(baseShop({ alerts: [], alert_texts: ['12月24日～12月25日はクリスマス料金を適用いたします。'] }));
  assert.deepEqual(seasonDays(row), [['2026-12-24', '2026-12-25']]);
  assert.match(row.schedule.regular.periods[0].label, /クリスマス料金/);
  assert.equal(row.notices.length, 1);
  for (const text of ['12月24日はクリスマス料金となります。', 'クリスマスは特別な料金です。']) {
    const unknown = convert(baseShop({ alerts: [], alert_texts: [text] }));
    assert.equal(unknown.reason, 'period_undatable', text);
  }
  // 日付つきの「通常料金」の文と、料金に触れない文は期間を作らない
  const plain = priced(baseShop({ alerts: [], alert_texts: [RESUME, 'ご予約はお早めにお願いいたします。'] }));
  assert.deepEqual(plain.schedule.regular.periods, []);
  assert.equal(plain.notices, undefined);
});

test('CONV2-01: 料金・告知の語の無い日付つきの文も捨てない。読めればその日を "?"、読めなければ period_undatable', () => {
  // 「12月24日・25日はフリータイムのご利用を休止」: プランの有無が変わる日。通常の表のまま確定にしない
  const rest = priced(baseShop({ alerts: [], alert_texts: ['12月24日・25日はフリータイムのご利用を休止いたします。'] }));
  assert.deepEqual(seasonDays(rest), [['2026-12-24', '2026-12-25']]);
  assert.equal(rest.schedule.regular.periods[0].reason, 'period_unknown');
  assert.equal(rest.notices.length, 1);
  assert.deepEqual([rest.notices[0].from, rest.notices[0].to], ['2026-12-24', '2026-12-25']);
  // 営業時間の短縮（「12月31日は22:00閉店」）も、その日を "?"
  const short = priced(baseShop({ alerts: [], alert_texts: ['12月31日（木）は22:00閉店となります。'] }));
  assert.deepEqual(seasonDays(short), [['2026-12-31', '2026-12-31']]);
  // 範囲・月の省略・M/D の書き方
  const range = priced(baseShop({ alerts: [], alert_texts: ['12月30日～1月2日は全室禁煙となります。', '12/24は深夜フリータイムを休止します。'] }));
  assert.deepEqual(seasonDays(range), [['2026-12-24', '2026-12-24'], ['2026-12-30', '2027-01-02']]);
  // 料金の告知と並んでも、両方の日が "?"
  const both = priced(baseShop({ alerts: ['年末年始'], alert_texts: ['12月29日～1月3日は年末年始料金を適用いたします。', '12月24日は22:00閉店となります。'] }));
  assert.deepEqual(seasonDays(both), [['2026-12-24', '2026-12-24'], ['2026-12-29', '2027-01-03']]);
  // 日付はあるが、型に当たらない文は推測せず店ごと不明
  for (const text of ['12月下旬から1月上旬は混雑が予想されます。', '2026年12月24日より営業時間を変更いたします。', '12月24日頃は混雑が予想されます。']) {
    const row = convert(baseShop({ alerts: [], alert_texts: [text] }));
    assert.equal(row.status, 'unknown', text);
    assert.equal(row.reason, 'period_undatable', text);
  }
  // 日付の無い文と、通常に戻る日だけを言う文（「1月4日以降は通常営業」）は今までどおり期間を作らない
  const plain = priced(baseShop({ alerts: [], alert_texts: ['ご予約はお早めにお願いいたします。', 'フリータイムは混雑時に制限する場合がございます。', '※1月4日以降は通常営業となります。'] }));
  assert.deepEqual(plain.schedule.regular.periods, []);
});

test('M1SILENT-02: 告知の欄を読めていない店（alert_texts が null・欄が無い）は、告知の語が無くても period_undatable', () => {
  for (const value of [null, undefined]) {
    const shop = baseShop({ alerts: [] });
    if (value === undefined) delete shop.alert_texts;
    else shop.alert_texts = value;
    const row = convert(shop);
    assert.equal(row.status, 'unknown', String(value));
    assert.equal(row.reason, 'period_undatable', String(value));
    assert.match(row.detail, /告知の文が残っていない/);
  }
  // 空の配列は「欄を読んで告知が無かった」
  assert.equal(convert(baseShop({ alerts: [], alert_texts: [] })).status, 'priced');
});

test('CONVA-07: 金額の行が 1 つも無いプランの店は unreadable。想定外の例外も、その店だけ conversion_error にして変換を続ける', () => {
  const empty = baseShop();
  empty.regular[1].plans[0].days = [];
  const row = convert(empty);
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'unreadable');
  assert.match(row.detail, /金額の行が無い/);
  const broken = baseShop({ id: 7002 });
  broken.regular[0].plans = null;
  const result = J.convertJankara({ shops: [baseShop(), broken, empty] }, { today: TODAY });
  assert.deepEqual(result.rows.map((r) => [r.id, r.status, r.reason]), [[7001, 'priced', undefined], [7002, 'unknown', 'conversion_error'], [7001, 'unknown', 'unreadable']]);
  assert.match(result.rows[1].detail, /TypeError/);
  for (const r of result.rows) assert.deepEqual(L.validateRow(r, { name: 'jankara', idType: 'int' }), []);
});

// ---- 3 回目のレビューの指摘 ----

const DATED_REST = '12月24日・25日はフリータイムのご利用を休止いたします。';
const DATED_CLOSE = '12月31日は22:00閉店となります。';
// 期間タブ 12/18〜1/3 の表を、注記の無い期間（12/3 まで）の表と違う内容にした 4 番
function tab4WithSpecialTable(alertTexts) {
  const shop = clone(tabbed['4']);
  const raised = clone(shop.period_tables[2].regular);
  raised[0].plans[0].days[0].prices['一般'] = 9990;
  shop.period_tables[2].regular = raised;
  shop.alert_texts = alertTexts;
  return shop;
}

test('STABLE-01: タブの表が通常と違っても、料金以外の日付つきの告知の日（休止・閉店）は "?"。料金の告知の日はタブの表', () => {
  // 本物の splitTabs（レビューの再現）: 告知のある日は、タブの表が reference と違っても "?" に切る
  const tabs = [tab(null, '2026-12-20', 'A'), tab('2026-12-21', '2027-01-03', 'B'), tab('2027-01-04', null, 'C')];
  const dated = [{ from: '2026-12-24', to: '2026-12-25', name: '告知のある日' }, { from: '2026-12-31', to: '2026-12-31', name: '告知のある日' }];
  assert.deepEqual(J.splitTabs(tabs, [0, 1, 0], dated).map((p) => [p.from, p.to, p.table]), [
    [null, '2026-12-20', 0], ['2026-12-21', '2026-12-23', 1], ['2026-12-24', '2026-12-25', '?'], ['2026-12-26', '2026-12-30', 1],
    ['2026-12-31', '2026-12-31', '?'], ['2027-01-01', '2027-01-03', 1], ['2027-01-04', null, 0],
  ]);
  // 料金の告知の run は、今までどおり（違う表ならその表）
  assert.deepEqual(J.splitTabs(tabs, [0, 1, 0], runs(['2026-12-21', '2027-01-03'])).map((p) => [p.from, p.to, p.table]), [
    [null, '2026-12-20', 0], ['2026-12-21', '2027-01-03', 1], ['2027-01-04', null, 0],
  ]);
  // 期待を変えた（FIXCONV-02 の追加の直し）: 前は元データから「12/18〜1/3 のタブの違う表を料金の告知の日に使う」を確かめていた。
  // 表を置くのは取得した日（11/29）のタブだけなので、12/18〜1/3 の期間は、表が違っても告知のある日も含めて全部 "?"
  const row = priced(tab4WithSpecialTable([NOTICE, RESUME, DATED_REST, DATED_CLOSE]));
  for (const date of ['2026-12-18', '2026-12-22', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-31', '2027-01-03']) {
    assert.equal(tableFor(row.schedule.regular, date), '?', date);
    const period = row.schedule.regular.periods.find((p) => p.from <= date && date <= p.to);
    assert.equal(period.reason, 'period_unknown', date);
  }
  assert.ok(!row.tables.some((t) => t.plans.some((p) => p.rows?.some((r) => r.prices.includes(9990)))));
  assert.equal(tableFor(row.schedule.regular, '2026-12-03'), 0);
  assert.equal(tableFor(row.schedule.regular, '2026-12-11'), '?');
  assert.equal(row.notices.length, 3);
  assert.equal(tableFor(row.schedule.solo, '2026-12-24'), '?');
});

// ---- 告知の期間のタブ（2026-12-23）: 全部の日が料金の告知の日のタブの表は、その期間の料金の表 ----

const newYear = () => readJson(join(FIXTURES, 'period_tabs_newyear_202612.json'));
const jst = (text) => Date.parse(`${text}+09:00`) / 1000;
const spans = (part) => part.periods.map((p) => [p.from, p.to, p.table === '?' ? '?' : 'T']);
// 表の金額（"?"・null を除く）と、元データの表の金額を、欄・曜日の見出し・区分・金額の組で比べられる形にする
const priceKeys = (table) => table.plans.flatMap((plan) => plan.rows.flatMap((row) => row.prices
  .flatMap((value, i) => (typeof value === 'number' ? [`${plan.group}|${row.label}|${(plan.customers ?? table.customers)[i]}|${value}`] : [])))).sort();
const sourceKeys = (tables) => tables.flatMap((table) => table.plans.flatMap((plan) => plan.days.flatMap((day) => Object.entries(day.prices)
  .flatMap(([customer, value]) => (value === null ? [] : [`${table.band}|${day.day}|${customer}|${value}`]))))).sort();

test('告知の期間のタブ: 12/18〜1/3 を期間の中で取った記録は、その期間の日にだけ公式の表を置く（通常・1 名様）', () => {
  const pages = newYear();
  for (const id of ['8', '262']) {
    const row = J.convertShop(clone(pages[id]), { today: '2026-12-23' });
    assert.equal(row.status, 'priced', `${id} ${row.detail}`);
    assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), [], id);
    for (const part of ['regular', 'solo']) {
      assert.deepEqual(spans(row.schedule[part]), [[null, '2026-12-17', '?'], ['2026-12-18', '2027-01-03', 'T']], `${id} ${part}`);
      assert.equal(row.schedule[part].base, '?');
    }
    const table = row.tables[tableFor(row.schedule.regular, '2026-12-23')];
    assert.deepEqual(priceKeys(table), sourceKeys(pages[id].period_tables[1].regular), id);
  }
  // 1 名様は 1 名様の欄の金額（通常の表と違う）
  const row = J.convertShop(clone(pages['8']), { today: '2026-12-23' });
  const solo = new Set(priceKeys(row.tables[tableFor(row.schedule.solo, '2026-12-23')]));
  for (const key of sourceKeys(pages['8'].period_tables[0].solo)) assert.ok(solo.has(key), key);
  assert.notEqual(tableFor(row.schedule.solo, '2026-12-23'), tableFor(row.schedule.regular, '2026-12-23'));
});

test('告知の期間のタブ: 始まりの無い「1/3まで」は取得した日から 1/3 まで。前の通常の日にも、「1/4以降」の写しにも置かない', () => {
  const shop = newYear()['8_until']; // 12-22 に取った
  const row = J.convertShop(clone(shop), { today: '2026-12-23' });
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
  for (const part of ['regular', 'solo']) {
    assert.deepEqual(spans(row.schedule[part]), [[null, '2026-12-21', '?'], ['2026-12-22', '2027-01-03', 'T'], ['2027-01-04', null, '?']], part);
    assert.deepEqual(row.schedule[part].periods.map((p) => p.label),
      [`1/3まで の料金${J.BEFORE_READ_NOTE}`, '1/3まで の料金', `1/4以降 の料金${J.LAZY_TAB_NOTE}`], part);
  }
  assert.deepEqual(priceKeys(row.tables[tableFor(row.schedule.regular, '2026-12-31')]), sourceKeys(shop.period_tables[0].regular));
  // 期間の最後の日に取れば、その日だけ
  const last = J.convertShop({ ...clone(shop), checked_at: jst('2027-01-03T07:00:00') }, { today: '2027-01-03' });
  assert.deepEqual(spans(last.schedule.regular), [[null, '2027-01-02', '?'], ['2027-01-03', '2027-01-03', 'T'], ['2027-01-04', null, '?']]);
  // 1/5 に取り直して表が変わっていれば、1/4 以降のタブの表が通常の日に当たる（告知の文が残っていても。1/3 までは "?"）
  const january = J.convertShop({ ...clone(shop), checked_at: jst('2027-01-05T07:00:00'), changed_at: jst('2027-01-05T07:00:00') }, { today: '2027-01-05' });
  assert.deepEqual(['2027-01-03', '2027-01-04', '2027-01-10'].map((date) => tableFor(january.schedule.regular, date)), ['?', 0, 0]);
});

test('告知の期間のタブ: 年末年始が 2 つのタブに分かれた店（274）は、取得した日のタブの期間だけ', () => {
  const row = J.convertShop(clone(newYear()['274']), { today: '2026-12-23' });
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(spans(row.schedule.regular), [[null, '2026-12-17', '?'], ['2026-12-18', '2026-12-24', 'T'], ['2026-12-25', '2027-01-03', '?']]);
});

test('告知の期間のタブ: 告知の日でない日が混ざるタブは今までどおり（告知の日は "?"、ほかの日がタブの表）', () => {
  const mixed = J.convertShop(clone(newYear()['8_mixed']), { today: '2026-12-23' });
  assert.deepEqual(['2026-12-10', '2026-12-12', '2026-12-17', '2026-12-18', '2026-12-23'].map((date) => tableFor(mixed.schedule.regular, date)), [0, '?', 0, '?', '?']);
  // 木曜の 12/17 から始まる・1/4 まで続くタブ（1/4 まで続くほうは、告知の期間より前から同じ表。期間の中で変わった表は下の試験）
  for (const [from, to, normal, changed] of [['2026-12-17', '2027-01-03', '2026-12-17', null], ['2026-12-18', '2027-01-04', '2027-01-04', '2026-12-17T10:00:00']]) {
    const shop = clone(newYear()['8']);
    if (changed) shop.changed_at = jst(changed);
    Object.assign(shop.period_tables[1], { from, to });
    shop.period_tables[0].to = L.addDays(from, -1);
    const row = J.convertShop(shop, { today: '2026-12-23' });
    assert.equal(row.status, 'priced', `${from} ${to} ${row.detail}`);
    assert.equal(tableFor(row.schedule.regular, normal), 0, `${from} ${to}`);
    for (const date of ['2026-12-18', '2026-12-23', '2027-01-03']) assert.equal(tableFor(row.schedule.regular, date), '?', `${from} ${to} ${date}`);
  }
});

test('告知の期間のタブ: 表が期間の始まり以降に変わった記録が無ければ、どの日にも置かない（前の期間の表のままの更新漏れかもしれない）', () => {
  for (const key of ['8', '8_until']) {
    for (const changed of [undefined, 0, jst('2026-12-06T09:58:32'), jst('2026-12-17T23:59:59'), jst('2026-12-25T00:00:00')]) { // 最後は、確かめた時刻より後の壊れた値
      const shop = clone(newYear()[key]);
      if (changed === undefined) delete shop.changed_at;
      else shop.changed_at = changed;
      const row = J.convertShop(shop, { today: '2026-12-23' });
      assert.deepEqual([row.status, row.reason], ['unknown', 'period_no_table'], `${key} ${changed}`);
      assert.match(row.detail, /^tab-all-notice 2026-12-2[12]$/);
    }
    // 期間の初日の変化も、変わった記録に数える
    const first = J.convertShop({ ...clone(newYear()[key]), changed_at: jst('2026-12-18T00:00:00') }, { today: '2026-12-23' });
    assert.equal(first.status, 'priced', key);
  }
  // 期間の初日に取った記録は、今までどおり置かない
  const day1 = { ...clone(newYear()['8']), checked_at: jst('2026-12-18T10:00:00'), changed_at: jst('2026-12-18T10:00:00') };
  assert.equal(J.convertShop(day1, { today: '2026-12-23' }).detail, 'tab-first-day 2026-12-18');
});

test('告知の期間のタブ: 告知が複数のとき。名前の違う料金が入れば置かない。料金以外の告知のある日は "?"。日付を読めなければ period_undatable', () => {
  const withTexts = (key, ...texts) => J.convertShop({ ...clone(newYear()[key]), alert_texts: [NOTICE, RESUME, ...texts] }, { today: '2026-12-23' });
  for (const key of ['8', '8_until']) {
    const two = withTexts(key, '12月24日、12月25日はクリスマス料金を適用いたします。');
    assert.deepEqual([two.status, two.reason], ['unknown', 'period_no_table'], key);
    assert.match(two.detail, /^tab-all-notice/);
    // 同じ名前の料金の文が 2 つなら置く
    assert.equal(withTexts(key, '12月31日は年末年始料金を適用いたします。').status, 'priced', key);
    const rest = withTexts(key, DATED_REST, DATED_CLOSE);
    assert.equal(rest.status, 'priced', key);
    assert.deepEqual(L.validateRow(rest, { name: 'jankara', idType: 'int' }), []);
    for (const part of ['regular', 'solo']) {
      for (const date of ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-04']) assert.equal(tableFor(rest.schedule[part], date), '?', `${key} ${part} ${date}`);
      for (const date of ['2026-12-23', '2026-12-26', '2026-12-30', '2027-01-03']) assert.notEqual(tableFor(rest.schedule[part], date), '?', `${key} ${part} ${date}`);
    }
    assert.equal(withTexts(key, '年末年始は特別料金です。').reason, 'period_undatable', key);
  }
  // 料金の告知で覆われない日が、料金以外の告知の日で埋まっていても「全部の日が料金の告知の日」とは読まない
  const gap = J.convertShop({ ...clone(newYear()['8']), alert_texts: ['12月18日～12月30日は年末年始料金を適用いたします。', '12月31日～1月3日は営業時間を短縮いたします。'] }, { today: '2026-12-23' });
  assert.deepEqual([gap.status, gap.reason], ['unknown', 'period_no_table']);
});

test('告知の期間のタブ: 始まりの無いタブを告知の週末に取っただけの記録（「12/20まで」を 12/19 に）は置かない。1 名様を読めなければ 1 名様だけ "?"', () => {
  const weekend = clone(newYear()['8_until']);
  weekend.alert_texts = ['12月の金土日は年末年始料金を適用いたします。', RESUME];
  weekend.checked_at = jst('2026-12-19T07:00:00');
  weekend.changed_at = weekend.checked_at;
  weekend.period_tables[0].to = '2026-12-20';
  weekend.period_tables[1].from = '2026-12-21';
  const row = J.convertShop(weekend, { today: '2026-12-23' });
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', 'tab-all-notice 2026-12-19']);
  const unread = clone(newYear()['8_until']);
  unread.period_tables[0].solo_unread = true;
  const half = J.convertShop(unread, { today: '2026-12-23' });
  assert.equal(half.status, 'priced', half.detail);
  assert.notEqual(tableFor(half.schedule.regular, '2026-12-23'), '?');
  assert.equal(tableFor(half.schedule.solo, '2026-12-23'), '?');
});

test('告知の期間のタブ: 終わりの無い「12/18以降」を告知の期間の中で取った記録（70 番）は、年末年始の表を 1/4 からの通常の日に置かない', () => {
  const shop = newYear()['70_open']; // 12-21 に取った。表は 12-19 に変わった年末年始のもの
  assert.deepEqual(shop.period_tables.map((tab) => [tab.from, tab.to]), [[null, '2026-12-17'], ['2026-12-18', null]]);
  const convert = (fields) => J.convertShop({ ...clone(shop), ...fields }, { today: '2026-12-23' });
  const row = convert({});
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', 'tab-all-notice 2026-12-21']);
  // タブが告知の期間より前から・途中から始まっていても、変わった記録が無くても同じ
  for (const from of ['2026-12-04', '2026-12-20', null]) {
    const tabs = clone(shop.period_tables);
    tabs[1].from = from;
    assert.equal(convert({ period_tables: from === null ? [tabs[1]] : tabs }).reason, 'period_no_table', String(from));
  }
  assert.equal(convert({ changed_at: 0 }).reason, 'period_no_table');
  // 表が告知の日の連続（12/18〜1/3）より前から同じなら、告知の期間の表ではない。今までどおり、告知の日だけ "?"
  const before = convert({ changed_at: jst('2026-12-17T23:59:59') });
  assert.equal(before.status, 'priced', before.detail);
  assert.deepEqual(spans(before.schedule.regular), [[null, '2026-12-17', '?'], ['2026-12-18', '2027-01-03', '?'], ['2027-01-04', null, 'T']]);
  // 「N月の<曜日>」だけの連続（ふつうの週末）に取った「12/4以降」は、今までどおり
  const tabs = clone(shop.period_tables);
  tabs[0].to = '2026-12-03';
  tabs[1].from = '2026-12-04';
  const weekend = convert({ period_tables: tabs, checked_at: jst('2026-12-12T07:00:00'), changed_at: jst('2026-12-12T07:00:00') });
  assert.equal(weekend.status, 'priced', weekend.detail);
  assert.deepEqual(['2026-12-10', '2026-12-12', '2026-12-14', '2026-12-25', '2027-01-04'].map((date) => tableFor(weekend.schedule.regular, date)), [0, '?', 0, '?', 0]);
});

test('告知の期間のタブ: 期間の直後の「1/4以降」は、表が年末年始の期間の中で変わったままなら、初日の翌日より後に取っても置かない', () => {
  const until = newYear()['8_until']; // 表は 12-22 に変わった年末年始のもの
  const convert = (checked, changed, fields = {}) => J.convertShop({ ...clone(until), checked_at: jst(checked), changed_at: jst(changed), ...fields }, { today: '2027-01-05' });
  for (const checked of ['2027-01-05T07:00:00', '2027-01-20T07:00:00']) {
    for (const changed of ['2026-12-18T00:00:00', '2026-12-22T10:00:00', '2027-01-03T23:59:59']) {
      const row = convert(checked, changed);
      assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'period_no_table', `tab-after-notice ${checked.slice(0, 10)}`], `${checked} ${changed}`);
    }
    // 1/4 以降に変わった表・年末年始より前から同じ表（年末年始に取れなかった店）は置く
    for (const changed of ['2027-01-04T00:00:00', '2026-12-17T23:59:59']) {
      const row = convert(checked, changed);
      assert.equal(row.status, 'priced', `${checked} ${changed} ${row.detail}`);
      assert.deepEqual(['2027-01-03', '2027-01-04', '2027-01-10'].map((date) => tableFor(row.schedule.regular, date)), ['?', 0, 0]);
    }
  }
  // 直後でないタブ（1/5 から）も、表が年末年始の期間の中で変わったままなら同じ。「N月の<曜日>」だけの告知の直後のタブは、今までどおり
  const later = clone(until.period_tables);
  later[0].to = '2027-01-04';
  later[1].from = '2027-01-05';
  assert.equal(convert('2027-01-06T07:00:00', '2026-12-22T10:00:00', { period_tables: later }).detail, 'tab-after-notice 2027-01-06');
  assert.equal(convert('2027-01-06T07:00:00', '2027-01-05T10:00:00', { period_tables: later }).status, 'priced');
  const weekday = clone(until.period_tables);
  weekday[0].to = '2026-12-20';
  weekday[1].from = '2026-12-21';
  const row = convert('2026-12-22T07:00:00', '2026-12-19T07:00:00', { period_tables: weekday, alert_texts: ['12月の金土日は年末年始料金を適用いたします。'] });
  assert.equal(row.status, 'priced', row.detail);
});

test('告知の期間の表: 表が期間の中で変わったままなら、期間の後まで続くタブ・期間タブの無い店でも、いつ取っても通常の日に置かない', () => {
  // 終わりの無い「12/18以降」（70 番）を、期間が終わった後に取り直した記録
  const open = newYear()['70_open'];
  const at = (shop, checked, changed) => J.convertShop({ ...clone(shop), checked_at: jst(checked), changed_at: jst(changed) }, { today: '2027-01-05' });
  // 「12/18〜1/10」のタブ（期間の中・後）
  const long = clone(newYear()['8']);
  long.period_tables[1].to = '2027-01-10';
  // 期間タブの無い店
  const plain = baseShop({ alerts: ['年末年始'], alert_texts: open.alert_texts });
  for (const [name, shop, days] of [['12/18以降', open, ['2027-01-04', '2027-01-05', '2027-01-20']], ['12/18〜1/10', long, ['2026-12-23', '2027-01-05']], ['タブ無し', plain, ['2026-12-23', '2027-01-05']]]) {
    for (const day of days) {
      const stale = at(shop, `${day}T07:00:00`, '2026-12-20T07:00:00');
      assert.deepEqual([stale.status, stale.reason, stale.detail], ['unknown', 'period_no_table', `tab-after-notice ${day}`], `${name} ${day}`);
      // 変わった記録の無い店（初めて読んだ店）も、期間の中で読んだなら同じ
      if (day < '2027-01-04') assert.equal(J.convertShop({ ...clone(shop), checked_at: jst(`${day}T07:00:00`), changed_at: 0 }, { today: '2027-01-05' }).reason, 'period_no_table', `${name} ${day}`);
      const usual = at(shop, `${day}T07:00:00`, '2026-12-17T07:00:00'); // 期間より前から同じ表
      assert.equal(usual.status, 'priced', `${name} ${day} ${usual.detail}`);
      if (day < '2027-01-05') continue;
      const switched = at(shop, `${day}T07:00:00`, '2027-01-04T07:00:00'); // 期間の後に変わった表
      assert.equal(switched.status, 'priced', `${name} ${day} ${switched.detail}`);
      assert.equal(typeof (tableFor(switched.schedule.regular, '2027-01-06') ?? switched.schedule.regular.base), 'number', `${name} ${day}`);
    }
  }
});

test('告知の期間のタブ: 始まりの無い「1/3まで」を告知の日の連続の初日（12/18）に取った記録は置かない（初日の決まり。表が前の期間のままかもしれない）', () => {
  const until = newYear()['8_until'];
  const read = (day) => J.convertShop({ ...clone(until), checked_at: jst(`${day}T07:00:00`), changed_at: jst(`${day}T07:00:00`) }, { today: '2026-12-23' });
  const first = read('2026-12-18');
  assert.deepEqual([first.status, first.reason, first.detail], ['unknown', 'period_no_table', 'tab-all-notice 2026-12-18']);
  const second = read('2026-12-19');
  assert.equal(second.status, 'priced', second.detail);
  assert.deepEqual(spans(second.schedule.regular), [[null, '2026-12-18', '?'], ['2026-12-19', '2027-01-03', 'T'], ['2027-01-04', null, '?']]);
});

test('STABLE-01: タブの表が通常と同じなら、告知のある日も料金の告知の日も "?"（今までどおり）', () => {
  const shop = clone(tabbed['4']);
  shop.alert_texts = [NOTICE, RESUME, DATED_REST];
  const row = priced(shop);
  for (const date of ['2026-12-04', '2026-12-18', '2026-12-24', '2026-12-25', '2027-01-03']) assert.equal(tableFor(row.schedule.regular, date), '?', date);
  assert.equal(tableFor(row.schedule.regular, '2026-12-03'), 0);
});

test('STABLE-04: 日付つきの告知のよくある書き方（「<日付>の…は」・「M/D・D」・「D日、D日」・範囲・曜日の括弧・前置き）を読む', () => {
  const datesOf = (text) => {
    const parsed = J.parseDatedSentence(text);
    assert.ok(parsed, text);
    return J.resolveNotice(parsed, TODAY).dates;
  };
  const span = (from, to) => {
    const out = [];
    for (let d = from; d <= to; d = L.addDays(d, 1)) out.push(d);
    return out;
  };
  assert.deepEqual(datesOf('12月31日の営業時間は22:00までとなります。'), ['2026-12-31']);
  assert.deepEqual(datesOf('12/24・25はフリータイムのご利用を休止いたします。'), ['2026-12-24', '2026-12-25']);
  assert.deepEqual(datesOf('12月24日、25日はフリータイムのご利用を休止いたします。'), ['2026-12-24', '2026-12-25']);
  assert.deepEqual(datesOf('12月20日～1月5日の期間は営業時間を短縮いたします。'), span('2026-12-20', '2027-01-05'));
  assert.deepEqual(datesOf('12/31(木)は22:00閉店となります。'), ['2026-12-31']);
  assert.deepEqual(datesOf('12/31（木）の営業は22時までです。'), ['2026-12-31']);
  assert.deepEqual(datesOf('12月24日(木)・25日(金)はフリータイムを休止いたします。'), ['2026-12-24', '2026-12-25']);
  assert.deepEqual(datesOf('誠に勝手ながら、12月31日は22:00閉店とさせていただきます。'), ['2026-12-31']);
  assert.deepEqual(datesOf('12/30～1/2は深夜フリータイムを休止いたします。'), span('2026-12-30', '2027-01-02'));
  // 年は読んだ日を基準に決める（読んだ日 2027-01-02 なら、まだ終わっていない 2027-01-05 までの季節）
  assert.equal(J.resolveNotice(J.parseDatedSentence('12月20日～1月5日の期間は営業時間を短縮いたします。'), '2027-01-02').to, '2027-01-05');
  // 店の行: 読めた日は "?"（STABLE-01 の規則）。ほかの日は表のまま
  // （期待を変えた。FIXCONV-02 の追加の直し: 前は 12/18〜1/3 のタブの違う表で確かめていた。今はそのタブの期間は全部 "?" なので、期間タブの無い店で確かめる）
  const row = priced(baseShop({ alerts: [], alert_texts: ['12/24・25はフリータイムのご利用を休止いたします。', '12月31日の営業時間は22:00までとなります。'] }));
  for (const date of ['2026-12-24', '2026-12-25', '2026-12-31']) assert.equal(tableFor(row.schedule.regular, date), '?', date);
  for (const date of ['2026-12-23', '2026-12-26', '2026-12-30']) assert.notEqual(tableFor(row.schedule.regular, date), '?', date);
});

test('STABLE-04: 日付らしい語があるのに読めない文は period_undatable のまま。通常に戻る日だけを言う文で店を不明にしない', () => {
  for (const text of [
    '12月下旬から1月上旬は混雑が予想されます。', '2026年12月24日より営業時間を変更いたします。', '12月24日頃は混雑が予想されます。',
    '12月24日より営業時間を変更いたします。', '12月31日は22:00閉店、1月1日は休業いたします。', '来年1月5日は休業いたします。',
    '12月24日・25名様以上のご予約は承っておりません。', '22時閉店の店舗も1月4日以降は通常営業となります。',
  ]) {
    assert.equal(J.parseDatedSentence(text), null, text);
    const row = convert(baseShop({ alerts: [], alert_texts: [text] }));
    assert.deepEqual([row.status, row.reason], ['unknown', 'period_undatable'], text);
  }
  // 通常に戻る日だけを言う文は、期間を作らず店も不明にしない
  for (const text of ['※1月4日以降は通常営業となります。', '1月4日(月)より通常営業いたします。', 'なお、1/4以降は通常営業です。', '※1/4からは通常どおり営業いたします。', '1月4日以降は通常料金です。']) {
    const row = priced(baseShop({ alerts: [], alert_texts: [text] }));
    assert.deepEqual(row.schedule.regular.periods, [], text);
    assert.equal(row.notices, undefined, text);
  }
  // 通常に戻る文に、ほかの日の告知が混ざっていれば読み捨てない（閉店の日を確定にしない）
  for (const text of ['12月31日は22時閉店、1月4日以降は通常料金です。', '12月31日は22時閉店、1月4日以降は通常営業となります。']) {
    const row = convert(baseShop({ alerts: [], alert_texts: [text] }));
    assert.deepEqual([row.status, row.reason], ['unknown', 'period_undatable'], text);
  }
});

test('SPEC 5.9・2.4: lib の検査に通らない行は、その店だけ conversion_error（unreadable ではない）', () => {
  // 告知が 64 件を超える店（notices の上限）: 本体の行は検査に通らない
  const texts = [];
  for (let d = 1; d <= 31; d += 1) texts.push(`12月${d}日は22:00閉店となります。`);
  for (let d = 1; d <= 31; d += 1) texts.push(`1月${d}日は22:00閉店となります。`);
  for (let d = 1; d <= 3; d += 1) texts.push(`2月${d}日は22:00閉店となります。`);
  const row = convert(baseShop({ alerts: [], alert_texts: texts }));
  assert.deepEqual([row.status, row.reason], ['unknown', 'conversion_error']);
  assert.match(row.detail, /検査に通らない/);
  assert.deepEqual(L.validateRow(row, { name: 'jankara', idType: 'int' }), []);
});

// ---- 最後の確認の指摘（data-1・data-5・data-6）----

const NOT_RESUME_EXAMPLES = [
  '12月20日より通常営業時間を短縮いたします。', '12/31より通常営業時間を変更いたします。', '12月30日から通常営業を休止いたします。',
  '12月29日以降は通常どおりの営業ができません。', '12月31日は22時閉店、1月4日以降は通常料金です。', '12月31日は通常料金と異なります。',
  '12月24日・25日は通常料金でのフリータイムを休止いたします。', '1月4日より通常営業時間に戻ります。', '1月4日以降は通常料金を変更いたします。',
];

test('data-1: 通常に戻る文と認めるのは、文の終わりが通常に戻る意味のときだけ。短縮・変更・休止・できません・閉店・時間の文は店ごと不明（金額ありのまま捨てない）', () => {
  for (const text of NOT_RESUME_EXAMPLES) {
    assert.equal(J.isResumeSentence(text), false, text);
    const row = convert(baseShop({ alerts: [], alert_texts: [text] }));
    assert.deepEqual([row.status, row.reason], ['unknown', 'period_undatable'], text);
  }
  for (const text of [
    RESUME, '※1月4日以降は通常営業となります。', '1月4日(月)より通常営業いたします。', 'なお、1/4以降は通常営業です。', '※1/4からは通常どおり営業いたします。',
    '1月4日より通常料金に戻ります。', '1月4日以降は通常料金にて営業いたします。', '1/4から通常通り営業いたします。', '1月4日（月）以降は通常料金で営業いたします。',
    '1月4日からは通常営業に戻ります。',
  ]) {
    assert.equal(J.isResumeSentence(text), true, text);
    const row = priced(baseShop({ alerts: [], alert_texts: [text] }));
    assert.deepEqual(row.schedule.regular.periods, [], text);
  }
  // 日付が読める料金以外の文は、今までどおりその日を "?"（通常に戻る文と取り違えない）
  const rest = priced(baseShop({ alerts: [], alert_texts: ['12月30日は通常営業を休止いたします。'] }));
  assert.deepEqual(seasonDays(rest), [['2026-12-30', '2026-12-30']]);
});

test('data-5: 料金の告知の曜日の括弧（全角・半角、「金・祝前日」）・M/D の日付・いろいろな波線とダッシュを読む', () => {
  const span = (from, to) => {
    const out = [];
    for (let d = from; d <= to; d = L.addDays(d, 1)) out.push(d);
    return out;
  };
  const datesOf = (text, readDate = TODAY) => {
    const parsed = J.parseNoticeSentence(text);
    assert.ok(parsed, text);
    assert.equal(parsed.name, '年末年始料金', text);
    return J.resolveNotice(parsed, readDate).dates;
  };
  assert.deepEqual(datesOf('12月18日(金)～1月3日(日)は年末年始料金を適用いたします。'), span('2026-12-18', '2027-01-03'));
  assert.deepEqual(datesOf('12月18日（金）〜1月3日（日）は年末年始料金を適用いたします。'), span('2026-12-18', '2027-01-03'));
  assert.deepEqual(datesOf('12/21～1/3は年末年始料金を適用いたします。'), span('2026-12-21', '2027-01-03'));
  assert.deepEqual(datesOf('12/21－1/3は年末年始料金を適用いたします。'), span('2026-12-21', '2027-01-03'));
  assert.deepEqual(datesOf('12/21-1/3は年末年始料金を適用いたします。'), span('2026-12-21', '2027-01-03'));
  assert.deepEqual(datesOf('12月24日（金・祝前日）は年末年始料金を適用いたします。'), ['2026-12-24']);
  const mixed = datesOf('12月の金・土・日、12/21(月)～1/3(日)は年末年始料金を適用いたします。');
  assert.deepEqual(mixed, J.resolveNotice(J.parseNoticeSentence(NOTICE), TODAY).dates);
  // 年は読んだ日を基準に決める
  assert.equal(J.resolveNotice(J.parseNoticeSentence('12/21～1/3は年末年始料金を適用いたします。'), '2027-01-02').from, '2026-12-21');
  // 読めない形は今までどおり null（店は period_undatable）
  for (const text of [
    '12/21～3は年末年始料金を適用いたします。', '12月21日（予約制）は年末年始料金を適用いたします。',
    '12月21日～1月3日は年末年始料金を適用いたします（一部店舗を除く）。', '12/21～は年末年始料金を適用いたします。',
  ]) {
    assert.equal(J.parseNoticeSentence(text), null, text);
    assert.equal(convert(baseShop({ alerts: ['年末年始'], alert_texts: [text] })).reason, 'period_undatable', text);
  }
  // 店の行（期間タブの無い店）: 読めた日が "?"
  const row = priced(baseShop({ alerts: ['年末年始'], alert_texts: ['12月18日(金)～1月3日(日)は年末年始料金を適用いたします。', RESUME] }));
  assert.deepEqual(seasonDays(row), [['2026-12-18', '2027-01-03']]);
});

test('data-6: 月を省いた日が前の日より小さい並び（「12月31日、1日」）は翌月。離れすぎて決まらない並びは読まない', () => {
  const datesOf = (text) => J.resolveNotice(J.parseDatedSentence(text), TODAY).dates;
  assert.deepEqual(datesOf('12月31日、1日はフリータイムを休止いたします。'), ['2026-12-31', '2027-01-01']);
  assert.deepEqual(datesOf('12月31日・1日・2日は22:00閉店となります。'), ['2026-12-31', '2027-01-01', '2027-01-02']);
  assert.deepEqual(datesOf('12/31・1はフリータイムを休止いたします。'), ['2026-12-31', '2027-01-01']);
  assert.deepEqual(datesOf('12月30日、1日～3日はフリータイムを休止いたします。'), ['2026-12-30', '2027-01-01', '2027-01-02', '2027-01-03']);
  // 今までどおり: 増える並びは同じ月
  assert.deepEqual(datesOf('12月24日、25日はフリータイムのご利用を休止いたします。'), ['2026-12-24', '2026-12-25']);
  // 前の日から 1 週間を超えて戻る並び（翌月か書き順の入れ替わりか決まらない）は読まない
  for (const text of ['12月24日、1日はフリータイムを休止いたします。', '12/20・5は22:00閉店となります。']) {
    assert.equal(J.parseDatedSentence(text), null, text);
    assert.equal(convert(baseShop({ alerts: [], alert_texts: [text] })).reason, 'period_undatable', text);
  }
  const row = priced(baseShop({ alerts: [], alert_texts: ['12月31日、1日はフリータイムを休止いたします。'] }));
  assert.deepEqual(seasonDays(row), [['2026-12-31', '2027-01-01']]);
});

// 守りの試験: 日付を含む告知の文は、どれも「期間として読めた」「通常に戻る文と認めた（終わりが通常に戻る意味）」「店が period_undatable」のどれか。
// 日付があるのに黙って捨てて、店が金額ありのまま（期間なし）にはならない
const RESUME_ENDING = /通常(?:料金|営業|どおり|通り)(?:です|となります|になります|に戻ります|へ戻ります|(?:にて|で)?営業(?:いたします|致します|します)|いたします|致します|します|を再開(?:いたします|致します|します)|の(?:営業|料金)(?:です|となります|になります|に戻ります))[。.]?$/;
const DATED_GUARD = [
  // 料金の告知
  NOTICE, '12月18日(金)～1月3日(日)は年末年始料金を適用いたします。', '12/21～1/3は年末年始料金を適用いたします。',
  '12月の金・土・日、12/21(月)～1/3(日)は年末年始料金を適用いたします。', '12月24日～12月25日はクリスマス料金を適用いたします。',
  '※12月31日、1月1日は特別料金を適用いたします。', '12月28日～4日は年末年始料金を適用いたします。', '8月11日～8月16日はお盆料金を実施いたします。',
  // 料金以外の告知（読める）
  '12月24日・25日はフリータイムのご利用を休止いたします。', '12月31日（木）は22:00閉店となります。', '12/24・25はフリータイムのご利用を休止いたします。',
  '12月31日の営業時間は22:00までとなります。', '12月20日～1月5日の期間は営業時間を短縮いたします。', '誠に勝手ながら、12月31日は22:00閉店とさせていただきます。',
  '12月31日、1日はフリータイムを休止いたします。', '12/30～1/2は深夜フリータイムを休止いたします。', '12月30日は通常営業を休止いたします。',
  // 通常に戻る文
  RESUME, '※1月4日以降は通常営業となります。', '1月4日(月)より通常営業いたします。', 'なお、1/4以降は通常営業です。', '※1/4からは通常どおり営業いたします。',
  '1月4日より通常料金に戻ります。', '1月4日以降は通常料金にて営業いたします。',
  // 通常に戻る文に見えて違う文（data-1）
  ...NOT_RESUME_EXAMPLES,
  // 読めない文
  '12月下旬から1月上旬は混雑が予想されます。', '2026年12月24日より営業時間を変更いたします。', '12月24日頃は混雑が予想されます。',
  '12月24日より営業時間を変更いたします。', '12月31日は22:00閉店、1月1日は休業いたします。', '来年1月5日は休業いたします。',
  '22時閉店の店舗も1月4日以降は通常営業となります。', '12月24日はクリスマス料金となります。', '12/21～3は年末年始料金を適用いたします。',
  '12月24日、1日はフリータイムを休止いたします。', '12月21日～1月3日は年末年始料金を適用いたします（一部店舗を除く）。',
];

test('守り: 日付を含む告知の文は、期間として読めるか、通常に戻る文か、店が period_undatable のどれか（黙って捨てない）', () => {
  assert.ok(DATED_GUARD.length >= 40, String(DATED_GUARD.length));
  const outcome = {};
  for (const text of DATED_GUARD) {
    assert.match(text.normalize('NFKC'), /\d{1,2}月|\d{1,2}\/\d{1,2}/, text);
    const row = convert(baseShop({ alerts: [], alert_texts: [text] }));
    let kind;
    if (row.status === 'unknown') {
      assert.equal(row.reason, 'period_undatable', text);
      kind = 'undatable';
    } else if (row.schedule.regular.periods.some((p) => p.table === '?')) {
      assert.ok(row.notices?.length, text);
      kind = 'period';
    } else {
      // 期間を作らなかった文は、通常に戻る文と認めたものだけ。終わりが通常に戻る意味で、短縮・変更・休止などを含まない
      assert.deepEqual(row.schedule.regular.periods, [], text);
      assert.equal(J.isResumeSentence(text), true, text);
      const t = text.normalize('NFKC').replace(/\s+/g, '').replace(/[(（][^)）]*[)）]/g, '');
      assert.match(t, RESUME_ENDING, text);
      assert.doesNotMatch(t, /短縮|変更|休止|休業|ません|閉店|時間|異な/, text);
      kind = 'resume';
    }
    outcome[kind] = (outcome[kind] ?? 0) + 1;
  }
  // 各類の文が実際に入っている（試験そのものが空回りしない）
  for (const kind of ['period', 'resume', 'undatable']) assert.ok(outcome[kind] >= 5, `${kind}: ${outcome[kind]}`);
});
