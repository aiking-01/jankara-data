// ビッグエコーの 30 分表のうち、公式の文字で列が 1 通りに決まるのに v2 の読み方（web/bigecho.js）が落とす列を足す。
//   - 注記に区分ごとの金額で書かれた曜日の列（「【金・祝前日料金】 学割・シニア:400円 会員:480円 一般:630円 ※ひとりカラオケ＋60円」）
//   - 飲み物の条件の列が 2 つ並ぶ表（「1ドリンクオーダー制」「ドリンクバー付」）の、ドリンクバー付の列
//   - 列見出しの「※ひとりカラオケ:＋N円」を、その列の全部の区分に当てた 1 名様の金額
// v2 の読み方を通す前の写し（sections）を作るか、読んだ結果に足すだけで、v2 の変換は変えない。決まりの理由は POLICIES.md 2.6。
// あわせて、金額を変えない告知・注記を表示用に整える（noticesByBlock・plainNotes）。
import * as B from '../../web/bigecho.js';
import { bandTable } from './edges.mjs';
import { readsCasual } from './reading.mjs';

const flat = (text) => String(text ?? '').normalize('NFKC').replace(/[〜～]/g, '~').replace(/\s+/g, ' ').trim();
const slotsOf = (shop) => (shop.sections ?? []).filter(B.isSlotSection);
// 文の分け方。注記は改行が残っていないので、行の頭の記号と「。」で分ける
const partsOf = (text) => String(text ?? '').normalize('NFKC').replace(/[〜～]/g, '~').split(/[※◆◇■□●○◎☆★。\n]/).map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean);

// ---- 注記にある曜日の列 ----

const CLASS = '(?:学割|学生|シニア|会員|一般)';
const YEN = String.raw`[\d,，]+円`;
const LISTED = new RegExp(String.raw`【([^】]*?)料金】\s*((?:${CLASS}(?:・${CLASS})*\s*[:：]?\s*${YEN}\s*)+)(?:※\s*ひとりカラオケ\s*[:：]?\s*[+＋](\d{1,3})円\s*)?(?=[☆★◆■]|$)`, 'g');
const LISTED_ITEM = new RegExp(String.raw`(${CLASS}(?:・${CLASS})*)\s*[:：]?\s*(${YEN})`, 'g');
const SOLO_HEAD = /※ひとりカラオケ:?\+(\d{1,3})円$/;
const soloOf = (label) => SOLO_HEAD.exec(B.norm(label))?.[1] ?? null;
// 残りの注記で曜日の扱いに触れていれば、列を足さない（日付の括弧の「(火)」は数えない）
const DAY_TALK = /曜|祝|平日|週末|土日|[月火水木金土日](?:・|~)[月火水木金土日]/;

// 注記の金額が書き間違い（桁・区分の取り違え）でなさそうか: 表の同じ行の金額・列見出しの加算の、半分から 2 倍までの間で、どの区分も一般より高くない。
// 表が「480円」だけで書かれていること（「100円 (110円税込)」の表では、注記の金額が税込か決まらない）
const near = (value, others) => value * 2 >= Math.min(...others) && value <= Math.max(...others) * 2;
function plausible(rows, yenOf, solo, extras) {
  const general = yenOf('一般');
  return rows.every(([name, ...cells]) => {
    const value = yenOf(B.norm(name));
    return cells.every((cell) => /^[\d,]+円$/.test(B.norm(cell))) && near(value, cells.map(B.parseYen)) && !(value > general);
  }) && (solo === null || near(Number(solo), extras.map(Number)));
}

// 注記の曜日の列を、表の列に移した写し。決まらなければ null
function withListedDays(section, slots) {
  const found = [...String(section.note ?? '').matchAll(LISTED)];
  if (found.length !== 1) return null;
  const [whole, name, list, solo = null] = found[0];
  const rest = section.note.replace(whole, '');
  if (/\d\s*円/.test(rest.normalize('NFKC')) || DAY_TALK.test(flat(rest))) return null;
  const days = B.parseDays(name);
  const labels = (section.header ?? []).slice(1);
  const columns = labels.map((label) => B.parseDays(label));
  if (!days || !columns.length || !columns.every(Boolean)) return null;
  // 名指しの曜日が、この表の列にも、同じ時間帯のほかの 30 分表の列にも無いこと
  const time = JSON.stringify(B.parseTimeRange(section.time) ?? null);
  const taken = (set) => !set || [...days].some((day) => set.has(day));
  if (time === 'null' || columns.some(taken)) return null;
  if (slots.some((other) => other !== section && JSON.stringify(B.parseTimeRange(other.time) ?? null) === time)) return null;
  // 1 名様の加算は、表の列の全部にも注記の列にもあるか、どちらにも無いか
  if (labels.some((label) => (soloOf(label) === null) !== (solo === null) || (solo === null && /ひとり|一人|1人/.test(B.norm(label))))) return null;
  // 区分が表の行と過不足なくそろうこと
  const prices = new Map();
  for (const [, names, yen] of list.matchAll(LISTED_ITEM)) {
    for (const one of names.split('・')) {
      if (prices.has(one)) return null;
      prices.set(one, yen);
    }
  }
  const rows = section.rows ?? [];
  const names = rows.map((row) => B.norm(row[0]));
  if (new Set(names).size !== names.length || names.length !== prices.size || !names.every((one) => prices.has(one))) return null;
  if (rows.some((row) => row.length !== section.header.length)) return null;
  if (!plausible(rows, (one) => (prices.has(one) ? B.parseYen(prices.get(one)) : NaN), solo, labels.map(soloOf))) return null;
  return {
    ...section,
    note: rest,
    header: [...section.header, `${name}${solo === null ? '' : ` ※ひとりカラオケ:＋${solo}円`}`],
    rows: rows.map((row, index) => [...row, prices.get(names[index])]),
  };
}

// ---- 飲み物の条件の列が 2 つ並ぶ表 ----

const ROOM_COLUMN = /^(?:室料|(?:1|ワン)ドリンク(?:オーダー|注文)?制|(?:1|ワン)オーダー制)$/;
const BAR_COLUMN = /^(?:ドリンクバー付き?|ソフトドリンク飲み放題付き?)$/;
const BAR_WORD = /ドリンクバー|ソフトドリンク|飲み放題|DB/;
// 表の外の注文の義務（「別途1ドリンクオーダーが必要です」）。ドリンクバー付にも掛かるか決まらない
const ORDER_WORD = /(?:[1一]|ワン)(?:ドリンク|オーダー)|ドリンク(?:オーダー|の?ご?注文)/;
const SPAN = String.raw`(?:20\d{2}年)?\d{1,2}月\d{1,2}日 ?~ ?(?:20\d{2}年)?\d{1,2}月\d{1,2}日`;
// 2 つの列を持つ表の注記で読んでよい文（全部がこの形のときだけ分ける）。「ドリンクバー付は90分のご利用から受付」のような条件は読まない
const COLUMN_NOTES = [
  /^(?:ひとりカラオケ料金|学生料金|・)+は、?会員様料金となります$/, /^学生(?:・シニア)?料金は学生(?:・シニア)?会員様の料金です$/, /^LINE友達追加で会員料金になります$/,
  new RegExp(`^(?:閉店時間は予告なく予定時間を短縮する場合がございます ?)?(?:年末年始料金期間のお知らせ|昼の部:${SPAN}まで|夜の部:${SPAN}まで|上記期間中は料金が異なりますのでご注意ください| )+$`),
  /^閉店時間は予告なく予定時間を短縮する場合がございます$/, /^お盆・特別期間は(?:特別料金になります|\d+円UPとさせていただきます)$/, /^ご理解の程、よろしくお願いいたします$/,
];
// 一覧の文のほか、あいさつ・求人・交通・支払い・混雑の案内（reading.mjs）と、飲み物に触れないプランの宣伝
const readsColumnNote = (part) => COLUMN_NOTES.some((pattern) => pattern.test(part)) || readsCasual(part) || /^平日限定フリータイム実施中$/.test(part);
const twoDrinks = (section) => {
  const labels = (section.header ?? []).slice(1).map(B.norm);
  return labels.length === 2 && ROOM_COLUMN.test(labels[0]) && BAR_COLUMN.test(labels[1]);
};

// 1 ドリンクとドリンクバー付の両方の 30 分の金額がある店か。'columns': 1 つの表に 2 列が並ぶ（分けられなければ、表には 1 ドリンクの列だけが残る）／
// 'tables': 同じ時間帯の別々の表に分かれている（日付つきの表も数える）／'': どちらかだけ
export function twoDrinksOf(shop) {
  if (slotsOf(shop).some(twoDrinks)) return 'columns';
  const kinds = new Map(); // 時間帯 → 飲み物の条件
  for (const section of (shop.sections ?? []).filter(bandTable)) {
    const label = B.norm(`${section.time} ${section.title} ${section.heading}`).replace(/[〜～]/g, '~');
    const { drink } = B.drinkOf(label);
    const time = /(?:OPEN|\d{1,2}(?::\d{2}|時))~(?:CLOSE|翌?\d{1,2}(?::\d{2}|時))/i.exec(label)?.[0] ?? '';
    if (drink) kinds.set(time, (kinds.get(time) ?? new Set()).add(drink));
  }
  return [...kinds.values()].some((drinks) => drinks.size > 1) ? 'tables' : '';
}

// 飲み物の条件の列を 1 列ずつの表に分けた sections。店の 30 分表のどれかで決まらなければ null（一部の曜日・時間帯だけ分けない）
function splitDrinks(sections) {
  const slots = sections.filter(B.isSlotSection);
  const twins = slots.filter(twoDrinks);
  if (!twins.length) return null;
  const label = (section) => B.norm(`${section.heading} ${section.time} ${section.title}`);
  for (const section of slots) {
    const twin = twins.includes(section);
    // ほかの 30 分表は、ドリンクバー付の料金の表でないこと（「飲み放題A」「飲み放題B」の列の表は、今までどおり読まない）
    if (!twin && !/ドリンク|オーダー|DB/.test(label(section)) && !(section.header ?? []).some((cell) => /ドリンク|DB/.test(B.norm(cell)))) continue;
    if (!twin || /ドリンク|オーダー|飲み放題|DB/.test(label(section))) return null;
    if (!partsOf(section.note).every(readsColumnNote)) return null;
    // どちらの列も全部の区分に金額があり、ドリンクバー付のほうが高い
    if (!(section.rows ?? []).length || !section.rows.every((row) => {
      const [room, bar] = [B.parseYen(row[1]), B.parseYen(row[2])];
      return row.length === 3 && room !== null && bar !== null && bar > room;
    })) return null;
  }
  return sections.flatMap((section) => (twins.includes(section)
    ? [1, 2].map((at) => ({ ...section, header: [section.header[0], section.header[at]], rows: section.rows.map((row) => [row[0], row[at]]) })) : [section]));
}
// 表の外（お知らせ・ほかの表の注記・題）で、ドリンクバーの条件・飲み物の注文の義務を言っていないか
function barElsewhere(shop) {
  const twins = slotsOf(shop).filter(twoDrinks);
  const others = (shop.sections ?? []).filter((section) => !twins.includes(section));
  const conditional = (section) => partsOf([section.heading, section.time, section.title].join('\n')).some((part) => BAR_WORD.test(part) && /から|より|以上|以降|限定|のみ|(?<!\d)(?!30分)\d+分/.test(part));
  return [shop.notice, ...(shop.price_notes ?? []), ...others.map((section) => section.note)].flatMap(partsOf).some((part) => BAR_WORD.test(part) || ORDER_WORD.test(part))
    || others.some(conditional);
}

// 上の 2 つを当てた店の写し。変わらなければ null
export function withFullColumns(shop) {
  const slots = slotsOf(shop);
  let sections = shop.sections ?? [];
  let changed = false;
  sections = sections.map((section) => {
    const wide = slots.includes(section) ? withListedDays(section, slots) : null;
    changed ||= Boolean(wide);
    return wide ?? section;
  });
  const split = barElsewhere(shop) ? null : splitDrinks(sections);
  return changed || split ? { ...shop, sections: split ?? sections } : null;
}

// ---- 列見出しの 1 名様の加算 ----

// 1 名様の話として読んでよい文。ほかに 1 名様の文・区分の料金の文があれば、加算が誰に当たるか決めない
const SOLO_KNOWN = [
  /^お一人様(?:30分|(?:パック|フリータイム|・)+)料金\(税込\)$/, /^ひとりカラオケのルーム数を限定する場合がございます$/,
  /^ひとりカラオケ ?:? ?(?:各種料金)?\+\d+円$/, /^ひとりカラオケ ?:? ?(?:[月火水木金土日祝前日・~、 ]+ ?[:は] ?(?:各種料金)?\+\d+円[、 ]*)+$/,
];
const SOLO_WORD = /ひとり|一人|[1一]名|1人|ヒトカラ/;
const PRICE_LIST = new RegExp(String.raw`^(?:【[月火水木金土日祝前・~]+(?:料金| ?\d時間パック| ?フリータイム)】 ?)?(?:${CLASS}(?:・${CLASS})*[: ]*${YEN} ?)+$`);

// 列見出しの加算を、その列の全部の区分に足した solo（convertBigEcho の結果の solo）。決まらなければ base のまま（会員だけ）。
// 列見出しの加算は「各種料金＋N円」（注記。全部の区分）と同じ意味で書かれている（同じ店の同じパックに 2 つの書き方が同じ額で並ぶ）
export function soloForClasses(base, shop) {
  if (base.reason || !base.solo?.length) return base;
  const slots = slotsOf(shop);
  const heads = slots.flatMap((section) => (section.header ?? []).slice(1).map(soloOf));
  if (!heads.length || heads.includes(null)) return base;
  if (slots.some((section) => section.rows.some((row) => SOLO_WORD.test(B.norm(row[0]))) || partsOf(section.note).some((part) => /ひとりカラオケ.*\d+円/.test(part)))) return base;
  const texts = [shop.notice, ...(shop.price_notes ?? []), ...(shop.sections ?? []).flatMap((section) => [section.heading, section.time, section.title, section.note, ...(section.header ?? [])])].flatMap(partsOf);
  if (texts.some((part) => !SOLO_KNOWN.some((pattern) => pattern.test(part)) && (SOLO_WORD.test(part) || (new RegExp(CLASS).test(part) && !PRICE_LIST.test(part))))) return base;
  const extras = new Set(heads.map(Number));
  const regular = base.regular.filter((table) => table.band === '30分').flatMap((table) => table.plans);
  const widen = (plan) => {
    const same = regular.filter((other) => other.hours === plan.hours && (other.drink ?? '') === (plan.drink ?? ''));
    const [from] = same;
    if (same.length !== 1 || from.student_drink || from.senior_drink || from.days.length !== plan.days.length) return plan;
    const days = plan.days.map((row, index) => {
      const { day, prices } = from.days[index];
      const extra = row.prices.会員 - prices.会員;
      if (!Object.keys(row.prices).length) return row;
      return day === row.day && extras.has(extra) ? { ...row, prices: Object.fromEntries(Object.entries(prices).map(([who, yen]) => [who, yen + extra])) } : null;
    });
    return days.every(Boolean) ? { ...plan, days } : plan;
  };
  return { ...base, solo: base.solo.map((table) => (table.band === '30分' ? { ...table, plans: table.plans.map(widen) } : table)) };
}

// 通常の表の読み方（read: 店 → convertBigEcho の結果）に、上の列を足して読む。足した写しで読めなければ、今までの読み方
export function readWithColumns(read, shop) {
  const plain = read(shop);
  if (plain.reason) return plain;
  const wide = withFullColumns(shop);
  const base = wide ? read(wide) : plain;
  return base.reason ? soloForClasses(plain, shop) : soloForClasses(base, wide ?? shop);
}

// ---- 告知の日付（表示用） ----

const HEADING = /^【([^】]*)】$/;
const TOPIC = /(?:変更|お知らせ|ご?案内)$/;
const HOURS_LINE = /^・((?:\d{1,2}\/\d{1,2}(?:\([^)]{1,2}\))?[~・]?)+) \d{1,2}:\d{2}~\d{1,2}:\d{2}$/;
const WEEK = '日月火水木金土';

// 「【年末年始の営業時間変更】…」「【年末年始の料金体系変更】 期間：A～B …」と見出しで分かれたお知らせの、見出しごとのまとまり。
// どこかに「見出しの次の行が 期間：」があり、最初の行が見出しのお知らせだけ。ほかの形は null
function blocksOf(notice) {
  const lines = String(notice ?? '').split('\n').map((raw) => ({ raw: raw.trim(), text: flat(raw) })).filter(({ text }) => text);
  const topic = ({ text }) => TOPIC.test(HEADING.exec(text)?.[1] ?? '');
  if (!lines.length || !topic(lines[0]) || !lines.some((line, index) => topic(line) && /^期間:/.test(lines[index + 1]?.text ?? ''))) return null;
  const blocks = [];
  for (const line of lines) {
    if (topic(line)) blocks.push([]);
    blocks.at(-1).push(line);
  }
  return blocks;
}

// 「・12/25(金)~12/31(木) 9:00~5:00」の行の日の範囲 [始まり, 終わり]。読めない・曜日が合わなければ null
function hoursSpan(line, resolveRange) {
  const dates = HOURS_LINE.exec(line)?.[1];
  if (!dates) return null;
  const days = [...dates.matchAll(/(\d{1,2}\/\d{1,2})(?:\(([^)]*)\))?/g)].map(([, md, name]) => {
    const range = resolveRange(`${md}~${md}`);
    if (!range || range[0] !== range[1]) return null;
    return name?.length === 1 && WEEK.includes(name) && WEEK[new Date(range[0] * 86400000).getUTCDay()] !== name ? null : range[0];
  });
  return days.every((day) => day !== null) ? [Math.min(...days), Math.max(...days)] : null;
}

// 見出しで分かれたお知らせの告知を、見出しごとの原文 1 つずつにし、文の日付を同じ見出しの「期間：」から取る。見出し・料金の名前だけの断片は入れない。
// 表示だけの欄で、不明の期間（schedule）は変えない。形が違うお知らせ・期間を読めないお知らせは、そのまま返す
export function noticesByBlock(shop, notices, { resolveRange, isoOf }) {
  const blocks = blocksOf(shop.notice);
  if (!blocks) return notices;
  const own = [];
  const inside = new Map(); // 文 → 期間（同じ文が 2 つの見出しにあれば null）
  for (const lines of blocks) {
    const period = /^期間:(.+)$/.exec(lines[1]?.text ?? '')?.[1];
    const talk = lines.findIndex(({ text }) => /。/.test(text));
    const shown = talk < 0 ? lines : lines.slice(0, talk);
    const text = shown.map(({ raw }) => raw).join(' ');
    let span = null;
    if (period) {
      span = resolveRange(period.replace(/ /g, ''));
      if (!span) return notices;
    } else {
      const spans = shown.slice(1).map((line) => hoursSpan(line.text, resolveRange));
      if (spans.length && spans.every(Boolean)) span = [Math.min(...spans.map(([from]) => from)), Math.max(...spans.map(([, to]) => to))];
    }
    if (shown.length > 1) own.push({ text, from: span && isoOf(span[0]), to: span && isoOf(span[1]) });
    for (const sentence of B.sentencesOf(lines.map(({ raw }) => raw).join('\n'))) inside.set(sentence, inside.has(sentence) || !period ? null : span);
  }
  const rest = notices.filter(({ text }) => !(inside.has(text) && /^(?:【[^】]*】)+$/.test(text))).map((notice) => {
    const span = inside.get(notice.text);
    return span ? { ...notice, from: isoOf(span[0]), to: isoOf(span[1]) } : notice;
  });
  return [...own, ...rest];
}

// ---- 金額を変えない注記（表示用） ----

// 小学生・未就学の子の料金（どの区分の金額も変えない）。後ろの条件（「(保護者様同伴時のみ)」）を落とさないように、次の記号までをまとめて載せる
const CHILD = /^(?:保護者様?同伴(?:で|の|にて|での)*)?(?:小学生|未就学)[^。]*(?:半額|無料|料金)/;
const SHORTER = /^閉店時間は予告なく予定時間を短縮する場合がございます(?=[。 ]|$)/;
const balanced = (text) => (text.match(/[(（【「]/g) ?? []).length === (text.match(/[)）】」]/g) ?? []).length;
// 表を指す文（「上記期間以外は店舗までお問い合わせください」）は、注記だけを見る人には指す先が無いので、そこから後ろを載せない。
// 後ろに子どもの条件が続くか、子どもの文そのものが表を指すなら、文ごと載せない（条件を落とさない）
const POINTER = /上記|下記|左記|右記|(?:上|下)の(?:表|料金)/;
// 切り落としてよいのは「上記(期間)以外…お問い合わせください」だけ。ほかの指す文（「ただし上記は平日のみです。」）は、前の文の条件かもしれないので、文ごと載せない
const ASK_ELSE = /^(?:なお、?|※)?\s*(?:上記|下記)(?:の?(?:期間|料金|内容|時間))?以外[^。、()（）]{0,14}(?:は|につきましては)、?\s*(?:店舗(?:まで|へ|に)?|直接|お電話で)*、?お?問い?合わ?せ(?:ください|下さい|くださいませ|下さいませ|をお願い(?:いた|致)?します)。?$/;
const SEASON_SPAN = /^年末年始料金期間のお知らせ[^。]*上記期間中は料金が異なりますのでご注意ください。?$/; // 指す期間が同じ文にある告知（期間は告知の読み方が見る）
function withoutPointers(item) {
  const sentences = item.split(/(?<=。)/);
  const at = sentences.findIndex((one) => ASK_ELSE.test(one.trim()) || SEASON_SPAN.test(one.trim()));
  const left = at < 0 ? sentences : sentences.slice(0, at);
  // 切り落とす文の後ろも落とす（その表のプランの話）。後ろに前の文の条件かもしれない話があれば、文ごと載せない
  const after = at < 0 ? '' : sentences.slice(at + 1).join('');
  if (left.some((one) => POINTER.test(one)) || POINTER.test(after) || /小学生|未就学|保護者|同伴|ただし|但し|のみ|限定|限り|除|[()（）]/.test(after)) return '';
  return at < 0 ? item : left.join('').trim().replace(/。$/, '');
}
// 30 分表の注記にある、金額を変えない公式の文の原文。長い文・日付のある文・多すぎる店は載せない
export function plainNotes(shop, room = 32) {
  const texts = new Set();
  const itemsOf = (section) => String(section.note ?? '').split(/[※◆◇■□●○◎☆★\n]/).map((raw) => withoutPointers(raw.replace(/\s+/g, ' ').trim().replace(/。$/, '')));
  const all = (shop.sections ?? []).flatMap(itemsOf);
  for (const section of (shop.sections ?? []).filter((one) => /30分/.test(B.norm(`${one.heading} ${one.time} ${one.title}`)))) {
    for (const short of itemsOf(section)) {
      // ほかの表に同じ文で条件まで書いてあれば、条件のあるほうを載せる
      const item = CHILD.test(short) ? all.find((other) => other.startsWith(`${short}。`)) ?? short : short;
      const found = SHORTER.exec(item)?.[0] ?? (CHILD.test(item) && balanced(item) ? item : null);
      if (found && found.length <= 200 && !B.dateTokens(B.norm(found)).length) texts.add(found);
    }
  }
  return texts.size <= Math.min(room, 8) ? [...texts] : [];
}
