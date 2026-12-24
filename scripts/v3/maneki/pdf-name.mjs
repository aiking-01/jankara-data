// まねきねこの料金の PDF の名前から、日付の無い表を「期限なしの通常の料金」として使ってよいかを決める（2026-12-24）。
//
// 表にもお知らせにも日付が無くても、PDF の名前だけに「2026年末年始料金」とある店がある（飯塚店・桜並木店。11 月末の木屋町通り店・
// 12 月上旬の西鉄大橋東口店も同じ形）。中身は通常の料金表と同じひな形で、文字からは年末年始の料金だと分からない。
// そのまま読むと、年末年始の金額が通常の日にも出る。適用日は名前からも決まらないので、店ごと不明にする。
//
// 見るのは、期限の無い表（schedule の base が番号）を使う行だけ。日付つきの表・カレンダーの店は、公式の日付で使う日が決まっている
// （base は "?"）ので、名前に「特別料金表カレンダー」とあっても変えない。

// 決まった時期だけの料金だと言う名前。店名に出る字（春日・秋田・末広町・日南）は、時期の言い方になっているときだけ当てる
const LIMITED = [
  /(?:年|月|週|期)末/, /年(?:始|越|明)|新年|正月|元[旦日]|大晦日|三が日/, /特(?:別|定|日|割)/, /期(?:間|限)|限定|臨時|当面|時期/,
  /(?:春|夏|秋|冬|四)[休季期]|シーズン|季節/, /盆|連休|休日|休み|祝|G\.?W|ゴールデン|シルバーウィーク|繁忙|閑散|ピーク/i,
  /クリスマス|X'?mas|ハロウィン|バレンタイン|忘年|歓送|歓迎|送別|成人の?日|イベント|キャンペーン|フェア|セール/i,
  /カレンダー|パターン/,
  /まで/, /[日\d)]~\d/, /(?:日|\d[./]\d{1,2})[-−–—]\d{1,2}[月./]/, // 終わりのある期間（「12月18日~1月11日」「12.28-1.4」）
  /(?<!\d)\d{1,2}月(?!\d{1,2}日)/, // 月だけ（「WEB料金表12月」）。その月の料金かもしれない。「10月1日変更」「9月24日~」は始まりの日
  /(?<!\d)12月/, // 12 月の日から始まる表は、これまで全部が年末年始の特別料金の表
];

// PDF の名前（URL の最後の部分）。読めなければ null
export function pdfName(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    return decodeURIComponent(url.split(/[?#]/)[0].split('/').pop()).normalize('NFKC').replace(/[〜∼]/g, '~').trim() || null;
  } catch {
    return null; // % の並びが壊れている
  }
}

// 名前の中の、時期を限る言い方。無ければ null
export const limitedName = (name) => LIMITED.map((pattern) => pattern.exec(name)?.[0]).find(Boolean) ?? null;

// 期限の無い表を使う行（base が番号）の PDF の名前が時期を限っていれば、その説明。使ってよければ null。名前が読めなければ使わない。
// url の欄が無い記録（試験の小さな見本）は名前を見ない。取得（update_maneki_prices.py）は PDF を読んだ店に必ず書く
export function limitedByName(row, url) {
  if (url === undefined) return null;
  if (row.status !== 'priced' || !Object.values(row.schedule).some((part) => Number.isInteger(part?.base))) return null;
  const name = pdfName(url);
  if (name === null) return 'pdf-name (読めない)';
  const word = limitedName(name.replace(/\s+/g, ''));
  return word ? `pdf-name ${word} (${name.slice(0, 120)})` : null;
}
