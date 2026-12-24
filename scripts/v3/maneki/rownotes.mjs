// まねきねこのパターンの表で、昼通常・夜通常の行の中に書かれた注記の読み方（2026-12-24。決まりは POLICIES 7 章「行の注記の読み方」）。
//
// 時間帯の欄と、列ごとの金額のマスを、上から読んだ文字が下の決まった形と完全に一致するときだけ読む。1 つでも知らない文字があれば null を返し、
// 今までどおり店ごと不明（notice_unclear / pattern-row-note）になる。金額が当たると言い切れない時間・曜日・列は "?" にして残す（黙って落とさない）。
// 店の id では分けない。
import { minutesToClock, WEEK } from '../lib.mjs';
import { rowMarks } from './cell-times.mjs';

const MAX_SLOT_PRICE = 1999; // maneki.mjs と同じ（30 分の料金の上限）
const DAY = 1440;
const MON_THU = ['mon', 'tue', 'wed', 'thu'];
const DAY_OF = { 月: 'mon', 火: 'tue', 水: 'wed', 木: 'thu', 金: 'fri', 土: 'sat', 日: 'sun' };
const centerX = (token) => (token.left + token.right) / 2;
const centerY = (token) => (token.top + token.bottom) / 2;
const allDay = (price) => [{ label: '全日', days: [...WEEK], price }];

// 表の題の、決まった語を除いた残り（maneki.mjs の EXACT_TITLES に足す）
export const PAREN_SOLO_TITLE = '()はヒトカラ料金';
export const RED_SOLO_TITLE = '※は赤文字で表示'; // 「※お一人様料金は赤文字で表示」から、題の決まった語を除いた残り
const RED_SOLO_TEXT = '※お一人様料金は赤文字で表示';
export const ROW_TITLES = [
  [PAREN_SOLO_TITLE, {}], // 括弧の金額は 1 名様（parenSoloRead）
  // 文字の色は記録に無い。1 名様は "?"（2 名様以上の表とみなす）。金額が 2 つあるマスは、どちらが赤か決まらないので "?"（readCell の twoPrices）
  [RED_SOLO_TITLE, { kind: 'group' }],
  ['(朝うたのみドリンクバーオーダー制)', {}], // 載せないプランだけの話。前の「※ワンドリンクオーダー制」が 30 分の料金の条件
  // 載せないプランだけがドリンクバー付き。30 分の料金の飲み物の条件は書いていない
  ['(3時間パック、まふ、深夜フリーはDB付き)', {}],
  // 違いは、金額のあるマスの全部に「(14時~)」「(翌5時まで)」と書いてあるときだけ決まる（everyCellTimed）。1 つでも無ければ、題を読めないものとする
  ['(※営業時間により時間に違いがございます。)', { cellTimes: true }],
];
// 表の下の注記（maneki.mjs の EXACT_NOTES に足す）
export const ROW_NOTES = [
  ['※非会員の場合30分毎220円、フリータイム660円別途追加料金が発生いたします', ['nonMember']], // 一般は常に "?"。会員の金額は変わらない
  ['※12/25~1/4、1/9~1/11の期間まふは休止とさせていただきます', []], // 載せないプランだけの話
];

// 行の中の文字を上から 1 行ずつ、行の中は左から
function linesOf(tokens, gap = 3) {
  const lines = [];
  for (const token of [...tokens].sort((a, b) => centerY(a) - centerY(b))) {
    const last = lines.at(-1);
    if (last && centerY(token) - last.y <= gap) last.tokens.push(token);
    else lines.push({ y: centerY(token), tokens: [token] });
  }
  return lines.map((line) => line.tokens.sort((a, b) => a.left - b.left).map((token) => token.text).join(''));
}

// 時刻（「翌3:00」「3時」「5:00」）→ 分。始まり from 以前の時刻は次の日。翌日の正午より後なら null
function endOf(text, from) {
  const m = /^(翌)?(\d{1,2})(?::(\d{2})|時)$/.exec(text ?? '');
  if (!m || Number(m[2]) > 24 || Number(m[3] ?? 0) > 59) return null;
  let value = Number(m[2]) * 60 + Number(m[3] ?? 0);
  if (m[1] || value <= from) value += DAY;
  return value > from && value <= DAY + 12 * 60 ? value : null;
}
const startOf = (text) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text ?? '');
  const value = m ? Number(m[1]) * 60 + Number(m[2]) : null;
  return value !== null && Number(m[2]) < 60 && value >= 300 && value < DAY ? value : null;
};

const T = String.raw`翌?\d{1,2}(?::\d{2}|時)`;
// 日によって終わりが違う（どの日が遅いかは決めない）: 早い終わりまでが金額、その後は "?"
const TWO_ENDS = [
  /^(翌\d{1,2}時)or(\d{1,2}時)$/, // 「翌3時or5時」
  new RegExp(`^(${T})\\|または(${T})$`), // 「2:00」「または3:00」
  /^(翌\d{1,2}:\d{2})\|(翌\d{1,2}:\d{2})$/, // 「18:00~」「翌3:00」「翌5:00」
  /^(翌\d{1,2}:\d{2})\|\(週末・年末年始(翌\d{1,2}:)\|?(\d{2})\)$/, // 「翌5:00」「(週末・年末年始翌7:00)」
  /^平日(翌\d{1,2}:\d{2})\|週末(翌\d{1,2}:\d{2})$/,
  /^(翌\d{1,2}:\d{2})\|週末\|\d{1,2}日~\d{1,2}日\|(翌\d{1,2}:\d{2})$/, // 「翌5:00」「週末」「25日~4日」「翌7:00」
];

// 時間帯の欄。{ from（全部の列が始まっている時刻）, first（いちばん早い始まり）, to, late（遅い終わり。無ければ null）,
// byLabel（列 → 終わり）, special（この読み方だけの形か）, before（原文に出さない、前の行の時刻の数） } か null
function readTimes(lines, labels, lateNote) {
  // 「B・D/11:00」「A・C/12:00」: 列で始まりが違う。どの列も書かれていること。いちばん遅い始まりからが金額、それより前は "?"
  const heads = [];
  while (lines.length && /^[A-Z](?:・[A-Z])*\/\d{1,2}:\d{2}$/.test(lines[0])) heads.push(lines.shift());
  let from;
  let first;
  // 前の行（朝うた）の終わり「B・D/12:00」が上の端に入ったもの。どの列もその後にもう一度書かれている。金額は遅い始まりから置くが、原文には出さない
  const columnsOf = (list) => list.flatMap((text) => text.split('/')[0].split('・'));
  let before = 0;
  while (before < heads.length && columnsOf([heads[before]]).every((label) => columnsOf(heads.slice(before + 1)).includes(label))) before += 1;
  if (heads.length) {
    const starts = heads.map((text) => startOf(text.split('/')[1]));
    const named = new Set(columnsOf(heads));
    if (starts.some((value) => value === null) || labels.some((label) => !named.has(label))) return null;
    from = Math.max(...starts);
    first = Math.min(...starts);
  } else {
    from = startOf((lines.shift() ?? '').replace(/~$/, ''));
    first = from;
  }
  if (from === null || !lines.length) return null;
  const base = { from, first, late: null, byLabel: null, special: heads.length > 0, before };
  const text = lines.join('|');
  const one = endOf(text, from);
  if (one !== null) {
    if (lateNote === null) return { ...base, to: one };
    const late = endOf(lateNote, from);
    return late !== null && late > one ? { ...base, to: one, late, special: true } : null;
  }
  if (lateNote !== null) return null;
  for (const pattern of TWO_ENDS) {
    const m = pattern.exec(text);
    if (!m) continue;
    const to = endOf(m[1], from);
    const late = endOf(m[3] === undefined ? m[2] : m[2] + m[3], from);
    return to !== null && late !== null && to < late ? { ...base, to, late, special: true } : null;
  }
  // 「翌7:00」「A・D・G・H・Kは翌5:00」: 書かれた列だけ終わりが違う
  const some = /^(翌\d{1,2}:\d{2})\|([A-Z](?:・[A-Z])*)は(翌\d{1,2}:\d{2})$/.exec(text);
  if (some) {
    const [to, other] = [endOf(some[1], from), endOf(some[3], from)];
    const names = some[2].split('・');
    if (to === null || other === null || new Set(names).size !== names.length || names.some((name) => !labels.includes(name))) return null;
    return { ...base, to, byLabel: new Map(names.map((name) => [name, other])), special: true };
  }
  // 「3:00」「②③は」「5:00」: 丸数字は列の「通常②」「通常③」（withCircled が元の文字のまま渡す）。元の文字が「23は」なら読まない
  const circled = /^(\d{1,2}:\d{2})\|([①-⑨]+)は\|(\d{1,2}:\d{2})$/.exec(text);
  if (circled) {
    const [to, other] = [endOf(circled[1], from), endOf(circled[3], from)];
    const names = [...circled[2]].map((char) => `通常${char.normalize('NFKC')}`);
    if (to === null || other === null || other <= to || new Set(names).size !== names.length || names.some((name) => !labels.includes(name))) return null;
    return { ...base, to, byLabel: new Map(names.map((name) => [name, other])), special: true };
  }
  return null;
}

const YEN = String.raw`(\d{1,3}(?:,\d{3})*)円`;
const DATES = String.raw`\d{1,2}\/\d{1,2}(?:・\d{1,2}(?:\/\d{1,2})?)*`;
const START_NOTE = new RegExp(`^${YEN}\\((|${DATES}(?:以外)?は|金曜のみ)(\\d{1,2})時~\\)$`);
const END_NOTE = new RegExp(`^${YEN}\\((|${DATES}(?:以外)?は)(翌\\d{1,2})時まで\\)$`);
// 書いていない曜日・祝日・祝前日。祝日・祝前日は、曜日の金額の話に入るか決まらない
const OTHERS = [
  { label: '祝日・祝前日（公式の表に無い）', days: ['hol', 'pre_hol'], price: '?' },
  { label: 'ほかの曜日（公式の表に無い）', days: ['rest'], price: '?' },
];

// 1 つのマス。{ price } のほかに rows（曜日の行）・solo（1 名様の金額）・from（始まり）・to（終わり）・fromUnsure・toUnsure（一部の日だけ違う）・
// after（この時刻まで "?" を続ける）。読めなければ null
function readCell(tokens, { from, to, parens, twoPrices }) {
  const lines = linesOf(tokens);
  const text = lines.join('|');
  const joined = lines.join('');
  const yen = (value) => {
    const price = Number(value.replace(/,/g, ''));
    if (price > MAX_SLOT_PRICE) return null;
    // 0 円（使わないパターンの欄に残ったひな形の値かもしれない）と 1〜9 円（切れた金額）は "?"
    return price < 10 ? '?' : price;
  };
  const priced = (value, more = {}) => {
    const price = yen(value);
    return price === null ? null : { price, ...more };
  };
  let m;
  if (!lines.length) return { price: '?' };
  if (/^(?:未実施|実施なし|実施無し?)$/.test(text)) return { price: null };
  if ((m = new RegExp(`^${YEN}$`).exec(text))) return priced(m[1]);
  // 「385円」「(435円)」: 「赤文字」とだけある表は、どちらが 1 名様の金額か決まらない
  if (twoPrices && new RegExp(`^${YEN}\\|\\(${YEN}\\)$`).test(text)) return { price: '?', special: true };
  // 括弧の金額が 1 名様と題に書いてある表だけ
  if (parens && (m = new RegExp(`^${YEN}\\|\\(${YEN}\\)$`).exec(text))) {
    const solo = yen(m[2]);
    return solo === null ? null : priced(m[1], { solo, special: true });
  }
  // 「450円」「※~」「翌1:00」: この列の終わり
  if ((m = new RegExp(`^${YEN}\\|※~\\|(翌\\d{1,2}:\\d{2})$`).exec(text))) {
    const end = endOf(m[2], from);
    return end === null ? null : priced(m[1], { to: end, special: true });
  }
  // 「翌3:00」「550円」（「まで」が無い）: 行の終わりより遅い時刻なら、始まりではありえない。行の終わりまでが金額、その時刻までは "?"。
  // 行の終わりより早い時刻は、終わりか始まりか決まらないので読まない（佐野大橋店）
  m = new RegExp(`^(?:(翌\\d{1,2}:\\d{2})\\|${YEN}|${YEN}\\|(翌\\d{1,2}:\\d{2}))$`).exec(text);
  if (m) {
    const at = endOf(m[1] ?? m[4], from);
    return at !== null && at > to ? priced(m[2] ?? m[3], { after: at, special: true }) : null;
  }
  // 「金」「370円」「土日」「390円」・「平日/510円」「金曜/610円」・「平:220円」「週:490円」・「170円」「土日320円」・「350円」「金土日」「520円」
  const days = (list) => [...list].map((char) => DAY_OF[char]);
  const daily = (items) => {
    const seen = new Set();
    const rows = [];
    for (const [label, keys, value] of items) {
      const price = value === '?' ? '?' : yen(value);
      if (price === null || !keys.length || keys.some((key) => !key || seen.has(key)) || new Set(keys).size !== keys.length) return null;
      keys.forEach((key) => seen.add(key));
      rows.push({ label, days: keys, price });
    }
    return { price: '?', rows: [...rows, ...(seen.size === 7 ? OTHERS.slice(0, 1) : OTHERS).map((row) => ({ ...row, days: [...row.days] }))], special: true };
  };
  if ((m = new RegExp(`^([月火水木金土日]+)\\|${YEN}\\|([月火水木金土日]+)\\|${YEN}$`).exec(text))) return daily([[m[1], days(m[1]), m[2]], [m[3], days(m[3]), m[4]]]);
  if ((m = new RegExp(`^平日\\/${YEN}\\|金曜\\/${YEN}$`).exec(text))) return daily([['平日（金曜を除く）', MON_THU, m[1]], ['金', ['fri'], m[2]]]);
  // 「平」「週」（平日・週末）: 金曜・日曜がどちらかは書いていない。月〜木は平日。土日の金額も置かない（「週末」がどの曜日かは決めない）
  if ((m = new RegExp(`^平:${YEN}\\|週:${YEN}$`).exec(text))) return yen(m[2]) === null ? null : daily([['平日（月〜木）', MON_THU, m[1]]]);
  // 曜日の付かない金額は、曜日の付いた金額の日のほか
  if ((m = new RegExp(`^${YEN}\\|(土日|金土日)\\|?${YEN}$`).exec(text))) {
    const named = days(m[2]);
    return daily([[`${m[2]}以外`, WEEK.filter((day) => !named.includes(day)), m[1]], [m[2], named, m[3]]]);
  }
  // 「280円」「(14時~)」・「380円」「(12/5・6以外は14時~)」: 一部の日だけの話なら、その時刻までは "?"
  if ((m = START_NOTE.exec(joined))) {
    const start = startOf(`${m[3]}:00`);
    return start === null || start <= from || start >= to ? null : priced(m[1], { from: start, fromUnsure: m[2] !== '', special: true });
  }
  if ((m = END_NOTE.exec(joined))) {
    const end = endOf(`${m[3]}時`, from);
    return end === null || end >= to ? null : priced(m[1], { to: end, toUnsure: m[2] !== '', special: true });
  }
  return null;
}

// 前の行（朝うた）の終わりの時刻が、この行の上の端に入ったもの（「12:00」「11:00」「18:00」）を外す。
// 行の名前が 2 つ目と 3 つ目の時刻の真ん中にあり、1 つ目が 2 つ目より遅いときだけ（この行の始まりと終わりは 2 つ目と 3 つ目）
function withoutEdgeClock(row, timeLeft) {
  const times = [...row.times].sort((a, b) => centerY(a) - centerY(b));
  const names = [...row.used].filter((token) => centerX(token) < timeLeft && !token.text.startsWith('※'));
  if (times.length !== 3 || !names.length || row.others.some((token) => centerX(token) >= timeLeft && times.some((time) => Math.abs(centerX(time) - centerX(token)) < 20))) return [...row.times];
  const [first, second] = times.map((token) => startOf(token.text));
  const middle = (Math.min(...names.map(centerY)) + Math.max(...names.map(centerY))) / 2;
  if (first === null || second === null || first <= second || Math.abs(middle - (centerY(times[1]) + centerY(times[2])) / 2) > 4) return [...row.times];
  return times.slice(1);
}

// 丸数字の「②③は」は、文字をそろえる（NFKC）と「23は」になり、23 日の話と見分けが付かない。その文字だけ、元の文字のままにする
function withCircled(time, raw) {
  return time.map((token) => {
    const written = raw.find(([, left, top]) => left === token.left && top === token.top)?.[0].replace(/\s+/g, '') ?? '';
    return /^[①-⑨]+は$/.test(written) ? { ...token, text: written } : token;
  });
}

// 題に「営業時間により時間に違いがございます」とある表（cellTimes）: 昼通常・夜通常の、金額のあるマスの全部に時間が書いてあるか
export const everyCellTimed = (out) => out.every((row) => row.timed);

// 昼通常・夜通常の 1 行。{ group, window, cells, parts, timed, later?, solo? }（maneki.mjs の readSplitSlot と同じ形。solo は列ごとの 1 名様の金額、
// timed は金額のあるマスの全部に始まりか終わりが書いてあるか）か null
export function readNoteRow(row, group, { labels, centers, spacing, timeLeft, unitLeft, tokens, raw }) {
  // 行の枠（始まりと終わりの時刻の間）で読んだとき、枠のすぐ上の「30分」が単位から外れることがある（「18:00~」「翌3:00」「翌5:00」の行）
  const colLeft = centers[0] - spacing / 2;
  const above = tokens.filter((token) => centerY(token) > row.top && centerY(token) <= row.end && centerX(token) >= unitLeft && centerX(token) < colLeft
    && !row.used.has(token) && !row.others.includes(token));
  const units = [...above, ...row.units];
  if (row.stray || !units.some((token) => /^30分(?:ごと|毎)?$/.test(token.text)) || units.some((token) => !/^(?:30分|ごと|毎|30分ごと|30分毎)$/.test(token.text))) return null;
  const parens = tokens.some((token) => token.text === PAREN_SOLO_TITLE);
  const twoPrices = tokens.some((token) => token.text === RED_SOLO_TEXT);
  const time = withoutEdgeClock(row, timeLeft);
  const own = labels.map((_, i) => [...row.cells[i]]);
  let lateNote = null;
  for (const token of row.others) {
    // 行の名前の下の「※週末は翌5時まで」
    const late = centerX(token) < timeLeft ? /^※週末は(翌\d{1,2}時)まで$/.exec(token.text) : null;
    if (late && lateNote === null && group === '夜') { lateNote = late[1]; continue; }
    if (centerX(token) >= timeLeft && centerX(token) < unitLeft) { time.push(token); continue; }
    const column = centers.findIndex((x) => Math.abs(x - centerX(token)) <= spacing * 0.45);
    if (column < 0) return null;
    own[column].push(token);
  }
  const timeLines = linesOf(withCircled(time, raw));
  const times = readTimes([...timeLines], labels, lateNote);
  if (!times) return null;

  const cells = [];
  const parts = [];
  const solo = [];
  const unsure = []; // 一部の日だけ始まり・終わりが違うマスの原文
  let timed = true;
  let special = times.special;
  for (const [i, label] of labels.entries()) {
    const to = times.byLabel?.get(label) ?? times.to;
    const cell = readCell(own[i], { from: times.from, to, parens, twoPrices });
    if (!cell) return null;
    // 列ごとの始まり・終わりは、時間帯の欄が 1 つの始まりと終わりだけのときに読む（どちらの終わりのことか決まらないため）
    if ((cell.from !== undefined || cell.to !== undefined || cell.after !== undefined) && (times.special || times.byLabel)) return null;
    special ||= Boolean(cell.special);
    if (cell.price !== null && cell.from === undefined && cell.to === undefined) timed = false;
    if (cell.fromUnsure || cell.toUnsure || cell.after !== undefined) unsure.push(`${label} ${linesOf(own[i]).join(' ').replace(/(?<=\([^)]*) /g, '')}`);
    const price = cell.rows ? '?' : cell.price;
    const rows = cell.rows ?? allDay(price);
    const list = [];
    const add = (start, end, value) => { if (start < end) list.push({ window: { from: minutesToClock(start), to: minutesToClock(end) }, rows: value }); };
    if (times.first < times.from) add(times.first, times.from, allDay('?'));
    if (cell.from !== undefined && cell.fromUnsure) add(times.from, cell.from, allDay('?'));
    const end = cell.to ?? to;
    add(cell.from ?? times.from, end, rows);
    if (cell.to !== undefined && cell.toUnsure) add(end, to, allDay('?'));
    if (cell.after !== undefined) add(to, cell.after, allDay('?'));
    // 遅い終わりまでは、どの日が遅いか決めないので、未実施の列のほかは "?"
    if (times.late !== null && cell.price !== null) add(end, times.late, allDay('?'));
    cells.push(price);
    parts.push(list);
    solo.push(cell.solo ?? '?');
  }
  for (const token of above) row.used.add(token);
  if (!special) return null; // 注記の無い行は、今までの読み方だけで読む
  const ends = parts.flat().map((part) => part.window.to);
  const window = { from: minutesToClock(times.first), to: ends.sort().at(-1) };
  // 時間が日で違う（"?" を置いた）話は、原文を表示用に残す
  const texts = [
    ...(times.late !== null || times.first < times.from ? timeLines.slice(times.before) : []),
    ...row.others.filter((token) => /^※週末は/.test(token.text)).map((token) => token.text),
    ...unsure,
  ];
  // 日・列ごとに決まる始まり・終わりの印（cell-times.mjs の settleTimes が使う）
  const names = [...row.used].filter((token) => centerX(token) < timeLeft && !token.text.startsWith('※'));
  const marks = rowMarks({ times, tokens: time, names, cells: own.map((list) => linesOf(list).join('')), labels });
  return { group, window, cells, parts, timed, ...(marks ? { marks } : {}), ...(solo.some((price) => price !== '?') ? { solo } : {}), ...(texts.length ? { later: texts.join(' ') } : {}) };
}

// 括弧の金額が 1 名様と題に書いてある表（PAREN_SOLO_TITLE）: 1 名様の表。括弧の無いマスの 1 名様は "?"。当てはまらなければ null
export function parenSoloRead(read, tokens) {
  const has = (text) => tokens.some((token) => String(token[0]).normalize('NFKC').replace(/\s+/g, '') === text);
  if (!has(PAREN_SOLO_TITLE) || !read.rows.some((row) => row.solo)) return null;
  const rows = read.rows.map(({ solo, ...row }) => {
    const prices = row.cells.map((_, i) => solo?.[i] ?? '?');
    const bands = row.parts ?? row.cells.map(() => [{ window: row.window }]);
    return { ...row, cells: prices, parts: bands.map((list, i) => list.map((part) => ({ window: part.window, rows: allDay(prices[i]) }))) };
  });
  return { ...read, kind: 'solo', rows, keptTexts: [] };
}

// 名前の無い行が、載せないプランの行の続きか。
// - 「1回利用ご」「と」と 2 段に分かれた単位の後ろ半分だけの行（前の行が、載せないプランの「1回利用ご」）
// - 飲み放題の付いた時間制（名前が完全に一致するものだけ。昼通常・夜通常とは別のコース）
// - 2 つの載せないプラン（ZEROカラと小中学生コース）にまたがる 1 つのマス。30 分の行の金額ではない
export function continuedPlan(rows, row, isPlan) {
  if (/^飲み放題時間制\(室料込み\)$/.test(row.name)) return true; // 飲み放題の付いた時間制（別のコース）
  if (row.name !== '') return false;
  const at = rows.indexOf(row);
  const [before, after] = [rows[at - 1], rows[at + 1]];
  const unitOf = (item) => item.units.map((token) => token.text).join('');
  if (before && isPlan(before.name) && unitOf(row) === 'と' && unitOf(before) === '1回利用ご') return true;
  return Boolean(before && after) && isPlan(before.name) && isPlan(after.name) && !row.units.length && !row.others.length && row.cells.every((list) => !list.length);
}

// 表の行の間に書かれた、30 分の金額を変えないと言い切れる文。'keep'（原文を残す）・'skip'（載せないプランだけの話）か null。
// out は読んだ昼通常・夜通常の行、left は行に属さない文字。'skip' は、その文字が全部、載せないプランの行の中にあるときだけ
export function rowNote(text, { rows, out, left }) {
  const inPlans = left.filter((token) => token.text === text)
    .every((token) => rows.some((row) => !/^(?:昼|夜)通常/.test(row.name) && (row.used.has(token) || row.others.includes(token))));
  const windows = out.flatMap((row) => row.parts?.flat() ?? [{ window: row.window, rows: allDay(0) }]);
  const priced = windows.filter((part) => part.rows.some((item) => Number.isInteger(item.price)));
  if (!priced.length || windows.some((part) => minutesOf(part.window.from) === null || minutesOf(part.window.to) === null)) return null;
  // 「※週末は翌4時まで」: 金額を置いた時間の終わりより早ければ読まない（週末だけ早く終わる話かもしれない）
  const late = /^※週末は翌(\d{1,2})時まで$/.exec(text);
  if (late) return priced.every((part) => minutesOf(part.window.to) <= DAY + Number(late[1]) * 60) ? 'keep' : null;
  // 書かれた日の営業時間に、表の時間帯が全部入る
  const span = /^※営業時間:\d{1,2}月\d{1,2}日~\d{1,2}月\d{1,2}日まで(\d{1,2})時~翌(\d{1,2})時の営業となります。?$/.exec(text);
  if (span) return windows.every((part) => minutesOf(part.window.from) >= Number(span[1]) * 60 && minutesOf(part.window.to) <= DAY + Number(span[2]) * 60) ? 'keep' : null;
  // 飲み放題の付いた時間制の行（continuedPlan が載せないと決めた行）の「時間制」と金額。文字がその行の名前の一部と金額だけのとき
  if (/^時間制(?:\d{1,3}(?:,\d{3})*円)+$/.test(text)) {
    return rows.some((row) => /^飲み放題時間制\(室料込み\)$/.test(row.name) && `時間制${row.cells.flat().map((token) => token.text).join('')}` === text) ? 'skip' : null;
  }
  if (text === '(室料込み)') { // 飲み放題の行の名前の最後の部分
    const named = rows.filter((row) => row.name.includes(text) || [...row.used, ...row.others].some((token) => token.text === text));
    return inPlans && named.length && named.every((row) => /^飲み放題(?:時間制|フリータイム)\(室料込み\)$/.test(row.name)) ? 'skip' : null;
  }
  // 載せないプランの行の名前の下の「※DB付き」。表の下にあれば表全体の話かもしれないので読まない
  if (text === '※DB付き') return inPlans ? 'skip' : null;
  // 朝うたの行の時間帯の欄の「※26日~5日」「※9日・10日」「/7:00」（その日だけ朝うたの始まりが早い）
  if (/^※\d{1,2}日[~・]\d{1,2}日$/.test(text)) {
    const row = rows.find((item) => item.others.some((token) => token.text === text));
    const at = row?.others.find((token) => token.text === text);
    const start = row && /^朝うた/.test(row.name) && row.others.some((token) => /^\/\d{1,2}:\d{2}$/.test(token.text)
      && Math.abs(centerX(token) - centerX(at)) < 25 && centerY(token) > centerY(at) && centerY(token) - centerY(at) < 30);
    return start ? 'skip' : null;
  }
  return null;
}

// ---- 暦の題 ----

// 暦の題と曜日の間の「B、Dについては翌3:00閉店となります。」（列の閉店が遅い話）。ほかの文なら undefined
export const columnCloseHead = (text) => /^特別料金表カレンダー\s+([A-Z](?:\s*[、・]\s*[A-Z])*\s*については\s*翌\d{1,2}:\d{2}閉店となります\s*。?)\s+(?=日\s+月\s+火\s)/.exec(text)?.[1];
export const laterCloseText = (text) => String(text).replace('については', 'は'); // laterCloseOnly に渡すときの言い換え

// 暦の下の営業時間（maneki.mjs の CALENDAR_HOURS に足す）。表の時間帯が、書かれた営業時間に全部入る店だけ通す
export const ROW_CALENDAR_HOURS = [
  ['営業時間:12月25日~1月3日まで9時~翌5時の営業となります', { within: [540, 1740], later: true }],
];

// ---- お知らせの営業時間 ----
// お知らせの全文（maneki.mjs の NEWS_HOURS に足す）。どの日も書かれた開店から翌2時までは営業しているので、金額を置いた時間帯が全部その中
// （priced）に入る店だけ、読んでよい文とする。行の hours にはしない: お知らせは PDF より古く、PDF の表には「(週末・年末年始 翌4:00)」と
// あるので、年末年始の平日の閉店を翌2時と言い切れない。翌2時より後は、表の "?"（決まらない）のまま残す
export const ROW_NEWS_HOURS = [
  ['日~木・祝日9:00~翌2時金・土・祝前日9:00~翌5時となります。', { priced: [540, 1560] }],
];
const minutesOf = (clock) => (/^\d/.test(clock) ? Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3)) : null);
export const pricedWithin = ([open, close], reads) => reads.every((read) => read.rows.every((row) => (row.parts?.flat() ?? [{ window: row.window, rows: allDay(0) }])
  .filter((part) => part.rows.some((item) => item.price !== '?' && item.price !== null))
  .every(({ window }) => [window.from, window.to].every((clock) => minutesOf(clock) !== null) && minutesOf(window.from) >= open && minutesOf(window.to) <= close)));
// 見出しだけのお知らせ「※営業時間変更のお知らせ※」。同じ日の別のお知らせが、上の営業時間の全文で、表の時間帯がそれに入るときだけ見出しとみなす
const HOURS_HEAD = '※営業時間変更のお知らせ※';
const plainText = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
export const hoursHead = (notice, list, reads) => plainText(notice.text) === HOURS_HEAD
  && list.some((other) => other?.date && other.date === notice.date && ROW_NEWS_HOURS.some(([text, { priced }]) => text === plainText(other.text) && pricedWithin(priced, reads)));
