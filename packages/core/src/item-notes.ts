import { aboutItemSchema, type AboutItem } from './about-item.js';
import { actionSource, sourceRef } from './actions.js';
import { UNASSIGNED_SCOPE, itemKey, readNowItems, settleItemRecords, type ItemSection, type NowItem } from './item-resolutions.js';
import { todayIn } from './item-schedules.js';
import { mergedSources, resolveProject } from './projects.js';
import type { Vault } from './storage.js';
import type { Input, Project } from './types.js';

/**
 * 項目についてのメモ（about-item.ts）を、今の項目へ対応付ける。
 * メモは原文のまま残し、項目の側には件数・最後の日・メモのIDだけを載せる（now-itemsのnotes）。対応付けは毎回、記録に残した値から決める。
 */
/** 項目一覧に載せるメモのIDの数（新しい順）。件数（count）は全部を数える。 */
export const ITEM_NOTES_LISTED = 20;
/** 項目一覧に載せる、項目についてのメモ。onは最後のメモの日、input_idsは新しい順。 */
export interface NowItemNotes { count: number; on: string; input_ids: string[] }
/** 1件のメモが指す項目。noteはメモの入力、created_atは統合していた間に書いたかの判定に使う。 */
export interface ItemNote { note: Pick<Input, 'id' | 'occurred_at'>; project_id: string; item_key: string; section: ItemSection; input_id: string; text: string; created_at: string }

/** 項目についてのメモを、今の統合の状態に読み替えて集める（統合元の項目を指すメモは、統合先の項目のメモとして読む）。 */
export async function readItemNotes(vault: Vault, inputs: readonly Input[]): Promise<ItemNote[]> {
  const notes = inputs.flatMap(i => i.kind === 'memo' && i.about_item ? [{ ...i.about_item, note: { id: i.id, occurred_at: i.occurred_at }, created_at: i.received_at }] : []);
  return notes.length ? settleItemRecords(vault, notes) : [];
}

type NoteTarget = Pick<NowItem, 'key' | 'section' | 'text' | 'input_id' | 'action' | 'resolution'>;
/**
 * 置き場の項目ごとの、項目についてのメモ。1件のメモは1つの項目にだけ付け、片付いた項目にも付ける。次の順に探す。
 * 1. キーが同じ項目。
 * 2. 本人の行動: 文面を直す前の同じ行動、引き取った元の行、別の置き場から移す前の行動（元の行をたどれるだけたどる）。
 * 3. 一覧から外れた項目なら、同じ欄・同じ本文の片付いていない項目（根拠の新しいもの）。作業要約が届くたびに根拠が変わり、別のキーになるため。
 *    完了・解決・誤りとして外した項目と、行動に引き取った行のメモは引き継がない。
 */
export function effectiveNotes(notes: readonly ItemNote[], projectId: string, items: readonly NoteTarget[], resolvedKeys: { has(key: string): boolean }, inputs: readonly Pick<Input, 'id' | 'kind' | 'meta' | 'occurred_at'>[], timezone: string): Map<string, NowItemNotes> {
  const result = new Map<string, NowItemNotes>();
  if (!notes.length) return result;
  const roots = new Map(inputs.map(i => [i.id, i])), byKey = new Map(items.map(i => [i.key, i]));
  const actionOf = new Map<string, string>(), rowOf = new Map<string, string>(), formerKeyOf = new Map<string, string>(), taken = new Set<string>(), takenKeys = new Set<string>();
  for (const root of inputs) { const from = actionSource(root); if (from) { taken.add(sourceRef(from.input_id, from.text)); if (from.key) takenKeys.add(from.key); } }
  for (const item of items) {
    if (item.action === undefined) continue;
    actionOf.set(item.input_id, item.key);
    const seen = new Set([item.input_id]);
    for (let from: { input_id: string; text: string; key?: string | undefined } | undefined = item.action.from; from;) {
      rowOf.set(sourceRef(from.input_id, from.text), item.key);
      if (from.key) formerKeyOf.set(from.key, item.key);
      const root = roots.get(from.input_id);
      if (root?.kind !== 'action' || seen.has(root.id)) break;
      seen.add(root.id); actionOf.set(root.id, item.key); from = actionSource(root);
    }
  }
  const at = (id: string) => Date.parse(roots.get(id)?.occurred_at ?? '') || 0;
  const locate = (n: ItemNote): string | undefined => {
    if (n.project_id === projectId && byKey.has(n.item_key)) return n.item_key;
    const action = actionOf.get(n.input_id) ?? rowOf.get(sourceRef(n.input_id, n.text)) ?? formerKeyOf.get(n.item_key);
    if (action !== undefined) return action;
    if (n.project_id !== projectId || resolvedKeys.has(n.item_key) || takenKeys.has(n.item_key) || taken.has(sourceRef(n.input_id, n.text)) || roots.get(n.input_id)?.kind === 'action') return undefined;
    return items.filter(i => i.action === undefined && !i.resolution && i.section === n.section && i.text === n.text)
      .sort((a, b) => at(b.input_id) - at(a.input_id) || b.input_id.localeCompare(a.input_id))[0]?.key;
  };
  const found = new Map<string, ItemNote[]>();
  for (const n of notes) { const key = locate(n); if (key === undefined) continue; const list = found.get(key); if (list) list.push(n); else found.set(key, [n]); }
  for (const [key, list] of found) {
    list.sort((a, b) => Date.parse(b.note.occurred_at) - Date.parse(a.note.occurred_at) || b.note.id.localeCompare(a.note.id));
    result.set(key, { count: list.length, on: todayIn(timezone, new Date(list[0]!.note.occurred_at)), input_ids: list.slice(0, ITEM_NOTES_LISTED).map(n => n.note.id) });
  }
  return result;
}

/**
 * 保存する依頼が指した項目（キー）を、今の項目一覧から探す（Writerロック内）。統合元で作ったキーは統合先の項目として、
 * 別の行へまとめられた行のキーは代表の行として読む。見当たらなければundefined（呼び出し側は、結び付けのないふつうのメモとして保存する）。
 */
export async function resolveAboutItemLocked(vault: Vault, projects: Project[], project: string | undefined, key: string): Promise<AboutItem | undefined> {
  const scope = project === undefined ? UNASSIGNED_SCOPE : resolveProject(projects, project) ?? project;
  let list;
  // 一覧が壊れているときも本文を失わないよう、見当たらないときと同じに扱う（壊れた一覧はHOMEとdoctorで示す）。
  try { list = await readNowItems(vault, scope); } catch { return undefined; }
  if (!list) return undefined;
  const sources = scope === UNASSIGNED_SCOPE ? [] : mergedSources(projects, scope), all = [scope, ...sources];
  const into = list.folds?.find(f => f.key === key || (f.section !== 'proposal' && f.input_id && sources.some(s => itemKey(s, f.section as ItemSection, f.input_id!, f.text) === key)))?.into.key;
  const item = list.items.find(i => i.key === key) ?? list.items.find(i => all.some(s => itemKey(s, i.section, i.input_id, i.text) === key)) ?? list.items.find(i => i.key === into);
  if (!item) return undefined;
  const parsed = aboutItemSchema.safeParse({ project_id: scope, item_key: item.key, section: item.section, input_id: item.input_id, text: item.text });
  return parsed.success ? parsed.data : undefined;
}
