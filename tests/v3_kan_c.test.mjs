// カラオケ館: 終わりの日付が始めより前の告知（kan-182）と、30 分料金のタブに文字がある店（kan-75）。
// 入力は tests/fixtures/v3/kan/notice_c.json（source/ocr.json の 2 店の記録をそのまま写したもの）と、shops.json の kan-1
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop, readNotice, readOpenEndNotice, readShop } from '../scripts/v3/kan.mjs';
import { convertKanShop } from '../scripts/web/ocr.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'v3', 'kan');
const load = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const real = load('notice_c.json');
const older = load('shops.json');

const at = (date) => Date.parse(`${date}T12:00:00+09:00`) / 1000;
const copy = (id) => structuredClone(real[id]);
const convert = (id, shop, today) => convertShop(id, shop, { today, now: at(today) });
// 日を進めた写し: 画像とページを date に確かめた
const seen = (shop, date) => ({ ...shop, checked_at: at(date) - 7200, verified_at: at(date) - 7200, page: { ...shop.page, checked_at: at(date) - 7200 } });
const reworded = (from, to) => {
  const shop = copy('kan-182');
  shop.reads = shop.reads.map((html) => {
    assert.ok(html.includes(from), from);
    return html.replaceAll(from, to);
  });
  return shop;
};

test('終わりが始めより前の告知: 直した期間を作らず、タブが問い合わせを案内していることだけを contact_only にする', () => {
  const shop = copy('kan-182');
  assert.equal(readNotice(shop.reads, '2026-12-20'), null);
  assert.deepEqual(readOpenEndNotice(shop.reads), { writtenFrom: '2026-11-29', writtenTo: '2026-01-11', stop: '2027-01-11' });
  const { row, reason } = convert('kan-182', shop, '2026-12-24');
  assert.equal(reason, 'notice-open-end');
  assert.deepEqual(row, { id: 'kan-182', status: 'unknown', reason: 'contact_only',
    detail: '公式の店ページの 30 分料金のタブ（画像 番号 1）の告知: 2026-11-29 から（終わりの表記 2026-01-11 は始めより前で、期間の終わりは不明）の料金は店舗に直接お問い合わせ（2 回の読み取りが一致。確かめた日 2026-12-20）' });
  assert.deepEqual(validateRow(row, { name: 'kan', idType: 'str' }), []);
});

test('終わりが始めより前の告知: 始まる前は period_no_table、書かれた終わりの月日を過ぎた・確かめてから 14 日を過ぎたら notice_unclear', () => {
  const on = (date, today = date) => convert('kan-182', seen(copy('kan-182'), date), today);
  assert.deepEqual([on('2026-11-28').row.reason, on('2026-11-28').reason], ['period_no_table', 'notice-before']);
  assert.equal(on('2026-11-29').row.reason, 'contact_only');
  assert.equal(on('2027-01-12').row.reason, 'contact_only');
  assert.deepEqual([on('2027-01-13').row.reason, on('2027-01-13').reason], ['notice_unclear', 'notice-ended']);
  assert.deepEqual([on('2027-01-10', '2027-01-13').row.reason, on('2027-01-10', '2027-01-13').reason], ['notice_unclear', 'notice-ended']);
  assert.deepEqual([on('2027-12-01').row.reason, on('2027-12-01').reason], ['notice_unclear', 'notice-ended']);
  const stale = convert('kan-182', { ...copy('kan-182'), page: { checked_at: at('2027-01-05'), tabs: [1, 4, 7] } }, '2027-01-05');
  assert.deepEqual([stale.row.reason, stale.reason], ['notice_unclear', 'notice-stale']);
  for (const date of ['2026-11-28', '2026-12-24', '2027-01-13']) assert.equal(on(date).row.tables, undefined);
});

test('終わりが始めより前の告知: 年が 2 つとも 1 年後なら、始まる前とも公式に数字なしとも言わない', () => {
  const shop = reworded('2026年', '2027年');
  assert.deepEqual(readOpenEndNotice(shop.reads), { writtenFrom: '2027-11-29', writtenTo: '2027-01-11', stop: '2028-01-11' });
  const read = shop.checked_at;
  // 画像を読んだのは 2026-12-20。確かめ直した日が進んでも（翌年の 11/29 を過ぎても）読まない
  for (const date of ['2026-12-24', '2027-01-05', '2027-06-01', '2027-10-15', '2027-12-05', '2028-01-20']) {
    const { row, reason } = convert('kan-182', { ...seen(shop, date), checked_at: read }, date);
    assert.deepEqual([row.status, row.reason, reason, row.tables], ['unknown', 'notice_unclear', 'tab-unread', undefined], date);
  }
  // 60 日より先かどうかは、画像を読んだ日で決める（11/29 の 60 日前は 9/30）
  assert.equal(convert('kan-182', seen(copy('kan-182'), '2026-09-30'), '2026-09-30').reason, 'notice-before');
  assert.equal(convert('kan-182', seen(copy('kan-182'), '2026-09-29'), '2026-09-29').reason, 'tab-unread');
  // 画像を読んだ日の記録が無ければ読まない
  const undated = copy('kan-182');
  delete undated.checked_at;
  assert.equal(convert('kan-182', undated, '2026-12-24').reason, 'tab-unread');
  // 年が 2 つとも 1 年前なら、古い告知かもしれない
  const past = convert('kan-182', reworded('2026年', '2025年'), '2026-12-24');
  assert.deepEqual([past.row.reason, past.reason], ['notice_unclear', 'notice-ended']);
});

test('ほかの逆順・文の足し引き・表は、公式に数字なしと読まない', () => {
  const variants = {
    'ほかの文': reworded('お問い合わせください。</p>', 'お問い合わせください。会員は30分¥100。</p>'),
    '前の文': reworded('<h1>2026年11月29日', '<h1>一部の部屋は2026年11月29日'),
    '終わりが 1 月でない': reworded('2026年1月11日', '2026年10月11日'),
    '始めが 11・12 月でない': reworded('2026年11月29日', '2026年3月29日'),
    '年が 2 つ違う': reworded('2026年1月11日', '2025年1月11日'),
    '暦に無い日': reworded('2026年1月11日', '2026年1月32日'),
    '表がある': reworded('</p></div>', '</p></div><div data-label="Table"><table></table></div>'),
  };
  for (const [name, shop] of Object.entries(variants)) {
    assert.equal(readOpenEndNotice(shop.reads), null, name);
    const { row } = convert('kan-182', shop, '2026-12-24');
    // 表がある読み取りは、表の読み方の理由（unreadable）になる。どれも数字なしの不明で、公式に数字なしとは言わない
    assert.deepEqual([row.status, row.reason, row.tables], ['unknown', name === '表がある' ? 'unreadable' : 'notice_unclear', undefined], name);
  }
  // 終わりが始めより後の告知は、今までの読み方（readNotice）だけが読む
  assert.equal(readOpenEndNotice(reworded('2026年1月11日', '2027年1月11日').reads), null);
  assert.equal(readOpenEndNotice(reworded('2026年1月11日', '1月11日').reads), null);
  // 2 回の読み取りの日付が違う
  const differ = copy('kan-182');
  differ.reads[1] = differ.reads[1].replace('2026年1月11日', '2026年1月10日');
  assert.equal(readOpenEndNotice(differ.reads), null);
  assert.equal(readOpenEndNotice([copy('kan-182').reads[0]]), null);
  // タブが別の画像を見せていれば、読み取った告知は使わない
  const other = copy('kan-182');
  other.page.tabs = [2, 4, 7];
  assert.equal(convert('kan-182', other, '2026-12-24').row.reason, 'notice_unclear');
});

test('30 分料金のタブに文字がある店は、読み取った通常の表があっても金額を出さない（どの画像を見せているかの記録が無い）', () => {
  const shop = copy('kan-75');
  assert.equal(shop.page.tabs, undefined);
  assert.match(shop.page.error, /FirstClassのご利用は上記料金に/);
  assert.ok(shop.reads.some((html) => /<table/.test(html)));
  for (const date of ['2026-12-24', '2027-01-15']) {
    const { row } = convert('kan-75', seen(shop, date), date);
    assert.deepEqual([row.status, row.reason, row.tables], ['unknown', 'unreadable', undefined], date);
  }
});

test('30 分料金のタブの文が確かめた文だけの店（2026-12-29 の kan-76・114）: 番号 0 の表なら金額と文を出し、ひとりカラオケの文があれば 1 名様だけ不明', () => {
  const plain = '★FirstClassのご利用は上記料金に会員+110円、一般+146円となります。(VIP会員は追加料金無し)※下記に該当するプランの最大割引は会員様料金までとさせていただいております。(FirstClass・フリータイム・パック料金・学生料金)◎学生料金で入室されるお客様は、学生証もしくは学生として証明できる物のご提示をお願いいたします。★混雑時はご利用を制限、またはご利用をお断りさせていただく場合がございます。';
  const solo = '★FirstClassのご利用は上記料金に会員+110円、一般+146円となります。(VIP会員は追加料金無し)※下記に該当するプランの最大割引は会員様料金までとさせていただいております。(FirstClass・フリータイム・パック料金・学生料金)★ひとりカラオケ(9:00~18:00)のご利用は上記料金+50円(税込55円)となります。◎学生料金で入室されるお客様は、学生証もしくは学生として証明できる物のご提示をお願いいたします。◎シニア料金は60歳以上となります。';
  const base = { ...older['kan-1'], url: 'https://karaokekan.net/shop2price/image/1/0', key: 'k', latest_key: 'k', checked_at: at('2027-01-15') - 7200, verified_at: at('2027-01-15') - 7200 };
  const shop = (text, tabs = [0, 4, 7]) => ({ ...base, page: { checked_at: at('2027-01-15') - 7200, tabs, ...(text === undefined ? {} : { text }) } });
  const now = at('2027-01-15');
  const bare = convert('kan-1', shop(), '2027-01-15').row;
  const row = convert('kan-1', shop(plain), '2027-01-15').row;
  assert.deepEqual(row.notices.map((notice) => notice.text.slice(0, 11)), ['★FirstClass']);
  assert.deepEqual(row.notes.slice((bare.notes ?? []).length).map((text) => text.slice(0, 4)), ['※下記に', '◎学生料', '★混雑時']);
  assert.deepEqual({ ...row, notices: undefined, notes: undefined }, { ...bare, notices: undefined, notes: undefined });
  assert.deepEqual(convertKanShop(shop(plain), { now }), convertKanShop(shop(), { now }));
  assert.ok(!convertKanShop(shop(), { now }).reason);
  const one = convert('kan-1', shop(solo), '2027-01-15').row;
  assert.equal(one.status, 'priced');
  assert.deepEqual(one.schedule.solo, { base: '?', periods: [] });
  assert.deepEqual(one.tables[one.schedule.regular.base], bare.tables[bare.schedule.regular.base]);
  assert.deepEqual(one.notices.map((notice) => notice.text.slice(0, 7)), ['★FirstC', '★ひとりカラオ']);
  assert.ok(!(one.fees ?? []).some((fee) => fee.code === 'solo_extra'));
  assert.equal(convertKanShop(shop(solo), { now }).reason, 'tab-solo');
  for (const made of [row, one]) assert.deepEqual(validateRow(made), []);
  // 知らない文・別の画像を見せているタブは、今までどおり金額を出さない
  for (const text of [`${plain}年末年始は別料金です`, `※${plain}`, '', 5]) {
    assert.equal(convert('kan-1', shop(text), '2027-01-15').row.status, 'unknown', String(text));
    assert.ok(convertKanShop(shop(text), { now }).reason);
  }
  assert.equal(convert('kan-1', shop(plain, [1, 4, 7]), '2027-01-15').row.reason, 'notice_unclear');
});

test('期間の後: タブが番号 0 に戻り、番号 0 の画像を読み直すと通常の表が戻る。読み直す前は金額を出さない', () => {
  const normal = older['kan-1'];
  const returned = { checked_at: at('2027-01-15') - 7200, tabs: [0, 4, 7] };
  // 記録の画像はまだ告知（番号 1）で、タブは番号 0
  const waiting = { ...seen(copy('kan-182'), '2027-01-15'), page: returned };
  const before = convert('kan-182', waiting, '2027-01-15').row;
  assert.deepEqual([before.status, before.reason, before.tables], ['unknown', 'notice_unclear', undefined]);
  // 読み直した記録（番号 0 の料金表）
  const reread = { ...normal, url: 'https://karaokekan.net/shop2price/image/1/0', key: 'k', latest_key: 'k',
    checked_at: at('2027-01-15') - 7200, verified_at: at('2027-01-15') - 7200, page: returned };
  const row = convert('kan-1', reread, '2027-01-15').row;
  assert.equal(row.status, 'priced');
  assert.deepEqual(row, convert('kan-1', seen({ ...reread, page: returned }, '2026-11-01'), '2026-11-01').row);
  assert.ok(!readShop(reread.reads, { today: '2027-01-15' }).reason);
});
