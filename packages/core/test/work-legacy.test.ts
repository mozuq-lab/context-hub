import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { moveAction } from '../src/action-moves.js';
import { addProject } from '../src/projects.js';
import { setClientPreferences } from '../src/client-preferences.js';
import { setDayClose } from '../src/day-closes.js';
import { setDecisionMark } from '../src/decisions.js';
import { setItemOptions } from '../src/item-options.js';
import { itemKey, readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, setItemSchedule } from '../src/item-schedules.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { setItemWait } from '../src/item-waits.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { todayIn } from '../src/day-rule.js';
import { hash } from '../src/storage.js';
import { readLegacyWork } from '../src/work/legacy.js';
import { itemSchema, pickSchema } from '../src/work/model.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const workId = (input: string) => 'WI-' + input.slice(3);
const source = 'cli';
async function fixture() {
  const { config, vault } = await workflowSetup(roots), today = todayIn(config), occurredAt = new Date().toISOString();
  await addProject(config, { id: 'hub', title: '展示会' });
  const add = async (text: string, question = false) => {
    const { inputId } = await capture(config, { source, kind: 'action', project: 'hub', text, occurredAt, ...(question ? { meta: { action_section: 'open' } } : {}) });
    return { inputId, key: itemKey('hub', question ? 'open' : 'next', inputId, text), id: workId(inputId) };
  };
  const read = () => readLegacyWork(config);
  return { config, vault, today, occurredAt, read, add };
}

test('T11・T14 訂正・移動後も元の行動IDと印、今日の順を保つ。同じ文の別件はまとめない', async () => {
  const { config, today, occurredAt, add, read } = await fixture();
  const first = await add('会場を確認する'), second = await add('会場を確認する');
  await setItemWait(config, { source, projectId: 'hub', itemKey: first.key, waiting: { since: today, who: '個人用の相手名' } });
  await setItemSchedule(config, { projectId: 'hub', itemKey: first.key, due: today, reviewAfter: null, source });
  const correction = await correctInput(config, first.inputId, { source, occurredAt, text: '次の会場を確認する' });
  const corrected = itemKey('hub', 'next', first.inputId, '次の会場を確認する');
  const moved = await moveAction(config, { source, sourceEventId: 'move', from: 'hub', to: UNASSIGNED_SCOPE, itemKey: corrected, occurredAt });
  await setClientPreferences(config, { source, sourceEventId: 'select', payload: { schema_version: 1, device: 'sample', groups: { today_all: {
    updated_at: occurredAt, value: { date: today, picks: [second.key, first.key, hash('move')].map(item_key => ({ project_id: 'hub', item_key, text: '選択の控え' })) },
  } } } });
  const result = await read();
  expect(result).toEqual(await read());
  expect(result.items).toHaveLength(2);
  const item = itemSchema.parse(result.items.find(i => i.item_id === first.id));
  expect(item).toMatchObject({ legacy: true, kind: 'task', project_id: null, text: '次の会場を確認する', due: today, state: 'open' });
  expect(item.legacy_keys).toEqual(expect.arrayContaining([first.key, corrected, moved.itemKey, hash('move')]));
  expect(item.sources).toContainEqual(expect.objectContaining({ input_id: first.inputId, revision: correction.inputId }));
  expect(item.marks).toEqual(expect.arrayContaining(['schedule', 'wait']));
  expect(result.picks.map(p => pickSchema.parse(p).item_id)).toEqual([second.id, first.id]);
  expect(JSON.stringify(result)).not.toContain('個人用の相手名');
});

test('T08・T14 本人の問い、選んだ結論、直接書いた結論、旧判断、単なる解決を区別する', async () => {
  const { config, read, add } = await fixture();
  const choice = await add('日程はいつにするか', true), other = await add('場所はどこにするか', true);
  const old = await add('参加方法をどうするか', true), plain = await add('どこまで公開するか', true);
  const resolve = (itemKey: string, decision?: { chosen: string } | { decided: string }) =>
    setItemResolution(config, { projectId: 'hub', itemKey, source, action: 'resolve', decision });
  await setItemOptions(config, { source, projectId: 'hub', itemKey: choice.key, options: [{ label: '土曜' }, { label: '日曜' }] });
  await resolve(choice.key, { chosen: '日曜' });
  await resolve(other.key, { decided: '会議室' });
  const { resolutionId } = await resolve(old.key);
  await setDecisionMark(config, { source, projectId: 'hub', resolutionId, action: 'include' });
  await resolve(plain.key);
  const { items, judgments } = await read();
  expect(items.every(i => i.kind === 'question')).toBe(true);
  expect(items.filter(i => i.state === 'decided').map(i => i.item_id).sort()).toEqual([choice.id, other.id].sort());
  expect(items.filter(i => i.state === 'closed')).toHaveLength(2);
  expect(judgments).toHaveLength(3);
  expect(judgments.find(j => j.item_id === choice.id)).toMatchObject({ conclusion: '日曜', alternatives: ['土曜'], state: 'active' });
  expect(judgments.find(j => j.item_id === other.id)).toMatchObject({ conclusion: '会議室', state: 'active' });
  const previous = judgments.find(j => j.item_id === old.id);
  expect(previous).toMatchObject({ resolution_id: resolutionId, state: 'legacy' });
  expect(previous?.conclusion).toBeUndefined();
  await setItemResolution(config, { source, projectId: 'hub', itemKey: other.key, action: 'reopen' });
  const reopened = await read();
  expect(reopened.judgments.find(j => j.item_id === other.id)?.state).toBe('withdrawn');
  expect(reopened.items.find(i => i.item_id === other.id)?.state).toBe('open');
});

test('T03・T12 定例の完了は選んだ回だけを外し、次の回を選び直せる', async () => {
  const { config, add, read, today, occurredAt } = await fixture();
  const first = await add('植木を確認する'), second = await add('水を用意する');
  const select = async (due: string) => setClientPreferences(config, { source, sourceEventId: due, payload: { schema_version: 1, device: 'sample', groups: {
    today_all: { updated_at: new Date().toISOString(), value: { date: today, picks: [
      { project_id: 'hub', item_key: first.key, text: '内容', due }, { project_id: 'hub', item_key: second.key, text: '内容' }] } },
  } } });
  await setItemSchedule(config, { source, projectId: 'hub', itemKey: first.key, due: today, reviewAfter: null, repeat: { unit: 'day', every: 1 } });
  await select(today);
  await completeOccurrence(config, { source, projectId: 'hub', itemKey: first.key, action: 'done', due: today, now: new Date(occurredAt) });
  const round = await read(), next = addDays(today, 1);
  expect(round.items.find(i => i.item_id === first.id)).toMatchObject({ state: 'open', completed_dates: [today], due: next, repeat: { unit: 'day', every: 1 } });
  expect(round.picks.map(p => p.item_id)).toEqual([second.id]);
  await select(next);
  await setItemResolution(config, { source, projectId: 'hub', itemKey: second.key, action: 'resolve' });
  expect((await read()).picks).toEqual([{ item_id: first.id, day: today, due: next }]);
  await setItemResolution(config, { source, projectId: 'hub', itemKey: second.key, action: 'reopen' });
  expect((await read()).picks.map(p => p.item_id)).toEqual([first.id]);
});

test('T12 今日の共有は旧版の締めと新版の「明日も」を区別する', async () => {
  const { config, add, read, today, occurredAt } = await fixture(), date = addDays(today, -1);
  const items = [await add('準備'), await add('受付'), await add('片付け'), await add('返却')];
  const picks = items.map(({ key }) => ({ project_id: 'hub', item_key: key, text: '内容' }));
  await setClientPreferences(config, { source, sourceEventId: 'legacy', payload: { schema_version: 1, device: 'sample', groups: {
    today: { updated_at: occurredAt, value: { date, picks: picks.slice(0, 2) } },
  } } });
  await setDayClose(config, { action: 'close', on: date, source, note: null });
  expect((await read()).picks.map(p => p.item_id)).toEqual(items.slice(0, 2).map(i => i.id));
  await setClientPreferences(config, { source, sourceEventId: 'all', payload: { schema_version: 1, device: 'sample', groups: {
    today_all: { updated_at: new Date().toISOString(), value: { date, picks: picks.map((p, i) => i === 3 ? { ...p, keep: true } : p) } },
  } } });
  const selected = (await read()).picks;
  expect(selected.filter(p => !p.carry)).toEqual([{ item_id: items[3]!.id, day: today }]);
  expect(selected.filter(p => p.carry).map(p => p.item_id)).toEqual(items.slice(0, 3).map(i => i.id));
  const later = await readLegacyWork(config, new Date(Date.parse(occurredAt) + 2 * 86_400_000));
  expect(later.picks.every(p => p.carry)).toBe(true);
});

test('T14 期日だけを付けたAIの行を本人の仕事にせず、引き取ったときだけ原文に結ぶ', async () => {
  const { config, vault, read, today, occurredAt } = await fixture();
  const original = await capture(config, { source: 'file', project: 'hub', occurredAt, kind: 'work-summary', tool: 'sample-ai',
    text: '## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n- どこで配るか' });
  await organize(config, new MockLlm());
  const target = (await readNowItems(vault, 'hub'))!.items.find(i => i.section === 'next')!;
  await setItemSchedule(config, { source, projectId: 'hub', itemKey: target.key, due: today, reviewAfter: null });
  const before = await read();
  expect(before.items).toEqual([]);
  expect(before.tracked).toContainEqual(expect.objectContaining({ item_key: target.key, due: today }));
  const action = await capture(config, { source, kind: 'action', text: '説明を書く', occurredAt, meta: {
    action_from_key: target.key, action_from_text: target.text, action_from_input: original.inputId,
  } });
  const after = await read();
  expect(after.items).toHaveLength(1);
  expect(after.items[0]).toMatchObject({ item_id: workId(action.inputId), kind: 'task', due: today });
  expect(after.items[0]!.legacy_keys).toContain(target.key);
  expect(after.items[0]!.sources).toContainEqual(expect.objectContaining({ input_id: original.inputId }));
  expect(after.tracked).toEqual([]);
});

test('未所属へ移した前提条件と訂正前の項目メモは本人の項目IDをたどる。印の解除は維持する', async () => {
  const { config, read, add, occurredAt, today } = await fixture();
  const first = await add('案内を用意する'), second = await add('案内を配る');
  await setItemBlocks(config, { source, projectId: 'hub', itemKey: second.key, after: [{ projectId: 'hub', itemKey: first.key }] });
  await capture(config, { source, occurredAt, text: '項目の補足', aboutItem: second.key, project: 'hub' });
  await setItemSchedule(config, { source, projectId: 'hub', itemKey: second.key, due: today, reviewAfter: null });
  await correctInput(config, second.inputId, { source, occurredAt, text: '案内を配布する' });
  await setItemSchedule(config, { source, projectId: 'hub', itemKey: itemKey('hub', 'next', second.inputId, '案内を配布する'), due: null, reviewAfter: null });
  await moveAction(config, { source, occurredAt, from: 'hub', itemKey: first.key, to: UNASSIGNED_SCOPE });
  const item = (await read()).items.find(i => i.item_id === second.id)!;
  expect(item.marks).toEqual(expect.arrayContaining(['notes', 'blocks']));
  expect(item.prerequisites).toEqual([first.id]);
  expect(item.marks).not.toContain('schedule');
  expect(item.due).toBeUndefined();
});

test('未所属へ移した行動には移動前の前提条件を復活させない', async () => {
  const { config, read, add, occurredAt } = await fixture();
  const first = await add('写真を選ぶ'), second = await add('写真を配る');
  await setItemBlocks(config, { source, projectId: 'hub', itemKey: second.key, after: [{ projectId: 'hub', itemKey: first.key }] });
  await moveAction(config, { source, occurredAt, from: 'hub', itemKey: second.key, to: UNASSIGNED_SCOPE });
  const item = (await read()).items.find(i => i.item_id === second.id)!;
  expect(item.marks).not.toContain('blocks');
  expect(item.prerequisites).toBeUndefined();
});

test('AIの問いに並べた選択肢は、引き取った行動へ移さない', async () => {
  const { config, vault, read, occurredAt } = await fixture();
  const original = await capture(config, { source: 'file', project: 'hub', occurredAt, kind: 'work-summary', tool: 'sample-ai',
    text: '## 未解決\n- どこで配るか' });
  await organize(config, new MockLlm());
  const target = (await readNowItems(vault, 'hub'))!.items.find(i => i.section === 'open')!;
  await setItemOptions(config, { source, itemKey: target.key, projectId: 'hub', options: [{ label: '受付' }, { label: '会場' }] });
  await capture(config, { source, kind: 'action', text: '配る場所を確認する', project: 'hub', occurredAt, meta: {
    action_from_key: target.key, action_from_text: target.text, action_from_input: original.inputId,
  } });
  const { items } = await read();
  expect(items).toHaveLength(1);
  expect(items[0]!.marks).not.toContain('options');
  expect(items[0]!.options).toBeUndefined();
});
