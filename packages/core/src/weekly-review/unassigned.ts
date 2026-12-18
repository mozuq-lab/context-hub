import { z } from 'zod';
import { defineStage, type DigestContext } from './shared.js';

/** 2. プロジェクト未定: 本人が追加した行動のうち残っているもの（連絡待ち・「いつかやる」を除く）と、メモから出たAIの行（片付けていないもの）。 */
export const unassignedStage = defineStage({
  fields: { unassigned: z.object({ actions: z.number().int().nonnegative(), suggestions: z.number().int().nonnegative() }).strict() },
  collect({ unassigned }) {
    let actions = 0, suggestions = 0;
    for (const i of unassigned ?? []) {
      if (i.resolution !== null || i.someday) continue;
      if (!i.action) suggestions++;
      // 頼まれたこと・AIに任せた行動は、連絡待ちの印があっても残っている行動に数える。
      else if (!i.waiting || i.promise || i.delegation) actions++;
    }
    return { finish: () => ({ unassigned: { actions, suggestions } }) };
  },
});

export function unassignedDigest(list: { unassigned: { actions: number; suggestions: number } }, _d: DigestContext): string[] {
  return [`2. プロジェクト未定の行動: 残っている行動 ${list.unassigned.actions}件・メモから出たタスクと提案 ${list.unassigned.suggestions}件（プロジェクトに移すか、「やることに確定」・完了・却下を選ぶ）`];
}
