// コート・ダジュール: 開店・閉店の時刻が分からない時間に、確定の金額を出さないための直し（cotedazur.mjs が 1 店ごとに呼ぶ）
//
// 公式の料金 JSON には営業時間が無い。昼は「OPEN～切り替え」、夜は「切り替え～CLOSE」としか書かれず、計算（SPEC.md 9.5）は
// OPEN を 5:00、CLOSE を翌 5:00 と仮に置く。そのままだと
//   - 翌 6:00・7:00 まで営業する店の 5:00～7:00 に、前夜の続きなのに翌日の昼の安い金額（昼の 30 分・昼フリータイム・朝カラ）が確定で出る
//   - 翌 2:00～4:00 に閉める店の夜の金額が、翌 5:00 まで出る
// 公式の文字から言えること:
//   - end_date_time は、その項目の最後の営業日の閉店（12 時より前の時刻のとき）。同じ項目のほかの日の閉店は分からない
//     （「(11日は翌5:00まで)」のように、最後の日だけ早い項目がある）
//   - 「翌7:00」と書かれたフリータイムのある店は、その時刻まで前夜の営業が続く日がある
//   - 朝の料金の受付の始まり（「受付：7:00～」「受付：AM9:00～」）は、その朝の料金の始まり
//   - start_date_time は全部の項目が 10:00 で、開店の時刻の根拠にしない
// 決まり:
//   - 昼の始まり: OPEN で始まる時間帯・プランは、昼と言える時刻（morningFrom）より前を "?" にする。下限の 7:00 は、公式の記録
//     （2026-12-24 の 61 店）で最も遅い閉店・最も早い朝の受付の時刻。その店にもっと遅い時刻が書かれていれば、それにする
//   - 夜の終わり: 翌 5:00 より前に終わる項目が 1 つでもある店は、店のいちばん早い閉店（nightTo）から後の、CLOSE で終わる時間帯・プランを
//     "?" にする。閉店の手がかりが 1 つも無い店（通常料金だけ・「1月12日以降」だけ）は、公式の記録で最も早い翌 1:00 から後を "?" にする。
//     全部の日で同じ時刻を使う: 0 時以降の入店は前日・当日の両方の表で読むので（SPEC.md 9.10）、日によって変えると、閉店前の金額まで不明になる
//   - 夜のフリータイムの窓は公式の「～CLOSE」のまま変えない（推定の閉店を窓の終わりに書くと、公式に無い「3:00 まで」が確定で出る）。
//     入店の区切りだけを last_entry に置き、そこから後の入店は "?" の別のプランにする
//   - 夜の帯は 5:00 より後ろに延ばさない（30 分料金の終わりを書いた文が無い）。時刻の書かれた窓（「翌7:00」「受付：7:00～」）は変えない。
//     ただし、項目の最後の営業日の閉店が窓の終わりより早い（フリータイム「翌7:00」・end_date_time が 5:00）ときは食い違うので、
//     その日だけ、その閉店から後の入店を "?" にする
//   - 時刻・営業を言う文は、読める形（READ_FORMS・READ_NOTES）だけを読む。ほかの形が 1 つでもあれば、開店・閉店を変えると言っているかも
//     しれないので、店ごと不明（notice_unclear）にする

import { addDays, canonicalJson, clockToMinutes, isDate, minutesToClock, unknownOrder } from '../lib.mjs';

const DAY_START = 300; // 計算が OPEN を仮に置く 5:00
const NIGHT_END = 1740; // 計算が CLOSE を仮に置く翌 5:00
const NOON = 720;
const EARLIEST_CLOSE = 1500; // 公式の記録で最も早い閉店（翌 1:00。cd-10263 の「11月30日〜12月3日」の項目。2026-12-24 の 61 店の中では翌 2:00）
export const MORNING_FROM = 420; // 7:00

const text = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const minutesOf = (hour, minute) => Number(hour) * 60 + Number(minute);

// end_date_time → {day: 最後の営業日, close: その日の時計での閉店（分。24:00 以降）}。12 時より前の時刻が無ければ null
export function closingOf(value) {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2}) (\d{1,2}):(\d{2})/.exec(text(value));
  if (!m) return null;
  const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const clock = minutesOf(m[4], m[5]);
  if (!isDate(date) || clock >= NOON) return null;
  return { day: addDays(date, -1), close: 1440 + clock };
}

// ---- 時刻・営業を言う文 ----

const CLOCK = String.raw`\d{1,2}:\d{2}`;
const DAY_WORD = String.raw`(?:日・祝|(?:\d{1,2}月)?\d{1,2}日)`;
const SPAN = String.raw`(?:AM)?(OPEN|${CLOCK})~(CLOSE|COSE|翌?${CLOCK})`; // COSE は公式の打ち間違い
// 題名・受付の欄（TITLE_KEY）の行の、先頭から順に読める形。span: 窓の始まりと終わり、until: その日の終わり（翌日の時計）
const READ_FORMS = [
  { re: /^(?:昼|夕方|夜|深夜)?フリータイム/ },
  { re: new RegExp(String.raw`^(?:受付:)?${SPAN}(?![\d:])`), span: true },
  { re: new RegExp(String.raw`^\(受付${CLOCK}まで\)`) },
  { re: new RegExp(String.raw`^\(${CLOCK}まで受付\)`) },
  { re: new RegExp(String.raw`^\(${DAY_WORD}は${SPAN}(?:\)|$)`), span: true },
  { re: new RegExp(String.raw`^\(${DAY_WORD}は翌(${CLOCK})まで\)`), until: true },
];
const TITLE_KEY = /^(?:freetime\d+_title|student_only_freetime\d+_text|asakara_text)$/;
// ほかの欄（注記など）で読んでよい、時刻・営業の言葉のある行。開店・閉店を言っていない（学生の利用できる時間）
const READ_NOTES = [
  /^18歳未満\(高校生を含む\)の方の深夜のご利用はできません。?$/,
  /^【ご利用時間】中学生:\d{1,2}時まで高校生・大学生・専門学生:\d{1,2}時まで\(※金土祝・祝前日は\d{1,2}時まで\)$/,
];
// 自分の読み方が別にある欄（読めなければ cotedazur.mjs が不明にする）
const OTHER_KEY = /^(?:label_name|start_date_time|end_date_time|switching_\w+)$/;
// 時刻・営業を言っているかもしれない言葉（「3時間」「30分」の長さは除く。「24時間」は営業のこと）
const HOUR_WORDS = /\d\s*:\s*\d|[\d一二三四五六七八九十]\s*時(?!間)|24\s*時間|営業|開店|閉店|開館|閉館|開場|閉場|休業|休館|定休|店休|OPEN|C[LO]*SE|オープン|クローズ|ラスト|\bAM|\bPM|午前|午後|正午|翌|朝|早朝|深夜|夜|終日|始発|終電|短縮|繰り?上げ|繰り?下げ|お昼|昼から/i;

const clockOf = (value) => minutesOf(...value.replace('翌', '').split(':'));

// 1 つの行を読む。{ok, mornings}。mornings は、前夜の営業が続く終わり・朝の始まりとして書かれた時計（分）
function readLine(key, raw) {
  let line = text(raw).replace(/\s/g, '').replace(/[〜～]/g, '~').replace(/^[・･]/, '');
  const mornings = [];
  let ok = true;
  const nextDay = (clock) => { // 翌日の時計。昼まで続く窓は、読み違いかもしれないので読めないことにする
    if (clock < NOON) mornings.push(clock);
    else ok = false;
  };
  if (TITLE_KEY.test(key)) {
    for (let found = true; found;) {
      found = false;
      for (const { re, span, until } of READ_FORMS) {
        const m = re.exec(line);
        if (!m) continue;
        if (until) nextDay(clockOf(m[1]));
        if (span) {
          const from = m[1] === 'OPEN' ? null : clockOf(m[1]);
          if (from !== null && from < NOON) mornings.push(from);
          if (/\d/.test(m[2])) {
            const to = clockOf(m[2]);
            if (to >= 1440) nextDay(to - 1440);
            else if (m[2].startsWith('翌') || (from !== null && to <= from)) nextDay(to); // 「23:00～8:00」も翌日の 8:00
          }
        }
        line = line.slice(m[0].length);
        found = true;
        break;
      }
    }
  } else if (READ_NOTES.some((re) => re.test(line))) {
    line = '';
  }
  return { ok: ok && !HOUR_WORDS.test(line), mornings };
}

const linesOf = (value, key = '') => (typeof value === 'string' ? value.split(/\r?\n|<br\s*\/?>/i).map((line) => [key, line])
  : Array.isArray(value) ? value.flatMap((item) => linesOf(item, key))
    : value && typeof value === 'object' ? Object.entries(value).flatMap(([k, item]) => linesOf(item, k)) : []);

/**
 * 店の全部の項目から、時刻の手がかりを集める。{morningFrom, nightTo, known, closings, unread}（分）
 * morningFrom: 昼と言える最も早い時刻。nightTo: 夜と言える最も遅い時刻（翌 5:00 まで言えるなら null）。
 * known: 閉店の手がかりがあるか。closings: 最後の営業日 → 閉店（同じ日が 2 つあれば早いほう）。unread: 読めない時刻・営業の文（無ければ null）
 */
export function hourEvidence(plans) {
  let morningFrom = MORNING_FROM;
  let unread = null;
  const closings = new Map();
  const later = (clock) => { if (clock > morningFrom) morningFrom = clock; };
  for (const plan of plans) {
    const closing = closingOf(plan.end_date_time);
    if (closing) {
      later(closing.close - 1440);
      closings.set(closing.day, Math.min(closing.close, closings.get(closing.day) ?? Infinity));
    }
    for (const [key, line] of linesOf(plan)) {
      if (OTHER_KEY.test(key)) continue;
      const { ok, mornings } = readLine(key, line);
      if (!ok) unread ??= text(line);
      mornings.forEach(later);
    }
  }
  const earliest = closings.size ? Math.min(...closings.values()) : EARLIEST_CLOSE;
  return { morningFrom, nightTo: earliest < NIGHT_END ? earliest : null, known: closings.size > 0, closings, unread };
}

const unknownRows = (rows) => rows.map((row) => ({ ...row, prices: row.prices.map((cell) => (cell === null ? null : '?')) }));
const hasNumber = (plan) => plan.rows.some((row) => row.prices.some((cell) => typeof cell === 'number'));
const edge = (value) => (value === 'OPEN' ? DAY_START : value === 'CLOSE' ? NIGHT_END : clockToMinutes(value));
const spoken = (clock) => `${clock >= 1440 ? '翌' : ''}${Math.floor((clock % 1440) / 60)}:${String(clock % 60).padStart(2, '0')}`;
// 朝の "?" は前夜の続きかもしれないので、飲み物の条件も昼のものと言わない
const morningUnknown = (plan) => ({ ...plan, rows: unknownRows(plan.rows), order_requirements: unknownOrder(), drink_bar: '?' });
const nightUnknown = (plan) => ({ ...plan, rows: unknownRows(plan.rows) });

// 表 1 つを、昼の始まり（morningFrom）と夜の終わり（nightTo。null は区切らない）で区切る。
// closing はその日の閉店（分かっている日だけ）。時刻の書かれた窓がそれより後まで続くときだけ使う
export function guardTable(table, { morningFrom, nightTo, closing = null }) {
  const cuts = [morningFrom, ...(nightTo === null ? [] : [nightTo])];
  const bands = [];
  const from = table.bands.map((band) => { // 元の時間帯 → 区切った後の番号
    const points = [edge(band.from), ...cuts.filter((cut) => cut > edge(band.from) && cut < edge(band.to)), edge(band.to)];
    return points.slice(1).map((end, i) => {
      bands.push({
        from: i === 0 ? band.from : minutesToClock(points[i]),
        to: i === points.length - 2 ? band.to : minutesToClock(end),
      });
      return { band: bands.length - 1, early: end <= morningFrom, late: nightTo !== null && points[i] >= nightTo };
    });
  });
  const plans = table.plans.flatMap((plan) => {
    if (plan.kind === 'unit') {
      return from[plan.band].map(({ band, early, late }) => {
        const moved = { ...plan, band };
        return early ? morningUnknown(moved) : late ? nightUnknown(moved) : moved;
      });
    }
    // 条件付き（見積りに使わない）・もともと金額の無いプランは、そのまま
    if (plan.conditions?.length || !hasNumber(plan)) return [plan];
    const { window } = plan;
    if (window.from === 'OPEN') {
      if (edge(window.to) <= morningFrom) return [morningUnknown(plan)];
      // 昼と言える時刻からでは、最終受付に間に合わない・パックの長さが入らないプランは、分けずに全部 "?"
      const lastEntry = plan.last_entry !== undefined && plan.last_entry !== '?' ? clockToMinutes(plan.last_entry) : Infinity;
      if (morningFrom > lastEntry || edge(window.to) - morningFrom < (plan.minutes ?? 0)) return [morningUnknown(plan)];
      const at = minutesToClock(morningFrom);
      const { last_entry: _, ...early } = plan;
      return [
        morningUnknown({ ...early, name: `${plan.name}（${spoken(morningFrom)}より前の入店）`, window: { from: 'OPEN', to: at } }),
        { ...plan, window: { from: at, to: window.to } },
      ];
    }
    const end = window.to === 'CLOSE' ? nightTo : closing;
    if (end !== null && edge(window.to) > end) {
      if (edge(window.from) >= end) return [nightUnknown(plan)];
      // 公式の最終受付がもともと end より前（か読めない）なら、end より後の入店の金額は出ない
      if (plan.last_entry !== undefined && (plan.last_entry === '?' || clockToMinutes(plan.last_entry) < end)) return [plan];
      return [
        // 窓は公式のまま。区切りは公式の最終受付ではないので、時刻の文字でなく曜日の配列で書く（アプリの料金表は文字のときだけ「最終受付」と出す）
        { ...plan, last_entry: [{ days: ['rest'], at: minutesToClock(end - 1) }] },
        nightUnknown({ ...plan, name: `${plan.name}（${spoken(end)}以降の入店）`, window: { from: minutesToClock(end), to: window.to } }),
      ];
    }
    return [plan];
  });
  return { ...table, bands, plans };
}

// 期間を、閉店の分かっている日（項目の最後の営業日）で分ける。[{from, to, closing}]（closing は null = 分からない日）
function splitByClosing(period, days) {
  const out = [];
  let from = period.from;
  for (const [day, close] of days) {
    if ((from !== null && day < from) || (period.to !== null && day > period.to)) continue;
    if (from === null || from < day) out.push({ from, to: addDays(day, -1), closing: null });
    out.push({ from: day, to: day, closing: close });
    from = addDays(day, 1);
  }
  if (period.to === null || from === null || from <= period.to) out.push({ from, to: period.to, closing: null });
  return out;
}

/** 数字のある 1 店の行を直して返す（元の行は変えない）。時刻・営業の読めない文があれば、店ごと不明の行にする。plans は公式の price_plan */
export function guardHours(row, plans) {
  if (row.status !== 'priced') return row;
  const { morningFrom, nightTo, known, closings, unread } = hourEvidence(plans);
  if (unread !== null) {
    return { id: row.id, status: 'unknown', reason: 'notice_unclear', detail: `営業時間を言うかもしれない読めない文: ${unread.slice(0, 60)}` };
  }
  const days = [...closings].sort(([a], [b]) => (a < b ? -1 : 1));
  const tables = [];
  const numbers = new Map();
  const place = (index, closing) => { // closing: その日の閉店（分）。null は分からない日
    const table = guardTable(row.tables[index], { morningFrom, nightTo, closing });
    const key = canonicalJson(table);
    if (!numbers.has(key)) numbers.set(key, tables.push(table) - 1);
    return numbers.get(key);
  };
  const refOf = (ref, closing) => (ref === '?' ? '?' : Array.isArray(ref) ? ref.map((n) => place(n, closing)) : place(ref, closing));
  const schedule = {};
  for (const [part, { base, periods }] of Object.entries(row.schedule)) {
    schedule[part] = {
      base: refOf(base, null),
      periods: periods.flatMap((period) => {
        if (period.table === '?') return [{ ...period }];
        const pieces = [];
        for (const { from, to, closing } of splitByClosing(period, days)) {
          const table = refOf(period.table, closing);
          const last = pieces.at(-1);
          if (last && canonicalJson(last.table) === canonicalJson(table)) last.to = to;
          else pieces.push({ ...period, from, to, table });
        }
        return pieces;
      }),
    };
  }
  const morning = spoken(morningFrom);
  const notes = [`公式の料金表に開店の時刻（OPEN）が書かれていないため、朝${morning}より前の昼の料金・朝カラの金額を表示していません。料金表の「${minutesToClock(morningFrom)}〜」は開店の時刻ではありません`];
  if (nightTo !== null) {
    notes.push(`公式の料金表に閉店の時刻（CLOSE）が書かれて${known ? `おらず、早い日は${spoken(nightTo)}に閉店するとみられる` : 'いない'}ため、${spoken(nightTo)}以降の夜の金額を表示していません。閉店までのフリータイムの終わりの時刻は確かめられていません`);
  }
  return { ...row, tables, schedule, notes: [...(row.notes ?? []), ...notes] };
}
