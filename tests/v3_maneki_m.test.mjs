// まねきねこの読み方（scripts/v3/maneki.mjs）を 1 つにまとめたときに直した所の試験。公式には行かない。
// 見本は tests/fixtures/v3/maneki/ の実データの写しと、それを試験の中で書き換えた写し（独立の確かめで「文字を変えると誤った金額が確定で出る」と分かった形）。
// 期待する金額・帯・日は、公式の表の文字と座標から人が読んだもの。
// 実行: node --test tests/v3_maneki_m.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validateRow } from '../scripts/v3/lib.mjs';
import { convertShop, readPatternTable } from '../scripts/v3/maneki.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`./fixtures/v3/maneki/${name}.json`, import.meta.url), 'utf8'));
const idOf = (name) => `mn-${name}-store`;
const shops = {};
for (const file of ['shops', 'shops-a-20261224', 'shops-20261224b', 'shops-20261224', 'shops-m-20261224']) {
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
const periodOn = (row, date, part) => row.schedule[part].periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to));
// その日の表を「11:00-18:00 330 | 18:00-29:00 380」の形で返す。plan の中の行・客の区分は「/」で並べる。表が無い日は "?"
const on = (row, date, part = 'regular') => {
  assert.equal(row.status, 'priced', row.detail);
  const at = periodOn(row, date, part)?.table ?? row.schedule[part].base;
  if (!Number.isInteger(at)) return at;
  const table = row.tables[at];
  return table.plans.map((plan) => `${table.bands[plan.band].from}-${table.bands[plan.band].to} ${plan.rows.map((item) => item.prices.join('/')).join(' ')}`).join(' | ');
};
const unclear = (row, detail) => {
  assert.equal(row.status, 'unknown', 'priced のまま');
  assert.match(row.detail ?? '', detail);
};
const noticeOf = (row, part) => (row.notices ?? []).filter((notice) => notice.text.includes(part)).map((notice) => [notice.from, notice.to]);
const addNews = (text, date = '2026-12-20') => (shop) => { shop.news = [...(shop.news ?? []), { date, text }]; };
// 1 枚目の表の下（下端の注記の高さ）に注記を足す
const addNote = (text) => (shop) => shop.tables[0].push([text, 76, 775, 400, 785]);
const setToken = (shop, from, to, page = 0) => {
  const found = shop.tables[page].filter((token) => norm(token[0]) === norm(from));
  assert.ok(found.length > 0, `文字が無い: ${from}`);
  for (const token of found) token[0] = to;
};
const editNotice = (at, from, to) => (shop) => {
  assert.ok(shop.notices[at].text.includes(from), `告知に無い: ${from}`);
  shop.notices[at].text = shop.notices[at].text.replace(from, to);
};

// ---- 1 名様 ----

test('武雄店: お知らせに「1名様でご利用の場合…一般料金」とあれば 1 名様は "?"。複数名の金額は変えない', () => {
  const row = convert('takeo');
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  assert.equal(on(row, '2026-12-24'), '11:00-18:00 170/? | 18:00-29:00 290/?');
  assert.equal(on(row, '2026-12-28'), '11:00-18:00 330/? | 18:00-29:00 380/?');
  const without = convert('takeo', (shop) => { shop.news = []; });
  assert.equal(without.schedule.solo, undefined);
  for (const text of ['お一人様でご利用の場合は、料金が異なります。', '1名様でのご利用は30分50円増しとなります。', 'おひとり様は割増になります。']) {
    const other = convert('takeo', (shop) => { shop.news = [{ date: '2026-12-01', text }]; });
    assert.deepEqual(other.schedule.solo, { base: '?', periods: [] }, text);
    assert.deepEqual(other.tables, row.tables, text);
  }
  // 違わないと言う決まった文は、そのまま
  assert.deepEqual(convert('takeo', (shop) => { shop.news = [{ date: '2026-12-01', text: '・1名様利用時でも追加料金を頂くことは御座いません。' }]; }).schedule, without.schedule);
});

test('1 名様のお知らせは、期間の列・A〜C の暦の店にも掛ける（1 名様だけの表は外す）', () => {
  const text = '1名様でのご利用は30分50円増しとなります。';
  const before = convert('fuchinobe-kitaguchi');
  assert.equal(on(before, '2026-12-28', 'solo'), '11:00-18:00 1320 | 18:00-29:00 1650');
  const row = convert('fuchinobe-kitaguchi', addNews(text));
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  assert.equal(row.tables.length, 2);
  for (const date of ['2026-12-24', '2026-12-28']) assert.equal(on(row, date), on(before, date));
  assert.deepEqual(convert('sapporo-tonden', addNews(text)).schedule.solo, { base: '?', periods: [] });
});

// ---- カレンダーが 2 つ ----

test('カレンダーが 2 つある店: 日付とパターンが 1 日でも違えば店ごと不明。注記は両方を確かめる', () => {
  const row = convert('funabori-ekimae');
  assert.equal(on(row, '2026-12-28'), '11:00-18:00 550/? | 18:00-32:00 880/?');
  assert.equal(on(row, '2026-12-28', 'solo'), '11:00-18:00 605/? | 18:00-32:00 990/?');
  for (const page of [0, 1]) {
    // 12/28 の下の D を A に
    unclear(convert('funabori-ekimae', (shop) => {
      const raw = shop.tables[page];
      const date = raw.find((token) => norm(token[0]) === '12/28');
      const below = raw.filter((token) => norm(token[0]) === 'D' && token[2] > date[2] && token[2] - date[2] < 30 && Math.abs((token[1] + token[3]) - (date[1] + date[3])) < 30);
      assert.equal(below.length, 1);
      below[0][0] = 'A';
    }), /^calendars-differ/);
    unclear(convert('funabori-ekimae', (shop) => {
      const note = shop.tables[page].find((token) => norm(token[0]).startsWith('※特別料金期間中は'));
      note[0] = '※12月25日~1月3日は表の料金に100円追加となります';
    }), /^calendar-note/);
  }
  const second = shops[idOf('yanai')].shop.notices.length - 1;
  assert.equal(convert('yanai').status, 'priced');
  unclear(convert('yanai', (shop) => { shop.notices[second].text += ' ※12/25~1/3は30分100円追加'; }), /note/);
});

// ---- お知らせ ----

test('お知らせの決まった 1 文を除くのは、残りの文に料金・店舗への問い合わせなどの話が無いときだけ（三沢店）', () => {
  const only = (text) => (shop) => { shop.news = [{ date: '2026-12-08', text }]; };
  assert.equal(on(convert('misawa', only('年末年始も休まず営業します!')), '2026-12-31'), '11:00-18:00 440/? | 18:00-29:00 605/?');
  for (const text of [
    '年末年始も休まず営業します!室料は30分100円増しとなります。',
    '年末年始も休まず営業します!料金は店舗までお問い合わせください。',
    '年末年始も24時間営業です!ただし30分料金は表と異なります。',
  ]) unclear(convert('misawa', only(text)), /^notice-undated/);
});

test('営業時間のお知らせ: 決まった文の hours を使う店で、別のお知らせに営業時間と時刻があれば店ごと不明', () => {
  assert.deepEqual(convert('mihara-ekimae').hours.week.sun, ['09:00', '27:00']);
  unclear(convert('mihara-ekimae', addNews('12月より営業時間を日~木10:00~翌1:00に変更しました。')), /^news-hours/);
  unclear(convert('iruma'), /^news-hours/); // 金・祝前日だけの営業時間の文が別にある
});

test('年の無い開店の日は、お知らせの日付に近く曜日の合う年で決め、過ぎた告知は出さない。料金の話は今までどおり止める', () => {
  for (const [name, part] of [['kenkyu-gakuen-ekimae', 'OPEN予定'], ['sapporo-hiragishi', 'オープン'], ['fucyu-ekimae', '新規オープン'], ['morioka-odori-2nd', 'まふのみ']]) {
    const row = convert(name);
    assert.equal(row.status, 'priced', name);
    assert.deepEqual(noticeOf(row, part), [], name);
  }
  // 記事が 2027 年なら 6/4 は先の日（曜日は金曜）
  const ahead = convert('kenkyu-gakuen-ekimae', (shop) => { shop.news = [{ date: '2026-12-20', text: '6月4日(金)12時 OPEN予定!' }]; });
  assert.deepEqual(noticeOf(ahead, 'OPEN予定'), [['2027-06-04', '2027-06-04']]);
  // 料金の話は年を決めつけない: 記事が古くても、これからの同じ日を "?" にする
  const price = convert('kenkyu-gakuen-ekimae', (shop) => { shop.news = [{ date: '2025-12-20', text: '12月28日は特別料金となります' }]; });
  assert.equal(on(price, '2026-12-28'), '?');
});

test('お知らせの営業時間が帯より早く終わる店: 食い違う時間だけを "?" にし、お知らせの原文を notices に残す', () => {
  const row = convert('iwaki-yumoto');
  assert.deepEqual(noticeOf(row, '営業'), [[null, null]]);
  const without = convert('iwaki-yumoto', (shop) => { shop.news = []; });
  assert.equal(on(without, '2027-01-07'), '12:00-18:00 330/? | 18:00-31:00 400/?');
  assert.equal(on(row, '2027-01-07'), '12:00-18:00 330/? | 18:00-27:00 400/? | 27:00-31:00 ?/?');
  assert.equal(on(row, '2027-01-08'), '12:00-18:00 400/? | 18:00-29:00 450/? | 29:00-31:00 ?/?');
  // 帯の終わりより遅い・同じ営業時間なら足さない
  assert.deepEqual(noticeOf(convert('iwaki-yumoto', (shop) => { shop.news = [{ date: '2026-12-01', text: '毎日9時~翌7時まで営業しております。' }]; }), '営業'), []);
});

test('札幌白石2号店: 料金の話の無い宣伝の全文は完全一致のときだけ外す。金額は暦の記号の表', () => {
  const row = convert('sapporo-shiroishi-2nd');
  assert.equal(on(row, '2026-12-24'), '11:00-18:00 180/250 | 18:00-30:00 300/500');
  assert.equal(on(row, '2026-12-25'), '11:00-18:00 220/300 | 18:00-30:00 500/600');
  assert.equal(on(row, '2027-01-12'), '11:00-18:00 180/250 | 18:00-30:00 300/500');
  assert.deepEqual(row.schedule.solo, { base: '?', periods: [] });
  const changed = convert('sapporo-shiroishi-2nd', (shop) => {
    const notice = shop.news.find((item) => item.text.includes('年末年始など'));
    notice.text = notice.text.replace('年末年始など', '年末年始は別料金');
  });
  assert.equal(changed.status, 'unknown');
});

// ---- 時間が延びる話 ----

test('時間が延びる話は帯に入れず、原文を notices に残す', () => {
  for (const [name, part, span] of [
    ['kisarazu-ekimae', '24時間営業の場合、夜通常は翌6:59まで', ['2026-11-29', '2027-01-23']],
    ['tottori-yasunaga', '※週末は18:00~翌5:00', [null, null]],
    ['itako', '夜 通常 B、Dは 27時閉店 18:00~0:00', ['2026-11-29', '2027-01-23']],
    ['yachimata', '夜 通常 B、Dは 翌3時ま 18:00~翌2:00', ['2026-11-29', '2027-01-23']],
    ['kiyamachidori', '12月25日、26日、31日~1月2日は19:00~翌8:00', ['2026-12-25', '2027-01-02']],
    ['fuchinobe-kitaguchi-2nd', '金・土・祝前日は18:00~翌5:00', [null, null]],
    ['takamatsu-kawaramachi', '金土祝前は翌5:00まで営業', [null, null]],
    ['takamatsu-kawaramachi', '土日祝は11:00~18:00', [null, null]],
  ]) {
    const found = noticeOf(convert(name), part);
    assert.ok(found.length > 0, `${name}: ${part}`);
    assert.deepEqual(found[0], span, `${name}: ${part}`);
  }
  // フリータイムだけの話は残さない
  assert.deepEqual(noticeOf(convert('sapporo-hiragishi'), 'フリータイムは20:00まで'), []);
});

// ---- 注記の言い回し ----

test('30 分の料金・区分・時間に触れる注記は、言い回しが違っても捨てずに止める', () => {
  assert.equal(on(convert('toyokawa-kou'), '2027-01-03'), '?');
  // 公式の注記は「※1月3日のみ「まふ・夜フリータイム」が翌2時」「、「時間制」が翌3時までとなります」の 2 つの文字に分かれている
  const isHead = (token) => norm(token[0]).startsWith('※1月3日のみ');
  const isTail = (token) => norm(token[0]).startsWith('、「時間制」が');
  const rewrite = (head, tail) => (shop) => {
    const raw = shop.tables[0];
    raw.find(isHead)[0] = head;
    raw.find(isTail)[0] = tail;
  };
  const head = norm(shops[idOf('toyokawa-kou')].shop.tables[0].find(isHead)[0]);
  const tail = norm(shops[idOf('toyokawa-kou')].shop.tables[0].find(isTail)[0]);
  for (const [first, second] of [
    [head.replace('が翌2時', 'は翌2時'), tail.replace('が翌3時', 'は翌3時')],
    [head.replace('1月3日のみ', '1月3日(日)のみ'), tail],
    [head.replace('1月3日のみ', '1月3日は'), tail],
    [head, tail.replace('までとなります', 'で終了です')],
    ['※1月3日のみ「時間制」が翌3時', '、「まふ・夜フリータイム」が翌2時までとなります'],
    [head.replace('1月3日のみ', '12月31日、1月1日のみ'), tail],
    ['※12/31~1/3は朝うた・時間制ともに', '30分100円増となります'],
  ]) {
    const row = convert('toyokawa-kou', rewrite(first, second));
    if (row.status === 'priced') {
      for (const date of first.includes('12月31日') ? ['2026-12-31', '2027-01-01'] : ['2027-01-03']) assert.equal(on(row, date), '?', `${first}${second} ${date}`);
    } else assert.match(row.detail, /^pattern-/);
  }
  for (const added of ['※朝うた・昼・夜とも30分100円増', '※12/29、30は昼フリータイム・時間制ともK料金となります', '※12/29、30は昼フリータイム・時間制ともC料金となります']) {
    unclear(convert('gotemba', addNote(added)), /^pattern-note/);
  }
  unclear(convert('kanazawa-moroe', addNote('※12/21~12/24はZEROカラ・夜とも週末料金となります')), /^pattern-note/);
});

test('行と行の間の「※」の文字は、どちらの行に入っても注記として確かめる（佐世保大塔店）', () => {
  const at = shops[idOf('sasebo-daito')].shop.tables[0].filter((token) => norm(token[0]).startsWith('※金土祝前は'));
  assert.equal(at.length, 1);
  // 見本から省いてある次の行（夜フリータイム。載せない行）を、公式の表の位置に戻す
  const nextRow = [['18:00', 150, 462.9], ['夜', 97, 472.1], ['1回利用', 210, 472.1], ['1500円', 280, 481.6], ['1980円', 345, 481.6], ['1980円', 410, 481.6], ['2200円', 474, 481.6], ['フリー', 89, 490.3], ['ごと', 223, 490.3]]
    .map(([text, x, y]) => [text, x, y - 4.5, x + 18, y + 4.5]);
  assert.deepEqual(convert('sasebo-daito', (shop) => shop.tables[0].push(...nextRow)).tables, convert('sasebo-daito').tables);
  for (const text of ['※金土祝前は翌1:00まで', '※金土祝前は30分100円増']) {
    for (const down of [0, 1, 3, 6]) {
      const row = convert('sasebo-daito', (shop) => {
        shop.tables[0].push(...nextRow);
        const token = shop.tables[0].find((item) => norm(item[0]) === norm(at[0][0]));
        token[0] = text; token[2] += down; token[4] += down;
      });
      assert.equal(row.status, 'unknown', `${text} を ${down} 下げる`);
    }
  }
});

test('営業時間の行があるのに読めないときは不明（徳山平和通り店から「実施時間」を消す）', () => {
  assert.equal(on(convert('tokuyama-heiwadori'), '2026-12-17').split(' | ')[1], '18:00-29:00 520/?'); // A の日。営業は翌5:00 まで
  unclear(convert('tokuyama-heiwadori', (shop) => {
    const found = shop.tables[0].filter((token) => norm(token[0]).includes('実施時間'));
    assert.ok(found.length > 0);
    for (const token of found) token[0] = token[0].normalize('NFKC').replace(/実施時間/g, '') || '・';
  }), /^pattern-/);
});

test('列の見出しの曜日の語（A平日・B金・C土日）と暦の日の曜日が合わない日は "?"', () => {
  const plain = convert('gotemba');
  const row = convert('gotemba', (shop) => {
    for (const [from, to] of [['A', 'A平日'], ['B', 'B金'], ['C', 'C土日']]) setToken(shop, from, to, shop.tables.findIndex((page) => (page ?? []).some((token) => norm(token[0]) === from)));
  });
  let same = 0;
  let doubt = 0;
  for (const period of plain.schedule.regular.periods.filter((item) => Number.isInteger(item.table) && item.to)) {
    const label = /パターン([A-Z])/.exec(period.label)?.[1];
    for (let day = Date.parse(period.from); day <= Date.parse(period.to); day += 86400000) {
      const date = new Date(day).toISOString().slice(0, 10);
      const week = new Date(day).getUTCDay();
      const holiday = ['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-11'].includes(date);
      if (holiday) continue;
      const fits = { A: week >= 1 && week <= 5, B: week === 5, C: week === 0 || week === 6 }[label] ?? true;
      assert.equal(on(row, date) === '?', !fits, `${date} ${label}`);
      if (fits) { assert.equal(on(row, date), on(plain, date)); same += 1; } else doubt += 1;
    }
  }
  assert.ok(same > 0 && doubt > 0, `${same} ${doubt}`);
});

// ---- 行の枠・マスの中の時刻 ----

test('金額のマスの中の時刻は「まで」が付くときだけ終わりとして読む（土浦港北店）', () => {
  const raw = structuredClone(slotTables[idOf('tsuchiura-kohoku')]);
  assert.equal(readPatternTable(raw).reason, undefined);
  const start = raw.filter((token) => norm(token[0]) === '18:00');
  const cell = raw.filter((token) => norm(token[0]) === '翌4:00まで');
  assert.ok(start.length > 0 && cell.length > 0);
  cell[0][0] = '20:00';
  const height = cell[0][4] - cell[0][2];
  cell[0][2] = start.at(-1)[2];
  cell[0][4] = cell[0][2] + height;
  assert.ok(readPatternTable(raw).reason, '20:00 を帯の終わりとして読んだ');
  // 佐野大橋店: マスの中に「まで」の無い時刻がある
  unclear(convert('sano-ohashi'), /^pattern-row-note 夜/);
});

test('載せない行の中でも、通常の料金に触れる文は止め、キッズルームの別料金は notices に残す', () => {
  const swap = (name, change = () => {}) => convert('gotemba', (shop) => {
    const raw = structuredClone(slotTables[idOf(name)]);
    change(raw);
    shop.tables[shop.tables.findIndex((page) => (page ?? []).some((token) => norm(token[0]).includes('パターンごと料金')))] = raw;
  });
  const uozu = structuredClone(slotTables[idOf('uozu')]);
  assert.equal(readPatternTable(uozu).reason, undefined);
  const skipped = uozu.find((token) => norm(token[0]) === '昼3時間'); // 載せない行（昼3時間パック）
  uozu.push(['昼通常・夜通常は土日祝50円増し', 250, skipped[2], 420, skipped[4]]);
  const read2 = readPatternTable(uozu);
  assert.ok(read2.reason || (read2.notes ?? []).some((text) => text.includes('50円増し')), '黙って捨てた');
  unclear(swap('uozu', (raw) => raw.push(['昼通常・夜通常は土日祝50円増し', 250, skipped[2], 420, skipped[4]])), /50円増し/);
  // 綾瀬寺尾店の、最後の行（まふ）と「※表記は…」の間の文
  const kids = [['まふ', 87, 619.8, 103, 628.8], ['1000円', 262, 619.8, 290, 628.8], ['1,000円', 328, 619.8, 356, 628.8], ['1,650円', 392, 619.8, 420, 628.8], ['1,650円', 456, 619.8, 484, 628.8],
    ['ドリンクバー', 77, 661, 120, 670], ['580円', 178, 661, 205, 670], ['キッズルーム', 77, 681.2, 122, 690.2], ['30分あたり(月~金)385円', 178, 681.2, 380, 690.2], ['、(土日祝)495円', 391, 681.2, 470, 690.2]];
  const ayase = swap('ayase-terao', (raw) => raw.push(...kids));
  assert.equal(ayase.status, 'priced', ayase.detail);
  assert.deepEqual(noticeOf(ayase, 'キッズルーム30分あたり(月~金)385円、(土日祝)495円'), [[ayase.notices[0].from, ayase.notices[0].to]]);
});

test('夜通常の終わりが無い表で、次の行の始まりを終わりとして取り込まない（魚津店）', () => {
  // 行の境（421.8）より上に来る形は、以前からの作りで見分けられない（公式の表には無い）
  for (const y of [423, 424, 425, 432]) {
    const raw = structuredClone(slotTables[idOf('uozu')]).filter((token) => norm(token[0]) !== '翌3:00');
    // 夜通常の次の行（夜フリータイム。公式の表の高さ）。始まりの時刻だけを y に置く
    const next = [['夜', 98, 432], ['23:00', 150, y], ['1回利用', 211, 441.2], ['フリー', 90, 450.6], ['1800円', 280, 450.6], ['2300円', 345, 450.6], ['2600円', 409, 450.6], ['2900円', 474, 450.6], ['ごと', 224, 459.4], ['タイム', 89, 468.9], ['翌3:00', 147, 468.9]];
    raw.push(...next.map(([text, x, at]) => [text, x - 10, at - 4.5, x + 10, at + 4.5]));
    const read2 = readPatternTable(raw);
    const nights = (read2.rows ?? []).map((row) => row.window?.to);
    assert.ok(read2.reason || !nights.includes('23:00'), `y=${y}: 夜が 23:00 まで`);
  }
});

test('昼の行が朝うたの行とつながって落ちていた店（名護十字路店・飯田橋東口2号店）は、昼も出す', () => {
  const nago = convert('nago-jujiro');
  const days = new Set(nago.tables.map((table) => table.plans.filter((plan) => table.bands[plan.band].from === '12:00').map((plan) => plan.rows[0].prices[0]).join()));
  assert.deepEqual([...days].sort(), ['209', '275', '330', '450']);
  for (const table of nago.tables) assert.equal(table.bands[0].to, '18:00');
  const iidabashi = convert('iidabashi-higashiguchi-2nd');
  for (const table of iidabashi.tables) assert.deepEqual([table.bands[0].from, table.bands[0].to, table.plans[0].rows[0].prices[0]], ['12:00', '18:00', 396]);
});

// ---- 統合で初めて読めた店 ----

test('岡崎上地店: 公式の表の文字と座標から読んだ金額（甲府駅前店は、暦の昼と夜の印がどの日のものか決まらないので不明）', () => {
  unclear(convert('kofu-ekimae'), /^calendar-note/);
  const okazaki = convert('okazaki-ueji');
  assert.equal(on(okazaki, '2026-12-24'), '11:00-18:00 250/? | 18:00-31:00 350/?'); // A
  assert.equal(on(okazaki, '2026-12-13'), '11:00-18:00 300/? | 18:00-31:00 450/?'); // B
  assert.equal(on(okazaki, '2026-12-25'), '11:00-18:00 350/? | 18:00-31:00 500/?'); // D
  // C の昼は金曜 250 円・土日 350 円
  const c = okazaki.tables[periodOn(okazaki, '2026-12-18', 'regular').table];
  assert.deepEqual(c.plans[0].rows.map((item) => [item.days.join('+'), item.prices[0]]), [['fri', 250], ['sat+sun', 350], ['hol', '?'], ['rest', '?']]);
  assert.deepEqual(c.plans[1].rows.map((item) => item.prices[0]), [500]);
});

// ---- 期間の列・A〜C の暦 ----

test('淵野辺北口店・2号店: 12/26〜1/11 の金額（1 名の夜 1,650 円）と「ドリンクバー無料」の原文', () => {
  for (const [name, end] of [['fuchinobe-kitaguchi', '29:00'], ['fuchinobe-kitaguchi-2nd', '24:00']]) {
    const row = convert(name);
    assert.equal(on(row, '2026-12-25'), `11:00-18:00 660 | 18:00-${end} 880`);
    assert.equal(on(row, '2026-12-25', 'solo'), `11:00-18:00 990 | 18:00-${end} 1320`);
    assert.equal(on(row, '2026-12-26'), `11:00-18:00 880 | 18:00-${end} 1100`);
    assert.equal(on(row, '2027-01-11', 'solo'), `11:00-18:00 1320 | 18:00-${end} 1650`);
    assert.equal(on(row, '2027-01-12'), '?');
    assert.equal(row.drink_bar, '?');
    assert.equal(noticeOf(row, 'ドリンクバー無料').length, 1);
  }
});

test('30 分の表に無い期間の見出しは、プラン名の近くにあるときだけ「載せないプラン」とみなす（豊田北口店・橋本北口2号店）', () => {
  const plain = convert('toyoda-kitaguchi');
  assert.notEqual(on(plain, '2026-12-31'), '?');
  for (const text of ['30分 会員 12月31日~1月3日 880 円 1 ,320 円', '円 12月31日~1月3日 円 1 ,200 円', '30分 12月31日~1月3日 会員 990 円']) {
    const row = convert('toyoda-kitaguchi', (shop) => { shop.notices.find((notice) => notice.table || notice.text.includes('30分')).text += ` ${text}`; });
    if (row.status === 'priced') for (const part of ['regular', 'solo']) for (const date of ['2026-12-31', '2027-01-03']) assert.equal(on(row, date, part), '?', `${text} ${part} ${date}`);
  }
  assert.equal(convert('hashimoto-kitaguchi-2nd').status, 'unknown');
});

test('橋本北口店: 「ひとりカラオケ/一般」の列は 1 名様の会員・一般とも同じ金額', () => {
  const row = convert('hashimoto-kitaguchi');
  assert.equal(on(row, '2026-12-24', 'solo'), '11:00-18:00 750/750 | 18:00-31:00 1250/1250');
});

test('A〜C の暦の下の、決まった文に無い日付・時刻・開店・営業時間の文は店ごと止める（札幌平岸店）', () => {
  assert.equal(convert('sapporo-hiragishi').status, 'priced');
  const at = shops[idOf('sapporo-hiragishi')].shop.notices.findIndex((notice) => notice.text.includes('カレンダー'));
  assert.ok(at >= 0);
  for (const text of ['※1月1日は12:00開店となります', '1/1は12:00オープン', '12月31日は営業時間が異なります']) {
    const row = convert('sapporo-hiragishi', editNotice(at, 'カレンダー', `カレンダー ${text} `));
    assert.deepEqual([row.status, row.reason], ['unknown', 'notice_unclear'], text);
    const end = convert('sapporo-hiragishi', (shop) => { shop.notices[at].text += ` ${text}`; });
    assert.deepEqual([end.status, end.reason], ['unknown', 'notice_unclear'], text);
  }
});

test('札幌屯田店: 早く閉まる日の告知は、見つけた文だけを載せる', () => {
  const found = convert('sapporo-tonden').notices.filter((notice) => notice.text.includes('12月31日') && notice.text.includes('3:00'));
  assert.equal(found.length, 1);
  assert.ok(!/アプリ会員|円/.test(found[0].text), found[0].text);
});
