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
import { plainNotes } from '../scripts/v3/bigecho/columns.mjs';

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
  // be-0810 は注記に日付がある（どの日の表か決められない）
  assert.deepEqual([row('be-0810').status, row('be-0810').reason], ['unknown', 'period_no_table']);
  // 表の一部だけ読み切れない店は、当たる表が全部読めて列が 1 つに決まる日だけを使う（readDatedTablesWide）。通常の表は "?" のまま。
  // be-0489 は昼（17:59 まで）と夜（17:00 から）の表が重なる日・昼か夜が決まらない日、be-0602 は読めない昼の表の日、be-1007 は曜日と日付が混ざる列の日を使わない
  // be-0489・be-1007 のお知らせには、どの表の話か決められない料金の文があるので、そのままでは使わない。その文（be-0489 は「平日限定学生特別料金」の表も）を外した写しで日の読み方を見る
  const plain = { 'be-0489': /平日18時まで学生室料30分10円|^500円$/gm, 'be-1007': /^.*(?:下記の期間・時間帯は通常料金です|『昼時間帯』通常料金).*$/gm };
  const numbered = (id) => {
    if (plain[id]) assert.equal(row(id).reason, 'period_no_table', id);
    const read = plain[id] ? convert({ ...shops[id], notice: shops[id].notice.normalize('NFKC').replace(plain[id], ''),
      sections: shops[id].sections.filter((section) => !section.time.includes('平日限定学生特別料金')) }) : row(id);
    assert.deepEqual([read.status, read.schedule?.regular.base], ['priced', '?'], id);
    return periodsOf(read).filter(([, , table]) => table !== '?').map(([from, to]) => `${from.slice(5)}~${to.slice(5)}`);
  };
  assert.deepEqual(numbered('be-0489'), ['11-27~11-29', '11-30~12-03', '12-05~12-06', '12-07~12-09', '12-12~12-16', '12-18~12-18', '12-20~12-24', '12-25~12-30', '12-31~12-31']);
  assert.deepEqual(numbered('be-0602'), ['12-04~12-06', '12-11~12-12', '12-13~12-13', '12-18~12-18', '12-19~12-19', '12-20~12-20', '12-24~12-24', '12-25~12-30']);
  assert.deepEqual(numbered('be-1007'), ['11-30~12-03', '12-07~12-10', '12-14~12-17']);
  // be-0764 は「★30分室料料金★(11/27~12/3迄)」の表だけ。その 7 日だけ表を当て、通常の表（base）は "?"、残りの告知の期間も "?"
  const r = row('be-0764');
  assert.equal(r.status, 'priced');
  assert.equal(r.schedule.regular.base, '?');
  assert.deepEqual(periodsOf(r), [['2026-11-27', '2026-12-03', 0], ['2026-12-04', '2027-01-11', '?']]);
});

test('表が無い・読めない店は、v2 と同じ理由で unknown（unreadable）。営業時間が読めれば hours は残す', () => {
  // be-0473 は料金表が無く、読んだ日の翌日からの期間の告知だけがある（期間の前は period_no_table。カラオケ館・まねきねこと同じ）
  assert.deepEqual([row('be-0473').status, row('be-0473').reason], ['unknown', 'period_no_table']);
  for (const [id, detail] of [['be-0534', 'unreadable-table'], ['be-0600', 'solo-note'],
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
    assert.match(text, /"priced":34/);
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
    // 期間の料金を店舗に問い合わせと書いた店は、期間の中で contact_only になる
    const baseless = (r) => r.reason === 'contact_only' || r.reason === 'period_no_table' || r.reason === 'period_undatable' || r.schedule?.regular?.base === '?';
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
  return [...new Set(table.plans.filter((p) => p.kind === 'unit' && p.band === band)
    .flatMap((p) => p.rows.filter((x) => x.days.includes(day)).map((x) => x.prices[(p.customers ?? table.customers).indexOf(customer)])))];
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
  for (const id of ['be-0725', 'be-1467']) {
    assert.deepEqual([datedRow(id).status, datedRow(id).reason], ['unknown', 'period_no_table'], id);
  }
  // be-0827・be-0664 は広い読み方（readDatedTablesWide）で読める日だけ。読めない列・表が当たりうる日は "?"
  const at = (id, date) => [slotPrices(datedRow(id), date, 'OPEN'), slotPrices(datedRow(id), date, '18:00')];
  assert.deepEqual([at('be-0827', '2026-12-10'), at('be-0827', '2026-12-14'), at('be-0827', '2027-01-08')], [[[320], [800]], [[340], [900]], [[320], [800]]]);
  for (const date of ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-18', '2027-01-03', '2027-01-10']) assert.deepEqual(at('be-0827', date), ['?', '?'], date);
  assert.deepEqual([at('be-0664', '2026-12-18'), at('be-0664', '2026-12-23'), at('be-0664', '2026-12-31')], [[[450], [1100]], [[400], [1000]], [[400], [900]]]);
  assert.deepEqual(at('be-0664', '2026-11-25'), ['?', '?'], '「月~金 11/24~11/26」と曜日の列の日');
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

// 実データで店を名指しする試験の対象: 「上記（の）料金は会員料金（価格）」の文が今もある店だけ。公式が特別期間などで表を下ろす・注記を替えると
// 文も消える（文の読み方そのものは、固定の文の試験が確かめている）
function saysMemberPrice(shop) {
  return (shop?.sections ?? []).some((section) => /上記[^※]{0,12}会員様?(料金|価格)/.test(section.note ?? ''));
}

test('実データ FIXCONV-01: 「上記料金は会員価格」などの店（be-0701・be-0931・be-0994・be-1010・be-1416・be-0823）は学生の列が "?" で、学生の金額を出さない。一般の列は公式の表に一般の行がある店だけ', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, (t) => {
  const shops = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8')).shops;
  // 公式が表を下ろした店は外す（2026-12-11 の巡回で be-0823 の表が無くなり、注記も消えた。表の無い店に学生の決まりは無い）
  const ids = ['be-0701', 'be-0931', 'be-0994', 'be-1010', 'be-1416', 'be-0823'].filter((id) => saysMemberPrice(shops[id]));
  t.diagnostic(`対象の店 ${ids.length}`);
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

test('実データ G2-conv-02: be-0613・be-0701・be-0994 はシニアの金額を出さない。be-0984（シニアは会員・非会員同一）はシニアを残す', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, (t) => {
  const shops = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8')).shops;
  const numeric = (row, who) => row.status === 'priced' && row.tables.some((t) => t !== '?' && t.plans.some((p) => {
    const c = (p.customers ?? t.customers).indexOf(who);
    return c >= 0 && (p.rows ?? []).some((r) => typeof r.prices[c] === 'number');
  }));
  let checked = 0;
  for (const id of ['be-0613', 'be-0701', 'be-0994']) {
    if (!saysMemberPrice(shops[id])) continue;
    assert.ok(V.memberOnlyClasses(shops[id]).includes('シニア'), id);
    const row = V.convertShop(id, shops[id], { today: TODAY, precedence: PREC });
    assert.equal(numeric(row, 'シニア'), false, id);
    assert.equal(numeric(row, '学生'), false, id);
    if (row.status === 'priced') checked += 1;
  }
  t.diagnostic(`金額のある対象の店 ${checked}`);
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

test('実データ: 「学割・シニア料金は会員様料金です」の店（be-0845・be-1001・be-0696）はシニアの金額を出さない。会員・一般は残る', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, (t) => {
  const shops = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8')).shops;
  const numeric = (row, who) => row.status === 'priced' && row.tables.some((t) => t !== '?' && t.plans.some((p) => {
    const c = (p.customers ?? t.customers).indexOf(who);
    return c >= 0 && (p.rows ?? []).some((r) => typeof r.prices[c] === 'number');
  }));
  let checked = 0;
  // 公式が特別期間などで料金の表を下ろすと、この文も消える（be-0696 が 2026-12-22 に下ろした）。文が今もある店だけを見る
  const noted = (shop) => /シニア料金[^。]{0,20}会員様料金/.test(JSON.stringify([shop.sections, shop.price_notes]));
  const listed = ['be-0845', 'be-1001', 'be-0696'].filter((id) => shops[id] && noted(shops[id]));
  for (const id of listed) {
    assert.ok(V.memberOnlyClasses(shops[id]).includes('シニア'), id);
    const row = V.convertShop(id, shops[id], { today: TODAY, precedence: PREC });
    assert.equal(numeric(row, 'シニア'), false, id);
    if (row.status === 'priced') { checked += 1; assert.ok(numeric(row, '会員'), id); }
  }
  t.diagnostic(`文の残る店 ${listed.length}・金額のある店 ${checked}`);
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

test('実データ: content_at が同じまま checked_at だけ 200・370 日進んでも、日付つきの表は翌年の日に当たらない', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, (t) => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const bigecho = Object.fromEntries(Object.entries(source.shops).filter(([id]) => id.startsWith('be-')));
  const { shops, problems } = staleShiftProblems(bigecho, [200, 370]);
  t.diagnostic(`日付つきの表を読む店 ${shops}`);   // 年末年始の表が下りると減る。効いていることは上の見本の試験が確かめる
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

test('実データ: ほかの表が変わって content_at が進んでも、dated_since のある日付つきの表は翌年の日に当たらない', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, (t) => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const bigecho = Object.fromEntries(Object.entries(source.shops).filter(([id]) => id.startsWith('be-')));
  const { shops, problems } = staleShiftProblems(bigecho, [200, 330, 370], keepDatedSince);
  t.diagnostic(`日付つきの表を読む店 ${shops}`);   // 年末年始の表が下りると減る。効いていることは上の見本の試験が確かめる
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

test('実データ: 取得が dated_since を付ける表（update_chain_prices.py の DATED_HINT）は、変換が日付つきの表と読むものを全部含む', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, (t) => {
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
  t.diagnostic(`日付つきの表 ${dated}`);
});

// ---- 日付の無い「GW・お盆などは料金が違う」の注記（U-04。注意する幅を不明の期間にする） ----
// 文の全文は tests/fixtures/v3/bigecho/shops.json にあるものだけを使う（新しく公式の文を増やさない）

const CAUTIONS = ['haru', 'gw', 'natsu', 'obon', 'fuyu'];
const SUFFIX = '（公式に日付なし）';
const caution = (id) => ({
  haru: ['春季・春休み', '03-15', '04-10'], gw: ['ゴールデンウィーク', '04-25', '05-10'], natsu: ['夏季・夏休み', '07-15', '08-31'],
  obon: ['お盆', '08-05', '08-20'], fuyu: ['冬季・年末年始', '11-20', '01-12'],
}[id]);
const fixtureCautions = CAUTIONS.map((id) => ({ id, label: caution(id)[0], from: caution(id)[1], to: caution(id)[2], basis: 'x' }));
const withNote = (base, note, fetched = '2026-11-30', extra = {}) => {
  const shop = withNotice('', fetched, base, extra);
  shop.sections[0].note = note;
  return shop;
};
const cautionLabelled = (part) => part.periods.filter((p) => p.label.endsWith(SUFFIX) || p.label === '注意する時期の先（取り直すまで不明）');
const WITH_SENTENCE = ['be-0411', 'be-0514', 'be-0554', 'be-0798', 'be-1155'];
// 注意する文を集める（collectCautions は、告知の読み方 collectAnnouncements の結果を受け取る）
const cautionsOf = (shop) => V.collectCautions(shop, V.collectAnnouncements(shop, L.dayNumber(L.jstDate(shop.checked_at ?? noonOf(TODAY)))),
  { cautions: fixtureCautions, readDate: L.jstDate(shop.checked_at ?? noonOf(TODAY)) });

test('注意する幅: 日付なしの注記のある店（見本の金額の出る 5 店）は、春・GW・夏盆・冬の幅が不明、ふだんの日は今までの表', () => {
  for (const id of WITH_SENTENCE) {
    const r = row(id);
    assert.equal(r.status, 'priced', id);
    for (const part of ['regular', 'solo'].filter((key) => r.schedule[key])) {
      const schedule = r.schedule[part];
      for (const date of ['2027-03-20', '2027-05-03', '2027-08-13', '2027-12-25', '2028-01-05', '2026-12-25']) {
        assert.deepEqual(V.tableFor(schedule, date), { table: null, reason: 'period_unknown' }, `${id} ${part} ${date}`);
      }
      for (const date of ['2027-02-10', '2027-06-10', '2027-10-10']) {
        assert.deepEqual(V.tableFor(schedule, date), { table: schedule.base, reason: null }, `${id} ${part} ${date}`);
      }
      // 尻尾: 注意する幅の無い年（2028 年の春以降）に通常の表を出さない
      assert.deepEqual(V.tableFor(schedule, '2029-02-10'), { table: null, reason: 'period_unknown' }, `${id} ${part}`);
    }
  }
});

test('注意する幅: 文は店の notes に 1 回だけ残る（表ごとに同じ文があっても）。表・告知は今までと同じ', () => {
  const r = row('be-0514');
  const same = r.notes.filter((text) => text.includes('特別期間は料金が異なる場合がございます'));
  assert.equal(same.length, 1);
  assert.equal(same[0], '春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます');
  assert.ok(row('be-0411').notes.includes('お盆・特別期間は特別料金になります'));
  const plain = convert(withNote('be-0117', ''), TODAY);
  const noted = convert(withNote('be-0117', '春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます'), TODAY);
  assert.equal(plain.status, 'priced');
  assert.deepEqual(noted.tables, plain.tables);
  assert.equal(plain.notes, undefined);
  assert.deepEqual(noted.notes, ['春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます']);
});

test('注意する幅: 言い切り「お盆・特別期間は特別料金になります」「…50円ＵＰ…」の形も同じ（5 つ全部）', () => {
  for (const sentence of ['お盆・特別期間は特別料金になります。', 'お盆・特別期間は50円ＵＰとさせていただきます。']) {
    const plain = convert(withNote('be-0117', ''), TODAY);
    const r = convert(withNote('be-0117', `※お一人様の料金は会員様料金となります。 ${sentence} ご理解の程、よろしくお願いいたします。`), TODAY);
    assert.equal(r.status, 'priced', sentence);
    assert.deepEqual(r.tables, plain.tables);
    assert.equal(cautionLabelled(r.schedule.regular).length, 13, sentence);
    assert.deepEqual(V.tableFor(r.schedule.regular, '2027-08-13'), { table: null, reason: 'period_unknown' });
    assert.deepEqual(V.tableFor(r.schedule.regular, '2027-06-10'), { table: r.schedule.regular.base, reason: null });
    assert.ok(r.notes.includes(sentence.replace('。', '').replace('ＵＰ', 'UP')), sentence);
  }
});

test('注意する幅: 語に対応する幅だけ（「ゴールデンウィークは料金が異なる場合がございます」なら GW の幅だけ。「など」で終わらない）', () => {
  const r = convert(withNote('be-0117', 'ゴールデンウィークは料金が異なる場合がございます'), TODAY);
  assert.equal(r.status, 'priced');
  assert.deepEqual(r.schedule.regular.periods.filter((p) => p.label.endsWith(SUFFIX)).map((p) => [p.from, p.to, p.label]), [
    ['2025-04-25', '2025-05-10', `ゴールデンウィーク${SUFFIX}`],
    ['2026-04-25', '2026-05-10', `ゴールデンウィーク${SUFFIX}`],
    ['2027-04-25', '2027-05-10', `ゴールデンウィーク${SUFFIX}`],
  ]);
  assert.deepEqual(V.tableFor(r.schedule.regular, '2027-08-13'), { table: r.schedule.regular.base, reason: null });
  // 尻尾は GW の Y+2（2028 年）の初日から
  assert.deepEqual(r.schedule.regular.periods.at(-1), { from: '2028-04-25', to: null, table: '?', label: '注意する時期の先（取り直すまで不明）', reason: 'period_unknown' });
});

test('注意する幅: 料金でない文（パックの中止・クーポン・受付終了・組数）だけの店は変わらない', () => {
  const plain = convert(withNote('be-0117', ''), TODAY);
  for (const note of [
    'ゴールデンウィークや年末年始などの繁忙時期には予告なく中止する場合がございます',
    '特別料金期間中は、各種割引やクーポンがご利用頂けない場合がございます',
    '繁忙時期は受付組数の制限をさせていただく場合もございます',
    '春季・ゴールデンウィーク・お盆・年末年始等の特別期間は実施しない場合がございます',
    '特別料金期間中はフリータイム終了時間が早まる場合がございますのでご了承ください',
  ]) {
    assert.deepEqual(convert(withNote('be-0117', note), TODAY), plain, note);
  }
  // 表が特別料金の表だと言う注記は、日付が無ければ通常の表と読まない
  for (const note of ['特別料金の為クーポンの利用はできません', '※特別料金の価格となります。']) assert.equal(convert(withNote('be-0117', note), TODAY).status, 'unknown', note);
});

test('注意する幅: 日付つきの告知の期間と幅が重なる店は、公式の期間がそのまま残る（幅は公式の期間の外だけ）', () => {
  const shop = withNote('be-0117', '春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます', '2026-11-10');
  shop.notice = '2026年11月27日（金）～2027年1月3日（日）は冬季特別料金でのご案内となります';
  const r = convert(shop, TODAY);
  assert.equal(r.status, 'priced');
  const periods = r.schedule.regular.periods;
  const official = periods.find((p) => p.from === '2026-11-27');
  assert.deepEqual([official.to, official.table], ['2027-01-03', '?']);
  assert.ok(!official.label.endsWith(SUFFIX), '公式の期間の label は公式のまま');
  // 冬の幅（11/20〜1/12）は、公式の期間の前後だけ
  const winter = periods.filter((p) => p.label === `冬季・年末年始${SUFFIX}` && p.from >= '2026-11-01' && p.from <= '2027-01-31');
  assert.deepEqual(winter.map((p) => [p.from, p.to]), [['2026-11-20', '2026-11-26'], ['2027-01-04', '2027-01-12']]);
  for (let i = 1; i < periods.length; i += 1) assert.ok(periods[i - 1].to !== null && periods[i - 1].to < periods[i].from, `${i}: 重ならない・並び順`);
  assert.deepEqual(V.tableFor(r.schedule.regular, '2026-12-25'), { table: null, reason: 'period_unknown' });
});

test('注意する幅: 幅を決められない時期の語（シルバーウィーク・イベント）で料金差を言う文は、表を出せる店を店ごと不明（period_undatable）', () => {
  for (const note of ['シルバーウィークは料金が異なる場合がございます', '周辺施設イベント状況により料金が変更する場合がございます']) {
    const r = convert(withNote('be-0117', note), TODAY);
    assert.equal(r.status, 'unknown', note);
    assert.equal(r.reason, 'period_undatable', note);
    assert.equal(r.detail, note);
  }
  // 料金の差でない文は変えない
  const plain = convert(withNote('be-0117', ''), TODAY);
  assert.deepEqual(convert(withNote('be-0117', '周辺施設イベント日は23時からの実施となります'), TODAY), plain);
  // 特別な部屋だけの料金差（コラボルーム）は、時期の注意ではない（店を止めない・期間も足さない）
  assert.deepEqual(convert(withNote('be-0117', 'コラボイベント実施中の時、コラボルームは料金が異なります'), TODAY), plain);
  assert.equal(V.cautionOf('コラボイベント実施中の時、コラボルームは料金が異なります', { inNote: true }), null);
  // 部屋を限らない文は今までどおり
  assert.deepEqual(V.cautionOf('近隣イベント実施中の時は料金が異なる場合があります', { inNote: true })?.undatable, true);
  // ほかの理由で不明の店は、その理由のまま（be-0534 は 11-30 の写しで表が読めない）
  assert.equal(row('be-0534').status, 'unknown');
  assert.notEqual(row('be-0534').reason, 'period_undatable');
});

test('注意する幅: 告知（notice・price_notes）の言い切りは今までどおり店ごと不明。断り書きは注意する幅になる', () => {
  const definite = withNote('be-0117', '');
  definite.price_notes = ['ただいまの期間は年末年始料金を実施しております'];
  assert.equal(convert(definite, TODAY).reason, 'period_undatable');
  const hedge = withNote('be-0117', '');
  hedge.price_notes = ['お盆・年末年始などの特別期間は料金が異なる場合がございます'];
  const r = convert(hedge, TODAY);
  assert.equal(r.status, 'priced');
  assert.ok(V.tableFor(r.schedule.regular, '2027-08-13').table === null);
  // 同じ段落のほかの文の日付で期間にされた断り書きでも、「など」で終わる並びは、日付の期間が重なる幅を外さない（5 つ全部）
  const dated = withNote('be-0117', '');
  dated.price_notes = ['12月29日～1月3日は特別料金でのご案内となります。お盆・年末年始などの特別期間は料金が異なる場合がございます'];
  const dr = convert(dated, TODAY);
  assert.equal(dr.status, 'priced');
  assert.equal(V.tableFor(dr.schedule.regular, '2027-08-13').table, null);
  // 「など」で終わる断り書きは、近くの日付でどの id も外さない（5 つ全部）
  assert.deepEqual(V.collectCautions(dated, V.collectAnnouncements(dated, L.dayNumber(TODAY)), { cautions: fixtureCautions, readDate: TODAY }).ids, CAUTIONS);
});

test('注意する幅: 注意する文の無い店の行は変わらない。変わる店は、文を除いた同じ店と schedule の期間・notes だけが違う（見本の全店）', () => {
  let withCautions = 0;
  for (const [id, shop] of Object.entries(shops)) {
    const found = cautionsOf(shop);
    const r = row(id);
    if (!found.ids.length && !found.undatable.length && !found.definite.length) {
      for (const part of ['regular', 'solo']) if (r.schedule?.[part]) assert.equal(cautionLabelled(r.schedule[part]).length, 0, id);
      // 決まり文句のほかは、金額を変えない注記の原文（小学生の料金など）だけ
      for (const text of r.notes ?? []) assert.ok(text === '一部のプラン（読み取れなかったフリータイム・パックなど）は掲載していません' || plainNotes(shop).includes(text), `${id}: ${text}`);
      continue;
    }
    withCautions += 1;
    if (r.status !== 'priced') continue;
    const stripped = structuredClone(shop);
    for (const section of stripped.sections) for (const text of found.texts) section.note = String(section.note ?? '').split(text).join('');
    const base = V.convertShop(id, stripped, { today: TODAY });
    const { notes: notes1, ...left } = r;
    const { notes: notes2, ...right } = base;
    for (const row2 of [left, right]) for (const part of Object.values(row2.schedule)) part.periods = part.periods.filter((p) => !p.label.endsWith(SUFFIX) && p.label !== '注意する時期の先（取り直すまで不明）');
    assert.deepEqual(left, right, id);
  }
  assert.ok(withCautions >= 6, `${withCautions}`);
});

test('注意する幅: 同じ元データなら、変換した日（today）を変えても本体が同じ（読んだ日で年を決める）', () => {
  for (const id of WITH_SENTENCE) {
    const a = V.convertShop(id, shops[id], { today: '2026-11-30' });
    const b = V.convertShop(id, shops[id], { today: '2027-09-01' });
    assert.deepEqual(a, b, id);
  }
});

test('注意する幅: 注意する文の判定（時期の語があって料金の差を言う。クーポン・中止・受付終了などは対象にしない）', () => {
  const sure = (text, inNote = true) => V.cautionOf(text, { inNote });
  assert.deepEqual(sure('春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます').ids, CAUTIONS);
  assert.deepEqual(sure('・特別料金期間中は料金が異なる場合がございます').ids, CAUTIONS);
  assert.deepEqual(sure('繁忙期間(ゴールデンウィーク/お盆期間/年末年始)は料金変更になる場合がございます').ids, CAUTIONS);
  assert.deepEqual(sure('年末など繁忙期は料金が変更される場合がございます').ids, CAUTIONS);
  assert.deepEqual(sure('お盆は料金が変わります').ids, ['obon']);
  assert.deepEqual(sure('年末年始・特別料金変更の可能性御座います').ids, ['fuyu']);
  assert.equal(sure('特別料金期間中は実施していない場合がございます'), null);
  assert.equal(sure('特別料金の為クーポンの利用はできません'), null);
  assert.equal(sure('特別期間中は本プランをご利用いただけない場合がございます'), null);
  assert.equal(sure('お盆は家族で是非ご利用下さい'), null);
  assert.equal(sure('繁忙時は組数を制限させて頂きます'), null);
  // 言い方が決められないが時期の語と料金の語がある文は、表の注記なら安全側で注意する文（告知の欄ではしない）
  assert.deepEqual(sure('お盆の料金は店舗へお問い合わせください').ids, ['obon']);
  assert.equal(sure('お盆の料金は店舗へお問い合わせください', false), null);
  assert.equal(sure('お盆のクーポンは料金から差し引きできません'), null);
  assert.deepEqual(sure('シルバーウィークは料金が異なります'), { ids: [], undatable: true, strict: true });
});

test('注意する幅: policies.json の cautions が見本の 5 つと同じ（cautions を渡さない既定は実ファイル）', () => {
  const real = JSON.parse(readFileSync(join(ROOT, 'data', 'v3', 'policies.json'), 'utf8')).cautions;
  assert.deepEqual(real.map(({ id, label, from, to }) => ({ id, label, from, to })), fixtureCautions.map(({ id, label, from, to }) => ({ id, label, from, to })));
  const a = V.convertShop('be-0411', shops['be-0411'], { today: TODAY });
  const b = V.convertShop('be-0411', shops['be-0411'], { today: TODAY, cautions: fixtureCautions });
  assert.deepEqual(a, b);
  // 幅を差し替えれば期間が変わる（変換は渡された cautions を使う）
  const narrow = V.convertShop('be-0411', shops['be-0411'], { today: TODAY, cautions: fixtureCautions.map((item) => (item.id === 'obon' ? { ...item, from: '08-10', to: '08-12' } : item)) });
  assert.deepEqual(V.tableFor(narrow.schedule.regular, '2027-08-06').reason, 'period_unknown'); // 夏の幅（natsu）に入る
  assert.ok(narrow.schedule.regular.periods.some((p) => p.label.includes('お盆')));
});

// ---- 注意する文の判定の作り直し（U-04 レビューの指摘。単位は文） ----
// 作った文を本物の convertShop に入れて、GW・お盆・年末年始の日に番号の表が出ない（か店ごと不明）ことを確かめる。
// 文は、レビューが再現に使った作り文（公式の文の写しではない）
const GW_DAY = '2027-05-03';
const OBON_DAY = '2027-08-13';
const FUYU_DAY = '2027-12-31';
const NORMAL_DAY = '2027-10-10';
const dayFor = { gw: GW_DAY, obon: OBON_DAY, fuyu: FUYU_DAY };
// where: 文を置く場所（note＝表の注記、notice・price_notes＝告知の欄、heading・title＝表の見出し・題）。expected: 不明になる日（残りは今までの表）
function convertWith(where, text) {
  const shop = withNote('be-0117', '');
  if (where === 'note') shop.sections[0].note = text;
  else if (where === 'notice') shop.notice = text;
  else if (where === 'price_notes') shop.price_notes = [text];
  else if (where === 'title') shop.sections[0].title = text;
  else if (where === 'heading') shop.sections[0].heading = text;
  return convert(shop, TODAY);
}
function expectDark(where, text, ids) {
  const r = convertWith(where, text);
  assert.equal(r.status, 'priced', `${where}: ${text}: ${r.reason} ${r.detail ?? ''}`);
  const plain = convert(withNote('be-0117', ''), TODAY);
  for (const [id, day] of Object.entries(dayFor)) {
    const got = V.tableFor(r.schedule.regular, day);
    if (ids.includes(id)) assert.equal(got.table, null, `${text}: ${day} は不明`);
    else assert.deepEqual(got, V.tableFor(plain.schedule.regular, day), `${text}: ${day} は今までの表`);
  }
  assert.deepEqual(V.tableFor(r.schedule.regular, NORMAL_DAY), V.tableFor(plain.schedule.regular, NORMAL_DAY), `${text}: ふだんの日`);
  assert.deepEqual(r.tables, plain.tables);
  return r;
}
function expectStops(where, text) {
  const r = convertWith(where, text);
  assert.equal(r.status, 'unknown', `${where}: ${text}`);
  assert.equal(r.reason, 'period_undatable', `${where}: ${text}`);
}
function expectSame(where, text) {
  assert.deepEqual(convertWith(where, text), convert(withNote('be-0117', ''), TODAY), `${where}: ${text}`);
}
const ALL = ['gw', 'obon', 'fuyu'];

test('A-01: 表の注記の言い切り「◯◯は特別料金です／にて／での／を頂戴／適用／期間となります」も注意する文（プランの可否の文は対象外のまま）', () => {
  expectDark('note', 'ゴールデンウィーク・お盆は特別料金です', ['gw', 'obon']);
  expectDark('note', 'お盆期間は特別料金にてご案内いたします', ['obon']);
  expectDark('note', '年末年始・お盆・GWは特別料金での営業となります', ALL);
  expectDark('note', 'GW・お盆は特別料金を頂戴しております', ['gw', 'obon']);
  expectDark('note', 'お盆・年末年始は特別料金適用', ['obon', 'fuyu']);
  expectDark('note', 'お盆期間は特別料金期間となります', ALL);
  for (const text of [
    '特別料金期間中は実施していない場合がございます',
    '特別期間中は本プランをご利用いただけない場合がございます',
    '特別料金期間中はフリータイム終了時間が早まる場合がございます',
    // 見出しの題（【】の中）だけに時期の語と特別料金がある文は、言い切りの文ではない（日付はその下の文にある）
    '【夏季特別料金のおしらせ】平素より当店をご利用いただき、誠にありがとうございます',
  ]) expectSame('note', text);
});

test('B-01: 時期の語（大晦日・元旦・三が日・盆休み・繁忙日・ハイシーズン・長期休暇）の料金差の文も注意する文', () => {
  expectDark('note', '大晦日・元旦は料金が異なります', ['fuyu']);
  expectDark('note', '三が日は料金が異なる場合がございます', ['fuyu']);
  expectDark('note', '盆休み期間は料金が異なる場合がございます', ['obon']);
  expectDark('note', '繁忙日は料金が異なる場合がございます', ALL);
  expectDark('note', 'ハイシーズンは料金が異なる場合がございます', ALL);
  expectDark('note', '長期休暇期間は料金が異なる場合がございます', ALL);
  // 名前の無い言い方の追加（レビュー B）: 特定期間・シーズン・季節・ピーク・特別営業期間
  for (const text of ['・特定期間中は料金が異なる場合がございます', 'サマーシーズンは料金が異なる場合がございます', '季節により料金が異なる場合がございます',
    'ピーク時期は料金が変更となります', '特別営業期間は料金が異なります']) expectDark('note', text, ALL);
  // 「繁忙時は組数を制限」のような料金でない文は、料金の差の条件で落ちる
  expectSame('note', '繁忙時は組数を制限させて頂きます');
  expectSame('note', '繁忙時間帯は混み合います');
});

test('B-02: 告知（notice・price_notes）の日付の無い言い切りで料金差を言う文は、店ごと period_undatable。題だけの文は今までどおり', () => {
  expectStops('notice', 'お盆期間は50円UPとなります');
  expectStops('notice', '春休み期間は料金が異なります');
  expectStops('notice', 'GW期間中は室料が変更となります');
  expectStops('price_notes', '春休み期間は料金が異なります');
  expectStops('price_notes', 'お盆期間は50円UPとなります');
  // 今までの止め（isSeasonPrice）はそのまま
  expectStops('notice', 'お盆・年末年始は特別料金です');
  expectStops('notice', '【夏季特別料金のおしらせ】');
  expectStops('price_notes', '年末年始料金期間');
  // 断り書きは、告知の欄でも注意する幅
  expectDark('notice', 'お盆・年末年始などの特別期間は料金が異なる場合がございます', ALL);
  // 料金の差でない告知の言い切りは変えない
  expectSame('notice', '年末年始は営業時間が変更となります');
});

test('B-03: 同じ段落に関係の無い日付があっても、その文自身に日付が無ければ注意する文（告知の欄・表の見出し・注記）', () => {
  const sentence = 'ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます';
  expectDark('notice', `※2024年4月1日より税込表示に変更しました。${sentence}`, ALL);
  expectDark('note', `春季・${sentence}。※学生証の有効期限が3月末のものは4/1以降使えません`, ALL);
  const shop = withNote('be-0117', `春季・${sentence}`);
  shop.sections[0].heading = '30分料金(2025年4月改定)';
  const r = convert(shop, TODAY);
  assert.equal(r.status, 'priced');
  for (const day of Object.values(dayFor)) assert.equal(V.tableFor(r.schedule.regular, day).table, null, day);
  // 日付のある文そのものは、今までの読み方に任せる（注意する文にしない）
  assert.equal(V.cautionOf('2026年12月29日から1月3日はお盆・年末年始などの特別期間で料金が異なる場合がございます', { inNote: true }) !== null, true);
  assert.deepEqual(cautionsOf({ notice: '', price_notes: [], checked_at: noonOf(TODAY), sections: [{ heading: '', time: '', title: '', header: [], note: '12/29~1/3は特別料金\n年末年始などの特別期間は料金が異なる場合がございます' }] }).ids, CAUTIONS);
});

test('B-03: 日付つきの表（始まりと終わりのある期間）の注記は、言い切りは見ない（その表の期間の話）。断り書きは足す。期間として読めない日付なら言い切りも足す', () => {
  const section = (heading, note) => ({ heading, time: '', title: '', header: [], note });
  const run = (sections) => cautionsOf({ notice: '', price_notes: [], checked_at: noonOf(TODAY), sections });
  const sure = 'この表は年末年始料金です。年末年始・お盆などの特別期間は料金が異なる場合がございます';
  const dated = run([section('30分料金(12/29~1/3)', sure)]);
  assert.deepEqual(dated.texts, ['年末年始・お盆などの特別期間は料金が異なる場合がございます']);
  const open = run([section('30分料金(2025年4月改定)', sure)]);
  assert.deepEqual(open.texts, ['この表は年末年始料金です', '年末年始・お盆などの特別期間は料金が異なる場合がございます']);
  const none = run([section('30分料金', sure)]);
  assert.equal(none.texts.length, 2);
  const definiteOnly = run([section('30分料金(12/29~1/3)', 'お盆・特別期間は特別料金になります')]);
  // 日付の期間が重なる幅（fuyu）だけ外し、残りは足す（U-04 第 2 回）
  assert.deepEqual(definiteOnly.ids, ['haru', 'gw', 'natsu', 'obon']);
  const definiteUndated = run([section('30分料金', 'お盆・特別期間は特別料金になります')]);
  assert.deepEqual(definiteUndated.ids, CAUTIONS);
});

test('C-01: 表の見出し・題・列見出しの断り書きも注意する文。表名（年末年始料金・月~木(年末)・お盆特別料金）は当てない', () => {
  expectDark('title', '※GW・お盆期間は料金が異なる場合がございます', ['gw', 'obon']);
  expectDark('heading', '※GW・お盆期間は料金が異なる場合がございます', ['gw', 'obon']);
  const names = cautionsOf({ notice: '', price_notes: [], checked_at: noonOf(TODAY),
    sections: [{ heading: '年末年始料金', time: '', title: '月~木(年末)', header: ['お盆特別料金'], note: '' }] });
  assert.deepEqual(names.ids, []);
});

test('C-02: 部屋だけの料金差（「コラボルームは／のみ、／利用時は」）は対象外。部屋の料金を含む・全室の文は注意する文', () => {
  expectDark('note', '年末年始・お盆・GWなどの特別期間は、パーティールームの料金を含め料金が異なる場合がございます', ALL);
  expectDark('note', 'お盆期間は、全室料金が異なる場合がございます', ['obon']);
  for (const text of ['コラボルームのみ、イベント期間は料金が異なります', 'コラボルーム利用時は料金が異なります',
    'コラボイベント実施中の時、コラボルームは料金が異なります', 'お盆期間中、パーティールームだけ料金が異なります']) expectSame('note', text);
});

test('C-03: 「GW連休」「年末年始などの連休」はその名前の語。「土日祝・連休」だけは店ごと不明。「連休中日」は時期でない', () => {
  expectDark('note', 'GWなどの連休は料金が異なる場合がございます', ALL);
  expectDark('note', 'GW連休は料金が異なる場合がございます', ['gw']);
  expectStops('note', '土日祝・連休は料金が異なる場合がございます');
  expectSame('note', '連休中日は土日祝料金となります');
  expectSame('note', '連休中日は休日料金です');
});

test('EXP-04: イベント・祭は時期を指す形だけ。店ごと不明にするのは時期の語＋料金の差がそろう文だけ', () => {
  for (const text of ['貸切・イベント利用の料金は店舗へお問い合わせください', 'イベントでのご利用は料金が異なります', '学園祭の打ち上げプランは料金が異なります']) {
    expectSame('note', text);
  }
  expectStops('note', 'イベント実施中の時は料金が異なる場合があります');
  expectStops('note', 'イベントにより料金が変更する場合がございます');
  expectStops('note', '夏祭り期間は料金が異なる場合がございます');
  // 言い方が決められないだけの文は、幅を決められない語があっても店ごと不明にしない（名前のある語があればその幅だけ）
  expectSame('note', '近隣イベント実施中の料金はお問い合わせください');
  expectDark('note', 'お盆・連休の料金は店舗へお問い合わせください', ['obon']);
  assert.deepEqual(V.cautionOf('お盆・連休の料金は店舗へお問い合わせください', { inNote: true }), { ids: ['obon'], undatable: false, strict: false });
});

test('EXP-06: 否定の文（通常料金・変わりません・同じ・同額）は対象にしない', () => {
  for (const text of ['お盆期間中も通常料金です', '年末年始も料金は変わりません', '特別期間中も料金は同じです', 'GW・お盆も同額です']) expectSame('note', text);
  // 否定に見えて料金の差を言う文は、注意する文のまま（通常の表を出す側に倒さない）
  for (const [text, ids] of [
    ['年末年始は通常通り営業いたしますが、料金は異なります', ['fuyu']],
    ['GWは通常料金ですが、お盆は特別料金です', ['gw', 'obon']],
    ['お盆期間は土日祝料金と同額です', ['obon']],
    ['お盆は通常料金ではありません', ['obon']],
    ['年末年始も土日祝料金と同じです', ['fuyu']],
  ]) assert.deepEqual(V.cautionOf(text, { inNote: true })?.ids, ids, text);
});

test('EXP-05: 店に checked_at が無いときの読んだ日は、元データの updated_at。変換した日（today）を変えても本体が同じ', () => {
  const shop = withNote('be-0117', '春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます');
  delete shop.checked_at;
  const rowsAt = (today) => V.convertAll({ updated_at: noonOf('2026-11-30'), shops: { x: shop } }, { today })[0];
  const a = rowsAt('2026-12-31');
  const b = rowsAt('2027-01-01');
  assert.equal(a.status, 'priced');
  assert.deepEqual(a, b);
  assert.equal(a.schedule.regular.periods[0].from, '2025-03-15');
});

test('C-04: notes は先頭の記号（・※◆★）と前後の空白を除いて重複を見る', () => {
  const text = '春季・ゴールデンウィーク・お盆・年末年始などの特別期間は料金が異なる場合がございます';
  const r = convert(withNote('be-0117', `・${text}\n※ ${text}\n${text}`), TODAY);
  assert.deepEqual(r.notes, [text]);
});

test('D-02: 尻尾の始まりは、Y+2 のいちばん早い始まりと、まとめた幅の最後の終わりの翌日の遅いほう（幅と重ならない）', () => {
  const cautions = [{ id: 'fuyu', label: '冬', from: '12-20', to: '03-20', basis: 'x' }, { id: 'haru', label: '春', from: '03-01', to: '03-10', basis: 'x' }];
  const periods = L.addCautionPeriods([], 0, ['fuyu', 'haru'], cautions, '2026-11-30');
  for (let i = 1; i < periods.length; i += 1) assert.ok(periods[i - 1].to !== null && periods[i - 1].to < periods[i].from, `${i}: 重ならない`);
  assert.deepEqual(periods.at(-1), { from: '2028-03-21', to: null, table: '?', label: '注意する時期の先（取り直すまで不明）', reason: 'period_unknown' });
});

// ---- 第 2 回の直し（確認レビュー C。除外はその節だけ取り除いて残りで判定し直す／日付のある文脈は重なる幅の id だけ外す） ----
const HARU_DAY = '2027-03-25';
const dayAll = { haru: HARU_DAY, gw: GW_DAY, obon: OBON_DAY, fuyu: FUYU_DAY };
// where 別の文の置き場で、不明になる幅（ids）と今までの表のままの幅を確かめる
function expectDarkOf(where, text, ids) {
  const r = convertWith(where, text);
  assert.equal(r.status, 'priced', `${where}: ${text}: ${r.reason} ${r.detail ?? ''}`);
  const plain = convert(withNote('be-0117', ''), TODAY);
  for (const [id, day] of Object.entries(dayAll)) {
    const got = V.tableFor(r.schedule.regular, day);
    if (ids.includes(id)) assert.equal(got.table, null, `${where}: ${text}: ${day} は不明`);
    else assert.deepEqual(got, V.tableFor(plain.schedule.regular, day), `${where}: ${text}: ${day} は今までの表`);
  }
}

test('NEW-01: 否定の節だけ取り除く。同じ文の別の節にある料金の差は落とさない', () => {
  expectDarkOf('note', 'GWは通常料金ですが、お盆は料金が変わります', ['gw', 'obon']);
  expectDarkOf('note', '年末年始も料金に変更はございませんが、お盆期間は料金が変更となります', ['fuyu', 'obon']);
  expectDarkOf('note', 'GW期間も料金は変わりませんが、お盆期間は料金が変更となる場合がございます', ['gw', 'obon']);
  // 告知の欄: 断り書き（場合がございます）は幅。日付の無い言い切りは今までどおり店ごと不明（否定の節で落ちない）
  expectDarkOf('notice', 'GW期間も料金は変わりませんが、お盆期間は料金が変更となる場合がございます', ['gw', 'obon']);
  expectStops('notice', 'GWは通常料金ですが、お盆は料金が変わります');
  expectStops('notice', '年末年始も料金に変更はございませんが、お盆期間は料金が変更となります');
  // 否定の文だけのときは今までどおり対象外
  for (const text of ['お盆期間中も通常料金です', '年末年始も料金は変わりません', 'GW・お盆も同額です']) expectSame('note', text);
});

test('NEW-02: 部屋だけの節はその節だけ取り除く（のみ・だけで終わる最初の節は文末まで）。除きは部屋だけの話ではない', () => {
  expectDarkOf('note', 'VIPルームは除き、年末年始・お盆期間は料金が異なる場合がございます', ['fuyu', 'obon']);
  expectDarkOf('note', 'パーティールームは要予約、年末年始・お盆などの特別期間は料金が異なる場合がございます', ALL.concat('haru'));
  expectDarkOf('note', 'キッズルームは土日祝のみ営業、お盆・年末年始は料金が異なる場合がございます', ['obon', 'fuyu']);
  for (const text of ['コラボルームのみ、イベント期間は料金が異なります', 'コラボルーム利用時は料金が異なります', 'お盆期間中、パーティールームだけ料金が異なります']) expectSame('note', text);
});

test('NEW-03: 特別料金の言い切りは、時期の語が【】の中でも、クーポン・割引・ご利用いただけないが同じ文にあっても当てる', () => {
  expectDarkOf('note', '【年末年始】特別料金にて営業いたします', ['fuyu']);
  expectDarkOf('note', '【お盆期間】特別料金でのご案内となります', ['obon']);
  expectDarkOf('note', '【GW・お盆】特別料金を頂戴しております', ['gw', 'obon']);
  expectDarkOf('note', 'お盆・年末年始は特別料金のため、クーポン・割引はご利用いただけません', ['obon', 'fuyu']);
  expectDarkOf('note', 'お盆期間は特別料金にて営業、フリータイムはご利用いただけません', ['obon']);
  expectDarkOf('note', '年末年始は特別料金の為、各種割引は対象外です', ['fuyu']);
  // 「特別料金」が【】の中にしか無い題・特別料金期間の中のプランの可否は今までどおり対象外
  for (const text of ['【夏季特別料金のおしらせ】平素より当店をご利用いただき、誠にありがとうございます',
    '特別料金期間中は実施していない場合がございます', '特別料金期間中は、本プランをご利用頂けない場合がございます',
    '特別料金期間中はフリータイム終了時間が早まる場合がございます']) expectSame('note', text);
});

test('NEW-04: 料金の主語が商品（ドリンク・メニューなど）の節・時期を指さない「季節限定」「シーズンメニュー」「オフシーズン」は当てない', () => {
  for (const text of ['季節限定ドリンクの価格が変更となりました', 'シーズンメニューの価格を一部変更いたしました']) {
    const shop = withNote('be-0117', ''); shop.notice = text;
    assert.deepEqual(convert(shop, TODAY), convert(withNote('be-0117', ''), TODAY), text);
  }
  expectSame('note', '季節限定メニューの価格は店舗にてご確認ください');
  // 表がどちらの時期の料金か分からない
  expectStops('note', 'オフシーズンは料金が安くなります');
  // 商品の料金の語だけ取り除き、同じ文の別の節の料金の差は当てる（料金の語は文全体で見るので、商品の節の時期も不明のまま。安全側）
  expectDarkOf('note', 'GW期間はドリンクの価格が変更となり、お盆期間は料金が異なる場合がございます', ['gw', 'obon']);
  // 時期を指す形は今までどおり
  expectDarkOf('note', 'ハイシーズンは料金が異なる場合がございます', ['haru', ...ALL]);
  expectDarkOf('note', '季節により料金が異なる場合がございます', ['haru', ...ALL]);
});

test('NEW-05: 学生・学割・会員・シニアの特別料金／特別価格は、特別料金の言い切りに数えない', () => {
  for (const text of ['学生特別料金は春休み期間もご利用いただけます', '会員特別価格は年末年始も適用されます', 'シニア特別料金はお盆期間も適用されます']) expectSame('note', text);
});

test('B-02（残り）: 高くなる・+100円・休日料金となります・値上げ・通常料金より100円高くなります も料金の差の語', () => {
  for (const text of ['春休み期間は料金が高くなります', '夏休み期間は+100円となります', '夏休み期間中は休日料金となります',
    'お盆期間は通常料金より100円高くなります', 'お盆期間は休日料金となります', '春休み期間は料金が高くなります']) {
    for (const where of ['notice']) expectStops(where, text);
  }
  const shop = withNote('be-0117', ''); shop.price_notes = ['春休み期間は学生料金を値上げいたします'];
  const r = convert(shop, TODAY);
  assert.equal(r.reason, 'period_undatable');
  // 差の語に数えない形
  for (const text of ['お盆期間は料金が変わりません', 'お盆期間も料金に変更はございません']) expectSame('note', text);
});

test('B-03（残り）: 日付のある文脈は、日付の期間が重なる幅の id だけ外し、残りは注意する文として当てる', () => {
  // ① 告知の欄で、ほかの文の日付で期間にされた文
  const a = withNote('be-0117', '');
  a.notice = '12月29日～1月3日は特別料金でのご案内となります。特別期間は料金が異なる場合がございます';
  const ra = convert(a, TODAY);
  assert.equal(ra.status, 'priced');
  for (const [id, day] of Object.entries(dayAll)) {
    const got = V.tableFor(ra.schedule.regular, day);
    if (id === 'fuyu') assert.notEqual(got.table, null, '年末年始は日付つきの告知に任せる（幅は足さない）');
    else assert.equal(got.table, null, `${id}: ${day} は不明`);
  }
  const found = V.collectCautions(a, V.collectAnnouncements(a, L.dayNumber(TODAY)), { cautions: fixtureCautions, readDate: TODAY });
  assert.deepEqual(found.ids, ['haru', 'gw', 'natsu', 'obon']);
  // ② 日付つきの表（見出しに 12/29~1/3）の注記
  const sec = (note) => ({ notice: '', price_notes: [], checked_at: noonOf(TODAY), sections: [{ heading: '年末年始料金(12/29~1/3)', time: '', title: '', header: [], note }] });
  const run = (shop) => V.collectCautions(shop, V.collectAnnouncements(shop, L.dayNumber(TODAY)), { cautions: fixtureCautions, readDate: TODAY });
  assert.deepEqual(run(sec('GW・お盆・年末年始は特別料金となります')).ids, ['gw', 'obon']);
  assert.deepEqual(run(sec('※GW・お盆は料金が異なります')).ids, ['gw', 'obon']);
  const own = run(sec('この表は年末年始料金です'));
  assert.deepEqual(own.ids, []);
  assert.deepEqual(own.texts, []);
  // ③ 文自身に日付がある文。名前の無い言い方（特別期間）は日付の期間そのものを指すので広げない。「など」で終わる並びは 5 つ全部（外さない）
  assert.deepEqual(run(withNote('be-0117', '年末年始(12/29~1/3)・GW・お盆は特別期間として料金が異なる場合がございます')).ids, ['gw', 'obon']);
  assert.deepEqual(run(withNote('be-0117', '年末年始(12/29~1/3)・GW・お盆などの特別期間は料金が異なる場合がございます')).ids, CAUTIONS);
  // ① の「など」の形（12/29〜1/3 の告知の後の断り書き）も 5 つ全部
  for (const text of ['12月29日～1月3日は特別料金でのご案内となります。お盆・GWなどの特別期間は料金が異なる場合がございます',
    '12月24日・25日はクリスマス特別料金となります。年末年始などの特別期間は料金が異なる場合がございます']) {
    const n = withNote('be-0117', ''); n.notice = text;
    assert.deepEqual(run(n).ids, CAUTIONS, text);
    assert.equal(V.tableFor(convert(n, TODAY).schedule.regular, FUYU_DAY).table, null, text);
  }
  assert.deepEqual(run(withNote('be-0117', '※12/24・12/25・年末年始などの特別期間は料金が異なる場合がございます')).ids, CAUTIONS);
});

test('NEW-06: 告知の日付が読めない店（announcements.undatable）は、注意する文より先に period_undatable', () => {
  const shop = withNote('be-0117', '');
  shop.notice = '連休最終日は料金が異なります';
  const r = convert(shop, TODAY);
  assert.equal(r.reason, 'period_undatable');
});

test('第 2 回: 節の切り方・除外の判定（cautionOf の直接）', () => {
  const ids = (text, inNote = true) => V.cautionOf(text, { inNote })?.ids;
  assert.deepEqual(ids('GWは通常料金ですが、お盆は料金が変わります'), ['gw', 'obon']);
  assert.equal(ids('お盆は通常料金のままです'), undefined);
  assert.deepEqual(ids('お盆は特別料金のため、クーポン・割引はご利用いただけません'), ['obon']);
  assert.equal(ids('学生特別料金は春休み期間もご利用いただけます'), undefined);
  assert.deepEqual(ids('お盆期間は特別料金期間となります').length > 0, true);
  assert.equal(V.cautionOf('お盆期間は料金が変わりません')?.strict, undefined);
});

// ---- 第 3 回の直し（確認レビュー 2。決まりを絞る） ----
test('N2-03: 日付のある文の「冬季特別料金期間」「特別料金期間」は、読んだ日が期間の後になっても春・GW・夏・盆を不明にしない', () => {
  // 実データの 3 店の文の作り直し（be-0945・be-1438 の notice、be-1426 の表の注記）。読んだ日は期間の後
  const cases = [
    ['notice', '※12/1(火)～1/11(月)まで冬季特別料金期間となり表記の料金とは異なります'],
    ['notice', '11/27(金)～1/11(月)まで冬季特別料金期間となり、記載の料金とは異なります'],
    ['note', '※11/28-1/4の特別料金期間中は、24時からの実施、または対象外となる場合がございます'],
  ];
  for (const read of ['2027-01-15', '2027-02-20', '2027-06-01']) {
    for (const [where, text] of cases) {
      const shop = withNote('be-0117', '', read);
      if (where === 'note') shop.sections[0].note = text; else shop.notice = text;
      const r = convert(shop, read);
      const plain = convert(withNote('be-0117', '', read), read);
      assert.equal(r.status, plain.status, `${read}: ${text}`);
      if (r.status !== 'priced') continue;
      for (const day of ['2027-03-25', GW_DAY, '2027-07-25', OBON_DAY]) {
        assert.deepEqual(V.tableFor(r.schedule.regular, day), V.tableFor(plain.schedule.regular, day), `${read}: ${text}: ${day}`);
      }
    }
  }
  // 名前の語が直前に付く名前の無い言い方は、その名前の id だけ。名前の語が離れていれば 5 つ全部、「など」で終わる並びも 5 つ全部
  assert.deepEqual(L.cautionWordsOf('冬季特別料金期間は料金が異なります').ids, ['fuyu']);
  assert.deepEqual(L.cautionWordsOf('夏季の特別期間は料金が異なります').ids, ['natsu']);
  assert.deepEqual(L.cautionWordsOf('お盆特別料金期間は料金が異なります').ids, ['obon']);
  assert.deepEqual(L.cautionWordsOf('年末年始特別期間は料金が異なります').ids, ['fuyu']);
  assert.deepEqual(L.cautionWordsOf('お盆・特別期間は料金が異なります').ids, CAUTIONS);
  assert.deepEqual(L.cautionWordsOf('年末年始などの特別期間は料金が異なります').ids, CAUTIONS);
  // その文自身に日付があれば、名前の無い言い方は日付の期間そのものを指す（広げない）
  assert.equal(V.cautionOf('11/28-1/4の特別料金期間中は料金が異なります', { inNote: true, ownDate: true }), null);
  assert.deepEqual(V.cautionOf('11/28-1/4の特別料金期間中は料金が異なります', { inNote: true })?.ids, CAUTIONS);
  // プランの可否（「対象外となる」「24時からの実施」）は、特別料金期間（中）の形だけのとき言い切りに数えない
  expectSame('note', '特別料金期間中は、24時からの実施、または対象外となる場合がございます');
  expectDarkOf('note', '年末年始は特別料金の為、各種割引は対象外となります', ['fuyu']);
});

test('N2-04(i): 「など・等」で終わる断り書きは、日付のある文脈（文自身・同じ段落・日付つきの表）でもどの id も外さない', () => {
  const run = (shop) => V.collectCautions(shop, V.collectAnnouncements(shop, L.dayNumber(TODAY)), { cautions: fixtureCautions, readDate: TODAY });
  for (const text of ['12月24日・25日はクリスマス特別料金となります。年末年始などの特別期間は料金が異なる場合がございます',
    '12月29日～1月3日は特別料金でのご案内となります。お盆・GWなどの特別期間は料金が異なる場合がございます']) {
    const n = withNote('be-0117', ''); n.notice = text;
    assert.deepEqual(run(n).ids, CAUTIONS, text);
    assert.equal(V.tableFor(convert(n, TODAY).schedule.regular, FUYU_DAY).table, null, text);
  }
  assert.deepEqual(run(withNote('be-0117', '※12/24・12/25・年末年始などの特別期間は料金が異なる場合がございます')).ids, CAUTIONS);
  assert.deepEqual(run(withNote('be-0117', '年末年始(12/29~1/3)・GW・お盆などの特別期間は料金が異なる場合がございます')).ids, CAUTIONS);
  // 「など・等」の無い文と言い切りは、重なる id を外す（535f13a のまま）
  const n = withNote('be-0117', ''); n.notice = '12月29日～1月3日は特別料金でのご案内となります。特別期間は料金が異なる場合がございます';
  assert.deepEqual(run(n).ids, ['haru', 'gw', 'natsu', 'obon']);
});

test('N2-01: 否定の節を取り除いても、料金の話であることは残す（後ろの節が料金の語を省いても当たる）', () => {
  expectDarkOf('note', 'GWは通常料金ですが、年末年始は異なります', ['fuyu', 'gw']);
  expectDarkOf('note', 'お盆期間は料金は変わりませんが、年末年始は異なります', ['fuyu', 'obon']);
  expectDarkOf('note', 'GWは通常料金ですが、年末年始は割増となります', ['fuyu', 'gw']);
  expectDarkOf('note', '年末年始も料金に変更はございませんが、お盆は変わります', ['fuyu', 'obon']);
  expectDarkOf('notice', 'GW期間は通常料金ですが、年末年始は異なる場合がございます', ['fuyu', 'gw']);
  // 否定だけの文は今までどおり対象外
  for (const text of ['GWは通常料金です', 'お盆期間は料金は変わりません', '年末年始は通常料金と同額です']) expectSame('note', text);
});

test('N2-02: 商品の料金は、その語のまとまりだけ取り除く（同じ節の「ルーム料金」は残る）', () => {
  expectDarkOf('note', '年末年始はルーム料金・飲み放題料金が異なります', ['fuyu']);
  expectDarkOf('note', 'お盆期間は室料および飲み放題料金が変更となります', ['obon']);
  expectDarkOf('note', '年末年始・お盆期間は、ルーム料金・飲み放題料金が異なります', ['fuyu', 'obon']);
  expectDarkOf('notice', 'GW・お盆などの特別期間はルーム料金・飲み放題料金が異なる場合がございます', ['haru', ...ALL]);
  // 商品の料金だけの文は対象外
  expectSame('note', '年末年始はドリンク料金が異なります');
  expectSame('note', 'お盆期間中は、メニュー価格が異なる場合がございます');
  for (const text of ['季節限定ドリンクの価格が変更となりました', 'シーズンメニューの価格を一部変更いたしました']) {
    const shop = withNote('be-0117', ''); shop.notice = text;
    assert.deepEqual(convert(shop, TODAY), convert(withNote('be-0117', ''), TODAY), text);
  }
});

test('N2-05: 部屋の節で文末まで捨てるのは、部屋の語の直後が「のみ・だけ」のときだけ', () => {
  expectSame('note', 'コラボルームのみ、イベント期間は料金が異なります');
  expectDarkOf('note', 'VIPルームは会員様のみ、年末年始・お盆期間は料金が異なる場合がございます', ['fuyu', 'obon']);
  expectDarkOf('note', 'パーティールームは10名様以上のみ、GW・お盆などの特別期間は料金が異なる場合がございます', ['haru', ...ALL]);
});

// ---- 第 4 回の直し（確認レビュー 3。指揮役） ----
test('N3-01: 文の日付が期間として読めなかったときは、名前の無い言い方を数える（その日付の日に通常の表を出さない）', () => {
  for (const text of ['12/29~1/3のハイシーズンは料金が高くなります', '12/29~1/3の特定期間は料金が加算されます']) {
    const r = convert(withNote('be-0117', text), TODAY);
    assert.equal(r.status, 'priced', text);
    assert.equal(V.tableFor(r.schedule.regular, FUYU_DAY).table, null, text);
  }
  // 日付が期間として読めた文（N2-03 の実データの形）は、今までどおり広げない
  assert.equal(V.cautionOf('11/28-1/4の特別料金期間中は料金が異なります', { inNote: true, ownDate: true }), null);
});

test('N3-02: 「◯◯は特別料金期間となり、△△は対象外となります」は注意する文（述語の形）。「特別料金期間中は…対象外」だけの文は対象外のまま', () => {
  const ids = (text) => V.cautionOf(text, { inNote: true })?.ids;
  // 「特別料金期間」は名前の無い言い方なので、5 つの幅が全部不明になる（安全側）
  assert.deepEqual(ids('年末年始は特別料金期間となり、フリータイムは対象外となります'), CAUTIONS);
  assert.deepEqual(ids('年末年始は特別料金期間のため、フリータイムは18時からの実施となります'), CAUTIONS);
  assert.deepEqual(ids('GW・お盆は特別料金期間となり、各種パックは対象外となります'), CAUTIONS);
  assert.equal(ids('特別料金期間中は、24時からの実施、または対象外となる場合がございます'), undefined);
  assert.equal(ids('特別料金期間中は実施していない場合がございます'), undefined);
});

test('N3-03: 「ルーム・ドリンク料金」の並びは、商品の語だけを消して料金の語を残す', () => {
  const ids = (text) => V.cautionOf(text, { inNote: true })?.ids;
  assert.deepEqual(ids('年末年始はルーム・ドリンク料金が異なります'), ['fuyu']);
  assert.deepEqual(ids('年末年始はお部屋・ドリンクの料金が異なります'), ['fuyu']);
  assert.deepEqual(ids('GW・お盆・年末年始はルーム・飲み放題料金が変更となります'), ['gw', 'obon', 'fuyu']);
  assert.equal(ids('お盆期間はドリンク料金が変更となります'), undefined);
});
