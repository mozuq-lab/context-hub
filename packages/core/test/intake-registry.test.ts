import { expect, test } from 'vitest';
import { readdir } from 'node:fs/promises';
import { defaultConfig } from '../src/config.js';
import { intakeFeatures, intakeOperationNames, intakeOperations } from '../src/intake.js';

const operationsDir = new URL('../src/intake/operations/', import.meta.url);

test('operations/の各ファイルが書き出す依頼の定義は、すべて登録表に載っている', async () => {
  const registered = new Set<unknown>(intakeOperations), found: string[] = [];
  for (const name of (await readdir(operationsDir)).filter(n => n.endsWith('.ts') && n !== 'index.ts').sort()) {
    const module = await import(new URL(name, operationsDir).href) as Record<string, unknown>;
    for (const [exported, value] of Object.entries(module)) {
      if (typeof value !== 'object' || value === null || !('operation' in value) || !('run' in value)) continue;
      expect(registered.has(value), `${name}の${exported}（${String(value.operation)}）が登録表にありません`).toBe(true);
      found.push(String(value.operation));
    }
  }
  expect(found.sort()).toEqual([...intakeOperationNames].sort());
});

test('操作名は重ならず、端末向けの機能一覧は登録表の順で載せる', () => {
  expect(new Set(intakeOperationNames).size).toBe(intakeOperations.length);
  // intake-features.jsonは端末が読む形式のため、並びと値を固定する（新しい種類は登録表の末尾に足す）。
  expect(JSON.stringify(intakeFeatures(defaultConfig('/vault', '/state')), null, 2)).toMatchSnapshot();
});
