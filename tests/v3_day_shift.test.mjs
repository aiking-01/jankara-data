// 確認日時だけを進めた行の比べ（tests/fixtures/v3/day_shift.mjs）が、本当の誤りを挙げ、期間の出入りは挙げないことの確かめ
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import { unexplained } from './fixtures/v3/day_shift.mjs';

const DAY = L.dayNumber('2027-01-05');
const table = (yen) => ({ plans: [{ rows: [{ prices: [yen] }] }] });
const period = (from, to, n) => ({ from, to, table: n, label: 'x' });
const priced = (base, periods = [], extra = {}) => ({ id: 'x', status: 'priced', tables: [table(300), table(500)], schedule: { regular: { base, periods } }, ...extra });
const unknown = (reason, extra = {}) => ({ id: 'x', status: 'unknown', reason, ...extra });
const why = (before, after, options) => unexplained(before, after, DAY, options);

test('期間の出入りで変わる形は挙げない', () => {
  assert.equal(why(priced(0), priced('?', [period('2027-01-04', '2027-01-08', 0)])), null); // 通常の表が "?" になる
  assert.equal(why(priced('?', [period('2027-01-04', '2027-01-08', 1)]), priced(1)), null);
  assert.equal(why(unknown('contact_only'), unknown('notice_unclear')), null);
  assert.equal(why(unknown('period_no_table'), unknown('unreadable')), null);
  assert.equal(why(priced(0), unknown('period_no_table')), null);
  assert.equal(why(unknown('period_no_table'), priced(0)), null);
  assert.equal(why(priced('?', [period('2026-12-20', '2027-01-02', 0)]), unknown('unreadable')), null); // 日付つきの表が終わった
  assert.equal(why(unknown('contact_only'), priced(0), { opened: true }), null);
  assert.equal(why(unknown('contact_only'), unknown('unreadable'), { opened: true }), null);
  assert.equal(why(priced(0, [], { notes: ['a'] }), priced(0, [], { notes: ['b'] })), null);
});

test('金額・条件・表の中身が変わる、変換に失敗する、理由なく金額が現れる・消える形は挙げる', () => {
  const other = (row) => ({ ...row, tables: [table(310), table(500)] });
  assert.ok(why(priced(0), other(priced(0))));
  assert.ok(why(priced('?', [period('2027-01-04', '2027-01-08', 0)]), other(priced('?', [period('2027-01-04', '2027-01-08', 0)])))); // 通常の表が "?" でも
  assert.ok(why(priced(0), priced(1))); // 同じ日に別の表
  assert.ok(why(priced(0, [period('2027-01-10', '2027-01-12', 1)]), priced(0)));
  for (const key of ['fees', 'order_requirements', 'min_stay', 'drink_bar', 'price_hint']) {
    assert.ok(why(priced(0, [], { [key]: [1] }), priced(0, [], { [key]: [2] })), key);
    assert.ok(why(priced(0, [], { [key]: [1] }), priced(0)), key);
  }
  assert.ok(why(unknown('contact_only', { price_hint: { min: 100 } }), unknown('contact_only', { price_hint: { min: 200 } })));
  assert.ok(why(priced(0), unknown('conversion_error')));
  assert.ok(why(unknown('contact_only'), unknown('conversion_error'), { opened: true }));
  assert.ok(why(priced(0), unknown('unreadable'))); // 残っている日の金額が消えた
  for (const reason of ['closed', 'not_collected', 'unreadable']) assert.ok(why(unknown('contact_only'), unknown(reason)), reason);
  assert.ok(why(unknown('contact_only'), priced(0)));
  assert.ok(why(unknown('unreadable'), priced(0)));
  assert.ok(why(undefined, undefined)); // 本体が作れなかった
  const solo = { ...priced(0), schedule: { regular: { base: 0, periods: [] }, solo: { base: 1, periods: [] } } };
  assert.ok(why(solo, priced(0)));
});
