// ビッグエコーの日付・時刻・飲み物の条件の文の、書き方の違い（通信しない。見本は tests/fixtures の写しと、作った文）。
// 読めない書き方の文があっても、休みの日・閉店の後・使えない条件に確定の金額を残さないこと。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import { plainNotes } from '../scripts/v3/bigecho/columns.mjs';
import { evenDays } from '../scripts/v3/bigecho/sentences.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/v3/bigecho/${name}`, import.meta.url), 'utf8')).shops;
const SHOPS = { ...fixture('columns_20261224.json'), ...fixture('edges_20261224.json') };
const convert = (shop) => {
  const row = V.convertShop('be-test', shop, { today: '2026-12-24', precedence: L.DEFAULT_PRECEDENCE });
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str' }), []);
  return row;
};
// place: notice（お知らせに足す）／price（料金欄の見出しに足す）／slot（30 分表の注記に足す）／plan（パックの表の注記）
const withText = (id, text, place = 'notice') => {
  const shop = structuredClone(SHOPS[id]);
  if (place === 'notice') shop.notice = `${shop.notice ?? ''}\n${text}`;
  if (place === 'price') shop.price_notes = [...(shop.price_notes ?? []), text];
  if (place === 'slot') shop.sections.find((section) => /30分/.test(`${section.heading} ${section.time} ${section.title}`.normalize('NFKC'))).note += ` ※${text}`;
  if (place === 'plan') shop.sections.push({ heading: 'パック料金', time: '3時間パック', title: '', note: `※${text}`, header: ['', '全日'], rows: [] });
  return shop;
};
// その日に金額のある帯。金額の無い日（"?"）と店ごと不明は 'none'
const paidOn = (row, date) => {
  if (row.status !== 'priced') return 'none';
  const { table } = V.tableFor(row.schedule.regular, date);
  if (!Number.isInteger(table)) return 'none';
  const { bands, plans } = row.tables[table];
  const paid = plans.filter((plan) => plan.kind === 'unit' && plan.rows.some((one) => one.prices.some(Number.isInteger))).map((plan) => plan.band);
  return [...new Set(paid)].sort().map((band) => `${bands[band].from}-${bands[band].to}`).join(' ') || 'none';
};
const ALL_DAY = 'OPEN-18:00 18:00-CLOSE';
// 1/18(月)・1/19(火)・1/20(水)・1/21(木)
const DAYS = ['2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21'];
// 1/19 と 1/20 だけが止まり、前後の日は変わらない
const stopsBoth = (text, place) => assert.deepEqual(DAYS.map((date) => paidOn(convert(withText('be-0411', text, place)), date)), [ALL_DAY, 'none', 'none', ALL_DAY], `${place}: ${text}`);

test('見出しの「：」「/」「…」のすぐ後の日付も読む', () => {
  for (const place of ['notice', 'price', 'slot']) {
    for (const head of ['臨時休業日：', '休館日:', '休業日/', '休業日…', '特別料金：', 'CLOSE 24:00：']) stopsBoth(`${head}1/19(火)、1/20(水)`, place);
  }
  // 時刻・日付の続きの数は、日付の始まりではない
  assert.equal(V.dateLists('10:1/19').lists.length, 0);
  assert.equal(V.dateLists('2/1/19').lists.length, 0);
});

test('「と」「及び」「&」「／」などでつないだ日付は、どの日も止める（休業・特別料金・短縮）', () => {
  for (const join of ['と', '及び', 'および', '並びに', '＆', '／', 'や', ' ']) {
    for (const said of ['は休業いたします', 'は特別料金となります', 'は22時閉店']) {
      stopsBoth(`1/19(火)${join}20(水)${said}`, 'notice');
      stopsBoth(`1月19日${join}20日${said}`, 'slot');
    }
  }
  stopsBoth('休業日は1/19(火)と1/20(水)です', 'notice');
  stopsBoth('1/19と20は休業', 'notice');
  // 日付の並びではない数
  assert.equal(V.evenJoins('12/24と2時間パック'), '12/24と2時間パック');
  assert.equal(V.evenJoins('1/19(火) 1日フリータイム'), '1/19(火) 1日フリータイム');
  assert.equal(V.evenJoins('12/1から3日間'), '12/1から3日間');
});

test('続く日付だけの行は、全部を前か次の行の話として読む', () => {
  for (const place of ['notice', 'price']) {
    for (const text of ['1/19(火)\n1/20(水)\n臨時休業とさせていただきます', '・1/19(火)\n・1/20(水)\n特別料金となります', '【臨時休業】1/19(火)\n1/20(水)', '1/19(火)は休業いたします。\n1/20(水)', '【特別料金】1/19(火)\n1/20(水)']) stopsBoth(text, place);
  }
});

test('どこにもつながらない日付だけの行は、その日を使わない。催し・プランの日の一覧は止めない', () => {
  stopsBoth('1/19(火)\n1/20(水)', 'notice');
  stopsBoth('1/19(火)\n1/20(水)\n全館停電のため', 'notice');
  for (const text of ['コラボキャンペーン開催\n【対象日】\n1/19(火)\n1/20(水)', '★ 24時間営業日について★\n1/19(火)\n1/20(水)']) {
    assert.deepEqual(DAYS.map((date) => paidOn(convert(withText('be-0411', text)), date)), DAYS.map(() => ALL_DAY), text);
  }
});

test('短縮の日の行の下にある、1 字の曜日・区切りの無い曜日の並びの時刻は、店のふだんの時刻', () => {
  for (const day of ['水は', '水：', '火水：', '月火水木は', '日月火水木は']) {
    assert.equal(paidOn(convert(withText('be-0411', `12/31は短縮営業\n${day}12:00～24:00`)), '2027-01-20'), '12:00-18:00 18:00-24:00', day);
  }
  // 曜日の無い時刻は、今までどおりその日だけの話
  assert.equal(paidOn(convert(withText('be-0411', '12/31は短縮営業\n12:00～24:00')), '2027-01-20'), ALL_DAY);
});

test('30 分表でない表の注記でも、店の休み・日付のある営業時間は確かめる。プラン・受付だけの話は今までどおり', () => {
  const on = (text, date = '2027-01-19', id = 'be-0411') => paidOn(convert(withText(id, text, 'plan')), date);
  for (const text of ['1/19(火)は休業いたします', '1/19(火)は22時閉店', '1/19は休業のため利用できません', '水曜定休', '臨時休業中', '深夜営業は休止しております']) assert.equal(on(text), 'none', text);
  assert.equal(on('1/19(火)は休業いたします', '2027-01-20'), ALL_DAY);
  assert.equal(on('営業時間短縮のお知らせ\n10:00～24:00'), 'OPEN-18:00 18:00-24:00');
  for (const text of ['毎週水曜日はパックのみお休み', '受付は18時まで', '時間制限なしで18時～閉店まで上記料金でご利用頂けます', '年中無休', '1/19は24時間営業', '【受付時間】24:00～CLOSE 1/19は未実施となります']) assert.equal(on(text), ALL_DAY, text);
  assert.equal(on('12/31は18時閉店、1/1は休業', '2026-12-31', 'be-0963'), 'none');
  assert.equal(on('営業時間 12/31 9:00～18:00', '2026-12-31', 'be-0963'), 'OPEN-18:00');
});

const REFUSED = ['ドリンクバー付のみのご案内となります', 'ドリンクバー付が必須となります', '当店はドリンクバー制です', '1ドリンクでのご利用は承っておりません', 'ワンドリンクオーダー制は受付しておりません',
  '必ずドリンクバーをお付けください', 'ドリンクバー付をお選びください', 'ドリンクバー付のご案内となります', '繁忙日はドリンクバー付のご案内となります'];
test('1 ドリンクとドリンクバー付が別々の表の店でも、一方に限る文があれば使わない', () => {
  assert.equal(paidOn(convert(withText('be-0945', '')), '2027-01-20'), ALL_DAY);
  for (const text of REFUSED) for (const place of ['notice', 'slot']) assert.equal(convert(withText('be-0945', text, place)).status, 'unknown', `${place}: ${text}`);
});

test('2 つの条件がある店の飲み物の文は、読んでよい形のほかは読まない', () => {
  for (const text of REFUSED) for (const place of ['notice', 'slot']) assert.equal(convert(withText('be-1471', text, place)).status, 'unknown', `${place}: ${text}`);
  for (const text of ['別途ワンドリンクのご注文が必要となります', '別途1ドリンクオーダー制となっております', '1ドリンクオーダー制とは、室料とは別料金でお一人様一品以上のドリンクのご注文をいただく制度です', 'ドリンクバーは+580円(税込み)でご利用いただけます', 'パーティーコースは割引併用不可です']) {
    assert.equal(convert(withText('be-1471', text)).status, 'priced', text);
  }
});

test('注記から切り落とすのは「上記期間以外…お問い合わせください」だけ。ほかの指す文が後ろにあれば、文ごと載せない', () => {
  const shop = SHOPS['be-0945'];
  const notes = (note) => plainNotes({ ...shop, sections: [{ ...shop.sections[0], note }] });
  for (const tail of ['ただし上記は平日のみです。', '上記は平日限定となります。', '上記の適用は18時までです。', '但し、上記期間は対象外です。', '上記期間以外は店舗までお問い合わせください。 ただし上記は平日のみです。']) assert.deepEqual(notes(`※小学生は半額です。 ${tail}`), [], tail);
  assert.deepEqual(notes('※小学生は半額です。 上記期間以外は店舗までお問い合わせください。'), ['小学生は半額です']);
});

test('英語の時刻と休みの曜日も見落とさない', () => {
  for (const text of ['10PM CLOSE', 'CLOSE 2AM', 'AM11～PM10']) assert.equal(convert(withText('be-0411', text, 'slot')).status, 'unknown', text);
  for (const text of ['Closed on Wednesday', 'CLOSED WED']) for (const place of ['notice', 'slot']) assert.equal(convert(withText('be-0411', text, place)).status, 'unknown', text);
});

test('曜日の書き方が違っても、並びの 2 日目を落とさない', () => {
  for (const place of ['notice', 'price', 'slot', 'plan']) {
    for (const text of ['臨時休業日：1月19日（火曜日）、20日（水曜日）', '臨時休業日：1月19日（火曜日）\n1月20日（水曜日）', '臨時休業日：1/19 (火)、20 (水)', '休業日：1/19(火)、翌20日(水)', '休業日：1月19日(火)終日、20日(水)終日',
      '休業日：1月19日\n20日', '休業日：1/19火、20水', '1/19火曜日、20水曜日は休業', '1/19(火・元日)と20(水)は休業', '1/19(Tue)、20(Wed)休業']) stopsBoth(text, place);
  }
  // 日付の後でない括弧（時刻の後の曜日）は変えない
  for (const text of ['OPEN～18：00（土・日・祝日）', 'OPEN~18:00(土・日・祝日)', '12/11~12/17月〜木', '12月14日~12月20日(金曜・土曜・日曜)', '1/5より 水曜定休']) assert.equal(evenDays(text), text);
});

test('読み切れない日付が残る文は、読めた日だけを止めて済ませず、店ごと使わない', () => {
  for (const text of ['1/19・20休業', '1/19と20 休業', '1/1・2・3休業', '1/19→20は休業', '1/19 and 20は休業', '1月19日(火)と翌日は休業', '1月19日(火)は休業\n20日', '1/19・20特別料金']) {
    for (const place of ['notice', 'slot']) assert.equal(paidOn(convert(withText('be-0411', text, place)), text.includes('1/1') && !text.includes('1/19') ? '2027-01-03' : '2027-01-20'), 'none', `${place}: ${text}`);
  }
  // どの日も短くならない営業時間の文・催しの文は、日が残っていてもよい（be-0926 のお知らせ）
  for (const text of ['26日より1月3日まで全日9時開店～翌5時閉店、31日は24時間営業となります', '12/24、25日限定のイベント開催']) assert.equal(paidOn(convert(withText('be-0411', text)), '2027-01-20'), ALL_DAY, text);
});

test('プランの注記でも、店の休み・短縮を理由に言えば店の話', () => {
  for (const text of ['1/19(火)は店休日のためフリータイム実施なし', '1/19(火)は店舗休業日のため実施しません', '1/19(火)は営業時間短縮のため実施しません']) {
    assert.deepEqual(DAYS.map((date) => paidOn(convert(withText('be-0411', text, 'plan')), date)), [ALL_DAY, 'none', ALL_DAY, ALL_DAY], text);
  }
  for (const text of ['休業日除く', '休業日を除く', 'フリータイムはお休み', '混雑のためフリータイムは中止']) assert.equal(paidOn(convert(withText('be-0411', text, 'plan')), '2027-01-19'), ALL_DAY, text);
});

test('2 つの条件がある店でも、宣伝・子どもの室料・追加の金額の文では止めない', () => {
  for (const text of ['ソフトクリーム付きドリンクバー', '人気のココアなどが飲み放題に登場！', '◆2時間飲み放題パック', '保護者同伴で小中学生の室料が無料+ドリンクバー半額になります。', '+660円（税込）でドリンクバーをご利用いただけます。']) {
    assert.equal(convert(withText('be-0411', text)).status, 'priced', text);
  }
});

const dates = ['2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-26'];
const shown = (text, place = 'notice') => { const row = convert(withText('be-0411', text, place)); return row.status === 'priced' ? dates.map((date) => (paidOn(row, date) === ALL_DAY ? '○' : '×')).join('') : '不明'; };

test('休み・貸切を理由に言う文は、理由より後ろの条件・ほかの日を読み捨てない', () => {
  for (const place of ['notice', 'slot', 'plan']) {
    for (const text of ['貸切営業のため、30分料金は+100円となります', '貸切のため29日はご利用いただけません', '貸切営業のため、土日はご利用いただけません', '貸切営業につき本日のご利用はできません', '貸切営業のため料金が変更となります',
      '月末は貸切のため、一般のお客様はご利用いただけません', '1/19(火)は店休日のため、20日(水)は特別料金となります', '1/19(火)は貸切営業のため、20日(水)も貸切となります', '1/19(火)は店休日のため、翌水曜日も休業いたします',
      '1/19(火)は休館日のため休業、20日(水)は22時閉店となります', '1/19(火)は店休日のため、1/20は特別料金']) assert.equal(shown(text, place), '不明', `${place}: ${text}`);
    // 理由の日だけの話。日付が理由の後ろにあってもよい
    for (const text of ['1/19(火)は店休日のためフリータイム実施なし', '1/19(火)は店休日のためフリータイムはご利用いただけません', '1/19(火)は店休日のため休業いたします', '店休日のため1/19(火)はフリータイムなし', 'ビル休館日のため1/19(火)は休業いたします',
      '貸切営業のため、1/19(火)は一般のお客様のご利用ができません', '営業時間短縮のため、1/19(火)は22時閉店となります']) assert.equal(shown(text, place), '○×○○○', `${place}: ${text}`);
  }
});

test('「期間：」「対象日：」の付いた日付の行も、前後の休み・短縮・貸切の行の日', () => {
  for (const text of ['短縮営業のお知らせ\n期間：1/19(火)～1/20(水)', '貸切営業のご案内\n対象日：1/19(火)、1/20(水)', '【貸切】\n実施日：1/19(火)、1/20(水)', '一般のお客様はご利用いただけません\n期間：1/19(火)～1/20(水)']) assert.equal(shown(text), '○××○○', text);
  for (const text of ['コラボキャンペーン開催\n期間：1/19(火)～1/20(水)', '【1月中は24時間営業！！】\n対象日：1/19・1/20\n上記期間は閉店時間がございません']) assert.equal(shown(text), '○○○○○', text);
});

test('「【期間】」「期間は」のようにコロンの無い見出しも同じ。前の行が催しでも、すぐ上の休み・短縮・貸切の見出しとつなぐ', () => {
  for (const head of ['【期間】', '期間 ', '＜期間＞', '「期間」', '期間は', '【対象日】', '対象日 ']) {
    for (const title of ['短縮営業のお知らせ', '貸切営業のご案内', '営業時間変更のお知らせ']) for (const place of ['notice', 'slot']) assert.equal(shown(`${title}\n${head}1/19(火)～1/20(水)`, place), '○××○○', `${place}: ${title} ${head}`);
  }
  for (const text of ['コラボルーム グランドオープン！\n短縮営業のお知らせ\n期間：1/19(火)～1/20(水)', 'コラボキャンペーン開催\n貸切営業のお知らせ\n1/19(火)、1/20(水)']) assert.equal(shown(text), '○××○○', text);
  // 見出しと日付の間にプラン・催しの行がある・見出しに催しの語がある
  for (const text of ['短縮営業のお知らせ\nフリータイムは実施いたしません\n【期間】1/19(火)～1/20(水)', '短縮営業のお知らせ\nパーティーコースのご予約はお早めに\n1/19(火)～1/20(水)', 'リニューアル工事に伴う営業時間変更のお知らせ\n【期間】1/19(火)～1/20(水)', '新機種導入のため短縮営業とさせていただきます\n期間：1/19(火)～1/20(水)', '開店時間変更のお知らせ\n期間：1/19(火)～1/20(水)', 'イベント開催に伴う短縮営業のお知らせ\n1/19(火)、1/20(水)']) assert.equal(shown(text), '○××○○', text);
  assert.equal(shown('短縮営業のお知らせ\n1/19(火)は22時閉店\nコラボドリンク1杯600円\n【期間】1/20(水)～1/31(日)'), '○×○○○');
  // いつの話か分からない。前の行の日付は、別の話かもしれない
  for (const text of ['短縮営業のお知らせ\n詳しくは店舗までお問い合わせください', 'コラボキャンペーン 12/4～12/31\n短縮営業のお知らせ\n詳しくは店舗までお問い合わせください', '全館貸切のお知らせ']) assert.equal(shown(text), '不明', text);
  for (const text of ['団体様のご予約による貸切営業のお知らせ\nフリータイムは実施いたしません\n【期間】1/19(火)～1/20(水)']) assert.equal(shown(text), '○××○○', text);
  // 催し・飲食・宴会の金額の期間は、30 分の料金の日ではない
  for (const text of ['コラボドリンク1杯600円(税込)\n期間：1/19(火)～1/20(水)', 'ソフトクリーム無料！\n【期間】1/19(火)～1/20(水)', '貸切・大人数でのご宴会も承ります\nコラボキャンペーン開催中\n期間：1/19(火)～1/20(水)', '貸切パーティーのご案内', 'グラスビール半額\n期間：1/19(火)～1/20(水)', '宴会コース 3,000円～\n【期間】1/19(火)～1/20(水)']) assert.equal(shown(text), '○○○○○', text);
  assert.equal(convert(SHOPS['be-1301']).status, 'priced'); // 「◆2時間飲み放題パック」の「【期間】2026年12月4日(金)～12月31日(木)」
});

test('店を閉める話は、書き方が違っても閉店の後の日を使わない', () => {
  for (const text of ['最終営業日：1/19(火)', '営業最終日は1/19(火)です', '1/19(火)最終営業日']) assert.equal(shown(text), '○○×××', text);
  for (const text of ['当店の営業は1/19(火)をもちまして終了いたします', '1/19(火)をもちまして当店の営業は終了いたします', '1/19(火)の営業をもって終了いたします', '閉店日：1/19(火)', '閉店日時：1/19(火) 22時', '1/19(火)をもちまして閉業いたします', '1/19(火)をもちまして一時休業いたします']) assert.equal(shown(text), '○××××', text);
  // その日だけの早い閉店
  for (const text of ['1/19(火)は最終受付21:00、22:00閉店となります', '1/19(火)は早めに閉店いたします', '1/19(火)は臨時閉店いたします', '1/19(火)は深夜の営業を終了させていただきます']) assert.equal(shown(text), '○×○○○', text);
  assert.equal(shown('1/19(火)をもちまして閉店いたします'), '○○×××');
  for (const text of ['1/19(火)の営業をもちまして閉店いたします', 'この度、当店は、2027年1月19日(火)をもって、閉店させていただく運びとなりました。', '1/19(火)を最終営業日とし、閉店いたします', '1/19(火)24時をもちまして閉店いたします', '1/19(火)に閉店いたします']) assert.equal(shown(text), '○××××', text);
  assert.equal(shown('1/19(火)は20時をもって閉店いたします'), '○×○○○'); // その日だけの早い閉店
});

test('月の無い日・翌日の書き方が違っても、読めた日だけを止めて済ませない。日数は日付と読まない', () => {
  for (const text of ['1月19日(火)及び同月20日(水)は休業いたします', '1/19(火)とその翌日は休業いたします', '1/19(火)休業／20日(水)休業', '1/19(火)12:00～22:00／20(水)12:00～22:00', '1月19日(火)と同月20日(水)は特別料金となります', '1/19(火)は休業、翌日も休業',
    '1月19日(火)・水曜は休業いたします', '1/19(火)と翌週火曜日は休業いたします', '1/19(火)は休業、翌日より営業時間を短縮いたします', '1/19(火)は休業、明日も休業いたします', '1/19(火)は休業、20日(水)は通常営業時間を短縮して営業', '1/19(火)は休業、20日(水)は通常営業いたしません', '1/19(火)は休業、20日(水)は通常営業、18時開店', '1/19(火)は休業、翌日は通常営業(18時開店)', '1/19(火)は休業、20日(水)は通常営業、21日は休業']) assert.equal(shown(text), '不明', text);
  assert.equal(shown('1月19日(火)と同月20日(水)は特別料金となります', 'plan'), '不明');
  for (const text of ['1月19日(火)、20日(水)の2日間、設備点検のため臨時休業とさせていただきます', '1/19(火)～1/20(水)の2日間、年末年始特別料金となります', '1/19(火)、20(水)の2日間は22時閉店', '1/19(火)～20(水)は2日連続で22時閉店']) assert.equal(shown(text), '○××○○', text);
  for (const text of ['1/19(火)は1日休業', '1/19(火)は休業、翌日より通常営業いたします', '1/19(火)は休業、翌日は通常営業いたします', '1/19(火)は休業、20日(水)は通常営業いたします', '1/19(火)は休業、20日(水)、21日(木)は通常営業', '1/19(火)は丸1日休業いたします']) assert.equal(shown(text), '○×○○○', text);
  assert.equal(shown('1/19(火)から、祝前日の閉店時間が1時間延長して朝6時になります'), shown('1/19(火)から、祝日の閉店時間が1時間延長して朝6時になります'));
});

test('2 つの条件がある店の、コラボ・飲み放題の宣伝とコースの追加の金額では止めない', () => {
  for (const text of ['コラボドリンク注文で、オリジナルカードケースを1つプレゼント！', '全46種のソフトドリンク飲み放題スタート！', '＼ 飲み放題も充実！！！ ／', '☆お得なアフター６や飲み放題コースも！']) for (const id of ['be-0411', 'be-0945']) assert.equal(convert(withText(id, text)).status, 'priced', `${id}: ${text}`);
  for (const text of ['♬ﾄﾞﾘﾝｸﾊﾞｰに無料ｿﾌﾄｸﾘｰﾑ導入完了♬', 'ドリンクバー +700円 アルコール飲み放題 +1,800円']) assert.equal(convert(withText('be-0411', text)).status, 'priced', text);
  for (const text of ['★全プランドリンクバー付き★', '特別料金期間も18時まではどなたでもドリンクバー無料！！！']) assert.equal(convert(withText('be-0411', text)).status, 'unknown', text);
});
