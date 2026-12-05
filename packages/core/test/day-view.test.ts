import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { completeOccurrence, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setDayClose } from '../src/day-closes.js';
import { setWeeklyReview } from '../src/weekly-review.js';
import { dayCounts, dayView } from '../src/day-view.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

test('その日に書いたメモ（出来事の日付はその日に数える）・訂正・前後の日を集め、記録は書かない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  // 日本時間の11/20 23:30（UTCでは11/20 14:30）。日の区切りは設定のタイムゾーン。
  await capture(config, { source: 'cli', occurredAt: '2026-11-20T14:30:00Z', project: 'hub', text: '夜に思いついたこと' });
  await capture(config, { source: 'cli', occurredAt: '2026-11-20T15:30:00Z', text: '日付が変わってから書いた' });
  // 11/22に書いた「11/20の会議」は11/20に数え、書いた日を添える。
  await capture(config, { source: 'cli', occurredAt: '2026-11-22T01:00:00Z', happenedOn: '2026-11-20', text: '会議で\n決めたこと' });
  const early = await capture(config, { source: 'cli', occurredAt: '2026-11-18T01:00:00Z', text: '古い本文' });
  await correctInput(config, early.inputId, { source: 'cli', occurredAt: '2026-11-25T01:00:00Z', text: '訂正した本文' });
  const before = await vault.files('90_system');

  const view = await dayView(config, '2026-11-20');
  expect(view.inputs.map(i => i.text)).toEqual(['会議で 決めたこと', '夜に思いついたこと']);
  expect(view.inputs[0]).toMatchObject({ recorded_on: '2026-11-22', projects: [] });
  expect(view.inputs[1]).toMatchObject({ recorded_on: null, projects: ['hub'], kind: 'memo', corrected: false });
  expect(view.projects).toEqual({ hub: '集約ツール' });
  expect(view).toMatchObject({ previous: '2026-11-18', next: '2026-11-21', day_close: null, weekly_review: null, problems: [] });
  // 訂正は元のメモの日に置き、最新の本文を示す（訂正した日には数えない）。
  expect((await dayView(config, '2026-11-18')).inputs).toEqual([expect.objectContaining({ id: early.inputId, text: '訂正した本文', corrected: true })]);
  expect((await dayView(config, '2026-11-25')).inputs).toEqual([]);
  // 記録のない日でも開け、前後の日を示す。
  expect(await dayView(config, '2026-11-19')).toMatchObject({ inputs: [], previous: '2026-11-18', next: '2026-11-20' });
  expect(await vault.files('90_system')).toEqual(before);
  await expect(dayView(config, '2026-02-30')).rejects.toThrow();

  const month = await dayCounts(config, '2026-11');
  expect(month.days.map(d => [d.date, d.inputs])).toEqual([['2026-11-18', 1], ['2026-11-20', 2], ['2026-11-21', 1]]);
  expect((await dayCounts(config, '2026-12')).days).toEqual([]);
  await expect(dayCounts(config, '2026-13')).rejects.toThrow();
});

test('完了・解決（後で戻したものと誤りとして外したものを除く）・定例の回・締め・週次レビューを、報告した日に数える', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 発注する\n- [確認済み] 説明を書く\n- [確認済み] 週報を出す\n## 未解決\n- 配布方法が決まっていない' });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const key = (text: string) => items.find(i => i.text === text)!.key;
  const open = items.find(i => i.section === 'open')!;
  const today = todayIn(config.timezone);

  await setItemResolution(config, { projectId: 'hub', itemKey: key('発注する'), action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', source: 'cli' });
  // 完了にした後で戻した項目と、誤りとして外した項目は出さない。
  await setItemResolution(config, { projectId: 'hub', itemKey: key('説明を書く'), action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: key('説明を書く'), action: 'reopen', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key('週報を出す'), due: today, reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await completeOccurrence(config, { projectId: 'hub', itemKey: key('週報を出す'), action: 'done', due: today, source: 'cli' });
  await setDayClose(config, { action: 'close', on: today, note: '明日は見積もり', source: 'cli' });
  await setWeeklyReview(config, { on: today, source: 'cli' });

  const view = await dayView(config, today);
  expect(view.resolved.map(r => [r.section, r.text])).toEqual([['next', '発注する'], ['open', '配布方法が決まっていない']]);
  expect(view.occurrences).toEqual([expect.objectContaining({ action: 'done', text: '週報を出す', due: today, project_id: 'hub' })]);
  expect(view.day_close).toMatchObject({ note: '明日は見積もり' });
  expect(view.weekly_review).not.toBeNull();
  expect(view.projects).toEqual({ hub: '集約ツール' });
  expect((await dayCounts(config, today.slice(0, 7))).days.find(d => d.date === today)).toMatchObject({ resolved: 2, occurrences: 1, day_close: true, weekly_review: true });
});

test('長い本文は文字（絵文字を含む）の途中で切らずに縮める', async () => {
  const { config } = await workflowSetup(roots);
  await capture(config, { source: 'cli', occurredAt: '2026-11-20T01:00:00Z', text: `${'あ'.repeat(199)}😀😀` });
  expect((await dayView(config, '2026-11-20')).inputs[0]!.text).toBe(`${'あ'.repeat(199)}😀…`);
});
