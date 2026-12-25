import { z } from 'zod';
import { type Vault, readOncePerLock } from './storage.js';
import { position, splitInputId as inputId } from './split-from.js';
import { itemKey, type ItemSection } from './item-resolutions.js';
import { actionSource, sourceRef } from './actions.js';
import type { Input, OrganizeResult, Receipt } from './types.js';

/**
 * 1つのメモに混ざった話を、話ごとに分ける（受付のmemo-split・`ctx memo split`）。
 * - 分けた話は、元のメモの本文の一部をそのまま写した新しいメモ（split_fromを持つ入力）になり、ほかのメモと同じように整理される。
 * - 元のメモは原文のまま残り、訂正もできないが、分けている間は項目・件数・検索の集計では数えない（分けたメモが引き継ぐ。行動を別の置き場へ移したときと同じ考え方）。
 * - 「分けるのをやめる」と、分けたメモを数えなくなり、元のメモがそのまま戻る。どちらもファイルは消さない。
 * 記録は90_system/memo-splits/MSP-*.jsonに追記し、元のメモごとに最後の記録を有効とする。
 * 分けたメモは、有効な記録に名前がある間だけ数える（分けたメモを保存した後・記録を書く前に止まっても、二重に数えない）。
 * このファイルは読み取りと読み替えだけを持つ（分ける・やめる操作と「混ざっているかも」の一覧はmemo-split-actions.ts）。
 */
/** 1つのメモから作れるメモの上限。 */
export const MEMO_SPLIT_PARTS_MAX = 6;
export const memoSplitDir = '90_system/memo-splits';
export const memoSplitIdSchema = z.string().regex(/^MSP-[0-9A-HJKMNP-TV-Z]{26}$/);
export const memoSplitPath = (id: string) => `${memoSplitDir}/${id}.json`;
const projectId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/);
const base = { schema_version: z.literal(1), id: memoSplitIdSchema, input_id: inputId, source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(1000).optional(), created_at: z.string().datetime({ offset: true }) };
export const memoSplitSchema = z.discriminatedUnion('action', [
  /** 分けた。text_input_idとtext_hashは、分けたときの本文（訂正があれば最新の訂正）の入力とSHA-256。 */
  z.object({ ...base, action: z.literal('split'), text_input_id: inputId, text_hash: z.string().regex(/^[a-f0-9]{64}$/), parts: z.array(z.object({ input_id: inputId, project_id: projectId.optional(), start: position, end: position }).strict()).min(1).max(MEMO_SPLIT_PARTS_MAX) }).strict(),
  /** 分けるのをやめた。split_idはやめた記録。 */
  z.object({ ...base, action: z.literal('undo'), split_id: memoSplitIdSchema }).strict(),
  /** 「混ざっているかも」に「このままでいい」と答えた。 */
  z.object({ ...base, action: z.literal('keep') }).strict(),
]);
export type MemoSplitRecord = z.infer<typeof memoSplitSchema>;
export type MemoSplit = Extract<MemoSplitRecord, { action: 'split' }>;

export async function readMemoSplits(vault: Vault): Promise<{ records: MemoSplitRecord[]; problems: string[] }> {
  return readOncePerLock(vault.config, 'memo-splits', [memoSplitDir], async () => {
    const records: MemoSplitRecord[] = [], problems: string[] = [];
    for (const path of await vault.files(memoSplitDir)) {
      if (!/^90_system\/memo-splits\/MSP-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
      try {
        const record = memoSplitSchema.parse(JSON.parse((await vault.read(path))!));
        if (path !== memoSplitPath(record.id)) throw new Error();
        records.push(record);
      } catch { problems.push(path); }
    }
    records.sort((a, b) => a.id.localeCompare(b.id));
    return { records, problems };
  });
}

/** 今の分け方。 */
export interface MemoSplitState {
  /** 分けている元のメモ→その記録。 */ splits: Map<string, MemoSplit>;
  /** 数えている分けたメモ→その記録。 */ parts: Map<string, MemoSplit>;
  /** 分けるのをやめたメモ→元のメモ（数えない）。 */ withdrawn: Map<string, string>;
  /** 「このままでいい」と答えた、または分けるのをやめた元のメモ（「混ざっているかも」に出さない）。 */ kept: Set<string>;
}
export function memoSplitState(records: readonly MemoSplitRecord[]): MemoSplitState {
  const latest = new Map<string, MemoSplitRecord>(), parts = new Map<string, MemoSplit>(), withdrawn = new Map<string, string>();
  for (const r of records) latest.set(r.input_id, r);
  const splits = new Map([...latest].flatMap(([id, r]) => r.action === 'split' ? [[id, r] as const] : []));
  for (const r of splits.values()) for (const p of r.parts) parts.set(p.input_id, r);
  for (const r of records) if (r.action === 'split') for (const p of r.parts) if (!parts.has(p.input_id)) withdrawn.set(p.input_id, r.input_id);
  return { splits, parts, withdrawn, kept: new Set([...latest].flatMap(([id, r]) => r.action === 'split' ? [] : [id])) };
}
export async function readMemoSplitState(vault: Vault): Promise<MemoSplitState> { return memoSplitState((await readMemoSplits(vault)).records); }

/** 数えない入力（元の入力で判断する）か。分けている元のメモと、有効な記録に名前のない分けたメモ（やめたもの・記録を書く前に止まったもの）。 */
export const hiddenBySplit = (state: MemoSplitState, root: Pick<Input, 'id' | 'split_from'>): boolean => state.splits.has(root.id) || (root.split_from !== undefined && !state.parts.has(root.id));

type ItemRecordRef = { project_id: string; item_key: string; section: ItemSection; input_id: string; text: string };
/** 整理の結果にある、欄ごとの項目の文。NOWとプロジェクト未定の一覧が行にする文を集める（多めに数えても、一覧にない項目の記録は効かない）。 */
function itemTexts(result: OrganizeResult): Record<ItemSection, Set<string>> {
  const { current, next, open } = result.extracted;
  return {
    next: new Set([...next.map(i => i.text), result.summary, ...result.next_action_suggestions]),
    open: new Set([...current, ...next, ...open].map(i => i.text).concat(result.summary)),
  };
}
const UNASSIGNED = '_unassigned';
/**
 * 項目の記録（期日・完了・印など）を、分けたメモ・元のメモの今の項目の記録として読み替える。ファイルは書き換えない。
 * - 分けている間は、元のメモの項目の記録を、同じ文の項目ができた分けたメモの項目の記録として読む。
 * - 分けるのをやめたら、分けたメモの項目の記録を、同じ文の項目がある元のメモの項目の記録として読む。
 * 同じ文の項目がなければ読み替えない（元の項目は一覧に出ないので、その記録は効かない）。
 * 「やることに確定」した行の記録は、引き取った行動が元の行をたどって使うので読み替えない。
 * 読み替える記録がなければundefined（全原文を読まずに済ませる）。
 */
export async function splitRetargeter(vault: Vault, refs: readonly { input_id: string }[]): Promise<(<T extends ItemRecordRef>(record: T) => T) | undefined> {
  const { records } = await readMemoSplits(vault);
  if (!records.length) return undefined;
  const state = memoSplitState(records);
  if (!refs.some(r => state.splits.has(r.input_id) || state.withdrawn.has(r.input_id))) return undefined;
  // capture.ts・views.tsは項目の記録を通してこのファイルを読むため、循環を避けて遅延読込する。
  const { readInputs } = await import('./capture.js'), { readReceipts, receiptSchema } = await import('./views.js');
  const config = vault.config, inputs = await readInputs(config), byId = new Map(inputs.map(i => [i.id, i])), receipts = new Map((await readReceipts(config)).map(r => [r.input_id, r]));
  const corrected = new Map(inputs.filter(i => i.kind === 'correction').map(i => [i.corrects_input_id!, i.id]));
  // 整理を確定する途中のNOWは、処理記録より先に書かれる。確定を待つ結果（journal）も読み、その回のNOWから印が効くようにする。
  for (const id of [...state.parts.keys(), ...state.splits.keys(), ...state.withdrawn.values()]) for (let at: string | undefined = id, n = 0; at !== undefined && n < 1000; at = corrected.get(at), n++) {
    if (receipts.get(at)?.status === 'organized') continue;
    const raw = await vault.read(`90_system/receipts/pending/${at}.json`);
    if (raw !== undefined) try { receipts.set(at, receiptSchema.parse(JSON.parse(raw))); } catch { /* 壊れたjournalは整理が止めて示す。 */ }
  }
  const taken = new Set(inputs.flatMap(i => { const from = actionSource(i); return from ? [sourceRef(from.input_id, from.text)] : []; }));
  const known = new Map<string, { texts: Record<ItemSection, Set<string>>; scopes: string[] } | undefined>();
  const view = (id: string) => {
    if (known.has(id)) return known.get(id);
    const root = byId.get(id); let receipt: Receipt | undefined;
    const seen = new Set<string>();
    for (let at: string | undefined = id; at !== undefined && !seen.has(at); at = corrected.get(at)) { seen.add(at); const r = receipts.get(at); if (r?.status === 'organized' && r.result) receipt = r; }
    const value = root && receipt?.result ? { texts: itemTexts(receipt.result), scopes: [...new Set([...(root.project ? [root.project] : []), ...receipt.result.project_candidates.filter(c => c.confidence >= config.organize.projectThreshold).map(c => c.id)])] } : undefined;
    known.set(id, value);
    return value;
  };
  return record => {
    const targets = state.splits.get(record.input_id)?.parts.map(p => p.input_id) ?? (state.withdrawn.has(record.input_id) ? [state.withdrawn.get(record.input_id)!] : []);
    if (!targets.length || taken.has(sourceRef(record.input_id, record.text))) return record;
    for (const id of targets) {
      const found = view(id);
      if (!found?.texts[record.section].has(record.text)) continue;
      const scope = found.scopes.includes(record.project_id) ? record.project_id : found.scopes[0] ?? UNASSIGNED;
      return { ...record, project_id: scope, input_id: id, item_key: itemKey(scope, record.section, id, record.text) };
    }
    return record;
  };
}

/**
 * 「やることに確定」した行の、分けたメモ・元のメモでの同じ行。元のメモの行を行動にした後で分けても（分けるのをやめても）、同じ行を提案として出し直さない。
 * sourceRef（入力と文）と、項目キーで指した行なら、そのプロジェクトでの項目キーを返す。
 */
export function convertedAliases(state: MemoSplitState, from: { input_id: string; text: string; key?: string }, scopes: readonly string[], target: string): { refs: string[]; keys: string[] } {
  const ids = state.splits.get(from.input_id)?.parts.map(p => p.input_id) ?? (state.withdrawn.has(from.input_id) ? [state.withdrawn.get(from.input_id)!] : []);
  if (!ids.length) return { refs: [], keys: [] };
  const section = from.key === undefined ? undefined : (['next', 'open'] as const).find(s => [...scopes, UNASSIGNED].some(scope => itemKey(scope, s, from.input_id, from.text) === from.key));
  return { refs: ids.map(id => sourceRef(id, from.text)), keys: section ? ids.map(id => itemKey(target, section, id, from.text)) : [] };
}
