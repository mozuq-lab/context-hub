import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm } from '../src/llm.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { readReferenceIndex } from '../src/references.js';
import { setReferenceMark } from '../src/reference-marks.js';
import { addProject } from '../src/projects.js';
import { readNowItems, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { find } from '../src/retrieve.js';
import { ingest } from '../src/intake.js';
import { askSourcesFrom } from '../src/ask.js';
import { synthesisCandidates } from '../src/synthesis-prompt.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const reference = { reference: true, reference_only: true };
const at = '2026-10-04T00:00:00Z';

test('T05 複数の開発先を含む週報と比較資料は各1件。検索と参照ができ、整理・再関連付け・別のモデルへの送信はない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const ids = ['alfa', 'beta', 'gamma', 'delta', 'echo'];
  for (const id of ids) await addProject(config, { id, title: id });
  const model = new MockLlm(), calls = vi.spyOn(model, 'complete');
  await packet(config, { ...reference, reference_title: '開発週報' }, ids.map(id => id + ' の配布を準備する。いつ公開するか？').join('\n'));
  await packet(config, { ...reference, project: 'beta' }, '比較報告。alfa と beta のどちらを選ぶか。調べてまとめる');
  expect((await runCycle(config, model)).intake.accepted).toBe(2);
  const inputs = await readInputs(config);
  expect(inputs).toHaveLength(2);
  const report = inputs.find(i => i.project === 'beta')!, weekly = inputs.find(i => !i.project)!;
  expect((await readReferenceIndex(vault))!.entries).toHaveLength(2);
  expect(await find(config, '配布を準備', { kinds: ['reference'] })).toContain(weekly.id);
  expect(await find(config, '比較報告', { kinds: ['reference'], project: 'beta' })).toContain(report.id);
  expect(await vault.read('10_projects/beta/REFERENCES.md')).toContain(report.id);
  await addProject(config, { id: 'zeta', title: '新しい配布' });
  await runCycle(config, model);
  expect(calls).not.toHaveBeenCalled();
  const units = await readEffectiveInputs(config);
  expect(askSourcesFrom(units, config)).toEqual([]);
  expect(synthesisCandidates(config, units, [])).toEqual([]);
  for (const id of [...ids, UNASSIGNED_SCOPE]) expect((await readNowItems(vault, id))?.items ?? []).toEqual([]);
  for (const dir of ['90_system/project-candidates', '90_system/candidates', '20_ideas']) expect(await vault.files(dir)).toEqual([]);
});

test('訂正と資料棚からの除外、続きの整理でも資料本文をモデルに混ぜない', async () => {
  const { config } = await workflowSetup(roots);
  const ref = await capture(config, { source: 'cli', occurredAt: at, text: '特別な資料の本文', reference: true });
  await correctInput(config, ref.inputId, { source: 'cli', occurredAt: at, text: '特別な資料の訂正' });
  await setReferenceMark(config, { source: 'cli', inputId: ref.inputId, action: 'remove' });
  await capture(config, { source: 'cli', occurredAt: at, continues: ref.inputId, text: '別のメモ' });
  const model = new MockLlm(), calls = vi.spyOn(model, 'complete');
  await runCycle(config, model);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(calls.mock.calls[0]![0]).not.toContain('特別な資料');
});

test('T15 資料専用の依頼は用途の矛盾や秘密情報を含めば保存しない', async () => {
  const { config } = await workflowSetup(roots);
  await packet(config, { reference_only: true });
  await packet(config, { ...reference, kind: 'work-summary' });
  await packet(config, { ...reference, research: true });
  await packet(config, reference, 'password=example123');
  expect((await ingest(config)).accepted).toBe(0);
  expect(await readInputs(config)).toEqual([]);
});

test('T18 資料化で全関連先から未採用の行と方針の候補を外し、本人の行動は保持する。棚から外しても復活しない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const ids = ['alfa', 'beta'];
  for (const id of ids) await addProject(config, { id, title: id });
  const input = await capture(config, { source: 'cli', occurredAt: at, text: '包装の紙を選ぶ。今後は再生紙を優先する。' });
  const task = await capture(config, { source: 'cli', occurredAt: at, text: '包装の紙を選ぶ', kind: 'action', project: 'alfa' });
  const llm = new MockLlm([{ category: 'decision-candidate', summary: '用紙', project_candidates: ids.map(id => ({ id, confidence: 1 })),
    next_action_suggestions: ['包装の紙を選ぶ'], extracted: { next: [], current: [], open: [{ text: '用紙の選択', status: 'proposal' }] },
    knowledge_candidate: { kind: 'decision', claim: '再生紙を優先する', rationale: '今後の方針' }, new_project_hint: null }]);
  const { readReviewCandidates } = await import('../src/candidate-review.js');
  await runCycle(config, llm);
  expect((await readReviewCandidates(config)).filter(c => c.status === 'pending')).toHaveLength(1);
  const own = (await readNowItems(vault, 'alfa'))!.items.find(i => i.input_id === task.inputId);
  expect(own).toBeDefined();
  for (const id of ids) expect((await readNowItems(vault, id))!.items.some(i => i.input_id === input.inputId)).toBe(true);
  for (const action of ['add', 'remove'] as const) {
    await setReferenceMark(config, { source: 'cli', inputId: input.inputId, action });
    for (const id of ids) expect((await readNowItems(vault, id))!.items.some(i => i.input_id === input.inputId)).toBe(false);
    expect((await readNowItems(vault, 'alfa'))!.items).toContainEqual(own);
    expect((await readReviewCandidates(config)).filter(c => c.status === 'pending')).toEqual([]);
  }
});

test('通常メモの受付IDを資料として再利用しても、既存の記録を変えない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const req = { source: 'test', sourceEventId: 'one', text: '封筒の用紙を選ぶ', occurredAt: at };
  await capture(config, req);
  await expect(capture(config, { ...req, reference: true })).rejects.toThrow('event-conflict');
  expect(await vault.files('90_system/reference-marks')).toEqual([]);
});

test('前のメモから指定先を引き継いだ資料を再送しても、同じ1件を返す', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'alfa', title: '会場' });
  const parent = await capture(config, { source: 'cli', text: '展示会', project: 'alfa', occurredAt: at });
  const req = { source: 'test', sourceEventId: 'ref', text: '会場の見本', occurredAt: at, continues: parent.inputId, reference: true };
  const saved = await capture(config, req);
  expect(await capture(config, req)).toMatchObject({ inputId: saved.inputId, deduped: true });
  await expect(capture(config, { ...req, project: 'elsewhere' })).rejects.toThrow('event-conflict');
  await expect(capture(config, { ...req, reference: undefined })).rejects.toThrow('event-conflict');
});

test('訂正を指して指定先を引き継いだ資料は、再送でも元のメモにつなぐ', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'alfa', title: '会場' });
  const parent = await capture(config, { source: 'cli', text: '展示会', project: 'alfa', occurredAt: at });
  const correction = await correctInput(config, parent.inputId, { source: 'cli', text: '春の展示会', occurredAt: at });
  const req = { source: 'test', sourceEventId: 'ref', text: '会場の見本', occurredAt: at, continues: correction.inputId, reference: true };
  const saved = await capture(config, req);
  expect(await capture(config, req)).toMatchObject({ inputId: saved.inputId, deduped: true });
  expect(await readInputs(config)).toContainEqual(expect.objectContaining({ id: saved.inputId, project: 'alfa', continues_input_id: parent.inputId }));
});

test('同じプロジェクトでも別のメモの続きとして資料の受付IDを再利用できない', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'alfa', title: '会場' });
  const first = await capture(config, { source: 'cli', text: '春の展示会', project: 'alfa', occurredAt: at });
  const second = await capture(config, { source: 'cli', text: '秋の展示会', project: 'alfa', occurredAt: at });
  const req = { source: 'test', sourceEventId: 'ref', text: '会場の見本', occurredAt: at, project: 'alfa', continues: first.inputId, reference: true };
  await capture(config, req);
  await expect(capture(config, { ...req, continues: second.inputId })).rejects.toThrow('event-conflict');
  await expect(capture(config, { ...req, continues: undefined })).rejects.toThrow('event-conflict');
});

test('前のメモが資料の保存後に届いても、再送ではつながず初回の資料を返す', async () => {
  const { config, vault } = await workflowSetup(roots);
  const remote = await workflowSetup(roots);
  const parent = await capture(remote.config, { source: 'cli', text: '春の展示会', occurredAt: at });
  const req = { source: 'test', sourceEventId: 'ref', text: '会場の見本', occurredAt: at, continues: parent.inputId, reference: true };
  const saved = await capture(config, req);
  await vault.create(parent.path, (await remote.vault.read(parent.path))!);
  expect(await capture(config, req)).toMatchObject({ inputId: saved.inputId, deduped: true });
  const inputs = await readInputs(config);
  expect(inputs).toHaveLength(2);
  expect(inputs.find(i => i.id === saved.inputId)!.continues_input_id).toBeUndefined();
  await expect(capture(config, { ...req, continues: 'IN-01JZ0000000000000000000000' })).rejects.toThrow('event-conflict');
  await expect(capture(config, { ...req, continues: undefined })).rejects.toThrow('event-conflict');
});
