import { expect, test } from 'vitest';
import { todayIn } from '../src/day-rule.js';
import { addDays } from '../src/item-schedules.js';
import { lifecycleCommand, transition } from '../src/work/lifecycle.js';
import { emptyState, newItemId, resultSchema, WorkError, type WorkItem, type WorkState } from '../src/work/model.js';

const day = todayIn({ timezone: 'Asia/Tokyo', dayStartHour: 4 }), tomorrow = addDays(day, 1);
const root = 'IN-' + '1'.repeat(26);
const source = { input_id: root, revision: root, start: 0, end: 4 };
const candidate = { candidate_id: 'CA-' + '1'.repeat(64), source_ref: source, kind: 'task' as const,
  quote: '絵を描く', project_id: null, legacy_keys: [] };
function add(state: WorkState, kind: WorkItem['kind']): WorkItem {
  const item: WorkItem = { item_id: newItemId(), kind, text: kind === 'question' ? '会場をどこにするか' : candidate.quote,
    revision: 1, project_id: null, state: 'open', sources: [source], marks: [], legacy_keys: [] };
  state.items.push(item);
  return item;
}
const target = (item: WorkItem) => ({ item_id: item.item_id, expected_revision: item.revision });
const run = (state: WorkState, command: unknown) => resultSchema.parse(transition(state, lifecycleCommand.parse(command), day));
function refused(state: WorkState, command: unknown, cause?: WorkError['cause']) {
  const before = structuredClone(state);
  const parsed = lifecycleCommand.parse(command);
  expect(() => transition(state, parsed, day)).toThrow(cause ? expect.objectContaining({ cause }) : WorkError);
  expect(state).toEqual(before);
}
const direct = { action: 'record_decision', conclusion: '屋内', project_id: null, source_ref: source };
function head(state: WorkState) {
  const series = state.series[0]!;
  return { decision_id: series.head_id!, expected_series_revision: series.revision };
}
function reconsider(state: WorkState) {
  const result = run(state, { action: 'reconsider', ...head(state) });
  return state.items.find(i => i.item_id === result.item_id)!;
}

test('T08・T16 保留で今日だけを外し、選択肢や結論なしの終了では決定を作らず、同じ問いに追記する', () => {
  const state = emptyState(), item = add(state, 'question');
  item.options = ['屋内', '屋外'];
  item.due = day;
  state.picks.push({ item_id: item.item_id, day });
  run(state, { action: 'hold', ...target(item), review_on: tomorrow });
  expect(item).toMatchObject({ state: 'held', revision: 2, review_on: tomorrow, due: day });
  expect(state.picks).toEqual([]);
  run(state, { action: 'resume', ...target(item) });
  expect(item).toMatchObject({ state: 'open', revision: 3, due: day });
  expect(item.review_on).toBeUndefined();
  run(state, { action: 'close', ...target(item) });
  expect(item.state).toBe('closed');
  expect(state.decisions).toEqual([]);
  const command = { action: 'decide', ...target(item), conclusion: '屋内', reason: '雨天でも開ける', alternatives: ['屋外'], review_on: tomorrow };
  const result = run(state, command);
  expect(item.state).toBe('decided');
  expect(state.decisions).toMatchObject([{ decision_id: result.decision_id, item_id: item.item_id, state: 'active', conclusion: '屋内',
    reason: command.reason, alternatives: ['屋外'], review_on: tomorrow, sources: [source] }]);
  expect(run(state, command)).toMatchObject({ deduped: true, decision_id: result.decision_id });
  refused(state, { ...command, conclusion: '屋外' }, 'conflict');
  refused(state, { action: 'reopen', ...target(item) });
});

test('T16・T19 選択肢や見直し日だけで決定せず、版を持たない完了・不明な操作も受け付けない', () => {
  for (const input of [
    { ...direct, conclusion: ' ' },
    { action: 'record_decision', project_id: null, review_on: day },
    { action: 'record_decision', project_id: null, options: ['屋内', '屋外'] },
    { ...direct, confirmed_by_ai: true },
    { action: 'complete', item_id: newItemId() },
    { action: 'consult' },
  ]) expect(lifecycleCommand.safeParse(input).success).toBe(false);
});

test('T09 再検討中は旧結論を維持し、二度押しでも保留中でも問いは1件。変更前と撤回後の版を残す', () => {
  const state = emptyState();
  const first = run(state, direct);
  const start = { action: 'reconsider', ...head(state) };
  const item = reconsider(state);
  expect(run(state, start)).toMatchObject({ deduped: true, item_id: item.item_id });
  expect(item.base_decision_id).toBe(first.decision_id);
  run(state, { action: 'hold', ...target(item), expected_series_revision: state.series[0]!.revision });
  expect(reconsider(state).item_id).toBe(item.item_id);
  expect(state.items).toHaveLength(1);
  expect(state.decisions).toMatchObject([{ state: 'active', sources: [source] }]);
  const update = { action: 'decide', ...target(item), expected_series_revision: state.series[0]!.revision, conclusion: '屋外' };
  refused(state, { ...update, expected_series_revision: 1 }, 'conflict');
  refused(state, { ...update, expected_revision: 1 }, 'conflict');
  const second = run(state, update);
  expect(state.decisions).toMatchObject([{ state: 'superseded', conclusion: '屋内' },
    { state: 'active', conclusion: '屋外', series_id: first.series_id, previous_id: first.decision_id, decision_id: second.decision_id }]);
  refused(state, start, 'conflict');
  run(state, { action: 'withdraw', ...head(state) });
  expect(state.series[0]!.head_id).toBeNull();
  expect(state.decisions.map(d => d.state)).toEqual(['superseded', 'withdrawn']);
});

test('撤回時に保留中の再検討を残す。古い版を拒否し、独立した問いへの結論は新しい系列にする', () => {
  const state = emptyState(), first = run(state, direct), item = reconsider(state);
  run(state, { action: 'hold', ...target(item), expected_series_revision: state.series[0]!.revision });
  const withdraw = { action: 'withdraw', ...head(state) };
  refused(state, withdraw, 'conflict');
  refused(state, { ...withdraw, expected_item_revision: 1 }, 'conflict');
  run(state, { ...withdraw, expected_item_revision: item.revision });
  expect(item.state).toBe('held');
  expect(item.base_decision_id).toBeUndefined();
  expect(item.series_id).toBeUndefined();
  const second = run(state, { action: 'decide', ...target(item), conclusion: '屋外' });
  expect(second.series_id).not.toBe(first.series_id);
  expect(state.decisions[1]!.previous_id).toBeUndefined();
});

test('T20 基準が同じでも別の再検討があれば古い問いを再開しない。変更確定後は追記も拒否する', () => {
  const state = emptyState();
  run(state, direct);
  const a = reconsider(state);
  const change = (action: string, item: WorkItem) => ({ action, ...target(item), expected_series_revision: state.series[0]!.revision });
  run(state, change('close', a));
  run(state, change('reopen', a));
  run(state, change('close', a));
  const b = reconsider(state);
  expect(b.item_id).not.toBe(a.item_id);
  refused(state, change('reopen', a), 'conflict');
  refused(state, { ...change('decide', a), conclusion: '古い案' }, 'conflict');
  run(state, { ...change('decide', b), conclusion: '別会場' });
  refused(state, change('reopen', a), 'conflict');
  refused(state, { ...change('decide', a), conclusion: '古い案' }, 'conflict');
  expect(state.decisions.filter(d => d.state === 'active').map(d => d.conclusion)).toEqual(['別会場']);
});

test('T19 完了して再開した行動に過去の完了依頼が届いても上書きしない。今日には戻さない', () => {
  const state = emptyState(), item = add(state, 'task');
  state.picks.push({ item_id: item.item_id, day });
  const complete = { action: 'complete', ...target(item) };
  run(state, complete);
  expect(item.state).toBe('completed');
  run(state, { action: 'reopen', ...target(item) });
  refused(state, complete, 'conflict');
  refused(state, { action: 'decide', ...target(item), conclusion: '屋内' });
  expect(item.state).toBe('open');
  expect(state.picks).toEqual([]);
});

test('T12 定例は指定された回だけを完了して次へ進め、別の回の選択を消さない', () => {
  const state = emptyState(), item = add(state, 'task');
  item.due = day;
  item.repeat = { unit: 'day', every: 1 };
  state.picks.push({ item_id: item.item_id, day, due: day }, { item_id: item.item_id, day: tomorrow, due: tomorrow });
  refused(state, { action: 'complete', ...target(item) });
  run(state, { action: 'complete', ...target(item), due: day });
  expect(item).toMatchObject({ completed_dates: [day], due: tomorrow, state: 'open' });
  refused(state, { action: 'complete', ...target(item), due: day });
  expect(state.picks).toEqual([{ item_id: item.item_id, day: tomorrow, due: tomorrow }]);
});

function accepted() {
  const state = emptyState(), item = add(state, 'task');
  item.candidate_id = candidate.candidate_id;
  state.replies.push({ candidate, revision: 1, item_id: item.item_id, state: 'accepted', initial_today: day });
  state.picks.push({ item_id: item.item_id, day });
  const undo = { action: 'undo_accept', candidate_id: candidate.candidate_id, revision_id: root, expected_revision: 1, expected_item_revision: 1 };
  return { state, item, undo };
}

test('T21 今日と同時の採用を取り消せる。期日を設定後は最新版を指定しても取り消せない', () => {
  const { state, item, undo } = accepted();
  run(state, undo);
  expect(state.picks).toEqual([]);
  expect(state.replies).toMatchObject([{ state: 'undone', revision: 2 }]);
  expect(state.items).toMatchObject([{ item_id: item.item_id, state: 'cancelled', revision: 2 }]);
  const changed = accepted();
  changed.item.due = tomorrow;
  changed.item.revision++;
  refused(changed.state, changed.undo);
  refused(changed.state, { ...changed.undo, expected_item_revision: changed.item.revision }, 'changed');
});

test('既存項目への関連付けは追加した根拠だけを外し、他の根拠と印は維持する', () => {
  const { state, item, undo } = accepted();
  const another = { ...source, start: 6, end: 9 };
  delete item.candidate_id;
  item.sources.push(another);
  item.marks.push('連絡待ち');
  item.revision = 3;
  const reply = state.replies[0]!;
  reply.state = 'linked';
  reply.added_source = true;
  delete reply.initial_today;
  run(state, { ...undo, expected_item_revision: 3 });
  expect(item.sources).toEqual([another]);
  expect(item.marks).toEqual(['連絡待ち']);
  expect(item.state).toBe('open');
  expect(state.picks).toHaveLength(1);
});

test('同じ項目を指す別の返事があれば、関連付けを外しても共有していた根拠を消さない', () => {
  const { state, item, undo } = accepted();
  delete item.candidate_id;
  const reply = state.replies[0]!;
  reply.state = 'linked';
  reply.added_source = true;
  state.replies.push({ ...reply, candidate: { ...candidate, candidate_id: 'CA-' + '2'.repeat(64) }, added_source: false });
  run(state, undo);
  expect(item.sources).toEqual([source]);
  expect(state.replies[1]!.state).toBe('linked');
  run(state, { ...undo, candidate_id: state.replies[1]!.candidate.candidate_id, expected_item_revision: item.revision });
  expect(item.sources).toEqual([]);
});

test('T21 自分の印や他項目の前提になっていたら、登録時の版が残っていても取り消さない', () => {
  for (const kind of ['委任', '他の行動の前提', '持ち越し'] as const) {
    const { state, item, undo } = accepted();
    if (kind === '委任') item.delegated_to = '担当';
    if (kind === '他の行動の前提') add(state, 'task').prerequisites = [item.item_id];
    if (kind === '持ち越し') state.picks[0]!.keep = true;
    refused(state, undo, 'changed');
  }
});

test('定例の短い月の後も元の日付を使い、範囲を超える回は変更しない', () => {
  const state = emptyState(), item = add(state, 'task');
  item.repeat = { unit: 'month', every: 1, day: 31 };
  item.due = '2028-02-29';
  const apply = () => transition(state, lifecycleCommand.parse({ action: 'complete', ...target(item), due: item.due }), item.due!);
  apply();
  expect(item.due).toBe('2028-03-31');
  item.due = '2099-12-31';
  const before = structuredClone(state);
  expect(apply).toThrow(WorkError);
  expect(state).toEqual(before);
});

test('別端末で同じ回の完了依頼が重なっても更新は1回', () => {
  const state = emptyState(), item = add(state, 'task');
  item.repeat = { unit: 'week', every: 1 };
  item.due = day;
  const command = { action: 'complete', ...target(item), due: day };
  run(state, command);
  const after = structuredClone(state);
  expect(run(state, command)).toMatchObject({ deduped: true, item_id: item.item_id });
  expect(state).toEqual(after);
});

test('再検討を開いた後で同じ結論を再送しても、新しい決定や別の問いを増やさない', () => {
  const state = emptyState();
  run(state, direct);
  const item = reconsider(state);
  const cmd = { action: 'decide', ...target(item), expected_series_revision: state.series[0]!.revision, conclusion: '屋外' };
  const saved = run(state, cmd);
  const after = structuredClone(state);
  expect(run(state, cmd)).toEqual({ ...saved, deduped: true });
  refused(state, { ...cmd, reason: '別の理由' }, 'conflict');
  expect(state).toEqual(after);
});

test('保留から終了しても旧結論は有効。同じ基準のままなら後日追記できる', () => {
  const state = emptyState(), first = run(state, direct), item = reconsider(state);
  const cmd = () => ({ ...target(item), expected_series_revision: state.series[0]!.revision });
  run(state, { action: 'hold', ...cmd(), review_on: tomorrow });
  run(state, { action: 'close', ...cmd() });
  expect(item.review_on).toBeUndefined();
  expect(state.series[0]!.head_id).toBe(first.decision_id);
  const changed = run(state, { action: 'decide', ...cmd(), conclusion: '庭園' });
  expect(changed.series_id).toBe(first.series_id);
  expect(state.decisions[1]!.previous_id).toBe(first.decision_id);
});

test('本人登録時からある根拠を関連付けても、取り消しで元の根拠は失わない', () => {
  const { state, item, undo } = accepted();
  delete item.candidate_id;
  const reply = state.replies[0]!;
  reply.state = 'linked';
  reply.added_source = false;
  refused(state, { ...undo, revision_id: 'IN-' + '2'.repeat(26) }, 'conflict');
  refused(state, { ...undo, expected_revision: 2 }, 'conflict');
  run(state, undo);
  expect(item.sources).toEqual([source]);
});

test('既存版の読み取り専用項目は、状態を変える依頼の対象にしない', () => {
  const state = emptyState(), item = add(state, 'task');
  item.legacy = true;
  refused(state, { action: 'complete', ...target(item) });
});

test('元の問いがない決定の再検討では、結論や理由を問いの本文に転記しない', () => {
  const state = emptyState();
  const first = run(state, { ...direct, reason: '展示物の傷みを防ぐため' });
  const item = reconsider(state);
  expect(item).toMatchObject({ base_decision_id: first.decision_id, text: '以前の決定を見直す' });
  expect(state.decisions[0]!.conclusion).toBe('屋内');
});
