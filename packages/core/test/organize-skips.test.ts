import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { addProject } from '../src/projects.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { referenceEntries, unreadInputs } from '../src/references.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeErrorMessage, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { hash } from '../src/storage.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { context, pending } from '../src/retrieve.js';
import { buildDigest } from '../src/digest.js';
import { autoRetryDue, requestOrganizeRetry } from '../src/organize-retries.js';
import { organizeSkipState, readOrganizeSkips, setOrganizeSkip } from '../src/organize-skips.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const broken = () => ({ complete: vi.fn(async () => ({ text: '{不正JSON' })) });
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);

async function setup(text = 'いつか試す') {
  const { config, vault } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'cli', text, occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z' });
  const receipt = async (id = saved.inputId) => { const raw = await vault.read(`90_system/receipts/${id}.json`); return raw ? JSON.parse(raw) : undefined; };
  const home = async () => { await rebuildDashboard(config); return (await vault.read('HOME.md'))!; };
  const skip = (action: 'skip' | 'unskip' = 'skip', inputId = saved.inputId) => setOrganizeSkip(config, { inputId, action, source: 'cli' });
  return { config, vault, saved, receipt, home, skip };
}

test('1回失敗したメモは、3時間たってから自動で1回だけやり直す', async () => {
  const { config, saved, receipt, home } = await setup();
  const llm = broken();
  expect((await organize(config, llm)).failed).toBe(1);
  expect((await organize(config, llm, { now: later(2) })).inputIds).toEqual([]);
  expect(await home()).toContain('整理失敗（3時間ほどたったら、自動で1回やり直します）');
  expect((await organize(config, llm, { now: later(4) })).inputIds).toEqual([saved.inputId]);
  expect((await receipt()).attempts).toBe(2);
  // 2回目も失敗したら、もう自動では試さない。
  expect((await organize(config, llm, { now: later(100) })).inputIds).toEqual([]);
  expect(await home()).toMatch(new RegExp(`${saved.inputId}\\.md\\): 整理失敗\\n`));
});

test('自動のやり直しで読み取れれば整理済みになる。大きさの上限を超えたメモと、上限の回数が1の設定では試さない', async () => {
  const { config, receipt } = await setup();
  await organize(config, broken());
  expect((await organize(config, new MockLlm(), { now: later(4) })).processed).toBe(1);
  expect(await receipt()).toMatchObject({ status: 'organized', attempts: 2 });
  const failed = { status: 'failed', attempts: 1, organized_at: '2026-11-20T00:00:00Z', error: 'timeout' } as const, now = new Date('2026-11-21T00:00:00Z');
  expect(autoRetryDue(failed, 3, now)).toBe(true);
  expect(autoRetryDue(failed, 1, now)).toBe(false);
  expect(autoRetryDue({ ...failed, error: 'prompt-too-large' }, 3, now)).toBe(false);
  expect(intakeFeatures(config).organize_auto_retry).toEqual({ enabled: true, after_hours: 3 });
});

test('「読まなくてよい」としたメモは、失敗でも整理待ちでもモデルへ送らず、待ち・失敗に数えない', async () => {
  const { config, saved, home, skip } = await setup();
  const llm = broken();
  await organize(config, llm);
  expect(await skip()).toMatchObject({ inputId: saved.inputId, action: 'skip', deduped: false });
  expect((await skip()).deduped).toBe(true);
  const waiting = await capture(config, { source: 'cli', text: 'まだ読んでいない控え', occurredAt: '2026-11-21T00:00:00Z', receivedAt: '2026-11-21T00:00:00Z' });
  await skip('skip', waiting.inputId);
  llm.complete.mockClear();
  expect((await organize(config, llm, { retryFailed: true, now: later(4) })).inputIds).toEqual([]);
  expect((await organize(config, llm, { id: waiting.inputId })).inputIds).toEqual([]);
  expect(llm.complete).not.toHaveBeenCalled();
  const page = await home();
  expect(page).toContain(`[${saved.inputId}](${saved.path}): 読まないメモ（本人が「読まなくてよい」としました）`);
  expect(page).toContain('整理待ち 0件・整理失敗 0件');
  expect(await pending(config)).toContain('見つかりません');
  // 資料棚でも、読み取り待ち・失敗と示さない。
  const marks = new Map([saved, waiting].map(x => [x.inputId, { action: 'add' }])) as never;
  expect(referenceEntries(config, await readEffectiveInputs(config), marks, await unreadInputs(config)).map(e => [e.unorganized, e.failed])).toEqual([[false, false], [false, false]]);
  expect(await buildDigest(config, { now: new Date('2026-11-22T00:00:00Z') })).toMatch(/整理待ち 0 \/ 整理失敗 0 \/ 読まないメモ 2/);
  expect((await doctor(config)).issues.filter(i => i.includes('読まなくてよい'))).toEqual([]);
});

test('印を外すと、失敗していたメモも次の整理で1回だけ読み取る。やり直しを頼んでも印は外れる', async () => {
  const { config, saved, receipt, home, skip } = await setup();
  const llm = broken();
  await organize(config, llm); await organize(config, llm, { now: later(4) });
  await skip();
  expect((await skip('unskip')).deduped).toBe(false);
  expect(await home()).toContain('整理失敗（次の整理でやり直します）');
  expect((await organize(config, llm)).inputIds).toEqual([saved.inputId]);
  expect((await organize(config, llm)).inputIds).toEqual([]);
  // やり直しを頼んだ後に印を付け、もう一度頼む（同じ試行回数でも、印を外すために新しく記録する）。
  await requestOrganizeRetry(config, { inputId: saved.inputId, attempts: 3, source: 'cli' });
  await skip();
  expect((await organize(config, llm)).inputIds).toEqual([]);
  expect((await requestOrganizeRetry(config, { inputId: saved.inputId, attempts: 3, source: 'cli' })).deduped).toBe(false);
  expect((await requestOrganizeRetry(config, { inputId: saved.inputId, attempts: 3, source: 'cli' })).deduped).toBe(true);
  expect((await organize(config, new MockLlm())).processed).toBe(1);
  expect(await receipt()).toMatchObject({ status: 'organized', attempts: 4 });
});

test('モデルを待つ間に順番の来ていないメモへ印を付けると、そのメモは送らない', async () => {
  const { config, skip } = await setup();
  const second = await capture(config, { source: 'cli', text: '後のメモ', occurredAt: '2026-11-21T00:00:00Z' });
  const mock = new MockLlm(), complete = vi.fn(async (...args: Parameters<MockLlm['complete']>) => { await skip('skip', second.inputId); return mock.complete(...args); });
  expect((await organize(config, { complete })).processed).toBe(1);
  expect(complete).toHaveBeenCalledTimes(1);
});

test('訂正が届けば、訂正した後のメモは読み取る。読み取り済み・行動・古い訂正・ないメモは理由を付けて断る', async () => {
  const { config, vault, saved, skip } = await setup();
  await skip();
  const corrected = await correctInput(config, saved.inputId, { text: '書き直したメモ', source: 'cli', occurredAt: '2026-11-22T00:00:00Z' });
  await expect(skip()).rejects.toMatchObject({ reason: { cause: 'superseded' } });
  expect((await organize(config, new MockLlm())).inputIds).toEqual([corrected.inputId]);
  await expect(skip('skip', corrected.inputId)).rejects.toMatchObject({ reason: { cause: 'organized' } });
  await expect(skip('skip', 'IN-00000000000000000000000000')).rejects.toMatchObject({ reason: { cause: 'missing' } });
  const action = await capture(config, { source: 'cli', kind: 'action', text: '自分で足した行動', occurredAt: '2026-11-22T00:00:00Z' });
  await expect(skip('skip', action.inputId)).rejects.toMatchObject({ reason: { cause: 'action' } });
  await vault.write('90_system/organize-skips/OSK-00000000000000000000000000.json', '{}');
  expect((await doctor(config)).issues.join('\n')).toContain('「読まなくてよい」の記録が不正です');
});

test('受付の依頼で印を付け外しでき、断った依頼は理由を残す', async () => {
  const { config, vault, saved } = await setup();
  expect(intakeFeatures(config).operations).toContain('organize-skip');
  const p = await packet(config, { operation: 'organize-skip', action: 'skip', input_id: saved.inputId, confirmed: true }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!).toMatchObject({ operation: 'organize-skip', result: { inputId: saved.inputId, action: 'skip', deduped: false } });
  expect((await readOrganizeSkips(vault)).records).toHaveLength(1);
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('(undefined)');
  await packet(config, { operation: 'organize-skip', action: 'unskip', input_id: saved.inputId, confirmed: true }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await organize(config, new MockLlm())).processed).toBe(1);
  const late = await packet(config, { operation: 'organize-skip', action: 'skip', input_id: saved.inputId, confirmed: true }, '');
  expect((await ingest(config)).rejected).toBe(1);
  const error = intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(late.path)}.json`))!));
  expect(error.reason).toEqual({ code: 'organize-skip-refused', cause: 'organized' });
  expect(intakeErrorMessage(error)).toContain('読み取りが済んでいます');
});

test('後の記録を正とし、印より後のやり直しの依頼だけが印を外す', () => {
  const id = 'IN-00000000000000000000000001', at = (n: number) => String(n).padStart(26, '0');
  const when = (n: number) => `2026-11-20T00:00:0${n}Z`;
  const mark = (n: number, action: 'skip' | 'unskip', decided = n, attempts = 1) => ({ schema_version: 1 as const, id: `OSK-${at(n)}`, action, input_id: id, attempts, source: 'cli', decided_at: when(decided), created_at: when(n) });
  const retry = (n: number) => [{ input_id: id, created_at: when(n) }], receipts = new Map([[id, { status: 'failed' as const, attempts: 1 }]]);
  expect(organizeSkipState([mark(2, 'skip')], retry(1), receipts).skipped.has(id)).toBe(true);
  expect(organizeSkipState([mark(2, 'skip')], retry(3), receipts).skipped.has(id)).toBe(false);
  expect(organizeSkipState([mark(2, 'skip'), mark(4, 'unskip')], [], receipts).reopened.has(id)).toBe(true);
  // 先に決めた「付ける」が後から届いても、後で決めた「外す」を正とする。
  expect(organizeSkipState([mark(4, 'unskip'), mark(5, 'skip', 2)], [], receipts).skipped.has(id)).toBe(false);
  expect(organizeSkipState([mark(4, 'unskip')], [], new Map([[id, { status: 'failed' as const, attempts: 2 }]])).reopened.has(id)).toBe(false);
  expect(organizeSkipState([mark(2, 'skip')], [], new Map([[id, { status: 'organized' as const, attempts: 1 }]])).skipped.has(id)).toBe(false);
});

test('付ける・外すがまとめて届いたときは、受け付けた順ではなく本人が操作した日時の順で決まる', async () => {
  const { config, vault, saved } = await setup();
  const mark = (action: 'skip' | 'unskip', id: string, decidedAt: string) => setOrganizeSkip(config, { inputId: saved.inputId, action, source: 'flutter', sourceEventId: id, decidedAt });
  expect((await mark('unskip', 'REQ-1', '2026-11-22T00:01:00Z')).deduped).toBe(false);
  expect((await mark('skip', 'REQ-2', '2026-11-22T00:00:00Z')).deduped).toBe(false);
  expect((await mark('skip', 'REQ-2', '2026-11-22T00:00:00Z')).deduped).toBe(true);
  expect((await readOrganizeSkips(vault)).records).toHaveLength(2);
  expect((await organize(config, new MockLlm())).inputIds).toEqual([saved.inputId]);
});

test('プロジェクトの文脈では、読まないメモを未整理・失敗に並べない', async () => {
  const { config } = await setup();
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const memo = await capture(config, { source: 'cli', project: 'hub', text: '読まない控え', occurredAt: '2026-11-21T00:00:00Z' });
  await setOrganizeSkip(config, { inputId: memo.inputId, action: 'skip', source: 'cli' });
  const text = await context(config, 'hub');
  expect(text).toContain('## 未整理・失敗\nなし');
  expect(text).toContain('読まないメモ（本人が「読まなくてよい」としました）');
});

test('自動のやり直しは、新しいメモと本人が頼んだやり直しの後に回す', async () => {
  const { config, saved } = await setup();
  await organize(config, broken());
  const fresh = await capture(config, { source: 'cli', text: '新しいメモ', occurredAt: '2026-11-21T00:00:00Z' });
  config.organize.maxItemsPerRun = 1;
  expect((await organize(config, new MockLlm(), { now: later(4) })).inputIds).toEqual([fresh.inputId]);
  expect((await organize(config, new MockLlm(), { now: later(4) })).inputIds).toEqual([saved.inputId]);
});
