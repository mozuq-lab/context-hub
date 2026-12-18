import { z } from 'zod';
import { buildReviewIndex } from '../candidate-review.js';
import { readGitDraftRecords } from '../git-drafts.js';
import { defineStage, type DigestContext } from './shared.js';

/** 1. 確認待ち（プロジェクト案・知識と方針の候補は代表の1件に数える）と、未確認の作業記録の下書き。 */
export const inboxStage = defineStage({
  fields: { inbox: z.object({ candidates: z.number().int().nonnegative(), drafts: z.number().int().nonnegative() }).strict() },
  async collect({ config, now, safe }) {
    const candidates = await safe(async () => (await buildReviewIndex(config, { now })).items.filter(c => c.status === 'pending' && !c.duplicateOf).length, 0);
    const drafts = await safe(async () => (await readGitDraftRecords(config)).drafts.filter(d => d.status === 'pending').length, 0);
    return { finish: () => ({ inbox: { candidates, drafts } }) };
  },
});

export function inboxDigest(list: { inbox: { candidates: number; drafts: number } }, _d: DigestContext): string[] {
  return [`1. 確認待ち: 候補 ${list.inbox.candidates}件・作業記録の下書き ${list.inbox.drafts}件${list.inbox.candidates ? '（下の「確認待ちの候補」とHOMEで採用・却下する）' : ''}`];
}
