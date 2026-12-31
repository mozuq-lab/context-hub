import { z } from 'zod';
import { itemKey, itemKeySchema, itemSections, settleItemRecords, type ItemSection, type NowItem } from './item-resolutions.js';
import type { ItemNote } from './item-notes.js';
import { projectIdSchema } from './projects.js';
import type { Vault } from './storage.js';
import type { OpenItemRef } from './llm.js';

/**
 * メモが触れている、そのプロジェクトの次の一手・未解決（AIの推定）。整理（AIの読み取り）のときに同じ呼び出しで答えさせる。
 * - 対象は、本人がプロジェクトを指定したメモだけ。モデルに見せた片付いていない項目（open_items）から選ばせ、根拠の文がメモにそのままあるものだけを残す。
 * - 推定なので、本人が選んで書いた「項目についてのメモ」（now-itemsのnotes）とは分け、項目一覧のrelatedに引用と一緒に載せる。
 *   並び順・停滞・完了・別のAIへまとめて渡す資料には使わない（項目1件を開くcontexthub_itemには、推定として添える）。違うものは、「片付いたかも」と同じ見送り（item-hint-dismiss）で出なくなる。
 * - 処理記録には入れず、1つのファイルにためる。なくしても、つながりの推定が出なくなるだけ。
 */
export const ITEM_RELATIONS_PER_MEMO = 3;
export const ITEM_RELATION_QUOTE_CHARS = 100;
/** ためておく数の上限。超えたら、読んだのが古い順に捨てる。 */
export const ITEM_RELATIONS_MAX = 1000;
/** 1つの項目に載せる数（メモの新しい順）。 */
export const ITEM_RELATIONS_LISTED = 10;
export const itemRelationsPath = '90_system/item-relations.json';
const inputId = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** memo_idは元のメモ、read_idはそのとき読んだ最新の入力（訂正が届いたら、読み直すまで出さない）。item_key以下は、つなげた項目をその時点の姿で残したもの。 */
const relationSchema = z.object({
  memo_id: inputId, read_id: inputId, project_id: projectIdSchema, item_key: itemKeySchema, section: z.enum(itemSections), input_id: inputId, text: z.string().max(4000),
  quote: z.string().min(1).max(ITEM_RELATION_QUOTE_CHARS), created_at: z.string().datetime({ offset: true }),
  /** 本人が「違う」と見送った記録（HDM）。項目のキーが後で変わっても見送ったままにする。見送りを取り消せば、また出る。 */ dismissal_id: z.string().regex(/^HDM-[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
}).strict();
export type ItemRelation = z.infer<typeof relationSchema>;
const fileSchema = z.object({ schema_version: z.literal(1), relations: z.array(relationSchema) }).strict();

/** ためたつながりを、書き直すために読む。中身が壊れていれば空から作り直すが、ファイルを開けないときは失敗させる（一時的に読めないだけで、ためた分を上書きしない）。 */
async function loadRelations(vault: Vault): Promise<{ relations: ItemRelation[]; readable: boolean }> {
  const raw = await vault.read(itemRelationsPath);
  if (raw === undefined) return { relations: [], readable: true };
  try { return { relations: fileSchema.parse(JSON.parse(raw)).relations, readable: true }; } catch { return { relations: [], readable: false }; }
}
/** ためたつながり。ないか読めないときは空（readableで見分ける）。つながりは補助なので、ファイルを開けないときもNOWとHOMEの生成を止めない。 */
export async function readItemRelations(vault: Vault): Promise<{ relations: ItemRelation[]; readable: boolean }> {
  return loadRelations(vault).catch(() => ({ relations: [], readable: false }));
}

/** モデルへの指示。一覧用の見出しと同じく補助なので、プロンプトか出力が上限を超えたときと2回目は頼まない。 */
export const RELATION_RULE = `source_textが、open_itemsのある項目についての考え・途中経過・困りごと・準備や判断に使う情報を書いているときは、任意キーrelated_itemsへ{item:open_itemsのref,quote:そのことを書いたsource_textの一部を${ITEM_RELATION_QUOTE_CHARS}文字以内でそのまま引用}を${ITEM_RELATIONS_PER_MEMO}件以内で返す。同じ語が出るだけ・同じプロジェクトというだけでは返さない。迷ったら返さない。resolution_hintsに挙げた項目は入れない。`;

const modelSchema = z.object({ item: z.string().max(20), quote: z.string() });
export interface MemoRelation { item: OpenItemRef & { source: NonNullable<OpenItemRef['source']> }; quote: string }
/** モデルの応答から、使えるつながりを取り出す。見せていない項目・本文にない引用・短すぎる引用・片付いたかもと重なるもの・本人が選んだ項目（exceptKey）は捨てる。 */
export function modelRelations(raw: string, openItems: readonly OpenItemRef[], text: string, exceptKeys: ReadonlySet<string>): MemoRelation[] {
  let list: unknown;
  try { list = (JSON.parse(raw) as { related_items?: unknown }).related_items; } catch { return []; }
  const byRef = new Map(openItems.map(i => [i.ref, i])), found = new Map<string, MemoRelation>();
  for (const entry of Array.isArray(list) ? list.slice(0, 50) : []) {
    const parsed = modelSchema.safeParse(entry);
    if (!parsed.success) continue;
    const item = byRef.get(parsed.data.item.trim()), quote = parsed.data.quote.trim();
    if (!item?.source || exceptKeys.has(item.key) || found.has(item.key) || quote.length > ITEM_RELATION_QUOTE_CHARS || !text.includes(quote) || (quote.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 4) continue;
    found.set(item.key, { item: { ...item, source: item.source }, quote });
    if (found.size === ITEM_RELATIONS_PER_MEMO) break;
  }
  return [...found.values()];
}
/** メモのつながりを、今回読んだものに置き換える（Writerロック内）。 */
export async function saveItemRelationsLocked(vault: Vault, memo: { memoId: string; readId: string; projectId: string }, found: readonly MemoRelation[], at: string): Promise<void> {
  const { relations } = await loadRelations(vault), others = relations.filter(r => r.memo_id !== memo.memoId);
  if (!found.length && others.length === relations.length) return;
  const added = found.map(({ item, quote }): ItemRelation => ({ memo_id: memo.memoId, read_id: memo.readId, project_id: memo.projectId, item_key: item.key, section: item.section, input_id: item.source.input_id, text: item.source.text, quote, created_at: at,
    // 訂正を読み直しても、同じ項目への見送りは引き継ぐ。
    ...dismissalOf(relations.find(r => r.memo_id === memo.memoId && r.dismissal_id && (r.item_key === item.key || (r.section === item.section && r.text === item.source.text)))) }))
    // 次に読めない形のつながりは残さない（1件のために、ためた全部が読めなくなるのを防ぐ）。
    .filter(r => relationSchema.safeParse(r).success);
  await vault.write(itemRelationsPath, JSON.stringify({ schema_version: 1, relations: [...others, ...added].slice(-ITEM_RELATIONS_MAX) }) + '\n');
}

const dismissalOf = (r: ItemRelation | undefined): Pick<ItemRelation, 'dismissal_id'> => r?.dismissal_id ? { dismissal_id: r.dismissal_id } : {};
/**
 * 本人が見送ったつながりに印を付ける（Writerロック内。NOWを作り直す前に呼ぶ）。
 * つながりは項目の引き継ぎで別のキーになっていることがあるので、まず項目一覧に出している引用で探す。
 * 一覧に出ていないとき（古い一覧からの依頼で項目のキーが変わっている・見送りの記録だけ残して止まった後の再送）は、依頼のキーがそのつながりの項目のものかで探す。
 * keyは項目・置き場・根拠・本文から決まるので、根拠の入力を当てはめて確かめられる。
 */
export async function dismissRelationLocked(vault: Vault, asked: { projectId: string; itemKey: string; memoId: string }, item: Pick<NowItem, 'key' | 'section' | 'text' | 'related'> | undefined, inputIds: readonly string[], dismissalId: string): Promise<void> {
  const shown = item?.related?.find(r => r.input_id === asked.memoId);
  let relations: ItemRelation[];
  // 出ていないつながりのために、「片付いたかも」の見送りまで失敗させない。
  try { relations = (await loadRelations(vault)).relations; } catch (error) { if (shown) throw error; return; }
  const own = relations.filter(r => r.memo_id === asked.memoId), sameItem = (r: ItemRelation) => item !== undefined && r.section === item.section && r.text === item.text;
  const quoted = shown ? own.filter(r => r.quote === shown.quote) : [];
  const target = quoted.find(r => r.item_key === asked.itemKey) ?? quoted.find(sameItem) ?? (quoted.length === 1 ? quoted[0] : undefined)
    ?? own.find(r => r.item_key === asked.itemKey) ?? own.find(sameItem) ?? own.find(r => inputIds.some(id => itemKey(asked.projectId, r.section, id, r.text) === asked.itemKey));
  if (!target || target.dismissal_id === dismissalId) return;
  await vault.write(itemRelationsPath, JSON.stringify({ schema_version: 1, relations: relations.map(r => r === target ? { ...r, dismissal_id: dismissalId } : r) }) + '\n');
}

export interface NowItemRelated { input_id: string; quote: string }
/** つながりを「項目についてのメモ」と同じ形にして、項目の引き継ぎ（統合・文面の直し・引き取り）を同じ規則で読めるようにする。idは記録の通し番号。 */
export async function relationNotes(vault: Vault, memos: ReadonlyMap<string, { latestId: string; occurredAt: string }>): Promise<{ notes: ItemNote[]; relationOf: (id: string) => ItemRelation }> {
  const relations = (await readItemRelations(vault)).relations.filter(r => memos.get(r.memo_id)?.latestId === r.read_id);
  const notes = relations.map((r, i) => ({ project_id: r.project_id, written_in: r.project_id, item_key: r.item_key, section: r.section as ItemSection, input_id: r.input_id, text: r.text, created_at: r.created_at, note: { id: String(i), occurred_at: memos.get(r.memo_id)!.occurredAt } }));
  return { notes: notes.length ? await settleItemRecords(vault, notes) : [], relationOf: id => relations[Number(id)]! };
}
