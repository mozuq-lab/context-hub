import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { ROUNDS_RECENT, ROUNDS_SKIP_STREAK } from '../item-rounds.js';
import { ROWS_MAX, byPlace, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';

/** 続いていない定例（見送りが続く・完了が半分に満たない。item-rounds）。dueは今の回の期日、recentは直近の回（古い順）。 */
const laggingRepeatSchema = itemRef.extend({ due: scheduleDateSchema.nullable(), recent: z.array(z.enum(['done', 'skip'])).max(ROUNDS_RECENT), skip_streak: z.number().int().nonnegative() }).strict();
type LaggingRow = z.infer<typeof laggingRepeatSchema>;
const doneShare = (r: LaggingRow) => r.recent.filter(x => x === 'done').length / r.recent.length;

/** 6. 続いていない定例（見送りの続きの多い順）。1件でもあるときだけある。連絡待ち・「いつかやる」の項目は除く。 */
export const laggingRepeatsStage = defineStage({
  fields: { lagging_repeats: z.array(laggingRepeatSchema).max(ROWS_MAX).optional(), lagging_repeats_total: z.number().int().nonnegative().optional() },
  collect() {
    const rows: LaggingRow[] = [];
    return {
      item({ scope, item: i, waitingRow }) {
        if (!waitingRow && i.rounds?.lagging) rows.push({ ...itemRow(scope, i), due: i.schedule?.due ?? null, recent: i.rounds.recent, skip_streak: i.rounds.skip_streak });
      },
      finish() {
        rows.sort((a, b) => b.skip_streak - a.skip_streak || doneShare(a) - doneShare(b) || byPlace(a, b));
        return rows.length ? { lagging_repeats: rows.slice(0, ROWS_MAX), lagging_repeats_total: rows.length } : {};
      },
    };
  },
});

export function laggingRepeatsDigest(list: { lagging_repeats?: LaggingRow[] | undefined; lagging_repeats_total?: number | undefined }, { titles }: DigestContext): string[] {
  if (!list.lagging_repeats?.length) return [];
  const total = list.lagging_repeats_total ?? list.lagging_repeats.length;
  return nestedRows(`   - 続いていない定例（${ROUNDS_SKIP_STREAK}回続けて見送ったか、直近の回の完了が半分に満たない ${total}件。間隔を変える・繰り返しを外す・そのまま）:`,
    list.lagging_repeats, total, r => `${place(r.scope, titles)} ${rowText(r)}（直近${r.recent.length}回で完了${r.recent.filter(x => x === 'done').length}回${r.skip_streak ? `・見送り${r.skip_streak}回続く` : ''}）`);
}
