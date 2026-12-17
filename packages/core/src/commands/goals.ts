import { Option } from 'commander';
import { rebuildDashboard } from '../dashboard.js';
import { GOALS_MAX, GOAL_DONE_WHEN_CHARS, GOAL_NOTE_CHARS, GOAL_SPAN_DAYS_MAX, GOAL_TITLE_CHARS, goalActivity, goalOutcomes, goalSummaries, goalSummaryLabel, latestGoals, readGoals, setGoals, unlinkedProjects, type GoalClose, type GoalDraft, type GoalOutcome } from '../goals.js';
import { readProjects } from '../projects.js';
import { todayIn } from '../item-schedules.js';
import { Vault } from '../storage.js';
import { collect, output, type RegisterCommand } from '../cli-shared.js';

/** goal: 期間のある目標（複数のプロジェクトを束ねる上位の意図）を見る・本人が置く・閉じる。 */
export const registerGoal: RegisterCommand = (program, config) => {
  program.command('goal').description(`期間のある目標（${GOALS_MAX}件まで。期間は${GOAL_SPAN_DAYS_MAX}日以内）を見る・本人が置く・閉じる。進行中のプロジェクトを結び、HOMEと週次レビューに結んだプロジェクトの動きと残りの日数を出す。AIは目標を作らず、閉じない`)
    .option('--add <title>', `目標を足す（名前。${GOAL_TITLE_CHARS}文字以内。--endと--projectが必要）`)
    .option('--edit <goal>', '目標を書き直す（目標のIDか、1からの番号。--title・--done-when・--start・--endと一緒に。終了日を延ばすと持ち越しになる）')
    .option('--link <goal>', '目標にプロジェクトを結ぶ（--projectと一緒に。新しく結べるのは進行中のプロジェクトだけ）')
    .option('--unlink <goal>', '目標からプロジェクトを外す（--projectと一緒に）')
    .option('--close <goal>', '目標を閉じる（--outcomeと一緒に。経緯に載る）')
    .option('--remove <goal>', '目標を外す（置いたのが誤りだったとき。経緯には載らない）')
    .option('--title <text>', '新しい名前')
    .option('--done-when <text>', `達成の目安（${GOAL_DONE_WHEN_CHARS}文字以内。noneで外す）`)
    .option('--start <date>', '開始日（YYYY-MM-DD。足すときの既定は今日）')
    .option('--end <date>', '終了日（YYYY-MM-DD）')
    .option('--project <id>', '結ぶ・外すプロジェクト（繰り返して複数可）', collect, [])
    .addOption(new Option('--outcome <outcome>', '閉じるときの結果（achieved: 達成・dropped: やめる）').choices([...goalOutcomes]))
    .option('--note <text>', `閉じるときのひとこと（${GOAL_NOTE_CHARS}文字以内）`)
    .option('--confirm', '目標を確認した本人による変更（変えるときに必要）')
    .action(async opts => {
      const c = await config(), vault = new Vault(c), projects = await readProjects(c);
      const actions = ['add', 'edit', 'link', 'unlink', 'close', 'remove'].filter(k => opts[k] !== undefined);
      if (actions.length > 1) throw new Error('目標の変更は1つずつ指定してください');
      const latest = latestGoals((await readGoals(vault)).records), current = latest?.goals ?? [];
      if (!actions.length) {
        const clock = new Date(), summaries = goalSummaries(current, projects, await goalActivity(vault, current, projects), clock, c.timezone);
        output({ goalsId: latest?.id ?? null, today: todayIn(c.timezone, clock), goals: summaries.map((s, n) => ({ number: n + 1, ...s.goal, phase: s.phase, days_left: s.daysLeft, summary: goalSummaryLabel(s), projects: s.projects, quiet: s.quiet })), unlinked: unlinkedProjects(current, projects).map(p => p.id) });
        return;
      }
      if (!opts.confirm) throw new Error('目標を変えるときは--confirmを指定してください');
      const action = actions[0]!, ids = opts.project as string[];
      if (['link', 'unlink'].includes(action) !== ids.length > 0 && action !== 'add') throw new Error('--projectは--add・--link・--unlinkと一緒に指定してください');
      if (action !== 'close' && (opts.outcome !== undefined || opts.note !== undefined)) throw new Error('--outcomeと--noteは--closeと一緒に指定してください');
      if (!['add', 'edit'].includes(action) && ['title', 'doneWhen', 'start', 'end'].some(k => opts[k] !== undefined)) throw new Error('--title・--done-when・--start・--endは--addか--editと一緒に指定してください');
      const pick = (ref: string) => {
        const found = /^\d+$/.test(ref) ? current[Number(ref) - 1] : current.find(g => g.id === ref);
        if (!found) throw new Error(`目標が見つかりません: ${ref}（ctx goal で番号とIDを確かめてください）`);
        return found;
      };
      const drafts: GoalDraft[] = current.map(g => ({ id: g.id, title: g.title, doneWhen: g.done_when ?? null, start: g.start, end: g.end, projectIds: [...g.project_ids] }));
      const closed: GoalClose[] = [];
      const apply = (d: GoalDraft) => {
        if (opts.title !== undefined) d.title = String(opts.title).normalize('NFC');
        if (opts.doneWhen !== undefined) d.doneWhen = opts.doneWhen === 'none' ? null : String(opts.doneWhen);
        if (opts.start !== undefined) d.start = String(opts.start);
        if (opts.end !== undefined) d.end = String(opts.end);
      };
      if (action === 'add') {
        if (opts.end === undefined || !ids.length) throw new Error('足す目標には--endと--projectが必要です');
        const d: GoalDraft = { title: String(opts.add).normalize('NFC'), start: todayIn(c.timezone), end: String(opts.end), projectIds: [...new Set(ids)] };
        apply(d); drafts.push(d);
      } else {
        const target = pick(String(opts[action])), d = drafts[current.indexOf(target)]!;
        if (action === 'edit') apply(d);
        else if (action === 'link') d.projectIds = [...new Set([...d.projectIds, ...ids])];
        else if (action === 'unlink') {
          if (ids.some(id => !d.projectIds.includes(id))) throw new Error('結んでいないプロジェクトは外せません（結んだプロジェクトは記録のままのIDで指定します）');
          d.projectIds = d.projectIds.filter(id => !ids.includes(id));
        } else {
          drafts.splice(current.indexOf(target), 1);
          if (action === 'close') {
            if (opts.outcome === undefined) throw new Error('閉じるときは--outcomeを指定してください（achieved: 達成・dropped: やめる）');
            closed.push({ id: target.id, outcome: opts.outcome as GoalOutcome, ...(opts.note !== undefined ? { note: String(opts.note) } : {}) });
          }
        }
      }
      const result = await setGoals(c, { base: latest?.id ?? null, goals: drafts, ...(closed.length ? { closed } : {}), decidedAt: new Date().toISOString(), source: 'cli' });
      await rebuildDashboard(c);
      output(result);
    });
};
