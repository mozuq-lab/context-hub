import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault, hash, markdown } from './storage.js';
import { captureAndReflectLocked, captureLocked } from './capture.js';
import { actionTextSchema, assertActionMeta } from './actions.js';
import { ItemTargetError } from './item-resolutions.js';
import { PROJECT_OUTCOME_CHARS, normalizeOutcome, overlappingProject, projectSchema, readProjects } from './projects.js';
import { PROJECT_NOT_DOING_CHARS, PROJECT_NOT_DOING_MAX, normalizeNotDoing } from './project-not-doing.js';
import { rebuildPoliciesLocked } from './policies.js';
import { areaSchema } from './areas.js';
import type { HubConfig } from './types.js';

/**
 * 本人がアプリ・Inputから依頼したプロジェクトの新規作成。IDは依頼側がプロジェクト案の採用と同じ形式で決め、
 * 名前・別名が既存のプロジェクトと重なる依頼は受け付けない。任意の最初のメモは作成後に同じプロジェクトの入力として保存する。
 * 任意の最初の次の一手（firstAction）は、作ったプロジェクトに本人が追加した行動として載せる。元の行（fromで指す、プロジェクト未定などの行）があれば、
 * 「プロジェクトへ移す」「やることに確定」と同じ形で引き取り、元の行に付けていた期日などを写して、元の行を元の置き場の一覧から外す。
 * 元の行が片付いている・既に移している（行動にしている）・一覧にないときは、プロジェクトを作る前に理由付きで断る（プロジェクトだけを作らない）。
 * 作成の後・行動の保存の前に止まり、再送までの間に元の行が片付いた・移されたときだけは、作成済みのプロジェクトを残し、行動を足さずに作成を完了する
 * （元の行は本人が別に片付けているので、同じ行動を二重に作らない）。
 */
export const newProjectIdSchema = z.string().regex(/^project-[0-9a-hjkmnp-tv-z]{26}$/);
export const projectCreationIdSchema = z.string().regex(/^PCR-[0-9A-HJKMNP-TV-Z]{26}$/);
const nameSchema = z.string().min(1).max(100).refine(s => s.trim() === s && !/[\r\n]/.test(s), '前後の空白と改行は使えません');
export const projectCreateFieldsSchema = z.object({
  title: z.string().min(1).max(200).refine(s => s.trim() === s && !/[\r\n]/.test(s), '前後の空白と改行は使えません'),
  aliases: z.array(nameSchema).max(50), keywords: z.array(nameSchema).max(50),
  // 望む結果（任意）。正規化した文だけを受け付ける（前後の空白・空の行を含めない）。空は送らない。
  outcome: z.string().min(1).max(PROJECT_OUTCOME_CHARS).refine(s => { try { return normalizeOutcome(s) === s; } catch { return false; } }, '望む結果の書き方が不正です').optional(),
  // 本人が選んだ領域（任意）。
  area: areaSchema.optional(),
  // やらないこと（任意）。正規化した行だけを受け付ける。空の一覧は送らない。
  not_doing: z.array(z.string().min(1).max(PROJECT_NOT_DOING_CHARS)).min(1).max(PROJECT_NOT_DOING_MAX).refine(l => { try { return JSON.stringify(normalizeNotDoing(l)) === JSON.stringify(l); } catch { return false; } }, 'やらないことの書き方が不正です').optional(),
}).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const projectCreationSchema = z.object({
  schema_version: z.literal(1), id: projectCreationIdSchema, project_id: newProjectIdSchema, title: z.string(), aliases: z.array(z.string()), keywords: z.array(z.string()), outcome: z.string().optional(), area: z.string().optional(), not_doing: z.array(z.string()).optional(),
  project_hash: digest, first_memo_hash: digest.optional(), first_action_hash: digest.optional(), source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(1000).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ProjectCreation = z.infer<typeof projectCreationSchema>;
/** 最初の次の一手。fromは引き取る元の行（根拠の入力ID・本文・任意の項目キー。行動の入力のaction_from_*と同じ）。 */
export interface ProjectFirstAction { text: string; from?: { inputId: string; text: string; key?: string } }
export interface ProjectCreateRequest { projectId: string; title: string; aliases: string[]; keywords: string[]; outcome?: string; notDoing?: string[]; area?: string; firstMemo?: string; firstAction?: ProjectFirstAction; occurredAt: string; source: string; sourceEventId?: string }
export interface ProjectCreateResult { projectId: string; creationId: string; firstMemoInputId?: string; firstActionInputId?: string; deduped: boolean }
const firstActionSchema = z.object({ text: actionTextSchema, from: z.object({ inputId: z.string(), text: z.string(), key: z.string().optional() }).strict().optional() }).strict();
const creationDir = '90_system/project-creations';

/** 受付で理由付きに記録し、アプリとHOMEで次の操作を示すための失敗。 */
export class ProjectCreateError extends Error {
  constructor(readonly reason: { code: 'project-exists' } | { code: 'project-overlap'; project_id: string }) {
    super(reason.code === 'project-exists' ? '同じIDのプロジェクトが既にあります' : `名前・別名が既存のプロジェクト（${reason.project_id}）と重なります`);
  }
}

export async function readProjectCreations(vault: Vault): Promise<ProjectCreation[]> {
  const result: ProjectCreation[] = [];
  for (const path of await vault.files(creationDir)) {
    if (!/^90_system\/project-creations\/PCR-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    const record = projectCreationSchema.parse(JSON.parse((await vault.read(path))!));
    if (path !== `${creationDir}/${record.id}.json`) throw new Error('プロジェクト作成の記録とパスが一致しません');
    result.push(record);
  }
  return result;
}
function definition(id: string, fields: z.infer<typeof projectCreateFieldsSchema>): string {
  return markdown(projectSchema.parse({ id, ...fields, status: 'active' }), `# ${fields.title}\n\n人が保守するプロジェクト定義です。本人の作成依頼から作りました。\n`);
}

export async function createProject(config: HubConfig, request: ProjectCreateRequest): Promise<ProjectCreateResult> {
  const r = z.object({ projectId: newProjectIdSchema, title: z.string(), aliases: z.array(z.string()), keywords: z.array(z.string()), outcome: z.string().optional(), notDoing: z.array(z.string()).optional(), area: z.string().optional(), firstMemo: z.string().optional(), firstAction: firstActionSchema.optional(), occurredAt: z.string(), source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(1000).optional() }).strict().parse(request);
  // 望む結果は正規化してから検証する（空なら書かない）。
  const outcome = r.outcome === undefined ? '' : normalizeOutcome(r.outcome), notDoing = normalizeNotDoing(r.notDoing ?? []);
  const fields = projectCreateFieldsSchema.parse({ title: r.title, aliases: r.aliases, keywords: r.keywords, ...(outcome ? { outcome } : {}), ...(notDoing.length ? { not_doing: notDoing } : {}), ...(r.area !== undefined ? { area: r.area } : {}) });
  const memo = r.firstMemo?.trim() ? r.firstMemo : undefined;
  if (memo !== undefined && memo.length > config.capture.maxInputChars) throw new Error('最初のメモが文字数上限を超えています');
  // 最初の次の一手は、行動の入力と同じ規則で確かめる（1行・200文字以内、元の行は入力IDと本文の組）。
  const action = r.firstAction, actionMeta = action?.from ? { action_from_input: action.from.inputId, action_from_text: action.from.text, ...(action.from.key !== undefined ? { action_from_key: action.from.key } : {}) } : undefined;
  assertActionMeta(actionMeta);
  const actionHash = action === undefined ? undefined : hash(JSON.stringify([action.text, action.from?.inputId ?? null, action.from?.text ?? null, action.from?.key ?? null]));
  const vault = new Vault(config), path = `10_projects/${r.projectId}/project.md`, content = definition(r.projectId, fields);
  return vault.withLock(async () => {
    // 行動と一緒に届いた作成を断るときは、プロジェクトや最初のメモだけを先に残さない。
    if (action) await (await import('./work/legacy-guard.js')).assertLegacyWritable(vault);
    const creations = await readProjectCreations(vault), projects = await readProjects(config);
    let record = r.sourceEventId ? creations.find(c => c.source === r.source && c.source_event_id === r.sourceEventId) : undefined;
    const deduped = record !== undefined;
    if (record) {
      if (record.project_id !== r.projectId || record.project_hash !== hash(content) || record.first_memo_hash !== (memo === undefined ? undefined : hash(memo)) || record.first_action_hash !== actionHash) throw new Error('同じ受付IDで別のプロジェクト作成が記録されています');
      // 記録後・定義の書き込み前に止まった場合は、その間に重なる名前のプロジェクトが作られていないことを確かめて同じ内容で定義を作る。
      // 定義のない記録は新しい依頼の重なり判定に含めない（手で消したプロジェクトの名前を使えなくしないため）。
      if (await vault.read(path) === undefined) {
        const overlap = overlappingProject(fields, projects.filter(p => p.id !== r.projectId));
        if (overlap) throw new ProjectCreateError({ code: 'project-overlap', project_id: overlap.id });
        if (!await vault.create(path, content)) throw new Error('プロジェクト定義の作成が競合しました');
      }
      // 定義を書いた後・方針の集約を作り直す前に止まっていることがあるため、定義があっても集約は作り直す。
      await rebuildPoliciesLocked(config, vault);
    } else {
      if (projects.some(p => p.id === r.projectId) || creations.some(c => c.project_id === r.projectId) || await vault.read(path) !== undefined) throw new ProjectCreateError({ code: 'project-exists' });
      const overlap = overlappingProject(fields, projects);
      if (overlap) throw new ProjectCreateError({ code: 'project-overlap', project_id: overlap.id });
      // 引き取る元の行は、プロジェクトを作る前に確かめる（片付けた・既に移した・一覧にない行なら、何も作らずに理由付きで断る）。
      if (actionMeta) {
        const { movedActionSourceLocked, assertTakeableRowLocked } = await import('./take-over-records.js');
        await movedActionSourceLocked(config, vault, { source: r.source, ...(r.sourceEventId ? { sourceEventId: `${r.sourceEventId}:first-action` } : {}), meta: actionMeta });
        await assertTakeableRowLocked(config, vault, { meta: actionMeta });
      }
      record = { schema_version: 1, id: `PCR-${ulid()}`, project_id: r.projectId, ...fields, project_hash: hash(content), ...(memo !== undefined ? { first_memo_hash: hash(memo) } : {}), ...(actionHash !== undefined ? { first_action_hash: actionHash } : {}), source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
      if (!await vault.create(`${creationDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('プロジェクト作成の記録が競合しました');
      if (!await vault.create(path, content)) throw new ProjectCreateError({ code: 'project-exists' });
      await rebuildPoliciesLocked(config, vault);
    }
    // 最初のメモは、作ったプロジェクトの入力として同じロック内で保存する。同じ受付の再送では同じ入力を返す。
    const inputId = memo === undefined ? undefined : (await captureLocked(config, vault, { source: r.source, sourceEventId: `${r.sourceEventId ?? record.id}:first-memo`, text: memo, kind: 'memo', occurredAt: r.occurredAt, project: r.projectId })).inputId;
    // 最初の次の一手は、作ったプロジェクトの行動として同じロック内で保存し、NOWへ載せる（元の行があれば記録を写して一覧から外す）。
    // 作成の後・行動の保存の前に止まっても、同じ受付の再送で行動だけを保存する。
    let actionId: string | undefined;
    if (action !== undefined) {
      try { actionId = (await captureAndReflectLocked(config, vault, { source: r.source, sourceEventId: `${r.sourceEventId ?? record.id}:first-action`, text: action.text, kind: 'action', occurredAt: r.occurredAt, project: r.projectId, ...(actionMeta ? { meta: actionMeta } : {}) })).inputId; }
      catch (error) {
        // 作成の後に止まり、再送までの間に元の行動が片付いた・移されたときは、行動を足さずに作成を完了する（プロジェクトは作成済みで、元の行動は本人が別に片付けている）。
        if (!(deduped && error instanceof ItemTargetError)) throw error;
      }
    }
    return { projectId: r.projectId, creationId: record.id, ...(inputId ? { firstMemoInputId: inputId } : {}), ...(actionId ? { firstActionInputId: actionId } : {}), deduped };
  });
}
