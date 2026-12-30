import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { ItemTargetError, ItemUnchangedError, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemResolution, type ItemSection } from './item-resolutions.js';
import { isActionInput } from './action-inputs.js';
import { addDays, assertRecordTarget, effectiveItemRecords, itemRecordScope, lastItemRecord, scheduleDateSchema, takenOverRecordIds } from './item-schedules.js';
import { SomedayError } from './item-somedays.js';
import { waitWhoSchema, waitingDays } from './item-waits.js';
// people.tsはviews.tsを通してこのファイルを読み込むため、人のIDの形はここで書く（読み込みの順で未定義にならないように）。
import { PersonDefinitionError, inspectPeople } from './people.js';
import type { HubConfig } from './types.js';
import { todayIn } from './day-rule.js';

/**
 * NOWの「次の一手」「未解決」の項目に本人が付けた「頼まれたこと」の印（人から頼まれて、自分が返すもの。資料を送る・レビューする・確認して返事するなど）。
 * 連絡待ち（自分が頼んで相手の返事を待つ）とは向きが逆の印。返すと言った日は項目の期日をそのまま使い、ここには持たない。
 * 相手は本人が登録した人（person。40_people/<id>/person.md）を優先し、登録していない相手は連絡待ちの相手と同じ形の短い文字列（who）で書く。どちらか一方だけ。
 * sinceは頼まれた日（設定の1日の区切りで数えた日）。AIは付けず本人の指定だけを記録する。原文・整理結果・解決報告は変えない。
 * 相手は人の画面（SUMMARY.md）・項目一覧（now-items）・HOME・アプリにだけ示し、NOW.md（別AI向けのcontext・bundleの元）と整理用のモデルへ渡す資料には載せない。
 */
/** 頼まれてから、この日数がたっても期日のないものを週次レビューに出す。 */
export const PROMISE_UNDATED_DAYS = 14;
/** 片付けた「頼まれたこと」を、人の画面に「返した」として残す日数。 */
export const PROMISE_RETURNED_DAYS = 30;
/** 相手の人のID（people.tsの`personIdSchema`と同じ形）。 */
const personIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/);
export const itemPromiseSchema = z.object({ since: scheduleDateSchema, person: personIdSchema.optional(), who: waitWhoSchema.optional() }).strict()
  .refine(p => (p.person === undefined) !== (p.who === undefined), '相手は登録した人か名前のどちらか一方で指定してください');
export type ItemPromise = z.infer<typeof itemPromiseSchema>;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const promiseIdSchema = z.string().regex(/^PROM-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 1件の記録は項目の「頼まれたこと」の全体（頼まれた日と相手）。promiseがnullは印を外した記録。 */
export const itemPromiseRecordSchema = z.object({
  schema_version: z.literal(1), id: promiseIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, promise: itemPromiseSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemPromiseRecord = z.infer<typeof itemPromiseRecordSchema>;
export const promiseDir = '90_system/item-promises';
export const promisePath = (id: string) => `${promiseDir}/${id}.json`;
export const promiseCleared = (r: Pick<ItemPromiseRecord, 'promise'>) => r.promise === null;

/** 項目一覧（now-items）に載せる「頼まれたこと」。idは効いている記録、personは登録した相手のID、whoは登録していない相手の名前。 */
export interface NowItemPromise { id: string; since: string; person?: string; who?: string }

/**
 * 記録と、読めなかった記録のパス。不正な記録があってもNOWやHOMEの生成は止めず、doctorで示す。
 * 統合元のプロジェクトで付けた印は、日付と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。
 */
export async function readItemPromises(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemPromiseRecord[]; problems: string[] }> {
  const records: ItemPromiseRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(promiseDir)) {
    if (!/^90_system\/item-promises\/PROM-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemPromiseRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== promisePath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

const listed = (p: ItemPromise) => ({ since: p.since, ...(p.person !== undefined ? { person: p.person } : {}), ...(p.who !== undefined ? { who: p.who } : {}) });

/**
 * 今のNOW項目に効く「頼まれたこと」。引き継ぎの規則は期日と同じ（作業要約が届いて根拠が変わっても、同じ欄・同じ本文なら引き継ぐ）。
 * 引き継ぎ先のない印は、連絡待ちと同じく付け直しを求めず、そのまま使わない。
 */
export function effectivePromises(records: ItemPromiseRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }): Map<string, NowItemPromise> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, promiseCleared);
  return new Map([...byKey].flatMap(([key, r]) => r.promise ? [[key, { id: r.id, ...listed(r.promise) }] as const] : []));
}

/** NOWの行末に付ける表示。相手の名前は載せない（NOWは別AI向けの資料の元になるため）。 */
export const promiseLabel = (promise: Pick<NowItemPromise, 'since'>): string => `頼まれたこと ${promise.since}から`;
/** 頼まれてPROMISE_UNDATED_DAYS日以上たち、期日もないか（週次レビューで期日を付けるか、断ったとして外すかを決める）。 */
export const promiseUndated = (promise: Pick<NowItemPromise, 'since'>, due: string | null | undefined, today: string): boolean => !due && waitingDays(promise.since, today) >= PROMISE_UNDATED_DAYS;

/**
 * 片付いた項目について、片付けた時点で効いていた最後の「頼まれたこと」。人の画面に「返した」として残すのに使う。
 * 印は作業要約が届いてキーが変わっても同じ欄・同じ本文で引き継ぐため、キーか本文（本人が追加した行動は同じ入力）で探す。
 * 本人の行動に付けた印は、本文が同じでもほかの項目の印として数えない。
 * 片付けた記録より後に書いた記録（未解決へ戻した後に付け直したもの）は数えない。
 */
export function promiseBeforeResolution(records: ItemPromiseRecord[], item: { projectId: string; itemKey: string; section: ItemSection; text: string; inputId?: string }, resolvedAt: string, resolutions: readonly Pick<ItemResolution, 'project_id' | 'item_key' | 'action' | 'created_at'>[] = [], listedKeys: ReadonlySet<string> = new Set()): NowItemPromise | undefined {
  const at = Date.parse(resolvedAt);
  // 今も一覧にある別のキーの記録は、その項目自身の印（同じ本文の別の項目）なので数えない。キーが変わって一覧から消えた項目の印だけを引き継ぐ。
  const listedElsewhere = (r: ItemPromiseRecord) => r.item_key !== item.itemKey && listedKeys.has(r.item_key);
  // 本文で見つけた別のキーの記録のうち、その項目自身がその後に片付いたもの（同じ本文の別の項目の印）は数えない。
  const closedItself = (r: ItemPromiseRecord) => resolutions.some(x => x.project_id === item.projectId && x.item_key === r.item_key && x.action !== 'reopen' && Date.parse(x.created_at) >= Date.parse(r.created_at) && Date.parse(x.created_at) <= at);
  const latest = records.filter(r => r.project_id === item.projectId && Date.parse(r.created_at) <= at && (r.item_key === item.itemKey || (r.item_key !== item.itemKey && r.section === item.section && ((r.text === item.text && !isActionInput(r.input_id)) || (item.inputId !== undefined && r.input_id === item.inputId)) && !closedItself(r) && !listedElsewhere(r)))).at(-1);
  // 行動へ引き取った記録は、行動の側へ引き継いだので、元の項目では外したものとして扱う（effectiveItemRecordsと同じ）。
  if (latest && takenOverRecordIds(records).has(latest.id)) return undefined;
  return latest?.promise ? { id: latest.id, ...listed(latest.promise) } : undefined;
}

export interface ItemPromiseRequest { projectId: string; itemKey: string; promise: ItemPromise | null; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface ItemPromiseResult { projectId: string; itemKey: string; promiseId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: itemScopeSchema, itemKey: digest, promise: itemPromiseSchema.nullable(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional(),
}).strict();
const samePromise = (a: ItemPromise | null, b: ItemPromise | null) => a === null ? b === null : b !== null && a.since === b.since && a.person === b.person && a.who === b.who;

/**
 * 直近に生成したNOW項目の一覧にある、片付いていない項目に「頼まれたこと」の印を付ける（nullで外す）。
 * 頼まれた日は今日まで（端末とのタイムゾーンの違いを見込み、翌日までは受け付ける）。登録した人を相手にするときは、登録済みの人に限る。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 */
export async function setItemPromise(config: HubConfig, request: ItemPromiseRequest): Promise<ItemPromiseResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  if (r.promise && r.promise.since > addDays(todayIn(config, r.now), 1)) throw new Error('頼まれた日に先の日付は付けられません');
  return vault.withLock(async () => {
    const { unassigned, rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      // 引き継いだ印を外した記録は、引き継ぎ元のキーで残る。
      const previous = (await readItemPromises(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || (previous.item_key !== r.itemKey && r.promise !== null) || !samePromise(previous.promise, r.promise)) throw new Error('同じ受付IDで別の「頼まれたこと」が記録されています');
        await rebuild();
        return { projectId: r.projectId, itemKey: r.itemKey, promiseId: previous.id, deduped: true };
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
    const { records } = await readItemPromises(vault), current = effectiveItemRecords(records, r.projectId, list, resolved, promiseCleared).byKey.get(r.itemKey);
    const unchanged = samePromise(current?.promise ?? null, r.promise);
    if (unchanged && r.sourceEventId) {
      // 端末からの依頼が今の印と同じ（別の端末や二度押しで同じ依頼が重なった）なら、望んだ状態になっているので受け付けて何も記録しない。
      const latest = current ?? lastItemRecord(records, r.projectId, list, resolved, r.itemKey);
      if (latest) return { projectId: r.projectId, itemKey: r.itemKey, promiseId: latest.id, deduped: true };
    }
    if (r.promise === null && !current) throw new ItemUnchangedError('この項目は「頼まれたこと」ではありません');
    // 変えていない相手は、外された人でもそのまま残せる（頼まれた日だけを直すとき）。
    if (r.promise?.person !== undefined && r.promise.person !== current?.promise?.person && !(await inspectPeople(vault)).people.some(p => p.id === r.promise!.person)) throw new PersonDefinitionError({ code: 'person-missing' }, '頼んだ相手が登録されていません。人を登録してから付けるか、名前で指定してください');
    // 「いつかやる」へ移した項目は、今は取り組まない項目。頼まれたことなら、先に元の欄へ戻してもらう。
    if (r.promise !== null && !current && item.someday) throw new SomedayError({ code: 'someday-refused', cause: 'someday' });
    if (unchanged) throw new ItemUnchangedError('この項目には既に同じ「頼まれたこと」が付いています');
    // 引き継いだ印を外すときは、引き継ぎ元の記録を外す（項目のキーで外しても引き継ぎ元が残るため）。
    const target = r.promise === null && current && current.item_key !== r.itemKey ? { key: current.item_key, section: current.section, text: current.text, input_id: current.input_id } : item;
    const record: ItemPromiseRecord = {
      schema_version: 1, id: `PROM-${ulid()}`, project_id: r.projectId, item_key: target.key, section: target.section as ItemSection, text: target.text, input_id: target.input_id,
      promise: r.promise ? listed(r.promise) : null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(promisePath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('「頼まれたこと」の記録が競合しました');
    await rebuild();
    return { projectId: r.projectId, itemKey: r.itemKey, promiseId: record.id, deduped: false };
  });
}
