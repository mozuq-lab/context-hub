import { z } from 'zod';
import { decidedText, elapsedLabel, readDueDecisionChecks } from '../item-decision-checks.js';
import { scheduleDateSchema } from '../item-schedules.js';
import { clipText, listText } from '../markdown-text.js';
import { ROWS_MAX, defineStage, nestedRows, place, type DigestContext } from './shared.js';

/**
 * 答え合わせの日が来た決めごと。scopeは今の置き場（統合先）、resolution_idは答え合わせの日を付けた解決の記録、textは解決した項目の本文、
 * chosenは選んだ選択肢の名前か本人が書いた決めたこと、resolved_onは解決した日、check_onは答え合わせの日、postponedは前回「まだ分からない」と延ばしたもの。
 */
const decisionCheckRowSchema = z.object({ scope: z.string(), item_key: z.string().regex(/^[a-f0-9]{64}$/), resolution_id: z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/), text: z.string(), chosen: z.string().optional(), resolved_on: scheduleDateSchema, check_on: scheduleDateSchema, postponed: z.boolean() }).strict();
type DecisionCheckRow = z.infer<typeof decisionCheckRowSchema>;

/** 3. 答え合わせ（解決にしたときに付けた答え合わせの日が来た決めごと。答え合わせの日の古い順）。1件でもあるときだけある。 */
export const decisionChecksStage = defineStage({
  fields: { decision_checks: z.array(decisionCheckRowSchema).max(ROWS_MAX).optional(), decision_checks_total: z.number().int().nonnegative().optional() },
  async collect({ config, vault, now, merged, safe }) {
    const { due } = await safe(() => readDueDecisionChecks(config, vault, now), { due: [], problems: [] });
    const rows: DecisionCheckRow[] = due.map(v => ({ scope: merged.get(v.projectId) ?? v.projectId, item_key: v.itemKey, resolution_id: v.resolution, text: v.text, ...(v.chosen !== undefined ? { chosen: v.chosen } : {}), resolved_on: v.resolvedOn, check_on: v.checkOn, postponed: v.outcome === 'unsure' }));
    return { finish: () => rows.length ? { decision_checks: rows.slice(0, ROWS_MAX), decision_checks_total: rows.length } : {} };
  },
});

export function decisionChecksDigest(list: { decision_checks?: DecisionCheckRow[] | undefined; decision_checks_total?: number | undefined }, { today, titles }: DigestContext): string[] {
  if (!list.decision_checks?.length) return [];
  const total = list.decision_checks_total ?? list.decision_checks.length;
  return nestedRows(`   - 答え合わせ（解決にしたときに付けた答え合わせの日が来た決めごと ${total}件。よかった・まずかった・まだ分からないを選んでひとことを残す）:`,
    list.decision_checks, total, r => `${place(r.scope, titles)} ${listText(decidedText(r, t => clipText(t, 60, x => x)))}（${r.resolved_on}・${elapsedLabel(r.resolved_on, today)}前）`);
}
