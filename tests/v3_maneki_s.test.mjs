// まねきねこ: 季節の時期に差し替わった、日付の無い料金表の扱い（scripts/v3/maneki/season.mjs）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadCautions } from '../scripts/v3/common.mjs';
import { addDays, validateRow } from '../scripts/v3/lib.mjs';
import { boundSeasonal } from '../scripts/v3/maneki/season.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';

const cautions = loadCautions();
const row = (periods = []) => ({ id: 'mn-x', status: 'priced', tables: [{}], schedule: { regular: { base: 0, periods }, solo: { base: '?', periods: [] } } });
const shop = (modified, pdf = 'https://example.com/%E5%BA%97-20261221.pdf') => ({ last_modified: modified && new Date(`${modified}T03:00:00Z`).toUTCString(), pdf });
const spans = (out) => out.schedule.regular.periods.map((p) => [p.from, p.to, p.table]);

// その日に使う表（番号・"?"）
const tableOn = (out, date, name = 'regular') => {
  const part = out.schedule[name];
  const period = part.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to));
  return period ? period.table : part.base;
};

test('季節の時期に差し替わった日付の無い表は、差し替わった日から、確かめた日の 2 日後まで。その先（2 月など）は不明', () => {
  const out = boundSeasonal(row(), shop('2026-12-20'), '2026-12-24', cautions);
  assert.equal(out.schedule.regular.base, '?');
  assert.deepEqual(spans(out), [['2026-12-20', '2026-12-26', 0]]);
  assert.deepEqual(out.schedule.solo, { base: '?', periods: [] });
  // 年末年始の日は、その間に差し替わったと分かる表でなければ使わない
  assert.deepEqual(spans(boundSeasonal(row(), shop('2026-12-20'), '2026-12-27', cautions)), [['2026-12-20', '2026-12-28', 0]]);
  assert.deepEqual(spans(boundSeasonal(row(), shop('2026-12-20'), '2027-01-02', cautions)), [['2026-12-20', '2026-12-28', 0], ['2027-01-04', '2027-01-04', 0]]);
  assert.deepEqual(spans(boundSeasonal(row(), shop('2026-12-30'), '2026-12-31', cautions)), [['2026-12-30', '2027-01-02', 0]]);
  // 季節の間に確かめた表は、季節の終わりを越えない
  assert.deepEqual(spans(boundSeasonal(row(), shop('2027-01-06'), '2027-01-11', cautions)), [['2027-01-06', '2027-01-12', 0]]);
  // 差し替わった日は日本時間（12/19 15:30 UTC は 12/20）
  assert.deepEqual(spans(boundSeasonal(row(), { ...shop(null), last_modified: 'Sat, 19 Dec 2026 15:30:00 GMT' }, '2026-12-22', cautions)), [['2026-12-20', '2026-12-24', 0]]);
});

test('年末の表を季節の後も出している店: 14 日後までは短い期間のまま。過ぎても出していれば通常の表', () => {
  for (const read of ['2027-01-13', '2027-01-26']) {
    const out = boundSeasonal(row(), shop('2026-12-20'), read, cautions);
    assert.equal(out.schedule.regular.base, '?', read);
    assert.equal(tableOn(out, read), 0);
    assert.equal(tableOn(out, addDays(read, 3)), '?');
    assert.equal(tableOn(out, '2027-02-10'), '?');
  }
  assert.equal(tableOn(boundSeasonal(row(), shop('2026-12-20'), '2027-01-27', cautions), '2027-02-10'), 0);
  // 季節の後に差し替わった表は、すぐ通常の表になる
  assert.equal(tableOn(boundSeasonal(row(), shop('2027-01-13'), '2027-01-15', cautions), '2027-02-10'), 0);
  // 始まりの 7 日前から季節の表とみなす（11/20 の 7 日前）
  assert.equal(boundSeasonal(row(), shop('2026-11-13'), '2026-11-25', cautions).schedule.regular.base, '?');
  assert.equal(boundSeasonal(row(), shop('2026-11-12'), '2026-11-25', cautions).schedule.regular.base, 0);
});

test('季節の前からの表: ふだんの日は通常の表。季節の幅の日は、確かめた日の 2 日後までのほかは不明', () => {
  const autumn = boundSeasonal(row(), shop('2026-10-25'), '2026-11-05', cautions);
  assert.deepEqual(['2026-11-05', '2026-11-19', '2026-11-20', '2026-12-26', '2027-01-12', '2027-01-13'].map((date) => tableOn(autumn, date)), [0, 0, '?', '?', '?', 0]);
  const winter = boundSeasonal(row(), shop('2026-10-25'), '2026-12-10', cautions);
  assert.deepEqual(['2026-12-10', '2026-12-12', '2026-12-13', '2026-12-31', '2027-02-10', '2027-05-01', '2027-06-20'].map((date) => tableOn(winter, date)), [0, 0, '?', '?', 0, '?', 0]);
  const eve = boundSeasonal(row(), shop('2026-10-25'), '2026-12-30', cautions);
  assert.deepEqual(['2026-12-30', '2026-12-31', '2027-01-04'].map((date) => tableOn(eve, date)), ['?', '?', '?']);
});

test('差し替わった日が無い・確かめた日より後なら、季節の間は確かめた日から短く使い、年末年始の日には使わない', () => {
  assert.deepEqual(spans(boundSeasonal(row(), shop(null), '2026-12-10', cautions)), [['2026-12-10', '2026-12-12', 0]]);
  for (const modified of [null, '2027-03-01']) assert.deepEqual(boundSeasonal(row(), shop(modified), '2026-12-30', cautions), { undatable: 'season-table' }, String(modified));
});

test('春の後と GW の前が重なる時期: 差し替わった日の入る季節で決める', () => {
  for (const [modified, read_] of [['2027-04-18', '2027-04-18'], ['2027-04-22', '2027-04-24'], ['2027-04-22', '2027-04-25'], ['2027-04-08', '2027-04-24']]) {
    const out = boundSeasonal(row(), shop(modified), read_, cautions);
    assert.equal(out.schedule.regular.base, '?', `${modified} ${read_}`);
    assert.equal(tableOn(out, read_), 0);
    assert.equal(tableOn(out, '2027-05-12'), '?');
  }
});

test('差し替わった日の無い表は、季節の後の 14 日も短い期間のまま', () => {
  assert.equal(boundSeasonal(row(), shop(null), '2027-01-20', cautions).schedule.regular.base, '?');
  assert.equal(boundSeasonal(row(), shop(null), '2027-01-27', cautions).schedule.regular.base, 0);
});

test('もう期間のある日は上書きしない。使える日が残らなければ、変換の誤りでなく「いつの料金か決まらない」にする', () => {
  const taken = [{ from: '2026-12-25', to: '2026-12-25', table: '?', label: '告知', reason: 'period_unknown' }];
  assert.deepEqual(spans(boundSeasonal(row(taken), shop('2026-12-20'), '2026-12-24', cautions)), [['2026-12-20', '2026-12-24', 0], ['2026-12-25', '2026-12-25', '?'], ['2026-12-26', '2026-12-26', 0]]);
  const all = [{ from: '2026-11-20', to: '2027-01-12', table: '?', label: '告知', reason: 'period_unknown' }];
  assert.deepEqual(boundSeasonal(row(all), shop('2026-12-20'), '2026-12-24', cautions), { undatable: 'season-table' });
  // 1 名様の表だけが残るときは、番号を詰める
  const two = row(all);
  two.tables = [{ a: 1 }, { b: 1 }];
  two.schedule.solo = { base: 1, periods: [] };
  const out = boundSeasonal(two, shop('2026-12-20'), '2026-12-24', cautions);
  assert.deepEqual(out.tables, [{ b: 1 }]);
  assert.equal(tableOn(out, '2026-12-24', 'solo'), 0);
});

test('実データの店（12/17 に差し替わったライオン通り店）は、2 月に金額を出さない', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-20261224.json', import.meta.url), 'utf8'));
  const [id, record] = Object.entries(fixture.shops).find(([key]) => key.includes('takamatsu-lion-dori'));
  const out = convertShop(id, record, { today: '2026-12-24', looks: new Set() });
  assert.deepEqual(validateRow(out, { name: 'maneki', idType: 'str' }), []);
  assert.equal(out.status, 'priced');
  for (const part of Object.values(out.schedule)) {
    assert.equal(part.base, '?');
    assert.ok(part.periods.every((period) => period.to !== null && period.to < '2026-12-29'));
  }
  // PDF の名前が期間の料金表なら、店ごと読まない（v3_maneki_au.test.mjs）
  const late = { ...record, pdf: 'https://example.com/2026%E5%B9%B4%E6%9C%AB%E5%B9%B4%E5%A7%8B%E6%96%99%E9%87%91.pdf', checked_at: Date.UTC(2027, 0, 14, 3) / 1000 };
  assert.deepEqual([convertShop(id, late, { today: '2027-01-14', looks: new Set() })].map((r) => [r.status, r.reason]), [['unknown', 'period_undatable']]);
});
