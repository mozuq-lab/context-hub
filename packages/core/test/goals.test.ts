import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject, readProjects } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { doctor } from '../src/doctor.js';
import { ingest, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildHistory } from '../src/history.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { setProjectStatus } from '../src/project-status.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { hash, type Vault } from '../src/storage.js';
import { goalPhase, goalProjectIds, goalSummaries, goalSummaryLabel, latestGoals, readGoals, setGoals, unlinkedProjects, type Goal } from '../src/goals.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる';
const definition = async (vault: Vault, id: string) => (await vault.read(`10_projects/${id}/project.md`))!;

/** 動いているhub、14日以上前に動いたtool、記録のないdocs、休止したrest。 */
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'tool', title: 'まとめツール' });
  await addProject(config, { id: 'docs', title: '説明書' });
  await addProject(config, { id: 'rest', title: '休んでいる仕事' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-12-15T00:00:00Z', receivedAt: '2026-12-15T00:00:00Z', text: summary });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'tool', occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  await setProjectStatus(config, { projectId: 'rest', status: 'paused', expectedHash: hash(await definition(vault, 'rest')), source: 'cli' });
  return { config, vault };
}
const goal = (extra: Partial<Goal> = {}): Goal => ({ id: 'GL-01JZ0000000000000000000000', title: 'βを出す', start: '2026-12-01', end: '2027-02-28', project_ids: ['hub'], since: '2026-12-01', ...extra });

test('期間の状態と、結んだプロジェクトの読み替え', () => {
  expect(goalPhase(goal(), '2026-11-30')).toBe('upcoming');
  expect(goalPhase(goal(), '2026-12-01')).toBe('active');
  expect(goalPhase(goal(), '2027-02-28')).toBe('active');
  expect(goalPhase(goal(), '2027-03-01')).toBe('ended');
  const projects = [{ id: 'hub', title: 'A', status: 'active' }, { id: 'tool', title: 'B', status: 'active', merged_into: 'hub' }] as never;
  expect(goalProjectIds(goal({ project_ids: ['tool', 'hub', 'gone'] }), projects)).toEqual(['hub']);
});

test('目標を置くと、HOMEに残りの日数と結んだプロジェクトの動きが出て、動いていない目標と終わった目標は週次レビューに出る', async () => {
  const { config, vault } = await fixture();
  const clock = new Date('2026-12-17T03:00:00Z');
  // 新しく結べるのは進行中のプロジェクトだけ。
  await expect(setGoals(config, { base: null, decidedAt: clock.toISOString(), source: 'cli', goals: [{ title: '休みを片付ける', start: '2026-12-01', end: '2027-01-31', projectIds: ['rest'] }] })).rejects.toMatchObject({ reason: { code: 'goal-refused', cause: 'project-not-active' } });
  await expect(setGoals(config, { base: null, decidedAt: clock.toISOString(), source: 'cli', goals: [{ title: 'x', start: '2026-12-01', end: '2027-01-31', projectIds: ['nope'] }] })).rejects.toMatchObject({ reason: { code: 'goal-refused', cause: 'project-missing' } });
  // 期間は6か月ほどまで。
  await expect(setGoals(config, { base: null, decidedAt: clock.toISOString(), source: 'cli', goals: [{ title: 'x', start: '2026-12-01', end: '2027-07-01', projectIds: ['hub'] }] })).rejects.toThrow('183日');
  const placed = await setGoals(config, { base: null, decidedAt: '2026-12-01T01:00:00Z', source: 'cli', goals: [
    { title: '新サービスのβを出す', doneWhen: '10人に使ってもらう', start: '2026-12-01', end: '2027-01-27', projectIds: ['hub', 'tool'] },
    { title: '体力をつける', start: '2026-10-01', end: '2026-12-10', projectIds: ['docs'] },
    { title: '説明を整える', start: '2026-12-01', end: '2027-02-28', projectIds: ['tool'] },
  ] });
  expect(placed.goalIds).toHaveLength(3);
  // 同じ名前は2つ置けない。baseが今と違えば断る。
  await expect(setGoals(config, { base: placed.goalsId, decidedAt: clock.toISOString(), source: 'cli', goals: [{ title: '体力をつける', start: '2026-12-01', end: '2027-01-31', projectIds: ['hub'] }, { title: '体力をつける ', start: '2026-12-01', end: '2027-01-31', projectIds: ['hub'] }] })).rejects.toThrow();
  await expect(setGoals(config, { base: null, decidedAt: clock.toISOString(), source: 'cli', goals: [] })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'changed' } });

  const goals = latestGoals((await readGoals(vault)).records)!.goals, projects = await readProjects(config);
  const activity = new Map([['hub', '2026-12-15T00:00:00Z'], ['tool', '2026-11-20T00:00:00Z']]);
  const summaries = goalSummaries(goals, projects, activity, clock, config.timezone);
  expect(summaries.map(s => [s.phase, s.active, s.moved, s.quiet])).toEqual([['active', 2, 1, false], ['ended', 1, 0, false], ['active', 1, 0, true]]);
  expect(goalSummaryLabel(summaries[0]!)).toBe('残り41日・結んだ2プロジェクトのうち14日で動いたのは1つ');
  expect(goalSummaryLabel(summaries[1]!)).toBe('期間が終わりました（2026-12-10）・結んだプロジェクトは14日動いていない');
  expect(unlinkedProjects(goals, projects).map(p => p.id)).toEqual([]);

  await rebuildDashboard(config, { now: clock });
  const home = (await vault.read('HOME.md'))!, section = home.slice(home.indexOf('## 目標'), home.indexOf('## 次の一手'));
  expect(section).toContain('## 目標（3件）');
  expect(section).toContain('- 1. 新サービスのβを出す — 残り41日・結んだ2プロジェクトのうち14日で動いたのは1つ（2026-12-01〜2027-01-27）');
  expect(section).toContain('  - 達成の目安: 10人に使ってもらう');
  expect(section).toContain('  - [集約ツール](10_projects/hub/project.md)（2026-12-15に動いた）');
  expect(section).toContain('  - [まとめツール](10_projects/tool/project.md)（14日動いていない）');
  expect(section).toContain('期間が終わった目標が1件あります');
  expect(section).toContain('動いていない目標が1件あります');

  const list = await buildWeeklyReview(config, vault, clock);
  expect(list.goals?.map(g => [g.title, g.ended, g.quiet])).toEqual([['体力をつける', true, false], ['説明を整える', false, true]]);
  expect(weeklyReviewDigestLines(list, clock, config.timezone).join('\n')).toContain('見直す目標（2件。');

  // 持ち越す（期間を延ばす）・達成で閉じる。閉じた目標は並びから外れ、経緯に残る。
  const [beta, body, docs] = goals as [Goal, Goal, Goal];
  const closed = await setGoals(config, { base: placed.goalsId, decidedAt: clock.toISOString(), source: 'cli', closed: [{ id: body.id, outcome: 'achieved', note: '週3回続いた' }], goals: [
    { id: beta.id, title: beta.title, doneWhen: beta.done_when ?? null, start: beta.start, end: '2027-02-27', projectIds: beta.project_ids },
    { id: docs.id, title: docs.title, start: docs.start, end: docs.end, projectIds: ['tool', 'hub'] },
  ] });
  const after = latestGoals((await readGoals(vault)).records)!;
  expect(after.id).toBe(closed.goalsId);
  expect(after.goals.map(g => [g.id, g.end, g.since])).toEqual([[beta.id, '2027-02-27', '2026-12-01'], [docs.id, docs.end, '2026-12-01']]);
  expect(after.closed).toMatchObject([{ id: body.id, outcome: 'achieved', note: '週3回続いた', on: '2026-12-17', project_ids: ['docs'] }]);
  // 同じ並びは断る。
  await expect(setGoals(config, { base: closed.goalsId, decidedAt: clock.toISOString(), source: 'cli', goals: after.goals.map(g => ({ id: g.id, title: g.title, doneWhen: g.done_when ?? null, start: g.start, end: g.end, projectIds: g.project_ids })) })).rejects.toMatchObject({ reason: { cause: 'unchanged' } });
  // 目標を外すと、結んでいない進行中のプロジェクトが数えられる。
  expect(unlinkedProjects(after.goals, projects).map(p => p.id)).toEqual(['docs']);
  await rebuildDashboard(config, { now: clock });
  expect(await vault.read('HOME.md')).toContain('- どの目標にも結んでいない進行中のプロジェクト: 1件');

  const docsHistory = await buildHistory(config, 'docs'), hubHistory = await buildHistory(config, 'hub');
  expect(docsHistory).toMatch(/目標に結んだ: 体力をつける（2026-10-01〜2026-12-10/);
  expect(docsHistory).toMatch(/- 2026-12-17 目標を閉じた（達成）: 体力をつける[^\n]+\n {2}- ひとこと: 週3回続いた/);
  expect(hubHistory.match(/目標に結んだ/g)).toHaveLength(2);
});

test('統合したプロジェクトを結んだ目標は統合先として読み、取り消すと戻る', async () => {
  const { config, vault } = await fixture();
  await setGoals(config, { base: null, decidedAt: '2026-12-01T01:00:00Z', source: 'cli', goals: [{ title: 'まとめる', start: '2026-12-01', end: '2027-01-31', projectIds: ['tool'] }] });
  const hashes = async () => ({ fromHash: hash(await definition(vault, 'tool')), intoHash: hash(await definition(vault, 'hub')) });
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', ...await hashes(), source: 'cli' });
  const goals = latestGoals((await readGoals(vault)).records)!.goals;
  expect(goals[0]!.project_ids).toEqual(['tool']);
  expect(goalProjectIds(goals[0]!, await readProjects(config))).toEqual(['hub']);
  await unmergeProject(config, { fromId: 'tool', intoId: 'hub', ...await hashes(), source: 'cli' });
  expect(goalProjectIds(goals[0]!, await readProjects(config))).toEqual(['tool']);
});

test('受付の目標の依頼を受け付け、理由付きで断り、不正な記録はdoctorで示す', async () => {
  const { config, vault } = await fixture();
  expect(intakeFeatures(config).goals).toMatchObject({ max: 3, projects_max: 10, span_days_max: 183, quiet_days: 14 });
  expect(intakeFeatures(config).operations).toContain('goals');
  const fields = { operation: 'goals', source: 'flutter', base: null, confirmed: true };
  await packet(config, { ...fields, goals: [{ title: 'βを出す', start: '2026-12-01', end: '2026-11-01', project_ids: ['hub'] }] }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, goals: [{ title: 'βを出す', start: '2026-12-01', end: '2027-01-31', project_ids: [] }] }, ''); expect((await ingest(config)).rejected).toBe(1);
  const refused = await packet(config, { ...fields, goals: [{ title: 'βを出す', start: '2026-12-01', end: '2027-01-31', project_ids: ['rest'] }] }, '');
  await ingest(config);
  const errors = await Promise.all((await vault.files('90_system/intake-errors')).map(async path => intakeErrorSchema.parse(JSON.parse((await vault.read(path))!))));
  expect(errors.find(e => e.path === refused.path)).toMatchObject({ reason: { code: 'goal-refused', cause: 'project-not-active' } });
  const p = await packet(config, { ...fields, goals: [{ title: 'βを出す', done_when: '10人に使ってもらう', start: '2026-12-01', end: '2027-01-31', project_ids: ['hub'] }] }, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'goals', result: { deduped: false } });
  expect(latestGoals((await readGoals(vault)).records)!.goals).toMatchObject([{ title: 'βを出す', done_when: '10人に使ってもらう', project_ids: ['hub'] }]);
  await vault.write('90_system/goals/GLS-01JZ0000000000000000000000.json', '{}');
  expect((await doctor(config)).issues).toContain('目標の記録が不正です: 90_system/goals/GLS-01JZ0000000000000000000000.json');
});


test('統合先が休止していても、結んだままの目標は書き直せる', async () => {
  const { config, vault } = await fixture();
  const placed = await setGoals(config, { base: null, decidedAt: '2026-12-01T01:00:00Z', source: 'cli', goals: [{ title: 'まとめる', start: '2026-12-01', end: '2027-01-31', projectIds: ['tool'] }] });
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', fromHash: hash(await definition(vault, 'tool')), intoHash: hash(await definition(vault, 'hub')), source: 'cli' });
  await setProjectStatus(config, { projectId: 'hub', status: 'paused', expectedHash: hash(await definition(vault, 'hub')), source: 'cli' });
  const [g] = latestGoals((await readGoals(vault)).records)!.goals as [Goal];
  // 統合先のIDで送っても、今結んでいるものとして扱う（新しく結ぶのではないので、休止でも断らない）。
  const edited = await setGoals(config, { base: placed.goalsId, decidedAt: '2026-12-02T01:00:00Z', source: 'cli', goals: [{ id: g.id, title: 'まとめ直す', start: g.start, end: g.end, projectIds: ['hub'] }] });
  expect(latestGoals((await readGoals(vault)).records)!.goals[0]).toMatchObject({ title: 'まとめ直す', project_ids: ['hub'] });
  // 元のIDのままでも書き直せる。
  await setGoals(config, { base: edited.goalsId, decidedAt: '2026-12-02T01:00:00Z', source: 'cli', goals: [{ id: g.id, title: 'まとめる', start: g.start, end: g.end, projectIds: ['tool'] }] });
  // 新しく結ぶのは進行中のプロジェクトだけ。
  const latest = latestGoals((await readGoals(vault)).records)!;
  await expect(setGoals(config, { base: latest.id, decidedAt: '2026-12-02T01:00:00Z', source: 'cli', goals: [{ id: g.id, title: 'まとめる', start: g.start, end: g.end, projectIds: ['tool', 'rest'] }] })).rejects.toMatchObject({ reason: { cause: 'project-not-active' } });
});

test('置いたばかりの目標は動いていないと数えず、結んだプロジェクトがすべて完了した目標は週次レビューに出す', async () => {
  const { config, vault } = await fixture();
  const clock = new Date('2026-12-17T03:00:00Z'), projects = await readProjects(config);
  const fresh = goalSummaries([goal({ project_ids: ['docs'], since: '2026-12-10' }), goal({ project_ids: ['docs'] })], projects, new Map(), clock, config.timezone);
  expect(fresh.map(s => [s.moved, s.quiet])).toEqual([[0, false], [0, true]]);
  await setProjectStatus(config, { projectId: 'docs', status: 'done', expectedHash: hash(await definition(vault, 'docs')), source: 'cli' });
  await setGoals(config, { base: null, decidedAt: '2026-12-16T01:00:00Z', source: 'cli', goals: [{ title: '説明書を仕上げる', start: '2026-12-01', end: '2027-01-31', projectIds: ['hub'] }] });
  const first = latestGoals((await readGoals(vault)).records)!, [g] = first.goals as [Goal];
  // 結んだ後に完了したプロジェクトだけの目標にする（新しく結ぶのは進行中だけなので、記録を直接作る）。
  await vault.write(`90_system/goals/${first.id}.json`, JSON.stringify({ ...first, goals: [{ ...g, project_ids: ['docs'] }] }, null, 2) + '\n');
  const list = await buildWeeklyReview(config, vault, clock);
  expect(list.goals?.map(r => [r.title, r.all_done, r.ended, r.quiet])).toEqual([['説明書を仕上げる', true, false, false]]);
  expect(weeklyReviewDigestLines(list, clock, config.timezone).join('\n')).toContain('説明書を仕上げる（残り45日・結んだプロジェクトはすべて完了）');
});
