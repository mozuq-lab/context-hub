import { afterEach, expect, test } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { buildOrganizePrompt, MockLlm } from '../src/llm.js';
import { readNowItems, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { intakeFeatures } from '../src/intake.js';
import { itemTitlesPath, modelTitles, readItemTitles, saveItemTitlesLocked, titleOf, usableTitle, ITEM_TITLES_MAX } from '../src/item-titles.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const LONG = '来週の打ち合わせまでに、配布方法を2つに絞って費用の見積もりを取り、鈴木さんへ相談する';
const OPEN = '配布先の一覧をだれが管理するのか、更新の手順と合わせてまだ決まっていない状態のまま';
const base = { category: 'unclassified', summary: 'まとめ', project_candidates: [], next_action_suggestions: [] as string[], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };

test('使える見出しだけを受け取る（長すぎる・本文にない数字・短い本文には付けない）', () => {
  expect(usableTitle(LONG, ' 配布方法を2つに絞る。 ')).toBe('配布方法を2つに絞る');
  expect(usableTitle(LONG, '配布方法を３つに絞る')).toBeUndefined();
  expect(usableTitle(LONG, 'あ'.repeat(31))).toBeUndefined();
  expect(usableTitle(LONG, '……')).toBeUndefined();
  expect(usableTitle(LONG, { title: 'x' })).toBeUndefined();
  expect(usableTitle('短い行', '短い')).toBeUndefined();
});

test('作業要約の次の一手・未解決・提案の行に見出しが付き、もとの文・NOW・処理記録は変わらない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const proposal = '利用者に見せる前に、説明の文章と画面の写真を新しいものに差し替えておくとよさそう';
  const memo = await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-20T00:00:00Z', text: `## 次の一手\n- [確認済み] ${LONG}\n- [提案] ${proposal}\n- [確認済み] 短い行\n## 未解決\n- ${OPEN}` });
  await organize(config, new MockLlm([JSON.stringify({ ...base, extracted: { current: [], next: [{ text: LONG, status: 'confirmed', title: '配布方法を絞って相談する' }, { text: proposal, status: 'proposal', title: '説明と写真を差し替える' }, { text: '短い行', status: 'confirmed', title: '短い' }], open: [{ text: OPEN, status: 'unverified', title: 42 }] } })]));
  const list = (await readNowItems(vault, 'hub'))!, item = (text: string) => list.items.find(i => i.text === text)!;
  expect(item(LONG).title).toBe('配布方法を絞って相談する');
  expect(item('短い行').title).toBeUndefined();
  expect(item(OPEN).title).toBeUndefined();
  expect(list.proposals!.find(p => p.text === proposal)!.title).toBe('説明と写真を差し替える');
  expect(await vault.read('10_projects/hub/NOW.md')).toContain(LONG);
  expect(await vault.read('10_projects/hub/NOW.md')).not.toContain('配布方法を絞って相談する');
  // 処理記録には入れない（前の版の本体が読める形のまま）。
  expect(await vault.read(`90_system/receipts/${memo.inputId}.json`)).not.toContain('配布方法を絞って相談する');
  // 同じ文面の作業要約が届き直し、今度は見出しがなくても、前の見出しが付く。
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-21T00:00:00Z', text: `## 次の一手\n- [確認済み] ${LONG}` });
  await organize(config, new MockLlm([JSON.stringify({ ...base, extracted: { current: [], next: [{ text: LONG, status: 'confirmed' }], open: [] } })]));
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.text === LONG && i.resolution === null)!.title).toBe('配布方法を絞って相談する');
});

test('プロジェクト未定のタスクと提案、行動にした行にも付く', async () => {
  const { config, vault } = await workflowSetup(roots);
  const text = `タスク: ${LONG}`, suggestion = '見積もりの依頼先を3社ほど挙げておき、来週の打ち合わせの前に一覧にして送っておく';
  const memo = await capture(config, { source: 'cli', text, occurredAt: '2026-11-20T00:00:00Z' });
  await organize(config, new MockLlm([JSON.stringify({ ...base, category: 'task', summary: 'モデルの言い換え', summary_title: '配布方法を絞って相談する', next_action_suggestions: ['短い提案', suggestion], next_action_titles: [null, '依頼先を3社挙げて送る'] })]));
  await rebuildDashboard(config);
  const titles = async () => Object.fromEntries((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.map(i => [i.text, i.title]));
  expect(await titles()).toEqual({ [text]: '配布方法を絞って相談する', 短い提案: undefined, [suggestion]: '依頼先を3社挙げて送る' });
  await capture(config, { source: 'cli', kind: 'action', text: suggestion, occurredAt: '2026-11-21T00:00:00Z', meta: { action_from_input: memo.inputId, action_from_text: suggestion } });
  await rebuildDashboard(config);
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === suggestion)!.action).toBeDefined();
  expect((await titles())[suggestion]).toBe('依頼先を3社挙げて送る');
});

test('見出しの形が崩れていても整理は成功し、数の合わない提案の見出しは捨てる', () => {
  const result = { ...base, category: 'question' as const, summary: OPEN, next_action_suggestions: [LONG] };
  expect(modelTitles(JSON.stringify({ ...result, next_action_titles: ['ずれた見出し', 'x'], summary_title: ['x'], extracted: 'x' }), result)).toEqual([]);
  expect(modelTitles('{', result)).toEqual([]);
  expect(modelTitles(JSON.stringify({ ...result, summary_title: '配布先の管理者を決める' }), result)).toEqual([{ text: OPEN, title: '配布先の管理者を決める' }]);
  // 検証後の結果にない本文（落とした項目）の見出しは残さない。
  expect(modelTitles(JSON.stringify({ ...result, extracted: { next: [{ text: LONG + 'ほか', title: '別の行' }] } }), result)).toEqual([]);
});

test('ためる数に上限があり、壊れたファイルはdoctorが示して次の整理で作り直す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await vault.withLock(() => saveItemTitlesLocked(vault, Array.from({ length: ITEM_TITLES_MAX + 1 }, (_, i) => ({ text: `${LONG}${i}`, title: `見出し${i}` }))));
  const titles = await readItemTitles(vault);
  expect([titles.size, titleOf(titles, `${LONG}0`), titleOf(titles, `${LONG}\n1`), titleOf(titles, `${LONG}1`)]).toEqual([ITEM_TITLES_MAX, undefined, undefined, '見出し1']);
  await vault.write(itemTitlesPath, '{');
  expect((await doctor(config)).issues.join('\n')).toContain('一覧用の見出しのファイルが不正です');
  await vault.withLock(() => saveItemTitlesLocked(vault, [{ text: LONG, title: '配布方法を絞る' }]));
  expect((await doctor(config)).issues.join('\n')).not.toContain('一覧用の見出し');
  expect(intakeFeatures(config).item_titles).toEqual({ max_chars: 30 });
  // ファイルを開けないときも、見出しがないものとして読む。
  await rm(join(config.vaultPath, itemTitlesPath)); await mkdir(join(config.vaultPath, itemTitlesPath));
  expect((await readItemTitles(vault)).size).toBe(0);
  expect((await doctor(config)).issues.join('\n')).toContain('一覧用の見出しのファイルが不正です');
});

test('見出しを足した出力が上限を超えたら、見出しを頼まずに整理し直す', async () => {
  const { config, vault } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'cli', text: LONG, occurredAt: '2026-11-20T00:00:00Z' });
  const prompts: string[] = [];
  const llm = { complete: async (prompt: string) => { prompts.push(prompt); if (prompt.includes('next_action_titles')) throw new Error('infer:output-limit'); return { text: JSON.stringify(base) }; } };
  expect((await organize(config, llm)).processed).toBe(1);
  expect(prompts).toHaveLength(2);
  expect(JSON.parse((await vault.read(`90_system/receipts/${saved.inputId}.json`))!)).toMatchObject({ status: 'organized', attempts: 1 });
});

test('見出しを頼まなくても出力が上限を超えたら、ほかのモデルの失敗と分けて記録する', async () => {
  const { config, vault } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'cli', text: LONG, occurredAt: '2026-11-20T00:00:00Z' });
  let calls = 0;
  const llm = { complete: async () => { calls += 1; throw new Error('infer:output-limit'); } };
  expect((await organize(config, llm)).failed).toBe(1);
  expect(calls).toBe(2);
  expect(JSON.parse((await vault.read(`90_system/receipts/${saved.inputId}.json`))!)).toMatchObject({ status: 'failed', attempts: 1, error: 'output-too-large' });
});

test('短いメモのタスクは、本人の言葉の行に、モデルの短い要約を見出しとして付ける', async () => {
  const { config, vault } = await workflowSetup(roots);
  await capture(config, { source: 'cli', text: LONG, occurredAt: '2026-11-20T00:00:00Z' });
  await organize(config, new MockLlm([JSON.stringify({ ...base, category: 'task', summary: '配布方法を2つに絞り相談する' })]));
  await rebuildDashboard(config);
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.map(i => [i.text, i.title])).toEqual([[LONG, '配布方法を2つに絞り相談する']]);
});

test('見出しの指示は1回目だけに入れる', async () => {
  const { config, vault } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'cli', text: LONG, occurredAt: '2026-11-20T00:00:00Z' });
  const input = { schema_version: 1, id: saved.inputId, kind: 'memo', source: 'cli', source_event_id: 'x', occurred_at: '2026-11-20T00:00:00Z', received_at: '2026-11-20T00:00:00Z', origin: 'user-note', text: LONG, path: saved.path } as const;
  expect(buildOrganizePrompt(input, [])).toContain('next_action_titles');
  expect(buildOrganizePrompt(input, [])).toContain('何についての問いか');
  expect(buildOrganizePrompt(input, [], true)).not.toContain('next_action_titles');
  expect(vault).toBeDefined();
});
