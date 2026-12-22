import { waitingDays } from '../item-waits.js';
import { outcomeOneLine } from '../projects.js';
import { readProjectStatusChanges, statusNoteLabels, statusNoteOf, type ProjectStatusChange } from '../project-status.js';
import { dueResumes, type SomedayList } from '../someday.js';
import type { Vault } from '../storage.js';
import type { Project } from '../types.js';
import { clip, plain } from './shared.js';

/**
 * HOMEの「再開を考えるプロジェクト」の欄。休止中のプロジェクトのうち、本人が決めた再開を考える日が来たもの（今日以前）を、日の古い順に並べる。
 * 休止したときに残した手がかりと望む結果を添える。なければ空。状態の記録を読めないときは手がかりを省く（記録の不正は「失敗と競合」とdoctorで示す）。
 */
export async function resumeSection(vault: Vault, list: SomedayList, { today, projects }: { today: string; projects: Project[] }): Promise<string> {
  const due = dueResumes(list, today);
  if (!due.length) return '';
  let changes: ProjectStatusChange[] = [];
  try { changes = await readProjectStatusChanges(vault); } catch { /* 上のとおり。 */ }
  const rows = due.map(e => {
    const project = projects.find(p => p.id === e.project_id), late = waitingDays(e.resume_on, today), note = project && statusNoteOf(project, changes), outcome = outcomeOneLine(project?.outcome);
    const details = [note ? `${statusNoteLabels[note.status]}: ${plain(note.note.split('\n').join(' / '))}` : '', outcome ? `望む結果: ${clip(outcome, 120)}` : ''].filter(Boolean);
    return `- [${plain(e.title)}](10_projects/${e.project_id}/project.md)（再開を考える日 ${e.resume_on}${late > 0 ? `・${late}日過ぎています` : ''}${e.since ? `・${e.since}から休止` : ''}）${details.map(d => `\n  - ${d}`).join('')}`;
  });
  return `## 再開を考えるプロジェクト（${due.length}件）\n休止にしたときや見直したときに本人が決めた日が来たプロジェクトです。自動では再開しません。アプリのホームで「再開する・まだ休む（次の日）・完了にする」を選んでください。CLIでは\`ctx project status <project> --set active\`か、\`ctx someday keep-project <project> --resume-on <YYYY-MM-DD> --confirm\`です。\n${rows.join('\n')}`;
}
