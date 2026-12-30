import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { ItemTargetError, ItemUnchangedError, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemSection } from './item-resolutions.js';
import { addDays, assertRecordTarget, effectiveItemRecords, itemRecordScope, lastItemRecord, scheduleDateSchema } from './item-schedules.js';
import { SomedayError } from './item-somedays.js';
import { waitingDays } from './item-waits.js';
import type { NowItemQuestion } from './item-question-fields.js';
import type { HubConfig } from './types.js';
import { todayIn } from './day-rule.js';

/**
 * NOWの「次の一手」「未解決」の項目に本人が付けた「AIに任せる」の印（調査・下書き・コード修正など、AIエージェントに頼める作業）。
 * 期日・連絡待ちと同じく、AIは付けず本人の指定だけを記録する。原文・整理結果・解決報告は変えない。
 * sinceは任せた日（設定の1日の区切りで数えた日）、toは任せる相手のAI（任意。codex・Claude Codeなど）、noteは頼むときのひとこと（任意）。
 * 印を付けた項目は、MCPの読み取り専用のツール（contexthub_delegated）でエージェントが受け取れる。自動で作業を始める仕組みではない。
 * ひとことは本人がエージェントへ書いたもので、NOW.md（別AI向けのcontext・bundleの元）と整理用のモデルへ渡す資料には載せない。
 * NOWには印と任せた日だけを示し、相手とひとことは項目一覧（now-items）・HOME・MCPのcontexthub_delegated・アプリにだけ示す。
 */
export const DELEGATION_TO_CHARS = 40;
export const DELEGATION_NOTE_CHARS = 200;
/** 任せて（またはエージェントが最後に名指しして）からこの日数、動きのない項目を週次レビューに出す。 */
export const DELEGATION_STALE_DAYS = 14;
const oneLine = (label: string, max: number) => z.string().min(1, `${label}が空です`).max(max, `${label}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\u2028\u2029]+$/u, `${label}は1行で書いてください`).refine(v => v.trim() === v, `${label}の前後に空白は付けられません`);
/** 任せる相手のAI。1行で、制御文字を含めず、前後に空白を付けない。 */
export const delegationToSchema = oneLine('任せる相手', DELEGATION_TO_CHARS);
/** 頼むときのひとこと。1行で、制御文字を含めず、前後に空白を付けない。 */
export const delegationNoteSchema = oneLine('ひとこと', DELEGATION_NOTE_CHARS);
export const itemDelegationSchema = z.object({ since: scheduleDateSchema, to: delegationToSchema.optional(), note: delegationNoteSchema.optional() }).strict();
export type ItemDelegation = z.infer<typeof itemDelegationSchema>;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const delegationIdSchema = z.string().regex(/^DELEG-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 1件の記録は項目の「AIに任せる」の全体（任せた日・相手・ひとこと）。delegationがnullは印を外した記録。 */
export const itemDelegationRecordSchema = z.object({
  schema_version: z.literal(1), id: delegationIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, delegation: itemDelegationSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemDelegationRecord = z.infer<typeof itemDelegationRecordSchema>;
export const delegationDir = '90_system/item-delegations';
export const delegationPath = (id: string) => `${delegationDir}/${id}.json`;
export const delegationCleared = (r: Pick<ItemDelegationRecord, 'delegation'>) => r.delegation === null;

/** 項目一覧（now-items）に載せる「AIに任せる」の印。idは効いている記録。 */
export interface NowItemDelegation { id: string; since: string; to?: string; note?: string }

/**
 * 記録と、読めなかった記録のパス。不正な記録があってもNOWやHOMEの生成は止めず、doctorで示す。
 * 統合元のプロジェクトで付けた印は、日付と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。
 */
export async function readItemDelegations(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemDelegationRecord[]; problems: string[] }> {
  const records: ItemDelegationRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(delegationDir)) {
    if (!/^90_system\/item-delegations\/DELEG-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemDelegationRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== delegationPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/**
 * 今のNOW項目に効く「AIに任せる」の印。引き継ぎの規則は期日と同じ（作業要約が届いて根拠が変わっても、同じ欄・同じ本文なら引き継ぐ）。
 * 引き継ぎ先のない印は、連絡待ちと同じく付け直しを求めず、そのまま使わない（項目がNOWから外れたら、任せる理由も一緒に外れたため）。
 */
export function effectiveDelegations(records: ItemDelegationRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }): Map<string, NowItemDelegation> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, delegationCleared);
  return new Map([...byKey].flatMap(([key, r]) => r.delegation ? [[key, { id: r.id, since: r.delegation.since, ...(r.delegation.to !== undefined ? { to: r.delegation.to } : {}), ...(r.delegation.note !== undefined ? { note: r.delegation.note } : {}) }] as const] : []));
}

/** NOWの行末に付ける表示。相手とひとことは載せない（NOWは別AI向けの資料の元になるため）。 */
export const delegationLabel = (delegation: Pick<NowItemDelegation, 'since'>): string => `AIに任せた ${delegation.since}から`;
/** AIからの質問（item-questions）のうち、最後に動いた日の判定に使う欄。 */
type DelegationQuestion = Pick<NowItemQuestion, 'state' | 'asked_on' | 'answered_on'>;
/** 任せた項目の動きを決めるもの。workedは作業したAIが作業要約でこの項目を最後に名指しした日（項目一覧のworked.on）、questionはAIからの質問。 */
export interface DelegationActivity { worked?: string | undefined; question?: DelegationQuestion | undefined }
/** 項目一覧の1件から、任せた項目の動きを取り出す。 */
export const delegationActivity = (item: { worked?: { on: string } | undefined; question?: DelegationQuestion | undefined }): DelegationActivity => ({ worked: item.worked?.on, question: item.question });
/** 最後に動いた日: 任せた日、作業したAIが項目を名指しした日、AIが質問した日、本人が答えた（取り下げた）日のうち最も新しい日。 */
export const delegationMoved = (delegation: Pick<NowItemDelegation, 'since'>, { worked, question }: DelegationActivity = {}): string =>
  [worked, question?.asked_on, question?.answered_on].reduce<string>((latest, day) => day !== undefined && day > latest ? day : latest, delegation.since);
/** 最後に動いてから、DELEGATION_STALE_DAYS日以上動きがないか。本人の答えを待っている間は、止まっているのはAIではないので数えない。 */
export const delegationStale = (delegation: Pick<NowItemDelegation, 'since'>, activity: DelegationActivity, today: string): boolean =>
  activity.question?.state !== 'open' && waitingDays(delegationMoved(delegation, activity), today) >= DELEGATION_STALE_DAYS;

export interface ItemDelegationRequest { projectId: string; itemKey: string; delegation: ItemDelegation | null; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface ItemDelegationResult { projectId: string; itemKey: string; delegationId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: itemScopeSchema, itemKey: digest, delegation: itemDelegationSchema.nullable(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional(),
}).strict();
const sameDelegation = (a: ItemDelegation | null, b: ItemDelegation | null) => a === null ? b === null : b !== null && a.since === b.since && a.to === b.to && a.note === b.note;

/**
 * 直近に生成したNOW項目の一覧にある、片付いていない項目に「AIに任せる」の印を付ける（nullで外す）。相手・ひとことを書き直すのも、全体を送る。
 * 任せた日は今日まで（端末とのタイムゾーンの違いを見込み、翌日までは受け付ける）。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 */
export async function setItemDelegation(config: HubConfig, request: ItemDelegationRequest): Promise<ItemDelegationResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  if (r.delegation && r.delegation.since > addDays(todayIn(config, r.now), 1)) throw new Error('任せた日に先の日付は付けられません');
  return vault.withLock(async () => {
    const { unassigned, rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      // 引き継いだ印を外した記録は、引き継ぎ元のキーで残る。
      const previous = (await readItemDelegations(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || (previous.item_key !== r.itemKey && r.delegation !== null) || !sameDelegation(previous.delegation, r.delegation)) throw new Error('同じ受付IDで別の「AIに任せる」が記録されています');
        await rebuild();
        return { projectId: r.projectId, itemKey: r.itemKey, delegationId: previous.id, deduped: true };
      }
    }
    // 統合済みのプロジェクトの項目は統合先のNOWにある（キーも統合先のものになる）。
    assertOpen();
    const list = (await readNowItems(vault, r.projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), r.projectId);
    const item = list.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    assertRecordTarget(unassigned, item);
    // 片付いた項目の印は付けも外しもしない（戻したときは、片付ける前の印のまま戻る）。
    const closed = resolved.get(r.itemKey);
    if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    const { records } = await readItemDelegations(vault), current = effectiveItemRecords(records, r.projectId, list, resolved, delegationCleared).byKey.get(r.itemKey);
    const unchanged = sameDelegation(current?.delegation ?? null, r.delegation);
    if (unchanged && r.sourceEventId) {
      // 端末からの依頼が今の印と同じ（別の端末や二度押しで同じ依頼が重なった）なら、望んだ状態になっているので受け付けて何も記録しない。
      const latest = current ?? lastItemRecord(records, r.projectId, list, resolved, r.itemKey);
      if (latest) return { projectId: r.projectId, itemKey: r.itemKey, delegationId: latest.id, deduped: true };
    }
    if (r.delegation === null && !current) throw new ItemUnchangedError('この項目はAIに任せていません');
    // 「いつかやる」へ移した項目は、今は取り組まない項目。任せるなら、先に元の欄へ戻してもらう。
    if (r.delegation !== null && !current && item.someday) throw new SomedayError({ code: 'someday-refused', cause: 'someday' });
    if (unchanged) throw new ItemUnchangedError('この項目には既に同じ「AIに任せる」が付いています');
    // 引き継いだ印を外すときは、引き継ぎ元の記録を外す（項目のキーで外しても引き継ぎ元が残るため）。
    const target = r.delegation === null && current && current.item_key !== r.itemKey ? { key: current.item_key, section: current.section, text: current.text, input_id: current.input_id } : item;
    const record: ItemDelegationRecord = {
      schema_version: 1, id: `DELEG-${ulid()}`, project_id: r.projectId, item_key: target.key, section: target.section as ItemSection, text: target.text, input_id: target.input_id,
      delegation: r.delegation ? { since: r.delegation.since, ...(r.delegation.to !== undefined ? { to: r.delegation.to } : {}), ...(r.delegation.note !== undefined ? { note: r.delegation.note } : {}) } : null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(delegationPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('「AIに任せる」の記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, itemKey: r.itemKey, delegationId: record.id, deduped: false };
  });
}
