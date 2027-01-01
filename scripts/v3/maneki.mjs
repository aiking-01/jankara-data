// まねきねこの v3 変換（schema/v3/SPEC.md、scripts/v3/README.md）。
// source/maneki_prices.json（店ページの告知と、PDF の文字・座標・ページの量）から build/v3/maneki.jsonl を作る。通信しない。
//
// 店の読み方:
//   1. 古い形の料金表（会員・一般の欄と曜日の見出し）: v2 の scripts/web/maneki.js の convertManeki を、告知を外して呼ぶ（読むだけ。v2 は変えない）。
//      告知は v3 で読み直し、期間を "?" にするか、店を unknown にする。
//   2. 新しい形「特別料金表カレンダー」＋「パターンごと料金」: カレンダーの日付→パターンを periods に、パターンの表を tables にする。
//      パターンの表は PDF の文字の座標で読む。カレンダーは、座標が残っているページ（料金表と同じページ）では座標で、
//      ほかは文字の並び（update_maneki_prices.py は料金表でないページの座標を残さない）で、週ごとの日付と見出しの数が合うときだけ読む。
//   3. 2026-12 の年末年始の形: 30 分の列の見出しが期間の表（1 と同じ読み方を期間ごとに通す）、「特別期間料金」のカレンダー（A・B・C）と
//      記号ごとのページ、「料金は店舗へ問い合わせ」だけの PDF（contact_only）。
//   4. 読めない店は {"status":"unknown","reason":…,"detail":…}。画像のページがある店は、画像の中に料金表があるかもしれないので unknown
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
import { loadCautions, nationalHolidays } from './common.mjs';
import { boundSeasonal } from './maneki/season.mjs';
import {
  columnCloseHead, continuedPlan, everyCellTimed, hoursHead, laterCloseText, parenSoloRead, pricedWithin, readNoteRow, ROW_CALENDAR_HOURS, ROW_NEWS_HOURS, ROW_NOTES, ROW_TITLES, rowNote,
} from './maneki/rownotes.mjs';
import {
  addCautionPeriods, addDays, cautionWordsOf, dateAttrs, dayNumber, dedupeTables, fromDayNumber, isDate, jstDate, mergePeriods, parseLastEntry, parseWindow, periodsFromDays,
  pickRows, presentCustomers, rowsFromV2, unknownOrder, validateRow, WEEK, writeLines,
} from './lib.mjs';
import { finishRow, readableCopy } from './maneki/layouts.mjs';
import {
  calendarRules, calendarTail, contextNote, cutTable, cutText, danglingLeft, danglingNote, dayCuts, dayNote, hoursInNews, hoursWords, MORE_CALENDAR_HOURS, MORE_CALENDAR_PLAIN, MORE_NOTES,
  MORE_NOTICE_NOTES, MORE_SPLIT_HEADS, MORE_TITLES, pairedTitles, planRowHours, titleFirst, titleOf, withoutTableNotes,
} from './maneki/notes.mjs';
import { limitedByName } from './maneki/pdf-name.mjs';
import { settleTimes } from './maneki/cell-times.mjs';
import { narrowHours } from './maneki/open-hours.mjs';
import { specialDays } from './maneki/special.mjs';
import { overlappedSlotName, splitOverlap, weekdaySlotName, weekdaySlotRule } from './maneki/partial.mjs';
import { spacedPlans, withRangeMark, withSurcharge } from './maneki/surcharge.mjs';
import { beforeCalendar, calendarStray, calendarWord, headerNote, isStoreName, noteText, planNote, planRowNote, sharedNews, unreadToken } from './maneki/unlisted.mjs';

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
// 1 つの欄の文字を、行（高さの差が字の高さの半分まで）ごとに左から読んだ文。表示用（「B」「、Dは」が別の高さに描かれていても「B、Dは」）
function linesText(tokens) {
  const lines = [];
  for (const token of [...tokens].sort((a, b) => centerY(a) - centerY(b))) {
    const last = lines.at(-1);
    if (last && centerY(token) - centerY(last[0]) <= (token.bottom - token.top) / 2) last.push(token);
    else lines.push([token]);
  }
  return lines.map((line) => line.sort((a, b) => a.left - b.left).map((token) => token.text).join('')).join(' ');
}
// 空白を除いた文（text）を、元の文（sources）にある形（空白つき）で返す。表示用。見つからなければそのまま
function asWritten(text, sources) {
  const pattern = new RegExp([...norm(text)].map((c) => (/[~〜]/.test(c) ? '[~〜]' : c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))).join('\\s*'));
  for (const source of sources) {
    const found = pattern.exec(String(source ?? '').normalize('NFKC'));
    if (found) return found[0].replace(/\s+([、。・])/g, '$1').replace(/(\d)\s*:\s*(?=\d)/g, '$1:');
  }
  return text;
}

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
// 「1」「,089円」のように切れた金額の後ろが欠けると「1」だけが残る。30 分の料金に 1〜9 円は無いので、金額として読まない（"?"）
const brokenPrice = (price) => Number.isInteger(price) && price > 0 && price < 10;
const yenOf = (text) => {
  const price = Number(AMOUNT.exec(text)[1].replace(/,/g, ''));
  return brokenPrice(price) ? '?' : price;
};
const NOT_OFFERED = /^(?:未実施|実施なし|実施無し?)$/;
const CLOCK = /^翌?\d{1,2}:\d{2}$/;
// 時刻の文字 → 分（「翌3:00」も「27:00」も 1620。「5時」も読む。読めなければ null）。分 → 帯の時刻の形（"27:00"）
const CLOCK_TEXT = /^(翌)?(\d{1,2})(?::(\d{2})|時)$/;
const clockMinutes = (text) => {
  const m = CLOCK_TEXT.exec(text);
  return m ? (m[1] ? 1440 : 0) + Number(m[2]) * 60 + Number(m[3] ?? 0) : null;
};
const clockShow = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
// 帯の終わり（分）。CLOSE（閉店まで。時刻は書いていない）はどの時刻よりも後
const endMinutes = (window) => (window.to === 'CLOSE' ? Infinity : clockMinutes(window.to));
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
// 30 分の料金に触れない文・1 名様や一般だけの文（2026-12-24）。決まりは EXACT_NOTES と同じ（文言の完全一致）
for (const [text, flags] of [
  // 非会員・1 名様は別料金（倍率・追加額が書いてあっても、金額にはせず "?"）。会員の 2 名様以上は表のとおり
  ['※非会員の方は料金が異なる場合がございます', ['nonMember']],
  ['※非会員の方、お一人様利用の場合料金が異なります。店舗へお問い合わせください', ['nonMemberSolo']],
  ['※非会員の方2倍料金、お一人様の場合1.5倍料金です', ['nonMemberSolo']],
  ['※非会員/お一人様の方は、30分+100円/フリータイム300円両方該当の場合どちらも発生します', ['nonMemberSolo']],
  // 載せないプラン（ZEROカラ・小中学生・まふ・フリータイム・飲み放題）だけの話
  ['※ZEROカラは土日祝と12月19日~1月11日の間、D料金と同じ価格です', []],
  ['※ZEROカラは土日祝と12月19日(土)1月11日(月・祝)の間、E料金と同じ価格です', []],
  ['※A・B営業日のZEROカラはドリンクバーのみとなります', []],
  ['※12/19~1/11までのA料金日は(ZEROカラ・小中学生コース)C・D料金日と同じ学生様料金の室料が発生致します', []], // 2 行に分かれた文
  ['※12月19日~1月11日までZEROカラご利用の場合は週末料金でのご案内及びドリンクバーオーダー制(680円)となります', []], // 2 行に分かれた文
  ['※まふは12月13日・20日~24日・1月1日・1月4日~7日・10日・11日は18時~受付しております', []],
  ['C・D料金のまふは22:00~となります', []],
  ['※C・D料金のまふ開始時間は23時となります', []],
  ['※全日、アルコール飲み放題夜フリータイムは実施しております', []],
  ['※全日飲み放題(室料込み)30分/1000円フリー飲み放題(室料込み)5000円', []],
  ['※ZEROカラ・小中学生グループは1月11日まで室料が発生致します', []],
  ['※小中学生グループ・ZEROカラは12月19日~1月11日まで週末料金となります', []],
  ['※ZEROカラ・小中学生コースの1月はAの日でも30分110円発生致します', []],
  ['※土日、12月19日~1月11日まで、ZEROカラ室料55円を頂戴いたします', []],
  ['※12月19日~1月11日まで、ZEROカラ室料55円を頂戴いたします', []],
  ['※12/19~1/11ZEROカラ・中学生は室料55円(30分毎)頂戴してます', []],
  ['※ZEROカラご利用のお客様は週末及び12月19日~1月11日の期間はお一人様110円/30分', []],
  ['※ZEROカラ・小中学生コースは、土日祝と12/19~1/11まで、30分ごとの室料がかかります', []],
  ['※土日祝、12月26日~31日昼は3時間パックとなります', []], // 表の「昼フリータイム／3時間パック」の行の話（30 分の昼通常は別の行）
  // 利用の制限・問い合わせ先だけの話
  ['※16歳未満のみの利用は18時までコースによっては最終受付時間が異なります', []],
  ['※コースにより、制限がある場合がございます', []],
  ['ご不明点は店舗までご確認ください', []],
  // 表が 2 名様以上の料金という意味。1 名様は "?"
  ['二人以上', ['soloDiffers']],
  // 表の題の近くに書いた飲み物の条件（readPatternTable が requirement にする）
  ['※ワンドリンクオーダー制', ['noteOneDrink']],
  ['※オプションオーダー制', ['noteOptionOrder']],
]) EXACT_NOTES.set(text, flags);
// 載せない別料金の文（完全一致）。30 分の通常の部屋の金額は変えないが、別に掛かることが分かるように原文を notices に残す
const NOTICE_NOTES = new Set([
  'キッズルーム30分あたり(月~金)385円、(土日祝)495円',
]);
// 2 行に分かれて描かれる注記の 1 行目。次の行とつないだ文が EXACT_NOTES にあるときだけ 1 つの文として読む（1 行ずつでは通さない）
const SPLIT_NOTE_HEADS = new Set([
  '※12/19~1/11までのA料金日は(ZEROカラ・小中学生コース)',
  '※12月19日~1月11日までZEROカラご利用の場合は週末料金でのご案内及びドリ',
]);
function joinSplitNotes(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const joined = SPLIT_NOTE_HEADS.has(lines[i]) && lines[i + 1] !== undefined ? lines[i] + lines[i + 1] : null;
    if (joined && EXACT_NOTES.has(joined.replace(/。$/, ''))) {
      out.push(joined);
      i += 1;
    } else out.push(lines[i]);
  }
  return out;
}
// 表の題の言い換え（2026-12-24）。題の決まった語を除いた残りの完全一致。kind は表の種類、requirement は飲み物の条件
const EXACT_TITLES = new Map([
  ['2名様以上利用での料金', { kind: 'group' }],
  ['2名様以上での料金', { kind: 'group' }],
  ['【2名様以上料金】', { kind: 'group' }],
  ['2名様~', { kind: 'group' }],
  ['1名様利用での料金', { kind: 'solo' }],
  ['1名様での料金', { kind: 'solo' }],
  ['【ひとりカラオケ料金】', { kind: 'solo' }],
  ['(おひとり様カラオケ料金)', { kind: 'solo' }],
  ['1名様・非会員', { kind: 'solo' }], // 会員の 1 名様の金額として読む。一般は今までどおり "?"
  // 載せないプランだけの話
  ['※3パック・フリータイム・まふはDB付', {}],
  ['(朝うた、ZEROカラはドリンクバー)', {}],
  ['※朝うた・ZEROカラはドリンクバー制のみ', {}],
  ['※E・Fの昼フリータイムは15:00~20:00となります', {}],
  ['※時間制:ワンドリンクオーダー制フリータイムドリンクバー付', {}], // 30 分の料金はワンドリンクオーダー制（上で読む）
  ['室料+ワンドリンクオーダーorドリンクバー¥680', { requirement: { order: { code: 'one_drink', text: 'ワンドリンクの注文、またはドリンクバー（680円）が必要' } } }],
  // 室料に含むのか別に掛かるのかが書いていない・日で条件が変わる題は、飲み物の条件を「分からない」にする
  ['※ドリンクバー制', { requirement: { order: { code: 'unknown', text: 'ドリンクバー制（室料に含むか、別にいくら掛かるかは公式の表から決まらない）' } } }],
  ['※12/25~1/3はオプションオーダー制', { requirement: { order: { code: 'unknown', text: 'ワンドリンクオーダー制。12/25〜1/3はオプションオーダー制（飲み物の注文が要るか・最低額は公式の表から決まらない）' } } }],
]);

for (const [text, flags] of ROW_NOTES) EXACT_NOTES.set(text, flags);
for (const [text, title] of ROW_TITLES) EXACT_TITLES.set(text, title);

// 営業時間を書いた文（2026-12-24）。表の時間帯は営業時間より広いことがあるので、公式の開店・閉店の両方が書かれた文だけを、文言の完全一致で
// 行の hours にする（エンジンが閉店で切る）。片方しか書いていない文は入れない。曜日・日付で書かれていない日は "?" にし、
// その日の表も "?" にする（rowFromCalendar の daysFor）。days は [開店, 閉店]、dates は [始まり, 終わり, [開店, 閉店]]（月-日）
const ALL_DAY = ['05:00', '29:00']; // 24 時間営業（SPEC 5.10）
const weekHours = (days) => ({ mon: '?', tue: '?', wed: '?', thu: '?', fri: '?', sat: '?', sun: '?', ...days });
const onDays = (keys, value) => Object.fromEntries(keys.map((key) => [key, value]));
const MON_THU = ['mon', 'tue', 'wed', 'thu'];
const NOTE_HOURS = new Map([
  // 「(月~木)9時開店5時閉店」と「(金)9時開店24時間営業~(日)5時閉店」の 2 行で 1 週間。閉店の「5時」は、どちらも営業日の翌朝の 5 時
  ...['※(月~木)9時開店5時閉店、夜フリータイム、まふは4時まで', '※(月~木)9時開店5時閉店、夜フリータイム・まふは4時まで']
    .map((text) => [text, { week: onDays(MON_THU, ['09:00', '29:00']) }]),
  ['※(金)9時開店24時間営業~(日)5時閉店、', { week: { fri: ['09:00', '29:00'], sat: ALL_DAY, sun: ALL_DAY } }],
  // 24 時間営業の日だけが分かる。ほかの日は 24 時間営業でない（表の朝 7 時までの帯より早く閉まるかもしれない）ので "?"
  ['※金・土・12/25~1/2までは24時間営業です', { week: weekHours({ fri: ALL_DAY, sat: ALL_DAY }), dates: [['12-25', '01-02', ALL_DAY]] }],
  ['※12/25~1/4までは24時間営業となります', { week: weekHours({}), dates: [['12-25', '01-04', ALL_DAY]] }],
  ['※25日~1月3日まで24h。他は曜日通りの営業です', { week: weekHours({}), dates: [['12-25', '01-03', ALL_DAY]] }],
]);
const CALENDAR_HOURS = new Map([
  // 「平日」に祝日は入らないので、祝日は "?"
  ['営業時間平日:14時~翌5時土日:11時~翌5時12月25日~31日11時~翌5時', {
    week: { ...onDays([...MON_THU, 'fri'], ['14:00', '29:00']), ...onDays(['sat', 'sun'], ['11:00', '29:00']), hol: '?' },
    dates: [['12-25', '12-31', ['11:00', '29:00']]],
  }],
  // 「週末」がどの曜日か書いていないので、金・土・日・祝・祝前は "?"
  ['営業時間は月~木(9:00~翌5:00)、週末24時間営業となります', { week: { ...weekHours(onDays(MON_THU, ['09:00', '29:00'])), hol: '?', pre_hol: '?' } }],
  // 書かれたどの日の営業時間も [within] を含む。表の時間帯が [within] に入る店だけ通す（帯が営業時間より広くならない。hours は書かない）
  ['営業時間月~木9時~翌3時金土24時間日7時~翌3時(12/27~12/319時~翌5時)', { within: [540, 1620] }],
  ['BとCの営業時間につきましては、24時間営業でございます', { within: [540, 1740] }],
  ['BとCとDの営業時間につきましては、24時間営業でございます', { within: [540, 1740] }], // 1 名様のページのカレンダーの下（木更津駅前店）
  ['24時間営業の場合、夜通常は翌6:59まで', { within: [540, 1740] }],
  ['1月11日は翌5:00までの営業となります', { within: [540, 1740] }],
  ['B(日曜除く)とDの日は翌5:00、フリータイム翌4:00までの営業となります', { within: [540, 1620], later: true }],
  ['土、日、祝、12月28,29日は朝7時OPENになります', { within: [540, 1740], later: true }],
]);
// 店のお知らせの全文の完全一致。営業時間だけの話（値の意味は上と同じ）
const NEWS_HOURS = new Map([
  // カレンダーの下の文（CALENDAR_HOURS の「平日:14時~翌5時…」）と同じ営業時間の知らせ。「週末」の曜日は書いていないので、平日だけを使う
  ['営業時間が平日14時~29時、週末11時~29時に変更になりました。', { week: onDays([...MON_THU, 'fri'], ['14:00', '29:00']) }],
  ['営業時間変更のお知らせ。日~木9:00~翌3:00金~土9:00~翌5:00LIVEDAMWAO!が導入されました♪', {
    week: { ...onDays([...MON_THU, 'sun'], ['09:00', '27:00']), ...onDays(['fri', 'sat'], ['09:00', '29:00']) },
  }],
  ['営業時間変更のお知らせいつもカラオケまねきねこ蕨店をご利用いただきありがとうございます。日~木9:00~翌2:00金・土・祝9:00~翌5:00で営業しておりますまた、営業時間変更に伴い月~金の朝うたは9:00~14:00(最終受付12:59)月~金の昼フリータイムは11:00~22:00(最終受付17:59)最大11時間皆様のご来店ご利用、スタッフ一同心よりお待ちしております。', {
    week: { ...onDays([...MON_THU, 'sun'], ['09:00', '26:00']), ...onDays(['fri', 'sat', 'hol'], ['09:00', '29:00']) },
  }],
  // 「連休」がどの日か書いていないので、土・日・祝は "?"
  ['いつも当店をご利用いただき誠にありがとうございます。9月24日(木)より営業時間を一部変更いたします。月~木9:00~翌5:00金、祝前9:00~翌7:00土、連休24時間営業(7:00~翌7:00)日、祝日7:00~翌5:00ご理解の程宜しくお願い致します。', {
    week: { ...weekHours({ ...onDays(MON_THU, ['09:00', '29:00']), fri: ['09:00', '31:00'] }), hol: '?', pre_hol: ['09:00', '31:00'] },
  }],
  ['営業時間の変更2月1日より、朝9時~翌朝5時までに営業時間を変更いたします。芋焼酎、黒伊佐錦、さつま島美人をアルコールメニュー、飲み放題に追加いたしました。', { within: [540, 1740] }],
  ['10月1日より営業時間変更のお知らせ【月~木】の営業時間変更後9:00~翌3:00(最終受付翌2:00)【日・祝】の営業時間変更後前日24時間営業~翌3:00(最終受付翌2:00)', { within: [540, 1620] }],
]);
for (const [text, entry] of ROW_CALENDAR_HOURS) CALENDAR_HOURS.set(text, entry);
for (const [text, entry] of ROW_NEWS_HOURS) NEWS_HOURS.set(text, entry);
// 店のお知らせの文（「。」「!」「?」で区切った 1 文）の完全一致。部屋の料金に関係しない文（催し・食べ物や飲み物のキャンペーン・載せないプラン・
// 休まず営業する案内）。その文だけを除き、残りの文は今までどおり読む。値下げ・新料金・「特別料金期間中は店舗へ」は料金の話なので入れない
const NEWS_PLAIN = new Map([
  ['112月1日よりガチャコイン付きドリンクがスタート', {}],
  ['112月1日よりガチャコイン付きドリンクが始まりました', {}],
  ['212月1日より、お一人様税込517円でポテトが食べ放題', {}],
  ['どちらも2027年1月11日までのキャンペーンとなっておりますので、ぜひご利用ください', {}],
  ['毎年恒例のまねっきーぬいぐるみ抽選会を今年は大晦日に実施します', {}],
  ['年末はまねきねこ宇都宮駅東口店で店長をはじめスタッフ一同、皆さまの来店を心よりお待ちしております', {}],
  ['アルコール飲み放題値下げしました', {}],
  // 載せないプランの飲み放題が 9 月から始まっている話（盛岡大通2号店）。残りの文は紹介で、この文の時期の話ではない（alone: 残りに料金の語があっても除く）
  ['また、9月1日からまふ限定でのアルコール飲み放題「まふのみ」が1,650円(税込)となり通常3,300円(税込)よりお安くご案内できるようになりました', { alone: true }],
  ['年末年始も休まず営業します', {}],
  ['年末年始も24時間営業です', { later: true }],
  ['年末年始も9時~翌5時まで営業致します', { within: [540, 1740] }],
]);
// カレンダーの下の文の完全一致。載せないプラン・混雑時の制限だけの話
const CALENDAR_PLAIN = new Set([
  'ゼロカラは12月19日から特別料金となります',
  'まふのご利用は金土曜日、C料金日は23時からとなります',
  '12月19日~1月11日まで、ZEROカラ室料55円を頂戴いたします',
  'A・B営業日のZEROカラはドリンクバーのみとなります', // EXACT_NOTES と同じ文
  // どの日が何時開店かは決まらない（★の印は文字の並びに残っていない）。どの日も遅いほうの開店より前を "?" にする（maneki/open-hours.mjs）
  '★マークの記載箇所は9時開店、それ以外は12時開店となっております',
]);
// 金曜日の時間帯ごとに別の日・別のパターンの金額を使う決まり（2026-12-24）
const FRIDAY_NOTES = new Map([
  // カレンダーの下。金曜の 18 時までは前日（木曜）の 18 時までと同額。元日は除く（カレンダーのパターンのまま）
  ['元日を除く金曜日の18時までの料金はその前日の18時までのものと同額です', 'dayBefore'],
  // パターンの表の下。カレンダーが「通常」の金曜だけに当てる（ほかの金曜は、カレンダーのパターンと食い違うので "?"）
  ['※金曜日:9時~18時は通常、18時~閉店までA料金でのご案内になります', 'normalThenA'],
]);
// maneki/notes.mjs の決まった文を足す（2026-12-24。決まりは上の表と同じ、文言の完全一致）
for (const [text, flags] of MORE_NOTES) EXACT_NOTES.set(text, flags);
for (const text of MORE_NOTICE_NOTES) NOTICE_NOTES.add(text);
for (const text of MORE_SPLIT_HEADS) SPLIT_NOTE_HEADS.add(text);
for (const [text, entry] of MORE_TITLES) EXACT_TITLES.set(text, entry);
for (const [text, entry] of MORE_CALENDAR_HOURS) CALENDAR_HOURS.set(text, entry);
for (const text of MORE_CALENDAR_PLAIN) CALENDAR_PLAIN.add(text);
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
const TOUCHES_SLOT = /通常|時間制|30分|円増|増し|割増|閉店|営業|開店|OPEN|CLOSE|最終|受付|(?:[A-Z]|平日|週末)料金|料金日|[A-Z]期間|全て|全日|一律|追加|\+/;
// 載せないプランの名前（昼・夜の付くものを含む）。注記からこれを消した残りに「昼」「夜」があれば、30 分の昼・夜の話かもしれない
const PLAN_NAMES = /(?:週末)?(?:深夜|昼|夜)?(?:フリータイム|フリー|FT|\d時間パック|パック|\d?HP|まふ)/g;
const touchesSlot = (text) => {
  const rest = text.replace(PLAN_NAMES, '');
  return TOUCHES_SLOT.test(rest) || /昼|夜/.test(rest);
};
// 「その日はパック・フリータイムのみのご案内」「フリータイム以外は休止」「フリータイムでのご案内」: 主語は載せないプランでも、30 分の料金で
// 利用できない・別の料金になるという意味。「まふは日曜のみ」（プランの日の限定）、「朝うたのみ、ドリンクバーコース」（朝うたについては）、
// 「ZEROカラはドリンクバーのみ」（飲み物の条件）、「(フリータイムを除く)」「まふ限定アルコール放題」は当たらない
const PLAN_ONLY = new RegExp(
  String.raw`(?:${SKIPPED_PLAN.source}|コース|プラン)[^はが。※\d]{0,8}?(?:(?<![月火水木土日祝曜]|(?<!料)金)のみ(?!、|ドリンク)|だけ|以外|に限|限り|限定(?!アルコール|の?コース)|オンリー|を?除[くき]|での?ご(?:案内|利用|提供)(?!可能)|をご?利用(?:ください|下さい))`,
);
const planOnly = (text) => PLAN_ONLY.test(text.replace(/ドリンクバー(?:制|コース)?(?:のみ|での?ご案内)?|\([^()]*を除く\)/g, ''));
// 載せないプランだけの話で、30 分の料金・区分・時間に触れない文か
const onlySkipped = (text) => SKIPPED_PLAN.test(text) && !touchesSlot(text) && !planOnly(text);
// 載せないプランの行の範囲に書いてあっても、その行だけの話として捨てずに、表の注記として確かめる語
const SLOT_TALK = /通常|時間制|室料|円増|増し|割増|追加|加算|一律|全日|キッズルーム/;

// 閉店が遅い日の話だけの注記（「※金・土のまふは翌5時まで営業」「※週末、26日以降は翌5時まで営業中です。(夜フリータイムは翌4時まで)」）。
// 書かれた時刻がどれも 30 分の帯の終わり（latestEnd。分）以後なら、帯の中の金額は変わらない。時刻の無い文・金額や受付・
// 休み・「除く」などの語がある文・決まった語のほかが残る文は読まない
const FREE_NOTE = /\((?:夜|深夜|昼)?(?:フリータイム|FT)は[^()]*\)/g;
const LATER_FILLER = /週末|平日|祝前日|祝前|祝日|祝|曜日|[月火水木金土日]曜?|[A-H](?:料金日?|期間中?)?|期間中?|以降|から|及び|および|翌朝|翌|まで|営業時間(?:が|は)?|営業中です|営業中|営業(?:となります|致します|いたします)|営業|閉店(?:は|となります|です)?|となります|です|まふ|[はの、・,~〜]/g;
export function laterCloseOnly(text, { firstStart, latestEnd }) {
  const clean = String(text ?? '').replace(FREE_NOTE, '').replace(/^※/, '').replace(/[。.]+$/, '');
  if (/円|料金|室料|価格|除く|除き|休|OPEN|CLOSE|開店|開始|受付|最終|変更|異な|短縮|時短|のみ|限定|未実施|\+/.test(clean)) return false;
  if (!/営業|閉店|まで/.test(clean)) return false;
  if (/は[A-Z]$/.test(clean)) return false; // 「…24時間営業12/31はD」: 日を料金の区分に当てる話が続いている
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
// laterCloseOnly に「24時間営業」を足したもの（カレンダーの下の文・お知らせ）。24 時間営業は、どの帯の終わりよりも遅い
const longerOnly = (text, bands) => Number.isFinite(bands.latestEnd)
  && laterCloseOnly(noticeText(text).replace(/24(?:時間|h)(?=営業)/i, '翌12:00まで').replace(/に加え/, '・').replace(/営業(?:いたします|します|です)$/, '営業致します'), bands);

function classifyNote(text, bands = null) {
  for (const [pattern, flag] of STANDARD_NOTES) if (pattern.test(text)) return { flag };
  const exact = EXACT_NOTES.get(text.replace(/。$/, ''));
  if (exact) return { flag: null, flags: exact };
  const plain = text.replace(/。$/, '');
  if (NOTE_HOURS.has(plain)) return { flag: null, hours: NOTE_HOURS.get(plain) };
  if (FRIDAY_NOTES.get(plain) === 'normalThenA') return { flag: null, friday: 'normalThenA' };
  if (NOTICE_NOTES.has(plain)) return { flag: null, keep: true };
  // 載せないプランだけの注記は、読んでよい語だけの文のとき（unlisted.mjs）。同じ高さの別の文が 1 つにつながっていることがある
  if (onlySkipped(text)) return planNote(text, { readable: (part) => !onlySkipped(part) && Boolean(classifyNote(part, bands)), plan: SKIPPED_PLAN }) ? { flag: null } : null;
  if (bands && laterCloseOnly(text, bands)) return { flag: null, keep: true };
  return dayNote(text) ?? danglingNote(text);
}

// ---- 表の行の名前・列の見出し・単位・行のまとまり（2026-12-24） ----
// 読んだ 30 分の行は { group: '昼'|'夜', window, cells, parts? }。cells は列（見出し）の順の金額。列ごとに終わりの時刻や曜日の行が違う行だけ
// parts を持つ: 列の順に、その列の帯の並び [{ window, rows: [{ label, days, price }] }]。patternTable が列ごとの表にする
const allDay = (price) => [{ label: '全日', days: [...WEEK], price }];
const partsOf = (row) => row.parts ?? row.cells.map((price) => [{ window: row.window, rows: allDay(price) }]);

// 列の見出し → 暦のパターン名。{ label, renamed?, when?, uncertain? }。決まった書き方だけを読む（ほかは見出しでない語）。
// 「特別A」「A平日」は暦の「A」のこと。暦の名前と 1 対 1 に合うことは rowFromCalendar で確かめる（renamed）。
// 「A平日」「B金」「C土日」は、その曜日の日の金額とも読める（when）。曜日の合わない日は "?" にする（dayDoubt）。「年末」は曜日でないので持たない。
// 「金曜昼A/夜B」は B の列だが、金曜の昼は別の金額と読めるので、列の金額を "?" にする（uncertain）
export function patternHead(text) {
  if (/^(?:通常\d?|平日|週末|[A-Z])$/.test(text)) return { label: text };
  const renamed = /^(?:特別([A-Z])|([A-Z])(?:平日|金|土日|年末))$/.exec(text);
  if (renamed) {
    const when = /(?:平日|金|土日)$/.exec(text)?.[0];
    return { label: renamed[1] ?? renamed[2], renamed: true, ...(when ? { when } : {}) };
  }
  if (text === '金曜昼A/夜B') return { label: 'B', uncertain: true };
  return null;
}

// 30 分の料金ではない、載せない行の名前（完全一致）。ダーツ・ビリヤードの料金、おかしバー、飲み放題、「昼3HP」（3 時間パック）
const OTHER_ROW = /^(?:PGダーツ|ダーツ\((?:昼|夜)\)|ダーツ・ビリヤード\((?:昼|夜)\)|おかしバー|おかしばー|アルコール飲み放題|(?:昼|夜)3HP)$/;

// 30 分の行の名前の言い換え（完全一致）。{ name: '昼通常'|'夜通常', … } か null。
//   timeSystem: 「時間制」の行（同じ名前の行が、閉店の違う列で 2 つに分かれていることがある）
//   unitInName: 名前の中に「30分毎」と書いてある（料金体系の欄が無い表）
//   lastEntry:  名前の中の最終受付（分）。帯の終わりと同じときだけ読む
//   laterEnd:   名前の中の「週末は翌3:00」「B、Dは27時閉店」「週末24H営業」（分）。帯の終わり以後のときだけ読む（帯の中の金額は変わらない）
export function slotName(text) {
  let m = /^(昼|夜)(通常|時間制)(\(30分(?:毎|ごと)\)|30分(?:毎|ごと))?$/.exec(text);
  if (m) return { name: `${m[1]}通常`, timeSystem: m[2] === '時間制', unitInName: Boolean(m[3]) };
  m = /^時間制(昼|夜)\(30分ごと\)$/.exec(text); // 「昼」の字が大きく「時間制」より少し下に描かれる
  if (m) return { name: `${m[1]}通常`, timeSystem: true, unitInName: true };
  m = /^(昼|夜)通常最終受付(翌)?(\d{1,2})時$/.exec(text);
  if (m) return { name: `${m[1]}通常`, lastEntry: Number(m[3]) * 60 + (m[2] ? 1440 : 0) };
  m = /^夜通常\(週末は翌(\d{1,2}):(\d{2})\)$/.exec(text);
  if (m) return { name: '夜通常', laterEnd: 1440 + Number(m[1]) * 60 + Number(m[2]) };
  m = /^夜通常[A-Z](?:、[A-Z])*は(2[4-9]|3[0-6])時閉店$/.exec(text);
  if (m) return { name: '夜通常', laterEnd: Number(m[1]) * 60 };
  m = /^夜通常[A-Z](?:、[A-Z])*は翌(\d{1,2})時ま(?:で)?$/.exec(text); // 欄の幅で「で」が切れている
  if (m) return { name: '夜通常', laterEnd: 1440 + Number(m[1]) * 60 };
  if (text === '夜通常週末24H営業') return { name: '夜通常', laterEnd: Infinity };
  return weekdaySlotName(text); // 「昼(平日15時開店)通常」
}

// 営業時間の行の「翌3:00or5:00」（日によって閉店が違う）
const EITHER_END = /^翌(\d{1,2}):(\d{2})or(\d{1,2}):(\d{2})$/;

// 行の枠: 時間帯の欄の「始まり・終わり」の組で、その間の真ん中に行の名前があるもの。前の行の終わりと次の行の始まりの組は、
// 時刻が逆か、間に名前が無いので枠にならない
function rowBoxes(body, timeLeft, unitLeft) {
  const clocks = body.filter((token) => (CLOCK.test(token.text) || EITHER_END.test(token.text)) && centerX(token) >= timeLeft && centerX(token) < unitLeft)
    .sort((a, b) => centerY(a) - centerY(b));
  const names = body.filter((token) => centerX(token) < timeLeft && !token.text.startsWith('※'));
  const boxes = [];
  for (let i = 1; i < clocks.length; i += 1) {
    const top = centerY(clocks[i - 1]);
    const end = centerY(clocks[i]);
    // 終わりの「0:00」「5:00」は「翌」が無くても次の日
    const plain = EITHER_END.test(clocks[i].text) ? 2880 : clockMinutes(clocks[i].text);
    const late = plain <= 6 * 60 ? plain + 1440 : plain;
    if (EITHER_END.test(clocks[i - 1].text) || clockMinutes(clocks[i - 1].text) >= late) continue;
    const inside = names.filter((token) => centerY(token) > top - 4 && centerY(token) < end + 4);
    if (!inside.length) continue;
    const middle = (Math.min(...inside.map((token) => token.top)) + Math.max(...inside.map((token) => token.bottom))) / 2;
    if (Math.abs(middle - (top + end) / 2) > (end - top) * 0.25) continue;
    boxes.push({ top, end });
    i += 1; // 終わりの時刻は、次の行の始まりにならない（「21:00」と次の深夜の行の「23:00」を組にしない）
  }
  // 時間帯の欄に時刻の代わりに「未実施」と書いた行（飯田橋東口2号店の朝うた）は、その高さだけの枠にする
  for (const token of body) {
    if (NOT_OFFERED.test(token.text) && centerX(token) >= timeLeft && centerX(token) < unitLeft && names.some((name) => Math.abs(centerY(name) - centerY(token)) < 3)) {
      boxes.push({ top: centerY(token), end: centerY(token) });
    }
  }
  return boxes.sort((a, b) => a.top - b.top);
}

// 1 つの枠の中で 2 段以上に分かれた金額（「平日0円／土日55円」など）を 1 つの行にまとめ、金額の無い枠（全部の列が空の行）を足す。
// まとめた列に金額が 2 つあれば、その列は "?" になる
function clustersInBoxes(clusters, boxes) {
  const out = [...clusters];
  for (const [i, box] of boxes.entries()) {
    // 列の中に注記があって下にずれた金額は、枠の終わりの時刻より少し下に描かれる。次の枠との真ん中までで、枠の高さの 2 割まで
    const below = Math.max(4, Math.min((box.end - box.top) * 0.2, ((boxes[i + 1]?.top ?? box.end) - box.end) / 2));
    const inside = out.filter((cluster) => cluster.y > box.top - 4 && cluster.y < box.end + below);
    if (inside.length === 1) continue;
    for (const cluster of inside) out.splice(out.indexOf(cluster), 1);
    out.push({ y: (box.top + box.end) / 2, tokens: inside.flatMap((cluster) => cluster.tokens) });
  }
  return out.sort((a, b) => a.y - b.y);
}

// 表の先頭の「営業時間・実施時間」の行（列ごとの始まりと終わり）。{ tokens, of: [{ open, close, latest }] } か null。
// 全部の列に始まりと終わりが 1 つずつあるときだけ読む
function columnHours(body, centers, spacing, firstRow) {
  const names = ['営業時間', '実施時間'].map((text) => body.filter((token) => token.text === text && centerY(token) < firstRow));
  if (names.some((list) => list.length !== 1)) return null;
  const clocks = body.filter((token) => (CLOCK.test(token.text) || EITHER_END.test(token.text)) && centerY(token) < firstRow);
  const of = centers.map((x) => {
    const list = clocks.filter((token) => Math.abs(centerX(token) - x) <= spacing * 0.45).sort((a, b) => a.top - b.top);
    if (list.length !== 2 || !CLOCK.test(list[0].text)) return null;
    const either = EITHER_END.exec(list[1].text);
    const open = clockMinutes(list[0].text);
    const close = either ? 1440 + Number(either[1]) * 60 + Number(either[2]) : clockMinutes(list[1].text);
    const latest = either ? 1440 + Number(either[3]) * 60 + Number(either[4]) : close;
    return open < close && close <= latest ? { open, close, latest } : null;
  });
  const used = clocks.filter((token) => centers.some((x) => Math.abs(centerX(token) - x) <= spacing * 0.45));
  return of.every(Boolean) ? { tokens: [...names.flat(), ...used], of } : null;
}

// 帯を列の営業時間で切る。閉店が「翌3:00or5:00」の列は、早いほうまでを金額、残りを "?" にする
function partsInHours(window, price, hours) {
  const from = Math.max(clockMinutes(window.from), hours.open);
  const to = clockMinutes(window.to);
  const parts = [];
  const add = (start, end, value) => { if (start < end) parts.push({ window: { from: clockShow(start), to: clockShow(end) }, rows: allDay(value) }); };
  add(from, Math.min(to, hours.close), price);
  add(Math.max(from, hours.close), Math.min(to, hours.latest), '?');
  return parts;
}

// 「夜時間制」の行が、閉店の違う 2 つの行に分かれた表（B・C は翌2:00 まで、A は翌4:00 まで）を 1 つの行にする。
// 片方にだけ金額のある列はその行の時刻まで。両方に同じ金額のある列は、早いほうの閉店までを金額、残りを "?"（どの日が遅いかは決めない）。
// 違う金額・金額の無い列は "?"。first・second は { group, window, cells, lists（列ごとの金額の文字） }
function joinTimeSystem(first, second) {
  const [early, late] = [first, second].sort((a, b) => endMinutes(a.window) - endMinutes(b.window));
  const cells = [];
  const parts = late.cells.map((_, i) => {
    const has = [early, late].filter((row) => row.lists[i].length);
    if (has.length === 1) {
      cells.push(has[0].cells[i]);
      return [{ window: has[0].window, rows: allDay(has[0].cells[i]) }];
    }
    if (has.length === 2 && Number.isInteger(early.cells[i]) && early.cells[i] === late.cells[i]) {
      cells.push(early.cells[i]);
      return [{ window: early.window, rows: allDay(early.cells[i]) }, { window: { from: early.window.to, to: late.window.to }, rows: allDay('?') }];
    }
    cells.push('?');
    return [{ window: late.window, rows: allDay('?') }];
  });
  return { group: late.group, window: late.window, cells, parts };
}

// 時間制の行の、列の中の決まった文字。{ tokens, daily: 金額が曜日で分かれる列 → 曜日の行（readDayPrices と同じ形）, closing: 「…日のみ」の付いた列 }。ほかの文字があれば null
function timeSystemCells(row, centers, spacing) {
  const columns = centers.map((x) => row.others.filter((token) => Math.abs(centerX(token) - x) <= spacing * 0.5));
  const result = { tokens: columns.flat(), daily: new Map(), closing: new Set() };
  for (const [i, tokens] of columns.entries()) {
    if (!tokens.length) continue;
    const text = linesOf([...tokens, ...row.cells[i]]).flatMap((line) => line.tokens).map((token) => token.text).join('');
    const byDay = /^金:(\d+)円土:(\d+)円$/.exec(text);
    if (byDay) {
      const [fri, sat] = [Number(byDay[1]), Number(byDay[2])].map((price) => (price > MAX_SLOT_PRICE || brokenPrice(price) ? '?' : price));
      result.daily.set(i, [{ label: '金', days: ['fri'], price: fri }, { label: '土', days: ['sat'], price: sat }, ...OTHER_DAYS.map((row) => ({ ...row }))]);
    } else if (/^12月\d{1,2}日1月\d{1,2}日のみ\d+円$/.test(text)) result.closing.add(i);
    else return null;
  }
  return result;
}

// 「※1月3日のみ「まふ・夜フリータイム」が翌1時、「時間制」が翌2時までとなります」: その日だけ「時間制」の終わりが早い。
// { days: [[月, 日]], end: 分 } か null（完全一致の形だけ）
export function earlyCloseNote(text) {
  const m = /^※((\d{1,2})月\d{1,2}日(?:、\d{1,2}日)*)のみ(?:「まふ・夜フリータイム」が翌\d{1,2}時、)?「時間制」が翌(\d{1,2})時までとなります。?$/.exec(text);
  if (!m) return null;
  return { days: [...m[1].matchAll(/(\d{1,2})日/g)].map((day) => [Number(m[2]), Number(day[1])]), end: 1440 + Number(m[3]) * 60 };
}

// ---- 時間の欄・帯の読み足し（昼通常・夜通常の行だけ。2026-12-24） ----
// 行の時刻が「始まり・終わり」の 2 つだけでない行を、決まった形のときだけ読む。どの形にも当たらなければ null（今までの理由で読まない）。

const END_WORD = /^(?:CLOSE|閉店|閉店時間|LAST)$/; // 閉店まで。時刻は書いていないので SPEC の CLOSE にする（9.5。時刻は推測しない）
const DASH_CELL = /^[ー―—-]$/;
const DAY_OF = { 月: 'mon', 火: 'tue', 水: 'wed', 木: 'thu', 金: 'fri', 土: 'sat', 日: 'sun', 祝: 'hol' };

// 1 つの語が 2 つに切れたもの（「翌3」「:00」、「(週末」「翌5:00)」）をつなぐ。同じ高さで、すぐ右に続くときだけ
function joinSplitWords(tokens) {
  const out = [];
  for (const line of linesOf(tokens, 3)) {
    for (const token of line.tokens) {
      const before = out.at(-1);
      const near = before && Math.abs(centerY(before) - centerY(token)) <= 3 && Math.abs(token.left - before.right) <= 8;
      if (near && ((/^翌?\d{1,2}$/.test(before.text) && /^:\d{2}$/.test(token.text))
        || (before.text === '(週末' && /^翌?\d{1,2}:\d{2}\)$/.test(token.text)))) {
        before.text += token.text;
        before.right = token.right;
      } else out.push({ ...token });
    }
  }
  return out;
}

// 終わりの時刻（分）。始まり以前なら翌日。翌日の正午より後・読めない語は null
function slotEnd(text, from) {
  const m = CLOCK_TEXT.exec(text);
  if (!m || Number(m[2]) > 24 || Number(m[3] ?? 0) > 59) return null;
  let value = Number(m[2]) * 60 + Number(m[3] ?? 0);
  if (m[1] || value <= from) value += 1440;
  return value > from && value <= 1440 + 12 * 60 ? value : null;
}

// 時間の欄の終わり。{ to（"CLOSE" か分）, byLabel（パターン→分）, extra（to より後の帯 { to, rows(price) }） } か null
function readSlotEnds(words, from, labels) {
  const end = (text) => slotEnd(text, from);
  const allUnknown = (to) => ({ to, rows: () => allDay('?') });
  if (words.length === 1) {
    const [word] = words;
    if (END_WORD.test(word)) return { to: 'CLOSE' };
    if (end(word) !== null) return { to: end(word) };
    // 「翌3:00or翌3:00」: 同じ時刻が 2 回。違う時刻なら決まらない
    const twice = /^(.+)or(.+)$/.exec(word);
    if (twice) return end(twice[1]) !== null && end(twice[1]) === end(twice[2]) ? { to: end(twice[1]) } : null;
    // 「翌5:00(日・祝は翌2:00)」: 早い終わりの後は、日・祝だけ実施なし
    const early = /^([^()]+)\(日・祝は([^()]+)\)$/.exec(word);
    if (early) {
      const [late, soon] = [end(early[1]), end(early[2])];
      if (late === null || soon === null || soon >= late) return null;
      return { to: soon, extra: { to: late, rows: (price) => [{ label: '日・祝', days: ['sun', 'hol'], price: null }, { label: '日・祝以外', days: ['rest'], price }] } };
    }
    return null;
  }
  if (words.length !== 2) return null;
  // 「AC4:00」「BD6:00」: 全部の列がどちらか 1 つに入ること
  const named = words.map((word) => /^([A-H]+)(翌?\d{1,2}:\d{2})$/.exec(word));
  if (named.every(Boolean)) {
    const byLabel = new Map();
    for (const m of named) for (const label of m[1]) {
      if (byLabel.has(label) || end(m[2]) === null) return null;
      byLabel.set(label, end(m[2]));
    }
    return byLabel.size === labels.length && labels.every((label) => byLabel.has(label)) ? { to: null, byLabel } : null;
  }
  // 「平日翌6:00」「週末翌7:00」: 週末がどの曜日かは書いていないので、早いほうまでを全日の帯、その後は "?"
  const week = [/^平日(.+)$/.exec(words[0]), /^週末(.+)$/.exec(words[1])];
  if (week.every(Boolean)) {
    const [soon, late] = week.map((m) => end(m[1]));
    return soon !== null && late !== null && soon < late ? { to: soon, extra: allUnknown(late) } : null;
  }
  const to = end(words[0]);
  if (to === null) return null;
  // 「翌1:00」「(BCE翌3:00)」: 書かれたパターンだけ終わりが違う
  const some = /^\(([A-H]+)(翌?\d{1,2}:\d{2})\)$/.exec(words[1]);
  if (some) {
    const value = end(some[2]);
    if (value === null || new Set(some[1]).size !== some[1].length || [...some[1]].some((label) => !labels.includes(label))) return null;
    return { to, byLabel: new Map([...some[1]].map((label) => [label, value])) };
  }
  // 「翌2:00」「(週末翌5:00)」「(5時)」: 遅い日の終わり。どの日かは決まらないので、その後は "?"
  const later = /^\((?:週末)?(翌?\d{1,2}(?::\d{2}|時))\)$/.exec(words[1]);
  if (later) return end(later[1]) !== null && end(later[1]) > to ? { to, extra: allUnknown(end(later[1])) } : null;
  return null;
}

const OTHER_DAYS = [{ label: '祝日（公式の表に無い）', days: ['hol'], price: '?' }, { label: 'ほかの曜日（公式の表に無い）', days: ['rest'], price: '?' }];
// 1 つのマスの曜日別の金額（「金370円」「土、日390円」、「金:250円」「土日:350円」）。曜日の付かない金額が混ざれば null。
// 書いていない曜日・祝日は "?"
function readDayPrices(tokens) {
  const rows = [];
  const seen = new Set(['hol']);
  for (const line of linesOf(tokens, 4)) {
    const m = /^([月火水木金土日祝曜、・]+):?(\d{1,3}(?:,\d{3})*)円$/.exec(line.tokens.map((token) => token.text).join(''));
    if (!m || m[1].includes('曜日') || m[1].includes('祝')) return null;
    const days = [...m[1].replace(/[曜、・]/g, '')].map((char) => DAY_OF[char]);
    const price = Number(m[2].replace(/,/g, ''));
    if (!days.length || days.some((day) => seen.has(day)) || new Set(days).size !== days.length || price > MAX_SLOT_PRICE || brokenPrice(price)) return null;
    days.forEach((day) => seen.add(day));
    rows.push({ label: m[1], days, price });
  }
  if (rows.length < 2) return null;
  return [...rows, ...OTHER_DAYS.map((row) => ({ ...row }))];
}

function readSplitSlot(row, group, { labels, centers, spacing, timeLeft, unitLeft }) {
  const { others } = row;
  const inTime = (token) => centerX(token) >= timeLeft && centerX(token) < unitLeft;
  if (row.stray || (row.times.length === 2
    && others.every((token) => LATER_CELL.test(token.text) && inTime(token)))) return null;
  if (!row.units.some((token) => /^30分(?:ごと|毎)?$/.test(token.text)) || row.units.some((token) => !/^(?:30分|ごと|毎|30分ごと|30分毎)$/.test(token.text))) return null;
  const [first, ...words] = joinSplitWords([...row.times, ...others.filter(inTime)]).map((token) => token.text);
  const start = /^(\d{1,2}):(\d{2})~?$/.exec(first ?? '');
  if (!start) return null;
  const from = Number(start[1]) * 60 + Number(start[2]);
  let ends = from >= 300 && from < 1440 ? readSlotEnds(words, from, labels) : null;
  if (!ends) return null;

  const own = labels.map(() => []); // 列ごとの、金額のほかの文字
  let rest = others.filter((token) => !inTime(token));
  const restText = linesOf(rest, 3).flatMap((line) => line.tokens.map((token) => token.text)).join('');
  const simple = Number.isInteger(ends.to) && !ends.byLabel && !ends.extra;
  const except = /^\(土\)以外は(翌\d{1,2}:\d{2})まで$/.exec(restText);
  const side = /^金・土\d{1,2}月\d{1,2}日~\d{1,2}月\d{1,2}日上記以外は(\d{1,2}時)閉店$/.exec(restText);
  if (except || side) {
    // 土曜（金・土）だけ書かれた終わりまで。ほかの日は早い終わりまでを帯にし、その後は "?"（日付の付いた日・注記の掛かる列を決めない）
    const soon = slotEnd((except ?? side)[1], from);
    if (!simple || soon === null || soon >= ends.to) return null;
    const late = except ? { label: '土', days: ['sat'] } : { label: '金・土', days: ['fri', 'sat'] };
    ends = { to: soon, extra: { to: ends.to, rows: (price) => [{ ...late, price }, { label: 'ほかの日', days: ['rest'], price: '?' }] } };
    rest = [];
  }
  for (const token of rest) {
    const column = centers.findIndex((x) => Math.abs(x - centerX(token)) <= spacing * 0.45);
    if (column < 0) return null;
    own[column].push(token);
  }

  const cells = [];
  const parts = [];
  for (let i = 0; i < labels.length; i += 1) {
    const list = row.cells[i];
    const words2 = joinSplitWords(own[i]).map((token) => token.text);
    let to = ends.byLabel?.get(labels[i]) ?? ends.to;
    let extra = ends.extra ?? null;
    let price = '?';
    if (list.length === 1) price = NOT_OFFERED.test(list[0].text) ? null : yenOf(list[0].text);
    if (Number.isInteger(price) && price > MAX_SLOT_PRICE) return null;
    let rows = allDay(price);
    if (words2.length === 1 && DASH_CELL.test(words2[0]) && !list.length) {
      // 「ー」: この行はこのパターンの行ではない。同じ名前の別の行にこの列の金額があること（mergeDashRows）
      cells.push(null);
      parts.push(null);
      continue;
    }
    if (words2.length === 1 && /まで$/.test(words2[0]) && CLOCK_TEXT.test(words2[0].replace(/まで$/, ''))) {
      // 金額のマスの中の「翌4:00まで」: この列だけの終わり。「まで」の無い時刻は始まりかもしれないので読まない（下で理由つきの不明になる）
      if (list.length !== 1 || !simple) return null;
      to = slotEnd(words2[0].replace(/まで$/, ''), from);
      if (to === null) return null;
      extra = null;
    } else if (words2.length) {
      rows = readDayPrices([...list, ...own[i]]);
      if (!rows || extra) return null;
      price = '?';
    }
    cells.push(price);
    const window = { from: clockShow(from), to: to === 'CLOSE' ? to : clockShow(to) };
    parts.push([{ window, rows }, ...(extra ? [{ window: { from: clockShow(to), to: clockShow(extra.to) }, rows: extra.rows(price) }] : [])]);
  }
  // 行の時間帯は、列の中でいちばん遅い終わりまで（重なりと、閉店の遅い日の注記の検査に使う）
  const tos = parts.filter(Boolean).flat().map((part) => part.window.to);
  if (!tos.length || (tos.includes('CLOSE') && group !== '夜')) return null;
  // 日によって終わりが違い、一部の日が "?" になる話は、原文を表示用に残す
  const later = ends.extra ? [others.filter(inTime).length || row.times.length ? linesText([...row.times, ...others.filter(inTime)]) : '', except || side ? linesText(others.filter((token) => !inTime(token))) : ''].filter(Boolean).join(' ') : null;
  return { group, window: { from: clockShow(from), to: tos.sort().at(-1) }, cells, parts, ...(later ? { later } : {}) };
}

// 終わりが CLOSE の行に、表の下の注記が閉店の時刻を書いているとき（決まった文だけ）: 早い閉店までを全日の帯にし、遅い閉店までの間は、
// 遅い日と曜日で書かれた日（金・土）だけ金額、ほかは "?"（日付の付いた日・「週末・年末等」は決めない）。当てはまれば true
function closeFromNote(text, out, firstStart) {
  const row = out.find((item) => item.window.to === 'CLOSE');
  if (!row) return false;
  const clean = text.replace(/。$/, '');
  const byDay = /^※\d{1,2}\/\d{1,2}~\d{1,2}\/\d{1,2}と金・土曜日は(翌\d{1,2}:\d{2})まで、その他は(翌\d{1,2}:\d{2})までの営業です$/.exec(clean);
  const byWeek = /^※平日は(\d{1,2}:\d{2})~(翌\d{1,2}:\d{2})、週末・年末等は\1~(翌\d{1,2}:\d{2})の営業となります$/.exec(clean);
  if (!byDay && !(byWeek && clockMinutes(byWeek[1]) === firstStart)) return false;
  const from = clockMinutes(row.window.from);
  const [soon, late] = (byDay ? [byDay[2], byDay[1]] : [byWeek[2], byWeek[3]]).map((clock) => slotEnd(clock, from));
  if (soon === null || late === null || soon >= late || late - 1440 > firstStart) return false;
  row.window = { from: row.window.from, to: clockShow(late) };
  row.parts = row.parts.map(([base], i) => [
    { ...base, window: { from: row.window.from, to: clockShow(soon) } },
    {
      window: { from: clockShow(soon), to: clockShow(late) },
      rows: byDay ? [{ label: '金・土', days: ['fri', 'sat'], price: row.cells[i] }, { label: 'ほかの日', days: ['rest'], price: '?' }]
        : allDay('?'),
    },
  ]);
  return true;
}

// 「ー」のある同じ名前の 2 行（終わりの時刻ごとに行を分けた表）を 1 つにする。どの列も、ちょうど片方の行だけに金額の欄があること
function mergeDashRows(out, item) {
  const at = out.findIndex((row) => row.group === item.group);
  const before = out[at];
  if (!before?.parts || !item.parts || before.parts.some((part, i) => !part === !item.parts[i])) return false;
  out[at] = {
    group: item.group,
    window: before.window.to > item.window.to ? before.window : item.window,
    cells: before.cells.map((cell, i) => (before.parts[i] ? cell : item.cells[i])),
    parts: before.parts.map((part, i) => part ?? item.parts[i]),
  };
  return true;
}

// parts のある表の、列ごとの帯の並びの検査。決まらない列（「ー」だけ）が残る・帯が重なる・CLOSE が最後でなければその理由
function splitBandsReason(out, count) {
  if (!out.some((row) => row.parts)) return null;
  if (out.some((row) => row.parts?.some((part) => !part))) return 'pattern-dash-cell';
  for (let i = 0; i < count; i += 1) {
    const windows = out.flatMap((row) => partsOf(row)[i]).map((part) => part.window).sort((a, b) => a.from.localeCompare(b.from));
    if (windows.some((window, k) => k && (windows[k - 1].to === 'CLOSE' || window.from < windows[k - 1].to))) return 'pattern-band-overlap';
    const last = windows.at(-1).to;
    if (last !== 'CLOSE' && clockMinutes(last) - 1440 > clockMinutes(windows[0].from)) return 'pattern-band-overlap';
  }
  return null;
}

// 隣の載せないプランの行の金額が高い位置に描かれ、行の境（金額の行の中間）が昼通常・夜通常の行の時刻を僅かに越えたとき、
// その時刻を元の行に戻す。時刻が 1 つしか無い行で、欠けた側の境から 2 以内にある隣の行の端の時刻だけ。隣の行（金額が
// 2 段に分かれた行もあるので、次の昼通常・夜通常の行まで）に始まりと終わりの組が残らなければ、その時刻は隣の行のものかもしれないので戻さない
function returnEdgeClocks(rows, clusters) {
  rows.forEach((row, i) => {
    if (!SLOT_ROW.test(row.name) || row.times.length !== 1) return;
    const below = centerY(row.times[0]) < clusters[i].y; // 始まりだけある → 終わりは下
    const next = rows[below ? i + 1 : i - 1];
    if (!next || SLOT_ROW.test(next.name)) return;
    let count = 0;
    for (let k = below ? i + 1 : i - 1; rows[k] && !SLOT_ROW.test(rows[k].name); k += below ? 1 : -1) count += rows[k].times.length;
    if (count < 3 || count % 2 === 0) return;
    const clock = below ? next.times[0] : next.times.at(-1);
    if (!clock || Math.abs(centerY(clock) - (below ? row.end : row.top)) > 2) return;
    next.times = next.times.filter((token) => token !== clock);
    next.used.delete(clock);
    row.times = below ? [row.times[0], clock] : [clock, row.times[0]];
    row.used.add(clock);
  });
}

// 1 ページのパターンごと料金の表を読む。{ title, columns, rows, flags, requirement, minStay } か { reason, detail }。
// rows は載せる 30 分の行（group: 昼・夜）だけ。cells は columns の順で、整数・null（未実施）・"?"（欄に金額が無い）
export function readPatternTable(raw) {
  // 行の名前が読めない表だけ、時間帯の欄の「始まり・終わり」を行の枠にして読み直す（金額が 2 段に分かれた行・金額の無い行で、
  // 金額の高さだけでは行の境が決まらない表）。はじめから読める表の読み方は変えない
  const read = readPatternRows(raw, false);
  const again = /^pattern-(?:row|unit) /.test(read.detail ?? '') || (read.reason && raw.some((token) => norm(token[0]).includes('時間制')));
  return again ? readPatternRows(raw, true) : read;
}

function readPatternRows(raw, byBox) {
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
  // とても小さく描かれた表（八街店。字の高さが 4 ほど）は、第 1 行が 12 より近い
  const near = head[0].bottom - head[0].top < 4.5 ? 5 : 12;
  const onHeaderAll = tokens.filter((token) => Math.abs(centerY(token) - headerY) <= near
    || (/^(?:料金|体系)$/.test(token.text) && Math.abs(centerY(token) - headerY) <= 16));
  const timeHead = onHeaderAll.find((token) => /^時間帯?$/.test(token.text));
  if (!timeHead || timeHead.left <= head[0].right) return { reason: 'unreadable', detail: 'pattern-header' };
  const priceHead = onHeaderAll.find((token) => /^料金(?:体系)?$|^体系$/.test(token.text) && token.left > timeHead.right);
  const heads = onHeaderAll.filter((token) => patternHead(token.text) && token.left > (priceHead ?? timeHead).right)
    .sort((a, b) => a.left - b.left);
  const headOf = heads.map((token) => patternHead(token.text));
  const labels = headOf.map((item) => item.label);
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
  // 小さく描かれた表では、第 1 行の「30分」も見出しの行の下に近い。時刻と同じ確かめ方で、第 1 行の単位として読む
  const strayUnits = onHeaderAll.filter((token) => /^30分$/.test(token.text) && centerY(token) - headerY > 4
    && centerX(token) >= unitLeft && token.right < colLeft);
  const onHeader = onHeaderAll.filter((token) => !strayClocks.includes(token) && !strayUnits.includes(token));
  // ほかに見出しの行の語が無いこと（「※平日は」など、列の意味が変わる見出しは読まない）
  const headerWords = new Set(['コース名', '時間帯', '時間', '料金体系', '料金', '体系', ...heads.map((token) => token.text)]);
  if (onHeader.some((token) => !headerWords.has(token.text) && centerY(token) - headerY > -4)) {
    return { reason: 'unreadable', detail: 'pattern-header-extra' };
  }
  const headerBottom = Math.max(...onHeader.map((token) => token.bottom));
  const footer = tokens.filter((token) => token.text.startsWith('※表記は全て税込') && token.top > headerBottom);
  const bottom = footer.length ? Math.min(...footer.map((token) => token.top)) : Infinity;
  const bodyAll = tokens.filter((token) => token.top > headerBottom - 1 && token.bottom < bottom + 1);
  // 「営業時間・実施時間」の行（列ごとの営業時間）があれば、表の行とは別に読む
  const firstRow = Math.min(...bodyAll.filter((token) => /^朝うた/.test(token.text)).map(centerY)) - 12;
  const hours = Number.isFinite(firstRow) ? columnHours(bodyAll, centers, spacing, firstRow) : null;
  // 列ごとの営業時間が書いてあるのに読めなければ、帯が営業時間より広いかもしれない
  if (!hours && bodyAll.some((token) => /営業時間|実施時間/.test(token.text) || ((CLOCK.test(token.text) || EITHER_END.test(token.text))
    && centerY(token) < firstRow && centerX(token) >= colLeft && centerX(token) <= colRight))) return { reason: 'unreadable', detail: 'pattern-time hours' };
  const body = hours ? bodyAll.filter((token) => !hours.tokens.includes(token)) : bodyAll;

  // 金額の行: 列の中の金額と「未実施」を高さでまとめる
  const isCell = (token) => AMOUNT.test(token.text) || NOT_OFFERED.test(token.text);
  const cellTokens = body.filter((token) => isCell(token) && centerX(token) >= colLeft && centerX(token) <= colRight);
  // 1 つの行の金額が少しずれて 2 段に描かれていることがある（列が重ならず、14 より近ければ 1 つの行）
  let clusters = [];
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
  const boxes = byBox ? rowBoxes(body, timeLeft, unitLeft) : [];
  clusters = clustersInBoxes(clusters, boxes);
  const consumed = new Set([...onHeader, ...(hours?.tokens ?? [])]);
  const rows = [];
  clusters.forEach((cluster, index) => {
    const top = index ? (clusters[index - 1].y + cluster.y) / 2 : headerBottom;
    const end = index + 1 < clusters.length ? (cluster.y + clusters[index + 1].y) / 2 : (Number.isFinite(bottom) ? bottom : cluster.y + 40);
    const inside = body.filter((token) => centerY(token) > top && centerY(token) <= end);
    const name = inside.filter((token) => centerX(token) < timeLeft && !token.text.startsWith('※'))
      .sort((a, b) => a.top - b.top || a.left - b.left);
    const times = inside.filter((token) => (CLOCK.test(token.text) || (hours && EITHER_END.test(token.text))) && centerX(token) >= timeLeft && centerX(token) < unitLeft)
      .sort((a, b) => centerY(a) - centerY(b));
    const unitsAll = inside.filter((token) => centerX(token) >= unitLeft && centerX(token) < colLeft && !CLOCK.test(token.text));
    // 30 分の行の名前の言い換え。名前の字の高さが揃わない行は、行ごとに左から読んだ順でも確かめる
    const slot = slotName(name.map((token) => token.text).join(''))
      ?? slotName(linesOf(name).flatMap((line) => line.tokens).map((token) => token.text).join('')) ?? overlappedSlotName(name, raw);
    // 行の枠の外（行と行の間）に書いた「※金土祝前は翌5:00まで」などは、単位ではなく表の注記として読む（classifyNote）
    const box = boxes.find((item) => cluster.y > item.top - 4 && cluster.y < item.end + 4);
    const between = slot && box ? unitsAll.filter((token) => centerY(token) < box.top - 4 || centerY(token) > box.end + 4) : [];
    const units = unitsAll.filter((token) => !between.includes(token));
    const cells = labels.map(() => []);
    let stray = false;
    for (const token of cluster.tokens) {
      const column = centers.reduce((best, x, i) => (Math.abs(x - centerX(token)) < Math.abs(centers[best] - centerX(token)) ? i : best), 0);
      if (Math.abs(centers[column] - centerX(token)) > spacing * 0.45) stray = true;
      else cells[column].push(token);
    }
    const used = new Set([...name, ...times, ...units, ...cluster.tokens]);
    const others = inside.filter((token) => !used.has(token) && !between.includes(token));
    rows.push({ name: slot?.name ?? name.map((token) => token.text).join(''), nameText: linesText(name), slot, times, units, cells, stray, others, used, top, end });
  });

  returnEdgeClocks(rows, clusters);
  // 見出しの行の下半分の時刻は、その行の 2 つの時刻（始まり・終わり）の始まりで、その行が載せないプラン（朝うたなど）のときだけ読む
  for (const unit of strayUnits) {
    const row = rows.find((item) => item.units.includes(unit));
    if (!row || !SKIPPED_PLAN.test(row.name) || SLOT_ROW.test(row.name)) return { reason: 'unreadable', detail: 'pattern-header-extra' };
  }
  for (const clock of strayClocks) {
    const row = rows.find((item) => item.times.includes(clock));
    if (!row || row.times.length !== 2 || row.times[0] !== clock || clockMinutes(row.times[0].text) >= clockMinutes(row.times[1].text)
      || !SKIPPED_PLAN.test(row.name) || SLOT_ROW.test(row.name)) {
      return { reason: 'unreadable', detail: 'pattern-header-extra' };
    }
  }
  const out = [];
  const systems = new Map(); // 「時間制」の行（group → 行）。閉店の違う 2 つ目の行とまとめる
  const closings = new Map(); // 「12月20日 1月3日のみ」の付いた列（group → 列の番号）。2 つ目の行に同じ列の金額が無ければ読まない
  const laterRows = new Map(); // 「(週末5:00)」を読んだ行（group → 語）。最後の帯でなければ読まない（MK-01）
  const weekdayRules = []; // 行の名前の「平日15時開店」（日ごとの営業時間の決まり）
  const keptTexts = []; // 帯の終わりより後まで営業する話・載せない別料金（NOTICE_NOTES）の原文（表示用の notices に残す）
  for (const row of rows) {
    const group = SLOT_ROW.exec(row.name)?.[1];
    if (!group) {
      // 載せないプランの行。知らない名前の行がある表は、30 分の別の料金かもしれないので読まない。
      // ただし料金体系の欄が「1回利用ごと」だけの行（フリータイム・パック）と、載せないプランの名前の後ろ半分は 30 分の料金の行ではない
      const perVisit = row.units.length > 0 && row.units.every((token) => PER_VISIT_UNIT.test(token.text)) && row.units.some((token) => /^1回/.test(token.text));
      // 金額の無い載せない行（全部の列が空の朝うた）が、昼通常・夜通常の行と 1 つになっている。行の枠で読み直す（readPatternTable）
      if (/(?:昼|夜)(?:通常|時間制)/.test(row.name)) return { reason: 'unreadable', detail: `pattern-row ${row.name}`.slice(0, 200) };
      if (!OTHER_ROW.test(row.name) && !SKIPPED_PLAN.test(row.name) && !/^深夜/.test(row.name) && !SKIPPED_FRAGMENT.test(row.name) && !perVisit
        && !continuedPlan(rows, row, (name) => !SLOT_ROW.test(name) && (OTHER_ROW.test(name) || SKIPPED_PLAN.test(name)))) {
        return { reason: 'unreadable', detail: `pattern-row ${row.name || '(名前なし)'}`.slice(0, 200) };
      }
      for (const token of row.used) consumed.add(token);
      continue;
    }
    // 名前の中の閉店・最終受付（slot）、列ごとの営業時間（hours）、時間制の行は、下の読み方だけで読む
    const plainName = !row.slot?.timeSystem && row.slot?.lastEntry === undefined && row.slot?.laterEnd === undefined && !row.slot?.weekday;
    const split = plainName && !hours && !headOf.some((item) => item.uncertain) ? readSplitSlot(row, group, { labels, centers, spacing, timeLeft, unitLeft }) ?? readNoteRow(row, group, { labels, centers, spacing, timeLeft, unitLeft, tokens, raw }) : null;
    if (split) {
      const { later: _, ...band } = split;
      if (!out.some((item) => item.group === group)) out.push(band);
      else if (!mergeDashRows(out, band)) return { reason: 'unreadable', detail: `pattern-same-row ${group}` };
      for (const token of [...row.used, ...row.others]) consumed.add(token);
      if (split.later) keptTexts.push(`${row.nameText} ${split.later}`);
      continue;
    }
    // 時間帯の欄の「(週末5:00)」は、帯の終わりより後なら読む（下で確かめる）。ほかの文字がある行は読まない
    const later = row.others.filter((token) => LATER_CELL.test(token.text) && centerX(token) >= timeLeft && centerX(token) < unitLeft);
    // 時間制の行の列の中の決まった文字（「金:220円 土:308円」「12月20日 1月3日のみ」）は、その列だけの話として読む（下で "?" か早い閉店にする）
    const inColumns = row.slot?.timeSystem ? timeSystemCells(row, centers, spacing) : null;
    if (inColumns) row.others = row.others.filter((token) => !inColumns.tokens.includes(token));
    for (const token of inColumns?.tokens ?? []) row.used.add(token);
    if (row.stray || row.others.length > later.length) return { reason: 'notice_unclear', detail: `pattern-row-note ${group} ${row.others.map((token) => token.text).join(" ")}`.slice(0, 200) };
    if (row.times.length !== 2) return { reason: 'unreadable', detail: `pattern-time ${group}` };
    const unitInName = !row.units.length && row.slot?.unitInName; // 料金体系の欄が無く、名前に「30分毎」とある
    if (!(unitInName || row.units.some((token) => /^30分(?:ごと|毎)?$/.test(token.text))) || row.units.some((token) => !/^(?:30分|ごと|毎|30分ごと|30分毎)$/.test(token.text))) {
      return { reason: 'unreadable', detail: `pattern-unit ${group}` };
    }
    const endText = row.times[1].text.replace(EITHER_END, '翌$3:$4'); // 「翌3:00or5:00」は遅いほう。列の営業時間（hours）で切る
    const window = parseWindow(`${row.times[0].text}~${endText}`);
    if (!window || window.from === 'OPEN' || window.to === 'CLOSE') return { reason: 'unreadable', detail: `pattern-time ${group}` };
    // 「(週末5:00)」を通すのは、夜の行の終わりの時刻に付いたもの（その時刻の近く）で、帯の終わり以後・翌日の正午までの時刻だけ。
    // 昼の行の終わり・夜の行の始まりに付いたものは、帯の境が変わる話（週末は昼が 20 時まで・夜が 17 時から）かもしれない（MK-01）。
    // 夜の行が最後の帯であることは、行を全部読んだ後に確かめる
    const endValue = clockMinutes(window.to);
    if ((row.slot?.lastEntry !== undefined && row.slot.lastEntry !== endValue) || (row.slot?.laterEnd !== undefined && row.slot.laterEnd < endValue)) {
      return { reason: 'notice_unclear', detail: `pattern-row-end ${group}` };
    }
    if (row.slot?.weekday) {
      const rule = hours ? null : weekdaySlotRule(row.slot.weekday, window);
      if (!rule) return { reason: 'notice_unclear', detail: `pattern-row-end ${group}` };
      weekdayRules.push(rule);
      keptTexts.push(`${row.nameText} ${row.times[0].text}~${row.times[1].text}`);
    }
    const distance = (a, b) => Math.hypot(centerX(a) - centerX(b), centerY(a) - centerY(b));
    for (const token of later) {
      const m = LATER_CELL.exec(token.text);
      let value = Number(m[2]) * 60 + Number(m[3]);
      if (m[1] || value < clockMinutes(window.from)) value += 1440;
      const nearEnd = distance(token, row.times[1]) < distance(token, row.times[0]);
      if (group !== '夜' || !nearEnd || value < clockMinutes(window.to) || value > 1440 + 12 * 60) {
        return { reason: 'notice_unclear', detail: `pattern-row-note ${group} ${row.others.map((item) => item.text).join(' ')}`.slice(0, 200) };
      }
    }
    if (later.length) laterRows.set(group, later.map((token) => token.text).join(' '));
    if (later.length || row.slot?.laterEnd !== undefined) {
      keptTexts.push([row.nameText, `${row.times[0].text}~${row.times[1].text}`, ...later.map((token) => token.text)].join(' '));
    }
    for (const token of later) row.used.add(token);
    const cells = row.cells.map((list, i) => {
      if (list.length !== 1 || headOf[i].uncertain || inColumns?.daily.has(i)) return '?';
      if (NOT_OFFERED.test(list[0].text)) return null;
      const price = yenOf(list[0].text);
      return row.slot?.weekday && price === 0 ? '?' : price; // 新しく読む行の 0 円は、欄に残ったひな形の値かもしれない（rownotes.mjs の readCell と同じ）
    });
    if (cells.some((cell) => Number.isInteger(cell) && cell > MAX_SLOT_PRICE)) return { reason: 'implausible', detail: `pattern-price ${group}` };
    const item = { group, window, cells };
    if (hours) {
      item.parts = cells.map((price, i) => partsInHours(window, price, hours.of[i]));
      if (item.parts.some((parts) => !parts.length)) return { reason: 'unreadable', detail: `pattern-time ${group}` };
    }
    else if (inColumns?.daily.size) item.parts = cells.map((price, i) => [{ window, rows: inColumns.daily.get(i) ?? allDay(price) }]);
    const system = { ...item, lists: row.cells };
    const twin = out.findIndex((other) => other.group === group);
    if (twin >= 0) {
      const before = systems.get(group);
      if (!before || !row.slot?.timeSystem || hours || before.window.from !== window.from || before.window.to === window.to) {
        return { reason: 'unreadable', detail: `pattern-same-row ${group}` };
      }
      out[twin] = joinTimeSystem(before, system);
      systems.delete(group); // 3 つ目の行は読まない
    } else {
      out.push(item);
      if (row.slot?.timeSystem) systems.set(group, system);
    }
    if (inColumns?.closing.size && twin < 0) closings.set(group, inColumns.closing);
    for (const token of row.used) consumed.add(token);
  }
  if (!out.length) return { reason: 'unreadable', detail: 'pattern-no-slot' };
  for (const [group, columns] of closings) {
    const joined = out.find((item) => item.group === group);
    if ([...columns].some((i) => joined.parts?.[i]?.length !== 2)) return { reason: 'notice_unclear', detail: `pattern-row-note ${group}` };
  }
  // 時間帯が重なる（「昼 12:00～20:00」と「夜 18:00～」）なら、どちらの料金か決められない
  out.sort((a, b) => a.window.from.localeCompare(b.window.from));
  // 重なる時間だけを "?" にできる形なら、そこだけを決めない
  const overlap = splitOverlap(out);
  if (overlap) out.splice(0, out.length, ...overlap);
  for (let i = 1; i < out.length; i += 1) {
    if (clockMinutes(out[i].window.from) < endMinutes(out[i - 1].window)) return { reason: 'unreadable', detail: 'pattern-band-overlap' };
  }
  if (out.at(-1).window.to !== 'CLOSE' && endMinutes(out.at(-1).window) - 1440 > clockMinutes(out[0].window.from)) return { reason: 'unreadable', detail: 'pattern-band-overlap' };
  const splitReason = splitBandsReason(out, labels.length);
  if (splitReason) return { reason: 'unreadable', detail: splitReason };
  const notLast = out.slice(0, -1).find((item) => laterRows.has(item.group));
  if (notLast) return { reason: 'notice_unclear', detail: `pattern-row-note ${notLast.group} ${laterRows.get(notLast.group)}`.slice(0, 200) };

  // 題の行（2名様以上・お1人様利用・注文の条件）
  const titleLine = tokens.filter((token) => (Math.abs(centerY(token) - centerY(title)) < 8 && !(onHeader.includes(token) && /^(?:コース名|時間帯|料金体系|[A-Z])$/.test(token.text)))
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
  let kind = /お1人様利用|1人カラオケ|お1人様用|お一人様料金|お1人様料金|おひとり様料金|1名様料金/.test(titleText) ? 'solo' : /2名様以上/.test(titleText) ? 'group' : 'all';
  // 「(会員様)」の題（段階 A）: 表の金額が会員のものという意味だけ。表の金額は元から会員の金額で、一般は常に "?"（patternTable）なので、30 分の会員料金の読みは変わらない
  const knownTitle = titleText.replace(/パターンごと料金|\(2名様以上\)|\(会員様\)|\(お1人様利用\)|1人カラオケ|お一人様料金|お1人様料金|おひとり様料金|1名様料金|お1人様用|※ワンドリンクオーダー制|※ドリンク(?:バー)?オプション制|※ワンドリンク\(\d+円以上のドリンク\)制/g, '');
  const exactTitle = titleOf(EXACT_TITLES, knownTitle, titleText);
  if (knownTitle && (!exactTitle || (exactTitle.cellTimes && !everyCellTimed(out)))) return { reason: 'notice_unclear', detail: `pattern-title ${knownTitle}`.slice(0, 200) };
  kind = exactTitle?.kind ?? kind;
  requirement = exactTitle?.requirement ?? requirement;
  for (const token of titleLine) consumed.add(token);
  const beside = headerNote(onHeader, headerWords, titleLine);
  if (beside) return { reason: 'notice_unclear', detail: `pattern-header-note ${beside}`.slice(0, 200) };

  // 表の下と、行に属さない注記。題より上（同じページのカレンダー）は見ない。
  // 載せないプランの行の中の文字（金額の欄の「※12月25日のみ実施」、時間帯の欄の「3時間」など）は、その行の話として無視する。
  // ただしコース名の欄にある「※」で始まる文字は、表全体への注記かもしれないので読む
  const skipped = rows.filter((row) => !SLOT_ROW.test(row.name));
  // 行の時刻より外（行と行の間）にある「※」の文と、30 分の料金の語（SLOT_TALK）がある文は、その行の話と決めずに読む。
  // 時刻が 1 つしか読めない行は、始まりだけか終わりだけかが決まらないので、上でも下でも外とみなす。
  // 「※18:00」のように印の付いた時刻だけの文字は、その行の時刻（表の下の注記を指す印）で、文ではない
  const rowOf = (token) => skipped.find((row) => centerY(token) > row.top && centerY(token) <= row.end);
  const betweenRows = (token) => {
    const times = rowOf(token)?.times;
    return Boolean(times) && token.text.startsWith('※') && !/^※翌?\d{1,2}:\d{2}$/.test(token.text) && (!times.length || centerY(token) < centerY(times[0]) - 1 || centerY(token) > centerY(times.at(-1)) + 1);
  };
  const allDayCell = (token) => token.text === '全日' && centerX(token) >= timeLeft && centerX(token) < unitLeft; // 時間帯の欄の「全日」（飲み放題の行）
  const slotTalk = new Set(linesOf(tokens.filter((token) => !onHeader.includes(token) && rowOf(token) && !allDayCell(token)), 3)
    .filter((line) => { const text = line.tokens.map((token) => token.text).join(''); return SLOT_TALK.test(text) || planOnly(text); }).flatMap((line) => line.tokens));
  const inSkipped = (token) => rowOf(token) && !slotTalk.has(token) && !betweenRows(token)
    && (centerX(token) >= timeLeft || !token.text.startsWith('※') || token.text === '※DB付き'); // 「※DB付き」は載せないプランの行の中にあるときだけその行の話
  const flags = new Set();
  // 同じページのカレンダー（題より上）はカレンダーの読み方が見る。ほかのページでは題より上の文字も注記として読む
  const calendarAbove = tokens.some((token) => token.text === '特別料金表カレンダー' && token.top < title.top);
  const left = tokens.filter((token) => (!consumed.has(token) || slotTalk.has(token) || betweenRows(token)) && !inSkipped(token)
    && (!calendarAbove || centerY(token) > centerY(title) + 4));
  const noteLines = [];
  // 載せないプランの行のすぐ下（次の行の前）に書いた文は、表示するときに、そのプランの名前を付ける（「夜フリータイム ※金土祝前は翌4:00まで」）
  const planAbove = new Map();
  for (const line of linesOf(left)) {
    const joined = line.tokens.map((token) => token.text).join('');
    const text = onlySkipped(joined) ? noteText(line.tokens, SKIPPED_PLAN) : joined;
    const above = betweenRows(line.tokens[0]) ? rows.filter((row) => row.times.length && centerY(row.times.at(-1)) < centerY(line.tokens[0])).at(-1) : null;
    planAbove.set(text, above && skipped.includes(above) && !planAbove.has(text) ? above.name : null);
    if (/^[、。,]/.test(text) && noteLines.length) noteLines[noteLines.length - 1] += text;
    else noteLines.push(text);
  }
  const bands = { firstStart: Math.min(...out.map((row) => clockMinutes(row.window.from))), latestEnd: Math.max(...out.map((row) => endMinutes(row.window))) };
  const systemRows = rows.some((row) => row.slot?.timeSystem);
  const earlyClose = [];
  const noteHours = [];
  const dayRules = [...weekdayRules];
  const needs = [];
  // 載せないプランの行の中でも、営業時間の話は捨てない（行の境や単位の欄に掛かって文字が分かれるので、同じ高さの文字を全部つないで読む）
  const planHours = planRowHours(linesOf(tokens, 2.5).filter((line) => line.tokens.some((token) => inSkipped(token) && hoursWords(token.text)))
    .map((line) => line.tokens.map((token) => token.text).join('')), bands.latestEnd);
  if (planHours.unclear) return { reason: 'notice_unclear', detail: `pattern-row-hours ${planHours.unclear}`.slice(0, 200) };
  noteHours.push(...planHours.hours);
  keptTexts.push(...planHours.texts);
  let friday = null;
  for (const text of joinSplitNotes(noteLines)) {
    const early = earlyCloseNote(text);
    if (early && systemRows) {
      earlyClose.push(early);
      keptTexts.push(text);
      continue;
    }
    if (closeFromNote(text, out, bands.firstStart)) {
      keptTexts.push(text);
      continue;
    }
    const inRow = rowNote(text, { rows, out, left });
    if (inRow) {
      if (inRow === 'keep') keptTexts.push(text);
      continue;
    }
    const note = classifyNote(text, bands) ?? contextNote(text, { tokens, kind });
    if (!note) return { reason: 'notice_unclear', detail: `pattern-note ${text}`.slice(0, 200) };
    if (note.flag) flags.add(note.flag);
    for (const flag of note.flags ?? []) flags.add(flag);
    if (note.hours) noteHours.push(note.hours);
    if (note.dayRules) dayRules.push(...note.dayRules);
    if (note.needs) needs.push(note.needs);
    if (note.keep) keptTexts.push(planAbove.get(text) ? `${planAbove.get(text)} ${text}` : text);
    friday = note.friday ?? friday;
  }
  // 載せないプランの行の中の、読んでよいと決めていない文
  const inHours = linesOf(tokens, 2.5).filter((line) => planHours.texts.includes(line.tokens.map((token) => token.text).join(''))).flatMap((line) => line.tokens);
  const read = new Set([...onHeader, ...titleLine, ...(hours?.tokens ?? []), ...inHours]);
  const inPlan = planRowNote({ rows, skipped, tokens, rowOf, left, read, timeLeft, unitLeft, colLeft, colRight, firstStart: bands.firstStart, centers })
    ?? unreadToken(tokens.filter((token) => !rowOf(token) && !(calendarAbove && centerY(token) <= centerY(title) - 8)), consumed, new Set(left), read);
  if (inPlan) return { reason: 'notice_unclear', detail: `pattern-plan-note ${inPlan}`.slice(0, 200) };
  if (flags.delete('noteOneDrink')) requirement ??= { order: ONE_DRINK };
  if (flags.delete('noteOptionOrder')) requirement ??= { order: { code: 'unknown', text: 'オプションオーダー制（飲み物の注文が要るか・最低額は公式の表から決まらない）' } };
  // 「1 人あたりの室料」と書いていない表は、部屋の料金かもしれない
  if (!flags.has('perPerson')) return { reason: 'unreadable', detail: 'pattern-not-per-person' };
  flags.delete('perPerson');
  const whole = tokens.map((token) => token.text).join('');
  return { kind, columns: labels, rows: out, flags: [...flags], requirement, minStay: /ご利用は1時間から/.test(whole) ? 60 : 0, dayRules, needs, noteLines,
    renamed: headOf.filter((item) => item.renamed).map((item) => item.label), when: Object.fromEntries(headOf.filter((item) => item.when).map((item) => [item.label, item.when])), earlyClose, keptTexts,
    ...(noteHours.length ? { hours: noteHours } : {}), ...(friday ? { friday } : {}) };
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
export function readCalendarText(text, reference, names = []) {
  let raw = String(text ?? '').normalize('NFKC');
  const start = raw.indexOf('特別料金表カレンダー');
  if (start < 0) return { reason: 'unreadable', detail: 'calendar-missing' };
  const before = beforeCalendar(raw.slice(0, start));
  if (before) return { reason: 'notice_unclear', detail: `calendar-note ${before}`.slice(0, 200) };
  // 題と曜日の見出しの間の ※ の文（「※金・土、12/25~1/3は翌5:00まで営業」）は headNote として返し、使う側が確かめる
  const headNote = /^特別料金表カレンダー\s+(※[^※]*?)\s+(?=日\s+月\s+火\s)/.exec(raw.slice(start))?.[1] ?? columnCloseHead(raw.slice(start));
  if (headNote) raw = raw.slice(0, start) + raw.slice(start).replace(headNote, '');
  const bodyEnd = raw.indexOf('※', start);
  let words = raw.slice(start, bodyEnd < 0 ? undefined : bodyEnd).split(/\s+/).filter(Boolean);
  const asOf = asOfDate(raw.slice(start)) ?? null;
  // カレンダーの下の ※ の文（同じ告知に続くパターンの表の文は、パターンの表の読み方が見る）
  const pattern = bodyEnd < 0 ? -1 : raw.indexOf('パターンごと料金', bodyEnd);
  const notes = bodyEnd < 0 ? [] : noteSentences(raw.slice(bodyEnd, pattern < 0 ? undefined : pattern));
  if (words[0] !== '特別料金表カレンダー') return { reason: 'unreadable', detail: 'calendar-head' };
  words = words.slice(1);
  if (isStoreName(words[0] ?? '')) words = words.slice(1); // 題の後の店名（「広大前店」）
  const solo = words[0] === '1人カラオケ'; // 1 名様のページの暦（柳井店）。2 名様以上のページの暦と同じことは、使う側が確かめる
  if (solo) words = words.slice(1);
  if (words.slice(0, 7).join() !== WEEK_HEAD.join()) return { reason: 'unreadable', detail: 'calendar-head' };
  let rest = words.slice(7);
  if (rest.slice(-7).join() === WEEK_HEAD.join()) rest = rest.slice(0, -7);
  const word = calendarWord(rest, names);
  if (word) return { reason: 'notice_unclear', detail: `calendar-note ${word}`.slice(0, 200) };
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
      const ok = labels.length === size && labels.every((label) => CAL_LABEL.test(label) || names.includes(label));
      for (let j = 0; j < size; j += 1) days.push({ date: dates[k++], label: ok ? labels[j] : null });
    }
  }
  return { days, asOf, notes, ...(headNote ? { headNote: norm(headNote) } : {}), ...(solo ? { solo } : {}) };
}

// 料金表と同じページにあるカレンダーを、文字の座標で読む。曜日の見出しの列に合う日付と、その下の見出しを組にする
export function readCalendarTokens(raw, reference, names = []) {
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
  const read = new Set(dateLines.flatMap((line) => line.tokens)); // 日付・見出しとして読んだ文字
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
    // 最初の週は、1 日（火曜）から始まって土曜まで詰まっていてもよい。曜日の列と日付の曜日が合うことは下で確かめる
    const late = n === 0 && filled[0] > 0 && filled.every((value, i) => value === 7 - filled.length + i);
    if (!late && (filled[0] !== 0 || filled.some((value, i) => value !== i))) return { reason: 'unreadable', detail: 'calendar-week' };
    const below = area.filter((token) => !CAL_DATE.test(token.text) && centerY(token) > line.y + 4 && centerY(token) < next - 4);
    const word = calendarWord(below.map((token) => token.text), names);
    if (word) return { reason: 'notice_unclear', detail: `calendar-note ${word}`.slice(0, 200) };
    let bad = false;
    for (const token of below) {
      read.add(token);
      const column = columnOf(token);
      if (column < 0 || !cells[column]) bad = true;
      else cells[column].labels.push(token.text);
    }
    weeks.push({ cells: cells.filter(Boolean), bad, late });
  }
  const stray = calendarStray(tokens, { used: read, limit, patternTitle });
  if (stray) return { reason: 'notice_unclear', detail: `calendar-note ${stray}`.slice(0, 200) };
  const monthDays = weeks.flatMap((week) => week.cells.map((cell) => CAL_DATE.exec(cell.date).slice(1, 3).map(Number)));
  const asOf = asOfDate(tokens.map((token) => token.text).join('')) ?? null;
  const dates = datesOf(monthDays, asOf ?? reference);
  if (!dates) return { reason: 'unreadable', detail: weeks[0].late ? 'calendar-week' : 'calendar-dates' };
  if (weeks[0].late && (dayNumber(dates[0]) + 4) % 7 !== 7 - weeks[0].cells.length) return { reason: 'unreadable', detail: 'calendar-week' };
  if (weeks.slice(0, -1).some((week) => week.cells.length !== 7 && !week.late)) return { reason: 'unreadable', detail: 'calendar-week' };
  const days = [];
  let k = 0;
  for (const week of weeks) {
    for (const cell of week.cells) {
      const ok = !week.bad && cell.labels.length === 1 && (CAL_LABEL.test(cell.labels[0]) || names.includes(cell.labels[0]));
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
  /^予告なく変更となる場合がございます$/, // 全店共通の断り書き（HEDGES と同じ意味）
  /^ダーツは最大\d時間までのご利用となります$/, // 部屋の料金の話ではない
];
const CALENDAR_RISK = /料金|価格|室料|円|休業|休み|閉店|割増|追加/;

// カレンダーの文や、カレンダーの期間に掛かる告知が、その期間の料金・営業を変えるかもしれないか（CONVB-06）。
// 載せないプランだけの話（ZEROカラの室料など）と、営業時間だけの話は変えない
export function calendarNoteTouches(text) {
  const clean = String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/[。.]+$/, '');
  if (CALENDAR_KNOWN_NOTES.some((pattern) => pattern.test(clean))) return false;
  if (onlySkipped(clean) && !/休業|臨時休|閉店/.test(clean)) return sharedNews(clean); // 「まふは未実施、12/31~1/3は600円」は、プランだけの話ではない
  return CALENDAR_RISK.test(clean) || planOnly(clean) || new RegExp(PERIOD_WORDS.source).test(clean);
}

// カレンダーの下の、決まった文に無い文（パターンの暦と A〜C の暦の両方で使う）が、日・時間・パターンの当て方を変えるかもしれないか。
// 語の一覧で危ない文を探すと、一覧に無い言い方（「クリスマスは早じまいします」「カレンダーと異なる日があります」）が黙って通るので、
// 読んでよい文のほうを決める: 決まった文・閉店が遅い日だけの話・載せないプランだけの話・暦の読めない週のマスの文字
// （blanks: 記号の足りない日の数。その週は "?" になっている）・字の無い切れ端。ほかの文が 1 つでもあれば店ごと読まない
// （甲府駅前店の「昼A夜 昼B夜 …」は、暦に重ねて書かれた昼と夜でパターンの違う日の印で、どの日のものかは文字だけでは決まらない）
export function calendarNoteUnclear(text, bands, blanks = 0) {
  const clean = noticeText(text).replace(/[。.]+$/, '');
  if (calendarNoteTouches(clean)) return true;
  if (CALENDAR_KNOWN_NOTES.some((pattern) => pattern.test(clean)) || longerOnly(clean, bands)) return false;
  if (onlySkipped(clean)) return !planNote(clean, { readable: () => false, plan: SKIPPED_PLAN });
  const cells = /^(?:通常|[A-Z])+$/.test(clean) ? clean.match(/通常|[A-Z]/g).length : 0;
  if (cells && cells <= blanks) return false;
  return /[\p{L}\p{N}]/u.test(clean);
}

// 日付のあるお知らせが、その日の開店・閉店・貸切など、営業する時間を変える話か（閉店が遅くなるだけの話を除く）
const HOURS_WORD = /営業|開店|開始|閉店|オープン|クローズ|OPEN|CLOSE|終了|終わり|まで|から|より|受付|[~〜]|\d[-ー－–—]\d{1,2}(?::|時)/i;
const CLOSED_WORD = /貸し?切(?!り?(?:でも?|も|は)?の?ご?(?:利用)?(?:可|OK|でき|出来|受付|承))|休館|休店|休ませ|全館|停電|断水|お休み|営業(?:いた|致)?し(?:ません|ない)|営業時間|時短|短縮|早仕舞|早じまい|開店時間|閉店時間|閉め(?!切)|閉館|(?:営業|利用|来店|入店|入室|案内)[^。]{0,8}?(?:でき(?:ません|ない|かね)|出来(?:ません|ない)|(?:いただ|頂)けません|いたしかね|不可)/;
const hoursTalk = (text, bands) => {
  const clean = noticeText(text);
  if (clean.split(/[。!?★☆●■◆※♪]/).every((part) => !part || longerOnly(part, bands))) return false;
  const rest = clean.replace(/24時間営業(?:中|実施中)?/g, '').replace(/正午/g, '12時')
    .replace(/(?:クーポン|割引|優待|特典|ポイント)券?[^。、]{0,12}(?:ません|ない)/g, ''); // 割引が使えない日の話は、営業する時間を変えない
  return CLOSED_WORD.test(rest) || (/\d{1,2}(?::\d{2}|時(?!間))/.test(rest) && HOURS_WORD.test(rest));
};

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
const FOLLOWS = /^(?:\([^()]{0,6}\))?[~〜∼‐‑−–—―→・、,]$/;
const AS_OF = /^(?:\([^()]{0,6}\))?(?:現在|時点|更新|掲載|発行|作成|付け?)/;
// 「12月31日・1日」: 月の無い日が前の日より小さければ、次の月
const monthAfter = (last, day) => (last.day === null || Number(day) >= last.day ? { year: last.year, month: last.month }
  : { year: last.year && last.month === 12 ? last.year + 1 : last.year, month: (last.month % 12) + 1 });
const RANGE = /^(?:[~〜∼\-ー－‐‑−–—―→]|から|より)$/;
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
    else if (d4 && last) item = { ...base, ...monthAfter(last, d4), day: d4, follows: true };
    else if (m5) item = { ...base, year: y5, month: m5, day: null };
    else if (d6 && last && last.day !== null && FOLLOWS.test(text.slice(last.end, match.index))) {
      item = { ...base, ...monthAfter(last, d6), day: d6, follows: true };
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
    const year = item.year ?? yearOf(item.month, item.day ?? 15, /^\(([月火水木金土日])/.exec(text.slice(item.end))?.[1]);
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

// 店ページのお知らせで、料金・休業・時間・変更・時期の語が 1 つも無い文（開店の知らせなど）の年: お知らせの日付（reference）にいちばん近い年。
// 曜日が書いてあれば、その曜日に合う年だけから選ぶ。料金や営業に関わる文は、両方の年の読み方（yearRules）のまま
const NEWS_AFFECTS = /料金|室料|価格|円|無料|割引|割増|増し|値|休業|休み|閉店|時間|変更|短縮|延長|実施|限定|終了/;
const affectsPrice = (text) => NEWS_AFFECTS.test(text) || new RegExp(PERIOD_WORDS.source).test(text);
function nearestYear(reference) {
  return (month, day, week = null) => {
    const year = new Date(reference * DAY).getUTCFullYear();
    const years = [year - 1, year, year + 1].filter((y) => !week || '日月火水木金土'[new Date(dayOf(y, month, day) * DAY).getUTCDay()] === week);
    return (years.length ? years : [year - 1, year, year + 1])
      .reduce((best, y) => (Math.abs(dayOf(y, month, day) - reference) < Math.abs(dayOf(best, month, day) - reference) ? y : best));
  };
}

// 告知の文から期間を読む。{ undated: 語があるのに日付が無い, spans: [{start, end, text}] }（start・end は日の番号。開いた端は ±Infinity）。
// readDay は店を読んだ日（日の番号）。読んだ日より前に終わっていた期間（読んだときにもう古かった告知）は返さない。
// 読んだ日に終わっていなかった期間は、変換する日が過ぎても返す（変換する日で本体を変えない）
export function noticeSpans(items, readDay) {
  const spans = [];
  const hedgeTexts = []; // 読まずに飛ばした共通の断り書き（時期の語のあるもの）。注意する幅の元（U-04）
  let undated = null;
  for (const { text: raw, reference, tag, plain } of items) {
    // 表示の文: 全体が短ければ全体、長ければその節（noticeText は空白を消すだけなので、節の数は同じ）
    const whole = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
    const parts = whole.split(/[。※◆■●★☆]/);
    for (const [index, clause] of noticeText(raw).split(/[。※◆■●★☆]/).entries()) {
      const display = shown(whole.length <= TEXT_LIMIT ? whole : parts[index]);
      const found = (plain ? [nearestYear(reference)] : yearRules(readDay, reference)).map((yearOf) => spansOf(clause, dateItems(clause), yearOf));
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
// 表のページは、[文字, 左, 上, 右, 下] の並び（取得の extract_pdf）。文字が文字列でない・位置が数でない記録は、元の PDF に無い値を
// 金額と読むかもしれないので使わない（2026-12-26）
const isWord = (word) => Array.isArray(word) && typeof word[0] === 'string' && word.length >= 5 && word.slice(1, 5).every(Number.isFinite);
const isTableList = (list) => Array.isArray(list) && list.every((page) => Array.isArray(page) && page.every(isWord));
function missingFields(shop) {
  return [['notices', isNoticeList], ['news', isNoticeList], ['pages', isPageList], ['tables', isTableList],
    // PDF の更新日時。無いことはある（null・空）が、数なら日付と読み違える
    ['last_modified', (value) => value === undefined || value === null || typeof value === 'string']]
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
// パターンの表の時間の欄にある「(週末・年末年始翌4:00)」（夜フリータイムの終わりが遅い日）。料金の期間の話ではないので、
// 期間の語を探す前に外す。括弧の中がこの形だけのときに限る（金額・「料金」の語があれば残る）
const withoutLaterEnds = (text) => String(text).normalize('NFKC').replace(/\(週末・年末年始\s*翌\s*\d{1,2}\s*:\s*\d{2}\s*\)/g, ' ');

// 「年末年始も休まず営業します!」: 休まないと言うだけの 1 文は、料金の期間の告知ではない（時刻・「が」で続く文は残る。同じお知らせに料金・問い合わせの話があれば除かない）
const OPEN_THROUGH = /(?<=^|[。!?！？★☆♪\s])(?:年末年始|お?正月|元日|元旦|大晦日|[三3]が日)も、?(?:元気に|通常(?:通り|どおり)?|毎日|24時間|年中無休で|休まず(?:に)?)*営業(?:中|中です|です|します|いたします|致します|しております|しています)(?=$|[。!?！？★☆♪\s])/g;

function periodsFromNotices(shop, readDay, { skip = () => false, calendar = null } = {}) {
  const tableDay = pdfDay(shop) ?? readDay;
  const items = [];
  for (const notice of shop.notices ?? []) {
    if (!notice?.text || skip(notice)) continue;
    // パターンの表の文（PDF の文字の並びの告知）。注記はパターンの表の読み方が分類する
    const tag = hasPatternText(notice.text) ? 'pattern' : undefined;
    items.push({ text: tag ? withoutTableNotes(withoutLaterEnds(notice.text)) : notice.text, reference: pdfDay(shop), tag });
  }
  for (const notice of shop.news ?? []) {
    if (!notice?.text || notice.kind === 'special-hours') continue;
    const reference = newsDay(notice);
    const rest = notice.text.replace(OPEN_THROUGH, ' ');
    const text = /料金|価格|室料|円|値|割増|問い?合|店舗|詳し|異な|変更|変わ|特別|ただし|但し|除|以外|のみ|\d日/.test(rest) ? notice.text : rest;
    if (!text.trim()) continue;
    items.push({ text, reference, plain: reference !== null && !affectsPrice(noticeText(notice.text)) });
  }
  const { undated, spans, hedgeTexts } = noticeSpans(items, readDay);
  if (undated) return { reason: 'period_undatable', detail: `notice-undated ${norm(undated)}` };
  const periods = [];
  const notices = [];
  const inCalendar = [];
  for (const span of spans) {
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
  /^会員制の料金でございます$/, // 会員の欄の金額という意味だけ（一般の欄は表のとおり）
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
  /^朝限定の会員様限定コース$/, // 朝うたの備考（30 分の見出しの行の高さに描かれている）
  /^451円以上のドリンクを人数分ご注文下さい$/, // 1 人 1 杯（common の order_min_yen と同じ）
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
  if (planOnly(text)) return 'unclear';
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

// 古い形の表の読み方（v2 の convertManeki）。告知は外して渡し、v3 で読み直す。帯の時刻の右の注記の文も受け取る（longerBands）
const readV2 = (tables, shop, readDay, looks, extra = {}) => convertManeki(tables, { ...shop, notices: [], news: [] }, {
  today: fromDayNumber(readDay), commonLooks: looks, explicitDays: true, soloColumns: true, bandNotes: true, ...extra,
});
// 帯の時刻の右の注記のうち、曜日によって帯より長く営業する話（「※週末は18:00～翌5:00」「※金土祝前は翌5:00まで営業」）。帯の中の金額は
// 変わらないと v2 の読み方（WIDER_HOURS・LATER_CLOSE）が確かめたもの。帯には入れず、原文を表示用の notices に残す
const longerBands = (notes) => (notes ?? []).filter((text) => /\d{1,2}(?::\d{2}|時(?!間))/.test(text) && !/受付|料金|円/.test(text)
  && !/^※?\(?(?:[^。]*の)?(?:昼|夜|深夜|平日|週末)?フリータイムは[^。]*$/.test(text)).map((text) => undatedNotice(betweenClocks(text)));
// その注記の時間が、ほかの帯にも掛かるか（夜の帯 18:00～ の右の「※週末は17:00～翌5:00」。17 時からの金額が曜日で変わる）
const acrossBands = (text, bands) => text.split(/[。※]/).filter((part) => !SKIPPED_PLAN.test(part))
  .flatMap((part) => [...betweenClocks(part).matchAll(/(\d{1,2}:\d{2})[~〜](翌?\d{1,2}:\d{2})/g)]).some(([, from, to]) => {
  const window = parseWindow(`${from}~${to}`);
  return window && bands.filter((band) => window.from < band.to && band.from < window.to).length > 1;
});
// 「18:00翌5:00」（「～」が別に描かれて落ちた時刻の組）に「~」を戻す（表示用）
const betweenClocks = (text) => text.replace(/(\d:\d{2})(?=翌?\d{1,2}:\d{2})/g, '$1~');

function rowFromV2(id, shop, converted, readDay, cautions) {
  const odd = implausiblePrice(converted);
  if (odd) return unknown(id, 'implausible', odd);
  const regular = tableFromV2(converted.regular?.[0]?.plans);
  if (!regular.table) return unknown(id, 'conversion_error', regular.detail);
  // 切れた金額の頭だけ（1〜9 円）が残っている
  const broken = [...converted.regular, ...(converted.solo ?? [])].flatMap((table) => tableFromV2(table.plans).table?.plans ?? [])
    .flatMap((plan) => plan.rows.flatMap((item) => item.prices)).find(brokenPrice);
  if (broken !== undefined) return unknown(id, 'implausible', `broken-price ${broken}`);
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
  const across = longerBands(converted.bandNotes).find((item) => acrossBands(item.text, regular.table.bands)) ?? (converted.bandNotes ?? []).filter(planOnly).map(undatedNotice)[0];
  if (across) return unknown(id, 'notice_unclear', `band-note ${across.text}`);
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
  const longer = longerBands(converted.bandNotes);
  if (notice.notices.length || longer.length) row.notices = dedupeNotices([...notice.notices, ...longer]);
  if (caution.ids.length) row.notes = caution.texts.slice(0, 32);
  return row;
}

// ---- 新しい形（カレンダーとパターンの表） ----

const isCalendarNotice = (notice) => String(notice?.text ?? '').includes('特別料金表カレンダー');
const hasPatternText = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '').includes('パターンごと料金');
const hasPatternTable = (raw) => (raw ?? []).some((token) => norm(token[0]).includes('パターンごと料金'));

// パターンの表の金額は会員の金額。一般（非会員）の金額は表に無いので、注記の有無にかかわらず "?"（CONVB-07。推測で埋めない）
// 帯は列ごと（partsOf。列で終わりの時刻や曜日の行が違うことがある）
function patternTable(read, label) {
  const index = read.columns.indexOf(label);
  if (index < 0) return null;
  if (read.rows.some((row) => row.cells[index] === undefined)) return null;
  const list = read.rows.flatMap((row) => partsOf(row)[index].map((part) => ({ group: row.group, ...part })))
    .sort((a, b) => a.window.from.localeCompare(b.window.from));
  return {
    customers: ['会員', '一般'],
    bands: list.map((item) => item.window),
    plans: list.map((item, band) => ({
      kind: 'unit', name: '30分', category: 'slot', group: item.group, band, unit: 30,
      rows: item.rows.map((row) => ({ label: row.label, days: [...row.days], prices: [row.price, '?'] })),
    })),
  };
}

// ---- 営業時間・お知らせ・金曜の決まり（2026-12-24。文言は EXACT_NOTES の下の表） ----

// 表の時間帯が、公式の営業時間 within（分）に全部入るか
const bandsWithin = (within, reads) => reads.every((read) => read.rows.every(({ window }) => clockMinutes(window.from) >= within[0] && endMinutes(window) <= within[1]));

const CLOSED_HEAD = /^\s*●\s*休業日のお知らせ\s*●\s*ビナウォーク施設の全館休館に伴い、当店も下記の日程を休業とさせていただきます。\s*/;
// 決まった 1 文（NEWS_PLAIN）を除いた残りに、料金や問い合わせの話があるか。あれば、除いた文の時期（年末年始など）の話かもしれない
const NEWS_PRICE_TALK = /料金|室料|価格|円|有料|増し|増額|割増|割引|値上|値下|追加|加算|倍|店舗|店頭|スタッフ|問い?合わ?せ|確認/;
const SENTENCE_HEAD = /^[★☆●・]+/;
const newsSentences = (text) => noticeText(text).split(/(?<=[。!?])/);
const newsKey = (sentence) => sentence.replace(SENTENCE_HEAD, '').replace(/[。!?]+$/, '').replace(/(?<=^\d)_/, '');
// 店のお知らせのうち、部屋の料金に関係しないと決めた文を除く。{ news, hours: [営業時間], later: [帯より長い営業時間の話の原文] }。
// 除いた残りの文に料金や問い合わせの話があれば、除かずに元の全文を告知として読む
function plainNews(shop, reads) {
  const hours = [];
  const news = [];
  const later = [];
  for (const notice of shop.news ?? []) {
    if (!notice?.text || notice.kind === 'special-hours') { news.push(notice); continue; }
    if (hoursHead(notice, shop.news, reads)) { later.push(notice.text); continue; }
    const whole = NEWS_HOURS.get(norm(notice.text));
    if (whole?.week) { hours.push(whole); continue; }
    if (whole?.priced && pricedWithin(whole.priced, reads)) { later.push(notice.text); continue; }
    if (whole?.within && bandsWithin(whole.within, reads)) { later.push(notice.text); continue; }
    // 「●休業日のお知らせ●」と「下記の日程を休業」は見出し。同じお知らせに休業の日付があれば、その日付の文を今までどおり読む（その日は "?"）
    if (/休業日:20\d{2}年\d{1,2}月\d{1,2}日/.test(noticeText(notice.text)) && CLOSED_HEAD.test(notice.text)) {
      news.push({ ...notice, text: notice.text.replace(CLOSED_HEAD, '') });
      continue;
    }
    const kept = [];
    const longer = [];
    const alone = newsSentences(notice.text).filter((part) => !NEWS_PLAIN.get(newsKey(part))?.alone);
    for (const part of alone) {
      const entry = NEWS_PLAIN.get(newsKey(part));
      if (!entry || (entry.within && !bandsWithin(entry.within, reads))) kept.push(part);
      else if (entry.within || entry.later) longer.push(part);
    }
    const rest = kept.join('');
    const base = alone.join('');
    if (rest === base || NEWS_PRICE_TALK.test(rest)) { news.push(base === noticeText(notice.text) ? notice : { ...notice, text: base }); continue; }
    news.push({ ...notice, text: rest });
    later.push(...longer);
  }
  return { news, hours, later };
}

// 公式の文の営業時間を合わせて行の hours にする。同じ曜日が食い違えば "?"。日付が表のカレンダーに無ければ null（決められない）
function hoursOf(entries, days) {
  const week = {};
  for (const entry of entries) {
    for (const [key, value] of Object.entries(entry.week)) {
      week[key] = week[key] === undefined || JSON.stringify(week[key]) === JSON.stringify(value) ? value : '?';
    }
  }
  const overrides = new Map();
  for (const [first, last, hours] of entries.flatMap((entry) => entry.dates ?? [])) {
    const from = days.find((day) => day.date.slice(5) === first)?.date;
    const to = days.find((day) => day.date.slice(5) === last)?.date;
    if (!from || !to || from > to) return null;
    overrides.set(`${from} ${to} ${hours}`, { from, to, hours });
  }
  for (const key of WEEK) week[key] ??= '?';
  return { week, ...(overrides.size ? { overrides: [...overrides.values()].sort((a, b) => a.from.localeCompare(b.from)) } : {}) };
}

// 営業時間の決まらない日がある店は、時間帯の終わりを、書かれた最も遅い閉店までにする（営業時間の決まらない日の朝に、前の日の閉店の後の
// 金額が残らないように。エンジンは、翌日の営業時間が分からないと前の日の閉店で切れない）。24 時間営業の日がある店は閉店が無いので切らない
function closeBands(table, hours) {
  const values = [...Object.values(hours.week), ...(hours.overrides ?? []).map((item) => item.hours)];
  const known = values.filter(Array.isArray);
  if (known.length === values.length || !known.length || known.some(([open, close]) => clockMinutes(close) - clockMinutes(open) >= 1440)) return table;
  const last = known.map(([, close]) => close).sort().at(-1);
  if (table.bands.some((band) => band.from >= last)) return table;
  return { ...table, bands: table.bands.map((band) => (band.to > last ? { ...band, to: last } : band)) };
}

// その日の営業時間が公式の文から決まるか（引き方は SPEC 5.10）
function hoursKnown(hours, date) {
  const override = (hours.overrides ?? []).find((item) => item.from <= date && date <= item.to);
  if (override) return override.hours !== '?';
  if (hours.week.hol !== undefined && isHoliday(date)) return hours.week.hol !== '?';
  if (hours.week.pre_hol !== undefined && isHoliday(addDays(date, 1))) return hours.week.pre_hol !== '?';
  return hours.week[weekdayOf(date)] !== '?';
}
const isHoliday = (date) => nationalHolidays(Number(date.slice(0, 4))).includes(date);
const weekdayOf = (date) => WEEK[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];

// 金曜の決まり: その日の 18 時までと 18 時からに使うパターン { day, night }。決まりの当たらない日は null、決められない日は "?"
function fridayLabels(rule, days, index) {
  const { date, label } = days[index];
  if (!rule || weekdayOf(date) !== 'fri') return null;
  if (rule === 'dayBefore') {
    if (date.slice(5) === '01-01') return null;
    const before = days[index - 1]?.label ?? null;
    return before === null || label === null ? '?' : { day: before, night: label };
  }
  return label === '通常' ? { day: '通常', night: 'A' } : '?';
}

// 18 時までの時間帯は day、18 時からは night の金額の表。どちらかの列が無い・18 時をまたぐ時間帯があれば null
function fridayTable(read, { day, night }) {
  const [before, after] = [patternTable(read, day), patternTable(read, night)];
  if (!before || !after || JSON.stringify(before.bands) !== JSON.stringify(after.bands) || after.bands.some((band) => band.from < '18:00' && band.to > '18:00')) return null;
  return { ...after, plans: after.plans.map((plan, i) => (after.bands[plan.band].to <= '18:00' ? before.plans[i] : plan)) };
}

// 1 ページに「特別料金表カレンダー 複数名料金」と「特別料金表カレンダー 1名料金」の 2 組（暦と表）が上下に並ぶときは、組ごとに分ける。
// [{ raw, kind: 'group'|'solo'|null }]。題の横に「複数名料金」「1名料金」が無ければ分けない（どちらの表か決めない）
export function calendarSections(raw) {
  const tokens = raw.map((token) => ({ token, text: norm(token[0]), y: (token[2] + token[4]) / 2, top: token[2] }));
  const kindAt = (y) => {
    const names = tokens.filter((item) => /^(?:複数名料金|2名以上料金|1名料金)$/.test(item.text) && Math.abs(item.y - y) < 4).map((item) => item.text);
    return names.length === 1 ? (names[0] === '1名料金' ? 'solo' : 'group') : null;
  };
  const heads = tokens.filter((item) => item.text === '特別料金表カレンダー').sort((a, b) => a.y - b.y);
  const titles = tokens.filter((item) => item.text.includes('パターンごと料金')).sort((a, b) => a.y - b.y);
  const kinds = heads.map((item) => kindAt(item.y));
  const paired = heads.length === titles.length && heads.every((item, i) => item.y < titles[i].y && (i === 0 || titles[i - 1].y < item.y));
  if (!heads.length || !paired || kinds.some((kind) => !kind) || new Set(kinds).size !== kinds.length) return [{ raw, kind: null }];
  return heads.map((item, i) => ({
    raw: tokens.filter(({ top }) => (i === 0 || top >= item.top - 1) && (i + 1 === heads.length || top < heads[i + 1].top - 1)).map(({ token }) => token),
    kind: kinds[i],
  }));
}

const plainLabel = (label) => (/^[A-Z]$/.test(label) ? `パターン${label}` : label);

// パターンの表はあるが、その日の金額と決められない理由（label に出す文）か null
function dayDoubt(read, date, label, named) {
  // 暦が月〜木（祝日も含む）を「週末」、土日を「平日」と書いている日（金沢諸江店の 12/7〜12/10）: 列の名前と日が合わない。
  // もう一方の列と 30 分の金額が違えば、どちらが正しいか決めない
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  // 列の見出しに曜日があり（「A平日」「B金」「C土日」）、暦の日の曜日と合わない日。祝日の平日・金曜は、どの列の日か書いていないので合わない
  const when = read.when[label];
  if (when) {
    const weekend = day === 0 || day === 6;
    const fits = when === '土日' ? weekend : !weekend && !isHoliday(date) && (when === '平日' || day === 5);
    if (!fits) return `${plainLabel(label)}（公式の暦の曜日と列の見出し「${label}${when}」が合わない）`;
  }
  const other = label === '週末' && day >= 1 && day <= 4 ? '平日' : label === '平日' && (day === 0 || day === 6) ? '週末' : null;
  if (other && read.columns.includes(other)) {
    const [a, b] = [label, other].map((name) => JSON.stringify(read.rows.map((row) => partsOf(row)[read.columns.indexOf(name)])));
    if (a !== b) return `${label}（公式の暦の曜日と列の名前が合わない）`;
  }
  // 「通常」と「週末」の列があるのに暦に「週末」が 1 日も無い: 「通常」の日の土日がどちらの列か分からない。30 分の金額が同じなら困らない
  if (label === '通常' && read.columns.includes('週末') && !named.has('週末')) {
    const [a, b] = ['通常', '週末'].map((name) => JSON.stringify(read.rows.map((row) => partsOf(row)[read.columns.indexOf(name)])));
    if (a !== b) return '通常（公式の料金表の「通常」と「週末」のどちらか分からない）';
  }
  // 「1月3日のみ「時間制」が翌2時まで」: その日のパターンの帯がその時刻より後まで金額を出すなら、その日は出さない
  const early = read.earlyClose.find((item) => item.days.some(([month, day]) => Number(date.slice(5, 7)) === month && Number(date.slice(8, 10)) === day));
  if (early) {
    const index = read.columns.indexOf(label);
    const ends = read.rows.flatMap((row) => partsOf(row)[index]).filter((part) => part.rows.some((row) => row.price !== '?')).map((part) => endMinutes(part.window));
    if (ends.some((end) => end > early.end)) return `${plainLabel(label)}（この日だけ終わりの時刻が違う）`;
  }
  return null;
}

// カレンダーの下の文のうち、営業・閉店の時刻の話（表の時間帯の中の金額は変えないと確かめた後に残っているもの）
const longerHours = (text) => /営業|閉店|まで/.test(text) && /\d(?::\d{2}|時(?!間))|24(?:h|時間)/i.test(text) && !/料金/.test(text) && !SKIPPED_PLAN.test(text);
// 日付の無い文の告知
const undatedNotice = (text) => ({ text: shown(text), from: null, to: null });

// rebuilt: 読んだ後に表の終わりや昼と夜の組み合わせを作り直す写し（maneki/layouts.mjs の ends・mixed）。日ごとの営業時間の文で切った表は
// 作り直すと切る前に戻るので、その文のある店は読まない
function rowFromCalendar(id, source, readDay, { rebuilt = false } = {}) {
  const shop = { ...source, notices: titleFirst(source.notices) };
  const sections = pairedTitles((shop.tables ?? []).filter((raw) => raw?.length)).flatMap(calendarSections);
  const pages = sections.map((section) => section.raw);
  const patternPages = pages.filter(hasPatternTable);
  if (!patternPages.length) return unknown(id, 'unreadable', 'calendar-without-pattern-table');
  // 古い形の表が混ざっていれば、どちらがいつの料金か分からない
  if (patternPages.length !== pages.length) return unknown(id, 'unreadable', 'calendar-with-other-table');
  const reads = [];
  for (const raw of patternPages) {
    const read = readPatternTable(raw);
    if (read.reason) return unknown(id, read.reason, read.detail);
    const kind = sections.find((section) => section.raw === raw).kind;
    reads.push(kind && read.kind === 'all' ? { ...read, kind } : read);
    const parenSolo = parenSoloRead(read, raw);
    if (parenSolo) reads.push(parenSolo);
  }
  const cutOff = danglingLeft(reads); // ページの終わりで切れた注記の続きが、別のページに無い
  if (cutOff) return unknown(id, 'notice_unclear', `pattern-note-cut ${cutOff}`);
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
      rows: prev.rows.map((row, i) => ({
        ...row,
        cells: [...row.cells, ...read.rows[i].cells],
        ...(row.parts || read.rows[i].parts ? { parts: [...partsOf(row), ...partsOf(read.rows[i])] } : {}),
      })),
      flags: [...new Set([...prev.flags, ...read.flags])],
      when: { ...prev.when, ...read.when },
      earlyClose: [...prev.earlyClose, ...read.earlyClose],
      requirement: prev.requirement ?? read.requirement,
      minStay: Math.max(prev.minStay, read.minStay),
    };
  }
  const group = merged.group;
  if (!group) return unknown(id, 'unreadable', 'pattern-only-solo');
  const requirements = [group.requirement, merged.solo?.requirement].filter(Boolean);
  if (new Set(requirements.map((item) => JSON.stringify(item))).size > 1) return unknown(id, 'notice_unclear', 'pattern-requirements-differ');

  // カレンダー: 料金表と同じページ（table の付いた告知の文と同じもの）は座標で、ほかのページは文字の並びで読む。2 つ以上ある店
  // （2 名様以上のページと 1 名様のページ）は全部読み、日付とパターンの組が全部同じこと。下の注記の検査は全部のカレンダーの文に掛ける
  const calendarNotice = (shop.notices ?? []).find(isCalendarNotice);
  const reference = jstDate(shop.checked_at ?? 0);
  const names = [...new Set(reads.flatMap((read) => read.columns))]; // 暦の「通常1」「週末」は、表の列にあるときだけ読む
  const onTable = pages.filter((raw) => raw.some((token) => norm(token[0]) === '特別料金表カレンダー'));
  const calendars = [
    ...onTable.map((raw) => readCalendarTokens(raw, reference, names)),
    ...shop.notices.filter((notice) => isCalendarNotice(notice) && (!notice.table || !onTable.length)).map((notice) => readCalendarText(notice.text, reference, names)),
  ];
  const failed = calendars.find((item) => item.reason);
  if (failed) return unknown(id, failed.reason, failed.detail);
  if (calendars.every((item) => item.solo)) return unknown(id, 'unreadable', 'calendar-head');
  if (new Set(calendars.map((item) => JSON.stringify(item.days))).size > 1) return unknown(id, 'unreadable', 'calendars-differ');
  const calendar = { ...calendars[0], notes: [...new Set(calendars.flatMap((item) => item.notes))] };
  // 暦の題と曜日の間の文は、閉店が遅い日の話だけ（帯の終わり以後）のときだけ読む
  const headNotes = [...new Set(calendars.map((item) => item.headNote).filter(Boolean))];
  if (headNotes.length) {
    const windows = reads.flatMap((read) => read.rows.flatMap((row) => partsOf(row).flat().map((part) => part.window)));
    const start = Math.min(...windows.map((window) => clockMinutes(window.from)));
    const end = Math.max(...windows.map(endMinutes));
    if (headNotes.some((text) => !laterCloseOnly(laterCloseText(text), { firstStart: start, latestEnd: end }))) return unknown(id, 'unreadable', 'calendar-head');
  }
  // 「特別A」「A平日」の列は、どれも暦の「A」と 1 対 1 に合うこと
  const named = new Set(calendar.days.map((day) => day.label));
  if (reads.some((read) => read.renamed.some((label) => !named.has(label)))) return unknown(id, 'unreadable', 'pattern-columns');
  // カレンダーの下の知らない文が料金・休業に触れていれば、パターンの金額が当たるか分からない
  const friday = [...calendar.notes.map((text) => FRIDAY_NOTES.get(text)), ...reads.map((read) => read.friday)].filter(Boolean);
  if (new Set(friday).size > 1) return unknown(id, 'notice_unclear', 'friday-rules-differ');
  const knownHours = (text) => CALENDAR_HOURS.has(text) && (!CALENDAR_HOURS.get(text).within || bandsWithin(CALENDAR_HOURS.get(text).within, reads));
  // カレンダーの下に営業時間を時刻つきで書いた店は、表の時間帯が営業時間より広いことがある（千葉中央店: 平日は 14 時開店なのに、
  // 表の昼の帯は 11:00 から）。営業していない時間に金額を置かないよう、読まない（営業時間を読んで帯を切ることはしない。推測になる）
  // 開店・閉店の両方が書かれた決まった文（CALENDAR_HOURS）だけは、行の hours にして読む
  const hoursNote = calendar.notes.find((text) => /営業時間/.test(noticeText(text)) && /\d/.test(noticeText(text)) && !knownHours(text));
  if (hoursNote) return unknown(id, 'notice_unclear', `calendar-hours ${hoursNote}`);
  const windowsOf = reads.flatMap((read) => read.rows.flatMap((row) => partsOf(row).flat().map((part) => part.window)));
  const bands = { firstStart: Math.min(...windowsOf.map((window) => clockMinutes(window.from))), latestEnd: Math.max(...windowsOf.map(endMinutes)) };
  const blanks = calendar.days.filter((day) => day.label === null).length;
  const calendarNote = calendar.notes.find((text) => calendarNoteUnclear(text, bands, blanks) && !CALENDAR_PLAIN.has(text) && !calendarTail(text, calendar.notes) && !calendarRules(text) && FRIDAY_NOTES.get(text) !== 'dayBefore' && !knownHours(text));
  if (calendarNote) return unknown(id, 'notice_unclear', `calendar-note ${calendarNote}`);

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
  // 金曜の決まりで、18 時の前後で違うパターンの金額を使う日の表
  const fridayKey = ({ day, night }) => `${day}|${night}`;
  calendar.days.forEach((_, at) => {
    const labels = fridayLabels(friday[0], calendar.days, at);
    if (!labels || labels === '?') return;
    for (const [map, read] of [[regularOf, group], [soloOf, merged.solo]]) {
      if (!read || map.has(fridayKey(labels))) continue;
      const table = fridayTable(read, labels);
      if (table) map.set(fridayKey(labels), raw.push(table) - 1);
    }
  });
  // 日ごとの営業時間の注記: 当たる日の表を、書かれた開店・閉店の時刻で切る
  const dayRules = [...reads.flatMap((read) => read.dayRules), ...calendar.notes.flatMap((text) => calendarRules(text) ?? [])];
  const cuts = dayCuts(dayRules, calendar.days, { columns: names, isHoliday, latestEnd: bands.latestEnd });
  if (!cuts || (rebuilt && cuts.some(Boolean))) return unknown(id, 'notice_unclear', 'pattern-note-days');
  const cutKey = (label, cut) => `${label} ${cutText(cut)}`;
  calendar.days.forEach(({ label }, at) => {
    if (!cuts[at] || cuts[at].unknown) return;
    for (const map of [regularOf, soloOf]) {
      if (!map.has(label) || map.has(cutKey(label, cuts[at]))) continue;
      const base = raw[map.get(label)];
      const table = cutTable(base, cuts[at]);
      if (table) map.set(cutKey(label, cuts[at]), table === base ? map.get(label) : raw.push(table) - 1);
    }
  });
  const plain = plainNews(shop, reads);
  const hoursEntries = [...calendar.notes.map((text) => CALENDAR_HOURS.get(text)), ...reads.flatMap((read) => read.hours ?? []), ...plain.hours].filter((entry) => entry?.week);
  const hours = hoursEntries.length ? hoursOf(hoursEntries, calendar.days) : null;
  if (hoursEntries.length && !hours) return unknown(id, 'notice_unclear', 'hours-dates-not-in-calendar');
  // 決まった文の営業時間を使う店で、ほかのお知らせにも営業時間と時刻があれば、どちらが今の営業時間か決められない
  const otherHours = (hours || dayRules.some((rule) => rule.clock !== false)) && plain.news.find((notice) => hoursInNews(noticeText(notice?.text), newsSentences(notice?.text), SKIPPED_PLAN));
  if (otherHours) return unknown(id, 'notice_unclear', `news-hours ${shown(otherHours.text)}`);
  const { tables, index } = dedupeTables(hours ? raw.map((table) => closeBands(table, hours)) : raw);

  const splitNotice = splitDateNotice(shop, isCalendarNotice);
  if (splitNotice) return unknown(id, 'notice_unclear', `notice-date-gap ${shown(splitNotice)}`);
  const notice = periodsFromNotices({ ...shop, news: plain.news }, readDay, {
    skip: isCalendarNotice,
    calendar: { first: dayNumber(calendar.days[0].date), last: dayNumber(calendar.days.at(-1).date) },
  });
  if (notice.reason) return unknown(id, notice.reason, notice.detail);

  // カレンダーの範囲に掛かる告知で、料金・休業の語があるもの、開店・閉店・貸切など営業する時間が変わる話の日は "?"
  const touched = notice.inCalendar.filter((span) => calendarNoteTouches(span.text) || hoursTalk(span.text, bands));
  const daysFor = (map, read) => calendar.days.map(({ date, label }, at) => {
    const n = dayNumber(date);
    const doubt = label && map.has(label) ? dayDoubt(read, date, label, named) : null;
    if (doubt) return { date, table: '?', label: doubt, reason: 'period_unknown' };
    if (touched.some((span) => span.start <= n && n <= span.end)) {
      return { date, table: '?', label: '告知の期間（公式に料金表なし）', reason: 'period_unknown' };
    }
    if (label === null) return { date, table: '?', label: '特別料金表カレンダー（読めない日）', reason: 'period_unknown' };
    // 営業時間の一部だけが公式の文から決まる店: 決まらない日は、表の時間帯に営業しているか分からないので "?"
    if (hours && !hoursKnown(hours, date)) return { date, table: '?', label: '営業時間が公式の文から決まらない日', reason: 'period_unknown' };
    const cut = cuts[at];
    if (cut?.unknown) return { date, table: '?', label: cut.unknown, reason: 'period_unknown' };
    if (cut && map.has(label)) {
      const cutAt = map.get(cutKey(label, cut));
      if (hours || friday.length || cutAt === undefined) return { date, table: '?', label: '営業時間が公式の文から決まらない日', reason: 'period_unknown' };
      return { date, table: index[cutAt], label: cutAt === map.get(label) ? plainLabel(label) : `${plainLabel(label)}（${cutText(cut)}）` };
    }
    const labels = fridayLabels(friday[0], calendar.days, at);
    if (labels) {
      // 昼と夜でパターンの違う日は、どちらのパターンの営業時間の文に当たるか決まらない
      if (labels.day !== labels.night && cuts.some(Boolean)) return { date, table: '?', label: '営業時間が公式の文から決まらない日', reason: 'period_unknown' };
      if (labels === '?' || !map.has(fridayKey(labels))) return { date, table: '?', label: `${plainLabel(label)}（金曜日の決まりから金額が決まらない）`, reason: 'period_unknown' };
      return { date, table: index[map.get(fridayKey(labels))], label: labels.day === labels.night ? plainLabel(labels.night) : `${plainLabel(labels.night)}（18時までは${plainLabel(labels.day)}）` };
    }
    if (!map.has(label)) return { date, table: '?', label: `${plainLabel(label)}（公式の料金表に無い）`, reason: 'period_unknown' };
    return { date, table: index[map.get(label)], label: plainLabel(label) };
  });
  const after = addDays(calendar.days.at(-1).date, 1);
  const tail = { from: after, to: null, table: '?', label: '特別料金表カレンダーの外', reason: 'calendar_end' };
  const schedule = { regular: { base: '?', periods: [...periodsFromDays(daysFor(regularOf, group)), tail] } };
  if (merged.solo) schedule.solo = { base: '?', periods: [...periodsFromDays(daysFor(soloOf, merged.solo)), { ...tail }] };
  else if (group.flags.includes('nonMemberSolo') || group.flags.includes('soloDiffers') || !group.all) schedule.solo = { base: '?', periods: [] };
  // 告知で "?" にした日だけを指していた表は外す（どの schedule からも指されない表は検査に通らない）
  const usedTables = [...new Set(Object.values(schedule).flatMap((item) => item.periods.map((period) => period.table))
    .filter(Number.isInteger))].sort((a, b) => a - b);
  if (!usedTables.length) return unknown(id, 'notice_unclear', 'calendar-all-days-noticed');
  for (const item of Object.values(schedule)) {
    for (const period of item.periods) if (Number.isInteger(period.table)) period.table = usedTables.indexOf(period.table);
  }

  const row = { id, status: 'priced', tables: usedTables.map((at) => tables[at]), schedule };
  // 日・列ごとに決まる始まり・終わり（cell-times.mjs の settleTimes が使って外す）
  row.settle = { rows: { regular: group.rows, solo: merged.solo?.rows ?? [] }, texts: [...headNotes, ...calendar.notes, ...reads.flatMap((read) => read.noteLines)] };
  const requirement = requirements[0];
  if (requirement?.order) row.order_requirements = [requirement.order];
  if (requirement?.fee) row.fees = [requirement.fee];
  // ワンドリンク制は false。ドリンク（バー）オプション制・条件の書いていない表は "?"。義務も料金も書いていなければ注文の義務も分からない
  row.drink_bar = ['one_drink', 'one_order'].includes(requirement?.order?.code) ? false : '?';
  if (!requirement?.order && !requirement?.fee) row.order_requirements = unknownOrder();
  if (hours) row.hours = hours;
  const minStay = Math.max(group.minStay, merged.solo?.minStay ?? 0);
  if (minStay) row.min_stay = minStay;
  const span = { from: calendar.days[0].date, to: calendar.days.at(-1).date };
  const calendarText = shown(calendarNotice?.text ?? '特別料金表カレンダー');
  // 帯の終わりより後まで営業する話で、帯に入れなかった文（どれも PDF の文なので、期間はカレンダーの期間）
  const later = [...headNotes, ...calendar.notes.filter((text) => longerHours(text) || CALENDAR_HOURS.get(text)?.later || calendarRules(text)), ...reads.flatMap((read) => read.keptTexts)]
    .filter((text) => !norm(calendarText).includes(norm(text)));
  row.notices = dedupeNotices([
    { text: calendarText, ...span },
    ...notice.notices,
    ...later.map((text) => ({ text: shown(withRangeMark(asWritten(text, shop.notices.map((item) => item.text)), shop.notices.map((item) => item.text))), ...span })),
    ...plain.later.map((text) => undatedNotice(text)),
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

const rangeTokens = (raw, keyOf = rangeKey) => raw.map((token, index) => ({ index, text: norm(token[0]), key: keyOf(token[0]), left: token[1], top: token[2], right: token[3], bottom: token[4] }));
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
function rangeLayout(raw, keyOf = rangeKey) {
  const tokens = rangeTokens(raw, keyOf);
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
function rangeVariant(pages, keep, keyOf = rangeKey) {
  return pages.map((raw) => {
    const { lines, overlaps } = rangeLayout(raw, keyOf);
    const drop = new Set();
    for (const line of lines) {
      for (const cell of line.row) {
        const near = line.heads.reduce((best, head) => (Math.abs(centerX(head) - centerX(cell)) < Math.abs(centerX(best) - centerX(cell)) ? head : best));
        if (near.key !== keep && overlaps(near, cell) && Math.abs(centerX(near) - centerX(cell)) < RANGE_GAP) for (const token of cell.items) drop.add(token.index);
      }
    }
    return raw.flatMap((token, index) => {
      const key = keyOf(token[0]);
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
    // 期間の列の表の 30 分の上限は v3 の 1999 円（v2 の 1500 円では、年末年始の 1 名様の 1,650 円のために期間の全部の金額が読めない）
    const converted = readV2(tables, shop, readDay, looks, { maxSlotPrice: MAX_SLOT_PRICE });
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

// ---- 年末年始の特別の形（2026-12。組 d） ----
// 今までの読み方で読めなかった店だけに当てる（convertShop の最後）。どれも、公式の文字の形が下の決まりに合うときだけ、同じ意味の今までの形に
// 書き直した写しを作り、今までの読み方（convertManeki・rowFromV2・rowFromRangeColumns）を通す（帯の注記・金額の幅・表の注記・告知の検査を省かない）。

const tokenLine = (tokens, y, gap = 4) => tokens.filter((token) => Math.abs(centerY(token) - y) < gap).sort((a, b) => a.left - b.left);
const pageTokens = (raw) => raw.map((token, index) => ({ index, text: norm(token[0]), left: token[1], top: token[2], right: token[3], bottom: token[4] }));
const withText = (token, text) => [text, ...token.slice(1)];

// 同じ文字が同じ場所に 2 回描かれた PDF の文字を 1 つにする（文字も場所も同じなので、どちらを使っても読みは変わらない）
export function withoutDoubles(raw) {
  const seen = new Set();
  return raw.filter((token) => {
    const key = JSON.stringify([norm(token[0]), ...token.slice(1, 5).map((value) => Math.round(value))]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// (a) 期間の見出しの書き方違い: 「12月21日～23日」「12/24～12/27」「12/23まで」→「12月21日~12月23日」。書き直せなければ null。
// 「12/23まで」の始まりは表を載せた日（tableDay。それより前にこの表が当たるかは分からない）
export function rangeHeadText(text, tableDay) {
  const clean = norm(text).replace(/〜/g, '~');
  let m = /^(\d{1,2})月(\d{1,2})日~(\d{1,2})日$/.exec(clean);
  if (m) return Number(m[2]) <= Number(m[3]) ? `${m[1]}月${m[2]}日~${m[1]}月${m[3]}日` : null;
  m = /^(\d{1,2})\/(\d{1,2})~(\d{1,2})\/(\d{1,2})$/.exec(clean);
  if (m) return `${m[1]}月${m[2]}日~${m[3]}月${m[4]}日`;
  m = /^(\d{1,2})\/(\d{1,2})まで$/.exec(clean);
  if (!m) return null;
  const [month, day] = fromDayNumber(tableDay).slice(5).split('-').map(Number);
  const key = `${month}月${day}日~${m[1]}月${m[2]}日`;
  const days = rangeDays(key, tableDay);
  return days && days.start === tableDay && days.end - days.start <= 31 ? key : null;
}

// (b) 朝うた（載せないプラン）の表の期間の見出し。見出しの行から金額の行までの左の欄に「朝うた」があり「30分」が無い行の見出し（token の番号）
function asautaHeads(raw) {
  const tokens = pageTokens(raw);
  const out = [];
  for (const head of tokens.filter((token) => rangeKey(token.text))) {
    const labels = tokens.filter((token) => token.right <= head.left && centerY(token) >= centerY(head) - 4 && centerY(token) < centerY(head) + 30);
    if (labels.some((token) => token.text === '朝うた') && !labels.some((token) => token.text === '30分')) out.push(head.index);
  }
  return out;
}

// (c) 夜の帯の時刻の右の「※12月25日、26日、31日~1月2日は19:00~翌8:00」: 書いた日の帯が表の帯（19:00～翌6:00）と同じ時刻に始まり、終わりが遅いだけなら
// 帯の中の金額は変わらない（始まりが早ければ、手前の昼の帯の金額が変わるので外さない。v2 の WIDER_HOURS と同じ考え。v2 は日付のある注記を読まない）。その注記の token の番号と文字。無ければ null。
// 外した文は、書いてある最初の日から最後の日までの notices に残す（datedNotice）
const DATED_WIDER = /^※(?:(?:\d{1,2}月)?\d{1,2}日(?:~(?:\d{1,2}月)?\d{1,2}日)?、?)+は(\d{1,2}:\d{2})~?(翌\d{1,2}:\d{2})$/;
export function datedWiderNote(raw) {
  const tokens = pageTokens(raw);
  for (const first of tokens.filter((token) => /^※\d{1,2}月\d{1,2}日/.test(token.text))) {
    const line = tokenLine(tokens, centerY(first));
    const times = line.filter((token) => CLOCK.test(token.text) && token.right < first.left);
    const note = line.filter((token) => token.left >= first.left);
    const match = DATED_WIDER.exec(note.map((token) => token.text).join(''));
    if (times.length !== 2 || !match || !times[1].text.startsWith('翌')) continue;
    const band = parseWindow(`${times[0].text}~${times[1].text}`);
    const wider = parseWindow(`${match[1]}~${match[2]}`);
    if (band && wider && wider.from === band.from && wider.to >= band.to) return note;
  }
  return null;
}

function datedNotice(text, tableDay) {
  const days = [...text.matchAll(/(?:(\d{1,2})月)?(\d{1,2})日/g)];
  let month = null;
  const dates = days.map((match) => { month = match[1] ?? month; return `${month}月${match[2]}日`; });
  const range = rangeDays(`${dates[0]}~${dates.at(-1)}`, tableDay);
  return { text: shown(betweenClocks(text)), from: range?.from ?? null, to: range?.to ?? null };
}

// (d) 会員・一般の見出しと金額の書き方違い（橋本北口店）:「2名様以上/会員」は 2 名様以上の会員、「ひとりカラオケ/」「一般」は 1 名様と一般が
// 同じ列（v2 の「おひとり様/一般」と同じ）。金額の「650円」「,150円」の「円」を外す。この見出しが無いページは変えない（null）
function combinedHeads(raw) {
  const tokens = pageTokens(raw);
  const solo = tokens.filter((token) => token.text === 'ひとりカラオケ/');
  if (!solo.length || !tokens.some((token) => token.text === '2名様以上/会員')) return null;
  const general = solo.map((token) => tokenLine(tokens, centerY(token)).find((item) => item.text === '一般' && item.left >= token.right && item.left - token.right < 8));
  if (general.some((token) => !token)) return null;
  const drop = new Set(general.map((token) => token.index));
  return raw.flatMap((token, index) => {
    const { text } = tokens[index];
    if (drop.has(index)) return [];
    if (text === '2名様以上/会員') return [withText(token, '会員(2名様以上)')];
    const at = solo.findIndex((item) => item.index === index);
    if (at >= 0) return [[ '一般/お一人様料金', token[1], token[2], general[at].right, token[4]]];
    // 「※お1人様でご利用の場合は、一般料金となります」は、列の見出し（1 名様と一般が同じ列）と同じ意味
    if (text === '一般料金となります') return [withText(token, '一般料金と同額です')];
    return [/^(?:\d{1,3}(?:,\d{3})*|,\d{3})円$/.test(text) ? withText(token, text.slice(0, -1)) : token];
  });
}

// (e) 料金表のページの文に残る、表の外（ZEROカラなど。座標は残っていない）の期間の見出し。前後が別の期間の見出しか、表のマスの語
// （金額・円・会員・時刻など）だけのものは、載せないプランの列の見出しで告知ではない。1 つでもほかの語（休業など）の隣にあれば、その期間は残す。
// 30 分の表に無い期間は、載せないプランの名前がどの見出しの近くにもあるときだけ消す（nearPlan）。無ければ 30 分の料金の別の期間かもしれないので、
// 告知の期間として読む（その日は "?"）
const PLAN_CELL = /^(?:[.~]|朝うた|≪室料|30分≫|スタンダード|プレミアム|(?:スタンダード|プレミアム|レモンサワー)?コース|[*※]掲載の価格は|ドリンクバーオーダー制|[\d,]+|[\d,]*\d円|円|会員|一般|\((?:室料|まふ限定アルコール(?:飲み)?放題)\)|会員\(1名様利用\)|(?:会員)?\((?:2名様以上|1名様|お1人様)\)|30分毎?|フリータイム|未実施|まで|翌?\d{1,2}:\d{2}|ZERO|カラ)$/;
// 期間の見出しの並びから前へ PLAN_REACH 語までを見て、先に会うのが載せないプランの語なら true、30 分の表の語なら false。どちらも無ければ後ろを見る。
// 「≪室料 30分≫」は朝うた・ZEROカラ・小中学生コースの欄の書き方（30 分の表は「30分」だけ）
const PLAN_REACH = 8;
const PLAN_LABEL = /まふ|ZERO|^カラ$|学生|朝うた|≪室料|30分≫/;
const SLOT_LABEL = /^30分毎?$|2名様以上|1名様|お1人様|お一人様|ひとりカラオケ/;
function nearPlan(words, before, after) {
  for (const step of [-1, 1]) {
    const start = step < 0 ? before : after;
    for (let n = 0; n < PLAN_REACH; n += 1) {
      const word = words[start + step * n] ?? '';
      if (PLAN_LABEL.test(word)) return true;
      if (SLOT_LABEL.test(word)) return false;
    }
  }
  return false;
}
function planHeadCounts(notices, slotCounts) {
  const texts = (notices ?? []).filter((notice) => notice?.table && typeof notice.text === 'string').map((notice) => notice.text.normalize('NFKC'));
  if (texts.some((text) => /休業|休み|改装|閉店|臨時/.test(text.replace(/\s+/g, '')))) return new Map();
  const total = new Map();
  const outside = new Set();
  for (const text of texts) {
    const words = text.split(/\s+/).filter(Boolean);
    words.forEach((word, i) => {
      const key = rangeKey(word);
      if (!key) return;
      total.set(key, (total.get(key) ?? 0) + 1);
      let a = i - 1;
      let b = i + 1;
      while (a >= 0 && rangeKey(words[a])) a -= 1;
      while (b < words.length && rangeKey(words[b])) b += 1;
      if (!PLAN_CELL.test(words[a] ?? '') || !PLAN_CELL.test(words[b] ?? '')) outside.add(key);
      if (!slotCounts.has(key) && !nearPlan(words, a, b)) outside.add(key);
    });
  }
  const out = new Map();
  for (const [key, count] of total) {
    const left = count - (slotCounts.get(key) ?? 0);
    if (left > 0 && !outside.has(key)) out.set(key, left);
  }
  return out;
}

// 期間の列の表の書き方違いを、rowFromRangeColumns が読む形に直した店の記録。{ shop, names, kept, combined }（names: 直した見出し →
// 公式の書き方、kept: 表から外した文の notices、combined: 1 名様と一般が同じ列）。
// 30 分の表に期間の見出しが無ければ null
export function rangeForms(shop, readDay) {
  const tableDay = pdfDay(shop) ?? readDay;
  const names = new Map();
  const rename = (text) => {
    const key = rangeHeadText(text, tableDay);
    if (key) names.set(rangeKey(key), norm(text).replace(/〜/g, '~'));
    return key;
  };
  let notices = shop.notices;
  const asauta = new Map();
  const slots = new Map();
  const kept = [];
  let combined = false;
  const tables = (shop.tables ?? []).map((page) => {
    if (!page?.length) return page;
    let raw = page.map((token) => { const key = rename(token[0]); return key ? withText(token, key) : token; });
    const heads = new Set(asautaHeads(raw));
    for (const index of heads) asauta.set(rangeKey(raw[index][0]), (asauta.get(rangeKey(raw[index][0])) ?? 0) + 1);
    raw = raw.filter((token, index) => !heads.has(index));
    const wider = datedWiderNote(raw);
    if (wider) {
      const drop = new Set(wider.map((token) => token.index));
      const words = new RegExp(wider.map((token) => token.text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('\\s*~?\\s*'));
      notices = (notices ?? []).map((notice) => (notice?.table && typeof notice.text === 'string' ? { ...notice, text: notice.text.normalize('NFKC').replace(words, ' ') } : notice));
      raw = raw.filter((token, index) => !drop.has(index));
      kept.push(datedNotice(wider.map((token) => token.text).join(''), tableDay));
    }
    // 題の「■ドリンクバー無料」: 飲み物の条件（注文が要らないのか・何が無料か）は決めず、原文を残す
    kept.push(...raw.map((token) => norm(token[0])).filter((text) => /^■?ドリンクバー無料$/.test(text)).map(undatedNotice));
    const joined = combinedHeads(raw);
    if (joined) combined = true;
    raw = joined ?? raw;
    for (const token of raw) { const key = rangeKey(token[0]); if (key) slots.set(key, (slots.get(key) ?? 0) + 1); }
    return raw;
  });
  if (!slots.size) return null;
  notices = (notices ?? []).map((notice) => {
    if (!notice?.table || typeof notice.text !== 'string') return notice;
    // ZEROカラの列の見出しは「12月19日 (土) ~ 1月11日 (月)」。曜日を外して 1 語にする（消すかは planHeadCounts が前後の語で決める）
    let text = notice.text.normalize('NFKC').replace(/(^|\s)(\d{1,2}月\d{1,2}日)\s*\([月火水木金土日]\)\s*[~〜]\s*(\d{1,2}月\d{1,2}日)\s*\([月火水木金土日]\)(?=\s|$)/g, '$1$2~$3')
      .split(/\s+/).map((word) => rename(word) ?? word).join(' ');
    // 題の「特別料金期間中」は、30 分の列の見出しの期間のこと（金額は見出しの期間にしか置かない）
    if (combined) text = text.replace(/(^|\s)特別料金期間中(?=\s|$)/g, '$1 ');
    return { ...notice, text };
  });
  notices = withoutRangeHeads(notices, asauta);
  notices = withoutRangeHeads(notices, planHeadCounts(notices, slots));
  return { shop: { ...shop, tables, notices }, names, kept, combined };
}

// 行の表示の文の「12月21日~12月23日の料金表」を、公式の見出しの書き方（「12/23まで」）に戻す
function withOfficialNames(row, names) {
  const back = (value) => {
    if (typeof value === 'string') {
      const match = /^(.+?)の料金表/.exec(value);
      return match && names.has(match[1]) ? names.get(match[1]) + value.slice(match[1].length) : value;
    }
    if (Array.isArray(value)) return value.map(back);
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, back(item)])) : value;
  };
  return names.size ? { ...row, ...(row.schedule ? { schedule: back(row.schedule) } : {}), ...(row.notices ? { notices: back(row.notices) } : {}) } : row;
}

// 「特別料金期間中」と題した表の 30 分の列が曜日の見出し（相模原駅前店・相模原西橋本店）: 金額が当たる期間が 30 分の表に書いていないので読まない
function specialWithoutRange(id, shop) {
  const pages = (shop.tables ?? []).filter((raw) => raw?.length);
  const joined = pages.map((raw) => combinedHeads(raw));
  if (!joined.some(Boolean) || !pages.some((raw) => raw.some((token) => norm(token[0]) === '特別料金期間中'))) return null;
  return unknown(id, 'period_undatable', '特別料金期間中と題した料金表で、30 分の料金の期間が書いていない');
}

// (f) 2 ページの表の題が「2名様~用」と「1名様用」（どちらも最初の時刻より上）: 1 名様用のページの題を「お1人様用」（v2 の 1 名様のページの題）に直す
function groupAndSoloPages(shop) {
  const pages = (shop.tables ?? []).filter((raw) => raw?.length).map(withoutDoubles);
  if (pages.length !== 2) return null;
  const titleOf = (raw) => {
    const tokens = pageTokens(raw);
    const first = Math.min(...tokens.filter((token) => CLOCK.test(token.text)).map((token) => token.top));
    return tokens.filter((token) => token.bottom < first && /^(?:2名様~用|1名様用)$/.test(token.text));
  };
  const titles = pages.map(titleOf);
  if (titles.some((list) => list.length !== 1) || new Set(titles.map((list) => list[0].text)).size !== 2) return null;
  const tables = pages.map((raw, i) => (titles[i][0].text === '1名様用' ? raw.map((token, index) => (index === titles[i][0].index ? withText(token, 'お1人様用') : token)) : raw));
  return { ...shop, tables };
}

// ---- 「特別期間料金」のカレンダー（A・B・C）と、見出しが A・B・C の表のページ（2026-12。札幌の店） ----
// カレンダーのページは座標が無く、文字の並びだけ。日付と記号の並びが前後する（日付の後に記号のことも、前のこともある）ので、
// 日付の組と記号の組を「となりどうしで数がちょうど合う」置き方でだけ結ぶ。端（最初か最後）から順に決め、合わなくなった所で止める。
// 決まらない日は "?"。2 週をまとめて書いた日付（12/31〜1/10・12/28〜30）は、記号がどの順でも同じになる日だけ読む。

const LETTER = /^[A-Z]$/;
const letterKey = (text) => (LETTER.test(norm(text)) ? norm(text) : null);
const LETTER_WORD = /^(?:[A-Z]|平日|金曜|土曜|日曜)$/;
const LETTER_RANGE = /^(\d{1,2})\/(\d{1,2})[~〜](\d{1,2})\/(\d{1,2})の期間は特別料金となります$/;
const LETTER_SENTENCES = new Set([
  '下記のカレンダーをご確認の上、お越しください',
  '1名様料金につきましては、お手数ですが店舗までご確認ください', // 1 名様は "?"（どの日も）
  'ご予約日ではなく、ご利用日の料金が適用されます',
  'ZEROカラ・中学生コース12/19~1/1730分55円の室料がかかります', // 載せないプランだけの話
  '土・日・祝前日及びC区間は24時間営業となります', // 営業が表の帯より長いだけ。帯の中の金額は変わらない
]);
const weekOf = (day) => Math.floor((day + 3) / 7); // 月曜始まりの週（日の番号 0 は 1970-01-01 の木曜）

// 記号の組を、左から順にとなりの日付の組に結ぶ。[{ days, labels, before }]（before: 日付の前にある記号の数）。合わなくなったら止める
function spreadLetters(runs) {
  const out = [];
  let open = null; // まだ記号の足りない日付の組
  let spare = [];
  for (const run of runs) {
    if (run.days) {
      if (spare.length > run.days.length) return out;
      open = { days: run.days, labels: spare, before: spare.length };
      spare = [];
    } else {
      if (open) {
        const need = open.days.length - open.labels.length;
        if (run.labels.length < need) return out;
        out.push({ ...open, labels: [...open.labels, ...run.labels.slice(0, need)] });
        spare = run.labels.slice(need);
      } else spare = run.labels;
      open = null;
    }
  }
  if (open && open.labels.length === open.days.length) out.push(open);
  return out;
}

// 日付の組と記号の組 → 日ごとの記号（Map）。週がそろっていない組は決めない
function lettersByDay({ days, labels, before }, firstDay) {
  const whole = (list) => {
    const weeks = new Map();
    for (const day of list) weeks.set(weekOf(day), (weeks.get(weekOf(day)) ?? 0) + 1);
    return [...weeks].every(([week, count]) => count === 7 || (week === weekOf(firstDay) && count === 7 * (week + 1) - 3 - firstDay));
  };
  if (!whole(days)) return new Map();
  const parts = before > 0 && before < days.length && whole(days.slice(0, before)) && whole(days.slice(before))
    ? [[days.slice(0, before), labels.slice(0, before)], [days.slice(before), labels.slice(before)]] : [[days, labels]];
  const out = new Map();
  for (const [list, names] of parts) {
    const sorted = [...list].sort((a, b) => a - b);
    const swapped = [...list].sort((a, b) => weekOf(b) - weekOf(a) || a - b);
    const maps = [list, sorted, swapped].map((order) => new Map(order.map((day, i) => [day, names[i]])));
    for (const day of list) if (maps.every((map) => map.get(day) === maps[0].get(day))) out.set(day, maps[0].get(day));
  }
  return out;
}

// { days: [{ date, label|null }], sentences, text } か { reason, detail }。reference は表を載せた日（日の番号）
export function readLetterCalendar(text, reference) {
  const words = String(text ?? '').normalize('NFKC').split(/\s+/).filter(Boolean);
  const at = words.findIndex((word) => LETTER_RANGE.test(word));
  if (at < 0 || !words.includes('特別期間料金')) return { reason: 'unreadable', detail: 'letter-calendar-head' };
  const [m1, d1, m2, d2] = LETTER_RANGE.exec(words[at]).slice(1).map(Number);
  const range = rangeDays(`${m1}月${d1}日~${m2}月${d2}日`, reference);
  if (!range) return { reason: 'unreadable', detail: 'letter-calendar-dates' };
  const body = words.slice(0, at);
  for (const word of [...'月火水木金土日', '特別期間料金']) {
    const found = body.filter((item) => item === word).length;
    if (found !== 1) return { reason: 'unreadable', detail: `letter-calendar-head ${word}` };
    body.splice(body.indexOf(word), 1);
  }
  const runs = [];
  const all = [];
  for (const word of body) {
    const date = /^(\d{1,2})月(\d{1,2})日$/.exec(word);
    if (!date && !LETTER_WORD.test(word)) return { reason: 'unreadable', detail: `letter-calendar-word ${word}`.slice(0, 200) };
    const key = date ? 'days' : 'labels';
    let value = word;
    if (date) {
      const near = [range.from, range.to].map((iso) => `${iso.slice(0, 4)}-${pad2(date[1])}-${pad2(date[2])}`).filter(isDate).map(dayNumber)
        .filter((day) => day >= range.start - 6 && day <= range.end);
      if (!near.length) return { reason: 'unreadable', detail: `letter-calendar-dates ${word}` };
      [value] = near;
      all.push(value);
    }
    if (runs.at(-1)?.[key]) runs.at(-1)[key].push(value);
    else runs.push({ [key]: [value] });
  }
  const sorted = [...all].sort((a, b) => a - b);
  const labels = runs.flatMap((run) => run.labels ?? []);
  if (!sorted.length || sorted.some((day, i) => i > 0 && day !== sorted[i - 1] + 1) || sorted[0] > range.start || sorted.at(-1) !== range.end || labels.length !== sorted.length) {
    return { reason: 'unreadable', detail: 'letter-calendar-days' };
  }
  const flipped = runs.map((run) => (run.days ? { days: [...run.days].reverse() } : { labels: [...run.labels].reverse() })).reverse();
  const found = [
    ...spreadLetters(runs),
    ...spreadLetters(flipped).map((item) => ({ days: [...item.days].reverse(), labels: [...item.labels].reverse(), before: item.days.length - item.before })),
  ].map((item) => lettersByDay(item, sorted[0]));
  const days = sorted.map((day) => {
    const names = new Set(found.filter((map) => map.has(day)).map((map) => map.get(day)));
    return { date: fromDayNumber(day), label: day >= range.start && names.size === 1 ? [...names][0] : null };
  });
  const sentences = noteSentences(words.slice(at).join(' '));
  return { days, sentences, from: range.from, to: range.to, text: shown(words.slice(at).join(' ')) };
}

// 帯の時刻の右の「12月31日は翌3:00まで」（帯より早く閉まる日）を外し、その日と文を返す。{ raw, dates: ['12-31'], texts }
function withoutEarlyClose(raw) {
  const dates = [];
  const texts = [];
  const out = raw.filter((token) => {
    const match = /^※?(\d{1,2})月(\d{1,2})日は翌\d{1,2}:\d{2}まで$/.exec(norm(token[0]));
    if (match) {
      dates.push(`${pad2(match[1])}-${pad2(match[2])}`);
      texts.push(norm(token[0]));
    }
    return !match;
  });
  return { raw: out, dates, texts };
}

function rowFromLetterPages(id, shop, readDay, looks, cautions) {
  const calendars = shop.notices.filter((notice) => !notice.table && notice.text.normalize('NFKC').includes('特別期間料金'));
  if (calendars.length !== 1) return null;
  const pages = shop.tables.filter((raw) => raw?.length).map(withoutDoubles);
  const pageOf = new Map(); // 記号 → ページ
  let dayPages = 0;
  for (const raw of pages) {
    const { heads, columns } = rangeLayout(raw, letterKey);
    const dayHeads = raw.some((token) => parseDays(norm(token[0])));
    if (!heads.length) { dayPages += 1; continue; } // 「平日」などの日の表（曜日の見出し）。記号の日には使わない
    if (dayHeads || heads.some((head) => !columns.has(head.index))) return unknown(id, 'unreadable', 'letter-pages-heads');
    for (const label of new Set(heads.map((head) => head.key))) {
      if (pageOf.has(label)) return unknown(id, 'unreadable', `letter-pages-same ${label}`);
      pageOf.set(label, raw);
    }
  }
  if (!pageOf.size || dayPages > 1) return null;
  const calendar = readLetterCalendar(calendars[0].text, pdfDay(shop) ?? readDay);
  if (calendar.reason) return unknown(id, calendar.reason, calendar.detail);
  // 決まった文のほかに、料金・休業の話や、日付・時刻・記号・昼と夜・開店・営業時間の話（その日だけ開店が遅いなど）があれば読まない
  const odd = calendar.sentences.find((text) => !LETTER_SENTENCES.has(text) && !LETTER_RANGE.test(text)
    && calendarNoteUnclear(text, { latestEnd: Infinity }));
  if (odd) return unknown(id, 'notice_unclear', `letter-calendar-note ${odd}`);
  const done = new Map();
  // 早く閉まる日の文は、告知としてはその文だけにする（ページの文のままでは、表のマスの並びごと告知になる）。その日はどの記号でも "?"
  const early = pages.map(withoutEarlyClose);
  const earlyDates = new Set(early.flatMap((item) => item.dates));
  const earlyTexts = [...new Set(early.flatMap((item) => item.texts))];
  const spaced = (text) => new RegExp([...text].map((char) => char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('\\s*'), 'g');
  const notices = shop.notices.filter((notice) => notice !== calendars[0])
    .map((notice) => (notice?.table ? { ...notice, text: earlyTexts.reduce((text, part) => text.replace(spaced(part), ' '), String(notice.text).normalize('NFKC')) } : notice));
  for (const label of new Set(calendar.days.map((day) => day.label).filter((item) => pageOf.has(item)))) {
    const tables = rangeVariant([early[pages.indexOf(pageOf.get(label))].raw], label, letterKey).map((raw) => raw.map((token) => (norm(token[0]) === 'アプリ会員' ? withText(token, '会員') : token)));
    const converted = readV2(tables, shop, readDay, looks);
    if (converted.reason || !allDaysOnly(converted)) return unknown(id, 'unreadable', `letter-pages ${label}: ${converted.reason ?? 'days'}`);
    const row = rowFromV2(id, { ...shop, tables, notices }, converted, readDay, cautions);
    if (row.status !== 'priced') return row;
    done.set(label, { row });
  }
  if (!done.size) return unknown(id, 'unreadable', 'letter-pages-no-day');
  const rows = [...done.values()].map((item) => item.row);
  if (new Set(rows.map((row) => JSON.stringify(RANGE_SAME.map((key) => row[key] ?? null)))).size > 1) return unknown(id, 'unreadable', 'letter-pages-differ');
  const labels = [...done.keys()];
  const { tables, index } = dedupeTables(rows.map((row) => row.tables[0]));
  const days = calendar.days.map(({ date, label }) => {
    if (label === null) return { date, table: '?', label: '特別期間料金のカレンダー（読めない日）', reason: 'period_unknown' };
    const item = done.get(label);
    if (!item) return { date, table: '?', label: `${label}（公式の料金表に無い）`, reason: 'period_unknown' };
    if (earlyDates.has(date.slice(5))) return { date, table: '?', label: `パターン${label}（表の時間帯より早く閉まる日）`, reason: 'period_unknown' };
    const period = item.row.schedule.regular.periods.find((span) => (span.from === null || span.from <= date) && (span.to === null || date <= span.to));
    if (period) return { date, table: '?', label: period.label, reason: period.reason };
    return { date, table: index[labels.indexOf(label)], label: `パターン${label}` };
  });
  const used = [...new Set(days.map((day) => day.table).filter(Number.isInteger))].sort((a, b) => a - b);
  if (!used.length) return unknown(id, 'notice_unclear', 'letter-pages-all-days-unknown');
  for (const day of days) if (Number.isInteger(day.table)) day.table = used.indexOf(day.table);
  const row = {
    id, status: 'priced', tables: used.map((at) => tables[at]),
    schedule: {
      regular: { base: '?', periods: [...periodsFromDays(days), { from: addDays(calendar.to, 1), to: null, table: '?', label: '特別期間料金のカレンダーの外', reason: 'calendar_end' }] },
      solo: { base: '?', periods: [] }, // 表は 2 名様以上の料金で、1 名様は店舗に確認と書いてある
    },
  };
  for (const key of RANGE_SAME) if (rows[0][key] !== undefined) row[key] = structuredClone(rows[0][key]);
  const earlyNotices = earlyTexts.flatMap((text) => calendar.days.filter(({ date }) => date.slice(5) === text.match(/\d+/g).slice(0, 2).map(pad2).join('-'))
    .map(({ date }) => ({ text, from: date, to: date })));
  row.notices = dedupeNotices([{ text: calendar.text, from: calendar.from, to: calendar.to }, ...(row.notices ?? []), ...earlyNotices]);
  return row;
}

// ---- 料金の PDF が「期間中の料金は店舗へ問い合わせ」の文だけの店（2026-12） ----
// PDF が 1 ページで、図形も画像も無く、文が下の決まった形だけのとき、期間の中は contact_only（公式に数字なし。カラオケ館の告知の画像と同じ。
// POLICIES 2.5）。判定は店を読んだ日（変換する日では変わらない）: 始め〜終わりの翌日（夜の帯は翌朝まで）は contact_only、前は period_no_table、
// 後は notice_unclear（終わった告知。読み直すまで不明）。ほかの文が 1 つでもあれば読まない（今までの no-text のまま）
const ASK_DATES = String.raw`(\d{1,2})月(\d{1,2})日(?:\(([月火水木金土日])\))?~(\d{1,2})月(\d{1,2})日(?:\(([月火水木金土日])\))?`;
const ASK_TEL = String.raw`電話番号:\d{2,4}-\d{2,4}-\d{4}カラオケまねきねこ`;
// 店名の中に、休みや料金の話を店名として飲み込まない（空白は消してあるので「○○店 臨時休業」も 1 続きに見える）
const ASK_CHAR = String.raw`(?:(?!閉店|開店|休|営業|料金|無料|半額|割引|円(?!寺))[^。、※\d])`;
const ASK_NAME = String.raw`${ASK_CHAR}{1,20}\d?${ASK_CHAR}{0,10}店`;
const ASK_SHOP = ASK_TEL + ASK_NAME;
// 店名の終わりの「店」が無い書き方は、確かめた名前（御殿場店）だけ
const ASK_SHOP_BARE = `${ASK_TEL}(?:${ASK_NAME}|御殿場)`;
const ASK_NOTICES = [
  new RegExp(String.raw`^いつもご利用ありがとうございます。${ASK_DATES}の間(?:特別|年末|年末年始)料金となります。料金に関して(?:まして)?は、店舗(?:迄|まで)電話でお問い合わせくださるようお願いいたします。${ASK_SHOP_BARE}$`),
  new RegExp(String.raw`^${ASK_SHOP}いつもご利用ありがとうございます。${ASK_DATES}の間特別料金となります。料金や各種プラン(?:に)?関しましては、恐れ入りますが、店舗までお問い合わせください。$`),
  new RegExp(String.raw`^いつもご利用いただきありがとうございます。${ASK_DATES}までの料金に関しましては店舗にお問い合わせいただきます様、お願いいたします。${ASK_NAME}$`),
];
const ASK_OVERNIGHT = 1; // 終わりの翌日まで（kan.mjs の NOTICE_OVERNIGHT と同じ）

function rowFromAskNotice(id, shop, readDay) {
  const [page] = shop.pages;
  const [notice] = shop.notices;
  if (shop.pages.length !== 1 || shop.notices.length !== 1 || shop.tables.some((raw) => raw?.length)) return null;
  if (page.table || page.images !== 0 || page.paths !== 0 || page.image_area !== 0) return null;
  const text = norm(notice.text).replace(/関してましては/, '関しては').replace(/〜/g, '~');
  const match = ASK_NOTICES.map((pattern) => pattern.exec(text)).find(Boolean);
  if (!match) return null;
  const [m1, d1, w1, m2, d2, w2] = match.slice(1);
  const range = rangeDays(`${m1}月${d1}日~${m2}月${d2}日`, pdfDay(shop) ?? readDay);
  // 曜日が書いてあれば、決めた年の曜日と合うこと（去年の告知を今年の期間と読まない）
  const weekday = (day) => '木金土日月火水'[((day % 7) + 7) % 7];
  if (!range || (w1 && weekday(range.start) !== w1) || (w2 && weekday(range.end) !== w2)) return null;
  const extra = { notices: [{ text: shown(notice.text), from: range.from, to: range.to }] };
  const span = `${range.from}〜${range.to}`;
  if (readDay > range.end + ASK_OVERNIGHT) return unknown(id, 'notice_unclear', `公式の料金の PDF は、期間（${span}）の終わった告知だけです（${shop.pdf ?? ''}）`, extra);
  if (readDay < range.start) return unknown(id, 'period_no_table', `公式の料金の PDF は告知だけです: ${span} の料金は店舗に問い合わせ（期間の前。${shop.pdf ?? ''}）`, extra);
  return unknown(id, 'contact_only', `公式の料金の PDF の告知: ${span} の料金は店舗に問い合わせ（${shop.pdf ?? ''}）`, extra);
}

// 今までの読み方で読めなかった店（reason は v2 の理由）を、上の形で読む。どの形でもなければ null
function rowFromOtherForms(id, shop, readDay, reason, looks, cautions) {
  if (reason === 'no-text') return rowFromAskNotice(id, shop, readDay);
  if (reason === 'several-tables') {
    const paired = groupAndSoloPages(shop);
    if (!paired) return rowFromLetterPages(id, shop, readDay, looks, cautions);
    const converted = readV2(paired.tables, paired, readDay, looks);
    return converted.reason ? unknown(id, 'unreadable', `solo-page ${converted.reason}`) : rowFromV2(id, paired, converted, readDay, cautions);
  }
  if (!['no-day-heads', 'no-price-row', 'price-without-head', 'no-member-head'].includes(reason)) return null;
  const forms = rangeForms(shop, readDay);
  if (!forms) return specialWithoutRange(id, shop);
  const row = rowFromRangeColumns(id, forms.shop, readDay, looks, cautions);
  if (row?.status !== 'priced') return row && withOfficialNames(row, forms.names);
  if (forms.combined) soloGeneral(row);
  if (forms.kept.length) row.notices = dedupeNotices([...(row.notices ?? []), ...forms.kept]);
  return withOfficialNames(row, forms.names);
}

// 「ひとりカラオケ/一般」の列（1 名様と一般が同じ列。combinedHeads）の店: 1 名様の一般も、その列の金額（会員の 1 名様と同じ）。
// 1 名様だけが使う表の "?" の一般の欄にだけ入れる
function soloGeneral(row) {
  const used = (part) => new Set([part?.base, ...(part?.periods ?? []).map((period) => period.table)].filter(Number.isInteger));
  const regular = used(row.schedule.regular);
  for (const at of used(row.schedule.solo)) {
    const table = row.tables[at];
    if (regular.has(at) || table.customers.join() !== '会員,一般') continue;
    for (const plan of table.plans) for (const item of plan.rows) if (item.prices[1] === '?') item.prices[1] = item.prices[0];
  }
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

// 店のお知らせの全文の完全一致。料金の話が無い宣伝（白石2号店。「年末年始など」はパーティールームの宣伝で、12月2日は機種の導入の日）
const NEWS_ADS = new Set([
  '◆駐車場完備!計7台の完全無料駐車スペース有り!※駐車スペースが埋まっていてもお部屋が空いている場合がございます。スタッフまでお声がけください。◆お得なパックプラン実施中!アルコール飲み放題平日2時間(税込)2,500円!!ゴールデンウイーク、年末年始などパーティールーム25名収容可能!10名収容可能ルームも4部屋あります!12月2日よりJOYSOUNDX1本格始動',
]);

// 店のお知らせに、1 名様の料金が表と違うという話（「1名様でご利用の場合、…一般料金でのご案内となります」）があるか。
// 違わないと言う文（SOLO_SAME の完全一致）と、部屋の料金でないと決めた文（NEWS_PLAIN）を除いた残りの全文に、人数の語と料金の語の両方があるか
// （「お一人様でご利用のお客様へ。会員様も一般料金となります。」のように 2 文に分かれていることがある）
const SOLO_SAME = new Set(['1名様利用時でも追加料金を頂くことは御座いません']);
const SOLO_PEOPLE = /[1一]名様?|[1一]人|ひとり|独り|ヒトカラ|ソロ|シングル|単身|[2二](?:名様?|人様?)(?:以上|未満|から|より|[~〜])/;
const SOLO_PRICE = /料金|価格|室料|円|増|割|%|有料|別途|倍|会員|異な|追加|加算|問い?合わ?せ|確認/;
const soloTalk = (shop) => (shop.news ?? []).some((notice) => {
  const rest = newsSentences(notice?.text ?? '').filter((part) => !SOLO_SAME.has(newsKey(part)) && !NEWS_PLAIN.has(newsKey(part))).join('');
  return SOLO_PEOPLE.test(rest) && SOLO_PRICE.test(rest);
});
// 1 名様を "?" にする。1 名様だけが使っていた表は外して番号を詰める
function withoutSolo(row) {
  row.schedule.solo = { base: '?', periods: [] };
  const { regular } = row.schedule;
  const used = [...new Set([regular.base, ...regular.periods.map((period) => period.table)].filter(Number.isInteger))].sort((a, b) => a - b);
  row.tables = used.map((at) => row.tables[at]);
  if (Number.isInteger(regular.base)) regular.base = used.indexOf(regular.base);
  for (const period of regular.periods) if (Number.isInteger(period.table)) period.table = used.indexOf(period.table);
}

// 店のお知らせの営業時間が、表の最後の帯の終わり（last。分）より早く終わるもの（「月~木・日曜9時~翌3時まで…営業しております」）。
// ここでは帯を変えず、お知らせの文を notices に残す（食い違う時間を "?" にするのは maneki/open-hours.mjs）。閉店とみなすのは「~」「から」の後の、18 時以降か「翌」の付く時刻だけ
const earlierHours = (shop, last) => (shop.news ?? []).filter((notice) => /営業/.test(notice?.text ?? '') && newsSentences(notice.text)
  .some((part) => /営業|変更後/.test(part) && [...part.matchAll(/(?:[~〜]|から)(翌朝?)?(\d{1,2})(?::(\d{2})|時(?!間))/g)].some(([, next, hour, minute]) => {
    const end = (next ? 1440 : 0) + Number(hour) * 60 + Number(minute ?? 0);
    return end >= 18 * 60 && end < last;
  })));

// 「24時間営業」のお知らせの文。表の最後の帯が次の営業日の始まり（翌7:00）より前に終わる店だけ（それより後まで帯がある店は、延びる話ではない）
const allDayNews = (shop, last) => (last >= 31 * 60 ? [] : (shop.news ?? []).filter((notice) => !/変更前|旧営業/.test(noticeText(notice?.text)))
  .flatMap((notice) => newsSentences(notice.text).filter((part) => /24(?:時間|h)(?:年中無休で)?(?:営業|カラオケ)|全日24時間/i.test(part)).map((part) => asWritten(part, [notice.text]))));

// 表の外の、部屋の料金とは別に掛かる料金の原文（料金表のページの文。座標は残っていない）: 「キッズルームチャージ 1ルーム30分毎に」と、
// 続けて書かれた金額・時間の注記、年齢別の金額。何に掛かるかを決めず、金額にも入れない
// 「キッズルームの設置無」と書くページが 1 つでもある店は、チャージの文（ひな形の残り）を出さない
function extraCharges(shop) {
  const out = new Set();
  const noKids = (shop.notices ?? []).some((item) => /キッズルームの設置無/.test(noticeText(item?.text)));
  for (const notice of (shop.notices ?? []).filter((item) => item?.table)) {
    const text = String(notice.text).normalize('NFKC').replace(/\s+/g, ' ');
    if (!noKids && /キッズルームチャージ/.test(text) && /1ルーム ?30分毎に/.test(text)) {
      const note = /(?:(?<![\d,] ?)\d{3} \d{3} )?※\d{1,2}:\d{2} ?[~〜] ?\d{1,2}:\d{2} ?のみチャージ料あり/.exec(text)?.[0];
      out.add(['キッズルームチャージ 1ルーム30分毎に', note].filter(Boolean).join(' '));
    }
    for (const [all, ages, amounts] of text.matchAll(/((?:\d{1,2}歳以上|\d{1,2}[~〜]\d{1,2}歳|\d{1,2}歳以下)(?: (?:\d{1,2}歳以上|\d{1,2}[~〜]\d{1,2}歳|\d{1,2}歳以下))+)((?: \d{1,4}(?![\d歳:~〜]))+)/g)) {
      const count = ages.split(' ').length;
      if (count >= 3 && amounts.trim().split(' ').length >= count) out.add(`${ages} ${amounts.trim().split(' ').slice(0, count).join(' ')}`);
    }
  }
  for (const notice of shop.news ?? []) for (const part of newsSentences(notice?.text ?? '')) {
    if (/キッズルーム/.test(part) && /別途|チャージ|有料/.test(part)) out.add(shown(asWritten(part, [notice.text])));
  }
  // 同じ注記で金額の付いた文があれば、付かない文は出さない（同じ料金が料金表のページごとに書いてある）
  const texts = [...out];
  return texts.filter((text) => !/^キッズルームチャージ/.test(text) || /に \d{3} \d{3} ※/.test(text) || !texts.some((other) => /に \d{3} \d{3} ※/.test(other)));
}

function withNews(row, shop) {
  if (row.status !== 'priced') return row;
  if (soloTalk(shop)) withoutSolo(row);
  // 営業時間を行の hours に持つ店は、エンジンが閉店で切る
  const last = Math.max(...row.tables.flatMap((table) => table.bands.map(endMinutes)));
  const early = row.hours || !Number.isFinite(last) ? [] : [...earlierHours(shop, last).map((notice) => notice.text), ...allDayNews(shop, last)].map(undatedNotice);
  const known = new Set((row.notices ?? []).map((notice) => notice.text));
  const added = [...early, ...extraCharges(shop).map(undatedNotice)].filter((notice) => !known.has(notice.text));
  if (added.length) row.notices = [...(row.notices ?? []), ...added];
  return row;
}

// 店の一覧（chains.json）の、まねきねこの営業時間の欄 { id: 文字 }。1 店も無い・欄に値のある店が半分より少ない（2026-12-24 は 732 店のうち 485 店）ときは、
// 店のページか一覧の形が変わったとみなして止める
// （欄を見ずに変換すると、閉店後の金額が出る。止まれば公開は前回の行を残す）
export function storeHoursOf(doc) {
  const shops = (Array.isArray(doc?.shops) ? doc.shops : []).filter((shop) => shop?.chain === 'まねきねこ' && typeof shop.id === 'string');
  if (!shops.length) throw new Error('chains.json: まねきねこの店がありません');
  const filled = shops.filter((shop) => String(shop.hours ?? '').trim()).length;
  if (filled * 2 < shops.length) throw new Error(`chains.json: まねきねこの営業時間の欄が ${shops.length} 店のうち ${filled} 店にしかありません`);
  return Object.fromEntries(shops.map((shop) => [shop.id, shop.hours]));
}

// 巡回のたびに店の記録に残す営業時間の欄（hours）。無い・空なら店の一覧（chains.json）の値を使う
const storeHoursIn = (shop) => (typeof shop?.hours === 'string' && shop.hours.trim() ? shop.hours : null);

// 1 店を v3 の行にする。readDate は店を読んだ日（"YYYY-MM-DD"。readDateOf）、省略すれば店の checked_at、無ければ today（変換する日）。
// looks は looksAsRead の結果。seasonal が false なら、季節の時期に差し替わった表を短い期間にする前の行（表の読み取りの試験用）
export function convertShop(id, record, { today, readDate = readDateOf(record, { today }), looks, cautions = loadCautions(), seasonal = true, storeHours = null }) {
  const day = dayNumber(readDate);
  const blocked = recordRow(id, record, looks);
  if (blocked) return blocked;
  // 特別営業時間・定休日の欄は、ほかの読み手に渡さず、special.mjs が日ごとに読む。読めなければ店ごと不明
  const isSpecial = (notice) => notice?.kind === 'special-hours' && Boolean(notice.text);
  const special = specialDays((record.news ?? []).filter(isSpecial), readDate);
  const shop = Array.isArray(record.news) ? { ...record, news: record.news.filter((notice) => !isSpecial(notice) && !NEWS_ADS.has(norm(notice?.text))) } : record;
  const found = settleTimes(rowOfShop(id, shop, day, looks, cautions), shop); // 公式の文字で日・列ごとに決まる時間の "?" を金額にする
  // 日付の無い表の PDF の名前が「年末年始料金」など: 通常の料金として使わない（適用日も決まらないので、店ごと不明）
  const limited = limitedByName(found, record.pdf);
  if (limited) return unknown(id, 'period_undatable', limited);
  const read = withNews(found, shop);
  const row = seasonal ? boundSeasonal(read, shop, readDate, cautions) : read;
  if (row.undatable) return unknown(id, 'period_undatable', row.undatable);
  if (row.status === 'priced' && special?.unread) return unknown(id, 'notice_unclear', `special-hours ${norm(special.unread)}`);
  const open = narrowHours(row, special ? { ...shop, special } : shop, storeHoursIn(shop) ?? storeHours); // 公式の別の記録で営業していない時間は "?"
  return open.undatable ? unknown(id, 'notice_unclear', open.undatable) : open;
}

// 今までの読み方で読めなかったカレンダーの店を、形を直した写し（maneki/layouts.mjs）で読む。金額が出なければ null（今までの理由のまま）
function rowFromReadableCopy(id, shop, day) {
  const copy = readableCopy(shop);
  if (!copy) return null;
  const read = rowFromCalendar(id, copy.shop, day, { rebuilt: copy.state.ends.size > 0 || copy.state.mixed.size > 0 });
  const row = read.status === 'priced' ? finishRow(read, copy.state) : null;
  if (!row) return null;
  row.settle = { ...row.settle, texts: [...row.settle.texts, ...copy.state.notes], blanks: copy.state.blanks };
  // 行の告知の 1 つ目（カレンダーの文）は、直す前の公式の文にする
  const span = { from: row.notices[0].from, to: row.notices[0].to };
  if (copy.calendar) row.notices[0] = { ...row.notices[0], text: shown(copy.calendar.text) };
  row.notices = dedupeNotices([...row.notices, ...copy.state.notes.map((text) => ({ text: shown(spacedPlans(text, shop.notices.map((item) => item.text))), ...span }))]);
  return row;
}

function rowOfShop(id, shop, day, looks, cautions) {
  if ((shop.notices ?? []).some(isCalendarNotice) || (shop.tables ?? []).some(hasPatternTable)) {
    const row = (shop.notices ?? []).some(isCalendarNotice) ? rowFromCalendar(id, shop, day) : unknown(id, 'unreadable', 'pattern-without-calendar');
    return withSurcharge(row.status !== 'priced' ? rowFromReadableCopy(id, shop, day) ?? row : row, shop);
  }
  // 古い形: 告知を外して v2 の表の読み方だけを使い、告知は v3 で読み直す（告知を外すので v2 の変換は日付を使わない。読んだ日を渡す）
  // soloColumns: 「会員(1名様利用)」などの 1 名様の列・1 名様のページも読む（v3 だけ。v2 は変えない）
  const converted = readV2(shop.tables, shop, day, looks);
  if (converted.reason) {
    // 曜日の見出しの代わりに期間の見出しを並べた表（年末年始など）は、期間ごとに読む（rowFromRangeColumns）
    if (converted.reason === 'no-day-heads') {
      const ranged = rowFromRangeColumns(id, shop, day, looks, cautions);
      if (ranged?.status === 'priced') return ranged;
      return rowFromOtherForms(id, shop, day, converted.reason, looks, cautions) ?? ranged ?? unknown(id, 'unreadable', converted.reason);
    }
    const other = rowFromOtherForms(id, shop, day, converted.reason, looks, cautions);
    if (other) return other;
    if (converted.reason === 'tax-excluded') return unknown(id, 'tax_excluded', converted.reason);
    return unknown(id, 'unreadable', converted.reason);
  }
  return rowFromV2(id, shop, converted, day, cautions);
}

// storeHours: 店の id → 店のページの営業時間の欄の文字（店の一覧 chains.json の hours）。無い店・空の欄は、狭い営業時間の記録が無いものとする
export function convertManekiV3(source, { today, precedence, cautions = loadCautions(), storeHours = {} } = {}) {
  if (!isDate(today)) throw new TypeError('today は YYYY-MM-DD です');
  const shops = source?.shops ?? {};
  const updatedAt = source?.updated_at ?? null;
  const looks = looksAsRead(shops, { updatedAt, today });
  const rows = [];
  for (const [id, shop] of Object.entries(shops)) {
    let row;
    try {
      row = convertShop(id, shop, { today, readDate: readDateOf(shop, { updatedAt, today }), looks, cautions, storeHours: storeHours[id] });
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
  const storeHours = storeHoursOf(JSON.parse(readFileSync(join(ROOT, 'chains.json'), 'utf8')));
  const rows = convertManekiV3(source, { today, storeHours });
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
