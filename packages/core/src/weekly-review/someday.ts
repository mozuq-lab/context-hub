import { z } from 'zod';
import { SOMEDAY_REVIEW_DAYS, buildSomedayList, somedayStale } from '../someday.js';
import { defineStage, type DigestContext } from './shared.js';

/** 7. 「いつかやる」の件数と、長く見直していないものの件数（行はsomeday.jsonで読む）。 */
export const somedayStage = defineStage({
  fields: { someday: z.object({ total: z.number().int().nonnegative(), stale: z.number().int().nonnegative() }).strict() },
  async collect({ config, vault, now, today, projects }) {
    let someday = { total: 0, stale: 0 };
    try { const list = await buildSomedayList(config, vault, now, projects); someday = { total: list.entries.length, stale: list.entries.filter(e => somedayStale(e, today)).length }; } catch { /* 壊れた記録はHOMEとdoctorで示す。 */ }
    return { finish: () => ({ someday }) };
  },
});

export function somedayDigest(list: { someday: { total: number; stale: number }; someday_review_days: number }, _d: DigestContext): string[] {
  return [`7. いつかやる: ${list.someday.total}件（${list.someday_review_days}日以上見直していない ${list.someday.stale}件。始める・そのまま・やめる）`];
}
