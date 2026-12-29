import { afterEach, expect, test, vi } from 'vitest';
import { rm, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { readInputs } from '../src/capture.js';
import { ingest } from '../src/intake.js';
import { IntakeWatcher, watchIntake, type IntakeWatchRun } from '../src/intake/watch.js';
import { MockLlm } from '../src/llm.js';
import { runCycle, cycleOutcome } from '../src/cycle.js';
import { LockTimeoutError, Vault, lockPath } from '../src/storage.js';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const setup = async () => { const made = await workflowSetup(roots); return { ...made, watcher: new IntakeWatcher(async () => made.config, 20_000) }; };

test('最後の依頼が届いてから20秒待って、まとめて受け付けHOMEを1回だけ作り直す（モデルは呼ばない）', async () => {
  const { config, vault, watcher } = await setup();
  expect(await watcher.tick(0)).toBeUndefined();
  await packet(config, {}, '1件目'); expect(await watcher.tick(3_000)).toBeUndefined();
  await packet(config, {}, '2件目'); expect(await watcher.tick(18_000)).toBeUndefined();
  // 1件目から20秒過ぎても、2件目から20秒たつまでは待つ（続けて操作している間は取り消せる）。
  expect(await watcher.tick(37_000)).toBeUndefined(); expect(await readInputs(config)).toHaveLength(0);
  expect(await watcher.tick(38_000)).toMatchObject({ accepted: 2, rejected: 0, deferred: 0, home: 'written' });
  expect(await readInputs(config)).toHaveLength(2); expect(await vault.read('HOME.md')).toContain('# ContextHub');
  const home = await vault.read('HOME.md');
  expect(await watcher.tick(60_000)).toBeUndefined(); expect(await vault.read('HOME.md')).toBe(home);
});

test('待っている間に取り消された（消された）依頼は受け付けず、書き直された依頼は待ち直す', async () => {
  const { config, vault, watcher } = await setup();
  const gone = await packet(config, {}, '取り消す'), kept = await packet(config, {}, '書き直す');
  await watcher.tick(0);
  await unlink(join(config.vaultPath, gone.path));
  await vault.write(kept.path, (await vault.read(kept.path))!.replace('書き直す', '書き直した'));
  await (await import('node:fs/promises')).utimes(join(config.vaultPath, kept.path), new Date(1), new Date(1));
  await watcher.tick(10_000);
  expect(await watcher.tick(25_000)).toBeUndefined();
  expect(await watcher.tick(30_000)).toMatchObject({ accepted: 1 });
  expect((await readInputs(config)).map(i => i.text)).toEqual(['書き直した']);
});

test('受付が始まった後に届いた依頼は、次の回まで残す', async () => {
  const { config, watcher } = await setup();
  await packet(config, {}, '先'); await watcher.tick(0);
  const create = Vault.prototype.create; let added = false;
  vi.spyOn(Vault.prototype, 'create').mockImplementation(async function (this: Vault, path, text) {
    if (!added && path.startsWith('90_system/intake/pending/')) { added = true; await packet(config, {}, '後'); }
    return create.call(this, path, text);
  });
  expect(await watcher.tick(20_000)).toMatchObject({ accepted: 1 });
  expect((await readInputs(config)).map(i => i.text)).toEqual(['先']);
  expect(await watcher.tick(23_000)).toBeUndefined();
  expect(await watcher.tick(43_000)).toMatchObject({ accepted: 1 });
});

test('1回の受付の上限を超えた分も続けて受け付ける', async () => {
  const { config, watcher } = await setup(); config.organize.maxItemsPerRun = 2;
  for (let i = 0; i < 5; i++) await packet(config, {}, `メモ${i}`);
  await watcher.tick(0);
  expect(await watcher.tick(20_000)).toMatchObject({ accepted: 5, deferred: 0 });
});

test('起動の前に受け付けた・断った依頼は待たず、残っていた依頼は受け付ける。断った回もHOMEを作り直す', async () => {
  const { config, vault, watcher } = await setup();
  await packet(config, {}, '受付済み'); await vault.create('Input/bad.md', '壊れた形式'); await ingest(config);
  await packet(config, {}, '残っていた');
  await watcher.tick(0);
  expect(await watcher.tick(20_000)).toMatchObject({ accepted: 1, rejected: 0 });
  await packet(config, { operation: 'correct', target_id: `IN-${'0'.repeat(26)}` }, '訂正先がない');
  await watcher.tick(23_000);
  expect(await watcher.tick(43_000)).toMatchObject({ accepted: 0, rejected: 1, home: 'written' });
  // 断った依頼を繰り返し試さない。
  expect(await watcher.tick(500_000)).toBeUndefined();
});

test('待っている間にcycleが受け付けた依頼は、受け付け直さずHOMEだけを作り直す', async () => {
  const { config, watcher } = await setup();
  await packet(config); await watcher.tick(0); await ingest(config);
  expect(await watcher.tick(20_000)).toMatchObject({ accepted: 0, rejected: 0, home: 'written' });
  expect(await readInputs(config)).toHaveLength(1);
});

test('ロックを取れず保留にした依頼は、間を空けて試し直す', async () => {
  const { config, watcher } = await setup();
  await packet(config); await watcher.tick(0);
  const lock = vi.spyOn(Vault.prototype, 'withLock').mockRejectedValue(new LockTimeoutError('writer'));
  expect(await watcher.tick(20_000)).toMatchObject({ accepted: 0, deferred: 1, home: 'unchanged' });
  const calls = lock.mock.calls.length;
  expect(await watcher.tick(40_000)).toBeUndefined(); expect(lock.mock.calls).toHaveLength(calls);
  vi.restoreAllMocks();
  expect(await watcher.tick(60_000)).toMatchObject({ accepted: 1, home: 'written' });
});

test('HOMEを作れなかった回は、新しい依頼がなくても後で作り直す', async () => {
  const { config, vault, watcher } = await setup();
  await packet(config); await watcher.tick(0);
  const write = Vault.prototype.write;
  vi.spyOn(Vault.prototype, 'write').mockImplementation(async function (this: Vault, path, text) { if (path === 'HOME.md') throw new Error('容量不足'); return write.call(this, path, text); });
  const failed = await watcher.tick(20_000); expect(failed).toMatchObject({ accepted: 1, home: 'failed' }); expect(failed!.problem).toBeTruthy();
  vi.restoreAllMocks();
  expect(await watcher.tick(50_000)).toBeUndefined();
  expect(await watcher.tick(80_000)).toMatchObject({ accepted: 0, home: 'written' }); expect(await vault.read('HOME.md')).toContain('# ContextHub');
});

test('見張りと受付（cycle）が同じ依頼を同時に処理しても、原文と記録は1つだけになる', async () => {
  const { config, vault, watcher } = await setup();
  for (let i = 0; i < 6; i++) await packet(config, {}, `同時${i}`);
  await watcher.tick(0);
  const [run, other] = await Promise.all([watcher.tick(20_000), ingest(config)]);
  expect(run!.accepted + other.accepted).toBe(6);
  expect(await readInputs(config)).toHaveLength(6);
  expect(await vault.files('90_system/intake-errors')).toEqual([]); expect(await vault.files('90_system/intake/pending')).toEqual([]);
});

test('受付ロックの残骸で依頼を処理できないcycleは、黙って成功にせず失敗で終わる', async () => {
  const { config, vault } = await setup(); await packet(config);
  const withLock = Vault.prototype.withLock;
  vi.spyOn(Vault.prototype, 'withLock').mockImplementation(async function (this: Vault, fn, scope) { if (scope === 'intake') throw new LockTimeoutError('intake'); return withLock.call(this, fn, scope) as never; });
  const result = await runCycle(config, new MockLlm());
  expect(result.intake).toMatchObject({ accepted: 0, deferred: 1, blocked: true }); expect(cycleOutcome(result)).toEqual({ empty: false, failed: true });
  expect(await vault.files('90_system/intake-errors')).toEqual([]);
  vi.restoreAllMocks(); expect((await ingest(config)).accepted).toBe(1);
});

test('見張りは、設定を読めないなどの失敗では止まらず、同じ失敗は1回だけ知らせる', async () => {
  const { config } = await setup(); await packet(config);
  let broken = 3; const problems: string[] = [], runs: IntakeWatchRun[] = [], stop = new AbortController();
  await watchIntake(async () => { if (broken-- > 0) throw new Error('設定ファイルを読み取れません'); return config; },
    { settleMs: 1, pollMs: 5, signal: stop.signal, onProblem: p => problems.push(p), onRun: run => { runs.push(run); stop.abort(); } });
  expect(problems).toHaveLength(1); expect(runs).toMatchObject([{ accepted: 1, home: 'written' }]);
});

test('ctx ingest --watchは、届いた依頼を受け付けてSIGTERMで終わる', async () => {
  const { config, vault } = await setup(), file = join(roots.at(-1)!, 'config.json'); await writeFile(file, JSON.stringify(config));
  await packet(config, {}, 'CLIの見張り');
  const child = spawn(process.execPath, [resolve('packages/core/dist/cli.js'), '--config', file, 'ingest', '--watch', '--settle', '1'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>(done => child.on('exit', done));
  const line = await new Promise<string>(done => child.stdout.once('data', d => done(String(d))));
  expect(JSON.parse(line)).toMatchObject({ accepted: 1, home: 'written' }); expect(line).not.toContain('CLIの見張り');
  child.kill('SIGTERM'); expect(await exited).toBe(143);
  for (const scope of ['writer', 'intake'] as const) expect(await vault.exists('HOME.md') && await (await import('node:fs/promises')).lstat(await lockPath(config, scope)).then(() => true, () => false)).toBe(false);
}, 30_000);

test.each([[['--settle', '5']], [['--watch', '--dry-run']], [['--watch', '--limit', '1']]])('組み合わせられないオプションを断る %j', async args => {
  const { config } = await setup(), file = join(roots.at(-1)!, 'config.json'); await writeFile(file, JSON.stringify(config));
  const child = spawn(process.execPath, [resolve('packages/core/dist/cli.js'), '--config', file, 'ingest', ...args], { stdio: 'ignore' });
  expect(await new Promise(done => child.on('exit', done))).toBe(1);
});
