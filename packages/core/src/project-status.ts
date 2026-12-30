import { z } from 'zod';
import { frontmatterParts, replaceKeyLine, withFrontmatterBody } from './frontmatter-lines.js';
import { ulid } from 'ulid';
import { Vault, hash, parseMarkdown } from './storage.js';
import { ProjectChangeError, assertNotMerged, inspectProjects, mergeTargets, projectIdSchema, projectSchema } from './projects.js';
import { rebuildPoliciesLocked } from './policies.js';
import { normalizeShortNote } from './markdown-text.js';
import { assertProjectResumeDate } from './project-resumes.js';
import { scheduleDateSchema } from './item-schedules.js';
import type { HubConfig, Project } from './types.js';
import { todayIn } from './day-rule.js';

/** 人が切り替えるプロジェクトの状態。旧版の自由記述は進行中として扱う。 */
export const projectStatuses = ['active', 'paused', 'done'] as const;
export type ProjectStatus = typeof projectStatuses[number];
export const projectStatusSchema = z.enum(projectStatuses);
export const projectStatusLabels: Record<ProjectStatus, string> = { active: '進行中', paused: '休止', done: '完了' };
export function lifecycleOf(project: Pick<Project, 'status'>): ProjectStatus {
  return project.status === 'paused' || project.status === 'done' ? project.status : 'active';
}
/** AIへ帰属候補として渡すプロジェクト。休止・完了・統合済みは除き、人が明示したプロジェクトだけは状態にかかわらず残す。 */
export function candidateProjects(projects: Project[], keep?: string): Project[] {
  const merged = mergeTargets(projects);
  return projects.filter(p => (lifecycleOf(p) === 'active' && !merged.has(p.id)) || p.id === keep);
}

/**
 * 休止・完了に切り替えるときに本人が残す締めのひとこと（休止なら再開するときの手がかり、完了なら結果と次に活かすこと）の上限。
 * 整理用のモデルへは渡さない（経緯・resume・アプリのプロジェクトの画面にだけ出す）。
 */
export const STATUS_NOTE_CHARS = 300;
export const STATUS_NOTE_LINES = 3;
/** 締めのひとことを整える。空ならnull。 */
export const normalizeStatusNote = normalizeShortNote;
/** 整えた締めのひとことの検証。上限と、使えない文字（改行以外の制御文字）。 */
export const statusNoteSchema = z.string().min(1).max(STATUS_NOTE_CHARS, `締めのひとことは${STATUS_NOTE_CHARS}文字以内にしてください`)
  .refine(v => v.split('\n').length <= STATUS_NOTE_LINES, `締めのひとことは${STATUS_NOTE_LINES}行以内にしてください`)
  .refine(v => v.split('\n').every(line => !/[\p{Cc}\u2028\u2029]/u.test(line)), '締めのひとことに使えない文字が含まれています');
/**
 * 締めのひとことを確かめて、記録する形（整えた文。空ならnull）にする。進行中へ戻すときは付けられない。
 * 受付では受け付ける前に、CLIと記録の段階でも同じ規則で断る。
 */
export function checkStatusNote(note: string | null | undefined, status: ProjectStatus): string | null {
  // 整える前の長さも上限の数倍までに抑える（整えると短くなる空白だけの水増しも、受け付ける前に断る）。
  if (note != null && note.length > STATUS_NOTE_CHARS * 4) throw new Error(`締めのひとことは${STATUS_NOTE_CHARS}文字以内にしてください`);
  const normalized = note == null ? null : normalizeStatusNote(note);
  if (normalized === null) return null;
  if (status === 'active') throw new Error('締めのひとことは、休止・完了にするときだけ付けられます');
  const checked = statusNoteSchema.safeParse(normalized);
  if (!checked.success) throw new Error(checked.error.issues[0]?.message ?? '締めのひとことが不正です');
  return normalized;
}

const changeIdSchema = z.string().regex(/^PST-[0-9A-HJKMNP-TV-Z]{26}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const projectStatusChangeSchema = z.object({
  schema_version: z.literal(1), id: changeIdSchema, project_id: projectIdSchema, from: z.string().max(100), to: projectStatusSchema,
  before_hash: digest, after_hash: digest, source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(),
  changed_at: z.string().datetime({ offset: true }),
  /** 締めのひとこと（休止・完了にしたときだけ。付けなかった記録と、対応前の本体の記録にはない）。 */
  note: statusNoteSchema.optional(),
  /** 再開を考える日（休止にしたときだけ。project-resumes.ts。付けなかった記録と、対応前の本体の記録にはない）。 */
  resume_on: scheduleDateSchema.optional(),
}).strict().refine(c => c.note === undefined || c.to !== 'active', '進行中へ戻した記録に締めのひとことは付けられません')
  .refine(c => c.resume_on === undefined || c.to === 'paused', '再開を考える日は、休止にした記録にだけ付けられます')
  .refine(c => c.note === undefined || normalizeStatusNote(c.note) === c.note, '締めのひとことが整えた形ではありません');
export type ProjectStatusChange = z.infer<typeof projectStatusChangeSchema>;
export interface ProjectStatusRequest { projectId: string; status: ProjectStatus; expectedHash: string; source: string; sourceEventId?: string; /** 締めのひとこと（任意。休止・完了のときだけ）。 */ note?: string | null; /** 再開を考える日（任意。休止のときだけ）。 */ resumeOn?: string; /** 本人が決めた日時（省くと今。再開を考える日の範囲を確かめるのに使う）。 */ decidedAt?: string }
export interface ProjectStatusResult { projectId: string; status: ProjectStatus; changeId: string; deduped: boolean }
const requestSchema = z.object({ projectId: projectIdSchema, status: projectStatusSchema, expectedHash: digest, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), note: z.string().nullable().optional(), resumeOn: scheduleDateSchema.optional(), decidedAt: z.string().datetime({ offset: true }).optional() }).strict()
  .refine(v => v.resumeOn === undefined || v.status === 'paused', '再開を考える日は、休止にするときだけ付けられます');
const changeDir = '90_system/project-status';

export async function readProjectStatusChanges(vault: Vault): Promise<ProjectStatusChange[]> {
  const result: ProjectStatusChange[] = [];
  for (const path of await vault.files(changeDir)) {
    if (!/^90_system\/project-status\/PST-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    const change = projectStatusChangeSchema.parse(JSON.parse((await vault.read(path))!));
    if (path !== `${changeDir}/${change.id}.json`) throw new Error('状態変更の記録とパスが一致しません');
    result.push(change);
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}
/** 人が保守するfrontmatterのコメント・書式・改行を保つため、status行だけを置き換える。 */
export function withStatus(raw: string, status: ProjectStatus): string {
  const parts = frontmatterParts(raw);
  const result = withFrontmatterBody(parts, replaceKeyLine(parts.body.split(/\r?\n/), 'status', `status: ${status}`).join(parts.eol));
  if (projectSchema.parse(parseMarkdown(result).meta).status !== status) throw new Error('状態を書き換えられません');
  return result;
}

/**
 * 本人が確認したproject.mdのハッシュに結び付けて状態だけを書き換える。
 * 記録を先に作り、定義の書き込み前に停止した場合は同じ受付IDの再送で回復する。
 */
export async function setProjectStatus(config: HubConfig, request: ProjectStatusRequest): Promise<ProjectStatusResult> {
  const r = requestSchema.parse(request), vault = new Vault(config), path = `10_projects/${r.projectId}/project.md`, note = checkStatusNote(r.note, r.status);
  return vault.withLock(async () => {
    const raw = await vault.read(path);
    if (raw === undefined) throw new Error('プロジェクトが見つかりません');
    const project = projectSchema.parse(parseMarkdown(raw).meta);
    if (project.id !== r.projectId) throw new Error('プロジェクトIDとパスが一致しません');
    const current = hash(raw);
    if (r.sourceEventId) {
      // 再送として扱うのは、同じ受付IDの記録がこのプロジェクトの最後の切り替えのときだけ。CLIの受付IDは定義のハッシュから作るため、
      // 休止→再開で定義が元のハッシュに戻った後の休止は同じ受付IDになる。その後に別の切り替えがあれば、新しい切り替えとして記録する。
      const changes = await readProjectStatusChanges(vault), previous = changes.filter(c => c.source === r.source && c.source_event_id === r.sourceEventId).at(-1);
      const last = changes.filter(c => c.project_id === r.projectId).at(-1);
      if (previous && previous.id === last?.id) {
        if (previous.project_id !== r.projectId || previous.to !== r.status || previous.before_hash !== r.expectedHash || (previous.note ?? null) !== note || previous.resume_on !== r.resumeOn) throw new Error('同じ受付IDで別の状態変更が記録されています');
        // 定義を書いた後・方針の集約を作り直す前に止まっていることがあるため、定義が書けていても集約は作り直す。
        if (current !== previous.after_hash) {
          if (current !== previous.before_hash || hash(withStatus(raw, r.status)) !== previous.after_hash) throw new Error('プロジェクト定義が変更されています。再確認してください');
          await vault.write(path, withStatus(raw, r.status));
        }
        await rebuildPoliciesLocked(config, vault);
        return { projectId: r.projectId, status: r.status, changeId: previous.id, deduped: true };
      }
    }
    // 統合済みのプロジェクトは統合先として読むため、状態だけを変えない（統合の取り消しで元の状態へ戻る）。
    if (project.merged_into) assertNotMerged((await inspectProjects(config)).projects, r.projectId);
    if (current !== r.expectedHash && project.status === r.status && r.sourceEventId) {
      // 同じ定義を見ていた別の端末（や二度押し）が先に同じ状態へ切り替えていたら、望んだ状態になっているので受け付けて何も記録しない。
      // 締めのひとこと・再開を考える日が先の切り替えと違う依頼は、黙って捨てないよう、下で理由を付けて断る。
      const last = (await readProjectStatusChanges(vault)).filter(c => c.project_id === r.projectId).at(-1);
      if (last && last.to === r.status && last.before_hash === r.expectedHash && last.after_hash === current && (note === null || (last.note ?? null) === note) && (r.resumeOn === undefined || last.resume_on === r.resumeOn)) return { projectId: r.projectId, status: r.status, changeId: last.id, deduped: true };
    }
    if (current !== r.expectedHash) throw new ProjectChangeError('changed', 'プロジェクト定義が変更されています。再確認してください');
    if (project.status === r.status) throw new ProjectChangeError('unchanged', `既に${projectStatusLabels[r.status]}です`);
    if (r.resumeOn !== undefined) assertProjectResumeDate(r.resumeOn, todayIn(config, r.decidedAt !== undefined ? new Date(r.decidedAt) : new Date()));
    const next = withStatus(raw, r.status);
    const change: ProjectStatusChange = {
      schema_version: 1, id: `PST-${ulid()}`, project_id: r.projectId, from: project.status, to: r.status,
      before_hash: current, after_hash: hash(next), source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), changed_at: new Date().toISOString(),
      ...(note !== null ? { note } : {}), ...(r.resumeOn !== undefined ? { resume_on: r.resumeOn } : {}),
    };
    if (!await vault.create(`${changeDir}/${change.id}.json`, JSON.stringify(change, null, 2) + '\n')) throw new Error('状態変更の記録が競合しました');
    await vault.write(path, next);
    await rebuildPoliciesLocked(config, vault);
    return { projectId: r.projectId, status: r.status, changeId: change.id, deduped: false };
  });
}

/** 今の状態にしたときの締めのひとこと。 */
export interface StatusNote { status: Exclude<ProjectStatus, 'active'>; note: string; changeId: string; changedAt: string }
/**
 * プロジェクトの今の状態（休止・完了）にした切り替えの締めのひとこと。最後の切り替えが今の状態と合わない（project.mdを手で書き換えた）とき、
 * 最後の切り替えにひとことがないとき、進行中のときはnull（前の休止のひとことを持ち越さない）。
 */
export function statusNoteOf(project: Pick<Project, 'id' | 'status'>, changes: readonly ProjectStatusChange[]): StatusNote | null {
  const lifecycle = lifecycleOf(project);
  if (lifecycle === 'active') return null;
  const last = changes.filter(c => c.project_id === project.id).sort((a, b) => a.changed_at.localeCompare(b.changed_at) || a.id.localeCompare(b.id)).at(-1);
  if (!last || last.to !== lifecycle || last.note === undefined) return null;
  return { status: lifecycle, note: last.note, changeId: last.id, changedAt: last.changed_at };
}
/** 締めのひとことの見出し（休止・完了で書くことが違うため分ける）。 */
export const statusNoteLabels: Record<Exclude<ProjectStatus, 'active'>, string> = { paused: '再開するときの手がかり', done: '締めのひとこと' };
