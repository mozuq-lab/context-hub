import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { approve } from '../src/approvals.js';
import { readReviewCandidates } from '../src/candidate-review.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { readIdeas } from '../src/idea-links.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { readNowItems, setItemResolution, type ExclusionReason, type NowItem } from '../src/item-resolutions.js';
import { addDays, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { MockLlm } from '../src/llm.js';
import { memoBlocks } from '../src/memo-blocks.js';
import { setMemoSplit, type MemoSplitPart } from '../src/memo-split-actions.js';
import { memoSplitPath, readMemoSplitState } from '../src/memo-splits.js';
import { organize } from '../src/organize.js';
import { setRecordRevisit } from '../src/record-revisits.js';
import { setReferenceMark } from '../src/reference-marks.js';
import { hash } from '../src/storage.js';
import type { LlmClient, OrganizeResult } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

const TOOL = '- 集約ツールの配布方法を相談する', SITE = '- 店のサイトの写真を差し替える', CHAT = 'きょうは寒かった';
const TEXT = `打ち合わせのあと\n${TOOL}\n${SITE}\n\n${CHAT}`;
const at = (text: string, part: string) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });
const result = (extra: Partial<OrganizeResult> = {}): OrganizeResult => ({ category: 'unclassified', summary: '要約', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, ...extra } as OrganizeResult);
const open = (...texts: string[]) => ({ current: [], next: [], open: texts.map(text => ({ text, status: 'unverified' as const })) });
/** 2つのプロジェクトの話が混ざったメモを1件整理した状態。 */
async function fixture(cands = [{ id: 'hub', confidence: 0.9 }, { id: 'shop', confidence: 0.8 }], projects = ['hub', 'shop']) {
  const { config, vault } = await workflowSetup(roots);
  if (projects.includes('hub')) await addProject(config, { id: 'hub', title: '集約ツール' });
  if (projects.includes('shop')) await addProject(config, { id: 'shop', title: '店のサイト' });
  const { inputId } = await capture(config, { source: 'quickadd', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text: TEXT });
  await organize(config, new MockLlm([result({ summary: '配布と写真の話', project_candidates: cands, extracted: open('配布方法を相談する', '写真を差し替える') })]));
  const items = async (id: string): Promise<NowItem[]> => (await readNowItems(vault, id))?.items ?? [];
  const split = (ev: string, parts: MemoSplitPart[] = [{ ...at(TEXT, TOOL), project: 'hub' }, { ...at(TEXT, SITE), project: 'shop' }]) => setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(TEXT), parts, source: 'cli', sourceEventId: ev });
  const organizeParts = () => organize(config, new MockLlm([result({ summary: '配布', project_candidates: [{ id: 'hub', confidence: 0.9 }], extracted: open('配布方法を相談する') }), result({ summary: '写真', project_candidates: [{ id: 'shop', confidence: 0.9 }], extracted: open('写真を差し替える') })]));
  const undo = async (ev: string) => setMemoSplit(config, { action: 'undo', inputId, splitId: (await readMemoSplitState(vault)).splits.get(inputId)!.id, source: 'cli', sourceEventId: ev });
  return { config, vault, inputId, items, split, organizeParts, undo };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const TOOL_ITEM = '配布方法を相談する', SITE_ITEM = '写真を差し替える';
/** 項目の文→状態（resolvedか外した理由か、残っていればopen）と期日。 */
const show = (list: NowItem[]) => Object.fromEntries(list.map(i => [i.text, [i.resolution === null ? 'open' : i.resolution.reason ?? 'resolved', ...(i.schedule?.due ? [i.schedule.due] : [])].join(' ')]));
const keyOf = async (f: Fixture, project: string, text: string) => (await f.items(project)).find(i => i.text === text)!.key;
const resolve = async (f: Fixture, project: string, text: string) => setItemResolution(f.config, { projectId: project, itemKey: await keyOf(f, project, text), action: 'resolve', source: 'cli' });
const exclude = async (f: Fixture, project: string, text: string, reason: ExclusionReason) => setItemResolution(f.config, { projectId: project, itemKey: await keyOf(f, project, text), action: 'exclude', reason, source: 'cli' });
const due = async (f: Fixture, project: string, text: string, date: string | null) => setItemSchedule(f.config, { projectId: project, itemKey: await keyOf(f, project, text), due: date, reviewAfter: null, source: 'cli' });

test('分ける→やめる→また分けても、1回目の間に付けた完了・期日・行動への引き取りが残る', async () => {
  const f = await fixture(); await f.split('1'); await f.organizeParts();
  await resolve(f, 'shop', SITE_ITEM);
  const row = (await f.items('hub'))[0]!;
  await capture(f.config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T11:00:00+09:00', text: '山田さんに電話する', meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: row.key } });
  expect(show(await f.items('hub'))).toEqual({ 山田さんに電話する: 'open' });
  await f.undo('u');
  expect(show(await f.items('shop'))).toMatchObject({ [SITE_ITEM]: 'resolved' });
  expect(show(await f.items('hub'))).not.toHaveProperty(TOOL_ITEM);
  await f.split('2'); await f.organizeParts();
  expect(show(await f.items('shop'))).toEqual({ [SITE_ITEM]: 'resolved' });
  expect(show(await f.items('hub'))).toEqual({ 山田さんに電話する: 'open' });
});

test('「別のプロジェクトの話」「もう古い」は、もともと載っていた別のプロジェクトの項目へ移らない', async () => {
  for (const explicit of [true, false]) {
    const f = await fixture(); await exclude(f, 'hub', SITE_ITEM, 'wrong-project');
    await f.split('1', explicit ? undefined : [at(TEXT, TOOL), at(TEXT, SITE)]); await f.organizeParts();
    expect(show(await f.items('shop'))).toEqual({ [SITE_ITEM]: 'open' });
    expect(show(await f.items('hub'))).toEqual({ [TOOL_ITEM]: 'open' });
  }
  const f = await fixture(); await exclude(f, 'hub', SITE_ITEM, 'outdated');
  await f.split('1'); await f.organizeParts();
  expect(show(await f.items('shop'))).toEqual({ [SITE_ITEM]: 'open' });
});

test('片方のプロジェクトで付けて外した期日が、もう片方の期日を消さない', async () => {
  const f = await fixture();
  await due(f, 'shop', SITE_ITEM, '2030-01-10'); await due(f, 'hub', SITE_ITEM, '2031-01-10'); await due(f, 'hub', SITE_ITEM, null);
  await f.split('1'); await f.organizeParts();
  expect(show(await f.items('shop'))).toEqual({ [SITE_ITEM]: 'open 2030-01-10' });
});

test('整理の後で関連付けたプロジェクトの項目の印も、分ける・やめるで引き継ぐ', async () => {
  const f = await fixture([], ['hub']);
  await addProject(f.config, { id: 'shop', title: '店のサイト' });
  await organize(f.config, new MockLlm());
  expect(Object.keys(show(await f.items('shop')))).toContain(SITE_ITEM);
  await f.split('1'); await f.organizeParts();
  await due(f, 'shop', SITE_ITEM, '2030-02-20'); await resolve(f, 'hub', TOOL_ITEM);
  await f.undo('u');
  expect(show(await f.items('shop'))[SITE_ITEM]).toBe('open 2030-02-20');
  expect(show(await f.items('hub'))[TOOL_ITEM]).toBe('resolved');
});

test('読み直しで変わった項目の印も、分ける・やめるで引き継ぐ', async () => {
  const f = await fixture([{ id: 'hub', confidence: 0.9 }]), changed = '写真を新しくする', hub = [{ id: 'hub', confidence: 0.9 }];
  await exclude(f, 'hub', SITE_ITEM, 'misread');
  await organize(f.config, new MockLlm([result({ summary: 'x', project_candidates: hub, extracted: open(TOOL_ITEM, changed) })]));
  expect(show(await f.items('hub'))).toHaveProperty(changed);
  await f.split('1', [{ ...at(TEXT, SITE), project: 'hub' }]);
  await organize(f.config, new MockLlm([result({ summary: '写真', project_candidates: hub, extracted: open(changed) })]));
  await resolve(f, 'hub', changed);
  await f.undo('u');
  expect(show(await f.items('hub'))[changed]).toBe('resolved');
});

test('整理を待っている間に分けた・やめたメモからは、アイデアを書かない', async () => {
  const text = 'いつか料理の本を書きたい\n\n棚を作るのも面白そう', book = 'いつか料理の本を書きたい', shelf = '棚を作るのも面白そう';
  const setup = async () => { const { config, vault } = await workflowSetup(roots); return { config, vault, inputId: (await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text })).inputId }; };
  /** モデルの応答を待つ間に、1回だけ操作をはさむ。 */
  const during = (mock: MockLlm, act: () => Promise<unknown>): LlmClient => { let done = false; return { complete: async (p, o) => { if (!done) { done = true; await act(); } return mock.complete(p, o); } }; };
  const splitting = (inputId: string, parts: MemoSplitPart[]) => ({ action: 'split' as const, inputId, textInputId: inputId, textHash: hash(text), parts, source: 'cli', sourceEventId: 's' });
  const a = await setup();
  let partIds: string[] = [];
  await organize(a.config, during(new MockLlm([result({ category: 'idea', summary: '本と棚' })]), async () => { partIds = (await setMemoSplit(a.config, splitting(a.inputId, [at(text, book), at(text, shelf)]))).partIds!; }));
  await organize(a.config, new MockLlm([result({ category: 'idea', summary: '本' }), result({ category: 'idea', summary: '棚' })]));
  expect((await readIdeas(a.vault)).map(i => i.id.slice(5)).sort()).toEqual(partIds.map(id => id.slice(3)).sort());

  const b = await setup();
  await organize(b.config, new MockLlm([result({ category: 'idea', summary: '本と棚' })]));
  const split = await setMemoSplit(b.config, splitting(b.inputId, [at(text, book)]));
  await organize(b.config, during(new MockLlm([result({ category: 'idea', summary: '本' })]), () => setMemoSplit(b.config, { action: 'undo', inputId: b.inputId, splitId: split.splitId, source: 'cli', sourceEventId: 'u' })));
  expect((await readIdeas(b.vault)).map(i => i.id.slice(5))).toEqual([b.inputId.slice(3)]);
});

test('分けた元のメモの「また読む日」は、記録が見つからないとせずに読み返せる', async () => {
  const f = await fixture(), today = todayIn(f.config.timezone);
  await setRecordRevisit(f.config, { inputId: f.inputId, on: addDays(today, 1), source: 'cli' });
  await f.split('1');
  await rebuildDashboard(f.config, { now: new Date(Date.now() + 2 * 86_400_000) });
  const home = (await f.vault.read('HOME.md'))!;
  expect(home).toContain('## 今日読み返す（1件）');
  expect(home).not.toContain('元の記録が見つからない予約');
});

test('分けたメモの原文がなければ、doctorとHOMEで示す', async () => {
  const f = await fixture(), done = await f.split('1'); await f.organizeParts();
  expect((await doctor(f.config)).issues).toEqual([]);
  await rm(`${f.config.vaultPath}/${(await readInputs(f.config)).find(i => i.id === done.partIds![0])!.path}`);
  expect((await doctor(f.config)).issues.join('\n')).toContain(memoSplitPath(done.splitId));
  await rebuildDashboard(f.config);
  expect(await f.vault.read('HOME.md')).toContain(`[話ごとに分けたメモの原文が見つかりません](${memoSplitPath(done.splitId)})`);
});

test('本人が判断した候補と同じ内容は、分けたメモの整理で出直しても確認待ちにしない', async () => {
  const { config } = await workflowSetup(roots), rule = '配色は青で統一すると決めた。今後の画面も同じにする。', text = `${rule}\n\n別件で棚を買う`;
  const { inputId } = await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text });
  const candidate = result({ knowledge_candidate: { kind: 'decision', claim: '配色は青で統一する', rationale: '本人が決めた' } });
  await organize(config, new MockLlm([candidate]));
  const [found] = await readReviewCandidates(config);
  await approve(config, found!.id, found!.candidateHash, { scope: 'global' });
  await setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(text), parts: [at(text, rule)], source: 'cli', sourceEventId: 's' });
  await organize(config, new MockLlm([candidate]));
  expect((await readReviewCandidates(config)).map(c => [c.id, c.status])).toEqual([[found!.id, 'approved']]);
});

test('分けている元のメモを資料にする依頼は断り、「先に済ませること」は分けた先の項目を指し直す', async () => {
  const f = await fixture();
  await addProject(f.config, { id: 'zed', title: '配る準備' });
  await capture(f.config, { source: 'cli', kind: 'action', project: 'zed', occurredAt: '2026-11-02T11:00:00+09:00', text: '配る' });
  await setItemBlocks(f.config, { projectId: 'zed', itemKey: await keyOf(f, 'zed', '配る'), after: [{ projectId: 'hub', itemKey: await keyOf(f, 'hub', TOOL_ITEM) }], source: 'cli' });
  const target = async () => (await f.items('zed')).find(i => i.text === '配る')!.after!.items[0]!.item_key;
  await f.split('1'); await f.organizeParts();
  expect(await target()).toBe(await keyOf(f, 'hub', TOOL_ITEM));
  await expect(setReferenceMark(f.config, { inputId: f.inputId, action: 'add', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'reference-refused', cause: 'split' } });
  await f.undo('u');
  expect(await target()).toBe(await keyOf(f, 'hub', TOOL_ITEM));
});

test('秘密情報らしい文字列の途中では分けられない', async () => {
  const { config } = await workflowSetup(roots);
  const body = randomBytes(600).toString('base64').match(/.{1,64}/g)!.join('\n'), text = `鍵のメモ\n\n-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\n${body}\n-----END RSA PRIVATE KEY-----\n\n別の話`;
  const { inputId } = await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text });
  const blocks = memoBlocks(text), split = (parts: MemoSplitPart[]) => setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(text), parts, source: 'cli', sourceEventId: 's' });
  expect(blocks).toHaveLength(4);
  await expect(split([{ start: blocks[2]!.start, end: blocks[2]!.end }])).rejects.toMatchObject({ reason: { cause: 'secret' } });
  expect((await split([{ start: blocks[3]!.start, end: blocks[3]!.end }])).partIds).toHaveLength(1);
});
