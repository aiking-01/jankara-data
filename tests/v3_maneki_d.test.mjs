// まねきねこの年末年始の特別の形（scripts/v3/maneki.mjs の rowFromOtherForms）の試験。公式には行かない。
// 見本は tests/fixtures/v3/maneki/shops-20261224.json（2026-12-24 の元データの、使う部分だけ）と、それを試験の中で書き換えた写し。
// 実行: node --test tests/v3_maneki_d.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { addDays, dayNumber, validateRow } from '../scripts/v3/lib.mjs';
import { convertShop, datedWiderNote, rangeHeadText, readLetterCalendar, withoutDoubles } from '../scripts/v3/maneki.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'v3', 'maneki', 'shops-20261224.json'), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const shopOf = (name, edit) => {
  const shop = structuredClone(fixture.shops[idOf(name)]);
  edit?.(shop);
  return shop;
};
const convert = (name, edit, today = fixture.today) => {
  const row = convertShop(idOf(name), shopOf(name, edit), { today, looks: new Set() });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const nfkc = (text) => text.normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');
const tokensOf = (shop, text) => shop.tables.flat().filter((token) => nfkc(token[0]) === text);
const setText = (shop, from, to) => {
  const found = tokensOf(shop, from);
  assert.ok(found.length > 0, `${from} がある`);
  for (const token of found) token[0] = to;
};
// その日の [昼の帯, 夜の帯] の金額。不明なら "?"
const pricesOn = (row, date, part = 'regular') => {
  const schedule = row.schedule[part];
  const period = schedule.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to));
  const at = period ? period.table : schedule.base;
  if (!Number.isInteger(at)) return at;
  return row.tables[at].plans.map((plan) => {
    assert.equal(plan.rows.length, 1);
    return plan.rows[0].prices;
  });
};
const bandsOf = (row, table = 0) => row.tables[table].bands.map((band) => `${band.from}-${band.to}`);

// ---- 期間の列 ----

test('期間の列: 朝うたの表の期間の見出しは、30 分の表の期間と重なっても 30 分の期間に入れない', () => {
  const row = convert('toyoda-kitaguchi');
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(bandsOf(row), ['11:00-18:00', '18:00-29:00']);
  assert.deepEqual(row.tables[0].customers, ['会員']);
  assert.equal(pricesOn(row, '2026-12-10'), '?');
  assert.deepEqual(pricesOn(row, '2026-12-11'), [[440], [660]]);
  assert.deepEqual(pricesOn(row, '2026-12-25'), [[440], [660]]);
  assert.deepEqual(pricesOn(row, '2026-12-26'), [[660], [990]]);
  assert.deepEqual(pricesOn(row, '2027-01-11'), [[660], [990]]);
  assert.equal(pricesOn(row, '2027-01-12'), '?');
  assert.deepEqual(pricesOn(row, '2026-12-25', 'solo'), [[660], [990]]);
  assert.deepEqual(pricesOn(row, '2026-12-26', 'solo'), [[990], [1485]]);
});

test('期間の列: 30 分の表に無い期間（朝うたの表にだけある期間）は不明', () => {
  const row = convert('machida-1st');
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(pricesOn(row, '2026-12-25'), [[440], [880]]);
  assert.deepEqual(pricesOn(row, '2026-12-25', 'solo'), [[660], [990]]);
  assert.equal(pricesOn(row, '2026-12-26'), '?');
  assert.equal(pricesOn(row, '2026-12-26', 'solo'), '?');
});

test('期間の列: 重なる期間の見出しが朝うたの行だと言えなければ読まない', () => {
  assert.equal(convert('toyoda-kitaguchi', (shop) => setText(shop, '朝うた', '学生')).status, 'unknown');
  const both = convert('toyoda-kitaguchi', (shop) => { // 同じ行に 30 分もある
    const [label] = tokensOf(shop, '朝うた');
    shop.tables[0].push(['30分', label[1], label[2] + 1, label[3], label[4] + 1]);
  });
  assert.equal(both.status, 'unknown');
});

test('期間の列: 載せないプランの見出しとして消すのは、前後が表のマスの語のときだけ。休業などの隣の期間は告知のまま', () => {
  const added = (text) => (shop) => { shop.notices[0].text += ` ${text}`; };
  for (const text of ['12月31日~1月2日 は 休業します', '年末年始 12月31日~1月2日 の営業時間は変わります', '12月31日~1月2日 料金が変わります']) {
    const row = convert('toyoda-kitaguchi', added(text));
    if (row.status === 'priced') assert.equal(pricesOn(row, '2027-01-01'), '?', text);
  }
  assert.notEqual(convert('toyoda-kitaguchi', added('円 12月20日~1月2日 は 休業します')).status, 'priced');
});

test('期間の見出しの書き方違い: 「21日~23日」「12/24~12/27」「12/23まで」。始まりの無い期間は表を載せた日から', () => {
  const day = dayNumber('2026-12-21');
  assert.equal(rangeHeadText('12月21日～23日', day), '12月21日~12月23日');
  assert.equal(rangeHeadText('12/24~12/27', day), '12月24日~12月27日');
  assert.equal(rangeHeadText('12/23まで', day), '12月21日~12月23日');
  assert.equal(rangeHeadText('1/3まで', day), '12月21日~1月3日');
  for (const text of ['12月23日~21日', '12/20まで', '6/30まで', '12/23', '12/23までの平日', '12/23まで休業']) assert.equal(rangeHeadText(text, day), null, text);
});

test('道頓堀店の形: 「12/23まで」「12/24~12/27」の列。前後の日と 1 名様は不明、表示は公式の書き方', () => {
  const row = convert('dotonbori');
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(row.tables[0].customers, ['会員', '一般']);
  assert.deepEqual(bandsOf(row), ['07:00-19:00', '19:00-31:00']);
  assert.equal(pricesOn(row, '2026-12-20'), '?');
  assert.deepEqual(pricesOn(row, '2026-12-23'), [[300, 500], [400, 600]]);
  assert.deepEqual(pricesOn(row, '2026-12-24'), [[490, 690], [790, 990]]);
  assert.equal(pricesOn(row, '2026-12-28'), '?');
  assert.equal(pricesOn(row, '2026-12-24', 'solo'), '?');
  assert.deepEqual(row.schedule.regular.periods.map((period) => period.label), ['12/23までの料金表', '12/24~12/27の料金表']);
});

test('木屋町通り店の形: 日付のある帯の注記は、表の帯を含むときだけ読む', () => {
  const row = convert('kiyamachidori');
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(bandsOf(row), ['12:00-19:00', '19:00-30:00']);
  assert.deepEqual(pricesOn(row, '2026-12-23'), [[200], [700]]);
  assert.deepEqual(pricesOn(row, '2026-12-23', 'solo'), [[400], [900]]);
  assert.deepEqual(pricesOn(row, '2026-12-24'), [[300], [950]]);
  assert.deepEqual(pricesOn(row, '2027-01-03', 'solo'), [[500], [1150]]);
  assert.equal(pricesOn(row, '2027-01-04'), '?');
  for (const [from, to] of [['翌8:00', '翌5:00'], ['、31日~1月2日は19:00', '、31日~1月2日は20:00'], ['、31日~1月2日は19:00', '、31日~1月2日は+100円19:00']]) {
    const edit = (shop) => setText(shop, from, to);
    assert.equal(datedWiderNote(shopOf('kiyamachidori', edit).tables[0]), null, to);
    const odd = convert('kiyamachidori', edit);
    if (odd.status === 'priced') assert.equal(pricesOn(odd, '2026-12-25'), '?', to);
  }
});

test('橋本北口店の形: 「2名様以上/会員」と「ひとりカラオケ/ 一般」の列、円つきの金額', () => {
  const row = convert('hashimoto-kitaguchi');
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(row.tables[0].customers, ['会員', '一般']);
  assert.deepEqual(bandsOf(row), ['11:00-18:00', '18:00-31:00']);
  assert.equal(pricesOn(row, '2026-12-20'), '?');
  assert.deepEqual(pricesOn(row, '2026-12-21'), [[650, 750], [1150, 1250]]);
  assert.deepEqual(pricesOn(row, '2026-12-24'), [[650, 750], [1150, 1250]]);
  assert.equal(pricesOn(row, '2026-12-25'), '?');
  assert.equal(pricesOn(row, '2026-12-24', 'solo')[0][0], 750);
  // 「一般」が隣に無ければ、どの区分の列か決まらない
  assert.equal(convert('hashimoto-kitaguchi', (shop) => { shop.tables = shop.tables.map((raw) => raw.filter((token) => nfkc(token[0]) !== '一般')); }).status, 'unknown');
});

test('「特別料金期間中」と題した曜日の表で、30 分の表に期間が無ければ、いつの料金か決まらないので読まない（相模原駅前店）', () => {
  const row = convert('sagamihara-ekimae');
  assert.deepEqual([row.status, row.reason], ['unknown', 'period_undatable']);
});

// ---- 2 名様~用と 1 名様用のページ ----

test('題が「2名様~用」と「1名様用」の 2 ページ: 1 名様のページは 1 名様の料金だけに使う', () => {
  const row = convert('takamatsu-lion-dori');
  assert.equal(row.status, 'priced', row.detail);
  const prices = (at) => row.tables[at].plans.map((plan) => Object.fromEntries(plan.rows.map((item) => [item.days.join(','), item.prices])));
  const [WD, WE, MT, FS] = ['mon,tue,wed,thu,fri,pre_hol', 'sat,sun,hol', 'mon,tue,wed,thu', 'fri,sat,sun,hol,pre_hol'];
  // 12/17 に差し替わった日付の無い表なので、確かめた日の前後だけの期間になる（v3_maneki_s.test.mjs）
  assert.deepEqual([row.schedule.regular.base, row.schedule.solo.base], ['?', '?']);
  assert.deepEqual(prices(row.schedule.regular.periods[0].table), [{ [WE]: [300, 450], [WD]: [200, 350] }, { [FS]: [740, 1110], [MT]: [650, 975] }]);
  assert.deepEqual(prices(row.schedule.solo.periods[0].table), [{ [WE]: [350, 525], [WD]: [200, 350] }, { [FS]: [960, 1440], [MT]: [650, 975] }]);
});

test('2 ページの題が決まらなければ読まない（題が無い・同じ題・3 ページ・題が時刻より下）', () => {
  const cases = [
    (shop) => setText(shop, '1名様用', '特別室用'),
    (shop) => setText(shop, '1名様用', '2名様~用'),
    (shop) => shop.tables.push(structuredClone(shop.tables.at(-1))),
    (shop) => { for (const token of tokensOf(shop, '1名様用')) { token[2] += 600; token[4] += 600; } },
  ];
  for (const edit of cases) assert.equal(convert('takamatsu-lion-dori', edit).status, 'unknown');
});

test('二重に描かれた文字は、文字も場所も同じときだけ 1 つにする', () => {
  const token = ['100', 10, 20, 30, 40];
  assert.equal(withoutDoubles([token, [...token]]).length, 1);
  assert.equal(withoutDoubles([token, ['200', 10, 20, 30, 40]]).length, 2);
  assert.equal(withoutDoubles([token, ['100', 10, 60, 30, 80]]).length, 2);
});

// ---- 特別期間料金のカレンダー（A・B・C） ----

const HEAD = '月 火 水 木 特別期間料金 金 土 日';
const FOOT = '12/14~1/17の期間は特別料金となります 。 下記のカレンダーをご確認の上 、 お越しください 。 ※1名様料金につきましては 、 お手数ですが店舗までご確認ください 。';
const week = (from, count = 7) => Array.from({ length: count }, (_, i) => {
  const [, month, day] = addDays(from, i).split('-').map(Number);
  return `${month}月${day}日`;
}).join(' ');
const NEW_YEAR = `${week('2026-12-31', 11)} ${week('2026-12-28', 3)}`; // 2 週をまとめて描いた並び
const REFERENCE = dayNumber('2026-12-09');
const letters = (text) => {
  const calendar = readLetterCalendar(text, REFERENCE);
  return calendar.reason ? calendar.reason : calendar.days.map((day) => day.label ?? '?').join('');
};
const body = (newYear, first = 'B B B B A C C') => `${HEAD} ${week('2026-12-14')} ${first} ${week('2026-12-21')} B B B B C C C ${NEW_YEAR} ${newYear} ${week('2027-01-11')} C B B B B B B ${FOOT}`;

test('特別期間料金のカレンダー: 日付の並びと記号の並びを数で結ぶ。記号が先の並びも、週が逆の順でも同じ', () => {
  const all = 'C C C C C C C C C C C C C C';
  assert.equal(letters(body(all)), `BBBBACCBBBBCCC${'C'.repeat(14)}CBBBBBB`);
  const reversed = `C B B B B B B ${week('2027-01-11')} ${all} ${NEW_YEAR} ${week('2026-12-21')} B B B B C C C ${week('2026-12-14')} B B B B A C C 月 火 水 木 金 土 日 特別期間料金 ${FOOT}`;
  assert.equal(letters(reversed), `BBBBACCBBBBCCC${'C'.repeat(14)}CBBBBBB`);
});

test('特別期間料金のカレンダー: 2 週をまとめた並びは、記号の順の読み方で変わる日を不明にする', () => {
  assert.equal(letters(body('C C C A A C C A A A A A C C')).slice(14, 28), '?????C????AA??');
});

test('特別期間料金のカレンダー: 数が合わない・知らない語・日付の抜けや重なり・終わりの日の違いは読まない', () => {
  const good = body('C C C C C C C C C C C C C C');
  for (const bad of [
    good.replace('A C C', 'A C'), good.replace('A C C', 'A C C C'), good.replace('A C C', '休業 C C'), good.replace('A C C', 'A C C 200円'),
    good.replace('12月15日 ', ''), good.replace('12月15日', '12月14日'), good.replace('12/14~1/17の', '12/14~1/18の'), good.replace('特別期間料金 ', ''),
    good.replace('12/14~1/17の期間は特別料金となります', '12/14~1/17の土日は特別料金となります'),
  ]) assert.equal(letters(bad), 'unreadable', bad.slice(0, 120));
});

test('カレンダーと、見出しが A・B・C のページ（札幌屯田店）: 暦の記号の日だけに、その記号の表を置く', () => {
  const row = convert('sapporo-tonden');
  assert.equal(row.status, 'priced', row.detail);
  assert.deepEqual(bandsOf(row), ['11:00-18:00', '18:00-29:00']);
  assert.deepEqual(row.tables[0].customers, ['会員', '一般']);
  assert.deepEqual(pricesOn(row, '2026-11-27'), [[200, 400], [450, 600]]); // A
  assert.deepEqual(pricesOn(row, '2026-12-24'), [[200, 400], [400, 500]]); // B
  assert.deepEqual(pricesOn(row, '2026-12-25'), [[250, 500], [500, 700]]); // C
  assert.equal(pricesOn(row, '2026-12-08'), '?'); // 記号でない「平日」が混ざる週
  assert.equal(pricesOn(row, '2026-12-31'), '?'); // 「12月31日は翌3:00まで」
  assert.equal(pricesOn(row, '2027-01-18'), '?');
  assert.equal(pricesOn(row, '2026-12-25', 'solo'), '?');
  assert.deepEqual(row.order_requirements.map((item) => item.code), ['unknown']); // 室料＋オプション制（額が無い）
});

test('カレンダーと記号のページ: 知らない料金の文・同じ記号のページが 2 つ・カレンダーが無い店は読まない', () => {
  const calendarOf = (shop) => shop.notices.find((notice) => !notice.table && nfkc(notice.text).includes('特別期間料金'));
  const cases = [
    (shop) => { calendarOf(shop).text += ' ※祝日は料金が200円上がります 。'; },
    (shop) => { calendarOf(shop).text += ' ※12月30日は休業します 。'; },
    (shop) => { shop.notices = shop.notices.filter((notice) => notice !== calendarOf(shop)); },
    (shop) => setText(shop, 'C', 'B'),
  ];
  for (const edit of cases) assert.equal(convert('sapporo-tonden', edit).status, 'unknown');
});

// ---- 料金は店舗へ問い合わせ、だけの PDF ----

const at = (date) => (shop) => { shop.checked_at = Date.parse(`${date}T03:00:00Z`) / 1000; };

test('問い合わせだけの PDF: 期間の中は contact_only、前は period_no_table、後は notice_unclear。変換する日では変わらない', () => {
  const inside = convert('akihabara');
  assert.deepEqual([inside.status, inside.reason], ['unknown', 'contact_only']);
  assert.deepEqual([inside.notices[0].from, inside.notices[0].to], ['2026-12-19', '2026-12-31']);
  assert.match(inside.detail, /2026-12-19〜2026-12-31.*https:/);
  for (const [name, from, to] of [['shibuya-honten', '2026-12-14', '2027-01-11'], ['kinshicho-minamiguchi', '2026-12-19', '2026-12-30']]) {
    const row = convert(name);
    assert.deepEqual([row.reason, row.notices[0].from, row.notices[0].to], ['contact_only', from, to]);
  }
  assert.equal(convert('akihabara', at('2027-01-01')).reason, 'contact_only'); // 最後の日の夜の帯
  assert.equal(convert('akihabara', at('2027-01-02')).reason, 'notice_unclear');
  assert.equal(convert('akihabara', at('2026-12-18')).reason, 'period_no_table');
  assert.deepEqual(convert('akihabara', undefined, '2027-02-01'), inside);
});

test('問い合わせだけの PDF: 「店舗まで電話で」と、店名に「店」の無い書き方（2027-01-01 の御殿場駅前・沼津バイパス・御殿場の全文）', () => {
  const notice = (ask, tel, name) => (shop) => {
    shop.checked_at = Date.parse('2027-01-01T03:00:00Z') / 1000;
    shop.notices[0].text = `いつもご利用ありがと う ございます 。 12 月 26 日(土) ~ 1 月 11 日(月) の間 年末年始料金となります 。 料金に関してましては 、 ${ask}でお問い合わせくださる ようお願いいたします 。 電話番号:${tel} カラオケまねきねこ${name}`;
  };
  for (const args of [['店舗まで電話', '0550 -70 -3222', '御殿場駅前店'], ['店舗まで電話', '0559 -55 -8631', '沼津バイパス店'], ['店舗まで電話', '03 -0000 -0000', '高円寺南口店'], ['店舗迄電話 ', '0550 -84 -6666', '御殿場']]) {
    const row = convert('akihabara', notice(...args));
    assert.deepEqual([row.status, row.reason, row.notices[0].from, row.notices[0].to], ['unknown', 'contact_only', '2026-12-26', '2027-01-11'], args[2]);
  }
  for (const name of ['御殿場 会員は半額です', '御殿場 30分200円', '御殿場。営業中', '御殿場駅前 通常料金で営業', '', '御殿場 臨時休業', '御殿場 元日休業', '御殿場会員半額', '御殿場 閉店', '御殿場二百円',
    '御殿場駅前店 元日休業', '御殿場駅前店 会員半額 閉店', '沼津バイパス']) {
    assert.notEqual(convert('akihabara', notice('店舗迄電話', '0550 -84 -6666', name)).reason, 'contact_only', name);
  }
});

test('問い合わせだけの PDF: 文が少しでも違う・曜日が合わない・絵や表があるときは contact_only にしない', () => {
  const text = (edit) => (shop) => { const [notice] = shop.notices; const before = notice.text; notice.text = edit(before.normalize('NFKC')); assert.notEqual(notice.text, before.normalize('NFKC')); };
  const cases = [
    text((value) => `${value} 会員 30分 200円`),
    text((value) => value.replace('特別料金', '特別料金(30分500円)')),
    text((value) => value.replace('お問い合わせ', 'ご予約')),
    text((value) => value.replace('(土)', '(金)')), // 別の年の告知
    text((value) => value.replace(/12月19日/, '12月99日')),
    (shop) => { shop.pages[0].images = 1; },
    (shop) => { shop.pages[0].paths = 5; },
    (shop) => { shop.pages.push(structuredClone(shop.pages[0])); },
    (shop) => { shop.notices.push({ ...shop.notices[0], text: '1月1日は休業します' }); },
  ];
  for (const [i, edit] of cases.entries()) assert.notEqual(convert('akihabara', edit).reason, 'contact_only', `case ${i}`);
});
