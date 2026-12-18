import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { PROMISE_UNDATED_DAYS, promiseUndated } from '../item-promises.js';
import { ROWS_MAX, byPlace, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';

/** 期日のない頼まれたこと。sinceは頼まれた日、personは登録した相手のID、whoは登録していない相手の名前。 */
const promiseUndatedSchema = itemRef.extend({ since: scheduleDateSchema, person: z.string().optional(), who: z.string().optional() }).strict();
type PromiseRow = z.infer<typeof promiseUndatedSchema>;

/** 5. 期日のない頼まれたこと（頼まれてから promise_undated_days 日以上たち、期日のないもの。頼まれた日の古い順）。1件でもあるときだけある。連絡待ちの印があっても載せる。 */
export const promiseUndatedStage = defineStage({
  fields: { promise_undated: z.array(promiseUndatedSchema).max(ROWS_MAX).optional(), promise_undated_total: z.number().int().nonnegative().optional(), promise_undated_days: z.number().int().min(1).optional() },
  collect({ today }) {
    const rows: PromiseRow[] = [];
    return {
      item({ scope, item: i, schedule }) {
        if (i.promise && promiseUndated(i.promise, schedule?.due, today)) rows.push({ ...itemRow(scope, i), since: i.promise.since, ...(i.promise.person !== undefined ? { person: i.promise.person } : {}), ...(i.promise.who !== undefined ? { who: i.promise.who } : {}) });
      },
      finish() {
        rows.sort((a, b) => a.since.localeCompare(b.since) || byPlace(a, b));
        return rows.length ? { promise_undated: rows.slice(0, ROWS_MAX), promise_undated_total: rows.length, promise_undated_days: PROMISE_UNDATED_DAYS } : {};
      },
    };
  },
});

export function promiseUndatedDigest(list: { promise_undated?: PromiseRow[] | undefined; promise_undated_total?: number | undefined; promise_undated_days?: number | undefined }, { today, titles }: DigestContext): string[] {
  if (!list.promise_undated?.length) return [];
  // 相手の名前はふりかえりに載せない（人の画面とアプリで確かめる）。
  const total = list.promise_undated_total ?? list.promise_undated.length;
  return nestedRows(`   - 期日のない頼まれたこと（頼まれて${list.promise_undated_days ?? PROMISE_UNDATED_DAYS}日以上 ${total}件。期日を付ける・断ったとして外す・そのまま）:`,
    list.promise_undated, total, r => `${place(r.scope, titles)} ${rowText(r)}（頼まれてから${waitingDays(r.since, today)}日）`);
}
