// ビッグエコーの日付つきの表を使う前の、店ページの文の確認（scripts/v3/bigecho/sentences.mjs と、bigecho.mjs の watchSentences）。
// 固定の見本だけを読む。実行: node --test tests/v3_bigecho_r.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import { ABSENCE_MARK } from '../scripts/v3/bigecho/absence.mjs';
import { datedOther, hoursSentence, namedDays, sentenceKind } from '../scripts/v3/bigecho/sentences.mjs';

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/v3/bigecho/${name}`, import.meta.url), 'utf8')).shops;
const SHOPS = { ...load('absence_20261222.json'), ...load('dated_wide_20261224.json'), ...load('sentences_20261224.json') };
const TODAY = '2026-12-24';
const noonOf = (date) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 3) / 1000;
const convert = (shop) => {
  const row = V.convertShop('be-test', shop, { today: TODAY, precedence: L.DEFAULT_PRECEDENCE });
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str', precedence: L.DEFAULT_PRECEDENCE }), []);
  return row;
};
const shopOf = (id, extra = {}) => ({ ...structuredClone(SHOPS[id]), ...extra });
// その日の 30 分の金額（無い・"?" なら null）
const priceOn = (row, date) => {
  if (row.status !== 'priced') return null;
  const { table } = V.tableFor(row.schedule.regular, date);
  if (!Number.isInteger(table)) return null;
  const text = JSON.stringify(row.tables[table].plans.filter((plan) => plan.kind === 'unit').map((plan) => plan.rows.map((line) => line.prices)));
  return /\d/.test(text) ? text : null;
};
const isSlot = (section) => /30分/.test(`${section.heading} ${section.time} ${section.title}`.normalize('NFKC'));
const withNotice = (id, text) => shopOf(id, { notice: `${SHOPS[id].notice}\n${text}` });
const withNote = (id, text) => {
  const shop = shopOf(id);
  for (const section of shop.sections) if (isSlot(section)) section.note = `${section.note} ※${text}`;
  return shop;
};
// 12/31・1/1・12/25 などに金額のある見本。be-1375 は従来の読み方（readDatedTables）、ほかは広い読み方
const DATED = ['be-1375', 'be-1142', 'be-1161', 'be-1474'];

test('見本の 4 店は、何も足さなければ 12/31 に金額がある（下の試験の前提）', () => {
  for (const id of DATED) assert.ok(priceOn(convert(shopOf(id)), '2026-12-31'), id);
});

test('料金や日を変えると言う知らない文は、お知らせに書いても注記に書いても、当たる日の金額を出さない', () => {
  const texts = [
    // 日付のある文
    ['12/31(木)~1/3(日)は特別料金となり、記載の料金とは異なります', '2026-12-31'], ['12/29より料金改定いたします', '2026-12-31'],
    ['12/31はクーポン不可、通常の1.2倍となります', '2026-12-31'], ['12/31はフリータイム中止、室料は30分100円増し', '2026-12-31'],
    ['12/31はコース以外プラス100円', '2026-12-31'], ['12/31(木)\n30分料金 +100円', '2026-12-31'], ['30分料金 +100円\n12/31(木)', '2026-12-31'],
    ['12/31は店舗までお問い合わせください', '2026-12-31'], ['12/31は30分500円均一', '2026-12-31'], ['12/31は特別料金となります', '2026-12-31'],
    ['12.31は別料金', '2026-12-31'], ['12/28以降は料金が変わります', '2026-12-31'], ['新料金は12/31から', '2026-12-31'],
    // 日付の名前・時期の語だけの文
    ['大晦日・元旦は別料金となります', '2026-12-31'], ['大晦日は30分+100円となります', '2026-12-31'], ['お正月は料金が異なります', '2026-12-31'],
    ['年末年始は上記料金に100円プラスとなります', '2026-12-31'], ['年末は50円引き', '2026-12-31'], ['カウントダウン営業日は特別料金です', '2026-12-31'],
    ['上記は平日の料金です。土日は店舗まで', '2026-12-31'], ['年越しは別料金', '2026-12-31'], ['31日は別料金', '2026-12-31'], ['十二月三十一日は別料金', '2026-12-31'],
    // 終わりの日を言う文（止める向き: その日より後）
    ['表示の料金は12/30までです', '2026-12-31'], ['上記料金は12/30で終了します', '2026-12-31'],
    // 休みの日
    ['12/31は休業いたします', '2026-12-31'], ['12/31は営業いたしません', '2026-12-31'], ['12/31 休み', '2026-12-31'], ['12/31~1/3 休み', '2026-12-31'],
    // 料金の語の一覧に無い言い方
    ['12/31はスペシャルプライス', '2026-12-31'], ['【12/31】サービス料10%', '2026-12-31'], ['12/31はフリータイムのみのご案内となります', '2026-12-31'],
    ['12/31はカウントダウンプランのみのご案内です', '2026-12-31'], ['12/31は最低2時間からのご利用となります', '2026-12-31'],
    ['※12/31を除く', '2026-12-31'], ['12/31は対象外です', '2026-12-31'], ['12/31は様子を見て決めます', '2026-12-31'],
    // 表の金額が通常期のものだと言う文
    ['上記に記載の料金は、通常期の料金です', '2026-12-31'], ['掲載の料金は通常料金となります', '2026-12-31'],
  ];
  for (const id of DATED) {
    for (const [text, date] of texts) {
      for (const [where, put] of [['お知らせ', withNotice], ['注記', withNote]]) {
        assert.equal(priceOn(convert(put(id, text)), date), null, `${id} ${where}: ${text}`);
      }
    }
  }
});

test('日付のある文が止めるのは、その日だけ。「(日付)まで」は、その日より後を止め、前は残す', () => {
  for (const id of DATED) {
    const plain = convert(shopOf(id));
    const one = convert(withNotice(id, '12/31は30分500円均一'));
    const until = convert(withNotice(id, '表示の料金は12/30までです'));
    let kept = 0;
    for (const date of ['2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30']) {
      assert.equal(priceOn(one, date), priceOn(plain, date), `${id} ${date}`);
      assert.equal(priceOn(until, date), priceOn(plain, date), `${id} until ${date}`);
      if (priceOn(plain, date)) kept += 1;
    }
    assert.ok(kept > 0, id);
    for (const date of ['2026-12-31', '2027-01-01', '2027-01-02']) assert.equal(priceOn(until, date), null, `${id} until ${date}`);
  }
});

test('「(日付)は週末料金となります」は、反映できない表では、その日の金額を出さない', () => {
  // be-0816・be-1375 は従来の読み方（曜日の扱いを変えられない）、be-0551・be-1161 は曜日の列が無い表、
  // be-1142 は表の見出しが別の日（12/25-12/30）だけを「土曜日料金」と書いている表（12/31 は平日の列のまま出ていた）
  for (const [id, date] of [['be-0816', '12/28'], ['be-1375', '12/31'], ['be-0551', '12/31'], ['be-1161', '12/31'], ['be-1142', '12/31']]) {
    const day = `2026-${date.replace('/', '-')}`;
    assert.ok(priceOn(convert(shopOf(id)), day), id);
    assert.equal(priceOn(convert(withNotice(id, `${date}は週末料金となります`)), day), null, id);
  }
});

test('金額を変えない文は止めない（読んでよい文を足しても行が変わらない）', () => {
  const texts = ['お一人様でのご利用の場合、料金が異なります', '小学生以下のお子様は室料無料です', '12/31も元気に営業します', '12/31は24時間営業', '12/31はコラボキャンペーン開催',
    '12/31は3時間パックはございません', '12/31は8時から営業いたします', '料金は予告なく変更になる場合がございます',
    '別途1ドリンクのご注文が必要です', '上記料金は税込価格です', 'パーティーコース 3時間2,500円'];
  for (const id of DATED) {
    const plain = convert(shopOf(id));
    for (const text of texts) {
      for (const put of [withNotice, withNote]) assert.equal(priceOn(convert(put(id, text)), '2026-12-31'), priceOn(plain, '2026-12-31'), `${id}: ${text}`);
    }
    // 注記に書くと表の読み方の側が店ごと不明にするので、お知らせだけで見る
    for (const text of ['12月は営業時間を拡大！', '12/28より福袋販売開始']) assert.equal(priceOn(convert(withNotice(id, text)), '2026-12-31'), priceOn(plain, '2026-12-31'), `${id}: ${text}`);
    // 年つきの日付で済んだ変更は、今の表に入っている
    assert.equal(priceOn(convert(withNotice(id, '2024年4月1日より税込表示に変更しました')), '2026-12-31'), priceOn(plain, '2026-12-31'), id);
  }
});

test('文の種類: 季節の料金の告知・読んでよい文・知らない文', () => {
  const D = '\u0000';
  for (const text of [`${D}の期間は年末年始料金となります`, `${D}は特別料金にてご案内いたします`, '年末年始料金のご案内', `【特別料金】${D}`]) assert.equal(sentenceKind(text), 'season', text);
  for (const text of ['会員料金です', '税込価格です', '別途1ドリンクが必要です', `年末限定コース ${D} 3,500円`]) assert.equal(sentenceKind(text), 'ok', text);
  for (const text of [`${D}は一部、特別料金でのご案内となる場合が御座います`, `${D}は特別料金となり記載の料金とは異なります`, `${D}は特別料金(上記+100円)となります`,
    '年末は料金が異なります', '30分100円増し', `${D}はコース以外プラス100円`, 'クーポン不可、割増料金となります']) assert.equal(sentenceKind(text), 'unknown', text);
  for (const text of ['駅から徒歩1分', `${D}も営業します`, '円滑なご案内のため']) assert.equal(sentenceKind(text), 'none', text);
  assert.match(namedDays('大晦日・元旦'), /12\/31.*1\/1/);
  assert.equal(namedDays('12/31(大晦日)').trim(), '12/31'); // 日付と並べた名前は 2 度数えない
});

test('be-1458: 「一部、特別料金となる場合がある・該当期間の料金は店舗へ」とある店は、特別料金と書いた表があっても確定で出さない', () => {
  const row = convert(shopOf('be-1458'));
  assert.deepEqual([row.status, row.reason], ['unknown', 'period_no_table']);
  // 店の番号ではなく文で決まる: 言い切りの告知なら読む
  const said = shopOf('be-1458', { notice: '2026/12/1(火)～2027/1/3(日)は特別料金となります。' });
  assert.equal(convert(said).status, 'priced');
});

test('閉店が早い日（be-0816 の 1/3 は 14時～23時）は、閉まっている時間の金額を "?" にし、文を notes に残す', () => {
  const row = convert(shopOf('be-0816'));
  const tableOn = (date) => row.tables[V.tableFor(row.schedule.regular, date).table];
  const table = tableOn('2027-01-03');
  const priced = (plan) => plan.rows.some((line) => line.prices.some((price) => Number.isInteger(price)));
  const bands = table.plans.filter((plan) => plan.kind === 'unit' && priced(plan)).map((plan) => table.bands[plan.band]);
  assert.ok(bands.length > 0);
  assert.ok(bands.every((band) => band.to !== 'CLOSE' && L.clockToMinutes(band.to) <= 23 * 60), JSON.stringify(bands));
  assert.ok(table.bands.some((band) => band.from === '23:00' && band.to === 'CLOSE'));
  assert.ok(row.notes.some((note) => JSON.stringify(note).includes('14時')));
  // ほかの日の夜はそのまま
  const other = tableOn('2027-01-02');
  assert.ok(other.plans.some((plan) => plan.kind === 'unit' && priced(plan) && other.bands[plan.band].to === 'CLOSE'));
});

test('営業時間の文の読み方', () => {
  const D = '\u0000';
  assert.deepEqual(hoursSentence(`${D}の営業時間は14時~23時となります`), { open: 840, close: 1380 });
  assert.deepEqual(hoursSentence(`${D}は23時閉店`), { open: null, close: 1380 });
  assert.deepEqual(hoursSentence(`${D}は翌5時閉店`), { open: null, close: 1740 });
  assert.deepEqual(hoursSentence(`${D}は休業いたします`), { closed: true });
  assert.deepEqual(hoursSentence(`${D}は時短営業です`), { unread: true });
  // 時刻だけの行・「から営業」・「営業は○時まで」（be-0537・be-0519・be-1230 の実際の書き方）
  assert.deepEqual(hoursSentence(`・${D}(元日) 12:00~23:00`), { open: 720, close: 1380 });
  assert.deepEqual(hoursSentence(`${D}は15時から営業致します`), { open: 900, close: null });
  assert.deepEqual(hoursSentence(`${D}は午後3時OPEN`), { open: 900, close: null });
  assert.deepEqual(hoursSentence(`${D}の営業は23時までとなります`), { open: null, close: 1380 });
  assert.deepEqual(hoursSentence(`${D}は夕方5時より営業します`), { unread: true });
  assert.equal(hoursSentence(`${D}は24時間営業`), null);
  // プランの休みは店の休みではない
  assert.equal(hoursSentence(`${D}以降、放課後パックはお休みと致します`), null);
  assert.equal(hoursSentence('営業時間は14時~23時となります'), null);
});

test('営業時間が短い日の書き方（時刻だけの行・「から営業」）でも、閉まっている時間の金額を出さない。長くなる日は変えない', () => {
  // 注記に書いたときは、表の読み方が先に店ごと不明にすることがある（金額は出ない）
  const pricedBands = (row, date) => {
    if (row.status !== 'priced') return [];
    const table = row.tables[V.tableFor(row.schedule.regular, date).table];
    return table.plans.filter((plan) => plan.kind === 'unit' && plan.rows.some((line) => line.prices.some((price) => Number.isInteger(price)))).map((plan) => table.bands[plan.band]);
  };
  for (const put of [withNotice, withNote]) {
    for (const text of ['12/31 10:00~20:00', '年末年始の営業時間\n12/31 10:00~20:00', '12/31は20時まで', '12/31の営業は20時までとなります']) {
      const bands = pricedBands(convert(put('be-1142', text)), '2026-12-31');
      if (put === withNotice) assert.ok(bands.length > 0, text);
      assert.ok(bands.every((band) => band.to !== 'CLOSE' && L.clockToMinutes(band.to) <= 20 * 60), `${text} ${JSON.stringify(bands)}`);
    }
    for (const text of ['12/31は15時から営業致します', '12/31は15時OPEN', '12/31は午後3時から営業致します']) {
      const bands = pricedBands(convert(put('be-1142', text)), '2026-12-31');
      if (put === withNotice) assert.ok(bands.length > 0, text);
      assert.ok(bands.every((band) => band.from !== 'OPEN' && L.clockToMinutes(band.from) >= 15 * 60), `${text} ${JSON.stringify(bands)}`);
    }
    // もとの営業時間より長い日は、そのまま
    assert.equal(priceOn(convert(put('be-1142', '12/31は8時から営業いたします')), '2026-12-31'), priceOn(convert(shopOf('be-1142')), '2026-12-31'));
  }
});

test('料金の語の無い日付つきの文: 催し・プラン・24 時間営業だけを通し、残りは知らない文', () => {
  const D = '\u0000';
  for (const text of [`${D}よりキッズルームが新登場`, `${D}の期間は3時間パックはございません`, `${D}は24時間営業を実施致します`, `期間${D}`, `金・土・祝前日・${D}24時間営業`]) assert.equal(datedOther(text), 'ok', text);
  for (const text of [`${D}を除く`, `${D}はサービス料10%`, `${D}はフリータイムのみのご案内`]) assert.equal(datedOther(text), 'stop', text);
  for (const text of [`${D}はご相談ください`, `${D}は様子を見て決めます`]) assert.equal(datedOther(text), 'unknown', text);
});

test('営業時間の文は、全部の語を読めたときだけ使い、残れば「読めない」にする', () => {
  const read = (text) => hoursSentence(text.replaceAll('D', '\u0000'));
  const cases = [
    // 閉店の語・「~」が前にある時刻は閉店。開店と読まない
    ['D 閉店 20:00', { open: null, close: 1200 }], ['D CLOSE 20:00'.replace('CLOSE', 'クローズ'), { open: null, close: 1200 }], ['Dの営業時間は~20:00', { open: null, close: 1200 }],
    ['Dの営業時間は午前10:00~午後8:00', { open: 600, close: 1200 }], ['D 11:00開店/18:00閉店', { open: 660, close: 1080 }], ['Dは15時開店、20時閉店', { open: 900, close: 1200 }],
    ['Dは23時30分閉店', { open: null, close: 1410 }], ['Dは9:00~翌5:00', { open: 540, close: 1740 }], ['D~9時開店', { open: 540, close: null }],
    // 催し・工事と一緒の時刻、長くなる話と一緒の短縮は読まない
    ['Dは年末イベント開催のため20時閉店', { unread: true }], ['Dは18時閉店、Dより福袋販売開始', { unread: true }], ['D 18:00~20:00 設備点検の為、営業停止', { unread: true }],
    ['営業時間を短縮し20時閉店、Dは延長します', { unread: true }], ['D ~20:00', { unread: true }],
    // 営業を止める・縮める話を「(日付)まで営業」と読まない。時刻が残れば、催し・プランの語があっても読めない文
    ['Dまで営業を停止します', { unread: true }], ['Dは営業を自粛いたします', { unread: true }], ['Dまで営業いたします', { until: true }], ['Dをもって年内の営業を終了いたします', { until: true }],
    ['年内最終営業日はDです', { until: true }], ['Dは20時まで、フリータイムなし', { unread: true }], ['Dは混雑が予想されるため20時までとなります', { unread: true }], ['Dは最終入店20時', { unread: true }], ['Dは夜8時まで', { unread: true }],
    ['Dまで13時~22時までご案内可能です', { unread: true }], ['D 10:00–20:00', { open: 600, close: 1200 }], ['Dは営業時間を延長、Dは20時まで営業', { open: null, close: 1200, loose: true, everyDay: false }],
    // 2 日分の時刻は、いちばん短い組（遅い開店・早い閉店）
    ['D 10:00~20:00、D 11:00~18:00', { open: 660, close: 1080, loose: true, everyDay: false }], ['日曜日、Dは翌5時閉店となります', { open: null, close: 1740, loose: true, everyDay: true }],
    ['年内はDまでの営業となります', { until: true }],
    // 営業時間の話ではない
    ['Dも休みなく営業します', null], ['Dはカウントダウンイベント 22時スタート', null], ['Dはパーティーコースの受付は18時まで', null],
  ];
  for (const [text, want] of cases) assert.deepEqual(read(text), want, text);
  assert.deepEqual(hoursSentence('\u0000 OPEN 朝9時/CLOSE 翌2時'), { open: 540, close: 1560 });
  assert.deepEqual(hoursSentence('\u0000 営業時間 AM10:00~PM8:00'), { open: 600, close: 1200 });
});

test('部屋に入れない話・別の年の曜日の文では金額を出さず、済んだ話・ふつうの知らせでは止めない', () => {
  for (const id of DATED) {
    const plain = priceOn(convert(shopOf(id)), '2026-12-31');
    for (const text of ['12/31はフリータイムのみ', '12/31は3時間パックのみ', '12/31はプラン限定営業', '12/31はイベント開催の為、一般のお客様はご利用いただけません', '12/31はイベント開催 チケット制',
      '12/31まで営業を停止します', '12/30をもって年内の営業を終了いたします', '年内の営業は12/30までとなります', '12/31は導入工事の為、入場できません', '12/31は混雑の為、ご予約の方限定',
      '12/31はコースご利用のお客様限定', '12/31はカウントダウンパーティー開催!完全予約制', '【12/31】\n休業', '12/31はイベント開催のため20時まで', '12/31 18:00~20:00 設備点検の為、営業停止', '年内は12/30までの営業となります', '表示の料金は12/30(火)までです', '表の料金は通常料金です']) {
      assert.equal(priceOn(convert(withNotice(id, text)), '2026-12-31'), null, `${id} ${text}`);
    }
    // 12/30 は 2026 年は水曜。火曜は別の年なので、前の日の金額も出さない
    assert.equal(priceOn(convert(withNotice(id, '表示の料金は12/30(火)までです')), '2026-12-28'), null, id);
    for (const text of ['2025年9月1日にリニューアルオープン', '9/1より持ち込みが可能になりました', '【お年玉チケット】12/31配布', '12月は混雑が予想されます', '12/31も休みなく営業します', '12/1~9時open']) {
      assert.equal(priceOn(convert(withNotice(id, text)), '2026-12-31'), plain, `${id} ${text}`);
    }
  }
  // 通常の表の店: 「三が日」の全部の日が告知の期間に入っていれば、店ごとは止めない。31(木)・12-31 の書き方は止める
  const later = (text) => convert(shopOf('be-0701', { notice: `${SHOPS['be-0701'].notice}\n${text}`, checked_at: noonOf('2027-01-20'), content_at: noonOf('2027-01-20') }));
  assert.equal(later('三が日は料金が異なります').status, 'priced');
  // 「三が日と成人の日」は、期間の外の成人の日（2027-01-11）の話もある
  assert.equal(priceOn(later('三が日と成人の日は料金が異なります'), '2027-01-11'), null);
  // 時刻が日付から離れた書き方でも、閉店後の金額を出さない
  for (const text of ['【12/31】\n20時閉店', '12/31:10:00~20:00', '12/31はイベント開催!20時閉店']) {
    for (const id of DATED) assert.notDeepEqual(priceOn(convert(withNotice(id, text)), '2026-12-31'), priceOn(convert(shopOf(id)), '2026-12-31'), `${id} ${text}`);
  }
  for (const text of ['31(木)は料金が異なります', '12-31は料金が異なります']) assert.equal(priceOn(convert(withNotice('be-1116', text)), '2026-12-31'), null, text);
});

test('部屋の種類の追加料金の文を notes に残す（通常の部屋の金額だけを出すため）', () => {
  const shop = withNote('be-1474', 'ラグジュアリールームは30分+50円となります');
  const row = convert(shop);
  assert.ok(priceOn(row, '2026-12-31'));
  assert.ok(row.notes.some((note) => JSON.stringify(note).includes('ラグジュアリールームは30分+50円')));
});

test('通常の表を使う店（be-1116）も、日付のある知らない文の日と、日を指す言い方の知らない文では金額を出さない', () => {
  const plain = convert(shopOf('be-1116'));
  assert.ok(priceOn(plain, '2026-12-31'));
  for (const text of ['12/31は通常の1.2倍となります', '12/31は休業いたします', '12/31は店舗までお問い合わせください', '元旦のみ30分500円']) {
    const row = convert(withNotice('be-1116', text));
    const date = text.startsWith('元旦') ? '2027-01-01' : '2026-12-31';
    assert.equal(priceOn(row, date), null, text);
    assert.equal(priceOn(row, '2026-12-28'), priceOn(plain, '2026-12-28'), text);
    assert.equal(priceOn(row, '2027-01-05'), priceOn(plain, '2027-01-05'), text);
  }
  for (const text of ['年越しは別料金', '三が日は割増', '31日は別料金']) assert.equal(priceOn(convert(withNotice('be-1116', text)), '2026-12-31'), null, text);
  // 同じ段落の別の日付（5/7 の改定）を借りて「告知が処理した文」とみなさない
  for (const text of ['三が日は料金が異なります', '年明けは料金が変わります', '31日は料金が異なります', '11日は料金が異なります']) {
    for (const date of ['2026-12-31', '2027-01-02']) assert.equal(priceOn(convert(withNotice('be-1116', text)), date), null, `${text} ${date}`);
  }
  // 通常の表を使う店では、催しの知らせ・もとより長い営業時間では止めない
  for (const text of ['12/31は8時から営業いたします', '12/31はコラボキャンペーン開催']) {
    assert.equal(priceOn(convert(withNotice('be-1116', text)), '2026-12-31'), priceOn(plain, '2026-12-31'), text);
  }
  for (const text of ['12/31は対象外です', '12/31は様子を見て決めます']) assert.equal(priceOn(convert(withNotice('be-1116', text)), '2026-12-31'), null, text);
  // 始まりだけの文は、その日から先を全部不明にする
  const later = convert(withNotice('be-1116', '12/29より30分100円増しとなります'));
  assert.ok(priceOn(later, '2026-12-28'));
  for (const date of ['2026-12-29', '2027-03-01', '2028-06-01']) assert.equal(priceOn(later, date), null, date);
});

test('「12/1(火)～翌年1月/7(木)」の終わりを読む（be-0701 は期間の中なので、日付の無い表を通常の表にしない）', () => {
  assert.equal(V.yearSlashDates('12/1(火)～翌年1月/7(木)の期間'), '12/1(火)～1/7(木)の期間');
  assert.equal(V.yearSlashDates('12/1~翌年1/7'), '12/1~1/7');
  const row = convert(shopOf('be-0701'));
  assert.deepEqual([row.status, row.reason], ['unknown', 'period_no_table']);
  assert.equal(row.notices[0].to, '2027-01-07');
  assert.equal(convert(shopOf('be-1085')).notices[0].to, '2027-01-07');
  // 期間が過ぎてから確かめれば、通常の表に戻る
  assert.equal(convert(shopOf('be-0701', { checked_at: noonOf('2027-01-20'), content_at: noonOf('2027-01-20') })).status, 'priced');
});

test('料金の見出しだけが残る店は「公式に数字なし」と言わない（取得が 1 列だけの表と画像を記録しないため）', () => {
  assert.deepEqual([convert(shopOf('be-0755')).reason, String(convert(shopOf('be-0755')).detail).startsWith(ABSENCE_MARK)], ['period_no_table', false]);
  for (const text of ['30分単位料金表', 'お一人様通常30分室料(税込み価格)', 'フリータイム・パック室料(税込)', '30分料金', 'お得なパーティーコース', '【大人気】お得なパーティーコース', '平日 土日祝', 'MENU']) {
    const row = convert(shopOf('be-0321', { price_notes: [text] }));
    assert.equal(row.reason, 'period_no_table', text);
    assert.equal(String(row.detail).startsWith(ABSENCE_MARK), false, text);
  }
  // 見出しが無ければ、今までどおり問い合わせの店
  assert.equal(convert(shopOf('be-0321')).reason, 'contact_only');
});

test('数字や案内先かもしれない言い方があれば「公式に数字なし」と言わない', () => {
  for (const text of ['30分80', '30分、五〇〇', 'ワンコインで歌える', 'プライスリスト', 'メニューを見る', 'コチラ']) {
    const row = convert(withNotice('be-0823', text));
    assert.equal(String(row.detail).startsWith(ABSENCE_MARK), false, text);
    assert.notEqual(convert(withNotice('be-0321', text)).reason, 'contact_only', text);
  }
});

test('金額のある日が過ぎた店（be-0988）も行の理由は変えない（台帳が今日の日付で数え分ける。tests/test_price_ledger.py）', () => {
  const row = convert(shopOf('be-0988'));
  assert.equal(row.status, 'priced');
  assert.equal(priceOn(row, TODAY), null);
});
