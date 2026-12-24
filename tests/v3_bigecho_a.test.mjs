// ビッグエコーの v3 変換: 日付つきの表の広い読み方（scripts/v3/bigecho.mjs の readDatedTablesWide）。
// 見本は 2026-12-21〜24 に取った店の写し（tests/fixtures/v3/bigecho/dated_wide_20261224.json）。公式には行かない。
// 金額は公式の表の文字から手で写した。どの決まりにも、文を足す・日付をずらすと金額を出さないことの試験を付ける。
// 実行: node --test tests/v3_bigecho_a.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';

const { shops } = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/dated_wide_20261224.json', import.meta.url), 'utf8'));
const TODAY = '2026-12-24';
const DAY = 86400;
const WEEK_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const convert = (shop, today = TODAY, options = {}) => V.convertShop('be-test', shop, { today, ...options });
// 見本の写しに手を入れた店
const edited = (id, change) => {
  const shop = structuredClone(shops[id]);
  change(shop);
  return shop;
};
const slots = (shop) => shop.sections.filter((section) => /30分/.test(`${section.heading}${section.time}${section.title}`.normalize('NFKC')));
const addNote = (id, text) => edited(id, (shop) => { for (const section of slots(shop)) section.note += ` ※${text}`; });
const addNotice = (id, text) => edited(id, (shop) => { shop.notice += `\n${text}`; });

// date の 30 分の金額の一覧（from に始まる時間帯）。表が "?" なら "?"。金額のある店でなければ null
function prices(r, date, from, customer = '会員', drinkBar = undefined) {
  if (r.status !== 'priced') return null;
  const period = r.schedule.regular.periods.find((p) => p.from <= date && (p.to === null || date <= p.to));
  const index = period ? period.table : r.schedule.regular.base;
  if (!Number.isInteger(index)) return index;
  const table = r.tables[index];
  const band = table.bands.findIndex((b) => b.from === from);
  const day = WEEK_KEYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return [...new Set(table.plans.filter((p) => p.kind === 'unit' && p.band === band && (drinkBar === undefined || p.drink_bar === drinkBar))
    .flatMap((p) => p.rows.filter((x) => x.days.includes(day)).map((x) => x.prices[(p.customers ?? table.customers).indexOf(customer)])))];
}
const usable = (r, date, from) => {
  const got = prices(r, date, from);
  return Array.isArray(got) && got.some((price) => Number.isInteger(price));
};
const pair = (r, date, night = '18:00', noon = 'OPEN') => [prices(r, date, noon), prices(r, date, night)];
const DATES = Array.from({ length: 60 }, (_, i) => L.fromDayNumber(L.dayNumber('2026-11-25') + i));
const pricedDays = (r) => (r.status === 'priced' ? DATES.filter((date) => {
  const period = r.schedule.regular.periods.find((p) => p.from <= date && (p.to === null || date <= p.to));
  return Number.isInteger(period ? period.table : r.schedule.regular.base);
}) : []);

test('見本の店は、どれも通常の表（base）は "?" のまま。書かれた日だけが期間の表になる', () => {
  for (const [id, shop] of Object.entries(shops)) {
    if (id === 'be-0970') continue; // 年が決まらない（下の「注記にしか日付の無い表」の試験）
    const r = convert(shop);
    assert.equal(r.status, 'priced', id);
    assert.equal(r.schedule.regular.base, '?', id);
    assert.equal(convert(shop, TODAY, { datedTables: false }).status, 'unknown', `${id}: 止めたときは従来どおり`);
  }
});

test('「表示の料金は(日付)の料金となります」: 列の日付の日だけ。外側の日付と食い違う列・知らない文があれば使わない', () => {
  const r = convert(shops['be-0551']);
  assert.deepEqual(pair(r, '2026-12-24'), [[450], [790]]);
  assert.deepEqual(pair(r, '2026-12-25'), [[500], [850]]);
  assert.deepEqual(pair(r, '2027-01-03'), [[450], [790]]);
  assert.deepEqual(pricedDays(r).filter((date) => date < '2026-12-21' || date > '2027-01-03'), []);
  // 注記の期間を短くすると、列の日付（1/1〜1/3）と食い違う
  const short = edited('be-0551', (shop) => { for (const s of slots(shop)) s.note = s.note.replace('2027年1月3日（日）', '2026年12月30日（水）'); });
  assert.equal(convert(short).status, 'unknown');
  for (const text of ['12/31は別料金となります', '12/31～1/3は+100円となります', '年末年始は週末料金となります', '土日は30分+50円となります', '年末年始料金は店舗までお問い合わせください']) {
    assert.equal(usable(convert(addNote('be-0551', text)), '2026-12-31', 'OPEN'), false, text);
  }
  // お知らせの料金の知らない文は、その文の日だけ使わない
  const noticed = convert(addNotice('be-0551', '12/31の室料は店頭でご確認ください'));
  assert.equal(usable(noticed, '2026-12-31', 'OPEN'), false);
  assert.deepEqual(prices(noticed, '2026-12-30', 'OPEN'), [500]);
});

test('列の名前と注記の「【特別料金】(日付)」の対応: 名前が合う列の日だけ。片方の時間帯で名前が合わない日は使わない', () => {
  // 実際の店はお知らせに年が無く、年が決まらない。年つきの期間のお知らせを足した写しで読み方を確かめる
  const YEAR = '2026年12月4日～2027年1月3日の期間は年末年始特別料金となります';
  const r = convert(addNotice('be-0970', YEAR));
  // 夜（ドリンクバー付き）の 1 列目は「月~木」で、年末料金の日が書かれていない → 12/4〜12/24（12/19 を除く）は使わない
  for (const date of ['2026-12-04', '2026-12-18', '2026-12-20', '2026-12-24', '2027-01-04']) assert.equal(prices(r, date, '10:00') === '?', true, date);
  for (const date of ['2026-12-19', '2026-12-25', '2027-01-03']) {
    assert.deepEqual([prices(r, date, '10:00', '会員', false), prices(r, date, '10:00', '会員', true)], [[440], [550]], date);
    assert.deepEqual([prices(r, date, '18:00', '会員', false), prices(r, date, '18:00', '会員', true)], [[590], [800]], date);
  }
  const renamed = edited('be-0970', (shop) => { shop.notice += `\n${YEAR}`; for (const s of slots(shop)) s.header = s.header.map((h) => h.replace('特別料金', '繁忙料金')); });
  assert.equal(convert(renamed).status, 'unknown', '名前が注記と合わない列');
  const overlap = edited('be-0970', (shop) => { shop.notice += `\n${YEAR}`; for (const s of slots(shop)) s.note = s.note.replace('（12月19日を除く）', ''); });
  assert.equal(convert(overlap).status, 'unknown', '12/19 が 2 つの名前に当たる');
});

test('「特別料金の価格となります」: 告知の期間が 1 つで、日付の無い 30 分表の全部にそう書いてあるときだけ', () => {
  const r = convert(shops['be-0408']);
  // 公式: 昼 月~金・祝前日 230円 / 土・日・祝日 250円、夜 日~木・祝日 400円 / 金・土・祝前日 440円（1ドリンクオーダー制・会員）
  for (const [date, noon, night] of [['2026-12-03', 230, 400], ['2026-12-11', 230, 440], ['2026-12-12', 250, 440], ['2026-12-13', 250, 400], ['2027-01-11', 250, 400]]) {
    assert.deepEqual([prices(r, date, 'OPEN', '会員', false), prices(r, date, '18:00', '会員', false)], [[noon], [night]], date);
  }
  // 平日の祝前日（12/31）・平日の祝日（1/1）・日曜の祝前日（1/10）は、昼か夜で 2 つの列に当たる。期間の外も使わない
  for (const date of ['2026-11-30', '2026-12-31', '2027-01-01', '2027-01-10', '2027-01-12']) assert.equal(prices(r, date, 'OPEN'), '?', date);
  // 期間の中で取っただけでは、期間の表にしない
  const plain = edited('be-0408', (shop) => { for (const s of shop.sections) s.note = s.note.replace('※特別料金の価格となります。', ''); });
  assert.equal(convert(plain).status, 'unknown');
  const part = edited('be-0408', (shop) => { shop.sections[2].note = shop.sections[2].note.replace('※特別料金の価格となります。', ''); });
  assert.equal(convert(part).status, 'unknown', '1 つの表だけ明記が無い');
  assert.equal(convert(addNotice('be-0408', '2027年2月1日～2月14日の期間中、特別料金にて運営させていただきます。')).status, 'unknown', '期間が 2 つ');
  const shifted = convert(edited('be-0408', (shop) => { shop.notice = shop.notice.replace('2027年1月11日', '2026年12月20日'); }));
  assert.equal(usable(shifted, '2026-12-21', 'OPEN'), false, '告知の終わりの後');
  // 期間が過ぎても表がそのまま残っている間（中身が変わらず、取った日だけ進む）は、通常の料金として出さない
  for (const date of ['2027-01-12', '2027-01-20', '2027-03-01']) {
    assert.deepEqual(pricedDays(convert({ ...shops['be-0408'], checked_at: Date.parse(`${date}T03:00:00Z`) / 1000 })).filter((d) => d > '2027-01-11'), [], date);
  }
  // 期間の途中で曜日の扱いを変える文: 当たる日だけ変わる
  const weekend = convert(addNotice('be-0408', '12/28～12/30は土曜日料金になります'));
  assert.deepEqual([prices(weekend, '2026-12-28', 'OPEN', '会員', false), prices(weekend, '2026-12-28', '18:00', '会員', false)], [[250], [440]]);
  assert.deepEqual(prices(weekend, '2026-12-24', 'OPEN', '会員', false), [230]);
  assert.equal(pricedDays(convert(addNotice('be-0408', '年末年始は週末料金になります'))).length, 0, '日の書かれていない曜日の扱い');
});

test('「12/25-12/30は土曜日料金になります」: 曜日の列の表に反映する', () => {
  const r = convert(shops['be-1142']);
  // 公式: 昼 月~金 400円 / 土日 450円、夜 月~木 550円 / 金~日 600円（会員）
  for (const [date, noon, night] of [['2026-12-18', 400, 600], ['2026-12-21', 400, 550], ['2026-12-25', 450, 600], ['2026-12-28', 450, 600], ['2026-12-31', 400, 550], ['2027-01-02', 450, 600]]) {
    assert.deepEqual(pair(r, date, '18:00', '09:00'), [[noon], [night]], date);
  }
  // 元日は祝日。表に祝日の記載が無いので使わない。期間の外も使わない
  for (const date of ['2026-12-17', '2027-01-01', '2027-01-04']) assert.equal(prices(r, date, '09:00'), '?', date);
  const moved = convert(edited('be-1142', (shop) => {
    shop.notice = shop.notice.replace('12/25-12/30', '12/28-12/30');
    for (const s of shop.sections) s.heading = s.heading.replace('12/25-12/30', '12/28-12/30');
  }));
  assert.deepEqual(pair(moved, '2026-12-25', '18:00', '09:00'), [[400], [600]], '文の日をずらすと、金曜は曜日のとおり');
});

test('表ごとに違う「～までは全日週末料金となります」: 昼は 12/26 から、夜は 12/25 から。表の終わり（12/31）より後は使わない', () => {
  const r = convert(shops['be-1455']);
  assert.deepEqual(pair(r, '2026-12-24', '19:00', '10:00'), [[380], [690]]);
  assert.deepEqual(pair(r, '2026-12-25', '19:00', '10:00'), [[380], [790]]);
  assert.deepEqual(pair(r, '2026-12-28', '19:00', '10:00'), [[450], [790]]);
  assert.equal(prices(r, '2027-01-01', '10:00'), '?');
  // 12/18 は夜の表だけが当たる。昼は "?"
  assert.deepEqual(prices(r, '2026-12-18', '19:00'), [790]);
  assert.equal(usable(r, '2026-12-18', '10:00'), false);
});

test('「土・日・祝日(12/28~12/31含む)」: その日はその列だけ。平日の祝前日も決まる', () => {
  const r = convert(shops['be-1474']);
  for (const [date, noon, night] of [['2026-12-14', 260, 590], ['2026-12-18', 260, 740], ['2026-12-28', 410, 740], ['2026-12-31', 410, 740], ['2027-01-03', 410, 740]]) {
    assert.deepEqual(pair(r, date), [[noon], [night]], date);
  }
  assert.equal(prices(r, '2026-12-10', 'OPEN'), '?');
  assert.equal(prices(r, '2027-01-04', 'OPEN'), '?');
  // 「週末はおひとり様料金を別途」: 1 人の金額は出さない
  assert.ok(r.schedule.solo, '1 人の表を分ける');
  const solo = [r.schedule.solo.base, ...r.schedule.solo.periods.map((p) => p.table)];
  assert.ok(solo.every((index) => index === '?'), JSON.stringify(solo));
  // 「含む」の文が無ければ、12/28（月）は平日の列のとおり
  const bare = convert(edited('be-1474', (shop) => { for (const s of slots(shop)) s.header = s.header.map((h) => h.replace('（12/28～12/31含む）', '')); }));
  assert.deepEqual(pair(bare, '2026-12-28'), [[260], [590]]);
});

test('「(日付)は17時で夜料金になります」: 書かれた日は表の時間帯のとおりではないので使わない', () => {
  const r = convert(shops['be-0865']);
  assert.deepEqual(prices(r, '2026-12-24', '18:00'), [940]);
  assert.deepEqual(prices(r, '2026-12-31', '18:00'), [900]);
  for (const date of ['2026-12-04', '2026-12-18', '2026-12-21', '2026-12-25', '2026-12-30']) assert.equal(prices(r, date, '18:00'), '?', date);
  // 昼の表には日付が無い（通常の曜日の表）。特別な期間の日には出さず、昼は "?"
  assert.equal(usable(r, '2026-12-24', 'OPEN'), false);
});

test('曜日の括弧が合わない列（12/31(土)）のある表の日は使わない。「1/12以降の料金は店舗まで」の後も使わない', () => {
  const r = convert(shops['be-1323']);
  assert.deepEqual(pair(r, '2027-01-04'), [[280], [580]]);
  assert.deepEqual(pair(r, '2027-01-11'), [[310], [600]]);
  for (const date of ['2026-12-21', '2026-12-24', '2026-12-31', '2027-01-01', '2027-01-12']) assert.equal(prices(r, date, 'OPEN'), '?', date);
  const early = edited('be-1323', (shop) => { for (const s of slots(shop)) s.note = s.note.replace('1/12(火)以降', '1/7(木)以降'); });
  assert.equal(usable(convert(early), '2027-01-08', 'OPEN'), false, '以降の日が表の中に入る');
});

test('始まりだけ・終わりだけの日付: 「～12/24まで」の表の日は使わない。「特別期間(12/25~1/3)」の表だけを使う', () => {
  const r = convert(shops['be-0857']);
  for (const date of ['2026-12-01', '2026-12-19', '2026-12-24', '2027-01-04']) assert.equal(prices(r, date, 'OPEN'), '?', date);
  assert.deepEqual(pair(r, '2026-12-25'), [[390], [500]]);
  assert.deepEqual(pair(r, '2027-01-03'), [[390], [500]]);
  // 終わりだけの日付を期間の中まで伸ばすと、当たりうる日が重なる
  const longer = edited('be-0857', (shop) => { for (const s of shop.sections) s.time = s.time.replace('12/24まで', '12/28まで'); });
  assert.equal(usable(convert(longer), '2026-12-27', 'OPEN'), false);
  assert.deepEqual(prices(convert(longer), '2026-12-29', 'OPEN'), [390]);
  // 日付の列を始まりだけにすると、どの日も使わない
  const open = edited('be-0551', (shop) => { for (const s of slots(shop)) s.header = ['', '12/21～', '12/25～']; });
  assert.equal(convert(open).status, 'unknown');
});

test('学生・シニアの飲み物: 「学割・シニアはソフトドリンク飲み放題付」はドリンクバー込み。会員・一般は 1 ドリンク別', () => {
  const r = convert(shops['be-1161']);
  assert.deepEqual([prices(r, '2026-12-24', 'OPEN'), prices(r, '2026-12-24', 'OPEN', '学生'), prices(r, '2026-12-24', '18:00', 'シニア')], [[400], [400], [600]]);
  const table = r.tables[r.schedule.regular.periods.find((p) => p.from <= '2026-12-24' && p.to >= '2026-12-24').table];
  const bars = (customer) => new Set(table.plans.filter((p) => p.kind === 'unit' && Number.isInteger(p.rows[0].prices[table.customers.indexOf(customer)]))
    .map((p) => JSON.stringify(p.drink_bar)));
  const all = edited('be-1161', (shop) => { for (const s of slots(shop)) s.title = s.title.replace('ソフトドリンク飲み放題付', 'ドリンクバー付'); });
  assert.deepEqual([convert(all).tables, convert(all).schedule], [r.tables, r.schedule], '「ドリンクバー付」と書いた店と同じ表になる');
  // 学生・シニアの飲み物の文が無ければ、込みにしない
  const none = edited('be-1161', (shop) => { for (const s of slots(shop)) s.title = '1ドリンクオーダー制'; });
  assert.notDeepEqual(convert(none).tables, r.tables);
  assert.equal(bars('会員').has('true'), false);
});

test('1 人の追加料金が読めない注記（「入室時に+200円」）の店は、1 人の金額だけを不明にする', () => {
  const r = convert(shops['be-0600']);
  assert.ok(pricedDays(r).length > 0);
  assert.ok([r.schedule.solo.base, ...r.schedule.solo.periods.map((p) => p.table)].every((index) => index === '?'));
});

test('変換する日・取った日だけが進んでも、先の日の金額は変わらない。翌年の同じ日に去年の表を当てない', () => {
  for (const [id, shop] of Object.entries(shops)) {
    const base = convert(shop);
    for (const today of ['2026-12-01', '2027-01-20', '2027-12-24']) assert.deepEqual(convert(shop, today), base, `${id} ${today}`);
    for (const ahead of [1, 5]) {
      const later = convert({ ...shop, checked_at: shop.checked_at + ahead * DAY });
      for (const date of pricedDays(later).filter((d) => d > '2026-12-29')) {
        assert.deepEqual(pair(later, date), pair(base, date), `${id} +${ahead} ${date}`);
      }
    }
    const year = convert({ ...shop, checked_at: shop.checked_at + 365 * DAY });
    for (const period of year.schedule?.regular.periods ?? []) {
      if (period.table !== '?') assert.ok(period.to < '2027-03-01', `${id}: ${period.from} に去年の表`);
    }
  }
});

test('注記にしか日付の無い表: 年が公式の文（年・曜日の括弧・お知らせの年つきの期間）から決まるときだけ使う', () => {
  // 日付の欄に日付が無いので、最初に見た日（dated_since）が記録されない。1 年残った注記を翌年の日付と読まない
  assert.equal(convert(shops['be-0970']).status, 'unknown', '年がどこにも書かれていない');
  assert.equal(convert(addNotice('be-0970', '12月4日～1月3日の期間は年末年始特別料金となります')).status, 'unknown', '年の無い期間');
  assert.equal(convert(addNotice('be-0970', '2026年12月4日～2026年12月28日の期間は年末年始特別料金となります')).status, 'unknown', '期間が表の日を含み切らない');
  // ほかの表が変わって content_at が 1 年進んでも、翌年の年末年始に去年の表を当てない
  for (const [id, shop] of [...Object.entries(shops), ['be-0970', addNotice('be-0970', '2026年12月4日～2027年1月3日の期間は年末年始特別料金となります')]]) {
    if (id !== 'be-0408' && id !== 'be-0970' && id !== 'be-1455') continue;
    for (const ahead of [330, 350, 365]) {
      const at = shop.checked_at + ahead * DAY;
      const year = convert({ ...shop, checked_at: at, content_at: at });
      for (const period of year.schedule?.regular.periods ?? []) assert.ok(period.table === '?' || period.to < '2027-03-01', `${id} +${ahead}: ${period.from}`);
    }
  }
});

test('文の種類: 読んでよい形だけを読む。知らない形は unknown', () => {
  const ref = L.dayNumber('2026-12-21');
  const kind = (text) => V.dateSentence(text, ref)?.kind ?? null;
  assert.equal(kind('12/21～1/3は上記料金となります'), 'own');
  assert.equal(kind('上記料金は【2026年12月25日までの料金】となります'), 'own');
  assert.equal(kind('1/12(火)以降の料金は店舗までお問い合わせください'), 'after');
  assert.equal(kind('12/25-12/30は土曜日料金になります'), 'change');
  assert.equal(kind('12/4(金)、12/25(金)~12/30(水)は17時で夜料金になります'), 'block');
  assert.equal(kind('12/18-1/3は翌5時まで営業となります'), 'plan');
  assert.equal(kind('学割は学生証をご提示ください'), null);
  for (const text of ['12/31は+100円となります', '12/31は別料金です', '12/31は半額となります', '12/31の一般料金は会員料金と同じです', '12/28~30は木曜料金です']) {
    assert.equal(kind(text), 'unknown', text);
  }
  // 丸数字を日付の数字に混ぜない（「①12月7日」を 112 月 7 日・「②1/4」を 21/4 と読まない）
  assert.equal(V.tidyDates('①12月7日').includes('112'), false);
  assert.equal(V.tidyDates('②1/4～1/7').includes('21/4'), false);
});
