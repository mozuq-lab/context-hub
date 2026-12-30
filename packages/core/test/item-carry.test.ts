import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { moveAction } from '../src/action-moves.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { UNASSIGNED_SCOPE, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { locatePrerequisite, prerequisiteLists, prerequisiteState, setItemBlocks } from '../src/item-blocks.js';
import { progressBeforeResolution, readItemProgress, setItemProgress } from '../src/item-progress.js';
import { promiseBeforeResolution, readItemPromises, setItemPromise } from '../src/item-promises.js';
import { setItemSteps } from '../src/item-steps.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { addProject } from '../src/projects.js';
import { hash } from '../src/storage.js';

/** 作業要約から出たAIの行と、本人が足した行動が同じ文面のときに、印（期日・手順）を取り違えて引き継がないことの確かめ。 */
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });
const TEXT = '請求書を出す';

async function twins() {
  const { config, vault } = await workflowSetup(roots), today = todayIn(config.timezone);
  for (const id of ['hub', 'p2']) await addProject(config, { id, title: id });
  const send = async (day: string) => {
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: `${day}T00:00:00Z`, receivedAt: `${day}T00:00:00Z`, text: `## 次の一手\n- [確認済み] ${TEXT}` });
    await organize(config, new MockLlm());
  };
  const row = async (action: boolean, scope = 'hub') => (await readNowItems(vault, scope))!.items.find(i => (i.action !== undefined) === action && i.text.startsWith(TEXT))!;
  await send('2026-10-01');
  await setItemSchedule(config, { projectId: 'hub', itemKey: (await row(false)).key, due: addDays(today, 6), reviewAfter: null, source: 'cli' });
  const { inputId } = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-09-30T00:00:00Z', receivedAt: '2026-09-30T00:00:00Z', text: TEXT });
  await rebuildDashboard(config);
  const own = (await row(true)).key;
  await setItemSchedule(config, { projectId: 'hub', itemKey: own, due: addDays(today, 1), reviewAfter: null, source: 'cli' });
  await setItemSteps(config, { projectId: 'hub', itemKey: own, steps: { items: ['金額', '送る'], done: 1 }, source: 'cli' });
  return { config, vault, today, send, row, inputId, own };
}

test.each(['p2', UNASSIGNED_SCOPE])('同じ文面の行動を%sへ移した後に作業要約が届き直しても、AIの行の期日は残り、行動の印は付かない', async to => {
  const { config, today, send, row, own } = await twins();
  await moveAction(config, { from: 'hub', itemKey: own, to, source: 'cli', occurredAt: new Date().toISOString() });
  await send('2026-10-02');
  const ai = await row(false);
  expect(ai.schedule?.due).toBe(addDays(today, 6));
  expect(ai.steps).toBeUndefined();
  expect(await row(true, to)).toMatchObject({ schedule: { due: addDays(today, 1) }, steps: { done: 1 } });
});

test('同じ文面の行動の文面を直した後に作業要約が届き直しても、それぞれの印を保つ', async () => {
  const { config, today, send, row, inputId } = await twins();
  await correctInput(config, inputId, { text: `${TEXT}（控えも）`, source: 'cli', occurredAt: '2026-10-06T00:00:00Z' });
  await rebuildDashboard(config);
  await send('2026-10-02');
  const ai = await row(false);
  expect(ai.schedule?.due).toBe(addDays(today, 6));
  expect(ai.steps).toBeUndefined();
  expect(await row(true)).toMatchObject({ text: `${TEXT}（控えも）`, schedule: { due: addDays(today, 1) }, steps: { done: 1 } });
});

test('文面を直した行動の定例の続き具合は、同じ文面のAIの行に付かない', async () => {
  const { config, today, row, inputId, own } = await twins();
  for (const itemKey of [own, (await row(false)).key]) await setItemSchedule(config, { projectId: 'hub', itemKey, due: today, reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  let due = today;
  for (let i = 0; i < 3; i++) due = (await completeOccurrence(config, { projectId: 'hub', itemKey: own, action: 'skip', due, source: 'cli' })).nextDue;
  await correctInput(config, inputId, { text: `${TEXT}（控えも）`, source: 'cli', occurredAt: '2026-10-06T00:00:00Z' });
  await rebuildDashboard(config);
  expect((await row(true)).rounds).toMatchObject({ skip_streak: 3 });
  expect((await row(false)).rounds).toBeUndefined();
});

test('先に済ませる行動の文面を直しても、同じ文面のAIの行を待つことにならない', async () => {
  const { config, vault, row, inputId, own } = await twins();
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-10-03T00:00:00Z', receivedAt: '2026-10-03T00:00:00Z', text: '経費を締める' });
  await rebuildDashboard(config);
  const waiting = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '経費を締める')!;
  await setItemBlocks(config, { projectId: 'hub', itemKey: (await waiting()).key, after: [{ projectId: 'hub', itemKey: own }], source: 'cli' });
  await correctInput(config, inputId, { text: `${TEXT}（控えも）`, source: 'cli', occurredAt: '2026-10-06T00:00:00Z' });
  await rebuildDashboard(config);
  const state = async () => { const { lists, resolutions, targets } = await prerequisiteLists(vault, ['hub']), ref = (await waiting()).after!.items[0]!; return { key: locatePrerequisite(ref, lists, targets).key, state: prerequisiteState(ref, lists, resolutions, targets) }; };
  expect(await state()).toEqual({ key: (await row(true)).key, state: 'open' });
  await setItemResolution(config, { projectId: 'hub', itemKey: (await row(false)).key, action: 'resolve', source: 'cli' });
  expect(await state()).toMatchObject({ state: 'open' });
  await setItemResolution(config, { projectId: 'hub', itemKey: (await row(true)).key, action: 'resolve', source: 'cli' });
  expect(await state()).toMatchObject({ state: 'done' });
});

/** 移した順の置き場。ほかの置き場をはさんでも、先に済ませる行動を見失わないことを確かめる。 */
test.each([[['p2']], [['p2', 'hub']], [['p2', UNASSIGNED_SCOPE]], [['p2', 'hub', 'p2', 'hub']]])('先に済ませる行動を%jへ順に移しても、待ちは外れない', async path => {
  const { config, vault, row, own } = await twins();
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-10-03T00:00:00Z', receivedAt: '2026-10-03T00:00:00Z', text: '経費を締める' });
  await rebuildDashboard(config);
  const waiting = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '経費を締める')!;
  await setItemBlocks(config, { projectId: 'hub', itemKey: (await waiting()).key, after: [{ projectId: 'hub', itemKey: own }], source: 'cli' });
  // 同じ文面のAIの行は、片付いていても残っていても、行動の代わりにしない。
  await setItemResolution(config, { projectId: 'hub', itemKey: (await row(false)).key, action: 'resolve', source: 'cli' });
  let from = 'hub', key = own;
  for (const to of path) {
    await moveAction(config, { from, itemKey: key, to, source: 'cli', occurredAt: new Date().toISOString() });
    await rebuildDashboard(config);
    from = to; key = (await row(true, to)).key;
  }
  const state = async () => { const { lists, resolutions, targets } = await prerequisiteLists(vault, ['hub', 'p2', UNASSIGNED_SCOPE]), ref = (await waiting()).after!.items[0]!, found = locatePrerequisite(ref, lists, targets); return { scope: found.scope, key: found.key, state: prerequisiteState(ref, lists, resolutions, targets) }; };
  expect(await state()).toEqual({ scope: from, key, state: 'open' });
  await setItemResolution(config, { projectId: from, itemKey: key, action: 'resolve', source: 'cli' });
  expect(await state()).toEqual({ scope: from, key, state: 'done' });
});

test('AIの行を行動にして2回移しても、その行を先に済ませる項目の待ちは外れない', async () => {
  const { config, vault } = await workflowSetup(roots);
  for (const id of ['hub', 'p2']) await addProject(config, { id, title: id });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: `## 次の一手\n- [確認済み] ${TEXT}\n- [確認済み] 経費を締める` });
  await organize(config, new MockLlm());
  const find = async (scope: string, text: string) => (await readNowItems(vault, scope))!.items.find(i => i.text === text)!, ai = await find('hub', TEXT);
  await setItemBlocks(config, { projectId: 'hub', itemKey: (await find('hub', '経費を締める')).key, after: [{ projectId: 'hub', itemKey: ai.key }], source: 'cli' });
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: new Date().toISOString(), text: TEXT, meta: { action_from_input: ai.input_id, action_from_text: ai.text, action_from_key: ai.key } });
  await rebuildDashboard(config);
  for (const [from, to] of [['hub', 'p2'], ['p2', UNASSIGNED_SCOPE]] as const) {
    await moveAction(config, { from, itemKey: (await find(from, TEXT)).key, to, source: 'cli', occurredAt: new Date().toISOString() });
    await rebuildDashboard(config);
  }
  const { lists, resolutions, targets } = await prerequisiteLists(vault, ['hub', 'p2', UNASSIGNED_SCOPE]), ref = (await find('hub', '経費を締める')).after!.items[0]!;
  expect(prerequisiteState(ref, lists, resolutions, targets)).toBe('open');
});

test('行動のプロジェクトを統合しても、統合を取り消しても、待ちは外れない', async () => {
  const { config, vault } = await workflowSetup(roots);
  for (const id of ['hub', 'p2', 'p3']) await addProject(config, { id, title: id });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'p2', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: `## 次の一手\n- [確認済み] ${TEXT}` });
  await organize(config, new MockLlm());
  for (const [project, text] of [['p2', '銀行に電話する'], ['p3', '経費を締める'], ['p3', '領収書を送る']] as const) await capture(config, { source: 'cli', kind: 'action', project, occurredAt: '2026-10-03T00:00:00Z', receivedAt: '2026-10-03T00:00:00Z', text });
  await rebuildDashboard(config);
  const find = async (scope: string, text: string) => (await readNowItems(vault, scope))!.items.find(i => i.text === text)!;
  const file = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  const merging = async () => ({ fromId: 'p2', intoId: 'hub', fromHash: await file('p2'), intoHash: await file('hub'), source: 'cli' });
  const wait = async (text: string, scope: string, key: string) => setItemBlocks(config, { projectId: 'p3', itemKey: (await find('p3', text)).key, after: [{ projectId: scope, itemKey: key }], source: 'cli' });
  const state = async (text: string) => { const { lists, resolutions, targets } = await prerequisiteLists(vault, ['hub', 'p2', 'p3', UNASSIGNED_SCOPE]); return prerequisiteState((await find('p3', text)).after!.items[0]!, lists, resolutions, targets); };
  // 統合元のAIの行を待つ項目。その行を別のプロジェクトの行動として引き取ってから統合する。
  const ai = await find('p2', TEXT);
  await wait('経費を締める', 'p2', ai.key);
  await capture(config, { source: 'cli', kind: 'action', project: 'p3', occurredAt: new Date().toISOString(), text: TEXT, meta: { action_from_input: ai.input_id, action_from_text: ai.text, action_from_key: ai.key } });
  await rebuildDashboard(config);
  await mergeProjects(config, await merging());
  await rebuildDashboard(config);
  expect(await state('経費を締める')).toBe('open');
  // 統合している間に、統合先の一覧から選んだ行動を待つ項目。取り消すと行動は統合元へ戻る。
  await wait('領収書を送る', 'hub', (await find('hub', '銀行に電話する')).key);
  await unmergeProject(config, await merging());
  await rebuildDashboard(config);
  expect(await find('p2', '銀行に電話する')).toBeDefined();
  expect([await state('経費を締める'), await state('領収書を送る')]).toEqual(['open', 'open']);
});

test('AIの行を片付けたとき、同じ文面の行動の「取りかかり中」「頼まれたこと」を、その行の印として数えない', async () => {
  const { config, vault, today, row, own } = await twins(), ai = await row(false), at = new Date(Date.now() + 60_000).toISOString();
  await setItemProgress(config, { projectId: 'hub', itemKey: own, progress: { since: addDays(today, -20) }, source: 'cli' });
  await setItemPromise(config, { projectId: 'hub', itemKey: own, promise: { who: '佐藤', since: addDays(today, -3) }, source: 'cli' });
  const progress = (await readItemProgress(vault)).records, promises = (await readItemPromises(vault)).records;
  const of = (i: typeof ai) => ({ projectId: 'hub', itemKey: i.key, section: i.section, text: i.text, ...(i.action ? { inputId: i.input_id } : {}) });
  expect([progressBeforeResolution(progress, of(ai), at), promiseBeforeResolution(promises, of(ai), at)]).toEqual([undefined, undefined]);
  const action = await row(true);
  expect(progressBeforeResolution(progress, of(action), at)).toMatchObject({ since: addDays(today, -20) });
  expect(promiseBeforeResolution(promises, of(action), at)).toMatchObject({ who: '佐藤' });
});
