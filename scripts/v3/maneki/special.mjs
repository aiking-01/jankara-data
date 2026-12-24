// まねきねこ: 店のページの「特別営業時間」の欄（「12/31(木) 翌5:00まで営業 1/1(金) 休業 1/2(土) 9:00オープン」）と「定休日」の欄を読む（通信しない）。
//
// 決まり: 日付と値の並びとして全部を読めたときだけ、日ごとに使う。
//   - 休み・読めない値の日は "?"。開店・閉店を読めた日は、その時刻で切る。「通常営業」の日は何もしない（広げる根拠にもしない）
//   - 日付として読み切れない言葉（元旦・三が日・翌日・毎週・以降・日付と合わない曜日・括弧の中の話）が 1 つでもあれば、どの日の話か決まらないので店ごと不明
// 「知っている書き方のほかは不明」の向きに作る。知らない休みの言い方（「クローズ」「×」「未定」）は、読めない値としてその日が "?" になる。
import { addDays, dayNumber, isDate } from '../lib.mjs';

const S = String.raw;
const DAY = 1440;
const WEEK_JA = '日月火水木金土';
// 行の頭の記号は区切り。「12/31(木) ～18:00」（空白の後の「~」）は「至18:00」にして、「12/30(水)～ 22:00まで」（その日から）と分ける
const tidy = (raw) => String(raw ?? '').normalize('NFKC').replace(/[〜∼～]/g, '~').replace(/[‐‑‒–—―−]/g, '-')
  .replace(/[■□●○◆◇▼※・]\s*(?=(?:20\d{2}[年/])?\d{1,2}(?:\/|月)\d)/g, (mark) => (mark.startsWith('・') ? mark : ' ')).replace(/(?<=[)日]|\/\d{1,2})\s+~(?=翌?日?の?\d{1,2}(?::\d|時))/g, ' 至')
  .replace(/(?<=\d)\s+(?=[年月日時:])|(?<=[年月:])\s+(?=\d)|(?<=[\d時分])\s+(?=まで|から|より|に?(?:閉店|開店|オープン|クローズ|OPEN|CLOSE))|\s*([~()])\s*/gi, '$1').replace(/\s+/g, '、');

// ---- 日付 ----

const PAREN = S`(?:\(([^()]*)\))?`;
const DATE = S`(?:(20\d{2})[年/])?(\d{1,2})(?:月(\d{1,2})日|/(\d{1,2})日?(?![\d/]))${PAREN}`;
const DAY_ONLY = S`(\d{1,2})(?:日${PAREN}|\(([^()]*)\)|(?=[、は]|:(?!\d)|$))`;
const FIRST = new RegExp(DATE, 'y');
const NEXT = new RegExp(S`(~|から|-|、?(?:・|と|及び|および|&|,)、?|、)(?:${DATE}|${DAY_ONLY})`, 'y');
const TAIL = /(?:の期間|の営業時間|の)?[、:は]*/y;
const DAY_NAME = /^(?:([月火水木金土日])(?:曜日?)?(?:祝日?)?|祝日?|元日|元旦|大晦日|大みそか|振替休日|成人の日)$/;
// 括弧の中。曜日の配列か、決まった語のほかがあれば null
function weekdayIn(text) {
  if (text === undefined) return [];
  const words = text.split(/[・、,/]/).filter(Boolean).map((word) => DAY_NAME.exec(word));
  return !words.length || words.includes(null) ? null : words.map((found) => found[1]).filter(Boolean);
}
const dateText = (year, month, day) => { const text = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; return isDate(text) ? text : null; };

// at から始まる日付の並び → { dates, end } か null（日付が無い）か { fail }（読み切れない）
function datesAt(text, at, readDay) {
  FIRST.lastIndex = at;
  const first = FIRST.exec(text);
  if (!first) return null;
  const base = dayNumber(readDay);
  const near = (month, day) => [-1, 0, 1].map((n) => dateText(Number(readDay.slice(0, 4)) + n, month, day)).filter(Boolean)
    .sort((a, b) => Math.abs(dayNumber(a) - base) - Math.abs(dayNumber(b) - base))[0] ?? null;
  const dates = [];
  let end = FIRST.lastIndex;
  let last = null;
  const put = ([year, month, day, paren], range) => {
    let date = null;
    if (month) date = year ? dateText(Number(year), Number(month), Number(day)) : near(Number(month), Number(day));
    else if (last) { // 月の無い日は、前の日付の月（小さければ次の月）
      const [y, m, d] = last.split('-').map(Number);
      date = Number(day) > d ? dateText(y, m, Number(day)) : dateText(m === 12 ? y + 1 : y, (m % 12) + 1, Number(day));
    }
    const week = weekdayIn(paren);
    if (!date || !week || week.length > 1 || (week[0] && week[0] !== WEEK_JA[new Date(`${date}T00:00:00Z`).getUTCDay()])) return false;
    if (last && date <= last) return false;
    if (range) {
      if (dayNumber(date) - dayNumber(last) > 31) return false;
      for (let one = addDays(last, 1); one < date; one = addDays(one, 1)) dates.push(one);
    }
    dates.push(date);
    last = date;
    return true;
  };
  if (!put([first[1], first[2], first[3] ?? first[4], first[5]], false)) return { fail: true };
  for (;;) {
    NEXT.lastIndex = end;
    const next = NEXT.exec(text);
    if (!next) break;
    const [, sep, year, month, day, slash, paren, only, onlyParen, bareParen] = next;
    // 空白（「、」）だけの後の日は、月か「日」「(曜)」のあるときだけ並びの続き
    if (!month && sep === '、' && onlyParen === undefined && bareParen === undefined && text[NEXT.lastIndex - 1] !== '日') break;
    if (!put([year, month, month ? day ?? slash : only, month ? paren : onlyParen ?? bareParen], /^(?:~|から|-)$/.test(sep))) return { fail: true };
    end = NEXT.lastIndex;
  }
  return { dates, end };
}

// ---- 値 ----

const CLOCK = S`(翌日?の?)?(?:朝の?)?(\d{1,2})(?::(\d{2})|時(?:(\d{2})分)?)`;
const BE = S`(?:です|(?:と|に)なります|(?:いた|致)します|します|(?:と|に)?させて(?:いただ|頂)きます)?`;
const REST = new RegExp(S`^(?:終日|全日)?(?:臨時)?(?:休業日?|店休日?|休館日?|お?休み|クローズ|CLOSED?)${BE}$`, 'i');
const USUAL = new RegExp(S`^(?:24(?:時間|h)営業|通常(?:通り|どおり)?の?営業)${BE}$`, 'i');
const OPENS = S`(?:(?:から|より|~)(?:の?営業|オープン|開店)?|に?(?:オープン|開店|OPEN))`;
const CLOSES = S`(?:(?:まで(?:の?営業)?|に?(?:閉店|クローズ|CLOSE)))`;
const FORMS = {
  range: new RegExp(S`^(?:営業時間)?:?${CLOCK}(?:~|から|-)${CLOCK}(?:まで)?(?:の?営業)?${BE}$`, 'i'),
  both: new RegExp(S`^${CLOCK}${OPENS}[、・,]*${CLOCK}${CLOSES}${BE}$`, 'i'),
  close: new RegExp(S`^(?:${CLOCK}${CLOSES}|至${CLOCK}(?:${CLOSES})?)${BE}$`, 'i'),
  open: new RegExp(S`^${CLOCK}${OPENS}${BE}$`, 'i'),
};
const minutesOf = (m, i) => { const [h, minute] = [Number(m[i + 1]), Number(m[i + 2] ?? m[i + 3] ?? 0)]; return h <= 29 && minute < 60 ? h * 60 + minute : null; };
// 開店は、その日の 0〜23 時。閉店は、開店より前か「翌」が付けば次の日の時刻
const openOf = (m, i) => { const at = m[i] ? null : minutesOf(m, i); return at !== null && at < DAY ? at : null; };
const closeOf = (m, i, open) => { const at = minutesOf(m, i); return at === null ? null : at < DAY && (m[i] || (open !== null && at <= open)) ? at + DAY : at; };
// 値 → { usual } / { open, close } / { rest }（休み・読めない値。before: 前の日の夜の続きも切れているかもしれない朝の閉店）
function valueOf(part) {
  if (USUAL.test(part)) return { usual: true };
  if (REST.test(part)) return { rest: true };
  const [range, both, close, open] = ['range', 'both', 'close', 'open'].map((name) => FORMS[name].exec(part));
  const pair = range ?? both;
  const found = pair ? { open: openOf(pair, 1), close: closeOf(pair, 5, openOf(pair, 1)) }
    : close ? { open: 0, close: closeOf(close, close[2] === undefined ? 5 : 1, null) } : open ? { open: openOf(open, 1), close: Infinity } : null;
  // 「5:00まで営業」（「翌」が無い）は、どちらの朝か決まらない
  if (found && found.open !== null && found.close !== null && found.open < found.close && found.close >= 600) return found;
  const morning = [...part.matchAll(new RegExp(CLOCK, 'g'))].some((m) => !m[1] && Number(m[2]) < 10);
  return { rest: true, before: morning };
}

// 読めない値の中にあれば、書かれた日だけの話と言えない語
const WIDER = /元旦|元日|大晦|大みそか|三が日|三[ケヶ箇]日|正月|年末|年始|年内|年明|最終営業|営業最終|翌々?日|翌週|前日|次の日|当日|本日|両日|同[日月]|以降|以外|まで[^営の]|より|曜|毎|隔|第\d|定休|営業時間|当面|しばらく|その後|以後|新年|日間|連日|明日|成人|平日|週末|土日|祝|連休|全店|全日|期間|通常|他|上記|下記|但し|ただし|除|読めません|\d日|\d月|\d\/|\/\d|-\d|\d\(|[。※!?]|（|\(/;

// 読めない値を、その日だけの話として "?" にしてよいか（短い言葉と時刻だけ）
const ofDay = (part) => { const left = part.replace(new RegExp(CLOCK, 'g'), ''); return !WIDER.test(part) && !/\d/.test(left) && left.length <= 12 && (left.match(/休/g) ?? []).length < 2; };

// 欄 1 つの文 → { fail: true }（どの日の話か決まらない）か { days: [{ date, rest, before, open, close, usual }] }
export function readSpecial(raw, readDay) {
  // 「※最終受付は閉店1時間前」「(最終受付17:00)」は、開店・閉店を変えない。閉店の時刻の無い値（「24時間営業(最終受付17:00)」）の後の時刻は残して、読めない値にする
  const text = tidy(raw).replace(/[、※・]*\(?最終(?:受付|入店|入室)(?:時間)?[はが]?、?閉店(?:時間)?の?(?:\d{1,2}時間|\d{1,3}分)前(?:まで)?(?:です|(?:と|に)なります)?[。)]*/g, '、')
    .replace(/(?<=(?:~|から|至)翌?日?の?\d{1,2}(?::\d{2}|時(?:\d{2}分)?)(?:まで)?(?:の?営業)?|(?::\d{2}|時|分)(?:まで(?:の?営業)?|に?閉店))\(最終(?:受付|入店|入室)は?:?、?翌?\d{1,2}(?::\d{2}|時(?:\d{2}分)?)(?:まで)?\)/g, '、').replace(/^[、・:]+|[、・。]+$/g, '');
  const days = [];
  let at = 0;
  while (at < text.length) {
    const found = datesAt(text, at, readDay);
    if (!found || found.fail) return { fail: true };
    TAIL.lastIndex = found.end;
    TAIL.exec(text);
    const from = Math.max(found.end, TAIL.lastIndex);
    // 次の日付（年・月のあるもの）の前までが値
    let next = text.length;
    for (const m of text.slice(from).matchAll(/(?:20\d{2}[年/])?\d{1,2}(?:月\d{1,2}日|\/\d{1,2})/g)) if (/[、・)]$/.test(text.slice(0, from + m.index)) || m.index === 0) { next = from + m.index; break; }
    const part = text.slice(from, next).replace(/^[、・:]+|[、・。]+$/g, '');
    // 「1/3まで…」「1/4から…」「12/30～ 22:00まで」は、どの日からどの日までの話か決まらない（通常営業に戻る日だけはよい）
    if (!part && next < text.length) { // 「1/1(金) 1/2(土) 休業」: 値の無い日は、読めない日として扱う
      if (days.length && found.dates[0] <= days.at(-1).date) return { fail: true };
      for (const date of found.dates) days.push({ date, rest: true });
      at = next;
      continue;
    }
    const since = /^(?:から|より|以降|~)/.test(part);
    const value = valueOf(since ? part.replace(/^(?:から|より|以降|~)[、は]*/, '') : part);
    if ((since && !value.usual) || /^(?:まで|迄|以前)/.test(part)) return { fail: true };
    if (!part || (value.rest && !REST.test(part) && !ofDay(part))) return { fail: true };
    const before = days.at(-1)?.date ?? null;
    if (before && found.dates[0] <= before) return { fail: true };
    // その日までの休みを書いていない（「1/3 営業再開」「1/4 9:00オープン」だけ）
    if (!before && (/再開|営業開始/.test(part) || (value.open > 0 && value.close === Infinity && found.dates[0] > readDay && /-01-0[2-7]$/.test(found.dates[0])))) return { fail: true };
    // 「1/1 休業 1/4から通常営業」: 間の日のことは書いていない
    if (since) { if (!before) return { fail: true }; for (let one = addDays(before, 1); one < found.dates[0]; one = addDays(one, 1)) days.push({ date: one, rest: true }); }
    for (const date of found.dates) days.push({ date, ...value, again: /再開|営業開始/.test(part) });
    at = next;
  }
  const all = withGaps(days);
  return all?.length ? { days: all } : { fail: true };
}

// 「12/31 18:00まで 1/2 9:00オープン」: 書いた日の間に書いていない日があれば、休みかもしれないので "?"（「12/31 9:00～18:00 1/4 通常営業」も同じ）。
// 変えないのは、年末年始（12/31〜1/3）をまたがない、両側とも通常営業の日と、4 日以上離れた別々の話（「12/24 22:00まで 12/31 18:00まで」）だけ。
// 間が 2 週間を超えて、休み・閉店の日の次が開店・再開・通常営業の日なら、店ごと不明（null）
function withGaps(days) {
  const whole = (day) => day.usual || (!day.rest && day.open > 0 && day.close < Infinity);
  const back = (last, day) => day.usual || day.again || (day.open > 0 && !(whole(last) && whole(day))); // 店が開く・ふだんに戻る日
  if (days.some((day, i) => i && dayNumber(day.date) - dayNumber(days[i - 1].date) > 15 && !days[i - 1].usual && back(days[i - 1], day))) return null;
  return days.flatMap((day, i) => {
    const last = days[i - 1];
    const gap = last ? dayNumber(day.date) - dayNumber(last.date) - 1 : 0;
    if (gap < 1 || gap > 14) return [day];
    const between = Array.from({ length: gap }, (_, n) => addDays(last.date, n + 1));
    const newYear = between.some((date) => /-(?:12-31|01-0[123])$/.test(date));
    if (!newYear && last.usual && day.usual) return [day];
    if (gap > 3 && !newYear && !day.usual && !day.rest && (day.open === 0 || (whole(last) && whole(day)))) return [day];
    return [...between.map((date) => ({ date, rest: true })), day];
  });
}

// 店の全部の欄 → null（欄が無い・全部過ぎた）か { unread: 文 }（店ごと不明）か { off: Set（"?" にする日）, cuts: Map（日 → { open, close }）, notices: [{ text, from, to }] }
const OLD = 14; // 読めない欄でも、書いてある日付が全部これより前に過ぎていれば使わない
export function specialDays(notices, readDay) {
  const out = { off: new Set(), cuts: new Map(), notices: [] };
  for (const { text, cut } of notices) {
    const found = cut ? { fail: true } : readSpecial(text, readDay);
    if (found.fail) {
      if (!cut && !/毎|曜|定休|以降|から|より|読めません/.test(text) && latestDay(text, readDay) < addDays(readDay, -OLD)) continue;
      return { unread: text };
    }
    for (const { date, rest, before, open, close } of found.days) {
      if (rest) out.off.add(date);
      if (before) out.off.add(addDays(date, -1));
      if (open !== undefined) out.cuts.set(date, { open: Math.max(open, out.cuts.get(date)?.open ?? 0), close: Math.min(close, out.cuts.get(date)?.close ?? Infinity) });
    }
    const last = found.days.at(-1).date;
    if (last >= readDay) out.notices.push({ text, from: found.days[0].date, to: last });
  }
  return out.off.size || out.cuts.size ? out : null;
}
function latestDay(text, readDay) {
  const base = dayNumber(readDay);
  const all = [...tidy(text).matchAll(/(?:(20\d{2})[年/])?(\d{1,2})[月/](\d{1,2})/g)].map(([, year, month, day]) => (year ? [dateText(year, month, day)] : [-1, 0, 1].map((n) => dateText(Number(readDay.slice(0, 4)) + n, month, day)))
    .filter(Boolean).sort((a, b) => Math.abs(dayNumber(a) - base) - Math.abs(dayNumber(b) - base))[0]);
  return all.length && all.every(Boolean) ? all.sort().at(-1) : '9999-12-31';
}
