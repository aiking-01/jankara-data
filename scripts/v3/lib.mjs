// v3 の変換・公開が共通で使う部品。仕様は schema/v3/SPEC.md（形は schema/v3/*.schema.json）。
// Node 22 の標準だけを使う。v2 の変換（scripts/web/*.js・convert.mjs）からは使わない（v2 の出力を変えないため）。
//
// コマンドとしても使える（Python の公開から呼ぶため）:
//   node scripts/v3/lib.mjs check <本体.jsonl | manifest.json>...   形と中身を確かめ、誤りがあれば 1 で終わる
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_DIR = join(HERE, '..', '..', 'schema', 'v3');

// ---- 定数 ----

export const FORMAT = 3;
export const SCHEMA = 1;
// manifest に必ずある名前。ほかの名前は任意（manifest に無い名前は端末から消す）
export const REQUIRED_NAMES = Object.freeze(['common', 'chains', 'jankara']);
export const CUSTOMERS = Object.freeze(['学生会員', '学生', '会員', 'シニア', '一般']);
export const WEEK = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
export const ATTRS = Object.freeze([...WEEK, 'hol', 'pre_hol', 'mid3']);
export const DAY_TOKENS = Object.freeze([...ATTRS, 'rest']);
// チェーンの day_precedence が unknown のときの優先: 祝日を明記した行を、曜日だけで当たる行より先に使う
export const DEFAULT_PRECEDENCE = Object.freeze([Object.freeze(['hol']), WEEK]);
export const UNITS = Object.freeze([10, 15, 30, 60]);
export const CATEGORIES = Object.freeze(['slot', 'free', 'night', 'endless', 'pack']);
export const LIMITS = Object.freeze({ lineBytes: 1 << 20, size: 32 << 20, xz: 8 << 20, count: 100000 });
// 営業日の時計で、開店・閉店が分からないときに使う区切り（v2 の engine.js と同じ 5:00）
export const DAY_BOUNDARY = 300;
// 注文の義務を公式で確かめていない店・プランに置く義務（SPEC.md 5.9）。呼ぶ側は写して使う
export const UNKNOWN_ORDER = Object.freeze({ code: 'unknown', text: '注文の条件は公式の表で確認' });
export const unknownOrder = () => [{ ...UNKNOWN_ORDER }];

// 理由コード。scope: shop は行の reason、period は期間の reason、quote はエンジンが見積りに付けるもの。
// certainty: unknown（不明）・range（幅）・note（注記。確かさを変えない）。text は既定の文（画面の文はアプリが持つ）
export const REASONS = Object.freeze({
  not_collected: { scope: 'shop', certainty: 'unknown', text: '公式の料金を取得していません' },
  unreadable: { scope: 'shop', certainty: 'unknown', text: '公式の料金表を読み取れません' },
  period_undatable: { scope: 'shop', certainty: 'unknown', text: '料金が変わる期間の告知があり、日付を読み取れません' },
  period_no_table: { scope: 'shop', certainty: 'unknown', text: '料金が変わる期間の中で、公式に期間の料金が載っていません' },
  notice_unclear: { scope: 'shop', certainty: 'unknown', text: '料金に関わる注記を読み取れません' },
  contact_only: { scope: 'shop', certainty: 'unknown', text: '料金は店舗への問い合わせになっています' },
  price_hint_only: { scope: 'shop', certainty: 'unknown', text: '公式には最低料金（〜円から）だけが載っています' },
  tax_excluded: { scope: 'shop', certainty: 'unknown', text: '公式の料金表が税抜の金額だけです' },
  implausible: { scope: 'shop', certainty: 'unknown', text: '読み取った金額が不自然なため使いません' },
  closed: { scope: 'shop', certainty: 'unknown', text: '閉店または休業中です' },
  conversion_error: { scope: 'shop', certainty: 'unknown', text: '料金表の変換で誤りが出たため使いません' },
  period_unknown: { scope: 'period', certainty: 'unknown', text: 'この日は特別期間で、公式に料金が載っていません' },
  calendar_end: { scope: 'period', certainty: 'unknown', text: '公式の料金カレンダーの外の日付です' },
  stale: { scope: 'quote', certainty: 'unknown', text: '公式の料金をしばらく確かめられていません' },
  beyond_horizon: { scope: 'quote', certainty: 'unknown', text: '先の日付の料金はまだ確かめられません' },
  season_unconfirmed: { scope: 'quote', certainty: 'unknown', text: 'この時期は特別料金の場合があります' },
  base_unknown: { scope: 'quote', certainty: 'unknown', text: '公式にこの日の料金表がありません' },
  solo_unknown: { scope: 'quote', certainty: 'unknown', text: '1名様の料金が公式に載っていません' },
  class_missing: { scope: 'quote', certainty: 'unknown', text: '選んだ区分の料金が公式の表にありません' },
  cell_unknown: { scope: 'quote', certainty: 'unknown', text: '公式の表の金額を読み取れません' },
  fee_unknown: { scope: 'quote', certainty: 'unknown', text: '追加料金の金額を読み取れません' },
  fee_overlap: { scope: 'quote', certainty: 'unknown', text: '追加料金が重なるときの扱いが公式で確かめられません' },
  last_entry_unknown: { scope: 'quote', certainty: 'unknown', text: 'プランの最終受付の時刻を読み取れません' },
  day_not_listed: { scope: 'quote', certainty: 'unknown', text: 'この曜日の料金が公式の表にありません' },
  period_conflict: { scope: 'quote', certainty: 'unknown', text: '料金の期間が重なっていて、どちらの表か決められません' },
  holiday_unlisted: { scope: 'quote', certainty: 'unknown', text: '祝日の一覧がまだない日付です' },
  too_ambiguous: { scope: 'quote', certainty: 'unknown', text: '決まらない規則が多く、金額の幅を出せません' },
  unit_boundary: { scope: 'quote', certainty: 'range', text: '時間帯の切り替わりをまたぐ単位の数え方が公式で確かめられないため、金額に幅があります' },
  overnight_day: { scope: 'quote', certainty: 'range', text: '0時以降を前日・当日のどちらの曜日で数えるか確かめられないため、金額に幅があります' },
  period_day: { scope: 'quote', certainty: 'range', text: '0時以降を前日・当日のどちらの期間で数えるか確かめられないため、金額に幅があります' },
  day_rule_ambiguous: { scope: 'quote', certainty: 'range', text: '祝日・祝前日・曜日のどの料金か公式で決まらないため、金額に幅があります' },
  period_choice: { scope: 'quote', certainty: 'range', text: 'この日にどの料金表を使うか公式で決まらないため、金額に幅があります' },
  hours_unknown: { scope: 'quote', certainty: 'note', text: '営業時間が分からないため閉店時刻は判定していません' },
  last_entry_unread: { scope: 'quote', certainty: 'note', text: '店の最終受付の時刻を読み取れません' },
  slot_only: { scope: 'quote', certainty: 'note', text: 'フリータイム・パックの料金は載せていません。長い時間は、店にこれより安いプランがあるかもしれません' },
});
export const SHOP_REASONS = Object.freeze(Object.keys(REASONS).filter((code) => REASONS[code].scope === 'shop'));
export const PERIOD_REASONS = Object.freeze(Object.keys(REASONS).filter((code) => REASONS[code].scope === 'period'));

// ---- 決まった並びのバイト列 ----

// UTF-8 のバイト順（= コードポイント順）。Python の sort_keys・文字列の比較と同じ順
export function compareText(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// id の並び: 整数は数の順、文字列は UTF-8 のバイト順。1 つのファイルで型を混ぜない
export function compareIds(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
  throw new TypeError(`id の型が混ざっています: ${JSON.stringify(a)} / ${JSON.stringify(b)}`);
}

// キーを並べ、区切りの空白を入れない JSON。Python の json.dumps(v, ensure_ascii=False, separators=(",", ":"),
// sort_keys=True) と同じ文字列になる（整数でない数を除く。公開は Python で書き直すので、そこは合わなくてよい）
export function canonicalJson(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      if (!value.isWellFormed()) throw new TypeError('対になっていないサロゲートを含む文字列は書けません');
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`有限でない数は書けません: ${value}`);
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort(compareText);
      return `{${keys.map((key) => `${canonicalJson(key)}:${canonicalJson(value[key])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`JSON にできない値です: ${typeof value}`);
  }
}

// 検査は誤ったデータ（NaN・undefined・関数など）でも投げずに「違う」と答える
function safeJson(value) {
  try {
    return canonicalJson(value);
  } catch {
    return undefined;
  }
}
const sameValue = (a, b) => {
  const left = safeJson(a);
  return left !== undefined && left === safeJson(b);
};

// ---- 日付（日本時間の暦。時刻を持たない文字列のまま計算する） ----

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDate(text) {
  const m = typeof text === 'string' ? DATE_RE.exec(text) : null;
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

// 1970-01-01 からの日数（v2 の engine.js の toAbs と同じ日番号）
export function dayNumber(text) {
  if (!isDate(text)) throw new RangeError(`日付ではありません: ${text}`);
  const [y, mo, d] = text.split('-').map(Number);
  return Date.UTC(y, mo - 1, d) / 864e5;
}

export function fromDayNumber(n) {
  return new Date(n * 864e5).toISOString().slice(0, 10);
}

export const addDays = (text, n) => fromDayNumber(dayNumber(text) + n);

export function weekdayOf(text) {
  return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(dayNumber(text) * 864e5).getUTCDay()];
}

// UNIX 秒 → 日本時間の日付
export function jstDate(seconds) {
  return new Date(seconds * 1000 + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export function isMonthDay(text) {
  const m = typeof text === 'string' ? /^(\d{2})-(\d{2})$/.exec(text) : null;
  return Boolean(m) && isDate(`2028-${m[1]}-${m[2]}`); // 2028 年はうるう年なので 02-29 も通す
}

// ---- 時刻（営業日の時計 "HH:MM"。24:00 を超える値は次の暦日） ----

const CLOCK_RE = /^(\d{2}):(\d{2})$/;

export function clockToMinutes(text) {
  const m = CLOCK_RE.exec(text ?? '');
  if (!m) throw new RangeError(`時刻ではありません: ${text}`);
  const n = Number(m[1]) * 60 + Number(m[2]);
  if (Number(m[2]) > 59 || n > 2880) throw new RangeError(`時刻ではありません: ${text}`);
  return n;
}

export function minutesToClock(n) {
  if (!Number.isInteger(n) || n < 0 || n > 2880) throw new RangeError(`時刻にできません: ${n}`);
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

const normalize = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');

// 公式の時刻の表記（「19時」「19:00」「翌5:00」「5時30分」「9時半」「24:00」）→ 分。読めなければ null
export function parseClock(text) {
  const m = /^(翌朝?|翌日)?(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分|(半))?)$/.exec(normalize(text));
  if (!m) return null;
  const minute = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? Number(m[4]) : m[5] ? 30 : 0;
  let n = Number(m[2]) * 60 + minute;
  if (minute > 59) return null;
  if (m[1]) n += 1440;
  return n <= 2880 ? n : null;
}

const DASHES = /[〜~\-－―–—]/g;

function edgeOf(part, symbol) {
  if (symbol === 'OPEN' && /^(開店|OPEN|オープン)$/i.test(part)) return 'OPEN';
  if (symbol === 'CLOSE' && /^(閉店|CLOSE|クローズ)$/i.test(part)) return 'CLOSE';
  return parseClock(part);
}

// 「開店～19時」「22時～5時」「18:00～閉店」→ {from, to}（"HH:MM" か OPEN・CLOSE）。読めなければ null。
// 終わりが始まり以前なら 24 時間を足す。片方が OPEN・CLOSE のとき、5:00 より前の時刻は次の暦日として読む。
// 両端が時刻で始まりが 5:00 より前（「2:30～8:00」）なら、前の営業日の深夜の窓として両端に 24 時間を足す（26:30〜32:00）。
// 暦日の 02:30 のまま書くと、0 時以降の曜日の規則（overnight_day）が unknown でも暦日の曜日で確定してしまう（SPEC-01）
export function parseWindow(text) {
  const parts = normalize(text).replace(DASHES, '~').split('~');
  if (parts.length !== 2) return null;
  let from = edgeOf(parts[0], 'OPEN');
  let to = edgeOf(parts[1], 'CLOSE');
  if (from === null || to === null) return null;
  if (typeof from === 'number' && typeof to === 'number') {
    if (to <= from) to += 1440;
    if (from < DAY_BOUNDARY) {
      from += 1440;
      to += 1440;
    }
  } else if (typeof to === 'number' && to < DAY_BOUNDARY) {
    to += 1440;
  } else if (typeof from === 'number' && from < DAY_BOUNDARY) {
    from += 1440;
  }
  if (typeof from === 'number' && typeof to === 'number' && (to - from > 1440 || to > 2880)) return null;
  const show = (edge) => (typeof edge === 'number' ? minutesToClock(edge) : edge);
  return { from: show(from), to: show(to) };
}

// 窓の中の時刻にする。窓の始まりより前なら次の暦日（+24 時間）。始まりが OPEN なら 5:00 より前を次の暦日にする
function clockInWindow(text, window) {
  let n = parseClock(text);
  if (n === null) return null;
  const from = window.from === 'OPEN' ? null : clockToMinutes(window.from);
  const to = window.to === 'CLOSE' ? null : clockToMinutes(window.to);
  if (from !== null ? n < from : n < DAY_BOUNDARY) n += 1440;
  if (n > 2880 || (from !== null && n < from) || (to !== null && n > to)) return null;
  return minutesToClock(n);
}

// v2 の last_entry（「」「16:30」「3時※金土祝前 2:30」）→ v3 の last_entry。空なら null。読めなければ undefined
export function parseLastEntry(text, window) {
  const t = normalize(text);
  if (!t) return null;
  const [head, ...exceptions] = t.split('※');
  const base = clockInWindow(head, window);
  if (base === null) return undefined;
  if (!exceptions.length) return base;
  const list = [{ days: ['rest'], at: base }];
  for (const part of exceptions) {
    const m = /^(.+?)((?:翌朝?)?\d{1,2}(?::\d{2}|時(?:\d{1,2}分|半)?))$/.exec(part);
    if (!m) return undefined;
    const days = labelToDays(m[1], { paired: true });
    const at = clockInWindow(m[2], window);
    if (!days || days.includes('rest') || at === null) return undefined;
    list.push({ days, at });
  }
  return list;
}

// ---- 曜日の表記 → days ----

const KANJI_WEEK = '月火水木金土日';
const TOKEN_OF = { 月: 'mon', 火: 'tue', 水: 'wed', 木: 'thu', 金: 'fri', 土: 'sat', 日: 'sun' };
const LABEL_TOKENS = /祝日前日|祝前日|祝前|祝祭日|祝日|祝|三連休中日|3連休中日|連休中日|[月火水木金土日]/g;

function expandRange(a, b) {
  const start = KANJI_WEEK.indexOf(a);
  const end = KANJI_WEEK.indexOf(b);
  let out = '';
  for (let i = start; ; i = (i + 1) % 7) {
    out += KANJI_WEEK[i];
    if (i === end) return out;
  }
}

// 公式の曜日の表記を days にする。読めなければ null（変換がその表を読まないか、別に読む）。
// 「平日」は、同じプランにほかの行がある（paired）なら rest、1 行だけなら月〜金（祝日は含めない。completeRows で補う）。
// 「全日」は 7 曜日。ROUND1 の「土」（土・三連休中日）のようにチェーンで意味が決まる表記は、変換が自分で読む
const labelText = (label) => normalize(label).replace(/[()（）【】[\]「」]/g, '');

export function labelToDays(label, { paired = false } = {}) {
  let t = labelText(label);
  if (t === '平日') return paired ? ['rest'] : ['mon', 'tue', 'wed', 'thu', 'fri'];
  if (/^(全日|毎日|全曜日)$/.test(t)) return [...WEEK];
  if (!t || t.startsWith('平日') || t.startsWith('週末')) return null;
  t = t.replace(/曜日|曜/g, '')
    .replace(/([月火水木金土日])[〜~\-－―]([月火水木金土日])/g, (_, a, b) => expandRange(a, b))
    .replace(/[・、,/&]|および|及び/g, '');
  const tokens = t.match(LABEL_TOKENS);
  if (!tokens || tokens.join('') !== t) return null;
  const found = new Set(tokens.map((token) => {
    if (TOKEN_OF[token]) return TOKEN_OF[token];
    if (token.includes('連休中日')) return 'mid3';
    if (token.includes('前')) return 'pre_hol';
    return 'hol';
  }));
  return ATTRS.filter((token) => found.has(token));
}

// v2 の表の行 {day, prices:{区分: 円|null}} の prices を、customers の順の配列にする。キーの無い区分は "?"。
// v2 の null は「公式の表で金額の欄に数字が無い」で、「－」（提供なし）と「読めない」を区別していない。
// そのため既定では null も "?" にする。元データで「－」と確かめられる変換だけ { nullAs: null } を渡す
export function pricesArray(prices, customers, { nullAs = '?' } = {}) {
  if (nullAs !== null && nullAs !== '?') throw new TypeError('nullAs は null か "?" です');
  return customers.map((customer) => {
    if (!Object.hasOwn(prices ?? {}, customer)) return '?';
    return prices[customer] === null ? nullAs : prices[customer];
  });
}

// v2 のプランの行に出てくる区分（CUSTOMERS の順）
export function presentCustomers(v2rows) {
  return CUSTOMERS.filter((customer) => v2rows.some((row) => Object.hasOwn(row.prices ?? {}, customer)));
}

// v2 の 1 つのプランの days を v3 の rows にする。読めない表記があれば null。options は pricesArray と同じ
export function rowsFromV2(v2rows, customers, options = {}) {
  const paired = v2rows.length > 1;
  const rows = [];
  for (const row of v2rows) {
    const days = labelToDays(row.day, { paired });
    if (!days) return null;
    rows.push({ label: row.day, days, prices: pricesArray(row.prices, customers, options) });
  }
  return rows;
}

// 覆っていない曜日の行を足す。fill は null（公式の表から提供なしと言える）か "?"（分からない）を変換が選ぶ。
// 1 行だけの「平日」（月〜金）には、祝日の行も足す（平日は祝日を含まない。祝日の行が曜日より先に選ばれる）。
// 「平日」かどうかは labelToDays と同じ正規化（NFKC・空白・括弧を除く）で見る（「（平日）」も同じ）
export function completeRows(rows, fill) {
  if (rows.some((row) => row.days.includes('rest'))) return rows;
  const covered = new Set(rows.flatMap((row) => row.days));
  const missing = WEEK.filter((token) => !covered.has(token));
  const weekdayOnly = rows.some((row) => labelText(row.label) === '平日' && sameValue(row.days, ['mon', 'tue', 'wed', 'thu', 'fri']));
  const days = [...missing, ...(weekdayOnly && !covered.has('hol') ? ['hol'] : [])];
  if (!days.length) return rows;
  if (fill !== null && fill !== '?') throw new TypeError('completeRows の fill は null か "?" です');
  const width = rows[0].prices.length;
  const extra = { label: '（表に記載なし）', days, prices: Array(width).fill(fill) };
  if (rows[0].first) extra.first = Array(width).fill(fill);
  return [...rows, extra];
}

// v2 の planCategory と同じ分け方
export function categoryOf(name, kind) {
  if (kind === 'unit') return 'slot';
  if (name.includes('エンドレス')) return 'endless';
  if (name.includes('ナイトパック')) return 'night';
  if (name.includes('時間パック')) return 'pack';
  return 'free';
}

// ---- 日付の属性と行の選び方（SPEC.md 9.3） ----

// 祝日の集合（"YYYY-MM-DD" の Set）から日付の属性を出す。一覧の外の年を扱うのはエンジン（holiday_unlisted）
export function dateAttrs(date, holidays) {
  const isHol = (d) => holidays.has(d);
  const off = (d) => ['sat', 'sun'].includes(weekdayOf(d)) || isHol(d);
  const attrs = [weekdayOf(date)];
  if (isHol(date)) attrs.push('hol');
  if (isHol(addDays(date, 1))) attrs.push('pre_hol');
  if (off(addDays(date, -1)) && off(date) && off(addDays(date, 1))) attrs.push('mid3');
  return attrs;
}

// rows から、属性 attrs の日に使う行を選ぶ。{chosen, extra, level}。
// chosen: 優先の段で当たった行（level はその段の番号。段で決まらなければ null で、当たった行すべて）。
// extra: 選ばれなかった行のうち、優先の宣言に無い属性（既定では pre_hol・mid3）で当たった行。優先で外したとは言えない。
// chosen と extra の金額が違えば幅（day_rule_ambiguous）。明記した行に当たらなければ rest の行（無ければ空 = day_not_listed）
export function pickRows(rows, attrs, precedence = DEFAULT_PRECEDENCE) {
  const has = new Set(attrs);
  const explicit = rows.filter((row) => !row.days.includes('rest') && row.days.some((token) => has.has(token)));
  if (!explicit.length) return { chosen: rows.filter((row) => row.days.includes('rest')), extra: [], level: null };
  const prioritized = new Set(precedence.flat());
  for (const [level, tokens] of precedence.entries()) {
    const chosen = explicit.filter((row) => row.days.some((token) => has.has(token) && tokens.includes(token)));
    if (chosen.length) {
      const extra = explicit.filter((row) => !chosen.includes(row)
        && row.days.some((token) => has.has(token) && !prioritized.has(token)));
      return { chosen, extra, level };
    }
  }
  return { chosen: explicit, extra: [], level: null };
}

// 曜日 × 祝日 × 祝前日 × 3 連休の中日 のすべての組（56 通り）
export function attrCombos() {
  const out = [];
  for (const day of WEEK) {
    for (const hol of [false, true]) {
      for (const pre of [false, true]) {
        for (const mid of [false, true]) {
          out.push([day, ...(hol ? ['hol'] : []), ...(pre ? ['pre_hol'] : []), ...(mid ? ['mid3'] : [])]);
        }
      }
    }
  }
  return out;
}

// ---- 表と期間の組み立て ----

// 同じ中身の表を 1 つにまとめる。{tables, index}。index[i] は入力 i の新しい番号
export function dedupeTables(tables) {
  const seen = new Map();
  const unique = [];
  const index = tables.map((table) => {
    const key = canonicalJson(table);
    if (!seen.has(key)) {
      seen.set(key, unique.length);
      unique.push(table);
    }
    return seen.get(key);
  });
  return { tables: unique, index };
}

// 日ごとの対応 [{date, table, label, reason?}] を、続く日で table・label・reason が同じものをまとめた期間にする
export function periodsFromDays(days) {
  const sorted = [...days].sort((a, b) => compareText(a.date, b.date));
  const periods = [];
  for (const day of sorted) {
    if (!isDate(day.date)) throw new RangeError(`日付ではありません: ${day.date}`);
    const last = periods.at(-1);
    if (last && last.to === day.date) throw new RangeError(`同じ日付が 2 回あります: ${day.date}`);
    if (last && addDays(last.to, 1) === day.date && sameValue(last.table, day.table)
        && last.label === day.label && last.reason === day.reason) {
      last.to = day.date;
      continue;
    }
    const period = { from: day.date, to: day.date, table: day.table, label: day.label };
    if (day.reason !== undefined) period.reason = day.reason;
    periods.push(period);
  }
  return periods;
}

// 隣り合う（前の to の翌日が次の from）期間で、table・label・reason が同じものをまとめる
export function mergePeriods(periods) {
  const out = [];
  for (const period of periods) {
    const last = out.at(-1);
    if (last && last.to !== null && period.from !== null && addDays(last.to, 1) === period.from
        && sameValue(last.table, period.table) && last.label === period.label && last.reason === period.reason) {
      out[out.length - 1] = { ...last, to: period.to };
    } else {
      out.push({ ...period });
    }
  }
  return out;
}

// ---- 注意する幅（POLICIES.md 4 章。日付の無い「GW・お盆などは料金が違う」の注記。U-04） ----
// 公式に日付が無いので、金額を推測せず、幅を広めに取った「注意する幅」を不明（"?" の期間）にする。幅は policies.json の cautions。
// 文の語 → 幅の id の対応はここに 1 つだけ置き、チェーンで共有する（NFKC にしてから照合する）
export const CAUTION_IDS = Object.freeze(['haru', 'gw', 'natsu', 'obon', 'fuyu']);
const CAUTION_NAMED = Object.freeze([
  ['haru', /春季|春期|春休み/],
  ['gw', /ゴールデンウ[ィイ]ーク|GW|大型連休/i],
  ['natsu', /夏季|夏期|夏休み/],
  ['obon', /お盆|盆休み|旧盆/],
  ['fuyu', /冬季|冬期|冬休み|年末年始|年末|年始|正月|大晦日|元旦|元日|三が日|三ケ日|三ヶ日|クリスマス/],
]);
// 名前の無い言い方: 何の時期か公式に決まらないので、分かっている大きな休みの時期を全部不明にする
// （「繁忙」の付く言い方は全般。「繁忙時間帯」は 1 日の中の時間帯の話なので除く。季節・シーズンは時期を指す形だけで、「季節限定」「シーズンメニュー」「オフシーズン」は当てない）
const CAUTION_NAMELESS = /特別料金期間|特別期間|特別営業期間|特別日|特定期間|特定日|繁忙(?!時間帯)|季節(?:により|によって|ごとに)|(?:ハイ|サマー|ウィンター|ピーク|トップ)シーズン|シーズン(?:により|によって|中|料金)|ピーク(?:時|期)|長期(?:休暇|休み|お休み)/;
// 「…年末年始など」「…お盆期間等」: 並びが「など」「等」で終わるときも、5 つ全部
const CAUTION_ETC = new RegExp(`(?:${CAUTION_NAMED.map(([, re]) => re.source).join('|')})(?:期間|時期|料金)?(?:など|等)`, 'i');
// 幅を決められない時期の語（シルバーウィーク・連休・祭・イベントなど）。料金差を言う文にあれば店ごと不明。
// イベントと祭は、時期を指す形（「イベント実施中」「イベント日」「イベントにより」「◯◯祭期間」）だけ（「イベント利用の料金」「学園祭の打ち上げプラン」は時期でない）
const CAUTION_UNDATABLE = /シルバーウ[ィイ]ーク|連休|イベント(?:実施|開催)?(?:中|日|期間|状況|時)|イベントにより|祭り?(?:期間|開催|当日|の日)|ハロウィ|バレンタイン/;
// 「GW連休」「年末年始などの連休」は、その名前の語（幅）に寄せる。「連休中日」は曜日の区分の言い方で、時期ではない
const CAUTION_NAMED_RENKYU = new RegExp(`(?:${CAUTION_NAMED.map(([, re]) => re.source).join('|')})(?:など|等)?の?連休`, 'gi');

// 名前の語が直前に付いた名前の無い言い方（「冬季特別料金期間」「年末年始特別期間」「夏季の特別期間」）は、その名前の時期だけを指す（5 つに広げない）
const CAUTION_NAMED_NAMELESS = new RegExp(`((?:${CAUTION_NAMED.map(([, re]) => re.source).join('|')}))の?(?:特別料金期間|特別営業期間|特別期間|特定期間)`, 'gi');
// 「…年末年始など」「…お盆期間等」の形（名前の並びが「など」「等」で終わる）か
export function cautionHasEtc(text) {
  return CAUTION_ETC.test(String(text ?? '').normalize('NFKC').replace(/\s+/g, ''));
}

// 文の中の時期の語から、当てる幅の id（CAUTION_IDS の順）を決める。
// {ids, undatable, found}: undatable は幅を決められない語がある、found は時期の語がある（名前のあるもの・無いもの・決められないもの）
// options.nameless=false: 名前の無い言い方（特別期間・繁忙…）は数えない（その文自身に日付があるときは、名前の無い言い方は日付の期間そのものを指す）。「など・等」の並びは数える
export function cautionWordsOf(text, { nameless = true } = {}) {
  const t = String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/連休中日/g, '').replace(CAUTION_NAMED_RENKYU, (match) => match.replace(/連休$/, ''));
  const named = new Set(CAUTION_NAMED.filter(([, re]) => re.test(t)).map(([id]) => id));
  let rest = t;
  for (const [, re] of CAUTION_NAMED) rest = rest.replace(new RegExp(re.source, 'gi'), '');
  // 「冬季特別料金期間」は「冬季」だけ（名前の語が付いた特別期間は、名前の無い言い方に数えない）
  const bareT = t.replace(CAUTION_NAMED_NAMELESS, '$1');
  const nameless_ = nameless && CAUTION_NAMELESS.test(bareT);
  const all = nameless_ || CAUTION_ETC.test(t);
  const undatable = CAUTION_UNDATABLE.test(rest);
  return {
    ids: CAUTION_IDS.filter((id) => all || named.has(id)),
    undatable,
    found: named.size > 0 || nameless_ || undatable,
  };
}

export const CAUTION_TAIL_LABEL = '注意する時期の先（取り直すまで不明）';

// 注意する幅 1 つの、読んだ日の年 Y の Y−1・Y・Y+1 の各回（日の番号の [from, to] の配列。年をまたぐ幅は翌年まで。2/29 は、うるう年でない年の 2/28）
function cautionRanges(caution, year) {
  const at = (y, md) => {
    const text = `${String(y).padStart(4, '0')}-${md}`;
    return dayNumber(isDate(text) ? text : `${String(y).padStart(4, '0')}-02-28`);
  };
  const wraps = caution.from > caution.to;
  return [year - 1, year, year + 1].map((y) => [at(y, caution.from), at(wraps ? y + 1 : y, caution.to)]);
}
export function cautionWindows(caution, readDate) {
  const year = Number(String(readDate).slice(0, 4));
  if (!Number.isInteger(year) || !isDate(readDate)) throw new RangeError(`読んだ日が日付ではありません: ${readDate}`);
  return cautionRanges(caution, year);
}

// 期間（SPEC 5.8 の形）に、注意する幅を日付つきの不明の期間として足す。新しい配列を返す（足すものが無ければ同じ配列）。
// ids: 当てる幅の id、cautions: policies.json の cautions、readDate: その店を公式で読んだ日（変換した日ではない。同じ元データなら同じ本体）。
//   - base が "?" の part には足さない（期間の外がもともと不明）
//   - 幅は、読んだ日の年を Y として、始まりの年が Y-1・Y・Y+1 のものを全部（年をまたぐ幅は翌年まで）。読んだ日で絞らない
//   - 重なる・隣り合う幅は 1 つにまとめる（label は含む幅の label を policies の順に「・」でつなぎ「（公式に日付なし）」）
//   - 尻尾: 当てた幅のうち始まりの年が Y+2 でいちばん早いものの初日（まとめた幅の最後の終わりの翌日より前なら、その翌日）から、終わりなしの不明（幅の無い年に通常の表を出さない）
//   - いまある期間が勝つ: どの期間にも当たらない日だけを新しい期間にする
export function addCautionPeriods(periods, base, ids, cautions, readDate) {
  const chosen = (cautions ?? []).filter((caution) => (ids ?? []).includes(caution.id));
  if (base === '?' || !chosen.length) return periods;
  const year = Number(String(readDate).slice(0, 4));
  if (!Number.isInteger(year) || !isDate(readDate)) throw new RangeError(`読んだ日が日付ではありません: ${readDate}`);
  // 2/29 は、うるう年でない年の 2/28
  const at = (y, md) => {
    const text = `${String(y).padStart(4, '0')}-${md}`;
    return dayNumber(isDate(text) ? text : `${String(y).padStart(4, '0')}-02-28`);
  };
  const ranges = [];
  for (const caution of chosen) {
    for (const [from, to] of cautionRanges(caution, year)) ranges.push({ from, to, ids: new Set([caution.id]) });
  }
  ranges.sort((a, b) => a.from - b.from);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.from <= last.to + 1) {
      last.to = Math.max(last.to, range.to);
      for (const id of range.ids) last.ids.add(id);
    } else merged.push({ ...range, ids: new Set(range.ids) });
  }
  const targets = merged.map((range) => ({
    from: range.from,
    to: range.to,
    label: `${cautions.filter((caution) => range.ids.has(caution.id)).map((caution) => caution.label).join('・')}（公式に日付なし）`,
  }));
  // 尻尾の始まりは、Y+2 のいちばん早い始まりと、まとめた幅の最後の終わりの翌日の遅いほう（幅と重ならない）
  targets.push({ from: Math.max(Math.min(...chosen.map((caution) => at(year + 2, caution.from))), merged.at(-1).to + 1), to: Infinity, label: CAUTION_TAIL_LABEL });

  const existing = periods.map((period) => ({
    from: period.from === null ? -Infinity : dayNumber(period.from),
    to: period.to === null ? Infinity : dayNumber(period.to),
  }));
  const added = [];
  for (const target of targets) {
    let cursor = target.from;
    let covered = false;
    for (const item of existing) {
      if (item.to < cursor) continue;
      if (item.from > target.to) break;
      if (item.from > cursor) added.push({ from: cursor, to: item.from - 1, label: target.label });
      cursor = item.to + 1;
      if (cursor > target.to) { covered = true; break; }
    }
    if (!covered && cursor <= target.to && Number.isFinite(cursor)) added.push({ from: cursor, to: target.to, label: target.label });
  }
  if (!added.length) return periods;
  const made = added.map((item) => ({
    from: fromDayNumber(item.from),
    to: Number.isFinite(item.to) ? fromDayNumber(item.to) : null,
    table: '?',
    label: item.label,
    reason: 'period_unknown',
  }));
  const key = (period) => (period.from === null ? -Infinity : dayNumber(period.from));
  return [...periods.map((period) => ({ ...period })), ...made].sort((a, b) => key(a) - key(b));
}

// ---- JSON Schema（このリポジトリの schema/v3 で使う語だけを読む小さな検査） ----

const schemaCache = new Map();

function loadSchema(file) {
  if (!schemaCache.has(file)) schemaCache.set(file, JSON.parse(readFileSync(join(SCHEMA_DIR, file), 'utf8')));
  return schemaCache.get(file);
}

function resolveRef(ref, file) {
  const [target, pointer = ''] = ref.split('#');
  const name = target || file;
  let node = loadSchema(name);
  for (const part of pointer.split('/').slice(1)) node = node[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  if (node === undefined) throw new Error(`schema の参照が見つかりません: ${ref}（${file}）`);
  return [node, name];
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function typeOk(type, value) {
  switch (type) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'string': return typeof value === 'string';
    case 'array': return Array.isArray(value);
    case 'object': return isObject(value);
    default: throw new Error(`schema の type が分かりません: ${type}`);
  }
}

const KNOWN = new Set(['$schema', '$id', '$defs', '$comment', '$ref', 'title', 'description', 'allOf', 'anyOf', 'oneOf',
  'const', 'enum', 'type', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'multipleOf', 'minItems',
  'maxItems', 'uniqueItems', 'items', 'required', 'properties', 'additionalProperties', 'propertyNames',
  'minProperties', 'maxProperties']);

// 誤りの文に出す値。JSON にできない値（BigInt・循環）でも投げない（lib の「誤ったデータでも投げない」の約束。C7-09）
function showValue(value) {
  try {
    return String(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function walk(schema, value, path, file, errors) {
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${path}: この欄は書けません`);
    return;
  }
  for (const key of Object.keys(schema)) if (!KNOWN.has(key)) throw new Error(`schema の語を読めません: ${key}（${file}）`);
  const here = path || '(行)';
  if (schema.$ref) {
    const [target, name] = resolveRef(schema.$ref, file);
    walk(target, value, path, name, errors);
  }
  for (const part of schema.allOf ?? []) walk(part, value, path, file, errors);
  if (schema.anyOf && !schema.anyOf.some((part) => !collect(part, value, path, file).length)) {
    errors.push(`${here}: 書ける形のどれにも合いません（${showValue(value).slice(0, 80)}）`);
  }
  if (schema.oneOf) {
    const results = schema.oneOf.map((part) => collect(part, value, path, file));
    const hits = results.filter((result) => !result.length).length;
    if (hits === 0) {
      // 見分ける欄（status・kind などの const）が合う形の誤りを出す。無ければいちばん誤りの少ない形
      const matching = schema.oneOf.map((part) => discriminated(part, value, file));
      const pool = results.filter((_, i) => matching[i]);
      errors.push(...(pool.length ? pool : results).reduce((best, result) => (result.length < best.length ? result : best)));
    } else if (hits > 1) {
      errors.push(`${here}: 2 つ以上の形に合います`);
    }
  }
  if (Object.hasOwn(schema, 'const') && !sameValue(schema.const, value)) {
    errors.push(`${here}: ${JSON.stringify(schema.const)} でなければなりません`);
  }
  if (schema.enum && !schema.enum.some((option) => sameValue(option, value))) {
    errors.push(`${here}: ${showValue(value).slice(0, 60)} は書ける値ではありません`);
  }
  if (schema.type && ![].concat(schema.type).some((type) => typeOk(type, value))) {
    errors.push(`${here}: 型が違います（${[].concat(schema.type).join('|')} が要ります）`);
    return;
  }
  if (typeof value === 'string') {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) errors.push(`${here}: 短すぎます`);
    if (schema.maxLength !== undefined && length > schema.maxLength) errors.push(`${here}: 長すぎます`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${here}: 書き方が違います（${showValue(value).slice(0, 60)}）`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${here}: ${schema.minimum} 以上です`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${here}: ${schema.maximum} 以下です`);
    if (schema.multipleOf !== undefined && value % schema.multipleOf !== 0) errors.push(`${here}: ${schema.multipleOf} の倍数です`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${here}: 要素が少なすぎます`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${here}: 要素が多すぎます`);
    if (schema.uniqueItems && new Set(value.map(safeJson)).size !== value.length) errors.push(`${here}: 同じ要素があります`);
    if (schema.items) value.forEach((item, i) => walk(schema.items, item, `${path}[${i}]`, file, errors));
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path ? `${path}.` : ''}${key}: 欠けています`);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) errors.push(`${here}: 欄が少なすぎます`);
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) errors.push(`${here}: 欄が多すぎます`);
    for (const key of keys) {
      const sub = path ? `${path}.${key}` : key;
      if (schema.propertyNames) walk(schema.propertyNames, key, `${sub}（名前）`, file, errors);
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        walk(schema.properties[key], value[key], sub, file, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${sub}: 知らない欄です`);
      } else if (isObject(schema.additionalProperties) || schema.additionalProperties === true) {
        walk(schema.additionalProperties, value[key], sub, file, errors);
      }
    }
  }
}

// oneOf の形のうち、const の欄（status・kind など）が値と合うか
function discriminated(schema, value, file) {
  let [node, name] = [schema, file];
  while (node && node.$ref) [node, name] = resolveRef(node.$ref, name);
  if (!isObject(value) || !node || !isObject(node.properties)) return false;
  const consts = Object.entries(node.properties).filter(([, sub]) => isObject(sub) && Object.hasOwn(sub, 'const'));
  return consts.length > 0 && consts.every(([key, sub]) => Object.hasOwn(value, key) && sameValue(sub.const, value[key]));
}

function collect(schema, value, path, file) {
  const errors = [];
  walk(schema, value, path, file, errors);
  return errors;
}

// schema/v3/<name>.schema.json で value を確かめ、誤りの文の配列を返す（空なら合っている）
export function schemaErrors(name, value) {
  const file = `${name}.schema.json`;
  return collect(loadSchema(file), value, '', file);
}

// ---- 行の中身の検査（schema で言えないこと） ----

const isClock = (edge) => typeof edge === 'string' && CLOCK_RE.test(edge);

function checkWindow(window, path, err) {
  if (window.from === 'CLOSE' || window.to === 'OPEN') err(path, 'OPEN は from に、CLOSE は to にだけ書きます');
  if (isClock(window.from) && isClock(window.to)) {
    const from = clockToMinutes(window.from);
    const to = clockToMinutes(window.to);
    if (from >= to) err(path, '終わりが始まりより後になっていません（日をまたぐなら 24:00 を超えて書きます）');
    else if (to - from > 1440) err(path, '24 時間より長い窓です');
  }
}

function checkBands(bands, path, err) {
  bands.forEach((band, i) => {
    checkWindow(band, `${path}[${i}]`, err);
    if (band.from === 'OPEN' && i !== 0) err(`${path}[${i}]`, 'OPEN は最初の時間帯だけに書きます');
    if (band.to === 'CLOSE' && i !== bands.length - 1) err(`${path}[${i}]`, 'CLOSE は最後の時間帯だけに書きます');
    const next = bands[i + 1];
    if (!next) return;
    if (isClock(band.from) && isClock(next.from) && clockToMinutes(band.from) >= clockToMinutes(next.from)) {
      err(`${path}[${i + 1}]`, '時間帯は始まりの順に並べます');
    }
    if (isClock(band.to) && isClock(next.from) && clockToMinutes(band.to) > clockToMinutes(next.from)) {
      err(`${path}[${i + 1}]`, '時間帯が重なっています');
    }
  });
  const first = bands[0];
  const last = bands.at(-1);
  if (bands.length > 1 && isClock(first.from) && isClock(last.to) && clockToMinutes(last.to) - 1440 > clockToMinutes(first.from)) {
    err(path, '最後の時間帯が翌日の最初の時間帯に重なっています');
  }
}

// rows（{days, ...} の配列）の覆い方と、同じ優先の段で値の違う行が無いかを確かめる。valueOf は比べる値
function checkDayRows(rows, path, err, precedence, valueOf) {
  rows.forEach((row, i) => {
    if (row.days.includes('rest') && row.days.length > 1) err(`${path}[${i}].days`, 'rest は単独で書きます');
  });
  if (rows.filter((row) => row.days.includes('rest')).length > 1) err(path, 'rest の行は 1 つまでです');
  if (!rows.some((row) => row.days.includes('rest'))) {
    const covered = new Set(rows.flatMap((row) => row.days));
    const missing = WEEK.filter((token) => !covered.has(token));
    if (missing.length) err(path, `${missing.join(',')} に当たる行がありません（rest の行か、その曜日の行を足します）`);
  }
  for (const attrs of attrCombos()) {
    const { chosen, level } = pickRows(rows, attrs, precedence);
    if (level !== null && chosen.length > 1 && new Set(chosen.map((row) => canonicalJson(valueOf(row)))).size > 1) {
      err(path, `${attrs.join('+')} の日に同じ優先の行が 2 つ以上当たり、値が違います`);
      return;
    }
  }
}

function checkLastEntry(lastEntry, window, path, err, precedence) {
  if (lastEntry === undefined || lastEntry === null) return;
  const values = Array.isArray(lastEntry) ? lastEntry.map((item) => item.at) : [lastEntry];
  if (Array.isArray(lastEntry)) checkDayRows(lastEntry, path, err, precedence, (item) => item.at);
  if (!window) return;
  for (const value of values) {
    if (!isClock(value)) continue;
    const n = clockToMinutes(value);
    if (isClock(window.from) && n < clockToMinutes(window.from)) err(path, `${value} が窓の始まりより前です`);
    if (isClock(window.to) && n > clockToMinutes(window.to)) err(path, `${value} が窓の終わりより後です`);
  }
}

function checkPlan(plan, table, path, err, precedence) {
  const width = (plan.customers ?? table.customers).length;
  const window = plan.kind === 'unit' ? table.bands[plan.band] : plan.window;
  if (plan.kind === 'unit') {
    if (plan.band >= table.bands.length) err(`${path}.band`, 'bands に無い番号です');
  } else {
    checkWindow(plan.window, `${path}.window`, err);
    if (plan.kind === 'pack' && isClock(plan.window.from) && isClock(plan.window.to)
        && plan.minutes > clockToMinutes(plan.window.to) - clockToMinutes(plan.window.from)) {
      err(`${path}.minutes`, '窓より長いパックです');
    }
  }
  const hasFirst = plan.kind === 'unit' && plan.first_minutes !== undefined;
  plan.rows.forEach((row, i) => {
    if (row.prices.length !== width) err(`${path}.rows[${i}].prices`, `長さが区分の数（${width}）と合いません`);
    if (hasFirst && !row.first) err(`${path}.rows[${i}]`, 'first_minutes のあるプランは first が要ります');
    if (!hasFirst && row.first) err(`${path}.rows[${i}].first`, 'first_minutes の無いプランには書きません');
    if (row.first && row.first.length !== width) err(`${path}.rows[${i}].first`, `長さが区分の数（${width}）と合いません`);
  });
  checkDayRows(plan.rows, `${path}.rows`, err, precedence, (row) => [row.prices, row.first ?? null]);
  checkLastEntry(plan.last_entry, window, `${path}.last_entry`, err, precedence);
}

function checkTable(table, path, err, precedence) {
  checkBands(table.bands, `${path}.bands`, err);
  const units = new Map(); // band → 書いたコース（null はコースの区別なし）
  table.plans.forEach((plan, j) => {
    checkPlan(plan, table, `${path}.plans[${j}]`, err, precedence);
    if (plan.kind !== 'unit') return;
    const courses = units.get(plan.band) ?? [];
    const course = plan.course ?? null;
    if (courses.includes(course)) err(`${path}.plans[${j}]`, '同じ時間帯・同じコースの単位料金が 2 つあります');
    else if (courses.length && (course === null || courses.includes(null))) {
      err(`${path}.plans[${j}]`, '同じ時間帯に、コースの区別のある単位料金と無い単位料金が並んでいます');
    }
    units.set(plan.band, [...courses, course]);
  });
}

function checkDateRange(item, path, err) {
  for (const key of ['from', 'to']) if (item[key] !== null && item[key] !== undefined && !isDate(item[key])) err(`${path}.${key}`, '実在しない日付です');
  if (isDate(item.from) && isDate(item.to) && item.from > item.to) err(path, 'from が to より後です');
}

function checkSchedule(part, path, err, tableCount, used) {
  if (part.base !== '?') {
    if (part.base >= tableCount) err(`${path}.base`, 'tables に無い番号です');
    used.add(part.base);
  }
  part.periods.forEach((period, i) => {
    const here = `${path}.periods[${i}]`;
    checkDateRange(period, here, err);
    if (period.from === null && i !== 0) err(here, 'from が null の期間は最初にだけ置けます');
    if (period.to === null && i !== part.periods.length - 1) err(here, 'to が null の期間は最後にだけ置けます');
    const before = part.periods[i - 1];
    if (before && (before.to === null || period.from === null || before.to >= period.from)) {
      err(here, '期間が重なっているか、始まりの順に並んでいません');
    }
    const tables = period.table === '?' ? [] : [].concat(period.table);
    for (const index of tables) {
      if (index >= tableCount) err(`${here}.table`, 'tables に無い番号です');
      used.add(index);
    }
    if (period.reason !== undefined && period.table !== '?') err(`${here}.reason`, 'reason は table が "?" の期間にだけ書きます');
  });
}

function checkHours(hours, path, err) {
  const pairs = Object.entries(hours.week ?? {}).map(([key, value]) => [`${path}.week.${key}`, value]);
  (hours.overrides ?? []).forEach((item, i) => {
    pairs.push([`${path}.overrides[${i}].hours`, item.hours]);
    checkDateRange(item, `${path}.overrides[${i}]`, err);
    const before = hours.overrides[i - 1];
    if (before && before.to >= item.from) err(`${path}.overrides[${i}]`, '期間が重なっているか、始まりの順に並んでいません');
  });
  for (const [where, pair] of pairs) {
    if (!Array.isArray(pair)) continue;
    const [open, close] = pair.map(clockToMinutes);
    if (open >= close || close - open > 1440) err(where, '閉店は開店より後で、開店から 24 時間以内です');
  }
}

// 飲み物の注文を思わせる語（web/engine3.js の DRINK_WORDS と同じ）。code other の文にあれば変換の誤り（ENG-01）
const ORDER_DRINK_WORDS = /ドリンク|オーダー|注文|飲み放題/;

// 注文の義務（SPEC.md 5.9）: code unknown は最低額を持たない。unknown と、ほかの義務を並べない（分からないなら 1 つ）。
// 飲み物の注文の義務は one_drink・one_order・unknown で書く。other は金額に関わらない条件（会員証の提示など）だけ（ENG-01）
function checkRequirements(list, path, err) {
  if (!list) return;
  list.forEach((item, i) => {
    if (item.code === 'unknown' && item.min_yen !== undefined) err(`${path}[${i}].min_yen`, 'code unknown の義務に最低額は書きません');
    if (item.code === 'other' && ORDER_DRINK_WORDS.test(String(item.text ?? '').normalize('NFKC'))) {
      err(`${path}[${i}]`, 'code other の義務に飲み物の注文の文があります（one_drink・one_order・unknown で書きます）');
    }
  });
  if (list.length > 1 && list.some((item) => item.code === 'unknown')) err(path, 'code unknown の義務は 1 つだけで書きます');
}

const INFO_REQUIRED = ['name', 'url', 'prefecture', 'address', 'lat', 'lng'];
const INFO_FIELDS = [...INFO_REQUIRED, 'access', 'closed'];

// 料金の行を確かめる。誤りの文の配列を返す（空なら合っている）。
// name: ファイル名（jankara なら店の情報が要る）。idType: 'int' | 'str'。precedence: チェーンの day_precedence の v
export function validateRow(row, { name, idType, precedence = DEFAULT_PRECEDENCE } = {}) {
  const errors = schemaErrors('shop', row);
  if (errors.length) return errors;
  const err = (path, message) => errors.push(`${path}: ${message}`);
  if (idType === 'int' && typeof row.id !== 'number') err('id', '整数の id です');
  if (idType === 'str' && typeof row.id !== 'string') err('id', '文字列の id です');
  if (name === 'jankara') {
    for (const key of INFO_REQUIRED) if (!Object.hasOwn(row, key)) err(key, 'ジャンカラの行には店の情報が要ります');
  } else if (name !== undefined) {
    for (const key of INFO_FIELDS) if (Object.hasOwn(row, key)) err(key, 'ジャンカラ以外の行には店の情報を書きません（chains にあります）');
  }
  if (row.hours) checkHours(row.hours, 'hours', err);
  (row.notices ?? []).forEach((notice, i) => checkDateRange(notice, `notices[${i}]`, err));
  if (row.status === 'unknown') return errors;
  row.tables.forEach((table, i) => checkTable(table, `tables[${i}]`, err, precedence));
  const used = new Set();
  checkSchedule(row.schedule.regular, 'schedule.regular', err, row.tables.length, used);
  if (row.schedule.solo) checkSchedule(row.schedule.solo, 'schedule.solo', err, row.tables.length, used);
  row.tables.forEach((_, i) => { if (!used.has(i)) err(`tables[${i}]`, 'どの schedule からも指されていません'); });
  checkRequirements(row.order_requirements, 'order_requirements', err);
  row.tables.forEach((table, i) => table.plans.forEach((plan, j) => {
    const at = `tables[${i}].plans[${j}]`;
    checkRequirements(plan.order_requirements, `${at}.order_requirements`, err);
    // ドリンクバー込みのプランに、プラン自身の飲み物の注文の義務は書かない（どちらかの読み違い）
    if ((plan.drink_bar ?? row.drink_bar) === true
        && (plan.order_requirements ?? []).some((item) => item.code === 'one_drink' || item.code === 'one_order')) {
      err(at, 'drink_bar が true のプランに 1 ドリンクの注文の義務があります');
    }
  }));
  (row.fees ?? []).forEach((fee, i) => {
    if (fee.per === 'person_unit' && (fee.applies_to ?? ['unit', 'free', 'pack']).some((kind) => kind !== 'unit')) {
      err(`fees[${i}]`, 'person_unit（単位ごと）の料金は applies_to: ["unit"] にします');
    }
  });
  return errors;
}

// 見出し行を確かめる
export function validateHeader(header, name) {
  const errors = schemaErrors('header', header);
  if (errors.length) return errors;
  if (name !== undefined && header.name !== name) errors.push(`name: ${name} のファイルの見出しではありません`);
  const kind = header.name === 'common' ? 'common' : header.name === 'chains' ? 'chains' : 'prices';
  if (header.kind !== kind) errors.push(`kind: ${header.name} は ${kind} です`);
  const idType = header.name === 'jankara' ? 'int' : 'str';
  if (header.id_type !== idType) errors.push(`id_type: ${header.name} は ${idType} です`);
  return errors;
}

// common の 1 行を確かめる
export function validateCommonLine(line) {
  const errors = schemaErrors('common', line);
  if (errors.length) return errors;
  const err = (path, message) => errors.push(`${path}: ${message}`);
  if (line.kind === 'holidays') {
    if (line.id !== `holidays/${line.year}`) err('id', `holidays/${line.year} です`);
    line.dates.forEach((date, i) => {
      if (!isDate(date) || !date.startsWith(`${line.year}-`)) err(`dates[${i}]`, `${line.year} 年の実在する日付です`);
      if (i && line.dates[i - 1] >= date) err(`dates[${i}]`, '昇順に並べます');
    });
    if (!isDate(line.retrieved)) err('retrieved', '実在しない日付です');
  } else if (line.kind === 'seasons') {
    line.seasons.forEach((season, i) => {
      for (const key of ['from', 'to']) if (!isMonthDay(season[key])) err(`seasons[${i}].${key}`, '実在しない月日です');
    });
    if (new Set(line.seasons.map((season) => season.id)).size !== line.seasons.length) err('seasons', '同じ id があります');
  } else if (line.kind === 'chain') {
    if (line.id !== `chain/${line.name}`) err('id', `chain/${line.name} です`);
    for (const [key, rule] of Object.entries(line.rules)) {
      if (rule !== 'unknown' && !isDate(rule.checked)) err(`rules.${key}.checked`, '実在しない日付です');
    }
    const customers = line.rules.customers;
    if (customers !== 'unknown') {
      for (const [from, to] of Object.entries(customers.v.map)) {
        if (customers.v.classes.includes(from)) err('rules.customers.v.map', `${from} はチェーンにある区分なので置き換えません`);
        if (!customers.v.classes.includes(to)) err('rules.customers.v.map', `${to} はチェーンに無い区分です`);
      }
    }
    const precedence = line.rules.day_precedence;
    if (precedence !== 'unknown' && new Set(precedence.v.flat()).size !== precedence.v.flat().length) {
      err('rules.day_precedence.v', '同じ属性を 2 つの段に書きません');
    }
  }
  return errors;
}

// manifest を確かめる（SPEC 2 章）
export function validateManifest(manifest) {
  const errors = schemaErrors('manifest', manifest);
  if (errors.length) return errors;
  if (manifest.rev < manifest.published_at) errors.push('rev: published_at 以上です（max(前の rev + 1, published_at)）');
  for (const [name, entry] of Object.entries(manifest.files)) {
    if (entry.seq > manifest.rev) errors.push(`files.${name}.seq: rev 以下です`);
    // fresh は本体の店の行に 1 文字ずつ（common・chains は空）。長さが違えば、どの文字がどの店か分からない
    if (kindOf(name) !== 'prices') {
      if (entry.fresh !== '') errors.push(`files.${name}.fresh: common・chains は "" です`);
    } else if (entry.fresh.length !== entry.count) {
      errors.push(`files.${name}.fresh: 長さ ${entry.fresh.length} が count ${entry.count} と違います（店の行に 1 文字ずつ）`);
    }
    for (const [base, info] of Object.entries(entry.d ?? {})) {
      if (Number(base) >= entry.seq) errors.push(`files.${name}.d.${base}: seq より前の版です`);
      if (info.xz * 2 >= entry.xz) errors.push(`files.${name}.d.${base}: 差分の xz は本体の xz の半分未満です`);
    }
  }
  return errors;
}

// manifest の fresh → 行ごとの「checked_at の日から何日前か」（"-" は null）。読む側の手本（SPEC 2.3）
export function freshDays(fresh) {
  if (typeof fresh !== 'string' || !/^[0-9a-z-]*$/.test(fresh)) throw new TypeError('fresh は 0-9・a-z・- の文字列です');
  return [...fresh].map((char) => (char === '-' ? null : parseInt(char, 36)));
}

// ---- 本体（JSON Lines）の読み書き ----

const kindOf = (name) => (name === 'common' ? 'common' : name === 'chains' ? 'chains' : 'prices');

export function headerFor(name) {
  return { format: FORMAT, kind: kindOf(name), name, schema: SCHEMA, id_type: name === 'jankara' ? 'int' : 'str' };
}

function lineErrors(kind, row, options) {
  if (kind === 'common') return validateCommonLine(row);
  if (kind === 'chains') return schemaErrors('chains', row);
  return validateRow(row, options);
}

function commonSetErrors(rows) {
  const errors = [];
  for (const id of ['settings', 'seasons']) if (!rows.some((row) => row.id === id)) errors.push(`${id}: 行が要ります`);
  const years = rows.filter((row) => row.kind === 'holidays').map((row) => row.year).sort((a, b) => a - b);
  if (!years.length) errors.push('holidays: 1 年以上要ります');
  years.forEach((year, i) => { if (i && year !== years[i - 1] + 1) errors.push(`holidays/${year}: 年が続いていません`); });
  return errors;
}

// 本体の文字列を確かめる。{errors, header, rows}。precedenceFor(name) でチェーンの優先を渡せる
// 小数を書ける欄（料金の行と chains の行の最上位の緯度・経度。SPEC 3.1。format.py の COORD_KEYS）
const COORD_KEYS = new Set(['lat', 'lng']);
const NO_KEYS = new Set();

// 1 行の文字の検査。JSON.parse の後では見えないもので、公開の組み直し（format.py の rebuild）が誤りにするもの（C7-03〜05）:
// 同じ object に同じキーが 2 つ、整数でない数の書き方（小数点・指数。"1.0"・"1e9"・"-0.0"。floatKeys の最上位の欄だけは許す）、
// 対になっていないサロゲート（キー・値の文字列）。line は JSON.parse に通った 1 行。誤りの文の配列を返す（同じ文は 1 つ）。
// 再帰しない（深い入れ子でも投げない）
export function rawLineProblems(line, { floatKeys = NO_KEYS } = {}) {
  const problems = new Set();
  const stack = []; // object は {keys, key, expectKey}、配列は null
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '{') {
      stack.push({ keys: new Set(), key: null, expectKey: true });
      i += 1;
    } else if (c === '[') {
      stack.push(null);
      i += 1;
    } else if (c === '}' || c === ']') {
      stack.pop();
      i += 1;
    } else if (c === ',') {
      if (stack.at(-1)) stack.at(-1).expectKey = true;
      i += 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') j += line[j] === '\\' ? 2 : 1;
      const text = JSON.parse(line.slice(i, j + 1));
      if (!text.isWellFormed()) problems.add('対になっていないサロゲートがあります');
      const top = stack.at(-1);
      if (top?.expectKey) {
        if (top.keys.has(text)) problems.add(`同じキー ${JSON.stringify(text).slice(0, 60)} が 2 つあります`);
        top.keys.add(text);
        top.key = text;
        top.expectKey = false;
      }
      i = j + 1;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i + 1;
      while (j < line.length && '0123456789.eE+-'.includes(line[j])) j += 1;
      const token = line.slice(i, j);
      const coord = stack.length === 1 && stack[0] !== null && floatKeys.has(stack[0].key);
      if (/[.eE]/.test(token) && !coord) problems.add(`整数でない数の書き方があります（${token.slice(0, 30)}）`);
      i = j;
    } else {
      i += 1;
    }
  }
  return [...problems];
}

export function checkLines(text, { name, precedence } = {}) {
  const errors = [];
  if (!text.endsWith('\n')) errors.push('最後の行も改行で終わります');
  if (text.startsWith('﻿')) errors.push('BOM を付けません');
  if (text.includes('\r')) errors.push('改行は LF だけです');
  const lines = text.replace(/\n$/, '').split('\n');
  let header;
  const rows = [];
  let floatKeys = NO_KEYS;
  lines.forEach((line, i) => {
    if (Buffer.byteLength(line) > LIMITS.lineBytes) errors.push(`${i + 1} 行目: 1 MiB を超えています`);
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      errors.push(`${i + 1} 行目: JSON として読めません（${error.message}）`);
      return;
    }
    if (i === 0) {
      header = value;
      floatKeys = isObject(header) && ['prices', 'chains'].includes(kindOf(header.name)) ? COORD_KEYS : NO_KEYS;
    } else {
      rows.push(value);
    }
    errors.push(...rawLineProblems(line, { floatKeys: i === 0 ? NO_KEYS : floatKeys }).map((message) => `${i + 1} 行目: ${message}`));
  });
  if (!header) return { errors: [...errors, '見出し行がありません'], header, rows };
  errors.push(...validateHeader(header, name).map((message) => `1 行目 ${message}`));
  const kind = kindOf(header.name);
  const options = { name: header.name, idType: header.id_type, precedence };
  rows.forEach((row, i) => {
    errors.push(...lineErrors(kind, row, options).map((message) => `${i + 2} 行目（id ${JSON.stringify(row?.id)}） ${message}`));
    if (i && isObject(row) && isObject(rows[i - 1])) {
      try {
        if (compareIds(rows[i - 1].id, row.id) >= 0) errors.push(`${i + 2} 行目: id の順に並んでいないか、同じ id があります`);
      } catch (error) {
        errors.push(`${i + 2} 行目: ${error.message}`);
      }
    }
  });
  if (!rows.length) errors.push('店の行がありません（配る店が無ければ manifest に載せません）');
  if (rows.length > LIMITS.count) errors.push('行が多すぎます');
  if (kind === 'common') errors.push(...commonSetErrors(rows));
  return { errors, header, rows };
}

// 料金の 1 行の誤り（検査・書けない値・1 行の大きさ）。空なら書ける
function priceRowProblems(row, options) {
  try {
    const errors = validateRow(row, options);
    if (errors.length) return errors;
    if (Buffer.byteLength(canonicalJson(row)) > LIMITS.lineBytes) return ['1 行が 1 MiB を超えています'];
    return [];
  } catch (error) {
    return [`検査できません（${error?.message ?? error}）`];
  }
}

// 置き換えの行に写してよい欄。店の情報（ジャンカラの行に必須）を先に、ほかは 1 つずつ写して検査に通るものだけ残す
const KEEP_IN_FALLBACK = Object.freeze(['hours', 'changed_at', 'price_hint', 'notices', 'notes']);

// 検査に通らない料金の行を、その店だけ status unknown・reason conversion_error の行にする（SPEC.md 2.4・5.1）。
// 金額・表・注文の条件は写さない（誤った行の中身を確定として出さない）
export function conversionErrorRow(row, problems, options = {}) {
  const fallback = { id: row.id, status: 'unknown', reason: 'conversion_error' };
  const detail = `${problems.length} 件: ${problems[0] ?? ''}`;
  fallback.detail = [...detail].slice(0, 200).join('');
  const passes = (candidate) => !priceRowProblems(candidate, options).length;
  const info = Object.fromEntries(INFO_FIELDS.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));
  let out = Object.keys(info).length && passes({ ...fallback, ...info }) ? { ...fallback, ...info } : fallback;
  for (const key of KEEP_IN_FALLBACK) {
    if (row[key] === undefined) continue;
    const candidate = { ...out, [key]: row[key] };
    if (passes(candidate)) out = candidate;
  }
  return out;
}

// 本体を書く（build/v3/<name>.jsonl）。rows は id の順に並べ直す。
// 料金の本体（kind prices）で、検査に通らない店の行は、その店だけ conversionErrorRow に置き換えて残りを書き、
// ::warning:: で知らせる（1 店の誤りでチェーン全体を端末から消さない。SPEC.md 2.4）。置き換えた id は replaced で返す。
// strict なら置き換えずに例外を投げる（試験で変換の誤りを見つけるため）。
// 本体の形の誤り（見出し・id の並び・同じ id・店が 0 行）と、common・chains の誤りは、書かずに例外を投げる。
// 公開（publish_v3）はこれを読み直し、Python で同じ決まりのバイト列に書き直してから sha256 を取る
export function writeLines(path, name, rows, { precedence, strict = false, log = console.log } = {}) {
  const header = headerFor(name);
  const replaced = [];
  let checkedRows = rows;
  if (header.kind === 'prices' && !strict) {
    const options = { name, idType: header.id_type, precedence };
    checkedRows = rows.map((row) => {
      if (!isObject(row) || (typeof row.id !== 'string' && typeof row.id !== 'number')) return row;
      const problems = priceRowProblems(row, options);
      if (!problems.length) return row;
      replaced.push({ id: row.id, problem: problems[0] });
      return conversionErrorRow(row, problems, options);
    });
  }
  const sorted = [...checkedRows].sort((a, b) => compareIds(a.id, b.id));
  const text = [header, ...sorted].map((value) => `${canonicalJson(value)}\n`).join('');
  const { errors } = checkLines(text, { name, precedence });
  if (errors.length) {
    const shown = errors.slice(0, 20).join('\n  ');
    throw new Error(`${name}: 本体に誤りがあるので書きません（${errors.length} 件）\n  ${shown}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, text, 'utf8');
  renameSync(temp, path);
  if (replaced.length) {
    const shown = replaced.slice(0, 5).map((item) => `${JSON.stringify(item.id)}（${item.problem}）`).join(' / ');
    log(`::warning::${name}: 検査に通らない ${replaced.length} 店を conversion_error（不明）にして書きました: ${shown}${replaced.length > 5 ? ' ほか' : ''}`);
  }
  return { count: sorted.length, bytes: Buffer.byteLength(text), replaced: replaced.map((item) => item.id).sort(compareIds) };
}

export function readLines(path, options = {}) {
  const result = checkLines(readFileSync(path, 'utf8'), options);
  if (result.errors.length) throw new Error(`${path}: ${result.errors.slice(0, 20).join(' / ')}`);
  return { header: result.header, rows: result.rows };
}

// ---- コマンド ----

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...files] = process.argv.slice(2);
  if (command !== 'check' || !files.length) {
    console.error('使い方: node scripts/v3/lib.mjs check <本体.jsonl | manifest.json>...');
    process.exit(2);
  }
  let failed = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const errors = file.endsWith('.jsonl') ? checkLines(text).errors : validateManifest(JSON.parse(text));
    if (errors.length) {
      failed += 1;
      console.log(`${file}: 誤り ${errors.length} 件`);
      for (const message of errors.slice(0, 50)) console.log(`  ${message}`);
    } else {
      console.log(`${file}: ok`);
    }
  }
  process.exit(failed ? 1 : 0);
}
