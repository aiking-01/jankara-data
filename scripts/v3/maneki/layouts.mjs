// まねきねこの「特別料金表カレンダー」＋「パターンごと料金」の形の揺れ（2026-12-24 その 2）。
//
// maneki.mjs の今までの読み方で読めなかった店だけに当てる。どれも、公式の文字の形が下の決まりに合うときだけ、同じ意味の今までの形に書き直した
// 写しを作り、今までの読み方（rowFromCalendar）をもう一度通す（注記・告知・金額の幅の検査を省かない）。金額の文字は 1 つも作らない・変えない。
// 日により閉店が違う店は、早い閉店までを読み、遅い閉店までの間（blanks）は読んだ後の表で "?" の帯にする。昼と夜の帯が重なる表と、平日だけ開店の遅い表は partial.mjs（決まらない時間・日だけ "?"）。
// ここで外した文（営業時間など）は notes に残し、行の notices に原文で載せる。
//
// token は PDF の文字 [文字, 左, 上, 右, 下]。店の id では分けない。

import { addDays } from '../lib.mjs';
import { closedInWeek } from './cell-times.mjs';
import { withoutWeekdayHead } from './partial.mjs';

const norm = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
const cx = (token) => (token[1] + token[3]) / 2;
const cy = (token) => (token[2] + token[4]) / 2;
const retext = (token, text) => [text, ...token.slice(1)];
const moved = (token, dy) => [token[0], token[1], token[2] + dy, token[3], token[4] + dy];

const TITLE = '特別料金表カレンダー';
const TABLE_TITLE = 'パターンごと料金';
const WEEK = '日 月 火 水 木 金 土';
const CLOCK = /^\d{1,2}:\d{2}$/;
const NEXT_CLOCK = /^翌\d{1,2}:\d{2}$/;
const PER_PERSON = '※表記は全て税込かつ、お一人様あたりの室料価格です';
const NON_MEMBER = '※非会員の方、お一人様の場合料金が異なる場合がございます';

const minutes = (clock) => {
  const m = /^(翌)?(\d{1,2}):(\d{2})$/.exec(clock);
  return m ? Number(m[2]) * 60 + Number(m[3]) + (m[1] ? 1440 : 0) : null;
};
const clockOf = (value) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;

// 高さの近い文字を 1 行にまとめ、左から並べる。[{ y, tokens, text }]
function linesOf(raw, gap = 3) {
  const lines = [];
  for (const token of [...raw].sort((a, b) => cy(a) - cy(b))) {
    const last = lines.at(-1);
    if (last && cy(token) - last.y <= gap) last.tokens.push(token);
    else lines.push({ y: cy(token), tokens: [token] });
  }
  for (const line of lines) {
    line.tokens.sort((a, b) => a[1] - b[1]);
    line.text = line.tokens.map((token) => norm(token[0])).join('');
  }
  return lines;
}

const without = (raw, drop) => {
  const set = new Set(drop);
  return raw.filter((token) => !set.has(token));
};
const replaced = (raw, pairs) => {
  const map = new Map(pairs);
  return raw.map((token) => map.get(token) ?? token);
};

// 見出しの行「コース名・時間帯・（料金体系）・列」。{ y, timeX, left（金額の列の左端） } か null
function headOf(raw) {
  const names = raw.filter((token) => norm(token[0]) === 'コース名');
  if (names.length !== 1) return null;
  const y = cy(names[0]);
  const near = raw.filter((token) => Math.abs(cy(token) - y) <= 16);
  const time = near.filter((token) => /^時間帯?$/.test(norm(token[0])));
  const columns = near.filter((token) => /^(?:[A-H]|通常|週末|平日)$/.test(norm(token[0])) && Math.abs(cy(token) - y) <= 4 && time[0] && token[1] > time[0][3])
    .sort((a, b) => a[1] - b[1]);
  if (time.length !== 1 || !columns.length) return null;
  return { y, nameX: cx(names[0]), timeX: cx(time[0]), columns, left: columns[0][1] - 40 };
}

// 「昼通常」「夜通常」の行の時刻。{ start, ends } か null（行が 1 つに決まらないとき）。
// ends は、昼は始まりの次の時刻 1 つ、夜は次の行の始まり（「翌」の付かない時刻）までの「翌」の時刻の全部
function slotClocks(raw, head, group) {
  const inName = (token) => Math.abs(cx(token) - head.nameX) < 25 && cy(token) > head.y + 4;
  const names = raw.filter((token) => inName(token) && norm(token[0]) === `${group}通常`);
  for (const token of raw.filter((item) => inName(item) && norm(item[0]) === '通常')) {
    const above = raw.filter((item) => inName(item) && norm(item[0]) === group && cy(token) > cy(item) && cy(token) - cy(item) < 26);
    if (above.length) names.push(above.sort((a, b) => cy(b) - cy(a))[0]);
  }
  if (names.length !== 1) return null;
  const clocks = raw.filter((token) => Math.abs(cx(token) - head.timeX) < 20 && cy(token) > head.y + 4 && (CLOCK.test(norm(token[0])) || /^翌\d{1,2}:\d{2}(?:\([^()]+\))?$/.test(norm(token[0]))))
    .sort((a, b) => cy(a) - cy(b));
  const at = clocks.findLastIndex((token) => CLOCK.test(norm(token[0])) && cy(token) <= cy(names[0]) + 1);
  if (at < 0) return null;
  const ends = [];
  for (const token of clocks.slice(at + 1)) {
    const next = !CLOCK.test(norm(token[0]));
    if (group === '昼') { if (!next) ends.push(token); break; }
    if (!next) break;
    ends.push(token);
  }
  return ends.length ? { start: clocks[at], ends } : null;
}

// 時間帯の欄に、「翌」の付く終わりが続けて 2 つある行があるか
function doubleEnds(raw, head) {
  const clocks = raw.filter((token) => Math.abs(cx(token) - head.timeX) < 20 && cy(token) > head.y + 4 && /^翌?\d{1,2}:\d{2}(?:\([^()]+\))?$/.test(norm(token[0]))).sort((a, b) => cy(a) - cy(b));
  return clocks.some((token, i) => i > 0 && [token, clocks[i - 1]].every((item) => norm(item[0]).startsWith('翌')));
}

// ---- 暦の文 ----

// 決まった文（完全一致）。値は、表の時間帯がその中に入るときだけ外してよい営業時間 [開店, 閉店]（分）
// 「Dは24時間営業(1/3は翌5:00閉店です)」は、その時刻より後の帯を "?" にする店だけ（blanks の始まりが閉店以前）
const HEAD_HOURS = /^(\d{1,2}\/\d{1,2})~(\d{1,2}\/\d{1,2})\((\d{1,2}\/\d{1,2})を除く\)は(\d{1,2})時~翌?(2\d)時で営業いたします。?$/;
const ALL_DAY_PATTERN = /^[A-H]は24時間営業\(\d{1,2}\/\d{1,2}は(翌\d{1,2}:\d{2})閉店です\)$/;
const CLOSED_DAY = /^\d{1,2}月\d{1,2}日は誠に勝手ながら休業させて(?:いただきます|頂きます)(?:。近隣の[^。、\d]{1,15}店をご利用ください)?$/;

const CLOSE_NOTE = /^平日は\d{1,2}:\d{2}~翌\d{1,2}:\d{2}、週末・年末等は\d{1,2}:\d{2}~翌\d{1,2}:\d{2}の営業となります$/;

function calendarText(notice, state) {
  let text = notice.text.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const before = text;
  // 題の後の「【○○店】」
  text = text.replace(/^特別料金表カレンダー 【[^【】\s]{1,20}店】 (?=日 月 火 )/, `${TITLE} `);
  // 題が無い・文の終わりにある（曜日の見出しで始まり、決まった 2 つの ※ の文があるページだけ）
  const untitled = new RegExp(`^(?:[^\\s\\d※]{1,20}店 )?(${WEEK} \\d{1,2}/\\d{1,2} .*?)(?: 特別料金表カレンダー(?:\\(\\d{1,2}/\\d{1,2}改訂\\))?)?$`).exec(text);
  if (untitled && !untitled[1].includes(TITLE) && /時点の情報となります/.test(text) && /※特別料金期間中は/.test(text)) text = `${TITLE} ${untitled[1]}`;
  if (!text.startsWith(`${TITLE} `) && !text.includes(TITLE)) return [notice];
  // 題と曜日の見出しの間の営業時間の文
  const hours = /^特別料金表カレンダー (\d[^※]*?営業いたします ?。?) (?=日 月 火 )/.exec(text);
  const range = hours && HEAD_HOURS.exec(norm(hours[1]));
  if (range) {
    state.within.push([Number(range[4]) * 60, Number(range[5]) * 60]);
    state.except.push({ from: range[1], to: range[2], day: range[3] }); // 除く日の営業時間は決まらない（finishRow がその日を "?" にする）
    state.notes.push(hours[1]);
    text = text.replace(hours[0], `${TITLE} `);
  }
  // 日ごとの「営業時間 翌3:00 …」の行（日付の数と同じ数）。時刻は表の決まった帯の終わり以後のこと（state.closes で確かめる）
  text = text.replace(/((?:\d{1,2}\/\d{1,2} )+)営業時間 ((?:翌\d{1,2}:\d{2} )+)/g, (all, dates, closes) => {
    const list = closes.trim().split(' ');
    if (list.length !== dates.trim().split(' ').length) return all;
    state.closes.push(...list.map(minutes));
    return dates;
  });
  // 日付の 1 つが見出しの字になっている週（「12/18 D C B …」で次の週が 12/20 から）: 日付だけ補い、見出しの数が合わないその週は読まない
  text = text.replace(/((?:\d{1,2}\/\d{1,2} ){5}(\d{1,2})\/(\d{1,2}) )((?:[A-H] ){8})(?=(\d{1,2})\/(\d{1,2}) )/g, (all, dates, m, d, labels, m2, d2) => (
    m === m2 && Number(d2) === Number(d) + 2 ? `${dates}${m}/${Number(d) + 1} ${labels}` : all));
  // 休業日の分だけ見出しの足りない週。補った休業日は "?" にする
  const week = closedInWeek(text, CLOSED_DAY);
  if (week) {
    text = week.text;
    state.except.push(...week.days.map((day) => ({ from: day, to: day, day })));
  }
  // 「昼A/夜B」の日: 表に無い字に置き換え、読んだ後に 18 時までと 18 時からの表を合わせる
  text = text.replace(/(?<= )昼([A-H])\/夜([A-H])(?= )/g, (all, day, night) => {
    const key = `${day}${night}`;
    if (!state.mixed.has(key)) state.mixed.set(key, 'ZYXWVUTS'[state.mixed.size]);
    return state.mixed.get(key) ?? all;
  });
  // ※ の文
  const extra = [];
  const at = text.indexOf('※');
  if (at >= 0) {
    const kept = text.slice(at).split(/(?=※)/).filter((part) => {
      const sentence = norm(part).replace(/^※/, '').replace(/。$/, '');
      // 表の下にも同じ営業時間の文がある（表の読み方が、閉店の帯を作るのに使う）
      if (CLOSE_NOTE.test(sentence) && state.tableLines.has(sentence)) return false;
      const allDay = ALL_DAY_PATTERN.exec(sentence);
      if (allDay) {
        state.closes.push(minutes(allDay[1]));
        state.notes.push(part.trim());
        return false;
      }
      // 休業日の文は、日付のある告知として読む（その日が "?" になる）
      if (CLOSED_DAY.test(sentence)) {
        extra.push({ page: notice.page, text: part.replace(/^※/, '').trim() });
        return false;
      }
      return true;
    });
    text = text.slice(0, at) + kept.join('');
  }
  // 題の前は店名だけ、題と ※ の文の間は曜日・日付・見出しだけのこと（今までの読み方は、題の前の文と、もう読めない週の中の文を確かめない）
  const [head, body] = [text.slice(0, text.indexOf(TITLE)).trim(), text.slice(text.indexOf(TITLE) + TITLE.length).split('※')[0]];
  if ((head && !/^(?:[^\s\d※]{1,20}店|【[^【】\s]{1,20}店】)$/.test(head)) || !body.split(' ').every((word) => /^(?:[日月火水木金土]|\d{1,2}\/\d{1,2}|[A-Z]|通常|週末|平日)?$/.test(word))) state.unreadable = true;
  return text === before ? [notice] : [{ ...notice, text }, ...extra];
}

// ---- 表の文字 ----

// 次の行の「。」だけの切れ端も一緒に外す
function dropLines(raw, test, after = -Infinity) {
  const lines = linesOf(raw);
  const drop = [];
  const texts = [];
  lines.forEach((line, i) => {
    if (line.y < after) return;
    let text = line.text;
    const tokens = [...line.tokens];
    let next = i + 1;
    while (lines[next] && lines[next].y - lines[next - 1].y < 6 && /^[。、]/.test(lines[next].text)) {
      text += lines[next].text;
      tokens.push(...lines[next].tokens);
      next += 1;
    }
    if (lines[next] && test(text + lines[next].text)) { text += lines[next].text; tokens.push(...lines[next].tokens); }
    if (!test(text)) return;
    drop.push(...tokens);
    texts.push(text);
  });
  return { raw: drop.length ? without(raw, drop) : raw, texts };
}

// 載せないプラン（パック・フリータイム）の最終受付だけの文、24 時間営業の文（完全一致）
const PLAN_NOTES = [
  /^※3時間パック最終受付\d{1,2}:\d{2}~\d{1,2}時終了$/,
  /^※夜フリータイム最終受付\d{1,2}:\d{2}深夜フリータイム翌\d{1,2}:\d{2}$/,
  /^※\d{1,2}月\d{1,2}日~\d{1,2}月\d{1,2}日までの期間はZEROカラ週末料金となります。?$/,
  /^※営業時間は24時間営業です。?$/,
  /^※その他、店舗毎でのコースやパックは店舗までお問い合わせくださいませ。?$/, // まふの行のすぐ下に書いてある（亀有南口店）
];
const GENERAL_NOTES = [
  /^※非会員の方は時間制の場合、?30分ごとに\+\d+円、?3時間パック、?フリータイムの場合は\+\d+円となります。?$/,
  /^※非会員の方、お一人様の場合は料金が異なります。店舗へお問い合わせください。?$/,
];
// 金額を載せないプランの行の名前（最後の行）と、その下の、日を 1 つ書いた「未実施」
const UNLISTED_ROW = /^(?:まふ|ZEROカラ|小中学生コース|朝うた|3時間パック|フリータイム)$/;
const ROW_NOTE = /^\(\d{1,2}\/\d{1,2}のみ未実施\)$/;
const MIN_STAY = /^※ご利用は、?1時間からとなります。\(延長は30分単位で可能\)$/;

function tableTokens(source, state) {
  let raw = source;
  const lineToken = (text, y, height = 8) => [text, 113, y - height / 2, 400, y + height / 2];

  // 題の言い方違い「パターンごとの料金」
  raw = raw.map((token) => (norm(token[0]) === 'パターンごとの料金' ? retext(token, TABLE_TITLE) : token));
  let head = headOf(raw);
  if (!head) return raw;
  // 見出しの中の「※平日は 12時OPEN」（表の下に同じ文があるときだけ）
  const weekday = withoutWeekdayHead(raw, head);
  if (weekday) {
    raw = weekday.raw;
    state.notes.push(...weekday.notes);
  }
  // 題の無い表（飲み物の条件の行だけがある）
  if (!raw.some((token) => norm(token[0]).includes(TABLE_TITLE))) {
    const above = raw.filter((token) => cy(token) < head.y - 6);
    if (above.length !== 1 || norm(above[0][0]) !== '※ワンドリンクオーダー制') return raw;
    raw = [retext([null, head.nameX - 10, above[0][2], head.nameX + 40, above[0][4]], TABLE_TITLE), ...raw];
  }

  // 時間の見出しと最初の列の間に「料金体系」の欄が無く（単位は行の名前の「(30分毎)」）、列の間が広い表: 時間の欄の右の端が分かるように、欄の見出しを補う
  const near = raw.filter((token) => Math.abs(cy(token) - head.y) <= 16 && /^(?:料金|体系|料金体系)$/.test(norm(token[0])));
  const inRowName = raw.filter((token) => norm(token[0]) === '(30分毎)' && Math.abs(cx(token) - head.nameX) < 25);
  if (!near.length && inRowName.length >= 2 && !raw.some((token) => cy(token) > head.y && cx(token) > head.timeX + 20 && token[3] < head.columns[0][1] - 20)) {
    const time = raw.find((token) => /^時間帯?$/.test(norm(token[0])) && Math.abs(cy(token) - head.y) <= 16);
    raw = [...raw, ['料金体系', time[3] + 13, time[2], time[3] + 25, time[4]]];
  }

  // 飲み放題の行の名前の「時間制(室料込み)」（載せないプランの行の名前の欄の中）
  const names = raw.filter((token) => Math.abs(cx(token) - head.nameX) < 25 && cy(token) > head.y + 4).sort((a, b) => cy(a) - cy(b));
  names.forEach((token, i) => {
    const [text, next, third] = [token, names[i + 1], names[i + 2]].map((item) => norm(item?.[0]));
    if (text === '飲み放題' && next === '時間制' && third === '(室料込み)' && cy(names[i + 2]) - cy(token) < 30) {
      raw = replaced(without(raw, [names[i + 1], names[i + 2]]), [[token, moved(retext(token, 'アルコール飲み放題'), cy(names[i + 1]) - cy(token))]]);
    }
  });

  names.forEach((token, i) => {
    if ([token, names[i + 1], names[i + 2]].map((item) => norm(item?.[0])).join() === '飲み放題,フリータイム,(室料込み)' && cy(names[i + 2]) - cy(token) < 30) raw = without(raw, [names[i + 2]]);
  });
  // まふの行の名前の下の「※ドリンクバー」「無料」（まふだけの飲み物の話）
  names.forEach((token, i) => {
    if ([token, names[i + 1], names[i + 2]].map((item) => norm(item?.[0])).join() !== 'まふ,※ドリンクバー,無料' || cy(names[i + 2]) - cy(token) > 45) return;
    raw = without(raw, [names[i + 1], names[i + 2]]);
    state.notes.push('まふ ※ドリンクバー無料');
  });
  // 載せないプランの行の名前のすぐ下の「(1/3のみ未実施)」（その行だけの話）。「昼通常」「夜通常」の下にあるもの、次の行の名前に近いものは外さない。
  // 表のページの文からも外す（readableCopy。数が合うときだけ）
  names.forEach((token, i) => {
    if (!ROW_NOTE.test(norm(token[0])) || !UNLISTED_ROW.test(norm(names[i - 1]?.[0])) || cy(token) - cy(names[i - 1]) > 18) return;
    if (names[i + 1] && cy(names[i + 1]) - cy(token) < 24) return;
    raw = without(raw, [token]);
    state.rowNotes.push(norm(token[0]));
    state.notes.push(`${norm(names[i - 1][0])} ${norm(token[0])}`);
  });
  // ZEROカラ・小中学生コースの行の「通常日0円」「週末及び12月19日~1月11日まで55円」（列ごとの金額の代わりに 2 行の文）。どちらも載せないプランの行の中だけの話。
  // 行の高さが分かるように、上の文は「0円」として最初の列に残す（この行の金額は載せない）
  for (const token of raw.filter((item) => norm(item[0]) === '通常日0円')) {
    const row = names.find((item) => /^(?:ZERO|小中学生)$/.test(norm(item[0])) && Math.abs(cy(item) - cy(token)) < 4);
    const below = raw.find((item) => /^週末及び\d{1,2}月\d{1,2}日~\d{1,2}月\d{1,2}日まで\d{1,3}円$/.test(norm(item[0])) && cy(item) > cy(token) && cy(item) - cy(token) < 16);
    if (!row || !below) continue;
    const x = cx(head.columns[0]);
    raw = replaced(without(raw, [below]), [[token, ['0円', x - 8, token[2], x + 8, token[4]]]]);
    state.notes.push(`${norm(row[0])}: ${norm(token[0])} ${norm(below[0])}`);
  }
  // 題と同じ行の「※オプションオーダー制」: 今までの読み方は題の行ではなく表の注記として読む（EXACT_NOTES）ので、行を分ける
  const title = raw.find((token) => norm(token[0]) === TABLE_TITLE);
  raw = raw.map((token) => (title && norm(token[0]) === '※オプションオーダー制' && Math.abs(cy(token) - cy(title)) < 8 ? moved(token, -12) : token));

  // 表の下・行の間の、決まった文
  const plans = dropLines(raw, (text) => PLAN_NOTES.some((pattern) => pattern.test(text)), head.y + 20);
  state.notes.push(...plans.texts);
  const general = dropLines(plans.raw, (text) => GENERAL_NOTES.some((pattern) => pattern.test(text)), head.y + 20);
  state.notes.push(...general.texts);
  const stay = dropLines(general.raw, (text) => MIN_STAY.test(text), head.y + 20);
  if (stay.texts.length) state.minStay = 60;
  raw = stay.raw;
  if (general.texts.length) raw = [...raw, lineToken(NON_MEMBER, Math.max(...raw.map((token) => token[4])) + 20)];

  // 「1 名様」の段のある表（1 つの行に「30分ごと」と「1人料金」）は splitSolo が 2 つに分ける

  // まふの行の 1 つの列の金額だけが高く描かれている（15 ほど）: その行の高さに戻す
  const amount = (token) => /^(?:\d{1,3}|,?\d{3}円|\d{1,3}円|未実施)$/.test(norm(token[0])) && token[1] > head.left;
  const mafu = raw.filter((token) => norm(token[0]) === 'まふ' && Math.abs(cx(token) - head.nameX) < 25);
  if (mafu.length === 1) {
    const y = cy(mafu[0]);
    const same = raw.filter((token) => amount(token) && Math.abs(cy(token) - y) < 3);
    const high = raw.filter((token) => amount(token) && y - cy(token) > 13 && y - cy(token) < 18);
    const columnOf = (token) => head.columns.findIndex((column) => Math.abs(cx(column) - cx(token)) < 30);
    if (high.length && new Set(high.map(columnOf)).size === 1 && !same.some((token) => columnOf(token) === columnOf(high[0]))
      && new Set([...same, ...high].map(columnOf)).size === head.columns.length) {
      // 下げた金額のすぐ下の「(成人の日は未実施)」（まふのその列だけの話）は外して notes に残す
      const below = raw.filter((token) => columnOf(token) === columnOf(high[0]) && cy(token) > y - 4 && cy(token) < y + 24 && !amount(token)).sort((a, b) => cy(a) - cy(b));
      const text = below.map((token) => norm(token[0])).join('');
      if (below.length && text !== '(成人の日は未実施)') return raw;
      if (below.length) state.notes.push(`まふ ${text}`);
      raw = replaced(without(raw, below), high.map((token) => [token, moved(token, y - cy(token))]));
    }
  }

  head = headOf(raw);
  const night = slotClocks(raw, head, '夜');
  if (!night) return raw;
  // 夜通常の終わりは 1 つなのに、ほかの夜の行には「翌」の終わりが続けて 2 つある: 終わりの文字が 1 つ欠けたかもしれないので読まない
  if (night.ends.length === 1 && doubleEnds(raw, head)) state.unreadable = true;
  // 夜の終わりが 2 つ: 早いほうまで読み、遅いほうまでの間は "?"。印は「無し」「(平日)(土日祝)」「日~木 金・土」だけ
  if (night.ends.length === 2) {
    const parts = night.ends.map((token) => /^(翌\d{1,2}:\d{2})(?:\((平日|土日祝)\))?$/.exec(norm(token[0])));
    const marks = night.ends.map((token) => raw.filter((item) => item !== token && Math.abs(cy(item) - cy(token)) < 4 && item[3] <= token[1] + 2 && cx(item) > head.nameX + 25));
    const tags = marks.map((list, i) => list.map((item) => norm(item[0])).join('') + (parts[i]?.[2] ?? ''));
    const [soon, late] = parts.map((part) => (part ? minutes(part[1]) : null));
    if (soon !== null && late !== null && soon < late && ['|', '平日|土日祝', '日~木|金・土'].includes(tags.join('|'))) {
      raw = replaced(without(raw, [night.ends[1], ...marks.flat()]), [[night.ends[0], retext(night.ends[0], parts[0][1])]]);
      state.blanks.push({ from: soon, to: late, tag: tags.join('|') });
    }
  }
  return raw;
}

// 1 つの行に「30分ごと」と「1人料金」の 2 段の金額がある表を、2 名様以上の表と 1 名様の表に分ける。[表, 1 名様の表] か null
function splitSolo(raw) {
  const head = headOf(raw);
  const marks = raw.filter((token) => norm(token[0]) === '1人料金');
  const title = raw.filter((token) => norm(token[0]) === TABLE_TITLE);
  if (!head || !marks.length || title.length !== 1) return null;
  const inColumns = (token) => token[1] > head.left;
  const second = (mark) => raw.filter((token) => inColumns(token) && Math.abs(cy(token) - cy(mark)) < 5);
  // 昼通常・夜通常の行に 1 つずつ段があり、どの段にも列の数だけ金額があること
  const units = raw.filter((token) => /^30分/.test(norm(token[0])) && cx(token) < head.left);
  const pairs = [];
  for (const group of ['昼', '夜']) {
    const clocks = slotClocks(raw, head, group);
    if (!clocks || clocks.ends.length !== 1) return null;
    const inside = (token) => cy(token) >= cy(clocks.start) - 3 && cy(token) <= cy(clocks.ends[0]) + 3;
    const [mark, unit] = [marks.filter(inside), units.filter(inside)];
    if (mark.length !== 1 || unit.length !== 1) return null;
    const solo = second(mark[0]);
    const base = raw.filter((token) => inside(token) && inColumns(token) && !solo.includes(token));
    if ([solo, base].some((list) => list.length !== head.columns.length || list.some((token) => !/^\d{1,3}円$/.test(norm(token[0]))))) return null;
    pairs.push({ solo, base });
  }
  // ほかの行（載せないプラン）の段も、列ごとに 1 つの金額か「未実施」だけのときに限り外す。ほかの文字があれば分けない（読まない）
  const columnOf = (token) => head.columns.reduce((best, column, i) => (Math.abs(cx(column) - cx(token)) < Math.abs(cx(head.columns[best]) - cx(token)) ? i : best), 0);
  const priced = (mark) => {
    const cells = head.columns.map(() => '');
    for (const token of second(mark).sort((a, b) => a[1] - b[1])) cells[columnOf(token)] += norm(token[0]);
    return cells.every((text) => /^(?:\d{1,3}(?:,\d{3})?円|未実施|実施なし)?$/.test(text));
  };
  if (!marks.every(priced)) return null;
  const seconds = [...marks, ...marks.flatMap(second)];
  const group = without(raw, seconds);
  const keep = new Set(pairs.flatMap(({ solo }) => solo));
  const lift = pairs.flatMap(({ solo, base }) => solo.map((token) => [token, moved(token, cy(base[0]) - cy(token))]));
  const solo = replaced(without(raw, [...seconds.filter((token) => !keep.has(token)), ...pairs.flatMap(({ base }) => base)]), lift);
  const [name] = title;
  return [group, [['1人カラオケ', name[3] + 5, name[2], name[3] + 60, name[4]], ...solo]];
}

// 暦の下の 2 つ目の曜日の見出しの行（行間の狭い暦で、最後の週の見出しの行に混ざる）を外す
function withoutLowerWeek(raw) {
  const title = raw.find((token) => norm(token[0]) === TITLE);
  if (!title) return raw;
  const weeks = linesOf(raw).filter((line) => line.y > cy(title) && line.text === norm(WEEK));
  const dates = raw.filter((token) => /^\d{1,2}\/\d{1,2}$/.test(norm(token[0])));
  if (weeks.length !== 2 || !dates.length || dates.some((token) => cy(token) > weeks[1].y)) return raw;
  return without(raw, weeks[1].tokens);
}

// 表の題（と飲み物の条件）の行が前のページの下に描かれている: 題の無い次のページの上に移す
function moveTitles(tables) {
  const out = tables.map((raw) => raw ?? []);
  for (let i = 0; i + 1 < out.length; i += 1) {
    const [head, next] = [headOf(out[i]), headOf(out[i + 1])];
    const titles = out[i].filter((token) => norm(token[0]) === TABLE_TITLE);
    if (!head || !next || titles.length !== 2 || out[i + 1].some((token) => norm(token[0]).includes(TABLE_TITLE) || cy(token) < next.y - 6)) continue;
    const low = titles.sort((a, b) => cy(a) - cy(b))[1];
    const line = out[i].filter((token) => cy(token) > cy(low) - 6);
    const footer = out[i].filter((token) => norm(token[0]).startsWith('※表記は全て税込'));
    if (!footer.length || cy(low) < cy(footer[0]) || line.some((token) => ![TABLE_TITLE, '※ワンドリンクオーダー制'].includes(norm(token[0])))) continue;
    out[i] = without(out[i], line);
    out[i + 1] = [...line.map((token) => moved(token, next.y - 21 - cy(low))), ...out[i + 1]];
  }
  return out;
}

// 表の下の決まった 2 文だけが次のページにあふれている: その表の下に戻す（ページの文が 2 文と完全に一致するときだけ）
function joinFooter(shop, tables) {
  const pages = shop.pages ?? [];
  const at = pages.flatMap((page, i) => (page.table ? [i + 1] : []));
  if (at.length !== tables.length) return tables;
  return tables.map((raw, i) => {
    if (raw.some((token) => norm(token[0]).startsWith('※表記は'))) return raw;
    const next = shop.notices.find((notice) => notice.page === at[i] + 1 && !notice.table);
    if (!next || pages[at[i]]?.images || norm(next.text).replace(/。/g, '') !== PER_PERSON + NON_MEMBER) return raw;
    const y = Math.max(...raw.map((token) => token[4])) + 15;
    return [...raw, [PER_PERSON, 113, y, 400, y + 8], [NON_MEMBER, 113, y + 20, 400, y + 28]];
  });
}

// 今までの読み方が確かめない所（表の題と見出しの行の間、同じページにある暦の中）に、知らない文字があるか。あれば読まない
function unknownInFrame(raw) {
  const head = headOf(raw);
  const title = raw.filter((token) => norm(token[0]).includes(TABLE_TITLE)).sort((a, b) => cy(b) - cy(a)).find((token) => head && cy(token) < head.y);
  if (!title) return false;
  if (raw.some((token) => cy(token) > cy(title) + 6 && cy(token) < head.y - 4 && !/^(?:料金|体系|料金体系|時間|時間帯)$/.test(norm(token[0])))) return true;
  if (!raw.some((token) => norm(token[0]) === TITLE)) return false;
  return linesOf(raw.filter((token) => cy(token) < cy(title) - 6)).some((line) => !line.text.startsWith('※')
    && line.tokens.some((token) => !/^(?:特別料金表カレンダー|会員|(?:複数名|1名)料金|[日月火水木金土]|\d{1,2}\/\d{1,2}|[A-H]|通常|週末|平日)$/.test(norm(token[0]))));
}

// 列の分かれた 2 ページで、夜の終わりだけが違う（「A 翌3:00」と「B〜D 翌5:00」）: 早いほうに揃え、読んだ後に列ごとの終わりに戻す
function alignEnds(tables, state) {
  const read = tables.map((raw) => ({ raw, head: headOf(raw) })).map(({ raw, head }) => ({ raw, head, night: head && slotClocks(raw, head, '夜') }));
  if (read.length !== 2 || read.some(({ night, raw }) => night?.ends.length !== 1 || raw.some((token) => /1人カラオケ|1名様|お一人様料金|お1人様/.test(norm(token[0]))))) return tables;
  const labels = read.map(({ head }) => head.columns.map((token) => norm(token[0])));
  const ends = read.map(({ night }) => norm(night.ends[0][0]));
  if (ends[0] === ends[1] || ends.some((end) => !NEXT_CLOCK.test(end)) || labels[0].some((label) => labels[1].includes(label))) return tables;
  const soon = ends.reduce((a, b) => (minutes(a) < minutes(b) ? a : b));
  return read.map(({ raw, night }, i) => {
    if (ends[i] === soon) return raw;
    for (const label of labels[i]) state.ends.set(label, { from: minutes(soon), to: minutes(ends[i]) });
    return replaced(raw, [[night.ends[0], retext(night.ends[0], soon)]]);
  });
}

// ---- 読んだ後の表 ----

const ALL_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun', 'hol'];

// 夜の帯の早い終わり from から遅い終わり to（分）までの "?" の時間帯を足す。最後の時間帯が from で終わっていなければ null
export function unknownAfter(table, { from, to }) {
  const plan = table.plans.at(-1);
  if (plan?.band !== table.bands.length - 1 || minutes(table.bands.at(-1).to) !== from || to <= from) return null;
  return {
    ...table,
    bands: [...table.bands, { from: clockOf(from), to: clockOf(to) }],
    plans: [...table.plans, { ...plan, band: table.bands.length, rows: plan.rows.slice(0, 1).map((row) => ({ ...row, label: '全日', days: [...ALL_DAYS], prices: row.prices.map(() => '?') })) }],
  };
}

// 最後の時間帯を to まで延ばす（列ごとの終わりに戻す）
function longerBand(table, { from, to }) {
  const last = table.bands.at(-1);
  if (minutes(last.to) !== from) return null;
  return { ...table, bands: [...table.bands.slice(0, -1), { ...last, to: clockOf(to) }] };
}

// 18 時までは day、18 時からは night の表
function mixedTable(day, night) {
  if (!day || !night || JSON.stringify(day.bands) !== JSON.stringify(night.bands) || day.bands.some((band) => band.from < '18:00' && band.to > '18:00')) return null;
  return { ...night, plans: night.plans.map((plan, i) => (night.bands[plan.band].to <= '18:00' ? day.plans[i] : plan)) };
}

// 期間のうち days の日だけを "?" にする
function exceptDays(periods, days) {
  return days.reduce((list, day) => list.flatMap((period) => {
    if (!Number.isInteger(period.table) || day < period.from || day > period.to) return [period];
    return [
      ...(period.from < day ? [{ ...period, to: addDays(day, -1) }] : []),
      { from: day, to: day, table: '?', label: '営業時間が公式の文から決まらない日', reason: 'period_unknown' },
      ...(day < period.to ? [{ ...period, from: addDays(day, 1) }] : []),
    ];
  }), periods);
}

// 暦の期間（first〜last）の中の「1/1」の日。1 つに決まらなければ null
function dayInCalendar(text, first, last) {
  const [month, day] = text.split('/').map((part) => part.padStart(2, '0'));
  const found = [...new Set([first.slice(0, 4), last.slice(0, 4)])].map((year) => `${year}-${month}-${day}`).filter((date) => first <= date && date <= last);
  return found.length === 1 ? found[0] : null;
}

// 書き直した写しから読んだ行に、決まらない時間・列ごとの終わり・昼と夜でパターンの違う日を入れる。できなければ null
export function finishRow(row, state) {
  const last = (table) => minutes(table.bands.at(-1).to);
  const first = (table) => minutes(table.bands[0].from);
  // 外した営業時間の文が、表の時間帯（列ごとの終わりに戻した後。"?" の帯を足す前）より狭くないこと
  const open = (table) => state.within.every(([from, to]) => first(table) >= from && last(table) <= to) && state.closes.every((close) => last(table) <= close);
  // 営業時間の文が除く日
  const calendar = row.schedule.regular.periods.filter((period) => period.to !== null);
  const days = state.except.map(({ from, to, day }) => {
    const [start, end, date] = [from, to, day].map((text) => dayInCalendar(text, calendar[0].from, calendar.at(-1).to));
    return start && end && date && start <= date && date <= end ? date : null;
  });
  if (days.includes(null)) return null;
  const ofLabel = new Map();
  for (const period of row.schedule.regular.periods) {
    const label = /^(?:パターン)?([A-Z]|通常)$/.exec(period.label ?? '')?.[1];
    if (label && Number.isInteger(period.table)) ofLabel.set(label, period.table);
  }
  const tables = [];
  const keep = (table) => {
    if (!table) return null;
    const text = JSON.stringify(table);
    const at = tables.findIndex((item) => JSON.stringify(item) === text);
    return at >= 0 ? at : tables.push(table) - 1;
  };
  const done = (table) => state.blanks.reduce((item, blank) => item && unknownAfter(item, blank), table);
  for (const schedule of Object.values(row.schedule)) {
    schedule.periods = exceptDays(schedule.periods, days);
    for (const period of schedule.periods) {
      const mixed = [...state.mixed].find(([, letter]) => period.label === `パターン${letter}（公式の料金表に無い）`);
      let table = Number.isInteger(period.table) ? row.tables[period.table] : null;
      if (mixed) {
        const [day, night] = mixed[0];
        if (schedule !== row.schedule.regular || !ofLabel.has(day) || !ofLabel.has(night)) return null;
        table = mixedTable(row.tables[ofLabel.get(day)], row.tables[ofLabel.get(night)]);
        if (!table) return null;
        period.label = `パターン${night}（18時まではパターン${day}）`;
        delete period.reason;
      }
      if (!table) continue;
      const end = state.ends.get(/^パターン([A-Z])$/.exec(period.label ?? '')?.[1]);
      if (end) table = longerBand(table, end);
      const at = keep(table && open(table) ? done(table) : null);
      if (at === null) return null;
      period.table = at;
    }
  }
  if (!tables.length) return null;
  const out = { ...row, tables };
  if (state.minStay) out.min_stay = Math.max(row.min_stay ?? 0, state.minStay);
  return out;
}

// 表から外した行の名前の下の文を、表のページの文からも外す。ページの文にある数が外した数と違えば、そのまま残す（その日が "?" になる）
function withoutRowNotes(notices, texts) {
  return [...new Set(texts)].reduce((list, text) => {
    const pieces = list.map((notice) => (notice?.table ? notice.text.normalize('NFKC').split(text) : [notice]));
    if (pieces.reduce((sum, parts) => sum + parts.length - 1, 0) !== texts.filter((item) => item === text).length) return list;
    return list.map((notice, i) => (pieces[i].length > 1 ? { ...notice, text: pieces[i].join(' ') } : notice));
  }, notices);
}

// 読める形に直した写し。{ shop, state, calendar } か null（どの形でもない）。calendar は、写しの暦の告知（最初のもの）の直す前の告知
export function readableCopy(shop) {
  const state = { notes: [], blanks: [], within: [], closes: [], ends: new Map(), mixed: new Map(), minStay: 0, except: [], rowNotes: [], unreadable: false };
  let tables = joinFooter(shop, moveTitles((shop.tables ?? []).filter((raw) => raw?.length)));
  const solo = tables.length === 1 ? splitSolo(tables[0]) : null;
  if (solo) tables = solo;
  const blanks = [];
  tables = tables.map((raw) => {
    const own = { ...state, blanks: [] };
    const next = withoutLowerWeek(tableTokens(raw, own));
    blanks.push(JSON.stringify(own.blanks));
    state.minStay = Math.max(state.minStay, own.minStay);
    state.unreadable ||= own.unreadable;
    state.blanks = own.blanks;
    return next;
  });
  // 表が 2 つ以上あるときは、決まらない時間がどの表でも同じこと
  if (new Set(blanks).size > 1 || state.unreadable) return null;
  if (tables.some(unknownInFrame)) return null;
  tables = alignEnds(tables, state);
  state.tableLines = new Set(tables.flatMap((raw) => linesOf(raw)).map((line) => line.text.replace(/^※/, '').replace(/。$/, '')));
  const official = (shop.notices ?? []).map((notice) => (!notice?.text || notice.table ? [notice] : calendarText(notice, state)));
  if (state.unreadable) return null;
  const notices = official.flat();
  // 表の下の「※平日は…、週末・年末等は…の営業となります」は表の読み方が閉店の帯にする。同じページの文の並びからは外す（「年末」の日付の無い告知と読まれる）
  const closing = [...state.tableLines].some((line) => CLOSE_NOTE.test(line));
  const read = closing ? notices.map((notice) => (notice?.table ? { ...notice, text: notice.text.normalize('NFKC').replace(/※平日は[^※。]*?週末・年末等は[^※。]*?の営業となります/g, (part) => (state.tableLines.has(norm(part).slice(1)) ? ' ' : part)) } : notice)) : notices;
  const copy = { ...shop, tables, notices: withoutRowNotes(read, state.rowNotes) };
  if (JSON.stringify(tables) === JSON.stringify((shop.tables ?? []).filter((raw) => raw?.length)) && JSON.stringify(notices) === JSON.stringify(shop.notices ?? [])) return null;
  const at = copy.notices.findIndex((notice) => String(notice?.text ?? '').includes(TITLE));
  const from = official.flatMap((list, i) => list.map(() => i));
  return { shop: copy, state: { ...state, notes: [...new Set(state.notes)] }, calendar: at < 0 ? null : shop.notices[from[at]] };
}
