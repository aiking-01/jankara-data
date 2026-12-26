// ジャンカラの v3 変換。source/prices.json（scripts/update_prices.py の出力）→ build/v3/jankara.jsonl。
// 仕様の正は schema/v3/SPEC.md（5 章と 10.1）と jankara/docs/report/06-integrated-design.md の 2 章。
// 変換は通信しない。出力は元データ（店の記録と、その店を読んだ日 checked_at）だけで決まり、変換する日（today）に依らない
// （同じ元データなら毎日の本体がバイト単位で同じ。SPEC 5.8「変換した日」）。年の書かれていない告知の日付は、店を読んだ日を起点に
// 読む（読んだ日以降に終わる最初の季節）。季節が終わっても、読み直すまでその季節の期間を残す（過去の期間は先の日の金額を変えない）。
// today を使うのは、店に checked_at も元データの updated_at も無いときの「読んだ日」の代わりだけ。
//
// 使い方: node scripts/v3/jankara.mjs [--source source/prices.json] [--out build/v3/jankara.jsonl] [--today YYYY-MM-DD]
//
// 大原則: 料金を推測しない。公式から確定できないものは "?"（セル・期間）か、店ごと unknown にする。
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ATTRS, CUSTOMERS, UNITS, WEEK,
  addDays, canonicalJson, categoryOf, clockToMinutes, completeRows, dedupeTables, isDate, jstDate, mergePeriods,
  labelToDays, minutesToClock, parseClock, parseLastEntry, parseWindow, rowsFromV2, unknownOrder, validateRow, weekdayOf, writeLines,
} from './lib.mjs';
import { loadPolicies, nationalHolidays } from './common.mjs';
import { loadSeen } from './megabig.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

// 店ごとの変換の失敗。reason は SPEC.md 8 章の店の理由、detail は画面に出さない内部の理由
export class Problem extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}

const norm = (text) => String(text ?? '').normalize('NFKC');
const compact = (text) => norm(text).replace(/\s+/g, '');
const short = (text) => String(text).slice(0, 200);

// ---- 告知の文（特別料金の期間）----

// update_prices.py の ALERT_WORDS と同じ語
const ALERT_WORDS = /特別料金|年末年始|お盆|GW|ゴールデンウィーク|繁忙|特定日/;

const KANJI_WEEK = { 月: 'mon', 火: 'tue', 水: 'wed', 木: 'thu', 金: 'fri', 土: 'sat', 日: 'sun' };

// 「12月の金土日、12月21日～1月3日は年末年始料金を適用いたします。」→ {name, items}。読めなければ null。
// 読める型: 「<項目>(、<項目>)*は<…料金>を適用(いたします)」。項目は「N月の<曜日>」「M月D日」「M月D日～(N月)E日」。
// 「M/D」は「M月D日」と同じに読む（「12/21～1/3」）。日付のすぐ後の曜日の括弧（「(金)」「（金・祝前日）」）は読み飛ばす。
// 推測しない: 型に当たらない文は null（呼び出し側が店を unknown にする）
export function parseNoticeSentence(sentence) {
  const text = compact(sentence).replace(/^※+/, '').replace(/[。.]+$/, '')
    .replace(/(?<=\d日|\d)\([月火水木金土日祝休前・曜]+\)/g, '')
    .replace(/(?<!\d)(\d{1,2})\/(\d{1,2})(?![\d/])/g, '$1月$2日');
  const match = /^(.+)は([^は]+?料金)を(?:適用|実施)(?:いたします|致します|します)?$/.exec(text);
  if (!match) return null;
  const items = [];
  for (const raw of match[1].split(/[、,，]|および|及び/)) {
    let m = /^(\d{1,2})月の((?:[月火水木金土日]・?)+)(?:曜日)?$/.exec(raw);
    if (m) {
      items.push({ type: 'weekdays', month: Number(m[1]), days: new Set([...m[2].replace(/・/g, '')].map((k) => KANJI_WEEK[k])) });
      continue;
    }
    m = /^(\d{1,2})月(\d{1,2})日(?:[~〜～ー−-](?:(\d{1,2})月)?(\d{1,2})日)?$/.exec(raw);
    if (!m) return null;
    const m1 = Number(m[1]);
    const d1 = Number(m[2]);
    const hasEnd = m[4] !== undefined;
    const d2 = hasEnd ? Number(m[4]) : d1;
    // 終わりの月を省いた範囲は、日が戻れば翌月（「12月28日～4日」は 1 月 4 日まで。CONVA-05）
    let m2 = m1;
    if (m[3] !== undefined) m2 = Number(m[3]);
    else if (d2 < d1) m2 = (m1 % 12) + 1;
    items.push({ type: 'range', m1, d1, m2, d2 });
  }
  if (!items.length) return null;
  return { name: match[2], items };
}

const pad = (n) => String(n).padStart(2, '0');

// 項目を、年 y を基準にした日付の集合にする。実在しない日付があれば null。
// wrap: 季節が秋〜冬に始まる文（10 月以降の項目がある）のとき、1〜3 月だけの項目は翌年
function occurrence(item, y, wrap) {
  if (item.type === 'weekdays') {
    const year = y + (wrap && item.month <= 3 ? 1 : 0);
    const dates = [];
    for (let day = 1; day <= 31; day += 1) {
      const date = `${year}-${pad(item.month)}-${pad(day)}`;
      if (!isDate(date)) break;
      if (item.days.has(weekdayOf(date))) dates.push(date);
    }
    return { dates, end: `${year}-${pad(item.month)}-${pad(daysIn(year, item.month))}` };
  }
  const crossing = item.m2 < item.m1 || (item.m2 === item.m1 && item.d2 < item.d1);
  const shift = wrap && item.m1 <= 3 && !crossing ? 1 : 0;
  const from = `${y + shift}-${pad(item.m1)}-${pad(item.d1)}`;
  const to = `${y + shift + (crossing ? 1 : 0)}-${pad(item.m2)}-${pad(item.d2)}`;
  if (!isDate(from) || !isDate(to)) return null;
  const dates = [];
  for (let date = from; date <= to; date = addDays(date, 1)) dates.push(date);
  return { dates, end: to };
}

function daysIn(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// 文の項目を、店を読んだ日（readDate。日本時間 YYYY-MM-DD）以降に終わる最初の年の日付にする。{dates, from, to} か null。
// 項目の年は、まとめて 1 つの季節の年（y）で決める。読んだ日 2027-01-02 なら 2026-12-21〜2027-01-03 の季節。
// 変換する日ではなく読んだ日で決めるので、季節が終わっても読み直すまで同じ季節のまま（変換する日で本体を変えない）
// ranged: 「N月の<曜日>」でなく、日付（「M月D日」「M月D日～」）で書かれた日（noticeTab が使う）
export function resolveNotice(parsed, readDate) {
  const wrap = parsed.items.some((item) => (item.type === 'weekdays' ? item.month : item.m1) >= 10);
  const thisYear = Number(readDate.slice(0, 4));
  let chosen = null;
  for (const y of [thisYear - 1, thisYear, thisYear + 1]) {
    const occurrences = parsed.items.map((item) => occurrence(item, y, wrap));
    if (occurrences.some((o) => o === null || !o.dates.length)) return null;
    chosen = occurrences;
    if (occurrences.reduce((max, o) => (o.end > max ? o.end : max), '') >= readDate) break;
  }
  const dates = [...new Set(chosen.flatMap((o) => o.dates))].sort();
  const ranged = chosen.filter((_, i) => parsed.items[i].type === 'range').flatMap((o) => o.dates);
  return { dates, from: dates[0], to: dates.at(-1), ranged };
}

// 日付を含む文（「12月24日」「12/24」「12月の金土日」）。料金・告知の語が無くても捨てない（CONV2-01）
const DATED = /\d{1,2}月|\d{1,2}\/\d{1,2}/;
// 料金・告知の語の無い日付つきの文で、その日の料金・プランが通常と同じか決まらない日の名前（期間の label になる）。
// この名前の日は、期間タブの表にかかわらず "?"（休止中のプラン・短い営業時間は表から読めない。STABLE-01）
const DATED_NAME = '告知のある日';
// 曜日の括弧（「(木)」「（土・日）」「（金・祝前日）」）
const WEEKDAY_PAREN = /[(（][月火水木金土日祝休前・曜]+[)）]/g;
// 「※1月4日以降は通常料金です。」「※1月4日以降は通常営業となります。」「1/4より通常営業いたします」: 日付はあるが、通常に戻る日を
// 言うだけで特別な日を作らない。文の全体が「<前置き><日付>(以降|から|より)は?<通常に戻る終わり>」の文に限る。前置きは数字を含まない語で、
// 日付はその 1 つだけ（「12月31日は22時閉店、1月4日以降は通常営業」を読み捨てない。STABLE-04）。終わりは通常に戻る意味の言い方だけ
// （「通常料金です」「通常営業となります」「通常料金に戻ります」「通常どおり営業いたします」「通常料金にて営業いたします」など）。
// 「通常営業時間を短縮」「通常営業を休止」「通常どおりの営業ができません」「通常料金と異なります」は当たらない（data-1）
const RESUME_TAIL = String.raw`(?:通常料金(?:です|となります|になります|に戻ります|へ戻ります|(?:にて|で)営業(?:いたします|致します|します))`
  + String.raw`|通常営業(?:です|となります|になります|に戻ります|へ戻ります|いたします|致します|します|を再開(?:いたします|致します|します))`
  + String.raw`|通常(?:どおり|通り)(?:です|となります|になります|に戻ります|営業(?:いたします|致します|します)|の(?:営業|料金)(?:です|となります|になります|に戻ります)))`;
const RESUME_PLAIN = new RegExp(String.raw`^[^\d]*(?:\d{1,2}月\d{1,2}日|\d{1,2}\/\d{1,2})(?:以降|から|より)は?${RESUME_TAIL}$`);
// 通常に戻る文にしない語（営業の変更・休み・時間の告知）。文の終わりの決まりと重ねて守る
const NOT_RESUME = /短縮|変更|休止|休業|ません|閉店|時間|異な/;
const dateTokens = (text) => (text.match(/\d{1,2}月|\d{1,2}\/\d{1,2}/g) ?? []).length;

// 通常に戻る日だけを言う文（期間を作らない）。告知の語のある文は除く
export function isResumeSentence(sentence) {
  const t = compact(sentence).replace(/^※+/, '').replace(WEEKDAY_PAREN, '').replace(/[。.]+$/, '');
  if (ALERT_WORDS.test(t) || NOT_RESUME.test(t) || dateTokens(t) !== 1) return false;
  return RESUME_PLAIN.test(t);
}

// 日付の並び（文の頭か、数字も「年」も無い前置きの後）。項目は「M月D日」「D日」（前の月）「M月D日～(N月)E日」「M/D」「M/D～(N/)E」
// 「D」（前が M/D のとき）「N月の<曜日>」。区切りは「・」「、」「および」
const DATE_ITEM = String.raw`(?:\d{1,2}月の(?:[月火水木金土日]・?)+(?:曜日)?|(?:\d{1,2}月)?\d{1,2}日(?:[~〜～ー−-](?:\d{1,2}月)?\d{1,2}日)?|\d{1,2}\/\d{1,2}(?:[~〜～ー−-](?:\d{1,2}\/)?\d{1,2})?|\d{1,2}(?![\d月日/]))`;
// 月の日数（日の並びの翌月の判定だけに使う。2 月は 29 日）
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DATE_LIST = new RegExp(String.raw`^${DATE_ITEM}(?:(?:[、,，・]|および|及び)${DATE_ITEM})*`);

// 料金・告知の語の無い日付つきの文（「12月24日・25日はフリータイムのご利用を休止いたします。」「12月31日（木）は22:00閉店となります。」
// 「12月31日の営業時間は22:00まで」「12/24・25は…」「12月20日～1月5日の期間は…」「誠に勝手ながら、12月31日は…」）→ {name, items}。
// 読める型: 「<前置き><日付の並び>(は|の<数字の無い語>は)<日付の無い残り>」。前置きは数字と「年」を含まない語（「来年」「2026年」は読まない）。
// 曜日の括弧（「（木）」）は除く。型に当たらなければ null（呼び出し側が店を unknown にする。推測しない）。
// 「12月24日頃は」「12月24日より」「12月下旬」・残りに別の日付のある文（「12月31日は…、1月1日は…」）は読まない
export function parseDatedSentence(sentence) {
  const text = compact(sentence).replace(/^※+/, '').replace(/[。.]+$/, '').replace(WEEKDAY_PAREN, '');
  const start = text.search(/\d/);
  if (start < 0 || text.slice(0, start).includes('年')) return null;
  const listMatch = DATE_LIST.exec(text.slice(start));
  if (!listMatch) return null;
  const after = text.slice(start + listMatch[0].length);
  const link = /^(?:は|の[^\d]*?は)/.exec(after);
  if (!link) return null;
  if (/\d{1,2}月|\d{1,2}\/\d{1,2}|\d{1,2}日/.test(after.slice(link[0].length))) return null;
  const head = listMatch[0];
  const items = [];
  let month = null;
  let lastDay = null; // 前の項目の（終わりの）日。月を省いた日が戻れば翌月（data-6）
  let slash = false; // 前の項目が M/D の書き方か（「12/24・25」の 25 は前の月）
  const dateRe = /^(?:(\d{1,2})月)?(\d{1,2})日(?:[~〜～ー−-](?:(\d{1,2})月)?(\d{1,2})日)?$/;
  const slashRe = /^(\d{1,2})\/(\d{1,2})(?:[~〜～ー−-](?:(\d{1,2})\/)?(\d{1,2}))?$/;
  const bareRe = /^()(\d{1,2})$/;
  for (const piece of head.split(/[、,，]|および|及び/)) {
    const week = /^(\d{1,2})月の((?:[月火水木金土日]・?)+)(?:曜日)?$/.exec(piece);
    if (week) {
      month = Number(week[1]);
      lastDay = null;
      slash = false;
      items.push({ type: 'weekdays', month, days: new Set([...week[2].replace(/・/g, '')].map((k) => KANJI_WEEK[k])) });
      continue;
    }
    for (const raw of piece.split('・')) {
      let m = dateRe.exec(raw);
      if (m) slash = false;
      else if ((m = slashRe.exec(raw))) slash = true;
      else if (slash) m = bareRe.exec(raw);
      if (!m) return null;
      if (m[1] === '') m[1] = undefined;
      if (m[1] !== undefined) month = Number(m[1]);
      if (month === null) return null;
      const d1 = Number(m[2]);
      // 月を省いた日が前の日より小さい（「12月31日、1日」）: 前の日から 7 日以内なら翌月（範囲の「12月28日～4日」と同じ決まり）。
      // それより離れて戻る並び（「12月24日、1日」。翌月か書き順の入れ替わりか決まらない）は読まない
      if (m[1] === undefined && lastDay !== null && d1 < lastDay) {
        if (month < 1 || month > 12 || MONTH_DAYS[month - 1] - lastDay + d1 > 7) return null;
        month = (month % 12) + 1;
      }
      const m1 = month;
      if (m[4] === undefined) {
        items.push({ type: 'range', m1, d1, m2: m1, d2: d1 });
        lastDay = d1;
        continue;
      }
      const d2 = Number(m[4]);
      let m2 = m1;
      if (m[3] !== undefined) m2 = Number(m[3]);
      else if (d2 < d1) m2 = (m1 % 12) + 1;
      month = m2;
      lastDay = d2;
      items.push({ type: 'range', m1, d1, m2, d2 });
    }
  }
  const months = items.flatMap((item) => (item.type === 'weekdays' ? [item.month] : [item.m1, item.m2]));
  if (!items.length || months.some((value) => value < 1 || value > 12)) return null;
  return { name: DATED_NAME, items };
}

// 店の告知の文 → {days: Map(日付 → 料金の名前), notices: [{text, from, to}], fees}。告知が無ければ null。
// fees: 料金の告知の日だけの Map(日付 → {names: その日に当たる料金の名前の集合, ranged: 日付で書かれた日か})（noticeTab が使う）
// 期間として読む文: 告知の語（ALERT_WORDS）か「料金」を含む文（語に無い名前の特別料金も読む。CONVA-06）と、
// 料金・告知の語は無いが日付を含む文（休止・閉店の告知など。その日を "?" にする。CONV2-01）。日付も語も無い文だけを読まない。
// period_undatable にする店: 告知を読めていない（alert_texts が配列でない。料金の欄が無いなど。M1SILENT-02）、
// 告知の語（alerts）があるのに文が無い、期間の文・日付つきの文を読めない、文が読点で切れた断片（タグで切れた文の後ろだけを読まない。CONVA-01）
// readDate は店を読んだ日（readDateOf）
export function readSeasons(shop, readDate) {
  const alerts = shop.alerts ?? [];
  if (!Array.isArray(shop.alert_texts)) {
    throw new Problem('period_undatable', '告知の文が残っていない（料金の欄の告知を読めていない記録）');
  }
  const sentences = [];
  const dated = []; // 料金・告知の語の無い日付つきの文
  for (const sentence of shop.alert_texts) {
    const text = compact(sentence);
    if (!text) continue;
    if (/^[、，,]|[、，,]$/.test(text)) throw new Problem('period_undatable', short(`告知の文が途中で切れている: ${sentence}`));
    if (isResumeSentence(text)) continue;
    if (ALERT_WORDS.test(text) || text.includes('料金')) sentences.push(sentence);
    else if (DATED.test(text)) dated.push(sentence);
  }
  if (!sentences.length && !dated.length) {
    if (alerts.length) throw new Problem('period_undatable', short(`告知の語 ${alerts.join('・')} があるが、告知の文が残っていない`));
    return null;
  }
  const days = new Map();
  const fees = new Map();
  const notices = [];
  for (const sentence of [...sentences, ...dated]) {
    const parsed = sentences.includes(sentence) ? parseNoticeSentence(sentence) : parseDatedSentence(sentence);
    const resolved = parsed && resolveNotice(parsed, readDate);
    if (!resolved) throw new Problem('period_undatable', short(`告知の日付を読めない: ${sentence}`));
    // 告知のある日（日付つきの文）の印は、同じ日の料金の名前より優先する（料金の名前で消すと、タブの表で確定にしてしまう。STABLE-01）
    for (const date of resolved.dates) if (parsed.name === DATED_NAME || !days.has(date)) days.set(date, parsed.name);
    if (parsed.name !== DATED_NAME) {
      for (const date of resolved.dates) {
        const fee = fees.get(date) ?? { names: new Set(), ranged: false };
        fee.names.add(parsed.name);
        if (resolved.ranged.includes(date)) fee.ranged = true;
        fees.set(date, fee);
      }
    }
    notices.push({ text: String(sentence).trim().replace(/(?:いたします|致します|します)?。?$/, ''), from: resolved.from, to: resolved.to });
  }
  for (const word of alerts) {
    if (!sentences.some((sentence) => norm(sentence).includes(word))) {
      throw new Problem('period_undatable', short(`告知の語 ${word} の文が残っていない`));
    }
  }
  return { days, notices, fees };
}

// 連続する日（同じ名前）の並び → [{from, to, name}]
export function runsOf(days) {
  const runs = [];
  for (const date of [...days.keys()].sort()) {
    const name = days.get(date);
    const last = runs.at(-1);
    if (last && last.name === name && addDays(last.to, 1) === date) last.to = date;
    else runs.push({ from: date, to: date, name });
  }
  return runs;
}

// ---- 表（v2 の表の並び → v3 の表 1 つ）----

const sameJson = (a, b) => canonicalJson(a) === canonicalJson(b);

// 同じ中身の表を 1 つにする（今の元データは期間タブの表が 3 重に並ぶ店がある）。
// それでも同じ欄の名前（band）が重なれば、タブごとに違う表が混ざっている
function uniqueTables(list, reason) {
  const out = [];
  for (const table of list ?? []) if (!out.some((seen) => sameJson(seen, table))) out.push(table);
  const names = out.map((table) => table.band);
  if (new Set(names).size !== names.length) {
    throw new Problem(reason, short(`同じ欄（${names.find((n, i) => names.indexOf(n) !== i)}）の表が内容違いで並んでいる`));
  }
  return out;
}

// 1 名様に通常の表の金額を写してよいか（SPEC 5.8・6.4 の規則 solo: overlay）。規則が無い・ほかの値・店を読んだ日が根拠の期限（expires）を
// 過ぎている記録は写さず "?" にする（古い根拠で確定を名乗らない。common.mjs は同じ期限の翌日から規則を unknown にする）。
// 期限は変換した日ではなく、店を最後に確かめた日（読んだ日と source/seen.json の新しいほう）と比べる: 出力が変換した日に依らない決まりを保つ。
// 中身が前と同じ店は元データの checked_at が前のまま戻るので（select_changes.py）、読んだ日だけでは期限の後もずっと写し続ける
const SOLO_UNPROVEN = Symbol('solo-unproven');
let soloRuleCache;
export function jankaraSoloRule() {
  soloRuleCache ??= loadPolicies().chains.jankara?.rules.solo ?? 'unknown';
  return soloRuleCache;
}
export const soloCopyProven = (rule, confirmed) => rule?.v === 'overlay' && isDate(rule.expires) && confirmed <= rule.expires;

// 1 名様の表: 1 名様の欄に載る時間帯（欄の名前が同じ表）だけを差し替え、ほかは通常の表を写す（SPEC 5.8、チェーンの規則 solo: overlay）。
// 欄の名前が違っても、1 名様の欄に同じ名前・同じ時間（hours）のプランがあれば、それは 1 名様の欄に載るプランなので、通常の欄の
// そのプランは写さない（スーパージャンカラあべの 253 番: 通常は「朝フリータイム」の欄、1 名様は「朝」の欄の中に朝フリータイム 5時～10時。
// 写すと同じプランが 2 つ重なり、店ごと不明になっていた）。名前か時間が違えば今までどおり写す（重なれば buildTable が不明にする）
// proven が false（規則の根拠の期限が切れた。soloCopyProven）なら、写したプランに印（SOLO_UNPROVEN）を付け、全セルを "?" にする（buildPlan）
function overlay(regular, solo, proven) {
  const byBand = new Map(solo.map((table) => [table.band, table]));
  const soloPlans = new Set(solo.flatMap((table) => table.plans.map((plan) => canonicalJson([plan.name, plan.hours]))));
  const out = [];
  for (const table of regular) {
    if (byBand.has(table.band)) {
      out.push(byBand.get(table.band));
      continue;
    }
    const plans = table.plans.filter((plan) => !soloPlans.has(canonicalJson([plan.name, plan.hours])));
    if (!proven && plans.length) out.push({ ...table, plans, [SOLO_UNPROVEN]: true });
    else if (plans.length === table.plans.length) out.push(table);
    else if (plans.length) out.push({ ...table, plans });
  }
  const known = new Set(regular.map((table) => table.band));
  for (const table of solo) if (!known.has(table.band)) out.push(table);
  return out;
}

const orderCustomers = (labels) => {
  const unknown = labels.filter((label) => !CUSTOMERS.includes(label));
  if (unknown.length || !labels.length) throw new Problem('unreadable', short(`知らない区分: ${unknown.join(',') || '(なし)'}`));
  return CUSTOMERS.filter((label) => labels.includes(label));
};

// 行: v2 の「平日」「土日祝」などを days にする。全区分が null の行は公式の「－」（提供なし）、
// 一部だけ null の行は、読めないセルを "?" にする（元データは「－」と読めないを区別していない）
const UNREAD_DAY_LABEL = '不明: 曜日の表記を読めない: ';
const unreadDays = (plan) => short(`曜日の表記を読めない: ${plan.days.map((day) => day.day).join('・')}`);
function planRows(plan, customers) {
  // 時間の欄だけあって金額の行が無いプラン（CONVA-07）は表にできない
  if (!Array.isArray(plan.days) || !plan.days.length) throw new Problem('unreadable', short(`金額の行が無いプラン: ${plan.name}`));
  const rows = rowsFromV2(plan.days, customers, { nullAs: '?' });
  if (!rows) throw new Problem('unreadable', unreadDays(plan));
  plan.days.forEach((day, i) => {
    const values = customers.map((customer) => day.prices?.[customer]);
    if (values.every((value) => value === null)) rows[i].prices = customers.map(() => null);
  });
  return completeRows(rows, '?');
}

// 読めないプラン（全部のセルを "?" にしたもの）。表の注記（applyNote）は、行を足さずに素通りする
const UNKNOWN_PLANS = new WeakSet();

// 曜日の表記を読めないので不明にしたプラン。表の全部のプランが不明になるときは、店ごと不明にする（buildTable）
const UNREAD_DAY_PLANS = new WeakSet();

// 読めないプランの行（SPEC 5.8・9.6 のセル "?"）。曜日を推測せず、1 行の rest に全区分 "?"。label に理由を残す（表示用）
function unknownRows(reason, customers) {
  return [{ label: short(`不明: ${reason}`), days: ['rest'], prices: customers.map(() => '?') }];
}

// 窓 2 つの和（どちらかに入る時刻が入る、いちばん外側の窓）。始まりは早いほう、終わりは遅いほう。
// 2 つの窓が重なるか接している（間にすき間が無い）ときだけ作る。離れた窓・和が 24 時間を超える・終わりが翌々日に入る窓、
// 開店・閉店の端を持つ窓（端が同じ窓どうし以外）は null（呼び出し側が「窓を読めない」にする。すき間の時刻まで窓にしない）
function joinWindows(a, b) {
  if (sameJson(a, b)) return { ...a };
  const edges = [a.from, a.to, b.from, b.to];
  if (edges.some((edge) => edge === 'OPEN' || edge === 'CLOSE')) return null;
  const [from1, to1, from2, to2] = edges.map(clockToMinutes);
  if (Math.max(from1, from2) > Math.min(to1, to2)) return null; // 離れている
  const from = Math.min(from1, from2);
  const to = Math.max(to1, to2);
  if (to - from > 1440 || to > 2880) return null;
  return { from: minutesToClock(from), to: minutesToClock(to) };
}

// 窓が曜日で変わるプラン（2 つの型。どちらも今までは「プランの窓を読めない」で店ごと不明）:
// - hours が「15時～22時【金土日祝祝前】15時～21時」（窓 【曜日】 窓。プランの名前は窓ではない）
// - プランの名前が窓「11時～22時」で、hours が「※金土日祝祝前は10時～22時」（名前の窓 ＋ 曜日の窓。プラン名は欄の名前）
// 日ごとの窓は表せないので、読めるのは「どの日でも入れない時刻」まで: 窓は 2 つの窓の和にし、プランは全セル "?" にする
// （和の外の時刻は確実に使えない。和の中は日によって使えるかが決まらないので、その入店ではエンジンがそのプランを不明の選択肢にし、
// 「最安」の印を付けない。店の要約は不明のプランを除いた確定の金額になる（SPEC 9.11）。窓の外の入店では今までどおり確定の金額と印が出る）。
// 2 つの窓も曜日も読めて、2 つの窓が重なるか接している形だけ。それ以外の文は null（今までどおり「窓を読めない」）
function variantWindow(v2table, v2plan) {
  const hours = compact(v2plan.hours);
  const named = parseWindow(v2plan.name);
  let name = null;
  let windows = null;
  let match = /^(.+?)[【[]([^】\]]+)[】\]](.+)$/.exec(hours);
  if (match && !named) {
    const days = labelToDays(match[2]);
    const first = parseWindow(match[1]);
    const second = parseWindow(match[3]);
    if (days && !days.includes('rest') && first && second) {
      name = v2plan.name;
      windows = [first, second];
    }
  }
  match = name === null ? /^※?(.+?)は(.+)$/.exec(hours) : null;
  if (match && named) {
    const days = labelToDays(match[1]);
    const second = parseWindow(match[2]);
    if (days && !days.includes('rest') && second) {
      name = v2table.band;
      windows = [named, second];
    }
  }
  if (name === null) return null;
  const window = joinWindows(windows[0], windows[1]);
  if (!window) return null;
  return { name, window, text: short(`${v2plan.name} ${v2plan.hours ?? ''}`.trim()) };
}

function buildPlan(v2table, v2plan, customers, { variants = null, part = null } = {}) {
  const band = v2table.band;
  let unreadDay = false;
  let unknown = v2plan.unread_days ? '曜日の欄が空の行があり読めない' : null; // 全セルを "?" にする理由
  if (v2table[SOLO_UNPROVEN]) unknown ??= '1 名様の欄に無い時間帯（通常の表と同じかを確かめ直していない）';
  const unit = /^(\d+)分$/.exec(compact(v2plan.name));
  let kind;
  let name;
  let window;
  let extra = {};
  if (unit) {
    kind = 'unit';
    name = `${Number(unit[1])}分`;
    window = parseWindow(v2plan.hours);
    if (!window || !UNITS.includes(Number(unit[1]))) {
      throw new Problem('unreadable', short(`単位料金の時間帯を読めない: ${v2plan.name} ${v2plan.hours}`));
    }
    extra = { unit: Number(unit[1]) };
  } else {
    // 欄にプラン名、プランの名前に窓の表記が入る型（エンドレス・パック）と、プランの名前と hours が別の型
    const byHours = v2plan.hours ? parseWindow(v2plan.hours) : null;
    const byName = parseWindow(v2plan.name);
    const variant = variantWindow(v2table, v2plan);
    if (byHours && !byName) {
      window = byHours;
      name = v2plan.name;
    } else if (byName && !v2plan.hours) {
      window = byName;
      name = band;
    } else if (variant) {
      window = variant.window;
      name = variant.name;
      unknown ??= `窓が曜日で変わる（${variant.text}）`;
    } else {
      throw new Problem('unreadable', short(`プランの窓を読めない: ${band} ${v2plan.name} ${v2plan.hours}`));
    }
    // 同じ名前のプランの窓が、記録のほかの所（通常の表・1 名様の表）で曜日によって変わる文のとき、こちらの表の窓はその文と食い違う
    // （片方の表には曜日の違いの注記が無い）ので、どちらが正しいか決められない。窓は両方の和、金額は全セル "?"。
    // 和を作れない（離れている）ときは、窓を読めない（店ごと unreadable）
    const other = variant ? null : variants?.get(name);
    if (other) {
      const joined = other.window && joinWindows(window, other.window);
      if (!joined) throw new Problem('unreadable', short(`プランの窓を読めない: ${band} ${name} ${other.text}`));
      window = joined;
      const names = [...other.parts].map((kind) => (kind === 'solo' ? '1 名様の表' : '通常の表')).join('・');
      unknown ??= other.parts.has(part) ? `同じ名前のプランで窓が曜日で変わる（${names}。${other.text}）` : `ほかの表（${names}）で窓が曜日で変わる（${other.text}）`;
    }
    const pack = /(\d+)時間パック/.exec(compact(name));
    if (pack) {
      kind = 'pack';
      extra = { minutes: Number(pack[1]) * 60 };
    } else if (name.includes('時間パック')) {
      throw new Problem('unreadable', short(`パックの時間を読めない: ${name}`));
    } else {
      kind = 'free';
    }
    // 曜日の表記を読めない行が 1 つでもあれば、読めた行も使わず、このプランだけを不明にする（単位料金の表記は今までどおり店ごと不明）
    if (Array.isArray(v2plan.days) && v2plan.days.length && !rowsFromV2(v2plan.days, customers, { nullAs: '?' })) {
      unreadDay = true;
      unknown ??= unreadDays(v2plan);
    }
  }
  const plan = { kind, name, category: categoryOf(name, kind === 'unit' ? 'unit' : 'free'), group: band, ...extra, rows: unknown ? unknownRows(unknown, customers) : planRows(v2plan, customers) };
  if (unknown) UNKNOWN_PLANS.add(plan);
  if (unreadDay) UNREAD_DAY_PLANS.add(plan);
  if (kind !== 'unit') plan.window = window;
  const lastEntry = parseLastEntry(v2plan.last_entry, window);
  if (lastEntry === undefined) plan.last_entry = '?';
  else if (lastEntry !== null) plan.last_entry = lastEntry;
  return { plan, window };
}

// ---- 表の注記（金額・時間に関わる 2 つの型）----

const NOTE_PATTERN = /^※?(.+?)の(.+?)は(?:(\d{1,2})時終了となります|実施しておりません)[。.]?$/;

function noteDays(text) {
  const t = text.replace(/曜日|曜/g, '').replace(/[・、,]/g, '');
  const tokens = t.match(/祝前日|祝日|祝|[月火水木金土日]/g);
  if (!tokens || tokens.join('') !== t) return null;
  const found = new Set(tokens.map((token) => (KANJI_WEEK[token] ?? (token === '祝前日' ? 'pre_hol' : 'hol'))));
  return ATTRS.filter((token) => found.has(token));
}

// 注記の日（D）の行を fill（null: 提供なし、"?": 読めない）にする。
// D と同じ語（曜日）に当たる行は D から外して重ならないようにする。祝日が曜日と同じ日に重なる（祝日の金曜など）と、
// 注記の日に当たるか行の日に当たるか決められないので、祝日の行があるときは祝日も "?" にする（保守的）
function restrictRows(rows, days, fill, label) {
  const dSet = new Set(days);
  const holidayRisk = !dSet.has('hol') && WEEK.some((day) => dSet.has(day))
    && rows.some((row) => !row.days.includes('rest') && row.days.includes('hol'));
  const out = [];
  for (const row of rows) {
    if (row.days.includes('rest')) {
      out.push(row);
      continue;
    }
    const keep = row.days.filter((token) => !dSet.has(token) && !(holidayRisk && token === 'hol'));
    if (keep.length) out.push({ ...row, days: keep, label: keep.length < row.days.length ? `${row.label}（注記の日を除く）` : row.label });
  }
  const width = rows[0].prices.length;
  const cells = (value) => Array(width).fill(value);
  if (fill === null && holidayRisk) {
    out.push({ label, days: ATTRS.filter((token) => dSet.has(token)), prices: cells(null) });
    out.push({ label: `${label}（祝日）`, days: ['hol'], prices: cells('?') });
  } else {
    out.push({ label, days: ATTRS.filter((token) => dSet.has(token) || (holidayRisk && token === 'hol')), prices: cells(fill) });
  }
  return out;
}

// 窓の終わりが noteEnd 時かどうか。終わりが閉店（CLOSE）なら分からないので false
function endsAt(window, hour) {
  if (!window || window.to === 'CLOSE') return false;
  const from = window.from === 'OPEN' ? null : clockToMinutes(window.from);
  let end = hour * 60;
  if (from !== null && end <= from) end += 1440;
  return clockToMinutes(window.to) === end;
}

function applyNote(note, built) {
  const text = compact(note);
  const match = NOTE_PATTERN.exec(text);
  const days = match && noteDays(match[1]);
  if (!match || !days) throw new Problem('notice_unclear', short(`表の注記を読めない: ${note}`));
  const targets = built.filter(({ plan }) => plan.name === match[2] || plan.group === match[2]);
  if (!targets.length) throw new Problem('notice_unclear', short(`注記のプランが表に無い: ${note}`));
  for (const { plan, window } of targets) {
    if (plan.kind === 'unit') throw new Problem('notice_unclear', short(`単位料金への注記: ${note}`));
    if (UNKNOWN_PLANS.has(plan)) continue; // 全セルが "?" のプランに、注記の日の行は足さない
    const label = `注記: ${match[1]}`;
    if (match[3] === undefined) {
      plan.rows = restrictRows(plan.rows, days, null, label); // 実施しない日
    } else if (!endsAt(window, Number(match[3]))) {
      // 終わりの時刻が日によって違う（窓の終わりと同じなら注記は効かない）。日ごとの窓は表せないので、その日は "?"
      plan.rows = restrictRows(plan.rows, days, '?', label);
    }
  }
}

// v2 の表の並び（欄ごと）→ v3 の表 1 つ。表せなければ Problem
export function buildTable(v2tables, { variants = null, part = null } = {}) {
  const customerSets = v2tables.map((table) => orderCustomers(table.customers));
  const tableCustomers = customerSets.reduce((best, set) => (set.length > best.length ? set : best));
  const built = [];
  const notes = [];
  v2tables.forEach((table, i) => {
    const group = table.plans.map((plan) => buildPlan(table, plan, customerSets[i], { variants, part }));
    for (const { plan } of group) if (!sameJson(customerSets[i], tableCustomers)) plan.customers = customerSets[i];
    if (table.note) {
      applyNote(table.note, group);
      if (!notes.includes(table.note)) notes.push(table.note);
    }
    built.push(...group);
  });
  if (!built.length) throw new Problem('unreadable', 'プランが 1 つも無い');
  // 曜日の表記を読めないプランがあり、金額を読めたプランが 1 つも無い表は、金額ありにしない
  const unread = built.find(({ plan }) => UNREAD_DAY_PLANS.has(plan));
  if (unread && !built.some(({ plan }) => plan.rows.some((row) => row.prices.some((price) => typeof price === 'number')))) throw new Problem('unreadable', short(`金額を読めたプランが無い: ${unread.plan.name}`));
  // 同じ窓・同じ名前のプランが 2 つ以上あれば、どちらが正しいか決められない
  const seen = new Set();
  for (const { plan, window } of built) {
    const key = canonicalJson([plan.kind, plan.name, window]);
    if (seen.has(key)) throw new Problem('unreadable', short(`同じプランが重なっている: ${plan.name}`));
    seen.add(key);
  }
  // 単位料金の時間帯: 窓の始まりの順（OPEN が先）
  const edge = (value) => (value === 'OPEN' ? -1 : clockToMinutes(value));
  const bands = [];
  for (const { plan, window } of built) {
    if (plan.kind === 'unit' && !bands.some((band) => sameJson(band, window))) bands.push(window);
  }
  bands.sort((a, b) => edge(a.from) - edge(b.from));
  const plans = built.map(({ plan, window }) => {
    if (plan.kind === 'unit') plan.band = bands.findIndex((band) => sameJson(band, window));
    return plan;
  });
  const table = { customers: tableCustomers, bands, plans };
  if (notes.length) table.notes = notes;
  return table;
}

// ---- 営業時間 ----

// 営業時間の表記 → {text, week?}。読める型（今のアプリの web/engine.js が読む範囲）:
// - 「11:00〜5:00」「11:00〜翌5:00」→ 全曜日 [開店, 閉店]
// - 「24時間営業」「24時間」→ 全曜日 [05:00, 29:00]（営業日の境から次の境まで。日をまたいでつながる）
// - 「11:00〜5:00（土日祝10:00〜）」→ 括弧の外の曜日は [11:00, 29:00]、括弧の日（土・日・祝日など）は開店だけ替えた [10:00, 29:00]
// それ以外の曜日ごとの表記は文だけ残す（開店・閉店は分からない扱い）。「月〜木…金祝前…終日土…24時間営業日祝…」の形は下の WEEKLY で読む
const RANGE = /^(\d{1,2}:\d{2})[~〜～ー−-]翌?(\d{1,2}:\d{2})$/;
const RANGE_WITH_OPEN = /^(\d{1,2}:\d{2})[~〜～ー−-]翌?(\d{1,2}:\d{2})\(([月火水木金土日祝・、]+?)(\d{1,2}:\d{2})[~〜～ー−-]\)$/;
const ALL_DAY = ['05:00', '29:00'];

// 開店・閉店（分）→ [開店, 閉店] の時計。閉店は開店より後で 24 時間以内。表せなければ null
function openClose(open, close) {
  if (open === null || close === null) return null;
  let end = close;
  if (end <= open) end += 1440;
  if (end - open > 1440 || end > 2880) return null;
  return [minutesToClock(open), minutesToClock(end)];
}

// 曜日ごとの表記「月〜木…11:00〜5:00金祝前…11:00〜終日土…24時間営業日祝…〜5:00」（2026-12-02 の実データで 8 店）。
// 読むのは、閉店が翌朝（営業日の境 5:00 以降）で、金・祝前日の開店が月〜木と同じ、日・祝の閉店が月〜木と同じ形だけ。
// - 月〜木・金: 開店から翌朝の閉店まで（金の「終日」は土の 24 時間営業へつながる。土は閉店の時刻から 24 時間）
// - 土・日・祝: 閉店の時刻から 24 時間（前の日からつながっていて、翌朝の閉店まで）
// - 平日の祝前日は月〜木と同じ値なので pre_hol は書かない。祝前日が土・日・祝と重なる日は、公式の文からは
//   「11:00 開店」か「前の日からつながる」かが決まらないので、その日だけ overrides で "?" にする（推測で開店にしない）
const SEP = '[.…・:]*';
const TO = '[~〜～ー−-]';
const WEEKLY = new RegExp(`^月${TO}木${SEP}(\\d{1,2}:\\d{2})${TO}翌?(\\d{1,2}:\\d{2})金・?祝前日?${SEP}(\\d{1,2}:\\d{2})${TO}終日`
  + `土${SEP}24時間(?:営業)?日・?祝日?${SEP}${TO}翌?(\\d{1,2}:\\d{2})$`);
export const OVERLAP_LABEL = '祝前日と土日祝が重なる日（開店の時刻は公式で確認）';

let overlapDays = null;
// 祝日の一覧（policies.json の holidays.years）の中で、祝前日が土・日・祝と重なる日の連続。[{from, to}]
function holidayOverlaps() {
  if (overlapDays) return overlapDays;
  const years = loadPolicies().holidays.years;
  const holidays = new Set(years.flatMap((year) => nationalHolidays(year)));
  const out = [];
  for (let date = `${years[0]}-01-01`; date <= `${years.at(-1)}-12-31`; date = addDays(date, 1)) {
    if (!holidays.has(addDays(date, 1)) || !(['sat', 'sun'].includes(weekdayOf(date)) || holidays.has(date))) continue;
    const last = out.at(-1);
    if (last && addDays(last.to, 1) === date) last.to = date;
    else out.push({ from: date, to: date });
  }
  overlapDays = out;
  return out;
}

function weeklyHours(match) {
  const [open, close, friOpen, sunClose] = match.slice(1, 5).map(parseClock);
  if ([open, close, friOpen, sunClose].includes(null)) return null;
  if (friOpen !== open || sunClose !== close || close < 300 || close >= open) return null;
  const weekday = [minutesToClock(open), minutesToClock(close + 1440)];
  const allDay = [minutesToClock(close), minutesToClock(close + 1440)];
  const week = Object.fromEntries(WEEK.map((day) => [day, [...(day === 'sat' || day === 'sun' ? allDay : weekday)]]));
  week.hol = [...allDay];
  const overrides = holidayOverlaps().map((span) => ({ ...span, hours: '?', label: OVERLAP_LABEL }));
  return overrides.length ? { week, overrides } : { week };
}

export function parseHours(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const t = compact(raw);
  const weekOf = (pair) => Object.fromEntries(WEEK.map((day) => [day, [...pair]]));
  if (/^24時間(?:営業)?$/.test(t)) return { text: raw, week: weekOf(ALL_DAY) };
  const weekly = WEEKLY.exec(t);
  const byDay = weekly && weeklyHours(weekly);
  if (byDay) return { text: raw, ...byDay };
  const m = RANGE.exec(t);
  if (m) {
    const pair = openClose(parseClock(m[1]), parseClock(m[2]));
    return pair ? { text: raw, week: weekOf(pair) } : { text: raw };
  }
  const w = RANGE_WITH_OPEN.exec(t);
  const days = w && noteDays(w[3]);
  if (w && days && days.length) {
    const pair = openClose(parseClock(w[1]), parseClock(w[2]));
    // 括弧の日は閉店が書かれていないので、括弧の外と同じ閉店（暦の時刻）にする。
    // 括弧の外と日のまたぎ方が違う書き方（「11:00〜5:00（土日祝5:00〜）」など）は読まない
    const close = parseClock(w[2]);
    const open = parseClock(w[4]);
    const crossing = close <= parseClock(w[1]);
    const other = pair && open !== null && (crossing ? open > close : open < close) ? openClose(open, close) : null;
    if (other) {
      const week = weekOf(pair);
      for (const day of days) week[day] = [...other];
      return { text: raw, week };
    }
  }
  return { text: raw };
}

// ---- 期間（schedule）----

// 期間の中の年末年始など、注記の日の扱いを決めて期間に分ける。
// tabs: [{from, to, label}]、tables: タブごとの表の番号か "?"、runs: 注記の日の連続（runsOf）。
// 料金の告知の日: 注記の無い期間の表（ref）と同じ表なら "?"。違う表ならその表を使う（06 §2）。ref が無ければ "?"。
// 告知のある日（料金以外の日付つきの告知。name が DATED_NAME）: タブの表にかかわらず "?"（休止中のプラン・短い営業時間は
// 表から読めない。SPEC 5.11。STABLE-01）
// own: 全部の日が料金の告知の日のタブ（noticeTab。{index: タブの番号, from: 表を置く最初の日}）。そのタブの表は告知の期間の表なので、
// 料金の告知の日にそのまま置く（告知のある日は "?" のまま）。始まりの無いタブは、from より前を "?" にする
export function splitTabs(tabs, tables, runs, own = null) {
  const overlaps = (tab, run) => (tab.to === null || run.from <= tab.to) && (tab.from === null || run.to >= tab.from);
  const reference = new Set(tabs.flatMap((tab, i) => (tables[i] !== '?' && !runs.some((run) => overlaps(tab, run)) ? [tables[i]] : [])));
  const pieces = [];
  tabs.forEach((given, i) => {
    const table = tables[i];
    const mine = own !== null && own.index === i;
    let tab = given;
    if (mine && table !== '?' && given.from === null) {
      pieces.push({ from: null, to: addDays(own.from, -1), table: '?', label: `${given.label}${BEFORE_READ_NOTE}`, reason: 'period_unknown' });
      tab = { ...given, from: own.from };
    }
    // 表が ref と違うタブ・告知の期間のタブ（own）では、料金の告知の日はタブの表のまま。告知のある日だけを切る
    const special = mine || (reference.size && !reference.has(table));
    const hit = runs.filter((run) => overlaps(tab, run) && (!special || run.name === DATED_NAME));
    const normal = (from, to) => ({ from, to, table, label: tab.label, ...(table === '?' ? { reason: 'period_unknown' } : {}) });
    if (table === '?' || !hit.length) {
      pieces.push(normal(tab.from, tab.to));
      return;
    }
    let cursor = tab.from;
    for (const run of hit) {
      const from = tab.from !== null && tab.from > run.from ? tab.from : run.from;
      const to = tab.to !== null && tab.to < run.to ? tab.to : run.to;
      if (cursor === null || cursor <= addDays(from, -1)) pieces.push(normal(cursor, addDays(from, -1)));
      pieces.push({ from, to, table: '?', label: `${run.name}（公式に表なし）`, reason: 'period_unknown' });
      cursor = addDays(to, 1);
    }
    if (tab.to === null || cursor <= tab.to) pieces.push(normal(cursor, tab.to));
  });
  return mergePeriods(pieces);
}

// 期間タブの表を "?" にした期間のラベルに足す理由（画面に出る。CJ-01・FIXCONV-02）。取得した日を含まないタブの期間
// （静的な HTML には、取得した時点の期間の表しか入っていない）
export const LAZY_TAB_NOTE = '（取得した日の期間の表しか読めない）';

// 始まりの書かれていないタブ（「1/3まで」）の表を告知の期間の表として置くとき、取得した日より前の期間のラベルに足す理由
export const BEFORE_READ_NOTE = '（取得した日より前の料金は確かめていない）';

// 取得した日のタブ（tab）が、告知の期間のタブか: タブの範囲（始まりが書かれていなければ取得した日から）の全部の日が料金の告知の日。
// 例: 告知「12月の金土日、12月21日～1月3日は年末年始料金」の店の「12/18〜1/3」（12/18 は金曜）と、12-22 に取った「1/3まで」。
// 公式が、告知の日だけの期間のタブとして出している表なので、その期間の料金の表と読む（POLICIES 7 章「告知の期間のタブ」）。
// 返す値: null（告知の日でない日が混ざる・料金の告知が無い。扱いは今までどおり）か、
// {from: 表を置く最初の日, usable: 表をその期間のものとして使えるか}。使えないのは次のとき（どの日にも置かず period_no_table）:
// - 名前の違う料金の告知が範囲に入る（「年末年始料金」と「クリスマス料金」）: 表が 1 つなので、どちらの料金の表か決まらない
// - 表が、期間の始まり（始まりの無いタブは、取得した日を含む告知の日の連続の最初の日）以降に変わった記録（changed_at）が無い: 前の期間の
//   表と全く同じで、公式の更新漏れか、値の変わらない期間かを決められない。通常料金を特別期間の料金として出さない側にする
// - 始まりの無いタブで、告知の日の連続が「N月の<曜日>」の日だけでできている: 平日を含む長い期間のタブを週末に取っただけかもしれない
// - 始まりの無いタブを、告知の日の連続の最初の日に取った: 期間の初日の決まり（liveTabIndex の first-day）と同じで、表が前の期間のままか決められない
// - 終わりの無いタブ（「12/18以降」）を、日付で書かれた告知の日の連続の中で取り、表がその連続より前から同じだと確かめられない: 表が告知の
//   期間のものか、終わった後（1/4 から）の通常のものか決められない。終わった後の通常の日に、期間の料金を置かない。
//   連続より前から同じ表なら、告知の期間の表ではないので null（今までどおり、告知の日だけ "?"）
export function noticeTab(tab, readDate, fees, changedDate) {
  if (!fees) return null;
  const from = tab.from ?? readDate;
  if (tab.to == null) {
    const run = feeRun(fees, readDate);
    if (!run?.ranged || (changedDate !== null && changedDate < run.from)) return null;
    return { from, usable: false };
  }
  const names = new Set();
  let ranged = false;
  for (let date = from; date <= tab.to; date = addDays(date, 1)) {
    const fee = fees.get(date);
    if (!fee) return null;
    for (const name of fee.names) names.add(name);
    ranged ||= fee.ranged;
  }
  const start = tab.from ?? feeRun(fees, from).from;
  const switched = changedDate !== null && start <= changedDate && changedDate <= readDate;
  return { from, usable: names.size === 1 && switched && (tab.from != null || (ranged && start < readDate)) };
}

// date を含む料金の告知の日の連続 {from, to, ranged: 日付で書かれた日が入るか}。date が告知の日でなければ null
function feeRun(fees, date) {
  if (!fees.has(date)) return null;
  let from = date;
  let to = date;
  while (fees.has(addDays(from, -1))) from = addDays(from, -1);
  while (fees.has(addDays(to, 1))) to = addDays(to, 1);
  let ranged = false;
  for (let day = from; day <= to; day = addDays(day, 1)) ranged ||= fees.get(day).ranged;
  return { from, to, ranged };
}

// 今の表が、日付で書かれた告知の日の連続の中で最後に変わったもの（changedDate）なのに、表を置く範囲（tab）がその連続の後の日まで続くか。
// 例: 12-19 に変わった表を、「1/4以降」「12/18以降」「1/10まで」のタブや、期間タブの無い店の全部の日に置くとき。見えているのは告知の期間の
// 表のまま（公式がまだ切り替えていない）かもしれないので、通常の日に期間の料金を出さないよう、どの日にも置かない（period_no_table、
// tab-after-notice）。取った日が期間の中でも後でも同じ。連続より前から同じ表は、期間の表ではないので置く。
// 告知の年は「読んだ日以降に終わる年」で決まり、期間の後に読むと翌年になるので、表が変わった日で読み直す。
// 告知の文がもう消えている記録では、確かめられない（今までどおり、初日の翌日からはタブの表。POLICIES 7 章の限界）
function staleNoticeTable(shop, tab, readDate, changedDate) {
  const at = changedDate ?? readDate; // 変わった記録の無い店（初めて読んだ店）は、読んだ日が期間の中なら期間の表かもしれない
  const fees = readSeasons(shop, at)?.fees;
  const run = fees ? feeRun(fees, at) : null;
  return Boolean(run?.ranged) && (tab.to == null || tab.to > run.to);
}

// 期間タブの記録で、静的な表が本物として当たるタブの番号（無ければ -1）。CJ-01・FIXCONV-02・G1-conv-01。
// 店のページの静的な HTML では、3 つのタブの入れ物すべてに「取得した時点の期間」の表が入っている（タブの中身は、ページを開いた後に
// スクリプトが ?tab=N&date=… で差し替える。tests/fixtures/jankara_shop253_super_20261202.html の loadTab）。2026-12-04 の取得で、
// 見出しは「12/3まで」「12/4〜12/17」「12/18〜1/3」のまま、3 つとも 12/4〜12/17 の表に変わった（05:10 の取得ではまだ前の表、
// 10:50 の取得で新しい表）。そこで、表を置くのは取得した日（readDate）を含むタブだけ。取得した日がタブの初日の記録は、表が
// 前の期間のままか決められないので、どのタブにも置かない（取得した時刻・前回の記録・見出しの変化からは決められない。直す前の
// tables_at は見出しだけの変化や前回の記録の無い店でも進み、前の期間の表を新しい期間に確定で置いた。G1-conv-01）。
// 取得（update_prices.py の live_tab）も同じ決まりで、取り直しの順を決める。
// 返す値: { index: タブの番号か -1, why: -1 の理由（'out-of-range'・'first-day'）}
export function liveTabIndex(tabs, readDate) {
  const index = tabs.findIndex((tab) => (tab.from == null || tab.from <= readDate) && (tab.to == null || readDate <= tab.to));
  if (index < 0) return { index: -1, why: 'out-of-range' };
  if (tabs[index].from != null && tabs[index].from === readDate) return { index: -1, why: 'first-day' };
  return { index, why: null };
}

// 期間タブの無い店: 注記の日だけを "?" の期間にする（表は 1 つ。注記の無い期間の表と同じ）
export function seasonPieces(runs) {
  return runs.map((run) => ({ from: run.from, to: run.to, table: '?', label: `${run.name}（公式に表なし）`, reason: 'period_unknown' }));
}

// ---- 店 ----

function shopInfo(shop) {
  const info = {
    id: shop.id,
    name: shop.name,
    url: shop.url,
    prefecture: shop.prefecture ?? '',
    address: shop.address ?? '',
    lat: Math.round(shop.lat * 1e5) / 1e5,
    lng: Math.round(shop.lng * 1e5) / 1e5,
  };
  if (shop.access) info.access = shop.access;
  if (Number.isInteger(shop.changed_at) && shop.changed_at > 0) info.changed_at = shop.changed_at;
  return info;
}

export function unknownRow(shop, reason, detail) {
  const row = { ...shopInfo(shop), status: 'unknown', reason };
  if (detail) row.detail = short(detail);
  const hours = parseHours(shop.hours);
  if (hours) row.hours = hours;
  if (shop.closed) row.closed = true;
  return row;
}

// 店の記録のすべての表の並び（いちばん上の表・期間の外の表・期間タブの表）。part は通常（regular）か 1 名様（solo）
function tableLists(shop) {
  const lists = [['regular', shop.regular], ['solo', shop.solo], ['regular', shop.unperiod_tables?.regular], ['solo', shop.unperiod_tables?.solo]];
  if (Array.isArray(shop.period_tables)) for (const tab of shop.period_tables) lists.push(['regular', tab?.regular], ['solo', tab?.solo]);
  return lists;
}

// 窓が曜日で変わるプラン（variantWindow）の名前 → {window（2 つの窓の和。和を作れなければ null）, text, parts（文のあった表の種類
// regular・solo）}。記録のどこかにあれば、同じ名前のプランがほかの表（1 名様の表）にあっても不明にする（buildPlan の variants）
function collectVariants(shop) {
  const out = new Map();
  for (const [part, tables] of tableLists(shop)) {
    for (const table of Array.isArray(tables) ? tables : []) {
      for (const plan of table?.plans ?? []) {
        if (/^(\d+)分$/.test(compact(plan?.name))) continue;
        const found = variantWindow(table, plan);
        if (!found) continue;
        const have = out.get(found.name);
        if (!have) out.set(found.name, { window: found.window, text: found.text, parts: new Set([part]) });
        else {
          have.window = have.window && joinWindows(have.window, found.window);
          have.parts.add(part);
        }
      }
    }
  }
  return out;
}

function pricedRow(shop, readDate, soloRule, seenDate) {
  const proven = soloCopyProven(soloRule, seenDate && seenDate > readDate ? seenDate : readDate);
  // 曜日の欄が空の行を読まなかったプラン（取得の unread_days）、曜日の表記を読めないプラン（単位料金は除く）と、窓が曜日で変わるプラン（variantWindow）は、店ごと不明にせず、
  // そのプランの全セルを "?" にする（buildPlan）。残りの行だけで表を作ると、読めなかった曜日にほかの行の金額・通常の金額を
  // 確定で出すので、行は読まずに全部 "?"。入店がそのプランの窓・最終受付に入る見積りでは、エンジンが不明の選択肢を出し、「最安」の印を
  // 付けない（SPEC 9.12 の A43b）。店の要約（一覧の金額）は、不明のプランを除いた確定の金額になる（SPEC 9.11。一覧に「?」を付けるかは
  // アプリの側）。窓の外の入店では、今までどおり確定の金額と「最安」の印が出る
  const variants = collectVariants(shop);
  const options = (part) => ({ variants, part });
  const seasons = readSeasons(shop, readDate);
  const runs = seasons ? runsOf(seasons.days) : [];
  const built = []; // 作った表（番号は dedupeTables で付け替える）
  const take = (v2tables, part) => built.push(buildTable(v2tables, options(part))) - 1;
  const tabs = Array.isArray(shop.period_tables) && shop.period_tables.length ? shop.period_tables : null;
  let parts; // {regular, solo?}: tabs が無ければ表の番号、あれば期間タブごとの表の番号か "?"
  let lazy = null; // {regular, solo}: 期間タブごとに、取得した日を含まないタブなので "?" にしたか（CJ-01・FIXCONV-02）
  let own = null; // 取得した日のタブが告知の期間のタブのとき（noticeTab）、{index, from}

  if (!tabs) {
    // 期間タブの無い店（今の元データの 3 重の表は、同じ表を 1 つにして同じ扱い）
    const regular = uniqueTables(shop.regular, 'period_undatable');
    if (!regular.length) throw new Problem('unreadable', '通常料金の表が無い');
    if (staleNoticeTable(shop, { from: null, to: null }, readDate, changedDateOf(shop))) throw new Problem('period_no_table', `tab-after-notice ${readDate}`);
    const solo = uniqueTables(shop.solo, 'period_undatable');
    parts = { regular: take(regular, 'regular') };
    if (solo.length) parts.solo = take(overlay(regular, solo, proven), 'solo');
  } else {
    const un = shop.unperiod_tables ?? { regular: [], solo: [] };
    const regs = tabs.map((tab) => (tab.regular?.length ? uniqueTables([...tab.regular, ...(un.regular ?? [])], 'unreadable') : null));
    if (!regs.some(Boolean)) throw new Problem('unreadable', '期間タブのどれにも通常料金の表が無い');
    // 期間タブの中身は、公式のページを開いた後にスクリプトが読み込む（店のページの loadTab）。取得が読む静的な HTML では、
    // どのタブの入れ物にも「取得した時点の期間」の表が入っている（CJ-01・FIXCONV-02。liveTabIndex の説明）。
    // 2026-12-02 と 12-04 の全店で、3 つの表が同じだった
    const regTables = regs.map((v2tables) => (v2tables ? buildTable(v2tables, options('regular')) : null));
    const unSolo = uniqueTables(un.solo, 'unreadable');
    // 1 名様の欄が、どれかの期間タブにあれば、欄の無い期間は "?"（06 §3。未掲載か通常と同じか公式から決まらない）。
    // どの期間タブにも無く、タブの外に 1 名様の表があれば、それを全期間に使う。
    // 1 名様のタブに表らしいものがあるのに読めなかった期間（取得の solo_unread。CJ-04）は、欄がある扱いにして、その期間を "?" にする
    const hasSoloTab = tabs.some((tab) => tab.solo?.length || tab.solo_unread === true);
    const tabSolo = tabs.map((tab) => (tab.solo?.length && tab.solo_unread !== true ? uniqueTables([...tab.solo, ...unSolo], 'unreadable') : null));
    // 表を置くのは、取得した日の期間のタブ（liveTabIndex。初日の決まりも同じ）だけ。ほかのタブは "?"（LAZY_TAB_NOTE）。
    // タブの表が互いに違う記録も同じ扱い（FIXCONV-02 の追加の直し）: 違う形は 12-02・12-04 の全店で 1 度も見ておらず、
    // 1 つの入れ物だけ読み取りが欠けた写しでも違って見える。各タブの表を本物として使うと、取得した日の期間の表を別の期間
    // （年末年始などの特別期間）に確定で置いてしまう（「特別料金が取得できない場合は、通常料金を特別期間の料金として表示しない」に反する）。
    // 将来、公式が静的な HTML に期間ごとの本物を入れるようになっても、取得した日の期間は正しく出て、ほかの期間は不明（安全側）。
    // そのときに改めて読み方を決める（SPEC 5.8・POLICIES 7 章）
    const live = liveTabIndex(tabs, readDate);
    // どのタブにも置けない記録は、表が 1 つも無い（行は表を 1 つは持つ。SPEC 5.9）ので店を unknown（period_no_table）にする。
    // 取り直すまで（初日の記録と前の期間の記録は、update_prices.py の numbers_today が初日の翌日から先に選ぶ）。
    // 取得した日の期間のタブが空のとき・どのタブにも入らないときも同じ（取り直しの順はふつう）
    if (live.index < 0 || !regs[live.index]) {
      throw new Problem('period_no_table', `tab-${live.why ?? 'empty'} ${readDate}`);
    }
    const at = live.index;
    // 取得した日のタブには、そのタブの入れ物の表（regs[at]）を置く
    parts = { regular: tabs.map((_, i) => (i === at ? built.push(regTables[i]) - 1 : '?')) };
    // 1 名様の静的な表も、取得した時点の期間のもの（どのタブの入れ物にあっても）。入れ物ごとに違う・読めない入れ物がある
    // （solo_unread）なら、その期間の 1 名様は "?"。1 名様の欄がどこにも無い店（262・277）は、取得した日の期間の 1 名様料金が
    // 無い（欄が空）ので通常の表と同じ（AUD-01。同じと言う根拠は規則 solo なので、期限が切れたら "?"）。タブの外の 1 名様の表は全期間に使う
    const soloFilled = tabSolo.filter(Boolean);
    let soloLive = null;
    if (hasSoloTab) {
      const readable = !tabs.some((tab) => tab.solo_unread === true) && soloFilled.length
        && soloFilled.every((v2tables) => sameJson(v2tables, soloFilled[0]));
      soloLive = readable ? soloFilled[0] : null;
    } else if (unSolo.length) soloLive = unSolo;
    else soloLive = proven ? 'regular' : null;
    parts.solo = tabs.map((_, i) => {
      if (i !== at || soloLive === null) return '?';
      return soloLive === 'regular' ? take(regs[i], 'solo') : take(overlay(regs[i], soloLive, proven), 'solo');
    });
    // 取得した日のタブの全部の日が料金の告知の日なら、その表は告知の期間の表。期間のものと確かめられないときは、始まりの無いタブで
    // 告知より前の日（通常の日）に置くこともしない（どの日にも置けないので period_no_table。tab-all-notice）
    const changedDate = changedDateOf(shop);
    const notice = noticeTab(tabs[at], readDate, seasons?.fees, changedDate);
    if (notice && !notice.usable) throw new Problem('period_no_table', `tab-all-notice ${readDate}`);
    if (notice) own = { index: at, from: notice.from };
    else if (staleNoticeTable(shop, tabs[at], readDate, changedDate)) throw new Problem('period_no_table', `tab-after-notice ${readDate}`);
    // 空のタブ（表の無い期間）と、1 名様を読めていないタブ（solo_unread）には理由を付けない（今までどおり）
    lazy = {
      regular: tabs.map((_, i) => i !== at && regs[i] !== null),
      solo: tabs.map((tab, i) => i !== at && regs[i] !== null && tab.solo_unread !== true),
    };
  }

  const { tables, index } = dedupeTables(built);
  const remap = (value) => (value === '?' ? '?' : index[value]);
  const schedule = {};
  for (const part of ['regular', 'solo']) {
    if (parts[part] === undefined) continue;
    if (tabs) {
      const spans = tabs.map((tab, i) => {
        const label = String(tab.label ?? '').slice(0, 200) || '期間の料金';
        return { from: tab.from ?? null, to: tab.to ?? null, label: lazy[part][i] ? `${label}${LAZY_TAB_NOTE}` : label };
      });
      schedule[part] = { base: '?', periods: splitTabs(spans, parts[part].map(remap), runs, own) };
    } else {
      schedule[part] = { base: remap(parts[part]), periods: seasonPieces(runs) };
    }
  }
  // 期間タブの店で、通常料金の表をどの日にも置けなかった記録（取得した日のタブの全日が、料金以外の告知のある日に入るなど。
  // 告知の期間のものと確かめられない表は、上で先に同じ理由にしている）: どの期間からも指されない表を持つ行は
  // 作れない（SPEC 5.9）ので、店を period_no_table にする。変換の誤り（conversion_error）にはしない（壊れではなく、期間による不明。
  // 公開の検査の崩れの見張りが、全店の「壊れ」と数えないため）
  if (tabs && schedule.regular.periods.every((piece) => piece.table === '?')) {
    throw new Problem('period_no_table', `tab-all-notice ${readDate}`);
  }
  const row = { ...shopInfo(shop), status: 'priced', tables, schedule, ...drinkOf(shop) };
  const hours = parseHours(shop.hours);
  if (hours) row.hours = hours;
  if (seasons) row.notices = seasons.notices;
  return row;
}

// 飲み物（jankara/docs/report/07-drink-display.md §5）。店のページに「全プランでソフトドリンクが無料飲み放題」の文がある店
// （update_prices.py の soft_drink_included が true）は、全プランがドリンクバー込みで注文の義務なし（同じ文に「ルーム料金のみで
// ご利用いただける」とある）。文が無い店・まだ記録の無い店は、込みかどうかも注文の義務も分からない
export function drinkOf(shop) {
  if (shop.soft_drink_included === true) return { drink_bar: true };
  return { drink_bar: '?', order_requirements: unknownOrder() };
}

// 店を読んだ日（日本時間 YYYY-MM-DD）: 店の checked_at、無ければ元データの updated_at（どちらも UNIX 秒）、どちらも無ければ today
export function readDateOf(shop, { updatedAt = null, today = null } = {}) {
  if (Number.isInteger(shop?.checked_at) && shop.checked_at > 0) return jstDate(shop.checked_at);
  if (Number.isInteger(updatedAt) && updatedAt > 0) return jstDate(updatedAt);
  return today;
}

// 表が最後に変わった日（日本時間）。変わった記録が無い（0・欄が無い）・確かめた時刻より後の壊れた値なら null
function changedDateOf(shop) {
  const at = shop.changed_at;
  if (!Number.isInteger(at) || at <= 0 || (Number.isInteger(shop.checked_at) && at > shop.checked_at)) return null;
  return jstDate(at);
}

// 1 店 → 1 行。表せない店は status unknown（理由のコード付き）。lib の検査（validateRow）に通らなければ conversion_error。
// 想定外の例外（元データの形の崩れなど）は、その店だけ conversion_error にする（1 店のせいで必須の jankara 全体を落とさない。CONVA-07）
// today は変換する日。店を読んだ日が分からない（checked_at も updatedAt も無い）ときだけ使う
// soloRule は 1 名様の規則（policies.json の chains.jankara.rules.solo。試験で差し替える）。seenAt は最後に確かめた日時（source/seen.json。epoch 秒）
export function convertShop(shop, { today, updatedAt = null, soloRule = jankaraSoloRule(), seenAt = 0 }) {
  if (!isDate(today)) throw new RangeError(`today は YYYY-MM-DD です: ${today}`);
  if (shop.closed) return unknownRow(shop, 'closed');
  // 読んだ日と表が変わった日は、告知の期間の表かどうか（staleNoticeTable・noticeTab）を決める。取得が必ず整数で書くので、型の違う記録は
  // 使わない（2026-12-26。欄の無い記録は readDateOf・changedDateOf の決まりのまま）
  const broken = ['checked_at', 'changed_at'].filter((key) => shop[key] !== undefined && !(Number.isInteger(shop[key]) && shop[key] >= 0));
  // 期間タブの表の欄も同じ。1 名様の欄（solo）が消えると「1 名様の表なし」と読み、通常の金額を当ててしまう（読めなかった欄は solo_unread）
  const tabs = shop.period_tables;
  if (tabs !== undefined && tabs !== null && !(Array.isArray(tabs) && tabs.every((tab) => tab && Array.isArray(tab.regular) && Array.isArray(tab.solo)))) broken.push('period_tables');
  if (broken.length) return unknownRow(shop, 'not_collected', `fields-missing ${broken.join(',')}`);
  let row;
  try {
    row = pricedRow(shop, readDateOf(shop, { updatedAt, today }), soloRule, Number.isInteger(seenAt) && seenAt > 0 ? jstDate(seenAt) : null);
  } catch (error) {
    if (error instanceof Problem) return unknownRow(shop, error.reason, error.detail);
    return unknownRow(shop, 'conversion_error', `${error?.name ?? 'Error'}: ${error?.message ?? error}`);
  }
  // 検査に通らない行は変換の誤り（SPEC 2.4・5.9・11 章。writeLines が置き換えるのと同じ理由）
  const errors = validateRow(row, { name: 'jankara', idType: 'int' });
  if (errors.length) return unknownRow(shop, 'conversion_error', `検査に通らない: ${errors[0]}`);
  return row;
}

// 元データ（prices.json を読んだもの）→ 行の配列と、数え上げ。位置情報の無い店は行にできないので skipped に入れる
// seen: 店ごとの最後に確かめた日時（loadSeen）
export function convertJankara(source, { today, seen = {}, ...options }) {
  const rows = [];
  const skipped = [];
  for (const shop of source.shops) {
    if (!Number.isInteger(shop?.id) || typeof shop.lat !== 'number' || typeof shop.lng !== 'number' || !shop.name || !shop.url) {
      skipped.push(shop?.id);
      continue;
    }
    rows.push(convertShop(shop, { ...options, today, updatedAt: source.updated_at ?? null, seenAt: seen[shop.id] }));
  }
  const counts = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `unknown:${row.reason}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return { rows, skipped, counts };
}

// 曜日の表記を読めないので不明にしたプラン（buildPlan）の、表記ごとの店の番号。店は priced のままなので counts には出ない
export function unreadDayShops(rows) {
  const shops = new Map();
  for (const row of rows) {
    for (const table of row.tables ?? []) {
      if (table === '?') continue;
      for (const plan of table.plans) {
        const label = plan.rows[0]?.label ?? '';
        if (!label.startsWith(UNREAD_DAY_LABEL)) continue;
        if (!shops.has(label)) shops.set(label, new Set());
        shops.get(label).add(row.id);
      }
    }
  }
  return new Map([...shops].map(([label, ids]) => [label, [...ids]]));
}
// この数以上の店で読めなければ、公式が表記をまとめて変えたか取得の崩れを疑う（::error::。公開は止めない）
const UNREAD_DAY_ALERT = 5;

// ---- コマンド ----

function main(argv) {
  const options = { source: join(ROOT, 'source', 'prices.json'), out: join(ROOT, 'build', 'v3', 'jankara.jsonl'), today: jstDate(Math.floor(Date.now() / 1000)) };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!['source', 'out', 'today'].includes(key) || argv[i + 1] === undefined) {
      console.error('使い方: node scripts/v3/jankara.mjs [--source source/prices.json] [--out build/v3/jankara.jsonl] [--today YYYY-MM-DD]');
      return 2;
    }
    options[key] = key === 'today' ? argv[i + 1] : resolve(argv[i + 1]);
  }
  const source = JSON.parse(readFileSync(options.source, 'utf8'));
  const { rows, skipped, counts } = convertJankara(source, { today: options.today, seen: loadSeen('source/prices.json') });
  const written = writeLines(options.out, 'jankara', rows);
  console.log(`jankara: ${written.count} 行を書きました（today ${options.today}）→ ${options.out}`);
  console.log(JSON.stringify(counts));
  if (skipped.length) console.error(`::warning::位置情報などが無く行にできない店 ${skipped.length} 件: ${skipped.slice(0, 20).join(',')}`);
  const details = {};
  for (const row of rows) if (row.status === 'unknown' && row.detail) details[row.detail] = (details[row.detail] ?? 0) + 1;
  for (const [detail, n] of Object.entries(details).sort((a, b) => b[1] - a[1]).slice(0, 10)) console.error(`  ${n} 店 ${detail}`);
  // 最後に出す（convert_v3.mjs は、変換の標準エラーの終わりの 1500 字だけを公開の記録に写す）
  const unreadDay = unreadDayShops(rows);
  if (unreadDay.size) {
    const ids = [...new Set([...unreadDay.values()].flat())];
    const level = ids.length >= UNREAD_DAY_ALERT ? 'error' : 'warning';
    const texts = [...unreadDay].map(([label, shops]) => `${label.slice(UNREAD_DAY_LABEL.length)}（${shops.length} 店）`);
    console.error(`::${level}::v3/jankara: 曜日の表記を読めないプランを不明にした店が ${ids.length} 店あります: ${ids.slice(0, 20).join(',')}（${texts.slice(0, 5).join('、')}）`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
