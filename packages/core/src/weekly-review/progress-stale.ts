import { z } from 'zod';
import { scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { PROGRESS_STALE_DAYS, prerequisiteHold, progressStale, progressTouched } from '../item-progress.js';
import { UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { listText } from '../markdown-text.js';
import { ROWS_MAX, byPlace, defineStage, itemRef, itemRow, nestedRows, place, rowText, type DigestContext } from './shared.js';

/** 止まった取りかかり中。sinceは始めた日、updatedは印かひとことを最後に更新した日。 */
const progressStaleSchema = itemRef.extend({ since: scheduleDateSchema, updated: scheduleDateSchema, note: z.string().optional() }).strict();
type ProgressStaleRow = z.infer<typeof progressStaleSchema>;

/**
 * 3. 止まった取りかかり中（印もひとことも progress_stale_days 日以上更新していない次の一手。更新の古い順）。1件でもあるときだけある。
 * 旧版のアプリ・fixtureと同じ形を保つため、ないときは欄ごと省く。
 */
export const progressStaleStage = defineStage({
  fields: { progress_stale: z.array(progressStaleSchema).max(ROWS_MAX).optional(), progress_stale_total: z.number().int().nonnegative().optional(), progress_stale_days: z.number().int().min(1).optional() },
  async collect({ vault, today, projects }) {
    // 先待ちの項目（今は手を動かせない）は除く。
    const held = await prerequisiteHold(vault, [UNASSIGNED_SCOPE, ...projects.map(p => p.id)]);
    const rows: ProgressStaleRow[] = [];
    return {
      item({ scope, item: i, waitingRow }) {
        // AIに任せた項目は「動きのないAIに任せた項目」で見るので重ねない。
        if (waitingRow || i.delegation || !i.progress) return;
        if (!held(i) && progressStale({ ...i.progress, worked: progressTouched(i) }, today)) rows.push({ ...itemRow(scope, i), since: i.progress.since, updated: i.progress.updated, ...(i.progress.note !== undefined ? { note: i.progress.note } : {}) });
      },
      finish() {
        rows.sort((a, b) => a.updated.localeCompare(b.updated) || byPlace(a, b));
        return rows.length ? { progress_stale: rows.slice(0, ROWS_MAX), progress_stale_total: rows.length, progress_stale_days: PROGRESS_STALE_DAYS } : {};
      },
    };
  },
});

export function progressStaleDigest(list: { progress_stale?: ProgressStaleRow[] | undefined; progress_stale_total?: number | undefined; progress_stale_days?: number | undefined }, { today, titles }: DigestContext): string[] {
  if (!list.progress_stale?.length) return [];
  const total = list.progress_stale_total ?? list.progress_stale.length;
  return nestedRows(`   - 止まった取りかかり中（${list.progress_stale_days ?? PROGRESS_STALE_DAYS}日以上更新なし ${total}件。続けるならどこまで進んだかを書き直し、手を止めているなら印を外すか「いつかやる」へ移す）:`,
    list.progress_stale, total, r => `${place(r.scope, titles)} ${rowText(r)}（${r.since}から・${waitingDays(r.updated, today)}日更新なし${r.note ? `・どこまで: ${listText(r.note)}` : ''}）`);
}
