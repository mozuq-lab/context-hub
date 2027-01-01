import { rm } from 'node:fs/promises';
import { afterEach, expect, test } from 'vitest';
import { ingest, intakeErrorSchema, readIntakeReceipts } from '../src/intake.js';
import { pendingPath } from '../src/intake/paths.js';
import { addProject } from '../src/projects.js';
import { hash } from '../src/storage.js';
import { applyWork, readWork } from '../src/work/service.js';
import { packet, workflowSetup } from './workflow-fixtures.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const fields = { operation: 'work-change', confirmed: true, version: 1 };
const create = { action: 'create', kind: 'task', text: '舞台を確認する', project_id: null };
const refusal = (id: string) => `90_system/work/refusals/${id}.json`;

test('本人の項目の版違いは専用の拒否記録にだけ残し、従来の受付エラーの理由を増やさない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const { item_id } = await applyWork(config, 'REQ-' + '1'.repeat(32), create);
  const text = '別端末で書いた修正案';
  const { requestId, path } = await packet(config, fields, JSON.stringify({ action: 'edit', item_id, expected_revision: 2, text }));
  const request_hash = hash((await vault.read(path))!);
  expect(await ingest(config)).toMatchObject({ rejected: 1, accepted: 0, conflicts: [] });
  expect(await vault.files('90_system/intake-errors')).toEqual([]);
  expect(await readIntakeReceipts(config)).toEqual([]);
  expect(await vault.read(pendingPath(requestId))).toBeUndefined();
  const record = JSON.parse((await vault.read(refusal(requestId)))!);
  expect(record).toEqual({
    schema_version: 1, request_id: requestId, request_hash, path, code: expect.stringMatching(/[ぁ-ん一-龠]/u),
    reason: { code: 'work-change', cause: 'conflict' }, updated_at: expect.any(String),
  });
  expect(Number.isFinite(Date.parse(record.updated_at))).toBe(true);
  expect(JSON.stringify(record)).not.toContain(text);
  const old = { schema_version: 1, path, file_hash: request_hash, status: 'error', code: record.code, updated_at: record.updated_at };
  expect(intakeErrorSchema.safeParse(old).success).toBe(true);
  expect(intakeErrorSchema.safeParse({ ...old, reason: record.reason }).success).toBe(false);
});

test('拒否の後で所属先ができても同じ依頼を実行せず、停止回復の写しだけが届いても片付ける', async () => {
  const { config, vault } = await workflowSetup(roots);
  const { requestId, path } = await packet(config, fields, JSON.stringify({ ...create, project_id: 'stage' }));
  const raw = (await vault.read(path))!;
  expect((await ingest(config)).rejected).toBe(1);
  const saved = await vault.read(refusal(requestId));
  expect(JSON.parse(saved!)).toMatchObject({ reason: { code: 'work-change', cause: 'missing' } });
  await addProject(config, { id: 'stage', title: '舞台' });
  const skipped = { deduped: 1, accepted: 0, rejected: 0, requestIds: [] };
  expect(await ingest(config)).toMatchObject(skipped);
  await vault.remove(path);
  const pending = pendingPath(requestId);
  await vault.write(pending, JSON.stringify({ schema_version: 1, request_id: requestId, request_hash: hash(raw), path, raw }) + '\n');
  expect(await ingest(config)).toMatchObject(skipped);
  expect(await vault.read(pending)).toBeUndefined();
  expect(await vault.read(refusal(requestId))).toBe(saved);
  expect((await readWork(config)).items).toEqual([]);
  expect(await vault.files('90_system/intake-errors')).toEqual([]);
});

test('拒否済みの受付IDを別の内容で使うと通常の競合を記録し、以前の拒否を上書きしない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const { requestId, path } = await packet(config, fields, JSON.stringify({ ...create, project_id: 'stage' }));
  expect((await ingest(config)).rejected).toBe(1);
  const saved = await vault.read(refusal(requestId));
  await vault.remove(path);
  await packet(config, { ...fields, request_id: requestId }, JSON.stringify(create));
  expect(await ingest(config)).toMatchObject({ accepted: 0, conflicts: [path] });
  const conflict = await vault.read(`90_system/intake-errors/${hash(path)}.json`);
  expect(intakeErrorSchema.parse(JSON.parse(conflict!))).toMatchObject({ status: 'conflict', path, file_hash: hash((await vault.read(path))!) });
  expect(await vault.read(refusal(requestId))).toBe(saved);
  expect(await vault.read(pendingPath(requestId))).toBeUndefined();
  expect((await readWork(config)).items).toEqual([]);
});

test('断った比較操作は見張りを再開しても再試行せず、HOMEの受付待ちにも残さない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const { IntakeWatcher } = await import('../src/intake/watch.js');
  const watch = () => new IntakeWatcher(async () => config, 1000);
  const watcher = watch();
  await packet(config, fields, JSON.stringify({ ...create, project_id: 'stage' }));
  await watcher.tick(0);
  expect(await watcher.tick(2000)).toMatchObject({ rejected: 1, home: 'written' });
  expect(await vault.read('HOME.md')).toContain('受付待ち・内容変更 0件');
  expect(await watcher.tick(1200000)).toBeUndefined();
  const restarted = watch();
  await restarted.tick(0);
  expect(await restarted.tick(2000)).toBeUndefined();
});

test('同じ依頼の一時的な失敗は専用の拒否が確定した後だけ片付ける', async () => {
  const { config, vault } = await workflowSetup(roots);
  const { path, requestId } = await packet(config, fields, JSON.stringify({ ...create, project_id: 'stage' }));
  const old = '90_system/intake-errors/' + hash(path) + '.json';
  await vault.write(old, JSON.stringify({ schema_version: 1, path, file_hash: hash((await vault.read(path))!),
    status: 'error', code: '受付の中断', updated_at: new Date().toISOString() }));
  expect((await ingest(config)).rejected).toBe(1);
  expect(await vault.read(refusal(requestId))).toBeDefined();
  expect(await vault.read(old)).toBeUndefined();
});
