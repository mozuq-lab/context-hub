import { afterEach, test, expect, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { Vault, hash } from '../src/storage.js';
import { todayIn } from '../src/day-rule.js';
import { applyWork, readWork } from '../src/work/service.js';
import { readWorkScreen, refreshWork, workCurrent } from '../src/work/publication.js';
import { readPublicWork } from '../src/work/public.js';
import { packet } from './workflow-fixtures.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { roots, setup as base } from './topic-fixtures.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true })));
});
async function setup() {
  const result = await base();
  await rebuildDashboard(result.config);
  return result;
}

const req = (n: number) => 'REQ-' + String(n).padStart(32, '0');

test('T13 確定後に世代の切替で中断しても受領を維持し、前の世代から再生成できる', async () => {
  const { config, vault } = await setup();
  expect(await readPublicWork(config)).toMatchObject({ generation: null, updating: true });
  const first = await refreshWork(config);
  const task = first.view.candidates.find(c => c.kind === 'task')!;
  const accept = { action: 'accept', candidate_id: task.candidate_id, expected_revision: 0, revision_id: task.source_ref.revision,
    project_id: 'wind', today: todayIn(config) };
  const write = Vault.prototype.write;
  const failure = vi.spyOn(Vault.prototype, 'write').mockImplementation(async function (this: Vault, path, text) {
    if (path === workCurrent) throw new Error('世代の切替で停止');
    return write.call(this, path, text);
  });
  const { requestId } = await packet(config, { operation: 'work-change', confirmed: true, version: 1 }, JSON.stringify(accept));
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readIntakeReceipts(config))[0]).toMatchObject({ status: 'accepted' });
  expect(failure.mock.calls.some(([path]) => path === workCurrent)).toBe(true);
  failure.mockRestore();
  expect(await readPublicWork(config)).toMatchObject({ generation: first.generation, updating: true });
  const result = await applyWork(config, requestId, accept);
  expect((await readWork(config)).history).toHaveLength(1);
  const second = await refreshWork(config);
  expect(second.generation).not.toBe(first.generation);
  expect(await readPublicWork(config)).toMatchObject({ updating: false, generation: second.generation, today: [{ item_id: result.item_id }] });
  expect(await refreshWork(config)).toEqual(second);
  const index = JSON.parse((await vault.read(workCurrent))!);
  await vault.remove(index.home.path);
  expect(await readWorkScreen(config)).toMatchObject({ updating: true, screen: { generation: first.generation } });
  await refreshWork(config);
  expect(await readWorkScreen(config)).toMatchObject({ updating: false, screen: { generation: second.generation, summary: second.summary, view: { items: second.view.items } } });
});

test('T17 同じ画面・HOME・NOW・AIのIDと区分を照合し、未所属の問いと非公開欄を分ける', async () => {
  const { config, vault, complete } = await setup();
  const calls = complete.mock.calls.length, home = await vault.read('HOME.md');
  const { item_id } = await applyWork(config, req(1), { action: 'create', kind: 'task', text: '展示を確認する', project_id: 'wind' });
  await applyWork(config, req(2), { action: 'edit', item_id, expected_revision: 1, note: '本人の補足', waiting_for: '連絡する相手',
    options: ['本人の案'], delegated_to: '委任先の名', due: todayIn(config) });
  const { decision_id } = await applyWork(config, req(3), { action: 'record_decision', project_id: 'wind',
    conclusion: '山側の入口', reason: '本人の理由' });
  const screen = await refreshWork(config), index = JSON.parse((await vault.read(workCurrent))!);
  expect(screen.summary.counts).toEqual({ tasks: 1, questions: 0, decisions: 1 });
  expect(screen.view.confirm).toMatchObject({ conflicts: { total: 0 }, questions: { total: 0 } });
  expect(screen.view.confirm).not.toHaveProperty('candidates');
  expect(screen.view.candidates.some(c => c.kind === 'question' && c.project_id === null)).toBe(true);
  for (const file of [index.home, index.now.wind]) {
    const body = (await vault.read(file.path))!;
    expect(hash(body)).toBe(file.sha256);
    for (const value of [item_id, decision_id, screen.generation]) expect(body).toContain(value);
  }
  const safe = await readPublicWork(config, { project_id: 'wind' });
  expect(safe).toMatchObject({ generation: screen.generation, counts: screen.summary.counts, items: [{ item_id }], decisions: [{ decision_id }] });
  expect(safe).not.toHaveProperty('candidates');
  expect(JSON.stringify(safe)).not.toMatch(/本人の補足|連絡する相手|本人の案|委任先の名|山側の入口|本人の理由/);
  expect((await readPublicWork(config, { query: '山側' })).decisions).toEqual([]);
  expect((await readPublicWork(config, { candidates: true })).candidates?.map(c => c.candidate_id))
    .toEqual(screen.view.candidates.map(c => c.candidate_id));
  expect((await readPublicWork(config, { query: '展示' })).items.map(i => i.item_id)).toEqual([item_id]);
  expect(complete).toHaveBeenCalledTimes(calls);
  expect(await vault.read('HOME.md')).toBe(home);
});


test('同期待ちの末尾と控えが両方なくても直前の一覧を空で上書きしない', async () => {
  const { config, vault } = await setup();
  await applyWork(config, req(1), { action: 'create', project_id: null, kind: 'task', text: '確認' });
  const { generation } = await refreshWork(config);
  await vault.remove('90_system/work/commits/' + req(1) + '.json');
  await vault.remove('90_system/work/head.json');
  await expect(refreshWork(config)).rejects.toThrow();
  expect(await readPublicWork(config)).toMatchObject({ generation, updating: true, counts: { tasks: 1 } });
});

test('同期した追加規則を伏せ字と検索に適用し、壊れた設定では公開しない', async () => {
  const { config, vault } = await setup();
  const { privacyPatternsPath, privacyPatternsDocument } = await import('../src/secrets.js');
  await applyWork(config, req(1), { action: 'create', project_id: null, kind: 'task', text: '特別展示の場所を確認' });
  await refreshWork(config);
  await vault.write(privacyPatternsPath, privacyPatternsDocument({ privacy: { redactSecrets: true, patterns: [{ label: '会場', pattern: '特別展示' }] } }));
  expect(JSON.stringify(await readPublicWork(config))).not.toContain('特別展示');
  expect((await readPublicWork(config, { query: '特別展示' })).items).toEqual([]);
  await vault.remove(privacyPatternsPath);
  await expect(readPublicWork(config)).rejects.toThrow();
  await vault.write(privacyPatternsPath, '{');
  await expect(readPublicWork(config)).rejects.toThrow();
});

test('T12 順序が逆の依頼を再送しても、選び直した順序と完了した行動の履歴を維持する', async () => {
  const { config } = await setup();
  const today = todayIn(config), ids: string[] = [];
  const create = (n: number) => ({ action: 'create', kind: 'task', project_id: 'wind', text: '展示の準備' + n, today });
  for (let n = 1; n <= 6; n++) ids.push((await applyWork(config, req(n), create(n))).item_id!);
  await applyWork(config, req(7), { action: 'select', day: today, item_id: ids[4], after: null, expected_revision: 1 });
  await applyWork(config, req(8), { action: 'complete', item_id: ids[1], expected_revision: 1 });
  for (let n = 6; n > 0; n--) expect((await applyWork(config, req(n), create(n))).item_id).toBe(ids[n - 1]);
  const { summary, view } = await refreshWork(config);
  expect(summary.today.map(p => p.item_id)).toEqual([ids[4], ids[0], ids[2], ids[3], ids[5]]);
  expect(summary.counts).toEqual({ tasks: 5, questions: 0, decisions: 0 });
  expect(view.history.filter(h => h.action === 'complete')).toHaveLength(1);
  expect(view.history).toHaveLength(8);
  expect((await readPublicWork(config)).today).toEqual(summary.today);
});
