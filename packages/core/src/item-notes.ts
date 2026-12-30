import { aboutItemSchema, type AboutItem } from './about-item.js';
import { actionSource, sourceRef } from './actions.js';
import { UNASSIGNED_SCOPE, itemKey, readNowItems, settleItemRecords, type ItemResolution, type ItemSection, type NowItem } from './item-resolutions.js';
import { mergedSources, resolveProject } from './projects.js';
import type { Vault } from './storage.js';
import type { Input, Project } from './types.js';
import { type DayRule, todayIn } from './day-rule.js';

/**
 * 項目についてのメモ（about-item.ts）を、今の項目へ対応付ける。
 * メモは原文のまま残し、項目の側には件数・最後の日・メモのIDだけを載せる（now-itemsのnotes）。対応付けは毎回、記録に残した値から決める。
 */
/** 項目一覧に載せるメモのIDの数（新しい順）。件数（count）は全部を数える。 */
export const ITEM_NOTES_LISTED = 20;
/** 項目一覧に載せる、項目についてのメモ。onは最後のメモの日、input_idsは新しい順。 */
export interface NowItemNotes { count: number; on: string; input_ids: string[] }
/** 1件のメモが指す項目。noteはメモの入力、written_inは書いたときの置き場（統合の読み替え前）、created_atは受け取った時点（統合・片付け・引き取りとの前後を決める）。 */
export interface ItemNote { note: Pick<Input, 'id' | 'occurred_at'>; written_in: string; project_id: string; item_key: string; section: ItemSection; input_id: string; text: string; created_at: string }

/** 項目についてのメモを、今の統合の状態に読み替えて集める（統合元の項目を指すメモは、統合先の項目のメモとして読む）。 */
export async function readItemNotes(vault: Vault, inputs: readonly Input[]): Promise<ItemNote[]> {
  const notes = inputs.flatMap(i => i.kind === 'memo' && i.about_item ? [{ ...i.about_item, note: { id: i.id, occurred_at: i.occurred_at }, written_in: i.about_item.project_id, created_at: i.received_at }] : []);
  return notes.length ? settleItemRecords(vault, notes) : [];
}

type NoteTarget = Pick<NowItem, 'key' | 'section' | 'text' | 'input_id' | 'action' | 'resolution'>;
/**
 * 置き場の項目ごとの、項目についてのメモ。1件のメモは1つの項目にだけ付け、片付いた項目にも付ける。次の順に探す。
 * 1. キーが同じ項目。
 * 2. 本人の行動: 文面を直す前の同じ行動、引き取った元の行、別の置き場から移す前の行動（元の行をたどれるだけたどる）。
 * 3. 一覧から外れた項目なら、同じ欄・同じ本文の項目。作業要約が届くたびに根拠が変わり、別のキーになるため。
 *    メモの後に、同じ本文の項目を片付けた・行動に引き取ったことがあれば、そのうち最初の項目のメモとし（一覧になければどこにも載せない）、
 *    その後に新しく出た項目へは引き継がない。なければ、片付いていない項目（根拠の新しいもの）に付ける。
 */
export function effectiveNotes(notes: readonly ItemNote[], projectId: string, items: readonly NoteTarget[], resolved: ReadonlyMap<string, ItemResolution>, inputs: readonly Pick<Input, 'id' | 'kind' | 'meta' | 'occurred_at' | 'received_at'>[], rule: DayRule): Map<string, NowItemNotes> {
  const result = new Map<string, NowItemNotes>();
  if (!notes.length) return result;
  const roots = new Map(inputs.map(i => [i.id, i])), byKey = new Map(items.map(i => [i.key, i]));
  const actionOf = new Map<string, string>(), rowOf = new Map<string, string>(), formerKeyOf = new Map<string, string>(), taken = new Set<string>(), takenKeys = new Set<string>();
  const takings: { from: NonNullable<ReturnType<typeof actionSource>>; at: number }[] = [];
  for (const root of inputs) { const from = actionSource(root); if (from) { taken.add(sourceRef(from.input_id, from.text)); if (from.key) { takenKeys.add(from.key); takings.push({ from, at: Date.parse(root.received_at) }); } } }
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
    if (resolved.has(n.item_key) || takenKeys.has(n.item_key) || taken.has(sourceRef(n.input_id, n.text)) || roots.get(n.input_id)?.kind === 'action') return undefined;
    const since = Date.parse(n.created_at), same = (r: { section: ItemSection; text: string }) => r.section === n.section && r.text === n.text;
    // 引き取った行の置き場は、行のキーが同じ置き場（統合の前なら書いたときの置き場）で作られているかで見分ける。
    const taking = takings.filter(t => t.at >= since && t.from.text === n.text && [n.project_id, n.written_in].some(p => itemKey(p, n.section, t.from.input_id, t.from.text) === t.from.key)).sort((x, y) => x.at - y.at)[0];
    const closing = n.project_id !== projectId ? undefined : [...resolved.values()].filter(r => same(r) && Date.parse(r.created_at) >= since).sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at) || x.id.localeCompare(y.id))[0];
    if (closing && !(taking && taking.at < Date.parse(closing.created_at))) return byKey.has(closing.item_key) ? closing.item_key : undefined;
    if (taking) return rowOf.get(sourceRef(taking.from.input_id, taking.from.text)) ?? formerKeyOf.get(taking.from.key!);
    if (n.project_id !== projectId) return undefined;
    return items.filter(i => i.action === undefined && !i.resolution && same(i)).sort((x, y) => at(y.input_id) - at(x.input_id) || y.input_id.localeCompare(x.input_id))[0]?.key;
  };
  const found = new Map<string, ItemNote[]>();
  for (const n of notes) { const key = locate(n); if (key === undefined) continue; const list = found.get(key); if (list) list.push(n); else found.set(key, [n]); }
  for (const [key, list] of found) {
    list.sort((a, b) => Date.parse(b.note.occurred_at) - Date.parse(a.note.occurred_at) || b.note.id.localeCompare(a.note.id));
    result.set(key, { count: list.length, on: todayIn(rule, new Date(list[0]!.note.occurred_at)), input_ids: list.slice(0, ITEM_NOTES_LISTED).map(n => n.note.id) });
  }
  return result;
}

/**
 * 保存する依頼が指した項目（キー）を、今の項目一覧から探す（Writerロック内）。統合元で作ったキーは統合先の項目として、
 * 別の行へまとめられた行のキーは代表の行として、前の作業要約から作ったキーは同じ本文の今の項目として読む。見当たらなければundefined（呼び出し側は、結び付けのないふつうのメモとして保存する）。
 */
export async function resolveAboutItemLocked(vault: Vault, projects: Project[], project: string | undefined, key: string, inputs: () => Promise<readonly Pick<Input, 'id' | 'kind'>[]>): Promise<AboutItem | undefined> {
  const scope = project === undefined ? UNASSIGNED_SCOPE : resolveProject(projects, project) ?? project;
  let list;
  // 一覧が壊れているときも本文を失わないよう、見当たらないときと同じに扱う（壊れた一覧はHOMEとdoctorで示す）。
  try { list = await readNowItems(vault, scope); } catch { return undefined; }
  if (!list) return undefined;
  const sources = scope === UNASSIGNED_SCOPE ? [] : mergedSources(projects, scope), all = [scope, ...sources];
  const into = list.folds?.find(f => f.key === key || (f.section !== 'proposal' && f.input_id && sources.some(s => itemKey(s, f.section as ItemSection, f.input_id!, f.text) === key)))?.into.key;
  // 端末の一覧が古く、同じ項目の根拠が新しい作業要約に変わっているときは、その置き場の前の入力から作ったキーかで見分ける。
  const renewed = async () => {
    const summaries = (await inputs()).filter(i => i.kind === 'work-summary');
    return list.items.find(i => i.action === undefined && !i.resolution && all.some(s => summaries.some(input => itemKey(s, i.section, input.id, i.text) === key)));
  };
  const item = list.items.find(i => i.key === key) ?? list.items.find(i => all.some(s => itemKey(s, i.section, i.input_id, i.text) === key)) ?? list.items.find(i => i.key === into) ?? await renewed();
  if (!item) return undefined;
  const parsed = aboutItemSchema.safeParse({ project_id: scope, item_key: item.key, section: item.section, input_id: item.input_id, text: item.text });
  return parsed.success ? parsed.data : undefined;
}
