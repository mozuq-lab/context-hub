import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { hash } from '../storage.js';
import { PREFERENCES_MAX_BYTES } from '../client-preferences.js';
import { addDays, repeatForDue, repeatRuleSchema, scheduleDateSchema } from '../item-schedules.js';
import { candidateId, inputId, itemId, line, newItemId, project, revision, sourceRef, WorkError,
  type Candidate, type Reply, type WorkItem, type WorkPick, type WorkResult, type WorkState } from './model.js';

const target = { item_id: itemId, expected_revision: revision };
const response = { candidate_id: candidateId, revision_id: inputId, expected_revision: z.number().int().min(0) };
const day = scheduleDateSchema;
const optionalText = line.nullable().optional();
export const itemCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), project_id: project, kind: z.enum(['task','question']), text: line,
    source_ref: sourceRef.optional(), today: day.optional() }).strict(),
  z.object({ action: z.literal('accept'), ...response, project_id: project, kind: z.enum(['task','question']).optional(), text: line.optional(), today: day.optional() }).strict(),
  z.object({ action: z.literal('link'), ...response, item_id: itemId, expected_item_revision: revision }).strict(),
  z.object({ action: z.literal('dismiss'), ...response }).strict(),
  z.object({ action: z.literal('restore'), ...response }).strict(),
  z.object({ action: z.literal('edit'), ...target, text: line.optional(), project_id: project.optional(),
    marks: z.array(line).optional(), options: z.array(line).optional(), note: optionalText, delegated_to: optionalText,
    waiting_for: optionalText, milestone: optionalText, prerequisites: z.array(itemId).optional(),
    due: day.nullable().optional(), repeat: repeatRuleSchema.nullable().optional() }).strict(),
  z.object({ action: z.literal('select'), ...target, day, keep: z.boolean().optional(), after: itemId.nullable().optional() }).strict(),
  z.object({ action: z.literal('unselect'), ...target, day }).strict(),
]);
type Command = z.infer<typeof itemCommand>;
type Answer = Extract<Command, { candidate_id: string }>;

function current(state: WorkState, id: string, expected: number): WorkItem {
  const item = state.items.find(i => i.item_id === id && !i.legacy);
  if (!item) throw new WorkError('missing');
  if (item.revision !== expected) throw new WorkError('conflict');
  if (item.state !== 'open' && item.state !== 'held') throw new WorkError('state');
  return item;
}

/** 昨日から引き継いだ回を含め、端末内の選択を推測しない。定例の古い回は別の回に移さない。 */
export function visiblePicks(state: WorkState, today: string): WorkPick[] {
  const items = new Map(state.items.map(i => [i.item_id, i]));
  const picks: WorkPick[] = [], carry: WorkPick[] = [];
  const yesterday = addDays(today, -1);
  for (const p of state.picks) {
    const item = items.get(p.item_id);
    if (item?.state !== 'open' || (item.repeat && item.due !== p.due)) continue;
    if (!p.carry && (p.day === today || (p.keep && p.day === yesterday))) picks.push(p);
    else carry.push({ ...p, carry: true });
  }
  return [...picks, ...carry];
}

function select(state: WorkState, item: WorkItem, date: string, today: string, keep = false, after?: string | null) {
  if (date !== today || item.state !== 'open') throw new WorkError('state');
  const picks = visiblePicks(state, today).filter(p => p.item_id !== item.item_id);
  const index = after === undefined ? picks.length : after === null ? 0 : picks.findIndex(p => p.item_id === after) + 1;
  if (after && !index) throw new WorkError('conflict');
  picks.splice(index, 0, { item_id: item.item_id, day: today, keep, ...(item.repeat ? { due: item.due } : {}) });
  if (Buffer.byteLength(JSON.stringify({ date, picks })) > PREFERENCES_MAX_BYTES) throw new WorkError('capacity');
  state.picks = picks;
}

function edit(state: WorkState, item: WorkItem, c: Extract<Command, { action: 'edit' }>) {
  if (c.text !== undefined) item.text = c.text;
  if (c.project_id !== undefined) item.project_id = c.project_id;
  for (const key of ['note', 'delegated_to', 'waiting_for', 'milestone'] as const) {
    if (c[key] === null) delete item[key];
    else if (c[key] !== undefined) item[key] = c[key];
  }
  if (c.prerequisites) {
    const seen = new Set<string>(), pending = [...c.prerequisites];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === item.item_id) throw new WorkError('state');
      if (seen.has(id)) continue;
      seen.add(id);
      const other = state.items.find(i => i.item_id === id && i.state !== 'cancelled');
      if (!other) throw new WorkError('missing');
      if (c.prerequisites.includes(id) && !item.prerequisites?.includes(id)) other.revision++;
      pending.push(...other.prerequisites ?? []);
    }
    item.prerequisites = [...new Set(c.prerequisites)];
  }
  if (c.marks) item.marks = [...new Set(c.marks)];
  if (c.options) item.options = c.options;
  const due = c.due === undefined ? item.due ?? null : c.due;
  if (c.repeat && (!due || item.kind !== 'task')) throw new WorkError('state');
  const repeat = repeatForDue({ due: item.due ?? null, repeat: item.repeat }, c.repeat, due);
  if (due) item.due = due;
  else delete item.due;
  if (repeat) item.repeat = repeat;
  else delete item.repeat;
}

function respond(state: WorkState, c: Answer, today: string, candidates: Candidate[], changes: Candidate[]): WorkResult {
  const key = c.candidate_id, reply = state.replies.find(r => r.candidate.candidate_id === key);
  const intent = hash(JSON.stringify(c));
  // 別の端末が同じ版・同じ内容を採用していた場合に限り、先に作ったIDを返す。
  if (reply?.intent === intent && reply.revision === c.expected_revision + 1) {
    return { candidate_id: key, reply_revision: reply.revision, item_id: reply.item_id,
      revision: state.items.find(i => i.item_id === reply.item_id)?.revision, deduped: true };
  }
  if ((reply?.revision ?? 0) !== c.expected_revision) throw new WorkError('conflict');
  let candidate = candidates.find(v => v.candidate_id === key);
  if (c.action === 'restore') {
    if (reply && reply.state !== 'dismissed') throw new WorkError('state');
    candidate = changes.find(v => v.candidate_id === key) ?? reply?.candidate;
  }
  if (!candidate || candidate.source_ref.revision !== c.revision_id) throw new WorkError('source');
  const next: Reply = {
    candidate, intent, revision: c.expected_revision + 1,
    state: c.action === 'accept' ? 'accepted' : c.action === 'link' ? 'linked' : c.action === 'dismiss' ? 'dismissed' : 'restored',
    known_candidate_ids: candidates.filter(v => v.source_ref.input_id === candidate.source_ref.input_id &&
      v.source_ref.revision === candidate.source_ref.revision).map(v => v.candidate_id),
  };
  let item: WorkItem | undefined;
  if (c.action === 'accept') {
    const text = line.safeParse(c.text ?? candidate.quote);
    if (!text.success) throw new WorkError('invalid');
    item = { item_id: newItemId(), revision: 1, kind: c.kind ?? candidate.kind, text: text.data, project_id: c.project_id,
      sources: [candidate.source_ref], candidate_id: key, legacy_keys: candidate.legacy_keys, marks: [], state: 'open' };
    state.items.push(item);
    if (c.today) { select(state, item, c.today, today); next.initial_today = today; }
  } else if (c.action === 'link') {
    item = current(state, c.item_id, c.expected_item_revision);
    if (item.kind !== candidate.kind) throw new WorkError('state');
    next.added_source = !item.sources.some(ref => isDeepStrictEqual(ref, candidate.source_ref));
    if (next.added_source) item.sources.push(candidate.source_ref);
    item.revision++;
  }
  if (item) next.item_id = item.item_id;
  if (reply) state.replies[state.replies.indexOf(reply)] = next;
  else state.replies.push(next);
  return { candidate_id: key, reply_revision: next.revision, ...(item ? { item_id: item.item_id, revision: item.revision } : {}), deduped: false };
}

export function changeItems(state: WorkState, command: Command, today: string, candidates: Candidate[], changes: Candidate[]): WorkResult {
  if ('candidate_id' in command) return respond(state, command, today, candidates, changes);
  let item: WorkItem;
  if (command.action === 'create') {
    item = { item_id: newItemId(), revision: 1, kind: command.kind, text: command.text, project_id: command.project_id,
      state: 'open', legacy_keys: [], marks: [], sources: command.source_ref ? [command.source_ref] : [] };
    state.items.push(item);
    if (command.today) select(state, item, command.today, today);
  } else {
    item = current(state, command.item_id, command.expected_revision);
    if (command.action === 'edit') {
      const before = structuredClone(item);
      edit(state, item, command);
      if (isDeepStrictEqual(before, item)) throw new WorkError('invalid');
    }
    else if (command.action === 'select') select(state, item, command.day, today, command.keep, command.after);
    else {
      if (command.day !== today) throw new WorkError('conflict');
      if (!state.picks.some(p => p.item_id === item.item_id)) throw new WorkError('state');
      state.picks = state.picks.filter(p => p.item_id !== item.item_id);
    }
    item.revision++;
  }
  return { item_id: item.item_id, revision: item.revision, deduped: false };
}
