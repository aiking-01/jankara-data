// scripts/v3/cotedazur/hours.mjs の試験（開店・閉店の時刻が公式から言えない時間に、確定の金額を出さない）。通信しない。
// 実行: node --test tests/v3_cotedazur_oh.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { addDays, clockToMinutes, validateRow } from '../scripts/v3/lib.mjs';
import { convertCotedazur, convertShop } from '../scripts/v3/cotedazur.mjs';
import { closingOf, guardHours, guardTable, hourEvidence } from '../scripts/v3/cotedazur/hours.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REAL = () => JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'cotedazur', 'hours_items_20261224.json'), 'utf8')).shops;
const WHOLE = () => JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'cotedazur', 'hours_shops_20261224.json'), 'utf8')).shops;
const SOURCE = join(ROOT, 'source', 'cotedazur_prices.json'); // 公開の関門は実データの無い写しで流すので、無ければ飛ばす
const TODAY = '2026-12-24';

const rowOf = (id, shop) => {
  const { rows } = convertCotedazur({ shops: { [id]: shop } }, { today: TODAY });
  assert.equal(rows[0].status, 'priced', JSON.stringify(rows[0]).slice(0, 300));
  assert.deepEqual(validateRow(rows[0], { name: 'cotedazur', idType: 'str' }), []);
  return rows[0];
};
const edge = (value) => (value === 'OPEN' ? 300 : value === 'CLOSE' ? 1740 : clockToMinutes(value)); // 計算と同じ仮の置き方
const minutes = (clock) => { const [h, m] = clock.split(':').map(Number); return h * 60 + m; };

const lastEntry = (value) => (value === undefined || value === '?' ? Infinity : clockToMinutes(Array.isArray(value) ? value[0].at : value));

// 営業日 date の時計 clock（24:00 以降は翌日）に入れるプラン。[{plan, window}]。part は regular・solo。表が決まらなければ '?'
function plansAt(row, date, clock, part = 'regular') {
  const { base, periods } = row.schedule[part];
  const period = periods.find((p) => (p.from === null || p.from <= date) && (p.to === null || date <= p.to));
  const ref = period ? period.table : base;
  if (ref === '?') return '?';
  const x = minutes(clock);
  return [].concat(ref).flatMap((n) => row.tables[n].plans.map((plan) => ({
    plan, window: plan.kind === 'unit' ? row.tables[n].bands[plan.band] : plan.window,
  })).filter(({ plan, window }) => !plan.conditions && x >= edge(window.from) && x < edge(window.to) && x <= lastEntry(plan.last_entry)));
}
// 同じく、会員の金額。[[名前, 金額], …]
function at(row, date, clock, part = 'regular') {
  const found = plansAt(row, date, clock, part);
  return found === '?' ? '?' : found.map(({ plan }) => [plan.name, plan.rows[0].prices[1]]);
}
// 計算（web/engine3.js の identityKey）が、前日・当日の表の同じプランとみなす鍵。金額のあるフリータイム・パックだけ
const identities = (row, date, clock, part) => {
  const found = plansAt(row, date, clock, part);
  return found === '?' ? '?' : found.filter(({ plan }) => plan.kind !== 'unit' && plan.rows.some((r) => r.prices.some((v) => typeof v === 'number')))
    .map(({ plan }) => [plan.kind, plan.name, plan.group, plan.window.from, plan.window.to, plan.minutes].join('|')).sort();
};
const numbers = (list) => (list === '?' ? [] : list.filter(([, value]) => typeof value === 'number'));
const unit = (list) => list.filter(([name]) => name === '30分').map(([, value]) => value);

test('翌7:00 まで続く店（cd-10342 の実データ）: 5:00～7:00 に、翌日の昼の金額・昼フリータイム・朝カラを出さない', () => {
  const row = rowOf('cd-10342', REAL()['cd-10342']);
  for (const date of ['2026-12-20', '2026-12-26', '2026-12-27']) {
    for (const part of ['regular', 'solo']) {
      for (const clock of ['5:00', '5:30', '6:00', '6:59']) assert.deepEqual(numbers(at(row, date, clock, part)), [], `${date} ${clock}`);
    }
    assert.deepEqual(unit(at(row, date, '5:30')), ['?']);
  }
  // 7:00 からは昼（朝カラの受付が「7:00～11:00」。公式の昼の 30 分は 370 円、朝カラは 800 円、フリータイムは 1,750 円）
  assert.deepEqual(at(row, '2026-12-20', '7:00').filter(([, value]) => value !== null && value !== '?').sort(),
    [['30分', 370], ['フリータイム', 1750], ['朝カラ（3時間）', 800]]);
  // 夜の帯は 5:00 より後ろに延ばさない。夜の金額は今までどおり
  assert.deepEqual(unit(at(row, '2026-12-20', '28:59')), [530]);
  assert.ok(row.tables.every((table) => table.bands.at(-1).to === 'CLOSE'));
  assert.ok(row.notes.some((note) => note.includes('朝7:00より前')));
});

test('朝の "?" は、飲み物の条件も昼のものと言わない（前夜の続きなら 1 ドリンク制のことがある）', () => {
  const row = rowOf('cd-10342', REAL()['cd-10342']);
  for (const table of row.tables) {
    for (const plan of table.plans.filter((p) => (p.kind === 'unit' ? table.bands[p.band] : p.window).to === '07:00')) {
      assert.equal(plan.drink_bar, '?');
      assert.equal(plan.order_requirements[0].code, 'unknown');
      assert.equal(plan.last_entry, undefined);
    }
  }
});

test('翌2:00 に終わる項目のある店（cd-10355 の実データ）: 閉店の分からない日は、いちばん早い閉店から後の夜の金額を出さない', () => {
  const row = rowOf('cd-10355', REAL()['cd-10355']);
  // 1/7 は項目の最後の営業日で 2:00 まで。1/4～1/6 の閉店は公式から分からない。12/17・1/8 は最後の営業日が翌 5:00 までだが、
  // 0 時以降は翌日の表でも読むので、日によって区切りを変えない
  for (const date of ['2027-01-04', '2027-01-06', '2027-01-07', '2027-01-08', '2026-12-14', '2026-12-16', '2026-12-17']) {
    assert.deepEqual(unit(at(row, date, '25:59')).map((value) => typeof value), ['number'], date);
    for (const clock of ['26:00', '27:30', '28:59']) {
      assert.deepEqual(numbers(at(row, date, clock)), [], `${date} ${clock}`);
      assert.deepEqual(unit(at(row, date, clock)), ['?'], `${date} ${clock}`);
    }
  }
  // フリータイムの窓は公式の「～CLOSE」のまま（推定の閉店を「2:00 まで」と書かない）。区切りは「最終受付」と表示されない配列で書く
  const free = row.tables.flatMap((table) => table.plans).filter((p) => p.group === '夜' && p.name === 'フリータイム');
  assert.deepEqual([...new Set(free.map((p) => p.window.to))], ['CLOSE']);
  assert.deepEqual([...new Set(free.map((p) => JSON.stringify(p.last_entry)))], ['[{"days":["rest"],"at":"25:59"}]']);
  assert.ok(row.notes.some((note) => note.includes('翌2:00に閉店')));
});

test('end_date_time の無い項目・ほかの日は、店のいちばん早い閉店で区切る（ほかの項目の 5:00 を借りない）', () => {
  const shop = REAL()['cd-10355'];
  delete shop.price_plan.find((plan) => plan.label_name === '1月8日').end_date_time;
  const row = rowOf('cd-10355', shop);
  assert.deepEqual(numbers(at(row, '2027-01-08', '26:00')), []);
  assert.equal(numbers(at(row, '2027-01-08', '25:59')).length, 2);
});

test('「翌7:00」の窓と、最後の営業日の閉店 5:00 が食い違う日（cd-10505 の 1/11）は、その日だけ 5:00 から後を "?" にする', () => {
  const row = rowOf('cd-10505', REAL()['cd-10505']);
  const free = (date, clock) => numbers(at(row, date, clock)).map(([name]) => name);
  assert.deepEqual(free('2027-01-11', '29:30'), []);
  assert.deepEqual(free('2027-01-11', '28:30').filter((name) => name !== '30分').sort(), ['フリータイム', '深夜フリータイム'].sort());
  // 閉店が 7:00 の日・公式に「翌6:00」「翌7:00」とだけ書かれた日は、公式の窓のまま
  assert.deepEqual(free('2026-12-18', '29:30').sort(), ['フリータイム', '深夜フリータイム'].sort());
  assert.deepEqual(free('2027-01-09', '30:30'), ['深夜フリータイム']);
  // 朝の料金の受付が「AM9:00～」の店は、9:00 まで昼と言わない
  assert.deepEqual(numbers(at(row, '2026-12-18', '8:59')), []);
  assert.deepEqual(numbers(at(row, '2026-12-18', '9:00')).map(([name]) => name), ['フリータイム']);
});

test('手がかりの読み方: 文を足す・時刻をずらす・欠く', () => {
  const base = { start_date_time: '2026-10-01 10:00', end_date_time: '2026-12-26 05:00' };
  const of = (...plans) => { const { morningFrom, nightTo } = hourEvidence(plans); return [morningFrom, nightTo]; };
  assert.deepEqual(of(base), [420, null]);
  assert.deepEqual(of({}), [420, 1500]); // 閉店の手がかりが 1 つも無ければ、記録で最も早い翌 1:00
  assert.deepEqual(of({ end_date_time: '' }, base), [420, null]);
  assert.deepEqual(of({ ...base, start_date_time: '2026-10-01 06:00' }), [420, null]); // 始まりの時刻は開店の根拠にしない
  assert.deepEqual(of({ ...base, end_date_time: '2026-12-26 06:00' }), [420, null]);
  assert.deepEqual(of({ ...base, end_date_time: '2026-12-26 08:30' }), [510, null]);
  assert.deepEqual(of(base, { ...base, end_date_time: '2026-12-26 3:00' }, { ...base, end_date_time: '2026-12-29 04:00' }), [420, 1620]);
  assert.deepEqual(of({ ...base, end_date_time: '2026-12-26 00:00' }), [420, 1440]);
  assert.deepEqual(of({ ...base, night_weekday: [{ freetime1_title: 'フリータイム\n23:00～翌８：00' }] }), [480, null]);
  assert.deepEqual(of({ ...base, night_weekday: [{ freetime1_title: 'フリータイム\n18:00～翌4:00' }] }), [420, null]); // 窓の終わりは閉店の根拠にしない
  assert.deepEqual(of({ ...base, noon_weekday: [{ asakara_text: '受付：AM9:00～11:29\n30分130円' }] }), [540, null]);
  assert.deepEqual(of({ ...base, noon_weekday: [{ asakara_text: '受付：6:00～10:00 カラオケ3時間' }] }), [420, null]);
  assert.deepEqual(of({ ...base, night_weekday: [{ student_only_freetime1_text: '受付：18:00～CLOSE' }] }), [420, null]);
  assert.deepEqual(closingOf('2027-01-01 07:00'), { day: '2026-12-31', close: 1860 });
  for (const value of ['', null, '2026-12-26', '2026-12-26 23:59', '2026-12-26 12:00', '2026-02-30 05:00']) assert.equal(closingOf(value), null, String(value));
});

test('同じ日に終わる項目が 2 つあれば、早いほうの閉店にする', () => {
  assert.equal(hourEvidence([{ end_date_time: '2026-12-26 05:00' }, { end_date_time: '2026-12-26 03:00' }]).closings.get('2026-12-25'), 1620);
});

test('時間帯の区切りが昼の始まりより前にある表・提供なし（null）・条件付きのプラン', () => {
  const rows = [{ label: '全日', days: ['mon'], prices: [100, null, 300] }];
  const table = {
    customers: ['学生会員', '会員', '一般'],
    bands: [{ from: 'OPEN', to: '06:30' }, { from: '06:30', to: '18:00' }, { from: '18:00', to: 'CLOSE' }],
    plans: [0, 1, 2].map((band) => ({ kind: 'unit', name: '30分', band, unit: 30, rows })).concat([
      { kind: 'free', name: 'A', window: { from: 'OPEN', to: '06:00' }, rows },
      { kind: 'free', name: 'B', window: { from: '18:00', to: 'CLOSE' }, last_entry: '28:00', rows },
      { kind: 'free', name: 'C', window: { from: '27:00', to: 'CLOSE' }, rows },
      { kind: 'free', name: 'D', window: { from: '18:00', to: 'CLOSE' }, conditions: [{ code: 'other', text: 'x' }], rows },
    ]),
  };
  const before = JSON.stringify(table);
  const guarded = guardTable(table, { morningFrom: 420, nightTo: 1560 });
  assert.equal(JSON.stringify(table), before); // 元の表は変えない
  assert.deepEqual(guarded.bands.map((band) => `${band.from}-${band.to}`), ['OPEN-06:30', '06:30-07:00', '07:00-18:00', '18:00-26:00', '26:00-CLOSE']);
  assert.deepEqual(guarded.plans.filter((p) => p.kind === 'unit').map((p) => p.rows[0].prices),
    [['?', null, '?'], ['?', null, '?'], [100, null, 300], [100, null, 300], ['?', null, '?']]);
  assert.deepEqual(guarded.plans.filter((p) => p.kind === 'free').map((p) => [p.name, p.window.from, p.window.to, p.last_entry, p.rows[0].prices[0]]), [
    ['A', 'OPEN', '06:00', undefined, '?'],
    ['B', '18:00', 'CLOSE', [{ days: ['rest'], at: '25:59' }], 100],
    ['B（翌2:00以降の入店）', '26:00', 'CLOSE', '28:00', '?'],
    ['C', '27:00', 'CLOSE', undefined, '?'],
    ['D', '18:00', 'CLOSE', undefined, 100]]);
});

test('実データの全店: 朝 7:00 より前に昼の金額が無い。7:00（9:00）～いちばん早い閉店の金額は、直す前と同じ', { skip: !existsSync(SOURCE) }, () => {
  let checked = 0;
  for (const [id, shop] of Object.entries(JSON.parse(readFileSync(SOURCE, 'utf8')).shops)) {
    if (!shop.price_plan) continue;
    const ref = new Date((shop.checked_at + 9 * 3600) * 1000).toISOString().slice(0, 10);
    const before = convertShop(id, shop, { today: TODAY, ref }).row;
    if (before.status !== 'priced') continue;
    const after = guardHours(before, shop.price_plan);
    assert.deepEqual(validateRow(after, { name: 'cotedazur', idType: 'str' }), [], id);
    const { morningFrom, nightTo, unread } = hourEvidence(shop.price_plan);
    if (unread !== null) { // 公式に新しい書き方の文が載った店は、店ごと不明（金額を出さない）
      assert.deepEqual([after.status, after.reason, after.tables], ['unknown', 'notice_unclear', undefined], id);
      continue;
    }
    assert.ok(morningFrom >= 420, id);
    for (const part of Object.keys(before.schedule)) {
      for (let i = 0; i < 45; i += 1) {
        const date = addDays('2026-12-11', i);
        for (const clock of ['5:00', '6:30', '6:59']) assert.deepEqual(numbers(at(after, date, clock, part)), [], `${id} ${date} ${clock}`);
        const noon = `${morningFrom / 60}:00`;
        const closing = nightTo ?? 1740;
        for (const clock of [noon, '12:00', '19:00', '23:30', '24:00', ...(closing > 1530 ? ['25:30'] : []), `${Math.floor(closing / 60) - 1}:59`]) {
          assert.deepEqual(numbers(at(after, date, clock, part)), numbers(at(before, date, clock, part)), `${id} ${date} ${clock}`);
          checked += 1;
        }
        // 0 時以降の入店は前日・当日の両方の表で読む。直す前に同じだったプランは、直した後も同じプランのまま（別のプランになると金額が不明になる）
        for (const clock of ['24:00', ...(closing > 1530 ? ['25:30'] : []), `${Math.floor(closing / 60) - 1}:59`]) {
          assert.deepEqual(identities(after, date, clock, part), identities(before, date, clock, part), `${id} ${date} ${clock}`);
        }
        for (let x = closing; x < 1740; x += 30) {
          const clock = `${Math.floor(x / 60)}:${String(x % 60).padStart(2, '0')}`;
          const left = plansAt(after, date, clock, part);
          if (left !== '?') {
            assert.ok(left.every(({ plan, window }) => window.to !== 'CLOSE' || plan.rows.every((r) => r.prices.every((v) => typeof v !== 'number'))), `${id} ${date} ${clock}`);
          }
        }
      }
    }
  }
  assert.ok(checked > 0, '実データの店が無い');
});

test('出力は変換する日に依らない', () => {
  const shops = REAL();
  const make = (today) => JSON.stringify(convertCotedazur({ shops }, { today }).rows);
  assert.equal(make('2026-12-24'), make('2027-01-20'));
});

test('日付つきの項目が公式から消え、end_date_time の無い「以降」の項目だけが残っても、閉店の分からない夜の金額を翌5:00 まで出さない', () => {
  let shops = 0;
  for (const [id, shop] of Object.entries(WHOLE())) {
    const left = shop.price_plan?.filter((plan) => /以降/.test(plan.label_name) && !plan.end_date_time);
    if (!left?.length) continue;
    shops += 1;
    const row = rowOf(id, { ...shop, price_plan: left, checked_at: Date.UTC(2027, 0, 13) / 1000 });
    for (const clock of ['25:00', '26:00', '27:00', '28:30']) assert.deepEqual(numbers(at(row, '2027-01-15', clock)).filter(([name]) => name === '30分'), [], `${id} ${clock}`);
    assert.equal(numbers(at(row, '2027-01-15', '24:59')).filter(([name]) => name === '30分').length, 1, id);
    assert.ok(row.notes.some((note) => note.includes('閉店の時刻（CLOSE）が書かれていないため、翌1:00以降')), id);
  }
  assert.ok(shops > 0);
});

// 店の最初の項目の、指定の欄の文を変える
function withText(shop, field, change) {
  let done = 0;
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (key === field && typeof item === 'string' && item && change(item) !== item) { value[key] = change(item); done += 1; } else walk(item);
    }
  };
  walk(shop.price_plan);
  assert.ok(done > 0, field);
  return shop;
}
const convertOne = (id, shop) => convertCotedazur({ shops: { [id]: shop } }, { today: TODAY }).rows[0];

test('営業時間を言うかもしれない読めない文があれば、その店は金額を出さない（notice_unclear）', () => {
  for (const line of [
    '当面の間、お昼からの受付となります', '時間を短縮しております', '朝9時まで営業します。', '営業時間は10:00～翌5:00です。', '営業時間 10:00～翌3:00', 'OPENは10:00です。', '開店は十時です。', '平日は翌2:00で閉店します。',
    '閉店は翌3:00です。', '土日は翌8:00まで営業します。', '２４時間営業', '終日ご利用いただけます。', '18:00~翌3:00', '日曜は深夜のご利用はできません。',
    '朝10時からご利用いただけます。', 'ラストオーダーは26:00', '正午から', 'オープン 9:00',
  ]) {
    for (const field of ['all_annotation_note', 'solo_all_annotation_note', 'price_under_annotation_note', 'asakara_annotation_note']) {
      const row = convertOne('cd-10342', withText(REAL()['cd-10342'], field, (text) => `${text}\n・${line}`));
      assert.equal(row.status, 'unknown', `${field} ${line}`);
      assert.equal(row.reason, 'notice_unclear', `${field} ${line}`);
    }
  }
  for (const [field, from, to] of [
    ['freetime1_title', 'CLOSE', '翌日8:00'], ['freetime1_title', 'CLOSE', '翌朝8:00'], ['freetime1_title', 'CLOSE', '翌8時'],
    ['freetime1_title', 'CLOSE', '翌13:00'], ['freetime1_title', 'CLOSE', 'CLSE'], ['freetime1_title', 'CLOSE', '翌7:00(土は翌8:00まで)'],
    ['asakara_text', '受付：7:00', '受付時間：8:00'], ['asakara_text', '受付：7:00', '受付：朝8:00'], ['asakara_text', '受付：7:00', '受付：PM1:00'],
  ]) {
    const row = convertOne('cd-10342', withText(REAL()['cd-10342'], field, (text) => text.replace(from, to)));
    assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], `${from} → ${to}`);
  }
});

test('営業時間に関わらない文が足されても、店を不明にしない。学生の利用できる時間の文は、時刻が変わっても読める', () => {
  for (const line of ['お会計は現金のみです。', 'お時間の延長は30分単位です。', '最低2時間からご利用いただけます。', '混雑する時間帯は90分制です。']) {
    assert.equal(convertOne('cd-10342', withText(REAL()['cd-10342'], 'all_annotation_note', (text) => `${text}\n・${line}`)).status, 'priced', line);
  }
  const note = '\n・【ご利用時間】中学生：17時まで　高校生・大学生・専門学生：21時まで（※金土祝・祝前日は19時まで）';
  assert.equal(convertOne('cd-10342', withText(REAL()['cd-10342'], 'student_only_freetime_annotation_note', (text) => text + note)).status, 'priced');
});

test('「翌」の無い翌朝の終わり（23:00～8:00・23:00～32:00）も、前夜の営業の続きとして読む', () => {
  for (const to of ['8:00', '32:00', '翌8:00']) {
    const row = rowOf('cd-10342', withText(REAL()['cd-10342'], 'freetime1_title', (text) => text.replace('18:00～CLOSE', `23:00～${to}`)));
    // 7:30 に出てよいのは、受付が「7:00～11:00」と書かれた朝カラだけ（30 分・昼フリータイムの始まりは OPEN）
    assert.deepEqual(numbers(at(row, '2026-12-27', '7:30')), [['朝カラ（3時間）', 800]], to);
    assert.ok(numbers(at(row, '2026-12-27', '8:00')).length > 0, to);
  }
  const of = (key, value) => hourEvidence([{ end_date_time: '2026-12-26 05:00', noon_weekday: [{ [key]: value }] }]);
  assert.equal(of('freetime1_title', '夜フリータイム 18:00〜CLOSE (日・祝は23:00～9:30)').morningFrom, 570);
  assert.equal(of('freetime1_title', 'フリータイム\n18:00～CLOSE\n(11日は翌8:00まで)').morningFrom, 480);
  assert.equal(of('freetime1_title', '昼フリータイム\n10:00～20:00\n(18:00まで受付)').morningFrom, 600);
  assert.equal(of('freetime1_title', 'フリータイム\nOPEN〜20:00\n(18:00まで受付)').unread, null);
  assert.equal(of('all_annotation_note', 'フリータイム 18:00~CLOSE').unread, 'フリータイム 18:00~CLOSE'); // 題名の形は題名の欄だけで読む
});

test('昼と言える時刻が遅く、朝カラの最終受付・3 時間が入らなくなっても、店ごと落とさない（朝カラだけ全部 "?"）', () => {
  for (const end of ['10:30', '11:00', '11:30']) {
    const shop = WHOLE()['cd-10101'];
    shop.price_plan.at(-1).end_date_time = `${shop.price_plan.at(-1).end_date_time.slice(0, 10)} ${end}`;
    if (!closingOf(shop.price_plan.at(-1).end_date_time)) shop.price_plan[0].end_date_time = `${shop.price_plan[0].end_date_time.slice(0, 10)} ${end}`;
    const row = rowOf('cd-10101', shop);
    assert.equal(hourEvidence(shop.price_plan).morningFrom, minutes(end));
    assert.deepEqual(numbers(at(row, '2026-12-28', `${Number(end.slice(0, 2)) - 1}:59`)), [], end);
    const later = numbers(at(row, '2026-12-28', end)).map(([name]) => name);
    assert.ok(later.includes('30分') && later.includes('フリータイム'), end);
  }
});

test('休み・早じまい・その日だけの話の注記は、どの言い方でも金額を出さない（休みの日・時短の後に確定の金額を残さない）', () => {
  for (const line of [
    '元日はお休みさせていただきます', '元日はお休みをいただきます', '元旦はお休み', '火曜はお休みです', '日曜は早めに閉めさせていただきます', '大晦日は早じまいします', '12月31日は早仕舞いたします',
    '三が日は休ませていただきます', '年末は早く閉めます', '当面お休みします', '臨時に閉めることがあります', '31日は貸切です', '24H営業', '金曜オールナイト', '土・日は混み合うため2時間制です', '月~木は会員限定です',
    '毎週火曜日は清掃日です', '平日夜は、ドリンクバー+590円', '【ご利用時間】一般:22時まで', '【ご利用時間】中学生:18時まで 当店は22時まで', '【ご利用時間】高校生:22時まで(※12/31は18時まで)',
    // 日・時期の語が無く、休み・閉め・開けだけを言う文
    'お休みをいただく場合がございます', '都合により閉める場合がございます', '都合により開けられない場合がございます',
    'しばらくの間ご利用いただけません', 'ハロウィンは全館貸しきり', '都合により貸しきり', 'バレンタインデーは特別価格', '年中無休(元日を除く)',
  ]) {
    for (const field of ['all_annotation_note', 'price_under_annotation_note']) {
      const row = convertOne('cd-10342', withText(REAL()['cd-10342'], field, (text) => `${text}\n・${line}`));
      assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], `${field} ${line}`);
    }
  }
});

test('学生の区分と「○時まで」だけの行・ドリンクバーの追加額の行は、並び方が違っても読む（cd-10102 の 12 月初めの実文）', () => {
  for (const line of ['【ご利用時間】中学生：18時まで　高校生：22時まで（※金土祝・祝前日は20時まで）', '【ご利用時間】小学生・中学生：18時まで', '【ご利用時間】中学生：18時まで　高校生・大学生：22時まで']) {
    assert.equal(convertOne('cd-10342', withText(REAL()['cd-10342'], 'student_only_freetime_annotation_note', (text) => `${text}\n・${line}`)).status, 'priced', line);
  }
  assert.equal(convertOne('cd-10342', withText(REAL()['cd-10342'], 'all_annotation_note', (text) => `${text}\n・年中無休`)).status, 'priced');
  const unread = (key, value) => hourEvidence([{ [key]: value }]).unread;
  assert.equal(unread('drink_type_text', '平日夜は、ソフトクリーム付ドリンクバー＋590円\n学生会員はソフトクリーム付きドリンクバー無料'), null);
  for (const line of ['土日祝は、ドリンクバー＋590円', '平日は、ソフトクリーム付ドリンクバー＋590円', '平日昼は、ドリンクバー＋500円/ソフトクリーム食べ放題＋100円', '金・土・祝前日は、ドリンクバー＋590円／ソフトクリーム食べ放題＋100円', '夜は、ドリンクバー無料']) assert.equal(unread('drink_type_text', line), null, line);
  // 2026-12-26 の cd-10102。飲み物の欄の外・時刻のある文・一般の客の話は読まない
  assert.equal(unread('drink_type_text', 'ソフトクリーム付ドリンクバー +590円\n（月〜木・祝前日は、学生会員無料）'), null);
  assert.notEqual(unread('all_annotation_note', '（月〜木・祝前日は、学生会員無料）'), null);
  for (const line of ['（月〜木は、学生会員無料、18時まで）', '（月〜木は、無料）', '（月〜木は、学生会員休み）']) assert.notEqual(unread('drink_type_text', line), null, line);
  for (const line of ['土日祝は、ドリンクバー＋590円、18時まで', '平日は、休み', '土日祝は、600円', '12/31は、ドリンクバー＋590円/18時まで', '平日夜はお休み', '平日夜は、ソフトクリーム付ドリンクバー＋590円、18時まで', '日曜夜は休み']) assert.equal(unread('drink_type_text', line) !== null, true, line);
});
