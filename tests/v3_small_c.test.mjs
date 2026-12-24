// 歌広場（土日祝の昼が 3 時間パックの表・24 時間営業の日があって帯が OPEN・CLOSE の表）と、JOYSOUND（期間の料金は店舗に問い合わせの告知）の
// v3 変換の試験（scripts/v3/utahiro.mjs・joysound.mjs。POLICIES 2.8）。通信しない。日付は引数で渡す。
// 入力は実データの必要な店だけ（tests/fixtures/v3/small_c_*.json）。実行: node --test tests/v3_small_c.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertUtahiro } from '../scripts/web/utahiro.js';
import { joysoundRow } from '../scripts/v3/joysound.mjs';
import { utahiroRow } from '../scripts/v3/utahiro.mjs';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'v3');
const load = (name) => JSON.parse(readFileSync(join(DIR, `small_c_${name}.json`), 'utf8')).shops;
const UH = load('utahiro');
const JS = load('joysound');
const copy = (value) => JSON.parse(JSON.stringify(value));
const TODAY = '2026-12-24';
const jst = (text) => Date.parse(`${text}+09:00`) / 1000;

// 告知を外した写し（告知の無い時期に取った表として、表の読み方だけを確かめる）
const quiet = (id, change = () => {}) => {
  const shop = { ...copy(UH[id]), notices: [] };
  change(shop);
  return utahiroRow(id, shop, { today: TODAY });
};
const yen = (row) => row.tables[0].plans.flatMap((plan) => plan.rows.flatMap((r) => r.prices));
const free = (row, name) => row.tables[0].plans.find((plan) => plan.name === name);

test('歌広場: 期間の中で取った表は、読める形になっても金額を出さない', () => {
  const row = utahiroRow('uh-133', UH['uh-133'], { today: TODAY });
  assert.deepEqual([row.status, row.reason], ['unknown', 'period_no_table']);
  assert.equal(row.tables, undefined);
});

test('歌広場: 24 時間営業の日があって帯が OPEN・CLOSE の店は、朝に昼と夜のどちらの料金か分からないので読まない', () => {
  // 営業時間を "?" にして帯を出すと、アプリは 5:00 開店として数え、金・土の朝に昼の料金が確定で出る
  const after = jst('2027-01-14T12:00:00'); // 期間の告知が終わった後に取り直した写し
  for (const [id, detail] of [['uh-115', 'v2: hours'], ['uh-141', 'v2: hours'], ['uh-130', 'v2: 24h-open-close']]) {
    assert.deepEqual(UH[id].bands.slice(0, 2).map((band) => band.label.replace(/[～〜]/g, '~')), ['OPEN~18:00', '18:00~CLOSE'], id);
    for (const row of [
      quiet(id),
      quiet(id, (shop) => { shop.checked_at = after; }),
      utahiroRow(id, { ...copy(UH[id]), checked_at: after }, { today: '2027-01-15' }),
    ]) {
      assert.deepEqual([row.status, row.reason, row.detail, row.tables], ['unknown', 'unreadable', detail, undefined], id);
    }
  }
});

test('歌広場: v2 は 3 時間パックの表を今までどおり読まない', () => {
  assert.equal(convertUtahiro(UH['uh-133']).reason, 'free-title');
});

test('歌広場: 土日祝の昼が 3 時間パックの列は "?"。フリータイムの料金にしない', () => {
  const row = quiet('uh-133');
  assert.equal(row.status, 'priced');
  assert.deepEqual(free(row, 'フリータイム 11:00～20:00').rows.map((r) => r.prices), [[1280, 1600], ['?', '?']]);
  assert.ok(!yen(row).includes(1850)); // パックの一般の金額はどこにも出さない
  assert.ok(row.notes.some((note) => note.includes('3時間パック')));
});

test('歌広場: パックの文が違えば読まない', () => {
  for (const line of ['土・日・祝日は5時間パック', '土・日は3時間パック', '土・日・祝日は3時間パック(12/31を除く)']) {
    const row = quiet('uh-133', (shop) => {
      for (const course of shop.bands[0].courses) {
        course.tables[1].title = course.tables[1].title.replace('土・日・祝日は3時間パック', line);
      }
    });
    assert.deepEqual([row.status, row.detail], ['unknown', 'v2: free-title'], line);
  }
});

const AOBADAI = 'js-joysound-aobadai';
const season = (change = () => {}, id = AOBADAI) => {
  const shop = copy(JS[id]);
  change(shop);
  return joysoundRow(id, shop, { today: TODAY });
};

test('JOYSOUND: 期間の料金は店舗に問い合わせの告知の中で確かめた店は contact_only', () => {
  for (const id of [AOBADAI, 'js-joysound-honatsugiekimae']) {
    const row = season(undefined, id);
    assert.deepEqual([row.status, row.reason], ['unknown', 'contact_only'], id);
    assert.match(row.detail, /2026-11-21〜2027-01-11/);
    assert.match(row.detail, /異なる場合がある/); // 公式より言い切らない
    assert.equal(row.tables, undefined);
    assert.ok(row.notices.length);
  }
});

test('JOYSOUND: 別表を案内する告知・後ろが切れた告知の店は、今までどおり period_no_table', () => {
  for (const id of ['js-joysound-shinagawakonanguchi', 'js-joysound-tennojiapollo']) {
    assert.equal(season(undefined, id).reason, 'period_no_table', id);
  }
});

test('JOYSOUND: 文・期間・確かめた日が違えば contact_only にしない', () => {
  const extra = (notice) => (shop) => { shop.notices.push(notice); };
  for (const [name, change] of [
    ['文を足した', (shop) => { shop.notices[0].text += '詳しくは別表へ'; }],
    ['問い合わせと書いていない', (shop) => { shop.notices[0].text = '現在、年末年始特別料金を実施しております。'; }],
    ['始まりが無い', (shop) => { shop.notices[0].from = null; }],
    ['終わりが無い', (shop) => { shop.notices[0].until = null; }],
    ['期間の前に確かめた', (shop) => { shop.checked_at = jst('2026-11-20T12:00:00'); }],
    ['終わった後に確かめた', (shop) => { shop.checked_at = jst('2027-01-13T12:00:00'); }],
    ['確かめた日が無い', (shop) => { delete shop.checked_at; }],
    ['日付のある別の告知', extra({ from: jst('2026-12-25T00:00:00'), until: jst('2027-01-04T06:00:00'), text: '週末料金でのご案内となります' })],
    ['日付の無い金額の文', extra({ from: null, until: null, text: '年末年始はお一人様500円増しです' })],
    ['日付の無い別表の文', extra({ from: null, until: null, text: '特別期間の料金は別表をご覧ください' })],
  ]) {
    assert.notEqual(season(change).reason, 'contact_only', name);
  }
});

test('JOYSOUND: 日付の無い告知は、決まった形の一般の注意書きだけを許す', () => {
  const withNotice = (text) => season((shop) => { shop.notices.push({ from: null, until: null, text }); });
  const cautions = [
    '春休み期間・ゴールデンウィーク・夏休み期間・年末年始など時期により料金が異なる場合がございます',
    '春休み・夏休み・ゴールデンウイーク・年末年始など時期により料金が異なる場合がございますので、直接店舗へお問合せ下さい',
    '年末年始、ゴールデンウィーク、春休み、夏休みなど時期によって料金が異なる場合がございます',
  ];
  for (const text of cautions) assert.equal(withNotice(text).reason, 'contact_only', text);
  for (const text of [
    '年末年始は週末料金でのご案内となります',
    '特別期間中は全日週末料金となります',
    '年末年始特別料金は料金表の下段をご確認ください',
    '年末年始の特別料金はこちら',
    '年末年始特別料金表は店頭・ホームページに掲載しております',
    '年末年始はフリータイムを休止いたします',
    `${cautions[0]}。詳しくは料金表の下段へ`,
    `${cautions[0]}ので、週末料金でのご案内となります`,
    '年末年始など時期により料金が週末料金になります',
    '',
  ]) {
    assert.equal(withNotice(text).reason, 'period_no_table', text);
  }
});

test('JOYSOUND: 期間の中の表を残した記録は、告知の全文に別の案内があれば contact_only にしない', () => {
  const ask = JS[AOBADAI].notices[0].text;
  const kept = (texts) => season((shop) => { shop.season_table = { sections: [], notes: {}, notice_texts: texts }; });
  assert.equal(kept([ask]).reason, 'contact_only');
  for (const texts of [[`${ask}特別料金は下の表をご覧ください。`], [ask, '年末年始は週末料金でのご案内となります'], undefined]) {
    assert.equal(kept(texts).reason, 'period_no_table', String(texts));
  }
});

test('JOYSOUND: 期間の中で残した表（season_table）は金額にしない', () => {
  const kept = { sections: [{ period: '昼', day: '全日', rows: [{ label: '30分', prices: { 会員: 100 }, drinks: {} }] }], notes: {} };
  for (const id of [AOBADAI, 'js-joysound-shinagawakonanguchi']) {
    const row = season((shop) => { shop.season_table = kept; }, id);
    assert.equal(row.status, 'unknown', id);
    assert.equal(row.tables, undefined, id);
  }
});
