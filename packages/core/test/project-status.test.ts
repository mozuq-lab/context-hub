import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { Vault, hash, markdown, parseMarkdown } from '../src/storage.js';
import { addProject, readProjects } from '../src/projects.js';
import { setProjectStatus, readProjectStatusChanges, candidateProjects, lifecycleOf } from '../src/project-status.js';
import { ingest, intakeErrorMessage, intakeErrorSchema, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { doctor } from '../src/doctor.js';
import type { LlmClient } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const definition = (vault: Vault, id: string) => vault.read(`10_projects/${id}/project.md`);

test('確認したハッシュに一致するときだけ状態を変え、本文と他の定義を保持する', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園', aliases: ['菜園'], keywords: ['栽培'] });
  const path = '10_projects/garden/project.md', edited = (await vault.read(path))!.replace('人が保守するプロジェクト定義です。', '手で書いたメモ');
  await vault.write(path, edited);
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: '0'.repeat(64), source: 'cli' })).rejects.toThrow('変更されています');
  expect(await vault.read(path)).toBe(edited);
  const result = await setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: hash(edited), source: 'cli' });
  expect(result).toMatchObject({ projectId: 'garden', status: 'paused', deduped: false });
  const saved = parseMarkdown((await vault.read(path))!);
  expect(saved.meta).toMatchObject({ id: 'garden', title: '家庭菜園', aliases: ['菜園'], keywords: ['栽培'], status: 'paused' });
  expect(saved.text).toContain('手で書いたメモ');
  const changes = await readProjectStatusChanges(vault);
  expect(changes).toMatchObject([{ id: result.changeId, project_id: 'garden', from: 'active', to: 'paused', before_hash: hash(edited), after_hash: hash((await vault.read(path))!) }]);
  // 変更後は古いハッシュでの再変更を受け付けない。
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: hash(edited), source: 'cli' })).rejects.toThrow();
  await expect(setProjectStatus(config, { projectId: 'missing', status: 'done', expectedHash: hash(edited), source: 'cli' })).rejects.toThrow('見つかりません');
});

test('旧版の自由記述の状態は進行中として扱い、休止・完了は帰属候補から外す', () => {
  const base = { aliases: [], keywords: [] };
  const projects = [{ ...base, id: 'a1', title: 'A', status: 'active' }, { ...base, id: 'b1', title: 'B', status: '検討中' }, { ...base, id: 'c1', title: 'C', status: 'paused' }, { ...base, id: 'd1', title: 'D', status: 'done' }];
  expect(projects.map(lifecycleOf)).toEqual(['active', 'active', 'paused', 'done']);
  expect(candidateProjects(projects).map(p => p.id)).toEqual(['a1', 'b1']);
  expect(candidateProjects(projects, 'd1').map(p => p.id)).toEqual(['a1', 'b1', 'd1']);
});

test('Inputからの状態変更を受け付け、書き込み前の停止を同じ受付IDで回復する', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const before = (await definition(vault, 'garden'))!;
  const fields = { operation: 'project-status', project_id: 'garden', project_hash: hash(before), status: 'done', confirmed: true };
  await packet(config, { ...fields, project_hash: 'x' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, '1行目\n2行目\n3行目\n4行目'); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  const write = Vault.prototype.write;
  vi.spyOn(Vault.prototype, 'write').mockImplementation(async function (this: Vault, path, text) { if (path === '10_projects/garden/project.md') throw new Error('停止'); return write.call(this, path, text); });
  expect((await ingest(config)).rejected).toBe(1);
  expect(await definition(vault, 'garden')).toBe(before);
  expect(await readProjectStatusChanges(vault)).toHaveLength(1);
  vi.restoreAllMocks();
  await rm(await vault.path(p.path));
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readProjects(config))[0].status).toBe('done');
  expect(await readProjectStatusChanges(vault)).toHaveLength(1);
  const acks = await readIntakeReceipts(config);
  expect(acks).toMatchObject([{ operation: 'project-status', result: { projectId: 'garden', status: 'done', deduped: true } }]);
  expect((await doctor(config)).issues.join(' ')).not.toContain('受付記録が不正');
  // 同じ受付IDの再送は何も変えない。
  expect((await ingest(config)).accepted).toBe(0);
});

test('HOMEに最終根拠からの日数を出し、停滞・休止・完了を分けて並べる', async () => {
  const { config, vault } = await workflowSetup(roots);
  for (const [id, title] of [['fresh', '最近の作業'], ['old', '止まった作業'], ['rest', '休んでいる作業'], ['empty', '根拠なし']]) await addProject(config, { id, title });
  const now = (id: string, at: string) => vault.write(`10_projects/${id}/NOW.md`, markdown({ project: id, last_evidence_at: at }, '<!-- ctx:auto:start -->\n<!-- ctx:auto:end -->\n'));
  await now('fresh', '2026-10-30T00:00:00Z'); await now('old', '2026-10-01T00:00:00Z'); await now('rest', '2026-09-01T00:00:00Z');
  await setProjectStatus(config, { projectId: 'rest', status: 'paused', expectedHash: hash((await definition(vault, 'rest'))!), source: 'cli' });
  await rebuildDashboard(config, { now: new Date('2026-11-02T00:00:00Z') });
  const home = (await vault.read('HOME.md'))!;
  const section = (title: string) => home.slice(home.indexOf(title)).split('\n## ')[0];
  expect(section('## プロジェクト一覧')).toContain('最近の作業](10_projects/fresh/NOW.md) — fresh / 進行中 / 最終根拠: 2026-10-30 09:00（3日前）');
  expect(section('## プロジェクト一覧')).toContain('根拠なし');
  expect(section('## プロジェクト一覧')).not.toContain('止まった作業');
  expect(section('## 停滞しているプロジェクト（1件）')).toContain('止まった作業](10_projects/old/NOW.md) — old / 進行中 / 最終根拠: 2026-10-01 09:00（32日前）');
  expect(section('## 休止・完了（1件）')).toContain('休んでいる作業](10_projects/rest/NOW.md) — rest / 休止');
  expect(home).not.toContain('REVIEW.md');
});

test('休止したプロジェクトは整理の候補に出さず、人が指定した入力では残す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園', keywords: ['栽培'] }); await addProject(config, { id: 'study', title: '勉強会', keywords: ['輪読'] });
  await setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: hash((await definition(vault, 'garden'))!), source: 'cli' });
  const prompts: string[] = [], mock = new MockLlm();
  const llm: LlmClient = { complete: async (prompt, opts) => { prompts.push(prompt); return mock.complete(prompt, opts); } };
  await capture(config, { source: 'cli', occurredAt: '2026-11-01T00:00:00Z', text: '栽培と輪読のメモ' });
  await organize(config, llm);
  expect(prompts.at(-1)).toContain('"id":"study"'); expect(prompts.at(-1)).not.toContain('"id":"garden"');
  await capture(config, { source: 'cli', occurredAt: '2026-11-01T01:00:00Z', text: '菜園の片付け', project: 'garden' });
  await organize(config, llm);
  expect(prompts.at(-1)).toContain('"id":"garden"');
});

test('別のプロジェクトを休止しても既存の関連付けを失わず、モデルを呼び直さない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'quickadd', kind: 'work-summary', occurredAt: '2026-10-01T10:00:00Z', text: '## 現在地\n- [確認済み] 菜園を栽培中' });
  await organize(config, new MockLlm());
  await addProject(config, { id: 'garden', title: '家庭菜園', keywords: ['菜園'] }); await addProject(config, { id: 'other', title: '別件' });
  await organize(config, new MockLlm());
  const { resume } = await import('../src/retrieve.js');
  expect(await resume(config, 'garden')).toContain('菜園を栽培中');
  const forbidden: LlmClient = { complete: async () => { throw new Error('再呼出は禁止'); } };
  for (const [id, status] of [['other', 'paused'], ['garden', 'done']] as const) {
    await setProjectStatus(config, { projectId: id, status, expectedHash: hash((await definition(vault, id))!), source: 'cli' });
    expect((await organize(config, forbidden)).failed).toBe(0);
  }
  expect(await resume(config, 'garden')).toContain('菜園を栽培中');
  expect(await vault.files('90_system/associations')).toHaveLength(1);
  void saved;
});

test('休止中のIDが返っても整理を失敗にしない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: hash((await definition(vault, 'garden'))!), source: 'cli' });
  await capture(config, { source: 'cli', occurredAt: '2026-11-01T00:00:00Z', text: '菜園のメモ' });
  const result = { category: 'idea' as const, summary: '菜園', project_candidates: [{ id: 'garden', confidence: 0.9 }], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };
  expect(await organize(config, new MockLlm([result]))).toMatchObject({ processed: 1, failed: 0 });
});

test('status行だけを書き換えて書式を保ち、同じ状態と同じ受付IDの別内容を拒否する', async () => {
  const { config, vault } = await workflowSetup(roots);
  const path = '10_projects/garden/project.md';
  const raw = '---\r\nid: garden # 固定ID\r\ntitle: "家庭菜園"\r\naliases: [菜園, 畑]\r\nkeywords: []\r\nstatus: active\r\n---\r\n# 家庭菜園\r\n';
  await vault.write(path, raw);
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'active', expectedHash: hash(raw), source: 'cli' })).rejects.toThrow('既に進行中です');
  const first = await setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: hash(raw), source: 'cli', sourceEventId: 'cli:garden:x:paused' });
  expect(await vault.read(path)).toBe(raw.replace('status: active', 'status: paused'));
  // 定義の書込後・受付記録前の停止を想定した再送は、同じ変更として扱う。
  expect(await setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: hash(raw), source: 'cli', sourceEventId: 'cli:garden:x:paused' })).toEqual({ ...first, deduped: true });
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'done', expectedHash: hash(raw), source: 'cli', sourceEventId: 'cli:garden:x:paused' })).rejects.toThrow('別の状態変更');
  expect(await readProjectStatusChanges(vault)).toHaveLength(1);
});

test('状態変更の受付記録は変更IDを必須にする', async () => {
  const { intakeReceiptSchema } = await import('../src/intake.js');
  const base = { schema_version: 1, request_id: 'REQ-' + 'a'.repeat(32), request_hash: 'a'.repeat(64), path: `Input/REQ-${'a'.repeat(32)}.md`, operation: 'project-status', status: 'accepted', received_at: '2026-11-02T00:00:00Z' };
  expect(intakeReceiptSchema.safeParse({ ...base, result: { projectId: 'garden', status: 'paused', changeId: 'PST-' + '0'.repeat(26), deduped: false } }).success).toBe(true);
  expect(intakeReceiptSchema.safeParse({ ...base, result: { inputId: 'IN-' + '0'.repeat(26), path: 'x', receivedAt: 'x', deduped: false } }).success).toBe(false);
});
test('状態の行がコロンの前に空白を置いた書き方でも、行を増やさずに置き換える',async()=>{
 const{withStatus}=await import('../src/project-status.js'),{withMergeState}=await import('../src/project-merges.js');
 const raw='---\nid: garden\ntitle: 菜園\naliases: []\nkeywords: []\nstatus : active # 手書き\n---\n本文\n';
 for(const next of [withStatus(raw,'paused'),withMergeState(raw,{status:'paused'})]){
  expect(next.match(/^status\s*:/gm)).toHaveLength(1);expect(parseMarkdown(next).meta.status).toBe('paused');expect(next.endsWith('---\n本文\n')).toBe(true);
 }
});

test('同じ定義を見ていた2台の端末の同じ切り替えは2つ目も受け付け、定義が変わった後の依頼は理由を付けて断って再試行しない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const before = (await definition(vault, 'garden'))!;
  const fields = { operation: 'project-status', source: 'flutter', project_id: 'garden', project_hash: hash(before), status: 'paused', confirmed: true };
  const sent = [await packet(config, fields, ''), await packet(config, fields, '')];
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 0 });
  const changes = await readProjectStatusChanges(vault);
  expect(changes).toHaveLength(1);
  const acks = await readIntakeReceipts(config);
  expect(sent.map(s => (acks.find(a => a.request_id === s.requestId)!.result as { changeId: string }).changeId)).toEqual([changes[0]!.id, changes[0]!.id]);
  // 古い定義を見たまま別の状態へ切り替える依頼と、締めのひとことが先の切り替えと違う依頼は、何度受け付けても同じ結果なので理由を付けて断る。
  const stale = await packet(config, { ...fields, status: 'done' }, ''), noted = await packet(config, fields, 'ひとまず区切り');
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 2 });
  for (const p of [stale, noted]) {
    const error = intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(p.path)}.json`))!));
    expect(error.reason).toEqual({ code: 'project-change-refused', cause: 'changed' });
    expect(intakeErrorMessage(error)).toBe('プロジェクト定義が変更されています。再確認してください');
  }
  expect(await vault.files('90_system/intake/pending')).toEqual([]);
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 0 });
  expect(await readProjectStatusChanges(vault)).toHaveLength(1);
  expect((await doctor(config)).issues).toEqual([]);
  // 今の定義を確かめたうえで同じ状態を頼んだ依頼（CLIなど）は、これまでどおり文で示す。
  const now = (await definition(vault, 'garden'))!;
  await expect(setProjectStatus(config, { projectId: 'garden', status: 'paused', expectedHash: hash(now), source: 'cli', sourceEventId: `cli:garden:${hash(now)}:paused` })).rejects.toMatchObject({ message: '既に休止です', reason: { code: 'project-change-refused', cause: 'unchanged' } });
});
