import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { progressDetail, progressStale } from '../src/item-progress.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const key = 'a'.repeat(64), other = 'b'.repeat(64);

test('進めた項目は、プロジェクトを指定した作業要約にだけ、本文に含まれる引用と一緒に添えられる', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const base = { source: 'cli', occurredAt: '2026-12-10T00:00:00Z', kind: 'work-summary' as const, project: 'hub', text: '## 現在地\n- [確認済み] 見積もりを送った' };
  const saved = await capture(config, { ...base, sourceEventId: 'ok', workedItems: [{ key, state: 'progressed' }, { key: other, state: 'maybe-done', quote: '見積もりを送った' }] });
  expect((await readInputs(config)).find(i => i.id === saved.inputId)!.worked_items).toEqual([{ key, state: 'progressed' }, { key: other, state: 'maybe-done', quote: '見積もりを送った' }]);
  await expect(capture(config, { ...base, sourceEventId: 'memo', kind: 'memo', workedItems: [{ key, state: 'progressed' }] })).rejects.toThrow('作業要約だけ');
  const { project: _project, ...noProject } = base;
  await expect(capture(config, { ...noProject, sourceEventId: 'np', workedItems: [{ key, state: 'progressed' }] })).rejects.toThrow('プロジェクトを指定');
  await expect(capture(config, { ...base, sourceEventId: 'dup', workedItems: [{ key, state: 'progressed' }, { key, state: 'progressed' }] })).rejects.toThrow('重ねて');
  await expect(capture(config, { ...base, sourceEventId: 'nq', workedItems: [{ key, state: 'maybe-done' }] })).rejects.toThrow('引用が必要');
  await expect(capture(config, { ...base, sourceEventId: 'bq', workedItems: [{ key, state: 'progressed', quote: '書いていない' }] })).rejects.toThrow('本文に含まれていません');
  await expect(capture(config, { ...base, sourceEventId: 'many', workedItems: Array.from({ length: 6 }, (_, i) => ({ key: String(i).repeat(64), state: 'progressed' as const })) })).rejects.toThrow('形が不正');
});

test('取りかかり中は、作業要約での名指しも「最後に動いた日」に数える', () => {
  const progress = { since: '2026-11-01', updated: '2026-11-01' };
  expect(progressStale(progress, '2026-12-01')).toBe(true);
  expect(progressStale({ ...progress, worked: '2026-11-25' }, '2026-12-01')).toBe(false);
  // 名指しが印の更新より古ければ、印の更新で判断する。
  expect(progressStale({ ...progress, updated: '2026-11-28', worked: '2026-11-01' }, '2026-12-01')).toBe(false);
  expect(progressDetail({ ...progress, worked: '2026-11-10' }, '2026-12-01')).toBe('2026-11-01から30日・21日更新なし');
});

test('ctx add --workedの指定を読み、形の誤りは断る', async () => {
  const { parseWorked } = await import('../src/commands/capture.js');
  expect(parseWorked([key, `${other.toUpperCase()}:done:見積もり:送付済み`])).toEqual([{ key, state: 'progressed' }, { key: other, state: 'maybe-done', quote: '見積もり:送付済み' }]);
  expect(() => parseWorked(['abc'])).toThrow('64文字');
  expect(() => parseWorked([`${key}:done`])).toThrow('キー:done:本文の引用');
  expect(() => parseWorked([`${key}:finished:x`])).toThrow('キー:done:本文の引用');
});
