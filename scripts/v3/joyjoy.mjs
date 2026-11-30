// JOYJOY の v3 変換（D3f）。仕様は schema/v3/SPEC.md、共通の部品は megabig.mjs。
//
// 公式（店ページ）には「～」付きの最低料金（¥120～ など）しかない。確定した料金ではないので、金額のセルにも表にもしない。
// どの店も { status: "unknown", reason: "price_hint_only", price_hint: {min, text} } にする（価格順・「最安」には使わない）。
// - 料金なしの記録（開店前・読めない）: closed / unreadable。最低料金も出さない。
// - 最低料金がありえない金額: implausible（v2 の scripts/web/joyjoy.js と同じ範囲）。最低料金も出さない。
// - 注意書き: 日付のあるものは notices、日付のない常時の注意書き（「繁忙期は…場合がございます」）は notes。
//   JOYJOY は金額を出さないので、期間の告知があっても店を外す必要がない（v2 は期間の告知がある店を配らなかった）。
// 読むもの: source/joyjoy_prices.json。v2 の scripts/web/joyjoy.js は変えない。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDate, writeLines } from './lib.mjs';
import { ROOT, registryIds, todayJst, unknownRow } from './megabig.mjs';

export const NAME = 'joyjoy';

// 最低料金の妥当な範囲（円）。v2 の joyjoy.js・validate_data.py の JOYJOY の検査と同じ
const SLOT_YEN = [80, 1000];
const FREE_YEN = [300, 5000];

const cut = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);
const money = (value) => `${value.toLocaleString('en-US')}円`;

function hintOf(rates) {
  const slots = [];
  const frees = [];
  for (const rate of rates) {
    const values = rate.windows.map((window) => window.minimum_yen);
    (rate.period === 'freetime' ? frees : slots).push(...values);
  }
  const parts = [];
  if (slots.length) parts.push(`お一人様30分 ${money(Math.min(...slots))}～`);
  if (frees.length) parts.push(`フリータイム ${money(Math.min(...frees))}～`);
  const min = slots.length ? Math.min(...slots) : Math.min(...frees);
  return { min, text: cut(`${parts.join('、')}（公式の最低料金。曜日・人数・時期により変わります）`, 200) };
}

// 1 店の行を作る。record は source/joyjoy_prices.json の 1 店
export function joyjoyRow(id, record) {
  if (!record || typeof record !== 'object') return unknownRow(id, 'not_collected', { detail: 'record' });
  if (!Array.isArray(record.rates) || !record.rates.length) {
    const why = String(record.withdrawn ?? '料金なし');
    return unknownRow(id, /開店前/.test(why) ? 'closed' : 'unreadable', { detail: why });
  }
  const notes = [];
  const notices = [];
  if (typeof record.note === 'string' && record.note.trim()) notes.push(cut(record.note.trim(), 500));
  for (const notice of Array.isArray(record.notices) ? record.notices : []) {
    const text = String(notice?.text ?? '').trim();
    if (!text) continue;
    const from = isDate(notice.from) ? notice.from : null;
    const to = isDate(notice.until) ? notice.until : null;
    if (from || to) notices.push({ text: cut(text, 2000), from, to });
    else notes.push(cut(text, 500)); // 日付のない常時の注意書き（R10）。金額を出さない店なので、注記でよい
  }
  // 32 件で黙って切らない。多すぎる店は lib の検査（writeLines）でその店だけ conversion_error になる
  const extra = { notes: [...new Set(notes)], notices };
  for (const rate of record.rates) {
    const [low, high] = rate?.period === 'freetime' ? FREE_YEN : SLOT_YEN;
    if (!Array.isArray(rate?.windows) || !rate.windows.length) return unknownRow(id, 'unreadable', { detail: `時間帯がない: ${rate?.period}`, ...extra });
    for (const window of rate.windows) {
      const value = window?.minimum_yen;
      if (!Number.isInteger(value) || value < low || value > high) {
        return unknownRow(id, 'implausible', { detail: `最低料金が不自然: ${rate.period} ${value}`, ...extra });
      }
    }
  }
  return unknownRow(id, 'price_hint_only', { detail: '「～」付きの最低料金だけ', price_hint: hintOf(record.rates), ...extra });
}

export function joyjoyRows(records, { ids = [] } = {}) {
  const rows = [];
  for (const id of new Set([...Object.keys(records ?? {}), ...ids])) {
    let row;
    try {
      row = records?.[id] ? joyjoyRow(id, records[id]) : unknownRow(id, 'not_collected', { detail: 'source にありません' });
    } catch (error) {
      row = unknownRow(id, 'conversion_error', { detail: `例外: ${error?.message ?? error}` });
    }
    rows.push(row);
  }
  return rows;
}

export function run({ root = ROOT, today = todayJst(), out = join(root, 'build', 'v3', `${NAME}.jsonl`) } = {}) {
  const source = JSON.parse(readFileSync(join(root, 'source', 'joyjoy_prices.json'), 'utf8'));
  const ids = existsSync(join(root, 'chains.json')) ? registryIds('JOYJOY', root) : [];
  const rows = joyjoyRows(source.shops, { ids });
  return { rows, today, ...writeLines(out, NAME, rows) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { rows, count } = run();
  const by = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `unknown:${row.reason}`;
    by[key] = (by[key] ?? 0) + 1;
  }
  console.log(`joyjoy v3: ${count} 店`, JSON.stringify(by));
}
