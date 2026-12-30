import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { capture } from '../src/capture.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { answerDecisionCheck } from '../src/item-decision-checks.js';
import { setItemOptions } from '../src/item-options.js';
import { setItemProgress } from '../src/item-progress.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { setGoals } from '../src/goals.js';
import { setMetricValue, setProjectMetrics } from '../src/project-metrics.js';
import { setProjectMilestones } from '../src/project-milestones.js';
import { setProjectStatus } from '../src/project-status.js';
import { addProject } from '../src/projects.js';
import { hash } from '../src/storage.js';
import { PeriodNoteError, collectPeriods, periodEntries, periodHomeLine, periodMonthSchema, periodPath, periodText, periodView, readPeriodNotes, setPeriodNote, sumYear, type PeriodMonth } from '../src/period-review.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

/** 今月に動きのあるVault。片付ける操作は今日の記録になるので、確かめる月は今月と、出来事の日付を付けた過去の月にする。 */
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'book', title: '読書会' });
  const today = todayIn(config), month = today.slice(0, 7), at = new Date().toISOString();
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at, receivedAt: at, text: '## 現在地\n- [確認済み] 動いた\n## 次の一手\n- [確認済み] 説明を書く\n- [確認済み] 画面を直す\n- [確認済み] 読み違い\n## 未解決\n- 配布方法が決まっていない' });
  await organize(config, new MockLlm());
  const key = async (text: string) => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === text)!.key;
  return { config, vault, today, month, key };
}

test('月のまとめに、終えたもの・決めたこと・答え合わせ・片付けた項目・数字が、プロジェクトをまたいで入る', async () => {
  const { config, vault, today, month, key } = await fixture();
  await setItemProgress(config, { projectId: 'hub', itemKey: await key('説明を書く'), progress: { since: addDays(today, -12) }, source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: await key('画面を直す'), action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: await key('説明を書く'), action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: await key('読み違い'), action: 'exclude', reason: 'misread', source: 'cli' });
  await setItemOptions(config, { projectId: 'hub', itemKey: await key('配布方法が決まっていない'), options: [{ label: 'ストアで配る' }, { label: '直接渡す' }], source: 'cli' });
  const decided = await setItemResolution(config, { projectId: 'hub', itemKey: await key('配布方法が決まっていない'), action: 'resolve', decision: { chosen: '直接渡す', reason: '早く試せる' }, checkOn: addDays(today, 30), source: 'cli' });
  await answerDecisionCheck(config, { projectId: 'hub', itemKey: await key('配布方法が決まっていない'), resolutionId: decided.resolutionId, outcome: 'good', note: 'すぐ試せた', source: 'cli' });
  await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る' }, { title: '正式版' }], source: 'cli' });
  const milestones = JSON.parse((await vault.read((await vault.files('90_system/project-milestones'))[0]!))!);
  await setProjectMilestones(config, { projectId: 'hub', base: milestones.id, milestones: [{ id: milestones.milestones[0].id, title: 'β版を配る', passedOn: today, note: '10人に届いた' }, { id: milestones.milestones[1].id, title: '正式版' }], source: 'cli' });
  const goals = await setGoals(config, { decidedAt: new Date().toISOString(), base: null, goals: [{ title: '年内にβ版', start: addDays(today, -30), end: today, projectIds: ['hub'] }], source: 'cli' });
  await setGoals(config, { decidedAt: new Date().toISOString(), base: goals.goalsId, goals: [], closed: [{ id: goals.goalIds[0]!, outcome: 'achieved', note: '間に合った' }], source: 'cli' });
  const { metricIds } = await setProjectMetrics(config, { projectId: 'book', base: null, metrics: [{ name: '参加者', unit: '人', direction: 'up' }], source: 'cli' });
  await setMetricValue(config, { projectId: 'book', metric: metricIds[0]!, on: addDays(today, -40), value: 5, source: 'cli' });
  await setMetricValue(config, { projectId: 'book', metric: metricIds[0]!, on: today, value: 9, source: 'cli' });
  await setProjectStatus(config, { projectId: 'book', status: 'done', expectedHash: hash((await vault.read('10_projects/book/project.md'))!), note: '1年続いた', source: 'cli' });

  const v = await periodView(config, month);
  expect(v).toMatchObject({
    complete: false, counts: { inputs: 1, resolved: 3, occurrences: 0 }, problems: [], note: null, previous_note: null,
    finished: [{ project_id: 'book', project: '読書会', on: today, note: '1年続いた' }],
    milestones: [{ project_id: 'hub', title: 'β版を配る', on: today, note: '10人に届いた' }],
    goals: [{ title: '年内にβ版', outcome: 'achieved', on: today, note: '間に合った' }],
    decisions: [{ project_id: 'hub', question: '配布方法が決まっていない', chosen: '直接渡す', reason: '早く試せる', on: today }],
    checks: [{ question: '配布方法が決まっていない', outcome: 'good', note: 'すぐ試せた', on: today }],
    metrics: [{ project_id: 'book', name: '参加者', start: { on: addDays(today, -40), value: 5 }, end: { on: today, value: 9 } }],
    projects: [{ project_id: 'hub', inputs: 1, resolved: 3 }],
  });
  // 取りかかり中が長かったものと、決めた理由のあるものを先に並べる。誤りとして外した項目は入れない。
  expect(v.resolved.map(r => [r.text, r.progress_days ?? null, r.reason ?? null])).toEqual([['説明を書く', 12, null], ['配布方法が決まっていない', null, '早く試せる'], ['画面を直す', null, null]]);
  const own = periodText(v, { personal: true }), shared = periodText(v, { personal: false });
  expect(own).toContain('説明を書く — 集約ツール（取りかかり中12日）');
  expect(own).toContain('- ほか1件');
  expect(own).not.toContain('画面を直す');
  expect(periodText(v, { personal: true, all: true })).toContain('画面を直す');
  for (const personal of ['直接渡す', '早く試せる', 'すぐ試せた', '10人に届いた', '間に合った', '1年続いた']) { expect(own, personal).toContain(personal); expect(shared, personal).not.toContain(personal); }

  // 年は月の足し合わせで、記録のない月も並べる。
  const year = await periodView(config, month.slice(0, 4));
  expect(year.months).toHaveLength(12);
  expect(year.months!.find(m => m.month === month)).toEqual({ month, inputs: 1, resolved: 3, occurrences: 0 });
  expect(year).toMatchObject({ finished: [{ project_id: 'book' }], decisions: [{ chosen: '直接渡す' }], metrics: [{ end: { value: 9 } }] });
  // 未解決へ戻した報告は、片付けた項目から外れる。
  await setItemResolution(config, { projectId: 'hub', itemKey: await key('画面を直す'), action: 'reopen', source: 'cli' });
  expect((await periodView(config, month)).counts.resolved).toBe(2);
});

test('後で未解決に戻した答え合わせ・並びから外した節目・統合したプロジェクトも、その月に残る', async () => {
  const { config, vault, today, month, key } = await fixture(), question = '配布方法が決まっていない', itemKey = await key(question);
  const { resolutionId } = await setItemResolution(config, { projectId: 'hub', itemKey, action: 'resolve', checkOn: addDays(today, 30), source: 'cli' });
  await answerDecisionCheck(config, { projectId: 'hub', itemKey, resolutionId, outcome: 'bad', note: '届かなかった', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey, action: 'reopen', source: 'cli' });
  const placed = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る' }, { title: '正式版' }], source: 'cli' }), [beta, final] = placed.milestoneIds as [string, string];
  const passed = await setProjectMilestones(config, { projectId: 'hub', base: placed.milestonesId, milestones: [{ id: beta, title: 'β版を配る', passedOn: today }, { id: final, title: '正式版' }], source: 'cli' });
  await setProjectMilestones(config, { projectId: 'hub', base: passed.milestonesId, milestones: [{ id: final, title: '正式版' }], source: 'cli' });
  const { metricIds } = await setProjectMetrics(config, { projectId: 'hub', base: null, metrics: [{ name: '参加者', unit: '人', direction: 'up' }], source: 'cli' });
  await setMetricValue(config, { projectId: 'hub', metric: metricIds[0]!, on: today, value: 9, source: 'cli' });
  await setProjectStatus(config, { projectId: 'hub', status: 'done', expectedHash: hash((await vault.read('10_projects/hub/project.md'))!), source: 'cli' });
  const expected = (project_id: string, name: string) => ({
    checks: [{ project_id, project: name, question, outcome: 'bad', on: today, note: '届かなかった' }], milestones: [{ project_id, project: name, title: 'β版を配る', on: today }],
    metrics: [{ project_id, project: name, name: '参加者' }], decisions: [],
  });
  expect(await periodView(config, month)).toMatchObject({ ...expected('hub', '集約ツール'), finished: [{ project_id: 'hub', project: '集約ツール' }] });
  const { readProjectCatalog } = await import('../src/knowledge-scope.js'), { mergeProjects } = await import('../src/project-merges.js');
  const hashes = Object.fromEntries((await readProjectCatalog(vault)).map(p => [p.id, p.hash]));
  await mergeProjects(config, { fromId: 'hub', intoId: 'book', fromHash: hashes.hub!, intoHash: hashes.book!, source: 'cli' });
  // 統合先に読み替える。終えたプロジェクトは、終えたときの名前のまま示す。
  expect(await periodView(config, month)).toMatchObject({ ...expected('book', '読書会'), finished: [{ project_id: 'book', project: '集約ツール' }] });
});

test('年のまとめは、決めたことが多くても落とさない', () => {
  const at = (month: string): PeriodMonth => ({ schema_version: 1, month, timezone: 'Asia/Tokyo', complete: true, generated_at: '2026-01-01T00:00:00Z', counts: { inputs: 0, resolved: 80, occurrences: 0 }, finished: [], milestones: [], goals: [], checks: [], metrics: [], projects: [],
    decisions: Array.from({ length: 80 }, (_, i) => ({ project_id: 'hub', project: '集約ツール', resolution_id: `RES-${i}`, question: `問い${i}`, on: `${month}-01` })), resolved: Array.from({ length: 80 }, (_, i) => ({ project_id: 'hub', project: '集約ツール', section: 'open' as const, text: `問い${i}`, on: `${month}-01` })) });
  const year = sumYear('2026', new Map(['2026-01', '2026-02', '2026-03', '2026-04'].map(m => [m, at(m)])));
  expect([year.decisions.length, year.resolved.length, year.counts.resolved]).toEqual([320, 320, 320]);
});

test('月ごとのまとめは中身が変わった月だけ書き、過去の出来事の日付のメモを書くとその月を作り直す', async () => {
  const { config, vault, today, month } = await fixture();
  const past = addDays(`${month}-01`, -40), pastMonth = past.slice(0, 7);
  await capture(config, { source: 'cli', text: `先月の話 ghp_${'a'.repeat(36)}`, happenedOn: past, occurredAt: new Date().toISOString() });
  await rebuildDashboard(config);
  const read = async (m: string) => vault.read(periodPath(m)), before = { past: await read(pastMonth), now: await read(month) };
  expect(periodMonthSchema.parse(JSON.parse(before.past!))).toMatchObject({ month: pastMonth, complete: true, counts: { inputs: 1, resolved: 0 }, projects: [{ project_id: '_unassigned', inputs: 1 }] });
  expect(periodMonthSchema.parse(JSON.parse(before.now!)).complete).toBe(false);
  await rebuildDashboard(config, { now: new Date(Date.now() + 1000) });
  expect({ past: await read(pastMonth), now: await read(month) }).toEqual(before);
  await capture(config, { source: 'cli', text: 'もう1つ先月の話', happenedOn: past, occurredAt: new Date().toISOString() });
  await rebuildDashboard(config);
  expect(await read(month)).toBe(before.now);
  expect(periodMonthSchema.parse(JSON.parse((await read(pastMonth))!)).counts.inputs).toBe(2);
  expect(today.startsWith(month)).toBe(true);
});

test('月替わりの最初の3日と年末年始だけ、入口を出す', () => {
  expect(Object.fromEntries(['2026-12-03', '2026-12-04', '2026-12-27', '2026-12-28', '2026-12-31', '2027-01-01', '2027-01-03', '2027-01-04', '2027-01-07', '2027-01-08'].map(d => [d, periodEntries(d)]))).toEqual({
    '2026-12-03': ['2026-11'], '2026-12-04': [], '2026-12-27': [], '2026-12-28': ['2026'], '2026-12-31': ['2026'],
    '2027-01-01': ['2026', '2026-12'], '2027-01-03': ['2026', '2026-12'], '2027-01-04': ['2026'], '2027-01-07': ['2026'], '2027-01-08': [],
  });
});

test('入口はHOMEに1行だけ出し、記録のない月には出さない', async () => {
  const { config, vault, month } = await fixture();
  const next = addDays(`${month}-28`, 5).slice(0, 7), clock = new Date(`${next}-02T03:00:00Z`);
  await rebuildDashboard(config, { now: clock });
  const home = (await vault.read('HOME.md'))!;
  expect(home.match(/^ふりかえり: .*$/gm)).toHaveLength(1);
  expect(home).toContain(`\`ctx period ${month}\``);
  await rebuildDashboard(config, { now: new Date(`${next}-15T03:00:00Z`) });
  expect(await vault.read('HOME.md')).not.toContain('ふりかえり: 20');
  expect(periodHomeLine((await collectPeriods(config, vault)).months, '2020-05-02')).toBe('');
});

test('ひとことは書き直し・取り消しができ、次の月を開くと前のひとことが先頭に出て、まだ始まっていない月は断る', async () => {
  const { config, vault, today, month } = await fixture();
  const last = addDays(`${month}-01`, -1).slice(0, 7), /* 暦の月は区切りより先に替わるので、2つ先の月にする。 */ next = addDays(`${month}-28`, 40).slice(0, 7), set = (period: string, note: string | null, id?: string) => setPeriodNote(config, { period, note, source: 'cli', ...(id ? { sourceEventId: id } : {}) });
  await set(last, '調べ物は先に終わりを決める', 'a');
  expect(await set(last, '調べ物は先に終わりを決める', 'a')).toMatchObject({ deduped: true });
  await expect(set(last, '別の文', 'a')).rejects.toThrow('同じ受付ID');
  expect(await periodView(config, month)).toMatchObject({ note: null, previous_note: { period: last, note: '調べ物は先に終わりを決める' } });
  await set(month, '人に話すと決まりやすかった');
  await set(month, '人に話すと早く決まった\n来月も続ける');
  await set(today.slice(0, 4), '1年のひとこと');
  const text = periodText(await periodView(config, month), { personal: true });
  expect(text.indexOf('> 調べ物は先に終わりを決める')).toBeLessThan(text.indexOf('メモ1件'));
  expect(text).toContain('## ひとこと\n> 人に話すと早く決まった\n> 来月も続ける');
  expect(periodText(await periodView(config, month), { personal: false })).not.toContain('人に話すと');
  await set(month, ' \n');
  expect((await periodView(config, month)).note).toBeNull();
  await expect(set(next, '先の月')).rejects.toThrow(PeriodNoteError);
  await expect(set(month, 'あ'.repeat(301))).rejects.toThrow('300文字');
  await expect(set('2026-13', 'だめ')).rejects.toThrow('期間は');
  await vault.write('90_system/period-notes/PN-01JZZZZZZZZZZZZZZZZZZZZZZZ.json', '{');
  expect((await readPeriodNotes(vault)).problems).toHaveLength(1);
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain('月・年のひとことの記録が不正です');
});
