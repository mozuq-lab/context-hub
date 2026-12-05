import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { readNowItems, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { completeOccurrence, setItemSchedule } from '../src/item-schedules.js';
import { keepItemRounds, readItemRoundKeeps, roundsLabel, roundsLagging } from '../src/item-rounds.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { itemDetail } from '../src/item-detail.js';
import { doctor } from '../src/doctor.js';
import { rebuildDashboard } from '../src/dashboard.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] バックアップを確かめる\n- [確認済み] 請求書を出す';

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const key = (await readNowItems(vault, 'hub'))!.items.find(i => i.text === 'バックアップを確かめる')!.key;
  const item = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.key === key)!;
  // 期日より前の今日で片付けると、次の回は1週ずつ進む。
  const round = async (action: 'done' | 'skip') => completeOccurrence(config, { projectId: 'hub', itemKey: key, action, due: (await item()).schedule!.due!, source: 'cli', now: new Date('2026-10-31T00:00:00Z') });
  return { config, vault, key, item, round };
}

test('続いていないかは、見送りの続きと完了の割合で決める', () => {
  expect(roundsLagging(['done', 'skip', 'skip'])).toBe(false);
  expect(roundsLagging(['done', 'skip', 'skip', 'skip'])).toBe(true);
  expect(roundsLagging(['skip', 'skip', 'done'])).toBe(false);
  // 回が少ないうちは割合で判断しない。
  expect(roundsLagging(['skip', 'done', 'skip'])).toBe(false);
  expect(roundsLagging(['skip', 'done', 'skip', 'skip', 'done'])).toBe(true);
  expect(roundsLagging(['done', 'skip', 'done', 'skip'])).toBe(false);
  expect(roundsLabel({ recent: ['done', 'skip', 'skip', 'skip'], skip_streak: 3, delay_days: 2, lagging: true })).toBe('直近4回で完了1回・見送り3回続く・遅れ2日ほど');
});

test('定例の回の記録から続き具合を項目一覧に載せ、続いていない定例を週次レビューの期日の段に出す', async () => {
  const { config, vault, key, item, round } = await fixture();
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-02', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  // 回の記録がないうちは載せない。
  expect((await item()).rounds).toBeUndefined();
  await round('done');
  await round('skip');
  await round('skip');
  let rounds = (await item()).rounds!;
  expect(rounds).toMatchObject({ recent: ['done', 'skip', 'skip'], skip_streak: 2, lagging: false });
  expect(rounds.delay_days).toEqual(expect.any(Number));
  // ほかの定例でない項目には付けない。
  expect((await readNowItems(vault, 'hub'))!.items.filter(i => i.rounds)).toHaveLength(1);
  await round('skip');
  rounds = (await item()).rounds!;
  expect(rounds).toMatchObject({ recent: ['done', 'skip', 'skip', 'skip'], skip_streak: 3, lagging: true });

  const now = new Date('2026-11-01T00:00:00Z');
  const list = await buildWeeklyReview(config, vault, now);
  expect(list.lagging_repeats).toEqual([expect.objectContaining({ scope: 'hub', item_key: key, due: '2026-11-30', recent: ['done', 'skip', 'skip', 'skip'], skip_streak: 3 })]);
  expect(list.lagging_repeats_total).toBe(1);
  expect(weeklyReviewDigestLines(list, now, config.timezone).join('\n')).toContain('続いていない定例（3回続けて見送ったか、直近の回の完了が半分に満たない 1件。間隔を変える・繰り返しを外す・そのまま）');

  // 「そのまま」にすると、その後の回だけで判断し直す（並びの表示は変えない）。
  const kept = await keepItemRounds(config, { projectId: 'hub', itemKey: key, source: 'flutter', sourceEventId: 'REQ-keep' });
  expect(kept.deduped).toBe(false);
  expect(await keepItemRounds(config, { projectId: 'hub', itemKey: key, source: 'flutter', sourceEventId: 'REQ-keep' })).toMatchObject({ keepId: kept.keepId, deduped: true });
  rounds = (await item()).rounds!;
  expect(rounds).toMatchObject({ recent: ['done', 'skip', 'skip', 'skip'], skip_streak: 3, lagging: false, kept_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  expect((await buildWeeklyReview(config, vault, now)).lagging_repeats).toBeUndefined();
  expect((await itemDetail(config, 'hub', key)).history.map(h => h.label)).toContain('続いていない定例を、そのままにした');
  await round('skip');
  await round('skip');
  expect((await item()).rounds).toMatchObject({ skip_streak: 5, lagging: false });
  await round('skip');
  expect((await item()).rounds).toMatchObject({ skip_streak: 6, lagging: true });

  // 繰り返しを変えた後は、変えた後の回だけを数える。
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-12-20', reviewAfter: null, repeat: { unit: 'week', every: 2 }, source: 'cli' });
  expect((await item()).rounds).toBeUndefined();
  await round('done');
  expect((await item()).rounds).toMatchObject({ recent: ['done'], skip_streak: 0, lagging: false });
  expect((await doctor(config)).issues.filter(i => i.includes('そのまま'))).toEqual([]);
}, 60_000);

test('「そのまま」は片付けていない定例にだけ付けられ、壊れた記録はdoctorで示す', async () => {
  const { config, vault, key } = await fixture();
  // 繰り返しを外した後に届いた依頼は、理由付きで断る（受付が再試行し続けない）。
  await expect(keepItemRounds(config, { projectId: 'hub', itemKey: key, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'not-repeating' } });
  await expect(keepItemRounds(config, { projectId: 'hub', itemKey: 'f'.repeat(64), source: 'cli' })).rejects.toMatchObject({ reason: { code: 'item-missing' } });
  await vault.write('90_system/item-round-keeps/RKP-01JABCDEFGHJKMNPQRSTVWXYZ0.json', '{');
  expect((await doctor(config)).issues).toContain('定例の「そのまま」の記録が不正です: 90_system/item-round-keeps/RKP-01JABCDEFGHJKMNPQRSTVWXYZ0.json');
});

test('プロジェクト未定の行動の定例にも続き具合を付ける', async () => {
  const { config, vault } = await workflowSetup(roots);
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: 'ゴミを出す' });
  await rebuildDashboard(config);
  const key = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.key;
  await setItemSchedule(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, due: '2026-11-02', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  for (let i = 0; i < 3; i++) {
    const due = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.schedule!.due!;
    await completeOccurrence(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, action: 'skip', due, source: 'cli', now: new Date('2026-10-31T00:00:00Z') });
  }
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.rounds).toMatchObject({ recent: ['skip', 'skip', 'skip'], skip_streak: 3, lagging: true, delay_days: null });
  expect((await buildWeeklyReview(config, vault, new Date('2026-11-01T00:00:00Z'))).lagging_repeats?.map(r => r.scope)).toEqual([UNASSIGNED_SCOPE]);
  await keepItemRounds(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, source: 'cli' });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.rounds?.lagging).toBe(false);
  // 別の端末からの同じ日の2度目の「そのまま」は、一覧の内容を変えない。それでも項目一覧の作成時刻を記録より後へ進める
  // （アプリは、記録より後に項目一覧が作られたことで反映を確かめるため。進めないと、依頼が反映待ちのまま残る）。
  const before = (await readNowItems(vault, UNASSIGNED_SCOPE))!;
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = await keepItemRounds(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, source: 'flutter', sourceEventId: 'REQ-second' });
  const after = (await readNowItems(vault, UNASSIGNED_SCOPE))!, record = (await readItemRoundKeeps(vault)).records.find(k => k.id === second.keepId)!;
  expect(after.items).toEqual(before.items);
  expect(Date.parse(after.generated_at)).toBeGreaterThanOrEqual(Date.parse(record.created_at));
  // 同じ受付IDの再送は、作成時刻をもう進めない。
  await keepItemRounds(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, source: 'flutter', sourceEventId: 'REQ-second' });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.generated_at).toBe(after.generated_at);
}, 60_000);

test('間に別の繰り返しの回があれば、それより前の回は数えない', async () => {
  const { config, key, item, round } = await fixture();
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-02', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await round('skip');
  await round('skip');
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-20', reviewAfter: null, repeat: { unit: 'week', every: 2 }, source: 'cli' });
  await round('done');
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-12-20', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  expect((await item()).rounds).toBeUndefined();
  await round('skip');
  expect((await item()).rounds).toMatchObject({ recent: ['skip'], skip_streak: 1 });
}, 60_000);

test('AIの行をプロジェクト未定の行動にしても、元の行の回の記録を同じ定例の回として数える', async () => {
  const { config, vault, key, round } = await fixture();
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: '2026-11-02', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await round('done');
  await round('skip');
  const work = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === key)!.input_id;
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-03T00:00:00Z', text: 'バックアップを確かめる', meta: { action_from_input: work, action_from_text: 'バックアップを確かめる', action_from_key: key } });
  await rebuildDashboard(config);
  const action = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.action)!;
  expect(action.schedule?.repeat).toEqual({ unit: 'week', every: 1 });
  expect(action.rounds).toMatchObject({ recent: ['done', 'skip'], skip_streak: 1 });
}, 60_000);
