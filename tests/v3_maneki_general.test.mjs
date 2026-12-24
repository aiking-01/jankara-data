// まねきねこの非会員・1 名様の金額と、告知の表示（scripts/v3/maneki/surcharge.mjs。2026-12-24）の試験。公式には行かない。
// 見本は tests/fixtures/v3/maneki/ の実データの写しと、その文字を変えた写し（誤った金額を出さない側）。
// 期待する金額は、見本の PDF の文字（パターンの表の金額と、表の下の追加額の文）から手で計算した。
// 実行: node --test tests/v3_maneki_general.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop } from '../scripts/v3/maneki.mjs';
import { promotionOnly, spacedPlans, withRangeMark, withSurcharge } from '../scripts/v3/maneki/surcharge.mjs';

const today = '2026-12-24';
const shops = Object.assign({}, ...['nb', 'la', 'rc', 'general'].map((name) => {
  const data = JSON.parse(readFileSync(new URL(`./fixtures/v3/maneki/shops-${name}-20261224.json`, import.meta.url), 'utf8'));
  assert.equal(data.today, today);
  return data.shops;
}));
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');

const convert = (name, ...edits) => {
  const shop = structuredClone(shops[`mn-${name}-store`]);
  for (const edit of edits) edit(shop);
  const row = convertShop(`mn-${name}-store`, shop, { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
// PDF の文字の書き換え（表のページの PDF の文字。page は表の番号）。当たる文字が無ければ試験の誤り
const swap = (from, to, page = 0) => (shop) => {
  const token = shop.tables.filter((raw) => raw?.length)[page].find((item) => norm(item[0]).includes(from));
  assert.ok(token, from);
  token[0] = norm(token[0]).replace(from, to);
};
// 文字の全体が一致する最初のマスを書き換える
const cell = (from, to, page = 0) => (shop) => {
  const token = shop.tables.filter((raw) => raw?.length)[page].find((item) => norm(item[0]) === from);
  assert.ok(token, from);
  token[0] = to;
};
const drop = (text, page = 0) => (shop) => {
  const raw = shop.tables.filter((item) => item?.length)[page];
  const at = raw.findIndex((item) => norm(item[0]).includes(text));
  assert.ok(at >= 0, text);
  raw.splice(at, 1);
};
// 表の下に文を足す
const add = (text, page = 0) => (shop) => {
  const raw = shop.tables.filter((item) => item?.length)[page];
  const bottom = Math.max(...raw.map((item) => item[4]));
  raw.push([text, 76, bottom + 8, 400, bottom + 20]);
};
const news = (text) => (shop) => { shop.news = [...(shop.news ?? []), { date: '2026-12-20', text }]; };

// 30 分あたりの 1 人の額（表の額＋当たる fees。SPEC 5.9 の when を全部満たすものを足す。2 つ以上当たれば fee_overlap が sum のときだけ）
function per30(row, date, people, customer) {
  const part = people === 1 && row.schedule.solo ? 'solo' : 'regular';
  const { base, periods } = row.schedule[part];
  const at = periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to))?.table ?? base;
  if (!Number.isInteger(at)) return '?';
  const table = row.tables[at];
  const fees = (row.fees ?? []).filter(({ when = {} }) => (when.people === undefined || when.people === people)
    && (when.people_min === undefined || people >= when.people_min) && (!when.customers || when.customers.includes(customer)));
  for (const fee of fees) assert.deepEqual([fee.per, fee.applies_to], ['person_unit', ['unit']]);
  assert.ok(fees.length < 2 || row.fee_overlap === 'sum');
  const extra = fees.reduce((sum, fee) => sum + fee.amount, 0);
  return table.plans.flatMap((plan) => plan.rows.map((item) => item.prices[table.customers.indexOf(customer)]))
    .map((price) => (Number.isInteger(price) ? price + extra : price)).join(' ');
}
// 日ごとに [2 名の会員, 2 名の一般, 1 名の会員, 1 名の一般]
const all = (row, date) => [[2, '会員'], [2, '一般'], [1, '会員'], [1, '一般']].map(([people, customer]) => per30(row, date, people, customer));
const texts = (row) => (row.notices ?? []).map((notice) => notice.text);
// surcharge.mjs だけを、変えた写しに当てる（ほかの読み方が先に店ごと不明にする写しでも、この決まりだけで止まることを確かめる）。
// 渡す行は、変えない写しの行から一般の額・追加額・告知を外したもの
const bare = (name) => {
  const { fees, fee_overlap: overlap, ...row } = convert(name);
  for (const table of row.tables) for (const plan of table.plans) for (const item of plan.rows) item.prices[1] = '?';
  if (fees?.some((fee) => fee.when.people === 1)) row.schedule.solo = { base: '?', periods: [] };
  return { ...row, notices: row.notices.filter((notice) => !/^※(?:非会員|お一人様)/.test(norm(notice.text))) };
};
const surcharged = (name, ...edits) => {
  const shop = structuredClone(shops[`mn-${name}-store`]);
  for (const edit of edits) edit(shop);
  return withSurcharge(bare(name), shop);
};
// 会員の額は出たまま、一般（と 1 名様）が "?" のまま
function stays(name, ...edits) {
  const alone = surcharged(name, ...edits);
  const plain = bare(name);
  assert.deepEqual([alone.fees, alone.tables, alone.schedule], [undefined, plain.tables, plain.schedule]);
  const row = convert(name, ...edits);
  if (row.status !== 'priced') return row; // 店ごと不明になるのも、誤った額を出さない側
  assert.equal(row.fees, undefined);
  for (const table of row.tables) for (const plan of table.plans) for (const item of plan.rows) assert.equal(item.prices[1], '?');
  return row;
}

// ---- 追加額の文 ----

test('岡谷: 「非会員の方場合 30分+110円」。1 名様の話は無いので、1 名様も同じ', () => {
  const row = convert('okaya');
  assert.deepEqual(all(row, '2026-12-07'), ['250 450', '360 560', '250 450', '360 560']); // A
  assert.deepEqual(all(row, '2026-12-11'), ['300 550', '410 660', '300 550', '410 660']); // B
  assert.deepEqual(all(row, '2026-12-18'), ['380 660', '490 770', '380 660', '490 770']); // D
  assert.deepEqual(row.fees.map((fee) => [fee.amount, fee.when]), [[110, { customers: ['一般'] }]]); // 学生・シニアには広げない
  assert.ok(texts(row).some((text) => norm(text).startsWith('※非会員の方場合30分+110円、フリータイム+550円')));
});

test('別府駅前: 2 名様以上の一般と 1 名様の会員は +150 円、1 名様の一般は +300 円', () => {
  const row = convert('beppu-ekimae');
  assert.deepEqual(all(row, '2026-12-01'), ['220 340', '370 490', '370 490', '520 640']); // A
  assert.deepEqual(all(row, '2026-12-25'), ['400 500', '550 650', '550 650', '700 800']); // E
  assert.equal(texts(row).filter((text) => /30分\+/.test(norm(text))).length, 2);
  // 片方の文しか無ければ、1 名様の一般（または 2 名様以上の一般）の額が決まらない
  for (const line of ['※非会員・お一人様(会員)の場合', '※お一人様(非会員)の場合']) {
    stays('beppu-ekimae', (shop) => {
      const raw = shop.tables.find((item) => item?.length);
      const { 2: top } = raw.find((item) => norm(item[0]).includes(line));
      for (let i = raw.length - 1; i >= 0; i -= 1) if (Math.abs(raw[i][2] - top) < 5) raw.splice(i, 1);
    });
  }
});

test('福山新市: 2 行に分かれた文。1 名様の表（1人料金）にも非会員の +55 円', () => {
  const row = convert('fukuyama-shinichi');
  assert.deepEqual(all(row, '2026-12-21'), ['170 330', '225 385', '187 363', '242 418']); // A
  assert.deepEqual(all(row, '2026-12-26'), ['260 420', '315 475', '390 630', '445 685']); // D
});

test('阪急東通: 「30分毎220円…別途追加料金」。金額の無い曜日は一般も "?" のまま', () => {
  const row = convert('hankyu-higashidori');
  assert.deepEqual(all(row, '2026-12-14').slice(0, 2), ['220 ? ? 385 ? ?', '440 ? ? 605 ? ?']); // B（月〜木だけ）
  assert.deepEqual(all(row, '2026-12-21').slice(0, 2), ['520 800', '740 1020']); // C
  assert.ok(texts(row).some((text) => norm(text).startsWith('※非会員の場合30分毎220円')));
});

test('宮崎橘通: 非会員と 1 名様に +100 円ずつ。「両方該当の場合どちらも発生」なので 1 名様の一般は +200 円', () => {
  const row = convert('miyazaki-tachibanadori');
  assert.deepEqual(all(row, '2026-12-07'), ['55 220', '155 320', '155 320', '255 420']); // A
  assert.deepEqual(all(row, '2026-12-12'), ['260 530', '360 630', '360 630', '460 730']); // C
  assert.equal(row.fee_overlap, 'sum');
});

test('追加額の文の形・税込の文・ほかの文が少しでも違えば "?" のまま', () => {
  stays('okaya', swap('30分', '10分')); // 単位が違う
  stays('okaya', swap('110円', '110%'));
  stays('okaya', swap('+110円', '1.5倍'));
  stays('okaya', swap('非会員の方場合', '非会員の方、お一人様の場合')); // だれに掛かるか決まらない
  stays('okaya', swap('非会員の方場合', '学生の方の場合'));
  stays('okaya', swap('全て税込', '全て税抜'));
  stays('okaya', drop('全て税込')); // 税込と書いていない
  stays('okaya', add('※追加料金は税別です'));
  stays('okaya', add('※非会員の方の場合30分+220円、フリータイム+550円となります')); // 矛盾する 2 つの額
  stays('okaya', add('※お一人様の場合は一般料金です'));
  stays('okaya', add('※非会員の方は週末のみ追加料金がかかります'));
  stays('okaya', add('※会員様以外は上記の限りではありません'));
  stays('okaya', news('12月28日より非会員の方の追加料金が変わります'));
  stays('okaya', (shop) => { shop.notices.find((notice) => !notice.table).text += ' ※非会員の方は年末年始料金が異なります'; });
  stays('miyazaki-tachibanadori', swap('どちらも発生', 'どちらか発生'));
  stays('fukuyama-shinichi', swap('30分ごとに', '1時間ごとに'));
  stays('hankyu-higashidori', swap('30分毎', '1室毎'));
});

test('会員の額の無い日・期間の外は、一般も出さない', () => {
  const row = convert('okaya');
  for (const date of ['2026-12-05', '2027-02-20']) assert.deepEqual(all(row, date), ['?', '?', '?', '?'], date);
});

test('表のページの文字を 1 つずつ欠いた写しでは、元と同じ追加額になるか "?" のまま（別の額にならない）', () => {
  for (const name of ['okaya', 'beppu-ekimae', 'fukuyama-shinichi', 'hankyu-higashidori', 'miyazaki-tachibanadori', 'urawa']) {
    const whole = surcharged(name);
    const converted = convert(name);
    assert.deepEqual([whole.fees, whole.fee_overlap, whole.tables, whole.schedule], [converted.fees, converted.fee_overlap, converted.tables, converted.schedule], name);
    const plain = bare(name);
    let stopped = 0;
    const pages = shops[`mn-${name}-store`].tables;
    pages.forEach((raw, page) => (raw ?? []).forEach((_, at) => {
      const row = surcharged(name, (shop) => shop.tables[page].splice(at, 1));
      if (JSON.stringify(row.tables) === JSON.stringify(plain.tables)) {
        assert.equal(row.fees, undefined);
        stopped += 1;
      } else assert.deepEqual([row.fees, row.fee_overlap, row.tables, row.schedule], [whole.fees, whole.fee_overlap, whole.tables, whole.schedule], `${name} ${page} ${at}`);
    }));
    assert.ok(stopped >= 3, name);
  }
});

test('倍率・かつ／またはが決まらない文は "?" のまま、文だけ告知に載せる', () => {
  for (const [name, text] of [
    ['okinawa-misato', '※お一人様・非会員様は通常料金に1.5倍料金がかかります'],
    ['naha-wakasadori', '※非会員の方2倍料金、お一人様の場合1.5倍料金です'],
    ['fujieda-ekimae', '※非会員の方、お一人様の場合料金が時間制50円/30分毎、フリー550円が加算されます'],
    ['nagoya-meito', '※非会員の方は料金が異なります。お一人様の場合ACD期間の料金が異なります'],
  ]) {
    const row = stays(name);
    assert.equal(row.status, 'priced', name);
    assert.equal(texts(row).filter((item) => norm(item).startsWith(text)).length, 1, name);
  }
  // 「異なる場合がございます」だけの決まり文句は載せない
  assert.ok(!texts(convert('yonezawa')).some((text) => /場合がございます/.test(text)));
});

// ---- 2 つの表 ----

test('浦和: 2 名様以上の一般と 1 名様は「一人カラオケ・一般料金」の表の額。足す額は無い', () => {
  const row = convert('urawa');
  assert.deepEqual(all(row, '2027-01-04'), ['300 600', '400 700', '400 700', '400 700']); // A
  assert.deepEqual(all(row, '2027-01-01'), ['420 800', '500 900', '500 900', '500 900']); // C
  assert.deepEqual(all(row, '2026-12-24'), ['?', '?', '?', '?']); // 12 月は一部の料金が変わる
  assert.equal(row.fees, undefined);
});

test('浦和の形: 題・注記・表の形がそろわなければ "?" のまま', () => {
  stays('urawa', swap('会員様2名様以上', '2名様以上')); // 2 名様以上の一般がどちらの表か決まらない
  stays('urawa', swap('一人カラオケ・一般料金', '一人カラオケ料金', 1));
  stays('urawa', swap('お一人様の料金表示', 'お一人様の会員の料金表示', 1));
  stays('urawa', drop('お一人様の料金表示', 1));
  stays('urawa', add('※非会員のお一人様は30分+100円', 1));
  stays('urawa', add('※一般の方は別途料金がかかります'));
  stays('urawa', news('一般料金を改定しました'));
  stays('kisarazu-ekimae'); // 「1名様・非会員」の表
  // 終わりの時刻が 1 つ目の表と違えば、2 名様以上の一般に使わない（1 名様は 2 つ目の表のまま）
  const early = convert('urawa', cell('翌7:00', '翌5:00', 1));
  assert.deepEqual(all(early, '2027-01-04'), ['300 600', '? ?', '400 700', '400 700']);
});

test('浦和の形: 2 つ目の表の「未実施」のマスは、そのマスだけ "?"（1 つ目の表の額で埋めない）', () => {
  const row = convert('urawa', cell('400円', '未実施', 1)); // 昼 通常 A
  assert.equal(row.status, 'priced');
  // 1 名様の会員は 2 つ目の表の読みのまま（実施しないマスは null。join で空になる）
  assert.deepEqual(all(row, '2027-01-04'), ['300 600', '? 700', ' 700', '? 700']);
  assert.deepEqual(all(row, '2027-01-01'), ['420 800', '500 900', '500 900', '500 900']); // C は変わらない
});

// お知らせの文が、追加額・2 つ目の表と食い違うかもしれないとき
test('お知らせに人の区分・追加料金の話があれば、一般・1 名様とも "?" のまま', () => {
  const lines = [
    '・1名様利用時でも追加料金を頂くことは御座いません。以下の料金表通りです。', // 新宿の店などの実際の文
    '・非会員利用、1名様での御利用は価格が異なる場合が御座います。', // 同じく実際の文
    '※非会員/お一人様の方は、30分+100円/フリータイム300円両方該当の場合どちらも発生します。',
    '12月31日は会員様限定での営業となります。',
    '12/31~1/3は非会員の方のご利用をお断りいたします。',
    '年末年始は会員様のみのご利用とさせていただきます。',
    'お一人様でのご利用はご遠慮いただいております。',
    '1月1日より追加料金を30分220円に改定いたします。',
  ];
  for (const name of ['okaya', 'beppu-ekimae', 'fukuyama-shinichi', 'hankyu-higashidori', 'miyazaki-tachibanadori', 'urawa']) {
    for (const line of lines) stays(name, news(line));
  }
  // 1 名様も、変更前と同じ "?" に戻る
  for (const name of ['beppu-ekimae', 'miyazaki-tachibanadori']) {
    const row = convert(name, news(lines[0]));
    assert.equal(row.status, 'priced');
    assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  }
  // 人の区分の話ではない文では止めない。読んでよい文に別の話が続けば止まる
  for (const line of ['大人気のおかしバー導入!ご友人とぜひお越しください。', 'アプリ会員登録で様々な特典があります。ぜひご登録ください。']) {
    assert.deepEqual(all(convert('okaya', news(line)), '2026-12-07'), ['250 450', '360 560', '250 450', '360 560']);
  }
  stays('okaya', news('アプリ会員登録で様々な特典があります。会員様以外は追加料金がかかります。'));
  stays('okaya', news('アプリ会員登録で様々な特典がありますが、未登録の方はご利用いただけません。'));
});

test('追加額: パターンのページが 2 枚・表の形が違う・1 名様の別表がある・すでに追加額がある行には足さない', () => {
  stays('okaya', (shop) => shop.tables.push(structuredClone(shop.tables.find((raw) => raw?.length))));
  const alone = (name, change) => {
    const row = structuredClone(bare(name));
    change(row);
    const next = withSurcharge(row, shops[`mn-${name}-store`]);
    assert.deepEqual([next.fees, next.tables, next.schedule], [row.fees, row.tables, row.schedule]);
  };
  alone('okaya', (row) => { row.tables[0].plans[0].unit = 60; });
  alone('okaya', (row) => { row.tables[0].customers = ['会員', '一般', '学生']; });
  alone('okaya', (row) => { row.fees = [{ code: 'other', text: '別の追加料金', per: 'person', amount: 100 }]; });
  alone('beppu-ekimae', (row) => { row.schedule.solo = structuredClone(row.schedule.regular); });
  alone('urawa', (row) => { row.tables[0].plans[0].unit = 60; });
  alone('urawa', (row) => { row.fees = [{ code: 'other', text: '別の追加料金', per: 'person', amount: 100 }]; });
});

// ---- 告知の表示 ----

test('始まりと終わりの間の「~」を、公式のページの文にあるときだけ戻す', () => {
  assert.ok(texts(convert('yonezawa')).includes('夜 通常 18:00 ~ 翌3時or5時'));
  assert.ok(texts(convert('mooka')).includes('昼 通常 B・D/11:00 A・C/12:00 ~ 18:00'));
  assert.equal(withRangeMark('夜 通常 18:00 翌3時or5時', ['夜 通常 18:00 〜 翌3時or5時 550円']), '夜 通常 18:00 ~ 翌3時or5時');
  assert.equal(withRangeMark('夜 通常 18:00 翌3時or5時', ['夜 通常 18:00 翌3時or5時']), '夜 通常 18:00 翌3時or5時');
  assert.equal(withRangeMark('夜 18:00~ 翌2:00 翌5:00', ['18:00~ 翌2:00 ~ 翌5:00']), '夜 18:00~ 翌2:00 翌5:00');
  assert.equal(withRangeMark('B 翌3:00 550円', ['B 翌3:00 ~ 550円']), 'B 翌3:00 550円');
});

test('続けて描かれた受付時刻の文は、公式のページの文の空白を戻す', () => {
  assert.ok(texts(convert('narimasu')).includes('※夜フリータイム 最終受付22:59 深夜フリータイム翌2:59'));
  assert.equal(spacedPlans('※夜フリータイム最終受付22:59深夜フリータイム翌2:59', ['別の文']), '※夜フリータイム最終受付22:59深夜フリータイム翌2:59');
  assert.equal(spacedPlans('※最終受付22:59まで', ['※最終受付 22:59 まで']), '※最終受付22:59まで');
});

// ---- 料金の話でないお知らせ（2026-12-24 その 2） ----

const PROMOTIONS = ['忘年会・新年会のご予約承ります!大人数でのご利用も大歓迎', '最大30名様までご利用いただける大部屋あります', 'アプリ会員登録でお得なクーポン配信中', 'パーティールーム最大収容45名様'];

test('大人数の歓迎・大部屋・アプリのクーポンの宣伝だけのお知らせでは、一般・1 名様の額を消さない', () => {
  for (const name of ['okaya', 'beppu-ekimae', 'fukuyama-shinichi', 'hankyu-higashidori', 'miyazaki-tachibanadori', 'urawa']) {
    const plain = convert(name);
    for (const line of [...PROMOTIONS, `♪${PROMOTIONS[1]}♪${PROMOTIONS[2]}!皆様のお越しをお待ちしております☆`]) {
      const row = convert(name, news(line));
      assert.deepEqual([row.fees, row.fee_overlap, row.tables, row.schedule], [plain.fees, plain.fee_overlap, plain.tables, plain.schedule], `${name} ${line}`);
    }
  }
});

test('宣伝の文に、人の区分・料金・割増・制限の話が少しでも混ざれば "?" のまま', () => {
  const more = ['!ただし別料金です', '♪料金は異なります', '!年末年始は2割増です', '!1名様はお断りしております', '!非会員の方は+100円', '!登録の無い方はご利用いただけません', '、会員様以外は追加料金がかかります', '(平日のみ)',
    '!週末は限定営業です', '!チャージがかかります', '☆条件があります', '!12/31は特別価格', '!毎週金曜は30%アップ', '!平日は30%OFF', '!5名以上で10%OFF', '!30分50YEN', '!ご利用は10名から', '!高校生は22時まで', '!60才以上はお得', '!混雑時は2時間まで', '!持込はおことわり', '!一人カラオケもどうぞ', '!会員様もどうぞ', '!別途ご案内'];
  for (const line of PROMOTIONS) {
    for (const tail of more) {
      assert.equal(promotionOnly(line + tail), false, line + tail);
      stays('okaya', news(line + tail));
    }
    stays('okaya', news(`一般の方は別料金です!${line}`));
  }
  for (const line of ['大人数でのご利用のみ大歓迎', '大人数でのご利用は追加料金なし', '最大2名様までご利用いただける大部屋あります', '最大30名様までのご利用とさせていただきます', '30名様以上でご利用いただける大部屋あります',
    '会員様は最大30名様までご利用いただける大部屋あります', 'アプリ会員登録でお得な料金', 'アプリ会員登録で室料30%OFFクーポン配信中', 'アプリ会員限定でお得なクーポン配信中', 'お一人様も大歓迎']) stays('okaya', news(line));
  // 宣伝の文が 1 つも無いお知らせは、この決まりでは読まない
  assert.equal(promotionOnly('朝うた実施中'), false);
  assert.equal(promotionOnly(''), false);
});
