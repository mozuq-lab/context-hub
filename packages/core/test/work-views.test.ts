import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { capture } from '../src/capture.js';
import { setClientPreferences } from '../src/client-preferences.js';
import { localNoon } from '../src/happened.js';
import { answerDecisionCheck } from '../src/item-decision-checks.js';
import { itemKey, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { addProject } from '../src/projects.js';
import { todayIn } from '../src/day-rule.js';
import { addDays } from '../src/item-schedules.js';
import type { WorkCommit } from '../src/work/ledger.js';
import type { WorkDecision, WorkItem } from '../src/work/model.js';
import { readWork } from '../src/work/service.js';
import { buildWorkView, selectWork } from '../src/work/views.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const suffix = (i: number) => String(i).padStart(26, '0');
const id = (i: number) => 'WI-' + suffix(i);
function item(i: number, fields: Partial<WorkItem> = {}): WorkItem {
  return { item_id: id(i), revision: 1, state: 'open', kind: 'task', text: '作業' + i, project_id: 'hub',
    marks: [], sources: [], legacy_keys: [], ...fields };
}
async function fixture() {
  const { config } = await workflowSetup(roots), now = new Date(), today = todayIn(config, now);
  const data = await readWork(config);
  return { data, config, now, today, build: () => buildWorkView(config, data, now) };
}

test('T12 4件を超えても本人の順を維持し、同じ項目の今日・期日・取りかかり中を一行にまとめる', async () => {
  const { data, today, build } = await fixture();
  data.items = [item(1), item(2, { due: today, marks: ['progress'] }), item(3, { kind: 'question' }), item(4), item(5),
    item(6, { due: today }), item(7, { due: addDays(today, -1) }), item(8, { marks: ['progress'] }), item(9)];
  const order = [3, 2, 4, 5, 1];
  data.picks = [...order, 2].map(i => ({ item_id: id(i), day: today }));
  const first = selectWork(build());
  expect(first.today.map(t => t.item_id)).toEqual([...order, 7, 6, 8].map(id));
  expect(first.today[1]!.reasons).toEqual(['selected', 'due', 'progress']);
  expect(first.today.find(t => t.item_id === id(7))?.reasons).toEqual(['overdue']);
  expect(first.counts).toEqual({ tasks: 8, questions: 1, decisions: 0 });
  data.items.reverse();
  expect(selectWork(build()).today).toEqual(first.today);
  // 選択を共有しない端末のことは推測しない。期日や進行中の行はそれぞれの理由だけで残る。
  data.picks = [];
  expect(selectWork(build()).today.flatMap(t => t.reasons)).not.toContain('selected');
});

test('T03・T12 日付と回で選択を見分け、前日の判断待ちや完了した回を今日に入れない', async () => {
  const { data, today, build } = await fixture(), previous = addDays(today, -1), next = addDays(today, 1);
  const repeating: Partial<WorkItem> = { due: next, repeat: { unit: 'day', every: 1 }, completed_dates: [today] };
  data.items = [item(1), item(2), item(3, { state: 'completed' }), item(4, repeating),
    item(5, repeating), item(6, { state: 'closed', kind: 'question' }), item(7, { state: 'cancelled' })];
  data.picks = [{ item_id: id(1), day: previous, keep: true }, { item_id: id(2), day: previous },
    { item_id: id(3), day: today }, { item_id: id(4), day: today, due: today }, { item_id: id(5), day: today, due: next },
    { item_id: id(6), day: today }, { item_id: id(7), day: today }];
  const view = build(), selected = selectWork(view);
  expect(view.items).toHaveLength(7);
  expect(selected.items.map(i => i.item_id)).toEqual([1, 2, 4, 5].map(id));
  expect(selected.today.map(t => t.item_id)).toEqual([id(1), id(5)]);
  expect(selected.carry).toEqual([id(2)]);
});

test('保留中の問いは通常件数と今日から外し、期日と見直しの知らせは残す。印ごとの重複を数えない', async () => {
  const { data, today, build } = await fixture();
  data.items = [item(1, { kind: 'question', state: 'held', review_on: today, due: today }), item(2, { kind: 'question' }),
    item(3, { marks: ['wait', 'delegation'] }), item(4, { waiting_for: '個人の補足', prerequisites: [id(3)] }),
    item(5, { delegated_to: '作業ツール' }), item(6, { marks: ['someday'] }),
    item(7, { kind: 'question', state: 'held', review_on: addDays(today, 1) })];
  data.picks = [{ item_id: id(1), day: today }];
  const result = selectWork(build());
  expect(result.counts.questions).toBe(1);
  expect(result.counts.tasks).toBe(4);
  expect(result.today).toEqual([]);
  expect(result.due).toEqual([id(1)]);
  expect(result.review.items).toEqual([id(1)]);
  expect(result.held).toEqual([id(1), id(7)]);
  expect(result.waiting).toEqual([id(3), id(4)]);
  expect(result.delegated).toEqual([id(3), id(5)]);
  expect(result.blocked).toEqual([id(4)]);
  expect(result.someday).toEqual([id(6)]);
});

test('T09・T17 有効な結論だけを一つずつ数える。旧判断、変更前、撤回済みは履歴だけに残す', async () => {
  const { data, today, build } = await fixture();
  const decision = (n: number, state: WorkDecision['state']): WorkDecision => ({
    decision_id: 'WD-' + suffix(n), series_id: 'WS-' + suffix(n === 3 ? 3 : 1), state, project_id: 'hub',
    conclusion: '結論' + n, reason: '本人だけの理由', review_on: today, sources: [],
  });
  const current = decision(2, 'active');
  data.decisions = [decision(1, 'superseded'), current, decision(3, 'withdrawn')];
  data.series = [{ series_id: current.series_id, revision: 2, head_id: current.decision_id },
    { series_id: data.decisions[2]!.series_id, revision: 2, head_id: null }];
  data.activeDecisions = [current];
  const old = { input_id: 'IN-' + suffix(4), project_id: null, item_key: 'a'.repeat(64), question: '配布方法', decided_on: today };
  data.legacy.judgments = [
    { ...old, state: 'active', conclusion: '受付で配る', resolution_id: 'RES-' + suffix(4) },
    { ...old, state: 'legacy', resolution_id: 'RES-' + suffix(5) },
    { ...old, state: 'withdrawn', conclusion: '古い方法', resolution_id: 'RES-' + suffix(6) },
  ];
  const view = build(), result = selectWork(view);
  expect(result.counts.decisions).toBe(2);
  expect(result.review.decisions).toEqual([current.decision_id]);
  expect(view.decisions).toHaveLength(3);
  expect(view.judgments).toHaveLength(3);
  expect(view.judgments[0]).toMatchObject({ decision_id: 'WD-' + suffix(4), series_id: 'WS-' + suffix(4) });
  expect(view.judgments[1]).not.toHaveProperty('decision_id');
  expect(view.active_decision_ids).toEqual(result.decisions.map(d => d.decision_id));
  expect(selectWork(view, { project_id: null }).decisions).toMatchObject([{ conclusion: '受付で配る', decision_id: 'WD-' + suffix(4) }]);
  expect(selectWork(view, { query: '本人だけ' }).decisions).toEqual([]);
});

test('T17 検索は本人の本文と選んだ範囲だけ。AIの提案を通常の残件に数えない', async () => {
  const { data, build } = await fixture();
  data.items = [item(1, { text: 'ＡＢＣを準備', note: '本人だけの補足', options: ['非公開の案'] }), item(2, { project_id: null })];
  data.candidates = [{ candidate_id: 'CA-' + 'a'.repeat(64), project_id: 'hub', kind: 'question', quote: '会場を決める',
    title: '非公開の見出し', source_ref: { input_id: 'IN-' + suffix(3), revision: 'IN-' + suffix(3), start: 0, end: 6 }, legacy_keys: [] }];
  const view = build();
  expect(selectWork(view)).not.toHaveProperty('candidates');
  expect(selectWork(view, { query: 'abc' }).items.map(i => i.item_id)).toEqual([id(1)]);
  expect(selectWork(view, { query: '本人だけ' }).items).toEqual([]);
  expect(selectWork(view, { project_id: null, candidates: true }).candidates).toEqual([]);
  expect(selectWork(view, { query: '非公開', candidates: true })).toMatchObject({ items: [], candidates: [] });
  expect(selectWork(view, { query: '会場', candidates: true })).toMatchObject({
    counts: { tasks: 0, questions: 0, decisions: 0 }, candidates: [{ candidate_id: data.candidates[0]!.candidate_id }],
  });
});

test('T13 同じ内容の生成世代は変えず、1操作の履歴には変更先をまとめて再送を重ねない', async () => {
  const { data, config, today, build } = await fixture();
  const change: WorkCommit = { schema_version: 1, request_id: 'REQ-' + '1'.repeat(32), action: 'decide', sequence: 1, previous: null,
    request_hash: 'b'.repeat(64), recorded_at: new Date().toISOString(), items: [], replies: [], decisions: [], series: [],
    result: { deduped: false, item_id: id(1), decision_id: 'WD-' + suffix(1), series_id: 'WS-' + suffix(1) } };
  data.history = [change, { ...change, sequence: 2, result: { ...change.result, deduped: true } }];
  data.items = [item(1, { text: '資料を用意する' })];
  const view = build(), same = buildWorkView(config, data, new Date(localNoon(today, config.timezone)));
  expect(same.generation).toBe(view.generation);
  expect(view.history).toMatchObject([{ action: 'decide', item_id: id(1), decision_id: change.result.decision_id }]);
  expect(view.history[0]).not.toHaveProperty('request_hash');
  data.items[0]!.text = '資料を用意した';
  expect(build().generation).not.toBe(view.generation);
  expect(view.items[0]!.text).toBe('資料を用意する');
});

test('「いつかやる」や連絡待ち・前提待ちに移した項目を、以前の進行中の印だけで今日へ戻さない', async () => {
  const { data, today, build } = await fixture();
  data.items = [item(1, { marks: ['progress', 'someday'], due: today }), item(2, { marks: ['progress', 'wait'] }),
    item(3, { marks: ['progress', 'delegation'] }), item(4, { marks: ['progress'], prerequisites: [id(2)] })];
  data.picks = [{ item_id: id(1), day: today }];
  const selected = selectWork(build());
  expect(selected.today).toEqual([]);
  expect(selected.someday).toEqual([id(1)]);
  expect(selected.waiting).toEqual([id(2)]);
  expect(selected.delegated).toEqual([id(3)]);
  expect(selected.blocked).toEqual([id(4)]);
  data.items[1]!.state = 'completed';
  expect(selectWork(build()).today).toEqual([{ item_id: id(4), reasons: ['progress'] }]);
});

test('旧版で答え合わせを済ませた結論は見直しの通知に戻さない', async () => {
  const { config, now, today } = await fixture(), source = 'cli', checkOn = addDays(today, 1);
  await addProject(config, { id: 'hub', title: '体験会' });
  const text = '何を配るか';
  const { inputId } = await capture(config, { kind: 'action', project: 'hub', source, text, meta: { action_section: 'open' }, occurredAt: now.toISOString() });
  const target = { projectId: 'hub', itemKey: itemKey('hub', 'open', inputId, text), source };
  const { resolutionId } = await setItemResolution(config, { ...target, action: 'resolve', decision: { decided: '見本を配る' }, checkOn });
  const on = new Date(localNoon(checkOn, config.timezone));
  const show = async () => selectWork(buildWorkView(config, await readWork(config), on));
  expect((await show()).review.decisions).toHaveLength(1);
  await answerDecisionCheck(config, { ...target, resolutionId, outcome: 'good', now: on });
  const result = await show();
  expect(result.counts.decisions).toBe(1);
  expect(result.review.decisions).toEqual([]);
});

test.each(['省略', '変更'])('T12 旧版の定例は期日を%sしても、選択後に片付けていなければ今日に残す', async mode => {
  const { config, now, today } = await fixture(), source = 'cli', text = '展示台の掃除';
  const { inputId } = await capture(config, { kind: 'action', text, source, occurredAt: now.toISOString(),
    due: addDays(today, 1), repeat: { unit: 'day', every: 1 } });
  const pick = { project_id: UNASSIGNED_SCOPE, item_key: itemKey(UNASSIGNED_SCOPE, 'next', inputId, text), text, ...(mode === '変更' ? { due: today } : {}) };
  await setClientPreferences(config, { source, sourceEventId: 'shared', payload: { schema_version: 1, device: 'sample',
    groups: { today: { updated_at: now.toISOString(), value: { date: today, picks: [pick] } } } } });
  const view = buildWorkView(config, await readWork(config), now);
  expect(selectWork(view).today).toEqual([{ item_id: 'WI-' + inputId.slice(3), reasons: ['selected'] }]);
});
