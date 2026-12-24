// scripts/v3/maneki.mjs のパターンごと料金の表の、行の名前・列の見出し・単位・行のまとまりの試験。公式には行かない。
// 入力は tests/fixtures/v3/maneki/shops-20261224b.json（2026-12-24 の実データの 13 店の、使う部分だけの写し）と、試験の中で書き換えた写し。
// 金額・帯・日は、公式の表と暦の文字から人が書き写したもの。
// 実行: node --test tests/v3_maneki_b.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateRow } from '../scripts/v3/lib.mjs';
import { calendarSections, convertShop, earlyCloseNote, patternHead, slotName } from '../scripts/v3/maneki.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'maneki', 'shops-20261224b.json'), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const shopOf = (name) => structuredClone(fixture.shops[idOf(name)]);
const convert = (name, edit = () => {}) => {
  const shop = shopOf(name);
  edit(shop);
  const row = convertShop(idOf(name), shop, { today: fixture.today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '');
// 表の文字を 1 つ選ぶ（同じ文字が 2 つ以上ある所は、高さ y・左右 x で選ぶ）
const token = (shop, text, { y, x, page = 0 } = {}) => {
  const found = shop.tables[page].filter((item) => norm(item[0]) === text && (y === undefined || Math.abs((item[2] + item[4]) / 2 - y) < 3)
    && (x === undefined || Math.abs((item[1] + item[3]) / 2 - x) < 12));
  assert.equal(found.length, 1, `${text} が 1 つ`);
  return found[0];
};
const remove = (shop, item, page = 0) => shop.tables[page].splice(shop.tables[page].indexOf(item), 1);
// その日の表を「昼 11:00-18:00 320 | 夜 …」の形で返す。表が無い日は "?"
const on = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const period = row.schedule[part].periods.find((item) => item.from <= date && (item.to === null || date <= item.to));
  if (!Number.isInteger(period?.table)) return '?';
  const table = row.tables[period.table];
  return table.plans.map((plan) => {
    for (const item of plan.rows) assert.equal(item.prices[1], '?', '一般の金額は公式の表に無い');
    return `${plan.group} ${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => item.prices[0]).join('/')}`;
  }).join(' | ');
};
const unread = (row, detail) => {
  assert.equal(row.status, 'unknown');
  assert.match(row.detail ?? '', detail);
};

test('列の見出し: 決まった書き方だけを暦のパターン名にする', () => {
  for (const label of ['通常', '通常1', '平日', '週末', 'A', 'H']) assert.deepEqual(patternHead(label), { label });
  for (const [text, label] of [['特別A', 'A'], ['D年末', 'D']]) assert.deepEqual(patternHead(text), { label, renamed: true });
  // 曜日の語は、暦の日の曜日と合うかを見るために持ち回る
  for (const [text, label, when] of [['A平日', 'A', '平日'], ['B金', 'B', '金'], ['C土日', 'C', '土日']]) {
    assert.deepEqual(patternHead(text), { label, renamed: true, when });
  }
  assert.deepEqual(patternHead('金曜昼A/夜B'), { label: 'B', uncertain: true });
  for (const text of ['A祝', '特別', '通常12', '金曜昼B/夜A', 'AB', '一般', '通常1通常2', "A'"]) assert.equal(patternHead(text), null);
});

test('行の名前: 完全一致の言い換えだけを読む', () => {
  assert.equal(slotName('昼時間制').name, '昼通常');
  assert.equal(slotName('夜通常30分毎').unitInName, true);
  assert.equal(slotName('昼通常最終受付18時').lastEntry, 18 * 60);
  assert.equal(slotName('夜通常(週末は翌3:00)').laterEnd, 27 * 60);
  assert.equal(slotName('夜通常B、Dは27時閉店').laterEnd, 27 * 60);
  assert.equal(slotName('夜通常B、Dは翌3時ま').laterEnd, 27 * 60);
  for (const text of ['', '通常', '昼', '夜フリータイム', '昼(平日15時閉店)通常', '夜(平日18時開店)通常', '昼(平日15時開店)通常500円', '夜通常(週末は500円)', '夜通常B、Dは翌3時まで600円', '昼通常1名様', '深夜通常']) {
    assert.equal(slotName(text), null, text);
  }
});

test('早い閉店の文: 決まった形だけを読む', () => {
  assert.deepEqual(earlyCloseNote('※1月3日のみ「まふ・夜フリータイム」が翌1時、「時間制」が翌2時までとなります。'), { days: [[1, 3]], end: 26 * 60 });
  assert.equal(earlyCloseNote('※1月3日のみ「時間制」が500円となります'), null);
});

test('旭川豊岡店: 「昼 時間制（30分ごと）」の行。通常と A〜D', () => {
  const row = convert('asahikawa-toyooka');
  assert.equal(on(row, '2026-12-10'), '昼 11:00-18:00 110 | 夜 18:00-30:00 330');
  assert.equal(on(row, '2026-12-19'), '昼 11:00-18:00 165 | 夜 18:00-30:00 495');
  assert.equal(on(row, '2026-12-24'), '昼 11:00-18:00 143 | 夜 18:00-30:00 385');
  assert.equal(on(row, '2027-01-01'), '昼 11:00-18:00 198 | 夜 18:00-30:00 495');
  assert.equal(on(row, '2027-01-17'), '?');
});

test('旭川豊岡店の書き換え: 名前が無い・知らない名前・単位が無い・列が重なる・暦に無い列は読まない', () => {
  const name = 'asahikawa-toyooka';
  unread(convert(name, (shop) => { remove(shop, token(shop, '夜', { y: 598 })); remove(shop, token(shop, '時間制', { y: 598 })); }), /^pattern-/);
  unread(convert(name, (shop) => { token(shop, '時間制', { y: 598 })[0] = '学生'; }), /^pattern-row /);
  unread(convert(name, (shop) => { remove(shop, token(shop, '(30分ごと)', { y: 613 })); }), /^pattern-/);
  unread(convert(name, (shop) => { token(shop, 'B', { y: 448 })[0] = 'A'; }), /^pattern-columns/);
  unread(convert(name, (shop) => { token(shop, 'B', { y: 448 })[0] = '特別E'; }), /^pattern-columns/);
  assert.deepEqual(convert(name, (shop) => { token(shop, 'B', { y: 448 })[0] = '特別B'; }), convert(name));
});

test('豊川国府店: 閉店の違う 2 つの「夜 時間制」の行を、列ごとの時刻で読む。1 月 3 日だけ早く終わる日は "?"', () => {
  const row = convert('toyokawa-kou');
  assert.equal(on(row, '2026-12-18'), '昼 11:00-18:00 320 | 夜 18:00-29:00 410');
  assert.equal(on(row, '2026-12-24'), '昼 11:00-18:00 320 | 夜 18:00-27:00 410');
  assert.equal(on(row, '2027-01-02'), '昼 11:00-18:00 320 | 夜 18:00-29:00 410');
  assert.equal(on(row, '2027-01-03'), '?');
  assert.equal(on(row, '2026-12-01'), '?'); // 暦の「通常」の列は無い
});

test('幸田店: 曜日で分かれた昼の金額は曜日の行に分け、日で閉店が違う列は早い閉店までだけ', () => {
  const row = convert('kota');
  assert.equal(on(row, '2026-12-12'), '昼 11:00-18:00 220/308/?/? | 夜 18:00-28:00 396');
  assert.equal(on(row, '2026-12-13'), '昼 11:00-18:00 308 | 夜 18:00-26:00 396');
  assert.equal(on(row, '2026-12-24'), '昼 11:00-18:00 220 | 夜 18:00-26:00 308');
  assert.equal(on(row, '2026-12-30'), '昼 11:00-18:00 352 | 夜 18:00-26:00 440 | 夜 26:00-28:00 ?');
  // もう片方の行に同じ列の金額が無ければ、「…日のみ」の意味が決まらない
  unread(convert('kota', (shop) => { remove(shop, token(shop, '440円', { y: 385 })); }), /^pattern-row-note 夜/);
  unread(convert('kota', (shop) => { token(shop, '1月3日の')[0] = '学生'; }), /^pattern-row-note 夜/);
});

test('徳山平和通店: 列ごとの営業時間で帯の終わりを切る', () => {
  const row = convert('tokuyama-heiwadori');
  assert.equal(on(row, '2026-12-24'), '昼 11:00-18:00 290 | 夜 18:00-29:00 620');
  assert.equal(on(row, '2026-12-18'), '昼 11:00-18:00 140 | 夜 18:00-31:00 620');
  assert.equal(on(row, '2026-12-25'), '昼 11:00-18:00 300 | 夜 18:00-31:00 660');
});

test('那覇国際通り店: 「金曜昼A/夜B」の列は、金曜の昼がどちらか決まらないので "?"', () => {
  const row = convert('naha-kokusaidori');
  assert.equal(on(row, '2026-12-17'), '昼 09:00-18:00 260 | 夜 18:00-33:00 500');
  assert.equal(on(row, '2026-12-24'), '昼 09:00-18:00 ? | 夜 18:00-33:00 ?');
  assert.equal(on(row, '2026-12-25'), '昼 09:00-18:00 320 | 夜 18:00-33:00 600');
});

test('金沢諸江店: 暦が平日を「週末」と書いた日は、「平日」の列と金額が違うので "?"', () => {
  const row = convert('kanazawa-moroe');
  assert.equal(on(row, '2026-12-06'), '昼 11:00-18:00 250 | 夜 18:00-29:00 380'); // 日曜の「週末」
  assert.equal(on(row, '2026-12-07'), '?'); // 月曜の「週末」
  assert.equal(on(row, '2026-12-24'), '昼 11:00-18:00 350 | 夜 18:00-29:00 550');
});

test('八街店: 1 ページの複数名と 1 名の 2 組を、題の横の文字で分ける', () => {
  const row = convert('yachimata');
  assert.equal(on(row, '2026-12-24'), '昼 11:00-18:00 407 | 夜 18:00-26:00 520');
  assert.equal(on(row, '2026-12-24', 'solo'), '昼 11:00-18:00 562 | 夜 18:00-26:00 727');
  assert.equal(on(row, '2026-12-04'), '昼 11:00-18:00 220 | 夜 18:00-26:00 330');
  assert.equal(on(row, '2026-12-04', 'solo'), '昼 11:00-18:00 330 | 夜 18:00-26:00 495');
  assert.deepEqual(calendarSections(shopOf('yachimata').tables[0]).map((item) => item.kind), ['group', 'solo']);
  // どちらの表か書いていない・同じ種類が 2 つ・2 つの暦が違うときは読まない
  assert.equal(convert('yachimata', (shop) => { remove(shop, token(shop, '1名料金')); }).status, 'unknown');
  assert.equal(convert('yachimata', (shop) => { token(shop, '1名料金')[0] = '複数名料金'; }).status, 'unknown');
  unread(convert('yachimata', (shop) => { token(shop, 'B', { y: 464 })[0] = 'C'; }), /^calendars-differ/);
});

test('潮来店: 「B、Dは27時閉店」は帯の終わりより後の話。帯の中に掛かれば読まない', () => {
  assert.equal(on(convert('itako'), '2026-12-24'), '昼 12:00-18:00 275 | 夜 18:00-24:00 440');
  unread(convert('itako', (shop) => {
    token(shop, '0:00', { y: 569 })[0] = '翌2:00';
    token(shop, '27時閉店')[0] = '25時閉店';
  }), /^pattern-row-end 夜/);
});

test('阿見店: 通常1〜3 の列と、暦の題の下の閉店の文。早く閉まる話なら読まない', () => {
  const row = convert('ami');
  assert.equal(on(row, '2026-12-24'), '昼 12:00-18:00 360 | 夜 18:00-27:00 470');
  assert.equal(on(row, '2027-01-12'), '昼 12:00-18:00 200 | 夜 18:00-27:00 300');
  assert.equal(on(row, '2027-01-15'), '昼 12:00-18:00 200 | 夜 18:00-27:00 400');
  assert.equal(on(row, '2027-01-16'), '昼 12:00-18:00 330 | 夜 18:00-27:00 400');
  const change = (from, to) => (shop) => {
    const notice = shop.notices.find((item) => item.text.includes('特別料金表カレンダー'));
    assert.ok(notice.text.includes(from));
    notice.text = notice.text.replace(from, to);
  };
  assert.equal(convert('ami', change('翌5:00まで営業', '翌1:00まで営業')).status, 'unknown');
  assert.equal(convert('ami', change('翌5:00まで営業', '500円増し')).status, 'unknown');
});

test('佐世保大塔店: 行の間の「※金土祝前は翌5:00まで」は閉店が遅い日の話。帯に掛かれば読まない', () => {
  assert.equal(on(convert('sasebo-daito'), '2026-12-24'), '昼 12:00-18:00 200 | 夜 18:00-27:00 300');
  for (const text of ['※金土祝前は100円増し', '※金土祝前は翌1:00まで']) {
    assert.equal(convert('sasebo-daito', (shop) => { token(shop, '※金土祝前は翌5:00まで')[0] = text; }).status, 'unknown', text);
  }
});

test('読まない形: 単位が 1 回利用ごと・単位が書いていない。平日だけ開店が遅い表は、平日の時間帯を切る', () => {
  unread(convert('takamatsu-higashiyamazaki'), /^pattern-unit 夜/);
  // 平日の 15 時前（営業していない時間）に金額を出さない決まり。平日の時間帯を 15 時から翌5時に切るので守られる（2026-12-24）
  assert.equal(on(convert('hiroshima-ebisudori'), '2026-12-25'), '昼 15:00-18:00 330'); // この見本に夜の行は無い
  unread(convert('meieki-3chome'), /^pattern-unit 昼/);
});
