import { rm } from 'node:fs/promises';
import { afterEach, expect, test } from 'vitest';
import { addDays } from '../src/item-schedules.js';
import { todayIn } from '../src/day-rule.js';
import { ingest, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { applyWork, readWork, workByLegacyKey } from '../src/work/service.js';
import { readLedger } from '../src/work/ledger.js';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { roots, setup } from './topic-fixtures.js';

afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const req = (n: number) => 'REQ-' + String(n).padStart(32, '0');
const create = { action: 'create', kind: 'task', text: '展示を確認する', project_id: null };

test('T04 同じ提案を2台から採用しても、本人の項目と履歴は一つ。別の所属や受付IDの使い回しは拒否する', async () => {
  const { config, vault } = await setup();
  const c = (await readWork(config)).candidates.find(v => v.project_id === 'wind')!;
  const accept = { action: 'accept', candidate_id: c.candidate_id, revision_id: c.source_ref.revision,
    expected_revision: 0, project_id: 'wind', today: todayIn(config) };
  const results = await Promise.all([1, 2].map(n => applyWork(config, req(n), accept)));
  expect(results[0]!.item_id).toBe(results[1]!.item_id);
  expect(results.filter(r => !r.deduped)).toHaveLength(1);
  const state = await readWork(config);
  expect(state.items).toHaveLength(1);
  expect(state.picks.map(p => p.item_id)).toEqual([results[0]!.item_id]);
  expect(state.candidates.some(v => v.candidate_id === c.candidate_id)).toBe(false);
  expect(workByLegacyKey(state, c.legacy_keys[0]!)?.item_id).toBe(results[0]!.item_id);
  expect((await readLedger(vault)).history).toHaveLength(1);
  await expect(applyWork(config, req(3), { ...accept, project_id: 'ship' })).rejects.toMatchObject({ cause: 'conflict' });
  await expect(applyWork(config, req(1), create)).rejects.toMatchObject({ cause: 'conflict' });
  expect(await applyWork(config, req(1), accept)).toEqual(results[0]);
});

test('T11 採用した項目は見出し・所属・期日・本人の印を変更しても同じID。訂正した原文をたどれる', async () => {
  const { config, saved } = await setup();
  const c = (await readWork(config)).candidates[0]!;
  const { item_id } = await applyWork(config, req(1), { action: 'accept', candidate_id: c.candidate_id, revision_id: c.source_ref.revision,
    expected_revision: 0, project_id: 'wind' });
  const due = addDays(todayIn(config), 1);
  await applyWork(config, req(2), { action: 'edit', item_id, expected_revision: 1, text: '調整手順を確認', project_id: 'ship', marks: ['waiting'], due });
  const { correctInput } = await import('../src/corrections.js');
  await correctInput(config, saved.inputId, { text: '別の展示になった。', source: 'cli', occurredAt: new Date().toISOString() });
  const state = await readWork(config);
  expect(state.candidates).toEqual([]);
  expect(state.items[0]).toMatchObject({ item_id, revision: 2, due, text: '調整手順を確認', marks: ['waiting'], project_id: 'ship', sources: [c.source_ref] });
  expect(state.corrections).toEqual([expect.objectContaining({ input_id: saved.inputId, revision: c.source_ref.revision, latest_id: expect.not.stringMatching(saved.inputId) })]);
});

test('見送りを戻してから既存項目へ関連付ける。別の入力の同文や直接登録は消さない', async () => {
  const { config } = await setup();
  const first = await applyWork(config, req(1), create);
  expect((await applyWork(config, req(2), create)).item_id).not.toBe(first.item_id);
  const c = (await readWork(config)).candidates.find(c => c.kind === 'task')!;
  const target = { candidate_id: c.candidate_id, revision_id: c.source_ref.revision };
  await applyWork(config, req(3), { ...target, action: 'dismiss', expected_revision: 0 });
  expect((await readWork(config)).candidates).not.toContainEqual(c);
  await applyWork(config, req(4), { ...target, action: 'restore', expected_revision: 1 });
  expect((await readWork(config)).candidates).toContainEqual(c);
  await applyWork(config, req(5), { ...target, action: 'link', expected_revision: 2, item_id: first.item_id, expected_item_revision: 1 });
  const state = await readWork(config);
  expect(state.items).toHaveLength(2);
  expect(state.items[0]!.sources).toEqual([c.source_ref]);
});

test('T15 既存の受付で本人確認と形式を検証し、不明な操作や古い版を拒否する', async () => {
  const { config } = await workflowSetup(roots);
  expect(intakeFeatures(config).work).toMatchObject({ version: 1, comparison: true });
  const fields = { operation: 'work-change', confirmed: true, version: 1 };
  await packet(config, fields, JSON.stringify(create));
  expect((await ingest(config)).accepted).toBe(1);
  const ack = (await readIntakeReceipts(config))[0]!;
  expect(ack.operation).toBe('work-change');
  const item_id = (await readWork(config)).items[0]!.item_id;
  await packet(config, { ...fields, confirmed: false }, JSON.stringify(create));
  await packet(config, fields, JSON.stringify({ action: 'edit', item_id, expected_revision: 7, project_id: null }));
  await packet(config, fields, JSON.stringify({ action: 'edit', item_id, text: '古い端末' }));
  await packet(config, fields, JSON.stringify({ ...create, state: 'completed' }));
  expect((await ingest(config)).rejected).toBe(4);
  expect((await readWork(config)).items).toHaveLength(1);
});

test('T13 確定後に受領記録が届かなくても再送で操作を重ねない。記録の抜けは空に戻さない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const saved = await applyWork(config, req(1), create);
  await applyWork(config, req(2), create);
  expect(await applyWork(config, req(1), create)).toEqual(saved);
  const first = (await vault.files('90_system/work/commits')).find(p => p.includes(req(1)))!;
  await vault.remove(first);
  await expect(readWork(config)).rejects.toThrow();
});

test('採用直前に種類を直せる。空の編集と未選択の解除では本人項目の版を進めない', async () => {
  const { config } = await setup();
  const c = (await readWork(config)).candidates.find(c => c.kind === 'task')!;
  const { item_id } = await applyWork(config, req(1), { action: 'accept', candidate_id: c.candidate_id,
    revision_id: c.source_ref.revision, expected_revision: 0, kind: 'question', project_id: null });
  const target = { item_id, expected_revision: 1 };
  await expect(applyWork(config, req(2), { action: 'edit', ...target })).rejects.toMatchObject({ cause: 'invalid' });
  await expect(applyWork(config, req(3), { action: 'unselect', day: todayIn(config), ...target })).rejects.toMatchObject({ cause: 'state' });
  expect((await readWork(config)).items).toMatchObject([{ item_id, revision: 1, kind: 'question' }]);
});

test('昨日の未選択分は持ち越し欄に残し、容量不足では確定と選択を同時に断る', async () => {
  const { config } = await workflowSetup(roots);
  const { emptyState, newItemId } = await import('../src/work/model.js');
  const { changeItems, visiblePicks } = await import('../src/work/items.js');
  const state = emptyState(), day = todayIn(config), yesterday = addDays(day, -1);
  const add = (today: string) => changeItems(state, { ...create, action: 'create', kind: 'task', today }, today, [], []);
  const pending = add(yesterday);
  add(day);
  expect(visiblePicks(state, day)).toContainEqual(expect.objectContaining({ item_id: pending.item_id, carry: true }));
  for (let i = 0; i < 650; i++) {
    const item_id = newItemId();
    state.items.push({ ...state.items[0]!, item_id });
    state.picks.push({ item_id, day });
  }
  expect(() => add(day)).toThrow(/capacity/);
});

test('確定済みの末尾だけが同期されていないときも旧版への追記を止める', async () => {
  const { config, vault } = await workflowSetup(roots);
  await applyWork(config, req(1), create);
  await vault.remove('90_system/work/commits/' + req(1) + '.json');
  await expect(applyWork(config, req(2), create)).rejects.toThrow();
});

test('T05 資料の段落を本人が指定したときだけ登録し、原文の範囲外は拒否する', async () => {
  const { config } = await workflowSetup(roots);
  const { capture } = await import('../src/capture.js');
  const text = '🎨 展示の週報\n\n展示を確認する';
  const { inputId } = await capture(config, { source: 'cli', text, occurredAt: new Date().toISOString(), reference: true });
  expect(await readWork(config)).toMatchObject({ items: [], candidates: [] });
  const end = [...text].length;
  const source_ref = { input_id: inputId, revision: inputId, start: end - [...create.text].length, end };
  await expect(applyWork(config, req(1), { ...create, source_ref: { ...source_ref, end: end + 1 } })).rejects.toMatchObject({ cause: 'source' });
  await applyWork(config, req(2), { ...create, source_ref });
  expect(await readWork(config)).toMatchObject({ items: [{ sources: [source_ref] }], candidates: [] });
});
