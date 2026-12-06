import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { ItemTargetError, ItemUnchangedError, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemSection } from './item-resolutions.js';
import { assertRecordTarget, effectiveItemRecords, itemRecordScope, lastItemRecord } from './item-schedules.js';
// people.tsはviews.tsを通してこのファイルを読み込むため、人のIDの形はここで書く（読み込みの順で未定義にならないように）。
import { PersonDefinitionError, inspectPeople } from './people.js';
import type { HubConfig } from './types.js';

/**
 * NOWの「次の一手」「未解決」の項目に本人が付けた「次に話すこと」の印（その人に会ったときに聞く・伝えること）。
 * 相手は本人が登録した人（40_people/<id>/person.md）だけで、1つの項目に1人。AIは付けず本人の指定だけを記録する。
 * 連絡待ち（相手の返事を待つ）とは向きが逆で、こちらから持ち出す話題の印。原文・整理結果・解決報告は変えない。
 * 相手は人の画面（SUMMARY.md）と項目一覧（now-items）・アプリにだけ示し、NOW.md（別AI向けのcontext・bundleの元）と整理用のモデルへ渡す資料には載せない。
 */
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const agendaIdSchema = z.string().regex(/^AGD-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 相手の人のID（people.tsの`personIdSchema`と同じ形）。 */
const personIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/);
/** 1件の記録は項目の「次に話すこと」の全体（相手）。personがnullは印を外した記録。 */
export const itemAgendaRecordSchema = z.object({
  schema_version: z.literal(1), id: agendaIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, person: personIdSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemAgendaRecord = z.infer<typeof itemAgendaRecordSchema>;
export const agendaDir = '90_system/item-agendas';
export const agendaPath = (id: string) => `${agendaDir}/${id}.json`;
export const agendaCleared = (r: ItemAgendaRecord) => r.person === null;

/** 項目一覧（now-items）に載せる「次に話すこと」。idは効いている記録、personは相手の人のID。 */
export interface NowItemAgenda { id: string; person: string }

/**
 * 記録と、読めなかった記録のパス。不正な記録があってもNOWやHOMEの生成は止めず、doctorで示す。
 * 統合元のプロジェクトで付けた印は、日付と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。
 */
export async function readItemAgendas(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemAgendaRecord[]; problems: string[] }> {
  const records: ItemAgendaRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(agendaDir)) {
    if (!/^90_system\/item-agendas\/AGD-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemAgendaRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== agendaPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/**
 * 今のNOW項目に効く「次に話すこと」。引き継ぎの規則は期日と同じ（作業要約が届いて根拠が変わっても、同じ欄・同じ本文なら引き継ぐ）。
 * 引き継ぎ先のない印は、手間の目安と同じく付け直しを求めず、そのまま使わない（項目がNOWから外れたら、話す理由も一緒に外れたため）。
 */
export function effectiveAgendas(records: ItemAgendaRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }): Map<string, NowItemAgenda> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, agendaCleared);
  return new Map([...byKey].flatMap(([key, r]) => r.person ? [[key, { id: r.id, person: r.person }] as const] : []));
}

export interface ItemAgendaRequest { projectId: string; itemKey: string; person: string | null; source: string; sourceEventId?: string }
export interface ItemAgendaResult { projectId: string; itemKey: string; agendaId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: itemScopeSchema, itemKey: digest, person: personIdSchema.nullable(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();

/**
 * 直近に生成したNOW項目の一覧にある、片付いていない項目に「次に話すこと」の印を付ける（nullで外す）。
 * 相手は登録済みの人に限る（外された人・登録前の人は断る）。外すときは、相手が外されていても外せる。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 */
export async function setItemAgenda(config: HubConfig, request: ItemAgendaRequest): Promise<ItemAgendaResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { unassigned, rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      // 引き継いだ印を外した記録は、引き継ぎ元のキーで残る。
      const previous = (await readItemAgendas(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || (previous.item_key !== r.itemKey && r.person !== null) || previous.person !== r.person) throw new Error('同じ受付IDで別の「次に話すこと」が記録されています');
        await rebuild();
        return { projectId: r.projectId, itemKey: r.itemKey, agendaId: previous.id, deduped: true };
      }
    }
    // 統合済みのプロジェクトの項目は統合先のNOWにある（キーも統合先のものになる）。
    assertOpen();
    if (r.person !== null && !(await inspectPeople(vault)).people.some(p => p.id === r.person)) throw new PersonDefinitionError({ code: 'person-missing' }, '話す相手が登録されていません。人を登録してから付けてください');
    const list = (await readNowItems(vault, r.projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), r.projectId);
    const item = list.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    assertRecordTarget(unassigned, item);
    // 片付いた項目の印は付けも外しもしない（戻したときは、片付ける前の印のまま戻る）。
    const closed = resolved.get(r.itemKey);
    if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    const { records } = await readItemAgendas(vault), current = effectiveItemRecords(records, r.projectId, list, resolved, agendaCleared).byKey.get(r.itemKey);
    const unchanged = r.person === null ? !current : current?.person === r.person;
    if (unchanged && r.sourceEventId) {
      // 端末からの依頼が今の印と同じ（別の端末や二度押しで同じ依頼が重なった）なら、望んだ状態になっているので受け付けて何も記録しない。
      // 再試行し続けないよう、今の印の記録（外した依頼なら、この項目の最後の記録）を返す。
      const latest = current ?? lastItemRecord(records, r.projectId, list, resolved, r.itemKey);
      if (latest) return { projectId: r.projectId, itemKey: r.itemKey, agendaId: latest.id, deduped: true };
    }
    if (r.person === null && !current) throw new ItemUnchangedError('この項目に外す「次に話すこと」はありません');
    if (current && current.person === r.person) throw new ItemUnchangedError('この項目には既に同じ相手の「次に話すこと」が付いています');
    // 引き継いだ印を外すときは、引き継ぎ元の記録を外す（項目のキーで外しても引き継ぎ元が残るため）。
    const target = r.person === null && current && current.item_key !== r.itemKey ? { key: current.item_key, section: current.section, text: current.text, input_id: current.input_id } : item;
    const record: ItemAgendaRecord = {
      schema_version: 1, id: `AGD-${ulid()}`, project_id: r.projectId, item_key: target.key, section: target.section as ItemSection, text: target.text, input_id: target.input_id,
      person: r.person, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(agendaPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('「次に話すこと」の記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, itemKey: r.itemKey, agendaId: record.id, deduped: false };
  });
}
