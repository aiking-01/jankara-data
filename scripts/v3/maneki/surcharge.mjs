// まねきねこのパターンの表: 非会員・1 名様の金額と、告知の表示（2026-12-24。maneki.mjs が呼ぶ。通信しない）。
//
// パターンの表の金額は会員の金額で、一般（非会員）はふつう "?"。次の 2 つの形だけ、公式の文字から一般・1 名様の金額が 1 通りに決まる。
//   1. 追加額の文: 相手（非会員・1 名様）、30 分の単位、額が 1 つの文で言い切られている（CHARGES の形に文の全体が当たる）。
//      一般の列に会員と同じ金額を置き、追加額を fees（person_unit。SPEC 5.9）にする。足し算は一律価格と同じくアプリがする
//   2. 「会員様2名様以上」と「一人カラオケ・一般料金」の 2 つの表: 2 つ目の表の金額を、2 名様以上の一般と 1 名様（会員・一般）に使う
// どちらも、人の区分の話をするほかの文が 1 つでもあれば（読んでよい文の一覧に無ければ）何も足さない。倍率（「1.5倍」「2倍」）・「かつ」か「または」か
// 決まらない文（「非会員の方、お一人様の場合…50円/30分毎」）は一覧に無いので "?" のまま。学生・シニアなどほかの区分には広げない。
// 店の id は見ない。

const clean = (text) => String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(/〜/g, '~');
const middle = (token) => (token[2] + token[4]) / 2;

// PDF の文字 [文字, 左, 上, 右, 下] を行にまとめ、空白を除いた文にする。「、」「。」で始まる行は前の行の続き
function linesOf(raw) {
  const lines = [];
  for (const token of [...raw].sort((a, b) => middle(a) - middle(b))) {
    const last = lines.at(-1);
    if (last && middle(token) - last.y <= 3) last.tokens.push(token);
    else lines.push({ y: middle(token), tokens: [token] });
  }
  const out = [];
  for (const { tokens } of lines) {
    const text = tokens.sort((a, b) => a[1] - b[1]).map((token) => clean(token[0])).join('');
    if (/^[、。,]/.test(text) && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  return out;
}
const isPattern = (raw) => raw.some((token) => /パターンごとの?料金/.test(clean(token[0])) || clean(token[0]) === 'コース名');

// ---- 1. 追加額の文 ----

const TAX_PER_PERSON = /^※表記は全て税込かつ、?(?:お一人様|1名様)あたりの(?:室料)?価格です$/;
const HEDGE = /^※非会員の方、?(?:お一人様|1名様)の場合料金が異なる場合がございます$/;
// 文の全体の形 → だれに掛かるか。フリータイム・パックの額は載せないプランの話なので読まない
//   general: 非会員（人数によらない）。either: 非会員と 1 名様のそれぞれ（両方なら両方）
//   once: 2 名様以上の非会員と、1 名様の会員。twice: 1 名様の非会員。once と twice はそろっているときだけ読む
const YEN = String.raw`(\d{2,3})円`;
const PLAN_YEN = String.raw`\+?\d{2,3}円`;
const CHARGES = [
  ['general', new RegExp(`^※非会員の方の?場合、?30分\\+${YEN}、?フリータイム${PLAN_YEN}となります$`)],
  ['general', new RegExp(`^※非会員の(?:方の)?場合、?30分毎${YEN}、?フリータイム${PLAN_YEN}別途追加料金が発生いたします$`)],
  ['general', new RegExp(`^※非会員の方は時間制の場合、?30分ごとに\\+${YEN}、?3時間パック、?フリータイムの場合は${PLAN_YEN}となります$`)],
  ['once', new RegExp(`^※非会員・お一人様\\(会員\\)の場合⇒30分\\+${YEN}/フリータイム${PLAN_YEN}$`)],
  ['twice', new RegExp(`^※お一人様\\(非会員\\)の場合⇒30分\\+${YEN}/フリータイム${PLAN_YEN}$`)],
  ['either', new RegExp(`^※非会員/お一人様の方は、?30分\\+${YEN}/フリータイム${PLAN_YEN}両方該当の場合どちらも発生します$`)],
];
// 1 人の段の金額だけの行（「1人料金187円187円360円390円」）。表の読み方が 1 名様の表に分ける
const SOLO_AMOUNTS = /^(?:昼|夜|通常|フリー|タイム|パック|3時間|翌?\d{1,2}:\d{2})*1人料金(?:[\d,]+円|実施なし|未実施)+$/;
// 人の区分の話かもしれない語
const PEOPLE = /会員|一般|ビジター|ゲスト|未登録|メンバー|入会|人|[1一2二]名|名様|ひとり|独り|ソロ|ヒトカラ/;
// お知らせは、人の語か追加の額の語のある文を全部、区分の料金の話かもしれないとみなす（料金の語が無くても。「12月31日は会員様限定での営業となります」、
// 追加が無いと言う「1名様利用時でも追加料金を頂くことは御座いません」も、追加額の文と食い違う）。読んでよいのは、次の文の全体の一致だけ
const EXTRA = /追加|割増|加算|別途|上乗せ/;
const NEWS_KNOWN = /^アプリ会員登録で様々な特典があります[。!]?$/;
const NOT_PEOPLE = /人気|友人/g; // 人の区分ではない語（「大人気」）
// 部屋の広さ・宴会・アプリのクーポンの宣伝で、料金・人の区分の話ではないと言い切れる文（♪・☆・! などで区切った文の全体の一致）。
const ROOM = String.raw`(?:大部屋|大きな(?:お部屋|部屋)|パーティー?ルーム)`;
const PROMOTIONS = [
  /^大人数(?:で)?の?(?:ご?利用|ご?宴会|ご?予約|ご?来店)?も?大歓迎(?:です|いたします)?$/,
  new RegExp(`^最大[1-9]\\d{1,2}名様?(?:まで)?(?:ご?利用(?:いただける|頂ける|できる|可能な)|入れる|収容(?:できる|可能な)?の?)${ROOM}(?:も|が)?(?:あります|ございます|完備|(?:を)?ご?用意しております)$`),
  new RegExp(`^${ROOM}最大収容(?:人数)?[1-9]\\d{1,2}名様?$`),
  /^アプリ会員登録でお得なクーポン(?:を)?配信中(?:です)?$/,
];
// 宣伝の横にあってよい文。ほかの文が 1 つでもあれば（「毎週金曜は30%アップ」「5名以上で10%OFF」）、料金・人の話かもしれないので宣伝とみなさない
const BESIDE = [
  /^(?:皆様の)?(?:ご?来店|お越し|ご?予約|ご?利用)を?(?:心より|スタッフ一同)?お待ちして(?:おり|い)ます$/,
  /^(?:ぜひ|是非)?(?:お気軽に|お早めに)?(?:ご?来店|お越し|ご?予約|お問い?合わ?せ|ご?利用)くださいませ?$/,
  /^(?:(?:忘年会|新年会|忘新年会|歓送迎会|送別会|二次会|女子会|誕生日会|宴会|パーティー)[・や、]?)+の?ご?予約(?:も|を)?(?:承ります|承っております|受付中)$/,
];
export function promotionOnly(text) {
  const parts = clean(text).split(/[。!?♪☆★]+/).filter(Boolean);
  const [found, others] = [true, false].map((want) => parts.filter((part) => PROMOTIONS.some((form) => form.test(part)) === want));
  return found.length > 0 && others.every((part) => BESIDE.some((form) => form.test(part)));
}

function chargesOf(lines) {
  const found = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i].replace(/。$/, '');
    if (!PEOPLE.test(text) || TAX_PER_PERSON.test(text) || HEDGE.test(text) || SOLO_AMOUNTS.test(text)) continue;
    // 2 行に分かれて描かれた文は、つないだ文が決まった形のときだけ 1 つの文として読む
    const joined = [text, text + (lines[i + 1] ?? '').replace(/。$/, '')];
    const at = joined.findIndex((item) => CHARGES.some(([, pattern]) => pattern.test(item)));
    if (at < 0) return null;
    const [who, pattern] = CHARGES.find((item) => item[1].test(joined[at]));
    const amount = Number(pattern.exec(joined[at])[1]);
    if (found.has(who) && found.get(who) !== amount) return null; // 額の違う 2 つの文
    found.set(who, amount);
    i += at;
  }
  return found;
}

const NOT_MEMBERS = ['一般']; // 学生・シニアは、非会員の額が掛かるか書いていないので入れない（この区分はチェーンの規則で不明のまま）
const fee = (text, amount, when, code = 'other') => ({ code, text, per: 'person_unit', amount, when, applies_to: ['unit'] });
function feesOf(charges) {
  const kinds = [...charges.keys()].sort().join();
  if (kinds === 'general') return { fees: [fee('非会員の追加料金', charges.get('general'), { customers: [...NOT_MEMBERS] })] };
  if (kinds === 'once,twice') {
    return {
      solo: true,
      fees: [
        fee('非会員の追加料金', charges.get('once'), { people_min: 2, customers: [...NOT_MEMBERS] }),
        fee('1名様の追加料金', charges.get('once'), { people: 1, customers: ['会員'] }, 'solo_extra'),
        fee('1名様（非会員）の追加料金', charges.get('twice'), { people: 1, customers: [...NOT_MEMBERS] }, 'solo_extra'),
      ],
    };
  }
  if (kinds === 'either') {
    return {
      solo: true,
      overlap: 'sum', // 「両方該当の場合どちらも発生します」
      fees: [fee('非会員の追加料金', charges.get('either'), { customers: [...NOT_MEMBERS] }), fee('1名様の追加料金', charges.get('either'), { people: 1 }, 'solo_extra')],
    };
  }
  return null;
}

const plainTable = (table) => table.customers.join() === '会員,一般' && table.plans.every((plan) => plan.kind === 'unit' && plan.unit === 30 && !plan.customers && !plan.first_minutes);
const withGeneral = (table, priceOf) => ({
  ...table,
  plans: table.plans.map((plan, i) => ({
    ...plan,
    rows: plan.rows.map((row, k) => ({ ...row, days: [...row.days], prices: row.prices[1] === '?' ? [row.prices[0], priceOf(row, i, k)] : [...row.prices] })),
  })),
});
const amountOr = (price) => (Number.isInteger(price) ? price : '?');

// 人の区分の話が、表のページの外（カレンダーのページ・お知らせ）にあるか
const talkOutside = (shop, known = () => false) => (shop.notices ?? []).some((notice) => !notice?.table && clean(notice?.text).split(/(?=※)|(?<=。)/).some((part) => PEOPLE.test(part) && !known(part)))
  || (shop.news ?? []).some((notice) => !promotionOnly(notice?.text) && clean(notice?.text).split(/(?<=[。!?])/).some((part) => !NEWS_KNOWN.test(part)
    && (EXTRA.test(part) || PEOPLE.test(part.replace(NOT_PEOPLE, '')))));

function withCharges(row, shop, pages) {
  if (pages.length !== 1 || row.fees || !row.tables.every(plainTable) || talkOutside(shop)) return null;
  const lines = linesOf(pages[0]);
  // 追加額の文も税込だと言えるのは、同じページに「表記は全て税込」とあり、税抜・税別の語が無いときだけ
  if (!lines.some((line) => TAX_PER_PERSON.test(line.replace(/。$/, ''))) || lines.some((line) => /税抜|税別|外税|\+税/.test(line))) return null;
  const charges = chargesOf(lines);
  const made = charges && feesOf(charges);
  if (!made) return null;
  // 1 名様が別の表を持つ店で 1 名様の追加額もあれば、どちらを使うか決まらない
  const { solo } = row.schedule;
  if (made.solo && !(solo && solo.base === '?' && !solo.periods.length)) return null;
  return {
    ...row,
    tables: row.tables.map((table) => withGeneral(table, (item) => amountOr(item.prices[0]))),
    schedule: made.solo ? { ...row.schedule, solo: structuredClone(row.schedule.regular) } : row.schedule,
    fees: made.fees,
    ...(made.overlap ? { fee_overlap: made.overlap } : {}),
  };
}

// ---- 2. 「会員様2名様以上」と「一人カラオケ・一般料金」の 2 つの表 ----

// 1 つ目の表が「会員様」の「2名様以上」だけのものなので、残る客（1 名様・2 名様以上の一般）は 2 つ目の表の「一人カラオケ・一般料金」になる。
// 1 つ目の題に「会員様」が無い店（「2名様~」と「1名様・非会員」）は、2 名様以上の一般がどちらの表か決まらないので読まない
const MEMBER_TITLE = 'パターンごと料金会員様2名様以上※ワンドリンクオーダー制';
const OTHER_TITLE = 'パターンごと料金一人カラオケ・一般料金※ワンドリンクオーダー制';
const OTHER_NOTE = /^※非会員の方、?お一人様の料金表示となっております$/;
const FOR_GROUPS = /^(?:まふ)?2名様以上で適用$/; // 2 つ目の表の、載せないプラン（ZEROカラ・まふ）の行
// カレンダーのページの、フリータイム（載せないプラン）の額の文の後ろ半分
const FREE_TIME_TAIL = /^※一人・一般は\+\d{3}円\)$/;

function withSecondTable(row, shop, pages) {
  if (pages.length !== 2 || row.fees || !row.schedule.solo || !row.tables.every(plainTable)) return null;
  if (talkOutside(shop, (part) => FREE_TIME_TAIL.test(part))) return null;
  const lines = pages.map(linesOf);
  const [member, other] = [MEMBER_TITLE, OTHER_TITLE].map((title) => lines.filter((list) => list.includes(title)));
  if (member.length !== 1 || other.length !== 1 || member[0] === other[0]) return null;
  const talk = (list, known) => list.map((line) => line.replace(/。$/, '')).filter((line) => PEOPLE.test(line) && !TAX_PER_PERSON.test(line) && !known(line));
  if (talk(member[0], (line) => line === MEMBER_TITLE || HEDGE.test(line)).length) return null;
  if (!other[0].some((line) => OTHER_NOTE.test(line.replace(/。$/, ''))) || talk(other[0], (line) => line === OTHER_TITLE || OTHER_NOTE.test(line) || FOR_GROUPS.test(line)).length) return null;

  const { regular, solo } = row.schedule;
  const tables = [];
  const keep = (table) => {
    const text = JSON.stringify(table);
    const at = tables.findIndex((item) => JSON.stringify(item) === text);
    return at >= 0 ? at : tables.push(table) - 1;
  };
  const shape = (table) => JSON.stringify([table.bands, table.plans.map((plan) => [plan.band, plan.group, plan.rows.map((item) => item.days)])]);
  const periods = regular.periods.map((period) => {
    if (!Number.isInteger(period.table)) return period;
    // 同じ日・同じパターンの 2 つ目の表。時間帯と曜日の行が同じときだけ、同じ位置の金額を使う
    const twin = solo.periods.find((item) => item.from === period.from && item.to === period.to && item.label === period.label);
    const own = row.tables[period.table];
    const second = Number.isInteger(twin?.table) ? row.tables[twin.table] : null;
    const table = second && shape(own) === shape(second) ? withGeneral(own, (_, i, k) => amountOr(second.plans[i].rows[k].prices[0])) : own;
    return { ...period, table: keep(table) };
  });
  const soloPeriods = solo.periods.map((period) => (Number.isInteger(period.table)
    ? { ...period, table: keep(withGeneral(row.tables[period.table], (item) => amountOr(item.prices[0]))) } : period));
  if (Number.isInteger(regular.base) || Number.isInteger(solo.base)) return null;
  return { ...row, tables, schedule: { ...row.schedule, regular: { ...regular, periods }, solo: { ...solo, periods: soloPeriods } } };
}

// ---- 3. 告知の表示 ----

const spaced = (text) => [...clean(text)].map((c) => (c === '~' ? '[~〜]' : c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))).join('\\s*');
// 空白を除いた文を、公式のページの文にある形（空白つき）で返す。無ければそのまま
export function officialText(text, sources) {
  const pattern = new RegExp(spaced(text));
  for (const source of sources) {
    const found = pattern.exec(String(source ?? '').normalize('NFKC'));
    if (found) return found[0].replace(/\s+/g, ' ').replace(/ ([、。・])/g, '$1').replace(/(\d) ?: ?(?=\d)/g, '$1:').replace(/(\d) (?=\.\d)/g, '$1');
  }
  return text;
}

// 時間帯の欄から作った文（「夜 通常 18:00 翌3時or5時」）の始まりと終わりの間に、表の記録に残らない「~」を戻す。
// 公式のページの文に「18:00 ~ 翌3時or5時」と続けて書いてあるときだけ。すでに「~」のある文は変えない
export function withRangeMark(text, sources) {
  const words = String(text).split(' ');
  const pages = sources.map((source) => String(source ?? '').normalize('NFKC'));
  const at = words.findIndex((word, i) => i + 1 < words.length && /(?:^|[^翌\d])\d{1,2}:\d{2}$/.test(word)
    && pages.some((page) => new RegExp(`${spaced(word)}\\s*[~〜]\\s*${spaced(words[i + 1])}`).test(page)));
  if (at < 0 || words.slice(0, at + 1).some((word) => /[~〜]/.test(word))) return text;
  return [...words.slice(0, at + 1), '~', ...words.slice(at + 1)].join(' ');
}

// 載せないプランの受付時刻の文が続けて描かれたもの（「…最終受付22:59深夜フリータイム翌2:59」）は、公式のページの文の空白を戻す
export const spacedPlans = (text, sources) => (/\d:\d{2}(?:深夜|昼|夜)?(?:フリータイム|\d時間パック)/.test(clean(text)) ? officialText(text, sources) : text);

// 非会員・1 名様の料金の違いを言い切る ※ の文（「…場合がございます」だけの文は、ほとんどの店にある決まり文句なので載せない）
const RATE_TALK = /^※(?:非会員|お一人様|1名様)[^※]*(?:料金|30分)/;
const RATE_SURE = /異なります|\+?\d+円|\d倍/;
function rateNotes(pages, sources) {
  const out = [];
  for (const lines of pages.map(linesOf)) {
    lines.forEach((line, i) => {
      if (!RATE_TALK.test(line) || !RATE_SURE.test(line)) return;
      const next = `${line}${lines[i + 1] ?? ''}`;
      out.push(officialText(CHARGES.some(([, pattern]) => pattern.test(next.replace(/。$/, ''))) ? next : line, sources));
    });
  }
  return [...new Set(out)];
}

// カレンダーの店の行に、上の 1・2 の金額と 3 の文を足す。row は priced の行、shop は公式の記録（直した写しではない）
export function withSurcharge(row, shop) {
  if (row?.status !== 'priced') return row;
  const pages = (shop.tables ?? []).filter((raw) => raw?.length && isPattern(raw));
  const known = new Set((row.notices ?? []).map((notice) => clean(notice.text)));
  const span = { from: row.notices?.[0]?.from ?? null, to: row.notices?.[0]?.to ?? null };
  const notes = rateNotes(pages, (shop.notices ?? []).map((notice) => notice?.text)).filter((text) => !known.has(clean(text)));
  const next = withCharges(row, shop, pages) ?? withSecondTable(row, shop, pages) ?? row;
  return notes.length ? { ...next, notices: [...(next.notices ?? []), ...notes.map((text) => ({ text, ...span }))] } : next;
}
