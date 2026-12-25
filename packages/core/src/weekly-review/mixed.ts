import { z } from 'zod';
import { MIXED_MEMOS_MAX, mixedMemoSchema, readMixedMemos } from '../memo-split-actions.js';
import { DIGEST_ROWS, defineStage, more, type DigestContext } from './shared.js';
import { listText } from '../markdown-text.js';

/** 1の続き. 複数の話が混ざっているかもしれないメモ（2つ以上のプロジェクトに結び付いたもの）。1件もなければ欄ごと省く。 */
export const mixedStage = defineStage({
  fields: { mixed_total: z.number().int().positive().optional(), mixed: z.array(mixedMemoSchema).max(MIXED_MEMOS_MAX).optional() },
  async collect({ config, vault, effective, safe }) {
    const list = await safe(() => readMixedMemos(config, vault, effective), undefined);
    return { finish: () => list?.total ? { mixed_total: list.total, mixed: list.memos } : {} };
  },
});

export function mixedDigest(list: { mixed_total?: number | undefined; mixed?: z.infer<typeof mixedMemoSchema>[] | undefined }, _d: DigestContext): string[] {
  if (!list.mixed_total || !list.mixed) return [];
  return [`   - 複数の話が混ざっているかもしれないメモ: ${list.mixed_total}件（アプリの記録の画面の「話ごとに分ける」か\`ctx memo split\`で分けられます。そのままでよければ「このままでいい」）`,
    ...list.mixed.slice(0, DIGEST_ROWS).map(m => `     - [${m.input_id}](${m.path}) ${listText(m.text)}`), ...more(Math.min(DIGEST_ROWS, list.mixed.length), list.mixed_total).map(l => `  ${l}`)];
}
