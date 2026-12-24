// まねきねこのパターンの表・カレンダーの注記の読み足し（2026-12-24。maneki.mjs が呼ぶ。通信しない）。
//
// 決まり: 読んでよい文を決める。文の全体が、決まった文（完全一致）か、決まった形（^…$）に当たるときだけ読む。一部の語の一致では通さない。
//   1. 30 分の料金・日・営業時間を変えない文（載せないプランだけ・1 名様や一般だけの話）: 決まった文だけ
//   2. 日や区分ごとに開店・閉店の時刻を書いた文: 当たる日の表の時間帯を、その時刻で切る（切った外に金額を置かない）
//   3. どの日のことか・いくらかが書いていない文: 当たりうる日か時間帯を "?" にする
// どれにも当たらない文がある店は、今までどおり店ごと不明（notice_unclear）。文は NFKC・空白消し・「〜」を「~」にしたあとの文字で比べる。
// 店の id は見ない。

import { beforeDoubt, eitherWay } from './cell-times.mjs';
import { partialRules } from './partial.mjs';

const S = String.raw;
const LATE = 1440;

// ---- 1. 決まった文 ----

const SOLO_AND_GENERAL = ['nonMemberSolo']; // 一般と 1 名様は "?"（書かれた追加額・倍率は金額にしない）
// パターンの表の注記。値は maneki.mjs の EXACT_NOTES と同じ「立てる印」
export const MORE_NOTES = [
  ['※非会員・お一人様(会員)の場合⇒30分+150円/フリータイム+500円', SOLO_AND_GENERAL],
  ['※お一人様(非会員)の場合⇒30分+300円/フリータイム+500円', SOLO_AND_GENERAL],
  ['※非会員の方、お一人様で利用される場合、料金が異なる場合がございます', SOLO_AND_GENERAL],
  ['※非会員の方は料金が異なります。お一人様の場合ACD期間の料金が異なります', SOLO_AND_GENERAL],
  ['※非会員の方、お一人様の場合料金が時間制50円/30分毎、フリー550円が加算されます', SOLO_AND_GENERAL],
  ['※お一人様・非会員様は通常料金に1.5倍料金がかかります', SOLO_AND_GENERAL],
  ['※非会員の方場合30分+110円、フリータイム+550円となります', ['nonMember']],
  // 載せないプラン（まふ・ZEROカラ・中学生）だけの話
  ['※まふの受付時間は、B,C,Dは23:00からになります', []],
  ['※C料金のまふは開始23:00~となります', []],
  ['※3ZEROカラ・中学生は12/19~1/11までC料金となります', []], // 「※3」は、ZEROカラの行の「※3」の印の説明
  ['※ZEROカラは12/19~1/11の期間中30分毎に110円受付時最大2時間まで', []],
  ['※「B」並び「D」の営業日では、夜フリータイム、まふに関して利用制限がある場合がございます', []], // 2 行に分かれた文
  // 問い合わせ先だけの話
  ['※詳細な料金は店頭にまでお問い合わせください', []],
  // 時間帯より年齢の条例（深夜の入店の制限）が先という断り。30 分の単価は変わらない
  ['※「時間帯」は基本となり条例が優先となりますのでご了承ください', []],
  // 題の「(会員)」（表の金額は会員のもの。元から会員の金額として読む）と飲み物の条件が 1 行に並んだもの
  ['(会員)※ワンドリンクオーダー制', ['noteOneDrink']],
];
// 2 行に分かれて描かれる注記の 1 行目（つないだ文が MORE_NOTES にあるときだけ 1 つの文として読む）
export const MORE_SPLIT_HEADS = ['※「B」並び「D」の営業日では、'];
// 30 分の金額は変えないが、利用できる人・時間に触れるので、原文を notices に残す文
export const MORE_NOTICE_NOTES = [
  '※小中高学生の方は、平日9時~15時受付不可(特別期間除く)',
];
const OR_BAR = /ワンドリンクオーダー制orドリンクバー制/;
const DRINK_CHOICE = /※ワンドリンクオーダー制C\.D日は/;
// 表の題の残り。given は、題の全体がこの形のときだけ使うという条件
export const MORE_TITLES = [
  ['会員様2名様以上', { kind: 'group' }],
  ['一人カラオケ・一般料金', { kind: 'solo' }], // 会員の 1 名様の金額として読む。一般は surcharge.mjs が決める
  ['※室料+ドリンクオプション制', {}], // 飲み物の条件は「ドリンクオプション制」（maneki.mjs が読む）
  ['orドリンクバー制', { given: OR_BAR, requirement: { order: { code: 'one_drink', text: 'ワンドリンクの注文、またはドリンクバーの注文が必要' } } }],
  // C・D の日は飲み物の条件が違い、額が書いていないので、飲み物の条件を「分からない」にする
  ['C.D日はドリンクバー、飲み放題コースからお選びください。', { given: DRINK_CHOICE, requirement: { order: { code: 'unknown', text: 'ワンドリンクオーダー制。C・Dの日はドリンクバーか飲み放題コースを選ぶ（金額は公式の表から決まらない）' } } }],
];
export const titleOf = (titles, rest, whole) => {
  const entry = titles.get(rest);
  return entry?.given && !entry.given.test(whole) ? undefined : entry;
};
// 「2名様以上での利用料金」と「1名様での利用料金」の題が、別のページに 1 つずつそろっているときだけ、2 名様以上・1 名様の表の題として読む（片方だけなら知らない題のまま）
const PAIR = new Map([['2名様以上での利用料金', '(2名様以上)'], ['1名様での利用料金', '1名様料金']]);
export function pairedTitles(pages) {
  const titles = pages.map((page) => page.map((token) => String(token[0]).normalize('NFKC').replace(/\s+/g, '')).filter((text) => PAIR.has(text)));
  if (pages.length !== 2 || titles.some((found) => found.length !== 1) || titles[0][0] === titles[1][0]) return pages;
  return pages.map((page, i) => page.map((token) => (String(token[0]).normalize('NFKC').replace(/\s+/g, '') === titles[i][0] ? [PAIR.get(titles[i][0]), ...token.slice(1)] : token)));
}
// カレンダーの下の、載せないプランだけの文
export const MORE_CALENDAR_PLAIN = [
  'ZEROカラは12月19日~1月11日まで30分毎110円のDB制となります',
  '朝うた、学割コースの料金変更の可能性があります',
  '黒Cはフリータイム実施あり11:00~18:00(税込み2,200円',
  'ZEROカラや小中料金は(月~金)に限り12/18までは室料0円となります',
];
// 「※」で切れた文の後ろ半分。すぐ前の文が決まった文のときだけ、その文の続きとして読む
const CALENDAR_TAILS = new Map([['一人・一般は+500円)', '黒Cはフリータイム実施あり11:00~18:00(税込み2,200円']]);
export const calendarTail = (text, notes) => CALENDAR_TAILS.has(text) && notes[notes.indexOf(text) - 1] === CALENDAR_TAILS.get(text);
// カレンダーの下の営業時間。within（分）は書かれたどの日の営業時間にも入る範囲で、表の時間帯がこの中に収まる店だけ読む（maneki.mjs の CALENDAR_HOURS と同じ）
const BEPPU_HOURS = '営業時間A料金・1月4日~1月7日:9時~翌5時B料金・12月25日・1月8日:9時~C料金・E料金:24時間営業D料金・1月3日・1月11日:~翌5時';
export const MORE_CALENDAR_HOURS = [
  ['営業時間ː12月25日~1月3日まで24時間営業となります', { within: [540, 1740], later: true }],
  [BEPPU_HOURS, { within: [540, 1740], later: true }],
];

// 注記の一部だけが、ほかの行の文字と離れて残ったもの。同じ高さの文字を全部つないだ文が決まった文のときだけ読む
const WHOLE_LINES = new Map([
  ['12/26~1/3', /^12\/26~1\/3:朝うた7:00~$/],
]);
const NO_FLAG = { flag: null };
// 文だけでは決まらず、表の種類・同じ行の文字も見て読む注記。tokens: [{ text, left, top, bottom }]
export function contextNote(text, { tokens, kind }) {
  const plain = text.replace(/。$/, '');
  // この表の金額が 1 名様（と一般）のものという文。1 名様の表のときだけ正しい
  if (plain === '※非会員の方、お一人様の料金表示となっております') return kind === 'solo' ? NO_FLAG : null;
  const whole = WHOLE_LINES.get(plain);
  if (!whole) return null;
  const y = (token) => (token.top + token.bottom) / 2;
  const at = tokens.find((token) => token.text === plain);
  if (!at) return null;
  const line = tokens.filter((token) => Math.abs(y(token) - y(at)) <= 2.5).sort((a, b) => a.left - b.left).map((token) => token.text).join('');
  return whole.test(line) ? NO_FLAG : null;
}

// ページの終わりで切れた文の 1 行目。続きが別のページの表の注記にあることを、使う側が dangling で確かめる
const DANGLING = new Map([['※「B」並び「D」の営業日では、', '夜フリータイム、まふに関して利用制限がある場合がございます。']]);
export const danglingNote = (text) => (DANGLING.has(text) ? { flag: null, needs: DANGLING.get(text) } : null);
export const danglingLeft = (reads) => reads.flatMap((read, i) => (read.needs ?? []).filter((tail) => !reads.some((other, k) => k !== i && other.noteLines.includes(tail))))[0];

// ---- 2・3. 日ごとの営業時間 ----
// 決まりは { labels: 文に出てくる区分, at: (day) => cut | null }。day は { date, label, weekday(0=日), holiday, yearEnd }。
// 営業時間の話でない決まりは clock: false（別のお知らせの営業時間と食い違わないので、突き合わせない）。
// listed: 区分ごとの営業時間の並び。並びに無い区分の日は決めない。endBy: 表の時間帯の終わり（分）がこれより遅ければ、店ごと決めない。
// cut は { open?, close?, doubtFrom?, doubtUntil?, unknown? }（分。close は翌日を 1440 足した値、doubtFrom はその時刻から・doubtUntil はその時刻まで金額が決まらない、unknown はその日が決まらない理由）

const HOURS_UNKNOWN = '営業時間が公式の文から決まらない日';
const md = (date) => date.slice(5);
const isWeekday = (day) => day.weekday >= 1 && day.weekday <= 5;
// 「平日」。月〜金のうち、祝日と 12/29〜1/3 は、平日の営業時間かどうか書いていないので、時間の違う所だけを決めない
const onPlainDays = (day, cut) => (!isWeekday(day) ? null : day.holiday || day.yearEnd ? eitherWay(cut) : cut);
const pad = (n) => String(n).padStart(2, '0');

const EXACT_RULES = new Map([
  // 「月曜美」は「月曜日」の誤字
  ['※A期間の月曜美~木曜日は営業時間が翌4時までとなります', { labels: ['A'], at: (day) => (day.label === 'A' && day.weekday >= 1 && day.weekday <= 4 ? { close: LATE + 240 } : null) }],
  // A の日と C の日曜は 3 時、B の日と C の土曜・D の日は 5 時。日曜でも土曜でもない C の日（祝日の月曜）は書いていない
  ['※AとCの日曜日は3時閉店、BとCの土曜日とDは5時閉店となります', {
    labels: ['A', 'B', 'C', 'D'],
    at: ({ label, weekday }) => {
      if (label === 'A' || (label === 'C' && weekday === 0)) return { close: LATE + 180 };
      if (label === 'B' || label === 'D' || (label === 'C' && weekday === 6)) return { close: LATE + 300 };
      return label === 'C' ? eitherWay({ close: LATE + 180 }) : null; // 3 時までは、どちらでも営業している
    },
  }],
  ['※平日とD期間以外の日曜日(1/3.1/11含む)は翌2時までの営業時間になります', {
    labels: ['D'],
    at: (day) => (['01-03', '01-11'].includes(md(day.date)) || (day.weekday === 0 && day.label !== 'D') ? { close: LATE + 120 } : onPlainDays(day, { close: LATE + 120 })),
  }],
  // 月が書いていない。どの月の 13 日・20 日でも早いほうの閉店にする
  ['※13日、20日は、営業時間が23時までとなり、フリーは22時までとなります', { labels: [], at: (day) => (['13', '20'].includes(day.date.slice(8)) ? { close: 1380 } : null) }],
  // 閉店が遅くなる話で、表の時間帯は変わらない（原文を残す）。除かれた 12/31 の閉店は書いていない。
  // 「変わらない」と言えるのは、表の時間帯がふだんの閉店（翌3時）までのときだけ。翌5時までの表なら、ほかの日の閉店が表から決まらない
  ['※金・土・一部D期間中(12月25日~)の閉店は翌5時となります(12月31日は除く)', { labels: ['D'], endBy: LATE + 180, at: (day) => (md(day.date) === '12-31' ? { unknown: HOURS_UNKNOWN } : null) }],
  // どの料金が変わるか書いていないので、12 月は全部決めない
  ['※12月は一部料金が変更する可能性がございますのでご了承ください', { labels: [], clock: false, at: (day) => (day.date.slice(5, 7) === '12' ? { unknown: '公式に「12月は一部料金が変更する可能性」とある日' } : null) }],
]);

const CLOCK = S`(翌)?(\d{1,2})(?::(\d{2})|時)`;
// 閉店の時刻（分）。「翌」の無い昼前の時刻は、どちらの日か決まらないので null
const closeOf = (next, hour, minute) => {
  const value = Number(hour) * 60 + Number(minute ?? 0);
  if (Number(minute ?? 0) > 59) return null;
  if (next) return value <= 720 ? value + LATE : null;
  return value >= 1080 && value <= LATE ? value : null;
};
const LABEL_CLOSE = new RegExp(S`^※「([A-Z]|通常\d?)」の営業時間は${CLOCK}まで(?:、フリータイムは翌?\d{1,2}(?::\d{2}|時)まで)?となります$`);
const DAYS_OPEN = /^※月~金は(\d{1,2})時オープンとなります$/;
// 「A13:00~翌2:00」「B13:00~翌2:00(金曜翌5:00)」「C10:00~翌5:00(日曜・祝翌2:00)」の並び
const LABEL_HOURS = S`([A-Z])(\d{1,2}):(\d{2})~翌(\d{1,2}):(\d{2})(?:\((金曜|日曜・祝)翌(\d{1,2}):(\d{2})\))?`;
const HOURS_LIST = new RegExp(S`^(?:営業時間:)?(?:${LABEL_HOURS})+$`);
const EXCEPTION = { 金曜: (day) => day.weekday === 5, '日曜・祝': (day) => day.weekday === 0 || day.holiday };

function patternRules(text) {
  let m = LABEL_CLOSE.exec(text);
  if (m) {
    const [, label] = m;
    const close = closeOf(m[2], m[3], m[4]);
    return close === null ? null : [{ labels: [label], at: (day) => (day.label === label ? { close } : null) }];
  }
  m = DAYS_OPEN.exec(text);
  if (m) {
    const open = Number(m[1]) * 60;
    if (open < 300 || open > 1080) return null;
    // 「月~金」は曜日を書いているので年末も当たる。祝日の月〜金はどちらか書いていないので、その時刻より前を決めない
    return [{ labels: [], at: (day) => (!isWeekday(day) ? null : day.holiday ? eitherWay({ open }) : { open }) }];
  }
  if (!HOURS_LIST.test(text)) return null;
  const items = [...text.matchAll(new RegExp(LABEL_HOURS, 'g'))].map((item) => ({
    label: item[1], open: Number(item[2]) * 60 + Number(item[3]), close: closeOf('翌', item[4], item[5]),
    other: item[6] ? { on: EXCEPTION[item[6]], close: closeOf('翌', item[7], item[8]) } : null,
  }));
  if (new Set(items.map((item) => item.label)).size !== items.length || items.some((item) => item.close === null || item.other?.close === null)) return null;
  return items.map(({ label, open, close, other }) => ({ labels: [label], listed: true, at: (day) => (day.label === label ? { open, close: other?.on(day) ? other.close : close } : null) }));
}

// パターンの表の注記のうち、日ごとの営業時間・料金の話。{ flag, keep, dayRules } か null
export function dayNote(text) {
  const plain = String(text ?? '').replace(/。$/, '');
  const rules = EXACT_RULES.has(plain) ? [EXACT_RULES.get(plain)] : patternRules(plain) ?? partialRules(plain);
  return rules && { flag: null, keep: true, dayRules: rules };
}
// カレンダーの下の文。「★がある日」は、★の印が文字の並びに残っていないので、どの日の 23 時以降も決めない（23 時までは表のとおり）
const CALENDAR_RULES = new Map([['★がある日は23時以降、時間制+150円', [{ labels: [], at: () => ({ doubtFrom: 1380 }) }]]]);
export const calendarRules = (text) => CALENDAR_RULES.get(text) ?? null;

// 暦の日ごとの cut の並び（当たらない日は null）。文の区分が表の列に無い・表の時間帯が endBy より遅くまであるときは null（店ごと決めない）
export function dayCuts(rules, days, { columns, isHoliday, latestEnd }) {
  if (rules.some((rule) => rule.labels.some((label) => !columns.includes(label)) || (rule.endBy !== undefined && !(latestEnd <= rule.endBy)) || (rule.fits && !rule.fits(days, latestEnd)))) return null;
  const listed = rules.filter((rule) => rule.listed).flatMap((rule) => rule.labels);
  return days.map(({ date, label }) => {
    const day = { date, label, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), holiday: isHoliday(date), yearEnd: md(date) >= '12-29' || md(date) <= '01-03' };
    // 区分ごとの並びがあるのに、この日の区分（表の列にあるもの）が書かれていない: 表の時間帯は営業時間より広いので決めない
    if (listed.length && columns.includes(label) && !listed.includes(label)) return { unknown: HOURS_UNKNOWN };
    const cuts = rules.map((rule) => rule.at(day)).filter(Boolean);
    if (!cuts.length) return null;
    const unknown = cuts.find((cut) => cut.unknown)?.unknown;
    if (unknown) return { unknown };
    const pick = (key, choose) => { const values = cuts.map((cut) => cut[key]).filter(Number.isFinite); return values.length ? { [key]: choose(...values) } : {}; };
    return { ...pick('open', Math.max), ...pick('close', Math.min), ...pick('doubtFrom', Math.min), ...pick('doubtUntil', Math.max) };
  });
}

// 載せないプランの行の中に書かれた営業時間（「12/25~1/2 24時間営業:夜フリータイム翌6:00まで」）。lines は同じ高さの文字をつないだ文。
// 表の時間帯が翌5時より後まである店は、時間帯が 24 時間営業の日の形なので、書かれた期間だけを営業時間の分かる日（hours）にする（ほかの日は "?"）。
// 営業時間の話（hoursWords と、時刻か日付があるもの）で、この形でない文があれば unclear（店ごと決めない）
const PLAN_ALL_DAY = /^(\d{1,2})\/(\d{1,2})~(\d{1,2})\/(\d{1,2})24時間営業:(?:夜フリータイム|深夜フリータイム|まふ)翌\d{1,2}:\d{2}まで$/;
const HOURS_WORD = /営業|開店|閉店|オープン|クローズ|OPEN|CLOSE|24h/i;
// 時間帯の欄の「OPEN」「CLOSE」「閉店1時間前」でない、営業時間の語のある文字
export const hoursWords = (text) => HOURS_WORD.test(text) && !/^(?:OPEN|CLOSE|(?:営業)?(?:開店|閉店)(?:\d+(?:時間|分)前)?)$/i.test(text);
export function planRowHours(lines, latestEnd) {
  const texts = lines.filter((text) => /\d(?::\d{2}|時(?!間)|[\/月日])|24(?:h|時間)/i.test(text));
  const found = texts.map((text) => PLAN_ALL_DAY.exec(text));
  const at = found.indexOf(null);
  if (at >= 0) return { unclear: texts[at] };
  const dates = found.map((m) => [`${pad(m[1])}-${pad(m[2])}`, `${pad(m[3])}-${pad(m[4])}`, ['05:00', '29:00']]);
  return { texts, hours: dates.length && latestEnd > LATE + 300 ? [{ week: {}, dates }] : [] };
}

// 注記・カレンダーの営業時間を使う店の、別のお知らせに営業時間の話があるか。営業時間の語と時刻があるもののほかに、
// 語が無くても、載せないプランの話でない文に時刻があれば、開店・閉店の話かもしれないとみなす
export const hoursInNews = (text, sentences, skippedPlan) => (HOURS_WORD.test(text) && /\d(?::\d{2}|時)|24h|正午/i.test(text))
  || sentences.some((part) => /\d(?::\d{2}|時(?!間))|24h|正午/i.test(part) && !skippedPlan.test(part));

const show = (n) => `${pad(Math.floor(n / 60))}:${pad(n % 60)}`;
const minutes = (clock) => Number(clock.slice(0, -3)) * 60 + Number(clock.slice(-2));
// 表の時間帯を cut で切る。変わらなければ同じ表、時間帯が残らない・切った後の終わりが決まらないなら null
export function cutTable(table, { open = 0, close = Infinity, doubtFrom = Infinity, doubtUntil = 0 }) {
  const bands = [];
  const plans = [];
  let changed = false;
  table.bands.forEach((band, at) => {
    const from = Math.max(minutes(band.from), open);
    const end = band.to === 'CLOSE' ? Infinity : minutes(band.to);
    const to = Math.min(end, close);
    if (from >= to) { changed = true; return; }
    changed ||= from !== minutes(band.from) || to !== end || to > doubtFrom || from < doubtUntil;
    const pieces = from >= doubtFrom ? [[from, to, true]] : to > doubtFrom ? [[from, doubtFrom, false], [doubtFrom, to, true]] : [[from, to, false]];
    for (const [first, last, doubt] of pieces.flatMap((piece) => beforeDoubt(piece, doubtUntil))) {
      bands.push({ ...band, from: show(first), to: last === Infinity ? 'CLOSE' : show(last) });
      for (const plan of table.plans.filter((item) => item.band === at)) {
        plans.push({ ...plan, band: bands.length - 1, rows: plan.rows.map((row) => ({ ...row, days: [...row.days], prices: row.prices.map((price) => (doubt ? '?' : price)) })) });
      }
    }
  });
  if (!changed) return table;
  return plans.length ? { ...table, bands, plans } : null;
}
const nice = (n) => (n >= LATE ? `翌${Math.floor((n - LATE) / 60)}:${pad(n % 60)}` : `${Math.floor(n / 60)}:${pad(n % 60)}`);
// 期間の名前に付ける説明（「14:00から」「翌4:00まで」「23:00からは決まらない」）
export const cutText = ({ open, close, doubtFrom, doubtUntil }) => [
  open === undefined ? '' : `${nice(open)}から`, close === undefined ? '' : `${nice(close)}まで`, doubtFrom === undefined ? '' : `${nice(doubtFrom)}からは公式の文から決まらない`,
  doubtUntil === undefined ? '' : `${nice(doubtUntil)}までは公式の文から決まらない`,
].filter(Boolean).join('・');

// ---- カレンダーの題が最後に描かれたページ・パターンの表のページの告知 ----

// 暦の題と営業時間の文が、文字の並びの最後にあるページ。最後の文が決まった営業時間の文のときだけ、題を先頭に、文を「※」の文にして返す
export function titleFirst(notices) {
  return (notices ?? []).map((notice) => {
    const m = /^\s*(日\s+月\s+火\s+水\s+木\s+金\s+土\s[^]*?)特別料金表カレンダー\s*(営業時間[^※]*)$/.exec(String(notice?.text ?? '').normalize('NFKC'));
    if (!m || m[2].replace(/\s+/g, '').replace(/〜/g, '~') !== BEPPU_HOURS) return notice;
    return { ...notice, text: `特別料金表カレンダー ${m[1].trim()} ※${m[2].trim()}` };
  });
}
// パターンの表のページの文（文字の並び）から、表の読み方が 1 文ずつ確かめた決まった文と、曜日・時期の付いた列の見出しを除く
// （「特別期間」「D年末」の語が、日付の無い告知と読まれるため）
const TABLE_SENTENCES = [
  /※\s*小中高学生の方は\s*、\s*平日9時[~〜]15時受付不可\(特別期間除く\)/g,
  /(?<=体系\s)A平日\s+B金\s+C土日\s+D年末(?=\s)/g,
];
export const withoutTableNotes = (text) => TABLE_SENTENCES.reduce((out, pattern) => out.replace(pattern, ' '), String(text ?? '').normalize('NFKC'));
