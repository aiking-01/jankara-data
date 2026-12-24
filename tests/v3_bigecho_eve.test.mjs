// ビッグエコー: 金曜の列が無い表で、平日の祝前日を月〜木の金額にしない（POLICIES 2.6「金曜も祝前日も無い表」）
import test from 'node:test';
import assert from 'node:assert/strict';
import { tableFromV2 } from '../scripts/v3/bigecho.mjs';
import { dateAttrs, pickRows } from '../scripts/v3/lib.mjs';

const HOLIDAYS = new Set(['2027-02-11', '2027-02-23']);
const row = (day, price) => ({ day, prices: price === null ? {} : { 会員: price } });
const slot = (days) => tableFromV2([{ band: '30分', plans: [{ name: '30分', hours: '18:00～CLOSE', drink: 'ドリンクバー付', days }] }]).plans[0].rows;
const pricesOn = (rows, date) => {
  const { chosen, extra } = pickRows(rows, dateAttrs(date, HOLIDAYS));
  return [...chosen, ...extra].map((item) => item.prices[0]);
};

test('月〜木と土日祝だけの表は、平日の祝前日と金曜を不明にする', () => {
  const rows = slot([row('土日祝', 490), row('月火水木', 360), row('平日', null)]);
  assert.deepEqual(pricesOn(rows, '2027-02-09'), [360]); // 火曜
  assert.deepEqual(pricesOn(rows, '2027-02-10'), [360, '?']); // 水曜の祝前日。1 つに決めない
  assert.deepEqual(pricesOn(rows, '2027-02-11'), [490]); // 木曜の祝日
  assert.deepEqual(pricesOn(rows, '2027-02-12'), ['?']); // 金曜
  assert.deepEqual(pricesOn(rows, '2027-02-13'), [490]);
});

test('月〜木のフリータイム（ほかの曜日は提供なし）も、祝前日は提供ありと言わない', () => {
  const days = [row('月火水木日祝', 2200), row('平日', null)];
  const { rows } = tableFromV2([{ band: 'フリータイム', plans: [{ name: 'フリータイム', hours: '18:00～27:00', drink: 'ドリンクバー付', days }] }]).plans[0];
  assert.deepEqual(pricesOn(rows, '2027-02-10'), [2200, '?']);
  assert.deepEqual(pricesOn(rows, '2027-02-12'), [null]); // 金曜は表に無い
});

test('金曜か祝前日の列がある表・曜日の抜けが無い表には足さない', () => {
  for (const days of [
    [row('土日祝', 490), row('月火水木金', 360)],
    [row('金土日祝', 490), row('月火水木', 360)],
    [row('金土日祝祝前', 490), row('月火水木', 360)],
    [row('土日祝', 490), row('月火水木金祝前', 360)],
    [row('土日', 490), row('平日', 360)],
  ]) {
    const rows = slot(days);
    assert.equal(rows.length, days.length, JSON.stringify(rows));
  }
});
