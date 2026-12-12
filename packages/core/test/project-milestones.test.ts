import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeFeatures, intakeErrorSchema, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { hash } from '../src/storage.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { latestMilestones, milestoneSummary, milestoneSummaryLabel, readProjectMilestones, setProjectMilestones } from '../src/project-milestones.js';
import { readItemMilestones, setItemMilestone } from '../src/item-milestones.js';
import { itemDetail } from '../src/item-detail.js';
import { rebuildHistories } from '../src/history.js';
import { rebuildWeeklyReviewLocked, weeklyReviewDigestLines } from '../src/weekly-review.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const find = (text: string) => items.find(i => i.text === text)!;
  return { config, vault, items, find };
}
const latest = async (vault: Awaited<ReturnType<typeof fixture>>['vault']) => latestMilestones((await readProjectMilestones(vault)).records, 'hub');

test('節目を置き、項目を振り分けると、項目一覧とHOMEに今の節目までの残りが出て、NOWには載せない', async () => {
  const { config, vault, find } = await fixture();
  const before = (await vault.read('10_projects/hub/NOW.md'))!;
  const first = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る', target: '2026-12-31' }, { title: '正式版' }], source: 'cli' });
  expect(first.milestoneIds).toHaveLength(2);
  const [beta, release] = first.milestoneIds as [string, string];
  const show = find('利用者に見せる'), name = find('名前を決める'), open = find('配布方法が決まっていない');
  const placed = await setItemMilestone(config, { projectId: 'hub', itemKey: show.key, milestone: beta, source: 'cli' });
  await setItemMilestone(config, { projectId: 'hub', itemKey: open.key, milestone: beta, source: 'cli' });
  await setItemMilestone(config, { projectId: 'hub', itemKey: name.key, milestone: release, source: 'cli' });
  const listed = (await readNowItems(vault, 'hub'))!.items;
  expect(listed.find(i => i.key === show.key)!.milestone).toEqual({ id: placed.itemMilestoneId, milestone: beta });
  expect(listed.find(i => i.text === '説明を書く')!.milestone).toBeUndefined();
  // NOWは別AI向けの資料の元なので、節目を載せない。
  const strip = (t: string) => t.replace(/\n(generated_at|generated_hash)[^\n]*/g, '');
  expect(strip((await vault.read('10_projects/hub/NOW.md'))!)).toBe(strip(before));

  const label = milestoneSummaryLabel(milestoneSummary((await latest(vault))!.milestones, listed, '2026-12-22')!);
  expect(label).toBe('節目 1/2: β版を配る・残り2件・目標日まであと9日');
  await rebuildDashboard(config, { now: new Date('2026-12-22T00:00:00Z') });
  const home = (await vault.read('HOME.md'))!;
  // 今の節目に入れた項目を先に並べ、見出しと一覧の行に今の節目を添える。
  expect(home).toContain('- [集約ツール](10_projects/hub/NOW.md)（停滞） — 節目 1/2: β版を配る・残り2件・目標日まであと9日\n  - 利用者に見せる（今の節目）\n  - 名前を決める\n');
  expect(home).toMatch(/- \[集約ツール\]\(10_projects\/hub\/NOW\.md\) — hub \/ 進行中[^\n]* \/ 節目 1\/2: β版を配る/);

  // 越えた節目には入れられない。並びにない節目は見つからない。プロジェクト未定の行には付けられない（受付で断る）。
  const passed = await setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: [{ id: beta, title: 'β版を配る', target: '2026-12-31', passedOn: '2026-12-20', note: '5人に配れた' }, { id: release, title: '正式版' }], source: 'cli' });
  await expect(setItemMilestone(config, { projectId: 'hub', itemKey: find('説明を書く').key, milestone: beta, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'milestone-refused', cause: 'passed' } });
  await expect(setItemMilestone(config, { projectId: 'hub', itemKey: find('説明を書く').key, milestone: 'MS-01JZ0000000000000000000000', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'milestone-refused', cause: 'missing' } });
  await expect(setItemMilestone(config, { projectId: 'hub', itemKey: name.key, milestone: release, source: 'cli' })).rejects.toThrow('既にこの節目');
  const after = (await readNowItems(vault, 'hub'))!.items;
  expect(milestoneSummaryLabel(milestoneSummary((await latest(vault))!.milestones, after, '2026-12-22')!)).toBe('節目 2/2: 正式版・残り1件');
  // 外した節目の項目は「節目なし」に戻る（記録は残る）。
  await setProjectMilestones(config, { projectId: 'hub', base: passed.milestonesId, milestones: [{ id: beta, title: 'β版を配る', target: '2026-12-31', passedOn: '2026-12-20', note: '5人に配れた' }], source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === name.key)!.milestone).toBeUndefined();
  expect((await readItemMilestones(vault)).records).toHaveLength(3);
  expect(milestoneSummaryLabel(milestoneSummary((await latest(vault))!.milestones, after, '2026-12-22')!)).toBe('節目 1/1: すべて越えました');

  // 越えた報告は経緯（HISTORY.md）に載る。
  await rebuildHistories(config, { projectId: 'hub' });
  expect((await vault.read('10_projects/hub/HISTORY.md'))!).toMatch(/節目を越えた: β版を配る（越えた日 2026-12-20・目標日 2026-12-31・PMS-[0-9A-Z]{26}）\n {2}- ひとこと: 5人に配れた/);
  // 項目の詳細の経緯に、入れた・外したことが載る。
  const detail = await itemDetail(config, 'hub', show.key);
  expect(detail.history.filter(h => h.kind === 'milestone').map(h => h.label)).toEqual(['節目に入れた']);
});

test('並びは確かめた記録（base）に結び付け、別の端末の変更・同じ名前・同じ並びを断る', async () => {
  const { config, vault } = await fixture();
  const first = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る' }], source: 'cli' });
  await expect(setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: '別の節目' }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'changed' } });
  await expect(setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: [{ id: first.milestoneIds[0]!, title: 'β版を配る' }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'unchanged' } });
  await expect(setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: [{ id: first.milestoneIds[0]!, title: 'β版を配る' }, { title: 'Β版を配る ' .trim().replace('Β', 'β') }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'milestone-refused', cause: 'duplicate' } });
  await expect(setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: [{ id: 'MS-01JZ0000000000000000000000', title: '知らない節目' }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'milestone-refused', cause: 'missing' } });
  await expect(setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: Array.from({ length: 7 }, (_, n) => ({ title: `節目${n}` })), source: 'cli' })).rejects.toThrow();
  await expect(setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: [{ id: first.milestoneIds[0]!, title: 'β版を配る', note: '越えていない' }], source: 'cli' })).rejects.toThrow('越えた節目にだけ');
  // 空の並びですべて外せる。外す節目がなければ断る。
  const cleared = await setProjectMilestones(config, { projectId: 'hub', base: first.milestonesId, milestones: [], source: 'cli' });
  expect((await latest(vault))!.milestones).toEqual([]);
  await expect(setProjectMilestones(config, { projectId: 'hub', base: cleared.milestonesId, milestones: [], source: 'cli' })).rejects.toThrow('外す節目はありません');
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、断る理由を残し、不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault, find } = await fixture();
  expect(intakeFeatures(config).operations).toEqual(expect.arrayContaining(['project-milestones', 'item-milestone']));
  expect(intakeFeatures(config).project_milestones).toEqual({ max: 6, title_max_chars: 40, note_max_chars: 80 });
  const fields = { operation: 'project-milestones', source: 'flutter', project_id: 'hub', base: null, milestones: [{ title: 'β版を配る', target: '2026-12-31' }, { title: '正式版', target: null }], confirmed: true };
  await packet(config, { ...fields, milestones: [{ title: '' }] }, ''); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  const result = receipt.result as { milestonesId: string; milestoneIds: string[] };
  expect(receipt).toMatchObject({ operation: 'project-milestones', result: { projectId: 'hub', deduped: false } });
  expect((await latest(vault))!).toMatchObject({ id: result.milestonesId, source: 'flutter', source_event_id: p.requestId, base: null, milestones: [{ title: 'β版を配る', target: '2026-12-31' }, { title: '正式版' }] });
  // 同じ受付IDの再送は記録を作らない。
  expect(await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る' }, { title: '正式版' }], source: 'flutter', sourceEventId: p.requestId })).toMatchObject({ deduped: true, milestonesId: result.milestonesId });
  // 古い表示（記録なし）から送った並びは、別の端末の変更として理由付きで断る。
  const stale = await packet(config, fields, '');
  expect((await ingest(config)).rejected).toBe(1);
  expect(intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(stale.path)}.json`))!)).reason).toEqual({ code: 'project-change-refused', cause: 'changed' });

  const item = { operation: 'item-milestone', source: 'flutter', project_id: 'hub', item_key: find('利用者に見せる').key, milestone: result.milestoneIds[0], confirmed: true };
  const q = await packet(config, item, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readIntakeReceipts(config)).find(r => r.request_id === q.requestId)).toMatchObject({ operation: 'item-milestone', result: { projectId: 'hub', deduped: false } });
  // 同じ振り分けが重なっても、再試行させずに受け付ける。
  await packet(config, item, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readItemMilestones(vault)).records).toHaveLength(1);
  // プロジェクト未定の行には付けられない（形式で断る）。並びにない節目は理由付きで断る。
  await packet(config, { ...item, project_id: '_unassigned' }, ''); expect((await ingest(config)).rejected).toBe(1);
  const missing = await packet(config, { ...item, milestone: 'MS-01JZ0000000000000000000000' }, '');
  expect((await ingest(config)).rejected).toBe(1);
  expect(intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(missing.path)}.json`))!)).reason).toEqual({ code: 'milestone-refused', cause: 'missing' });
  await packet(config, { ...item, milestone: null }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect(find('利用者に見せる') && (await readNowItems(vault, 'hub'))!.items.every(i => i.milestone === undefined)).toBe(true);

  await vault.write('90_system/project-milestones/PMS-01JZ0000000000000000000000.json', '{"broken":true}\n');
  await vault.write('90_system/item-milestones/IMS-01JZ0000000000000000000000.json', '{"broken":true}\n');
  const issues = (await doctor(config)).issues;
  expect(issues).toContain('節目の記録が不正です: 90_system/project-milestones/PMS-01JZ0000000000000000000000.json');
  expect(issues).toContain('節目の振り分けの記録が不正です: 90_system/item-milestones/IMS-01JZ0000000000000000000000.json');
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).toContain('- [節目の記録が不正です](90_system/project-milestones/PMS-01JZ0000000000000000000000.json)');
});

test('片付いた項目は残りから外し、すべて片付いたら越えたかの報告を促し、週次レビューに目標日を過ぎた節目を出す', async () => {
  const { config, vault, find } = await fixture();
  const { milestoneIds: [beta] } = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る', target: '2026-12-01' }, { title: '正式版' }], source: 'cli' });
  await setItemMilestone(config, { projectId: 'hub', itemKey: find('利用者に見せる').key, milestone: beta!, source: 'cli' });
  const now = new Date('2026-12-05T00:00:00Z');
  let list = await vault.withLock(() => rebuildWeeklyReviewLocked(config, vault, now));
  expect(list.projects[0]!.milestone).toEqual({ title: 'β版を配る', position: 1, total: 2, target: '2026-12-01', days_left: -4, remaining: 1, ready: false });
  expect(weeklyReviewDigestLines(list, now, config.timezone).join('\n')).toContain('目標日を過ぎた [集約ツール](10_projects/hub/NOW.md)の「β版を配る」（4日過ぎ・残り1件）');
  await setItemResolution(config, { projectId: 'hub', itemKey: find('利用者に見せる').key, action: 'resolve', source: 'cli' });
  const items = (await readNowItems(vault, 'hub'))!.items;
  const done = milestoneSummary((await latest(vault))!.milestones, items, '2026-12-05')!;
  expect(done).toMatchObject({ remaining: 0, ready: true });
  expect(milestoneSummaryLabel(done)).toBe('節目 1/2: β版を配る・項目はすべて片付きました（越えたら報告してください）・目標日を4日過ぎています');
  list = await vault.withLock(() => rebuildWeeklyReviewLocked(config, vault, now));
  expect(weeklyReviewDigestLines(list, now, config.timezone).join('\n')).toContain('項目がすべて片付いた [集約ツール](10_projects/hub/NOW.md)の「β版を配る」');
});

test('同じプロジェクトの行動に引き取ると節目を引き継ぎ、別の置き場へ移すと節目なしになる', async () => {
  const { config, vault, find } = await fixture();
  const { milestoneIds: [beta] } = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る' }], source: 'cli' });
  const show = find('利用者に見せる');
  await setItemMilestone(config, { projectId: 'hub', itemKey: show.key, milestone: beta!, source: 'cli' });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '利用者に見せる', meta: { action_from_input: show.input_id, action_from_text: show.text, action_from_key: show.key } });
  let list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.find(i => i.input_id === taken.inputId)!.milestone?.milestone).toBe(beta);
  expect(list.filter(i => i.milestone).length).toBe(1);
  const { moveAction } = await import('../src/action-moves.js');
  await moveAction(config, { from: 'hub', itemKey: list.find(i => i.input_id === taken.inputId)!.key, to: '_unassigned', source: 'cli', occurredAt: new Date().toISOString() });
  expect((await readNowItems(vault, '_unassigned'))!.items.find(i => i.text === '利用者に見せる')!.milestone).toBeUndefined();
  list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.some(i => i.milestone)).toBe(false);
});

test('新しい作業要約で項目のキーが変わっても、片付けた項目を節目に数え、越えた順に関係なく今の節目の位置を示す', async () => {
  const { config, vault, find } = await fixture();
  const { milestoneIds: [first, second], milestonesId } = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: '試作' }, { title: 'β版を配る' }], source: 'cli' });
  await setItemMilestone(config, { projectId: 'hub', itemKey: find('利用者に見せる').key, milestone: first!, source: 'cli' });
  // 新しい作業要約で同じ行のキーが変わる。振り分けは引き継ぐ。
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', receivedAt: '2026-11-01T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  let items = (await readNowItems(vault, 'hub'))!.items;
  const moved = items.find(i => i.text === '利用者に見せる')!;
  expect(moved.key).not.toBe(find('利用者に見せる').key);
  expect(moved.milestone?.milestone).toBe(first);
  await setItemResolution(config, { projectId: 'hub', itemKey: moved.key, action: 'resolve', source: 'cli' });
  items = (await readNowItems(vault, 'hub'))!.items;
  expect(milestoneSummary((await latest(vault))!.milestones, items, '2026-11-02')).toMatchObject({ remaining: 0, ready: true });
  // 2番目だけを先に越えても、今の節目は1番目（位置は1/2）。
  await setProjectMilestones(config, { projectId: 'hub', base: milestonesId, milestones: [{ id: first!, title: '試作' }, { id: second!, title: 'β版を配る', passedOn: '2026-11-02' }], source: 'cli' });
  expect(milestoneSummaryLabel(milestoneSummary((await latest(vault))!.milestones, items, '2026-11-02')!)).toMatch(/^節目 1\/2: 試作/);
});

test('ひとことだけの節目・同じ節目を2回指定した依頼は、受け付ける前に断る（再試行しない）', async () => {
  const { config, vault } = await fixture();
  const { milestoneIds: [beta], milestonesId } = await setProjectMilestones(config, { projectId: 'hub', base: null, milestones: [{ title: 'β版を配る' }], source: 'cli' });
  const fields = { operation: 'project-milestones', source: 'flutter', project_id: 'hub', base: milestonesId, confirmed: true };
  await packet(config, { ...fields, milestones: [{ id: beta, title: 'β版を配る', note: '越えていない' }] }, '');
  expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, milestones: [{ id: beta, title: 'β版を配る' }, { id: beta, title: '別の名前' }] }, '');
  expect((await ingest(config)).rejected).toBe(1);
  expect((await readProjectMilestones(vault)).records).toHaveLength(1);
});
