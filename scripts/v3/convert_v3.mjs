#!/usr/bin/env node
// v3 の変換の入口。build/v3/ の全ファイル（common・chains・各チェーン）を作る（schema/v3/SPEC.md 1 章、06 §4 の D4）。
//
// 使い方: node scripts/v3/convert_v3.mjs [--today YYYY-MM-DD]
//   today は日本時間の今日（省略時は CONVERT_TODAY、無ければ現在）。すべての変換に同じ日を渡す。
//
// 決まり:
// - 始めに build/v3/*.jsonl（と書きかけの *.tmp、前の回の validate の記録 hold.json）を消す。publish_v3 は build/v3/*.jsonl
//   を全部配るので、前の回の本体が今回作ったもののように配られないようにする。
// - 変換は 1 つずつ別の node で動かす。1 つが例外で止まっても（終了コードが 0 でない・時間切れ・本体が無い・見出しが違う）、
//   その名前だけ外してほかを作る（::warning::。必須の名前は ::error::）。外した名前は convert.json の failed に書き、
//   publish_v3 がその名前だけ前回の項目を残す（一時的な失敗で端末から消さない）。前回の項目が無ければ、任意の名前は載せず、
//   必須の common・chains・jankara は v3 を公開しない（validate_data.py --stage v3 と publish_v3 が前回の公開を見て決める。
//   SPEC 2.4 の P2）。端末から消えるのは、下の CONVERTERS から外した名前だけ（意図して配信をやめた名前。P3）。
// - 終了コード: 0 は全部作れた。2 は一部の名前（必須を含む）を外した（検査と publish_v3 に進む。push_data.sh が
//   v3=partial で知らせ、必須の名前に前回が無ければ検査が止める）。1 は入口の誤り（引数・日付）で何も作っていない。
// - 結果を build/v3/convert.json に書く（publish_v3 は *.jsonl しか読まない）。
// 変換は通信しない。v2（scripts/web/*.js・convert.mjs・build/*.json・dist/）には触れない。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..', '..');
export const REQUIRED = Object.freeze(['common', 'chains', 'jankara']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 1 本の変換の時間の上限。ふつうは数秒で終わる。v3 の段全体にも push_data.sh が時間の上限を付ける
const TIMEOUT_MS = 5 * 60 * 1000;
// 前の回の validate_data.py --stage v3 --repair が書いた、前回の項目を残す名前（今回の検査が書き直す）
const HOLD_FILE = 'hold.json';

// 作る名前と変換。args は変換に渡す引数（today を受け取らない変換には渡さない）
const withToday = (today) => ['--today', today];
export const CONVERTERS = Object.freeze([
  { name: 'common', script: join(HERE, 'common.mjs'), args: withToday },
  { name: 'chains', script: join(HERE, 'chains.mjs'), args: () => [] },
  { name: 'jankara', script: join(HERE, 'jankara.mjs'), args: withToday },
  { name: 'bigecho', script: join(HERE, 'bigecho.mjs'), args: withToday },
  { name: 'maneki', script: join(HERE, 'maneki.mjs'), args: withToday },
  { name: 'kan', script: join(HERE, 'kan.mjs'), args: withToday },
  { name: 'cotedazur', script: join(HERE, 'cotedazur.mjs'), args: withToday },
  { name: 'megabig', script: join(HERE, 'megabig.mjs'), args: withToday },
  { name: 'joyjoy', script: join(HERE, 'joyjoy.mjs'), args: () => [] },
  { name: 'joysound', script: join(HERE, 'joysound.mjs'), args: withToday },
  { name: 'utahiro', script: join(HERE, 'utahiro.mjs'), args: withToday },
].map(Object.freeze));

export function todayJst(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function isRealDate(text) {
  if (!DATE_RE.test(text ?? '')) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

// GitHub Actions の注記は 1 行。% と改行を書き換える
export function annotation(level, message) {
  const text = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::${level}::v3 ${text}`;
}

function tail(text, limit = 1500) {
  const value = String(text ?? '').trim();
  return value.length > limit ? `…${value.slice(-limit)}` : value;
}

// 本体の 1 行目が、その名前の見出しか（変換が別の名前で書いた・空のファイルを配らない）
function headerProblem(path, name) {
  let first;
  try {
    const text = readFileSync(path, 'utf8');
    first = text.slice(0, text.indexOf('\n') >= 0 ? text.indexOf('\n') : text.length);
  } catch (error) {
    return `本体を読めません（${error.message}）`;
  }
  let header;
  try {
    header = JSON.parse(first);
  } catch {
    return '1 行目が JSON ではありません';
  }
  if (header?.format !== 3 || header?.name !== name) return `1 行目が ${name} の見出しではありません`;
  return null;
}

function cleanBuild(outDir) {
  mkdirSync(outDir, { recursive: true });
  const removed = [];
  for (const file of readdirSync(outDir)) {
    if (file.endsWith('.jsonl') || file.endsWith('.tmp') || file === HOLD_FILE) {
      rmSync(join(outDir, file), { force: true });
      removed.push(file);
    }
  }
  return removed;
}

/**
 * build/v3 を作り直す。{ok, today, built, failed} を返す。ok は必須の名前がそろったとき true。
 * converters・root・node・log は試験で差し替える。変換が timeoutMs を持てば、その変換だけの時間の上限にする。
 */
export function convertV3({ root = ROOT, today = todayJst(), converters = CONVERTERS, node = process.execPath,
  log = console.log, timeoutMs = TIMEOUT_MS, env = process.env } = {}) {
  if (!isRealDate(today)) throw new RangeError(`today は YYYY-MM-DD です: ${today}`);
  const outDir = join(root, 'build', 'v3');
  cleanBuild(outDir);
  const built = {};
  const failed = {};
  for (const converter of converters) {
    const { name } = converter;
    const out = join(outDir, `${name}.jsonl`);
    const started = Date.now();
    const proc = spawnSync(node, [converter.script, ...converter.args(today)], {
      cwd: root, encoding: 'utf8', timeout: converter.timeoutMs ?? timeoutMs, maxBuffer: 64 << 20,
      env: { ...env, CONVERT_TODAY: today },
    });
    const output = `${proc.stdout ?? ''}`.trimEnd();
    if (output) log(output);
    let problem = null;
    if (proc.error) problem = `変換を動かせません（${proc.error.code === 'ETIMEDOUT' ? '時間切れ' : proc.error.message}）`;
    else if (proc.status !== 0) problem = `変換が終了コード ${proc.status ?? proc.signal} で止まりました: ${tail(proc.stderr)}`;
    else if (!existsSync(out)) problem = `変換が ${name}.jsonl を書いていません`;
    else problem = headerProblem(out, name);
    if (problem) {
      rmSync(out, { force: true });
      rmSync(`${out}.tmp`, { force: true });
      failed[name] = problem;
      const required = REQUIRED.includes(name);
      log(annotation(required ? 'error' : 'warning',
        `${name}: ${problem}。今回は ${name} を作りません（${required
          ? '必須の名前です。前回の項目があれば残し、ほかの名前は公開します。前回が無ければ v3 は公開しません'
          : 'publish_v3 が前回の項目を残します（前回が無ければ載せません）'}）`));
    } else {
      const lines = readFileSync(out, 'utf8').split('\n').filter(Boolean).length - 1;
      built[name] = { count: lines, ms: Date.now() - started };
      if (proc.stderr?.trim()) log(tail(proc.stderr));
    }
  }
  const missing = REQUIRED.filter((name) => !(name in built));
  const status = { today, built, failed, ok: missing.length === 0 };
  const statusPath = join(outDir, 'convert.json');
  writeFileSync(`${statusPath}.part`, `${JSON.stringify(status, null, 1)}\n`, 'utf8');
  renameSync(`${statusPath}.part`, statusPath);
  log(`v3 変換: ${Object.keys(built).length} 本を作りました（${Object.keys(built).join(', ') || 'なし'}）`
    + (Object.keys(failed).length ? `。外した名前: ${Object.keys(failed).join(', ')}` : ''));
  return status;
}

// コマンドの終了コード（上の決まり）。必須の名前を外したときも 2（残すか止めるかは前回の公開を知る検査と publish_v3 が決める）
export function exitCode(status) {
  if (Object.keys(status.failed ?? {}).length) return 2;
  return status.ok ? 0 : 1;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--today' && argv[i + 1] !== undefined) {
      options.today = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`知らない引数です: ${argv[i]}（使い方: node scripts/v3/convert_v3.mjs [--today YYYY-MM-DD]）`);
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const today = args.today ?? (isRealDate(process.env.CONVERT_TODAY) ? process.env.CONVERT_TODAY : todayJst());
    process.exitCode = exitCode(convertV3({ today }));
  } catch (error) {
    console.log(annotation('error', `変換の入口で誤り: ${error.message}`));
    process.exitCode = 1;
  }
}
