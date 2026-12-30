import { z } from 'zod';

/** 本人が判断した日時の受け付ける形。受付の検査（intake/fields.ts）と同じで、秒は省ける。 */
export const decidedAtSchema = z.string().refine(v => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)), 'タイムゾーン付き日時が必要です');
/**
 * 記録に残す、本人が判断した日時。省けば記録した時刻にし、書き方をそろえる。
 * 時計の進んだ端末の判断で、後からの判断を覆さないよう、記録した時刻より後にしない。
 * 1970年より前の日時は、記録の形に収まらないことがあるので1970年にそろえる。
 */
export function recordedDecision(decidedAt: string | undefined, now: Date): string {
  return new Date(Math.max(0, Math.min(decidedAt === undefined ? now.getTime() : Date.parse(decidedAt), now.getTime()))).toISOString();
}
