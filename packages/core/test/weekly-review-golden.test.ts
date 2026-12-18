import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { mergeProjects } from '../src/project-merges.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { hash } from '../src/storage.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, setItemSchedule } from '../src/item-schedules.js';
import { setItemWait } from '../src/item-waits.js';
import { setItemSomeday } from '../src/item-somedays.js';
import { setItemProgress } from '../src/item-progress.js';
import { setItemDelegation } from '../src/item-delegations.js';
import { setItemPromise } from '../src/item-promises.js';
import { setItemOptions } from '../src/item-options.js';
import { setItemMilestone } from '../src/item-milestones.js';
import { setProjectMilestones } from '../src/project-milestones.js';
import { setMetricValue, setProjectMetrics } from '../src/project-metrics.js';
import { setProjectConcerns } from '../src/project-concerns.js';
import { setGoals } from '../src/goals.js';
import { setPerson } from '../src/people.js';
import { setProjectStatus } from '../src/project-status.js';
import { setProjectArea } from '../src/project-areas.js';
import { itemFlowPath } from '../src/item-flow.js';
import { buildWeeklyReview, rebuildWeeklyReviewLocked, setWeeklyReview, weeklyReviewDigestLines, weeklyReviewPath } from '../src/weekly-review.js';

/**
 * 週次レビューの点検の一覧（weekly-review.json）とふりかえりの「週次レビューの点検」の全体を、すべての段が出るVaultで固定する。
 * weekly-review.tsを段ごとのファイルへ分けても、一覧のキーの順・省き方と点検の文が変わらないことを確かめるためのもの。
 * 記録ID・ハッシュ・時刻のように実行ごとに変わる値だけを置き換えて比べる。
 */
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const clock = new Date('2026-12-15T03:00:00Z');
const today = '2026-12-15';

function normalize(text: string): string {
  return text
    .replace(/(?<![A-Z])[A-Z]+-[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Z])/g, '<ID>')
    .replace(/\bREQ-[0-9a-f]{32}\b/g, '<REQ>')
    .replace(/\b[0-9a-f]{64}\b/g, '<HASH>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, '<TIME>');
}

test('すべての段が出るVaultで、週次レビューの一覧とふりかえりの点検の文が変わらない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await addProject(config, { id: 'idle', title: '読書会' });
  await addProject(config, { id: 'empty', title: '空のプロジェクト' });
  await addProject(config, { id: 'tool', title: '集約ツールの試作' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-20T00:00:00Z', receivedAt: '2026-10-20T00:00:00Z',
    text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n- [確認済み] 説明を書く\n- [確認済み] 価格を決める\n- [確認済み] 配布先を探す\n- [確認済み] 競合を調べる\n- [確認済み] 見積もりを送る\n- [確認済み] バックアップを確かめる\n- [確認済み] 図を描く\n## 未解決\n- 配布方法が決まっていない\n- 料金体系をどうするか' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'garden', occurredAt: '2026-09-01T00:00:00Z', receivedAt: '2026-09-01T00:00:00Z',
    text: '## 現在地\n- [確認済み] 畑を借りた\n## 次の一手\n- [確認済み] 苗を買う\n- [確認済み] 柵を直す\n- [確認済み] 水やり当番を決める\n## 未解決\n- 雨の日の対応' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'idle', occurredAt: '2026-09-01T00:00:00Z', receivedAt: '2026-09-01T00:00:00Z',
    text: '## 現在地\n- [確認済み] 本を選んだ\n## 次の一手\n- [確認済み] 日程を決める' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'empty', occurredAt: '2026-12-10T00:00:00Z', receivedAt: '2026-12-10T00:00:00Z',
    text: '## 現在地\n- [確認済み] 始めたばかり' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-15T00:00:00Z', receivedAt: '2026-11-15T00:00:00Z', text: '電球を買う' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-16T00:00:00Z', receivedAt: '2026-11-16T00:00:00Z', text: '保険の書類を出す' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-17T00:00:00Z', receivedAt: '2026-11-17T00:00:00Z', text: 'ゴミの日を確かめる' });
  await organize(config, new MockLlm());

  const hub = (await readNowItems(vault, 'hub'))!.items, garden = (await readNowItems(vault, 'garden'))!.items, unassigned = (await readNowItems(vault, '_unassigned'))!.items;
  const key = (items: typeof hub, text: string) => items.find(i => i.text === text)!.key;

  // 期日: 期限切れ（必ず）・今日・7日以内（目安）・目安を長く過ぎた・見直す日まで休ませる。
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '名前を決める'), due: '2026-12-12', reviewAfter: null, firmness: 'firm', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '説明を書く'), due: today, reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '価格を決める'), due: '2026-12-19', reviewAfter: null, firmness: 'soft', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '図を描く'), due: '2026-11-20', reviewAfter: null, firmness: 'soft', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '配布先を探す'), due: null, reviewAfter: '2027-01-10', source: 'cli' });
  await setItemSchedule(config, { projectId: '_unassigned', itemKey: key(unassigned, '電球を買う'), due: '2026-12-14', reviewAfter: null, source: 'cli' });
  // 続いていない定例（3回続けて見送った）。
  const backup = key(hub, 'バックアップを確かめる');
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup, due: '2026-11-02', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  for (const action of ['done', 'skip', 'skip', 'skip'] as const) {
    const due = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === backup)!.schedule!.due!;
    await completeOccurrence(config, { projectId: 'hub', itemKey: backup, action, due, source: 'cli', now: new Date('2026-10-31T00:00:00Z') });
  }

  // 連絡待ち（見直す日が来たもの）・止まった取りかかり中・AIに任せた・頼まれたこと・決めかねている問い・いつかやる。
  await setItemWait(config, { projectId: 'garden', itemKey: key(garden, '柵を直す'), waiting: { since: '2026-11-12', who: '田中さん' }, source: 'cli', now: clock });
  await setItemSchedule(config, { projectId: 'garden', itemKey: key(garden, '柵を直す'), due: null, reviewAfter: '2026-12-10', source: 'cli' });
  await setItemWait(config, { projectId: '_unassigned', itemKey: key(unassigned, '保険の書類を出す'), waiting: { since: '2026-12-01' }, source: 'cli', now: clock });
  await setItemProgress(config, { projectId: 'garden', itemKey: key(garden, '苗を買う'), progress: { since: '2026-11-01', note: '店を2軒見た' }, source: 'cli', now: new Date('2026-11-01T03:00:00Z') });
  // 取りかかり中の更新日は記録を書いた日時なので、11-01に書いたことにする。
  for (const path of await vault.files('90_system/item-progress')) {
    const record = JSON.parse((await vault.read(path))!);
    await vault.write(path, JSON.stringify({ ...record, created_at: '2026-11-01T03:00:00.000Z' }, null, 2) + '\n');
  }
  await setItemDelegation(config, { projectId: 'hub', itemKey: key(hub, '競合を調べる'), delegation: { since: '2026-11-01', to: 'codex' }, source: 'cli' });
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', source: 'cli' });
  await setItemPromise(config, { projectId: 'hub', itemKey: key(hub, '見積もりを送る'), promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  await setItemOptions(config, { projectId: 'hub', itemKey: key(hub, '料金体系をどうするか'), options: [{ label: '月額' }, { label: '買い切り' }], source: 'cli', now: new Date('2026-11-20T03:00:00Z') });
  await setItemSomeday(config, { projectId: 'garden', itemKey: key(garden, '水やり当番を決める'), someday: { since: '2026-09-10' }, source: 'cli' });

  // 節目・数字・懸念・目標。
  const placed = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る', target: '2026-12-01' }, { title: '正式版' }], source: 'cli' });
  await setItemMilestone(config, { projectId: 'hub', itemKey: key(hub, '利用者に見せる'), milestone: placed.milestoneIds[0]!, source: 'cli' });
  const metrics = await setProjectMetrics(config, { projectId: 'hub', base: null, metrics: [{ name: '利用者', unit: '人', direction: 'up', target: 10 }, { name: '不具合', direction: 'down' }], source: 'cli' });
  await setMetricValue(config, { projectId: 'hub', metric: metrics.metricIds[0]!, on: '2026-12-10', value: 4, source: 'cli' });
  await setProjectConcerns(config, { projectId: 'hub', base: null, decidedAt: '2026-11-01T01:00:00Z', source: 'cli', concerns: [
    { text: '相手の返事が遅れて発注が止まる', weight: 'high', reviewOn: '2026-12-10' },
    { text: 'APIの値上げで費用が合わない', weight: 'high' },
  ] });
  await setGoals(config, { base: null, decidedAt: '2026-10-01T01:00:00Z', source: 'cli', goals: [
    { title: '菜園を軌道に乗せる', start: '2026-10-01', end: '2026-12-10', projectIds: ['garden'] },
    { title: 'βを出す', start: '2026-10-01', end: '2027-01-31', projectIds: ['garden'] },
  ] });

  // 領域・休止・統合。
  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  await setProjectArea(config, { projectId: 'garden', area: '家', expectedHash: await definition('garden'), source: 'cli' });
  await setProjectArea(config, { projectId: 'idle', area: '趣味', expectedHash: await definition('idle'), source: 'cli' });
  await setProjectStatus(config, { projectId: 'idle', status: 'paused', expectedHash: await definition('idle'), source: 'cli' });
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', fromHash: await definition('tool'), intoHash: await definition('hub'), source: 'cli' });
  await setWeeklyReview(config, { on: '2026-12-01', source: 'cli', now: new Date('2026-12-01T03:00:00Z') });

  await rebuildDashboard(config, { now: clock });
  // 残りが続けて増えている置き場（前の4週の残りの記録を積んだとする）。
  const flow = JSON.parse((await vault.read(itemFlowPath))!);
  const thisWeek = flow.snapshots.at(-1).week as string, open = flow.snapshots.at(-1).open.hub as number;
  flow.snapshots = [...[4, 3, 2, 1].map(n => ({ week: addDays(thisWeek, -7 * n), open: { hub: open - n } })), flow.snapshots.at(-1)];
  await vault.write(itemFlowPath, JSON.stringify(flow));

  await vault.withLock(() => rebuildWeeklyReviewLocked(config, vault, clock, {}, true));
  const list = await buildWeeklyReview(config, vault, clock);
  // すべての段が出ていることを先に確かめる（見本のVaultが段を取りこぼすと、分けたときの差分を見落とすため）。
  for (const k of ['areas', 'progress_stale', 'growing', 'lagging_repeats', 'delegated_stale', 'soft_late', 'promise_undated', 'undecided', 'goals', 'concerns'] as const) expect(list[k], k).toBeDefined();
  expect(list.lingering.length && list.waiting.length && list.dated.length).toBeTruthy();
  expect(list.projects.some(p => p.milestone) && list.projects.some(p => p.metrics) && list.projects.some(p => p.stale)).toBe(true);

  await expect(normalize((await vault.read(weeklyReviewPath))!)).toMatchFileSnapshot('__snapshots__/weekly-review-golden.json');
  await expect(normalize(weeklyReviewDigestLines(list, clock, config.timezone).join('\n'))).toMatchFileSnapshot('__snapshots__/weekly-review-golden.digest.md');
}, 60_000);
