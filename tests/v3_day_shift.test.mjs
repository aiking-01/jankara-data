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

test('期間の始まりの日に「店舗に問い合わせ」になる店と、期間を出て通常の表が加わる店は挙げない', () => {
  const ahead = priced(0, [], { notices: [{ from: '2027-01-05', to: '2027-01-10', text: 'x' }] });
  assert.equal(why(ahead, unknown('contact_only')), null);
  assert.equal(why(priced(0, [period('2027-01-05', '2027-01-10', '?')]), unknown('contact_only')), null);
  assert.ok(why(priced(0, [], { notices: [{ from: '2027-01-08', to: '2027-01-10', text: 'x' }] }), unknown('contact_only'))); // まだ始まっていない
  assert.ok(why(ahead, unknown('contact_only'), { shopDay: DAY - 1 }));
  assert.ok(why(priced(0), unknown('notice_unclear')));
  const inside = { ...priced('?', [period('2027-01-04', '2027-01-08', 0)]), tables: [table(500)] };
  const outside = { ...priced(1, [period('2027-01-04', '2027-01-08', 0)]), tables: [table(500), table(300)] };
  assert.equal(why(inside, outside), null);
  assert.ok(why(inside, { ...outside, schedule: inside.schedule })); // 使わない表が増えた
});

test('通常の表がある店で、"?" の期間が消える・ずれる・増える形は挙げる', () => {
  const asked = priced(0, [period('2027-01-04', '2027-01-11', '?')]);
  assert.ok(why(asked, priced(0)));
  assert.ok(why(asked, priced(0, [period('2028-01-04', '2028-01-11', '?')])));
  assert.ok(why(priced(0), asked));
  assert.ok(why(asked, priced(0, [period('2027-01-04', '2027-01-08', '?')])));
  assert.equal(why(priced(0, [period('2027-10-01', '2027-10-05', '?')]), priced(0)), null); // 90 日より先
  // まねきねこの季節の表の枠（確かめた日の 2 日後まで）が 1 日動く形
  assert.equal(why(priced(0, [{ ...period('2026-12-20', '2027-01-06', 1), label: '季節の間' }, period('2027-01-07', '2027-01-12', '?')]),
    priced(0, [{ ...period('2026-12-20', '2027-01-07', 1), label: '季節の間' }, period('2027-01-08', '2027-01-12', '?')])), null);
  assert.ok(why(priced(0, [{ ...period('2026-12-20', '2027-01-06', 1), label: '季節の間' }, period('2027-01-07', '2027-01-12', '?')]),
    priced(0, [{ ...period('2026-12-20', '2027-01-09', 1), label: '季節の間' }, period('2027-01-10', '2027-01-12', '?')])));
  assert.ok(why(priced(0, [], { hours: { text: 'a' } }), priced(0, [], { hours: { text: 'b' } })));
});

test('期間の境目をまたいでいないのに、不明・通常の表が入れ替わる形は挙げる', () => {
  const far = [period('2026-12-20', '2027-01-20', 0)];
  assert.ok(why(priced('?', far), priced(1, far))); // 期間の途中で通常の表が決まる
  assert.ok(why(priced('?', far), priced(0, far)));
  assert.ok(why(priced('?', far), unknown('period_no_table')));
  assert.ok(why(unknown('period_no_table', { notices: [{ from: '2026-12-20', to: '2027-01-20', text: 'x' }] }), priced(0)));
  assert.equal(why(unknown('period_no_table', { notices: [{ from: '2026-12-20', to: '2027-01-04', text: 'x' }] }), priced(0)), null);
  assert.ok(why(unknown('period_no_table', { notices: [{ from: '2026-12-20', to: '2027-01-04', text: 'x' }] }), priced(0), { shopDay: DAY - 3 }));
  // 通常の表が前後とも "?" の店: 確認日より後の期間が消える・"?" の日に金額が出る
  const listed = priced('?', [period('2027-01-04', '2027-01-08', 0), period('2027-01-09', '2027-01-12', 1)]);
  assert.ok(why(listed, priced('?', [period('2027-01-04', '2027-01-08', 0)])));
  assert.ok(why(priced('?', [period('2027-01-04', '2027-01-08', 0)]), listed));
  assert.equal(why(priced('?', [period('2027-01-04', '2027-01-08', 0)]), priced('?', [period('2027-01-05', '2027-01-08', 0)])), null); // 確認日より前の日
});

test('確認日で切った期間の端は、期間の境目に数えない。季節の後に同じ表が通常の表に戻る形は挙げない', () => {
  // ジャンカラの行の形: 取得した日より前は "?"、取得した日から期間の終わりまでがその表
  const cut = (from, to) => priced('?', [{ from: null, to: L.addDays(from, -1), table: '?', label: '1/20まで の料金（取得した日より前の料金は確かめていない）', reason: 'period_unknown' }, period(from, to, 0)]);
  assert.equal(why(cut('2027-01-04', '2027-01-20'), cut('2027-01-05', '2027-01-20')), null);
  assert.ok(why(cut('2027-01-04', '2027-01-20'), unknown('period_no_table')));
  assert.ok(why(unknown('period_no_table'), cut('2027-01-05', '2027-01-20')));
  assert.equal(why(cut('2027-01-04', '2027-01-04'), unknown('period_no_table')), null);
  const season = priced('?', [{ ...period('2026-12-20', '2027-01-06', 1), label: '季節の時期の、日付の無い料金表（確かめた日の前後だけ）' }]);
  assert.equal(why(season, priced(1)), null);
  assert.ok(why(season, priced(0))); // 別の表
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
