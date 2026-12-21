import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { doctor } from '../src/doctor.js';
import { readItemResolutions, readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import { setItemOptions } from '../src/item-options.js';
import { addMonthsClamped, answerDecisionCheck, decisionCheckDateAllowed, decisionCheckPath, elapsedLabel, readDecisionChecks, readDueDecisionChecks } from '../src/item-decision-checks.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { itemDetail } from '../src/item-detail.js';
import { buildHistory } from '../src/history.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { hash } from '../src/storage.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない\n- 名前が決まっていない\n- 料金が決まっていない';
const choices = [{ label: 'ストアで配る' }, { label: '直接渡す' }];

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items, find = (text: string) => items.find(i => i.text === text)!;
  const today = todayIn(config.timezone);
  return { config, vault, today, open: find('配布方法が決まっていない'), other: find('名前が決まっていない'), third: find('料金が決まっていない'), next: find('説明を書く') };
}

test('月を足すと短い月は月末に丸め、経過は暦の月（届かなければ日数）で示す', () => {
  expect(addMonthsClamped('2026-01-31', 1)).toBe('2026-02-28');
  expect(addMonthsClamped('2028-01-31', 1)).toBe('2028-02-29');
  expect(addMonthsClamped('2026-11-30', 3)).toBe('2027-02-28');
  expect(addMonthsClamped('2026-12-21', 1)).toBe('2027-01-21');
  expect(elapsedLabel('2026-09-21', '2026-12-21')).toBe('3か月');
  expect(elapsedLabel('2026-09-21', '2026-12-20')).toBe('2か月');
  expect(elapsedLabel('2026-01-31', '2026-02-28')).toBe('1か月');
  expect(elapsedLabel('2026-12-01', '2026-12-21')).toBe('20日');
  expect(elapsedLabel('2026-12-21', '2026-12-21')).toBe('0日');
  expect(decisionCheckDateAllowed('2026-12-22', '2026-12-21')).toBe(true);
  expect(decisionCheckDateAllowed('2026-12-21', '2026-12-21')).toBe(false);
  expect(decisionCheckDateAllowed(addDays('2026-12-21', 732), '2026-12-21')).toBe(false);
});

test('選択肢から決めて答え合わせの日を付けると、その日にHOMEと週次レビューに出て、答えると経緯と詳細に残る', async () => {
  const { config, vault, today, open, other } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  const checkOn = addMonthsClamped(today, 3);
  const done = await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す', reason: '早く試せる' }, checkOn, source: 'cli', sourceEventId: 'e1' });
  const written = (await readDecisionChecks(vault)).records;
  expect(written).toEqual([expect.objectContaining({ resolution: done.resolutionId, check_on: checkOn, outcome: null, item_key: open.key })]);
  // NOWには何も足さない。
  expect(await vault.read('10_projects/hub/NOW.md')).not.toContain(checkOn);
  // 同じ受付IDの再送は同じ解決の記録になり、答え合わせの記録も増えない。
  expect(await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す', reason: '早く試せる' }, checkOn, source: 'cli', sourceEventId: 'e1' })).toMatchObject({ resolutionId: done.resolutionId, deduped: true });
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す', reason: '早く試せる' }, checkOn: addDays(checkOn, 1), source: 'cli', sourceEventId: 'e1' })).rejects.toThrow('別の解決報告');
  expect((await readDecisionChecks(vault)).records).toHaveLength(1);

  // 答え合わせの日の前日はまだ出ず、当日から出る。
  const before = new Date(Date.parse(`${addDays(checkOn, -1)}T03:00:00Z`)), on = new Date(Date.parse(`${checkOn}T03:00:00Z`));
  expect((await readDueDecisionChecks(config, vault, before)).due).toEqual([]);
  expect((await buildWeeklyReview(config, vault, before)).decision_checks).toBeUndefined();
  await rebuildDashboard(config, { now: on });
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('## 答え合わせ（1件）');
  expect(home).toContain(`「直接渡す」にした（${today}・3か月前）どうだった？ / ${done.resolutionId}`);
  const list = await buildWeeklyReview(config, vault, on);
  expect(list.decision_checks).toEqual([{ scope: 'hub', item_key: open.key, resolution_id: done.resolutionId, text: '配布方法が決まっていない', chosen: '直接渡す', resolved_on: today, check_on: checkOn, postponed: false }]);
  expect(weeklyReviewDigestLines(list, on, config.timezone).join('\n')).toContain('答え合わせ（解決にしたときに付けた答え合わせの日が来た決めごと 1件');

  // 答える（ひとことはNOWに載せず、経緯と詳細に残す）。
  const answered = await answerDecisionCheck(config, { projectId: 'hub', itemKey: open.key, resolutionId: done.resolutionId, outcome: 'good', note: '審査待ちがなく早く試せた', source: 'cli', sourceEventId: 'a1' });
  expect(answered).toMatchObject({ outcome: 'good', deduped: false });
  expect(await answerDecisionCheck(config, { projectId: 'hub', itemKey: open.key, resolutionId: done.resolutionId, outcome: 'good', note: '審査待ちがなく早く試せた', source: 'cli', sourceEventId: 'a1' })).toMatchObject({ deduped: true });
  await expect(answerDecisionCheck(config, { projectId: 'hub', itemKey: open.key, resolutionId: done.resolutionId, outcome: 'bad', source: 'cli' })).rejects.toThrow('もう答えています');
  expect((await readDueDecisionChecks(config, vault, on)).due).toEqual([]);
  const history = await buildHistory(config, 'hub');
  expect(history).toContain('答え合わせ: 「直接渡す」にした → 0日後: よかった（審査待ちがなく早く試せた）');
  const detail = await itemDetail(config, 'hub', open.key);
  expect(detail.history.filter(h => h.kind === 'decision-check').map(h => h.label)).toEqual([`答え合わせの日を付けた：${checkOn}`, '答え合わせ：よかった「審査待ちがなく早く試せた」']);
  expect((await itemDetail(config, 'hub', open.key, { personal: false })).history.filter(h => h.kind === 'decision-check').at(-1)!.label).toBe('答え合わせ：よかった');

  // 同じプロジェクトで選択肢を並べた別の未解決の詳細に、前に決めたことの答え合わせを添える。
  expect((await itemDetail(config, 'hub', other.key)).past_checks).toEqual([]);
  await setItemOptions(config, { projectId: 'hub', itemKey: other.key, options: [{ label: '短い名前' }, { label: '長い名前' }], source: 'cli' });
  expect((await itemDetail(config, 'hub', other.key)).past_checks).toEqual([{ resolution_id: done.resolutionId, decided: '「直接渡す」にした', outcome: 'good', note: '審査待ちがなく早く試せた', resolved_on: today, answered_on: today }]);
  expect((await itemDetail(config, 'hub', other.key, { personal: false })).past_checks[0]!.note).toBeNull();
});

test('「まだ分からない」は日を延ばし、未解決に戻した項目の答え合わせは出さず、答えも断る', async () => {
  const { config, vault, today, other, third } = await fixture();
  const checkOn = addDays(today, 10);
  const a = await setItemResolution(config, { projectId: 'hub', itemKey: other.key, action: 'resolve', checkOn, source: 'cli' });
  const b = await setItemResolution(config, { projectId: 'hub', itemKey: third.key, action: 'resolve', checkOn, source: 'cli' });
  const on = new Date(Date.parse(`${checkOn}T03:00:00Z`));
  expect((await readDueDecisionChecks(config, vault, on)).due.map(v => v.resolution)).toEqual([a.resolutionId, b.resolutionId].sort());
  // 延ばす日は必須で、ほかの答えには付けない。
  await expect(answerDecisionCheck(config, { projectId: 'hub', itemKey: other.key, resolutionId: a.resolutionId, outcome: 'unsure', source: 'cli' })).rejects.toThrow('次に確かめる日');
  await expect(answerDecisionCheck(config, { projectId: 'hub', itemKey: other.key, resolutionId: a.resolutionId, outcome: 'good', checkOn: addDays(today, 3), source: 'cli' })).rejects.toThrow('次に確かめる日');
  await expect(answerDecisionCheck(config, { projectId: 'hub', itemKey: other.key, resolutionId: a.resolutionId, outcome: 'unsure', checkOn: today, source: 'cli' })).rejects.toThrow('明日から');
  const later = addDays(today, 40);
  await answerDecisionCheck(config, { projectId: 'hub', itemKey: other.key, resolutionId: a.resolutionId, outcome: 'unsure', checkOn: later, note: 'まだ使っていない', source: 'cli' });
  expect((await readDueDecisionChecks(config, vault, on)).due.map(v => v.resolution)).toEqual([b.resolutionId]);
  const again = (await readDueDecisionChecks(config, vault, new Date(Date.parse(`${later}T03:00:00Z`)))).due;
  expect(again.find(v => v.resolution === a.resolutionId)).toMatchObject({ outcome: 'unsure', checkOn: later, text: '名前が決まっていない' });
  expect(await buildHistory(config, 'hub')).toContain(`答え合わせ: 「名前が決まっていない」を解決にした → 0日後: まだ分からない（まだ使っていない）。次は${later}に確かめる`);
  // 未解決に戻すと出さず、日を延ばす答えは断る。「まずかった」は戻した後でも残せる（端末が答えと戻す依頼を続けて送ったとき）。
  await setItemResolution(config, { projectId: 'hub', itemKey: third.key, action: 'reopen', source: 'cli' });
  expect((await readDueDecisionChecks(config, vault, on)).due).toEqual([]);
  await expect(answerDecisionCheck(config, { projectId: 'hub', itemKey: third.key, resolutionId: b.resolutionId, outcome: 'unsure', checkOn: later, source: 'cli' })).rejects.toThrow('未解決に戻した');
  await answerDecisionCheck(config, { projectId: 'hub', itemKey: third.key, resolutionId: b.resolutionId, outcome: 'bad', note: '戻した', source: 'cli' });
  expect(await buildHistory(config, 'hub')).toContain('まずかった（戻した）');
});

test('答え合わせの日は未解決を解決にするときだけ、明日から2年以内', async () => {
  const { config, vault, today, open, next } = await fixture();
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: next.key, action: 'resolve', checkOn: addDays(today, 5), source: 'cli' })).rejects.toThrow('未解決を解決にするときだけ');
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'exclude', reason: 'misread', checkOn: addDays(today, 5), source: 'cli' })).rejects.toThrow('未解決を解決にするときだけ');
  await expect(setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: open.key, action: 'resolve', checkOn: addDays(today, 5), source: 'cli' })).rejects.toThrow('未解決を解決にするときだけ');
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', checkOn: today, source: 'cli' })).rejects.toThrow('明日から');
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', checkOn: addDays(today, 800), source: 'cli' })).rejects.toThrow('明日から');
  // 断ったときは解決の記録も答え合わせの記録も書かない。
  expect(await readItemResolutions(vault)).toEqual([]);
  expect((await readDecisionChecks(vault)).records).toEqual([]);
});

test('受付から答え合わせの日を付けて解決にし、答え、断った理由を残す。壊れた記録はdoctorとHOMEで示す', async () => {
  const { config, vault, today, open, next } = await fixture();
  let serial = 0, last = '';
  const request = async (fields: Record<string, unknown>) => { last = (await packet(config, { request_id: `REQ-${'W'.repeat(28)}${String(++serial).padStart(4, '0')}`, source: 'flutter', ...fields }, '')).path; return ingest(config); };
  const checkOn = addDays(today, 30);
  expect(await request({ operation: 'item-resolution', project_id: 'hub', item_key: next.key, action: 'resolve', check_on: checkOn, confirmed: true })).toMatchObject({ accepted: 0 });
  const refused = (await vault.read(`90_system/intake-errors/${hash(last)}.json`))!;
  expect(refused).toContain('decision-check-refused');
  expect(refused).toContain('"target"');
  expect(await request({ operation: 'item-resolution', project_id: 'hub', item_key: open.key, action: 'reopen', check_on: checkOn, confirmed: true })).toMatchObject({ accepted: 0 });
  expect(await request({ operation: 'item-resolution', project_id: 'hub', item_key: open.key, action: 'resolve', check_on: checkOn, confirmed: true })).toMatchObject({ accepted: 1 });
  const resolutionId = ((await readIntakeReceipts(config)).find(r => r.operation === 'item-resolution')!.result as { resolutionId: string }).resolutionId;
  expect((await readDecisionChecks(vault)).records[0]).toMatchObject({ resolution: resolutionId, check_on: checkOn, source: 'flutter' });
  // 「まだ分からない」に日がない依頼は形で断る。
  expect(await request({ operation: 'item-decision-check', project_id: 'hub', item_key: open.key, resolution_id: resolutionId, outcome: 'unsure', confirmed: true })).toMatchObject({ accepted: 0 });
  expect(await request({ operation: 'item-decision-check', project_id: 'hub', item_key: open.key, resolution_id: resolutionId, outcome: 'bad', note: '結局ストアにした', confirmed: true })).toMatchObject({ accepted: 1 });
  expect((await readIntakeReceipts(config)).find(r => r.operation === 'item-decision-check')!.result).toMatchObject({ resolutionId, outcome: 'bad', deduped: false });
  expect(await request({ operation: 'item-decision-check', project_id: 'hub', item_key: open.key, resolution_id: resolutionId, outcome: 'good', confirmed: true })).toMatchObject({ accepted: 0 });
  expect((await vault.read(`90_system/intake-errors/${hash(last)}.json`))!).toContain('"answered"');

  const broken = decisionCheckPath('DCK-01JABCDEFGHJKMNPQRSTVWXYZ9');
  await vault.write(broken, '{"schema_version":1}\n');
  expect(JSON.stringify(await doctor(config))).toContain(`答え合わせの記録が不正です: ${broken}`);
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain(`[答え合わせの記録が不正です](${broken})`);
});

test('HOME・経緯・週次レビューの行は記号を1回だけ無効にし、別の項目を指す答えは断り、個人メモを出さない詳細には選んだ案を出さない', async () => {
  const { config, vault, today, open, other } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: [{ label: 'a[b](c)|d' }, { label: '直接渡す' }], source: 'cli' });
  const checkOn = addDays(today, 1);
  const done = await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: 'a[b](c)|d' }, checkOn, source: 'cli', sourceEventId: 'e1' });
  const on = new Date(Date.parse(`${checkOn}T12:00:00Z`));
  await rebuildDashboard(config, { now: on });
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('「a\\[b\\](c) d」にした');
  expect(home).not.toContain('\\\\');
  const review = weeklyReviewDigestLines(await buildWeeklyReview(config, vault, on), on, config.timezone).join('\n');
  expect(review).toContain('「a\\[b\\](c) d」にした');
  await expect(answerDecisionCheck(config, { projectId: 'hub', itemKey: other.key, resolutionId: done.resolutionId, outcome: 'good', source: 'cli' })).rejects.toThrow();
  await answerDecisionCheck(config, { projectId: 'hub', itemKey: open.key, resolutionId: done.resolutionId, outcome: 'good', note: '早かった', source: 'cli', now: on });
  const history = await buildHistory(config, 'hub');
  expect(history).toContain('答え合わせ: 「a\\[b\\](c) d」にした');
  // 選択肢を並べたほかの未解決の詳細には、同じプロジェクトの答え合わせが出る。個人メモを出さないときは選んだ案とひとことを出さない。
  await setItemOptions(config, { projectId: 'hub', itemKey: other.key, options: choices, source: 'cli' });
  expect((await itemDetail(config, 'hub', other.key)).past_checks).toEqual([expect.objectContaining({ decided: '「a[b](c)|d」にした', note: '早かった' })]);
  expect((await itemDetail(config, 'hub', other.key, { personal: false })).past_checks).toEqual([expect.objectContaining({ decided: '「配布方法が決まっていない」を解決にした', note: null })]);
});
