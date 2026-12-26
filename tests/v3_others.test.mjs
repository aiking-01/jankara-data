// メガビッグ・JOYJOY・JOYSOUND・歌広場の v3 変換（scripts/v3/megabig.mjs・joyjoy.mjs・joysound.mjs・utahiro.mjs）の試験。
// 通信しない。日付は引数で渡す（今日に頼らない）。入力は tests/fixtures/ の見本と、この中の小さな固定データ。
// 実行: node --test tests/v3_others.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertMegabig } from '../scripts/web/megabig.js';
import { convertUtahiro, convertUtahiroShops } from '../scripts/web/utahiro.js';
import { convertJoysoundShop } from '../scripts/web/joysound.js';
import { convertJoyjoyShops } from '../scripts/web/joyjoy.js';
import * as L from '../scripts/v3/lib.mjs';
import * as MB from '../scripts/v3/megabig.mjs';
import * as JJ from '../scripts/v3/joyjoy.mjs';
import * as JS from '../scripts/v3/joysound.mjs';
import * as UH from '../scripts/v3/utahiro.mjs';
import { looksAsRead } from '../scripts/v3/maneki.mjs';
import { unexplained } from './fixtures/v3/day_shift.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name) => JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', `${name}.json`), 'utf8')).shops;
const copy = (value) => JSON.parse(JSON.stringify(value));
const jst = (text) => Date.parse(`${text}+09:00`) / 1000;
const TODAY = '2026-11-30';
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// 見本の一部（mb-0937 など）は、取得が表の外の文（notices）とリンク（links）を書く前の古い形の記録。今の取得は表を読めた記録に
// 必ず書き、変換は欄の無い記録を読まない（C7-07。下の試験）。表の読み方の試験には、空の欄を足した形で使う
const mbOldShops = fixture('megabig_prices');
const mbShops = Object.fromEntries(Object.entries(mbOldShops).map(([id, shop]) => [id, 'missing' in shop ? shop : { notices: [], links: [], ...shop }]));
const uhShops = fixture('utahiro_prices');
const jsShops = fixture('joysound_v2');
const jjShops = fixture('joyjoy_prices');

// 本体として書き、検査に通ることを確かめる（writeLines は検査に通らなければ例外）
function written(name, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'v3others-'));
  try {
    const path = join(dir, `${name}.jsonl`);
    L.writeLines(path, name, rows, { strict: true }); // 置き換えずに、検査に通らなければ例外
    return L.readLines(path, { name }).rows;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

// ---- 金額を出せるか（SPEC 9.3・9.4 の簡易版。エンジン（A1）の代わりに、店数を数えるための試験用） ----
// 先読み 60 日・確認から 14 日・年末年始 12/29〜1/3 は、common の既定（SPEC 6.1・6.2）。祝日は 2026-11〜2027-01 のものだけ
const HOLIDAYS = new Set(['2026-11-23', '2027-01-01', '2027-01-11']);
const inNenmatsu = (date) => /^(12-(29|30|31)|01-0[123])$/.test(date.slice(5));

function tableOn(part, date, lastSeen) {
  if (L.dayNumber(date) > L.dayNumber(lastSeen) + 60) return null;
  const period = part.periods.find((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to));
  if (period) return Number.isInteger(period.table) ? period.table : null;
  if (inNenmatsu(date) && !(part.seasons ?? []).includes('nenmatsu')) return null;
  return Number.isInteger(part.base) ? part.base : null;
}

export function quotable(row, date, { today, lastSeen, people = 2 }) {
  if (row.status !== 'priced') return false;
  if (L.dayNumber(today) - L.dayNumber(lastSeen) > 14) return false;
  const part = people === 1 && row.schedule.solo ? row.schedule.solo : row.schedule.regular;
  const index = tableOn(part, date, lastSeen);
  if (index === null) return false;
  const attrs = L.dateAttrs(date, HOLIDAYS);
  return row.tables[index].plans.some((plan) =>
    L.pickRows(plan.rows, attrs).chosen.some((chosen) => chosen.prices.some((cell) => Number.isInteger(cell))));
}

// ---- 告知の読み方 ----

test('告知: 日付つきの料金の告知を、表を取った日より後なら期間（表は "?"）にする', () => {
  const a = MB.analyzeNotices(['アルコール 飲み放題込み料金 12月4日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。 ＜年末年始特別料金はこちら＞'],
    { today: TODAY, captured: '2026-11-29' });
  assert.equal(a.reason, null);
  assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), [['2026-12-04', '2027-01-03']]);
  assert.deepEqual(a.notices.map(({ from, to }) => [from, to]), [['2026-12-04', '2027-01-03']]);
  assert.ok(a.covered.has('年末年始特別料金はこちら'), 'リンクの文は同じ時期の告知が表す');
});

test('告知: 終わりのない「～」「以降」は期間の終わりが null', () => {
  const a = MB.analyzeNotices(['11月30日(月)～は年末年始料金を導入しています'], { today: TODAY, captured: '2026-11-29' });
  assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), [['2026-11-30', null]]);
  const b = MB.analyzeNotices(['12月5日(土)以降は年末特別料金です'], { today: TODAY, captured: '2026-11-29' });
  assert.deepEqual(b.periods.map(({ from, to }) => [from, to]), [['2026-12-05', null]]);
});

test('告知: 期間の中で取った表は、期間の表か通常の表か分からないので店を period_no_table にする（R4(b) は採らない）', () => {
  const a = MB.analyzeNotices(['11月27日(金)以降は年末特別料金を導入させていただいております'], { today: TODAY, captured: '2026-11-28' });
  assert.equal(a.reason, 'period_no_table');
  assert.deepEqual(a.periods, []);
  // 取った日が分からないときも、期間の中とみなす
  assert.equal(MB.analyzeNotices(['12月4日(金)～1月3日(日)は年末年始料金'], { today: TODAY, captured: null }).reason, 'period_no_table');
  // 期間の最初の日・最後の日に取った表も期間の中
  const edge = ['12月4日(金)～1月3日(日)は年末年始料金'];
  assert.equal(MB.analyzeNotices(edge, { today: TODAY, captured: '2026-12-04' }).reason, 'period_no_table');
  assert.equal(MB.analyzeNotices(edge, { today: '2027-01-02', captured: '2027-01-03' }).reason, 'period_no_table');
  assert.equal(MB.analyzeNotices(edge, { today: TODAY, captured: '2026-12-03' }).reason, null);
});

test('CONV2-02: 終わった期間も捨てない（期間が終わった後に取った表も、終わった期間の前に取った表も）。変換する日で本体を変えない', () => {
  const text = ['12月4日(金)～12月10日(木)は特別料金'];
  const a = MB.analyzeNotices(text, { today: '2026-12-20', captured: '2026-12-15' });
  assert.equal(a.reason, null, '期間の後に取った表は、期間の中で取った表ではない');
  assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), [['2026-12-04', '2026-12-10']], '過去の期間は先の日の金額を変えない');
  const old = MB.analyzeNotices(text, { today: '2026-12-20', captured: '2026-11-30' });
  assert.deepEqual(old.periods.map(({ from, to }) => [from, to]), [['2026-12-04', '2026-12-10']]);
  assert.deepEqual(MB.analyzeNotices(text, { today: '2026-11-30', captured: '2026-11-30' }), old, '変換する日に依らない');
});

test('告知: 日付が読めない・「まで」だけ・曜日が合わない日付は period_undatable', () => {
  assert.equal(MB.analyzeNotices(['表示料金は12月10日(木)まで'], { today: TODAY, captured: '2026-11-29' }).reason, 'period_undatable');
  // 2025-12-01 は月曜日。公式の書き間違い（年か曜日）なので、どの期間か決められない
  assert.equal(MB.analyzeNotices(['2025年12月1日(火)～2026年12月31日(木)まで、一部料金を変更させていただきます。'],
    { today: TODAY, captured: '2026-11-26' }).reason, 'period_undatable');
  // 優先: 日付が読めない > 期間の中で取った
  assert.equal(MB.analyzeNotices(['表示料金は12月10日(木)まで', '11月27日(金)以降は年末特別料金'], { today: TODAY, captured: '2026-11-28' }).reason, 'period_undatable');
});

test('告知: 日付のない注意書きは注記。金額に関わる語（料金が異なる）なら店を notice_unclear にする（R10）', () => {
  const hedge = MB.analyzeNotices(['※混雑時、フリータイムのご利用は制限させていただく場合がございます。予めご了承ください。',
    '繁忙期はフリータイムが実施されない場合がございます'], { today: TODAY, captured: '2026-11-29' });
  assert.equal(hedge.reason, null);
  assert.equal(hedge.notes.length, 2);
  assert.deepEqual(hedge.periods, []);
  for (const text of ['春休み期間・年末年始など時期により料金が異なる場合がございます', '繁忙期は料金が異なる場合がございます',
    '※曜日・人数・時期により、料金が変動致します。']) {
    const a = MB.analyzeNotices([text], { today: TODAY, captured: '2026-11-29' });
    assert.equal(a.reason, 'notice_unclear', text);
    assert.deepEqual(a.periods, []);
  }
  // 日付のないリンクの文だけがあるときも、何の告知か決められない
  assert.equal(MB.analyzeNotices(['年末特別料金はこちら'], { today: TODAY, captured: '2026-11-29' }).reason, 'notice_unclear');
});

test('告知: 税抜は tax_excluded（ほかの理由より優先）', () => {
  const a = MB.analyzeNotices(['表示料金は税別です', '表示料金は12月10日(木)まで'], { today: TODAY, captured: '2026-11-29' });
  assert.equal(a.reason, 'tax_excluded');
});

test('告知: 営業時間の変更は料金の期間にせず hours に分ける。期間の重なりは 1 つにまとめる', () => {
  const a = MB.analyzeNotices([
    '・2026年12月1日(火)～2027年1月8日(金)まで、一部料金を変更させていただきます。',
    '・2026年12月19日(土)～2027年1月3日(日)の期間中はオープン時間を10時へ変更いたします。',
    '・2026年12月5日(土)～2026年12月10日(木)は料金を変更いたします。',
  ], { today: TODAY, captured: '2026-11-27' });
  assert.equal(a.reason, null);
  assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), [['2026-12-01', '2027-01-08']], '重なる 2 つは 1 つ');
  assert.deepEqual(a.hours.map(({ from, to }) => [from, to]), [['2026-12-19', '2027-01-03']]);
  assert.equal(a.notices.length, 3);
});

test('CONVC-07: 料金・営業時間の語の無い日付つきの文も、その期間を "?" にする。日付の無い「休止」「対象外」は notice_unclear', () => {
  const ctx = { today: TODAY, captured: '2026-11-29' };
  const cases = [
    ['2026年12月24日(木)はフリータイムのご利用はできません。', [['2026-12-24', '2026-12-24']]],
    ['2026年12月24日(木)～2026年12月25日(金)はウタ学割引の対象外となります。', [['2026-12-24', '2026-12-25']]],
  ];
  for (const [text, periods] of cases) {
    const a = MB.analyzeNotices([text], ctx);
    assert.equal(a.reason, null, text);
    assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), periods, text);
    assert.ok(a.covered.has(text.normalize('NFKC').replace(/。$/, '')), '読み取った文は v2 に渡さない');
  }
  for (const text of ['当面の間フリータイムを休止いたします。', 'ウタ学割引は対象外となります。']) {
    const a = MB.analyzeNotices([text], ctx);
    assert.equal(a.reason, 'notice_unclear', text);
  }
  // 期間の中で取った表は、料金の告知と同じく period_no_table
  assert.equal(MB.analyzeNotices(['2026年11月28日(土)～2026年12月5日(土)はフリータイムを休止します'], ctx).reason, 'period_no_table');
  // 日付の無い、プランを止めない注意書きは今までどおり注記
  assert.equal(MB.analyzeNotices(['※混雑時、フリータイムのご利用は制限させていただく場合がございます。'], ctx).reason, null);
});

test('CONVC-11・CONV2-02: 昨日に終わった期間は残す（最後の日の夜の続き）。一昨日より前に終わった期間も捨てない（変換する日に依らない）', () => {
  const text = ['2026年11月20日(金)～2026年11月29日(日)まで、一部料金を変更させていただきます。'];
  const a = MB.analyzeNotices(text, { today: TODAY, captured: '2026-11-15' });
  assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), [['2026-11-20', '2026-11-29']]);
  assert.deepEqual(MB.analyzeNotices(text, { today: '2026-12-01', captured: '2026-11-15' }), a);
  // JOYSOUND の日付つきの告知も同じ
  const base = copy(jsShops['js-joysound-kanayama']);
  base.checked_at = jst('2026-11-15T12:00');
  const shop = { ...base, notices: [{ from: jst('2026-11-20T00:00'), until: jst('2026-11-30T06:00'), text: '特別料金を実施します' }] };
  assert.deepEqual(JS.joysoundRow('a', shop, { today: TODAY }).schedule.regular.periods.map((p) => [p.from, p.to, p.table]),
    [['2026-11-20', '2026-11-29', '?']]);
  assert.deepEqual(JS.joysoundRow('a', shop, { today: '2026-12-01' }), JS.joysoundRow('a', shop, { today: TODAY }));
});

test('CONVC-12: 「X まで」だけの営業時間の変更は、取った日から X まで hours.overrides（時間は "?"）。変換する日に依らない', () => {
  const sentence = '2026年12月31日(木)まで営業時間を短縮いたします。';
  const a = MB.analyzeNotices([sentence], { today: TODAY, captured: '2026-11-29' });
  assert.equal(a.reason, null);
  assert.deepEqual(a.hours.map(({ from, to }) => [from, to]), [['2026-11-29', '2026-12-31']]);
  assert.deepEqual(a.notes, []);
  const shop = copy(uhShops['uh-1']); // 取った日は 2026-11-26
  shop.notices = [sentence];
  const row = UH.utahiroRow('uh-1', shop, { today: TODAY });
  assert.deepEqual(row.hours.overrides.map(({ from, to, hours }) => [from, to, hours]), [['2026-11-26', '2026-12-31', '?']]);
  // 何時に閉まるか書かれていないので、その日の金額も出さない（2026-12-25。POLICIES 2.8。前は金額を出していた）
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table]), [['2026-11-26', '2026-12-31', '?']]);
  assert.deepEqual(UH.utahiroRow('uh-1', shop, { today: '2026-12-02' }).hours.overrides, row.hours.overrides);
  // X を過ぎても捨てない（変換する日で本体を変えない。CONV2-02。過去の上書きは先の日の営業時間を変えない）
  assert.deepEqual(UH.utahiroRow('uh-1', shop, { today: '2027-01-02' }), row);
});

// ---- v2 を変えない ----

test('v2 の変換の出力が今のまま（見本の固定の日付で、4 チェーンの v2 の出力の要約が変わらない）', () => {
  const digests = {
    megabig: sha(Object.entries(mbShops).map(([id, shop]) => [id, convertMegabig(shop.sections, shop.hours, { ...shop, today: TODAY })])),
    utahiro: sha(convertUtahiroShops(uhShops, TODAY, {})),
    utahiroShops: sha(Object.entries(uhShops).map(([id, shop]) => [id, convertUtahiro(shop)])),
    joysound: sha(Object.entries(jsShops).map(([id, shop]) => [id, convertJoysoundShop(shop, { today: '2027-01-20' })])),
    joyjoy: sha(convertJoyjoyShops(jjShops, TODAY)),
  };
  assert.deepEqual(digests, {
    megabig: '2f9a08ac65ba29a5',
    utahiro: '025e52e896d46bff',
    utahiroShops: 'b25763fe5b7367bf',
    joysound: '1d18bc31087ab55b',
    joyjoy: 'a308a5a4d08bfff4',
  });
});

test('v3 の変換は元データを変えず、v2 の変換の結果も変えない', () => {
  const before = { mb: copy(mbShops), uh: copy(uhShops), js: copy(jsShops), jj: copy(jjShops) };
  const v2Before = sha(Object.entries(mbShops).map(([id, shop]) => convertMegabig(shop.sections, shop.hours, { ...shop, today: TODAY })));
  MB.megabigRows(mbShops, { today: TODAY });
  UH.utahiroRows(uhShops, { today: TODAY });
  JS.joysoundRows(jsShops, { today: '2027-01-20' });
  JJ.joyjoyRows(jjShops);
  assert.deepEqual({ mb: mbShops, uh: uhShops, js: jsShops, jj: jjShops }, before);
  assert.equal(sha(Object.entries(mbShops).map(([id, shop]) => convertMegabig(shop.sections, shop.hours, { ...shop, today: TODAY }))), v2Before);
});

// ---- メガビッグ ----

// v2 の表のプランと v3 のプランを突き合わせる。v2 に金額のある行は、v3 の同じプラン・同じ曜日区分に同じ金額が入っていること。
// 曜日の区分は、v3 だけが渡す explicitDays で公式の列の曜日（columnDays）を添えたもの（v2 の「平日」の列は祝前・祝を残して書く。ILIFE-02）
function v2Plans(shop, today) {
  const result = convertMegabig(shop.sections, shop.hours, { ...shop, today, explicitDays: true });
  return (result.regular ?? []).flatMap((group) => group.plans.map((plan) => ({ ...plan, slot: group.band === '30分' })));
}

function sameWindowAs(plan, v3plan, table) {
  const window = L.parseWindow(plan.hours);
  const target = v3plan.kind === 'unit' ? table.bands[v3plan.band] : v3plan.window;
  return window.from === target.from && window.to === target.to;
}

test('メガビッグ: 見本の店の金額が v2 の変換と同じ（曜日の区分・窓・区分ごと）。公式に「-」の日は null', () => {
  const rows = byId(written('megabig', MB.megabigRows(mbShops, { today: TODAY })));
  let compared = 0;
  for (const [id, shop] of Object.entries(mbShops)) {
    const row = rows[id];
    assert.equal(row.status, 'priced', id);
    const table = row.tables[0];
    for (const plan of v2Plans(shop, TODAY)) {
      const found = table.plans.filter((p) => (plan.slot ? p.kind === 'unit' : p.kind !== 'unit') && p.name === plan.name
        && sameWindowAs(plan, p, table));
      // 30 分は時間帯ごとに別のプランなので、窓で探す。同じ名前・同じ窓は 1 つ
      assert.equal(found.length, 1, `${id} ${plan.name} ${plan.hours}`);
      for (const day of plan.days) {
        const v3row = found[0].rows.find((r) => r.label === (day.columnDays ?? day.day));
        assert.ok(v3row, `${id} ${plan.name} ${day.day}`);
        if (Object.keys(day.prices).length) {
          assert.deepEqual(v3row.prices, table.customers.map((customer) => day.prices[customer] ?? '?'), `${id} ${plan.name} ${day.day}`);
          compared += 1;
        } else {
          assert.ok(v3row.prices.every((cell) => cell === null || cell === '?'), `${id} ${plan.name} ${day.day}: 空の行は null か "?"`);
        }
      }
    }
  }
  assert.ok(compared > 100, `金額のある行を ${compared} 行比べた`);
});

test('メガビッグ C7-07: notices・links の無い古い形の記録と、欄が null・型の違う記録は、告知が無いと決められないので読まない', () => {
  for (const id of ['mb-0937', 'mb-1379', 'mb-1405']) {
    assert.ok(!('notices' in mbOldShops[id]) && !('links' in mbOldShops[id]), id);
    const row = MB.megabigRow(id, mbOldShops[id], { today: TODAY });
    assert.deepEqual([row.status, row.reason], ['unknown', 'not_collected'], id);
    // 空の欄を足した記録は読む（空の配列だけが「無い」）
    assert.equal(MB.megabigRow(id, mbShops[id], { today: TODAY }).reason === 'not_collected', false, id);
  }
  for (const [key, value] of [['notices', null], ['notices', '年末年始特別料金'], ['links', null], ['links', {}], ['notices', [1]]]) {
    const row = MB.megabigRow('mb-0907', { ...copy(mbShops['mb-0907']), [key]: value }, { today: TODAY });
    assert.deepEqual([row.status, row.reason], ['unknown', 'not_collected'], `${key}=${JSON.stringify(value)}`);
  }
});

test('メガビッグ: 曜日の区分は公式の列のとおり（月～金・祝前 = 平日側にも祝前、金～日・祝・祝前 = 週末側。ILIFE-02）', () => {
  const row = byId(MB.megabigRows(mbShops, { today: TODAY }))['mb-0907'];
  const table = row.tables[0];
  const day30 = table.plans.find((p) => p.kind === 'unit' && p.band === 0);
  const night30 = table.plans.find((p) => p.kind === 'unit' && p.band === 1);
  assert.deepEqual(day30.rows.map((r) => r.days), [['mon', 'tue', 'wed', 'thu', 'fri', 'pre_hol'], ['sat', 'sun', 'hol']]);
  assert.deepEqual(night30.rows.map((r) => r.days), [['mon', 'tue', 'wed', 'thu'], ['fri', 'sat', 'sun', 'hol', 'pre_hol']]);
  assert.deepEqual(table.bands, [{ from: 'OPEN', to: '18:00' }, { from: '18:00', to: 'CLOSE' }]);
  // 祝日の月曜（昼）は週末側。祝前日の木曜（夜）は公式の 2 つの列（月～木・祝前）に当たるので、優先に無い祝前の行は extra（幅）
  const pick = (plan, date) => {
    const picked = L.pickRows(plan.rows, L.dateAttrs(date, HOLIDAYS));
    return [...picked.chosen, ...picked.extra].map((r) => r.label);
  };
  assert.deepEqual(pick(day30, '2027-01-11'), ['土日祝']);
  assert.deepEqual(pick(night30, '2026-12-31'), ['月火水木', '金土日祝祝前'], '12/31 は 1/1 の前日');
  assert.deepEqual(pick(night30, '2026-12-03'), ['月火水木']);
  // パックは分と窓、最終受付
  const pack = table.plans.find((p) => p.kind === 'pack');
  assert.equal(pack.minutes, 180);
  assert.equal(pack.last_entry, '16:00');
  assert.deepEqual(row.hours.week.sat, ['10:00', '29:00']);
  assert.deepEqual(row.hours.week.mon, ['11:00', '29:00']);
  assert.deepEqual(row.hours.week.pre_hol, ['11:00', '29:00']);
});

test('メガビッグ: 読めずに外れたプランは、金額が "?" のプランとして残る（黙って落として別のプランを最安にしない）', () => {
  const row = byId(MB.megabigRows(mbShops, { today: TODAY }))['mb-0937'];
  const lost = row.tables[0].plans.find((p) => p.name === '早得パック');
  assert.ok(lost, '早得パックは v2 では unsupported-name で外れる');
  assert.ok(lost.rows.every((r) => r.prices.every((cell) => cell === '?')));
  assert.deepEqual(lost.window, { from: 'OPEN', to: '15:00' });
  assert.ok(row.notes.some((note) => note.includes('早得パック')));
  // 公式に「-」の列（土日祝の昼フリータイム）は null。ほかの区分は金額のまま
  const shop = copy(mbShops['mb-0907']);
  for (const item of shop.sections.filter((section) => section.time.startsWith('昼フリータイム'))) for (const cells of item.rows) cells[2] = '-';
  const dashed = byId(written('megabig', MB.megabigRows({ 'mb-0907': shop }, { today: TODAY })))['mb-0907'];
  const free = dashed.tables[0].plans.find((p) => p.name === '昼フリータイム');
  assert.deepEqual(free.rows.find((r) => r.label === '土日祝').prices, [null, null, null, null, null]);
  assert.ok(free.rows.find((r) => r.label === '月火水木金祝前').prices.every(Number.isInteger));
});

// 見本の店に告知を足して、期間の扱いを確かめる
function withNotice(id, heading, checkedAt) {
  const shop = copy(mbShops[id]);
  for (const section of shop.sections) section.heading = `アルコール・ソフトドリンク 飲み放題込み料金 ${heading}`;
  shop.notices = [...(shop.notices ?? []), `料金案内 ${heading}`];
  if (checkedAt) shop.checked_at = jst(`${checkedAt}T12:00`);
  return shop;
}

test('メガビッグ: 期間の告知は店を外さず期間を "?" にする。期間の外は通常の表', () => {
  const rows = byId(MB.megabigRows({
    a: withNotice('mb-0907', '12月4日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。 ＜年末年始特別料金はこちら＞', '2026-11-29'),
    b: withNotice('mb-0907', '11月30日(月)～は年末年始料金を導入させていただいております。 ＜年末年始期間の料金はこちら＞', '2026-11-29'),
    c: withNotice('mb-0907', '11月27日(金)以降は年末特別料金を導入させていただいております。 ＜年末特別料金はこちら＞', '2026-11-28'),
    d: withNotice('mb-0907', '繁忙期は料金が異なる場合がございます。', '2026-11-29'),
    e: withNotice('mb-0907', '表示料金は12月10日(木)まで', '2026-11-29'),
  }, { today: TODAY }));
  const a = rows.a;
  assert.equal(a.status, 'priced');
  assert.deepEqual(a.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]), [['2026-12-04', '2027-01-03', '?', 'period_unknown']]);
  assert.equal(a.schedule.regular.base, 0);
  assert.equal(a.notices[0].from, '2026-12-04');
  assert.deepEqual(rows.b.schedule.regular.periods.map((p) => [p.from, p.to]), [['2026-11-30', null]]);
  assert.deepEqual([rows.c.status, rows.c.reason], ['unknown', 'period_no_table']);
  assert.deepEqual([rows.d.status, rows.d.reason], ['unknown', 'notice_unclear']);
  assert.deepEqual([rows.e.status, rows.e.reason], ['unknown', 'period_undatable']);
  written('megabig', Object.values(rows));
});

test('メガビッグ: 「以下の表示料金は X までの料金となります」は、表が X までの通常の表。X の翌日から終わりの無い期間 "?"（2026-12-01 の mb-1380）', () => {
  const shop = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'megabig', 'mb-1380_20261201.json'), 'utf8'));
  const row = MB.megabigRow('mb-1380', shop, { today: '2026-12-02' });
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]), [['2026-12-04', null, '?', 'period_unknown']]);
  assert.deepEqual(row.notices.map((n) => [n.from, n.to]), [['2026-12-04', null], ['2026-12-04', null]]);
  // 金額は公式の表のまま（区分の並び: 学生会員・学生・会員・シニア・一般。公式の「学生一般」は学生）
  const table = row.tables[row.schedule.regular.base];
  assert.deepEqual(table.customers, ['学生会員', '学生', '会員', 'シニア', '一般']);
  const prices = (name, band) => table.plans.filter((p) => p.name === name && (band === undefined || p.band === band)).flatMap((p) => p.rows.map((r) => [r.days.join('+'), r.prices]));
  assert.deepEqual(prices('30分', 0), [['mon+tue+wed+thu+fri+pre_hol', [180, 220, 220, 220, 300]], ['sat+sun+hol', [240, 330, 330, 330, 400]]]);
  assert.deepEqual(prices('30分', 1), [['mon+tue+wed+thu', [300, 400, 400, 400, 500]], ['fri+sat+sun+hol+pre_hol', [350, 450, 450, 450, 550]]]);
  assert.deepEqual(prices('深夜フリータイム'), [['mon+tue+wed+thu', [1000, 1400, 1400, 1400, 1800]], ['fri+sat+sun+hol+pre_hol', [1200, 1600, 1600, 1600, 2000]]]);
  const ctx = { today: '2026-12-02', lastSeen: '2026-12-01' };
  assert.deepEqual(['2026-12-02', '2026-12-03', '2026-12-04', '2027-01-10'].map((date) => quotable(row, date, ctx)), [true, true, false, false]);
  // 表を X より後に取ったら、もう通常の表と言えない。取った日の基準が無い文脈（ほかの店に当てる）でも期間は X の翌日から
  const late = { ...shop, checked_at: jst('2026-12-04T12:00') };
  assert.deepEqual([MB.megabigRow('mb-1380', late, { today: '2026-12-05' }).status, MB.megabigRow('mb-1380', late, { today: '2026-12-05' }).reason], ['unknown', 'period_no_table']);
  // 変換する日が進んでも本体は同じ（CONV2-02）
  assert.deepEqual(MB.megabigRow('mb-1380', shop, { today: '2027-02-01' }), row);
  // 期間料金の終わり（「12月10日まで年末特別料金」）や、表の料金と言っていない「X まで」は今までどおり period_undatable
  for (const text of ['表示料金は12月10日(木)まで', '12月10日(木)まで年末特別料金となります']) {
    assert.equal(MB.analyzeNotices([text], { today: '2026-12-02', captured: '2026-12-01' }).reason, 'period_undatable', text);
  }
  const sighted = MB.analyzeNotices(['以下の表示料金は12月3日(木)までの料金となります'], { today: '2026-12-02', captured: '2026-12-01' });
  assert.deepEqual([sighted.reason, sighted.periods.map((p) => [p.from, p.to]), sighted.sighted], [null, [['2026-12-04', null]], [{ from: '2026-12-04', to: null, price: true }]]);
  written('megabig', [row]);
});

test('メガビッグ: ほかの店の期間は店の並びに依らない（同じ回に取った 2 店の「11/27～12/17」と「11/27～」。2026-12-01 の mb-1379・mb-1389）', () => {
  const at = jst('2026-12-01T17:56');
  const shops = {
    x: { checked_at: at, notices: ['11月27日(金)～12月17日(木)は年末特別料金を導入させていただいております。'] },
    y: { checked_at: at, notices: ['11月27日(金)～は年末年始料金を導入させていただいております。'] },
  };
  const forward = MB.sightedPeriods(shops, { today: '2026-12-02' });
  const backward = MB.sightedPeriods({ y: shops.y, x: shops.x }, { today: '2026-12-02' });
  assert.deepEqual(forward.map((p) => [p.from, p.to]), [['2026-11-27', '2026-12-17'], ['2026-11-27', null]]);
  assert.deepEqual(backward, forward);
  // この 2 つの期間の中で取った店の detail（どちらの期間の中か）も、並びで変わらない
  const shop = withNotice('mb-0907', '料金のご案内', '2026-11-29');
  shop.checked_at = jst('2026-11-29T12:00');
  const row = (others) => MB.megabigRow('mb-0907', shop, { today: '2026-12-02', others });
  assert.deepEqual(row(backward), row(forward));
  assert.equal(row(forward).reason, 'period_no_table');
});

test('メガビッグ: 今日・12/15・1/10 に金額を出せるか（期間の外は出せて、期間の中は出せない）', () => {
  const row = byId(MB.megabigRows({
    a: withNotice('mb-0907', '12月4日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。', '2026-11-29'),
  }, { today: TODAY })).a;
  const ctx = { today: TODAY, lastSeen: '2026-11-29' };
  assert.deepEqual(['2026-11-30', '2026-12-15', '2027-01-10'].map((date) => quotable(row, date, ctx)), [true, false, true]);
  assert.equal(quotable(row, '2027-01-02', ctx), false, '期間の中');
  assert.equal(quotable(row, '2027-02-10', ctx), false, '先読み（60 日）より先');
  assert.equal(quotable(row, '2026-11-30', { today: '2026-12-20', lastSeen: '2026-11-29' }), false, '確認から 14 日を過ぎた');
});

test('メガビッグ: 税抜・読めない表・価格ファイルのリンク・元データなしは unknown の理由コードになる', () => {
  const taxed = withNotice('mb-0907', '表示料金は税別です', '2026-11-29');
  const linked = { ...copy(mbShops['mb-0907']), links: ['https://megakara.jp/price/2026winter.pdf'] };
  const missing = { hours: '', sections: [], missing: 'no-slot-table', page: 'https://megakara.jp/shop/1101/', checked_at: jst('2026-11-29T00:00') };
  const rows = byId(MB.megabigRows({ taxed, linked, missing }, { today: TODAY, ids: ['mb-9999'] }));
  assert.equal(rows.taxed.reason, 'tax_excluded');
  assert.equal(rows.linked.reason, 'notice_unclear');
  assert.equal(rows.missing.reason, 'unreadable');
  assert.equal(rows['mb-9999'].reason, 'not_collected');
  written('megabig', Object.values(rows));
});

test('メガビッグ: 1 名様の文があれば、1 名様の表を別に作る（1 人の料金が決まらない日は "?"）', () => {
  const shop = copy(mbShops['mb-0907']);
  const section = shop.sections.find((item) => item.header[0] === '30分' && item.time.startsWith('OPEN'));
  section.note += ' 土・日・祝の1名様利用は30分毎+100円の追加料金となります。';
  const row = MB.megabigRow('mb-0907', shop, { today: TODAY });
  assert.equal(row.status, 'priced');
  assert.ok(row.schedule.solo, '1 名様の表');
  const regular = row.tables[row.schedule.regular.base].plans.find((p) => p.kind === 'unit' && p.band === 0);
  const solo = row.tables[row.schedule.solo.base].plans.find((p) => p.kind === 'unit' && p.band === 0);
  assert.deepEqual(regular.rows.find((r) => r.label === '土日祝').prices, [240, 330, 330, 330, 400]);
  assert.deepEqual(solo.rows.find((r) => r.label === '土日祝').prices, [340, 430, 430, 430, 500]);
  assert.deepEqual(solo.rows.find((r) => r.label === '月火水木金祝前').prices, regular.rows.find((r) => r.label === '月火水木金祝前').prices);
  L.writeLines(join(mkdtempSync(join(tmpdir(), 'v3others-')), 'megabig.jsonl'), 'megabig', [row], { strict: true });
});

// ---- 歌広場 ----

test('歌広場: 見本の店は、v2 で読める店が priced、読めない店が unreadable。料金の告知は期間 "?"', () => {
  const rows = byId(written('utahiro', UH.utahiroRows(uhShops, { today: TODAY })));
  for (const [id, shop] of Object.entries(uhShops)) {
    const v2 = convertUtahiro(shop);
    // 土日祝の昼が 3 時間パックの表は v3 だけが読む（POLICIES 2.8）。"?" になるのは土日祝の昼のフリータイムだけ
    if (shop.bands.some((band) => band.courses?.some((course) => course.tables?.some((t) => /3時間パック/.test(t.title))))) {
      assert.deepEqual([v2.reason, rows[id].status], ['free-title', 'priced'], id);
      const unknown = rows[id].tables.flatMap((table) => table.plans.flatMap((plan) => plan.rows
        .filter((row) => row.prices.includes('?')).map((row) => [plan.name, row.label, row.prices])));
      assert.deepEqual(unknown, [['フリータイム 11:00～20:00', '土・日・祝日', ['?', '?']]], id);
      continue;
    }
    // 24 時間営業の日があって帯が OPEN・CLOSE の表も v3 だけが読む（朝の帯は "?"。POLICIES 2.8）
    if (v2.reason === '24h-open-close') {
      assert.deepEqual([rows[id].status, rows[id].tables[0].bands[0]], ['priced', { from: '05:00', to: '10:00' }], id);
      continue;
    }
    assert.equal(rows[id].status, v2.reason ? 'unknown' : 'priced', id);
    if (v2.reason) assert.equal(rows[id].reason, 'unreadable', id);
  }
  const uh1 = rows['uh-1'];
  assert.deepEqual(uh1.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]), [['2026-12-04', '2027-01-08', '?', 'period_unknown']]);
  assert.deepEqual(uh1.tables[0].bands, [{ from: 'OPEN', to: '18:00' }, { from: '18:00', to: 'CLOSE' }]);
  assert.deepEqual(uh1.tables[0].customers, ['学生会員', '一般']);
  assert.deepEqual(uh1.hours.week.sat, ['11:00', '29:00']);
  assert.ok(uh1.notes.some((note) => note.includes('アルコール')), 'アルコール飲み放題を含めていない注記');
  assert.equal(uh1.notices[0].from, '2026-12-04');
});

test('歌広場: 金額が v2 の変換と同じ（30 分・フリータイム・曜日の区分・ウタ学は学生会員）', () => {
  const rows = byId(UH.utahiroRows(uhShops, { today: TODAY }));
  for (const [id, shop] of Object.entries(uhShops)) {
    const v2 = convertUtahiro(shop);
    if (v2.reason) continue;
    const table = rows[id].tables[rows[id].schedule.regular.base];
    const slots = v2.regular.find((group) => group.band === '30分').plans;
    for (const plan of slots) {
      const v3 = table.plans.find((p) => p.kind === 'unit' && sameWindowAs(plan, p, table));
      for (const day of plan.days) {
        const label = v3.rows.find((r) => (day.day === '平日' ? r.days[0] === 'rest' : r.days.length > 1));
        assert.deepEqual([label.prices[0], label.prices[1]], [day.prices.学生会員, day.prices.一般], `${id} ${plan.hours} ${day.day}`);
      }
    }
    const frees = (v2.regular.find((group) => group.band === 'フリータイム')?.plans) ?? [];
    for (const plan of frees) {
      const v3 = table.plans.find((p) => p.kind === 'free' && sameWindowAs(plan, p, table));
      assert.ok(v3, `${id} ${plan.hours}`);
      for (const day of plan.days) {
        const v3row = v3.rows.find((r) => (day.day === '平日' ? r.days[0] === 'rest' : r.days.length > 1));
        if (Object.keys(day.prices).length) {
          const customers = v3.customers ?? table.customers;
          assert.deepEqual(v3row.prices, customers.map((c) => day.prices[c]), `${id} ${plan.hours} ${day.day}`);
        } else {
          // v2 で空の日は、公式に「-」（null）か、「※2名様より受付」（2 名以上の料金として金額あり。1 名様の表で null）
          assert.ok(v3row.prices.every((cell) => cell === null || Number.isInteger(cell)), `${id} ${plan.hours} ${day.day}`);
        }
      }
    }
  }
});

test('歌広場: 帯が時刻で書いてあり（8:00~18:00・18:00~翌8:00）、どの曜日も開店から閉店までを覆う店は、その時刻の帯で読む（2026-11-30 の uh-131。v2 は今までどおり読まない）', () => {
  const shop = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'utahiro', 'uh-131_20261130.json'), 'utf8'));
  assert.equal(convertUtahiro(shop).reason, 'band-not-open-close', 'v2 の既定は変えない');
  assert.equal(convertUtahiro(shop, { explicitBands: true }).reason, undefined);
  const row = UH.utahiroRow('uh-131', shop, { today: '2026-12-02' });
  assert.equal(row.status, 'priced');
  const table = row.tables[row.schedule.regular.base];
  assert.deepEqual(table.bands, [{ from: '08:00', to: '18:00' }, { from: '18:00', to: '32:00' }]);
  // 金額は公式の表（ソフトドリンク飲み放題）のまま。ウタ学は学生会員
  const rows = (name, band) => table.plans.filter((p) => p.name === name && (band === undefined || p.band === band)).flatMap((p) => p.rows.map((r) => [r.label, r.prices]));
  assert.deepEqual(rows('30分', 0), [['月~金(祝日を除く)', [200, 270]], ['土・日・祝日', [270, 370]]]);
  assert.deepEqual(rows('30分', 1), [['月~木(祝日・祝前日を除く)', [350, 470]], ['金・土・日・祝日・祝前日', [450, 600]]]);
  assert.deepEqual(rows('フリータイム 11:00～20:00'), [['月~金(祝日を除く)', [1200, 1620]], ['土・日・祝日', [1800, 2300]]]);
  assert.deepEqual(rows('フリータイム 18:00～翌5:00'), [['日~木(祝前日を除く)', [2500]], ['金・土・祝前日', [3200]]]);
  assert.deepEqual(rows('フリータイム 22:00～翌5:00'), [['日~木(祝前日を除く)', [2000]], ['金・土・祝前日', [2800]]]);
  // 「土・日・祝日 ※2名様より受付」は 1 名様の表で null
  const solo = row.tables[row.schedule.solo.base];
  assert.deepEqual(solo.plans.find((p) => p.name === 'フリータイム 11:00～20:00').rows.map((r) => r.prices), [[1200, 1620], [null, null]]);
  // 12/1～1/8 の「一部料金を変更」は期間 "?"
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table]), [['2026-12-01', '2027-01-08', '?']]);
  // 開店が帯の始まりより前の曜日がある・帯の終わりより後に閉まる曜日がある店は読まない（時刻を推測しない）
  for (const hours of ['7:00～翌5:00', '11:00～翌5:00\n金・土・祝前日：11:00～翌9:00']) {
    const other = { ...shop, hours };
    assert.equal(convertUtahiro(other, { explicitBands: true }).reason, 'band-not-open-close', hours);
    assert.deepEqual([UH.utahiroRow('uh-131', other, { today: '2026-12-02' }).status, UH.utahiroRow('uh-131', other, { today: '2026-12-02' }).detail], ['unknown', 'v2: band-not-open-close'], hours);
  }
  // 営業時間の変更の告知がある店は、変わった時間を帯が覆うか分からないので読まない
  const changed = { ...shop, notices: [...shop.notices, '2026年12月31日(木)は営業時間を11:00～翌2:00に変更いたします。'] };
  assert.deepEqual([UH.utahiroRow('uh-131', changed, { today: '2026-12-02' }).reason, UH.utahiroRow('uh-131', changed, { today: '2026-12-02' }).detail], ['unreadable', 'v2: band-not-open-close']);
  // 変換する日で本体を変えない
  assert.deepEqual(UH.utahiroRow('uh-131', shop, { today: '2027-03-01' }), row);
  written('utahiro', [row]);
});

test('歌広場: 「※2名様より受付」の列は、2 名以上の料金として書き、1 名様の表では null', () => {
  const row = byId(UH.utahiroRows(uhShops, { today: TODAY }))['uh-113'];
  assert.ok(row.schedule.solo);
  const free = (index) => row.tables[index].plans.find((p) => p.kind === 'free');
  const regular = free(row.schedule.regular.base);
  const solo = free(row.schedule.solo.base);
  const weekend = (plan) => plan.rows.find((r) => r.days.includes('sat')).prices;
  assert.ok(weekend(regular).every(Number.isInteger));
  assert.ok(weekend(solo).every((cell) => cell === null));
  assert.deepEqual(solo.rows.find((r) => r.days[0] === 'rest').prices, regular.rows.find((r) => r.days[0] === 'rest').prices);
  assert.equal(row.schedule.solo.periods[0].table, '?');
});

test('歌広場: 営業時間の変更の告知は hours.overrides。変更後の時間が読めなければ "?"。料金の期間には入れない', () => {
  const rows = byId(UH.utahiroRows(uhShops, { today: TODAY }));
  const uh139 = rows['uh-139'];
  assert.deepEqual(uh139.schedule.regular.periods.map((p) => [p.from, p.to]), [['2026-12-04', '2026-12-31']]);
  assert.deepEqual(uh139.hours.overrides.map(({ from, to, hours }) => [from, to, hours]), [['2026-12-19', '2027-01-03', ['10:00', '29:00']]]);
  assert.ok(uh139.notices.some((n) => n.from === '2026-12-19'));
  // 曜日で閉店が違う店は、オープン時間だけの変更でも変更後の時間を決められない
  assert.equal(rows['uh-143'].hours.overrides[0].hours, '?');
  // 24 時間・開店時間の書き方
  const own = copy(uhShops['uh-1']);
  own.notices = ['2026年12月25日(金)～12月31日(木)の期間中は営業時間を24時間へ変更いたします。'];
  // 24 時間営業は、営業日の境から次の境まで（[05:00, 29:00]。jankara.mjs の parseHours と同じ書き方）
  assert.deepEqual(UH.utahiroRow('uh-1', own, { today: TODAY }).hours.overrides[0].hours, ['05:00', '29:00']);
  own.notices = ['2026年12月18日(金)から営業時間を11時～翌5時へ変更いたします。'];
  const open = UH.utahiroRow('uh-1', own, { today: TODAY });
  assert.deepEqual(open.hours.overrides[0].hours, ['11:00', '29:00']);
  assert.equal(open.schedule.regular.periods.length, 0, '営業時間の変更は料金の期間ではない');
  assert.equal(open.hours.overrides[0].to, L.addDays('2026-12-18', 400), '終わりのない変更は先読みより先まで');
});

test('歌広場: 告知を取った日と比べる。期間の中で取った表は period_no_table、日付が読めない告知は period_undatable', () => {
  const inside = copy(uhShops['uh-1']);
  inside.checked_at = jst('2026-12-05T12:00');
  assert.equal(UH.utahiroRow('uh-1', inside, { today: '2026-12-06' }).reason, 'period_no_table');
  const typo = copy(uhShops['uh-1']);
  typo.notices = ['2025年12月1日(火)～2026年12月31日(木)まで、一部料金を変更させていただきます。'];
  assert.equal(UH.utahiroRow('uh-1', typo, { today: TODAY }).reason, 'period_undatable');
  const unclear = copy(uhShops['uh-1']);
  unclear.notices = ['料金が異なる場合がございます'];
  assert.equal(UH.utahiroRow('uh-1', unclear, { today: TODAY }).reason, 'notice_unclear');
  const none = copy(uhShops['uh-1']);
  none.notices = [];
  const plain = UH.utahiroRow('uh-1', none, { today: TODAY });
  assert.deepEqual(plain.schedule.regular.periods, []);
  assert.ok(quotable(plain, '2026-12-15', { today: TODAY, lastSeen: '2026-11-26' }));
  assert.equal(quotable(plain, '2026-12-30', { today: TODAY, lastSeen: '2026-11-26' }), false, '年末年始は通常どおりと店のデータが言っていないので不明');
});

test('歌広場: 今日・12/15・1/10 に金額を出せる店（見本）', () => {
  const rows = UH.utahiroRows(uhShops, { today: TODAY });
  const count = (date) => rows.filter((row) => quotable(row, date, { today: TODAY, lastSeen: '2026-11-26' })).length;
  const priced = rows.filter((row) => row.status === 'priced').length;
  assert.equal(count('2026-11-30'), priced);
  assert.equal(count('2026-12-15'), 0, '見本はどの店も 12/15 が料金変更の期間の中');
  assert.equal(count('2027-01-10'), priced);
});

test('CONVC-01: 歌広場: ほかの店の料金の告知の期間を、その告知を見る前に確かめた店にも "?" で当てる（v2 の notice-other-shop）', () => {
  const a = copy(uhShops['uh-1']); // 告知あり（2026-12-04～2027-01-08）
  a.checked_at = jst('2026-11-29T12:00');
  const b = copy(uhShops['uh-1']); // 告知の出る前に取った記録（3 日に 1 回の取得）
  b.notices = [];
  b.checked_at = jst('2026-11-27T12:00');
  const c = copy(b); // 告知を見た後に確かめて、告知が無い店
  c.checked_at = jst('2026-11-30T09:00');
  const rows = byId(written('utahiro', UH.utahiroRows({ a, b, c }, { today: TODAY })));
  assert.deepEqual(rows.b.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]),
    [['2026-12-04', '2027-01-08', '?', 'period_unknown']]);
  assert.ok(rows.b.notes.some((note) => note.includes('ほかの店に料金の変更の告知')));
  assert.equal(quotable(rows.b, '2026-12-15', { today: TODAY, lastSeen: '2026-11-27' }), false, '特別期間に通常の表を出さない');
  assert.ok(quotable(rows.b, '2026-11-30', { today: TODAY, lastSeen: '2026-11-27' }), '期間の外は通常の表');
  assert.deepEqual(rows.c.schedule.regular.periods, []);
  assert.deepEqual(rows.a.schedule.regular.periods.map((p) => [p.from, p.to]), [['2026-12-04', '2027-01-08']]);
  // source/seen.json で告知の後に確かめていれば当てない
  const seen = byId(UH.utahiroRows({ a, b }, { today: TODAY, seen: { b: jst('2026-11-30T09:00') } }));
  assert.deepEqual(seen.b.schedule.regular.periods, []);
  // 期間の中で取った、告知の無い記録は period_no_table
  const late = copy(a);
  late.checked_at = jst('2026-12-06T09:00');
  const inside = copy(b);
  inside.checked_at = jst('2026-12-05T09:00');
  assert.equal(byId(UH.utahiroRows({ late, inside }, { today: '2026-12-07' })).inside.reason, 'period_no_table');
  // 終わった期間も当てたまま（変換する日で本体を変えない。CONV2-02）。b を確かめ直すまで（seen.json か checked_at が進むまで）残る
  assert.deepEqual(byId(UH.utahiroRows({ a, b }, { today: '2027-01-10' })).b, byId(UH.utahiroRows({ a, b }, { today: TODAY })).b);
});

test('CONVC-07: 歌広場は知らない形の告知の文があれば notice_unclear（v2 の noticePeriods と同じ守り）。日付つきのプランの告知は期間 "?"', () => {
  const shop = copy(uhShops['uh-1']);
  shop.notices = ['新しいサービスを始めました。'];
  assert.equal(UH.utahiroRow('uh-1', shop, { today: TODAY }).reason, 'notice_unclear');
  // メガビッグ（strict でない）は読み飛ばす
  assert.equal(MB.analyzeNotices(shop.notices, { today: TODAY, captured: '2026-11-26' }).reason, null);
  // 案内の文（詳しくは店舗まで…）は知らない形に数えない
  shop.notices = ['・2026年12月4日(金)～2027年1月8日(金)まで、一部料金を変更させていただきます。詳しくは店舗まで直接お問い合わせをお願いいたします。'];
  assert.equal(UH.utahiroRow('uh-1', shop, { today: TODAY }).status, 'priced');
  for (const text of ['2026年12月24日(木)はフリータイムのご利用はできません。', '2026年12月24日(木)～2026年12月25日(金)はウタ学割引の対象外となります。']) {
    shop.notices = [text];
    const row = UH.utahiroRow('uh-1', shop, { today: TODAY });
    assert.equal(row.status, 'priced', text);
    assert.equal(row.schedule.regular.periods[0].from, '2026-12-24', text);
    assert.equal(row.schedule.regular.periods[0].table, '?', text);
  }
  shop.notices = ['当面の間フリータイムを休止いたします。'];
  assert.equal(UH.utahiroRow('uh-1', shop, { today: TODAY }).reason, 'notice_unclear');
});

// ---- JOYSOUND ----

test('JOYSOUND: contact は contact_only、season（表を残していない）は period_no_table で告知の期間を残す。通常の表も不明', () => {
  const rows = byId(JS.joysoundRows({
    contact: { page: 'p', scope: 'standard-rates-v2', checked_at: jst('2026-11-30T10:00'), status: 'contact', sections: [] },
    season: {
      page: 'p', scope: 'standard-rates-v2', checked_at: jst('2026-11-30T10:00'), status: 'season', sections: [], season_until: 1799701200,
      notices: [{ from: 1795208400, until: 1799701200, text: '現在、年末年始特別料金を実施しております。記載の料金・コースと異なる場合がございます' },
        { from: null, until: null, text: '春休み・夏休み・年末年始など時期により料金が異なる場合がございます' }],
    },
    unparsed: { page: 'p', scope: 'standard-rates-v2', checked_at: 1, status: 'unparsed', sections: [] },
    unverified: { page: 'p', scope: 'standard-rates-v2', checked_at: 1, status: 'unverified', sections: [] },
    old: { page: 'p', scope: 'standard-rates', checked_at: 1, sections: [] },
  }, { today: TODAY, ids: ['js-none'] }));
  assert.deepEqual([rows.contact.status, rows.contact.reason], ['unknown', 'contact_only']);
  assert.deepEqual([rows.season.status, rows.season.reason], ['unknown', 'period_no_table']);
  assert.deepEqual(rows.season.notices.map((n) => [n.from, n.to]), [['2026-11-21', '2027-01-11']]);
  assert.ok(!('tables' in rows.season) && !('price_hint' in rows.season));
  assert.equal(rows.unparsed.reason, 'unreadable');
  assert.equal(rows.unverified.reason, 'not_collected');
  assert.equal(rows.old.reason, 'not_collected');
  assert.equal(rows['js-none'].reason, 'not_collected');
  written('joysound', Object.values(rows));
});

test('JOYSOUND: 表のある店は v3 の表になる。平日と土日祝で窓が違う 30 分は、時間帯を区切って合わせる。載っていない日は "?"', () => {
  const row = JS.joysoundRow('js-joysound-kanayama', jsShops['js-joysound-kanayama'], { today: '2027-01-20' });
  assert.equal(row.status, 'priced');
  const table = row.tables[0];
  assert.deepEqual(table.bands, [{ from: '10:00', to: '11:00' }, { from: '11:00', to: '18:00' }, { from: '18:00', to: '29:00' }]);
  assert.deepEqual(table.customers, ['学生会員', '学生', '会員', 'シニア', '一般']);
  const unit = (band) => table.plans.find((p) => p.kind === 'unit' && p.band === band);
  assert.deepEqual(unit(1).rows.map((r) => [r.label, r.prices[4]]), [['平日', 484], ['土日祝', 594]]);
  assert.deepEqual(unit(0).rows.find((r) => r.label === '平日').prices, ['?', '?', '?', '?', '?'], '平日の 10 時台は表にない');
  assert.deepEqual(unit(2).rows.find((r) => r.days.includes('pre_hol')).days, ['fri', 'sat', 'pre_hol']);
  assert.equal(unit(1).order_requirements[0].code, 'one_drink', '1ドリンク別は注文の条件で、金額に足さない');
  // 同じ名前のフリータイムは窓ごと。平日の昼フリータイムは土日祝が "?"
  const noon = table.plans.filter((p) => p.name === '昼フリータイム');
  assert.equal(noon.length, 2);
  assert.ok(noon.every((p) => p.rows.some((r) => r.prices.every((cell) => cell === '?'))));
  // v2 の金額と同じ
  const v2 = convertJoysoundShop(jsShops['js-joysound-kanayama'], { today: '2027-01-20' });
  for (const plan of v2.regular.flatMap((group) => group.plans).filter((p) => p.name === '夜フリータイム')) {
    const v3 = table.plans.find((p) => p.name === '夜フリータイム');
    assert.deepEqual(v3.rows.find((r) => r.days[0] === 'rest').prices, [plan.days[0].prices.学生, plan.days[0].prices.学生, plan.days[0].prices.会員, plan.days[0].prices.シニア, plan.days[0].prices.一般]);
  }
  written('joysound', [row]);
});

test('JOYSOUND: 告知の扱い（始まりより前に取った表は期間 "?"、期間の中は period_no_table、日付のない料金の注意書きは notice_unclear、金額に関わらない注意書きは注記）', () => {
  const base = copy(jsShops['js-joysound-kanayama']);
  base.checked_at = jst('2026-12-01T12:00');
  const future = { ...base, notices: [{ from: jst('2026-12-29T00:00'), until: jst('2027-01-04T06:00'), text: '年末年始特別料金を実施します' }] };
  const row = JS.joysoundRow('a', future, { today: '2026-12-02' });
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]), [['2026-12-29', '2027-01-03', '?', 'period_unknown']]);
  // update_joysound_prices.py は、始まりより前に取った表を告知つきの priced で残す（2026-12-02 から）。v2 は告知が終わるまで
  // その店を出さない（convertJoysoundShop の season）ので、v2 の出力は変わらない
  assert.equal(convertJoysoundShop({ ...future, status: 'priced' }, { today: '2026-12-02' }).reason, 'season');
  assert.equal(convertJoysoundShop({ ...future, status: 'priced' }, { today: '2027-01-05' }).reason, undefined, '告知が終わった後は表を配る');
  const ctx = { today: '2026-12-02', lastSeen: '2026-12-01' };
  assert.deepEqual(['2026-12-15', '2026-12-30', '2027-01-04'].map((date) => quotable(row, date, ctx)), [true, false, true],
    '1/4 は年末年始の注意する時期（12/29〜1/3）の外だが、先読み（確認から 60 日）の中で、期間の外は通常の表');
  const inside = { ...base, notices: [{ from: jst('2026-11-20T00:00'), until: jst('2027-01-04T06:00'), text: '年末年始特別料金を実施中' }] };
  assert.equal(JS.joysoundRow('b', inside, { today: '2026-12-02' }).reason, 'period_no_table');
  const open = { ...base, notices: [{ from: null, until: jst('2027-01-04T06:00'), text: '年末年始特別料金' }] };
  assert.equal(JS.joysoundRow('c', open, { today: '2026-12-02' }).reason, 'period_no_table', '始まりが分からない告知は、取ったときに出ていたとみなす');
  const hedge = { ...base, notices: [{ from: null, until: null, text: '春休み・夏休み・年末年始など時期により料金が異なる場合がございます' }] };
  assert.equal(JS.joysoundRow('d', hedge, { today: '2026-12-02' }).reason, 'notice_unclear');
  const note = { ...base, notices: [{ from: null, until: null, text: '繁忙期はフリータイムが実施されない場合がございます' }] };
  const noted = JS.joysoundRow('e', note, { today: '2026-12-02' });
  assert.equal(noted.status, 'priced');
  assert.ok(noted.notes[0].includes('繁忙期'));
  written('joysound', [row, noted]);
});

test('JOYSOUND: 飲み物の決まりを確かめていない記録・読めない表は unreadable', () => {
  const noNotes = copy(jsShops['js-joysound-kanayama']);
  delete noNotes.notes;
  assert.equal(JS.joysoundRow('a', noNotes, { today: '2027-01-20' }).reason, 'unreadable');
  const empty = { ...copy(jsShops['js-joysound-kanayama']), sections: [] };
  assert.equal(JS.joysoundRow('b', empty, { today: '2027-01-20' }).reason, 'unreadable');
});

// ---- JOYJOY ----

test('JOYJOY: 「～」付きの最低料金は表にも金額のセルにもしない。unknown / price_hint_only と price_hint', () => {
  const rows = byId(written('joyjoy', JJ.joyjoyRows(jjShops)));
  for (const row of Object.values(rows)) assert.ok(!('tables' in row) && !('schedule' in row), `${row.id}: 金額の表を持たない`);
  const sample = rows['jj-Sample-Store'];
  assert.deepEqual([sample.status, sample.reason], ['unknown', 'price_hint_only']);
  assert.deepEqual(sample.price_hint, { min: 135, text: 'お一人様30分 135円～、フリータイム 1,180円～（公式の最低料金。曜日・人数・時期により変わります）' });
  assert.equal(rows['jj-Withdrawn-Store'].reason, 'unreadable');
  assert.ok(!('price_hint' in rows['jj-Withdrawn-Store']));
});

test('JOYJOY: 期間の告知がある店も外さない（日付つきは notices、日付のない注意書きは notes）。ありえない金額は implausible', () => {
  const rows = byId(JJ.joyjoyRows(jjShops));
  assert.deepEqual(rows['jj-Year-End-Store'].notices, [{ text: '12/28~1/4は年末年始特別料金となります', from: '2026-12-28', to: '2027-01-04' }]);
  assert.equal(rows['jj-Year-End-Store'].reason, 'price_hint_only');
  assert.ok(rows['jj-Open-End-Store'].notes.some((note) => note.includes('年末年始は特別料金')));
  const odd = copy(jjShops['jj-Sample-Store']);
  odd.rates[0].windows[0].minimum_yen = 5;
  const bad = JJ.joyjoyRow('x', odd);
  assert.deepEqual([bad.reason, 'price_hint' in bad], ['implausible', false]);
  const closed = JJ.joyjoyRow('y', { rates: [], withdrawn: "開店前の店です: 'GRAND OPEN予定'", page: 'p' });
  assert.equal(closed.reason, 'closed');
  assert.equal(JJ.joyjoyRows({}, { ids: ['jj-new'] })[0].reason, 'not_collected');
});

test('JOYJOY: 最低料金が 1 つもない金額は出さない（今日・12/15・1/10 はどれも 0 店）', () => {
  const rows = JJ.joyjoyRows(jjShops);
  for (const date of ['2026-11-30', '2026-12-15', '2027-01-10']) {
    assert.equal(rows.filter((row) => quotable(row, date, { today: TODAY, lastSeen: '2026-11-29' })).length, 0);
  }
});

// ---- 実際の元データ（あれば）。件数ではなく、本体として書けること・店の数を確かめる ----

const REAL = {
  megabig: ['メガビッグ', (source, ids, today) => MB.megabigRows(source, { today, ids })],
  joyjoy: ['JOYJOY', (source, ids) => JJ.joyjoyRows(source, { ids })],
  joysound: ['JOYSOUND', (source, ids, today) => JS.joysoundRows(source, { today, ids })],
  utahiro: ['歌広場', (source, ids, today) => UH.utahiroRows(source, { today, ids })],
};

for (const [name, [chain, make]] of Object.entries(REAL)) {
  test(`実データ: ${name} の全店を 1 行ずつ書け、検査に通る`, { skip: !existsSync(join(ROOT, 'source', `${name}_prices.json`)) }, () => {
    const source = JSON.parse(readFileSync(join(ROOT, 'source', `${name}_prices.json`), 'utf8')).shops;
    const ids = MB.registryIds(chain, ROOT);
    const rows = written(name, make(source, ids, TODAY));
    assert.equal(rows.length, new Set([...Object.keys(source), ...ids]).size, '登録の店と元データの店が 1 行ずつ');
    for (const id of ids) assert.ok(rows.some((row) => row.id === id), id);
    const bad = rows.filter((row) => row.status === 'unknown' && ['conversion_error'].includes(row.reason));
    assert.deepEqual(bad.map((row) => `${row.id}: ${row.detail}`), [], '変換の誤りで外れた店はない');
  });
}

test('実データ: JOYJOY は金額の表を 1 店も作らない。JOYSOUND の contact は contact_only', { skip: !existsSync(join(ROOT, 'source', 'joyjoy_prices.json')) }, () => {
  const jj = JJ.joyjoyRows(JSON.parse(readFileSync(join(ROOT, 'source', 'joyjoy_prices.json'), 'utf8')).shops);
  assert.equal(jj.filter((row) => row.status === 'priced').length, 0);
  assert.ok(jj.every((row) => row.status === 'unknown'));
  const js = JSON.parse(readFileSync(join(ROOT, 'source', 'joysound_prices.json'), 'utf8')).shops;
  const rows = byId(JS.joysoundRows(js, { today: TODAY }));
  for (const [id, shop] of Object.entries(js)) if (shop.status === 'contact') assert.equal(rows[id].reason, 'contact_only', id);
});

test('実データ: メガビッグ・歌広場の v3 は、v2 が配る店の金額を同じ値で含む（v3 が v2 より少なくならない店は金額が一致する）', { skip: !existsSync(join(ROOT, 'source', 'megabig_prices.json')) }, () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'megabig_prices.json'), 'utf8')).shops;
  const rows = byId(MB.megabigRows(source, { today: TODAY, seen: MB.loadSeen('source/megabig_prices.json', ROOT) }));
  for (const [id, shop] of Object.entries(source)) {
    const v2 = convertMegabig(shop.sections, shop.hours, { ...shop, today: TODAY });
    if (v2.reason) continue; // v2 が外す店（期間の告知など）は v3 の方針が違う
    // ほかの店の告知の期間の中で取った表（v2 には無い守り。CONVC-01）は v3 の方針が違う
    if (rows[id].reason === 'period_no_table' && String(rows[id].detail).startsWith('ほかの店の告知')) continue;
    // 金額に関わる注記を読めない店（2026-12-02 の mb-1406「【土・日・祝のみ】…1名様のご利用の場合+200円」）は、v3 は金額を出さない
    if (rows[id].reason === 'notice_unclear') continue;
    assert.equal(rows[id].status, 'priced', `${id}: v2 が配る店は v3 でも priced`);
  }
});

// ---- 飲み物（jankara/docs/report/07-drink-display.md §5）----

const drinkTally = (rows, name) => {
  const out = {};
  for (const row of rows) {
    if (row.status !== 'priced') continue;
    assert.deepEqual(L.validateRow(row, { name, idType: 'str' }), [], row.id);
    for (const table of row.tables) {
      for (const plan of table.plans) {
        const key = `${plan.drink_bar ?? row.drink_bar ?? '(なし)'}|${(plan.order_requirements ?? row.order_requirements ?? []).map((item) => item.code).join(',')}|${plan.drink ?? ''}`;
        out[key] = (out[key] ?? 0) + 1;
      }
    }
  }
  return out;
};

test('飲み物: メガビッグの「飲み放題込み」は drink_bar true・義務なし。金額の読めないプラン（"?"）は込みかも不明', () => {
  const tally = drinkTally(MB.megabigRows(mbShops, { today: TODAY }), 'megabig');
  assert.ok(tally['true||飲み放題込み'] > 0, JSON.stringify(tally));
  assert.deepEqual(Object.keys(tally).sort(), ['(なし)||', 'true||飲み放題込み'], JSON.stringify(tally));
});

test('飲み物: 歌広場はソフトドリンク飲み放題のコースだけを載せるので、店の行が drink_bar true・義務なし', () => {
  const rows = UH.utahiroRows(uhShops, { today: TODAY });
  const priced = rows.filter((row) => row.status === 'priced');
  assert.ok(priced.length > 0);
  for (const row of priced) {
    assert.equal(row.drink_bar, true, row.id);
    assert.equal(row.order_requirements, undefined, row.id);
  }
  assert.deepEqual(Object.keys(drinkTally(rows, 'utahiro')), ['true||ドリンクバー付']);
});

test('飲み物: JOYSOUND の「ドリンクバー付」は true、「1ドリンク別」は false と one_drink', () => {
  const tally = drinkTally(JS.joysoundRows(jsShops, { today: '2027-01-20' }), 'joysound');
  assert.deepEqual(Object.keys(tally).sort(), ['false|one_drink|1ドリンク別', 'true||ドリンクバー付'], JSON.stringify(tally));
});

test('飲み物: 共通の表づくり（tableFromV2）は、区分で違う・書いていないプランを "?" にし、書いていなければ注文の義務も unknown', () => {
  const day = (prices) => [{ day: '全日', prices }];
  const { table } = MB.tableFromV2([{ band: 'フリータイム', plans: [
    { name: 'A', hours: '11:00~18:00', drink: '飲み放題込み', student_drink: '1ドリンク別', days: day({ 学生会員: 500, 会員: 600 }) },
    { name: 'B', hours: '11:00~18:00', drink: '', days: day({ 会員: 600 }) },
    { name: 'C', hours: '11:00~18:00', drink: '1ドリンク別', days: day({ 会員: 600 }) },
  ] }]);
  const plan = (name) => table.plans.find((p) => p.name === name);
  assert.equal(plan('A').drink_bar, '?');
  assert.deepEqual(plan('A').order_requirements.map((item) => item.code), ['one_drink']);
  assert.equal(plan('B').drink_bar, '?');
  assert.deepEqual(plan('B').order_requirements, [{ code: 'unknown', text: '注文の条件は公式の表で確認' }]);
  assert.equal(plan('C').drink_bar, false);
});

// ---- 独立レビュー 2 回目（メガビッグの 1 名様・祝前の列・ほかの店の告知・注記の数、歌広場の 24 時間営業、JOYJOY の注記の数） ----

const soloShop = () => {
  const shop = copy(mbShops['mb-0907']);
  const section = shop.sections.find((item) => item.header[0] === '30分' && item.time.startsWith('OPEN'));
  section.note += ' 土・日・祝の1名様利用は30分毎+100円の追加料金となります。';
  return shop;
};

test('メガビッグ ILIFE-03: 1 名様の規則が unknown なので、1 名様の文の無いプランは通常の金額を写さず "?"', () => {
  const row = MB.megabigRow('mb-0907', soloShop(), { today: TODAY });
  assert.equal(row.status, 'priced');
  const solo = row.tables[row.schedule.solo.base];
  const others = solo.plans.filter((p) => !(p.kind === 'unit' && p.band === 0));
  assert.ok(others.length >= 3, '夜の 30 分・フリータイム・パック');
  for (const plan of others) {
    for (const r of plan.rows) assert.ok(r.prices.every((cell) => cell === '?' || cell === null), `${plan.name} ${r.label}: ${r.prices}`);
  }
  // 1 名様の文がある昼の 30 分は、1 名様の金額（土日祝は +100、平日は通常と同じ）
  const day30 = solo.plans.find((p) => p.kind === 'unit' && p.band === 0);
  assert.ok(day30.rows.every((r) => r.prices.every(Number.isInteger)));
  written('megabig', [row]);
});

test('メガビッグ ILIFE-02: v2 の「平日」の列は公式の列の曜日（祝前・祝）で書く。v2 の既定の出力は変えない', () => {
  // 2027-01-10（日・1/11 の祝前日）の昼は、公式の「月～金・祝前」と「土・日・祝」の両方に当たる。片方を確定にしない
  const row = byId(MB.megabigRows(mbShops, { today: TODAY }))['mb-0937'];
  const day30 = row.tables[0].plans.find((p) => p.kind === 'unit' && p.band === 0);
  const picked = L.pickRows(day30.rows, L.dateAttrs('2027-01-10', HOLIDAYS));
  assert.equal(picked.chosen.length + picked.extra.length, 2, JSON.stringify(day30.rows.map((r) => r.label)));
  assert.ok(day30.rows.every((r) => !r.days.includes('rest')));
  // v2（既定）は今までどおり「平日」だけで、columnDays を添えない
  const v2 = convertMegabig(mbShops['mb-0937'].sections, mbShops['mb-0937'].hours, { ...mbShops['mb-0937'], today: TODAY });
  const days = [...v2.regular, ...v2.solo].flatMap((group) => group.plans.flatMap((plan) => plan.days));
  assert.ok(days.some((d) => d.day === '平日'));
  assert.ok(days.every((d) => !('columnDays' in d)));
});

test('メガビッグ CONVC-01: ほかの店の料金の告知の期間は、その告知を見た日より前に確かめた店にも "?" で当てる', () => {
  const notice = '12月4日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。';
  const noticed = withNotice('mb-0907', notice, '2026-11-29');
  const older = { ...copy(mbShops['mb-0937']), checked_at: jst('2026-11-27T12:00') };
  const newer = { ...copy(mbShops['mb-0937']), checked_at: jst('2026-11-30T09:00') };
  const rows = byId(MB.megabigRows({ noticed, older, newer }, { today: TODAY }));
  assert.equal(rows.older.status, 'priced');
  assert.deepEqual(rows.older.schedule.regular.periods.map((p) => [p.from, p.to, p.table, p.reason]), [['2026-12-04', '2027-01-03', '?', 'period_unknown']]);
  assert.ok(rows.older.notes.some((note) => note.includes('ほかの店')));
  assert.deepEqual(rows.newer.schedule.regular.periods, [], '告知を見た後に確かめた店は、自分の表のとおり');
  assert.deepEqual(rows.noticed.schedule.regular.periods.map((p) => [p.from, p.to]), [['2026-12-04', '2027-01-03']]);
  // 最後に確かめた日時（source/seen.json）が告知を見た日時より後なら当てない
  const seen = byId(MB.megabigRows({ noticed, older }, { today: TODAY, seen: { older: jst('2026-11-30T09:00') } }));
  assert.deepEqual(seen.older.schedule.regular.periods, []);
  // 期間の中で取った表は、期間の表か通常の表か分からない
  const started = withNotice('mb-0907', '11月27日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。', '2026-11-29');
  const inside = { ...copy(mbShops['mb-0937']), checked_at: jst('2026-11-28T12:00') };
  const two = byId(MB.megabigRows({ started, inside }, { today: TODAY }));
  assert.deepEqual([two.inside.status, two.inside.reason], ['unknown', 'period_no_table']);
  written('megabig', [...Object.values(rows), ...Object.values(two)]);
});

test('メガビッグ: 注記が 32 件を超える店は黙って切らず、その店だけ conversion_error（strict なら例外）', () => {
  const shop = copy(mbShops['mb-0907']);
  shop.notices = [...(shop.notices ?? []), ...Array.from({ length: 33 }, (_, i) => `混雑時、フリータイムのご利用は制限される場合がございます（第${i + 1}項）`)];
  const row = MB.megabigRow('mb-0907', shop, { today: TODAY });
  assert.equal(row.notes.length, 33, '33 件のまま');
  const dir = mkdtempSync(join(tmpdir(), 'v3others-'));
  try {
    const path = join(dir, 'megabig.jsonl');
    const result = L.writeLines(path, 'megabig', [row], { log: () => {} });
    assert.deepEqual(result.replaced, ['mb-0907']);
    const [out] = L.readLines(path, { name: 'megabig' }).rows;
    assert.deepEqual([out.status, out.reason], ['unknown', 'conversion_error']);
    assert.throws(() => L.writeLines(path, 'megabig', [row], { strict: true }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('JOYJOY: 注記・告知を 32 件で黙って切らない（多すぎる店は lib の検査で conversion_error）', () => {
  const record = copy(Object.values(jjShops).find((shop) => Array.isArray(shop.rates) && shop.rates.length));
  record.notices = Array.from({ length: 33 }, (_, i) => ({ text: `ご来店の際は会員証をご提示ください（その${i + 1}）` }));
  const row = JJ.joyjoyRow('jj-x', record);
  assert.equal(row.notes.length, 33 + (typeof record.note === 'string' && record.note.trim() ? 1 : 0));
});

test('歌広場: 24 時間営業の店の営業時間は [05:00, 29:00]（営業日の境から次の境まで）', () => {
  const shop = uhShops['uh-94'];
  assert.equal(shop.hours, '24時間営業');
  const row = UH.utahiroRow('uh-94', copy(shop), { today: TODAY });
  if (row.status !== 'priced') assert.fail(`${row.reason} ${row.detail}`);
  for (const key of [...WEEK, 'hol', 'pre_hol']) assert.deepEqual(row.hours.week[key], ['05:00', '29:00'], key);
  written('utahiro', [row]);
});

// ---- CONV2-02: 変換する日（today）で本体を変えない。CONV2-03: まとめた期間の label。ILIFE2-03: seen.json の効き方 ----

const DAYS_DEC = Array.from({ length: 32 }, (_, i) => L.addDays('2026-11-30', i)); // 2026-11-30 ～ 2026-12-31

test('CONV2-02: 同じ元データで today を 2026-11-30 から 2026-12-31 まで進めても、4 チェーンの行が同じ（見本と、終わる期間を足した店）', () => {
  const mb = {
    ...copy(mbShops),
    ended: withNotice('mb-0907', '2026年12月4日(金)～2026年12月10日(木)は特別料金を導入させていただいております。', '2026-11-29'),
  };
  const uh = {
    ...copy(uhShops),
    'uh-ended': {
      ...copy(uhShops['uh-1']),
      notices: ['2026年12月4日(金)～2026年12月10日(木)まで、一部料金を変更させていただきます。', '2026年12月20日(日)まで営業時間を短縮いたします。'],
    },
    'uh-borrower': { ...copy(uhShops['uh-1']), notices: [], checked_at: jst('2026-11-01T12:00') },
  };
  const js = copy(jsShops);
  js['js-ended'] = {
    ...copy(jsShops['js-joysound-kanayama']), checked_at: jst('2026-11-15T12:00'),
    notices: [{ from: jst('2026-11-20T00:00'), until: jst('2026-12-11T06:00'), text: '特別料金を実施します' }],
  };
  const make = {
    megabig: (today) => MB.megabigRows(mb, { today }),
    utahiro: (today) => UH.utahiroRows(uh, { today }),
    joysound: (today) => JS.joysoundRows(js, { today }),
    joyjoy: () => JJ.joyjoyRows(copy(jjShops)),
  };
  for (const [name, rowsOf] of Object.entries(make)) {
    const first = JSON.stringify(written(name, rowsOf(DAYS_DEC[0])));
    for (const today of DAYS_DEC.slice(1)) assert.equal(JSON.stringify(written(name, rowsOf(today))), first, `${name} ${today}`);
  }
  // 足した店に、終わる期間が本当にある（試験が空回りしていない）
  const ended = byId(MB.megabigRows(mb, { today: '2026-12-31' })).ended;
  assert.deepEqual(ended.schedule.regular.periods.map((p) => [p.from, p.to]), [['2026-12-04', '2026-12-10']]);
  const uhEnded = byId(UH.utahiroRows(uh, { today: '2026-12-31' }));
  // 料金の告知（〜12/10）と、時刻の無い短縮の告知（〜12/20）を合わせた期間
  assert.ok(uhEnded['uh-ended'].schedule.regular.periods.some((p) => p.to === '2026-12-20'));
  assert.ok(uhEnded['uh-borrower'].schedule.regular.periods.length > 0, 'ほかの店の告知の期間を当てた店');
  assert.deepEqual(byId(JS.joysoundRows(js, { today: '2026-12-31' }))['js-ended'].schedule.regular.periods.map((p) => [p.from, p.to]),
    [['2026-11-20', '2026-12-10']]);
});

test('CONV2-02: 年の無い日付は、変換する日ではなく表を取った日（checked_at）に一番近い年に読む', () => {
  const text = ['6月1日(月)～6月30日(火)は特別料金です'];
  // 2026-11-30 に取った表。変換する日が 2026-12-31 でも 2027-03-01 でも、取った日に近い回（2026-06）に読む
  const a = MB.analyzeNotices(text, { today: '2026-12-31', captured: '2026-11-30' });
  const b = MB.analyzeNotices(text, { today: '2027-03-01', captured: '2026-11-30' });
  assert.deepEqual(b, a);
  assert.deepEqual(a.periods.map(({ from, to }) => [from, to]), [['2026-06-01', '2026-06-30']]);
  // ほかの店に当てる期間（sightedPeriods）も、その店を取った日で読む
  const shop = { notices: text, checked_at: jst('2026-11-30T12:00') };
  assert.deepEqual(MB.sightedPeriods({ s: shop }, { today: '2027-03-01' }), MB.sightedPeriods({ s: shop }, { today: '2026-12-01' }));
});

test('CONV2-03: まとめた期間の label は、まとめた後の範囲を書く（uh-114: 自分の告知 12/7～1/8 と、ほかの店から当てた 12/4～12/31）', () => {
  const merged = MB.withBorrowed(
    [{ from: '2026-12-07', to: '2027-01-08', label: '2026年12月7日(月)～2027年1月8日(金)まで、一部料金を変更させていただきます。' }],
    [{ from: '2026-12-04', to: '2026-12-31', label: '2026-12-04～2026-12-31' }],
  );
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].from, merged[0].to], ['2026-12-04', '2027-01-08']);
  assert.ok(merged[0].label.startsWith('2026-12-04～2027-01-08: '), merged[0].label);
  assert.ok(merged[0].label.length <= 80);
  // まとめていない期間の label は告知の文のまま
  const single = MB.mergeDatePeriods([{ from: '2026-12-04', to: '2026-12-10', label: 'A' }, { from: '2026-12-20', to: null, label: 'B' }]);
  assert.deepEqual(single.map((p) => p.label), ['A', 'B']);
  // 終わりのない期間に吸い込まれた期間も、範囲を書く
  const open = MB.mergeDatePeriods([{ from: '2026-12-01', to: null, label: 'A' }, { from: '2026-12-04', to: '2026-12-10', label: 'B' }]);
  assert.deepEqual(open.map((p) => [p.from, p.to, p.label]), [['2026-12-01', null, '2026-12-01～: A / B']]);
  // 自分の告知どうしをまとめた期間（analyzeNotices）と JOYSOUND の期間も同じ
  const own = MB.analyzeNotices(['2026年12月1日(火)～2026年12月10日(木)は特別料金', '2026年12月5日(土)～2026年12月20日(日)は特別料金'],
    { today: TODAY, captured: '2026-11-27' });
  assert.deepEqual(own.periods.map((p) => [p.from, p.to, p.label.slice(0, 23)]), [['2026-12-01', '2026-12-20', '2026-12-01～2026-12-20: ']]);
  const js = {
    ...copy(jsShops['js-joysound-kanayama']), checked_at: jst('2026-11-15T12:00'),
    notices: [
      { from: jst('2026-12-01T00:00'), until: jst('2026-12-11T06:00'), text: '特別料金A' },
      { from: jst('2026-12-05T00:00'), until: jst('2026-12-21T06:00'), text: '特別料金B' },
    ],
  };
  assert.deepEqual(JS.joysoundRow('a', js, { today: TODAY }).schedule.regular.periods.map((p) => [p.from, p.to, p.label]),
    [['2026-12-01', '2026-12-20', '2026-12-01～2026-12-20: 特別料金A / 特別料金B']]);
});

test('ILIFE2-03: seen.json（最後に確かめた日時）で本体が変わるのは、ほかの店の告知を最初に見た日時を越えたときの 1 回だけ', () => {
  const a = copy(uhShops['uh-1']); // 告知あり（2026-12-04～2027-01-08）
  a.checked_at = jst('2026-11-29T12:00');
  const b = { ...copy(uhShops['uh-1']), notices: [], checked_at: jst('2026-11-27T12:00') };
  const rowOf = (seen) => byId(UH.utahiroRows({ a, b }, { today: TODAY, seen: seen === undefined ? {} : { b: seen } })).b;
  const none = rowOf();
  assert.ok(none.schedule.regular.periods.length > 0);
  // 告知を見た日時より前の確かめは、何度進んでも同じ
  for (const at of ['2026-11-28T09:00', '2026-11-29T11:00']) assert.deepEqual(rowOf(jst(at)), none, at);
  // 告知を見た日時より後に確かめると当てた期間が外れ（1 回だけ変わる）、その後は何度進んでも同じ
  const after = rowOf(jst('2026-11-30T09:00'));
  assert.deepEqual(after.schedule.regular.periods, []);
  for (const at of ['2026-12-05T09:00', '2027-01-20T09:00']) assert.deepEqual(rowOf(jst(at)), after, at);
  // メガビッグも同じ部品（borrowPeriods）
  const noticed = withNotice('mb-0907', '12月4日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。', '2026-11-29');
  const older = { ...copy(mbShops['mb-0937']), checked_at: jst('2026-11-27T12:00') };
  const mbRow = (seen) => byId(MB.megabigRows({ noticed, older }, { today: TODAY, seen: { older: seen } })).older;
  assert.deepEqual(mbRow(jst('2026-11-28T09:00')), mbRow(0));
  assert.deepEqual(mbRow(jst('2026-12-01T09:00')), mbRow(jst('2027-01-20T09:00')));
});

test('STABLE-03: ほかの店から借りる期間は、借りる側の店を読んだ日の前日より前に終わっていれば当てない（古い告知を残した店の取り直しで本体が揺れない）', () => {
  const hasBorrowNote = (row) => (row.notes ?? []).includes(MB.BORROWED_NOTE);
  // メガビッグ: 告知（12/4～1/3）を残したままの店 noticed と、告知の無い店 other
  const notice = '12月4日(金)～1月3日(日)は年末年始特別料金を導入させていただいております。';
  const mbRows = (noticedAt, otherAt) => byId(MB.megabigRows({
    noticed: withNotice('mb-0907', notice, noticedAt),
    other: { ...copy(mbShops['mb-0937']), checked_at: jst(`${otherAt}T12:00`) },
  }, { today: TODAY }));
  // noticed を other より後に取り直しても（告知を見た日時が other を越えても）、other の行は変わらない
  const before = mbRows('2027-01-18', '2027-01-19').other;
  const after = mbRows('2027-01-20', '2027-01-19').other;
  assert.deepEqual(after, before);
  assert.deepEqual(after.schedule.regular.periods, []);
  assert.equal(hasBorrowNote(after), false);
  // 読んだ日の前日に終わった期間は、まだ当てる（最後の日の深夜 5 時までの続き。STABLE-02 と同じ向き）
  const nextMorning = mbRows('2027-01-20', '2027-01-04').other;
  assert.deepEqual(nextMorning.schedule.regular.periods.map((p) => [p.from, p.to, p.table]), [['2026-12-04', '2027-01-03', '?']]);
  assert.equal(hasBorrowNote(nextMorning), true);
  assert.equal(hasBorrowNote(mbRows('2027-01-20', '2027-01-05').other), false);
  // 自分の告知の期間は、終わっても残す（CONV2-02）
  const own = mbRows('2027-01-20', '2027-01-19').noticed;
  assert.ok(own.schedule.regular.periods.some((p) => p.from === '2026-12-04' && p.to === '2027-01-03'), JSON.stringify(own.schedule.regular.periods));
  // まだ終わっていない期間は、今までどおり当てる
  assert.equal(hasBorrowNote(mbRows('2026-12-02', '2026-12-01').other), true);
  // 歌広場も同じ部品（borrowPeriods）: 告知 2026-12-04～2027-01-08 を残した店 a と、告知の無い店 b
  const uhRows = (aAt, bAt) => {
    const a = { ...copy(uhShops['uh-1']), checked_at: jst(`${aAt}T12:00`) };
    const b = { ...copy(uhShops['uh-1']), notices: [], checked_at: jst(`${bAt}T12:00`) };
    return byId(UH.utahiroRows({ a, b }, { today: TODAY }));
  };
  const uhAfter = uhRows('2027-01-20', '2027-01-19').b;
  assert.deepEqual(uhAfter, uhRows('2027-01-18', '2027-01-19').b);
  assert.equal(hasBorrowNote(uhAfter), false);
  assert.equal(hasBorrowNote(uhRows('2027-01-20', '2027-01-09').b), true);
  assert.equal(hasBorrowNote(uhRows('2027-01-20', '2027-01-10').b), false);
});

// ---- 実データ: 全チェーンの変換の、変換する日（today）と確認日時（checked_at・seen.json）に対する安定性 ----
// 作業用の写し（scripts・source・data・schema・chains.json）で convert_v3.mjs を 3 回動かし、build/v3/<name>.jsonl を比べる。
// 確かめるのは K3 の担当（ビッグエコー・メガビッグ・歌広場・JOYSOUND・JOYJOY）。ほかの名前は変わった店と欄を diagnostic に出すだけ。

const STABLE_NAMES = ['bigecho', 'megabig', 'utahiro', 'joysound', 'joyjoy', 'maneki', 'jankara', 'kan', 'cotedazur'];
const SOURCE_EXISTS = existsSync(join(ROOT, 'source', 'chain_prices.json')) && existsSync(join(ROOT, 'source', 'seen.json'));

function convertCopy(work, today) {
  const done = spawnSync(process.execPath, [join(work, 'scripts', 'v3', 'convert_v3.mjs'), '--today', today], {
    cwd: work, encoding: 'utf8', env: { ...process.env, CONVERT_TODAY: today }, maxBuffer: 64 << 20,
  });
  assert.ok(done.status === 0 || done.status === 2, `convert_v3 ${today}: ${done.status} ${String(done.stderr).slice(-500)}`);
  const out = {};
  const dir = join(work, 'build', 'v3');
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.jsonl'))) {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean);
    out[file.replace(/\.jsonl$/, '')] = { header: lines[0], rows: new Map(lines.slice(1).map((line) => [JSON.parse(line).id, line])) };
  }
  return out;
}

// 2 回の本体の違い。{name: [{id, from, to, keys}]}
function bodyChanges(a, b) {
  const out = {};
  for (const [name, body] of Object.entries(a)) {
    const other = b[name] ?? { header: null, rows: new Map() };
    const list = [];
    if (other.header !== body.header) list.push({ id: '(見出し)', keys: ['header'] });
    for (const [id, line] of body.rows) {
      if (other.rows.get(id) === line) continue;
      const before = JSON.parse(line);
      const after = other.rows.has(id) ? JSON.parse(other.rows.get(id)) : {};
      const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
      list.push({
        id, before, after, from: `${before.status}/${before.reason ?? ''}`, to: `${after.status}/${after.reason ?? ''}`, keys,
      });
    }
    if (list.length) out[name] = list;
  }
  return out;
}

// 確認日時を seconds 秒進める（元データの checked_at と source/seen.json の店ごとの日時。中身は変えない）
function shiftChecked(work, seconds) {
  const walk = (value, key) => {
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    return key === 'checked_at' && Number.isInteger(value) ? value + seconds : value;
  };
  for (const file of readdirSync(join(work, 'source')).filter((name) => name.endsWith('.json'))) {
    const path = join(work, 'source', file);
    const doc = walk(JSON.parse(readFileSync(path, 'utf8')));
    if (file === 'seen.json') {
      for (const shops of Object.values(doc.files ?? {})) for (const id of Object.keys(shops)) if (Number.isInteger(shops[id])) shops[id] += seconds;
    }
    writeFileSync(path, JSON.stringify(doc));
  }
}

const describe = (list) => list.slice(0, 20).map((c) => `${c.id}[${c.from}->${c.to}: ${c.keys.join(',')}${c.why ? ` ${c.why}` : ''}]`).join(' ');

test('実データ: 全チェーンの変換は、today を 30 日進めても・確認日時（checked_at・seen.json）を 1 日進めても本体を変えない（担当外の名前は報告だけ）',
  { skip: !SOURCE_EXISTS, timeout: 300000 }, (t) => {
    const work = mkdtempSync(join(tmpdir(), 'v3-real-stability-'));
    try {
      for (const part of ['scripts', 'source', 'data', 'schema', 'chains.json']) cpSync(join(ROOT, part), join(work, part), { recursive: true });
      const today = '2026-12-01';
      const base = convertCopy(work, today);
      const later = convertCopy(work, L.addDays(today, 30));
      shiftChecked(work, 86400);
      const checked = convertCopy(work, today);
      const bad = [];
      const { shops } = JSON.parse(readFileSync(join(work, 'source', 'chain_prices.json'), 'utf8')); // 1 日進めた後の確認日時
      const newest = L.dayNumber(L.jstDate(Math.max(...Object.values(shops).map((shop) => shop.checked_at))));
      const manekiShops = [ROOT, work].map((root) => JSON.parse(readFileSync(join(root, 'source', 'maneki_prices.json'), 'utf8')).shops);
      const [looksBefore, looksAfter] = manekiShops.map((shopsNow) => looksAsRead(shopsNow, { today }));
      // 進めた後の、店ごとの確認日（店によって数日ずれる。期間の境目をまたいだかは、その店の日で見る）
      const checkedDays = Object.fromEntries(Object.entries({ bigecho: 'chain_prices', maneki: 'maneki_prices', utahiro: 'utahiro_prices', cotedazur: 'cotedazur_prices',
        megabig: 'megabig_prices', joyjoy: 'joyjoy_prices', joysound: 'joysound_prices', jankara: 'prices', kan: 'ocr' }).map(([name, file]) => {
        const list = JSON.parse(readFileSync(join(work, 'source', `${file}.json`), 'utf8')).shops;
        return [name, new Map((Array.isArray(list) ? list.map((shop) => [shop.id, shop]) : Object.entries(list)).map(([id, shop]) => [String(id), shop.checked_at]))];
      }));
      const shopDay = (name, id) => { const at = checkedDays[name]?.get(String(id)); return at ? L.dayNumber(L.jstDate(at)) : newest; };
      // 不明 → 数字あり になってよい店: ビッグエコーの期間が終わった店（同じ 1 日を v3_bigecho_real_checked.test.mjs が確かめる）と、
      // まねきねこの、特別営業時間の欄の日が過ぎた店・載り始めから日数がたって全店共通の案内とみなした画像のページだけが理由で読まなかった店
      const opened = (name, c) => (name === 'bigecho' && c.from === 'unknown/contact_only')
        || (name === 'maneki' && c.before?.detail?.startsWith('special-hours '))
        // カラオケ館の、公式のページを確かめてから 14 日を過ぎた店（実際の時刻との差で決まる。確認日時を進めると 14 日より前に戻る）
        || (name === 'kan' && /14 日を過ぎています/.test(c.before?.detail ?? ''))
        || (name === 'maneki' && c.before?.detail === 'image_only (image-page)'
          && manekiShops[0][c.id].pages.some((page) => looksAfter.has(page.look) && !looksBefore.has(page.look)));
      // チェーンごと・店ごと消えた本体は、下の比べに出てこない
      for (const [label, bodies] of [['today+30日', later], ['確認日時+1日', checked]]) for (const name of STABLE_NAMES) {
        const [a, b] = [base[name], bodies[name]].map((body) => (body ? [...body.rows.keys()].sort().join(' ') : null));
        if (a === null || a !== b) bad.push(`${label} ${name}: 本体か店が無い・増えた`);
      }
      for (const [label, changes] of [['today+30日', bodyChanges(base, later)], ['確認日時+1日', bodyChanges(base, checked)]]) {
        for (const [name, list] of Object.entries(changes)) {
          // today を進めても何も変わらない。確認日時が進んで変わってよいのは、取った日が告知の期間に入った・出たことで説明できる店だけ
          // （決まりは tests/fixtures/v3/day_shift.mjs。金額そのもの・表の中身・目安の金額が変わる、変換に失敗する、は説明がつかない）
          const unexplainedOnes = list.map((c) => ({ ...c, why: unexplained(c.before, c.after, newest, { opened: opened(name, c), shopDay: shopDay(name, c.id) }) })).filter((c) => c.why);
          const unexplainedList = label === 'today+30日' ? list : unexplainedOnes;
          t.diagnostic(`${label} ${name}: ${list.length} 店が変わった（説明のつかないもの ${unexplainedList.length}）${describe(unexplainedList.length ? unexplainedList : list)}`);
          if (STABLE_NAMES.includes(name) && unexplainedList.length) bad.push(`${label} ${name}: ${describe(unexplainedList)}`);
        }
      }
      assert.deepEqual(bad, []);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
