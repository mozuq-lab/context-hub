import { z } from 'zod';
import { GOAL_QUIET_DAYS, goalActivity, goalQuietText, goalSummaries, latestGoals, readGoals, type Goal } from '../goals.js';
import { scheduleDateSchema } from '../item-schedules.js';
import { listText } from '../markdown-text.js';
import { ROWS_MAX, defineStage, type DigestContext } from './shared.js';

/**
 * 見直す目標。endedは期間が終わったもの（達成・持ち越す・やめるを選ぶ）、all_doneは結んだプロジェクトがすべて完了したもの（達成にできる）、quietは期間中で、結んだ進行中のプロジェクトがどれも goal_quiet_days 日動いていないもの。
 * activeは進行中の結んだプロジェクトの数、movedはそのうち動いたものの数、all_doneは結んだプロジェクトがすべて完了したこと。
 */
const goalRowSchema = z.object({ goal_id: z.string(), title: z.string(), start: scheduleDateSchema, end: scheduleDateSchema, days_left: z.number().int(), active: z.number().int().nonnegative(), moved: z.number().int().nonnegative(), all_done: z.boolean(), ended: z.boolean(), quiet: z.boolean() }).strict();
type GoalRow = z.infer<typeof goalRowSchema>;

/** 3. 見直す目標（期間が終わったもの・結んだプロジェクトがすべて完了したもの・結んだプロジェクトが動いていないもの。目標の並びの順）。1件でもあるときだけある。 */
export const goalsStage = defineStage({
  fields: { goals: z.array(goalRowSchema).max(ROWS_MAX).optional(), goal_quiet_days: z.number().int().min(1).optional() },
  async collect({ config, vault, now, projects }) {
    // 記録を読めなくても一覧は作る（不正な記録はHOMEとdoctorで示す）。
    let goalList: Goal[] = [];
    try { goalList = latestGoals((await readGoals(vault)).records)?.goals ?? []; } catch { /* 上のとおり。 */ }
    const rows: GoalRow[] = goalList.length ? goalSummaries(goalList, projects, await goalActivity(vault, goalList, projects), now, config.timezone)
      .filter(s => s.phase === 'ended' || s.allDone || s.quiet)
      .map(s => ({ goal_id: s.goal.id, title: s.goal.title, start: s.goal.start, end: s.goal.end, days_left: s.daysLeft, active: s.active, moved: s.moved, all_done: s.allDone, ended: s.phase === 'ended', quiet: s.quiet })) : [];
    return { finish: () => rows.length ? { goals: rows, goal_quiet_days: GOAL_QUIET_DAYS } : {} };
  },
});

export function goalsDigest(list: { goals?: GoalRow[] | undefined; goal_quiet_days?: number | undefined }, _d: DigestContext): string[] {
  if (!list.goals?.length) return [];
  return [`   - 見直す目標（${list.goals.length}件。期間が終わった目標は達成・持ち越す（期間を延ばす）・やめるを選び、結んだプロジェクトがすべて完了した目標は達成にするかを決め、動いていない目標は結んだプロジェクトの次の一手を確かめる）:`,
    ...list.goals.map(g => `     - ${listText(g.title)}（${g.ended ? `期間が終わりました（${g.end}）${g.all_done ? '・結んだプロジェクトはすべて完了' : ''}` : `残り${g.days_left}日・${g.all_done ? '結んだプロジェクトはすべて完了' : goalQuietText(g.active, list.goal_quiet_days ?? GOAL_QUIET_DAYS)}`}）`)];
}
