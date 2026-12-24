// scripts/v3/kan.mjs（カラオケ館の v3 変換）の試験。公式には行かない。日付と時刻は引数で渡す。
// 入力は tests/fixtures/v3/kan/shops.json（実際の OCR の読み取りから写した 13 店）と、この中で組み立てる小さな HTML。
// 実データ（source/ocr.json・build/kan.json）を使う試験は、ファイルがなければ飛ばす。
// 実行: node --test tests/v3_kan.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { implausiblePrice } from '../scripts/plausible.mjs';
import { convertKanShop, kanReadImage, todayJst } from '../scripts/web/ocr.js';
import { checkLines, readLines, validateRow, writeLines } from '../scripts/v3/lib.mjs';
import { buildRow, convertKan as convertKanAt, convertShop as convertShopAt, kanLastSeen, readDateOf, readNotice, readOne, readShop } from '../scripts/v3/kan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TODAY = '2026-11-30';
// 変換する時刻（UNIX 秒）。写した店の page.checked_at（その店の verified_at）はこれより前の 14 日の内にある
const NOW = 1795925000;
// 公式の店ページが 30 分料金のタブに読み取った画像（番号 0）を見せている、と確かめた記録
const PAGE = { checked_at: NOW - 3600, tabs: [0, 3, 6] };
const convertShop = (id, shop, options = {}) => convertShopAt(id, shop, { now: NOW, ...options });
const convertKan = (source, options = {}) => convertKanAt(source, { now: NOW, ...options });
const fixtures = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'kan', 'shops.json'), 'utf8'));
const SOURCE = join(ROOT, 'source', 'ocr.json');
const BUILD = join(ROOT, 'build', 'kan.json');
const haveReal = existsSync(SOURCE) && existsSync(BUILD);

const shopOf = (id) => convertShop(id, fixtures[id], { today: TODAY }).row;
const tableOf = (row, which = 'regular') => row.tables[row.schedule[which].base];
const planOf = (table, band, course) => table.plans.find((plan) => plan.band === band && plan.course === course);
const column = (table, plan, name) => (plan.customers ?? table.customers).indexOf(name);

// ---- 組み立てる HTML（ocr.test.mjs と同じ形） ----

const head = (range, drinks, customers) => `<thead><tr><th rowspan="2">${range}</th>${drinks.map((drink) => `<th colspan="2">${drink}</th>`).join('')}</tr>`
  + `<tr>${customers.map((name) => `<th>${name}</th>`).join('')}</tr></thead>`;
const body = (rows) => `<tbody>${rows.map(([day, ...prices]) => `<tr><td>${day}</td>${prices.map((price) => `<td>${price}</td>`).join('')}</tr>`).join('')}</tbody>`;
const table = (range, drinks, customers, rows) => `<div data-label="Table"><table>${head(range, drinks, customers)}${body(rows)}</table></div>`;
const page = (...parts) => ['<div data-label="Section-Header"><h1>～お1人様30分 税込料金～</h1></div>', ...parts].join('\n');
const note = (text) => `<div data-label="Text"><p>${text}</p></div>`;

const day = table('11:00~18:00', ['1ドリンク制 or ドリンクバー + ¥660'], ['会員', '一般'], [['月~金', '¥150', '¥200'], ['土・日・祝', '¥240', '¥320']]);
const night = table('18:00~5:00', ['1ドリンク制'], ['会員', '一般'], [['月~木', '¥300', '¥400'], ['金・土・日<br>祝・祝前日', '¥360', '¥480']]);
const both = (html) => [html, html];

// ---- v2 を変えない ----

test('v2: 今の元データから convert.mjs と同じ手順で作った kan.json は build/kan.json とバイト単位で同じ', { skip: !haveReal }, () => {
  const source = JSON.parse(readFileSync(SOURCE, 'utf8'));
  const fields = ['regular', 'solo', 'week', 'flat', 'minStay', 'alerts', 'source_rates'];
  const isEmpty = (value) => value === undefined || value === null || (Array.isArray(value) && !value.length);
  const make = (now) => {
    const shops = {};
    for (const [id, shop] of Object.entries(source.shops)) {
      if (shop.chain !== 'カラオケ館') continue;
      const converted = convertKanShop(shop, { today: todayJst(process.env, now * 1000), now });
      if (converted.reason || implausiblePrice(converted)) continue;
      shops[id] = { checked_at: shop.checked_at };
      for (const field of fields) if (!isEmpty(converted[field])) shops[id][field] = converted[field];
    }
    return Buffer.from(JSON.stringify({ updated_at: source.updated_at, shops }), 'utf8');
  };
  // convert.mjs は時計の今（と JST の今日）で変換する（14 日画像を確かめていない店を外す）。build/kan.json は、
  // 元データを書いた時刻か、この試験の少し前（同じ流れの convert.mjs。1 時間前まで）に変換したもの。
  // 元データの時刻だけで比べると、元データが 14 日より古い日（OCR が続けて止まった・時計を先にずらして流す future-tests.yml）に、
  // convert.mjs は古い店を外し、この試験は外さないので、時計だけで落ちた（2026-12-17 の先の日付の試験）
  const clock = Math.floor(Date.now() / 1000);
  const build = readFileSync(BUILD);
  assert.ok([source.updated_at, clock, clock - 3600].some((now) => make(now).equals(build)), 'v2 の出力が build/kan.json と違います');
});

// ---- 実データ ----

// 実データには公式のページの記録（page）がまだ無い、または番号 0 でない店がある（そのままだと館の店が配られず、比べる店が 0 になる）。
// 変換の食い違いを見る試験なので、本物の page は上書きして、全店を「30 分料金のタブが読み取った画像（記録の url の番号）を見せている」と
// 確かめた体にして比べる（page の効き目は、下の「公式の店ページ」の試験が見る）
const withPages = (source) => ({
  ...source,
  shops: Object.fromEntries(Object.entries(source.shops).map(([id, shop]) => [id, shop?.chain === 'カラオケ館'
    ? { ...shop, page: { checked_at: source.updated_at, tabs: [kanReadImage(shop, id) ?? 0, 13, 16] } } : shop])),
});

test('実データ: v2 が配る店はすべて v3 でも配り、金額が同じ。出力は検査に通る', { skip: !haveReal }, (t) => {
  const source = withPages(JSON.parse(readFileSync(SOURCE, 'utf8')));
  const { rows, lastSeen } = convertKan(source, { today: TODAY, now: source.updated_at });
  const byId = new Map(rows.map((row) => [row.id, row]));
  let cells = 0;
  let v2 = 0;
  let kanShops = 0;
  for (const [id, shop] of Object.entries(source.shops)) {
    if (shop.chain !== 'カラオケ館') continue;
    assert.equal(typeof lastSeen[id], 'number');
    // 金額を出すのは番号 0 の画像だけ（2026-12-20）。タブの告知の画像を読んだ店（期間のあいだ）は、半分の下限の分母に入れない
    if (kanReadImage(shop, id) !== 0) continue;
    kanShops += 1;
    const old = convertKanShop(shop, { today: TODAY, now: source.updated_at });
    if (old.reason) continue;
    v2 += 1;
    const row = byId.get(id);
    assert.equal(row.status, 'priced', `${id} が v3 で配られません`);
    const compare = (plans, sub) => {
      for (const plan of plans[0].plans) {
        const from = plan.hours.split('～')[0].padStart(5, '0');
        const band = sub.bands.findIndex((window) => window.from === from);
        assert.ok(band >= 0, `${id}: 時間帯 ${plan.hours}`);
        plan.days.forEach((dayRow, at) => {
          for (const [name, price] of Object.entries(dayRow.prices)) {
            const found = sub.plans.filter((v3) => v3.band === band && (v3.customers ?? sub.customers).includes(name));
            assert.ok(found.length, `${id}: ${plan.hours} に ${name} の列がありません`);
            for (const v3 of found) {
              cells += 1;
              assert.equal(v3.rows[at].prices[(v3.customers ?? sub.customers).indexOf(name)], price, `${id} ${plan.hours} ${dayRow.day} ${name}`);
            }
          }
        });
      }
    };
    compare(old.regular, tableOf(row));
    if (old.solo.length) {
      assert.ok(typeof row.schedule.solo?.base === 'number', `${id}: v2 にある 1 名様の表が v3 に無い`);
      compare(old.solo, tableOf(row, 'solo'));
    } else {
      assert.equal(row.schedule.solo?.base, row.schedule.regular.base, `${id}: 1 名様は通常と同じ`);
    }
  }
  // POLICY-03: 今の件数ちょうどには縛らない（店の増減・読み取りの増減で毎日落ちないように）。空振りの試験にならないことと、
  // v2 が配る店が館の店の半分を下回る大きな崩れだけを見る
  // 告知の期間のあいだは番号 0 の画像の店が少ない（移行の後の形で 8 店）。分母が KAN_FEW 店未満なら、半分の下限は知らせるだけにする
  // （数店が読めなくなっただけで毎回落ちる誤報を避ける。比べた店の金額の厳密な比較は上でそのまま行う）
  const KAN_FEW = 10;
  if (kanShops >= KAN_FEW) assert.ok(v2 > 0 && v2 * 2 >= kanShops, `v2 が配る店 ${v2} が館の店 ${kanShops} の半分未満`);
  else t.diagnostic(`番号 0 の画像の館の店が ${kanShops} 店（${KAN_FEW} 店未満）なので、半分の下限は見ない。v2 が配る店 ${v2}`);
  assert.ok(cells >= v2, `比べた金額のマス ${cells} が店の数 ${v2} より少ない`);
  const priced = rows.filter((row) => row.status === 'priced').length;
  assert.ok(priced >= v2, `v3 の店数 ${priced} が v2 の ${v2} より少ない`);
  const dir = mkdtempSync(join(tmpdir(), 'kan3-'));
  try {
    const path = join(dir, 'kan.jsonl');
    writeLines(path, 'kan', rows, { strict: true });
    assert.equal(readLines(path, { name: 'kan' }).rows.length, rows.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 実際の読み取りから写した店 ----

test('v2 と同じ読み方: ドリンクバー付の昼と 1ドリンク制の夜。1 人の上乗せは土日祝の昼の表にだけ足す', () => {
  const row = shopOf('kan-1');
  assert.equal(row.status, 'priced');
  const regular = tableOf(row);
  const solo = tableOf(row, 'solo');
  assert.notEqual(row.schedule.solo.base, row.schedule.regular.base);
  assert.deepEqual(regular.bands, [{ from: '09:00', to: '19:00' }, { from: '19:00', to: '30:00' }]);
  const dayPlan = regular.plans[0];
  assert.equal(dayPlan.rows[0].days.join(), 'mon,tue,wed,thu,fri');
  assert.deepEqual(dayPlan.rows[0].prices, [150, 150, 170, 226]);
  assert.deepEqual(dayPlan.rows[1].prices, [230, 230, 280, 373]);
  assert.deepEqual(solo.plans[0].rows[0].prices, [150, 150, 170, 226]);
  assert.deepEqual(solo.plans[0].rows[1].prices, [280, 280, 330, 423]);
  assert.deepEqual(solo.plans[1].rows, regular.plans[1].rows);
  assert.equal(row.fees, undefined);
  // 飲み物の条件は、学生の列だけに掛かる見出しを全部の列に広げた読みと区別できないので、会員・一般の列は不明のまま
  assert.deepEqual(dayPlan.drink_for, { 学生会員: 'ドリンクバー付', 学生: 'ドリンクバー付' });
  assert.equal(dayPlan.drink, 'ドリンク条件は公式の表で確認');
});

test('「1ドリンク制 or ドリンクバー+¥N」は 2 つのコース。ドリンクバーの料金は fees の course（1 人 1 回、会員・一般）', () => {
  const row = shopOf('kan-121');
  const regular = tableOf(row);
  assert.deepEqual(row.fees, [{
    code: 'course', text: 'ドリンクバー付きのコース +¥650', per: 'person_visit', amount: 650,
    when: { course: 'ドリンクバー付き', customers: ['会員', '一般'] },
  }]);
  const one = planOf(regular, 0, '1ドリンク制');
  const bar = planOf(regular, 0, 'ドリンクバー付き');
  assert.deepEqual(one.order_requirements, [{ code: 'one_drink', text: '1ドリンク制' }]);
  assert.equal(bar.order_requirements, undefined);
  assert.deepEqual(one.rows, bar.rows);
  assert.deepEqual(one.rows[0].prices, [150, 200]);
  // 夜は 1ドリンク制だけ。ドリンクバー付きのコースは夜にはない（夜に付けられるかは公式の表に無い）
  assert.equal(planOf(regular, 1, 'ドリンクバー付き'), undefined);
  assert.deepEqual(planOf(regular, 1, '1ドリンク制').rows[0].prices, [490, 653]);
});

test('朝の「別途ドリンクバー¥N をご注文」の帯は、ドリンクバー付きのコースだけにして、同じ fees を掛ける', () => {
  const row = shopOf('kan-71');
  const regular = tableOf(row);
  assert.equal(row.fees.length, 1);
  assert.equal(row.fees[0].amount, 660);
  assert.deepEqual(regular.bands[0], { from: '09:00', to: '11:00' });
  assert.deepEqual(regular.plans.filter((plan) => plan.band === 0).map((plan) => plan.course), ['ドリンクバー付き']);
  assert.deepEqual(planOf(regular, 0, 'ドリンクバー付き').rows[0].prices, [130, 173]);
  // 昼は選べる。夜の学生はドリンクバー付が含まれる（追加料金は会員・一般にだけ）
  assert.deepEqual(regular.plans.filter((plan) => plan.band === 1).map((plan) => plan.course).sort(), ['1ドリンク制', 'ドリンクバー付き']);
  assert.deepEqual(planOf(regular, 2, 'ドリンクバー付き').customers, ['学生会員', '学生']);
  assert.deepEqual(row.fees[0].when.customers, ['会員', '一般']);
});

test('コースにできない店の必須の帯は、追加料金を足せないので掛かる区分の金額を "?" にする。時間帯の形が読めない帯は丸ごと "?"', () => {
  const row = shopOf('kan-124');
  const regular = tableOf(row);
  assert.equal(row.fees, undefined);
  assert.deepEqual(regular.bands[0], { from: '09:00', to: '11:00' });
  const morning = regular.plans.find((plan) => plan.band === 0);
  assert.ok(morning.rows.every((one) => one.prices.every((price) => price === '?')));
  // 昼は金額を出す
  assert.deepEqual(regular.plans.find((plan) => plan.band === 1).rows[0].prices, [120, 120, 180, 240]);
});

test('時間帯のない 1 人の上乗せの注記は、1 名様だけを不明にする（2 名以上の金額は出す）', () => {
  const row = shopOf('kan-153');
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  assert.equal(row.tables.length, 1);
  assert.deepEqual(tableOf(row).plans[0].rows[0].prices, [150, 150, 180, 150, 240]);
});

test('学生の列の「0円 120分 延長…」のセルは "?"。会員・一般の金額は出す', () => {
  const row = shopOf('kan-107');
  const first = tableOf(row).plans[0];
  assert.deepEqual(tableOf(row).bands[0], { from: '11:00', to: '18:00' });
  assert.deepEqual(first.rows[0].prices, ['?', '?', 150, 200]);
  assert.deepEqual(first.rows[1].prices, ['?', '?', 240, 320]);
});

test('区分の見出しが 1 行目に並ぶ表（飲み物の見出し付き）を読む', () => {
  const row = shopOf('kan-15');
  assert.equal(row.status, 'priced');
  assert.deepEqual(tableOf(row).plans[0].rows[0].prices, [100, 100, 150, 200]);
  assert.deepEqual(tableOf(row).plans[0].drink_for, { 一般: '1ドリンク制 or ドリンクバー+¥770', 会員: '1ドリンク制 or ドリンクバー+¥770' });
});

test('2 回の読みで「別途ドリンクバー」の表の読み方が違えば、その時間帯だけ金額を出さない', () => {
  const row = shopOf('kan-16');
  assert.equal(row.status, 'priced');
  const regular = tableOf(row);
  assert.ok(regular.plans.find((plan) => plan.band === 0).rows.every((one) => one.prices.every((price) => price === '?')));
  assert.deepEqual(regular.plans.find((plan) => plan.band === 1).rows[0].prices, [180, 180, 150, 200]);
});

test('公式の店ページ: 30 分料金のタブが読み取った画像（番号 0）だと確かめられた店だけ配る。別の画像は notice_unclear、ほかは unreadable。告知とは断定しない', () => {
  const base = fixtures['kan-1'];
  assert.equal(convertShop('kan-1', { ...base, page: PAGE }, { today: TODAY }).row.status, 'priced');
  // 記録なし
  const { page: _drop, ...without } = base;
  const none = convertShop('kan-1', without, { today: TODAY });
  assert.deepEqual(none.row, { id: 'kan-1', status: 'unknown', reason: 'unreadable', detail: '公式のページを確かめた記録がありません' });
  // 古い記録（14 日を過ぎた）と、ちょうど 14 日
  const days = (count) => ({ ...base, page: { ...PAGE, checked_at: NOW - count * 86400 } });
  assert.match(convertShop('kan-1', days(15), { today: TODAY }).row.detail, /14 日を過ぎています/);
  assert.equal(convertShop('kan-1', days(15), { today: TODAY }).row.reason, 'unreadable');
  assert.equal(convertShop('kan-1', days(14), { today: TODAY }).row.status, 'priced');
  // 未来の時刻の記録は使わない
  assert.equal(convertShop('kan-1', days(-2), { today: TODAY }).row.status, 'unknown');
  // 30 分料金のタブの画像の番号が違う（番号 0 の画像は、ページが見せている画像ではない）。ほかのタブが 0 でも配らない。
  // 理由は notice_unclear（unreadable にすると v3 の見張りが壊れと数え、告知の期間のあいだ毎回 ::error:: になる）
  for (const tabs of [[1, 4, 7], [2, 5, 8], [3, 0, 0], [123456789, 4, 7]]) {
    const result = convertShop('kan-1', { ...base, page: { ...PAGE, tabs } }, { today: TODAY });
    assert.equal(result.row.status, 'unknown', JSON.stringify(tabs));
    assert.equal(result.row.reason, 'notice_unclear');
    assert.equal(result.reason, 'page-image');
    assert.ok(result.row.detail.length <= 190 && result.row.detail.includes('その画像はまだ読めていません'), result.row.detail);
    assert.ok(!/告知です|期間の料金です/.test(result.row.detail), result.row.detail);
    assert.deepEqual(validateRow(result.row, { name: 'kan', idType: 'str' }), []);
  }
  assert.equal(convertShop('kan-1', { ...base, page: { ...PAGE, tabs: [1, 4, 7] } }, { today: TODAY }).row.detail,
    '公式のページが 30 分料金のタブに、読み取った画像（番号 0）とは別の画像（番号 1）を見せています。その画像はまだ読めていません');
  // タブが 3 つでない店（30 分料金のタブが 0 でも配らない）は unreadable（新しい理由 page-tabs）
  for (const tabs of [[0, 3], [0, 3, 6, 9], [0, 1, 2, 3, 4, 5, 6, 7]]) {
    const result = convertShop('kan-1', { ...base, page: { ...PAGE, tabs } }, { today: TODAY });
    assert.deepEqual(result.row, { id: 'kan-1', status: 'unknown', reason: 'unreadable', detail: `公式のページの料金のタブが 3 つではありません（${tabs.length} 個）` });
    assert.equal(result.reason, 'page-tabs');
  }
  // 読めなかった記録（前の成功は残らない。tabs があっても error があれば読めなかった）・形の違う記録
  const unread = convertShop('kan-1', { ...base, page: { checked_at: PAGE.checked_at, error: 'タブの入れ物が無い' } }, { today: TODAY }).row;
  assert.deepEqual(unread, { id: 'kan-1', status: 'unknown', reason: 'unreadable', detail: '公式のページを読めませんでした: タブの入れ物が無い' });
  assert.equal(convertShop('kan-1', { ...base, page: { ...PAGE, error: 'x' } }, { today: TODAY }).reason, 'page-unread');
  assert.equal(convertShop('kan-1', { ...base, page: { ...PAGE, error: 'x' } }, { today: TODAY }).row.reason, 'unreadable');
  for (const page of [null, 'x', [], {}, { checked_at: 'now', tabs: [0, 3, 6] }, { checked_at: PAGE.checked_at, tabs: [0] }, { checked_at: PAGE.checked_at, tabs: [0, 3, '6'] },
    { ...PAGE, extra: 1 }]) {
    assert.equal(convertShop('kan-1', { ...base, page }, { today: TODAY }).row.reason, 'unreadable', JSON.stringify(page));
    assert.equal(convertShop('kan-1', { ...base, page }, { today: TODAY }).row.status, 'unknown', JSON.stringify(page));
  }
  // 館の全店でも同じ（記録のない店は全部 unknown。reasons に理由の種類が出る）
  const own = (number) => ({ ...base, url: `https://karaokekan.net/shop2price/image/${number}/0` });
  const result = convertKan({ shops: { 'kan-1': { ...without }, 'kan-2': { ...own(2), page: PAGE }, 'kan-3': { ...own(3), page: { ...PAGE, tabs: [1, 4, 7] } },
    'kan-4': { ...own(4), page: { ...PAGE, tabs: [0, 3] } } } }, { today: TODAY });
  assert.equal(result.rows.filter((row) => row.status === 'priced').length, 1);
  assert.deepEqual(result.reasons, { 'page-missing': 1, 'page-image': 1, 'page-tabs': 1 });
  assert.deepEqual(result.rows.map((row) => row.reason ?? null), ['unreadable', null, 'notice_unclear', 'unreadable']);
  // 記録の url が別の店の画像なら、番号が合っても配らない（kan-2 の記録に kan-1 の画像の url）
  const other = convertShop('kan-2', { ...base, page: PAGE }, { today: TODAY });
  assert.deepEqual([other.row.reason, other.reason], ['notice_unclear', 'page-image']);
});

test('公式の店ページ: 告知の期間の理由（page-image）は v3 の見張りで壊れに数えない。unreadable の理由は壊れのまま', () => {
  // validate_data.py の V3_PERIOD_UNKNOWN（notice_unclear は期間・告知の理由）と、見張りの「壊れ」の分け方
  const text = readFileSync(join(ROOT, 'scripts', 'validate_data.py'), 'utf8');
  assert.match(text, /V3_PERIOD_UNKNOWN = frozenset\(\{[^}]*"notice_unclear"/);
  assert.match(text, /return reason not in V3_PERIOD_UNKNOWN and reason not in V3_EXPECTED_UNKNOWN/);
});

test('読めない店は unknown にして理由を付ける。2 回の読みが違う店・時間帯の読めない注記の店も配らない', () => {
  assert.deepEqual(shopOf('kan-139'), { id: 'kan-139', status: 'unknown', reason: 'unreadable', detail: 'reads-differ' });
  // 表より前の「別途ドリンクバー」の文は、どの時間帯のものか分からない
  assert.equal(shopOf('kan-100').status, 'unknown');
  const changed = { ...fixtures['kan-1'], latest_key: 'other' };
  assert.deepEqual(convertShop('kan-1', changed, { today: TODAY }).row, { id: 'kan-1', status: 'unknown', reason: 'unreadable', detail: 'image-changed' });
  assert.equal(convertShop('kan-1', { ...fixtures['kan-1'], reads: [fixtures['kan-1'].reads[0]] }, { today: TODAY }).row.detail, 'single-read');
});

test('変換した日に依らない: 画像の中の期間の告知は、変換する日ではなく画像を確かめた日（kanLastSeen）で終わったかを決める', () => {
  // kan-1 は 2026-11-29 に確かめた。12/10 まで の告知は確かめた日にまだ終わっていないので、変換する日が過ぎても店は unknown のまま
  const shop = structuredClone(fixtures['kan-1']);
  shop.reads = shop.reads.map((html) => `${html}<p>★11/20~12/10は特別料金となります。</p>`);
  assert.equal(readDateOf(shop), '2026-11-29');
  const base = convertShop('kan-1', shop, { today: TODAY }).row;
  assert.equal(base.reason, 'period_undatable');
  for (const today of ['2026-12-12', '2026-12-31', '2027-03-01']) assert.deepEqual(convertShop('kan-1', shop, { today }).row, base, today);
  // 期間が終わった後に、画像が変わっていないと確かめた記録なら、告知は終わったものとして表を読む（2 回一致の条件はそのまま）
  const verified = { ...shop, verified_at: Date.UTC(2026, 11, 12, 3) / 1000 };
  assert.equal(convertShop('kan-1', verified, { today: TODAY }).row.status, 'priced');
  assert.equal(convertShop('kan-1', { ...verified, reads: [verified.reads[0]] }, { today: TODAY }).row.detail, 'single-read');
  // 写した 13 店の出力も、today を 2026-11-30 から 2026-12-31 まで進めてバイト単位で同じ
  const text = (today) => JSON.stringify(convertKan({ shops: fixtures }, { today }).rows);
  const first = text(TODAY);
  for (let day = 1; day <= 31; day += 1) assert.equal(text(`2026-12-${String(day).padStart(2, '0')}`), first, `2026-12-${day}`);
});

test('確認日時: max(verified_at, checked_at)。確かめた記録のない店は 2026-11-25 22:10 UTC', () => {
  assert.equal(kanLastSeen({ verified_at: 100, checked_at: 200, latest_key: 'x' }), 200);
  assert.equal(kanLastSeen({ verified_at: 300, checked_at: 200, latest_key: 'x' }), 300);
  const legacy = Date.UTC(2026, 10, 25, 22, 10) / 1000;
  assert.equal(kanLastSeen({ checked_at: 1, url: 'https://karaokekan.net/shop2price/image/9/0' }), legacy);
  assert.equal(kanLastSeen({ checked_at: 1, url: 'https://karaokekan.net/shop2price/image/24/0' }), 1);
});

// ---- 組み立てた HTML ----

test('読み取りが 1 回か、2 回で金額が違えば使わない。一般が会員の 4/3 倍と合わない行は 2 回とも同じでも読まない', () => {
  const html = page(day, night);
  assert.equal(readShop([html], { today: TODAY }).reason, 'single-read');
  // 会員 150・一般 200 を会員 165・一般 220 に変えた読み（検算は通る）と食い違う
  assert.equal(readShop([html, html.replace('¥150', '¥165').replace('¥200', '¥220')], { today: TODAY }).reason, 'reads-differ');
  assert.equal(readShop([html, html.replace('¥150', '¥160')], { today: TODAY }).reason, 'ratio');
  assert.equal(readShop(both(html.replace('¥200', '¥201')), { today: TODAY }).reason, 'ratio');
  assert.equal(readShop(both(html.replace('30分', '60分')), { today: TODAY }).reason, 'not-30min');
  assert.equal(readShop(both(`${html}<p>税別</p>`), { today: TODAY }).reason, 'tax-excluded');
});

test('飲み物の見出しの対応づけが 2 回で違えば、金額は使うが飲み物は不明にする', () => {
  const html = page(day, night);
  const other = html.replace('<th colspan="2">1ドリンク制</th>', '<th colspan="2">ドリンクバー付</th>');
  const read = readShop([html, other], { today: TODAY });
  assert.equal(read.reason, undefined);
  assert.equal(read.tables[1].attrs.every((attr) => attr === null), true);
  const built = buildRow('kan-x', read).row;
  assert.equal(tableOf(built).plans.find((plan) => plan.band === 1).drink_for, undefined);
  assert.equal(tableOf(built).plans.find((plan) => plan.band === 1).drink, 'ドリンク条件は公式の表で確認');
});

test('1 人の上乗せ: 全時間帯・全曜日・全区分に掛かる注記だけ fees の solo_extra。曜日・時間帯・区分が決まる注記は 1 名様の表', () => {
  const all = note('★OPEN~CLOSE のひとりカラオケでのご利用は上記金額+¥50となります。').replace('CLOSE', '5:00');
  const uniform = readShop(both(page(day, all, night)), { today: TODAY });
  // OPEN~5:00 は夜の帯（18:00~5:00）の終わりまで届く。全帯を覆うので fees にする
  const row = buildRow('kan-x', uniform).row;
  assert.deepEqual(row.fees.at(-1), { code: 'solo_extra', text: 'ひとりカラオケ +¥50', per: 'person_unit', amount: 50, when: { people: 1 }, applies_to: ['unit'] });
  assert.equal(row.tables.length, 1);
  assert.equal(row.schedule.solo.base, row.schedule.regular.base);
  const partial = note('★土・日・祝(OPEN~18:00)の、お一人様でのご利用は上記金額+¥50となります。');
  const rowB = buildRow('kan-x', readShop(both(page(day, partial, night)), { today: TODAY })).row;
  assert.ok((rowB.fees ?? []).every((fee) => fee.code !== 'solo_extra'));
  assert.equal(rowB.tables.length, 2);
  const solo = rowB.tables[rowB.schedule.solo.base];
  assert.deepEqual(solo.plans[0].rows.map((one) => one.prices), [[150, 200], [290, 370]]);
  assert.deepEqual(solo.plans.find((plan) => plan.band === 1).rows, tableOf(rowB).plans.find((plan) => plan.band === 1).rows);
  // 区分だけを書いた注記（会員・一般の形ではない）は、区分を落として読まないよう店ごと読まない
  const customers = note('★会員(OPEN~18:00)のお一人様でのご利用は上記金額+¥50となります。');
  assert.equal(readShop(both(page(day, customers, night)), { today: TODAY }).reason, 'unknown-note');
  const free = note('★ひとりカラオケのご利用は上記金額+¥50となります。');
  assert.equal(readShop(both(page(day, free, night)), { today: TODAY }).solo.state, 'unknown');
});

test('1 人の上乗せの時間帯が帯の途中までなら、その帯の掛かる区分は "?"。曜日の行が合わない行も "?"', () => {
  const half = note('★土・日・祝(OPEN~14:00)の、お一人様でのご利用は上記金額+¥50となります。');
  const row = buildRow('kan-x', readShop(both(page(day, half, night)), { today: TODAY })).row;
  const solo = row.tables[row.schedule.solo.base];
  assert.deepEqual(solo.plans[0].rows.map((one) => one.prices), [[150, 200], ['?', '?']]);
  const rowDays = buildRow('kan-x', readShop(both(page(day, note('★土・日・祝(OPEN~5:00)の、お一人様でのご利用は上記金額+¥50となります。'), night)), { today: TODAY })).row;
  const soloDays = rowDays.tables[rowDays.schedule.solo.base];
  assert.deepEqual(soloDays.plans.find((plan) => plan.band === 1).rows.map((one) => one.prices), [[300, 400], ['?', '?']]);
});

test('学生・シニアの列の検算: 平日が土日祝より高い、値が一般の 1.5 倍を超える、会員の 1/4 に満たない列は読まない', () => {
  const make = (rows) => page(table('11:00~18:00', ['ドリンクバー付'], ['学生', '会員', '一般'], rows), night);
  const ok = make([['月~金', '¥150', '¥150', '¥200'], ['土・日・祝', '¥240', '¥240', '¥320']]);
  assert.equal(readShop(both(ok), { today: TODAY }).reason, undefined);
  const weekdayHigh = make([['月~金', '¥300', '¥150', '¥200'], ['土・日・祝', '¥240', '¥240', '¥320']]);
  assert.equal(readShop(both(weekdayHigh), { today: TODAY }).reason, 'implausible');
  const tooHigh = make([['月~金', '¥150', '¥150', '¥200'], ['土・日・祝', '¥500', '¥240', '¥320']]);
  assert.equal(readShop(both(tooHigh), { today: TODAY }).reason, 'implausible');
  const tooLow = make([['月~金', '¥30', '¥150', '¥200'], ['土・日・祝', '¥240', '¥240', '¥320']]);
  assert.equal(readShop(both(tooLow), { today: TODAY }).reason, 'implausible');
  assert.equal(convertShop('kan-x', { chain: 'カラオケ館', key: 'k', reads: both(tooLow), page: PAGE }, { today: TODAY }).row.reason, 'implausible');
});

test('飲み物の見出しの付き方: 会員・一般だけの表は全部の列へ、学生の列もある表は決められる列だけ', () => {
  const members = readOne(page(day, night), TODAY);
  assert.deepEqual(members.tables[0].attrs.map((attr) => attr.kind), ['or', 'or']);
  assert.equal(members.tables[0].attrs[0].amount, 660);
  const three = table('11:00~18:00', ['1ドリンク制 or ドリンクバー + ¥660'], ['学生', '会員', '一般'], [['月~金', '¥100', '¥150', '¥200'], ['土・日・祝', '¥200', '¥240', '¥320']]);
  assert.deepEqual(readOne(page(three, night), TODAY).tables[0].attrs.map((attr) => attr?.kind ?? null), [null, 'or', 'or']);
  const twoHeads = table('11:00~18:00', ['ドリンクバー付', '1ドリンク制'], ['学生', '会員', '一般'], [['月~金', '¥100', '¥150', '¥200'], ['土・日・祝', '¥200', '¥240', '¥320']]);
  assert.deepEqual(readOne(page(twoHeads, night), TODAY).tables[0].attrs.map((attr) => attr?.kind ?? null), ['incl', 'one', 'one']);
});

test('v3 の本体: 理由のコードは lib の理由、id は文字列、検査に通る', () => {
  const unknown = [{ id: 'kan-9', status: 'unknown', reason: 'unreadable', detail: 'band-note' }];
  const source = { shops: { 'kan-9': { chain: 'カラオケ館', key: 'k', reads: [page(day), page(day.replace('18:00', '17:00'))], page: PAGE } } };
  const { rows, reasons } = convertKan(source, { today: TODAY });
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[0].reason, 'unreadable');
  assert.equal(reasons['reads-differ'], 1);
  assert.equal(checkLines(`${JSON.stringify({ format: 3, id_type: 'str', kind: 'prices', name: 'kan', schema: 1 })}\n${JSON.stringify(unknown[0])}\n`, { name: 'kan' }).errors.length, 0);
});

// ---- 飲み物（jankara/docs/report/07-drink-display.md §5）----

test('飲み物: 1ドリンク制のコースは drink_bar false と one_drink、ドリンクバー付きのコースは true（追加料金は fees の course）', () => {
  const regular = tableOf(shopOf('kan-121'));
  const one = planOf(regular, 0, '1ドリンク制');
  const bar = planOf(regular, 0, 'ドリンクバー付き');
  assert.equal(one.drink_bar, false);
  assert.equal(bar.drink_bar, true);
  assert.equal(bar.order_requirements, undefined);
  assert.equal(planOf(regular, 1, '1ドリンク制').drink_bar, false);
});

test('飲み物: 見本の全店で、drink_bar は見出しの読みと合う（決められない列があれば "?" と注文の義務）。出力は検査に通る', () => {
  const seen = { true: 0, false: 0, '?': 0 };
  for (const id of Object.keys(fixtures)) {
    const { row } = convertShop(id, fixtures[id], { today: TODAY });
    if (row.status !== 'priced') continue;
    assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), [], id);
    for (const table of row.tables) {
      for (const plan of table.plans) {
        seen[String(plan.drink_bar)] += 1;
        const codes = (plan.order_requirements ?? []).map((item) => item.code);
        if (plan.drink_bar === true) assert.deepEqual(codes, [], `${id} ${plan.group}`);
        else if (plan.drink_bar === false) assert.deepEqual(codes, ['one_drink'], `${id} ${plan.group}`);
        else {
          assert.equal(plan.drink_bar, '?', `${id} ${plan.group}`);
          assert.equal(codes.length, 1, `${id} ${plan.group}`);
          // 1ドリンク制の列だけ分かっていない（見出しを掛けられない列がある）なら unknown
          if (!codes.includes('one_drink')) assert.deepEqual(codes, ['unknown']);
        }
      }
    }
  }
  assert.ok(seen.true > 0 && seen.false > 0 && seen['?'] > 0, JSON.stringify(seen));
});

// ---- 飲み物の見出しの列への対応づけ（CONVB-05）と、時間帯で込みと追加料金が分かれる区分（CONVB-03）----

const rawTable = (thead, rows) => `<div data-label="Table"><table><thead>${thead}</thead>${body(rows)}</table></div>`;
const studentRows = [['月~金', '¥100', '¥150', '¥200'], ['土・日・祝', '¥200', '¥240', '¥320']];
const kindsOf = (...html) => readOne(page(...html), TODAY).tables[0].attrs.map((attr) => attr?.kind ?? null);

test('CONVB-05: 2 行目の先頭から飲み物の見出しを足した表（kan-193 の夜）は見出しを列に掛けない。1 行目の区分の後ろの見出しは 2 行目の列に掛ける（kan-92 の昼）', () => {
  // (a) 「時間帯 | 1ドリンク制」「ドリンクバー付 | 学生 | 会員 | 一般」: 会員・一般をドリンクバー付、学生を 1ドリンク制と逆に読んでいた
  const appended = rawTable('<tr><th rowspan="2">18:00~2:00</th><th colspan="3">1ドリンク制</th></tr><tr><th>ドリンクバー付</th><th>学生</th><th>会員</th><th>一般</th></tr>', studentRows);
  assert.deepEqual(kindsOf(appended), [null, null, null]);
  // (b) 「時間帯 | 学生 | ドリンクバー付」「 | | 会員 | 一般」: ドリンクバー付は会員・一般の上にある（学生に掛けていた）
  const lead = (drink) => rawTable(`<tr><th>9:00~18:00</th><th>学生</th><th colspan="2">${drink}</th></tr><tr><th></th><th></th><th>会員</th><th>一般</th></tr>`, studentRows);
  assert.deepEqual(kindsOf(lead('ドリンクバー付'), night), [null, 'incl', 'incl']);
  assert.deepEqual(kindsOf(lead('1ドリンク制'), night), [null, 'one', 'one']);
  // 実際の読み取り
  const night193 = tableOf(shopOf('kan-193')).plans.filter((plan) => plan.group.startsWith('18:00'));
  assert.ok(night193.length > 0);
  for (const plan of night193) assert.equal(plan.drink_for, undefined, plan.group);
  const day92 = tableOf(shopOf('kan-92')).plans.filter((plan) => plan.band === 0);
  assert.ok(day92.length > 0);
  for (const plan of day92) assert.deepEqual(plan.drink_for, { 会員: 'ドリンクバー付', 一般: 'ドリンクバー付' }, plan.group);
});

test('CONVB-05: 「学生・シニアのお客様は別途ドリンクバー¥N」の表では、学生の列に「ドリンクバー付」の見出しも掛けない', () => {
  const html = table('9:00~18:00', ['ドリンクバー付'], ['学生', '会員', '一般'], studentRows)
    .replace('</table></div>', '</table><p>学生・シニアのお客様は別途ドリンクバー¥560 をご注文いただきます。</p></div>');
  const read = readOne(page(html, night), TODAY).tables[0];
  assert.deepEqual(read.attrs.map((attr) => attr?.kind ?? null), [null, null, null]);
  assert.ok(read.rows.every((row) => row.cells[0] === '?'));
});

test('CONVB-03: ドリンクバーの追加料金が掛かる区分が別の時間帯では「ドリンクバー付」（込み）なら、コースにしない（込みの時間帯に追加料金を足さない）', () => {
  const morning = table('9:00~11:00', ['1ドリンク制 or ドリンクバー + ¥680'], ['学生', '会員', '一般'], [['月~金', '¥100', '¥120', '¥160'], ['土・日・祝', '¥150', '¥180', '¥240']])
    .replace('</table></div>', '</table><p>別途ドリンクバー¥680をご注文いただきます。</p></div>');
  const dayTable = table('11:00~18:00', ['ドリンクバー付', '1ドリンク制 or ドリンクバー + ¥680'], ['学生', '会員', '一般'], [['月~金', '¥150', '¥150', '¥200'], ['土・日・祝', '¥200', '¥240', '¥320']]);
  const nightTable = table('18:00~5:00', ['ドリンクバー付', '1ドリンク制'], ['学生', '会員', '一般'], [['月~金', '¥290', '¥300', '¥400'], ['土・日・祝', '¥390', '¥360', '¥480']]);
  const { row } = convertShop('kan-x', { chain: 'カラオケ館', key: 'k', reads: both(page(morning, dayTable, nightTable)), page: PAGE }, { today: TODAY });
  assert.equal(row.status, 'priced');
  assert.equal(row.fees, undefined);
  assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), []);
  // 学生がドリンクバー付（込み）の昼に、追加料金の付くコースの金額を出さない
  const dayPlans = tableOf(row).plans.filter((plan) => plan.band === 1);
  assert.ok(dayPlans.every((plan) => plan.course === undefined), JSON.stringify(dayPlans.map((plan) => plan.course)));
  // 会員・一般だけに追加料金が掛かる店（kan-71）は今までどおりコース
  assert.deepEqual(shopOf('kan-71').fees[0].when.customers, ['会員', '一般']);
});

// ---- 2026-12 集中開発: 2 回とも読めているのに形が読めなかった表（tests/fixtures/v3/kan/forms_20261130.json は source/ocr.json から写した実際の読み取り）----

const forms = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'kan', 'forms_20261130.json'), 'utf8'));
const formRead = (id) => readShop(forms[id].reads, { today: readDateOf(forms[id], { today: TODAY }) });
const formRow = (id) => convertShop(id, forms[id], { today: TODAY }).row;
const cellsOf = (read, at) => read.tables[at].rows.map((one) => one.cells);
const namesOf = (read, at) => read.tables[at].columns.map((one) => one.name);

test('形の追加: 金額の行の片側にだけ余分な空のセルがある読み（前: kan-212・kan-210、後ろ: kan-206、2 回繰り返す読みの後ろ: kan-207）', () => {
  const k212 = formRead('kan-212');
  assert.equal(k212.reason, undefined);
  assert.deepEqual(cellsOf(k212, 0), [[150, 270, 360], [200, 330, 440]]);
  assert.deepEqual(cellsOf(k212, 1), [[300, 330, 440], [380, 400, 533]]);
  assert.deepEqual(cellsOf(formRead('kan-206'), 1), [[300, 330, 440], [350, 400, 533]]);
  assert.deepEqual(cellsOf(formRead('kan-207'), 1), [[240, 280, 373], [300, 330, 440]]);
  // 両側が空なら、どちらへずれたか決められないので読まない
  const both2 = rawTable('<tr><th>11:00~18:00</th><th colspan="3">ドリンクバー付</th></tr><tr><th></th><th>学生</th><th>会員</th><th>一般</th></tr>',
    [['月~金', '', '¥100', '¥150', '¥200', ''], ['土・日・祝', '', '¥200', '¥240', '¥320', '']]);
  assert.equal(readOne(page(both2, night), TODAY).reason, 'price-count');
});

test('形の追加: 「学生|会員|学生|会員」の見出しで金額が 3 つだけの行（kan-143）と、会員・シニアの列（kan-210）。一般は会員の 4/3 倍で確かめる', () => {
  const k143 = formRead('kan-143');
  assert.equal(k143.reason, undefined);
  assert.deepEqual(namesOf(k143, 1), ['学生', '会員', '一般']);
  assert.deepEqual(cellsOf(k143, 1), [[286, 286, 381], [341, 341, 454]]);
  const k210 = formRead('kan-210');
  assert.equal(k210.reason, undefined);
  assert.deepEqual(namesOf(k210, 1), ['学生', '会員・シニア', '一般']);
  assert.deepEqual(cellsOf(k210, 1), [[330, 250, 333], [380, 330, 440]]);
  // 3 つ目が会員の 4/3 倍でなければ読まない
  const bad = rawTable('<tr><th rowspan="2">18:00~2:00</th><th colspan="2">ドリンクバー付</th><th colspan="2">1ドリンク制</th></tr><tr><th>学生</th><th>会員</th><th>学生</th><th>会員</th></tr>',
    [['月~木', '¥286', '¥286', '¥350'], ['金・土・日<br>祝・祝前日', '¥341', '¥341', '¥454']]);
  assert.equal(readOne(page(day, bad), TODAY).reason, 'ratio');
});

test('形の追加: 曜日の欄に 1 つ目の金額が付いた読み（kan-146 の「月~木¥200」）は、曜日と金額に分ける', () => {
  const read = formRead('kan-146');
  assert.equal(read.reason, undefined);
  assert.deepEqual(read.tables[1].rows.map((one) => one.label), ['月~木', '金・土・日祝・祝前日']);
  assert.deepEqual(cellsOf(read, 1), [[200, 300, 400], [270, 330, 440]]);
});

test('形の追加: 時間帯だけの 1 行目と飲み物の見出しだけの 2 行目（kan-88）、見出しの下の時間帯だけの行（kan-53）', () => {
  const k88 = formRead('kan-88');
  assert.equal(k88.reason, undefined);
  assert.deepEqual(cellsOf(k88, 1), [[220, 293], [330, 440]]);
  const k53 = formRead('kan-53');
  assert.equal(k53.reason, undefined);
  assert.deepEqual([k53.tables[0].start, k53.tables[0].end], ['11:00', '19:00']);
  // 学生の列は「別途ソフトドリンク飲み放題」の注文が要るので "?"
  assert.deepEqual(cellsOf(k53, 0), [['?', 120, 160], ['?', 220, 293]]);
  assert.deepEqual(cellsOf(k53, 1), [[360, 550, 733], [450, 660, 880]]);
});

test('形の追加: 飲み物の条件だけの知らない見出し（曜日の括弧・アルコールの飲み放題）は読むが、その表の飲み物は列に掛けない。人数割引の見出しは読まない', () => {
  const k160 = formRead('kan-160');
  assert.equal(k160.reason, undefined);
  assert.deepEqual(namesOf(k160, 1), ['学生・シニア', '会員', '一般']);
  assert.deepEqual(cellsOf(k160, 1), [[245, 280, 373], [300, 330, 440]]);
  assert.deepEqual(k160.tables[1].attrs, [null, null, null]);
  const k195 = formRead('kan-195');
  assert.equal(k195.reason, undefined);
  assert.deepEqual(cellsOf(k195, 1), [[300, 290, 386], [350, 340, 453]]);
  assert.ok(k195.tables.every((one) => one.attrs.every((attr) => attr === null)));
  const row = formRow('kan-195');
  assert.equal(row.status, 'priced');
  assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), []);
  for (const plan of tableOf(row).plans) assert.equal(plan.drink, 'ドリンク条件は公式の表で確認', plan.group);
  // 「3名様で25円引…」の見出し（kan-222）は金額に掛かる条件なので、店ごと読まない
  assert.equal(formRow('kan-222').status, 'unknown');
  const discount = table('11:00~18:00', ['ドリンクバー付', '3名様で25円引'], ['学生', '会員', '一般'], studentRows);
  assert.equal(readOne(page(discount, night), TODAY).reason, 'unknown-head');
  const timed = table('11:00~18:00', ['1ドリンク制(120分)'], ['会員', '一般'], [['月~金', '¥150', '¥200'], ['土・日・祝', '¥240', '¥320']]);
  assert.equal(readOne(page(timed, night), TODAY).reason, 'unknown-head');
});

test('形の追加: 区分の行の下に 1 つのセルで入った飲み物の見出し（kan-28）は、どの列か分からないので列に掛けない', () => {
  const read = formRead('kan-28');
  assert.equal(read.reason, undefined);
  assert.deepEqual(cellsOf(read, 1), [[220, 240, 320], [350, 300, 400]]);
  assert.deepEqual(read.tables[1].attrs, [null, null, null]);
  assert.equal(formRow('kan-28').status, 'priced');
});

test('形の追加: 「11:00~18:00土・日・祝(9:00~18:00)」は土日祝が広いだけなので読む（kan-141）。帯より狭い曜日のある帯は読まない（kan-98・kan-208 の型）', () => {
  const read = formRead('kan-141');
  assert.equal(read.reason, undefined);
  assert.deepEqual([read.tables[0].start, read.tables[0].end], ['11:00', '18:00']);
  assert.deepEqual(cellsOf(read, 0), [[230, 150, 200], [280, 210, 280]]);
  assert.equal(formRow('kan-98').status, 'unknown');
  const narrow = table('11:00~18:00土・日・祝(12:00~18:00)', ['1ドリンク制'], ['会員', '一般'], [['月~金', '¥150', '¥200'], ['土・日・祝', '¥240', '¥320']]);
  assert.equal(readOne(page(narrow, night), TODAY).reason, 'band-note');
});

test('形の追加: 1 行目「時間帯 | ドリンクバー付 | 会員 | 一般」、2 行目にドリンクバー付の下の「学生」だけの朝の表（kan-66）', () => {
  const read = formRead('kan-66');
  assert.equal(read.reason, undefined);
  assert.deepEqual(namesOf(read, 0), ['学生', '会員', '一般']);
  assert.deepEqual(cellsOf(read, 0), [[150, 120, 160], [230, 270, 360]]);
  assert.deepEqual(read.tables[0].required, { who: 'mg', amount: 660 });
  assert.deepEqual(read.tables[0].attrs.map((attr) => attr?.kind ?? null), ['incl', 'req', 'req']);
  assert.deepEqual(cellsOf(read, 1), [[150, 120, 160], [230, 270, 360]]);
  assert.deepEqual(cellsOf(read, 2), [[295, 330, 440], [440, 440, 586]]);
  const row = formRow('kan-66');
  assert.equal(row.status, 'priced');
  assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), []);
  assert.deepEqual(row.fees.find((fee) => fee.code === 'course').amount, 660);
  // 会員・一般の「別途ドリンクバー」の文を 2 回とも落とした読みなら、会員・一般の列に飲み物の条件が無いので、その時間帯は金額を出さない
  const dropped = forms['kan-66'].reads.map((html) => html.replace(/<p>会員・一般のお客様は別途ドリンクバー[\s\S]*?<\/p>/, ''));
  assert.notEqual(dropped[0], forms['kan-66'].reads[0]);
  const blank = readShop(dropped, { today: TODAY });
  assert.equal(blank.reason, undefined);
  assert.equal(blank.tables[0].blank, true);
  assert.deepEqual(cellsOf(blank, 1), [[150, 120, 160], [230, 270, 360]]);
});

test('形の追加: 1 つのセルに入った「ドリンクバー付学生」「1ドリンク制会員」を見出しと区分に分ける（kan-74）', () => {
  const read = formRead('kan-74');
  assert.equal(read.reason, undefined);
  assert.deepEqual(namesOf(read, 1), ['学生', '会員', '一般']);
  assert.deepEqual(cellsOf(read, 1), [[190, 190, 253], [240, 320, 426]]);
  assert.deepEqual(cellsOf(read, 2), [[290, 420, 560], [440, 540, 720]]);
  assert.deepEqual(read.tables[2].attrs.map((attr) => attr?.kind ?? null), ['incl', 'one', 'one']);
});

test('形の追加: ダーツのフリータイムの注記（kan-204）は 30 分料金に掛からない。学生が 3 時間パックと同料金の日のある店（kan-183）は学生の列を "?"', () => {
  assert.equal(formRow('kan-204').status, 'priced');
  const k183 = formRead('kan-183');
  assert.equal(k183.reason, undefined);
  assert.deepEqual(cellsOf(k183, 0), [['?', 220, 293], ['?', 280, 373]]);
  assert.deepEqual(cellsOf(k183, 1), [['?', 250, 333], ['?', 330, 440]]);
  const row = formRow('kan-183');
  assert.equal(row.status, 'priced');
  assert.ok(row.notes.some((text) => /3 時間パック/.test(text)), JSON.stringify(row.notes));
});

test('形の追加をしても読まない店: 値の違う重複の表（kan-81）、片方の読みが「別途ドリンクバー」の文を落とした店（kan-86）、区分の名前が無い列（kan-144）', () => {
  for (const id of ['kan-81', 'kan-86', 'kan-144']) assert.equal(formRow(id).status, 'unknown', id);
});

test('形の追加: 写した全店で、出力は検査に通り、変換した日が進んでも本体が変わらない', () => {
  for (const id of Object.keys(forms)) {
    const row = formRow(id);
    if (row.status === 'priced') assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), [], id);
  }
  const text = (today) => JSON.stringify(convertKan({ shops: forms }, { today }).rows);
  assert.equal(text('2026-12-02'), text('2027-03-01'));
});

// ---- 特別期間の言い方（2026-12-02 の 195 店の 2 回の読みには、期間の言葉・日付の文が 1 つも無かった）----

test('特別期間: 期間の言葉・日付の文も、言葉の一覧に無い言い方（大晦日・夏休み・連休・繁忙期・「12.31」）も、店ごと金額を出さない。表の中の期間も読まない', () => {
  const reasonOf = (...parts) => readShop(both(page(...parts)), { today: TODAY }).reason;
  assert.equal(reasonOf(day, night), undefined);
  for (const text of ['★12/28~1/4は年末年始料金となります。', '★年末年始は特別料金となります。', '★正月三が日は特別料金です。', '★１２/３１~１/３は料金が異なります。',
    '★GW期間中は土日祝料金となります。', '★お盆期間は休日料金です。', '★クリスマスイブは特別営業となります。', '★12月下旬より料金を改定いたします。',
    '★年末年始はお1人様+¥100', '★12/24・12/25は金曜料金', '★2027年1月1日~1月3日は土日祝料金']) {
    assert.equal(reasonOf(day, night, note(text)), 'period', text);
  }
  // 期間の言葉の一覧（ocr.js の PERIOD_WORD）に無い言い方は、知らない文として店ごと読まない
  for (const text of ['★大晦日・元旦は料金が異なります。', '★12.31~1.3は料金が異なります。', '★夏休み期間は学生料金の設定はございません。',
    '★祝前日・連休中は金曜料金となります。', '★大晦日はお1人様料金+¥110となります。', '★繁忙期は料金が変わります。']) {
    assert.equal(reasonOf(day, night, note(text)), 'unknown-note', text);
  }
  assert.equal(reasonOf('<div data-label="Section-Header"><h2>年末年始料金(12/28~1/4)</h2></div>', day, night), 'period');
  const late = (range, drinks, customers, extra = []) => table(range, drinks, customers, [['月~木', '¥300', '¥400'], ['金・土・日<br>祝・祝前日', '¥360', '¥480'], ...extra]);
  assert.equal(reasonOf(day, table('12/28~1/4', ['1ドリンク制'], ['会員', '一般'], [['全日', '¥300', '¥400']])), 'no-range');
  assert.equal(reasonOf(day, late('18:00~5:00', ['1ドリンク制'], ['会員', '一般'], [['年末年始', '¥400', '¥540']])), 'day-label');
  assert.equal(reasonOf(day, late('18:00~5:00', ['1ドリンク制'], ['会員', '一般'], [['12/31', '¥400', '¥540']])), 'day-label');
  assert.equal(reasonOf(day, late('18:00~5:00', ['年末年始 1ドリンク制'], ['会員', '一般'])), 'unknown-head');
  assert.equal(reasonOf(day, late('18:00~5:00', ['1ドリンク制'], ['年末年始会員', '一般'])), 'customer-head');
});

// ---- 30 分料金のタブの告知の画像（2026-12-20。ocr/plan.py はタブが見せている画像を読む）----

const NOTICE_TEXT = '2026年11月27日～2027年1月11日までの料金につきましては、店舗に直接お問い合わせください。';
const noticeRead = (text = NOTICE_TEXT) => `<div data-bbox="40 120 960 380" data-label="Text"><p>${text}</p></div>`;
const atDay = (date) => Date.UTC(...date.split('-').map((part, at) => Number(part) - (at === 1 ? 1 : 0)), 3) / 1000;  // その日の 12:00（日本時間）
const tabShop = (reads, { image = 1, date = '2026-12-22', tabs = [image, 4, 8] } = {}) => ({
  chain: 'カラオケ館', url: `https://karaokekan.net/shop2price/image/66/${image}`, key: 'c'.repeat(64), latest_key: 'c'.repeat(64),
  verified_at: atDay(date), checked_at: atDay('2026-11-01'), reads, page: { checked_at: atDay(date), tabs },
});
const convertAt = (shop, date, today = date) => convertShopAt('kan-66', shop, { now: atDay(today) + 3600, today });

test('告知の画像: 2 回の読み取りがどちらも決まった 1 つの文だけで、期間が同じときだけ告知と読む', () => {
  const period = { from: '2026-11-27', to: '2027-01-11' };
  assert.deepEqual(readNotice(both(noticeRead()), '2026-12-22'), period);
  // 改行・タグ・全角と半角・波ダッシュの違い、曜日の括弧、年の無い日付（読んだ日に近い年）
  for (const text of ['2026年11月27日〜2027年1月11日までの料金につきましては、<br>店舗に直接お問い合わせください。',
    '２０２６年１１月２７日（金）～２０２７年１月１１日（月）までの料金につきましては、店舗に直接お問い合わせください',
    '11月27日~1月11日までの料金につきましては店舗に直接お問合わせ下さい。', '2026/11/27~2027/1/11までの料金につきましては、店舗に直接お問い合わせください。']) {
    assert.deepEqual(readNotice(both(noticeRead(text)), '2026-12-22'), period, text);
  }
  // ほかの文が 1 文字でもある・表がある・片方だけ告知・1 回しか読んでいない・日付が無い・ありえない日付・長すぎる期間は告知と読まない
  for (const reads of [both(noticeRead(`${NOTICE_TEXT}年末年始は特別料金です。`)), both(noticeRead(`お知らせ${NOTICE_TEXT}`)),
    both(`${noticeRead()}${table('11:00~18:00', [''], ['会員', '一般'], [['全日', '¥150', '¥200']])}`), [noticeRead(), noticeRead('お知らせ')],
    [noticeRead()], both(noticeRead('までの料金につきましては、店舗に直接お問い合わせください。')),
    both(noticeRead('2026年11月31日～2027年1月11日までの料金につきましては、店舗に直接お問い合わせください。')),
    both(noticeRead('2026年11月27日～2028年1月11日までの料金につきましては、店舗に直接お問い合わせください。')), null, [1, 2]]) {
    assert.equal(readNotice(reads, '2026-12-22'), null, JSON.stringify(reads));
  }
  assert.deepEqual(readNotice([noticeRead(), noticeRead(NOTICE_TEXT.replace('11日', '12日'))], '2026-12-22'), { reason: 'notice-differ' });
  // 終わりの年だけが書いてあれば、始めの年は終わりの年か、月日が終わりより後なら前の年（読んだ日に近い年を選ばない）
  const endYear = (text, date) => readNotice(both(noticeRead(`${text}までの料金につきましては、店舗に直接お問い合わせください。`)), date);
  assert.deepEqual(endYear('12月27日〜2027年1月11日', '2026-12-20'), { from: '2026-12-27', to: '2027-01-11' });
  assert.deepEqual(endYear('11月27日〜2027年1月11日', '2026-12-20'), { from: '2026-11-27', to: '2027-01-11' });
  assert.deepEqual(endYear('1月2日〜2027年1月11日', '2026-12-20'), { from: '2027-01-02', to: '2027-01-11' });
  assert.deepEqual(endYear('12月27日〜2027年1月11日', '2027-06-01'), { from: '2026-12-27', to: '2027-01-11' });
});

test('告知の画像: OCR が書き出すマスコットの絵は、許す形（最初か最後の Image の区画・img だけ・mascot の説明）のときだけ外して照合する（2026-12-20 の最初の実行の形）', () => {
  const period = { from: '2026-11-27', to: '2027-01-11' };
  const head = '<div data-bbox="35 135 968 293" data-label="Section-Header"><h1>2026年11月27日～2027年1月11日</h1></div>\n';
  const body = '<div data-bbox="90 338 907 603" data-label="Text"><p>までの料金につきましては、<br>店舗に直接お問い合わせください。</p></div>\n';
  const image = (alt, img = `<img alt="${alt}" />`) => `<div data-bbox="276 648 647 946" data-label="Image">${img}</div>`;
  const real = (alt) => head + body + image(alt);  // 12-20 の実データの形: 見出しに期間、本文に残りの文、最後に絵
  const mascot = 'Three mascot characters standing side-by-side: a white rabbit-like character with pink and blue bows on its ears, a blue bear-like character with closed eyes, and a small pink character with a red cape.';
  const other = 'Three mascot characters standing side-by-side: a white rabbit-like character with pink and blue bows, a blue bear-like character, and a small pink character with a cape.';
  assert.deepEqual(readNotice([real(mascot), real(other)], '2026-12-22'), period);  // 説明は 2 回で言い回しが違ってよい
  assert.deepEqual(readNotice(both(image(mascot) + '\n' + head + body), '2026-12-22'), period);  // 最初の区画
  assert.deepEqual(readNotice(both(image(mascot) + head + body + image(other) + image('A small pink mascot')), '2026-12-22'), period);  // いくつ続いても
  assert.deepEqual(readNotice(both(head + body + image('', `<IMG ALT="Mascot." title="A blue bear"></img>`)), '2026-12-22'), period);
  // 説明: mascot の語が無い・許可リストに無い語（料金・表・文字・掲示・値引き・数・時間など）・数字・記号・実体参照があれば外さない
  for (const alt of ['', 'Image', 'picture', '.', 'Three characters', 'Rabbit and bear',
    'Mascot with a price table', 'Mascot holding a sign', 'Mascot with text', 'Mascot and a menu', '3 mascots', 'Mascot ¥150', 'Mascot ￥150', 'Mascot &euro;',
    'マスコットと料金表', 'mascot 会員価格', 'mascot 看板を持つウサギ', 'mascot メニュー', 'Mascot with lettering', 'Mascot next to signage', 'Mascot holding a chalkboard',
    'Mascot with a pricelist', 'Priced mascot items', 'Numbered mascots', 'A labeled mascot diagram', 'Mascot JPY', 'Mascot with Japanese characters', 'Mascot with kanji',
    'Mascot on a billboard', 'Mascot holding a placard', 'Mascot poster', 'Mascot banner with a schedule', 'Mascot timetable', 'Mascot, late night hours', 'Mascot for members',
    'Mascot discount coupon', 'Mascot reading a book', 'Mascot says hi', 'Stylized title graphic with mascot', 'Three mascot characters standing in a row',
    'Mascot holding a card showing five hundred', 'mascot holding two thousand', 'Mascot with half off', 'Mascot with Christmas sale', 'Mascot holding a ticket',
    'Mascot with a speech bubble', 'mascot in front of a display', 'mascot with dates', 'mascot pointing to a QR code', 'mascot with Ⅲ', 'A pirate mascot with a sword', 'Mascot & bear']) {
    assert.equal(readNotice(both(real(alt)), '2026-12-22'), null, alt);
  }
  // 形: img 以外の属性がある・区画の中に img 以外がある・Image でない区画・区画の外の img・文の途中・引用符が違う・表がある（中身が絵だけでも空でも）は外さない
  for (const html of [head + body + image('', `<img src="x.png" alt="${mascot}" />`), head + body + image('', `<img data-description="price table" alt="mascot" />`),
    head + body + image('', `<img alt="mascot" /><img alt="mascot" />`), head + body + image('', `<p>年末年始</p><img alt="mascot" />`),
    head + body + `<div data-bbox="1 2 3 4" data-label="Text"><img alt="mascot" /></div>`, head + body + `<div data-bbox="1 2 3 4" data-label="Table"><img alt="mascot" /></div>`,
    head + body + `<img alt="mascot" />`, `${head}<div data-bbox="90 338 907 603" data-label="Text"><p>までの<img alt="mascot">料金につきましては、店舗に直接お問い合わせください。</p></div>`,
    head + image(mascot) + body, head + body + image('', `<img alt='mascot' />`), head + body + image('', `<img alt = "mascot" />`),
    head + body + image(mascot) + '<table><tr><th><img alt="mascot"></th></tr></table>', `${noticeRead()}<table></table>`,
    `${noticeRead()}<div aria-label="mascot"></div>`, `${noticeRead()}<figure title="mascot"></figure>`,
    `<div data-bbox="1 2 3 4" data-label="Text"><p>${NOTICE_TEXT}</p>${image(mascot)}`, `${image(mascot)}<p>${NOTICE_TEXT}</p></div>`]) {  // 閉じていない区画の中
    assert.equal(readNotice(both(html), '2026-12-22'), null, html);
  }
  // 絵を外しても、ほかの文が 1 文字でもあれば告知と読まない
  assert.equal(readNotice(both(`${real(mascot)}<p>年末年始</p>`), '2026-12-22'), null);
  // 変換の行も告知になる（期間の中なら contact_only）。読めない別の画像の detail には外した絵が混ざらない
  const inside = convertAt(tabShop([real(mascot), real(other)]), '2026-12-22');
  assert.deepEqual([inside.row.reason, inside.reason], ['contact_only', 'notice']);
  const wrong = convertAt(tabShop(both(real(mascot).replace('2027年1月11日', '2026年10月11日'))), '2026-12-22');
  assert.equal(wrong.reason, 'tab-unread');
  assert.ok(!wrong.row.detail.includes('〔画像'), wrong.row.detail);
});

test('告知の画像: 期間の中は contact_only（公式に数字なし）、前は period_no_table、終わった後は notice_unclear。基準は画像を確かめた日', () => {
  const shop = (date) => tabShop(both(noticeRead()), { date });
  const inside = convertAt(shop('2026-12-22'), '2026-12-22');
  assert.equal(inside.reason, 'notice');
  assert.deepEqual(inside.row, { id: 'kan-66', status: 'unknown', reason: 'contact_only',
    detail: '公式の店ページの 30 分料金のタブ（画像 番号 1）の告知: 2026-11-27〜2027-01-11 の料金は店舗に直接お問い合わせ（2 回の読み取りが一致。確かめた日 2026-12-22）' });
  assert.deepEqual(validateRow(inside.row, { name: 'kan', idType: 'str' }), []);
  // 期間の中なら、変換する日が進んでも確かめた日で決まる（14 日まで）
  assert.deepEqual(convertAt(shop('2026-12-22'), '2026-12-22', '2027-01-02').row, inside.row);
  // 変換する日が期間の後（終わりの翌日より後）なら、確かめた日が期間の中でも終わった告知
  const after = convertAt(shop('2027-01-10'), '2027-01-10', '2027-01-13');
  assert.deepEqual([after.row.reason, after.reason], ['notice_unclear', 'notice-ended']);
  assert.equal(convertAt(shop('2027-01-10'), '2027-01-10', '2027-01-12').row.reason, 'contact_only');
  // 期間の後かを決めるのは変換する時刻 now の日で、today（読んだ日の代わり）ではない
  assert.equal(convertShopAt('kan-66', shop('2026-12-22'), { now: atDay('2026-12-22') + 3600, today: '2027-03-01' }).row.reason, 'contact_only');
  // 画像を確かめてから 14 日を過ぎた告知は、今も告知か分からない（ページは新しくても）
  const staleShop = (pageDate) => ({ ...shop('2026-12-01'), page: { checked_at: atDay(pageDate), tabs: [1, 4, 8] } });
  assert.equal(convertAt(staleShop('2026-12-14'), '2026-12-01', '2026-12-14').row.reason, 'contact_only');
  const stale = convertAt(staleShop('2026-12-20'), '2026-12-01', '2026-12-20');
  assert.deepEqual([stale.row.reason, stale.reason], ['notice_unclear', 'notice-stale']);
  assert.match(stale.row.detail, /確かめてから 14 日を過ぎています（確かめた日 2026-12-01）/);
  // 終わりの日と、その翌日（夜の帯は翌朝まで）は期間の中
  assert.equal(convertAt(shop('2027-01-11'), '2027-01-11').row.reason, 'contact_only');
  assert.equal(convertAt(shop('2027-01-12'), '2027-01-12').row.reason, 'contact_only');
  const ended = convertAt(shop('2027-01-13'), '2027-01-13');
  assert.deepEqual([ended.row.reason, ended.reason], ['notice_unclear', 'notice-ended']);
  assert.match(ended.row.detail, /期間（2026-11-27〜2027-01-11）の終わった告知/);
  const before = convertAt(shop('2026-11-26'), '2026-11-26');
  assert.deepEqual([before.row.reason, before.reason], ['period_no_table', 'notice-before']);
  assert.match(before.row.detail, /期間の前/);
  assert.equal(convertAt(shop('2026-11-27'), '2026-11-27').row.reason, 'contact_only');
  // 年の無い告知も、確かめた日に近い年で読む
  const yearless = tabShop(both(noticeRead('11月27日～1月11日までの料金につきましては、店舗に直接お問い合わせください。')), { date: '2026-12-22' });
  assert.match(convertAt(yearless, '2026-12-22').row.detail, /2026-11-27〜2027-01-11/);
  for (const result of [ended, before]) assert.deepEqual(validateRow(result.row, { name: 'kan', idType: 'str' }), []);
});

test('告知の画像: 期間が違う・表も告知の文も無い別の画像は notice_unclear。番号 0 の画像と、画像・ページの確かめの条件は今までどおり', () => {
  const differ = convertAt(tabShop([noticeRead(), noticeRead(NOTICE_TEXT.replace('11日', '12日'))]), '2026-12-22');
  assert.deepEqual([differ.row.reason, differ.reason], ['notice_unclear', 'notice-differ']);
  const other = convertAt(tabShop(both(noticeRead('年末年始の営業時間のお知らせ'))), '2026-12-22');
  assert.deepEqual([other.row.reason, other.reason], ['notice_unclear', 'tab-unread']);
  assert.match(other.row.detail, /料金表とも決まった告知の文とも読めません: 年末年始の営業時間のお知らせ/);
  // 1 回しか読めていない画像は、告知の文でも今までの理由のまま（1 回の読みは使わない）
  const single = convertAt(tabShop([noticeRead()]), '2026-12-22');
  assert.deepEqual([single.row.reason, single.reason], ['unreadable', 'single-read']);
  // 番号 0 の画像（今までの料金表の画像）で表が無ければ、今までの理由のまま（unreadable）
  const zero = convertAt(tabShop(both(noticeRead('年末年始の営業時間のお知らせ')), { image: 0 }), '2026-12-22');
  assert.deepEqual([zero.row.reason, zero.reason], ['unreadable', 'not-30min']);
  // 番号 0 の画像でも、決まった告知の文なら告知
  assert.equal(convertAt(tabShop(both(noticeRead()), { image: 0 }), '2026-12-22').row.reason, 'contact_only');
  // 表のある読み取りが 2 回で違う別の画像は、今までの理由のまま
  const tables = [page(day, night), page(day.replace('¥150', '¥160'), night)];
  assert.equal(convertAt(tabShop(tables), '2026-12-22').row.reason, 'unreadable');
  // 画像が替わって読めていない・タブが別の画像・ページが古い店は、告知でも今までどおり（告知の読みより先）
  assert.equal(convertAt({ ...tabShop(both(noticeRead())), latest_key: 'd'.repeat(64) }, '2026-12-22').row.detail, 'image-changed');
  assert.equal(convertAt(tabShop(both(noticeRead()), { tabs: [2, 5, 8] }), '2026-12-22').reason, 'page-image');
  assert.equal(convertAt(tabShop(both(noticeRead())), '2026-12-22', '2027-01-22').reason, 'page-stale');
  // 記録の url が別の店の画像なら、告知でも配る条件を満たさない
  const foreign = { ...tabShop(both(noticeRead())), url: 'https://karaokekan.net/shop2price/image/67/1' };
  assert.equal(convertAt(foreign, '2026-12-22').reason, 'page-image');
});

test('タブが番号 0 でない料金表の画像は、検証に通っても金額にしない（期間用の表のことがある）。番号 0 の料金表だけ配る', () => {
  const reads = fixtures['kan-1'].reads;
  const zero = convertAt(tabShop(reads, { image: 0 }), '2026-12-22');
  assert.equal(zero.row.status, 'priced');
  const two = convertAt(tabShop(reads, { image: 2, tabs: [2, 5, 8] }), '2026-12-22');
  assert.deepEqual([two.row.status, two.row.reason, two.reason], ['unknown', 'notice_unclear', 'tab-table']);
  assert.match(two.row.detail, /番号 2）は料金表ですが/);
  assert.deepEqual(validateRow(two.row, { name: 'kan', idType: 'str' }), []);
  // 期間の文が終わった表（期間の後も期間用の画像を見せ続ける形）も配らない
  const withPeriod = reads.map((html) => `${html}<p>★2026年4月29日~5月6日はゴールデンウィーク特別料金</p>`);
  assert.equal(convertAt(tabShop(withPeriod, { image: 1 }), '2026-12-22').row.status, 'unknown');
  // v2 も番号 0 でない画像は配らない
  const v2 = convertKanShop(tabShop(reads, { image: 1 }), { today: '2026-12-22', now: atDay('2026-12-22') + 3600 });
  assert.equal(v2.reason, 'tab-image');
  // 館の全店でも、理由の数え方が分かれる
  const result = convertKanAt({ shops: { 'kan-66': tabShop(both(noticeRead())), 'kan-67': { ...tabShop(both(noticeRead('お知らせ'))), url: 'https://karaokekan.net/shop2price/image/67/1' },
    'kan-68': { ...tabShop(reads, { image: 1 }), url: 'https://karaokekan.net/shop2price/image/68/1' } } },
    { now: atDay('2026-12-22') + 3600, today: '2026-12-22' });
  assert.deepEqual(result.reasons, { notice: 1, 'tab-unread': 1, 'tab-table': 1 });
  assert.deepEqual(result.rows.map((row) => row.reason), ['contact_only', 'notice_unclear', 'notice_unclear']);
});
