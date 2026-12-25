import { z } from 'zod';
import { type Vault, readOncePerLock } from './storage.js';
import { position, splitInputId as inputId } from './split-from.js';
import { UNASSIGNED_SCOPE, itemKey } from './item-resolutions.js';
import { sourceRef } from './actions.js';
import type { Input } from './types.js';

/**
 * 1つのメモに混ざった話を、話ごとに分ける（受付のmemo-split・`ctx memo split`）。
 * - 分けた話は、元のメモの本文の一部をそのまま写した新しいメモ（split_fromを持つ入力）になり、ほかのメモと同じように整理される。
 * - 元のメモは原文のまま残り、訂正もできないが、分けている間は項目・件数・検索の集計では数えない（分けたメモが引き継ぐ。行動を別の置き場へ移したときと同じ考え方）。
 * - 「分けるのをやめる」と、分けたメモを数えなくなり、元のメモがそのまま戻る。どちらもファイルは消さない。
 * 記録は90_system/memo-splits/MSP-*.jsonに追記し、元のメモごとに最後の記録を有効とする。
 * 分けたメモは、有効な記録に名前がある間だけ数える（分けたメモを保存した後・記録を書く前に止まっても、二重に数えない）。
 * このファイルは記録の読み取りだけを持つ（分ける・やめる操作と「混ざっているかも」の一覧はmemo-split-actions.ts、項目の印の引き継ぎはmemo-split-carry.ts）。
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

/**
 * 元のメモ・分けたメモの行が、今どのメモの行として読まれるか（今の行き先だけを返す。変わっていなければ空）。
 * 分けている元のメモ→分けたメモ、やめたメモ→元のメモ（また分けていれば、そのとき分けたメモ）。
 */
export function splitSuccessors(state: Pick<MemoSplitState, 'splits' | 'withdrawn'>, inputId: string): string[] {
  const root = state.withdrawn.get(inputId) ?? inputId, split = state.splits.get(root);
  return split ? split.parts.map(p => p.input_id) : root === inputId ? [] : [root];
}

/**
 * 「やることに確定」した行の、分けたメモ・元のメモでの同じ行。元のメモの行を行動にした後で分けても（分けるのをやめても）、同じ行を提案として出し直さない。
 * sourceRef（入力と文）と、項目キーで指した行なら、そのプロジェクトでの項目キーを返す。
 */
export function convertedAliases(state: MemoSplitState, from: { input_id: string; text: string; key?: string }, scopes: readonly string[], target: string): { refs: string[]; keys: string[] } {
  const ids = splitSuccessors(state, from.input_id);
  if (!ids.length) return { refs: [], keys: [] };
  const section = from.key === undefined ? undefined : (['next', 'open'] as const).find(s => [...scopes, UNASSIGNED_SCOPE].some(scope => itemKey(scope, s, from.input_id, from.text) === from.key));
  return { refs: ids.map(id => sourceRef(id, from.text)), keys: section ? ids.map(id => itemKey(target, section, id, from.text)) : [] };
}

/** 記録はあるのに、分けたメモか元のメモの原文がない分け方（同期の遅れ・一部だけの復元）。その話はどこにも出ないので、HOMEとdoctorで示す。 */
export async function splitsMissingInputs(vault: Vault, records: readonly MemoSplitRecord[]): Promise<MemoSplit[]> {
  if (!records.length) return [];
  const known = new Set((await vault.files('00_inbox')).map(path => /(IN-[0-9A-HJKMNP-TV-Z]{26})\.md$/.exec(path)?.[1]));
  return [...memoSplitState(records).splits.values()].filter(s => [s.input_id, s.text_input_id, ...s.parts.map(p => p.input_id)].some(id => !known.has(id)));
}
