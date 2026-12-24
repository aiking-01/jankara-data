// まねきねこのパターンの表の「行の注記の読み方」（scripts/v3/maneki/rownotes.mjs。2026-12-24）の試験。公式には行かない。
// 見本は tests/fixtures/v3/maneki/shops-rc-20261224.json（実データの写し）と、その文字を変えた写し（誤った金額を出さない側）。
// 期待する金額は、見本の PDF の文字（列の見出しの下の金額・時間帯の欄・マスの中の注記）から手で書いた。
// 実行: node --test tests/v3_maneki_rc.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop, readPatternTable } from '../scripts/v3/maneki.mjs';

const { shops, today } = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-rc-20261224.json', import.meta.url), 'utf8'));
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');

const convert = (name, edit = () => {}) => {
  const shop = structuredClone(shops[`mn-${name}-store`]);
  edit(shop);
  const row = convertShop(`mn-${name}-store`, shop, { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
// その日の表を「時間帯 金額」で。曜日の行があれば「曜日:金額」。表が無ければ "?"
const on = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const { base, periods } = row.schedule[part];
  const at = periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  // fees がある店の一般の欄は会員と同じ額（一般の額は欄＋fees）。額そのものは v3_maneki_general.test.mjs が確かめる
  for (const plan of table.plans) for (const item of plan.rows) assert.equal(item.prices[1], row.fees ? item.prices[0] : '?', '一般は、追加額の文がある店だけ（会員の額＋fees）');
  return table.plans.map((plan) => {
    const rows = plan.rows.map((item) => (item.days.length === 7 ? '' : `${item.days.join('・')}:`) + item.prices[0]);
    return `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${rows.join(' ')}`;
  }).join(' | ');
};
const stops = (row, detail, message) => {
  assert.equal(row.status, 'unknown', message);
  assert.ok(row.detail.includes(detail), `${message ?? ''} ${row.detail}`);
};
const texts = (row) => (row.notices ?? []).map((notice) => norm(notice.text));
// 表の文字を替える（ページごとに上から数えて、text に合う文字を times 個）。to が null なら消す
const swap = (text, to, times = 1) => (shop) => {
  let count = 0;
  shop.tables = shop.tables.map((page) => {
    const hit = new Set(page.filter((token) => norm(token[0]) === text).sort((a, b) => a[2] - b[2]).slice(0, Math.max(0, times - count)));
    count += hit.size;
    return page.flatMap((token) => (hit.has(token) ? (to === null ? [] : [[to, ...token.slice(1)]]) : [token]));
  });
  assert.equal(count, times, text);
};
// 表の文字（ページごとに上から数えて at 番目）を動かす
const move = (text, at, dx, dy) => (shop) => {
  const page = shop.tables.find((item) => item?.some((token) => norm(token[0]) === text));
  const token = page.filter((item) => norm(item[0]) === text).sort((a, b) => a[2] - b[2])[at];
  assert.ok(token, text);
  [1, 2, 3, 4].forEach((i) => { token[i] += i % 2 ? dx : dy; });
};
const patterns = (shop) => shop.tables.map(readPatternTable);

// ---- 列ごとの終わり ----

test('行田店: マスの中の「※~翌1:00」は、その列だけの終わり', () => {
  const row = convert('gyoda');
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 250 | 18:00-25:00 400'); // A
  assert.equal(on(row, '2026-12-11'), '11:00-18:00 250 | 18:00-27:00 450'); // B ※~翌3:00
  assert.equal(on(row, '2026-12-13'), '11:00-18:00 375 | 18:00-25:00 450'); // D ※~翌1:00
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 440 | 18:00-29:00 520'); // F は注記が無いので行の終わり（翌5:00）
  assert.equal(on(row, '2026-12-01'), '?'); // 通常の日の表は無い
});

test('行田店の写し: 「~」の無い時刻・知らない文字・時刻だけが消えたマスは、店ごと不明', () => {
  stops(convert('gyoda', swap('※~', '※', 1)), 'pattern-row-note 夜');
  stops(convert('gyoda', swap('翌1:00', '翌1:00から', 1)), 'pattern-row-note 夜');
  stops(convert('gyoda', swap('翌1:00', null, 1)), 'pattern-row-note 夜');
  stops(convert('gyoda', swap('翌1:00', '18:00', 1)), 'pattern-row-note 夜');
});

test('行田店の写し: 桁の違う金額・列から外れた金額・30 分でない単位の行は使わない', () => {
  stops(convert('gyoda', swap('520円', '5,200円')), 'pattern-row-note 夜', '30 分の料金の上限を超える');
  assert.equal(on(convert('gyoda', swap('520円', '5円')), '2026-12-25'), '11:00-18:00 440 | 18:00-29:00 ?'); // 切れた金額
  assert.equal(on(convert('gyoda', swap('520円', '0円')), '2026-12-25'), '11:00-18:00 440 | 18:00-29:00 ?'); // ひな形の値
  stops(convert('gyoda', move('520円', 0, 27, 0)), 'pattern-row-note 夜', 'どの列の金額か決まらない');
  const unit = (from, to, y) => (shop) => {
    const night = shop.tables[0].find((token) => norm(token[0]) === from && Math.abs(token[2] - y) < 2);
    night[0] = to;
  };
  stops(convert('gyoda', unit('30分', '60分', 427)), 'pattern-row-note 夜', '60 分の料金');
  stops(convert('gyoda', unit('30分', 'ごと', 427)), 'pattern-row-note 夜', '何分か書いていない');
  stops(convert('gyoda', unit('ごと', '1部屋', 444)), 'pattern-row-note 夜', '部屋の料金');
});

test('大垣店: 「翌7:00／A・D・G・H・Kは翌5:00」は、書かれた列だけ翌5:00', () => {
  const row = convert('ogaki');
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 220 | 18:00-29:00 330'); // A
  assert.equal(on(row, '2026-12-11'), '11:00-18:00 220 | 18:00-31:00 440'); // B
  assert.equal(on(row, '2026-12-13'), '11:00-18:00 330 | 18:00-29:00 440'); // D
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 275 | 18:00-31:00 550'); // I
  assert.equal(on(row, '2026-12-25', 'solo'), '?'); // 1 名様は別の料金とお知らせにある
  // 表に無い列・同じ列が 2 度の写しは読まない
  stops(convert('ogaki', swap('A・D・G・H・Kは翌5:00', 'A・D・G・H・Zは翌5:00')), 'pattern-row-note 夜');
  stops(convert('ogaki', swap('A・D・G・H・Kは翌5:00', 'A・A・Dは翌5:00')), 'pattern-row-note 夜');
  stops(convert('ogaki', swap('A・D・G・H・Kは翌5:00', '土日は翌5:00')), 'pattern-row-note 夜');
  // 時間帯の欄にもマスにも終わりが書いてあれば、どちらか決まらない
  const cell = (shop) => {
    const [, left, top, right] = shop.tables[0].find((token) => norm(token[0]) === '330円' && Math.abs(token[2] - 569) < 2);
    shop.tables[0].push(['※~', left, top + 6, right, top + 11], ['翌1:00', left, top + 11.5, right, top + 16]);
  };
  stops(convert('ogaki', cell), 'pattern-row-note 夜');
});

test('羽咋店: 行の終わり（翌1:00）より遅いマスの「翌3:00」は、暦の「B、Dについては翌3:00閉店」と合うので、その列の終わり', () => {
  const row = convert('hakui');
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 275 | 18:00-25:00 495'); // A
  assert.equal(on(row, '2026-12-11'), '11:00-18:00 275 | 18:00-27:00 550'); // B
  const head = (to) => (shop) => {
    const notice = shop.notices.find((item) => item.text.includes('については翌3:00閉店となります'));
    notice.text = notice.text.replace('については翌3:00閉店となります', to);
  };
  stops(convert('hakui', head('については翌0:00閉店となります')), 'calendar-head', '早い閉店');
  stops(convert('hakui', head('については料金が異なります')), 'calendar-head', '知らない文');
});

test('佐野大橋店: 行の終わり（翌5:00）より早いマスの「翌3:00」は、始まりか終わりか決まらないので読まない', () => {
  stops(convert('sano-ohashi'), 'pattern-row-note 夜');
});

// ---- 日によって終わり・始まりが違う ----

test('終わりが 2 つある行: 早い終わりまでが金額、遅い終わりまでは "?"', () => {
  assert.equal(on(convert('koriyama-asaka'), '2026-12-12'), '11:00-18:00 250 | 18:00-27:00 395 | 27:00-29:00 ?'); // 翌3時or5時
  assert.equal(on(convert('nirasaki'), '2026-12-07'), '11:00-18:00 330 | 18:00-26:00 550 | 26:00-27:00 ?'); // 2:00 または3:00
  assert.equal(on(convert('konan'), '2026-12-07'), '11:00-18:00 165 | 18:00-29:00 242 | 29:00-31:00 ?'); // 翌5:00 (週末・年末年始翌7:00)
  assert.equal(on(convert('ujiie'), '2026-12-07'), '11:00-18:00 110 | 18:00-27:00 250 | 27:00-29:00 ?'); // 翌3:00 ※週末は翌5時まで
  assert.equal(on(convert('imaichi-mall'), '2026-12-11'), '11:00-18:00 30 | 18:00-29:00 140'); // 通常2（下の試験）
  assert.ok(texts(convert('koriyama-asaka')).some((text) => text.includes('翌3時or5時'))); // 原文は残す
});

test('終わりが 2 つある行の写し: 遅いほうが早い・知らない語・終わりが 3 つなら読まない', () => {
  stops(convert('koriyama-asaka', swap('翌3時or5時', '翌5時or3時')), 'pattern-row-note 夜');
  stops(convert('koriyama-asaka', swap('翌3時or5時', '翌3時頃')), 'pattern-row-note 夜');
  stops(convert('ujiie', swap('※週末は翌5時まで', '※週末は翌2時まで')), 'pattern-row-note 夜');
  stops(convert('ujiie', swap('※週末は翌5時まで', '※週末は別料金')), 'pattern-row-note 夜');
});

test('今市モール店: 「3:00／②③は／5:00」は、通常②・通常③だけ翌5:00。元の文字が「23は」なら 23 日の話かもしれないので読まない', () => {
  const row = convert('imaichi-mall');
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 30 | 18:00-27:00 90'); // 通常1
  assert.equal(on(row, '2027-01-16'), '11:00-18:00 80 | 18:00-29:00 140'); // 通常3
  // swap は 1 つ目（夜通常の行）だけを替える
  stops(convert('imaichi-mall', swap('23は', '23は')), 'pattern-row-note 夜', '丸数字でない');
  stops(convert('imaichi-mall', swap('23は', '②④は')), 'pattern-row-note 夜', '通常4 の列は無い');
  stops(convert('imaichi-mall', swap('23は', '②②は')), 'pattern-row-note 夜', '同じ列が 2 度');
  stops(convert('imaichi-mall', swap('3:00', '5:00')), 'pattern-row-note 夜', '終わりが同じなら、何の注記か決まらない');
});

test('氏家店: 載せない行の「※週末は翌4時まで」は、金額を置いた時間（翌3:00 まで）より遅いときだけ通す', () => {
  assert.ok(texts(convert('ujiie')).includes('※週末は翌4時まで'));
  stops(convert('ujiie', swap('※週末は翌4時まで', '※週末は翌2時まで')), 'pattern-note ※週末は翌2時まで');
});

test('真岡店: 列で始まりが違う昼は、B・D は 11:00 から、A・C は 12:00 から金額（A・C の 11:00-12:00 は "?"）。A の夜は平日（月〜木）と金曜だけ', () => {
  const row = convert('mooka');
  assert.equal(on(row, '2026-12-07'), '11:00-12:00 ? | 12:00-18:00 230 | 18:00-29:00 mon・tue・wed・thu:510 fri:610 hol・pre_hol:? rest:? | 29:00-31:00 ?');
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 350 | 18:00-29:00 610 | 29:00-31:00 ?');
  stops(convert('mooka', swap('A・C/12:00', 'A/12:00')), 'pattern-row-note 昼', 'C の始まりが書いていない');
  stops(convert('mooka', swap('※26日~5日', '※26日~5日は特別料金')), 'pattern-note');
  stops(convert('mooka', swap('/7:00', null)), 'pattern-note ※26日~5日', '朝うたの始まりの話と決まらない');
  // 表示用の原文に、前の行（朝うた）の終わり「B・D/12:00」を混ぜない
  assert.ok(texts(row).includes('昼通常B・D/11:00A・C/12:00~18:00'));
});

test('池袋西口中央店: 「(14時~)」「(12/25は14時~)」「(翌5時まで)」「(1/3は翌5時まで)」', () => {
  const row = convert('ikebukuro-nishiguchi-chuo');
  assert.equal(on(row, '2026-12-07'), '14:00-18:00 280 | 18:00-29:00 590'); // A: どの日も 14 時から・翌 5 時まで
  assert.equal(on(row, '2026-12-21'), '14:00-18:00 380 | 18:00-29:00 700'); // B: 12/5・6 以外は 14 時から、12/4・5 以外は翌 5 時まで
  assert.equal(on(row, '2026-12-25'), '14:00-18:00 500 | 18:00-31:00 890'); // D
  assert.equal(row.order_requirements[0].code, 'unknown'); // ドリンクオプション制
  stops(convert('ikebukuro-nishiguchi-chuo', swap('(14時~)', '(14時~半額)')), 'pattern-row-note 昼');
  stops(convert('ikebukuro-nishiguchi-chuo', swap('(翌5時まで)', '(翌9時まで)')), 'pattern-row-note 夜', '行の終わりより遅い');
  for (const start of ['10', '11', '18', '19']) stops(convert('ikebukuro-nishiguchi-chuo', swap('(14時~)', `(${start}時~)`)), 'pattern-row-note 昼', '行の時間帯の外の始まり');
  // 日ごとの時間の原文を残す
  for (const text of ['(12/5・6以外は14時~)', '(金曜のみ14時~)', '(12/25は14時~)', '(1/3は翌5時まで)']) assert.ok(texts(row).some((item) => item.includes(text)), text);
  // 前の行の終わり（12:00）を外すのは、行の名前が、残る 2 つの時刻の真ん中にあるときだけ
  stops(convert('ikebukuro-nishiguchi-chuo', (shop) => { move('昼', 0, 0, -12)(shop); move('通常', 0, 0, -12)(shop); }), 'pattern-row-note 昼');
});

test('題の「営業時間により時間に違いがございます」は、金額のあるマスの全部に時間が書いてあるときだけ読む', () => {
  const title = 'pattern-title (※営業時間により時間に違いがございます。)';
  const without = (first, second) => (shop) => { swap(first, null)(shop); if (second) swap(second, null)(shop); };
  stops(convert('ikebukuro-nishiguchi-chuo', without('(14時~)')), title, '昼の A の時間が無い');
  stops(convert('ikebukuro-nishiguchi-chuo', without('(12/5・6以外', 'は14時~)')), title, '昼の B の時間が無い');
  stops(convert('ikebukuro-nishiguchi-chuo', without('(翌5時まで)')), title, '夜の A の時間が無い');
  // 時間の注記の無い表の題に、この文がある
  stops(convert('gyoda', swap('パターンごと料金', 'パターンごと料金(※営業時間により時間に違いがございます。)')), title);
  stops(convert('hirosaki-ekimae', swap('()はヒトカラ料金', '(※営業時間により時間に違いがございます。)')), 'pattern-');
});

test('東根店: 夜の終わりの「終日」は、閉店までか決まらないので読まない', () => {
  stops(convert('higashine'), 'pattern-row-note 夜 終日');
});

// ---- 曜日ごとの金額 ----

test('福島駅前店・宇都宮上戸祭店: マスの中の曜日の金額。書いていない曜日・祝日・祝前日は "?"', () => {
  assert.equal(on(convert('fukushima-ekimae'), '2026-12-11'), '11:00-18:00 fri:370 sat・sun:390 hol・pre_hol:? rest:? | 18:00-29:00 550');
  const row = convert('utsunomiya-kamitomatsuri');
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 mon・tue・wed・thu・fri:170 sat・sun:320 hol・pre_hol:?'
    + ' | 18:00-27:00 mon・tue・wed・thu:280 fri・sat・sun:470 hol・pre_hol:? | 27:00-29:00 ?');
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 450 | 18:00-27:00 570 | 27:00-29:00 ?');
  stops(convert('fukushima-ekimae', swap('土日', '金土', 2)), 'pattern-row-note 昼', '同じ曜日が 2 度');
  stops(convert('fukushima-ekimae', swap('金', '学生', 2)), 'pattern-row-note 昼', '曜日でない語');
  stops(convert('utsunomiya-kamitomatsuri', swap('土日320円', '学生320円')), 'pattern-row-note 昼');
});

test('阪急東通店: 「平:220円／週:490円」は月〜木だけ金額（「週末」がどの曜日かは決めない）', () => {
  const row = convert('hankyu-higashidori');
  assert.equal(on(row, '2026-12-14'), '11:00-18:00 mon・tue・wed・thu:220 hol・pre_hol:? rest:? | 18:00-31:00 mon・tue・wed・thu:385 hol・pre_hol:? rest:?');
  assert.equal(on(row, '2026-12-21'), '11:00-18:00 520 | 18:00-31:00 800');
  assert.equal(on(row, '2026-12-05'), '?'); // A の列は表に無い
  stops(convert('hankyu-higashidori', swap('平', '特', 2)), 'pattern-row-note 昼');
});

// ---- 1 名様の金額 ----

test('弘前駅前店: 題に「()はヒトカラ料金」とあるので、括弧の金額を 1 名様の会員に。括弧の無いマスの 1 名様は "?"', () => {
  const row = convert('hirosaki-ekimae');
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 380 | 18:00-31:00 650');
  assert.equal(on(row, '2026-12-25', 'solo'), '11:00-18:00 580 | 18:00-31:00 850');
  assert.equal(on(row, '2026-12-11', 'solo'), '11:00-18:00 ? | 18:00-31:00 680');
  assert.equal(on(row, '2026-12-07', 'solo'), '11:00-18:00 ? | 18:00-31:00 ?');
  stops(convert('hirosaki-ekimae', swap('()はヒトカラ料金', null)), 'pattern-row-note 昼', '何の括弧か書いていない');
  stops(convert('hirosaki-ekimae', swap('()はヒトカラ料金', '()は非会員料金')), 'pattern-row-note 昼');
});

test('八戸城下店: 「お一人様料金は赤文字」とだけあり、色は記録に無い。金額が 2 つあるマスは、どちらが 1 名様か決まらないので "?"', () => {
  const row = convert('hachinohe-shiroshita');
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 198 | 18:00-31:00 297'); // A は金額が 1 つ
  assert.equal(on(row, '2026-12-11'), '11:00-18:00 198 | 18:00-31:00 ?'); // B の夜は 385円 と (435円)
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 ? | 18:00-31:00 ?');
  for (const date of ['2026-12-07', '2026-12-25']) assert.equal(on(row, date, 'solo'), '?');
});

test('君津中野店: 「2名以上料金」と「1名料金」のページを取り違えない', () => {
  const row = convert('kimitsu-nakano');
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 350 | 18:00-29:00 550');
  assert.equal(on(row, '2026-12-25', 'solo'), '11:00-18:00 430 | 18:00-29:00 700');
  assert.equal(convert('kimitsu-nakano', swap('1名料金', '料金')).status, 'unknown', 'どちらの表か書いていない');
  const later = (shop) => {
    for (const page of shop.tables) for (const token of page) token[0] = token[0].replace(/9時[~〜～]翌5時/, '13時~翌5時');
  };
  assert.equal(convert('kimitsu-nakano', later).status, 'unknown', '開店が表の始まりより遅い');
  // 暦の下の文はそのままで、表の下の文だけが違う（暦の側の確認では止まらない）
  for (const hours of ['13時~翌5時', '9時~翌2時']) {
    const under = (shop) => {
      const page = shop.tables[0];
      const [note] = page.filter((token) => /営業時間/.test(token[0])).sort((a, b) => b[2] - a[2]);
      note[0] = note[0].replace(/9時[~〜～]翌5時/, hours);
    };
    stops(convert('kimitsu-nakano', under), 'pattern-note ※営業時間', hours);
  }
});

// ---- 載せないプランの行 ----

test('名前の無い行・またがるマスは、載せないプランの続きのときだけ読み飛ばす', () => {
  assert.ok(patterns(shops['mn-hankyu-higashidori-store']).every((read) => !read.reason));
  stops(convert('hankyu-higashidori', (shop) => shop.tables[0].push(['※DB付き', 76, 785, 110, 795])), 'pattern-note ※DB付き', '表の下にあれば表全体の話かもしれない');
  stops(convert('hankyu-higashidori', swap('1回利用ご', '30分ご', 3)), 'pattern-', '30 分の料金かもしれない行');
  stops(convert('nirasaki', swap('飲み放題', '部屋代', 1)), 'pattern-', '知らない名前の時間制の行');
  const foot = (shop) => shop.tables[0].push(['(室料込み)', 96, 780, 131, 788]);
  stops(convert('nirasaki', foot), 'pattern-note (室料込み)', '表の下にあれば、表全体の話かもしれない');
});

// ---- お知らせ ----

test('日付の無い「特別料金期間中は店舗へ」「新料金登場!」のお知らせは、PDF より前の日付でも店ごと不明のまま', () => {
  for (const name of ['hikari', 'narumi', 'kurume-chuokoen']) assert.equal(convert(name).reason, 'period_undatable', name);
});

test('岐阜福光店: PDF より古いお知らせの営業時間は、閉店を断定する hours にしない。金額は、どの日も営業している時間だけ', () => {
  const row = convert('gifu-fukumitsu');
  // 夜フリータイムの欄に「(週末・年末年始 翌4:00)」とあるので、年末年始の平日を翌2時閉店と言い切れない
  assert.equal(row.hours, undefined);
  assert.equal(on(row, '2026-12-07'), '11:00-18:00 165 | 18:00-26:00 308 | 26:00-29:00 ?');
  assert.equal(on(row, '2026-12-29'), '11:00-18:00 330 | 18:00-26:00 495 | 26:00-29:00 ?');
  assert.ok(texts(row).some((text) => text.includes('日~木・祝日9:00~翌2時')));
  // 金額を置いた時間がお知らせの営業時間を越えれば読まない
  assert.equal(convert('gifu-fukumitsu', swap('翌2:00', '翌3:00')).reason, 'period_undatable');
  assert.equal(convert('gifu-fukumitsu', swap('11:00', '8:00')).status, 'unknown');
  assert.equal(on(row, '2026-12-25', 'solo'), '?'); // 「お一人様料金は…室料の半額」は、増える額か決まらない
  // 見出しの中身が決まった営業時間の文でない・別の日のお知らせなら、見出しとみなさない
  const content = (edit) => (shop) => edit(shop.news.find((item) => item.text.includes('翌2時')));
  assert.equal(convert('gifu-fukumitsu', content((item) => { item.text = item.text.replace('翌2時', '翌1時'); })).reason, 'period_undatable');
  assert.equal(convert('gifu-fukumitsu', content((item) => { item.date = '2025-11-26'; })).reason, 'period_undatable');
  assert.equal(convert('gifu-fukumitsu', content((item) => { item.kind = 'special-hours'; })).status, 'unknown');
});
