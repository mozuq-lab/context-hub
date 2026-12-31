import { afterEach, expect, test } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { buildDigest } from '../src/digest.js';
import { buildHistory } from '../src/history.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { find, pending, context } from '../src/retrieve.js';
import { mergeProjects } from '../src/project-merges.js';
import { itemKey, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { setItemSchedule, completeOccurrence, readItemSchedules } from '../src/item-schedules.js';
import { readItemEfforts, setItemEffort } from '../src/item-efforts.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { setItemProgress } from '../src/item-progress.js';
import { hash } from '../src/storage.js';
import { CALENDAR_PATH } from '../src/calendar.js';
import type { LlmClient, OrganizeResult } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

/** 呼び出し回数を数えるモデル。 */
function counting(fixtures: OrganizeResult[] = []): LlmClient & { calls: number } {
  const inner = new MockLlm(fixtures), llm = { calls: 0, complete: async (prompt: string, opts: Parameters<LlmClient['complete']>[1]) => { llm.calls++; return inner.complete(prompt, opts); } };
  return llm;
}
const summary = (next: string[], at = '2026-10-30T00:00:00Z') => ({ source: 'file', kind: 'work-summary' as const, tool: 'codex', project: 'hub', occurredAt: at, receivedAt: at, text: `## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n${next.map(t => `- [確認済み] ${t}`).join('\n')}` });
const section = (text: string, title: string) => { const i = text.indexOf(`# ${title}`), j = text.indexOf('\n# ', i + 1); return text.slice(i, j < 0 ? undefined : j); };
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  return { config, vault, now: async () => (await vault.read('10_projects/hub/NOW.md'))! };
}

test('受付ファイルで追加した行動は、モデルを呼ばずに本人の言葉のままNOWの次の一手と項目一覧に載り、新しい作業要約の後も残る', async () => {
  const { config, vault, now } = await fixture();
  await packet(config, { kind: 'action', project: 'hub', source: 'flutter-mac' }, '見積もりを依頼する');
  const llm = counting();
  const run = await runCycle(config, llm);
  expect(run.intake.accepted).toBe(1);
  expect(llm.calls).toBe(0);
  const [input] = await readInputs(config);
  expect(input).toMatchObject({ kind: 'action', project: 'hub', origin: 'user-note', text: '見積もりを依頼する' });
  expect((await readIntakeReceipts(config))[0]!.result).toMatchObject({ inputId: input!.id, deduped: false });
  expect(await vault.read(`90_system/receipts/${input!.id}.json`)).toBeUndefined();
  expect(section(await now(), '次の一手')).toContain(`- 本人が追加: 見積もりを依頼する [${input!.id}]`);
  expect(section(await now(), '次の一手')).toContain('本人が追加した行動]');
  const key = itemKey('hub', 'next', input!.id, '見積もりを依頼する');
  expect((await readNowItems(vault, 'hub'))!.items).toEqual([{ key, section: 'next', label: '本人が追加: ', text: '見積もりを依頼する', input_id: input!.id, resolution: null, schedule: null, action: {} }]);
  // HOMEの次の一手にも載り、整理待ちには数えない。
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('  - 本人が追加: 見積もりを依頼する');
  expect(home).toContain('整理待ち 0件');
  expect(home).toContain(`[${input!.id}](${input!.path}): 本人が追加した行動（整理しません）`);

  // 新しい作業要約が届いても、本人が追加した行動は外さず、作業要約の次の一手より前に並べる。
  await capture(config, summary(['利用者に見せる']));
  await organize(config, llm);
  expect(llm.calls).toBe(1);
  const next = section(await now(), '次の一手');
  expect(next.indexOf('本人が追加: 見積もりを依頼する')).toBeGreaterThan(0);
  expect(next.indexOf('本人が追加: 見積もりを依頼する')).toBeLessThan(next.indexOf('- 利用者に見せる'));
  await capture(config, summary(['名前を決める'], '2026-11-01T00:00:00Z'));
  await organize(config, llm);
  expect(section(await now(), '次の一手')).toContain('本人が追加: 見積もりを依頼する');
  expect(section(await now(), '次の一手')).not.toContain('利用者に見せる');
  // 次のcycleでも整理の対象にしない（モデルを呼ぶのは、まだ見せていない行がある置き場の似た行の判定の1回だけ）。
  const cycled = await runCycle(config, llm);
  expect(cycled.organize.processed).toBe(0);
  expect(cycled.dedupe).toMatchObject({ ran: true, scopes: 1 });
  expect(llm.calls).toBe(3);
  await runCycle(config, llm);
  expect(llm.calls).toBe(3);
});

test('追加した行動に、完了報告・未解決へ戻す・誤りとして外す・期日と見直す日が既存の操作のまま使える', async () => {
  const { config, vault, now } = await fixture();
  const added = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', text: '請求書を送る' });
  const key = itemKey('hub', 'next', added.inputId, '請求書を送る');
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-12-01', reviewAfter: null, source: 'cli' });
  expect(section(await now(), '次の一手')).toContain('請求書を送る');
  expect(section(await now(), '次の一手')).toContain('— 期日 2026-12-01');
  const done = await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', source: 'cli' });
  expect(section(await now(), '次の一手')).toContain('残っている次の一手はありません（完了報告済み）');
  expect(await now()).toContain(`- 完了: 本人が追加: 請求書を送る [${added.inputId}]`);
  expect(await now()).toContain(done.resolutionId);
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'reopen', source: 'cli' });
  expect(section(await now(), '次の一手')).toContain('本人が追加: 請求書を送る');
  // 行動はAIの読み取りではないため、読み違い・別のプロジェクトの話としては外せない（その例をモデルへ渡さない）。
  for (const reason of ['misread', 'wrong-project'] as const) await expect(setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'exclude', reason, source: 'cli' })).rejects.toThrow('もう古い');
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'exclude', reason: 'outdated', note: '別の方法にした', source: 'cli' });
  expect(section(await now(), '次の一手')).not.toContain('請求書を送る');
  expect(await now()).toContain('# 誤りとして外した項目（本人報告）\n');
  expect(await now()).toContain('- 本人が追加: 請求書を送る');
  expect((await readNowItems(vault, 'hub'))!.items[0]!.resolution).toMatchObject({ action: 'exclude', reason: 'outdated', note: '別の方法にした' });
});

test('AIの提案と作業要約の次の一手を行動にすると、元の行へのリンクを残して元の欄に二重に並べない', async () => {
  const { config, vault, now } = await fixture();
  const memoResult: OrganizeResult = { category: 'task', summary: '見積もりを取る', project_candidates: [], next_action_suggestions: ['業者を3社選ぶ', '予算を決める'], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '引っ越しの見積もりを取る' });
  await organize(config, new MockLlm([memoResult]));
  const work = await capture(config, summary(['利用者に見せる', '名前を決める']));
  await organize(config, new MockLlm());
  expect(section(await now(), '提案')).toContain('AI提案: 業者を3社選ぶ');
  const aiKey = itemKey('hub', 'next', work.inputId, '名前を決める');
  // 提案は文面を直してから行動にできる。元の行は入力IDと直す前の本文で指す。
  const fromProposal = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '業者を3社選んで連絡する', meta: { action_from_input: memo.inputId, action_from_text: '業者を3社選ぶ' } });
  const fromNext = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T01:00:00Z', text: '名前を決める', meta: { action_from_input: work.inputId, action_from_text: '名前を決める', action_from_key: aiKey } });
  const text = await now();
  expect(section(text, '提案')).not.toContain('業者を3社選ぶ');
  expect(section(text, '提案')).toContain('AI提案: 予算を決める');
  expect(section(text, '次の一手')).toContain('本人が追加: 業者を3社選んで連絡する');
  expect(section(text, '次の一手')).toContain('本人が追加: 名前を決める');
  expect(section(text, '次の一手').match(/名前を決める/g)).toHaveLength(1);
  expect(section(text, '次の一手')).toContain('- 利用者に見せる');
  const items = (await readNowItems(vault, 'hub'))!.items;
  expect(items.map(i => i.key)).not.toContain(aiKey);
  expect(items.find(i => i.input_id === fromProposal.inputId)!.action).toEqual({ from: { input_id: memo.inputId, text: '業者を3社選ぶ' } });
  expect(items.find(i => i.input_id === fromNext.inputId)!.action).toEqual({ from: { input_id: work.inputId, text: '名前を決める', key: aiKey } });
  // 元のメモ・作業要約と処理記録は書き換えない。
  expect((await readInputs(config)).find(i => i.id === memo.inputId)!.text).toBe('引っ越しの見積もりを取る');
});

test('同じメモの同じ文面が提案と未解決の両方に出るときは未解決の1行にまとめ、その行を行動にすると印も引き継いで欄から外す', async () => {
  const { config, vault, now } = await fixture();
  // 短いメモをAIがタスクと読み、同じ文面を未確認の次の一手としても抜き出した（実際に起きた形）。
  const memoResult: OrganizeResult = { category: 'task', summary: 'ビオレを買う。', project_candidates: [], next_action_suggestions: ['詰め替えを選ぶ'], extracted: { current: [], next: [{ text: 'ビオレを買う。', status: 'unverified' }], open: [{ text: '詰め替えにするか', status: 'unverified' }] }, knowledge_candidate: null, new_project_hint: null };
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: 'ビオレを買う。' });
  await organize(config, new MockLlm([memoResult]));
  let text = await now();
  expect(text.match(/ビオレを買う。/g)).toHaveLength(1);
  expect(section(text, '提案')).not.toContain('ビオレを買う。');
  expect(section(text, '未解決')).toContain('未確認: ビオレを買う。');
  // 文面の違う提案・未解決はそのまま残す。
  expect(section(text, '提案')).toContain('AI提案: 詰め替えを選ぶ');
  expect(section(text, '未解決')).toContain('未解決: 詰め替えにするか');
  const key = itemKey('hub', 'open', memo.inputId, 'ビオレを買う。');
  expect((await readNowItems(vault, 'hub'))!.items.map(i => i.key)).toContain(key);
  // 未解決の行にも期日を付けられ、その行を「やることに確定」すると期日を行動へ写し、未解決から外す。
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-12-10', reviewAfter: null, source: 'cli' });
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: 'ビオレを買う。', meta: { action_from_input: memo.inputId, action_from_text: 'ビオレを買う。', action_from_key: key } });
  text = await now();
  expect(text.match(/ビオレを買う。/g)).toHaveLength(1);
  expect(section(text, '次の一手')).toContain('本人が追加: ビオレを買う。');
  expect(section(text, '次の一手')).toContain('期日 2026-12-10');
  const items = (await readNowItems(vault, 'hub'))!.items;
  expect(items.filter(i => i.text === 'ビオレを買う。').map(i => [i.section, i.input_id])).toEqual([['next', action.inputId]]);
});

test('前の版で提案の行を行動にした後に残った未解決の写しは、本人が何もしていなければ外し、印を付けていれば残す', async () => {
  const { config, vault, now } = await fixture();
  const memoResult: OrganizeResult = { category: 'task', summary: 'ビオレを買う。', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [{ text: 'ビオレを買う。', status: 'unverified' }, { text: '洗剤を買う。', status: 'unverified' }, { text: '石けんを買う。', status: 'unverified' }], open: [] }, knowledge_candidate: null, new_project_hint: null };
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: 'ビオレを買う。洗剤を買う。石けんを買う。' });
  await organize(config, new MockLlm([memoResult]));
  // 洗剤の行には期日を付け、石けんの行はほかの項目の「先に済ませること」に指させておく。
  await setItemSchedule(config, { projectId: 'hub', itemKey: itemKey('hub', 'open', memo.inputId, '洗剤を買う。'), due: '2026-12-10', reviewAfter: null, source: 'cli' });
  const other = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T01:00:00Z', text: '風呂を掃除する' });
  await setItemBlocks(config, { projectId: 'hub', itemKey: itemKey('hub', 'next', other.inputId, '風呂を掃除する'), after: [{ projectId: 'hub', itemKey: itemKey('hub', 'open', memo.inputId, '石けんを買う。') }], source: 'cli' });
  // 提案の行（キーなし）から引き取った行動（前の版の本体で、提案と未解決の両方に出ていたころの操作）。
  for (const [at, t] of [['2026-11-03T00:00:00Z', 'ビオレを買う。'], ['2026-11-03T01:00:00Z', '洗剤を買う。'], ['2026-11-03T02:00:00Z', '石けんを買う。']]) await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: at, text: t, meta: { action_from_input: memo.inputId, action_from_text: t } });
  const text = await now();
  expect(section(text, '未解決')).not.toContain('ビオレを買う。');
  expect(section(text, '未解決')).toContain('未確認: 洗剤を買う。');
  expect(section(text, '未解決')).toContain('未確認: 石けんを買う。');
  const items = (await readNowItems(vault, 'hub'))!.items;
  expect(items.map(i => i.key)).not.toContain(itemKey('hub', 'open', memo.inputId, 'ビオレを買う。'));
  expect(items.map(i => i.key)).toContain(itemKey('hub', 'open', memo.inputId, '洗剤を買う。'));
});

test('ふりかえりの持ち越しの未解決にも、行動にした行と同じメモ・同じ文面の行を数えない', async () => {
  const { config } = await fixture();
  const memoResult: OrganizeResult = { category: 'question', summary: 'どの色にするか', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [{ text: '置き場所を決める', status: 'unverified' }] }, knowledge_candidate: null, new_project_hint: null };
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: 'どの色にするか。置き場所も。' });
  await organize(config, new MockLlm([memoResult]));
  // 短いメモなので、問いの行は本人の言葉（メモの本文）になる。期間内に動きのあったプロジェクトだけが持ち越しを示すので、関係のない行動を足しておく。
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '別の用事' });
  const carried = async () => { const text = await buildDigest(config, { now: new Date(Date.now() + 60_000) }); return text.slice(text.indexOf('### [集約ツール]'), text.indexOf('## 確認待ちの候補')); };
  expect(await carried()).toContain('どの色にするか');
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '色を決める', meta: { action_from_input: memo.inputId, action_from_text: 'どの色にするか。置き場所も。', action_from_key: itemKey('hub', 'open', memo.inputId, 'どの色にするか。置き場所も。') } });
  expect(await carried()).not.toContain('どの色にするか');
  expect(await carried()).toContain('置き場所を決める');
});

test('提案の欄に同じ文面がなければ、未確認の次の一手は未解決に残す', async () => {
  const { config, vault, now } = await fixture();
  // 作業要約より古いタスクのメモは提案に出ないので、未解決の行が唯一の写しになる。外さない。
  const memoResult: OrganizeResult = { category: 'task', summary: '見積もりを取る', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [{ text: '見積もりを取る', status: 'unverified' }], open: [] }, knowledge_candidate: null, new_project_hint: null };
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-10-29T00:00:00Z', text: '見積もりを取る' });
  await organize(config, new MockLlm([memoResult]));
  await capture(config, summary(['利用者に見せる']));
  await organize(config, new MockLlm());
  const text = await now();
  expect(section(text, '提案')).not.toContain('見積もりを取る');
  expect(section(text, '未解決')).toContain('未確認: 見積もりを取る');
  expect((await readNowItems(vault, 'hub'))!.items.map(i => i.key)).toContain(itemKey('hub', 'open', memo.inputId, '見積もりを取る'));
});

test('行動の文面を直すと元の文面は残り、NOWは直した文面になり、付けた日付を引き継ぐ', async () => {
  const { config, vault, now } = await fixture();
  const added = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', text: '請求書を送る' });
  const before = (await vault.read(added.path))!;
  await setItemSchedule(config, { projectId: 'hub', itemKey: itemKey('hub', 'next', added.inputId, '請求書を送る'), due: '2026-12-01', reviewAfter: null, source: 'cli' });
  await expect(correctInput(config, added.inputId, { source: 'cli', occurredAt: '2026-11-02T00:00:00Z', text: '請求書を送る\n控えも取る' })).rejects.toThrow('1行');
  const fixed = await correctInput(config, added.inputId, { source: 'cli', occurredAt: '2026-11-02T00:00:00Z', text: '請求書と見積書を送る' });
  expect(await vault.read(added.path)).toBe(before);
  const next = section(await now(), '次の一手');
  expect(next).toContain('本人が追加: 請求書と見積書を送る');
  expect(next).not.toContain('本人が追加: 請求書を送る');
  expect(next).toContain(`訂正反映済み: [${added.inputId}]`);
  expect(next).toContain(fixed.inputId);
  expect(next).toContain('— 期日 2026-12-01');
  const item = (await readNowItems(vault, 'hub'))!.items[0]!;
  expect(item).toMatchObject({ key: itemKey('hub', 'next', added.inputId, '請求書と見積書を送る'), text: '請求書と見積書を送る', input_id: added.inputId, schedule: { due: '2026-12-01' } });
  // 日付は引き継いだので、HOMEの付け直しには出さない。直した行動もモデルで整理しない。
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('日付を付け直す項目');
  const llm = counting();
  expect((await organize(config, llm)).processed).toBe(0);
  expect(llm.calls).toBe(0);
  // 直した行動を完了にしても、直す前の文面に付けた日付の付け直しを求めない。
  await setItemResolution(config, { projectId: 'hub', itemKey: item.key, action: 'resolve', source: 'cli' });
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('日付を付け直す項目');
  // ファイルから渡した文面の末尾の改行1つは含めない。
  await setItemResolution(config, { projectId: 'hub', itemKey: item.key, action: 'reopen', source: 'cli' });
  await correctInput(config, fixed.inputId, { source: 'cli', occurredAt: '2026-11-03T00:00:00Z', text: '請求書だけ送る\n' });
  expect(section(await now(), '次の一手')).toContain('本人が追加: 請求書だけ送る [');
});

test('行動の文面・プロジェクト・元の行の参照を検証し、統合済みのプロジェクトには追加しない', async () => {
  const { config } = await fixture();
  const base = { source: 'cli', kind: 'action' as const, occurredAt: '2026-11-01T00:00:00Z' };
  await expect(capture(config, { ...base, project: 'hub', text: 'あ'.repeat(201) })).rejects.toThrow('200文字以内');
  await expect(capture(config, { ...base, project: 'hub', text: '一行目\n二行目' })).rejects.toThrow('1行');
  await expect(capture(config, { ...base, project: 'hub', text: ' 前に空白' })).rejects.toThrow('空白');
  // 行区切り・段落区切りと、文字の向きを変える制御も1行の文面に含めない。
  for (const c of ['\u2028', '\u2029', '\u202E', '\u2066']) await expect(capture(config, { ...base, project: 'hub', text: `送る${c}受け取る` })).rejects.toThrow('1行');
  await expect(capture(config, { ...base, project: 'hub', text: '送る', tool: 'codex' })).rejects.toThrow('作業ツール');
  // 行動は出来事の記録ではないため、出来事の日付は付けられない。
  await expect(capture(config, { ...base, project: 'hub', text: '送る', happenedOn: '2026-10-30' })).rejects.toThrow('出来事の日付');
  await expect(capture(config, { ...base, project: 'hub', text: '送る', meta: { action_from_input: 'IN-x', action_from_text: '送る' } })).rejects.toThrow('元の行の参照');
  await expect(capture(config, { ...base, project: 'hub', text: '送る', meta: { session: 'x' } })).rejects.toThrow('元の行の参照');
  await expect(capture(config, { ...base, project: 'missing', text: '送る' })).rejects.toThrow('指定プロジェクトがありません');
  expect(await readInputs(config)).toHaveLength(0);
  await addProject(config, { id: 'old', title: '旧ツール' });
  const projectHash = async (id: string) => hash(await readFile(join(config.vaultPath, `10_projects/${id}/project.md`), 'utf8'));
  await mergeProjects(config, { fromId: 'old', intoId: 'hub', fromHash: await projectHash('old'), intoHash: await projectHash('hub'), source: 'cli' });
  await expect(capture(config, { ...base, project: 'old', text: '送る' })).rejects.toThrow('統合');
  // 受付ファイルの不正な行動は、受け付けずに理由を記録する。
  await packet(config, { kind: 'action', project: 'hub' }, '請求書を送る\n領収書も');
  expect((await ingest(config)).accepted).toBe(0);
});

test('統合元へ先に追加した行動は統合先のNOWに載る', async () => {
  const { config, vault } = await fixture();
  await addProject(config, { id: 'old', title: '旧ツール' });
  const added = await capture(config, { source: 'cli', kind: 'action', project: 'old', occurredAt: '2026-11-01T00:00:00Z', text: '移行の手順を書く' });
  const projectHash = async (id: string) => hash(await readFile(join(config.vaultPath, `10_projects/${id}/project.md`), 'utf8'));
  await mergeProjects(config, { fromId: 'old', intoId: 'hub', fromHash: await projectHash('old'), intoHash: await projectHash('hub'), source: 'cli' });
  const items = (await readNowItems(vault, 'hub'))!.items;
  expect(items).toEqual([expect.objectContaining({ key: itemKey('hub', 'next', added.inputId, '移行の手順を書く'), label: '本人が追加: ', action: {} })]);
});

test('ふりかえり・経緯・検索・未整理の一覧・contextに、行動を整理待ちのメモと分けて反映する', async () => {
  const { config } = await fixture();
  const at = new Date().toISOString();
  const added = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: at, text: '請求書を送る' });
  const other = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: at, text: '見積書を送る' });
  await setItemResolution(config, { projectId: 'hub', itemKey: itemKey('hub', 'next', other.inputId, '見積書を送る'), action: 'resolve', source: 'cli' });
  const digest = await buildDigest(config);
  expect(digest).toContain('整理待ち 0 / 整理失敗 0 / 本人が追加した行動 2）');
  expect(digest).toContain('- 新しい入力: 2件（作業要約 0 / メモ 0 / 行動 2）');
  expect(digest).toContain('- 期間内に本人が追加した行動: 2件（うち完了 1件）');
  expect(digest).toContain('  - 完了: 見積書を送る');
  expect(digest).toContain('  - 未完了: 請求書を送る');
  expect(digest).toContain('本人が追加した行動: 請求書を送る');
  expect(digest).not.toContain('（整理待ち）');
  const history = await buildHistory(config, 'hub');
  expect(history).toContain(`本人が追加した行動 [${added.inputId}]`);
  expect(history).toContain('（作業要約 0 / メモ 0 / 本人が追加した行動 2）');
  expect(history).not.toContain('（整理待ち）');
  const found = await find(config, '請求書', { kinds: ['action'] });
  expect(found).toContain(added.inputId);
  expect(await find(config, '請求書', { kinds: ['memo'] })).not.toContain(added.inputId);
  expect(await pending(config)).not.toContain(added.inputId);
  const ctx = await context(config, 'hub');
  expect(ctx).toContain('本人が追加: 請求書を送る');
  expect(ctx).toContain('## 未整理・失敗\nなし');
});

test('AIの読み取りを行動にすると、同じ行が載っているほかのプロジェクトのNOWからも外す', async () => {
  const { config, vault } = await fixture();
  await addProject(config, { id: 'web', title: 'ウェブ' });
  // プロジェクトを指定しないメモが、両方のプロジェクトの帰属候補になる。
  const memoResult: OrganizeResult = { category: 'task', summary: '問い合わせに返す', project_candidates: [{ id: 'hub', confidence: 0.9 }, { id: 'web', confidence: 0.9 }], next_action_suggestions: ['返信の下書きを書く'], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };
  const memo = await capture(config, { source: 'cli', occurredAt: '2026-11-02T00:00:00Z', text: '問い合わせに返す' });
  await organize(config, new MockLlm([memoResult]));
  const web = async () => (await vault.read('10_projects/web/NOW.md'))!;
  expect(section(await web(), '提案')).toContain('AI提案: 返信の下書きを書く');
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '返信の下書きを書く', meta: { action_from_input: memo.inputId, action_from_text: '返信の下書きを書く' } });
  expect(section(await web(), '提案')).not.toContain('返信の下書きを書く');
});

test('引き取った行の日付と繰り返しは行動の文面を直しても残り、前の文面へ戻しても古い回に戻らない', async () => {
  const { config, vault } = await fixture();
  const weekly = { unit: 'week' as const, every: 1 };
  const work = await capture(config, summary(['名前を決める']));
  await organize(config, new MockLlm());
  const aiKey = itemKey('hub', 'next', work.inputId, '名前を決める');
  await setItemSchedule(config, { projectId: 'hub', itemKey: aiKey, due: '2026-12-01', reviewAfter: null, repeat: weekly, source: 'cli' });
  const added = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '名前を決める', meta: { action_from_input: work.inputId, action_from_text: '名前を決める', action_from_key: aiKey } });
  const item = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.input_id === added.inputId)!;
  expect((await item()).schedule).toMatchObject({ due: '2026-12-01', repeat: weekly });
  // 引き取った行動の文面を直しても、元の行に付けた日付と繰り返しを引き継ぎ、付け直しを求めない。
  const fixed = await correctInput(config, added.inputId, { source: 'cli', occurredAt: '2026-11-04T00:00:00Z', text: '名前を決めて共有する' });
  expect((await item()).schedule).toMatchObject({ due: '2026-12-01', repeat: weekly });
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('日付を付け直す項目');
  // 今回を完了して次の回へ進めた後、文面を前の形へ戻しても、前の回の期日には戻らない。
  // 次の回は「今日」より後の回になるため、回の期日の日に完了したことにする（実行日に左右されないように）。
  await completeOccurrence(config, { projectId: 'hub', itemKey: (await item()).key, action: 'done', due: '2026-12-01', source: 'cli', now: new Date('2026-12-01T03:00:00Z') });
  expect((await item()).schedule).toMatchObject({ due: '2026-12-08', repeat: weekly });
  await correctInput(config, fixed.inputId, { source: 'cli', occurredAt: '2026-11-05T00:00:00Z', text: '名前を決める' });
  expect((await item()).schedule).toMatchObject({ due: '2026-12-08', repeat: weekly });
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('日付を付け直す項目');
});

test('日付を付けた行をプロジェクトを決めない行動にすると、日付は行動へ引き継ぎ、「日付を付け直す項目」に出さない', async () => {
  const { config, vault } = await fixture();
  const work = await capture(config, summary(['名前を決める', '色を決める']));
  await organize(config, new MockLlm());
  const aiKey = itemKey('hub', 'next', work.inputId, '名前を決める'), other = itemKey('hub', 'next', work.inputId, '色を決める');
  await setItemSchedule(config, { projectId: 'hub', itemKey: aiKey, due: '2026-12-01', reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: other, due: '2026-12-02', reviewAfter: null, source: 'cli' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-03T00:00:00Z', text: '名前を決める', meta: { action_from_input: work.inputId, action_from_text: '名前を決める', action_from_key: aiKey } });
  expect((await readNowItems(vault, 'hub'))!.items.map(i => i.key)).not.toContain(aiKey);
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('日付を付け直す項目');
  expect((await readNowItems(vault, '_unassigned'))!.items.find(i => i.action)!.schedule).toMatchObject({ due: '2026-12-01' });
  // 同じプロジェクトのほかの行の日付はそのまま。
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === other)!.schedule).toMatchObject({ due: '2026-12-02' });
});

test('作業要約で別のキーへ引き継がれた日付と手間の目安も、行動にした時点で行動へ写し、同じ本文の行が出直しても日付を二重に付けない', async () => {
  const { config, vault } = await fixture();
  const first = await capture(config, summary(['名前を決める']));
  await organize(config, new MockLlm());
  const k1 = itemKey('hub', 'next', first.inputId, '名前を決める');
  await setItemSchedule(config, { projectId: 'hub', itemKey: k1, due: '2026-12-01', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await setItemEffort(config, { projectId: 'hub', itemKey: k1, effort: 'hour', source: 'cli' });
  // 次の作業要約で同じ次の一手が別のキー（K2）になり、日付は本文で引き継がれている（K2の記録はない）。
  const second = await capture(config, summary(['名前を決める'], '2026-10-31T00:00:00Z'));
  await organize(config, new MockLlm());
  const k2 = itemKey('hub', 'next', second.inputId, '名前を決める');
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === k2)).toMatchObject({ schedule: { due: '2026-12-01' }, effort: 'hour' });
  const action = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-03T00:00:00Z', text: '名前を決める', meta: { action_from_input: second.inputId, action_from_text: '名前を決める', action_from_key: k2 } });
  const own = (await readNowItems(vault, '_unassigned'))!.items.find(i => i.action)!;
  expect(own).toMatchObject({ schedule: { due: '2026-12-01', repeat: { unit: 'week', every: 1 } }, effort: 'hour' });
  // 写した記録は1件ずつで、再送しても増えない。
  const copies = async () => (await readItemSchedules(vault)).records.filter(r => r.source_event_id?.startsWith(`take-over:${action.inputId}:`)).length + (await readItemEfforts(vault)).records.filter(r => r.source_event_id?.startsWith(`take-over:${action.inputId}:`)).length;
  expect(await copies()).toBe(2);
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-03T00:00:00Z', text: '名前を決める', meta: { action_from_input: second.inputId, action_from_text: '名前を決める', action_from_key: k2 } });
  expect(await copies()).toBe(2);
  await rebuildDashboard(config);
  let home = (await vault.read('HOME.md'))!;
  expect(home).not.toContain('日付を付け直す項目');
  // 同じ次の一手が新しい作業要約でまた挙がっても、元の日付は行動へ移ったので付けない（期日の欄・カレンダーに二重に出さない）。
  const third = await capture(config, summary(['名前を決める'], '2026-11-04T00:00:00Z'));
  await organize(config, new MockLlm());
  config.calendar = { enabled: true, reviewDates: false, titles: 'item' };
  const k3 = itemKey('hub', 'next', third.inputId, '名前を決める'), again = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === k3)!;
  expect(again.schedule).toBeNull();
  expect(again.effort).toBeUndefined();
  await rebuildDashboard(config);
  home = (await vault.read('HOME.md'))!;
  expect(home).not.toContain('日付を付け直す項目');
  expect((await vault.read(CALENDAR_PATH))!.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  // 行動の日付を外しても、元のプロジェクトの行には戻らない。
  await setItemSchedule(config, { projectId: '_unassigned', itemKey: own.key, due: null, reviewAfter: null, source: 'cli' });
  expect((await readNowItems(vault, '_unassigned'))!.items.find(i => i.action)!.schedule).toBeUndefined();
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === k3)!.schedule).toBeNull();
});

test('取りかかり中と「先に済ませること」も行動へ写した後は、同じ本文の行が出直しても元の行に付け直さない', async () => {
  const { config, vault } = await fixture();
  const first = await capture(config, summary(['名前を決める', '見積もりを取る']));
  await organize(config, new MockLlm());
  const k1 = itemKey('hub', 'next', first.inputId, '名前を決める'), other = itemKey('hub', 'next', first.inputId, '見積もりを取る');
  await setItemProgress(config, { projectId: 'hub', itemKey: k1, progress: { since: '2026-11-01', note: '案を3つ出した' }, source: 'cli', now: new Date('2026-11-02T00:00:00Z') });
  await setItemBlocks(config, { projectId: 'hub', itemKey: k1, after: [{ projectId: 'hub', itemKey: other }], source: 'cli' });
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '名前を決める（案を3つ）', meta: { action_from_input: first.inputId, action_from_text: '名前を決める', action_from_key: k1 } });
  const again = await capture(config, summary(['名前を決める', '見積もりを取る'], '2026-11-04T00:00:00Z'));
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const taken = items.find(i => i.key === itemKey('hub', 'next', action.inputId, '名前を決める（案を3つ）'))!, back = items.find(i => i.key === itemKey('hub', 'next', again.inputId, '名前を決める'))!;
  expect(taken.progress).toMatchObject({ since: '2026-11-01', note: '案を3つ出した' });
  expect(taken.after?.items.map(i => i.text)).toEqual(['見積もりを取る']);
  // 元の行の印は引き取られたので、AIが出し直した同じ本文の行には付かない。
  expect(back.progress ?? null).toBeNull();
  expect(back.after ?? null).toBeNull();
});

test('同じプロジェクトの行を行動にしたときも日付を写し、同じ本文の行が出直しても行動にだけ日付が付く', async () => {
  const { config, vault } = await fixture();
  const first = await capture(config, summary(['名前を決める']));
  await organize(config, new MockLlm());
  const k1 = itemKey('hub', 'next', first.inputId, '名前を決める');
  await setItemSchedule(config, { projectId: 'hub', itemKey: k1, due: '2026-12-01', reviewAfter: null, source: 'cli' });
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '名前を決める（案を3つ）', meta: { action_from_input: first.inputId, action_from_text: '名前を決める', action_from_key: k1 } });
  const again = await capture(config, summary(['名前を決める'], '2026-11-04T00:00:00Z'));
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  expect(items.find(i => i.key === itemKey('hub', 'next', action.inputId, '名前を決める（案を3つ）'))!.schedule).toMatchObject({ due: '2026-12-01' });
  expect(items.find(i => i.key === itemKey('hub', 'next', again.inputId, '名前を決める'))!.schedule).toBeNull();
});

test('もう済んでいる提案は、1回の依頼で行動として引き取って完了にし、ふりかえりの完了に数える。再送しても、戻した後は完了に戻さない', async () => {
  const { config, vault, now } = await fixture();
  const result = (over: Partial<OrganizeResult>): OrganizeResult => ({ category: 'unclassified', summary: 'メモ', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, ...over });
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '引っ越しの相談' });
  await organize(config, new MockLlm([result({ next_action_suggestions: ['業者を3社選ぶ', '予算を決める'] })]));
  // 別のメモから挙がった同じ文面の行は、代表の行（済んだ提案）にまとめてある。
  await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-11-02T01:00:00Z', text: '引っ越しの相談の続き' });
  await organize(config, new MockLlm([result({ next_action_suggestions: ['業者を3社選ぶ。'] })]));
  const meta = { action_from_input: memo.inputId, action_from_text: '業者を3社選ぶ' };
  const p = await packet(config, { kind: 'action', project: 'hub', source: 'flutter-mac', done: true, meta }, '業者を3社選ぶ');
  expect((await ingest(config)).accepted).toBe(1);
  const action = (await readInputs(config)).find(i => i.kind === 'action')!, key = itemKey('hub', 'next', action.id, '業者を3社選ぶ');
  let text = await now();
  expect(section(text, '提案')).not.toContain('業者を3社選ぶ');
  expect(section(text, '提案')).toContain('AI提案: 予算を決める');
  expect(section(text, '次の一手')).not.toContain('業者を3社選ぶ');
  expect(section(text, '解決済み・完了')).toContain('- 完了: 本人が追加: 業者を3社選ぶ');
  const items = (await readNowItems(vault, 'hub'))!;
  expect(items.items.find(i => i.key === key)).toMatchObject({ section: 'next', action: { from: { input_id: memo.inputId, text: '業者を3社選ぶ' } }, resolution: { source: 'flutter-mac' } });
  expect(items.proposals!.map(x => x.text)).toEqual(['予算を決める']);
  expect(items.folds!.map(f => f.into.key)).toEqual([key]);
  // 「やらない」と断ったものとは扱わない。
  expect(items.declined).toBeUndefined();
  // 本人が未解決へ戻した後に同じ依頼が再送されても、完了に戻さない。
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'reopen', source: 'cli' });
  expect(section(await now(), '次の一手')).toContain('本人が追加: 業者を3社選ぶ');
  const again = { source: 'flutter-mac', sourceEventId: p.requestId, kind: 'action' as const, project: 'hub', occurredAt: '2026-10-03T10:00:00Z', text: '業者を3社選ぶ', meta, done: true };
  expect(await capture(config, again)).toMatchObject({ inputId: action.id, deduped: true });
  text = await now();
  expect(section(text, '次の一手')).toContain('本人が追加: 業者を3社選ぶ');
  expect(await vault.files('90_system/item-resolutions')).toHaveLength(2);
});

test('済んだことにできるのは、いま「提案」にある行だけで、ほかの端末で引き取った行・キーのある行・期日などを添えた依頼は断る', async () => {
  const { config, vault } = await fixture();
  const memo = await capture(config, { source: 'cli', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '引っ越しの相談' });
  await organize(config, new MockLlm([{ category: 'unclassified', summary: 'メモ', project_candidates: [], next_action_suggestions: ['業者を3社選ぶ'], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null }]));
  const meta = { action_from_input: memo.inputId, action_from_text: '業者を3社選ぶ' }, base = { source: 'cli', kind: 'action' as const, project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '業者を3社選ぶ', done: true };
  await expect(capture(config, base)).rejects.toThrow('「提案」の行だけ');
  await expect(capture(config, { ...base, meta: { ...meta, action_from_key: 'a'.repeat(64) } })).rejects.toThrow('「提案」の行だけ');
  await expect(capture(config, { ...base, meta, due: '2026-12-01' })).rejects.toThrow('付けられません');
  await expect(capture(config, { ...base, kind: 'memo' })).rejects.toThrow('済んだことにできるのは行動だけ');
  await expect(capture(config, { ...base, meta: { ...meta, action_from_text: '別の文' } })).rejects.toThrow('一覧にありません');
  expect((await readInputs(config)).filter(i => i.kind === 'action')).toEqual([]);
  // 同じ受付IDで先に足していた、提案と関係のない行動は完了にしない。
  const plain = await capture(config, { ...base, done: undefined, sourceEventId: 'E-1' });
  await capture(config, { ...base, meta, sourceEventId: 'E-1' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.input_id === plain.inputId)!.resolution).toBeNull();
  // 引き取った行動を保存した後、一覧の作り直しの前に止まっていても（一覧にはまだ提案が残っている）、ほかの端末の依頼で二重に完了にしない。
  const listed = (await vault.read('90_system/now-items/hub.json'))!;
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '業者を3社選ぶ', meta });
  await vault.write('90_system/now-items/hub.json', listed);
  const late = await packet(config, { kind: 'action', project: 'hub', source: 'flutter-mac', done: true, meta }, '業者を3社選ぶ');
  await ingest(config);
  expect(JSON.parse((await vault.read(`90_system/intake-errors/${hash(late.path)}.json`))!)).toMatchObject({ status: 'error', reason: { code: 'item-missing' } });
  expect((await readInputs(config)).filter(i => i.kind === 'action')).toHaveLength(2);
  expect(await vault.files('90_system/item-resolutions')).toEqual([]);
});
