// まねきねこ: PDF の名前だけに「2026年末年始料金」とあり、中身に日付も「年末年始」も無い表を、期限の無い通常の料金として出さない
// （scripts/v3/maneki/pdf-name.mjs）。公式には行かない。見本は tests/fixtures/v3/maneki/ の実データの写し。
// 実行: node --test tests/v3_maneki_au.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertManekiV3, convertShop } from '../scripts/v3/maneki.mjs';
import { limitedName, pdfName } from '../scripts/v3/maneki/pdf-name.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`./fixtures/v3/maneki/${name}.json`, import.meta.url), 'utf8'));
const { shops } = read('shops-au-20261224');
const IDS = ['mn-iizuka-store', 'mn-sakuranamiki-store'];
const url = (name) => `https://example.invalid/wp-content/uploads/2026/12/${encodeURIComponent(name)}`;
// 2 ページ目の画像が「全店で共通の案内」と数えられるようになった日の読み方（いまは image_only で止まっているだけ）
const convert = (id, edit = () => {}, seasonal = true) => {
  const shop = structuredClone(shops[id]);
  edit(shop);
  const row = convertShop(id, shop, { today: '2027-01-14', readDate: '2027-01-14', looks: new Set(shop.pages.map((page) => page.look)), seasonal });
  assert.deepEqual(validateRow(row, { name: 'maneki', idType: 'str' }), []);
  return row;
};
const refused = (row, message) => assert.deepEqual([row.status, row.reason], ['unknown', 'period_undatable'], message);

test('PDF の名前が年末年始料金の店は、画像のページが読めるようになっても通常の料金として出さない', () => {
  for (const id of IDS) {
    const row = convert(id);
    refused(row, id);
    assert.match(row.detail, /^pdf-name 年末 .*2026年末年始料金/);
    // 中身は通常の表と同じひな形なので、名前が通常の表なら読める（この決まりが止めているのは名前だけ）
    const plain = convert(id, (shop) => { shop.pdf = url('【飯塚店】フロント_おまねきWeb料金表フォーマット_20260901.pdf'); }, false); // 季節の時期の決まり（v3_maneki_s.test.mjs）は外して見る
    assert.deepEqual([plain.status, plain.schedule.regular.base], ['priced', 0], id);
  }
});

test('取り直した日が進んで画像が共通の案内と数えられても、年末年始の金額を出さない（全店の変換）', () => {
  // 同じ画像のページを 40 店に置き、読んだ日を進める
  for (const day of ['2026-12-28', '2026-12-31', '2027-01-11', '2027-02-20']) {
    const at = Date.parse(`${day}T12:00:00+09:00`) / 1000;
    const many = {};
    for (const id of IDS) for (let n = 0; n < 40; n += 1) many[n ? id.replace('-store', `-${n}-store`) : id] = { ...structuredClone(shops[id]), checked_at: at };
    const rows = new Map(convertManekiV3({ updated_at: at, shops: many }, { today: day }).map((row) => [row.id, row]));
    for (const id of IDS) assert.equal(rows.get(id).status, 'unknown', `${day} ${id} ${rows.get(id).detail}`);
    if (day >= '2026-12-31') for (const id of IDS) refused(rows.get(id), `${day} ${id}`);
  }
});

test('時期を限る名前・読めない名前の期限の無い表は使わない', () => {
  for (const name of ['【飯塚店】年末年始料金.pdf', '飯塚店年末料金.pdf', '飯塚店_正月.pdf', '特別料金表.pdf', '【飯塚店】特別期間.pdf', 'お盆料金.pdf', 'GW料金表.pdf', '冬季料金.pdf',
    '春休み料金.pdf', '【飯塚店】WEB料金表12月_.pdf', '料金表2027年1月.pdf', '【飯塚店】料金表（12月18日～1月11日）.pdf', '12.28-1.4料金.pdf', '料金表3月21日〜4月5日.pdf',
    '【飯塚店】12月18日～料金.pdf', '料金表1月11日まで.pdf', '期間限定料金.pdf', 'カレンダー変更後料金.pdf', '繁忙日料金.pdf', '年 末 年 始.pdf', 'ＧＷ料金.pdf']) {
    refused(convert('mn-iizuka-store', (shop) => { shop.pdf = url(name); }), name);
  }
  for (const pdf of ['https://example.invalid/%E3%80.pdf', '', null, 5, 'https://example.invalid/a/']) {
    refused(convert('mn-iizuka-store', (shop) => { shop.pdf = pdf; }), String(pdf));
  }
});

test('これまでの通常の料金の PDF の名前は止めない（始まりの日・版の番号・店名に時期の字がある店）', () => {
  for (const name of ['【飯塚店】フロント_おまねきWeb料金表フォーマット_20260901.pdf', '534-14.pdf', 'ライオン通り-1218.pdf', '【565】料金表10月1日変更).pdf', '【千葉駅前店】料金表9月1日変更)PDF.pdf',
    '【岐阜北方店】フロント_おまねきWeb料金表フォーマット9月24日から.pdf', '【石巻元倉店】フロント_おまねきWeb料金表フォーマット9月19日以降.pdf', '【東刈谷店】変更後料金表(10月1日~-1.pdf', '小林-16日~.pdf',
    '【山形駅前店店】10月1日木~.pdf', '【苫小牧春日店】フロント_おまねきWeb料金表フォーマット_20260826北海道・新潟・甲信-1.pdf', '【秋田駅前店】-1.pdf', '日南-新料金表.pdf', '末広町店-20270112.pdf',
    '【飯塚店】2027年1月12日通常料金表.pdf', '207-10月1日変更.pdf', 'merged_123.pdf']) {
    assert.equal(limitedName(pdfName(url(name)).replace(/\s+/g, '')), null, name);
  }
});

test('文に「年末年始」とだけ書いてある期限の無い表も使わない', () => {
  refused(convert('mn-iizuka-store', (shop) => {
    shop.pdf = url('【飯塚店】WEB料金表.pdf');
    shop.notices.push({ page: 1, text: '年末年始料金' });
  }));
});

test('日付つきの表・カレンダーの店は、名前に特別料金・年末年始とあっても変えない', () => {
  let dated = 0;
  for (const file of ['shops-20261224', 'shops-20261219', 'shops-20261210']) {
    const { shops: others, today } = read(file);
    for (const [id, source] of Object.entries(others)) {
      const shop = structuredClone(source);
      delete shop.pdf;
      const before = convertShop(id, shop, { today, looks: new Set(), seasonal: false }); // 名前の決まりだけを見る
      if (before.status !== 'priced' || Object.values(before.schedule).some((part) => Number.isInteger(part?.base))) continue;
      dated += 1;
      assert.deepEqual(convertShop(id, { ...shop, pdf: url('【店】2026年末年始特別料金表カレンダー.pdf') }, { today, looks: new Set(), seasonal: false }), before, id);
    }
  }
  assert.ok(dated >= 5, `日付つきの店 ${dated}`);
});
