import { readHandoff, sharedDecisions } from '../work/handoff.js';
import type { Command } from 'commander';
import { Vault } from '../storage.js';
import { readProjects, resolveProject } from '../projects.js';
import { buildDecisions, decisionMarkNeedsItem, decisionText, readProjectDecisions, repeatText, setDecisionMark, type DecisionMarkAction } from '../decisions.js';
import { output, type RegisterCommand } from '../cli-shared.js';
import { todayIn } from '../day-rule.js';

/** decisions: 決めたことの一覧と、似た未解決への返事。 */
export const registerDecisions: RegisterCommand = (program, config) => {
  const decisions = program.command('decisions').description('決めたことの一覧: 選択肢から決めた・決めたことを書いた未解決と、答え合わせの日を付けて解決にした未解決を、選んだ案・理由・見送った案・答え合わせの結果と一緒に新しい順に示す');
  decisions.command('list [project]', { isDefault: true }).description('決めたことを表示する（記録は書かない）。プロジェクトを省くと、すべてのプロジェクトの件数と、前に決めた問いと似ている今の未解決を表示する')
    .option('--all', '後で決め直した前の結論と、ふつうに解決にしただけの未解決も表示する')
    .option('--json', 'JSONで表示する')
    .action(async (project: string | undefined, opts: { all?: boolean; json?: boolean }) => {
      const c = await config(), vault = new Vault(c), today = todayIn(c), projects = await readProjects(c), title = (id: string) => `${projects.find(p => p.id === id)?.title ?? id}（${id}）`;
      if (project !== undefined && !projects.some(p => p.id === project)) throw new Error('プロジェクトが見つかりません');
      const handoff = await readHandoff(c);
      if (handoff) {
        if ('notice' in handoff) { output(opts.json ? { updating: true, generation: null, notice: handoff.notice } : handoff.notice); return; }
        const work = handoff.select({ project_id: project === undefined ? undefined : resolveProject(projects, project) });
        const { generation, day, decisions } = work;
        output(opts.json ? { generation, day, decisions } : sharedDecisions(work));
        return;
      }
      if (project === undefined) {
        const { decisions: list, problems } = await buildDecisions(c, vault);
        if (opts.json) { output({ ...list, problems }); return; }
        output([
          ...(list.projects.length ? list.projects.map(p => `- ${title(p.project_id)}: 決めたこと ${p.total}件${p.redecided_total ? `・決め直した前の結論 ${p.redecided_total}件` : ''}・ふつうに解決 ${p.plain_total}件`) : ['決めたことはまだありません（未解決を、選択肢から決めるか、決めたことを書くか、答え合わせの日を付けて解決にすると載ります）。']),
          ...(list.repeats.length ? ['', '前に決めた問いと似ている未解決:', ...list.repeats.map(r => `- ${title(r.project_id)} 項目 ${r.item_key}\n  ${repeatText(r, today, true)} ${r.decision.resolution_id}`)] : []),
          ...problems.map(p => `注意: 読めない記録があります: ${p}`),
        ].join('\n'));
        return;
      }
      const found = await readProjectDecisions(c, vault, resolveProject(projects, project));
      if (opts.json) { output(opts.all ? found : { current: found.current, repeats: found.repeats }); return; }
      output([
        ...(found.current.length ? found.current.map(d => `- ${decisionText(d, true)} ${d.resolution_id}`) : ['決めたことはまだありません（未解決を、選択肢から決めるか、決めたことを書くか、答え合わせの日を付けて解決にすると載ります）。']),
        ...(opts.all && found.redecided.length ? ['', '決め直した前の結論:', ...found.redecided.map(d => `- ${decisionText(d, true)} ${d.resolution_id}`)] : []),
        ...(found.repeats.length ? ['', '前に決めた問いと似ている未解決:', ...found.repeats.map(r => `- 項目 ${r.item_key}\n  ${repeatText(r, today, true)} ${r.decision.resolution_id}`)] : []),
        ...(found.plain.length ? ['', opts.all ? 'ふつうに解決にした未解決（`ctx decisions mark`の--includeで加えられます）:' : `ほかに、ふつうに解決にした未解決が${found.plain.length}件あります（--allで表示します）。`, ...(opts.all ? found.plain.map(d => `- ${d.decided_on} ${d.question} ${d.resolution_id}`) : [])] : []),
      ].join('\n'));
    });
  mark(decisions, config);
};

function mark(decisions: Command, config: Parameters<RegisterCommand>[1]): void {
  decisions.command('mark <project-id> <resolution-id>').description('決めたことの一覧へ入れる・外す、または、前に決めた問いと似ている今の未解決に返事をする（どれか1つを指定する。「前の結論のまま」は item resolve）')
    .option('--include', 'ふつうに解決にした未解決を、決めたことに入れる')
    .option('--exclude', '決めたことの一覧から外す（解決の記録は変えない）')
    .option('--revisit <key>', 'この未解決で考え直す（決め直すと、前の結論に決め直した日が付く）')
    .option('--keep <key>', '考え直すのをやめる（前の結論のまま。この後、未解決を item resolve で解決にする）')
    .option('--different <key>', 'この未解決は別の問い（「前に決めています」を出さない）')
    .option('--confirm', '確認済みとして記録する')
    .action(async (project: string, resolution: string, opts: { include?: boolean; exclude?: boolean; revisit?: string; different?: string; keep?: string; confirm?: boolean }) => {
      const chosen = ([['include', opts.include], ['exclude', opts.exclude], ['revisit', opts.revisit], ['different', opts.different], ['keep', opts.keep]] as [DecisionMarkAction, string | boolean | undefined][]).filter(([, value]) => value !== undefined);
      if (chosen.length !== 1) throw new Error('--include・--exclude・--revisit・--different・--keep のどれか1つを指定してください');
      if (!opts.confirm) throw new Error('内容を確認し、--confirm を付けて実行してください');
      const [action, value] = chosen[0]!;
      output(await setDecisionMark(await config(), { projectId: project, resolutionId: resolution, action, ...(decisionMarkNeedsItem(action) ? { itemKey: value as string } : {}), source: 'cli' }));
    });
}
