// 別々に作った読み方を合わせたときの決まり（2026-12-24）。公式には行かない。実行: node --test tests/v3_merge_c.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';
import { convertShop as convertBigecho } from '../scripts/v3/bigecho.mjs';

const read = (path) => JSON.parse(readFileSync(new URL(`./fixtures/v3/${path}.json`, import.meta.url), 'utf8'));
const tableOn = (row, date) => {
  const part = row.schedule.regular;
  return part.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? part.base;
};
const layouts = read('maneki/shops-la-20261224');
const calendars = read('maneki/shops-a-20261224');
// 「パターンごと料金」の最初のページの表の下に注記を 1 行足した写しを読む（表の文字と、同じページの文の両方）
const withNote = ({ today, shops }, name, text) => {
  const id = `mn-${name}-store`;
  const shop = structuredClone(shops[id]);
  if (text) {
    const raw = shop.tables.find((table) => table?.some((token) => /コース名/.test(token[0])));
    const bottom = Math.max(...raw.map((token) => token[4]));
    raw.push([text, 60, bottom + 14, 400, bottom + 22]);
    const page = shop.notices.find((notice) => notice.table && /コース名/.test(notice.text ?? ''));
    if (page) page.text += ` ${text}`;
  }
  const row = convertShop(id, shop, { today, looks: new Set() });
  assert.deepEqual(L.validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};

test('まねきねこ: 表を作り直す写しに日ごとの営業時間の文があれば読まない（切った表が切る前に戻るため）', () => {
  for (const [name, notes] of [
    ['komatsu', ['※「C」の営業時間は翌3:00までとなります', '※月~金は12時オープンとなります']],
    ['saku', ['※月~金は12時オープンとなります']],
  ]) {
    assert.equal(withNote(layouts, name).status, 'priced', name);
    for (const text of notes) assert.equal(withNote(layouts, name, text).status, 'unknown', `${name} ${text}`);
  }
});

test('まねきねこ: 昼と夜でパターンの違う日は、営業時間の文が片方のパターンだけの話なら "?"', () => {
  const plain = withNote(calendars, 'kanazawa-arimatsu');
  assert.ok(Number.isInteger(tableOn(plain, '2026-12-04')));
  const row = withNote(calendars, 'kanazawa-arimatsu', '※「A」の営業時間は翌2:00までとなります');
  assert.equal(row.status, 'priced', row.detail);
  assert.equal(tableOn(row, '2026-12-04'), '?');
  assert.ok(Number.isInteger(tableOn(row, '2026-12-05')));
});

test('ビッグエコー: 曜日ごとの定休日の文があれば、表を使わない。「定休日なし」「年中無休」は止めない', () => {
  const { shops } = read('bigecho/rest_20261224');
  const convert = (id, text) => {
    const shop = structuredClone(shops[id]);
    if (text) shop.notice = `${shop.notice}\n${text}`;
    return convertBigecho('be-test', shop, { today: '2026-12-24', precedence: L.DEFAULT_PRECEDENCE });
  };
  for (const id of ['be-0470', 'be-1437', 'be-1177']) {
    assert.equal(convert(id).status, 'priced', id);
    for (const text of ['毎週水曜日は定休日です。', '定休日：水曜日', '第3水曜日はお休みです。', '毎週火曜日は休業いたします。']) assert.equal(convert(id, text).status, 'unknown', `${id} ${text}`);
    for (const text of ['定休日はありません。', '年中無休で営業しております。']) assert.equal(convert(id, text).status, 'priced', `${id} ${text}`);
  }
});
