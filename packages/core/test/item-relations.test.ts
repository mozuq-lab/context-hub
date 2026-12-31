import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm, type OpenItemRef } from '../src/llm.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { dismissResolutionHint } from '../src/resolution-hints.js';
import { undoAnswer } from '../src/answer-undo-actions.js';
import { doctor } from '../src/doctor.js';
import { intakeFeatures } from '../src/intake.js';
import { itemRelationsPath, modelRelations, readItemRelations } from '../src/item-relations.js';
import { itemTitlesPath, readItemTitles } from '../src/item-titles.js';
import { Vault } from '../src/storage.js';
import type { LlmClient } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n## 未解決\n- 配布方法が決まっていない';
const at = (day: number) => `2026-10-${String(day).padStart(2, '0')}T00:00:00Z`;
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(1), receivedAt: at(1), text: summary });
  await organize(config, new MockLlm());
  const memo = async (text: string, day: number, more: object = {}, llm: LlmClient = new MockLlm()) => {
    const r = await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: at(day), receivedAt: at(day), text, ...more } as Parameters<typeof capture>[1]);
    await organize(config, llm); return r.inputId;
  };
  const item = async (text: string, project = 'hub') => (await readNowItems(vault, project))!.items.find(i => i.text === text);
  return { config, vault, memo, item };
}

test('メモが触れている項目を、引用と一緒に項目一覧へ載せる。NOWと処理記録には入れない', async () => {
  const { config, vault, memo, item } = await fixture();
  const first = await memo('候補を3つ考えた\n関連: 名前を決める', 2), second = await memo('短い名前がよさそう\n関連: 名前を決める', 3);
  expect((await item('名前を決める'))!.related).toEqual([{ input_id: second, quote: '関連: 名前を決める' }, { input_id: first, quote: '関連: 名前を決める' }]);
  expect((await item('利用者に見せる'))!.related).toBeUndefined();
  expect(await vault.read(`90_system/receipts/${first}.json`)).not.toContain('related');
  expect((await vault.read('10_projects/hub/NOW.md'))!.match(/関連: 名前を決める/g)).toBeNull();
  expect(intakeFeatures(config).item_related).toEqual({ max_per_item: 10 });
  expect((await doctor(config)).issues).toEqual([]);
  // 片付けた後も残る。
  await setItemResolution(config, { projectId: 'hub', itemKey: (await item('名前を決める'))!.key, action: 'resolve', source: 'cli' });
  expect((await item('名前を決める'))!.related).toHaveLength(2);
});

test('違うと見送った組と、訂正が未反映のメモは出さない。訂正を読み直すと置き換わる', async () => {
  const { config, vault, memo, item } = await fixture();
  const first = await memo('関連: 名前を決める', 2), second = await memo('写真を撮った\n関連: 利用者に見せる', 3);
  await dismissResolutionHint(config, { projectId: 'hub', itemKey: (await item('名前を決める'))!.key, inputId: first, source: 'cli' });
  expect((await item('名前を決める'))!.related).toBeUndefined();
  await correctInput(config, second, { text: '関連: 名前を決める', source: 'cli', occurredAt: at(4) });
  await correctInput(config, first, { text: '書き直した\n関連: 名前を決める', source: 'cli', occurredAt: at(4) });
  const { rebuildNow } = await import('../src/views.js'); await rebuildNow(config, 'hub');
  expect((await item('利用者に見せる'))!.related).toBeUndefined();
  await organize(config, new MockLlm());
  expect((await item('利用者に見せる'))!.related).toBeUndefined();
  expect((await item('名前を決める'))!.related).toEqual([{ input_id: second, quote: '関連: 名前を決める' }]);
  expect((await readItemRelations(vault)).relations.map(r => [r.memo_id, r.dismissal_id !== undefined]).sort()).toEqual([[first, true], [second, false]].sort());
});

test('片付いたかもに挙がった項目と、本人が選んだ項目には付けない。同じ項目が作業要約で挙がり直しても引き継ぐ', async () => {
  const { config, memo, item } = await fixture();
  await memo('完了: 利用者に見せる\n関連: 利用者に見せる', 2);
  expect((await item('利用者に見せる'))!.hints).toHaveLength(1); expect((await item('利用者に見せる'))!.related).toBeUndefined();
  const name = (await item('名前を決める'))!;
  await memo('関連: 名前を決める', 2, { aboutItem: name.key });
  expect((await item('名前を決める'))!.notes!.count).toBe(1); expect((await item('名前を決める'))!.related).toBeUndefined();
  const linked = await memo('関連: 名前を決める', 3);
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(5), receivedAt: at(5), text: summary }); await organize(config, new MockLlm());
  const renewed = (await item('名前を決める'))!;
  expect(renewed.key).not.toBe(name.key); expect(renewed.related).toEqual([{ input_id: linked, quote: '関連: 名前を決める' }]);
});

test('統合したプロジェクトの項目へ引き継ぐ', async () => {
  const { config, vault, memo, item } = await fixture();
  await addProject(config, { id: 'big', title: '大きい計画' });
  const linked = await memo('関連: 名前を決める', 2), catalog = await readProjectCatalog(vault), hashOf = (id: string) => catalog.find(p => p.id === id)!.hash;
  await mergeProjects(config, { fromId: 'hub', intoId: 'big', fromHash: hashOf('hub'), intoHash: hashOf('big'), source: 'cli' });
  expect((await item('名前を決める', 'big'))!.related).toEqual([{ input_id: linked, quote: '関連: 名前を決める' }]);
});

test('統合していた間に統合先の項目へつながったメモは、取り消すと残さない。もう一度統合すると戻る', async () => {
  const { config, vault, memo, item } = await fixture();
  await addProject(config, { id: 'big', title: '大きい計画' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'big', occurredAt: at(1), receivedAt: at(1), text: '## 次の一手\n- [確認済み] 予算を決める' }); await organize(config, new MockLlm());
  const request = async () => { const catalog = await readProjectCatalog(vault), hashOf = (id: string) => catalog.find(p => p.id === id)!.hash; return { fromId: 'hub', intoId: 'big', fromHash: hashOf('hub'), intoHash: hashOf('big'), source: 'cli' }; };
  await mergeProjects(config, await request());
  await memo('関連: 予算を決める', 2);
  expect((await item('予算を決める', 'big'))!.related).toHaveLength(1);
  await unmergeProject(config, await request());
  expect((await item('予算を決める', 'big'))!.related).toBeUndefined();
});

test('見送りは、項目の根拠が変わっても・行動に引き取っても効く。取り消すとまた出る', async () => {
  const { config, memo, item } = await fixture();
  const linked = await memo('関連: 名前を決める', 2), summaryAgain = async (day: number) => { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(day), receivedAt: at(day), text: summary }); await organize(config, new MockLlm()); };
  await summaryAgain(5);
  const { dismissalId } = await dismissResolutionHint(config, { projectId: 'hub', itemKey: (await item('名前を決める'))!.key, inputId: linked, source: 'cli' });
  await summaryAgain(6);
  expect((await item('名前を決める'))!.related).toBeUndefined();
  const row = (await item('名前を決める'))!;
  await capture(config, { source: 'cli', kind: 'action', text: '名前を決める', project: 'hub', occurredAt: at(7), meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: row.key } });
  expect((await item('名前を決める'))!.action).toBeDefined(); expect((await item('名前を決める'))!.related).toBeUndefined();
  await undoAnswer(config, { answerId: dismissalId, source: 'cli' });
  expect((await item('名前を決める'))!.related).toEqual([{ input_id: linked, quote: '関連: 名前を決める' }]);
});

test('項目のキーが変わった後に、古い一覧のキーで見送っても効く', async () => {
  // 0はつながりを残したときのキー、1はその後に一度変わったときのキー。
  for (const asked of [0, 1]) {
    const { config, memo, item } = await fixture(), keys: string[] = [];
    const summaryAgain = async (day: number) => { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(day), receivedAt: at(day), text: summary }); await organize(config, new MockLlm()); };
    const linked = await memo('関連: 名前を決める', 2);
    for (const day of [5, 6]) { keys.push((await item('名前を決める'))!.key); await summaryAgain(day); }
    expect((await item('名前を決める'))!.related).toHaveLength(1); expect(keys).not.toContain((await item('名前を決める'))!.key);
    await dismissResolutionHint(config, { projectId: 'hub', itemKey: keys[asked]!, inputId: linked, source: 'cli' });
    expect((await item('名前を決める'))!.related).toBeUndefined();
    await summaryAgain(7); expect((await item('名前を決める'))!.related).toBeUndefined();
  }
});

test('見送りの記録だけ残して止まり、NOWを作り直した後に再送されても、次にキーが変わった後まで効く', async () => {
  const { config, vault, memo, item } = await fixture();
  const summaryAgain = async (day: number) => { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(day), receivedAt: at(day), text: summary }); await organize(config, new MockLlm()); };
  const linked = await memo('関連: 名前を決める', 2); await summaryAgain(5);
  const before = (await vault.read(itemRelationsPath))!, request = { projectId: 'hub', itemKey: (await item('名前を決める'))!.key, inputId: linked, source: 'cli', sourceEventId: 'd-1' };
  await dismissResolutionHint(config, request);
  // つながりに印を付ける前に止まり、別の処理がNOWを作り直したのと同じ状態。
  await vault.write(itemRelationsPath, before); const { rebuildNow } = await import('../src/views.js'); await rebuildNow(config, 'hub');
  expect((await item('名前を決める'))!.related).toBeUndefined();
  expect(await dismissResolutionHint(config, request)).toMatchObject({ deduped: true });
  await summaryAgain(6); expect((await item('名前を決める'))!.related).toBeUndefined();
});

test('ほぼ同じ行にまとめた行のつながりは、代表の行に載せる', async () => {
  const { config, memo, item } = await fixture();
  const linked = await memo('関連: 名前を決める', 2);
  await capture(config, { source: 'cli', kind: 'action', text: '名前を決める。', project: 'hub', occurredAt: at(3) }); await organize(config, new MockLlm());
  expect(await item('名前を決める')).toBeUndefined();
  expect((await item('名前を決める。'))!.related).toEqual([{ input_id: linked, quote: '関連: 名前を決める' }]);
});

test('プロジェクトを指定しないメモと作業要約では頼まない。出力が上限を超えたら、つながりを頼まずに読み直す', async () => {
  const { config, vault, memo } = await fixture(), prompts: string[] = [], inner = new MockLlm();
  const llm = (fail = false): LlmClient => ({ complete: async (prompt, opts) => { prompts.push(prompt); if (fail && prompts.length === 1) throw new Error('infer:output-limit'); return inner.complete(prompt, opts); } });
  await memo('関連: 名前を決める', 2, { project: undefined }, llm());
  expect(prompts.at(-1)).not.toContain('related_items');
  await memo('## 次の一手\n- 関連: 名前を決める', 2, { kind: 'work-summary', tool: 'codex' }, llm());
  expect(prompts.at(-1)).not.toContain('related_items');
  prompts.length = 0;
  await memo('関連: 名前を決める', 3, {}, llm(true));
  expect(prompts.map(p => p.includes('任意キーrelated_items'))).toEqual([true, false]);
  await vault.write(itemRelationsPath, '{'); expect((await doctor(config)).issues.join()).toContain(itemRelationsPath);
});

test('つながりのファイルを開けなくても、NOWを作り直せる', async () => {
  const { config, vault, item } = await fixture();
  await mkdir(join(config.vaultPath, itemRelationsPath), { recursive: true });
  await setItemResolution(config, { projectId: 'hub', itemKey: (await item('名前を決める'))!.key, action: 'resolve', source: 'cli' });
  expect((await item('名前を決める'))!.resolution).toBeDefined();
  expect(await readItemRelations(vault)).toEqual({ relations: [], readable: false });
  expect((await doctor(config)).issues.join()).toContain(itemRelationsPath);
});

test('見せていない項目・本文にない引用・短い引用・4件目を捨てる', () => {
  const items = [1, 2, 3, 4, 5].map((n): OpenItemRef => ({ ref: `i${n}`, key: String(n).repeat(64), section: 'next', text: `項目${n}`, source: { input_id: 'IN-01JZ0000000000000000000000', text: `項目${n}` } }));
  const pick = (list: unknown, except: string[] = []) => modelRelations(JSON.stringify({ related_items: list }), items, '見積もりを取った。名前も考えた', new Set(except)).map(r => r.item.ref);
  const quote = '見積もりを取った';
  expect(pick([{ item: 'i9', quote }, { item: 'i1', quote: '見積もりが済んだ' }, { item: 'i2', quote: '名前' }, 'x', { item: 'i3', quote }, { item: 'i3', quote }])).toEqual(['i3']);
  expect(pick(items.map(i => ({ item: i.ref, quote })), [items[0]!.key])).toEqual(['i2', 'i3', 'i4']);
  expect(pick('x')).toEqual([]); expect(modelRelations('{', items, quote, new Set())).toEqual([]);
});

test('見出しとつながりのファイルを書けなくても、メモの整理は終わる', async () => {
  const { config, vault, memo } = await fixture(); let calls = 0;
  const llm: LlmClient = { complete: (prompt, opts) => { calls += 1; return new MockLlm().complete(prompt, opts); } };
  for (const path of [itemRelationsPath, itemTitlesPath]) await mkdir(join(config.vaultPath, path), { recursive: true });
  const id = await memo('関連: 名前を決める\n候補を3つ考えたので、来週の打ち合わせで見せて、どれにするかを決めたい', 2, {}, llm);
  expect(JSON.parse((await vault.read(`90_system/receipts/${id}.json`))!)).toMatchObject({ status: 'organized' });
  expect((await organize(config, llm)).processed).toBe(0); expect(calls).toBe(1);
});

test('一時的に読めないだけのときは、ためた見出しとつながりを上書きしない', async () => {
  const { config, vault, memo } = await fixture(), text = '候補を3つ考えたので、来週の打ち合わせで見せて、どれにするかを決めたい';
  const first = await memo('関連: 名前を決める', 2); await memo(`## 次の一手\n- [確認済み] ${text}`, 3, { kind: 'work-summary', tool: 'codex' });
  expect((await readItemTitles(vault)).size).toBeGreaterThan(0);
  const titles = await vault.read(itemTitlesPath), relations = await vault.read(itemRelationsPath); expect(relations).toContain(first);
  const original = Vault.prototype.read, spy = vi.spyOn(Vault.prototype, 'read').mockImplementation(async function (this: Vault, ...args: Parameters<Vault['read']>) {
    if (args[0] === itemRelationsPath || args[0] === itemTitlesPath) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return original.apply(this, args);
  });
  try { await memo(`関連: 利用者に見せる\n${text}ので、${text}`, 4); } finally { spy.mockRestore(); }
  expect(await vault.read(itemRelationsPath)).toBe(relations); expect(await vault.read(itemTitlesPath)).toBe(titles);
});

test('まとめた行の代表が変わった後・行動の文面を直した後も、前のキーで見送れる', async () => {
  const { config, vault, memo, item } = await fixture(), both = summary.replace('- [確認済み] 名前を決める', '- [確認済み] 名前を決める\n- [確認済み] 名前を決める。');
  const again = async (day: number) => { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(day), receivedAt: at(day), text: both }); await organize(config, new MockLlm()); };
  const holder = async (memoId: string) => (await readNowItems(vault, 'hub'))!.items.find(i => i.related?.some(r => r.input_id === memoId));
  const folded = await memo('関連: 名前を決める', 2); await again(5);
  const row = (await readNowItems(vault, 'hub'))!, into = row.folds![0]!.into;
  expect((await holder(folded))!.key).toBe(into.key);
  // どちらの行が代表でも、もう片方の文面・前の根拠のキーで見送れる。
  await again(6);
  for (const text of ['名前を決める', '名前を決める。']) {
    const old = [...row.items, ...row.folds!].find(i => i.text === text)!;
    const { dismissalId } = await dismissResolutionHint(config, { projectId: 'hub', itemKey: old.key, inputId: folded, source: 'cli' });
    expect(await holder(folded)).toBeUndefined();
    await undoAnswer(config, { answerId: dismissalId, source: 'cli' }); expect(await holder(folded)).toBeDefined();
  }

  const linked = await memo('関連: 利用者に見せる', 7), from = (await item('利用者に見せる'))!;
  const action = await capture(config, { source: 'cli', kind: 'action', text: '利用者3人に見せる', project: 'hub', occurredAt: at(8), meta: { action_from_input: from.input_id, action_from_text: from.text, action_from_key: from.key } });
  const old = (await item('利用者3人に見せる'))!; expect(old.related).toHaveLength(1);
  await correctInput(config, action.inputId, { text: '利用者5人に見せる', source: 'cli', occurredAt: at(9) });
  expect((await item('利用者5人に見せる'))!.key).not.toBe(old.key);
  await dismissResolutionHint(config, { projectId: 'hub', itemKey: old.key, inputId: linked, source: 'cli' });
  expect((await item('利用者5人に見せる'))!.related).toBeUndefined();
});

test('文面を変えて引き取った行動のつながりも、止まった後の再送で見送ったままになる。同じメモの別の項目は消さない', async () => {
  const { config, vault, memo, item } = await fixture(), { rebuildNow } = await import('../src/views.js');
  const linked = await memo('関連: 名前を決める\n関連: 利用者に見せる', 2), from = (await item('名前を決める'))!;
  const action = await capture(config, { source: 'cli', kind: 'action', text: '名前を三案に絞る', project: 'hub', occurredAt: at(3), meta: { action_from_input: from.input_id, action_from_text: from.text, action_from_key: from.key } });
  const before = (await vault.read(itemRelationsPath))!, request = { projectId: 'hub', itemKey: (await item('名前を三案に絞る'))!.key, inputId: linked, source: 'cli', sourceEventId: 'd-1' };
  await dismissResolutionHint(config, request);
  await vault.write(itemRelationsPath, before); await rebuildNow(config, 'hub'); await dismissResolutionHint(config, request);
  await correctInput(config, action.inputId, { text: '名前を二案に絞る', source: 'cli', occurredAt: at(4) });
  expect((await item('名前を二案に絞る'))!.related).toBeUndefined();
  expect((await item('利用者に見せる'))!.related).toHaveLength(1);
});

test('つながりのファイルを開けない間の見送りは、やり直してもらい、次は受け付ける', async () => {
  const { config, vault, memo, item } = await fixture(), linked = await memo('関連: 名前を決める', 2);
  const request = { projectId: 'hub', itemKey: (await item('名前を決める'))!.key, inputId: linked, source: 'cli', sourceEventId: 'd-1' };
  await rm(join(config.vaultPath, itemRelationsPath)); await mkdir(join(config.vaultPath, itemRelationsPath));
  await expect(dismissResolutionHint(config, request)).rejects.toThrow();
  expect((await item('名前を決める'))!.related).toBeUndefined();
  expect(await dismissResolutionHint(config, request)).toMatchObject({ deduped: true });
  expect((await readItemRelations(vault)).readable).toBe(false);
});

test('統合を取り消した後に、統合先だったときのキーで見送っても、元のプロジェクトの一覧からすぐに下がる', async () => {
  const { config, vault, memo, item } = await fixture();
  await addProject(config, { id: 'big', title: '大きい計画' });
  const linked = await memo('関連: 名前を決める', 2);
  const request = async () => { const catalog = await readProjectCatalog(vault), hashOf = (id: string) => catalog.find(p => p.id === id)!.hash; return { fromId: 'hub', intoId: 'big', fromHash: hashOf('hub'), intoHash: hashOf('big'), source: 'cli' }; };
  await mergeProjects(config, await request());
  const { key } = (await item('名前を決める', 'big'))!;
  await unmergeProject(config, await request());
  expect((await item('名前を決める'))!.related).toHaveLength(1);
  await dismissResolutionHint(config, { projectId: 'big', itemKey: key, inputId: linked, source: 'cli' });
  expect((await item('名前を決める'))!.related).toBeUndefined();
});
