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
import { setItemSchedule } from '../src/item-schedules.js';
import { setItemWait } from '../src/item-waits.js';
import { setItemSomeday } from '../src/item-somedays.js';
import { setItemProgress } from '../src/item-progress.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { setItemEffort } from '../src/item-efforts.js';
import { setItemSteps } from '../src/item-steps.js';
import { setProjectStatus } from '../src/project-status.js';
import { setProjectArea } from '../src/project-areas.js';
import { setDayClose } from '../src/day-closes.js';

/**
 * HOMEの全体を、期日・定例・連絡待ち・取りかかり中・先待ち・いつかやる・領域・休止・プロジェクト未定の行動を含むVaultで固定する。
 * dashboard.tsを欄ごとのファイルへ分けても、HOMEの出力が変わらないことを確かめるためのもの。
 * 記録ID・ハッシュ・時刻のように実行ごとに変わる値だけを置き換えて比べる。
 */
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const clock = new Date('2026-11-20T03:00:00Z');

function normalize(text: string): string {
  return text
    .replace(/(?<![A-Z])[A-Z]+-[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Z])/g, '<ID>')
    .replace(/\bREQ-[0-9a-f]{32}\b/g, '<REQ>')
    .replace(/\b[0-9a-f]{64}\b/g, '<HASH>')
    // 項目を片付けた日時は実際の時計で付く。
    .replace(/(項目の完了: )\d{4}-\d{2}-\d{2} \d{2}:\d{2}（\d+日前）/g, '$1<TIME>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, '<TIME>');
}

test('記録の多いVaultのHOMEの全体が変わらない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await addProject(config, { id: 'idle', title: '読書会' });
  await addProject(config, { id: 'tool', title: '集約ツールの試作' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-10T00:00:00Z', receivedAt: '2026-11-10T00:00:00Z',
    text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n- [確認済み] 説明を書く\n- [確認済み] 価格を決める\n- [確認済み] 配布先を探す\n- [確認済み] 問い合わせ窓口を作る\n## 未解決\n- 配布方法が決まっていない' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'garden', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z',
    text: '## 現在地\n- [確認済み] 畑を借りた\n## 次の一手\n- [確認済み] 苗を買う\n- [確認済み] 土を耕す\n- [確認済み] 水やり当番を決める\n- [確認済み] 柵を直す\n- [確認済み] 肥料を選ぶ\n## 未解決\n- 雨の日の対応' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'idle', occurredAt: '2026-09-01T00:00:00Z', receivedAt: '2026-09-01T00:00:00Z',
    text: '## 現在地\n- [確認済み] 本を選んだ\n## 次の一手\n- [確認済み] 日程を決める' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-15T00:00:00Z', receivedAt: '2026-11-15T00:00:00Z', text: '電球を買う' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-16T00:00:00Z', receivedAt: '2026-11-16T00:00:00Z', text: '保険の書類を出す' });
  await organize(config, new MockLlm());
  // 整理待ちのメモも1件残す（受領と整理状況）。
  await capture(config, { source: 'file', kind: 'memo', occurredAt: '2026-11-19T00:00:00Z', receivedAt: '2026-11-19T00:00:00Z', text: 'あとで考える' });

  const hub = (await readNowItems(vault, 'hub'))!.items, garden = (await readNowItems(vault, 'garden'))!.items;
  const key = (items: typeof hub, text: string) => items.find(i => i.text === text)!.key;
  const unassigned = (await readNowItems(vault, '_unassigned'))!.items;

  // 期日: 期限切れ・今日・7日以内・見直す日まで休ませる・定例（次の回待ち）。
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '名前を決める'), due: '2026-11-18', reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '説明を書く'), due: '2026-11-20', reviewAfter: null, source: 'cli' });
  await setItemEffort(config, { projectId: 'hub', itemKey: key(hub, '説明を書く'), effort: 'hour', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '価格を決める'), due: '2026-11-25', reviewAfter: null, source: 'cli' });
  await setItemSteps(config, { projectId: 'hub', itemKey: key(hub, '価格を決める'), steps: { items: ['相場を調べる', '原価を出す', '決める'], done: 1 }, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key(hub, '配布先を探す'), due: null, reviewAfter: '2026-12-01', source: 'cli' });
  await setItemSchedule(config, { projectId: 'garden', itemKey: key(garden, '肥料を選ぶ'), due: '2026-11-27', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await setItemSchedule(config, { projectId: '_unassigned', itemKey: key(unassigned, '電球を買う'), due: '2026-11-19', reviewAfter: null, source: 'cli' });

  // 取りかかり中・先に済ませること（先待ちと動けるようになった項目）・連絡待ち（確認が来たもの）・いつかやる。
  await setItemProgress(config, { projectId: 'garden', itemKey: key(garden, '苗を買う'), progress: { since: '2026-11-17', note: '店を2軒見た' }, source: 'cli', now: clock });
  await setItemBlocks(config, { projectId: 'garden', itemKey: key(garden, '土を耕す'), after: [{ projectId: 'garden', itemKey: key(garden, '苗を買う') }], source: 'cli' });
  await setItemBlocks(config, { projectId: 'hub', itemKey: key(hub, '利用者に見せる'), after: [{ projectId: 'hub', itemKey: key(hub, '配布方法が決まっていない') }], source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: key(hub, '配布方法が決まっていない'), action: 'resolve', source: 'cli' });
  await setItemWait(config, { projectId: 'garden', itemKey: key(garden, '柵を直す'), waiting: { since: '2026-11-12', who: '田中さん' }, source: 'cli', now: clock });
  await setItemSchedule(config, { projectId: 'garden', itemKey: key(garden, '柵を直す'), due: null, reviewAfter: '2026-11-19', source: 'cli' });
  await setItemWait(config, { projectId: '_unassigned', itemKey: key(unassigned, '保険の書類を出す'), waiting: { since: '2026-11-18' }, source: 'cli', now: clock });
  await setItemSomeday(config, { projectId: 'garden', itemKey: key(garden, '水やり当番を決める'), someday: { since: '2026-11-19' }, source: 'cli' });

  // 領域と休止。
  const gardenPath = '10_projects/garden/project.md', idlePath = '10_projects/idle/project.md';
  await setProjectArea(config, { projectId: 'garden', area: '家', expectedHash: hash((await vault.read(gardenPath))!), source: 'cli' });
  await setProjectStatus(config, { projectId: 'idle', status: 'paused', expectedHash: hash((await vault.read(idlePath))!), source: 'cli' });

  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', fromHash: await definition('tool'), intoHash: await definition('hub'), source: 'cli' });

  await setDayClose(config, { action: 'close', on: '2026-11-19', note: '苗の店をもう1軒見る', source: 'cli', now: clock });

  await rebuildDashboard(config, { now: clock });
  const home = normalize((await vault.read('HOME.md'))!);
  await expect(home).toMatchFileSnapshot('__snapshots__/dashboard-golden.home.md');
});
