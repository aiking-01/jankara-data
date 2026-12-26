// ビッグエコーの「公式に数字なし」「閉店」「1 名様の注記だけ読めない店」（scripts/v3/bigecho/absence.mjs・bigecho.mjs）。
// 固定の見本（tests/fixtures/v3/bigecho/absence_20261222.json）だけを読む。実行: node --test tests/v3_bigecho_b.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import { ABSENCE_MARK, onlyKnownWords, sentencesFor } from '../scripts/v3/bigecho/absence.mjs';

const { shops } = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/absence_20261222.json', import.meta.url), 'utf8'));
const TODAY = '2026-12-24';
const noonOf = (date) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 3) / 1000;
const convert = (shop, today = TODAY) => V.convertShop('be-test', shop, { today, precedence: L.DEFAULT_PRECEDENCE });
const shopOf = (id, extra = {}) => ({ ...structuredClone(shops[id]), ...extra });
const read = (id, extra, today) => convert(shopOf(id, extra), today);
const reasonOf = (row) => (row.status === 'priced' ? 'priced' : row.reason);
const marked = (row) => String(row.detail).startsWith(ABSENCE_MARK);
// 告知だけの店（表なし）
const noticeOnly = (notice, { fetched = '2026-12-22', price_notes = [] } = {}) => convert({ hours: shops['be-0321'].hours, sections: [], notice, price_notes, checked_at: noonOf(fetched), content_at: noonOf('2026-12-02') });
const ASK = '2026年12月4日～2027年1月3日まで年末年始料金となります。\n詳しくは店舗までお問い合わせください。';

test('見本の店の分類', () => {
  const expected = {
    'be-0321': 'contact_only', 'be-0451': 'contact_only', 'be-0786': 'contact_only', 'be-1398': 'contact_only', 'be-1411': 'contact_only',
    'be-0680': 'contact_only', 'be-1475': 'contact_only', 'be-1222': 'closed',
    // 問い合わせと書いていない・日付を決められない店は、理由を変えない
    'be-0823': 'period_no_table', 'be-1085': 'period_no_table', 'be-0719': 'period_undatable', 'be-1129': 'period_undatable',
    // 案内先・割引の数字がある店
    'be-0646': 'period_no_table', 'be-0489': 'period_no_table', 'be-1316': 'period_no_table', 'be-1311': 'period_no_table',
    // 表が通常の料金と明記された店（期間の外だけ通常の表・問い合わせ。bigecho/rest.mjs、tests/v3_bigecho_x.test.mjs）
    'be-0470': 'priced', 'be-0768': 'priced', 'be-1172': 'priced', 'be-0577': 'unreadable',
  };
  for (const [id, reason] of Object.entries(expected)) assert.equal(reasonOf(read(id)), reason, id);
  const marks = Object.keys(shops).filter((id) => marked(read(id)));
  assert.deepEqual(marks.sort(), ['be-0719', 'be-0823', 'be-1085', 'be-1129']);
  for (const id of Object.keys(shops)) assert.deepEqual(L.validateRow({ ...read(id), id }, { name: 'bigecho', idType: 'str', precedence: L.DEFAULT_PRECEDENCE }), [], id);
});

test('期間の前・中・後: 終わりの翌日までが contact_only。前は period_no_table、後は notice_unclear。どれも「数字なし」の印を付けない', () => {
  const at = (fetched) => noticeOnly(ASK, { fetched });
  assert.equal(reasonOf(at('2026-12-03')), 'period_no_table');
  assert.equal(reasonOf(at('2026-12-04')), 'contact_only');
  assert.equal(reasonOf(at('2027-01-03')), 'contact_only');
  assert.equal(reasonOf(at('2027-01-04')), 'contact_only');
  assert.equal(reasonOf(at('2027-01-05')), 'notice_unclear');
  for (const day of ['2026-12-03', '2026-12-22', '2027-01-05']) assert.equal(marked(at(day)), false, day);
  // 問い合わせと書いていない店の印も、期間の中だけ
  const plain = '2026年12月1日から2027年1月3日までの期間は通常料金とは異なります。';
  assert.equal(marked(noticeOnly(plain)), true);
  assert.equal(marked(noticeOnly(plain, { fetched: '2026-11-30' })), false);
  assert.equal(marked(noticeOnly(plain, { fetched: '2027-01-05' })), false);
});

test('行は変換する日（today）で変わらず、期間の中で取った日が進んでも変わらない', () => {
  for (const id of ['be-0321', 'be-0823', 'be-0719', 'be-1172', 'be-1222', 'be-1429']) {
    const now = JSON.stringify(read(id));
    for (const today of ['2026-12-24', '2027-01-20', '2028-06-01']) assert.equal(JSON.stringify(read(id, {}, today)), now, `${id} ${today}`);
    assert.equal(JSON.stringify(read(id, { checked_at: shops[id].checked_at + 86400 })), now, id);
  }
});

test('数字がほかの場所にあると読める文を足すと、contact_only にも「数字なし」にもしない', () => {
  assert.equal(reasonOf(noticeOnly(ASK)), 'contact_only');
  for (const extra of ['年末年始料金はこちら', '料金は別紙をご覧ください', '料金表PDF', '料金は画像をご確認ください', '料金は下記の通りです', '詳細はホームページをご覧ください',
    '詳しくは料金表を確認ください', '最新情報はLINEでお知らせ', '店内ポスターをご覧ください', '料金は店頭に掲示しております', '詳細はリンクから', '年末年始の表をお確かめください', '詳しくは公式Xまで', '年末年始のご案内→', '年末年始のご案内👇', 'http://example.com/']) {
    for (const row of [noticeOnly(`${ASK}\n${extra}`), noticeOnly(ASK, { price_notes: [extra] }), noticeOnly(`2026年12月1日から2027年1月3日までの期間は通常料金とは異なります。\n${extra}`)]) {
      assert.ok(['period_no_table', 'period_undatable'].includes(reasonOf(row)), extra);
      assert.equal(marked(row), false, extra);
    }
  }
});

test('円・割合・加算など、室料かもしれない数字のある文を足すと使わない。室料でないと決まる文だけ通す', () => {
  for (const extra of ['30分500円', '期間中は通常料金の2割増しです', '通常料金+100円', '全プラン200円プラス', '会員様は30%OFF', '学生は半額', '平日昼 190', '年末年始は通常料金の1.5倍',
    '期間中も通常料金です', '平日は通常料金となります', '料金は変わりません', '室料無料キャンペーン', 'ドリンクバー料金税込600円から', 'フード&ドリンク持込料500円']) {
    const row = noticeOnly(`${ASK}\n${extra}`);
    assert.notEqual(reasonOf(row), 'contact_only', extra);
    assert.equal(marked(row), false, extra);
  }
  for (const extra of ['ドリンクバー料金 税込600円', 'ソフトクリーム+100円で食べ放題♪', '持ち込みOK！', 'フード＆ドリンクが持ち込み自由な店舗です♪', '最新機種 LIVE DAM WAO! 大人気稼働中！']) {
    assert.equal(reasonOf(noticeOnly(`${ASK}\n${extra}`)), 'contact_only', extra);
  }
});

test('店舗に聞くのが料金でない文・問い合わせの無い告知は contact_only にしない', () => {
  const season = '2026年12月4日～2027年1月3日まで年末年始料金となります。';
  for (const notice of [season, `${season}\n持ち込みOK！\n詳細は店舗までお問い合わせください。`, `${season}\nパーティーコースのご予約は店舗までお問い合わせください。`]) {
    assert.equal(reasonOf(noticeOnly(notice)), 'period_no_table', notice);
  }
  // 間があってよいのは、ご了承・プランの変更の文だけ
  assert.equal(reasonOf(noticeOnly(`${season}\n予めご了承ください。\n詳細は店舗までお問い合わせください。`)), 'contact_only');
});

test('期間の終わりが無い・日付が無い・違う期間が 2 つある告知は contact_only にしない', () => {
  for (const notice of ['12月4日より年末年始料金となります。\n詳しくは店舗までお問い合わせください。', '年末年始料金となります。\n詳しくは店舗までお問い合わせください。',
    `${ASK}\n2026年12月10日～2027年1月11日まで特別料金となります。`, '2026年12月1日～2026年1月3日まで年末料金となります。詳細は店舗までご連絡ください。']) {
    assert.notEqual(reasonOf(noticeOnly(notice)), 'contact_only', notice);
  }
});

test('折り返した文はつないで読む。決まった語だけの文かどうか', () => {
  assert.deepEqual(sentencesFor('2026年12月1日～2027年1月11日\nまで\nご料金、フリータイムや\nパック料金の詳細につきましては、\n店舗までお問い合わせください。', V.joinDateLines).at(-1),
    'ご料金、フリータイムやパック料金の詳細につきましては、店舗までお問い合わせください');
  for (const text of ['12/1~1/3は年末年始料金となります', '詳しくは店舗までお問い合わせください', '料金の詳細につきましては、店舗までお問い合わせください']) assert.equal(onlyKnownWords(text), true, text);
  for (const text of ['', '12/1~1/3は年末年始料金500円となります', '12/1~1/3は通常料金となります', '料金の詳細はこちら', '12/1~1/3は学生の年末年始料金となります', '年末年始料金は30分190']) assert.equal(onlyKnownWords(text), false, text);
});

test('表が残る店: 通常期と明記した表だけ。明記の無い表が 1 つでもある・加算の無い日が先に残る・告知と注記の期間が違えば使わない', () => {
  // 期間 12/1〜1/11 は全部 "?"、金額は「通常期の料金」と明記した表をその外の日だけ
  const onlyOutside = (row, why) => {
    assert.equal(reasonOf(row), 'priced', why);
    for (let day = '2026-11-20'; day <= '2027-02-28'; day = L.addDays(day, 1)) {
      for (const part of ['regular', 'solo']) {
        const { table } = V.tableFor(row.schedule[part], day);
        assert.equal(Number.isInteger(table), part === 'regular' ? day < '2026-12-01' || day > '2027-01-11' : Number.isInteger(table) && (day < '2026-12-01' || day > '2027-01-11'), `${why} ${part} ${day}`);
      }
    }
  };
  onlyOutside(read('be-1172'), '元のまま');
  const without = shopOf('be-1172');
  without.sections[0].note = without.sections[0].note.replace(/◆?上記に記載の料金は、通常期の料金です。/, '');
  assert.equal(reasonOf(convert(without)), 'period_no_table');
  const change = (from, to) => {
    const shop = shopOf('be-1172');
    assert.ok(shop.notice.includes(from), from);
    shop.notice = shop.notice.replace(from, to);
    return convert(shop);
  };
  onlyOutside(change('・12/18(金)～1/11(月)\n【特別料金（週末料金＋加算）】', '・12/18(金)～1/11(月)\n【週末料金】'), '表の数字で決まる日');
  onlyOutside(change('・12/18(金)～1/11(月)', '・12/19(土)～1/11(月)'), '抜けた日');
  assert.equal(reasonOf(change('【特別料金（週末料金＋加算）】', '【特別料金（週末料金＋100円）】')), 'period_no_table', '額のある加算');
  assert.equal(reasonOf(change('店舗までお問い合わせください。', '別紙をご覧ください。')), 'period_no_table');
  // 期間のどの日に取っても同じ（12/1〜12/17 の平日の週末料金も、期間の中なので出さない）
  onlyOutside(read('be-1172', { checked_at: noonOf('2026-12-10') }), '12/10 に取った');
});

test('表が残る店: 期間の始まりより前から変わっていない表だけ。後で変わった・いつ変わったか分からない表は使わない', () => {
  assert.equal(reasonOf(read('be-0680')), 'contact_only');
  assert.equal(reasonOf(read('be-0680', { content_at: noonOf('2026-12-04') })), 'period_no_table');
  assert.equal(reasonOf(read('be-0680', { content_at: undefined })), 'period_no_table');
  assert.equal(reasonOf(read('be-0680', { content_at: null })), 'period_no_table');
  const season = shopOf('be-0680');
  season.sections[0].note += ' ※特別期間の料金です';
  assert.equal(reasonOf(convert(season)), 'period_no_table');
  // 期間の外で取れば今までどおり通常の表を読む（終わりの翌日も）
  for (const day of ['2026-12-03', '2027-02-10']) assert.equal(reasonOf(read('be-0680', { checked_at: noonOf(day), content_at: noonOf('2026-11-03') })), 'priced', day);
  // 始まりの数日前（11/27。期間は 12/4 から）に出た表は、期間の後は使わない（be-1231 の形。POLICIES 2.6）
  assert.equal(reasonOf(read('be-0680', { checked_at: noonOf('2026-12-03') })), 'priced');
  assert.equal(reasonOf(read('be-0680', { checked_at: noonOf('2027-02-10') })), 'period_no_table');
});

test('閉店: 決まった文と過ぎた日だけ。先の日・曜日の違い・年なし・休業・改装・移転・営業時間の「閉店」は閉店にしない', () => {
  const row = read('be-1222');
  assert.deepEqual([row.reason, row.detail], ['closed', '店ページの告知: 2026-05-21 で閉店']);
  const say = (notice, extra = {}) => reasonOf(read('be-1222', { notice, ...extra }));
  const text = 'この度、当店は、2026年5月21日(木)をもって、閉店させていただく運びとなりました。';
  assert.equal(say(text), 'closed');
  assert.notEqual(say(text, { checked_at: noonOf('2026-05-21') }), 'closed', '閉店の日はまだ営業');
  for (const notice of [
    text.replace('2026年', '2027年').replace('(木)', '(金)'), text.replace('(木)', '(金)'), text.replace('2026年', ''), text.replace('5月21日(木)', '2月30日'),
    text.replace('閉店させていただく運びとなりました', '一時閉店いたします'), text.replace('閉店させていただく運びとなりました', '移転いたしました'),
    `${text}\n2026年8月1日にリニューアルオープンいたします。`, `${text}\n移転オープンしました。`, `${text}\n改装工事のため休業いたします。`,
    text.replace('当店は', '隣の新横浜駅前店は'), '2026年5月21日(木)は22時で閉店いたします。', '当店は2026年5月21日(木)より24時閉店となります。', '本日の閉店時間は23時です。',
  ]) assert.notEqual(say(notice), 'closed', notice);
  // 表か営業時間が残っている店は、閉店の文があっても決めない
  assert.notEqual(say(text, { hours: shops['be-0321'].hours }), 'closed');
  assert.notEqual(say(text, { sections: shops['be-0680'].sections }), 'closed');
});

test('1 名様の注記だけ読めない店: 期間の外で取れば 2 名以上の表を読み、1 名様は全部 "?"。知らない文なら読まない', () => {
  const outside = { checked_at: noonOf('2027-02-10'), content_at: noonOf('2027-02-10') };
  for (const id of ['be-0707', 'be-1429', 'be-1436']) {
    // be-1436 は「特別料金は店舗までお問合せをお願い致します」とある店（bigecho/rest.mjs）
    assert.equal(reasonOf(read(id)), id === 'be-1436' ? 'contact_only' : 'period_no_table', id);
    const row = read(id, outside);
    assert.equal(row.status, 'priced', id);
    assert.equal(row.schedule.solo.base, '?', id);
    assert.ok(row.schedule.solo.periods.every((period) => period.table === '?'), id);
  }
  // 公式の表の金額（那覇新都心店の昼 会員 300・320 円）。1 名様の +450 円は、どの表にも入らない
  const [slot] = read('be-0707', outside).tables[0].plans;
  assert.deepEqual(slot.rows.map((line) => line.prices), [[260, 260, 320, 370], [200, 200, 300, 340]]);
  // 夜の 30 分表の列（【平日・週末】）が読めない店は、夜が抜けるので読まない
  assert.equal(read('be-0853', outside).reason, 'unreadable');
  const swap = (from, to) => {
    const shop = shopOf('be-0707', outside);
    for (const section of shop.sections) section.note = section.note.replace(from, to);
    return reasonOf(convert(shop));
  };
  assert.equal(swap('おひとり様でのご利用の場合', 'おひとり様・二名様でのご利用の場合'), 'unreadable');
  assert.equal(swap('+450円となります', '+450円となります（2名様も同じ）'), 'unreadable');
  assert.equal(swap('+450円となります', '入室時に+450円となります'), 'unreadable');
});

// ---- 日付つきの表の広い読み方（readDatedTablesWide）と合わせたときの優先 ----

const WIDE = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/dated_wide_20261224.json', import.meta.url), 'utf8')).shops;

test('日付つきの表で一部の日だけ金額を読めた店は、問い合わせの告知があっても priced。読めた日が過ぎた後も contact_only・数字なしの印・closed にしない', () => {
  // 店の告知を、問い合わせと書いた告知だけに替え、表は期間の前から同じ（content_at）とした写しも含める
  const variants = (shop) => [shop, { ...shop, notice: `${shop.notice}\n${ASK}` }, { ...shop, notice: ASK, price_notes: [], content_at: noonOf('2026-12-01') }];
  let priced = 0;
  for (const [id, shop] of Object.entries(WIDE)) {
    for (const source of variants(shop)) {
      for (const day of ['2026-12-22', '2026-12-24', '2026-12-28', '2027-01-03', '2027-01-04', '2027-01-12']) {
        const row = convert({ ...source, checked_at: noonOf(day) });
        if (row.status === 'priced') priced += 1;
        assert.ok(!['contact_only', 'closed'].includes(row.reason) && !marked(row), `${id} ${day}: ${row.reason} ${row.detail}`);
      }
    }
    const asked = convert({ ...shop, notice: `${shop.notice}\n${ASK}` });
    if (convert(shop).status === 'priced' && !['be-0408', 'be-0865'].includes(id)) assert.equal(asked.status, 'priced', id); // be-0408 は期間が 2 つになると、どの期間の表か決められない。be-0865 は足した期間が表の日の途中から始まる
  }
  assert.ok(priced > 0);
});

test('1 名様の注記を外して読んだ店は、日付つきの表に 1 名様の行があっても 1 名様を "?" のままにする', () => {
  const shop = shopOf('be-0707', { checked_at: noonOf('2027-02-10'), content_at: noonOf('2027-02-10') });
  // 「12/26以降…シニア割・学生限定の放課後パックはお休み」は、その日から先の金額を決められない文なので、この試験では外す
  assert.ok(convert(shop).schedule.regular.periods.every((period) => period.table === '?'));
  shop.notice = shop.notice.split('\n').filter((line) => !/放課後パック/.test(line)).join('\n');
  shop.price_notes = shop.price_notes.filter((line) => !/放課後パック/.test(line));
  const slot = shop.sections.find((section) => /30分/.test(`${section.heading}${section.time}${section.title}`.normalize('NFKC')));
  const member = slot.rows.find((line) => /会員/.test(line[0]));
  shop.sections.push({ ...slot, note: '', header: ['', '2/20~2/22'], rows: [['会員', member[1]], ['ひとりカラオケ(会員の場合)', '990円']] });
  const row = convert(shop);
  assert.equal(row.status, 'priced');
  assert.ok(row.schedule.regular.periods.some((period) => period.from === '2027-02-20' && Number.isInteger(period.table)), '日付つきの表は 2 名以上に使う');
  assert.ok([row.schedule.solo.base, ...row.schedule.solo.periods.map((period) => period.table)].every((table) => table === '?'));
  assert.equal(JSON.stringify(row.tables).includes('990'), false);
});
