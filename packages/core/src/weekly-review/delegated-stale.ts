import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { DELEGATION_STALE_DAYS, delegationActivity, delegationMoved, delegationStale } from '../item-delegations.js';
import { listText } from '../markdown-text.js';
import { ROWS_MAX, byPlace, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';

/** 動きのないAIに任せた項目。sinceは任せた日、movedは任せた日と作業したAIが最後に名指しした日の新しいほう、toは任せる相手。 */
const delegatedStaleSchema = itemRef.extend({ since: scheduleDateSchema, moved: scheduleDateSchema, to: z.string().optional() }).strict();
type DelegatedRow = z.infer<typeof delegatedStaleSchema>;

/** 3. 動きのないAIに任せた項目（任せてから、または作業したAIが最後に名指ししてから delegated_stale_days 日以上。動いた日の古い順）。AIの質問に本人の答えを待っている項目は載せない。1件でもあるときだけある。連絡待ちの印があっても載せる。 */
export const delegatedStaleStage = defineStage({
  fields: { delegated_stale: z.array(delegatedStaleSchema).max(ROWS_MAX).optional(), delegated_stale_total: z.number().int().nonnegative().optional(), delegated_stale_days: z.number().int().min(1).optional() },
  collect({ today }) {
    const rows: DelegatedRow[] = [];
    return {
      item({ scope, item: i }) {
        if (i.delegation && delegationStale(i.delegation, delegationActivity(i), today)) rows.push({ ...itemRow(scope, i), since: i.delegation.since, moved: delegationMoved(i.delegation, delegationActivity(i)), ...(i.delegation.to !== undefined ? { to: i.delegation.to } : {}) });
      },
      finish() {
        rows.sort((a, b) => a.moved.localeCompare(b.moved) || byPlace(a, b));
        return rows.length ? { delegated_stale: rows.slice(0, ROWS_MAX), delegated_stale_total: rows.length, delegated_stale_days: DELEGATION_STALE_DAYS } : {};
      },
    };
  },
});

export function delegatedStaleDigest(list: { delegated_stale?: DelegatedRow[] | undefined; delegated_stale_total?: number | undefined; delegated_stale_days?: number | undefined }, { today, titles }: DigestContext): string[] {
  if (!list.delegated_stale?.length) return [];
  const total = list.delegated_stale_total ?? list.delegated_stale.length;
  return nestedRows(`   - 動きのないAIに任せた項目（${list.delegated_stale_days ?? DELEGATION_STALE_DAYS}日以上動きなし ${total}件。自分でやる・任せ直す・外す）:`,
    list.delegated_stale, total, r => `${place(r.scope, titles)} ${rowText(r)}（${r.since}から${r.to ? `・相手 ${listText(r.to)}` : ''}・${waitingDays(r.moved, today)}日動きなし）`);
}
