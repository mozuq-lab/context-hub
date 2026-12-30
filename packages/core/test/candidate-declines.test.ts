import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildDigest } from '../src/digest.js';
import { buildHistory } from '../src/history.js';
import { buildItemFlow } from '../src/item-flow.js';
import { doctor } from '../src/doctor.js';
import { correctInput } from '../src/corrections.js';
import { UNASSIGNED_SCOPE, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { moveAction } from '../src/action-moves.js';
import { setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemSomeday } from '../src/item-somedays.js';
import { unfoldItem } from '../src/item-folds.js';
import { DECLINED_LISTED_MAX } from '../src/candidate-decline-fields.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { setMemoSplit } from '../src/memo-split-actions.js';
import { proposalFoldKey } from '../src/item-folds.js';
import { CANDIDATE_DECLINES_MAX, CandidateDeclineError, allDeclined, declineCandidates, readCandidateDeclines, type CandidateTarget } from '../src/candidate-declines.js';
import { hash } from '../src/storage.js';
import type { HubConfig, LlmClient, OrganizeResult } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const result = (extra: Partial<OrganizeResult> = {}): OrganizeResult => ({ category: 'unclassified', summary: 'AIの要約', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, ...extra });
const open = (...texts: string[]) => ({ extracted: { current: [], next: [], open: texts.map(text => ({ text, status: 'unverified' as const })) } });
async function memo(config: HubConfig, text: string, at: string, organized: OrganizeResult, extra: { project?: string; kind?: 'work-summary' } = {}): Promise<string> {
  const { kind, ...rest } = extra;
  const saved = await capture(config, { source: kind ? 'file' : 'cli', ...(kind ? { kind, tool: 'codex' } : {}), occurredAt: at, receivedAt: at, text, ...rest });
  await organize(config, new MockLlm([organized]));
  return saved.inputId;
}
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  config.organize.maxItemsPerRun = 100;
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const list = async (scope = 'hub') => (await readNowItems(vault, scope))!;
  const proposals = async (scope = 'hub') => ((await list(scope)).proposals ?? []).map(p => p.text);
  const target = async (text: string, scope = 'hub'): Promise<CandidateTarget> => {
    const items = await list(scope), row = items.proposals?.find(p => p.text === text) ?? items.items.find(i => i.text === text) ?? items.declined?.find(d => d.text === text);
    return { project_id: scope, item_key: row!.key };
  };
  const send = (action: 'decline' | 'restore', candidates: CandidateTarget[], sourceEventId?: string) => declineCandidates(config, { action, candidates, source: 'flutter', ...(sourceEventId ? { sourceEventId } : {}) });
  const now = async (id = 'hub') => (await vault.read(`10_projects/${id}/NOW.md`))!;
  return { config, vault, list, proposals, target, send, now };
}
/** 渡された指示文を残すモデル。 */
function recording(organized: OrganizeResult): LlmClient & { prompts: string[]; data: () => any } {
  const prompts: string[] = [];
  return { prompts, data: () => { const p = prompts.at(-1)!; return JSON.parse(p.slice(p.lastIndexOf('\n{"metadata"') + 1)); }, complete: async prompt => { prompts.push(prompt); return { text: JSON.stringify(organized), model: 'mock' }; } };
}

test('提案をまとめて断ると欄から消え、断った候補として残り、戻すと元の欄へ戻る', async () => {
  const { config, vault, list, proposals, target, send, now } = await fixture();
  const id = await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する', 'チラシを作る', '参加者に連絡する'] }), { project: 'hub' });
  const targets = [await target('会場を予約する'), await target('チラシを作る')], before = await now();
  const declined = await send('decline', targets, 'd-1');
  expect(declined).toMatchObject({ action: 'decline', candidates: targets, skipped: [], deduped: false });
  expect(await proposals()).toEqual(['参加者に連絡する']);
  expect((await list()).declined).toEqual(['チラシを作る', '会場を予約する'].map(text => ({ key: proposalFoldKey('hub', id, text), section: 'proposal', text, input_id: id, id: declined.declineId, at: expect.any(String) })));
  const text = await now(), section = text.slice(text.indexOf('# やらないと断った候補'));
  expect(section).toContain('会場を予約する'); expect(section).toContain('もう一度提案しないでください');
  expect(text.slice(text.indexOf('## 提案'), text.indexOf('# 未解決'))).not.toContain('会場を予約する');
  // 1回の依頼は1つの記録。同じ依頼を送り直しても増えない。
  expect(await send('decline', targets, 'd-1')).toMatchObject({ declineId: declined.declineId, deduped: true, candidates: targets });
  expect((await readCandidateDeclines(vault)).records).toHaveLength(1);
  await expect(send('decline', [targets[0]!], 'd-1')).rejects.toMatchObject({ reason: { code: 'candidate-decline-refused', cause: 'event-conflict' } });
  await expect(send('restore', targets, 'd-1')).rejects.toBeInstanceOf(CandidateDeclineError);
  // もう一度断っても害はない。
  await send('decline', [targets[0]!], 'd-2');

  await send('restore', [await target('会場を予約する'), await target('チラシを作る')], 'r-1');
  expect((await proposals()).sort()).toEqual(['チラシを作る', '会場を予約する', '参加者に連絡する']);
  expect(await list()).not.toHaveProperty('declined');
  const body = (s: string) => s.slice(s.indexOf('<!-- ctx:auto:start -->'));
  expect(body(await now())).toBe(body(before));
  expect(await buildHistory(config, 'hub')).toMatch(/AIの候補を「やらない」と断った: 会場を予約する \/ チラシを作る（本人 CDC-/);
  expect(await buildHistory(config, 'hub')).toContain('断るのをやめて戻した');
  expect((await doctor(config)).issues.filter(i => i.includes('候補'))).toEqual([]);
});

test('AIが挙げた未解決も断れる。残りの数・ふりかえりにも持ち越さない', async () => {
  const { config, vault, list, target, send } = await fixture();
  const at = new Date(Date.now() - 20 * 86_400_000).toISOString();
  await memo(config, '配布の話', at, result(open('配布方法を決める', '名前を決める')), { project: 'hub' });
  // 期間内に動きのあったプロジェクトだけが、持ち越しを示す。
  await memo(config, '別の話', new Date().toISOString(), result(), { project: 'hub' });
  expect(await buildDigest(config)).toContain('配布方法を決める');
  await send('decline', [await target('配布方法を決める')]);
  expect((await list()).items.map(i => i.text)).toEqual(['名前を決める']);
  expect((await list()).declined).toMatchObject([{ section: 'open', text: '配布方法を決める' }]);
  const digest = await buildDigest(config);
  expect(digest).toContain('期間内に「やらない」と断ったAIの候補: 1件');
  expect(digest).not.toContain('配布方法を決める');
  const flow = (await buildItemFlow(config, vault)).scopes.find(s => s.scope === 'hub')!.weeks.at(-1)!;
  expect(flow).toMatchObject({ open: 1, closed: { excluded: 1 } });
  await send('restore', [await target('配布方法を決める')]);
  expect((await list()).items.map(i => i.text).sort()).toEqual(['名前を決める', '配布方法を決める']);
  expect((await buildItemFlow(config, vault)).scopes.find(s => s.scope === 'hub')!.weeks.at(-1)!.closed.excluded).toBe(0);
});

test('プロジェクト未定の候補を断る。メモが後からプロジェクトに結び付いても出し直さず、そこから戻せる', async () => {
  const { config, vault, list, proposals, target, send } = await fixture();
  const id = await memo(config, '発表の準備を進めたい', '2026-11-01T00:00:00Z', result({ category: 'task', next_action_suggestions: ['会場を予約する', 'チラシを作る'] }));
  await rebuildDashboard(config);
  await send('decline', [await target('会場を予約する', UNASSIGNED_SCOPE)]);
  const unassigned = await list(UNASSIGNED_SCOPE);
  expect(unassigned.items.map(i => i.text)).toEqual(['発表の準備を進めたい', 'チラシを作る']);
  expect(unassigned.declined).toMatchObject([{ section: 'next', text: '会場を予約する' }]);
  expect(JSON.parse((await vault.read('90_system/unassigned-actions.json'))!).memos[0].suggestions).toEqual(['チラシを作る']);
  // 訂正の整理で、AIが同じ候補を挙げてプロジェクトにも結び付けた。
  await correctInput(config, id, { text: '集約ツールの発表の準備を進めたい', source: 'cli', occurredAt: '2026-11-03T00:00:00Z' });
  await organize(config, new MockLlm([result({ project_candidates: [{ id: 'hub', confidence: 0.95 }], next_action_suggestions: ['会場を予約する', 'チラシを作る'] })]));
  await rebuildDashboard(config);
  expect(await proposals()).toEqual(['チラシを作る']);
  expect((await list()).declined).toMatchObject([{ section: 'proposal', text: '会場を予約する' }]);
  expect((await list(UNASSIGNED_SCOPE)).declined).toMatchObject([{ text: '会場を予約する', gone: true }]);
  await send('restore', [await target('会場を予約する')]);
  expect(await proposals()).toEqual(['会場を予約する', 'チラシを作る']);
  expect(await list(UNASSIGNED_SCOPE)).not.toHaveProperty('declined');
});

test('別のメモから同じ文面で挙がった候補は、AIの文なら出さず、本人が書き直したものなら出す', async () => {
  const { config, list, proposals, target, send } = await fixture();
  await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  await send('decline', [await target('会場を予約する')]);
  await memo(config, '発表の続き', '2026-11-02T00:00:00Z', result({ next_action_suggestions: ['会場を予約。', '司会を頼む'] }), { project: 'hub' });
  expect(await proposals()).toEqual(['司会を頼む']);
  // AIの作業要約の提案も、AIの文。
  await memo(config, '## 次の一手\n- [提案] 会場を予約する', '2026-11-03T00:00:00Z', result({ extracted: { current: [], next: [{ text: '会場を予約する', status: 'proposal' }], open: [] } }), { project: 'hub', kind: 'work-summary' });
  expect(await proposals()).toEqual(['司会を頼む']);
  // 本人が後からもう一度書いたメモは、気が変わったものとして出す。
  await memo(config, '会場を予約する', '2026-11-04T00:00:00Z', result({ category: 'task', summary: '会場を予約する' }), { project: 'hub' });
  expect((await proposals()).sort()).toEqual(['会場を予約する', '司会を頼む']);
  expect((await list()).declined).toHaveLength(1);
});

test('断った候補を次の整理でモデルへ渡し、読み違いとは分けて伝える', async () => {
  const { config, proposals, target, send } = await fixture();
  await addProject(config, { id: 'garden', title: '庭' });
  const id = await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  await memo(config, '思いつき', '2026-11-01T01:00:00Z', result({ next_action_suggestions: ['本を借りる'] }));
  await rebuildDashboard(config);
  await send('decline', [await target('会場を予約する'), await target('本を借りる', UNASSIGNED_SCOPE)]);
  const run = async (text: string, project?: string) => { const llm = recording(result()); await capture(config, { source: 'cli', occurredAt: '2026-11-05T00:00:00Z', text, ...(project ? { project } : {}) }); await organize(config, llm); return llm; };
  const hub = await run('発表の話', 'hub');
  expect(hub.data().excluded_items).toEqual([{ project: 'hub', section: 'proposal', reason: 'declined', text: '会場を予約する', own: false }]);
  expect(hub.prompts[0]).toContain('reasonがdeclinedの項目は、読み違いではなく');
  expect((await run('庭の話', 'garden')).data().excluded_items).toBeUndefined();
  expect((await run('行き先のないメモ')).data().excluded_items).toEqual([
    { project: null, section: 'next', reason: 'declined', text: '本を借りる', own: false }, { project: 'hub', section: 'proposal', reason: 'declined', text: '会場を予約する', own: false },
  ]);
  // 同じメモの整理し直しでは、このメモの候補（own）として渡す。
  await correctInput(config, id, { text: '発表の準備を続ける', source: 'cli', occurredAt: '2026-11-06T00:00:00Z' });
  const again = recording(result({ next_action_suggestions: ['会場を予約する'] })); await organize(config, again);
  expect(again.data().excluded_items).toEqual([{ project: 'hub', section: 'proposal', reason: 'declined', text: '会場を予約する', own: true }]);
  // モデルが従わずに同じ候補を返しても、欄には出さない。
  expect(await proposals()).toEqual([]);
});

test('断った候補がなければ、断りの説明をモデルへ渡さない', async () => {
  const { config, target } = await fixture();
  await memo(config, '配布の話', '2026-11-01T00:00:00Z', result(open('配布方法を決める')), { project: 'hub' });
  await setItemResolution(config, { projectId: 'hub', itemKey: (await target('配布方法を決める')).item_key, action: 'exclude', reason: 'misread', source: 'cli' });
  const llm = recording(result()); await capture(config, { source: 'cli', occurredAt: '2026-11-02T00:00:00Z', text: '次の話', project: 'hub' }); await organize(config, llm);
  expect(llm.prompts.some(p => p.includes('excluded_items'))).toBe(true);
  expect(llm.prompts.join('\n')).not.toContain('declined');
});

test('代表の行を断ると、まとめた似た行も一緒に断り、戻すと一緒に戻る', async () => {
  const { config, list, proposals, target, send } = await fixture();
  await memo(config, '準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  await memo(config, '会場を予約', '2026-11-02T00:00:00Z', result({ next_action_suggestions: ['会場を予約する。'], category: 'question', summary: '会場を予約' }), { project: 'hub' });
  expect((await list()).items.map(i => i.text)).toEqual(['会場を予約']);
  expect((await list()).folds!.map(f => f.text).sort()).toEqual(['会場を予約する', '会場を予約する。']);
  await send('decline', [await target('会場を予約')]);
  expect((await list()).items).toEqual([]);
  expect(await proposals()).toEqual([]);
  expect((await list()).declined!.map(d => d.text)).toEqual(['会場を予約']);
  await send('restore', [await target('会場を予約')]);
  expect((await list()).items.map(i => i.text)).toEqual(['会場を予約']);
  expect((await list()).folds).toHaveLength(2);
});

test('本人の行動・確認済みの次の一手・片付けた行・先に済ませることに選んだ行は断らず、まとめた依頼では飛ばして理由を返す', async () => {
  const { config, list, target, send } = await fixture();
  await memo(config, '## 次の一手\n- [確認済み] 説明を書く', '2026-11-01T00:00:00Z', result({ extracted: { current: [], next: [{ text: '説明を書く', status: 'confirmed' }], open: [] } }), { project: 'hub', kind: 'work-summary' });
  await memo(config, '話', '2026-11-02T00:00:00Z', result({ ...open('名前を決める', '色を決める', '値段を決める'), next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', text: '自分で足した行動', occurredAt: '2026-11-03T00:00:00Z' });
  const next = await target('説明を書く'), own = await target('自分で足した行動'), closed = await target('名前を決める'), used = await target('色を決める'), ok = await target('会場を予約する');
  await setItemResolution(config, { projectId: 'hub', itemKey: closed.item_key, action: 'resolve', source: 'cli' });
  await setItemBlocks(config, { projectId: 'hub', itemKey: own.item_key, after: [{ projectId: 'hub', itemKey: used.item_key }], source: 'cli' });
  const missing = { project_id: 'hub', item_key: 'a'.repeat(64) }, gone = { project_id: 'nowhere', item_key: 'b'.repeat(64) };
  const all = [next, own, closed, used, missing, gone, ok], done = await send('decline', all, 'mixed');
  expect(done.candidates).toEqual([ok]);
  expect(done.skipped.map(s => s.cause)).toEqual(['not-candidate', 'not-candidate', 'closed', 'in-use', 'missing', 'missing']);
  expect(await send('decline', all, 'mixed')).toEqual({ ...done, deduped: true });
  expect((await list()).items.filter(i => !i.resolution).map(i => i.text).sort()).toEqual(['値段を決める', '自分で足した行動', '色を決める', '説明を書く'].sort());
  await expect(send('decline', [own])).rejects.toMatchObject({ reason: { cause: 'not-candidate' } });
  await expect(send('restore', [await target('値段を決める')])).rejects.toMatchObject({ reason: { cause: 'not-declined' } });
  await expect(send('decline', [ok, ok])).rejects.toThrow('同じ候補を2回');
});

test('プロジェクトの統合・取り消しと、メモの話ごとの分けをまたいで、断った候補を引き継ぐ', async () => {
  const { config, vault, proposals, target, send, list } = await fixture();
  await addProject(config, { id: 'main', title: '本体' });
  const text = '発表の準備をする。\n\n庭の手入れをする。';
  const id = await memo(config, text, '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する', 'チラシを作る'] }), { project: 'hub' });
  const old = await target('会場を予約する'), other = await target('チラシを作る');
  await send('decline', [old]);
  const projectHash = async (p: string) => hash((await vault.read(`10_projects/${p}/project.md`))!);
await mergeProjects(config, { fromId: 'hub', intoId: 'main', fromHash: await projectHash('hub'), intoHash: await projectHash('main'), source: 'cli' });
  await organize(config, new MockLlm()); await rebuildDashboard(config);
  expect(await proposals('main')).toEqual(['チラシを作る']);
  expect((await list('main')).declined).toMatchObject([{ key: proposalFoldKey('main', id, '会場を予約する') }]);
  // 統合の前に作った依頼（統合元のキー）も、統合先の候補として扱う。
  expect((await send('decline', [other])).candidates).toEqual([other]);
  expect(await proposals('main')).toEqual([]);
  await send('restore', [old, other]);
  expect((await proposals('main')).sort()).toEqual(['チラシを作る', '会場を予約する']);
  // 統合先で断ってから統合を取り消しても、元のプロジェクトで断ったままになる。
  await send('decline', [await target('会場を予約する', 'main')]);
  await unmergeProject(config, { fromId: 'hub', intoId: 'main', fromHash: await projectHash('hub'), intoHash: await projectHash('main'), source: 'cli' });
  await rebuildDashboard(config);
  expect(await proposals()).toEqual(['チラシを作る']);
  expect((await list()).declined).toMatchObject([{ key: proposalFoldKey('hub', id, '会場を予約する'), text: '会場を予約する' }]);
});

test('受付ファイルから断れる。当てはまる候補がなければ理由付きで断り、壊れた記録はdoctorとHOMEで示す', async () => {
  const { config, vault, proposals, target } = await fixture();
  await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する', 'チラシを作る'] }), { project: 'hub' });
  const candidates = [await target('会場を予約する')];
  await packet(config, { operation: 'candidate-decline', action: 'decline', candidates, confirmed: true }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect(await proposals()).toEqual(['チラシを作る']);
  expect((await readIntakeReceipts(config)).at(-1)).toMatchObject({ operation: 'candidate-decline', result: { action: 'decline', candidates, skipped: [], deduped: false } });
  await packet(config, { operation: 'candidate-decline', action: 'decline', candidates: [{ project_id: 'hub', item_key: 'c'.repeat(64) }], confirmed: true }, '');
  await ingest(config);
  const errors = (await Promise.all((await vault.files('90_system/intake-errors')).map(p => vault.read(p)))).map(raw => JSON.parse(raw!));
  expect(errors).toMatchObject([{ reason: { code: 'candidate-decline-refused', cause: 'missing' } }]);
  await rebuildDashboard(config);
  expect(JSON.parse((await vault.read('90_system/intake-features.json'))!).candidate_declines).toEqual({ max: CANDIDATE_DECLINES_MAX });
  await vault.write('90_system/candidate-declines/CDC-01KEG6FT5K5E1V8EHC8YVDMN4Q.json', '{');
  expect((await doctor(config)).issues.join('\n')).toContain('候補を「やらない」と断った記録が不正です');
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain('候補を「やらない」と断った記録が不正です');
  expect(await proposals()).toEqual(['チラシを作る']);
});

test('断ったメモを話ごとに分けても、分けたメモから同じ候補を出し直さない。分けるのをやめても同じ', async () => {
  const { config, vault, proposals, target, send, list } = await fixture();
  const text = '発表の準備をする。\n\n庭の手入れをする。', id = await memo(config, text, '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する', '土を買う'] }), { project: 'hub' });
  await send('decline', [await target('会場を予約する')]);
  const split = await setMemoSplit(config, { action: 'split', inputId: id, textInputId: id, textHash: hash(text), parts: [{ start: 0, end: 9, project: 'hub' }, { start: 11, end: text.length, project: 'hub' }], source: 'cli', sourceEventId: 's-1' });
  await organize(config, new MockLlm([result({ next_action_suggestions: ['会場を予約する', '司会を頼む'] }), result({ next_action_suggestions: ['土を買う'] })]));
  expect((await proposals()).sort()).toEqual(['司会を頼む', '土を買う'].sort());
  expect((await list()).declined).toMatchObject([{ text: '会場を予約する', input_id: id }]);
  await setMemoSplit(config, { action: 'undo', inputId: id, splitId: split.splitId, source: 'cli', sourceEventId: 's-2' });
  expect(await proposals()).toEqual(['土を買う']);
  await send('restore', [await target('会場を予約する')]);
  expect(await proposals()).toEqual(['会場を予約する', '土を買う']);
  expect((await readCandidateDeclines(vault)).problems).toEqual([]);
});

const summary = (config: HubConfig, at: string, ...texts: string[]) => memo(config, `## 未解決\n${texts.map(t => `- ${t}`).join('\n')}`, at, result(open(...texts)), { project: 'hub', kind: 'work-summary' });

test('同じ文面の別の行でも、本人が印を付けた行・先に済ませることに選んだ行・分けた行は消さない', async () => {
  const { config, list, proposals, send } = await fixture();
  const old = await summary(config, '2026-11-01T00:00:00Z', '色を決める', '名前を決める', '値段を決める'), fresh = await summary(config, '2026-11-02T00:00:00Z', '色を決める', '名前を決める', '値段を決める', '印刷の日を決める');
  const key = async (input: string, text: string) => { const l = await list(); return [...l.items, ...(l.folds ?? [])].find(i => i.input_id === input && i.text === text)!.key; };
  const colour = await key(fresh, '色を決める'), name = await key(fresh, '名前を決める');
  // 期日を付けるため、まとめから分けておく。
  for (const k of [colour, name]) await unfoldItem(config, { scope: 'hub', key: k, text: '', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: colour, due: '2027-01-10', reviewAfter: null, source: 'cli' });
  await setItemBlocks(config, { projectId: 'hub', itemKey: await key(fresh, '印刷の日を決める'), after: [{ projectId: 'hub', itemKey: name }], source: 'cli' });
  await send('decline', [{ project_id: 'hub', item_key: await key(old, '色を決める') }, { project_id: 'hub', item_key: await key(old, '名前を決める') }, { project_id: 'hub', item_key: await key(old, '値段を決める') }]);
  expect((await list()).items.map(i => [i.input_id, i.text]).sort()).toEqual([[fresh, '印刷の日を決める'], [fresh, '名前を決める'], [fresh, '色を決める']].sort());
  // 分けた提案は、片方を断ってももう片方は残る。
  const one = await memo(config, '準備', '2026-11-03T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  const two = await memo(config, 'また準備', '2026-11-04T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  await unfoldItem(config, { scope: 'hub', key: proposalFoldKey('hub', two, '会場を予約する'), text: '', source: 'cli' });
  await send('decline', [{ project_id: 'hub', item_key: proposalFoldKey('hub', one, '会場を予約する') }]);
  expect((await list()).proposals!.map(p => p.input_id)).toEqual([two]);
  expect(await proposals()).toHaveLength(1);
});

test('待っている側が片付いていれば、先に済ませることの設定が残っていても断れる', async () => {
  const { config, target, send } = await fixture();
  await memo(config, '話', '2026-11-02T00:00:00Z', result(open('色を決める', '印刷の日を決める')), { project: 'hub' });
  const colour = await target('色を決める'), print = await target('印刷の日を決める');
  await setItemBlocks(config, { projectId: 'hub', itemKey: print.item_key, after: [{ projectId: 'hub', itemKey: colour.item_key }], source: 'cli' });
  await expect(send('decline', [colour])).rejects.toMatchObject({ reason: { cause: 'in-use' } });
  await setItemResolution(config, { projectId: 'hub', itemKey: print.item_key, action: 'resolve', source: 'cli' });
  expect((await send('decline', [colour])).candidates).toEqual([colour]);
});

test('別の置き場から戻しても、同じ文面の除外が残らない。同じ文面を別々に断って片方だけ戻せば、その行は出る', async () => {
  const { config, list, proposals, target, send } = await fixture();
  const id = await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する', '本を借りる'] }));
  await rebuildDashboard(config);
  await send('decline', [await target('会場を予約する', UNASSIGNED_SCOPE), await target('本を借りる', UNASSIGNED_SCOPE)]);
  await correctInput(config, id, { text: '集約ツールの発表の準備', source: 'cli', occurredAt: '2026-11-03T00:00:00Z' });
  await organize(config, new MockLlm([result({ project_candidates: [{ id: 'hub', confidence: 0.95 }], next_action_suggestions: ['会場を予約する', '本を借りる'] })]));
  await send('restore', [await target('会場を予約する')]);
  await memo(config, '別の催し', '2026-11-04T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }));
  await rebuildDashboard(config);
  expect((await list(UNASSIGNED_SCOPE)).items.map(i => i.text)).toEqual(['会場を予約する']);

  const [first, second] = [await memo(config, '一', '2026-11-05T00:00:00Z', result({ next_action_suggestions: ['司会を頼む'] }), { project: 'hub' }), await memo(config, '二', '2026-11-06T00:00:00Z', result({ next_action_suggestions: ['司会を頼む'] }), { project: 'hub' })];
  await send('decline', [{ project_id: 'hub', item_key: proposalFoldKey('hub', first, '司会を頼む') }]);
  const item_key = proposalFoldKey('hub', second, '司会を頼む');
  expect(await proposals()).not.toContain('司会を頼む');
  // 一緒に断った行だけを戻しても、残りの断りと同じ文面だからといって隠さない。
  await send('restore', [{ project_id: 'hub', item_key }]);
  expect((await list()).proposals!.filter(p => p.text === '司会を頼む').map(p => p.input_id)).toEqual([second]);
  await send('restore', [{ project_id: 'hub', item_key: proposalFoldKey('hub', first, '司会を頼む') }]);
  expect((await list()).proposals!.filter(p => p.text === '司会を頼む').map(p => p.input_id)).toEqual([first]);
  expect((await list()).declined!.map(d => d.text)).toEqual(['本を借りる']);
});

test('別々のプロジェクトに分けたメモの候補を戻すと、どちらの一覧も作り直す', async () => {
  const { config, list, proposals, target, send } = await fixture();
  await addProject(config, { id: 'garden', title: '庭' });
  const text = '発表の準備をする。\n\n庭の手入れをする。', id = await memo(config, text, '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['土を買う'] }), { project: 'hub' });
  const soil = await target('土を買う');
  await send('decline', [soil]);
  await setMemoSplit(config, { action: 'split', inputId: id, textInputId: id, textHash: hash(text), parts: [{ start: 0, end: 9, project: 'hub' }, { start: 11, end: text.length, project: 'garden' }], source: 'cli', sourceEventId: 's-1' });
  await organize(config, new MockLlm([result(), result({ next_action_suggestions: ['土を買う'] })]));
  expect(await proposals('garden')).toEqual([]);
  expect((await list('garden')).declined).toMatchObject([{ text: '土を買う' }]);
  await send('restore', [soil]);
  expect(await proposals('garden')).toEqual(['土を買う']);
  expect(await list('garden')).not.toHaveProperty('declined');
});

test('待っている行動を別の置き場へ移した後は、移した先の設定を外せば断れる', async () => {
  const { config, target, send } = await fixture();
  await addProject(config, { id: 'main', title: '本体' });
  await memo(config, '話', '2026-11-02T00:00:00Z', result(open('色を決める')), { project: 'hub' });
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', text: '印刷を頼む', occurredAt: '2026-11-03T00:00:00Z' }); await organize(config, new MockLlm()); await rebuildDashboard(config);
  const colour = await target('色を決める'), print = await target('印刷を頼む');
  await setItemBlocks(config, { projectId: 'hub', itemKey: print.item_key, after: [{ projectId: 'hub', itemKey: colour.item_key }], source: 'cli' });
  const moved = await moveAction(config, { from: 'hub', itemKey: print.item_key, to: 'main', source: 'cli', occurredAt: '2026-11-04T00:00:00Z' });
  await expect(send('decline', [colour])).rejects.toMatchObject({ reason: { cause: 'in-use' } });
  await setItemBlocks(config, { projectId: 'main', itemKey: moved.itemKey, after: null, source: 'cli' });
  expect((await send('decline', [colour])).candidates).toEqual([colour]);
});

test('先に済ませることに選んだ行は、置き場を統合した後も、待っている側の一覧が作り直される前に止まっていても断れない', async () => {
  const { config, vault, target, send } = await fixture();
  for (const id of ['main', 'dest']) await addProject(config, { id, title: `置き場${id}` });
  await memo(config, '話', '2026-11-02T00:00:00Z', result(open('色を決める')), { project: 'hub' });
  await capture(config, { source: 'cli', kind: 'action', project: 'main', text: '印刷を頼む', occurredAt: '2026-11-03T00:00:00Z' }); await organize(config, new MockLlm()); await rebuildDashboard(config);
  const colour = await target('色を決める'), print = await target('印刷を頼む', 'main'), path = '90_system/now-items/main.json', former = (await vault.read(path))!, used = { reason: { cause: 'in-use' } };
  await setItemBlocks(config, { projectId: 'main', itemKey: print.item_key, after: [{ projectId: 'hub', itemKey: colour.item_key }], source: 'cli' });
  const written = (await vault.read(path))!; expect(written).not.toBe(former);
  await vault.write(path, former); await expect(send('decline', [colour])).rejects.toMatchObject(used); await vault.write(path, written);
  const projectHash = async (p: string) => hash((await vault.read(`10_projects/${p}/project.md`))!);
  await mergeProjects(config, { fromId: 'hub', intoId: 'dest', fromHash: await projectHash('hub'), intoHash: await projectHash('dest'), source: 'cli' });
  await expect(send('decline', [await target('色を決める', 'dest')])).rejects.toMatchObject(used);
  // 待っている側の一覧を読めなければ、記録から判断する。
  await vault.write(path, '{broken'); await expect(send('decline', [await target('色を決める', 'dest')])).rejects.toMatchObject(used);
});

test('断った候補が多くても、戻せるものを先に一覧へ載せ、CLIの一覧には全部を出す', async () => {
  const { config, list, send, now } = await fixture();
  const texts = (from: number, n: number) => Array.from({ length: n }, (_, i) => `候補その${from + i}を試す`);
  const targets: CandidateTarget[] = [];
  for (let i = 0; i < 11; i++) await memo(config, `案${i}`, `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`, result({ next_action_suggestions: texts(i * 10, 10) }), { project: 'hub' });
  for (const p of (await list()).proposals!) targets.push({ project_id: 'hub', item_key: p.key });
  await send('decline', targets.slice(0, 100)); await send('decline', targets.slice(100));
  // いちばん新しく断った候補のメモを読み直し、候補がなくなった。
  const last = (await list()).declined![0]!;
  await correctInput(config, last.input_id, { text: '案は取り下げ', source: 'cli', occurredAt: '2026-11-20T00:00:00Z' });
  await organize(config, new MockLlm([result()]));
  const declined = (await list()).declined!;
  expect(declined).toHaveLength(DECLINED_LISTED_MAX); expect((await list()).declined_total).toBe(110);
  expect(declined.filter(d => d.gone)).toEqual([]);
  expect(await allDeclined(config, 'hub')).toHaveLength(110);
  expect(await now()).toContain('- ほか100件');
  expect((await send('restore', [{ project_id: 'hub', item_key: last.key }])).candidates).toHaveLength(1);
}, 30_000);

test('代表と一緒に断った行が別のプロジェクトへ移っても、そこから戻せる。代表の行がなくなっても、戻すと現れる行があれば印を付けない', async () => {
  const { config, list, proposals, target, send } = await fixture();
  await addProject(config, { id: 'garden', title: '庭' });
  const lead = await memo(config, '一回目', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する'] }), { project: 'hub' });
  const moved = await memo(config, '二回目', '2026-11-02T00:00:00Z', result({ project_candidates: [{ id: 'hub', confidence: 0.95 }], next_action_suggestions: ['会場を予約する。'] }));
  await memo(config, '三回目', '2026-11-03T00:00:00Z', result({ next_action_suggestions: ['会場を 予約する'] }), { project: 'hub' });
  expect((await list()).folds).toHaveLength(2);
  await send('decline', [await target('会場を予約する')]);
  await correctInput(config, moved, { text: '庭の二回目', source: 'cli', occurredAt: '2026-11-04T00:00:00Z' });
  await organize(config, new MockLlm([result({ project_candidates: [{ id: 'garden', confidence: 0.95 }], next_action_suggestions: ['会場を予約する。'] })]));
  expect(await proposals('garden')).toEqual([]);
  expect((await list('garden')).declined).toMatchObject([{ text: '会場を予約する。' }]);
  await correctInput(config, lead, { text: '一回目は取り下げ', source: 'cli', occurredAt: '2026-11-05T00:00:00Z' });
  await organize(config, new MockLlm([result()]));
  const [entry] = (await list()).declined!;
  expect(entry).not.toHaveProperty('gone');
  await send('restore', [{ project_id: 'hub', item_key: entry!.key }]);
  expect(await proposals()).toEqual(['会場を 予約する']);
  expect(await proposals('garden')).toEqual(['会場を予約する。']);
});

test('断った後に本人がまた書いた・行動にした候補は、気が変わったものとして扱う', async () => {
  const { config, list, proposals, target, send, now } = await fixture();
  await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['会場を予約する', 'チラシを作る', '司会を頼む'] }), { project: 'hub' });
  const flyer = await target('チラシを作る');
  await send('decline', [await target('会場を予約する'), flyer, await target('司会を頼む')]);
  // 断った後に届いたメモの本文に、本人がその文を書いている。
  const later = new Date(Date.now() + 60_000).toISOString();
  await memo(config, 'やっぱり会場を予約することにした。広い所がよい。ほかは変わらず進める。長めに書いておく。', later, result({ next_action_suggestions: ['会場を予約する', 'チラシを作る'] }), { project: 'hub' });
  expect(await proposals()).toEqual(['会場を予約する']);
  // 本人が同じ文面の行動を足した候補は、断った候補から外れ、AIへも「やらない」と伝えない。
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', text: 'チラシを作る', occurredAt: later, receivedAt: later });
  expect((await list()).declined!.map(d => d.text)).toEqual(['司会を頼む', '会場を予約する']);
  const section = (await now()).split('# やらないと断った候補')[1]!.split('\n# ')[0]!;
  expect(section).not.toContain('チラシを作る');
  const llm = recording(result()); await capture(config, { source: 'cli', occurredAt: later, receivedAt: later, text: '次の話', project: 'hub' }); await organize(config, llm);
  expect(llm.data().excluded_items.map((e: { text: string }) => e.text)).toEqual(['司会を頼む', '会場を予約する']);
});

test('空白や改行の違う同じ候補は、プロジェクト未定からプロジェクトへ移っても出し直さない', async () => {
  const { config, proposals, target, send } = await fixture();
  const id = await memo(config, '発表の準備', '2026-11-01T00:00:00Z', result({ next_action_suggestions: ['候補日を\n 決める'] }));
  await rebuildDashboard(config);
  await send('decline', [await target('候補日を 決める', UNASSIGNED_SCOPE)]);
  await correctInput(config, id, { text: '集約ツールの発表の準備', source: 'cli', occurredAt: '2026-11-03T00:00:00Z' });
  await organize(config, new MockLlm([result({ project_candidates: [{ id: 'hub', confidence: 0.95 }], next_action_suggestions: ['候補日を\n 決める'] })]));
  expect(await proposals()).toEqual([]);
  await send('restore', [await target('候補日を 決める')]);
  expect(await proposals()).toEqual(['候補日を\n 決める']);
});

test('「いつかやる」の未解決を断っても、増えた数に足し戻さない', async () => {
  const { config, vault, target, send } = await fixture();
  await memo(config, '話', '2026-11-02T00:00:00Z', result(open('色を決める', '名前を決める')), { project: 'hub' });
  const colour = await target('色を決める');
  const now = new Date(), week = 7 * 86_400_000;
  await setItemSomeday(config, { projectId: 'hub', itemKey: colour.item_key, someday: { since: todayIn(config) }, source: 'cli' });
  const { rebuildItemFlowLocked } = await import('../src/item-flow.js');
  await vault.withLock(() => rebuildItemFlowLocked(config, vault, new Date(now.getTime() - week)));
  const flow = async () => (await buildItemFlow(config, vault, now)).scopes.find(s => s.scope === 'hub')!.weeks.at(-1)!;
  const before = await flow();
  await send('decline', [colour]);
  expect(await flow()).toMatchObject({ open: before.open, added: before.added, closed: { excluded: 1 } });
});
