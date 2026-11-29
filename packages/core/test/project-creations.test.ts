import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { Vault, parseMarkdown } from '../src/storage.js';
import { addProject, readProjects } from '../src/projects.js';
import { createProject, readProjectCreations } from '../src/project-creations.js';
import { ingest, readIntakeReceipts, intakeErrorSchema, intakeErrorMessage } from '../src/intake.js';
import { capture, readInputs } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { UNASSIGNED_SCOPE, itemKey, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { setItemSchedule } from '../src/item-schedules.js';
import { intakeFeatures } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const id = 'project-01jc3b7q8k9m0n1p2q3r4s5t6v';
const fields = { operation: 'project-create', project_id: id, title: '家庭菜園', aliases: ['菜園'], keywords: ['栽培', '野菜'], confirmed: true };

test('Inputからプロジェクトを作り、最初のメモをそのプロジェクトの入力にする', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await packet(config, fields, 'トマトの苗を植えた');
  expect((await ingest(config)).accepted).toBe(1);
  const project = (await readProjects(config)).find(x => x.id === id);
  expect(project).toEqual({ id, title: '家庭菜園', aliases: ['菜園'], keywords: ['栽培', '野菜'], status: 'active' });
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'project-create', result: { projectId: id, deduped: false } });
  const inputId = (receipt.result as { firstMemoInputId?: string }).firstMemoInputId;
  expect((await readInputs(config)).find(i => i.id === inputId)).toMatchObject({ kind: 'memo', project: id, text: 'トマトの苗を植えた', source: 'quickadd', occurred_at: '2026-10-03T10:00:00Z' });
  const [record] = await readProjectCreations(vault);
  expect(record).toMatchObject({ project_id: id, title: '家庭菜園', source: 'quickadd', source_event_id: p.requestId });
  // 同じ受付の再処理は重複して作らない。
  expect((await ingest(config)).deduped).toBeGreaterThanOrEqual(1);
  expect(await readProjectCreations(vault)).toHaveLength(1);
  expect((await readInputs(config)).filter(i => i.project === id)).toHaveLength(1);
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain('家庭菜園');
});

test('本文が空なら作成だけを行う', async () => {
  const { config } = await workflowSetup(roots);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt.result).not.toHaveProperty('firstMemoInputId');
  expect(await readInputs(config)).toHaveLength(0);
});

test('名前・別名の重なりと同じIDは理由付きで受け付けない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '畑仕事', aliases: ['家庭菜園'] });
  const overlap = await packet(config, fields, '');
  expect((await ingest(config)).rejected).toBe(1);
  const errors = await Promise.all((await vault.files('90_system/intake-errors')).map(async p => intakeErrorSchema.parse(JSON.parse((await vault.read(p))!))));
  const error = errors.find(e => e.path === overlap.path)!;
  expect(error.reason).toEqual({ code: 'project-overlap', project_id: 'garden' });
  expect(intakeErrorMessage(error)).toContain('garden');
  expect((await readProjects(config)).map(p => p.id)).toEqual(['garden']);
  await rm(await vault.path(overlap.path));
  await createProject(config, { projectId: id, title: '別の名前', aliases: [], keywords: [], occurredAt: '2026-10-03T10:00:00Z', source: 'cli' });
  await expect(createProject(config, { projectId: id, title: 'さらに別', aliases: [], keywords: [], occurredAt: '2026-10-03T10:00:00Z', source: 'cli' })).rejects.toThrow('既にあります');
});

test('不正なIDや名前、上限を超える依頼は受付形式で拒否する', async () => {
  const { config } = await workflowSetup(roots);
  await packet(config, { ...fields, project_id: 'garden' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, title: ' 前後に空白 ' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, aliases: Array.from({ length: 51 }, (_, i) => `a${i}`) }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, confirmed: false }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, 'あ'.repeat(config.capture.maxInputChars + 1)); expect((await ingest(config)).rejected).toBe(1);
  expect(await readProjects(config)).toEqual([]);
});

test('定義の書き込み前に止まっても、同じ受付IDの再送で同じ内容を作る', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await packet(config, fields, '最初のメモ');
  const create = Vault.prototype.create;
  vi.spyOn(Vault.prototype, 'create').mockImplementation(async function (this: Vault, rel, text) { if (rel === `10_projects/${id}/project.md`) throw new Error('停止'); return create.call(this, rel, text); });
  expect((await ingest(config)).rejected).toBe(1);
  vi.restoreAllMocks();
  expect(await readProjects(config)).toEqual([]);
  await rm(await vault.path(`90_system/intake-errors`), { recursive: true, force: true });
  expect((await ingest(config)).accepted).toBe(1);
  expect(await readProjectCreations(vault)).toHaveLength(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt.result).toMatchObject({ projectId: id, deduped: true });
  expect(parseMarkdown((await vault.read(`10_projects/${id}/project.md`))!).meta).toMatchObject({ id, title: '家庭菜園' });
  expect((await readInputs(config)).filter(i => i.project === id)).toHaveLength(1);
});

test('定義の書き込み前に止まった間に重なる名前のプロジェクトが作られたら、再送でも作らない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const request = { projectId: id, title: '家庭菜園', aliases: ['菜園'], keywords: [], occurredAt: '2026-10-03T10:00:00Z', source: 'android-app', sourceEventId: 'REQ-1' };
  const create = Vault.prototype.create;
  vi.spyOn(Vault.prototype, 'create').mockImplementation(async function (this: Vault, rel, text) { if (rel === `10_projects/${id}/project.md`) throw new Error('停止'); return create.call(this, rel, text); });
  await expect(createProject(config, request)).rejects.toThrow('停止');
  vi.restoreAllMocks();
  await createProject(config, { ...request, projectId: 'project-01jc3b7q8k9m0n1p2q3r4s5t6w', aliases: [], sourceEventId: 'REQ-2' });
  await expect(createProject(config, request)).rejects.toMatchObject({ reason: { code: 'project-overlap', project_id: 'project-01jc3b7q8k9m0n1p2q3r4s5t6w' } });
  expect(await vault.read(`10_projects/${id}/project.md`)).toBeUndefined();
});

const open = async (vault: Vault, scope: string) => ((await readNowItems(vault, scope))?.items ?? []).filter(i => i.resolution === null);
const errorFor = async (vault: Vault, path: string) => (await Promise.all((await vault.files('90_system/intake-errors')).map(async p => intakeErrorSchema.parse(JSON.parse((await vault.read(p))!))))).find(e => e.path === path);

test('プロジェクト未定の行動からプロジェクトを作り、その行動を最初の次の一手として移す', async () => {
  const { config, vault } = await workflowSetup(roots);
  const added = await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '引っ越しの準備を進める', kind: 'action' });
  const key = itemKey(UNASSIGNED_SCOPE, 'next', added.inputId, '引っ越しの準備を進める');
  await setItemSchedule(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, due: '2026-12-01', reviewAfter: null, source: 'cli' });
  expect((await open(vault, UNASSIGNED_SCOPE)).map(i => i.key)).toEqual([key]);
  const p = await packet(config, { ...fields, title: '引っ越し', aliases: [], keywords: [], action_text: '引っ越し業者に見積もりを頼む', action_from_input: added.inputId, action_from_text: '引っ越しの準備を進める', action_from_key: key }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readProjects(config)).map(x => x.title)).toEqual(['引っ越し']);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  const actionId = (receipt.result as { firstActionInputId?: string }).firstActionInputId!;
  expect((await readInputs(config)).find(i => i.id === actionId)).toMatchObject({ kind: 'action', project: id, text: '引っ越し業者に見積もりを頼む', source: 'quickadd', meta: { action_from_input: added.inputId, action_from_text: '引っ越しの準備を進める', action_from_key: key } });
  // 元の行動はプロジェクト未定の一覧から外れ、付けていた期日は移した先の行動に引き継ぐ。
  expect(await open(vault, UNASSIGNED_SCOPE)).toEqual([]);
  expect(await open(vault, id)).toMatchObject([{ text: '引っ越し業者に見積もりを頼む', input_id: actionId, action: { from: { input_id: added.inputId } }, schedule: { due: '2026-12-01' } }]);
  expect((await vault.read(`10_projects/${id}/NOW.md`))!).toContain('引っ越し業者に見積もりを頼む');
  const [record] = await readProjectCreations(vault);
  expect(record!.first_action_hash).toMatch(/^[a-f0-9]{64}$/);
  // 同じ受付の再処理では、プロジェクトも行動も増やさない。
  expect((await ingest(config)).deduped).toBeGreaterThanOrEqual(1);
  expect((await readInputs(config)).filter(i => i.project === id)).toHaveLength(1);
});

test('AIが読み取ったプロジェクト未定の行からも、プロジェクトを作って行動にできる', async () => {
  const { config, vault } = await workflowSetup(roots);
  // プロジェクト未定の一覧に載るのは最近のメモだけなので、今の日時で保存する。
  await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: '確定申告の準備を始める' });
  await organize(config, new MockLlm([{ category: 'task', summary: '確定申告の準備を始める', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null }]));
  await rebuildDashboard(config);
  const [row] = await open(vault, UNASSIGNED_SCOPE);
  expect(row).toMatchObject({ text: '確定申告の準備を始める' });
  await packet(config, { ...fields, title: '確定申告', aliases: [], keywords: [], action_text: '確定申告の準備を始める', action_from_input: row!.input_id, action_from_text: row!.text, action_from_key: row!.key }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect(await open(vault, UNASSIGNED_SCOPE)).toEqual([]);
  expect(await open(vault, id)).toMatchObject([{ text: '確定申告の準備を始める', action: { from: { input_id: row!.input_id } } }]);
});

test('元の行がなくても、最初の次の一手を書いてプロジェクトを作れる（最初のメモと一緒でもよい）', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await packet(config, { ...fields, action_text: '苗を買いに行く' }, 'トマトの苗を植えたい');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  const result = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!.result as { firstMemoInputId?: string; firstActionInputId?: string };
  expect((await readInputs(config)).map(i => [i.id, i.kind, i.project]).sort()).toEqual([[result.firstMemoInputId, 'memo', id], [result.firstActionInputId, 'action', id]].sort());
  expect(await open(vault, id)).toMatchObject([{ text: '苗を買いに行く', action: {} }]);
  // 行動を添えられることを、端末へ伝える。
  expect(intakeFeatures(config)).toMatchObject({ project_create_fields: ['first_action'] });
});

test('片付けた行動・形の合わない行動を添えた作成依頼は受け付けず、プロジェクトも作らない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const added = await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '引っ越しの準備を進める', kind: 'action' });
  const key = itemKey(UNASSIGNED_SCOPE, 'next', added.inputId, '引っ越しの準備を進める'), from = { action_from_input: added.inputId, action_from_text: '引っ越しの準備を進める', action_from_key: key };
  // 元の行だけを添えた依頼、2行の行動、長すぎる行動は、受付の形式で断る。
  for (const extra of [from, { action_text: '1行目\n2行目' }, { action_text: 'あ'.repeat(201) }, { action_text: '見積もりを頼む', action_from_input: added.inputId }]) {
    await packet(config, { ...fields, ...extra }, '');
    expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
    await rm(await vault.path('Input'), { recursive: true, force: true });
  }
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, action: 'resolve', source: 'cli' });
  const closed = await packet(config, { ...fields, action_text: '見積もりを頼む', ...from }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
  expect((await errorFor(vault, closed.path))!.reason).toEqual({ code: 'item-closed', state: 'resolved' });
  expect(await readProjects(config)).toEqual([]);
  expect(await readProjectCreations(vault)).toEqual([]);
});

test('プロジェクトを作った後・行動を保存する前に止まっても、同じ受付IDの再送で行動を移す', async () => {
  const { config, vault } = await workflowSetup(roots);
  const added = await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '引っ越しの準備を進める', kind: 'action' });
  const key = itemKey(UNASSIGNED_SCOPE, 'next', added.inputId, '引っ越しの準備を進める');
  const request = { projectId: id, title: '引っ越し', aliases: [], keywords: [], occurredAt: '2026-10-03T10:00:00Z', source: 'android-app', sourceEventId: 'REQ-1', firstAction: { text: '見積もりを頼む', from: { inputId: added.inputId, text: '引っ越しの準備を進める', key } } };
  const create = Vault.prototype.create;
  vi.spyOn(Vault.prototype, 'create').mockImplementation(async function (this: Vault, rel, text) { if (rel.startsWith('00_inbox/')) throw new Error('停止'); return create.call(this, rel, text); });
  await expect(createProject(config, request)).rejects.toThrow('停止');
  vi.restoreAllMocks();
  expect((await readProjects(config)).map(x => x.id)).toEqual([id]);
  expect((await open(vault, UNASSIGNED_SCOPE)).map(i => i.key)).toEqual([key]);
  // 同じ受付IDで別の行動を添えた依頼は、別の依頼として断る。
  await expect(createProject(config, { ...request, firstAction: { text: '別の行動' } })).rejects.toThrow('同じ受付IDで別のプロジェクト作成');
  expect(await createProject(config, request)).toMatchObject({ projectId: id, deduped: true, firstActionInputId: expect.stringMatching(/^IN-/) });
  expect(await open(vault, UNASSIGNED_SCOPE)).toEqual([]);
  expect(await open(vault, id)).toMatchObject([{ text: '見積もりを頼む' }]);
  // もう一度送っても、行動は増えない。
  expect(await createProject(config, request)).toMatchObject({ deduped: true });
  expect((await readInputs(config)).filter(i => i.project === id)).toHaveLength(1);
});

test('既に移した行動を指す作成依頼は断り、プロジェクトを作らない（プロジェクトにある行動も引き取れる）', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'house', title: '家のこと' });
  const added = await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '引っ越しの準備を進める', kind: 'action', project: 'house' });
  const key = itemKey('house', 'next', added.inputId, '引っ越しの準備を進める'), from = { action_text: '見積もりを頼む', action_from_input: added.inputId, action_from_text: '引っ越しの準備を進める', action_from_key: key };
  // プロジェクトの次の一手にある行動も、新しいプロジェクトへ引き取れる。
  await packet(config, { ...fields, title: '引っ越し', aliases: [], keywords: [], ...from }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect(await open(vault, 'house')).toEqual([]);
  expect(await open(vault, id)).toMatchObject([{ text: '見積もりを頼む', action: { from: { input_id: added.inputId } } }]);
  // 同じ行動を指す別の作成依頼（ほかの端末の古い一覧から）は、行動が一覧にないので断る。
  const other = 'project-01jc3b7q8k9m0n1p2q3r4s5t7w';
  const second = await packet(config, { ...fields, project_id: other, title: '引っ越し2', aliases: [], keywords: [], ...from }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
  expect((await errorFor(vault, second.path))!.reason).toEqual({ code: 'item-missing' });
  expect((await readProjects(config)).map(x => x.id).sort()).toEqual(['house', id].sort());
});

test('片付けた・一覧にないAIの行を指す作成依頼は断り、プロジェクトを作らない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: '確定申告の準備を始める' });
  await organize(config, new MockLlm([{ category: 'task', summary: '確定申告の準備を始める', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null }]));
  await rebuildDashboard(config);
  const [row] = await open(vault, UNASSIGNED_SCOPE);
  const from = { action_text: '確定申告の準備を始める', action_from_input: row!.input_id, action_from_text: row!.text };
  // 一覧にないキー・文面の違う行は、どの行かを確かめられないので断る。
  for (const extra of [{ action_from_key: 'f'.repeat(64) }, { action_from_key: row!.key, action_from_text: '別の文面' }]) {
    const missing = await packet(config, { ...fields, title: '確定申告', aliases: [], keywords: [], ...from, ...extra }, '');
    expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
    expect((await errorFor(vault, missing.path))!.reason).toEqual({ code: 'item-missing' });
    await rm(await vault.path('Input'), { recursive: true, force: true });
  }
  // ほかの端末で却下した行からは作らない。
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: row!.key, action: 'exclude', reason: 'outdated', source: 'cli' });
  const closed = await packet(config, { ...fields, title: '確定申告', aliases: [], keywords: [], ...from, action_from_key: row!.key }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
  expect((await errorFor(vault, closed.path))!.reason).toEqual({ code: 'item-closed', state: 'excluded' });
  expect(await readProjects(config)).toEqual([]);
  expect(await readProjectCreations(vault)).toEqual([]);
});

test('作成の後に止まり、再送までに元の行動が片付いたときは、行動を足さずに作成を完了する', async () => {
  const { config, vault } = await workflowSetup(roots);
  const added = await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '引っ越しの準備を進める', kind: 'action' });
  const key = itemKey(UNASSIGNED_SCOPE, 'next', added.inputId, '引っ越しの準備を進める');
  const request = { projectId: id, title: '引っ越し', aliases: [], keywords: [], occurredAt: '2026-10-03T10:00:00Z', source: 'android-app', sourceEventId: 'REQ-1', firstAction: { text: '見積もりを頼む', from: { inputId: added.inputId, text: '引っ越しの準備を進める', key } } };
  const create = Vault.prototype.create;
  vi.spyOn(Vault.prototype, 'create').mockImplementation(async function (this: Vault, rel, text) { if (rel.startsWith('00_inbox/')) throw new Error('停止'); return create.call(this, rel, text); });
  await expect(createProject(config, request)).rejects.toThrow('停止');
  vi.restoreAllMocks();
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, action: 'resolve', source: 'cli' });
  // プロジェクトは作成済みなので、依頼を断らずに完了する。片付いた行動を、新しいプロジェクトの行動として作り直さない。
  const result = await createProject(config, request);
  expect(result).toMatchObject({ projectId: id, deduped: true });
  expect(result).not.toHaveProperty('firstActionInputId');
  expect((await readProjects(config)).map(x => x.id)).toEqual([id]);
  expect((await readInputs(config)).filter(i => i.project === id)).toEqual([]);
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items).toMatchObject([{ key, resolution: { source: 'cli' } }]);
});

