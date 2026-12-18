import { z } from 'zod';
import { CONCERN_QUIET_DAYS, concernDue, concernLastLooked, concernQuiet, concernWeights, latestConcerns, readProjectConcerns, type ProjectConcernsRecord } from '../project-concerns.js';
import { scheduleDateSchema } from '../item-schedules.js';
import { waitingDays } from '../item-waits.js';
import { projectIdSchema } from '../projects.js';
import { listText } from '../markdown-text.js';
import { ROWS_MAX, defineStage, nestedRows, type DigestContext } from './shared.js';

/** 見直す懸念。dueは見直す日が来たもの、quietは重さ「大」で concern_quiet_days 日以上見直していないもの。last_lookedは最後に見直した日（見直していなければ置いた日）。 */
const concernRowSchema = z.object({ project_id: projectIdSchema, title: z.string(), concern_id: z.string(), text: z.string(), weight: z.enum(concernWeights), review_on: scheduleDateSchema.nullable(), last_looked: scheduleDateSchema, due: z.boolean(), quiet: z.boolean() }).strict();
type ConcernRow = z.infer<typeof concernRowSchema>;
/** 見直す懸念の並べ方（見直す日が来たものは見直す日、長く見ていないものは最後に見直した日）。 */
const concernKey = (c: ConcernRow) => c.due ? c.review_on! : c.last_looked;

/** 3. 見直す懸念（見直す日が来たものは見直す日、重さ「大」で長く見直していないものは最後に見直した日の古い順）。concerns_totalは全件の数。進行中のプロジェクトの懸念だけ。1件でもあるときだけある。 */
export const concernsStage = defineStage({
  fields: { concerns: z.array(concernRowSchema).max(ROWS_MAX).optional(), concerns_total: z.number().int().nonnegative().optional(), concern_quiet_days: z.number().int().min(1).optional() },
  async collect({ vault, today, active }) {
    // 読めなければ懸念なしとして扱う（不正な記録はHOMEとdoctorで示す）。
    let records: ProjectConcernsRecord[] = [];
    try { records = (await readProjectConcerns(vault)).records; } catch { /* 上のとおり。 */ }
    const rows: ConcernRow[] = [];
    for (const { project } of active) for (const c of latestConcerns(records, project.id)?.concerns ?? []) {
      const due = concernDue(c, today), quiet = concernQuiet(c, today);
      if (due || quiet) rows.push({ project_id: project.id, title: project.title, concern_id: c.id, text: c.text, weight: c.weight, review_on: c.review_on ?? null, last_looked: concernLastLooked(c), due, quiet });
    }
    rows.sort((a, b) => concernKey(a).localeCompare(concernKey(b)) || a.project_id.localeCompare(b.project_id) || a.concern_id.localeCompare(b.concern_id));
    return { finish: () => rows.length ? { concerns: rows.slice(0, ROWS_MAX), concerns_total: rows.length, concern_quiet_days: CONCERN_QUIET_DAYS } : {} };
  },
});

export function concernsDigest(list: { concerns?: ConcernRow[] | undefined; concerns_total?: number | undefined }, { today }: DigestContext): string[] {
  if (!list.concerns?.length) return [];
  const total = list.concerns_total ?? list.concerns.length;
  return nestedRows(`   - 見直す懸念（${total}件。まだある（次の見直す日）・起きた（備えを次の一手に）・もう心配ないを選ぶ）:`,
    list.concerns, total, c => `[${listText(c.title)}](10_projects/${c.project_id}/project.md) ${listText(c.text)}（${c.due ? `見直す日 ${c.review_on}` : `重さ大・${waitingDays(c.last_looked, today)}日見直していない`}）`);
}
