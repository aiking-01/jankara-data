// まねきねこの読み方の追加（2026-12-24）への指摘を直した所の試験。公式には行かない。
// 見本は tests/fixtures/v3/maneki/ の実データの写しと、それに文を足した・文字を変えた写し（直す前は、誤った金額が確定で出るか、文が黙って消えた形）。
// 実行: node --test tests/v3_maneki_r.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop, readPatternTable } from '../scripts/v3/maneki.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`./fixtures/v3/maneki/${name}.json`, import.meta.url), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const shops = {};
for (const file of ['shops', 'shops-a-20261224', 'shops-20261224b', 'shops-20261224', 'shops-m-20261224', 'shops-r-20261224']) {
  const fixture = read(file);
  for (const [id, shop] of Object.entries(fixture.shops)) shops[id] = { shop, today: fixture.today };
}
const { tables: slotTables } = read('slot-times-20261224');
const norm = (text) => String(text).normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');

const convert = (name, edit = () => {}) => {
  const { shop: source, today } = shops[idOf(name)];
  const shop = structuredClone(source);
  edit(shop);
  const row = convertShop(idOf(name), shop, { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const on = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const period = row.schedule[part].periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to));
  const at = period?.table ?? row.schedule[part].base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  return table.plans.map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => item.prices.join('/')).join(' ')}`).join(' | ');
};
const unclear = (row, message) => assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], message);
const texts = (row) => (row.notices ?? []).map((notice) => notice.text);
const addNews = (text, date = '2026-12-20') => (shop) => { shop.news = [...(shop.news ?? []), { date, text }]; };
// カレンダーの下に文を足す
const addCalendar = (text) => (shop) => {
  const notice = shop.notices.find((item) => /特別料金表カレンダー|特別期間料金/.test(item.text));
  assert.ok(notice);
  notice.text += ` ※${text}`;
};
const addNote = (text) => (shop) => shop.tables[0].push([text, 76, 775, 400, 785]);

const KOFU_MARKS = '昼A夜 昼B夜 昼B夜 昼B夜 昼C夜 昼C夜';
const withoutMarks = (shop) => {
  const notice = shop.notices.find((item) => item.text.includes('特別料金表カレンダー'));
  const marks = /昼\s*A\s*夜(?:\s*昼\s*[BC]\s*夜)+/;
  assert.match(notice.text.normalize('NFKC'), marks);
  notice.text = notice.text.normalize('NFKC').replace(marks, '');
};

// ---- カレンダーの下の文 ----

test('甲府駅前店: 暦に重ねて書かれた「昼A夜／昼B夜／昼C夜」は、どの日の印か文字だけでは決まらないので店ごと不明', () => {
  const row = convert('kofu-ekimae');
  unclear(row);
  assert.equal(norm(row.detail), `calendar-note${norm(KOFU_MARKS)}`);
  // 印の文字だけが理由（無ければ、暦と表のとおり 12/18 の昼は 330 円と読む）
  assert.equal(on(convert('kofu-ekimae', withoutMarks), '2026-12-18'), '11:00-18:00 330/? | 18:00-30:00 500/?');
});

test('カレンダーの下の知らない文に、パターンの記号・昼と夜・日付・曜日・時刻・「のみ」があれば店ごと不明', () => {
  const kofu = (text) => (shop) => { withoutMarks(shop); addCalendar(text)(shop); };
  for (const text of [
    '12/31はD、1/1はC、1/2はDとなります', '金曜日の昼はA、夜はCとなります', '12/31は15時オープンとなります', '12/31は20時まで営業となります',
    '大晦日と三が日はパックのみとなります', '12月31日~1月3日はパック・フリータイムのみのご案内となります', '土曜は貸切となります',
  ]) unclear(convert('kofu-ekimae', kofu(text)), text);
  for (const text of ['Aの日の夜はBとなります', '12月31日~1月3日はパック・フリータイムのみのご案内となります']) unclear(convert('akashi-uozumi', addCalendar(text)), text);
  // 閉店が遅い日だけの話・載せないプランだけの話は、今までどおり読む
  for (const text of ['12/25~1/3は24時間営業となります', '12月5,6日は昼フリータイム未実施となります', 'ZEROカラはドリンクバーのみ']) {
    assert.equal(convert('kofu-ekimae', kofu(text)).status, 'priced', text);
  }
});

test('A〜C の暦（札幌白石2号店）の下の文も同じ', () => {
  assert.equal(convert('sapporo-shiroishi-2nd').status, 'priced');
  for (const text of ['金・土曜の昼はB、夜はCとなります', 'Aの日の夜はBとなります', 'Cの期間はフリータイムのみのご案内となります', '大晦日と三が日はパックのみとなります']) {
    unclear(convert('sapporo-shiroishi-2nd', addCalendar(text)), text);
  }
});

test('名駅4丁目店: 読めない週のマスの文字（足りない 3 日分の「E E E」）は、その週が "?" なので店を止めない。余りが多ければ止める', () => {
  const row = convert('meieki-4chome');
  assert.equal(on(row, '2026-12-29'), '?');
  assert.notEqual(on(row, '2026-12-24'), '?');
  unclear(convert('meieki-4chome', (shop) => { shop.notices.find((item) => item.text.includes('特別料金表カレンダー')).text += ' E E E E E E E E'; }));
});

// ---- 30 分の料金で利用できない日・時間 ----

test('表の下の「パック・フリータイムのみ」「フリータイム以外は…」は、載せないプランの話として捨てない', () => {
  for (const text of [
    '※12月31日~1月3日はパック・フリータイムのみのご案内となります。', '※12月31日はフリータイムのみの実施となります', '※12/31はまふ・ZEROカラ・フリータイム以外は実施しておりません',
    '※12月31日はフリータイム以外は休止となります', '※12/25~1/3はパック料金のみのご案内となります', '※12月31日はパックのみ', '※フリータイム以外は50円UPとなります',
    '※パック以外は12/31~1/3の間1.5倍です', '※12/31はフリータイムでのご案内となります',
  ]) for (const name of ['iidabashi-higashiguchi-2nd', 'akashi-uozumi']) unclear(convert(name, addNote(text)), `${name} ${text}`);
  // プランのほうの限定・飲み物の条件は、30 分の料金の話ではない
  for (const text of ['※まふは日曜のみ', '※朝うた・ZEROカラはドリンクバー制のみ', '※昼フリータイムは中止させて頂きます']) {
    assert.deepEqual(convert('akashi-uozumi', addNote(text)).tables, convert('akashi-uozumi').tables, text);
  }
});

test('古い形の表の下の注記も同じ（高松ライオン通り店）', () => {
  assert.equal(convert('takamatsu-lion-dori').status, 'priced');
  assert.equal(convert('takamatsu-lion-dori', (shop) => {
    const raw = shop.tables.find((page) => page?.length);
    const bottom = Math.max(...raw.map((token) => token[4]));
    raw.push(['※フリータイムのみのご案内となります', 40, bottom + 20, 300, bottom + 29]);
  }).status, 'unknown');
});

test('日を限って早く閉まる・遅く開く・貸切・休館のお知らせ: 書かれた日は "?"、ほかの日は変えない', () => {
  const name = 'iidabashi-higashiguchi-2nd';
  const plain = convert(name);
  for (const [text, date] of [
    ['12/31は22時までの営業とさせていただきます', '2026-12-31'], ['12月31日 営業時間 11:00~22:00', '2026-12-31'], ['12/31は9時~3時の営業となります', '2026-12-31'],
    ['12/29(火)は設備点検のため15時からの営業', '2026-12-29'], ['12/30は貸切のため一般のお客様はご利用いただけません', '2026-12-30'], ['12月31日は貸切営業です。', '2026-12-31'],
    ['1/1は休館日となります', '2027-01-01'], ['12月31日はパックのみのご案内です。', '2026-12-31'],
  ]) {
    const row = convert(name, addNews(text));
    assert.equal(on(row, date), '?', text);
    assert.equal(on(row, '2027-01-05'), on(plain, '2027-01-05'), text);
    assert.ok(texts(row).some((item) => item.includes(text.slice(0, 8))), text);
  }
  // 遅くまで営業するだけの話・催しの日付は変えない
  for (const text of ['12/31は翌8時まで営業します', '12/31は翌8時まで営業となります', '12月25日までケーキの食べ放題を実施中♪パーティールームは貸し切りでご利用可能']) {
    const row = convert(name, addNews(text));
    for (const date of ['2026-12-24', '2026-12-31']) assert.equal(on(row, date), on(plain, date), `${text} ${date}`);
  }
  // 24 時間営業の日を限る文: ほかの日と、最後の日の翌朝5時からは、営業していると言えない（maneki/open-hours.mjs）
  for (const date of ['2026-12-24', '2026-12-31']) {
    assert.equal(on(convert(name, addNews('12/31は24時間営業です')), date), on(plain, date).replace(/18:00-31:00 (\S+)$/, '18:00-29:00 $1 | 29:00-31:00 ?/?'), date);
  }
});

// ---- 1 名様 ----

test('1 名様の料金の話が 2 文に分かれている・「お独り様」「ヒトカラ」「2名様以上」などの言い方でも、1 名様は "?"', () => {
  const plain = convert('aikou-ishida');
  assert.equal(plain.schedule.solo, undefined);
  for (const text of [
    'お独り様は料金が異なります。', '30分料金は2名様以上のご利用時の料金です。', '1名様でご利用のお客様へ。表示の料金とは異なります。', 'シングル利用は割増となります。',
    'おひとり様のご利用は、店舗までお問い合わせください。', 'ヒトカラ料金は店舗までお問い合わせください。', 'ソロ利用は1.5倍となります。',
  ]) {
    const row = convert('aikou-ishida', addNews(text));
    assert.deepEqual(row.schedule.solo, { base: '?', periods: [] }, text);
    assert.deepEqual(row.schedule.regular, plain.schedule.regular, text);
  }
  assert.equal(convert('aikou-ishida', addNews('・1名様利用時でも追加料金を頂くことは御座いません。以下の料金表通りです。')).schedule.solo, undefined);
  for (const text of ['お一人様でご利用のお客様へ。会員様も一般料金でのご案内となります。', 'ヒトカラのお客様は一般料金となります。', '単身でのご利用は一般料金となります']) {
    for (const name of ['kiyamachidori', 'takamatsu-lion-dori']) assert.deepEqual(convert(name, addNews(text)).schedule.solo, { base: '?', periods: [] }, `${name} ${text}`);
  }
});

// ---- 時刻・金額の文字 ----

test('木屋町通り店: 日付つきの広い時間の始まりが帯より早ければ、昼の金額を確定で出さない', () => {
  assert.notEqual(on(convert('kiyamachidori'), '2027-01-01'), '?');
  const row = convert('kiyamachidori', (shop) => {
    const tokens = shop.tables.flat().filter((item) => /1月2日は19:00$/.test(norm(item?.[0] ?? '')));
    assert.ok(tokens.length > 0, '注記');
    for (const token of tokens) token[0] = norm(token[0]).replace('19:00', '18:00');
    for (const notice of shop.notices) notice.text = notice.text.normalize('NFKC').replace(/1月2日は19:00/g, '1月2日は18:00');
  });
  assert.deepEqual([row.status, row.reason], ['unknown', 'unreadable']);
  assert.match(row.detail, /band-note/);
});

test('古い形の帯の右の注記が、ほかの帯の時間にも掛かれば読まない（「※週末は17:00~翌5:00」）', () => {
  const change = (from) => (shop) => {
    const found = shop.tables.flat().filter((item) => norm(item[0]).startsWith('※週末は'));
    assert.ok(found.length > 0);
    let done = 0;
    for (const token of found) for (const item of shop.tables.flat()) {
      if (Math.abs(item[2] - token[2]) < 4 && item[1] >= token[1] && /18:00/.test(norm(item[0]))) { item[0] = norm(item[0]).replace('18:00', from); done += 1; }
    }
    assert.ok(done > 0);
  };
  assert.equal(convert('tottori-yasunaga').status, 'priced');
  assert.equal(convert('tottori-yasunaga', change('17:00')).status, 'unknown');
});

test('「1」「,089円」に切れた金額の後ろが欠けても、1 円を確定で出さない', () => {
  const row = convert('iidabashi-higashiguchi-2nd', (shop) => {
    const raw = shop.tables[0];
    const at = raw.findIndex((token) => norm(token[0]) === ',089円');
    assert.ok(at >= 0);
    raw.splice(at, 1);
  });
  const prices = (row.tables ?? []).flatMap((table) => table.plans.flatMap((plan) => plan.rows.flatMap((item) => item.prices)));
  assert.ok(!prices.some((price) => Number.isInteger(price) && price < 10), JSON.stringify(prices));
});

// ---- 表示用に残す原文 ----

test('帯に入れなかった延長・短縮の文、キッズルームなど別に掛かる料金、24 時間営業のお知らせの原文を notices に残す', () => {
  const has = (name, part) => assert.ok(texts(convert(name)).some((text) => norm(text).includes(part)), `${name}: ${part}\n${texts(convert(name)).join('\n')}`);
  has('toyota-inter', '※1月5日、6日、7日、11日のみ「時間制」が翌6時までとなります');
  has('hoya-minamiguchi', '金・土12月27日~12月31日上記以外は5時閉店');
  has('akashi-uozumi', '土、日、祝、12月28,29日は朝7時OPENになります');
  has('kakogawa', '【注目】営業時間が全日24時間に!');
  has('tottori-yasunaga', 'キッズルームチャージ1ルーム30分毎に275385※9:00~23:00のみチャージ料あり');
  has('tottori-yasunaga', '13歳以上4~12歳3歳以下7705500');
  // 「キッズルームの設置無」と書くページが 1 つでもある店には出さない（白石2号店は年末年始のページにだけ、ひな形のチャージの文が残る）
  for (const name of ['sapporo-tonden', 'sapporo-shiroishi-2nd']) assert.ok(!texts(convert(name)).some((text) => text.includes('キッズルームチャージ')), name);
});

test('幸田店: 昼のマスの「金:220円 土:308円」は曜日の行に分け、書いていない曜日は "?"', () => {
  const row = convert('kota');
  const at = row.schedule.regular.periods.find((period) => period.from <= '2026-12-12' && '2026-12-12' <= period.to).table;
  assert.deepEqual(row.tables[at].plans[0].rows.map((item) => [item.days.join('+'), item.prices[0]]), [['fri', 220], ['sat', 308], ['hol', '?'], ['rest', '?']]);
});

test('載せない行の中の「フリータイムのみ」も注記として確かめる（魚津店）', () => {
  const raw = structuredClone(slotTables[idOf('uozu')]);
  const skipped = raw.find((token) => norm(token[0]) === '昼3時間');
  raw.push(['12/31はフリータイムのみのご案内', 250, skipped[2], 420, skipped[4]]);
  assert.match(readPatternTable(raw).detail ?? '', /フリータイムのみ/);
});

// ---- 確かめの担当が見つけた、語の一覧に無い言い方（2026-12-24） ----

test('カレンダーの下の文は、読んでよいと決めた文のほかは 1 つでもあれば店ごと不明', () => {
  for (const text of ['クリスマスは早じまいします', 'カレンダーと異なる日があります', '上記日程は変更になります', '12/31はパックをご利用ください', '詳しくは店頭でご確認ください']) {
    for (const name of ['akashi-uozumi', 'sapporo-shiroishi-2nd']) unclear(convert(name, addCalendar(text)), `${name} ${text}`);
  }
  for (const text of ['予告なく変更となる場合がございます', 'ダーツは最大2時間までのご利用となります']) assert.equal(convert('akashi-uozumi', addCalendar(text)).status, 'priced', text);
});

test('表の下の「パックをご利用ください」「パックプランオンリー」も 30 分の料金で利用できない話', () => {
  for (const text of ['※12/31はパックをご利用ください', '※12/31はパックプランオンリー']) for (const name of ['iidabashi-higashiguchi-2nd', 'akashi-uozumi']) {
    unclear(convert(name, addNote(text)), `${name} ${text}`);
  }
});

test('日付のあるお知らせの、休業・早い閉店・遅い開店のいろいろな言い方は、その日を "?" にする', () => {
  for (const name of ['akashi-uozumi', 'iidabashi-higashiguchi-2nd']) {
    const before = on(convert(name), '2026-12-31');
    assert.notEqual(before, '?', name);
    for (const text of [
      '12月31日は誠に勝手ながら22時で終了とさせていただきます', '12月31日は停電作業のため営業できません', '12月31日は設備点検のためご利用いただけません',
      '12月31日は店を閉めさせていただきます', '12/31は22時クローズ', '12/31は正午オープン', '12/31 11:00-22:00',
    ]) assert.equal(on(convert(name, addNews(text)), '2026-12-31'), '?', `${name} ${text}`);
    // 割引が使えない日の話は、営業する時間を変えない
    assert.equal(on(convert(name, addNews('12月31日はクーポンをご利用いただけません')), '2026-12-31'), before, name);
  }
});

test('1 名様のお知らせの「50%増」「2名様未満」も、1 名様の料金が表と違う話', () => {
  for (const text of ['おひとりさまでのご利用は50%増', '2名様未満のご利用は一般料金']) for (const name of ['takamatsu-lion-dori', 'yachimata']) {
    assert.equal(convert(name, addNews(text)).schedule.solo.base, '?', `${name} ${text}`);
  }
});
