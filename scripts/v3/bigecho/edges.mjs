// ビッグエコー: 時間帯の見出しに書かれた曜日つきの端（「17:00～CLOSE(金・土・祝前は翌8：00）」）と、
// 注記に書かれた 1 ドリンクの最低額（「別途500円以上のドリンク代のご注文か…」）を読む。
//
// 曜日つきの端: v2 の読み方（web/bigecho.js の parseTimeRange）は端の説明を読み飛ばし、OPEN・CLOSE には営業時間の欄が当たる。
// 営業時間の欄が見出しより長い日は、見出しの端の外まで帯の金額が延びて誤った金額になるので、食い違う時間だけを "?" にする。
// 見出しと営業時間の欄のどちらが正しいかは決めない。食い違わない店の行は変わらない。
import * as B from '../../web/bigecho.js';
import { clockToMinutes, labelToDays, minutesToClock } from '../lib.mjs';
import { evenClocks, headingKind, kanjiClocks, notShopHours, planHeading, spanName, vagueClose, vagueOpen } from './clocks.mjs';
import { namedDays, unitsOf } from './sentences.mjs';

const DAY = 1440;
const NOON = 720;
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
const minutesOf = (clock) => clockToMinutes(clock.padStart(5, '0'));

// ---- 見出しの曜日つきの端 ----

const RANGE = /(OPEN|\d{1,2}:\d{2})[~〜～-](?:翌朝?)?(CLO[SC]E|LAST|OPEN|\d{1,2}:\d{2})/i;
// 日付と、日付に付けた曜日（「12/1(火)」「12月7日(月)」）。曜日つきの端と取り違えないように先に外す
const DATE = /(?:\d{4}[年/])?\d{1,2}[/月]\d{1,2}日?(?:\([月火水木金土日祝前・]+\))?/g;
const NOT_DAY = /全日|毎日|本日|当日|料金/g; // 曜日の字を含むが曜日ではない語
const DAY_WORD = '(?:祝(?:前|祭)?日?|[月火水木金土日](?:曜日?)?)';
const SIDE = '()\\[\\]【】「」※、,!。\u0000';
const EDGE = new RegExp(`(?<=^|[${SIDE}])(${DAY_WORD}(?:・?${DAY_WORD})*)は?([~〜～])?(翌朝?|朝)?(\\d{1,2}):(\\d{2})([~〜～]|から|まで)?(?=$|[${SIDE}])`, 'g');
const CLOCK = /\d{1,2}:\d{2}/;
// 開店の時刻だけの語（「全日9時オープン」「10時OPEN」）。昼の帯の始まりとして使う
const OPENING = new RegExp(`(?<=^|[${SIDE}])(?:朝)?(\\d{1,2}):(\\d{2})に?(?:オープン|OPEN|開店)(?=$|[${SIDE}])`, 'gi');
// 片側だけの時間帯（「～17:59まで」「18:00以降」）
const ONE_SIDE = new RegExp(`(?<=^|[${SIDE}]|30分|料金|室料)(?:~?\\d{1,2}:\\d{2}(?:まで|迄|以降|~)|~\\d{1,2}:\\d{2})(?=$|[${SIDE}])`);
// 30 分の表として読まない条件付きの表（bigecho.mjs の NOT_REGULAR_DATED と同じ語）
const PLAN_LABEL = /パック|フリー|FT|コース|プラン|倶楽部|クラブ|おはカラ|パスポート|学得|限定|ダーツ|アミューズメント|ラグジュアリー|名様|\d時間/;

// 時刻の書き方をそろえる
const clocks = (text) => B.norm(text).replace(/[〜～]/g, '~')
  .replace(/(\d{1,2})時(\d{1,2})分/g, (_, h, m) => `${h}:${m.padStart(2, '0')}`).replace(/(\d{1,2})時半/g, '$1:30').replace(/(\d{1,2})時(?!間)/g, '$1:00');
const rangeOf = (text) => {
  const found = RANGE.exec(clocks(text));
  if (!found) return null;
  // 「～OPEN」は「～CLOSE」の誤記（openAsClose）
  const [from, to] = found.slice(1).map((edge) => (/\d/.test(edge) ? minutesOf(edge.replace(/^(\d+):59$/, (_, h) => `${Number(h) + 1}:00`)) % DAY : null));
  return { text: found[0], from: from ?? 0, end: to, late: to !== null && to <= (from ?? 0) };
};
const sameRange = (a, b) => a.from === b.from && a.end === b.end;
// 表の時間帯（range と同じ時間帯の最初の 1 つ）と日付を外す。ほかの時間帯（「金土は18:00～翌8:00」）は残す
function plain(text, range) {
  const own = rangeOf(text);
  const z = clocks(text);
  return (own && range && sameRange(own, range) ? z.replace(own.text, '\u0000') : z).replace(DATE, '\u0000').replace(NOT_DAY, '');
}
const daysIn = (label) => new Set(label.replace(/曜日?/g, '').replace(/祝祭?日/g, '祝').replace(/祝前日/g, '祝前').match(/平日|全日|毎日|祝前|[月火水木金土日祝]/g));

// 1 つの欄の端 { edges: [{ days, open } | { days, close, end } | { days, gap: [始まり, 終わり] }], left（端を外した残り） }。決められない端があれば null。
// range: { end（CLOSE なら null）, from（始まりの分。OPEN は 0）, late（終わりが翌日の時刻） }
function edgesOf(text, range) {
  const edges = [];
  let failed = false;
  const left = plain(text, range).replace(EDGE, (whole, label, until, next, h, m, after) => {
    const minutes = Number(h) * 60 + (m === '59' ? 60 : Number(m));
    const morrow = Boolean(next?.startsWith('翌'));
    const days = daysIn(label);
    const gap = shiftOf({ days, minutes, until, next, after }, range);
    if (gap) edges.push(gap);
    else if (after && after !== 'まで' && !until && !morrow && range.from < NOON) edges.push({ days, open: minutes, start: range.from });
    else if ((after === 'まで' || (!after && (until || next))) && (range.end === null || range.late)) {
      edges.push({ days, close: morrow || minutes <= range.from ? (minutes % DAY) + DAY : minutes, end: range.end === null ? Infinity : range.end + DAY });
    } else failed = true;
    return '\u0000';
  }).replace(OPENING, (_, h, m) => {
    if (range.from < NOON) edges.push({ days: new Set(['全日']), open: Number(h) * 60 + Number(m), start: range.from });
    return '\u0000';
  });
  return failed ? null : { edges, left };
}

// 昼と夜の境目が曜日で変わる見出し（「18:00～CLOSE（土日は17:00～）」「OPEN～18:00（土日は17:00まで）」）: 名指しの曜日の、2 つの境目の間だけ
// 昼と夜のどちらの金額か決められない。土・日だけを名指しした見出しは祝日、金・土だけなら祝前日も、どちらの扱いか分からないので同じ
function shiftOf({ days, minutes, until, next, after }, range) {
  const starts = after && after !== 'まで' && !until && range.from >= NOON && minutes !== range.from;
  const ends = (after === 'まで' || (until && !after)) && range.end !== null && !range.late && minutes > range.from;
  if (next?.startsWith('翌') || !(starts || ends)) return null;
  const mark = starts ? range.from : range.end;
  const wide = new Set(days);
  if (days.has('土') || days.has('日')) wide.add('祝');
  if (days.has('金') || days.has('土')) wide.add('祝前');
  return { days: wide, gap: [Math.min(minutes, mark), Math.max(minutes, mark)] };
}

// ---- 列見出しの時刻 ----

const LAST_ENTRY = /最終受付(?:時間)?は?:?\d{1,2}:\d{2}(?:まで|迄)?|\d{1,2}:\d{2}(?:まで|迄)?最終受付/g;
const EDGE_WORD = new RegExp(`(?<=^|[${SIDE}])~?(?:翌朝?|朝)?\\d{1,2}:\\d{2}(?:~|から|まで|迄)?(?=$|[${SIDE}])`, 'g');
// 「金~日・祝前日」の間の曜日も入れる
const columnDays = (label) => daysIn(label.replace(/([月火水木金土日])(?:曜日?)?[~-]([月火水木金土日])(?:曜日?)?/g, (_, from, to) => {
  const at = WEEK.indexOf(from);
  return Array.from({ length: (WEEK.indexOf(to) - at + 7) % 7 + 1 }, (_, i) => WEEK[(at + i) % 7]).join('・');
}));
// 列見出しの曜日の全部（区切りは「・」「、」「/」のどれでも、括弧で分かれていてもよい）。曜日が無い列・「週末」「連休」だけの列は、全部の日
const HEAD_DAY = /祝|平日|[月火水木金土日]/;
const headerDays = (z) => {
  const label = z.replace(DATE, '\u0000').replace(DAY_OF_MONTH, '').replace(NOT_DAY, '');
  return HEAD_DAY.test(label) ? columnDays(label) : new Set(['毎日']);
};
// 列見出しの中の、パック・フリータイムの時刻（「（フリータイムは5時まで）」）。「※8時まで」のような、列の曜日の時刻は残す
const HEAD_PLAN = new RegExp(`(?:${PLAN_LABEL.source.replace('|限定', '')})[^※()]*(?:\\([^()]*\\))?[^※()]*`, 'g');

// 時間帯 said が表の時間帯 range より細かいときの端（「18:00～CLOSE」の表の「18:00～7:59」）。境目が違えば null
function narrower(said, range, days) {
  const edges = [];
  if (said.from !== range.from) {
    if (range.from !== 0 || said.from >= NOON) return null;
    edges.push({ days, open: said.from, start: 0 });
  }
  if (said.end !== range.end) {
    if (range.end !== null || said.end === null) return null;
    edges.push({ days, close: said.late ? said.end + DAY : said.end, end: Infinity });
  }
  return edges;
}

// 30 分表の列見出しの曜日つきの端（「金～日・祝前日・祝日※8時まで」「金・土・日 (金・土は~AM7:59まで)」）。列の曜日（書いていなければ全部の日）に当てる。
// 表と同じ時間帯・フリータイムの列・最終受付は端にしない。決められない時刻が残れば null
function headerEdges(cell, range) {
  const z = clocks(cell).replace(/A\.?M\.?(?=\d)/gi, '').replace(/P\.?M\.?(\d{1,2})(?=:)/gi, (_, h) => String(Number(h) % 12 + 12)).replace(LAST_ENTRY, '\u0000').replace(HEAD_PLAN, '\u0000').replace(/限定/g, '');
  if (!CLOCK.test(z.replace(DATE, '\u0000'))) return [];
  const days = headerDays(z);
  const own = rangeOf(z);
  const edges = own && range ? narrower(own, range, days) : [];
  if (!edges) return null;
  let left = (own ? z.replace(own.text, '\u0000') : z).replace(DATE, '\u0000').replace(NOT_DAY, '');
  // 表と同じ境目だけを言う列（「【夜】18:00以降」「(17:59まで)」）。時間帯が列見出しにしか無い表も
  left = left.replace(/(?<=^|[()\[\]【】「」※、昼夜料室\u0000分])(~)?(\d{1,2}):(\d{2})(まで|迄|以降|から|~)?(?=$|[()\[\]【】「」※、\u0000])/g, (text, until, h, m, after) => {
    const minutes = Number(h) * 60 + (m === '59' ? 60 : Number(m));
    const ends = until || /まで|迄/.test(after ?? '');
    return !after && !until ? text : (range ? minutes === (ends ? range.end : range.from) : !own) ? '\u0000' : text;
  });
  if (range) {
    const read = edgesOf(left, range);
    if (!read) return null;
    edges.push(...read.edges);
    left = read.left.replace(EDGE_WORD, (text) => {
      const at = edgesOf(`日は${text}`, range); // 曜日は下で列の曜日に替える
      if (at?.edges.length !== 1 || at.left !== '\u0000') return text;
      edges.push(at.edges[0].gap ? { ...at.edges[0], days: new Set([...days, '祝', '祝前']) } : { ...at.edges[0], days });
      return '\u0000';
    });
  }
  return CLOCK.test(left) ? null : edges;
}

// ---- 注記・お知らせの時刻 ----

// 文の分け方は、日付の文の読み方（bigecho.mjs の watchSentences）と同じ unitsOf。片方だけが細かく分けると、どちらも使わない文ができる
const plainUnits = (text) => unitsOf(namedDays(text), { joinLines: (value) => value, isDateOnly: (part) => /^[()~・]*(?:\d{1,2}(?:\/\d{1,2}|月\d{1,2}日)(?:\([^)]*\))?[~・、]?)+(?:まで)?(?:は)?$/.test(part.replace(/\s/g, '')) });
const HAS_DATE = /\d{1,2}[/月]\d{1,2}/;
const MONTH = /\d{1,2}月/; // 「12月は全日9時オープン」は、日付の文の読み方がその月を見る
// 帯の時刻を変えないと決まる文と節: 年齢の決まり・受付の終わり・早い時間の割引
const MINOR = /^(?=.*(?:\d歳未満|高校生|中学生|小学生|同伴))(?!.*(?:料金|円|昼|夜|翌|朝))(?:(?!\d{1,2}:\d{2}).|\d{1,2}:\d{2}まで)*$/;
const AGE_CHECK = /^\d{1,2}:\d{2}以降のご?利用は年齢確認を(?:実施)?して(?:い|おり)ます$/;
const ENTRY = /^・?(?:(?:[昼夜]料金の)?最終受付(?:時間)?は、?\d{1,2}:\d{2}(?:まで)?|\d{1,2}:\d{2}(?:が|まで)?最終受付)(?:です|となります)$/;
const EARLY = /\d{1,2}:\d{2}までのご利用開始で(?:コース代金から)?早割\d+%OFF/g;
const ENDING = String.raw`(?:です|(?:と|に)?なります|(?:いた|致)?します|して(?:い|おり)ます)`;
const SHOP_HOURS = new RegExp(`^(平日|全日|毎日|${DAY_WORD}(?:[・、]?${DAY_WORD})*)は、?(翌朝?|朝)?(\\d{1,2}):(\\d{2})((?:から|より|~)の?営業|開店|オープン|OPEN|に?閉店|までの?営業)${ENDING}$`, 'i');
const SAME_RANGE = new RegExp(`^(?:上記(?:料金)?の適用時間は)?【?\u0000】?(?:まで|迄)?の?(?:税込)?(?:料金)?${ENDING}$`);
// 表の外の文で、帯の料金の時刻を言うもの（「夜料金は翌8:00まで」）
const BAR_ON_ROOM = /ドリンクバーは室料\+\d+円/g; // 「最終受付16:00 ドリンクバーは室料+700円」の室料は、帯の料金の時刻の話ではない
const BAND_PRICE = /(?:昼|夜|日中|深夜|朝)の?(?:部|時間帯?)?の?(?:室料|料金|価格)|30分(?:料金|室料)|室料/;

// 注記の時刻が、営業時間の欄の同じ曜日と食い違わないか（食い違わなければ、帯の端は営業時間の欄のとおり）
function agrees(edge, week) {
  if (!week || edge.gap) return false;
  const keys = [...edge.days].flatMap((day) => (day === '平日' ? WEEK.slice(1, 6) : day === '祝' ? ['日祝'] : /全日|毎日/.test(day) ? Object.keys(week) : [day]));
  return keys.every((key) => week[key] && (edge.open !== undefined ? week[key][0] >= edge.open : week[key][1] <= edge.close));
}

// 時刻のある注記の文 1 つから端を読む。読んでよい形でなければ null。range: その表の時間帯（無ければ null）。week: 営業時間の欄
function noteEdges(sentence, range, week) {
  const z = evenClocks(clocks(sentence)).replace(EARLY, '').replace(/^[・※]+/, '');
  if (!CLOCK.test(z) || MINOR.test(z) || AGE_CHECK.test(z) || ENTRY.test(z)) return [];
  const hours = SHOP_HOURS.exec(z);
  if (hours) {
    const [, label, next, h, m, what] = hours;
    const minutes = Number(h) * 60 + Number(m);
    const opens = !/閉店|まで/.test(what);
    if (opens && next?.startsWith('翌')) return null;
    const edge = opens ? { days: daysIn(label), open: minutes, start: 0 } : { days: daysIn(label), close: next || minutes < NOON ? minutes + DAY : minutes, end: Infinity };
    return agrees(edge, week) ? [] : [edge];
  }
  // 昼の表・時間帯が 1 つに決まらない表でも、営業時間の欄と合う閉店の時刻（「日曜・祝日は翌3時までとなります」）は帯を変えない
  const closing = edgesOf(z.replace(new RegExp(`${ENDING}$`), ''), { from: NOON, end: null, late: false });
  if (closing?.edges.length && closing.left === '\u0000' && closing.edges.every((edge) => agrees(edge, week))) return [];
  if (!range) return null;
  if (SAME_RANGE.test(plain(sentence, range))) return [];
  // 「上記料金の適用時間は【18:00～7:59】迄となります」: 表の時間帯（18:00～CLOSE）より細かければ、その端
  const said = rangeOf(z);
  if (said && SAME_RANGE.test(z.replace(said.text, '\u0000'))) return narrower(said, range, new Set(['毎日']));
  // 文の全部が曜日つきの端のとき（「金・土・祝前は翌8:00まで」）
  // 「土・日・祝は8時からの料金となります」は、営業時間の欄と合うときだけ（合わなければ、料金の時刻なのか開店の時刻なのか決まらない）
  const priced = new RegExp(`の料金${ENDING}$`);
  const read = edgesOf(z.replace(priced, '').replace(new RegExp(`${ENDING}$`), ''), range);
  // 境目が曜日で変わる注記は、帯の時刻か開店・閉店の時刻か決まらない
  if (!read?.edges.length || read.left !== '\u0000' || read.edges.some((edge) => edge.gap)) return null;
  const apart = read.edges.filter((edge) => !agrees(edge, week));
  return apart.length && priced.test(z) ? null : apart;
}

// ---- 店の開店・閉店の時刻を言う文（お知らせなど、30 分表の外の文と、日付のある文） ----

const DAY_OF_MONTH = /\d{1,2}日(?:\([^)]*\))?/g; // 「11/26日、27日18時OPEN」の「27日」は日曜ではない
const LABEL = `(?:(?:平日|全日|毎日|毎朝|週末|${DAY_WORD})[~・、/]?)+`;
const TO_LABEL = '(?:は|も|の|、)*';
const OPENS = '(?:営業(?!を?(?:終|停止|中止|休)|時間外|(?:いた)?しません|して(?:おり|い)ません|でき)|オープン|OPEN|開店)'; // 「23時で営業終了」は始まりではない
const SAID = [
  // 「平日11:00~翌5:00まで営業」「全日10:00オープン」「土日祝のOPEN時間が10:00」
  new RegExp(`(${LABEL})?${TO_LABEL}(?:朝|午前|AM)?(\\d{1,2}):(\\d{2})~(翌朝?|朝|深夜|AM)?(\\d{1,2}):(\\d{2})(?:まで|迄)?の?営業`, 'gi'),
  new RegExp(`(${LABEL})?${TO_LABEL}(?:(?:オープン|OPEN|開店)の?(?:時間)?[がはを]?)?(?:朝|午前|AM)?(\\d{1,2}):(\\d{2})(?:から|より|~)?[のにで]?${OPENS}`, 'gi'),
  new RegExp(`(${LABEL})?${TO_LABEL}(?:オープン|OPEN|開店)の?時間[がはを]?(?:朝|午前|AM)?(\\d{1,2}):(\\d{2})`, 'gi'),
];
const SAID_CLOSE = [
  new RegExp(`(${LABEL})?${TO_LABEL}(翌朝?|朝|深夜|午前|AM)?(\\d{1,2}):(\\d{2})(?:(?:まで|迄)の?営業|[にで]?(?:閉店|CLOSE))`, 'gi'),
  new RegExp(`(${LABEL})?${TO_LABEL}閉店の?時間[がはを]?(翌朝?|朝|深夜|午前|AM)?(\\d{1,2}):(\\d{2})`, 'gi'),
];
const saidDays = (label) => (label ? columnDays(label.replace(/毎朝/g, '全日').replace(/週末/g, '金土日祝・祝前')) : new Set(['全日']));
const closeAt = (days, h, m) => ({ days, close: Number(h) * 60 + Number(m) + (Number(h) < 12 ? DAY : 0), end: Infinity });

// 文が言う開店・閉店のうち、営業時間の欄より短いもの（「全日10時オープン」と、土曜 8:00 からの欄）。どちらが正しいかは決めず、食い違う時間を "?" にする。
// 欄より長い時刻は、欄の外の金額を出さないので使わない。曜日の無い文は全部の日
function hoursSaid(text, week) {
  const edges = [];
  const z = text.replace(DAY_OF_MONTH, '\u0000');
  for (const [index, pattern] of SAID.entries()) {
    for (const found of z.matchAll(pattern)) {
      const days = saidDays(found[1]);
      edges.push({ days, open: Number(found[2]) * 60 + Number(found[3]), start: 0 });
      if (index === 0) edges.push(closeAt(days, found[5], found[6]));
    }
  }
  for (const pattern of SAID_CLOSE) for (const [, label, , h, m] of z.matchAll(pattern)) edges.push(closeAt(saidDays(label), h, m));
  return edges.filter((edge) => !agrees(edge, week));
}

// 営業の語が無い、開店・閉店だけの行（「平日 OPEN 12:00」「CLOSE 24:00」「日曜日は10:00～24:00」「12:00～」）。行の全部が下の語のときだけ読む
const CLOCK_WORD = [
  ['L', new RegExp(LABEL, 'y')], ['T', /(翌朝?|朝|深夜|午前|AM)?(\d{1,2}):(\d{2})/iy], ['O', /OPEN|オープン|開店/iy], ['C', /CLOSE|閉店/iy],
  ['R', /~|-|から|より/y], ['M', /まで|迄/y], ['', /(?:営業)?時間|営業|のみ|です|となります|[はのがに、,・/:()【】\[\]「」♪!★☆\s]/y],
];
// 並びの形: 始まりと終わり／始まり～CLOSE／OPEN～終わり／開店／閉店／始まりだけ／終わりだけ／時刻だけ
const CLOCK_FORM = /(L)?(?:(O?TRC?TM?C?)|(TRC)|(ORTM?C?)|(OTR?|TR?O)|(CTM?|TM?C)|(TR)|(RTM?|TM)|(T))/g;
// 端の配列（営業時間の欄より短いもの）。営業時間の行でなければ undefined、時刻が残れば null（どの日のどちらの端か決まらない）。
// place: notice（お知らせ・「営業時間」と書いた注記）・heading（料金欄の見出し。「18:00~CLOSE」は表の時間帯の名前）・plan（ほかの表の注記。開店・閉店の語のある時刻だけ。ほかはプランの時間）
function hoursLine(z, week, place = 'notice') {
  const items = [];
  for (let at = 0; at < z.length;) {
    const hit = CLOCK_WORD.map(([kind, pattern]) => { pattern.lastIndex = at; return [kind, pattern.exec(z)]; }).find(([, found]) => found?.[0]);
    if (!hit) return undefined;
    if (hit[0]) items.push({ kind: hit[0], found: hit[1] });
    at += hit[1][0].length;
  }
  const line = items.map(({ kind }) => kind).join('');
  if (!line.includes('T') || (place === 'plan' && !/^[LOTC]*[OC][LOTC]*$/.test(line)) || (place === 'heading' && /RC(?!T)|OR/.test(line))) return undefined;
  const edges = [];
  let label = null;
  let failed = false;
  const left = line.replace(CLOCK_FORM, (part, own, span, from, to, open, close, start, end, bare, offset) => {
    if (own) label = items[offset].found[0];
    const times = items.slice(offset, offset + part.length).filter(({ kind }) => kind === 'T').map(({ found }) => [Number(found[2]), Number(found[3])]);
    const days = label === null ? new Set(['全日']) : saidDays(label);
    // 「18時まで」だけの行は、営業時間の欄と合わなければ、店の閉店か前の行の続きか決まらない。「朝10時」「平日 12:00」だけの行は、開店か閉店か決まらない
    if (end?.startsWith('T') && label === null && agrees(closeAt(days, ...times[0]), week)) return '';
    failed ||= Boolean(bare) || (label === null && (line.includes('L') || Boolean(end?.startsWith('T'))));
    const next = items.slice(offset, offset + part.length).filter(({ kind }) => kind === 'T').at(-1).found[1];
    failed ||= Boolean(span || from || open || start) && vagueOpen(times[0][0]);
    failed ||= Boolean(span || to || close || end) && vagueClose(next, times.at(-1)[0], latestOf(week));
    if (span || from || open || start) edges.push({ days, open: times[0][0] * 60 + times[0][1], start: 0 });
    if (span || to || close || end) edges.push(closeAt(days, ...times.at(-1)));
    return '';
  });
  return failed || left ? null : edges.filter((edge) => !agrees(edge, week));
}
const latestOf = (week) => (week ? Math.max(...Object.values(week).filter(Boolean).map(([, close]) => close)) : Infinity);
// 文の中の「…営業」「…オープン」「…閉店」（hoursSaid と同じ形）を全部外した残りに時刻が無く、朝夜も決まるか（{ edges, whole }）
function saidWhole(z, week) {
  let left = z.replace(DAY_OF_MONTH, '\u0000');
  let vague = false;
  for (const pattern of [...SAID, ...SAID_CLOSE]) {
    left = left.replace(pattern, (...found) => {
      if (pattern === SAID[0]) vague ||= vagueClose(found[4], found[5], latestOf(week));
      if (SAID_CLOSE.includes(pattern)) vague ||= vagueClose(found[2], found[3], latestOf(week));
      else vague ||= vagueOpen(found[2]);
      return '\u0001';
    });
  }
  return { edges: hoursSaid(z, week), whole: !vague && !CLOCK.test(left) };
}
const wideClocks = (text) => evenClocks(clocks(kanjiClocks(text)));
// 帯の時刻を変えないと決まる文（noteEdges と同じ形）
const minorClock = (z) => !CLOCK.test(z.replace(EARLY, '')) || MINOR.test(z) || AGE_CHECK.test(z) || ENTRY.test(z);
const HOURS_TITLE = /(?:営業時間(?:変更|短縮)*|(?:短縮|時短)営業)(?:の(?:お知らせ|ご?案内))?[はが:】]*$/;
const TO_CLOSING = /\d{1,2}:\d{2}(?:~|から|の)?閉店時?(?:まで)?|(?:~|から)閉店時?(?:まで)?/g; // 「23時~閉店まで」はプランの終わり
// 表の外の時刻の行 1 つの、店の開店・閉店の端。店の時刻でなければ []、どちらとも言えなければ null（帯を使わない）。
// before: 前の行（近い順）。names: 表の時間帯（料金欄の見出しが、その名前かを見る）
function shopTimes(z, week, place, { before, after, names, read }) {
  const about = place !== 'plan' || /営業時間/.test(z) || HOURS_TITLE.test(before[0] ?? '');
  const said = saidWhole(z, week);
  if (about && (minorClock(z) || notShopHours(z, before, after))) return [];
  if (place === 'heading' && (planHeading(z) || (bareSpan(z) && names.has(spanName(z))))) return [];
  const line = hoursLine(z, week, about && place === 'plan' ? 'notice' : place);
  if (line === null) return null;
  if (line) return line;
  if (said.whole || read) return said.edges;
  return about || (/営業|閉店|開店|閉ま|店じまい|退店|(?:当|お)店は/.test(z.replace(TO_CLOSING, '')) && !minorClock(z) && !PLAN_TIME.test(z)) ? null : said.edges;
}
const SHOP_WORD = /営業|閉店|開店|オープン|OPEN(?!~)|(?<!~)CLOSE/i; // 「OPEN~18:00」はプランの時間にも使う
const PLAN_TIME = /受付|プラン|パック|フリータイム|コース|上記料金|ご?入[室店]/;
const bareSpan = (z) => z.replace(/[【】翌朝\s]/g, '') === spanName(z);

// 「朝10時」と「OPEN!」の 2 行に分かれた開店・閉店を 1 行にする
const OPEN_LINE = String.raw`(?:OPEN|オープン|開店|CLOSED?|閉店|クローズ|LAST|ラスト)`;
const CLOCK_LINE = String.raw`(?:朝|翌朝?|深夜|夜|午前|午後|[AP]\.?M\.?)?[ ]*\d{1,2}(?:時(?!間)|:\d{2})(?:[AP]M)?`;
const joinClockLines = (text) => String(text ?? '').normalize('NFKC')
  .replace(new RegExp(String.raw`^([^\S\n]*${CLOCK_LINE})[^\S\n]*\n(?=[^\S\n]*${OPEN_LINE}[^\S\n]*[!♪。]*[^\S\n]*$)`, 'gim'), '$1 ')
  .replace(new RegExp(String.raw`^([^\S\n]*${OPEN_LINE})[^\S\n]*[!♪。]*[^\S\n]*\n(?=[^\S\n]*${CLOCK_LINE}[^\S\n]*[!♪。]*[^\S\n]*$)`, 'gim'), '$1 ');

// 営業時間の欄を決まった形（web/bigecho.js の parseWeekHours と同じ）で読んだ後に残る文字。その曜日の括弧書きの時刻（「日曜・祝祭日 10:00～4:00（当面の間24:00閉店）」）は、
// その曜日の端として読む。ほかの文字が残れば null（その曜日の開店・閉店を決められない）
const CELL_DAY = /(月|火|水|木|金|土|祝前|日曜・祝祭)(?:曜)?日?\d{1,2}:\d{2}[～〜~]\d{1,2}:\d{2}/g;
function cellEdges(hours, week) {
  if (!week) return [];
  const edges = [];
  const z = B.norm(hours);
  const days = [...z.matchAll(CELL_DAY)];
  if (z.slice(0, days[0]?.index)) return null;
  for (const [i, day] of days.entries()) {
    const rest = z.slice(day.index + day[0].length, days[i + 1]?.index).replace(/^[、,/]$/, '');
    if (!rest) continue;
    const said = /^\(([^()]*)\)$/.exec(rest)?.[1];
    const found = said && hoursLine(`${day[1] === '日曜・祝祭' ? '日・祝' : day[1]}は${wideClocks(said).replace(/^(?:当面の間|しばらくの間|現在)は?、?/, '')}`, week);
    if (!found) return null;
    edges.push(...found);
  }
  return edges;
}

// 日付のある文にまざった、日付の外にも効く時刻。日付の話は日付の文の読み方（watchSentences）が見る。曜日つきの時刻（「12/21～12/31は年末料金となります 金・土は
// 翌8:00まで」「日曜日、12/21～12/24は翌5時閉店」）は、日付とは別にその曜日の端としても読む。inSlot（30 分表の注記）で読み切れない時刻が残れば null
const ANY_DAY = `(?:平日|週末|全日|毎日|${DAY_WORD})`;
const WEEKLY = new RegExp(`(${ANY_DAY}(?:[~・、/]?${ANY_DAY})*)(?:のみ)?(?:[、・~]*\u0000)*[、・~]*は?、?(~?(?:翌朝?|朝)?\\d{1,2}:\\d{2}(?:~|から|より|まで|迄)?(?:の?営業|に?閉店|に?(?:オープン|OPEN|開店))?)(${ENDING})?(?=$|[・${SIDE}])`, 'gi');
const WEEKDAY = /[月火水木金土日]曜|土日|金土|平日|週末|全日|毎日|祝前|祝日|[月火水木金土日][・~][月火水木金土日]/;
// 1 字の曜日と、区切りの無い並び（「水は」「火水:」「月火水木12:00～」）。「本日は」「元日は」「2日は」は曜日ではない
const DAY_RUN = /(?:^|[^\p{Script=Han}\d]|時間|案内|知らせ)[月火水木金土日祝]+(?=は|も|の|に|のみ|だけ|[^\p{L}]|$|OPEN|CLOSE|オープン|翌|朝|夜|昼)/iu;
const AFTER_END = /(?<=です|ます|ました|ません|開催|実施中)/;
function datedEdges(sentence, range, week, inSlot) {
  const edges = [];
  const z = clocks(sentence).replace(DATE, '\u0000').replace(DAY_OF_MONTH, '\u0000');
  if (!CLOCK.test(z)) return edges;
  let failed = false;
  const left = z.replace(WEEKLY, (whole, label, said, ending) => {
    const apart = /営業|閉店|オープン|OPEN|開店/i.test(said) ? hoursSaid(`${label}は${said}`, week) : noteEdges(`${label}は${said}${ending ?? ''}`, range, week);
    if (apart) edges.push(...apart);
    else failed = true;
    return '\u0000';
  });
  for (const part of left.split(AFTER_END)) {
    if (part.includes('\u0000') || !CLOCK.test(part)) continue;
    edges.push(...hoursSaid(part, week));
    failed ||= BAND_PRICE.test(part) || (WEEKDAY.test(part) && /[昼夜]|閉店/.test(part));
  }
  return failed || (inSlot && WEEKDAY.test(left.replace(/(?:平日|週末|全日|毎日)の?料金/g, '')) && CLOCK.test(left)) ? null : edges;
}

const bandSlot = (section) => /30分/.test(B.norm(`${section.time} ${section.title} ${section.heading}`)) && !PLAN_LABEL.test(B.norm(`${section.time} ${section.title}`));
// 帯の端を見る 30 分表か（regular.mjs が、条件つきのプランの表と分けるのに使う）
export const bandTable = bandSlot;
const bandRange = (section) => [section.time, section.title, section.heading].map(rangeOf).find(Boolean) ?? null;

// 30 分表の注記の文の全部が、営業時間・帯の端・受付の終わりだけを言う決まった形か（帯に効くものは bandEdges が使う）。
// text は bandEdges に渡す分け方（unitsFor）で分けた文 1 つ。日付のある文を飛ばす条件も bandEdges と同じ HAS_DATE
export function readsBandTime(text, section, week) {
  const z = clocks(text).replace(/^※/, '');
  if (!CLOCK.test(z) || HAS_DATE.test(z) || EARLY.test(z) || MINOR.test(z)) {
    EARLY.lastIndex = 0;
    return false;
  }
  return bandSlot(section) && noteEdges(z, bandRange(section), week) !== null;
}

// h3 の時間帯が題と違っていても、同じ h3 の別の期間の表の題と同じなら、h3 はその表のもの（「昼料金 OPEN～19:00」の下に 12/15～17 の
// 「OPEN～19:00」と 12/19～ の「OPEN～18:00」が並ぶ。be-1313）。この表の時間帯は題のとおりに読む
function groupHeading(section, range, sections) {
  const head = rangeOf(section.heading);
  if (!head || !range || sameRange(head, range)) return section.heading;
  const owner = sections.some((other) => other !== section && other.heading === section.heading && bandSlot(other)
    && [other.time, other.title].map(rangeOf).some((own) => own && sameRange(own, head)));
  return owner ? clocks(section.heading).replace(head.text, '\u0000') : section.heading;
}

// 昼・夜・室料の時刻を言う文か（お知らせとほかの表の注記）。「夜料金のご案内！翌8:00まで」のように「！」でつながった文は、つながった全部で見る
const PART = /[※。\n■●◆★☆]/;
function bandTalk(units, text) {
  const tight = (value) => B.norm(value).replace(BAR_ON_ROOM, '');
  const parts = namedDays(text).split(PART).map(tight);
  return units.filter((unit) => BAND_PRICE.test(tight(unit)) || parts.some((part) => BAND_PRICE.test(part) && part.includes(tight(unit))));
}

// 店の 30 分表の見出し（時間帯・題・h3・列見出し）と注記から、昼・夜の帯の端を集める。
// 読めない時刻が 1 つでも残れば null（どの帯の端か決められないので、その店の帯は使えない）
// unitsFor: 文の分け方（変換では watchSentences と同じ関数）
// stopsDays: 日付のある文が、その日を全部止める文か（「12/31~1/3は短縮営業」。bigecho.mjs の stopsOwnDays）
export function bandEdges(shop, unitsFor = plainUnits, stopsDays = () => false) {
  const edges = [];
  const week = B.parseWeekHours(shop.hours);
  const add = (found) => {
    if (found) edges.push(...found);
    return Boolean(found);
  };
  if (!add(cellEdges(shop.hours, week))) return null;
  const names = new Set((shop.sections ?? []).flatMap((section) => [section.time, section.title, section.heading]).map((label) => spanName(wideClocks(label))).filter(Boolean));
  // お知らせ・料金欄の見出し・ほかの表の注記: 昼・夜・室料の時刻を言う文と、店の開店・閉店を言う文。
  // 前の行が日付・時期・催し・プランの見出しなら、その下の時刻は店の全部の日の時刻にしない（heading）
  const outside = (text, place) => {
    const units = unitsFor(place === 'plan' ? text : joinClockLines(text));
    const talk = new Set(bandTalk(units, text));
    let heading = null;
    const found = units.map((unit, at) => {
      if (HAS_DATE.test(B.norm(unit))) {
        heading = !stopsDays(unit, text) ? 'season' : /休/.test(B.norm(unit)) ? 'closed' : 'day';
        return datedEdges(unit, null, week, false);
      }
      const own = talk.has(unit) ? noteEdges(unit, null, week) : [];
      const z = wideClocks(unit);
      if (!own || MONTH.test(z) || !CLOCK.test(z)) {
        heading = headingKind(z);
        return own;
      }
      const times = shopTimes(z, week, place, { before: units.slice(0, at).reverse().map(B.norm), after: B.norm(units[at + 1]), names, read: talk.has(unit) });
      if (!times?.length) return times && own;
      // 「12/31~1/3は短縮営業」の下の「CLOSE 24:00」: その日はもう止まっている。休みの日の下の時刻（「1/1は店休日です」の下の「23時閉店」）と、曜日・全日の付いた時刻は店のふだんの時刻
      if (heading === 'day' && !WEEKDAY.test(z) && !DAY_RUN.test(z)) return own;
      return heading === 'season' || (heading === 'plan' && !SHOP_WORD.test(z)) ? null : [...own, ...times];
    });
    return found.includes(null) ? null : found.flat();
  };
  for (const section of shop.sections ?? []) {
    const slot = bandSlot(section);
    const range = slot ? bandRange(section) : null;
    const fields = [section.time, section.title, groupHeading(section, range, shop.sections)];
    if (slot) {
      let side = !range; // 時間帯が片側だけ・列見出しにある表。曜日つきの時刻があれば、どの帯の端か決められない
      for (const text of fields) {
        const read = range ? edgesOf(text, range) : { edges: [], left: plain(text, null).replace(OPENING, '\u0000') };
        if (!read) return null;
        const left = side ? read.left.replace(ONE_SIDE, '\u0000') : read.left;
        if (left !== read.left) side = false;
        if (CLOCK.test(left)) return null;
        edges.push(...read.edges);
      }
      for (const cell of section.header ?? []) if (!add(headerEdges(cell, range))) return null;
    }
    if (!slot) {
      if (!add(outside(section.note, 'plan'))) return null;
      continue;
    }
    // 日付のある文は、日付の文の読み方（bigecho.mjs の watchSentences）が日を止めるか時刻を切る。日付の外にも効く時刻だけをここで読む
    for (const sentence of unitsFor(section.note)) {
      if (!add(HAS_DATE.test(B.norm(sentence)) ? datedEdges(sentence, range, week, true) : noteEdges(sentence, range, week))) return null;
    }
  }
  for (const [i, text] of [shop.notice, ...(shop.price_notes ?? [])].entries()) if (!add(outside(text, i ? 'heading' : 'notice'))) return null;
  return edges;
}

// 表の昼の帯が数字の時刻（「8:00～17:00」）で始まるとき、その時刻（分）。無ければ null
function morningOf(tables) {
  const starts = (tables ?? []).flatMap((table) => table.plans).filter((plan) => plan.name === '30分')
    .map((plan) => /^(\d{1,2}:\d{2})[~〜～]/.exec(plan.hours)).filter(Boolean).map((found) => minutesOf(found[1])).filter((start) => start < NOON);
  return starts.length ? Math.min(...starts) : null;
}

// 1 日の食い違い { open, close, gaps }（分。食い違わない側は null。gaps は昼と夜のどちらか決まらない時間 [[始まり, 終わり]]。無ければ欄ごと無い）。何も無ければ null。
// today・next: { week（日〜土）, hol, eve }。hours: その日に当たりうる営業時間 [[開店, 閉店]]。morning: 翌日の昼の表が始まる時刻
function cutOf(edges, today, next, hours, morning) {
  if (!hours.length) return null;
  const hit = (days, day) => days.has(day.week) || (day.hol && days.has('祝')) || (day.eve && days.has('祝前'))
    || days.has('全日') || days.has('毎日') || (days.has('平日') && !day.hol && !/[土日]/.test(day.week));
  const first = Math.min(...hours.map(([open]) => open));
  const last = Math.max(...hours.map(([, close]) => close));
  let open = null;
  // 翌日の昼の表が始まる時刻を、前日の夜の帯が越えない
  let close = morning !== null && last > morning + DAY ? morning + DAY : null;
  const gaps = [];
  for (const edge of edges) {
    if (edge.gap) {
      if (hit(edge.days, today) && first < edge.gap[1] && last > edge.gap[0]) gaps.push(edge.gap);
    } else if (edge.open !== undefined) {
      if (hit(edge.days, today) && Math.max(first, edge.start) < edge.open) open = Math.max(open ?? 0, edge.open);
      if (hit(edge.days, next) && last > edge.open + DAY) close = Math.min(close ?? Infinity, edge.open + DAY);
    } else if (hit(edge.days, today) && Math.min(last, edge.end) > edge.close) close = Math.min(close ?? Infinity, edge.close);
  }
  return cutFrom(open, close, gaps);
}
function cutFrom(open, close, gaps) {
  const own = [...new Map(gaps.map((gap) => [String(gap), gap])).values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return open === null && close === null && !own.length ? null : { open, close, ...(own.length ? { gaps: own } : {}) };
}

// 日付つきの表: 食い違う日だけを別の表に分ける（dated.edges に { open, close } を残し、build が cutEdges を掛ける）。
// calendar: { hoursOnDay(day, week), isHoliday(day) }（bigecho.mjs）
export function splitEdges(dated, edges, week, { hoursOnDay, isHoliday }) {
  const about = (day) => ({ week: WEEK[new Date(day * DAY * 60000).getUTCDay()], hol: isHoliday(day), eve: isHoliday(day + 1) });
  const days = new Map();
  const tables = new Map();
  const cuts = new Map();
  const marks = new Map();
  const mornings = new Map([...dated.tables].map(([key, entry]) => [key, morningOf(entry.regular)]));
  const known = [...mornings.values()].filter((start) => start !== null);
  // 翌日の表が分からない日は、店の表のうちいちばん早い始まり
  const morningAfter = (day) => (mornings.has(dated.days.get(day + 1)) ? mornings.get(dated.days.get(day + 1)) : known.length ? Math.min(...known) : null);
  for (const [day, key] of dated.days) {
    const cut = key === '?' ? null : cutOf(edges, about(day), about(day + 1), hoursOnDay(day, week), morningAfter(day));
    const own = cut ? `${key}|edge:${cut.open}~${cut.close}${cut.gaps ? `|${cut.gaps.join('|')}` : ''}` : key;
    days.set(day, own);
    if (key === '?') continue;
    tables.set(own, dated.tables.get(key));
    if (dated.cuts.has(key)) cuts.set(own, dated.cuts.get(key));
    if (cut) marks.set(own, cut);
  }
  if (!marks.size) return dated;
  // 表の並びは元のまま（分けた表は元の表のすぐ後ろ）
  const order = [...dated.tables.keys()].flatMap((key) => [...tables.keys()].filter((own) => own === key || own.startsWith(`${key}|edge:`)));
  return { ...dated, days, tables: new Map(order.map((own) => [own, tables.get(own)])), cuts, edges: marks };
}

// 通常の表（1 つの表を全部の曜日に使う）: 起こりうる日（曜日 × 祝日 × 祝前日）の食い違いを合わせたもの。無ければ null
// tables: 通常の表（web/bigecho.js の convertBigEcho が読んだ表）
export function weeklyCut(edges, week, tables) {
  if (!week) return null;
  const morning = morningOf(tables);
  let open = null;
  let close = null;
  const gaps = [];
  for (let w = 0; w < 7; w += 1) {
    for (const hol of [false, true]) {
      for (const eve of [false, true]) {
        const hours = [week[WEEK[w]], hol && week.日祝, eve && week.祝前].filter(Boolean);
        const cut = cutOf(edges, { week: WEEK[w], hol, eve }, { week: WEEK[(w + 1) % 7], hol: eve, eve: false }, hours, morning);
        if (cut?.open != null) open = Math.max(open ?? 0, cut.open);
        if (cut?.close != null) close = Math.min(close ?? Infinity, cut.close);
        gaps.push(...(cut?.gaps ?? []));
      }
    }
  }
  return cutFrom(open, close, gaps);
}

// 帯を cut の時刻で分け、外側の帯と cut.gaps の帯の金額を "?" にする（コースごとに同じプランを残し、「単位料金なし」にはしない）
export function cutEdges(table, cut) {
  if (!table || !cut) return table;
  const at = (edge) => (edge === 'OPEN' ? -Infinity : edge === 'CLOSE' ? Infinity : clockToMinutes(edge));
  const bands = [];
  const plans = table.plans.filter((plan) => plan.kind !== 'unit');
  table.bands.forEach((band, index) => {
    // もう全部 "?" の帯は分けない
    const unknown = table.plans.every((plan) => plan.kind !== 'unit' || plan.band !== index || plan.rows.every((row) => row.prices.every((price) => price === '?')));
    const points = unknown ? [] : [...new Set([cut.open, cut.close, ...(cut.gaps ?? []).flat()])].filter((point) => point !== null && at(band.from) < point && point < at(band.to)).sort((a, b) => a - b);
    const edges = [band.from, ...points.map(minutesToClock), band.to];
    for (let i = 0; i + 1 < edges.length; i += 1) {
      const [from, to] = [edges[i], edges[i + 1]];
      const outside = (cut.open !== null && at(to) <= cut.open) || (cut.close !== null && at(from) >= cut.close)
        || (cut.gaps ?? []).some(([start, end]) => at(from) >= start && at(to) <= end);
      const at2 = bands.push({ ...band, from, to }) - 1;
      for (const plan of table.plans.filter((item) => item.kind === 'unit' && item.band === index)) {
        const width = (plan.customers ?? table.customers).length;
        plans.push({
          ...plan, band: at2,
          ...(outside ? { rows: [{ label: '全日', days: labelToDays('全日'), prices: Array(width).fill('?') }] } : {}),
        });
      }
    }
  });
  const units = plans.filter((plan) => plan.kind === 'unit');
  return { ...table, bands, plans: [...units, ...plans.filter((plan) => plan.kind !== 'unit')] };
}

// ---- 1 ドリンクの最低額（SPEC 5.9 の min_yen） ----

const TAX = String.raw`(?:\(税込\))?`;
const DRINK_ORDER = 'ドリンクの注文';
// 1 人が注文するドリンクの最低額だと言い切る文と、注文の条件の言い方。文の全部が一致したときだけ読む
const MINIMUM = [
  [new RegExp(String.raw`^別途(\d{3,4})円${TAX}以上のドリンク代のご注文(?:か|または)飲み放題の選択が必要です$`), 'ドリンクの注文か飲み放題の選択'],
  [new RegExp(String.raw`^1ドリンクオーダー制はお(?:一人|1人|ひとり)様ドリンク1杯以上\((\d{3,4})円(?:税込)?~(?:税込)?\)のご注文をお願い(?:いた|致)します$`), DRINK_ORDER],
  [new RegExp(String.raw`^(?:室料と別途で)?(?:ワン|1)ドリンクは(\d{3,4})円${TAX}~$`), DRINK_ORDER],
];
// 最低額を変えないと決まる文: ドリンクバーを付けるときの金額（最低額より安ければ、それが最低額かもしれないので使わない）
const BAR_PRICE = new RegExp(String.raw`^ドリンクバーの?(?:ご利用)?は(?:別途|室料\+|\+)(\d{3,4})円${TAX}(?:にて承ります|で?ご利用(?:いただけます|頂けます|できます)|となります)$`);
// 飲み物・注文・金額の話をする語。この語のある文は、店のどこに書いてあっても、読んでよい形（下の READABLE）でなければ最低額を決めない
const ABOUT_ORDER = /ドリンク|ﾄﾞﾘﾝｸ|オーダー|注文|杯|飲み?物|飲み?放題|DB|持ち?込|円|¥|必須|必要|最低|最少|\d以上/i;
// 最低額と関係がないと決まる言い方（飾りの記号と【】で区切った 1 つ分の全部が一致したときだけ）
const READABLE = [
  /^(?:(?:ソフト)?ドリンクバー付き?|(?:1|ワン)ドリンクオーダー制(?:\(ドリンク代別料金\))?)$/, // 表の題
  /^(?:室料\+)?(?:ソフト)?ドリンクバー込みの料金です$/,
  /^お(?:一人|1人|ひとり)様利用は、上記(?:30分|パック|フリータイム)料金(?:\d+区分は)?\+\d+円(?:、\d+区分は\+\d+円)?となります$/, // 1 名様の追加料金
  // 飲み放題つきのパックと宴会のコース
  /^\d時間飲み放題パック$/, /^カラオケ\d時間\+アルコール飲み放題付き?$/, /^飲み放題はベーシックプラン\(生ビール付\)となります$/, /^\d{4,}円(?:税込|\(税込\))?$/,
  /^お(?:一人|1人|ひとり)様\d{4,}円~\+ドリンク(?:料金|代)$/, /^(?:カジュアル|スタンダード|デラックス)コース\(\d{4,}円\)(?!.*(?:ドリンク|飲|杯|注文|円|必)).*$/,
  /^お得な飲み放題プラン$/, /^ドリンクバー\(\+\d+円\)アルコール飲み放題\(\+\d+円\)$/, /^飲み放題プランまたはワンドリンクのご注文をお願い(?:いた|致)します$/,
];
const PIECE = /[【】♪!]|-{3,}・?|^・/;
const drinkSentences = (text) => plainUnits(text).map((part) => B.norm(part).replace(/[〜～]/g, '~').replace(/,/g, '')).filter(Boolean);
const readable = (sentence) => !ABOUT_ORDER.test(sentence) || BAR_PRICE.test(sentence)
  || sentence.split(PIECE).every((piece) => !ABOUT_ORDER.test(piece) || READABLE.some((pattern) => pattern.test(piece)));
const minimumIn = (sentence) => {
  for (const [pattern, what] of MINIMUM) {
    const found = pattern.exec(sentence);
    if (found) return { yen: Number(found[1]), what };
  }
  return null;
};
const oneDrink = (section) => /(?:1|ワン)ドリンク/.test(B.norm(section.title));

// 店の全部の文に、最低額を変えるかもしれない文が無いか。最低額の文は「1ドリンクオーダー制」の表の注記にあるものだけを読む
function ordersReadable(shop) {
  const texts = (shop.sections ?? []).flatMap((section) => [section.heading, section.time, section.title, ...(section.header ?? []), ...(section.rows ?? []).map((row) => row[0])]);
  return [shop.notice, ...(shop.price_notes ?? []), ...texts].flatMap(drinkSentences).every(readable)
    && (shop.sections ?? []).every((section) => drinkSentences(section.note).every((sentence) => (oneDrink(section) && minimumIn(sentence)) || readable(sentence)));
}

function minimumOf(section, shopTax) {
  let least = null;
  let taxed = false;
  const bars = [];
  const sentences = drinkSentences(section.note);
  for (const [index, sentence] of sentences.entries()) {
    const found = minimumIn(sentence);
    if (found) {
      // 前の文が言い切りでなければ（「★12/25以降★」）、その続きかもしれない
      if ((least && least.yen !== found.yen) || (index && !/(?:です|ます|ません|ください|下さい)$/.test(sentences[index - 1]))) return null;
      least ??= found;
      taxed = /税込/.test(sentence);
      continue;
    }
    const bar = BAR_PRICE.exec(sentence);
    if (bar) bars.push(Number(bar[1]));
  }
  if (!least || bars.some((price) => price < least.yen)) return null;
  // 税込だと決まるときだけ。表の金額に税抜と税込が並ぶ店（「70円(77円税込)」）の「500円～」は、どちらか分からない
  const label = B.norm(`${section.heading} ${section.time} ${section.title}`);
  const cells = (section.rows ?? []).flat().some((cell) => /税/.test(B.norm(cell)));
  return !taxed && (shopTax || cells || !/税込/.test(label)) ? null : least;
}

// 店の表 → 注記の最低額 { yen, what }（Map。無い表は載せない。同じ額・同じ言い方は同じ物にして、=== で比べられるようにする）
export function orderMinimums(shop) {
  const out = new Map();
  if (!ordersReadable(shop)) return out;
  const sections = shop.sections ?? [];
  const shopTax = [...sections.flatMap((section) => [section.heading, section.time, section.title, section.note]), ...(shop.price_notes ?? [])]
    .some((text) => /税[別抜]/.test(B.norm(text)));
  const same = new Map();
  for (const section of sections) {
    const least = minimumOf(section, shopTax);
    if (!least) continue;
    const key = `${least.yen}|${least.what}`;
    if (!same.has(key)) same.set(key, least);
    out.set(section, same.get(key));
  }
  return out;
}

// 読んだ列に、その表の最低額を付ける（web/bigecho.js の buildPlans は drinks の中身をそのままプランに移す）
export function withMinimum(column, least) {
  return least === undefined ? column : { ...column, drinks: { ...column.drinks, order_min: least } };
}

// 1 つのプランにまとまる列（同じ時間帯・同じ飲み物の条件）の最低額が食い違うか、書いていない列があれば外す
export function agreeMinimum(columns) {
  const same = (a, b) => a.hours === b.hours && a.drinks.drink === b.drinks.drink;
  return columns.map((column) => {
    if (column.drinks.order_min === undefined || columns.every((other) => !same(column, other) || other.drinks.order_min === column.drinks.order_min)) return column;
    const { order_min: _, ...drinks } = column.drinks;
    return { ...column, drinks };
  });
}

// 通常の表（web/bigecho.js の convertBigEcho が読んだ表）のプランに、元の表の最低額を付ける。
// 同じ名前・時間帯・飲み物の条件の表が 2 つ以上あれば、全部に同じ額が書いてあるときだけ
export function baseMinimums(tables, shop) {
  const minimums = orderMinimums(shop);
  if (!minimums.size) return tables;
  const found = new Map();
  for (const section of shop.sections) {
    const columns = B.isSlotSection(section) ? (B.readSection(section, true) ?? []).map((column) => ({ ...column, name: '30分' })) : B.readFixed(section, true).columns ?? [];
    for (const column of columns) {
      const key = `${column.name}|${column.hours}|${column.drinks.drink}`;
      found.set(key, new Set([...(found.get(key) ?? []), minimums.get(section)]));
    }
  }
  return tables.map((table) => ({
    ...table,
    plans: table.plans.map((plan) => {
      const values = found.get(`${plan.name}|${plan.hours}|${plan.drink ?? ''}`);
      const [least] = values?.size === 1 ? values : [];
      return least === undefined ? plan : { ...plan, order_min: least };
    }),
  }));
}
