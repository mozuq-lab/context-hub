import { afterEach, expect, test } from 'vitest';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm } from '../src/llm.js';
import { watchIntake } from '../src/intake/watch.js';
import { markCycleFinished, markCycleStarted, markWatchSeen, readRunStatus, runStatusPath } from '../src/run-status.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const setup = () => workflowSetup(roots);

test('cycleが終わるたびに、終わった時刻・件数・本体の版を書き、本文は書かない', async () => {
  const { config, vault } = await setup(); await packet(config, {}, '見せない本文');
  await runCycle(config, new MockLlm());
  const status = (await readRunStatus(vault))!;
  expect(status).toMatchObject({ core: { version: '0.1.0', commit: null }, cycle: { status: 'ok', failed_streak: 0, failures: [], counts: { accepted: 1, organized: 1 } }, watch: null });
  expect(status.cycle!.ok_at).toBe(status.cycle!.finished_at); expect(status.cycle!.finished_at! >= status.cycle!.started_at).toBe(true);
  expect(await vault.read(runStatusPath)).not.toContain('見せない本文');
});

test('失敗した回は、失敗した部分と続けて失敗した回数を示し、最後にうまくいった時刻を残す', async () => {
  const { config, vault } = await setup();
  await runCycle(config, new MockLlm()); const good = (await readRunStatus(vault))!.cycle!;
  await vault.create('Input/bad.md', '壊れた形式'); await packet(config, {}, 'AIが読めないメモ');
  await runCycle(config, { complete: async () => { throw new Error('infer:exit'); } });
  expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'failed', ok_at: good.ok_at, failed_streak: 1, failures: [{ part: 'intake', count: 1 }, { part: 'organize', count: 1 }] });
  // cycle全体が止まった回も、終わりと理由を書く。
  await vault.create('10_projects/broken/project.md', '---\nid: 1\n---\n');
  await expect(runCycle(config, new MockLlm())).rejects.toThrow();
  expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'failed', failed_streak: 2, failures: [{ part: 'stopped', message: expect.any(String) }], counts: null });
});

test('終わりを書けずに止められた回はrunningのまま残り、次の回で失敗に数える', async () => {
  const { vault } = await setup(), t = (m: number) => new Date(Date.UTC(2026, 11, 30, 0, m));
  await markCycleStarted(vault, t(0)); await markCycleFinished(vault, t(0), { failures: [], counts: { accepted: 0, organized: 0 } }, t(1));
  await markCycleStarted(vault, t(30));
  expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'running', started_at: t(30).toISOString(), finished_at: t(1).toISOString(), failed_streak: 0 });
  await markCycleStarted(vault, t(60)); expect((await readRunStatus(vault))!.cycle!.failed_streak).toBe(1);
  await markCycleFinished(vault, t(60), { failures: [], counts: { accepted: 0, organized: 0 } }, t(61)); expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'ok', failed_streak: 0, ok_at: t(61).toISOString() });
});

test('試し実行は動作状況を書かず、読めない記録や書けない記録でcycleを止めない', async () => {
  const { config, vault } = await setup();
  await runCycle(config, new MockLlm(), { dryRun: true }); expect(await vault.exists(runStatusPath)).toBe(false);
  await vault.create(runStatusPath, '{"schema_version":99}'); await runCycle(config, new MockLlm()); expect((await readRunStatus(vault))!.cycle!.status).toBe('ok');
});

test('受付の見張りが動いているかを示す。見張りがVaultへ書くのは、受け付けた回だけ', async () => {
  const { config, vault } = await setup(), now = new Date('2026-12-30T00:00:00Z'), later = (m: number) => new Date(now.getTime() + m * 60_000);
  await markWatchSeen(config, { answers: true }, now); expect(await vault.exists(runStatusPath)).toBe(false);
  await markCycleFinished(vault, now, { failures: [], counts: null }, later(1));
  expect((await readRunStatus(vault))!.watch).toEqual({ running: true, checked_at: later(1).toISOString(), answers: true, accepted_at: null });
  await markWatchSeen(config, { answers: true, accepted: true }, later(2));
  expect((await readRunStatus(vault))!).toMatchObject({ watch: { running: true, accepted_at: later(2).toISOString() }, cycle: { status: 'ok' } });
  // 止まった見張りは、次のcycleの終わりに「動いていない」と分かる。
  await markCycleFinished(vault, later(30), { failures: [], counts: null }, later(31));
  expect((await readRunStatus(vault))!.watch).toEqual({ running: false, checked_at: later(31).toISOString(), answers: true, accepted_at: later(2).toISOString() });
  // 別のVaultの見張りの記録は使わない。
  await writeFile(join(config.statePath, 'intake-watch.json'), JSON.stringify({ schema_version: 1, vault: '/別の場所', seen_at: later(40).toISOString(), answers: true, accepted_at: null }));
  await markCycleFinished(vault, later(40), { failures: [], counts: null }, later(41)); expect((await readRunStatus(vault))!.watch).toBeNull();
});

test('常駐の見張りは、起動した後と受け付けた後に、動いていることを残す', async () => {
  const { config, vault } = await setup(), stop = new AbortController(); await packet(config);
  await watchIntake(async () => config, { settleMs: 1, pollMs: 5, signal: stop.signal, onRun: () => stop.abort() });
  expect((await readRunStatus(vault))!.watch).toMatchObject({ running: true, answers: false, accepted_at: expect.any(String) });
});
