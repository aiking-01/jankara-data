// JOYSOUND 直営店の v3 変換（D3f）。仕様は schema/v3/SPEC.md、共通の部品は megabig.mjs。
//
// 読むもの: source/joysound_prices.json（update_joysound_prices.py の記録。status で状態を持つ）。
// v2 の scripts/web/joysound.js（convertJoysound: 表の曜日・プラン・飲み物の読み）は import するだけで、変えない。書くもの: build/v3/joysound.jsonl だけ。
//
// 状態ごとの行:
// - contact（「料金は店舗にお問い合わせください」）: 通常の表も不明。unknown / contact_only。
// - season（年末年始などの告知がまだ終わっていない）: 取得の記録は表を残していない（sections が空）ので、期間の中で取った表しかない。
//   unknown / period_no_table（告知の期間と原文は notices に残す）。記録が表（sections と notes）を残すようになれば、
//   告知の始まりより前に取った表は、期間を "?"、期間の外は通常の表にする（R4(b) は採らない）。
// - priced: 表を v3 の表にする。告知（記録では終わっていない告知は season になるので、普通は無い）があれば期間を "?" にする。
// - unparsed: unreadable。unverified・旧形式: not_collected。
// 出力は元データ（店の記録と checked_at）だけで決まり、変換する日（today）に依らない（CONV2-02）。終わった告知の期間も捨てない
// （記録から告知が消えたときだけ消える。過去の期間は先の日の金額を変えない）。today は checked_at の無い店の年の基準にだけ使う。
// 日付のない常時の注意書き（「春休み・夏休み・年末年始など時期により料金が異なる場合がございます」）は、期間の告知にせず注記。
// ただし金額に関わる語（料金が異なる）なら、どの日が当てはまるか決められないので店を unknown（notice_unclear）にする。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCOPE, convertJoysound } from '../web/joysound.js';
import { dayNumber, dedupeTables, jstDate, parseWindow, writeLines } from './lib.mjs';
import {
  ROOT, analyzeNotices, finalizeRow, mergeDatePeriods, periodsToSchedule, registryIds, tableFromV2, todayJst, unknownRow,
} from './megabig.mjs';

export const NAME = 'joysound';

const cut = (text, n = 200) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

// 記録の告知 {from, until, text}（epoch 秒。null あり）を読む。
// 日付のある告知: 期間にする。始まりは日付、終わりは「終わりの日は翌朝 6 時まで」なので 6 時間と 1 秒を引いた日付。
// 始まりが null で終わりがある告知は、載っている間（取得したとき）に効いていた。日付のない告知は文章から読む。
// 終わった期間も捨てない（変換する日・取った日で本体を変えない。CONV2-02）。まとめた期間の label は範囲を書く（CONV2-03）
function readNotices(notices, { today, captured }) {
  const out = { periods: [], notices: [], notes: [], reason: null, detail: null };
  const capNum = captured ? dayNumber(captured) : null;
  const undated = [];
  let reason = null;
  const set = (code, detail) => {
    const order = ['period_undatable', 'period_no_table', 'notice_unclear'];
    if (!reason || order.indexOf(code) < order.indexOf(reason.code)) reason = { code, detail: cut(String(detail), 120) };
  };
  for (const notice of notices ?? []) {
    const text = String(notice?.text ?? '').trim();
    const hasFrom = Number.isInteger(notice?.from);
    const hasUntil = Number.isInteger(notice?.until);
    if (!hasFrom && !hasUntil) {
      if (text) undated.push(text);
      continue;
    }
    const from = hasFrom ? jstDate(notice.from) : null;
    const to = hasUntil ? jstDate(notice.until - 6 * 3600 - 1) : null;
    if (from && to && from > to) {
      set('period_undatable', text);
      continue;
    }
    const fromNum = from ? dayNumber(from) : -Infinity;
    const toNum = to ? dayNumber(to) : Infinity;
    out.notices.push({ text: cut(text || '期間の告知', 2000), from, to });
    if (capNum === null || (capNum >= fromNum && capNum <= toNum)) set('period_no_table', text); // 告知が出ているときに取った表
    else out.periods.push({ from, to, label: cut(text || '期間の告知', 80) }); // 終わった期間も残す（過去の期間は先の日の金額を変えない）
  }
  const analysis = analyzeNotices(undated, { today, captured });
  out.notes.push(...analysis.notes);
  if (analysis.reason) set(analysis.reason, analysis.detail);
  for (const period of analysis.periods) out.periods.push(period);
  out.notices.push(...analysis.notices);
  out.periods = mergeDatePeriods(out.periods);
  if (reason) {
    out.reason = reason.code;
    out.detail = reason.detail;
  }
  return out;
}

// 公式の営業時間が「11:00～翌5:00」のように 1 つだけなら、全日の営業時間にする。それ以外は文だけ
function hoursOf(text) {
  const value = String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
  if (!value) return null;
  const hours = { text: cut(value, 2000) };
  const match = /^(\d{1,2}:\d{2})[〜~-](翌?\d{1,2}:\d{2})$/.exec(value);
  const window = match ? parseWindow(`${match[1]}~${match[2]}`) : null;
  if (window && /^\d{2}:/.test(window.from) && /^\d{2}:/.test(window.to)) {
    const pair = [window.from, window.to];
    hours.week = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((key) => [key, pair]));
  }
  return hours;
}

const STATUS_ROW = {
  contact: ['contact_only', '料金は店舗にお問い合わせください（公式）'],
  unparsed: ['unreadable', '料金表を読めません（記録の status: unparsed）'],
  unverified: ['not_collected', '旧形式の記録で、取り直せていません（status: unverified）'],
};

// ---- 期間の告知が「料金は店舗に問い合わせ」の記録（2026-12-24。POLICIES 2.8） ----
// どちらも文の全体が一致したときだけ（NFKC・空白を除く）。ほかの文が 1 つでもあれば、期間の料金や料金表の場所を書いているかも
// しれないので contact_only にしない
const flat = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
const ASK_SEASON = flat('現在、年末年始特別料金を実施しております。記載の料金・コースと異なる場合がございますので、料金については、店舗までお問い合わせください。');
// 日付の無い一般の注意書き。「（時期の名前の並び）など時期により料金が異なる場合がございます」と、その「直接店舗へお問合せ下さい」付き
const SEASON_NAME = '(?:春休み|夏休み|ゴールデンウ[ィイ]ーク|年末年始)(?:期間)?';
const CAUTION = new RegExp(`^${SEASON_NAME}(?:[・、]${SEASON_NAME})*など時期に(?:より|よって)料金が異なる場合がございます`
  + '(?:ので、直接店舗へお問合せ下さい)?。?$');

// season の記録が contact_only（公式に数字なし）と言える形なら detail、違えば null。日付のある告知の全部が ASK_SEASON で
// 始まりと終わりがあり、確かめた日がその期間（終わりの翌日まで）の中。日付の無い告知は CAUTION だけ。
// 期間の中の表を残した記録（season_table）は、告知の全文も全部がこの 2 つの文のとき
function askDuringSeason(shop, captured) {
  if (shop.status !== 'season' || !captured || !Array.isArray(shop.notices)) return null;
  if (shop.season_table !== undefined) {
    const texts = shop.season_table?.notice_texts;
    if (!Array.isArray(texts) || !texts.every((text) => flat(text) === ASK_SEASON || CAUTION.test(flat(text)))) return null;
  }
  let found = null;
  for (const notice of shop.notices) {
    if (!notice || typeof notice.text !== 'string') return null;
    const text = flat(notice.text);
    if (notice.from === null && notice.until === null) {
      if (!CAUTION.test(text)) return null;
      continue;
    }
    if (!Number.isInteger(notice.from) || !Number.isInteger(notice.until) || text !== ASK_SEASON) return null;
    const from = jstDate(notice.from);
    const to = jstDate(notice.until - 6 * 3600 - 1);
    if (dayNumber(captured) >= dayNumber(from) && dayNumber(captured) <= dayNumber(to) + 1) {
      found = `公式の告知: ${from}〜${to} の料金は店舗に問い合わせ（記載の料金・コースと異なる場合がある）`;
    }
  }
  return found;
}

// 1 店の行を作る。shop は source/joysound_prices.json の 1 店
export function joysoundRow(id, shop, { today }) {
  if (!shop || typeof shop !== 'object') return unknownRow(id, 'not_collected', { detail: 'record' });
  if (shop.scope !== SCOPE) return unknownRow(id, 'not_collected', { detail: `旧形式の記録（scope: ${shop.scope}）` });
  const captured = Number.isInteger(shop.checked_at) ? jstDate(shop.checked_at) : null;
  const notices = readNotices(Array.isArray(shop.notices) ? shop.notices : [], { today, captured });
  const info = { notices: notices.notices, notes: notices.notes };
  if (STATUS_ROW[shop.status]) {
    const [reason, detail] = STATUS_ROW[shop.status];
    return unknownRow(id, reason, { detail, ...info });
  }
  if (shop.status !== 'priced' && shop.status !== 'season') return unknownRow(id, 'not_collected', { detail: `status: ${shop.status}` });
  const ask = askDuringSeason(shop, captured);
  if (ask) return unknownRow(id, 'contact_only', { detail: ask, ...info });
  // 表（sections）が無い season は、期間の中で取った表しか無い
  if (!Array.isArray(shop.sections) || !shop.sections.length) {
    if (shop.status === 'season') return unknownRow(id, 'period_no_table', { detail: '告知の期間中で、表を残していません（season）', ...info });
    return unknownRow(id, 'unreadable', { detail: 'sections がありません', ...info });
  }
  // 金額を出す記録（priced）の期間告知は、取得が必ず書く（update_joysound_prices.py。無ければ []）。欄が無い・null・型が違う店は、
  // 告知が無いと決められないので読まない（C7-07。空の配列だけが「告知なし」。問い合わせなどの金額を出さない記録は欄が無くてよい）
  if (!Array.isArray(shop.notices) || shop.notices.some((notice) => !notice || typeof notice !== 'object')) {
    return unknownRow(id, 'not_collected', { detail: 'fields-missing notices', ...info });
  }
  if (notices.reason) return unknownRow(id, notices.reason, { detail: notices.detail, ...info });
  if (!shop.notes || typeof shop.notes !== 'object' || Array.isArray(shop.notes)
    || Object.values(shop.notes).some((lines) => !Array.isArray(lines))) {
    return unknownRow(id, 'unreadable', { detail: '飲み物の決まり（notes）を確かめていません', ...info });
  }
  const v2 = convertJoysound(shop.sections, shop.opening_hours, { notes: shop.notes });
  if (v2.reason) return unknownRow(id, 'unreadable', { detail: `v2: ${v2.reason}`, ...info });
  const built = tableFromV2(v2.regular); // 表に載っていない日・読めなかったプランは "?"（不明）
  if (built.error) return unknownRow(id, 'unreadable', { detail: `表にできません: ${built.error}`, ...info });
  const { tables, index } = dedupeTables([built.table]);
  const row = {
    id, status: 'priced', tables,
    schedule: { regular: { base: index[0], periods: periodsToSchedule(notices.periods) } },
  };
  const hours = hoursOf(shop.opening_hours);
  if (hours) row.hours = hours;
  if (notices.notices.length) row.notices = notices.notices;
  if (notices.notes.length) row.notes = [...new Set(notices.notes)];
  return finalizeRow(row, { name: NAME });
}

export function joysoundRows(records, { today, ids = [] } = {}) {
  const rows = [];
  for (const id of new Set([...Object.keys(records ?? {}), ...ids])) {
    let row;
    try {
      row = records?.[id] ? joysoundRow(id, records[id], { today }) : unknownRow(id, 'not_collected', { detail: 'source にありません' });
    } catch (error) {
      row = unknownRow(id, 'conversion_error', { detail: `例外: ${error?.message ?? error}` });
    }
    rows.push(row);
  }
  return rows;
}

export function run({ root = ROOT, today = todayJst(), out = join(root, 'build', 'v3', `${NAME}.jsonl`) } = {}) {
  const source = JSON.parse(readFileSync(join(root, 'source', 'joysound_prices.json'), 'utf8'));
  const ids = existsSync(join(root, 'chains.json')) ? registryIds('JOYSOUND', root) : [];
  const rows = joysoundRows(source.shops, { today, ids });
  return { rows, today, ...writeLines(out, NAME, rows) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv.indexOf('--today');
  const today = arg > 0 ? process.argv[arg + 1] : todayJst();
  const { rows, count } = run({ today });
  const by = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `unknown:${row.reason}`;
    by[key] = (by[key] ?? 0) + 1;
  }
  console.log(`joysound v3: ${count} 店 (${today})`, JSON.stringify(by));
}
