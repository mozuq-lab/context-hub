import { rm } from 'node:fs/promises';
import { afterEach, expect, test } from 'vitest';
import { workflowSetup } from './workflow-fixtures.js';
import { declineCandidates } from '../src/candidate-declines.js';
import { capture } from '../src/capture.js';
import { setClientPreferences } from '../src/client-preferences.js';
import { todayIn } from '../src/day-rule.js';
import { setDecisionMark } from '../src/decisions.js';
import { setItemDelegation } from '../src/item-delegations.js';
import { setItemOptions } from '../src/item-options.js';
import { itemKey, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, setItemSchedule } from '../src/item-schedules.js';
import { setItemWait } from '../src/item-waits.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { addProject } from '../src/projects.js';
import { applyWork, readWork } from '../src/work/service.js';
import { migrateWork, previewMigration } from '../src/work/migration.js';
import { convertLegacy } from '../src/work/conversion.js';
import { readLegacyWork } from '../src/work/legacy.js';
import { decisionSchema, emptyState, itemSchema } from '../src/work/model.js';
import { transition } from '../src/work/lifecycle.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const source = 'cli', projectId = 'hub';
async function setup() {
  const { config, vault } = await workflowSetup(roots), today = todayIn(config), occurredAt = new Date().toISOString();
  await addProject(config, { id: projectId, title: '会場の準備' });
  const add = async (text: string, question = false) => {
    const { inputId } = await capture(config, { source, kind: 'action', project: projectId, text, occurredAt,
      ...(question && { meta: { action_section: 'open' } }) });
    return { id: 'WI-' + inputId.slice(3), inputId, key: itemKey(projectId, question ? 'open' : 'next', inputId, text) };
  };
  return { config, vault, today, occurredAt, add };
}

test('T14 同文の別件・今日の順・期日・委任と待ち相手を保ち、元データにも差分の説明にも本人の補足を書かない', async () => {
  const { config, add, today, occurredAt } = await setup();
  const a = await add('案内を作る'), b = await add('案内を作る');
  const delegation = { since: today, to: '架空の作業係', note: '個人用の補足' };
  await setItemDelegation(config, { projectId, source, itemKey: a.key, delegation });
  await setItemWait(config, { projectId, source, itemKey: b.key, waiting: { since: today, who: '架空の受付係' } });
  await setItemSchedule(config, { projectId, source, itemKey: a.key, due: today, reviewAfter: null });
  await setClientPreferences(config, { source, sourceEventId: 'picks', payload: { schema_version: 1, device: 'sample', groups: { today_all: {
    updated_at: occurredAt, value: { date: today, picks: [b.key, a.key].map(item_key => ({ item_key, project_id: projectId, text: '案内を作る' })) },
  } } } });
  const original = await readLegacyWork(config), before = structuredClone(original), initial = emptyState();
  const plan = await convertLegacy(config, original, initial);
  expect(plan).toEqual(await convertLegacy(config, await readLegacyWork(config), emptyState()));
  expect(original).toEqual(before);
  expect(initial).toEqual(emptyState());
  expect(plan.conflicts).toEqual([]);
  expect(plan.warnings.join()).toContain(a.id);
  expect(plan.warnings.join()).toContain(b.id);
  expect(plan.legacy.items).toEqual([]);
  expect(plan.legacy.picks).toEqual([]);
  expect(plan.state.items).toHaveLength(2);
  const item = itemSchema.parse(plan.state.items.find(i => i.item_id === a.id));
  expect(item).toMatchObject({ due: today, delegated_to: delegation.to, legacy_marks: { delegation } });
  expect(item.legacy).toBeUndefined();
  expect(plan.state.items.find(i => i.item_id === b.id)?.waiting_for).toBe('架空の受付係');
  expect(plan.mapping).toContainEqual(expect.objectContaining({ item_key: a.key, item_id: a.id }));
  expect(plan.state.picks.map(i => i.item_id)).toEqual([b.id, a.id]);
  expect(JSON.stringify([original, plan.mapping, plan.warnings, plan.exclusions])).not.toMatch(/作業係|受付係|個人用の補足/);
  const retry = await convertLegacy(config, original, plan.state);
  expect(retry.state).toEqual(plan.state);
  expect(retry.conflicts).toEqual([]);
  transition(plan.state, { action: 'complete', item_id: a.id, expected_revision: 1 }, today);
  const changed = await convertLegacy(config, original, plan.state);
  expect(changed.conflicts.join()).toContain(a.id);
  expect(changed.state).toEqual(plan.state);
});

test('選択肢の結論と決め直しを系列にし、結論を伴わない旧判断と単なる解決を決定として数えない', async () => {
  const { config, add, today } = await setup();
  const choice = await add('曜日はどうするか', true), old = await add('受付の方法は', true), plain = await add('資料はどうするか', true);
  const target = { source, projectId, itemKey: choice.key };
  await setItemOptions(config, { ...target, options: [{ label: '土曜' }, { label: '日曜' }] });
  const first = await setItemResolution(config, { ...target, action: 'resolve', decision: { chosen: '日曜', reason: '時間に余裕がある' } });
  await setItemResolution(config, { ...target, action: 'reopen' });
  const second = await setItemResolution(config, { ...target, action: 'resolve', decision: { decided: '土曜' } });
  const { resolutionId } = await setItemResolution(config, { source, projectId, itemKey: old.key, action: 'resolve' });
  await setDecisionMark(config, { source, projectId, resolutionId, action: 'include' });
  await setItemResolution(config, { source, projectId, itemKey: plain.key, action: 'resolve' });
  const { state, legacy, mapping, conflicts } = await convertLegacy(config, await readLegacyWork(config), emptyState());
  expect(conflicts).toEqual([]);
  expect(legacy.judgments.map(j => j.resolution_id)).toEqual([resolutionId]);
  expect(state.items.filter(i => i.state === 'closed').map(i => i.item_id).sort()).toEqual([old.id, plain.id].sort());
  const previous = 'WD-' + first.resolutionId.slice(4), latest = 'WD-' + second.resolutionId.slice(4);
  const decisions = state.decisions.map(d => decisionSchema.parse(d));
  expect(decisions).toHaveLength(2);
  expect(decisions.find(d => d.decision_id === previous)).toMatchObject({ conclusion: '日曜', reason: '時間に余裕がある',
    alternatives: ['土曜'], state: 'superseded', legacy_judgment: { question: '曜日はどうするか', decided_on: today } });
  expect(decisions.find(d => d.decision_id === latest)).toMatchObject({ conclusion: '土曜', state: 'active', previous_id: previous });
  expect(state.series).toEqual([expect.objectContaining({ head_id: latest, revision: 2 })]);
  expect(mapping).toContainEqual(expect.objectContaining({ resolution_id: second.resolutionId, decision_id: latest, item_id: choice.id }));
  transition(state, { action: 'reconsider', decision_id: latest, expected_series_revision: 2 }, today);
  expect(state.items.find(i => i.base_decision_id === latest)?.state).toBe('open');
});

test('採用した行だけを本人の行動にし、印だけの読み取りは期日付きで残す。定例の見送りを完了にしない', async () => {
  const { config, vault, today, occurredAt, add } = await setup();
  const round = await add('在庫を確認する');
  await setItemSchedule(config, { source, projectId, itemKey: round.key, due: today, reviewAfter: null, repeat: { unit: 'day', every: 1 } });
  await completeOccurrence(config, { source, projectId, itemKey: round.key, action: 'skip', due: today });
  const memo = await capture(config, { source: 'file', project: projectId, kind: 'work-summary', tool: 'sample-ai', occurredAt,
    text: '## 次の一手\n- [確認済み] 会場を下見する\n## 未解決\n- 誰が担当するか' });
  await organize(config, new MockLlm());
  const rows = (await readNowItems(vault, projectId))!.items.filter(i => i.input_id === memo.inputId);
  const taken = rows.find(i => i.section === 'next')!, unknown = rows.find(i => i.section === 'open')!;
  await setItemSchedule(config, { projectId, source, itemKey: unknown.key, due: today, reviewAfter: null });
  await capture(config, { source, kind: 'action', text: '会場を下見する', occurredAt, meta: {
    action_from_key: taken.key, action_from_text: taken.text, action_from_input: taken.input_id,
  } });
  const plan = await convertLegacy(config, await readLegacyWork(config), emptyState());
  expect(plan.conflicts).toEqual([]);
  expect(plan.state.items).toHaveLength(2);
  const item = plan.state.items.find(i => i.item_id === round.id)!;
  expect(item.due).toBe(addDays(today, 1));
  expect(item.completed_dates).toBeUndefined();
  expect(item.legacy_marks).toMatchObject({ occurrences: [expect.objectContaining({ due: today, action: 'skip' })] });
  expect(plan.state.items.find(i => i.legacy_keys.includes(taken.key))!.sources[0]!.input_id).toBe(memo.inputId);
  expect(plan.legacy.tracked).toContainEqual(expect.objectContaining({ due: today, item_key: unknown.key }));
  expect(plan.legacy.handled_keys).toEqual(expect.arrayContaining([taken.key, unknown.key]));
  expect(plan.exclusions.join()).toContain(unknown.key);
});

test('見送りを保持し、対応先が複数ある旧キーは本人の選択を決め打ちせず競合にする', async () => {
  const { config, vault, occurredAt, add } = await setup();
  await capture(config, { source: 'file', project: projectId, kind: 'work-summary', tool: 'sample-ai', occurredAt,
    text: '## 未解決\n- チラシを配るか' });
  await organize(config, new MockLlm());
  const candidate = (await readNowItems(vault, projectId))!.items.find(i => i.section === 'open')!;
  await declineCandidates(config, { source, action: 'decline', candidates: [{ project_id: projectId, item_key: candidate.key }] });
  const a = await add('チラシを配る'), b = await add('掲示板の枠を決める');
  const legacy = await readLegacyWork(config);
  const current = emptyState();
  current.items.push({ item_id: 'WI-' + '0'.repeat(26), kind: 'task', text: '比較用の行動', revision: 1,
    project_id: null, state: 'open', sources: [], legacy_keys: [], marks: [] });
  current.replies.push({ state: 'linked', revision: 1, item_id: current.items[0]!.item_id, candidate: {
    candidate_id: 'CA-' + 'a'.repeat(64), kind: 'task', quote: '採用元', project_id: null, legacy_keys: [a.key],
    source_ref: { input_id: a.inputId, revision: a.inputId, start: 0, end: 3 },
  } });
  const plan = await convertLegacy(config, legacy, current);
  expect(plan.legacy.handled_keys).toContain(candidate.key);
  expect(plan.exclusions.join()).toContain(candidate.key);
  expect(plan.state.items.map(i => i.item_id)).toEqual(expect.arrayContaining([a.id, b.id]));
  expect(plan.state.replies).toEqual(current.replies);
  expect(plan.conflicts.join()).toContain(a.key);
});

test('AIの行だけを解決した旧報告は、本人の項目や結論にせず元の記録とともに履歴へ残す', async () => {
  const { config, vault, occurredAt } = await setup();
  await capture(config, { source: 'file', project: projectId, kind: 'work-summary', tool: 'sample-ai', occurredAt,
    text: '## 未解決\n- 来場者の人数は確定したか' });
  await organize(config, new MockLlm());
  const target = (await readNowItems(vault, projectId))!.items.find(i => i.section === 'open')!;
  const { resolutionId } = await setItemResolution(config, { projectId, source, itemKey: target.key, action: 'resolve' });
  const { state, legacy } = await convertLegacy(config, await readLegacyWork(config), emptyState());
  expect(state.items).toEqual([]);
  expect(state.decisions).toEqual([]);
  expect(legacy.judgments).toEqual([expect.objectContaining({ resolution_id: resolutionId, input_id: target.input_id,
    state: 'legacy', report: expect.objectContaining({ section: 'open', action: 'resolve',
      source_ref: expect.objectContaining({ input_id: target.input_id, revision: target.input_id }) }) })]);
});

test('同じ原文の異なる解決に本人が別の結論を記入できる。同じ解決には二重登録できない', async () => {
  const { config, vault, occurredAt } = await setup();
  await capture(config, { source: 'file', project: projectId, kind: 'work-summary', tool: 'sample-ai', occurredAt,
    text: '## 未解決\n- 時間は？\n- 人数は？\n\n時間は？ 人数は？' });
  await organize(config, new MockLlm());
  const targets = (await readNowItems(vault, projectId))!.items.filter(i => i.section === 'open');
  for (const i of targets) await setItemResolution(config, { projectId, source, itemKey: i.key, action: 'resolve' });
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  const { epoch } = await migrateWork(config, 'activate', plan, true);
  const { legacy } = await readWork(config);
  const [first, second] = legacy.judgments;
  const source_ref = first!.report!.source_ref!;
  expect(second!.report!.source_ref).toEqual(source_ref);
  const apply = (n: number, changes: object) => applyWork(config, 'REQ-' + String(n).padStart(32, '0'), {
    activation_epoch: epoch, action: 'record_decision', project_id: projectId, source_ref,
    legacy_resolution_id: first!.resolution_id, conclusion: '午前十時から', ...changes,
  });
  const saved = await apply(1, {});
  expect(await apply(1, {})).toEqual(saved);
  await expect(apply(2, { conclusion: '午前九時から' })).rejects.toMatchObject({ cause: 'conflict' });
  const next = { legacy_resolution_id: second!.resolution_id, conclusion: '十人' };
  await expect(apply(3, { ...next, project_id: null })).rejects.toMatchObject({ cause: 'source' });
  await expect(apply(4, { ...next, source_ref: { ...source_ref, end: source_ref.end - 1 } })).rejects.toMatchObject({ cause: 'source' });
  await expect(apply(5, { ...next, source_ref: undefined })).rejects.toMatchObject({ cause: 'source' });
  await apply(6, next);
  expect((await readWork(config)).decisions.map(d => d.legacy_resolution_id)).toEqual([first!.resolution_id, second!.resolution_id]);
});
