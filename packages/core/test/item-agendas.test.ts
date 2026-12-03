import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { effectiveAgendas, readItemAgendas, setItemAgenda } from '../src/item-agendas.js';
import { personPagePath, rebuildPeople, setPerson } from '../src/people.js';
import { unassignedItemKey } from '../src/unassigned-actions.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', aliases: ['田中'], source: 'cli' });
  await setPerson(config, { personId: 'sato', action: 'add', name: '佐藤さん', source: 'cli' });
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items };
}
const page = async (vault: Awaited<ReturnType<typeof fixture>>['vault'], id: string) => (await vault.read(personPagePath(id)))!;

test('話す相手を付けると項目一覧と人の画面の先頭に出て、NOWには相手を載せず、外すと元に戻る', async () => {
  const { config, vault, items } = await fixture();
  const [show, name] = items as [typeof items[0], typeof items[0]];
  const before = (await vault.read('10_projects/hub/NOW.md'))!;
  const first = await setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: 'tanaka', source: 'cli' });
  expect(first.agendaId).toMatch(/^AGD-/);
  await setItemAgenda(config, { projectId: 'hub', itemKey: name.key, person: 'sato', source: 'cli' });
  const listed = (await readNowItems(vault, 'hub'))!.items;
  expect(listed.find(i => i.key === show.key)!.agenda).toEqual({ id: first.agendaId, person: 'tanaka' });
  expect(listed.find(i => i.key === name.key)!.agenda?.person).toBe('sato');
  expect(listed.find(i => i.text === '説明を書く')!.agenda).toBeUndefined();
  // NOWは別AI向けの資料の元なので、話す相手を載せない。
  const strip = (t: string) => t.replace(/\n(generated_at|generated_hash)[^\n]*/g, '');
  expect(strip((await vault.read('10_projects/hub/NOW.md'))!)).toBe(strip(before));

  await rebuildPeople(config);
  const tanaka = await page(vault, 'tanaka');
  expect(tanaka).toContain('## 次に話すこと（1件）\n- [集約ツール](../../10_projects/hub/NOW.md) 次の一手: 利用者に見せる\n');
  expect(tanaka.indexOf('## 次に話すこと')).toBeLessThan(tanaka.indexOf('## 未完了の次の一手・未解決'));
  expect(tanaka).toContain('agenda_items: 1');
  expect(tanaka).toContain('次に話すこと 1件');
  expect(await page(vault, 'sato')).toContain('次の一手: 名前を決める');

  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: 'tanaka', source: 'cli' })).rejects.toThrow('同じ相手');
  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: '0'.repeat(64), person: 'tanaka', source: 'cli' })).rejects.toThrow('該当する項目がありません');
  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: 'suzuki', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'person-missing' } });
  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: 'Bad Id', source: 'cli' })).rejects.toThrow();
  // 相手を変えると最後の記録が効く。
  await setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: 'sato', source: 'cli' });
  await rebuildPeople(config);
  expect(await page(vault, 'tanaka')).not.toContain('## 次に話すこと');
  expect(await page(vault, 'tanaka')).not.toContain('agenda_items');
  expect(await page(vault, 'sato')).toContain('## 次に話すこと（2件）');
  await setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: null, source: 'cli' });
  await setItemAgenda(config, { projectId: 'hub', itemKey: name.key, person: null, source: 'cli' });
  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: null, source: 'cli' })).rejects.toThrow('外す「次に話すこと」はありません');
  expect((await readNowItems(vault, 'hub'))!.items.every(i => i.agenda === undefined)).toBe(true);
});

test('名前が本文に出てくる項目は、話す相手にしたら「次に話すこと」にだけ載せ、未完了の一覧に重ねない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: '## 次の一手\n- [確認済み] 田中さんに見積もりを聞く\n- [確認済み] 田中さんに日程を送る' });
  await organize(config, new MockLlm());
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', source: 'cli' });
  const [ask] = (await readNowItems(vault, 'hub'))!.items;
  await setItemAgenda(config, { projectId: 'hub', itemKey: ask!.key, person: 'tanaka', source: 'cli' });
  await rebuildPeople(config);
  const text = await page(vault, 'tanaka');
  expect(text).toContain('## 次に話すこと（1件）\n- [集約ツール](../../10_projects/hub/NOW.md) 次の一手: 田中さんに見積もりを聞く\n');
  expect(text).toContain('## 未完了の次の一手・未解決（1件）\n- [集約ツール](../../10_projects/hub/NOW.md) 次の一手: 田中さんに日程を送る\n');
});

test('プロジェクト未定の行動にも付けられ、人の画面にプロジェクト未定として載り、片付けると外れる', async () => {
  const { config, vault } = await workflowSetup(roots);
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', source: 'cli' });
  const saved = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '旅行のお土産を渡す' });
  await rebuildDashboard(config);
  const key = unassignedItemKey(saved.inputId, '旅行のお土産を渡す');
  await setItemAgenda(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, person: 'tanaka', source: 'cli' });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.agenda?.person).toBe('tanaka');
  await rebuildPeople(config);
  expect(await page(vault, 'tanaka')).toContain('## 次に話すこと（1件）\n- プロジェクト未定 次の一手: 旅行のお土産を渡す\n');
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, action: 'resolve', source: 'cli' });
  await rebuildPeople(config);
  expect(await page(vault, 'tanaka')).not.toContain('## 次に話すこと');
});

test('引き継ぎの規則は日付と同じで、外した記録より前の古い印を引き継がない', () => {
  const rec = (n: number, key: string, person: string | null) => ({ schema_version: 1 as const, id: `AGD-0000000000000000000000000${n}`, project_id: 'p', item_key: key, section: 'next' as const, text: '見積もりを聞く', input_id: 'IN-00000000000000000000000000', person, source: 'cli', created_at: '2026-11-01T00:00:00Z' });
  const item = (key: string) => ({ key, section: 'next', text: '見積もりを聞く', resolution: null });
  expect(effectiveAgendas([rec(1, 'K1', 'tanaka')], 'p', [item('K2')], new Set()).get('K2')?.person).toBe('tanaka');
  expect(effectiveAgendas([rec(1, 'K1', 'tanaka'), rec(2, 'K2', null)], 'p', [item('K3')], new Set()).size).toBe(0);
  expect(effectiveAgendas([rec(1, 'K1', 'tanaka'), rec(2, 'K2', 'sato')], 'p', [item('K2')], new Set()).get('K2')?.person).toBe('sato');
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、登録していない人は理由付きで断り、不正な記録はdoctorで示す', async () => {
  const { config, vault, items } = await fixture();
  const key = items[0]!.key, fields = { operation: 'item-agenda', source: 'flutter', project_id: 'hub', item_key: key, person: 'tanaka', confirmed: true };
  expect(intakeFeatures(config).operations).toContain('item-agenda');
  await packet(config, { ...fields, person: 'Bad Id' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, person: undefined }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, '本文は不可'); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'item-agenda', result: { projectId: 'hub', itemKey: key, deduped: false } });
  const { records } = await readItemAgendas(vault);
  expect(records).toMatchObject([{ id: (receipt.result as { agendaId: string }).agendaId, source: 'flutter', source_event_id: p.requestId, person: 'tanaka', section: 'next', text: '利用者に見せる' }]);
  expect(await setItemAgenda(config, { projectId: 'hub', itemKey: key, person: 'tanaka', source: 'flutter', sourceEventId: p.requestId })).toMatchObject({ deduped: true, agendaId: records[0]!.id });
  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: key, person: 'sato', source: 'flutter', sourceEventId: p.requestId })).rejects.toThrow('別の「次に話すこと」');
  // 同じ依頼が重なっても、再試行させずに受け付ける。
  await packet(config, fields, '');
  expect((await ingest(config))).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readItemAgendas(vault)).records).toHaveLength(1);
  // 登録していない人は理由付きで断る（再試行しない）。
  await packet(config, { ...fields, person: 'suzuki' }, '');
  expect((await ingest(config)).rejected).toBe(1);
  // nullで外せる。
  await packet(config, { ...fields, person: null }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readNowItems(vault, 'hub'))!.items[0]!.agenda).toBeUndefined();

  await vault.write('90_system/item-agendas/AGD-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('次に話すことの記録が不正です: 90_system/item-agendas/AGD-01JZ0000000000000000000000.json');
});

test('片付いた項目の印は戻すまで変えず、戻すと片付ける前の相手のまま戻る', async () => {
  const { config, vault, items } = await fixture();
  const key = items[0]!.key;
  await setItemAgenda(config, { projectId: 'hub', itemKey: key, person: 'tanaka', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', source: 'cli' });
  await expect(setItemAgenda(config, { projectId: 'hub', itemKey: key, person: null, source: 'cli' })).rejects.toThrow('解決済み');
  await rebuildPeople(config);
  expect(await page(vault, 'tanaka')).not.toContain('## 次に話すこと');
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'reopen', source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === key)!.agenda?.person).toBe('tanaka');
});

test('AIの行を行動にしたとき・行動を移したとき、話す相手を行動へ写し、元の行には重ねない', async () => {
  const { config, vault, items } = await fixture();
  const show = items.find(i => i.text === '利用者に見せる')!;
  await setItemAgenda(config, { projectId: 'hub', itemKey: show.key, person: 'tanaka', source: 'cli' });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '利用者に見せる', meta: { action_from_input: show.input_id, action_from_text: show.text, action_from_key: show.key } });
  let list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.find(i => i.input_id === taken.inputId)!.agenda?.person).toBe('tanaka');
  expect(list.filter(i => i.agenda).length).toBe(1);
  const raw = (await readItemAgendas(vault, { raw: true })).records.filter(r => r.input_id === taken.inputId);
  expect(raw[0]!.source_event_id).toMatch(/^take-over:/);
  const { moveAction } = await import('../src/action-moves.js');
  const moved = list.find(i => i.input_id === taken.inputId)!;
  await moveAction(config, { from: 'hub', itemKey: moved.key, to: UNASSIGNED_SCOPE, source: 'cli', occurredAt: new Date().toISOString() });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '利用者に見せる')!.agenda?.person).toBe('tanaka');
  list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.some(i => i.agenda)).toBe(false);
});
