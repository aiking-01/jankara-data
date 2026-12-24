// まねきねこの「パターンごと料金」の時間の欄・帯の読み足し（scripts/v3/maneki.mjs の readSplitSlot・closeFromNote・returnEdgeClocks）の試験。
// 公式には行かない。見本は tests/fixtures/v3/maneki/slot-times-20261224.json（2026-12-24 の実データの表の、30 分の行の前後の文字だけ）。
// 店の行までの試験は、見本の表を shops.json の御殿場店（カレンダー A〜D）の表と入れ替えて作る。
// 実行: node --test tests/v3_maneki_c.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop, readPatternTable } from '../scripts/v3/maneki.mjs';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'v3', 'maneki');
const { tables } = JSON.parse(readFileSync(join(DIR, 'slot-times-20261224.json'), 'utf8'));
const base = JSON.parse(readFileSync(join(DIR, 'shops.json'), 'utf8'));
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '');
const tableOf = (name) => structuredClone(tables[`mn-${name}-store`]);
// 文字を 1 つ以上書き換えた写し
const edit = (name, from, to) => {
  let count = 0;
  const raw = tableOf(name).map(([text, ...box]) => {
    if (norm(text) !== from) return [text, ...box];
    count += 1;
    return [to, ...box];
  });
  assert.ok(count > 0, `${name} に「${from}」が無い`);
  return raw;
};
// 列（label）の帯を「18:00-27:00 全=500」の形で並べる
const bandsOf = (read, label) => {
  const at = read.columns.indexOf(label);
  return read.rows.flatMap((row) => (row.parts?.[at] ?? [{ window: row.window, rows: [{ days: Array(7), price: row.cells[at] }] }])
    .map((part) => `${part.window.from}-${part.window.to} ${part.rows.map((r) => `${r.days.length === 7 ? '全' : r.days.join('+')}=${r.price}`).join(' ')}`));
};
const nights = (raw) => {
  const read = readPatternTable(raw);
  assert.equal(read.reason, undefined, read.detail);
  return Object.fromEntries(read.columns.map((label) => [label, bandsOf(read, label).slice(1)]));
};
const refused = (raw, detail) => {
  const read = readPatternTable(raw);
  assert.ok(read.reason, '読んではいけない表を読んだ');
  assert.match(read.detail, detail);
};
const rowOf = (raw) => {
  const shop = structuredClone(base.shops['mn-gotemba-store']);
  const at = shop.tables.findIndex((page) => (page ?? []).some((token) => norm(token[0]).includes('パターンごと料金')));
  shop.tables[at] = raw;
  const row = convertShop('mn-gotemba-store', shop, { today: base.today, looks: new Set(base.looks) });
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};

test('2 つに切れた「翌3」「:00」は、同じ高さで続くときだけ 1 つの時刻', () => {
  assert.deepEqual(nights(tableOf('hadano-soya')).A, ['18:00-27:00 全=440']);
  // 離れている・高さが違うなら読まない
  const apart = tableOf('hadano-soya').map((token) => (norm(token[0]) === ':00' ? [token[0], token[1] + 12, token[2], token[3] + 12, token[4]] : token));
  refused(apart, /pattern-row-note 夜/);
  const lower = tableOf('hadano-soya').map((token) => (norm(token[0]) === ':00' ? [token[0], token[1], token[2] + 6, token[3], token[4] + 6] : token));
  refused(lower, /pattern-row-note 夜/);
});

test('「翌3:00or翌3:00」は同じ時刻だから読む。違う時刻は、決まった形だけ早い終わりまで金額、遅い終わりまで "?"', () => {
  assert.deepEqual(nights(tableOf('sadowara')), {
    A: ['18:00-27:00 全=385'], B: ['18:00-27:00 全=400'], C: ['18:00-27:00 全=400'], D: ['18:00-27:00 全=420'],
  });
  refused(edit('sadowara', '翌3:00or翌3:00', '翌3:00or翌5:00'), /pattern-row-note 夜/);
  // 「翌3時or5時」「翌3:00」「翌5:00」（2026-12-24 から rownotes.mjs で読む）。どの日が遅いかは決めないので、遅い時間に金額を置かない
  for (const [name, prices] of [['koriyama-asaka', { A: 245, B: 395, C: 395, D: 455 }], ['kimitsu-nakano', { C: 450, D: 550 }]]) {
    assert.deepEqual(nights(tableOf(name)), Object.fromEntries(Object.entries(prices).map(([label, price]) => [label, [`18:00-27:00 全=${price}`, '27:00-29:00 全=?']])));
  }
  refused(edit('koriyama-asaka', '翌3時or5時', '翌3時or店舗へ'), /pattern-row-note 夜/);
});

test('パターンで終わりが違う注記は、パターンごとの帯にする', () => {
  assert.deepEqual(nights(tableOf('annaka')), {
    A: ['18:00-25:00 全=350'], B: ['18:00-27:00 全=450'], C: ['18:00-27:00 全=450'], D: ['18:00-25:00 全=450'], E: ['18:00-27:00 全=500'],
  });
  assert.deepEqual(nights(tableOf('chatan-mihama')), {
    A: ['18:00-28:00 全=300'], B: ['18:00-30:00 全=350'], C: ['18:00-28:00 全=300'], D: ['18:00-30:00 全=600'],
  });
  // 表に無いパターン・どこにも書かれていないパターン・2 回書かれたパターンがあれば読まない
  refused(edit('annaka', '(BCE翌3:00)', '(BCF翌3:00)'), /pattern-row-note 夜/);
  refused(edit('chatan-mihama', 'BD6:00', 'B6:00'), /pattern-row-note 夜/);
  refused(edit('chatan-mihama', 'BD6:00', 'ABD6:00'), /pattern-row-note 夜/);
  // 始まりの時刻が変わる注記は読まない
  refused(edit('annaka', '(BCE翌3:00)', '(BCE19:00~)'), /pattern-row-note 夜/);
});

test('金額のマスの中の「翌4:00まで」は、その列だけの終わり', () => {
  const read = nights(tableOf('tsuchiura-kohoku'));
  assert.deepEqual([read.A, read.B], [['18:00-28:00 全=320'], ['18:00-29:00 全=420']]);
  refused(edit('tsuchiura-kohoku', '翌4:00まで', '翌4:00から'), /pattern-row-note 夜/);
});

test('「ー」で 2 行に分かれた夜通常は、列ごとに金額のある行を使う', () => {
  assert.deepEqual(nights(tableOf('kokubu')), {
    A: ['18:00-27:00 全=352'], B: ['18:00-29:00 全=462'], C: ['18:00-29:00 全=462'], D: ['18:00-27:00 全=352'],
  });
  // 片方の行だけなら「ー」の列の金額が決まらない
  const y = (token) => (token[2] + token[4]) / 2;
  const first = tableOf('kokubu').filter((token) => y(token) < 365 || y(token) > 420);
  refused(first, /pattern-dash-cell/);
  // どちらの行にも金額がある列があれば、どちらか決まらない
  refused(tableOf('kokubu').map((token) => (norm(token[0]) === 'ー' && y(token) < 340 ? ['400円', ...token.slice(1)] : token)), /pattern-same-row|pattern-row-note/);
});

test('曜日で終わりが違う注記: 決まる日だけ金額、決まらない日の遅い時間は "?"', () => {
  assert.deepEqual(nights(tableOf('nishiwaki')).A, ['18:00-26:00 全=302', '26:00-29:00 sun+hol=null rest=302']);
  assert.deepEqual(nights(tableOf('hita')).C, ['18:00-24:00 全=385', '24:00-27:00 sat=385 rest=?']);
  assert.deepEqual(nights(tableOf('hoya-minamiguchi')).A, ['18:00-29:00 全=470', '29:00-31:00 fri+sat=470 rest=?']);
  assert.deepEqual(nights(tableOf('toki')).A, ['18:00-26:00 全=308', '26:00-29:00 全=?']);
  assert.deepEqual(nights(tableOf('tsukuba')).A, ['18:00-30:00 全=430', '30:00-31:00 全=?']);
  refused(edit('nishiwaki', '翌5:00(日・祝は翌2:00)', '翌5:00(日・祝は別料金)'), /pattern-row-note 夜/);
  refused(edit('hita', '(土)以外は翌0:00まで', '(土)以外は500円'), /pattern-row-note 夜/);
});

test('曜日別の金額のマスは曜日の行に分け、書いていない曜日・祝日は "?"', () => {
  const read = readPatternTable(tableOf('osaka-fukushima'));
  assert.equal(bandsOf(read, 'B')[0], '11:00-18:00 sat+sun=220 fri=110 hol=? rest=?');
  assert.equal(bandsOf(read, 'A')[0], '11:00-18:00 全=110');
  const row = rowOf(tableOf('osaka-fukushima'));
  const table = row.tables.find((item) => item.plans[0].rows.length === 4);
  assert.deepEqual(table.plans[0].rows.map((item) => [item.days, item.prices]), [
    [['sat', 'sun'], [220, '?']], [['fri'], [110, '?']], [['hol'], ['?', '?']], [['rest'], ['?', '?']],
  ]);
  // 曜日が重なる・曜日と読めない語は読まない
  refused(edit('osaka-fukushima', '金110円', '土110円'), /pattern-row-note 昼/);
  refused(edit('osaka-fukushima', '金110円', '週110円'), /pattern-row-note 昼/);
  // 「平:220円／週:490円」のマスは rownotes.mjs で読む（tests/v3_maneki_rc）。この見本は、表の下の注記が途中で切れているので読まない
  refused(tableOf('hankyu-higashidori'), /pattern-note ※非会員の場合30分毎220円/);
});

test('終わりが CLOSE の行は SPEC の CLOSE。時刻は作らない', () => {
  assert.deepEqual(nights(tableOf('hiratsuka-asahi')).A, ['18:00-CLOSE 全=460']);
  for (const word of ['閉店', '閉店時間', 'LAST']) assert.deepEqual(nights(edit('hiratsuka-asahi', 'CLOSE', word)).A, ['18:00-CLOSE 全=460']);
  const row = rowOf(tableOf('hiratsuka-asahi'));
  assert.ok(row.tables.every((table) => table.bands.at(-1).to === 'CLOSE'));
  assert.equal(row.hours, undefined);
  for (const word of ['終日', '未定', 'CLOSE1時間前']) refused(edit('hiratsuka-asahi', 'CLOSE', word), /pattern-row-note 夜/);
  refused(tableOf('higashine'), /終日/);
});

test('CLOSE の表の下に閉店の時刻があれば、早い閉店までを帯にする（決まった文だけ）', () => {
  assert.deepEqual(nights(tableOf('ayase-terao')).A, ['18:00-27:00 全=490', '27:00-29:00 fri+sat=490 rest=?']);
  assert.deepEqual(nights(tableOf('iwaki-ekimae')).A, ['18:00-27:00 全=250', '27:00-29:00 全=?']);
  // 言い方が違えば読まない
  refused(edit('ayase-terao', '、その他は翌3:00までの営業です', '、その他は短縮営業です'), /pattern-note/);
});

test('行の境を僅かに越えた時刻は元の行に戻す。離れた時刻は戻さない', () => {
  assert.equal(bandsOf(readPatternTable(tableOf('hiroshima-itsukaichi')), 'A')[0], '11:00-18:00 全=220');
  assert.equal(bandsOf(readPatternTable(tableOf('uozu')), 'A')[0], '11:00-18:00 全=300');
  const moved = tableOf('uozu').map((token) => (norm(token[0]) === '18:00' && token[2] < 300 ? [token[0], token[1], token[2] + 5, token[3], token[4] + 5] : token));
  refused(moved, /pattern-time 昼/);
});

test('昼と夜の帯が重なり、公式に優先の文が無い表は、重なる時間の金額を出さない', () => {
  // どちらの料金か決まらない 18:00〜20:00 だけが "?"。昼だけの時間・夜だけの時間は、公式の表のとおり（2026-12-24）
  const read = readPatternTable(tableOf('hamura-ekimae'));
  assert.deepEqual(bandsOf(read, 'A'), ['12:00-18:00 全=350', '18:00-20:00 全=?', '20:00-29:00 全=550']);
  // パターンごとの終わりで重なる形も読まない（夜の終わりが翌日の昼の始まりを越える）
  refused(edit('annaka', '(BCE翌3:00)', '(BCE翌11:30)'), /pattern-band-overlap/);
});

test('読み足した表は店の行の検査に通り、一般はどの帯も "?"', () => {
  for (const name of ['chatan-mihama', 'tsuchiura-kohoku', 'kokubu', 'nishiwaki', 'hita', 'ayase-terao', 'toki', 'annaka']) {
    const row = rowOf(tableOf(name));
    for (const table of row.tables) for (const plan of table.plans) for (const item of plan.rows) assert.equal(item.prices[1], '?', name);
  }
});
