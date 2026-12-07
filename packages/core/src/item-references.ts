import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { inputIdSchema, readInputs } from './capture.js';
import { ItemTargetError, ItemUnchangedError, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemSection } from './item-resolutions.js';
import { assertRecordTarget, effectiveItemRecords, itemRecordScope, lastItemRecord } from './item-schedules.js';
import { REFERENCE_TITLE_CHARS, referenceTitleSchema } from './reference-marks.js';
import { findSecrets, secretSettings } from './secrets.js';
import type { HubConfig } from './types.js';

/**
 * NOWの「次の一手」「未解決」の項目に本人が添えた資料（取りかかるときに見る記録・URL）。
 * 資料棚（REFERENCES.md）はプロジェクトごとに並ぶだけなので、「この項目をやるときに、この資料を見る」というつながりを本人が付ける。
 * 場所・道具の札と同じく、AIは付けず推測もしない。本人の指定だけを記録し、原文・整理結果・資料棚は変えない。
 * URLの中身は取得しない。NOWには件数だけを示し（NOWは別AI向けのcontext・bundleの元になるため）、整理用のモデルへは渡さない。
 */
export const ITEM_REFERENCES_MAX = 5;
/** 資料にするURLの文字数の上限（資料棚のREFERENCE_URL_CHARSと同じ値。references.tsを読み込むと循環するので、ここに置く）。 */
export const ITEM_REFERENCE_URL_CHARS = 500;
/** 添える資料1件。inputは記録（メモ・作業要約。訂正を除いた元の入力のID）、urlはhttp・httpsのURL。titleは本人が付けた名前（任意）。 */
export const itemReferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('input'), input_id: inputIdSchema, title: referenceTitleSchema.optional() }).strict(),
  z.object({
    kind: z.literal('url'),
    url: z.string().max(ITEM_REFERENCE_URL_CHARS, `URLは${ITEM_REFERENCE_URL_CHARS}文字以内にしてください`).regex(/^https?:\/\/[^\s/?#]+[^\s]*$/, 'URLはhttp://かhttps://で始まる1行で書いてください')
      .regex(/^[^\p{Cc}\p{Cf}\p{Z}]+$/u, 'URLに空白や制御文字は使えません'),
    title: referenceTitleSchema.optional(),
  }).strict(),
]);
export type ItemReference = z.infer<typeof itemReferenceSchema>;
const referenceIdentity = (r: ItemReference) => r.kind === 'input' ? `input\n${r.input_id}` : `url\n${r.url}`;
/** 項目の資料の全体。添えた順で、同じ記録・同じURLを重ねない。 */
export const itemReferencesSchema = z.array(itemReferenceSchema).min(1, '資料を1件以上指定してください').max(ITEM_REFERENCES_MAX, `資料は1つの項目に${ITEM_REFERENCES_MAX}件までです`)
  .refine(list => new Set(list.map(referenceIdentity)).size === list.length, '同じ資料を重ねて指定できません');
/** NOW・CLIで項目の後ろに付ける資料の表示（名前は載せず件数だけ）。 */
export const referencesLabel = (list: readonly unknown[]): string => `資料${list.length}件`;
export { REFERENCE_TITLE_CHARS as ITEM_REFERENCE_TITLE_CHARS };

/** 添える資料を断る理由。input-missing: 記録がVaultにない / input-kind: メモ・作業要約でない（訂正・行動） / url-secret: URLに秘密情報らしい文字列がある / title-secret: 名前に秘密情報らしい文字列がある。 */
export const itemReferencesRefusalCauses = ['input-missing', 'input-kind', 'url-secret', 'title-secret'] as const;
export type ItemReferencesReason = { code: 'item-references-refused'; cause: typeof itemReferencesRefusalCauses[number] };
export class ItemReferencesError extends Error {
  constructor(readonly reason: ItemReferencesReason) { super(itemReferencesMessage(reason)); this.name = 'ItemReferencesError'; }
}
export function itemReferencesMessage(reason: ItemReferencesReason): string {
  return reason.cause === 'input-missing' ? '資料にする記録がVaultに見つかりません。同期してから、資料棚や検索で選び直してください。'
    : reason.cause === 'input-kind' ? '資料にできるのはメモと作業要約だけです。訂正したメモは元のメモを選んでください。'
    : reason.cause === 'url-secret' ? 'URLに秘密情報らしい文字列（トークンなど）が含まれるため、資料に添えませんでした。その部分を除いたURLを添えてください。'
    : '資料の名前に秘密情報らしい文字列があります。名前は項目一覧に残り、同期先の端末とバックアップにも入るので、別の名前にしてください。';
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const itemReferenceIdSchema = z.string().regex(/^IREF-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 1件の記録は項目の資料の全体。referencesがnullは資料をすべて外した記録。 */
export const itemReferenceRecordSchema = z.object({
  schema_version: z.literal(1), id: itemReferenceIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, references: itemReferencesSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemReferenceRecord = z.infer<typeof itemReferenceRecordSchema>;
export const itemReferenceDir = '90_system/item-references';
export const itemReferencePath = (id: string) => `${itemReferenceDir}/${id}.json`;
export const itemReferencesCleared = (r: Pick<ItemReferenceRecord, 'references'>) => r.references === null;
const sameReferences = (a: readonly ItemReference[] | null, b: readonly ItemReference[] | null) =>
  a === null ? b === null : b !== null && a.length === b.length && a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));

/**
 * 記録と、読めなかった記録のパス。不正な記録があってもNOWやHOMEの生成は止めず、doctorで示す。
 * 統合元のプロジェクトで添えた資料は、札と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。
 */
export async function readItemReferences(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemReferenceRecord[]; problems: string[] }> {
  const records: ItemReferenceRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(itemReferenceDir)) {
    if (!/^90_system\/item-references\/IREF-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemReferenceRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== itemReferencePath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/**
 * 今のNOW項目に効く資料。引き継ぎの規則は札と同じ（作業要約が届いて根拠が変わっても、同じ欄・同じ本文なら引き継ぐ）。
 */
export function effectiveReferences(records: ItemReferenceRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }): Map<string, ItemReference[]> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, itemReferencesCleared);
  return new Map([...byKey].flatMap(([key, r]) => r.references ? [[key, r.references.map(x => ({ ...x }))] as const] : []));
}

/**
 * 添える資料を確かめる（Writerロック内）。記録は、Vaultにあるメモ・作業要約の元の入力だけ（訂正・本人の行動は資料にしない）。
 * URLと名前は、秘密情報らしい文字列（クエリのトークンなど）を含むものを断る（項目一覧は同期先の端末とバックアップに残るため）。
 * 秘密情報の検出を止める設定では調べない（資料棚の名前と同じ）。[references]は新しく加える資料、[titles]は新しく付けた・変えた名前。
 */
async function assertReferencesLocked(config: HubConfig, references: readonly ItemReference[], titles: readonly string[]): Promise<void> {
  const inputs = references.some(r => r.kind === 'input') ? await readInputs(config) : [];
  const settings = secretSettings(config);
  for (const r of references) {
    if (r.kind === 'input') {
      const input = inputs.find(i => i.id === r.input_id);
      if (!input) throw new ItemReferencesError({ code: 'item-references-refused', cause: 'input-missing' });
      if (input.kind !== 'memo' && input.kind !== 'work-summary') throw new ItemReferencesError({ code: 'item-references-refused', cause: 'input-kind' });
    } else if (findSecrets(r.url, settings).length) throw new ItemReferencesError({ code: 'item-references-refused', cause: 'url-secret' });
  }
  if (titles.some(t => findSecrets(t, settings).length)) throw new ItemReferencesError({ code: 'item-references-refused', cause: 'title-secret' });
}

export interface ItemReferencesRequest { projectId: string; itemKey: string; references: ItemReference[] | null; source: string; sourceEventId?: string }
export interface ItemReferencesResult { projectId: string; itemKey: string; referenceId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: itemScopeSchema, itemKey: digest, references: itemReferencesSchema.nullable(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();

/**
 * 直近に生成したNOW項目の一覧にある、片付いていない項目の資料を、指定した全体に置き換える（nullで外す）。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 */
export async function setItemReferences(config: HubConfig, request: ItemReferencesRequest): Promise<ItemReferencesResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { unassigned, rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      const previous = (await readItemReferences(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || (previous.item_key !== r.itemKey && r.references !== null) || !sameReferences(previous.references, r.references)) throw new Error('同じ受付IDで別の資料が記録されています');
        await rebuild();
        return { projectId: r.projectId, itemKey: r.itemKey, referenceId: previous.id, deduped: true };
      }
    }
    assertOpen();
    const list = (await readNowItems(vault, r.projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), r.projectId);
    const item = list.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    assertRecordTarget(unassigned, item);
    // 片付いた項目の資料は付けも外しもしない（戻したときは、片付ける前の資料のまま戻る）。
    const closed = resolved.get(r.itemKey);
    if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    const { records } = await readItemReferences(vault), current = effectiveItemRecords(records, r.projectId, list, resolved, itemReferencesCleared).byKey.get(r.itemKey);
    const unchanged = sameReferences(current?.references ?? null, r.references);
    if (unchanged && r.sourceEventId) {
      // 端末からの依頼が今の資料と同じなら、望んだ状態になっているので受け付けて何も記録しない。
      const latest = current ?? lastItemRecord(records, r.projectId, list, resolved, r.itemKey);
      if (latest) return { projectId: r.projectId, itemKey: r.itemKey, referenceId: latest.id, deduped: true };
    }
    if (r.references === null && !current) throw new ItemUnchangedError('この項目に外す資料はありません');
    if (unchanged) throw new ItemUnchangedError('この項目には既に同じ資料が添えてあります');
    // 今と同じ資料はそのまま残せるよう、新しく加える資料だけを確かめる（添えた後に元のメモが整理し直されても、外す・名前を変えるはできる）。
    const before = new Map((current?.references ?? []).map(x => [referenceIdentity(x), x.title]));
    const next = r.references ?? [];
    await assertReferencesLocked(config, next.filter(x => !before.has(referenceIdentity(x))), next.flatMap(x => x.title !== undefined && before.get(referenceIdentity(x)) !== x.title ? [x.title] : []));
    // 引き継いだ資料を外すときは、引き継ぎ元の記録を外す（項目のキーで外しても引き継ぎ元が残るため）。
    const target = r.references === null && current && current.item_key !== r.itemKey ? { key: current.item_key, section: current.section, text: current.text, input_id: current.input_id } : item;
    const record: ItemReferenceRecord = {
      schema_version: 1, id: `IREF-${ulid()}`, project_id: r.projectId, item_key: target.key, section: target.section as ItemSection, text: target.text, input_id: target.input_id,
      references: r.references, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(itemReferencePath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('資料の記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, itemKey: r.itemKey, referenceId: record.id, deduped: false };
  });
}
