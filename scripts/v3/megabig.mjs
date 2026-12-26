// メガビッグの v3 変換（D3f）。ほかの 3 チェーン（joyjoy・joysound・utahiro）が使う共通の部品もここから出す。
// 仕様は schema/v3/SPEC.md。実装の正は jankara/docs/report/06-integrated-design.md。
//
// 読むもの: source/megabig_prices.json（update_megabig.py の記録）。v2 の scripts/web/megabig.js の部品（表の読み取りと期間告知の語）は
// import するだけで、変えない（v2 の出力を変えないため）。書くもの: build/v3/megabig.jsonl だけ。
//
// v2 との違い:
// - 期間の告知（年末年始・「11月30日～は年末年始料金」など）で店ごと外さない。日付が読めて、表を期間の前に取ったなら、
//   期間を { table: "?" } にして、期間の外は通常の表（R4(b) は採らない）。
// - 期間の中で取った表は、期間の表か通常の表か分からないので店を unknown（period_no_table）。日付が読めなければ period_undatable。
// - 日付のない常時の注意書き（「場合がございます」型）は、期間の告知にせず注記。ただし金額に関わる語（料金が異なる など）なら
//   範囲が決まらないので店を unknown（notice_unclear）。
// - v2 が読めずに外したプランは、黙って落とさず、金額のセルを "?" にしたプランとして残す（落とすと、ほかのプランを誤って
//   「最安」と言いうる）。窓が読めないものだけ、注記にして数を報告する。
// - 列がすべて「－」の日は null（公式に提供なし）。読めない日・決められない日は "?"。
// - v2 が「平日」と名づけた列は、公式の列の曜日（祝前・祝を含む）で書く（v2 の読み取りに explicitDays を渡す。ILIFE-02）。
// - 1 名様の文の無いプランは、1 名様の表で金額を "?" にする（チェーンの solo の規則が unknown なので、通常の金額を写さない。ILIFE-03）。
// - ほかの店で見つかった料金の告知の期間は、その告知を最初に見た日時より前に確かめた店にも "?" で当てる（歌広場と同じ守り。
//   3 日に 1 回しか取らないので、全店に出た告知にまだ気づいていないかもしれない。CONVC-01）。v2 にはこの守りが無い。
// - 注記・告知は 32 件で切らない。多すぎる店は lib の検査（writeLines）でその店だけ conversion_error になる。
// - 出力は元データ（店の記録と、店を取った日 checked_at）と source/seen.json だけで決まり、変換する日（today）に依らない（CONV2-02。
//   コート・ダジュールと同じ考え。同じ元データなら毎日の本体がバイト単位で同じ）。終わった期間も捨てず、元データから告知が
//   消えたときだけ消える（過去の期間は先の日の金額を変えない）。年の無い日付は、表を取った日に一番近い年に読む。
//   today を使うのは、店に checked_at が無いときの「取った日」の代わりだけ。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { convertMegabig, noticeWindows, parseMegabigHours } from '../web/megabig.js';
import { dayLabels, parseDays, parseTimeRange } from '../web/bigecho.js';
import {
  CUSTOMERS, WEEK, addDays, categoryOf, clockToMinutes, completeRows, dayNumber, dedupeTables, fromDayNumber, jstDate,
  minutesToClock, parseLastEntry, parseWindow, presentCustomers, rowsFromV2, validateRow, writeLines, unknownOrder,
} from './lib.mjs';

export const NAME = 'megabig';
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const soft = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const norm = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
const cut = (text, n = 200) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

// ---- 行の作り方（共通） ----

// 金額を出せない店の行。detail は変換の内部の理由（画面に出さない）
export function unknownRow(id, reason, extra = {}) {
  const row = { id, status: 'unknown', reason };
  if (extra.detail) row.detail = cut(String(extra.detail), 200);
  for (const key of ['price_hint', 'hours']) if (extra[key]) row[key] = extra[key];
  for (const key of ['notes', 'notices']) if (extra[key]?.length) row[key] = extra[key];
  return row;
}

// 検査に通らない行は、その店だけ conversion_error の unknown にする（本体全体を書けなくしない）
export function finalizeRow(row, { name, precedence } = {}) {
  const errors = validateRow(row, { name, idType: 'str', precedence });
  if (!errors.length) return row;
  return unknownRow(row.id, 'conversion_error', { detail: `${errors.length} 件: ${errors[0]}`, notes: row.notes, notices: row.notices });
}

// ---- 告知の分類 ----

// 期間で料金が変わる告知の語（scripts/web/megabig.js の PERIOD_SOURCE と同じ）
const PERIOD_SOURCE = '年末年始|年末|年始|正月|大晦日|元日|元旦|三が日|お盆|夏季|冬季|夏期|冬期|春休み|夏休み|冬休み|GW|ゴールデンウィーク|シルバーウィーク|連休|繁忙期|特別料金|特別期間|期間限定|期間中|期間料金|期間の料金|料金改定|価格改定|改定|値上げ|値下げ|新料金|表示料金|料金変更|クリスマス|特定日|特別日|料金が異な|料金は異な|異なる料金';
const PERIOD_WORDS = new RegExp(PERIOD_SOURCE);
const SEASONS = /年末年始|年末|年始|正月|大晦日|元日|元旦|三が日|お盆|夏季|冬季|夏期|冬期|春休み|夏休み|冬休み|GW|ゴールデンウィーク|シルバーウィーク|連休|繁忙期|クリスマス/g;
const SENTENCE_END = /[。！!？?※＜＞<>\n]/;
const TAX_EXCLUDED = /税別|税抜|外税|\+税/;
const PRICE_WORD = /料金|価格|金額|値段|値上|値下|\d円/;
const CHANGE_WORD = /変更|改定|変わ|異な|導入|実施|変動|適用|値上|値下/;
const HOURS_WORD = /営業時間|オープン時間|開店時間|閉店時間|OPEN|開店|閉店|休業|臨時休/;
const HEDGE = /場合がござい|場合があり|ことがあり|可能性|ご了承/;
const POINTER = /こちら|詳細|詳しくは/;
const REASON_ORDER = ['tax_excluded', 'period_undatable', 'period_no_table', 'notice_unclear'];

// プラン・割引の有無に関わる語（「12月24日はフリータイムのご利用はできません」「ウタ学割引の対象外」「当面の間フリータイムを休止」）
const PLAN_WORD = /フリータイム|パック|プラン|コース|割引|学割|クーポン|サービス|飲み放題|ドリンクバー/;
const DENY_WORD = /休止|中止|停止|対象外|不可|できません|いただけません|出来ません|致しません|いたしません|しません|ございません|行いません|おこないません/;
// 内容を持たない案内の文（「詳しくは店舗まで直接お問い合わせをお願いいたします」）。strict でも店を外さない
const HARMLESS = /^(?:詳しくは|詳細は)[^。]*(?:お問い?合わ?せ|ご確認|ご覧)/;
// 載っている表がいつまでの料金かを書いた文（2026-12-01 の mb-1380「以下の表示料金は12月3日(木)までの料金となります」）。
// 「表示料金は X までの料金」と表そのものを指す形だけ。「X まで年末年始料金」（期間料金の終わり）には当てない
const TABLE_UNTIL = /(?:^|\s)(?:(?:以下|下記|上記)の)?表示料金は[^、。\s]{0,24}?(?:まで|迄)の(?:料金|価格)(?:と|に)なります$/;
const isMoneySentence = (s) => PERIOD_WORDS.test(s) || (PRICE_WORD.test(s) && CHANGE_WORD.test(s));
const isHoursSentence = (s) => HOURS_WORD.test(s) && /変更|なります|変わ|短縮|延長|休業|のみ|いたします|します|です/.test(s);

// 告知の文章（複数）を読んで、期間・営業時間の変更・注記・店を unknown にする理由に分ける。
// blocks: 文章の配列（1 つに複数の文があってよい）。today: 'YYYY-MM-DD'（変換する日、日本時間）。captured も ref も無いときの
// 年の基準にだけ使う。
// captured: 表を取った日（日本時間の 'YYYY-MM-DD'）。null なら分からないので、期間があれば期間の中で取ったとみなす。
// ref: 年の無い日付を読む基準の日（captured が null のときだけ使う。ほかの店に当てる期間を、その店を取った日で読むため）。
// 戻り値: {
//   periods: [{from, to, label}]   料金が変わる期間（表は "?"）。to が null は終わりなし。重なりは 1 つにまとめる
//   hours: [{from, to, text}]      営業時間の変更の告知（to が null は終わりなし）
//   notices: [{text, from, to}]    読めた告知の原文と期間（表示用）
//   notes: [文]                    日付のない注意書き（注記）
//   reason, detail                 店を unknown にする理由（無ければ null）。優先: tax_excluded > period_undatable > period_no_table > notice_unclear
//   covered: Set<文>               期間・営業時間の変更として読み取った文（v2 の変換に渡す前に取り除く用）
//   sighted: [{from, to, price}]   料金・プランの告知に読めた期間すべて（ほかの店に当てる用）。price は料金の語があるか
// }
// 料金・営業時間の語が無くても、日付の読める文（「12月24日はフリータイムのご利用はできません」）は、その期間を料金の告知と
// 同じに扱う（期間 "?"）。日付の無い文でも、プランや割引を止める語（休止・対象外 など）があれば notice_unclear（CONVC-07）。
// 終わった期間も捨てない（変換する日・取った日で本体を変えない。CONV2-02。期間が終わった後に取った表の古い告知も、過去の期間に残す）。
// 重なる・隣り合う期間は mergeDatePeriods で 1 つにまとめる（label はまとめた後の範囲。CONV2-03）。
// strict: true なら、どれにも当たらない文（知らない形の告知）があれば notice_unclear（歌広場。v2 の noticePeriods と同じ守り）
export function analyzeNotices(blocks, { today, captured = null, ref = null, strict = false } = {}) {
  const capNum = captured ? dayNumber(captured) : null;
  // 年の無い日付を読む基準の日。表を取った日（無ければ ref、それも無ければ変換する日）
  const baseNum = capNum ?? dayNumber(ref ?? today);
  const result = { periods: [], hours: [], notices: [], notes: [], reason: null, detail: null, covered: new Set(), sighted: [] };
  const fails = [];
  const fail = (reason, detail) => fails.push({ reason, detail: cut(soft(detail), 120) });
  const seen = new Set();
  const dateOf = (n) => (Number.isFinite(n) ? fromDayNumber(n) : null);
  const periods = [];

  for (const raw of blocks) {
    const text = soft(raw);
    if (!text) continue;
    if (TAX_EXCLUDED.test(text)) fail('tax_excluded', text);
    const datedMoney = [];
    const pointers = [];
    for (const piece of text.split(SENTENCE_END)) {
      const sentence = piece.trim().replace(/^[・･•●\s]+/, '');
      if (!sentence || seen.has(sentence)) continue;
      const hours = isHoursSentence(sentence);
      // 営業時間の変更の文の「期間中」は料金の語ではない。料金・価格・金額の語があるときだけ料金の告知としても読む
      const moneyWords = hours ? /料金|価格|金額/.test(sentence) && isMoneySentence(sentence) : isMoneySentence(sentence);
      const windows = noticeWindows(sentence, baseNum);
      // 料金・営業時間の語の無い、日付つきの文は、プランの有無が変わる期間として料金の告知と同じに扱う
      const plain = !moneyWords && !hours;
      const money = moneyWords || (plain && windows.length > 0);
      if (!money && !hours) {
        // 料金や営業時間そのものではないが、プランの有無に関わる日付のない注意書き（「混雑時、フリータイムは制限される場合がございます」）は注記
        if (HEDGE.test(sentence) && /フリータイム|パック|プラン|料金|営業/.test(sentence)) {
          seen.add(sentence);
          result.notes.push(cut(sentence, 500));
        } else if (PLAN_WORD.test(sentence) && DENY_WORD.test(sentence)) {
          // 日付の無い「当面の間フリータイムを休止」: どの日が当てはまるか決められない
          seen.add(sentence);
          fail('notice_unclear', sentence);
        } else if (strict && !HARMLESS.test(sentence)) {
          seen.add(sentence);
          fail('notice_unclear', sentence);
        }
        continue;
      }
      seen.add(sentence);
      if (!windows.length) {
        if (money && POINTER.test(sentence)) pointers.push(sentence);
        else if (money && PRICE_WORD.test(sentence)) fail('notice_unclear', sentence);
        else if (HEDGE.test(sentence)) result.notes.push(cut(sentence, 500));
        else if (strict) fail('notice_unclear', sentence);
        continue;
      }
      result.covered.add(sentence);
      if (money) datedMoney.push(sentence);
      for (const window of windows) {
        if (!Array.isArray(window) || window[0] === -Infinity) {
          // 載っている表が X までの料金だとはっきり書いてある文。X の翌日からは終わりの無い期間 "?"。
          // X より後に取った表（または取った日が分からない表）は、もう通常の表と言えない（period_no_table）
          const until = money && Array.isArray(window) && TABLE_UNTIL.test(sentence) ? untilDay(sentence, baseNum) : null;
          if (until !== null) {
            const from = until + 1;
            result.sighted.push({ from: dateOf(from), to: null, price: true });
            if (capNum === null || capNum > until) fail('period_no_table', sentence);
            else {
              periods.push({ from: dateOf(from), to: null, label: cut(sentence, 80) });
              result.notices.push({ text: cut(sentence, 500), from: dateOf(from), to: null });
            }
            continue;
          }
          // 日付が読めない、または「X まで」だけ（表示中の料金の期限か期間料金の終わりか分からない）
          if (money && (moneyWords || PLAN_WORD.test(sentence) || DENY_WORD.test(sentence))) fail('period_undatable', sentence);
          else if (hours && Array.isArray(window)) {
            // 「12月31日まで営業時間を短縮」: 取った日から X まで（CONVC-12）。X が読めなければ注記
            const end = untilDay(sentence, baseNum);
            const start = capNum ?? baseNum;
            if (end === null) result.notes.push(cut(sentence, 500));
            else if (end >= start) { // X を過ぎても捨てない（変換する日で本体を変えない。CONV2-02）
              result.hours.push({ from: start, to: end, text: cut(sentence, 500) });
              result.notices.push({ text: cut(sentence, 500), from: dateOf(start), to: dateOf(end) });
            }
          } else result.notes.push(cut(sentence, 500));
          continue;
        }
        const [from, to] = window;
        if (money) result.sighted.push({ from: dateOf(from), to: dateOf(to), price: moneyWords });
        if (money) {
          const inside = capNum === null || (capNum >= from && capNum <= to);
          if (inside) fail('period_no_table', sentence);
          else {
            // 終わった期間（期間が終わった後に取った表の古い告知も）も捨てない。過去の期間は先の日の金額を変えない（CONV2-02）
            periods.push({ from: dateOf(from), to: dateOf(to), label: cut(sentence, 80) });
            result.notices.push({ text: cut(sentence, 500), from: dateOf(from), to: dateOf(to) });
          }
        }
        if (hours) {
          result.hours.push({ from, to, text: cut(sentence, 500) });
          if (!money) result.notices.push({ text: cut(sentence, 500), from: dateOf(from), to: dateOf(to) });
        }
      }
    }
    // 「＜年末年始特別料金はこちら＞」のようなリンクの文は、同じ文章に日付つきの同じ時期の告知があれば、その告知が表す。
    const covered = new Set(datedMoney.flatMap((sentence) => sentence.match(SEASONS) ?? []));
    for (const pointer of pointers) {
      const words = pointer.match(SEASONS) ?? [];
      if (datedMoney.length && words.every((word) => covered.has(word))) result.covered.add(pointer);
      else fail('notice_unclear', pointer);
    }
  }

  result.periods = mergeDatePeriods(periods);
  result.hours = result.hours.map((h) => ({ from: dateOf(h.from), to: dateOf(h.to), text: h.text }));
  const first = REASON_ORDER.map((reason) => fails.find((f) => f.reason === reason)).find(Boolean);
  if (first) {
    result.reason = first.reason;
    result.detail = first.detail;
  }
  return result;
}

// 「X まで」だけの文の X（日の番号）。「まで」を外して読み直し、日付が 1 つだけなら X。読めなければ null
function untilDay(sentence, baseNum) {
  if ((sentence.match(/まで|迄/g) ?? []).length !== 1) return null;
  const windows = noticeWindows(sentence.replace(/まで|迄/, ''), baseNum);
  if (windows.length !== 1 || !Array.isArray(windows[0]) || windows[0][0] !== windows[0][1]) return null;
  return windows[0][0];
}

// 期間 [{from, to, label}]（日付の文字列。from が null は始まりなし、to が null は終わりなし）を、重なり・隣り合いを 1 つにまとめて並べる。
// まとめた期間の label は「始まり～終わり: 文 / 文」にする（先頭の期間の label のまま残すと、実際に "?" になる範囲と食い違う。CONV2-03）
export function mergeDatePeriods(periods) {
  const key = (value, edge) => value ?? edge;
  const sorted = [...periods].sort((a, b) => (key(a.from, '') < key(b.from, '') ? -1 : key(a.from, '') > key(b.from, '') ? 1
    : key(a.to, '9999') < key(b.to, '9999') ? -1 : key(a.to, '9999') > key(b.to, '9999') ? 1 : 0));
  const out = [];
  for (const period of sorted) {
    const last = out.at(-1);
    if (last && (last.to === null || period.from === null || period.from <= addDays(last.to, 1))) {
      if (last.to !== null && (period.to === null || period.to > last.to)) last.to = period.to;
      if (!last.labels.includes(period.label)) last.labels.push(period.label);
    } else {
      out.push({ ...period, labels: [period.label] });
    }
  }
  return out.map(({ labels, ...period }) => ({
    ...period, label: labels.length === 1 ? period.label : cut(`${period.from ?? ''}～${period.to ?? ''}: ${labels.join(' / ')}`, 80),
  }));
}

// ---- ほかの店の告知（3 日に 1 回の取得で、全店に出た告知にまだ気づいていない店を守る。CONVC-01） ----

const stamp = (value) => (Number.isInteger(value) && value > 0 ? value : 0);

// 全店の料金の告知の期間と、その告知のある店を取った日時の最小（v2 の convertUtahiroShops の seenAt と同じ）。
// 期間の中で取った店・期間の後で取った店の告知も数える。年の無い日付は、その店を取った日に一番近い年に読む（変換する日に依らない。
// checked_at の無い店だけ today）。blocksOf(shop) は店の告知の文章の配列
export function sightedPeriods(records, { today, blocksOf = (shop) => shop.notices }) {
  const seenAt = new Map();
  for (const shop of Object.values(records ?? {})) {
    if (!shop || typeof shop !== 'object') continue;
    let analysis;
    try {
      const blocks = blocksOf(shop);
      if (!Array.isArray(blocks)) continue;
      const ref = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : null;
      analysis = analyzeNotices(blocks, { today, captured: null, ref });
    } catch {
      continue;
    }
    const at = stamp(shop.checked_at);
    for (const period of analysis.sighted) {
      if (period.from === null || !period.price) continue;
      const key = `${period.from}|${period.to}`;
      const known = seenAt.get(key);
      if (!known || at < known.at) seenAt.set(key, { from: period.from, to: period.to, at, label: `${period.from}～${period.to ?? ''}` });
    }
  }
  // 始まり・見た日時が同じ期間（同じ回に取った 2 店の「11/27～12/17」と「11/27～」）は終わりの早い順（終わりなしは最後）。
  // 店の並びで順が変わると、borrowPeriods の inside（detail の文）が店の並びで変わるため
  const end = (p) => p.to ?? '9999-12-31';
  return [...seenAt.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.at !== b.at ? a.at - b.at
    : end(a) < end(b) ? -1 : end(a) > end(b) ? 1 : 0));
}

// ほかの店の告知の期間（sightedPeriods）のうち、この店に当てるもの borrowed と、この店の表をその期間の中で取ったか inside。
// 最後に確かめた日時は、元データの checked_at と lastSeen（source/seen.json）の新しいほう。自分の告知にある期間（analysis.sighted）、
// 自分の期間（analysis.periods）にすっぽり入る期間は当てない。
// この店を最後に確かめた日（checkedDay）の前日より前に終わった期間は当てない（STABLE-03）。過去の期間を当てても先の日の金額は
// 変わらず、告知を残した店が取り直されるたびに p.at が進んで、当てる・当てないが入れ替わり本体だけが揺れるため。前日に終わった期間は
// 当てる（最後の日の深夜 5 時までの続き）。自分の告知の期間（analysis.periods）は、終わっても読み直すまで残す（CONV2-02。呼び出し側）。
// 期間を当てるかは、この店の確かめた日時（checked_at か seen.json）と、ほかの店の告知を見た日時（p.at）・期間の終わりだけで決まり、
// 変換する日に依らない。当てた期間が外れるのは、(1) この店を p.at より後に確かめたとき、(2) この店を期間の終わりの翌々日以後に
// 確かめたとき。まだ終わっていない期間は、告知のある店が取り直されて p.at が進むと、その前に確かめた店に再び当たることがある
// （特別期間に通常の表を出さない側）。today は使わない（呼び出しの形を変えないために受け取るだけ）
export function borrowPeriods(others, { checkedAt, lastSeen = 0, analysis }) {
  const checked = Math.max(stamp(checkedAt), stamp(lastSeen));
  const checkedDay = checked ? jstDate(checked) : null;
  const ownKeys = new Set(analysis.sighted.map((p) => `${p.from}|${p.to}`));
  const inOwn = (p) => analysis.periods.some((o) => (o.from === null || (p.from !== null && o.from <= p.from))
    && (o.to === null || (p.to !== null && p.to <= o.to)));
  const ended = (p) => checkedDay !== null && p.to !== null && p.to < addDays(checkedDay, -1);
  const borrowed = others.filter((p) => checked < p.at && !ended(p) && !ownKeys.has(`${p.from}|${p.to}`) && !inOwn(p));
  const inside = borrowed.find((p) => checkedDay === null || (checkedDay >= p.from && (p.to === null || checkedDay <= p.to))) ?? null;
  return { borrowed, inside };
}

// 自分の期間と、ほかの店から当てる期間を合わせる
export function withBorrowed(periods, borrowed) {
  return mergeDatePeriods([
    ...periods,
    ...borrowed.map((p) => ({ from: p.from, to: p.to, label: cut(`ほかの店の告知: ${p.label}`, 80) })),
  ]);
}

export const BORROWED_NOTE = 'ほかの店に料金の変更の告知があり、この店の告知をまだ確かめていないため、その期間の金額を表示していません';

// 店ごとの最後に確かめた日時（source/seen.json の file の欄）。読めなければ {}（元データの checked_at だけで判断する）
export function loadSeen(file, root = ROOT) {
  try {
    const seen = JSON.parse(readFileSync(join(root, 'source', 'seen.json'), 'utf8'));
    const files = seen?.files?.[file];
    return files && typeof files === 'object' && !Array.isArray(files) ? files : {};
  } catch {
    return {};
  }
}

// 期間 [{from, to, label}] → schedule の periods（table は "?"）
export function periodsToSchedule(periods, tableOf = '?') {
  return periods.map((p) => ({
    from: p.from, to: p.to, table: tableOf, label: p.label, ...(tableOf === '?' ? { reason: 'period_unknown' } : {}),
  }));
}

// 文から、告知として読み取った部分だけを取り除く（v2 の変換に、v3 が別に扱う告知を見せないため）
export function stripSentences(text, covered) {
  let out = soft(text);
  for (const sentence of covered) {
    const key = sentence.trim();
    if (!key) continue;
    out = out.split(key).join('');
  }
  return out;
}

// 営業時間の変更の告知 → hours.overrides（to が null のものは、エンジンの先読み（60 日）より長い 400 日にする）
export function overridesFromEvents(events, hoursOf) {
  const items = events.map((event) => ({
    from: event.from,
    to: event.to ?? addDays(event.from, 400),
    hours: hoursOf(event),
    label: cut(event.text, 80),
  }));
  items.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const out = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last && last.to >= item.from) {
      // 重なる告知は、どの時間か決められない
      last.to = item.to > last.to ? item.to : last.to;
      last.hours = '?';
      last.label = cut(`${last.label} / ${item.label}`, 200);
    } else {
      out.push(item);
    }
  }
  return out;
}

// ---- v2 の表 → v3 の表 ----

const pair = (open, close) => {
  if (!Number.isInteger(open) || !Number.isInteger(close) || close <= open || close - open > 1440 || close > 2880) return '?';
  return [minutesToClock(open), minutesToClock(close)];
};

// v2 の week（{月:[開,閉],…,日祝,祝前}、分）→ v3 の hours.week。祝日・祝前日は、公式の文に書いてあるときだけ書く
export function weekFromV2(week, text) {
  const t = norm(text);
  const hasHol = /祝(?!前)/.test(t.replace(/祝前日?/g, '前'));
  const hasPre = /祝前/.test(t);
  const keys = { 月: 'mon', 火: 'tue', 水: 'wed', 木: 'thu', 金: 'fri', 土: 'sat', 日: 'sun' };
  const out = {};
  for (const [kanji, key] of Object.entries(keys)) out[key] = week?.[kanji] ? pair(...week[kanji]) : '?';
  if (hasHol && week?.日祝) out.hol = pair(...week.日祝);
  if (hasPre && week?.祝前) out.pre_hol = pair(...week.祝前);
  return out;
}

const INCLUDED_DRINK = new Set(['飲み放題込み', 'ドリンクバー付']);

const drinkFields = (plan, customers) => {
  const out = {};
  const base = plan.drink ?? '';
  const forMap = {};
  for (const customer of ['学生会員', '学生']) if (plan.student_drink && customers.includes(customer)) forMap[customer] = plan.student_drink;
  if (plan.senior_drink && customers.includes('シニア')) forMap['シニア'] = plan.senior_drink;
  if (base) out.drink = base;
  if (Object.keys(forMap).length) out.drink_for = forMap;
  const needs = customers.filter((customer) => (forMap[customer] ?? base) === '1ドリンク別');
  if (needs.length) {
    const text = needs.length === customers.length
      ? '1ドリンク別（ワンドリンクの注文が必要）'
      : `${needs.join('・')}は1ドリンク別（ワンドリンクの注文が必要）`;
    out.order_requirements = [{ code: 'one_drink', text }];
  }
  // ソフトドリンクの飲み放題が金額に込みか（jankara/docs/report/07-drink-display.md §5）。「飲み放題込み」（メガビッグ）・「ドリンクバー付」
  // （JOYSOUND）は true、「1ドリンク別」は false。区分によって違う・書いていないプランは決められないので "?"。込みでも 1ドリンク別でもない
  // プランは、注文の義務も分からない（code unknown）
  const values = new Set(customers.map((customer) => forMap[customer] ?? base));
  if (values.size && [...values].every((value) => INCLUDED_DRINK.has(value))) out.drink_bar = true;
  else if (values.size === 1 && values.has('1ドリンク別')) out.drink_bar = false;
  else out.drink_bar = '?';
  if (!out.order_requirements && out.drink_bar !== true) out.order_requirements = unknownOrder();
  return out;
};

// 金額のセルがすべて "?" で、窓だけ分かるプラン。読めずに外したプランが、ほかのプランを「最安」にしないための印
export function placeholderPlan(name, window, customers) {
  return {
    kind: 'free', name: cut(name, 200), category: categoryOf(name, 'free'), window,
    rows: [{ label: '全日', days: [...WEEK], prices: customers.map(() => '?') }],
  };
}

// 時間帯の端の位置（OPEN は最初、CLOSE は最後）
const edgePos = (edge) => (edge === 'OPEN' ? -1 : edge === 'CLOSE' ? 1e6 : clockToMinutes(edge));
const sameWindow = (a, b) => a.from === b.from && a.to === b.to;
const rowKey = (row) => row.days.join('+');
const isEmptyRow = (row) => row.__empty === true;
const stripRow = ({ __empty, ...row }) => row;

// 単位料金のプラン（窓が違ってよい）を、重ならない時間帯 bands と、時間帯ごとの単位料金のプランにする。
// 窓が重ならなければそのまま。重なるとき（平日は 11:00～18:00、土日祝は 10:00～18:00 など）は、窓の端で時間帯を区切り、
// 時間帯ごとに、その時間帯を含む窓の行（曜日区分の行）を合わせる。行の区分けが違う、同じ区分に別の金額がある、は error
function slotBands(slots) {
  const windows = [];
  for (const slot of slots) if (!windows.some((w) => sameWindow(w, slot.window))) windows.push(slot.window);
  windows.sort((a, b) => edgePos(a.from) - edgePos(b.from));
  const overlapping = windows.some((w, i) => i > 0 && edgePos(windows[i - 1].to) > edgePos(w.from));
  if (!overlapping) {
    return {
      bands: windows,
      plans: slots.map((slot) => ({ ...slot.plan, band: windows.findIndex((w) => sameWindow(w, slot.window)), rows: slot.rows.map(stripRow) })),
    };
  }
  const points = [...new Set(windows.flatMap((w) => [w.from, w.to]))].sort((a, b) => edgePos(a) - edgePos(b));
  const bands = [];
  const plans = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const [from, to] = [points[i], points[i + 1]];
    const covering = slots.filter((slot) => edgePos(slot.window.from) <= edgePos(from) && edgePos(to) <= edgePos(slot.window.to));
    if (!covering.length) continue;
    const keys = new Set(covering.map((slot) => slot.rows.map(rowKey).sort().join('|')));
    if (keys.size !== 1) return { error: 'band-rows' };
    const merged = [];
    for (const row of covering[0].rows) {
      const candidates = covering.map((slot) => slot.rows.find((r) => rowKey(r) === rowKey(row)));
      const real = candidates.filter((r) => !isEmptyRow(r));
      const values = new Set(real.map((r) => JSON.stringify(r.prices)));
      if (values.size > 1) return { error: 'band-conflict' };
      merged.push(stripRow(real[0] ?? candidates[0]));
    }
    const drinks = new Set(covering.map((slot) => JSON.stringify(slot.plan)));
    if (drinks.size > 1) return { error: 'band-drink' };
    bands.push({ from, to });
    plans.push({ ...covering[0].plan, band: bands.length - 1, rows: merged });
  }
  return { bands, plans };
}

// v2 の regular（[{band: '30分'|'フリータイム', plans:[{name, hours, last_entry, drink, days:[{day, prices}]}]}]）から v3 の表を 1 つ作る。
// emptyAs(plan, row): 金額のない日（v2 の空の行）を null（公式に提供なし）にするか "?" にするか。既定は "?"。
// extraPlans: 先に作った別のプラン（placeholderPlan）。戻り値 { table } か { error }
export function tableFromV2(groups, { emptyAs = () => '?', extraPlans = [] } = {}) {
  const v2plans = groups.flatMap((group) => group.plans.map((plan) => ({ plan, slot: group.band === '30分' })));
  const customers = presentCustomers(v2plans.flatMap(({ plan }) => plan.days));
  if (!customers.length) return { error: 'no-customers' };
  const slots = [];
  const fixed = [];
  for (const { plan, slot } of v2plans) {
    const window = parseWindow(plan.hours);
    if (!window) return { error: `window: ${plan.hours}` };
    // v2 が「平日」と名づけた列は、公式の列の曜日（explicitDays で添えた columnDays）で書く（ILIFE-02）
    const base = rowsFromV2(plan.days.map((row) => (row.columnDays ? { ...row, day: row.columnDays } : row)), customers);
    if (!base) return { error: `days: ${plan.days.map((row) => row.day).join('/')}` };
    base.forEach((row, i) => {
      if (!Object.keys(plan.days[i].prices ?? {}).length) {
        row.prices = customers.map(() => emptyAs(plan, plan.days[i]));
        row.__empty = true;
      }
    });
    const rows = completeRows(base, '?').map((row) => (row.__empty === undefined && row.label === '（表に記載なし）' ? { ...row, __empty: true } : row));
    const common = { name: cut(plan.name, 200), ...drinkFields(plan, customers) };
    if (slot) {
      slots.push({ window, rows, plan: { kind: 'unit', ...common, category: 'slot', unit: 30 } });
      continue;
    }
    const lastEntry = parseLastEntry(plan.last_entry ?? '', window);
    const entry = lastEntry === undefined ? { last_entry: '?' } : lastEntry === null ? {} : { last_entry: lastEntry };
    const pack = /(\d+)時間パック/.exec(norm(plan.name));
    fixed.push(pack
      ? { kind: 'pack', ...common, category: categoryOf(plan.name, 'free'), window, minutes: Number(pack[1]) * 60, rows: rows.map(stripRow), ...entry }
      : { kind: 'free', ...common, category: categoryOf(plan.name, 'free'), window, rows: rows.map(stripRow), ...entry });
  }
  const unit = slotBands(slots);
  if (unit.error) return { error: unit.error };
  return {
    table: { customers, bands: unit.bands, plans: [...unit.plans, ...fixed, ...extraPlans.map((make) => make(customers))] },
  };
}

// ---- メガビッグ ----

const LAST_ENTRY = /最終受付(?:時間)?(?:は)?:?\(?(\d{1,2})(?::(\d{2})|時(?:(\d{1,2})分)?)\)?(?:まで)?/g;
const RECEPTION = /受付時間:?\(?(OPEN|\d{1,2}:\d{2})[-~〜～](CLOSE|\d{1,2}:\d{2})\)?/gi;
const PRICE_FILE = /\.(?:pdf|png|jpe?g|gif|webp|svg)(?:[?#].*)?$/i;

// 時間帯の欄から、プラン名と窓を読む（v2 の splitTime と同じ分け方）
function timeInfo(time, title = '') {
  const text = norm(time);
  const withoutEntry = text.replace(LAST_ENTRY, '').replace(RECEPTION, '').replace(/\(\)/g, '');
  const lead = /^(.*?)(?=OPEN|\d{1,2}:\d{2}|\d{1,2}時(?!間)|$)/i.exec(withoutEntry)[1];
  const name = lead.replace(/[(【[]+$/, '');
  const range = parseTimeRange(withoutEntry.slice(lead.length));
  const window = range ? parseWindow(`${range.start}~${range.end}`) : null;
  return { label: name || norm(title) || text, name: name || norm(title) || text, window };
}

// 列がすべて「-」の曜日の表記（公式に提供なし）。表の列から読む
function dashDays(section, dayLabelsOf) {
  const out = new Set();
  const rows = (section.rows ?? []).map((row) => row.slice(1).map((cell) => norm(cell)));
  const labels = dayLabelsOf(section);
  if (!labels) return out;
  labels.forEach((label, index) => {
    if (rows.length && rows.every((row) => /^[-‐‑‒–—―−ー]$/.test(row[index] ?? ''))) out.add(label);
  });
  return out;
}

const MB_DEFAULT_PRECEDENCE = undefined; // 優先はチェーンの規則（D2）で決まる。ここでは既定（祝日 > 曜日）のまま検査する

// 告知を読む場所。v2 と同じ場所（表の外の文・捨てた表・時間帯の欄・備考・見出し・表の見出しと行の名前）と、営業時間の文
function noticeBlocks(shop) {
  const sections = shop.sections ?? [];
  const skipped = shop.skipped ?? [];
  return [
    ...(shop.notices ?? []), ...sections.map((s) => s.heading ?? ''),
    ...skipped.flatMap((item) => [item.time, item.title, item.note]),
    ...sections.flatMap((s) => [s.time, s.note, ...(s.header ?? []), ...(s.rows ?? []).map((row) => row?.[0])]),
    shop.hours ?? '',
  ];
}

// 1 店の行を作る。shop は source/megabig_prices.json の 1 店、today は 'YYYY-MM-DD'。
// others はほかの店の料金の告知の期間（sightedPeriods）、lastSeen はこの店を最後に確かめた日時（source/seen.json。epoch 秒）
export function megabigRow(id, shop, { today, others = [], lastSeen = 0 }) {
  const bad = (reason, detail, extra) => unknownRow(id, reason, { detail, ...extra });
  if (!shop || typeof shop !== 'object') return bad('not_collected', 'record');
  if (shop.missing) {
    // 表が無く、「12月1日(火)～1月3日(日)年末料金になります」とだけ書いてあるページ（2026-12 の 4 店。うち 2 店は期間の料金の別のページへの
    // リンクがある）は、読み取りの失敗ではなく期間の告知。別の表・文字の金額・PDF や画像の料金表へのリンクがある記録と、文を切った記録は、
    // 読めていないものが残るので unreadable のまま
    const page = shop.page_text;
    const captured = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : null;
    if (shop.missing === 'no-slot-table' && captured && page && page.tables === 0 && page.text?.length === page.text_length
        && Array.isArray(page.notices) && !page.sections?.length && !page.skipped?.length
        && !/\d\s*(?:円|\(税)|[¥\\]\s*\d/.test(page.text.normalize('NFKC')) && !(page.links ?? []).some((href) => PRICE_FILE.test(String(href)))) {
      const { reason, detail } = analyzeNotices(page.notices, { today, captured });
      if (reason === 'period_no_table' || reason === 'period_undatable') return bad(reason, detail);
    }
    return bad('unreadable', `missing: ${shop.missing}`);
  }
  // 表の外の文（notices）とページのリンク（links。料金の PDF・画像への誘導を見る）は、表を読めた記録に取得が必ず書く
  // （update_megabig.py。notices の無い古い記録は取り直す）。欄が無い・null・型が違う店は、告知が無いと決められないので読まない
  // （C7-07。空の配列だけが「無い」）
  const unread = ['notices', 'links'].filter((key) => !Array.isArray(shop[key]) || shop[key].some((text) => typeof text !== 'string'));
  if (unread.length) return bad('not_collected', `fields-missing ${unread.join(',')}`);
  // 表の欄（見出し・時間帯・題・注記・列・行）も取得が必ず書く。欠けた・型の違う表は、「土日祝の1名様利用は+100円」のような注意が
  // 消えているかもしれないので使わない（注記の無い表は空の文字列）
  const text = (value) => typeof value === 'string';
  const whole = (s) => s && typeof s === 'object' && [s.heading, s.time, s.title, s.note].every(text) && Array.isArray(s.header) && s.header.every(text)
    && Array.isArray(s.rows) && s.rows.every((row) => Array.isArray(row) && row.every(text));
  if (!Array.isArray(shop.sections) || !shop.sections.every(whole)) return bad('not_collected', 'fields-missing sections');
  if (shop.unread_tables) return bad('unreadable', 'unread-table');
  const skipped = shop.skipped ?? [];
  if (skipped.some((item) => item.reason === 'price-cell' || item.reason === 'shape')) return bad('unreadable', 'unread-table');
  if ((shop.links ?? []).some((href) => PRICE_FILE.test(String(href)))) return bad('notice_unclear', 'price-link');
  const sections = shop.sections ?? [];
  const captured = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : null;

  const analysis = analyzeNotices(noticeBlocks(shop), { today, captured });
  if (analysis.reason) return bad(analysis.reason, analysis.detail, { notices: analysis.notices, notes: analysis.notes });
  const { borrowed, inside } = borrowPeriods(others, { checkedAt: shop.checked_at, lastSeen, today, analysis });
  if (inside) {
    return bad('period_no_table', `ほかの店の告知の期間の中で取った表: ${inside.label}`, { notices: analysis.notices, notes: analysis.notes });
  }
  const allPeriods = withBorrowed(analysis.periods, borrowed);

  // v2 の変換に渡す。v3 が期間として扱った文は取り除く（v2 は期間の告知があると店ごと外すため）
  const clean = (text) => stripSentences(text, analysis.covered);
  const options = {
    // v2 の読み取りの「今日」は、表を取った日にする（年の読み方と「今日以降の告知」の判定を変換する日に依らせない。CONV2-02）。
    // 取った日は変換する日以前なので、v2 が店を外す告知は今日で読むより多いか同じ（安全側）
    today: captured ?? today,
    explicitDays: true,
    notices: (shop.notices ?? []).map(clean),
    links: shop.links ?? [],
    skipped: skipped.map((item) => ({ ...item, time: clean(item.time), title: clean(item.title), note: clean(item.note) })),
    missing: shop.missing,
    unread_tables: shop.unread_tables,
  };
  const cleanSections = sections.map((s) => ({ ...s, heading: clean(s.heading), time: clean(s.time), note: clean(s.note) }));
  const hoursText = clean(shop.hours ?? '');
  const result = convertMegabig(cleanSections, hoursText, options);
  if (result.reason) {
    const reason = /^period-notice$/.test(result.reason) ? 'notice_unclear' : 'unreadable';
    return bad(reason, `v2: ${result.reason}`, { notices: analysis.notices, notes: analysis.notes });
  }

  // 読めずに外したプランを、金額が "?" のプランとして残す。窓が読めないものは注記にする
  const infos = [
    ...sections.map((s) => ({ ...timeInfo(s.time, s.header?.[0]), section: s })),
    ...skipped.map((item) => ({ ...timeInfo(item.time, item.title), section: null })),
  ];
  const extraPlans = [];
  const notes = [...analysis.notes];
  if (borrowed.length) notes.push(BORROWED_NOTE);
  for (const item of result.dropped ?? []) {
    if (item.partial) continue;
    const info = infos.find((candidate) => candidate.label === item.plan);
    if (info?.window) {
      extraPlans.push((customers) => placeholderPlan(info.name, info.window, customers));
      notes.push(`「${cut(info.name, 40)}」は公式の表を読み取れないため、金額を表示していません`);
    } else {
      notes.push(`「${cut(item.plan, 40)}」は公式の表を読み取れないため、金額を表示していません`);
    }
  }

  // 公式に「-」の列は提供なし（null）。それ以外の空の行（1 人の料金が決まらない日、表に載っていない曜日）は "?"
  const dashes = new Map();
  for (const info of infos) {
    if (!info.section) continue;
    const slot = /30分/.test(norm(info.section.header?.[0]));
    const key = `${slot ? '30分' : info.name}|${info.window?.from}|${info.window?.to}`;
    const set = dashDays(info.section, dayLabelsOfSection);
    if (set.size) dashes.set(key, set);
  }
  const emptyAs = (plan, row) => {
    const window = parseWindow(plan.hours);
    const labels = dashes.get(`${plan.name}|${window?.from}|${window?.to}`);
    return labels?.has(row.day) ? null : '?';
  };

  const regular = tableFromV2(result.regular, { emptyAs, extraPlans });
  if (regular.error) return bad('conversion_error', regular.error, { notices: analysis.notices, notes });
  const tables = [regular.table];
  let soloIndex = null;
  if (result.solo?.length) {
    const soloPlans = new Map(result.solo.flatMap((group) => group.plans.map((p) => [`${group.band}|${p.name}|${p.hours}`, p])));
    // 1 名様の文の無いプランは、金額のある日を "?" にする（チェーンの solo の規則が unknown なので通常の金額を写さない。ILIFE-03。
    // bigecho.mjs の soloTableFromV2 と同じ）。金額の無い日（提供なし・決められない日）は空のまま（"?"）
    const unknownSolo = (plan) => ({
      ...plan,
      days: plan.days.map((row) => ({ ...row, prices: Object.fromEntries(Object.keys(row.prices ?? {}).map((customer) => [customer, '?'])) })),
    });
    const merged = result.regular.map((group) => ({
      ...group, plans: group.plans.map((p) => soloPlans.get(`${group.band}|${p.name}|${p.hours}`) ?? unknownSolo(p)),
    }));
    const solo = tableFromV2(merged, { emptyAs: () => '?', extraPlans });
    if (solo.error) return bad('conversion_error', `solo: ${solo.error}`, { notices: analysis.notices, notes });
    tables.push(solo.table);
  }
  const { tables: unique, index } = dedupeTables(tables);
  const periods = periodsToSchedule(allPeriods);
  const schedule = { regular: { base: index[0], periods } };
  if (index.length > 1 && index[1] !== index[0]) {
    soloIndex = index[1];
    schedule.solo = { base: soloIndex, periods: periodsToSchedule(allPeriods) };
  }

  const row = { id, status: 'priced', tables: unique, schedule };
  const week = weekFromV2(result.week, shop.hours);
  const hours = { text: cut(soft(shop.hours ?? ''), 2000), week };
  if (analysis.hours.length) {
    hours.overrides = overridesFromEvents(analysis.hours, () => '?');
  }
  if (soft(shop.hours ?? '')) row.hours = hours;
  if (analysis.notices.length) row.notices = analysis.notices;
  if (notes.length) row.notes = [...new Set(notes)];
  return finalizeRow(row, { name: NAME, precedence: MB_DEFAULT_PRECEDENCE });
}

// v2 の dayLabels と同じ列の読み方（scripts/web/bigecho.js の parseDays・dayLabels）
function dayLabelsOfSection(section) {
  const columns = (section.header ?? []).slice(1).map((label) => parseDays(label));
  if (!columns.length || columns.some((days) => !days)) return null;
  const mapped = dayLabels(columns);
  return mapped ? mapped.labels : null;
}

// ---- 閉店した店（POLICIES 2.7） ----

// update_megabig.py の CLOSED と同じ形。取得は、この日付を過ぎた店を読まず、料金の記録を消す。
// Python の \d は全角の数字にも当たるので、数字だけを半角にしてから当てる（全角の「／」はどちらも読まない）
const CLOSED_NAME = /【(\d{4})\/(\d{1,2})\/(\d{1,2})閉店】/;
const halfDigits = (text) => text.replace(/[０-９]/g, (digit) => digit.normalize('NFKC'));

// 店の一覧（chains.json の中身）の店名に閉店の日があり、その日が一覧の更新日より前の店 → { id: 'YYYY-MM-DD' }。
// 変換する日は使わない（元データだけで決まる）。更新日が無い一覧・暦に無い日付は数えない
export function closedShops(registry, chain) {
  const out = {};
  if (!Number.isInteger(registry?.updated_at) || registry.updated_at <= 0) return out;
  const asOf = jstDate(registry.updated_at);
  const shops = Array.isArray(registry.shops) ? registry.shops : Object.values(registry.shops ?? {});
  for (const shop of shops) {
    const found = shop?.chain === chain ? CLOSED_NAME.exec(halfDigits(String(shop.name ?? ''))) : null;
    if (!found) continue;
    const date = `${found[1]}-${found[2].padStart(2, '0')}-${found[3].padStart(2, '0')}`;
    // lib の dayNumber は暦に無い日付で例外になるので、先に確かめる
    const day = new Date(`${date}T00:00:00Z`);
    if (!Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === date && date < asOf) out[shop.id] = date;
  }
  return out;
}

// 料金の記録の無い店の行。閉店した店は closed
function noRecordRow(id, closedDate) {
  return closedDate
    ? unknownRow(id, 'closed', { detail: `店の一覧の店名: ${closedDate} で閉店` })
    : unknownRow(id, 'not_collected', { detail: 'source にありません' });
}

// ---- 全店 ----

// records: source/megabig_prices.json の shops。ids: chains.json のメガビッグの店の id（元データに無い店は not_collected）。
// seen: 店ごとの最後に確かめた日時（loadSeen）。closed: 閉店した店（closedShops）
export function megabigRows(records, { today, ids = [], seen = {}, closed = {} } = {}) {
  const rows = [];
  const all = new Set([...Object.keys(records ?? {}), ...ids]);
  const others = sightedPeriods(records, { today, blocksOf: noticeBlocks });
  for (const id of all) {
    let row;
    try {
      row = records?.[id]
        ? megabigRow(id, records[id], { today, others, lastSeen: seen?.[id] })
        : noRecordRow(id, closed[id]);
    } catch (error) {
      row = unknownRow(id, 'conversion_error', { detail: `例外: ${error?.message ?? error}` });
    }
    rows.push(row);
  }
  return rows;
}

export function registryIds(chain, root = ROOT) {
  const registry = JSON.parse(readFileSync(join(root, 'chains.json'), 'utf8'));
  const shops = Array.isArray(registry.shops) ? registry.shops : Object.values(registry.shops);
  return shops.filter((shop) => shop.chain === chain).map((shop) => shop.id);
}

export function todayJst(env = process.env, now = Date.now()) {
  const given = env.CONVERT_TODAY;
  if (given && /^\d{4}-\d{2}-\d{2}$/.test(given)) return given;
  return jstDate(Math.floor(now / 1000));
}

// build/v3/megabig.jsonl を書く
export function run({ root = ROOT, today = todayJst(), out = join(root, 'build', 'v3', `${NAME}.jsonl`) } = {}) {
  const source = JSON.parse(readFileSync(join(root, 'source', 'megabig_prices.json'), 'utf8'));
  const ids = existsSync(join(root, 'chains.json')) ? registryIds('メガビッグ', root) : [];
  const closed = existsSync(join(root, 'chains.json'))
    ? closedShops(JSON.parse(readFileSync(join(root, 'chains.json'), 'utf8')), 'メガビッグ') : {};
  const rows = megabigRows(source.shops, { today, ids, seen: loadSeen('source/megabig_prices.json', root), closed });
  const written = writeLines(out, NAME, rows);
  return { rows, today, ...written };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv.indexOf('--today');
  const today = arg > 0 ? process.argv[arg + 1] : todayJst();
  const { rows, count } = run({ today });
  const by = {};
  for (const row of rows) by[row.status === 'priced' ? 'priced' : `unknown:${row.reason}`] = (by[row.status === 'priced' ? 'priced' : `unknown:${row.reason}`] ?? 0) + 1;
  console.log(`megabig v3: ${count} 店 (${today})`, JSON.stringify(by));
}
