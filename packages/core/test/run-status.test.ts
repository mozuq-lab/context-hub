import { afterEach, expect, test } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm } from '../src/llm.js';
import { watchIntake } from '../src/intake/watch.js';
import { lockPath } from '../src/storage.js';
import type { HubConfig } from '../src/types.js';
import { compareSettled, snapshot } from '../../../scripts/upgrade/compare.mjs';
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

const t = (minutes: number) => new Date(Date.UTC(2026, 11, 30, 0, minutes)), fine = { failures: [], counts: { accepted: 0, organized: 0 } };
const markPath = (config: HubConfig) => join(config.statePath, 'cycle-running.json');
/** 動いていないプロセスが始めた回の印にする。 */
async function killed(config: HubConfig) { const mark = JSON.parse(await readFile(markPath(config), 'utf8')); await writeFile(markPath(config), JSON.stringify({ ...mark, pid: 2 ** 30 })); }

test('終わる前に止められた回は、次の回の始まりに失敗として書く。動いている間の印はVaultに書かない', async () => {
  const { config, vault } = await setup();
  await markCycleStarted(vault, t(0)); expect(await vault.exists(runStatusPath)).toBe(false);
  await markCycleFinished(vault, t(0), fine, t(1)); await expect(readFile(markPath(config))).rejects.toThrow();
  await markCycleStarted(vault, t(30)); await killed(config); await markCycleStarted(vault, t(60));
  expect((await readRunStatus(vault))!.cycle).toEqual({ status: 'failed', started_at: t(30).toISOString(), finished_at: t(1).toISOString(), ok_at: t(1).toISOString(), failed_streak: 1, failures: [{ part: 'interrupted' }], counts: null });
  await markCycleFinished(vault, t(60), fine, t(61)); expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'ok', failed_streak: 0, ok_at: t(61).toISOString() });
});

test('重なった回は止められた回に数えず、先の回が終わっても、後の回が止められたことを見分ける', async () => {
  const { config, vault } = await setup();
  await markCycleStarted(vault, t(0)); await markCycleStarted(vault, t(1)); await markCycleFinished(vault, t(0), fine, t(2));
  expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'ok', failed_streak: 0 });
  await killed(config); await markCycleStarted(vault, t(30)); expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'failed', started_at: t(1).toISOString(), failures: [{ part: 'interrupted' }] });
});

test('ロックの残骸で止まった回も、失敗として書く。動いているWriterのロックは待ち、無視しない', async () => {
  const { config, vault } = await setup(), lock = await lockPath(config);
  await mkdir(lock, { recursive: true, mode: 0o700 }); await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 30, token: 'x', createdAt: t(0).toISOString() }), { mode: 0o600 });
  await markCycleFinished(vault, t(0), { failures: [{ part: 'stopped', message: '止まりました' }], counts: null }, t(1));
  expect((await readRunStatus(vault))!.cycle).toMatchObject({ status: 'failed', failed_streak: 1 }); await rm(lock, { recursive: true });
  await vault.withLock(() => markCycleFinished(vault, t(2), fine, t(3))); expect((await readRunStatus(vault))!.cycle!.status).toBe('failed');
}, 20_000);

test('試し実行は動作状況を書かず、読めない記録や書けない記録でcycleを止めない', async () => {
  const { config, vault } = await setup();
  await runCycle(config, new MockLlm(), { dryRun: true }); expect(await vault.exists(runStatusPath)).toBe(false);
  await vault.create(runStatusPath, '{"schema_version":99}'); await runCycle(config, new MockLlm()); expect((await readRunStatus(vault))!.cycle!.status).toBe('ok');
});

test('受付の見張りが動いているかを、cycleの終わりに示す。見張りはVaultへ書かない', async () => {
  const { config, vault } = await setup();
  await markWatchSeen(config, { answers: true, accepted: true }, t(0)); await markWatchSeen(config, { answers: true }, t(1)); expect(await vault.exists(runStatusPath)).toBe(false);
  await markCycleFinished(vault, t(1), fine, t(2));
  expect((await readRunStatus(vault))!.watch).toEqual({ running: true, checked_at: t(2).toISOString(), answers: true, accepted_at: t(0).toISOString() });
  await markCycleFinished(vault, t(30), fine, t(31)); expect((await readRunStatus(vault))!.watch).toMatchObject({ running: false, checked_at: t(31).toISOString() });
  // 別のVaultの見張りの記録は使わない。
  await writeFile(join(config.statePath, 'intake-watch.json'), JSON.stringify({ schema_version: 1, vault: '/別の場所', seen_at: t(40).toISOString(), answers: true, accepted_at: null }));
  await markCycleFinished(vault, t(40), fine, t(41)); expect((await readRunStatus(vault))!.watch).toBeNull();
});

test('常駐の見張りは、受け付けた後に動いていることを残す。設定を読み直せなくても、受け付けた結果は知らせる', async () => {
  const { config, vault } = await setup(), stop = new AbortController(); let broken = false, runs = 0; await packet(config);
  await watchIntake(async () => { if (broken) { broken = false; throw new Error('設定ファイルを読み取れません'); } return config; }, { settleMs: 1, pollMs: 5, signal: stop.signal, answerClient: () => new MockLlm(), onRun: () => { if (++runs === 1) { broken = true; void packet(config, {}, '次'); } else stop.abort(); } });
  expect(runs).toBe(2); await markCycleFinished(vault, new Date(), fine);
  expect((await readRunStatus(vault))!.watch).toMatchObject({ running: true, answers: true, accepted_at: expect.any(String) });
  // 記録に聞くを無効にしていれば、答えないと示す。
  config.ask.enabled = false; const again = new AbortController(); await packet(config, {}, 'もう1件');
  await watchIntake(async () => config, { settleMs: 1, pollMs: 5, signal: again.signal, answerClient: () => new MockLlm(), onRun: () => again.abort() });
  await markCycleFinished(vault, new Date(), fine); expect((await readRunStatus(vault))!.watch).toMatchObject({ answers: false });
});

test('更新の確認は、動くたびに書き換わる動作状況を、直すべき違いに数えない', async () => {
  const { config } = await setup(); await runCycle(config, new MockLlm()); const first = await snapshot(config.vaultPath);
  await runCycle(config, new MockLlm()); const second = await snapshot(config.vaultPath);
  expect(first.files[runStatusPath]).not.toBe(second.files[runStatusPath]); expect(compareSettled(first, second).filter((p: string) => p.includes('run-status'))).toEqual([]);
});
