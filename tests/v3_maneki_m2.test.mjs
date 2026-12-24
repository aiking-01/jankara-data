// まねきねこの「決まらない時間・日だけ "?" にする読み方」（scripts/v3/maneki/partial.mjs）と、「料金に使わない所の知らない文」
// （scripts/v3/maneki/unlisted.mjs）の試験。公式には行かない。見本は実データの写しと、それを試験の中で書き換えた写し。
// 期待する金額・帯・日は、公式の表の文字と座標から人が読んだもの。
// 実行: node --test tests/v3_maneki_m2.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';
import { partialRules, splitOverlap, weekdaySlotName } from '../scripts/v3/maneki/partial.mjs';
import { beforeCalendar, calendarWord, isStoreName, planNote, sharedNews, unreadToken } from '../scripts/v3/maneki/unlisted.mjs';

const { today, shops } = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-m2-20261224.json', import.meta.url), 'utf8'));
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '');
const convert = (name, edit = () => {}) => {
  const shop = structuredClone(shops[`mn-${name}-store`]);
  edit(shop);
  const row = convertShop(`mn-${name}-store`, shop, { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
// その日の会員の金額を「11:00-18:00 300 | 18:00-31:00 500」の形で返す。表の無い日は "?"
const on = (row, date) => {
  assert.equal(row.status, 'priced', row.detail);
  const at = row.schedule.regular.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? row.schedule.regular.base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  assert.ok(table.plans.every((plan) => plan.rows.every((item) => item.prices[1] === '?')), '一般の金額は公式の表に無い');
  return table.plans.map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => item.prices[0]).join(' ')}`).join(' | ');
};
const unread = (row, detail, note) => {
  assert.equal(row.status, 'unknown', `読まないはずの写しに金額が出た: ${note ?? ''}`);
  if (detail) assert.match(row.detail, detail);
};
const page = (shop) => shop.tables.findIndex((raw) => raw?.some((token) => norm(token[0]).includes('パターンごと料金')));
const find = (shop, text, nth = 0) => {
  const token = shop.tables[page(shop)].filter((item) => norm(item[0]) === text)[nth];
  assert.ok(token, `見本に「${text}」が無い`);
  return token;
};
const inTable = (from, to, nth = 0) => (shop) => {
  const token = find(shop, from, nth);
  if (to === null) shop.tables[page(shop)].splice(shop.tables[page(shop)].indexOf(token), 1);
  else token[0] = to;
};
// 表の文字 near から dx・dy だけ離れた所に、文字を 1 つ足す
const put = (text, near, { nth = 0, dx = 0, dy = 0 } = {}) => (shop) => {
  const token = find(shop, near, nth);
  const [x, y] = [(token[1] + token[3]) / 2 + dx, (token[2] + token[4]) / 2 + dy];
  shop.tables[page(shop)].push([text, x - text.length * 1.5, y - 3, x + text.length * 1.5, y + 3]);
};
const inCalendar = (edit) => (shop) => {
  const notice = shop.notices.find((item) => item.text.normalize('NFKC').includes('特別料金表カレンダー') && !item.table);
  const text = notice.text.normalize('NFKC');
  notice.text = edit(text);
  assert.notEqual(notice.text, text, '見本が変わっていない');
};

// ---- 昼と夜の時間帯の重なり ----

test('昼と夜の時間帯が重なる表: 重なる時間だけが "?"。昼だけの時間・夜だけの時間は表のとおり', () => {
  const hamura = convert('hamura-ekimae');
  assert.equal(on(hamura, '2026-12-24'), '12:00-18:00 500 | 18:00-20:00 ? | 20:00-29:00 750');
  assert.equal(on(hamura, '2027-01-04'), '12:00-18:00 450 | 18:00-20:00 ? | 20:00-29:00 700');
  assert.equal(on(hamura, '2027-01-12'), '?'); // 暦の「通常」は表に無い
  const takazeki = convert('takasaki-takazeki');
  assert.equal(on(takazeki, '2026-12-19'), '11:00-18:00 390 | 18:00-20:00 ? | 20:00-29:00 520');
  assert.equal(on(takazeki, '2026-12-31'), '11:00-18:00 450 | 18:00-20:00 ? | 20:00-29:00 600');
});

test('重なりの分け方: 昼が先に始まって先に終わる 2 行だけ。片方がもう片方に入る・翌日の昼に掛かる・列ごとに時間帯が違う形は分けない', () => {
  const row = (group, from, to, more = {}) => ({ group, window: { from, to }, cells: [300, 400], ...more });
  assert.deepEqual(splitOverlap([row('昼', '11:00', '20:00'), row('夜', '18:00', '29:00')]).map((item) => [item.window.from, item.window.to, ...item.cells]), [
    ['11:00', '18:00', 300, 400], ['18:00', '20:00', '?', '?'], ['20:00', '29:00', 300, 400],
  ]);
  for (const rows of [
    [row('昼', '11:00', '18:00'), row('夜', '18:00', '29:00')], // 重ならない
    [row('昼', '11:00', '30:00'), row('夜', '18:00', '29:00')], // 夜が昼に入る
    [row('昼', '11:00', '20:00'), row('夜', '11:00', '29:00')], // 始まりが同じ
    [row('昼', '11:00', '20:00'), row('夜', '18:00', '36:00')], // 翌日の昼に掛かる
    [row('昼', '11:00', '20:00'), row('夜', '18:00', 'CLOSE')],
    [row('夜', '11:00', '20:00'), row('昼', '18:00', '29:00')],
    [row('昼', '11:00', '20:00'), row('夜', '18:00', '29:00', { parts: [] })],
    [row('昼', '11:00', '20:00')],
  ]) assert.equal(splitOverlap(rows), null);
  // 重なる時間に金額が同じでも、どちらの料金か書いていないので "?"
  assert.deepEqual(splitOverlap([row('昼', '11:00', '20:00'), row('夜', '18:00', '29:00')])[1].cells, ['?', '?']);
});

// ---- 平日だけの開店・閉店 ----

test('平日だけ開店の遅い表: 平日の時間帯を切る。祝日と 12/29〜1/3 の平日は、平日に含むか書いていないので、時間の違う所だけ "?"。土日は表のとおり', () => {
  const ekimae = convert('hachioji-ekimae');
  assert.equal(on(ekimae, '2026-12-24'), '12:00-18:00 390 | 18:00-29:00 750');
  assert.equal(on(ekimae, '2026-12-26'), '11:00-18:00 400 | 18:00-29:00 990');
  assert.equal(on(ekimae, '2026-12-28'), '12:00-18:00 400 | 18:00-29:00 990');
  const misakicho = convert('hachioji-misakicho');
  assert.equal(on(misakicho, '2026-12-24'), '14:00-18:00 390 | 18:00-29:00 750');
  assert.equal(on(misakicho, '2027-01-02'), '12:00-18:00 400 | 18:00-29:00 990');
  for (const date of ['2026-12-29', '2026-12-31', '2027-01-01']) {
    assert.equal(on(ekimae, date), '11:00-12:00 ? | 12:00-18:00 400 | 18:00-29:00 990', date);
    assert.equal(on(misakicho, date), '12:00-14:00 ? | 14:00-18:00 400 | 18:00-29:00 990', date);
  }
  assert.equal(on(ekimae, '2027-01-11'), '11:00-12:00 ? | 12:00-18:00 390 | 18:00-29:00 750');
  assert.equal(on(misakicho, '2027-01-11'), '12:00-14:00 ? | 14:00-18:00 390 | 18:00-29:00 750');
});

test('行の名前の「平日15時開店」「平日29時閉店」: 平日の時間帯を切る。0 円の欄は "?"', () => {
  const row = convert('hiroshima-ebisudori');
  assert.equal(on(row, '2026-12-24'), '15:00-18:00 ? | 18:00-29:00 700'); // A の昼は 0 円
  assert.equal(on(row, '2026-12-25'), '15:00-18:00 330 | 18:00-29:00 700');
  assert.equal(on(row, '2026-12-26'), '11:00-18:00 330 | 18:00-31:00 700');
  assert.equal(on(row, '2026-12-30'), '11:00-15:00 ? | 15:00-18:00 330 | 18:00-29:00 700 | 29:00-31:00 ?');
  assert.deepEqual(weekdaySlotName('昼(平日15時開店)通常'), { name: '昼通常', weekday: { open: 900 } });
  for (const text of ['昼(平日15時開店)', '昼(平日15時閉店)通常', '昼(15時開店)通常', '昼(平日15時開店)フリータイム', '昼(平日15時開店)通常500円']) assert.equal(weekdaySlotName(text), null, text);
  // 「通常」が無ければ、30 分の通常の料金と決められない。時刻が行の時間帯の外なら、行と合わないので読まない
  unread(convert('hiroshima-ebisudori', inTable('通常', null, 1)));
  unread(convert('hiroshima-ebisudori', inTable('15時開', '19時開')));
});

test('見出しの中の「※平日は 12時OPEN」: 表の下に同じ時刻の文があるときだけ外す', () => {
  unread(convert('hachioji-ekimae', inTable('※平日は12時OPENとなります', null)));
  unread(convert('hachioji-ekimae', inTable('※平日は12時OPENとなります', '※平日は13時OPENとなります')));
  unread(convert('hachioji-ekimae', inTable('※平日は', '※12/31は')));
  unread(convert('hachioji-ekimae', inTable('※平日は未実施', '※平日は室料2割増')));
});

test('営業時間の文: 決まった形だけを読む。言い足した文・ほかの時刻は店ごと読まない', () => {
  for (const text of ['※平日は14時OPENとなります', '※平日は14時OPENとなります。', '※12月28日~1月3日は翌3時までの営業です。']) assert.ok(partialRules(text), text);
  for (const text of ['※平日は25時OPENとなります', '※平日は3時OPENとなります', '※平日は14時OPENとなりますが12/31は休みです', '※平日・祝日は14時OPENとなります',
    '※12月28日~1月3日は3時までの営業です', '※12月28日~1月3日は翌3時までの営業です。室料は2割増です', '※年末年始は翌3時までの営業です']) assert.equal(partialRules(text), null, text);
  unread(convert('hachioji-misakicho', inTable('※平日は14時OPENとなります', '※平日は14時OPENの場合があります')), /pattern-note/);
});

test('期間を書いた閉店の時刻（玉野店）: 書かれた日だけを翌3時で切る。期間が暦に無ければ読まない', () => {
  const row = convert('tamano');
  assert.equal(on(row, '2026-12-27'), '11:00-18:00 385 | 18:00-29:00 462');
  for (const date of ['2026-12-28', '2026-12-31', '2027-01-03']) assert.equal(on(row, date), '11:00-18:00 385 | 18:00-27:00 462', date);
  assert.equal(on(row, '2027-01-04'), '11:00-18:00 385 | 18:00-29:00 462');
  const text = '※12月28日~1月3日は翌3時までの営業です';
  const shifted = convert('tamano', inTable(text, '※12月30日~1月1日は翌2時までの営業です'));
  assert.equal(on(shifted, '2026-12-29'), '11:00-18:00 385 | 18:00-29:00 462');
  assert.equal(on(shifted, '2026-12-30'), '11:00-18:00 385 | 18:00-26:00 462');
  unread(convert('tamano', inTable(text, '※12月28日~3月3日は翌3時までの営業です')), /pattern-note|pattern-day/);
  // 表の終わり（翌5時）より遅い閉店は、前からの決まり（閉店が遅い日だけの話）で時間帯を変えない。翌5時より後に金額は出ない
  assert.equal(on(convert('tamano', inTable(text, '※12月28日~1月3日は翌7時までの営業です')), '2026-12-28'), '11:00-18:00 385 | 18:00-29:00 462');
});

// ---- 途中の曜日から始まる暦（料金表と同じページ） ----

test('火曜の 1 日から始まる暦（亀有南口店）: 日付と曜日の列が合うときだけ読む', () => {
  const row = convert('kameari-minamiguchi');
  assert.equal(on(row, '2026-12-01'), '12:00-18:00 300 | 18:00-31:00 500');
  assert.equal(on(row, '2026-12-05'), '12:00-18:00 330 | 18:00-31:00 630');
  assert.equal(on(row, '2026-12-25'), '12:00-18:00 350 | 18:00-31:00 680');
  assert.equal(on(row, '2027-01-12'), '?');
  // 最初の週の日付が 1 日ずつずれた写し（列の曜日と合わない）
  unread(convert('kameari-minamiguchi', (shop) => {
    for (const token of shop.tables[page(shop)]) { const m = /^12\/([1-5])$/.exec(norm(token[0])); if (m) token[0] = `12/${Number(m[1]) + 1}`; }
  }));
  // 暦の日付を全部 1 日ずらした写し（日付は続いているが、曜日の列と合わない）
  unread(convert('kameari-minamiguchi', (shop) => {
    for (const token of shop.tables[page(shop)]) {
      const m = /^(\d{1,2})\/(\d{1,2})$/.exec(norm(token[0]));
      if (m) { const next = new Date(Date.UTC(Number(m[1]) > 6 ? 2026 : 2027, Number(m[1]) - 1, Number(m[2]) + 1)); token[0] = `${next.getUTCMonth() + 1}/${next.getUTCDate()}`; }
    }
  }));
  // 暦のどの日のマスでもない所（題の左・題の上・曜日の行の左）の文
  for (const [near, dx, dy] of [['特別料金表カレンダー', -90, 0], ['特別料金表カレンダー', 60, -13], ['日', -60, 0]]) {
    unread(convert('kameari-minamiguchi', put('※12/31は別料金', near, { dx, dy })), null, `${near} ${dx},${dy}`);
  }
  unread(convert('kameari-minamiguchi', inTable('、店舗毎でのコースやパックは店舗までお問い合わせくださいませ', '、12/31の料金は店舗までお問い合わせくださいませ')));
});

// ---- 料金に使わない所の、知らない文 ----

const TALK = ['※12/31は別料金となります', '※12/31は室料2割増', '12/31は18時閉店', '年末年始は2割増', '12/31は翌2時まで', '12/31はD', '12/31 CLOSE', '大晦日はお休みです'];

test('載せないプランの行の中の知らない文: 名前・時間帯・単位・金額・列の外のどこにあっても、店ごと読まない', () => {
  assert.equal(on(convert('hamura-ekimae'), '2026-12-31'), '12:00-18:00 500 | 18:00-20:00 ? | 20:00-29:00 750');
  for (const plan of ['まふ', '朝うた']) {
    for (const text of TALK) for (const dx of [0, 65, 130, 200, 380, 450]) unread(convert('hamura-ekimae', put(text, plan, { dx, dy: 9 })), null, `${plan} +${dx} ${text}`);
  }
});

test('題と見出しの間・見出しの行の外の知らない文があれば読まない', () => {
  for (const text of TALK) {
    unread(convert('hamura-ekimae', put(text, 'コース名', { dy: -11 })), null, `見出しの上 ${text}`);
    unread(convert('hamura-ekimae', put(text, 'コース名', { dx: 450 })), null, `見出しの右 ${text}`);
    unread(convert('tamano', put(text, 'コース名', { dx: 200, dy: -10 })), null, `見出しの上 ${text}`);
  }
});

test('載せないプランの行の、そのプランの金額・実施・受付だけの文は読んでよい', () => {
  const base = on(convert('hamura-ekimae'), '2026-12-31');
  for (const text of ['未実施', '12/31は未実施', '土日祝のみ']) assert.equal(on(convert('hamura-ekimae', put(text, 'まふ', { dx: 200, dy: 9 })), '2026-12-31'), base, text);
});

test('読んでよいと決めた文は、部品が全部そろったときだけ（東村山駅前店・名古屋中川店）', () => {
  const higashimurayama = convert('higashimurayama-ekimae');
  assert.equal(higashimurayama.status, 'priced');
  unread(convert('higashimurayama-ekimae', inTable('、ZEROカラ・小中学生グループのお客様は', '、全部のお客様は')));
  unread(convert('higashimurayama-ekimae', inTable('、ZEROカラ・小中学生グループのお客様は', null)));
  assert.equal(convert('nagoya-nakagawa').status, 'priced');
  unread(convert('nagoya-nakagawa', inTable('30分税込110円です', '30分税込500円増です')));
});

// 30 分の行（昼通常・夜通常）の始まりの時刻を書き換える
const slotStart = (group, clock) => (shop) => {
  const raw = shop.tables[page(shop)];
  const [x, y] = [(token) => (token[1] + token[3]) / 2, (token) => (token[2] + token[4]) / 2];
  const usual = raw.filter((token) => norm(token[0]) === '通常' && raw.some((other) => norm(other[0]) === group && Math.abs(x(other) - x(token)) < 8 && y(token) - y(other) > 0 && y(token) - y(other) < 25))[0];
  const head = raw.find((token) => /^時間帯?$/.test(norm(token[0])));
  const times = raw.filter((token) => /^\d{1,2}:\d{2}$/.test(norm(token[0])) && Math.abs(x(token) - x(head)) < 15 && y(token) < y(usual) && y(token) > y(usual) - 45).sort((a, b) => y(b) - y(a));
  times[0][0] = clock;
};

test('「平日9時オープン」などの開店の文は、表の昼の始まりがその後のときだけ読む（宇都宮簗瀬店・保谷南口店）', () => {
  assert.equal(convert('utsunomiya-yanase').status, 'priced');
  assert.equal(convert('hoya-minamiguchi').status, 'priced');
  unread(convert('utsunomiya-yanase', inTable('平日9時', '平日13時')));
  // 昼の始まりが 9 時より前の表では、平日の 9 時まで営業していないかもしれない
  for (const name of ['utsunomiya-yanase', 'hoya-minamiguchi']) unread(convert(name, slotStart('昼', '8:00')), /pattern-plan-note/, name);
});

test('暦の中の知らない文: 題の前・題と曜日の間・週の間・終わりのどこにあっても読まない', () => {
  const base = on(convert('aikou-ishida'), '2026-12-31');
  assert.notEqual(base, '?');
  for (const text of ['12/31は18時閉店', '大晦日は早めに閉店', '12/31は別料金']) {
    unread(convert('aikou-ishida', inCalendar((raw) => `${text} ${raw}`)), null, `題の前 ${text}`);
    unread(convert('aikou-ishida', inCalendar((raw) => raw.replace('カレンダー ', `カレンダー ${text} `))), null, `題の後 ${text}`);
    unread(convert('aikou-ishida', inCalendar((raw) => raw.replace(' 12/27 ', ` ${text} 12/27 `))), null, `週の間 ${text}`);
  }
  // 料金表と同じページの暦（座標で読む）
  for (const text of ['12/31は18時閉店', '大晦日は早めに閉店', '※12/31は別料金']) {
    for (const [near, dy] of [['特別料金表カレンダー', 0], ['12/27', 0], ['12/31', 6]]) unread(convert('kameari-minamiguchi', put(text, near, { dx: 120, dy })), null, `${near} ${text}`);
  }
});

test('暦の題の前後の店名・週の中の語: 決めた形だけ', () => {
  for (const text of ['諫早店', '長崎思案橋ANNEX店', '【いわき駅前2号店】', '横浜本店']) assert.ok(isStoreName(text), text);
  for (const text of ['12/31は18時閉店', '大晦日は早めに閉店', '【12/31は18時閉店】', '【12/31休み諫早店】', '全店', '年末年始']) assert.ok(!isStoreName(text), text);
  assert.equal(beforeCalendar('年末年始'), null);
  assert.equal(beforeCalendar('年末年始は休業'), '年末年始は休業');
  assert.equal(calendarWord(['12/27', 'A', '通常', '週末', '昼A/夜B', '日', '特別'], ['特別']), null);
  assert.equal(calendarWord(['12/27', 'A', '2割増'], []), '2割増');
});

test('載せないプランの注記と同じ高さに並んだ別の文も、1 つずつ確かめる', () => {
  const add = (text) => (shop) => {
    const raw = shop.tables[page(shop)];
    const y = Math.max(...raw.map((token) => token[4])) + 12;
    raw.push(['※混雑時はフリータイムの組数を制限します', 60, y, 200, y + 8]);
    if (text) raw.push([text, 230, y, 330, y + 8]);
  };
  assert.equal(convert('hamura-ekimae', add()).status, 'priced');
  unread(convert('hamura-ekimae', add('※12/31は別料金となります')), /pattern-note/);
});

// 表の文字 near から dx・dy の所に、折り返した文を 1 行ずつ足す（行の高さは 9）
const fold = (lines, near, at = {}) => (shop) => lines.forEach((text, i) => put(text, near, { ...at, dy: (at.dy ?? 0) + i * 9 })(shop));

test('折り返した文: 日付（曜日・期間）と時刻が別の文字に分かれていても、載せないプランのマスの中の営業時間の文を読まない', () => {
  for (const lines of [['12/31は', '18時まで'], ['12/31は', '翌2時まで'], ['1/1~1/3は', '11:00から'], ['年末年始は', '22時まで'], ['土・日', '12月26日~1月', '1日', '以外は14時から']]) {
    for (const name of ['hamura-ekimae', 'takasaki-takazeki']) {
      for (const [near, dy] of [['朝うた', -4], ['朝うた', 3], ['まふ', -9], ['まふ', 3]]) {
        for (const dx of [194, 386]) unread(convert(name, fold(lines, near, { dx, dy })), null, `${name} ${near} ${dx},${dy} ${lines.join('/')}`);
      }
    }
  }
});

test('2 つの行にまたがって折り返した文も読まない（どの高さから始まっても）', () => {
  for (let dy = -60; dy <= -5; dy += 1) unread(convert('hamura-ekimae', fold(['12/31は', '18時まで'], 'まふ', { dx: 194, dy })), null, `${dy}`);
});

test('行の端: 最後の行と「※表記は全て税込」の間、見出しと最初の行の間の文字も、どの高さにあっても見落とさない', () => {
  for (const name of ['hamura-ekimae', 'tamano']) {
    for (const text of ['12/31は別料金', '大晦日は休業']) {
      for (let dy = -24; dy <= -5; dy += 1) unread(convert(name, put(text, '※表記は全て税込かつ', { dx: 60, dy })), null, `${name} 終わり ${dy} ${text}`);
      for (let dy = 5; dy <= 30; dy += 1) unread(convert(name, put(text, 'コース名', { dx: 190, dy })), null, `${name} 見出しの下 ${dy} ${text}`);
    }
  }
});

test('曜日・期間の語の文: 30 分の行との間の「年末年始は700円」、名前・時間帯・単位の欄の「平日は14時から」は、日付のある文と同じに読まない', () => {
  for (const text of ['12/31 500円', '年末年始は700円', '土日祝は700円']) {
    for (const dx of [194, 386]) unread(convert('hamura-ekimae', put(text, '昼フリー', { dx, dy: -19 })), /pattern-(?:plan|row)-note/, `${dx} ${text}`);
  }
  unread(convert('hamura-ekimae', fold(['年末年始は', '700円'], '昼フリー', { dx: 194, dy: -19 })), /pattern-plan-note/);
  for (const text of ['年末年始CLOSE', '年末年始はD', '年末年始は22時まで', '平日は14時から', '土日祝は18時まで']) {
    for (const near of ['まふ', '朝うた']) for (const dx of [0, 65, 130]) unread(convert('hamura-ekimae', put(text, near, { dx, dy: 9 })), null, `${near} +${dx} ${text}`);
  }
});

test('1 行に「。」や同じ高さで続いた別の文: 載せないプランの話として捨てない', () => {
  const below = (...texts) => (shop) => {
    const raw = shop.tables[page(shop)];
    const y = Math.max(...raw.map((token) => token[4])) + 12;
    texts.forEach((text, i) => raw.push([text, 60 + i * 170, y, 200 + i * 170, y + 8]));
  };
  const base = on(convert('tamano'), '2026-12-31');
  for (const text of ['※まふは未実施です。', '※12/31のまふは未実施です。', '※フリータイムは3時間保障です。', '※土日祝は昼フリータイムではなく、3時間パックとなります。', '※まふは学生証の提示が必要です']) {
    assert.equal(on(convert('tamano', below(text)), '2026-12-31'), base, text);
  }
  for (const text of ['※まふは未実施です。12/31は別料金となります。', '※朝うたは未実施です。年末年始は別料金です', '※12/31のまふは未実施です。大晦日はお休みです', '※まふは未実施となります12/31は18時まで',
    '※昼フリータイム未実施12/31は18時まで', '※まふは未実施、12/31はD', '※まふは未実施、大晦日はお休み',
    '※12/31は18時まで、夜フリータイムは未実施となります', '※12/31 11:00~18:00、フリータイム未実施', '※年末年始は料金・フリータイムが変更となります', '※まふは未実施、年末年始は料金変更']) unread(convert('tamano', below(text)), /pattern-note/, text);
  for (const text of ['12/31は別料金', '12/31は18時まで', '年末年始は20時まで', '12/31はD']) {
    unread(convert('tamano', below('※Dのまふは24時からの実施となります', text)), /pattern-note/, text);
    unread(convert('tamano', below(text, 'まふは24時からの実施となります')), /pattern-note/, text);
    unread(convert('tamano', below('※Dのまふは24時から', text)), /pattern-note/, text);
  }
});

test('暦の最後の文に続いた、※ の無い別の文: 載せないプランの話として捨てない', () => {
  const plan = '※12/5,6,12,13は昼フリータイムは未実施となります';
  const base = on(convert('aikou-ishida'), '2026-12-31');
  assert.equal(on(convert('aikou-ishida', inCalendar((raw) => `${raw} ${plan}`)), '2026-12-31'), base);
  for (const text of ['12/31は18時まで', '12/31は別料金', '12/31は休み', '12/31→D', '12/31はD']) {
    unread(convert('aikou-ishida', inCalendar((raw) => `${raw} ${plan} ${text}`)), /calendar-note/, text);
    unread(convert('aikou-ishida', inCalendar((raw) => `${raw} ※12月25日~1月5日まで24時間営業 ${text}`)), /calendar-note/, text);
  }
});

test('書き方の揺れ: 「〜」・組数制限・「未達」・題の横の「会員」・日付だけが変わった決まった文は、店ごと不明にしない', () => {
  const base = on(convert('hamura-ekimae'), '2026-12-31');
  for (const [text, dx] of [['〜', 65], ['※組数制限の可能性有', 194], ['未達', 194]]) assert.equal(on(convert('hamura-ekimae', put(text, 'まふ', { dx, dy: 9 })), '2026-12-31'), base, text);
  assert.equal(convert('kameari-minamiguchi', put('会員', '特別料金表カレンダー', { dx: 90 })).status, 'priced');
  assert.equal(convert('nagoya-nakagawa', inTable('1月4日-1月7日', '2月8日-2月12日')).status, 'priced');
  // 金額や時刻が変わった文、部品が離れた所にある文は、同じ文ではない
  unread(convert('nagoya-nakagawa', inTable('30分税込110円です', '30分税込220円です')));
  unread(convert('hoya-minamiguchi', inTable('以外は9時オープ', '以外は14時オープ')));
});

test('どの読み方も見なかった文字があれば、その文字を返す', () => {
  const [a, b] = [{ text: 'A' }, { text: '12/31は別料金' }];
  assert.equal(unreadToken([a, b], new Set([a]), new Set()), '12/31は別料金');
  assert.equal(unreadToken([a, b], new Set([a]), new Set([b])), null);
});

// 載せないプランの注記に、店全体の時短・別料金が同居した文（どれも、前は 30 分の金額が残った）
const SHARED = ['※12/31は18時までとなり夜フリータイムは未実施です', '※フリータイム未実施(12/31は18時まで)', '※1/1は朝うたなし、12時から', '※12/31~1/3はフリータイム未実施、600円となります',
  '※12/31は夜フリータイム未実施で22時まで', '※年末年始は夜フリータイム未実施で翌2時まで', '※1/1は朝うたの実施はなく15時から', '※1/1は12時からとなりますので朝うたは未実施です',
  '※12/31はフリータイム未実施で18時までです', '※12/31はフリータイム未実施・18時まで', '※12/31は夜フリータイムなし 18時まで', '※まふは未実施、12/31~1/3は600円', '※フリータイム未実施の日は料金が変更となります',
  '※12/31は朝うた未実施12時から', '※まふは金・土のみ、12/31は18時まで', '※12/31(18時まで)は夜フリータイム未実施', '※年末年始は600円、フリータイムは未実施', '※12/31はフリータイム未実施、ご利用中止', '※12/31はフリータイムも18時まで',
  '※フリータイム中止の日は早じまいが必要です', '※朝うたは中止し早めに閉めます',
  // プランの曜日のあとに「、」・空白で別の日の時短・料金が続く
  '※夜フリータイムは金・土・祝前日、12/31は18時まで', '※まふは金・土、12/31は22時まで', '※朝うたは平日、1/1は12時から', '※ZEROカラは平日、年末年始は料金が変更となります', '※フリータイムは12/30、12/31は18時まで',
  '※フリータイムは平日、12/31~1/3は600円', '※夜フリータイムは金・土 12/31は18時まで', '※夜フリータイムは金・土のみ12/31は18時まで', '※フリータイムは平日,12/31は18時まで',
  // 日を料金の区分・別の日の扱いに当てる
  '※12/31はA、フリータイムは未実施', '※12/31はAパターン、夜フリータイムは未実施', '※12/31~1/3はAの期間、夜フリータイムは未実施', '※年末年始はA、まふは23:00~', '※金・土・祝前日はC、フリータイムは未実施です',
  '※12/31 D、フリータイム未実施', '※12/31(D)、フリータイム未実施', '※Dは12/31、フリータイム未実施', '※12/31は週末、フリータイムは未実施', '※12/29~1/3はフリータイム未実施、価格が変わります', '※12/29~1/3はフリータイム未実施、別途500円'];

test('載せないプランの注記に、日付の時短・別料金が同居する文: 句の切れ目がどこでも、店ごと読まない（表の下・暦の下）', () => {
  const below = (text) => (shop) => {
    const raw = shop.tables[page(shop)];
    const y = Math.max(...raw.map((token) => token[4])) + 12;
    raw.push([text, 60, y, 260, y + 8]);
  };
  for (const text of SHARED) {
    for (const name of ['tamano', 'hamura-ekimae']) unread(convert(name, below(text)), /pattern-note/, `${name} ${text}`);
    unread(convert('aikou-ishida', inCalendar((raw) => `${raw} ${text}`)), /calendar-note/, text);
  }
});

test('お知らせの「まふは未実施、12/31~1/3は600円」: 書かれた日の金額を出さない', () => {
  const news = (text) => (shop) => { shop.news = [{ date: '2026-12-20', text }]; };
  const base = convert('aikou-ishida', news('朝うたは未実施です'));
  for (const text of ['まふは未実施、12/31~1/3は600円', '12/31~1/3はフリータイム未実施、600円となります']) {
    const row = convert('aikou-ishida', news(text));
    for (const date of ['2026-12-31', '2027-01-01', '2027-01-03']) assert.equal(on(row, date), '?', `${text} ${date}`);
    assert.equal(on(row, '2026-12-30'), on(base, '2026-12-30'));
  }
  for (const text of ['12/31はフリータイム未実施、価格が変わります', '12/31はフリータイム未実施で特別料金となります', '12/31はフリータイム未実施、別途500円', '12/31はフリータイム未実施、ご利用中止', '12/31はD、フリータイム未実施',
    '12/31はフリータイム未実施。600円となります', '12/31はZEROカラ未実施。室料600円', '12/31はフリータイム未実施! 13歳以上770円']) {
    const row = convert('aikou-ishida', news(text));
    assert.equal(on(row, '2026-12-31'), '?', text);
    assert.equal(on(row, '2026-12-30'), on(base, '2026-12-30'), text);
  }
  // 閉まる話が残れば店ごと不明（maneki/closing.mjs）
  assert.equal(convert('aikou-ishida', news('12/31はフリータイム未実施、早めに閉めます')).reason, 'notice_unclear');
});

test('お知らせの「○日より、ZEROカラの運用を一部変更」（公式の実文の日付だけを変えたもの）: 載せないプラン・おかしバーだけの話では、その日から先の金額を消さない', () => {
  const news = (text) => (shop) => { shop.news = [{ date: '2026-12-20', text }]; };
  const dates = ['2026-12-25', '2026-12-26', '2026-12-31', '2027-01-01', '2027-01-05', '2027-01-11'];
  const base = convert('aikou-ishida', news('朝うたは未実施です'));
  for (const text of ['12月26日(土)より、 ZEROカラの運用を一部変更させていただきます。',
    'いつもご利用いただきありがとうございます。 12月26日(土)より、 ZEROカラの運用を一部変更させていただきます。 平日室料 : 変わらず無料! 土日祝室料: 有料(※料金はスタッフまで) ご理解のほど、よろしくお願いいたします。',
    '12/26~混雑緩和のため、ZEROカラの保証時間が2時間になります。', '12月26日よりフリータイム実施中', '12月26日より3時間パック始めました!', '12月26日(土)より大学生向けフリータイム「まふ」スタート!', '12/26~1/11 学生限定【まふ】が、\\517(税込)!',
    '12月26日(土)よりおかしバーが始まりました! 中学生以上(13歳以上)770円、4~12歳(小学生)550円、3歳以下(未就学児)無料! 様々な種類のおかしと、ソフトクリームも食べ放題!', '12/29~1/3はまふは未実施', '12/19~1/11 ZEROカラ・小中学生コースは有料となります']) {
    const row = convert('aikou-ishida', news(text));
    for (const date of dates) assert.equal(on(row, date), on(base, date), `${text} ${date}`);
  }
});

test('載せないプランだけの注記（公式の実文の形）は、日・時刻・金額がプランに直接かかるので読む', () => {
  const plan = /ZEROカラ|ZERO|小中学生|中学生|フリータイム|フリー|FT|パック|まふ|朝うた/;
  const reads = (text) => planNote(text, { readable: () => false, plan });
  for (const text of ['※金・土のまふは23:00~翌5:00、12月25日~1月3日まで23:00~翌5:00', '(金・土)フリータイムは6時まで、(日)フリータイムは4時まで', '※12/13・12/20は夜フリータイムとまふは18時からのご案内です。',
    '※12/21~12/24/12月31・1月1日3時間パック料金で昼フリータイム実施してます。', '※12/4,11,18の金曜日はZEROカラ、小中学生コースは室料0円となります。', 'ZEROカラや小中料金は(月~金)に限り12/18までは室料0円となります',
    '※2時間パック飲み放題(室料込み)3500円', '※G・Fのまふは18時~翌5時まで実施', '※まふB・C・Dの期間は23:00~翌5:00となります。', '※土日と、25日~1月3日までは昼フリータイムではなく3時間パックとなります。',
    '※土日祝は昼FT実施無し(21日以降は実施無し)', '※昼フリータイム、週末及びDパターンは3時間パック', '※「小中学生」は保護者同伴でご利用時は【家族割】の室料無料が適用されます。', '※フリータイム未実施時は3時間パックでご案内可能です(混雑時組数制限あり)',
    '※12/31の夜フリータイムは24時までです', '※年末年始はフリータイム料金が変更となります',
    '※フリータイムは混雑時、未実施の場合がございます', '※まふは混雑時、未実施の場合がございます', '※フリータイムは予告なく中止になる場合がございます', '※まふは12/28~1/3の期間、未実施となります', '※12/29~1/3は昼フリータイム・3時間パックともに未実施です',
    '※12/31はフリータイムのご利用なし', '※【まふ】は23時からのご案内とさせていただく場合がございます。', '※12/26よりフリータイムは組数制限させて頂く場合がございます。', '※土日祝は混雑時はフリータイム組数を制限する場合がございます。',
    '※昼フリータイムは12/31、1/1、1/2は未実施', '※週末およびDの期間は、まふ23:00~になります。', '※B・C・Eまふは23:00~翌5:00となります。', '※C、Dのまふは24時からの実施となります。']) assert.ok(reads(text), text);
  for (const text of SHARED) assert.ok(!reads(text.replace(/\s/g, '')), text);
});

// ---- 載せないプランのマスの中で折り返した「土日は実施無し」（高崎駅西口1号店の 12/2 の記録） ----

const CELLS = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-m2-cells-20261202.json', import.meta.url), 'utf8'));
test('マスの中で折り返した「土日は実／施無し」: 列ごとに読む。金額・時刻・料金の話に変えた写しは読まない', () => {
  const [[id, shop]] = Object.entries(CELLS.shops);
  const read = (edit = () => {}) => {
    const copy = structuredClone(shop);
    edit(copy.tables[page(copy)]);
    return convertShop(id, copy, { today: CELLS.today, looks: new Set() });
  };
  const change = (from, to) => (raw) => { const token = raw.find((item) => norm(item[0]) === from); assert.ok(token, from); token[0] = to; };
  const row = read();
  // 公式の表の「昼通常」「夜通常」の行の A〜F の金額
  for (const [date, day, night] of [['2026-12-02', 200, 400], ['2026-12-04', 200, 600], ['2026-12-05', 350, 600], ['2026-12-11', 350, 450], ['2026-12-12', 450, 700], ['2026-12-25', 550, 850]]) {
    assert.equal(on(row, date), `11:00-18:00 ${day} | 18:00-30:00 ${night}`, date);
  }
  for (const [from, to] of [['施無し', '18時まで'], ['土日は実', '12/31は別'], ['施無し', '施無し600円増'], ['施無し', '料金変更'], ['土日は実', '12/31は18時まで実']]) unread(read(change(from, to)), /pattern-/, `${from} → ${to}`);
  // 列をまたいだ「12/31は｜18時まで」
  unread(read((raw) => { change('土日は実', '12/31は')(raw); change('実施無し', '18時まで')(raw); }), /pattern-/);
});

// ---- 載せないプランだけの決まった形の注記・プランの名前で店の終わりを言う文（2026-12-24 その 2） ----

const lastLine = (...texts) => (shop) => {
  const raw = shop.tables[page(shop)];
  const y = Math.max(...raw.map((token) => token[4])) + 12;
  texts.forEach((text, i) => raw.push([text, 60 + i * 190, y, 230 + i * 190, y + 8]));
};
const lastNews = (text) => (shop) => { shop.news = [{ date: '2026-12-20', text }]; };
const PLAN_FORM_NOTES = ['※12/29~1/3は小中学生無料コース未実施', '※小中学生の室料無料は12/29~1/3未実施', '※フリータイムはドリンクバー付きです', '※フリータイムはワンドリンク制です'];

test('小中学生の室料無料をしない日・プランに付く飲み物の注記: 店ごと不明にせず、金額は変えない', () => {
  const [table, calendar] = [on(convert('tamano'), '2026-12-31'), on(convert('aikou-ishida'), '2026-12-31')];
  for (const text of PLAN_FORM_NOTES) {
    assert.equal(on(convert('tamano', lastLine(text)), '2026-12-31'), table, text);
    assert.equal(on(convert('aikou-ishida', inCalendar((raw) => `${raw} ${text}`)), '2026-12-31'), calendar, text);
    assert.equal(sharedNews(text), false, text);
  }
});

test('決まった形の注記に、日付の時短・別料金・区分の当てはめが続けば、店ごと読まない', () => {
  const more = ['、12/31は18時まで', '、12/31は別料金', '、12/31は600円となります', '、12/31はD', ' 12/31は休み', '。12/31は18時までとなります', '。年末年始は料金が変更となります', 'で18時まで', '(12/31は18時まで)'];
  for (const text of PLAN_FORM_NOTES) {
    for (const tail of more) {
      unread(convert('tamano', lastLine(text + tail)), /pattern-note/, text + tail);
      unread(convert('aikou-ishida', inCalendar((raw) => `${raw} ${text}${tail}`)), null, text + tail);
    }
    unread(convert('tamano', lastLine(text, '12/31は別料金')), /pattern-note/, `${text} の横`);
    unread(convert('tamano', lastLine('12/31は18時まで', text)), /pattern-note/, `${text} の前`);
  }
  for (const text of ['※12/29~1/3は小中学生も有料', '※12/29~1/3は無料コース未実施、通常の2割増', '※12/29~1/3は室料無料未実施', '※12/31はワンドリンク制です', '※12/31は小中学生無料コースのみ実施',
    '※フリータイムはドリンクバー付きで+300円です', '※30分料金とフリータイムはワンドリンク制です', '※フリータイムは12/31のみワンドリンク制、18時までです']) {
    unread(convert('tamano', lastLine(text)), null, text);
  }
});

test('「12/31は昼フリータイムまで」は店の終わりの話: お知らせならその日を "?"、表・暦の注記なら店ごと読まない', () => {
  const texts = ['12/31は昼フリータイムまで', '12/31は昼フリータイムまでとなります', '12/31は昼フリータイムの終了時間までとなります', '12/31は3時間パックまでです'];
  const base = convert('aikou-ishida', lastNews('朝うたは未実施です'));
  for (const text of texts) {
    const row = convert('aikou-ishida', lastNews(text));
    assert.equal(on(row, '2026-12-31'), '?', text);
    assert.equal(on(row, '2026-12-30'), on(base, '2026-12-30'), text);
    unread(convert('tamano', lastLine(`※${text}`)), /pattern-note/, text);
    unread(convert('aikou-ishida', inCalendar((raw) => `${raw} ※${text}`)), /calendar-note/, text);
  }
  for (const text of [...texts, '12/31は昼フリータイムまでの営業となります', '12/31は昼フリータイムまで営業いたします', '12/31は「昼フリータイム」までの営業です']) assert.equal(sharedNews(text), true, text);
  // プランの終わりの時刻を言う文は、店の終わりではない
  for (const text of ['12/31の昼フリータイムは18時まで', '12/31までフリータイム未実施']) assert.equal(sharedNews(text), false, text);
});
