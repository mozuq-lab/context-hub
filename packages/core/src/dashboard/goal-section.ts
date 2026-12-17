import { GOAL_QUIET_DAYS, goalActivity, goalSummaries, goalSummaryLabel, latestGoals, readGoals, unlinkedProjects } from '../goals.js';
import { latestMilestones, milestoneSummaryLabel, readProjectMilestones, milestoneSummary, type ProjectMilestonesRecord } from '../project-milestones.js';
import { readNowItems } from '../item-resolutions.js';
import { localDate } from '../happened.js';
import type { Vault } from '../storage.js';
import type { HubConfig, Project } from '../types.js';
import { clip, plain } from './shared.js';

const lifecycleNote = { paused: '休止中', done: '完了' } as const;

/**
 * HOMEの「目標」の欄。本人が置いた期間のある目標ごとに、残りの日数と、結んだプロジェクトのうち直近14日に動いたものの数、
 * 結んだプロジェクトの今の節目を並べる。目標がなければ空。記録の不正はerrorsへ足す（欄は作らない）。
 * 目標があるときは、どの目標にも結んでいない進行中のプロジェクトの件数を1行で添える。
 */
export async function goalSection(config: HubConfig, vault: Vault, errors: string[], { clock, projects }: { clock: Date; projects: Project[] }): Promise<string> {
  let read: Awaited<ReturnType<typeof readGoals>>;
  try { read = await readGoals(vault); } catch { errors.push('- 目標の記録を走査できません（`ctx doctor`で確かめてください）'); return ''; }
  for (const path of read.problems) errors.push(`- [目標の記録が不正です](${path})`);
  const goals = latestGoals(read.records)?.goals ?? [];
  if (!goals.length) return '';
  const today = localDate(clock, config.timezone);
  let milestones: ProjectMilestonesRecord[] = [];
  try { milestones = (await readProjectMilestones(vault)).records; } catch { /* 節目を読めなくても目標の欄は作る（不正は「失敗と競合」に示す）。 */ }
  const summaries = goalSummaries(goals, projects, await goalActivity(vault, goals, projects), clock, config.timezone);
  const lines: string[] = [];
  for (const [n, s] of summaries.entries()) {
    lines.push(`- ${n + 1}. ${clip(s.goal.title, 40)} — ${goalSummaryLabel(s)}（${s.goal.start}〜${s.goal.end}） / ${s.goal.id}`);
    if (s.goal.done_when) lines.push(`  - 達成の目安: ${plain(s.goal.done_when)}`);
    for (const p of s.projects) {
      let milestone = '';
      if (p.lifecycle === 'active') try {
        const list = await readNowItems(vault, p.id), summary = list ? milestoneSummary(latestMilestones(milestones, p.id)?.milestones ?? [], list.items, today) : null;
        if (summary) milestone = `・${plain(milestoneSummaryLabel(summary))}`;
      } catch { /* 項目一覧を読めないプロジェクトは節目を添えない（不正は「次の一手」の欄で示す）。 */ }
      const state = p.lifecycle !== 'active' ? lifecycleNote[p.lifecycle] : p.moved ? `${p.latest ? `${localDate(p.latest, config.timezone)}に` : ''}動いた` : `${GOAL_QUIET_DAYS}日動いていない`;
      lines.push(`  - [${plain(p.title)}](10_projects/${p.id}/project.md)（${state}${milestone}）`);
    }
  }
  const ended = summaries.filter(s => s.phase === 'ended').length, done = summaries.filter(s => s.phase !== 'ended' && s.allDone).length, quiet = summaries.filter(s => s.quiet).length;
  const notes = [ended ? `期間が終わった目標が${ended}件あります。アプリの目標で、達成・持ち越す（期間を延ばす）・やめるを選んでください（CLIでは達成・やめるは\`ctx goal --close\`、持ち越すは\`ctx goal --edit N --end\`）。` : '', done ? `結んだプロジェクトがすべて完了した目標が${done}件あります。達成にするなら目標を閉じてください。` : '', quiet ? `結んだプロジェクトがどれも${GOAL_QUIET_DAYS}日動いていない目標が${quiet}件あります。` : ''].filter(Boolean).join('');
  const unlinked = unlinkedProjects(goals, projects).length;
  return `## 目標（${goals.length}件）\n本人が置いた期間のある目標です。「動いた」は結んだ進行中のプロジェクトのメモ・作業要約・定例の完了で数えます（休止・完了したプロジェクトは数えません）。${notes}\n${lines.join('\n')}${unlinked ? `\n- どの目標にも結んでいない進行中のプロジェクト: ${unlinked}件` : ''}`;
}
