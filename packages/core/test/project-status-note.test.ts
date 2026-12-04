import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { Vault, hash } from '../src/storage.js';
import { addProject, readProjects } from '../src/projects.js';
import { readProjectStatusChanges, setProjectStatus, statusNoteOf, STATUS_NOTE_CHARS } from '../src/project-status.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { resume } from '../src/retrieve.js';
import { buildHistory } from '../src/history.js';
import { intakeFeatures } from '../src/intake/features.js';
import { defaultConfig } from '../src/config.js';
import { doctor } from '../src/doctor.js';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const definitionHash = async (config: Parameters<typeof readProjects>[0], id: string) => hash((await new Vault(config).read(`10_projects/${id}/project.md`))!);

test('休止に添えた締めのひとことを整えて記録し、経緯とresumeに出す。進行中へ戻すとresumeから外す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const paused = await setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: await definitionHash(config, 'garden'), source: 'cli', note: '\n見積もりの返事待ち  \r\n再開は比較表の更新から\n\n' });
  const [change] = await readProjectStatusChanges(vault);
  expect(change).toMatchObject({ id: paused.changeId, to: 'paused', note: '見積もりの返事待ち\n再開は比較表の更新から' });
  expect(statusNoteOf((await readProjects(config))[0]!, [change!])).toMatchObject({ status: 'paused', note: '見積もりの返事待ち\n再開は比較表の更新から', changeId: paused.changeId });
  const shown = await resume(config, 'garden');
  expect(shown).toContain('# 再開するときの手がかり（休止にしたとき');
  expect(shown).toContain('- 見積もりの返事待ち\n- 再開は比較表の更新から');
  const history = await buildHistory(config, 'garden');
  expect(history).toContain('状態: 進行中 → 休止');
  expect(history).toContain('  - 再開するときの手がかり: 見積もりの返事待ち / 再開は比較表の更新から');
  expect(history).toContain('## いま残っているもの（休止）\n- 再開するときの手がかり');
  // 再開すると、前の休止のひとことは今の状態のものとして出さない（経緯には残る）。
  await setProjectStatus(config, { projectId: 'garden', status: 'active', expectedHash: await definitionHash(config, 'garden'), source: 'cli' });
  expect(statusNoteOf((await readProjects(config))[0]!, await readProjectStatusChanges(vault))).toBeNull();
  expect(await resume(config, 'garden')).not.toContain('再開するときの手がかり');
  expect(await buildHistory(config, 'garden')).toContain('再開するときの手がかり: 見積もりの返事待ち');
  // ひとことを付けずに完了にすると、前の休止のひとことは持ち越さない。
  await setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: await definitionHash(config, 'garden'), source: 'cli', note: '  \n ' });
  expect((await readProjectStatusChanges(vault)).at(-1)).not.toHaveProperty('note');
  expect(statusNoteOf((await readProjects(config))[0]!, await readProjectStatusChanges(vault))).toBeNull();
  expect(await resume(config, 'garden')).not.toContain('締めのひとこと');
  expect((await doctor(config)).issues.join(' ')).not.toContain('状態の切り替え');
});

test('進行中へ戻すとき・上限を超えるとき・同じ受付IDで別のひとことのときは断る', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const h = await definitionHash(config, 'garden');
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: h, source: 'cli', note: 'あ'.repeat(STATUS_NOTE_CHARS + 1) })).rejects.toThrow(`${STATUS_NOTE_CHARS}文字以内`);
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: h, source: 'cli', note: '1\n2\n3\n4' })).rejects.toThrow('3行以内');
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: h, source: 'cli', note: 'タブ\tを含む' })).rejects.toThrow('使えない文字');
  const first = await setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: h, source: 'cli', sourceEventId: 'cli:1', note: '収穫まで終えた' });
  expect(await setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: h, source: 'cli', sourceEventId: 'cli:1', note: '収穫まで終えた' })).toMatchObject({ changeId: first.changeId, deduped: true });
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: h, source: 'cli', sourceEventId: 'cli:1', note: '別のひとこと' })).rejects.toThrow('別の状態変更');
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'active', expectedHash: await definitionHash(config, 'garden'), source: 'cli', note: '再開する' })).rejects.toThrow('休止・完了にするときだけ');
});

test('受付では本文を締めのひとことにし、進行中へ戻す依頼の本文と上限を超える本文は理由を付けて断る', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const fields = { operation: 'project-status', project_id: 'garden', confirmed: true };
  await packet(config, { ...fields, project_hash: await definitionHash(config, 'garden'), status: 'done' }, 'あ'.repeat(STATUS_NOTE_CHARS + 1));
  expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, project_hash: await definitionHash(config, 'garden'), status: 'paused' }, '春に再開する\n種の在庫を先に確かめる');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readProjectStatusChanges(vault)).at(-1)).toMatchObject({ to: 'paused', note: '春に再開する\n種の在庫を先に確かめる' });
  await packet(config, { ...fields, project_hash: await definitionHash(config, 'garden'), status: 'active' }, '再開の理由');
  expect((await ingest(config)).rejected).toBe(1);
  // 内容の不正で断った依頼は、次の受付で再試行しない。
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 0 });
  expect((await readIntakeReceipts(config)).filter(r => r.operation === 'project-status')).toHaveLength(1);
  expect((await readProjects(config))[0]!.status).toBe('paused');
});

test('端末向けの機能一覧に締めのひとことの上限を出す', () => {
  expect(intakeFeatures(defaultConfig('/v', '/s'))).toMatchObject({ project_status_note: { max_chars: 300, max_lines: 3 } });
});

test('CLIで休止→再開→ひとこと付きの休止と進めると、定義が元のハッシュに戻っても新しい切り替えとして記録する', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const cli = async (status: 'active' | 'paused' | 'done', note?: string) => {
    const h = await definitionHash(config, 'garden');
    return setProjectStatus(config, { projectId: 'garden', status, expectedHash: h, source: 'cli', sourceEventId: `cli:garden:${h}:${status}`, ...(note !== undefined ? { note } : {}) });
  };
  await cli('paused'); await cli('active');
  const again = await cli('paused', '春に再開');
  expect(again.deduped).toBe(false);
  const changes = await readProjectStatusChanges(vault);
  expect(changes.map(c => c.to)).toEqual(['paused', 'active', 'paused']);
  expect(statusNoteOf((await readProjects(config))[0]!, changes)?.note).toBe('春に再開');
  // 同じ確認内容の再実行は、最後の切り替えの再送として扱う。
  const h = await definitionHash(config, 'garden');
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: changes.at(-1)!.before_hash, source: 'cli', sourceEventId: changes.at(-1)!.source_event_id, note: '春に再開' })).resolves.toMatchObject({ changeId: again.changeId, deduped: true });
  expect(await definitionHash(config, 'garden')).toBe(h);
});

test('完了のひとことは「締めのひとこと」として出し、resumeではMarkdownとして効かないように書く', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: await definitionHash(config, 'garden'), source: 'cli', note: '<!-- 収穫まで終えた\n# 来年は早めに' });
  const shown = await resume(config, 'garden');
  expect(shown).toContain('# 締めのひとこと（完了にしたとき');
  expect(shown).not.toContain('<!--');
  expect(shown).toContain('# 現在地');
  expect(await buildHistory(config, 'garden')).toContain('  - 締めのひとこと: ');
});

test('空白で水増しした本文は、受け付ける前に断る（処理の段階で理由のない失敗にしない）', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await packet(config, { operation: 'project-status', project_id: 'garden', project_hash: await definitionHash(config, 'garden'), status: 'paused', confirmed: true }, '春に再開' + ' '.repeat(1300));
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 0 });
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: await definitionHash(config, 'garden'), source: 'cli', note: 'あ' + ' '.repeat(1300) })).rejects.toThrow('300文字以内');
});
