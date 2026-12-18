import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { OPTIONS_UNDECIDED_DAYS, optionsUndecided } from '../item-options.js';
import { ROWS_MAX, byPlace, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';

/** 決めかねている問い。sinceは選択肢を最初に並べた日、countは選択肢の数。 */
const undecidedSchema = itemRef.extend({ since: scheduleDateSchema, count: z.number().int().min(2) }).strict();
type UndecidedRow = z.infer<typeof undecidedSchema>;

/** 3. 決めかねている問い（選択肢を並べて undecided_days 日以上たっても決めていない未解決。並べた日の古い順）。1件でもあるときだけある。「長く残っている項目」には重ねない。 */
export const undecidedStage = defineStage({
  fields: { undecided: z.array(undecidedSchema).max(ROWS_MAX).optional(), undecided_total: z.number().int().nonnegative().optional(), undecided_days: z.number().int().min(1).optional() },
  collect({ today }) {
    const rows: UndecidedRow[] = [];
    return {
      item({ scope, item: i, waitingRow, inProject }) {
        if (inProject && !waitingRow && i.options && optionsUndecided(i.options, today)) rows.push({ ...itemRow(scope, i), since: i.options.since, count: i.options.list.length });
      },
      finish() {
        rows.sort((a, b) => a.since.localeCompare(b.since) || byPlace(a, b));
        return rows.length ? { undecided: rows.slice(0, ROWS_MAX), undecided_total: rows.length, undecided_days: OPTIONS_UNDECIDED_DAYS } : {};
      },
    };
  },
});

export function undecidedDigest(list: { undecided?: UndecidedRow[] | undefined; undecided_total?: number | undefined; undecided_days?: number | undefined }, { today, titles }: DigestContext): string[] {
  if (!list.undecided?.length) return [];
  const total = list.undecided_total ?? list.undecided.length;
  return nestedRows(`   - 決めかねている問い（選択肢を並べて${list.undecided_days ?? OPTIONS_UNDECIDED_DAYS}日以上 ${total}件。選んで解決にする・選択肢を直す・外す）:`,
    list.undecided, total, r => `${place(r.scope, titles)} ${rowText(r)}（選択肢${r.count}個・並べてから${waitingDays(r.since, today)}日）`);
}
