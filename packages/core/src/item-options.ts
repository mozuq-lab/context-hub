import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { ItemTargetError, ItemUnchangedError, UNASSIGNED_SCOPE, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemResolution, type ItemSection, type NowItem } from './item-resolutions.js';
import { effectiveItemRecords, itemRecordScope, lastItemRecord, scheduleDateSchema } from './item-schedules.js';
import { waitingDays } from './item-waits.js';
import { DECISION_REASON_CHARS, ITEM_OPTIONS_MAX, OPTION_LABEL_CHARS, decidedTextSchema, decisionReasonSchema, oneLine } from './item-decided-fields.js';
import type { HubConfig } from './types.js';
import { todayIn } from './day-rule.js';

export { DECIDED_CHARS, DECISION_REASON_CHARS, ITEM_OPTIONS_MAX, OPTION_LABEL_CHARS, decidedSchema, decidedTextSchema, decisionReasonSchema } from './item-decided-fields.js';

/**
 * NOWの「未解決」の項目に本人が並べた選択肢（「AとBのどちらにするか」を比べて決めるための候補）。
 * 選択肢は2〜4個で、それぞれ名前と、任意の良い点・気になる点のひとことを持つ。sinceは最初に並べた日（並べ直しても変えない）。
 * 決めるときは、完了・解決の報告（item-resolution）に選んだ選択肢の名前と理由を添える。決めた記録は、そのときの選択肢の並びに
 * decision（選んだ名前・理由・解決の記録ID）を足した記録としてここに残し、経緯（HISTORY.md）と項目の詳細に「◯◯にした」として示す。
 * 選択肢を並べていない未解決や、並べた案のどれでもないものに決めたときは、本人が決めたことを1行で書ける。こちらは解決の記録（item-resolutions）の
 * decidedに残し（選択肢の並びがなくても残せるように）、表示では選択肢から決めたものと同じに扱う（decisionsByResolution）。
 * AIは選択肢を作らず、選ばない。選択肢は本人のためのもので、NOW.md（別AI向けのcontext・bundleの元）と整理用のモデルへ渡す資料には
 * 載せない。NOWには「選択肢N個」の件数だけを示し、中身は項目一覧（now-items）・項目の詳細・アプリにだけ示す（決めた選択肢と理由・見送った案はHISTORY.mdにも残す）。
 * 並べられるのはプロジェクトの「未解決」の項目だけ（次の一手・プロジェクト未定の行動は、決めることではなくやることのため）。
 */
export const ITEM_OPTIONS_MIN = 2;
export const OPTION_NOTE_CHARS = 80;
/** 選択肢を並べてから、この日数がたっても決めていない未解決を、週次レビューに「決めかねている問い」として出す。 */
export const OPTIONS_UNDECIDED_DAYS = 14;

/** 選択肢1つ。labelは名前、prosは良い点、consは気になる点（どちらも任意）。 */
export const itemOptionSchema = z.object({ label: oneLine('選択肢の名前', OPTION_LABEL_CHARS), pros: oneLine('良い点', OPTION_NOTE_CHARS).optional(), cons: oneLine('気になる点', OPTION_NOTE_CHARS).optional() }).strict();
export type ItemOption = z.infer<typeof itemOptionSchema>;
/** 選択肢の並び。同じ名前の選択肢は置けない（決めるときに名前で選ぶため）。 */
export const itemOptionListSchema = z.array(itemOptionSchema).min(ITEM_OPTIONS_MIN, `選択肢は${ITEM_OPTIONS_MIN}個以上並べてください`).max(ITEM_OPTIONS_MAX, `選択肢は${ITEM_OPTIONS_MAX}個までです`)
  .refine(list => new Set(list.map(o => o.label)).size === list.length, '同じ名前の選択肢があります');
/** 印の全体。sinceは最初に並べた日（設定の1日の区切りで数えた日）、listは選択肢の並び。 */
export const itemOptionsSchema = z.object({ since: scheduleDateSchema, list: itemOptionListSchema }).strict();
export type ItemOptions = z.infer<typeof itemOptionsSchema>;
const resolutionIdSchema = z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 決めた記録。chosenは選んだ選択肢の名前、reasonは理由（任意）、resolutionは同時に書いた解決の記録のID。 */
export const itemDecisionSchema = z.object({ chosen: oneLine('選んだ選択肢', OPTION_LABEL_CHARS), reason: decisionReasonSchema.optional(), resolution: resolutionIdSchema }).strict();
export type ItemDecision = z.infer<typeof itemDecisionSchema>;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const optionsIdSchema = z.string().regex(/^OPT-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 1件の記録は項目の選択肢の全体。optionsがnullは選択肢を外した記録。decisionは決めた記録（選んだ名前は並びにあるもの）。 */
export const itemOptionsRecordSchema = z.object({
  schema_version: z.literal(1), id: optionsIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, options: itemOptionsSchema.nullable(), decision: itemDecisionSchema.optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict().refine(r => r.decision === undefined || (r.options !== null && r.options.list.some(o => o.label === r.decision!.chosen)), '選んだ選択肢が並びにありません');
export type ItemOptionsRecord = z.infer<typeof itemOptionsRecordSchema>;
export const optionsDir = '90_system/item-options';
export const optionsPath = (id: string) => `${optionsDir}/${id}.json`;
export const optionsCleared = (r: Pick<ItemOptionsRecord, 'options'>) => r.options === null;

/** 項目一覧（now-items）に載せる選択肢。idは効いている記録。 */
export interface NowItemOptions { id: string; since: string; list: ItemOption[] }

/** 断った理由。not-open: 未解決ではない / unassigned: プロジェクト未定の行 / no-options: 選択肢を並べていない / choice-missing: 選んだ名前が今の並びにない / not-resolve: 解決以外の報告に選択肢を添えた / decided-target: 決めたことを、プロジェクトの未解決を解決にする以外の報告に添えた。 */
export const itemOptionsRefusalCauses = ['not-open', 'unassigned', 'no-options', 'choice-missing', 'not-resolve', 'decided-target'] as const;
export type ItemOptionsReason = { code: 'options-refused'; cause: typeof itemOptionsRefusalCauses[number] };
export class ItemOptionsError extends Error {
  constructor(readonly reason: ItemOptionsReason) { super(itemOptionsMessage(reason)); this.name = 'ItemOptionsError'; }
}
export function itemOptionsMessage(reason: ItemOptionsReason): string {
  switch (reason.cause) {
    case 'not-open': return '選択肢を並べられるのは「未解決」の項目だけです。次の一手は、そのまま進めるか完了にしてください。';
    case 'unassigned': return 'プロジェクト未定の行には選択肢を並べられません。プロジェクトに移してから、その未解決に並べてください。';
    case 'no-options': return 'この項目には選択肢が並んでいません。同期して今の項目を確かめてください。';
    case 'choice-missing': return '選んだ選択肢が、今の並びにありません。別の端末などで選択肢が直された可能性があります。同期して今の選択肢から選び直してください。';
    case 'not-resolve': return '選んだ選択肢を添えられるのは、解決にするときだけです。';
    case 'decided-target': return '決めたことを書けるのは、プロジェクトの「未解決」を解決にするときだけです。次の一手とプロジェクト未定の行は、そのまま完了にしてください。';
  }
}

/**
 * 記録と、読めなかった記録のパス。不正な記録があってもNOWやHOMEの生成は止めず、doctorで示す。
 * 統合元のプロジェクトで並べた選択肢は、日付と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。
 */
export async function readItemOptions(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemOptionsRecord[]; problems: string[] }> {
  const records: ItemOptionsRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(optionsDir)) {
    if (!/^90_system\/item-options\/OPT-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemOptionsRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== optionsPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

const listed = (o: ItemOption): ItemOption => ({ label: o.label, ...(o.pros !== undefined ? { pros: o.pros } : {}), ...(o.cons !== undefined ? { cons: o.cons } : {}) });

/**
 * 今のNOW項目に効く選択肢。引き継ぎの規則は期日と同じ（作業要約が届いて根拠が変わっても、同じ欄・同じ本文なら引き継ぐ）。
 * 決めて解決にした項目は欄から外れるので載らない。未解決に戻すと、決めたときの並びのまま戻る。
 */
export function effectiveOptions(records: ItemOptionsRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }): Map<string, NowItemOptions> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, optionsCleared);
  return new Map([...byKey].flatMap(([key, r]) => r.options ? [[key, { id: r.id, since: r.options.since, list: r.options.list.map(listed) }] as const] : []));
}

/** NOWの行末に付ける表示。選択肢の中身は載せない（NOWは別AI向けの資料の元になるため）。 */
export const optionsLabel = (options: Pick<NowItemOptions, 'list'>): string => `選択肢${options.list.length}個`;
/** 選択肢を並べてOPTIONS_UNDECIDED_DAYS日以上たっても決めていないか（週次レビューで、決める・選択肢を直す・外すを選ぶ）。 */
export const optionsUndecided = (options: Pick<NowItemOptions, 'since'>, today: string): boolean => waitingDays(options.since, today) >= OPTIONS_UNDECIDED_DAYS;

/** 解決に結び付いた決めたこと（ふつうに解決にしただけならない）。writtenは、選択肢から選ばずに本人が書いたもの（chosen.labelが書いた文で、othersは並んでいた選択肢）。idは残した記録のID。 */
export interface ResolvedDecision { chosen: ItemOption; reason?: string; others: ItemOption[]; id: string; written?: true }
/** 決めたことを、解決の記録IDで引く表。選択肢から決めた記録と、解決の記録に本人が書いた決めたことを合わせる。経緯（HISTORY.md）と項目の詳細で、解決の行に「◯◯にした」を添えるのに使う。 */
export function decisionsByResolution(records: readonly ItemOptionsRecord[], resolutions: readonly Pick<ItemResolution, 'id' | 'decided'>[]): Map<string, ResolvedDecision> {
  const result = new Map<string, ResolvedDecision>();
  for (const { id, decided } of resolutions) if (decided)
    result.set(id, { chosen: { label: decided.text }, ...(decided.reason !== undefined ? { reason: decided.reason } : {}), others: (decided.passed ?? []).map(label => ({ label })), id, written: true });
  for (const r of records) {
    if (!r.decision || !r.options) continue;
    const chosen = r.options.list.find(o => o.label === r.decision!.chosen)!;
    result.set(r.decision.resolution, { chosen: listed(chosen), ...(r.decision.reason !== undefined ? { reason: r.decision.reason } : {}), others: r.options.list.filter(o => o !== chosen).map(listed), id: r.id });
  }
  return result;
}
/** 解決の行に添える文（「◯◯にした（理由: …）。見送った案: △△・□□」）。 */
export function decisionLabel(d: Pick<ResolvedDecision, 'chosen' | 'reason' | 'others'>): string {
  return `「${d.chosen.label}」にした${d.reason ? `（理由: ${d.reason}）` : ''}${d.others.length ? `。見送った案: ${d.others.map(o => o.label).join('・')}` : ''}`;
}

/** 本人のメモを含めないときに、解決の行に添える文（何に決めたかは示さない）。 */
export const decisionHowLabel = (d: Pick<ResolvedDecision, 'written'>): string => d.written ? '決めたことを書いた' : '並べた選択肢から決めた';

/** 選択肢を置く項目の確かめ（プロジェクトの、未解決の、片付いていない項目）。 */
function assertOptionsTarget(projectId: string, item: Pick<NowItem, 'section'>): void {
  if (projectId === UNASSIGNED_SCOPE) throw new ItemOptionsError({ code: 'options-refused', cause: 'unassigned' });
  if (item.section !== 'open') throw new ItemOptionsError({ code: 'options-refused', cause: 'not-open' });
}

export interface ItemOptionsRequest { projectId: string; itemKey: string; options: ItemOption[] | null; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface ItemOptionsResult { projectId: string; itemKey: string; optionsId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: itemScopeSchema, itemKey: digest, options: itemOptionListSchema.nullable(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional(),
}).strict();
const sameList = (a: readonly ItemOption[] | null | undefined, b: readonly ItemOption[] | null | undefined) => JSON.stringify(a?.map(listed) ?? null) === JSON.stringify(b?.map(listed) ?? null);

/**
 * 直近に生成したNOW項目の一覧にある、片付いていない未解決に選択肢を並べる（nullで外す）。並びは変更後の全体で、名前で比べる。
 * 最初に並べた日は今日にし、並べ直しても変えない（外してから並べ直すと、その日から数え直す）。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 */
export async function setItemOptions(config: HubConfig, request: ItemOptionsRequest): Promise<ItemOptionsResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  if (r.projectId === UNASSIGNED_SCOPE) throw new ItemOptionsError({ code: 'options-refused', cause: 'unassigned' });
  return vault.withLock(async () => {
    const { rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      const previous = (await readItemOptions(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.decision || previous.project_id !== r.projectId || (previous.item_key !== r.itemKey && r.options !== null) || !sameList(previous.options?.list, r.options)) throw new Error('同じ受付IDで別の選択肢が記録されています');
        await rebuild();
        return { projectId: r.projectId, itemKey: r.itemKey, optionsId: previous.id, deduped: true };
      }
    }
    // 統合済みのプロジェクトの項目は統合先のNOWにある（キーも統合先のものになる）。
    assertOpen();
    const list = (await readNowItems(vault, r.projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), r.projectId);
    const item = list.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    assertOptionsTarget(r.projectId, item);
    // 片付いた項目の選択肢は並べも外しもしない（戻したときは、片付ける前の並びのまま戻る）。
    const closed = resolved.get(r.itemKey);
    if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    const { records } = await readItemOptions(vault), current = effectiveItemRecords(records, r.projectId, list, resolved, optionsCleared).byKey.get(r.itemKey);
    const unchanged = sameList(current?.options?.list, r.options);
    if (unchanged && r.sourceEventId) {
      // 端末からの依頼が今の並びと同じ（別の端末や二度押しで同じ依頼が重なった）なら、望んだ状態になっているので受け付けて何も記録しない。
      const latest = current ?? lastItemRecord(records, r.projectId, list, resolved, r.itemKey);
      if (latest) return { projectId: r.projectId, itemKey: r.itemKey, optionsId: latest.id, deduped: true };
    }
    if (r.options === null && !current) throw new ItemUnchangedError('この項目には選択肢が並んでいません');
    if (unchanged) throw new ItemUnchangedError('この項目には既に同じ選択肢が並んでいます');
    // 引き継いだ並びを外すときは、引き継ぎ元の記録を外す（項目のキーで外しても引き継ぎ元が残るため）。
    const target = r.options === null && current && current.item_key !== r.itemKey ? { key: current.item_key, section: current.section, text: current.text, input_id: current.input_id } : item;
    const record: ItemOptionsRecord = {
      schema_version: 1, id: `OPT-${ulid()}`, project_id: r.projectId, item_key: target.key, section: target.section as ItemSection, text: target.text, input_id: target.input_id,
      options: r.options ? { since: current?.options?.since ?? todayIn(config, r.now), list: r.options.map(listed) } : null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(optionsPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('選択肢の記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, itemKey: r.itemKey, optionsId: record.id, deduped: false };
  });
}

/** 選択肢から決めるときに解決の報告へ添えるもの。chosenは選んだ選択肢の名前、reasonは理由（任意）。 */
export const decisionRequestSchema = z.object({ chosen: oneLine('選んだ選択肢', OPTION_LABEL_CHARS), reason: decisionReasonSchema.optional() }).strict();
export type DecisionRequest = z.infer<typeof decisionRequestSchema>;
/** 選択肢を使わずに決めたことを書くときに、解決の報告へ添えるもの。decidedは決めたこと、reasonは理由（任意）。 */
export const writtenDecisionSchema = z.object({ decided: decidedTextSchema, reason: decisionReasonSchema.optional() }).strict();
export type WrittenDecision = z.infer<typeof writtenDecisionSchema>;

/** 項目に今効いている選択肢の名前（Writerロック内）。決めたことを書いて解決にするとき、見送った案として残す。 */
export async function optionLabelsLocked(vault: Vault, projectId: string, item: Pick<NowItem, 'key'>, items: NowItem[], resolvedKeys: { has(key: string): boolean }): Promise<string[]> {
  const current = effectiveItemRecords((await readItemOptions(vault)).records, projectId, items, resolvedKeys, optionsCleared).byKey.get(item.key);
  return current?.options?.list.map(o => o.label) ?? [];
}

/**
 * Writerロック内で、解決の報告に添えた「決めた記録」を用意する（item-resolutions.tsのsetItemResolutionから呼ぶ）。
 * 同じ受付IDで先に書いた決めた記録があれば、それを返す（決めた記録を書いた後、解決の記録を書く前に停止した場合の再送）。
 * なければ、今効いている選択肢の並びに選んだ名前があることを確かめ、書くべき記録（まだ書いていない）を返す。
 */
export async function prepareDecisionLocked(vault: Vault, request: { projectId: string; item: NowItem; items: NowItem[]; resolvedKeys: { has(key: string): boolean }; decision: DecisionRequest; resolutionId: string; source: string; sourceEventId?: string; superseded?: (resolutionId: string) => boolean }): Promise<{ written: ItemOptionsRecord } | { record: ItemOptionsRecord }> {
  const { projectId, item, decision } = request;
  if (request.sourceEventId) {
    // 同じ受付IDの記録が複数あるとき（下の書き直し）は、新しいものを使う。
    const previous = (await readItemOptions(vault, { raw: true })).records.filter(x => x.source === request.source && x.source_event_id === request.sourceEventId).sort((a, b) => a.id.localeCompare(b.id)).at(-1);
    if (previous) {
      if (!previous.decision || previous.project_id !== projectId || previous.item_key !== item.key || previous.decision.chosen !== decision.chosen || previous.decision.reason !== decision.reason) throw new Error('同じ受付IDで別の決め方が記録されています');
      // 停止の後、この項目が別の報告で解決・再開されていたら、残した解決の記録IDはそれより古く並び、今の状態を表さない。
      // 決めた記録を新しい解決の記録IDで書き直す（古い決めた記録は、書かれなかった解決の記録を指したまま使われない）。
      if (request.superseded?.(previous.decision.resolution)) {
        return { record: { ...previous, id: `OPT-${ulid()}`, decision: { ...previous.decision, resolution: request.resolutionId }, created_at: new Date().toISOString() } };
      }
      return { written: previous };
    }
  }
  assertOptionsTarget(projectId, item);
  const current = effectiveItemRecords((await readItemOptions(vault)).records, projectId, request.items, request.resolvedKeys, optionsCleared).byKey.get(item.key);
  if (!current?.options) throw new ItemOptionsError({ code: 'options-refused', cause: 'no-options' });
  if (!current.options.list.some(o => o.label === decision.chosen)) throw new ItemOptionsError({ code: 'options-refused', cause: 'choice-missing' });
  // 決めた記録は、決めた項目のキーに書く（今の並びは引き継ぎ元のキーの記録のこともある）。未解決に戻すと、この並びが効く。
  return { record: {
    schema_version: 1, id: `OPT-${ulid()}`, project_id: projectId, item_key: item.key, section: item.section, text: item.text, input_id: item.input_id,
    options: { since: current.options.since, list: current.options.list.map(listed) },
    decision: { chosen: decision.chosen, ...(decision.reason !== undefined ? { reason: decision.reason } : {}), resolution: request.resolutionId },
    source: request.source, ...(request.sourceEventId ? { source_event_id: request.sourceEventId } : {}), created_at: new Date().toISOString(),
  } };
}

/** 決めた記録を書く（Writerロック内）。 */
export async function writeDecisionLocked(vault: Vault, record: ItemOptionsRecord): Promise<void> {
  if (!await vault.create(optionsPath(record.id), JSON.stringify(itemOptionsRecordSchema.parse(record), null, 2) + '\n')) throw new Error('選択肢の記録が競合しました');
}

/** CLI用: 項目に今効いている選択肢（統合の読み替えと引き継ぎを当てる）。 */
export async function currentItemOptions(vault: Vault, projectId: string, itemKey: string): Promise<NowItemOptions | undefined> {
  const list = (await readNowItems(vault, projectId))?.items ?? [];
  if (!list.some(i => i.key === itemKey)) return undefined;
  return effectiveOptions((await readItemOptions(vault)).records, projectId, list, activeResolutions(await readItemResolutions(vault), projectId)).get(itemKey);
}
