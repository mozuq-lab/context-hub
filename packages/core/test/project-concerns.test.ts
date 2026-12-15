import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { doctor } from '../src/doctor.js';
import { ingest, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildHistory } from '../src/history.js';
import { buildWeeklyReview } from '../src/weekly-review.js';
import { hash } from '../src/storage.js';
import { concernCountLabel, concernQuiet, dueConcerns, latestConcerns, readProjectConcerns, setProjectConcerns, type Concern } from '../src/project-concerns.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  return { config, vault };
}
const concern = (extra: Partial<Concern> = {}): Concern => ({ id: 'CN-01JZ0000000000000000000000', text: '締切に間に合わない', weight: 'medium', since: '2026-11-01', ...extra });

test('見直す日が来た懸念・重さ「大」で長く見直していない懸念・件数のまとめ', () => {
  expect(dueConcerns([concern({ review_on: '2026-12-16' }), concern({ id: 'CN-01JZ0000000000000000000001', review_on: '2026-12-10', weight: 'low' }), concern({ id: 'CN-01JZ0000000000000000000002', review_on: '2026-12-10', weight: 'high' })], '2026-12-15').map(c => c.id))
    .toEqual(['CN-01JZ0000000000000000000002', 'CN-01JZ0000000000000000000001']);
  expect(concernQuiet(concern({ weight: 'high' }), '2026-12-01')).toBe(true);
  expect(concernQuiet(concern({ weight: 'high' }), '2026-11-30')).toBe(false);
  expect(concernQuiet(concern({ weight: 'high', reviewed_on: '2026-11-20' }), '2026-12-01')).toBe(false);
  expect(concernQuiet(concern({ weight: 'medium' }), '2027-01-01')).toBe(false);
  // 見直す日が来ているものは見直す日の側で示す。
  expect(concernQuiet(concern({ weight: 'high', review_on: '2026-11-15' }), '2026-12-15')).toBe(false);
  expect(concernCountLabel([concern(), concern({ weight: 'high' })])).toBe('懸念2件（大1）');
  expect(concernCountLabel([concern()])).toBe('懸念1件');
  expect(concernCountLabel([])).toBeNull();
});

test('懸念を置いて見直すと、HOMEと週次レビューに出て、起きた・もう心配ないで閉じた日が経緯に残る', async () => {
  const { config, vault } = await fixture();
  const placed = await setProjectConcerns(config, { projectId: 'hub', base: null, decidedAt: '2026-12-01T01:00:00Z', source: 'cli', concerns: [
    { text: '相手の返事が遅れて発注が止まる', sign: '金曜までに返事がない', prep: '別の業者に見積もりを頼む', weight: 'high', reviewOn: '2026-12-10' },
    { text: 'APIの値上げで費用が合わない', weight: 'low' },
  ] });
  const [first, second] = placed.concernIds as [string, string];
  // 確かめた並びが古ければ断る。同じ文の懸念は置けない。今と同じは断る。
  await expect(setProjectConcerns(config, { projectId: 'hub', base: null, decidedAt: '2026-12-01T01:00:00Z', concerns: [], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'changed' } });
  await expect(setProjectConcerns(config, { projectId: 'hub', base: placed.concernsId, decidedAt: '2026-12-01T01:00:00Z', concerns: [{ text: 'Ａ', weight: 'low' }, { text: 'a', weight: 'low' }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'concern-refused', cause: 'duplicate' } });
  const current = latestConcerns((await readProjectConcerns(vault)).records, 'hub')!;
  expect(current.concerns).toEqual([
    { id: first, text: '相手の返事が遅れて発注が止まる', sign: '金曜までに返事がない', prep: '別の業者に見積もりを頼む', weight: 'high', review_on: '2026-12-10', since: '2026-12-01' },
    { id: second, text: 'APIの値上げで費用が合わない', weight: 'low', since: '2026-12-01' },
  ]);
  const drafts = current.concerns.map(c => ({ id: c.id, text: c.text, sign: c.sign ?? null, prep: c.prep ?? null, weight: c.weight, reviewOn: c.review_on ?? null }));
  await expect(setProjectConcerns(config, { projectId: 'hub', base: current.id, decidedAt: '2026-12-02T01:00:00Z', concerns: drafts, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'unchanged' } });
  // 閉じる懸念は今の並びにあるものだけ。
  await expect(setProjectConcerns(config, { projectId: 'hub', base: current.id, decidedAt: '2026-12-02T01:00:00Z', concerns: drafts.slice(1), closed: [{ id: 'CN-01JZ0000000000000000000009', outcome: 'cleared' }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'concern-refused', cause: 'missing' } });

  const now = new Date('2026-12-12T03:00:00Z');
  await rebuildDashboard(config, { now });
  let home = (await vault.read('HOME.md'))!;
  expect(home).toContain(' / 懸念2件（大1）');
  expect(home).toContain('## 見直す懸念（1件）');
  expect(home).toContain(`- [集約ツール](10_projects/hub/project.md): 相手の返事が遅れて発注が止まる（重さ大・見直す日 2026-12-10・2日過ぎています・最後に見直した日 2026-12-01）\n  - 兆し: 金曜までに返事がない / 備え: 別の業者に見積もりを頼む / ${first}`);
  const weekly = await buildWeeklyReview(config, vault, now);
  expect(weekly.concerns).toEqual([{ project_id: 'hub', title: '集約ツール', concern_id: first, text: '相手の返事が遅れて発注が止まる', weight: 'high', review_on: '2026-12-10', last_looked: '2026-12-01', due: true, quiet: false }]);
  expect(weekly.concern_quiet_days).toBe(30);

  // 見直す日を付け直さずに「まだある」と見直しても、過ぎた見直す日でHOMEに出続けない（見直す日を外したのと同じ扱い）。
  {
    await setProjectConcerns(config, { projectId: 'hub', base: current.id, decidedAt: '2026-12-12T01:00:00Z', source: 'cli', concerns: [{ ...drafts[0]!, reviewed: true }, drafts[1]!] });
    await rebuildDashboard(config, { now });
    expect((await vault.read('HOME.md'))!).not.toContain('## 見直す懸念');
    expect((await buildWeeklyReview(config, vault, now)).concerns).toBeUndefined();
  }
  // 「まだある」と見直して次の見直す日を付け直すと、見直した日はその日になり、HOMEから外れる。
  await setProjectConcerns(config, { projectId: 'hub', base: latestConcerns((await readProjectConcerns(vault)).records, 'hub')!.id, decidedAt: '2026-12-12T01:00:00Z', source: 'cli', concerns: [{ ...drafts[0]!, reviewOn: '2026-12-26', reviewed: true }, drafts[1]!] });
  const reviewed = latestConcerns((await readProjectConcerns(vault)).records, 'hub')!;
  expect(reviewed.concerns[0]).toMatchObject({ reviewed_on: '2026-12-12', review_on: '2026-12-26', since: '2026-12-01' });
  await rebuildDashboard(config, { now });
  home = (await vault.read('HOME.md'))!;
  expect(home).not.toContain('## 見直す懸念');
  expect((await buildWeeklyReview(config, vault, now)).concerns).toBeUndefined();
  // 重さ「大」で30日見直していなければ、見直す日を外していても週次レビューに出る。
  expect((await buildWeeklyReview(config, vault, new Date('2027-01-10T03:00:00Z'))).concerns).toEqual([expect.objectContaining({ due: true })]);
  await setProjectConcerns(config, { projectId: 'hub', base: reviewed.id, decidedAt: '2026-12-13T01:00:00Z', source: 'cli', concerns: [{ ...drafts[0]!, reviewOn: null }, drafts[1]!] });
  expect((await buildWeeklyReview(config, vault, new Date('2027-01-11T03:00:00Z'))).concerns).toEqual([expect.objectContaining({ concern_id: first, due: false, quiet: true, last_looked: '2026-12-12' })]);

  // 起きた・もう心配ないで閉じると並びから外れ、記録のclosedと経緯に残る。
  const latest = latestConcerns((await readProjectConcerns(vault)).records, 'hub')!;
  await setProjectConcerns(config, { projectId: 'hub', base: latest.id, decidedAt: '2026-12-14T01:00:00Z', source: 'cli', concerns: [], closed: [{ id: first, outcome: 'occurred' }, { id: second, outcome: 'cleared' }] });
  const closed = latestConcerns((await readProjectConcerns(vault)).records, 'hub')!;
  expect(closed.concerns).toEqual([]);
  expect(closed.closed).toEqual([
    { id: first, text: '相手の返事が遅れて発注が止まる', prep: '別の業者に見積もりを頼む', weight: 'high', outcome: 'occurred', on: '2026-12-14' },
    { id: second, text: 'APIの値上げで費用が合わない', weight: 'low', outcome: 'cleared', on: '2026-12-14' },
  ]);
  const history = await buildHistory(config, 'hub');
  expect(history).toContain('懸念を置いた（重さ大）: 相手の返事が遅れて発注が止まる');
  expect(history).toContain('- 2026-12-14 懸念を閉じた（起きた）: 相手の返事が遅れて発注が止まる（PCN-');
  expect(history).toContain('- 2026-12-01 懸念を置いた（重さ大）');
  expect(history).toContain('  - 備え: 別の業者に見積もりを頼む');
  expect(history).toContain('懸念を閉じた（もう心配ない）: APIの値上げで費用が合わない');
  await rebuildDashboard(config, { now });
  expect((await vault.read('HOME.md'))!).not.toContain('懸念');
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、断る理由を残し、不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault } = await fixture();
  expect(intakeFeatures(config).operations).toContain('project-concerns');
  expect(intakeFeatures(config).project_concerns).toEqual({ max: 5, text_max_chars: 60, sign_max_chars: 80, prep_max_chars: 80, quiet_days: 30 });
  const base = { source: 'flutter', confirmed: true };
  const p = await packet(config, { ...base, operation: 'project-concerns', project_id: 'hub', base: null, occurred_at: '2026-12-01T01:00Z', concerns: [{ text: '締切に間に合わない', weight: 'high', review_on: '2026-12-20' }] }, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  const { concernIds: [id], concernsId } = receipt.result as { concernIds: string[]; concernsId: string };
  expect(latestConcerns((await readProjectConcerns(vault)).records, 'hub')).toMatchObject({ id: concernsId, source_event_id: p.requestId, concerns: [{ id, text: '締切に間に合わない', weight: 'high', review_on: '2026-12-20', since: '2026-12-01' }] });
  // 新しい懸念は見直せない（形式の誤り）。
  await packet(config, { ...base, operation: 'project-concerns', project_id: 'hub', base: concernsId, concerns: [{ text: 'x', weight: 'low', reviewed: true }] }, '');
  expect((await ingest(config)).rejected).toBe(1);
  // 見直して閉じる。日付は依頼のoccurred_atの暦日。
  const close = await packet(config, { ...base, operation: 'project-concerns', project_id: 'hub', base: concernsId, occurred_at: '2026-12-05T01:00:00Z', concerns: [], closed: [{ id, outcome: 'cleared' }] }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect(latestConcerns((await readProjectConcerns(vault)).records, 'hub')).toMatchObject({ concerns: [], closed: [{ id, outcome: 'cleared', on: '2026-12-05' }] });
  // 同じ受付IDの再送は記録を増やさない。
  const records = (await readProjectConcerns(vault)).records.length;
  await packet(config, { ...base, request_id: close.requestId, operation: 'project-concerns', project_id: 'hub', base: concernsId, occurred_at: '2026-12-05T01:00:00Z', concerns: [], closed: [{ id, outcome: 'cleared' }] }, '');
  await ingest(config);
  expect((await readProjectConcerns(vault)).records.length).toBe(records);
  // 閉じた懸念をもう一度閉じる依頼は、理由を付けて断る。
  const latest = latestConcerns((await readProjectConcerns(vault)).records, 'hub')!;
  const missing = await packet(config, { ...base, operation: 'project-concerns', project_id: 'hub', base: latest.id, concerns: [], closed: [{ id, outcome: 'occurred' }] }, '');
  await ingest(config);
  const error = intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(missing.path)}.json`))!));
  expect(error.reason).toEqual({ code: 'concern-refused', cause: 'missing' });
  await vault.create('90_system/project-concerns/PCN-01JZ0000000000000000000000.json', '{}');
  expect((await doctor(config)).issues).toContain('懸念の記録が不正です: 90_system/project-concerns/PCN-01JZ0000000000000000000000.json');
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).toContain('- [懸念の記録が不正です](90_system/project-concerns/PCN-01JZ0000000000000000000000.json)');
});
