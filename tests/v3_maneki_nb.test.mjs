// まねきねこの注記の読み足し（scripts/v3/maneki/notes.mjs）の試験。公式には行かない。
// 見本は実データの写し（tests/fixtures/v3/maneki/shops-nb-20261224.json）と、それを試験の中で書き換えた写し。
// 期待する金額・帯・日は、公式の表の文字と座標から人が読んだもの。書き換えた写しでは「誤った金額を出さない」ことを確かめる。
// 実行: node --test tests/v3_maneki_nb.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';
import { calendarTail, cutTable, dayCuts, dayNote, hoursWords, MORE_NOTES, planRowHours, titleFirst } from '../scripts/v3/maneki/notes.mjs';

const { shops, today } = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-nb-20261224.json', import.meta.url), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');
const convert = (name, edit = () => {}) => {
  const shop = structuredClone(shops[idOf(name)]);
  edit(shop);
  const row = convertShop(idOf(name), shop, { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const on = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const at = row.schedule[part].periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? row.schedule[part].base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  return table.plans.map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => item.prices.join('/')).join(' ')}`).join(' | ');
};
const days = (row, expected, part) => { for (const [date, text] of Object.entries(expected)) assert.equal(on(row, date, part), text, date); };
const unclear = (row, detail = /./) => {
  assert.equal(row.status, 'unknown', 'priced のまま');
  assert.equal(row.reason, 'notice_unclear');
  assert.match(row.detail ?? '', detail);
};
const noticed = (row, part) => assert.ok(row.notices.some((notice) => norm(notice.text).includes(part)), `notices に無い: ${part}`);
const tokensWith = (shop, part) => shop.tables.flat().filter((token) => norm(token[0]).includes(part));
// 部分の文字を含む文字のかたまりを書き換える
const change = (part, from, to) => (shop) => {
  const found = tokensWith(shop, part);
  assert.ok(found.length > 0, `文字が無い: ${part}`);
  for (const token of found) { const next = norm(token[0]).replace(from, to); assert.notEqual(next, norm(token[0])); token[0] = next; }
};
const changeNotice = (from, to) => (shop) => {
  let hit = 0;
  for (const notice of shop.notices) { const text = notice.text.normalize('NFKC'); if (text.includes(from)) { notice.text = text.replace(from, to); hit += 1; } }
  assert.ok(hit > 0, `告知に無い: ${from}`);
};

// 「1 人あたり」の注記の下に、注記を 1 つ足す
const addNote = (text) => (shop) => {
  const [note] = tokensWith(shop, 'お一人様あたりの室料価格');
  shop.tables.find((page) => page.includes(note)).push([text, note[1], note[4] + 40, note[3], note[4] + 50]);
};
const addNews = (text) => (shop) => { shop.news = [...(shop.news ?? []), { text }]; };

// ---- 日ごとの営業時間で帯を切る ----

test('明石大久保: A の月〜木は翌4時で切る。A の金曜・ほかのパターンは表のとおり', () => {
  const row = convert('akashi-okubo');
  days(row, {
    '2026-12-21': '11:00-18:00 280/? | 18:00-28:00 450/?', '2026-12-24': '11:00-18:00 390/? | 18:00-29:00 680/?',
    '2027-01-07': '11:00-18:00 280/? | 18:00-28:00 450/?', '2027-01-08': '11:00-18:00 280/? | 18:00-29:00 450/?', '2027-01-12': '?',
  });
  noticed(row, 'A期間の月曜美~木曜日は営業時間が翌4時まで');
  for (const [from, to] of [['翌4時まで', '翌4時まで(12月23日は休業)'], ['A期間', 'E期間'], ['営業時間', '料金']]) unclear(convert('akashi-okubo', change('A期間の月曜美', from, to)), /^pattern-note/);
});

test('神田南口: 月〜金は 12 時から。祝日の月〜金は 12 時より前だけ決めない（年末は曜日のとおり）', () => {
  const row = convert('kanda-minamiguchi');
  days(row, {
    '2026-12-24': '12:00-18:00 350/? | 18:00-31:00 900/?', '2026-12-26': '11:00-18:00 400/? | 18:00-31:00 1110/?', '2026-12-31': '12:00-18:00 400/? | 18:00-31:00 1110/?',
    '2027-01-01': '11:00-12:00 ?/? | 12:00-18:00 350/? | 18:00-31:00 900/?', '2027-01-04': '12:00-18:00 300/? | 18:00-31:00 750/?', '2027-01-11': '11:00-12:00 ?/? | 12:00-18:00 350/? | 18:00-31:00 900/?',
  });
  noticed(row, '月~金は12時オープンとなります');
  // 時刻を変えれば切る所も変わる。昼の帯が残らない時刻なら昼は出さない
  assert.equal(on(convert('kanda-minamiguchi', change('月~金は12時', '12時', '16時')), '2026-12-24'), '16:00-18:00 350/? | 18:00-31:00 900/?');
  assert.equal(on(convert('kanda-minamiguchi', change('月~金は12時', '12時', '18時')), '2026-12-24'), '18:00-31:00 900/?');
  for (const [from, to] of [['12時', '25時'], ['となります', 'となります(一部除く)'], ['月~金', '月~金と日曜']]) unclear(convert('kanda-minamiguchi', change('月~金は12時', from, to)), /^pattern-note/);
});

test('広島八木: 閉店が遅くなる日の表は変えない。除かれた 12/31 は決めない', () => {
  const row = convert('hiroshima-yagi');
  days(row, { '2026-12-25': '11:00-18:00 400/? | 18:00-27:00 550/?', '2026-12-31': '?', '2027-01-04': '11:00-18:00 242/? | 18:00-27:00 495/?' });
  noticed(row, '閉店は翌5時となります');
  // 表の時間帯が翌5時まであれば、文の対象でない日（12/24・1/5）がいつ閉まるか決まらない
  unclear(convert('hiroshima-yagi', change('翌3:00', '翌3:00', '翌5:00')), /^pattern-note-days/);
});

test('古河桜ケ丘・栃木: 区分の閉店で切る。区分が表の列に無ければ店ごと不明', () => {
  const koga = convert('koga-sakuragaoka');
  days(koga, { '2026-12-24': '12:00-18:00 280/? | 18:00-27:00 400/?', '2026-12-25': '12:00-18:00 350/? | 18:00-29:00 470/?', '2027-01-12': '12:00-18:00 180/? | 18:00-27:00 300/?', '2027-01-15': '12:00-18:00 180/? | 18:00-29:00 400/?', '2027-01-20': '?' });
  const tochigi = convert('tochigi');
  days(tochigi, { '2026-12-19': '11:00-18:00 300/? | 18:00-25:00 500/?', '2026-12-20': '11:00-18:00 300/? | 18:00-23:00 500/?', '2026-12-24': '11:00-18:00 280/? | 18:00-23:00 370/?', '2026-12-25': '11:00-18:00 350/? | 18:00-25:00 540/?', '2027-01-12': '11:00-18:00 150/? | 18:00-23:00 350/?' });
  noticed(tochigi, '13日、20日は、営業時間が23時まで');
  unclear(convert('koga-sakuragaoka', change('※「C」の営業時間', '「C」', '「H」')), /^pattern-note-days/);
  // 「翌」の無い 3:00 はどちらの日か決まらない
  unclear(convert('koga-sakuragaoka', change('※「C」の営業時間', '翌3:00', '3:00')), /^pattern-note/);
});

test('古河桜ケ丘: ページの終わりで切れた文は、続きが別のページにあるときだけ読む', () => {
  const tail = 'まふに関して利用制限';
  assert.equal(convert('koga-sakuragaoka').status, 'priced');
  unclear(convert('koga-sakuragaoka', change(tail, '利用制限がある', '料金が異なる')));
  unclear(convert('koga-sakuragaoka', (shop) => { shop.tables = shop.tables.map((page) => page.filter((token) => !norm(token[0]).includes(tail))); }), /^pattern-note/);
});

test('武庫之荘: A と C の日曜は翌3時。祝日の月曜の C は 3 時からだけ決めない', () => {
  const row = convert('mukonoso');
  days(row, { '2026-12-19': '11:00-18:00 297/? | 18:00-29:00 407/?', '2026-12-20': '11:00-18:00 297/? | 18:00-27:00 407/?', '2026-12-23': '11:00-18:00 176/? | 18:00-27:00 308/?', '2026-12-27': '11:00-18:00 550/? | 18:00-29:00 660/?', '2027-01-08': '11:00-18:00 176/? | 18:00-29:00 407/?', '2027-01-11': '11:00-18:00 297/? | 18:00-27:00 407/? | 27:00-29:00 ?/?' });
});

test('名古屋名東: 平日・D 以外の日曜・1/3・1/11 は翌2時。平日か決まらない日は翌2時からだけ決めない', () => {
  const row = convert('nagoya-meito');
  days(row, { '2026-12-24': '11:00-18:00 230/? | 18:00-26:00 280/?', '2026-12-26': '11:00-18:00 380/? | 18:00-29:00 450/?', '2026-12-27': '11:00-18:00 380/? | 18:00-29:00 450/?', '2026-12-30': '11:00-18:00 380/? | 18:00-26:00 450/? | 26:00-29:00 ?/?', '2027-01-01': '11:00-18:00 380/? | 18:00-26:00 450/? | 26:00-29:00 ?/?', '2027-01-03': '11:00-18:00 380/? | 18:00-26:00 450/?', '2027-01-11': '11:00-18:00 380/? | 18:00-26:00 450/?' });
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
});

test('高岡御旅屋: 区分ごとの開店・閉店の並びで切る。金曜と日曜・祝日の閉店は別', () => {
  const row = convert('takaoka-otayadori');
  days(row, { '2026-12-24': '13:00-18:00 215/? | 18:00-26:00 420/?', '2026-12-25': '13:00-18:00 215/? | 18:00-29:00 420/?', '2026-12-26': '13:00-18:00 380/? | 18:00-29:00 500/?', '2027-01-03': '13:00-18:00 215/? | 18:00-26:00 420/?', '2027-01-11': '13:00-18:00 215/? | 18:00-26:00 420/?' });
  noticed(row, 'C10:00~翌5:00(日曜・祝翌2:00)');
});

test('高岡御旅屋: 並びの行が欠けたら、書かれていない区分の日は決めない', () => {
  const row = convert('takaoka-otayadori');
  // 営業時間の並びの行（part の文字がある、いちばん下の行）を丸ごと消す
  const withoutLine = (part) => (shop) => {
    const y = (token) => (token[2] + token[4]) / 2;
    const found = tokensWith(shop, part).sort((a, b) => y(b) - y(a))[0];
    shop.tables = shop.tables.map((page) => (page.includes(found) ? page.filter((token) => Math.abs(y(token) - y(found)) > 5) : page));
  };
  const noCD = convert('takaoka-otayadori', withoutLine('(日曜・祝'));
  days(noCD, { '2026-12-20': '?', '2026-12-26': '?', '2027-01-03': '?', '2026-12-24': on(row, '2026-12-24'), '2026-12-25': on(row, '2026-12-25') });
  const noAB = convert('takaoka-otayadori', withoutLine('(金曜翌5'));
  days(noAB, { '2026-12-24': '?', '2027-01-04': '?', '2026-12-26': on(row, '2026-12-26'), '2027-01-03': on(row, '2027-01-03') });
});

test('日ごとの営業時間を読む店に、別の営業時間のお知らせがあれば店ごと不明', () => {
  for (const name of ['takaoka-otayadori', 'kanda-minamiguchi', 'koga-sakuragaoka', 'akashi-okubo']) {
    for (const text of ['平日は14時から営業しています', '平日は14時オープンになりました', '月~木 14時オープン、翌2時クローズ', '平日は14時からです。', 'まふ実施中!平日は14:00~となります。']) {
      unclear(convert(name, addNews(text)), /^news-hours/);
    }
    // 載せないプランの時刻・時刻の無い話は、営業時間と食い違わない
    for (const text of ['深夜フリータイムは22時~翌5時です', '30名様以上入れるパーティールームも!']) assert.equal(convert(name, addNews(text)).status, 'priced', text);
  }
});

test('営業時間の決まりが 2 種類重なる日・金曜の決まりがある店の切る日は決めない', () => {
  const both = convert('kanda-minamiguchi', addNote('※12/25~1/4までは24時間営業となります'));
  days(both, { '2026-12-24': '?', '2026-12-26': '11:00-18:00 400/? | 18:00-31:00 1110/?', '2026-12-28': '?', '2027-01-04': '?' });
  const friday = convert('kanda-minamiguchi', addNote('※金曜日:9時~18時は通常、18時~閉店までA料金でのご案内になります'));
  days(friday, { '2026-12-24': '?', '2026-12-26': '11:00-18:00 400/? | 18:00-31:00 1110/?' });
});

test('栄3丁目: ★の日が決まらないので、どの日も 23 時以降は "?"。23 時までは表のとおり', () => {
  const row = convert('sakae-3chome');
  days(row, { '2026-12-24': '11:00-18:00 550/? | 18:00-23:00 850/? | 23:00-31:00 ?/?', '2026-12-31': '11:00-18:00 550/? | 18:00-23:00 950/? | 23:00-31:00 ?/?' });
  assert.equal(row.order_requirements[0].code, 'unknown');
  noticed(row, '★がある日は23時以降');
  unclear(convert('sakae-3chome', changeNotice('★がある日は23時以降', '★がある日は22時以降')), /^calendar-note/);
});

// ---- 料金・日・時間を変えない文、日や区分だけを "?" にする文 ----

test('浦和: 12 月は一部の料金が変わるので全部 "?"。1 月だけ出す。1 名様は別の表', () => {
  const row = convert('urawa');
  days(row, { '2026-12-24': '?', '2026-12-31': '?', '2027-01-01': '11:00-18:00 420/500 | 18:00-31:00 800/900', '2027-01-04': '11:00-18:00 300/400 | 18:00-31:00 600/700' });
  days(row, { '2026-12-31': '?', '2027-01-01': '11:00-18:00 500/500 | 18:00-31:00 900/900', '2027-01-04': '11:00-18:00 400/400 | 18:00-31:00 700/700' }, 'solo');
  unclear(convert('urawa', change('12月は一部料金', '12月は', '1月は')), /^pattern-note/);
  // 「お一人様の料金表示」の文が 2 名様以上の表にあれば、どちらの金額か決まらない
  assert.equal(tokensWith(shops[idOf('urawa')], 'お一人様の場合料金が異なる場合').length, 1);
  unclear(convert('urawa', change('お一人様の場合料金が異なる場合', /お一人様の場合.*$/, 'お一人様の料金表示となっております')), /^pattern-note ※非会員の方、お一人様の料金表示となっております/);
});

test('行徳駅前: 題の「2名様以上」「1名様」で表を分ける', () => {
  const row = convert('gyotoku-ekimae');
  assert.equal(on(row, '2026-12-24'), '12:00-18:00 220/? | 18:00-31:00 550/?');
  assert.equal(on(row, '2026-12-24', 'solo'), '12:00-18:00 270/? | 18:00-31:00 660/?');
  // 2 つの題がそろっていなければ、残ったほうも知らない題のまま
  unclear(convert('gyotoku-ekimae', change('1名様での利用料金', /^1名様/, '3名様')), /^pattern-title/);
  assert.equal(convert('gyotoku-ekimae', (shop) => { shop.tables = [shop.tables[1]]; }).status, 'unknown');
  assert.equal(convert('gyotoku-ekimae', change('1名様での利用料金', '1名様', '2名様以上')).status, 'unknown');
});

test('藤枝駅前・岡谷: 題の飲み物の条件。題の全体が決まった形のときだけ読む', () => {
  const fujieda = convert('fujieda-ekimae');
  assert.equal(on(fujieda, '2026-12-25'), '11:00-18:00 450/? | 18:00-29:00 660/?');
  assert.deepEqual([fujieda.order_requirements[0].code, fujieda.drink_bar], ['unknown', '?']);
  const okaya = convert('okaya');
  // 一般の欄は会員と同じ額＋fees（v3_maneki_general.test.mjs）
  assert.equal(on(okaya, '2026-12-24'), '11:00-18:00 300/300 | 18:00-30:00 550/550');
  assert.equal(okaya.order_requirements[0].text, 'ワンドリンクの注文、またはドリンクバーの注文が必要');
  unclear(convert('okaya', change('orドリンクバー制', 'ドリンクバー制', 'ドリンクバー制(C・D日は+300円)')), /^pattern-title/);
  // 「C.D日は…」は、前が「※ワンドリンクオーダー制」のときだけ
  unclear(convert('fujieda-ekimae', change('ワンドリンクオーダー制', 'ワンドリンクオーダー制', 'ドリンクバーオプション制')), /^pattern-title/);
});

test('1 名様の料金が違うと書いた注記のどれでも、1 名様は "?"（金額を同じにしない）', () => {
  const [mark] = tokensWith(shops[idOf('fujieda-ekimae')], '50円/30分毎');
  const y = (token) => (token[2] + token[4]) / 2;
  const withNote = (text) => convert('fujieda-ekimae', (shop) => {
    shop.tables = shop.tables.map((page) => page.filter((token) => !page.some((other) => norm(other[0]) === norm(mark[0])) || Math.abs(y(token) - y(mark)) > 5));
    if (text) addNote(text)(shop);
  });
  assert.deepEqual(convert('fujieda-ekimae').schedule.solo, { base: '?', periods: [] });
  assert.equal(withNote('').schedule.solo, undefined); // 注記が無ければ印は付かない（この試験が印を見ていることの確かめ）
  const texts = MORE_NOTES.map(([text]) => text).filter((text) => text.includes('お一人様'));
  assert.equal(texts.length, 6);
  for (const text of texts) assert.deepEqual(withNote(text).schedule.solo, { base: '?', periods: [] }, text);
});

test('茂原駅前・別府駅前: カレンダーの下の営業時間が表の帯を含むときだけ読む', () => {
  const mobara = convert('mobara-ekimae');
  assert.equal(on(mobara, '2026-12-25'), '12:00-18:00 400/? | 18:00-29:00 600/?');
  assert.equal(on(mobara, '2026-12-25', 'solo'), '12:00-18:00 600/? | 18:00-29:00 900/?');
  noticed(mobara, '24時間営業');
  unclear(convert('mobara-ekimae', change('24時間営業', '24時間営業', '13時から営業')), /^calendar-hours/);
  // 表の時間帯が、書かれたどの日の営業時間にも入る範囲（9時〜翌5時）より広ければ読まない
  for (const name of ['mobara-ekimae', 'beppu-ekimae']) unclear(convert(name, change('翌5:00', '翌5:00', '翌7:00')), /^calendar-hours/);
  const beppu = convert('beppu-ekimae');
  days(beppu, { '2026-12-24': '11:00-18:00 220/220 | 18:00-29:00 340/340', '2026-12-25': '11:00-18:00 400/400 | 18:00-29:00 500/500', '2027-01-04': '11:00-18:00 340/340 | 18:00-29:00 450/450' });
  assert.deepEqual(beppu.schedule.solo, beppu.schedule.regular); // 1 名様の額は fees（v3_maneki_general.test.mjs）
  noticed(beppu, 'D料金・1月3日・1月11日:~翌5時');
  assert.equal(convert('beppu-ekimae', changeNotice('9時', '13時')).status, 'unknown');
});

test('沖縄美里: 1.5 倍の区分は "?"、年齢の制限は原文を残す。祝日の C土日 は "?"', () => {
  const row = convert('okinawa-misato');
  days(row, { '2026-12-24': '11:00-17:00 165/? | 17:00-31:00 330/?', '2026-12-25': '11:00-17:00 473/? | 17:00-31:00 550/?', '2027-01-09': '11:00-17:00 429/? | 17:00-31:00 495/?', '2027-01-11': '?' });
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  noticed(row, '平日9時~15時受付不可');
  // 表のページに、日付の無い特別期間の話が別にあれば読まない
  assert.equal(convert('okinawa-misato', changeNotice('D年末', 'D年末 特別期間は料金が異なります')).status, 'unknown');
});

test('高岡駅南: 「12/26~1/3」は、同じ高さの行の全体が朝うたの受付のときだけ読む', () => {
  unclear(convert('takaoka-ekinan', change(':朝うた7', '朝うた', '昼')), /^pattern-note 12\/26~1\/3/);
});

test('高岡駅南: 24 時間営業の日が書かれた店（表は翌7時まで）は、ほかの日を決めない', () => {
  // 表は「12/25~1/2」、お知らせは「12月27日~1月3日」。食い違うので、今の店は店ごと不明
  unclear(convert('takaoka-ekinan'), /^news-hours/);
  const quiet = (edit = () => {}) => convert('takaoka-ekinan', (shop) => { shop.news = []; edit(shop); });
  const row = quiet();
  days(row, { '2026-12-01': '?', '2026-12-24': '?', '2026-12-25': '11:00-18:00 380/? | 18:00-31:00 420/?', '2026-12-26': '11:00-18:00 380/? | 18:00-31:00 500/?', '2027-01-02': '11:00-18:00 380/? | 18:00-31:00 500/?', '2027-01-03': '?', '2027-01-05': '?' });
  for (const plan of ['夜フリータイム', '深夜フリータイム', 'まふ']) noticed(row, `12/25~1/224時間営業:${plan}翌6:00まで`);
  // 言い回しが違う・期間が欠けた・暦に無い日付なら店ごと不明
  unclear(quiet(change('24時間営業', '24時間営業', '深夜も営業')), /^pattern-row-hours/);
  unclear(quiet(change('12/25~1/2', /^.*$/, '')), /^pattern-row-hours/);
  unclear(quiet(change('12/25~1/2', '1/2', '2/2')), /^hours-dates-not-in-calendar/);
  // 表が翌5時までなら、24 時間営業の日の形ではない。時間帯は変えず、文を notices に残す
  const short = quiet(change('翌7:00', '翌7:00', '翌5:00'));
  assert.equal(on(short, '2026-12-24'), '11:00-18:00 300/? | 18:00-29:00 395/?');
  noticed(short, '24時間営業:まふ翌6:00まで');
});

test('どの日・いくらかが決まらない文の店は不明のまま（水戸駅前・北野坂・千曲）', () => {
  for (const name of ['mito-ekimae', 'kitanozaka', 'chikuma']) unclear(convert(name), /^pattern-note/);
});

test('読めた店のどれでも、知らない注記を 1 つ足せば店ごと不明', () => {
  for (const name of Object.keys(shops).map((id) => id.slice(3, -6))) {
    for (const text of ['※12月30日は料金が異なります', '※土曜日は15時オープンとなります', '※「A」の営業時間は変更になる場合がございます']) {
      unclear(convert(name, addNote(text)));
    }
  }
});

// ---- 部品 ----

test('dayNote: 文の全体が決まった形のときだけ', () => {
  for (const text of ['※「C」の営業時間は翌3:00まで、フリータイムは翌2:00までとなります', '※月~金は12時オープンとなります。', 'C10:00~翌5:00(日曜・祝翌2:00)D10:00~翌5:00']) assert.ok(dayNote(text), text);
  for (const text of [
    '※「C」の営業時間は翌3:00まで、フリータイムは翌2:00までとなります※土日は別料金', '※「C」の営業時間は翌13:00までとなります', '※「C」の営業時間は翌3:75までとなります',
    '※土日は12時オープンとなります', '※月~金は3時オープンとなります', 'A13:00~翌2:00A10:00~翌5:00', 'A13:00~2:00', 'A13:00~翌2:00(火曜翌5:00)', '',
  ]) assert.equal(dayNote(text), null, text);
});

test('dayCuts: 決まりが重なる日は狭いほう、決まらない日があれば決めない。区分が無ければ null', () => {
  const rules = ['※「C」の営業時間は翌3:00までとなります', '※13日、20日は、営業時間が23時までとなり、フリーは22時までとなります', '※月~金は14時オープンとなります'].flatMap((text) => dayNote(text).dayRules);
  const at = (date, label, columns = ['A', 'C']) => dayCuts(rules, [{ date, label }], { columns, isHoliday: (value) => value === '2027-01-11' })?.[0];
  assert.deepEqual(at('2026-12-13', 'C'), { close: 1380 });
  assert.deepEqual(at('2026-12-14', 'C'), { open: 840, close: 1620 });
  assert.equal(at('2026-12-19', 'A'), null);
  assert.deepEqual(at('2027-01-11', 'C'), { close: 1620, doubtUntil: 840 });
  assert.equal(at('2026-12-13', 'C', ['A']), undefined);
});

test('dayCuts: 「平日」の文は、祝日と 12/29〜1/3 の月〜金の、その時刻より後を決めない', () => {
  const { dayRules } = dayNote('※平日とD期間以外の日曜日(1/3.1/11含む)は翌2時までの営業時間になります');
  const at = (date) => dayCuts(dayRules, [{ date, label: 'A' }], { columns: ['A', 'D'], isHoliday: (value) => value === '2026-11-23' })[0];
  assert.deepEqual(at('2026-11-24'), { close: 1560 });
  for (const date of ['2026-11-23', '2026-12-29', '2027-01-01']) assert.deepEqual(at(date), { doubtFrom: 1560 }, date);
});

test('calendarTail・titleFirst: 続きの文は決まった文のすぐ後だけ、題の移動は決まった営業時間の文のときだけ', () => {
  const head = '黒Cはフリータイム実施あり11:00~18:00(税込み2,200円';
  const tail = '一人・一般は+500円)';
  assert.ok(calendarTail(tail, [head, tail]));
  for (const notes of [[tail], ['ほかの文', tail], [tail, head], [head, 'ほかの文', tail]]) assert.ok(!calendarTail(tail, notes));
  const beppu = shops[idOf('beppu-ekimae')].notices;
  const moved = (notices) => titleFirst(notices).filter((notice, i) => notice !== notices[i]).length;
  assert.equal(moved(beppu), 1);
  assert.equal(moved(beppu.map((notice) => ({ ...notice, text: `${notice.text} 12月30日は休業` }))), 0);
});

test('planRowHours: 営業時間の語と時刻・日付のある文は、決まった形でなければ unclear', () => {
  assert.deepEqual(planRowHours(['12/25~1/224時間営業:まふ翌6:00まで'], 1860).hours, [{ week: {}, dates: [['12-25', '01-02', ['05:00', '29:00']]] }]);
  assert.deepEqual(planRowHours(['営業時間', 'オープン'], 1860), { texts: [], hours: [] });
  for (const text of ['CLOSE', 'OPEN', '閉店1時間前', '※12月25日のみ実施']) assert.ok(!hoursWords(text), text);
  for (const text of ['24時間営業', '21時閉店', '14:00オープン']) assert.ok(hoursWords(text), text);
  for (const text of ['24時間営業', '12/25~1/224時間営業', '12/25は21時閉店', '平日14:00オープン', '12/25~1/224時間営業:夜通常翌6:00まで']) assert.equal(planRowHours([text], 1860).unclear, text);
});

test('cutTable: 切った外に金額を置かない。元の表は変えない', () => {
  const plan = (band, price) => ({ band, rows: [{ label: '全日', days: ['mon'], prices: [price, '?'] }] });
  const table = { bands: [{ label: '昼', from: '11:00', to: '18:00' }, { label: '夜', from: '18:00', to: 'CLOSE' }], plans: [plan(0, 300), plan(1, 500)] };
  const copy = structuredClone(table);
  assert.equal(cutTable(table, { open: 600 }), table);
  assert.deepEqual(cutTable(table, { open: 1080 }).plans, [plan(0, 500)]);
  assert.deepEqual(cutTable(table, { close: 1620 }).bands.map((band) => band.to), ['18:00', '27:00']);
  assert.deepEqual(cutTable(table, { doubtFrom: 1380 }).plans.map((item) => item.rows[0].prices[0]), [300, 500, '?']);
  assert.equal(cutTable(table, { close: 600 }), null);
  assert.deepEqual(table, copy);
});
