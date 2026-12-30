import { afterEach, expect, test } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { loadConfig } from '../src/config.js';
import { calendarDate, localDate, todayIn } from '../src/day-rule.js';
import { applyDayStart, nowDayStartsPath } from '../src/day-start.js';
import { clientPreferencesPath, setClientPreferences } from '../src/client-preferences.js';
import { ingest, readIntakeReceipts, INTAKE_FEATURES_PATH } from '../src/intake.js';
import { happenedOnMatches, happenedOnProblem } from '../src/happened.js';
import { readNowItems } from '../src/item-resolutions.js';
import { completeOccurrence, readItemOccurrences, setItemSchedule } from '../src/item-schedules.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { rebuildNow } from '../src/views.js';
import { dayView } from '../src/day-view.js';
import { setItemProgress } from '../src/item-progress.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const jst = (value: string) => new Date(`${value}:00+09:00`), rule = (dayStartHour: number) => ({ timezone: 'Asia/Tokyo', dayStartHour });
const day = (starts_at: number, at: string) => ({ schema_version: 1 as const, device: 'mac', groups: { day: { updated_at: at, value: { starts_at } } } });

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', text: '## 次の一手\n- [確認済み] 日記を書く\n- [確認済み] 請求書を出す' });
  await organize(config, new MockLlm());
  const item = async (text: string) => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === text)!;
  return { config, vault, item };
}

test('区切りの時刻より前は前の日に数え、ファイル名に使う暦の日付は0時に変わる', () => {
  expect(todayIn(rule(4), jst('2026-12-30T00:30'))).toBe('2026-12-29');
  expect(todayIn(rule(4), jst('2026-12-30T03:59'))).toBe('2026-12-29');
  expect(todayIn(rule(4), jst('2026-12-30T04:00'))).toBe('2026-12-30');
  expect(todayIn(rule(0), jst('2026-12-30T00:00'))).toBe('2026-12-30');
  expect(localDate('2026-12-31T16:30:00Z', rule(4))).toBe('2026-12-31');
  expect(calendarDate('2026-12-31T16:30:00Z', 'Asia/Tokyo')).toBe('2027-01-01');
});

test('既定は午前4時。設定ファイルで変えられ、アプリで決めた値を優先する', async () => {
  const { config, vault } = await fixture(), file = join(dirname(config.vaultPath), 'config.json');
  const load = async (extra = {}) => { await mkdir(dirname(file), { recursive: true }); await writeFile(file, JSON.stringify({ vaultPath: config.vaultPath, statePath: config.statePath, ...extra })); return (await loadConfig(file)).dayStartHour; };
  expect(await load()).toBe(4);
  expect(await load({ dayStartHour: 2 })).toBe(2);
  await expect(load({ dayStartHour: 7 })).rejects.toThrow('dayStartHour');
  await setClientPreferences(config, { payload: day(5, '2026-11-21T01:00:00Z'), source: 'flutter', sourceEventId: 'REQ-1' });
  expect(config.dayStartHour).toBe(5);
  expect(await load({ dayStartHour: 2 })).toBe(5);
  // 遅れて届いた古い変更では戻さない。
  await setClientPreferences(config, { payload: day(0, '2026-11-20T01:00:00Z'), source: 'flutter', sourceEventId: 'REQ-2' });
  expect(await load()).toBe(5);
  // 記録を読めないときは、設定の値を使う。
  await vault.write(clientPreferencesPath, '{broken');
  expect(await load({ dayStartHour: 2 })).toBe(2);
});

test('アプリからの区切りの変更を受け付け、範囲の外は断る', async () => {
  const { config, vault } = await fixture(), base = { operation: 'client-preferences', source: 'flutter', confirmed: true };
  await packet(config, base, JSON.stringify(day(7, '2026-11-21T01:00:00Z')));
  expect((await ingest(config)).rejected).toBe(1);
  const ok = await packet(config, base, JSON.stringify(day(3, '2026-11-21T01:00:00Z')));
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readIntakeReceipts(config)).find(r => r.request_id === ok.requestId)).toMatchObject({ result: { applied: ['day'] } });
  await rebuildDashboard(config);
  expect(JSON.parse((await vault.read(INTAKE_FEATURES_PATH))!).day_start).toEqual({ hour: 3, max_hour: 6 });
});

test('0時すぎに片付けた毎日の定例は、次の日の回を飛ばさない', async () => {
  const { config, item } = await fixture(), key = (await item('日記を書く')).key;
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-12-29', reviewAfter: null, repeat: { unit: 'day', every: 1 }, source: 'cli' });
  const done = (due: string, at: string) => completeOccurrence(config, { projectId: 'hub', itemKey: key, action: 'done', due, source: 'cli', now: jst(at) });
  expect((await done('2026-12-29', '2026-12-30T00:30')).nextDue).toBe('2026-12-30');
  // 区切りをすぎてから片付けたときは、過ぎた回をためない。
  expect((await done('2026-12-30', '2026-12-31T04:00')).nextDue).toBe('2027-01-01');
});

test('定例の回は、受け付けた時刻ではなく本人が片付けた時刻で次の回を決める', async () => {
  const { config, vault, item } = await fixture(), key = (await item('日記を書く')).key;
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-22', reviewAfter: null, repeat: { unit: 'day', every: 1 }, source: 'cli' });
  const send = (due: string, occurred_at: string) => packet(config, { operation: 'item-occurrence', source: 'flutter', project_id: 'hub', item_key: key, action: 'done', due, confirmed: true, occurred_at }, '');
  // 区切りの直前に押した依頼を、後の日に受け付ける。
  await send('2026-11-22', jst('2026-11-23T03:50').toISOString());
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readItemOccurrences(vault)).records.at(-1)).toMatchObject({ due: '2026-11-22', next_due: '2026-11-23' });
  // 端末の時計が進んでいても、先の日の回までは進めない。
  await send('2026-11-23', '2099-01-01T00:00:00Z');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readItemOccurrences(vault)).records.at(-1)!.next_due < '2098-01-01').toBe(true);
});

test('HOMEの期日と日付からの振り返りは、区切りの時刻まで前の日のものとして扱う', async () => {
  const { config, vault, item } = await fixture();
  await setItemSchedule(config, { projectId: 'hub', itemKey: (await item('請求書を出す')).key, due: '2026-12-29', reviewAfter: null, source: 'cli' });
  const home = async (at: string) => { await rebuildDashboard(config, { now: jst(at) }); return (await vault.read('HOME.md'))!; };
  expect(await home('2026-12-30T00:30')).not.toContain('期限切れ');
  expect(await home('2026-12-30T04:00')).toContain('期限切れ');
  const at = jst('2026-11-26T01:00').toISOString();
  await capture(config, { source: 'file', kind: 'memo', occurredAt: at, receivedAt: at, text: '夜ふけのメモ' });
  const input = (await readInputs(config)).find(i => i.text.trim() === '夜ふけのメモ')!;
  expect((await dayView(config, '2026-11-25')).inputs.map(i => i.id)).toEqual([input.id]);
  // 原文のファイル名は、区切りに関係なく暦の日付のまま。
  expect(input.path).toBe(`00_inbox/2026-11-26_${input.id}.md`);
  config.dayStartHour = 0;
  expect((await dayView(config, '2026-11-26')).inputs.map(i => i.id)).toEqual([input.id]);
});

test('出来事の日付は、0時すぎに前の日と暦の今日のどちらを選んでも、書いた日のこととして扱う', async () => {
  const { config } = await fixture(), at = jst('2026-11-26T01:00').toISOString();
  expect(happenedOnProblem('2026-11-26', at, config, 365)).toBeUndefined();
  expect(happenedOnProblem('2026-11-27', at, config, 365)).toBe('future');
  for (const happenedOn of ['2026-11-25', '2026-11-26']) {
    await capture(config, { source: 'file', kind: 'memo', occurredAt: at, receivedAt: at, happenedOn, text: `${happenedOn}を選んだメモ` });
  }
  await capture(config, { source: 'file', kind: 'memo', occurredAt: at, receivedAt: at, happenedOn: '2026-11-24', text: '前の日のこと' });
  expect((await readInputs(config)).filter(i => i.happened_on !== undefined).map(i => i.happened_on)).toEqual(['2026-11-24']);
});

test('区切りが変わったら、項目一覧に書いた日付も次のHOMEの作り直しで数え直す', async () => {
  const { config, vault, item } = await fixture(), key = (await item('請求書を出す')).key;
  await setItemProgress(config, { projectId: 'hub', itemKey: key, progress: { since: '2026-11-01' }, source: 'cli' });
  const path = '90_system/now-items/hub.json', generated = async () => (await vault.read(path))!;
  await rebuildDashboard(config);
  const before = await generated();
  await rebuildDashboard(config);
  expect(await generated()).toBe(before);
  // 区切りを知らない前の版が作った項目一覧（どの区切りで数えたかの記録がない・生成時点が合わない）は、1回だけ作り直す。
  const later = () => new Promise(resolve => setTimeout(resolve, 5));
  await vault.remove(nowDayStartsPath);
  await later(); await rebuildDashboard(config);
  const after = await generated();
  expect(after).not.toBe(before);
  await vault.write(path, after.replace(/"generated_at":"[^"]+"/, '"generated_at":"2026-11-20T00:00:00.000Z"'));
  await rebuildDashboard(config);
  const again = await generated();
  expect(again).not.toContain('"generated_at":"2026-11-20T00:00:00.000Z"');
  await later(); await rebuildDashboard(config);
  expect(await generated()).toBe(again);
});

test('定義の不正や、処理の途中の区切りの変更で数え直せなかったNOWも、後のHOMEの作り直しで数え直す', async () => {
  const { config, vault } = await fixture(), hours = async () => JSON.parse((await vault.read(nowDayStartsPath))!).projects.hub.hour;
  await rebuildDashboard(config);
  expect(await hours()).toBe(4);
  // 定義が不正な間に区切りが変わり、機能一覧だけが新しくなっても、定義を直した後に数え直す。
  await vault.write('10_projects/broken/project.md', '---\nid: broken\n---\n');
  await setClientPreferences(config, { payload: day(1, '2026-11-21T01:00:00Z'), source: 'flutter', sourceEventId: 'REQ-1' });
  await rebuildDashboard(config);
  expect(await hours()).toBe(4);
  await vault.remove('10_projects/broken/project.md');
  await rebuildDashboard(config);
  expect(await hours()).toBe(1);
  // 長い処理が、手元の古い区切りのままNOWを作った。
  await rebuildNow({ ...config, dayStartHour: 4 }, 'hub');
  expect(await hours()).toBe(4);
  await rebuildDashboard({ ...config, dayStartHour: 4 });
  expect(await hours()).toBe(1);
});

test('項目の記録が読めず数え直せないときも、HOMEは作って知らせる', async () => {
  const { config, vault } = await fixture();
  await vault.remove(nowDayStartsPath);
  await vault.write('90_system/item-resolutions/RES-01K5ABCDEFGHJKMNPQRSTVWXYZ.json', '{');
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain('今の1日の区切り（4時）で数え直せませんでした');
  await vault.remove('90_system/item-resolutions/RES-01K5ABCDEFGHJKMNPQRSTVWXYZ.json');
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('数え直せませんでした');
});

test('ほかの好みが読めない記録に別の好みが届いても、区切りは消えない', async () => {
  const { config, vault } = await fixture();
  await setClientPreferences(config, { payload: day(0, '2026-11-21T01:00:00Z'), source: 'flutter', sourceEventId: 'REQ-1' });
  const stored = JSON.parse((await vault.read(clientPreferencesPath))!);
  await vault.write(clientPreferencesPath, JSON.stringify({ ...stored, groups: { ...stored.groups, unknown: { value: 1 } } }));
  await setClientPreferences(config, { payload: { schema_version: 1, device: 'mac', groups: { pins: { updated_at: '2026-11-21T02:00:00Z', value: { ids: ['hub'] } } } }, source: 'flutter', sourceEventId: 'REQ-2' });
  const groups = JSON.parse((await vault.read(clientPreferencesPath))!).groups;
  expect(Object.keys(groups).sort()).toEqual(['day', 'pins']);
  expect(groups.day.value).toEqual({ starts_at: 0 });
});

test('保存した後に区切りが変わっても、出来事の日付の同じ依頼は同じ原文とみなす', () => {
  const at = jst('2026-12-02T01:00').toISOString();
  for (const hour of [0, 4]) {
    expect(happenedOnMatches('2026-12-01', '2026-12-01', at, rule(hour))).toBe(true);
    expect(happenedOnMatches(undefined, '2026-12-01', at, rule(hour))).toBe(true);
    expect(happenedOnMatches(undefined, '2026-12-02', at, rule(hour))).toBe(true);
    expect(happenedOnMatches(undefined, '2026-11-30', at, rule(hour))).toBe(false);
    expect(happenedOnMatches('2026-12-01', '2026-11-30', at, rule(hour))).toBe(false);
  }
});

test('まだVaultがなくても、設定の区切りのまま読み込める', async () => {
  const { config } = await workflowSetup(roots);
  expect((await applyDayStart({ ...config, vaultPath: join(config.vaultPath, 'missing'), dayStartHour: 1 })).dayStartHour).toBe(1);
});
