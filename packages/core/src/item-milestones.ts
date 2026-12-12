import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { ItemTargetError, ItemUnchangedError, activeResolutions, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemSection } from './item-resolutions.js';
import { effectiveItemRecords, itemRecordScope, lastItemRecord } from './item-schedules.js';
import { projectIdSchema } from './projects.js';
import { MilestoneError, latestMilestones, milestoneIdSchema, readProjectMilestones } from './project-milestones.js';
import type { HubConfig } from './types.js';

/**
 * NOWの「次の一手」「未解決」の項目を、プロジェクトの節目（project-milestones）の1つに振り分けた記録（90_system/item-milestones/IMS-*.json）。
 * 本人の指定だけを記録し、AIは振り分けない。1つの項目に1つの節目。milestoneがnullは振り分けを外した記録。
 * 節目はプロジェクトのものなので、プロジェクト未定の行動には付けない。別のプロジェクトへ移した行動は、移した先では節目なしになる。
 * 振り分けた節目が並びから外されたときは、記録を残したまま「節目なし」として扱う（節目を戻す仕組みはないので、付け直してもらう）。
 * 振り分けは項目一覧（now-items）・HOME・アプリにだけ示し、NOW.md（別AI向けのcontextの元）と整理用のモデルへ渡す資料には載せない。
 */
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const itemMilestoneIdSchema = z.string().regex(/^IMS-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const itemMilestoneRecordSchema = z.object({
  schema_version: z.literal(1), id: itemMilestoneIdSchema, project_id: projectIdSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, milestone: milestoneIdSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemMilestoneRecord = z.infer<typeof itemMilestoneRecordSchema>;
export const itemMilestoneDir = '90_system/item-milestones';
export const itemMilestonePath = (id: string) => `${itemMilestoneDir}/${id}.json`;
export const itemMilestoneCleared = (r: ItemMilestoneRecord) => r.milestone === null;

/** 項目一覧（now-items）に載せる振り分け。idは効いている記録、milestoneは節目のID（今の並びにある節目だけ）。 */
export interface NowItemMilestone { id: string; milestone: string }

/** 記録と、読めなかった記録のパス。統合元のプロジェクトの記録は、日付と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。 */
export async function readItemMilestones(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemMilestoneRecord[]; problems: string[] }> {
  const records: ItemMilestoneRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(itemMilestoneDir)) {
    if (!/^90_system\/item-milestones\/IMS-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemMilestoneRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== itemMilestonePath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/**
 * 今のNOW項目に効く振り分け。引き継ぎの規則は期日と同じ（片付いた項目にも、片付く前と同じ規則で探した振り分けを残す）。振り分けた節目が今の並び（[milestoneIds]）にないものは使わない。
 */
export function effectiveItemMilestones(records: ItemMilestoneRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }, milestoneIds: ReadonlySet<string>): Map<string, NowItemMilestone> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, itemMilestoneCleared);
  // 片付いた項目も、片付けたときの節目に残す（節目の残りと「すべて片付いた」を数えるため）。片付いていない項目と同じ引き継ぎの規則で探す
  // （AIの行は新しい作業要約でキーが変わるので、前のキーに付けた振り分けも引き継ぐ）。
  if (items.some(i => i.resolution)) {
    const reopened = effectiveItemRecords(records, projectId, items.map(i => i.resolution ? { ...i, resolution: null } : i), resolvedKeys, itemMilestoneCleared).byKey;
    for (const item of items) if (item.resolution && !byKey.has(item.key)) { const r = reopened.get(item.key); if (r) byKey.set(item.key, r); }
  }
  return new Map([...byKey].flatMap(([key, r]) => r.milestone && milestoneIds.has(r.milestone) ? [[key, { id: r.id, milestone: r.milestone }] as const] : []));
}

export interface ItemMilestoneRequest { projectId: string; itemKey: string; milestone: string | null; source: string; sourceEventId?: string }
export interface ItemMilestoneResult { projectId: string; itemKey: string; itemMilestoneId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: projectIdSchema, itemKey: digest, milestone: milestoneIdSchema.nullable(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();

/**
 * 直近に生成したNOW項目の一覧にある、片付いていない項目を節目に振り分ける（nullで外す）。
 * 節目は今の並びにあって、まだ越えていないものに限る（並びにない節目はmissing、越えた節目はpassedで断る）。外すときは節目がなくても外せる。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 */
export async function setItemMilestone(config: HubConfig, request: ItemMilestoneRequest): Promise<ItemMilestoneResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      const previous = (await readItemMilestones(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || (previous.item_key !== r.itemKey && r.milestone !== null) || previous.milestone !== r.milestone) throw new Error('同じ受付IDで別の節目の振り分けが記録されています');
        await rebuild();
        return { projectId: r.projectId, itemKey: r.itemKey, itemMilestoneId: previous.id, deduped: true };
      }
    }
    assertOpen();
    const milestones = latestMilestones((await readProjectMilestones(vault)).records, r.projectId)?.milestones ?? [];
    const target = r.milestone === null ? undefined : milestones.find(m => m.id === r.milestone);
    if (r.milestone !== null && !target) throw new MilestoneError({ code: 'milestone-refused', cause: 'missing' });
    if (target?.passed_on !== undefined) throw new MilestoneError({ code: 'milestone-refused', cause: 'passed' });
    const list = (await readNowItems(vault, r.projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), r.projectId);
    const item = list.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    const closed = resolved.get(r.itemKey);
    if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    const { records } = await readItemMilestones(vault), ids = new Set(milestones.map(m => m.id));
    const current = effectiveItemMilestones(records, r.projectId, list, resolved, ids).get(r.itemKey);
    const unchanged = r.milestone === null ? !current : current?.milestone === r.milestone;
    if (unchanged && r.sourceEventId) {
      // 端末からの依頼が今の振り分けと同じ（別の端末や二度押しで同じ依頼が重なった）なら、受け付けて何も記録しない。
      const latest = lastItemRecord(records, r.projectId, list, resolved, r.itemKey);
      if (latest) return { projectId: r.projectId, itemKey: r.itemKey, itemMilestoneId: current?.id ?? latest.id, deduped: true };
    }
    if (r.milestone === null && !current) throw new ItemUnchangedError('この項目は、どの節目にも入っていません');
    if (current && current.milestone === r.milestone) throw new ItemUnchangedError('この項目は、既にこの節目に入っています');
    // 引き継いだ振り分けを外すときは、引き継ぎ元の記録を外す（項目のキーで外しても引き継ぎ元が残るため）。
    const carried = current ? records.find(x => x.id === current.id) : undefined;
    const on = r.milestone === null && carried && carried.item_key !== r.itemKey ? { key: carried.item_key, section: carried.section, text: carried.text, input_id: carried.input_id } : item;
    const record: ItemMilestoneRecord = {
      schema_version: 1, id: `IMS-${ulid()}`, project_id: r.projectId, item_key: on.key, section: on.section as ItemSection, text: on.text, input_id: on.input_id,
      milestone: r.milestone, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(itemMilestonePath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('節目の振り分けの記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, itemKey: r.itemKey, itemMilestoneId: record.id, deduped: false };
  });
}
