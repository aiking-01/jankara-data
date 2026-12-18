// まねきねこの v3 変換（schema/v3/SPEC.md、scripts/v3/README.md）。
// source/maneki_prices.json（店ページの告知と、PDF の文字・座標・ページの量）から build/v3/maneki.jsonl を作る。通信しない。
//
// 店の読み方は 3 通り:
//   1. 古い形の料金表（会員・一般の欄と曜日の見出し）: v2 の scripts/web/maneki.js の convertManeki を、告知を外して呼ぶ（読むだけ。v2 は変えない）。
//      告知は v3 で読み直し、期間を "?" にするか、店を unknown にする。
//   2. 新しい形「特別料金表カレンダー」＋「パターンごと料金」: カレンダーの日付→パターンを periods に、パターンの表を tables にする。
//      パターンの表は PDF の文字の座標で読む。カレンダーは、座標が残っているページ（料金表と同じページ）では座標で、
//      ほかは文字の並び（update_maneki_prices.py は料金表でないページの座標を残さない）で、週ごとの日付と見出しの数が合うときだけ読む。
//   3. 読めない店は {"status":"unknown","reason":…,"detail":…}。画像のページがある店は、画像の中に料金表があるかもしれないので unknown
//      （SPEC 8 章に image_only の理由コードは無いので、reason は unreadable、detail は image_only）。
//
// 載せるのは 30 分の単位料金（古い形は v2 と同じ帯、新しい形は「昼 通常」「夜 通常」）だけ。朝うた・フリータイム・パック・ZEROカラ・
// 小中学生コース・まふは載せない（v2 と同じ。最終受付やコースの決まりが表から読めないため）。
// 1ドリンク制は order_requirements（最低額は表の題の「N円以上」の min_yen か、common の order_min_yen の 451 円）と drink_bar: false。
// 飲み物の条件が読めない店は drink_bar: "?" と code unknown（jankara/docs/report/07-drink-display.md §5）。一律価格は fees。
//
// 出力は元データ（店の記録と、その店を読んだ日 checked_at・PDF の日付・店ページの掲載日）だけで決まり、変換する日（today）に
// 依らない（同じ元データなら毎日の本体がバイト単位で同じ。SPEC 5.8「変換した日」）。年の無い日付・終わった告知・画像が載ってからの
// 日数は、変換する日ではなく店を読んだ日（readDay）を基準にする。読んだ日に終わっていなかった告知の期間は、変換する日が過ぎても
// 捨てない（過去の期間は先の日の金額を変えない）。today を使うのは、店に checked_at も元データの updated_at も無いときの
// 「読んだ日」の代わりと、--report の数え上げ（pricedOn。本体には入らない）だけ。
//
// 使い方: node scripts/v3/maneki.mjs [--today YYYY-MM-DD] [--out build/v3/maneki.jsonl] [--report YYYY-MM-DD,…]

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commonLooks, convertManeki, EXTRACT_VERSION } from '../web/maneki.js';
import { parseDays } from '../web/bigecho.js';
import { implausiblePrice } from '../plausible.mjs';
import { loadCautions } from './common.mjs';
import {
  addCautionPeriods, addDays, cautionWordsOf, dateAttrs, dayNumber, dedupeTables, fromDayNumber, isDate, jstDate, mergePeriods, parseLastEntry, parseWindow, periodsFromDays,
  pickRows, presentCustomers, rowsFromV2, unknownOrder, validateRow, WEEK, writeLines,
} from './lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NAME = 'maneki';

const ONE_DRINK = { code: 'one_drink', text: '1ドリンク別（ワンドリンクの注文が必要）' };
const MAX_SLOT_PRICE = 1999; // v2 の plausible.mjs と同じ（30 分の料金は 0〜1999 円）
const VISUAL_AREA = 0.15; // v2 の maneki.js と同じ
const TEXT_LIMIT = 300; // notices の text に残す長さ（表示用）

const norm = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '');
const centerX = (token) => (token.left + token.right) / 2;
const centerY = (token) => (token.top + token.bottom) / 2;
const clip = (text) => (text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT - 1)}…` : text);
const shown = (text) => clip(String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim());

const unknown = (id, reason, detail, extra = {}) => ({
  id, status: 'unknown', reason, ...(detail ? { detail: String(detail).slice(0, 200) } : {}), ...extra,
});

// ---- PDF の文字 ----

// 上から別の文字を貼って直した PDF がある。下に隠れた文字を捨てる。隠れているのが数字なら、どちらが正しいか分からないので null（v2 の readTokens と同じ）
export function visibleTokens(raw) {
  const tokens = (raw ?? []).map(([text, left, top, right, bottom]) => ({ text: norm(text), left, top, right, bottom }))
    .filter((token) => token.text);
  const covers = (above, below) => {
    const width = Math.min(above.right, below.right) - Math.max(above.left, below.left);
    const height = Math.min(above.bottom, below.bottom) - Math.max(above.top, below.top);
    return width > 0.5 * Math.min(above.right - above.left, below.right - below.left)
      && height > 0.5 * Math.min(above.bottom - above.top, below.bottom - below.top);
  };
  const visible = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const cover = tokens.slice(i + 1).find((later) => covers(later, tokens[i]));
    if (!cover) visible.push(tokens[i]);
    else if (/\d/.test(tokens[i].text) && cover.text !== '未実施') return null;
  }
  return visible;
}

// 「1」「,155円」のように切れた金額をつなぐ
function joinAmounts(tokens) {
  const sorted = [...tokens].sort((a, b) => a.left - b.left);
  const joined = [];
  for (const token of sorted) {
    const before = joined.findLast((other) => /^\d[\d,]*$/.test(other.text)
      && Math.abs(centerY(other) - centerY(token)) < 6 && token.left - other.right > -2 && token.left - other.right < 4);
    if (before && /^,\d[\d,]*円?$/.test(token.text)) {
      before.text += token.text;
      before.right = token.right;
      before.top = Math.min(before.top, token.top);
      before.bottom = Math.max(before.bottom, token.bottom);
    } else joined.push({ ...token });
  }
  return joined.sort((a, b) => a.top - b.top || a.left - b.left);
}

const AMOUNT = /^(\d{1,3}(?:,\d{3})+|\d{1,5})円?$/;
const NOT_OFFERED = /^(?:未実施|実施なし|実施無し?)$/;
const CLOCK = /^翌?\d{1,2}:\d{2}$/;
const PATTERN_HEAD = /^(?:通常|[A-H])$/;
// 30 分の通常料金の行の名前（昼・夜）。「(30分毎)」「30分毎」付きは単位の言い方が名前に入ったもの（段階 A）
const SLOT_ROW = /^(昼|夜)通常(?:\(30分毎\)|30分毎)?$/;

// 同じ高さの文字を行にまとめる（上から、行の中は左から）
function linesOf(tokens, gap = 5) {
  const sorted = [...tokens].sort((a, b) => centerY(a) - centerY(b));
  const lines = [];
  for (const token of sorted) {
    const last = lines.at(-1);
    if (last && centerY(token) - last.y <= gap) last.tokens.push(token);
    else lines.push({ y: centerY(token), tokens: [token] });
  }
  for (const line of lines) line.tokens.sort((a, b) => a.left - b.left);
  return lines;
}

// ---- パターンごと料金の表 ----

// 表の外の注記。決まった文（flag を立てる）と、載せないプランだけの話（無視する）。ほかの注記がある表は読まない（notice_unclear）
const STANDARD_NOTES = [
  [/^※表記は全て税込かつ、?(?:お一人様|1名様)あたりの(?:室料)?価格です。?$/, 'perPerson'],
  [/^※非会員の方、?お一人様の場合料金が異なる場合がございます。?$/, 'nonMemberSolo'],
  [/^※非会員の方、?1名様でのご利用の場合は、?料金が異なる場合がございます。?$/, 'nonMemberSolo'],
  [/^※非会員の方、?お一人様の場合料金が異なります。?$/, 'nonMemberSolo'],
  [/^※非会員の(?:場合|方の場合)、?料金が異なる場合がございます。?$/, 'nonMember'],
  [/^※各種学生コースに付きましては店舗にお問合せ下さい。?$/, null],
  [/^※混雑状況によってフリータイムがご利用頂けない場合がございます。?$/, null],
  // 1 名様は表と違う料金（金額は書いていない）。1 名様を "?" にする
  [/^※一人カラオケ料金は別途発生致します。?詳しくは店舗まで。?$/, 'soloDiffers'],
];
// 言い換えの注記（段階 A）。文言の完全一致（NFKC・空白消しのあと。文末の「。」は付いても付かなくてもよい。部分一致・正規表現は使わない）。
// 値は立てる印の並び。通すのは、30 分の会員料金の読み・時間帯・パターンの日を変えない文だけ（理由は各行）。
// 期間・値上げ・特別料金・曜日で料金が変わる意味の語を含む文は入れない（含まれる文は classifyNote が null を返し、表は notice_unclear）
const EXACT_NOTES = new Map([
  // 「※非会員の方、お一人様の場合料金が異なる場合がございます」（STANDARD_NOTES）の見出し「※非会員の方」が 2 回重なっただけ。一般・1 名様は "?"
  ['※非会員の方※非会員の方、お一人様の場合料金が異なる場合がございます', ['nonMemberSolo']],
  // 「非会員の方の場合」の言い方違い（STANDARD_NOTES の「非会員の方の場合、料金が異なる場合がございます」と同じ意味）。一般は常に "?"
  ['※非会員の方の場合、料金が異なります', ['nonMember']],
  // 1 名様は別料金と書くだけで金額は無い。1 名様を "?" にする（表の会員の金額は 2 名様以上の話として読む）
  ['※お一人様の場合料金が異なる場合がございます', ['soloDiffers']],
  // 「表記は全て税込かつ 1 人あたり」の「2 名様以上のご利用で」付き。表は 2 名様以上の料金なので 1 名様は "?"（soloDiffers）
  ['※表記は全て税込かつ、2名様以上のご利用でお一人様あたりの室料価格です', ['perPerson', 'soloDiffers']],
  // ご利用の制限（時間・組数）の断り書き。30 分の単価は変わらない（OLD_KNOWN_NOTES の古い形の同じ種類の文と同じ扱い）
  ['※混雑時には、ご利用を制限させて頂く場合がございます', []],
  // 先着の組数制限はパック・フリータイムの話だけ（載せないプラン）。30 分の単価に触れない
  ['※パック・フリータイムは全日程で先着組数制限がございます', []],
  // 朝うた（載せないプラン。30 分の帯の前）の受付の締め切りだけの話
  ['※朝うたの受付時間は11:59締め切りです', []],
]);
// 通さないと決めた文（2026-12-10）: 「※土曜日・C料金のまふは変更になる場合がございます。ご了承ください。」（水戸南口店）。
// 主語は「まふ」（載せないプラン）だが、曜日と料金の区分で変わると言う文なので、「曜日で変わる意味の文は通さない」の決まりに従う
// 載せないプランの名前。注記がこれだけの話なら、30 分の通常料金には関わらない
const SKIPPED_PLAN = /ZEROカラ|ZERO|小中学生|中学生|フリータイム|フリー|FT|パック|ック|\d時間P|まふ|朝うた/;
// 載せないプランの名前が 2 つの行に切れたときの後ろ半分（「フリー｜タイム」「ZERO｜カラ」「3時間｜パック」）
const SKIPPED_FRAGMENT = /^(?:タイム|カラ|\d時間)$/;
// 1 回の利用ごとの料金の欄（フリータイム・パック）。30 分の料金の行ではない
const PER_VISIT_UNIT = /^(?:1回利用|1回|利用|ごと|1回利用ごと)$/;
// 時間帯の欄の「(週末5:00)」「(翌4:00)」: 閉店が遅い日の終わりの時刻。帯の終わり以後なら、帯の中の金額は変わらない
const LATER_CELL = /^\((?:週末|土日祝?|金・?土(?:・?祝前日?)?)?(翌)?(\d{1,2}):(\d{2})\)$/;
// 30 分の通常料金・営業・閉店・パターンの日に関わる語。載せないプランの話でもこれがあれば読まない
const TOUCHES_SLOT = /通常|閉店|営業|開店|OPEN|CLOSE|最終|受付|[A-H]料金|料金日|[A-H]期間|全て|全日|一律|追加|\+/;

// 閉店が遅い日の話だけの注記（「※金・土のまふは翌5時まで営業」「※週末、26日以降は翌5時まで営業中です。(夜フリータイムは翌4時まで)」）。
// 書かれた時刻がどれも 30 分の帯の終わり（latestEnd。分）以後なら、帯の中の金額は変わらない。時刻の無い文・金額や受付・
// 休み・「除く」などの語がある文・決まった語のほかが残る文は読まない
const FREE_NOTE = /\((?:夜|深夜|昼)?(?:フリータイム|FT)は[^()]*\)/g;
const LATER_FILLER = /週末|平日|祝前日|祝前|祝日|祝|曜日|[月火水木金土日]曜?|[A-H](?:料金日?|期間中?)?|期間中?|以降|から|及び|および|翌朝|翌|まで|営業時間(?:が|は)?|営業中です|営業中|営業(?:となります|致します|いたします)|営業|閉店(?:は|となります|です)?|となります|です|まふ|[はの、・,~〜]/g;
export function laterCloseOnly(text, { firstStart, latestEnd }) {
  const clean = String(text ?? '').replace(FREE_NOTE, '').replace(/^※/, '').replace(/[。.]+$/, '');
  if (/円|料金|室料|価格|除く|除き|休|OPEN|CLOSE|開店|開始|受付|最終|変更|異な|短縮|時短|のみ|限定|未実施|\+/.test(clean)) return false;
  if (!/営業|閉店|まで/.test(clean)) return false;
  const times = [...clean.matchAll(/(翌朝?)?(\d{1,2})(?::(\d{2})|時(?!間))/g)];
  if (!times.length) return false;
  // 開店・始まりの時刻（「※土日は10時から営業」「10:00より」「9時~」）の文は、閉店が遅い日の文ではない（MK-03）
  if (times.some((match) => /^(?:から|より|[~〜]|開店|OPEN)/.test(clean.slice(match.index + match[0].length)))) return false;
  for (const match of times) {
    let value = Number(match[2]) * 60 + Number(match[3] ?? 0);
    if (match[1] || value < firstStart) value += 1440;
    if (value < latestEnd) return false;
  }
  const rest = clean
    .replace(/(?:20\d{2}年)?\d{1,2}月\d{1,2}日(?:\([^()]{0,4}\))?|(?<![\d:])\d{1,2}\/\d{1,2}(?:\([^()]{0,4}\))?|(?<![\d:])\d{1,2}日/g, '')
    .replace(/(翌朝?)?\d{1,2}(?::\d{2}|時(?!間))/g, '')
    .replace(LATER_FILLER, '');
  return rest === '';
}

function classifyNote(text, bands = null) {
  for (const [pattern, flag] of STANDARD_NOTES) if (pattern.test(text)) return { flag };
  const exact = EXACT_NOTES.get(text.replace(/。$/, ''));
  if (exact) return { flag: null, flags: exact };
  if (SKIPPED_PLAN.test(text) && !TOUCHES_SLOT.test(text.replace(/フリータイム|フリー/g, ''))) return { flag: null };
  if (bands && laterCloseOnly(text, bands)) return { flag: null };
  return null;
}

// 1 ページのパターンごと料金の表を読む。{ title, columns, rows, flags, requirement, minStay } か { reason, detail }。
// rows は載せる 30 分の行（group: 昼・夜）だけ。cells は columns の順で、整数・null（未実施）・"?"（欄に金額が無い）
export function readPatternTable(raw) {
  const visible = visibleTokens(raw);
  if (!visible) return { reason: 'unreadable', detail: 'covered-number' };
  const tokens = joinAmounts(visible);
  const title = tokens.find((token) => token.text.includes('パターンごと料金'));
  const head = tokens.filter((token) => token.text === 'コース名');
  if (!title || head.length !== 1) return { reason: 'unreadable', detail: 'pattern-header' };
  // ルームチャージ（1 部屋の料金）の表は、1 人あたりの金額にできない
  if (tokens.some((token) => token.text.includes('ルームチャージ'))) return { reason: 'unreadable', detail: 'pattern-room-charge' };
  const headerY = centerY(head[0]);
  // 見出しは 1 行か、「料金」「体系」が 2 段に分かれている
  const onHeaderAll = tokens.filter((token) => Math.abs(centerY(token) - headerY) <= 12
    || (/^(?:料金|体系)$/.test(token.text) && Math.abs(centerY(token) - headerY) <= 16));
  const timeHead = onHeaderAll.find((token) => /^時間帯?$/.test(token.text));
  if (!timeHead || timeHead.left <= head[0].right) return { reason: 'unreadable', detail: 'pattern-header' };
  const priceHead = onHeaderAll.find((token) => /^料金(?:体系)?$|^体系$/.test(token.text) && token.left > timeHead.right);
  const heads = onHeaderAll.filter((token) => PATTERN_HEAD.test(token.text) && token.left > (priceHead ?? timeHead).right)
    .sort((a, b) => a.left - b.left);
  const labels = heads.map((token) => token.text);
  if (!heads.length || new Set(labels).size !== labels.length) return { reason: 'unreadable', detail: 'pattern-columns' };
  const centers = heads.map(centerX);
  const spacing = centers.length > 1 ? Math.min(...centers.slice(1).map((x, i) => x - centers[i])) : 80;
  const colLeft = centers[0] - spacing / 2;
  const colRight = centers.at(-1) + spacing / 2;
  const unitLeft = priceHead ? Math.min(priceHead.left, ...onHeaderAll.filter((t) => /^(?:料金|体系)$/.test(t.text)).map((t) => t.left)) - 8 : colLeft;
  const timeLeft = timeHead.left - 8;
  // 見出しの行の下半分に紛れた時刻（第 1 行の朝うたの開始時刻が、見出しの行より少しだけ上にずれて描かれる）は、見出しの語ではなく
  // 第 1 行の時間の欄の文字として読む。通すのは、時間帯の欄（列の金額より左・料金体系の欄より左）にあり、見出しの行の中心より 4 より下で、
  // 下で確かめる形のとき（その時刻が載せないプランの行（朝うたなど）の 2 つの時刻の最初のもの）だけ。
  // 昼通常・夜通常の行の時刻なら、帯の始まりが変わるので通さない
  const strayClocks = onHeaderAll.filter((token) => CLOCK.test(token.text) && centerY(token) - headerY > 4
    && centerX(token) >= timeLeft && centerX(token) < unitLeft && token.right < colLeft);
  const onHeader = onHeaderAll.filter((token) => !strayClocks.includes(token));
  // ほかに見出しの行の語が無いこと（「※平日は」など、列の意味が変わる見出しは読まない）
  const headerWords = new Set(['コース名', '時間帯', '時間', '料金体系', '料金', '体系', ...labels]);
  if (onHeader.some((token) => !headerWords.has(token.text) && centerY(token) - headerY > -4)) {
    return { reason: 'unreadable', detail: 'pattern-header-extra' };
  }
  const headerBottom = Math.max(...onHeader.map((token) => token.bottom));
  const footer = tokens.filter((token) => token.text.startsWith('※表記は全て税込') && token.top > headerBottom);
  const bottom = footer.length ? Math.min(...footer.map((token) => token.top)) : Infinity;
  const body = tokens.filter((token) => token.top > headerBottom - 1 && token.bottom < bottom + 1);

  // 金額の行: 列の中の金額と「未実施」を高さでまとめる
  const isCell = (token) => AMOUNT.test(token.text) || NOT_OFFERED.test(token.text);
  const cellTokens = body.filter((token) => isCell(token) && centerX(token) >= colLeft && centerX(token) <= colRight);
  // 1 つの行の金額が少しずれて 2 段に描かれていることがある（列が重ならず、14 より近ければ 1 つの行）
  const clusters = [];
  for (const line of linesOf(cellTokens, 6)) {
    const last = clusters.at(-1);
    const columnsOf = (list) => new Set(list.map((token) => Math.round((centerX(token) - centers[0]) / spacing)));
    const before = last ? columnsOf(last.tokens) : null;
    if (last && line.y - last.y <= 14 && [...columnsOf(line.tokens)].every((column) => !before.has(column))) {
      last.y = (last.y * last.tokens.length + line.y * line.tokens.length) / (last.tokens.length + line.tokens.length);
      last.tokens.push(...line.tokens);
    } else clusters.push({ y: line.y, tokens: [...line.tokens] });
  }
  if (!clusters.length) return { reason: 'unreadable', detail: 'pattern-no-rows' };
  const consumed = new Set([...onHeader]);
  const rows = [];
  clusters.forEach((cluster, index) => {
    const top = index ? (clusters[index - 1].y + cluster.y) / 2 : headerBottom;
    const end = index + 1 < clusters.length ? (cluster.y + clusters[index + 1].y) / 2 : (Number.isFinite(bottom) ? bottom : cluster.y + 40);
    const inside = body.filter((token) => centerY(token) > top && centerY(token) <= end);
    const name = inside.filter((token) => centerX(token) < timeLeft && !token.text.startsWith('※'))
      .sort((a, b) => a.top - b.top || a.left - b.left);
    const times = inside.filter((token) => CLOCK.test(token.text) && centerX(token) >= timeLeft && centerX(token) < unitLeft)
      .sort((a, b) => centerY(a) - centerY(b));
    const units = inside.filter((token) => centerX(token) >= unitLeft && centerX(token) < colLeft && !CLOCK.test(token.text));
    const cells = labels.map(() => []);
    let stray = false;
    for (const token of cluster.tokens) {
      const column = centers.reduce((best, x, i) => (Math.abs(x - centerX(token)) < Math.abs(centers[best] - centerX(token)) ? i : best), 0);
      if (Math.abs(centers[column] - centerX(token)) > spacing * 0.45) stray = true;
      else cells[column].push(token);
    }
    const used = new Set([...name, ...times, ...units, ...cluster.tokens]);
    const others = inside.filter((token) => !used.has(token));
    rows.push({ name: name.map((token) => token.text).join(''), times, units, cells, stray, others, used, top, end });
  });

  // 見出しの行の下半分の時刻は、その行の 2 つの時刻（始まり・終わり）の始まりで、その行が載せないプラン（朝うたなど）のときだけ読む
  const startOf = (token) => (token.text.startsWith('翌') ? 1440 : 0) + Number(token.text.replace('翌', '').slice(0, -3)) * 60 + Number(token.text.slice(-2));
  for (const clock of strayClocks) {
    const row = rows.find((item) => item.times.includes(clock));
    if (!row || row.times.length !== 2 || row.times[0] !== clock || startOf(row.times[0]) >= startOf(row.times[1])
      || !SKIPPED_PLAN.test(row.name) || SLOT_ROW.test(row.name)) {
      return { reason: 'unreadable', detail: 'pattern-header-extra' };
    }
  }
  const out = [];
  const laterRows = new Map(); // 「(週末5:00)」を読んだ行（group → 語）。最後の帯でなければ読まない（MK-01）
  const clockOf = (clock) => Number(clock.slice(0, -3)) * 60 + Number(clock.slice(-2));
  for (const row of rows) {
    const group = SLOT_ROW.exec(row.name)?.[1];
    if (!group) {
      // 載せないプランの行。知らない名前の行がある表は、30 分の別の料金かもしれないので読まない。
      // ただし料金体系の欄が「1回利用ごと」だけの行（フリータイム・パック）と、載せないプランの名前の後ろ半分は 30 分の料金の行ではない
      const perVisit = row.units.length > 0 && row.units.every((token) => PER_VISIT_UNIT.test(token.text)) && row.units.some((token) => /^1回/.test(token.text));
      if (!SKIPPED_PLAN.test(row.name) && !/^深夜/.test(row.name) && !SKIPPED_FRAGMENT.test(row.name) && !perVisit) {
        return { reason: 'unreadable', detail: `pattern-row ${row.name || '(名前なし)'}`.slice(0, 200) };
      }
      for (const token of row.used) consumed.add(token);
      continue;
    }
    // 時間帯の欄の「(週末5:00)」は、帯の終わりより後なら読む（下で確かめる）。ほかの文字がある行は読まない
    const later = row.others.filter((token) => LATER_CELL.test(token.text) && centerX(token) >= timeLeft && centerX(token) < unitLeft);
    if (row.stray || row.others.length > later.length) return { reason: 'notice_unclear', detail: `pattern-row-note ${group} ${row.others.map((token) => token.text).join(" ")}`.slice(0, 200) };
    if (row.times.length !== 2) return { reason: 'unreadable', detail: `pattern-time ${group}` };
    if (!row.units.some((token) => /^30分(?:ごと|毎)?$/.test(token.text)) || row.units.some((token) => !/^(?:30分|ごと|毎|30分ごと|30分毎)$/.test(token.text))) {
      return { reason: 'unreadable', detail: `pattern-unit ${group}` };
    }
    const window = parseWindow(`${row.times[0].text}~${row.times[1].text}`);
    if (!window || window.from === 'OPEN' || window.to === 'CLOSE') return { reason: 'unreadable', detail: `pattern-time ${group}` };
    // 「(週末5:00)」を通すのは、夜の行の終わりの時刻に付いたもの（その時刻の近く）で、帯の終わり以後・翌日の正午までの時刻だけ。
    // 昼の行の終わり・夜の行の始まりに付いたものは、帯の境が変わる話（週末は昼が 20 時まで・夜が 17 時から）かもしれない（MK-01）。
    // 夜の行が最後の帯であることは、行を全部読んだ後に確かめる
    const distance = (a, b) => Math.hypot(centerX(a) - centerX(b), centerY(a) - centerY(b));
    for (const token of later) {
      const m = LATER_CELL.exec(token.text);
      let value = Number(m[2]) * 60 + Number(m[3]);
      if (m[1] || value < clockOf(window.from)) value += 1440;
      const nearEnd = distance(token, row.times[1]) < distance(token, row.times[0]);
      if (group !== '夜' || !nearEnd || value < clockOf(window.to) || value > 1440 + 12 * 60) {
        return { reason: 'notice_unclear', detail: `pattern-row-note ${group} ${row.others.map((item) => item.text).join(' ')}`.slice(0, 200) };
      }
    }
    if (later.length) laterRows.set(group, later.map((token) => token.text).join(' '));
    for (const token of later) row.used.add(token);
    const cells = row.cells.map((list) => {
      if (list.length !== 1) return '?';
      if (NOT_OFFERED.test(list[0].text)) return null;
      return Number(AMOUNT.exec(list[0].text)[1].replace(/,/g, ''));
    });
    if (cells.some((cell) => Number.isInteger(cell) && cell > MAX_SLOT_PRICE)) return { reason: 'implausible', detail: `pattern-price ${group}` };
    if (out.some((item) => item.group === group)) return { reason: 'unreadable', detail: `pattern-same-row ${group}` };
    out.push({ group, window, cells });
    for (const token of row.used) consumed.add(token);
  }
  if (!out.length) return { reason: 'unreadable', detail: 'pattern-no-slot' };
  // 時間帯が重なる（「昼 12:00～20:00」と「夜 18:00～」）なら、どちらの料金か決められない
  out.sort((a, b) => a.window.from.localeCompare(b.window.from));
  const minutes = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  for (let i = 1; i < out.length; i += 1) {
    if (minutes(out[i].window.from) < minutes(out[i - 1].window.to)) return { reason: 'unreadable', detail: 'pattern-band-overlap' };
  }
  if (minutes(out.at(-1).window.to) - 1440 > minutes(out[0].window.from)) return { reason: 'unreadable', detail: 'pattern-band-overlap' };
  const notLast = out.slice(0, -1).find((item) => laterRows.has(item.group));
  if (notLast) return { reason: 'notice_unclear', detail: `pattern-row-note ${notLast.group} ${laterRows.get(notLast.group)}`.slice(0, 200) };

  // 題の行（2名様以上・お1人様利用・注文の条件）
  const titleLine = tokens.filter((token) => Math.abs(centerY(token) - centerY(title)) < 8
    || (/^(?:お一人様料金|お1人様料金|おひとり様料金|1名様料金|お1人様用)$/.test(token.text) && Math.abs(centerY(token) - centerY(title)) < 20));
  const titleText = titleLine.sort((a, b) => a.left - b.left).map((token) => token.text).join('');
  let requirement = null;
  if (/ドリンクバーオプション制/.test(titleText)) requirement = { fee: { code: 'other', text: 'ドリンクバーオプション制（金額は公式の表に無い）', per: 'person_visit', amount: '?' } };
  // 「ドリンクオプション制」: 飲み物の注文が要るか・最低額がいくらかが公式の文から決まらない。other（金額に関わらない条件）にせず
  // unknown（見方 minimum で上が開いた幅。ENG-01）。最低額（common の 451 円）も当てない
  else if (/ドリンクオプション制/.test(titleText)) requirement = { order: { code: 'unknown', text: 'ドリンクオプション制（飲み物の注文が要るか・最低額は公式の表から決まらない）' } };
  else if (/ワンドリンク\((\d+)円以上のドリンク\)制/.test(titleText)) {
    const yen = Number(/\((\d+)円以上/.exec(titleText)[1]);
    requirement = { order: { code: 'one_drink', text: `ワンドリンク制（${yen}円以上のドリンクの注文が必要）`, min_yen: yen } };
  } else if (/ワンドリンクオーダー制/.test(titleText)) requirement = { order: ONE_DRINK };
  const kind = /お1人様利用|1人カラオケ|お1人様用|お一人様料金|お1人様料金|おひとり様料金|1名様料金/.test(titleText) ? 'solo' : /2名様以上/.test(titleText) ? 'group' : 'all';
  // 「(会員様)」の題（段階 A）: 表の金額が会員のものという意味だけ。表の金額は元から会員の金額で、一般は常に "?"（patternTable）なので、30 分の会員料金の読みは変わらない
  const knownTitle = titleText.replace(/パターンごと料金|\(2名様以上\)|\(会員様\)|\(お1人様利用\)|1人カラオケ|お一人様料金|お1人様料金|おひとり様料金|1名様料金|お1人様用|※ワンドリンクオーダー制|※ドリンク(?:バー)?オプション制|※ワンドリンク\(\d+円以上のドリンク\)制/g, '');
  if (knownTitle) return { reason: 'notice_unclear', detail: `pattern-title ${knownTitle}`.slice(0, 200) };
  for (const token of titleLine) consumed.add(token);

  // 表の下と、行に属さない注記。題より上（同じページのカレンダー）は見ない。
  // 載せないプランの行の中の文字（金額の欄の「※12月25日のみ実施」、時間帯の欄の「3時間」など）は、その行の話として無視する。
  // ただしコース名の欄にある「※」で始まる文字は、表全体への注記かもしれないので読む
  const skipped = rows.filter((row) => !SLOT_ROW.test(row.name));
  const inSkipped = (token) => skipped.some((row) => centerY(token) > row.top && centerY(token) <= row.end)
    && (centerX(token) >= timeLeft || !token.text.startsWith('※'));
  const flags = new Set();
  // 同じページのカレンダー（題より上）はカレンダーの読み方が見る。ほかのページでは題より上の文字も注記として読む
  const calendarAbove = tokens.some((token) => token.text === '特別料金表カレンダー' && token.top < title.top);
  const left = tokens.filter((token) => !consumed.has(token) && !inSkipped(token)
    && (!calendarAbove || centerY(token) > centerY(title) + 4));
  const noteLines = [];
  for (const line of linesOf(left)) {
    const text = line.tokens.map((token) => token.text).join('');
    if (/^[、。,]/.test(text) && noteLines.length) noteLines[noteLines.length - 1] += text;
    else noteLines.push(text);
  }
  const bands = { firstStart: Math.min(...out.map((row) => clockOf(row.window.from))), latestEnd: Math.max(...out.map((row) => clockOf(row.window.to))) };
  for (const text of noteLines) {
    const note = classifyNote(text, bands);
    if (!note) return { reason: 'notice_unclear', detail: `pattern-note ${text}`.slice(0, 200) };
    if (note.flag) flags.add(note.flag);
    for (const flag of note.flags ?? []) flags.add(flag);
  }
  // 「1 人あたりの室料」と書いていない表は、部屋の料金かもしれない
  if (!flags.has('perPerson')) return { reason: 'unreadable', detail: 'pattern-not-per-person' };
  flags.delete('perPerson');
  const whole = tokens.map((token) => token.text).join('');
  return { kind, columns: labels, rows: out, flags: [...flags], requirement, minStay: /ご利用は1時間から/.test(whole) ? 60 : 0 };
}

// ---- 特別料金表カレンダー ----

const WEEK_HEAD = ['日', '月', '火', '水', '木', '金', '土'];
const CAL_DATE = /^(\d{1,2})\/(\d{1,2})$/;
const CAL_LABEL = /^(?:通常|[A-Z])$/;

// 「※2026/11/28時点」の日付
function asOfDate(text) {
  const m = /(20\d{2})\/(\d{1,2})\/(\d{1,2})時点/.exec(norm(text));
  if (!m) return null;
  const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return isDate(date) ? date : null;
}

// 「月/日」の並びに年を付ける。最初の日は基準日（「…時点」か取得日）の前後 60 日にあり、あとは 1 日ずつ続くこと。
// 曜日の見出しと日付の曜日は確かめない（呉中通店は「日」の列が 11/27（金）から始まる。日付と見出しの組は日付で決まる）
function datesOf(monthDays, reference) {
  if (!monthDays.length) return null;
  const [m0, d0] = monthDays[0];
  const year = Number(reference.slice(0, 4));
  const candidates = [year - 1, year, year + 1].map((y) => `${y}-${String(m0).padStart(2, '0')}-${String(d0).padStart(2, '0')}`)
    .filter((date) => isDate(date) && Math.abs(dayNumber(date) - dayNumber(reference)) <= 60);
  if (candidates.length !== 1) return null;
  const dates = monthDays.map((_, i) => addDays(candidates[0], i));
  for (let i = 0; i < dates.length; i += 1) {
    const [m, d] = monthDays[i];
    if (Number(dates[i].slice(5, 7)) !== m || Number(dates[i].slice(8, 10)) !== d) return null;
  }
  return dates;
}

// カレンダーの文（PDF の文字を描かれた順につないだもの）を読む。{ days: [{date, label|null}], asOf } か { reason, detail }。
// 「日付の並び → 見出しの並び」をくり返す。日付の並びは 7 日ずつの週に分け（見出しの無い週が続くと 1 つの並びになる）、
// 見出しの並びはその最後の週のもの。見出しの数が週の日数と違う週、見出しでない語がある週は、その週の日を null（読めない）にする。
// 文字の並びだけでは、空の枠がどの日か分からないため
export function readCalendarText(text, reference) {
  const raw = String(text ?? '').normalize('NFKC');
  const start = raw.indexOf('特別料金表カレンダー');
  if (start < 0) return { reason: 'unreadable', detail: 'calendar-missing' };
  const bodyEnd = raw.indexOf('※', start);
  let words = raw.slice(start, bodyEnd < 0 ? undefined : bodyEnd).split(/\s+/).filter(Boolean);
  const asOf = asOfDate(raw.slice(start)) ?? null;
  // カレンダーの下の ※ の文（同じ告知に続くパターンの表の文は、パターンの表の読み方が見る）
  const pattern = bodyEnd < 0 ? -1 : raw.indexOf('パターンごと料金', bodyEnd);
  const notes = bodyEnd < 0 ? [] : noteSentences(raw.slice(bodyEnd, pattern < 0 ? undefined : pattern));
  if (words[0] !== '特別料金表カレンダー') return { reason: 'unreadable', detail: 'calendar-head' };
  words = words.slice(1);
  if (/^[^\s]{1,30}店$/.test(words[0] ?? '')) words = words.slice(1); // 題の後の店名（「広大前店」）
  if (words.slice(0, 7).join() !== WEEK_HEAD.join()) return { reason: 'unreadable', detail: 'calendar-head' };
  let rest = words.slice(7);
  if (rest.slice(-7).join() === WEEK_HEAD.join()) rest = rest.slice(0, -7);
  const runs = [];
  let i = 0;
  while (i < rest.length) {
    const dates = [];
    while (i < rest.length && CAL_DATE.test(rest[i])) dates.push(rest[i++]);
    const labels = [];
    while (i < rest.length && !CAL_DATE.test(rest[i])) labels.push(rest[i++]);
    if (!dates.length) return { reason: 'unreadable', detail: 'calendar-week' };
    runs.push({ dates, labels });
  }
  if (!runs.length) return { reason: 'unreadable', detail: 'calendar-week' };
  const monthDays = runs.flatMap((run) => run.dates.map((date) => CAL_DATE.exec(date).slice(1, 3).map(Number)));
  const dates = datesOf(monthDays, asOf ?? reference);
  if (!dates) return { reason: 'unreadable', detail: 'calendar-dates' };
  // 週は 7 日。最初の並びだけは途中から始まる週（7 日より短い）でもよく、最後の並びだけは途中で終わってよい
  if (runs.slice(1, -1).some((run) => run.dates.length % 7)) return { reason: 'unreadable', detail: 'calendar-week' };
  if (runs.length > 1 && runs[0].dates.length > 7 && runs[0].dates.length % 7) return { reason: 'unreadable', detail: 'calendar-week' };
  const days = [];
  let k = 0;
  for (const run of runs) {
    const weeks = Math.ceil(run.dates.length / 7);
    for (let w = 0; w < weeks; w += 1) {
      const size = Math.min(7, run.dates.length - w * 7);
      const labels = w === weeks - 1 ? run.labels : [];
      const ok = labels.length === size && labels.every((label) => CAL_LABEL.test(label));
      for (let j = 0; j < size; j += 1) days.push({ date: dates[k++], label: ok ? labels[j] : null });
    }
  }
  return { days, asOf, notes };
}

// 料金表と同じページにあるカレンダーを、文字の座標で読む。曜日の見出しの列に合う日付と、その下の見出しを組にする
export function readCalendarTokens(raw, reference) {
  const tokens = visibleTokens(raw);
  if (!tokens) return { reason: 'unreadable', detail: 'covered-number' };
  const title = tokens.find((token) => token.text === '特別料金表カレンダー');
  if (!title) return { reason: 'unreadable', detail: 'calendar-missing' };
  const headLines = linesOf(tokens.filter((token) => WEEK_HEAD.includes(token.text) && token.top > title.top));
  const head = headLines.find((line) => line.tokens.map((token) => token.text).join() === WEEK_HEAD.join());
  if (!head) return { reason: 'unreadable', detail: 'calendar-head' };
  const columns = head.tokens.map(centerX);
  const columnOf = (token) => {
    const index = columns.reduce((best, x, i) => (Math.abs(x - centerX(token)) < Math.abs(columns[best] - centerX(token)) ? i : best), 0);
    return Math.abs(columns[index] - centerX(token)) <= 15 ? index : -1;
  };
  const footer = tokens.filter((token) => token.text.startsWith('※') && token.top > head.y);
  const limit = footer.length ? Math.min(...footer.map((token) => token.top)) : Infinity;
  // カレンダーの下の ※ の文。同じページのパターンの表（題より下）は、パターンの表の読み方が見る
  const patternTitle = tokens.find((token) => token.text.includes('パターンごと料金') && token.top > head.y);
  const notes = noteSentences(linesOf(tokens.filter((token) => token.top >= limit - 1 && (!patternTitle || token.bottom <= patternTitle.top)))
    .map((line) => line.tokens.map((token) => token.text).join('')).join(''));
  const area = tokens.filter((token) => centerY(token) > head.y + 4 && token.bottom < limit);
  const dateLines = linesOf(area.filter((token) => CAL_DATE.test(token.text)));
  if (!dateLines.length) return { reason: 'unreadable', detail: 'calendar-week' };
  const weeks = [];
  for (const [n, line] of dateLines.entries()) {
    const next = dateLines[n + 1]?.y ?? Math.max(line.y + 30, ...area.map(centerY));
    const cells = Array(7).fill(null);
    for (const token of line.tokens) {
      const column = columnOf(token);
      if (column < 0 || cells[column]) return { reason: 'unreadable', detail: 'calendar-week' };
      cells[column] = { date: token.text, labels: [] };
    }
    const filled = cells.map((cell, i) => (cell ? i : -1)).filter((i) => i >= 0);
    // 日付は詰めて並ぶ（最初の週は日曜から、最後の週だけ短くてよい）
    if (filled[0] !== 0 || filled.some((value, i) => value !== i)) return { reason: 'unreadable', detail: 'calendar-week' };
    const below = area.filter((token) => !CAL_DATE.test(token.text) && centerY(token) > line.y + 4 && centerY(token) < next - 4);
    let bad = false;
    for (const token of below) {
      const column = columnOf(token);
      if (column < 0 || !cells[column]) bad = true;
      else cells[column].labels.push(token.text);
    }
    weeks.push({ cells: cells.filter(Boolean), bad });
  }
  const monthDays = weeks.flatMap((week) => week.cells.map((cell) => CAL_DATE.exec(cell.date).slice(1, 3).map(Number)));
  const asOf = asOfDate(tokens.map((token) => token.text).join('')) ?? null;
  const dates = datesOf(monthDays, asOf ?? reference);
  if (!dates) return { reason: 'unreadable', detail: 'calendar-dates' };
  if (weeks.slice(0, -1).some((week) => week.cells.length !== 7)) return { reason: 'unreadable', detail: 'calendar-week' };
  const days = [];
  let k = 0;
  for (const week of weeks) {
    for (const cell of week.cells) {
      const ok = !week.bad && cell.labels.length === 1 && CAL_LABEL.test(cell.labels[0]);
      // 見出しの無い日（空の枠）は、文字の並びで読むときと同じく、読めない日にする
      days.push({ date: dates[k++], label: ok ? cell.labels[0] : null });
    }
  }
  return { days, asOf, notes };
}

// ※ で区切った文（空白を消す）
function noteSentences(text) {
  return String(text ?? '').normalize('NFKC').replace(/\s+/g, '').split(/※|。/).map((part) => part.replace(/[。.]+$/, '')).filter(Boolean);
}

// カレンダーの下の決まった文（料金の決まりを変えない）
const CALENDAR_KNOWN_NOTES = [
  /^ご予約日ではなく、?ご利用日の料金が適用されます$/,
  /^特別料金期間中は、?各種割引やクーポンがご利用頂けない場合がございます$/,
  /^20\d{2}\/\d{1,2}\/\d{1,2}時点の情報となります$/,
  /^表記は全て税込かつ、?お一人様あたりの(?:室料)?価格です$/,
  /^非会員の方、?お一人様の場合料金が異な(?:る場合がございます|ります)$/, // パターンの表の注記（表の読み方が見る）
  /^各種学生コースに付きましては店舗にお問合せ下さい$/,
  /^(?:ワンドリンクオーダー制|ドリンク(?:バー)?オプション制)$/, // パターンの表の題（表の読み方が見る）
  /^1人利用料金はございません$/, // 1 名様も通常の表（policies の solo と同じ）
];
const CALENDAR_RISK = /料金|価格|室料|円|休業|休み|閉店|割増|追加/;

// カレンダーの文や、カレンダーの期間に掛かる告知が、その期間の料金・営業を変えるかもしれないか（CONVB-06）。
// 載せないプランだけの話（ZEROカラの室料など）と、営業時間だけの話は変えない
export function calendarNoteTouches(text) {
  const clean = String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/[。.]+$/, '');
  if (CALENDAR_KNOWN_NOTES.some((pattern) => pattern.test(clean))) return false;
  if (SKIPPED_PLAN.test(clean) && !TOUCHES_SLOT.test(clean.replace(/フリータイム|フリー/g, '')) && !/休業|臨時休|閉店/.test(clean)) return false;
  return CALENDAR_RISK.test(clean) || new RegExp(PERIOD_WORDS.source).test(clean);
}

// ---- 告知の期間（v2 maneki.js の告知の読み方の写し。v2 は理由だけを返すが、v3 では期間を返す） ----

const PERIOD_WORDS = /特別(?:料金|価格|期間|営業|日料金|室料)|年末|年始|正月|大晦日|元旦|元日|三が日|お盆|GW|ゴールデンウィーク|大型連休|繁忙|改定|改訂|値上げ|値下げ|(?:料金|価格|室料)を?変更|新料金|新価格|特定日|休業|臨時休|時短営業|営業時間の?変更|クリスマス(?:料金|価格|期間)/g;
const SEASONS = [
  [/年末|年始|正月|大晦日|元旦|元日|三が日/, [12, 1]],
  [/お盆/, [7, 8]],
  [/GW|ゴールデンウィーク/, [4, 5]],
  [/クリスマス/, [12]],
];
const HEDGE_NAMES = '(?:ゴールデンウィーク|GW|夏休み期間|夏休み|春休み|冬休み|お盆|年末年始|大型連休|連休|土日祝日?|祝日|祝前日)';
const HEDGES = new RegExp([
  `(?:${HEDGE_NAMES}[・、]?)*(?:など|等)?の?(?:特別期間|繁忙期|特定日)は、?(?:料金|室料)が異なる場合が(?:ござい|あり)ます`,
  '上記料金表?および料金は予告なく変更(?:に|と)なる場合が(?:ござい|あり)ます',
  // 店の注記の言い方違い（「長期お休み期間、ゴールデンウイーク・お盆期間・年末年始等料金が異なる場合がございます」）。全店の注記と同じ断り書き
  `長期お休み期間[、・]?(?:(?:${HEDGE_NAMES}|ゴールデンウイーク|お盆期間)[・、]?)*(?:など|等)?の?(?:料金|室料)が異なる場合が(?:ござい|あり)ます`,
].join('|'), 'g');
// 値下げ・値上げの語の直前が載せないプラン（飲み放題・まふなど）なら、30 分の料金の話ではない（文に室料などの語が無いとき）
const PLAN_BEFORE_PRICE_WORD = /(?:飲み放題|まふ|ZEROカラ|フード)[」』"]?$/;
const SLOT_WORDS = /室料|ルーム|30分|時間制|通常料金|カラオケ料金/;
const NEAR_BEFORE = 40;
const NEAR_AFTER = 60;
const DATE_ITEM = new RegExp([
  /(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日/.source,
  /(?<![\d/.])(?:(20\d{2})[/.])?(\d{1,2})\/(\d{1,2})(?![\d/])/.source,
  /(20\d{2})\.(\d{1,2})\.(\d{1,2})(?![\d.])/.source,
  /(?<=[~〜・、,])(\d{1,2})日/.source,
  /(?:(20\d{2})年)?(\d{1,2})月(?!\d)(?![~〜](?!\d))/.source,
  /(?<=[~〜・、,])(\d{1,2})(?![\d:/.,月日時分名人円%])/.source,
].join('|'), 'g');
const FOLLOWS = /^(?:\([^()]{0,6}\))?[~〜・、,]$/;
const AS_OF = /^(?:\([^()]{0,6}\))?(?:現在|時点|更新|掲載|発行|作成|付け?)/;
const RANGE = /^(?:[~〜\-ー－]|から|より)$/;
const DAY = 86400000;
const dayOf = (year, month, day) => Date.UTC(year, month - 1, day) / DAY;
const lastDayOf = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const noticeText = (raw) => (raw ?? '').normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1_').replace(/\s+/g, '');
// 日付の数字の間に空白が入った日付（PDF の字間。河原町本店の「1 2月1 日」「1月1 0日」「1月1 1 日」。IMUTATE-02・IMUTATE2-01）。
// noticeText は数字の間の空白を「_」にして別々の数として残すので、「1_2月1日」は 2 月 1 日と読まれ、「1月1_0日」は読まれない。
// 「M/D」の形も同じで、「2/1_5~」は 2/1 の 1 日だけ、「1_2/15~」は 2/15 からと読まれ、本当の 2/15・12/15 からの期間を取りこぼす。
// つなぐ（12 月・15 日）と、別々の数を誤ってつなぐことがあり（「12月1 2日」は 12 日か 1 日と 2 日か決まらない）、
// どちらの読みか文字だけでは決まらないので、こういう告知は日付を読まず、店を不明（notice_unclear）にする。
// 止めるのは、1 桁どうしをつなぐと月（1〜12）・日（1〜31）になるときだけ。つないでも月・日にならない並び
// （料金表の「5 5月~金」= 55 と 月~金、「特別2 1月3日」= 21、「2/4 5」= 45 日）は、前の数が別の欄の数なので今までどおり読む。
// 空白で並べた日付の列（「1/3 1/4」= 「1/3_1/4」）は、後ろの数の後に「/」が続くので割れとみなさない。
// 当てるのは、カレンダーでない告知と news だけ（splitDateNotice）。カレンダーの文（rowFromCalendar の skip）は readCalendarText が
// 語に分けて日の並びを確かめるので見ない（今のデータでは、カレンダーの枠の語「通常1 1/17」が「1_1/17」として当たる。3 店）
// 「M/D」の日の割れの後ろ: 数字・「/」「.」（別の日付や数の続き）と、単位の字（日付の後の時刻・人数・金額・時間）が続かない
// （「,」は金額の 3 桁区切り「5,000」のときだけ。「2/1 5,6日」は 2/15・16 か決まらないので割れ）。
// 「日」は単位に数えない: 「12/3 1日(水)は休業」は 12/31 の字間の割れ、「1/1 1日のみ」は 1/1 の 1 日だけで、文字からは決まらない。
// 割れと見ないと、12/31 の告知を 12/3 の告知と読み、本当の特別の日に通常料金を確定で出しうるので、不明の側に倒す（r7 の G2-conv-04）。
// つないでも日にならない並び（「12/4 5日間」= 45）は、今までどおり割れと見ない（splitDateOf の上限）
const AFTER_DAY_SPLIT = /(?![\d/.]|[時分秒名人円泊回枚歳才個杯本割%号階席件台週倍]|,\d{3}|[ヶヵケカか]月)/.source;
const SPLIT_DATES = [
  // 「1 2月」「1 0日」（月・日の漢字の直前）
  [/(?<![\d/.,:])(?<a>\d)_(?<b>\d)(?=(?<unit>[月日]))/g, (groups) => (groups.unit === '月' ? 12 : 31)],
  // 「1 2/15」（M/D の月）・「2026/1 2/15」（年つき）
  [/(?<![\d/.,:_])(?<a>\d)_(?<b>\d)(?=\/\d)/g, () => 12],
  [/(?<=(?<![\d/.])20\d{2}[/.])(?<a>\d)_(?<b>\d)(?=[/.]\d)/g, () => 12],
  // 「2/1 5」（M/D の日）・「2026/12/2 5」「2026.12.3 1」（年つき）。M は 1〜12 のときだけ。
  // 後ろの数の後に単位の字（時・分・名・人・円・「,」・泊・回・% など）が続く形は、日付の後に空白を挟んだ時刻・人数・金額・時間
  // （「1/1 5時閉店」「12/3 1名様」「2/1 5,000円」「12/1 3時間パック」。年末年始の告知でよく出る）なので割れと見ない
  // （G1-conv-06・G2-conv-05）。単位の無い形（「1/1 5は休業」「1/1 5~」）と、後ろに「日」が続く形（「12/3 1日」「1/1 1日のみ」）は、
  // どちらとも決まらないので割れ（不明の側）
  [new RegExp(String.raw`(?<![\d_/.])(?<month>\d{1,2})\/(?<a>\d)_(?<b>\d)` + AFTER_DAY_SPLIT, 'g'), () => 31],
  [new RegExp(String.raw`(?<![\d/.])20\d{2}[/.](?<month>\d{1,2})[/.](?<a>\d)_(?<b>\d)` + AFTER_DAY_SPLIT, 'g'), () => 31],
];
function splitDateOf(clean) {
  for (const [pattern, max] of SPLIT_DATES) {
    for (const match of clean.matchAll(pattern)) {
      const { a, b, month } = match.groups;
      const joined = Number(a + b);
      if (month !== undefined && (Number(month) < 1 || Number(month) > 12)) continue;
      if (joined >= 1 && joined <= max(match.groups)) return match[0];
    }
  }
  return null;
}
// 告知の文（noticeText の前の文）に字間の割れた日付があれば、当たった部分。無ければ null（試験用にも出す）
export const splitDateIn = (raw) => splitDateOf(noticeText(raw));
// periodsFromNotices が日付を読む告知（skip を除く notices と、news のすべて。特別営業時間の news も含む）に、
// 字間の割れた日付があればその文（IMUTATE-02・IMUTATE2-01）。rowFromV2・rowFromCalendar が periodsFromNotices の前に呼び、
// 当たれば店を notice_unclear（notice-date-gap）にする
function splitDateNotice(shop, skip = () => false) {
  const notices = [...(shop.notices ?? []).filter((notice) => notice?.text && !skip(notice)), ...(shop.news ?? []).filter((notice) => notice?.text)];
  return notices.find((notice) => splitDateIn(notice.text))?.text ?? null;
}
const stripDays = (text) => text.replace(/\([^()]{0,6}\)/g, '');

function dateItems(text) {
  const items = [];
  for (const match of text.matchAll(DATE_ITEM)) {
    const [, y1, m1, d1, y2, m2, d2, y3, m3, d3, d4, y5, m5, d6] = match;
    const base = { index: match.index, end: match.index + match[0].length };
    const last = items.at(-1);
    let item = null;
    if (m1) item = { ...base, year: y1, month: m1, day: d1 };
    else if (m2) item = { ...base, year: y2, month: m2, day: d2 };
    else if (m3) item = { ...base, year: y3, month: m3, day: d3 };
    else if (d4 && last) item = { ...base, year: last.year, month: last.month, day: d4, follows: true };
    else if (m5) item = { ...base, year: y5, month: m5, day: null };
    else if (d6 && last && last.day !== null && FOLLOWS.test(text.slice(last.end, match.index))) {
      item = { ...base, year: last.year, month: last.month, day: d6, follows: true };
    }
    if (!item || AS_OF.test(text.slice(item.end))) continue;
    item.year = item.year ? Number(item.year) : null;
    item.month = Number(item.month);
    item.day = item.day === null ? null : Number(item.day);
    if (item.month < 1 || item.month > 12 || (item.day !== null && (item.day < 1 || item.day > 31))) continue;
    items.push(item);
  }
  return items;
}

// yearOf(month, day) で年の無い日付の年を決める
function spansOf(text, items, yearOf) {
  const spans = [];
  const at = (item, year, first) => (item.day !== null ? dayOf(year, item.month, item.day)
    : dayOf(year, item.month, first ? 1 : lastDayOf(year, item.month)));
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const next = items[i + 1];
    const year = item.year ?? yearOf(item.month, item.day ?? 15);
    if (next && RANGE.test(stripDays(text.slice(item.end, next.index)))) {
      const start = at(item, year, true);
      let nextYear = next.year ?? year;
      if (!next.year && at(next, nextYear, false) < start) nextYear += 1;
      spans.push({ start, end: at(next, nextYear, false), index: item.index, last: next.end });
      i += 1;
      continue;
    }
    const after = stripDays(text.slice(item.end, item.end + 10));
    const before = text.slice(Math.max(0, item.index - 2), item.index);
    const place = { index: item.index, last: item.end };
    if (/^(?:[~〜]|から|より|以降)/.test(after)) spans.push({ start: at(item, year, true), end: Infinity, ...place });
    else if (/^まで/.test(after) || /[~〜]$/.test(before)) spans.push({ start: -Infinity, end: at(item, year, false), ...place });
    else spans.push({ start: at(item, year, true), end: at(item, year, false), ...place });
  }
  return spans;
}

function inSeason(span, months) {
  if (!Number.isFinite(span.start) || !Number.isFinite(span.end) || span.end - span.start > 366) return true;
  for (let day = span.start; day <= span.end; day += 1) {
    if (months.includes(new Date(day * DAY).getUTCMonth() + 1)) return true;
  }
  return false;
}

// 年の無い日付の年の決め方を 2 つ試し、両方の期間を返す（どちらかで読んだ日以降に掛かれば、その期間は不明にする。広く不明にする側）。
// 「店を読んだ日（readDay。日の番号）に最も近い年」（v2 は変換する日に最も近い年）と、「告知の日（店ページの掲載日・PDF の日付）の
// 30 日前より後で最初の年」
function yearRules(readDay, reference) {
  const nearest = (month, day) => {
    const year = new Date(readDay * DAY).getUTCFullYear();
    return [year - 1, year, year + 1].reduce((best, y) => (Math.abs(dayOf(y, month, day) - readDay) < Math.abs(dayOf(best, month, day) - readDay) ? y : best));
  };
  if (reference === null) return [nearest];
  const after = (month, day) => {
    let year = new Date(reference * DAY).getUTCFullYear() - 1;
    while (dayOf(year, month, Math.min(day, lastDayOf(year, month))) < reference - 30) year += 1;
    return year;
  };
  return [nearest, after];
}

// 告知の文から期間を読む。{ undated: 語があるのに日付が無い, spans: [{start, end, text}] }（start・end は日の番号。開いた端は ±Infinity）。
// readDay は店を読んだ日（日の番号）。読んだ日より前に終わっていた期間（読んだときにもう古かった告知）は返さない。
// 読んだ日に終わっていなかった期間は、変換する日が過ぎても返す（変換する日で本体を変えない）
export function noticeSpans(items, readDay) {
  const spans = [];
  const hedgeTexts = []; // 読まずに飛ばした共通の断り書き（時期の語のあるもの）。注意する幅の元（U-04）
  let undated = null;
  for (const { text: raw, reference, tag } of items) {
    // 表示の文: 全体が短ければ全体、長ければその節（noticeText は空白を消すだけなので、節の数は同じ）
    const whole = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
    const parts = whole.split(/[。※◆■●★☆]/);
    for (const [index, clause] of noticeText(raw).split(/[。※◆■●★☆]/).entries()) {
      const display = shown(whole.length <= TEXT_LIMIT ? whole : parts[index]);
      const found = yearRules(readDay, reference).map((yearOf) => spansOf(clause, dateItems(clause), yearOf));
      const hedges = [...clause.matchAll(HEDGES)].map((match) => [match.index, match.index + match[0].length]);
      for (const match of clause.matchAll(HEDGES)) if (cautionWordsOf(match[0]).found) hedgeTexts.push({ match: match[0], text: shown(parts[index]) });
      const picked = new Set();
      for (const word of clause.matchAll(PERIOD_WORDS)) {
        const from = word.index;
        const to = word.index + word[0].length;
        if (hedges.some(([start, end]) => start <= from && to <= end)) continue;
        if (/^値[下上]げ$/.test(word[0]) && PLAN_BEFORE_PRICE_WORD.test(clause.slice(Math.max(0, from - 12), from)) && !SLOT_WORDS.test(clause)) continue;
        const season = SEASONS.find(([pattern]) => pattern.test(word[0]))?.[1];
        const near = found.flatMap((list) => list.filter((span) => span.last >= from - NEAR_BEFORE && span.index <= to + NEAR_AFTER
          && (!season || inSeason(span, season))));
        if (!near.length) undated ??= clause;
        for (const span of near) picked.add(span);
      }
      // 語が無くても、読んだ日以降の日付（営業時間の変更・休業・催しなど）は期間にする（v2 の notice-date と同じ考え）
      for (const list of found) for (const span of list) if (Math.max(...[span.start, span.end].filter(Number.isFinite)) >= readDay) picked.add(span);
      for (const span of picked) if (span.end >= readDay) spans.push({ start: span.start, end: span.end, text: display, ...(tag ? { tag } : {}) });
    }
  }
  return { undated, spans, hedgeTexts };
}

// ---- 店の記録の確かめ ----

const isVisual = (page) => !page.table
  && ((page.image_area ?? 0) >= VISUAL_AREA || ((page.chars ?? 0) < 20 && ((page.paths ?? 0) >= 100 || (page.images ?? 0) >= 10)));

const STATUS_REASON = {
  closed: 'closed', 'pdf-unfetched': 'not_collected', 'pdf-missing': 'not_collected', 'no-pdf': 'not_collected',
  'several-pdfs': 'unreadable', 'unreadable-pdf': 'unreadable',
};

// 取得が PDF を読んだ店に必ず書く欄（update_maneki_prices.py の店の記録と extract_pdf）。告知（notices・news）と、
// 絵のページ（料金が画像）を見分けるページの統計（pages）。欄が無い・null・型が違う店は、告知が無い・絵のページが無いと
// 決められないので読まない（C7-07。空の配列だけが「無い」）。要素も、告知は text が文字列のオブジェクト、ページはオブジェクトだけ
const isNoticeList = (list) => Array.isArray(list) && list.every((notice) => notice && typeof notice === 'object' && typeof notice.text === 'string');
const isPageList = (list) => Array.isArray(list) && list.every((page) => page && typeof page === 'object' && !Array.isArray(page));
function missingFields(shop) {
  return [['notices', isNoticeList], ['news', isNoticeList], ['pages', isPageList], ['tables', Array.isArray]]
    .filter(([key, ok]) => !ok(shop[key])).map(([key]) => key);
}

// 読む前に確かめる。読まない店は unknown の行、読めるなら null
function recordRow(id, shop, looks) {
  if (!shop || shop.extract !== EXTRACT_VERSION) return unknown(id, 'not_collected', 'old-extract');
  if (shop.status) return unknown(id, STATUS_REASON[shop.status] ?? 'unreadable', shop.status);
  if (shop.pdfs !== 1) return unknown(id, shop.pdfs ? 'unreadable' : 'not_collected', shop.pdfs ? 'several-pdfs' : 'no-pdf');
  const missing = missingFields(shop);
  if (missing.length) return unknown(id, 'not_collected', `fields-missing ${missing.join(',')}`);
  if ([...shop.notices, ...shop.news].some((notice) => notice.cut)) return unknown(id, 'notice_unclear', 'notice-cut');
  for (const page of shop.pages) {
    if (page.table && (page.image_area ?? 0) >= VISUAL_AREA) return unknown(id, 'unreadable', 'image_only (image-on-table)');
    if (isVisual(page) && !looks.has(page.look)) return unknown(id, 'unreadable', 'image_only (image-page)');
  }
  return null;
}

// PDF の日付（JST の日の番号）。無ければ null
function pdfDay(shop) {
  const time = Date.parse(shop.last_modified ?? '');
  return Number.isFinite(time) ? Math.floor((time + 9 * 3600000) / DAY) : null;
}

const newsDay = (notice) => (isDate(notice?.date ?? '') ? dayNumber(notice.date) : null);

// 告知 → 期間。{ periods: [...], notices: [...] } か { reason, detail }。readDay は店を読んだ日（日の番号）。
// tableDay: 表を載せた PDF の日（無ければ読んだ日）。tableDay より後に始まる期間は "?"、tableDay 以前に始まり読んだ日以降に続く期間は
// 表が期間の表か通常の表か分からないので店を unknown（period_no_table）。calendar があれば、その範囲に掛かる期間は calendar に任せる
function periodsFromNotices(shop, readDay, { skip = () => false, calendar = null } = {}) {
  const tableDay = pdfDay(shop) ?? readDay;
  const items = [];
  for (const notice of shop.notices ?? []) {
    if (!notice?.text || skip(notice)) continue;
    // パターンの表の文（PDF の文字の並びの告知）。注記はパターンの表の読み方が分類する
    const tag = hasPatternText(notice.text) ? 'pattern' : undefined;
    items.push({ text: notice.text, reference: pdfDay(shop), tag });
  }
  for (const notice of shop.news ?? []) {
    if (!notice?.text || notice.kind === 'special-hours') continue;
    items.push({ text: notice.text, reference: newsDay(notice) });
  }
  const special = (shop.news ?? []).filter((notice) => notice?.kind === 'special-hours' && notice.text);
  const { undated, spans, hedgeTexts } = noticeSpans(items, readDay);
  if (undated) return { reason: 'period_undatable', detail: `notice-undated ${norm(undated)}` };
  const specialSpans = [];
  for (const notice of special) {
    const found = noticeSpans([{ text: notice.text, reference: null }], readDay);
    const clean = noticeText(notice.text);
    // 特別営業時間の欄に日付が無ければ、いつのことか分からない
    if (!yearRules(readDay, null).some((yearOf) => spansOf(clean, dateItems(clean), yearOf).length)) {
      return { reason: 'notice_unclear', detail: `special-hours ${norm(notice.text)}` };
    }
    specialSpans.push(...found.spans);
  }
  const periods = [];
  const notices = [];
  const inCalendar = [];
  for (const span of [...spans, ...specialSpans]) {
    // カレンダーの範囲に掛かる告知は捨てずに残す（料金・休業の語があれば、その日を rowFromCalendar が "?" にする）
    if (calendar && span.start <= calendar.last && span.end >= calendar.first) {
      if (span.tag === 'pattern') continue; // パターンの表の注記（readPatternTable が知らない文を notice_unclear にする）
      inCalendar.push(span);
      notices.push({ text: span.text, from: fromDayNumber(Math.max(span.start, calendar.first)), to: Number.isFinite(span.end) ? fromDayNumber(span.end) : null });
      continue;
    }
    if (calendar && span.start > calendar.last) { // カレンダーの後はどのみち不明（calendar_end）。告知は表示に残す
      if (span.tag !== 'pattern') notices.push({ text: span.text, from: fromDayNumber(span.start), to: Number.isFinite(span.end) ? fromDayNumber(span.end) : null });
      continue;
    }
    if (span.start <= tableDay) return { reason: 'period_no_table', detail: `notice ${span.text}` };
    const from = fromDayNumber(span.start);
    const to = Number.isFinite(span.end) ? fromDayNumber(span.end) : null;
    periods.push({ from, to, table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' });
    notices.push({ text: span.text, from, to });
  }
  return { periods: mergeUnknown(periods), notices: dedupeNotices(notices), inCalendar, hedgeTexts };
}

// 読まずに飛ばした共通の断り書き（「…などの特別期間は料金が異なる場合がございます」）の注意する幅（U-04）。{ ids, texts, undatable }
// 「土日祝日・祝日・祝前日」だけの文は時期ではないので対象にしない。幅を決められない語（連休など）があれば店ごと不明
function cautionsOfHedges(hedgeTexts) {
  const ids = new Set();
  const texts = [];
  let undatable = null;
  for (const { match, text } of hedgeTexts) {
    const words = cautionWordsOf(match);
    if (!words.ids.length && !words.undatable) continue;
    if (/土日祝日?|祝前日|祝日/.test(match) && !/春|夏|冬|年末|年始|正月|お盆|GW|ゴールデン|大型連休/i.test(match)) continue;
    if (words.undatable) undatable ??= text;
    for (const id of words.ids) ids.add(id);
    if (!texts.includes(text)) texts.push(text);
  }
  return { ids: [...ids], texts, undatable };
}

// "?" の期間を日付の順に並べ、重なり・隣り合いをまとめる
function mergeUnknown(periods) {
  const sorted = [...periods].sort((a, b) => a.from.localeCompare(b.from));
  const out = [];
  for (const period of sorted) {
    const last = out.at(-1);
    if (last && (last.to === null || dayNumber(period.from) <= dayNumber(last.to) + 1)) {
      if (last.to !== null && (period.to === null || period.to > last.to)) last.to = period.to;
    } else out.push({ ...period });
  }
  return out;
}

function dedupeNotices(notices) {
  const seen = new Set();
  return notices.filter((notice) => {
    const key = JSON.stringify(notice);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }); // 32 件で黙って切らない。多すぎる店は lib の検査（writeLines）でその店だけ conversion_error になる
}

// 期間の外の表（base）と "?" の期間を合わせた schedule の部分
const part = (base, periods) => ({ base, periods: periods.map((period) => ({ ...period })) });

// ---- 古い形の表（v2 の結果から） ----

// v2 の行の days を、v3 の曜日の表記にする。v2 が「平日」と名づけた列は、公式の列の曜日（祝前・祝を含む。explicitDays で
// 添えた columnDays）で書く（「月～金・祝前」を rest にすると祝前の印が消える。ILIFE-02）
const v3Days = (days) => (days ?? []).map((row) => (row.columnDays ? { ...row, day: row.columnDays } : row));

// v2 の 1 つの表（band: '30分'）の plans を v3 の表にする。{ table } か { detail }
function tableFromV2(plans, { customers } = {}) {
  const items = [];
  for (const plan of plans ?? []) {
    if (plan.name !== '30分') return { detail: `v2-plan ${plan.name}` };
    const window = parseWindow(plan.hours);
    if (!window || window.from === 'OPEN' || window.to === 'CLOSE') return { detail: `v2-hours ${plan.hours}` };
    items.push({ plan, window });
  }
  if (!items.length) return { detail: 'v2-no-plan' };
  items.sort((a, b) => a.window.from.localeCompare(b.window.from));
  const columns = customers ?? (() => {
    const present = presentCustomers(items.flatMap((item) => item.plan.days));
    return present.length ? present : ['会員', '一般'];
  })();
  const out = { customers: columns, bands: [], plans: [] };
  for (const [band, { plan, window }] of items.entries()) {
    const rows = rowsFromV2(v3Days(plan.days), columns);
    if (!rows) return { detail: `v2-days ${plan.days.map((day) => day.day).join('/')}` };
    const entry = {
      kind: 'unit', name: '30分', category: 'slot', band, unit: 30, rows,
    };
    const last = parseLastEntry(plan.last_entry ?? '', window);
    if (last === undefined) entry.last_entry = '?';
    else if (last !== null) entry.last_entry = last;
    out.bands.push(window);
    out.plans.push(entry);
  }
  return { table: out };
}

// ---- 古い形の表の注記（v2 は帯の時刻の右の注記だけを読む。「≪室料 30分≫」の見出しの行の備考と、表の下の ※ の文は v3 で読む） ----

// 1 ページの注記の文。{ text, place: 'header'（30 分の見出しの行の備考）| 'footer'（※ で始まる行） }。※ で文に分ける
export function oldNoteSentences(raw) {
  const tokens = visibleTokens(raw);
  if (!tokens) return [];
  const out = [];
  for (const line of linesOf(tokens)) {
    const texts = line.tokens.map((token) => token.text);
    const at = texts.findIndex((text) => /30分≫$/.test(text));
    let body = null;
    let place = 'footer';
    if (at >= 0) {
      const end = texts.findIndex((text, index) => index > at && text.startsWith('≪'));
      body = texts.slice(at + 1, end < 0 ? undefined : end).join('');
      place = 'header';
    } else if (texts[0].startsWith('※')) body = texts.join('');
    if (!body) continue;
    for (const part of body.split('※')) {
      const text = part.replace(/^備考欄/, '').replace(/[。.]+$/, '');
      if (text) out.push({ text, place });
    }
  }
  return out;
}

// 30 分の料金に関わらない決まった文
const OLD_KNOWN_NOTES = [
  /^ご利用は1時間からとなります。?(?:\(延長は30分単位で可能\))?$/, // min_stay（v2 が読む）
  /^混雑時には、?ご利用時間(?:・組数)?を?制限させていただく場合がございます。?(?:\(フリータイム?(?:・まふ)?を除く\))?$/, // 「フリータイ」（ムが抜けた）も同じ
  /^その他、?ご不明な点(?:や各キャンペーンの詳細)?は、?(?:公式HPまたは、?)?店頭スタッフへ(?:お気軽に)?お問い?合わせ(?:ください|下さい)$/,
  /^掲載の価格は、?20\d{2}\/\d{1,2}\/\d{1,2}時点のものです$/,
  /^記載したい事項が無ければ未記入にしてください$/, // 備考欄の書き方の見本が残ったもの
  /^(?:ご入室後|途中から)のコース変更は(?:原則として)?(?:出来|でき)ません(?:のでご了承ください)?$/,
  /^ご退出10分前のお電話はございません。?伝票のご退出時間をご確認ください$/,
  /^家族割りは保護者様とご一緒にご利用される中・小学生の室料が無料となります$/, // 中学生以下（アプリの区分に無い）
  /^(?:ワンドリンク:)?451円(?:\(税込\))?以上のドリンク(?:必須)?$/, // common の order_min_yen と同じ
  /^12:00以降の延長に関しましては通常料金が加算されます$/, // 朝うたの後は 30 分の料金（表のとおり）
  /^お1人様でご利用の場合、?非会員様での御利用の、?「一律価格」はご利用で一度のみのお支払いでございます$/, // v2 の flat
  // 会員だけの利用の文。30 分の表に一般の金額が載っていれば、それは 30 分の話ではない（載っていなければ一般の列は無い）
  /^(?:アプリ)?会員様?(?:限定|のみ)の?(?:コース|サービス)?(?:です|となります)?$/,
  /^会員証が必要となります$/,
  /^非会員の方は通常の時間制でのご案内となります$/, // 非会員は 30 分の料金（表のとおり）
];
// 1 名様が通常の表と同じ金額（v2 の soloIsGeneral が一般の欄を 1 名様の表にする）
const OLD_SOLO_GENERAL = /^(?:お1人様料金は|お1人様でご利用の場合は、?)一般料金と同額です$|^お1人様・非会員様は一般料金となります$/;
// 1 名様は料金が違うかもしれない（1 名様の表も一律価格も無ければ 1 名様は "?"。v2 の soloDiffers と同じ）
const OLD_SOLO_HEDGE = /^お1人様でご利用の場合は、?料金が異なる場合がございます$/;
// 1 名様の料金は別のページ（1 名様の表）にあるという文。1 名様の表を読めたときだけ、その表が 1 名様の料金（読めなければ 1 名様は "?"）
const OLD_SOLO_PAGE = /^お1人様でご利用の場合は、?次のページをご覧ください$|^こちらはお1人様でご利用の場合の料金でございます$/;
// 非会員は料金が違う（かもしれない）。一般の列は "?" にする（会員の金額には関わらない）
const OLD_NON_MEMBER = /^非会員でご利用の場合は、?料金が異な(?:ります|る場合がございます)$/;
// 1 名様の料金を変えないと書いた文・表の金額が 1 人あたりだと書いた文（CONV2-04）。1 名様を不明にしない（30 分の料金にも関わらない）
const OLD_SOLO_SAME = /^表記は全て税込かつ、?お一人様あたりの(?:室料)?価格です$|^(?:非会員・)?1名様割増料金はございません$|^お1人様でご利用の場合でも、?お?料金は異なりません$/;
// 載せないプランだけの話（文の頭がプランの名前）
const OLD_OTHER_PLAN = /^(?:朝うた|ZEROカラ|まふ|小中学生|(?:昼|夜|深夜|週末)?フリー|\d時間パック)/;
const OLD_SOLO_WORD = /1人|1名|一人|ひとり|名様[~〜]|名様以上|名様から/;
const OLD_DRINK_WORD = /ドリンク|DB/;
// 30 分の料金・利用のしかたに関わるかもしれない語（知らない文にあれば読まない）
const OLD_RISK_WORD = /時間|料金|価格|室料|円|\+\d|割増|加算|延長|となります|ご案内|適用|限定|のみ|OPEN|CLOSE|閉店|営業|受付|\d{1,2}:\d{2}|\d{1,2}時/;

const clockMinutes = (text) => {
  const m = /^(翌)?(\d{1,2})(?::(\d{2})|時)$/.exec(text);
  return m ? (m[1] ? 1440 : 0) + Number(m[2]) * 60 + Number(m[3] ?? 0) : null;
};

// 曜日と時刻だけの文（「※週末は7:00~12:00」「月~金8:30からになります」）で、最初の時刻が 30 分の最初の帯の始まりより前、
// どの時刻も正午（帯の始まりが正午より後ならその始まり）までなら、朝うたなど 30 分の帯より前の時間の話
function beforeSlots(text, firstStart) {
  const times = [...text.matchAll(/翌?\d{1,2}(?::\d{2}|時)/g)].map((match) => clockMinutes(match[0]));
  if (!times.length || times.some((value) => value === null || value > Math.max(firstStart, 720)) || !(times[0] < firstStart)) return false;
  const rest = text.replace(/翌?\d{1,2}(?::\d{2}|時)/g, '')
    .replace(/週末|平日|祝前日?|祝日?|曜日?|[月火水木金土日朝]|[~〜・、,()]|は|から|になります|となります|OPEN|まで|最終受付/g, '');
  return rest === '';
}

// 注記の文を分ける。null（30 分の料金に関わらない）か 'solo_general'・'solo_hedge'・'solo_page'・'solo'・'drink'・'non_member'・'unclear'
export function classifyOldNote(text, firstStart) {
  if (OLD_KNOWN_NOTES.some((pattern) => pattern.test(text))) return null;
  if (OLD_SOLO_PAGE.test(text)) return 'solo_page';
  if (OLD_SOLO_GENERAL.test(text)) return 'solo_general';
  if (OLD_SOLO_HEDGE.test(text)) return 'solo_hedge';
  if (OLD_NON_MEMBER.test(text)) return 'non_member';
  if (OLD_SOLO_SAME.test(text)) return null;
  if (OLD_OTHER_PLAN.test(text) && !/時間以上|30分|通常料金|一般料金/.test(text)) return null;
  if (/朝うた/.test(text) && !OLD_SOLO_WORD.test(text) && !/時間以上|30分|通常料金|一般料金|円/.test(text)) return null;
  if (OLD_SOLO_WORD.test(text)) return 'solo';
  if (OLD_DRINK_WORD.test(text)) return 'drink';
  if (beforeSlots(text, firstStart)) return null;
  return OLD_RISK_WORD.test(text) ? 'unclear' : null;
}

// 1 名様の表（v2 の solo）を、通常の表と同じ時間帯の完全な表にする。1 名様の欄の無い時間帯は "?"（v2 は通常の料金を使うが、根拠が無い）
function soloTableFromV2(soloPlans, regular) {
  const table = { customers: regular.customers, bands: regular.bands.map((band) => ({ ...band })), plans: [] };
  for (const [index, plan] of regular.plans.entries()) {
    const source = (soloPlans ?? []).find((item) => {
      const window = parseWindow(item.hours);
      return window && window.from === regular.bands[index].from && window.to === regular.bands[index].to;
    });
    let rows;
    if (source) {
      rows = rowsFromV2(v3Days(source.days), regular.customers);
      if (!rows) return null;
    } else {
      rows = [{ label: '1名様の料金は公式の表に無い', days: [...WEEK], prices: regular.customers.map(() => '?') }];
    }
    table.plans.push({ ...plan, rows });
  }
  return table;
}

function feesFromFlat(flat) {
  if (!flat) return null;
  const fees = [];
  // v2 の flatCharge と同じ: 1 人のとき、または非会員（会員・学生会員でない区分）のとき、1 回の利用で 1 度だけ掛かる。30 分の料金だけに掛かる
  if (Number.isInteger(flat.solo)) {
    fees.push({ code: 'flat', text: '一律価格（1名様）', per: 'person_visit', amount: flat.solo, when: { people: 1 }, applies_to: ['unit'] });
  }
  if (Number.isInteger(flat.general)) {
    fees.push({ code: 'flat', text: '一律価格（非会員）', per: 'person_visit', amount: flat.general, when: { customers: ['学生', 'シニア', '一般'] }, applies_to: ['unit'] });
  }
  return fees.length ? fees : null;
}

function rowFromV2(id, shop, converted, readDay, cautions) {
  const odd = implausiblePrice(converted);
  if (odd) return unknown(id, 'implausible', odd);
  const regular = tableFromV2(converted.regular?.[0]?.plans);
  if (!regular.table) return unknown(id, 'conversion_error', regular.detail);
  // 料金表の注記（CONVB-01・CONVB-02）。30 分の料金を変えるかもしれない知らない文があれば読まない。
  // 1 名様の知らない文は 1 名様だけを "?"、飲み物の知らない文は飲み物の条件だけを不明にする
  const firstStart = clockMinutes(regular.table.bands[0].from);
  const notes = (shop.tables ?? []).filter((raw) => raw?.length).flatMap(oldNoteSentences)
    .map((note) => ({ ...note, kind: classifyOldNote(note.text, firstStart) }));
  const soloUnknown = notes.some((note) => note.kind === 'solo' || (note.kind === 'solo_page' && !converted.solo?.length));
  const drinkUnknown = notes.some((note) => note.kind === 'drink');
  const tables = [regular.table];
  let soloIndex = null;
  if (converted.solo?.length && !soloUnknown) {
    const solo = soloTableFromV2(converted.solo[0].plans, regular.table);
    if (!solo) return unknown(id, 'conversion_error', 'v2-solo');
    tables.push(solo);
    soloIndex = 1;
  }
  const splitNotice = splitDateNotice(shop);
  if (splitNotice) return unknown(id, 'notice_unclear', `notice-date-gap ${shown(splitNotice)}`);
  const notice = periodsFromNotices(shop, readDay);
  if (notice.reason) return unknown(id, notice.reason, notice.detail);
  const caution = cautionsOfHedges(notice.hedgeTexts);
  if (caution.undatable) return unknown(id, 'period_undatable', `notice-undated ${caution.undatable}`);
  const unclear = notes.find((note) => note.kind === 'unclear');
  if (unclear) return unknown(id, 'notice_unclear', `table-note ${unclear.text}`);
  // 非会員の料金が違うと書いてあれば、一般の列の金額を出さない
  if (notes.some((note) => note.kind === 'non_member')) {
    for (const table of tables) {
      const column = table.customers.indexOf('一般');
      if (column < 0) continue;
      for (const plan of table.plans) for (const item of plan.rows) item.prices[column] = '?';
    }
  }
  // 日付の無い断り書きの時期は、通常の表（base が番号の part）にだけ、注意する幅を不明の期間にして足す（lib の addCautionPeriods）
  const readDate = fromDayNumber(readDay);
  const withCautions = (list, base) => addCautionPeriods(list, base, caution.ids, cautions, readDate);
  const row = { id, status: 'priced', tables, schedule: { regular: part(0, withCautions(notice.periods, 0)) } };
  if (soloIndex !== null) row.schedule.solo = part(soloIndex, withCautions(notice.periods, soloIndex));
  // 「お1人様でご利用の場合は、料金が異なる場合がございます」は、v2 の soloDiffers（表の文字を描かれた順につないだ文で探す）に
  // 頼らず、行ごとに並べ直した注記の文でも見る（文字の描かれる順が変わっても 1 名様に通常の表を出さない）。一律価格があれば v2 と同じく除く。
  // 「お1人様料金は一般料金と同額です」の店で 1 名様の表ができなかった（v2 が文を見つけられなかった）ときも 1 名様は "?"
  else if (converted.soloDiffers || soloUnknown
    || (!converted.flat && notes.some((note) => note.kind === 'solo_hedge' || note.kind === 'solo_general'))) {
    row.schedule.solo = part('?', []);
  }
  const fees = feesFromFlat(converted.flat);
  if (fees) {
    row.fees = fees;
    if (fees.length > 1) row.fee_overlap = '?';
  }
  // v2 の drink は店の表全体の文（ワンドリンクオーダー制）から決まり、全プランで同じ
  if (!drinkUnknown && converted.regular[0].plans.some((plan) => plan.drink === '1ドリンク別')) {
    row.order_requirements = [{ ...ONE_DRINK }];
    row.drink_bar = false;
  } else {
    row.order_requirements = unknownOrder();
    row.drink_bar = '?';
  }
  if (converted.minStay) row.min_stay = converted.minStay;
  if (notice.notices.length) row.notices = notice.notices;
  if (caution.ids.length) row.notes = caution.texts.slice(0, 32);
  return row;
}

// ---- 新しい形（カレンダーとパターンの表） ----

const isCalendarNotice = (notice) => String(notice?.text ?? '').includes('特別料金表カレンダー');
const hasPatternText = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '').includes('パターンごと料金');
const hasPatternTable = (raw) => (raw ?? []).some((token) => norm(token[0]).includes('パターンごと料金'));

// パターンの表の金額は会員の金額。一般（非会員）の金額は表に無いので、注記の有無にかかわらず "?"（CONVB-07。推測で埋めない）
function patternTable(read, label) {
  const index = read.columns.indexOf(label);
  if (index < 0) return null;
  if (read.rows.some((row) => row.cells[index] === undefined)) return null;
  const bands = read.rows.map((row) => row.window);
  return {
    customers: ['会員', '一般'],
    bands,
    plans: read.rows.map((row, band) => ({
      kind: 'unit', name: '30分', category: 'slot', group: row.group, band, unit: 30,
      rows: [{ label: '全日', days: [...WEEK], prices: [row.cells[index], '?'] }],
    })),
  };
}

function rowFromCalendar(id, shop, readDay) {
  const pages = (shop.tables ?? []).filter((raw) => raw?.length);
  const patternPages = pages.filter(hasPatternTable);
  if (!patternPages.length) return unknown(id, 'unreadable', 'calendar-without-pattern-table');
  // 古い形の表が混ざっていれば、どちらがいつの料金か分からない
  if (patternPages.length !== pages.length) return unknown(id, 'unreadable', 'calendar-with-other-table');
  const reads = [];
  for (const raw of patternPages) {
    const read = readPatternTable(raw);
    if (read.reason) return unknown(id, read.reason, read.detail);
    reads.push(read);
  }
  // 同じ種類（全員・2名様以上・1名様）の表が 2 ページにまたがるときは、列が重ならず、行の時間帯が同じこと
  const merged = {};
  for (const read of reads) {
    const kind = read.kind === 'all' ? 'group' : read.kind;
    const prev = merged[kind];
    if (!prev) {
      merged[kind] = { ...read, all: read.kind === 'all' };
      continue;
    }
    if (prev.all !== (read.kind === 'all') || read.columns.some((label) => prev.columns.includes(label))) return unknown(id, 'unreadable', 'pattern-pages');
    const same = prev.rows.length === read.rows.length && prev.rows.every((row, i) => row.group === read.rows[i].group
      && row.window.from === read.rows[i].window.from && row.window.to === read.rows[i].window.to);
    if (!same) return unknown(id, 'unreadable', 'pattern-pages-rows');
    merged[kind] = {
      ...prev,
      columns: [...prev.columns, ...read.columns],
      rows: prev.rows.map((row, i) => ({ ...row, cells: [...row.cells, ...read.rows[i].cells] })),
      flags: [...new Set([...prev.flags, ...read.flags])],
      requirement: prev.requirement ?? read.requirement,
      minStay: Math.max(prev.minStay, read.minStay),
    };
  }
  const group = merged.group;
  if (!group) return unknown(id, 'unreadable', 'pattern-only-solo');
  const requirements = [group.requirement, merged.solo?.requirement].filter(Boolean);
  if (new Set(requirements.map((item) => JSON.stringify(item))).size > 1) return unknown(id, 'notice_unclear', 'pattern-requirements-differ');

  // カレンダー: 料金表と同じページなら座標で、ほかは文字の並びで
  const calendarNotice = (shop.notices ?? []).find(isCalendarNotice);
  const reference = jstDate(shop.checked_at ?? 0);
  const onTable = pages.find((raw) => (raw ?? []).some((token) => norm(token[0]) === '特別料金表カレンダー'));
  const calendar = onTable ? readCalendarTokens(onTable, reference) : readCalendarText(calendarNotice.text, reference);
  if (calendar.reason) return unknown(id, calendar.reason, calendar.detail);
  // カレンダーの下の知らない文が料金・休業に触れていれば、パターンの金額が当たるか分からない
  const calendarNote = calendar.notes.find(calendarNoteTouches);
  if (calendarNote) return unknown(id, 'notice_unclear', `calendar-note ${calendarNote}`);
  // カレンダーの下に営業時間を時刻つきで書いた店は、表の時間帯が営業時間より広いことがある（千葉中央店: 平日は 14 時開店なのに、
  // 表の昼の帯は 11:00 から）。営業していない時間に金額を置かないよう、読まない（営業時間を読んで帯を切ることはしない。推測になる）
  const hoursNote = calendar.notes.find((text) => /営業時間/.test(noticeText(text)) && /\d/.test(noticeText(text)));
  if (hoursNote) return unknown(id, 'notice_unclear', `calendar-hours ${hoursNote}`);

  // 表: パターンごと（全員か 2名様以上）と、1名様のパターンの表
  // カレンダーに出てくるパターンの表だけを作る（指されない表は誤り）
  const used = new Set(calendar.days.map((day) => day.label).filter(Boolean));
  const raw = [];
  const regularOf = new Map();
  for (const label of group.columns.filter((item) => used.has(item))) {
    const table = patternTable(group, label);
    if (table) regularOf.set(label, raw.push(table) - 1);
  }
  const soloOf = new Map();
  if (merged.solo) {
    for (const label of merged.solo.columns.filter((item) => used.has(item))) {
      const table = patternTable(merged.solo, label);
      if (table) soloOf.set(label, raw.push(table) - 1);
    }
  }
  if (!raw.length) return unknown(id, 'unreadable', 'pattern-not-in-calendar');
  const { tables, index } = dedupeTables(raw);

  const splitNotice = splitDateNotice(shop, isCalendarNotice);
  if (splitNotice) return unknown(id, 'notice_unclear', `notice-date-gap ${shown(splitNotice)}`);
  const notice = periodsFromNotices(shop, readDay, {
    skip: isCalendarNotice,
    calendar: { first: dayNumber(calendar.days[0].date), last: dayNumber(calendar.days.at(-1).date) },
  });
  if (notice.reason) return unknown(id, notice.reason, notice.detail);

  // カレンダーの範囲に掛かる告知で、料金・休業の語があるものの日は "?"
  const touched = notice.inCalendar.filter((span) => calendarNoteTouches(span.text));
  const daysFor = (map) => calendar.days.map(({ date, label }) => {
    const n = dayNumber(date);
    if (touched.some((span) => span.start <= n && n <= span.end)) {
      return { date, table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' };
    }
    if (label === null) return { date, table: '?', label: '特別料金表カレンダー（読めない日）', reason: 'period_unknown' };
    if (!map.has(label)) return { date, table: '?', label: `${label === '通常' ? '通常' : `パターン${label}`}（公式の料金表に無い）`, reason: 'period_unknown' };
    return { date, table: index[map.get(label)], label: label === '通常' ? '通常' : `パターン${label}` };
  });
  const after = addDays(calendar.days.at(-1).date, 1);
  const tail = { from: after, to: null, table: '?', label: '特別料金表カレンダーの外', reason: 'calendar_end' };
  const schedule = { regular: { base: '?', periods: [...periodsFromDays(daysFor(regularOf)), tail] } };
  if (merged.solo) schedule.solo = { base: '?', periods: [...periodsFromDays(daysFor(soloOf)), { ...tail }] };
  else if (group.flags.includes('nonMemberSolo') || group.flags.includes('soloDiffers') || !group.all) schedule.solo = { base: '?', periods: [] };
  // 告知で "?" にした日だけを指していた表は外す（どの schedule からも指されない表は検査に通らない）
  const usedTables = [...new Set(Object.values(schedule).flatMap((item) => item.periods.map((period) => period.table))
    .filter(Number.isInteger))].sort((a, b) => a - b);
  if (!usedTables.length) return unknown(id, 'notice_unclear', 'calendar-all-days-noticed');
  for (const item of Object.values(schedule)) {
    for (const period of item.periods) if (Number.isInteger(period.table)) period.table = usedTables.indexOf(period.table);
  }

  const row = { id, status: 'priced', tables: usedTables.map((at) => tables[at]), schedule };
  const requirement = requirements[0];
  if (requirement?.order) row.order_requirements = [requirement.order];
  if (requirement?.fee) row.fees = [requirement.fee];
  // ワンドリンク制は false。ドリンク（バー）オプション制・条件の書いていない表は "?"。義務も料金も書いていなければ注文の義務も分からない
  row.drink_bar = ['one_drink', 'one_order'].includes(requirement?.order?.code) ? false : '?';
  if (!requirement?.order && !requirement?.fee) row.order_requirements = unknownOrder();
  const minStay = Math.max(group.minStay, merged.solo?.minStay ?? 0);
  if (minStay) row.min_stay = minStay;
  row.notices = dedupeNotices([
    { text: shown(calendarNotice?.text ?? '特別料金表カレンダー'), from: calendar.days[0].date, to: calendar.days.at(-1).date },
    ...notice.notices,
  ]);
  return row;
}

// ---- 期間の列の表（2026-12） ----
// 年末年始などに、30 分の行の列の見出しを曜日（「月～金・祝前」）ではなく期間（「12月11日～12月25日」「12月26日～1月11日」）にした表。
// v2 の読み方は曜日の見出しが無いので no-day-heads で読まない。v3 は見出しの期間ごとに、その期間の見出しを「全日」にし、ほかの期間の
// 見出しとその列の金額を消した写しを作り、古い形の表の読み方（v2 の convertManeki と rowFromV2）をそのまま通す（帯の注記・最終受付・
// 金額の幅・見出しと金額の数の照合・表の注記・告知の検査を省かない）。期間の表は、その期間の日にだけ置く。
// 期間の外は "?"（その PDF に通常の表は無い。base "?"）。読めない期間・金額の検査に通らない期間は "?"。
// 表から決まらない形は店ごと読まない: 見出しの行に期間と曜日が混ざる（日野駅前店の夜の 1 名様が「月～木」「金・祝前・土・日・祝」）、
// 期間ごとに読んだ表に曜日の行（別の帯の曜日の見出し）が残る（range-columns-mixed）。1 名様の欄が一部の期間にしか無ければ、
// 欄の無い期間の 1 名様は "?"（SPEC 5.8: 店に 1 名様の料金があるのに、ある期間に 1 名様の欄が無ければ、その期間の solo は "?"）。
// 年は表の日（PDF の日付、無ければ読んだ日）に最も近い年。表の下の「YYYY/M/D時点」を基準にしても同じ年になることを確かめる。
const RANGE_HEAD = /^(\d{1,2})月(\d{1,2})日[~〜](\d{1,2})月(\d{1,2})日$/;
const RANGE_IN_TEXT = /(?<=^|\s)(\d{1,2})月(\d{1,2})日[~〜](\d{1,2})月(\d{1,2})日(?=\s|$)/g;
const RANGE_PIECE = /^(?:[\d,]+|未実施)$/; // 金額のマスの文字（切れた「1」「,485」を含む）
const RANGE_PRICE = /^(?:\d{1,3}(?:,\d{3})*|未実施)$/; // つないだ金額のマス（v2 の PRICE と CLOSED）
const RANGE_AS_OF = /(20\d{2})\/(\d{1,2})\/(\d{1,2})時点/;
const RANGE_GAP = 40; // v2 の COLUMN_GAP と同じ（金額と見出しの中心がこれより離れていれば別の列）
const RANGE_ROW = 40; // 見出しの行から、その下の金額の行までの高さの上限（v2 の priceRow の label.bottom + 40 と同じ幅）
const RANGE_NEAR = 92; // 表の日から期間までの日数の上限。これより離れた期間は年を決められないとみなす
const RANGE_LONGEST = 92; // 1 つの期間の日数の上限
const RANGE_SAME = ['order_requirements', 'drink_bar', 'min_stay', 'fees', 'fee_overlap', 'notes', 'notices'];
const pad2 = (value) => String(value).padStart(2, '0');
// 見出しの期間の比べる形（「〜」「～」「~」をそろえ、数字の先頭の 0 を外す）。期間の見出しでなければ null
const rangeKey = (text) => {
  const match = RANGE_HEAD.exec(norm(text));
  return match ? `${Number(match[1])}月${Number(match[2])}日~${Number(match[3])}月${Number(match[4])}日` : null;
};

// 「12月26日~1月11日」→ { from, to, start, end }（start・end は日の番号）。年の無い日付は reference（日の番号）に最も近い年の期間。
// 終わりの月日が始まりより前なら終わりは翌年。決められなければ null
function rangeDays(key, reference, near = RANGE_NEAR) {
  const [m1, d1, m2, d2] = RANGE_HEAD.exec(key).slice(1).map(Number);
  const year = Number(fromDayNumber(reference).slice(0, 4));
  let best = null;
  for (const start of [year - 1, year, year + 1]) {
    const end = m2 * 100 + d2 < m1 * 100 + d1 ? start + 1 : start;
    const from = `${start}-${pad2(m1)}-${pad2(d1)}`;
    const to = `${end}-${pad2(m2)}-${pad2(d2)}`;
    if (!isDate(from) || !isDate(to)) continue;
    const [a, b] = [dayNumber(from), dayNumber(to)];
    const distance = reference < a ? a - reference : reference > b ? reference - b : 0;
    if (!best || distance < best.distance) best = { from, to, start: a, end: b, distance };
  }
  if (!best || best.distance > near || best.end - best.start + 1 > RANGE_LONGEST) return null;
  return { from: best.from, to: best.to, start: best.start, end: best.end };
}

const rangeTokens = (raw) => raw.map((token, index) => ({ index, text: norm(token[0]), key: rangeKey(token[0]), left: token[1], top: token[2], right: token[3], bottom: token[4] }));
const centerOfY = (token) => (token.top + token.bottom) / 2;

// 期間の見出しと同じ行に曜日の見出しがあるか
function rangeMixed(pages) {
  return pages.some((raw) => {
    const tokens = rangeTokens(raw);
    const heads = tokens.filter((token) => token.key);
    return tokens.some((token) => !token.key && parseDays(token.text)
      && heads.some((head) => Math.abs(centerOfY(head) - centerOfY(token)) < 4));
  });
}

// 1 ページの期間の見出しと金額のマス。cells は、v2 の joinNumbers と同じ決まりでつないだ塊（「1」「,485」）のうち、つないだ形が
// 金額か「未実施」のもの。lines は期間の見出しの行ごとの { heads, row }。row は見出しの行の下の最初の金額の行（見出しの下端から
// RANGE_ROW 以内で、行の高さの差 7 以内。v2 の priceRow と同じ）のマス。columns は列の見出し（その行に横に重なるマスがあり、
// 見出しとそのマスのあいだに、どちらかと横に重なる別の文字が無い見出し。あいだに曜日の見出しや別の塊の行があれば列とみなさない）
function rangeLayout(raw) {
  const tokens = rangeTokens(raw);
  const heads = tokens.filter((token) => token.key);
  const groups = [];
  for (const token of tokens.filter((item) => RANGE_PIECE.test(item.text)).sort((a, b) => a.left - b.left)) {
    const group = token.text !== '未実施' && groups.find((items) => {
      const last = items.at(-1);
      return last.text !== '未実施' && Math.abs(centerOfY(last) - centerOfY(token)) < 6 && token.left - last.right > -2 && token.left - last.right < 4;
    });
    if (group) group.push(token);
    else groups.push([token]);
  }
  const cells = groups.map((items) => ({
    items, text: items.map((token) => token.text).join(''),
    left: Math.min(...items.map((token) => token.left)), right: Math.max(...items.map((token) => token.right)),
    top: Math.min(...items.map((token) => token.top)), bottom: Math.max(...items.map((token) => token.bottom)),
  })).filter((cell) => RANGE_PRICE.test(cell.text));
  const lines = [];
  for (const head of heads) {
    const line = lines.find((item) => Math.abs(centerOfY(item.heads[0]) - centerOfY(head)) < 4);
    if (line) line.heads.push(head);
    else lines.push({ heads: [head], row: [] });
  }
  const overlaps = (a, b) => Math.min(a.right, b.right) > Math.max(a.left, b.left);
  const columns = new Set();
  for (const line of lines) {
    const bottom = Math.max(...line.heads.map((head) => head.bottom));
    const below = cells.filter((cell) => cell.top > bottom - 1 && cell.top - bottom < RANGE_ROW);
    if (!below.length) continue;
    const first = Math.min(...below.map(centerOfY));
    line.row = below.filter((cell) => Math.abs(centerOfY(cell) - first) < 7);
    for (const head of line.heads) {
      const direct = (cell) => overlaps(head, cell) && !tokens.some((token) => token.index !== head.index && !cell.items.includes(token)
        && token.top >= head.bottom - 1 && token.bottom <= cell.top + 1 && (overlaps(token, head) || overlaps(token, cell)));
      if (line.row.some(direct)) columns.add(head.index);
    }
  }
  return { heads, lines, columns, overlaps };
}

// keep の期間だけを残した PDF の文字の並び。keep の見出しは「全日」、ほかの期間の見出しと、その見出しの列の 30 分の金額を消す。
// 消す金額は、期間の見出しの行の下の最初の金額の行（rangeLayout の row）にあって、中心が最も近い見出しがほかの期間で、
// その見出しと横に重なる金額のマスだけ（帯の注記の「+110」などの数字は消さない）。切れた金額は塊ごと消す（片方だけ消すと別の金額になる）
function rangeVariant(pages, keep) {
  return pages.map((raw) => {
    const { lines, overlaps } = rangeLayout(raw);
    const drop = new Set();
    for (const line of lines) {
      for (const cell of line.row) {
        const near = line.heads.reduce((best, head) => (Math.abs(centerX(head) - centerX(cell)) < Math.abs(centerX(best) - centerX(cell)) ? head : best));
        if (near.key !== keep && overlaps(near, cell) && Math.abs(centerX(near) - centerX(cell)) < RANGE_GAP) for (const token of cell.items) drop.add(token.index);
      }
    }
    return raw.flatMap((token, index) => {
      const key = rangeKey(token[0]);
      if (key) return key === keep ? [['全日', ...token.slice(1)]] : [];
      return drop.has(index) ? [] : [token];
    });
  });
}

// 料金表のページの文（notices の table: true。PDF のページの文字を空白でつないだもの）から、表の見出しの期間の文字を、
// 見出しの数だけ消す（counts: 期間 → 表の中の見出しの数）。消すのは前後が空白か文の端の、期間だけの文字（見出しの文字そのもの）。
// 見出しは表そのものの期間なので告知の期間として読まない（読むと、表を載せた日より前に始まる期間として店ごと period_no_table になる）。
// 見出しより多く出てくる同じ期間の文字、文の中の期間（「12月26日～1月11日は…」）、料金表でないページの文と店ページのお知らせは、
// そのまま告知として読む
function withoutRangeHeads(notices, counts) {
  const left = new Map(counts);
  return (notices ?? []).map((notice) => {
    if (!notice?.table || typeof notice.text !== 'string') return notice;
    const text = notice.text.normalize('NFKC').replace(RANGE_IN_TEXT, (match) => {
      const key = rangeKey(match);
      if (!left.get(key)) return match;
      left.set(key, left.get(key) - 1);
      return ' ';
    });
    return { ...notice, text };
  });
}

// 期間ごとに読んだ v2 の表が、どの帯も「全日」の 1 行だけか（期間の列の下に、別の帯の曜日の見出しが残っていない）
const allDaysOnly = (converted) => [...(converted.regular ?? []), ...(converted.solo ?? [])]
  .every((table) => table.plans.every((plan) => plan.days.length === 1 && plan.days[0].day === '全日'));

// 表の下の「＊掲載の価格は、2026/12/11時点のものです」の日（日の番号）。無ければ null
function asOfDay(pages) {
  const text = norm(pages.flatMap((raw) => raw.map((token) => token[0])).join(''));
  const match = RANGE_AS_OF.exec(text);
  if (!match) return null;
  const date = `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`;
  return isDate(date) ? dayNumber(date) : null;
}

// 期間の列の表の店の行。期間の見出しが無ければ null（呼んだ側が元の理由で unknown にする）
function rowFromRangeColumns(id, shop, readDay, looks, cautions) {
  const pages = (shop.tables ?? []).filter((raw) => raw?.length);
  const counts = new Map();
  let stray = null;
  for (const raw of pages) {
    const { heads, columns } = rangeLayout(raw);
    for (const head of heads) {
      if (columns.has(head.index)) counts.set(head.key, (counts.get(head.key) ?? 0) + 1);
      else stray ??= head.key;
    }
  }
  if (!counts.size && !stray) return null;
  // 列の見出しでない期間だけの文字（題・注記の行の期間など）は、何の期間か表から決まらない（消しても告知として読んでも誤りうる）
  if (stray) return unknown(id, 'unreadable', `range-columns-stray ${stray}`);
  const reference = pdfDay(shop) ?? readDay;
  const asOf = asOfDay(pages);
  const ranges = [];
  for (const key of counts.keys()) {
    const days = rangeDays(key, reference);
    if (!days) return unknown(id, 'unreadable', `range-columns-date ${key}`);
    // 表の文の「時点」の日から決めても同じ年か（古い中身の PDF の日付が新しくなったときに、前の年の表を次の年の期間に置かない）
    // （「時点」の日からは年だけを決める。近さの上限は掛けない）
    if (asOf !== null && rangeDays(key, asOf, Infinity)?.from !== days.from) return unknown(id, 'unreadable', `range-columns-year ${key}`);
    ranges.push({ key, ...days });
  }
  ranges.sort((a, b) => a.start - b.start);
  if (ranges.some((range, i) => i > 0 && range.start <= ranges[i - 1].end)) return unknown(id, 'unreadable', 'range-columns-overlap');
  if (rangeMixed(pages)) return unknown(id, 'unreadable', 'range-columns-mixed');
  // 読んだ日にはどの期間も終わっていた（公式が期間の後も古い表を載せている）: 使える表が無い（SPEC 5.8 の「終わった項目」と同じ）
  if (ranges.every((range) => range.end < readDay)) return unknown(id, 'period_no_table', `range-columns-ended ${ranges.at(-1).key}`);
  const notices = withoutRangeHeads(shop.notices, counts);
  const parts = [];
  for (const range of ranges) {
    const tables = rangeVariant(pages, range.key);
    const converted = convertManeki(tables, { ...shop, notices: [], news: [] }, {
      today: fromDayNumber(readDay), commonLooks: looks, explicitDays: true, soloColumns: true,
    });
    if (converted.reason === 'tax-excluded') return unknown(id, 'tax_excluded', converted.reason);
    if (converted.reason) {
      parts.push({ range, failed: converted.reason });
      continue;
    }
    if (!allDaysOnly(converted)) return unknown(id, 'unreadable', 'range-columns-mixed');
    const row = rowFromV2(id, { ...shop, tables, notices }, converted, readDay, cautions);
    // その期間の金額だけの問題（金額の幅・表の形）はその期間を "?"。告知・注記の理由は店全体のことなので店を unknown
    if (row.status !== 'priced') {
      if (row.reason === 'implausible' || row.reason === 'conversion_error') parts.push({ range, failed: `${row.reason} ${row.detail}` });
      else return row;
      continue;
    }
    parts.push({ range, row });
  }
  const done = parts.filter((item) => item.row);
  if (!done.length) return unknown(id, 'unreadable', `range-columns ${parts.map((item) => `${item.range.key}: ${item.failed}`).join(' / ')}`);
  const sameKey = (row) => JSON.stringify(RANGE_SAME.map((key) => row[key] ?? null));
  if (new Set(done.map((item) => sameKey(item.row))).size > 1) return unknown(id, 'unreadable', 'range-columns-differ');
  const raw = [];
  for (const item of done) {
    item.offset = raw.length;
    raw.push(...item.row.tables);
  }
  // どの期間にも 1 名様の欄・注記が無ければ schedule.solo を作らない（v2 と同じく 1 名様は通常の表）。
  // ある期間にだけあれば、無い期間の 1 名様は "?"（公式の表に無い。通常の表を当てない）。読めない期間があるときは、その期間に
  // 1 名様の欄があったかもしれないので、読めた期間の 1 名様も通常の表を当てず、欄の無い期間は "?"
  const withSolo = done.some((item) => item.row.schedule.solo) || done.length < parts.length;
  const kinds = withSolo ? ['regular', 'solo'] : ['regular'];
  const schedule = {};
  for (const kind of kinds) {
    const days = [];
    for (const { range, row, offset } of parts) {
      const label = `${range.key}の料金表`;
      for (let n = range.start; n <= range.end; n += 1) {
        const date = fromDayNumber(n);
        if (!row) {
          days.push({ date, table: '?', label: `${label}（読めない）`, reason: 'period_unknown' });
          continue;
        }
        const partOf = row.schedule[kind];
        if (!partOf) {
          days.push({ date, table: '?', label: `${label}（1名様の料金は公式の表に無い）`, reason: 'period_unknown' });
          continue;
        }
        const period = partOf.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to));
        const table = period ? period.table : partOf.base;
        if (table === '?') days.push({ date, table: '?', label: period?.label ?? `${label}（1名様は公式の表から決まらない）`, reason: period?.reason ?? 'period_unknown' });
        else if (Number.isInteger(table)) days.push({ date, table: offset + table, label });
        else return unknown(id, 'conversion_error', `range-columns-table ${JSON.stringify(table)}`);
      }
    }
    schedule[kind] = { base: '?', periods: periodsFromDays(days) };
  }
  // どの期間からも指されない表は外し、同じ表はまとめる（指されない表は検査に通らない）
  const used = [...new Set(Object.values(schedule).flatMap((item) => item.periods.map((period) => period.table)).filter(Number.isInteger))].sort((a, b) => a - b);
  if (!used.length) return unknown(id, 'notice_unclear', 'range-columns-all-days-unknown');
  const { tables, index } = dedupeTables(used.map((at) => raw[at]));
  for (const item of Object.values(schedule)) {
    for (const period of item.periods) if (Number.isInteger(period.table)) period.table = index[used.indexOf(period.table)];
    item.periods = mergePeriods(item.periods);
  }
  const row = { id, status: 'priced', tables, schedule };
  for (const key of RANGE_SAME) if (done[0].row[key] !== undefined) row[key] = structuredClone(done[0].row[key]);
  row.notices = dedupeNotices([
    ...ranges.map((range) => ({ text: `${range.key}の料金表（公式の料金表 PDF）`, from: range.from, to: range.to })),
    ...(row.notices ?? []),
  ]);
  return row;
}

// ---- 全店 ----

// 店を読んだ日（日本時間 "YYYY-MM-DD"）: 店の checked_at、無ければ元データの updated_at（どちらも UNIX 秒）、どちらも無ければ today
export function readDateOf(shop, { updatedAt = null, today = null } = {}) {
  if (Number.isInteger(shop?.checked_at) && shop.checked_at > 0) return jstDate(shop.checked_at);
  if (Number.isInteger(updatedAt) && updatedAt > 0) return jstDate(updatedAt);
  return today;
}

// 全店で共通の画像の look（v2 の commonLooks）。v2 は「その店に SETTLED_DAYS より前から載っている画像」を変換する日から数えるが、
// v3 はその店を読んだ日（readDateOf）から数える（変換する日が進んだだけで、新しく全店に入った画像の告知を共通の案内として通さない。
// 画像が読んだ日にまだ新しければ、次に読んで日数が足りるまで読まない）。v2 の関数を変えずに使うため、各店の page.since を
// 「基準の日 ref から見て、読んだ日から見たのと同じ古さ」にずらして渡す（日の番号で since + (ref − 読んだ日)。ref は全店の読んだ日の
// 最大なので since は正のまま）。結果は ref に依らない
export function looksAsRead(shops, { updatedAt = null, today = null } = {}) {
  const readDays = new Map();
  for (const [id, shop] of Object.entries(shops ?? {})) {
    const date = readDateOf(shop, { updatedAt, today });
    if (isDate(date ?? '')) readDays.set(id, dayNumber(date));
  }
  // ページの統計が配列でない・オブジェクトでない要素がある店（recordRow が読まない店）は、共通の画像を数えるときも
  // ページが無いものとする（v2 の commonLooks は配列のオブジェクトを前提にする。1 店の形の違いで全体を止めない。C7-07）
  const usable = Object.fromEntries(Object.entries(shops ?? {}).map(([id, shop]) => [id,
    !shop || typeof shop !== 'object' || !('pages' in shop) || isPageList(shop.pages) ? shop : { ...shop, pages: [] }]));
  if (!readDays.size) return commonLooks(usable, dayNumber(today));
  const ref = Math.max(...readDays.values());
  const shifted = {};
  for (const [id, shop] of Object.entries(usable)) {
    const lag = ref - (readDays.get(id) ?? ref);
    shifted[id] = !shop?.pages || !lag ? shop : {
      ...shop,
      pages: shop.pages.map((page) => (Number.isInteger(page?.since) && page.since > 0 ? { ...page, since: page.since + lag * 86400 } : page)),
    };
  }
  return commonLooks(shifted, ref);
}

// 1 店を v3 の行にする。readDate は店を読んだ日（"YYYY-MM-DD"。readDateOf）、省略すれば店の checked_at、無ければ today（変換する日）。
// looks は looksAsRead の結果
export function convertShop(id, shop, { today, readDate = readDateOf(shop, { today }), looks, cautions = loadCautions() }) {
  const day = dayNumber(readDate);
  const blocked = recordRow(id, shop, looks);
  if (blocked) return blocked;
  if ((shop.notices ?? []).some(isCalendarNotice) || (shop.tables ?? []).some(hasPatternTable)) {
    if (!(shop.notices ?? []).some(isCalendarNotice)) return unknown(id, 'unreadable', 'pattern-without-calendar');
    return rowFromCalendar(id, shop, day);
  }
  // 古い形: 告知を外して v2 の表の読み方だけを使い、告知は v3 で読み直す（告知を外すので v2 の変換は日付を使わない。読んだ日を渡す）
  // soloColumns: 「会員(1名様利用)」などの 1 名様の列・1 名様のページも読む（v3 だけ。v2 は変えない）
  const converted = convertManeki(shop.tables, { ...shop, notices: [], news: [] }, { today: readDate, commonLooks: looks, explicitDays: true, soloColumns: true });
  if (converted.reason) {
    // 曜日の見出しの代わりに期間の見出しを並べた表（年末年始など）は、期間ごとに読む（rowFromRangeColumns）
    if (converted.reason === 'no-day-heads') {
      const ranged = rowFromRangeColumns(id, shop, day, looks, cautions);
      if (ranged) return ranged;
    }
    if (converted.reason === 'tax-excluded') return unknown(id, 'tax_excluded', converted.reason);
    return unknown(id, 'unreadable', converted.reason);
  }
  return rowFromV2(id, shop, converted, day, cautions);
}

export function convertManekiV3(source, { today, precedence, cautions = loadCautions() } = {}) {
  if (!isDate(today)) throw new TypeError('today は YYYY-MM-DD です');
  const shops = source?.shops ?? {};
  const updatedAt = source?.updated_at ?? null;
  const looks = looksAsRead(shops, { updatedAt, today });
  const rows = [];
  for (const [id, shop] of Object.entries(shops)) {
    let row;
    try {
      row = convertShop(id, shop, { today, readDate: readDateOf(shop, { updatedAt, today }), looks, cautions });
    } catch (error) {
      row = unknown(id, 'conversion_error', `exception ${error?.message ?? error}`);
    }
    // 1 店の誤りで全体を止めない。検査に通らない行は conversion_error にする
    const errors = validateRow(row, { name: NAME, idType: 'str', precedence });
    if (errors.length) row = unknown(id, 'conversion_error', errors[0]);
    rows.push(row);
  }
  return rows;
}

// ---- 金額を出せる店の数（報告用。エンジンの代わりではない） ----

// その日に、2 名・会員で、どれかの 30 分の時間帯の金額が決まるか（表・期間・注意する時期・先の上限・確認の古さ）
export function pricedOn(row, date, { holidays, today, lastSeen, horizon = 60, stale = 14, seasons = [['12-29', '01-03']] }) {
  if (row.status !== 'priced') return false;
  if (lastSeen === undefined || lastSeen === null) return false;
  if (dayNumber(today) - dayNumber(lastSeen) > stale) return false;
  if (dayNumber(date) > dayNumber(lastSeen) + horizon) return false;
  const partOf = row.schedule.regular;
  const period = partOf.periods.find((item) => (item.from === null || item.from <= date) && (item.to === null || date <= item.to));
  let table;
  if (period) table = period.table;
  else {
    const md = date.slice(5);
    const inSeasonDay = seasons.some(([from, to]) => (from <= to ? from <= md && md <= to : md >= from || md <= to));
    if (inSeasonDay && !(partOf.seasons ?? []).includes('nenmatsu')) return false;
    table = partOf.base;
  }
  if (!Number.isInteger(table)) return false;
  const attrs = dateAttrs(date, holidays);
  const t = row.tables[table];
  const column = t.customers.indexOf('会員');
  if (column < 0) return false;
  return t.plans.some((plan) => {
    const { chosen } = pickRows(plan.rows, attrs);
    return chosen.length && chosen.every((r) => Number.isInteger(r.prices[column]));
  });
}

// ---- コマンド ----

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const today = argValue(args, '--today') ?? process.env.CONVERT_TODAY ?? jstDate(Math.floor(Date.now() / 1000));
  const out = argValue(args, '--out') ?? join(ROOT, 'build', 'v3', `${NAME}.jsonl`);
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'maneki_prices.json'), 'utf8'));
  const rows = convertManekiV3(source, { today });
  const { count } = writeLines(out, NAME, rows);
  const tally = {};
  for (const row of rows) {
    const key = row.status === 'priced' ? 'priced' : `${row.reason}:${String(row.detail ?? '').split(' ')[0]}`;
    tally[key] = (tally[key] ?? 0) + 1;
  }
  console.log(`maneki v3: ${count} 店（金額あり ${tally.priced ?? 0}）`);
  for (const [key, n] of Object.entries(tally).sort((a, b) => b[1] - a[1])) if (key !== 'priced') console.log(`  ${key}: ${n}`);
  const report = argValue(args, '--report');
  if (report) {
    const seen = JSON.parse(readFileSync(join(ROOT, 'source', 'seen.json'), 'utf8')).files?.['source/maneki_prices.json'] ?? {};
    const common = readFileSync(join(ROOT, 'schema', 'v3', 'examples', 'common.jsonl'), 'utf8').trim().split('\n').slice(1).map((line) => JSON.parse(line));
    const holidays = new Set(common.filter((line) => line.kind === 'holidays').flatMap((line) => line.dates));
    for (const date of [...new Set([today, ...report.split(',')])]) {
      const n = rows.filter((row) => pricedOn(row, date, {
        holidays, today, lastSeen: seen[row.id] ? jstDate(seen[row.id]) : (source.shops[row.id]?.checked_at ? jstDate(source.shops[row.id].checked_at) : null),
      })).length;
      console.log(`  ${date}: 金額を出せる店 ${n}`);
    }
  }
}
