// ビッグエコー: 時間帯の見出しの曜日つきの端と、注記の 1 ドリンクの最低額（scripts/v3/bigecho/edges.mjs）。
// 固定の見本だけを読む。実行: node --test tests/v3_bigecho_oh.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as L from '../scripts/v3/lib.mjs';
import * as V from '../scripts/v3/bigecho.mjs';
import { agreeMinimum, bandEdges, cutEdges, orderMinimums } from '../scripts/v3/bigecho/edges.mjs';

const { shops: SHOPS } = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/edges_20261224.json', import.meta.url), 'utf8'));
const convert = (shop) => {
  const row = V.convertShop('be-test', shop, { today: '2026-12-24', precedence: L.DEFAULT_PRECEDENCE });
  assert.deepEqual(L.validateRow(row, { name: 'bigecho', idType: 'str', precedence: L.DEFAULT_PRECEDENCE }), []);
  return row;
};
// 見本の写しの全部の表を直したもの
const edit = (id, change) => {
  const shop = structuredClone(SHOPS[id]);
  shop.sections.forEach(change);
  return shop;
};
const tableOn = (row, date, part = 'regular') => {
  const { table } = V.tableFor(row.schedule[part], date);
  return Number.isInteger(table) ? row.tables[table] : null;
};
const bandsOn = (row, date, part) => tableOn(row, date, part)?.bands.map((band) => `${band.from}-${band.to}`).join(' ') ?? null;
const pricesIn = (table, band) => table.plans.filter((plan) => plan.kind === 'unit' && plan.band === band).flatMap((plan) => plan.rows.flatMap((row) => row.prices));
const PLAIN = 'OPEN-17:00 17:00-CLOSE';
const CUT = 'OPEN-17:00 17:00-32:00 32:00-CLOSE';

// ---- 曜日つきの端 ----

test('見出しの「金・土・祝前は翌8:00」より営業時間の欄が長い日は、翌 8:00 からを不明にする', () => {
  const row = convert(SHOPS['be-0776']);
  for (const part of ['regular', 'solo']) {
    // 金・土・祝前日（1/1 の前日）だけ
    for (const date of ['2026-12-25', '2026-12-26', '2026-12-31']) assert.equal(bandsOn(row, date, part), CUT, `${part} ${date}`);
    for (const date of ['2026-12-21', '2026-12-24', '2026-12-27', '2026-12-28', '2026-12-30']) assert.equal(bandsOn(row, date, part), PLAIN, `${part} ${date}`);
  }
  const table = tableOn(row, '2026-12-26');
  const same = tableOn(row, '2026-12-27');
  assert.deepEqual([0, 1].map((band) => pricesIn(table, band)), [0, 1].map((band) => pricesIn(same, band))); // 昼と夜の金額は変えない
  assert.ok(pricesIn(table, 1).includes(720));
  assert.ok(pricesIn(table, 2).every((price) => price === '?'));
  // 「単位料金なし」にしないように、どのコースにも不明の帯を置く
  const courses = (band) => table.plans.filter((plan) => plan.band === band).map((plan) => plan.course);
  assert.deepEqual(courses(2), courses(1));
  assert.deepEqual(row.hours.week.sat, ['11:00', '35:00']); // 営業時間の欄はそのまま
});

test('帯の時刻を変えない注記は通す（12 月初めの記録で読めなくなっていた言い方）', () => {
  const plain = convert(SHOPS['be-0963']);
  for (const note of ['・17:59最終受付です。', '※18時以降の利用は年齢確認を実施しております。', '※土、日、祝日は朝9時より営業致します', '※10：00～19：00 最終受付16：00 ドリンクバーは室料＋700円']) {
    const shop = structuredClone(SHOPS['be-0963']);
    if (note.includes('室料')) shop.sections.push({ heading: 'パック料金', time: '3時間パック 10:00～19:00', title: '', note, header: ['', '全日'], rows: [] });
    else shop.sections.find((section) => /30分/.test(`${section.heading} ${section.time} ${section.title}`.normalize('NFKC'))).note += note;
    assert.notEqual(bandEdges(shop), null, note);
  }
  assert.equal(plain.status, 'priced');
  // 帯の料金の時刻を言う文は、今までどおり止める
  const shop = structuredClone(SHOPS['be-0963']);
  shop.sections.find((section) => /30分/.test(`${section.heading} ${section.time} ${section.title}`.normalize('NFKC'))).note += '※夜料金は翌8:00まで';
  assert.equal(bandEdges(shop), null);
});

test('見出しと営業時間の欄が合う店は変えない', () => {
  const row = convert(SHOPS['be-0963']);
  assert.equal(row.status, 'priced');
  assert.equal(bandEdges(SHOPS['be-0963']).length, 4);
  for (const table of row.tables) assert.deepEqual(table.bands, [{ from: 'OPEN', to: '18:00' }, { from: '18:00', to: 'CLOSE' }]);
  const shop = structuredClone(SHOPS['be-0776']);
  shop.hours = shop.hours.replace(/11:00～11:00/g, '11:00～8:00');
  assert.ok(convert(shop).tables.every((table) => table.bands.length === 2));
});

test('夜の見出しに端が無くても、翌日の昼の表が 8:00 から始まるなら前日の夜の帯を越えさせない', () => {
  const night = edit('be-0776', (section) => { section.time = section.time.replace(/\(金.*$/, ''); });
  const row = convert(night);
  assert.equal(bandsOn(row, '2026-12-25'), CUT);
  assert.equal(bandsOn(row, '2026-12-31'), CUT);
  assert.equal(bandsOn(row, '2026-12-28'), PLAIN);
});

test('昼の見出しの始まりが営業時間の欄の開店より遅い日は、その前を不明にする', () => {
  const late = edit('be-0776', (section) => { section.time = section.time.replace('土日祝は8：00～', '日は12：00～'); });
  const row = convert(late);
  assert.equal(bandsOn(row, '2026-12-27'), 'OPEN-12:00 12:00-17:00 17:00-CLOSE');
  assert.ok(pricesIn(tableOn(row, '2026-12-27'), 0).every((price) => price === '?'));
  assert.equal(bandsOn(row, '2026-12-28'), PLAIN);
});

test('決められない端のある見出しの店は、金額を出さない', () => {
  for (const [from, to] of [
    ['金・土・祝前は翌8：00', '金・土・特定日は翌8：00'],
    ['金・土・祝前は翌8：00', '月～木は翌5：00'],
    ['金・土・祝前は翌8：00', '金・土は18：00～翌8：00'],
    ['土日祝は8：00～', '平日は12：00～'],
  ]) {
    const shop = edit('be-0776', (section) => { section.time = section.time.replace(from, to); });
    assert.notDeepEqual(shop, SHOPS['be-0776']);
    assert.equal(bandEdges(shop), null, to);
    assert.notEqual(convert(shop).status, 'priced', to);
  }
  const shop = regular();
  shop.sections[0].heading += '※金・土・特定日は翌8:00まで';
  assert.equal(convert(shop).detail, 'band-edge');
  assert.equal(bandEdges(SHOPS['be-1110']), null); // 「金・土・祝前日・特定日は翌5:00」
});

test('昼と夜の境目が曜日で変わる見出しは、2 つの境目の間だけを不明にする', () => {
  for (const [from, to] of [['金・土・祝前は翌8：00', '土日は16：00～'], ['土日祝は8：00～', '土日祝は16：00まで']]) {
    const shop = edit('be-0776', (section) => { section.time = section.time.replace(from, to); });
    const row = convert(shop);
    for (const date of ['2026-12-26', '2026-12-27']) {
      const table = tableOn(row, date);
      const at = table.bands.findIndex((band) => band.from === '16:00' && band.to === '17:00');
      assert.ok(at >= 0, `${to} ${date}`);
      assert.ok(pricesIn(table, at).every((price) => price === '?'), `${to} ${date}`);
      assert.ok(pricesIn(table, at - 1).some(Number.isInteger) && pricesIn(table, at + 1).some(Number.isInteger));
    }
    assert.doesNotMatch(bandsOn(row, '2026-12-28'), /16:00/, to);
  }
  // 通常の表は 1 つの表を全部の曜日に使うので、間は全部の日で不明
  const shop = regular();
  for (const section of shop.sections) section.time = section.time.replace(/[（(].*$/, /^17/.test(section.time) ? '（土日は16:00～）' : '');
  for (const date of ['2027-02-06', '2027-02-08']) {
    const row = convert(shop);
    assert.equal(bandsOn(row, date), 'OPEN-16:00 16:00-17:00 17:00-CLOSE', date);
    const prices = [0, 1, 2].map((band) => pricesIn(tableOn(row, date), band));
    assert.ok(prices[1].every((price) => price === '?') && prices[0].some(Number.isInteger) && prices[2].some(Number.isInteger), date);
  }
  // 土・日だけを名指しした見出しは、祝日・祝前日がどちらの扱いか分からないので、その日も同じ
  assert.deepEqual(edgeList(shop, 'gap'), [[['土', '日', '祝', '祝前'].sort().join(''), [960, 1020]]]);
  // どの曜日か・何の時刻か決まらないものは、今までどおり店ごと
  for (const text of ['（学生～20:00）', '（特定日は16:00～）', '（16:00～）']) {
    const other = regular();
    for (const section of other.sections) if (/^17/.test(section.time)) section.time = section.time.replace(/[（(].*$/, text);
    assert.equal(bandEdges(other), null, text);
  }
});

test('「上記料金の適用時間は【17:00～7:59】迄」は、閉店の端として読む', () => {
  const at = (note) => {
    const shop = regular();
    for (const section of shop.sections) {
      section.time = section.time.replace(/[（(].*$/, '');
      if (/^17/.test(section.time)) section.note = note;
    }
    return shop;
  };
  assert.equal(bandsOn(convert(at('・上記料金の適用時間は【17：00～7：59】迄となります。')), '2027-02-06'), CUT);
  assert.equal(bandsOn(convert(at('・上記料金の適用時間は【17：00～CLOSE】となります。')), '2027-02-06'), PLAIN);
  for (const note of ['・上記料金の適用時間は【18：00～7：59】迄となります。', '・学生料金の適用時間は【17：00～7：59】迄となります。', '・上記料金の適用時間は【17：00～7：59】迄となりますが、金・土は異なります。']) {
    assert.equal(convert(at(note)).detail, 'band-edge', note);
  }
});

test('「！」「♪」「?」「□」で日付の文とつながった曜日つきの閉店の時刻も、必ず帯の端に使う', () => {
  const said = (id, note) => {
    const shop = id ? edit(id, () => {}) : regular();
    for (const section of shop.sections) {
      section.time = section.time.replace(/[（(].*$/, '');
      if (/^17/.test(section.time)) section.note += note;
    }
    return convert(shop);
  };
  for (const mark of ['！', '♪', '？', '□', '。', '※', '☆', '■']) {
    const note = `※12/21～12/31は年末料金となります${mark}金・土・祝前は翌8:00まで`;
    const dated = said('be-0776', note);
    assert.ok(dated.status !== 'priced' || bandsOn(dated, '2026-12-26') === CUT, `日付つき ${mark}`);
    const plain = said('', note);
    assert.ok(plain.status !== 'priced' || bandsOn(plain, '2027-02-06') === CUT, `通常 ${mark}`);
  }
  assert.equal(bandsOn(said('be-0776', '※12/21～12/31は年末料金となります！金・土・祝前は翌8:00まで'), '2026-12-26'), CUT);
  assert.equal(said('be-0776', '※12/21～12/31は年末料金となります！夜料金は翌8:00まで').status, 'unknown');
  // 受付の終わりの前に「！」「♪」の文があっても、店は不明にしない
  for (const note of ['※ご予約受付中！最終受付は4:30です', '※持ち込みOK♪最終受付は4:30です']) assert.equal(bandsOn(said('be-0776', note), '2026-12-26'), PLAIN, note);
  // お知らせで「！」の前後に分かれた、夜の料金の時刻
  assert.equal(bandEdges({ ...SHOPS['be-0963'], notice: '夜料金のご案内！翌8:00まで' }), null);
});

test('「！」でつながった飲み物の文も、最低額を決めない理由に数える', () => {
  const base = '※1ドリンクオーダー制はお一人様ドリンク1杯以上(480円～)のご注文をお願いいたします。';
  const size = (note) => orderMinimums({ notice: '', price_notes: [], sections: [{ heading: '30分料金（税込）', time: '18:00～CLOSE', title: '1ドリンクオーダー制', rows: [['会員', '500円']], note }] }).size;
  assert.equal(size(base), 1);
  for (const note of ['土日祝は！600円以上のドリンクをご注文ください', '期間中♪ドリンクは600円～', '学生様は?ドリンクバー付きです']) assert.equal(size(`${base} ※${note}`), 0, note);
});

test('30 分表の列見出しに書いた閉店の時刻は、営業時間の欄と合えばそのまま、食い違えばその時間を不明にする', () => {
  const headed = (label, change = () => {}) => {
    const shop = regular();
    for (const section of shop.sections) {
      section.time = section.time.replace(/[（(].*$/, '');
      if (/^17/.test(section.time)) {
        section.header = ['', '月～木', label];
        section.rows = section.rows.map((row) => [row[0], row[1], row[1]]);
      }
    }
    change(shop);
    return shop;
  };
  for (const label of ['金～日・祝前日・祝日※8時まで']) {
    assert.equal(bandsOn(convert(headed(label)), '2027-02-06'), CUT, label);
    // 営業時間の欄が同じ時刻に閉まるなら、帯は変えない
    assert.equal(bandsOn(convert(headed(label, (shop) => { shop.hours = shop.hours.replace(/11:00～11:00/g, '11:00～8:00'); })), '2027-02-06'), PLAIN, label);
  }
  // 見出しの確認（readsLabel）で読めない書き方の店は出ない。端の読み方だけを見る
  for (const label of ['金～日・祝前日・祝日 翌8:00まで', '金～日・祝前日・祝日(～翌7:59)']) assert.notDeepEqual(bandEdges(headed(label)), [], label);
  assert.deepEqual(bandEdges(headed('金・土・日・祝日・祝前日 (金・土・祝前日は～AM7:59まで)')).map((edge) => [[...edge.days].join(''), edge.close]), [['金土祝前', 1920], ['金土祝前', 1920]]);
  for (const label of ['金～日・祝前日・祝日 23:00以降は翌8:00まで', '金～日・祝前日・祝日※特定日は翌8:00まで', '金～日・祝前日・祝日 20:00～翌8:00']) assert.equal(bandEdges(headed(label)), null, label);
  // 表と同じ時間帯・最終受付・フリータイムの列は端ではない
  for (const label of ['金～日・祝前日・祝日 17:00～CLOSE', '金～日・祝前日・祝日※最終受付4:30まで', '金～日・祝前日・祝日 フリータイム 23:00～翌5:00', '金～日・祝前日・祝日']) assert.deepEqual(bandEdges(headed(label)), [], label);
});

test('端の書き方: 時・7:59 まで・翌朝。日付の曜日・「全日」「料金」は端と読まない', () => {
  const read = (id) => bandEdges(SHOPS[id]).map((edge) => [[...edge.days].join(''), edge.open ?? null, edge.close ?? null]);
  assert.deepEqual(read('be-0619'), [['土日', 480, null], ['金土祝前', null, 1920]]);
  assert.deepEqual(read('be-0970'), [['日祝', null, 1680], ['日祝', null, 1680]]);
  const plain = (time, heading = '') => bandEdges({ sections: [{ heading, time, title: '30分料金' }] });
  assert.deepEqual(plain('【12/1(火)～1/3(日)】18：00～CLOSE', '全日9時オープン'), []);
  assert.deepEqual(plain('30分料金～17:59まで'), []);
  assert.deepEqual(plain('30分料金 18:00～翌5:00'), []);
});

test('題・h3 に曜日の無い時刻が残れば、金額を出さない。開店の時刻だけの語は昼の始まりとして読む', () => {
  const bare = () => edit('be-0776', (section) => { section.time = section.time.replace(/[（(].*$/, ''); });
  for (const text of ['※翌8:00まで(金・土・祝前)', '※夜料金は翌8:00まで', '※23:00～翌8:00', '※特定日は翌8時まで', '※翌8時半まで']) {
    for (const field of ['title', 'heading']) {
      const shop = bare();
      for (const section of shop.sections) if (/^17/.test(section.time)) section[field] += text;
      assert.equal(bandEdges(shop), null, `${field} ${text}`);
      assert.equal(convert(shop).status, 'unknown', `${field} ${text}`);
    }
  }
  const opening = bare();
  opening.sections.forEach((section) => { section.heading += '【全日9時オープン】'; });
  const row = convert(opening);
  assert.equal(bandsOn(row, '2026-12-26'), 'OPEN-17:00 17:00-33:00 33:00-CLOSE');
  assert.equal(bandsOn(row, '2026-12-28'), PLAIN);
});

test('時間帯が列見出しにある表の題に端があれば、金額を出さない', () => {
  const shop = regular();
  shop.sections.push({ ...shop.sections[0], time: '30分料金', header: ['', 'OPEN～17:00', '17:00～CLOSE'] });
  assert.ok(Array.isArray(bandEdges(shop)));
  for (const text of ['金・土は翌8:00', '夜料金は翌8:00まで']) {
    shop.sections.at(-1).title = `1ドリンクオーダー制（${text}）`;
    assert.equal(bandEdges(shop), null, text);
    assert.equal(convert(shop).detail, 'band-edge', text);
  }
});

test('注記の時刻: 曜日つきの端と読める文は端に使い、読めない文があれば金額を出さない', () => {
  const noted = (text, where = /^17/) => {
    const shop = edit('be-0776', (section) => { section.time = section.time.replace(/[（(].*$/, ''); });
    for (const section of shop.sections) if (where.test(section.time)) section.note += ` ${text}`;
    return convert(shop);
  };
  assert.equal(bandsOn(noted(''), '2026-12-26'), PLAIN); // 時刻の文が無ければ営業時間の欄のとおり
  for (const text of ['※金・土・祝前は翌8:00', '※金・土・祝前は翌8：00まで', '※金・土・祝前日は翌8時までとなります。', '※金・土・祝前日は翌8時閉店となります。']) {
    const row = noted(text);
    assert.deepEqual(['2026-12-25', '2026-12-26', '2026-12-28', '2026-12-31'].map((date) => bandsOn(row, date)), [CUT, CUT, PLAIN, CUT], text);
  }
  for (const text of ['※夜料金は翌8:00まで', '※特定日は翌8:00まで', '※翌8:00以降は昼料金となります。', '※朝8:00からは昼料金でのご案内となります。',
    '※金・土は翌8:00までが夜料金です。', '※18歳未満は22時まで、夜料金は翌8:00まで']) assert.notEqual(noted(text).status, 'priced', text);
  // 帯の時刻を変えない文
  for (const text of ['※18歳未満のご利用は最大22時まで(保護者同伴で最大23時まで)', '※夜料金の最終受付は、4:30です', '※17:00～CLOSEの料金です']) assert.equal(bandsOn(noted(text), '2026-12-26'), PLAIN, text);
  // 日付のある文は、日付の文の読み方がその日を止めるか、閉店の時刻で切る
  for (const text of ['※12/26は翌8:00まで', '※12/26は翌8:00以降は昼料金となります。', '※12/26は翌8時閉店となります。']) {
    const row = noted(text);
    assert.ok(row.status !== 'priced' || bandsOn(row, '2026-12-26') !== PLAIN, text);
  }
});

test('h3 の時間帯が題と違うとき: 同じ h3 の別の期間の表の題と同じなら、その表のものとして読む。ほかは金額を出さない', () => {
  const at = (titles) => bandEdges({ hours: '', sections: titles.map(([heading, title]) => ({ heading, time: 'お一人様 昼30分料金', title, note: '', header: ['', '全日'], rows: [] })) });
  assert.deepEqual(at([['昼料金 OPEN～19：00', 'OPEN～19：00'], ['昼料金 OPEN～19：00', 'OPEN～18：00']]), []);
  assert.equal(at([['昼料金 OPEN～19：00', 'OPEN～18：00']]), null); // h3 と同じ時間帯の表が無い
  assert.equal(at([['夜料金 19:00～CLOSE', '19：00～CLOSE'], ['昼料金 OPEN～19：00', 'OPEN～18：00']]), null);
  assert.equal(at([['昼料金 OPEN～19：00 金・土は翌8:00', 'OPEN～19：00'], ['昼料金 OPEN～19：00 金・土は翌8:00', 'OPEN～18：00']]), null); // ほかの時刻は残す
});

test('昼の表の注記の閉店の時刻は、営業時間の欄と合うときだけ読む', () => {
  const at = (note) => bandEdges({ hours: SHOPS['be-0776'].hours, sections: [{ heading: '30分料金', time: 'OPEN～17:00', title: '', note, header: [], rows: [] }] });
  assert.deepEqual(at('※金・土・祝前は翌11時までとなります。'), []);
  for (const note of ['※金・土・祝前は翌8時までとなります。', '※日曜は16時までとなります。', '※日曜は16時までの料金となります。']) assert.equal(at(note), null, note);
});

test('平日の開店の文は、祝日でない月～金だけに使う', () => {
  const shop = edit('be-0776', (section) => {
    section.heading = 'お1人様30分室料（税込）';
    section.time = section.time.replace(/[（(].*$/, '');
    section.header[1] = '12/25-1/3';
    if (/^OPEN/.test(section.time)) section.note += '※平日は12時からの営業です。';
  });
  const row = convert(shop);
  assert.equal(bandsOn(row, '2026-12-28'), 'OPEN-12:00 12:00-17:00 17:00-CLOSE');
  assert.equal(bandsOn(row, '2026-12-27'), PLAIN);
  assert.equal(bandsOn(row, '2027-01-01'), PLAIN); // 金曜の祝日
});

test('注記の閉店の時刻が営業時間の欄の同じ曜日と合えば、帯を分けない', () => {
  const shop = regular();
  shop.sections.forEach((section) => { section.time = section.time.replace(/[（(].*$/, ''); });
  for (const note of ['※日・祝日は翌6時閉店となります。', '※日曜・祝日は翌6時までとなります。']) {
    shop.sections.forEach((section) => { if (/^17/.test(section.time)) section.note = note; });
    assert.equal(bandsOn(convert(shop), '2027-02-06'), PLAIN, note); // 祝日が金・土に当たっても、祝日の営業時間は 6:00 まで
  }
  shop.sections.forEach((section) => { section.note = '※日・祝日は翌5時閉店となります。'; });
  assert.equal(bandsOn(convert(shop), '2027-02-06'), 'OPEN-17:00 17:00-29:00 29:00-CLOSE');
});

test('30 分表の外（お知らせ・ほかの表の注記）で帯の料金の時刻を言う店は、金額を出さない', () => {
  const pack = { heading: 'パック料金', time: '3時間パック', title: '', note: '※夜料金は翌8:00まで', header: ['', '全日'], rows: [] };
  for (const extra of [{ notice: '夜料金は翌8:00まで' }, { price_notes: ['※翌8時以降は昼料金となります'] }, { sections: [...SHOPS['be-0963'].sections, pack] }]) {
    assert.equal(bandEdges({ ...SHOPS['be-0963'], ...extra }), null);
  }
  assert.equal(bandEdges({ ...SHOPS['be-0963'], notice: '翌朝8:00まで営業!' }).length, 4);
});

test('昼の表が 8:00 と数字で始まる店は、前日の夜の帯がその時刻を越えない', () => {
  const row = convert(edit('be-0776', (section) => { section.time = section.time.replace(/^OPEN/, '8:00').replace(/[（(].*$/, ''); }));
  for (const part of ['regular', 'solo']) {
    assert.match(bandsOn(row, '2026-12-26', part), /17:00-32:00 32:00-CLOSE$/);
    assert.match(bandsOn(row, '2026-12-28', part), /17:00-CLOSE$/); // 6:00 に閉まる日
  }
  const shop = regular();
  shop.sections.forEach((section) => { section.time = section.time.replace(/^OPEN/, '8:00').replace(/[（(].*$/, ''); });
  assert.match(bandsOn(convert(shop), '2027-02-06'), /17:00-32:00 32:00-CLOSE$/);
});

// 日付の無い通常の表にした写し
const regular = (hours) => {
  const shop = edit('be-0776', (section) => {
    section.heading = 'お1人様30分室料（税込）';
    section.time = section.time.replace('祝前は翌', '祝前～翌');
    section.header = ['', '全日'];
    section.rows = section.rows.map((row) => row.slice(0, 2));
    section.note = '';
  });
  return { ...shop, notice: '', price_notes: [], ...(hours ? { hours } : {}) };
};

test('通常の表は全部の曜日で 1 つの表なので、食い違う時間を全部の曜日で不明にする', () => {
  const row = convert(regular());
  for (const part of ['regular', 'solo']) assert.equal(bandsOn(row, '2027-02-06', part), CUT, part);
  assert.ok(pricesIn(tableOn(row, '2027-02-06'), 2).every((price) => price === '?'));
  assert.ok(pricesIn(tableOn(row, '2027-02-06'), 1).includes(720));
  assert.equal(bandsOn(convert(regular(SHOPS['be-0776'].hours.replace(/11:00～11:00/g, '11:00～8:00'))), '2027-02-06'), PLAIN);
});

test('帯を分けても、フリータイムと外側でない帯のプランは変えない', () => {
  const plan = (band, price) => ({ kind: 'unit', name: '30分', band, rows: [{ label: '全日', days: ['mon'], prices: [price] }] });
  const free = { kind: 'free', name: 'フリータイム', window: { from: '23:00', to: 'CLOSE' }, rows: [] };
  const table = { customers: ['会員'], bands: [{ from: 'OPEN', to: '18:00' }, { from: '18:00', to: 'CLOSE' }], plans: [plan(0, 100), plan(1, 200), free] };
  assert.equal(cutEdges(table, null), table);
  const cut = cutEdges(table, { open: 600, close: 1740 });
  assert.deepEqual(cut.bands.map((band) => `${band.from}-${band.to}`), ['OPEN-10:00', '10:00-18:00', '18:00-29:00', '29:00-CLOSE']);
  assert.deepEqual(cut.plans.map((item) => [item.band, item.rows[0]?.prices[0]]), [[0, '?'], [1, 100], [2, 200], [3, '?'], [undefined, undefined]]);
  assert.deepEqual(cut.plans.at(-1), free);
  // もう不明の帯は分けない
  assert.deepEqual(cutEdges({ ...table, plans: [plan(0, 100), plan(1, '?')] }, { open: null, close: 1740 }).bands, table.bands);
});

// ---- 1 ドリンクの最低額 ----

const orders = (row, date, part) => tableOn(row, date, part).plans.map((plan) => plan.order_requirements?.[0].min_yen ?? null);

test('注記に書かれた最低額を、その表のプランだけに入れる', () => {
  const [a, b, c] = ['be-1301', 'be-1086', 'be-1117'].map((id) => convert(SHOPS[id]));
  for (const part of ['regular', 'solo']) {
    assert.deepEqual(orders(a, '2026-12-24', part), [null, 500]); // 昼はドリンクバー付き
    assert.deepEqual(orders(b, '2026-12-25', part), [480, 480]);
    assert.deepEqual(orders(b, '2026-12-26', part), [null, null]); // 12/26 からはドリンクバー付きの表
    assert.deepEqual(orders(c, '2026-12-24', part), [480]);
    assert.deepEqual(orders(c, '2026-12-26', part), [null]);
  }
  assert.equal(tableOn(a, '2026-12-24').plans[1].order_requirements[0].text, '1ドリンク別（500円以上のドリンクの注文か飲み放題の選択が必要）'); // 公式は飲み放題を選んでもよい
  assert.equal(tableOn(b, '2026-12-25').plans[0].order_requirements[0].text, '1ドリンク別（480円以上のドリンクの注文が必要）');
});

test('表ごとに額が違えば表ごとに入れ、書いていない表には入れない', () => {
  const night = (section) => /夜/.test(section.time);
  assert.deepEqual(orders(convert(edit('be-1086', (section) => { if (night(section)) section.note = section.note.replace('480', '550').replace('500円', '600円'); })), '2026-12-25'), [480, 550]);
  assert.deepEqual(orders(convert(edit('be-1086', (section) => { if (night(section)) section.note = section.note.replace(/※1ドリンク[^※]*/, ''); })), '2026-12-25'), [480, null]);
});

test('最低額と言い切らない文・知らない飲み物の文があれば入れない', () => {
  const base = '※1ドリンクオーダー制はお一人様ドリンク1杯以上(480円～)のご注文をお願いいたします。';
  const read = (note, extra = {}) => [...orderMinimums({ notice: '', price_notes: [], sections: [{ heading: '30分料金（税込）', time: '18:00～CLOSE', title: '1ドリンクオーダー制', rows: [['会員', '500円']], ...extra, note }] }).values()][0]?.yen ?? null;
  assert.equal(read(base), 480);
  assert.equal(read(`${base} ※ドリンクバーのご利用は別途500円(税込)にて承ります。`), 480);
  assert.equal(read('※室料と別途でワンドリンクは５００円～。'), 500);
  for (const note of [
    '※ドリンクバーは別途660円(税込)でご利用頂けます。', '※ドリンクバーは室料＋880円でご利用いただけます。',
    'お一人様2,500円～＋ドリンク料金', 'カジュアルコースお一人様2,500円(税込)＋ドリンク代', '※別途ワンドリンクが必要です。',
    '※ドリンクバー料金、別途605円(税込)頂いております。',
    base.replace('480円～', '平日480円～'), base.replace('のご注文を', 'のご注文を土日祝のみ'),
    `${base} ※土日祝は600円以上のドリンクをご注文ください。`, `${base} ※学生はドリンクバー付きです。`,
    `${base} ※12/25からは1ドリンク580円～となります。`, `${base} ※ドリンクバーは別途300円でご利用いただけます。`,
    `${base} ※ワンドリンクは500円～。`,
  ]) assert.equal(read(note), null, note);
  // 税込か決まらない・税抜と税込の両方が並ぶ表
  assert.equal(read(base, { heading: '30分料金' }), null);
  assert.equal(read(base, { rows: [['会員', '500円 (550円税込)']] }), null);
  assert.equal(read(base, { heading: '30分料金（税込） 税抜表示あり' }), null);
  assert.equal(read(base, { title: '1ドリンクオーダー制(550円～)' }), null);
  assert.equal(orderMinimums(SHOPS['be-0983']).size, 0);
});

test('お知らせに飲み物の文がある店には入れない', () => {
  for (const extra of [{ notice: '12/20からドリンクは全品600円以上となります' }, { price_notes: ['※土日はお一人様2オーダー制'] }]) {
    assert.equal(orderMinimums({ ...SHOPS['be-1086'], ...extra }).size, 0);
  }
  const row = convert({ ...SHOPS['be-1301'], notice: `${SHOPS['be-1301'].notice}\nソフトドリンク各種ご用意しております` });
  assert.deepEqual(orders(row, '2026-12-24'), [null, null]); // 金額はそのまま、最低額だけ入れない
});

test('店のどこかに、額や注文の条件を変えるかもしれない文があれば入れない', () => {
  const pack = { heading: '深夜パック', time: '3時間パック', title: 'ドリンクバー付き', note: '', header: ['', '全日'], rows: [] };
  const size = (change, id = 'be-1301') => {
    const shop = structuredClone(SHOPS[id]);
    shop.sections.push({ ...pack });
    change(shop);
    return orderMinimums(shop).size;
  };
  for (const id of ['be-1301', 'be-1086', 'be-1117']) {
    assert.ok(size(() => {}, id) > 0);
    for (const text of ['※12/25～1/3はワンドリンクは600円～。', '※特別料金期間中はワンドリンク600円～となります。', '※ワンドリンクは600円～', '※お一人様600円以上のご利用をお願いいたします。',
      '※12/25以降は飲み放題が必須となります', '※飲み放題をご選択でない場合は600円以上のご利用をお願いします', '【12/25から】ワンドリンク600円', '※お一人様最低600より']) {
      assert.equal(size((shop) => { shop.sections.at(-1).note = text; }, id), 0, `別の表の注記 ${text}`);
      assert.equal(size((shop) => { shop.sections.at(-1).heading += text; }, id), 0, `h3 ${text}`);
      assert.equal(size((shop) => { shop.sections[0].title += text; }, id), 0, `題 ${text}`);
      assert.equal(size((shop) => { shop.sections[0].header[1] += text; }, id), 0, `列見出し ${text}`);
      assert.equal(size((shop) => { shop.notice += `\n${text}`; }, id), 0, `お知らせ ${text}`);
      assert.equal(size((shop) => { shop.price_notes.push(text); }, id), 0, `料金欄の見出し ${text}`);
      const own = structuredClone(SHOPS[id]);
      for (const section of own.sections) section.note += ` ${text}`;
      assert.equal(orderMinimums(own).size, 0, `同じ表の注記 ${text}`);
    }
  }
  // 最低額の文の前に、日付だけの見出しがある
  assert.equal(size((shop) => { shop.sections.forEach((section) => { section.note = section.note.replace('別途500円', '★12/25以降★別途500円'); }); }), 0);
  // 変換を通しても、金額はそのままで最低額だけ入れない
  const shop = structuredClone(SHOPS['be-1301']);
  shop.sections[0].heading += '※ワンドリンクは600円～';
  assert.deepEqual(orders(convert(shop), '2026-12-24'), [null, null]);
});

test('関係の無い定型の文があっても入れる', () => {
  const party = '大満足！選べるお得なパーティーコース【室料3時間無料】お一人様2,500円～＋ドリンク料金※選べる3コース♪※カジュアルコース(2,500円)人気メニューが盛りだくさん！'
    + '※お得な飲み放題プラン♪ドリンクバー(+700円)アルコール飲み放題(+1,800円)------------・パーティーコースは会員様、一般様とも同一価格となります。・飲み放題プランまたはワンドリンクのご注文をお願いいたします。';
  const read = (note) => orderMinimums({ ...SHOPS['be-1086'], sections: [...SHOPS['be-1086'].sections, { heading: '', time: 'お得なパーティーコース', title: '', header: ['', '全日'], rows: [], note }] }).size;
  assert.ok(read(party) > 0);
  assert.equal(read(party.replace('ワンドリンクの', '600円以上のワンドリンクの')), 0);
  assert.equal(read(party.replace('盛りだくさん！', '盛りだくさん、ドリンクは600円～')), 0);
});

test('学生だけドリンクバー込みのプランには入れない（込みの人にも足されるため）', () => {
  const plan = (extra) => V.tableFromV2([{ band: '30分', plans: [{ name: '30分', hours: '18:00～閉店', drink: '1ドリンク別', order_min: { yen: 500, what: 'ドリンクの注文' }, days: [{ day: '全日', prices: { 学生会員: 300, 会員: 400 } }], ...extra }] }]).plans[0];
  assert.equal(plan({}).order_requirements[0].min_yen, 500);
  const [order] = plan({ student_drink: 'ドリンクバー付' }).order_requirements;
  assert.equal(order.min_yen, undefined);
  assert.match(order.text, /^1ドリンク別（ワンドリンクの注文が必要）。/);
});

test('1 つのプランにまとまる列の最低額が食い違えば外す', () => {
  const column = (yen, hours = '18:00～閉店') => ({ hours, drinks: { drink: '1ドリンク別', ...(yen ? { order_min: yen } : {}) } });
  const mins = (...columns) => agreeMinimum(columns).map((item) => item.drinks.order_min ?? null);
  assert.deepEqual(mins(column(480), column(480)), [480, 480]);
  assert.deepEqual(mins(column(480), column(500)), [null, null]);
  assert.deepEqual(mins(column(480), column(null)), [null, null]);
  assert.deepEqual(mins(column(480), column(500, '開店～18:00')), [480, 500]);
});

test('通常の表にも、元の表の最低額を入れる', () => {
  const shop = regular();
  for (const section of shop.sections) if (/^1ドリンク/.test(section.title)) section.note = '※室料と別途でワンドリンクは500円～。';
  const mins = tableOn(convert(shop), '2027-02-06').plans.filter((plan) => plan.course === '1ドリンク別').map((plan) => plan.order_requirements[0].min_yen);
  assert.deepEqual(mins, [500, 500, 500]);
});

test('まとめる表どうしで最低額が違う・片方に無いときは、変換を通しても入れない', () => {
  const NOTE = (yen) => `※1ドリンクオーダー制はお一人様ドリンク1杯以上(${yen}円～)のご注文をお願いいたします。`;
  const mins = (row, date) => tableOn(row, date).plans.filter((plan) => plan.order_requirements?.[0].code === 'one_drink').map((plan) => plan.order_requirements[0].min_yen ?? null);
  // 通常の表: 同じ時間帯の 1 ドリンクの表を、月～木と金～日の 2 つに分ける
  const split = (first, second) => {
    const shop = regular();
    shop.sections = shop.sections.flatMap((section) => (/^1ドリンク/.test(section.title)
      ? [{ ...section, header: ['', '月～木'], note: first }, { ...section, header: ['', '金～日・祝前日・祝日'], note: second }] : [section]));
    return mins(convert(shop), '2027-02-06');
  };
  assert.deepEqual([...new Set(split(NOTE(500), NOTE(500)))], [500]);
  assert.deepEqual([...new Set(split(NOTE(500), NOTE(600)))], [null]);
  assert.deepEqual([...new Set(split(NOTE(500), ''))], [null]);
  // 日付つきの表: 同じ期間の同じ時間帯の表を、月～木と金～日の 2 つに分ける
  const dated = (first, second) => {
    const shop = structuredClone(SHOPS['be-0776']);
    shop.sections = shop.sections.flatMap((section) => {
      const one = { ...section, heading: 'お1人様30分室料（税込）', time: `【12/21～12/31】${section.time.replace(/[（(].*$/, '')}`, note: '', rows: section.rows.map((row) => row.slice(0, 2)) };
      return /^1ドリンク/.test(section.title) ? [{ ...one, header: ['', '月～木'], note: first }, { ...one, header: ['', '金～日・祝前日・祝日'], note: second }] : [{ ...one, header: ['', '全日'] }];
    });
    return mins(convert(shop), '2026-12-23');
  };
  assert.deepEqual([...new Set(dated(NOTE(500), NOTE(500)))], [500]);
  assert.deepEqual([...new Set(dated(NOTE(500), NOTE(600)))], [null]);
  assert.deepEqual([...new Set(dated(NOTE(500), ''))], [null]);
});

// 集めた端（曜日・時刻）。30 分表が 2 つあれば同じ端が 2 度出るので、重なりは除く
const edgeList = (shop, key) => [...new Set(bandEdges(shop).map((edge) => JSON.stringify([[...edge.days].sort().join(''), edge[key]])))].map((text) => JSON.parse(text));
// 通常の表の写し。時間帯の括弧を外し、夜の表だけを直す
const nightly = (change, all = () => {}) => {
  const shop = regular();
  for (const section of shop.sections) {
    section.time = section.time.replace(/[（(].*$/, '');
    if (/^17/.test(section.time)) change(section);
  }
  all(shop);
  return shop;
};
const columned = (label) => nightly((section) => {
  section.header = ['', '月～木', label];
  section.rows = section.rows.map((row) => [row[0], row[1], row[1]]);
});
const SAT = '2027-02-06';

test('日付の文と空白・読点・中黒でつながった曜日つきの閉店の時刻も、帯の端に使うか、店を不明にする', () => {
  const lines = ['12/21～12/31は年末料金となります 金・土・祝前は翌8:00まで', '12/21～12/31は年末料金となります、金・土・祝前は翌8:00まで', '2/14はバレンタインイベント開催 金・土・祝前は翌8:00まで', '・金・土・祝前は翌8:00まで・2/14はイベント開催',
    '2/14はイベント開催（金・土は翌8時閉店）', '12/21～12/31、金・土は翌8時閉店となります', '2/14はイベント開催 週末は翌8時まで', '2/14はイベント開催 全日翌8時閉店です', '12/21～12/31は年末料金となります 夜料金は翌8:00まで', '12/21～12/31は年末料金となります 土曜日の夜は8時まで',
    '2/14はイベント開催 閉店は金・土が翌8:00です'];
  for (const line of lines) {
    for (const [where, shop] of [['注記', nightly((section) => { section.note = `※${line}`; })], ['お知らせ', nightly(() => {}, (own) => { own.notice = line; })]]) {
      const row = convert(shop);
      assert.ok(row.status !== 'priced' || bandsOn(row, SAT) === CUT, `${where} ${line}`);
    }
  }
  assert.equal(bandsOn(convert(nightly((section) => { section.note = '※2/14はイベント開催 金・土・祝前は翌8:00まで'; })), SAT), CUT);
  // 営業時間の欄と合う時刻は、帯を変えない。日付と並ぶ曜日（be-0799）も
  for (const line of ['12/21～12/31は年末料金となります 金・土・祝前は翌11:00まで', '日曜日、12/21～12/24、12/31は翌11時閉店となります']) assert.deepEqual(bandEdges(nightly((section) => { section.note = line; })), [], line);
  // 「27日18時OPEN」の「27日」を日曜と読まない
  for (const line of ['11月26日、27日18時OPEN', '12月18日、25日、28日は15時から営業致します']) assert.deepEqual(bandEdges(nightly(() => {}, (shop) => { shop.notice = line; })), [], line);
  assert.deepEqual(edgeList(nightly(() => {}, (shop) => { shop.notice = '27日は18時OPEN'; }), 'open'), [['全日', 1080]]); // 月が無ければ、どの日か決めずに全部の日
});

test('お知らせの開店・閉店の時刻が営業時間の欄より短ければ、食い違う時間を不明にする。合えば変えない', () => {
  const noticed = (line) => convert(nightly(() => {}, (shop) => { shop.notice = line; }));
  for (const line of ['全日13時オープン！', '土曜・日曜は朝13時より営業中', '土曜は13時からの営業です']) {
    const row = noticed(line);
    assert.equal(bandsOn(row, SAT), 'OPEN-13:00 13:00-17:00 17:00-CLOSE', line);
    assert.ok(pricesIn(tableOn(row, SAT), 0).every((price) => price === '?'), line);
  }
  const early = noticed('金・土・祝前日は3時まで営業中');
  assert.equal(bandsOn(early, SAT), 'OPEN-17:00 17:00-27:00 27:00-CLOSE');
  assert.ok(pricesIn(tableOn(early, SAT), 2).every((price) => price === '?'));
  for (const line of ['全日10時オープン！', '全日9時オープン', '土曜・日曜は朝9時より営業中']) assert.equal(bandsOn(noticed(line), SAT), PLAIN, line);
  for (const line of ['金・土・祝前日は翌11時まで営業中', '17時までのご利用開始でコース代金から早割5%OFF']) assert.deepEqual(edgeList(nightly(() => {}, (shop) => { shop.notice = line; }), 'close'), [], line);
});

test('列見出しの曜日は、区切りが「、」「/」でも全部に当てる。パックの時刻・「限定」と並んでいても、列の曜日の閉店の時刻を落とさない', () => {
  for (const label of ['金～日・祝前日・祝日※8時まで', '金、土、日、祝前日・祝日※8時まで', '金/土/日/祝前日/祝日※8時まで', '【週末】金～日・祝前/祝※8時まで', '金・土・日・祝前日・祝日※8時まで（フリータイムは5時まで）', '金・土・日・祝前日・祝日※8時まで※限定',
    '金～日・祝前日・祝日※8時まで限定', '金・土・日・祝前日・祝日（フリータイムは5時まで）※8時まで']) {
    assert.deepEqual(edgeList(columned(label), 'close'), [[['金', '土', '日', '祝前', '祝'].sort().join(''), 1920]], label);
  }
  for (const label of ['金、土、日、祝前日・祝日※8時まで', '金・土・日・祝前日・祝日※8時まで（フリータイムは5時まで）', '金～日・祝前日・祝日※8時まで限定']) {
    // 土曜だけ営業時間の欄が長い店（最初の曜日だけに当てると、土曜に残る）
    const shop = columned(label);
    shop.hours = shop.hours.replace(/(金曜日|祝前日) 11:00～11:00/g, '$1 11:00～8:00');
    assert.equal(bandsOn(convert(shop), SAT), CUT, label);
  }
  assert.deepEqual(bandEdges(columned('昼フリータイム(OP~18:00)')), []);
  assert.deepEqual([...bandEdges(columned('週末※8時まで'))[0].days], ['毎日']);
  // 列の境目が違う列は、境目の間だけ。名指しに無い祝日・祝前日も
  assert.deepEqual(edgeList(columned('土日(16:00～)'), 'gap'), [[['土', '日', '祝', '祝前'].sort().join(''), [960, 1020]]]);
});

// ---- 営業の語が無い開店・閉店の行と、営業時間の欄の残り ----

// 金額が数字の 30 分の帯。priced でなければ理由
const paidBands = (row) => (row.status !== 'priced' ? row.detail : [...new Set(row.tables.flatMap((table) => table.plans
  .filter((plan) => plan.kind === 'unit' && plan.rows.some((one) => one.prices.some(Number.isInteger)))
  .map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to}`)))].join(' '));
const COLUMNS = JSON.parse(readFileSync(new URL('./fixtures/v3/bigecho/columns_20261224.json', import.meta.url), 'utf8')).shops;
// 通常の表を全部の曜日に使う店（月〜木・日祝 10:00～4:00、金・土・祝前 10:00～5:00）
const withText = (text, field = 'notice') => {
  const shop = structuredClone(COLUMNS['be-0411']);
  if (field === 'notice') shop.notice = text;
  else if (field === 'price_notes') shop.price_notes = [text];
  else shop.sections.push({ heading: 'パック料金', time: '3時間パック', title: '', note: `※${text}`, header: ['', '全日'], rows: [] }); // 30 分表でない表の注記
  return paidBands(convert(shop));
};
const ALL_DAY = 'OPEN-18:00 18:00-CLOSE';

test('お知らせの「CLOSE 2:00」「平日 OPEN 12:00」「日曜日は10:00～24:00」「12:00～」は、営業時間の欄より短い時間を不明にする', () => {
  assert.equal(withText(''), ALL_DAY);
  const cases = {
    'CLOSE 2:00': 'OPEN-18:00 18:00-26:00',
    'OPEN～24:00': 'OPEN-18:00 18:00-24:00',
    '～24:00': 'OPEN-18:00 18:00-24:00',
    '日曜日は10:00～24:00': 'OPEN-18:00 18:00-24:00',
    '10:00-24:00': 'OPEN-18:00 18:00-24:00',
    'OPEN 12:00': '12:00-18:00 18:00-CLOSE',
    '平日 OPEN 12:00': '12:00-18:00 18:00-CLOSE',
    平日オープン12時: '12:00-18:00 18:00-CLOSE',
    '12:00～': '12:00-18:00 18:00-CLOSE',
    平日は12時から: '12:00-18:00 18:00-CLOSE',
    '12:00～CLOSE': '12:00-18:00 18:00-CLOSE',
    '朝12時\nOPEN!': '12:00-18:00 18:00-CLOSE',
    'CLOSE\n２４：００': 'OPEN-18:00 18:00-24:00',
    'OPEN 12:00～CLOSE 24:00': '12:00-18:00 18:00-24:00',
  };
  for (const [text, bands] of Object.entries(cases)) assert.equal(withText(text), bands, text);
  for (const text of ['CLOSE 2:00', '平日 OPEN 12:00', '日曜日は10:00～24:00']) assert.equal(withText(text, 'price_notes'), cases[text], text);
  assert.equal(withText('CLOSE 2:00', 'plan'), cases['CLOSE 2:00']);
  // どの日の時刻か決まらなければ、店の帯を使わない
  assert.equal(withText('12:00～29:00(平日)'), 'band-edge');
});

test('営業時間の欄と合う時刻・プランの時刻・前の行の続きでは、帯を変えない', () => {
  for (const text of ['CLOSE 5:00', '朝10時\nOPEN!', '日曜日は10:00～4:00', '10:00～', '5時まで']) assert.equal(withText(text), ALL_DAY, text);
  assert.equal(withText('18:00~CLOSE', 'price_notes'), ALL_DAY); // 表の無い見出しの、時間帯の名前
  for (const text of ['金・土・祝前日は20:00までです', '平日 12:00～19:00']) assert.equal(withText(text, 'plan'), ALL_DAY, text);
});

test('日付つきの表の店では、名指しの曜日だけを分ける', () => {
  const shop = structuredClone(SHOPS['be-0963']);
  const before = convert(shop);
  shop.notice += '\n日曜日は12:00～24:00';
  const row = convert(shop);
  assert.match(bandsOn(row, '2026-12-27'), /^OPEN-12:00 .*24:00-CLOSE$/);
  assert.equal(bandsOn(row, '2026-12-28'), bandsOn(before, '2026-12-28'));
  const table = tableOn(row, '2026-12-27');
  for (const at of [0, table.bands.length - 1]) assert.ok(pricesIn(table, at).every((price) => price === '?'));
});

test('営業時間の欄の、決まった形のほかの文字: 括弧の時刻はその曜日の端、ほかは店の帯を使わない', () => {
  const cell = (change) => {
    const shop = structuredClone(COLUMNS['be-0411']);
    const before = shop.hours;
    shop.hours = change(before);
    assert.notEqual(shop.hours, before);
    return paidBands(convert(shop));
  };
  assert.equal(cell((text) => `${text}（当面の間24:00閉店）`), 'OPEN-18:00 18:00-24:00');
  assert.equal(cell((text) => text.replace(' 火曜日', '(12:00～) 火曜日')), '12:00-18:00 18:00-CLOSE');
  assert.equal(cell((text) => `${text}(4:00閉店)`), ALL_DAY);
  for (const rest of ['※年末年始は変動します', '（短縮営業中）', ' 24:00閉店']) assert.equal(cell((text) => text + rest), 'band-edge', rest);
  assert.equal(cell((text) => `当面の間短縮 ${text}`), 'band-edge');
});

// ---- 時刻の行: 書き方をそろえて読むか、店の営業時間の話でないと決まった形で言えなければ、店の帯を使わない ----

test('時刻の書き方（横棒・矢印・AM/PM・LAST・CLOSED・L.O.・漢数字）をそろえて読み、時間外の金額を残さない', () => {
  const [late, early, both, open] = ['12:00-18:00 18:00-CLOSE', 'OPEN-18:00 18:00-24:00', '12:00-18:00 18:00-24:00', '13:00-18:00 18:00-CLOSE'];
  const cases = {
    'OPEN PM1:00': open, 'CLOSE PM11:00': 'OPEN-18:00 18:00-23:00', '11pm close': 'OPEN-18:00 18:00-23:00', 'OPEN 11:30AM': '11:30-18:00 18:00-CLOSE', 'AM10:00～PM11:00': 'OPEN-18:00 18:00-23:00',
    '10AM-11PM': 'OPEN-18:00 18:00-23:00', '12:00～LAST': late, 'OPEN 12:00 LAST 24:00': both, 'CLOSED 24:00': early, 'CLOSE 24': early, 'OPEN 12': late, '12-24': both, '12:00～24:00 (L.O.23:30)': both, 'OPEN 12:00 CLOSE 24:00': both,
  };
  for (const mark of ['→', '⇒', '➡', '-', '\u2010', '\u2013', '\u2014', '\u2015', '\u2212']) cases[`12:00${mark}24:00`] = both;
  for (const [text, bands] of Object.entries(cases)) assert.equal(withText(text), bands, text);
  // 「営業時間」と書いた時刻と、開店・閉店の語のある時刻は、ほかの表の注記でも店の時刻
  for (const text of ['営業時間 14:00～23:00', '営業時間:14時→23時', '営業時間\n14:00～23:00']) assert.equal(withText(text, 'plan'), '14:00-18:00 18:00-23:00', text);
  assert.equal(withText('OPEN PM1:00', 'plan'), open);
  assert.equal(withText('23:00クローズ', 'plan'), 'OPEN-18:00 18:00-23:00');
});

test('店の時刻と読み切れない時刻の行は、店の帯を使わない', () => {
  // 開店か閉店か・どの日か・朝か夜かが決まらない／知らない言い方
  for (const text of ['平日 12:00', '朝10時', '18時まで', '平日10:00～ 23:00', 'CLOSE 11:00', 'OPEN 1:00', '12:00～24:00 水曜', '23時で閉めます', '24時終了', '12:00スタート', '本日12:00～24:00', '夜11時まで営業']) assert.notEqual(withText(text), ALL_DAY, text);
  for (const text of ['平日 12:00', '朝10時', '18時まで', '12:00～ 日曜日10:00～', 'OPEN CLOSE 24:00', 'CLOSE 11:00', 'OPEN 1:00', '23時で閉めます', '24時終了', '12:00スタート', '23時で営業終了です']) assert.equal(withText(text), 'band-edge', text);
  for (const text of ['23時で営業終了です', '営業時間は23時までです', 'お店は23時に閉まります', '24:00完全閉店']) assert.equal(withText(text, 'plan'), 'band-edge', text);
  // 時期・催しの見出しの下の時刻は、全部の日の時刻にしない
  for (const text of ['年末年始の営業について\nCLOSE 24:00', 'お得なキャンペーン実施中\n12:00～24:00']) assert.equal(withText(text), 'band-edge', text);
});

test('前の行がプラン・最終開始時間・日付のときは、その下の時刻を店の全部の日の時刻にしない', () => {
  for (const text of ['ランチタイム\n11:00～15:00', 'パーティーコースの最終開始時間を\n18時まで', '3時間パック【最終受付17時】', 'フードメニューの提供は12:00からとさせていただきます']) assert.equal(withText(text), ALL_DAY, text);
  // 日付の行がその日を止めるなら、続く時刻もその日だけ。ほかの日は変えない
  const shop = structuredClone(SHOPS['be-0963']);
  const before = convert(shop);
  shop.notice += '\n12/31～1/3は短縮営業\nCLOSE 24:00';
  const row = convert(shop);
  assert.equal(bandsOn(row, '2026-12-27'), bandsOn(before, '2026-12-27'));
  const table = tableOn(row, '2026-12-31');
  assert.ok(!table || table.bands.every((_, at) => pricesIn(table, at).every((price) => price === '?')));
});

test('休みの日付の行の下の時刻と、日付の行の下の曜日・全日の付いた時刻は、ふだんの時刻として読む', () => {
  const cases = { '1/1は店休日です\n23時閉店': 'OPEN-18:00 18:00-23:00', '1/1は休業いたします\n平日14時OPEN': '14:00-18:00 18:00-CLOSE', '12/31は短縮営業\n平日14時OPEN': '14:00-18:00 18:00-CLOSE' };
  for (const [text, bands] of Object.entries(cases)) {
    const shop = structuredClone(SHOPS['be-0963']);
    shop.notice += `\n${text}`;
    const row = convert(shop);
    if (row.status !== 'priced') { assert.match(row.detail, /band-edge/, text); continue; }
    const [from, to] = [/^(\d+:\d+)/.exec(bands)?.[1], /-(\d+:\d+)$/.exec(bands)?.[1]];
    const day = '2027-01-05'; // 平日。営業していない時間の帯に金額が無い
    const table = tableOn(row, day);
    if (!table) continue;
    for (const [at, band] of table.bands.entries()) {
      if ((from && band.to !== 'CLOSE' && band.to <= from) || (to && band.from >= to && band.from !== 'OPEN')) assert.ok(pricesIn(table, at).every((price) => price === '?'), `${text} ${band.from}`);
    }
    assert.ok(table.bands.some((band) => band.from === from || band.to === to), text);
  }
});

test('「OPEN⇒PM1:00」は閉店 13:00 と読まない', () => {
  assert.notEqual(withText('OPEN⇒PM1:00'), 'OPEN-13:00');
});
