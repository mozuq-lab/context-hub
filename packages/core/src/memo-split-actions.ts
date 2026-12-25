import { z } from 'zod';
import { monotonicFactory, ulid } from 'ulid';
import { Vault, hash, markdown, parseMarkdown } from './storage.js';
import { eventMarker, inputIdSchema, inputSchema, readInputs } from './capture.js';
import { readCorrectionChains, type CorrectionChain } from './corrections.js';
import { effectiveFromChains, readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { rewriteIdeaLocked } from './idea-files.js';
import { INSIGHT_ANSWER_MODE } from './insight-feedback.js';
import { clipText } from './markdown-text.js';
import { memoBlocks } from './memo-blocks.js';
import { MEMO_SPLIT_PARTS_MAX, memoSplitIdSchema, memoSplitPath, memoSplitState, readMemoSplitState, readMemoSplits, type MemoSplit, type MemoSplitRecord, type MemoSplitState } from './memo-splits.js';
import { projectsWaitingOn } from './memo-split-carry.js';
import { splitFromSchema } from './split-from.js';
import { UNASSIGNED_SCOPE, readNowItems, type NowItem } from './item-resolutions.js';
import { assertNotMerged, projectIdSchema, readProjects } from './projects.js';
import { effectiveReferenceMarks, onReferenceShelf, readReferenceMarks, type ReferenceMark } from './reference-marks.js';
import { findSecrets, redactText, secretSettings } from './secrets.js';
import { associatedProjects, readReceipts, rebuildNowLocked } from './views.js';
import type { HubConfig, Input } from './types.js';

export const memoSplitRefusalCauses = ['missing', 'kind', 'changed', 'reference', 'part', 'already', 'range', 'secret', 'not-split'] as const;
export type MemoSplitReason = { code: 'memo-split-refused'; cause: typeof memoSplitRefusalCauses[number] };
export function memoSplitMessage(reason: MemoSplitReason): string {
  switch (reason.cause) {
    case 'missing': return '分けるメモが見つかりません。同期してから、記録を確かめ直してください。';
    case 'kind': return '話ごとに分けられるのはメモだけです（作業要約・行動・気づきへの答えは分けられません）。';
    case 'changed': return 'メモの本文が、分け方を選んだときから変わっています。再読込して、最新の本文で分け直してください。';
    case 'reference': return '資料棚に載せているメモは分けられません。資料棚から外してから分けてください（ファイルを添えたメモは分けられません）。';
    case 'part': return 'このメモは、別のメモを分けてできたものです。元のメモの「分けるのをやめる」から、分け直してください。';
    case 'already': return 'このメモは既に話ごとに分けています。分け直すときは、先に分けるのをやめてください。';
    case 'range': return '分ける範囲が本文と合いません。まとまりを選び直してください。';
    case 'secret': return '秘密情報らしい文字列の途中では分けられません（分けると伏せられなくなるため）。前後のまとまりを同じ話にしてください。';
    case 'not-split': return 'このメモは今は分けていません。再読込して確かめてください。';
  }
}
export class MemoSplitError extends Error {
  readonly reason: MemoSplitReason;
  constructor(cause: MemoSplitReason['cause']) { const reason = { code: 'memo-split-refused' as const, cause }; super(memoSplitMessage(reason)); this.name = 'MemoSplitError'; this.reason = reason; }
}

/** 分ける話の1つ。範囲は、分けるときの最新の本文の位置（UTF-16の単位）。プロジェクトを省くと未定（AIが関連候補を推定する）。 */
export const memoSplitPartSchema = z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive(), project: projectIdSchema.optional() }).strict().refine(v => v.end > v.start, '分ける範囲の終わりは始めより後にしてください');
export const memoSplitPartsSchema = z.array(memoSplitPartSchema).min(1).max(MEMO_SPLIT_PARTS_MAX);
/** 分けたメモのIDを、本文に出てくる順に並べる。 */
const partUlid = monotonicFactory();
export type MemoSplitPart = z.infer<typeof memoSplitPartSchema>;

const common = { inputId: inputIdSchema, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200) };
const requestSchema = z.discriminatedUnion('action', [
  z.object({ ...common, action: z.literal('split'), textInputId: inputIdSchema, textHash: z.string().regex(/^[a-f0-9]{64}$/), parts: memoSplitPartsSchema }).strict(),
  z.object({ ...common, action: z.literal('undo'), splitId: memoSplitIdSchema }).strict(),
  z.object({ ...common, action: z.literal('keep') }).strict(),
]);
export type MemoSplitRequest = z.infer<typeof requestSchema>;
export interface MemoSplitResult { action: 'split' | 'undo' | 'keep'; inputId: string; splitId: string; /** 分けたメモのID（分けたときだけ。本文に出てくる順）。 */ partIds?: string[]; deduped: boolean }

/** 分ける範囲を、本文に出てくる順にそろえて確かめる。重なり・本文の外・空白だけの範囲・文字の途中・本文の全体は断る。 */
export function assertSplitRanges(text: string, parts: readonly MemoSplitPart[]): MemoSplitPart[] {
  const sorted = [...parts].sort((a, b) => a.start - b.start), half = (at: number) => at > 0 && at < text.length && /[\uDC00-\uDFFF]/.test(text[at]!) && /[\uD800-\uDBFF]/.test(text[at - 1]!);
  sorted.forEach((p, i) => {
    const body = text.slice(p.start, p.end);
    if (p.end > text.length || !body.trim() || half(p.start) || half(p.end) || (i > 0 && p.start < sorted[i - 1]!.end) || body.trim() === text.trim()) throw new MemoSplitError('range');
  });
  return sorted;
}

const sameParts = (record: MemoSplit, parts: readonly MemoSplitPart[]) => record.parts.length === parts.length && parts.every((p, i) => { const r = record.parts[i]!; return r.start === p.start && r.end === p.end && r.project_id === p.project; });

/** 分ける・分けるのをやめる・「このままでいい」。分けるときは、分けたメモと記録をまとめて書き、関わるNOWと一覧を作り直す。 */
export async function setMemoSplit(config: HubConfig, request: MemoSplitRequest): Promise<MemoSplitResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { records } = await readMemoSplits(vault), state = memoSplitState(records);
    const done = (record: MemoSplitRecord, deduped: boolean): MemoSplitResult => ({ action: record.action, inputId: record.input_id, splitId: record.id, ...(record.action === 'split' ? { partIds: record.parts.map(p => p.input_id) } : {}), deduped });
    const chains = await readCorrectionChains(config), chain = chains.find(c => [c.root, ...c.revisions].some(i => i.id === r.inputId)), root = chain?.root;
    const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
    if (previous) {
      const same = previous.action === r.action && previous.input_id === root?.id && (r.action !== 'undo' || (previous.action === 'undo' && previous.split_id === r.splitId))
        && (r.action !== 'split' || (previous.action === 'split' && previous.text_hash === r.textHash && sameParts(previous, [...r.parts].sort((a, b) => a.start - b.start))));
      if (!same) throw new Error('同じ受付IDで別の分け方が記録されています');
      // 記録を書いた後・NOWを作り直す前に止まっていても、再送で作り直す。
      await reflectLocked(config, vault, previous, chains);
      return done(previous, true);
    }
    if (!chain || !root) throw new MemoSplitError('missing');
    const head = { schema_version: 1 as const, id: `MSP-${ulid()}`, input_id: root.id, source: r.source, source_event_id: r.sourceEventId, created_at: new Date().toISOString() };
    const write = async (record: MemoSplitRecord) => {
      if (!await vault.create(memoSplitPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('分け方の記録が競合しました');
      await reflectLocked(config, vault, record, chains);
      return done(record, false);
    };
    if (r.action === 'undo') {
      if (state.splits.get(root.id)?.id !== r.splitId) throw new MemoSplitError('not-split');
      return write({ ...head, action: 'undo', split_id: r.splitId });
    }
    if (root.kind !== 'memo' || root.meta?.capture_mode === INSIGHT_ANSWER_MODE) throw new MemoSplitError('kind');
    if (root.split_from !== undefined) throw new MemoSplitError('part');
    if (state.splits.has(root.id)) throw new MemoSplitError('already');
    if (r.action === 'keep') {
      const latest = records.filter(x => x.input_id === root.id).at(-1);
      return latest?.action === 'keep' ? done(latest, true) : write({ ...head, action: 'keep' });
    }
    if (chain.latest.id !== r.textInputId || hash(chain.latest.text) !== r.textHash) throw new MemoSplitError('changed');
    const marks = effectiveReferenceMarks((await readReferenceMarks(vault)).records), category = effectiveFromChains([chain], await readReceipts(config))[0]?.receipt?.result?.category;
    if (root.attachment !== undefined || onReferenceShelf(category, marks.get(root.id))) throw new MemoSplitError('reference');
    const parts = assertSplitRanges(chain.latest.text, r.parts), secrets = secretSettings(config);
    if (secrets.enabled && findSecrets(chain.latest.text, secrets).some(s => parts.some(p => [p.start, p.end].some(at => at > s.start && at < s.end)))) throw new MemoSplitError('secret');
    const projects = await readProjects(config);
    for (const p of parts) if (p.project !== undefined) {
      if (!projects.some(x => x.id === p.project)) throw new Error('指定プロジェクトがありません。先にproject addを実行してください');
      assertNotMerged(projects, p.project);
    }
    const saved: { input_id: string; project_id?: string; start: number; end: number }[] = [];
    for (const [index, p] of parts.entries()) {
      const input = await writePartLocked(config, vault, chain, p, `memo-split:${hash(`${r.source}\n${r.sourceEventId}`).slice(0, 32)}:${index + 1}`);
      saved.push({ input_id: input.id, ...(p.project !== undefined ? { project_id: p.project } : {}), start: p.start, end: p.end });
    }
    return write({ ...head, action: 'split', text_input_id: chain.latest.id, text_hash: r.textHash, parts: saved });
  });
}

/**
 * 分けたメモを1つ書く。発生日時・出来事の日付・出典・作業ツールは元のメモのものを引き継ぐ。前のメモ・項目への結び付きは元のメモに残す。
 * 受付IDは依頼と順番で決まるので、途中で止まった依頼の再送では、書いてある分を使う。
 */
async function writePartLocked(config: HubConfig, vault: Vault, chain: CorrectionChain, part: MemoSplitPart, eventId: string): Promise<Input> {
  const { root, latest } = chain, text = latest.text.slice(part.start, part.end), marker = eventMarker(root.source, eventId);
  const found = (await readInputs(config)).find(i => i.source === root.source && i.source_event_id === eventId);
  if (found) {
    if (found.text !== text || found.split_from?.input_id !== root.id || found.split_from.start !== part.start || found.project !== part.project) throw new Error('同じ受付IDで別の分け方が記録されています');
    if (await vault.read(marker) === undefined) await vault.create(marker, `${found.id}\n`);
    return found;
  }
  const meta = inputSchema.omit({ text: true, path: true }).parse({
    schema_version: 1, id: `IN-${partUlid()}`, kind: 'memo', source: root.source, source_event_id: eventId, occurred_at: root.occurred_at, received_at: new Date().toISOString(), origin: root.origin,
    ...(part.project !== undefined ? { project: part.project } : {}), ...(root.tool !== undefined ? { tool: root.tool } : {}),
    ...(root.happened_on !== undefined ? { happened_on: root.happened_on, recorded_at: root.recorded_at } : {}),
    split_from: splitFromSchema.parse({ input_id: root.id, text_input_id: latest.id, start: part.start, end: part.end }),
  });
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(meta.occurred_at)), path = `00_inbox/${date}_${meta.id}.md`;
  if (!await vault.create(path, markdown(meta, text))) throw new Error('入力IDが競合しました。再送してください');
  if (!await vault.create(marker, `${meta.id}\n`)) throw new Error('イベント記録が競合しました。再送してください');
  return { ...meta, text, path } as Input;
}

/** 分けた・やめた後に、アイデアのファイルと、元のメモ・分けたメモが載るNOW・プロジェクト未定の一覧を作り直す。 */
async function reflectLocked(config: HubConfig, vault: Vault, record: MemoSplitRecord, chains: CorrectionChain[]): Promise<void> {
  if (record.action === 'keep') return;
  const { records } = await readMemoSplits(vault), split = record.action === 'split' ? record : records.find((x): x is MemoSplit => x.action === 'split' && x.id === record.split_id);
  const ids = new Set([record.input_id, ...(split?.parts.map(p => p.input_id) ?? [])]), receipts = await readReceipts(config), inputs = await readInputs(config), projects = await readProjects(config);
  const state = memoSplitState(records);
  for (const unit of effectiveFromChains(await readCorrectionChains(config), receipts)) if (ids.has(unit.chain.root.id)) await rewriteIdeaLocked(config, vault, unit, state);
  const original = chains.find(c => c.root.id === record.input_id)!.root, targets = new Set([original.project, ...(split?.parts.map(p => p.project_id) ?? [])]);
  for (const unit of await readEffectiveInputs(config)) if (ids.has(unit.chain.root.id) && unit.receipt) for (const id of associatedProjects(unit.chain.root, unit.receipt, config)) targets.add(id);
  for (const p of projects) {
    const raw = await vault.read(`10_projects/${p.id}/NOW.md`);
    if (raw) try { const { meta } = parseMarkdown(raw); if (Array.isArray(meta.input_ids) && meta.input_ids.some(i => ids.has(String(i)))) targets.add(p.id); } catch { /* 手で壊したNOWは、作り直しのときに競合として退避する。 */ }
    if (p.merged_into !== undefined && targets.has(p.id)) targets.add(p.merged_into);
  }
  for (const id of await projectsWaitingOn(vault, projects.map(p => p.id), ids)) targets.add(id);
  for (const p of projects) if (targets.has(p.id)) await rebuildNowLocked(vault, config, p.id, inputs, receipts);
  const { rebuildUnassignedLocked } = await import('./unassigned-actions.js');
  await rebuildUnassignedLocked(config, vault);
}

/** 「複数の話が混ざっているかもしれません」の一覧のパスと上限。 */
export const mixedMemosPath = '90_system/mixed-memos.json';
export const MIXED_MEMOS_MAX = 50;
const MIXED_TEXT_CHARS = 120;
export const mixedMemoSchema = z.object({
  /** 元のメモと、いまの本文の入力（訂正があれば最新の訂正）。 */ input_id: inputIdSchema, text_input_id: inputIdSchema, occurred_at: z.string(), path: z.string(),
  /** 本文の始め（秘密情報らしい文字列は伏せる）。 */ text: z.string(),
  /** 結び付いたプロジェクト（2つ以上）。 */ projects: z.array(projectIdSchema).min(2),
}).strict();
export const mixedMemosSchema = z.object({ schema_version: z.literal(1), total: z.number().int().nonnegative(), memos: z.array(mixedMemoSchema).max(MIXED_MEMOS_MAX) }).strict();
export type MixedMemos = z.infer<typeof mixedMemosSchema>;
/**
 * 2つ以上のプロジェクトに結び付いたメモ（モデルは使わない。NOWに載せるのと同じ、確信度が基準以上の関連で判断する）。
 * まとまりが1つしかないメモ・訂正の整理待ち・資料・分けてできたメモ・「このままでいい」と答えたものは出さない。新しい順。
 */
export function buildMixedMemos(config: HubConfig, units: readonly EffectiveInput[], state: MemoSplitState, marks: ReadonlyMap<string, ReferenceMark>): MixedMemos {
  const settings = secretSettings(config);
  const memos = units.flatMap(u => {
    const { chain, receipt } = u, { root, latest } = chain;
    if (root.kind !== 'memo' || !receipt?.result || u.pendingCorrection || root.split_from !== undefined || root.attachment !== undefined || root.meta?.capture_mode === INSIGHT_ANSWER_MODE) return [];
    if (state.kept.has(root.id) || onReferenceShelf(receipt.result.category, marks.get(root.id))) return [];
    const projects = associatedProjects(root, receipt, config);
    if (projects.length < 2 || memoBlocks(latest.text).length < 2) return [];
    return [{ input_id: root.id, text_input_id: latest.id, occurred_at: root.occurred_at, path: root.path, text: clipText(redactText(latest.text, settings).text.replace(/\s+/g, ' ').trim(), MIXED_TEXT_CHARS, t => t), projects }];
  }).sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at) || b.input_id.localeCompare(a.input_id));
  return { schema_version: 1, total: memos.length, memos: memos.slice(0, MIXED_MEMOS_MAX) };
}
export async function readMixedMemos(config: HubConfig, vault: Vault, effective?: EffectiveInput[]): Promise<MixedMemos> {
  return buildMixedMemos(config, effective ?? await readEffectiveInputs(config), await readMemoSplitState(vault), effectiveReferenceMarks((await readReferenceMarks(vault)).records));
}
/** Writerロックを持つ呼び出し元から使う。アプリが読む派生物として書く（内容が変わったときだけ）。 */
export async function rebuildMixedMemosLocked(config: HubConfig, vault: Vault, effective?: EffectiveInput[]): Promise<MixedMemos> {
  const list = await readMixedMemos(config, vault, effective), raw = JSON.stringify(list, null, 2) + '\n';
  if (await vault.read(mixedMemosPath) !== raw) await vault.write(mixedMemosPath, raw);
  return list;
}

const splitMarkLabels = { resolution: '完了・却下', schedule: '期日・見直す日', effort: '手間の目安', contexts: '場所・道具の札', references: '添えた資料', waiting: '連絡待ち', agenda: '次に話すこと', promise: '頼まれたこと', delegation: 'AIに任せる', question: 'AIからの質問', options: '選択肢', milestone: '節目', someday: 'いつかやる', steps: '手順', after: '先に済ませること', progress: '取りかかり中', notes: '項目についてのメモ' } as const;
export interface SplitMarkNotice { project_id: string; section: 'next' | 'open'; text: string; marks: string[] }
/**
 * 元のメモの項目に付いている印のうち、分けたメモに引き継げそうにないもの（項目の文が、分ける範囲のどこにも出てこない）。
 * 引き継ぐのは、分けたメモの整理で同じ文の項目ができたときだけなので、ここで挙がらなくても引き継がれないことがある。
 */
export async function splitMarkNotices(config: HubConfig, vault: Vault, inputId: string, texts: readonly string[]): Promise<SplitMarkNotice[]> {
  const compact = (text: string) => text.normalize('NFKC').replace(/\s+/g, '').toLowerCase(), bodies = texts.map(compact), found: SplitMarkNotice[] = [];
  for (const scope of [UNASSIGNED_SCOPE, ...(await readProjects(config)).map(p => p.id)]) {
    let items: NowItem[] = [];
    try { items = (await readNowItems(vault, scope))?.items ?? []; } catch { continue; /* 読めない一覧はHOMEとdoctorで示す。 */ }
    for (const item of items) {
      if (item.input_id !== inputId || bodies.some(b => b.includes(compact(item.text)))) continue;
      const marks = (Object.keys(splitMarkLabels) as (keyof typeof splitMarkLabels)[]).filter(k => item[k] !== undefined && item[k] !== null).map(k => splitMarkLabels[k]);
      if (marks.length) found.push({ project_id: scope, section: item.section, text: item.text, marks });
    }
  }
  return found;
}
