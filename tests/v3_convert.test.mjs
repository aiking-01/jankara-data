// scripts/v3/convert_v3.mjs（v3 の変換の入口）の試験。変換は小さな偽の変換で差し替え、一時ディレクトリに書く。
// 実行: node --test tests/v3_convert.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONVERTERS, REQUIRED, annotation, convertV3, exitCode } from '../scripts/v3/convert_v3.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TODAY = '2026-11-30';

// 偽の変換: argv = [mode, name, today]。cwd（root）/build/v3/<name>.jsonl に書く
const FAKE = `
import { mkdirSync, writeFileSync } from 'node:fs';
const [mode, name, today] = process.argv.slice(2);
const out = 'build/v3/' + name + '.jsonl';
mkdirSync('build/v3', { recursive: true });
const header = (n) => JSON.stringify({ format: 3, id_type: 'str', kind: 'prices', name: n, schema: 1 });
if (mode === 'ok') {
  writeFileSync(out, header(name) + '\\n' + JSON.stringify({ id: 'a', status: 'unknown', reason: 'not_collected', detail: today }) + '\\n');
  console.log(name + ' ok ' + process.env.CONVERT_TODAY);
} else if (mode === 'throw') {
  writeFileSync(out + '.tmp', 'partial');
  throw new Error('boom ' + name);
} else if (mode === 'wrong') {
  writeFileSync(out, header('other') + '\\n');
} else if (mode === 'empty') {
  // 何も書かずに 0 で終わる
} else if (mode === 'hang') {
  setTimeout(() => {}, 60000);
}
`;

function setup(modes) {
  const root = mkdtempSync(join(tmpdir(), 'convert_v3_'));
  const script = join(root, 'fake.mjs');
  writeFileSync(script, FAKE, 'utf8');
  const converters = Object.entries(modes).map(([name, mode]) => ({ name, script, args: (today) => [mode, name, today] }));
  return { root, converters, build: join(root, 'build', 'v3') };
}

function run(modes, options = {}) {
  const fx = setup(modes);
  const logs = [];
  const status = convertV3({ root: fx.root, today: TODAY, converters: fx.converters, log: (line) => logs.push(line), ...options.extra });
  return { ...fx, status, logs: logs.join('\n') };
}

test('全部の変換が通れば、全部の名前を作り、today を渡す', () => {
  const { status, build, logs, root } = run({ common: 'ok', chains: 'ok', jankara: 'ok', bigecho: 'ok' });
  try {
    assert.equal(status.ok, true);
    assert.deepEqual(Object.keys(status.built), ['common', 'chains', 'jankara', 'bigecho']);
    assert.deepEqual(status.failed, {});
    for (const name of ['common', 'chains', 'jankara', 'bigecho']) assert.ok(existsSync(join(build, `${name}.jsonl`)));
    assert.equal(status.built.bigecho.count, 1);
    assert.match(readFileSync(join(build, 'bigecho.jsonl'), 'utf8'), /2026-11-30/);
    assert.match(logs, /bigecho ok 2026-11-30/); // CONVERT_TODAY も同じ日
    const saved = JSON.parse(readFileSync(join(build, 'convert.json'), 'utf8'));
    assert.equal(saved.ok, true);
    assert.equal(saved.today, TODAY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('1 つの変換が例外を出しても、その名前だけ外してほかを作る（::warning::）', () => {
  const { status, build, logs, root } = run({ common: 'ok', chains: 'ok', jankara: 'ok', bigecho: 'throw', maneki: 'ok' });
  try {
    assert.equal(status.ok, true);
    assert.deepEqual(Object.keys(status.built), ['common', 'chains', 'jankara', 'maneki']);
    assert.match(status.failed.bigecho, /boom bigecho/);
    assert.ok(!existsSync(join(build, 'bigecho.jsonl')));
    assert.ok(!existsSync(join(build, 'bigecho.jsonl.tmp')), '書きかけも残さない');
    assert.ok(existsSync(join(build, 'maneki.jsonl')), '後の変換も動く');
    assert.match(logs, /^::warning::v3 bigecho: .*前回の項目を残します/m); // IINTENT-03: 端末から消さない
    assert.doesNotMatch(logs, /端末から消えます/);
    assert.match(JSON.parse(readFileSync(join(build, 'convert.json'), 'utf8')).failed.bigecho, /boom bigecho/);
    assert.doesNotMatch(logs, /::error::/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('必須の名前を作れなければ ok は false（::error::）', () => {
  for (const name of REQUIRED) {
    const modes = { common: 'ok', chains: 'ok', jankara: 'ok', kan: 'ok' };
    modes[name] = 'throw';
    const { status, logs, root } = run(modes);
    try {
      assert.equal(status.ok, false, name);
      assert.ok(status.built.kan, 'ほかは作る');
      assert.match(logs, new RegExp(`^::error::v3 ${name}: `, 'm'));
      // PIPE2-03・P2: 必須の名前でも、前回の項目があれば publish_v3 が残す（v3 全体は止めない。前回が無ければ公開しない）
      assert.match(logs, new RegExp(`^::error::v3 ${name}: .*前回の項目があれば残し`, 'm'));
      assert.equal(exitCode(status), 2, '検査と publish_v3 に進む');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('本体を書かずに 0 で終わる変換・別の名前の見出しを書く変換も外す', () => {
  const { status, build, root } = run({ common: 'ok', chains: 'ok', jankara: 'ok', kan: 'empty', maneki: 'wrong' });
  try {
    assert.equal(status.ok, true);
    assert.match(status.failed.kan, /書いていません/);
    assert.match(status.failed.maneki, /見出しではありません/);
    assert.ok(!existsSync(join(build, 'maneki.jsonl')), '見出しの違う本体は消す（publish_v3 に配らせない）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('時間切れの変換も外す', () => {
  // 時間の上限を短くするのは止まる変換だけ（全部を短くすると、負荷の高い機械でほかの変換まで時間切れになる）
  const fx = setup({ common: 'ok', chains: 'ok', jankara: 'ok', joyjoy: 'hang', bigecho: 'ok' });
  const converters = fx.converters.map((item) => (item.name === 'joyjoy' ? { ...item, timeoutMs: 1500 } : item));
  try {
    const status = convertV3({ root: fx.root, today: TODAY, converters, log: () => {} });
    assert.equal(status.ok, true);
    assert.deepEqual(Object.keys(status.failed), ['joyjoy']);
    assert.match(status.failed.joyjoy, /時間切れ/);
    assert.ok(status.built.bigecho, '時間切れの後の変換も動く');
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('前の回の本体（*.jsonl）と書きかけ（*.tmp）を始めに消す。ほかのファイルは残す', () => {
  const fx = setup({ common: 'ok', chains: 'ok', jankara: 'ok', bigecho: 'throw' });
  try {
    mkdirSync(fx.build, { recursive: true });
    writeFileSync(join(fx.build, 'bigecho.jsonl'), 'old\n');
    writeFileSync(join(fx.build, 'gone.jsonl'), 'old\n');
    writeFileSync(join(fx.build, 'x.jsonl.tmp'), 'old\n');
    writeFileSync(join(fx.build, 'keep.txt'), 'note\n');
    writeFileSync(join(fx.build, 'hold.json'), '{"bigecho":"old"}\n'); // 前の回の validate の記録を今回に持ち越さない
    const status = convertV3({ root: fx.root, today: TODAY, converters: fx.converters, log: () => {} });
    assert.equal(status.ok, true);
    const left = readdirSync(fx.build).sort();
    assert.deepEqual(left, ['chains.jsonl', 'common.jsonl', 'convert.json', 'jankara.jsonl', 'keep.txt']);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('today は実在する YYYY-MM-DD だけ', () => {
  const fx = setup({ common: 'ok' });
  try {
    for (const today of ['2026-02-30', '20261130', '']) {
      assert.throws(() => convertV3({ root: fx.root, today, converters: fx.converters, log: () => {} }), RangeError);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('終了コード: 全部作れたら 0、一部（必須を含む）を外したら 2、入口の誤りだけ 1', () => {
  assert.equal(exitCode({ ok: true, built: { common: {} }, failed: {} }), 0);
  assert.equal(exitCode({ ok: true, built: {}, failed: { kan: 'x' } }), 2);
  // P2: 必須の名前の失敗も、残すか止めるかは前回の公開を知る検査と publish_v3 が決める
  assert.equal(exitCode({ ok: false, built: {}, failed: { jankara: 'x' } }), 2);
  assert.equal(exitCode({ ok: false, built: {}, failed: {} }), 1);
});

test('注記は 1 行（% と改行を書き換える）', () => {
  assert.equal(annotation('warning', 'a%b\nc\rd'), '::warning::v3 a%25b%0Ac%0Dd');
});

test('scripts/v3 の変換は全部、入口に登録してある', () => {
  const scripts = readdirSync(join(ROOT, 'scripts', 'v3'))
    .filter((file) => file.endsWith('.mjs') && !['lib.mjs', 'convert_v3.mjs'].includes(file)).sort();
  assert.deepEqual(CONVERTERS.map((item) => basename(item.script)).sort(), scripts);
  assert.deepEqual(CONVERTERS.slice(0, 3).map((item) => item.name), ['common', 'chains', 'jankara']);
  for (const item of CONVERTERS) assert.match(item.name, /^[a-z0-9_]{1,32}$/);
});

test('知らない引数ではコマンドが何もせずに 1 で終わる', () => {
  const proc = spawnSync(process.execPath, [join(ROOT, 'scripts', 'v3', 'convert_v3.mjs'), '--bogus'], { encoding: 'utf8' });
  assert.equal(proc.status, 1);
  assert.match(proc.stdout, /::error::v3 変換の入口で誤り: 知らない引数です/);
});
