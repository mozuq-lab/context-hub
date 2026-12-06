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

test('理由を付けて断る新しい例外は、どの原因も受付の失敗の記録の形に合い、記録の文をそのまま示す', async () => {
  const { refusalReason, failureCode, intakeErrorSchema, intakeErrorMessage } = await import('../src/intake/refusals.js');
  const { ProposalDecisionError, proposalRefusalCauses } = await import('../src/project-proposals.js');
  const { GitDraftError, gitDraftRefusalCauses } = await import('../src/git-drafts.js');
  const { ProjectChangeError } = await import('../src/projects.js');
  const { ItemUnchangedError } = await import('../src/item-resolutions.js');
  const errors = [
    ...proposalRefusalCauses.map(c => new ProposalDecisionError(c, `案の判断: ${c}`)),
    ...gitDraftRefusalCauses.map(c => new GitDraftError(c, `下書き: ${c}`)),
    ...(['changed', 'unchanged'] as const).map(c => new ProjectChangeError(c, `定義: ${c}`)),
    new ItemUnchangedError('この項目に外す日付はありません'),
  ];
  for (const error of errors) {
    const reason = refusalReason(error);
    expect(reason, error.message).toBeDefined();
    // 記録は端末が厳密に読む。理由の形が合わないと、記録そのものが読めずに「失敗と競合」に出る。
    const record = intakeErrorSchema.parse({ schema_version: 1, path: 'Input/REQ-x.md', file_hash: 'a'.repeat(64), status: 'error', code: failureCode(error, false), updated_at: '2026-12-05T10:00:00+09:00', reason });
    expect(intakeErrorMessage(record)).toBe(error.message);
  }
  // 理由のない失敗は、次の回でやり直す。
  expect(refusalReason(new Error('一時的な失敗'))).toBeUndefined();
});
