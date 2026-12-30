import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { optionsUndecided } from '../item-options.js';
import { ROWS_MAX, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';
import { todayIn } from '../day-rule.js';

/** 根拠のメモからこの日数以上たった次の一手を「長く残っている」とする。 */
export const WEEKLY_NEXT_STALE_DAYS = 14;
/** 根拠のメモからこの日数以上たった未解決を「長く残っている」とする。 */
export const WEEKLY_OPEN_STALE_DAYS = 30;

/** 長く残っている項目。sinceは根拠のメモの日付（設定のタイムゾーン）。 */
const lingeringSchema = itemRef.extend({ since: scheduleDateSchema }).strict();
type LingeringRow = z.infer<typeof lingeringSchema>;

/** 3. 長く残っている次の一手・未解決（根拠の古い順）。期日・見直す日を付けた項目は除く。lingering_totalは全件の数。 */
export const lingeringStage = defineStage({
  fields: { lingering: z.array(lingeringSchema).max(ROWS_MAX), lingering_total: z.number().int().nonnegative() },
  collect({ config, today, effective }) {
    // 項目の根拠のメモの日付。訂正のあるメモは元のメモの日付で数える（AIの行は訂正の後も同じ話が続いているため）。
    const sinceOf = new Map<string, string>();
    for (const u of effective) for (const i of [u.chain.root, ...u.chain.revisions]) sinceOf.set(i.id, todayIn(config, new Date(u.chain.root.occurred_at)));
    const rows: LingeringRow[] = [];
    return {
      item({ scope, item: i, schedule, waitingRow, inProject }) {
        if (!inProject || waitingRow) return;
        // 期日・見直す日を付けた項目は本人が時期を決めているため、「長く残っている」には数えない。
        // 取りかかり中の項目も、本人が進めているところなので数えない（止まっていれば「止まった取りかかり中」に出る）。
        // 頼まれたこと・AIに任せた項目も、期日のない頼まれたこと・動きのないAIに任せた項目で見るので数えない。
        // 選択肢を並べて長く決めていない未解決は「決めかねている問い」で見るので数えない。
        if (schedule || i.progress || i.promise || i.delegation || (i.options && optionsUndecided(i.options, today))) return;
        const since = sinceOf.get(i.input_id);
        if (since !== undefined && waitingDays(since, today) >= (i.section === 'next' ? WEEKLY_NEXT_STALE_DAYS : WEEKLY_OPEN_STALE_DAYS)) rows.push({ ...itemRow(scope, i), since });
      },
      finish() {
        rows.sort((a, b) => a.since.localeCompare(b.since) || a.scope.localeCompare(b.scope) || a.section.localeCompare(b.section) || a.item_key.localeCompare(b.item_key));
        return { lingering: rows.slice(0, ROWS_MAX), lingering_total: rows.length };
      },
    };
  },
});

export function lingeringDigest(list: { lingering: LingeringRow[]; lingering_total: number }, { today, titles }: DigestContext): string[] {
  if (!list.lingering.length) return [];
  const lingNext = list.lingering.filter(r => r.section === 'next').length, lingOpen = list.lingering.length - lingNext;
  return nestedRows(`   - 長く残っている項目（根拠の古い順。次の一手${lingNext}件・未解決${lingOpen}件${list.lingering_total > list.lingering.length ? '・一部' : ''}）:`,
    list.lingering, list.lingering_total, r => `${place(r.scope, titles)} ${rowText(r)}（根拠から${waitingDays(r.since, today)}日）`);
}
