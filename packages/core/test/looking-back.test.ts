import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { intakeFeatures } from '../src/intake.js';
import { LOOKING_BACK_PER_DAY, lookingBack, lookingBackDates, lookingBackFrom } from '../src/looking-back.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

const at = (iso: string) => ({ occurredAt: iso, receivedAt: iso });

test('何か月前の日は、その月にない日にちの日は出さず、月の最終日に前の月の残りの日をまとめて出す', () => {
  expect(lookingBackDates('2026-12-15', 1)).toEqual(['2026-11-15']);
  expect(lookingBackDates('2026-12-15', 12)).toEqual(['2025-12-15']);
  expect(lookingBackDates('2026-02-15', 3)).toEqual(['2025-11-15']);
  expect(lookingBackDates('2027-03-28', 1)).toEqual(['2027-02-28']);
  expect(lookingBackDates('2027-03-29', 1)).toEqual([]);
  expect(lookingBackDates('2027-03-31', 1)).toEqual([]);
  expect(lookingBackDates('2028-03-29', 1)).toEqual(['2028-02-29']);
  expect(lookingBackDates('2027-02-28', 1)).toEqual(['2027-01-28', '2027-01-29', '2027-01-30', '2027-01-31']);
  expect(lookingBackDates('2026-11-30', 1)).toEqual(['2026-10-30', '2026-10-31']);
  expect(lookingBackDates('2026-12-31', 1)).toEqual([]);
  expect(lookingBackDates('2027-09-30', 6)).toEqual(['2027-03-30', '2027-03-31']);
  expect(lookingBackDates('2027-01-31', 3)).toEqual(['2026-10-31']);
  expect(lookingBackDates('2026-08-31', 6)).toEqual([]);
  expect(lookingBackDates('2026-08-28', 6)).toEqual(['2026-02-28']);
});

test('1か月前・3か月前・半年前・1年前の日に書いたメモと作業要約を各日2件まで、書いた時刻の順に選ぶ。行動と記録のない日は出さない', () => {
  const input = (id: string, kind: string, occurred_at: string) => ({ id, kind, path: `00_inbox/${id}.md`, occurred_at, recorded_on: null, text: id, corrected: false, projects: [] }) as Parameters<typeof lookingBackFrom>[0] extends ReadonlyMap<string, readonly (infer T)[]> ? T : never;
  const days = new Map([
    ['2026-11-15', [input('a', 'memo', '2026-11-15T01:00:00Z'), input('b', 'action', '2026-11-15T02:00:00Z'), input('c', 'work-summary', '2026-11-15T03:00:00Z'), input('d', 'memo', '2026-11-15T04:00:00Z')]],
    ['2025-12-15', [input('e', 'memo', '2025-12-15T01:00:00Z')]],
    ['2026-09-15', [input('f', 'action', '2026-09-15T01:00:00Z')]],
  ]);
  expect(lookingBackFrom(days, '2026-12-15')).toEqual([
    { months: 1, label: '1か月前', date: '2026-11-15', inputs: [expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'c' })], total: 3 },
    { months: 12, label: '1年前', date: '2025-12-15', inputs: [expect.objectContaining({ id: 'e' })], total: 1 },
  ]);
  expect(lookingBackFrom(new Map(), '2026-12-15')).toEqual([]);
  expect(LOOKING_BACK_PER_DAY).toBe(2);
});

test('HOMEの「前の今ごろ」は、出来事の日付・訂正を「日付から振り返る」と同じに数え、本文を伏せ字にしてから出す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const now = new Date('2026-12-15T03:00:00Z');
  const month = await capture(config, { source: 'cli', project: 'hub', ...at('2026-11-15T01:00:00Z'), text: '同期の順番を変える案。鍵は sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 だった' });
  // 出来事の日付を付けたメモは、その日（3か月前）に数える。
  const happened = await capture(config, { source: 'cli', ...at('2026-12-01T01:00:00Z'), happenedOn: '2026-09-15', text: '鈴木さんと話した' });
  const year = await capture(config, { source: 'cli', ...at('2025-12-15T01:00:00Z'), text: '去年の迷い' });
  await correctInput(config, year.inputId, { text: '去年の迷い（訂正）', source: 'cli', occurredAt: '2026-01-02T01:00:00Z' });
  const view = await lookingBack(config, { now });
  expect(view.days.map(d => [d.label, d.date, d.inputs.map(i => i.id)])).toEqual([
    ['1か月前', '2026-11-15', [month.inputId]],
    ['3か月前', '2026-09-15', [happened.inputId]],
    ['1年前', '2025-12-15', [year.inputId]],
  ]);
  expect(view.days[0]!.inputs[0]!.text).not.toContain('sk-ant-api03');
  expect(view.days[2]!.inputs[0]).toMatchObject({ text: '去年の迷い（訂正）', corrected: true });
  expect(view.projects).toEqual({ hub: '集約ツール' });
  expect((await lookingBack(config, { today: '2026-12-16' })).days).toEqual([]);
  await rebuildDashboard(config, { now });
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('## 前の今ごろ');
  expect(home).toContain(`- 1か月前（2026-11-15）\n  - [同期の順番を変える案。`);
  expect(home).toContain(`](${month.path}) — 集約ツール / ${month.inputId}`);
  expect(home).not.toContain('sk-ant-api03');
  expect(home).toContain(`- 1年前（2025-12-15）\n  - [去年の迷い（訂正）](${year.path}) / ${year.inputId}`);
  await rebuildDashboard(config, { now: new Date('2026-12-16T03:00:00Z') });
  expect((await vault.read('HOME.md'))!).not.toContain('## 前の今ごろ');
  expect(intakeFeatures(config).looking_back).toEqual({ months: [1, 3, 6, 12], per_day: 2 });
});
