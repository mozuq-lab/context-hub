import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import { mergeProjects } from '../src/project-merges.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm, type OpenItemRef } from '../src/llm.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { dismissResolutionHint } from '../src/resolution-hints.js';
import { doctor } from '../src/doctor.js';
import { intakeFeatures } from '../src/intake.js';
import { itemRelationsPath, modelRelations, readItemRelations } from '../src/item-relations.js';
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
  const { rebuildNow } = await import('../src/views.js'); await rebuildNow(config, 'hub');
  expect((await item('利用者に見せる'))!.related).toBeUndefined();
  await organize(config, new MockLlm());
  expect((await item('利用者に見せる'))!.related).toBeUndefined();
  expect((await item('名前を決める'))!.related).toEqual([{ input_id: second, quote: '関連: 名前を決める' }]);
  expect((await readItemRelations(vault)).relations.map(r => r.memo_id)).toEqual([first, second]);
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

test('見せていない項目・本文にない引用・短い引用・4件目を捨てる', () => {
  const items = [1, 2, 3, 4, 5].map((n): OpenItemRef => ({ ref: `i${n}`, key: String(n).repeat(64), section: 'next', text: `項目${n}`, source: { input_id: 'IN-01JZ0000000000000000000000', text: `項目${n}` } }));
  const pick = (list: unknown, except: string[] = []) => modelRelations(JSON.stringify({ related_items: list }), items, '見積もりを取った。名前も考えた', new Set(except)).map(r => r.item.ref);
  const quote = '見積もりを取った';
  expect(pick([{ item: 'i9', quote }, { item: 'i1', quote: '見積もりが済んだ' }, { item: 'i2', quote: '名前' }, 'x', { item: 'i3', quote }, { item: 'i3', quote }])).toEqual(['i3']);
  expect(pick(items.map(i => ({ item: i.ref, quote })), [items[0]!.key])).toEqual(['i2', 'i3', 'i4']);
  expect(pick('x')).toEqual([]); expect(modelRelations('{', items, quote, new Set())).toEqual([]);
});
