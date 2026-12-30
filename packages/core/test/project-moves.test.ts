import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject, readProjects } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { runCycle } from '../src/cycle.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { parseMarkdown } from '../src/storage.js';
import { readItemResolutions, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { readProjectCurrents, setProjectCurrent } from '../src/project-current.js';
import { nowActivityOutdated, projectActivity, rebuildNow } from '../src/views.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const DAY = 86_400_000;

/** 最終根拠が30日前の、止まっているプロジェクト。 */
async function stalled() {
  const { config, vault } = await workflowSetup(roots), clock = new Date(), evidence = new Date(clock.getTime() - 30 * DAY).toISOString();
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: evidence, receivedAt: evidence, text: '## 次の一手\n- [確認済み] 請求書を出す\n- [確認済み] 会場を決める\n## 未解決\n- 配布方法が決まっていない' });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items, key = (text: string) => items.find(i => i.text === text)!.key;
  const meta = async () => parseMarkdown((await vault.read('10_projects/hub/NOW.md'))!).meta;
  const row = async (now = clock) => (await buildWeeklyReview(config, vault, now)).projects.find(p => p.project_id === 'hub')!;
  const home = async () => { await rebuildDashboard(config, { now: clock }); return (await vault.read('HOME.md'))!; };
  return { config, vault, clock, evidence, key, meta, row, home };
}

test('次の一手を完了にすると動いたものとして数え、未解決に戻せば数えない', async () => {
  const { config, vault, clock, evidence, key, meta, row, home } = await stalled();
  expect((await row()).stale).toBe(true);
  expect(await meta()).not.toHaveProperty('last_moved_at');
  // 誤りとして外しても、動いたことにはしない。
  await setItemResolution(config, { projectId: 'hub', itemKey: key('会場を決める'), action: 'exclude', reason: 'misread', source: 'cli' });
  expect((await row()).stale).toBe(true);
  await setItemResolution(config, { projectId: 'hub', itemKey: key('請求書を出す'), action: 'resolve', source: 'cli' });
  const done = (await readItemResolutions(vault)).at(-1)!;
  expect(await meta()).toMatchObject({ last_evidence_at: evidence, last_moved_at: done.created_at, last_moved_by: 'done' });
  expect(await projectActivity(vault, 'hub')).toEqual({ evidence, moved: { at: done.created_at, by: 'done' }, latest: done.created_at });
  expect(await row()).toMatchObject({ stale: false, last_moved: { at: done.created_at, by: 'done' } });
  const text = await home();
  expect(text).not.toContain('## 停滞しているプロジェクト');
  expect(text).toMatch(/最終根拠: .+（30日前） \/ 項目の完了: .+（0日前）/);
  // 14日を過ぎれば、完了した日から数えて停滞に戻る。
  const later = new Date(clock.getTime() + 20 * DAY);
  expect(weeklyReviewDigestLines(await buildWeeklyReview(config, vault, later), later, config.timezone).join('\n')).toMatch(/（項目の完了から(19|20)日）/);
  await setItemResolution(config, { projectId: 'hub', itemKey: key('請求書を出す'), action: 'reopen', source: 'cli' });
  expect(await meta()).not.toHaveProperty('last_moved_at');
  expect((await row()).stale).toBe(true);
});

test('現在地を書くと動いたものとして数え、下げれば数えない', async () => {
  const { config, vault, clock, meta, row, home } = await stalled(), at = new Date(clock.getTime() - 2 * DAY).toISOString();
  await setProjectCurrent(config, { projectId: 'hub', base: null, text: '試作を見せている', writtenAt: at, source: 'cli' });
  expect(await meta()).toMatchObject({ last_moved_at: at, last_moved_by: 'current' });
  expect((await row()).stale).toBe(false);
  expect(await home()).toMatch(/現在地の記入: .+（2日前）/);
  const written = (await readProjectCurrents(vault)).records.at(-1)!;
  await setProjectCurrent(config, { projectId: 'hub', base: written.id, text: '', writtenAt: clock.toISOString(), source: 'cli' });
  expect(await meta()).not.toHaveProperty('last_moved_at');
  expect((await row()).stale).toBe(true);
});

test('前の版で作ったNOWは、cycleで1回だけ作り直して欄を足す。新しいメモが届けば欄を外す', async () => {
  const { config, vault, key, meta } = await stalled(), path = '10_projects/hub/NOW.md';
  await setItemResolution(config, { projectId: 'hub', itemKey: key('請求書を出す'), action: 'resolve', source: 'cli' });
  await vault.write(path, (await vault.read(path))!.replace(/^last_moved_(at|by): .*\n/gm, ''));
  expect(await meta()).not.toHaveProperty('last_moved_at');
  expect(await nowActivityOutdated(vault, await readProjects(config), 'hub')).toBe(true);
  await runCycle(config, new MockLlm());
  expect((await meta()).last_moved_by).toBe('done');
  const settled = await vault.read(path);
  await runCycle(config, new MockLlm());
  expect(await vault.read(path)).toBe(settled);
  await capture(config, { source: 'cli', project: 'hub', text: '次の段取りを考えた', occurredAt: new Date(Date.now() + 60_000).toISOString() });
  await organize(config, new MockLlm()); await rebuildNow(config, 'hub');
  expect(await meta()).not.toHaveProperty('last_moved_at');
  expect(await nowActivityOutdated(vault, await readProjects(config), 'hub')).toBe(false);
});
