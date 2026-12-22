import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { hash, type Vault } from '../src/storage.js';
import { readProjectStatusChanges, setProjectStatus } from '../src/project-status.js';
import { PROJECT_RESUME_MAX_DAYS, projectResumeDateAllowed } from '../src/project-resumes.js';
import { buildSomedayList, readSomedayReviews, setSomedayReview, somedayStale } from '../src/someday.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { weeklyReviewPath } from '../src/weekly-review.js';
import { rebuildHistoriesLocked } from '../src/history.js';
import { ingest } from '../src/intake.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import type { HubConfig } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const definition = async (vault: Vault, id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
const at = (day: string) => new Date(`${day}T03:00:00Z`);
async function setup() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '庭づくり', outcome: '花壇が3つできている' });
  return { config, vault, today: todayIn(config.timezone) };
}
const pause = async (config: HubConfig, vault: Vault, extra: Partial<Parameters<typeof setProjectStatus>[1]> = {}) =>
  setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: await definition(vault, 'garden'), source: 'cli', ...extra });
const entry = async (config: HubConfig, vault: Vault) => (await buildSomedayList(config, vault)).entries.find(e => e.kind === 'project')! as { reviewed: string; resume_on?: string };

test('休止にするときに決めた日は、その日までは見直しを求めず、日が来たらHOMEと週次レビューに手がかりと一緒に出る', async () => {
  const { config, vault, today } = await setup(), on = addDays(today, 45);
  await pause(config, vault, { note: '種を買うところから', resumeOn: on });
  expect(await entry(config, vault)).toMatchObject({ resume_on: on });
  const later = addDays(today, 40);
  expect(somedayStale(await entry(config, vault), later)).toBe(false);
  expect(somedayStale({ reviewed: today }, later)).toBe(true);
  await rebuildDashboard(config, { now: at(later) });
  let home = (await vault.read('HOME.md'))!;
  expect(home).not.toContain('## 再開を考えるプロジェクト');
  expect(home).toContain(`再開を考える日を決めてある休止中のプロジェクト: 1件（次は${on}の庭づくり）`);
  expect(JSON.parse((await vault.read(weeklyReviewPath))!).resumes).toBeUndefined();
  await rebuildDashboard(config, { now: at(addDays(on, 2)) });
  home = (await vault.read('HOME.md'))!;
  expect(home).toContain('## 再開を考えるプロジェクト（1件）');
  expect(home).toContain('2日過ぎています');
  expect(home).toContain('再開するときの手がかり: 種を買うところから');
  expect(home).toContain('望む結果: 花壇が3つできている');
  expect(JSON.parse((await vault.read(weeklyReviewPath))!)).toMatchObject({ resumes: [{ project_id: 'garden', resume_on: on, note: '種を買うところから', outcome: '花壇が3つできている' }], resumes_total: 1, someday: { total: 1, stale: 0 } });
  // 自動では再開しない。
  expect((await vault.read('10_projects/garden/project.md'))!).toContain('status: paused');
  await vault.withLock(() => rebuildHistoriesLocked(config, vault));
  const history = (await vault.read('10_projects/garden/HISTORY.md'))!;
  expect(history).toContain(`進行中 → 休止（再開を考える日 ${on}）`);
  expect(history).toContain(`- 再開を考える日: ${on}`);
});

test('休止中の見直しで日を決め・変え・外せ、日が来た後の「そのまま」は日を外す', async () => {
  const { config, vault, today } = await setup(), base = { target: 'project' as const, targetId: 'garden', action: 'keep' as const, source: 'app' };
  await pause(config, vault);
  expect((await entry(config, vault)).resume_on).toBeUndefined();
  await setSomedayReview(config, { ...base, on: today, resumeOn: addDays(today, 10), sourceEventId: 'a' });
  expect((await entry(config, vault)).resume_on).toBe(addDays(today, 10));
  // 同じ日でも、日が違えば新しい見直しとして残す。同じ日・同じ日付と、日付のない見直しは増やさない。
  expect(await setSomedayReview(config, { ...base, on: today, resumeOn: addDays(today, 20), sourceEventId: 'b' })).toMatchObject({ deduped: false });
  expect(await setSomedayReview(config, { ...base, on: today, resumeOn: addDays(today, 20), sourceEventId: 'c' })).toMatchObject({ deduped: true });
  expect(await setSomedayReview(config, { ...base, on: today, sourceEventId: 'd' })).toMatchObject({ deduped: true });
  expect((await entry(config, vault)).resume_on).toBe(addDays(today, 20));
  expect((await readSomedayReviews(vault)).records).toHaveLength(2);
  // 同じ受付IDで日だけが違う依頼は断る。
  await expect(setSomedayReview(config, { ...base, on: today, resumeOn: addDays(today, 30), sourceEventId: 'b' })).rejects.toThrow('同じ受付ID');
  // 先の日付は、日付のない見直しでは消えない。
  await setSomedayReview(config, { ...base, on: addDays(today, 5), now: at(addDays(today, 5)), sourceEventId: 'e' });
  expect((await entry(config, vault)).resume_on).toBe(addDays(today, 20));
  // 日が来た後の「そのまま」は、答えたものとして外す。
  await setSomedayReview(config, { ...base, on: addDays(today, 20), now: at(addDays(today, 20)), sourceEventId: 'f' });
  expect((await entry(config, vault)).resume_on).toBeUndefined();
  await setSomedayReview(config, { ...base, on: addDays(today, 21), now: at(addDays(today, 21)), resumeOn: addDays(today, 60), sourceEventId: 'g' });
  await setSomedayReview(config, { ...base, on: addDays(today, 21), now: at(addDays(today, 21)), resumeOn: null, sourceEventId: 'h' });
  expect((await entry(config, vault)).resume_on).toBeUndefined();
  await vault.withLock(() => rebuildHistoriesLocked(config, vault));
  const history = (await vault.read('10_projects/garden/HISTORY.md'))!;
  expect(history).toContain(`休止中の見直し: まだ休む（再開を考える日 ${addDays(today, 60)}）`);
  expect(history).toContain('休止中の見直し: 再開を考える日を外した');
  await expect(setSomedayReview(config, { target: 'idea', targetId: 'IDEA-01JZ0000000000000000000000', action: 'keep', on: today, resumeOn: addDays(today, 3), source: 'app' })).rejects.toThrow('休止中のプロジェクトにだけ');
});

test('前の休止で決めた日は、再開して休止し直した後には効かない。手で休止にしたプロジェクトにも日を決められる', async () => {
  const { config, vault, today } = await setup();
  await pause(config, vault, { resumeOn: addDays(today, 10) });
  await setProjectStatus(config, { projectId: 'garden', status: 'active', expectedHash: await definition(vault, 'garden'), source: 'cli' });
  expect((await buildSomedayList(config, vault)).entries).toEqual([]);
  await pause(config, vault);
  expect((await entry(config, vault)).resume_on).toBeUndefined();
  await setProjectStatus(config, { projectId: 'garden', status: 'active', expectedHash: await definition(vault, 'garden'), source: 'cli' });
  await vault.write('10_projects/garden/project.md', (await vault.read('10_projects/garden/project.md'))!.replace('status: active', 'status: paused'));
  await setSomedayReview(config, { target: 'project', targetId: 'garden', action: 'keep', on: today, resumeOn: addDays(today, 7), source: 'app', sourceEventId: 'x' });
  expect((await entry(config, vault)).resume_on).toBe(addDays(today, 7));
});

test('統合している間は出さず、統合を取り消すと決めた日が戻る', async () => {
  const { config, vault, today } = await setup();
  await addProject(config, { id: 'home', title: '家のこと' });
  await pause(config, vault, { resumeOn: addDays(today, 10) });
  const hashes = async () => ({ fromHash: await definition(vault, 'garden'), intoHash: await definition(vault, 'home') });
  await mergeProjects(config, { fromId: 'garden', intoId: 'home', ...(await hashes()), source: 'cli' });
  expect((await buildSomedayList(config, vault)).entries).toEqual([]);
  await unmergeProject(config, { fromId: 'garden', intoId: 'home', ...(await hashes()), source: 'cli' });
  expect((await entry(config, vault)).resume_on).toBe(addDays(today, 10));
});

test('日の範囲は本人が決めた日から数え、休止・再送・先に休止した別の端末との違いを確かめる', async () => {
  const { config, vault, today } = await setup();
  expect(projectResumeDateAllowed(today, today)).toBe(false);
  expect(projectResumeDateAllowed(addDays(today, 1), today)).toBe(true);
  expect(projectResumeDateAllowed(addDays(today, PROJECT_RESUME_MAX_DAYS), today)).toBe(true);
  expect(projectResumeDateAllowed(addDays(today, PROJECT_RESUME_MAX_DAYS + 1), today)).toBe(false);
  await expect(pause(config, vault, { resumeOn: today })).rejects.toThrow('翌日から');
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: await definition(vault, 'garden'), source: 'cli', resumeOn: addDays(today, 3) })).rejects.toThrow('休止にするときだけ');
  expect(await readProjectStatusChanges(vault)).toEqual([]);
  const expectedHash = await definition(vault, 'garden'), first = { expectedHash, source: 'app', sourceEventId: 'p', resumeOn: addDays(today, 3) };
  await pause(config, vault, first);
  expect(await pause(config, vault, first)).toMatchObject({ deduped: true });
  await expect(pause(config, vault, { ...first, resumeOn: addDays(today, 4) })).rejects.toThrow('同じ受付ID');
  expect(await pause(config, vault, { ...first, sourceEventId: 'q' })).toMatchObject({ deduped: true });
  await expect(pause(config, vault, { ...first, sourceEventId: 'r', resumeOn: addDays(today, 4) })).rejects.toThrow('変更されています');
});

test('受付ファイルから日を決められ、届くのが遅れて日が過ぎた休止も受け付け、範囲の外は理由を付けて断る', async () => {
  const { config, vault, today } = await setup();
  await addProject(config, { id: 'book', title: '読書' });
  const base = { operation: 'project-status', status: 'paused', confirmed: true }, decided = addDays(today, -5);
  await packet(config, { ...base, project_id: 'garden', project_hash: await definition(vault, 'garden'), occurred_at: `${decided}T03:00:00Z`, resume_on: addDays(today, -2) }, '');
  await packet(config, { ...base, project_id: 'book', project_hash: await definition(vault, 'book'), occurred_at: `${today}T03:00:00Z`, resume_on: addDays(today, 1000) }, '');
  await packet(config, { ...base, status: 'done', project_id: 'book', project_hash: await definition(vault, 'book'), resume_on: addDays(today, 3) }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 2 });
  expect(await entry(config, vault)).toMatchObject({ resume_on: addDays(today, -2) });
  expect((await Promise.all((await vault.files('90_system/intake-errors')).map(async p => (JSON.parse((await vault.read(p))!) as { reason?: unknown }).reason))).filter(Boolean)).toEqual([{ code: 'resume-date-refused', max_days: PROJECT_RESUME_MAX_DAYS }]);
  await packet(config, { operation: 'someday-review', target: 'project', target_id: 'garden', action: 'keep', on: today, resume_on: addDays(today, 30), confirmed: true }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1 });
  expect(await entry(config, vault)).toMatchObject({ resume_on: addDays(today, 30) });
});
