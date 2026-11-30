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
import { convertKanShop } from '../scripts/web/ocr.js';
import { checkLines, readLines, validateRow, writeLines } from '../scripts/v3/lib.mjs';
import { buildRow, convertKan, convertShop, kanLastSeen, readDateOf, readOne, readShop } from '../scripts/v3/kan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TODAY = '2026-11-30';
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
  const shops = {};
  for (const [id, shop] of Object.entries(source.shops)) {
    if (shop.chain !== 'カラオケ館') continue;
    const converted = convertKanShop(shop, { today: TODAY, now: source.updated_at });
    if (converted.reason || implausiblePrice(converted)) continue;
    shops[id] = { checked_at: shop.checked_at };
    for (const field of fields) if (!isEmpty(converted[field])) shops[id][field] = converted[field];
  }
  const made = Buffer.from(JSON.stringify({ updated_at: source.updated_at, shops }), 'utf8');
  assert.ok(made.equals(readFileSync(BUILD)), 'v2 の出力が build/kan.json と違います');
});

// ---- 実データ ----

test('実データ: v2 が配る店はすべて v3 でも配り、金額が同じ。出力は検査に通る', { skip: !haveReal }, () => {
  const source = JSON.parse(readFileSync(SOURCE, 'utf8'));
  const { rows, lastSeen } = convertKan(source, { today: TODAY });
  const byId = new Map(rows.map((row) => [row.id, row]));
  let cells = 0;
  let v2 = 0;
  let kanShops = 0;
  for (const [id, shop] of Object.entries(source.shops)) {
    if (shop.chain !== 'カラオケ館') continue;
    kanShops += 1;
    assert.equal(typeof lastSeen[id], 'number');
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
  assert.ok(v2 > 0 && v2 * 2 >= kanShops, `v2 が配る店 ${v2} が館の店 ${kanShops} の半分未満`);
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
  assert.equal(convertShop('kan-x', { chain: 'カラオケ館', key: 'k', reads: both(tooLow) }, { today: TODAY }).row.reason, 'implausible');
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
  const source = { shops: { 'kan-9': { chain: 'カラオケ館', key: 'k', reads: [page(day), page(day.replace('18:00', '17:00'))] } } };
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
  const { row } = convertShop('kan-x', { chain: 'カラオケ館', key: 'k', reads: both(page(morning, dayTable, nightTable)) }, { today: TODAY });
  assert.equal(row.status, 'priced');
  assert.equal(row.fees, undefined);
  assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), []);
  // 学生がドリンクバー付（込み）の昼に、追加料金の付くコースの金額を出さない
  const dayPlans = tableOf(row).plans.filter((plan) => plan.band === 1);
  assert.ok(dayPlans.every((plan) => plan.course === undefined), JSON.stringify(dayPlans.map((plan) => plan.course)));
  // 会員・一般だけに追加料金が掛かる店（kan-71）は今までどおりコース
  assert.deepEqual(shopOf('kan-71').fees[0].when.customers, ['会員', '一般']);
});
