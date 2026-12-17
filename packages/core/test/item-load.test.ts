import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { readNowItems } from '../src/item-resolutions.js';
import { setItemSchedule } from '../src/item-schedules.js';
import { setItemEffort } from '../src/item-efforts.js';
import { setItemWait } from '../src/item-waits.js';
import { intakeFeatures } from '../src/intake.js';
import { readDueLoad, todayOverview } from '../src/today.js';
import { crowdedSection, dueLoad, dueRounds, everyDayRepeat, hoursLabel, type DueLoadEntry } from '../src/item-load.js';
import { loadConfig } from '../src/config.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const entry = (key: string, due: string, extra: Partial<DueLoadEntry> = {}): DueLoadEntry => ({ scope: 'hub', key, section: 'next', text: key, due, repeat: null, ...extra });

test('日ごとに件数と手間の合計を数え、件数か手間の目安を超えた日を重なる日にする。期限切れと期間の外は数えない', () => {
  const load = dueLoad([
    entry('a', '2026-12-12', { effort: 'half-day' }), entry('b', '2026-12-12', { effort: 'quick' }),
    entry('c', '2026-12-13'), entry('d', '2026-12-13'), entry('e', '2026-12-13', { effort: 'hour' }),
    entry('f', '2026-12-11'), entry('g', '2026-12-25'), entry('h', '2026-12-26'),
  ], '2026-12-12', { days: 14, maxItems: 2, maxHours: 4 });
  expect(load.days).toHaveLength(14);
  expect(load.days[0]).toMatchObject({ date: '2026-12-12', count: 2, hours: 4.25, unestimated: 0, crowded: true });
  expect(load.days[1]).toMatchObject({ date: '2026-12-13', count: 3, hours: 1, unestimated: 2, crowded: true });
  // 期間の最後の日（今日から13日後）は数え、その次の日と期限切れは数えない。
  expect(load.days[13]).toMatchObject({ date: '2026-12-25', count: 1, crowded: false });
  expect(load.days.flatMap(d => d.items.map(i => i.key)).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'g']);
  // 4時間ちょうどは超えていない。
  expect(dueLoad([entry('a', '2026-12-12', { effort: 'half-day' })], '2026-12-12', { days: 1, maxItems: 5, maxHours: 4 }).days[0]!.crowded).toBe(false);
  const text = crowdedSection(load);
  expect(text).toContain('### 期日が重なる日（2日）');
  expect(text).toContain('- 2026-12-12（土）: 2件・手間 約4.3時間');
  expect(text).toContain('- 2026-12-13（日）: 3件・手間 約1時間（目安なし2件）');
  expect(crowdedSection(dueLoad([entry('a', '2026-12-12')], '2026-12-12'))).toBe('');
  expect(hoursLabel(0.5)).toBe('30分');
});

test('定例は今の回とその後の回を推定して数え、毎日・平日の定例は日ごとの判定から外す', () => {
  const weekly = { unit: 'week', every: 1 } as const;
  expect(dueRounds('2026-12-14', weekly, '2026-12-12', '2026-12-25')).toEqual([{ date: '2026-12-14', round: false }, { date: '2026-12-21', round: true }]);
  // 今の回が期限切れなら、今日完了したときの次の回から数える（期限切れの回は「期限切れ」の欄で示す）。
  expect(dueRounds('2026-12-07', weekly, '2026-12-12', '2026-12-25')).toEqual([{ date: '2026-12-14', round: true }, { date: '2026-12-21', round: true }]);
  expect(dueRounds('2026-12-12', { unit: 'week', every: 1, weekdays: [1, 3] }, '2026-12-12', '2026-12-18')).toEqual([{ date: '2026-12-12', round: false }, { date: '2026-12-14', round: true }, { date: '2026-12-16', round: true }]);
  expect(dueRounds('2026-12-31', { unit: 'month', every: 1, day: 31 }, '2026-12-12', '2027-02-28').map(r => r.date)).toEqual(['2026-12-31', '2027-01-31', '2027-02-28']);
  expect(everyDayRepeat({ unit: 'day', every: 1 })).toBe(true);
  expect(everyDayRepeat({ unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] })).toBe(true);
  expect(everyDayRepeat({ unit: 'week', every: 1, weekdays: [1, 3, 5] })).toBe(false);
  expect(everyDayRepeat({ unit: 'day', every: 2 })).toBe(false);
  expect(everyDayRepeat(null)).toBe(false);
  const load = dueLoad([entry('daily', '2026-12-12', { repeat: { unit: 'day', every: 1 } }), entry('w', '2026-12-14', { repeat: weekly })], '2026-12-12');
  expect(load.everyDay.map(i => i.key)).toEqual(['daily']);
  expect(load.days.filter(d => d.count).map(d => [d.date, d.items[0]!.round])).toEqual([['2026-12-14', false], ['2026-12-21', true]]);
});

test('HOMEの期日の欄・今日の見通し・ctx item loadに重なる日を出し、連絡待ちは数えない。端末向けの機能一覧に数え方を載せる', async () => {
  const setup = await workflowSetup(roots), vault = setup.vault;
  const config = { ...setup.config, dueLoad: { days: 14, maxItems: 2, maxHours: 4 } };
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-12-10T00:00:00Z', receivedAt: '2026-12-10T00:00:00Z', text: '## 次の一手\n- [確認済み] 見積もりを出す\n- [確認済み] 請求書を送る\n- [確認済み] 資料を直す\n- [確認済み] 返事を待つ' });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const key = (text: string) => items.find(i => i.text === text)!.key;
  for (const t of ['見積もりを出す', '請求書を送る', '資料を直す', '返事を待つ']) await setItemSchedule(config, { projectId: 'hub', itemKey: key(t), due: '2026-12-16', reviewAfter: null, source: 'cli' });
  await setItemEffort(config, { projectId: 'hub', itemKey: key('見積もりを出す'), effort: 'hour', source: 'cli' });
  const now = new Date('2026-12-12T00:00:00Z');
  // 3件で目安（2件）を超える。
  await rebuildDashboard(config, { now });
  let home = (await vault.read('HOME.md'))!;
  expect(home).toContain('### 期日が重なる日（1日）');
  expect(home).toContain('- 2026-12-16（水）: 4件・手間 約1時間（目安なし3件）');
  // 連絡待ちにした項目は数えない。
  await setItemWait(config, { projectId: 'hub', itemKey: key('返事を待つ'), waiting: { since: '2026-12-12' }, source: 'cli', now });
  await rebuildDashboard(config, { now });
  home = (await vault.read('HOME.md'))!;
  expect(home).toContain('- 2026-12-16（水）: 3件・手間 約1時間（目安なし2件）');
  expect(await todayOverview(config, { personal: false, now })).toContain('- 2026-12-16（水）: 3件');
  // 1つのプロジェクトに絞ると、そのプロジェクトの項目がある重なる日だけを、全体の量とそのプロジェクトの件数で示す。
  expect(await todayOverview(config, { personal: false, now, projectId: 'hub' })).toContain('- 2026-12-16（水）: 3件・手間 約1時間（目安なし2件）（うちこのプロジェクト3件）');
  await addProject(config, { id: 'side', title: '別の仕事' });
  expect(await todayOverview(config, { personal: false, now, projectId: 'side' })).not.toContain('期日が重なる日');
  const { load, text } = await readDueLoad(config, { now, days: 7 });
  expect(load.days).toHaveLength(7);
  expect(text).toContain('## 2026-12-16（水） 3件・手間 約1時間（目安なし2件） — 重なる');
  expect(text).toContain('- 集約ツール 次の一手: 見積もりを出す（手間 1時間ほど）');
  expect(text).not.toContain('返事を待つ');
  // 目安を超えなければ欄を出さない。
  await rebuildDashboard({ ...config, dueLoad: { days: 14, maxItems: 5, maxHours: 4 } }, { now });
  expect((await vault.read('HOME.md'))!).not.toContain('期日が重なる日');
  expect(intakeFeatures(config).due_load).toEqual({ days: 14, max_items: 2, max_hours: 4, effort_hours: { quick: 0.25, hour: 1, 'half-day': 4 }, firm_crowded: 2 });
});

test('設定のdueLoadは省くと既定値になり、範囲の外は断る', async () => {
  const root = roots[roots.push(`/tmp/ctx-load-${process.pid}-${Date.now()}`) - 1]!;
  const config = await loadConfig('/nonexistent/config.json', { vaultPath: `${root}/vault`, statePath: `${root}/state` });
  expect(config.dueLoad).toEqual({ days: 14, maxItems: 5, maxHours: 4 });
  const partial = await loadConfig('/nonexistent/config.json', { vaultPath: `${root}/vault`, statePath: `${root}/state`, dueLoad: { maxItems: 3 } });
  expect(partial.dueLoad).toEqual({ days: 14, maxItems: 3, maxHours: 4 });
  await expect(loadConfig('/nonexistent/config.json', { vaultPath: `${root}/vault`, statePath: `${root}/state`, dueLoad: { days: 61 } })).rejects.toThrow('dueLoad');
});
