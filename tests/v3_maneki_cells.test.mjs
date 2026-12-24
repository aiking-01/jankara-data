// まねきねこの "?" の時間・日を、公式の文字で決まる分だけ金額にする処理（scripts/v3/maneki/cell-times.mjs）の試験。公式には行かない。
// 見本は、ほかのまねきねこの試験と同じ実データの写し。期待する金額・時刻・日は、公式の料金表と暦の文字から人が読んだもの。
// 書き換えた写し（日付をずらす・値を減らす・文を変える・足す）では、金額を足さないことを確かめる。
// 実行: node --test tests/v3_maneki_cells.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';
import { beforeDoubt, closedInWeek, dailyCloses, eitherWay, rowMarks, settleTimes } from '../scripts/v3/maneki/cell-times.mjs';

const shops = Object.assign({}, ...['la', 'm2', 'nb', 'rc'].map((name) => JSON.parse(readFileSync(new URL(`./fixtures/v3/maneki/shops-${name}-20261224.json`, import.meta.url), 'utf8')).shops));
const convert = (name, ...edits) => {
  const id = `mn-${name}-store`;
  const shop = structuredClone(shops[id]);
  for (const edit of edits) edit(shop);
  const row = convertShop(id, shop, { today: '2026-12-24', looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  assert.equal('settle' in row, false, '途中の印を出力に残さない');
  return row;
};
const on = (row, date, part = 'regular') => {
  if (row.status !== 'priced') return '店ごと不明';
  const at = row.schedule[part].periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? row.schedule[part].base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  return table.plans.map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => (plan.rows.length > 1 ? `${item.days.join('・')}:` : '') + item.prices[0]).join(' ')}`).join(' | ');
};
const days = (row, expected, part) => { for (const [date, text] of Object.entries(expected)) assert.equal(on(row, date, part), text, date); };
// 書き換えた写しで、その日の時間 text（"27:00-29:00"）に金額が無いこと（店ごと不明でもよい）
const unsure = (row, dates, text) => { for (const date of dates) { const found = on(row, date); assert.ok(found === '店ごと不明' || found === '?' || found.includes(`${text} ?`), `${date} ${found}`); } };
const norm = (text) => text.normalize('NFKC').replace(/[〜∼～]/g, '~');
// 告知と表の文字の両方を書き換える
const swap = (from, to) => (shop) => {
  let hit = 0;
  const change = (text) => { if (!norm(text).includes(from)) return text; hit += 1; return norm(text).replace(from, to); };
  for (const notice of shop.notices) notice.text = change(notice.text);
  for (const page of shop.tables) for (const token of page ?? []) token[0] = change(token[0]);
  assert.ok(hit > 0, `料金表に無い: ${from}`);
};

// ---- 1. どちらの読み方でも同じ金額の時間 ----

test('開店か閉店の時刻だけが決まらない日は、違う時間だけ "?"', () => {
  days(convert('nagoya-meito'), {
    '2026-12-28': '11:00-18:00 380 | 18:00-26:00 450', '2026-12-29': '11:00-18:00 380 | 18:00-26:00 450 | 26:00-29:00 ?',
    '2027-01-01': '11:00-18:00 380 | 18:00-26:00 450 | 26:00-29:00 ?', '2027-01-02': '11:00-18:00 380 | 18:00-29:00 450',
  });
  days(convert('mukonoso'), { '2027-01-10': '11:00-18:00 297 | 18:00-27:00 407', '2027-01-11': '11:00-18:00 297 | 18:00-27:00 407 | 27:00-29:00 ?' });
  days(convert('kanda-minamiguchi'), { '2027-01-01': '11:00-12:00 ? | 12:00-18:00 350 | 18:00-31:00 900', '2027-01-11': '11:00-12:00 ? | 12:00-18:00 350 | 18:00-31:00 900', '2027-01-12': '?' });
  days(convert('hachioji-ekimae'), { '2026-12-30': '11:00-12:00 ? | 12:00-18:00 400 | 18:00-29:00 990', '2027-01-11': '11:00-12:00 ? | 12:00-18:00 390 | 18:00-29:00 750' });
  days(convert('hachioji-misakicho'), { '2026-12-30': '12:00-14:00 ? | 14:00-18:00 400 | 18:00-29:00 990', '2027-01-11': '12:00-14:00 ? | 14:00-18:00 390 | 18:00-29:00 750' });
  days(convert('hiroshima-ebisudori'), { '2027-01-01': '11:00-15:00 ? | 15:00-18:00 330 | 18:00-29:00 700 | 29:00-31:00 ?' });
});

test('決まらない時間は、文の時刻に従う', () => {
  days(convert('kanda-minamiguchi', swap('月~金は12時', '月~金は16時')), { '2027-01-11': '11:00-16:00 ? | 16:00-18:00 350 | 18:00-31:00 900' });
  assert.equal(on(convert('kanda-minamiguchi', swap('月~金は12時オープンとなります', '月~金は12時オープンとなります(1/11は休業)')), '2027-01-11'), '店ごと不明');
  assert.deepEqual(eitherWay({ open: 720 }), { doubtUntil: 720 });
  assert.deepEqual(eitherWay({ close: 1560 }), { doubtFrom: 1560 });
  assert.deepEqual(beforeDoubt([660, 1080, false], 720), [[660, 720, true], [720, 1080, false]]);
  assert.deepEqual(beforeDoubt([660, 720, false], 720), [[660, 720, true]]);
  assert.deepEqual(beforeDoubt([1080, 1740, false], 720), [[1080, 1740, false]]);
});

// ---- 2. 1 日ずつ決める ----

test('マスの「翌3:00」と、暦の題の「B、Dについては翌3:00閉店」が合う列', () => {
  days(convert('hakui'), { '2026-12-24': '11:00-18:00 440 | 18:00-25:00 660', '2026-12-25': '11:00-18:00 440 | 18:00-27:00 770', '2027-01-07': '11:00-18:00 275 | 18:00-25:00 495', '2027-01-08': '11:00-18:00 275 | 18:00-27:00 550' });
  for (const [from, to] of [['については翌3:00', 'については翌2:00'], ['については翌3:00', 'については翌4:00'], ['B 、Dについては', 'Bについては'], ['B 、Dについては', 'B 、C 、Dについては']]) {
    unsure(convert('hakui', (shop) => {
      const notice = shop.notices.find((item) => norm(item.text).includes(from));
      assert.ok(notice, from);
      notice.text = norm(notice.text).replace(from, to);
    }), ['2026-12-25', '2027-01-08'], '25:00-27:00');
  }
});

test('暦の日ごとの「営業時間」の行', () => {
  const row = convert('ichinoseki');
  days(row, {
    '2026-12-24': '11:00-18:00 280 | 18:00-27:00 380', '2026-12-25': '11:00-18:00 320 | 18:00-29:00 450', '2026-12-31': '11:00-18:00 430 | 18:00-29:00 550',
    '2027-01-04': '11:00-18:00 400 | 18:00-27:00 500', '2027-01-08': '11:00-18:00 400 | 18:00-29:00 500', '2027-01-11': '11:00-18:00 430 | 18:00-27:00 550', '2027-01-17': '11:00-18:00 400 | 18:00-29:00 500', '2027-01-18': '?',
  });
  // 時刻が 1 つ足りない週・表に無い時刻の日は決めない。ほかの週は変わらない
  const week = '翌5:00 翌5:00 翌5:00 翌5:00 翌5:00 翌5:00 翌5:00 D';
  unsure(convert('ichinoseki', swap(week, week.replace('翌5:00 ', ''))), ['2026-12-27', '2026-12-31', '2027-01-02'], '27:00-29:00');
  unsure(convert('ichinoseki', swap(week, week.replace('翌5:00', '翌4:00'))), ['2026-12-27'], '27:00-29:00');
  unsure(convert('ichinoseki', swap('時点の情報となります', '時点の情報となります 。 ※12/31は翌3時閉店となります')), ['2026-12-31'], '27:00-29:00');
});

test('「営業時間:12月25日~1月3日まで9時~翌5時の営業」の期間の日だけ、遅いほうまで', () => {
  const row = convert('kimitsu-nakano');
  days(row, { '2026-12-24': on(row, '2027-01-04'), '2026-12-25': '11:00-18:00 350 | 18:00-29:00 550', '2027-01-03': '11:00-18:00 350 | 18:00-29:00 550', '2027-01-08': '11:00-18:00 350 | 18:00-27:00 550 | 27:00-29:00 ?' });
  assert.match(on(row, '2026-12-24'), /\| 27:00-29:00 \?$/);
  days(row, { '2026-12-25': '11:00-18:00 430 | 18:00-29:00 700', '2027-01-08': '11:00-18:00 430 | 18:00-27:00 700 | 27:00-29:00 ?' }, 'solo');
  const span = (from, to) => (shop) => {
    for (const notice of shop.notices) notice.text = norm(notice.text).replaceAll(from, to);
    for (const page of shop.tables) for (const token of page) token[0] = norm(token[0]).replaceAll(from, to);
  };
  unsure(convert('kimitsu-nakano', span('12月25日~1月3日', '12月27日~1月2日')), ['2026-12-25', '2026-12-26', '2027-01-03'], '27:00-29:00');
  unsure(convert('kimitsu-nakano', span('9時~翌5時', '9時~翌4時')), ['2026-12-25', '2027-01-03'], '27:00-29:00');
});

test('夜の終わりの「日~木 金・土」「(平日)(土日祝)」: 遅いほうの日だけ。祝日・祝前日がどちらか書いていない日は "?"', () => {
  days(convert('oita-mitsuyoshi-inter'), {
    '2026-12-24': '12:00-18:00 220 | 18:00-29:00 300 | 29:00-31:00 ?', '2026-12-25': '12:00-18:00 250 | 18:00-31:00 440', '2026-12-26': '12:00-18:00 250 | 18:00-31:00 440',
    '2026-12-31': '12:00-18:00 250 | 18:00-29:00 440 | 29:00-31:00 ?', '2027-01-01': '12:00-18:00 250 | 18:00-29:00 440 | 29:00-31:00 ?', '2027-01-03': '12:00-18:00 250 | 18:00-29:00 440 | 29:00-31:00 ?', '2027-01-08': '12:00-18:00 220 | 18:00-31:00 300',
  });
  // 「1/3は翌5:00閉店」の日を土曜にずらした写しでは、その日は決めない
  unsure(convert('oita-mitsuyoshi-inter', swap('1/3は翌5:00', '1/2は翌5:00')), ['2027-01-02'], '29:00-31:00');
  const saku = convert('saku');
  for (const date of ['2026-12-24', '2026-12-30', '2026-12-31', '2027-01-08']) assert.match(on(saku, date), /\| 26:00-28:00 \?$/, date);
  for (const [date, price] of [['2026-12-26', 520], ['2027-01-01', 520], ['2027-01-03', 550], ['2027-01-09', 450], ['2027-01-11', 520]]) assert.match(on(saku, date), new RegExp(`\\| 18:00-28:00 ${price}$`), date);
});

test('昼の始まりの「B・D/11:00 A・C/12:00」: 早く始まる列だけ', () => {
  const row = convert('mooka');
  assert.match(on(row, '2026-12-07'), /^11:00-12:00 \? \| 12:00-18:00 230 /);
  assert.match(on(row, '2026-12-12'), /^11:00-18:00 300 /);
  assert.match(on(row, '2026-12-18'), /^11:00-12:00 \? \| 12:00-18:00 230 /);
  assert.match(on(row, '2026-12-25'), /^11:00-18:00 350 /);
});

test('rowMarks: 始まりの時刻は、行の名前が真ん中にあり、列が 1 回ずつ書いてあるときだけ', () => {
  const token = (text, y) => ({ text, top: y - 3, bottom: y + 3 });
  const read = (texts, name = 20, labels = ['A', 'B', 'C', 'D']) => rowMarks({ times: { first: 660, from: 720, to: 1080, late: null, before: 0 }, tokens: texts.map((text, i) => token(text, 10 + i * 10)), names: [token('昼通常', name)], cells: labels.map(() => '300円'), labels })?.starts ?? null;
  assert.deepEqual([...read(['B・D/11:00', 'A・C/12:00', '18:00'])], [['B', 660], ['D', 660], ['A', 720], ['C', 720]]);
  assert.equal(read(['B・D/11:00', 'A・C/12:00', '18:00'], 30), null, '行の名前がずれている');
  assert.equal(read(['B・D/11:00', 'A/12:00', '18:00']), null, 'C が無い');
  assert.equal(read(['B・D/11:00', 'A・B・C/12:00', '18:00']), null, 'B が 2 回');
  assert.equal(read(['11:00', 'A・C/12:00', '18:00']), null, '列の無い時刻');
});

test('マスの「(金曜のみ14時~)」「(12/25は14時~)」「(12/13・20・1/11は翌5時まで)」', () => {
  const row = convert('ikebukuro-nishiguchi-chuo');
  days(row, {
    '2026-12-04': '14:00-18:00 380 | 18:00-31:00 700', '2026-12-05': '11:00-18:00 380 | 18:00-31:00 700', '2026-12-06': '11:00-18:00 380 | 18:00-29:00 700', '2026-12-07': '14:00-18:00 280 | 18:00-29:00 590',
    '2026-12-18': '14:00-18:00 420 | 18:00-31:00 780', '2026-12-19': '11:00-18:00 420 | 18:00-31:00 780', '2026-12-20': '11:00-18:00 420 | 18:00-29:00 780', '2026-12-24': '14:00-18:00 380 | 18:00-29:00 700',
    '2026-12-25': '14:00-18:00 500 | 18:00-31:00 890', '2026-12-26': '11:00-18:00 500 | 18:00-31:00 890', '2027-01-03': '11:00-18:00 500 | 18:00-29:00 890', '2027-01-10': '11:00-18:00 420 | 18:00-31:00 780', '2027-01-11': '11:00-18:00 420 | 18:00-29:00 780',
  });
});

test('マスに書かれた日が暦のその列の日でなければ、その列は決めない。祝日の金曜も決めない', () => {
  const name = 'ikebukuro-nishiguchi-chuo';
  unsure(convert(name, swap('(12/25は', '(12/24は')), ['2026-12-25', '2026-12-26'], '11:00-14:00');
  unsure(convert(name, swap('(1/3は', '(1/4は')), ['2026-12-25', '2027-01-03'], '29:00-31:00');
  // 1/1（金曜・祝日）を C にした写し
  const holiday = convert(name, swap('1/1 1/2 D D D D D D D', '1/1 1/2 D D D D D C D'));
  assert.equal(on(holiday, '2027-01-01'), '11:00-14:00 ? | 14:00-18:00 420 | 18:00-31:00 780');
  assert.equal(on(holiday, '2027-01-08'), '14:00-18:00 420 | 18:00-31:00 780');
});

// 告知の文と、同じページの表の文字の両方に文を足す（実データでは、告知の文は同じ文字から作られている）
const addNote = (more) => (shop) => {
  for (const notice of shop.notices) if (norm(notice.text).includes('時点の情報となります')) notice.text = `${notice.text} ${more} 。`;
  for (const page of shop.tables) {
    const near = page.find((token) => norm(token[0]).includes('時点の情報となります'));
    if (near) page.push([more, near[1], near[2] + 5.5, near[1] + 120, near[2] + 11.5]);
  }
};
const SETTLED = [['hakui', '2026-12-25', '25:00-27:00'], ['ichinoseki', '2026-12-31', '27:00-29:00'], ['kimitsu-nakano', '2026-12-31', '27:00-29:00'], ['oita-mitsuyoshi-inter', '2026-12-25', '29:00-31:00'], ['saku', '2027-01-01', '26:00-28:00'], ['mooka', '2026-12-25', '11:00-12:00'], ['ikebukuro-nishiguchi-chuo', '2026-12-26', '11:00-14:00']];

test('知らない営業時間の文が 1 つでも足されたら、決めない', () => {
  for (const [name, date, text] of SETTLED) unsure(convert(name, addNote('※年末は営業時間が22:00までに変わります')), [date], text);
});

test('店ごと不明にならない営業時間の文でも、足されたら時間を広げない', () => {
  // どれも、ほかの店の表・暦にある文。表の下の※欄に足す。店の金額は残り、広げた時間だけが "?" に戻る
  const addLast = (more) => (shop) => {
    for (const page of shop.tables) {
      const left = Math.min(...page.filter((token) => /^※/.test(norm(token[0]))).map((token) => token[1]));
      const bottom = Math.max(...page.map((token) => token[4]));
      if (Number.isFinite(left)) page.push([more, left, bottom + 12, left + 250, bottom + 20]);
    }
    for (const notice of shop.notices) if (notice.table) notice.text = `${notice.text} ${more}`;
  };
  for (const [more, names] of [
    ['※12月28日~1月3日は翌3時までの営業です', ['hakui', 'ichinoseki', 'oita-mitsuyoshi-inter', 'saku', 'ikebukuro-nishiguchi-chuo']],
    ['※平日は12時OPENとなります', ['hakui', 'ichinoseki', 'kimitsu-nakano', 'oita-mitsuyoshi-inter', 'ikebukuro-nishiguchi-chuo']],
    ['※「C」の営業時間は翌3:00まで、フリータイムは翌2:00までとなります', ['hakui', 'ichinoseki', 'kimitsu-nakano', 'ikebukuro-nishiguchi-chuo']],
  ]) for (const name of names) {
    const [, date, text] = SETTLED.find((item) => item[0] === name);
    const row = convert(name, addLast(more));
    assert.equal(row.status, 'priced', `${name} ${more}`);
    assert.ok(on(row, date).includes(`${text} ?`), `${name} ${more} ${on(row, date)}`);
  }
  // 一関の 12/26（文の期間の外）も、文が何を言っているか読んでいないので広げない
  assert.equal(on(convert('ichinoseki', addLast('※12月28日~1月3日は翌3時までの営業です')), '2026-12-26'), '11:00-18:00 430 | 18:00-27:00 550 | 27:00-29:00 ?');
});

test('営業時間が変わる・異なるというだけの文（時刻が無い）があれば、時間を広げないか店ごと不明にする。関係の無いお知らせでは変わらない', () => {
  const news = (text) => (shop) => { shop.news = [...(shop.news ?? []), { text, date: '2026-12-20' }]; };
  for (const [name, date, text] of SETTLED) {
    const before = convert(name);
    for (const words of ['当面の間、営業時間を短縮しております。', '12月より営業時間を一部変更いたします', '閉店時間を早めております', '店舗営業時間のお知らせ']) {
      const row = convert(name, news(words));
      if (row.reason === 'notice_unclear') continue; // 閉まる話を読み切れない（maneki/closing.mjs）
      assert.equal(row.status, 'priced', `${name} ${words}`);
      assert.ok(on(row, date).includes(`${text} ?`), `${name} ${words} ${on(row, date)}`);
    }
    assert.equal(on(convert(name, news('キッズルーム完備!元気に営業中です。メニューを変更しました。')), date), on(before, date), name);
  }
});

// ---- 2 の条件を 1 つずつ。表は 11:00〜18:00 500 円・18:00〜27:00 700 円・27:00〜29:00 "?"、全部の日がパターン A ----

const CALENDAR = '特別料金表カレンダー ';
const mini = (change = {}) => {
  const { from = '2026-12-01', to = '2027-01-31', marks = { ends: { from: 1620, to: 1740 }, starts: null, cells: [] }, copies = 1, texts = [], blanks = [], calendar = '', hours } = change;
  const plan = (band, group, price) => ({ band, group, rows: [{ days: ['mon'], prices: [price] }] });
  const row = {
    id: 'x', status: 'priced', ...(hours ? { hours } : {}),
    tables: [{ bands: [['11:00', '18:00'], ['18:00', '27:00'], ['27:00', '29:00']].map(([a, b]) => ({ from: a, to: b })), plans: [plan(0, '昼', 500), plan(1, '夜', 700), plan(2, '夜', '?')] }],
    schedule: { regular: { base: '?', periods: [{ from, to, table: 0, label: 'パターンA' }] } },
    settle: { rows: { regular: Array.from({ length: copies }, () => ({ group: '夜', marks })) }, texts, blanks },
  };
  return settleTimes(row, { notices: [{ text: CALENDAR + calendar }] });
};
const OPEN = '11:00-18:00 500 | 18:00-29:00 700';
const SHUT = '11:00-18:00 500 | 18:00-27:00 700';
const DOUBT = `${SHUT} | 27:00-29:00 ?`;
const DATES = '12/6 12/7 12/8 12/9 12/10 12/11 12/12 ';
const CLOSES = '翌3:00 翌3:00 翌3:00 翌3:00 翌3:00 翌5:00 翌5:00 ';

test('dailyCloses: 日付 7 つに時刻が 7 つそろう週だけ。同じ月日に違う時刻があれば決めない', () => {
  const read = (text) => [...dailyCloses({ notices: [{ text }] })];
  assert.deepEqual(read(`${CALENDAR}${DATES}営業時間 ${CLOSES}`), [['12-06', 1620], ['12-07', 1620], ['12-08', 1620], ['12-09', 1620], ['12-10', 1620], ['12-11', 1740], ['12-12', 1740]]);
  assert.deepEqual(read(`${CALENDAR}${DATES}営業時間 ${CLOSES.replace('翌3:00 ', '')}`), [], '時刻が 6 つ');
  assert.deepEqual(read(`${CALENDAR}${DATES}営業時間 ${CLOSES}翌5:00 `), [], '時刻が 8 つ');
  assert.deepEqual(read(`${CALENDAR}${DATES.replace('12/6 ', '')}営業時間 ${CLOSES}`), [], '日付が 6 つ');
  assert.deepEqual(read(`${CALENDAR}${DATES.replace('12/6 ', '')}営業時間 ${CLOSES.replace('翌3:00 ', '')}`), [], 'どちらも 6 つ');
  assert.deepEqual(read(`${DATES}営業時間 ${CLOSES}`), [], '暦の文でない');
  assert.equal(new Map(read(`${CALENDAR}${DATES}営業時間 ${CLOSES.replace('翌3:00', '23:00')}`)).get('12-06'), null, '翌の無い時刻');
  const twice = new Map(read(`${CALENDAR}${DATES}営業時間 ${CLOSES}日 月 ${DATES}営業時間 ${CLOSES.replace('翌3:00', '翌5:00')}`));
  assert.equal(twice.get('12-06'), null, '同じ日に違う時刻');
  assert.equal(twice.get('12-07'), 1620);
});

test('settleTimes: 日ごとの営業時間・期間の営業時間', () => {
  const daily = mini({ calendar: `${DATES}営業時間 ${CLOSES}` });
  days(daily, { '2026-12-05': DOUBT, '2026-12-06': SHUT, '2026-12-10': SHUT, '2026-12-11': OPEN, '2026-12-13': DOUBT });
  const span = '営業時間:12月25日~1月3日まで9時~翌5時の営業となります';
  days(mini({ texts: [span] }), { '2026-12-24': DOUBT, '2026-12-25': OPEN, '2027-01-03': OPEN, '2027-01-04': DOUBT });
  days(mini({ texts: [span.replace('9時', '12時')] }), { '2026-12-25': DOUBT, '2027-01-03': DOUBT }); // 表の始まり（11:00）より遅い始まり
  days(mini({ texts: [span], to: '2027-01-02' }), { '2026-12-25': DOUBT, '2027-01-02': DOUBT }); // 期間の終わりが暦に無い
  days(mini({ texts: [span], from: '2026-12-26' }), { '2026-12-26': DOUBT, '2027-01-03': DOUBT }); // 期間の始まりが暦に無い
  days(mini({ texts: [span], to: '2027-01-02', calendar: `${DATES}営業時間 ${CLOSES}` }), { '2026-12-06': DOUBT, '2026-12-11': DOUBT }); // 暦と合わない期間の文があれば、日ごとの行も使わない
  // 日ごとの行と期間の文が食い違う日は決めない
  days(mini({ texts: [span.replace('12月25日', '12月10日')], calendar: `${DATES}営業時間 ${CLOSES}` }), { '2026-12-09': SHUT, '2026-12-10': DOUBT, '2026-12-11': OPEN, '2026-12-13': OPEN });
  // 営業時間を読み終えている店・夜の行が 2 つある表・知らない文・変わるという文のある店は、広げない
  days(mini({ texts: [span], hours: [{}] }), { '2026-12-25': DOUBT });
  days(mini({ texts: [span], copies: 2 }), { '2026-12-25': DOUBT });
  days(mini({ texts: [span, '※平日は12時OPENとなります'] }), { '2026-12-25': DOUBT });
  days(mini({ texts: [span, '※期間中、日により営業時間が異なります'] }), { '2026-12-25': DOUBT });
});

test('settleTimes: 「日~木|金・土」の祝日・祝前日、暦の題の文が 2 つ', () => {
  const blanks = [{ from: 1620, to: 1740, tag: '日~木|金・土' }];
  // 2027-03-21（日曜）は春分の日。前の日の土曜は祝前日、2027-01-01（金曜）は祝日
  days(mini({ from: '2026-12-31', to: '2027-03-31', marks: null, blanks }), { '2027-01-01': DOUBT, '2027-01-07': DOUBT, '2027-01-08': OPEN, '2027-01-09': OPEN, '2027-03-13': OPEN, '2027-03-19': OPEN, '2027-03-20': DOUBT, '2027-03-21': DOUBT });
  const marks = { ends: null, starts: null, cells: [{ label: 'A', after: 1740 }] };
  const said = 'Aについては翌5:00閉店となります';
  days(mini({ marks, texts: [said] }), { '2026-12-25': OPEN });
  days(mini({ marks, texts: [said, 'Bについては翌3:00閉店となります'] }), { '2026-12-25': DOUBT });
  days(mini({ marks, texts: [said.replace('A', 'B')] }), { '2026-12-25': DOUBT });
  // A のマスの時刻は翌4:00 で、翌5:00 と書いてあるのは B だけ
  days(mini({ marks: { ...marks, cells: [{ label: 'A', after: 1680 }, { label: 'B', after: 1740 }] }, texts: [said.replace('A', 'B')] }), { '2026-12-25': DOUBT });
});

// ---- 3. 休業日の分だけ見出しの足りない週 ----

const WEEK = '12/27 12/28 12/29 12/30 12/31 1/1 1/2 ';
test('休業日の数だけ見出しが足りず、残りが全部同じ見出しの週。休業日は "?" のまま', () => {
  const row = convert('akishima-minamiguchi');
  days(row, { '2026-12-26': '12:00-18:00 530 | 18:00-29:00 750', '2026-12-27': '12:00-18:00 530 | 18:00-29:00 750', '2026-12-31': '12:00-18:00 530 | 18:00-29:00 750', '2027-01-01': '?', '2027-01-02': '12:00-18:00 530 | 18:00-29:00 750', '2027-01-04': '12:00-18:00 450 | 18:00-29:00 630' });
  const week = ['2026-12-27', '2026-12-28', '2026-12-31', '2027-01-01', '2027-01-02'];
  for (const [from, to] of [[`${WEEK}D D D D D D `, `${WEEK}D D D D D `], [`${WEEK}D D D D D D `, `${WEEK}D D D D C C `], ['※1月1日は誠に', '※1月9日は誠に']]) {
    const edited = convert('akishima-minamiguchi', swap(from, to));
    for (const date of week) assert.ok(['?', '店ごと不明'].includes(on(edited, date)), `${to} ${date} ${on(edited, date)}`);
  }
});

test('closedInWeek: 数が合い、見出しが 1 種類の週だけ補う', () => {
  const closed = /^1月\d日は休業$/;
  const read = (labels, note = '※1月1日は休業 。') => closedInWeek(`日 月 火 水 木 金 土 ${WEEK}${labels} ${note}`, closed);
  assert.deepEqual(read('D D D D D D'), { text: `日 月 火 水 木 金 土 ${WEEK}D D D D D D D ※1月1日は休業 。`, days: ['1/1'] });
  for (const labels of ['D D D D D D D', 'D D D D D', 'D D D D D C', 'C D D D D D']) assert.equal(read(labels), null, labels);
  assert.equal(read('D D D D D D', '※1月3日は休業 。'), null, 'ほかの週の休業日');
  assert.equal(closedInWeek(`日 月 火 水 木 金 土 ${WEEK.replace('12/27 ', '')}D D D D D D ※1月1日は休業 。`, closed), null, '日付が 6 つ');
  assert.equal(read('D D D D D D', '※1月1日は休業かもしれません 。'), null, '知らない文');
  assert.equal(read('D D D D D D', '※1月1日は休業 。 ※1月2日は休業 。'), null, '休業日が 2 日');
});
