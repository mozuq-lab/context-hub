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

test('全体の増えた数は置き場をまとめて数え（移した行動は入れない）、プロジェクト未定の一覧を読めない回も今週の残りを残す', async () => {
  const { config, vault, thisWeek } = await fixture();
  await addProject(config, { id: 'app', title: 'アプリ' });
  await capture(config, { source: 'cli', kind: 'action', project: 'app', occurredAt: new Date().toISOString(), text: '画面を直す' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: new Date().toISOString(), text: '引っ越しの準備をする' });
  // 前の週は hub 3件・app 1件。今週は hub 5件（2件増えた）・app 1件。
  const previous = (open: Record<string, number>) => vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open }] }));
  await previous({ hub: 3, app: 1 });
  await rebuildDashboard(config);
  let flow = itemFlowSchema.parse(JSON.parse((await vault.read(itemFlowPath))!));
  const last = (scope?: string) => (scope ? flow.scopes.find(s => s.scope === scope)! : flow).weeks.at(-1);
  expect(last('hub')).toMatchObject({ open: 5, added: 2 });
  expect(last('app')).toMatchObject({ open: 1, added: 0 });
  expect(last()).toMatchObject({ open: 7, added: 2 });
  expect(flow.snapshots.at(-1)).toEqual({ week: thisWeek, open: { hub: 5, app: 1, [UNASSIGNED_SCOPE]: 1 } });
  // 行動を hub へ足して app へ移す。移した先の app は1件増えたが、全体では足した1件だけが増えている（移した分を二重に数えない）。
  const extra = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: new Date().toISOString(), text: '領収書を整理する' });
  const moving = (await readNowItems(vault, 'hub'))!.items.find(i => i.input_id === extra.inputId)!;
  const { moveAction } = await import('../src/action-moves.js');
  await moveAction(config, { from: 'hub', itemKey: moving.key, to: 'app', source: 'cli', occurredAt: new Date().toISOString() });
  flow = await buildItemFlow(config, vault);
  expect(last('hub')).toMatchObject({ open: 5, added: 2 });
  expect(last('app')).toMatchObject({ open: 2, added: 1 });
  expect(last()).toMatchObject({ open: 8, added: 3 });
  // ある置き場で項目が消えた（作業要約の置き換えなど）週は、全体が置き場ごとの数より小さくなることがある（全体はまとめた残りの差で数える）。
  await previous({ hub: 3, app: 4 });
  flow = await buildItemFlow(config, vault);
  expect(last('hub')).toMatchObject({ added: 2 });
  expect(last('app')).toMatchObject({ added: 0 });
  expect(last()).toMatchObject({ open: 8, added: 0 });
  // プロジェクト未定の一覧を読めなかった回は、今週の前の値を残す（落とさない）。
  await rebuildDashboard(config);
  await vault.write(nowItemsPath(UNASSIGNED_SCOPE), '{');
  expect((await buildItemFlow(config, vault)).snapshots.at(-1)).toEqual({ week: thisWeek, open: { hub: 5, app: 2, [UNASSIGNED_SCOPE]: 1 } });
}, 60_000);

test('プロジェクト未定の最後の行動をプロジェクトへ移しても、全体の増えた数に入れない', async () => {
  const { config, vault, thisWeek } = await fixture();
  await addProject(config, { id: 'app', title: 'アプリ' });
  await capture(config, { source: 'cli', kind: 'action', project: 'app', occurredAt: new Date().toISOString(), text: '画面を直す' });
  const moved = await capture(config, { source: 'cli', kind: 'action', occurredAt: new Date().toISOString(), text: '引っ越しの準備をする' });
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open: { hub: 5, app: 1, [UNASSIGNED_SCOPE]: 1 } }] }));
  expect((await buildItemFlow(config, vault)).weeks.at(-1)).toMatchObject({ open: 7, added: 0 });
  const item = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.input_id === moved.inputId)!;
  const { moveAction } = await import('../src/action-moves.js');
  await moveAction(config, { from: UNASSIGNED_SCOPE, itemKey: item.key, to: 'hub', source: 'cli', occurredAt: new Date().toISOString() });
  const flow = await buildItemFlow(config, vault);
  expect(flow.scopes.map(s => s.scope).sort()).toEqual(['app', 'hub']);
  expect(flow.snapshots.at(-1)).toEqual({ week: thisWeek, open: { hub: 6, app: 1, [UNASSIGNED_SCOPE]: 0 } });
  expect(flow.weeks.at(-1)).toMatchObject({ open: 7, added: 0 });
}, 60_000);

test('「いつかやる」の印は、同じ本文でも別の行や本人が追加した行動の片付けに当てない', async () => {
  const { config, vault, key, thisWeek } = await fixture();
  const today = todayIn(config.timezone), week = async () => (await buildItemFlow(config, vault)).weeks.at(-1);
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open: { hub: 5 } }] }));
  await setItemSomeday(config, { projectId: 'hub', itemKey: key('説明を書く'), someday: { since: today }, source: 'cli' });
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: new Date().toISOString(), text: '説明を書く' });
  expect(await week()).toMatchObject({ open: 5, added: 1 });
  // 同じ本文の行動を片付けた。行動は「いつかやる」になかったので、残りを減らした片付けとして足し戻す。
  const own = (await readNowItems(vault, 'hub'))!.items.find(i => i.input_id === action.inputId)!;
  await setItemResolution(config, { projectId: 'hub', itemKey: own.key, action: 'resolve', source: 'cli' });
  expect(await week()).toMatchObject({ open: 4, added: 1 });
}, 60_000);

test('「いつかやる」にある間に片付けたかは記録から決め、一覧が入れ替わっても同じ週の増えた数を変えない', async () => {
  const { config, vault, thisWeek } = await fixture();
  const today = todayIn(config.timezone), week = async () => (await buildItemFlow(config, vault)).weeks.at(-1);
  const keyOf = async (text: string) => (await readNowItems(vault, 'hub'))!.items.filter(i => i.text === text && i.resolution === null).at(-1)!.key;
  // 同じ行を含む作業要約がもう一度届くと、行のキーが変わる（印は同じ本文の行へ引き継ぐ）。
  let n = 0;
  const again = async () => {
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: new Date(Date.now() + ++n).toISOString(), text: `${summary}\n- [確認済み] 追加の確認${n}` });
    await organize(config, new MockLlm());
  };
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open: { hub: 5 } }] }));
  // 「いつかやる」へ移した行のキーが作業要約で変わり、その後で片付けた。残りに数えていなかったので、増えた数に足し戻さない。
  const first = await keyOf('説明を書く');
  await setItemSomeday(config, { projectId: 'hub', itemKey: first, someday: { since: today }, source: 'cli' });
  expect(await week()).toMatchObject({ open: 4, added: 0 });
  await again();
  const second = await keyOf('説明を書く');
  expect(second).not.toBe(first);
  const before = (await week())!;
  await setItemResolution(config, { projectId: 'hub', itemKey: second, action: 'resolve', source: 'cli' });
  expect(await week()).toMatchObject({ open: before.open, added: before.added, closed: { resolved: 1, someday: 1 } });
  // 次の作業要約で一覧が入れ替わっても、同じ片付けの扱いは変わらない（残りが変わらなければ、増えた数も変わらない）。
  const settled = (await week())!;
  await again();
  const replaced = (await week())!;
  expect(replaced.added! - replaced.open!).toBe(settled.added! - settled.open!);
}, 60_000);

test('先に片付いた項目の「いつかやる」の印は、同じ本文で出直した行の片付けに引き継がない', async () => {
  const { config, vault, key, thisWeek } = await fixture();
  const today = todayIn(config.timezone), week = async () => (await buildItemFlow(config, vault)).weeks.at(-1);
  await vault.write(itemFlowPath, JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: 4, weeks: [], scopes: [], snapshots: [{ week: addDays(thisWeek, -7), open: { hub: 5 } }] }));
  // 「いつかやる」へ移して、そのまま片付けた（残りは4のまま、増えた数は0）。
  await setItemSomeday(config, { projectId: 'hub', itemKey: key('説明を書く'), someday: { since: today }, source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: key('説明を書く'), action: 'resolve', source: 'cli' });
  expect(await week()).toMatchObject({ open: 4, added: 0 });
  // 同じ本文の行が作業要約で出直すと、ふつうの項目として残りに数える（1件増えた）。
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: new Date().toISOString(), text: summary });
  await organize(config, new MockLlm());
  const again = (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '説明を書く' && i.resolution === null)!;
  expect(again.someday ?? null).toBeNull();
  expect(await week()).toMatchObject({ open: 5, added: 1 });
  // その行を片付けると残りが1つ減る。残りを減らした片付けなので足し戻し、増えた数は1のまま。
  await setItemResolution(config, { projectId: 'hub', itemKey: again.key, action: 'resolve', source: 'cli' });
  expect(await week()).toMatchObject({ open: 4, added: 1, closed: { resolved: 2, someday: 1 } });
}, 60_000);
