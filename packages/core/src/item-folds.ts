import { itemTitleSchema } from './item-titles.js';
import { z } from 'zod';
import { monotonicFactory } from 'ulid';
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
const ulid = monotonicFactory();

/** 分ける依頼を断る理由。断った依頼は再試行しない（同じ依頼は何度受け付けても同じ結果になるため）。 */
export const unfoldRefusalCauses = ['project-missing', 'event-conflict'] as const;
export type UnfoldReason = { code: 'unfold-refused'; cause: typeof unfoldRefusalCauses[number] };
export function unfoldMessage(reason: UnfoldReason): string {
  return reason.cause === 'project-missing'
    ? '分けようとした行のプロジェクトが見つかりません。同期して今のプロジェクトを確かめてから、もう一度操作してください。'
    : '同じ受付IDで別の行を分ける記録があります。保存と反映から依頼を確かめてください。';
}
export class UnfoldError extends Error {
  constructor(readonly reason: UnfoldReason) { super(unfoldMessage(reason)); this.name = 'UnfoldError'; }
}

export type FoldSection = 'next' | 'open' | 'proposal' | 'policy';
/** 項目一覧（now-items）の`folds`の1件。まとめた行と、まとめ先の代表の行。 */
export const foldEntrySchema = z.object({
  key: foldKeySchema, section: z.enum(['next', 'open', 'proposal', 'policy']), text: z.string().max(4000), input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/).optional(),
  into: z.object({ key: foldKeySchema, section: z.enum(['next', 'open', 'proposal', 'policy']), text: z.string().max(4000), input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/).optional() }).strict(),
  source: z.enum(['same-text', 'ai']),
}).strict();
export type FoldEntry = z.infer<typeof foldEntrySchema>;
/** 項目一覧（now-items）の`proposals`の1件。欄に並ぶ（まとめていない）提案の行。言い換えの判定に使う（提案は項目一覧の`items`に載らないため）。 */
export const foldProposalSchema = z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().max(4000), input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/), /** 一覧用の短い見出し（item-titles.ts）。 */ title: itemTitleSchema.optional() }).strict();
export type FoldProposal = z.infer<typeof foldProposalSchema>;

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

/** 行の先頭の、箇条書きの印・番号と、AIが付けた欄の札（「- [提案] 」「1. 」「・」など）。本文ではないので比べない。 */
// 番号は後ろに空白があるときだけ印とみなす（「(1)の件」と「(2)の件」、「1.5倍」と「5倍」は別の行のまま）。丸数字はNFKCで数字になるので、その前に除く。
const leadingMarker = /^\s*(?:[-*+・•●○◦]\s*|(?:\d{1,2}[.)．）、]|[(（]\d{1,2}[)）])\s+|[\[［【](?:提案|未解決|未確認|次の一手|todo|task|タスク)[\]］】]\s*)/iu;
/**
 * 同じ文面かを比べるための形。NFKC・小文字にし、先頭の箇条書きの印・番号・欄の札と「TODO:」「タスク:」、空白・句読点・記号を除き、
 * 末尾の「する」「します」「しよう」「したい」「しておく」「をする」をそろえる。2文字に満たない行はまとめない（空文字を返す）。
 * 数字の間の記号・空白（「1/23」と「12/3」、「1.5」と「15」）と、英字の後の「+」「#」（「C++」と「C」）は意味を変えるので、区切りとして残す。
 */
export function foldText(text: string): string {
  let s = text.replace(/^\s*[①-⑳]\s*/u, '').normalize('NFKC').toLowerCase();
  for (let before = ''; before !== s;) { before = s; s = s.replace(leadingMarker, '').replace(/^\s*(?:todo|task|タスク)\s*[:：]\s*/u, ''); }
  // 私用領域の文字は句読点・記号・空白に当たらないので、次の除去で消えない。
  s = s.replace(/(\d)[\s\p{P}\p{S}]+(?=\d)/gu, '$1\uE000').replace(/([a-z])([+#]+)/gu, (_, a: string, b: string) => a + b.replace(/\+/g, '\uE001').replace(/#/g, '\uE002'));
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
/**
 * 欄の組み合わせとして、leadがmemberの代表になれるか。本人が未解決へ足した問いには、次の一手の行をまとめない
 * （まとめると、決まっている次の一手が、まだ決めていない問いの陰に隠れて次の一手の欄から消えるため）。
 */
export const canLeadSection = (lead: Pick<FoldRow, 'own' | 'section'>, member: Pick<FoldRow, 'section'>): boolean => !(lead.own && lead.section === 'open' && member.section === 'next');
/** この行を代表にして、memberをまとめられるか。片付いた代表には、解決より前の根拠の行だけをまとめる。 */
function canLead(lead: FoldRow, member: FoldRow): boolean {
  if (!canLeadSection(lead, member)) return false;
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
  // 付け替えで、片付いた代表の下に解決より後の行が入ることがある（まとめた行の子が、後から片付いた代表へ移る）。
  // 代表がまとめられない行は、自分を代表にする（その行の子は、その行へまとめたまま）。
  for (let changed = true; changed;) {
    changed = false;
    for (const key of [...parent.keys()]) if (!canLead(byKey.get(root(key))!, byKey.get(key)!)) { parent.delete(key); source.delete(key); changed = true; }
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

/**
 * まとめと分けた記録。unreadableは、分けた記録の一部を読めなかったこと（同期の競合・壊れたファイル・走査できない）。
 * そのときは、本人が分けた行をまたまとめないよう、どの置き場でもまとめない（まとめは補助で、分けた判断は失えないため）。
 */
export interface FoldRecords { folds: ItemFold[]; unfolds: ItemUnfold[]; unreadable?: boolean }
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
/**
 * まとめと分けた記録の、読めたもの。AIの判定を読めないときは、その判定がないものとして扱う（doctorで示す）。
 * 分けた記録を読めないときはunreadableにする（[FoldRecords]）。
 */
export async function readFoldRecords(vault: Vault): Promise<FoldRecords> {
  let folds: ItemFold[] = [], unfolds: ItemUnfold[] = [], unreadable = false;
  try { folds = (await readItemFolds(vault)).records; } catch { /* 上のとおり。 */ }
  try { const read = await readItemUnfolds(vault); unfolds = read.records; unreadable = read.problems.length > 0; } catch { unreadable = true; }
  return { folds, unfolds, ...(unreadable ? { unreadable } : {}) };
}
/** 置き場のまとめの材料。offなら、この置き場ではまとめない（分けた記録を読めないとき）。 */
export interface ScopeFolds { ai: Pick<ItemFold, 'key' | 'into'>[]; unfolded: Set<string>; off: boolean }
/**
 * 置き場のAIの判定（古い順）と、本人が分けた行のキー。scopesの先頭がこの置き場で、残りは統合元など同じ行を別のキーで持つ置き場。
 * remapは、別の置き場のキーをこの置き場のキーへ読み替える（統合元のプロジェクトIDで作った項目キーを、統合先の項目キーへ）。
 */
export function foldRecordsFor(records: FoldRecords, scopes: string | readonly string[], remap: (key: string) => string = k => k): ScopeFolds {
  const own = new Set(typeof scopes === 'string' ? [scopes] : scopes);
  return {
    ai: records.folds.filter(f => own.has(f.scope)).map(f => ({ key: remap(f.key), into: remap(f.into) })),
    unfolded: new Set(records.unfolds.filter(u => own.has(u.scope)).map(u => remap(u.key))),
    off: records.unreadable === true,
  };
}
/**
 * 方針の候補の、まとめの材料。外してから戻した候補（answer-undos.ts）には、前の候補に残した記録を使う。
 * 取り消しの記録を読めないときは、前の候補で分けた印を見落とさないよう、まとめない。
 */
export function policyFoldsFor(records: FoldRecords, restored: { latest: (id: string) => string; unreadable: boolean }): ScopeFolds {
  const folds = foldRecordsFor(records, POLICY_FOLD_SCOPE, restored.latest);
  return restored.unreadable ? { ...folds, off: true } : folds;
}
/** 置き場の行のまとめ。offなら何もまとめない。 */
export function computeScopeFolds(rows: readonly FoldRow[], scoped: ScopeFolds): FoldResult {
  return scoped.off ? { into: new Map(), entries: [] } : computeFolds(rows, scoped.ai, scoped.unfolded);
}

/** NOWの末尾に置く「まとめた似た行」の行。 */
export function foldSectionRows(entries: readonly FoldEntry[], plain: (s: string) => string): string[] {
  return entries.map(e => `- ${plain(e.text)}${e.input_id ? ` [${e.input_id}]` : ''} → ${plain(e.into.text)}（${e.source === 'ai' ? 'AIが同じことと判定' : '同じ文面'}）`);
}

export interface FoldWrite { scope: string; key: string; into: string; text: string; into_text: string }
/**
 * AIの判定を記録する（Writerロック内）。同じ行を同じ代表へまとめる判定があれば作らない。
 * 同じ行に別の代表への判定が残っていても作る（前の代表が片付いた・消えたときに、新しい判定を使う。[computeFolds]は古い判定から使える方を使う）。
 */
export async function writeItemFoldsLocked(vault: Vault, folds: readonly FoldWrite[], now = new Date()): Promise<ItemFold[]> {
  const existing = (await readItemFolds(vault)).records, id = (f: Pick<ItemFold, 'scope' | 'key' | 'into'>) => `${f.scope}\n${f.key}\n${f.into}`, have = new Set(existing.map(id)), written: ItemFold[] = [];
  for (const f of folds) {
    if (have.has(id(f)) || f.key === f.into) continue;
    const record: ItemFold = { schema_version: 1, id: `FLD-${ulid(now.getTime())}`, scope: f.scope, key: f.key, into: f.into, text: f.text.slice(0, 4000), into_text: f.into_text.slice(0, 4000), source: 'ai', created_at: now.toISOString() };
    itemFoldSchema.parse(record);
    if (!await vault.create(`${foldDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('まとめの記録が競合しました');
    have.add(id(f)); written.push(record);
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
        if (previous.scope !== r.scope || previous.key !== r.key) throw new UnfoldError({ code: 'unfold-refused', cause: 'event-conflict' });
        await rebuild();
        return result(previous.id, true);
      }
    }
    if (r.scope !== UNASSIGNED_SCOPE && r.scope !== POLICY_FOLD_SCOPE) {
      const { assertNotMerged, readProjects } = await import('./projects.js'), projects = await readProjects(config);
      if (!projects.some(p => p.id === r.scope)) throw new UnfoldError({ code: 'unfold-refused', cause: 'project-missing' });
      assertNotMerged(projects, r.scope);
    }
    const same = records.find(x => x.scope === r.scope && x.key === r.key);
    if (same) { await rebuild(); return result(same.id, true); }
    // 本文のない依頼（アプリ・CLI）は、項目一覧のまとめた行の本文を残す（記録だけで何を分けたかが分かるように）。
    let text = r.text;
    if (!text && r.scope !== POLICY_FOLD_SCOPE) {
      try { const { readNowItems } = await import('./item-resolutions.js'); text = (await readNowItems(vault, r.scope))?.folds?.find(f => f.key === r.key)?.text ?? ''; } catch { /* 読めなければ本文なしで残す。 */ }
    }
    const record: ItemUnfold = { schema_version: 1, id: `UNF-${ulid()}`, scope: r.scope, key: r.key, text, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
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
