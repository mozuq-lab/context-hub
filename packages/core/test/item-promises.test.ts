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
import { addDays, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemWait } from '../src/item-waits.js';
import { effectivePromises, promiseBeforeResolution, promiseUndated, readItemPromises, setItemPromise } from '../src/item-promises.js';
import { personPagePath, rebuildPeople, setPerson } from '../src/people.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { itemDetail } from '../src/item-detail.js';
import { unassignedItemKey } from '../src/unassigned-actions.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 見積もりを送る\n- [確認済み] 資料をレビューする\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', aliases: ['田中'], source: 'cli' });
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items };
}
const page = async (vault: Awaited<ReturnType<typeof fixture>>['vault'], id: string) => (await vault.read(personPagePath(id)))!;
const home = async (vault: Awaited<ReturnType<typeof fixture>>['vault']) => (await vault.read('HOME.md'))!;

test('頼まれたことを付けると項目一覧・HOME・人の画面に出て、NOWには相手を載せず、外すと元に戻る', async () => {
  const { config, vault, items } = await fixture();
  const send = items.find(i => i.text === '見積もりを送る')!, review = items.find(i => i.text === '資料をレビューする')!;
  const first = await setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  expect(first.promiseId).toMatch(/^PROM-/);
  await setItemPromise(config, { projectId: 'hub', itemKey: review.key, promise: { since: '2026-11-02', who: '鈴木さん' }, source: 'cli' });
  const listed = (await readNowItems(vault, 'hub'))!.items;
  expect(listed.find(i => i.key === send.key)!.promise).toEqual({ id: first.promiseId, since: '2026-11-01', person: 'tanaka' });
  expect(listed.find(i => i.key === review.key)!.promise).toMatchObject({ since: '2026-11-02', who: '鈴木さん' });
  // NOWには印と日付だけを載せ、相手は載せない。
  const now = (await vault.read('10_projects/hub/NOW.md'))!;
  expect(now).toContain('頼まれたこと 2026-11-01から');
  expect(now).not.toContain('tanaka');
  expect(now).not.toContain('鈴木');

  // 返すと言った日（期日）を過ぎたものを先頭に出す。
  await setItemSchedule(config, { projectId: 'hub', itemKey: review.key, due: '2026-11-05', reviewAfter: null, source: 'cli' });
  await rebuildDashboard(config, { now: new Date('2026-11-10T00:00:00Z') });
  const text = await home(vault);
  expect(text).toContain('## 頼まれたこと（2件）');
  const section = text.slice(text.indexOf('## 頼まれたこと'));
  expect(section.indexOf('期日切れ: [集約ツール](10_projects/hub/NOW.md) 次の一手: 資料をレビューする（相手: 鈴木さん')).toBeGreaterThan(0);
  expect(section.indexOf('資料をレビューする')).toBeLessThan(section.indexOf('見積もりを送る（相手: 田中さん・2026-11-01から9日）'));
  // 次の一手のプロジェクトごとの一覧には重ねない。
  const nextPart = text.slice(text.indexOf('### プロジェクトごと'), text.indexOf('## 頼まれたこと'));
  expect(nextPart).not.toContain('見積もりを送る');

  await rebuildPeople(config);
  const tanaka = await page(vault, 'tanaka');
  expect(tanaka).toContain('## この人に頼まれていること（1件）\n- [集約ツール](../../10_projects/hub/NOW.md) 次の一手: 見積もりを送る（頼まれた日 2026-11-01）\n');
  expect(tanaka).toContain('promised_items: 1');

  await expect(setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' })).rejects.toThrow('同じ「頼まれたこと」');
  await expect(setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'suzuki' }, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'person-missing' } });
  await expect(setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka', who: '田中' } as never, source: 'cli' })).rejects.toThrow();
  await expect(setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01' } as never, source: 'cli' })).rejects.toThrow();
  await expect(setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: addDays(todayIn(config.timezone), 3), person: 'tanaka' }, source: 'cli' })).rejects.toThrow('先の日付');
  await setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: null, source: 'cli' });
  await setItemPromise(config, { projectId: 'hub', itemKey: review.key, promise: null, source: 'cli' });
  await expect(setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: null, source: 'cli' })).rejects.toThrow('ではありません');
  expect((await readNowItems(vault, 'hub'))!.items.every(i => i.promise === undefined)).toBe(true);
  await rebuildDashboard(config);
  expect(await home(vault)).not.toContain('## 頼まれたこと');
});

test('完了にすると人の画面に「返した」として30日残り、誤りとして外したものは残さない', async () => {
  const { config, vault, items } = await fixture();
  const send = items.find(i => i.text === '見積もりを送る')!, review = items.find(i => i.text === '資料をレビューする')!;
  await setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  // 登録していない相手の名前に、登録した人の呼び名が出てくるときもその人に載せる。
  await setItemPromise(config, { projectId: 'hub', itemKey: review.key, promise: { since: '2026-11-01', who: '田中（経理）' }, source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: send.key, action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: review.key, action: 'exclude', reason: 'misread', source: 'cli' });
  await rebuildPeople(config);
  const text = await page(vault, 'tanaka');
  expect(text).toContain('## この人に頼まれていること（0件）\n返していない頼まれたことはありません。');
  expect(text).toMatch(/### 返したこと（30日以内に完了・解決にしたもの）\n- \d+月\d+日に返した: \[集約ツール\]\(\.\.\/\.\.\/10_projects\/hub\/NOW\.md\) 次の一手: 見積もりを送る\n/);
  expect(text).not.toContain('資料をレビューする');
  // 30日を過ぎたら残さない。
  const { collectPeople, inspectPeople } = await import('../src/people.js');
  const later = await collectPeople(config, vault, (await inspectPeople(vault)).people, undefined, new Date(Date.now() + 31 * 86_400_000));
  expect(later[0]!.returned).toHaveLength(0);
  // 片付けた時点の印を、本文が同じ別のキーの記録からも探す。片付けた後に付けた記録は数えない。
  const rec = (n: number, key: string, at: string) => ({ schema_version: 1 as const, id: `PROM-0000000000000000000000000${n}`, project_id: 'p', item_key: key, section: 'next' as const, text: '見積もりを送る', input_id: 'IN-00000000000000000000000000', promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli', created_at: at });
  expect(promiseBeforeResolution([rec(1, 'K1', '2026-11-01T00:00:00Z')], { projectId: 'p', itemKey: 'K2', section: 'next', text: '見積もりを送る' }, '2026-11-03T00:00:00Z')?.person).toBe('tanaka');
  expect(promiseBeforeResolution([rec(1, 'K2', '2026-11-04T00:00:00Z')], { projectId: 'p', itemKey: 'K2', section: 'next', text: '見積もりを送る' }, '2026-11-03T00:00:00Z')).toBeUndefined();
});

test('連絡待ちと同時に付けられ、HOMEでは「頼まれたこと」側に寄せる。期日のない頼まれたことは14日で週次レビューに出る', async () => {
  const { config, vault, items } = await fixture();
  const send = items.find(i => i.text === '見積もりを送る')!;
  await setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  await setItemWait(config, { projectId: 'hub', itemKey: send.key, waiting: { since: '2026-11-02', who: '経理' }, source: 'cli', now: new Date('2026-11-02T00:00:00Z') });
  await rebuildDashboard(config, { now: new Date('2026-11-20T00:00:00Z') });
  const text = await home(vault);
  expect(text).toContain('## 頼まれたこと（1件）');
  expect(text).not.toContain('## 連絡待ち');
  expect(promiseUndated({ since: '2026-11-01' }, null, '2026-11-15')).toBe(true);
  expect(promiseUndated({ since: '2026-11-01' }, null, '2026-11-14')).toBe(false);
  expect(promiseUndated({ since: '2026-11-01' }, '2026-12-01', '2026-11-20')).toBe(false);
  const list = await buildWeeklyReview(config, vault, new Date('2026-11-20T00:00:00Z'));
  expect(list.promise_undated).toMatchObject([{ scope: 'hub', item_key: send.key, since: '2026-11-01', person: 'tanaka' }]);
  expect(list.promise_undated_days).toBe(14);
  const lines = weeklyReviewDigestLines(list, new Date('2026-11-20T00:00:00Z'), config.timezone).join('\n');
  expect(lines).toContain('期日のない頼まれたこと（頼まれて14日以上 1件。期日を付ける・断ったとして外す・そのまま）');
  expect(lines).not.toContain('tanaka');
  // 期日を付けると出ない。
  await setItemSchedule(config, { projectId: 'hub', itemKey: send.key, due: '2026-11-25', reviewAfter: null, source: 'cli' });
  expect((await buildWeeklyReview(config, vault, new Date('2026-11-20T00:00:00Z'))).promise_undated).toBeUndefined();
  // 経緯に残る。
  const detail = await itemDetail(config, 'hub', send.key);
  expect(detail.history.map(h => h.label)).toContain('頼まれたことにした（頼まれた日 2026-11-01・相手 tanaka）');
  expect((await itemDetail(config, 'hub', send.key, { personal: false })).history.map(h => h.label)).toContain('頼まれたことにした（頼まれた日 2026-11-01）');
});

test('プロジェクト未定の行動にも付けられ、人の画面にプロジェクト未定として載る', async () => {
  const { config, vault } = await workflowSetup(roots);
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', source: 'cli' });
  const saved = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '写真を送る' });
  await rebuildDashboard(config);
  const key = unassignedItemKey(saved.inputId, '写真を送る');
  await setItemPromise(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.promise?.person).toBe('tanaka');
  await rebuildPeople(config);
  expect(await page(vault, 'tanaka')).toContain('## この人に頼まれていること（1件）\n- プロジェクト未定 次の一手: 写真を送る（頼まれた日 2026-11-01）\n');
  await rebuildDashboard(config);
  expect(await home(vault)).toContain('- プロジェクト未定 次の一手: 本人が追加: 写真を送る（相手: 田中さん・2026-11-01から');
});

test('引き継ぎの規則は日付と同じで、外した記録より前の古い印を引き継がない', () => {
  const rec = (n: number, key: string, promise: { since: string; person: string } | null) => ({ schema_version: 1 as const, id: `PROM-0000000000000000000000000${n}`, project_id: 'p', item_key: key, section: 'next' as const, text: '見積もりを送る', input_id: 'IN-00000000000000000000000000', promise, source: 'cli', created_at: '2026-11-01T00:00:00Z' });
  const item = (key: string) => ({ key, section: 'next', text: '見積もりを送る', resolution: null });
  expect(effectivePromises([rec(1, 'K1', { since: '2026-11-01', person: 'tanaka' })], 'p', [item('K2')], new Set()).get('K2')?.person).toBe('tanaka');
  expect(effectivePromises([rec(1, 'K1', { since: '2026-11-01', person: 'tanaka' }), rec(2, 'K2', null)], 'p', [item('K3')], new Set()).size).toBe(0);
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、登録していない人は理由付きで断り、不正な記録はdoctorで示す', async () => {
  const { config, vault, items } = await fixture();
  const key = items[0]!.key, fields = { operation: 'item-promise', source: 'flutter', project_id: 'hub', item_key: key, promise: { since: '2026-11-01', person: 'tanaka' }, confirmed: true };
  expect(intakeFeatures(config).operations).toContain('item-promise');
  expect(intakeFeatures(config).item_promises).toEqual({ who_max_chars: 40, undated_days: 14, returned_days: 30 });
  await packet(config, { ...fields, promise: { since: '2026-11-01' } }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, promise: { since: '2026-11-01', person: 'tanaka', who: '田中' } }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, '本文は不可'); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'item-promise', result: { projectId: 'hub', itemKey: key, deduped: false } });
  const { records } = await readItemPromises(vault);
  expect(records).toMatchObject([{ id: (receipt.result as { promiseId: string }).promiseId, source: 'flutter', source_event_id: p.requestId, promise: { since: '2026-11-01', person: 'tanaka' } }]);
  await expect(setItemPromise(config, { projectId: 'hub', itemKey: key, promise: { since: '2026-11-02', person: 'tanaka' }, source: 'flutter', sourceEventId: p.requestId })).rejects.toThrow('別の「頼まれたこと」');
  // 同じ依頼が重なっても、再試行させずに受け付ける。
  await packet(config, fields, '');
  expect((await ingest(config))).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readItemPromises(vault)).records).toHaveLength(1);
  // 登録していない人は理由付きで断る（再試行しない）。
  await packet(config, { ...fields, promise: { since: '2026-11-01', person: 'suzuki' } }, '');
  expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, promise: null }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readNowItems(vault, 'hub'))!.items[0]!.promise).toBeUndefined();

  await vault.write('90_system/item-promises/PROM-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('頼まれたことの記録が不正です: 90_system/item-promises/PROM-01JZ0000000000000000000000.json');
});

test('AIの行を行動にしたとき・行動を移したとき、頼まれたことを行動へ写し、元の行には重ねない', async () => {
  const { config, vault, items } = await fixture();
  const send = items.find(i => i.text === '見積もりを送る')!;
  await setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '見積もりを送る', meta: { action_from_input: send.input_id, action_from_text: send.text, action_from_key: send.key } });
  let list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.find(i => i.input_id === taken.inputId)!.promise?.person).toBe('tanaka');
  expect(list.filter(i => i.promise).length).toBe(1);
  const { moveAction } = await import('../src/action-moves.js');
  const moved = list.find(i => i.input_id === taken.inputId)!;
  await moveAction(config, { from: 'hub', itemKey: moved.key, to: UNASSIGNED_SCOPE, source: 'cli', occurredAt: new Date().toISOString() });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '見積もりを送る')!.promise?.person).toBe('tanaka');
  list = (await readNowItems(vault, 'hub'))!.items;
  expect(list.some(i => i.promise)).toBe(false);
});

test('頼まれたこと・AIに任せた項目は「いつかやる」へ移せず、プロジェクト未定の欄と週次レビューの連絡待ちには重ねない', async () => {
  const { config, vault, items } = await fixture();
  const send = items.find(i => i.text === '見積もりを送る')!, review = items.find(i => i.text === '資料をレビューする')!;
  const { setItemSomeday } = await import('../src/item-somedays.js');
  const { setItemDelegation } = await import('../src/item-delegations.js');
  await setItemPromise(config, { projectId: 'hub', itemKey: send.key, promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  await setItemDelegation(config, { projectId: 'hub', itemKey: review.key, delegation: { since: '2026-11-01' }, source: 'cli' });
  await expect(setItemSomeday(config, { projectId: 'hub', itemKey: send.key, someday: { since: '2026-11-03' }, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'someday-refused', cause: 'promise' } });
  await expect(setItemSomeday(config, { projectId: 'hub', itemKey: review.key, someday: { since: '2026-11-03' }, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'someday-refused', cause: 'delegation' } });

  // 連絡待ちの印もある頼まれたことは、週次レビューの「連絡待ち」の行に数えない（HOMEと同じく「頼まれたこと」側）。
  await setItemWait(config, { projectId: 'hub', itemKey: send.key, waiting: { since: '2026-11-02', who: '経理' }, source: 'cli', now: new Date('2026-11-02T00:00:00Z') });
  const list = await buildWeeklyReview(config, vault, new Date('2026-11-20T00:00:00Z'));
  expect(list.waiting.map(w => w.item_key)).not.toContain(send.key);
  expect(list.projects.find(p => p.project_id === 'hub')!.waiting).toBe(0);
  expect(list.lingering.map(l => l.item_key)).not.toContain(review.key);

  // プロジェクト未定の行動に付けた印は、プロジェクト未定の欄では件数だけを示す。
  const a = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '写真を送る' });
  const b = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '議事録を整える' });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '名刺を作る' });
  await rebuildDashboard(config);
  await setItemPromise(config, { projectId: UNASSIGNED_SCOPE, itemKey: unassignedItemKey(a.inputId, '写真を送る'), promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli' });
  await setItemWait(config, { projectId: UNASSIGNED_SCOPE, itemKey: unassignedItemKey(a.inputId, '写真を送る'), waiting: { since: '2026-11-02' }, source: 'cli', now: new Date('2026-11-02T00:00:00Z') });
  await setItemDelegation(config, { projectId: UNASSIGNED_SCOPE, itemKey: unassignedItemKey(b.inputId, '議事録を整える'), delegation: { since: '2026-11-01' }, source: 'cli' });
  await rebuildDashboard(config, { now: new Date('2026-11-05T00:00:00Z') });
  const text = await home(vault), part = text.slice(text.indexOf('## プロジェクト未定の次の一手'));
  const own = part.slice(0, part.indexOf('\n## ', 3));
  expect(own).toContain('名刺を作る');
  expect(own).not.toContain('写真を送る');
  expect(own).not.toContain('議事録を整える');
  expect(own).toContain('- AIに任せた行動1件は、「次の一手」の「AIに任せた」の欄で示します');
  expect(own).toContain('- 頼まれたことの行動1件は、「頼まれたこと」の欄で示します');
  expect(own).not.toContain('連絡待ちの行動');
});

test('「返したこと」は、今も一覧にある同じ本文の別の項目の印と、行動へ引き取った印を数えない', () => {
  const rec = (n: number, key: string, at: string, event?: string) => ({ schema_version: 1 as const, id: `PROM-0000000000000000000000000${n}`, project_id: 'p', item_key: key, section: 'next' as const, text: '見積もりを送る', input_id: 'IN-00000000000000000000000000', promise: { since: '2026-11-01', person: 'tanaka' }, source: 'cli', created_at: at, ...(event ? { source_event_id: event } : {}) });
  const target = { projectId: 'p', itemKey: 'K2', section: 'next' as const, text: '見積もりを送る' };
  // K1が一覧に残っている（まだ返していない）なら、K2を片付けてもK1の印を「返した」にしない。
  expect(promiseBeforeResolution([rec(1, 'K1', '2026-11-01T00:00:00Z')], target, '2026-11-03T00:00:00Z', [], new Set(['K1', 'K2']))).toBeUndefined();
  expect(promiseBeforeResolution([rec(1, 'K1', '2026-11-01T00:00:00Z')], target, '2026-11-03T00:00:00Z', [], new Set(['K2']))?.person).toBe('tanaka');
  // 行動へ写した記録の元は、外したものとして扱う。
  const copied = rec(2, 'K3', '2026-11-02T00:00:00Z', 'take-over:IN-00000000000000000000000001:PROM-00000000000000000000000001');
  expect(promiseBeforeResolution([rec(1, 'K2', '2026-11-01T00:00:00Z'), copied], { ...target, itemKey: 'K2' }, '2026-11-03T00:00:00Z', [], new Set(['K2', 'K3']))).toBeUndefined();
});
