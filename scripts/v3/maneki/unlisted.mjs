// まねきねこのパターンの表・暦のうち、金額の読み取りに使わない所に書かれた文（2026-12-24。maneki.mjs が呼ぶ。通信しない）。
//
// 載せないプラン（朝うた・フリータイム・パック・ZEROカラ・小中学生コース・まふなど）の行、見出しの行のまわり、暦の題のまわりの文字は、
// 30 分の料金には使わないので、今までは読まずに捨てていた。そこに「※12/31は別料金となります」「12/31は18時閉店」があっても、金額が出たままになる。
// 危ない語を探すのではなく、読んでよい語を決める: その行のプランの金額・日・曜日・時刻・受付・実施の有無を表す語だけでできた文字は、その行だけの話と
// みなす。知らない語が 1 つでも残れば、店ごと不明にする（どの日の話かは決めない）。店の id では分けない。

const centerX = (token) => (token.left + token.right) / 2;
const centerY = (token) => (token.top + token.bottom) / 2;

// 高さの近い文字を 1 行にまとめた文
function linesOf(tokens, gap = 3) {
  const lines = [];
  for (const token of [...tokens].sort((a, b) => centerY(a) - centerY(b))) {
    const last = lines.at(-1);
    if (last && centerY(token) - last.y <= gap) last.tokens.push(token);
    else lines.push({ y: centerY(token), tokens: [token] });
  }
  return lines.map((line) => line.tokens.sort((a, b) => a.left - b.left).map((token) => token.text).join(''));
}

const S = String.raw;
const PLAN = S`朝うた|ZEROカラ|ZERO|カラ|小中学生?|中学生|高校生|コース|フリータイム|フリータイ|フリー|タイム|ム|FT|三時間|3時時間|\d時間(?:パック|P)?|\d[Hh](?:パック|PC?)|パック|パッ|まふ|PC?(?![A-Z])|゚ック|ハ|ク`;
const LISTED_ELSEWHERE = S`アルコール|飲み放題(?:\+\d+円)?|PGダーツ|ダーツ|ビリヤード|おかしバー|おかしばー|キッズルーム`;
const AMOUNT = S`\d{1,3}(?:,\d{3})+円?|\d+円|,\d{3}円?|円`;
const DATE = S`(?:\d{1,2}月)?\d{1,2}日|\d{1,2}\/\d{1,2}|\d{1,2}月`;
const CLOCK = S`翌?:?\d{1,2}[:;]\d{2}(?::00)?|翌?\d{1,2}時(?!間)|翌?\d{1,2}:|:\d{2}|翌?\d{1,2}|翌`;
const DAY = S`平日|週末|年末年始|連休|祝前日|祝前|[月火水木金土]曜日?|日曜日?|[月火水木金土祝]|日(?!ごと)|[平週](?=[:\/])`;
const OFFERED = S`未実施|未実地|澪実施|未達|実施(?:なし|無し?|して)?|おりません|無料|なし|[未実施]`;
const LIMIT = S`最終受付|最終|受付時間|受付|開始時間|開始|のみ|以外|以降|まで|から|または|ま(?!た)|or|除く?|く|み|含む|及び|期間中?`;
const DRINK = S`\+?ドリンクバー(?:オーダー制)?|ワンドリンクオーダー制|DB(?:付き?|込み|無料|無)?|料(?!金)`;
const GUESTS = S`\d名様?(?:以上)?(?:での?ご案内|で適用)?|\d{1,2}歳(?:以上|以下|未満)?|平日学生`;
const FILL = S`です|[はのをで、。,.・~〜～\-‐‑–—−ー()【】\/:※\s]`;
const COMMON = [LISTED_ELSEWHERE, GUESTS, DRINK, AMOUNT, DATE, PLAN, CLOCK, DAY, OFFERED, LIMIT, S`税込|税|込`, FILL];
const UNIT = S`[12]回利用(?:ごと|毎|時|ご)?|一回(?:ごと|利用)|1回毎|30分(?:ごと|毎)?|ごと|毎|と`;
const LABEL = S`[A-Z](?![A-Z]*[0-9]*料金)`;
const words = (...parts) => new RegExp(parts.join('|'), 'g');
// 欄ごとの、読んでよい語。金額のマスの中の列の名前（「12/31はD」）と「昼」「夜」は、その日の料金の決まりの話かもしれないので入れない
const KNOWN = {
  name: words(S`\(平日\d{1,2}時(?:開店|閉店)\)`, S`深夜|夕方|昼|夜`, UNIT, ...COMMON, LABEL),
  time: words(S`(?:開始|終了)時間曜日次第|閉店\d時間前|全日|OPEN|CLOSE`, S`他(?=:|\d)`, ...COMMON, LABEL),
  unit: words(S`組数制限あり`, UNIT, ...COMMON, S`(?<=\()[A-Z](?=\))`),
  cell: words(S`(?:昼|夜|深夜)(?=フリー)`, ...COMMON),
};

// 語では決まらないが、読んでよいと決めた文（完全一致。日付は「#」に置き換えて比べる。どの日でも意味は同じ）。1 つの文が複数の文字に分かれているものは、
// 部品が近くに全部あるときだけ、その文字だけを読む。
// opens は、書かれた日のほかの開店の時刻（分）。表の時間帯の始まりがそれより早ければ、営業していない時間に金額を置くので読まない
const SENTENCES = [
  { parts: ['#~#の期間中', '、ZEROカラ・小中学生グループのお客様は', 'カレンダーと関係なく30分毎55円の料金が発生します', '尚', '、この間はドリンクバーオーダー制となりますので', '、ご了承ください'] },
  { parts: ['#-#', '30分税込110円です'] }, // ZEROカラと小中学生コースのマスにまたがる文
  { parts: ['日ごとに料金が違うため', '別途お問い合わせください'] }, // まふの金額のマス
  { parts: ['カラ(#', '以降)'] }, // ZEROカラの行の名前
  { parts: ['コース(19', '日以降)'] }, // 小中学生コースの行の名前
  { parts: ['(#・5以外', 'は翌5時まで)'] }, // ここから 3 つは深夜フリータイムの金額のマス
  { parts: ['(#・20・', '#は翌5時ま', 'で)'] },
  { parts: ['(#は翌5時ま', 'で)'] },
  { parts: ['深夜フリータイム翌2:59'] },
  { parts: ['最終受付16:59~20時終了'] },
  { parts: ['まふ', 'D料金は6', '時まで'] },
  { parts: ['※B料金', '#', '~110円'] },
  { parts: ['3時間保障', 'DB付'] },
  { parts: ['延長は'] }, // 3 時間パックの単位の欄
  { parts: ['※人数制限の可能性有'] },
  { parts: ['※組数制限の可能性有'] },
  { parts: ['※黒Cあり'] },
  { parts: ['非表示にする'] }, // 作った人の書き置き
  { parts: ['平日9時', 'オープン'], opens: 540 },
  { parts: ['土・日', '#~#', '#', '以外は9時オープ', 'ン'], opens: 540 },
  // 曜日と時刻のある文。どれもそのプランの列の中に書かれた、そのプランの始まり・終わり（30 分の行の時間帯は、その行の中に別に書いてある）
  { parts: ['(土)以外は翌0:00まで'] },
  { parts: ['金・土曜日', '翌5:00まで'] },
  { parts: ['日~木', '翌3:00まで'] },
  { parts: ['土曜は23時~'] },
  { parts: ['24時-29時'] },
  { parts: ['日曜(C)', '18時~'] },
  { parts: ['金・土', '23時~'] },
  { parts: ['まふA', '金土は23:00'] },
  { parts: ['まふ', '日曜はA'] },
];
const undated = (text) => text.replace(/[〜～]/g, '~').replace(/\d{1,2}月(?:\d{1,2}日)?|(?<![\d:])\d{1,2}\/\d{1,2}(?![\d:])|\d{1,2}日(?!間)/g, '#').replace(/。$/, '');
const NEAR = 24; // 1 つの文の部品どうしの高さの差

// 読んでよいと決めた文の文字（tokens の中の、部品が近くに全部そろったもの）
function sentenceTokens(tokens, firstStart) {
  const texts = tokens.map((token) => ({ token, text: undated(token.text) }));
  const found = new Set();
  for (const { parts, opens } of SENTENCES) {
    if (opens !== undefined && !(firstStart >= opens)) continue;
    for (const first of texts.filter((item) => item.text === parts[0])) {
      const group = [first];
      for (const part of parts.slice(1)) {
        const far = (item) => Math.min(...group.map((other) => Math.hypot((centerX(item.token) - centerX(other.token)) / 8, centerY(item.token) - centerY(other.token))));
        const next = texts.filter((item) => item.text === part && !group.includes(item) && group.some((other) => Math.abs(centerY(item.token) - centerY(other.token)) <= NEAR))
          .sort((a, b) => far(a) - far(b))[0];
        if (!next) break;
        group.push(next);
      }
      if (group.length === parts.length) for (const item of group) found.add(item.token);
    }
  }
  return found;
}

// 日付・期間・曜日の語（その日の話）と、時刻・開店・閉店の語。文が何行に折り返してあっても見つかるように、つないだ文で確かめる
const DATED = /\d{1,2}月|\d{1,2}日(?!間)|(?<![\d:])\d{1,2}\/\d{1,2}(?!:)/;
const DAYS = /年末年始|連休|祝|平日|週末|曜|土日|(?<![0-9全])[月火水木金土日](?=[はもの・~、)\d]|$)/;
const TIMED = /\d{1,2}(?::\d{2}|時(?!間))|翌|OPEN|CLOSE|\d{1,2}(?=まで|から)/;
const dayTalk = (text) => DATED.test(text) || DAYS.test(text);
const plainAmount = (token) => /^(?:\d{1,3}(?:,\d{3})+円?|\d+円|,\d{3}円?|\(\d[\d,]*円\))$/.test(token.text);
const bare = (text) => text.replace(/(?:\d{1,2}月)?\d{1,2}日(?!間)|(?<![\d:])\d{1,2}\/\d{1,2}(?!:)|\d{1,2}月/g, '#');
const timeTalk = (text) => TIMED.test(bare(text));
// 文字 1 つずつでも、続けて読んでも確かめる（続けると「18:00」「12/31は」が「18:0012/31は」になり、離すと「12/」「31は」が見つからない）
const says = (tokens, talk) => tokens.some((token) => talk(token.text)) || talk(linesOf(tokens).join('')) || talk(linesOf(tokens).join(' '));
// 名前・時間帯の欄の、曜日・期間の語があってよい形（欄の文字の全部がこの形のとき）
const CLOCKS = S`(?:翌?\d{1,2}[:;]\d{2}(?::00)?)`;
const WEEKDAY_HOURS = /\(平日\d{1,2}時(?:開店|閉店)\)|(?:開始|終了)時間曜日次第/; // 前は 30 分の行の名前と同じ形（partial.mjs）、後は始まり・終わりが決まらないプラン
const DAY_NAME = /^(?:土日|平日|週末)?(?:昼|夜|深夜)?(?:平日|週末)?(?:フリータイム|フリータイ|フリー|\d時間パック|\d時間P|まふ)$|^朝うた土日祝のみ$/;
const DAY_TIME = new RegExp(S`^(?:月~金${CLOCKS}土日${CLOCKS}|${CLOCKS})(?:${CLOCKS}|平日${CLOCKS}週末${CLOCKS}|${CLOCKS}\(平日\)${CLOCKS}\(土日祝\))?(?:\((?:週末|週末・年末年始|平日は|日・祝は)${CLOCKS}{1,2}\))?$`);

// 載せないプランの行の中の、読んでよいと決めていない文。無ければ null。rowOf は文字のある載せない行。left は表の注記として読む文字、
// read は見出し・営業時間として読んだ文字（どちらもここでは見ない）。行の端に掛かって、どの欄の文字としても読まれなかった文字もここで確かめる
export function planRowNote({ rows, skipped, tokens, rowOf, left, read, timeLeft, unitLeft, colLeft, colRight, firstStart }) {
  const aside = new Set([...left, ...read, ...sentenceTokens(tokens, firstStart)]);
  const regionOf = (token) => {
    const x = centerX(token);
    if (x < timeLeft) return 'name';
    if (x < unitLeft) return 'time';
    if (x < colLeft) return 'unit';
    return x <= colRight ? 'cell' : 'outside';
  };
  const isSlot = (row) => Boolean(row) && !skipped.includes(row);
  const cells = [];
  for (const row of rows.filter((item) => skipped.includes(item))) {
    const own = [...new Set([...row.used, ...row.others, ...tokens.filter((token) => rowOf(token) === row)])].filter((token) => !aside.has(token));
    const inside = (...regions) => own.filter((token) => regions.includes(regionOf(token)));
    // 列の外の文字は、どの列の話でもない
    if (inside('outside').length) return inside('outside')[0].text;
    for (const region of ['name', 'time', 'unit', 'cell']) {
      const lines = linesOf(inside(region));
      if (lines.join('').replace(KNOWN[region], '')) return lines.join(' ');
      // 名前・時間帯・単位の欄の日付と、決まった形でない曜日・期間の語は、その日の店の営業時間や料金の話かもしれない
      const text = lines.join('').replace(/[〜～]/g, '~').replace(WEEKDAY_HOURS, '');
      if (region !== 'cell' && (dayTalk(text) || says(inside(region).filter((token) => !WEEKDAY_HOURS.test(token.text)), dayTalk)) && !(region === 'name' && DAY_NAME.test(text)) && !(region === 'time' && DAY_TIME.test(text))) return lines.join(' ');
    }
    // 金額のマスの日付・曜日の文は「その日のそのプランの金額・実施」だけ。時刻のある文（「12/31は翌2時まで」）は、行の中のどこに分かれていても読まない
    const words = inside('unit', 'cell').filter((token) => !plainAmount(token));
    if (says(words, dayTalk) && says(words, timeTalk)) return linesOf(words).join(' ');
    cells.push(...words);
    // 日付・曜日と、金額か時刻のある文で、行の時刻の外（行と行の間）にあり、その隣が昼通常・夜通常の行のもの: どちらの行の話か決められない
    const ys = row.times.map(centerY);
    const at = rows.indexOf(row);
    const edge = inside('unit', 'cell').filter((token) => (isSlot(rows[at - 1]) && !(centerY(token) >= Math.min(...ys) - 3))
      || (isSlot(rows[at + 1]) && !(centerY(token) <= Math.max(...ys) + 3)));
    // 金額だけの文字は、日付・曜日の文字のすぐ下に続くとき（「年末年始は」「700円」）だけ、同じ文とみなす
    const loose = inside('unit', 'cell').filter((token) => (plainAmount(token) ? edge.some((day) => dayTalk(day.text) && centerY(token) > centerY(day) && centerY(token) <= centerY(day) + 12
      && day.left < token.right && day.right > token.left) : edge.includes(token)));
    if (says(loose, dayTalk) && (says(loose, timeTalk) || loose.some((token) => token.text.includes('円')))) return linesOf(loose).join(' ');
  }
  // 次の行にまたがって折り返した文（続きは 30 分の行の中にあってもよい）
  const around = tokens.filter((token) => !read.has(token) && regionOf(token) === 'cell' && !plainAmount(token) && !cells.includes(token)).concat(cells);
  for (const token of cells.filter((item) => dayTalk(item.text))) {
    const under = around.find((item) => rowOf(item) !== rowOf(token) && Math.abs(centerY(item) - centerY(token)) <= 12 && item.left < token.right && item.right > token.left && timeTalk(item.text));
    if (under) return `${token.text} ${under.text}`;
  }
  return null;
}

// 載せないプランだけの注記（「※土日祝は昼フリータイムではなく、3時間パックとなります」）の読んでよい語。文は ※ と「。」で分け、
// どの文にもプランの名前があり、この語だけでできていること。1 つの文の終わり（「…となります」「…未実施」）のあとに別の話が続く文、
// 日を料金の区分に当てる文（「12/31はD」）は読まない。readable はほかの読み方で読める文、plan は載せないプランの名前
const NOTE_WORDS = words(S`(?:昼|夜|深夜)(?=フリー|FT|まふ|\d時間パック)`, S`小中(?=料金)`, S`黒(?=[A-Z])`, S`(?:ご?利用|未実施|混雑)時`, S`時間を制限`, S`に限り|において`, OFFERED, S`ドリンクバー(?:コース|制)?`, S`室料(?=込み|\d+円を|0円|無料)`, S`混雑(?:状況|時)?`, S`(?:先着)?組数制限|組数|先着順|利用制限|制限|状況`, S`可能性|可能|延長可否|変更`, S`家族割|学割|保護者同伴|会員限定|適用`,
  S`お?客様|ご案内|ご利用|利用|直接|店舗毎|店舗|お問い合わせ|問い合わせ|その他|各時間帯|同様|運用|保証|保障|最大|二時間|関して|パターン|期間|表記|箇所`,
  S`無実施|実施|中止|頂戴|料金`, S`させて|いただく|いただき|頂く|頂き|いたします|致します|しております|おります|おりません|ござい|あり|ある|なり|なく|なし|まで|から|より|ではなく|ください|くださいませ|ませ|ます|です|する|して|場合|及び|および|による|により|よって|によって|と|が|に|も|を|や|さ|れ|し|「|」`,
  ...COMMON, LABEL);
const SENTENCE_END = /(?:です|ます|ません|ください|くださいませ)(?!$|ので|[)」]|ませ|\([^()\d]*\)$)|(?:未実施|未実地|無実施|実施無し?|実施なし|中止)(?=\d|[月火水木金土日祝]|平日|週末|年末|連休|[A-Z])/;
const DAY_TO_LABEL = /(?:\d日?|日|曜|末|始|祝|休)(?:は|も|が|[:~])?[A-Z](?:です|となります|になります)?$/;
// 「まふは学生証の提示が必要です」: 主語がプランの名前だけで、ほかの主語・句・日・数字の無い文は、知らない語があってもそのプランだけの話
const onePlan = (part, plan) => part.split('は').length === 2 && !/[、,\d]/.test(part) && !dayTalk(part) && plan.test(part.split('は')[0]) && !part.split('は')[0].replace(NOTE_WORDS, '');
// 1 つの文に、プランの話と店全体の話（「12/31は18時まで、夜フリータイムは未実施」「まふは未実施、年末年始は料金変更」）が並ぶもの。「、」で区切り、プランの名前の無い
// 句に日付・曜日と時刻か、料金・変更の話があれば、店全体の話かもしれないので読まない。ONE_PLAN はプランだけの話と決めた文（完全一致。日付は「#」）
const ONE_PLAN = new Set(['金・土のまふは23:00~翌5:00、#~#まで23:00~翌5:00']);
const sharedNote = (part, plan) => !ONE_PLAN.has(undated(part.trim())) && (/(?:^|は)料金[・、].*変更/.test(part)
  || part.split(/、|,(?!\d)/).some((clause) => !plan.test(clause) && ((dayTalk(clause) && timeTalk(clause)) || /料金|変更/.test(clause))));
export const planNote = (text, { readable, plan }) => text.split(/※|。/).filter(Boolean).every((part) => PLAN_NOTE_PARTS.has(part) || readable(`※${part}`) || readable(part)
  || (plan.test(part) && (!part.replace(NOTE_WORDS, '') || onePlan(part, plan)) && !SENTENCE_END.test(part) && !DAY_TO_LABEL.test(part) && !sharedNote(part, plan)));
// 同じ高さに並んだ文字を 1 つの文につなぐ。日付・曜日から始まり、プランの名前も続きの印（「、」「(」）も無い文字と、「…まで」のように言い切った日付・曜日の
// 文字の次は、別の文かもしれないので ※ で分けておく（planNote がどちらも確かめる）
export function noteText(tokens, plan) {
  const own = (token) => dayTalk(token.text) && !plan.test(token.text);
  return tokens.map((token, i) => {
    const before = tokens[i - 1];
    const starts = before && own(token) && !/^[、。,(~]/.test(token.text) && !/[、・,~(※「]$/.test(before.text);
    const ended = before && own(before) && /(?:まで|から|です|ます|円|[A-Z]|CLOSE|OPEN)$/.test(before.text) && !/^[、。,)]/.test(token.text);
    return starts || ended ? `※${token.text}` : token.text;
  }).join('');
}
// プランの名前の無い、前の文に続く断り（完全一致）
const PLAN_NOTE_PARTS = new Set(['(土日祝を除く)', 'コース変更は受けたまりかねます']);

// 表の題より下の文字のうち、どの読み方も見なかったもの。無ければ null
export const unreadToken = (tokens, ...seen) => tokens.find((token) => !seen.some((set) => set.has(token)))?.text ?? null;

// 見出しの行と同じ高さの、見出しでも題でもない文字（列の外・見出しの少し上）。無ければ null
export const headerNote = (onHeader, headerWords, titleLine) => onHeader.find((token) => !headerWords.has(token.text) && !titleLine.includes(token))?.text ?? null;

// ---- 暦 ----

// 暦のページの、題の前の文字。店名と「年末年始」だけを読む
export const beforeCalendar = (text) => (/^(?:年末年始)?$/.test(String(text).trim()) || isStoreName(String(text).trim()) ? null : String(text).trim());

// 題の前後の「諫早店」「【いわき駅前2号店】」。「12/31は18時閉店」「大晦日は早めに閉店」を店名として読まない
export function isStoreName(text) {
  const name = /^(?:([^\s\d※【】]{1,30})|【([^\s※【】]{1,30})】)$/.exec(text);
  const inner = name?.[1] ?? name?.[2] ?? '';
  return /[^閉開休入来当全各]店$/.test(inner) && !/\d(?!号店$)/.test(inner);
}

// 暦の週の中の、日付でない語のうち、見出し（A〜・通常・表の列の名前 names）か見出しの切れ端のほか。無ければ null。
// 見出しの数の合わない週は、読み方が別に「読めない日」にする。知らない語は、どの日の話か決まらないので店ごと読まない
const LABEL_WORD = /^(?:通常\d?|週末|平日|[日月火水木金土](?:曜日?)?|[A-Z]|\(?(?:昼[A-Z]?)?[・/]?(?:夜[A-Z]?)?\)?|:[A-Z]?|0円|休|。)$/;
export const calendarWord = (words, names) => words.find((word) => !LABEL_WORD.test(word) && !/^\d{1,2}\/\d{1,2}$/.test(word) && !names.includes(word)) ?? null;

// 料金表と同じページの暦で、どの日のマスにも入らず、暦の下の注記（読み方が別に確かめる）でもない文字。無ければ null。
// used は日付・見出しとして読んだ文字、limit は注記の始まりの高さ、patternTitle は下の表の題
export function calendarStray(tokens, { used, limit, patternTitle }) {
  const plain = /^(?:特別料金表カレンダー|会員|複数名料金|2名以上料金|1名料金|[日月火水木金土]|\d{1,2}\/\d{1,2}|。)$/;
  return tokens.find((token) => !used.has(token) && !plain.test(token.text)
    && (!patternTitle || centerY(token) <= centerY(patternTitle) - 8)
    && !(token.top >= limit - 1 && (!patternTitle || token.bottom <= patternTitle.top)))?.text ?? null;
}
