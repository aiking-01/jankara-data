// コート・ダジュールの v3 変換。source/cotedazur_prices.json（公式の料金 JSON）→ build/v3/cotedazur.jsonl
//
// 公式の JSON は、店ごとに「日付ごとの料金カレンダー」（10〜23 項目。label_name が「12月5日～6日」
// 「12月11日、14日～17日」「1月12日以降」「本日～11月23日」など）になっている。v2（scripts/web/cotedazur.js）は
// 通常料金 1 項目の店しか読めない。この変換は label_name を日付の集合にして、日付で効く表（schedule.periods）にする。
//
// 決まり（SPEC.md 5 章・06 §2）:
// - 料金を推測しない。読めないものは "?"、読めない店は unknown。
// - 出力は元データ（公式の JSON と、店を読んだ日 checked_at）だけで決まり、変換する日（today）に依らない。同じ元データなら
//   毎日の本体がバイト単位で同じ（06 §1。行単位の差分配信が効くように）。today を使うのは、店に checked_at も元データの
//   updated_at も無いときの「読んだ日」の代わりだけ。
// - 本日～X は、公式を読んだ日（ref。checked_at の日）から X まで。期間の最初に来るときは始まりを null（始まりなし）にする。
// - 終わった項目も捨てない（公式の JSON に残っている間は期間に残す）。エンジンは日付で期間を選ぶので、過去の期間は
//   先の日の金額を変えない。捨てるのは公式の JSON から項目が消えたときだけ（元データに従う）。
//   ただし、読んだ日の前日（読んだ日の営業日の前夜）より後に使える項目が 1 つも無い店は period_no_table にする。
// - 通常料金の start_date_time（例 2026-10-01 10:00）は、始まる前の日を不明の期間にする（変換する日で base と期間を
//   切り替えない）。終わりが無ければ表は base（期間の外。注意する時期の扱いはエンジン）。
// - end_date_time（例 2026-12-02 5:00）は、最後の営業日の翌日の閉店時刻。12 時より前の時刻なら前日を最後の日にする。
//   通常料金・日付つきの項目・「以降」の項目のどれも、最後の日より後には使わない（CONVC-06）。
// - カレンダーの最後の日より後は、終わりのない項目（「1月12日以降」）があればその表、無ければ "?"（calendar_end。R7）。
// - day_of_week_select（曜日で分けるか）:
//   true  … 昼・夜それぞれ、平日側・週末側の金額を公式の曜日の区分どおりに使う。
//   それ以外（'' か false。日付つきの項目はすべてこちら）… 平日側（noon_weekday・night_weekday）の金額をその項目の全日に使い、
//          週末側は使わない。公式の料金表の作り方（pricelist.js。根拠の 2 行の抜き出しが tests/fixtures/v3/cotedazur/pricelist_excerpt_20261202.txt）が
//          「daySelectable: plan.day_of_week_select === true」「hasDayTabs() ? selectedWeekPart() : 'weekday'」で、
//          曜日タブの無い項目は平日側だけを表示するため（2026-12-02 に確かめた。SPEC.md 12 章の 4 の答え）。
//          週末側に金額が残っている項目（cd-10231 の 1 名様の昼。中身は 1 名様の夜の金額の写し）も、公式の画面に出ないので使わない。
//          使わなかった項目の数は report.weekendIgnoredItems に出す。
// - 曜日の区分（昼: 土日祝／月火水木金祝前、夜: 金土日祝祝前／月火水木。v2 の scripts/web/cotedazur.js の見出し）は、
//   両方の行を見出しどおりの曜日で明記する（rest にしない）。公式の料金表の曜日タブ（pricelist.js の DAY_TABS）も同じ区分:
//   「月～木」昼 平日側・夜 平日側、「金・祝前日」昼 平日側・夜 週末側、「土・日・祝日」昼 週末側・夜 週末側。ただしタブは
//   利用者が選ぶもので、2 つのタブに当たる日（祝前日の土日、祝前日の月～木）をどちらで払うかは書いていない。その日を片方に倒さず、日の優先
//   （common の day_precedence。今は unknown＝lib の既定）に任せる。既定では祝前は優先の段に無いので、もう一方の列が extra に
//   残り、金額が違えばエンジンは幅（day_rule_ambiguous）にする（2026-11-30 まで、週末側の列を明記して平日側を rest にし、
//   祝前日を週末側に確定させていた。推測なのでやめた）。祝日（平日の祝日）は既定の優先で祝日の列（週末側）。
// - 持たないもの: 飲み放題付きフリータイム（ftfd_*。窓と内容が公式の表に書かれていない）。店の notes に書く。
//   題名の読めないフリータイム・題名の無い金額も、店の notes に書く（黙って落とさない。IINTENT-06）。数は report.skipped に出す。
// - 学生グループ限定のフリータイム（student_only_*）は、学生会員の列だけ金額 "?" のプランにする（ほかの区分は null）。
//   「学生以外の方がご一緒の場合は対象外」で、グループの条件を確かめられないため。落とすと、学生会員にほかのプランを最安と
//   言ってしまう（CONVC-04）。時間帯の書かれていない形（「中学生・高校生限定 室料600円 (ソフトクリーム付ドリンクバー+590円)」
//   「大学生・専門学生限定 1400円 (ドリンクバー込み)」。金額の欄は空）も、公式の料金表では載っている欄（昼か夜）の
//   「学生限定 フリータイム」なので、その欄の時間帯（昼は開店～切り替え、夜は切り替え～閉店）の同じプランにする。
//   文の中の金額は中学生・高校生などに限るので使わない（"?"）。
// - 注記（*_annotation_note）は表の notes にする。ただし店のどの表にもある行は店の notes に 1 回だけ書く（意味は同じ。
//   同じ 3 行が表ごとに繰り返され、本体が大きくなるため）。
// - 朝の料金のうち 3 時間＋ドリンクの形でないもの（「受付：AM9:00～11:29 30分130円+1ドリンクオーダー制」）は、金額 "?" の
//   朝のプランにし、30 分の時間帯を「OPEN～受付の終わり」で区切って、その時間帯の 30 分も "?" にする（昼の 30 分の金額を
//   朝に当てない。CONVC-02）。
// - 朝カラ（3 時間＋ドリンク）の飲み物は、昼の欄ではなく朝カラの文から読む（「ドリンクバー付き・込み」は込み、
//   「1ドリンク込み」は込みでなく注文の義務なし。CONVC-03）。
// - 店ごとに検査（validateRow）し、通らない店・例外の店だけ conversion_error にする（チェーン全体を止めない。CONVC-05）。
//
// 使い方: node scripts/v3/cotedazur.mjs [--today YYYY-MM-DD] [--source source/cotedazur_prices.json]
//                                       [--chains chains.json] [--out build/v3/cotedazur.jsonl]

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addDays, canonicalJson, categoryOf, clockToMinutes, dayNumber, dedupeTables, fromDayNumber, isDate, jstDate, minutesToClock,
  parseLastEntry, parseWindow, periodsFromDays, unknownOrder, validateRow, writeLines,
} from './lib.mjs';
import { guardHours } from './cotedazur/hours.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CUSTOMERS = ['学生会員', '会員', '一般']; // student_30 → 学生会員、normal_30 → 会員、ordinary_30 → 一般
const SLOT_FIELDS = ['student_30', 'normal_30', 'ordinary_30'];
const freeFields = (i) => [`freetime${i}_student`, `freetime${i}_normal`, `freetime${i}_ordinary`];
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAYPARTS = [{ key: 'noon', name: '昼' }, { key: 'night', name: '夜' }];
const SOURCE_FILE = 'source/cotedazur_prices.json';
const TAX_EXCLUDED = /税抜|税別|外税|\+税/;
// 期間の告知とみなす言葉（scripts/web/cotedazur.js と同じ）。注記（annotation_note）だけを見る
const NOTICE = /年末|年始|年明け|大晦日|クリスマス|特別料金|特別期間|特別営業|特定日|改定|改訂|値上げ|値下げ|料金変更|繁忙|お盆|ゴールデンウィーク|GW|期間中|期間限定|別料金|料金が異な|料金が変|臨時|イベント/;
const DATED = /\d{1,2}月\d{1,2}日|(?:^|[^\d.,/])\d{1,2}[/.]\d{1,2}(?![\d.,/])/;
const MAX_TABLES = 64;

const norm = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const clip = (text, length = 200) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

// ---------------------------------------------------------------- 金額のセル

// 公式の金額（数・"1,610"・空）→ {state: 'num'|'blank'|'bad', n}
function readCell(value) {
  if (value === null || value === undefined) return { state: 'blank' };
  const text = norm(value).replace(/,/g, '');
  if (!text) return { state: 'blank' };
  if (/^\d+$/.test(text) && Number(text) <= 100000) return { state: 'num', n: Number(text) };
  return { state: 'bad' };
}

// 金額の配列（CUSTOMERS の順）。数でないものは "?"（空も読めないものも。公式の「－」は無いので null にしない）
const cellsOf = (group, fields) => fields.map((field) => {
  const cell = readCell(group?.[field]);
  return cell.state === 'num' ? cell.n : '?';
});
const hasNumber = (cells) => cells.some((cell) => typeof cell === 'number');
const isBlank = (group, fields) => fields.every((field) => readCell(group?.[field]).state === 'blank');

// ---------------------------------------------------------------- label_name → 日付の集合

const DATE_PART = String.raw`(?:(\d{1,2})月)?(\d{1,2})日|(\d{1,2})/(\d{1,2})`;
const SEGMENT = new RegExp(String.raw`^(本日|${DATE_PART})(?:~(${DATE_PART}))?(以降|以後|まで)?$`);

// 年のない月日は、基準の日（データを取った日）にいちばん近い年にする
function nearestDate(month, day, ref) {
  const base = Number(ref.slice(0, 4));
  let best = null;
  for (const year of [base - 1, base, base + 1]) {
    const text = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!isDate(text)) continue;
    if (best === null || Math.abs(dayNumber(text) - dayNumber(ref)) < Math.abs(dayNumber(best) - dayNumber(ref))) best = text;
  }
  return best;
}

// 公式の label_name を、項目の種類と日付の範囲にする。
// 返す値: {regular: true}（「通常料金」）／{ranges: [{from, to}]}（from: 日付か 'TODAY'、to: 日付か null = 終わりなし）／null（読めない）
export function parseLabel(label, ref) {
  let text = norm(label).replace(/\s/g, '').replace(/[〜～]/g, '~');
  if (text === '通常料金') return { regular: true };
  text = text.replace(/の料金$/, '');
  const ranges = [];
  let month = null;
  for (const part of text.split(/[、,]/)) {
    const m = SEGMENT.exec(part);
    if (!m) return null;
    // グループ: 1 始まり全体、2・3 月日（日本語）、4・5 月日（スラッシュ）、6 終わり全体、7・8、9・10、11 接尾
    const read = (whole, jm, jd, sm, sd) => {
      if (whole === '本日') return 'TODAY';
      const dayText = jd ?? sd;
      const monthText = jm ?? sm;
      const monthValue = monthText !== undefined ? Number(monthText) : month;
      if (!monthValue) return undefined;
      month = monthValue;
      return { month: monthValue, day: Number(dayText) };
    };
    const first = read(m[1], m[2], m[3], m[4], m[5]);
    if (first === undefined) return null;
    const last = m[6] === undefined ? null : read(m[6], m[7], m[8], m[9], m[10]);
    if (last === undefined) return null;
    const suffix = m[11];
    const resolve = (value) => (value === 'TODAY' ? 'TODAY' : nearestDate(value.month, value.day, ref));
    const from = resolve(first);
    if (from === null) return null;
    if (last === null) {
      if (suffix === '以降' || suffix === '以後') ranges.push({ from, to: null });
      else if (suffix === 'まで' || from === 'TODAY') return null; // 終わりだけ・始まりだけの書き方は読まない
      else ranges.push({ from, to: from });
      continue;
    }
    if (suffix === '以降' || suffix === '以後') return null;
    let to = resolve(last);
    if (to === null) return null;
    if (from !== 'TODAY' && to < from) {
      // 「12月26日～1月3日」: 終わりが始まりより前なら翌年
      const next = `${Number(from.slice(0, 4)) + 1}-${to.slice(5)}`;
      to = isDate(next) ? next : null;
      if (to === null) return null;
    }
    ranges.push({ from, to });
  }
  return ranges.length ? { ranges } : null;
}

// ---------------------------------------------------------------- 時間帯・プランの題名

// フリータイム・パックの題名。「フリータイム OPEN〜20:00 (18:00まで受付)」「夕方フリータイム 14:00〜21:00 (18:00まで受付)」
// 「3時間パック OPEN〜20:00 (17:00まで受付)」「フリータイム 23:00～CLOSE (日･祝は18:00～CLOSE)」
// 返す値: {ident} か {error}。ident: {kind, name, window, last_entry?, qualifier?}
const TITLE = /^(昼|夕方|夜|深夜)?(フリータイム|3時間パック)\s*(OPEN|\d{1,2}:\d{2})\s*[~〜～]\s*(CLOSE|COSE|翌\d{1,2}:\d{2}|\d{1,2}:\d{2})\s*(.*)$/;

export function parseTitle(raw) {
  const text = norm(raw).replace(/[〜～]/g, '~');
  const m = TITLE.exec(text.replace(/COSE/g, 'CLOSE'));
  if (!m) return { error: '題名の形が想定外です' };
  const window = parseWindow(`${m[3]}~${m[4]}`);
  if (!window) return { error: '窓を読めません' };
  let rest = m[5];
  let lastText = null;
  const last = /\((\d{1,2}:\d{2})まで受付\)/.exec(rest);
  if (last) {
    lastText = last[1];
    rest = rest.replace(last[0], '').trim();
  }
  const kind = m[2] === '3時間パック' ? 'pack' : 'free';
  const ident = { kind, name: `${m[1] ?? ''}${m[2]}`, window };
  if (kind === 'pack') ident.minutes = 180;
  if (lastText !== null) {
    const entry = parseLastEntry(lastText, window);
    ident.last_entry = entry === undefined ? '?' : entry;
  }
  if (rest) ident.qualifier = clip(rest.replace(/~/g, '～'));
  return { ident };
}

// 朝カラ。「受付：OPEN～10:00 カラオケ3時間＋ドリンクバー付き」だけを読む（時間つきの形。窓は受付の終わり＋3 時間）
const ASAKARA = /^受付[:：]\s*(OPEN|\d{1,2}:\d{2})~(\d{1,2}:\d{2})\s*カラオケ3時間[+＋](ドリンクバー付き|ドリンクバー込み|ドリンクバー込|1ドリンク込み)$/;
// 朝カラの飲み物（07 §5）。ドリンクバー付き・込みは込み、1 ドリンク込みは込みでない。どちらも金額に含まれるので注文の義務なし
const asakaraDrink = (word) => (/ドリンクバー/.test(word) ? { drink_bar: true } : { drink_bar: false });
// 金額の読めない朝のプランの飲み物は分からない
const UNKNOWN_DRINK = () => ({ drink_bar: '?', order_requirements: unknownOrder() });

// 上の形でない朝の料金（「受付：AM9:00～11:29 30分130円+1ドリンクオーダー制 …」）。金額の意味を決められないので、
// 窓だけを読み、金額を "?" にしたフリータイムのプランにする（朝の入店のとき、最安を誤って言わないため）
const ASAKARA_OTHER = /^受付[:：]\s*(?:AM)?(OPEN|\d{1,2}:\d{2})~(\d{1,2}:\d{2})\s*(.*)$/;

function parseAsakaraOther(raw) {
  const m = ASAKARA_OTHER.exec(norm(raw).replace(/[〜～]/g, '~'));
  if (!m) return null;
  const window = parseWindow(`${m[1]}~${m[2]}`);
  if (!window) return null;
  return { kind: 'free', name: clip(`朝の料金 ${m[3]}`.trim()), window, unpriced: true, drink: UNKNOWN_DRINK() };
}

function parseAsakara(raw) {
  const text = norm(raw).replace(/[〜～]/g, '~');
  const m = ASAKARA.exec(text);
  if (!m) return null;
  const parseClock = (value) => { const [h, mi] = value.split(':').map(Number); return h * 60 + mi; };
  const end = parseClock(m[2]);
  const from = m[1] === 'OPEN' ? 'OPEN' : minutesToClock(parseClock(m[1]));
  if (typeof from === 'string' && from !== 'OPEN' && parseClock(from) >= end) return null;
  if (end + 180 > 2880) return null;
  return {
    kind: 'pack', name: '朝カラ（3時間）', minutes: 180,
    window: { from, to: minutesToClock(end + 180) }, last_entry: minutesToClock(end), drink: asakaraDrink(m[3]),
  };
}

// 学生グループ限定のフリータイム。「OPEN～20:00（受付18:00まで） ドリンクバー込」「受付：18:00～CLOSE ドリンクバー込み」
// 「受付：」で始まる範囲は受付の範囲（CONV2-05）: 窓は受付の始まり～閉店、受付の終わり（「翌4:00」）は last_entry。
// 括弧の中の日の例外（「(9日は23:00～COSE)」）は、その日だけ窓が違う。日付の条件を表せないので qualifier（条件付き。見積りに使わない）
// 返す値: ident（窓・最終受付・飲み物・qualifier?）か null
const STUDENT_ONLY = /^(受付[:：]\s*)?(OPEN|\d{1,2}:\d{2})\s*~\s*(CLOSE|翌?\d{1,2}:\d{2})\s*(?:\(受付(\d{1,2}:\d{2})まで\))?\s*(.*)$/;
export function parseStudentOnly(raw) {
  const m = STUDENT_ONLY.exec(norm(raw).replace(/[〜～]/g, '~').replace(/COSE/g, 'CLOSE'));
  if (!m) return null;
  const entryRange = Boolean(m[1]);
  if (entryRange && m[4]) return null; // 受付の範囲と「（受付…まで）」の両方: どちらが受付の終わりか決まらない
  const window = parseWindow(`${m[2]}~${entryRange ? 'CLOSE' : m[3]}`);
  if (!window) return null;
  const ident = { kind: 'free', name: '学生グループ限定フリータイム', window };
  const lastEntry = entryRange ? (m[3] === 'CLOSE' ? null : m[3]) : m[4];
  if (lastEntry) {
    const entry = parseLastEntry(lastEntry, window);
    ident.last_entry = entry === undefined || entry === null ? '?' : entry;
  }
  const exceptions = m[5].match(/\([^()]*\)/g);
  if (exceptions) ident.qualifier = clip(exceptions.join(' ').replace(/~/g, '～'));
  const rest = m[5].replace(/\([^()]*\)/g, '').replace(/\s+/g, '');
  ident.drink = /^ドリンクバー(?:込み?|付き?)$/.test(rest) ? { drink_bar: true } : UNKNOWN_DRINK();
  return ident;
}

// 時間帯の書かれていない学生限定フリータイム（「中学生・高校生限定 室料600円 (ソフトクリーム付ドリンクバー+590円)」
// 「大学生・専門学生限定 1400円 (ドリンクバー込み)」「中学生・高校生グループ限定 室料1,000円 ソフトクリーム付きドリンクバー無料」）。
// 返す値: {target, drink} か null（この形でなければ、今までどおり読めない文として notes に書く）。
// 飲み物は「ドリンクバー込み・無料」だけ込み。「ドリンクバー+590円」は注文が要るか決まらないので不明
const STUDENT_ONLY_PLAIN = /^(中学生・高校生|大学生・専門学生)(?:グループ)?限定\s*(?:室料)?\s*\d[\d,]*円\s*(.*)$/;
export function parseStudentOnlyPlain(raw) {
  const m = STUDENT_ONLY_PLAIN.exec(norm(raw));
  if (!m) return null;
  const rest = m[2].replace(/^\((.*)\)$/, '$1').replace(/\s+/g, '');
  const included = /^(?:ソフトクリーム付き?)?ドリンクバー(?:込み?|無料)$/.test(rest);
  return { target: m[1], drink: included ? { drink_bar: true } : UNKNOWN_DRINK() };
}

// ---------------------------------------------------------------- 飲み物の条件・注記

// 注文の義務（SPEC.md 5.9。公式 JSON の drink_type と drink_type_text）。返す値: 義務 {code, text}、null（義務なし）、
// {note}（義務なし。任意の追加の案内を店の notes に書く）。飲み物の注文の義務は one_drink・one_order・unknown で書き、other にしない（ENG-01）。
// - 「1ドリンクオーダー」は one_order、ほかの 1 ドリンク制は one_drink。
// - 「ドリンクバー無料」（追加の文が無いか「ソフトクリーム付ドリンクバー」）は義務なし。
// - 「ドリンクバー無料・ソフトクリーム有料」（追加の文が「ソフトクリーム食べ放題＋100円」）: ドリンクバーは込みで、ソフトクリームは
//   頼まなくてよい追加（drink_bar は true）。飲み物の義務ではないので order_requirements に入れず、文は店の notes に書く。
// - 「ドリンクバー無料」なのに追加の文に「ドリンクバー＋590円」「学生会員はドリンクバー無料」がある（区分で違う・食い違う）、知らない書き方、
//   飲み物の条件が無いもの: 注文が要るか・最低額が公式から決まらないので unknown（文は残す）
function drinkRequirement(plan, key) {
  const drink = plan[`${key}_drink`]?.[0];
  const type = norm(drink?.drink_type);
  const extra = norm(drink?.drink_type_text);
  if (!drink || (!type && !extra)) return { code: 'unknown', text: '飲み物の条件は公式の料金表で確認' };
  const text = clip(extra ? `${type}${type ? '（' : ''}${extra}${type ? '）' : ''}` : type);
  if (/1ドリンク|1オーダー|ワンオーダー|ワンドリンク/.test(type)) return { code: /オーダー/.test(type) ? 'one_order' : 'one_drink', text };
  if (/ドリンクバー無料/.test(type) && (!extra || /^ソフトクリーム付き?ドリンクバー$/.test(extra))) return null;
  if (/^ドリンクバー無料・ソフトクリーム有料$/.test(type.replace(/\s+/g, ''))
      && (!extra || /^ソフトクリーム(?:食べ放題)?\+\d+円$/.test(extra.replace(/\s+/g, '')))) return { note: text };
  return { code: 'unknown', text };
}

// ソフトドリンクの飲み放題が金額に込みか（jankara/docs/report/07-drink-display.md §5。公式 JSON の drink_type と drink_type_text）。
// 「ドリンクバー無料」は true、1 ドリンク制は false。区分によって違う（「学生会員はドリンクバー無料」）・ドリンクバー無料と言いながら
// ドリンクバーに追加料金が書いてある・飲み物の条件が無いものは "?"
export function drinkBarOf(plan, key) {
  const drink = plan[`${key}_drink`]?.[0];
  const type = norm(drink?.drink_type).replace(/\s+/g, '');
  const extra = norm(drink?.drink_type_text).replace(/\s+/g, '');
  if (!drink || (!type && !extra)) return '?';
  if (/1ドリンク|1オーダー|ワンオーダー|ワンドリンク/.test(type)) return /学生.*無料/.test(extra) ? '?' : false;
  if (/ドリンクバー無料/.test(type)) return /ドリンクバー\+\d|学生.*無料/.test(extra) ? '?' : true;
  return '?';
}

const noteLines = (...values) => {
  const lines = [];
  for (const value of values) {
    for (const raw of String(value ?? '').split('\n')) {
      const line = norm(raw).replace(/^[・･]\s*/, '');
      if (line && !lines.includes(line)) lines.push(line);
    }
  }
  return lines;
};

// 注記（*_annotation_note）の文字列
function annotationTexts(plan) {
  const found = [];
  const visit = (value, key) => {
    if (typeof value === 'string') {
      if (key.endsWith('annotation_note')) found.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => visit(item, key));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(plan, '');
  return found;
}

function allStrings(value, found = []) {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) value.forEach((item) => allStrings(item, found));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => allStrings(item, found));
  return found;
}

// ---------------------------------------------------------------- 1 項目（1 つの label_name）の表

const WEEKEND_NOON = ['sat', 'sun', 'hol'];
const WEEKEND_NIGHT = ['fri', 'sat', 'sun', 'hol', 'pre_hol'];
const WEEKDAY_NOON = ['mon', 'tue', 'wed', 'thu', 'fri', 'pre_hol'];
const WEEKDAY_NIGHT = ['mon', 'tue', 'wed', 'thu'];

const groupOf = (plan, prefix, key, side) => {
  const value = plan[`${prefix}${key}_${side}`]?.[0];
  return value && typeof value === 'object' ? value : {};
};

const DATA_FIELDS = [...SLOT_FIELDS, ...freeFields(1), ...freeFields(2), 'freetime1_title', 'freetime2_title', 'asakara_text', 'asakara_tax'];
const hasData = (group) => DATA_FIELDS.some((field) => norm(group?.[field]) !== '');
const comparable = (group) => canonicalJson(DATA_FIELDS.map((field) => {
  const cell = readCell(group?.[field]);
  return cell.state === 'num' ? cell.n : norm(group?.[field]);
}));

// 昼の specs のうち、3 時間＋ドリンクの形でない朝の料金の文がある spec の番号と、受付の終わりのいちばん遅い時刻。
// 無ければ null。end が切り替え時刻より前でなければ、昼の時間帯全体を朝の扱いにする（end: null）
function morningLayout(specs, clock) {
  const indexes = new Set();
  let end = null;
  specs.forEach((spec, i) => {
    const text = norm(spec.g.asakara_text);
    if (!text || parseAsakara(text)) return;
    const ident = parseAsakaraOther(text);
    if (!ident) return;
    indexes.add(i);
    const to = ident.window.to;
    if (end === null || clockToMinutes(to) > clockToMinutes(end)) end = to;
  });
  if (!indexes.size) return null;
  return { indexes, end: clockToMinutes(end) < clockToMinutes(clock) ? end : null };
}

// 昼・夜ごとの「行の作り方」。{specs: {noon: [{label, days, g}], night: [...]}, weekendIgnored}。
// 曜日タブ（day_of_week_select が true）が無い項目は平日側だけ（公式の pricelist.js と同じ）。weekendIgnored は、そのとき
// 週末側に平日側と違う金額が残っていたか（使わない。report に数える）
function specsOf(plan, prefix) {
  if (plan.day_of_week_select === true) {
    return {
      specs: {
        noon: [
          { label: '土日祝', days: WEEKEND_NOON, g: groupOf(plan, prefix, 'noon', 'weekend') },
          { label: '月火水木金祝前', days: WEEKDAY_NOON, g: groupOf(plan, prefix, 'noon', 'weekday') },
        ],
        night: [
          { label: '金土日祝祝前', days: WEEKEND_NIGHT, g: groupOf(plan, prefix, 'night', 'weekend') },
          { label: '月火水木', days: WEEKDAY_NIGHT, g: groupOf(plan, prefix, 'night', 'weekday') },
        ],
      },
      weekendIgnored: false,
    };
  }
  const specs = {};
  let weekendIgnored = false;
  for (const { key } of DAYPARTS) {
    const wk = groupOf(plan, prefix, key, 'weekday');
    const we = groupOf(plan, prefix, key, 'weekend');
    if (hasData(we) && comparable(we) !== comparable(wk)) weekendIgnored = true;
    specs[key] = [{ label: '全日', days: WEEK, g: wk }];
  }
  return { specs, weekendIgnored };
}

// プランの行（specs ごと）を作る。cellsFor(spec) が null なら提供なし
const rowsFor = (specs, cellsFor) => specs.map((spec) => {
  const cells = cellsFor(spec);
  return { label: spec.label, days: spec.days, prices: cells ?? Array(CUSTOMERS.length).fill(null) };
});

function withOptional(plan, extra) {
  for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== null) plan[key] = value;
  return plan;
}

// 昼または夜 1 つ分のプラン。持たなかったものは tally に数え、notes（店の notes になる）に書く。
// morning: morningLayout の結果（昼だけ）。あれば 30 分の昼の時間帯を朝（OPEN～受付の終わり）とその後に分ける。
// clock: 昼夜の切り替え時刻（時間帯の書かれていない学生限定フリータイムの窓に使う）
function plansForDaypart(plan, prefix, dp, specs, tally, notes, morning, clock) {
  const drink = drinkRequirement(plan, dp.key);
  const drinkExtra = { order_requirements: drink?.code ? [drink] : undefined, drink_bar: drinkBarOf(plan, dp.key) };
  const out = [];
  const note = (text) => { if (!notes.includes(text)) notes.push(text); };
  if (drink?.note) note(clip(`${dp.name}の飲み物: ${drink.note}`, 500));
  const slot = (band, rows) => withOptional({ kind: 'unit', name: '30分', category: 'slot', band, unit: 30, group: dp.name, rows }, drinkExtra);
  if (dp.key === 'noon' && morning) {
    // 朝の時間帯の 30 分は、朝の料金の文がある曜日の行だけ "?"（昼の金額を当てない）
    const morningRows = rowsFor(specs, (spec) => {
      const cells = cellsOf(spec.g, SLOT_FIELDS);
      return morning.indexes.has(specs.indexOf(spec)) ? cells.map(() => '?') : cells;
    });
    out.push(slot(0, morningRows));
    if (morning.end !== null) out.push(slot(1, rowsFor(specs, (spec) => cellsOf(spec.g, SLOT_FIELDS))));
    note('朝の料金（30分の料金など）は公式の書き方を読み取れないため、朝の時間帯の30分料金を表示していません');
  } else {
    const band = dp.key === 'noon' ? 0 : morning ? (morning.end !== null ? 2 : 1) : 1;
    out.push(slot(band, rowsFor(specs, (spec) => cellsOf(spec.g, SLOT_FIELDS))));
  }

  // フリータイム・3 時間パック（freetime1・freetime2）
  const entries = new Map(); // 識別 → {ident, perSpec: [cells|null]}
  // 題名の無い側の金額に使う題名。この項目の平日側・週末側の同じ番号の題名から探す
  const otherIdents = (idx) => ['weekday', 'weekend'].flatMap((side) => {
    const title = norm(groupOf(plan, prefix, dp.key, side)[`freetime${idx}_title`]);
    if (!title) return [];
    const parsed = parseTitle(title);
    return parsed.ident ? [parsed.ident] : [];
  });
  specs.forEach((spec, specIndex) => {
    const usedHere = new Set();
    for (const idx of [1, 2]) {
      const title = norm(spec.g[`freetime${idx}_title`]);
      const fields = freeFields(idx);
      const blank = isBlank(spec.g, fields);
      if (!title && blank) continue;
      let ident;
      let cells = cellsOf(spec.g, fields);
      if (title) {
        const parsed = parseTitle(title);
        if (!parsed.ident) {
          tally.freeUnreadable.push(`${dp.name}/${title}`);
          note(clip(`${dp.name}の「${title}」は公式の題名を読み取れないため、表に入れていません`, 500));
          continue;
        }
        ident = parsed.ident;
      } else {
        // 題名が無いのに金額がある（公式の入力の欠け）。同じ番号の題名が他の側にあればそのプランの "?"、無ければ持たない
        const candidates = otherIdents(idx);
        const keys = new Set(candidates.map((item) => canonicalJson(item)));
        if (keys.size !== 1) {
          tally.freeOrphan += 1;
          note(`${dp.name}に題名の無いフリータイムの金額があり、どのプランか決められないため、表に入れていません`);
          continue;
        }
        ident = candidates[0];
        cells = Array(CUSTOMERS.length).fill('?');
      }
      const key = canonicalJson(ident);
      if (usedHere.has(key)) {
        tally.freeDuplicate += 1;
        continue;
      }
      usedHere.add(key);
      if (!entries.has(key)) entries.set(key, { ident, perSpec: specs.map(() => null) });
      entries.get(key).perSpec[specIndex] = cells;
    }
  });
  for (const { ident, perSpec } of entries.values()) {
    const rows = specs.map((spec, i) => ({ label: spec.label, days: spec.days, prices: perSpec[i] ?? Array(CUSTOMERS.length).fill(null) }));
    out.push(freePlan(ident, rows, dp, drinkExtra));
  }

  // 朝カラ（noon の group だけ。3 時間＋ドリンクの形のものだけ）
  if (dp.key === 'noon') {
    const asakara = new Map();
    specs.forEach((spec, specIndex) => {
      const text = norm(spec.g.asakara_text);
      if (!text) return;
      let ident = parseAsakara(text);
      if (!ident) {
        ident = parseAsakaraOther(text);
        tally.asakaraUnread.push(text);
        if (!ident) return;
      }
      const price = readCell(spec.g.asakara_tax);
      // 公式の注記「会員以外のお客様は＋500円が加算されます」を 一般 の金額にする（学生会員・会員は会員の金額）。
      // 注記の形が違えば一般は不明
      const surcharge = /会員以外のお客様は[+＋](\d+)円が加算されます/.exec(norm(spec.g.asakara_annotation_note));
      const cells = price.state === 'num' && !ident.unpriced
        ? [price.n, price.n, surcharge ? price.n + Number(surcharge[1]) : '?']
        : Array(CUSTOMERS.length).fill('?');
      const key = canonicalJson(ident);
      if (!asakara.has(key)) asakara.set(key, { ident, perSpec: specs.map(() => null) });
      asakara.get(key).perSpec[specIndex] = cells;
    });
    for (const { ident, perSpec } of asakara.values()) {
      const rows = specs.map((spec, i) => ({ label: spec.label, days: spec.days, prices: perSpec[i] ?? Array(CUSTOMERS.length).fill(null) }));
      out.push(freePlan(ident, rows, dp, ident.drink ?? UNKNOWN_DRINK()));
    }
  }

  // 学生グループ限定のフリータイム: 学生会員の列だけ "?"（会員・一般は null）
  const studentOnly = new Map();
  specs.forEach((spec, specIndex) => {
    for (const field of STUDENT_ONLY_TEXT) {
      const text = norm(spec.g[field]);
      if (!text) continue;
      let ident = parseStudentOnly(text);
      if (!ident) {
        // 時間帯の書かれていない形: 載っている欄（昼・夜）の時間帯のプラン
        const plain = parseStudentOnlyPlain(text);
        if (plain) {
          ident = {
            kind: 'free', name: `学生グループ限定フリータイム（${plain.target}）`,
            window: dp.key === 'noon' ? { from: 'OPEN', to: clock } : { from: clock, to: 'CLOSE' }, drink: plain.drink,
          };
          tally.studentOnlyPlain += 1;
          note('時間帯の書かれていない学生限定フリータイムは、公式の料金表で載っている昼・夜の時間帯のプランとして、金額を表示していません');
        }
      }
      if (!ident) {
        note(clip(`${dp.name}の学生グループ限定のフリータイム「${text}」は公式の書き方を読み取れないため、表に入れていません`, 500));
        continue;
      }
      const key = canonicalJson(ident);
      if (!studentOnly.has(key)) studentOnly.set(key, { ident, perSpec: specs.map(() => null) });
      studentOnly.get(key).perSpec[specIndex] = CUSTOMERS.map((customer) => (customer === '学生会員' ? '?' : null));
    }
  });
  for (const { ident, perSpec } of studentOnly.values()) {
    const rows = specs.map((spec, i) => ({ label: spec.label, days: spec.days, prices: perSpec[i] ?? Array(CUSTOMERS.length).fill(null) }));
    out.push(freePlan(ident, rows, dp, ident.drink));
  }
  if (studentOnly.size) {
    note('学生グループ限定のフリータイム（学生以外の方がご一緒の場合は対象外）は、条件を確かめられないため金額を表示していません');
  }
  if (specs.some((spec) => FTFD_FIELDS.some((field) => norm(spec.g[field]) !== ''))) {
    note('飲み放題付きフリータイムは、公式の料金表に時間帯が書かれていないため、表に入れていません');
  }
  return out;
}

function freePlan(ident, rows, dp, drinkExtra) {
  const pack = ident.kind === 'pack';
  let prices = rows;
  // パックは「受付の終わり＋時間 = 窓の終わり」でなければ、窓で切る数え方と合わない。金額を出さない
  if (pack && ident.last_entry && ident.last_entry !== '?') {
    const [lh, lm] = ident.last_entry.split(':').map(Number);
    const [wh, wm] = (ident.window.to === 'CLOSE' ? '99:00' : ident.window.to).split(':').map(Number);
    if (lh * 60 + lm + ident.minutes !== wh * 60 + wm) {
      prices = rows.map((row) => ({ ...row, prices: row.prices.map((cell) => (cell === null ? null : '?')) }));
    }
  }
  const plan = {
    kind: ident.kind, name: ident.name, category: pack ? 'pack' : categoryOf(ident.name, 'free'),
    window: ident.window, group: dp.name, rows: prices,
  };
  if (pack) plan.minutes = ident.minutes;
  if (ident.last_entry !== undefined) plan.last_entry = ident.last_entry;
  if (ident.qualifier) plan.conditions = [{ code: 'other', text: ident.qualifier }];
  return withOptional(plan, drinkExtra);
}

// 切り替え時刻（昼は開店から、夜は閉店まで。v2 と同じく 15:00〜21:30 だけ読む）
function switchingClock(plan) {
  if (plan.switching_noon !== 'OPEN' || plan.switching_night !== 'CLOSE') return null;
  const m = typeof plan.switching_time === 'string' ? /^(\d{2}):(00|30)(?::00)?$/.exec(plan.switching_time) : null;
  if (!m || Number(m[1]) < 15 || Number(m[1]) > 21) return null;
  return `${m[1]}:${m[2]}`;
}

// 1 項目 × 通常か 1 名様 → 表の配列（今は 1 つ）。作れなければ null
function tablesFor(plan, prefix, tally) {
  const clock = switchingClock(plan);
  if (!clock) return null;
  const { specs, weekendIgnored } = specsOf(plan, prefix);
  const notes = noteLines(plan[`${prefix}all_annotation_note`], plan[`${prefix}price_under_annotation_note`]);
  const morning = morningLayout(specs.noon, clock);
  const planNotes = tally.notes; // 表を作れなかったプランの注記は店の notes にまとめる（表ごとに繰り返さない）
  const plans = DAYPARTS.flatMap((dp) => plansForDaypart(plan, prefix, dp, specs[dp.key], tally, planNotes, morning, clock));
  const slotCells = plans.filter((item) => item.kind === 'unit').flatMap((item) => item.rows.flatMap((row) => row.prices));
  if (!hasNumber(slotCells)) return null; // 30 分の金額が 1 つも読めない項目は使わない
  const bands = morning && morning.end !== null
    ? [{ from: 'OPEN', to: morning.end }, { from: morning.end, to: clock }, { from: clock, to: 'CLOSE' }]
    : [{ from: 'OPEN', to: clock }, { from: clock, to: 'CLOSE' }];
  const table = { customers: CUSTOMERS, bands, plans };
  // 32 件で黙って切らない。多すぎる店は lib の検査（writeLines）でその店だけ conversion_error になる
  if (notes.length) table.notes = notes.map((line) => clip(line, 2000));
  if (weekendIgnored) tally.weekendIgnoredItems += 1;
  return [table];
}

// 店のどの表にもある注記の行を、表から外して店の notes に回す。{tables, common}。
// 外すと 2 つの表が同じになる（行の順だけ違った）ときは外さない（表の番号を変えないため）
function hoistCommonNotes(tables) {
  const common = (tables[0]?.notes ?? []).filter((line) => tables.every((table) => (table.notes ?? []).includes(line)));
  if (!common.length) return { tables, common: [] };
  const stripped = tables.map((table) => {
    const { notes, ...rest } = table;
    const left = notes.filter((line) => !common.includes(line));
    return left.length ? { ...rest, notes: left } : rest;
  });
  if (new Set(stripped.map((table) => canonicalJson(table))).size !== stripped.length) return { tables, common: [] };
  return { tables: stripped, common };
}

// ---------------------------------------------------------------- 1 店

const unknownRow = (id, reason, detail) => ({ id, status: 'unknown', reason, ...(detail ? { detail: clip(detail) } : {}) });

function officialDay(text) {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(norm(text));
  if (!m) return null;
  const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return isDate(date) ? date : null;
}

// end_date_time → 最後の営業日。公式の値は最後の営業日の翌日の閉店時刻（「11月30日～12月1日」が 2026-12-02 5:00）なので、
// 12 時より前の時刻なら前日にする。時刻が無ければその日
export function officialLastDay(text) {
  const day = officialDay(text);
  if (day === null) return null;
  const m = /^\S+\s+(\d{1,2}):(\d{2})/.exec(norm(text));
  return m && Number(m[1]) < 12 ? addDays(day, -1) : day;
}

const newTally = () => ({
  freeUnreadable: [], freeOrphan: 0, freeDuplicate: 0, asakaraUnread: [], weekendIgnoredItems: 0, studentOnlyPlain: 0,
  ftfd: false, studentOnly: false, notes: [],
});

const FTFD_FIELDS = ['ftfd_premium', 'ftfd_casual', 'ftfd_soft', 'ftfd_light'];
const STUDENT_ONLY_TEXT = ['student_only_freetime1_text', 'student_only_freetime2_text'];
const STUDENT_ONLY_FIELDS = STUDENT_ONLY_TEXT;

// 持たない料金（飲み放題付きフリー）・金額を "?" にした学生限定フリーが、使う項目にあるか（report に数える）
function noteUnrepresented(plan, tally) {
  for (const prefix of ['', 'solo_']) {
    for (const { key } of DAYPARTS) {
      for (const side of ['weekday', 'weekend']) {
        const group = groupOf(plan, prefix, key, side);
        if (FTFD_FIELDS.some((field) => norm(group[field]) !== '')) tally.ftfd = true;
        if (STUDENT_ONLY_FIELDS.some((field) => norm(group[field]) !== '')) tally.studentOnly = true;
      }
    }
  }
}

/**
 * 1 店を v3 の行にする。{row, tally, items}。
 * ref は公式を読んだ日（日本時間 YYYY-MM-DD。label の年・「本日」・period_no_table の基準）。出力は ref と元データだけで決まる。
 * today（変換する日）は ref が無いときの代わりにだけ使う。
 */
export function convertShop(id, shop, { today, ref } = {}) {
  const refDate = isDate(ref) ? ref : today;
  if (!isDate(refDate)) throw new TypeError('ref（公式を読んだ日）か today は YYYY-MM-DD で渡します');
  const tally = newTally();
  const result = (row) => ({ row, tally, items: 0 });
  if (!shop || shop.no_price) return result(unknownRow(id, 'not_collected', shop?.no_price || '公式の料金 JSON が無い'));
  const plans = shop.price_plan;
  if (!Array.isArray(plans) || !plans.length) return result(unknownRow(id, 'not_collected', 'price_plan が空'));

  // 税込の確認（v2 と同じ）。1 項目でも税抜の文字があれば店ごと不明
  for (const plan of plans) {
    if (allStrings(plan).some((text) => TAX_EXCLUDED.test(norm(text)))) return result(unknownRow(id, 'tax_excluded', '税抜の料金が含まれる'));
    const soloNote = norm(plan.solo_all_annotation_note);
    if (!norm(plan.all_annotation_note).includes('税込') || (soloNote && !soloNote.includes('税込'))) {
      return result(unknownRow(id, 'notice_unclear', '税込と書かれていない'));
    }
    // 注記に期間の告知があれば、その期間が表のどこかは注記から決められない
    for (const text of annotationTexts(plan)) {
      for (const line of norm(String(text).replace(/\n/g, ' ')).split(/。/)) {
        if (NOTICE.test(line) || DATED.test(line)) return result(unknownRow(id, 'notice_unclear', `注記に期間の告知: ${line.slice(0, 60)}`));
      }
    }
  }

  const items = [];
  for (const plan of plans) {
    const parsed = parseLabel(plan.label_name, refDate);
    if (!parsed) return result(unknownRow(id, 'period_undatable', `label_name を読めない: ${norm(plan.label_name)}`));
    items.push({ plan, label: clip(String(plan.label_name ?? '').replace(/\s+/g, ' ').trim()), parsed });
  }

  const regularItems = items.filter((item) => item.parsed.regular);
  if (regularItems.length && items.length > 1) return result(unknownRow(id, 'period_undatable', '通常料金と日付つきの項目が混ざっている'));

  const tables = [];
  const refs = { regular: [], solo: [] };
  const labels = [];
  const kept = [];
  let soloUsable = false;
  const keep = (item, ranges) => {
    const regularTables = tablesFor(item.plan, '', tally);
    const soloTables = tablesFor(item.plan, 'solo_', tally);
    const refOf = (list) => {
      if (!list) return '?';
      const numbers = list.map((table) => { tables.push(table); return tables.length - 1; });
      return numbers.length === 1 ? numbers[0] : numbers;
    };
    noteUnrepresented(item.plan, tally);
    kept.push({ item, ranges, regular: refOf(regularTables), solo: refOf(soloTables) });
    if (soloTables) soloUsable = true;
    labels.push(item.label);
  };

  let regular = null; // 通常料金 1 項目の店: {from, to, label}（公式の始まりの日・最後の営業日。無ければ null）
  if (regularItems.length) {
    const item = regularItems[0];
    keep(item, []);
    regular = { from: officialDay(item.plan.start_date_time), to: officialLastDay(item.plan.end_date_time), label: item.label };
  } else {
    let current = false; // 読んだ日の前日より後に使える項目があるか
    for (const item of items) {
      const ranges = [];
      const lastDay = officialLastDay(item.plan.end_date_time); // 公式の終わり（あれば、それより後には使わない）
      for (const range of item.parsed.ranges) {
        let { from, to } = range;
        if (lastDay !== null && (to === null || to > lastDay)) to = lastDay;
        // 終わった項目も捨てない（変換する日で本体を変えない）。読んだ日の前日（前夜の続き）以降に使えるかだけ見る
        if (to === null || to >= addDays(refDate, -1)) current = true;
        const fromToday = from === 'TODAY';
        if (fromToday) {
          // 本日 = 公式を読んだ日（refDate）。変換する日に依らない。期間の最初なら始まりなしにする（calendarPart）
          from = to !== null && to < refDate ? to : refDate;
        }
        if (to !== null && from > to) continue;
        ranges.push({ from, to, ...(fromToday ? { fromToday: true } : {}) });
      }
      if (ranges.length) keep(item, ranges);
    }
    if (!kept.length || !current) return result(unknownRow(id, 'period_no_table', 'カレンダーに公式を読んだ日以降の料金が無い'));
  }

  if (!tables.length) return result(unknownRow(id, 'unreadable', '昼夜の切り替え・30 分の金額を読めない'));

  const { tables: unique, index } = dedupeTables(tables);
  if (unique.length > MAX_TABLES) return result(unknownRow(id, 'conversion_error', `表が ${unique.length} 個になる`));
  const remap = (ref0) => (ref0 === '?' ? '?' : Array.isArray(ref0) ? [...new Set(ref0.map((n) => index[n]))] : index[ref0]);
  const simplify = (ref0) => (Array.isArray(ref0) && ref0.length === 1 ? ref0[0] : ref0);

  const schedule = {};
  for (const part of ['regular', 'solo']) {
    if (part === 'solo' && !soloUsable) continue;
    const partRefs = kept.map((entry) => ({ ...entry, ref: simplify(remap(entry[part])) }));
    if (regular) {
      const ref0 = partRefs[0].ref;
      // 公式の始まりより前は不明の期間（変換する日で base と期間を切り替えない）
      const periods = regular.from === null ? [] : [{
        from: null, to: addDays(regular.from, -1), table: '?', label: '公式の通常料金が始まる前', reason: 'period_unknown',
      }];
      if (regular.to === null && !Array.isArray(ref0)) {
        schedule[part] = { base: ref0, periods };
        continue;
      }
      // 終わりがある項目は期間にする（表が配列なら base に置けないので同じく期間。今の tablesFor は表を 1 つだけ返す）
      periods.push({
        from: regular.from, to: regular.to, table: ref0, label: regular.label, ...(ref0 === '?' ? { reason: 'period_unknown' } : {}),
      });
      schedule[part] = { base: '?', periods };
      continue;
    }
    schedule[part] = calendarPart(partRefs);
  }

  // どの期間からも指されない表（重なった日の表が不明になったときなど）は外して、番号を詰める
  const used = new Set();
  for (const part of Object.values(schedule)) {
    for (const ref0 of [part.base, ...part.periods.map((period) => period.table)]) {
      if (ref0 !== '?') for (const n of [].concat(ref0)) used.add(n);
    }
  }
  const renumber = new Map([...used].sort((a, b) => a - b).map((n, i) => [n, i]));
  const mapRef = (ref0) => (ref0 === '?' ? '?' : Array.isArray(ref0) ? ref0.map((n) => renumber.get(n)) : renumber.get(ref0));
  for (const part of Object.values(schedule)) {
    part.base = mapRef(part.base);
    for (const period of part.periods) period.table = mapRef(period.table);
  }
  const { tables: finalTables, common } = hoistCommonNotes(unique.filter((_, n) => used.has(n)));
  const row = { id, status: 'priced', tables: finalTables, schedule };
  const shopNotes = [...common, ...tally.notes.filter((line) => !common.includes(line))];
  if (shopNotes.length) row.notes = shopNotes; // 32 件で切らない（上と同じ）
  return { row, tally, items: kept.length };
}

// 日付の対応 → periods。項目ごとの {ranges, ref, item.label}
function calendarPart(entries) {
  const byDay = new Map(); // 日付 → [{ref, label}]
  const opens = [];
  let last = null;
  const addDay = (date, entry) => {
    if (!byDay.has(date)) byDay.set(date, []);
    byDay.get(date).push(entry);
    if (last === null || date > last) last = date;
  };
  for (const entry of entries) {
    for (const range of entry.ranges) {
      if (range.to === null) opens.push({ from: range.from, entry });
      else for (let n = dayNumber(range.from); n <= dayNumber(range.to); n += 1) addDay(fromDayNumber(n), entry);
    }
  }
  for (const open of opens) if (last === null || open.from > last) last = open.from;
  for (const open of opens) {
    for (let n = dayNumber(open.from); n <= dayNumber(last); n += 1) addDay(fromDayNumber(n), open.entry);
  }
  const merged = (list) => {
    const tablesSeen = [];
    let unknown = false;
    for (const { ref } of list) {
      if (ref === '?') unknown = true;
      else for (const n of [].concat(ref)) if (!tablesSeen.includes(n)) tablesSeen.push(n);
    }
    if (unknown || tablesSeen.length > 4) return '?';
    tablesSeen.sort((a, b) => a - b);
    return tablesSeen.length === 1 ? tablesSeen[0] : tablesSeen;
  };
  const days = [...byDay.entries()].map(([date, list]) => {
    const table = merged(list);
    const label = clip([...new Set(list.map((entry) => entry.item.label))].join('／'));
    return { date, table, label, ...(table === '?' ? { reason: 'period_unknown' } : {}) };
  });
  const periods = periodsFromDays(days);
  // 「本日～」の項目が最初の期間なら、始まりなし（読んだ日より前の日の見積りは出さないので、変換する日に依らない形にする）
  const todayStarts = new Set(entries.flatMap((entry) => entry.ranges.filter((range) => range.fromToday).map((range) => range.from)));
  if (periods.length && todayStarts.has(periods[0].from)) periods[0].from = null;
  // カレンダーの最後の日より後
  const openEntries = opens.map((open) => open.entry);
  if (openEntries.length) {
    const table = merged(openEntries);
    const label = clip([...new Set(openEntries.map((entry) => entry.item.label))].join('／'));
    const tail = periods.at(-1);
    const sameAsTail = tail && tail.to === last && canonicalJson(tail.table) === canonicalJson(table) && tail.label === label;
    if (sameAsTail) tail.to = null;
    else periods.push({ from: addDays(last, 1), to: null, table, label, ...(table === '?' ? { reason: 'period_unknown' } : {}) });
  } else if (last !== null) {
    periods.push({ from: addDays(last, 1), to: null, table: '?', label: '公式の料金カレンダーの外', reason: 'calendar_end' });
  }
  return { base: '?', periods };
}

// ---------------------------------------------------------------- 全店

export function todayJst(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * source（{shops: {id: 店の記録}}）→ {rows, report}。chainIds はチェーンの全店の id（source に無い店は not_collected の行にする）
 */
export function convertCotedazur(source, { today = process.env.CONVERT_TODAY || todayJst(), chainIds = [] } = {}) {
  if (!source || typeof source.shops !== 'object' || Array.isArray(source.shops)) throw new TypeError('source.shops がありません');
  const rows = [];
  const report = {
    today, shops: 0, priced: 0, unknown: {}, periods: 0, tables: 0, items: 0, weekendIgnoredItems: 0, studentOnlyPlain: 0,
    skipped: { freeUnreadable: 0, freeOrphan: 0, freeDuplicate: 0, asakaraUnread: 0 },
    notRepresented: { ftfdShops: 0, studentOnlyShops: 0, asakaraUnreadShops: 0 },
    unreadableTitles: {}, unreadableAsakara: {}, perShop: {},
  };
  const ids = [...new Set([...Object.keys(source.shops), ...chainIds])];
  for (const id of ids) {
    const shop = source.shops[id];
    report.shops += 1;
    if (shop === undefined) {
      rows.push(unknownRow(id, 'not_collected', 'source に無い'));
      report.unknown.not_collected = (report.unknown.not_collected ?? 0) + 1;
      continue;
    }
    // 公式を読んだ日: 店の checked_at、無ければ元データの updated_at（どちらも UNIX 秒）。どちらも無ければ convertShop が today を使う
    const seconds = Number.isInteger(shop?.checked_at) ? shop.checked_at : Number.isInteger(source.updated_at) ? source.updated_at : null;
    const ref = seconds === null ? undefined : jstDate(seconds);
    let converted;
    try {
      converted = convertShop(id, shop, { today, ref });
      // 開店・閉店の時刻が公式から言えない時間を "?" にする（cotedazur/hours.mjs の冒頭）
      if (converted.row.status === 'priced') converted.row = guardHours(converted.row, shop.price_plan);
      const errors = converted.row.status === 'priced' ? validateRow(converted.row, { name: 'cotedazur', idType: 'str' }) : [];
      if (errors.length) converted = { row: unknownRow(id, 'conversion_error', `${errors.length} 件: ${errors[0]}`), tally: newTally(), items: 0 };
    } catch (error) {
      converted = { row: unknownRow(id, 'conversion_error', `例外: ${error?.message ?? error}`), tally: newTally(), items: 0 };
    }
    const { row, tally, items } = converted;
    rows.push(row);
    if (row.status === 'unknown') {
      report.unknown[row.reason] = (report.unknown[row.reason] ?? 0) + 1;
      continue;
    }
    report.priced += 1;
    report.items += items;
    report.tables += row.tables.length;
    report.periods += row.schedule.regular.periods.length;
    report.weekendIgnoredItems += tally.weekendIgnoredItems;
    report.studentOnlyPlain += tally.studentOnlyPlain;
    report.skipped.freeUnreadable += tally.freeUnreadable.length;
    report.skipped.freeOrphan += tally.freeOrphan;
    report.skipped.freeDuplicate += tally.freeDuplicate;
    report.skipped.asakaraUnread += tally.asakaraUnread.length;
    if (tally.ftfd) report.notRepresented.ftfdShops += 1;
    if (tally.studentOnly) report.notRepresented.studentOnlyShops += 1;
    if (tally.asakaraUnread.length) report.notRepresented.asakaraUnreadShops += 1;
    for (const title of tally.freeUnreadable) report.unreadableTitles[title] = (report.unreadableTitles[title] ?? 0) + 1;
    for (const text of tally.asakaraUnread) report.unreadableAsakara[text] = (report.unreadableAsakara[text] ?? 0) + 1;
    report.perShop[id] = { items: items, tables: row.tables.length, periods: row.schedule.regular.periods.length };
  }
  return { rows, report };
}

// ---------------------------------------------------------------- コマンド

function chainShopIds(path) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const records = Array.isArray(doc.shops) ? doc.shops : Object.values(doc.shops);
  return records.filter((shop) => shop.chain === 'コート・ダジュール').map((shop) => shop.id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : fallback;
  };
  const source = JSON.parse(readFileSync(option('source', join(ROOT, SOURCE_FILE)), 'utf8'));
  const chainsPath = option('chains', join(ROOT, 'chains.json'));
  const today = option('today', process.env.CONVERT_TODAY || todayJst());
  const { rows, report } = convertCotedazur(source, { today, chainIds: chainShopIds(chainsPath) });
  const out = option('out', join(ROOT, 'build', 'v3', 'cotedazur.jsonl'));
  const written = writeLines(out, 'cotedazur', rows);
  console.log(JSON.stringify({ out, ...written, ...report, perShop: undefined }, null, 2));
}
