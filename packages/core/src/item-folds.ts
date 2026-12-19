import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault, hash } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * ほぼ同じ行のまとめ（似た行を1行にする）。
 *
 * 次の一手・未解決・提案・プロジェクト未定の行は、メモごとに別の行になる。同じ話を別の日にメモする、AIが少し違う言い回しで
 * 挙げる、などで、ほぼ同じ行が並ぶ。ここでは、同じ置き場（プロジェクト・プロジェクト未定）の中で同じことを指す行を
 * 代表の行（[FoldRow]の並びで先に来る行）へまとめ、まとめた行を欄から外す。まとめた行は項目一覧の`folds`とNOWの末尾に残し、
 * 本人はいつでも「分ける」（[ItemUnfold]）で戻せる。
 *
 * まとめる理由は2つ。
 * - same-text: 空白・句読点・記号・全角半角・末尾の「する」などをそろえると同じ文面になる行（[foldText]）。記録は作らず、毎回決める。
 * - ai: AIが「同じことを指す」と判定した行（item-dedupe.ts）。判定は記録（[ItemFold]）に残す。
 *
 * 本人が扱った行はまとめない（本人が追加した行動、日付・印などの記録を付けた行、片付けた行、分けた行）。
 * 代表の行が完了・解決になっても、それより前のメモから出た行はまとめたままにする（同じことは済んでいる）。
 * 後のメモから出た同じ文面の行は、新しい回として残す。誤りとして外した行には、まとめない。
 *
 * 確認待ちの方針の候補（置き場`_policies`、キーは候補ID）も同じ記録でまとめる（candidate-review.ts）。
 */

/** 確認待ちの方針の候補（知識・判断・好み）の置き場。キーは候補ID（CAN-…）。 */
export const POLICY_FOLD_SCOPE = '_policies';
// item-resolutions.ts・projects.tsとの循環を避けるため、置き場の形はここで書く（プロジェクトID・プロジェクト未定・方針の候補）。
const UNASSIGNED_SCOPE = '_unassigned';
export const foldScopeSchema = z.union([z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/), z.literal(UNASSIGNED_SCOPE), z.literal(POLICY_FOLD_SCOPE)]);
export const foldKeySchema = z.string().regex(/^(?:[a-f0-9]{64}|CAN-[0-9A-HJKMNP-TV-Z]{26})$/);
const foldIdSchema = z.string().regex(/^FLD-[0-9A-HJKMNP-TV-Z]{26}$/);
export const unfoldIdSchema = z.string().regex(/^UNF-[0-9A-HJKMNP-TV-Z]{26}$/);
export const itemFoldSchema = z.object({
  schema_version: z.literal(1), id: foldIdSchema, scope: foldScopeSchema, key: foldKeySchema, into: foldKeySchema,
  text: z.string().max(4000), into_text: z.string().max(4000), source: z.literal('ai'), created_at: z.string().datetime({ offset: true }),
}).strict().refine(v => v.key !== v.into, 'まとめ先が同じ行です');
export type ItemFold = z.infer<typeof itemFoldSchema>;
export const itemUnfoldSchema = z.object({
  schema_version: z.literal(1), id: unfoldIdSchema, scope: foldScopeSchema, key: foldKeySchema, text: z.string().max(4000),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemUnfold = z.infer<typeof itemUnfoldSchema>;
const foldDir = '90_system/folds', unfoldDir = '90_system/unfolds';

export type FoldSection = 'next' | 'open' | 'proposal' | 'policy';
/** 項目一覧（now-items）の`folds`の1件。まとめた行と、まとめ先の代表の行。 */
export const foldEntrySchema = z.object({
  key: foldKeySchema, section: z.enum(['next', 'open', 'proposal', 'policy']), text: z.string().max(4000), input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
  into: z.object({ key: foldKeySchema, section: z.enum(['next', 'open', 'proposal', 'policy']), text: z.string().max(4000), input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/).optional() }).strict(),
  source: z.enum(['same-text', 'ai']),
}).strict();
export type FoldEntry = z.infer<typeof foldEntrySchema>;

/** IDのULIDの時刻（ミリ秒）。根拠の古い順に並べるのに使う。 */
export function ulidTime(id: string | undefined): number {
  const body = id?.split('-')[1]?.slice(0, 10);
  if (!body) return 0;
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let t = 0;
  for (const c of body) { const v = alphabet.indexOf(c); if (v < 0) return 0; t = t * 32 + v; }
  return t;
}

/** 提案の行（項目キーのない行）の、まとめに使うキー。 */
export function proposalFoldKey(projectId: string, inputId: string, text: string): string {
  return hash(`${projectId}\nproposal\n${inputId}\n${text}`);
}

/**
 * 同じ文面かを比べるための形。NFKC・小文字にし、先頭の「TODO:」「タスク:」、空白・句読点・記号を除き、
 * 末尾の「する」「します」「しよう」「したい」「しておく」「をする」をそろえる。2文字に満たない行はまとめない（空文字を返す）。
 */
export function foldText(text: string): string {
  let s = text.normalize('NFKC').toLowerCase().replace(/^\s*(?:todo|task|タスク)\s*[:：]\s*/u, '');
  s = s.replace(/[\s\p{P}\p{S}]+/gu, '');
  s = s.replace(/(?:をする|をします|する|します|しよう|したい|しておく|しとく)$/u, '');
  return [...s].length >= 2 ? s : '';
}

/** まとめを決める行。並べたい順（代表になりやすい順）は[foldOrder]で決める。 */
export interface FoldRow {
  key: string; section: FoldSection; text: string; input_id?: string;
  /** 根拠の日時（ミリ秒）。代表の行の解決より後かを比べ、同じ順位なら古い行を代表にする。 */
  at: number;
  /** 本人が追加した行動。代表にだけなり、まとめられない。 */
  own?: boolean;
  /** 本人が日付・印などを付けた行、ほかの項目の「先に済ませること」に指されている行。代表にだけなり、まとめられない。 */
  locked?: boolean;
  /** 片付けた記録。exclude は誤りとして外した行（代表にもならない）。 */
  resolution?: { at: string; action?: 'exclude' } | null;
}
const sectionRank: Record<FoldSection, number> = { next: 0, open: 1, proposal: 2, policy: 0 };
/** 代表の行の順。本人の行動、次の一手、未解決、提案の順に、同じ欄なら古い行を先にする。 */
export function foldOrder(a: FoldRow, b: FoldRow): number {
  return Number(!a.own) - Number(!b.own) || sectionRank[a.section] - sectionRank[b.section] || a.at - b.at || a.key.localeCompare(b.key);
}
/** この行を代表にして、memberをまとめられるか。片付いた代表には、解決より前の根拠の行だけをまとめる。 */
function canLead(lead: FoldRow, member: FoldRow): boolean {
  if (!lead.resolution) return true;
  if (lead.resolution.action === 'exclude') return false;
  return member.at <= Date.parse(lead.resolution.at);
}
const foldable = (row: FoldRow, unfolded: ReadonlySet<string>) => !row.own && !row.locked && !row.resolution && !unfolded.has(row.key);

export interface FoldResult {
  /** まとめた行のキー → 代表の行のキー（たどった先の、まとめられていない行）。 */
  into: Map<string, string>;
  /** 項目一覧に載せる、まとめた行の一覧（代表の行の順、同じ代表なら根拠の古い順）。 */
  entries: FoldEntry[];
}

/**
 * 置き場の行から、まとめる行を決める。aiはAIの判定の記録（古い順）、unfoldedは本人が分けた行のキー。
 * AIの判定を先に、同じ文面のまとめを後に決める。まとめ先がまとめられた行なら、まとめられていない行までたどる。
 */
export function computeFolds(rows: readonly FoldRow[], ai: readonly Pick<ItemFold, 'key' | 'into'>[], unfolded: ReadonlySet<string>): FoldResult {
  const byKey = new Map(rows.map(r => [r.key, r] as const)), parent = new Map<string, string>(), source = new Map<string, FoldEntry['source']>();
  const root = (key: string): string => { const seen = new Set<string>(); let k = key; while (parent.has(k) && !seen.has(k)) { seen.add(k); k = parent.get(k)!; } return k; };
  const join = (member: FoldRow, lead: FoldRow, why: FoldEntry['source']): boolean => {
    if (parent.has(member.key) || !foldable(member, unfolded) || member.key === lead.key) return false;
    const top = byKey.get(root(lead.key))!;
    if (top.key === member.key || !canLead(top, member)) return false;
    parent.set(member.key, top.key); source.set(member.key, why);
    // memberを代表にしていた行は、新しい代表へ付け替える（順はrootで決まる）。
    return true;
  };
  for (const f of ai) { const member = byKey.get(f.key), lead = byKey.get(f.into); if (member && lead) join(member, lead, 'ai'); }
  const groups = new Map<string, FoldRow[]>();
  for (const row of rows) { const t = foldText(row.text); if (t) { const g = groups.get(t); if (g) g.push(row); else groups.set(t, [row]); } }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(foldOrder);
    for (const member of sorted) {
      if (!foldable(member, unfolded) || parent.has(member.key)) continue;
      const lead = sorted.find(r => r !== member && !parent.has(r.key) && root(r.key) !== member.key && foldOrder(r, member) < 0 && canLead(byKey.get(root(r.key))!, member));
      if (lead) join(member, lead, 'same-text');
    }
  }
  const into = new Map<string, string>();
  for (const key of parent.keys()) into.set(key, root(key));
  const entries = [...into].map(([key, lead]) => ({ member: byKey.get(key)!, lead: byKey.get(lead)! }))
    .sort((a, b) => foldOrder(a.lead, b.lead) || foldOrder(a.member, b.member))
    .map(({ member, lead }): FoldEntry => ({
      key: member.key, section: member.section, text: member.text, ...(member.input_id ? { input_id: member.input_id } : {}),
      into: { key: lead.key, section: lead.section, text: lead.text, ...(lead.input_id ? { input_id: lead.input_id } : {}) }, source: source.get(member.key)!,
    }));
  return { into, entries };
}

export interface FoldRecords { folds: ItemFold[]; unfolds: ItemUnfold[] }
export const noFoldRecords: FoldRecords = { folds: [], unfolds: [] };
/** 記録を読む。形式に合わない記録は飛ばしてproblemsに入れる（doctorで示す）。 */
async function readDir<T extends { id: string }>(vault: Vault, dir: string, prefix: string, schema: z.ZodType<T>): Promise<{ records: T[]; problems: string[] }> {
  const records: T[] = [], problems: string[] = [], pattern = new RegExp(`^${dir.replace(/[/]/g, '\\/')}\\/${prefix}-[0-9A-HJKMNP-TV-Z]{26}\\.json$`);
  for (const path of await vault.files(dir)) {
    if (!pattern.test(path)) continue;
    try {
      const record = schema.parse(JSON.parse((await vault.read(path))!));
      if (path !== `${dir}/${record.id}.json`) throw new Error('パスが一致しません');
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
export const readItemFolds = (vault: Vault) => readDir(vault, foldDir, 'FLD', itemFoldSchema as unknown as z.ZodType<ItemFold>);
export const readItemUnfolds = (vault: Vault) => readDir(vault, unfoldDir, 'UNF', itemUnfoldSchema);
/** まとめと分けた記録の、読めたもの。走査できないときは、まとめの記録がないものとして扱う（doctorで示す）。 */
export async function readFoldRecords(vault: Vault): Promise<FoldRecords> {
  let folds: ItemFold[] = [], unfolds: ItemUnfold[] = [];
  try { folds = (await readItemFolds(vault)).records; } catch { /* 上のとおり。 */ }
  try { unfolds = (await readItemUnfolds(vault)).records; } catch { /* 上のとおり。 */ }
  return { folds, unfolds };
}
/** 置き場のAIの判定（古い順）と、本人が分けた行のキー。 */
export function foldRecordsFor(records: FoldRecords, scope: string): { ai: ItemFold[]; unfolded: Set<string> } {
  return { ai: records.folds.filter(f => f.scope === scope), unfolded: new Set(records.unfolds.filter(u => u.scope === scope).map(u => u.key)) };
}

/** NOWの末尾に置く「まとめた似た行」の行。 */
export function foldSectionRows(entries: readonly FoldEntry[], plain: (s: string) => string): string[] {
  return entries.map(e => `- ${plain(e.text)}${e.input_id ? ` [${e.input_id}]` : ''} → ${plain(e.into.text)}（${e.source === 'ai' ? 'AIが同じことと判定' : '同じ文面'}）`);
}

export interface FoldWrite { scope: string; key: string; into: string; text: string; into_text: string }
/** AIの判定を記録する（Writerロック内）。同じ行に効いている判定があれば作らない。 */
export async function writeItemFoldsLocked(vault: Vault, folds: readonly FoldWrite[], now = new Date()): Promise<ItemFold[]> {
  const existing = (await readItemFolds(vault)).records, have = new Set(existing.map(f => `${f.scope}\n${f.key}`)), written: ItemFold[] = [];
  for (const f of folds) {
    if (have.has(`${f.scope}\n${f.key}`) || f.key === f.into) continue;
    const record: ItemFold = { schema_version: 1, id: `FLD-${ulid(now.getTime())}`, scope: f.scope, key: f.key, into: f.into, text: f.text.slice(0, 4000), into_text: f.into_text.slice(0, 4000), source: 'ai', created_at: now.toISOString() };
    itemFoldSchema.parse(record);
    if (!await vault.create(`${foldDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('まとめの記録が競合しました');
    have.add(`${f.scope}\n${f.key}`); written.push(record);
  }
  return written;
}

export interface UnfoldRequest { scope: string; key: string; text: string; source: string; sourceEventId?: string }
export interface UnfoldResult { scope: string; key: string; unfoldId: string; deduped: boolean }
const unfoldRequestSchema = z.object({ scope: foldScopeSchema, key: foldKeySchema, text: z.string().max(4000), source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional() }).strict();

/**
 * まとめた行を分けて、元の欄へ戻す。以後、その行は同じ文面でもAIの判定でもまとめない。
 * 行が既にまとめから外れていても（代表の行が片付いた・行が消えたなど）害がないため記録して受け付ける。
 * 記録を先に作り、一覧の作り直しの前に停止した場合は同じ受付IDの再送で作り直しだけを行う。
 */
export async function unfoldItem(config: HubConfig, request: UnfoldRequest): Promise<UnfoldResult> {
  const r = unfoldRequestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const records = (await readItemUnfolds(vault)).records;
    const rebuild = async () => { await rebuildFoldScopeLocked(config, vault, r.scope); };
    const result = (id: string, deduped: boolean): UnfoldResult => ({ scope: r.scope, key: r.key, unfoldId: id, deduped });
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.scope !== r.scope || previous.key !== r.key) throw new Error('同じ受付IDで別の行を分ける記録があります');
        await rebuild();
        return result(previous.id, true);
      }
    }
    if (r.scope !== UNASSIGNED_SCOPE && r.scope !== POLICY_FOLD_SCOPE) {
      const { assertNotMerged, readProjects } = await import('./projects.js'), projects = await readProjects(config);
      if (!projects.some(p => p.id === r.scope)) throw new Error('プロジェクトが見つかりません');
      assertNotMerged(projects, r.scope);
    }
    const same = records.find(x => x.scope === r.scope && x.key === r.key);
    if (same) { await rebuild(); return result(same.id, true); }
    const record: ItemUnfold = { schema_version: 1, id: `UNF-${ulid()}`, scope: r.scope, key: r.key, text: r.text, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(`${unfoldDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('分けた記録が競合しました');
    await rebuild();
    return result(record.id, false);
  });
}

/** まとめを変えた後に、置き場の一覧を作り直す（Writerロック内）。方針の候補は確認待ち一覧（HOMEと一緒に作り直す）。 */
export async function rebuildFoldScopeLocked(config: HubConfig, vault: Vault, scope: string): Promise<void> {
  if (scope === UNASSIGNED_SCOPE) { const { rebuildUnassignedLocked } = await import('./unassigned-actions.js'); await rebuildUnassignedLocked(config, vault); return; }
  if (scope === POLICY_FOLD_SCOPE) { const { buildReviewIndex, writeReviewIndexLocked } = await import('./candidate-review.js'); await writeReviewIndexLocked(vault, await buildReviewIndex(config)); return; }
  const { rebuildNowLocked, readReceipts } = await import('./views.js'), { readInputs } = await import('./capture.js');
  await rebuildNowLocked(vault, config, scope, await readInputs(config), await readReceipts(config));
}
