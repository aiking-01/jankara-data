// scripts/v3/maneki.mjs（まねきねこの v3 変換）の試験。公式には行かない。今日の日付は引数で渡す。
// 入力は tests/fixtures/v3/maneki/shops.json（2026-11-30 の source/maneki_prices.json から写した 23 店）と、それを試験の中で書き換えた写し。
// 実データ（source/maneki_prices.json・build/maneki.json）を使う試験は、ファイルがなければ飛ばす。
// 実行: node --test tests/v3_maneki.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { implausiblePrice } from '../scripts/plausible.mjs';
import { commonLooks, convertManeki, EXTRACT_VERSION, manekiConverter } from '../scripts/web/maneki.js';
import { addDays, dayNumber, fromDayNumber, jstDate, readLines, validateRow, writeLines } from '../scripts/v3/lib.mjs';
import {
  calendarNoteTouches, classifyOldNote, convertManekiV3, convertShop, laterCloseOnly, looksAsRead, noticeSpans, oldNoteSentences, pricedOn, readCalendarText,
  readDateOf, splitDateIn,
  readCalendarTokens, readPatternTable,
} from '../scripts/v3/maneki.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'maneki', 'shops.json'), 'utf8'));
const TODAY = fixture.today; // 2026-11-30
const LOOKS = new Set(fixture.looks);
const SOURCE = join(ROOT, 'source', 'maneki_prices.json');
const BUILD = join(ROOT, 'build', 'maneki.json');
const haveReal = existsSync(SOURCE) && existsSync(BUILD);

const ONE_DRINK = { code: 'one_drink', text: '1ドリンク別（ワンドリンクの注文が必要）' };
const GOTEMBA = 'mn-gotemba-store'; // カレンダー（文字の並び）＋パターン A〜D の表（2026-11-29〜2027-01-23）
const ASAKUSABASHI = 'mn-asakusabashi-higashiguchi-store'; // 古い形の表。PDF の日付は 2026-11-21（日本時間）

const shopOf = (id) => structuredClone(fixture.shops[id]);
const convert = (id, shop = shopOf(id), { today = TODAY, looks = LOOKS } = {}) => convertShop(id, shop, { today, looks, seasonal: false }); // 表の読み取りを見る。季節の時期の表の期間は v3_maneki_s.test.mjs
const assertValid = (row) => assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
const periodOn = (row, date, part = 'regular') => row.schedule[part].periods
  .find((period) => period.from <= date && (period.to === null || date <= period.to));
// その日の表。番号なら表そのもの、"?" ならそのまま返す
const tableOn = (row, date, part = 'regular') => {
  const period = periodOn(row, date, part);
  const index = period ? period.table : row.schedule[part].base;
  return Number.isInteger(index) ? row.tables[index] : index;
};
const pricesOf = (table, band) => table.plans.find((plan) => plan.band === band).rows.map((row) => row.prices);
const rowsText = (table, band) => table.plans.find((plan) => plan.band === band).rows
  .map((row) => `${row.label}:${row.days.join(',')}:${row.prices.join('/')}`);
const reasonOf = (row) => [row.status, row.reason, row.detail];

// 御殿場店のパターンの表（PDF の 2 ページ目。文字は [text, left, top, right, bottom]）を書き換える
const lineY = (token) => (token[2] + token[4]) / 2;
const tokenOf = (raw, text, y) => {
  const found = raw.filter((token) => token[0] === text && (y === undefined || Math.abs(lineY(token) - y) < 3));
  assert.equal(found.length, 1, `${text} が 1 つ`);
  return found[0];
};
const patternPageOf = (shop) => shop.tables.find((raw) => raw.some((token) => token[0] === 'パターンごと料金'));
const editPattern = (edit) => {
  const shop = shopOf(GOTEMBA);
  edit(patternPageOf(shop));
  return shop;
};

// ---- パターンごと料金の表 ----

test('パターンの表を座標で読む: 載せるのは昼・夜の通常（30 分）だけ。注記と表題から 1 名様・非会員・注文の条件を読む', () => {
  const read = readPatternTable(patternPageOf(shopOf(GOTEMBA)));
  assert.equal(read.reason, undefined);
  assert.equal(read.kind, 'all');
  assert.deepEqual(read.columns, ['A', 'B', 'C', 'D']);
  assert.deepEqual(read.rows.map((row) => [row.group, row.window, row.cells]), [
    ['昼', { from: '11:00', to: '18:00' }, [350, 350, 450, 520]],
    ['夜', { from: '18:00', to: '31:00' }, [420, 500, 500, 730]],
  ]);
  assert.deepEqual(read.flags, ['nonMemberSolo']); // 「※非会員の方、お一人様の場合料金が異なります」
  assert.deepEqual(read.requirement, { order: ONE_DRINK }); // 「※ワンドリンクオーダー制」
  assert.equal(read.minStay, 0);
});

test('非会員の注記: 「非会員の場合、料金が異なる」なら一般は "?"。1 名様の注記があれば 1 名様は "?"。注記が無くても一般は "?"（CONVB-07）', () => {
  let row = convert(GOTEMBA);
  assertValid(row);
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-01'), 0), [[350, '?']]);
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });

  const nonMember = editPattern((raw) => {
    tokenOf(raw, '※非会員の方')[0] = '※非会員の場合';
    tokenOf(raw, '、お一人様の場合料金が異なります')[0] = '、料金が異なる場合がございます';
  });
  row = convert(GOTEMBA, nonMember);
  assertValid(row);
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-01'), 0), [[350, '?']]);
  assert.equal(row.schedule.solo, undefined); // 全員の表で、1 名様が違うとは書いていない

  const none = editPattern((raw) => {
    const kept = raw.filter((token) => lineY(token) < 700 || !['※非会員の方', '、お一人様の場合料金が異なります', '。'].includes(token[0]));
    raw.splice(0, raw.length, ...kept);
  });
  row = convert(GOTEMBA, none);
  assertValid(row);
  // パターンの表の金額は会員の金額。一般の金額は公式の表に無いので、会員の金額で埋めない
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-01'), 0), [[350, '?']]);
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-01'), 1), [[420, '?']]);
});

test('未実施は null。上から貼って直した数字・2000 円以上の 30 分料金は読まない', () => {
  let row = convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, '420円', 364)[0] = '未実施'; }));
  assertValid(row);
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-01'), 1), [[null, '?']]); // 12/1 はパターン A
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-04'), 1), [[500, '?']]); // B はそのまま

  row = convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, '420円', 364)[0] = '2,420円'; }));
  assert.deepEqual(reasonOf(row), ['unknown', 'implausible', 'pattern-price 夜']);

  row = convert(GOTEMBA, editPattern((raw) => { raw.push(['450円', 278, 359, 316, 369]); })); // 420円 の上に 450円
  assert.deepEqual(reasonOf(row), ['unknown', 'unreadable', 'covered-number']);
});

test('表の外の注記: 決まった文と、載せないプランだけの話は読む。ほかの注記（閉店・パターンの日など）がある表は notice_unclear', () => {
  let row = convert(GOTEMBA, editPattern((raw) => { raw.push(['※混雑状況によってフリータイムがご利用頂けない場合がございます', 76, 725, 400, 735]); }));
  assert.equal(row.status, 'priced');
  row = convert(GOTEMBA, editPattern((raw) => { raw.push(['※まふは学生証の提示が必要です', 76, 725, 300, 735]); }));
  assert.equal(row.status, 'priced');

  row = convert(GOTEMBA, editPattern((raw) => { raw.push(['※12/31は5時閉店', 76, 725, 200, 735]); }));
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-note ※12/31は5時閉店']);
  row = convert(GOTEMBA, editPattern((raw) => { raw.push(['※フリータイムはA料金日のみ', 76, 725, 250, 735]); }));
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-note ※フリータイムはA料金日のみ']);
  // 行の中の注記（「(週末5:00)」など）も読まない
  row = convert(GOTEMBA, editPattern((raw) => { raw.push(['（週末5:00）', 158, 389, 199, 397]); })); // 夜の「翌7:00」の下
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-row-note 夜 (週末5:00)']);
  // コース名の欄に足した語は、知らない行の名前として読まない
  row = convert(GOTEMBA, editPattern((raw) => { raw.push(['（土日）', 92, 380, 117, 388]); }));
  assert.equal(row.status, 'unknown');
  assert.match(row.detail, /^pattern-row /);
});

test('ルームチャージの表・1 人あたりの価格と書いていない表は読まない。時間帯が重なる表は、重なる時間を "?" にする', () => {
  let row = convert(GOTEMBA, editPattern((raw) => { raw.push(['ルームチャージ', 200, 125, 260, 135]); }));
  assert.deepEqual(reasonOf(row), ['unknown', 'unreadable', 'pattern-room-charge']);
  row = convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, '18:00', 268)[0] = '19:00'; })); // 昼 11:00〜19:00 と 夜 18:00〜
  // どちらの料金か書いていない時間に金額を出さない決まり。18:00〜19:00 だけを決めず、昼だけの時間・夜だけの時間はそのまま（2026-12-24。tests/v3_maneki_m2.test.mjs）
  assert.equal(row.status, 'priced');
  for (const table of row.tables) {
    assert.deepEqual(table.bands.slice(0, 3).map((band) => band.from), ['11:00', '18:00', '19:00']);
    assert.ok(table.plans.filter((plan) => table.bands[plan.band].from === '18:00').every((plan) => plan.rows.every((item) => item.prices.every((price) => price === '?'))));
  }
  row = convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, '、お一人様あたりの室料価格です')[0] = '、1部屋あたりの価格です'; }));
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'notice_unclear');
  row = convert(GOTEMBA, editPattern((raw) => {
    raw.splice(0, raw.length, ...raw.filter((token) => !['※表記は全て税込かつ', '、お一人様あたりの室料価格です'].includes(token[0])));
  }));
  assert.equal(row.status, 'unknown');
});

test('表題の注文の条件: ワンドリンクオーダー制は order_requirements（金額に足さない）、ドリンクオプション制も条件、ドリンクバーオプション制は金額 "?" の fees', () => {
  const gotemba = convert(GOTEMBA);
  assert.deepEqual(gotemba.order_requirements, [ONE_DRINK]);
  assert.equal(gotemba.fees, undefined);
  assert.deepEqual(pricesOf(tableOn(gotemba, '2026-12-01'), 0), [[350, '?']]); // 表の金額のまま

  const shinjuku = convert('mn-shinjuku-higashiguchi-store');
  assertValid(shinjuku);
  // ENG-01: 「ドリンクオプション制」は、飲み物の注文が要るか・最低額がいくらかが公式の文から決まらない。other（金額に関わらない条件）
  // にせず unknown（見方 minimum で上が開いた幅）。最低額は書かない
  assert.deepEqual(shinjuku.order_requirements, [{ code: 'unknown', text: 'ドリンクオプション制（飲み物の注文が要るか・最低額は公式の表から決まらない）' }]);
  assert.equal(shinjuku.drink_bar, '?');
  assert.equal(shinjuku.fees, undefined);

  const oizumi = convert('mn-oizumi-gakuen-store');
  assertValid(oizumi);
  assert.deepEqual(oizumi.fees, [{ code: 'other', text: 'ドリンクバーオプション制（金額は公式の表に無い）', per: 'person_visit', amount: '?' }]);
  assert.equal(oizumi.order_requirements, undefined);
});

// ---- カレンダー → 期間 ----

test('カレンダーの日付→パターンを periods に。表に無いパターン（通常）の日は "?"、カレンダーの後は calendar_end、base は "?"', () => {
  const row = convert(GOTEMBA);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.equal(row.schedule.regular.base, '?');
  assert.deepEqual(periodOn(row, TODAY), {
    from: '2026-11-29', to: '2026-11-30', table: '?', label: '通常（公式の料金表に無い）', reason: 'period_unknown',
  });
  // カレンダーの文: 12/1〜12/3 A、12/4 B、12/5 C … 12/26〜1/6 D … 1/15 B
  const cases = { '2026-12-01': ['パターンA', 350, 420], '2026-12-04': ['パターンB', 350, 500], '2026-12-05': ['パターンC', 450, 500],
    '2026-12-31': ['パターンD', 520, 730], '2027-01-15': ['パターンB', 350, 500] };
  for (const [date, [label, day, night]] of Object.entries(cases)) {
    assert.equal(periodOn(row, date).label, label, date);
    const table = tableOn(row, date);
    assert.deepEqual(table.customers, ['会員', '一般']);
    assert.deepEqual(table.bands, [{ from: '11:00', to: '18:00' }, { from: '18:00', to: '31:00' }]);
    assert.deepEqual([pricesOf(table, 0)[0][0], pricesOf(table, 1)[0][0]], [day, night], date);
  }
  const tail = row.schedule.regular.periods.at(-1);
  assert.deepEqual(tail, { from: addDays(row.notices[0].to, 1), to: null, table: '?', label: '特別料金表カレンダーの外', reason: 'calendar_end' });
  // どの表も periods から指される（カレンダーに出るパターンの表だけを作る）
  const used = new Set(row.schedule.regular.periods.map((period) => period.table).filter(Number.isInteger));
  assert.deepEqual([...used].sort(), row.tables.map((_, index) => index));
  // 告知の文は空白を残して表示できる形
  assert.match(row.notices[0].text, /^特別料金表カレンダー 日 月 火 水 木 金 土 11\/29 11\/30 12\/1 /);
  assert.equal(row.notices[0].from, '2026-11-29');
});

test('カレンダーに出ないパターンの表は作らない（指されない表は誤り）', () => {
  const shop = shopOf(GOTEMBA);
  const notice = shop.notices.find((item) => item.text.includes('特別料金表カレンダー'));
  notice.text = '特別料金表カレンダー 日 月 火 水 木 金 土 11/29 11/30 12/1 12/2 12/3 12/4 12/5 A A A A A B B';
  const row = convert(GOTEMBA, shop);
  assertValid(row);
  assert.equal(row.tables.length, 2);
  assert.deepEqual(row.schedule.regular.periods.map((period) => [period.from, period.to, period.table]), [
    ['2026-11-29', '2026-12-03', 0], ['2026-12-04', '2026-12-05', 1], ['2026-12-06', null, '?'],
  ]);
});

test('見出しの数が週の日数と合わない週は、その週の日を読めない日（"?"）にする', () => {
  // 八王子北口店: 11/29〜12/5 の 7 日に見出しが 5 つ（空の枠がどの日か文字の並びでは分からない）
  const row = convert('mn-hachioji-kitaguchi-store');
  assertValid(row);
  assert.deepEqual(periodOn(row, TODAY), {
    from: '2026-11-29', to: '2026-12-05', table: '?', label: '特別料金表カレンダー（読めない日）', reason: 'period_unknown',
  });
  assert.equal(periodOn(row, '2026-12-06').label, 'パターンC');
});

test('日曜でない日から始まるカレンダー（呉中通店）と、未実施の欄（広島流川店）', () => {
  const kure = convert('mn-kure-nakadori-store');
  assertValid(kure);
  assert.deepEqual(periodOn(kure, '2026-11-27'), { from: '2026-11-27', to: '2026-12-24', table: 0, label: 'パターンA' });
  assert.deepEqual([pricesOf(kure.tables[0], 0), pricesOf(kure.tables[0], 1)], [[[185, '?']], [[400, '?']]]);
  assert.deepEqual([pricesOf(tableOn(kure, '2026-12-25'), 0), pricesOf(tableOn(kure, '2026-12-25'), 1)], [[[230, '?']], [[450, '?']]]);

  const nagarekawa = convert('mn-hiroshima-nagarekawa-store');
  assertValid(nagarekawa);
  assert.equal(periodOn(nagarekawa, TODAY).label, 'パターンA');
  assert.deepEqual(pricesOf(tableOn(nagarekawa, TODAY), 0), [[null, '?']]); // 昼の A は「未実施」
  assert.deepEqual(pricesOf(tableOn(nagarekawa, TODAY), 1), [[500, '?']]);
});

test('カレンダーの文を読む: 週ごとに日付と見出しの数が合うときだけ。店名・見出しの無い週・途中から始まる週・年の変わり目', () => {
  const head = '特別料金表カレンダー 日 月 火 水 木 金 土';
  let result = readCalendarText(`${head} 11/29 11/30 12/1 12/2 12/3 12/4 12/5 A A A B B C C 12/6 12/7 12/8 12/9 12/10 12/11 12/12 A A A B B ※2026/11/28時点`, '2026-12-20');
  assert.equal(result.asOf, '2026-11-28');
  assert.deepEqual(result.days.slice(0, 7), ['A', 'A', 'A', 'B', 'B', 'C', 'C'].map((label, i) => ({ date: addDays('2026-11-29', i), label })));
  assert.deepEqual(result.days.slice(7).map((day) => day.label), Array(7).fill(null));

  // 題の後の店名、見出しの無い週が続く（14 日 → 見出し 7 つは後の週のもの）、最後の曜日の見出しは捨てる
  result = readCalendarText(`特別料金表カレンダー 広大前店 日 月 火 水 木 金 土 11/29 11/30 12/1 12/2 12/3 12/4 12/5 12/6 12/7 12/8 12/9 12/10 12/11 12/12 A A A A B C 通常 日 月 火 水 木 金 土`, '2026-11-30');
  assert.deepEqual(result.days.map((day) => day.label), [...Array(7).fill(null), 'A', 'A', 'A', 'A', 'B', 'C', '通常']);

  // 途中から始まる最初の週（11/28 の 1 日だけ）
  result = readCalendarText(`${head} 11/28 B 11/29 11/30 12/1 12/2 12/3 12/4 12/5 A A A A A A A`, '2026-11-30');
  assert.deepEqual(result.days.slice(0, 2), [{ date: '2026-11-28', label: 'B' }, { date: '2026-11-29', label: 'A' }]);

  // 年の変わり目（基準日の前後 60 日の年）、見出しでない語のある週は読めない日
  result = readCalendarText(`${head} 12/27 12/28 12/29 12/30 12/31 1/1 1/2 D D D D D 休 D`, '2026-12-01');
  assert.deepEqual(result.days.map((day) => day.date), ['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.deepEqual(result.days.map((day) => day.label), Array(7).fill(null));

  // 読めないもの: 日付が続かない、途中の週が 7 日でない、基準日から遠い、曜日の見出しが無い
  assert.equal(readCalendarText(`${head} 11/29 11/30 12/2 A A A`, '2026-11-30').detail, 'calendar-dates');
  assert.equal(readCalendarText(`${head} 11/29 11/30 12/1 12/2 12/3 12/4 12/5 A A A A A A A 12/6 12/7 A A 12/8 A`, '2026-11-30').detail, 'calendar-week');
  assert.equal(readCalendarText(`${head} 6/1 6/2 A A`, '2026-11-30').detail, 'calendar-dates');
  assert.equal(readCalendarText('特別料金表カレンダー 11/29 A', '2026-11-30').detail, 'calendar-head');
});

test('カレンダーを座標で読む: 曜日の列に合う日付と、その下の見出しを組にする。2 つある枠・空の枠は読めない日', () => {
  const columns = [100, 150, 200, 250, 300, 350, 400];
  const at = (text, x, y) => [text, x - 8, y - 5, x + 8, y + 5];
  const raw = [
    ['特別料金表カレンダー', 100, 35, 300, 45],
    ...['日', '月', '火', '水', '木', '金', '土'].map((text, i) => at(text, columns[i], 70)),
    ...['11/29', '11/30', '12/1', '12/2', '12/3', '12/4', '12/5'].map((text, i) => at(text, columns[i], 100)),
    ...['A', 'A', 'A', 'B', 'B', 'C', 'C'].map((text, i) => at(text, columns[i], 115)),
    at('D', columns[6], 127), // 12/5 の枠に 2 つ
    ...['12/6', '12/7', '12/8'].map((text, i) => at(text, columns[i], 150)),
    ...['A', 'B'].map((text, i) => at(text, columns[i], 165)), // 12/8 は空の枠
  ];
  const result = readCalendarTokens(raw, '2026-11-30');
  assert.deepEqual(result.days.map((day) => [day.date, day.label]), [
    ['2026-11-29', 'A'], ['2026-11-30', 'A'], ['2026-12-01', 'A'], ['2026-12-02', 'B'], ['2026-12-03', 'B'], ['2026-12-04', 'C'],
    ['2026-12-05', null], ['2026-12-06', 'A'], ['2026-12-07', 'B'], ['2026-12-08', null],
  ]);
  // 列の外の見出しがある週は、その週をまるごと読めない日にする
  const stray = readCalendarTokens([...raw, at('A', 430, 165)], '2026-11-30');
  assert.deepEqual(stray.days.slice(7).map((day) => day.label), [null, null, null]);
  // 最初の週が日曜の列から始まらないものは読まない
  const shifted = raw.map((token) => (/^\d+\/\d+$/.test(token[0]) && lineY(token) === 100 ? [token[0], token[1] + 50, token[2], token[3] + 50, token[4]] : token));
  assert.equal(readCalendarTokens(shifted.filter((token) => token[0] !== '12/5'), '2026-11-30').detail, 'calendar-week');
});

test('料金表と同じページのカレンダーは座標で読み、文字の並びで読んだものと食い違わない（下総中山店）', () => {
  const shop = shopOf('mn-shimousa-nakayama-store');
  const page = shop.tables.find((raw) => raw.some((token) => token[0] === '特別料金表カレンダー'));
  assert.ok(page);
  const reference = jstDate(shop.checked_at);
  const byTokens = readCalendarTokens(page, reference);
  const byText = readCalendarText(shop.notices.find((notice) => notice.text.includes('特別料金表カレンダー')).text, reference);
  assert.deepEqual(byTokens.days.map((day) => day.date), byText.days.map((day) => day.date));
  for (const [i, day] of byTokens.days.entries()) if (day.label !== null && byText.days[i].label !== null) assert.equal(day.label, byText.days[i].label, day.date);
  const row = convert('mn-shimousa-nakayama-store');
  assertValid(row);
  assert.equal(periodOn(row, '2026-11-29').label, 'パターンA');
  assert.equal(periodOn(row, TODAY).label, '通常（公式の料金表に無い）');
  assert.deepEqual(pricesOf(tableOn(row, '2026-11-29'), 0), [[220, '?']]);
});

// ---- 告知 → 期間 ----

test('告知の期間: 表の日付より後に始まる期間は "?"、表の日付以前から続く期間は period_no_table、日付の無い告知は period_undatable', () => {
  const withNews = (...news) => {
    const shop = shopOf(ASAKUSABASHI);
    shop.news.push(...news);
    return convert(ASAKUSABASHI, shop);
  };
  let row = withNews({ date: '2026-11-25', text: '12/29～1/3は年末年始特別料金となります' });
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.equal(row.schedule.regular.base, 0);
  assert.deepEqual(row.schedule.regular.periods, [
    { from: '2026-12-29', to: '2027-01-03', table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' },
  ]);
  assert.deepEqual(row.notices, [{ text: '12/29~1/3は年末年始特別料金となります', from: '2026-12-29', to: '2027-01-03' }]);
  assert.equal(tableOn(row, '2026-12-15'), row.tables[0]);
  assert.equal(tableOn(row, '2027-01-01'), '?');

  row = withNews({ date: '2026-11-25', text: '12/20～ 新料金になります' });
  assert.deepEqual(row.schedule.regular.periods, [
    { from: '2026-12-20', to: null, table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' },
  ]);

  row = withNews({ date: '2026-11-01', text: '11/1～12/10は特別料金です' }); // 表の PDF（11/21）は期間の中で取った
  assert.equal(row.reason, 'period_no_table');
  row = withNews({ date: '2026-11-25', text: '年末年始は特別料金です' });
  assert.equal(row.reason, 'period_undatable');
  row = withNews({ date: '2026-11-25', text: '年末年始の営業について', cut: true });
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'notice-cut']);
  row = withNews({ date: '2026-11-25', text: '特別営業時間のお知らせ', kind: 'special-hours' });
  assert.equal(row.reason, 'notice_unclear');
  // 終わった期間は無視する
  row = withNews({ date: '2026-10-01', text: '10/10～10/20は特別料金です' });
  assert.deepEqual(row.schedule.regular.periods, []);
});

test('noticeSpans: 年は、店を読んだ日に近い年と、告知の日の 30 日前以降の最初の年の両方で読む。読んだ日より前に終わった期間は返さない', () => {
  const today = dayNumber('2026-11-30');
  const days = (spans) => spans.map((span) => [fromDayNumber(span.start), Number.isFinite(span.end) ? fromDayNumber(span.end) : null]);
  // 告知の日が 2026-11-25 なら 1/5 は 2027 年
  let { undated, spans } = noticeSpans([{ text: '1/5～1/10は特別料金です', reference: dayNumber('2026-11-25') }], today);
  assert.equal(undated, null);
  assert.deepEqual([...new Set(days(spans).map(String))], ['2027-01-05,2027-01-10']);
  // 告知の日が分からないときも読んだ日以降だけ
  ({ spans } = noticeSpans([{ text: '9/1～9/5は休業します', reference: null }], today));
  assert.deepEqual(spans, []);
  // 「年末年始などの特別期間は料金が異なる場合がございます」の決まり文句は期間の語に数えない（v2 と同じ）。
  // 「年末年始は料金が異なる場合がございます」はいつのことか分からないので undated（店は period_undatable）
  ({ undated } = noticeSpans([{ text: '年末年始などの特別期間は料金が異なる場合がございます', reference: null }], today));
  assert.equal(undated, null);
  ({ undated } = noticeSpans([{ text: '年末年始は料金が異なる場合がございます', reference: null }], today));
  assert.equal(undated, '年末年始は料金が異なる場合がございます');
});

// ---- IMUTATE-02: 字間の空いた日付（「1 2月1 日」「1月1 0日」）----

// 河原町本店の 2026-12-02 の PDF の 2 ページ目（source/maneki_prices.json の notices[1] の文そのまま）。12/1〜1/11 の全日に
// 「特別平日・特別土曜・特別金曜・特別日曜」が付いた営業カレンダーで、日付の字間が空いている
const KAWARAMACHI = 'mn-kawaramachi-honten-store';
const KAWARAMACHI_CALENDAR = "月 火 水 木 金 土 日 1 2月1 日 1 2月2日 1 2月3日 1 2月4日 1 2月5日 1 2月6日 1 2月7日 1 2月8日 1 2月9日 12月1 0日 1 2月1 1 日 1 2月1 2日 1 2月1 3日 1 2月1 4日 1 2月1 5日 1 2月1 6日 1 2月1 7日 1 2月1 8日 1 2月1 9日 1 2月2 0日 1 2月2 1 日 1 2月2 2日 1 2月2 3日 1 2月2 4日 1 2月2 5日 1 2月2 6日 1 2月2 7日 1 2月2 8日 1 2月2 9日 1 2月3 0日 1 2月3 1 日 1月1 日 1月2日 1月3日 1月4日 1月5日 1月6日 1月7日 1月8日 1月9日 1月1 0日 1月1 1 日 12月営業カレンダー 特別平日 特別平日 特別土曜 特別土曜 特別土曜 特別土曜 特別土曜 特別土曜 特別土曜 特別土曜 特別平日 特別平日 特別平日 特別土曜 特別土曜 特別日曜 特別平日 特別平日 特別土曜 特別日曜 特別平日 特別平日 特別平日 特別金曜 特別金曜 特別土曜 特別日曜 特別平日 特別平日 特別平日 特別平日 特別金曜 特別土曜 特別平日 特別平日 特別平日 特別金曜 特別平日 特別平日 特別金曜 特別土曜 特別日曜";

test('IMUTATE-02: 字間の空いた日付の告知は、読んだ日をずらしても店を notice_unclear にする（12 月の日を 2 月と読み、1/10・1/11 に通常の表を出さない）', () => {
  for (const days of [0, 30, 40]) {
    const shop = shop2(KAWARAMACHI);
    shop.notices = [...shop.notices, { page: 2, table: false, text: KAWARAMACHI_CALENDAR }];
    shop.last_modified = 'Tue, 01 Dec 2026 02:24:28 GMT';
    shop.checked_at = 1796179510 + days * 86400; // 2026-12-02 の取得から 0・30・40 日（PDF は変わらない）
    const today = jstDate(shop.checked_at);
    const row = convertShop(KAWARAMACHI, shop, { today, readDate: today, looks: LOOKS2 });
    assertValid(row);
    assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], `${days} ${row.detail ?? ''}`);
    assert.match(row.detail, /^notice-date-gap /, String(days));
  }
});

test('G1-conv-06・G2-conv-05: 日付の後に空白を挟んで時刻・人数・金額・時間が続く形（「1/1 5時閉店」）は日の割れと見ない', () => {
  for (const text of ['1/1 5時閉店', '1/2 8時オープン', '12/3 1名様から', '2/1 5,000円', '12/1 3時間パック',
    '12/31 2時閉店', '1/1 5時~', '2026/1/1 5時閉店', '2026.12.3 1名様', '12/3 1人1,000円', '1/1 5分前', '12/1 3泊', '1/1 2回目', '1/1 5%OFF']) {
    assert.equal(splitDateIn(text), null, text);
  }
  // 本当の割れ（後ろに単位の字が続かない）は今までどおり当たる。どちらとも決まらない形（「~」「は」）も当たる（不明の側）
  for (const text of ['1/1 5は休業', '1/1 5~混雑', '1/1 5', '1 2/3は休業', '12/ 2 5は休業します', '2026/1/1 5は休業', '1/1 5・1/16は休業', '2/1 5,6日は休業']) {
    assert.ok(splitDateIn(text), text);
  }
});

test('r7 G2-conv-04: 「M/D 数 日」は、日の字間の割れ（12/3 1日 = 12/31 日）か日数（1/1 1日のみ）か決まらないので割れ（不明の側）', () => {
  for (const text of ['12/3 1日(水)は休業', '12/2 4日は休業', '1/1 1日のみ営業', '12/1 3日間', '2026/12/3 1日は休業', '2026.12.3 0日は短縮営業']) {
    assert.ok(splitDateIn(text), text);
  }
  // つないでも日にならない並びは、今までどおり割れと見ない（45 日・32 日は無い）。空白の無い日付も当たらない
  for (const text of ['12/4 5日間', '12/3 2日間', '12/31日(木)は休業', '12/31(木)は休業']) {
    assert.equal(splitDateIn(text), null, text);
  }
});

// 期待を変えた（IMUTATE2-01・IMUTATE2-04）: noticeSpans の splitDate は呼び出し側で使われていなかったので消し、
// 割れの判定（splitDateIn。店を止めるのは splitDateNotice）を直接確かめる。「M/D」の形の割れも止めるようにしたので、
// 前は止めないとしていた「通常1 1/17」は割れとして当たる（カレンダーの告知は splitDateNotice が見ないので、枠の語で店は止まらない。下の実データの試験）
test('IMUTATE-02・IMUTATE2-01: splitDateIn は、つなぐと月・日になる字間の空いた数字（「1 2月」「1月1 0日」「2/1 5」「1 2/15」）を返す', () => {
  for (const text of ['1 2月1 日～1 2月3日は特別料金です', '1月1 0日は特別料金です', '1月1 1 日・12日は休業します', '1 2月1日は特別料金です',
    '2/1 5~混雑緩和のため', '1 2/15~特別料金です', '12/2 5は休業します', '1 2/2 5は休業します', '2026/1 2/25は休業します', '2026/12/2 5は休業します',
    '2026.12.3 1は休業します', '12/ 2 5は休業します', '通常1 1/17 1/18']) {
    assert.ok(splitDateIn(text), text);
  }
  // つないでも月・日にならない並び（前の数は別の欄の数）は、今までどおり後ろの日付を読む
  const today = dayNumber('2026-12-02');
  assert.equal(splitDateIn('特別2 1月3日は特別料金です'), null);
  assert.deepEqual(noticeSpans([{ text: '特別2 1月3日は特別料金です', reference: null }], today).spans
    .map((span) => [fromDayNumber(span.start), fromDayNumber(span.end)]), [['2027-01-03', '2027-01-03']]);
  // 料金表の数字の並び（「5 5月~金」= 55 と 月~金）・時刻（「1 0:00」）・字間の無い日付・空白で並べた日付の列（「1/3 1/4」）・
  // つないでも月・日にならない割れ（「2/4 5」= 45 日、「1 5/3」= 15 月）は止めない
  for (const text of ['未実施 18:00 翌7:00 5 5月~金・祝前 土・日・祝', '1 0:00から営業 12月24日は特別料金', '12月24日・25日は特別料金です',
    '1/1 1/2 1/3 1/4 1/5 1/6 1/7', '12/31 1/1 1/2は休業', '2/4 5~特別料金', '1 5/3~特別料金', '室料 3 0分 1 00円']) {
    assert.equal(splitDateIn(text), null, text);
  }
});

test('IMUTATE2-01: 「M/D」の形の字間の割れ（石橋店の news「2/15~」を「2/1 5~」「1 2/15~」に変えた形）は、店を notice_unclear にする', () => {
  const ISHIBASHI = 'mn-ishibashi-store';
  // 割れていない元の文: 2/15 からの "?"（ZEROカラの保証時間の変更は読み分けない）。2/1〜2/14 は通常の表
  const base = convert(ISHIBASHI);
  assertValid(base);
  assert.equal(base.status, 'priced');
  assert.equal(periodOn(base, '2027-02-15')?.table, '?');
  assert.equal(Number.isInteger(tableOn(base, '2027-02-01')), false, '2/1 は通常の表（base）');
  for (const split of ['2/1 5~', '1 2/15~', '2/ 1 5~']) {
    const shop = shopOf(ISHIBASHI);
    shop.news[0].text = shop.news[0].text.replace('2/15~', split);
    const row = convert(ISHIBASHI, shop);
    assertValid(row);
    // 前は「2/1」の 1 日だけを "?" にして、2/15 以降に通常の金額を確定で出していた
    assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], `${split} ${row.detail ?? ''}`);
    assert.match(row.detail, /^notice-date-gap /, split);
  }
  // カレンダーの店（御殿場店）でも、カレンダーでない告知の割れは止める
  const gotemba = shopOf(GOTEMBA);
  gotemba.news = [...gotemba.news, { date: '2026-11-25', text: '1 2/24は休業します' }];
  const row = convert(GOTEMBA, gotemba);
  assertValid(row);
  assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], row.detail ?? '');
  assert.match(row.detail, /^notice-date-gap /);
});

test('IMUTATE2-01: 実データでは、カレンダーの枠の語（「通常1 1/17」）の店は notice-date-gap にならない', { skip: !haveReal && '実データが無い' }, (t) => {
  const source = JSON.parse(readFileSync(SOURCE, 'utf8'));
  const today = jstDate(Math.floor(Date.now() / 1000));
  let framed = 0;
  for (const [id, shop] of Object.entries(source.shops)) {
    const calendar = (shop.notices ?? []).filter((notice) => notice?.text?.includes('特別料金表カレンダー'));
    if (!calendar.some((notice) => splitDateIn(notice.text))) continue;
    framed += 1;
    const row = convertShop(id, shop, { today, looks: looksAsRead(source.shops, { updatedAt: source.updated_at, today }) });
    assert.doesNotMatch(row.detail ?? '', /^notice-date-gap /, id);
  }
  t.diagnostic(`カレンダーの枠の語で割れに見える店 ${framed}`);
});

// ---- 変換した日（today）に依らない（SPEC 5.8「変換した日」） ----

test('変換した日に依らない: 写した 23 店と、告知を足した店の出力は、today を 2026-11-30 から 2026-12-31 まで進めてもバイト単位で同じ', () => {
  // 表の PDF（11/21）の前から続き、読んだ日（11/28）より後の 12/5 に終わる告知（period_no_table）と、読んだ日より後の告知（"?" の期間）
  const ongoing = shopOf(ASAKUSABASHI);
  ongoing.news.push({ date: '2026-11-01', text: '11/1～12/5は特別料金です' });
  const later = shopOf(ASAKUSABASHI);
  later.news.push({ date: '2026-11-25', text: '12/10～12/12は特別料金です' });
  const text = (today) => JSON.stringify([
    convertManekiV3(structuredClone(fixture), { today }),
    convert(ASAKUSABASHI, structuredClone(ongoing), { today }),
    convert(ASAKUSABASHI, structuredClone(later), { today }),
  ]);
  const base = text(TODAY);
  const [, ongoingRow, laterRow] = JSON.parse(base);
  assert.equal(ongoingRow.reason, 'period_no_table');
  assert.deepEqual(laterRow.schedule.regular.periods.map((p) => [p.from, p.to, p.table]), [['2026-12-10', '2026-12-12', '?']]);
  const changed = [];
  for (let today = addDays(TODAY, 1); today <= '2026-12-31'; today = addDays(today, 1)) if (text(today) !== base) changed.push(today);
  assert.deepEqual(changed, [], '終わった期間も捨てず、期間が終わっても読み直すまで period_no_table のまま');
  // 期間が終わった後に読み直した記録なら、表を通常の表として読む（読んだときに終わっていた告知は期間にしない）
  const reread = structuredClone(ongoing);
  reread.checked_at = Date.UTC(2026, 11, 6, 3) / 1000;
  const row = convert(ASAKUSABASHI, reread);
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.regular.periods, []);
  assert.equal(readDateOf(reread), '2026-12-06');
});

test('変換した日に依らない: 年の無い日付は、変換する日ではなく店を読んだ日（checked_at）に近い年で読む', () => {
  const shop = shopOf(ASAKUSABASHI); // 2026-11-28 に読んだ
  shop.news.push({ date: null, text: '6/4は特別料金です' });
  // 読んだ日に近い年は 2026（もう終わっている）。変換する日が 12 月末でも 2027 年に読み替えない
  for (const today of [TODAY, '2026-12-31']) assert.deepEqual(convert(ASAKUSABASHI, shop, { today }).schedule.regular.periods, [], today);
  shop.checked_at = Date.UTC(2027, 1, 1, 3) / 1000; // 2027-02-01 に読み直せば 2027-06-04
  assert.deepEqual(convert(ASAKUSABASHI, shop).schedule.regular.periods.map((p) => [p.from, p.to]), [['2027-06-04', '2027-06-04']]);
});

test('looksAsRead: 共通の画像は、その店を読んだ日（checked_at）から SETTLED_DAYS（90 日）前より前から載っている画像だけで数える（変換する日に依らない）', () => {
  const look = 'd4f8f272b0b38cb2';
  const shopsWith = (daysBefore, checked = (i) => Date.UTC(2026, 10, 27 + (i % 4), 3) / 1000) => Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`mn-${i}`, {
      extract: EXTRACT_VERSION, checked_at: checked(i),
      pages: [{ table: false, chars: 0, paths: 2, images: 2, image_area: 0.7, look, since: checked(i) - daysBefore * 86400 }],
    }]));
  // 店ごとに読んだ日（11/27〜11/30）が違っても、それぞれ読んだ日の 90 日前から載っていれば共通、89 日前からなら共通にしない
  for (const today of [TODAY, '2026-12-31', '2027-03-01']) {
    assert.ok(looksAsRead(shopsWith(90), { today }).has(look), today);
    assert.ok(!looksAsRead(shopsWith(89), { today }).has(look), today);
  }
  // v2 の commonLooks は変換する日で数える（v2 は変えない）。30 日後に変換すれば 89 日前からの画像も共通になる
  assert.ok(commonLooks(shopsWith(89), dayNumber('2026-12-31')).has(look));
  // 読んだ日の無い店は、元データの updated_at で数える
  const noChecked = shopsWith(90, () => Date.UTC(2026, 10, 30, 3) / 1000);
  for (const shop of Object.values(noChecked)) delete shop.checked_at;
  assert.ok(looksAsRead(noChecked, { updatedAt: Date.UTC(2026, 10, 30, 3) / 1000, today: '2026-11-01' }).has(look));
  assert.ok(!looksAsRead(noChecked, { updatedAt: Date.UTC(2026, 10, 29, 3) / 1000, today: '2027-01-01' }).has(look));
});

test('実データ: 変換した日に依らない（today を 2026-11-30 と 2026-12-31 にしても全店の出力がバイト単位で同じ）', { skip: !haveReal && '実データが無い' }, () => {
  const text = readFileSync(SOURCE, 'utf8');
  const a = JSON.stringify(convertManekiV3(JSON.parse(text), { today: '2026-11-30' }));
  const b = JSON.stringify(convertManekiV3(JSON.parse(text), { today: '2026-12-31' }));
  assert.equal(a, b);
});

// ---- 店の記録 ----

test('読まない店: 画像のページ（料金表かもしれない）は unreadable の image_only、古い取り出しは not_collected、PDF の数・状態', () => {
  assert.deepEqual(reasonOf(convert('mn-omama-store')), ['unknown', 'unreadable', 'image_only (image-page)']);
  // 浅草橋東口店の 2 ページ目の画像は、多くの店に共通の広告（commonLooks）なので読む。共通でなければ読まない
  assert.equal(convert(ASAKUSABASHI).status, 'priced');
  assert.deepEqual(reasonOf(convert(ASAKUSABASHI, shopOf(ASAKUSABASHI), { looks: new Set() })), ['unknown', 'unreadable', 'image_only (image-page)']);
  const onTable = shopOf(ASAKUSABASHI);
  onTable.pages[0].image_area = 0.5;
  assert.deepEqual(reasonOf(convert(ASAKUSABASHI, onTable)), ['unknown', 'unreadable', 'image_only (image-on-table)']);

  assert.deepEqual(reasonOf(convert('mn-aqeru-maebashi-store')), ['unknown', 'not_collected', 'old-extract']);
  const several = { ...shopOf(ASAKUSABASHI), pdfs: 2 };
  assert.deepEqual(reasonOf(convert(ASAKUSABASHI, several)), ['unknown', 'unreadable', 'several-pdfs']);
  const none = { ...shopOf(ASAKUSABASHI), pdfs: 0 };
  assert.deepEqual(reasonOf(convert(ASAKUSABASHI, none)), ['unknown', 'not_collected', 'no-pdf']);
  // 表の 1 語の形が崩れた記録（文字が数・位置が文字列）は読まない
  assert.equal(convert(ASAKUSABASHI).status, 'priced');
  for (const change of [(w) => { w[0] = 123; }, (w) => { w[0] = null; }, (w) => { w[1] = '10'; }, (w) => { w.length = 4; }]) {
    const shop = structuredClone(shopOf(ASAKUSABASHI));
    change(shop.tables.find((page) => page.length)[0]);
    assert.deepEqual(reasonOf(convert(ASAKUSABASHI, shop)), ['unknown', 'not_collected', 'fields-missing tables']);
  }
  assert.deepEqual(reasonOf(convert(ASAKUSABASHI, { ...shopOf(ASAKUSABASHI), last_modified: 123 })), ['unknown', 'not_collected', 'fields-missing last_modified']);
  const closed = { ...shopOf(ASAKUSABASHI), status: 'closed' };
  assert.deepEqual(reasonOf(convert(ASAKUSABASHI, closed)), ['unknown', 'closed', 'closed']);
});

test('実際の店で、読めない理由を正しく分ける', () => {
  // 八千代台東口店（「長期お休み期間、…年末年始等料金が異なる場合がございます」）と川口領家店（夜の時間帯の欄の「(週末5:00)」）は
  // 2026-12-02 から読む（下の「断り書きの言い方違い」「時間帯の欄の閉店が遅い日」の試験）。羽村駅前店（昼と夜の時間帯が重なる表）は
  // 2026-12-24 から、重なる時間だけを "?" にして読む（tests/v3_maneki_m2.test.mjs）
  const expected = {
    'mn-takamatsu-lion-dori-store': ['period_no_table', /^notice /],
    'mn-sankitadori-2nd-store': ['notice_unclear', /^pattern-note ※時間帯はA,B,Cによって異なる/],
    'mn-kyodo-nodaidori-store': ['unreadable', /^pattern-room-charge$/],
    'mn-nagoya-nakagawa-store': ['unreadable', /^calendar-without-pattern-table$/],
    'mn-hiroshima-yokogawa-store': ['unreadable', /^pattern-unit 夜$/],
  };
  for (const [id, [reason, detail]] of Object.entries(expected)) {
    const row = convert(id);
    assertValid(row);
    assert.equal(row.status, 'unknown', id);
    assert.equal(row.reason, reason, id);
    assert.match(row.detail, detail, id);
  }
});

// ---- 古い形の表（v2 の読み方） ----

test('古い形の表: v2 の時間帯と曜日の行をそのまま表に。1ドリンク別は order_requirements、「ご利用は1時間から」は min_stay', () => {
  const row = convert(ASAKUSABASHI);
  assertValid(row);
  assert.deepEqual(row.schedule, { regular: { base: 0, periods: [] } });
  assert.equal(row.tables.length, 1);
  const table = row.tables[0];
  assert.deepEqual(table.customers, ['会員', '一般']);
  assert.deepEqual(table.bands, [{ from: '11:00', to: '18:00' }, { from: '18:00', to: '30:00' }]);
  // PDF: 昼 会員 月～金・祝前 132 / 土・日・祝 220、一般 220 / 363。夜 会員 月～木 440 / 金・祝前・土・日・祝 660、一般 660 / 935
  // v2 が「平日」にまとめた列は、公式の列の曜日（祝前を含む）で書く（ILIFE-02）
  assert.deepEqual(rowsText(table, 0), ['土日祝:sat,sun,hol:220/363', '月火水木金祝前:mon,tue,wed,thu,fri,pre_hol:132/220']);
  assert.deepEqual(rowsText(table, 1), ['金土日祝祝前:fri,sat,sun,hol,pre_hol:660/935', '月火水木:mon,tue,wed,thu:440/660']);
  assert.deepEqual(row.order_requirements, [ONE_DRINK]);
  assert.equal(row.min_stay, 60);
  assert.equal(row.fees, undefined);
});

test('一律価格は fees（1 名様・非会員）。両方に当たるときの重なりは分からないので fee_overlap は "?"', () => {
  const row = convert('mn-ayase-ekimae-store');
  assertValid(row);
  assert.deepEqual(row.fees, [
    { code: 'flat', text: '一律価格（1名様）', per: 'person_visit', amount: 330, when: { people: 1 }, applies_to: ['unit'] },
    { code: 'flat', text: '一律価格（非会員）', per: 'person_visit', amount: 330, when: { customers: ['学生', 'シニア', '一般'] }, applies_to: ['unit'] },
  ]);
  assert.equal(row.fee_overlap, '?');
  assert.deepEqual(rowsText(row.tables[0], 0), ['土日祝:sat,sun,hol:260/260', '月火水木金祝前:mon,tue,wed,thu,fri,pre_hol:170/170']); // 一般は会員の金額＋一律価格
});

test('1 名様: 公式に 1 名様の表があれば schedule.solo に完全な表、1 名様が違うとだけ書いてあれば "?"', () => {
  // 別府駅前店の表の下「※お1人様でご利用の場合は、平日は通常料金、週末は一般料金とさせていただきます」。
  // v2 は一般の欄を全曜日の 1 名様の表にする（平日の会員も一般の金額）。曜日で分かれる文は v3 では 1 名様を "?" にする
  const beppu = convert('mn-beppu-ekimae-store');
  assertValid(beppu);
  assert.deepEqual(beppu.schedule.solo, { base: '?', periods: [] });
  assert.equal(beppu.tables.length, 1);
  assert.deepEqual(rowsText(beppu.tables[0], 0), ['土日祝:sat,sun,hol:230/330', '月火水木金祝前:mon,tue,wed,thu,fri,pre_hol:180/280']);

  const ishibashi = convert('mn-ishibashi-store');
  assertValid(ishibashi);
  assert.deepEqual(ishibashi.schedule.solo, { base: '?', periods: [] });
  // 告知「2/15~…」は表の日付より後に始まる期間なので "?"（終わりが無い）
  assert.deepEqual(ishibashi.schedule.regular.periods, [
    { from: '2027-02-15', to: null, table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' },
  ]);
});

test('ILIFE-02: 古い形の表の「月～金・祝前」の列は祝前を残す（rest にしない）。祝前の日曜は 2 つの列が当たり、片方を確定にしない。v2 の既定は変えない', () => {
  const row = convert('mn-ayase-ekimae-store');
  for (const table of row.tables) for (const plan of table.plans) assert.ok(plan.rows.every((r) => !r.days.includes('rest')), plan.name);
  // 2027-01-10 は日曜で 1/11（成人の日）の前日。公式の列では「月～金・祝前」にも「土・日・祝」にも当たる
  const day = row.tables[0].plans.find((plan) => plan.band === 0);
  const hits = day.rows.filter((r) => r.days.includes('sun') || r.days.includes('pre_hol'));
  assert.equal(hits.length, 2, rowsText(row.tables[0], 0).join(' / '));
  // v2（既定）は「平日」のままで、columnDays を添えない
  const shop = shopOf('mn-ayase-ekimae-store');
  const v2 = convertManeki(shop.tables, { ...shop, notices: [], news: [] }, { today: TODAY, commonLooks: LOOKS });
  const days = [...v2.regular, ...v2.solo].flatMap((group) => group.plans.flatMap((plan) => plan.days));
  assert.ok(days.some((d) => d.day === '平日'));
  assert.ok(days.every((d) => !('columnDays' in d)));
});

// ---- 古い形の表の注記（CONVB-01・CONVB-02） ----

const CHITOSE = 'mn-chitose-hinode-store'; // 表の下「※週末お1人様でご利用の場合は、料金が異なります。」、30 分の見出しの行「※ドリンクバーのみのご案内となります。」
const GINOWAN = 'mn-ginowan-store'; // 30 分の見出しの行「※10:30~2時間以上利用される場合は3時間パックとなります。」

test('CONVB-01: 「週末お1人様でご利用の場合は、料金が異なります」（異なり）の店は 1 名様を "?" にし、通常の表の金額を 1 名様に出さない', () => {
  const footer = oldNoteSentences(shopOf(CHITOSE).tables[0]).filter((note) => note.place === 'footer').map((note) => note.text);
  assert.ok(footer.includes('週末お1人様でご利用の場合は、料金が異なります'));
  const row = convert(CHITOSE);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  // 同じ言い回しの「お1人様でご利用の場合は、料金が異なります」も同じ（松阪店）
  assert.equal(classifyOldNote('お1人様でご利用の場合は、料金が異なります', 660), 'solo');
  assert.equal(classifyOldNote('お一人様料金は平日220円週末330円', 660), 'solo');
  assert.equal(classifyOldNote('2名様~の料金となります', 660), 'solo');
  assert.equal(classifyOldNote('お1人様でご利用の場合は、料金が異なる場合がございます', 660), 'solo_hedge');
  assert.equal(classifyOldNote('お1人様料金は一般料金と同額です', 660), 'solo_general');
});

test('CONV2-04: 「1名様割増料金はございません」「お一人様あたりの価格です」「お1人様でも料金は異なりません」は 1 名様を不明にしない', () => {
  for (const text of [
    '表記は全て税込かつ、お一人様あたりの価格です', '表記は全て税込かつ、お一人様あたりの室料価格です',
    '非会員・1名様割増料金はございません', '1名様割増料金はございません', 'お1人様でご利用の場合でも、お料金は異なりません',
  ]) assert.equal(classifyOldNote(text, 660), null, text);
  // 似ているが 1 名様の料金が違う・違うかもしれない文は今までどおり
  assert.equal(classifyOldNote('お1人様でご利用の場合は、料金が異なります', 660), 'solo');
  assert.equal(classifyOldNote('非会員様はお一人様あたり30分毎+110円', 660), 'solo');
  assert.equal(classifyOldNote('1名様割増料金は330円です', 660), 'solo');
});

test('CONVB-01: 30 分の見出しの行の飲み物の文（ドリンクバーのみのご案内）は、ワンドリンク制と決めずに飲み物の条件を不明にする', () => {
  const header = oldNoteSentences(shopOf(CHITOSE).tables[0]).filter((note) => note.place === 'header').map((note) => note.text);
  assert.deepEqual(header, ['ドリンクバーのみのご案内となります']);
  const row = convert(CHITOSE);
  assert.equal(row.drink_bar, '?');
  assert.deepEqual(row.order_requirements, [{ code: 'unknown', text: '注文の条件は公式の表で確認' }]);
  // 朝うただけの飲み物の話は 30 分に掛からない
  assert.equal(classifyOldNote('朝うたはドリンクバーオーダー制です', 660), null);
  assert.equal(classifyOldNote('朝うたのみ、ドリンクバーコースとなります', 660), null);
  assert.equal(classifyOldNote('ドリンクバーコースでのご案内となります', 660), 'drink');
  assert.equal(classifyOldNote('451円(税込)以上のドリンク必須', 660), null); // common の order_min_yen と同じ
});

test('CONVB-02: 「2時間以上利用される場合は3時間パックとなります」の店は、30 分料金を積み上げた金額を出さない（notice_unclear）', () => {
  const header = oldNoteSentences(shopOf(GINOWAN).tables[0]).filter((note) => note.place === 'header').map((note) => note.text);
  assert.deepEqual(header, ['10:30~2時間以上利用される場合は3時間パックとなります']);
  const row = convert(GINOWAN);
  assertValid(row);
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'table-note 10:30~2時間以上利用される場合は3時間パックとなります']);
  // 知らない文で 30 分の料金・利用時間に関わる語があれば読まない。決まった文・載せないプランだけの話・朝の時間の話は読む
  for (const text of ['土・日・祝は7:00~12:00最大ご利用時間3時間まで', '平日は13:00まで利用可能', '料金は30分毎の料金となります',
    '土・祝前はフリータイムなし⇒「3時間パック」となります', '週末は3時間パックとなります']) {
    assert.equal(classifyOldNote(text, 660), 'unclear', text);
  }
  for (const text of ['ご利用は1時間からとなります。(延長は30分単位で可能)', '混雑時には、ご利用時間を制限させていただく場合がございます。(フリータイムを除く)',
    'その他ご不明な点は、店頭スタッフへお問い合わせください', '掲載の価格は、2026/11/26時点のものです', '3時間パック受付時間:22:59まで',
    'ZEROカラ、まふ、小中学生コース利用はいずれも2名以上となります', '週末は7:00~12:00', '月~金8:30からになります', '途中からのコース変更は原則として出来ませんのでご了承ください']) {
    assert.equal(classifyOldNote(text, 660), null, text);
  }
  // 朝の時間の話と言えるのは、始まりが 30 分の最初の帯より前で、正午までのときだけ
  assert.equal(classifyOldNote('週末は7:00~12:00', 420), 'unclear');
  assert.equal(classifyOldNote('最終受付11:59', 540), 'unclear');
  assert.equal(classifyOldNote('最終受付11:59', 720), null);
});

// ---- カレンダーの注記と、カレンダーの期間に掛かる告知（CONVB-06） ----

test('CONVB-06: カレンダーの下の知らない文が料金・休業に触れていれば読まない（文字の並び・座標の両方）。決まった文は読む', () => {
  const calendarText = (shop) => shop.notices.find((notice) => notice.text.includes('特別料金表カレンダー'));
  let shop = shopOf(GOTEMBA);
  assert.deepEqual(readCalendarText(calendarText(shop).text, '2026-11-29').notes, [
    'ご予約日ではなく、ご利用日の料金が適用されます', '2026/11/27時点の情報となります', '特別料金期間中は、各種割引やクーポンがご利用頂けない場合がございます',
  ]);
  calendarText(shop).text += ' ※12/31 は通常料金に+330円';
  let row = convert(GOTEMBA, shop);
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'calendar-note 12/31は通常料金に+330円']);

  shop = shopOf('mn-shimousa-nakayama-store');
  const page = shop.tables.find((raw) => raw.some((token) => token[0] === '特別料金表カレンダー'));
  assert.equal(readCalendarTokens(page, '2026-11-29').notes.length, 3);
  page.find((token) => token[0] === '※特別料金期間中は')[0] = '※12/31は休業';
  row = convert('mn-shimousa-nakayama-store', shop);
  assert.equal(row.reason, 'notice_unclear');
  assert.match(row.detail, /^calendar-note 12\/31は休業/);

  // 営業時間だけの話・載せないプランだけの話は料金を変えない
  assert.equal(calendarNoteTouches('金・土・祝前及び12/25~1/2の期間は24時間営業となります'), false);
  assert.equal(calendarNoteTouches('12月19日~1月11日まで、ZEROカラ室料55円を頂戴いたします'), false);
  assert.equal(calendarNoteTouches('土日と、25日~1月3日までは昼フリータイムではなく3時間パックとなります'), false);
  assert.equal(calendarNoteTouches('12月31日は臨時休業とさせていただきます'), true);
});

test('CONVB-06: カレンダーの期間に掛かる告知は捨てずに notices に残し、料金・休業の語があればその日を "?" にする', () => {
  const shop = shopOf(GOTEMBA);
  shop.news = [
    ...shop.news,
    { date: '2026-11-28', text: '12月31日は臨時休業とさせていただきます' },
    { date: '2026-11-28', text: '12月19日~1月11日まで、ZEROカラ室料55円を頂戴いたします' },
  ];
  const row = convert(GOTEMBA, shop);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.deepEqual(periodOn(row, '2026-12-31'), {
    from: '2026-12-31', to: '2026-12-31', table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown',
  });
  assert.ok(Number.isInteger(periodOn(row, '2026-12-30').table));
  assert.ok(Number.isInteger(periodOn(row, '2027-01-01').table));
  // ZEROカラの話は料金を変えないので "?" にしないが、表示には残す
  assert.ok(Number.isInteger(periodOn(row, '2026-12-20').table));
  assert.deepEqual(row.notices.find((notice) => notice.text.startsWith('12月31日')),
    { text: '12月31日は臨時休業とさせていただきます', from: '2026-12-31', to: '2026-12-31' });
  assert.ok(row.notices.some((notice) => notice.text === '12月19日~1月11日まで、ZEROカラ室料55円を頂戴いたします'));
});

// ---- 全体 ----

test('写した 23 店を書き出し、検査に通る。1 店の例外は conversion_error にして全体を止めない', () => {
  const source = { updated_at: 0, shops: structuredClone(fixture.shops) };
  const rows = convertManekiV3(source, { today: TODAY });
  assert.equal(rows.length, Object.keys(fixture.shops).length);
  for (const row of rows) assertValid(row);
  const dir = mkdtempSync(join(tmpdir(), 'v3-maneki-'));
  try {
    const path = join(dir, 'maneki.jsonl');
    writeLines(path, 'maneki', rows, { strict: true });
    const { header, rows: read } = readLines(path, { name: 'maneki' });
    assert.deepEqual(header, { format: 3, id_type: 'str', kind: 'prices', name: 'maneki', schema: 1 });
    assert.equal(read.length, rows.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const broken = { shops: { 'mn-broken-store': structuredClone(fixture.shops[GOTEMBA]) } };
  Object.defineProperty(broken.shops['mn-broken-store'], 'tables', { get() { throw new Error('boom'); } });
  const [row] = convertManekiV3(broken, { today: TODAY });
  assert.deepEqual(reasonOf(row), ['unknown', 'conversion_error', 'exception boom']);
  assert.throws(() => convertManekiV3(source, { today: '2026/11/30' }), TypeError);
});

test('pricedOn（報告の店数の数え方）: "?" の日・注意する時期・確かめた日から 60 日より先は数えない', () => {
  const options = { holidays: new Set(), today: TODAY, lastSeen: TODAY };
  const gotemba = convert(GOTEMBA);
  assert.equal(pricedOn(gotemba, TODAY, options), false); // 通常の日（表なし）
  assert.equal(pricedOn(gotemba, '2026-12-01', options), true);
  assert.equal(pricedOn(gotemba, '2027-01-30', options), false); // 60 日より先
  const old = convert(ASAKUSABASHI);
  assert.equal(pricedOn(old, '2026-12-15', options), true);
  assert.equal(pricedOn(old, '2026-12-31', options), false); // 年末年始は期間の表が無ければ数えない
  assert.equal(pricedOn(old, '2026-12-15', { ...options, lastSeen: '2026-11-01' }), false); // 確かめたのが古い
});

// ---- 実データ ----

const FIELDS = ['regular', 'solo', 'week', 'flat', 'minStay', 'alerts', 'source_rates'];
const isEmpty = (value) => value === undefined || value === null || (Array.isArray(value) && !value.length);
// scripts/convert.mjs の maneki の部分と同じ作り方（build/maneki.json の中身）
function v2Text(source, date) {
  const saved = process.env.CONVERT_DATE;
  process.env.CONVERT_DATE = date;
  try {
    const convert2 = manekiConverter(source.shops);
    const shops = {};
    for (const [id, shop] of Object.entries(source.shops)) {
      let converted;
      try {
        converted = convert2(shop);
      } catch {
        continue;
      }
      if (converted.reason || implausiblePrice(converted)) continue;
      shops[id] = { checked_at: shop.checked_at };
      for (const field of FIELDS) if (!isEmpty(converted[field])) shops[id][field] = converted[field];
    }
    return JSON.stringify({ updated_at: source.updated_at, shops });
  } finally {
    if (saved === undefined) delete process.env.CONVERT_DATE;
    else process.env.CONVERT_DATE = saved;
  }
}

test('実データ: 全店を 1 行ずつ書き、検査に通る。元データを書き換えず、v2 の出力（build/maneki.json）は変わらない', { skip: !haveReal && '実データが無い' }, () => {
  const text = readFileSync(SOURCE, 'utf8');
  const source = JSON.parse(text);
  const today = jstDate(source.updated_at);
  const before = v2Text(JSON.parse(text), today);
  const rows = convertManekiV3(source, { today });
  assert.equal(JSON.stringify(source), JSON.stringify(JSON.parse(text)), '元データを書き換えない');
  assert.equal(rows.length, Object.keys(source.shops).length);
  assert.deepEqual(rows.filter((row) => row.reason === 'conversion_error').map((row) => [row.id, row.detail]), []);
  assert.ok(rows.some((row) => row.status === 'priced'));
  const dir = mkdtempSync(join(tmpdir(), 'v3-maneki-real-'));
  try {
    const path = join(dir, 'maneki.jsonl');
    writeLines(path, 'maneki', rows, { strict: true });
    assert.equal(readLines(path, { name: 'maneki' }).rows.length, rows.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(v2Text(source, today), before, 'v3 の変換の後も v2 の出力は同じ');
  const build = readFileSync(BUILD, 'utf8');
  if (JSON.parse(build).updated_at === source.updated_at) {
    // build/maneki.json は元データと同じ日か翌日、またはこの試験を流している今日（日付が変わる前後の昨日も）に変換したもの。
    // 今日を入れるのは、元データが 2 日以上前のとき（巡回が続けて止まった・時計を先にずらして流す future-tests.yml）に、
    // 変換した日が元データの日から離れても、試験が時計だけで落ちないようにするため（変換は今日の日付で動く）
    const now = jstDate(Math.floor(Date.now() / 1000));
    const days = new Set([today, addDays(today, 1), now, addDays(now, -1)]);
    assert.ok([...days].some((date) => v2Text(source, date) === build), 'build/maneki.json とバイト単位で同じ');
  }
});

test('実データ: カレンダーを座標でも文字の並びでも読める店で、両方が見出しを読んだ日は食い違わない', { skip: !haveReal && '実データが無い' }, (t) => {
  const { shops } = JSON.parse(readFileSync(SOURCE, 'utf8'));
  let compared = 0;
  for (const [id, shop] of Object.entries(shops)) {
    const page = (shop.tables ?? []).find((raw) => raw.some((token) => token[0] === '特別料金表カレンダー'));
    const notice = (shop.notices ?? []).find((item) => item.text.includes('特別料金表カレンダー'));
    if (!page || !notice) continue;
    const reference = jstDate(shop.checked_at);
    const byTokens = readCalendarTokens(page, reference);
    const byText = readCalendarText(notice.text, reference);
    if (byTokens.reason || byText.reason) continue;
    const labels = new Map(byTokens.days.map((day) => [day.date, day.label]));
    for (const day of byText.days) {
      const other = labels.get(day.date);
      if (day.label === null || other === null || other === undefined) continue;
      assert.equal(other, day.label, `${id} ${day.date}`);
      compared += 1;
    }
  }
  t.diagnostic(`比べた日 ${compared}`);
});

// ---- 飲み物（jankara/docs/report/07-drink-display.md §5）----

test('飲み物: 1ドリンク別・ワンドリンクオーダー制は drink_bar false（最低額は common の 451 円なので min_yen を書かない）', () => {
  for (const id of [GOTEMBA, ASAKUSABASHI]) {
    const row = convert(id);
    assertValid(row);
    assert.equal(row.drink_bar, false, id);
    assert.deepEqual(row.order_requirements, [ONE_DRINK], id);
    assert.equal(row.order_requirements[0].min_yen, undefined, id);
  }
});

test('飲み物: 表題の「ワンドリンク(N円以上のドリンク)制」は min_yen N。条件の書いていない表は "?" と unknown、オプション制は "?"', () => {
  const retitle = (text) => editPattern((raw) => { tokenOf(raw, '※ワンドリンクオーダー制')[0] = text; });
  const priced = convert(GOTEMBA, retitle('※ワンドリンク(470円以上のドリンク)制'));
  assertValid(priced);
  assert.equal(priced.drink_bar, false);
  assert.deepEqual(priced.order_requirements, [{ code: 'one_drink', text: 'ワンドリンク制（470円以上のドリンクの注文が必要）', min_yen: 470 }]);

  const silent = convert(GOTEMBA, retitle(''));
  assertValid(silent);
  assert.equal(silent.drink_bar, '?');
  assert.deepEqual(silent.order_requirements, [{ code: 'unknown', text: '注文の条件は公式の表で確認' }]);

  assert.equal(convert('mn-shinjuku-higashiguchi-store').drink_bar, '?'); // ドリンクオプション制
  const oizumi = convert('mn-oizumi-gakuen-store'); // ドリンクバーオプション制（金額 "?" の fees）
  assert.equal(oizumi.drink_bar, '?');
  assert.equal(oizumi.order_requirements, undefined);
});

test('告知を上限（64 件）で黙って切らない（多すぎる店は lib の検査でその店だけ conversion_error）', () => {
  const shop = shopOf(ASAKUSABASHI);
  for (let d = 1; d <= 31; d += 1) shop.news.push({ date: '2026-11-25', text: `12/${d}は特別料金です` });
  for (let d = 1; d <= 31; d += 1) shop.news.push({ date: '2026-11-25', text: `1/${d}は特別料金です` });
  for (const d of [1, 2, 3]) shop.news.push({ date: '2026-11-25', text: `2/${d}は特別料金です` });
  const row = convert(ASAKUSABASHI, shop);
  assert.equal(row.status, 'priced', row.detail);
  assert.equal(row.notices.length, 65, '65 件のまま');
  const dir = mkdtempSync(join(tmpdir(), 'v3-maneki-notices-'));
  try {
    const out = join(dir, 'maneki.jsonl');
    const result = writeLines(out, 'maneki', [row], { log: () => {} });
    assert.deepEqual(result.replaced, [ASAKUSABASHI]);
    const [back] = readLines(out, { name: 'maneki' }).rows;
    assert.deepEqual([back.status, back.reason], ['unknown', 'conversion_error']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2026-12-02 の実データの店（tests/fixtures/v3/maneki/shops-20261202.json。18 店） ----
// 1 名様の列・1 名様のページ、パターンの表の閉店が遅い日の文、1 回利用の行、注記・告知の言い方違い。
// 公式の PDF の金額（文字の座標）と 1 つずつ照らした値を書く

const fixture2 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'maneki', 'shops-20261202.json'), 'utf8'));
const LOOKS2 = new Set(fixture2.looks);
const shop2 = (id) => structuredClone(fixture2.shops[id]);
// 変換と同じく、読んだ日は記録の日（readDateOf）
const convert2 = (id, shop = shop2(id)) => convertShop(id, shop, {
  seasonal: false,
  today: fixture2.today, readDate: readDateOf(shop, { updatedAt: fixture2.updated_at, today: fixture2.today }), looks: LOOKS2,
});
const D2 = '2026-12-07'; // 月曜
// 日付の無い断り書き（「…等料金が異なる場合がございます」）のある店は、その時期（注意する幅。12/7 も冬の幅）が不明になるので、幅の外の日で金額を見る（U-04）
const D2_CALM = '2027-02-08'; // 月曜

test('1 名様の列: 「会員」「会員(1名様利用)」の表は、会員の列を通常の表、1 名様の列を 1 名様の表にする（巣鴨店。前は same-head で読まなかった）', () => {
  const row = convert2('mn-sugamo-store');
  assertValid(row);
  assert.equal(row.status, 'priced');
  const regular = tableOn(row, D2);
  assert.deepEqual(regular.customers, ['会員']);
  assert.deepEqual(rowsText(regular, 0), ['土日祝:sat,sun,hol:380', '月火水木金祝前:mon,tue,wed,thu,fri,pre_hol:280']);
  assert.deepEqual(rowsText(regular, 1), ['金土日祝祝前:fri,sat,sun,hol,pre_hol:700', '月火水木:mon,tue,wed,thu:590']);
  const solo = tableOn(row, D2, 'solo');
  assert.deepEqual(rowsText(solo, 0), ['土日祝:sat,sun,hol:570', '月火水木金祝前:mon,tue,wed,thu,fri,pre_hol:420']);
  assert.deepEqual(rowsText(solo, 1), ['金土日祝祝前:fri,sat,sun,hol,pre_hol:1050', '月火水木:mon,tue,wed,thu:885']);
  // 「ドリンクオプション制」は飲み物の条件を決めない
  assert.deepEqual(row.order_requirements.map((item) => item.code), ['unknown']);
});

test('1 名様の列: 切れた見出し（「会員」「(1名様利用)」）・「会員(お1人様)」・「一般/おひとり様料金」も読む', () => {
  const hino = convert2('mn-hino-ekimae-store');
  assertValid(hino);
  assert.deepEqual(pricesOf(tableOn(hino, D2), 0), [[450], [350]]);
  assert.deepEqual(pricesOf(tableOn(hino, D2, 'solo'), 0), [[500], [400]]);
  assert.deepEqual(pricesOf(tableOn(hino, D2, 'solo'), 1), [[650], [550]]);
  // 「会員」「会員(お1人様)」の 1 ページ（前は 1 名様のページとみなして only-solo-table）
  const kawaramachi = convert2('mn-kawaramachi-honten-store');
  assertValid(kawaramachi);
  assert.deepEqual(pricesOf(tableOn(kawaramachi, D2), 1), [[600], [340]]);
  assert.deepEqual(pricesOf(tableOn(kawaramachi, D2, 'solo'), 0), [[540], [180]]);
  assert.deepEqual(pricesOf(tableOn(kawaramachi, D2, 'solo'), 1), [[800], [340]]);
  // 「一般/おひとり様料金」は一般と 1 名様の同じ列（1 名様の一般は表に無いので "?"）
  const itako = convert2('mn-itako-store');
  assertValid(itako);
  assert.deepEqual(pricesOf(tableOn(itako, D2_CALM), 0), [[220, 330], [143, 214]]);
  assert.deepEqual(pricesOf(tableOn(itako, D2_CALM, 'solo'), 0), [[330, '?'], [214, '?']]);
});

test('1 名様のページ: 題（ひとりカラオケ料金）や「会員(1名様利用)」の見出しのページは 1 名様の表。時間帯が通常の表と違えば 1 名様は "?"', () => {
  // 船堀駅前店: 1 名様のページの夜は翌5:00 まで、通常の表は翌8:00 まで。1 名様は "?"。
  // 1 名様のページの「非会員でご利用の場合は、料金が異なる場合がございます」で一般の列は "?"（会員の金額は出す）
  const funabori = convert2('mn-funabori-ekimae-store');
  assertValid(funabori);
  assert.equal(funabori.schedule.solo.base, '?');
  assert.deepEqual(funabori.tables[0].bands, [{ from: '08:00', to: '18:00' }, { from: '18:00', to: '32:00' }]);
  assert.deepEqual(pricesOf(tableOn(funabori, D2), 0), [[240, '?'], [200, '?']]);
  assert.deepEqual(pricesOf(tableOn(funabori, D2), 1), [[500, '?'], [400, '?']]);
  // 題が「ひとりカラオケ料金」「ひとりカラオケ」のページは 1 名様の表（前は several-tables）。この 2 店は時間帯の読み方で読まない
  assert.deepEqual(reasonOf(convert2('mn-utazu-hamakaido-store')), ['unknown', 'unreadable', 'band-overlap']);
  assert.deepEqual(reasonOf(convert2('mn-asahikawa-kaimonokoendori-store')), ['unknown', 'unreadable', 'band-note']);
  // 2 つのページのどちらが通常の表か決まらない店・知らない見出し（飲み放込み）の店は、今までどおり読まない
  assert.deepEqual(reasonOf(convert2('mn-obihiro-ekimae-store')), ['unknown', 'unreadable', 'several-tables']);
  assert.deepEqual(reasonOf(convert2('mn-shizuoka-honten-store')), ['unknown', 'unreadable', 'same-head']);
});

test('古い形の注記の言い方違い: 「組数制限」（を が無い）・「(フリータイを除く)」は決まった文。「次のページをご覧ください」は 1 名様の表があるときだけ読む', () => {
  assert.equal(classifyOldNote('混雑時には、ご利用時間・組数制限させていただく場合がございます。(フリータイムを除く)', 660), null);
  assert.equal(classifyOldNote('混雑時には、ご利用時間を制限させていただく場合がございます。(フリータイを除く)', 660), null);
  assert.equal(classifyOldNote('非会員でご利用の場合は、料金が異なる場合がございます', 660), 'non_member');
  assert.equal(classifyOldNote('お1人様でご利用の場合は、次のページをご覧ください', 660), 'solo_page');
  assert.equal(classifyOldNote('こちらはお1人様でご利用の場合の料金でございます', 660), 'solo_page');
  const naha = convert2('mn-naha-kokusaidori-store');
  assertValid(naha);
  assert.deepEqual(pricesOf(tableOn(naha, D2), 1), [[495, 715], [396, 616]]);
  // 1 名様の表が無いのに「次のページをご覧ください」とあれば、1 名様は "?"（通常の表を 1 名様に出さない）
  const shop = shop2('mn-naha-kokusaidori-store');
  shop.tables[0].push(['※お1人様でご利用の場合は、次のページをご覧ください。', 62, 816, 300, 824]);
  const row = convert2('mn-naha-kokusaidori-store', shop);
  assertValid(row);
  assert.equal(row.schedule.solo.base, '?');
});

test('告知の断り書きの言い方違い: 「長期お休み期間、ゴールデンウイーク・お盆期間・年末年始等料金が異なる場合がございます」は決まり文句。飲み放題・まふの値下げは 30 分の料金の話ではない', () => {
  const today = dayNumber('2026-12-02');
  for (const text of [
    '長期お休み期間、ゴールデンウイーク・お盆期間・年末年始等料金が異なる場合がございます。',
    '長期お休み期間、GW・お盆期間・年末年始等料金が異なる場合がございます',
    '「まふ」値下げ致しました!ZEROカラも大好評実施中♪',
  ]) assert.equal(noticeSpans([{ text, reference: null }], today).undated, null, text);
  // 30 分の料金の語があれば、まふの話でも読まない。値下げの前がプランの名前でなければ読まない。決まり文句でない期間の文も読まない
  for (const text of ['「まふ」値下げ!室料も値下げしました', '値下げ致しました!', '長期お休み期間・年末年始は特別料金となります']) {
    assert.notEqual(noticeSpans([{ text, reference: null }], today).undated, null, text);
  }
  const tsudanuma = convert2('mn-tsudanuma-kitaguchi-store');
  assertValid(tsudanuma);
  assert.deepEqual(pricesOf(tableOn(tsudanuma, D2_CALM), 1), [[360, 480], [260, 350]]);
  assert.equal(convert2('mn-shinkoiwa-ekimae-store').status, 'priced');
  // 八千代台東口店（2026-11-30 の写し）も同じ断り書き
  assert.equal(convert('mn-yachiyodai-higashiguchi-store').status, 'priced');
});

test('パターンの表: 閉店が遅い日だけの注記（どの時刻も 30 分の帯の終わり以後）は読む。金額・受付・除く・早い時刻があれば読まない', () => {
  const bands = { firstStart: 11 * 60, latestEnd: 26 * 60 };
  for (const text of [
    '※金・土のまふは翌5時まで営業',
    '※週末、26日以降は翌5時まで営業中です。(夜フリータイムは翌4時まで)',
    '※Bは翌3時まで',
    '金曜・土曜日、2026年12月27日~2027年1月3日まで翌5:00まで',
    '※A期間の月~木曜日は営業時間が翌4時までとなります',
  ]) assert.equal(laterCloseOnly(text, bands), true, text);
  for (const text of [
    '※金・土・D期間中の閉店は翌5時となります(12月31日は除く)', // 除く
    '※土日は昼の通常、FTは午前11時開始、ZEROカラ、小中学生は午前9時開始', // 開始
    '※金・土は翌5時まで営業(受付は翌4時まで)', // 受付
    '※AとCの日曜日は1時閉店', // 帯の終わり（翌2:00）より前
    '※週末は翌5時まで営業、料金は550円', // 金額
    '※週末は翌5時まで営業、深夜料金', // 料金
    '※年末は営業時間を変更します', // 時刻が無い・変更
  ]) assert.equal(laterCloseOnly(text, bands), false, text);
  // 翌4時は帯の終わり（翌5:00）より前なので読まない（明石大久保店。昼フリータイム・3時間パックの 1 回利用の行は 30 分の行ではないので読み飛ばす）
  assert.equal(laterCloseOnly('※A期間の月~木曜日は営業時間が翌4時までとなります', { firstStart: 660, latestEnd: 29 * 60 }), false);
  assert.deepEqual(reasonOf(convert2('mn-akashi-okubo-store')), ['unknown', 'notice_unclear', 'pattern-note ※A期間の月~木曜日は営業時間が翌4時までとなります']);
  // 千歳烏山店: 1 つ目の文（まふの閉店）は読み、2 つ目の文（昼の通常の開始が変わる）で止まる
  assert.deepEqual(reasonOf(convert2('mn-chitosekarasuyama-store')), ['unknown', 'notice_unclear', 'pattern-note ※土日は昼の通常、FTは午前11時開始、ZEROカラ、小中学生は午前9時開始']);
  assert.deepEqual(reasonOf(convert2('mn-hiroshima-yagi-store')), ['unknown', 'notice_unclear', 'pattern-note ※金・土・D期間中の閉店は翌5時となります(12月31日は除く)']);
});

test('パターンの表: 時間帯の欄の「(週末6:00)」は帯の終わり以後なら読む（帯は表の時刻のまま）。前なら読まない', () => {
  const moroyama = convert2('mn-moroyama-store');
  assertValid(moroyama);
  assert.equal(moroyama.status, 'priced');
  const b = tableOn(moroyama, '2026-12-21'); // パターンB
  assert.deepEqual(b.bands, [{ from: '11:00', to: '18:00' }, { from: '18:00', to: '24:00' }]);
  assert.deepEqual([pricesOf(b, 0), pricesOf(b, 1)], [[[399, '?']], [[599, '?']]]);
  const c = tableOn(moroyama, '2026-12-25'); // パターンC
  assert.deepEqual([pricesOf(c, 0), pricesOf(c, 1)], [[[499, '?']], [[699, '?']]]);
  // 2026-11-30 の写しの川口領家店（夜 18:00～2:00 (週末5:00)）
  const ryoke = convert('mn-kawaguchi-ryoke-store');
  assertValid(ryoke);
  assert.equal(ryoke.status, 'priced');
  // 帯の終わり（2:00）より前の時刻なら、帯の中の金額が変わるかもしれないので読まない
  const shop = shopOf('mn-kawaguchi-ryoke-store');
  for (const token of shop.tables[0]) if (token[0] === '（週末5:00）') token[0] = '（週末1:00）';
  assert.deepEqual(reasonOf(convert('mn-kawaguchi-ryoke-store', shop)), ['unknown', 'notice_unclear', 'pattern-row-note 夜 (週末1:00)']);
});

test('MK-01: 時間帯の欄の「(週末h:mm)」を通すのは、夜の行（最後の帯）の終わりの時刻に付いたものだけ。昼の行・始まりの時刻の横は読まない', () => {
  const moroyama = (edit) => {
    const shop = shop2('mn-moroyama-store');
    edit(shop.tables[0]);
    return convert2('mn-moroyama-store', shop);
  };
  // 昼の行の終わり（18:00）の右の「（週末20:00）」（夜の行の「0:00（週末6:00）」と同じ並び）: 週末は昼の料金が 20 時までとも読め、
  // 夜の帯と重なる
  let row = moroyama((raw) => {
    const end = raw.find((t) => t[0] === '18:00' && t[2] === 262.8);
    end[1] = 134.8;
    end[3] = 153;
    raw.push(['（週末20:00）', 158.2, 262.1, 198.6, 269.3]);
  });
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-row-note 昼 (週末20:00)']);
  // 夜の行の始まり（18:00）のすぐ下の「（週末17:00）」: 週末は夜が 17 時からとも読める（前は 1440 分を足して閉店とみなし通していた）
  row = moroyama((raw) => { raw.push(['（週末17:00）', 158.2, 351, 198.6, 358.2]); });
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-row-note 夜 (週末17:00) (週末6:00)']); // 行の語を全部並べる
  // 今のデータの「（週末6:00）」を夜の行の始まりのすぐ下へ動かしたもの
  row = moroyama((raw) => {
    const token = raw.find((t) => t[0] === '（週末6:00）');
    token[2] = 351;
    token[4] = 358.2;
  });
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-row-note 夜 (週末6:00)']);
  // 終わりの時刻の横でも、翌日の正午より後（「（週末17:00）」に 1440 分を足した翌 17 時）は閉店の時刻ではない
  row = moroyama((raw) => { raw.find((t) => t[0] === '（週末6:00）')[0] = '（週末17:00）'; });
  assert.deepEqual(reasonOf(row), ['unknown', 'notice_unclear', 'pattern-row-note 夜 (週末17:00)']);
  // 今のデータのまま（夜の行の終わり 0:00 の横）は読む
  assert.equal(convert2('mn-moroyama-store').status, 'priced');
});

test('MK-03: laterCloseOnly は開店が早まる文（「※土日は10時から営業」）を通さない。閉店が遅い日の文だけ', () => {
  const bands = { firstStart: 11 * 60, latestEnd: 26 * 60 };
  for (const text of ['※土日は10時から営業', '※土日は10:00より営業', '※週末は9時~営業', '※土日祝は10時からの営業となります']) {
    assert.equal(laterCloseOnly(text, bands), false, text);
  }
  // 閉店が遅い日の文は今までどおり（日付の「26日から」・「以降」は時刻ではない）
  for (const text of ['※週末、26日以降は翌5時まで営業中です。(夜フリータイムは翌4時まで)', '※26日から翌5時まで営業', '※Bは翌3時まで']) {
    assert.equal(laterCloseOnly(text, bands), true, text);
  }
});

test('パターンの表の注記の言い方違い: 「1名様あたりの室料価格」「非会員の方、1名様でのご利用の場合は…」「一人カラオケ料金は別途」は 1 名様を "?" にして読む', () => {
  const okayama = convert2('mn-okayama-okuda-store');
  assertValid(okayama);
  assert.equal(okayama.status, 'priced');
  assert.equal(okayama.schedule.solo.base, '?');
  const a = tableOn(okayama, '2026-12-07'); // パターンA
  assert.deepEqual([pricesOf(a, 0), pricesOf(a, 1)], [[[132, '?']], [[264, '?']]]);
  // 宇部店: 「※12月19日～1月11日までZEROカラご利用の場合は週末料金でのご案内、」で止まる（「週末料金」と日付のある、決まった文に無い注記）
  assert.deepEqual(reasonOf(convert2('mn-ube-store')).slice(0, 2), ['unknown', 'notice_unclear']);
  assert.match(convert2('mn-ube-store').detail, /^pattern-note ※12月19日~1月11日までZEROカラご利用の場合は週末料金でのご案内/);
  // その文が無い写しなら、「※一人カラオケ料金は別途発生致します。」は読み、次の「ドリンクバーオーダー制(680円)」で止まる
  const ube = shop2('mn-ube-store');
  const line = ube.tables.flat().find((token) => token[0].includes('週末料金でのご案内'));
  ube.tables = ube.tables.map((page) => page.filter((token) => Math.abs(token[4] - line[4]) > 6));
  assert.match(convert2('mn-ube-store', ube).detail, /ドリンクバーオーダー制\(680円\)/);
});

test('1 名様のページ: 「お1人様でご利用の場合は、次のページをご覧ください」「こちらはお1人様でご利用の場合の料金」の店は、1 名様のページ（会員(1人カラオケ)・一般(一人カラオケ)）を 1 名様の表にする', () => {
  // PDF の名前が「2026年末年始料金」なので、そのままでは通常の料金として使わない（v3_maneki_au.test.mjs）。1 名様のページの読み方は、名前だけを変えた写しで確かめる
  assert.equal(convert2('mn-nishitetsuohashi-higashiguchi-store').reason, 'period_undatable');
  const shop = shop2('mn-nishitetsuohashi-higashiguchi-store');
  shop.pdf = 'https://example.invalid/120118.pdf';
  const row = convert2('mn-nishitetsuohashi-higashiguchi-store', shop);
  assertValid(row);
  assert.equal(row.schedule.solo.base, 1);
  assert.deepEqual(pricesOf(tableOn(row, D2), 0), [[280, 420], [100, 150]]);
  assert.deepEqual(pricesOf(tableOn(row, D2, 'solo'), 0), [[300, 420], [100, 150]]);
  assert.deepEqual(pricesOf(tableOn(row, D2, 'solo'), 1), [[450, 675], [220, 330]]);
});

test('1 名様の注記は行ごとに並べ直した文でも見る: 文字の描かれる順が逆でも「お1人様でご利用の場合は、料金が異なる場合がございます」の店の 1 名様は "?"', () => {
  // v2 の soloDiffers は描かれた順につないだ文で探すので、順が逆だと見つけられない（v3 は注記の文で補う）
  const shop = shop2('mn-tsudanuma-kitaguchi-store');
  shop.tables = shop.tables.map((raw) => [...raw].reverse());
  const row = convert2('mn-tsudanuma-kitaguchi-store', shop);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.equal(row.schedule.solo.base, '?');
  assert.deepEqual(pricesOf(tableOn(row, D2_CALM), 1), [[360, 480], [260, 350]]);
});

// ---- 段階 A（2026-12-10）: 読み方の追加 ----
// 注記は文言の完全一致（部分一致・正規表現では通さない）。見出しの行の下半分に紛れた時刻は、載せないプラン（朝うたなど）の行の
// 2 つの時刻の最初のときだけ読む。通る例と、似ているが通さない例を対にする。

const clipOf = (raw, text, y) => tokenOf(raw, text, y);
const addNote = (text) => editPattern((raw) => { raw.push([text, 76, 725, 400, 735]); });
const sameRowAsGotemba = (row) => assert.deepEqual(row, convert(GOTEMBA)); // 30 分の料金・期間・注文の条件が 1 つも変わらない
const moveClock = (raw, centerY, left = 154, right = 184) => {
  const token = clipOf(raw, '7:00', 171);
  token[1] = left;
  token[2] = centerY - 5;
  token[3] = right;
  token[4] = centerY + 5;
};

// 通す注記（本文の「。」は付いても付かなくてもよい）と、立てる印。EXACT_NOTES と同じ表（一覧を試験に写して、足し引きに気づく）
const PASSED_NOTES = [
  ['※非会員の方※非会員の方、お一人様の場合料金が異なる場合がございます', ['nonMemberSolo']],
  ['※非会員の方の場合、料金が異なります', ['nonMember']],
  ['※お一人様の場合料金が異なる場合がございます', ['soloDiffers']],
  ['※混雑時には、ご利用を制限させて頂く場合がございます', []],
  ['※パック・フリータイムは全日程で先着組数制限がございます', []],
  ['※朝うたの受付時間は11:59締め切りです', []],
];

test('段階 A: 言い換えの注記は文言の完全一致で読む（本文の「。」は付いても付かなくてもよい）。立てる印は決めたとおり', () => {
  for (const [text, flags] of PASSED_NOTES) {
    for (const written of [text, `${text}。`]) {
      const shop = addNote(written);
      const read = readPatternTable(patternPageOf(shop));
      assert.equal(read.reason, undefined, written);
      assert.deepEqual([...read.flags].sort(), [...new Set(['nonMemberSolo', ...flags])].sort(), written); // 御殿場店の「非会員の方、お一人様の場合…」が元からある
      const row = convert(GOTEMBA, shop);
      assertValid(row);
      assert.equal(row.status, 'priced', written);
      assert.deepEqual(row.tables, convert(GOTEMBA).tables, written); // 30 分の金額は注記の有無で変わらない
    }
  }
});

test('段階 A: 「2名様以上のご利用で」付きの 1 人あたりの価格の注記は、1 名様を "?" にする。「お一人様の場合料金が異なる」も 1 名様は "?"', () => {
  const withoutNonMember = (raw) => {
    const kept = raw.filter((token) => lineY(token) < 700 || !['※非会員の方', '、お一人様の場合料金が異なります', '。'].includes(token[0]));
    raw.splice(0, raw.length, ...kept);
  };
  const group = editPattern((raw) => {
    withoutNonMember(raw);
    tokenOf(raw, '、お一人様あたりの室料価格です')[0] = '、2名様以上のご利用でお一人様あたりの室料価格です';
  });
  assert.deepEqual([...readPatternTable(patternPageOf(group)).flags].sort(), ['soloDiffers']);
  let row = convert(GOTEMBA, group);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  assert.deepEqual(pricesOf(tableOn(row, '2026-12-01'), 0), [[350, '?']]);

  const solo = editPattern((raw) => {
    withoutNonMember(raw);
    raw.push(['※お一人様の場合料金が異なる場合がございます。', 76, 725, 400, 735]);
  });
  row = convert(GOTEMBA, solo);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  // 1 名様の注記が無ければ（今までと同じ）1 名様の表は作らない
  const none = editPattern(withoutNonMember);
  assert.equal(convert(GOTEMBA, none).schedule.solo, undefined);
});

test('段階 A: 似ているが通さない注記（料金・期間・特別料金・値上げ・別のプランの話や、言い回しの違い）は notice_unclear', () => {
  const notPassed = [
    '※混雑時には、ご利用を制限させて頂く場合がございます。12月31日は料金が異なります',
    '※混雑時には、ご利用を制限させて頂く場合がございます(年末年始)',
    '※混雑時には、ご利用を制限させて頂きます',
    '※特別料金期間中は、各種割引やクーポンがご利用頂けない場合がございます',
    '※パック・フリータイムは全日程で先着組数制限がございます。12/31は料金が変わります',
    '※パック・フリータイムは全日程で先着組数制限がございます。昼通常は値上げ',
    '※朝うたの受付時間は11:30締め切りです',
    '※朝うたの受付時間は11:59締め切りです。昼通常の受付は11:00からです',
    '※土曜日・C料金のまふは変更になる場合がございます',
    '※土曜日・C料金のまふは変更になる場合がございます。ご了承ください', // 曜日と料金の区分で変わると言う文は、主語がまふでも通さない
    '※土曜日・C料金のまふは変更になる場合がございます。ご了承ください。',
    '※土曜日・C料金の昼通常は変更になる場合がございます。ご了承ください',
    '※土曜日・C料金のまふは値上げになります。ご了承ください',
    '※非会員の方の場合、料金が異なります。12月19日から値上げ',
    '※非会員の方の場合、料金が10%増しです',
    '※お一人様の場合料金が異なる場合がございます。12月31日は2倍',
    '※お一人様の場合料金が2倍になります',
    '※非会員の方※非会員の方、お一人様の場合料金が異なる場合がございます。12/31は別料金',
  ];
  for (const text of notPassed) {
    const row = convert(GOTEMBA, addNote(text));
    assert.deepEqual([row.status, row.reason, row.detail?.split(' ')[0]], ['unknown', 'notice_unclear', 'pattern-note'], text);
  }
  // 「2名様以上のご利用で」付きの注記も、続きの文があれば通さない
  const row = convert(GOTEMBA, editPattern((raw) => {
    tokenOf(raw, '、お一人様あたりの室料価格です')[0] = '、2名様以上のご利用でお一人様あたりの室料価格です。12月は値上げ';
  }));
  assert.deepEqual([row.status, row.reason, row.detail?.split(' ')[0]], ['unknown', 'notice_unclear', 'pattern-note']);
});

test('段階 A: 見出しの行の下半分に紛れた朝うたの開始時刻は、載せないプランの行の 2 つの時刻の最初のときだけ読む。30 分の料金・期間は変わらない', () => {
  // 御殿場店の「7:00」（朝うたの開始時刻）を見出しの行（中心 151）の 11 下へ。前は pattern-header-extra
  const row = convert(GOTEMBA, editPattern((raw) => moveClock(raw, 162)));
  assertValid(row);
  assert.equal(row.status, 'priced');
  sameRowAsGotemba(row);
  assert.deepEqual(readPatternTable(patternPageOf(editPattern((raw) => moveClock(raw, 162)))).rows.map((item) => [item.group, item.window, item.cells]),
    readPatternTable(patternPageOf(shopOf(GOTEMBA))).rows.map((item) => [item.group, item.window, item.cells]));
  // 12 に近い高さ（見出しの行に入る限界）でも同じ
  sameRowAsGotemba(convert(GOTEMBA, editPattern((raw) => moveClock(raw, 163))));
});

test('段階 A: 見出しの時刻でも通さない形: 見出しの行の中心に近い（4 以内）・時間帯の欄の外（金額の列）・時刻が 3 つ・昼通常の行・知らない行は pattern-header-extra のまま', () => {
  const extra = ['unknown', 'unreadable', 'pattern-header-extra'];
  // 見出しの行の中心に近い（見出しの語かもしれない。「時間帯」の上に重なると見出しも読めない）
  const near = convert(GOTEMBA, editPattern((raw) => moveClock(raw, 154)));
  assert.deepEqual([near.status, near.reason, near.detail?.startsWith('pattern-header')], ['unknown', 'unreadable', true]);
  const apart = convert(GOTEMBA, editPattern((raw) => moveClock(raw, 154, 230, 258))); // 「時間帯」と重ならない位置（料金体系の欄）
  assert.deepEqual(reasonOf(apart), extra);
  // 時間帯の欄の外（A の列の金額の上）。列の見出しや金額の対応を変えうる
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => moveClock(raw, 162, 290, 320)))), extra);
  // その行の時刻が 3 つ（最初の時刻が決まらない）
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { moveClock(raw, 162); raw.push(['9:00', 154, 195, 184, 205]); }))), extra);
  // 時刻が行の 2 つめより後（朝うたの行の 2 つの時刻の最初でない）: 12:00 のほうを見出しの行へ
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { const clock = clipOf(raw, '12:00', 210); clock[2] = 157; clock[4] = 167; }))), extra);
  // その行が昼通常（帯の始まりが変わる話）
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { moveClock(raw, 162); clipOf(raw, '朝うた', 190)[0] = '昼通常'; }))), extra);
  // その行が知らない名前（載せないプランと分からない）
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { moveClock(raw, 162); clipOf(raw, '朝うた', 190)[0] = 'おかしバー'; }))), extra);
  // 見出しの行の時刻でない語（見出しの行の下半分の「※平日は」など）は今までどおり読まない
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { raw.push(['※平日は', 154, 157, 184, 167]); }))), extra);
});

test('段階 A: 行の名前「昼通常(30分毎)」「昼通常30分毎」と単位「30分毎」「毎」は読む。ほかの分数・名前は読まない', () => {
  for (const name of ['(30分毎)', '30分毎']) {
    const row = convert(GOTEMBA, editPattern((raw) => { raw.push([name, 92, 262, 127, 271]); })); // 「昼」「通常」の下
    assertValid(row);
    assert.equal(row.status, 'priced', name);
    sameRowAsGotemba(row);
  }
  for (const name of ['(30分)', '(15分毎)', '(60分毎)', '30分間']) {
    const row = convert(GOTEMBA, editPattern((raw) => { raw.push([name, 92, 262, 127, 271]); }));
    assert.deepEqual(reasonOf(row), ['unknown', 'unreadable', `pattern-row 昼通常${name}`], name);
  }
  // 単位: 「30分」＋「毎」、「30分毎」の 1 語
  sameRowAsGotemba(convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, 'ごと', 256)[0] = '毎'; })));
  sameRowAsGotemba(convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, '30分', 238)[0] = '30分毎'; tokenOf(raw, 'ごと', 256)[0] = ''; })));
  // 別の分数・単位は読まない（30 分の料金かどうか決まらない）
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, 'ごと', 256)[0] = '15分毎'; }))), ['unknown', 'unreadable', 'pattern-unit 昼']);
  assert.deepEqual(reasonOf(convert(GOTEMBA, editPattern((raw) => { tokenOf(raw, '30分', 238)[0] = '60分毎'; tokenOf(raw, 'ごと', 256)[0] = ''; }))), ['unknown', 'unreadable', 'pattern-unit 昼']);
});

test('段階 A: 表題の「(会員様)」は読む（金額は会員の金額。一般は "?"）。「(会員様限定)」「(非会員様)」などは通さない', () => {
  const row = convert(GOTEMBA, editPattern((raw) => { raw.push(['(会員様)', 182, 125, 230, 135]); }));
  assertValid(row);
  assert.equal(row.status, 'priced');
  sameRowAsGotemba(row);
  for (const title of ['(会員様限定)', '(非会員様)', '(会員様2名様以上)', '(会員様向け料金)']) {
    const bad = convert(GOTEMBA, editPattern((raw) => { raw.push([title, 182, 125, 330, 135]); }));
    assert.deepEqual([bad.status, bad.reason, bad.detail?.split(' ')[0]], ['unknown', 'notice_unclear', 'pattern-title'], title);
  }
});

// 2026-12-10 の実データの 19 店（tests/fixtures/v3/maneki/shops-20261210.json）のうち、表の全セルを確かめる 17 店（残る 2 店は上の試験）。公式の PDF の文字・座標から、変換とは別の組み立て方
// （scratchpad の xcheck.py。行は「昼」「夜」の名前から、時刻は行の金額の高さに近い 2 つから）で作った区分 × 時間帯 × 会員の金額と、
// 全セルが一致した値。第 2 の欄は 1 名様（'?' は注記があり "?"、'-' は 1 名様の欄を作らない）
const fixture3 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'maneki', 'shops-20261210.json'), 'utf8'));
// 営業時間を行に入れて読む店（2026-12-24）と、読める形でも金額を出さないと決めた店（2026-12-10）
test('段階 A: 営業時間を時刻つきで書いた店は行の hours に入れて読み、まふが変わると言う注記の店は金額を出さない', () => {
  const convert = (id, change = (shop) => shop) => {
    const shop = change(structuredClone(fixture3.shops[id]));
    return convertShop(id, shop, {
      today: fixture3.today, readDate: readDateOf(shop, { updatedAt: fixture3.updated_at, today: fixture3.today }), looks: new Set(fixture3.looks),
    });
  };
  // 千葉中央店: カレンダーの下に「営業時間 平日:14時~翌5時 …」。表の昼の帯は 11:00 からなので、
  // 営業していない時間に金額が付かないように、営業時間を行に入れる（2026-12-24 から。それまでは不明にしていた。詳しい試験は v3_maneki_a.test.mjs）
  const chiba = convert('mn-chiba-chuo-store');
  assertValid(chiba);
  assert.equal(chiba.status, 'priced');
  assert.deepEqual([chiba.hours.week.mon, chiba.hours.week.sat, chiba.hours.week.hol], [['14:00', '29:00'], ['11:00', '29:00'], '?']);
  // 水戸南口店: 「※土曜日・C料金のまふは変更になる場合がございます。ご了承ください。」
  const mito = convert('mn-mito-minamiguchi-store');
  assert.equal(mito.status, 'unknown');
  assert.equal(mito.reason, 'notice_unclear');
  assert.match(mito.detail, /まふは変更/);
});

const STAGE_A = [
  ['mn-asahi-store', '?', { A: [['12:00', '18:00', 135], ['18:00', '29:00', 425]], B: [['12:00', '18:00', 135], ['18:00', '29:00', 445]], C: [['12:00', '18:00', 305], ['18:00', '29:00', 445]], D: [['12:00', '18:00', 355], ['18:00', '29:00', 515]] }],
  ['mn-chiba-ekimae-2nd-store', '?', { A: [['11:00', '18:00', 220], ['18:00', '31:00', 440]], B: [['11:00', '18:00', 320], ['18:00', '31:00', 660]], C: [['11:00', '18:00', 390], ['18:00', '31:00', 700]], D: [['11:00', '18:00', 440], ['18:00', '31:00', 660]], E: [['11:00', '18:00', 440], ['18:00', '31:00', 700]], F: [['11:00', '18:00', 550], ['18:00', '31:00', 800]], G: [['11:00', '18:00', 550], ['18:00', '31:00', 800]] }],
  ['mn-chiba-ekimae-store', '?', { A: [['11:00', '18:00', 220], ['18:00', '31:00', 440]], B: [['11:00', '18:00', 320], ['18:00', '31:00', 660]], C: [['11:00', '18:00', 390], ['18:00', '31:00', 700]], D: [['11:00', '18:00', 440], ['18:00', '31:00', 660]], E: [['11:00', '18:00', 440], ['18:00', '31:00', 700]], F: [['11:00', '18:00', 550], ['18:00', '31:00', 800]], G: [['11:00', '18:00', 550], ['18:00', '31:00', 800]] }],
  ['mn-fujioka-store', '?', { A: [['11:00', '18:00', 270], ['18:00', '29:00', 370]], B: [['11:00', '18:00', 270], ['18:00', '29:00', 400]], C: [['11:00', '18:00', 300], ['18:00', '29:00', 400]], D: [['11:00', '18:00', 300], ['18:00', '29:00', 400]], E: [['11:00', '18:00', 300], ['18:00', '29:00', 400]], F: [['11:00', '18:00', 350], ['18:00', '29:00', 500]] }],
  ['mn-hachinohe-shiroshita-store', '?', { A: [['11:00', '18:00', 198], ['18:00', '31:00', 297]], B: [['11:00', '18:00', 198], ['18:00', '31:00', 385]], C: [['11:00', '18:00', 385], ['18:00', '31:00', 495]], D: [['11:00', '18:00', 440], ['18:00', '31:00', 550]] }],
  ['mn-inagekaigan-store', '?', { A: [['11:00', '18:00', 240], ['18:00', '29:00', 380]], B: [['11:00', '18:00', 270], ['18:00', '29:00', 430]], C: [['11:00', '18:00', 320], ['18:00', '29:00', 480]] }],
  ['mn-kashima-kyucyu-store', '?', { A: [['11:00', '18:00', 165], ['18:00', '31:00', 275]], B: [['11:00', '18:00', 220], ['18:00', '31:00', 385]], C: [['11:00', '18:00', 275], ['18:00', '31:00', 440]] }],
  ['mn-kintetsu-yokkaichi-store', '?', { A: [['11:00', '18:00', 250], ['18:00', '31:00', 605]], B: [['11:00', '18:00', 250], ['18:00', '31:00', 605]], C: [['11:00', '18:00', 250], ['18:00', '31:00', 605]], D: [['11:00', '18:00', 350], ['18:00', '31:00', 770]] }],
  ['mn-kisarazu-store', '?', { A: [['11:00', '18:00', 220], ['18:00', '29:00', 330]], B: [['11:00', '18:00', 280], ['18:00', '29:00', 380]], C: [['11:00', '18:00', 330], ['18:00', '29:00', 450]], D: [['11:00', '18:00', 380], ['18:00', '29:00', 600]] }],
  ['mn-koenji-minamiguchi-store', '?', { A: [['12:00', '18:00', 297], ['18:00', '31:00', 451]], B: [['12:00', '18:00', 297], ['18:00', '31:00', 550]], C: [['12:00', '18:00', 385], ['18:00', '31:00', 550]], D: [['12:00', '18:00', 440], ['18:00', '31:00', 605]] }],
  ['mn-minamirinkan-store', '?', { A: [['11:00', '18:00', 180], ['18:00', '31:00', 480]], B: [['11:00', '18:00', 230], ['18:00', '31:00', 480]], C: [['11:00', '18:00', 250], ['18:00', '31:00', 530]], D: [['11:00', '18:00', 330], ['18:00', '31:00', 580]] }],
  ['mn-nishikawaguchi-nishiguchi-store', '?', { A: [['11:00', '18:00', 220], ['18:00', '31:00', 385]], B: [['11:00', '18:00', 385], ['18:00', '31:00', 550]], C: [['11:00', '18:00', 550], ['18:00', '31:00', 770]] }],
  ['mn-takasakieki-nishiguchi-1st-store', '?', { A: [['11:00', '18:00', 350], ['18:00', '30:00', 450]], B: [['11:00', '18:00', 350], ['18:00', '30:00', 600]], C: [['11:00', '18:00', 350], ['18:00', '30:00', 700]], D: [['11:00', '18:00', 400], ['18:00', '30:00', 700]], E: [['11:00', '18:00', 500], ['18:00', '30:00', 700]], F: [['11:00', '18:00', 600], ['18:00', '30:00', 850]] }],
  ['mn-takasakieki-nishiguchi-2nd-store', '?', { A: [['11:00', '18:00', 350], ['18:00', '33:00', 450]], B: [['11:00', '18:00', 350], ['18:00', '33:00', 600]], C: [['11:00', '18:00', 350], ['18:00', '33:00', 700]], D: [['11:00', '18:00', 400], ['18:00', '33:00', 700]], E: [['11:00', '18:00', 500], ['18:00', '33:00', 700]], F: [['11:00', '18:00', 600], ['18:00', '33:00', 850]] }],
  ['mn-utsunomiya-odori-store', '?', { A: [['11:00', '18:00', 200], ['18:00', '30:00', 400]], B: [['11:00', '18:00', 200], ['18:00', '30:00', 520]], C: [['11:00', '18:00', 350], ['18:00', '30:00', 550]], D: [['11:00', '18:00', 300], ['18:00', '30:00', 520]], E: [['11:00', '18:00', 340], ['18:00', '30:00', 750]] }],
  ['mn-yotsuya-3chome-store', '-', { A: [['11:00', '18:00', 275], ['18:00', '31:00', 693]], B: [['11:00', '18:00', 330], ['18:00', '31:00', 770]], C: [['11:00', '18:00', 330], ['18:00', '31:00', 880]], D: [['11:00', '18:00', 330], ['18:00', '31:00', 990]] }],
  ['mn-yotsuya-shinmichidori-store', '-', { A: [['11:00', '18:00', 275], ['18:00', '31:00', 693]], B: [['11:00', '18:00', 330], ['18:00', '31:00', 900]], C: [['11:00', '18:00', 330], ['18:00', '31:00', 900]], D: [['11:00', '18:00', 330], ['18:00', '31:00', 990]] }],
];

test('段階 A の実データ 17 店（朝うたの時刻 7 店・注記の言い方違い 9 店・題 1 店）: 金額あり。区分 × 時間帯 × 会員の金額が、別の組み立ての突き合わせと全セル一致し、一般は "?"', () => {
  assert.equal(STAGE_A.length, 17);
  for (const [id, solo, expected] of STAGE_A) {
    const shop = structuredClone(fixture3.shops[id]);
    const row = convertShop(id, shop, {
      today: fixture3.today, readDate: readDateOf(shop, { updatedAt: fixture3.updated_at, today: fixture3.today }), looks: new Set(fixture3.looks),
    });
    assertValid(row);
    assert.equal(row.status, 'priced', id);
    assert.equal(row.schedule.solo?.base ?? '-', solo, id);
    for (const [label, plans] of Object.entries(expected)) {
      const tablesOf = new Set(row.schedule.regular.periods.filter((period) => period.label === `パターン${label}`).map((period) => period.table));
      assert.equal(tablesOf.size, 1, `${id} ${label}`);
      const [index] = tablesOf;
      assert.ok(Number.isInteger(index), `${id} ${label}`);
      const table = row.tables[index];
      assert.deepEqual(table.customers, ['会員', '一般'], id);
      assert.deepEqual(table.plans.map((plan) => [table.bands[plan.band].from, table.bands[plan.band].to, plan.rows[0].prices[0], plan.rows[0].prices[1], plan.unit]),
        plans.map(([from, to, price]) => [from, to, price, '?', 30]), `${id} ${label}`);
    }
  }
});

// ---- 日付の無い断り書きの時期を注意する幅にする（U-04）。HEDGES に当たる文は読まずに飛ばすが、base が番号の店には幅を足す ----

const HEDGE_TEXT = '長期お休み期間、ゴールデンウイーク・お盆期間・年末年始等料金が異なる場合がございます';
const withHedge = (text, id = ASAKUSABASHI, extra = {}) => {
  const shop = shopOf(id);
  shop.news.push({ date: '2026-11-25', text, ...extra });
  return convert(id, shop);
};

test('注意する幅: base が番号の店に「…等料金が異なる場合がございます」が付けば、5 つの幅が不明の期間になり、文が notes に残る。表は同じ', () => {
  const plain = convert(ASAKUSABASHI);
  const row = withHedge(HEDGE_TEXT);
  assertValid(row);
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.tables, plain.tables);
  assert.equal(plain.notes, undefined);
  assert.deepEqual(row.notes, [HEDGE_TEXT]);
  const labelled = row.schedule.regular.periods.filter((period) => period.label.endsWith('（公式に日付なし）'));
  assert.equal(labelled.length, 12);
  for (const date of ['2027-05-03', '2027-08-13', '2027-03-20', '2026-12-25']) assert.equal(tableOn(row, date), '?', date);
  for (const date of ['2027-02-10', '2027-06-10']) assert.equal(tableOn(row, date), row.tables[0], date);
  assert.equal(tableOn(row, '2029-02-10'), '?'); // 尻尾
  assert.equal(periodOn(row, '2027-08-13').reason, 'period_unknown');
  // 1 名様の表があれば同じ幅（番号の base）
  if (row.schedule.solo) assert.deepEqual(row.schedule.solo.periods, row.schedule.regular.periods);
});

test('注意する幅: 言い方違い（「など…特別期間」）、名前の語だけの断り書き。HEDGES の 2 番目（上記料金表および…）と「土日祝日」だけの文は対象にしない', () => {
  const plain = convert(ASAKUSABASHI);
  const hedge = withHedge('お盆などの特別期間は料金が異なる場合がございます');
  assert.equal(hedge.status, 'priced');
  assert.equal(hedge.schedule.regular.periods.filter((period) => period.label.endsWith('（公式に日付なし）')).length, 12);
  for (const text of ['上記料金表および料金は予告なく変更となる場合がございます', '土日祝日の特別期間は料金が異なる場合がございます']) {
    const row = withHedge(text);
    assert.deepEqual(row, plain, text);
  }
});

test('注意する幅: base が "?" の店（カレンダー）は今までどおり（断り書きがあっても足さない）', () => {
  const plain = convert(GOTEMBA);
  const shop = shopOf(GOTEMBA);
  shop.news.push({ date: '2026-11-25', text: HEDGE_TEXT });
  const row = convert(GOTEMBA, shop);
  assert.deepEqual(row, plain);
  assert.equal(row.schedule.regular.base, '?');
});

test('注意する幅: 日付つきの告知（12/29〜1/3）と断り書きが両方ある店は、公式の期間が残り、幅はその外だけ', () => {
  const row = withHedge(HEDGE_TEXT, ASAKUSABASHI, { date: '2026-11-25' });
  const shop = shopOf(ASAKUSABASHI);
  shop.news.push({ date: '2026-11-25', text: '12/29～1/3は年末年始特別料金となります' }, { date: '2026-11-25', text: HEDGE_TEXT });
  const both = convert(ASAKUSABASHI, shop);
  assertValid(both);
  assert.equal(both.status, 'priced');
  const official = both.schedule.regular.periods.find((period) => period.from === '2026-12-29');
  assert.deepEqual([official.to, official.label], ['2027-01-03', '告知の期間（公式に料金表なし）']);
  const winter = both.schedule.regular.periods.filter((period) => period.label === '冬季・年末年始（公式に日付なし）' && period.from.startsWith('2026-1') || period.label === '冬季・年末年始（公式に日付なし）' && period.from === '2027-01-04');
  assert.deepEqual(winter.map((period) => [period.from, period.to]), [['2026-11-20', '2026-12-28'], ['2027-01-04', '2027-01-12']]);
  assert.ok(row.notes.includes(HEDGE_TEXT));
});

test('注意する幅: 幅を決められない語（連休）の断り書きは店ごと不明。変換した日を変えても同じ', () => {
  const row = withHedge('連休などの特別期間は料金が異なる場合がございます');
  // 「連休」だけの言い方は HEDGES（HEDGE_NAMES に連休）に当たり、幅を決められない
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'period_undatable');
  const shop = shopOf(ASAKUSABASHI);
  shop.news.push({ date: '2026-11-25', text: HEDGE_TEXT });
  assert.deepEqual(convertShop(ASAKUSABASHI, shop, { today: '2026-11-30', looks: LOOKS }), convertShop(ASAKUSABASHI, shop, { today: '2027-06-01', looks: LOOKS }));
});

// ---- 期間の列の表（2026-12-19 の実データの 4 店。tests/fixtures/v3/maneki/shops-20261219.json） ----
// 30 分の行の列の見出しが曜日ではなく期間（「12月11日～12月25日」「12月26日～1月11日」）の表。期待する金額は、PDF の文字を高さで行に並べた
// 写し（文字と左端の座標）から、見出しの列の真下の金額を手で読んだもの（変換とは別の読み方）
const fixture4 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'maneki', 'shops-20261219.json'), 'utf8'));
const rangeShop = (id, change = (shop) => shop) => {
  const shop = change(structuredClone(fixture4.shops[id]));
  return convertShop(id, shop, {
    today: fixture4.today, readDate: readDateOf(shop, { updatedAt: fixture4.updated_at, today: fixture4.today }), looks: new Set(fixture4.looks),
  });
};
// 表 → [帯の始まり, 終わり, 会員の金額] の並び
const rangeAmounts = (table) => table.plans.map((plan) => {
  assert.equal(plan.rows.length, 1);
  assert.deepEqual(plan.rows[0].days, ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
  return [table.bands[plan.band].from, table.bands[plan.band].to, plan.rows[0].prices[table.customers.indexOf('会員')]];
});
const rangeOn = (row, kind, date) => {
  const period = row.schedule[kind].periods.find((item) => item.from <= date && date <= item.to);
  return period ? period.table : row.schedule[kind].base;
};

test('期間の列の表: 期間ごとの表を、その期間の日にだけ置く。期間の外は "?"（町田鶴川店。年をまたぐ期間、切れた金額「1」「,485」）', () => {
  const row = rangeShop('mn-machida-tsurukawa-store');
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  assert.equal(row.status, 'priced');
  assert.equal(row.schedule.regular.base, '?');
  assert.equal(row.schedule.solo.base, '?');
  const regular = row.schedule.regular.periods.map((period) => [period.from, period.to, period.label]);
  assert.deepEqual(regular, [['2026-12-11', '2026-12-25', '12月11日~12月25日の料金表'], ['2026-12-26', '2027-01-11', '12月26日~1月11日の料金表']]);
  const at = (kind, date) => rangeAmounts(row.tables[rangeOn(row, kind, date)]);
  assert.deepEqual(at('regular', '2026-12-20'), [['09:00', '18:00', 440], ['18:00', '29:00', 660]]);
  assert.deepEqual(at('regular', '2027-01-02'), [['09:00', '18:00', 660], ['18:00', '29:00', 990]]);
  assert.deepEqual(at('solo', '2026-12-20'), [['09:00', '18:00', 660], ['18:00', '29:00', 990]]);
  assert.deepEqual(at('solo', '2027-01-02'), [['09:00', '18:00', 990], ['18:00', '29:00', 1485]]);
  for (const date of ['2026-12-10', '2027-01-12']) {
    assert.equal(rangeOn(row, 'regular', date), '?', date);
    assert.equal(rangeOn(row, 'solo', date), '?', date);
  }
  assert.deepEqual(row.order_requirements.map((item) => item.code), ['one_drink']);
  assert.equal(row.min_stay, 60);
  assert.deepEqual(row.notices.map((notice) => [notice.from, notice.to]), [['2026-12-11', '2026-12-25'], ['2026-12-26', '2027-01-11'], [null, null]]);
  assert.equal(row.notices[2].text, 'キッズルームチャージ 1ルーム30分毎に ※7:00~23:00のみチャージ料あり');
  // 変換する日に依らない
  assert.deepEqual(convertShop('mn-machida-tsurukawa-store', structuredClone(fixture4.shops['mn-machida-tsurukawa-store']), {
    today: '2027-03-01', readDate: readDateOf(fixture4.shops['mn-machida-tsurukawa-store'], { updatedAt: fixture4.updated_at, today: '2027-03-01' }), looks: new Set(),
  }), row);
});

test('期間の列の表: 期間が 1 つだけの表（町田1号店）は、その期間だけ置き、ほかの日は "?"', () => {
  const row = rangeShop('mn-machida-1st-store');
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.regular.periods.map((period) => [period.from, period.to]), [['2026-12-11', '2026-12-25']]);
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'regular', '2026-12-24')]), [['07:00', '18:00', 440], ['18:00', '31:00', 880]]);
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'solo', '2026-12-24')]), [['07:00', '18:00', 660], ['18:00', '31:00', 990]]);
  assert.equal(rangeOn(row, 'regular', '2026-12-26'), '?');
});

test('期間の列の表: 金額の検査に通らない期間だけ "?"、ほかの期間は置く（淵野辺北口店の 12/26〜1/11 の 1 名様 1,650 円は、v2 の 30 分の上限は超えるが v3 の上限の中なので読む）', () => {
  const row = rangeShop('mn-fuchinobe-kitaguchi-store');
  assert.equal(row.status, 'priced');
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'regular', '2026-12-20')]), [['11:00', '18:00', 660], ['18:00', '29:00', 880]]);
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'solo', '2026-12-20')]), [['11:00', '18:00', 990], ['18:00', '29:00', 1320]]);
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'regular', '2027-01-11')]), [['11:00', '18:00', 880], ['18:00', '29:00', 1100]]);
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'solo', '2027-01-11')]), [['11:00', '18:00', 1320], ['18:00', '29:00', 1650]]);
  // v3 の上限（1999 円）を超える 1 マスがあれば、その期間だけ "?"
  const over = rangeShop('mn-fuchinobe-kitaguchi-store', (shop) => {
    let count = 0;
    for (const page of shop.tables) for (const token of page) if (token[0] === ',650') { token[0] = ',999'; count += 1; }
    assert.equal(count, 1);
    for (const page of shop.tables) for (const token of page) if (token[0] === '1' && Math.abs(token[1] - page.find((item) => item[0] === ',999')[1]) < 16 && Math.abs(token[2] - page.find((item) => item[0] === ',999')[2]) < 3) token[0] = '2';
    return shop;
  });
  for (const kind of ['regular', 'solo']) {
    assert.equal(rangeOn(over, kind, '2026-12-20') === '?', false, kind);
    const late = over.schedule[kind].periods.find((period) => period.from === '2026-12-26');
    assert.deepEqual([late.to, late.table, late.reason], ['2027-01-11', '?', 'period_unknown']);
  }
});

test('期間の列の表: 見出しの行に期間と曜日が混ざる表は読まない（日野駅前店の夜の 1 名様が「月～木」「金・祝前・土・日・祝」）', () => {
  const row = rangeShop('mn-hino-ekimae-store');
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'unreadable', 'range-columns-mixed']);
});

test('期間の列の表: 期間の中に告知の期間があれば、その日は "?"。表の見出しの期間は告知として読まない', () => {
  const row = rangeShop('mn-machida-tsurukawa-store', (shop) => {
    shop.news.push({ date: '2026-12-10', text: '12月28日～1月3日は年末年始特別料金となります' });
    return shop;
  });
  assert.equal(row.status, 'priced');
  for (const kind of ['regular', 'solo']) {
    assert.equal(rangeOn(row, kind, '2026-12-27') === '?', false, kind);
    for (const date of ['2026-12-28', '2027-01-03']) assert.equal(rangeOn(row, kind, date), '?', `${kind} ${date}`);
    assert.equal(rangeOn(row, kind, '2027-01-04') === '?', false, kind);
  }
});

test('期間の列の表: 読んだ日にどの期間も終わっていれば period_no_table。PDF の日付から遠い期間は年を決めない', () => {
  const ended = rangeShop('mn-machida-tsurukawa-store', (shop) => ({ ...shop, checked_at: Date.parse('2027-01-12T03:00:00Z') / 1000 }));
  assert.deepEqual([ended.status, ended.reason, ended.detail], ['unknown', 'period_no_table', 'range-columns-ended 12月26日~1月11日']);
  const far = rangeShop('mn-machida-tsurukawa-store', (shop) => ({ ...shop, last_modified: 'Thu, 10 Jun 2027 18:12:51 GMT', checked_at: Date.parse('2027-06-11T03:00:00Z') / 1000 }));
  assert.deepEqual([far.status, far.reason], ['unknown', 'unreadable']);
  assert.match(far.detail, /^range-columns-date /);
});

test('期間の列の表: 片方の期間の金額を消すときは、切れた金額の塊ごと消す（片方だけ残すと「1」円などの別の金額になる）', () => {
  // 12月26日～1月11日 の夜の 1 名様「1」「,485」の「1」だけ左へずらしても、塊の中心で列を決めるので同じ結果
  const moved = rangeShop('mn-machida-tsurukawa-store', (shop) => {
    for (const page of shop.tables) for (const token of page) if (token[0] === '1' && token[1] > 450 && token[2] > 350 && token[2] < 370) { token[1] -= 1; token[3] -= 1; }
    return shop;
  });
  assert.deepEqual(moved, rangeShop('mn-machida-tsurukawa-store'));
  // 金額の切れ目が離れていて塊にならないなら、「1」と「,485」は別の文字のまま。どちらの期間でも金額の数が見出しと合わず、その期間は読まない
  const apart = rangeShop('mn-machida-tsurukawa-store', (shop) => {
    for (const page of shop.tables) for (const token of page) if (token[0] === '1' && token[1] > 450 && token[2] > 350 && token[2] < 370) { token[1] -= 30; token[3] -= 30; }
    return shop;
  });
  const amounts = apart.status === 'priced' ? apart.tables.flatMap(rangeAmounts).map((item) => item[2]) : [];
  assert.ok(!amounts.includes(1), JSON.stringify(amounts));
});

// レビュー（2026-12-19）の指摘の直し。どれも、表から決まらない日に金額を出さない
const TSURUKAWA = 'mn-machida-tsurukawa-store';
const norm = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
const mid = (token) => (token[2] + token[4]) / 2;

test('期間の列の表: 1 名様の欄が一部の期間にしか無ければ、欄の無い期間の 1 名様は "?"（通常の表を当てない）', () => {
  const row = rangeShop(TSURUKAWA, (shop) => {
    // 1 名様の 12月26日～1月11日 の列（見出しと金額）を消し、2 名様の見出しを「会員」に、1 名様の断り書きの行を消す
    shop.tables = shop.tables.map((page) => page.filter((token) => !(token[1] >= 445 && mid(token) > 200 && mid(token) < 420) && !(token[2] > 730 && token[2] < 745))
      .map((token) => (norm(token[0]) === '会員(2名様以上)' ? ['会員', ...token.slice(1)] : token)));
    // PDF のページの文からも、消した 2 つの見出しの文字を消す（残すと、見出しより多い同じ期間の文字として告知に読まれる）
    const notice = shop.notices.find((item) => item.table);
    for (let i = 0; i < 2; i += 1) notice.text = notice.text.replace(/12月26日[～~]1月11日(?![\s\S]*12月26日[～~]1月11日)/, ' ');
    return shop;
  });
  assert.equal(row.status, 'priced');
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'solo', '2026-12-20')]), [['09:00', '18:00', 660], ['18:00', '29:00', 990]]);
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'regular', '2027-01-02')]), [['09:00', '18:00', 660], ['18:00', '29:00', 990]]);
  const late = row.schedule.solo.periods.find((period) => period.from === '2026-12-26');
  assert.deepEqual([late.to, late.table, late.reason], ['2027-01-11', '?', 'period_unknown']);
});

test('期間の列の表: 料金表のページの文で、見出しと同じ期間を文の中に書いた告知は消さずに読む（その期間に表の金額を出さない）', () => {
  const row = rangeShop(TSURUKAWA, (shop) => {
    const notice = shop.notices.find((item) => item.table);
    notice.text += ' 12月26日～1月11日は室料30分毎に+110円となります';
    return shop;
  });
  assert.ok(row.status !== 'priced' || rangeOn(row, 'regular', '2027-01-02') === '?', JSON.stringify(row.schedule ?? row.detail));
  // 見出しの数より多く、期間だけの文字が出てくるときも、多い分は告知として読む
  const extra = rangeShop(TSURUKAWA, (shop) => {
    shop.notices.find((item) => item.table).text += ' 12月26日～1月11日';
    return shop;
  });
  assert.ok(extra.status !== 'priced' || rangeOn(extra, 'regular', '2027-01-02') === '?');
});

test('期間の列の表: ほかの期間の列で消すのは 30 分の金額のマスだけ。帯の注記の「+110」は消さず、どちらの期間も帯の注記で読まない', () => {
  const row = rangeShop(TSURUKAWA, (shop) => {
    shop.tables[0].push(['※フリータイム以外は', 180, 302, 240, 310], ['+110', 246, 302, 262, 310], ['円', 263, 302, 268, 310]);
    return shop;
  });
  assert.ok(row.status !== 'priced' || ['2026-12-20', '2027-01-02'].every((date) => rangeOn(row, 'regular', date) === '?'), JSON.stringify(row.schedule ?? row.detail));
});

test('期間の列の表: 見出しの「〜」（波ダッシュ）も「～」と同じに読む', () => {
  const wave = rangeShop(TSURUKAWA, (shop) => {
    for (const page of shop.tables) for (const token of page) if (/^\d+月\d+日～\d+月\d+日$/.test(token[0])) token[0] = token[0].replace('～', '〜');
    for (const notice of shop.notices) notice.text = notice.text.replace(/(\d日)～(\d)/g, '$1〜$2');
    return shop;
  });
  assert.deepEqual(wave, rangeShop(TSURUKAWA));
});

test('期間の列の表: PDF の日付と表の文の「時点」の日で年が食い違えば読まない（古い中身の PDF の日付が新しくなったとき）', () => {
  const row = rangeShop(TSURUKAWA, (shop) => ({ ...shop, last_modified: 'Sat, 20 Nov 2027 03:00:00 GMT', checked_at: Date.parse('2027-11-25T03:00:00Z') / 1000 }));
  assert.deepEqual([row.status, row.reason], ['unknown', 'unreadable']);
  assert.match(row.detail, /^range-columns-year /);
});

test('期間の列の表: 別の帯の列の見出しが曜日なら、どの期間の金額か決まらないので読まない', () => {
  const row = rangeShop(TSURUKAWA, (shop) => {
    // 昼の帯の見出しの行（期間の見出しが 4 つ）を、曜日の見出し 2 組にする
    const days = ['月～金・祝前', '土・日・祝', '月～金・祝前', '土・日・祝'];
    for (const page of shop.tables) {
      const heads = page.filter((token) => /^\d+月\d+日～\d+月\d+日$/.test(token[0]) && mid(token) < 220).sort((a, b) => a[1] - b[1]);
      heads.forEach((token, i) => { token[0] = days[i]; });
    }
    return shop;
  });
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'unreadable', 'range-columns-mixed']);
});

test('期間の列の表: 1 名様の欄のある期間が読めなければ、読めた期間の 1 名様にも通常の表を当てない', () => {
  const row = rangeShop(TSURUKAWA, (shop) => {
    // 1 名様の 12月11日～12月25日 の列を消し、12月26日～1月11日 の昼の 1 名様を 1,650 円（v2 の上限の外）にして、その期間を読めなくする
    shop.tables = shop.tables.map((page) => page.filter((token) => !(token[1] >= 340 && token[1] < 445 && mid(token) > 200 && mid(token) < 420) && !(token[2] > 730 && token[2] < 745))
      .map((token) => (norm(token[0]) === '会員(2名様以上)' ? ['会員', ...token.slice(1)] : token))
      .map((token) => (token[0] === '990' && token[1] > 455 && mid(token) < 240 ? ['1,650', ...token.slice(1)] : token)));
    const notice = shop.notices.find((item) => item.table);
    for (let i = 0; i < 2; i += 1) notice.text = notice.text.replace(/12月11日[～~]12月25日(?![\s\S]*12月11日[～~]12月25日)/, ' ');
    return shop;
  });
  assert.equal(row.status, 'priced');
  assert.deepEqual(rangeAmounts(row.tables[rangeOn(row, 'regular', '2026-12-20')]), [['09:00', '18:00', 440], ['18:00', '29:00', 660]]);
  assert.equal(rangeOn(row, 'solo', '2026-12-20'), '?');
  assert.equal(rangeOn(row, 'regular', '2027-01-02'), '?');
});

test('期間の列の表: 列の見出しでない期間だけの文字（下に金額のマスが無い）があれば、何の期間か決まらないので読まない', () => {
  const row = rangeShop(TSURUKAWA, (shop) => {
    shop.tables[0].push(['12月26日～1月11日', 60, 500, 122, 506], ['室料30分毎に+110円となります', 130, 500, 230, 506]);
    shop.notices.find((item) => item.table).text += ' 12月26日～1月11日 室料30分毎に+110円となります';
    return shop;
  });
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'unreadable', 'range-columns-stray 12月26日~1月11日']);
});

test('期間の列の表: 期間だけの文字と下の金額のマスのあいだに別の文字（別の塊の曜日の見出しなど）があれば、列の見出しとみなさない', () => {
  // 朝うたの曜日の見出し（「月～金・祝前」）より上に置いた期間の文字。下の最初の金額の行（朝うたの 165 円）とは横に重なる
  const row = rangeShop(TSURUKAWA, (shop) => {
    shop.tables[0].push(['12月26日～1月11日', 140, 95, 195, 101], ['室料30分毎に+110円となります', 200, 95, 300, 101]);
    shop.notices.find((item) => item.table).text += ' 12月26日～1月11日 室料30分毎に+110円となります';
    return shop;
  });
  assert.deepEqual([row.status, row.reason, row.detail], ['unknown', 'unreadable', 'range-columns-stray 12月26日~1月11日']);
});
