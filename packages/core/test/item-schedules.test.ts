import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { hash } from '../src/storage.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { UNASSIGNED_SCOPE, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { activeSchedules, addDays, completeOccurrence, readItemSchedules, scheduleBucket, scheduleDateSchema, setItemSchedule, todayIn } from '../src/item-schedules.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items };
}
const home = async (vault: Awaited<ReturnType<typeof fixture>>['vault']) => (await vault.read('HOME.md'))!;
const now = async (vault: Awaited<ReturnType<typeof fixture>>['vault']) => (await vault.read('10_projects/hub/NOW.md'))!;

test('日付は実在する暦日だけを受け付け、今日と週の区切りをタイムゾーンで決める', () => {
  expect(scheduleDateSchema.safeParse('2026-11-20').success).toBe(true);
  for (const bad of ['2026-02-30', '2026-13-01', '26-11-20', '1999-12-31', '2100-01-01', '2026-11-20T00:00:00Z']) expect(scheduleDateSchema.safeParse(bad).success).toBe(false);
  // UTCでは前日でも、東京では翌日になる時刻。
  expect(todayIn({ timezone: 'Asia/Tokyo', dayStartHour: 0 }, new Date('2026-11-14T16:00:00Z'))).toBe('2026-11-15');
  expect(todayIn({ timezone: 'UTC', dayStartHour: 0 }, new Date('2026-11-14T16:00:00Z'))).toBe('2026-11-14');
  expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
  const today = '2026-11-15';
  expect(scheduleBucket({ due: '2026-11-14', review_after: null }, today)).toEqual({ bucket: 'overdue', hidden: false });
  expect(scheduleBucket({ due: today, review_after: null }, today)).toEqual({ bucket: 'today', hidden: false });
  expect(scheduleBucket({ due: '2026-11-21', review_after: null }, today)).toEqual({ bucket: 'week', hidden: false });
  expect(scheduleBucket({ due: '2026-11-22', review_after: null }, today)).toEqual({ bucket: 'later', hidden: false });
  expect(scheduleBucket({ due: null, review_after: '2026-11-16' }, today)).toEqual({ bucket: 'none', hidden: true });
  expect(scheduleBucket({ due: null, review_after: today }, today)).toEqual({ bucket: 'none', hidden: false });
  // 期日が近ければ、見直す日が先でも隠さない。
  expect(scheduleBucket({ due: '2026-11-17', review_after: '2026-11-20' }, today)).toEqual({ bucket: 'week', hidden: false });
  expect(scheduleBucket({ due: '2026-12-01', review_after: '2026-11-20' }, today)).toEqual({ bucket: 'later', hidden: true });
});

test('期日と見直す日を付け、NOWの行末とHOMEの区分に出し、外すと元に戻る', async () => {
  const { config, vault, items } = await fixture();
  const [show, name, write, open] = items as [typeof items[0], typeof items[0], typeof items[0], typeof items[0]];
  const clock = new Date('2026-11-15T03:00:00Z'), today = todayIn(config, clock);
  await rebuildDashboard(config, { now: clock });
  const before = await home(vault);
  expect(before).not.toContain('### プロジェクトごと');

  const first = await setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: addDays(today, -1), reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: name.key, due: addDays(today, 3), reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: write.key, due: null, reviewAfter: addDays(today, 10), source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: open.key, due: today, reviewAfter: null, source: 'cli' });
  expect(first.scheduleId).toMatch(/^SCH-/);
  const text = await now(vault);
  // 行頭（表示文と出典）は変えず、末尾に日付を付ける。
  expect(text).toMatch(new RegExp(`- 利用者に見せる \\[IN-[^\\n]+ — 期日 ${addDays(today, -1)}\\n`));
  expect(text).toContain(`— 見直す日 ${addDays(today, 10)}`);
  const listed = (await readNowItems(vault, 'hub'))!.items;
  expect(listed.find(i => i.key === show.key)!.schedule).toMatchObject({ due: addDays(today, -1), review_after: null });

  await rebuildDashboard(config, { now: clock });
  const dated = await home(vault);
  const section = dated.slice(dated.indexOf('## 次の一手（進行中のプロジェクト）'), dated.indexOf('## 確認待ち'));
  expect(section).toMatch(new RegExp(`### 期限切れ（1件）\\n- 期日 ${addDays(today, -1)} — \\[集約ツール\\]\\(10_projects/hub/NOW.md\\) 次の一手: 利用者に見せる`));
  expect(section).toMatch(new RegExp(`### 今日（1件）\\n- 期日 ${today} — \\[集約ツール\\][^\\n]+未解決: 配布方法が決まっていない`));
  expect(section).toMatch(/### 7日以内（1件）\n[^\n]+名前を決める/);
  // 前に出した項目と、見直す日まで休ませる項目は、プロジェクトごとの一覧に重ねて載せない。
  const perProject = section.slice(section.indexOf('### プロジェクトごと'));
  expect(perProject).not.toContain('利用者に見せる');
  expect(perProject).not.toContain('説明を書く');
  expect(perProject).toContain('見直す日まで休ませている項目: 1件');
  expect(perProject).toContain('ほかに期日のない次の一手はありません。');

  // 見直す日が来れば元の一覧に戻る。
  await rebuildDashboard(config, { now: new Date(clock.getTime() + 11 * 86_400_000) });
  expect(await home(vault)).toMatch(/\n {2}- 説明を書く（見直す日 [0-9-]+）/);

  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: addDays(today, -1), reviewAfter: null, source: 'cli' })).rejects.toThrow('同じ日付');
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: '0'.repeat(64), due: today, reviewAfter: null, source: 'cli' })).rejects.toThrow('該当する項目がありません');
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: '2026-02-30', reviewAfter: null, source: 'cli' })).rejects.toThrow();
  for (const item of [show, name, write, open]) await setItemSchedule(config, { projectId: 'hub', itemKey: item.key, due: null, reviewAfter: null, source: 'cli' });
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: null, reviewAfter: null, source: 'cli' })).rejects.toThrow('外す日付はありません');
  expect(await now(vault)).not.toContain('期日');
  await rebuildDashboard(config, { now: clock });
  // 日付を使わなくなれば、HOMEはこれまでと同じ形に戻る。
  expect((await home(vault)).replace(/\n(生成時点|generated_at|generated_hash)[^\n]*/g, '')).toBe(before.replace(/\n(生成時点|generated_at|generated_hash)[^\n]*/g, ''));
  expect(activeSchedules((await readItemSchedules(vault)).records).size).toBe(0);
});

test('解決済みの項目には付けず、同じ本文の新しい項目へは引き継ぎ、外れた項目の日付は付け直しを促して外せる', async () => {
  const { config, vault, items } = await fixture();
  const [show, name, write] = items as [typeof items[0], typeof items[0], typeof items[0]];
  await setItemResolution(config, { projectId: 'hub', itemKey: name.key, action: 'resolve', source: 'cli' });
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: name.key, due: '2026-11-20', reviewAfter: null, source: 'cli' })).rejects.toThrow('解決済み');
  await setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: '2026-12-20', reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: write.key, due: '2026-12-21', reviewAfter: null, source: 'cli' });
  // 新しい作業要約で次の一手が置き換わる。「利用者に見せる」は同じ本文で再び報告され、「説明を書く」は消える。
  await capture(config, { source: 'file', kind: 'work-summary', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', receivedAt: '2026-11-01T00:00:00Z', text: '## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決め直す' });
  await organize(config, new MockLlm());
  const current = (await readNowItems(vault, 'hub'))!.items, again = current.find(i => i.section === 'next' && i.text === '利用者に見せる')!;
  expect(again.key).not.toBe(show.key);
  expect(again.schedule).toMatchObject({ due: '2026-12-20' });
  expect(await now(vault)).toContain('利用者に見せる [IN-');
  expect(await now(vault)).toMatch(/利用者に見せる \[IN-[^\n]+ — 期日 2026-12-20/);
  await rebuildDashboard(config, { now: new Date('2026-11-15T03:00:00Z') });
  let text = await home(vault);
  // 解決済みの項目と引き継いだ項目は付け直しに出さない。
  expect(text).toMatch(/日付を付け直す項目（[^\n]*1件。[^\n]*）:\n- \[集約ツール\]\(10_projects\/hub\/NOW.md\): 説明を書く（期日 2026-12-21） \/ key [a-f0-9]{64}/);
  expect(text).toContain('  - 利用者に見せる（期日 2026-12-20）');
  // 付け直しを促す日付は外せる。引き継いだ日付を外すと、新しい項目からも外れる。
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: write.key, due: '2026-12-22', reviewAfter: null, source: 'cli' })).rejects.toThrow('該当する項目がありません');
  await setItemSchedule(config, { projectId: 'hub', itemKey: write.key, due: null, reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: again.key, due: null, reviewAfter: null, source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === again.key)!.schedule).toBeNull();
  await rebuildDashboard(config, { now: new Date('2026-11-15T03:00:00Z') });
  text = await home(vault);
  expect(text).not.toContain('日付を付け直す項目');
  expect(text).not.toContain('期日');
  expect(activeSchedules((await readItemSchedules(vault)).records).size).toBe(0);
});

test('受付ファイルの日付指定を反映し、同じ受付IDは重複させず、不正な記録はHOMEとdoctorで示す', async () => {
  const { config, vault, items } = await fixture();
  const key = items[0]!.key, fields = { operation: 'item-schedule', source: 'flutter', project_id: 'hub', item_key: key, due: '2026-11-20', review_after: '2026-11-18', confirmed: true };
  await packet(config, { ...fields, due: '2026-11-31' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, due: undefined }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, fields, '本文は不可'); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'item-schedule', result: { projectId: 'hub', itemKey: key, deduped: false } });
  const { records } = await readItemSchedules(vault);
  expect(records).toMatchObject([{ id: (receipt.result as { scheduleId: string }).scheduleId, source: 'flutter', source_event_id: p.requestId, due: '2026-11-20', review_after: '2026-11-18', section: 'next', text: '利用者に見せる' }]);
  expect(await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-20', reviewAfter: '2026-11-18', source: 'flutter', sourceEventId: p.requestId })).toMatchObject({ deduped: true, scheduleId: records[0]!.id });
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-21', reviewAfter: null, source: 'flutter', sourceEventId: p.requestId })).rejects.toThrow('別の日付');
  // 両方nullの依頼で外せる。
  await packet(config, { ...fields, due: null, review_after: null }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect(activeSchedules((await readItemSchedules(vault)).records).size).toBe(0);

  await vault.write('90_system/item-schedules/SCH-01JZ0000000000000000000000.json', '{"broken":true}\n');
  await rebuildDashboard(config);
  expect(await home(vault)).toContain('[期日・見直す日の記録が不正です](90_system/item-schedules/SCH-01JZ0000000000000000000000.json)');
  expect((await doctor(config)).issues).toContain('期日・見直す日の記録が不正です: 90_system/item-schedules/SCH-01JZ0000000000000000000000.json');
});

test('引き継いだ日付の項目に自分の日付を付けてから外すと、引き継ぎ元の古い日付を復活させない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'alpha', title: 'アルファ' });
  const ws = async (t: string, text: string) => { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'alpha', occurredAt: t, receivedAt: t, text }); await organize(config, new MockLlm()); };
  await ws('2026-10-01T00:00:00Z', '## 現在地\n- [確認済み] A\n## 次の一手\n- [確認済み] Xをする');
  const k1 = (await readNowItems(vault, 'alpha'))!.items.find(i => i.section === 'next')!;
  await setItemSchedule(config, { projectId: 'alpha', itemKey: k1.key, due: '2026-11-20', reviewAfter: null, source: 'cli' });
  await ws('2026-10-05T00:00:00Z', '## 現在地\n- [確認済み] B\n## 次の一手\n- [確認済み] Xをする');
  const k2 = (await readNowItems(vault, 'alpha'))!.items.find(i => i.section === 'next')!;
  expect(k2.key).not.toBe(k1.key); expect(k2.schedule).toMatchObject({ due: '2026-11-20' });
  await setItemSchedule(config, { projectId: 'alpha', itemKey: k2.key, due: '2026-12-01', reviewAfter: null, source: 'cli' });
  expect((await readNowItems(vault, 'alpha'))!.items.find(i => i.key === k2.key)!.schedule).toMatchObject({ due: '2026-12-01' });
  await setItemSchedule(config, { projectId: 'alpha', itemKey: k2.key, due: null, reviewAfter: null, source: 'cli' });
  expect((await readNowItems(vault, 'alpha'))!.items.find(i => i.key === k2.key)!.schedule).toBeNull();
  expect(await vault.read('10_projects/alpha/NOW.md')).not.toContain('期日 2026-11-20');
});
test('日付を外した項目が次の作業要約で別の項目に移っても、外す前の古い日付を引き継がない（K1→K2→K3）', async () => {
  const { effectiveSchedules } = await import('../src/item-schedules.js');
  const rec = (n: number, key: string, due: string | null) => ({ schema_version: 1 as const, id: `SCH-0000000000000000000000000${n}`, project_id: 'p', item_key: key, section: 'next' as const, text: '見積もりを送る', input_id: `IN-0000000000000000000000000${n}`, due, review_after: null, source: 'cli', created_at: `2026-10-0${n}T00:00:00Z` });
  const item = (key: string) => ({ key, section: 'next', text: '見積もりを送る', resolution: null });
  // K1で期日を付け、次の作業要約で移ったK2で期日を外した。
  const cleared = [rec(1, 'K1', '2026-10-10'), rec(2, 'K2', null)];
  expect(effectiveSchedules(cleared as never, 'p', [item('K2')], new Set()).byKey.size).toBe(0);
  // さらに次の作業要約でK3へ移っても、K1の期日は戻らない。
  const moved = effectiveSchedules(cleared as never, 'p', [item('K3')], new Set());
  expect(moved.byKey.size).toBe(0); expect(moved.orphaned).toEqual([]);
  // 外した後に付け直した期日は、引き継ぐ。
  const again = effectiveSchedules([...cleared, rec(3, 'K2', '2026-10-20')] as never, 'p', [item('K4')], new Set());
  expect(again.byKey.get('K4')?.due).toBe('2026-10-20');
});

test('行動の追加と一緒に期日と繰り返しを付けられ、再送で重ねず、進めた期日を再送で戻さない', async () => {
  const { config, vault } = await fixture();
  expect(intakeFeatures(config).action_fields).toEqual(['effort', 'contexts', 'due', 'repeat', 'firmness', 'done']);
  // 受付ファイル1件で、プロジェクト未定の定例を登録する（追加の反映を待ってから期日を付け直さなくてよい）。
  const weekly = { unit: 'week' as const, every: 1 };
  const p = await packet(config, { kind: 'action', source: 'flutter-mac', due: '2026-12-01', repeat: weekly }, 'ゴミを出す');
  expect(await ingest(config)).toMatchObject({ accepted: 1 });
  const inputId = ((await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!.result as { inputId: string }).inputId;
  const own = async () => (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.input_id === inputId)!;
  expect((await own()).schedule).toMatchObject({ due: '2026-12-01', review_after: null, repeat: weekly });
  const mine = async () => (await readItemSchedules(vault, { raw: true })).records.filter(r => r.input_id === inputId);
  expect(await mine()).toHaveLength(1);
  expect((await mine())[0]).toMatchObject({ project_id: UNASSIGNED_SCOPE, item_key: (await own()).key, section: 'next', text: 'ゴミを出す', source: 'flutter-mac', source_event_id: `action-add:${inputId}` });
  // 同じ受付の再送（受領記録の前に止まった）では、記録を重ねない。
  const resend = () => capture(config, { source: 'flutter-mac', sourceEventId: p.requestId, kind: 'action', occurredAt: new Date().toISOString(), text: 'ゴミを出す', due: '2026-12-01', repeat: weekly });
  expect(await resend()).toMatchObject({ inputId, deduped: true });
  expect(await mine()).toHaveLength(1);
  // 今回を完了して進めた期日を、追加の再送で元の回へ戻さない。
  await completeOccurrence(config, { projectId: UNASSIGNED_SCOPE, itemKey: (await own()).key, action: 'done', due: '2026-12-01', source: 'cli', now: new Date('2026-12-01T03:00:00Z') });
  expect((await own()).schedule).toMatchObject({ due: '2026-12-08', repeat: weekly });
  await resend();
  expect((await own()).schedule).toMatchObject({ due: '2026-12-08', repeat: weekly });

  // プロジェクトの行動にも付けられる。毎月の繰り返しは、付けた期日の日を覚える。
  const monthly = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '請求書を出す', due: '2026-12-31', repeat: { unit: 'month', every: 1 } });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.input_id === monthly.inputId)!.schedule).toMatchObject({ due: '2026-12-31', repeat: { unit: 'month', every: 1, day: 31 } });
  expect(await now(vault)).toMatch(/本人が追加: 請求書を出す [^\n]* — 期日 2026-12-31（毎月）\n/);
  // 期日だけでもよい（繰り返しは付かない）。
  const once = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '牛乳を買う', due: '2026-11-03' });
  const bought = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.input_id === once.inputId)!;
  expect(bought.schedule).toMatchObject({ due: '2026-11-03', review_after: null });
  expect(bought.schedule!.repeat ?? null).toBeNull();

  // 繰り返しには期日が要る。実在しない日付・メモと作業要約には付けられず、断った行動は保存しない。
  await expect(capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '水をやる', repeat: { unit: 'day', every: 1 } })).rejects.toThrow('繰り返しには期日が必要です');
  await expect(capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '水をやる', due: '2026-02-30' })).rejects.toThrow();
  await expect(capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '水をやる', due: '2026-12-01', repeat: { unit: 'week', every: 13 } })).rejects.toThrow();
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.some(i => i.text === '水をやる')).toBe(false);
  await expect(capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-02T00:00:00Z', text: 'メモ', due: '2026-12-01' })).rejects.toThrow('行動にだけ');
  await packet(config, { kind: 'memo', project: 'hub', due: '2026-12-01' }, 'メモ'); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { kind: 'action', repeat: { unit: 'day', every: 1 } }, '水をやる'); expect((await ingest(config)).rejected).toBe(1);
});

test('AIの行を行動にするときに期日を添えると、元の行の見直す日と繰り返しを保ち、期日だけを置き換える', async () => {
  const { config, vault, items } = await fixture();
  const show = items.find(i => i.text === '利用者に見せる')!, name = items.find(i => i.text === '名前を決める')!;
  await setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: '2026-11-20', reviewAfter: '2026-11-10', repeat: { unit: 'month', every: 1 }, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: name.key, due: null, reviewAfter: '2026-11-12', source: 'cli' });
  const from = (i: typeof show) => ({ action_from_input: i.input_id, action_from_text: i.text, action_from_key: i.key });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '利用者に見せる', meta: from(show), due: '2026-11-25' });
  const dated = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '名前を決める', meta: from(name), due: '2026-11-30', repeat: { unit: 'week', every: 2 } });
  const list = (await readNowItems(vault, 'hub'))!.items;
  // 繰り返しを添えなければ元の行の繰り返しを保ち、毎月の日は新しい期日に合わせて覚え直す。
  expect(list.find(i => i.input_id === taken.inputId)!.schedule).toMatchObject({ due: '2026-11-25', review_after: '2026-11-10', repeat: { unit: 'month', every: 1, day: 25 } });
  expect(list.find(i => i.input_id === dated.inputId)!.schedule).toMatchObject({ due: '2026-11-30', review_after: '2026-11-12', repeat: { unit: 'week', every: 2 } });
  // 追加で選んだ日付は、元の行から写した記録（引き取った印）より後に書く。
  const raw = (await readItemSchedules(vault, { raw: true })).records.filter(r => r.input_id === taken.inputId);
  expect(raw.map(r => r.due)).toEqual(['2026-11-20', '2026-11-25']);
  expect(raw[0]!.source_event_id).toMatch(/^take-over:/);
  expect(raw[1]!.source_event_id).toBe(`action-add:${taken.inputId}`);
});

test('項目キーなしでAIの行を行動にしても、期日を添えると元の行の見直す日と繰り返しを保つ。繰り返しのnullは付けない', async () => {
  const { config, vault, items } = await fixture();
  const show = items.find(i => i.text === '利用者に見せる')!, name = items.find(i => i.text === '名前を決める')!;
  await setItemSchedule(config, { projectId: 'hub', itemKey: show.key, due: '2026-12-31', reviewAfter: '2026-11-10', repeat: { unit: 'month', every: 1 }, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: name.key, due: '2026-11-20', reviewAfter: '2026-11-12', repeat: { unit: 'week', every: 1 }, source: 'cli' });
  // 項目キーを添えない引き取り（CLIの--from・--from-text）では記録を写さないので、元の行の記録を、一覧と同じ規則でたどる。
  const keyless = (i: typeof show) => ({ action_from_input: i.input_id, action_from_text: i.text });
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '利用者に見せる', meta: keyless(show), due: '2026-12-31' });
  const list = async () => (await readNowItems(vault, 'hub'))!.items;
  // 期日を変えずに繰り返しを省くと、毎月の覚えている日（31日）もそのまま保つ。
  expect((await list()).find(i => i.input_id === taken.inputId)!.schedule).toMatchObject({ due: '2026-12-31', review_after: '2026-11-10', repeat: { unit: 'month', every: 1, day: 31 } });
  expect((await readItemSchedules(vault, { raw: true })).records.filter(r => r.input_id === taken.inputId).map(r => r.source_event_id)).toEqual([`action-add:${taken.inputId}`]);
  // 繰り返しにnullを添えると、元の行の繰り返しを引き継がない（見直す日は保つ）。
  const once = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: '名前を決める', meta: { ...keyless(name), action_from_key: name.key }, due: '2026-11-21', repeat: null });
  const plain = (await list()).find(i => i.input_id === once.inputId)!.schedule!;
  expect(plain).toMatchObject({ due: '2026-11-21', review_after: '2026-11-12' });
  expect(plain.repeat ?? null).toBeNull();
  // 受付ファイルでも、繰り返しのnullは期日と一緒にだけ受け付ける。
  await packet(config, { kind: 'action', repeat: null }, '水をやる'); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { kind: 'action', due: '2026-12-01', repeat: null }, '水をやる'); expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  const water = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '水をやる')!.schedule!;
  expect(water.due).toBe('2026-12-01');
  expect(water.repeat ?? null).toBeNull();
});

test('行動の追加の再送は、追加のときの日付の記録がなくても、その後に本人が付けた日付を戻さない', async () => {
  const { config, vault } = await fixture();
  // 最初の追加は、行動の入力を保存した後、日付の記録を書く前に止まったとする（期日を添えない追加で代える）。
  const first = await capture(config, { source: 'flutter-mac', sourceEventId: 'REQ-1', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '請求書を出す' });
  const own = async () => (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.input_id === first.inputId)!;
  expect((await own()).schedule ?? null).toBeNull();
  // その間に本人が日付を付け、定例の今回を完了して期日を進める。
  await setItemSchedule(config, { projectId: UNASSIGNED_SCOPE, itemKey: (await own()).key, due: '2026-12-10', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await completeOccurrence(config, { projectId: UNASSIGNED_SCOPE, itemKey: (await own()).key, action: 'done', due: '2026-12-10', source: 'cli', now: new Date('2026-12-10T03:00:00Z') });
  expect((await own()).schedule).toMatchObject({ due: '2026-12-17', repeat: { unit: 'week', every: 1 } });
  // 同じ受付の再送が期日を添えて届いても、行動に日付の記録があるので何も書かない（追加のときの記録があるかどうかでは決めない）。
  const before = (await readItemSchedules(vault, { raw: true })).records.length;
  expect(await capture(config, { source: 'flutter-mac', sourceEventId: 'REQ-1', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '請求書を出す', due: '2026-12-01', repeat: { unit: 'day', every: 1 } })).toMatchObject({ inputId: first.inputId, deduped: true });
  expect((await readItemSchedules(vault, { raw: true })).records).toHaveLength(before);
  expect((await own()).schedule).toMatchObject({ due: '2026-12-17', repeat: { unit: 'week', every: 1 } });
  // 本人が日付を外した後の再送でも、付け直さない。
  await setItemSchedule(config, { projectId: UNASSIGNED_SCOPE, itemKey: (await own()).key, due: null, reviewAfter: null, source: 'cli' });
  await capture(config, { source: 'flutter-mac', sourceEventId: 'REQ-1', kind: 'action', occurredAt: '2026-11-02T00:00:00Z', text: '請求書を出す', due: '2026-12-01' });
  expect((await own()).schedule ?? null).toBeNull();
});

test('2台の端末から同じ日付・同じ外す依頼が重なっても再試行させず、片付いた項目への依頼は理由を付けて断る', async () => {
  const { config, vault, items } = await fixture();
  const [show, name, write] = items as [typeof items[0], typeof items[0], typeof items[0]];
  const fields = { operation: 'item-schedule', source: 'flutter', project_id: 'hub', item_key: show.key, due: '2026-11-20', review_after: null, confirmed: true };
  // 同じ期日の依頼が2つ。2つ目は記録を増やさず、1つ目の記録を返して受け付ける（理由のない失敗にして毎回やり直さない）。
  const set = [await packet(config, fields, ''), await packet(config, fields, '')];
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 0 });
  let { records } = await readItemSchedules(vault);
  expect(records).toHaveLength(1);
  const ids = (sent: { requestId: string }[]) => readIntakeReceipts(config).then(all => sent.map(s => (all.find(r => r.request_id === s.requestId)!.result as { scheduleId: string }).scheduleId));
  expect(await ids(set)).toEqual([records[0]!.id, records[0]!.id]);
  // 外す依頼が2つ。2つ目は外した記録を返す。
  const clear = { ...fields, due: null };
  const cleared = [await packet(config, clear, ''), await packet(config, clear, '')];
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 0 });
  ({ records } = await readItemSchedules(vault));
  expect(records).toHaveLength(2);
  expect(await ids(cleared)).toEqual([records[1]!.id, records[1]!.id]);
  // 日付を一度も付けていない項目から外す依頼と、片付いた項目へ付ける依頼は、理由を付けて断り、停止回復も残さない。
  await setItemResolution(config, { projectId: 'hub', itemKey: name.key, action: 'resolve', source: 'cli' });
  const never = await packet(config, { ...clear, item_key: write.key }, ''), closed = await packet(config, { ...fields, item_key: name.key }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 2 });
  const reason = async (path: string) => intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(path)}.json`))!)).reason;
  expect(await reason(never.path)).toEqual({ code: 'item-unchanged' });
  expect(await reason(closed.path)).toEqual({ code: 'item-closed', state: 'resolved' });
  expect(await vault.files('90_system/intake/pending')).toEqual([]);
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 0 });
  // 受付IDのない呼び出しには文で示す。受付IDのある依頼は、CLIでも端末と同じく、今と同じ日付なら記録を増やさずに受け付ける（ほかの印と同じ）。
  const direct = { projectId: 'hub', itemKey: write.key, reviewAfter: null, source: 'cli' };
  await expect(setItemSchedule(config, { ...direct, due: null })).rejects.toThrow('外す日付はありません');
  const dated = await setItemSchedule(config, { ...direct, due: '2026-12-01', sourceEventId: 'cli:first' });
  await expect(setItemSchedule(config, { ...direct, due: '2026-12-01' })).rejects.toThrow('既に同じ日付');
  expect(await setItemSchedule(config, { ...direct, due: '2026-12-01', sourceEventId: 'cli:second' })).toMatchObject({ deduped: true, scheduleId: dated.scheduleId });
  // 日付の付いた項目を片付けた後の「外す」依頼は、既に外れているものとして受け付けない（何も記録しないまま、戻したときに日付が残るため）。
  await setItemResolution(config, { projectId: 'hub', itemKey: write.key, action: 'resolve', source: 'cli' });
  const late = await packet(config, { ...clear, item_key: write.key }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 0, rejected: 1 });
  expect(await reason(late.path)).toEqual({ code: 'item-closed', state: 'resolved' });
  expect((await readItemSchedules(vault)).records).toHaveLength(3);
});
