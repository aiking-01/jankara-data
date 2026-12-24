// ビッグエコーの、日付の無い文の「読んでよい文」（scripts/v3/bigecho/reading.mjs）と、見出しの書き方の揺れ（labels.mjs）。
// 固定の見本だけを読む。実行: node --test tests/v3_bigecho_y.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import { doubtsTable, readsLabel, readsUndated } from '../scripts/v3/bigecho/reading.mjs';
import { classesIn, isPlanTable, readsRegular } from '../scripts/v3/bigecho/regular.mjs';
import { restatesHours, withoutLongPlanSpans } from '../scripts/v3/bigecho/labels.mjs';

const SHOPS = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/reading_20261224.json', import.meta.url), 'utf8')).shops;
const shopOf = (id) => structuredClone(SHOPS[id]);
const convert = (shop) => {
  const row = V.convertShop('be-test', shop, { today: '2026-12-24', precedence: L.DEFAULT_PRECEDENCE });
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str', precedence: L.DEFAULT_PRECEDENCE }), []);
  return row;
};
const stateOf = (row) => (row.status === 'priced' ? 'priced' : row.reason);
const isSlot = (section) => /30分/.test(`${section.heading} ${section.time} ${section.title}`.normalize('NFKC'));
// 写しの文を替える（見本が本当に変わったことを確かめる）
const edit = (id, change) => {
  const shop = shopOf(id);
  change(shop);
  assert.notDeepEqual(shop, SHOPS[id], `${id}: 見本が変わっていない`);
  return shop;
};
const inNotice = (id, text) => edit(id, (shop) => { shop.notice = `${shop.notice}\n${text}`; });
const inNote = (id, text) => edit(id, (shop) => { const slot = shop.sections.find(isSlot); slot.note = `${slot.note} ※${text}`; });
const swap = (id, from, to) => edit(id, (shop) => {
  for (const section of shop.sections.filter(isSlot)) for (const key of ['time', 'title', 'note']) section[key] = section[key].replace(from, to);
  for (const section of shop.sections.filter(isSlot)) section.header = section.header.map((label) => label.replace(from, to));
});
const tableOn = (row, date, part = 'regular') => (row.status === 'priced' ? V.tableFor(row.schedule[part], date).table : null);
const price = (row, date, from, who, day = 'mon', part = 'regular') => {
  const index = tableOn(row, date, part);
  if (!Number.isInteger(index)) return null;
  const table = row.tables[index];
  const found = table.plans.filter((plan) => plan.kind === 'unit' && table.bands[plan.band].from === from)
    .flatMap((plan) => plan.rows.filter((line) => line.days.includes(day)).map((line) => line.prices[(plan.customers ?? table.customers).indexOf(who)]));
  return found.length === 1 ? found[0] : found;
};
const pricedDays = (row, from = '2026-11-20', to = '2027-03-31') => {
  const out = [];
  for (let day = from; day <= to; day = L.addDays(day, 1)) if (Number.isInteger(tableOn(row, day))) out.push(day);
  return out;
};
const DATED = ['be-0534', 'be-0687', 'be-1104', 'be-1177', 'be-1294', 'be-1330', 'be-1343', 'be-1393'];
const NORMAL = ['be-0411', 'be-1172'];

// 表が今の料金でないかもしれない・区分や曜日の扱いが変わると言う文
const DOUBTS = [
  '下記の料金表は昨年のものです', '料金表は現在更新中です', '現在、料金の改定を予定しています', 'この内容は2027年1月までのものです', 'シニアの設定は終了しました',
  '成人式の日は休日扱いとなります', '表の金額は旧料金です', '掲載内容に誤りがありました', '年明けの料金は未定です', '上記は一例です', '上記の料金は1時間あたりの料金です',
  '料金は店頭の表が優先されます', '只今ページを作り直しております', '金曜日は週末に含まれます', '当店の昼の部は17時までです', '最新の料金はお電話でご確認ください',
  '料金表の内容は12月20日で終了しました', '学生の設定は12/20をもって終了しました',
];

test('見本の店は、日付つきの表・通常期の表で金額が出る（下の「文を足すと出さない」試験の土台）', () => {
  for (const id of [...DATED, ...NORMAL]) assert.equal(stateOf(convert(shopOf(id))), 'priced', id);
});

test('表・区分・曜日の扱いを疑わせる文を足すと、お知らせでも注記でも、1 日も金額を出さない', () => {
  for (const id of [...DATED, ...NORMAL]) {
    for (const text of DOUBTS) {
      for (const put of [inNotice, inNote]) assert.deepEqual(pricedDays(convert(put(id, text))), [], `${id} ${put.name} ${text}`);
    }
  }
});

test('知らない文（一覧に無い言い方）も、日付つきの表では読まない。宣伝・設備・あいさつは読む', () => {
  for (const text of ['おひとり様は別のものです', '混み合う日は別の表でご案内します', '本日より新体系です', '二階の受付で申し受けます']) {
    assert.equal(readsUndated(text), false, text);
    assert.equal(stateOf(convert(inNotice('be-0534', text))), 'period_no_table', text);
  }
  for (const text of ['ご来店お待ちしております', 'LIVE DAM WAO!導入しました', '持ち込みOKの店舗です', '税込価格です', '上記は全て税込価格表記です']) {
    assert.equal(readsUndated(text), true, text);
    assert.deepEqual(convert(inNotice('be-0534', text)).schedule, convert(shopOf('be-0534')).schedule, text);
  }
});

test('決まった語だけの文でも、区分・単位・人数の意味が変わる形は読まない', () => {
  for (const text of ['会員料金は半額です', 'シニアは対象外となります', '学割は対象外です', '一般は会員料金です', '全てのお客様は一般料金となります', '料金は1時間あたりの料金です', '3名以上の料金です',
    '飲み放題込みの料金です', '大人料金です', '学生料金は一般料金と同一となります', '学生・シニア料金はございません', '料金は税別です', '室料は追加+100円となります', '料金体系が新しくなりました']) {
    for (const id of ['be-0534', 'be-0411']) for (const put of [inNotice, inNote]) assert.deepEqual(pricedDays(convert(put(id, text))), [], `${id} ${put.name} ${text}`);
  }
  for (const text of ['小学生のお客様は室料半額、小学生未満のお客様は室料無料でのご案内となります', '学割・シニア料金は会員様料金となります', 'ドリンクバーは+100円でご利用いただけます']) {
    assert.equal(readsUndated(text), true, text);
  }
});

test('曜日の扱いを変える文に日付があれば、その日だけ使わない', () => {
  const before = pricedDays(convert(shopOf('be-0534')));
  assert.ok(before.includes('2026-12-26'));
  assert.deepEqual(pricedDays(convert(inNotice('be-0534', '12/26(土)はイベント開催のため休日扱いとなります'))), before.filter((day) => day !== '2026-12-26'));
});

test('時期の名前のある文の確認（doubtsTable）: 疑わせる言い方を止め、受付の終わり・なくなり次第終了・取り扱いは疑いにしない', () => {
  for (const text of ['受付は22時で終了いたします', '景品はなくなり次第終了となります', '今後ともよろしくお願いいたします', 'お客様のご予定に合わせてご利用ください']) assert.equal(doubtsTable(text), false, text);
  for (const text of ['平日の料金は見直しました', '学割は廃止しました', 'この表は参考です']) assert.equal(doubtsTable(text), true, text);
});

test('見出しの「昨年の料金」「旧料金」「改定前」は読まない', () => {
  for (const text of ['年末料金①', '18:00～翌5:00', '1ドリンクオーダー制', '月〜木・祝前日']) assert.equal(readsLabel(text), true, text);
  for (const text of ['昨年の年末料金', '旧料金', '改定前', '参考料金']) {
    assert.equal(readsLabel(text), false, text);
    assert.notEqual(stateOf(convert(edit('be-0534', (shop) => { const slot = shop.sections.find(isSlot); slot.title = `${slot.title} ${text}`; }))), 'priced', text);
  }
});

test('月の無い「21日～23日」は、お知らせの料金の期間で月が 1 つに決まるときだけ読む', () => {
  const row = convert(shopOf('be-1104'));
  assert.deepEqual([pricedDays(row)[0], pricedDays(row).at(-1), pricedDays(row).length], ['2026-12-21', '2026-12-31', 11]);
  assert.deepEqual(['2026-12-23', '2026-12-24'].map((day) => [price(row, day, 'OPEN', '会員'), price(row, day, '18:00', '一般')]), [[420, 740], [440, 760]]);
  // 期間が延びて 1 月にも 21〜23 日がある・期間に入らない・期間が 2 つある・期間が無い
  for (const change of [(text) => text.replace('1/3(日)', '1/31(日)'), (text) => text.replace('11/27(金)', '12/25(金)'), (text) => `${text}\n12/1(火)～12/10(木)は一部料金を変更しております。`, () => '']) {
    assert.notEqual(stateOf(convert(edit('be-1104', (shop) => { shop.notice = change(shop.notice.normalize('NFKC').replace(/~/g, '～')); }))), 'priced', String(change));
  }
});

test('時間帯の欄の日付の書き誤り（12/25～112/31・12/19～1//11）は、列見出しの日付が全部読めて期間の中のときだけ外す', () => {
  const row = convert(shopOf('be-1004'));
  assert.deepEqual([price(row, '2026-12-24', 'OPEN', '会員'), price(row, '2026-12-24', '18:00', '会員'), price(row, '2026-12-25', 'OPEN', '会員')], [450, 800, 520]);
  // 夜の表には 12/25〜の列が無いので、その日の夜は不明のまま
  assert.equal(price(row, '2026-12-25', '18:00', '会員'), '?');
  const other = convert(shopOf('be-1313'));
  assert.deepEqual(['2026-12-15', '2026-12-20', '2026-12-21', '2027-01-11'].map((day) => price(other, day, 'OPEN', '会員')), [210, 460, 430, 460]);
  for (const day of ['2026-12-18', '2027-01-12']) assert.equal(Number.isInteger(tableOn(other, day)), false, day);
  // 時間帯の欄の読める日付が列見出し（12/18～12/24）と食い違う・始まりの日も書き誤りなら、書き誤りを外さない
  for (const [id, to] of [['be-1004', '【12/25～112/31】'], ['be-1004', '【1/1～1//3】'], ['be-1313', '1/4～1//11']]) {
    const bad = edit(id, (shop) => { for (const section of shop.sections) section.time = section.time.normalize('NFKC').replace(/【[^】]*112\/31】|12\/19[^ ]1\/\/11/, to); });
    const row = convert(bad);
    for (const day of ['2026-12-20', '2026-12-24']) assert.equal(Number.isInteger(price(row, day, id === 'be-1004' ? '18:00' : 'OPEN', '会員')), false, `${id} ${to} ${day}`);
  }
  // 列見出しに日付が無い・期間の外なら、書き誤りの表は読まない
  const night = (label) => edit('be-1004', (shop) => { shop.sections.filter((section) => /112\/31/.test(section.time.normalize('NFKC')))[0].header = ['', label]; });
  for (const label of ['全日', '1/18～1/24']) assert.equal(Number.isInteger(price(convert(night(label)), '2026-12-24', '18:00', '会員')), false, label);
});

test('「(12/23～1/5は金・土・日料金です)」は、その期間のその列だけ。ほかの日とほかの列は使わない', () => {
  const row = convert(shopOf('be-1343'));
  assert.deepEqual([pricedDays(row)[0], pricedDays(row).at(-1), pricedDays(row).length], ['2026-12-23', '2027-01-05', 14]);
  assert.deepEqual([price(row, '2026-12-23', 'OPEN', '一般'), price(row, '2026-12-23', '18:00', '一般')], [450, 630]);
  // 書いた曜日が列の曜日と違えば読まない
  assert.notEqual(stateOf(convert(swap('be-1343', /は金・土・日料金です/, 'は月～木料金です'))), 'priced');
});

test('「土・日・祝は8時からの料金となります」は、営業時間と合うときだけ読む', () => {
  assert.equal(price(convert(shopOf('be-1393')), '2026-12-26', 'OPEN', '一般'), 650);
  for (const [from, to] of [['土・日・祝は8時から', '土・日・祝は12時から'], ['金・土・日・祝は8時まで', '金・土・日・祝は2時まで']]) {
    const row = convert(swap('be-1393', from, to));
    assert.equal(stateOf(row), 'period_no_table', to);
  }
  const week = { 土: [480, 1920], 日: [480, 1740], 日祝: [480, 1740] };
  assert.equal(restatesHours('土・日・祝は8時からの料金となります', { time: 'OPEN～18:00' }, week), true);
  assert.equal(restatesHours('土・日・祝は8時からの料金となります', { time: '10:00～18:00' }, week), false);
  assert.equal(restatesHours('土・日・祝は17時までの料金となります', { time: 'OPEN～18:00' }, week), false);
  assert.equal(restatesHours('土・日・祝は8時からの料金となります', { time: 'OPEN～18:00' }, null), false);
});

test('「お昼の時間利用料金は通常平日と同額となります」は、2 つの表の金額が同じときだけ読む', () => {
  const row = convert(shopOf('be-1294'));
  assert.deepEqual(['2026-12-04', '2026-12-05', '2026-12-18', '2027-01-10', '2027-01-11'].map((day) => price(row, day, '18:00', '会員')), [450, 480, 500, 500, 480]);
  const differs = edit('be-1294', (shop) => { const table = shop.sections.filter(isSlot)[0]; table.rows[2][1] = '120円'; });
  assert.notEqual(stateOf(convert(differs)), 'priced');
});

test('始まりを早める開店の文・生年月日の文は金額を変えない。終わりを早める文は、その日の閉店後の金額を出さない', () => {
  const row = convert(shopOf('be-1330'));
  assert.deepEqual([price(row, '2026-12-22', 'OPEN', '会員'), price(row, '2026-12-26', 'OPEN', '会員')], [400, 450]);
  const later = convert(edit('be-1330', (shop) => { shop.notice = shop.notice.replace('1時間前倒しの9時ＯＰＥＮ', '2時間遅らせて12時ＯＰＥＮ'); }));
  assert.notDeepEqual(price(later, '2026-12-26', 'OPEN', '会員'), 450);
});

test('パックの注記の書き誤り（12/11～11/3）で期間を延ばさない。金額の出る日と金額は変わらない（be-1177）', () => {
  const row = convert(shopOf('be-1177'));
  assert.equal(row.schedule.regular.periods.at(-1).to, '2027-01-03');
  assert.equal(row.schedule.regular.base, '?');
  assert.ok(!JSON.stringify(row).includes('2027-11-03'));
  assert.deepEqual([pricedDays(row)[0], pricedDays(row).at(-1), pricedDays(row).length], ['2026-12-01', '2027-01-03', 34]);
  // 正しく書いた写しと同じ行になる
  assert.deepEqual(row.schedule, convert(edit('be-1177', (shop) => { for (const section of shop.sections) section.note = section.note.replace(/11[/／]3は/, '1/3は'); })).schedule);
  // 30 分の表の書き誤りは直さない・年のある範囲と短い範囲は外さない
  assert.equal(withoutLongPlanSpans({ sections: [{ heading: '30分料金', time: '', title: '', note: '12/11～11/3は上記料金となります' }] }), null);
  const pack = (note) => withoutLongPlanSpans({ sections: [{ heading: 'フリータイム', time: '', title: '', note }] });
  assert.equal(pack('2026年12/11～2027年11/3は上記料金となります'), null);
  assert.equal(pack('12/11～1/3は上記料金となります'), null);
  assert.equal(pack('12/11～11/3は上記料金となります').sections[0].note, 'は上記料金となります');
});

test('通常期の料金と明記した表は、料金を店舗に聞く期間が終わった後の日だけに使う（be-1172）', () => {
  const row = convert(shopOf('be-1172'));
  assert.deepEqual(pricedDays(row, '2026-12-01', '2027-01-11'), []);
  assert.equal(price(row, '2027-01-12', 'OPEN', '会員', 'tue'), 250);
  assert.equal(price(row, '2027-01-16', '18:00', '一般', 'sat'), 540);
  // 表の注記の期間がお知らせより長ければ、長いほうの終わりまで出さない
  const longer = convert(edit('be-1172', (shop) => { for (const section of shop.sections) section.note = section.note.replace('1月11日(月)', '1月31日(日)'); }));
  assert.deepEqual(pricedDays(longer, '2026-12-01', '2027-01-31'), []);
  // 明記の無い表がある・曜日が矛盾する・知らない文がある
  const bad = [
    edit('be-1172', (shop) => { shop.sections[0].note = shop.sections[0].note.replace('◆上記に記載の料金は、通常期の料金です。', ''); }),
    edit('be-1172', (shop) => { for (const section of shop.sections) section.title = section.title.replace('※土・日・祝日は未実施', '※金・土・日・祝日は未実施'); }),
    inNotice('be-1172', '1月12日以降の料金は店舗までお問い合わせください'),
  ];
  bad.forEach((shop, i) => assert.deepEqual(pricedDays(convert(shop)), [], `写し ${i}`));
  // 「※金・土・祝日は未実施」と「日・祝日」の列が食い違う店は、今までどおり金額を出さない
  assert.equal(stateOf(convert(shopOf('be-0519'))), 'contact_only');
});

// ---- 通常の表を使う店（期間の外で取った表・期間の中で取った「通常期」と明記した表）も、日付つきの表と同じ決まりで文を読む ----
const NOON = (date) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 3) / 1000;
const EXTRA = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/sentences_20261224.json', import.meta.url), 'utf8')).shops;
const source = (id) => structuredClone(SHOPS[id] ?? EXTRA[id]);
const after = (id) => ({ ...source(id), checked_at: NOON('2027-01-13'), content_at: NOON('2027-01-13') });
const say = { notice: (shop, text) => ({ ...shop, notice: `${shop.notice}\n${text}` }), note: (shop, text) => { const copy = structuredClone(shop); const slot = copy.sections.find(isSlot); slot.note = `${slot.note} ※${text}`; return copy; } };
const REGULAR = ['be-0411', 'be-1116', 'be-1172'];
// その店の 1 日ごとの表（同じ日に同じ金額かを比べる）
const daily = (row, from, to) => pricedDays(row, from, to).map((day) => [day, row.tables[tableOn(row, day)].plans.filter((plan) => plan.kind === 'unit').map((plan) => plan.rows)]);

test('期間の後に取った通常の表: 平日・週末・特別・別料金・値上げ・加算・税抜・休業・条件つきの料金の、日付の無い知らない文では 1 日も金額を出さない', () => {
  for (const id of REGULAR) {
    assert.ok(pricedDays(convert(after(id)), '2027-01-13', '2027-02-28').length > 40, id);
    for (const text of ['当面の間、週末料金でのご案内となります', '平日も週末料金でのご案内です', '当店は全日週末料金です', '祝前日は週末料金となります', '日曜日は平日料金です', '記載の料金とは異なります', '料金が変更になりました',
      '料金を値上げいたしました', '料金体系を変更しました', '別途サービス料10%を頂戴いたします', '20時以降は別料金となります', 'シニア料金はなくなりました', '只今特別料金でご案内中です', '全日特別料金でのご案内です', '土日は特別料金となります',
      '現在は冬季料金です', '土日祝は+50円です', '週末は+100円', '金曜は土日料金となります', '料金は1室の料金です', '学割は18時までとなります', 'シニア料金は平日のみです', '深夜料金10%加算', '臨時休業中です', '当店は閉店いたしました', '税抜価格です',
      // 一覧に無い言い方
      '水曜はお得な日です', '料金は受付にてお伝えします', '二階の受付で申し受けます', '学生の方は別の表でご案内します']) {
      for (const [where, put] of Object.entries(say)) assert.deepEqual(pricedDays(convert(put(after(id), text)), '2027-01-13'), [], `${id} ${where} ${text}`);
    }
  }
});

test('決まった語だけでも、料金の条件（クーポン・割引・時間・団体）を言う文と、部屋に入れない・別に払う金額の文は読まない', () => {
  for (const text of ['クーポン利用時の料金です', '割引された料金です', '料金は全てアプリクーポン適用の料金です', '会員料金はアプリクーポン割引適用の料金です', '3時間からの料金です', '室料はお一人様1時間あたりです', '料金は学生グループの場合の料金です', 'アプリ会員の料金です',
    'カラオケルームは休業中です', 'カラオケの営業はしておりません', 'カラオケルームはご利用いただけません', 'ルームチャージとして300円いただきます', 'お客様1名につきお通し代300円', '予約のお客様専用です']) {
    assert.equal(readsUndated(text), false, text);
    for (const shop of [source('be-0534'), after('be-0411')]) for (const put of Object.values(say)) assert.deepEqual(pricedDays(convert(put(shop, text)), '2026-12-24'), [], text);
  }
});

test('あいさつ・求人・交通・支払い・混雑・プランの宣伝の 1 行では、金額も日も変わらない', () => {
  for (const text of ['あけましておめでとうございます', '本年もよろしくお願いいたします', '年末年始も休まず営業いたします', 'アルバイト募集中です', 'JR駅から徒歩1分', 'スタッフ募集中', '来年もよろしくお願いいたします', '良いお年をお迎えください', '今年も一年ありがとうございました',
    '年末年始は混雑が予想されます', '会員募集中', '平日限定フリータイム実施中', 'お会計は現金のみです', '電子マネー使えます', 'キャッシュレス決済対応']) {
    for (const shop of [source('be-0534'), source('be-1172'), source('be-0411'), after('be-1116')]) {
      const plain = daily(convert(shop));
      assert.ok(plain.length > 0);
      for (const put of Object.values(say)) assert.deepEqual(daily(convert(put(shop, text))), plain, text);
    }
  }
  // 話題の語をまたいだ文・料金に触れる文は、あいさつの語があっても読まない
  for (const text of ['年末年始は現金のみの料金です', '新年は会員のみ営業します', '年末年始は休業いたします', '本年の料金です']) assert.equal(readsUndated(text), false, text);
});

test('日付のある改定・更新・有効な終わり: その日より後に 1 日も金額を出さない。向きの決まらない文は店ごと', () => {
  for (const [form, whole] of [['料金表は(日)までのものです', true], ['料金は(日)までのものです', true], ['(日)までの料金表です', true], ['(日)に料金を改定いたします', false], ['(日)料金改定', false], ['(日)に価格改定を実施します', false], ['(日)に体系が新しくなります', false], ['(日)に料金表を更新します', false]]) {
    for (const [shop, date, day] of [[source('be-0534'), '12/28', '2026-12-28'], [after('be-0411'), '1/20', '2027-01-20'], [after('be-1116'), '1/20', '2027-01-20']]) {
      const plain = pricedDays(convert(shop), '2026-12-24');
      assert.ok(plain.some((x) => x > day));
      for (const put of Object.values(say)) {
        const got = pricedDays(convert(put(shop, form.replace('(日)', date))), '2026-12-24');
        assert.deepEqual(got.filter((x) => x >= day), [], `${form} ${day}`);
        if (whole) assert.deepEqual(got, [], form);
      }
    }
  }
  // その日だけの話は、その日だけ
  const plain = pricedDays(convert(source('be-0534')), '2026-12-24');
  assert.deepEqual(pricedDays(convert(say.notice(source('be-0534'), '12/28は通常の1.2倍となります')), '2026-12-24'), plain.filter((day) => day !== '2026-12-28'));
  // 特別プランだけの日は 30 分の料金で入れない
  assert.deepEqual(pricedDays(convert(say.notice(source('be-0534'), '12/28はカウントダウンイベントを開催し特別プランのみのご案内です')), '2026-12-24'), plain.filter((day) => day !== '2026-12-28'));
  assert.deepEqual(pricedDays(convert(say.notice(after('be-0411'), '1/20はカウントダウンイベントを開催し特別プランのみのご案内です')), '2027-01-20', '2027-01-20'), []);
});

test('月だけの日付: 「1月以降の料金は未定です」は 1 月から後、「1月の料金は未定です」は 1 月に金額を出さない', () => {
  for (const text of ['1月以降の料金は未定です', '1月の料金は未定です', '1月の料金は決まり次第掲載いたします', '1月以降の料金は店舗へお問い合わせください']) {
    for (const shop of [source('be-0534'), after('be-0411')]) {
      for (const put of Object.values(say)) {
        const got = pricedDays(convert(put(shop, text)), '2027-01-01');
        assert.deepEqual(got.filter((day) => day <= '2027-01-31' || text.includes('以降')), [], text);
      }
    }
  }
  assert.ok(pricedDays(convert(source('be-0534')), '2027-01-01', '2027-01-31').length > 0);
});

test('日付の並びに見出し（「24時間営業日」）がある行の次の文は、その日だけの話と決めない', () => {
  const shop = say.notice(after('be-0411'), '■24時間営業日■\n1/20,1/21\n税抜価格です');
  assert.deepEqual(pricedDays(convert(shop), '2027-01-13'), []);
});

test('通常の表の店でも、加算・別払いと、30 分の利用をやめる日付の無い文があれば 1 日も金額を出さない。1 名様・飲み物・パックの金額では止めない', () => {
  const lines = ['お一人様あたり+100円頂戴します', 'お一人様あたり別途300円頂戴いたします', '30分+50円となります', '全て+100円となります', '一般のお客様は+100円となります', '会員は+50円となります', '別途500円となります',
    '一般（非会員）は、＋330円とさせて頂きます', '学生は+50円です', '1室500円', '100円増し', 'パックのみのご案内となります', 'フリータイムのみのご利用となります', '会員様のみのご利用となります'];
  for (const id of REGULAR) {
    for (const line of lines) for (const add of [say.notice, say.note]) assert.deepEqual(pricedDays(convert(add(after(id), line)), '2027-01-13'), [], `${id} ${line}`);
    const usual = pricedDays(convert(after(id)), '2027-01-13');
    for (const line of ['お一人様のご利用は30分+110円を頂戴しております', '2,500円税込', '定休日はありません。']) assert.deepEqual(pricedDays(convert(say.notice(after(id), line)), '2027-01-13'), usual, `${id} ${line}`);
  }
});

test('曜日ごとの閉店時刻は、営業時間の欄と合うときだけ読む', () => {
  const week = convert(after('be-1116')).hours.week;
  const close = Number(week.sun[1].slice(0, 2));
  const text = (hour) => `日曜・祝日は${hour >= 24 ? `翌${hour - 24}` : hour}時までとなります`;
  assert.ok(pricedDays(convert(say.note(after('be-1116'), text(close))), '2027-01-13').length > 40);
  assert.deepEqual(pricedDays(convert(say.note(after('be-1116'), text(close - 1))), '2027-01-13'), []);
});

// ---- 通常期のページの文の足し分（bigecho/regular.mjs）と、パック・フリータイムだけにすると言う文 ----

test('30 分の利用をパック・フリータイムだけにすると言う文は、言い方を変えても、日付つき・通常の表のどちらでも 1 日も金額を出さない', () => {
  const lines = ['フリータイムのみのご案内です', 'パックのみのご案内となります', 'フリータイム限定でのご案内となります', 'ご案内はフリータイムのみです', 'パックでのご案内となります', 'フリータイムでのご案内のみとさせていただきます',
    '現在はフリータイムのみです', 'すべてのお客様はパックでのご利用となります', 'ご利用は3時間パックに限らせていただきます', 'フリータイムとパックのみの受付となります',
    'フリータイムのみ！', 'フリータイムに限りご案内いたします', 'フリータイムにてご案内しております', '全室フリータイム制です', 'パック料金でのご案内となります', '2時間パックからのご案内となります', 'ご利用は2時間からとなります', '120分からのご利用となります',
    '当店はフリータイム専門店です', 'フリータイム優先でご案内しております', 'ご案内はフリータイムとなります', 'フリータイム・パックをご利用ください', '全室パック料金となります'];
  for (const line of lines) {
    for (const add of [say.notice, say.note]) {
      assert.deepEqual(pricedDays(convert(add(after('be-0411'), line)), '2027-01-13'), [], `be-0411 ${add.name} ${line}`);
      assert.deepEqual(pricedDays(convert(add(source('be-0534'), line))), [], `be-0534 ${add.name} ${line}`);
    }
  }
});

test('期間の後の通常の表: 設備・商品・宣伝の決まった文では不明にしない。金額・日・営業を変える言い方にしたものは読まない', () => {
  const usual = daily(convert(after('be-1172')), '2027-01-13', '2027-02-28');
  assert.ok(usual.length > 40);
  for (const line of ['最新漫画を多数入荷中♪', '現在、厨房機器不具合により一部メニューの提供が出来ない状況となります。', '--学生様にオススメ【学得パック】---', '▼詳しくは料金表をチェック▼',
    'お一人様料金（学割、・シニア）は異なりますので詳細は店舗までお問合せください。', '土・日・祝日は3時間パック・5時間パックもご用意しておりますので 店舗まで問い合わせください']) {
    assert.deepEqual(daily(convert(say.notice(after('be-1172'), line)), '2027-01-13', '2027-02-28'), usual, line);
  }
  for (const line of ['最新漫画を多数入荷中のため+50円', '現在、厨房機器不具合により全ての営業を休止しております', '復旧見込みが立っておらず、休業となります', '全7色で500円', '期間限定990円で全日実施中', '料金に関する重要なお知らせ',
    'お一人様料金は異なりますので詳細は店舗までお問合せください', '土・日・祝日は3時間パック・5時間パックのみご用意しておりますので店舗まで問い合わせください', '月~木・金曜昼: 【通常料金】', '¥2,500から', '近隣ビッグエコーご利用をよろしくお願いいたします']) {
    for (const add of [say.notice, say.note]) assert.deepEqual(pricedDays(convert(add(after('be-1172'), line)), '2027-01-13'), [], `${add.name} ${line}`);
  }
});

test('前後の文が決まっているときだけ読む文は、2 回目の前後が決まっていなければ読まない', () => {
  const reads = (text) => readsRegular('料金に関する重要なお知らせ', text);
  assert.equal(reads('料金に関する重要なお知らせ\n1/20~2/10'), true);
  for (const text of ['料金に関する重要なお知らせ\n1/20~2/10\n料金に関する重要なお知らせ\n値上げしました', '料金に関する重要なお知らせ\n値上げしました\n料金に関する重要なお知らせ\n1/20~2/10']) assert.equal(reads(text), false, text);
});

test('期間の行の続き（「は年末料金となります」「月~木・金曜昼: 【通常料金】」）は、期間がすぐ前にあるときだけ読み、その期間は不明のまま', () => {
  for (const text of ['2027年1月20日~2月10日\nは年末料金となります', '1/20~2/10 ・月~木・金曜昼: 【通常料金】', '料金に関する重要なお知らせ\n1/20~2/10']) {
    const row = convert({ ...after('be-1172'), notice: text });
    assert.equal(tableOn(row, '2027-01-19'), 0, text);
    for (const day of ['2027-01-20', '2027-02-01', '2027-02-10']) assert.ok(!Number.isInteger(tableOn(row, day)), `${text} ${day}`);
  }
});

test('区分の金額を変えると言う文は、足した額を計算せず、その区分の列だけを不明にする', () => {
  const day = '2027-01-18';
  const all = ['学生会員', '学生', '会員', 'シニア', '一般'];
  const read = (row) => all.map((who) => price(row, day, 'OPEN', who));
  const usual = read(convert(after('be-1172')));
  const GUESTS = ['学生', 'シニア', '一般']; // 会員でない人の話は、会員でない学生・シニアにも当たりうる
  const lines = [
    ['会員登録されていない一般のお客様は、 上記料金より30分毎に+50円(税込)', GUESTS], ['会員でない学割料金は上記より+150円/30分でのご案内となります', ['学生']], ['一般利用の場合は上記とは異なります', GUESTS],
    ['高校生料金も実施しております', ['学生会員', '学生']], ['大学生・専門学生はシニア料金と同額となっております', ['学生会員', '学生']], ['月~金の一般学生・シニアは210円 土・日・祝日の一般学生・シニアは280円', ['学生', 'シニア']],
  ];
  for (const [line, classes] of lines) {
    assert.deepEqual([...classesIn(line)].sort(), [...classes].sort(), line);
    assert.deepEqual(read(convert(say.notice(after('be-1172'), line))), usual.map((value, index) => (classes.includes(all[index]) ? '?' : value)), line);
    // 表の注記にあれば、会員の料金だと言う文として学生・シニアの列も不明になることがある（memberOnlyClasses）。会員の列は変わらない
    const noted = read(convert(say.note(after('be-1172'), line)));
    assert.ok(classes.every((who) => noted[all.indexOf(who)] === '?') && noted[2] === usual[2] && noted.every((value, index) => value === '?' || value === usual[index]), `${line} ${noted}`);
  }
  // 見出し（h3・時間帯・題・列見出し）に書いてあっても、注記・お知らせと同じ
  const put = {
    heading: (section, line) => { section.heading += ` ※${line}`; },
    time: (section, line) => { section.time += ` ※${line}`; },
    title: (section, line) => { section.title += ` ※${line}`; },
    header: (section, line) => { section.header = section.header.map((cell, index, list) => (index === list.length - 1 ? `${cell} ※${line}` : cell)); },
  };
  for (const [where, write] of Object.entries(put)) {
    for (const [line, classes] of [lines[0], lines[2], lines[3], ['一般利用の場合は上記の2倍です', null]]) {
      const shop = after('be-1172');
      const { heading } = shop.sections.find(isSlot);
      const targets = where === 'heading' ? shop.sections.filter((section) => section.heading === heading) : [shop.sections.find(isSlot)];
      for (const section of targets) write(section, line);
      const row = convert(shop);
      if (classes) assert.deepEqual(read(row), usual.map((value, index) => (classes.includes(all[index]) ? '?' : value)), `${where} ${line}`);
      else assert.deepEqual(pricedDays(row, '2027-01-13'), [], `${where} ${line}`);
    }
  }
  // 区分の決まらない・形の違う文は、今までどおり店ごと不明
  for (const line of ['会員のお客様は、上記料金より30分毎に+50円(税込)', '上記料金より30分毎に+50円(税込)', '会員でない一般料金は上記より+150円/30分でのご案内となります', '一般利用の場合は上記の2倍です', '会員料金は上記とは異なります', '高校生料金は500円です',
    '月~金の会員は210円', '大学生・専門学生はシニア料金と異なります']) {
    assert.equal(classesIn(line), null, line);
    for (const add of [say.notice, say.note]) assert.deepEqual(pricedDays(convert(add(after('be-1172'), line)), '2027-01-13'), [], `${add.name} ${line}`);
  }
});

test('30 分と同じ見出しに並ぶパックの表の利用時間・人数の文は、その表の注記でだけ読む。お知らせと 30 分表の注記では読まない', () => {
  const pack = (note) => ({ heading: 'おひとり様30分室料(税込)', time: '早割パック', title: '3時間ドリンクバー付き', note, header: ['', '月～金・祝前日', '土・日・祝日'], rows: [['会員', '800円', '1,100円']] });
  const usual = daily(convert(after('be-1172')), '2027-01-13', '2027-02-28');
  const slots = after('be-1172').sections.filter(isSlot);
  assert.ok(isPlanTable(pack('')) && !slots.some(isPlanTable));
  for (const line of ['ご入室から最大3時間ご利用いただけます。', '延長の場合は通常料金でのご案内となります', '月～金・祝前日は15:00～22:00まで、土・日・祝日は12:00～20:00までのご利用となります。', '24:00～翌6:00までご利用いただけます', 'お二人様以上から受付しております']) {
    const packed = { ...after('be-1172') };
    packed.sections = [...packed.sections, pack(line)];
    assert.deepEqual(daily(convert(packed), '2027-01-13', '2027-02-28'), usual, line);
    for (const add of [say.notice, say.note]) assert.deepEqual(pricedDays(convert(add(after('be-1172'), line)), '2027-01-13'), [], `${add.name} ${line}`);
    assert.equal(readsRegular(line, line, slots[0]), false, line);
  }
  // パックの表にあっても、室料・営業の話は読まない
  for (const line of ['30分料金は+50円となります', '当面のあいだ休業いたします', '30分料金も同額の800円となります']) assert.deepEqual(pricedDays(convert({ ...after('be-1172'), sections: [...after('be-1172').sections, pack(line)] }), '2027-01-13'), [], line);
});
