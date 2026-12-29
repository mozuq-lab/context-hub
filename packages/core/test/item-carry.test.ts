import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { moveAction } from '../src/action-moves.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { UNASSIGNED_SCOPE, readNowItems } from '../src/item-resolutions.js';
import { addDays, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemSteps } from '../src/item-steps.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { addProject } from '../src/projects.js';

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
  return { config, today, send, row, inputId, own };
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
