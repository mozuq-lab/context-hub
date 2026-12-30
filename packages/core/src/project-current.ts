import { z } from 'zod';
import { ulid } from 'ulid';
import { isDeepStrictEqual } from 'node:util';
import { Vault } from './storage.js';
import { ProjectChangeError, assertNotMerged, mergedSources, projectIdSchema, readProjects, resolveProject } from './projects.js';
import { nowText } from './markdown-text.js';
import type { HubConfig, Project } from './types.js';
import { type DayRule, localDate } from './day-rule.js';

/**
 * 本人が自分の言葉で書いた「現在地」（1〜3行）。作業要約を待たずに、NOWの現在地へ日付付きで載せる。
 * 記録（90_system/project-currents/PCU-*.json）は、書くたびに1件残す。最後の記録が効き、行のない記録は「下げた」ことを表す。
 * 前に書いたものはHISTORY.mdに残る。AIは書かない・書き直さない・消さない。NOW・resume・context・MCPには本人が書いたと分かる形で載せるが、
 * 整理用のモデルへは渡さない（締めのひとことと同じ）。
 * 統合したプロジェクトでは、統合元と統合先の記録を書いた順に続けて読む（統合を取り消すと、それぞれの記録だけに戻る）。
 */
export const PROJECT_CURRENT_LINES = 3;
export const PROJECT_CURRENT_LINE_CHARS = 100;
/** 書いた後に記録が増えていて、この日数がたったら、書き直しを促す。 */
export const PROJECT_CURRENT_STALE_DAYS = 14;
export const projectCurrentIdSchema = z.string().regex(/^PCU-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 現在地の1行。上限の文字数はコードポイントで数える（zodの上限と同じ。絵文字1つは1文字）。制御文字・行と段落の区切り・文字の向きを変える制御は使えない（見た目と中身を食い違わせないため）。 */
export const projectCurrentLineSchema = z.string().min(1, '現在地の行が空です').max(PROJECT_CURRENT_LINE_CHARS, `現在地は1行${PROJECT_CURRENT_LINE_CHARS}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]+$/u, '現在地に使えない文字が含まれています').refine(v => v.trim() === v, '現在地の行の前後に空白は付けられません');
export const projectCurrentLinesSchema = z.array(projectCurrentLineSchema).max(PROJECT_CURRENT_LINES, `現在地は${PROJECT_CURRENT_LINES}行以内にしてください`);
/** 本人が書いた文を行に分ける。改行をそろえ、タブは空白にし、行頭の箇条書きの印・各行の前後の空白・空の行を除く。アプリの`projectCurrentLines`も同じ規則。 */
export function splitProjectCurrent(text: string): string[] {
  return text.normalize('NFC').replace(/\r\n?/g, '\n').replaceAll('\t', ' ').split('\n').map(l => l.trim().replace(/^(?:[-*+](?:\s+|$)|・\s*)+/, '').trim()).filter(Boolean);
}
/** 行に分けて確かめる。空なら行のない一覧（書いた現在地を下げる）。受付では受け付ける前に、CLIと記録の段階でも同じ規則で断る。 */
export function parseProjectCurrent(text: string): string[] {
  const checked = projectCurrentLinesSchema.safeParse(splitProjectCurrent(text));
  if (!checked.success) throw new Error(checked.error.issues[0]?.message ?? '現在地が不正です');
  return checked.data;
}

/** baseは、書く前に効いていた記録のID（何も書いていなければnull）。written_atは本人が書いた日時。 */
export const projectCurrentRecordSchema = z.object({
  schema_version: z.literal(1), id: projectCurrentIdSchema, project_id: projectIdSchema, lines: projectCurrentLinesSchema, base: projectCurrentIdSchema.nullable(),
  written_at: z.string().datetime({ offset: true }), source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ProjectCurrentRecord = z.infer<typeof projectCurrentRecordSchema>;
export const projectCurrentsDir = '90_system/project-currents';
const recordPath = (id: string) => `${projectCurrentsDir}/${id}.json`;

/** 記録と、読めなかった記録のパス。不正な記録があってもNOWの生成は止めず、HOMEとdoctorで示す。 */
export async function readProjectCurrents(vault: Vault): Promise<{ records: ProjectCurrentRecord[]; problems: string[] }> {
  const records: ProjectCurrentRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(projectCurrentsDir)) {
    if (!/^90_system\/project-currents\/PCU-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = projectCurrentRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== recordPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
/** プロジェクトの最後の記録（統合元の記録も続けて読む）。下げた記録のこともある。 */
function lastRecord(records: readonly ProjectCurrentRecord[], projects: Project[], projectId: string): ProjectCurrentRecord | undefined {
  const ids = new Set([projectId, ...mergedSources(projects, projectId)]);
  return records.filter(r => ids.has(r.project_id)).at(-1);
}
/** プロジェクトに今載せる、本人が書いた現在地。書いていない・下げたときはundefined。 */
export function effectiveProjectCurrent(records: readonly ProjectCurrentRecord[], projects: Project[], projectId: string): ProjectCurrentRecord | undefined {
  const last = lastRecord(records, projects, projectId);
  return last?.lines.length ? last : undefined;
}
/** 書き直しを促すか。書いた後の記録（メモと作業要約）があり、書いた日から{@link PROJECT_CURRENT_STALE_DAYS}日以上たったとき。日付はどちらもYYYY-MM-DD。 */
export function projectCurrentStale(writtenOn: string, today: string, recordsSince: number): boolean {
  return recordsSince > 0 && Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${writtenOn}T00:00:00Z`)) / 86_400_000) >= PROJECT_CURRENT_STALE_DAYS;
}
/** NOWの現在地に載せる行の区分。AIが読み取った行と見分けられるようにする。 */
export const projectCurrentLabel = (writtenOn: string): string => `本人が書いた（${writtenOn}）: `;
/** NOWの現在地に載せる行。 */
export function projectCurrentRows(record: ProjectCurrentRecord, rule: DayRule): string[] {
  const label = projectCurrentLabel(localDate(record.written_at, rule));
  return record.lines.map(l => `- ${label}${nowText(l)}`);
}

export interface ProjectCurrentRequest {
  projectId: string; /** 確かめた、今載っている記録のID（何も書いていなければnull）。 */ base: string | null; /** 書く文（改行で区切る。空なら下げる）。 */ text: string;
  /** 本人が書いた日時（今より先なら今）。 */ writtenAt: string; source: string; sourceEventId?: string;
}
export interface ProjectCurrentResult { projectId: string; currentId: string; cleared: boolean; deduped: boolean }
const requestSchema = z.object({
  projectId: projectIdSchema, base: projectCurrentIdSchema.nullable(), text: z.string().max(10_000), writtenAt: z.string().datetime({ offset: true }),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();

/**
 * 現在地を書く・書き直す・下げる（空の文）。本人が確かめた記録（base）と今の記録が違えば、別の端末などで書き直されているので断る（changed）。
 * ただし、望んだ状態に既になっている（同じ文・既に下げた）依頼は受け付けて何も記録しない。日を改めた同じ文は「今もこのとおり」として書き直す。
 */
export async function setProjectCurrent(config: HubConfig, request: ProjectCurrentRequest): Promise<ProjectCurrentResult> {
  const r = requestSchema.parse(request), lines = parseProjectCurrent(r.text), vault = new Vault(config);
  const now = new Date(), writtenAt = Date.parse(r.writtenAt) > now.getTime() ? now.toISOString() : r.writtenAt;
  return vault.withLock(async () => {
    const projects = await readProjects(config);
    if (!projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    const { records } = await readProjectCurrents(vault);
    const result = (record: ProjectCurrentRecord, deduped: boolean): ProjectCurrentResult => ({ projectId: r.projectId, currentId: record.id, cleared: !record.lines.length, deduped });
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.base !== r.base || !isDeepStrictEqual(previous.lines, lines)) throw new Error('同じ受付IDで別の現在地が記録されています');
        // 記録した後・NOWを作り直す前に止まっていることがあるため、NOWは作り直す。
        await rebuildNows(config, vault, projects, r.projectId);
        return result(previous, true);
      }
    }
    // 統合済みのプロジェクトは統合先として読むため、現在地も統合先で書く。
    assertNotMerged(projects, r.projectId);
    const last = lastRecord(records, projects, r.projectId), current = last?.lines.length ? last : undefined, on = (iso: string) => localDate(iso, config);
    // AIがまとめた下書き（current-drafts.ts）を出しているときは、何も書いていなくても下げられる（その下書きを出さなくなる）。同じ日の同じ文の書き直しも、下書きを片付けるので記録する。
    const { readNowItems } = await import('./item-resolutions.js'), draft = await readNowItems(vault, r.projectId).then(i => i?.current_draft, () => undefined), drafted = draft !== undefined && Date.parse(draft.created_at) < Date.parse(writtenAt);
    const same = !drafted && last !== undefined && isDeepStrictEqual(last.lines, lines) && (!lines.length || on(last.written_at) === on(writtenAt));
    if (same && r.sourceEventId) return result(last, true);
    if (same || (!lines.length && !current && !drafted)) throw new ProjectChangeError('unchanged', lines.length ? '現在地は、同じ日に書いたものと同じです' : 'このプロジェクトに、下げる現在地はありません');
    if ((current?.id ?? null) !== r.base) throw new ProjectChangeError('changed', '現在地は、確かめた後に別の端末などで書き直されています。同期して今の現在地を確かめてから、もう一度書いてください');
    const record: ProjectCurrentRecord = {
      schema_version: 1, id: `PCU-${ulid()}`, project_id: r.projectId, lines, base: r.base, written_at: writtenAt,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: now.toISOString(),
    };
    if (!await vault.create(recordPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('現在地の記録が競合しました');
    await rebuildNows(config, vault, projects, r.projectId);
    return result(record, false);
  });
}
/** 現在地はNOWに載せるので、書いたらNOWを作り直す（まだNOWの無いプロジェクトでは作る）。統合された後の再送では、統合先も作り直す。 */
async function rebuildNows(config: HubConfig, vault: Vault, projects: Project[], projectId: string): Promise<void> {
  const { rebuildNowLocked, readReceipts } = await import('./views.js'), { readInputs } = await import('./capture.js');
  const inputs = await readInputs(config), receipts = await readReceipts(config);
  for (const id of new Set([projectId, resolveProject(projects, projectId)])) await rebuildNowLocked(vault, config, id, inputs, receipts);
}
