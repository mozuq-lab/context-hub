import { z } from 'zod';
import { FLOW_GROWING_WEEKS, buildItemFlow } from '../item-flow.js';
import { defineStage, place, type DigestContext } from './shared.js';

type GrowingRow = { scope: string; title: string; open: number };

/** 3. 残りが{@link FLOW_GROWING_WEEKS}週続けて増えている置き場（プロジェクトと、プロジェクト未定の_unassigned。item-flow.json と同じ判断。openは今の残り）。1件でもあるときだけある。 */
export const growingStage = defineStage({
  fields: { growing: z.array(z.object({ scope: z.string(), title: z.string(), open: z.number().int().nonnegative() }).strict()).optional(), growing_weeks: z.number().int().min(1).optional() },
  async collect({ config, vault, now, projects, safe }) {
    const growing = await safe(async () => (await buildItemFlow(config, vault, now, { projects })).scopes.filter(s => s.growing).map(s => ({ scope: s.scope, title: s.title, open: s.weeks.at(-1)?.open ?? 0 })), [] as GrowingRow[]);
    return { finish: () => growing.length ? { growing, growing_weeks: FLOW_GROWING_WEEKS } : {} };
  },
});

export function growingDigest(list: { growing?: GrowingRow[] | undefined; growing_weeks?: number | undefined }, { titles }: DigestContext): string[] {
  if (!list.growing?.length) return [];
  return [`   - 残りが${list.growing_weeks ?? FLOW_GROWING_WEEKS}週続けて増えているもの（足すより減らす判断が要るか。「いつかやる」へ移す・やめる）: ${list.growing.map(g => `${place(g.scope, titles)}（残り${g.open}件）`).join('、')}`];
}
