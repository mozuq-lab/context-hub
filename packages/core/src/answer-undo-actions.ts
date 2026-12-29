import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault, parseMarkdown } from './storage.js';
import { AnswerUndoError, answerIdSchema, answerUndoKind, answerUndoPath, answerUndoSchema, readAnswerUndos, undoEvent, undoneBy, type AnswerUndo, type AnswerUndoKind, type RestoredCandidate } from './answer-undos.js';
import { readInputs } from './capture.js';
import { readCorrectionChains } from './corrections.js';
import { decisionCheckOutcomeLabels, decisionCheckPath, decisionCheckRecordSchema, readDecisionChecks, type DecisionCheckRecord } from './item-decision-checks.js';
import { activeResolutions, readItemResolutions, readNowItems } from './item-resolutions.js';
import { effectiveItemRecords, effectiveSchedules, itemRecordScope, readItemOccurrences, readItemSchedules, repeatOf, schedulePath, type ItemSchedule } from './item-schedules.js';
import { occurrenceEvent, readItemSteps, stepsCleared, stepsPath, type ItemStepsRecord } from './item-steps.js';
import { readWaitReplyDismissals, rebuildWaitRepliesLocked } from './item-wait-replies.js';
import { knowledgeCandidateSchema, readKnowledgeCandidate, readKnowledgeDecision } from './knowledge-candidates.js';
import { hiddenBySplit, readMemoSplitState } from './memo-splits.js';
import { readProjectDecision, restoredProposal } from './project-proposals.js';
import { mergeTargets, readProjects } from './projects.js';
import { readHintDismissals } from './resolution-hints.js';
import { generatedMarkdown, readReceipts, rebuildNowLocked } from './views.js';
import type { HubConfig } from './types.js';

export interface AnswerUndoRequest { answerId: string; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface AnswerUndoResult {
  answerId: string; kind: AnswerUndoKind; deduped: boolean;
  /** 項目の答えなら、その置き場と項目キー。 */ projectId?: string; itemKey?: string; /** 定例の回なら、戻した期日。 */ due?: string;
  /** 候補の却下なら、出し直した候補。 */ candidates?: RestoredCandidate[];
}
const requestSchema = z.object({ answerId: answerIdSchema, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional() }).strict();
type Plan = Pick<AnswerUndo, 'writes'> & Partial<Pick<AnswerUndo, 'project_id' | 'item_key' | 'candidates'>>;
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

/**
 * 反映されたあとの答えを取り消す。答えの記録は残し、取り消した記録を足す（answer-undos.ts）。
 * 既に取り消した答えは、もう一度取り消しても害がないため受け付ける。取り消しの記録を先に書き、途中で停止した場合は再送で続きを書く。
 */
export async function undoAnswer(config: HubConfig, request: AnswerUndoRequest): Promise<AnswerUndoResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const undos = (await readAnswerUndos(vault)).records;
    if (r.sourceEventId && [...undos.values()].some(u => u.source === r.source && u.source_event_id === r.sourceEventId && u.answer_id !== r.answerId)) throw new AnswerUndoError('event-conflict');
    let undo = undos.get(r.answerId);
    const deduped = undo !== undefined;
    if (!undo) {
      const kind = answerUndoKind(r.answerId), created_at = new Date().toISOString();
      const plan = await plans[kind]({ config, vault, undos, answerId: r.answerId, source: r.source, created_at });
      undo = answerUndoSchema.parse({ schema_version: 1, answer_id: r.answerId, kind, ...plan, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at });
      if (!await vault.create(answerUndoPath(r.answerId), json(undo))) throw new Error('答えを取り消した記録が競合しました');
    }
    for (const w of undo.writes) await vault.create(w.path, w.content);
    await rebuildAfterUndo(config, vault, undo, r.now ?? new Date());
    const schedule = undo.kind === 'occurrence' ? undo.writes.find(w => w.path.startsWith('90_system/item-schedules/')) : undefined;
    return {
      answerId: undo.answer_id, kind: undo.kind, deduped, ...(undo.project_id !== undefined ? { projectId: undo.project_id } : {}), ...(undo.item_key !== undefined ? { itemKey: undo.item_key } : {}),
      ...(schedule ? { due: (JSON.parse(schedule.content) as ItemSchedule).due! } : {}), ...(undo.candidates ? { candidates: undo.candidates } : {}),
    };
  });
}

/** 取り消しで変わる一覧を作り直す（Writerロック内）。候補の一覧はHOMEと一緒に作るため、ここでは作らない。 */
async function rebuildAfterUndo(config: HubConfig, vault: Vault, undo: AnswerUndo, now: Date): Promise<void> {
  if (undo.kind === 'occurrence') await (await itemRecordScope(config, vault, undo.project_id!)).rebuild(undo.created_at);
  // 一覧の作り直しは記録の後の手間で、失敗しても記録は残る（次のHOMEの作成で作り直す）。
  if (undo.kind === 'wait-reply') try { await rebuildWaitRepliesLocked(config, vault, now); } catch { /* 上のとおり。 */ }
  if (undo.kind === 'hint') {
    const projects = await readProjects(config), target = mergeTargets(projects).get(undo.project_id!) ?? undo.project_id!;
    if (projects.some(p => p.id === target)) await rebuildNowLocked(vault, config, target, await readInputs(config), await readReceipts(config));
  }
}

interface PlanInput { config: HubConfig; vault: Vault; undos: ReadonlyMap<string, AnswerUndo>; answerId: string; source: string; created_at: string }
const plans: Record<AnswerUndoKind, (input: PlanInput) => Promise<Plan>> = {
  policy: undoPolicyReject,
  project: undoProjectReject,
  async hint({ vault, answerId }) { return dismissalPlan((await readHintDismissals(vault, { raw: true })).find(d => d.id === answerId)); },
  async 'wait-reply'({ vault, answerId }) { return dismissalPlan((await readWaitReplyDismissals(vault, { raw: true })).records.find(d => d.id === answerId)); },
  occurrence: undoOccurrence,
  'decision-check': undoDecisionCheck,
};
function dismissalPlan(record: { project_id: string; item_key: string } | undefined): Plan {
  if (!record) throw new AnswerUndoError('missing');
  return { project_id: record.project_id, item_key: record.item_key, writes: [] };
}

/** 方針の候補の却下。却下したときの中身で出し直す。 */
async function undoPolicyReject({ config, vault, answerId }: PlanInput): Promise<Plan> {
  const from = `CAN-${answerId.slice(4)}`, decision = await readKnowledgeDecision(vault, from);
  if (!decision) throw new AnswerUndoError('missing');
  if (decision.action !== 'reject') throw new AnswerUndoError('adopted');
  const { meta, text } = parseMarkdown(decision.snapshot), root = knowledgeCandidateSchema.parse(meta).input_ids[0];
  // 話ごとに分けた元のメモの候補は、分けたメモの方から出る。
  const chain = root === undefined ? undefined : (await readCorrectionChains(config)).find(c => c.root.id === root);
  if (chain && hiddenBySplit(await readMemoSplitState(vault), chain.root)) throw new AnswerUndoError('stale');
  const to = `CAN-${ulid()}`, content = generatedMarkdown({ ...meta, id: to }, text);
  if ((await readKnowledgeCandidate(config, to, content)).status !== 'pending') throw new AnswerUndoError('stale');
  return { candidates: [{ from, to }], writes: [{ path: `90_system/candidates/${to}.md`, content }] };
}

/** プロジェクト案の却下。まとめて却下した案も、今も選べるものは一緒に出し直す。 */
async function undoProjectReject({ config, vault, answerId }: PlanInput): Promise<Plan> {
  const lead = `PCAN-${answerId.slice(5)}`, decision = await readProjectDecision(vault, lead);
  if (!decision) throw new AnswerUndoError('missing');
  if (decision.action !== 'reject') throw new AnswerUndoError('adopted');
  const loaded = { chains: await readCorrectionChains(config), projects: await readProjects(config), splits: await readMemoSplitState(vault) };
  const candidates: RestoredCandidate[] = [], writes: AnswerUndo['writes'] = [];
  for (const from of [lead, ...(decision.covers ?? []).map(c => c.candidate_id)]) {
    const raw = from === lead ? decision.candidate_snapshot : await vault.read(`90_system/project-candidates/${from}.md`);
    const restored = raw === undefined ? undefined : restoredProposal(from, raw, loaded);
    if (!restored) continue;
    candidates.push({ from, to: restored.id });
    writes.push(...restored.writes);
  }
  if (!candidates.length) throw new AnswerUndoError('stale');
  return { candidates, writes };
}

/** 定例の今回の完了・見送り。期日を片付ける前に戻す。その後に日付が動いていれば、本人の新しい指定を保つために断る。 */
async function undoOccurrence({ vault, undos, answerId, source, created_at }: PlanInput): Promise<Plan> {
  const occurrence = (await readItemOccurrences(vault, { undone: true })).records.find(o => o.id === answerId);
  if (!occurrence) throw new AnswerUndoError('missing');
  const scope = occurrence.project_id, list = (await readNowItems(vault, scope))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), scope);
  const schedules = (await readItemSchedules(vault)).records, { byKey } = effectiveSchedules(schedules, scope, list, resolved);
  // 後の回を取り消して書いた記録は、その回の前の期日（この回が進めた期日）に戻っているので、続けて取り消せる。
  const advanced = (s: ItemSchedule): boolean => {
    if (s.id === occurrence.schedule_id) return true;
    const undone = undoneBy(s);
    return undone !== undefined && undos.has(undone) && s.due === occurrence.next_due && s.input_id === occurrence.input_id && s.section === occurrence.section && s.id > occurrence.schedule_id;
  };
  const item = list.find(i => !resolved.has(i.key) && byKey.has(i.key) && advanced(byKey.get(i.key)!));
  if (!item) throw new AnswerUndoError(list.some(i => i.key === occurrence.item_key && !resolved.has(i.key)) ? 'changed' : 'closed');
  const base = { project_id: scope, item_key: item.key, section: item.section, text: item.text, input_id: item.input_id }, event = { source, source_event_id: undoEvent(answerId), created_at };
  const before = effectiveSchedules(schedules.filter(s => s.id < occurrence.schedule_id), scope, list, resolved).byKey.get(item.key), same = before?.due === occurrence.due ? before : undefined;
  const repeat = (same && repeatOf(same)) ?? occurrence.repeat, firmness = same ? same.firmness : occurrence.firmness;
  const schedule: ItemSchedule = { schema_version: 1, id: `SCH-${ulid()}`, ...base, due: occurrence.due, review_after: same?.review_after ?? null, repeat, ...(firmness ? { firmness } : {}), ...event };
  const writes = [{ path: schedulePath(schedule.id), content: json(schedule) }];
  // 回を片付けたときに手順を最初に戻していて、その後に手を付けていなければ、終えていた手順まで戻す。
  const steps = (await readItemSteps(vault)).records, reset = steps.find(s => s.source_event_id === occurrenceEvent(answerId));
  const effective = (records: ItemStepsRecord[]) => effectiveItemRecords(records, scope, list, resolved, stepsCleared).byKey.get(item.key);
  if (reset && effective(steps)?.id === reset.id) {
    const done = effective(steps.filter(s => s.id < reset.id));
    if (done?.steps) { const record: ItemStepsRecord = { schema_version: 1, id: `STP-${ulid()}`, ...base, steps: done.steps, ...event }; writes.push({ path: stepsPath(record.id), content: json(record) }); }
  }
  return { project_id: scope, item_key: item.key, writes };
}

/** 答え合わせの答え。答える前の答え合わせの日に戻す。答えていない記録（答え合わせの日を付けた記録）は取り消せない。 */
async function undoDecisionCheck({ vault, undos, answerId, source, created_at }: PlanInput): Promise<Plan> {
  const records = (await readDecisionChecks(vault, { raw: true })).records, answer = records.find(c => c.id === answerId);
  if (!answer || answer.outcome === null) throw new AnswerUndoError('missing');
  // 取り消した答えと、取り消しで足した記録を除いて、最後の答えだけを取り消せる。
  const kept = records.filter(c => c.resolution === answer.resolution && !undos.has(c.id) && undoneBy(c) === undefined);
  if (kept.at(-1)?.id !== answerId) throw new AnswerUndoError('changed');
  const settled = (await readDecisionChecks(vault)).records.find(c => c.id === answerId) ?? answer;
  const { note: _note, source_event_id: _event, ...base } = answer;
  const record: DecisionCheckRecord = decisionCheckRecordSchema.parse({ ...base, id: `DCK-${ulid()}`, check_on: kept.at(-2)?.check_on ?? answer.check_on, outcome: null, source, source_event_id: undoEvent(answerId), created_at });
  return { project_id: settled.project_id, item_key: settled.item_key, writes: [{ path: decisionCheckPath(record.id), content: json(record) }] };
}

/** 取り消せる答え（CLIの一覧用。新しい順）。その後の変更で取り消せないものも含む（取り消すときに確かめる）。 */
export async function undoableAnswers(config: HubConfig, limit: number): Promise<{ id: string; kind: AnswerUndoKind; at: string; text: string }[]> {
  const vault = new Vault(config), undos = (await readAnswerUndos(vault)).records, found: { id: string; kind: AnswerUndoKind; at: string; text: string }[] = [];
  const add = (id: string, at: string, text: string) => { if (!undos.has(id)) found.push({ id, kind: answerUndoKind(id), at, text }); };
  const { readReviewCandidates } = await import('./candidate-review.js');
  for (const c of await readReviewCandidates(config)) {
    if (c.status !== 'rejected' || !c.decisionId || c.coveredBy) continue;
    const decision = c.kind === 'project' ? await readProjectDecision(vault, c.id) : await readKnowledgeDecision(vault, c.id);
    if (decision) add(c.decisionId, decision.decided_at, c.kind === 'project' ? `プロジェクト案「${c.title}」を作らない` : `方針の候補「${c.claim}」を外した`);
  }
  const texts = new Map<string, string>();
  for (const p of ['_unassigned', ...(await readProjects(config)).map(p => p.id)]) for (const i of (await readNowItems(vault, p).catch(() => undefined))?.items ?? []) texts.set(i.key, i.text);
  for (const d of await readHintDismissals(vault)) add(d.id, d.created_at, `「片付いたかも」を見送り: ${texts.get(d.item_key) ?? '（今の一覧にない項目）'}`);
  for (const d of (await readWaitReplyDismissals(vault)).records) add(d.id, d.created_at, `「返事が来たかも」を見送り: ${texts.get(d.item_key) ?? '（今の一覧にない項目）'}`);
  for (const o of (await readItemOccurrences(vault)).records) add(o.id, o.created_at, `定例の${o.due}の回を${o.action === 'done' ? '完了' : '見送り'}: ${o.text}`);
  for (const c of (await readDecisionChecks(vault)).records) if (c.outcome !== null) add(c.id, c.created_at, `答え合わせ「${decisionCheckOutcomeLabels[c.outcome]}」: ${c.text}`);
  return found.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id)).slice(0, limit);
}
