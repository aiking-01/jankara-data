// まねきねこ: 料金表の時間帯のうち、公式の別の記録では営業していない時間の金額を "?" にする（2026-12-24。maneki.mjs が呼ぶ。通信しない）。
//
// 料金表の PDF の「夜通常 18:00～翌7:00」は多くの店で共通の書き方で、店の開店・閉店より広いことがある。店のお知らせ・店のページの営業時間の欄・
// PDF の注記が、それより狭い営業時間を書いているときは、どちらが新しいかを推測せず、食い違う時間だけを決まらないとする。
//   - 使うのは狭くするときだけ。広いほうへは直さない。金額も変えない。どの記録でも営業している時間の金額は残す
//   - 休み（null）とは書かない。料金表には金額が書いてあるので "?"
//
// 見る記録:
//   1. 店のお知らせの営業時間。決まった形で全部読めれば曜日ごとに、読めなければ、書いてあるいちばん遅い開店・いちばん早い閉店で全部の日を切る。
//      営業時間の話でない時刻（載せないプラン・受付など）のほうを決まった形で外し、残りの時刻は営業時間とみなす
//   2. 店のページの営業時間の欄（chains.json の hours）。まとめ書きかもしれないので、どの日にも同じように当てる
//   3. PDF の注記「★…は9時開店、それ以外は12時開店」。★の印は文字に残っていないので、どの日も遅いほうの開店で切る
//   4. 24 時間営業の日を限る文（「28日~1月3日・10日11日24時間営業」「週末24H営業」）。書かれていない日の閉店は文から決まらないので、ほかの記録が
//      無ければ、その日に金額のあるほかのプランの終わりより後を決まらないとする。24 時間営業の最後の日の翌朝 5 時からも同じ
//   5. 次の日の休み・遅い開店（お知らせ・特別営業時間の欄・告知の期間）。前の日の夜の続きを翌朝 5 時で切る
// 日付を書いた営業時間（「12月31日は18時まで」）は、今までどおり告知の期間として maneki.mjs が扱う。店の id は見ない。
import { addDays, dayNumber, dedupeTables, isDate, WEEK } from '../lib.mjs';
import { nationalHolidays } from '../common.mjs';
import { earlyCloses, opensLater, restDates, saysLastEntry, skipsDays, unreadClosing } from './closing.mjs';

const S = String.raw;
const DAY = 1440;
const MORNING = 29 * 60; // 営業日の境（翌5時。SPEC 5.10）
const LONGEST = 400; // 日ごとに分ける期間の日数の上限
const NEWS_NEAR = 92; // お知らせの日から、年の無い日付までの日数の上限

const flat = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/[〜∼～]/g, '~');
const KANJI = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const kanjiNumber = (text) => { const [, tens, one] = /^(二?十)?(.?)$/.exec(text); return (tens ? (tens.length > 1 ? 20 : 10) : 0) + (KANJI[one] ?? 0); };
// 時刻の書き方をそろえる: 正午・午後1時・PM1:00・1:00PM・夜10時・翌日5時・翌五時・9時30分、時刻や日付の間のハイフン
const HALF_HOUR = { am: (n) => (n === 12 ? 0 : n), pm: (n) => (n < 12 ? n + 12 : n), 夜: (n) => (n >= 5 && n <= 12 ? n + 12 : n), 昼: (n) => (n <= 5 ? n + 12 : n) };
const halfOf = (mark) => (/^(?:AM|午前)$/i.test(mark) ? 'am' : /^(?:PM|午後)$/i.test(mark) ? 'pm' : /昼/.test(mark) ? '昼' : '夜');
export const tidy = (raw) => flat(String(raw ?? '').normalize('NFKC')
  .replace(/(?<=\d:\d{2}|\d時半?)\s+(?=\d)/g, '、') // 「12/31 9:00～20:00（改行）1/1 12:00～翌5:00」の改行を消すと「20:001/1」になり、2 つ目の日付が読めない
  .replace(/(?<![\d/])(\d{1,2}\/\d{1,2})\s+(?=\d)/g, '$1の')) // 「12/31 11:00」の空白を消すと「3111:00」になる
  .replace(/(?:二?十[一二三四五六七八九]?|[二三四五六七八九]|(?<=翌朝?|深夜|午前|午後)一)(?=時)/g, (text) => String(kanjiNumber(text)))
  .replace(/正午/g, '12時').replace(/午後(?=から|より|のみ)/g, '12時').replace(/翌日(?=朝?\d)/g, '翌')
  .replace(/(\d{1,2})時(\d{2})分(?!\d)/g, '$1:$2')
  .replace(/(?<![\d:])(\d{1,2})(:\d{2}|時半?)?(AM|PM)(?![\dA-Z])/gi, (_, hour, rest, mark) => `${HALF_HOUR[halfOf(mark)](Number(hour))}${rest ?? '時'}`)
  .replace(/(?<![A-Z])(AM|PM|午前|午後|夕方?|夜|深夜|お?昼)の?(翌?)(\d{1,2})(?=[:時])/gi, (_, mark, next, hour) => `${next}${HALF_HOUR[halfOf(mark)](Number(hour))}`)
  .replace(/(?<=:\d{2}|時半?)[-‐‑−–—―ー](?=(?:翌|朝|深夜|夜)*\d{1,2}[:時])/g, '~')
  .replace(/(?<=\d日?(?:\([^()]*\))?)[-‐‑−–—―](?=\d{1,2}[/月])/g, '~')
  .replace(/(?<![\d./月~]|\d:)(\d{1,2})[~\-‐‑−–—―](?=翌?朝?\d{1,2}時(?!間))/g, '$1時~'); // 「17~24時」: 前の数字も時刻
const minutesOf = (clock) => Number(clock.slice(0, -3)) * 60 + Number(clock.slice(-2));
const show = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
const weekdayOf = (date) => WEEK[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];
const isHoliday = (date) => nationalHolidays(Number(date.slice(0, 4))).includes(date);

// ---- 時刻 ----

const CLOCK = S`(?:翌朝?|深夜|朝|夜)?\d{1,2}(?::\d{2}|時半?(?!間))`;
const CLOCK_PARTS = /^(翌朝?|深夜|朝|夜)?(\d{1,2})(?::(\d{2})|時(半)?)$/;
// 時刻の文字 → { next: 翌日と書いてあるか, value: 分 }。時刻でなければ null
function clockOf(text) {
  const m = CLOCK_PARTS.exec(text);
  if (!m || Number(m[2]) > 36 || Number(m[3] ?? 0) > 59) return null;
  return { next: /^翌/.test(m[1] ?? ''), value: Number(m[2]) * 60 + (m[4] ? 30 : Number(m[3] ?? 0)) };
}
// 閉店の時刻（分）。open が分かれば、それ以前の時刻は翌日。分からなければ 10 時より前を翌日とみなす
function closeOf(text, open = null) {
  const clock = clockOf(text);
  if (!clock) return null;
  return clock.next || clock.value <= (open ?? 599) ? clock.value + DAY : clock.value;
}
const openOf = (text) => { const clock = clockOf(text); return clock && !clock.next && clock.value < DAY ? clock.value : null; };

// ---- 曜日 ----

// 並びの読み方が 1 通りになるように書く（closing.mjs の WEEKDAY と同じ理由）
const ONE_DAY = S`(?:祝日?前日?|祝中日|祝日?(?!前)|平日|週末|連休|全日|毎日|年末年始|[月火水木金土](?:曜日?)?|(?<!祝|祝前|曜)日(?:曜日?)?)`;
const DAYS = S`【?${ONE_DAY}(?:[~・、,と&/]?${ONE_DAY})*】?`;
const JA = { 月: 0, 火: 1, 水: 2, 木: 3, 金: 4, 土: 5, 日: 6 };
// 曜日の並び → { sure: 確かに当たる曜日・hol・pre_hol・all, maybe: 当たるかもしれないもの }
function daysOf(text) {
  const sure = new Set();
  const maybe = new Set();
  let last = null;
  let range = false;
  for (const [token] of text.matchAll(new RegExp(`${ONE_DAY}|~`, 'g'))) {
    if (token === '~') { range = true; continue; }
    const at = JA[token[0]];
    if (/^祝日?前/.test(token)) sure.add('pre_hol');
    else if (token === '祝中日' || token === '連休') { maybe.add('hol'); maybe.add('pre_hol'); }
    else if (token[0] === '祝') sure.add('hol');
    else if (token === '全日' || token === '毎日') sure.add('all');
    else if (token === '平日') WEEK.slice(0, 5).forEach((day) => sure.add(day));
    // 「週末」に金曜・祝日・祝前日・日曜が入るかは書いていない
    else if (token === '週末') { sure.add('sat'); ['fri', 'sun', 'hol', 'pre_hol'].forEach((day) => maybe.add(day)); }
    else if (token === '年末年始') maybe.add('all');
    else if (range && last !== null) for (let i = last; ; i = (i + 1) % 7) { sure.add(WEEK[i]); if (i === at) break; }
    else sure.add(WEEK[at]);
    last = at === undefined || token === '年末年始' ? null : at;
    range = false;
  }
  return { sure, maybe, plain: /平日/.test(text) };
}

// items: [{ days, open, close, through?, until? }]。その日の営業時間 { open, close, through, until, sure }（分。書いていない側は 0・Infinity）。文に書かれていない日は null。
// 当たるものが 2 つ以上あれば狭いほう。月〜木の祝日・祝前日は、祝・祝前の書いてある項目だけ（曜日の項目より優先する書き方なので）
function windowOn(items, date) {
  const day = weekdayOf(date);
  const hol = isHoliday(date);
  const pre = isHoliday(addDays(date, 1));
  const keys = new Set([day, 'all', ...(hol ? ['hol'] : []), ...(pre ? ['pre_hol'] : [])]);
  const hits = (set) => [...set].some((key) => keys.has(key));
  // 祝日には「平日」が確かには当たらない
  const sure = items.filter((item) => hits(item.days.sure) && !(hol && item.days.plain && !item.days.sure.has('hol')));
  const maybe = items.filter((item) => !sure.includes(item) && (hits(item.days.maybe) || hits(item.days.sure)));
  let found = sure.length ? [...sure, ...maybe] : maybe.length ? items : [];
  if (hol !== pre && WEEK.indexOf(day) < 4 && sure.length) {
    const special = sure.filter((item) => item.days.sure.has(hol ? 'hol' : 'pre_hol'));
    // 「全日」の項目は祝日にも当たる
    if (special.length) found = [...special, ...sure.filter((item) => item.days.sure.has('all') && !special.includes(item))];
  }
  if (!found.length) return null;
  // through: 24 時間営業・「通し」。until: 「24時間営業(7:00~翌7:00)」の終わり
  return {
    open: Math.max(...found.map((item) => item.open)), close: Math.min(...found.map((item) => item.close)),
    through: found.every((item) => item.through), until: Math.min(...found.map((item) => item.until ?? 0)), sure: sure.length > 0,
  };
}

// ---- 1. 店のお知らせ ----

const RANGE = S`(?:~|から)`;
const SPAN = S`前日24(?:時間|h)(?:営業)?${RANGE}${CLOCK}|24(?:時間|h)(?:営業)?(?:\(${CLOCK}${RANGE}${CLOCK}\))?(?!で?(?:は|も)?(?:ご?ざ|あり|な[くい]))|${CLOCK}${RANGE}通し|通し${RANGE}${CLOCK}|${CLOCK}${RANGE}${CLOCK}|${CLOCK}(?:に?閉店|まで)|${CLOCK}(?:に|より)?(?:オープン|開店|OPEN)`;
// 営業時間の文字 → { open, close }。読めなければ null
function spanOf(text) {
  let m = new RegExp(S`^(?:前日24(?:時間|h)(?:営業)?|通し)${RANGE}(${CLOCK})$`, 'i').exec(text);
  if (m) return { open: 0, close: closeOf(m[1]) };
  if (/^24(?:時間|h)/i.test(text)) {
    m = new RegExp(S`\((${CLOCK})${RANGE}(${CLOCK})\)$`).exec(text);
    return { open: 0, close: Infinity, through: true, until: m ? closeOf(m[2], openOf(m[1])) ?? 0 : 0 };
  }
  m = new RegExp(S`^(${CLOCK})${RANGE}(通し|${CLOCK})$`, 'i').exec(text);
  if (m) {
    const open = openOf(m[1]);
    if (m[2] === '通し') return { open, close: Infinity, through: true };
    const close = closeOf(m[2], open);
    return open === 0 && close === DAY ? { open, close: Infinity, through: true } : { open, close };
  }
  m = new RegExp(S`^(${CLOCK})(?:に?閉店|まで)$`).exec(text);
  if (m) return { open: 0, close: closeOf(m[1]) };
  m = new RegExp(S`^(${CLOCK})(?:に|より)?(?:オープン|開店|OPEN)$`).exec(text);
  return m ? { open: openOf(m[1]), close: Infinity } : null;
}
const readable = (span) => span && span.open !== null && span.close !== null && span.open < span.close;

const TAIL = S`(?:まで)?(?:の?営業時間)?(?:[にのでも]?(?:絶賛)?(?:通常)?営業(?:時間)?(?:中|致します|いたします|します|して(?:おり|い)ます|となります)?)?(?:となりました|となります|になりました|(?:に|へ)?(?:変更|延長|短縮)(?:に?なり|いたし|致し|し|させていただき|させて頂き)(?:ました|ます)|に?閉店)?(?:です)?[。、,・!♪☆★/]*`;
const ITEM = S`(${DAYS})?(?:の?営業(?:時間|日))?(?:変更後)?(?:[はがを:]|のみ|\.{3}|・・・)*(${SPAN})${TAIL}`;
const HEAD = S`(?:(?:20\d{2}年)?\d{1,2}月\d{1,2}日(?:\([月火水木金土日]\))?(?:より|から|以降は?|付で)、?)?(?:営業時間(?:の?(?:一部)?変更)?(?:のお知らせ)?|営業時間を(?:一部)?(?:下記の(?:通り|とおり))?変更(?:致します|いたします|します))?[はがを:。!、]*`;
const LIST = new RegExp(`^${HEAD}(?:${ITEM})+$`, 'i');
// 「…より、平日の営業時間を下記の通り変更…【変更前】旧営業時間24時間営業【変更後】新営業時間9:00~翌5:00…」。「平日と変わらず」なら、平日も同じ時間
const CHANGE = new RegExp(S`^(\D*)(?:(20\d{2})年(\d{1,2})月(\d{1,2})日(?:\([月火水木金土日]\))?より、)?(${DAYS})の営業時間を(?:下記|以下)の(?:通り|とおり)変更(?:させていただきます|いたします|致します|します)。(?:【変更前】(?:旧営業時間)?(${SPAN}))?【変更後】(?:新営業時間)?(平日と変わらず)?(${SPAN})(?:まで)?(\D*)$`, 'i');

// お知らせの時刻は、営業時間の話でないと決まった形で言えるもの（下の otherTopic・NEW_STORE・DATED_HOURS）だけを外し、残りは営業時間の話とみなす。
// 「営業時間らしい文だけを拾う」にすると、知らない言い方の閉店が黙って捨てられ、閉店後の金額が残るため
const ANY_CLOCK = new RegExp(CLOCK, 'i');
const HOURS_WORD = /営業|閉店|開店|オープン|クローズ|OPEN|CLOSE|変更後|閉[まめじ]|開[いけき]|お店|当店|店は|やって|時短|短縮|延長/i;
// 載せないプラン・料金・受付・駐車場
const TOPIC = S`(?:朝うた|昼うた|フリータイム|(?<![A-Z])FT|まふ|ZEROカラ|ゼロカラ|パック|コース|学割|放題|ドリンク|駐車場|駐輪場|ハッピーアワー|キッズルーム|タイムサービス|料金|室料|受付|予約|\d円)`;
// 「朝うたは」「まふ」実施中」「フリータイムは毎日」: 時刻のすぐ前までが、その話の続き
const TOPIC_BEFORE = new RegExp(S`${TOPIC}[^\d、。]?(?:\([^()]*\))?(?:実施中|開始|終了|時間|限定|のふり幅|室料|無料|オーダー制|最大|通常|朝|[」』】"”)はのがを、:・]|${DAYS})*$`, 'i');
const TOPIC_AFTER = new RegExp(S`^[^。!?]{0,40}?${TOPIC}`, 'i');
const TOPIC_ALSO = new RegExp(S`^(?!の)[^。!?]{0,40}?${TOPIC}[」』】]?も`, 'i'); // 「毎日翌2時まで フリータイムも実施中」: 時刻は店の話
// 年齢の決まり（「16歳未満は18時まで」「22時以降18歳未満の方は入店できません」）
const AGE_BEFORE = /(?:\d歳(?:未満|以下)|お子様(?:連れ)?|未成年|(?:小|中|高校?)学?生(?:以下)?)(?:の方|のお客様|のみ)?(?:のご?利用|のご?入店)?[はも、]*$/;
const AGE_AFTER = /(?:以降|以後)(?:は|の)?、?\d{2}歳(?:未満|以下)/;
// 宣伝・混み具合（「18時以降がかなりお得!!」「19時~23時は混み合います」）
const PROMO_AFTER = /^(?:の時間帯?)?[がはも]?(?:かなり|とっても|とても|さらに|超|大変|特に|比較的)*(?:お得|おトク|オトク|おすすめ|オススメ|混み?合|混雑|空いて)/;
const MORNING_SONG = new RegExp(S`朝うた[」』】]?は?(?:${DAYS})?$`);
// 朝に開いて夜中まで続く範囲（「朝9時~翌2時 フリータイム実施中」）は、どのプランの時間でもなく店の営業時間
const SHOP_LONG = (span) => {
  const [open, close] = [...span.matchAll(new RegExp(CLOCK, 'gi'))].map(([text]) => text);
  return close !== undefined && (openOf(open) ?? DAY) < 11 * 60 && closeOf(close, openOf(open)) >= DAY;
};
// 1 つの時刻（範囲なら両方）を、前後の文字から営業時間の話でないと言えるか。after は次の時刻まで
function otherTopic(span, before, after, lastSentence) {
  if (SHOP_LONG(span)) return false;
  // 「朝うた毎日8:00~12:00にて営業中!!」。昼までに終わるものだけ
  if (MORNING_SONG.test(before) && /^(?:に|で|にて)営業中[!。♪☆★]*$/.test(after)) return Number(/~(\d{1,2})[:時]/.exec(span)?.[1] ?? 99) <= 14;
  if (HOURS_WORD.test(after)) return false;
  if (PROMO_AFTER.test(after) || TOPIC_BEFORE.test(before) || AGE_BEFORE.test(before) || AGE_AFTER.test(span.slice(-2) + after.slice(0, 12))) return true;
  if (HOURS_WORD.test(before)) return false;
  // 「当面の間、翌2時までとさせていただきます(フリータイムは…)」「毎日12:00~24:00 ご予約はお電話で」: 後ろのプラン・予約の話は別の話
  // 「12:00~24:00 フリータイム実施中」: 何の時間とも書かずに始まり、夕方より前から夜中まで続く範囲
  if (/^(?:毎日|全日|ご利用可能時間)?$/.test(before) && !new RegExp(TOPIC, 'i').test(lastSentence)) {
    const [open, close] = [...span.matchAll(new RegExp(CLOCK, 'gi'))].map(([text]) => text);
    if (close !== undefined && (openOf(open) ?? DAY) < 18 * 60 && closeOf(close, openOf(open)) >= DAY) return false;
  }
  if (!new RegExp(TOPIC, 'i').test(before) && (/^(?:\([^()]*\))?(?:の?ご?利用)?と(?:させて|なり|なっ|いたし|致し)/.test(after) || (/まで$|~./.test(span) && /^[^。!?、\d]{0,4}?ご?予約は/.test(after)))) return false;
  // 「18時以降、平日2時間室料0円コース」「まふ(金・土の夜23時以降)」: 営業の語が無い文の「○時以降」は、プランの始まり（閉まる話なら closing.mjs が店ごと止める）
  if (/(?:以降|以後)$/.test(span) && !HOURS_WORD.test(lastSentence) && new RegExp(TOPIC, 'i').test(lastSentence + before + after)) return true;
  return (TOPIC_AFTER.test(after) && !TOPIC_ALSO.test(after)) || /(?:歳の方は|空きがあれば)$/.test(before) || /^の時間に.*登場/.test(after)
    || (/[~]|から/.test(span) && new RegExp(TOPIC, 'i').test(lastSentence) && /^(?:(?:制限なく)?ご?利用|(?:毎日|全日)?実施中)/.test(after));
}
const SPAN_TOKEN = new RegExp(S`${CLOCK}(?:${RANGE}(?:${CLOCK})?)?(?:まで|以降)?`, 'gi');
// 営業時間の話でない時刻を「□」にする。区切りは「、」まで（「フリータイムは翌2時まで、お店は翌3時まで営業」）。「は、」は切らない
function maskOthers(text) {
  let last = '';
  return text.split(/(?<=[。!?★☆♪])/).map((sentence) => {
    const out = sentence.split(/(?<=(?<!は)[、,])/).map((clause) => {
      const spans = [...clause.matchAll(SPAN_TOKEN)];
      return spans.reduceRight((done, m, i) => {
        const end = m.index + m[0].length;
        return otherTopic(m[0], clause.slice(0, m.index), clause.slice(end, spans[i + 1]?.index), last) ? `${done.slice(0, m.index)}□${done.slice(end)}` : done;
      }, clause);
    }).join('');
    last = sentence;
    return out;
  });
}
// 新しい店の開店（「5月22日(金)12時OPEN予定!」）
const NEW_STORE = /\d{1,2}月\d{1,2}日(?:\([^()]*\))?(?:の|、)?\d{1,2}(?::\d{2}|時)に?(?:グランド)?(?:OPEN|オープン)(?!に?と?(?:なり|変))/gi;
// 日付を書いた日だけの営業時間（「12/25~30は、毎日翌5時まで営業します」「12/31は22時で終了」）。その日は告知の期間として maneki.mjs が扱い、ここでも書いてある時刻で切る。
// 「…日より」「…日から」「…日以降」「…日に変更」（変わった日）は入れない
const ONE_DATE = S`(?:20\d{2}年)?(?:\d{1,2}月\d{1,2}日|(?<![\d/])\d{1,2}\/\d{1,2}(?![\d/]))(?:\([^()]*\))?`;
const DATE_LIST = S`${ONE_DATE}(?:(?:~|から|・|と)(?:${ONE_DATE}|\d{1,2}日?(?![\d:時月/])(?:\([^()]*\))?))*(?:まで|の期間)?`;
const DATED_HOURS = new RegExp(S`(${DATE_LIST})(?:(?:の|:)?(?:営業時間[は:]?)?(?:${SPAN})${TAIL}|は、?(?:[^。!?、\d]{1,20}(?:のため|につき|により|に伴い)、)?[^。!?、]*?${CLOCK}[^。!?、]*)`, 'gi');
const CHANGED = /変更|短縮|延長|なりました|以降/;

const dateText = (year, month, day) => { const text = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; return isDate(text) ? text : null; };

// お知らせの文字を { text: 日付を書いた日だけの営業時間を除いた文字, dated: [{ days: 日付の文字, open, close }] } に分ける
function withoutDated(raw) {
  const dated = [];
  const text = tidy(raw).replace(/\((?:最終)?受付[^()]*\)/g, '').replace(/【((?:翌|朝|深夜)*\d{1,2}(?::\d{2}|時))】/g, '$1');
  const bare = text.replace(/[【】]/g, '').replace(NEW_STORE, '□').replace(DATED_HOURS, (found, days, at, whole) => {
    if (CHANGED.test(found) || CHANGED.test(whole.slice(at + found.length).slice(0, 8))) return found;
    const [hours] = maskOthers(found.slice(days.length));
    if (ANY_CLOCK.test(hours)) dated.push({ days, ...narrowest(hours) });
    return '□';
  });
  return { text, bare, dated };
}
// お知らせ 1 件 → { items, from, old, exact } か null（営業時間の話でない）。exact: 全体を決まった形で読めた。
// from・old: 変わる日（年つきで書いてあるとき）と、その前の営業時間（【変更前】）。前の営業時間が読めなければ from は null で、変わる日の前にも items を当てる
export function newsHours(raw) {
  const { text, bare } = withoutDated(raw);
  const change = CHANGE.exec(text);
  if (change) {
    const span = spanOf(change[8]);
    const old = change[6] ? spanOf(change[6]) : null;
    if (readable(span)) {
      const from = change[2] && readable(old) ? dateText(change[2], change[3], change[4]) : null;
      return { items: [{ days: daysOf(change[7] ? '全日' : change[5]), ...span }], from, old: from ? [{ days: daysOf(change[5]), ...old }] : null, exact: true };
    }
  }
  const sentences = maskOthers(bare);
  const parts = sentences.filter((part) => ANY_CLOCK.test(part));
  if (!parts.length) return null;
  // 24 時間営業の曜日の文は、時刻のある文と並んでいれば同じ 1 週間の並び
  const list = sentences.filter((part) => parts.includes(part) || new RegExp(`^${DAYS}は?24(?:時間|h)営業`, 'i').test(part)).join('');
  if (LIST.test(list)) {
    const items = [];
    for (const m of list.replace(new RegExp(`^${HEAD}`, 'i'), '').matchAll(new RegExp(ITEM, 'gi'))) {
      const span = spanOf(m[2]) ?? { open: null, close: null };
      const last = items.at(-1);
      // 「月~木13時オープン、0時閉店」: 曜日の無い後の時刻は、前の曜日のもの
      // 「土日祝は8時オープン!営業時間9:00~翌2:00」: 「営業時間」で始まり曜日の無い時刻は、全部の日のもの
      if (m[1] || !last || /^営業時間/.test(m[0])) items.push({ days: daysOf(m[1] ?? '全日'), ...span });
      else if (readable(span)) Object.assign(last, { open: Math.max(last.open, span.open), close: Math.min(last.close, span.close) });
      else last.open = null;
    }
    if (items.length && items.every(readable)) return { items, from: null, old: null, exact: true };
  }
  return { items: [{ days: daysOf('全日'), ...narrowest(parts.join('')) }], from: null, old: null, exact: false };
}
// 形の読めない文: 書いてある開店のうちいちばん遅いもの、閉店のうちいちばん早いもの。どちらとも書いていない時刻は、両方に数える
function narrowest(text) {
  const opens = [0];
  const closes = [Infinity];
  for (const m of text.matchAll(new RegExp(CLOCK, 'gi'))) {
    const after = text.slice(m.index + m[0].length);
    const second = /(?:~|から)$/.test(text.slice(0, m.index));
    const opening = /^(?:~|から|より|に?(?:オープン|開店|OPEN|開始|スタート))/i.test(after);
    if (opening || (!second && !/^(?:まで|に?閉|に?終|に?クローズ|に?CLOSE)/i.test(after))) opens.push(openOf(m[0]) ?? 0);
    if (!opening) closes.push(closeOf(m[0], second ? 599 : null) ?? Infinity);
  }
  return { open: Math.max(...opens), close: Math.min(...closes) };
}

// 「2026年11月1日より24時間営業を再開しました!」: これより古いお知らせの短い営業時間は使わない。{ since: その日から（書いていなければ null） } か null
const RENEWED = new RegExp(S`^(?:(${ONE_DATE})(?:より|から)、?)?(?:営業時間[がはを]?)?(?:全日|毎日|年中無休で?|終日)?24(?:時間|h)(?:営業)?[をにがへと]?(?:再開|開始|変更|延長|拡大|なり)(?:に?なり|いたし|致し|し|させていただき|させて頂き)?ました[!。♪☆★]*$`, 'i');
function renewedOf(notice) {
  if (!isDate(notice.date ?? '')) return null;
  for (const part of tidy(notice.text).split(/(?<=[。!?★☆♪])/)) {
    const m = RENEWED.exec(part);
    if (!m) continue;
    const [, year, month, day] = m[1] ? /^(?:(20\d{2})年)?(\d{1,2})[月/](\d{1,2})/.exec(m[1]) : [];
    const own = Number(notice.date.slice(0, 4));
    // 年が無ければ、お知らせの日にいちばん近い日
    const since = !month ? null : year ? dateText(year, month, day) : [own - 1, own, own + 1].map((n) => dateText(n, month, day)).filter(Boolean)
      .sort((a, b) => Math.abs(dayNumber(a) - dayNumber(notice.date)) - Math.abs(dayNumber(b) - dayNumber(notice.date)))[0];
    if (since !== undefined && (since !== null || !month)) return { date: notice.date, since: since && since > notice.date ? since : null };
  }
  return null;
}

// ---- 2. 店のページの営業時間の欄 ----

// 欄の値 → { open, close }（決まった形でなければ、書いてある時刻のいちばん狭いもの）・{ allDay: true }（24 時間営業）・null（空・数字の無い文: 何も言えない）。
// 数字があるのに時刻として 1 つも読めなければ { unclear: true }（閉店が決まらない店として、下の 4 と同じに扱う）
export function pageHours(raw) {
  if (raw === null || raw === undefined) return null;
  const text = tidy(raw);
  if (/^(?:年中無休[・、/]?)?24(?:時間|h)(?:営業)?[・、/(]?(?:年中無休)?\)?$/i.test(text)) return { allDay: true };
  const span = new RegExp(`^${CLOCK}~${CLOCK}$`).test(text) ? spanOf(text) : null;
  if (readable(span)) return span.close - span.open >= DAY ? { allDay: true } : { open: span.open, close: span.close };
  const found = narrowest(text);
  if (found.open > 0 || found.close < Infinity) return found;
  return /\d/.test(text) ? { unclear: true } : null;
}

// 曜日ごとの欄（「月 00:00～05:00, 09:00～翌05:00 … 金 09:00～翌00:00 土 24時間営業 日 24時間営業」）→ 日〜土の { open, close }（分。営業日の始まりの日の 0 時から）。
// 7 つの曜日が 1 回ずつ、決まった形で書いてあるときだけ。ほか（休みの曜日・祝日の行・日の途中で閉まる曜日）は null か { unclear: true }。
// 金曜の 24 時までと土曜の 0 時からのように、日をまたいで続く時間はつなぐ。朝 5 時をまたぐ時間は始まった日のもので、close はその終わり
// （翌 6 時なら 30 時）。次の日の開店がそれより後なら、間は閉まっている。続いたまま次の日も開いている日は through
const WEEK_SPAN = S`\d{1,2}:\d{2}~翌?\d{1,2}:\d{2}`;
const WEEK_ROW = new RegExp(S`([月火水木金土日])(24時間営業|${WEEK_SPAN}(?:[、,&]?${WEEK_SPAN})*)`, 'g'); // 「月 00:00ｰ05:00&09:00-05:00」も「,」と同じ区切り
// 「月  火 09:00～翌05:00 水 …」: 時刻の無い曜日の行（休みかもしれない）が混ざる曜日ごとの欄。つなぐと「月・火の両方」と読めてしまう
const DAY_WORD = /^[月火水木金土日](?:曜日?)?$/;
function emptyRow(raw) {
  const words = String(raw ?? '').normalize('NFKC').trim().split(/\s+/);
  const rows = words.filter((word, i) => DAY_WORD.test(word) && /^(?:\d|翌)/.test(words[i + 1] ?? '')).length;
  return (rows >= 3 || (rows && words.filter((word) => DAY_WORD.test(word)).length >= 5)) && words.some((word, i) => DAY_WORD.test(word) && (i === words.length - 1 || DAY_WORD.test(words[i + 1])));
}
export function weekHours(raw) {
  const text = flat(raw).replace(/(?<=:\d{2})[-‐‑−–—―ー](?=翌?\d{1,2}:)/g, '~');
  if (!new RegExp(`^(?:${WEEK_ROW.source}){7}$`).test(text)) return emptyRow(raw) ? { unclear: true } : null;
  const spans = [];
  const seen = new Set();
  for (const [, day, value] of text.matchAll(WEEK_ROW)) {
    const at = '日月火水木金土'.indexOf(day);
    seen.add(at);
    const list = value.startsWith('24時間') ? [[0, DAY]] : value.match(new RegExp(WEEK_SPAN, 'g')).map((span) => {
      const [, open, openMinute, next, close, closeMinute] = /^(\d+):(\d+)~(翌?)(\d+):(\d+)$/.exec(span);
      const [from, to] = [Number(open) * 60 + Number(openMinute), Number(close) * 60 + Number(closeMinute)];
      return [from, to + (next || to < from ? DAY : 0)];
    });
    if (list.some(([from, to]) => from >= DAY || to <= from || to > from + DAY)) return { unclear: true };
    for (const week of [-1, 0, 1]) for (const [from, to] of list) spans.push([from + (week * 7 + at) * DAY, to + (week * 7 + at) * DAY]);
  }
  if (seen.size !== 7) return { unclear: true };
  const joined = [];
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (joined.length && from <= joined.at(-1)[1]) joined.at(-1)[1] = Math.max(joined.at(-1)[1], to);
    else joined.push([from, to]);
  }
  const week = [...seen].sort().map((at) => {
    const open = joined.filter(([from, to]) => from < at * DAY + MORNING && to > at * DAY + 300);
    if (open.length === 2 && open[0][0] < at * DAY + 300) open.shift(); // 前の日の夜の続き。この日の開店は後のほう
    return open.length === 1 ? { open: Math.max(0, open[0][0] - at * DAY), close: open[0][1] - at * DAY } : null;
  });
  if (week.includes(null)) return { unclear: true }; // 日の途中で閉まる曜日があれば、どの時間が閉まっているかを決めない
  return { week: week.map((day, at) => ({ ...day, through: week[(at + 1) % 7].open === 0 && day.close > DAY + 300 })) };
}

// ---- 3. PDF の注記の開店 ----

const STAR_OPEN = /★[^。※]*?(\d{1,2})時開店、それ以外は(\d{1,2})時開店[^。※]*/;
const notesOf = (shop) => (Array.isArray(shop.notices) ? shop.notices : []).map((notice) => notice?.text).filter((text) => typeof text === 'string');

// ---- 4. 24 時間営業の日を限る文 ----

const DATE = S`(?:(?:20\d{2}年)?(?:\d{1,2}月)?\d{1,2}日|\d{1,2}\/\d{1,2})(?:\([^()]*\))?`;
const LIMIT = S`(?:${DATE}|${ONE_DAY}|[A-Z](?:料金日?|期間|区間|パターン)?(?![A-Za-z]))`;
const LIMITED = new RegExp(S`((?:${LIMIT}(?:[~・、,と&/.]|まで|から|及び|および)*)+)(?:の?営業時間(?:につきまして)?)?(?:の?期間中?)?[はがの、ː:]*24(?:時間|h)営業`, 'gi');
// 上の形でなくても、24 時間営業の前に日を限る語がある文（「週末は元気に24時間営業中」）。どの日かは決めない
const LIMITED_WORD = new RegExp(S`${DATE}(?!\d|より|から)|まで$|週末|平日|[月火水木金土日]曜|[金土日祝]・|[・~][金土日祝]|土日|祝前|[A-Z](?:料金|期間|区間|パターン)`);
const EVERY_DAY = /全日|毎日|年中|年末年始も|も$/;
// 文の中に、ほかの日の閉店が時刻で書いてある
const OTHER_CLOSE = new RegExp(S`翌\d|閉店|(?:~|から)${CLOCK}`, 'i');

// 「24時間営業」のすぐ後に続いてよい言い方。ほか（「を終了しました」「ではございません」「は9月30日まで」）は、24 時間営業の日の根拠にしない
const STILL = /^(?:$|[、,・!()♪\]】」~]|中(?![止断])|[をもが]?(?:絶賛)?(?:実施|継続|再開|開始|スタート|始め)|に変更(?:し|いたし|致し|となり)|です|だから|の(?:お店|カラオケ)|♡|で(?![はもき])|とな(?:り(?!ませ)|る|って)|にな(?:り|る)|いたし|致し|し(?:て(?:い|お)り?)?ます|な?のため|なので|店舗|はまねきねこだけ)/;
const ENDED = /終了|終え|休止|中止|中断|停止|廃止|取り?やめ|見合わせ|なくな|ではない|ません/;
// 除いた日のある文（「12/28~1/3(1/1を除く)24時間営業」）
const EXCEPT = new RegExp(S`(?:${DATE}|${ONE_DAY})[^。!?]{0,4}(?:除|以外)|ただし|但し`);
const SINCE = new RegExp(S`(?:(20\d{2})年)?(\d{1,2})[月/](\d{1,2})日?(?:\([^()]*\))?(?:より|から)、?[^~]*$`);
const UNSURE = { days: new Set(), weekend: true, dates: new Set() }; // どの日が 24 時間営業か言えない

// 24 時間営業の日付（"YYYY-MM-DD" の集まり）。年は near(月, 日) が決める。読めない日付があれば、その部分は使わない
function datesIn(text, near) {
  const out = new Set();
  const list = [...text.matchAll(/(~|から)?(?:(?:20\d{2}年)?(?:(\d{1,2})月)?(\d{1,2})日|(\d{1,2})\/(\d{1,2}))/g)];
  let month = null;
  const read = list.map((m) => { month = m[2] ?? m[4] ?? month; return { range: Boolean(m[1]), month: m[2] ?? m[4] ?? null, day: Number(m[3] ?? m[5]) }; });
  // 「12月31日・1日」: 月の無い日が前の日より小さければ、次の月
  read.forEach((item, i) => { const last = read[i - 1]; if (!item.month && !item.range && !read[i + 1]?.range && last?.month && item.day < last.day) item.month = (Number(last.month) % 12) + 1; });
  read.forEach((item, i) => {
    const next = read[i + 1];
    if (item.range) return;
    // 「28日~1月3日」の 28 日は、終わりより前の月。月の無い日（「10日11日」）は、前の日付と同じ月
    let from = null;
    const known = item.month ?? read.slice(0, i).findLast((other) => other.month)?.month ?? null;
    if (next?.range) {
      const to = near(Number(next.month ?? known), next.day);
      if (!to) return;
      if (item.month || !next.month) from = near(Number(known), item.day);
      else for (let n = 0; n < 31; n += 1) if (Number(addDays(to, -n).slice(8)) === item.day) { from = addDays(to, -n); break; }
      if (!from || from > to || dayNumber(to) - dayNumber(from) > 31) return;
      for (let day = from; day <= to; day = addDays(day, 1)) out.add(day);
    } else if (known) { from = near(Number(known), item.day); if (from) out.add(from); }
  });
  return out;
}

// text の「…24時間営業」→ [{ items, dates }]。日を限っていない文（「毎日」「年末年始も」）は返さない
export function limits(raw, near) {
  const out = [];
  const whole = tidy(raw);
  for (const part of whole.split(/[。!?★☆♪※◆◇●■◎▼]/)) {
    const said = [...part.matchAll(/24(?:時間|h)営業/gi)].map((m) => part.slice(m.index + m[0].length));
    if (!said.length) continue;
    if (said.some((after) => ENDED.test(after))) { out.push(UNSURE); continue; }
    if (OTHER_CLOSE.test(part)) continue;
    if (EXCEPT.test(whole) || said.some((after) => !STILL.test(after))) { out.push(UNSURE); continue; }
    const before = part.slice(0, part.search(/24(?:時間|h)営業/i));
    // 「12/28より24時間営業再開!」: その日の前は閉店が決まらない。年の無い過ぎた日付なら、もう始まっている
    const since = SINCE.exec(before);
    if (since && !LIMITED_WORD.test(before)) {
      const date = since[1] ? dateText(since[1], since[2], since[3]) : near(Number(since[2]), Number(since[3]));
      if (date) out.push({ ...UNSURE, since: date });
      continue;
    }
    const found = [...part.matchAll(LIMITED)];
    if (!found.length && LIMITED_WORD.test(before) && !EVERY_DAY.test(before)) out.push(UNSURE);
    for (const [, text] of found) {
      if (/全日|毎日/.test(text)) continue;
      const dates = datesIn(text, near);
      const rest = text.replace(new RegExp(DATE, 'g'), '');
      const days = daysOf(rest);
      out.push({ days: days.sure, weekend: /週末/.test(text) && !/土/.test(text), dates, dated: rest !== text && !days.sure.size && !days.maybe.size });
    }
  }
  return out;
}
// 土曜だけは「週末」に入ると言えるが、次の日（日曜）が入るかは書いていないので、「週末」だけの文では 24 時間営業の日を決めない
const limitedOn = (limit, date) => limit.dates.has(date) || (limit.since !== undefined && date >= limit.since)
  || (!limit.weekend && (limit.days.has(weekdayOf(date)) || (limit.days.has('hol') && isHoliday(date)) || (limit.days.has('pre_hol') && isHoliday(addDays(date, 1)))));

// ほかのプランの終わり: パターンの表のページで、時間帯の欄の始まりと終わりの組を上から読み、その列に金額のあるプランの終わりのうちいちばん遅いもの。
// 30 分の「通常」の行と 30 分の帯（band）そのものは数えない。{ 列の名前: 分 }。読めなければ空
function planEnds(shop) {
  const out = new Map();
  const add = (label, value) => out.set(label, Math.max(out.get(label) ?? 0, value));
  for (const raw of Array.isArray(shop.tables) ? shop.tables : []) {
    const tokens = (raw ?? []).map(([text, left, top, right, bottom]) => ({ text: flat(text), left, x: (left + right) / 2, y: (top + bottom) / 2 }));
    const time = tokens.find((token) => token.text === '時間帯');
    const unit = time && tokens.find((token) => token.text === '料金体系' && Math.abs(token.y - time.y) < 5);
    if (!unit) continue;
    const heads = tokens.filter((token) => Math.abs(token.y - time.y) < 5 && token.x > unit.x + 20);
    const clocks = tokens.filter((token) => token.y > time.y && token.left < unit.left && token.left > time.left - 15 && /^翌?\d{1,2}:\d{2}$/.test(token.text)).sort((a, b) => a.y - b.y);
    if (clocks.length % 2 || heads.length < 1) continue;
    const gap = heads.length > 1 ? Math.min(...heads.slice(1).map((head, i) => head.x - heads[i].x)) / 2 : 40;
    for (let i = 0; i < clocks.length; i += 2) {
      const [top, bottom] = [clocks[i], clocks[i + 1]];
      if (bottom.y - top.y > 60 || /^翌/.test(top.text)) break; // 組がずれた。ここから下は使わない
      const inside = tokens.filter((token) => token.y > top.y - 4 && token.y < bottom.y + 4);
      if (inside.some((token) => token.x < time.left && /通常/.test(token.text))) continue;
      for (const head of heads) {
        const cell = inside.filter((token) => Math.abs(token.x - head.x) < gap).map((token) => token.text).join('');
        if (/\d円$/.test(cell) && !/未実施|実施なし/.test(cell)) add(head.text, closeOf(bottom.text, openOf(top.text)));
      }
    }
  }
  return out;
}
// パターンの表でないページの、ほかのプランの終わり: 「翌6:00」の文字が 2 つ以上あれば、30 分の帯のほかにも同じ時刻に終わるプランがある
function repeatedEnds(shop) {
  const ends = [];
  for (const raw of Array.isArray(shop.tables) ? shop.tables : []) {
    const found = (raw ?? []).map((token) => flat(token[0])).filter((text) => /^翌\d{1,2}:\d{2}$/.test(text)).map((text) => closeOf(text)).sort((a, b) => b - a);
    ends.push(found[1] ?? 0);
  }
  return ends.length ? Math.min(...ends) : 0;
}

// ---- 5. 次の日の休み・遅い開店 ----

const OFF = /(?<![春夏冬連])休(?!憩|まず|日(?=も|でも|の?料金))|貸し?切|閉館|停電|断水|営業(?:いた|致)?し(?:ません|ない)/;
// ---- 帯を割る ----

const isBlank = (plan) => plan.rows.every((row) => row.prices.every((price) => !Number.isInteger(price)));
// 表の時間帯のうち、open より前と close より後の金額を "?" にする。変わらなければ同じ表
export function doubtTable(table, { open = 0, close = Infinity }) {
  const bands = [];
  const pieces = table.bands.map((band, at) => {
    const from = minutesOf(band.from);
    // 閉店までの帯（CLOSE）は、営業時間が分からなければ翌5時までと数える（SPEC 9.5）
    const to = band.to === 'CLOSE' ? MORNING : minutesOf(band.to);
    const blank = table.plans.filter((plan) => plan.band === at).every(isBlank);
    const [first, last] = [Math.min(Math.max(from, open), to), Math.max(Math.min(to, close), from)];
    const parts = blank || (first === from && last === to) ? [[from, to, false]]
      : first >= last ? [[from, to, true]] : [[from, first, true], [first, last, false], [last, to, true]].filter(([a, b]) => a < b);
    return parts.map(([a, b, doubt], i) => {
      bands.push({ ...band, from: i ? show(a) : band.from, to: i === parts.length - 1 ? band.to : show(b) });
      return { band: bands.length - 1, doubt };
    });
  });
  if (pieces.every((parts) => parts.length === 1 && !parts[0].doubt)) return table;
  const plans = table.plans.flatMap((plan) => pieces[plan.band].map(({ band, doubt }) => ({
    ...plan, band, rows: plan.rows.map((row) => ({ ...row, days: [...row.days], prices: row.prices.map((price) => (doubt ? '?' : price)) })),
  })));
  return { ...table, bands, plans };
}

// ---- 店 ----

const clip = (text) => { const out = String(text).normalize('NFKC').replace(/\s+/g, ' ').trim(); return out.length > 300 ? `${out.slice(0, 299)}…` : out; };
// 決まりの当たる日が決まらない表（いつからいつまでと書いていない期間・base）に使う、1 週間と祝日・祝前日を含む日の並び
const SAMPLE = Array.from({ length: 366 }, (_, i) => addDays('2026-01-01', i));

// 期間 { from, to } のうち、通常の表の無い日
function unpriced(row, { from, to }) {
  return row.schedule.regular.periods.filter((period) => !Number.isInteger(period.table) && period.from && period.to)
    .flatMap((period) => Array.from({ length: Math.min(LONGEST, dayNumber(period.to) - dayNumber(period.from) + 1) }, (_, i) => addDays(period.from, i)))
    .filter((date) => date >= from && (!to || date <= to));
}

// row: 金額のある行。storeHours: 店のページの営業時間の欄の文字。返す値は行か、{ undatable: 理由 }（金額の残る時間が無い）
export function narrowHours(row, shop, storeHours) {
  if (row.status !== 'priced') return row;
  const news = (Array.isArray(shop.news) ? shop.news : []).filter((notice) => typeof notice?.text === 'string' && notice.kind !== 'special-hours');
  // 休み・閉まる時間・営業を限る話を読み切れていないお知らせ・欄があれば、どの日のどの時間かを決めない（行の hours を maneki.mjs が読み終えた店も同じ）
  const readDay = Number.isInteger(shop.checked_at) ? new Date((shop.checked_at + 32400) * 1000).toISOString().slice(0, 10) : null;
  const words = news.map((notice) => tidy(notice.text));
  const written = typeof storeHours === 'string' ? tidy(storeHours) : '';
  const daily = weekHours(storeHours);
  const unread = words.map((text) => unreadClosing(text)).find(Boolean) ?? (daily ? (daily.week ? null : `営業時間の欄 ${written.slice(0, 40)}`) : unreadClosing(written, { field: true })) ?? skipsDays(words.join('。'))
    ?? news.map((notice) => opensLater(tidy(notice.text), [notice.date, readDay].filter((date) => isDate(date ?? '')).sort().at(-1))).find(Boolean);
  if (unread) return { undatable: `closing-unread ${unread}` };
  if (row.last_entry === undefined && (words.some((text) => saysLastEntry(text)) || saysLastEntry(written, { field: true }))) {
    row = { ...row, last_entry: '?' };
  }
  const span = { from: row.notices?.[0]?.from ?? null, to: row.notices?.[0]?.to ?? null };
  const reference = span.from && span.to ? dayNumber(span.from) : Number.isInteger(shop.checked_at) ? Math.floor((shop.checked_at + 32400) / 86400) : null;
  const nearest = (base, low, high) => (month, day) => (base === null ? null : [-1, 0, 1].map((n) => dateText(new Date(base * 86400000).getUTCFullYear() + n, month, day))
    .filter((date) => date && dayNumber(date) - base >= low && dayNumber(date) - base <= high).sort((a, b) => Math.abs(dayNumber(a) - base) - Math.abs(dayNumber(b) - base))[0] ?? null);

  // 行の hours がある店は、お知らせと注記の営業時間を maneki.mjs が読み終えている（ほかに営業時間のお知らせがあれば店ごと不明）。欄だけを見る
  const own = Boolean(row.hours);
  const records = own ? [] : news.map((notice) => ({ ...newsHours(notice.text), text: notice.text, date: isDate(notice.date ?? '') ? notice.date : null })).filter((item) => item.items);
  const datedIn = (text, near) => withoutDated(text).dated.map((item) => ({ ...item, dates: datesIn(item.days, near), text })).filter((item) => item.dates.size);
  const datedHours = own ? [] : news.flatMap((notice) => datedIn(notice.text, nearest(isDate(notice.date ?? '') ? dayNumber(notice.date) : null, 0, NEWS_NEAR)));
  // 「1月6日(水)は朝5時閉店」: 1/5 の夜の続きも 5 時まで
  if (!own) for (const notice of news) for (const { days, clock } of earlyCloses(tidy(notice.text))) {
    const dates = datesIn(days, nearest(isDate(notice.date ?? '') ? dayNumber(notice.date) : null, 0, NEWS_NEAR));
    for (const date of [...dates]) dates.add(addDays(date, -1));
    if (dates.size) datedHours.push({ dates, open: 0, close: closeOf(clock), text: notice.text });
  }
  // 日付を書いた休み（off）と遅い開店（late）。行の hours の店も見る（夜の続きは、その日の hours からは分からない）
  const [off, late] = [new Set(), new Set()];
  const datedNews = []; // 営業時間を日付で書いたお知らせ（PDF の注記の「31日~1月2日は19:00~翌8:00」は料金の時間帯の話なので使わない）
  for (const { text, near, span: period } of [
    ...news.map((notice) => ({ text: notice.text, near: nearest(isDate(notice.date ?? '') ? dayNumber(notice.date) : readDay && dayNumber(readDay), 0, NEWS_NEAR) })),
    ...(row.notices ?? []).filter((notice) => notice.from).map((notice) => ({ text: notice.text, near: nearest(dayNumber(notice.from), -NEWS_NEAR, NEWS_NEAR), span: notice })),
  ]) {
    const rest = restDates(tidy(text));
    for (const days of rest.days) for (const date of datesIn(days, near)) off.add(date);
    // 日付の読めない休みの話が残る告知は、その期間のうち金額の無い日を休みとする
    if (period && OFF.test(rest.left)) for (const date of unpriced(row, period)) off.add(date);
    if (!period) datedNews.push(...datedIn(text, near));
  }
  for (const item of datedNews) if (item.open > 300) for (const date of item.dates) late.add(date);
  // 特別営業時間の欄（special.mjs）。日ごとの表の "?" と切り方は下の cutOn・atDay が当てる
  const special = shop.special ?? { off: new Set(), cuts: new Map(), notices: [] };
  const renewed = own ? [] : news.map(renewedOf).filter(Boolean);
  const field = daily ?? pageHours(storeHours);
  const page = field?.unclear || field?.allDay || field?.week ? null : field;
  const star = own ? null : notesOf(shop).map((text) => STAR_OPEN.exec(flat(text))).find(Boolean);
  const starOpen = star ? Math.max(Number(star[1]), Number(star[2])) * 60 : 0;
  const pdfTexts = own ? [] : [...notesOf(shop), ...(shop.tables ?? []).flatMap((raw) => (raw ?? []).map((token) => token[0]))];
  const pdfLimits = pdfTexts.flatMap((text) => limits(text, nearest(reference, -NEWS_NEAR, NEWS_NEAR)));
  // 時刻のあるお知らせは上の records で読む。ただし「24時間営業を終了しました。朝9時オープン!」のように閉店の無いものは、24 時間営業の文も見る
  const newsLimits = own ? [] : news.filter((notice) => !records.some((record) => record.text === notice.text && record.items.every((item) => item.close < Infinity || item.through)))
    .flatMap((notice) => limits(notice.text, nearest(isDate(notice.date ?? '') ? dayNumber(notice.date) : null, 0, NEWS_NEAR)).map((limit) => ({ ...limit, text: notice.text, date: isDate(notice.date ?? '') ? notice.date : null })));
  // 店のページの欄が 24 時間営業なら、年末年始などの日付だけの「24時間営業」は食い違わないので使わない
  const allLimits = [...pdfLimits, ...newsLimits, ...(field?.unclear ? [UNSURE] : [])].filter((limit) => !(field?.allDay && limit.dated));
  if (!records.length && !datedHours.length && !page && !field?.week && !star && !allLimits.length && !off.size && !late.size && !shop.special) return row;

  // 「金・土は翌5時まで営業」だけで、月〜木の閉店がどの記録にも無い
  const weekendOnly = (record) => record.items.some((item) => item.close < Infinity && item.close > DAY)
    && !record.items.some((item) => ['all', ...WEEK.slice(0, 4)].some((key) => item.days.sure.has(key) || item.days.maybe.has(key)));
  const partly = records.some(weekendOnly);
  const weekOn = (date) => field.week[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const seeEnds = allLimits.length > 0 || partly;
  const ends = seeEnds ? planEnds(shop) : new Map();
  const repeated = seeEnds && !ends.size ? repeatedEnds(shop) : 0;
  const used = new Set(); // 時間帯を変えたお知らせ
  // その日より前に出た、もう使わないお知らせか（後のお知らせで 24 時間営業になった）
  const outdated = (item, date, any) => Boolean(item.date) && renewed.some((later) => later.date > item.date && (later.since === null || (!any && date >= later.since)));
  // その日の表 table に当てる { open, close }。any: どの日に当たるか決まらない表（お知らせの始まりの日を見ない）
  const cutOn = (date, table, label, any = false) => {
    let open = starOpen;
    let close = Infinity;
    const allDay = pdfLimits.some((limit) => limit.dates.has(date)); // 日付で 24 時間営業と書いた日は、ふだんの営業時間より優先する
    const next = addDays(date, 1);
    const nextAllDay = pdfLimits.some((limit) => limit.dates.has(next));
    const night = Math.max(...table.bands.map((band) => (band.to === 'CLOSE' ? MORNING : minutesOf(band.to))));
    let told = false;
    let settled = datedNews.some((item) => item.dates.has(date) && item.close < Infinity); // この日の閉店の時刻が決まっている
    const silent = []; // この日の閉店を書いていない、夜中の閉店のお知らせ
    const why = [];
    if (allDay) {
      // 24 時間営業の最後の日の翌朝: ふだんの営業時間で次の日の開店が 5 時より後なら、5 時から開店までは営業していると言えない
      const opens = [starOpen, (field?.week ? weekOn(next) : page)?.open ?? 0, ...records.filter((record) => !outdated(record, date, any)).map((record) => windowOn(record.from && next < record.from ? record.old : record.items, next)?.open ?? 0)];
      if (!nextAllDay && Math.max(...opens) > 300) close = MORNING;
    } else {
      if (page) { open = Math.max(open, page.open); close = Math.min(close, page.close); told = page.close < Infinity; settled ||= close < Infinity; }
      if (field?.week) {
        const today = weekOn(date);
        open = Math.max(open, today.open);
        close = Math.min(close, today.close);
        told = true;
        settled ||= !today.through && close < Infinity;
      }
      for (const item of datedHours) if (item.dates.has(date)) {
        why.push(item.text);
        open = Math.max(open, item.open);
        close = Math.min(close, item.close);
        settled ||= item.close < Infinity;
      }
      const found = [];
      for (const record of records) {
        if (outdated(record, date, any)) continue;
        for (const items of any && record.old ? [record.items, record.old] : [null]) {
          const on = (day) => windowOn(items ?? (record.from && day < record.from ? record.old : record.items), day);
          found.push({ record, own: on(date), next: on(addDays(date, 1)) });
        }
      }
      // 全体を読めて閉店まで書いてある新しいお知らせがあれば、その日は、それより古い日付のお知らせを使わない
      const newest = found.filter(({ record, own: today }) => record.exact && record.date && !(any && record.old) && today?.sure && (today.close < Infinity || today.through)).map(({ record }) => record.date).sort().at(-1);
      for (const { record, own: today, next } of found) {
        if (newest && record.date && record.date < newest) continue;
        let last = today?.close ?? Infinity;
        // 書かれていない日の次の日に開店の時刻があれば、その開店より前（翌5時から）は営業していると言えない。24 時間営業・通しの日も、次の日が続きと書いていなければ同じ
        if (!today && next?.open > 0) last = MORNING;
        else if (today?.through && (!next || next.open > 0)) last = Math.max(MORNING, today.until);
        else if (!today) { if (weekendOnly(record)) silent.push(record.text); continue; }
        told ||= Boolean(today) && (today.close < Infinity || today.through);
        why.push(record.text);
        open = Math.max(open, today?.open ?? 0);
        close = Math.min(close, last);
        settled ||= last < Infinity;
      }
    }
    // 特別営業時間の欄に書いた日は、ふだんの営業時間・PDF の 24 時間営業より優先して切る
    const own = any ? null : special.cuts.get(date);
    if (own) {
      open = Math.max(open, own.open);
      close = Math.min(close, own.close);
      settled ||= own.close < Infinity;
    }
    // 次の日が休みなら、夜の続きは翌朝 5 時まで。次の日の開店が 5 時より後なら、この日の閉店が決まっていない店だけ（「翌6時まで」の店は 6 時まで）
    const has = (dates) => (any ? dates.size > 0 : dates.has(next));
    if (has(off) || (!any && special.off.has(next)) || (!settled && (has(late) || (!any && special.cuts.get(next)?.open > 300)))) close = Math.min(close, MORNING);
    const limited = allLimits.filter((limit) => !outdated(limit, date, any));
    if ((limited.length || silent.length) && !told) {
      const on = (day) => limited.some((limit) => limitedOn(limit, day));
      const start = Math.max(...table.bands.map((band) => minutesOf(band.from)).filter((from) => from < DAY));
      const known = Math.max(start, ends.get(/([A-Z]|通常\d?|週末)$/.exec(String(label ?? '').replace(/（.*$/, ''))?.[1]) ?? repeated);
      const last = !on(date) ? known : on(addDays(date, 1)) ? Infinity : Math.max(known, MORNING);
      if (last < Math.min(close, night)) why.push(...limited.map((limit) => limit.text).filter(Boolean), ...silent);
      close = Math.min(close, last);
    }
    return { open, close, why };
  };
  const anyDay = (table, label) => SAMPLE.map((date) => cutOn(date, table, label, true))
    .reduce((a, b) => ({ open: Math.max(a.open, b.open), close: Math.min(a.close, b.close), why: [...new Set([...a.why, ...b.why])] }));

  const tables = [...row.tables];
  const made = new Map();
  const cutTo = (at, cut) => {
    const key = `${at} ${cut.open} ${cut.close}`;
    if (!made.has(key)) {
      const table = doubtTable(row.tables[at], cut);
      made.set(key, table === row.tables[at] ? at : table.plans.every(isBlank) ? '?' : tables.push(table) - 1);
    }
    if (made.get(key) !== at) cut.why.forEach((text) => used.add(text));
    return made.get(key);
  };
  const lost = (period) => ({ ...period, table: '?', reason: 'period_unknown', label: '営業時間が公式の文から決まらない日' });
  // 特別営業時間の日と、その前の日（夜の続きが変わる）。始まり・終わりの無い期間と base の表にも、1 日ずつの期間を作って当てる
  const marked = [...new Set([...special.off, ...special.cuts.keys()].flatMap((date) => [addDays(date, -1), date]))].sort();
  const isLong = (period) => !isDate(period.from ?? '') || !isDate(period.to ?? '') || dayNumber(period.to) - dayNumber(period.from) + 1 > LONGEST;
  const eachDay = (part) => {
    let list = [...part.periods];
    for (const date of marked) {
      const at = list.findIndex((period) => (!period.from || period.from <= date) && (!period.to || date <= period.to));
      if (at < 0) {
        if (Number.isInteger(part.base)) list.push({ from: date, to: date, table: part.base, label: '特別営業時間の日' });
      } else if (Number.isInteger(list[at].table) && isLong(list[at])) {
        const period = list[at];
        list.splice(at, 1, ...(period.from === date ? [] : [{ ...period, to: addDays(date, -1) }]), { ...period, from: date, to: date }, ...(period.to === date ? [] : [{ ...period, from: addDays(date, 1) }]));
      }
    }
    return list.sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
  };
  const schedule = {};
  for (const [name, part] of Object.entries(row.schedule)) {
    const periods = [];
    for (const period of marked.length ? eachDay(part) : part.periods) {
      if (!Number.isInteger(period.table)) { periods.push(period); continue; }
      const days = isDate(period.from ?? '') && isDate(period.to ?? '') ? dayNumber(period.to) - dayNumber(period.from) + 1 : Infinity;
      if (days > LONGEST) {
        const at = cutTo(period.table, anyDay(row.tables[period.table], period.label));
        periods.push(at === '?' ? lost(period) : { ...period, table: at });
        continue;
      }
      for (let i = 0, last = null; i < days; i += 1) {
        const date = addDays(period.from, i);
        const at = special.off.has(date) ? '?' : cutTo(period.table, cutOn(date, row.tables[period.table], period.label));
        if (last && last.table === at) last.to = date;
        else periods.push(last = at === '?' ? lost({ ...period, from: date, to: date }) : { ...period, from: date, to: date, table: at });
      }
    }
    schedule[name] = { ...part, base: Number.isInteger(part.base) ? cutTo(part.base, anyDay(row.tables[part.base], null)) : part.base, periods };
  }

  // 同じ中身の表をまとめ、使う表だけを、出てきた順でなく元の番号の順に並べる
  const unique = dedupeTables(tables);
  const origin = new Map([...made].filter(([, at]) => at !== '?').map(([key, at]) => [at, Number(key.split(' ')[0])]));
  const spots = Object.values(schedule).flatMap((part) => [part.base, ...part.periods.map((period) => period.table)]).filter(Number.isInteger);
  const order = [...new Set(spots)].sort((a, b) => (origin.get(a) ?? a) - (origin.get(b) ?? b) || a - b).map((at) => unique.index[at]);
  const kept = [...new Set(order)];
  if (!kept.length) return { undatable: special.off.size || special.cuts.size ? 'special-hours' : 'open-hours' };
  const place = (at) => (Number.isInteger(at) ? kept.indexOf(unique.index[at]) : at);
  for (const part of Object.values(schedule)) {
    part.base = place(part.base);
    part.periods = part.periods.map((period) => ({ ...period, table: place(period.table) }));
  }
  const notices = [...(row.notices ?? [])];
  for (const { text, from, to } of special.notices) notices.push({ text: clip(text), from, to });
  const known = notices.map((notice) => flat(notice.text)).join('\n');
  for (const text of used) if (!known.includes(flat(clip(text)))) notices.push({ text: clip(text), from: null, to: null });
  if (star && !known.includes(star[0])) notices.push({ text: `※${star[0]}`, ...span });
  return { ...row, tables: kept.map((at) => unique.tables[at]), schedule, ...(row.notices || notices.length ? { notices } : {}) };
}
