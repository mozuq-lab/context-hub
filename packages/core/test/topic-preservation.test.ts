import { rm } from 'node:fs/promises';
import { afterEach, expect, test } from 'vitest';
import { commitAssociationLocked, prepareAssociationLocked, runAssociation } from '../src/associations.js';
import { declineCandidates } from '../src/candidate-declines.js';
import { capture } from '../src/capture.js';
import { setClientPreferences } from '../src/client-preferences.js';
import { todayIn } from '../src/day-rule.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { addDays, setItemSchedule } from '../src/item-schedules.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { addProject, readProjects } from '../src/projects.js';
import { readTopicAssignments } from '../src/topic-projects.js';
import { rebuildUnassignedLocked } from '../src/unassigned-actions.js';
import { setup, parts, roots } from './topic-fixtures.js';

afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));

const projectId = UNASSIGNED_SCOPE, theater = { id: 'theater', title: '劇場' };
const occurredAt = '2026-01-02T02:00:00Z';
async function unassigned() {
  const fixture = await setup();
  const { vault, config } = fixture;
  await vault.withLock(() => rebuildUnassignedLocked(config, vault));
  const item = (await readNowItems(vault, projectId))!.items.find(i => i.text === parts[3])!;
  expect(item).toBeDefined();
  const target = { project_id: projectId, item_key: item.key };
  const check = async () => {
    await addProject(config, theater);
    await organize(config, new MockLlm(), { id: fixture.saved.inputId });
    expect((await readTopicAssignments(config)).map(t => t.owner)).toEqual(['wind', 'ship', null, null]);
    expect(await fixture.rows('theater')).toEqual([]);
  };
  return { ...fixture, item, target, check };
}

test.each(['完了', '見送り', '項目メモ', '今日', '持ち越し'] as const)('未所属で%sの操作がある提案を自動で移さない', async operation => {
  const { config, item, target, check } = await unassigned();
  if (operation === '完了') await setItemResolution(config, { projectId, itemKey: item.key, action: 'resolve', source: 'cli' });
  else if (operation === '見送り') await declineCandidates(config, { action: 'decline', candidates: [target], source: 'cli' });
  else if (operation === '項目メモ') await capture(config, { source: 'cli', text: '色は相談済み', aboutItem: item.key, occurredAt });
  else {
    const pick = { ...target, text: item.text };
    const value = { date: todayIn(config), picks: operation === '今日' ? [pick] : [], carry: operation === '今日' ? [] : [pick] };
    const groups = { [operation === '今日' ? 'today' : 'today_all']: { updated_at: occurredAt, value } };
    await setClientPreferences(config, { payload: { schema_version: 1, device: 'sample', groups }, source: 'flutter', sourceEventId: 'REQ-1' });
  }
  await check();
});

test('未所属の提案を本人が引き取り期日を付けたら、元の提案を新しいプロジェクトに再掲しない', async () => {
  const { config, vault, item, check } = await unassigned();
  await capture(config, { kind: 'action', source: 'cli', text: '看板を描く', occurredAt,
    meta: { action_from_input: item.input_id, action_from_text: item.text, action_from_key: item.key } });
  const own = (await readNowItems(vault, projectId))!.items.find(i => i.action)!;
  const due = addDays(todayIn(config), 1);
  await setItemSchedule(config, { projectId, itemKey: own.key, due, reviewAfter: null, source: 'cli' });
  await check();
  expect((await readNowItems(vault, projectId))!.items).toMatchObject([{ key: own.key, schedule: { due } }]);
});

test('再関連付けの準備後に本人が片付けたら、確定時に取りやめる', async () => {
  const { config, vault, item } = await unassigned();
  await addProject(config, theater);
  const plan = await vault.withLock(async () => prepareAssociationLocked(config, vault, (await readEffectiveInputs(config))[0]!, await readProjects(config)));
  if (!('prompt' in plan)) throw new Error('再関連付けの準備がありません');
  const record = await runAssociation(config, new MockLlm(), plan);
  await setItemResolution(config, { projectId, itemKey: item.key, action: 'resolve', source: 'cli' });
  expect(await vault.withLock(() => commitAssociationLocked(config, vault, plan, record, { inboxUnchanged: true }))).toBeUndefined();
  expect((await readTopicAssignments(config)).at(-1)?.owner).toBeNull();
});

test('同じ原文でも操作した行だけを保護し、同文の別入力まで止めない', async () => {
  const { config, vault, item, rows } = await unassigned();
  const other = '劇場の床を磨く。';
  const quotes = [item.text, other];
  const saved = await capture(config, { source: 'cli', text: quotes.join('\n'), occurredAt });
  const response = JSON.stringify({ category: 'unclassified', summary: '準備', project_candidates: [], next_action_suggestions: [],
    extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null,
    segments: quotes.map((quote, part) => ({ part, quote, role: 'task_candidate' })) });
  await organize(config, new MockLlm([response]), { id: saved.inputId });
  await vault.withLock(() => rebuildUnassignedLocked(config, vault));
  const picked = (await readNowItems(vault, projectId))!.items.find(i => i.text === other)!;
  await setItemResolution(config, { projectId, itemKey: picked.key, action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId, itemKey: item.key, action: 'resolve', source: 'cli' });
  await addProject(config, theater);
  await organize(config, new MockLlm());
  expect(await rows('theater')).toEqual([item.text]);
  const moved = (await readTopicAssignments(config)).filter(t => t.owner === theater.id);
  expect(moved.map(t => t.source_ref.input_id)).toEqual([saved.inputId]);
});

test.each(['名前の補完', 'モデルの指定'] as const)('別の問いを外して読み直しても、未所属で完了した行を%sで再掲しない', async source => {
  const { config, vault, item, rows } = await unassigned();
  await setItemResolution(config, { projectId, itemKey: item.key, action: 'resolve', source: 'cli' });
  const question = (await readNowItems(vault, 'ship'))!.items.find(i => i.text === parts[1])!;
  await setItemResolution(config, { projectId: 'ship', itemKey: question.key, action: 'exclude', reason: 'misread', source: 'cli' });
  await addProject(config, theater);
  const response = JSON.stringify({ category: 'unclassified', summary: '準備', project_candidates: [], next_action_suggestions: [],
    extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null,
    segments: [{ part: 3, quote: parts[3], role: 'task_candidate', ...(source === 'モデルの指定' ? { project_candidates: [theater.id] } : {}) },
      { part: 0, quote: parts[0], role: 'task_candidate' }] });
  expect(await organize(config, new MockLlm([response]))).toMatchObject({ reread: 1, failed: 0 });
  expect(await rows('theater')).toEqual([]);
  expect(await rows('wind')).toEqual([parts[0]]);
  expect((await readTopicAssignments(config)).map(t => t.owner)).toEqual([null, 'wind']);
  expect((await readNowItems(vault, projectId))!.items).toMatchObject([{ key: item.key, resolution: { source: 'cli' } }]);
});
