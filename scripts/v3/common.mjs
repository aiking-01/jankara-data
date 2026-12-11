// v3 の common（祝日・注意する時期・チェーンの規則）を作る。仕様は schema/v3/SPEC.md の 6 章（D2 の担当）。
// 入力は data/v3/policies.json（規則と根拠。人が書く）、出力は build/v3/common.jsonl。通信しない。
//
//   node scripts/v3/common.mjs [--today YYYY-MM-DD] [--policies <policies.json>] [--out <common.jsonl>] [--strict]
//
// 決まり:
// - 祝日は計算で作る（内閣府の「国民の祝日」の規則。春分・秋分は式）。振替休日と国民の休日を含む。12/29〜1/3 は年末年始を理由に
//   祝日にしない（1/1 は元日、1/1 が日曜の年の 1/2 は振替休日。それ以外の 12/29〜1/3 は祝日でない）。
//   公式の一覧（内閣府の CSV）との照合は人が行い、policies.json の holidays.expires までに済ませる。
// - 規則は「根拠つきの値」か "unknown"。根拠の期限（expires）を過ぎた規則は "unknown" にして警告する（古い根拠で確定を名乗らない）。
//   期限の EXPIRY_NOTICE_DAYS 日前からは、切れる前に警告する（出力は変えない。祝日の照合期限 holidays.expires も同じ）。
// - expires は policies.json だけが持つ（schema は common の行に expires を書けない）。出力は today に依らず決まった書き方で、
//   期限を過ぎたときだけ変わる（毎日は変わらない）。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addDays, CAUTION_IDS, dayNumber, isDate, isMonthDay, jstDate, writeLines } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
export const POLICIES_PATH = join(ROOT, 'data', 'v3', 'policies.json');
export const COMMON_PATH = join(ROOT, 'build', 'v3', 'common.jsonl');

// 規則の名前（SPEC.md 6.4）。horizon_days・order_min_yen は任意
export const RULE_KEYS = Object.freeze(['customers', 'solo', 'unit_boundary', 'overnight_day', 'period_day', 'day_precedence', 'after_plan']);
const OPTIONAL_RULE_KEYS = Object.freeze(['horizon_days', 'order_min_yen']);
const MAX_EXPIRY_DAYS = 366; // 根拠の期限は、確かめた日から 1 年以内
export const EXPIRY_NOTICE_DAYS = 30; // 期限のこの日数前から、切れる前に警告する（IFAIL-04）

// ---- 祝日 ----

// 式が正しいのは 2099 年まで。2022 年より前は東京五輪の特例（2020・2021 年）と 2019 年の即位関連の祝日があるので扱わない
export const HOLIDAY_YEAR_RANGE = Object.freeze({ min: 2022, max: 2099 });

const pad = (n) => String(n).padStart(2, '0');
const ymd = (year, month, day) => `${year}-${pad(month)}-${pad(day)}`;
const weekdayNumber = (date) => new Date(dayNumber(date) * 864e5).getUTCDay(); // 0 = 日曜

// month 月の第 nth 月曜日
function nthMonday(year, month, nth) {
  const first = weekdayNumber(ymd(year, month, 1));
  return 1 + ((8 - first) % 7) + (nth - 1) * 7;
}

// 春分・秋分の日（1980〜2099 年の式。国立天文台が前年 2 月に官報で公表する日と照合して使う）
function equinoxDay(year, base) {
  const shift = year - 1980;
  return Math.floor(base + 0.242194 * shift) - Math.floor(shift / 4);
}

// その年の祝日。[{date, name, kind}] を日付の昇順で返す。kind は holiday（国民の祝日）・substitute（振替休日）・bridge（国民の休日）
export function nationalHolidayList(year) {
  if (!Number.isInteger(year) || year < HOLIDAY_YEAR_RANGE.min || year > HOLIDAY_YEAR_RANGE.max) {
    throw new RangeError(`祝日を計算できる年は ${HOLIDAY_YEAR_RANGE.min}〜${HOLIDAY_YEAR_RANGE.max} 年です: ${year}`);
  }
  const base = new Map([
    [ymd(year, 1, 1), '元日'],
    [ymd(year, 1, nthMonday(year, 1, 2)), '成人の日'],
    [ymd(year, 2, 11), '建国記念の日'],
    [ymd(year, 2, 23), '天皇誕生日'],
    [ymd(year, 3, equinoxDay(year, 20.8431)), '春分の日'],
    [ymd(year, 4, 29), '昭和の日'],
    [ymd(year, 5, 3), '憲法記念日'],
    [ymd(year, 5, 4), 'みどりの日'],
    [ymd(year, 5, 5), 'こどもの日'],
    [ymd(year, 7, nthMonday(year, 7, 3)), '海の日'],
    [ymd(year, 8, 11), '山の日'],
    [ymd(year, 9, nthMonday(year, 9, 3)), '敬老の日'],
    [ymd(year, 9, equinoxDay(year, 23.2488)), '秋分の日'],
    [ymd(year, 10, nthMonday(year, 10, 2)), 'スポーツの日'],
    [ymd(year, 11, 3), '文化の日'],
    [ymd(year, 11, 23), '勤労感謝の日'],
  ]);
  const list = new Map([...base].map(([date, name]) => [date, { date, name, kind: 'holiday' }]));
  // 振替休日: 国民の祝日が日曜日に当たるとき、その後で最初の「国民の祝日でない日」
  for (const date of [...base.keys()].sort()) {
    if (weekdayNumber(date) !== 0) continue;
    let next = addDays(date, 1);
    while (base.has(next)) next = addDays(next, 1);
    list.set(next, { date: next, name: '振替休日', kind: 'substitute' });
  }
  // 国民の休日: 前日と翌日が国民の祝日である日（日曜日と国民の祝日・振替休日を除く）
  for (const date of [...base.keys()].sort()) {
    const day = addDays(date, 1);
    if (list.has(day) || weekdayNumber(day) === 0) continue;
    if (base.has(addDays(day, 1))) list.set(day, { date: day, name: '国民の休日', kind: 'bridge' });
  }
  return [...list.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// その年の祝日の日付（"YYYY-MM-DD"、昇順）。common の holidays 行の dates
export const nationalHolidays = (year) => nationalHolidayList(year).map((item) => item.date);

// ---- policies.json ----

export function loadPolicies(path = POLICIES_PATH) {
  const policies = JSON.parse(readFileSync(path, 'utf8'));
  const errors = policyErrors(policies);
  if (errors.length) throw new Error(`${path}: ${errors.slice(0, 20).join(' / ')}`);
  return policies;
}

// 注意する幅（policies.json の cautions）。チェーンの変換が使う。common の行には出さない。
// 既定は実ファイル。読み直さないよう 1 回だけ読む（試験は policies を引数で渡す）
let cautionsCache = null;
export function loadCautions(path = POLICIES_PATH) {
  if (path !== POLICIES_PATH) return loadPolicies(path).cautions;
  cautionsCache ??= loadPolicies(path).cautions;
  return cautionsCache;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// policies.json の形と根拠の書き方を確かめる（規則の値そのものは、出力の検査 validateCommonLine が確かめる）
export function policyErrors(policies) {
  const errors = [];
  const err = (path, message) => errors.push(`${path}: ${message}`);
  if (!isObject(policies)) return ['object ではありません'];
  const { settings, seasons, holidays, chains } = policies;
  if (!isObject(settings) || !Number.isInteger(settings.horizon_days) || !Number.isInteger(settings.stale_days)) {
    err('settings', 'horizon_days と stale_days（整数）が要ります');
  }
  if (!Array.isArray(seasons)) err('seasons', '配列です');
  else {
    seasons.forEach((season, i) => {
      for (const key of ['from', 'to']) if (!isMonthDay(season?.[key])) err(`seasons[${i}].${key}`, 'MM-DD の実在する月日です');
    });
  }
  // 注意する幅（日付の無い「GW・お盆などは料金が違う」の注記を不明にする範囲。common には出さない。POLICIES.md 4 章）
  if (!Array.isArray(policies.cautions) || !policies.cautions.length) err('cautions', '注意する幅の配列が要ります');
  else {
    const seen = new Set();
    policies.cautions.forEach((caution, i) => {
      const at = `cautions[${i}]`;
      if (!isObject(caution)) { err(at, 'object です'); return; }
      if (!CAUTION_IDS.includes(caution.id)) err(`${at}.id`, `${CAUTION_IDS.join('・')} のどれかです`);
      else if (seen.has(caution.id)) err(`${at}.id`, '同じ id が 2 つあります');
      else seen.add(caution.id);
      if (typeof caution.label !== 'string' || !caution.label || caution.label.length > 40) err(`${at}.label`, '40 字以内の表示名が要ります');
      for (const key of ['from', 'to']) if (!isMonthDay(caution[key])) err(`${at}.${key}`, 'MM-DD の実在する月日です');
      if (caution.from === caution.to) err(`${at}.to`, 'from と違う日です');
      if (typeof caution.basis !== 'string' || !caution.basis) err(`${at}.basis`, '根拠の文が要ります');
    });
    for (const id of CAUTION_IDS) if (!seen.has(id)) err('cautions', `${id} がありません`);
  }
  if (!isObject(holidays)) err('holidays', 'object です');
  else {
    if (!Array.isArray(holidays.years) || !holidays.years.length) err('holidays.years', '年の配列が要ります');
    else {
      holidays.years.forEach((year, i) => {
        if (!Number.isInteger(year)) err(`holidays.years[${i}]`, '整数の年です');
        else if (i && year !== holidays.years[i - 1] + 1) err(`holidays.years[${i}]`, '年を続けて書きます');
      });
    }
    for (const key of ['computed_on', 'expires']) if (!isDate(holidays[key])) err(`holidays.${key}`, '実在する日付です');
    if (typeof holidays.source !== 'string' || !holidays.source) err('holidays.source', '出どころの文が要ります');
  }
  if (!isObject(chains) || !Object.keys(chains).length) err('chains', 'チェーンが要ります');
  else {
    for (const [name, chain] of Object.entries(chains)) {
      const at = `chains.${name}`;
      if (!/^[a-z0-9_]{1,32}$/.test(name)) err(at, '名前は ^[a-z0-9_]{1,32}$ です');
      if (typeof chain?.label !== 'string' || !chain.label) err(`${at}.label`, '表示名が要ります');
      if (!isObject(chain?.rules)) { err(`${at}.rules`, 'object です'); continue; }
      for (const key of RULE_KEYS) if (!Object.hasOwn(chain.rules, key)) err(`${at}.rules.${key}`, '規則が要ります（"unknown" でもよい）');
      for (const [key, rule] of Object.entries(chain.rules)) {
        if (![...RULE_KEYS, ...OPTIONAL_RULE_KEYS].includes(key)) err(`${at}.rules.${key}`, '知らない規則です');
        if (rule === 'unknown') continue;
        if (!isObject(rule) || !Object.hasOwn(rule, 'v')) { err(`${at}.rules.${key}`, '"unknown" か、v・basis・src・checked・expires を持つ object です'); continue; }
        for (const field of ['basis', 'src']) {
          if (typeof rule[field] !== 'string' || !rule[field]) err(`${at}.rules.${key}.${field}`, '根拠のない規則は "unknown" にします');
        }
        if (!isDate(rule.checked)) err(`${at}.rules.${key}.checked`, '確かめた日（実在する日付）が要ります');
        else if (!isDate(rule.expires)) err(`${at}.rules.${key}.expires`, '根拠の期限（実在する日付）が要ります');
        else {
          const days = dayNumber(rule.expires) - dayNumber(rule.checked);
          if (days <= 0) err(`${at}.rules.${key}.expires`, 'checked より後です');
          if (days > MAX_EXPIRY_DAYS) err(`${at}.rules.${key}.expires`, `checked から ${MAX_EXPIRY_DAYS} 日以内です`);
        }
      }
    }
  }
  return errors;
}

// ---- common の組み立て ----

const toRule = (rule) => {
  const { expires, ...rest } = rule; // expires は policies.json だけが持つ
  return structuredClone(rest);
};

// policies から common の行を作る。{rows, warnings}。today は日本時間の日付（試験では引数で渡す）
export function buildCommonRows(policies, { today = jstDate(Math.floor(Date.now() / 1000)) } = {}) {
  const errors = policyErrors(policies);
  if (errors.length) throw new Error(`policies.json に誤りがあります: ${errors.slice(0, 20).join(' / ')}`);
  if (!isDate(today)) throw new RangeError(`today は YYYY-MM-DD です: ${today}`);
  const warnings = [];
  const rows = [];
  const { settings, seasons, holidays, chains } = policies;
  const thisYear = Number(today.slice(0, 4));
  const years = holidays.years;

  // 祝日の一覧が今日を覆わないと、どの店の金額も祝日で変わるかどうかを言えず、不明が増える。作らずに止める
  if (!years.includes(thisYear)) {
    throw new Error(`祝日の年に今年（${thisYear}）がありません。data/v3/policies.json の holidays.years に足してください`);
  }
  if (years[years.length - 1] < thisYear + 1) {
    warnings.push(`祝日の一覧が来年（${thisYear + 1}）を含みません。holidays.years を足してください（年末の予約が不明になります）`);
  }
  const daysLeft = (expires) => dayNumber(expires) - dayNumber(today);
  if (today > holidays.expires) {
    warnings.push(`祝日の一覧は ${holidays.expires} までに内閣府の一覧と照合する決まりです。照合して holidays.expires を延ばしてください`);
  } else if (daysLeft(holidays.expires) <= EXPIRY_NOTICE_DAYS) {
    warnings.push(`祝日の一覧の照合期限（${holidays.expires}）まであと ${daysLeft(holidays.expires)} 日です。内閣府の一覧と照合して holidays.expires を延ばしてください`);
  }

  rows.push({ id: 'settings', kind: 'settings', horizon_days: settings.horizon_days, stale_days: settings.stale_days });
  rows.push({ id: 'seasons', kind: 'seasons', seasons: seasons.map((season) => ({ id: season.id, label: season.label, from: season.from, to: season.to })) });
  for (const year of years) {
    rows.push({
      id: `holidays/${year}`,
      kind: 'holidays',
      year,
      dates: nationalHolidays(year),
      source: holidays.source,
      retrieved: holidays.computed_on,
    });
  }
  for (const [name, chain] of Object.entries(chains)) {
    const rules = {};
    for (const [key, rule] of Object.entries(chain.rules)) {
      if (rule !== 'unknown' && today > rule.expires) {
        warnings.push(`chain/${name} の規則 ${key} は根拠の期限（${rule.expires}）を過ぎたので unknown にしました。根拠を確かめ直して expires を延ばしてください`);
        rules[key] = 'unknown';
      } else {
        if (rule !== 'unknown' && daysLeft(rule.expires) <= EXPIRY_NOTICE_DAYS) {
          warnings.push(`chain/${name} の規則 ${key} は根拠の期限（${rule.expires}）まであと ${daysLeft(rule.expires)} 日です。過ぎると unknown になります。根拠を確かめ直して expires を延ばしてください`);
        }
        rules[key] = rule === 'unknown' ? 'unknown' : toRule(rule);
      }
    }
    const row = { id: `chain/${name}`, kind: 'chain', name, label: chain.label, rules };
    if (chain.labels) row.labels = structuredClone(chain.labels);
    rows.push(row);
  }
  return { rows, warnings };
}

// build/v3/common.jsonl を書く。strict なら警告があれば書かずに例外を投げる
export function buildCommon({ policiesPath = POLICIES_PATH, out = COMMON_PATH, today, strict = false } = {}) {
  const policies = loadPolicies(policiesPath);
  const { rows, warnings } = buildCommonRows(policies, today === undefined ? {} : { today });
  if (strict && warnings.length) throw new Error(`警告があるので書きません（--strict）: ${warnings.join(' / ')}`);
  const written = writeLines(out, 'common', rows);
  return { ...written, warnings, out };
}

// ---- コマンド ----

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  try {
    const result = buildCommon({
      policiesPath: option('--policies') ?? POLICIES_PATH,
      out: option('--out') ?? COMMON_PATH,
      today: option('--today'),
      strict: args.includes('--strict'),
    });
    for (const warning of result.warnings) console.log(`::warning::${warning}`);
    console.log(`common: ${result.count} 行・${result.bytes} バイトを ${result.out} に書きました`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
