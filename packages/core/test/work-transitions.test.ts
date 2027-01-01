import { rm } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { correctInput } from '../src/corrections.js';
import { todayIn } from '../src/day-rule.js';
import { ingest } from '../src/intake.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays } from '../src/item-schedules.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { Vault } from '../src/storage.js';
import { applyWork, readWork } from '../src/work/service.js';
import { roots, setup, parts } from './topic-fixtures.js';
import { packet, workflowSetup } from './workflow-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const req = (n: number) => 'REQ-' + String(n).padStart(32, '0');
const question = { action: 'create', project_id: null, kind: 'question', text: '会場をどこにするか' };
const direct = { action: 'record_decision', project_id: null, conclusion: '屋内' };
async function adopt() {
  const { config, vault, saved } = await setup();
  const day = todayIn(config);
  const chosen = (await readWork(config)).candidates.find(c => c.quote === parts[0])!;
  const target = { candidate_id: chosen.candidate_id, revision_id: chosen.source_ref.revision };
  const result = await applyWork(config, req(1), { action: 'accept', ...target, expected_revision: 0, project_id: 'wind', today: day });
  const undo = { action: 'undo_accept', ...target, expected_revision: result.reply_revision, expected_item_revision: result.revision };
  return { config, vault, saved, chosen, day, item_id: result.item_id, undo };
}

test('T03 今日の解除では行動を残し、完了後に原文を読み直しても同じ提案は出さない', async () => {
  const { config, vault, item_id, day, chosen } = await adopt();
  expect((await readWork(config)).picks).toMatchObject([{ item_id }]);
  const released = await applyWork(config, req(2), { action: 'unselect', day, item_id, expected_revision: 1 });
  const open = await readWork(config);
  expect(open.picks).toEqual([]);
  expect(open.items).toMatchObject([{ state: 'open', item_id }]);
  await applyWork(config, req(3), { action: 'complete', item_id, expected_revision: released.revision });
  const other = (await readNowItems(vault, 'ship'))!.items.find(i => i.text === parts[1])!;
  await setItemResolution(config, { projectId: 'ship', itemKey: other.key, action: 'exclude', reason: 'misread', source: 'cli' });
  const llm = new MockLlm([JSON.stringify({
    category: 'unclassified', summary: '展示会の準備', project_candidates: [], next_action_suggestions: [],
    extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null,
    segments: [{ part: 0, quote: chosen.quote, role: 'task_candidate' }],
  })]);
  expect((await organize(config, llm)).reread).toBe(1);
  const state = await readWork(config);
  expect(state.items).toMatchObject([{ state: 'completed', item_id }]);
  expect(state.candidates).toEqual([]);
  expect(state.history.map(r => r.action)).toEqual(['accept', 'unselect', 'complete']);
});

test('T08・T16 選択肢を保存し保留しても結論は増えず、再開・終了後に同じ問いで決定する', async () => {
  const { config } = await workflowSetup(roots);
  const day = todayIn(config);
  const { item_id } = await applyWork(config, req(1), { ...question, today: day });
  await applyWork(config, req(2), { action: 'edit', item_id, expected_revision: 1, options: ['庭園', '会館'], due: day });
  await applyWork(config, req(3), { action: 'hold', item_id, expected_revision: 2, review_on: addDays(day, 1) });
  const held = await readWork(config);
  expect(held.picks).toEqual([]);
  expect(held.items).toMatchObject([{ item_id, state: 'held', due: day, options: ['庭園', '会館'] }]);
  await applyWork(config, req(4), { action: 'resume', item_id, expected_revision: 3 });
  await applyWork(config, req(5), { action: 'close', item_id, expected_revision: 4 });
  expect((await readWork(config)).decisions).toEqual([]);
  const answer = { action: 'decide', item_id, expected_revision: 5, conclusion: '会館', reason: '雨天でも開ける' };
  const { decision_id } = await applyWork(config, req(6), answer);
  await expect(applyWork(config, req(7), { ...answer, conclusion: '庭園' })).rejects.toMatchObject({ cause: 'conflict' });
  const state = await readWork(config);
  expect(state.items).toMatchObject([{ item_id, state: 'decided' }]);
  expect(state.decisions).toMatchObject([{ item_id, decision_id, state: 'active', conclusion: '会館' }]);
  expect(state.history.map(h => h.action)).toEqual(['create', 'edit', 'hold', 'resume', 'close', 'decide']);
});

test('T09 直接決定、同時に再検討、変更、撤回を記録して現行版だけを有効にする', async () => {
  const { config } = await workflowSetup(roots);
  const active = async () => (await readWork(config)).decisions.filter(d => d.state === 'active').map(d => d.conclusion);
  const first = await applyWork(config, req(1), direct);
  expect(await active()).toEqual(['屋内']);
  const start = { action: 'reconsider', decision_id: first.decision_id, expected_series_revision: first.series_revision };
  const [a, b] = await Promise.all([applyWork(config, req(2), start), applyWork(config, req(3), start)]);
  expect(a.item_id).toBe(b.item_id);
  expect(await active()).toEqual(['屋内']);
  const second = await applyWork(config, req(4), { action: 'decide', item_id: a.item_id, expected_revision: a.revision,
    expected_series_revision: a.series_revision, conclusion: '屋外' });
  expect(await active()).toEqual(['屋外']);
  await applyWork(config, req(5), { action: 'withdraw', decision_id: second.decision_id, expected_series_revision: second.series_revision });
  expect(await active()).toEqual([]);
  const state = await readWork(config);
  expect(state.history.map(h => h.action)).toEqual(['record_decision', 'reconsider', 'decide', 'withdraw']);
  expect(state.decisions).toMatchObject([{ state: 'superseded' }, { state: 'withdrawn', previous_id: first.decision_id }]);
  expect(state.series).toMatchObject([{ series_id: first.series_id, head_id: null }]);
});

test('T13 決定の確定直後に末尾の控えを書けなくても、問いの終了と結論は再送で一度だけ反映する', async () => {
  const { config, vault } = await workflowSetup(roots);
  const { item_id } = await applyWork(config, req(1), question);
  const answer = { action: 'decide', item_id, expected_revision: 1, conclusion: '会館' };
  const checkpoint = '90_system/work/head.json', before = await vault.read(checkpoint);
  const write = Vault.prototype.write;
  const spy = vi.spyOn(Vault.prototype, 'write').mockImplementation(async function (this: Vault, path, text) {
    if (path === checkpoint) throw new Error('控えの書き込みで停止');
    await write.call(this, path, text);
  });
  try {
    await expect(applyWork(config, req(2), answer)).rejects.toThrow('控えの書き込みで停止');
  } finally { spy.mockRestore(); }
  expect(await vault.read(checkpoint)).toBe(before);
  const committed = await readWork(config);
  expect(committed.items).toMatchObject([{ item_id, state: 'decided' }]);
  expect(committed.decisions).toHaveLength(1);
  const original = committed.history[1]!.result;
  expect(await applyWork(config, req(2), answer)).toEqual(original);
  expect(JSON.parse((await vault.read(checkpoint))!)).toEqual({ sequence: 2, head: committed.head });
  expect(await applyWork(config, req(3), answer)).toEqual({ ...original, deduped: true });
  expect((await readWork(config)).history).toEqual(committed.history);
});

test('T19 再開後に版のない完了と古い版の完了を受けても履歴を増やさない', async () => {
  const { config } = await workflowSetup(roots);
  const { item_id } = await applyWork(config, req(1), { action: 'create', kind: 'task', project_id: null, text: '幕を張る' });
  const complete = { action: 'complete', item_id, expected_revision: 1 };
  await applyWork(config, req(2), complete);
  await applyWork(config, req(3), { action: 'reopen', item_id, expected_revision: 2 });
  const fields = { operation: 'work-change', version: 1, confirmed: true };
  await packet(config, fields, JSON.stringify({ action: 'complete', item_id }));
  await packet(config, fields, JSON.stringify(complete));
  expect((await ingest(config)).rejected).toBe(2);
  expect((await ingest(config)).accepted).toBe(0);
  const state = await readWork(config);
  expect(state.items).toMatchObject([{ item_id, revision: 3, state: 'open' }]);
  expect(state.history).toHaveLength(3);
});

test('T20 別の再検討で更新した結論を、以前に閉じた問いからは変更できない', async () => {
  const { config } = await workflowSetup(roots);
  const { decision_id } = await applyWork(config, req(1), direct);
  const first = await applyWork(config, req(2), { action: 'reconsider', decision_id, expected_series_revision: 1 });
  const closed = await applyWork(config, req(3), { action: 'close', item_id: first.item_id, expected_revision: first.revision,
    expected_series_revision: first.series_revision });
  const second = await applyWork(config, req(4), { action: 'reconsider', decision_id, expected_series_revision: closed.series_revision });
  const newHead = await applyWork(config, req(5), { action: 'decide', item_id: second.item_id, expected_revision: second.revision,
    expected_series_revision: second.series_revision, conclusion: '庭園' });
  const stale = { item_id: first.item_id, expected_revision: closed.revision, expected_series_revision: newHead.series_revision };
  await expect(applyWork(config, req(6), { ...stale, action: 'reopen' })).rejects.toMatchObject({ cause: 'conflict' });
  await expect(applyWork(config, req(7), { ...stale, action: 'decide', conclusion: '別会場' })).rejects.toMatchObject({ cause: 'conflict' });
  const state = await readWork(config);
  expect(state.series).toMatchObject([{ head_id: newHead.decision_id }]);
  expect(state.history).toHaveLength(5);
});

test('T21 採用と同時に選んだ今日だけを外し、同じ提案を戻す。期日を付けた後の取り消しは拒否する', async () => {
  const { config, item_id, day, undo, chosen } = await adopt();
  const undone = await applyWork(config, req(2), undo);
  const first = await readWork(config);
  expect(first.items).toMatchObject([{ item_id, state: 'cancelled' }]);
  expect(first.picks).toEqual([]);
  expect(first.candidates).toContainEqual(chosen);
  const next = await applyWork(config, req(3), { action: 'accept', candidate_id: chosen.candidate_id, revision_id: chosen.source_ref.revision,
    expected_revision: undone.reply_revision, project_id: 'wind' });
  const due = addDays(day, 1);
  await applyWork(config, req(4), { action: 'edit', item_id: next.item_id, expected_revision: next.revision, due });
  const retry = { ...undo, expected_revision: next.reply_revision, expected_item_revision: next.revision };
  await expect(applyWork(config, req(5), retry)).rejects.toMatchObject({ cause: 'conflict' });
  await expect(applyWork(config, req(6), { ...retry, expected_item_revision: 2 })).rejects.toMatchObject({ cause: 'changed' });
  const state = await readWork(config);
  expect(state.items.find(i => i.item_id === next.item_id)).toMatchObject({ state: 'open', due });
  expect(state.candidates).not.toContainEqual(chosen);
});

test('T11・T21 訂正で元の提案がなくなったら古い版の採用を取り消さず本人の行動を守る', async () => {
  const { config, saved, item_id, undo } = await adopt();
  await correctInput(config, saved.inputId, { source: 'cli', text: '別の展示になった。', occurredAt: new Date().toISOString() });
  await expect(applyWork(config, req(2), undo)).rejects.toMatchObject({ cause: 'source' });
  expect((await readWork(config)).items).toMatchObject([{ item_id, state: 'open' }]);
});
