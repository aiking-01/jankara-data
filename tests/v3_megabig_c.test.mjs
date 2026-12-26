// メガビッグの数字の無い店（scripts/v3/POLICIES.md 2.7）: 閉店した店は closed、30 分の表の無い店と期間の告知の店は金額を出さない。
// 見本は 2026-12-24 の元データから、必要な店だけを写したもの。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as MB from '../scripts/v3/megabig.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sample = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'megabig', 'c_shops_20261224.json'), 'utf8'));
const TODAY = '2026-12-24';
const copy = (value) => JSON.parse(JSON.stringify(value));
const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
const epoch = (iso) => Date.parse(`${iso}+09:00`) / 1000;
const registry = (name, updated = '2026-12-24T08:00:00') => ({ updated_at: epoch(updated), shops: [{ id: 'mb-1406', chain: 'メガビッグ', name }] });

test('閉店の日を過ぎて料金の記録の無い店は closed（金額は出さない）', () => {
  const closed = MB.closedShops(sample.registry, 'メガビッグ');
  assert.deepEqual(closed, { 'mb-1406': '2026-09-29' });
  const row = byId(MB.megabigRows(sample.shops, { today: TODAY, ids: ['mb-1406'], closed }))['mb-1406'];
  assert.deepEqual(row, { id: 'mb-1406', status: 'unknown', reason: 'closed', detail: '店の一覧の店名: 2026-09-29 で閉店' });
});

test('閉店と言えない店名・日付は closed にしない', () => {
  for (const [name, updated] of [
    ['天満本店'],
    ['天満本店【2026/9/29閉店予定】'],
    ['天満本店【9/29閉店】'],
    ['天満本店（閉店）'],
    ['天満本店【2026/2/30閉店】'], // 暦に無い日
    ['天満本店【2026/12/31閉店】'], // 一覧の更新日より後
    ['天満本店【2026/12/24閉店】'], // 閉店の日の当日
    ['天満本店【2026/9/29閉店】', '2026-09-29T08:00:00'],
  ]) {
    assert.deepEqual(MB.closedShops(registry(name, updated), 'メガビッグ'), {}, `${name} ${updated ?? ''}`);
  }
  assert.deepEqual(MB.closedShops(registry('天満本店【2026/9/29閉店】'), 'JOYJOY'), {}, '別のチェーン');
  assert.deepEqual(MB.closedShops({ shops: registry('天満本店【2026/9/29閉店】').shops }, 'メガビッグ'), {}, '更新日が無い');
  const rows = byId(MB.megabigRows({}, { today: TODAY, ids: ['mb-9999'], closed: {} }));
  assert.equal(rows['mb-9999'].reason, 'not_collected');
});

test('閉店の印の読み方は取得（update_megabig.py の CLOSED）と同じ: 全角の数字は読み、全角の「／」は読まない', () => {
  for (const name of ['天満本店【２０２６/９/２９閉店】', '天満本店【２０２６/9/２９閉店】']) {
    assert.deepEqual(MB.closedShops(registry(name), 'メガビッグ'), { 'mb-1406': '2026-09-29' }, name);
  }
  for (const name of ['天満本店【２０２６／９／２９閉店】', '天満本店【２０２６/２/３０閉店】', '天満本店【２０２６/１２/３１閉店】', '天満本店[2026/9/29閉店]']) {
    assert.deepEqual(MB.closedShops(registry(name), 'メガビッグ'), {}, name);
  }
});

test('料金の記録が残っている店の行は、閉店の印で変えない', () => {
  const without = byId(MB.megabigRows(sample.shops, { today: TODAY }));
  const marked = byId(MB.megabigRows(sample.shops, { today: TODAY, closed: { 'mb-0907': '2026-09-29' } }));
  assert.deepEqual(marked, without);
});

test('run は店の一覧の閉店の印を読み、変換する日で変えない', () => {
  const root = mkdtempSync(join(tmpdir(), 'mbc-'));
  try {
    mkdirSync(join(root, 'source'));
    writeFileSync(join(root, 'source', 'megabig_prices.json'), JSON.stringify({ shops: sample.shops }));
    writeFileSync(join(root, 'chains.json'), JSON.stringify(sample.registry));
    const first = byId(MB.run({ root, today: TODAY, out: join(root, 'a.jsonl') }).rows);
    MB.run({ root, today: '2027-03-01', out: join(root, 'b.jsonl') });
    assert.equal(first['mb-1406'].reason, 'closed');
    assert.equal(readFileSync(join(root, 'a.jsonl'), 'utf8'), readFileSync(join(root, 'b.jsonl'), 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('30 分の表の無い記録は unreadable のまま。ページの文を残した記録でも、金額も「数字なし」も言わない', () => {
  const missing = sample.shops['mb-0907'];
  assert.equal(missing.missing, 'no-slot-table');
  const withText = {
    ...copy(missing),
    page_text: {
      notices: ['年末年始の料金は 30分500円です'], links: [], images: [], skipped: [], tables: 1,
      sections: copy(sample.shops['mb-1386'].sections),
    },
  };
  for (const shop of [missing, withText]) {
    const row = MB.megabigRow('mb-0907', shop, { today: TODAY });
    assert.deepEqual(row, { id: 'mb-0907', status: 'unknown', reason: 'unreadable', detail: 'missing: no-slot-table' });
  }
});

test('30 分の表の無いページに期間の告知だけがある店は、期間の告知で不明（2026-12-26 の実文）。告知が無い・別の表がある・切った文は unreadable', () => {
  const at = Date.parse('2026-12-25T09:00:00+09:00') / 1000;
  const row = (lines, extra = {}, checked = at) => {
    const text = ['料金案内', '20種類以上のアルコールとソフトドリンクの飲み放題付き', ...lines].join('\n');
    const page_text = { text, text_length: text.length, notices: ['料金案内', '20種類以上のアルコールとソフトドリンクの飲み放題付き', lines.join(' ')], links: [], images: [], sections: [], skipped: [], tables: 0, ...extra };
    return MB.megabigRow('mb-0907', { ...copy(sample.shops['mb-0907']), checked_at: checked, page_text }, { today: TODAY });
  };
  const real = [
    ['アルコール・ソフトドリンク', '飲み放題込み料金', '12月4日(金)以降は年末年始料金を導入させていただいております。', '＜年末年始特別料金はこちら＞'],
    ['※12月1日(火)～1月3日(日)年末料金になります。', '詳細は店舗までお問い合わせ下さい。', '※全日10時OPENになります。'],
    ['2026年12月1日(火)～年末年始特別料金となっております。', '料金は店舗にお問い合わせください。'],
  ];
  for (const lines of real) {
    const got = row(lines);
    assert.deepEqual([got.status, got.reason, got.tables], ['unknown', 'period_no_table', undefined], lines[0]);
    for (const extra of [{ tables: 1 }, { text_length: 9999 }, { notices: null }, { links: ['https://megakara.jp/wp-content/uploads/price.pdf'] }]) assert.equal(row(lines, extra).reason, 'unreadable', JSON.stringify(extra));
  }
  assert.equal(row(['料金は店舗にお問い合わせください。']).reason, 'unreadable');
  for (const line of ['30分 一般 平日 480円', '30分 ４８０円', '平日 480（税込）', '￥480']) assert.equal(row([...real[1], line]).reason, 'unreadable', `文字の金額を読めていない: ${line}`);
  // 期間が終わった後に取ったページなら、期間の告知のせいとは言えない
  assert.equal(row(real[1], {}, at + 20 * 86400).reason, 'unreadable');
});

test('表の欄（見出し・時間帯・題・注記・列・行）が欠けた・型の違う記録は、金額を出さない', () => {
  const good = copy(sample.shops['mb-1386']);
  good.checked_at = Date.parse('2027-01-20T09:00:00+09:00') / 1000; // 告知の期間が終わった後
  const row = (shop) => MB.megabigRow('mb-1386', shop, { today: TODAY });
  assert.equal(row(good).status, 'priced');
  for (const key of ['heading', 'time', 'title', 'note', 'header', 'rows']) {
    for (const change of [(s) => { delete s[key]; }, (s) => { s[key] = null; }, (s) => { s[key] = 0; }]) {
      const shop = copy(good);
      change(shop.sections[2]);
      assert.deepEqual([row(shop).status, row(shop).reason, row(shop).tables], ['unknown', 'not_collected', undefined], key);
    }
  }
  assert.equal(row({ ...copy(good), sections: null }).reason, 'not_collected');
});

test('期間の告知の店は、金額も「数字なし」の印も出さない', () => {
  const rows = byId(MB.megabigRows(sample.shops, { today: TODAY }));
  for (const id of ['mb-0937', 'mb-1379', 'mb-1386', 'mb-1389', 'mb-1405']) {
    assert.deepEqual([rows[id].status, rows[id].reason, rows[id].tables], ['unknown', 'period_no_table', undefined], id);
    assert.ok(!rows[id].detail.startsWith('公式に数字なし'), id);
    assert.ok(sample.shops[id].links.includes('https://megakara.jp/price/2026winter/'), `${id}: 期間の料金の別のページがある`);
  }
});
