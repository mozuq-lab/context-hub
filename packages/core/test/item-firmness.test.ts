import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { readNowItems } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, duePlacement, readItemSchedules, scheduleLabel, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { dueLoad, dayLoadLabel } from '../src/item-load.js';
import { buildCalendar } from '../src/calendar.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { unassignedItemLabel } from '../src/unassigned-actions.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 見積書を返す\n- [確認済み] 名前を決める\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items };
}

test('必ず・目安の表示と、期日の欄での置き場', () => {
  expect(scheduleLabel({ due: '2026-12-24', review_after: null, firmness: 'firm' })).toBe('期日 2026-12-24（必ず）');
  expect(scheduleLabel({ due: '2026-12-24', review_after: null, repeat: { unit: 'week', every: 1 }, firmness: 'soft' })).toBe('期日 2026-12-24（毎週・目安）');
  expect(scheduleLabel({ due: '2026-12-24', review_after: null })).toBe('期日 2026-12-24');
  expect(duePlacement('overdue', 'firm')).toBe('firm');
  expect(duePlacement('today', 'firm')).toBe('firm');
  expect(duePlacement('week', 'firm')).toBe('week');
  expect(duePlacement('overdue', 'soft')).toBe('soft-late');
  expect(duePlacement('today', 'soft')).toBe('today');
  expect(duePlacement('overdue', null)).toBe('overdue');
});

test('必ずはHOMEの期日の欄の先頭に出し、過ぎた目安は1行にまとめる。重みは省くと保ち、nullや期日を外すと外れる', async () => {
  const { config, vault, items } = await fixture();
  const [quote, name, write, open] = items as [typeof items[0], typeof items[0], typeof items[0], typeof items[0]];
  const clock = new Date('2026-12-17T03:00:00Z'), today = todayIn(config.timezone, clock);
  await setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, -2), reviewAfter: null, firmness: 'firm', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: name.key, due: addDays(today, -3), reviewAfter: null, firmness: 'soft', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: write.key, due: addDays(today, -1), reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: open.key, due: addDays(today, 2), reviewAfter: null, firmness: 'soft', source: 'cli' });
  // 期日のない重みは受け付けない。
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: open.key, due: null, reviewAfter: '2026-12-30', firmness: 'firm', source: 'cli' })).rejects.toThrow();
  const listed = (await readNowItems(vault, 'hub'))!.items;
  expect(listed.find(i => i.key === quote.key)!.schedule).toMatchObject({ firmness: 'firm' });
  expect(listed.find(i => i.key === write.key)!.schedule).not.toHaveProperty('firmness');
  expect(await vault.read('10_projects/hub/NOW.md')).toContain(`期日 ${addDays(today, -2)}（必ず）`);

  await rebuildDashboard(config, { now: clock });
  const home = (await vault.read('HOME.md'))!;
  const section = home.slice(home.indexOf('## 次の一手（進行中のプロジェクト）'), home.indexOf('### プロジェクトごと'));
  expect(section.indexOf('### 必ず（1件）')).toBeLessThan(section.indexOf('### 期限切れ（1件）'));
  expect(section).toMatch(new RegExp(`### 必ず（1件）\\n[^\\n]+\\n- 期日 ${addDays(today, -2)}（必ず） — [^\\n]+見積書を返す`));
  expect(section).toMatch(/### 期限切れ（1件）\n- 期日 [^\n]+説明を書く/);
  expect(section).toContain(`### 目安を過ぎた項目（1件）\n- 自分で決めた目安の日を過ぎた項目が1件あります（最も古い目安 ${addDays(today, -3)}）`);
  expect(section).not.toMatch(/- 期日 [^\n]+名前を決める/);
  expect(section).toMatch(/### 7日以内（1件）\n- 期日 [^\n]+（目安） — [^\n]+配布方法/);

  // 重みを省いた依頼（重みを知らない版のアプリ）は今の重みを保つ。
  await setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, 1), reviewAfter: null, source: 'flutter', sourceEventId: 'REQ-keep' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === quote.key)!.schedule).toMatchObject({ due: addDays(today, 1), firmness: 'firm' });
  // 同じ受付IDの再送は重複させず、別の重みなら断る。
  expect(await setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, 1), reviewAfter: null, source: 'flutter', sourceEventId: 'REQ-keep' })).toMatchObject({ deduped: true });
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, 1), reviewAfter: null, firmness: 'soft', source: 'flutter', sourceEventId: 'REQ-keep' })).rejects.toThrow('別の日付');
  // 重みだけを変える依頼も記録になり、同じ重みは変わらない扱い。
  await setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, 1), reviewAfter: null, firmness: 'soft', source: 'cli' });
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, 1), reviewAfter: null, firmness: 'soft', source: 'cli' })).rejects.toThrow('既に同じ日付');
  // nullで外す。
  await setItemSchedule(config, { projectId: 'hub', itemKey: quote.key, due: addDays(today, 1), reviewAfter: null, firmness: null, source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === quote.key)!.schedule).not.toHaveProperty('firmness');
  // 期日を外すと重みも外れ、付け直しても戻らない。
  await setItemSchedule(config, { projectId: 'hub', itemKey: open.key, due: null, reviewAfter: '2026-12-30', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: open.key, due: '2026-12-31', reviewAfter: null, source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.schedule).not.toHaveProperty('firmness');
});

test('プロジェクト未定の行動にも必ず・目安を添える', () => {
  expect(unassignedItemLabel({ schedule: { due: '2026-12-24', review_after: null, firmness: 'firm' } } as Parameters<typeof unassignedItemLabel>[0])).toBe('（期日 2026-12-24（必ず））');
});

test('定例の次の回は重みを引き継ぐ', async () => {
  const { config, vault, items } = await fixture();
  const key = items[0]!.key;
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-12-17', reviewAfter: null, repeat: { unit: 'week', every: 1 }, firmness: 'firm', source: 'cli' });
  const result = await completeOccurrence(config, { projectId: 'hub', itemKey: key, action: 'done', due: '2026-12-17', source: 'cli', now: new Date('2026-12-17T03:00:00Z') });
  const next = (await readItemSchedules(vault)).records.at(-1)!;
  expect(next).toMatchObject({ due: result.nextDue, firmness: 'firm', repeat: { unit: 'week', every: 1 } });
});

test('必ずが2件重なる日は、件数・手間を問わず期日が重なる日にする', () => {
  const entry = (key: string, firm: boolean) => ({ scope: 'hub', key, section: 'next' as const, text: key, due: '2026-12-20', repeat: null, firm });
  const one = dueLoad([entry('a', true), entry('b', false)], '2026-12-17');
  expect(one.days.find(d => d.date === '2026-12-20')).toMatchObject({ count: 2, firm: 1, crowded: false });
  const two = dueLoad([entry('a', true), entry('b', true)], '2026-12-17');
  const day = two.days.find(d => d.date === '2026-12-20')!;
  expect(day).toMatchObject({ count: 2, firm: 2, crowded: true });
  expect(dayLoadLabel(day)).toBe('2件・うち必ず2件（手間の目安なし）');
});

test('カレンダーは設定で必ずだけを書き出し、件名に必ず・目安を添える', () => {
  const item = (itemKey: string, firmness: 'firm' | 'soft' | null) => ({ projectId: 'hub', projectTitle: '集約ツール', itemKey, section: 'next' as const, text: itemKey, due: '2026-12-24', reviewAfter: null, firmness, scheduledAt: '2026-12-17T00:00:00Z' });
  const items = [item('a', 'firm'), item('b', 'soft'), item('c', null)];
  const base = { enabled: true, reviewDates: false, titles: 'item' as const }, privacy = { redactSecrets: false, patterns: [] };
  const all = buildCalendar({ calendar: base, privacy }, items);
  expect(all.split('BEGIN:VEVENT').length - 1).toBe(3);
  expect(all).toContain('SUMMARY:[期日・必ず] 集約ツール: a');
  expect(all).toContain('SUMMARY:[期日・目安] 集約ツール: b');
  expect(all).toContain('SUMMARY:[期日] 集約ツール: c');
  const firm = buildCalendar({ calendar: { ...base, dueDates: 'firm' }, privacy }, items);
  expect(firm.split('BEGIN:VEVENT').length - 1).toBe(1);
  expect(firm).toContain('SUMMARY:[期日・必ず] 集約ツール: a');
});

test('目安を7日以上過ぎたままの項目を週次レビューに出し、受付と行動の追加でも重みを付けられる', async () => {
  const { config, vault, items } = await fixture();
  const clock = new Date('2026-12-17T03:00:00Z'), today = todayIn(config.timezone, clock);
  await setItemSchedule(config, { projectId: 'hub', itemKey: items[1]!.key, due: addDays(today, -7), reviewAfter: null, firmness: 'soft', source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: items[2]!.key, due: addDays(today, -6), reviewAfter: null, firmness: 'soft', source: 'cli' });
  const list = await buildWeeklyReview(config, vault, clock);
  expect(list.soft_late).toMatchObject([{ item_key: items[1]!.key, due: addDays(today, -7) }]);
  expect(list).toMatchObject({ soft_late_total: 1, soft_late_days: 7 });
  // 過ぎた目安はHOMEと同じく期限切れに数えない。
  expect(list.dated.filter(d => d.item_key === items[1]!.key || d.item_key === items[2]!.key)).toEqual([]);
  expect(list.dated_counts.overdue).toBe(0);
  expect(weeklyReviewDigestLines(list, clock, config.timezone).join('\n')).toContain('目安を7日以上過ぎたままの項目（1件。付け直す・期日を外す・いつかやるへ移す）');

  // 受付の期日の依頼（firmness）。
  const fields = { operation: 'item-schedule', source: 'flutter', project_id: 'hub', item_key: items[0]!.key, due: '2026-12-24', review_after: null, confirmed: true };
  await packet(config, { ...fields, due: null, firmness: 'firm' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, firmness: 'sometimes' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, firmness: 'firm' }, ''); expect((await ingest(config)).accepted).toBe(1);
  expect((await readNowItems(vault, 'hub'))!.items[0]!.schedule).toMatchObject({ due: '2026-12-24', firmness: 'firm' });
  // 行動の追加に添える重み。
  await packet(config, { operation: 'capture', kind: 'action', project: 'hub', due: '2026-12-25', firmness: 'soft' }, '請求書を送る');
  expect((await ingest(config)).accepted).toBe(1);
  const added = (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '請求書を送る')!;
  expect(added.schedule).toMatchObject({ due: '2026-12-25', firmness: 'soft' });
  await packet(config, { operation: 'capture', kind: 'action', project: 'hub', firmness: 'soft' }, '期日のない行動');
  expect((await ingest(config)).rejected).toBe(1);
});
