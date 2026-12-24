// scripts/v3/maneki.mjs の、注記・表の題・営業時間・店のお知らせ・金曜の決まりの読み方の試験（2026-12-24）。通信しない。
// 入力は tests/fixtures/v3/maneki/shops-a-20261224.json（実データの 18 店の使う欄だけ）と、それを試験の中で書き換えた写し。
// 期待する金額は、公式の表の文字と座標から人が読んだもの。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-a-20261224.json', import.meta.url), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const convert = (name, change = () => {}) => {
  const shop = structuredClone(fixture.shops[idOf(name)]);
  change(shop);
  const row = convertShop(idOf(name), shop, { today: fixture.today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const periodOn = (row, date, part) => row.schedule[part].periods.find((item) => item.from <= date && (item.to === null || date <= item.to));
// その日の会員の金額 [昼, 夜]。表が無ければ "?"
const pricesOn = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const { table } = periodOn(row, date, part);
  if (table === '?') return '?';
  return row.tables[table].plans.map((plan) => plan.rows[0].prices[0]);
};
const bandsOn = (row, date) => row.tables[periodOn(row, date, 'regular').table].bands.map((band) => `${band.from}-${band.to}`);
const norm = (text) => text.normalize('NFKC').replace(/\s+/g, '');
const replaceToken = (shop, from, to, page = 0) => {
  const found = shop.tables[page].filter((token) => norm(token[0]) === from);
  assert.ok(found.length, `文字が無い: ${from}`);
  for (const token of found) token[0] = to;
};
const addNote = (text) => (shop) => shop.tables.forEach((raw) => raw.push([text, 76, 775, 400, 785]));
const editNews = (from, to) => (shop) => {
  const notice = shop.news.find((item) => item.text.includes(from));
  assert.ok(notice, `お知らせが無い: ${from}`);
  notice.text = notice.text.replace(from, to);
};
const editCalendar = (from, to) => (shop) => {
  const notice = shop.notices.find((item) => item.text.includes('カレンダー'));
  assert.ok(notice.text.includes(from), `カレンダーに無い: ${from}`);
  notice.text = notice.text.replace(from, to);
};
const unclear = (row, detail) => {
  assert.equal(row.status, 'unknown');
  assert.match(row.detail, detail);
};

test('表の題の言い換え: 2 名様以上の表と 1 名様の表を分けて読む。知らない題は読まない', () => {
  const mihara = convert('mihara-ekimae');
  assert.deepEqual(pricesOn(mihara, '2026-12-28'), [495, 693]);
  assert.deepEqual(pricesOn(mihara, '2026-12-28', 'solo'), [605, 913]);
  const kisarazu = convert('kisarazu-ekimae'); // 「2名様~」と「1名様・非会員」
  assert.deepEqual(pricesOn(kisarazu, '2026-12-28'), [200, 650]);
  assert.deepEqual(pricesOn(kisarazu, '2026-12-28', 'solo'), [250, 700]);
  assert.ok(kisarazu.tables.every((table) => table.plans.every((plan) => plan.rows[0].prices[1] === '?'))); // 一般は "?"
  const kurashiki = convert('kurashiki-sasaoki');
  assert.deepEqual(pricesOn(kurashiki, '2026-12-28'), [300, 500]);
  assert.deepEqual(pricesOn(kurashiki, '2026-12-28', 'solo'), [450, 750]);
  for (const title of ['(おひとり様カラオケ料金)12月は値上げ', '(おひとり様カラオケ特別料金)', '2名様以上での利用料金']) {
    unclear(convert('mihara-ekimae', (shop) => replaceToken(shop, '(おひとり様カラオケ料金)', title, 1)), /^pattern-title /);
  }
});

test('表の題の飲み物の条件: 決まるものだけ one_drink、含むか別かの書いていないもの・日で変わるものは unknown', () => {
  const asahi = convert('asahi');
  assert.deepEqual(pricesOn(asahi, '2026-12-14').length, 2);
  assert.equal(asahi.order_requirements[0].code, 'one_drink');
  assert.equal(asahi.drink_bar, false);
  const honten = convert('yokohama-honten'); // 12/25〜1/3 だけオプションオーダー制
  assert.equal(honten.order_requirements[0].code, 'unknown');
  assert.equal(honten.drink_bar, '?');
  const drinkBar = convert('kumegawa', (shop) => replaceToken(shop, '※ワンドリンクオーダー制', '※ドリンクバー制'));
  assert.equal(drinkBar.order_requirements[0].code, 'unknown');
  unclear(convert('kumegawa', (shop) => replaceToken(shop, '※ワンドリンクオーダー制', '※ドリンクバー制(550円)')), /^pattern-title /);
});

test('注記: 30 分の料金に触れない文は完全一致で通し、言い回しが違えば通さない', () => {
  const base = convert('kumegawa');
  assert.deepEqual(pricesOn(base, '2026-12-28'), [480, 650]);
  for (const text of [
    '※ZEROカラは土日祝と12月19日~1月11日の間、D料金と同じ価格です。',
    '※C・D料金のまふ開始時間は23時となります。',
    '※全日、アルコール飲み放題夜フリータイムは実施しております。',
    '※全日飲み放題(室料込み)30分/1000円フリー飲み放題(室料込み)5000円',
    '※16歳未満のみの利用は18時までコースによっては最終受付時間が異なります',
  ]) assert.deepEqual(convert('kumegawa', addNote(text)), base, text);
  for (const text of [
    '※昼通常は土日祝と12月19日~1月11日の間、D料金と同じ価格です。',
    '※C・D料金の夜通常の開始時間は23時となります。',
    '※C・D料金のまふ開始時間は23時となります。12/31は料金が変わります',
    '※時間帯はA,B,Cによって異なる場合がございますので詳しくは店舗にお問い合わせください。',
    '※土曜日・C料金のまふは変更になる場合がございます。ご了承ください。',
    '※平日は14時OPENとなりますが、12/31は変わります',
    '※12月28日~1月3日は翌3時までの営業です。1/1は異なります',
  ]) unclear(convert('kumegawa', addNote(text)), /^pattern-note /);
  // 営業していない時間に金額を置かない決まり。書かれた時刻で当たる日の時間帯を切るので、14 時前・翌3時より後に金額は出ない（2026-12-24）
  const bandsOn = (row, date) => row.tables[row.schedule.regular.periods.find((item) => item.from <= date && date <= item.to).table].bands;
  assert.equal(bandsOn(convert('kumegawa', addNote('※平日は14時OPENとなります')), '2026-12-28')[0].from, '14:00');
  assert.equal(bandsOn(convert('kumegawa', addNote('※12月28日~1月3日は翌3時までの営業です。')), '2026-12-28').at(-1).to, '27:00');
});

test('注記: 非会員・1 名様の倍率や追加額は金額にせず "?"。会員の 2 名様以上はそのまま', () => {
  const naha = convert('naha-wakasadori'); // 「非会員の方2倍料金、お一人様の場合1.5倍料金」
  assert.deepEqual(pricesOn(naha, '2026-12-19').length, 2);
  assert.deepEqual(naha.schedule.solo, { base: '?', periods: [] });
  assert.ok(naha.tables.every((table) => table.plans.every((plan) => plan.rows[0].prices[1] === '?')));
  unclear(convert('naha-wakasadori', (shop) => replaceToken(shop, '※非会員の方2倍料金', '※土日は2倍料金')), /^pattern-note /);
});

test('2 行に分かれた注記は、つないだ文が一致するときだけ読む', () => {
  assert.deepEqual(pricesOn(convert('kakogawa'), '2026-12-28'), [380, 590]);
  assert.deepEqual(pricesOn(convert('yanai'), '2026-12-28'), [130, 320]);
  assert.deepEqual(pricesOn(convert('yanai'), '2026-12-28', 'solo'), [250, 390]);
  // 後ろの行だけ（主語が分からない）は通さない
  unclear(convert('kumegawa', addNote('ンクバーオーダー制(680円)となります。')), /^pattern-note /);
  unclear(convert('kumegawa', addNote('C・D料金日と同じ学生様料金の室料が発生致します。')), /^pattern-note /);
});

test('「※DB付き」は載せないプランの行の中だけ無視する。表の下にあれば表全体の話かもしれないので読まない', () => {
  assert.equal(convert('umeda-shibata').status, 'priced');
  unclear(convert('umeda-shibata', addNote('※DB付き')), /^pattern-note ※DB付き/);
});

test('営業時間: 開店と閉店の両方が書かれた文は行の hours にし、書かれていない日は "?"', () => {
  const chiba = convert('chiba-chuo');
  assert.deepEqual(chiba.hours.week.mon, ['14:00', '29:00']);
  assert.deepEqual(chiba.hours.week.sat, ['11:00', '29:00']);
  assert.deepEqual(chiba.hours.overrides, [{ from: '2026-12-25', to: '2026-12-31', hours: ['11:00', '29:00'] }]);
  assert.deepEqual(pricesOn(chiba, '2026-12-28'), [550, 800]);
  assert.equal(pricesOn(chiba, '2027-01-01'), '?'); // 祝日。「平日」にも「土日」にも入らない
  assert.equal(pricesOn(chiba, '2027-01-11'), '?');
  assert.deepEqual(bandsOn(chiba, '2026-12-28'), ['11:00-18:00', '18:00-29:00']); // 表は翌 7:00 まで。どの日も翌 5 時に閉まる
  const bisai = convert('bisai');
  assert.deepEqual([bisai.hours.week.thu, bisai.hours.week.fri, bisai.hours.week.sat, bisai.hours.week.sun],
    [['09:00', '29:00'], ['09:00', '29:00'], ['05:00', '29:00'], ['05:00', '29:00']]);
  assert.deepEqual(bandsOn(bisai, '2026-12-28'), ['11:00-18:00', '18:00-31:00']); // 24 時間営業の日があるので切らない
  const mishima = convert('mishima-minamiguchi'); // カレンダーの文とお知らせで「週末」が食い違う
  assert.deepEqual([mishima.hours.week.mon, mishima.hours.week.fri, mishima.hours.week.pre_hol], [['09:00', '29:00'], '?', '?']);
  assert.deepEqual(pricesOn(mishima, '2026-12-28'), [380, 550]);
  assert.equal(pricesOn(mishima, '2026-12-31'), '?'); // 祝前日
  assert.equal(pricesOn(mishima, '2026-12-26'), '?');
});

test('24 時間営業の期間だけが書かれた店は、その日だけ金額を出す', () => {
  const row = convert('kurashiki-sasaoki');
  assert.equal(pricesOn(row, '2026-12-24'), '?');
  assert.deepEqual(pricesOn(row, '2027-01-02'), [300, 500]);
  assert.equal(pricesOn(row, '2027-01-03'), '?');
  assert.deepEqual(pricesOn(row, '2027-01-09'), [253, 440]); // 土曜
});

test('営業時間の文は、時刻が 1 つ違っても・表の時間帯が営業時間より広くても読まない', () => {
  const token = (shop, from, to) => {
    const notice = shop.notices.find((item) => norm(item.text).includes('カレンダー'));
    notice.text = notice.text.replace(from, to);
    for (const raw of shop.tables) for (const item of raw) item[0] = item[0].replace(from, to);
  };
  unclear(convert('chiba-chuo', (shop) => token(shop, '14時', '15時')), /^calendar-hours /);
  assert.deepEqual(pricesOn(convert('kodaira-kitaguchi'), '2026-12-28'), [561, 770]);
  assert.equal(convert('kodaira-kitaguchi').hours, undefined); // 表の帯（11:00〜翌 3:00）がどの日の営業時間にも入る
  unclear(convert('kodaira-kitaguchi', (shop) => replaceToken(shop, '翌3:00', '翌4:00')), /^calendar-hours /);
  assert.deepEqual(convert('mihara-ekimae').hours.week.sun, ['09:00', '27:00']);
  unclear(convert('mihara-ekimae', editNews('翌3:00', '翌2:00')), /^notice-undated /);
});

test('お知らせ: 食べ物などのキャンペーンは告知にしない。同じお知らせに料金の文があれば告知のまま', () => {
  assert.equal(convert('kumegawa').schedule.regular.periods.some((item) => item.label.startsWith('告知')), false);
  // 同じお知らせに室料の話があれば、キャンペーンの文も除かずに全文を告知として読む（全文の日付は 12月1日〜1月11日なので、全部の日が決まらない）
  unclear(convert('kumegawa', editNews('皆様のご来店を', '12月28日は室料が変わります。皆様のご来店を')), /^calendar-all-days-noticed/);
  // 別のお知らせなら、書かれた日だけ
  const price = convert('kumegawa', (shop) => shop.news.push({ date: '2026-12-08', text: '12月28日は室料が変わります。' }));
  assert.equal(pricesOn(price, '2026-12-28'), '?');
  assert.deepEqual(pricesOn(price, '2026-12-29'), [480, 650]);
  for (const text of ['特別料金期間中は店舗へお問い合わせ下さいませ。', '新料金登場!', '価格も見直し、値下げを実施しました!', '年末年始は営業時間を変更します。']) {
    unclear(convert('kumegawa', (shop) => shop.news.push({ date: '2026-12-08', text })), /^notice-undated /);
  }
  // 休まず営業する案内だけは通す
  const plain = convert('kumegawa');
  assert.deepEqual(convert('kumegawa', (shop) => shop.news.push({ date: '2026-12-08', text: '年末年始も休まず営業します!' })), plain);
  // 24 時間営業の案内は、金額はそのままで、原文を notices に残す
  assert.deepEqual(convert('kumegawa', (shop) => shop.news.push({ date: '2026-12-08', text: '年末年始も24時間営業です!' })),
    { ...plain, notices: [...plain.notices, { text: '年末年始も24時間営業です!', from: null, to: null }] });
});

test('お知らせ: 休業日は日付の書かれた日を "?" にする。日付が無ければ店ごと不明', () => {
  const row = convert('ebina');
  assert.deepEqual(pricesOn(row, '2026-12-30'), [600, 850]);
  for (const date of ['2026-12-31', '2027-01-01', '2027-01-02']) assert.equal(pricesOn(row, date), '?', date);
  assert.deepEqual(pricesOn(row, '2027-01-03'), [600, 850]);
  unclear(convert('ebina', editNews('休業日:2027年1月1日(金)', '休業日:未定')), /^notice-undated /);
});

test('金曜の 18 時までは前日の 18 時までと同額: 元日は除き、前日のパターンが無ければ "?"', () => {
  const row = convert('aikou-ishida'); // A 250/400、B 350/550、C 350/600、D 400/680
  assert.deepEqual(pricesOn(row, '2026-12-24'), [350, 600]);
  assert.deepEqual(pricesOn(row, '2026-12-25'), [350, 680]); // 昼は木曜の C、夜は金曜の D
  assert.deepEqual(pricesOn(row, '2026-12-11'), [250, 600]); // 昼は木曜の A、夜は金曜の C
  assert.deepEqual(pricesOn(row, '2027-01-01'), [400, 680]); // 元日
  assert.deepEqual(pricesOn(row, '2026-12-26'), [400, 680]);
  assert.equal(pricesOn(row, '2027-01-15'), '?'); // 「通常」の列が表に無い
  unclear(convert('aikou-ishida', editCalendar('元日を除く', '年末年始を除く')), /^calendar-note /);
});

test('金曜は 18 時まで通常・18 時から A: カレンダーが「通常」の金曜だけに当て、ほかの金曜は "?"', () => {
  const row = convert('kanazawa-arimatsu'); // 通常 230/360、A 300/500、B 340/600
  assert.deepEqual(pricesOn(row, '2027-01-15'), [230, 500]);
  assert.deepEqual(pricesOn(row, '2027-01-14'), [230, 360]);
  for (const date of ['2026-12-25', '2027-01-01', '2027-01-08']) assert.equal(pricesOn(row, date), '?', date);
  assert.deepEqual(pricesOn(row, '2026-12-26'), [340, 600]);
});

test('古い形の表の「会員制の料金でございます」は、会員・一般の欄を変えない', () => {
  const row = convert('tottori-yasunaga');
  assert.equal(row.status, 'priced');
  assert.deepEqual(row.tables[0].plans.map((plan) => plan.rows.map((item) => item.prices)), [[[200, 300], [55, 83]], [[300, 450], [250, 375]]]);
});
