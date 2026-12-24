// ビッグエコーの「残りの店」の読み方（scripts/v3/bigecho/rest.mjs）。固定の見本だけを読む。実行: node --test tests/v3_bigecho_x.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import { gapsBetween, notedKey, openAsClose, withoutBareHeadings } from '../scripts/v3/bigecho/rest.mjs';

const SHOPS = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/rest_20261224.json', import.meta.url), 'utf8')).shops;
const noonOf = (date) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 3) / 1000;
const shopOf = (id, extra = {}) => ({ ...structuredClone(SHOPS[id]), ...extra });
const convert = (shop) => {
  const row = V.convertShop('be-test', shop, { today: '2026-12-24', precedence: L.DEFAULT_PRECEDENCE });
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str', precedence: L.DEFAULT_PRECEDENCE }), []);
  return row;
};
const stateOf = (row) => (row.status === 'priced' ? 'priced' : row.reason);
// 写しの文を替える（元の文が見本にあることを確かめる）
const edit = (id, change, extra = {}) => {
  const before = JSON.stringify(SHOPS[id]);
  const shop = shopOf(id, extra);
  change(shop);
  assert.notEqual(JSON.stringify(shop), before, `${id}: 見本が変わっていない`);
  return shop;
};
const inNotice = (id, from, to, extra) => edit(id, (shop) => { shop.notice = shop.notice.replace(from, to); }, extra);
const inNotes = (id, from, to, only = () => true) => edit(id, (shop) => {
  shop.sections.forEach((section, i) => { if (only(section, i)) section.note = section.note.replace(from, to); });
});
const tableOn = (row, date, part = 'regular') => (row.status === 'priced' ? V.tableFor(row.schedule[part], date).table : null);
// その日の 30 分の金額。{ '始まり~終わり': [[曜日, 区分, 金額]…] } の代わりに、時間帯・曜日・区分から 1 つを引く
const price = (row, date, from, day, who, part = 'regular') => {
  const index = tableOn(row, date, part);
  if (!Number.isInteger(index)) return null;
  const table = row.tables[index];
  const found = table.plans.filter((plan) => plan.kind === 'unit' && table.bands[plan.band].from === from)
    .flatMap((plan) => plan.rows.filter((line) => line.days.includes(day)).map((line) => line.prices[(plan.customers ?? table.customers).indexOf(who)]));
  return found.length === 1 ? found[0] : found;
};
const eachDay = (from, to) => {
  const out = [];
  for (let day = from; day <= to; day = L.addDays(day, 1)) out.push(day);
  return out;
};
const unpriced = (row, from, to) => eachDay(from, to).every((day) => tableOn(row, day) === null);

test('通常の料金と明記された表は、期間の外の日だけに使う。期間の日は 1 日も金額を出さない', () => {
  const cases = { 'be-0470': ['2026-12-01', '2027-01-11'], 'be-0945': ['2026-12-01', '2027-01-11'], 'be-1437': ['2026-11-27', '2027-01-11'], 'be-0304': ['2026-12-11', '2027-01-03'] };
  for (const [id, [from, to]] of Object.entries(cases)) {
    const row = convert(shopOf(id));
    assert.equal(stateOf(row), 'priced', id);
    assert.ok(unpriced(row, from, to), id);
    assert.ok(Number.isInteger(tableOn(row, L.addDays(to, 1))), id);
  }
  // 公式の表の数字
  assert.equal(price(convert(shopOf('be-0470')), '2027-01-12', 'OPEN', 'tue', '会員'), 280);
  assert.equal(price(convert(shopOf('be-0470')), '2027-01-16', '18:00', 'sat', '一般'), 580);
  // 「1ドリンクオーダー制」と「ドリンクバー付」の 2 つのコース
  assert.deepEqual(price(convert(shopOf('be-0304')), '2027-01-05', '19:00', 'tue', '一般'), [450, 600]);
});

test('通常の表を使う店で、読めないパック・フリータイムの表があれば、載せていないプランがあると書く', () => {
  const NOTE = /^一部のプラン（読み取れなかったフリータイム・パックなど）は掲載していません$/;
  const noted = (shop) => (convert(shop).notes ?? []).some((text) => NOTE.test(text));
  for (const id of ['be-0304', 'be-0470', 'be-1437']) {
    assert.equal(noted(shopOf(id)), true, id);
    // 期間が終わってから取っても同じ
    assert.equal(noted(shopOf(id, { checked_at: noonOf('2027-01-20') })), true, id);
  }
  // パック・フリータイムの表が無い写しには書かない
  const only = edit('be-0470', (shop) => { shop.sections = shop.sections.filter((section) => !/パック|フリータイム/.test(section.heading)); });
  assert.equal(stateOf(convert(only)), 'priced');
  assert.equal(noted(only), false);
});

test('通常の料金と明記の無い表・期間の表かもしれない表が 1 つでもあれば、通常の表に使わない', () => {
  const first = (_, i) => i === 0;
  const outside = (shop, date = '2027-01-12') => tableOn(convert(shop), date);
  assert.equal(outside(inNotes('be-0470', '上記に記載の料金は、通常期の料金です。', '', first)), null, '明記の無い表');
  assert.equal(outside(inNotes('be-0470', '通常期の料金です', '年末年始の料金です', first)), null);
  assert.equal(outside(inNotes('be-0304', '上記期間中は料金が異なりますのでご注意ください。', '', first)), null);
  assert.equal(outside(inNotice('be-1437', '記載の料金とは異なります', '記載の料金となります')), null, '記載の料金が期間の料金');
  assert.equal(outside(inNotice('be-1437', '記載の料金とは異なります', '記載の料金とは異なる場合がございます')), null, '言い切っていない');
  assert.equal(outside(inNotice('be-1437', '11/27（金）～1/11（月）まで', '11/27（金）より')), null, '終わりが無い');
  for (const label of ['年末料金', '【12/19～1/3】', '特別期間']) {
    assert.equal(outside(edit('be-1437', (shop) => { shop.sections[0].time += label; })), null, label);
  }
});

test('明記の期間が延びれば不明の日も延びる。期間の後の別の告知の日も金額を出さない', () => {
  const longer = convert(inNotice('be-1437', '1/11（月）まで', '1/17（日）まで'));
  assert.ok(unpriced(longer, '2026-11-27', '2027-01-17'));
  assert.ok(Number.isInteger(tableOn(longer, '2027-01-18')));
  const more = convert(edit('be-1437', (shop) => { shop.notice += '\n1/23(土)は特別料金となります。'; }));
  assert.equal(tableOn(more, '2027-01-23'), null);
  // 注記とお知らせの期間が違う店は、広いほうの日まで不明
  const wider = convert(inNotes('be-0304', /2027年1月3日/g, '2027年1月8日'));
  assert.equal(tableOn(wider, '2027-01-08'), null);
});

test('問い合わせ: 確かめた日の料金を店舗に聞くよう書いてある店だけ contact_only', () => {
  for (const id of ['be-0804', 'be-1007', 'be-1097']) assert.equal(stateOf(convert(shopOf(id))), 'contact_only', id);
  assert.match(convert(shopOf('be-0804')).detail, /2026-12-21〜2027-01-11/);
  const not = (shop, why) => assert.notEqual(stateOf(convert(shop)), 'contact_only', why);
  not(inNotice('be-1007', '特別料金は店舗までお問合せをお願い致します。', ''), '問い合わせの文が無い');
  not(inNotice('be-1007', '特別料金は店舗までお問合せをお願い致します。', '特別料金は下記の表をご確認ください。'), '表を案内');
  not(edit('be-1007', (shop) => { shop.sections[0].title += ' 12/19～1/3'; }), '日付のある表がある');
  not(shopOf('be-0804', { checked_at: noonOf('2026-12-20') }), '記載の料金の日のうち');
  not(inNotice('be-0804', '12/21(月)以降', '12/23(水)以降'), '記載の料金の日とつながらない');
  not(inNotice('be-0804', '料金が異なりますので店舗までお問合せください', '料金が異なります'), '問い合わせの文が無い');
  // 30 分表の全部に「表示の料金は通常時の料金」とある店は、期間 12/1〜1/3 の外だけ通常の表（中は "?"）。1 つでも明記が無い・期間が食い違えば使わない
  const normal = convert(shopOf('be-0768'));
  assert.equal(stateOf(normal), 'priced');
  assert.deepEqual(['2026-11-30', '2026-12-01', '2026-12-28', '2027-01-03', '2027-01-04'].map((day) => Number.isInteger(tableOn(normal, day))), [true, false, false, false, true]);
  assert.ok(normal.notes.some((text) => /^一部のプラン/.test(text)), '明記の無い学生限定のパックは載せない');
  for (const shop of [inNotes('be-0768', '表示の料金は通常時の料金となっております', '', (_, i) => i === 1), inNotice('be-0768', '2027/1/3', '2027/1/6')]) assert.notEqual(stateOf(convert(shop)), 'priced');
});

test('日を決められない告知があっても、書いてある日だけの表は使う。通常の表は使わず、文が読めなければ店ごと不明', () => {
  const row = convert(shopOf('be-1177'));
  assert.equal(row.schedule.regular.base, '?');
  // 公式の表: 昼【特別料金①】12/11～1/3 会員 290 円、夜【特別料金①】12/21～24・12/31～1/3 690 円・【特別料金②】12/25～30 770 円
  for (const [date, night] of [['2026-12-24', 690], ['2026-12-25', 770], ['2026-12-30', 770], ['2026-12-31', 690], ['2027-01-03', 690]]) {
    assert.equal(price(row, date, '17:00', 'thu', '会員'), night, date);
    assert.equal(price(row, date, '09:00', 'thu', '会員'), 290, date);
  }
  assert.ok(unpriced(row, '2027-01-04', '2027-03-31'));
  // 夜の表が無い日（12/1～12/3）は、夜を不明にする
  assert.equal(price(row, '2026-12-02', '18:00', 'wed', '会員'), '?');
  // 夜の表が 1 つ欠けた写しは、その日の夜を昼の表や別の日の表で埋めない
  const lost = convert(edit('be-1177', (shop) => { shop.sections = shop.sections.filter((section) => !/特別料金②/.test(section.time)); }));
  assert.equal(price(lost, '2026-12-26', '17:00', 'sat', '会員'), '?');
  for (const text of ['年末は室料が変わります。', '混雑日は別料金となります。']) {
    assert.equal(stateOf(convert(edit('be-1177', (shop) => { shop.notice += `\n${text}`; }))), 'period_undatable', text);
  }
  assert.equal(tableOn(convert(edit('be-1177', (shop) => { shop.notice += '\n12/26は1.2倍となります。'; })), '2026-12-26'), null);
  // 日付つきの表の無い店は、今までどおり
  const plain = convert(edit('be-1437', (shop) => { shop.notice += '\n年末年始は特別料金となります。'; }));
  assert.equal(plain.status === 'priced' ? tableOn(plain, '2026-12-28') : null, null);
});

test('昼と夜の表の間が空いた日は、空いた時間だけを不明にする。日によって時間帯が違う店は使わない', () => {
  const row = convert(shopOf('be-1216'));
  // 公式の表: 昼 OPEN~18:00、夜 19:00~CLOSE。12/20～24 は会員 400・800 円、12/25～31 は 400・950 円、1/1～3 は 370・700 円
  for (const [date, day, night] of [['2026-12-24', 400, 800], ['2026-12-25', 400, 950], ['2026-12-31', 400, 950], ['2027-01-01', 370, 700]]) {
    assert.deepEqual([price(row, date, 'OPEN', 'thu', '会員'), price(row, date, '18:00', 'thu', '会員'), price(row, date, '19:00', 'thu', '会員')], [day, '?', night], date);
  }
  assert.ok(unpriced(row, '2027-01-04', '2027-01-31'));
  // 1 つの夜の表だけ時刻が違う（誤記かもしれない）
  const odd = convert(edit('be-1216', (shop) => {
    const night = shop.sections.find((section) => /夜30分料金/.test(section.time) && /12月20日/.test(section.time));
    night.time = night.time.replace('19:00', '23:00');
  }));
  assert.ok(odd.status !== 'priced' || unpriced(odd, '2026-12-20', '2026-12-24'));
  // be-0670 の 12/1～3（夜だけ 23:00 から。ほかの日は 18:00 から）は、これまでどおり使わない
  const other = convert(shopOf('be-0670'));
  assert.equal(stateOf(other), 'priced');
  assert.ok(unpriced(other, '2026-12-01', '2026-12-03'));
  const column = (hours, drink = '1ドリンク別') => ({ hours, drinks: { drink } });
  const pair = [column('開店～18:00'), column('19:00～閉店')];
  assert.equal(gapsBetween(pair, pair), true);
  for (const list of [[column('開店～18:00')], [column('開店～19:00'), column('18:00～閉店')], [column('開店～18:00'), column('18:00～閉店')], [column('開店～18:00'), column('19:00～24:00')]]) {
    assert.equal(gapsBetween(list, list), false, JSON.stringify(list));
  }
  // 片方の飲み物の表だけが欠けている日
  const half = [...pair, column('開店～18:00', 'ドリンクバー付')];
  assert.equal(gapsBetween(half, half), false);
});

test('「18:00～OPEN」（開店まで）は閉店までと読む。始まりの OPEN・ほかの語は変えない', () => {
  assert.equal(openAsClose('18:00～OPEN'), '18:00～CLOSE');
  assert.equal(openAsClose('夜 18：00~OPEN 30分'), '夜 18：00~CLOSE 30分');
  for (const text of ['OPEN～18:00', '18:00～CLOSE', '18:00～OPENING', '18:00～OPEN～20:00', '']) assert.equal(openAsClose(text), text);
  // be-1393: 「※土・日・祝は8時からの料金となります。」が営業時間の欄（土日祝は 8 時から）と合うので、日付つきの表の日だけ金額が出る
  assert.equal(stateOf(convert(shopOf('be-1393'))), 'priced');
  assert.ok(unpriced(convert(edit('be-1393', (shop) => { for (const section of shop.sections) section.note = section.note.replace('8時', '7時'); })), '2026-11-20', '2027-03-31'), '営業時間と合わない');
});

test('料金の見出しだけの店: 取得が「見出しの下に何も無い」と記録した店だけ、見出しを数字なしと読む', () => {
  for (const id of ['be-0667', 'be-1443']) {
    const state = (extra) => stateOf(convert(shopOf(id, extra)));
    assert.equal(state({}), 'period_no_table', '欄の無い記録は今までどおり');
    assert.equal(state({ price_extra: [] }), 'contact_only');
    assert.equal(state({ price_extra: [{ kind: 'link', text: '友だち追加', url: 'https://lin.ee/abc' }] }), 'contact_only');
    for (const item of [{ kind: 'image', text: '', url: '/a.png' }, { kind: 'table', text: '30分 300円', url: '' }, { kind: 'embed', text: '', url: '' },
      { kind: 'link', text: '料金はこちら', url: 'https://big-echo.jp/a' }, { kind: 'link', text: '', url: 'https://example.test/?u=https://lin.ee/' }, null]) {
      assert.equal(state({ price_extra: [item] }), 'period_no_table', JSON.stringify(item));
    }
    for (const value of [null, {}, 'x']) assert.equal(state({ price_extra: value }), 'period_no_table');
  }
  // 金額のある見出し・告知の見出しは外さない
  const shop = { sections: [], price_extra: [], price_notes: ['30分単位料金表', '30分 300円', '12/1～1/5は特別料金となります。'] };
  assert.deepEqual(withoutBareHeadings(shop).price_notes, shop.price_notes.slice(1));
});

test('日付が注記にしか無い表: 最初に見た日の記録があれば年を決めて読む。古い記録・使えない値では読まない', () => {
  const since = (value) => {
    const shop = shopOf('be-0669');
    shop.noted_since = Object.fromEntries(shop.sections.map((section) => [notedKey(section, V.datedSectionKey(section)), value]));
    return convert(shop);
  };
  assert.notEqual(stateOf(convert(shopOf('be-0669'))), 'priced');
  assert.equal(stateOf(since(noonOf('2026-12-12'))), 'priced');
  for (const value of [noonOf('2025-12-12'), noonOf('2027-01-10'), 0, -1, '1797000000', null]) assert.notEqual(stateOf(since(value)), 'priced', String(value));
  // 鍵は取得（update_chain_prices.py の noted_key）と同じ値。tests/test_bigecho_extra.py が同じ値を確かめる
  const section = { heading: '30分料金', time: '昼', title: '', header: ['', '全日'], rows: [['会員', '300円']], note: '12/12～12/22は上記料金となります。' };
  assert.equal(notedKey(section, V.datedSectionKey(section)), 'cd1d4d26594c2469');
});

const NORMAL_SHOPS = ['be-0304', 'be-0470', 'be-0945', 'be-1437', 'be-1438'];
const ASK_SHOPS = ['be-0804', 'be-1007', 'be-1097', 'be-1377', 'be-1436'];
const says = (id, text) => edit(id, (shop) => { shop.notice += `\n${text}`; });
const noteAdds = (id, text) => edit(id, (shop) => { shop.sections[0].note += ` ※${text}`; });

test('通常の表: 表が期間の料金かもしれない文・見出しが 1 つでも足されたら使わない', () => {
  for (const id of NORMAL_SHOPS) {
    for (const date of ['2027-01-13', '2027-01-16', '2027-02-03']) assert.ok(Number.isInteger(tableOn(convert(shopOf(id)), date)), `${id} ${date}`);
    const unusable = (shop, why) => assert.ok(unpriced(convert(shop), '2027-01-04', '2027-02-10'), `${id}: ${why}`);
    for (const text of ['下記の料金表は年末年始料金に更新しました。', '下記の料金表は年末年始料金です。', '下記の料金表には冬季特別料金を記載しております。', '表示の料金は12月の料金です。',
      '年末年始バージョンです。', 'ただいま冬の価格です。']) unusable(says(id, text), text);
    for (const text of ['上記は特別料金です。', '年末年始特別料金です。', '特別料金の価格となります。', '12/19～1/3は上記料金となります。', '上記は冬季の価格']) unusable(noteAdds(id, text), text);
    unusable(edit(id, (shop) => { shop.price_notes.push('年末年始料金表'); }), '料金欄の見出し');
    for (const label of ['クリスマス', '冬休み', '元旦', 'GW', '12月', '1月', '12.19-1.3']) unusable(edit(id, (shop) => { shop.sections[0].time += ` ${label}`; }), label);
    unusable(edit(id, (shop) => { shop.sections[0].rows[0][0] += '（年末年始）'; }), '行の名前');
    // 料金に触れない文が足されても変わらない。同じ告知が 2 回あっても同じ
    assert.ok(Number.isInteger(tableOn(convert(says(id, '最新機種を導入！')), '2027-01-13')), id);
    assert.ok(Number.isInteger(tableOn(convert(says(id, SHOPS[id].notice)), '2027-01-13')), id);
  }
  // 2 回の告知の期間が違えば使わない
  const twice = edit('be-1437', (shop) => { shop.notice += `\n${shop.notice.replace('1/11（月）', '1/6（水）')}`; });
  assert.ok(unpriced(convert(twice), '2027-01-04', '2027-02-10'));
});

test('問い合わせ: 期間の金額・別の案内先・通常料金の日がどこかに書いてあれば contact_only にしない', () => {
  for (const id of ASK_SHOPS) {
    assert.equal(stateOf(convert(shopOf(id))), 'contact_only', id);
    assert.equal(stateOf(convert(says(id, SHOPS[id].notice))), 'contact_only', `${id}: 同じ告知が 2 回`);
    const not = (shop, why) => assert.notEqual(stateOf(convert(shop)), 'contact_only', `${id}: ${why}`);
    for (const text of ['12/31(木)は30分800円です。', '特別料金：会員30分800円、一般30分1,000円', '12/26～1/3 昼：30分500円／夜：30分980円', '12/31 会員800 一般1000',
      '下記の表は特別料金です。', '記載の料金は特別料金です。', '12/28(月)～12/30(水)は通常料金です。', '特別料金の詳細はこちらのページをご覧ください。']) not(says(id, text), text);
    for (const text of ['12/19～1/3は上記料金となります。', '特別料金の価格となります。', '上記は年末年始特別料金の価格です', '12/31は800円']) not(noteAdds(id, text), text);
    not(edit(id, (shop) => { shop.sections[0].time += ' クリスマス'; }), '時期の見出し');
  }
  // 「下記の期間・時間帯は通常料金です」: 12/18 まで。前の晩を含めて過ぎてからだけ
  const on = (date) => stateOf(convert(shopOf('be-1436', { checked_at: noonOf(date) })));
  assert.deepEqual(['2026-12-01', '2026-12-14', '2026-12-18', '2026-12-19'].map(on).filter((state) => state === 'contact_only'), []);
  assert.equal(on('2026-12-20'), 'contact_only');
  assert.notEqual(stateOf(convert(inNotice('be-1436', '12月18日（金）', '12月30日（水）'))), 'contact_only');
  assert.notEqual(stateOf(convert(inNotice('be-1436', '・2026年11月30日（月）～12月18日（金）の\n', ''))), 'contact_only', '通常料金の日付が無い');
  assert.notEqual(stateOf(convert(inNotes('be-1007', '2027年1月3日', '2027年1月5日', (_, i) => i === 0))), 'contact_only', '注記の期間が違う');
});

test('フリータイム: 公式の利用できる時間が時間帯と違う表は出さない（「ご入室～最大5時間」を閉店までと読まない）', () => {
  const free = (shop) => {
    const row = convert(shop);
    assert.equal(stateOf(row), 'priced');
    return [...new Set(row.tables.flatMap((table) => table.plans).filter((plan) => plan.kind !== 'unit').map((plan) => `${plan.window.from}~${plan.window.to} ${plan.drink}`))];
  };
  const NOTE = /^一部のプラン/;
  // be-0945: 週末は「ご入室～最大5時間」、昼は「ご入室～21時まで」「19時まで」。be-1438: 昼は注記に「平日はご入室から22時まで、週末は…20時まで」
  assert.deepEqual(free(shopOf('be-0945')), []);
  assert.deepEqual(free(shopOf('be-1438')), ['18:00~CLOSE 1ドリンク別', '18:00~CLOSE ドリンクバー付']);
  for (const id of ['be-0945', 'be-1438']) {
    assert.ok(convert(shopOf(id)).notes.some((text) => NOTE.test(text)), id);
    // 期間が終わってから取った（今までの経路の）ときも同じ
    assert.deepEqual(free(shopOf(id, { checked_at: noonOf('2027-02-10') })), free(shopOf(id)), id);
  }
  // 時間帯と同じ時刻が書いてある表・何も書いていない表は使う
  assert.equal(free(shopOf('be-1437')).length, 4);
  const header = (text) => edit('be-1437', (shop) => { shop.sections[11].header[2] += text; });
  assert.equal(free(header('【ご入室～閉店まで】')).length, 4);
  for (const text of ['【ご入室～最大5時間】', '【ご入室～翌3時まで】', '【22時～閉店まで】', '【ご入室から6時間】']) assert.equal(free(header(text)).length, 3, text);
  const night = (text) => edit('be-1437', (shop) => { shop.sections[11].note += ` ●${text}`; });
  for (const text of ['金曜は24時からとなります。', '日・祝日のみ翌3時までのご案内となります。']) assert.equal(free(night(text)).length, 3, text);
  assert.equal(free(night('朝7時までに先会計をいただきます。')).length, 4);
});
