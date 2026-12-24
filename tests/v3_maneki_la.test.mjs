// まねきねこの「特別料金表カレンダー」＋「パターンごと料金」の形の揺れ（scripts/v3/maneki/layouts.mjs）の試験。公式には行かない。
// 見本は実データの写しと、それを試験の中で書き換えた写し。期待する金額・帯・日は、公式の表の文字と座標から人が読んだもの。
// 実行: node --test tests/v3_maneki_la.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';
import { finishRow, readableCopy, unknownAfter } from '../scripts/v3/maneki/layouts.mjs';

const { today, shops } = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-la-20261224.json', import.meta.url), 'utf8'));
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '');
const convert = (name, edit = () => {}) => {
  const shop = structuredClone(shops[`mn-${name}-store`]);
  edit(shop);
  const row = convertShop(`mn-${name}-store`, shop, { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
// その日の会員の金額を「11:00-18:00 300 | 18:00-31:00 500」の形で返す。曜日の行は「行の名前=金額」。表の無い日は "?"
const on = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const at = row.schedule[part].periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? row.schedule[part].base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  // fees がある店の一般の欄は会員と同じ額（一般の額は欄＋fees）。額そのものは v3_maneki_general.test.mjs が確かめる
  assert.ok(table.plans.every((plan) => plan.rows.every((item) => item.prices[1] === (row.fees ? item.prices[0] : '?'))), '一般の金額は、追加額の文がある店だけ（会員の額＋fees）');
  return table.plans.map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => (plan.rows.length > 1 ? `${item.label}=` : '') + item.prices[0]).join(' ')}`).join(' | ');
};
const unread = (row) => assert.equal(row.status, 'unknown', '読まないはずの写しに金額が出た');
// 暦のページの文・表の文字の書き換え。書き換える所が無ければ試験の誤り
const inText = (from, to, page = 0) => (shop) => {
  const text = shop.notices[page].text.normalize('NFKC');
  assert.ok(text.includes(from), `見本に「${from}」が無い`);
  shop.notices[page].text = text.replace(from, to);
};
const inTable = (from, to, { table = 0, nth = 0 } = {}) => (shop) => {
  const token = shop.tables[table].filter((item) => norm(item[0]) === from)[nth];
  assert.ok(token, `見本に「${from}」が無い`);
  if (to === null) shop.tables[table].splice(shop.tables[table].indexOf(token), 1);
  else token[0] = to;
};

const READ = {
  'iwaki-ekimae': { '2026-12-24': '12:00-18:00 80 | 18:00-27:00 250 | 27:00-29:00 ?', '2026-12-26': '12:00-18:00 230 | 18:00-27:00 420 | 27:00-29:00 ?' },
  'akita-ekimae': { '2026-12-24': '11:00-18:00 300 | 18:00-31:00 500', '2026-12-25': '11:00-18:00 380 | 18:00-31:00 580', '2027-01-12': '?', '2027-01-18': '?' },
  'akishima-minamiguchi': { '2026-12-25': '12:00-18:00 530 | 18:00-29:00 750', '2026-12-28': '12:00-18:00 530 | 18:00-29:00 750', '2027-01-01': '?', '2027-01-04': '12:00-18:00 450 | 18:00-29:00 630' },
  'fukuyama-ekimae': { '2026-12-24': '11:00-18:00 250 | 18:00-29:00 400', '2027-01-01': '11:00-18:00 300 | 18:00-29:00 500', '2026-12-11': '?', '2026-12-13': '?' },
  'fukuyama-shinichi': { '2026-12-24': '11:00-18:00 170 | 18:00-29:00 330', '2026-12-26': '11:00-18:00 260 | 18:00-29:00 420' },
  'matsumoto-sasaga': { '2026-12-24': '11:00-18:00 250 | 18:00-26:00 420 | 26:00-28:00 ?', '2027-01-12': '11:00-18:00 180 | 18:00-26:00 300 | 26:00-28:00 ?', '2027-01-17': '11:00-18:00 280 | 18:00-26:00 400 | 26:00-28:00 ?' },
  tsukuba: { '2026-12-24': '11:00-18:00 350 | 18:00-30:00 600 | 30:00-31:00 ?', '2027-01-04': '11:00-18:00 300 | 18:00-30:00 500 | 30:00-31:00 ?' },
  saku: {
    '2026-12-17': '11:00-18:00 230 | 18:00-26:00 370 | 26:00-28:00 ?', '2026-12-18': '11:00-18:00 230 | 18:00-26:00 520 | 26:00-28:00 ?',
    '2026-12-04': '11:00-18:00 230 | 18:00-26:00 450 | 26:00-28:00 ?', '2026-12-25': '11:00-18:00 300 | 18:00-26:00 520 | 26:00-28:00 ?', '2027-01-03': '11:00-18:00 300 | 18:00-28:00 550',
  },
  'oita-mitsuyoshi-inter': { '2026-12-24': '12:00-18:00 220 | 18:00-29:00 300 | 29:00-31:00 ?', '2027-01-03': '12:00-18:00 250 | 18:00-29:00 440 | 29:00-31:00 ?' },
  'utsunomiya-okamoto': { '2026-12-24': '11:00-18:00 250 | 18:00-CLOSE 360', '2026-12-25': '11:00-18:00 250 | 18:00-CLOSE 440', '2026-12-31': '11:00-18:00 330 | 18:00-CLOSE 440' },
  komatsu: { '2026-12-17': '11:00-18:00 285 | 18:00-27:00 430', '2026-12-24': '11:00-18:00 300 | 18:00-29:00 475', '2027-01-01': '11:00-18:00 350 | 18:00-29:00 600' },
  'nakamachidai-ekimae': { '2026-12-19': '?', '2026-12-20': '11:00-18:00 385 | 18:00-31:00 825', '2026-12-25': '11:00-18:00 550 | 18:00-31:00 825' },
  togane: { '2026-12-23': '11:00-18:00 250 | 18:00-29:00 400', '2026-12-24': '11:00-18:00 480 | 18:00-29:00 550' },
  narimasu: { '2026-12-24': '11:00-18:00 250 | 18:00-31:00 450', '2026-12-25': '11:00-18:00 300 | 18:00-31:00 600' },
  ichinoseki: { '2026-12-24': '11:00-18:00 280 | 18:00-27:00 380', '2026-12-26': '11:00-18:00 430 | 18:00-29:00 550' },
};

test('公式の表どおりの金額・帯・日', () => {
  for (const [name, days] of Object.entries(READ)) {
    const row = convert(name);
    for (const [date, text] of Object.entries(days)) assert.equal(on(row, date), text, `${name} ${date}`);
    assert.equal(on(row, '2027-02-10'), '?', `${name} 暦の外`);
  }
});

test('1 名様の表がある店は 1 名様の金額、注記だけの店は "?"', () => {
  assert.equal(on(convert('fukuyama-shinichi'), '2026-12-26', 'solo'), '11:00-18:00 390 | 18:00-29:00 630');
  assert.equal(on(convert('fukuyama-ekimae'), '2027-01-01', 'solo'), '11:00-18:00 450 | 18:00-29:00 750');
  assert.equal(on(convert('togane'), '2026-12-24', 'solo'), '11:00-18:00 550 | 18:00-29:00 650');
  for (const name of Object.keys(READ).filter((item) => !['fukuyama-shinichi', 'fukuyama-ekimae', 'togane'].includes(item))) assert.equal(on(convert(name), '2026-12-26', 'solo'), '?', name);
});

test('どの店も、表の下・暦の下に知らない文が 1 つ増えれば読まない', () => {
  for (const name of Object.keys(READ)) {
    unread(convert(name, (shop) => {
      const raw = shop.tables[0];
      const bottom = Math.max(...raw.map((token) => token[4]));
      raw.push(['※12/31は室料2割増となります', 113, bottom + 12, 300, bottom + 20]);
    }));
    const calendar = (shop) => shop.notices.find((notice) => notice.text.includes('ご予約日ではなく'));
    if (!shops[`mn-${name}-store`].notices[0].table) {
      unread(convert(name, (shop) => { const notice = calendar(shop); notice.text = notice.text.replace('※ご予約日', '※12/31は別料金となります 。 ※ご予約日'); }));
    }
  }
});

test('どの店も、夜通常の金額が 1 つ欠ければ、その列の金額を隣の列から補わない', () => {
  for (const [name, price, date] of [['akita-ekimae', '580円', '2026-12-25'], ['iwaki-ekimae', '420円', '2026-12-26'], ['komatsu', '430円', '2026-12-17']]) {
    const row = convert(name, inTable(price, null));
    if (row.status === 'priced') assert.doesNotMatch(on(row, date), new RegExp(price.replace('円', '')), name);
    if (row.status === 'priced') assert.match(on(row, date), /18:00-\d\d:00 \?/, name);
  }
});

test('暦の題: 店名の括弧・題の無いページは、決まった形だけ読む', () => {
  unread(convert('iwaki-ekimae', inText('【いわき駅前店】', '【12/25は休業】')));
  unread(convert('iwaki-ekimae', inText('【いわき駅前店】', '【いわき駅前店】 料金改定')));
  unread(convert('akita-ekimae', inText('※特別料金期間中は', '※')));
  unread(convert('akita-ekimae', inText('日 月 火 水 木 金 土', '1月の予定 日 月 火 水 木 金 土')));
  // 公式の暦の文は、直した写しではなく元の文を出す
  assert.doesNotMatch(convert('akita-ekimae').notices[0].text, /特別料金表カレンダー/);
});

test('暦の営業時間の文: 表の帯より狭い営業時間なら読まない。休業日はその日だけ "?"', () => {
  unread(convert('akishima-minamiguchi', inText('は9時~翌29時', 'は13時~翌29時')));
  unread(convert('akishima-minamiguchi', inText('は9時~翌29時', 'は9時~翌26時')));
  unread(convert('akishima-minamiguchi', inText('休業させていただきます', '特別料金とさせていただきます')));
  const moved = convert('akishima-minamiguchi', inText('※1月1日は', '※1月4日は'));
  assert.equal(on(moved, '2027-01-04'), '?');
  assert.equal(on(moved, '2027-01-05'), '12:00-18:00 450 | 18:00-29:00 630');
  // 一関: 日ごとの閉店が、決まった帯の終わり（翌3:00）より早い日があれば読まない。数が日付と合わない週があれば読まない
  unread(convert('ichinoseki', inText('営業時間 翌3:00', '営業時間 翌1:00')));
  assert.notEqual(on(convert('ichinoseki'), '2026-12-04'), '?');
  unread(convert('ichinoseki', inText('営業時間 翌3:00 翌3:00', '営業時間 翌3:00')));
  // 大分光吉: 1/3 の閉店が帯の終わりより早ければ読まない
  unread(convert('oita-mitsuyoshi-inter', inText('翌5:00閉店です', '翌2:00閉店です')));
});

test('平日と週末で閉店の違う文は、早い閉店の後を "?" にする。開店・時刻の合わない文は読まない', () => {
  unread(convert('iwaki-ekimae', (shop) => { for (const token of shop.tables[0]) token[0] = token[0].normalize('NFKC').replace('※平日は12:00', '※平日は14:00'); }));
  unread(convert('iwaki-ekimae', inText('平日は12:00~翌3:00', '平日は12:00~翌1:00')));
});

test('夜の終わりが 2 つ: 早いほうまで。印の読めない終わりは読まない', () => {
  unread(convert('matsumoto-sasaga', inTable('翌4:00', '4時間')));
  unread(convert('saku', inTable('翌4:00(土日祝)', '翌4:00(12/31のみ)')));
  unread(convert('oita-mitsuyoshi-inter', inTable('金・土', '12/31')));
  assert.equal(convert('saku').min_stay, 60);
});

test('「昼A/夜B」の日は 18 時の前後で別のパターン。表に無い列・ほかの書き方の日は出さない', () => {
  unread(convert('saku', inText('昼A/夜C', '昼A/夜E')));
  const other = convert('saku', inText('昼A/夜C', '昼A夜C'));
  if (other.status === 'priced') assert.equal(on(other, '2026-12-11'), '?');
});

test('昼と夜の帯が重なる時間・平日の開店の前には金額を出さない', () => {
  // 平日は 12 時開店。11 時台の金額は土日だけ（2026-12-24。祝日・年末年始は tests/v3_maneki_m2.test.mjs）
  assert.equal(on(convert('hachioji-ekimae'), '2026-12-24'), '12:00-18:00 390 | 18:00-29:00 750');
  assert.equal(on(convert('hachioji-ekimae'), '2026-12-26'), '11:00-18:00 400 | 18:00-29:00 990');
  const overlapped = convert('komatsu', (shop) => { for (const raw of shop.tables) raw.filter((token) => norm(token[0]) === '18:00')[0][0] = '20:00'; });
  if (overlapped.status === 'priced') assert.match(on(overlapped, '2026-12-24'), /18:00-20:00 \?/);
});

test('1 人料金の段がある表: 段の金額が欠ければ読まない（段の金額を 2 名様以上の金額にしない）', () => {
  unread(convert('fukuyama-shinichi', inTable('187円', null)));
  unread(convert('fukuyama-shinichi', inTable('170円', null)));
  unread(convert('fukuyama-shinichi', inTable('1人料金', '延長料金')));
  // 載せないプランの行の段も、金額だけのときに限り外す
  for (const y of [312, 379, 511]) {
    for (const text of ['※12/31は室料2割増となります', '2割増', '+200円', '200円']) unread(convert('fukuyama-shinichi', (shop) => shop.tables[0].push([text, 380, y - 4, 420, y + 4])));
  }
  unread(convert('fukuyama-shinichi', (shop) => { for (const token of shop.tables[0]) if (norm(token[0]).startsWith('※非会員の方は')) token[0] = '※土日は時間制の場合'; }));
});

// 題の行・列の重なり・画像のあるページ・日付の補い（下の試験）・暦の下の曜日の行の決まりは、後の読み方の検査でも止まる二重の守り（片方を外しても結果は「読まない」のまま）
test('ページの分かれた表: 題の行に別の文字・同じ列の重なり・あふれた注記の中の別の文があれば読まない', () => {
  unread(convert('utsunomiya-okamoto', (shop) => {
    const low = shop.tables[0].filter((token) => norm(token[0]) === 'パターンごと料金').sort((a, b) => b[2] - a[2])[0];
    shop.tables[0].push(['12/31のみ', low[3] + 20, low[2], low[3] + 60, low[4]]);
  }));
  unread(convert('komatsu', inTable('B', 'A', { table: 1 })));
  unread(convert('narimasu', (shop) => { shop.notices.at(-1).text += ' ※土日は1割増 。'; }));
  unread(convert('narimasu', (shop) => { shop.notices.at(-1).text = shop.notices.at(-1).text.normalize('NFKC').replace('お一人様あたり', '1室あたり'); }));
  unread(convert('narimasu', (shop) => { shop.pages.at(-1).images = 1; shop.pages.at(-1).image_area = 0.4; }));
  unread(convert('narimasu', (shop) => { for (const token of shop.tables[0]) if (/最終受付16:59/.test(norm(token[0]))) token[0] = '30分100円増'; }));
});

test('暦の日付の抜け: 1 日だけ抜けた週だけを "?" にする。続かない日付は読まない', () => {
  unread(convert('nakamachidai-ekimae', inText('12/20 12/21', '12/21 12/22')));
  unread(convert('nakamachidai-ekimae', inText('12/18 D C', '12/18 C')));
});

test('2 つの暦の 1 日でも食い違えば読まない', () => {
  unread(convert('togane', inTable('C', 'B', { table: 1 })));
});

test('載せないプランの行の中の決まった文だけを外す', () => {
  unread(convert('tsukuba', inTable('(成人の日', '(12/31は')));
  unread(convert('fukuyama-ekimae', (shop) => { for (const raw of shop.tables) for (const token of raw) token[0] = token[0].normalize('NFKC').replace('営業時間は24時間営業です', '営業時間は12時~20時です'); }));
  unread(convert('matsumoto-sasaga', (shop) => { for (const token of shop.tables[0]) if (norm(token[0]) === '通常日0円') token[0] = '通常日2割増'; }));
  unread(convert('ichinoseki', (shop) => { for (const token of shop.tables[0]) token[0] = token[0].normalize('NFKC').replace('ZEROカラ週末料金', '週末料金'); }));
});

test('「年末年始料金は店舗へ」だけの PDF は contact_only。曜日が合わない・文が増えたら読まない', () => {
  const row = convert('asakusabashi-higashiguchi');
  assert.deepEqual([row.status, row.reason], ['unknown', 'contact_only']);
  assert.deepEqual([row.notices[0].from, row.notices[0].to], ['2026-12-24', '2027-01-11']);
  const edit = (from, to) => (shop) => { const text = norm(shop.notices[0].text); assert.ok(text.includes(from)); shop.notices[0].text = text.replace(from, to); };
  assert.notEqual(convert('asakusabashi-higashiguchi', edit('24日(木)', '24日(金)')).reason, 'contact_only');
  assert.notEqual(convert('asakusabashi-higashiguchi', edit('料金に関して', '30分500円です。料金に関して')).reason, 'contact_only');
});

test('unknownAfter: 早い終わりの後だけを "?" にする。帯の終わりと合わなければ null', () => {
  const rows = [{ label: '全日', days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'hol'], prices: [100, '?'] }];
  const table = { customers: ['会員', '一般'], bands: [{ from: '11:00', to: '18:00' }, { from: '18:00', to: '26:00' }], plans: [0, 1].map((band) => ({ kind: 'unit', band, unit: 30, rows })) };
  const show = (item) => item.plans.map((plan) => `${item.bands[plan.band].from}-${item.bands[plan.band].to} ${plan.rows.map((row) => row.prices[0]).join('/')}`);
  assert.deepEqual(show(unknownAfter(table, { from: 1560, to: 1680 })), ['11:00-18:00 100', '18:00-26:00 100', '26:00-28:00 ?']);
  assert.equal(unknownAfter(table, { from: 1600, to: 1680 }), null);
  assert.equal(unknownAfter({ ...table, bands: [table.bands[0], { from: '18:00', to: 'CLOSE' }] }, { from: 1560, to: 1680 }), null);
});

test('暦の前に別の文のページがあっても、告知の 1 つ目は公式の暦の文。別の文を暦の期間の告知にしない', () => {
  const other = 'ご来店ありがとうございます。ドリンクバーが新しくなりました。';
  for (const name of ['iwaki-ekimae', 'akita-ekimae', 'matsumoto-sasaga', 'saku', 'narimasu', 'togane']) {
    const [before, after] = [convert(name), convert(name, (shop) => shop.notices.unshift({ page: 0, table: false, text: other }))];
    const calendar = shops[`mn-${name}-store`].notices.find((notice) => notice.text.includes('ご予約日ではなく')).text;
    assert.ok(norm(calendar).startsWith(norm(before.notices[0].text).replace(/(?:\.\.\.|…)$/, '')), name);
    assert.deepEqual(after.notices[0], before.notices[0], name);
    assert.ok(after.notices.every((notice) => !notice.text.includes('ドリンクバーが新しく')), name);
    assert.deepEqual([after.tables, after.schedule], [before.tables, before.schedule]);
  }
});

test('外した文は、行の告知に原文の内容で残る', () => {
  for (const [name, text] of [['fukuyama-shinichi', '30分ごとに+55円'], ['fukuyama-ekimae', '営業時間は24時間営業です'], ['akishima-minamiguchi', '12/25~1/3(1/1を除く)は9時~翌29時で営業'], ['saku', 'まふ(1/3のみ未実施)'], ['tsukuba', '(成人の日は未実施)']]) {
    assert.ok(convert(name).notices.some((notice) => norm(notice.text).includes(text)), `${name} ${text}`);
  }
});

test('載せないプランの行の下の「(1/3のみ未実施)」: その行だけの話として外す。通常の行の下・ほかの書き方は、その日を出さない', () => {
  const note = '(1/3のみ未実施)';
  assert.ok(convert('saku').notices.every((notice) => !notice.text.includes('小中学生コース')), '表の文字の切れ端を告知に出さない');
  const move = (from) => (shop) => {
    const [token, name] = [note, from].map((text) => shop.tables[0].find((item) => norm(item[0]) === text));
    [token[2], token[4]] = [name[4] + 2, name[4] + 10];
  };
  const notDay = (edit) => { const row = convert('saku', edit); if (row.status === 'priced') assert.equal(on(row, '2027-01-03'), '?'); };
  notDay(move('通常')); // 昼通常の下
  notDay((shop) => { shop.tables[0].find((item) => norm(item[0]) === 'まふ')[0] = '通常'; });
  for (const text of ['(1/3のみ割増)', '(1/3は全て未実施)', '(1/3のみ未実施、室料2割増)']) {
    notDay((shop) => { inTable(note, text)(shop); shop.notices[1].text = shop.notices[1].text.normalize('NFKC').replace(note, text); });
  }
  // ページの文に同じ文がもう 1 つあれば、どの行の話か決まらない
  notDay((shop) => { shop.notices[1].text += ` ${note}`; });
});

test('営業時間の文が除く日は、休業の文が無くても "?"。除く日が決まらなければ読まない', () => {
  const full = (shop) => { inText('D D D D D D 1/3', 'D D D D D D D 1/3')(shop); shop.notices[0].text = shop.notices[0].text.replace(/ ※1月1日は.*$/, ''); };
  const row = convert('akishima-minamiguchi', full);
  assert.equal(on(row, '2026-12-31'), '12:00-18:00 530 | 18:00-29:00 750');
  assert.equal(on(row, '2027-01-01'), '?');
  assert.equal(on(row, '2027-01-02'), '12:00-18:00 530 | 18:00-29:00 750');
  const other = convert('akishima-minamiguchi', (shop) => { full(shop); inText('(1/1を除く)', '(12/31を除く)')(shop); });
  assert.deepEqual([on(other, '2026-12-31'), on(other, '2027-01-01')], ['?', '12:00-18:00 530 | 18:00-29:00 750']);
  unread(convert('akishima-minamiguchi', (shop) => { full(shop); inText('(1/1を除く)', '(2/1を除く)')(shop); }));
});

test('2 ページで夜の終わりが違う表: 日ごとの閉店は、列ごとの終わりに戻した後の表と比べる', () => {
  const hours = (list) => (shop) => { shop.notices[0].text = shop.notices[0].text.normalize('NFKC').replace(/(?:\d{1,2}\/\d{1,2} ){7}/g, (dates) => `${dates}営業時間 ${list.join(' ')} `); };
  const [three, five] = ['翌3:00', '翌5:00'];
  unread(convert('komatsu', hours([three, three, three, three, three, five, five])));
  unread(convert('komatsu', hours(Array(7).fill(three))));
  assert.equal(on(convert('komatsu', hours(Array(7).fill(five))), '2026-12-24'), '11:00-18:00 300 | 18:00-29:00 475');
});

test('夜通常の終わりだけ 1 つ欠けた表・表ごとに夜の終わりの数が違う店は読まない', () => {
  for (const name of ['matsumoto-sasaga', 'saku']) {
    for (const end of ['翌2:00', '翌4:00']) {
      unread(convert(name, (shop) => {
        const nightAt = shop.tables[0].filter((token) => norm(token[0]) === '夜').sort((a, b) => a[2] - b[2])[0][2];
        const token = shop.tables[0].filter((item) => norm(item[0]).startsWith(end) && item[2] > nightAt).sort((a, b) => a[2] - b[2])[0];
        shop.tables[0].splice(shop.tables[0].indexOf(token), 1);
      }));
    }
  }
  // 2 名様以上の表と 1 名様の表の片方だけ、夜の終わりが 2 つ
  for (const table of [0, 1]) {
    unread(convert('fukuyama-ekimae', (shop) => {
      const ends = shop.tables[table].filter((token) => norm(token[0]) === '翌5:00').sort((a, b) => a[2] - b[2]);
      for (const token of ends) shop.tables[table].push(['翌3:00', token[1], token[2] - 11, token[3], token[4] - 11]);
    }));
  }
});

test('知らない文は、表のどの高さ・どの横の位置にあっても読まない（段・見出しの上・暦の中を含む）', () => {
  for (const name of Object.keys(READ)) {
    shops[`mn-${name}-store`].tables.forEach((raw, table) => {
      const [left, right] = [Math.min(...raw.map((token) => token[1])), Math.max(...raw.map((token) => token[3]))];
      for (const y of new Set(raw.map((token) => Math.round((token[2] + token[4]) / 2)))) {
        for (const x of [left, right - 90]) {
          const row = convert(name, (shop) => shop.tables[table].push(['※12/31は室料2割増となります', x, y - 4, x + 90, y + 4]));
          assert.equal(row.status, 'unknown', `${name} 表${table} y=${y} x=${x}`);
        }
      }
    });
  }
});

test('暦の題の前・週の中・見出しの行の知らない文は読まない', () => {
  for (const name of ['akita-ekimae', 'akishima-minamiguchi', 'nakamachidai-ekimae', 'saku', 'komatsu']) {
    const words = shops[`mn-${name}-store`].notices[0].text.normalize('NFKC').split(' ');
    for (let at = 0; at <= words.length; at += 1) {
      const row = convert(name, (shop) => { shop.notices[0].text = [...words.slice(0, at), '室料2割増', ...words.slice(at)].join(' '); });
      assert.equal(row.status, 'unknown', `${name} ${words[at - 1] ?? ''} の後`);
    }
  }
});

test('昼と夜でパターンの違う日は 1 名様の表に入れない。18 時をまたぐ帯では合わせない', () => {
  unread(convert('fukuyama-ekimae', (shop) => { for (const page of [0, 2]) inText('通常 通常 A A A B C 12/6', '通常 通常 A A A 昼A/夜C C 12/6', page)(shop); }));
  const table = (from, to, price) => ({ customers: ['会員', '一般'], bands: [{ from: '11:00', to: from }, { from: to, to: '26:00' }], plans: [0, 1].map((band) => ({ band, rows: [{ label: '全日', days: ['mon'], prices: [price, '?'] }] })) });
  const period = (day, at, label) => ({ from: day, to: day, table: at, label });
  const run = (from, to) => finishRow({
    tables: [table(from, to, 100), table(from, to, 200)],
    schedule: { regular: { base: '?', periods: [period('2026-12-01', 0, 'パターンA'), period('2026-12-02', 1, 'パターンB'), period('2026-12-03', '?', 'パターンZ（公式の料金表に無い）')] } },
  }, { ...readableCopy(shops['mn-saku-store']).state, blanks: [], mixed: new Map([['AB', 'Z']]) });
  const row = run('18:00', '18:00');
  assert.deepEqual(row.tables[row.schedule.regular.periods[2].table].plans.map((plan) => plan.rows[0].prices[0]), [100, 200]);
  assert.equal(run('19:00', '19:00'), null);
});

test('元の記録は書き換えない。直す所の無い記録は null', () => {
  for (const shop of Object.values(shops)) {
    const before = JSON.stringify(shop);
    readableCopy(shop);
    assert.equal(JSON.stringify(shop), before);
  }
  assert.equal(readableCopy({ notices: [{ page: 1, text: '本日の営業' }], tables: [], pages: [] }), null);
});
