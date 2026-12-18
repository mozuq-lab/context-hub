import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { WAITING_LONG_DAYS, waitingDays } from '../item-waits.js';
import { DIGEST_ROWS, byPlace, defineStage, itemRef, itemRow, place, rowText, type DigestContext } from './shared.js';

const waitingSchema = itemRef.extend({ since: scheduleDateSchema, check: z.boolean() }).strict();
type WaitingRow = z.infer<typeof waitingSchema>;

/**
 * 5. 連絡待ち（頼んだ日の古い順）。checkは見直す日が来たもの。
 * 頼まれたこと・AIに任せた項目は、連絡待ちの印があってもHOMEと同じくそれぞれの段で扱う（ここには数えない）。
 */
export const waitingStage = defineStage({
  fields: { waiting: z.array(waitingSchema) },
  collect({ today }) {
    const rows: WaitingRow[] = [];
    return {
      item({ scope, item: i, schedule, waitingRow }) {
        if (waitingRow && i.waiting) rows.push({ ...itemRow(scope, i), since: i.waiting.since, check: schedule?.review_after != null && schedule.review_after <= today });
      },
      finish: () => ({ waiting: rows.sort((a, b) => a.since.localeCompare(b.since) || byPlace(a, b)) }),
    };
  },
});

export function waitingDigest(list: { waiting: WaitingRow[] }, { today, titles }: DigestContext): string[] {
  const checks = list.waiting.filter(w => w.check).length, long = list.waiting.filter(w => waitingDays(w.since, today) >= WAITING_LONG_DAYS).length;
  return [`5. 連絡待ち: ${list.waiting.length}件（見直す日が来た ${checks}件・${WAITING_LONG_DAYS}日以上 ${long}件。催促する・待つ・片付ける）`,
    ...list.waiting.filter(w => w.check).slice(0, DIGEST_ROWS).map(w => `   - 見直す日が来た: ${place(w.scope, titles)} ${rowText(w)}（頼んでから${waitingDays(w.since, today)}日）`)];
}
