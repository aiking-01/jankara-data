#!/usr/bin/env node
// chains.json（店の一覧）から v3 の chains の行を作り、build/v3/chains.jsonl に書く（schema/v3/SPEC.md 7 章）。
//
// - v2 の chains の店の記録と同じ欄・同じ値を写す（chains.schema.json にある欄だけ）。ほかの欄は写さない。
// - 緯度・経度は丸めずに写す。publish_v3 が v2 の publish.py と同じ round で小数 5 桁にする。
// - ジャンカラの店は入れない（ジャンカラの行が持つ）。
// - 欄の形が違う店は入れずに ::warning:: で知らせる。入れられない店が 1 割を超えたら書かない（元データか読み方の異常。
//   公開は前回の chains を残す）。
//
// 使い方: node scripts/v3/chains.mjs [入力の chains.json] [出力の chains.jsonl]

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { schemaErrors, writeLines } from './lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIELDS = Object.freeze(['id', 'chain', 'name', 'prefecture', 'address', 'hours', 'lat', 'lng', 'url',
  'reserve', 'modified']);
export const MAX_SKIPPED_RATIO = 0.1;

// chains.json の文書 → {rows, skipped}。skipped は入れなかった店 [{id, errors}]
export function chainRows(doc) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.shops)) {
    throw new Error('chains.json: shops が配列ではありません');
  }
  const rows = [];
  const skipped = [];
  for (const shop of doc.shops) {
    if (shop && typeof shop === 'object' && (shop.chain === 'ジャンカラ' || typeof shop.id === 'number')) continue;
    const row = {};
    for (const key of FIELDS) if (shop && typeof shop === 'object' && Object.hasOwn(shop, key)) row[key] = shop[key];
    const errors = schemaErrors('chains', row);
    if (errors.length) skipped.push({ id: shop?.id, errors });
    else rows.push(row);
  }
  return { rows, skipped };
}

export function writeChains(input, output) {
  const doc = JSON.parse(readFileSync(input, 'utf8'));
  const { rows, skipped } = chainRows(doc);
  const total = rows.length + skipped.length;
  if (skipped.length) {
    const shown = skipped.slice(0, 10).map((item) => `${JSON.stringify(item.id)}（${item.errors[0]}）`).join('、');
    console.log(`::warning::chains: 欄の形が違う ${skipped.length} 店を v3 の一覧に入れません: ${shown}`);
  }
  if (total && skipped.length > total * MAX_SKIPPED_RATIO) {
    throw new Error(`chains: 入れられない店が多すぎます（${skipped.length} / ${total} 店）。書きません`);
  }
  return writeLines(output, 'chains', rows);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = process.argv[2] ?? join(ROOT, 'chains.json');
  const output = process.argv[3] ?? join(ROOT, 'build', 'v3', 'chains.jsonl');
  const { count, bytes } = writeChains(input, output);
  console.log(`chains: ${count} 店 ${bytes.toLocaleString()} バイト → ${output}`);
}
