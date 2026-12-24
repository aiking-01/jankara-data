// ビッグエコーの通常の表の店（期間の外で取ったページ）にだけ出る文の足し分（rest.mjs の readsNormal と bigecho.mjs が呼ぶ。通信しない）。
//   readsRegular: 金額・日・区分・営業時間のどれも変えない文。文の全部が決まった形のときだけ読む（言い換えは読まない＝店ごと不明のまま）
//   classesSaid:  区分の金額を変えると言う文（「会員でない学割料金は上記より+150円/30分」）。足した額は計算せず、その区分の列を "?" にする
//   isPlanTable:  30 分表と同じ h3 の下に並ぶ、条件つきのパック・プランの表。その表だけの話（利用時間・人数・値段）を PLAN_NOTES で読む
// 店の id は見ない。日付のある文はここでは読まない（bigecho.mjs の watchSentences が日を止める）。
import * as B from '../../web/bigecho.js';
import { bandTable } from './edges.mjs';
import { compactRest, namedDays } from './sentences.mjs';

const S = String.raw;
const DAYS = S`(?:(?:[月火水木金土日](?:曜日?)?|祝日|祝前日?|祝|平日|週末)[~・、]?)+`;
const TIME = S`(?:翌?\d{1,2}(?::\d{2}|時))`;
const TAX = S`(?:\(税込\))?`;

// 飾りの記号・括弧と文の終わりの「。」を外した文
const plain = (text) => compactRest(text).replace(/[\p{So}\uFE0F「」『』【】\\]/gu, '').replace(/^[^\p{L}\p{N}(¥]+|[-。!♪]+$/gu, '');

// ---- 区分の金額を変える文 ----

const STUDENTS = ['学生会員', '学生'];
const GUESTS = ['一般', '学生', 'シニア'];
const CLASS_TALK = [
  // 一般の行が無い（会員の行だけの）店が多い。会員でない学生・シニアにもかかるかは決まらないので、学生・シニアの列も "?"（注記にあれば memberOnlyClasses も同じにする）
  [new RegExp(S`^会員登録されていない一般のお客様は、?上記(?:料金|金額)より30分毎に\+\d+円${TAX}$`), GUESTS],
  [new RegExp(S`^会員でない学割料金は上記より\+\d+円/30分でのご案内となります$`), ['学生']],
  // 「上記ひとりカラオケ料金は会員の場合の料金です。一般利用の場合は上記とは異なります」。1 名様の話か、一般の行の話か決まらない
  [/^一般利用の場合は上記とは異なります$/, GUESTS],
  // 学割の行が、どの学生の金額か決まらない
  [/^高校生料金も実施しております$/, STUDENTS],
  [/^お昼の学割は中学生・高校生さま限定の料金となります$/, STUDENTS], [/^夜の学割は高校生さま限定の料金となります$/, STUDENTS], [/^大学生・専門学生はシニア料金と同額となっております$/, STUDENTS],
  // 会員でない学生・シニアの金額が、学割・シニアの行と別に書いてある
  [new RegExp(S`^(?:${DAYS}の?一般学生(?:・シニア)?は\d+円)+(?:夜料金にシニア料金はございません)?$`), ['学生', 'シニア']],
];
// 区分を、飲み物の条件の一方に限る断り（「一般のお客様はドリンクバー付のみのご案内となります」）。もう一方の金額では入れないので、その区分の列を "?" にする
const CLASS_WORD = S`(?:学生会員|非会員|会員|一般|学生|学割|シニア)(?:様|の?お客様|の方)?`;
const COURSE_WORD = S`(?:(?:ソフト)?ドリンクバー|DB|(?:1|ワン)(?:ドリンク|オーダー)|(?:アルコール|ソフトドリンク)?飲み?放題)`;
const ONE_COURSE = new RegExp(S`^((?:${CLASS_WORD}[・、]?)+)は、?${COURSE_WORD}[^、。]{0,6}?(?:のみ|だけ)(?:の?(?:ご案内|ご利用))?(?:です|(?:と|に)なります|(?:と|に)なっております)?$`);
function classesLimited(z) {
  const said = ONE_COURSE.exec(z)?.[1].match(/学生会員|非会員|会員|一般|学生|学割|シニア/g);
  if (!said || said.includes('非会員') || (said.includes('会員') && said.includes('一般'))) return null;
  return [...new Set(said.flatMap((who) => ({ 会員: ['会員', '学生会員'], 学生: STUDENTS, 学割: STUDENTS })[who] ?? [who]))];
}
// 区分・年齢の語と飲み物の条件（ドリンクバー付・1 ドリンク・飲み放題）が一緒に出る文は、下の形（どの区分がどの列を使えるかを変えない）でなければ読まない。
// 「高校生は…のみ」「一般のお客様は…が必須」「…付でのご案内」のように言い方が多く、危ない語を足していくと、知らない言い方のたびに使えない列の金額が残る
const WHO = /学生|学割|生徒|高校生|中高生|シニア|エルダー|会員|一般|ビジター|社会人|未成年|成人|大人(?!気|数)|高齢|\d+[歳才代]/;
const NO_CLASS = /小中?学生|会員様、一般様とも/g; // 子どもの室料と、区分で変わらないと言う語。区分の断りではない
const COURSE = new RegExp(S`${COURSE_WORD}|ドリンク(?:付|込|制|代|の?ご?注文)|コース`);
// 1 ドリンク・ドリンクバーのどちらかに限る言い方。区分の語が無くても（「ドリンクバー付が必須となります」）、使えない列が決まらない
const ONLY = /のみ|(?<!た)だけ|限定|に限|必須|必要|付き?(?:のプラン)?での?(?:ご案内|ご?利用)|いただけません|頂けません|できません|出来ません|不可|お断り|対象外|除|注文|承って|付けて|つけて|バー付き?(?:です|と|に)|(?:バー|放題|ドリンク|オーダー)制/;
const YOUTH = S`(?:(?:会員)?(?:学生会員|学生|学割|シニア|エルダー)(?:様|の?お客様|の方)?(?:一般)?(?:料金)?[・、/と]?)+`;
const BAR = S`(?:会員)?(?:(?:ソフト)?ドリンクバー|DB|ソフトドリンク飲み?放題)`;
const BE = S`(?:です|(?:と|に)?なります|となっております|(?:と|に)なっています)?`;
// 学生・シニアの料金に飲み物が付くと言う文（v2 の student_drink・senior_drink が、その区分に付ける）。1 ドリンクの列と並ぶ表では、どちらの列の話か決まらない
const BUNDLED = [
  S`(?:なお、)?(?:(?:${DAYS}|[昼夜・])+[のは])?${YOUTH}(?:に?は|も|のみ)?、?(?:会員学生料金で)?(?:\d+円で)?${BAR}(?:付き?|込み?|無料)(?:の?(?:料金(?:表記)?|利用|コース))?(?:なので学生のお客様もリーズナブルにお楽しみいただけます|での料金表記となります|${BE})`,
  S`${YOUTH}に?は${BAR}が(?:含まれて|付いて|ついて)(?:おり|い)ます`, S`${YOUTH}は、?${BAR}付き?での料金表記となります`,
  S`会員登録が(?:無い|ない)(?:場合は|学生様は)学生一般料金\(DB込み?\)(?:に|と)なります`, S`別途1ドリンクオーダー制学生・シニアソフトドリンクバー込み?`, S`学生の方にはもれなく無料でドリンクバー飲み放題&ソフトクリーム食べ放題もついてくる`, S`すべて会員\(税込\)料金、ドリンクバー付です`,
].map((source) => new RegExp(S`^\(?${source}\)?$`));
// どちらの列の金額も使えると分かる、公式のページにあった文
const EITHER = [
  S`学生(?:様|料金)以外は(?:1|ワン)ドリンクオーダー制です`, S`学生料金以外は1ドリンク\(有料\)のご注文をお願いしております`, S`会員・一般様は室料\+\d+円で時間無制限ドリンクバー飲み放題となります`, S`会員様料金でドリンクバーは30分毎に\+\d+円でご利用頂けます`,
  S`学生様以外は1ドリンクオーダー制:室料\d+%OFF、ドリンクバー・飲み放題:総額\d+%OFFでお得`,
  S`学生に嬉しい学得パックはドリンクバー付きで大変お得です`, S`ドリンクバー付き\d時間1人\d+円のモーニングパックや1人\d+円~の学割\d時間パックなどお得なプラン実施中`, S`学生料金はドリンクバー付きのプランからあります`,
  S`アルコール飲み放題付きプランは\d+歳未満の方はご利用になれません`,
  S`なお、ドリンクバー\(料金\d+円\)またはワンドリンクのご注文が必須となります`,
].map((source) => new RegExp(S`^${source}$`));
const BAR_EXTRA = new RegExp(S`^ドリンクバーは、?(?:別途|室料|に?プラス|\+)*\d+円${TAX}で?ご利用(?:いただけます|頂けます|できます)$|^別途、?(?:1|ワン)ドリンクの?ご?(?:注文|オーダー)が必要(?:です|となります)$`);
export function limitsClass(text, { twoDrinks = false } = {}) {
  const z = plain(text).replace(/(?:平日|週末|土日祝?|全日|期間|数量|時間|季節|朝)限定/g, '').replace(NO_CLASS, '');
  if (!COURSE.test(z) || classesLimited(z) || CLASS_TALK.some(([pattern]) => pattern.test(z)) || EITHER.some((pattern) => pattern.test(z))) return false;
  if (BUNDLED.some((pattern) => pattern.test(z))) return twoDrinks;
  return WHO.test(z) || (twoDrinks && ONLY.test(z) && !BAR_EXTRA.test(z));
}
// パック・フリータイムの表の注記: 「(区分)は…(飲み物の条件)…のみ」と、その逆の形だけ（「会員限定、ドリンクバー付」は、その表の話）
export function limitsInPlan(text) {
  const z = plain(text).replace(NO_CLASS, '');
  const [who, course, only] = [WHO, COURSE, /のみ|(?<!た)だけ|に限|必須|付き?での?(?:ご案内|ご?利用)|(?:利用|案内|選択)[^、。]{0,4}ません|不可/].map((pattern) => pattern.source);
  return !/パック|フリータイム|グループ/.test(z) && new RegExp(S`(?:${who})[^、。]*は[^。]*(?:${course})[^。]*(?:${only})|(?:${course})[^、。]*は[^。]*(?:${who})[^。]*(?:${only}|限定)`).test(z) && limitsClass(text);
}

// 文 1 つが金額を変える区分の配列か null
export function classesIn(text) {
  const z = plain(text);
  return CLASS_TALK.find(([pattern]) => pattern.test(z))?.[1] ?? classesLimited(z);
}
// 表の h3・時間帯・題・列見出しを、文の確認（watchSentences）が見る 1 つ分に分けたもの
export const labelParts = (section) => [section.heading, section.time, section.title, ...(section.header ?? []).slice(1)].flatMap((label) => String(label ?? '').split(/[※【】＊]/));
// 店の全部の文と見出しから集めたもの。units: 文の分け方（watchSentences と同じ関数）。watchSentences が classesIn で通した文は、必ずここに入る
export function classesSaid(shop, units) {
  const texts = [shop.notice, ...(shop.price_notes ?? []), ...(shop.sections ?? []).map((section) => section.note)];
  const said = [...texts.flatMap((text) => units(text ?? '')), ...(shop.sections ?? []).flatMap(labelParts).map(namedDays)];
  return [...new Set(said.flatMap((unit) => classesIn(unit) ?? []))];
}

// ---- 金額・日・区分・営業時間を変えない文 ----

const READ = [
  // 設備・商品・宣伝
  /^最新漫画を多数入荷中$/, /^全\d色$/, /^うまい棒特別メニュー実施中$/, /^ビッグエコーでお腹もいっぱい満たしちゃおう$/, /^2次会割$/, /^とってもお得なZ学割実施中$/, /^学生様にオススメ学得パック$/, /^詳しくは料金表をチェック$/,
  /^現在、厨房機器不具合により一部メニューの提供が出来ない状況となります$/, /^復旧見込みが立っておらず、お客様にはご不便お掛けし申し訳御座いません$/,
  /^ご予算・ご利用時間・メニュー変更・メニュー増量等、ご要望がございましたら、何なりとお申し付け下さい$/, /^OPEN時間変更のお知らせ$/,
  /^アクセス[\p{Script=Han}]{1,8}駅中央改札、[A-Z]\d出口を出てスグ$/u, /^入口は1Fエレベーターホール横の階段から2階へ$/,
  // パック・フリータイムがあると言う宣伝（30 分の金額ではない）
  new RegExp(S`^${DAYS}昼フリータイム&ソフトドリンク飲み放題開始/?$`), new RegExp(S`^${DAYS}は(?:\d時間パック・?)+もご用意しておりますので店舗まで問い合わせください$`),
  new RegExp(S`^(?:\d{1,2}日\([月火水木金土日]\)まで)?${DAYS}限定で、\d{1,2}時より1時間\(\d+円\)からご利用可能な学生放課後大満足パックフライドポテト・クランチポテト食べ放題も開催しております$`),
  // 学割の条件（学生の列は studentRule が決める）・学生パスポートを使うときの金額
  /^上記学割おひとり様料金は会員様料金となります$/, /^学生パスポート利用時平日:学生会員(?:\d+)?円週末学生会員:\d+円表示価格は全て会員料金です$/,
  // 1 名様の料金の話。1 名様の表は会員の列だけなので、学生・シニア・一般の 1 名様の金額はどこにも出ない
  new RegExp(S`^(?:時間無制限)?ひとりカラオケ料金は30分プラス\d+円${TAX}でご利用可能です$`), /^お一人様料金\(学割、?・?シニア\)は異なりますので詳細は店舗までお問合せください$/, /^学生・シニアおひとり様料金が別途ございます$/,
  /^学生シニアの会員おひとり様利用は、平日\d+円週末\d+円となります$/, /^お一人様のみでのご利用は料金が異なる為、店舗にお問い合わせください$/,
];
// すぐ前に決まった文があるときだけ読む文
const RANGE = S`\d{1,2}(?:月\/?|\/)\d{1,2}日?(?:\([^)]*\))? ?~ ?(?:翌年 ?|20\d{2}[年/])?\d{1,2}(?:月\/?|\/)\d{1,2}日?(?:\([^)]*\))?`;
const AFTER = [
  [/^¥\d{1,2},\d{3}から$/, /(?:コース|プラン|パック)[^\n]*\s*$/], // 「宴会コース ¥2,500から」
  [/^は(?:年末|年末年始)料金となります$/, new RegExp(S`${RANGE}\s*$`)], // 期間の行の続き
  [/^月~木・金曜昼:通常料金$/, new RegExp(S`${RANGE}\s*・?$`)],
  [/^料金に関する重要なお知らせ$/, /^\s*$/, new RegExp(S`^\s*${RANGE}`)], // 期間の行の見出し
  [/^期間限定\d+円で全日実施中$/, /おはカラフリータイム[\s\\\/♪]*$/],
  [/^近隣ビッグエコーご利用をよろしくお願いいたします$/, /\d{1,2}月\d{1,2}日は\d{1,2}時オープンとなりますので\s*$/],
];
const flat = (text) => B.norm(String(text ?? '')).replace(/[〜～]/g, '~');
function readsAfter(z, unit, text) {
  return AFTER.some(([pattern, before, after]) => {
    if (!pattern.test(z)) return false;
    const [whole, own] = [flat(text), flat(unit).trim()];
    // 同じ文が 2 回あれば、どちらの前後も決まった文のときだけ
    const spots = own ? whole.split(own).slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join(own).length) : [];
    return spots.length > 0 && spots.every((at) => before.test(whole.slice(0, at)) && (!after || after.test(whole.slice(at + own.length))));
  });
}

// ---- 条件つきのパック・プランの表 ----

// h3 に「30分」があるだけで、時間帯と題がパック・プラン・ダーツの表。30 分の表としても、フリータイム・パックの表としても読まない（web/bigecho.js の
// isSlotSection・readFixed）ので、この表の金額と利用時間はどこにも出ない
export const isPlanTable = (section) => /30分/.test(B.norm(`${section.heading} ${section.time} ${section.title}`)) && !B.isSlotSection(section) && !bandTable(section);
const PLAN_NOTES = [/^会員様限定パック(?:\(当日ご?入会可\))?$/, /^\(?当日ご?入会可\)?$/, /^ご入室から\d時間までご利用可能\(ドリンクバー付\)$/, /^こちらのパックは割引・クーポンの使用は不可となります$/, /^\d+歳以上のみのご利用限定です$/, /^大学生・専門学生グループ限定$/,
  /^会員アプリ・学生証のご提示が必要となります$/, /^会員限定で\d{1,2}時までのご入室に限ります$/, /^早得パックはドリンクバー込み料金となっております$/, /^値割引併用・延長不可$/, /^お二人様以上から受付しております$/, /^混雑状況によっては実施しておりません$/,
  /^延長の場合は通常料金でのご案内となります$/, /^ビッグエコーアプリ会員割引併用可能$/, /^ご入室から最大\d時間ご利用いただけます$/, /^\d{1,2}時からの受付となります$/, /^中学生・高校生グループ限定のドリンクバー付料金になります$/,
  // 曜日で違う利用時間・値段
  /^[昼夜]の部$/, new RegExp(S`^${DAYS}は[\d,]+円(?:、最大\d時間まで)?のご利用となります$`), new RegExp(S`^(?:${DAYS}は${TIME}~${TIME}まで(?:\(最大\d時間\))?、?)+の(?:ご利用|ご案内)となります$`),
  new RegExp(S`^(?:${DAYS}はご入室から最大\d時間、?)+ご利用いただけます$`), new RegExp(S`^${TIME}~${TIME}までご利用いただけます$`), /^\d{1,2}時以降のご入室から翌\d時の閉店まで最大\d時間ドリンクバー付$/,
];
const DARTS = new RegExp(S`^(?:\d時間パック|[昼夜]フリータイム|${DAYS}(?:(?:学割|学生|シニア|会員|一般)[・:]?)+[\d,]+円(?:(?:(?:学割|学生|シニア|会員|一般)[・:]?)+[\d,]+円)*)+$`);
const pieces = (unit) => String(unit).normalize('NFKC').split(/(?:^|\s)・/).map(plain).filter(Boolean); // 「・会員様限定パック ・60歳以上…」
// 30 分表の注記にあるときだけ読む、飲み物の条件（web/bigecho.js の student_drink・senior_drink が、その表の学生・シニアに付ける）
const DRINK_NOTE = /^学割料金・シニア料金はドリンクバー付きコースとなります$/;
function readsPlan(unit, section) {
  const label = B.norm(`${section.time} ${section.title}`);
  if (/ダーツ/.test(label) && DARTS.test(plain(unit))) return true; // ダーツのパックの金額の一覧
  const reads = (z) => PLAN_NOTES.some((pattern) => pattern.test(z));
  return reads(plain(unit)) || pieces(unit).every(reads);
}
const PLAN_LABELS = [
  /^ビッグエコーZ学割$/, /^2名様以上の学生様グループ対象!ドリンクバー・ソフトクリーム食べ放題付き$/, /^[昼夜]の部\((?:OPEN|\d{1,2}時)~翌?\d{1,2}時\)$/, /^\d{1,2}時までのご利用開始$/, /^毎日実施中$/, /^[昼夜]ダーツ料金\((?:OPEN|\d{1,2}:\d{2})~(?:CLOSE|\d{1,2}:\d{2})\)$/, /^日~木限定お得なアフター\d$/,
  /^フライドポテト食べ放題、ドリンクバー飲み放題付き、3時間以上は\+\d+円で\d{1,2}時までのフリータイムへ変更可能$/, /^平日限定OPEN~\d{1,2}時受付まで$/, /^受付:(?:OPEN|\d{1,2}:\d{2})~(?:CLOSE|\d{1,2}:\d{2})\s*\d時間ドリンクバー込み料金$/,
];
// 書き誤り・言い方の違い（読み方は web/bigecho.js のまま）: 時間帯の「18:00～CLOCE」、祝前日の「月～金・祝日前」
const TYPO_LABEL = /^(?:時間制\d{1,2}:\d{2}~CLOCE|[月火水木金土日](?:[~・][月火水木金土日])*・祝日前)$/;

// 日付の無い文 unit を読めるか。text: 元の欄の全文。section: 注記の表（お知らせなら null）
export function readsRegular(unit, text, section = null) {
  const z = plain(unit);
  return READ.some((pattern) => pattern.test(z)) || readsAfter(z, unit, text) || (Boolean(section) && DRINK_NOTE.test(z)) || (Boolean(section) && isPlanTable(section) && readsPlan(unit, section));
}
// 見出し・時間帯・題・列見出しの、日付の無い所。undated: 日付つきの表を使う前の確認か（書き方の違いだけを読む）
export function readsRegularLabel(part, section, undated = false) {
  const z = plain(part);
  return TYPO_LABEL.test(z) || (!undated && isPlanTable(section) && PLAN_LABELS.some((pattern) => pattern.test(z)));
}
