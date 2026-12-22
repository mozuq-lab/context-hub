import { z } from 'zod';
import { buildSomedayList, dueResumes, somedayStale } from '../someday.js';
import { scheduleDateSchema } from '../item-schedules.js';
import { listText } from '../markdown-text.js';
import { readProjectStatusChanges, statusNoteOf, type ProjectStatusChange } from '../project-status.js';
import { ROWS_MAX, defineStage, nestedRows, type DigestContext } from './shared.js';

/** 再開を考える日が来た休止中のプロジェクト。noteは休止したときの「再開するときの手がかり」、outcomeは望む結果。 */
const resumeSchema = z.object({ project_id: z.string(), title: z.string(), resume_on: scheduleDateSchema, since: z.string().nullable(), note: z.string().optional(), outcome: z.string().optional() }).strict();
type ResumeRow = z.infer<typeof resumeSchema>;

/**
 * 7. 「いつかやる」の件数と、長く見直していないものの件数（行はsomeday.jsonで読む）。
 * 再開を考える日が来たプロジェクトがあれば、手がかりと望む結果を添えて先に並べる（旧版のアプリ・fixtureと同じ形を保つため、ないときは欄ごと省く）。
 */
export const somedayStage = defineStage({
  fields: { someday: z.object({ total: z.number().int().nonnegative(), stale: z.number().int().nonnegative() }).strict(), resumes: z.array(resumeSchema).max(ROWS_MAX).optional(), resumes_total: z.number().int().nonnegative().optional() },
  async collect({ config, vault, now, today, projects }) {
    let someday = { total: 0, stale: 0 }, resumes: ResumeRow[] = [];
    try {
      const list = await buildSomedayList(config, vault, now, projects); someday = { total: list.entries.length, stale: list.entries.filter(e => somedayStale(e, today)).length };
      const due = dueResumes(list, today);
      let changes: ProjectStatusChange[] = [];
      if (due.length) try { changes = await readProjectStatusChanges(vault); } catch { /* 手がかりなしで並べる（壊れた記録はdoctorで示す）。 */ }
      resumes = due.map(e => {
        const project = projects.find(p => p.id === e.project_id)!, note = statusNoteOf(project, changes)?.note;
        return { project_id: e.project_id, title: e.title, resume_on: e.resume_on, since: e.since, ...(note !== undefined ? { note } : {}), ...(project.outcome ? { outcome: project.outcome } : {}) };
      });
    } catch { /* 壊れた記録はHOMEとdoctorで示す。 */ }
    return { finish: () => ({ someday, ...(resumes.length ? { resumes: resumes.slice(0, ROWS_MAX), resumes_total: resumes.length } : {}) }) };
  },
});

export function somedayDigest(list: { someday: { total: number; stale: number }; someday_review_days: number; resumes?: ResumeRow[] | undefined; resumes_total?: number | undefined }, _d: DigestContext): string[] {
  return [`7. いつかやる: ${list.someday.total}件（${list.someday_review_days}日以上見直していない ${list.someday.stale}件。始める・そのまま・やめる）`,
    ...(list.resumes?.length ? nestedRows(`   - 再開を考える日が来た休止中のプロジェクト（${list.resumes_total ?? list.resumes.length}件。再開する・まだ休む（次の日を決める）・完了にする）:`, list.resumes, list.resumes_total ?? list.resumes.length,
      r => `[${listText(r.title)}](10_projects/${r.project_id}/project.md)（${r.resume_on}${r.note ? `・手がかり: ${listText(r.note.split('\n').join(' / '))}` : ''}）`) : [])];
}
