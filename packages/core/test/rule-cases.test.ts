import { expect, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import * as core from '../src/index.js';
// @ts-expect-error 型のないスクリプト（scripts/export-rule-cases.mjs）を読む。
import { ruleCasesText, RULE_CASES_PATH } from '../../../scripts/export-rule-cases.mjs';

test('アプリと突き合わせる規則の試験データが、今の本体の答えと同じ（規則を変えたら書き直す）', async () => {
  const committed = await readFile(RULE_CASES_PATH, 'utf8');
  // 違っていたら `npm run build && node scripts/export-rule-cases.mjs` で書き直し、差分がアプリの規則の変更を要するか確かめる。
  expect(committed).toBe((ruleCasesText as (c: unknown) => string)(core));
  const parsed = JSON.parse(committed) as { rules: Record<string, string>; cases: { rule: string }[] };
  expect(new Set(parsed.cases.map(c => c.rule))).toEqual(new Set(Object.keys(parsed.rules)));
});
