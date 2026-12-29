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
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { setMemoSplit } from '../src/memo-split-actions.js';
import { proposalFoldKey } from '../src/item-folds.js';
import { CANDIDATE_DECLINES_MAX, CandidateDeclineError, declineCandidates, readCandidateDeclines, type CandidateTarget } from '../src/candidate-declines.js';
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
