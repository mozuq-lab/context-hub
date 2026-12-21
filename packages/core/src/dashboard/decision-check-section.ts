import { DECISION_CHECK_HOME_LIMIT, decidedText, elapsedLabel, readDueDecisionChecks, type DecisionCheckView } from '../item-decision-checks.js';
import { todayIn } from '../item-schedules.js';
import { mergeTargets } from '../projects.js';
import type { Vault } from '../storage.js';
import type { HubConfig, Project } from '../types.js';
import { clipText } from '../markdown-text.js';
import { plain } from './shared.js';

/** 答え合わせの1行の文（「「直接渡す」にした（2026-09-21・3か月前）」）。 */
export const decisionCheckRowText = (v: DecisionCheckView, today: string): string => `${decidedText(v, t => clipText(t, 60, x => x))}（${v.resolvedOn}・${elapsedLabel(v.resolvedOn, today)}前${v.outcome === 'unsure' ? '・前回は「まだ分からない」' : ''}）`;

/**
 * HOMEの「答え合わせ」の欄。本人が解決にしたときに答え合わせの日を付けた項目のうち、その日が来たもの（今日以前で、まだ答えていないもの）。
 * 答え合わせの日の古い順に{@link DECISION_CHECK_HOME_LIMIT}件まで並べ、残りは件数だけ示す。なければ空。記録の不正はerrorsへ足す（欄は作らない）。
 */
export async function decisionCheckSection(config: HubConfig, vault: Vault, errors: string[], { clock, projects }: { clock: Date; projects: Project[] }): Promise<string> {
  let read: Awaited<ReturnType<typeof readDueDecisionChecks>>;
  try { read = await readDueDecisionChecks(config, vault, clock); } catch (error) { errors.push(`- ${plain(error instanceof Error && error.message.startsWith('答え合わせに使う') ? error.message.split(':')[0]! : '答え合わせの記録を走査できません')}（\`ctx doctor\`で確認してください）`); return ''; }
  for (const path of read.problems) errors.push(`- [答え合わせの記録が不正です](${path})`);
  if (!read.due.length) return '';
  const today = todayIn(config.timezone, clock), merged = mergeTargets(projects), titles = new Map(projects.map(p => [p.id, p.title]));
  const rows = read.due.slice(0, DECISION_CHECK_HOME_LIMIT).map(v => {
    const id = merged.get(v.projectId) ?? v.projectId;
    return `- [${plain(titles.get(id) ?? id)}](10_projects/${id}/HISTORY.md): ${plain(decisionCheckRowText(v, today))}どうだった？ / ${v.resolution}`;
  });
  const more = read.due.length > DECISION_CHECK_HOME_LIMIT ? `\n- ほか${read.due.length - DECISION_CHECK_HOME_LIMIT}件（アプリのホームか\`ctx item decision-check list\`で確認できます）` : '';
  return `## 答え合わせ（${read.due.length}件）\n解決にしたときに本人が「答え合わせの日」を付けた決めごとです。アプリのホームで「よかった・まずかった・まだ分からない」を選んでひとことを残してください。CLIでは\`ctx item decision-check answer <解決の記録ID> --good|--bad|--unsure <YYYY-MM-DD> --confirm\`です。\n${rows.join('\n')}${more}`;
}
