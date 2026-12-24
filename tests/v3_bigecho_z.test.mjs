// ビッグエコーの 30 分表の列の読み足し（scripts/v3/bigecho/columns.mjs）: 注記の「【金・祝前日料金】…」、「1ドリンクオーダー制／ドリンクバー付」の 2 列、
// 列見出しの「※ひとりカラオケ:＋N円」。あわせて、見出しで分かれたお知らせの日付と、金額を変えない注記の原文。
// 固定の見本だけを読む。実行: node --test tests/v3_bigecho_z.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import * as B from '../scripts/web/bigecho.js';
import { plainNotes, readWithColumns, soloForClasses, withFullColumns } from '../scripts/v3/bigecho/columns.mjs';
import { limitsClass } from '../scripts/v3/bigecho/regular.mjs';

const SHOPS = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/columns_20261224.json', import.meta.url), 'utf8')).shops;
const shopOf = (id) => structuredClone(SHOPS[id]);
const convert = (shop) => {
  const row = V.convertShop('be-test', shop, { today: '2026-12-24', precedence: L.DEFAULT_PRECEDENCE });
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str', precedence: L.DEFAULT_PRECEDENCE }), []);
  return row;
};
// 写しを変えて変換する（見本が本当に変わったことを確かめる）
const changed = (id, change) => {
  const shop = shopOf(id);
  change(shop);
  assert.notDeepEqual(shop, SHOPS[id], `${id}: 見本が変わっていない`);
  return convert(shop);
};
// 写しを変えて、変換の結果の状態（priced か unknown か）まで確かめる。見込みと違えば落ちるので、確かめない写しは残らない
const expectStatus = (id, name, change, status) => {
  const row = changed(id, change);
  assert.equal(row.status, status, `${name}: ${row.reason ?? ''} ${row.detail ?? ''}`);
  return row;
};
const edited = (id, change) => {
  const shop = shopOf(id);
  change(shop);
  assert.notDeepEqual(shop, SHOPS[id], `${id}: 見本が変わっていない`);
  return shop;
};
// bigecho.mjs と同じ、通常の表の読み方
const read = (shop) => B.convertBigEcho(shop.sections, shop.hours, { notice: shop.notice, priceNotes: shop.price_notes, today: '2026-12-24', periodCheck: false, keepAmbiguous: true, explicitDays: true });
const wide = (text) => String(text).normalize('NFKC');
const slotAt = (shop, from) => shop.sections.find((section) => /30分/.test(wide(`${section.heading}${section.title}`)) && wide(section.time).startsWith(from) && !/パック/.test(section.time));
const night = (shop) => slotAt(shop, '18:00');
const swapNote = (section, from, to) => { section.note = section.note.replace(from, to); };
// 通常の表の、曜日・区分の金額。飲み物の条件が 2 つある表は drink で選ぶ。行・区分・表が無ければ undefined
const price = (row, part, from, day, who, drink) => {
  if (row.status !== 'priced') return row.reason;
  const base = row.schedule[part]?.base;
  if (!Number.isInteger(base)) return base;
  const table = row.tables[base];
  const plans = table.plans.filter((plan) => plan.kind === 'unit' && table.bands[plan.band].from === from && (drink === undefined || plan.drink === drink));
  assert.ok(plans.length <= 1, `プランが 1 つに決まらない: ${plans.map((plan) => plan.drink)}`);
  const line = plans[0]?.rows.find((one) => one.days.includes(day)) ?? plans[0]?.rows.find((one) => one.days.includes('rest'));
  return line?.prices[(plans[0].customers ?? table.customers).indexOf(who)];
};
const ALL = ['学生会員', '学生', 'シニア', '会員', '一般'];
const five = (row, part, from, day, drink) => ALL.map((who) => price(row, part, from, day, who, drink));

// ---- 注記にある曜日の列（be-1003） ----

const EVE = '【金・祝前日料金】 学割・シニア:400円 会員:480円 一般:630円 ※ひとりカラオケ＋60円 ';

test('注記の「【金・祝前日料金】」を、金曜と祝前日の列として読む', () => {
  const row = convert(shopOf('be-1003'));
  for (const day of ['fri', 'pre_hol']) {
    assert.deepEqual(five(row, 'regular', '18:00', day), [400, 400, 400, 480, 630]);
    assert.deepEqual(five(row, 'solo', '18:00', day), [460, 460, 460, 540, 690]);
  }
  // 公式の列にある曜日の金額は変わらない
  assert.deepEqual(five(row, 'regular', '18:00', 'mon'), [300, 300, 300, 360, 510]);
  assert.deepEqual(five(row, 'regular', '18:00', 'sat'), [400, 400, 400, 490, 640]);
  assert.deepEqual(five(row, 'regular', 'OPEN', 'fri'), [220, 220, 220, 270, 420]);
});

test('注記の曜日の列が 1 通りに決まらない写しでは、金曜と祝前日は "?" のまま', () => {
  const note = (from, to) => (shop) => swapNote(night(shop), from, to);
  const add = (text) => (shop) => { night(shop).note += ` ※${text}`; };
  // [写し, 店の状態]。priced の写しは出た行の金額まで、unknown の写し（ほかの守りで店ごと不明）は列を足していないことを確かめる
  const cases = {
    区分が欠ける: [note(' 一般:630円', ''), 'priced'],
    区分が重なる: [note('会員:480円', '会員:480円 会員:500円'), 'priced'],
    表に無い区分がある: [note('一般:630円', '一般:630円 学生:300円'), 'priced'],
    区分の名前が違う: [(shop) => { night(shop).rows[0][0] = '学生'; }, 'priced'],
    金額が読めない: [note('会員:480円', '会員:お問い合わせ'), 'unknown'],
    知らない語が続く: [note('一般:630円', '一般:630円(21時まで)'), 'unknown'],
    同じ形の文が2つ: [note(EVE, `${EVE}◆${EVE.replace('480', '500')}`), 'priced'],
    表の列と同じ曜日: [note('【金・祝前日料金】', '【木・金・祝前日料金】'), 'priced'],
    曜日でない名前: [note('【金・祝前日料金】', '【特別料金】'), 'unknown'],
    日付のある名前: [note('【金・祝前日料金】', '【12/25料金】'), 'unknown'],
    ほかの金額がある: [note('☆各種クーポン', '☆入室時にお一人様100円 ☆各種クーポン'), 'unknown'],
    曜日の扱いを変える文: [note('☆各種クーポン', '☆金曜は土曜と同じ料金です ☆各種クーポン'), 'unknown'],
    // 公式の別の店の文
    曜日を限る文: [add('こちらの料金は平日限定（月～金）の夕方～フリータイムとなります'), 'priced'],
    '1名様の加算が無い': [note(' ※ひとりカラオケ＋60円', ''), 'priced'],
    列見出しの加算が無い: [(shop) => { night(shop).header[2] = '土・日・祝日'; }, 'priced'],
    加算の書き方が違う: [(shop) => { night(shop).header = ['', '月〜木 ※ひとりカラオケ:＋50円(会員)', '土・日・祝日']; swapNote(night(shop), ' ※ひとりカラオケ＋60円', ''); }, null],
    行が1つ減る: [(shop) => { night(shop).rows.pop(); }, 'priced'],
    行が重なる: [(shop) => { night(shop).rows[1][0] = '学割'; }, null],
    セルが1つ減る: [(shop) => { night(shop).rows[1].pop(); }, null],
    読めない列がある: [(shop) => { night(shop).header[2] = '特別日 ※ひとりカラオケ:＋60円'; }, null],
    時間帯が読めない: [(shop) => { night(shop).time = '夜の部'; }, null],
    // 書き間違いの金額
    桁が少ない: [note('会員:480円', '会員:48円'), 'priced'],
    桁が多い: [note('会員:480円', '会員:4,800円'), 'priced'],
    会員が一般より高い: [note('会員:480円', '会員:680円'), 'priced'],
    加算の桁が少ない: [note('＋60円 ☆', '＋6円 ☆'), 'priced'],
    加算の桁が多い: [note('＋60円 ☆', '＋600円 ☆'), 'priced'],
    表は税込の金額が括弧にある: [(shop) => { for (const line of night(shop).rows) for (const at of [1, 2]) line[at] = `${line[at]} (${line[at].replace(/\d+/, (yen) => Math.round(yen * 1.1))}税込)`; }, null],
  };
  for (const [name, [change, status]] of Object.entries(cases)) {
    assert.equal(withFullColumns(edited('be-1003', change)), null, `${name}: 列を足していない`);
    if (!status) continue;
    const row = expectStatus('be-1003', name, change, status);
    if (status !== 'priced') continue;
    for (const day of ['fri', 'pre_hol']) for (const who of ALL) assert.ok([undefined, '?'].includes(price(row, 'regular', '18:00', day, who)), `${name}: ${day} ${who}`);
  }
  // 名指しの曜日が別の表にもあれば、どちらの金額か決めない
  const twice = shopOf('be-1003');
  twice.sections.push({ ...structuredClone(night(twice)), note: '', header: ['', '金・祝前日'], rows: [['学割', '410円'], ['シニア', '410円'], ['会員', '490円'], ['一般', '640円']] });
  assert.equal(withFullColumns(twice), null);
});

test('加算が列見出しにも注記にも無ければ、2 名以上の金額だけを足す。列を足した写しで読めなければ、今までの読み方に戻す', () => {
  const none = edited('be-1003', (shop) => {
    night(shop).header = ['', '月〜木', '土・日・祝日'];
    swapNote(night(shop), ' ※ひとりカラオケ＋60円', '');
  });
  assert.deepEqual(night(withFullColumns(none)).header, ['', '月〜木', '土・日・祝日', '金・祝前日']);
  const shop = shopOf('be-1003');
  const plain = read(shop);
  assert.deepEqual(readWithColumns((from) => (from === shop ? plain : { reason: 'unreadable' }), shop).regular, plain.regular);
  // 元の写しが読めない店を、列を足した写しで読めるようにはしない
  assert.equal(readWithColumns((from) => (from === shop ? { reason: 'solo-note' } : plain), shop).reason, 'solo-note');
});

test('注記が無ければ、金曜と祝前日は "?"（祝前日に月〜木の金額を出さない）', () => {
  const row = changed('be-1003', (shop) => swapNote(night(shop), EVE, ''));
  assert.deepEqual(five(row, 'regular', '18:00', 'pre_hol'), ALL.map(() => '?'));
  assert.deepEqual(five(row, 'regular', '18:00', 'fri'), ALL.map(() => '?'));
});

// ---- 列見出しの 1 名様の加算 ----

test('列見出しの「※ひとりカラオケ:＋N円」は、その列の全部の区分に足す', () => {
  const expected = {
    'be-0470': [['OPEN', 'mon', [260, 260, 260, 320, 420]], ['OPEN', 'sat', [410, 410, 410, 460, 550]], ['18:00', 'mon', [360, 360, 360, 420, 520]], ['18:00', 'fri', [490, 490, 490, 550, 650]]],
    'be-0688': [['OPEN', 'mon', [240, 240, 240, 290, 400]], ['18:00', 'pre_hol', [470, 470, 470, 510, 600]]],
    'be-0537': [['OPEN', 'mon', [240, 240, 240, 290, 350]], ['18:00', 'sun', [520, 520, 520, 650, 760]]],
    'be-1003': [['OPEN', 'mon', [270, 270, 270, 320, 470]], ['18:00', 'mon', [350, 350, 350, 410, 560]]],
  };
  for (const [id, cells] of Object.entries(expected)) {
    const row = convert(shopOf(id));
    for (const [from, day, prices] of cells) assert.deepEqual(five(row, 'solo', from, day), prices, `${id} ${from} ${day}`);
  }
});

// 列見出しの加算を全部の区分に足さず、読んだ結果（会員だけ）をそのまま返すこと
const membersOnly = (shop, name, base = read(shop)) => {
  assert.ok(!base.reason && base.solo.length, `${name}: ${base.reason}`);
  assert.deepEqual(soloForClasses(base, shop).solo, base.solo, name);
};

test('会員に限る文・区分で違う文があれば、1 名様は会員だけのまま', () => {
  const add = (text) => (shop) => { night(shop).note += ` ※${text}`; };
  const cases = {
    会員に限る文: [add('ひとりカラオケ料金は、会員様料金となります。'), 'priced'],
    // 公式の別の店の文
    '1名様の料金が違う文': [add('おひとり様利用の場合は料金が異なります'), 'priced'],
    区分の会員に限る文: [add('学生・シニア料金は学生・シニア会員様の料金です'), 'priced'],
    お知らせに書いてある: [(shop) => { shop.notice += '\n学割・一般の方のひとりカラオケ料金は店舗までお問い合わせ下さいませ'; }, 'unknown'],
    区分の料金の文: [add('一般の方は料金が異なります。'), 'unknown'],
    列見出しに会員とある: [(shop) => { night(shop).header[1] = '月〜木 ※ひとりカラオケ(会員):＋40円'; }, 'priced'],
    加算の無い列がある: [(shop) => { night(shop).header[2] = '金・土・日・祝前日・祝日'; }, 'priced'],
    注記にも加算がある: [add('ひとりカラオケ：各種料金＋50円'), 'priced'],
    '1名様の行がある': [(shop) => { night(shop).rows.push(['ひとりカラオケ(会員の場合)', '420円', '550円']); }, 'priced'],
  };
  for (const [name, [change, status]] of Object.entries(cases)) {
    membersOnly(edited('be-0470', change), name);
    const row = expectStatus('be-0470', name, change, status);
    if (status !== 'priced') continue;
    for (const from of ['OPEN', '18:00']) for (const who of ['学生会員', '学生', 'シニア', '一般']) assert.ok([undefined, '?'].includes(price(row, 'solo', from, 'mon', who)), `${name}: ${from} ${who}`);
    // 2 名以上の金額は変わらない
    assert.equal(price(row, 'regular', 'OPEN', 'mon', '会員'), 280, name);
  }
  // お知らせ・料金の見出し・ほかの表の注記のどこにあっても同じ
  for (const [name, change] of Object.entries({
    お知らせ: (shop) => { shop.notice += '\nおひとり様利用の場合は料金が異なります'; },
    料金の見出し: (shop) => { shop.price_notes = ['おひとり様利用の場合は料金が異なります']; },
    ほかの表の注記: (shop) => { shop.sections.at(-1).note += ' ※おひとり様利用の場合は料金が異なります'; },
  })) membersOnly(edited('be-0470', change), name);
});

test('読んだ結果と列見出しの加算が合わなければ、1 名様は会員だけのまま', () => {
  const shop = shopOf('be-0470');
  const base = read(shop);
  assert.notDeepEqual(soloForClasses(base, shop).solo, base.solo);
  const change = (edit) => {
    const copy = structuredClone(base);
    edit(copy);
    assert.notDeepEqual(copy, base);
    return copy;
  };
  const units = (copy) => copy.regular.filter((table) => table.band === '30分').flatMap((table) => table.plans);
  const solos = (copy) => copy.solo.filter((table) => table.band === '30分').flatMap((table) => table.plans);
  const cases = {
    学生の飲み物が違う: (copy) => { for (const plan of units(copy)) plan.student_drink = '1ドリンク別'; },
    シニアの飲み物が違う: (copy) => { for (const plan of units(copy)) plan.senior_drink = '1ドリンク別'; },
    行の数が違う: (copy) => { for (const plan of units(copy)) plan.days.push(structuredClone(plan.days[0])); },
    曜日の順が違う: (copy) => { for (const plan of units(copy)) plan.days.reverse(); },
    曜日が違う: (copy) => { for (const plan of units(copy)) for (const row of plan.days) row.day = '別の日'; },
    加算の額が違う: (copy) => { for (const plan of solos(copy)) for (const row of plan.days) row.prices.会員 += 1; },
    同じ時間帯が2つ: (copy) => { copy.regular.push(...structuredClone(copy.regular)); },
  };
  for (const [name, edit] of Object.entries(cases)) membersOnly(shop, name, change(edit));
  // 金額の無い曜日があっても、ほかの曜日は足す
  const gap = change((copy) => { for (const plan of [...units(copy), ...solos(copy)]) plan.days[0].prices = {}; });
  const filled = solos(soloForClasses(gap, shop))[0].days;
  assert.deepEqual(filled[0].prices, {});
  assert.ok(Object.keys(filled[1].prices).length > 1);
  const broken = { ...base, reason: 'unreadable' };
  assert.equal(soloForClasses(broken, shop), broken);
});

test('ほかの表の注記に区分ごとの金額の一覧があるだけなら、列見出しの加算は全部の区分に足す', () => {
  const row = changed('be-0470', (shop) => { shop.sections.push({ heading: 'パック料金', time: '3時間パック', title: 'ドリンクバー付き', note: `【金・祝前日料金】 学割・シニア:1,740円 会員:1,950円 一般:2,400円 ${night(shop).note}`, header: ['', '月〜木'], rows: [['会員', '1,500円']] }); });
  assert.deepEqual(five(row, 'solo', 'OPEN', 'mon'), [260, 260, 260, 320, 420]);
});

test('注記だけに加算がある店（列見出しに無い）は、今までどおり会員だけ', () => {
  const row = convert(shopOf('be-1172'));
  assert.equal(price(row, 'solo', 'OPEN', 'mon', '会員'), 300);
  assert.equal(price(row, 'solo', 'OPEN', 'mon', '一般'), undefined);
});

// ---- 飲み物の条件の 2 列 ----

test('「1ドリンクオーダー制」「ドリンクバー付」の 2 列を、コースに分けて両方出す', () => {
  const row = convert(shopOf('be-0304'));
  const get = (part, from, day, who) => ['1ドリンク別', 'ドリンクバー付'].map((drink) => price(row, part, from, day, who, drink));
  assert.deepEqual([get('regular', 'OPEN', 'mon', '会員'), get('regular', 'OPEN', 'mon', 'シニア'), get('regular', 'OPEN', 'mon', '一般')], [[180, 330], ['?', '?'], [260, 410]]);
  assert.deepEqual([get('regular', '19:00', 'mon', '学生会員'), get('regular', '19:00', 'fri', '会員'), get('regular', 'OPEN', 'sun', '一般')], [[260, 410], [420, 570], [320, 470]]);
  assert.deepEqual([get('solo', 'OPEN', 'mon', '会員'), get('solo', '19:00', 'sat', '会員')], [[300, 450], [540, 690]]);
  // 注文の義務は 1 ドリンク別のコースだけに付く
  for (const plan of row.tables.flatMap((table) => table.plans)) {
    assert.equal(plan.course, plan.drink);
    assert.equal(plan.drink_bar, plan.drink === 'ドリンクバー付');
    assert.equal(Boolean(plan.order_requirements), plan.drink === '1ドリンク別');
  }
  // 税込の金額が括弧にある店・「室料」の列の店も同じ
  assert.equal(price(convert(shopOf('be-1471')), 'regular', '18:00', 'mon', '一般', 'ドリンクバー付'), 1100);
  assert.equal(price(convert(shopOf('be-0411')), 'regular', 'OPEN', 'mon', '会員', 'ドリンクバー付'), 275);
});

test('ドリンクバー付の列に条件が付く・決まらない写しでは、ドリンクバー付を出さない', () => {
  const day = (shop) => slotAt(shop, 'OPEN');
  // 30 分表でない表（パックなど）を足す
  const pack = (part) => (shop) => { shop.sections.push({ heading: 'パック料金', time: '3時間パック', title: '', note: '', header: ['', '全日'], rows: [['会員', '1,000円']], ...part }); };
  const cases = {
    '90分から': [(shop) => { day(shop).note += ' ※ドリンクバー付は90分のご利用から受付'; }, 'priced'],
    語の無い条件: [(shop) => { day(shop).note += ' ※90分のご利用から受付'; }, 'unknown'],
    お知らせの条件: [(shop) => { shop.notice += '\nドリンクバーは1時間半以上からご利用頂けます'; }, 'priced'],
    料金の見出しの条件: [(shop) => { shop.price_notes = ['ドリンクバーは1時間半以上からご利用頂けます']; }, 'priced'],
    // 公式の別の店の文。ドリンクバー付にも注文の義務が掛かるか決まらない
    お知らせの注文の義務: [(shop) => { shop.notice += '\n別途１ドリンクオーダーが必要です。'; }, 'unknown'],
    お知らせの飲み物の注文: [(shop) => { shop.notice += '\n別途ワンドリンクのご注文が必要となります。'; }, 'priced'],
    ほかの表の注記の条件: [pack({ note: '※ドリンクバー付は平日のみ' }), null],
    ほかの表の題の条件: [pack({ title: 'ドリンクバー付は3時間以上' }), null],
    ほかの30分表がドリンクバー付: [(shop) => { shop.sections.push({ ...structuredClone(day(shop)), title: '月〜金（ドリンクバー付）', header: ['', '全日'], rows: [['会員', '500円']] }); }, null],
    ほかの30分表の列がドリンクバー: [(shop) => { shop.sections.push({ ...structuredClone(day(shop)), header: ['', 'ドリンクバー'], rows: [['会員', '500円']] }); }, null],
    金額が欠ける: [(shop) => { day(shop).rows[1][2] = '-'; }, 'priced'],
    '1ドリンクの金額が欠ける': [(shop) => { day(shop).rows[1][1] = '-'; }, null],
    セルが多い: [(shop) => { day(shop).rows[1].push('300円'); }, null],
    行が無い: [(shop) => { day(shop).rows = []; }, null],
    安いほうが逆: [(shop) => { day(shop).rows[1][2] = '100円'; }, 'priced'],
    同じ金額: [(shop) => { day(shop).rows[1][2] = day(shop).rows[1][1]; }, null],
    題に条件: [(shop) => { day(shop).title = `${day(shop).title}（ドリンクバー付は1時間から）`; }, 'priced'],
    題にドリンクバー: [(shop) => { day(shop).title = `${day(shop).title}（ドリンクバー付）`; }, null],
    知らない列の名前: [(shop) => { day(shop).header[2] = 'ドリンクバー付(3時間以上)'; }, 'unknown'],
  };
  for (const [name, [change, status]] of Object.entries(cases)) {
    assert.equal(withFullColumns(edited('be-0304', change)), null, `${name}: 列を分けていない`);
    if (!status) continue;
    const row = expectStatus('be-0304', name, change, status);
    if (status !== 'priced') continue;
    for (const from of ['OPEN', '19:00']) assert.equal(price(row, 'regular', from, 'mon', '会員', 'ドリンクバー付'), undefined, `${name}: ${from}`);
  }
  // 別の 2 店でも、お知らせに注文の義務があれば、ドリンクバー付を義務なしで出さない
  for (const id of ['be-0411', 'be-1471']) {
    const row = expectStatus(id, id, (shop) => { shop.notice += '\n※別途1ドリンクオーダーが必要です。'; }, 'priced');
    assert.ok(row.tables.every((table) => table.plans.every((plan) => plan.drink !== 'ドリンクバー付')), id);
  }
  // あいさつ・支払いの 1 行だけなら、両方出したまま
  for (const text of ['あけましておめでとうございます', 'お会計は現金のみです', '会員募集中']) {
    const row = changed('be-0304', (shop) => { day(shop).note += ` ※${text}`; });
    assert.equal(price(row, 'regular', 'OPEN', 'mon', '会員', 'ドリンクバー付'), 330, text);
  }
  // 公式に「ドリンクバー付は90分のご利用から受付」とある店
  const real = convert(shopOf('be-1128'));
  assert.equal(real.status, 'priced');
  assert.ok(real.tables.every((table) => table.plans.every((plan) => plan.drink !== 'ドリンクバー付')));
});

// ---- 告知の日付（表示だけ） ----

const noticeOf = (row, start) => row.notices.filter(({ text }) => text.startsWith(start));

test('見出しで分かれたお知らせの日付は、同じ見出しの期間から取る', () => {
  for (const id of ['be-0470', 'be-0688', 'be-1003']) {
    const row = convert(shopOf(id));
    const [prices, ...more] = noticeOf(row, '【年末年始の料金体系変更】');
    assert.equal(more.length, 0);
    assert.deepEqual([prices.from, prices.to], ['2026-12-01', '2027-01-11']);
    const [hours] = noticeOf(row, '【年末年始の営業時間変更】');
    assert.deepEqual([hours.from, hours.to], ['2026-12-25', '2027-01-04']);
    assert.match(hours.text, /1\/1\(元日\) 9:00～/);
    assert.ok(row.notices.every(({ text }) => !/^【[^】]*】$/.test(text)), `${id}: 見出しだけの断片`);
    for (const one of row.notices) if (one !== hours) assert.deepEqual([one.from, one.to], ['2026-12-01', '2027-01-11'], one.text);
    // 不明の期間は変わらない
    assert.deepEqual(row.schedule.regular.periods.map(({ from, to, table }) => [from, to, table]), [['2026-12-01', '2027-01-11', '?']]);
  }
});

test('営業時間の行の曜日が合わない・読めないときは、日付を付けない。期間の行が無いお知らせは今までどおり', () => {
  const wrong = changed('be-1003', (shop) => { shop.notice = shop.notice.replace('12/25(金)', '12/25(土)'); });
  assert.deepEqual(noticeOf(wrong, '【年末年始の営業時間変更】').map(({ from, to }) => [from, to]), [[null, null]]);
  const loose = changed('be-1003', (shop) => { shop.notice = shop.notice.replace('・1/4(月) 9:00～2:00', '・1/4(月)は短縮営業'); });
  assert.deepEqual(noticeOf(loose, '【年末年始の営業時間変更】').map(({ from, to }) => [from, to]), [[null, null]]);
  const moved = changed('be-1003', (shop) => { shop.notice = shop.notice.replace('期間：2026年12月1日(火)', '期間：2026年12月3日(木)'); });
  assert.equal(noticeOf(moved, '【年末年始の料金体系変更】')[0].from, '2026-12-03');
  const none = changed('be-1003', (shop) => { shop.notice = shop.notice.replace(/期間：.*\n/, ''); });
  assert.equal(noticeOf(none, '【年末年始の営業時間変更】').length, 0);
});

// ---- 金額を変えない注記 ----

test('小学生・未就学の子の料金と、閉店時間の断り書きの原文を notes に残す', () => {
  assert.ok(convert(shopOf('be-0945')).notes.includes('小学生様は保護者同伴にて半額、未就学児は無料でのご案内となります'));
  assert.ok(convert(shopOf('be-0304')).notes.includes('閉店時間は予告なく予定時間を短縮する場合がございます'));
  // 後ろの括弧の条件を落とさない
  const shop = shopOf('be-0945');
  shop.sections = [{ ...shop.sections[0], note: '※小学生以下のお客様は室料無料です。(保護者同伴時のみ) ※次の文です。' }];
  assert.deepEqual(plainNotes(shop), ['小学生以下のお客様は室料無料です。(保護者同伴時のみ)']);
  // ほかの表に条件つきの同じ文があれば、条件のあるほうを載せる
  shop.sections = ['※小学生以下は室料無料です。', '※小学生以下は室料無料です。(保護者同伴時のみ)'].map((note) => ({ ...shop.sections[0], note }));
  assert.deepEqual(plainNotes(shop), ['小学生以下は室料無料です。(保護者同伴時のみ)']);
});

test('注記の数・長さの上限を超えて載せない。日付のある文・括弧が閉じない文は載せない', () => {
  const shop = shopOf('be-0945');
  const only = (...notes) => plainNotes({ ...shop, sections: [{ ...shop.sections[0], note: notes.map((one) => `※${one}`).join(' ') }] });
  assert.equal(only('小学生は半額です').length, 1);
  assert.deepEqual(only(`小学生は半額です${'。長い文'.repeat(80)}`), []);
  assert.deepEqual(only('小学生は12/31まで半額です'), []);
  assert.deepEqual(only('小学生は半額です(保護者'), []);
  assert.deepEqual(only(...Array.from({ length: 9 }, (_, i) => `小学生は半額です${i}`)), []);
  assert.deepEqual(plainNotes(shop, 0), []);
});

test('注記だけでは指す先の分からない文（「上記期間以外は…」）は載せない。子どもの条件が後ろに続くなら、文ごと載せない', () => {
  const shop = shopOf('be-0945');
  const notes = (note, other) => plainNotes({ ...shop, sections: [{ ...shop.sections[0], note }, ...(other ? [{ ...shop.sections[0], heading: 'パック料金', time: '3時間パック', title: '', note: other }] : [])] });
  const child = '小学生は室料半額、未就学児は無料です';
  for (const tail of ['上記期間以外は店舗までお問い合わせください。', '上記以外の料金は、店舗までお問い合わせください。']) {
    assert.deepEqual(notes(`※${child}。 ${tail}`), [child]);
    // パックの注記の「実施が無い場合がございます」を、子どもの文につながない
    assert.deepEqual(notes(`※${child}。 ${tail}`, `※${child}。 ${tail} 予約状況に応じて実施が無い場合がございます。`), [child]);
  }
  assert.deepEqual(notes(`※${child}。 上記は保護者同伴時のみです。`), []);
  assert.deepEqual(notes('※小学生は上記料金の半額です。'), []);
});

// ---- 区分を一方の列に限る断り ----

test('「一般のお客様はドリンクバー付のみのご案内となります」の区分は、どの列の金額も出さない', () => {
  const day = (shop) => slotAt(shop, 'OPEN');
  const paid = (row) => new Set(row.tables.flatMap((table) => table.plans.flatMap((plan) => plan.rows.flatMap((line) => (plan.customers ?? table.customers).filter((_, at) => Number.isInteger(line.prices[at]))))));
  assert.deepEqual([...paid(convert(shopOf('be-1471')))].sort(), [...ALL].sort());
  const cases = {
    一般のお客様はドリンクバー付のみのご案内となります: ['一般'],
    会員様はドリンクバー付のみのご案内となります: ['会員', '学生会員'],
    '学生・シニアのお客様はドリンクバー付だけのご利用となります': ['学生会員', '学生', 'シニア'],
    一般の方は1ドリンクオーダー制のみとなります: ['一般'],
  };
  for (const [text, gone] of Object.entries(cases)) {
    for (const change of [(shop) => { day(shop).note += ` ※${text}。`; }, (shop) => { shop.notice += `\n※${text}。`; }]) {
      const left = paid(expectStatus('be-1471', text, change, 'priced'));
      assert.deepEqual([...left].sort(), ALL.filter((who) => !gone.includes(who)).sort(), text);
    }
  }
  // 誰がどの列を使えるか決まらない断りは、店を使わない
  for (const text of ['ドリンクバー付は学生様だけのご案内です', '1ドリンクオーダー制は会員様のみのご案内となります', '一般のお客様は1ドリンク制をご利用いただけません', '会員・一般のお客様はドリンクバー付のみのご案内となります']) {
    expectStatus('be-1471', text, (shop) => { day(shop).note += ` ※${text}。`; }, 'unknown');
  }
  // 区分に飲み物が付くと言うだけの文・子どもの文は、今までどおり
  for (const text of ['(金曜日夜・祝前日夜・土曜・日曜は学生様のみドリンクバー付きになります)', '学生様はドリンクバー付きの料金なので学生のお客様もリーズナブルにお楽しみいただけます', '小学生のみでご利用は学割料金となります']) assert.equal(limitsClass(text), false, text);
});

test('区分・年齢の語と飲み物の条件が一緒に出る文は、読んでよい形でなければ店を使わない', () => {
  const day = (shop) => slotAt(shop, 'OPEN');
  for (const text of ['高校生はドリンクバー付のみとなります', '60歳以上のお客様はドリンクバー付のみとなります', '一般のお客様はドリンクバー付でのご案内となります', '一般のお客様はドリンクバー付が必須となります',
    '非会員の方はドリンクバー付のみとなります', '非会員・一般のお客様はドリンクバー付のみのご案内となります', '大学生・専門学生は飲み放題付となります', 'ビジターの方はドリンクバーをお付けください', '平日限定で一般のお客様はドリンクバー付となります',
    'ドリンクバー付が必須となります', 'ドリンクバー付のみのご案内となります', '学生様はドリンクバー付き料金です']) { // 後ろの 3 つは、1 ドリンクの列と並ぶ店ではどちらの金額か決まらない
    expectStatus('be-1471', text, (shop) => { day(shop).note += ` ※${text}。`; }, 'unknown');
  }
  // 非会員だけに限る断りは、"?" にする区分が表に無い
  assert.equal(limitsClass('非会員のお客様はドリンクバー付のみのご案内となります'), true);
  // 30 分表でない表の注記に書いてあっても同じ。その表だけの断りと、子どもの文は止めない
  const plan = (text) => (shop) => { shop.sections.push({ heading: 'フリータイム料金', time: '昼フリータイム', title: '', note: `※${text}`, header: ['', '全日'], rows: [] }); };
  for (const text of ['一般のお客様はドリンクバー付きのみご利用いただけます', '高校生はドリンクバー付でのご案内となります', 'ドリンクバー付は会員様に限ります']) expectStatus('be-1471', text, plan(text), 'unknown');
  for (const text of ['会員限定、ドリンクバー付', '一般のお客様はワンドリンクオーダー制となります', '学生料金のみドリンクバー付料金となります', '小学生は保護者同伴時に限りドリンクバー料金のみでご利用いただけます']) expectStatus('be-1471', text, plan(text), 'priced');
  // 区分で使える列が変わらないと分かる文・時期の「限定」だけの文
  for (const text of ['学生様以外は1ドリンクオーダー制です', '小中学生は18時まで(1時間ドリンクバー飲み放題付)', 'アルコール飲み放題付きプランは20歳未満の方はご利用になれません']) assert.equal(limitsClass(text), false, text);
  assert.equal(limitsClass('平日限定ドリンクバー付', { twoDrinks: true }), false);
});

test('1 ドリンクとドリンクバーの 2 列の店では、一方に限る言い方・注文を求める言い方を、どこに書いてあっても読まずに通さない', () => {
  const day = (shop) => slotAt(shop, 'OPEN');
  for (const text of ['ドリンクバー付が必須となります', '1ドリンクでのご利用は承っておりません', '当店はドリンクバー制です', 'お客様全員ドリンクバーのご注文をお願いいたします', 'お一人様でのご利用はドリンクバー付となります']) {
    assert.equal(limitsClass(text, { twoDrinks: true }), true, text);
    expectStatus('be-1471', text, (shop) => { day(shop).note += ` ※${text}。`; }, 'unknown');
    expectStatus('be-1471', text, (shop) => { shop.notice += `\n※${text}。`; }, 'unknown');
  }
  // 学生に飲み物が付くと言う文は、お知らせにあっても、2 列のどちらの金額か決まらない
  assert.equal(limitsClass('学生様はドリンクバー付き料金です', { twoDrinks: true }), true);
  assert.equal(limitsClass('学生様はドリンクバー付き料金です'), false);
});
