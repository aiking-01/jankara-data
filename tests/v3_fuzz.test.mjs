// v3 の検査器（lib.mjs の validateRow・checkLines）と変換（scripts/v3/<chain>.mjs）の性質の試験（ファズ）。
//
// 期待値は lib.mjs の実装からではなく、schema/v3/SPEC.md（3 章・5 章）から作る。正しい行は SPEC の決まりだけを見て
// 乱数で組み立て、壊した行は「SPEC が誤りと書いている 1 か所」だけを変える。
//
// 実行: node --test tests/v3_fuzz.test.mjs
//   FUZZ_SEED=<整数>  種（既定 20261202）。失敗したときは種と回と入力を出す
//   DEEP=1            回数を増やす（毎日の試験では 60 秒以内に終わる回数）
//
// 見つけた不具合（直していないもの）は todo の試験にしてある（落ちても全体は失敗にしない）。直ったら todo を外す。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as L from '../scripts/v3/lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEEP = process.env.DEEP === '1';
const SEED = Number.parseInt(process.env.FUZZ_SEED ?? '20261202', 10);
const ROWS = DEEP ? 6000 : 400;
const MUTATIONS = DEEP ? 20000 : 1200;
const BODIES = DEEP ? 300 : 40;

// ---- 乱数（種で決まる） ----

function rngOf(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const r = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), // lo..hi（両端を含む）
    bool: (p = 0.5) => next() < p,
    pick: (list) => list[Math.floor(next() * list.length)],
    shuffle: (list) => {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
  return r;
}

const clone = (value) => structuredClone(value);
const show = (value, limit = 3000) => {
  let text;
  try {
    text = JSON.stringify(value, (_, v) => (typeof v === 'number' && !Number.isFinite(v) ? `<<${v}>>` : v));
  } catch (error) {
    text = `<<表せない: ${error.message}>>`;
  }
  return text.length > limit ? `${text.slice(0, limit)}…（${text.length} 文字）` : text;
};

// ---- SPEC だけを見て、正しい行を作る ----

const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const CUSTOMERS = ['学生会員', '学生', '会員', 'シニア', '一般'];
const SHOP_REASONS = ['not_collected', 'unreadable', 'period_undatable', 'period_no_table', 'notice_unclear', 'contact_only',
  'price_hint_only', 'tax_excluded', 'implausible', 'closed', 'conversion_error'];
// SPEC 6.4 の day_precedence に書ける形のうち、試す優先（既定・祝前日を先・祝日と祝前日を同じ段）
const PRECEDENCES = [undefined, [['pre_hol'], ['hol'], WEEK], [['hol', 'pre_hol'], WEEK]];

// 文字の候補: ASCII・かな・漢字・全角・絵文字（サロゲートの組）・結合文字・行区切り（SPEC は文に制御文字を禁じていないが、
// 生成は表示できる文字に限る）
const CHARS = [...'abcXYZ019 -_/.()［］「」、。・～〜あいうえおカキクケコ東京大阪駅前店料金時間ＡＢＣ１２３😀🎤𠮷é 　'];
// 飲み物の注文を思わせる語（ドリンク・オーダー・注文・飲み放題。全角・半角どちらも）を含まない文
const SAFE_TEXTS = ['会員証を提示', '入室時に受付で確認', 'お子様連れは要相談', '学生証の提示が必要', '予約時に要確認'];

function text(r, min = 1, max = 30) {
  const n = r.int(min, max);
  let out = '';
  for (let i = 0; i < n; i += 1) out += r.pick(CHARS);
  return out;
}

function clock(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

// 2026-01-01 から n 日後（暦の計算は Date の UTC だけを使う。lib の関数は使わない）
const BASE_DAY = Date.UTC(2026, 0, 1) / 864e5;
function dateOf(n) {
  return new Date((BASE_DAY + n) * 864e5).toISOString().slice(0, 10);
}

// 窓: from < to、長さは 24 時間以内、時計は 00:00〜48:00
function windowOf(r, { allowEdges = true } = {}) {
  const from = r.int(0, 2000);
  const to = Math.min(2880, from + r.int(30, 1440));
  const w = { from: clock(from), to: clock(to) };
  if (allowEdges && r.bool(0.15)) w.from = 'OPEN';
  if (allowEdges && r.bool(0.15)) w.to = 'CLOSE';
  return w;
}

// 単位料金の時間帯: from の順・重ねない・最後の時間帯は翌日の最初に重ねない（last.to − 24:00 ≤ first.from）
function bandsOf(r) {
  const n = r.int(0, 4);
  const bands = [];
  const start = r.int(0, 1200);
  let cur = start;
  for (let i = 0; i < n; i += 1) {
    const len = r.int(30, 480);
    const to = cur + len;
    if (to > Math.min(2880, start + 1440)) break;
    bands.push({ from: clock(cur), to: clock(to) });
    cur = to + r.pick([0, 0, 30, 60]);
  }
  if (bands.length && r.bool(0.2)) bands[0].from = 'OPEN';
  if (bands.length && r.bool(0.2)) bands.at(-1).to = 'CLOSE';
  return bands;
}

// 行の days の組: rest か 7 曜日を覆う。同じ優先の段で 2 つの行が同じ日に当たらない
// （曜日は 1 つの行にだけ、祝日などの語は 1 つの行にだけ。同じ段の語はまとめて 1 つの行に）
function dayGroups(r, precedence) {
  const useRest = r.bool(0.5);
  const week = r.shuffle(WEEK);
  const take = useRest ? r.int(0, 6) : 7;
  const groups = [];
  let i = 0;
  while (i < take) {
    const size = r.int(1, take - i);
    groups.push(week.slice(i, i + size));
    i += size;
  }
  const levels = precedence ?? [['hol'], WEEK];
  const special = ['hol', 'pre_hol', 'mid3'];
  const sameLevel = (a, b) => levels.some((level) => level.includes(a) && level.includes(b));
  const placed = {};
  for (const token of special) {
    if (!r.bool(0.4)) continue;
    const partner = Object.keys(placed).find((other) => sameLevel(other, token));
    if (partner !== undefined) {
      groups[placed[partner]].push(token);
      placed[token] = placed[partner];
    } else if (groups.length && r.bool(0.5)) {
      const at = r.int(0, groups.length - 1);
      groups[at].push(token);
      placed[token] = at;
    } else {
      groups.push([token]);
      placed[token] = groups.length - 1;
    }
  }
  if (useRest) groups.push(['rest']);
  return r.shuffle(groups).map((days) => r.shuffle(days));
}

function cell(r) {
  const k = r.next();
  if (k < 0.75) return r.int(0, 100000) - (r.bool(0.7) ? r.int(0, 99000) : 0) > 0 ? r.int(0, 5000) * 10 : r.int(0, 100000);
  if (k < 0.88) return null;
  return '?';
}

function requirements(r, { drinkBar }) {
  if (r.bool(0.35)) return [{ code: 'unknown', text: r.pick(['注文の条件は公式の表で確認', text(r)]) }];
  const n = r.int(1, 3);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const code = drinkBar === true ? 'other' : r.pick(['one_drink', 'one_order', 'other']);
    const item = { code, text: code === 'other' ? r.pick(SAFE_TEXTS) : r.pick(['1ドリンク制', 'ワンオーダー制', text(r)]) };
    if (r.bool(0.4)) item.min_yen = r.int(0, 10000);
    out.push(item);
  }
  return out;
}

function lastEntryOf(r, window, precedence) {
  const k = r.next();
  const value = () => {
    const kk = r.next();
    if (kk < 0.4 && window && /^\d/.test(window.from) && /^\d/.test(window.to)) {
      const [from, to] = [window.from, window.to].map((c) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3)));
      return clock(r.int(from, to));
    }
    if (kk < 0.7) return { before_close: r.int(0, 600) };
    return '?';
  };
  if (k < 0.3) return undefined;
  if (k < 0.4) return null;
  if (k < 0.8) return value();
  return dayGroups(r, precedence).map((days) => ({ days, at: value() }));
}

function planOf(r, table, precedence, drinkBarDefault, unitSlot) {
  const width = table.customers.length;
  const plan = {};
  let customers = table.customers;
  if (r.bool(0.2)) {
    customers = r.shuffle(CUSTOMERS).slice(0, r.int(1, 5));
    plan.customers = customers;
  }
  let window;
  if (unitSlot) {
    plan.kind = 'unit';
    plan.category = 'slot';
    plan.band = unitSlot.band;
    plan.unit = r.pick([10, 15, 30, 60]);
    if (unitSlot.course !== null) plan.course = unitSlot.course;
    if (r.bool(0.2)) plan.first_minutes = r.int(1, 36) * 5;
    window = table.bands[unitSlot.band];
  } else {
    plan.kind = r.pick(['free', 'pack']);
    plan.category = r.pick(['free', 'night', 'endless', 'pack']);
    window = windowOf(r);
    plan.window = window;
    if (plan.kind === 'pack') {
      const isClock = (c) => /^\d/.test(c);
      const len = isClock(window.from) && isClock(window.to)
        ? (Number(window.to.slice(0, 2)) * 60 + Number(window.to.slice(3))) - (Number(window.from.slice(0, 2)) * 60 + Number(window.from.slice(3)))
        : 720;
      plan.minutes = r.int(30, Math.max(30, Math.min(720, len)));
      if (plan.minutes > len) {
        // 窓が 30 分より短いときは窓を広げる
        plan.window = { from: '10:00', to: '22:00' };
        window = plan.window;
      }
    }
    if (plan.course === undefined && r.bool(0.2)) plan.course = text(r, 1, 10);
  }
  plan.name = text(r, 1, 20);
  const cellsWidth = (plan.customers ?? table.customers).length;
  plan.rows = dayGroups(r, precedence).map((days) => {
    const row = { label: text(r, 1, 10), days, prices: Array.from({ length: cellsWidth }, () => cell(r)) };
    if (plan.first_minutes !== undefined) row.first = Array.from({ length: cellsWidth }, () => cell(r));
    return row;
  });
  if (plan.rows.length > 12) plan.rows = plan.rows.slice(0, 12); // 起きない（組は 11 まで）
  const le = lastEntryOf(r, window, precedence);
  if (le !== undefined) plan.last_entry = le;
  if (r.bool(0.15)) plan.group = text(r, 1, 8);
  if (r.bool(0.15)) plan.people_min = r.int(2, 30);
  if (r.bool(0.15)) plan.conditions = [{ code: r.pick(['coupon', 'app', 'reservation', 'campaign', 'other']), text: text(r) }];
  if (r.bool(0.15)) plan.drink = text(r, 1, 10);
  if (r.bool(0.1)) plan.drink_for = { [r.pick(customers)]: text(r, 1, 10) };
  if (r.bool(0.3)) plan.drink_bar = r.pick([true, false, '?']);
  const effective = plan.drink_bar ?? drinkBarDefault;
  if (r.bool(0.3)) plan.order_requirements = requirements(r, { drinkBar: effective });
  void width;
  return plan;
}

function tableOf(r, precedence, drinkBarDefault) {
  const table = { customers: r.shuffle(CUSTOMERS).slice(0, r.int(1, 5)), bands: bandsOf(r), plans: [] };
  // 単位料金: 時間帯ごとに、コースなし 1 つか、違うコースのもの 1〜2 つ
  for (let band = 0; band < table.bands.length; band += 1) {
    if (!r.bool(0.8)) continue;
    const courses = r.bool(0.7) ? [null] : r.shuffle(['1ドリンク制', 'ドリンクバー付', 'コースA']).slice(0, r.int(1, 2));
    for (const course of courses) table.plans.push(planOf(r, table, precedence, drinkBarDefault, { band, course }));
  }
  const others = r.int(table.plans.length ? 0 : 1, 3);
  for (let i = 0; i < others; i += 1) table.plans.push(planOf(r, table, precedence, drinkBarDefault, null));
  table.plans = r.shuffle(table.plans);
  if (r.bool(0.2)) table.notes = [text(r)];
  return table;
}

function periodsOf(r, tableCount, needed) {
  const count = Math.max(needed.length, r.int(0, 4));
  const refs = [...needed];
  while (refs.length < count) {
    const k = r.next();
    if (k < 0.5) refs.push(r.int(0, tableCount - 1));
    else if (k < 0.8 || tableCount < 2) refs.push('?');
    else refs.push(r.shuffle([...Array(tableCount).keys()]).slice(0, r.int(2, Math.min(4, tableCount))));
  }
  const order = r.shuffle(refs);
  let day = r.int(0, 600);
  return order.map((table, i) => {
    const from = dateOf(day);
    day += r.int(0, 40);
    const to = dateOf(day);
    day += r.int(1, 40);
    const period = { from, to, table, label: text(r, 1, 12) };
    if (table === '?' && r.bool(0.5)) period.reason = r.pick(['period_unknown', 'calendar_end']);
    if (i === 0 && r.bool(0.15)) period.from = null;
    if (i === order.length - 1 && r.bool(0.15)) period.to = null;
    return period;
  });
}

function hoursOf(r) {
  const hours = {};
  if (r.bool(0.5)) hours.text = text(r);
  if (r.bool(0.7)) {
    hours.week = {};
    for (const key of [...WEEK, 'hol', 'pre_hol']) {
      if (!r.bool(0.6)) continue;
      const k = r.next();
      if (k < 0.7) {
        const open = r.int(0, 2000);
        hours.week[key] = [clock(open), clock(Math.min(2880, open + r.int(1, 1440)))];
      } else hours.week[key] = k < 0.85 ? null : '?';
    }
    if (!Object.keys(hours.week).length) hours.week.mon = ['05:00', '29:00'];
  }
  if (r.bool(0.3)) {
    let day = r.int(0, 600);
    hours.overrides = Array.from({ length: r.int(1, 3) }, () => {
      const from = dateOf(day);
      day += r.int(0, 10);
      const item = { from, to: dateOf(day), hours: r.pick([['10:00', '22:00'], null, '?']) };
      day += r.int(1, 10);
      if (r.bool(0.3)) item.label = text(r, 1, 10);
      return item;
    });
  }
  if (!Object.keys(hours).length) hours.text = text(r);
  return hours;
}

function noticesOf(r) {
  return Array.from({ length: r.int(1, 3) }, () => {
    const day = r.int(0, 700);
    return {
      text: text(r, 1, 60),
      from: r.bool(0.85) ? dateOf(day) : null,
      to: r.bool(0.85) ? dateOf(day + r.int(0, 30)) : null,
    };
  });
}

function strId(r) {
  return text(r, 1, 24);
}

function infoOf(r) {
  return {
    name: text(r, 1, 30),
    url: `https://example.jp/${r.int(1, 99999)}`,
    prefecture: r.pick(['東京都', '大阪府', '']),
    address: text(r, 0, 40),
    lat: Math.round((r.next() * 180 - 90) * 1e5) / 1e5,
    lng: Math.round((r.next() * 360 - 180) * 1e5) / 1e5,
    ...(r.bool(0.3) ? { access: text(r) } : {}),
    ...(r.bool(0.1) ? { closed: r.bool() } : {}),
  };
}

// 料金の行（priced か unknown）。jankara なら int の id と店の情報
function rowOf(r, { name = 'bigecho', precedence, id } = {}) {
  const jankara = name === 'jankara';
  const row = { id: id ?? (jankara ? r.int(0, 2147483647) : strId(r)) };
  if (jankara) Object.assign(row, infoOf(r));
  if (r.bool(0.3)) {
    row.status = 'unknown';
    row.reason = r.pick(SHOP_REASONS);
    if (r.bool(0.4)) row.detail = text(r, 1, 40);
    if (r.bool(0.2)) row.price_hint = { min: r.int(0, 100000), text: text(r, 1, 20) };
  } else {
    row.status = 'priced';
    const drinkBar = r.bool(0.5) ? r.pick([true, false, '?']) : undefined;
    if (drinkBar !== undefined) row.drink_bar = drinkBar;
    const count = r.int(1, 3);
    row.tables = Array.from({ length: count }, () => tableOf(r, precedence, drinkBar));
    const base = r.bool(0.8) ? r.int(0, count - 1) : '?';
    const needed = [...Array(count).keys()].filter((i) => i !== base);
    const useSolo = r.bool(0.2) && needed.length;
    const soloNeeded = useSolo ? needed.splice(0, r.int(0, needed.length)) : [];
    row.schedule = { regular: { base, periods: periodsOf(r, count, needed) } };
    if (r.bool(0.2)) row.schedule.regular.seasons = r.shuffle(['nenmatsu', 'obon', 'gw']).slice(0, r.int(1, 3));
    if (useSolo) row.schedule.solo = { base: r.bool(0.7) ? r.int(0, count - 1) : '?', periods: periodsOf(r, count, soloNeeded) };
    if (r.bool(0.4)) row.order_requirements = requirements(r, { drinkBar });
    if (r.bool(0.3)) {
      row.fees = Array.from({ length: r.int(1, 3) }, () => {
        const per = r.pick(['person_visit', 'person_unit', 'room_visit']);
        const fee = { code: r.pick(['flat', 'solo_extra', 'room', 'course', 'other']), text: text(r, 1, 20), per,
          amount: r.bool(0.85) ? r.int(0, 100000) : '?' };
        if (per === 'person_unit') fee.applies_to = ['unit'];
        else if (r.bool(0.3)) fee.applies_to = r.shuffle(['unit', 'free', 'pack']).slice(0, r.int(1, 3));
        if (r.bool(0.3)) fee.when = r.pick([{ people: r.int(1, 30) }, { people_min: r.int(2, 30) }, { customers: ['一般'] }, { course: 'コースA' }]);
        return fee;
      });
      if (r.bool(0.5)) row.fee_overlap = r.pick(['sum', '?']);
    }
    if (r.bool(0.2)) row.min_stay = r.int(1, 720);
    if (r.bool(0.2)) row.last_entry = r.pick(['23:00', '?', { before_close: 30 }]);
  }
  if (r.bool(0.4)) row.hours = hoursOf(r);
  if (r.bool(0.3)) row.notes = [text(r, 1, 80)];
  if (r.bool(0.3)) row.notices = noticesOf(r);
  if (r.bool(0.3)) row.changed_at = r.int(0, 4102444800);
  return row;
}

const optionsFor = (name, precedence) => ({ name, idType: name === 'jankara' ? 'int' : 'str', precedence });

// ---- 壊し方: SPEC が誤りと書いている 1 か所だけを変える。当てはまらなければ null ----

const isClockText = (c) => typeof c === 'string' && /^\d{2}:\d{2}$/.test(c);
const minutesOf = (c) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3));

function plansOf(row) {
  return row.status === 'priced' ? row.tables.flatMap((t, i) => t.plans.map((p, j) => ({ t, p, i, j }))) : [];
}
function anyPlan(r, row, pred = () => true) {
  const list = plansOf(row).filter(pred);
  return list.length ? r.pick(list) : null;
}
function anyPeriodPart(row) {
  if (row.status !== 'priced') return null;
  return [row.schedule.regular, row.schedule.solo].filter(Boolean);
}

const MUTATORS = {
  unknown_field_top: (r, row) => { row[r.pick(['foo', 'price', 'Status', 'tables_', 'x'])] = 1; return row; },
  unknown_field_table: (r, row) => { if (row.status !== 'priced') return null; r.pick(row.tables).extra = true; return row; },
  unknown_field_plan: (r, row) => { const x = anyPlan(r, row); if (!x) return null; x.p.price = 1000; return row; },
  unknown_field_row: (r, row) => { const x = anyPlan(r, row); if (!x) return null; r.pick(x.p.rows).note = 'x'; return row; },
  unknown_field_period: (r, row) => {
    const p = row.status === 'priced' && row.schedule.regular.periods;
    if (!p || !p.length) return null;
    r.pick(p).until = '2027-01-01';
    return row;
  },
  missing_required: (r, row) => {
    const keys = row.status === 'priced' ? ['id', 'status', 'tables', 'schedule'] : ['id', 'status', 'reason'];
    delete row[r.pick(keys)];
    return row;
  },
  status_bad: (r, row) => { row.status = r.pick(['Priced', 'known', '', null]); return row; },
  id_type: (r, row) => { row.id = typeof row.id === 'number' ? String(row.id) : r.int(0, 1000); return row; },
  id_control: (r, row) => {
    if (typeof row.id !== 'string') return null;
    const c = String.fromCharCode(r.pick([0, 9, 10, 13, 27, 31, 127]));
    const at = r.int(0, row.id.length);
    row.id = row.id.slice(0, at) + c + row.id.slice(at);
    return row;
  },
  id_long: (r, row) => { if (typeof row.id !== 'string') return null; row.id = 'あ'.repeat(129); return row; },
  id_empty: (r, row) => { if (typeof row.id !== 'string') return null; row.id = ''; return row; },
  id_range: (r, row) => { if (typeof row.id !== 'number') return null; row.id = r.pick([-1, 2147483648, 1.5, 2 ** 53]); return row; },
  cell_bad: (r, row) => {
    const x = anyPlan(r, row);
    if (!x) return null;
    const cells = r.pick(x.p.rows).prices;
    cells[r.int(0, cells.length - 1)] = r.pick([1.5, -1, 100001, '1000', true, NaN, Infinity, -Infinity, 1e21, [], {}, '', '？']);
    return row;
  },
  cells_length: (r, row) => {
    const x = anyPlan(r, row);
    if (!x) return null;
    const target = r.pick(x.p.rows);
    if (r.bool() && target.prices.length > 1) target.prices.pop();
    else target.prices.push(100);
    return row;
  },
  first_missing: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.first_minutes !== undefined);
    if (!x) return null;
    delete r.pick(x.p.rows).first;
    return row;
  },
  first_extra: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.first_minutes === undefined);
    if (!x) return null;
    const target = r.pick(x.p.rows);
    target.first = target.prices.map(() => 100);
    return row;
  },
  first_minutes_bad: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind === 'unit');
    if (!x) return null;
    x.p.first_minutes = r.pick([7, 0, 185, 2.5]);
    for (const item of x.p.rows) item.first = item.prices.map(() => 100);
    return row;
  },
  unit_bad: (r, row) => { const x = anyPlan(r, row, ({ p }) => p.kind === 'unit'); if (!x) return null; x.p.unit = r.pick([20, 0, 45, '30']); return row; },
  band_out_of_range: (r, row) => {
    const x = anyPlan(r, row, ({ p, t }) => p.kind === 'unit' && t.bands.length <= 11);
    if (!x) return null;
    x.p.band = x.t.bands.length;
    return row;
  },
  bands_swapped: (r, row) => {
    if (row.status !== 'priced') return null;
    const t = row.tables.find((tt) => tt.bands.length >= 2 && isClockText(tt.bands[0].from) && isClockText(tt.bands[1].from));
    if (!t) return null;
    [t.bands[0], t.bands[1]] = [t.bands[1], t.bands[0]];
    return row;
  },
  bands_overlap: (r, row) => {
    if (row.status !== 'priced') return null;
    for (const t of row.tables) {
      for (let i = 0; i + 1 < t.bands.length; i += 1) {
        const [a, b] = [t.bands[i], t.bands[i + 1]];
        if (isClockText(a.from) && isClockText(b.from) && isClockText(b.to) && minutesOf(b.from) + 1 < minutesOf(b.to)) {
          a.to = clock(minutesOf(b.from) + 1);
          if (!(isClockText(a.from) && minutesOf(a.from) < minutesOf(a.to))) continue;
          return row;
        }
      }
    }
    return null;
  },
  open_not_first: (r, row) => {
    if (row.status !== 'priced') return null;
    const t = row.tables.find((tt) => tt.bands.length >= 2);
    if (!t) return null;
    t.bands[r.int(1, t.bands.length - 1)].from = 'OPEN';
    return row;
  },
  close_not_last: (r, row) => {
    if (row.status !== 'priced') return null;
    const t = row.tables.find((tt) => tt.bands.length >= 2);
    if (!t) return null;
    t.bands[r.int(0, t.bands.length - 2)].to = 'CLOSE';
    return row;
  },
  edge_misplaced: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind !== 'unit');
    if (!x) return null;
    if (r.bool()) x.p.window.from = 'CLOSE';
    else x.p.window.to = 'OPEN';
    return row;
  },
  window_reversed: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind !== 'unit');
    if (!x) return null;
    x.p.window = { from: '22:00', to: r.pick(['10:00', '22:00']) };
    delete x.p.last_entry;
    if (x.p.kind === 'pack') x.p.minutes = 30;
    return row;
  },
  window_too_long: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind !== 'unit');
    if (!x) return null;
    x.p.window = { from: '05:00', to: '29:01' };
    delete x.p.last_entry;
    if (x.p.kind === 'pack') x.p.minutes = 30;
    return row;
  },
  clock_bad: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind !== 'unit');
    if (!x) return null;
    x.p.window.from = r.pick(['24:60', '48:01', '4:00', '49:00', '10:0', '１０:００', '10:00 ']);
    return row;
  },
  pack_longer_than_window: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind === 'pack');
    if (!x) return null;
    x.p.window = { from: '10:00', to: '12:00' };
    x.p.minutes = 121;
    delete x.p.last_entry;
    return row;
  },
  pack_minutes_range: (r, row) => { const x = anyPlan(r, row, ({ p }) => p.kind === 'pack'); if (!x) return null; x.p.minutes = r.pick([29, 721, 0]); return row; },
  unit_duplicated: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind === 'unit');
    if (!x) return null;
    x.t.plans.push(clone(x.p));
    return row;
  },
  unit_course_mixed: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind === 'unit');
    if (!x) return null;
    const copy = clone(x.p);
    if (copy.course === undefined) copy.course = '別コース';
    else delete copy.course;
    x.t.plans.push(copy);
    return row;
  },
  rest_combined: (r, row) => {
    const x = anyPlan(r, row);
    if (!x) return null;
    const target = x.p.rows.find((item) => !item.days.includes('rest'));
    if (!target || target.days.length >= 10) return null;
    target.days.push('rest');
    return row;
  },
  rest_twice: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.rows.some((item) => item.days.includes('rest')) && p.rows.length < 12);
    if (!x) return null;
    x.p.rows.push(clone(x.p.rows.find((item) => item.days.includes('rest'))));
    return row;
  },
  weekday_uncovered: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => !p.rows.some((item) => item.days.includes('rest')));
    if (!x) return null;
    const target = x.p.rows.find((item) => item.days.some((d) => WEEK.includes(d)));
    const day = target.days.find((d) => WEEK.includes(d));
    target.days = target.days.filter((d) => d !== day);
    if (!target.days.length) x.p.rows = x.p.rows.filter((item) => item !== target);
    if (!x.p.rows.length) return null;
    return row;
  },
  same_level_conflict: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.rows.length < 12 && p.rows.some((item) => item.days.some((d) => WEEK.includes(d))));
    if (!x) return null;
    const target = x.p.rows.find((item) => item.days.some((d) => WEEK.includes(d)));
    const day = target.days.find((d) => WEEK.includes(d));
    const copy = { label: '重なり', days: [day], prices: target.prices.map((v) => (v === 777 ? 778 : 777)) };
    if (target.first) copy.first = target.first.map(() => 777);
    x.p.rows.push(copy);
    return row;
  },
  period_overlap: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.length >= 2 && pp.periods[0].to !== null && pp.periods[1].from !== null);
    if (!part) return null;
    part.periods[1].from = part.periods[0].to;
    if (part.periods[1].to !== null && part.periods[1].to < part.periods[1].from) part.periods[1].to = part.periods[1].from;
    return row;
  },
  period_swapped: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.length >= 2 && pp.periods[0].from !== null && pp.periods.at(-1).to !== null);
    if (!part) return null;
    [part.periods[0], part.periods[1]] = [part.periods[1], part.periods[0]];
    return row;
  },
  period_null_inside: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.length >= 2);
    if (!part) return null;
    if (r.bool()) part.periods[part.periods.length - 1].from = null;
    else part.periods[0].to = null;
    return row;
  },
  period_bad_date: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.length);
    if (!part) return null;
    const p = r.pick(part.periods);
    p[r.pick(['from', 'to'])] = r.pick(['2026-02-30', '2026-13-01', '2027-02-29', '2026-00-10', '2026-1-01', '26-01-01', '2026/01/01']);
    return row;
  },
  period_reversed: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.some((p) => p.from && p.to && p.from < p.to));
    if (!part) return null;
    const p = part.periods.find((pp) => pp.from && pp.to && pp.from < pp.to);
    [p.from, p.to] = [p.to, p.from];
    return row;
  },
  period_table_out_of_range: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.length);
    if (!part || row.tables.length > 63) return null;
    r.pick(part.periods).table = row.tables.length;
    return row;
  },
  period_reason_with_table: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.some((p) => p.table !== '?'));
    if (!part) return null;
    part.periods.find((p) => p.table !== '?').reason = 'period_unknown';
    return row;
  },
  period_table_array_bad: (r, row) => {
    const parts = anyPeriodPart(row);
    const part = parts && parts.find((pp) => pp.periods.length);
    if (!part) return null;
    r.pick(part.periods).table = r.pick([[0], [0, 0], [0, 1, 2, 3, 4], [], ['?', 0]]);
    return row;
  },
  base_out_of_range: (r, row) => { if (row.status !== 'priced' || row.tables.length > 63) return null; row.schedule.regular.base = row.tables.length; return row; },
  table_unreferenced: (r, row) => {
    if (row.status !== 'priced' || row.tables.length >= 64) return null;
    row.tables.push(clone(row.tables[0]));
    return row;
  },
  tables_empty: (r, row) => { if (row.status !== 'priced') return null; row.tables = []; return row; },
  requirement_unknown_min: (r, row) => {
    if (row.status !== 'priced') return null;
    row.order_requirements = [{ code: 'unknown', text: '確認', min_yen: 500 }];
    return row;
  },
  requirement_unknown_mixed: (r, row) => {
    if (row.status !== 'priced' || row.drink_bar === true) return null;
    row.order_requirements = r.shuffle([{ code: 'unknown', text: '確認' }, { code: 'one_drink', text: '1ドリンク制' }]);
    return row;
  },
  requirement_other_drink: (r, row) => {
    if (row.status !== 'priced') return null;
    row.order_requirements = [{ code: 'other', text: r.pick(['ワンドリンク注文制', '1オーダー制', '飲み放題付き', 'ﾄﾞﾘﾝｸ別', 'ご注文が必要', 'ｵｰﾀﾞｰ制']) }];
    return row;
  },
  drink_bar_with_one_drink: (r, row) => {
    const x = anyPlan(r, row);
    if (!x) return null;
    x.p.drink_bar = true;
    x.p.order_requirements = [{ code: r.pick(['one_drink', 'one_order']), text: '1ドリンク制' }];
    return row;
  },
  person_unit_applies: (r, row) => {
    if (row.status !== 'priced') return null;
    const fee = { code: 'other', text: '追加', per: 'person_unit', amount: 100 };
    const k = r.int(0, 2);
    if (k === 1) fee.applies_to = ['free'];
    if (k === 2) fee.applies_to = ['unit', 'pack'];
    row.fees = [...(row.fees ?? []).slice(0, 15), fee];
    return row;
  },
  hours_reversed: (r, row) => {
    row.hours = { week: { [r.pick([...WEEK, 'hol', 'pre_hol'])]: r.pick([['20:00', '10:00'], ['10:00', '10:00'], ['05:00', '29:01']]) } };
    return row;
  },
  overrides_overlap: (r, row) => {
    row.hours = { overrides: [{ from: '2026-12-01', to: '2026-12-10', hours: null }, { from: r.pick(['2026-12-10', '2026-12-05', '2026-11-30']), to: '2026-12-20', hours: null }] };
    return row;
  },
  override_reversed: (r, row) => { row.hours = { overrides: [{ from: '2026-12-10', to: '2026-12-01', hours: null }] }; return row; },
  notice_reversed: (r, row) => { row.notices = [{ text: '告知', from: '2026-12-31', to: '2026-12-01' }]; return row; },
  notice_bad_date: (r, row) => { row.notices = [{ text: '告知', from: '2026-02-29', to: null }]; return row; },
  info_missing_jankara: (r, row) => {
    if (typeof row.id !== 'number') return null;
    delete row[r.pick(['name', 'url', 'prefecture', 'address', 'lat', 'lng'])];
    return row;
  },
  info_on_chain: (r, row) => {
    if (typeof row.id !== 'string') return null;
    const info = infoOf(r);
    const key = r.pick(Object.keys(info));
    row[key] = info[key];
    return row;
  },
  lat_range: (r, row) => { if (typeof row.id !== 'number') return null; row[r.pick(['lat', 'lng'])] = r.pick([181, -181, NaN, '35.0']); return row; },
  url_bad: (r, row) => { if (typeof row.id !== 'number') return null; row.url = r.pick(['http://x', 'https://a b', 'javascript:alert(1)', '']); return row; },
  text_too_long: (r, row) => {
    const x = anyPlan(r, row);
    if (x && r.bool()) x.p.name = 'あ'.repeat(201);
    else row.notes = ['😀'.repeat(2001)];
    return row;
  },
  text_empty: (r, row) => { row.notes = ['']; return row; },
  deep_nesting: (r, row) => {
    let v = 'x';
    for (let i = 0; i < 5000; i += 1) v = [v];
    row.notes = v;
    return row;
  },
  huge_array: (r, row) => { row.notes = Array.from({ length: 33 }, () => 'x'); return row; },
  last_entry_outside: (r, row) => {
    const x = anyPlan(r, row, ({ p }) => p.kind !== 'unit');
    if (!x) return null;
    x.p.window = { from: '10:00', to: '20:00' };
    if (x.p.kind === 'pack') x.p.minutes = 60;
    x.p.last_entry = r.pick(['09:59', '20:01', '04:00']);
    return row;
  },
  changed_at_bad: (r, row) => { row.changed_at = r.pick([-1, 4102444801, 1.5, '1796012345', NaN]); return row; },
  seasons_duplicated: (r, row) => { if (row.status !== 'priced') return null; row.schedule.regular.seasons = ['nenmatsu', 'nenmatsu']; return row; },
  seasons_bad_code: (r, row) => { if (row.status !== 'priced') return null; row.schedule.regular.seasons = [r.pick(['Nenmatsu', '1st', 'a-b', ''])]; return row; },
  drink_for_bad_key: (r, row) => { const x = anyPlan(r, row); if (!x) return null; x.p.drink_for = { 子供: 'ジュース' }; return row; },
  reason_bad: (r, row) => { if (row.status !== 'unknown') return null; row.reason = r.pick(['period_unknown', 'calendar_end', 'Closed', '']); return row; },
  priced_with_reason: (r, row) => { if (row.status !== 'priced') return null; row.reason = 'closed'; return row; },
  unknown_with_tables: (r, row) => { if (row.status !== 'unknown') return null; row.tables = []; return row; },
  min_stay_bad: (r, row) => { if (row.status !== 'priced') return null; row.min_stay = r.pick([0, 721, 1.5]); return row; },
  fee_amount_bad: (r, row) => {
    if (row.status !== 'priced') return null;
    row.fees = [{ code: 'flat', text: '室料', per: 'person_visit', amount: r.pick([-1, 100001, 1.5, null, '100']) }];
    return row;
  },
  fee_when_empty: (r, row) => {
    if (row.status !== 'priced') return null;
    row.fees = [{ code: 'flat', text: '室料', per: 'person_visit', amount: 100, when: {} }];
    return row;
  },
  people_min_bad: (r, row) => { const x = anyPlan(r, row); if (!x) return null; x.p.people_min = r.pick([1, 31, 0]); return row; },
  category_bad: (r, row) => {
    const x = anyPlan(r, row);
    if (!x) return null;
    x.p.category = x.p.kind === 'unit' ? r.pick(['free', 'pack']) : r.pick(['slot', 'other']);
    return row;
  },
};

// 型だけを変える（場所は乱数）。誤りにならない置き換えもある（セルの数 → null など）ので、確かめるのは「例外を投げない」だけ
function randomPaths(value, path = [], out = []) {
  out.push(path);
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) randomPaths(value[key], [...path, key], out);
  }
  return out;
}
function replaceAt(row, path, replacement) {
  if (!path.length) return replacement;
  let node = row;
  for (const key of path.slice(0, -1)) node = node[key];
  node[path.at(-1)] = replacement;
  return row;
}
const ODD_VALUES = [null, true, false, 0, -1, 1.5, 2 ** 53 + 2, NaN, Infinity, '', '?', 'あ', [], {}, [[]], { id: 1 }, '\u0000',
  'x'.repeat(5000), undefined, () => 1, Symbol('s')];

// ---- (1) validateRow ----

test('validateRow: SPEC だけで組んだ正しい行は、誤りなしで通る（priced・unknown、jankara とほかのチェーン、日の優先 3 通り）', () => {
  const r = rngOf(SEED);
  const failures = [];
  for (let i = 0; i < ROWS; i += 1) {
    const name = r.pick(['jankara', 'bigecho', 'maneki']);
    const precedence = r.pick(PRECEDENCES);
    const row = rowOf(r, { name, precedence });
    const errors = L.validateRow(row, optionsFor(name, precedence));
    if (errors.length) failures.push({ i, name, precedence, errors: errors.slice(0, 3), row });
  }
  assert.equal(failures.length, 0, failures.slice(0, 3).map((f) => `種 ${SEED} 回 ${f.i} ${f.name} 優先 ${JSON.stringify(f.precedence)}: ${f.errors.join(' / ')}\n  行: ${show(f.row)}`).join('\n'));
});

test('validateRow: 1 か所だけ壊した行は必ず誤りになり、例外を投げない（壊し方ごとに数える）', () => {
  const r = rngOf(SEED + 1);
  const names = Object.keys(MUTATORS);
  const tried = Object.fromEntries(names.map((n) => [n, 0]));
  const missed = [];
  const thrown = [];
  let attempts = 0;
  while (attempts < MUTATIONS) {
    const name = r.pick(['jankara', 'bigecho']);
    const precedence = r.pick(PRECEDENCES);
    const original = rowOf(r, { name, precedence });
    const mutation = r.pick(names);
    const broken = MUTATORS[mutation](r, clone(original));
    if (broken === null) continue;
    attempts += 1;
    tried[mutation] += 1;
    let errors;
    try {
      errors = L.validateRow(broken, optionsFor(name, precedence));
    } catch (error) {
      thrown.push({ mutation, error: `${error?.name}: ${error?.message}`, row: broken });
      continue;
    }
    if (!Array.isArray(errors) || errors.length === 0) missed.push({ mutation, attempts, precedence, row: broken });
  }
  const never = names.filter((n) => tried[n] === 0);
  const report = [
    ...thrown.slice(0, 3).map((f) => `例外 ${f.mutation}: ${f.error}\n  行: ${show(f.row)}`),
    ...missed.slice(0, 5).map((f) => `見逃し 種 ${SEED + 1} ${f.mutation}（${f.attempts} 回目、優先 ${JSON.stringify(f.precedence)}）\n  行: ${show(f.row)}`),
  ];
  assert.deepEqual(never, [], `一度も試せなかった壊し方: ${never.join(', ')}`);
  assert.equal(thrown.length + missed.length, 0, report.join('\n'));
});

test('validateRow: 型・値を乱数の場所で置き換えても例外を投げない（誤りの配列を返す）', () => {
  const r = rngOf(SEED + 2);
  const thrown = [];
  for (let i = 0; i < MUTATIONS; i += 1) {
    const name = r.pick(['jankara', 'bigecho']);
    const row = rowOf(r, { name });
    const paths = randomPaths(row);
    const path = r.pick(paths);
    const broken = replaceAt(clone(row), path, r.pick(ODD_VALUES));
    try {
      const errors = L.validateRow(broken, optionsFor(name));
      assert.ok(Array.isArray(errors));
    } catch (error) {
      thrown.push(`回 ${i} 場所 ${path.join('.')}: ${error?.name}: ${error?.message}`);
    }
  }
  for (const odd of [undefined, null, 0, 'row', [], {}, { id: 1 }, { status: 'priced' }, { id: 'a', status: 'priced', tables: [null], schedule: null }]) {
    try {
      assert.ok(L.validateRow(odd, optionsFor('bigecho')).length > 0);
    } catch (error) {
      thrown.push(`入力 ${show(odd)}: ${error?.name}: ${error?.message}`);
    }
  }
  assert.equal(thrown.length, 0, `種 ${SEED + 2}: ${thrown.slice(0, 5).join('\n')}`);
});

// ---- (1) checkLines ----

function bodyText(name, rows) {
  const header = L.headerFor(name);
  const sorted = [...rows].sort((a, b) => L.compareIds(a.id, b.id));
  return [header, ...sorted].map((value) => `${L.canonicalJson(value)}\n`).join('');
}

function bodyRows(r, name, precedence) {
  const count = r.int(1, 8);
  const ids = new Set();
  const rows = [];
  while (rows.length < count) {
    const row = rowOf(r, { name, precedence });
    if (ids.has(row.id)) continue;
    ids.add(row.id);
    rows.push(row);
  }
  return rows;
}

test('checkLines: 正しい行を id の順に並べた本体は通り、writeLines（strict）も置き換えずに書ける', () => {
  const r = rngOf(SEED + 3);
  const dir = mkdtempSync(join(tmpdir(), 'v3-fuzz-'));
  try {
    for (let i = 0; i < BODIES; i += 1) {
      const name = r.pick(['jankara', 'bigecho', 'maneki']);
      const precedence = r.pick(PRECEDENCES);
      const rows = bodyRows(r, name, precedence);
      const text = bodyText(name, rows);
      const { errors } = L.checkLines(text, { name, precedence });
      assert.deepEqual(errors, [], `種 ${SEED + 3} 回 ${i}: ${errors.slice(0, 3).join(' / ')}\n本体: ${text.slice(0, 3000)}`);
      const path = join(dir, `${name}.jsonl`);
      const written = L.writeLines(path, name, r.shuffle(rows), { precedence, strict: true, log: () => {} });
      assert.deepEqual(written.replaced, []);
      assert.equal(readFileSync(path, 'utf8'), text, '書き出しは id の順の決まった書き方');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 本体の形を 1 か所だけ壊す（SPEC 3.1〜3.3）
const BODY_MUTATORS = {
  no_final_newline: (r, text) => text.slice(0, -1),
  crlf: (r, text) => text.replace('\n', '\r\n'),
  bom: (r, text) => `﻿${text}`,
  empty_line: (r, text) => { const lines = text.split('\n'); lines.splice(r.int(1, lines.length - 1), 0, ''); return lines.join('\n'); },
  blank_line_at_end: (r, text) => `${text}\n`,
  ids_swapped: (r, text) => {
    const lines = text.slice(0, -1).split('\n');
    if (lines.length < 3) return null;
    const i = r.int(1, lines.length - 2);
    [lines[i], lines[i + 1]] = [lines[i + 1], lines[i]];
    return `${lines.join('\n')}\n`;
  },
  id_duplicated: (r, text) => {
    const lines = text.slice(0, -1).split('\n');
    const i = r.int(1, lines.length - 1);
    lines.splice(i, 0, lines[i]);
    return `${lines.join('\n')}\n`;
  },
  header_missing: (r, text) => text.slice(text.indexOf('\n') + 1),
  header_wrong_name: (r, text, name) => text.replace(`"name":"${name}"`, `"name":"${name === 'jankara' ? 'bigecho' : 'jankara'}"`),
  header_wrong_kind: (r, text) => text.replace('"kind":"prices"', '"kind":"common"'),
  header_wrong_id_type: (r, text) => text.replace(/"id_type":"(int|str)"/, (_, t) => `"id_type":"${t === 'int' ? 'str' : 'int'}"`),
  header_extra_field: (r, text) => text.replace('{"format":3', '{"epoch":1,"format":3'),
  header_schema_2: (r, text) => text.replace('"schema":1', '"schema":2'),
  no_rows: (r, text) => text.slice(0, text.indexOf('\n') + 1),
  line_too_long: (r, text) => {
    const lines = text.slice(0, -1).split('\n');
    const row = JSON.parse(lines[1]);
    row.notes = Array.from({ length: 32 }, () => 'あ'.repeat(2000)).concat([]);
    row.notices = Array.from({ length: 64 }, () => ({ text: '告'.repeat(2000), from: null, to: null }));
    lines[1] = L.canonicalJson(row);
    if (Buffer.byteLength(lines[1]) <= L.LIMITS.lineBytes) return null;
    return `${lines.join('\n')}\n`;
  },
  not_json: (r, text) => {
    const lines = text.slice(0, -1).split('\n');
    lines[r.int(1, lines.length - 1)] = r.pick(['{', 'NaN', '{"id":1,}', "{'id':1}", '{"id":"a"}x']);
    return `${lines.join('\n')}\n`;
  },
};

test('checkLines: 本体の形を 1 か所だけ壊すと必ず誤りになり、例外を投げない', () => {
  const r = rngOf(SEED + 4);
  const failures = [];
  for (let i = 0; i < BODIES * 4; i += 1) {
    const name = r.pick(['jankara', 'bigecho']);
    const text = bodyText(name, bodyRows(r, name));
    const mutation = r.pick(Object.keys(BODY_MUTATORS));
    const broken = BODY_MUTATORS[mutation](r, text, name);
    if (broken === null) continue;
    try {
      const { errors } = L.checkLines(broken, { name });
      if (!errors.length) failures.push(`見逃し ${mutation}（回 ${i}）: ${broken.slice(0, 600)}`);
    } catch (error) {
      failures.push(`例外 ${mutation}（回 ${i}）: ${error?.message}`);
    }
  }
  assert.deepEqual(failures.slice(0, 5), [], `種 ${SEED + 4}`);
});

test('checkLines: 本体の文字を乱数で 1 つ変える・消す・足すと、例外を投げない（誤りか、変えた後も正しい本体）', () => {
  const r = rngOf(SEED + 5);
  const thrown = [];
  for (let i = 0; i < BODIES * 10; i += 1) {
    const name = r.pick(['jankara', 'bigecho']);
    const text = bodyText(name, bodyRows(r, name));
    const at = r.int(0, text.length - 1);
    const pool = ['"', '{', '}', '[', ']', ',', ':', '\\', '0', '9', 'a', '\n', '\u0000', '\ud800', 'あ', '-', '.', 'e', ' '];
    const k = r.int(0, 2);
    const broken = k === 0 ? text.slice(0, at) + r.pick(pool) + text.slice(at + 1)
      : k === 1 ? text.slice(0, at) + text.slice(at + 1) : text.slice(0, at) + r.pick(pool) + text.slice(at);
    try {
      L.checkLines(broken, { name });
    } catch (error) {
      thrown.push(`回 ${i} 位置 ${at}: ${error?.message}`);
    }
  }
  assert.deepEqual(thrown.slice(0, 5), [], `種 ${SEED + 5}`);
});

// ---- 見つけた食い違い（C7-02〜05・09。SPEC と lib の検査が合わなかったもの。直したので todo を外した） ----

test('checkLines: 同じキーが 2 つある行は誤り（SPEC 3.1・format.py は誤りにする）', () => {
  const header = L.canonicalJson(L.headerFor('bigecho'));
  for (const line of [
    '{"id":"a","id":"b","reason":"closed","status":"unknown"}',
    '{"id":"a","reason":"closed","status":"priced","status":"unknown"}',
    '{"id":"a","notices":[{"from":null,"text":"x","text":"y","to":null}],"reason":"closed","status":"unknown"}',
  ]) {
    assert.ok(L.checkLines(`${header}\n${line}\n`, { name: 'bigecho' }).errors.length > 0, line);
  }
  // 別の object の同じキー・文字列の中のキーに似た文字は誤りにしない
  const ok = '{"detail":"\\"id\\":1,{\\"a\\":[","id":"a","notices":[{"from":null,"text":"x","to":null},{"from":null,"text":"y","to":null}],"reason":"closed","status":"unknown"}';
  assert.deepEqual(L.checkLines(`${header}\n${ok}\n`, { name: 'bigecho' }).errors, []);
  assert.ok(L.checkLines(`{"format":3,${header.slice(1)}\n${ok}\n`, { name: 'bigecho' }).errors.length > 0);
});

test('checkLines: 整数の欄に小数の書き方（1.0・1e9・-0.0）は誤り（SPEC 3.1「数は整数だけ」・format.py は誤りにする）', () => {
  const header = L.canonicalJson(L.headerFor('bigecho'));
  for (const extra of [',"changed_at":1796012345.0', ',"changed_at":1.796012345e9', ',"changed_at":-0.0', ',"changed_at":1796012345E0']) {
    const line = `{"id":"a","reason":"closed","status":"unknown"${extra}}`;
    assert.ok(L.checkLines(`${header}\n${line}\n`, { name: 'bigecho' }).errors.length > 0, line);
  }
  // 緯度・経度（料金の行と chains の行の最上位の lat・lng）だけは小数を書ける（SPEC 3.1。format.py と同じ）。見出しは整数だけ
  const notInteger = (text, name) => L.checkLines(text, { name }).errors.filter((message) => message.includes('整数でない数'));
  const coords = '{"id":"a","lat":35.0,"lng":139.70001,"reason":"closed","status":"unknown"}';
  assert.deepEqual(notInteger(`${header}\n${coords}\n`, 'bigecho'), []);
  const chains = L.canonicalJson(L.headerFor('chains'));
  assert.deepEqual(notInteger(`${chains}\n${coords}\n`, 'chains'), []);
  const nested = '{"id":"a","notices":[{"from":null,"lat":1.5,"text":"x","to":null}],"reason":"closed","status":"unknown"}';
  assert.equal(notInteger(`${header}\n${nested}\n`, 'bigecho').length, 1);
  assert.equal(notInteger(`${header.replace('"format":3', '"format":3.0')}\n${coords}\n`, 'bigecho').length, 1);
});

test('validateRow: 文字列の id に C1 制御文字・改行の文字（U+0085・U+2028・U+2029）は誤り（SPEC 3.3「改行・制御文字を含まない」）', () => {
  for (const id of ['be-\u0085', 'be-\u0080x', 'be-\u009f', 'be- ', 'be- ']) {
    assert.ok(L.validateRow({ id, status: 'unknown', reason: 'closed' }, optionsFor('bigecho')).length > 0, JSON.stringify(id));
  }
});

test('checkLines: 対になっていないサロゲートを含む行は誤り（決まった書き方・UTF-8 にできない。format.py は誤りにする）', () => {
  const header = L.canonicalJson(L.headerFor('bigecho'));
  for (const line of ['{"id":"a\\ud800","reason":"closed","status":"unknown"}', '{"detail":"x\\udc00","id":"a","reason":"closed","status":"unknown"}']) {
    assert.ok(L.checkLines(`${header}\n${line}\n`, { name: 'bigecho' }).errors.length > 0, line);
  }
});

test('validateRow: JSON に無い値（BigInt）でも例外を投げず誤りを返す（lib の「誤ったデータでも投げない」の約束）', () => {
  assert.ok(L.validateRow({ id: 'a', status: 'unknown', reason: 10n }, optionsFor('bigecho')).length > 0);
});

// ---- (4) 変換の性質（実データ。source/ が無ければ飛ばす） ----
//
// 毎日の試験では、チェーンごとに乱数で選んだ一部の店で確かめる（1 本 60 秒以内）。DEEP=1 なら全店で、回数も増やす。
// ほかの店の記録に依る変換（まねきねこの共通の画像、メガビッグ・歌広場のほかの店の告知）は、店を減らしたとき・
// ほかの店を壊したときに行が変わってよいので、そこは報告（diagnostic）だけにする。

const SOURCE = join(ROOT, 'source');
const HAS_SOURCE = existsSync(join(SOURCE, 'prices.json')) && existsSync(join(SOURCE, 'chain_prices.json'));
const TODAY = '2026-12-02';

async function chainAdapters() {
  const J = await import('../scripts/v3/jankara.mjs');
  const B = await import('../scripts/v3/bigecho.mjs');
  const M = await import('../scripts/v3/maneki.mjs');
  const K = await import('../scripts/v3/kan.mjs');
  const C = await import('../scripts/v3/cotedazur.mjs');
  const MB = await import('../scripts/v3/megabig.mjs');
  const JJ = await import('../scripts/v3/joyjoy.mjs');
  const JS = await import('../scripts/v3/joysound.mjs');
  const U = await import('../scripts/v3/utahiro.mjs');
  // ビッグエコーの書き出しの優先は毎回同じもの（today で規則の期限が切れて変わるのは変換の性質ではない）
  const bePrecedence = B.commonPrecedence('bigecho', { today: TODAY });
  const dict = (file) => ({ file, list: (doc) => Object.entries(doc.shops), make: (doc, entries) => ({ ...doc, shops: Object.fromEntries(entries) }) });
  return {
    jankara: { file: 'prices.json', list: (doc) => doc.shops.map((shop) => [shop?.id, shop]), make: (doc, entries) => ({ ...doc, shops: entries.map(([, shop]) => shop) }),
      convert: (doc, today) => J.convertJankara(doc, { today }).rows, small: 40 },
    bigecho: { ...dict('chain_prices.json'), convert: (doc, today) => B.convertAll(doc, { today, precedence: bePrecedence }), small: 25 },
    maneki: { ...dict('maneki_prices.json'), convert: (doc, today) => M.convertManekiV3(doc, { today }), small: 40, crossShop: 'pages（全店の共通の画像を数える looksAsRead）' },
    kan: { ...dict('ocr.json'), list: (doc) => Object.entries(doc.shops).filter(([, shop]) => shop?.chain === 'カラオケ館'), convert: (doc, today) => K.convertKan(doc, { today }).rows, small: 30 },
    cotedazur: { ...dict('cotedazur_prices.json'), convert: (doc, today) => C.convertCotedazur(doc, { today }).rows, small: 8 },
    megabig: { ...dict('megabig_prices.json'), convert: (doc, today) => MB.megabigRows(doc.shops, { today }), small: 10, crossShop: 'notices（ほかの店の告知を当てる）' },
    joyjoy: { ...dict('joyjoy_prices.json'), convert: (doc) => JJ.joyjoyRows(doc.shops), small: 40 },
    joysound: { ...dict('joysound_prices.json'), convert: (doc, today) => JS.joysoundRows(doc.shops, { today }), small: 40 },
    utahiro: { ...dict('utahiro_prices.json'), convert: (doc, today) => U.utahiroRows(doc.shops, { today }), small: 43, crossShop: 'notices（ほかの店の告知を当てる）' },
  };
}

// 書き出しと同じく、検査に通らない行は conversion_error の不明として扱う（writeLines の置き換え）。id（決まった書き方）→ 行
function rowMap(name, rows) {
  const out = new Map();
  for (const row of rows) {
    const errors = L.validateRow(row, optionsFor(name));
    const fixed = errors.length ? { id: row.id, status: 'unknown', reason: 'conversion_error' } : row;
    const key = JSON.stringify(row.id);
    if (out.has(key)) throw new Error(`同じ id の行が 2 つ: ${key}`);
    out.set(key, L.canonicalJson(fixed));
  }
  return out;
}

function diffMaps(a, b, { only } = {}) {
  const keys = only ?? new Set([...a.keys(), ...b.keys()]);
  const diffs = [];
  for (const key of keys) if (a.get(key) !== b.get(key)) diffs.push(key);
  return diffs;
}

function firstDifference(left = '', right = '') {
  let i = 0;
  while (i < left.length && left[i] === right[i]) i += 1;
  return `…${left.slice(Math.max(0, i - 80), i + 160)}\n    ↔ …${right.slice(Math.max(0, i - 80), i + 160)}`;
}

const withoutDetail = (map) => new Map([...map].map(([key, json]) => [key, L.canonicalJson({ ...JSON.parse(json), detail: undefined })]));

const keyOf = (name, id) => JSON.stringify(name === 'jankara' ? id : String(id));

// 元データの店を壊す（欄の削除・型の違い）。壊した場所を返す
function corruptShop(r, shop) {
  if (r.bool(0.05) || !shop || typeof shop !== 'object') return { shop: r.pick([null, 'x', [], 0]), where: '店ごと型の違い' };
  const copy = clone(shop);
  const paths = randomPaths(copy).filter((path) => path.length >= 1 && path.length <= 4);
  if (!paths.length) return { shop: null, where: '店ごと null' };
  const path = r.pick(paths);
  let node = copy;
  for (const key of path.slice(0, -1)) node = node[key];
  const last = path.at(-1);
  const old = node[last];
  const kind = r.pick(['delete', 'type']);
  // 並びの 1 つ（告知の 1 文・表の 1 つ）が消えた記録は、公式にはじめから無いページと見分けられない。止まらないことと、ほかの店に
  // 響かないことだけを見る（elementGone）
  const elementGone = kind === 'delete' && Array.isArray(node);
  if (kind === 'delete') {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else {
    node[last] = typeof old === 'string' ? r.pick([123, null, [], {}])
      : typeof old === 'number' ? r.pick([String(old), null, -old - 1, old + 0.5])
        : Array.isArray(old) ? r.pick([{}, 'x', null, 0])
          : old && typeof old === 'object' ? r.pick([[], 'x', null, 0])
            : r.pick(['x', 1, [], {}]);
  }
  return { shop: copy, where: `${kind} ${path.join('.')}`, elementGone };
}

// 行に出てくる金額（セル・初回・料金・注文の最低額・目安の金額）
function amountsOf(json) {
  const row = JSON.parse(json);
  const out = new Set();
  for (const table of row.tables ?? []) {
    for (const plan of table.plans) for (const item of plan.rows) for (const v of [...item.prices, ...(item.first ?? [])]) if (Number.isInteger(v)) out.add(v);
  }
  for (const fee of row.fees ?? []) if (Number.isInteger(fee.amount)) out.add(fee.amount);
  const reqs = [...(row.order_requirements ?? []), ...(row.tables ?? []).flatMap((t) => t.plans.flatMap((p) => p.order_requirements ?? []))];
  for (const req of reqs) if (Number.isInteger(req.min_yen)) out.add(req.min_yen);
  if (Number.isInteger(row.price_hint?.min)) out.add(row.price_hint.min);
  return out;
}

function pickEntries(r, entries, count, must = []) {
  const chosen = new Set(must);
  for (const index of r.shuffle([...entries.keys()])) {
    if (chosen.size >= count) break;
    chosen.add(index);
  }
  return [...chosen].sort((a, b) => a - b).map((index) => entries[index]);
}

test('変換の性質（実データ）: 2 回かけても同じ・入力を書き換えない・店の順を入れ替えても同じ・today を変えても同じ・一部の店だけでも同じ',
  { skip: !HAS_SOURCE && '実データ（source/）がありません', timeout: DEEP ? 3600000 : 120000 }, async (t) => {
    const adapters = await chainAdapters();
    const r = rngOf(SEED + 6);
    const problems = [];
    for (const [name, a] of Object.entries(adapters)) {
      const path = join(SOURCE, a.file);
      if (!existsSync(path)) continue;
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      const all = a.list(doc);
      const entries = DEEP ? all : pickEntries(r, all, a.small);
      const base = a.make(doc, entries);
      const frozen = L.canonicalJson(base);
      const full = rowMap(name, a.convert(base, TODAY));
      if (L.canonicalJson(base) !== frozen) problems.push(`${name}: 変換が元データ（入力の object）を書き換えました`);
      const again = rowMap(name, a.convert(JSON.parse(frozen), TODAY));
      const d0 = diffMaps(full, again);
      if (d0.length) problems.push(`${name}: 同じ入力で 2 回目が違う ${d0.length} 店（${d0.slice(0, 3).join(', ')}）`);
      for (let round = 0; round < (DEEP ? 3 : 1); round += 1) {
        const shuffled = rowMap(name, a.convert(a.make(doc, r.shuffle(entries)), TODAY));
        // detail（画面に出さない内部の理由）だけの違いは下の試験で数える（C7-08。直ったので todo を外した）
        const d1 = diffMaps(withoutDetail(full), withoutDetail(shuffled));
        if (d1.length) problems.push(`${name}: 店の順を入れ替えると違う ${d1.length} 店（${d1.slice(0, 3).join(', ')}）\n    ${firstDifference(full.get(d1[0]), shuffled.get(d1[0]))}`);
        const today = r.pick(['2026-12-03', '2026-12-29', '2027-01-04', '2027-01-31', '2027-03-01', '2027-06-30']);
        const later = rowMap(name, a.convert(JSON.parse(frozen), today));
        const d2 = diffMaps(full, later);
        if (d2.length) problems.push(`${name}: today を ${TODAY} → ${today} にすると違う ${d2.length} 店（${d2.slice(0, 3).join(', ')}）\n    ${firstDifference(full.get(d2[0]), later.get(d2[0]))}`);
        const subset = entries.filter(() => r.bool(0.3));
        if (subset.length) {
          const part = rowMap(name, a.convert(a.make(doc, subset), TODAY));
          const ids = subset.map(([id]) => keyOf(name, id)).filter((key) => part.has(key));
          const d3 = diffMaps(full, part, { only: ids });
          if (d3.length) {
            const message = `${name}: 一部の店（${subset.length} 店）だけで変換すると違う ${d3.length} 店（${d3.slice(0, 3).join(', ')}）\n    ${firstDifference(full.get(d3[0]), part.get(d3[0]))}`;
            if (a.crossShop) t.diagnostic(`（ほかの店に依る変換なので報告だけ: ${a.crossShop}）${message}`);
            else problems.push(message);
          }
        }
      }
    }
    assert.deepEqual(problems, [], `種 ${SEED + 6}`);
  });

// 壊した店の行の分け方: same（元のまま）・unknown（不明になった）・missing（行が無くなった＝取得していない扱い）・
// notesOnly（金額は同じで、注記などだけ違う）・pricedDiff（金額のある行のまま中身が変わった。元に無い金額は出していない）・
// invented（元の行に無い金額を出した。壊した入力から確定の金額を作った疑い）
test('変換の性質（実データ）: 1 店の元データを壊しても（欄の削除・型の違い）、変換は止まらず、ほかの店の行は変わらず、壊した店は元に無い金額を出さない',
  { skip: !HAS_SOURCE && '実データ（source/）がありません', timeout: DEEP ? 3600000 : 120000 }, async (t) => {
    const adapters = await chainAdapters();
    const r = rngOf(SEED + 7);
    const perChain = DEEP ? 60 : 6;
    const problems = [];
    const invented = [];
    const tally = {};
    for (const [name, a] of Object.entries(adapters)) {
      const path = join(SOURCE, a.file);
      if (!existsSync(path)) continue;
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      const all = a.list(doc);
      tally[name] = { same: 0, unknown: 0, missing: 0, notesOnly: 0, pricedDiff: 0, invented: 0, crashed: 0 };
      for (let k = 0; k < perChain; k += 1) {
        const at = r.int(0, all.length - 1);
        // 毎日の試験は、壊す店を含む一部の店だけで比べる（速さのため。ほかの店に依らない変換なら全店のときと同じはず＝上の試験）
        const size = DEEP ? all.length : Math.min(all.length, Math.max(4, Math.ceil(a.small / 3)));
        const entries = pickEntries(r, all, size, [at]);
        const target = entries.findIndex((entry) => entry === all[at]);
        const [id, shop] = entries[target];
        const before = rowMap(name, a.convert(a.make(doc, entries), TODAY));
        const { shop: broken, where, elementGone } = corruptShop(r, shop);
        const changed = entries.map((entry, i) => (i === target ? [entry[0], broken] : entry));
        const key = keyOf(name, id);
        let after;
        try {
          after = rowMap(name, a.convert(a.make(doc, changed), TODAY));
        } catch (error) {
          tally[name].crashed += 1;
          problems.push(`${name} ${key} を ${where}: 変換全体が例外で止まりました（${error?.name}: ${error?.message}）`);
          continue;
        }
        const others = diffMaps(before, after).filter((other) => other !== key);
        if (others.length) {
          const message = `${name} ${key} を ${where}: ほかの ${others.length} 店の行が変わりました（${others.slice(0, 3).join(', ')}）\n    ${firstDifference(before.get(others[0]), after.get(others[0]))}`;
          if (a.crossShop) t.diagnostic(`（ほかの店に依る変換: ${a.crossShop}）${message}`);
          else problems.push(message);
        }
        const mine = after.get(key);
        const was = before.get(key);
        if (mine === undefined) {
          tally[name].missing += 1;
          t.diagnostic(`${name} ${key} を ${where}: 行が無くなりました（取得していない店と同じ扱い）`);
        } else if (mine === was) tally[name].same += 1;
        else if (JSON.parse(mine).status === 'unknown') tally[name].unknown += 1;
        else {
          const newAmounts = [...amountsOf(mine)].filter((v) => !amountsOf(was ?? '{}').has(v));
          if (newAmounts.length && !elementGone) {
            tally[name].invented += 1;
            invented.push(`${name} ${key} を ${where}: 元の行に無い金額 ${newAmounts.slice(0, 5).join(', ')} を出しました\n    ${firstDifference(was, mine)}`);
          } else if (JSON.parse(was ?? '{}').status === 'priced' && L.canonicalJson([...amountsOf(mine)].sort()) === L.canonicalJson([...amountsOf(was)].sort())) tally[name].notesOnly += 1;
          else tally[name].pricedDiff += 1;
        }
      }
    }
    t.diagnostic(`壊した店の結果: ${JSON.stringify(tally)}`);
    assert.deepEqual([...problems, ...invented], [], `種 ${SEED + 7}`);
  });

// 元データの欄が無い・null の店（取得の形が変わった・古い記録）は、告知が無いとみなさない（SPEC 5.11 のジャンカラの決まりと同じ考え。
// 「特別期間の表が無ければ、その期間に通常料金を出さない」）。告知の欄を消すと、不明だった店が金額のある店になる・期間が消える、を数える
test('変換の性質（実データ）: 告知の欄が無い・null の店を「告知なし」として金額を出さない',
  { skip: !HAS_SOURCE && '実データ（source/）がありません', timeout: 120000 }, async () => {
    const adapters = await chainAdapters();
    const found = [];
    // まねきねこの pages は、絵のページ（料金が画像）を見分ける欄。無いと文字の表だけを読む（C7-07）。ビッグエコーの price_notes も告知を読む場所
    const fields = { jankara: ['alert_texts', 'alerts'], bigecho: ['notice', 'price_notes'], maneki: ['news', 'notices', 'pages'], megabig: ['notices'], utahiro: ['notices'], joysound: ['notices'] };
    const r = rngOf(SEED + 8);
    const periods = (row) => [row.schedule?.regular, row.schedule?.solo].filter(Boolean).flatMap((p) => p.periods).length;
    for (const [name, keys] of Object.entries(fields)) {
      const a = adapters[name];
      const path = join(SOURCE, a.file);
      if (!existsSync(path)) continue;
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      const entries = DEEP ? a.list(doc) : pickEntries(r, a.list(doc), 60);
      const before = rowMap(name, a.convert(a.make(doc, entries), TODAY));
      for (const field of keys) {
        // 型の違い（数・オブジェクト・文字列と配列の取り違え）も、欄が無いのと同じに扱う
        for (const mode of ['delete', 'null', 'number', 'object', 'swapped']) {
          const changed = entries.map(([id, shop]) => {
            const copy = clone(shop);
            if (!copy || typeof copy !== 'object' || !(field in copy)) return [id, copy];
            if (mode === 'delete') delete copy[field];
            else if (mode === 'null') copy[field] = null;
            else if (mode === 'number') copy[field] = 0;
            else if (mode === 'object') copy[field] = {};
            else copy[field] = typeof copy[field] === 'string' ? [copy[field]] : JSON.stringify(copy[field]);
            return [id, copy];
          });
          const after = rowMap(name, a.convert(a.make(doc, changed), TODAY));
          for (const [key, json] of after) {
            const old = JSON.parse(before.get(key) ?? '{}');
            const now = JSON.parse(json);
            if (old.status !== 'priced' && now.status === 'priced') found.push(`${name} ${key}: ${field} を ${mode} → 不明（${old.reason}）だった店が金額のある店に`);
            else if (old.status === 'priced' && now.status === 'priced' && periods(now) < periods(old)) found.push(`${name} ${key}: ${field} を ${mode} → 期間が ${periods(old)} → ${periods(now)}`);
          }
        }
      }
    }
    assert.deepEqual(found.slice(0, 15), [], `${found.length} 件`);
  });

test('変換の性質（実データ）: 店の順を入れ替えても、detail を含めて本体のバイト列が同じ（06 §1 の差分配信のため）',
  { skip: !HAS_SOURCE && '実データ（source/）がありません', timeout: 120000 }, async () => {
    const adapters = await chainAdapters();
    const r = rngOf(SEED + 9);
    const found = [];
    for (const name of ['megabig', 'utahiro']) {
      const a = adapters[name];
      const path = join(SOURCE, a.file);
      if (!existsSync(path)) continue;
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      const entries = a.list(doc);
      const base = rowMap(name, a.convert(a.make(doc, entries), TODAY));
      for (let k = 0; k < (DEEP ? 50 : 10); k += 1) {
        const shuffled = rowMap(name, a.convert(a.make(doc, r.shuffle(entries)), TODAY));
        for (const key of diffMaps(base, shuffled)) found.push(`${name} ${key}: ${firstDifference(base.get(key), shuffled.get(key))}`);
      }
    }
    assert.deepEqual(found.slice(0, 5), [], `${found.length} 件`);
  });
