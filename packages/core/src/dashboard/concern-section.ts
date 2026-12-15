import { concernLastLooked, concernWeightLabels, dueConcerns, latestConcerns, readProjectConcerns } from '../project-concerns.js';
import { todayIn } from '../item-schedules.js';
import { lifecycleOf } from '../project-status.js';
import { mergeTargets } from '../projects.js';
import type { Vault } from '../storage.js';
import type { HubConfig, Project } from '../types.js';
import { DAY, clip, plain } from './shared.js';

/**
 * HOMEの「見直す懸念」の欄。本人がプロジェクトに置いた懸念のうち、見直す日が来たもの（今日以前）を、見直す日の古い順に並べる。
 * 進行中・休止のプロジェクトの懸念だけ（完了・統合済みは出さない）。なければ空。記録の不正はerrorsへ足す（欄は作らない）。
 */
export async function concernSection(config: HubConfig, vault: Vault, errors: string[], { clock, projects }: { clock: Date; projects: Project[] }): Promise<string> {
  let read: Awaited<ReturnType<typeof readProjectConcerns>>;
  try { read = await readProjectConcerns(vault); } catch { errors.push('- 懸念の記録を走査できません（`ctx doctor`で確認してください）'); return ''; }
  for (const path of read.problems) errors.push(`- [懸念の記録が不正です](${path})`);
  const today = todayIn(config.timezone, clock), merged = mergeTargets(projects), rows: { on: string; line: string }[] = [];
  for (const project of projects) {
    if (merged.has(project.id) || lifecycleOf(project) === 'done') continue;
    for (const c of dueConcerns(latestConcerns(read.records, project.id)?.concerns ?? [], today)) {
      const late = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${c.review_on}T00:00:00Z`)) / DAY);
      const details = [c.sign ? `兆し: ${plain(c.sign)}` : '', c.prep ? `備え: ${plain(c.prep)}` : ''].filter(Boolean).join(' / ');
      rows.push({ on: c.review_on!, line: `- [${plain(project.title)}](10_projects/${project.id}/project.md): ${clip(c.text, 60)}（重さ${concernWeightLabels[c.weight]}・見直す日 ${c.review_on}${late > 0 ? `・${late}日過ぎています` : ''}・最後に見直した日 ${concernLastLooked(c)}）${details ? `\n  - ${details}` : ''} / ${c.id}` });
    }
  }
  if (!rows.length) return '';
  rows.sort((a, b) => a.on.localeCompare(b.on));
  return `## 見直す懸念（${rows.length}件）\n本人が置いた「起きたら困ること」のうち、見直す日が来たものです。アプリのプロジェクトの画面で「まだある（次の見直す日）・起きた・もう心配ない」を選んでください。CLIでは\`ctx project concern <project> --review <番号かID> --review-on <YYYY-MM-DD> --confirm\`（起きたは\`--occurred\`、もう心配ないは\`--cleared\`）です。\n${rows.map(r => r.line).join('\n')}`;
}
