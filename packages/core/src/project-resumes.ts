import { addDays, scheduleDateSchema } from './item-schedules.js';
import type { ProjectStatusChange } from './project-status.js';
import type { SomedayReview } from './someday.js';

/**
 * 休止したプロジェクトの「再開を考える日」。休止にするとき（project-status）か、休止中の見直し（someday-reviewのkeep）で本人が決める。
 * その日が来たらHOMEと週次レビューに出し、本人が「再開する・まだ休む（次の日）・完了にする」を選ぶ。自動では再開しない。
 * 日付は状態の記録（PST）か見直しの記録（SDR）に残し、project.mdは書き換えない。整理用のモデルへは渡さない。
 */
/** 決めた日から何日先まで選べるか（2年）。 */
export const PROJECT_RESUME_MAX_DAYS = 731;
/** 再開を考える日の候補（決めた日からの月数）。端末も同じ候補を出す。 */
export const PROJECT_RESUME_MONTHS = [1, 3, 6] as const;

export type ProjectResumeReason = { code: 'resume-date-refused'; max_days: number };
export function projectResumeMessage(reason: ProjectResumeReason): string {
  return `再開を考える日は、決めた日の翌日から${reason.max_days}日以内の日にしてください。日を選び直して、もう一度操作してください。`;
}
export class ProjectResumeError extends Error {
  readonly reason: ProjectResumeReason = { code: 'resume-date-refused', max_days: PROJECT_RESUME_MAX_DAYS };
  constructor() { super(projectResumeMessage({ code: 'resume-date-refused', max_days: PROJECT_RESUME_MAX_DAYS })); this.name = 'ProjectResumeError'; }
}
/**
 * 再開を考える日として受け付けるか。decidedOnは本人が決めた日（届いた日ではない）。
 * 端末がしばらく同期できず、届いたときに日が過ぎていても、休止の依頼ごと断らない（その場合は、すぐ「再開を考える」に出る）。
 */
export const projectResumeDateAllowed = (date: string, decidedOn: string): boolean => scheduleDateSchema.safeParse(date).success && date > decidedOn && date <= addDays(decidedOn, PROJECT_RESUME_MAX_DAYS);
export function assertProjectResumeDate(date: string, decidedOn: string): void { if (!projectResumeDateAllowed(date, decidedOn)) throw new ProjectResumeError(); }

/**
 * 休止中のプロジェクトの、今効いている再開を考える日（なければundefined）。最後に状態を切り替えた後の記録だけを見る（前の休止の日を持ち越さない）。
 * 見直しの記録（keep）は、日付があればその日にし、nullなら外す。日付のない見直し（対応前の端末・CLIの「そのまま」）は、先の日付なら残し、
 * 日が来た後なら「まだ休む」と決めたものとして外す（答えた後も出し続けないため）。
 */
export function projectResumeOn(projectId: string, changes: readonly ProjectStatusChange[], reviews: readonly SomedayReview[]): string | undefined {
  const last = changes.filter(c => c.project_id === projectId).sort((a, b) => a.id.localeCompare(b.id)).at(-1);
  // 最後の切り替えが休止でない（project.mdを手で休止にした）ときも、その切り替えより後の見直しで決めた日は使う。
  const after = last ? Date.parse(last.changed_at) : Number.NEGATIVE_INFINITY;
  let on = last?.to === 'paused' ? last.resume_on : undefined;
  for (const r of reviews.filter(r => r.target === 'project' && r.target_id === projectId && r.action === 'keep' && Date.parse(r.created_at) >= after).sort((a, b) => a.id.localeCompare(b.id))) {
    if (r.resume_on !== undefined) on = r.resume_on ?? undefined;
    else if (on !== undefined && on <= r.on) on = undefined;
  }
  return on;
}
/** 休止中のプロジェクトの、再開を考える日が来たか。 */
export const projectResumeDue = (resumeOn: string | undefined, today: string): boolean => resumeOn !== undefined && resumeOn <= today;
