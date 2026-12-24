// ビッグエコーの日付つきの 30 分表の、見出し・列見出しの書き方の揺れをそろえる（bigecho.mjs の readDatedTablesWide だけが呼ぶ。通信しない）。
//
// 直すのは、同じ表か店のお知らせの公式の文字だけで、読み方が 1 つに決まるもの。金額と行は変えない。決まらない表はそのまま返す
// （読めない表は、今までどおり、当たりうる日を使わない）。店の id は見ない。
const S = String.raw;
const flat = (text) => String(text ?? '').normalize('NFKC').replace(/〜/g, '~').replace(/\s+/g, ' ').trim();
const slot = (section) => /30分/.test(flat(`${section.heading} ${section.time} ${section.title}`));
const MD = S`(?:\d{1,2}/\d{1,2}|\d{1,2}月\d{1,2}日)`;
const SPAN = S`${MD}~${MD}`;
// 店のお知らせに書かれた料金の期間 { from, to }（日の番号）。年か曜日の括弧つきの 1 週間より長い範囲で、同じ行か次の行が料金の話のもの。
// 違う範囲が 2 つ以上あるか、1 つも無ければ null
const FIXED_YEAR = /\([月火水木金土日]\)|20\d{2}年/;
export function noticePeriod(notice, datesIn) {
  const lines = String(notice ?? '').split(/[\n。]/).map(flat).filter(Boolean);
  const found = new Map();
  lines.forEach((line, index) => {
    const read = FIXED_YEAR.test(line) && /料金/.test(`${line}${lines[index + 1] ?? ''}`) ? datesIn(line) : null;
    if (!read?.days || read.fail || read.days.size < 8) return;
    const [from, to] = [Math.min(...read.days), Math.max(...read.days)];
    found.set(`${from}~${to}`, read.days.size === to - from + 1 ? { from, to } : null);
  });
  return found.size === 1 ? [...found.values()][0] : null;
}

const DAY_WORDS = S`[月火水木金土日祝・~]+(?:日|前日)?`;

// 「21日~23日」「24日~31日」: 月の無い日の範囲。お知らせの料金の期間（noticePeriod）の中に入る月が 1 つに決まるときだけ、年と月を足す
const NO_MONTH = /^(\d{1,2})日?~(\d{1,2})日$/;
function withMonth(section, { period, isoOf }) {
  const labels = (section.header ?? []).slice(1).map((label) => NO_MONTH.exec(flat(label)));
  if (!labels.length || !labels.every(Boolean) || !period) return section;
  const dayOf = (day) => isoOf(day).split('-').map(Number);
  const named = labels.map(([, from, to]) => {
    const found = [];
    for (let day = period.from; day + Number(to) - Number(from) <= period.to; day += 1) {
      const [y, m, d] = dayOf(day);
      if (d !== Number(from)) continue;
      const last = dayOf(day + Number(to) - Number(from));
      if (Number(to) > Number(from) && last[1] === m && last[2] === Number(to)) found.push(`${y}年${m}月${from}日~${y}年${m}月${to}日`);
    }
    return found.length === 1 ? found[0] : null;
  });
  return named.every(Boolean) ? { ...section, header: [section.header[0], ...named] } : section;
}

// 「【12/18~12/24 12/25~112/31】18:00~CLOSE」「12/19~1//11」: 時間帯の欄の日付が書き誤りで読めない表。全部の列見出しに読める日付があり、
// どれもお知らせの料金の期間（noticePeriod）に入り、時間帯の欄の読める日付と食い違わないときだけ、時間帯の欄の日付を外す（表の日は列見出しで決まる）
const DATE_CHUNK = /\d{1,3}\/{1,2}\d{1,3}(?:[~、,・ ]+\d{1,3}\/{1,2}\d{1,3})*/g;
// 時間帯の欄の、正しく読める日付が列見出しの日と食い違わないか: 始まりの日が列見出しの最初の日で、両端の読める範囲は列見出しの日だけでできている。
// 始まりの日も書き誤りなら、照らせないので読まない
function agrees(text, days, isoOf) {
  const sorted = [...days].sort((a, b) => a - b).map((day) => isoOf(day).slice(5).split('-').map(Number).join('/'));
  const parts = [...text.matchAll(/(\d+\/+\d+)(?:~(\d+\/+\d+))?/g)];
  if (!parts.length || parts[0][1] !== sorted[0]) return false;
  const good = (md) => /^(?:1[0-2]|[1-9])\/(?:3[01]|[12]\d|[1-9])$/.test(md ?? '');
  return parts.every(([, from, to]) => !good(from) || !good(to) || (sorted.includes(from) && sorted.includes(to)));
}
function withoutBrokenDates(section, { period, datesIn, isoOf }) {
  if (!period || !/\/\/|\/\d{3}|\d{3}\//.test(flat(section.time))) return section;
  const labels = (section.header ?? []).slice(1).map((label) => datesIn(label));
  if (!labels.length || !labels.every((read) => read.days && !read.fail && !flat(read.rest))) return section;
  if (!labels.every((read) => [...read.days].every((day) => day >= period.from && day <= period.to))) return section;
  if (!agrees(flat(section.time), new Set(labels.flatMap((read) => [...read.days])), isoOf)) return section;
  const time = flat(section.time).replace(DATE_CHUNK, ' ');
  return datesIn(time).has ? section : { ...section, time };
}

// 「12/19~12/20.12/25~1/11」の点の区切り、「18:00~CLOCE」の書き誤り
const DOTTED = new RegExp(S`(${SPAN})\.(?=${SPAN})`, 'g');
const tidyWords = (section) => {
  const header = (section.header ?? []).map((label) => (new RegExp(S`${SPAN}\.${SPAN}`).test(flat(label)) ? flat(label).replace(DOTTED, '$1、') : label));
  const time = /~\s?CLOCE$/i.test(flat(section.time)) ? flat(section.time).replace(/CLOCE$/i, 'CLOSE') : section.time;
  return { ...section, header, time };
};

// 「金・土・日 (12/23~1/5は金・土・日料金です)」: その期間は、どの曜日もこの列だと書いた列見出し。ほかの列に日付が無いときだけ、
// その列だけの、期間の表にする（期間の外の日と、ほかの列は使わない）
const COLUMN_FOR = new RegExp(S`^(${DAY_WORDS}) ?\((${SPAN})は(${DAY_WORDS}) ?料金です\)$`);
function onlyColumnFor(section) {
  const labels = (section.header ?? []).map(flat);
  const found = labels.map((label, index) => ({ index, match: COLUMN_FOR.exec(label) })).filter(({ match }) => match);
  if (found.length !== 1 || found[0].index === 0 || found[0].match[1] !== found[0].match[3]) return section;
  const [{ index, match }] = found;
  if (!labels.every((label, i) => i === 0 || i === index || new RegExp(`^${DAY_WORDS}$`).test(label))) return section;
  if (!(section.rows ?? []).every((row) => Array.isArray(row) && row.length === labels.length)) return section;
  return { ...section, header: [section.header[0], match[2]], rows: section.rows.map((row) => [row[0], row[index]]) };
}

// 見出しをそろえた表。period: noticePeriod の値。datesIn: 欄 1 つの日付を読む関数
export function tidySection(section, context) {
  if (!slot(section) || !Array.isArray(section.header)) return section;
  return [withMonth, tidyWords, withoutBrokenDates, onlyColumnFor].reduce((now, step) => step(now, context), section);
}

// 「18歳の方【平成20年(2008年)4月2日~平成21年(2009年)4月1日生まれ】は、22時までのご利用となります」: 日付は生年月日で、料金の日ではない
const BIRTHDAY = /^\d{1,2}歳の方[\[【(]?平成\d{1,2}年.*生まれ[\]】)]?は、?\d{1,2}時までのご利用となります。?$/;
export const aboutBirthday = (text) => BIRTHDAY.test(flat(text));

// 年の無い範囲で、フリータイム・パックの表の注記にだけあり、年をまたいで 200 日より長くなるもの（「12/11～11/3は上記料金となります」。
// 30 分の表の同じ書き方は「12/11～1/3」で、終わりの月の書き誤り）。30 分の料金を日付つきの表だけから出す店では、期間を決める日に使わない。
// 使わなくても、その店の表の日のほかは全部 "?" のままなので、金額の出る日は増えない
const LONGEST = 200;
export function withoutLongPlanSpans(shop) {
  const LONG = new RegExp(S`(?<!年)(\d{1,2})[/月](\d{1,2})日?~(\d{1,2})[/月](\d{1,2})日?`, 'g');
  let cut = false;
  const sections = (shop.sections ?? []).map((section) => {
    if (slot(section)) return section;
    const note = flat(section.note).replace(LONG, (whole, m1, d1, m2, d2) => {
      const days = (Date.UTC(2001, m2 - 1, d2) - Date.UTC(2001, m1 - 1, d1)) / 86400000;
      return days < 0 && days + 365 > LONGEST ? '' : whole;
    });
    if (note === flat(section.note)) return section;
    cut = true;
    return { ...section, note };
  });
  return cut ? { ...shop, sections } : null;
}

// 「12月26日~1月3日は開店時間を1時間前倒しの9時OPENとさせていただきます」: 早く開くだけで、開いている時間は短くならない
const EARLIER = new RegExp(S`^${SPAN}は開店時間を\d時間前倒しの\d{1,2}時OPENとさせていただきます。?$`, 'i');
export const opensEarlier = (text) => EARLIER.test(flat(text));

// パーティープランなどの予約の受付期間・利用期間（「予約受付期間:10月30日~12月3日」と、同じお知らせの「ご利用期間:…」）と、学生証の有効期限。30 分の料金の日ではない
export const aboutBooking = (unit, text) => /^(?:・|【)?予約受付期間[】:]/.test(flat(unit)) || (/^(?:・|【)?ご利用期間[】:]/.test(flat(unit)) && /予約受付期間/.test(text)) || /^学生証の有効期限が/.test(flat(unit));

// 「学生・シニア料金はございません」: すぐ前の文が「コラボルーム利用時は会員・一般料金のみのご案内です」のときだけ、その部屋の話と読む
export const aboutCollabRoom = (unit, text) => /^学生・シニア料金はございません。?$/.test(flat(unit))
  && flat(text).split('学生・シニア料金はございません').slice(0, -1).every((before) => /コラボルーム利用時は会員・一般料金のみのご案内です。 ?$/.test(before));

// 「該当期間、お昼の時間利用料金は通常平日と同額となります」: 日付つきの表の昼の列（OPEN~）の金額が、日付の無い 30 分表の昼の平日の列と、
// 全部の区分で同じときだけ、読んでよい（違えば、どちらが正しいか決められない）
const SAME_AS_WEEKDAY = /^該当期間、お昼の時間利用料金は通常平日と同額となります。?$/;
export function sameAsWeekday(text, section, sections) {
  if (!SAME_AS_WEEKDAY.test(flat(text))) return false;
  const cells = (from, index) => JSON.stringify((from.rows ?? []).map((row) => [flat(row?.[0]), flat(row?.[index])]));
  const day = (section.header ?? []).findIndex((label) => /^OPEN~\d/i.test(flat(label)));
  const usual = (sections ?? []).filter((other) => other !== section && slot(other) && /^OPEN~\d/i.test(flat(other.time)));
  if (day < 1 || usual.length !== 1) return false;
  const weekday = (usual[0].header ?? []).findIndex((label) => /^月~金/.test(flat(label)));
  return weekday > 0 && cells(section, day) === cells(usual[0], weekday);
}

// 「土・日・祝は8時からの料金となります」「金・土・日・祝は8時までの料金となります」: 店の開店・閉店の時刻の説明。表の時間帯が OPEN から（CLOSE まで・
// OPEN まで）で、書いた曜日の全部が、書いた時刻と同じかその内側だけ開いているときは、金額も時間帯も変えない。それ以外（「土日は17時までの料金」）は false
const OPEN_HOURS = new RegExp(S`^([月火水木金土日祝・]+)は(\d{1,2})時(から|まで)の料金となります$`);
export function restatesHours(text, section, week) {
  const match = OPEN_HOURS.exec(flat(text));
  const range = /(OPEN|\d{1,2}:\d{2})~(OPEN|CLOSE|\d{1,2}:\d{2})/i.exec(flat(section.time));
  if (!match || !range || !week) return false;
  const days = match[1].split('・').map((day) => week[day === '祝' ? '日祝' : day]);
  const at = Number(match[2]) * 60;
  if (!days.length || !days.every(Array.isArray)) return false;
  if (match[3] === 'から') return /^OPEN$/i.test(range[1]) && days.every(([open]) => open >= at);
  return /^(?:OPEN|CLOSE)$/i.test(range[2]) && days.every(([, close]) => close <= at + 24 * 60 && close > 24 * 60);
}
