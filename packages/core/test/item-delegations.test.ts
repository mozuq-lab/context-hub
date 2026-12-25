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
import { addDays, todayIn } from '../src/item-schedules.js';
import { setItemSomeday } from '../src/item-somedays.js';
import { setItemWait } from '../src/item-waits.js';
import { delegationStale, effectiveDelegations, readItemDelegations, setItemDelegation } from '../src/item-delegations.js';
import { listDelegated } from '../src/delegated-items.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { itemDetail, itemSummary } from '../src/item-detail.js';
import { todayOverview } from '../src/today.js';
import { unassignedItemKey } from '../src/unassigned-actions.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 競合の調査をまとめる\n- [確認済み] READMEの下書きを書く\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items };
}

test('AIに任せると項目一覧・HOME・一覧に出て、NOWには印と日付だけを載せ、外すと元に戻る', async () => {
  const { config, vault, items } = await fixture();
  const research = items.find(i => i.text === '競合の調査をまとめる')!, draft = items.find(i => i.text === 'READMEの下書きを書く')!;
  const first = await setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01', to: 'codex', note: '主要3社の価格と機能を表にする' }, source: 'cli' });
  expect(first.delegationId).toMatch(/^DELEG-/);
  await setItemDelegation(config, { projectId: 'hub', itemKey: draft.key, delegation: { since: '2026-11-03' }, source: 'cli' });
  const listed = (await readNowItems(vault, 'hub'))!.items;
  expect(listed.find(i => i.key === research.key)!.delegation).toEqual({ id: first.delegationId, since: '2026-11-01', to: 'codex', note: '主要3社の価格と機能を表にする' });
  const now = (await vault.read('10_projects/hub/NOW.md'))!;
  expect(now).toContain('競合の調査をまとめる');
  expect(now).toContain('AIに任せた 2026-11-01から');
  expect(now).not.toContain('主要3社');
  expect(now).not.toContain('codex（');

  await rebuildDashboard(config, { now: new Date('2026-11-20T00:00:00Z') });
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('### AIに任せた（2件）');
  expect(home).toContain('- [集約ツール](10_projects/hub/NOW.md) 次の一手: 競合の調査をまとめる（相手: codex・2026-11-01から・19日動きなし・ひとこと: 主要3社の価格と機能を表にする）');
  const perProject = home.slice(home.indexOf('### プロジェクトごと'));
  expect(perProject.slice(0, perProject.indexOf('\n## '))).not.toContain('競合の調査をまとめる');

  // 相手で絞ると、その相手と相手を決めていない項目だけ。古い順。
  const all = await listDelegated(config, { now: new Date('2026-11-20T00:00:00Z') });
  expect(all.items.map(i => i.text)).toEqual(['競合の調査をまとめる', 'READMEの下書きを書く']);
  expect(all.items[0]).toMatchObject({ project_id: 'hub', project_title: '集約ツール', since: '2026-11-01', to: 'codex', note: '主要3社の価格と機能を表にする', last_moved: '2026-11-01', stale: true, worked: null });
  expect((await listDelegated(config, { to: 'Claude Code' })).items.map(i => i.text)).toEqual(['READMEの下書きを書く']);
  expect((await listDelegated(config, { to: 'CODEX' })).items).toHaveLength(2);
  expect((await listDelegated(config, { projectId: UNASSIGNED_SCOPE })).items).toHaveLength(0);
  // 項目の詳細と経緯。
  expect(itemSummary((await readNowItems(vault, 'hub'))!.items.find(i => i.key === research.key)!, false).delegation).toEqual({ since: '2026-11-01', to: 'codex', note: '主要3社の価格と機能を表にする' });
  expect(itemSummary(items.find(i => i.text === '説明を書く')!)).not.toHaveProperty('delegation');
  expect((await itemDetail(config, 'hub', research.key)).history.map(h => h.label)).toContain('AIに任せた（2026-11-01・相手 codex）');
  // 今日の見通しにも出る。
  expect(await todayOverview(config, { now: new Date('2026-11-20T00:00:00Z'), personal: true })).toContain('### AIに任せた（2件）');

  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01', to: 'codex', note: '主要3社の価格と機能を表にする' }, source: 'cli' })).rejects.toThrow('同じ「AIに任せる」');
  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01', note: '改行\nあり' }, source: 'cli' })).rejects.toThrow();
  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01', note: 'あ'.repeat(201) }, source: 'cli' })).rejects.toThrow();
  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: addDays(todayIn(config.timezone), 3) }, source: 'cli' })).rejects.toThrow('先の日付');
  await setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: null, source: 'cli' });
  await setItemDelegation(config, { projectId: 'hub', itemKey: draft.key, delegation: null, source: 'cli' });
  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: draft.key, delegation: null, source: 'cli' })).rejects.toThrow('任せていません');
  expect((await readNowItems(vault, 'hub'))!.items.every(i => i.delegation === undefined)).toBe(true);
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).not.toContain('### AIに任せた');
});

test('作業したAIが作業要約で名指しすると最後に動いた日が残り、動きがなければ週次レビューに出る', async () => {
  const { config, vault } = await fixture();
  // 本人が足した行動は、新しい作業要約が届いても残る（AIの行は作業要約ごとに読み直される）。
  const a = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', text: '競合の調査をまとめる' });
  const b = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', text: 'READMEの下書きを書く' });
  const items = (await readNowItems(vault, 'hub'))!.items, research = items.find(i => i.input_id === a.inputId)!, draft = items.find(i => i.input_id === b.inputId)!;
  await setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01', to: 'codex' }, source: 'cli' });
  await setItemDelegation(config, { projectId: 'hub', itemKey: draft.key, delegation: { since: '2026-11-01' }, source: 'cli' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-10T00:00:00Z', receivedAt: '2026-11-10T00:00:00Z', text: '## 現在地\n- [確認済み] 調査を半分進めた', workedItems: [{ key: research.key, state: 'progressed' }] });
  await organize(config, new MockLlm());
  const moved = (await listDelegated(config, { now: new Date('2026-11-20T00:00:00Z') })).items;
  expect(moved.find(i => i.item_key === research.key)).toMatchObject({ last_moved: '2026-11-10', stale: false, worked: { on: '2026-11-10', state: 'progressed', tool: 'codex' } });
  expect(delegationStale({ since: '2026-11-01' }, { worked: '2026-11-10' }, '2026-11-24')).toBe(true);
  expect(delegationStale({ since: '2026-11-01' }, { worked: '2026-11-10' }, '2026-11-23')).toBe(false);
  const list = await buildWeeklyReview(config, vault, new Date('2026-11-20T00:00:00Z'));
  expect(list.delegated_stale?.map(x => x.item_key)).toEqual([draft.key]);
  expect(list.delegated_stale_days).toBe(14);
  expect(weeklyReviewDigestLines(list, new Date('2026-11-20T00:00:00Z'), config.timezone).join('\n')).toContain('動きのないAIに任せた項目（14日以上動きなし 1件。自分でやる・任せ直す・外す）');
  await rebuildDashboard(config, { now: new Date('2026-11-20T00:00:00Z') });
  expect((await vault.read('HOME.md'))!).toContain('（相手: codex・2026-11-01から・最後に動いた日 2026-11-10）');
});

test('「いつかやる」の項目には付けず、連絡待ちの項目は「AIに任せた」側に寄せる', async () => {
  const { config, vault, items } = await fixture();
  const research = items.find(i => i.text === '競合の調査をまとめる')!, draft = items.find(i => i.text === 'READMEの下書きを書く')!;
  await setItemSomeday(config, { projectId: 'hub', itemKey: research.key, someday: { since: '2026-11-01', reviewed: '2026-11-01' }, source: 'cli' });
  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01' }, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'someday-refused' } });
  await setItemWait(config, { projectId: 'hub', itemKey: draft.key, waiting: { since: '2026-11-01' }, source: 'cli' });
  await setItemDelegation(config, { projectId: 'hub', itemKey: draft.key, delegation: { since: '2026-11-02' }, source: 'cli' });
  await rebuildDashboard(config);
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('### AIに任せた（1件）');
  expect(home).not.toContain('## 連絡待ち');
});

test('プロジェクト未定の行動にも付けられ、引き継ぎの規則は日付と同じ', async () => {
  const { config, vault } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '旅行の候補を調べる' });
  await rebuildDashboard(config);
  const key = unassignedItemKey(saved.inputId, '旅行の候補を調べる');
  await setItemDelegation(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, delegation: { since: '2026-11-01', to: 'claude-code' }, source: 'cli' });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.delegation?.to).toBe('claude-code');
  expect((await listDelegated(config, { projectId: UNASSIGNED_SCOPE })).items).toMatchObject([{ project_id: UNASSIGNED_SCOPE, project_title: 'プロジェクト未定', to: 'claude-code' }]);
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, action: 'resolve', source: 'cli' });
  expect((await listDelegated(config)).items).toHaveLength(0);

  const rec = (n: number, k: string, delegation: { since: string } | null) => ({ schema_version: 1 as const, id: `DELEG-0000000000000000000000000${n}`, project_id: 'p', item_key: k, section: 'next' as const, text: '調べる', input_id: 'IN-00000000000000000000000000', delegation, source: 'cli', created_at: '2026-11-01T00:00:00Z' });
  const item = (k: string) => ({ key: k, section: 'next', text: '調べる', resolution: null });
  expect(effectiveDelegations([rec(1, 'K1', { since: '2026-11-01' })], 'p', [item('K2')], new Set()).get('K2')?.since).toBe('2026-11-01');
  expect(effectiveDelegations([rec(1, 'K1', { since: '2026-11-01' }), rec(2, 'K2', null)], 'p', [item('K3')], new Set()).size).toBe(0);
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、不正な記録はdoctorで示す', async () => {
  const { config, vault, items } = await fixture();
  const key = items[0]!.key, fields = { operation: 'item-delegation', source: 'flutter', project_id: 'hub', item_key: key, delegation: { since: '2026-11-01', to: 'codex', note: '調べて表にする' }, confirmed: true };
  expect(intakeFeatures(config).operations).toContain('item-delegation');
  expect(intakeFeatures(config).item_delegations).toEqual({ to_max_chars: 40, note_max_chars: 200, stale_days: 14 });
  await packet(config, { ...fields, delegation: { since: '2026-11-01', extra: 1 } }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, '本文は不可'); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'item-delegation', result: { projectId: 'hub', itemKey: key, deduped: false } });
  const { records } = await readItemDelegations(vault);
  expect(records).toMatchObject([{ id: (receipt.result as { delegationId: string }).delegationId, source: 'flutter', source_event_id: p.requestId, delegation: { since: '2026-11-01', to: 'codex', note: '調べて表にする' } }]);
  await expect(setItemDelegation(config, { projectId: 'hub', itemKey: key, delegation: { since: '2026-11-02' }, source: 'flutter', sourceEventId: p.requestId })).rejects.toThrow('別の「AIに任せる」');
  await packet(config, fields, '');
  expect((await ingest(config))).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readItemDelegations(vault)).records).toHaveLength(1);
  await packet(config, { ...fields, delegation: null }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readNowItems(vault, 'hub'))!.items[0]!.delegation).toBeUndefined();

  await vault.write('90_system/item-delegations/DELEG-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('AIに任せるの記録が不正です: 90_system/item-delegations/DELEG-01JZ0000000000000000000000.json');
});

test('AIの行を行動にしたとき、AIに任せるを行動へ写し、元の行には重ねない', async () => {
  const { config, vault, items } = await fixture();
  const research = items.find(i => i.text === '競合の調査をまとめる')!;
  await setItemDelegation(config, { projectId: 'hub', itemKey: research.key, delegation: { since: '2026-11-01', to: 'codex' }, source: 'cli' });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '競合の調査をまとめる', meta: { action_from_input: research.input_id, action_from_text: research.text, action_from_key: research.key } });
  const list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.find(i => i.input_id === taken.inputId)!.delegation?.to).toBe('codex');
  expect(list.filter(i => i.delegation).length).toBe(1);
});
