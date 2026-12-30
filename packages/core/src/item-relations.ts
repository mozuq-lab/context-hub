import { z } from 'zod';
import { itemKeySchema, itemSections, settleItemRecords, type ItemSection } from './item-resolutions.js';
import type { ItemNote } from './item-notes.js';
import { projectIdSchema } from './projects.js';
import type { Vault } from './storage.js';
import type { OpenItemRef } from './llm.js';

/**
 * メモが触れている、そのプロジェクトの次の一手・未解決（AIの推定）。整理（AIの読み取り）のときに同じ呼び出しで答えさせる。
 * - 対象は、本人がプロジェクトを指定したメモだけ。モデルに見せた片付いていない項目（open_items）から選ばせ、根拠の文がメモにそのままあるものだけを残す。
 * - 推定なので、本人が選んで書いた「項目についてのメモ」（now-itemsのnotes）とは分け、項目一覧のrelatedに引用と一緒に載せる。
 *   並び順・停滞・完了・別のAIへ渡す資料には使わない。違うものは、「片付いたかも」と同じ見送り（item-hint-dismiss）で出なくなる。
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
}).strict();
export type ItemRelation = z.infer<typeof relationSchema>;
const fileSchema = z.object({ schema_version: z.literal(1), relations: z.array(relationSchema) }).strict();

/** ためたつながり。ないか読めないときは空（readableで見分ける）。 */
export async function readItemRelations(vault: Vault): Promise<{ relations: ItemRelation[]; readable: boolean }> {
  const raw = await vault.read(itemRelationsPath);
  if (raw === undefined) return { relations: [], readable: true };
  try { return { relations: fileSchema.parse(JSON.parse(raw)).relations, readable: true }; } catch { return { relations: [], readable: false }; }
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
  const { relations } = await readItemRelations(vault), others = relations.filter(r => r.memo_id !== memo.memoId);
  if (!found.length && others.length === relations.length) return;
  const added = found.map(({ item, quote }): ItemRelation => ({ memo_id: memo.memoId, read_id: memo.readId, project_id: memo.projectId, item_key: item.key, section: item.section, input_id: item.source.input_id, text: item.source.text, quote, created_at: at }));
  await vault.write(itemRelationsPath, JSON.stringify({ schema_version: 1, relations: [...others, ...added].slice(-ITEM_RELATIONS_MAX) }) + '\n');
}

export interface NowItemRelated { input_id: string; quote: string }
/** つながりを「項目についてのメモ」と同じ形にして、項目の引き継ぎ（統合・文面の直し・引き取り）を同じ規則で読めるようにする。idは記録の通し番号。 */
export async function relationNotes(vault: Vault, memos: ReadonlyMap<string, { latestId: string; occurredAt: string }>): Promise<{ notes: ItemNote[]; relationOf: (id: string) => ItemRelation }> {
  const relations = (await readItemRelations(vault)).relations.filter(r => memos.get(r.memo_id)?.latestId === r.read_id);
  const notes = relations.map((r, i) => ({ project_id: r.project_id, written_in: r.project_id, item_key: r.item_key, section: r.section as ItemSection, input_id: r.input_id, text: r.text, created_at: r.created_at, note: { id: String(i), occurred_at: memos.get(r.memo_id)!.occurredAt } }));
  return { notes: notes.length ? await settleItemRecords(vault, notes) : [], relationOf: id => relations[Number(id)]! };
}
