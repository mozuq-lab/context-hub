import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { hash, type Vault } from '../src/storage.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest } from '../src/intake.js';
import { bundle } from '../src/retrieve.js';
import { readReceipts } from '../src/views.js';
import { readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { setItemProgress, progressStale, progressTouched } from '../src/item-progress.js';
import { itemDetail } from '../src/item-detail.js';
import type { HubConfig, LlmClient, OrganizeResult } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const at = (day: number) => `2026-11-${String(day).padStart(2, '0')}T01:00:00Z`;
const marker = '入力データ(JSON):\n';
const summary = (...next: string[]) => `## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n${next.map(n => `- [確認済み] ${n}`).join('\n')}\n## 未解決\n- 配布方法が決まっていない`;
const report = async (config: HubConfig, day: number, project: string, ...next: string[]) => {
  const saved = await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project, occurredAt: at(day), receivedAt: at(day), text: summary(...next) });
  await organize(config, new MockLlm());
  return saved;
};
const items = async (vault: Vault, scope: string) => (await readNowItems(vault, scope))!.items;
const find = async (vault: Vault, scope: string, text: string) => (await items(vault, scope)).find(i => i.text === text)!;
const definition = async (vault: Vault, id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
async function setup() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await report(config, 1, 'hub', '見積もりを取る', '説明を書く');
  return { config, vault };
}
const empty: OrganizeResult = { category: 'unclassified', summary: '要約', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };

test('項目についてのメモは、選んだ項目に結び付き、保存した直後に件数と最後の日が載る', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  const first = await capture(config, { source: 'cli', sourceEventId: 'a', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(2) });
  const second = await capture(config, { source: 'cli', text: 'A社は高い', project: 'hub', aboutItem: item.key, happenedOn: '2026-11-04', occurredAt: at(5) });
  expect((await readInputs(config)).find(i => i.id === first.inputId)).toMatchObject({ kind: 'memo', project: 'hub', about_item: { project_id: 'hub', item_key: item.key, section: 'next', input_id: item.input_id, text: '見積もりを取る' } });
  expect((await find(vault, 'hub', '見積もりを取る')).notes).toEqual({ count: 2, on: '2026-11-04', input_ids: [second.inputId, first.inputId] });
  expect((await find(vault, 'hub', '説明を書く')).notes).toBeUndefined();
  // 未解決の項目にも付けられる。
  const open = (await items(vault, 'hub')).find(i => i.section === 'open')!;
  await capture(config, { source: 'cli', text: 'ストアが有力', project: 'hub', aboutItem: open.key, occurredAt: at(5) });
  expect((await items(vault, 'hub')).find(i => i.key === open.key)!.notes!.count).toBe(1);
  // 再送では増えない。NOWの項目一覧が失われていても、再送で作り直す。
  await vault.remove('90_system/now-items/hub.json');
  expect(await capture(config, { source: 'cli', sourceEventId: 'a', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(2) })).toMatchObject({ deduped: true, inputId: first.inputId });
  expect((await find(vault, 'hub', '見積もりを取る')).notes!.count).toBe(2);
});

test('メモ以外と、前のメモの続きには付けられない。見当たらない項目は、ふつうのメモとして保存する', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  const base = { source: 'cli', project: 'hub', aboutItem: item.key, occurredAt: at(2) };
  await expect(capture(config, { ...base, kind: 'work-summary', text: '要約' })).rejects.toThrow('メモだけ');
  await expect(capture(config, { ...base, kind: 'action', text: '行動' })).rejects.toThrow('メモだけ');
  await expect(capture(config, { ...base, continues: item.input_id, text: '続き' })).rejects.toThrow('続き');
  await expect(capture(config, { ...base, aboutItem: 'bad', text: '不正' })).rejects.toThrow('項目キー');
  const missing = await capture(config, { ...base, aboutItem: 'f'.repeat(64), text: '見当たらない項目のメモ' });
  // 置き場（プロジェクト）が違うときも結び付けない。
  const elsewhere = await capture(config, { source: 'cli', aboutItem: item.key, text: '置き場の違うメモ', occurredAt: at(2) });
  const saved = (await readInputs(config)).filter(i => [missing.inputId, elsewhere.inputId].includes(i.id));
  expect(saved).toHaveLength(2);
  expect(saved.every(i => i.about_item === undefined)).toBe(true);
});

test('作業要約が届いて根拠が変わっても同じ本文の項目へ引き継ぎ、片付いた項目には残り、片付いた後の別の項目へは移らない', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る'), done = await find(vault, 'hub', '説明を書く');
  await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(2) });
  await capture(config, { source: 'cli', text: '半分書けた', project: 'hub', aboutItem: done.key, occurredAt: at(2) });
  await setItemResolution(config, { projectId: 'hub', itemKey: done.key, action: 'resolve', source: 'cli' });
  expect((await find(vault, 'hub', '説明を書く')).notes!.count).toBe(1);
  await report(config, 3, 'hub', '見積もりを取る', '説明を書く');
  const next = await find(vault, 'hub', '見積もりを取る');
  expect(next.key).not.toBe(item.key);
  expect(next.notes!.count).toBe(1);
  expect((await items(vault, 'hub')).find(i => i.text === '説明を書く' && !i.resolution)!.notes).toBeUndefined();
});

test('行動に引き取っても、別の置き場へ移しても、文面を直しても、同じ行動のメモとして読む', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  await addProject(config, { id: 'garden', title: '庭' });
  await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(2) });
  const own = await capture(config, { source: 'cli', kind: 'action', text: '見積もりを3社から取る', project: 'hub', occurredAt: at(3), meta: { action_from_input: item.input_id, action_from_text: item.text, action_from_key: item.key } });
  const action = await find(vault, 'hub', '見積もりを3社から取る');
  expect(action.notes!.count).toBe(1);
  await capture(config, { source: 'cli', text: '3社目を探す', project: 'hub', aboutItem: action.key, occurredAt: at(4) });
  await correctInput(config, own.inputId, { source: 'cli', text: '見積もりを4社から取る', occurredAt: at(5) });
  const edited = await find(vault, 'hub', '見積もりを4社から取る');
  expect(edited.notes!.count).toBe(2);
  const moved = await capture(config, { source: 'cli', kind: 'action', text: '見積もりを4社から取る', project: 'garden', occurredAt: at(6), meta: { action_from_input: own.inputId, action_from_text: '見積もりを4社から取る', action_from_key: edited.key } });
  const there = await find(vault, 'garden', '見積もりを4社から取る');
  expect(there).toMatchObject({ input_id: moved.inputId, notes: { count: 2 } });
  expect((await items(vault, 'hub')).some(i => i.notes)).toBe(false);
});

test('プロジェクトを統合すると統合先の項目のメモになり、統合元のキーでも書け、取り消すと元へ戻る', async () => {
  const { config, vault } = await setup();
  await addProject(config, { id: 'tool', title: 'まとめツール' });
  await report(config, 1, 'tool', '名前を決める');
  const item = await find(vault, 'tool', '名前を決める');
  await capture(config, { source: 'cli', text: '候補は3つ', project: 'tool', aboutItem: item.key, occurredAt: at(2) });
  const hashes = async () => ({ fromHash: await definition(vault, 'tool'), intoHash: await definition(vault, 'hub') });
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', ...(await hashes()), source: 'cli' });
  const merged = await find(vault, 'hub', '名前を決める');
  expect(merged.key).not.toBe(item.key);
  expect(merged.notes!.count).toBe(1);
  // 統合元のキーを持ったままの端末からも、統合先の項目として書ける。
  const late = await capture(config, { source: 'cli', text: '2つに絞った', project: 'tool', aboutItem: item.key, occurredAt: at(3) });
  expect((await readInputs(config)).find(i => i.id === late.inputId)!.about_item).toMatchObject({ project_id: 'hub', item_key: merged.key });
  expect((await find(vault, 'hub', '名前を決める')).notes!.count).toBe(2);
  await unmergeProject(config, { fromId: 'tool', intoId: 'hub', ...(await hashes()), source: 'cli' });
  expect((await find(vault, 'tool', '名前を決める')).notes!.count).toBe(2);
  expect((await items(vault, 'hub')).some(i => i.notes)).toBe(false);
});

test('プロジェクト未定の行動とAIが挙げた行にもメモを書け、メモのある行はほかの行へまとめない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const own = await capture(config, { source: 'cli', kind: 'action', text: '本棚を片付ける', occurredAt: at(1) });
  await capture(config, { source: 'cli', text: 'TODO: 電球を買う', occurredAt: at(1) });
  await capture(config, { source: 'cli', text: 'TODO: 靴を直す', occurredAt: at(1) });
  await organize(config, new MockLlm());
  const { rebuildDashboard } = await import('../src/dashboard.js');
  await rebuildDashboard(config);
  const row = (await items(vault, UNASSIGNED_SCOPE)).find(i => i.text.includes('電球'))!, action = (await items(vault, UNASSIGNED_SCOPE)).find(i => i.input_id === own.inputId)!;
  await capture(config, { source: 'cli', text: '上の段から', aboutItem: action.key, occurredAt: at(2) });
  await capture(config, { source: 'cli', text: 'E17の60形', aboutItem: row.key, occurredAt: at(2) });
  const list = await items(vault, UNASSIGNED_SCOPE);
  expect(list.find(i => i.key === action.key)!.notes!.count).toBe(1);
  expect(list.find(i => i.key === row.key)!.notes!.count).toBe(1);
  // 同じ文面の行が増えても、メモのある行は欄に残る。
  await capture(config, { source: 'cli', text: 'TODO: 電球を買う', occurredAt: '2026-10-01T00:00:00Z' });
  await organize(config, new MockLlm());
  await rebuildDashboard(config);
  expect((await items(vault, UNASSIGNED_SCOPE)).find(i => i.key === row.key)!.notes!.count).toBe(1);
});

test('整理では選んだ項目の文を前提として渡し、同じ項目を二重に作らない', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  const memo = await capture(config, { source: 'cli', text: '2社に頼んだ。来週までに返事が来る。請求先も確かめたい', project: 'hub', aboutItem: item.key, occurredAt: at(2) });
  const plain = await capture(config, { source: 'cli', text: '別のメモ', project: 'hub', occurredAt: at(3) });
  const prompts: string[] = [];
  const llm: LlmClient = { complete: async prompt => {
    prompts.push(prompt);
    return { text: JSON.stringify({ ...empty, next_action_suggestions: ['見積もりを取る。', '請求先を確かめる'], extracted: { current: [], next: [{ text: '見積もりを取る', status: 'proposal' }, { text: '試作が動いた', status: 'proposal', input_id: item.input_id }], open: [{ text: '請求先も確かめたい', status: 'unverified' }] } }) };
  } };
  // 根拠にほかの入力を挙げた抽出は、ふつうのメモでは形式不正になるので、2件目は形の正しい応答を返す。
  await organize(config, llm, { id: memo.inputId });
  const data = JSON.parse(prompts[0]!.slice(prompts[0]!.lastIndexOf(marker) + marker.length));
  expect(data.about_item).toEqual({ section: 'next', text: '見積もりを取る' });
  // 選んだ項目は「片付いたかも」の確認の先頭にも入る。
  expect(data.open_items[0]).toMatchObject({ ref: 'i1', text: '見積もりを取る' });
  expect(prompts[0]).toContain('about_itemは、本人が');
  const result = (await readReceipts(config)).find(r => r.input_id === memo.inputId)!.result!;
  expect(result.next_action_suggestions).toEqual(['請求先を確かめる']);
  expect(result.extracted.next).toEqual([]);
  expect(result.extracted.open).toMatchObject([{ text: '請求先も確かめたい' }]);
  prompts.length = 0;
  await organize(config, { complete: async prompt => { prompts.push(prompt); return { text: JSON.stringify(empty) }; } }, { id: plain.inputId });
  expect(prompts[0]).not.toContain('about_item');
});

test('項目の文の秘密情報は、伏せ字にしてからモデルへ渡す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  await capture(config, { source: 'cli', kind: 'action', text: `鍵 ${secret} を入れ替える`, project: 'hub', occurredAt: at(1) });
  const [item] = await items(vault, 'hub');
  await capture(config, { source: 'cli', text: '明日やる', project: 'hub', aboutItem: item!.key, occurredAt: at(2) });
  const prompts: string[] = [];
  await organize(config, { complete: async prompt => { prompts.push(prompt); return { text: JSON.stringify(empty) }; } });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('about_item');
  expect(prompts[0]).not.toContain(secret);
});

test('受付ファイルから項目についてのメモを保存し、組み合わせの誤りだけを断る', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  const ok = await packet(config, { project: 'hub', about_item: item.key }, '2社に頼んだ');
  const missing = await packet(config, { project: 'hub', about_item: 'f'.repeat(64) }, '見当たらない項目のメモ');
  await packet(config, { project: 'hub', about_item: item.key, continues: item.input_id }, '続き');
  await packet(config, { project: 'hub', about_item: item.key, kind: 'work-summary' }, '要約');
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 2 });
  const inputs = await readInputs(config);
  expect(inputs.find(i => i.source_event_id === ok.requestId)!.about_item!.item_key).toBe(item.key);
  expect(inputs.find(i => i.source_event_id === missing.requestId)).toMatchObject({ text: '見当たらない項目のメモ' });
  expect(inputs.find(i => i.source_event_id === missing.requestId)!.about_item).toBeUndefined();
  expect((await find(vault, 'hub', '見積もりを取る')).notes!.count).toBe(1);
});

test('項目の詳細に最新の訂正の抜粋と経緯を並べ、束ねた記録には選んだ項目を示す', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  const first = await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(2) });
  await correctInput(config, first.inputId, { source: 'cli', text: '3社に頼んだ', occurredAt: at(3) });
  const second = await capture(config, { source: 'cli', text: 'A社から\n返事が来た', project: 'hub', aboutItem: item.key, occurredAt: at(4) });
  const detail = await itemDetail(config, 'hub', item.key);
  expect(detail.notes.map(n => [n.input_id, n.excerpt])).toEqual([[second.inputId, 'A社から 返事が来た'], [first.inputId, '3社に頼んだ']]);
  expect(detail.history.filter(h => h.kind === 'note').map(h => [h.id, h.label])).toEqual([[first.inputId, 'メモを書いた'], [second.inputId, 'メモを書いた']]);
  expect(await bundle(config, [first.inputId], 20000)).toContain('項目についてのメモ: 次の一手「見積もりを取る」');
});

test('取りかかり中の最後に動いた日は、項目についてのメモでも進む', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  await setItemProgress(config, { projectId: 'hub', itemKey: item.key, progress: { since: '2026-11-01' }, source: 'cli' });
  await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(20) });
  const now = await find(vault, 'hub', '見積もりを取る');
  expect(progressTouched(now)).toBe('2026-11-20');
  expect(progressTouched({ ...now, worked: { on: '2026-11-25', input_id: item.input_id, state: 'progressed' } })).toBe('2026-11-25');
  const progress = { since: '2026-11-01', updated: '2026-11-01' };
  expect(progressStale({ ...progress, worked: progressTouched(now) }, '2026-11-30')).toBe(false);
  expect(progressStale(progress, '2026-11-30')).toBe(true);
});

test('ほぼ同じ行へまとめられた項目のキーで書いたメモは、代表の行のメモになる', async () => {
  const { config, vault } = await setup();
  await capture(config, { source: 'cli', kind: 'action', text: '見積もりを取る', project: 'hub', occurredAt: at(2) });
  const list = (await readNowItems(vault, 'hub'))!, folded = list.folds!.find(f => f.text === '見積もりを取る')!;
  expect(list.items.some(i => i.key === folded.key)).toBe(false);
  await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: folded.key, occurredAt: at(3) });
  const lead = (await items(vault, 'hub')).find(i => i.key === folded.into.key)!;
  expect(lead.notes!.count).toBe(1);
});

test('作業要約で根拠が変わった後に片付けても、その項目にメモが残り、次の要約の同じ本文の項目へは移らない', async () => {
  const { config, vault } = await setup(), first = await find(vault, 'hub', '見積もりを取る');
  const memo = await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: first.key, occurredAt: at(2) });
  await report(config, 3, 'hub', '見積もりを取る');
  const second = await find(vault, 'hub', '見積もりを取る');
  await setItemResolution(config, { projectId: 'hub', itemKey: second.key, action: 'resolve', source: 'cli' });
  expect((await items(vault, 'hub')).find(i => i.key === second.key)!.notes).toMatchObject({ count: 1, input_ids: [memo.inputId] });
  expect((await itemDetail(config, 'hub', second.key)).notes.map(n => n.input_id)).toEqual([memo.inputId]);
  await report(config, 4, 'hub', '見積もりを取る');
  const third = (await items(vault, 'hub')).find(i => i.text === '見積もりを取る' && !i.resolution)!;
  expect(third.key).not.toBe(second.key);
  expect(third.notes).toBeUndefined();
  // 新しい項目に書いたメモは、その後の要約へ引き継ぐ。
  const later = await capture(config, { source: 'cli', text: '今年も頼む', project: 'hub', aboutItem: third.key, occurredAt: at(5) });
  await report(config, 6, 'hub', '見積もりを取る');
  expect((await items(vault, 'hub')).find(i => i.text === '見積もりを取る' && !i.resolution)!.notes).toMatchObject({ count: 1, input_ids: [later.inputId] });
});

test('作業要約で根拠が変わった後に行動へ引き取っても、別の置き場へ引き取っても、それまでのメモが付く', async () => {
  const { config, vault } = await setup(), first = await find(vault, 'hub', '見積もりを取る'), other = await find(vault, 'hub', '説明を書く');
  await addProject(config, { id: 'garden', title: '庭' });
  await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: first.key, occurredAt: at(2) });
  await capture(config, { source: 'cli', text: '半分書けた', project: 'hub', aboutItem: other.key, occurredAt: at(2) });
  await report(config, 3, 'hub', '見積もりを取る', '説明を書く');
  const take = async (text: string, project: string) => {
    const row = await find(vault, 'hub', text);
    return capture(config, { source: 'cli', kind: 'action', text: `${text}（確定）`, project, occurredAt: at(4), meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: row.key } });
  };
  await take('見積もりを取る', 'hub'); await take('説明を書く', 'garden');
  expect((await find(vault, 'hub', '見積もりを取る（確定）')).notes!.count).toBe(1);
  expect((await find(vault, 'garden', '説明を書く（確定）')).notes!.count).toBe(1);
  // 引き取った後に出た同じ本文の行へは移らない。
  await report(config, 5, 'hub', '見積もりを取る', '説明を書く');
  expect((await items(vault, 'hub')).filter(i => i.notes).map(i => i.text)).toEqual(['見積もりを取る（確定）']);
});

test('端末の一覧が1つ前の作業要約のままでも、同じ本文の今の項目に結び付ける', async () => {
  const { config, vault } = await setup(), before = await find(vault, 'hub', '見積もりを取る');
  await report(config, 3, 'hub', '見積もりを取る');
  await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: before.key, occurredAt: at(4) });
  const now = await find(vault, 'hub', '見積もりを取る');
  expect(now.key).not.toBe(before.key);
  expect(now.notes!.count).toBe(1);
});

test('訂正したメモの整理と再関連付けでも、選んだ項目の記録の欄はモデルへ渡さない', async () => {
  const { config, vault } = await setup(), item = await find(vault, 'hub', '見積もりを取る');
  const memo = await capture(config, { source: 'cli', text: '2社に頼んだ', project: 'hub', aboutItem: item.key, occurredAt: at(2) });
  await correctInput(config, memo.inputId, { source: 'cli', text: '3社に頼んだ', occurredAt: at(3) });
  const prompts: string[] = [];
  await organize(config, { complete: async prompt => { prompts.push(prompt); return { text: JSON.stringify(empty) }; } });
  const data = JSON.parse(prompts[0]!.slice(prompts[0]!.lastIndexOf(marker) + marker.length));
  expect(data.about_item).toEqual({ section: 'next', text: '見積もりを取る' });
  expect(data.original_input).toMatchObject({ id: memo.inputId });
  expect(prompts[0]).not.toContain(item.key);
});
