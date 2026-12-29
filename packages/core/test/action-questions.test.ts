import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { moveAction } from '../src/action-moves.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { runCycle } from '../src/cycle.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { buildDigest } from '../src/digest.js';
import { buildHistory } from '../src/history.js';
import { doctor } from '../src/doctor.js';
import { itemDetail } from '../src/item-detail.js';
import { context } from '../src/retrieve.js';
import { mergeProjects } from '../src/project-merges.js';
import { itemKey, readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { setItemSchedule } from '../src/item-schedules.js';
import { decisionsByResolution, readItemOptions, setItemOptions } from '../src/item-options.js';
import { answerDecisionCheck, readDecisionChecks } from '../src/item-decision-checks.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import { rebuildNow } from '../src/views.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import type { HubConfig } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

const QUESTION = '配る方法をどうするか', OPEN = { action_section: 'open' };
const choices = [{ label: 'ストアで配る', pros: '更新が楽' }, { label: '直接渡す' }];
const section = (text: string, title: string) => { const i = text.indexOf(`# ${title}`), j = text.indexOf('\n# ', i + 1); return text.slice(i, j < 0 ? undefined : j); };
const ask = (config: HubConfig, project = 'hub', text = QUESTION, extra = {}) => capture(config, { source: 'cli', kind: 'action', project, occurredAt: new Date().toISOString(), text, meta: OPEN, ...extra });
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'side', title: '読書会' });
  const items = async (id = 'hub') => (await readNowItems(vault, id))!.items;
  return { config, vault, items, now: async (id = 'hub') => (await vault.read(`10_projects/${id}/NOW.md`))! };
}

test('受付ファイルで足した問いは、モデルを呼ばずに未解決の先頭に載り、新しい作業要約の後も残る', async () => {
  const { config, vault, items, now } = await fixture();
  await packet(config, { kind: 'action', project: 'hub', source: 'flutter-mac', meta: OPEN }, QUESTION);
  let calls = 0;
  await runCycle(config, { complete: async () => { calls++; throw new Error('呼ばない'); } });
  expect(calls).toBe(0);
  const [input] = await readInputs(config), key = itemKey('hub', 'open', input!.id, QUESTION);
  expect(input).toMatchObject({ kind: 'action', meta: OPEN, text: QUESTION });
  expect(await items()).toEqual([{ key, section: 'open', label: '本人が追加した問い: ', text: QUESTION, input_id: input!.id, resolution: null, schedule: null, action: {} }]);
  expect(section(await now(), '未解決')).toContain(`- 本人が追加した問い: ${QUESTION} [${input!.id}]`);
  // 次の一手には載せず、行動があったことにもしない。
  expect(section(await now(), '次の一手')).toContain('不明');
  expect((await vault.read('HOME.md'))!).toContain('本人が追加した問い（整理しません）');

  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: new Date().toISOString(), text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n- 名前が決まっていない' });
  await organize(config, new MockLlm());
  expect((await items()).filter(i => i.section === 'open').map(i => i.text)).toEqual([QUESTION, '名前が決まっていない']);
  const open = section(await now(), '未解決');
  expect(open.indexOf(QUESTION)).toBeLessThan(open.indexOf('名前が決まっていない'));
  expect((await doctor(config)).issues).toEqual([]);
});

test('問いに選択肢を並べて決めると、理由と一緒に解決になり、答え合わせまで進める', async () => {
  const { config, vault, items } = await fixture();
  const { inputId } = await ask(config), key = itemKey('hub', 'open', inputId, QUESTION);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: addDays(todayIn(config.timezone), 5), reviewAfter: null, source: 'cli' });
  await setItemOptions(config, { projectId: 'hub', itemKey: key, options: choices, source: 'cli' });
  expect((await items())[0]).toMatchObject({ options: { list: choices }, schedule: { due: addDays(todayIn(config.timezone), 5) } });
  const checkOn = addDays(todayIn(config.timezone), 30);
  const { resolutionId } = await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', decision: { chosen: '直接渡す', reason: 'すぐ渡せる' }, checkOn, source: 'cli' });
  expect((await items())[0]!.resolution).toMatchObject({ id: resolutionId });
  expect(decisionsByResolution((await readItemOptions(vault)).records, []).get(resolutionId)).toMatchObject({ chosen: { label: '直接渡す' }, reason: 'すぐ渡せる' });
  await answerDecisionCheck(config, { projectId: 'hub', itemKey: key, resolutionId, outcome: 'good', source: 'cli' });
  expect((await readDecisionChecks(vault)).records.at(-1)).toMatchObject({ outcome: 'good', text: QUESTION });
  expect(await buildHistory(config, 'hub')).toContain(`解決: ${QUESTION}`);
});

test('文面を直しても同じ問いのまま、選択肢を引き継ぐ', async () => {
  const { config, items } = await fixture();
  const { inputId } = await ask(config), key = itemKey('hub', 'open', inputId, QUESTION);
  await setItemOptions(config, { projectId: 'hub', itemKey: key, options: choices, source: 'cli' });
  await correctInput(config, inputId, { text: '試作をどう配るか', source: 'cli', occurredAt: new Date().toISOString() });
  expect(await items()).toMatchObject([{ section: 'open', label: '本人が追加した問い: ', text: '試作をどう配るか', options: { list: choices } }]);
  await expect(correctInput(config, inputId, { text: '1行目\n2行目', source: 'cli', occurredAt: new Date().toISOString() })).rejects.toThrow();
});

test('問いを別のプロジェクトへ移すと、未解決のまま選択肢を引き継ぎ、同じ受付IDで送り直しても増えない', async () => {
  const { config, items, now } = await fixture();
  const { inputId } = await ask(config), key = itemKey('hub', 'open', inputId, QUESTION);
  await setItemOptions(config, { projectId: 'hub', itemKey: key, options: choices, source: 'cli' });
  await expect(moveAction(config, { from: 'hub', itemKey: key, to: UNASSIGNED_SCOPE, source: 'cli', occurredAt: new Date().toISOString() })).rejects.toThrow('プロジェクト未定へは移せません');
  const move = { from: 'hub', itemKey: key, to: 'side', source: 'cli', sourceEventId: 'move-1', occurredAt: new Date().toISOString() };
  const moved = await moveAction(config, move);
  expect(await items('side')).toMatchObject([{ key: moved.itemKey, section: 'open', text: QUESTION, options: { list: choices } }]);
  expect(await items('hub')).toEqual([]);
  expect(section(await now('hub'), '未解決')).not.toContain(QUESTION);
  expect(await moveAction(config, move)).toMatchObject({ inputId: moved.inputId, itemKey: moved.itemKey, deduped: true });
  // 元の置き場へ戻せる。
  await moveAction(config, { from: 'side', itemKey: moved.itemKey, to: 'hub', source: 'cli', occurredAt: new Date().toISOString() });
  expect(await items('hub')).toMatchObject([{ section: 'open', text: QUESTION, options: { list: choices } }]);
});

test('問いを次の一手として、行動やAIの行を問いとして引き取る依頼は、欄を変えずに断る', async () => {
  const { config, vault, items } = await fixture();
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: new Date().toISOString(), text: '見積もりを取る' });
  const from = { action_from_input: action.inputId, action_from_text: '見積もりを取る', action_from_key: itemKey('hub', 'next', action.inputId, '見積もりを取る') };
  await expect(ask(config, 'side', '見積もりを取る', { meta: { ...from, ...OPEN } })).rejects.toThrow();
  const memo = await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: new Date().toISOString(), text: '名前を決めたい' });
  await expect(ask(config, 'side', '名前を決めたい', { meta: { action_from_input: memo.inputId, action_from_text: '名前を決めたい', ...OPEN } })).rejects.toThrow();
  expect((await items()).map(i => i.section)).toEqual(['next']);
  expect(await items('side').catch(() => [])).toEqual([]);

  // 欄を知らない端末が、問いを次の一手として移す（別のプロジェクト・プロジェクト未定・新しいプロジェクトの最初の次の一手）。
  const question = await ask(config), meta = { action_from_input: question.inputId, action_from_text: QUESTION, action_from_key: itemKey('hub', 'open', question.inputId, QUESTION) };
  await setItemOptions(config, { projectId: 'hub', itemKey: meta.action_from_key, options: choices, source: 'cli' });
  await expect(ask(config, 'side', QUESTION, { meta })).rejects.toThrow('次の一手としては移せません');
  await expect(capture(config, { source: 'cli', kind: 'action', occurredAt: new Date().toISOString(), text: QUESTION, meta })).rejects.toThrow('次の一手としては移せません');
  expect((await items()).find(i => i.section === 'open')).toMatchObject({ text: QUESTION, options: { list: choices } });
});

test('問いはプロジェクトを決めずには足せず、受付では理由の分かる形で断る', async () => {
  const { config } = await fixture();
  await expect(capture(config, { source: 'cli', kind: 'action', occurredAt: new Date().toISOString(), text: QUESTION, meta: OPEN })).rejects.toThrow('プロジェクトを指定');
  await expect(ask(config, 'hub', QUESTION, { meta: { action_section: 'later' } })).rejects.toThrow('action_section');
  await packet(config, { kind: 'action', meta: OPEN }, QUESTION);
  await ingest(config);
  expect(await readInputs(config)).toEqual([]);
  expect(await readIntakeReceipts(config)).toEqual([]);
});

test('統合すると統合先の未解決に載り、ふりかえり・経緯・再開では行動と分けて示す', async () => {
  const { config, vault, items } = await fixture();
  await ask(config, 'side');
  await capture(config, { source: 'cli', kind: 'action', project: 'side', occurredAt: new Date().toISOString(), text: '会場を予約する' });
  const digest = await buildDigest(config);
  expect(digest).toContain('本人が追加した行動 1 / 本人が追加した問い 1');
  expect(digest).toContain('- 期間内に本人が追加した問い: 1件（うち解決 0件）');
  expect(digest).toContain(`未解決: ${QUESTION}`);
  expect(await buildHistory(config, 'side')).toContain('本人が追加した問い 1');
  expect(await context(config, 'side')).toContain(QUESTION);
  const hashOf = async (id: string) => (await readProjectCatalog(vault)).find(p => p.id === id)!.hash;
  await mergeProjects(config, { fromId: 'side', intoId: 'hub', fromHash: await hashOf('side'), intoHash: await hashOf('hub'), source: 'cli' });
  await rebuildNow(config, 'hub');
  expect((await items('hub')).filter(i => i.section === 'open')).toMatchObject([{ text: QUESTION, label: '本人が追加した問い: ' }]);
});

test('同じ文面の次の一手は、問いにまとめず次の一手に残す。未解決はまとめる', async () => {
  const { config, items, now } = await fixture();
  await ask(config);
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: new Date().toISOString(), text: `## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] ${QUESTION}\n## 未解決\n- ${QUESTION}` });
  await organize(config, new MockLlm());
  const sections = async () => (await items()).filter(i => !i.resolution).map(i => i.section);
  expect((await sections()).sort()).toEqual(['next', 'open']);
  expect(section(await now(), '次の一手')).toContain(QUESTION);
  const question = (await items()).find(i => i.action)!;
  await setItemResolution(config, { projectId: 'hub', itemKey: question.key, action: 'resolve', source: 'cli' });
  expect(await sections()).toEqual(['next']);
});

test('期間より前に足して残っている問いは、ふりかえりの未解決に出る。詳細の経緯では問いとして示す', async () => {
  const { config, items } = await fixture();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 20 * 86_400_000 });
  await ask(config);
  await ask(config, 'hub', '色をどうするか');
  vi.useRealTimers();
  await ask(config, 'hub', '名前をどうするか');
  const carried = async () => { const text = await buildDigest(config); return text.slice(text.indexOf('期間より前からの未解決')); };
  const digest = await carried();
  const [first] = await items();
  const detail = await itemDetail(config, 'hub', first!.key);
  expect(detail.history[0]!.label).toBe('問いとして未解決に足した');
  expect(digest).toContain('全2件');
  await setItemResolution(config, { projectId: 'hub', itemKey: first!.key, action: 'resolve', source: 'cli' });
  expect(await carried()).toContain('全1件');
});
