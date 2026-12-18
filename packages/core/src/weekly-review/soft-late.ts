import { z } from 'zod';
import { SOFT_LATE_REVIEW_DAYS, addDays, scheduleBucket, scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { ROWS_MAX, byPlace, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';

/** 目安の日を過ぎたままの項目（soft_late_days日以上）。dueは目安の日。 */
const softLateSchema = itemRef.extend({ due: scheduleDateSchema }).strict();
type SoftLateRow = z.infer<typeof softLateSchema>;

/** 6. 目安の日を soft_late_days 日以上過ぎたままの項目（目安の古い順）。付け直す・期日を外す・いつかやるへ移す。1件でもあるときだけある。 */
export const softLateStage = defineStage({
  fields: { soft_late: z.array(softLateSchema).max(ROWS_MAX).optional(), soft_late_total: z.number().int().nonnegative().optional(), soft_late_days: z.number().int().min(1).optional() },
  collect({ today }) {
    const rows: SoftLateRow[] = [], before = addDays(today, -SOFT_LATE_REVIEW_DAYS);
    return {
      item({ scope, item: i, schedule, waitingRow }) {
        // 期日の段と同じく、連絡待ちの印のある項目と見直す日まで休ませている項目は除く。
        if (waitingRow || i.waiting || !schedule?.due) return;
        if (schedule.firmness === 'soft' && schedule.due <= before && !scheduleBucket(schedule, today).hidden) rows.push({ ...itemRow(scope, i), due: schedule.due });
      },
      finish() {
        rows.sort((a, b) => a.due.localeCompare(b.due) || byPlace(a, b));
        return rows.length ? { soft_late: rows.slice(0, ROWS_MAX), soft_late_total: rows.length, soft_late_days: SOFT_LATE_REVIEW_DAYS } : {};
      },
    };
  },
});

export function softLateDigest(list: { soft_late?: SoftLateRow[] | undefined; soft_late_total?: number | undefined; soft_late_days?: number | undefined }, { today, titles }: DigestContext): string[] {
  if (!list.soft_late?.length) return [];
  const total = list.soft_late_total ?? list.soft_late.length;
  return nestedRows(`   - 目安を${list.soft_late_days ?? SOFT_LATE_REVIEW_DAYS}日以上過ぎたままの項目（${total}件。付け直す・期日を外す・いつかやるへ移す）:`,
    list.soft_late, total, r => `${place(r.scope, titles)} ${rowText(r)}（目安 ${r.due}・${waitingDays(r.due, today)}日過ぎ）`);
}
