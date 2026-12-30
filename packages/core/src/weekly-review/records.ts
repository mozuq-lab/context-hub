import { z } from 'zod';
import type { Vault } from '../storage.js';
import { scheduleDateSchema } from '../item-schedules.js';

/** 「見直した」の記録（90_system/weekly-reviews/）。本人の報告だけを記録する。 */
export const weeklyReviewIdSchema = z.string().regex(/^WRV-[0-9A-HJKMNP-TV-Z]{26}$/);
export const weeklyReviewRecordSchema = z.object({
  schema_version: z.literal(1), id: weeklyReviewIdSchema,
  /** 本人が見直しを終えた日（設定の1日の区切りで数えた日）。 */
  on: scheduleDateSchema,
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type WeeklyReviewRecord = z.infer<typeof weeklyReviewRecordSchema>;
const recordDir = '90_system/weekly-reviews';
export const weeklyReviewRecordPath = (id: string) => `${recordDir}/${id}.json`;

/** 記録と、読めなかった記録のパス。不正な記録があっても一覧とHOMEの生成は止めず、HOMEとdoctorで示す。 */
export async function readWeeklyReviews(vault: Vault): Promise<{ records: WeeklyReviewRecord[]; problems: string[] }> {
  const records: WeeklyReviewRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(recordDir)) {
    if (!/^90_system\/weekly-reviews\/WRV-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = weeklyReviewRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== weeklyReviewRecordPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records, problems };
}
/** 最後に見直した記録（見直した日が最も新しいもの。同じ日は後の記録）。 */
export function lastWeeklyReview(records: WeeklyReviewRecord[]): WeeklyReviewRecord | undefined {
  return [...records].sort((a, b) => a.on.localeCompare(b.on) || a.id.localeCompare(b.id)).at(-1);
}
