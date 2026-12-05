import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildDigest } from '../src/digest.js';
import { UNASSIGNED_SCOPE, nowItemsPath, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemSomeday } from '../src/item-somedays.js';
import { FLOW_WEEKS, buildItemFlow, itemFlowPath, itemFlowSchema, weekOf } from '../src/item-flow.js';
import { buildWeeklyReview } from '../src/weekly-review.js';
import { rebuildNow } from '../src/views.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] バックアップを確かめる\n- [確認済み] 請求書を出す\n- [確認済み] 名前を決める\n- [確認済み] 見積もりを取る\n- [確認済み] 説明を書く';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items, key = (text: string) => items.find(i => i.text === text)!.key;
  const thisWeek = weekOf(todayIn(config.timezone));
  const read = async () => itemFlowSchema.parse(JSON.parse((await vault.read(itemFlowPath))!));
  return { config, vault, key, thisWeek, read };
}

test('週は月曜始まりで数える', () => {
  expect(weekOf('2026-12-05')).toBe('2026-11-30');
  expect(weekOf('2026-11-30')).toBe('2026-11-30');
  expect(weekOf('2026-12-06')).toBe('2026-11-30');
});

test('HOMEを作るたびに今週の残りを積み、片付けた数を記録から週ごとに数える', async () => {
  const { config, vault, key, thisWeek, read } = await fixture();
  await rebuildDashboard(config);
  let flow = await read();
  expect(flow.weeks).toHaveLength(FLOW_WEEKS);
  expect(flow.weeks.at(-1)).toEqual({ week: thisWeek, open: 5, added: null, closed: { resolved: 0, excluded: 0, rounds: 0, someday: 0 } });
  // 積む前の週は推定で埋めない。
  expect(flow.weeks[0]).toMatchObject({ week: addDays(thisWeek, -7 * (FLOW_WEEKS - 1)), open: null, added: null });
  expect(flow.scopes).toEqual([expect.objectContaining({ scope: 'hub', title: '集約ツール', growing: false })]);

  await setItemResolution(config, { projectId: 'hub', itemKey: key('名前を決める'), action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: key('見積もりを取る'), action: 'exclude', reason: 'outdated', source: 'cli' });
  await setItemSomeday(config, { projectId: 'hub', itemKey: key('説明を書く'), someday: { since: addDays(todayIn(config.timezone), -1) }, source: 'cli' });
  // 定例の回の完了も片付けた数に入れる。定例は次の回を待っている間も残りに数える（回の完了で残りを減らさない）。
  const due = addDays(todayIn(config.timezone), -1);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key('請求書を出す'), due, reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await completeOccurrence(config, { projectId: 'hub', itemKey: key('請求書を出す'), action: 'done', due, source: 'cli' });
  await rebuildDashboard(config);
  flow = await read();
  expect(flow.weeks.at(-1)).toMatchObject({ open: 2, closed: { resolved: 1, excluded: 1, rounds: 1, someday: 1 } });
  expect(flow.snapshots).toEqual([{ week: thisWeek, open: { hub: 2 } }]);
  // 「いつかやる」の見直し（そのまま）は、移した数に数えない。
  await setItemSomeday(config, { projectId: 'hub', itemKey: key('説明を書く'), someday: { since: addDays(todayIn(config.timezone), -1), reviewed: todayIn(config.timezone) }, source: 'cli' });
  expect((await buildItemFlow(config, vault)).weeks.at(-1)?.closed.someday).toBe(1);
  // 戻した完了は数えない。
  await setItemResolution(config, { projectId: 'hub', itemKey: key('名前を決める'), action: 'reopen', source: 'cli' });
  expect((await buildItemFlow(config, vault)).weeks.at(-1)?.closed.resolved).toBe(0);
}, 60_000);

test('前の週の残りから増えた数を出し、続けて増えている置き場を週次レビューとふりかえりに示す', async () => {
  const { config, vault, thisWeek, read } = await fixture();
  // 前の4週に、HOMEが積んだ残りの記録があるとする（1→2→3→4、今週は5）。
  const snapshots = [1, 2, 3, 4].map((n, i) => ({ week: addDays(thisWeek, -7 * (4 - i)), open: { hub: n } }));
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots }));
  await rebuildDashboard(config);
  const flow = await read();
  expect(flow.snapshots.map(s => s.open.hub)).toEqual([1, 2, 3, 4, 5]);
  expect(flow.weeks.at(-1)).toMatchObject({ open: 5, added: 1 });
  expect(flow.weeks.at(-4)).toMatchObject({ open: 2, added: 1 });
  expect(flow.weeks.at(-5)).toMatchObject({ open: 1, added: null });
  expect(flow.scopes[0]).toMatchObject({ scope: 'hub', growing: true });

  const list = await buildWeeklyReview(config, vault);
  expect(list).toMatchObject({ growing: [{ scope: 'hub', title: '集約ツール', open: 5 }], growing_weeks: 4 });
  const digest = await buildDigest(config);
  expect(digest).toContain('## 増えた・片付けた（週ごと）');
  expect(digest).toContain(`| ${thisWeek}〜 | 1 | 0 | 5 |`);
  expect(digest).toContain('残りが4週続けて増えているもの: 集約ツール（残り5件）');
  expect(digest).toContain('残りが4週続けて増えているもの（足すより減らす判断が要るか。「いつかやる」へ移す・やめる）: [集約ツール](10_projects/hub/NOW.md)（残り5件）');

  // 項目一覧を読めなかった置き場は、今週の前の値を残す。
  await vault.write('90_system/now-items/hub.json', '{');
  await rebuildDashboard(config);
  expect((await read()).snapshots.at(-1)).toEqual({ week: thisWeek, open: { hub: 5 } });
  await rebuildNow(config, 'hub');
  // 壊れた記録は今週から積み直す。
  await vault.write(itemFlowPath, '{');
  await rebuildDashboard(config);
  expect((await read()).snapshots).toEqual([{ week: thisWeek, open: { hub: 5 } }]);
}, 60_000);

test('定例の回の完了と、残りに数えていない項目の片付けでは、増えた数を水増ししない', async () => {
  const { config, vault, key, thisWeek } = await fixture();
  const today = todayIn(config.timezone), added = async () => (await buildItemFlow(config, vault)).weeks.at(-1);
  // 前の週の残りは5件（今と同じ）。
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open: { hub: 5 } }] }));
  expect(await added()).toMatchObject({ open: 5, added: 0 });
  // 毎週の定例の回を済ませても、次の回を待つ間も1件として残りに数えるので、残りも増えた数も変わらない。
  const due = addDays(today, -1);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key('請求書を出す'), due, reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await completeOccurrence(config, { projectId: 'hub', itemKey: key('請求書を出す'), action: 'done', due, source: 'cli' });
  expect(await added()).toMatchObject({ open: 5, added: 0, closed: { rounds: 1 } });
  // 次の回を待っている定例をやめる（完了にする）と、残りが1つ減り、増えた数は変わらない。
  await setItemResolution(config, { projectId: 'hub', itemKey: key('請求書を出す'), action: 'resolve', source: 'cli' });
  expect(await added()).toMatchObject({ open: 4, added: 0, closed: { resolved: 1, rounds: 1 } });
  // 「いつかやる」へ移すと残りが1つ減る。その項目を「いつかやる」のまま外しても、残りは減らないので増えた数に足し戻さない。
  await setItemSomeday(config, { projectId: 'hub', itemKey: key('説明を書く'), someday: { since: today }, source: 'cli' });
  expect(await added()).toMatchObject({ open: 3, added: 0, closed: { resolved: 1, someday: 1 } });
  await setItemResolution(config, { projectId: 'hub', itemKey: key('説明を書く'), action: 'exclude', reason: 'outdated', source: 'cli' });
  expect(await added()).toMatchObject({ open: 3, added: 0, closed: { resolved: 1, excluded: 1, rounds: 1, someday: 1 } });
  // ふつうの項目を片付けたときは、これまでどおり足し戻す（残り2・増えた0）。新しい項目が増えれば増えた数に出る。
  await setItemResolution(config, { projectId: 'hub', itemKey: key('名前を決める'), action: 'resolve', source: 'cli' });
  expect(await added()).toMatchObject({ open: 2, added: 0 });
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: new Date().toISOString(), text: '領収書を整理する' });
  expect(await added()).toMatchObject({ open: 3, added: 1 });
}, 60_000);

test('全体の増えた数は置き場ごとの合計で、プロジェクト未定の一覧を読めない回も今週の残りを残す', async () => {
  const { config, vault, thisWeek } = await fixture();
  await addProject(config, { id: 'app', title: 'アプリ' });
  await capture(config, { source: 'cli', kind: 'action', project: 'app', occurredAt: new Date().toISOString(), text: '画面を直す' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: new Date().toISOString(), text: '引っ越しの準備をする' });
  // 前の週は hub 3件・app 4件。今週は hub 5件（2件増えた）・app 1件（作業要約の置き換えなどで3件消えた）。
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open: { hub: 3, app: 4 } }] }));
  await rebuildDashboard(config);
  const flow = itemFlowSchema.parse(JSON.parse((await vault.read(itemFlowPath))!));
  expect(flow.scopes.find(s => s.scope === 'hub')!.weeks.at(-1)).toMatchObject({ open: 5, added: 2 });
  expect(flow.scopes.find(s => s.scope === 'app')!.weeks.at(-1)).toMatchObject({ open: 1, added: 0 });
  // 消えた分で打ち消さない（全体が hub だけの数より小さくならない）。
  expect(flow.weeks.at(-1)).toMatchObject({ open: 7, added: 2 });
  expect(flow.snapshots.at(-1)).toEqual({ week: thisWeek, open: { hub: 5, app: 1, [UNASSIGNED_SCOPE]: 1 } });
  // プロジェクト未定の一覧を読めなかった回は、今週の前の値を残す（落とさない）。
  await vault.write(nowItemsPath(UNASSIGNED_SCOPE), '{');
  expect((await buildItemFlow(config, vault)).snapshots.at(-1)).toEqual({ week: thisWeek, open: { hub: 5, app: 1, [UNASSIGNED_SCOPE]: 1 } });
}, 60_000);
