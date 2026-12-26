// まねきねこの、公式の別の記録では営業していない時間の金額（scripts/v3/maneki/open-hours.mjs）の試験。公式には行かない。
// 見本は実データの写し（tests/fixtures/v3/maneki/shops-oh-20261224.json）と、それを試験の中で書き換えた写し。
// 期待する時刻・日は、公式のお知らせ・営業時間の欄・料金表の注記から人が読んだもの。書き換えた写しでは「誤った金額を出さない」ことを確かめる。
// 実行: node --test tests/v3_maneki_oh.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertManekiV3, convertShop, storeHoursOf } from '../scripts/v3/maneki.mjs';
import { doubtTable, narrowHours, newsHours, pageHours, weekHours } from '../scripts/v3/maneki/open-hours.mjs';
import { readSpecial } from '../scripts/v3/maneki/special.mjs';

const { shops, hours, today } = JSON.parse(readFileSync(new URL('./fixtures/v3/maneki/shops-oh-20261224.json', import.meta.url), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const convert = (name, { edit = () => {}, storeHours = hours[idOf(name)] } = {}) => {
  const shop = structuredClone(shops[idOf(name)]);
  edit(shop);
  const row = convertShop(idOf(name), shop, { today, looks: new Set(), storeHours });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const at = (row, date) => row.schedule.regular.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? row.schedule.regular.base;
// その日に会員の金額が残る時間「始まり-終わり」。帯が続けばつなぐ
const priced = (row, date) => {
  assert.equal(row.status, 'priced', row.detail);
  const table = row.tables[at(row, date)];
  if (!table) return '?';
  const out = [];
  for (const plan of table.plans) {
    if (plan.rows.every((item) => item.prices.every((price) => price === '?'))) continue;
    const { from, to } = table.bands[plan.band];
    if (out.at(-1)?.[1] === from) out.at(-1)[1] = to; else out.push([from, to]);
  }
  return out.map((span) => span.join('-')).join(' ');
};
const days = (row, expected) => { for (const [date, text] of Object.entries(expected)) assert.equal(priced(row, date), text, date); };
const addNews = (text, date = '2026-12-01') => (shop) => { shop.news = [{ text, date }]; };
// 空白を消したお知らせの文字を書き換える
const packed = (text) => text.normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');
const replaceNews = (from, to) => (shop) => {
  const found = shop.news.filter((notice) => packed(notice.text).includes(packed(from)));
  assert.ok(found.length > 0, `お知らせに無い: ${from}`);
  for (const notice of found) notice.text = packed(notice.text).replace(packed(from), to);
};
// 注記と表の文字の両方を書き換える
const replacePdf = (from, to) => (shop) => {
  let hit = 0;
  const swap = (text) => { const next = text.normalize('NFKC'); if (!next.includes(from)) return text; hit += 1; return next.replace(from, to); };
  for (const notice of shop.notices) notice.text = swap(notice.text);
  for (const page of shop.tables) for (const token of page ?? []) token[0] = swap(token[0]);
  assert.ok(hit > 0, `料金表に無い: ${from}`);
};
const spans = (text) => newsHours(text)?.items.map((item) => `${[...item.days.sure].join('/')} ${item.open / 60}-${item.close / 60}`);

// ---- 1. お知らせの曜日ごとの営業時間 ----

test('お知らせの曜日ごとの営業時間より後だけを "?" にする（実データの 5 店）', () => {
  // 平日 9:00〜翌5:00 に変更。土曜は書かれていないので減らさない。日曜の夜は、次の日が 9 時開店なので翌5時まで
  days(convert('aobadai'), { '2027-01-05': '11:00-29:00', '2027-01-08': '11:00-29:00', '2027-01-09': '11:00-31:00', '2027-01-03': '11:00-29:00' });
  // 月〜木 翌6時、金は通し、土は 24 時間、日は翌6時
  days(convert('suwa-inter'), { '2027-01-07': '11:00-30:00', '2027-01-08': '11:00-31:00', '2027-01-09': '11:00-31:00', '2027-01-10': '11:00-30:00' });
  days(convert('hodogaya-ekimae'), { '2027-01-05': '11:00-29:00', '2027-01-09': '11:00-29:00' });
  // 月〜木・日 翌3時、金土祝前 翌5時。12/31 は祝前日
  days(convert('iwaki-yumoto'), { '2027-01-07': '12:00-27:00', '2027-01-08': '12:00-29:00', '2027-01-09': '12:00-29:00', '2027-01-03': '12:00-27:00', '2026-12-31': '12:00-29:00' });
  // 月〜木・日・祝 翌6時、金・祝前・土 翌7時
  days(convert('numazu-kitaguchi'), { '2027-01-07': '11:00-30:00', '2027-01-08': '11:00-31:00', '2027-01-09': '11:00-31:00', '2027-01-11': '11:00-30:00', '2026-12-31': '11:00-31:00' });
});

test('残す時間の金額は、お知らせが無いときと同じ', () => {
  const cut = convert('aobadai');
  const whole = convert('aobadai', { edit: (shop) => { shop.news = []; } });
  const night = (row) => { const table = row.tables[at(row, '2027-01-05')]; return table.plans.filter((plan) => table.bands[plan.band].from === '18:00').map((plan) => plan.rows); };
  assert.equal(priced(whole, '2027-01-05'), '11:00-31:00');
  assert.deepEqual(night(cut), night(whole));
  assert.ok(cut.notices.some((notice) => notice.text.includes('新営業時間9:00')), 'お知らせの原文が無い');
});

test('お知らせの時刻・曜日を変えると、"?" の時間も変わる', () => {
  days(convert('aobadai', { edit: replaceNews('翌5:00', '翌2:00') }), { '2027-01-05': '11:00-26:00', '2027-01-09': '11:00-31:00' });
  days(convert('aobadai', { edit: replaceNews('平日の営業時間', '全日の営業時間') }), { '2027-01-05': '11:00-29:00', '2027-01-09': '11:00-29:00' });
  days(convert('iwaki-yumoto', { edit: replaceNews('金土祝前日9時~翌5時', '金土祝前日9時~翌1時') }), { '2027-01-08': '12:00-25:00', '2027-01-07': '12:00-27:00' });
  // これから変わる店: 変更の日より前は【変更前】の時間。変更の日からは、先の日付を書いたお知らせの決まり（maneki.mjs）で "?"。前の日の夜は、次の日が 9 時開店なので翌5時まで
  const later = (from, to) => convert('aobadai', { edit: (shop) => { replaceNews('2026年10月1日', '2027年1月6日')(shop); replaceNews(from, to)(shop); } });
  days(later('', ''), { '2027-01-04': '11:00-31:00', '2027-01-05': '11:00-29:00', '2027-01-06': '?', '2027-01-07': '?' });
  days(later('旧営業時間24時間営業', '旧営業時間9:00~翌3:00'), { '2026-12-24': '11:00-27:00', '2027-01-05': '11:00-27:00', '2027-01-06': '?' });
  // 前の時間が書いていなければ、変更の日の前にも新しい時間を当てる
  days(later('【変更前】旧営業時間24時間営業', ''), { '2026-12-24': '11:00-29:00', '2027-01-05': '11:00-29:00' });
  // 営業時間と別の文の日付は、変わる日ではない
  days(convert('gifu-kitakata', { edit: addNews('2027年2月1日より駐車場が有料になります。営業時間は9:00～翌3:00です。') }), { '2027-01-05': '11:00-27:00' });
});

test('営業時間の話なのに決まった形で読めないお知らせは、書いてあるいちばん遅い開店・いちばん早い閉店で全部の日を切る。閉まる話を読み切れなければ店ごと不明', () => {
  days(convert('fukuroi', { edit: addNews('ただいま通常 翌5時 早い日は翌2時まで営業中です。') }), { '2027-01-05': '11:00-26:00', '2027-01-09': '11:00-26:00' });
  days(convert('aobadai', { edit: replaceNews('【変更後】', '【変更後】日により 23:00閉店、') }), { '2027-01-05': '11:00-23:00' });
  assert.equal(convert('fukuroi', { edit: addNews('営業時間は日によって異なり、早い日は翌2時に閉まり、遅い日は翌5時閉店です。') }).reason, 'notice_unclear');
  assert.deepEqual(spans('当面の間、営業時間を23時までに短縮いたします。').map((text) => text.split(' ')[1]), ['0-23']);
});

test('曜日ごとの並びの読み方', () => {
  assert.deepEqual(spans('日~木9:00~翌3:00 金・土・祝前9:00~翌5:00'), ['sun/mon/tue/wed/thu 9-27', 'fri/sat/pre_hol 9-29']);
  assert.deepEqual(spans('月~木・・・13時オープン、0時閉店'), ['mon/tue/wed/thu 13-24']);
  assert.deepEqual(spans('【金・祝前日営業時間】は午前9時~翌朝6時となります!'), ['fri/pre_hol 9-30']);
});

test('営業時間の話でない時刻・開店の予定・24 時間営業の宣伝では減らさない', () => {
  for (const text of ['平日9時~12時は30分50円(税込55円)♪', '朝うた毎日8:00~12:00にて営業中!', '5月22日(金)12時OPEN予定!', '24時間営業中!', 'アプリから24時間いつでも簡単予約']) {
    assert.equal(newsHours(text), null, text);
    days(convert('fukuroi', { edit: addNews(text) }), { '2027-01-05': '11:00-30:00', '2027-01-09': '11:00-30:00' });
  }
  days(convert('fukuroi'), { '2027-01-05': '11:00-30:00', '2027-01-09': '11:00-30:00' });
});

// ---- 2. 店のページの営業時間の欄 ----

test('営業時間の欄の読み方。空・時刻の無い文は「何も言えない」', () => {
  for (const [text, open, close] of [['09:00～翌05:00', 9, 29], ['9:00-6:00', 9, 30], ['12:00～24:00', 12, 24], ['9:00～0:00', 9, 24], ['平日9:00～翌3:00 土日10:00～翌5:00', 10, 27], ['午後1:00～翌5:00', 13, 29], ['PM1:00-AM5:00', 13, 29]]) {
    const { open: a, close: b } = pageHours(text);
    assert.deepEqual([a / 60, b / 60], [open, close], text);
  }
  for (const text of ['', '  ', null, undefined, '要確認']) assert.equal(pageHours(text), null, String(text));
  for (const text of ['24時間営業', '24H', '24時間営業(年中無休)', '年中無休 24時間', '0:00～24:00', '00:00～00:00']) assert.deepEqual(pageHours(text), { allDay: true }, text);
  for (const text of ['99:99～翌99:99', 900]) assert.deepEqual(pageHours(text), { unclear: true }, String(text));
});

test('欄が帯より狭い店は、狭い所だけを "?" にする。欄の値が変われば追従する', () => {
  days(convert('kumoji'), { '2027-01-05': '12:00-30:00', '2027-01-09': '12:00-30:00' });
  days(convert('kumoji', { storeHours: '13:00～翌04:00' }), { '2027-01-05': '13:00-28:00' });
  for (const wide of ['09:00～翌07:00', '24時間営業', '', null]) days(convert('kumoji', { storeHours: wide }), { '2027-01-05': '11:00-30:00' });
  days(convert('iidabashi-higashiguchi-2nd'), { '2027-01-05': '12:00-29:00' }); // お知らせの「24時間営業中」では広げない
});

test('欄に数字があるのに時刻として読めなければ、ほかのプランの終わりより後を "?" にする', () => {
  const row = convert('utsunomiya-yanase', { storeHours: '99:99～翌99:99' });
  days(row, { '2027-01-05': '11:00-29:00' });
});

test('欄が広くても、お知らせの狭い営業時間は残る', () => {
  days(convert('aobadai', { storeHours: '24時間営業' }), { '2027-01-05': '11:00-29:00' });
});

test('営業時間が帯と重ならなければ、金額を残さない', () => {
  const row = convert('kumoji', { storeHours: '06:00～10:00' });
  assert.equal(row.status, 'unknown');
  assert.equal(row.reason, 'notice_unclear');
});

test('店の一覧から欄を取る。まねきねこの店が無い一覧は止める', () => {
  assert.deepEqual(storeHoursOf({ shops: [{ id: 'mn-a-store', chain: 'まねきねこ', hours: '9:00～翌5:00' }, { id: 'x', chain: 'ビッグエコー', hours: '1' }] }), { 'mn-a-store': '9:00～翌5:00' });
  assert.throws(() => storeHoursOf({ shops: [] }));
  assert.throws(() => storeHoursOf({}));
  // 欄が一斉に空になったら（公式の作りが変わった・取れない）止める
  const shopsOf = (...list) => ({ shops: list.map((text, i) => ({ id: `mn-${i}-store`, chain: 'まねきねこ', hours: text })) });
  assert.throws(() => storeHoursOf(shopsOf('', '', '')), /営業時間の欄/);
  assert.throws(() => storeHoursOf(shopsOf('24時間営業', '', null)), /営業時間の欄/);
  assert.equal(Object.keys(storeHoursOf(shopsOf('24時間営業', '9:00～翌5:00', ''))).length, 3);
});

test('変換の入口から欄が渡る', () => {
  const id = idOf('kumoji');
  const one = (storeHours) => convertManekiV3({ updated_at: '2026-12-24', shops: { [id]: structuredClone(shops[id]) } }, { today, storeHours }).find((row) => row.id === id);
  assert.equal(priced(one(hours), '2027-01-05'), '12:00-30:00');
  assert.equal(priced(one({}), '2027-01-05'), '11:00-30:00');
});

// ---- 3. ★の開店 ----

test('「★マークの記載箇所は9時開店、それ以外は12時開店」は、どの日も 12:00 より前を "?" にする', () => {
  const row = convert('shinsakae');
  days(row, { '2027-01-05': '12:00-29:00', '2027-01-08': '12:00-29:00' });
  assert.ok(row.notices.some((notice) => notice.text.includes('それ以外は12時開店')), '注記の原文が無い');
  // 時刻の違う文は、読んでよい文の一覧（maneki.mjs）に無いので店ごと不明
  assert.equal(convert('shinsakae', { edit: replacePdf('12時開店', '13時開店') }).status, 'unknown');
});

// ---- 4. 24 時間営業の日を限る文 ----

test('24 時間営業と書かれた日は残し、書かれていない日と最後の日の翌朝は "?" にする', () => {
  // 富士本吉原「28日~1月3日・10日11日24時間営業」。ほかのプランの終わりは翌6:00
  days(convert('fuji-honyoshiwara'), { '2026-12-27': '11:00-30:00', '2026-12-28': '11:00-31:00', '2027-01-02': '11:00-31:00', '2027-01-03': '11:00-30:00', '2027-01-08': '11:00-30:00', '2027-01-10': '11:00-31:00', '2027-01-11': '11:00-30:00' });
  // 「週末24H営業」の週末がどの曜日かは決めない
  days(convert('utsunomiya-yanase'), { '2027-01-05': '11:00-29:00', '2027-01-09': '11:00-29:00', '2027-01-10': '11:00-29:00' });
  // 「週末土・日は24時間営業中」。日曜の翌朝（月曜）は書かれていない
  days(convert('yachiyodai-higashiguchi'), { '2027-01-05': '11:00-29:00', '2027-01-09': '11:00-31:00', '2027-01-10': '11:00-29:00' });
});

test('お知らせが日付で 24 時間営業と書いた店は、書かれていない日と最後の日の翌朝を "?" にする', () => {
  const row = convert('kumoji', { storeHours: '', edit: addNews('年末年始12月27日~1月3日まで24時間営業') });
  assert.equal(row.status, 'priced', row.detail);
  const plain = convert('utsunomiya-yanase', { edit: (shop) => { replacePdf('週末24H営業', '')(shop); } });
  days(plain, { '2027-01-05': '11:00-31:00' });
  days(convert('utsunomiya-yanase', { edit: (shop) => { replacePdf('週末24H営業', '')(shop); addNews('12/31は24時間営業です')(shop); } }), { '2026-12-31': '11:00-29:00', '2027-01-05': '11:00-29:00' });
});

test('24 時間営業の日をずらす・消すと、残る日も変わる', () => {
  days(convert('fuji-honyoshiwara', { edit: replacePdf('10日11日', '9日10日') }), { '2027-01-09': '11:00-31:00', '2027-01-10': '11:00-30:00' });
  days(convert('fuji-honyoshiwara', { edit: replacePdf('・10日11日', '') }), { '2026-12-28': '11:00-31:00', '2027-01-10': '11:00-30:00' });
  days(convert('yachiyodai-higashiguchi', { edit: replaceNews('週末土・日', '毎日') }), { '2027-01-05': '11:00-31:00' });
});

test('料金表が日付で 24 時間営業と書いた日は、ふだんの営業時間の欄では減らさない', () => {
  days(convert('fuji-honyoshiwara', { storeHours: '09:00～翌05:00' }), { '2026-12-29': '11:00-31:00', '2027-01-06': '11:00-29:00' });
});

test('ほかのプランの終わりが帯の終わりと同じなら減らさない（旭川三六街）', () => {
  const row = convert('asahikawa-sanrokugai');
  assert.deepEqual(row, convert('asahikawa-sanrokugai', { storeHours: '24時間営業' }));
  assert.equal(row.tables.flatMap((table) => table.plans).flatMap((plan) => plan.rows).every((item) => item.prices[0] === '?'), false);
});

// ---- 行の hours がある店・表の割り方 ----

test('行の hours を読み終えた店は、欄が狭いときだけ切る', () => {
  const before = convert('kurashiki-sasaoki');
  assert.ok(before.hours);
  days(before, { '2027-01-08': '11:00-31:00' });
  days(convert('kurashiki-sasaoki', { storeHours: '09:00～翌05:00' }), { '2027-01-08': '11:00-29:00' });
});

test('帯の割り方。もとの表は書き換えず、CLOSE は翌5時までと数える', () => {
  const table = { customers: ['会員'], bands: [{ from: '18:00', to: 'CLOSE' }], plans: [{ band: 0, kind: 'unit', rows: [{ days: ['rest'], prices: [300] }] }] };
  const copy = structuredClone(table);
  assert.equal(doubtTable(table, { close: 29 * 60 }), table);
  const cut = doubtTable(table, { close: 26 * 60 });
  assert.deepEqual(cut.bands, [{ from: '18:00', to: '26:00' }, { from: '26:00', to: 'CLOSE' }]);
  assert.deepEqual(cut.plans.map((plan) => [plan.band, plan.rows[0].prices[0]]), [[0, 300], [1, '?']]);
  assert.deepEqual(table, copy);
});

test('いつまでと書いていない表には、いちばん狭い日の営業時間を当てる', () => {
  const row = {
    id: 'mn-x-store', status: 'priced', notices: [],
    tables: [{ customers: ['会員'], bands: [{ from: '18:00', to: '31:00' }], plans: [{ band: 0, kind: 'unit', rows: [{ days: ['rest'], prices: [300] }] }] }],
    schedule: { regular: { base: 0, periods: [] } },
  };
  const out = narrowHours(row, { news: [{ text: '日~木9:00~翌3:00 金・土・祝前9:00~翌5:00', date: '2026-12-01' }], tables: [], notices: [] }, '');
  assert.deepEqual(out.tables[0].bands, [{ from: '18:00', to: '27:00' }, { from: '27:00', to: '31:00' }]);
});

// ---- 5. お知らせの言い方（どれも、実データの店のお知らせを差し替えた写し。岐阜北方店の帯は 11:00～翌7:00、ほかのプランの終わりは翌4:00） ----

const gifu = (text, options = {}) => convert('gifu-kitakata', { ...options, edit: (shop) => { shop.news = (Array.isArray(text) ? text : [[text, '2026-12-01']]).map(([body, date]) => ({ text: body, date })); } });
// 12/26(土)・12/27(日)・12/31(木。祝前日)・1/1(金。祝日)・1/5(火)・1/9(土) の、金額の残る最後の時刻
const DATES = ['2026-12-26', '2026-12-27', '2026-12-31', '2027-01-01', '2027-01-05', '2027-01-09'];
const ends = (row) => DATES.map((date) => { const text = priced(row, date); return text === '?' ? '?' : Number(/-(\d+):00$/.exec(text)[1]); });
const all = (hour) => DATES.map(() => hour);

test('お知らせが無ければ、帯は翌7:00 まで（下の試験の元）', () => {
  assert.deepEqual(ends(convert('gifu-kitakata', { edit: (shop) => { shop.news = []; } })), all(31));
});

test('日付（より・から以外）やほかのプラン・駐車場の語が同じ文にあっても、閉店の時刻を捨てない', () => {
  for (const [text, hour] of [
    ['10月1日に営業時間を9:00～翌3:00に変更いたしました。', 27], ['2026年10月1日に営業時間を9:00～翌3:00に変更いたしました。', 27],
    ['12月1日以降、営業時間は9:00～翌3:00となります。', 27], ['当店の営業時間は12月1日付で9:00～翌3:00に変わりました。', 27],
    ['フリータイムは翌2時まで、お店は翌3時まで営業しています。', 27], ['朝うた・フリータイム実施中、毎日翌3時まで営業しております。', 27],
    ['飲み放題もあります、毎日9時～翌3時まで営業中!', 27], ['駐車場完備で毎日9時～翌3時まで営業中です。', 27],
    ['10月1日(木)以降は翌5時閉店となります。', 29], ['24時間営業は9月30日で終了し、10月1日からは9:00~翌5:00で営業いたします。', 29],
    ['団体様のご予約承り中、9:00~翌5:00営業', 29], ['10月1日9:00~翌5:00に変更しました。', 29],
    ['10月1日(木)に営業時間を変更しました。9:00~翌5:00', 29], ['当日予約もOK、毎日翌3時まで営業中♪', 27],
    // 「営業」の語が無い・知らない言い方
    ['毎日翌3時までご利用いただけます。', 27], ['フリータイム実施中で毎日翌3時まで', 27], ['当店は翌三時閉店です', 27], ['朝9時から翌3時までフリータイム営業中', 27],
  ]) assert.deepEqual(ends(gifu(text)), all(hour), text);
  days(convert('suwa-inter', { edit: replaceNews('翌6時まで営業中', '翌6時までフリータイム営業中') }), { '2027-01-05': '11:00-30:00' });
});

test('載せないプラン・受付・料金の時刻では減らさない', () => {
  for (const text of ['朝9時から12時は、”朝うた”を実施', '深夜フリータイム実施中!22時~翌5時まで毎日実施中です。', '高校生限定【ZEROカラ】室料0円(ワンドリンクオーダー制)最大22時までご利用可能!!', 'まふは翌5時までなのでご注意ください。', '前日19時までの予約で、お得なコースが選べます!']) {
    assert.equal(newsHours(text), null, text);
    assert.deepEqual(ends(gifu(text)), all(31), text);
  }
});

test('日付を書いた日だけの営業時間は、その日を "?" にし、ほかの日は変えない', () => {
  for (const text of ['12/31は翌3時まで営業します', '12月31日の営業時間は9:00~翌3:00です。', '12月31日は設備点検のため15時からの営業', '12月31日は誠に勝手ながら22時で終了とさせていただきます', '12/31 11:00-22:00']) {
    assert.deepEqual(ends(gifu(text)), [31, 31, '?', 31, 31, 31], text);
  }
  // 告知の期間にならずに残った日も、書いてある時刻で切る。載せないプランの時刻では切らない
  const row = { id: 'mn-x-store', status: 'priced', notices: [], schedule: { regular: { base: '?', periods: [{ from: '2026-12-30', to: '2027-01-02', table: 0 }] } },
    tables: [{ customers: ['会員'], bands: [{ from: '18:00', to: '31:00' }], plans: [{ band: 0, kind: 'unit', rows: [{ days: ['rest'], prices: [300] }] }] }] };
  const only = (text) => narrowHours(row, { news: [{ text, date: '2026-12-10' }], tables: [], notices: [] }, '');
  for (const text of ['12/31は翌3時まで営業します', '12/31・1/1は翌3時まで', '12/31 9:00-翌3:00']) {
    const out = only(text);
    assert.deepEqual(['2026-12-30', '2026-12-31', '2027-01-02'].map((date) => priced(out, date)), [/9:00/.test(text) ? '18:00-29:00' : '18:00-31:00', '18:00-27:00', '18:00-31:00'], text); // 9 時開店の前の日は、閉店の記録が無いので翌5時まで
  }
  assert.deepEqual(only('12/31は翌3時までフリータイム実施中'), row);
  assert.deepEqual(ends(gifu('通常は翌3時まで、12/31は翌1時まで営業')), [27, 27, '?', 27, 27, 27]);
});

test('日付ごとの営業時間が 2 行以上並んでも、ほかの日は変えない。書かれた日は食い違う時間だけを "?" にする', () => {
  for (const gap of ['\n', ' ', '　']) {
    for (const [first, second] of [['12/31(木) 9:00～20:00', '1/1(金) 12:00～翌5:00'], ['12/31(木) 9時～20時', '1/1(金) 12時～翌5時'], ['12月31日 9:00～20:00', '1月1日 12:00～翌5:00']]) {
      const row = gifu(`年末年始の営業時間${gap}${first}${gap}${second}`);
      const found = ends(row);
      assert.deepEqual([found[0], found[1], found[4], found[5]], [31, 31, 31, 31], `${first}${gap}${second}`);
      for (const at of [2, 3]) assert.ok(found[at] === '?' || found[at] <= [20, 29][at - 2], `${first} ${DATES[at]} ${found[at]}`);
    }
  }
  const three = ends(gifu('12/30 9:00～翌3:00\n12/31 9:00～22:00\n1/1 12:00～翌3:00'));
  assert.deepEqual([three[0], three[1], three[4], three[5]], [31, 31, 31, 31]);
});

test('年齢の決まりの時刻では減らさない。同じ文に閉店の時刻があれば切る', () => {
  for (const text of ['16歳未満は18時まで、18歳未満は22時まで', '22時以降18歳未満の方は入店できません', '高校生は22時までのご利用となります', '18時以降がかなりお得!!', '19時～23時は混み合います', 'ハッピーアワー 15:00～18:00']) assert.deepEqual(ends(gifu(text)), all(31), text);
  assert.deepEqual(ends(gifu('18歳未満は22時まで、お店は翌3時まで営業しております')), all(27));
  assert.deepEqual(ends(gifu('営業時間 9:00～22:00 18歳未満の方は保護者同伴')), all(22));
});

test('午後・PM・正午・夜の時刻と、半角ハイフンの範囲を読む', () => {
  for (const [text, span] of [
    ['営業時間は午後1時～翌5時です。', '13:00-29:00'], ['毎日正午オープン、翌5時閉店です。', '12:00-29:00'], ['毎日PM1:00～翌5:00で営業しております。', '13:00-29:00'],
    ['営業時間 1:00PM~5:00AM', '13:00-29:00'], ['夜10時閉店です', '11:00-22:00'], ['営業時間 12:00-翌5:00', '12:00-29:00'], ['営業時間 9時~翌4時30分', '11:00-28:30'],
  ]) days(gifu(text), { '2027-01-05': span, '2027-01-09': span });
  // 開店とも閉店とも書いていない時刻は両方に数える。帯に残る時間が無ければ店ごと不明
  assert.equal(gifu('営業時間のご案内 13時').status, 'unknown');
});

test('「24時間営業」を打ち消す文・除いた日のある文は、24 時間営業の日の根拠にしない', () => {
  for (const text of [
    '平日の24時間営業を終了いたしました。', '平日は24時間営業を休止しております。', '平日は24時間営業ではございません。', '土日は24時間営業を行っておりません。', '24時間営業を終了いたしました。',
    '10月1日より24時間営業を終了いたしました。', '24時間営業を終了しました。朝9時オープン!',
  ]) assert.deepEqual(ends(gifu(text)), all(28), text);
  // いつまで・どの日を除くかを読み切れない文は店ごと不明
  for (const text of ['24時間営業は12月31日まで', '24時間営業でご愛顧いただきましたが、終了いたしました。', '12/28~1/3(1/1を除く)24時間営業', '1/1を除き毎日24時間営業', '9月30日をもって24時間営業を終了し、9:00~翌5:00の営業となりました。', '当店は翌三時に閉まります']) assert.equal(gifu(text).reason, 'notice_unclear', text);
  days(convert('yachiyodai-higashiguchi', { edit: replaceNews('24時間営業中', '24時間営業は終了しました') }), { '2027-01-09': '11:00-29:00' });
  for (const text of ['24時間営業なので始発まで歌えます', '24時間営業ですのでいつでもどうぞ', '24時間営業はまねきねこだけ!', '24時間営業始めました！', '当店は24時間営業のお店です♪', '24時間営業だからいつでも歌える', '24時間営業のカラオケまねきねこ', '24時間営業に変更しました']) assert.deepEqual(ends(gifu(text)), all(31), text);
});

test('24 時間営業の日付の書き方と、始まりの日', () => {
  for (const text of ['12/28~1/3は24時間営業です', '12月28日から1月3日まで24時間営業']) assert.deepEqual(ends(gifu(text)), [28, 28, 31, 31, 28, 28], text);
  assert.deepEqual(ends(gifu('12/28より24時間営業再開!')), [28, 28, 31, 31, 31, 31]);
});

test('24 時間営業・通しの日の次の日に開店が書いてあれば、翌5時まで', () => {
  days(convert('suwa-inter', { edit: replaceNews('日曜日 通し~翌6時', '日曜日 9時~翌6時') }), { '2026-12-26': '11:00-29:00', '2027-01-08': '11:00-31:00', '2027-01-09': '11:00-29:00', '2027-01-10': '11:00-30:00' });
  assert.deepEqual(ends(gifu('平日9:00~翌5:00、土曜24時間営業、日曜・祝日9:00~翌5:00')), all(29));
  assert.deepEqual(ends(gifu('土・日・祝は24時間営業、平日は9時~翌5時')), [31, 29, 29, 29, 29, 31]);
});

test('後のお知らせで延長・24 時間営業と分かれば、古い短いほうを使わない。順が逆なら短いほう', () => {
  const short = '2025年10月1日より営業時間を9:00~翌3:00に変更しました。';
  assert.deepEqual(ends(gifu([[short, '2025-09-26'], ['2026年11月1日より24時間営業を再開しました!', '2026-10-28']])), all(31));
  assert.deepEqual(ends(gifu([[short, '2025-09-26'], ['営業時間を9:00~翌7:00に延長しました。', '2026-10-28']])), all(31));
  assert.deepEqual(ends(gifu([['営業時間を9:00~翌7:00に延長しました。', '2025-09-26'], [short, '2026-10-28']])), all(27));
  // 決まった形で読めない新しいお知らせでは、古いほうも使う
  assert.deepEqual(ends(gifu([[short, '2025-09-26'], ['日により翌6時か翌7時まで営業しております。', '2026-10-28']])), all(27));
  // 同じ日付・閉店の無い新しいお知らせ・曜日を限る新しいお知らせでは、古いほうも使う
  assert.deepEqual(ends(gifu([[short, '2026-10-28'], ['営業時間を9:00~翌7:00に延長しました。', '2026-10-28']])), all(27));
  assert.deepEqual(ends(gifu([[short, '2025-09-26'], ['毎日9時オープンです。', '2026-10-28']])), all(27));
  assert.deepEqual(ends(gifu([[short, '2025-09-26'], ['土曜の営業時間を9:00~翌7:00に延長しました。', '2026-10-28']])), [31, 27, 27, 27, 27, 31]);
});

test('欄が「24時間営業」の店は、日付だけの 24 時間営業のお知らせでは減らさない。終了・曜日を限る文では減らす', () => {
  const page = { storeHours: '24時間営業' };
  assert.deepEqual(ends(gifu('12/28~1/3は24時間営業です', page)), all(31));
  assert.deepEqual(ends(gifu('24時間営業を終了いたしました。', page)), all(28));
  assert.deepEqual(ends(gifu('週末は24時間営業中です', page)), all(28));
});

test('根拠のお知らせの原文を notices に残す（八千代台東口）', () => {
  assert.equal(convert('yachiyodai-higashiguchi').notices.filter((notice) => notice.text.includes('週末土・日は24時間営業中')).length, 1);
});

test('行の hours がある店では、お知らせの営業時間を二重に当てない', () => {
  const row = { ...convert('kurashiki-sasaoki') };
  const shop = { ...shops[idOf('kurashiki-sasaoki')], news: [{ text: '毎日翌1時まで営業しております。', date: '2026-12-01' }] };
  assert.deepEqual(narrowHours(row, shop, ''), row);
});

test('「平日」だけの文では、祝日の平日にも当てる（祝日が入るか分からない）', () => {
  days(gifu('平日の営業時間は13時～翌3時です。'), { '2027-01-01': '13:00-27:00', '2027-01-05': '13:00-27:00', '2027-01-09': '11:00-31:00' });
});

test('期限の長い期間・いつまでと書いていない表は、先の日付から変わるお知らせでも切る', () => {
  const table = { customers: ['会員'], bands: [{ from: '18:00', to: '31:00' }], plans: [{ band: 0, kind: 'unit', rows: [{ days: ['rest'], prices: [300] }] }] };
  const news = [{ text: '2027年2月1日より、全日の営業時間を下記の通り変更いたします。【変更前】旧営業時間24時間営業【変更後】新営業時間9:00~翌5:00', date: '2026-12-20' }];
  const want = [{ from: '18:00', to: '29:00' }, { from: '29:00', to: '31:00' }];
  for (const regular of [{ base: 0, periods: [] }, { base: '?', periods: [{ from: '2026-12-01', to: '2028-12-01', table: 0 }] }, { base: '?', periods: [{ from: '2026-12-01', to: null, table: 0 }] }]) {
    const out = narrowHours({ id: 'mn-x-store', status: 'priced', notices: [], tables: [table], schedule: { regular } }, { news, tables: [], notices: [] }, '');
    assert.deepEqual(out.tables[0].bands, want);
    assert.equal(out.schedule.regular.periods.length, regular.periods.length);
  }
});

// ---- 曜日ごとの欄 ----

const week = (weekday, friday, saturday, sunday, monday = weekday) => `月 ${monday} 火 ${weekday} 水 ${weekday} 木 ${weekday} 金 ${friday} 土 ${saturday} 日 ${sunday}`;

test('店のページの曜日ごとの営業時間を、日をまたぐ続きまで読む', () => {
  const h = (text) => weekHours(text)?.week?.map(({ open, close }) => `${open / 60}-${close / 60}`).join(' ') ?? weekHours(text);
  assert.equal(h(week('09:00～翌03:00', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌03:00')), '9-27 9-27 9-27 9-27 9-27 9-29 9-29');
  // 金曜の 24 時から日曜の終わりまで続き、月曜の朝 5 時に閉まる
  assert.equal(h(week('09:00～翌05:00', '09:00～翌00:00', '24時間営業', '24時間営業', '00:00～05:00, 09:00～翌05:00')), '0-29 9-29 9-29 9-29 9-29 9-77 0-53');
  // 2 つの時間を「&」でつなぐ書き方（2026-12-27 の 8 店）は「,」と同じ。時刻でない所の「&」は読まない
  const comma = week('09:00～翌05:00', '09:00～翌00:00', '24時間営業', '24時間営業', '00:00～05:00, 09:00～翌05:00');
  assert.deepEqual(weekHours(comma.replace('00:00～05:00, 09:00～翌05:00', '00:00ｰ05:00&09:00-05:00')), weekHours(comma));
  assert.equal(weekHours(comma.replace('月 ', '月&祝 ')), null);
  // 朝 5 時をまたぐ時間は始まった日のもの。次の日の開店は 9 時のまま
  assert.equal(h(week('09:00～翌05:00', '09:00～翌06:00', '09:00～翌07:00', '09:00～翌05:00')), '9-29 9-29 9-29 9-29 9-29 9-30 9-31');
  assert.equal(h(week('09:00～翌06:00', '09:00～翌00:00', '24時間営業', '24時間営業', '00:00～06:00, 09:00～翌06:00')), '0-30 9-30 9-30 9-30 9-30 9-78 0-54');
  // 前の日の夜につながらない朝の時間は、日の途中で閉まる曜日と同じ
  assert.deepEqual(weekHours(week('09:00～翌05:00', '09:00～23:00', '00:00～06:00, 09:00～翌05:00', '09:00～翌05:00')), { unclear: true });
  // 日の途中で閉まる・曜日が重なる
  assert.deepEqual(weekHours(week('09:00～12:00, 14:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00')), { unclear: true });
  assert.deepEqual(weekHours(week('09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00').replace('日 ', '土 ')), { unclear: true });
  // 時刻の無い曜日の行（休みかもしれない）
  for (const text of ['月 09:00～翌05:00 火 水 木 金 土 日 09:00～翌05:00', '月 火 09:00～翌05:00 水 09:00～翌05:00 木 09:00～翌05:00 金 09:00～翌05:00 土 09:00～翌05:00 日 09:00～翌05:00']) assert.deepEqual(weekHours(text), { unclear: true }, text);
  // 決まった形でない欄（曜日が欠ける・休みの曜日・祝日の行・ほかの文）
  for (const text of ['', '09:00～翌05:00', '24時間営業', '月 09:00～翌05:00', week('定休日', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00'), `${week('09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00')} 祝 10:00～翌05:00`]) assert.equal(weekHours(text), null, text);
});

test('曜日ごとの欄がある店は、その曜日の営業時間の外の金額だけを不明にする', () => {
  const plain = (storeHours) => gifu([], { storeHours });
  // 2027-01-05 火・01-08 金・01-09 土・01-10 日
  days(plain(week('09:00～翌03:00', '09:00～翌05:00', '13:00～翌05:00', '09:00～翌02:00')), { '2027-01-05': '11:00-27:00', '2027-01-08': '11:00-29:00', '2027-01-09': '13:00-29:00', '2027-01-10': '11:00-26:00' });
  days(plain(week('09:00～翌05:00', '09:00～翌00:00', '24時間営業', '24時間営業', '00:00～05:00, 09:00～翌05:00')), { '2027-01-05': '11:00-29:00', '2027-01-08': '11:00-31:00', '2027-01-09': '11:00-31:00', '2027-01-10': '11:00-29:00' });
  // 決まった形でない曜日の欄は、店の金額を出さない
  for (const text of [week('定休日', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00'), week('09:00～12:00, 14:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00')]) assert.equal(plain(text).status, 'unknown', text);
});

test('巡回で店の記録に残した営業時間の欄（hours）を、店の一覧の値より先に使う', () => {
  const edit = (hoursText) => (shop) => { shop.news = []; shop.hours = hoursText; };
  days(convert('gifu-kitakata', { edit: edit('09:00～翌03:00'), storeHours: '09:00～翌05:00' }), { '2027-01-05': '11:00-27:00' });
  days(convert('gifu-kitakata', { edit: edit(''), storeHours: '09:00～翌03:00' }), { '2027-01-05': '11:00-27:00' });
});

test('翌5時より後に閉まる曜日がある欄も、曜日ごとに切る（MO-02）', () => {
  const plain = (storeHours) => gifu([], { storeHours });
  // 2027-01-05 火・01-08 金・01-09 土・01-10 日
  days(plain(week('09:00～翌05:00', '09:00～翌06:00', '09:00～翌06:00', '09:00～翌05:00')), { '2027-01-05': '11:00-29:00', '2027-01-08': '11:00-30:00', '2027-01-09': '11:00-30:00', '2027-01-10': '11:00-29:00' });
  days(plain(week('09:00～翌06:00', '09:00～翌00:00', '24時間営業', '24時間営業', '00:00～06:00, 09:00～翌06:00')), { '2027-01-05': '11:00-30:00', '2027-01-08': '11:00-31:00', '2027-01-09': '11:00-31:00', '2027-01-10': '11:00-30:00' });
});

const FUJI = week('08:00～翌05:00', '08:00～翌00:00', '24時間営業', '24時間営業', '00:00～05:00, 08:00～翌05:00');
test('PDF が日付で 24 時間営業と書いた最後の日は、欄の次の日の開店が 5 時より後なら翌5時で切る（富士本吉原。MO-01）', () => {
  const fuji = (storeHours, edit) => convert('fuji-honyoshiwara', { storeHours, edit });
  // 28日~1月3日・10日11日が 24 時間営業。1/4 と 1/12 は 8 時・9 時開店。12/28 が 0 時からか開店の時刻からかは決まらないので、12/27 の夜は欄の閉店まで
  for (const storeHours of [FUJI, '09:00～翌05:00']) {
    days(fuji(storeHours), { '2026-12-27': '11:00-29:00', '2026-12-28': '11:00-31:00', '2027-01-02': '11:00-31:00', '2027-01-03': '11:00-29:00', '2027-01-10': '11:00-31:00', '2027-01-11': '11:00-29:00' });
  }
  // 欄が無くても、お知らせに次の日の開店があれば同じ
  days(fuji('', addNews('営業時間は毎日9:00～翌5:00です。')), { '2027-01-02': '11:00-31:00', '2027-01-03': '11:00-29:00' });
  // 次の日も続けて開いている欄では切らない。5 時より前に閉まる欄は、24 時間営業の前の日も書いてある時刻で切る
  days(fuji('24時間営業'), { '2027-01-03': '11:00-31:00', '2027-01-11': '11:00-31:00' });
  days(fuji('09:00～翌03:00'), { '2026-12-27': '11:00-27:00' });
});

const special = (text) => (shop) => { shop.news = [{ text, date: '', kind: 'special-hours' }]; };
const eve = (row, expected) => assert.deepEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'].map((date) => { const text = priced(row, date); return text === '?' ? '?' : Number(/-(\d+):00$/.exec(text)[1]); }), expected);
const GIFU = week('09:00～翌05:00', '09:00～翌00:00', '24時間営業', '24時間営業', '00:00～05:00, 09:00～翌05:00');
test('次の日が休みなら、前の日の夜の続きを翌5時で切る（MO-03）', () => {
  const run = (storeHours, edit) => convert('gifu-kitakata', { storeHours, edit });
  eve(run(GIFU, special('2027年1月2日(土) 休業')), [29, 29, 29, '?', 29]);
  eve(run(GIFU, addNews('1/2は休業いたします。')), [29, 29, 29, '?', 29]);
  for (const text of ['1/1は休業いたします。', '1/1は貸切営業のためご利用いただけません。', '1月1日は停電作業のため営業できません。']) {
    eve(run('24時間営業', addNews(text)), [31, 29, '?', 31, 31]);
    eve(run('09:00～翌06:00', addNews(text)), [30, 29, '?', 30, 30]);
  }
  eve(run('24時間営業', special('1/1(金) 1/2(土) 休業')), [31, 29, '?', '?', 31]);
  eve(run('24時間営業', special('1/1(金) 休業 1/2(土) 通常営業')), [31, 29, '?', 31, 31]);
  // PDF の注記の休み（告知の期間）。料金の告知・冬休みの話では切らない
  const tables = [{ customers: ['会員'], bands: [{ from: '18:00', to: '31:00' }], plans: [{ band: 0, kind: 'unit', rows: [{ days: ['rest'], prices: [300] }] }] }];
  const noted = (text) => priced(narrowHours({ id: 'mn-x-store', status: 'priced', tables, notices: [{ text, from: '2027-01-01', to: '2027-01-01' }], schedule: { regular: { base: '?', periods: [
    { from: '2026-12-30', to: '2026-12-31', table: 0 }, { from: '2027-01-01', to: '2027-01-01', table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' }] } } }, { news: [], tables: [], notices: [] }, ''), '2026-12-31');
  for (const text of ['1月1日は誠に勝手ながら休業させていただきます。', '1/1(金)は休業']) assert.equal(noted(text), '18:00-29:00', text);
  for (const text of ['1/1は特別料金です。', '冬休み期間 1/1 特別料金', '※1/1は19:00~翌8:00']) assert.equal(noted(text), '18:00-31:00', text);
});

test('次の日の開店が 5 時より遅いと日付で書いてあれば、閉店の決まっていない店だけ翌5時で切る（MO-03）', () => {
  const run = (storeHours, edit) => convert('gifu-kitakata', { storeHours, edit });
  // 全部を読めた特別営業時間の欄は、その日を "?" にせず閉店で切る
  eve(run('24時間営業', special('2027年1月1日(金) 10:00～翌05:00')), [31, 29, 29, 31, 31]);
  eve(run('09:00～翌06:00', special('1月1日(金)09:00-翌05:00')), [30, 30, 29, 30, 30]);
  // 1 日に 2 つの時間がある欄は読まない（前の夜の続きが切れるかもしれないので、前の日も "?"）
  eve(run('24時間営業', special('1/1(金) 0:00～5:00 10:00～翌5:00')), [29, '?', '?', 31, 31]);
  for (const edit of [addNews('1/1は10時から営業します。')]) {
    eve(run('24時間営業', edit), [31, 29, '?', 31, 31]);
    eve(run('', edit), [31, 29, '?', 31, 31]);
    eve(run('09:00～翌06:00', edit), [30, 30, '?', 30, 30]); // 「翌6時まで」と分かっている
  }
  eve(run(GIFU, special('2027年1月2日(土) 10:00～翌05:00')), [29, 29, 29, 29, 29]);
  eve(run(week('09:00～翌06:00', '09:00～翌06:00', '09:00～翌06:00', '09:00～翌06:00'), special('2027年1月2日(土) 10:00～翌05:00')), [30, 30, 30, 29, 30]);
  // 24 時間営業・閉店だけ・料金だけの告知は、前の日の続きを変えない
  for (const edit of [special('2027年1月1日(金) 24時間営業'), special('1/1は 22:00 閉店'), addNews('1/1は特別料金です。')]) {
    const row = run('24時間営業', edit);
    assert.deepEqual([priced(row, '2026-12-30'), priced(row, '2026-12-31')], ['11:00-31:00', '11:00-31:00']);
  }
});

test('時刻の無い曜日の行がある曜日ごとの欄は、店ごと不明にする（MO-05）', () => {
  const whole = week('09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00', '09:00～翌05:00');
  for (const text of [whole.replace('月 09:00～翌05:00', '月 '), whole.replace('水 09:00～翌05:00 木 09:00～翌05:00', '水  木 '), whole.replace(/日 .*$/, '日'), whole.replace('月 09:00～翌05:00', '月 ').replace(/([月火水木金土日]) /g, '$1曜日 ')]) {
    assert.deepEqual(weekHours(text), { unclear: true }, text);
    assert.match(gifu([], { storeHours: text }).detail, /^closing-unread 営業時間の欄/, text);
  }
  // まとめ書きは今までどおり
  for (const text of ['月火水木 9:00～翌5:00 金土 9:00～翌5:00 日 9:00～翌5:00', '平日 9:00～翌5:00 土 日 9:00～翌5:00', '月～金 9:00～翌5:00 土 9:00～翌5:00 日 9:00～翌5:00']) assert.deepEqual(ends(gifu([], { storeHours: text })), all(29), text);
});

// 日 → 「休」（休み・読めない値の日。「前」は前の日も）・「通」・開店-閉店（時）。読めなければ null
const sp = (text, readDay = '2026-12-24') => { const found = readSpecial(text, readDay); return found.fail ? null : found.days.map((day) => `${Number(day.date.slice(8))}:${day.usual ? '通' : day.rest ? (day.before ? '前' : '休') : `${day.open / 60}-${day.close === Infinity ? '' : day.close / 60}`}`).join(' '); };
test('特別営業時間の欄は、日付と値の並びとして全部を読めたときだけ日ごとに使う', () => {
  for (const [text, days] of [
    ['12/31(木) 翌5:00まで営業 1/1(金) 休業 1/2(土) 9:00オープン', '31:0-29 1:休 2:9-'], // 公式のページの形
    ['12/31(木) 18:00まで 1/1(金)～1/3(日) 休業', '31:0-18 1:休 2:休 3:休'],
    ['12月31日(木) 18:00まで 1月1日(金)～3日(日) 休業', '31:0-18 1:休 2:休 3:休'],
    ['12/31(木) 18:00まで 1/1-3 休業', '31:0-18 1:休 2:休 3:休'],
    ['1/1 12:00～20:00 1/2 24時間営業 1/3 22時閉店', '1:12-20 2:通 3:0-22'],
    ['1/1(金・祝) 10:00オープン 20:00クローズ', '1:10-20'], ['12/31(木) 1/1(金) 休業', '31:休 1:休'],
    ['1/1(金)・2(土) 休業 1/4(月)から通常営業', '1:休 2:休 3:休 4:通'],
    ['1/1 休業 1/2(土)以降通常営業', '1:休 2:通'], ['1/1 休業 1/2(土)～ 通常営業', '1:休 2:通'],
    ['１２／３１（木）　１８：００まで　１／１（金）　休業', '31:0-18 1:休'],
    // 書いた日の間に書いていない日があれば、休みかもしれない（お知らせの skipsDays と同じ考え）。離れた日の早い閉店の間は変えない
    ['12/31(木) 18:00まで 1/2(土) 9:00オープン', '31:0-18 1:休 2:9-'], ['12/30(水) 22:00まで 1/4(月) 9:00オープン', '30:0-22 31:休 1:休 2:休 3:休 4:9-'], ['1/1(金) 休業 1/3(日) 営業再開', '1:休 2:休 3:休'],
    ['12/24(木) 22:00まで 12/31(木) 18:00まで', '24:0-22 31:0-18'], ['12/30(水) 24時間営業 1/2(土) 24時間営業', '30:通 31:休 1:休 2:通'], ['12/24(木) 24時間営業 12/26(土) 24時間営業', '24:通 26:通'], ['12/31(木) 9:00～18:00(最終受付17:00) 1/1(金) 休業', '31:9-18 1:休'], ['12/31(木) 9:00～18:00 1/4(月) 通常営業', '31:9-18 1:休 2:休 3:休 4:通'], ['12/30(水) 10:00～22:00 1/2(土) 10:00～22:00', '30:10-22 31:休 1:休 2:10-22'],
    ['12/31(木) 9:00 ～ 18:00 1/1(金) 休業', '31:9-18 1:休'], ['1/1(金) 休業 1/2(土) 9:00オープン ※最終受付は閉店1時間前', '1:休 2:9-'], ['12/31(木) 9:00～18:00(最終受付17:00)', '31:9-18'],
    // 空白の後の「～18:00」は閉店。行の頭の記号・「金祝」
    ['12/31(木)　～18:00 1/1(金祝)　休業', '31:0-18 1:休'], ['■12/31(木) ～翌5:00 ■1/1(金) 休業', '31:0-29 1:休'], ['1/1(金) 休業 ※1/2(土)より通常営業', '1:休 2:通'],
    // 知らない言い方の値は、その日を不明にする
    ['1/1(金) クローズ', '1:休'], ['1/1(金) ×', '1:休'], ['1/1(金) 未定', '1:休'], ['1/1(金) 店舗休', '1:休'], ['1/1(金) 10:00～ フリータイムなし', '1:休'],
    // 「翌」の無い朝の閉店は、どちらの朝か決まらない。前の夜の続きも切れているかもしれない
    ['1/1(金) 5:00まで営業 1/2(土) 休業', '1:前 2:休'], ['12/31(木) 午後6時閉店', '31:前'],
  ]) assert.equal(sp(text), days, text);
  // どの日の話か決まらない言葉が 1 つでもあれば読まない
  for (const text of ['12/31～1/3(元日は休業) 10:00～翌5:00', '12/31(木・18時閉店) 通常営業', '12/29～1/3(1/1は10:00から) 24時間営業', '定休日: 1/1(金)', '定休日: 毎週火曜日', '特別営業時間の欄を読めません',
    '12/31(木) 18:00まで 元旦休業', '12月31日(木) 18:00まで 元日 休業 1/2(土) 9:00オープン', '12/31(木) 18:00まで 三が日休業', '12/31(木) 18:00まで 1日(金)休業', '12/31(木) 18:00まで 1/1(金)／1/2(土) 休業',
    '12/31(木) 18:00まで 翌日休業', '年内は12/30(水)まで 年始は1/4(月) 9:00から', '1/3(日)まで 22:00閉店', '1/3(日)まで 10:00～22:00 1/4(月) 通常営業', '1/2(金) 9:00～18:00', '年末年始は短縮営業 1/1 休業',
    '1/4(月)から 9:00～18:00', '12/30(水)～ 10:00～22:00', '12/30(水)～ 22:00まで営業', '12/30(水) ～ 22:00まで', '1/3(日) 営業再開', '1/4(月) 9:00オープン', '12/28(月) 18:00まで 1/20(水) 9:00オープン', '1/1(金) 休業 1/20(水) 営業再開', '12/29~31 (最終受付17:00) 1/4(月) 18:00閉店', '12/31(木) 24時間営業(最終受付17:00) 1/1(金) 休業', '12/28(月) 9:00～18:00 1/20(水) 9:00オープン', '12/31(木) 最終営業日', '12/31(木) 18:00まで 1/1(金) 休業 当面の間休業', '1/1(金) 休業 2、3も休業', '1/1(金) 三日間休業', '1/1(金) 休業 営業時間 10:00～22:00', '1/2 休業 1/1 休業', '12/31(木) 10時～1/1(金) 朝5時']) assert.equal(sp(text), null, text);
});
test('特別営業時間の欄の日は、その時刻で切るか不明にする。読めない欄は店ごと不明', () => {
  const run = (text, storeHours = GIFU) => convert('gifu-kitakata', { storeHours, edit: special(text) });
  days(run('12/31(木) 18:00まで 1/1(金) 休業 1/2(土) 13:00オープン'), { '2026-12-30': '11:00-29:00', '2026-12-31': '11:00-18:00', '2027-01-01': '?', '2027-01-02': '13:00-31:00' });
  // PDF が日付で「24時間営業」と書いた日も、欄の時刻で切る
  days(convert('fuji-honyoshiwara', { edit: special('12/31(木) 18:00まで 1/1(金) 休業 1/2(土) 13:00オープン') }), { '2026-12-31': '11:00-18:00', '2027-01-01': '?', '2027-01-02': '13:00-31:00' });
  // 公式の欄の原文を告知に残す
  assert.ok(run('12/31(木) 18:00まで 1/1(金) 休業').notices.some((notice) => /18:00まで/.test(notice.text) && notice.from === '2026-12-31' && notice.to === '2027-01-01'));
  days(run('12/31(木) 5:00まで営業 1/1(金) 休業'), { '2026-12-29': '11:00-29:00', '2026-12-30': '?', '2026-12-31': '?', '2027-01-01': '?' });
  for (const text of ['特別営業時間の欄を読めません', '定休日: 毎週火曜日', '12/31(木) 18:00まで 元旦休業']) assert.match(run(text).detail, /^special-hours/, text);
  // 長く前に過ぎた読めない欄は使わない
  assert.equal(run('8/13(木) 10:00～18:00 8/14(金) お盆休業').status, 'priced');
  // ほかの欄が読めても、読めない欄が 1 つあれば店ごと不明
  assert.equal(convert('gifu-kitakata', { storeHours: GIFU, edit: (shop) => { shop.news = ['1/1(金) 休業', '定休日: 毎週火曜日'].map((text) => ({ text, date: '', kind: 'special-hours' })); } }).status, 'unknown');
});
