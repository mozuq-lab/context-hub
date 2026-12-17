import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeFeatures } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildHistory } from '../src/history.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { runCycle } from '../src/cycle.js';
import { parseMarkdown } from '../src/storage.js';
import { projectActivity, rebuildNow } from '../src/views.js';
import { UNASSIGNED_SCOPE, readNowItems } from '../src/item-resolutions.js';
import { advanceDue, awaitingRound, completeOccurrence, listedRepeat, nextOccurrenceDue, readItemOccurrences, readItemSchedules, repeatLabel, repeatOfListed, repeatRuleSchema, scheduleLabel, scheduleRepeatSchema, setItemSchedule, weekdayOf, type RepeatRule } from '../src/item-schedules.js';
import { parseRepeat } from '../src/commands/item-marks.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] バックアップを確かめる\n- [確認済み] 請求書を出す\n## 未解決\n- 配布方法が決まっていない';
const DAY = 86_400_000;

async function fixture(occurredAt = '2026-10-30T00:00:00Z') {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt, receivedAt: occurredAt, text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, items };
}
type Vault = Awaited<ReturnType<typeof fixture>>['vault'];
const item = async (vault: Vault, key: string, scope = 'hub') => (await readNowItems(vault, scope))!.items.find(i => i.key === key)!;
const home = async (vault: Vault) => (await vault.read('HOME.md'))!;
const weekdays: RepeatRule = { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] }, mwf: RepeatRule = { unit: 'week', every: 1, weekdays: [1, 3, 5] };

test('曜日の指定は、期日より後の指定した曜日の最初の日へ進め、平日・土日・曜日の並びで示す', () => {
  // 2026-11-16は月曜日。
  expect(['2026-11-16', '2026-11-20', '2026-11-21', '2026-11-22'].map(weekdayOf)).toEqual([1, 5, 6, 7]);
  expect(advanceDue('2026-11-19', weekdays)).toBe('2026-11-20');
  expect(advanceDue('2026-11-20', weekdays)).toBe('2026-11-23');
  // 最初の回の期日が指定した曜日でなくても、次の回からは指定した曜日になる。
  expect(advanceDue('2026-11-21', weekdays)).toBe('2026-11-23');
  expect(advanceDue('2026-11-16', mwf)).toBe('2026-11-18');
  expect(advanceDue('2026-11-20', mwf)).toBe('2026-11-23');
  // 曜日が1つなら毎週と同じ間隔。年をまたいでも曜日で進む。
  expect(advanceDue('2026-11-16', { unit: 'week', every: 1, weekdays: [1] })).toBe('2026-11-23');
  expect(advanceDue('2026-12-31', { unit: 'week', every: 1, weekdays: [6, 7] })).toBe('2027-01-02');
  // 遅れて片付けても過ぎた回をためず、今日より後の最初の指定した曜日へ進む。
  expect(nextOccurrenceDue('2026-11-16', mwf, '2026-11-21')).toBe('2026-11-23');
  expect(nextOccurrenceDue('2026-11-20', weekdays, '2026-11-20')).toBe('2026-11-23');

  expect(repeatLabel(weekdays)).toBe('平日');
  expect(repeatLabel({ unit: 'week', every: 1, weekdays: [6, 7] })).toBe('土日');
  expect(repeatLabel(mwf)).toBe('毎週 月・水・金');
  expect(repeatLabel({ unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5, 6, 7] })).toBe('毎日');
  expect(scheduleLabel({ due: '2026-11-23', review_after: null, repeat: mwf })).toBe('期日 2026-11-23（毎週 月・水・金）');

  // 曜日は毎週にだけ付けられ、小さい順で重ならないものだけを受け付ける（同じ指定が1つの形に決まる）。
  expect(repeatRuleSchema.safeParse(mwf).success).toBe(true);
  for (const bad of [{ ...mwf, weekdays: [3, 1] }, { ...mwf, weekdays: [1, 1] }, { ...mwf, weekdays: [] }, { ...mwf, weekdays: [0] }, { ...mwf, weekdays: [8] }, { unit: 'day', every: 1, weekdays: [1] }, { unit: 'week', every: 2, weekdays: [1] }, { unit: 'month', every: 1, weekdays: [1] }]) expect(repeatRuleSchema.safeParse(bad).success).toBe(false);
  expect(scheduleRepeatSchema.safeParse(mwf).success).toBe(true);
  expect(scheduleRepeatSchema.safeParse({ unit: 'month', every: 1, day: 3, weekdays: [1] }).success).toBe(false);

  // 項目一覧では曜日をrepeatの外に置き、読むときに戻す。
  expect(listedRepeat(mwf)).toEqual({ repeat: { unit: 'week', every: 1 }, weekdays: [1, 3, 5] });
  expect(listedRepeat({ unit: 'month', every: 1, day: 31 })).toEqual({ repeat: { unit: 'month', every: 1, day: 31 } });
  expect(listedRepeat(null)).toEqual({});
  expect(repeatOfListed({ repeat: { unit: 'week', every: 1 }, weekdays: [1, 3, 5] })).toEqual(mwf);
  expect(repeatOfListed({})).toBeNull();

  // 次の回を待っている定例は、繰り返しがあって期日が今日より後のもの。
  expect(awaitingRound({ due: '2026-11-23', repeat: { unit: 'week', every: 1 } }, '2026-11-21')).toBe(true);
  expect(awaitingRound({ due: '2026-11-21', repeat: { unit: 'week', every: 1 } }, '2026-11-21')).toBe(false);
  expect(awaitingRound({ due: '2026-11-23', repeat: null }, '2026-11-21')).toBe(false);
  expect(awaitingRound(undefined, '2026-11-21')).toBe(false);

  // CLIの指定。平日はweekdays、曜日はコンマ区切り（順は問わない）。
  expect(parseRepeat('weekdays')).toEqual(weekdays);
  // Objectの既定の名前（constructorなど）を繰り返しの名前として読まない。
  expect(() => parseRepeat('constructor')).toThrow('繰り返しは');
  expect(parseRepeat('fri,mon,wed')).toEqual(mwf);
  expect(parseRepeat(' Mon, Wed ,FRI')).toEqual(mwf);
  expect(parseRepeat('Weekdays')).toEqual(weekdays);
  expect(parseRepeat('2w')).toEqual({ unit: 'week', every: 2 });
  expect(() => parseRepeat('mon,mon')).toThrow('曜日が重なっています');
  expect(() => parseRepeat('mon,holiday')).toThrow('曜日（weekdays・mon,wed,fri）');
});

test('曜日を指定した定例は、今回を完了すると次の指定した曜日へ進み、項目一覧ではrepeatを毎週のまま曜日を別の欄に載せる', async () => {
  const { config, vault, items } = await fixture();
  const backup = items.find(i => i.text === 'バックアップを確かめる')!, bill = items.find(i => i.text === '請求書を出す')!;
  expect(intakeFeatures(config).item_schedule_fields).toEqual(['repeat', 'weekdays', 'firmness']);
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-11-16', reviewAfter: null, repeat: mwf, source: 'cli' });
  // 記録にはrepeatの中に曜日を残す。
  expect((await readItemSchedules(vault)).records.at(-1)!.repeat).toEqual(mwf);
  // 曜日を知らない版のアプリが一覧ごと読めなくならないよう、一覧のrepeatは毎週のままにする。
  expect((await item(vault, backup.key)).schedule).toMatchObject({ due: '2026-11-16', repeat: { unit: 'week', every: 1 }, weekdays: [1, 3, 5] });
  expect(Object.keys((await item(vault, backup.key)).schedule!.repeat!)).toEqual(['unit', 'every']);
  expect(await vault.read('10_projects/hub/NOW.md')).toContain('期日 2026-11-16（毎週 月・水・金）');

  // 同じ曜日の付け直しは「同じ日付」、曜日だけを変えるのは変更として受け付ける。
  await expect(setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-11-16', reviewAfter: null, repeat: mwf, source: 'cli' })).rejects.toThrow('同じ日付');
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-11-16', reviewAfter: null, repeat: weekdays, source: 'cli' });
  expect((await item(vault, backup.key)).schedule?.weekdays).toEqual([1, 2, 3, 4, 5]);
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-11-16', reviewAfter: null, repeat: mwf, source: 'cli' });

  // 月曜の回を水曜（今日）に完了すると、過ぎた水曜の回をためずに金曜へ進む。金曜の回を見送ると月曜へ。
  const done = await completeOccurrence(config, { projectId: 'hub', itemKey: backup.key, action: 'done', due: '2026-11-16', source: 'cli', now: new Date('2026-11-18T03:00:00Z') });
  expect(done.nextDue).toBe('2026-11-20');
  expect((await item(vault, backup.key)).schedule).toMatchObject({ due: '2026-11-20', repeat: { unit: 'week', every: 1 }, weekdays: [1, 3, 5] });
  expect((await completeOccurrence(config, { projectId: 'hub', itemKey: backup.key, action: 'skip', due: '2026-11-20', source: 'cli', now: new Date('2026-11-18T03:00:00Z') })).nextDue).toBe('2026-11-23');
  expect((await readItemOccurrences(vault)).records.at(-1)!.repeat).toEqual(mwf);
  expect(await buildHistory(config, 'hub')).toContain('定例（毎週 月・水・金）の2026-11-16の回を完了: バックアップを確かめる（次は 2026-11-20');

  // 期日だけを送る依頼（繰り返しを知らない版のアプリ）では、曜日も保つ。
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-12-01', reviewAfter: null, source: 'flutter' });
  expect((await item(vault, backup.key)).schedule).toMatchObject({ due: '2026-12-01', weekdays: [1, 3, 5] });
  // 曜日を知らない版のアプリは、一覧のrepeat（毎週）をそのまま送り返す。見直す日だけを変えても、曜日の指定は外さない。
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-12-01', reviewAfter: '2026-11-25', repeat: { unit: 'week', every: 1 }, source: 'flutter' });
  expect((await item(vault, backup.key)).schedule).toMatchObject({ due: '2026-12-01', review_after: '2026-11-25', repeat: { unit: 'week', every: 1 }, weekdays: [1, 3, 5] });
  // 曜日を外して毎週にするときは、weekdays: nullを送る。
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-12-01', reviewAfter: '2026-11-25', repeat: { unit: 'week', every: 1, weekdays: null }, source: 'cli' });
  expect((await item(vault, backup.key)).schedule).toEqual(expect.not.objectContaining({ weekdays: expect.anything() }));
  expect((await item(vault, backup.key)).schedule).toMatchObject({ repeat: { unit: 'week', every: 1 } });

  // 受付ファイルの依頼と、行動の追加に添える繰り返しでも、曜日を受け付ける。
  const fields = { operation: 'item-schedule', source: 'flutter', project_id: 'hub', item_key: bill.key, due: '2026-11-30', review_after: null, confirmed: true };
  await packet(config, { ...fields, repeat: { unit: 'week', every: 2, weekdays: [1] } }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, repeat: { unit: 'week', every: 1, weekdays: [5, 1] } }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, repeat: weekdays }, ''); expect((await ingest(config)).accepted).toBe(1);
  expect((await item(vault, bill.key)).schedule).toMatchObject({ due: '2026-11-30', repeat: { unit: 'week', every: 1 }, weekdays: [1, 2, 3, 4, 5] });
  expect(await vault.read('10_projects/hub/NOW.md')).toContain('期日 2026-11-30（平日）');
  // 受付ファイルでも、曜日の欄のない毎週は今の曜日を保ち（今と同じ日付なので、記録を増やさずに受け付ける）、weekdays: nullで外す。
  const records = (await readItemSchedules(vault)).records.length;
  await packet(config, { ...fields, repeat: { unit: 'week', every: 1 } }, ''); expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readItemSchedules(vault)).records).toHaveLength(records);
  expect((await item(vault, bill.key)).schedule).toMatchObject({ weekdays: [1, 2, 3, 4, 5] });
  await packet(config, { ...fields, repeat: { unit: 'week', every: 1, weekdays: null } }, ''); expect((await ingest(config)).accepted).toBe(1);
  expect((await item(vault, bill.key)).schedule).toEqual(expect.not.objectContaining({ weekdays: expect.anything() }));
  await packet(config, { kind: 'action', due: '2026-11-21', repeat: { unit: 'week', every: 1, weekdays: [6, 7] } }, '洗濯をする'); expect((await ingest(config)).accepted).toBe(1);
  const laundry = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '洗濯をする')!;
  expect(laundry.schedule).toMatchObject({ due: '2026-11-21', repeat: { unit: 'week', every: 1 }, weekdays: [6, 7] });
});

test('次の回を待っている定例は、HOMEと週次レビューの期日の欄に出さず件数にまとめ、期日が来た回だけを前に出す', async () => {
  const { config, vault, items } = await fixture();
  const backup = items.find(i => i.text === 'バックアップを確かめる')!, bill = items.find(i => i.text === '請求書を出す')!, open = items.find(i => i.section === 'open')!;
  // 2026-11-21は土曜日。毎週の定例（次の回は月曜）と、単発の期日（3日後）を付ける。
  const clock = new Date('2026-11-21T03:00:00Z');
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: '2026-11-23', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: bill.key, due: '2026-12-20', reviewAfter: null, repeat: { unit: 'month', every: 1 }, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: open.key, due: '2026-11-24', reviewAfter: null, source: 'cli' });
  // プロジェクト未定の行動: 今日が回の定例（土日）と、次の回を待つ定例（平日）。
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-20T00:00:00Z', text: '洗濯をする', due: '2026-11-21', repeat: { unit: 'week', every: 1, weekdays: [6, 7] } });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-20T00:00:00Z', text: '日報を書く', due: '2026-11-23', repeat: weekdays });
  await rebuildDashboard(config, { now: clock });
  const text = await home(vault);
  // 期日が来た回と、単発の期日は、これまでどおり期日の欄に出る。
  expect(text).toContain('### 今日（1件）\n- 期日 2026-11-21（土日） — プロジェクト未定 次の一手: 本人が追加: 洗濯をする');
  expect(text).toContain('### 7日以内（1件）\n- 期日 2026-11-24 — [集約ツール](10_projects/hub/NOW.md) 未解決: 配布方法が決まっていない');
  // 次の回を待っている間隔の短い定例（毎週・平日）は、期日の欄にもプロジェクトごとの一覧にも出さず、件数と最も近い回だけを示す。
  expect(text).not.toContain('- 期日 2026-11-23');
  expect(text).not.toContain('  - バックアップを確かめる');
  expect(text).toContain('定例（次の回を待っているもの）: 2件（最も近い回は2026-11-23。期日が来た回だけを上の欄に出します。');
  // 間隔の長い定例（毎月）は、ふつうの期日と同じく、先の期日はプロジェクトごとの一覧に載せる。
  expect(text).toContain('  - 請求書を出す（期日 2026-12-20（毎月））');
  // NOWとプロジェクト未定の一覧には、定例も期日と一緒に残る。
  expect(await vault.read('10_projects/hub/NOW.md')).toMatch(/- バックアップを確かめる .+ — 期日 2026-11-23（毎週）/);
  expect(text).toContain('日報を書く（期日 2026-11-23（平日））');

  const weekly = await buildWeeklyReview(config, vault, clock);
  expect(weekly.dated.map(d => [d.bucket, d.text])).toEqual([['today', '洗濯をする'], ['week', '配布方法が決まっていない']]);
  expect(weekly.dated_counts).toEqual({ overdue: 0, today: 1, week: 1 });

  // 今日の回を完了すると次の回（日曜）を待つ定例になり、月曜になると毎週の定例の回が「今日」に出る。
  await completeOccurrence(config, { projectId: UNASSIGNED_SCOPE, itemKey: (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '洗濯をする')!.key, action: 'done', due: '2026-11-21', source: 'cli', now: clock });
  await rebuildDashboard(config, { now: clock });
  expect(await home(vault)).not.toContain('### 今日');
  expect(await home(vault)).toContain('定例（次の回を待っているもの）: 3件（最も近い回は2026-11-22。');
  await rebuildDashboard(config, { now: new Date('2026-11-23T03:00:00Z') });
  const monday = await home(vault);
  expect(monday).toContain('### 期限切れ（1件）\n- 期日 2026-11-22（土日） — プロジェクト未定');
  expect(monday).toContain('### 今日（2件）');
  expect(monday).toContain('- 期日 2026-11-23（毎週） — [集約ツール](10_projects/hub/NOW.md) 次の一手: バックアップを確かめる');
  expect(monday).not.toContain('定例（次の回を待っているもの）');
  // 毎月の定例は、7日前から「7日以内」に出る。
  await rebuildDashboard(config, { now: new Date('2026-12-15T03:00:00Z') });
  expect(await home(vault)).toContain('- 期日 2026-12-20（毎月） — [集約ツール](10_projects/hub/NOW.md) 次の一手: 請求書を出す');
  expect((await buildWeeklyReview(config, vault, new Date('2026-12-15T03:00:00Z'))).dated.map(d => d.text)).toContain('請求書を出す');
});

test('定例の回を完了しているプロジェクトは、新しいメモがなくても停滞としない（見送りと、古い完了は数えない）', async () => {
  // 回の記録の日時は実際の時計で付くので、今の時刻を基準にする。最終根拠は30日前。
  const clock = new Date(), evidence = new Date(clock.getTime() - 30 * DAY).toISOString();
  const { config, vault, items } = await fixture(evidence);
  const backup = items.find(i => i.text === 'バックアップを確かめる')!;
  const meta = async () => parseMarkdown((await vault.read('10_projects/hub/NOW.md'))!).meta;
  const stale = async () => (await buildWeeklyReview(config, vault, clock)).projects.find(p => p.project_id === 'hub')!.stale;
  await rebuildDashboard(config, { now: clock });
  expect(await home(vault)).toContain('## 停滞しているプロジェクト（1件）\n最終根拠から14日を超えて新しい入力がなく、その間に定例の完了もない進行中のプロジェクトです。');
  expect(await stale()).toBe(true);
  // 定例を使っていないプロジェクトのNOWには、欄を足さない。
  expect(await meta()).not.toHaveProperty('last_occurrence_at');

  // 見送りは、こなしたことにしない。
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(clock);
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: today, reviewAfter: null, repeat: { unit: 'day', every: 1 }, source: 'cli' });
  const skipped = await completeOccurrence(config, { projectId: 'hub', itemKey: backup.key, action: 'skip', due: today, source: 'cli', now: clock });
  await rebuildDashboard(config, { now: clock });
  expect(await meta()).not.toHaveProperty('last_occurrence_at');
  expect(await stale()).toBe(true);

  // 完了すると、NOWに完了した日時が載り、停滞から外れる。最終根拠は入力の日時のまま。
  await completeOccurrence(config, { projectId: 'hub', itemKey: backup.key, action: 'done', due: skipped.nextDue, source: 'cli', now: clock });
  const occurrence = (await readItemOccurrences(vault)).records.at(-1)!;
  expect((await meta()).last_occurrence_at).toBe(occurrence.created_at);
  expect((await meta()).last_evidence_at).toBe(evidence);
  expect(await projectActivity(vault, 'hub')).toEqual({ evidence, occurrence: occurrence.created_at, latest: occurrence.created_at });
  await rebuildDashboard(config, { now: clock });
  const text = await home(vault);
  expect(text).not.toContain('## 停滞しているプロジェクト');
  expect(text).toMatch(/- \[集約ツール\]\(10_projects\/hub\/NOW\.md\) — hub \/ 進行中 \/ 最終根拠: .+（30日前） \/ 定例の完了: .+（0日前）/);
  expect(await stale()).toBe(false);
  expect((await buildWeeklyReview(config, vault, clock)).projects.find(p => p.project_id === 'hub')!.last_evidence).toBe(evidence);

  // 完了が14日より前になれば、また停滞として示す。
  const old = new Date(clock.getTime() - 20 * DAY).toISOString();
  await vault.write(`90_system/item-occurrences/${occurrence.id}.json`, JSON.stringify({ ...occurrence, created_at: old }, null, 2) + '\n');
  await rebuildNow(config, 'hub');
  expect((await meta()).last_occurrence_at).toBe(old);
  await rebuildDashboard(config, { now: clock });
  expect(await home(vault)).toContain('## 停滞しているプロジェクト（1件）');
  expect(await stale()).toBe(true);
  // 週次レビューの要約は、日数を新しいほう（定例の完了）から数える。
  expect(weeklyReviewDigestLines(await buildWeeklyReview(config, vault, clock), clock, config.timezone).join('\n')).toContain('[集約ツール](10_projects/hub/project.md)（定例の完了から20日）');
});

test('更新前の版のNOWにもcycleで定例の完了日時を足し、ふりかえりは定例をこなしたプロジェクトを動きのあったものとして示す', async () => {
  // 最終根拠はふりかえりの期間（60日）より前。回の記録の日時は実際の時計で付く。
  const clock = new Date(), evidence = new Date(clock.getTime() - 90 * DAY).toISOString();
  const { config, vault, items } = await fixture(evidence);
  const backup = items.find(i => i.text === 'バックアップを確かめる')!, path = '10_projects/hub/NOW.md';
  const meta = async () => parseMarkdown((await vault.read(path))!).meta;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(clock);
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup.key, due: today, reviewAfter: null, repeat: { unit: 'day', every: 1 }, source: 'cli' });
  await completeOccurrence(config, { projectId: 'hub', itemKey: backup.key, action: 'done', due: today, source: 'cli', now: clock });
  const occurrence = (await readItemOccurrences(vault)).records.at(-1)!;
  // この欄を書く前の版のNOWを再現する（自動領域はそのままなので、手で変えたNOWとしては扱わない）。
  await vault.write(path, (await vault.read(path))!.replace(/^last_occurrence_at: .*\n/m, ''));
  expect(await meta()).not.toHaveProperty('last_occurrence_at');
  await runCycle(config, new MockLlm());
  expect((await meta()).last_occurrence_at).toBe(occurrence.created_at);
  expect(await home(vault)).not.toContain('## 停滞しているプロジェクト');
  const review = (await vault.read('REVIEW.md'))!;
  expect(review).not.toContain('## 動きのなかった進行中のプロジェクト');
  expect(review).toContain('- 期間内に完了した定例の回: 1件（バックアップを確かめる）');
  // 合っているNOWは作り直さない。
  const before = await vault.read(path);
  await runCycle(config, new MockLlm());
  expect(await vault.read(path)).toBe(before);
});
