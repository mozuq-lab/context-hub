import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault, parseMarkdown } from './storage.js';
import { AnswerUndoError, answerIdSchema, answerUndoKind, answerUndoPath, answerUndoSchema, readAnswerUndos, undoEvent, undoneBy, type AnswerUndo, type AnswerUndoKind, type RestoredCandidate } from './answer-undos.js';
import { actionSource } from './actions.js';
import { readInputs } from './capture.js';
import { readCorrectionChains } from './corrections.js';
import { decisionCheckOutcomeLabels, decisionCheckPath, decisionCheckRecordSchema, readDecisionChecks, type DecisionCheckRecord } from './item-decision-checks.js';
import { activeResolutions, readItemResolutions, readNowItems, type NowItem } from './item-resolutions.js';
import { effectiveItemRecords, effectiveSchedules, itemRecordScope, readItemOccurrences, readItemSchedules, repeatOf, sameRepeat, schedulePath, type ItemSchedule } from './item-schedules.js';
import { occurrenceEvent, readItemSteps, stepsCleared, stepsPath, type ItemStepsRecord } from './item-steps.js';
import { readWaitReplyDismissals, rebuildWaitRepliesLocked } from './item-wait-replies.js';
import { knowledgeCandidateSchema, readKnowledgeCandidate, readKnowledgeDecision } from './knowledge-candidates.js';
import { readProjectDecision, restoredProposal } from './project-proposals.js';
import { mergeTargets, readProjects } from './projects.js';
import { readHintDismissals } from './resolution-hints.js';
import { generatedMarkdown, readReceipts, rebuildNowsForInputLocked } from './views.js';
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
    const { records: undos, problems } = await readAnswerUndos(vault);
    if (problems.includes(answerUndoPath(r.answerId))) throw new AnswerUndoError('unreadable');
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
    // 見送った後に統合した・統合を取り消した置き場にも反映するよう、根拠のメモが載るプロジェクトも作り直す。
    const projects = await readProjects(config), target = mergeTargets(projects).get(undo.project_id!) ?? undo.project_id!, dismissal = (await readHintDismissals(vault, { raw: true })).find(d => d.id === undo.answer_id);
    await rebuildNowsForInputLocked(vault, config, projects.map(p => p.id), dismissal ? [dismissal.input_id] : [], target, await readInputs(config), await readReceipts(config));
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
  const { meta, text } = parseMarkdown(decision.snapshot), inputIds = knowledgeCandidateSchema.parse(meta).input_ids;
  // 話ごとに分けている元のメモの候補も出し直す（分けている間は一覧に出さず、分けるのをやめたら並ぶ。candidate-review.ts）。
  // 根拠の原文・訂正・整理記録が未同期なら、同期が進めば戻せるので、断らずに再試行する。新しい訂正があるときは、下でもう選べない候補として断る。
  if (inputIds.length) {
    const chain = (await readCorrectionChains(config)).find(c => c.root.id === inputIds[0]), known = chain ? [chain.root, ...chain.revisions].map(i => i.id) : [];
    if (inputIds.some(id => !known.includes(id)) || known.length === inputIds.length && await vault.read(`90_system/receipts/${known.at(-1)}.json`) === undefined) throw new Error('候補の根拠の原文か整理記録が見つかりません。同期後に受け付け直します');
  }
  const to = `CAN-${ulid()}`, content = generatedMarkdown({ ...meta, id: to }, text), { status } = await readKnowledgeCandidate(config, to, content);
  if (status !== 'pending') throw new AnswerUndoError('stale');
  return { candidates: [{ from, to }], writes: [{ path: `90_system/candidates/${to}.md`, content }] };
}

/** プロジェクト案の却下。まとめて却下した案も、今も選べるものは一緒に出し直す。 */
async function undoProjectReject({ config, vault, answerId }: PlanInput): Promise<Plan> {
  const lead = `PCAN-${answerId.slice(5)}`, decision = await readProjectDecision(vault, lead);
  if (!decision) throw new AnswerUndoError('missing');
  if (decision.action !== 'reject') throw new AnswerUndoError('adopted');
  const loaded = { chains: await readCorrectionChains(config), projects: await readProjects(config) };
  const candidates: RestoredCandidate[] = [], writes: AnswerUndo['writes'] = [];
  for (const from of [lead, ...(decision.covers ?? []).map(c => c.candidate_id)]) {
    const restored = restoredProposal(from, from === lead ? decision.candidate_snapshot : await vault.read(`90_system/project-candidates/${from}.md`), loaded);
    if (!restored) continue;
    candidates.push({ from, to: restored.id });
    writes.push(...restored.writes);
  }
  if (!candidates.length) throw new AnswerUndoError('stale');
  return { candidates, writes };
}

type Former = Parameters<typeof effectiveSchedules>[2][number];
type ItemRecord = { id: string; project_id: string; source_event_id?: string | undefined };
/** 記録と、行動にした・別の置き場へ移したときに写した記録（take-over:）。 */
function withCopies<T extends ItemRecord>(records: readonly T[], id: string): T[] {
  const found = records.filter(r => r.id === id), ids = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of records) if (!ids.has(r.id) && r.source_event_id?.startsWith('take-over:') && ids.has(r.source_event_id.slice(r.source_event_id.lastIndexOf(':') + 1))) { ids.add(r.id); found.push(r); grew = true; }
  }
  return found;
}

/**
 * 定例の今回の完了・見送り。期日を片付ける前に戻す。その後に日付が動いていれば、本人の新しい指定を保つために断る。
 * 後の回を取り消していれば、その回と取り消しで足した記録はないものとして、この回が進めた期日が今も効いているかを見る。
 */
async function undoOccurrence({ config, vault, undos, answerId, source, created_at }: PlanInput): Promise<Plan> {
  const occurrences = (await readItemOccurrences(vault, { undone: true })).records, occurrence = occurrences.find(o => o.id === answerId);
  if (!occurrence) throw new AnswerUndoError('missing');
  const undone = occurrences.filter(o => undos.has(o.id)), dropped = new Set([...undone.map(o => o.schedule_id), ...undone.map(o => occurrenceEvent(o.id))]);
  const kept = <T extends ItemRecord>(records: T[]): T[] => records.filter(r => !dropped.has(r.id) && !dropped.has(r.source_event_id ?? '') && !undos.has(undoneBy(r) ?? ''));
  const schedules = (await readItemSchedules(vault)).records, advanced = withCopies(schedules, occurrence.schedule_id), ids = new Set(advanced.map(s => s.id));
  // 回の記録だけが届いていて、次の回の日付の記録が未同期なら、断らずに再試行する。
  if (!advanced.length) throw new Error('次の回の日付の記録が見つかりません。同期後に受け付け直します');
  // すぐ後の回を取り消して書いた記録も、この回が進めた期日を指す（2回片付けてから行動にした・移した項目には、この回の記録の写しがない）。
  const next = undone.filter(o => o.id > occurrence.id && o.due === occurrence.next_due && o.project_id === occurrence.project_id && o.item_key === occurrence.item_key).map(o => undoEvent(o.id));
  const returned = schedules.filter(s => next.includes(s.source_event_id ?? '')).flatMap(s => withCopies(schedules, s.id)), returnedIds = new Set(returned.map(s => s.id));
  // 取り消した後の回より前に、本人が期日を変えずに繰り返し・重み・見直す日だけを変えていれば、取り消しで戻した記録にその値が残っている。この回が付けた値と違えば、本人の新しい指定として断る。
  const unchanged = (r: ItemSchedule | undefined) => r !== undefined && returnedIds.has(r.id) && r.due === advanced[0]!.due && r.review_after === advanced[0]!.review_after && r.firmness === advanced[0]!.firmness && sameRepeat(repeatOf(r), repeatOf(advanced[0]!));
  const resolutions = await readItemResolutions(vault), open: NowItem[] = [];
  let found: { scope: string; list: NowItem[]; resolved: ReturnType<typeof activeResolutions>; item: NowItem } | undefined;
  for (const scope of new Set([occurrence.project_id, ...[...advanced, ...returned].map(s => s.project_id)])) {
    const list = (await readNowItems(vault, scope))?.items ?? [], resolved = activeResolutions(resolutions, scope), { byKey } = effectiveSchedules(kept(schedules), scope, list, resolved), now = effectiveSchedules(schedules, scope, list, resolved).byKey;
    const alive = list.filter(i => !i.resolution && !resolved.has(i.key)), item = alive.find(i => ids.has(byKey.get(i.key)?.id ?? '') || unchanged(now.get(i.key)));
    open.push(...alive);
    if (item) { found = { scope, list, resolved, item }; break; }
  }
  if (!found) {
    const same = (i: NowItem) => i.key === occurrence.item_key || (i.section === occurrence.section && (i.text === occurrence.text || (i.action !== undefined && i.input_id === occurrence.input_id)));
    throw new AnswerUndoError(open.some(same) ? 'changed' : 'closed');
  }
  const { scope, list, resolved, item } = found;
  const base = { project_id: scope, item_key: item.key, section: item.section, text: item.text, input_id: item.input_id }, event = { source, source_event_id: undoEvent(answerId), created_at };
  // 片付ける前の記録は、元の置き場の一覧で引く。別の置き場へ移した行動は、移す前の行を一覧に足して引く（同じ文面のほかの項目の記録を拾わないように）。
  const origin = { scope: occurrence.project_id, items: list as Former[], resolved, key: item.key };
  if (scope !== occurrence.project_id) {
    const from = item.action?.from ?? { input_id: occurrence.input_id, text: occurrence.text, key: occurrence.item_key }, input = (await readInputs(config)).find(i => i.id === from.input_id), source = input && actionSource(input);
    origin.key = from.key ?? occurrence.item_key;
    origin.resolved = activeResolutions(resolutions, occurrence.project_id);
    origin.items = [...((await readNowItems(vault, occurrence.project_id))?.items ?? []).filter(i => i.key !== origin.key), { key: origin.key, section: occurrence.section, text: from.text, input_id: from.input_id, resolution: null, ...(input?.kind === 'action' ? { action: source ? { from: source } : {} } : {}) }];
  }
  const before = effectiveSchedules(schedules.filter(s => s.id < occurrence.schedule_id), origin.scope, origin.items, origin.resolved).byKey.get(origin.key), same = before?.due === occurrence.due ? before : undefined;
  const repeat = (same && repeatOf(same)) ?? occurrence.repeat, firmness = same ? same.firmness : occurrence.firmness;
  const schedule: ItemSchedule = { schema_version: 1, id: `SCH-${ulid()}`, ...base, due: occurrence.due, review_after: same?.review_after ?? null, repeat, ...(firmness ? { firmness } : {}), ...event };
  const writes = [{ path: schedulePath(schedule.id), content: json(schedule) }];
  // 回を片付けたときに手順を最初に戻していて、その後に手を付けていなければ、終えていた手順まで戻す。
  const steps = (await readItemSteps(vault)).records, reset = steps.find(s => s.source_event_id === occurrenceEvent(answerId));
  const current = reset && effectiveItemRecords(kept(steps), scope, list, resolved, stepsCleared).byKey.get(item.key);
  if (reset && current && withCopies(steps, reset.id).some(s => s.id === current.id)) {
    const done = effectiveItemRecords(steps.filter(s => s.id < reset.id), origin.scope, origin.items, origin.resolved, stepsCleared).byKey.get(origin.key);
    if (done?.steps && JSON.stringify(done.steps.items) === JSON.stringify(reset.steps?.items)) { const record: ItemStepsRecord = { schema_version: 1, id: `STP-${ulid()}`, ...base, steps: done.steps, ...event }; writes.push({ path: stepsPath(record.id), content: json(record) }); }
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
