import { z } from 'zod';
import { ulid } from 'ulid';
import { isDeepStrictEqual } from 'node:util';
import { Vault } from './storage.js';
import { ProjectChangeError, assertNotMerged, projectIdSchema, readProjects } from './projects.js';
import { localDate } from './happened.js';
import { scheduleDateSchema } from './item-schedules.js';
import type { HubConfig } from './types.js';

/**
 * プロジェクトの懸念（まだ起きていないが、起きたら困ること）。本人がプロジェクトに5件まで置き、決めた日に見直す。
 * 記録（90_system/project-concerns/PCN-*.json）は、そのときの見張っている懸念の並びの全体を1件に書く。プロジェクトごとに最後の記録が効く（節目・数字と同じ）。
 * 懸念のID（CN-*）は、書き直し・並べ替え・見直しで変わらない。見直しで「起きた」「もう心配ない」を選んだ懸念は並びから外し、
 * その記録のclosedに残す（経緯に載せるため）。何も選ばずに外した懸念は、置いたのが誤りだったとしてclosedに残さない。
 * 日付（置いた日・見直した日・閉じた日）は、本人が操作した日時（依頼のoccurred_at）の設定のタイムゾーンでの暦日。
 * AIは懸念を作らない・閉じない。懸念はNOW.mdにも整理用のモデルにも渡さない（節目・数字と同じ）。
 */
export const CONCERNS_MAX = 5;
export const CONCERN_TEXT_CHARS = 60;
export const CONCERN_SIGN_CHARS = 80;
export const CONCERN_PREP_CHARS = 80;
/** 重さ「大」の懸念を、この日数見直していなければ週次レビューに出す。 */
export const CONCERN_QUIET_DAYS = 30;
export const concernWeights = ['high', 'medium', 'low'] as const;
export type ConcernWeight = typeof concernWeights[number];
export const concernWeightLabels: Record<ConcernWeight, string> = { high: '大', medium: '中', low: '小' };
export const concernOutcomes = ['occurred', 'cleared'] as const;
export type ConcernOutcome = typeof concernOutcomes[number];
export const concernOutcomeLabels: Record<ConcernOutcome, string> = { occurred: '起きた', cleared: 'もう心配ない' };
export const concernIdSchema = z.string().regex(/^CN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const concernsRecordIdSchema = z.string().regex(/^PCN-[0-9A-HJKMNP-TV-Z]{26}$/);
const lineText = (label: string, max: number) => z.string().min(1, `${label}が空です`).max(max, `${label}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, `${label}は1行で書いてください（制御文字は使えません）`).refine(v => v.trim() === v, `${label}の前後に空白は付けられません`);
export const concernTextSchema = lineText('起きたら困ること', CONCERN_TEXT_CHARS);
export const concernSignSchema = lineText('兆し', CONCERN_SIGN_CHARS);
export const concernPrepSchema = lineText('備え', CONCERN_PREP_CHARS);
/**
 * 1つの懸念。signは何が見えたら危ないか、prepは起きたらどうするか、review_onは次に見直す日（どれも任意）。
 * sinceは置いた日、reviewed_onは最後に「まだある」と見直した日（見直していなければない）。
 */
export const concernSchema = z.object({
  id: concernIdSchema, text: concernTextSchema, sign: concernSignSchema.optional(), prep: concernPrepSchema.optional(), weight: z.enum(concernWeights),
  review_on: scheduleDateSchema.optional(), since: scheduleDateSchema, reviewed_on: scheduleDateSchema.optional(),
}).strict();
export type Concern = z.infer<typeof concernSchema>;
/** この記録で閉じた懸念（閉じたときの文と備え・選んだ結果・閉じた日）。 */
export const closedConcernSchema = z.object({
  id: concernIdSchema, text: concernTextSchema, prep: concernPrepSchema.optional(), weight: z.enum(concernWeights), outcome: z.enum(concernOutcomes), on: scheduleDateSchema,
}).strict();
export type ClosedConcern = z.infer<typeof closedConcernSchema>;
/** baseは、この並びにする前に効いていた記録のID（初めての記録はnull）。 */
export const projectConcernsRecordSchema = z.object({
  schema_version: z.literal(1), id: concernsRecordIdSchema, project_id: projectIdSchema,
  concerns: z.array(concernSchema).max(CONCERNS_MAX), closed: z.array(closedConcernSchema).max(CONCERNS_MAX), base: concernsRecordIdSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), changed_at: z.string().datetime({ offset: true }),
}).strict()
  .refine(r => new Set([...r.concerns, ...r.closed].map(c => c.id)).size === r.concerns.length + r.closed.length, '同じ懸念が2回あります');
export type ProjectConcernsRecord = z.infer<typeof projectConcernsRecordSchema>;
export const concernsDir = '90_system/project-concerns';
const recordPath = (id: string) => `${concernsDir}/${id}.json`;

export const concernRefusalCauses = ['missing', 'duplicate'] as const;
export type ConcernReason = { code: 'concern-refused'; cause: typeof concernRefusalCauses[number] };
export function concernMessage(reason: ConcernReason): string {
  return reason.cause === 'missing' ? '選んだ懸念がありません。別の端末などで閉じられた可能性があります。同期して今の懸念を確かめてから、もう一度操作してください。'
    : '同じ文の懸念が2つあります。文を変えてから、もう一度操作してください。';
}
/** 懸念の依頼を、理由を付けて断る（同じ内容で送り直しても結果は同じ）。 */
export class ConcernError extends Error {
  constructor(readonly reason: ConcernReason) { super(concernMessage(reason)); this.name = 'ConcernError'; }
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEの生成は止めず、HOMEとdoctorで示す。 */
export async function readProjectConcerns(vault: Vault): Promise<{ records: ProjectConcernsRecord[]; problems: string[] }> {
  const records: ProjectConcernsRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(concernsDir)) {
    if (!/^90_system\/project-concerns\/PCN-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = projectConcernsRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== recordPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
/** プロジェクトに今効いている記録（最後の記録）。記録がなければundefined。 */
export function latestConcerns(records: readonly ProjectConcernsRecord[], projectId: string): ProjectConcernsRecord | undefined {
  return records.filter(r => r.project_id === projectId).at(-1);
}

/**
 * 依頼で送る1つの懸念。idは今ある懸念を指し、省くと新しい懸念になる。reviewedは「まだある」と見直したこと（見直した日をその日にする）。
 * review_onを省く・nullにすると見直す日を外す。
 */
export interface ConcernDraft { id?: string; text: string; sign?: string | null; prep?: string | null; weight: ConcernWeight; reviewOn?: string | null; reviewed?: boolean }
export interface ConcernClose { id: string; outcome: ConcernOutcome }
export interface ProjectConcernsRequest {
  projectId: string; base: string | null; concerns: ConcernDraft[]; closed?: ConcernClose[];
  /** 本人が操作した日時（置いた日・見直した日・閉じた日を決める。今より先なら今）。 */ decidedAt: string;
  source: string; sourceEventId?: string;
}
export interface ProjectConcernsResult { projectId: string; concernsId: string; concernIds: string[]; deduped: boolean }
export const concernDraftSchema = z.object({
  id: concernIdSchema.optional(), text: concernTextSchema, sign: concernSignSchema.nullable().optional(), prep: concernPrepSchema.nullable().optional(),
  weight: z.enum(concernWeights), reviewOn: scheduleDateSchema.nullable().optional(), reviewed: z.boolean().optional(),
}).strict().refine(c => !c.reviewed || c.id !== undefined, '見直せるのは今ある懸念だけです');
export const concernCloseSchema = z.object({ id: concernIdSchema, outcome: z.enum(concernOutcomes) }).strict();
const requestSchema = z.object({
  projectId: projectIdSchema, base: concernsRecordIdSchema.nullable(), concerns: z.array(concernDraftSchema).max(CONCERNS_MAX),
  closed: z.array(concernCloseSchema).max(CONCERNS_MAX).optional(), decidedAt: z.string().refine(v => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)), 'タイムゾーン付き日時が必要です'),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();
/** 文の重なりの比べ方（NFKC・小文字・前後の空白）。 */
const textKey = (text: string) => text.normalize('NFKC').trim().toLowerCase();

/**
 * 懸念の並びの全体を、本人が確かめた並び（base）に結び付けて置き換える（空の並びはすべて外す）。
 * 追加・書き直し・並べ替え・見直す日の変更・「まだある」（reviewed）・閉じる（closed: 起きた・もう心配ない）・外すを1つの依頼で扱う。
 * 今の記録がbaseと違えば、別の端末などで変わったので断る（project-change-refused: changed）。今と同じ並びは断る（unchanged）。
 * 閉じる懸念は今の並びにあり、変更後の並びには含めない。
 */
export async function setProjectConcerns(config: HubConfig, request: ProjectConcernsRequest): Promise<ProjectConcernsResult> {
  const r = requestSchema.parse(request), vault = new Vault(config), closes = r.closed ?? [];
  // 端末の時計が進んでいても、先の日付を置いた日・見直した日にしない。
  const on = localDate(new Date(Math.min(Date.parse(r.decidedAt), Date.now())), config.timezone);
  return vault.withLock(async () => {
    const projects = await readProjects(config);
    if (!projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    const { records } = await readProjectConcerns(vault);
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.base !== r.base || previous.concerns.length !== r.concerns.length || previous.closed.length !== closes.length) throw new Error('同じ受付IDで別の懸念の変更が記録されています');
        return { projectId: r.projectId, concernsId: previous.id, concernIds: previous.concerns.map(c => c.id), deduped: true };
      }
    }
    // 統合済みのプロジェクトは統合先として読むため、懸念も統合先で置く。
    assertNotMerged(projects, r.projectId);
    const latest = latestConcerns(records, r.projectId), current = latest?.concerns ?? [];
    if ((latest?.id ?? null) !== r.base) throw new ProjectChangeError('changed', '懸念は、確かめた後に別の端末などで変わっています。同期して今の懸念を確かめてから、もう一度操作してください');
    const known = new Map(current.map(c => [c.id, c]));
    const kept = r.concerns.flatMap(c => c.id === undefined ? [] : [c.id]), closing = closes.map(c => c.id);
    if ([...kept, ...closing].some(id => !known.has(id))) throw new ConcernError({ code: 'concern-refused', cause: 'missing' });
    if (new Set([...kept, ...closing]).size !== kept.length + closing.length) throw new Error('同じ懸念を2回指定しています');
    if (new Set(r.concerns.map(c => textKey(c.text))).size !== r.concerns.length) throw new ConcernError({ code: 'concern-refused', cause: 'duplicate' });
    const next: Concern[] = r.concerns.map(c => {
      const before = c.id === undefined ? undefined : known.get(c.id);
      const sign = c.sign?.normalize('NFC'), prep = c.prep?.normalize('NFC');
      const reviewed = c.reviewed ? on : before?.reviewed_on;
      return {
        id: c.id ?? `CN-${ulid()}`, text: c.text.normalize('NFC'), ...(sign ? { sign } : {}), ...(prep ? { prep } : {}), weight: c.weight,
        ...(c.reviewOn ? { review_on: c.reviewOn } : {}), since: before?.since ?? on, ...(reviewed ? { reviewed_on: reviewed } : {}),
      };
    });
    const closed: ClosedConcern[] = closes.map(x => {
      const c = known.get(x.id)!;
      return { id: c.id, text: c.text, ...(c.prep ? { prep: c.prep } : {}), weight: c.weight, outcome: x.outcome, on };
    });
    // 新しい懸念のIDは毎回変わるので、今の並びと同じかは新しい懸念のない並びでだけ比べる。
    const unchanged = !closed.length && r.concerns.every(c => c.id !== undefined) && isDeepStrictEqual(next, current);
    if (unchanged && r.sourceEventId && latest) return { projectId: r.projectId, concernsId: latest.id, concernIds: current.map(c => c.id), deduped: true };
    if (unchanged) throw new ProjectChangeError('unchanged', next.length ? '懸念は今と同じです' : 'このプロジェクトに外す懸念はありません');
    const record: ProjectConcernsRecord = {
      schema_version: 1, id: `PCN-${ulid()}`, project_id: r.projectId, concerns: next, closed, base: latest?.id ?? null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), changed_at: new Date().toISOString(),
    };
    projectConcernsRecordSchema.parse(record);
    if (!await vault.create(recordPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('懸念の記録が競合しました');
    return { projectId: r.projectId, concernsId: record.id, concernIds: next.map(c => c.id), deduped: false };
  });
}

/**
 * 見直す日が来た懸念か（今日以前の見直す日があり、その日以後にまだ「まだある」と見直していない）。
 * 次の見直す日を付け直さずに「まだある」と見直した懸念は、見直す日が過ぎたままでも出さない（次の見直す日はない扱い）。
 */
export function concernDue(c: Pick<Concern, 'review_on' | 'reviewed_on'>, today: string): boolean {
  return c.review_on !== undefined && c.review_on <= today && !(c.reviewed_on !== undefined && c.reviewed_on >= c.review_on);
}
/** 最後に見直した日（見直していなければ置いた日）。 */
export function concernLastLooked(c: Pick<Concern, 'since' | 'reviewed_on'>): string {
  return c.reviewed_on ?? c.since;
}
/**
 * 重さ「大」で{@link CONCERN_QUIET_DAYS}日以上見直していない懸念か（見直す日が来たものは見直す日の側で示す）。
 * 先の見直す日を付けていても、重さ「大」を長く見ていなければ出す（週次レビューで思い出すため）。
 */
export function concernQuiet(c: Concern, today: string): boolean {
  if (c.weight !== 'high' || concernDue(c, today)) return false;
  return Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${concernLastLooked(c)}T00:00:00Z`)) / 86_400_000) >= CONCERN_QUIET_DAYS;
}
/** 件数のまとめ（「懸念2件（大1）」）。懸念がなければnull。 */
export function concernCountLabel(concerns: readonly Pick<Concern, 'weight'>[]): string | null {
  if (!concerns.length) return null;
  const high = concerns.filter(c => c.weight === 'high').length;
  return `懸念${concerns.length}件${high ? `（大${high}）` : ''}`;
}
/** 見直す日の古い順（同じ日は重い順、並びの順）に並べた、見直す日が来た懸念。 */
export function dueConcerns<T extends Pick<Concern, 'review_on' | 'reviewed_on' | 'weight'>>(concerns: readonly T[], today: string): T[] {
  const rank = (w: ConcernWeight) => concernWeights.indexOf(w);
  return concerns.map((c, n) => ({ c, n })).filter(({ c }) => concernDue(c, today))
    .sort((a, b) => a.c.review_on!.localeCompare(b.c.review_on!) || rank(a.c.weight) - rank(b.c.weight) || a.n - b.n).map(({ c }) => c);
}
