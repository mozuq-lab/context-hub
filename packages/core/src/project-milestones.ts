import { z } from 'zod';
import { ulid } from 'ulid';
import { isDeepStrictEqual } from 'node:util';
import { Vault } from './storage.js';
import { ProjectChangeError, assertNotMerged, projectIdSchema, readProjects } from './projects.js';
import { scheduleDateSchema } from './item-schedules.js';
import type { HubConfig } from './types.js';

/**
 * プロジェクトの節目（マイルストーン）。本人がプロジェクトの途中に置く6個までの区切りで、順番に越えていく（越えていない最初の節目が今の節目）。
 * 記録（90_system/project-milestones/PMS-*.json）は、そのときの節目の並びの全体を1件に書く。プロジェクトごとに最後の記録が効く。
 * 節目のID（MS-*）は、改名・並べ替え・目標日の変更で変わらない（次の一手・未解決の振り分け（item-milestones）が節目をIDで指すため）。
 * 越えたこと（passed_on）は本人の報告だけで記録し、AIは節目を作らない・越えたことにしない。節目は整理用のモデルへ渡さない。
 * project.mdには書かない（領域と違い、帰属の推定に使わず、並びを1件ずつ書き換えるとfrontmatterが長くなるため）。
 */
export const MILESTONES_MAX = 6;
export const MILESTONE_TITLE_CHARS = 40;
export const MILESTONE_NOTE_CHARS = 80;
export const milestoneIdSchema = z.string().regex(/^MS-[0-9A-HJKMNP-TV-Z]{26}$/);
export const milestonesRecordIdSchema = z.string().regex(/^PMS-[0-9A-HJKMNP-TV-Z]{26}$/);
const lineText = (label: string, max: number) => z.string().min(1, `${label}が空です`).max(max, `${label}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, `${label}は1行で書いてください（制御文字は使えません）`).refine(v => v.trim() === v, `${label}の前後に空白は付けられません`);
export const milestoneTitleSchema = lineText('節目の名前', MILESTONE_TITLE_CHARS);
export const milestoneNoteSchema = lineText('越えたときのひとこと', MILESTONE_NOTE_CHARS);
/** 1つの節目。targetは目標日（任意）、passed_onは本人が越えたと報告した日、noteは越えたときのひとこと（越えた節目だけ）。 */
export const milestoneSchema = z.object({
  id: milestoneIdSchema, title: milestoneTitleSchema, target: scheduleDateSchema.optional(), passed_on: scheduleDateSchema.optional(), note: milestoneNoteSchema.optional(),
}).strict().refine(m => m.note === undefined || m.passed_on !== undefined, 'ひとことは越えた節目にだけ付けられます');
export type Milestone = z.infer<typeof milestoneSchema>;
/** baseは、この並びにする前に効いていた記録のID（初めての記録はnull）。 */
export const projectMilestonesRecordSchema = z.object({
  schema_version: z.literal(1), id: milestonesRecordIdSchema, project_id: projectIdSchema,
  milestones: z.array(milestoneSchema).max(MILESTONES_MAX), base: milestonesRecordIdSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), changed_at: z.string().datetime({ offset: true }),
}).strict().refine(r => new Set(r.milestones.map(m => m.id)).size === r.milestones.length, '同じ節目が2回あります');
export type ProjectMilestonesRecord = z.infer<typeof projectMilestonesRecordSchema>;
export const milestonesDir = '90_system/project-milestones';
const recordPath = (id: string) => `${milestonesDir}/${id}.json`;

export const milestoneRefusalCauses = ['missing', 'duplicate', 'passed'] as const;
export type MilestoneReason = { code: 'milestone-refused'; cause: typeof milestoneRefusalCauses[number] };
export function milestoneMessage(reason: MilestoneReason): string {
  return reason.cause === 'missing' ? '選んだ節目がありません。別の端末などで外された可能性があります。同期して今の節目を確かめてから、もう一度操作してください。'
    : reason.cause === 'duplicate' ? '同じ名前の節目が2つあります。名前を変えてから、もう一度操作してください。'
    : '越えた節目には、項目を入れられません。今の節目かこの先の節目を選んでください。';
}
/** 節目の依頼を、理由を付けて断る（同じ内容で送り直しても結果は同じ）。 */
export class MilestoneError extends Error {
  constructor(readonly reason: MilestoneReason) { super(milestoneMessage(reason)); this.name = 'MilestoneError'; }
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEやNOWの生成は止めず、HOMEとdoctorで示す。 */
export async function readProjectMilestones(vault: Vault): Promise<{ records: ProjectMilestonesRecord[]; problems: string[] }> {
  const records: ProjectMilestonesRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(milestonesDir)) {
    if (!/^90_system\/project-milestones\/PMS-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = projectMilestonesRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== recordPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}

/** プロジェクトに今効いている記録（最後の記録）。記録がなければundefined。 */
export function latestMilestones(records: readonly ProjectMilestonesRecord[], projectId: string): ProjectMilestonesRecord | undefined {
  return records.filter(r => r.project_id === projectId).at(-1);
}
/** 今の節目（越えていない節目のうち最初のもの）。すべて越えた・節目がなければundefined。 */
export function currentMilestone(milestones: readonly Milestone[]): Milestone | undefined {
  return milestones.find(m => m.passed_on === undefined);
}

/** 依頼で送る1つの節目。idは今ある節目を指し、省くと新しい節目になる。 */
export interface MilestoneDraft { id?: string; title: string; target?: string | null; passedOn?: string | null; note?: string | null }
export interface ProjectMilestonesRequest { projectId: string; base: string | null; milestones: MilestoneDraft[]; source: string; sourceEventId?: string }
export interface ProjectMilestonesResult { projectId: string; milestonesId: string; milestoneIds: string[]; deduped: boolean }
export const milestoneDraftSchema = z.object({
  id: milestoneIdSchema.optional(), title: milestoneTitleSchema, target: scheduleDateSchema.nullable().optional(),
  passedOn: scheduleDateSchema.nullable().optional(), note: milestoneNoteSchema.nullable().optional(),
}).strict().refine(m => (m.note ?? null) === null || (m.passedOn ?? null) !== null, 'ひとことは越えた節目にだけ付けられます');
const requestSchema = z.object({
  projectId: projectIdSchema, base: milestonesRecordIdSchema.nullable(), milestones: z.array(milestoneDraftSchema).max(MILESTONES_MAX),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();
/** 名前の重なりの比べ方（NFKC・小文字・前後の空白）。 */
const titleKey = (title: string) => title.normalize('NFKC').trim().toLowerCase();

/**
 * 節目の並びの全体を、本人が確かめた並び（base）に結び付けて置き換える（空の並びはすべて外す）。追加・改名・並べ替え・目標日・越えた報告・外すを1つの依頼で扱う。
 * 今の記録がbaseと違えば、別の端末などで変わったので断る（project-change-refused: changed）。今と同じ並びは断る（unchanged）。
 * 外した節目に振り分けていた項目は「節目なし」に戻る（振り分けの記録は残し、節目がない間は使わない）。
 * 記録を書いた後にNOWの項目一覧を作り直す（項目に添える節目が変わるため）。同じ受付IDの再送は記録を作らず、作り直しだけを行う。
 */
export async function setProjectMilestones(config: HubConfig, request: ProjectMilestonesRequest): Promise<ProjectMilestonesResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const projects = await readProjects(config);
    if (!projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    const rebuild = async () => {
      const { rebuildNowLocked, readReceipts } = await import('./views.js'), { readInputs } = await import('./capture.js');
      await rebuildNowLocked(vault, config, r.projectId, await readInputs(config), await readReceipts(config));
    };
    const { records } = await readProjectMilestones(vault);
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.base !== r.base || previous.milestones.length !== r.milestones.length) throw new Error('同じ受付IDで別の節目の変更が記録されています');
        await rebuild();
        return { projectId: r.projectId, milestonesId: previous.id, milestoneIds: previous.milestones.map(m => m.id), deduped: true };
      }
    }
    // 統合済みのプロジェクトは統合先として読むため、節目も統合先で置く。
    assertNotMerged(projects, r.projectId);
    const latest = latestMilestones(records, r.projectId), current = latest?.milestones ?? [];
    if ((latest?.id ?? null) !== r.base) throw new ProjectChangeError('changed', '節目は、確かめた後に別の端末などで変わっています。同期して今の節目を確かめてから、もう一度操作してください');
    const known = new Map(current.map(m => [m.id, m]));
    if (r.milestones.some(m => m.id !== undefined && !known.has(m.id))) throw new MilestoneError({ code: 'milestone-refused', cause: 'missing' });
    if (new Set(r.milestones.flatMap(m => m.id === undefined ? [] : [m.id])).size !== r.milestones.filter(m => m.id !== undefined).length) throw new Error('同じ節目を2回指定しています');
    if (new Set(r.milestones.map(m => titleKey(m.title))).size !== r.milestones.length) throw new MilestoneError({ code: 'milestone-refused', cause: 'duplicate' });
    const next: Milestone[] = r.milestones.map(m => {
      const title = m.title.normalize('NFC'), passed = m.passedOn ?? undefined, note = passed === undefined ? undefined : m.note?.normalize('NFC') ?? undefined;
      return { id: m.id ?? `MS-${ulid()}`, title, ...(m.target ? { target: m.target } : {}), ...(passed ? { passed_on: passed } : {}), ...(note ? { note } : {}) };
    });
    // 新しい節目のIDは毎回変わるので、今の並びと同じかは新しい節目のない並びでだけ比べる（同じ名前の節目を足し直す依頼は、別の節目として扱う）。
    const unchanged = r.milestones.every(m => m.id !== undefined) && isDeepStrictEqual(next, current);
    if (unchanged && r.sourceEventId && latest) return { projectId: r.projectId, milestonesId: latest.id, milestoneIds: current.map(m => m.id), deduped: true };
    if (unchanged) throw new ProjectChangeError('unchanged', next.length ? '節目は今と同じです' : 'このプロジェクトに外す節目はありません');
    const record: ProjectMilestonesRecord = {
      schema_version: 1, id: `PMS-${ulid()}`, project_id: r.projectId, milestones: next, base: latest?.id ?? null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), changed_at: new Date().toISOString(),
    };
    projectMilestonesRecordSchema.parse(record);
    if (!await vault.create(recordPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('節目の記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, milestonesId: record.id, milestoneIds: next.map(m => m.id), deduped: false };
  });
}

/** HOME・週次レビュー・アプリに出す、プロジェクトの節目のまとめ。 */
export interface MilestoneSummary {
  /** 節目の数と、越えた数。 */ total: number; passed: number;
  /** 今の節目の番号（1から。越えた順は問わないので、並びの位置）。すべて越えていればtotal+1。 */ position: number;
  /** 今の節目。すべて越えていればnull。 */ current: Milestone | null;
  /** 今の節目に入れた、片付いていない項目の数（いつかやる・連絡待ちも含む）。 */ remaining: number;
  /** 今の節目の目標日までの日数（過ぎていれば負）。目標日がなければnull。 */ daysLeft: number | null;
  /** 今の節目の項目がすべて片付いた（1件以上入れていて、残りがない）。越えたかは本人が報告する。 */ ready: boolean;
}
type MilestoneItem = { resolution: { action?: string } | null; milestone?: { milestone: string } };
/** 節目のまとめ。itemsはそのプロジェクトの項目一覧（now-items）。todayはYYYY-MM-DD。 */
export function milestoneSummary(milestones: readonly Milestone[], items: readonly MilestoneItem[], today: string): MilestoneSummary | null {
  if (!milestones.length) return null;
  const current = currentMilestone(milestones) ?? null;
  // 誤りとして外した項目は数えない（片付けた項目は、片付いたものとして数える）。
  const assigned = current ? items.filter(i => i.milestone?.milestone === current.id && i.resolution?.action !== 'exclude') : [];
  const remaining = assigned.filter(i => !i.resolution).length;
  return {
    total: milestones.length, passed: milestones.filter(m => m.passed_on !== undefined).length, position: current ? milestones.indexOf(current) + 1 : milestones.length + 1, current, remaining,
    daysLeft: current?.target ? Math.round((Date.parse(`${current.target}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) : null,
    ready: assigned.length > 0 && remaining === 0,
  };
}
/** まとめの1行（「節目 2/4: β版を配る・残り3件・目標日まであと9日」）。 */
export function milestoneSummaryLabel(s: MilestoneSummary): string {
  if (!s.current) return `節目 ${s.total}/${s.total}: すべて越えました`;
  const due = s.daysLeft === null ? '' : s.daysLeft > 0 ? `・目標日まであと${s.daysLeft}日` : s.daysLeft === 0 ? '・目標日は今日' : `・目標日を${-s.daysLeft}日過ぎています`;
  return `節目 ${s.position}/${s.total}: ${s.current.title}・${s.ready ? '項目はすべて片付きました（越えたら報告してください）' : `残り${s.remaining}件`}${due}`;
}
