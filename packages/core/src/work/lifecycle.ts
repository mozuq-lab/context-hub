import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { nextOccurrenceDue, scheduleDateSchema } from '../item-schedules.js';
import {
  candidateId, decisionId, inputId, itemId, legacyResolutionId, line, newDecisionId, newItemId, newSeriesId, project, revision, sourceRef,
  WorkError, type WorkDecision, type WorkItem, type WorkResult, type WorkSeries, type WorkState,
} from './model.js';

const itemTarget = { item_id: itemId, expected_revision: revision };
const questionTarget = { ...itemTarget, expected_series_revision: revision.optional() };
const decisionTarget = { decision_id: decisionId, expected_series_revision: revision };
const conclusion = {
  conclusion: line, reason: line.optional(), alternatives: z.array(line).optional(), review_on: scheduleDateSchema.optional(),
};
export const lifecycleCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('complete'), ...itemTarget, due: scheduleDateSchema.optional() }).strict(),
  z.object({ action: z.literal('reopen'), ...questionTarget }).strict(),
  z.object({ action: z.literal('hold'), ...questionTarget, review_on: scheduleDateSchema.optional() }).strict(),
  z.object({ action: z.literal('resume'), ...questionTarget }).strict(),
  z.object({ action: z.literal('close'), ...questionTarget }).strict(),
  z.object({ action: z.literal('decide'), ...questionTarget, ...conclusion }).strict(),
  z.object({ action: z.literal('record_decision'), project_id: project, source_ref: sourceRef.optional(),
    legacy_resolution_id: legacyResolutionId.optional(), ...conclusion }).strict(),
  z.object({ action: z.literal('reconsider'), ...decisionTarget, text: line.optional() }).strict(),
  z.object({ action: z.literal('withdraw'), ...decisionTarget, expected_item_revision: revision.optional() }).strict(),
  z.object({ action: z.literal('undo_accept'), candidate_id: candidateId, revision_id: inputId,
    expected_revision: revision, expected_item_revision: revision }).strict(),
]);
type Command = z.infer<typeof lifecycleCommand>;
type DecisionCommand = Extract<Command, { action: 'record_decision' | 'decide' }>;

function itemFor(state: WorkState, id: string): WorkItem {
  const item = state.items.find(i => i.item_id === id);
  if (!item) throw new WorkError('missing');
  if (item.legacy) throw new WorkError('state');
  return item;
}

function result(item?: WorkItem, series?: WorkSeries, deduped = false): WorkResult {
  return {
    ...(item && { item_id: item.item_id, revision: item.revision }),
    ...(series && { series_id: series.series_id, series_revision: series.revision }), deduped,
  };
}

function removePick(state: WorkState, item: WorkItem, due?: string): void {
  state.picks = state.picks.filter(p => p.item_id !== item.item_id || (due !== undefined && p.due !== undefined && p.due !== due));
}

function complete(state: WorkState, item: WorkItem, due: string | undefined, day: string): WorkResult {
  if (item.kind !== 'task' || item.state !== 'open') throw new WorkError('state');
  if (due !== undefined && due !== item.due) throw new WorkError('conflict');
  if (item.repeat) {
    // 端末が見ていた回だけを完了し、次の回の選択や定例自体は残す。
    if (!due) throw new WorkError('conflict');
    const next = nextOccurrenceDue(due, item.repeat, day);
    if (!scheduleDateSchema.safeParse(next).success) throw new WorkError('invalid');
    (item.completed_dates ??= []).push(due);
    item.due = next;
  } else item.state = 'completed';
  removePick(state, item, item.repeat ? due : undefined);
  item.revision++;
  return result(item);
}

/** 再検討は保留中でも開いたまま。終了した問いが同じ系列に複数あってもよい。 */
function currentQuestion(state: WorkState, series: WorkSeries): WorkItem | undefined {
  return state.items.find(i => i.series_id === series.series_id && (i.state === 'open' || i.state === 'held'));
}

function checkBase(state: WorkState, item: WorkItem, expected?: number): WorkSeries | undefined {
  if (!item.series_id) {
    if (expected !== undefined || item.base_decision_id) throw new WorkError('conflict');
    return;
  }
  const series = state.series.find(s => s.series_id === item.series_id);
  if (!series || series.revision !== expected || series.head_id !== item.base_decision_id) throw new WorkError('conflict');
  const current = currentQuestion(state, series);
  if (current && current !== item) throw new WorkError('conflict');
  return series;
}

/** 結論を登録するまでは旧版を有効に保つ。問いと決定と系列の変更は一緒に記録する。 */
function decide(state: WorkState, command: DecisionCommand, item?: WorkItem, series?: WorkSeries): WorkResult {
  const previous = series && state.decisions.find(d => d.decision_id === series?.head_id && d.series_id === series?.series_id);
  if (series && previous?.state !== 'active') throw new WorkError('conflict');
  const entry: WorkDecision = {
    decision_id: newDecisionId(), series_id: series?.series_id ?? newSeriesId(), state: 'active',
    ...(previous && { previous_id: previous.decision_id }),
    ...(command.action === 'record_decision'
      ? { project_id: command.project_id, sources: command.source_ref ? [command.source_ref] : [],
        ...(command.legacy_resolution_id && { legacy_resolution_id: command.legacy_resolution_id }) }
      : { item_id: item!.item_id, project_id: item!.project_id, sources: [...item!.sources] }),
    conclusion: command.conclusion, ...(command.reason && { reason: command.reason }),
    ...(command.alternatives && { alternatives: command.alternatives }), ...(command.review_on && { review_on: command.review_on }),
  };
  if (previous) previous.state = 'superseded';
  if (series) {
    series.head_id = entry.decision_id;
    series.revision++;
  } else {
    series = { series_id: entry.series_id, revision: 1, head_id: entry.decision_id };
    state.series.push(series);
  }
  if (item) {
    item.state = 'decided';
    delete item.review_on;
    item.revision++;
    removePick(state, item);
  }
  state.decisions.push(entry);
  return { ...result(item, series), decision_id: entry.decision_id };
}

/** 別の端末から同じ結論が届いたら、確定済みの同じ版だけを返す。理由の違いも競合とする。 */
function sameDecision(state: WorkState, item: WorkItem, command: Extract<Command, { action: 'decide' }>): WorkResult {
  const entry = state.decisions.find(d => d.item_id === item.item_id && d.state === 'active');
  const series = state.series.find(s => s.head_id === entry?.decision_id);
  if (!entry || !series || item.revision !== command.expected_revision + 1 ||
      (item.base_decision_id ? command.expected_series_revision !== series.revision - 1 : command.expected_series_revision !== undefined) ||
      entry.conclusion !== command.conclusion || entry.reason !== command.reason || entry.review_on !== command.review_on ||
      !isDeepStrictEqual(entry.alternatives, command.alternatives)) throw new WorkError('conflict');
  return { ...result(item, series, true), decision_id: entry.decision_id };
}

function changeDecision(state: WorkState, command: Extract<Command, { action: 'reconsider' | 'withdraw' }>): WorkResult {
  const entry = state.decisions.find(d => d.decision_id === command.decision_id);
  if (!entry) throw new WorkError('missing');
  const series = state.series.find(s => s.series_id === entry.series_id);
  if (!series || series.head_id !== entry.decision_id || entry.state !== 'active') throw new WorkError('conflict');
  const current = currentQuestion(state, series);
  if (command.action === 'reconsider' && current) {
    // 同じ版の二重押しは、最初に開いた問いを返す。別の文面で上書きはしない。
    if (current.base_decision_id !== entry.decision_id ||
        (command.expected_series_revision !== series.revision && command.expected_series_revision !== series.revision - 1) ||
        (command.text !== undefined && command.text !== current.text)) throw new WorkError('conflict');
    return { ...result(current, series, true), decision_id: entry.decision_id };
  }
  if (command.expected_series_revision !== series.revision) throw new WorkError('conflict');
  if (command.action === 'withdraw') {
    if (current?.revision !== command.expected_item_revision) throw new WorkError('conflict');
    if (current) {
      // 開いていた問いを独立させる。次の結論は新しい系列にする。
      delete current.series_id;
      delete current.base_decision_id;
      current.revision++;
    }
    entry.state = 'withdrawn';
    series.head_id = null;
    series.revision++;
    return { ...result(current, series), decision_id: entry.decision_id };
  }
  const prior = state.items.find(i => i.item_id === entry.item_id);
  const item: WorkItem = {
    item_id: newItemId(), revision: 1, kind: 'question', state: 'open', project_id: entry.project_id,
    // 問いの一覧はAI向けにも使うため、非公開の結論を問いの名前に転記しない。
    text: command.text ?? prior?.text ?? '以前の決定を見直す', sources: [...entry.sources], legacy_keys: [], marks: [],
    series_id: series.series_id, base_decision_id: entry.decision_id,
  };
  state.items.push(item);
  series.revision++;
  return { ...result(item, series), decision_id: entry.decision_id };
}

function undoAccept(state: WorkState, command: Extract<Command, { action: 'undo_accept' }>): WorkResult {
  const reply = state.replies.find(r => r.candidate.candidate_id === command.candidate_id);
  if (!reply) throw new WorkError('missing');
  const { source_ref } = reply.candidate;
  if (reply.revision !== command.expected_revision || source_ref.revision !== command.revision_id) throw new WorkError('conflict');
  if (!reply.item_id || (reply.state !== 'accepted' && reply.state !== 'linked')) throw new WorkError('state');
  const item = itemFor(state, reply.item_id);
  if (item.revision !== command.expected_item_revision) throw new WorkError('conflict');
  const others = state.replies.filter(r => r !== reply && r.item_id === item.item_id && (r.state === 'accepted' || r.state === 'linked'));
  if (reply.state === 'accepted') {
    if (item.revision !== 1 || item.state !== 'open' || item.candidate_id !== command.candidate_id ||
        item.marks.length || item.due || item.review_on || item.repeat || item.completed_dates?.length || item.options?.length ||
        item.note || item.milestone || item.delegated_to || item.waiting_for || item.prerequisites?.length ||
        state.items.some(other => other.prerequisites?.includes(item.item_id)) ||
        item.sources.length !== 1 || !isDeepStrictEqual(item.sources[0], source_ref) || others.length ||
        state.decisions.some(d => d.item_id === item.item_id) ||
        state.picks.some(p => p.item_id === item.item_id && (p.day !== reply.initial_today || p.carry || p.keep || p.due))) throw new WorkError('changed');
    item.state = 'cancelled';
    removePick(state, item);
  } else if (reply.added_source) {
    // もともとの根拠は残す。追加した根拠を他のリンクも使う場合は最後のリンクまで残す。
    const shared = others.find(r => isDeepStrictEqual(r.candidate.source_ref, source_ref));
    if (shared) shared.added_source = true;
    else item.sources = item.sources.filter(s => !isDeepStrictEqual(s, source_ref));
  }
  item.revision++;
  reply.state = 'undone';
  reply.revision++;
  return { ...result(item), candidate_id: command.candidate_id, reply_revision: reply.revision };
}

/** 本人の操作を1回分だけ反映する。検証後の記録と再送の照合は受付側が行う。 */
export function transition(state: WorkState, command: Command, day: string): WorkResult {
  if (command.action === 'record_decision') return decide(state, command);
  if (command.action === 'reconsider' || command.action === 'withdraw') return changeDecision(state, command);
  if (command.action === 'undo_accept') return undoAccept(state, command);
  const item = itemFor(state, command.item_id);
  if (command.action === 'decide' && item.state === 'decided') return sameDecision(state, item, command);
  // ほかの端末が同じ行動・同じ回を直前に完了したときだけ、結果を重ねずに返す。
  if (command.action === 'complete' && item.kind === 'task' && item.revision === command.expected_revision + 1 &&
      (item.repeat ? command.due && command.due === item.completed_dates?.at(-1)
        : item.state === 'completed' && (command.due === undefined || command.due === item.due))) return result(item, undefined, true);
  if (command.expected_revision !== item.revision) throw new WorkError('conflict');
  if (command.action === 'complete') return complete(state, item, command.due, day);
  const series = checkBase(state, item, command.expected_series_revision);
  if (command.action === 'reopen') {
    if (item.state !== (item.kind === 'task' ? 'completed' : 'closed')) throw new WorkError('state');
    item.state = 'open';
  } else {
    if (item.kind !== 'question') throw new WorkError('state');
    if (command.action === 'hold') {
      if (item.state !== 'open') throw new WorkError('state');
      item.state = 'held';
      if (command.review_on) item.review_on = command.review_on;
    } else if (command.action === 'resume') {
      if (item.state !== 'held') throw new WorkError('state');
      item.state = 'open';
    } else {
      if (item.state !== 'open' && item.state !== 'held' && !(item.state === 'closed' && command.action === 'decide')) throw new WorkError('state');
      if (command.action === 'decide') return decide(state, command, item, series);
      item.state = 'closed';
    }
  }
  if (item.state !== 'held') delete item.review_on;
  removePick(state, item);
  item.revision++;
  if (series) series.revision++;
  return result(item, series);
}
