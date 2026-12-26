// ビッグエコーの実データの全店で、記録の日付を進めて読み直す試験（取った日）。全店の変換を何度もするので、
// 1 ファイルの時間の上限（push_data.sh の --test-timeout）に収まるように v3_bigecho.test.mjs から分けた（2026-12-25）。
// 元データの無い写し（公開の関門・GitHub の検査）では飛ばす。同じ確かめの見本の試験（行の全部を比べる）は v3_bigecho.test.mjs にある
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as V from '../scripts/v3/bigecho.mjs';
import { TODAY, unexplainedShifts } from './fixtures/v3/bigecho/shift_checks.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('実データ: ビッグエコーの全店で checked_at だけを 1・3・7 日進めても、取った日が期間に入った・出た店のほかは金額の見え方が同じ', { skip: !existsSync(join(ROOT, 'source', 'chain_prices.json')) }, () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'source', 'chain_prices.json'), 'utf8'));
  const precedence = V.commonPrecedence('bigecho', { today: TODAY });
  for (const days of [1, 3, 7]) assert.deepEqual(unexplainedShifts(source.shops, days, { today: TODAY, precedence }, { pricesOnly: true }), [], `+${days}日`);
});
