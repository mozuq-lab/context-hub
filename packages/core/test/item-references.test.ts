import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { intakeErrorSchema } from '../src/intake/refusals.js';
import { hash } from '../src/storage.js';
import { doctor } from '../src/doctor.js';
import { itemDetail } from '../src/item-detail.js';
import { UNASSIGNED_SCOPE, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { effectiveReferences, itemReferencesSchema, readItemReferences, setItemReferences, type ItemReference } from '../src/item-references.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 見積もりを出す\n- [確認済み] 名前を決める\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const memo = await capture(config, { source: 'file', kind: 'memo', project: 'hub', occurredAt: '2026-10-29T00:00:00Z', receivedAt: '2026-10-29T00:00:00Z', text: '見積もりの単価表 https://example.com/price' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items, memoId: memo.inputId };
}
type Vault = Awaited<ReturnType<typeof fixture>>['vault'];
const now = async (vault: Vault) => (await vault.read('10_projects/hub/NOW.md'))!.replace(/^generated_at: .*$/m, '');

test('資料を添えると項目一覧と詳細に出て、NOWには件数だけを示し、置き換え・外すと元に戻る', async () => {
  const { config, vault, items, memoId } = await fixture();
  const quote = items.find(i => i.text === '見積もりを出す')!, open = items.find(i => i.section === 'open')!;
  const before = await now(vault);
  const refs: ItemReference[] = [{ kind: 'input', input_id: memoId, title: '単価表' }, { kind: 'url', url: 'https://example.com/form' }];
  const first = await setItemReferences(config, { projectId: 'hub', itemKey: quote.key, references: refs, source: 'cli' });
  expect(first.referenceId).toMatch(/^IREF-/);
  // 未解決の項目にも添えられる。
  await setItemReferences(config, { projectId: 'hub', itemKey: open.key, references: [{ kind: 'url', url: 'http://example.com/a' }], source: 'cli' });
  const list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.find(i => i.key === quote.key)!.references).toEqual(refs);
  const text = await now(vault);
  expect(text).toMatch(/見積もりを出す [^\n]* — 資料2件\n/);
  // 名前とURLはNOWに載せない（別AI向けのcontext・bundleの元になるため）。
  expect(text).not.toContain('単価表');
  expect(text).not.toContain('example.com/form');
  const detail = await itemDetail(config, 'hub', quote.key);
  expect(detail.references).toEqual([{ kind: 'input', input_id: memoId, title: '単価表', path: expect.stringMatching(/\.md$/) }, { kind: 'url', url: 'https://example.com/form', title: null }]);
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: quote.key, references: refs, source: 'cli' })).rejects.toThrow('同じ資料');
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: '0'.repeat(64), references: refs, source: 'cli' })).rejects.toThrow('該当する項目がありません');
  await setItemReferences(config, { projectId: 'hub', itemKey: quote.key, references: null, source: 'cli' });
  await setItemReferences(config, { projectId: 'hub', itemKey: open.key, references: null, source: 'cli' });
  expect(await now(vault)).toBe(before);
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: quote.key, references: null, source: 'cli' })).rejects.toThrow('外す資料はありません');
  // 片付けた項目には添えられない。
  await setItemResolution(config, { projectId: 'hub', itemKey: quote.key, action: 'resolve', source: 'cli' });
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: quote.key, references: refs, source: 'cli' })).rejects.toThrow('解決済み');
});

test('資料の形を確かめ、見つからない記録・訂正・行動・秘密情報を含むURLは理由付きで断る', async () => {
  const { config, vault, items, memoId } = await fixture();
  const key = items.find(i => i.text === '名前を決める')!.key;
  for (const bad of [[], [{ kind: 'url', url: 'ftp://example.com' }], [{ kind: 'url', url: 'https://example.com/a b' }], [{ kind: 'input', input_id: memoId }, { kind: 'input', input_id: memoId }],
    Array.from({ length: 6 }, (_, i) => ({ kind: 'url', url: `https://example.com/${i}` })), [{ kind: 'url', url: 'https://example.com', title: ' 前後に空白 ' }]]) {
    expect(itemReferencesSchema.safeParse(bad).success).toBe(false);
  }
  const missing = 'IN-01JZ0000000000000000000000';
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'input', input_id: missing }], source: 'cli' })).rejects.toThrow('見つかりません');
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '電話する' });
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'input', input_id: action.inputId }], source: 'cli' })).rejects.toThrow('メモと作業要約だけ');
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'url', url: 'https://example.com/?token=abcd1234efgh' }], source: 'cli' })).rejects.toThrow('秘密情報');
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'url', url: 'https://example.com/b', title: 'token=abcd1234efgh5678' }], source: 'cli' })).rejects.toMatchObject({ reason: { cause: 'title-secret' } });
  // 名前が変わらない資料は調べ直さない（設定を変えた後でも、ほかの資料を足せる）。
  await setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'url', url: 'https://example.com/b', title: '申込書' }], source: 'cli' });
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'url', url: 'https://example.com/b', title: 'password=hunter2hunter2' }], source: 'cli' })).rejects.toMatchObject({ reason: { cause: 'title-secret' } });
  await setItemReferences(config, { projectId: 'hub', itemKey: key, references: null, source: 'cli' });
  // 受付では理由付きの拒否として記録し、再試行しない。
  const refused = await packet(config, { operation: 'item-references', source: 'flutter', project_id: 'hub', item_key: key, references: [{ kind: 'input', input_id: missing }], confirmed: true }, '');
  await ingest(config);
  const error = intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(refused.path)}.json`))!));
  expect(error.reason).toEqual({ code: 'item-references-refused', cause: 'input-missing' });
  expect(error.code).toContain('見つかりません');
  expect((await readItemReferences(vault)).records).toHaveLength(2);
});

test('受付ファイルの資料の依頼を反映し、同じ受付IDは重複させず、不正な記録はdoctorで示す', async () => {
  const { config, vault, items, memoId } = await fixture();
  const key = items[0]!.key, references = [{ kind: 'input', input_id: memoId }], fields = { operation: 'item-references', source: 'flutter', project_id: 'hub', item_key: key, references, confirmed: true };
  expect(intakeFeatures(config)).toMatchObject({ item_references: { max: 5, title_max_chars: 100, url_max_chars: 500 } });
  expect(intakeFeatures(config).operations.at(-1)).toBe('item-references');
  await packet(config, { ...fields, references: [] }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, '本文は不可'); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'item-references', result: { projectId: 'hub', itemKey: key, deduped: false } });
  const { records } = await readItemReferences(vault);
  expect(records).toMatchObject([{ id: (receipt.result as { referenceId: string }).referenceId, source: 'flutter', source_event_id: p.requestId, references }]);
  expect(await setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'input', input_id: memoId }], source: 'flutter', sourceEventId: p.requestId })).toMatchObject({ deduped: true });
  await expect(setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'url', url: 'https://example.com' }], source: 'flutter', sourceEventId: p.requestId })).rejects.toThrow('別の資料');
  // 別の端末から同じ資料の依頼が重なっても、受け付けて何も記録しない。
  expect(await setItemReferences(config, { projectId: 'hub', itemKey: key, references: [{ kind: 'input', input_id: memoId }], source: 'flutter', sourceEventId: 'REQ-other' })).toMatchObject({ deduped: true });
  await packet(config, { ...fields, references: null }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readNowItems(vault, 'hub'))!.items[0]!.references).toBeUndefined();
  await vault.write('90_system/item-references/IREF-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('次の一手に添えた資料の記録が不正です: 90_system/item-references/IREF-01JZ0000000000000000000000.json');
});

test('AIの行を行動にしたとき・行動を移したとき、資料を行動へ写す', async () => {
  const { config, vault, items, memoId } = await fixture();
  const quote = items.find(i => i.text === '見積もりを出す')!;
  const refs: ItemReference[] = [{ kind: 'input', input_id: memoId }];
  await setItemReferences(config, { projectId: 'hub', itemKey: quote.key, references: refs, source: 'cli' });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '見積もりを出す', meta: { action_from_input: quote.input_id, action_from_text: quote.text, action_from_key: quote.key } });
  const list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.find(i => i.input_id === taken.inputId)!.references).toEqual(refs);
  expect(list.filter(i => i.references).length).toBe(1);
  const { moveAction } = await import('../src/action-moves.js');
  const moved = list.find(i => i.input_id === taken.inputId)!;
  const result = await moveAction(config, { from: 'hub', itemKey: moved.key, to: UNASSIGNED_SCOPE, source: 'cli', occurredAt: new Date().toISOString() });
  const unassigned = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.input_id === result.inputId)!;
  expect(unassigned.references).toEqual(refs);
});

test('引き継ぎの規則は札と同じで、外した記録の後は引き継がない', () => {
  const rec = (n: number, key: string, references: ItemReference[] | null) => ({ schema_version: 1 as const, id: `IREF-01JZ00000000000000000000${n}0`.slice(0, 31), project_id: 'p', item_key: key, section: 'next' as const, text: '同じ', input_id: 'IN-01JZ0000000000000000000000', references, source: 'cli', created_at: '2026-11-01T00:00:00Z' });
  const item = (key: string) => ({ key, section: 'next' as const, text: '同じ', input_id: 'IN-01JZ0000000000000000000000', resolution: null });
  const url: ItemReference[] = [{ kind: 'url', url: 'https://example.com' }];
  expect(effectiveReferences([rec(1, 'K1', url)], 'p', [item('K2')], new Set()).get('K2')).toEqual(url);
  expect(effectiveReferences([rec(1, 'K1', url), rec(2, 'K2', null)], 'p', [item('K3')], new Set()).size).toBe(0);
});
