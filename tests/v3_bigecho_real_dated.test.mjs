// ビッグエコーの実データの全店で、記録の日付を進めて読み直す試験（日付つきの表）。全店の変換を何度もするので、
// 1 ファイルの時間の上限（push_data.sh の --test-timeout）に収まるように v3_bigecho.test.mjs から分けた（2026-12-25）。
// 元データの無い写し（公開の関門・GitHub の検査）では飛ばす。同じ確かめの見本の試験は v3_bigecho.test.mjs にある
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { datedShiftProblems, keepDatedSince, staleShiftProblems } from './fixtures/v3/bigecho/shift_checks.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PATH = join(ROOT, 'source', 'chain_prices.json');
// 3 つの試験で同じ店の物を使う（元の記録の変換を 1 回で済ませる）
const bigecho = existsSync(PATH) ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(PATH, 'utf8')).shops).filter(([id]) => id.startsWith('be-'))) : {};

test('実データ: checked_at を 1・3・7・30・200 日進めても、日付つきの表は別の年・別の日に当たらず、期間の中で通常の金額を出さない', { skip: !existsSync(PATH) }, () => {
  assert.deepEqual(datedShiftProblems(bigecho, [1, 3, 7, 30, 200]), []);
});

test('実データ: content_at が同じまま checked_at だけ 200・370 日進んでも、日付つきの表は翌年の日に当たらない', { skip: !existsSync(PATH) }, (t) => {
  const { shops, problems } = staleShiftProblems(bigecho, [200, 370]);
  t.diagnostic(`日付つきの表を読む店 ${shops}`);   // 年末年始の表が下りると減る。効いていることは上の見本の試験が確かめる
  assert.deepEqual(problems, []);
});

test('実データ: ほかの表が変わって content_at が進んでも、dated_since のある日付つきの表は翌年の日に当たらない', { skip: !existsSync(PATH) }, (t) => {
  const { shops, problems } = staleShiftProblems(bigecho, [200, 330, 370], keepDatedSince);
  t.diagnostic(`日付つきの表を読む店 ${shops}`);   // 年末年始の表が下りると減る。効いていることは上の見本の試験が確かめる
  assert.deepEqual(problems, []);
});
