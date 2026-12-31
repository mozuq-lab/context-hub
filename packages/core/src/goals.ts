import { z } from 'zod';
import { ulid } from 'ulid';
import { isDeepStrictEqual } from 'node:util';
import { Vault } from './storage.js';
import { ProjectChangeError, mergeTargets, projectIdSchema, readProjects } from './projects.js';
import { lifecycleOf } from './project-status.js';
import { scheduleDateSchema } from './item-schedules.js';
import type { HubConfig, Project } from './types.js';
import { type DayRule, localDate } from './day-rule.js';

/**
 * 期間のある目標。本人が「この3か月ほどで何を進めたいか」を3件まで置き、進行中のプロジェクトを結ぶ（複数のプロジェクトをまたぐ上位の意図）。
 * 記録（90_system/goals/GLS-*.json）は、そのときの目標の並びの全体を1件に書く。最後の記録が効く（懸念・節目と同じく、確かめた並び（base）に結び付けて置き換える）。
 * 目標のID（GL-*）は、書き直し・並べ替え・期間の延長で変わらない。「達成」「やめる」を選んだ目標は並びから外し、その記録のclosedに残す（経緯に載せるため）。
 * 何も選ばずに外した目標は、置いたのが誤りだったとしてclosedに残さない。
 * 結んだプロジェクトは記録のままのIDで持ち、読むときに統合先へ読み替える（統合を取り消すと元に戻る）。
 * 「動いた」は既存の停滞の判定と同じ（NOWの最終根拠・定例の完了・項目の完了・現在地の記入の最も新しいもの）。モデルは使わない。
 * AIは目標を作らない・閉じない。目標はNOW.mdにも整理用のモデルにも渡さない。
 */
export const GOALS_MAX = 3;
export const GOAL_TITLE_CHARS = 40;
export const GOAL_DONE_WHEN_CHARS = 80;
export const GOAL_NOTE_CHARS = 200;
/** 1つの目標に結べるプロジェクトの数。 */
export const GOAL_PROJECTS_MAX = 10;
/** 期間（開始日から終了日まで）の上限の日数（6か月ほど）。 */
export const GOAL_SPAN_DAYS_MAX = 183;
/** 結んだプロジェクトがこの日数どれも動いていない目標を、週次レビューに出す（プロジェクトごとの「動いた」もこの日数で数える）。 */
export const GOAL_QUIET_DAYS = 14;
export const goalOutcomes = ['achieved', 'dropped'] as const;
export type GoalOutcome = typeof goalOutcomes[number];
export const goalOutcomeLabels: Record<GoalOutcome, string> = { achieved: '達成', dropped: 'やめる' };
export const goalIdSchema = z.string().regex(/^GL-[0-9A-HJKMNP-TV-Z]{26}$/);
export const goalsRecordIdSchema = z.string().regex(/^GLS-[0-9A-HJKMNP-TV-Z]{26}$/);
const lineText = (label: string, max: number) => z.string().min(1, `${label}が空です`).max(max, `${label}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, `${label}は1行で書いてください（制御文字は使えません）`).refine(v => v.trim() === v, `${label}の前後に空白は付けられません`);
export const goalTitleSchema = lineText('目標の名前', GOAL_TITLE_CHARS);
export const goalDoneWhenSchema = lineText('達成の目安', GOAL_DONE_WHEN_CHARS);
export const goalNoteSchema = z.string().min(1, 'ひとことが空です').max(GOAL_NOTE_CHARS, `ひとことは${GOAL_NOTE_CHARS}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, 'ひとことは1行で書いてください（制御文字は使えません）').refine(v => v.trim() === v, 'ひとことの前後に空白は付けられません');
const DAY = 86_400_000;
/** 開始日から終了日までの日数（同じ日は0）。 */
export const goalSpanDays = (start: string, end: string) => Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY);
const spanOk = (g: { start: string; end: string }) => g.start <= g.end && goalSpanDays(g.start, g.end) <= GOAL_SPAN_DAYS_MAX;
const spanMessage = `期間は開始日から終了日までにし、${GOAL_SPAN_DAYS_MAX}日（6か月ほど）以内にしてください`;
const uniqueProjects = (ids: string[]) => new Set(ids).size === ids.length;
export const goalProjectIdsSchema = z.array(projectIdSchema).min(1, 'プロジェクトを1つ以上結んでください').max(GOAL_PROJECTS_MAX).refine(uniqueProjects, '同じプロジェクトを2回結んでいます');
/** 1つの目標。sinceは置いた日。project_idsは結んだプロジェクト（記録のままのID）。 */
export const goalSchema = z.object({
  id: goalIdSchema, title: goalTitleSchema, done_when: goalDoneWhenSchema.optional(), start: scheduleDateSchema, end: scheduleDateSchema,
  project_ids: goalProjectIdsSchema, since: scheduleDateSchema,
}).strict().refine(spanOk, spanMessage);
export type Goal = z.infer<typeof goalSchema>;
/** この記録で閉じた目標（閉じたときの内容・選んだ結果・ひとこと・閉じた日）。 */
export const closedGoalSchema = z.object({
  id: goalIdSchema, title: goalTitleSchema, done_when: goalDoneWhenSchema.optional(), start: scheduleDateSchema, end: scheduleDateSchema,
  project_ids: goalProjectIdsSchema, outcome: z.enum(goalOutcomes), note: goalNoteSchema.optional(), on: scheduleDateSchema,
}).strict();
export type ClosedGoal = z.infer<typeof closedGoalSchema>;
/** baseは、この並びにする前に効いていた記録のID（初めての記録はnull）。 */
export const goalsRecordSchema = z.object({
  schema_version: z.literal(1), id: goalsRecordIdSchema, goals: z.array(goalSchema).max(GOALS_MAX), closed: z.array(closedGoalSchema).max(GOALS_MAX), base: goalsRecordIdSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), changed_at: z.string().datetime({ offset: true }),
}).strict()
  .refine(r => new Set([...r.goals, ...r.closed].map(g => g.id)).size === r.goals.length + r.closed.length, '同じ目標が2回あります');
export type GoalsRecord = z.infer<typeof goalsRecordSchema>;
export const goalsDir = '90_system/goals';
const recordPath = (id: string) => `${goalsDir}/${id}.json`;

export const goalRefusalCauses = ['missing', 'duplicate', 'project-missing', 'project-not-active'] as const;
export type GoalReason = { code: 'goal-refused'; cause: typeof goalRefusalCauses[number] };
export function goalMessage(reason: GoalReason): string {
  switch (reason.cause) {
    case 'missing': return '選んだ目標がありません。別の端末などで閉じられた可能性があります。同期して今の目標を確かめてから、もう一度操作してください。';
    case 'duplicate': return '同じ名前の目標が2つあります。名前を変えてから、もう一度操作してください。';
    case 'project-missing': return '結ぼうとしたプロジェクトが見つかりません。同期して今のプロジェクトを確かめてから、もう一度操作してください。';
    case 'project-not-active': return '新しく結べるのは進行中のプロジェクトだけです。休止・完了・統合済みのプロジェクトは結べません。';
  }
}
/** 目標の依頼を、理由を付けて断る（同じ内容で送り直しても結果は同じ）。 */
export class GoalError extends Error {
  constructor(readonly reason: GoalReason) { super(goalMessage(reason)); this.name = 'GoalError'; }
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEの生成は止めず、HOMEとdoctorで示す。 */
export async function readGoals(vault: Vault): Promise<{ records: GoalsRecord[]; problems: string[] }> {
  const records: GoalsRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(goalsDir)) {
    if (!/^90_system\/goals\/GLS-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = goalsRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== recordPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
/** 今効いている記録（最後の記録）。記録がなければundefined。 */
export const latestGoals = (records: readonly GoalsRecord[]): GoalsRecord | undefined => records.at(-1);

/** 依頼で送る1つの目標。idは今ある目標を指し、省くと新しい目標になる。doneWhenを省く・nullにすると達成の目安を外す。 */
export interface GoalDraft { id?: string; title: string; doneWhen?: string | null; start: string; end: string; projectIds: string[] }
export interface GoalClose { id: string; outcome: GoalOutcome; note?: string | null }
export interface GoalsRequest {
  base: string | null; goals: GoalDraft[]; closed?: GoalClose[];
  /** 本人が操作した日時（置いた日・閉じた日を決める。今より先なら今）。 */ decidedAt: string;
  source: string; sourceEventId?: string;
}
export interface GoalsResult { goalsId: string; goalIds: string[]; deduped: boolean }
export const goalDraftSchema = z.object({
  id: goalIdSchema.optional(), title: goalTitleSchema, doneWhen: goalDoneWhenSchema.nullable().optional(), start: scheduleDateSchema, end: scheduleDateSchema, projectIds: goalProjectIdsSchema,
}).strict().refine(spanOk, spanMessage);
export const goalCloseSchema = z.object({ id: goalIdSchema, outcome: z.enum(goalOutcomes), note: goalNoteSchema.nullable().optional() }).strict();
const requestSchema = z.object({
  base: goalsRecordIdSchema.nullable(), goals: z.array(goalDraftSchema).max(GOALS_MAX), closed: z.array(goalCloseSchema).max(GOALS_MAX).optional(),
  decidedAt: z.string().refine(v => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)), 'タイムゾーン付き日時が必要です'),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();
/** 名前の重なりの比べ方（NFKC・小文字・前後の空白）。 */
const titleKey = (text: string) => text.normalize('NFKC').trim().toLowerCase();

/**
 * 目標の並びの全体を、本人が確かめた並び（base）に結び付けて置き換える（空の並びはすべて外す）。
 * 追加・書き直し・期間の変更（持ち越す）・プロジェクトを結ぶ・外す・並べ替え・閉じる（達成・やめる）・外す（誤り）を1つの依頼で扱う。
 * 今の記録がbaseと違えば断る（project-change-refused: changed）。今と同じ並びは断る（unchanged）。
 * 新しく結ぶプロジェクトは、あって進行中で統合されていないものだけ（前から結んでいたものは、休止・完了・統合の後もそのまま残せる）。
 */
export async function setGoals(config: HubConfig, request: GoalsRequest): Promise<GoalsResult> {
  const r = requestSchema.parse(request), vault = new Vault(config), closes = r.closed ?? [];
  const on = localDate(new Date(Math.min(Date.parse(r.decidedAt), Date.now())), config);
  return vault.withLock(async () => {
    const { records } = await readGoals(vault);
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.base !== r.base || previous.goals.length !== r.goals.length || previous.closed.length !== closes.length) throw new Error('同じ受付IDで別の目標の変更が記録されています');
        return { goalsId: previous.id, goalIds: previous.goals.map(g => g.id), deduped: true };
      }
    }
    const latest = latestGoals(records), current = latest?.goals ?? [];
    if ((latest?.id ?? null) !== r.base) throw new ProjectChangeError('changed', '目標は、確かめた後に別の端末などで変わっています。同期して今の目標を確かめてから、もう一度操作してください');
    const known = new Map(current.map(g => [g.id, g]));
    const kept = r.goals.flatMap(g => g.id === undefined ? [] : [g.id]), closing = closes.map(g => g.id);
    if ([...kept, ...closing].some(id => !known.has(id))) throw new GoalError({ code: 'goal-refused', cause: 'missing' });
    if (new Set([...kept, ...closing]).size !== kept.length + closing.length) throw new Error('同じ目標を2回指定しています');
    if (new Set(r.goals.map(g => titleKey(g.title))).size !== r.goals.length) throw new GoalError({ code: 'goal-refused', cause: 'duplicate' });
    const projects = await readProjects(config), byId = new Map(projects.map(p => [p.id, p])), merged = mergeTargets(projects);
    for (const g of r.goals) {
      // 今結んでいるID（統合されたものは統合先でも、統合元でも）は、新しく結ぶものとみなさない（統合先が休止・完了でも、ほかの変更を断らない）。
      const raw = g.id === undefined ? [] : known.get(g.id)!.project_ids, before = new Set([...raw, ...raw.map(id => merged.get(id) ?? id)]);
      for (const id of g.projectIds) {
        if (before.has(id) || before.has(merged.get(id) ?? id)) continue;
        const project = byId.get(id);
        if (!project) throw new GoalError({ code: 'goal-refused', cause: 'project-missing' });
        if (merged.has(id) || lifecycleOf(project) !== 'active') throw new GoalError({ code: 'goal-refused', cause: 'project-not-active' });
      }
    }
    const next: Goal[] = r.goals.map(g => {
      const before = g.id === undefined ? undefined : known.get(g.id), doneWhen = g.doneWhen?.normalize('NFC');
      return { id: g.id ?? `GL-${ulid()}`, title: g.title.normalize('NFC'), ...(doneWhen ? { done_when: doneWhen } : {}), start: g.start, end: g.end, project_ids: g.projectIds, since: before?.since ?? on };
    });
    const closed: ClosedGoal[] = closes.map(x => {
      const g = known.get(x.id)!, note = x.note?.normalize('NFC');
      return { id: g.id, title: g.title, ...(g.done_when ? { done_when: g.done_when } : {}), start: g.start, end: g.end, project_ids: g.project_ids, outcome: x.outcome, ...(note ? { note } : {}), on };
    });
    const unchanged = !closed.length && r.goals.every(g => g.id !== undefined) && isDeepStrictEqual(next, current);
    if (unchanged && r.sourceEventId && latest) return { goalsId: latest.id, goalIds: current.map(g => g.id), deduped: true };
    if (unchanged) throw new ProjectChangeError('unchanged', next.length ? '目標は今と同じです' : '外す目標はありません');
    const record: GoalsRecord = {
      schema_version: 1, id: `GLS-${ulid()}`, goals: next, closed, base: latest?.id ?? null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), changed_at: new Date().toISOString(),
    };
    goalsRecordSchema.parse(record);
    if (!await vault.create(recordPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('目標の記録が競合しました');
    return { goalsId: record.id, goalIds: next.map(g => g.id), deduped: false };
  });
}

/** 結んだプロジェクトを、統合先へ読み替えて並べる（重なりは1つに、見つからないIDは除く）。 */
export function goalProjectIds(goal: Pick<Goal, 'project_ids'>, projects: readonly Project[]): string[] {
  const merged = mergeTargets([...projects]), ids = new Set(projects.map(p => p.id)), out: string[] = [];
  for (const raw of goal.project_ids) {
    const id = merged.get(raw) ?? raw;
    if (ids.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 目標の期間の状態。upcomingは始まる前、activeは期間中、endedは終了日を過ぎた。 */
export type GoalPhase = 'upcoming' | 'active' | 'ended';
export const goalPhase = (g: Pick<Goal, 'start' | 'end'>, today: string): GoalPhase => today < g.start ? 'upcoming' : today > g.end ? 'ended' : 'active';
/** 終了日までの日数（今日が終了日なら0、過ぎていれば負）。 */
export const goalDaysLeft = (g: Pick<Goal, 'end'>, today: string) => goalSpanDays(today, g.end);
/** 結んだプロジェクト1つの状態。movedは直近{@link GOAL_QUIET_DAYS}日に動いたか（進行中のプロジェクトだけ。それ以外はnull）。 */
export interface GoalProjectState { id: string; title: string; lifecycle: 'active' | 'paused' | 'done'; latest: string | null; moved: boolean | null }
export interface GoalSummary {
  goal: Goal; phase: GoalPhase; daysLeft: number; projects: GoalProjectState[];
  /** 進行中の結んだプロジェクトの数と、そのうち動いたものの数。 */ active: number; moved: number;
  /** 結んだプロジェクトがすべて完了した。 */ allDone: boolean;
  /** 期間中で、置いてから{@link GOAL_QUIET_DAYS}日以上たち、進行中の結んだプロジェクトがあり、どれも直近{@link GOAL_QUIET_DAYS}日動いていない。 */ quiet: boolean;
}
/**
 * 目標ごとのまとめ（モデルは使わない）。activityはプロジェクトの最後に動いた日時（NOWの最終根拠・定例の完了・項目の完了・現在地の記入の最も新しいもの。なければundefined）。
 * 休止・完了したプロジェクトは結んだまま、動きの数からは外す。
 */
export function goalSummaries(goals: readonly Goal[], projects: readonly Project[], activity: ReadonlyMap<string, string | undefined>, clock: Date, rule: DayRule): GoalSummary[] {
  const today = localDate(clock, rule), since = clock.getTime() - GOAL_QUIET_DAYS * DAY;
  return goals.map(goal => {
    const states: GoalProjectState[] = goalProjectIds(goal, projects).map(id => {
      const project = projects.find(p => p.id === id)!, lifecycle = lifecycleOf(project), latest = activity.get(id) ?? null;
      return { id, title: project.title, lifecycle, latest, moved: lifecycle === 'active' ? latest !== null && Date.parse(latest) >= since : null };
    });
    const active = states.filter(s => s.lifecycle === 'active').length, moved = states.filter(s => s.moved).length, phase = goalPhase(goal, today);
    return { goal, phase, daysLeft: goalDaysLeft(goal, today), projects: states, active, moved, allDone: states.length > 0 && states.every(s => s.lifecycle === 'done'), quiet: phase === 'active' && active > 0 && moved === 0 && goalSpanDays(goal.since, today) >= GOAL_QUIET_DAYS };
  });
}
/** 進行中の結んだプロジェクトがどれも動いていないことの言い方（「結んだプロジェクトは14日動いていない」「結んだ3プロジェクトはどれも14日動いていない」）。 */
export const goalQuietText = (active: number, days = GOAL_QUIET_DAYS) => active === 1 ? `結んだプロジェクトは${days}日動いていない` : `結んだ${active}プロジェクトはどれも${days}日動いていない`;
/** 目標の1行のまとめ（「残り41日・結んだ3プロジェクトのうち14日で動いたのは1つ」）。 */
export function goalSummaryLabel(s: GoalSummary): string {
  const when = s.phase === 'ended' ? `期間が終わりました（${s.goal.end}）` : s.phase === 'upcoming' ? `${s.goal.start}から` : s.daysLeft === 0 ? '今日まで' : `残り${s.daysLeft}日`;
  const motion = s.allDone ? '結んだプロジェクトはすべて完了' : s.active === 0 ? '進行中の結んだプロジェクトなし' : s.moved === 0 ? goalQuietText(s.active)
    : s.active === 1 ? `結んだプロジェクトは${GOAL_QUIET_DAYS}日以内に動いた` : `結んだ${s.active}プロジェクトのうち${GOAL_QUIET_DAYS}日で動いたのは${s.moved}つ`;
  return `${when}・${motion}`;
}
/** どの目標にも結んでいない、進行中（統合されていない）のプロジェクト（期間が終わって閉じていない目標に結んだものも、結んでいるとみなす）。 */
export function unlinkedProjects(goals: readonly Goal[], projects: readonly Project[]): Project[] {
  const merged = mergeTargets([...projects]), linked = new Set(goals.flatMap(g => goalProjectIds(g, projects)));
  return projects.filter(p => !merged.has(p.id) && lifecycleOf(p) === 'active' && !linked.has(p.id));
}
/** 結んだプロジェクトの最後に動いた日時を読む（HOME・週次レビュー・CLIで共通）。 */
export async function goalActivity(vault: Vault, goals: readonly Goal[], projects: readonly Project[]): Promise<Map<string, string | undefined>> {
  const { projectActivity } = await import('./views.js');
  const out = new Map<string, string | undefined>();
  for (const id of new Set(goals.flatMap(g => goalProjectIds(g, projects)))) out.set(id, (await projectActivity(vault, id)).latest);
  return out;
}
