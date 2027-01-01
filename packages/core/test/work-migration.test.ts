import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { capture, readInputs } from '../src/capture.js';
import { Vault, hash } from '../src/storage.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { ingest } from '../src/intake.js';
import { readWorkScreen, refreshWork } from '../src/work/publication.js';
import { applyWork } from '../src/work/service.js';
import { readPublicWork } from '../src/work/public.js';
import { migrateWork, previewMigration } from '../src/work/migration.js';
import { activationPath, readActivation } from '../src/work/activation.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const add = { action: 'create', project_id: null, kind: 'task', text: '会場を予約する' };
const id = (n: number) => 'REQ-' + String(n).padStart(32, '0');
async function setup() {
  const { vault, config } = await workflowSetup(roots);
  const save = (kind: 'memo' | 'action' = 'action') => capture(config, { text: '案内を印刷する', source: 'cli', kind, occurredAt: new Date().toISOString() });
  const original = await save();
  await rebuildDashboard(config);
  return { vault, config, save, original };
}

test('T14 比較は読み取りだけ。確認した後に原文や操作が変われば適用しない', async () => {
  const { config, vault, save } = await setup();
  const first = await previewMigration(config);
  expect(await previewMigration(config)).toEqual(first);
  expect(await vault.files('90_system/work')).toEqual([]);
  await save();
  await expect(migrateWork(config, 'apply', first.plan)).rejects.toThrow(/確認/);
  const next = await previewMigration(config);
  expect(next.after.tasks).toBe(2);
  await applyWork(config, id(1), add);
  await expect(migrateWork(config, 'apply', next.plan)).rejects.toThrow(/確認/);
  expect(await readActivation(vault)).toBeUndefined();
}, 60000);

test('T13・T19 中断後も同じ対応を再開。受領済みの旧操作は再掲、遅れた操作は拒否、メモは継続', async () => {
  const { config, vault } = await setup();
  await packet(config, { kind: 'action' }, '会場を探す');
  expect((await ingest(config)).accepted).toBe(1);
  const { plan } = await previewMigration(config);
  const write = Vault.prototype.write;
  const stop = vi.spyOn(Vault.prototype, 'write').mockImplementation(async function (this: Vault, path, text) {
    if (path === activationPath) throw new Error('切替中に停止');
    await write.call(this, path, text);
  });
  await expect(migrateWork(config, 'apply', plan)).rejects.toThrow('停止');
  stop.mockRestore();
  const prepared = await migrateWork(config, 'apply', plan);
  expect(prepared.mode).toBe('staging');
  await expect(migrateWork(config, 'activate', plan)).rejects.toThrow(/端末/);
  const active = await migrateWork(config, 'activate', plan, true);
  expect(await migrateWork(config, 'activate', plan, true)).toEqual(active);
  const screen = (await readWorkScreen(config)).screen!;
  expect(screen.view.items).toHaveLength(2);
  expect(screen.view.items.every(i => !i.legacy)).toBe(true);
  const item_id = screen.view.items[0]!.item_id, activation_epoch = active.epoch;
  await applyWork(config, id(1), { activation_epoch, action: 'complete', item_id, expected_revision: 1 });
  await refreshWork(config);
  await applyWork(config, id(2), { activation_epoch, action: 'reopen', item_id, expected_revision: 2 });
  await refreshWork(config);
  await packet(config, { operation: 'item-resolution', confirmed: true, project_id: '_unassigned', item_key: screen.view.items[0]!.legacy_keys[0], action: 'resolve' }, '');
  await packet(config, { operation: 'work-change', version: 1, confirmed: true }, JSON.stringify(add));
  await packet(config, { kind: 'memo' }, '印刷を終えた');
  expect(await ingest(config)).toMatchObject({ deduped: 1, accepted: 1, rejected: 2 });
  expect((await readInputs(config)).filter(i => i.kind === 'memo')).toHaveLength(1);
  const latest = await refreshWork(config);
  expect(latest.summary.counts).toMatchObject({ tasks: 2, decisions: 0 });
  const pause = await migrateWork(config, 'pause', plan);
  expect(pause.mode).toBe('paused');
  expect(pause.generation).not.toBe(latest.generation);
  await expect(applyWork(config, id(3), { activation_epoch, ...add })).rejects.toThrow();
  await expect(migrateWork(config, 'legacy', plan)).rejects.toThrow(/本人/);
  const resumed = await migrateWork(config, 'resume', plan, true);
  expect(resumed.generation).toBe(latest.generation);
  expect((await readWorkScreen(config)).screen!.view.history).toHaveLength(2);
  await expect(applyWork(config, id(3), { activation_epoch, ...add })).rejects.toThrow();
  expect((await readPublicWork(config)).generation).toBe(latest.generation);
}, 60000);

test('まだ新しい本人操作がなければ停止して旧表示に戻せる。準備後の変更も再確認する', async () => {
  const { config, vault, save } = await setup();
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  await save('memo');
  await expect(migrateWork(config, 'activate', plan, true)).rejects.toThrow(/確認/);
  expect((await migrateWork(config, 'legacy', plan)).mode).toBe('legacy');
  const second = await previewMigration(config);
  await migrateWork(config, 'apply', second.plan);
  await migrateWork(config, 'activate', second.plan, true);
  await migrateWork(config, 'pause', second.plan);
  await migrateWork(config, 'legacy', second.plan);
  expect((await readActivation(vault))?.mode).toBe('legacy');
  expect((await readWorkScreen(config)).screen!.view.items.every(i => i.legacy)).toBe(true);
}, 60000);

test('比較で記録済みの操作は準備を中止して再比較しても失わない', async () => {
  const { config, save } = await setup();
  const item = await applyWork(config, id(7), add);
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  await save('memo');
  await expect(migrateWork(config, 'activate', plan, true)).rejects.toThrow(/確認/);
  await migrateWork(config, 'legacy', plan);
  const next = await previewMigration(config);
  expect(next.after.tasks).toBe(2);
  expect(next.plan).not.toBe(plan);
  const { screen } = await readWorkScreen(config);
  expect(screen!.view.items.some(i => i.item_id === item.item_id)).toBe(true);
  await expect(migrateWork(config, 'apply', plan)).rejects.toThrow(/確認/);
}, 60000);

test('同期競合の原文や同じハッシュだけの壊れた受領は差分確認を通さない', async () => {
  const { vault, config } = await setup();
  const { plan } = await previewMigration(config);
  await vault.write('00_inbox/note.sync-conflict-20260101.md', '要確認');
  await expect(migrateWork(config, 'apply', plan)).rejects.toThrow(/確認/);
  expect((await previewMigration(config)).conflicts.join()).toContain('同期競合');
  await vault.remove('00_inbox/note.sync-conflict-20260101.md');
  await vault.write('Input/' + id(5) + '.md', '受付の途中');
  await vault.write('90_system/intake/' + id(5) + '.json', JSON.stringify({ request_hash: hash('受付の途中') }));
  expect((await previewMigration(config)).conflicts.join()).toContain('受付');
  await expect(migrateWork(config, 'apply', plan)).rejects.toThrow(/確認/);
}, 60000);

test('表示を検証できなくても書き込みを止め、正本から再開できる', async () => {
  const { vault, config } = await setup();
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  const { epoch } = await migrateWork(config, 'activate', plan, true);
  await applyWork(config, id(6), { ...add, activation_epoch: epoch });
  await vault.write('90_system/work/current.json', '{}');
  await vault.write('90_system/work/previous.json', '{}');
  expect(await migrateWork(config, 'pause', plan)).toMatchObject({ mode: 'paused', generation: null });
  await expect(applyWork(config, id(7), { ...add, activation_epoch: epoch })).rejects.toThrow();
  await vault.write('Input/' + id(8) + '.md', '受付の途中');
  await expect(migrateWork(config, 'resume', plan, true)).rejects.toThrow(/受付/);
  await vault.remove('Input/' + id(8) + '.md');
  await migrateWork(config, 'resume', plan, true);
  expect((await readWorkScreen(config)).screen!.view.items).toHaveLength(2);
}, 60000);
