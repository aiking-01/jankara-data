// scripts/v3/common.mjs と data/v3/policies.json の試験。通信しない。今日の日付は引数で渡す（今日に頼らない）。
// 動きの試験は固定の写し tests/fixtures/v3/policies_fixed.json（2026-11-30 の policies.json）で行う。
// 実ファイル data/v3/policies.json は「自分の検査に通る」「作った common が schema・lib の検査に通る」「POLICIES.md と食い違わない」だけを確かめ、
// 年・期限・規則の値には縛らない（POLICIES.md の保守で毎日の公開の前の試験が落ちないように。SPEC-03）。
// 実行: node --test tests/v3_common.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as L from '../scripts/v3/lib.mjs';
import * as C from '../scripts/v3/common.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMMON = join(ROOT, 'scripts', 'v3', 'common.mjs');
const LIB = join(ROOT, 'scripts', 'v3', 'lib.mjs');
const POLICIES_MD = join(ROOT, 'scripts', 'v3', 'POLICIES.md');
const FIXED = join(ROOT, 'tests', 'fixtures', 'v3', 'policies_fixed.json');
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const TODAY = '2026-11-30';

const policies = () => structuredClone(C.loadPolicies(FIXED)); // 固定の写し
const realPolicies = () => structuredClone(C.loadPolicies()); // 実ファイル
const mmdd = (list) => list.map((date) => date.slice(5)).join(' ');

// ---- 祝日: 内閣府の一覧（2024〜2028 年）との一致 ----

// 内閣府「国民の祝日」の一覧（振替休日と国民の休日を含む）。2024・2025 年は公表済みの一覧、2026〜2028 年は規則から人が数えた値
const OFFICIAL = {
  2024: '01-01 01-08 02-11 02-12 02-23 03-20 04-29 05-03 05-04 05-05 05-06 07-15 08-11 08-12 09-16 09-22 09-23 10-14 11-03 11-04 11-23',
  2025: '01-01 01-13 02-11 02-23 02-24 03-20 04-29 05-03 05-04 05-05 05-06 07-21 08-11 09-15 09-23 10-13 11-03 11-23 11-24',
  2026: '01-01 01-12 02-11 02-23 03-20 04-29 05-03 05-04 05-05 05-06 07-20 08-11 09-21 09-22 09-23 10-12 11-03 11-23',
  2027: '01-01 01-11 02-11 02-23 03-21 03-22 04-29 05-03 05-04 05-05 07-19 08-11 09-20 09-23 10-11 11-03 11-23',
  2028: '01-01 01-10 02-11 02-23 03-20 04-29 05-03 05-04 05-05 07-17 08-11 09-18 09-22 10-09 11-03 11-23',
};

test('2024〜2028 年の祝日が内閣府の一覧と同じ', () => {
  for (const [year, expected] of Object.entries(OFFICIAL)) {
    assert.equal(mmdd(C.nationalHolidays(Number(year))), expected, `${year} 年`);
  }
});

test('春分・秋分の日は年ごとに違う（春分 2026=3/20・2027=3/21・2028=3/20、秋分 2026=9/23・2027=9/23・2028=9/22）', () => {
  const named = (year, name) => C.nationalHolidayList(year).find((item) => item.name === name).date;
  const expected = {
    2024: ['03-20', '09-22'], 2025: ['03-20', '09-23'], 2026: ['03-20', '09-23'], 2027: ['03-21', '09-23'],
    2028: ['03-20', '09-22'], 2029: ['03-20', '09-23'], 2030: ['03-20', '09-23'], 2031: ['03-21', '09-23'], 2032: ['03-20', '09-22'],
  };
  for (const [year, [spring, autumn]] of Object.entries(expected)) {
    assert.equal(named(Number(year), '春分の日'), `${year}-${spring}`, `${year} 春分`);
    assert.equal(named(Number(year), '秋分の日'), `${year}-${autumn}`, `${year} 秋分`);
  }
});

test('振替休日: 日曜の祝日のあと、最初の祝日でない日（5/3 が日曜なら 5/6、春分が日曜なら翌日）', () => {
  const substitutes = (year) => C.nationalHolidayList(year).filter((item) => item.kind === 'substitute').map((item) => item.date);
  assert.deepEqual(substitutes(2026), ['2026-05-06']); // 5/3 が日曜。5/4・5/5 は祝日なので 5/6
  assert.deepEqual(substitutes(2027), ['2027-03-22']); // 春分 3/21 が日曜
  assert.deepEqual(substitutes(2028), []); // 日曜の祝日が無い
  assert.deepEqual(substitutes(2025), ['2025-02-24', '2025-05-06', '2025-11-24']);
  assert.deepEqual(substitutes(2024), ['2024-02-12', '2024-05-06', '2024-08-12', '2024-09-23', '2024-11-04']);
  // 振替休日が土日や祝日に重ならない
  for (let year = 2022; year <= 2099; year += 1) {
    const base = new Set(C.nationalHolidayList(year).filter((item) => item.kind === 'holiday').map((item) => item.date));
    for (const date of substitutes(year)) {
      assert.ok(!base.has(date), `${date} は国民の祝日と重なる`);
      assert.notEqual(L.weekdayOf(date), 'sun', `${date} は日曜`);
    }
  }
});

test('国民の休日: 前日と翌日が祝日の平日（2026-09-22、2032-09-21）。日曜は除く', () => {
  const bridges = (year) => C.nationalHolidayList(year).filter((item) => item.kind === 'bridge').map((item) => item.date);
  assert.deepEqual(bridges(2026), ['2026-09-22']); // 敬老の日 9/21 と秋分 9/23
  assert.deepEqual(bridges(2032), ['2032-09-21']); // 敬老の日 9/20 と秋分 9/22
  assert.deepEqual(bridges(2027), []);
  assert.deepEqual(bridges(2028), []);
  assert.ok(C.nationalHolidays(2026).includes('2026-09-22'));
  assert.ok(!C.nationalHolidays(2027).includes('2027-09-21') && !C.nationalHolidays(2027).includes('2027-09-22'));
  for (let year = 2022; year <= 2099; year += 1) {
    for (const date of bridges(year)) assert.notEqual(L.weekdayOf(date), 'sun', `${date} は日曜`);
  }
});

test('1/1 は祝日。12/29・12/30・12/31・1/3 は祝日でない（全年）。1/2 は 1/1 が日曜の年の振替休日だけ', () => {
  for (let year = C.HOLIDAY_YEAR_RANGE.min; year <= C.HOLIDAY_YEAR_RANGE.max; year += 1) {
    const dates = new Set(C.nationalHolidays(year));
    assert.ok(dates.has(`${year}-01-01`), `${year}-01-01`);
    for (const md of ['12-29', '12-30', '12-31', '01-03']) assert.ok(!dates.has(`${year}-${md}`), `${year}-${md}`);
    // 年末年始を理由に祝日を足さない。1/2 が祝日なのは、1/1 が日曜で振替休日になる年だけ（内閣府の一覧と同じ）
    assert.equal(dates.has(`${year}-01-02`), L.weekdayOf(`${year}-01-01`) === 'sun', `${year}-01-02`);
  }
  assert.ok(C.nationalHolidays(2023).includes('2023-01-02')); // 2023-01-01 は日曜
  for (const year of [2026, 2027, 2028]) assert.ok(!C.nationalHolidays(year).includes(`${year}-01-02`));
});

test('12/31 は祝前日（翌日が 1/1）で祝日ではない。1/1 の前日が日曜でも土曜でも同じ', () => {
  const set = new Set(['2026', '2027', '2028'].flatMap((y) => C.nationalHolidays(Number(y))));
  const attrs = L.dateAttrs('2026-12-31', set);
  assert.ok(attrs.includes('thu') && attrs.includes('pre_hol') && !attrs.includes('hol'));
  assert.deepEqual(L.dateAttrs('2027-12-31', set).filter((a) => a === 'hol'), []);
  assert.ok(L.dateAttrs('2027-12-31', set).includes('pre_hol')); // 2028-01-01 は祝日
  assert.ok(L.dateAttrs('2027-01-01', set).includes('hol')); // 金曜の元日
});

test('どの年も昇順・重複なし・その年の日付・40 件以内で、common の schema に通る', () => {
  for (let year = C.HOLIDAY_YEAR_RANGE.min; year <= C.HOLIDAY_YEAR_RANGE.max; year += 1) {
    const dates = C.nationalHolidays(year);
    assert.ok(dates.length >= 16 && dates.length <= 40, `${year}: ${dates.length} 件`);
    assert.deepEqual(dates, [...new Set(dates)].sort());
    assert.ok(dates.every((date) => date.startsWith(`${year}-`) && L.isDate(date)));
  }
  const row = { id: 'holidays/2026', kind: 'holidays', year: 2026, dates: C.nationalHolidays(2026), source: 's', retrieved: TODAY };
  assert.deepEqual(L.validateCommonLine(row), []);
});

test('春分・秋分の式が使えない年は計算しない（2021 以前と 2100 以降は例外）', () => {
  for (const year of [2019, 2020, 2021, 2100, 2026.5, '2026']) assert.throws(() => C.nationalHolidays(year), RangeError, String(year));
});

test('祝日の月曜は祝日・祝日の前日は祝前日として lib の dateAttrs に渡る（2026-11-23 と 11-22）', () => {
  const set = new Set(C.nationalHolidays(2026));
  assert.deepEqual(L.dateAttrs('2026-11-23', set), ['mon', 'hol']);
  assert.ok(L.dateAttrs('2026-11-22', set).includes('pre_hol'));
  assert.ok(L.dateAttrs('2026-09-22', set).includes('hol'), '国民の休日は祝日');
  assert.ok(L.dateAttrs('2026-05-06', set).includes('hol'), '振替休日は祝日');
});

// ---- common の組み立て ----

test('policies から作った common が lib の検査に通り、行の id が決まっている（固定の写し）', () => {
  const { rows, warnings } = C.buildCommonRows(policies(), { today: TODAY });
  assert.deepEqual(warnings, []);
  const dir = mkdtempSync(join(tmpdir(), 'v3common-'));
  try {
    const out = join(dir, 'common.jsonl');
    const written = C.buildCommon({ policiesPath: FIXED, out, today: TODAY });
    assert.equal(written.count, rows.length);
    const { errors, header, rows: read } = L.checkLines(readFileSync(out, 'utf8'), { name: 'common' });
    assert.deepEqual(errors, []);
    assert.deepEqual(header, { format: 3, id_type: 'str', kind: 'common', name: 'common', schema: 1 });
    assert.deepEqual(read.map((row) => row.id), [
      'chain/banban', 'chain/bigecho', 'chain/cotedazur', 'chain/jankara', 'chain/joyjoy', 'chain/joysound', 'chain/kan',
      'chain/maneki', 'chain/megabig', 'chain/round1', 'chain/utahiro',
      'holidays/2026', 'holidays/2027', 'holidays/2028', 'seasons', 'settings',
    ]);
    const check = spawnSync(process.execPath, [LIB, 'check', out], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stdout + check.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings・seasons・祝日の行の中身（60 日・14 日・年末年始 12-29〜01-03・retrieved は計算した日）', () => {
  const rows = new Map(C.buildCommonRows(policies(), { today: TODAY }).rows.map((row) => [row.id, row]));
  assert.deepEqual(rows.get('settings'), { id: 'settings', kind: 'settings', horizon_days: 60, stale_days: 14 });
  assert.deepEqual(rows.get('seasons').seasons, [{ id: 'nenmatsu', label: '年末年始', from: '12-29', to: '01-03' }]);
  for (const year of [2026, 2027, 2028]) {
    const row = rows.get(`holidays/${year}`);
    assert.equal(row.year, year);
    assert.deepEqual(row.dates, C.nationalHolidays(year));
    assert.equal(row.retrieved, '2026-11-30');
    assert.match(row.source, /計算/);
    assert.match(row.source, /未了/, '公式の一覧と照合していないことを書く');
  }
});

test('出力は today に依らず同じ（期限の内側なら毎日変わらない）', () => {
  const a = C.buildCommonRows(policies(), { today: '2026-11-30' }).rows;
  const b = C.buildCommonRows(policies(), { today: '2027-03-15' }).rows;
  assert.deepEqual(a, b);
  assert.deepEqual(a, structuredClone(a)); // 呼ぶたびに policies を書き換えない
});

test('出力の規則に expires を書かない（schema が許さない）', () => {
  const { rows } = C.buildCommonRows(policies(), { today: TODAY });
  assert.ok(!JSON.stringify(rows).includes('"expires"'));
});

test('根拠の期限を過ぎた規則は unknown にして警告する。期限の内側の規則はそのまま', () => {
  const p = policies();
  const rule = p.chains.kan.rules.solo;
  const after = C.buildCommonRows(p, { today: '2027-06-01' });
  const kan = after.rows.find((row) => row.id === 'chain/kan');
  assert.equal(kan.rules.solo, 'unknown');
  assert.equal(kan.rules.customers, 'unknown');
  assert.ok(after.warnings.some((w) => w.includes('chain/kan') && w.includes('solo') && w.includes(rule.expires)));
  const on = C.buildCommonRows(p, { today: rule.expires }); // 期限の当日はまだ有効
  assert.equal(on.rows.find((row) => row.id === 'chain/kan').rules.solo.v, 'same');
  assert.ok(!on.warnings.some((w) => w.includes('unknown にしました')), on.warnings.join('\n'));
  assert.ok(on.warnings.some((w) => w.includes('chain/kan') && w.includes('solo') && w.includes('あと 0 日')), '当日は切れる前の警告');
});

test('祝日の一覧の照合期限を過ぎたら警告する。今年が一覧に無ければ作らない', () => {
  const p = policies();
  const late = C.buildCommonRows(p, { today: '2027-07-01' });
  assert.ok(late.warnings.some((w) => w.includes('祝日の一覧') && w.includes(p.holidays.expires)));
  assert.throws(() => C.buildCommonRows(p, { today: '2029-01-02' }), /今年（2029）/);
  assert.throws(() => C.buildCommonRows(p, { today: '2025-12-31' }), /今年（2025）/);
  // 来年が一覧に無くなる年（2028）は警告
  const edge = C.buildCommonRows(p, { today: '2028-02-01' });
  assert.ok(edge.warnings.some((w) => w.includes('来年（2029）')));
  assert.ok(!C.buildCommonRows(p, { today: '2027-02-01' }).warnings.some((w) => w.includes('来年')));
});

test('--strict は警告があると書かない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'v3common-'));
  try {
    const out = join(dir, 'common.jsonl');
    assert.throws(() => C.buildCommon({ policiesPath: FIXED, out, today: '2027-07-01', strict: true }), /警告があるので書きません/);
    assert.throws(() => readFileSync(out), /ENOENT/);
    const run = spawnSync(process.execPath, [COMMON, '--policies', FIXED, '--today', '2027-07-01', '--out', out], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /::warning::/);
    const bad = spawnSync(process.execPath, [COMMON, '--policies', FIXED, '--today', '2029-01-02', '--out', out], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /::error::/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- policies.json の検査 ----

test('実ファイル: policies.json が自分の検査に通る。全チェーンに 7 つの規則がある', () => {
  assert.deepEqual(C.policyErrors(realPolicies()), []);
  for (const [name, chain] of Object.entries(realPolicies().chains)) {
    for (const key of C.RULE_KEYS) assert.ok(Object.hasOwn(chain.rules, key), `${name}.${key}`);
  }
});

test('根拠の無い規則・期限の無い規則・日付の誤りを policyErrors が拒む', () => {
  const errorsFor = (edit) => {
    const p = policies();
    edit(p);
    return C.policyErrors(p).join(' / ');
  };
  assert.match(errorsFor((p) => delete p.chains.jankara.rules.solo.basis), /根拠のない規則は "unknown"/);
  assert.match(errorsFor((p) => { p.chains.jankara.rules.solo.src = ''; }), /src/);
  assert.match(errorsFor((p) => delete p.chains.jankara.rules.solo.expires), /根拠の期限/);
  assert.match(errorsFor((p) => { p.chains.jankara.rules.solo.expires = '2026-11-03'; }), /checked より後/);
  assert.match(errorsFor((p) => { p.chains.jankara.rules.solo.expires = '2030-01-01'; }), /366 日以内/);
  assert.match(errorsFor((p) => { p.chains.jankara.rules.solo.checked = '2026-02-30'; }), /確かめた日/);
  assert.match(errorsFor((p) => delete p.chains.kan.rules.after_plan), /規則が要ります/);
  assert.match(errorsFor((p) => { p.chains.kan.rules.guess = 'unknown'; }), /知らない規則/);
  assert.match(errorsFor((p) => { p.holidays.years = [2026, 2028]; }), /続けて/);
  assert.match(errorsFor((p) => { p.seasons[0].from = '02-30'; }), /月日/);
  assert.match(errorsFor((p) => { p.holidays.expires = 'x'; }), /holidays.expires/);
});

test('注意する幅（cautions）: 実ファイルが 5 つそろい、policyErrors が誤りを拒む。common の行には出さない（U-04）', () => {
  const real = realPolicies();
  assert.deepEqual(real.cautions.map((item) => item.id), ['haru', 'gw', 'natsu', 'obon', 'fuyu']);
  assert.deepEqual(C.loadCautions(), real.cautions);
  const errorsFor = (edit) => {
    const p = policies();
    edit(p);
    return C.policyErrors(p).join(' / ');
  };
  assert.deepEqual(C.policyErrors(policies()), []);
  assert.match(errorsFor((p) => delete p.cautions), /cautions: 注意する幅の配列/);
  assert.match(errorsFor((p) => { p.cautions = []; }), /cautions/);
  assert.match(errorsFor((p) => { p.cautions[0].from = '02-30'; }), /cautions\[0\]\.from.*月日/);
  assert.match(errorsFor((p) => { p.cautions[1].to = 'x'; }), /cautions\[1\]\.to/);
  assert.match(errorsFor((p) => { p.cautions[2].basis = ''; }), /cautions\[2\]\.basis/);
  assert.match(errorsFor((p) => { p.cautions[3].label = ''; }), /cautions\[3\]\.label/);
  assert.match(errorsFor((p) => { p.cautions[4].id = 'gw'; }), /同じ id/);
  assert.match(errorsFor((p) => { p.cautions[4].id = 'xmas'; }), /cautions\[4\]\.id/);
  assert.match(errorsFor((p) => { p.cautions.pop(); }), /fuyu がありません/);
  assert.match(errorsFor((p) => { p.cautions[0].to = p.cautions[0].from; }), /from と違う日/);
  // common の行・本体には出さない
  const { rows } = C.buildCommonRows(policies(), { today: TODAY });
  assert.ok(!JSON.stringify(rows).includes('cautions'));
  assert.ok(!JSON.stringify(rows).includes('公式に日付なし'));
  assert.deepEqual(C.buildCommonRows(policies(), { today: TODAY }).rows, rows);
});

test('規則の値が schema・lib の検査に通らなければ common を作らない', () => {
  const p = policies();
  p.chains.maneki.rules.customers = { v: { classes: ['会員', '一般'], map: { 会員: '一般' } }, basis: 'b', src: 's', checked: TODAY, expires: '2027-05-31' };
  assert.throws(() => {
    const { rows } = C.buildCommonRows(p, { today: TODAY });
    L.writeLines(join(tmpdir(), 'never-written-common.jsonl'), 'common', rows);
  }, /置き換えません/);
});

// ---- 実ファイルから作った common（年・期限・規則の値には縛らない） ----

test('実ファイル: policies.json から作った common が schema・lib の検査とコマンドの check に通る（祝日の年のどの日でも）', () => {
  const p = realPolicies();
  const dir = mkdtempSync(join(tmpdir(), 'v3common-'));
  try {
    // 年の初め・終わりの日。期限を過ぎた規則は unknown になるが、それでも検査に通る
    for (const today of [`${p.holidays.years[0]}-01-01`, `${p.holidays.years.at(-1)}-12-31`]) {
      const out = join(dir, 'common.jsonl');
      const { rows } = C.buildCommonRows(p, { today });
      for (const row of rows) assert.deepEqual(L.validateCommonLine(row), [], `${today} ${row.id}`);
      C.buildCommon({ out, today });
      const { errors, rows: read } = L.checkLines(readFileSync(out, 'utf8'), { name: 'common' });
      assert.deepEqual(errors, [], today);
      const ids = read.map((row) => row.id);
      for (const id of ['settings', 'seasons', ...p.holidays.years.map((year) => `holidays/${year}`), ...Object.keys(p.chains).map((name) => `chain/${name}`)]) {
        assert.ok(ids.includes(id), `${today}: ${id}`);
      }
      const check = spawnSync(process.execPath, [LIB, 'check', out], { encoding: 'utf8' });
      assert.equal(check.status, 0, check.stdout + check.stderr);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('実ファイル: 確定の規則はすべて、根拠・出どころ・確かめた日・期限を持つ', () => {
  for (const [name, chain] of Object.entries(realPolicies().chains)) {
    for (const [key, rule] of Object.entries(chain.rules)) {
      if (rule === 'unknown') continue;
      assert.ok(rule.basis.length > 20 && rule.src && L.isDate(rule.checked) && L.isDate(rule.expires), `${name}.${key}`);
      assert.ok(rule.checked < rule.expires, `${name}.${key}`);
    }
  }
});

// ---- 規則の中身（06 §2: 照合済みは根拠つきで confirmed、推測は unknown）。2026-11-30 の固定の写しで、
// 決めた値と、その値でのコードの動き（pickRows・order_min_yen の形）を確かめる。実ファイルの値は縛らない ----

const rulesOf = (name) => policies().chains[name].rules;
const isConfirmed = (rule) => rule !== 'unknown';

test('推測・公式の根拠が無いものは unknown（単位のまたぎ・0 時以降の曜日・期間の日付・プラン後の延長は全チェーン unknown）', () => {
  for (const [name, chain] of Object.entries(policies().chains)) {
    for (const key of ['unit_boundary', 'overnight_day', 'period_day', 'after_plan']) {
      assert.equal(chain.rules[key], 'unknown', `${name}.${key}`);
    }
  }
  assert.equal(rulesOf('bigecho').solo, 'unknown', '1 名様の表が会員の分だけで、1 人・一般は不明');
  assert.equal(rulesOf('megabig').solo, 'unknown');
  for (const name of ['cotedazur', 'joyjoy', 'joysound', 'utahiro', 'round1', 'banban']) {
    const { order_min_yen: orderMin, ...rest } = rulesOf(name);
    assert.ok(Object.values(rest).every((rule) => rule === 'unknown'), name);
    assert.equal(orderMin.v, null, `${name}.order_min_yen`);
  }
});

test('注文の義務の最低額（order_min_yen）: まねきねこだけ 451 円（全店共通の注記）、ほかは null。根拠つきで common に出る', () => {
  for (const [name, chain] of Object.entries(policies().chains)) {
    const rule = chain.rules.order_min_yen;
    assert.ok(rule && rule !== 'unknown', name);
    assert.equal(rule.v, name === 'maneki' ? 451 : null, name);
    assert.ok(rule.basis && rule.src && rule.checked && rule.expires, name);
  }
  assert.match(rulesOf('maneki').order_min_yen.basis, /451円\(税込\)以上のドリンクを1品/);
  const { rows } = C.buildCommonRows(policies(), { today: '2026-11-30' });
  const maneki = rows.find((row) => row.id === 'chain/maneki');
  assert.equal(maneki.rules.order_min_yen.v, 451);
  assert.equal(maneki.rules.order_min_yen.expires, undefined);
  for (const row of rows) assert.deepEqual(L.validateCommonLine(row), [], row.id);
  // 形の誤り: 小数・負・文字列は書けない。null と "unknown" は書ける
  const line = (rule) => ({ ...maneki, rules: { ...maneki.rules, order_min_yen: rule } });
  const base = maneki.rules.order_min_yen;
  for (const v of [451.5, -1, '451']) assert.notDeepEqual(L.validateCommonLine(line({ ...base, v })), [], String(v));
  assert.deepEqual(L.validateCommonLine(line({ ...base, v: null })), []);
  assert.deepEqual(L.validateCommonLine(line('unknown')), []);
  // 期限を過ぎた根拠は unknown にする（ほかの規則と同じ）
  const late = C.buildCommonRows(policies(), { today: '2027-06-01' }).rows.find((row) => row.id === 'chain/maneki');
  assert.equal(late.rules.order_min_yen, 'unknown');
});

test('2026-11-30 の写し（policies_fixed.json）の値: ジャンカラ solo=overlay、ビッグエコーの優先は祝前→祝→曜日、まねきねこ・カラオケ館 solo=same', () => {
  // 写しの値を読む試験（実ファイルの今の値ではない。実ファイルではビッグエコー・メガビッグ・まねきねこ・カラオケ館の優先は unknown。POLICIES.md 2.2・2.3）
  assert.equal(rulesOf('jankara').solo.v, 'overlay');
  assert.deepEqual(rulesOf('bigecho').day_precedence.v, [['pre_hol'], ['hol'], WEEK]);
  assert.equal(rulesOf('maneki').solo.v, 'same');
  assert.equal(rulesOf('kan').solo.v, 'same');
  for (const name of ['jankara', 'megabig', 'maneki', 'kan']) {
    assert.deepEqual(rulesOf(name).day_precedence.v, [['hol'], WEEK], name);
  }
});

test('区分の置き換え（map）は 1 つも書かない。全店の表にその区分の列が無いと言えるチェーンが無い（まねきねこは変換が会員・一般しか出せず、数えても根拠にならない）', () => {
  for (const [name, chain] of Object.entries(policies().chains)) {
    const customers = chain.rules.customers;
    if (customers !== 'unknown') assert.deepEqual(customers.v.map, {}, name);
  }
  assert.equal(rulesOf('maneki').customers, 'unknown');
});

test('確定の規則はすべて、根拠・出どころ・確かめた日・期限を持つ', () => {
  let confirmed = 0;
  for (const [name, chain] of Object.entries(policies().chains)) {
    for (const [key, rule] of Object.entries(chain.rules)) {
      if (!isConfirmed(rule)) continue;
      confirmed += 1;
      assert.ok(rule.basis.length > 20 && rule.src && L.isDate(rule.checked) && L.isDate(rule.expires), `${name}.${key}`);
      assert.ok(rule.checked <= '2026-11-30', `${name}.${key}: 未来の日付`);
    }
  }
  assert.ok(confirmed >= 10);
});

test('優先 [["hol"], 曜日] と [["pre_hol"], ["hol"], 曜日] の宣言（2026-11-30 の写しの値）で、lib の pickRows が祝日・祝前日の行を選ぶ', () => {
  const rows = [
    { days: ['sat', 'sun', 'hol'] },
    { days: ['rest'] },
  ];
  const holidays = new Set(C.nationalHolidays(2026));
  const mondayHoliday = L.dateAttrs('2026-11-23', holidays);
  assert.deepEqual(L.pickRows(rows, mondayHoliday, rulesOf('maneki').day_precedence.v).chosen, [rows[0]]);
  const bigecho = [{ days: ['fri', 'sat', 'pre_hol'] }, { days: ['hol'] }, { days: ['rest'] }];
  const precedence = rulesOf('bigecho').day_precedence.v;
  // 11/22（日）は祝前日（翌日が祝日の月曜）。祝前を含む行が当たる
  assert.deepEqual(L.pickRows(bigecho, L.dateAttrs('2026-11-22', holidays), precedence).chosen, [bigecho[0]]);
  // 11/23（月・祝日）は祝日の行
  assert.deepEqual(L.pickRows(bigecho, L.dateAttrs('2026-11-23', holidays), precedence).chosen, [bigecho[1]]);
  // 5/4（月・祝日で、翌日も祝日の祝前日）は、ビッグエコーの優先では祝前の行が先
  assert.deepEqual(L.pickRows(bigecho, L.dateAttrs('2026-05-04', holidays), precedence).chosen, [bigecho[0]]);
});

// ---- 文書との食い違い ----

const GATE_SKIP = process.env.V3_GATE ? '毎日の関門では、実ファイルと文書の一致で v3 の公開を止めない（data-safety で流す。POLICY-05）' : false;

test('実ファイル: POLICIES.md が policies.json の全チェーンと全規則に触れている', { skip: GATE_SKIP }, () => {
  const md = readFileSync(POLICIES_MD, 'utf8');
  for (const [name, chain] of Object.entries(realPolicies().chains)) {
    assert.ok(md.includes(chain.label), `${chain.label}（${name}）が POLICIES.md に無い`);
  }
  for (const key of [...C.RULE_KEYS, 'expires', '公式で確かめること']) assert.ok(md.includes(key), `${key} が POLICIES.md に無い`);
});

test('実ファイル: POLICIES.md 2 章の表の規則の状態（確定・unknown）が policies.json と同じ', { skip: GATE_SKIP }, () => {
  // 規則を確定から unknown に戻した（または確定にした）のに、文書の表が古いまま、を見つける。値そのものは縛らない
  const md = readFileSync(POLICIES_MD, 'utf8');
  const section = md.slice(md.indexOf('## 2. '), md.indexOf('### 2.1'));
  const chains = realPolicies().chains;
  const byLabel = new Map(Object.entries(chains).map(([name, chain]) => [chain.label, name]));
  let current = null;
  let checked = 0;
  for (const line of section.split('\n')) {
    if (!line.startsWith('|') || /^\|[-|\s]+\|$/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells[0] === 'チェーン') continue;
    if (cells[0]) current = byLabel.get(cells[0]) ?? null;
    if (!current) continue;
    const keys = [...cells[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((key) => C.RULE_KEYS.includes(key));
    if (!keys.length) continue;
    const state = cells[2].startsWith('確定') ? 'confirmed' : cells[2].startsWith('`unknown`') ? 'unknown' : null;
    assert.ok(state, `状態を読めない行: ${line}`);
    for (const key of keys) {
      assert.equal(chains[current].rules[key] === 'unknown' ? 'unknown' : 'confirmed', state, `${current}.${key}: ${line.slice(0, 80)}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 15, `表から読めた規則が少ない（${checked}）`);
});

test('実ファイル: policies.json の JSON を書き直さずに読める（BOM・コメント無し）', () => {
  const text = readFileSync(join(ROOT, 'data', 'v3', 'policies.json'), 'utf8');
  assert.ok(!text.startsWith('﻿'));
  assert.doesNotThrow(() => JSON.parse(text));
  const dir = mkdtempSync(join(tmpdir(), 'v3common-'));
  try {
    const bad = join(dir, 'bad.json');
    const broken = JSON.parse(text);
    broken.settings.horizon_days = String(broken.settings.horizon_days); // 今の値に依らない
    writeFileSync(bad, JSON.stringify(broken));
    assert.throws(() => C.loadPolicies(bad), /horizon_days/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- レビューの指摘（SPEC-04・IFAIL-04） ----

test('horizon_days（任意の規則）も期限を過ぎたら unknown として common の検査に通る', () => {
  const p = policies();
  p.chains.kan.rules.horizon_days = { v: 30, basis: '公式の告知が 30 日先まで出ると確かめた（試験用）', src: 's', checked: '2026-11-30', expires: '2027-05-31' };
  const before = C.buildCommonRows(p, { today: '2027-05-31' }).rows.find((row) => row.id === 'chain/kan');
  assert.equal(before.rules.horizon_days.v, 30);
  assert.deepEqual(L.validateCommonLine(before), []);
  const after = C.buildCommonRows(p, { today: '2027-06-01' }).rows.find((row) => row.id === 'chain/kan');
  assert.equal(after.rules.horizon_days, 'unknown');
  assert.deepEqual(L.validateCommonLine(after), []);
});

test('IFAIL-04: 規則の根拠の期限・祝日の照合期限が 30 日以内に来るときは、切れる前に警告する（出力は変えない）', () => {
  const p = policies();
  const expires = p.chains.kan.rules.solo.expires;
  const near = C.buildCommonRows(p, { today: L.addDays(expires, -30) });
  assert.ok(near.warnings.some((w) => w.includes('chain/kan') && w.includes('solo') && w.includes(expires) && w.includes('30 日')), near.warnings.join('\n'));
  const far = C.buildCommonRows(p, { today: L.addDays(expires, -31) });
  assert.deepEqual(near.rows, far.rows, '出力は期限の内側で変わらない');
  assert.ok(!far.warnings.some((w) => w.includes('chain/kan') && w.includes('solo')));
  const holidaySoon = C.buildCommonRows(p, { today: L.addDays(p.holidays.expires, -10) });
  assert.ok(holidaySoon.warnings.some((w) => w.includes('祝日の一覧') && w.includes(p.holidays.expires) && w.includes('10 日')), holidaySoon.warnings.join('\n'));
});
