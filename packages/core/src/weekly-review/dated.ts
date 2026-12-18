import { z } from 'zod';
import { awaitingRound, dueFirmnesses, scheduleBucket, scheduleDateSchema } from '../item-schedules.js';
import { DIGEST_ROWS, ROWS_MAX, byPlace, defineStage, itemRef, itemRow, more, place, rowText, type DigestContext } from './shared.js';

/** 期限切れ・今日・7日以内の期日の項目（連絡待ち・「いつかやる」・見直す日まで休ませている項目を除く）。 */
const datedSchema = itemRef.extend({ due: scheduleDateSchema, bucket: z.enum(['overdue', 'today', 'week']), review_after: scheduleDateSchema.nullable(), firmness: z.enum(dueFirmnesses).optional() }).strict();
type DatedRow = z.infer<typeof datedSchema>;
const count = z.number().int().nonnegative();

/**
 * 6. 期日（期限切れ・今日・7日以内の順、同じ区分は期日の順）。dated_totalは全件の数、dated_countsは区分ごとの全件の数。
 * 目安の日を過ぎた項目はHOMEと同じく期限切れに数えない（長く過ぎたものは soft_late に出す）。
 */
export const datedStage = defineStage({
  fields: { dated: z.array(datedSchema).max(ROWS_MAX), dated_total: count, dated_counts: z.object({ overdue: count, today: count, week: count }).strict() },
  collect({ today }) {
    const rows: DatedRow[] = [];
    return {
      item({ scope, item: i, schedule, waitingRow }) {
        // 連絡待ちの印のある項目（頼まれたこと・AIに任せた項目を含む）は期日の段に載せない。
        if (waitingRow || i.waiting || !schedule?.due) return;
        // 見直す日まで休ませている項目と、次の回を待っている定例（期日が今日より後）は、判断することがないので載せない。
        const { bucket, hidden } = scheduleBucket(schedule, today);
        if (!hidden && !awaitingRound(schedule, today) && (bucket === 'overdue' || bucket === 'today' || bucket === 'week') && !(bucket === 'overdue' && schedule.firmness === 'soft')) rows.push({ ...itemRow(scope, i), due: schedule.due, bucket, review_after: schedule.review_after, ...(schedule.firmness ? { firmness: schedule.firmness } : {}) });
      },
      finish() {
        const order = { overdue: 0, today: 1, week: 2 } as const;
        rows.sort((a, b) => order[a.bucket] - order[b.bucket] || a.due.localeCompare(b.due) || byPlace(a, b));
        return {
          dated: rows.slice(0, ROWS_MAX), dated_total: rows.length,
          dated_counts: { overdue: rows.filter(d => d.bucket === 'overdue').length, today: rows.filter(d => d.bucket === 'today').length, week: rows.filter(d => d.bucket === 'week').length },
        };
      },
    };
  },
});

export function datedDigest(list: { dated: DatedRow[]; dated_total: number; dated_counts: { overdue: number; today: number; week: number } }, { titles }: DigestContext): string[] {
  const c = list.dated_counts;
  return [`6. 期日: 期限切れ ${c.overdue}件・今日 ${c.today}件・7日以内 ${c.week}件（期限切れは日付を付け直すか片付け、来週の期日を確かめる）`,
    ...list.dated.slice(0, DIGEST_ROWS).map(d => `   - ${d.bucket === 'overdue' ? '期限切れ' : d.bucket === 'today' ? '今日' : '7日以内'} ${d.due}${d.firmness === 'firm' ? '（必ず）' : d.firmness === 'soft' ? '（目安）' : ''} — ${place(d.scope, titles)} ${rowText(d)}`),
    ...more(Math.min(DIGEST_ROWS, list.dated.length), list.dated_total)];
}
