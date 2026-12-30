import { afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { lstat, mkdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { readInputs } from '../src/capture.js';
import { ingest } from '../src/intake.js';
import { IntakeWatcher, watchIntake, type IntakeWatchRun } from '../src/intake/watch.js';
import { MockLlm } from '../src/llm.js';
import { readAskRecords } from '../src/ask.js';
import type { AnswerRun } from '../src/intake/watch.js';
import { runCycle, cycleOutcome } from '../src/cycle.js';
import { LockTimeoutError, Vault, hash, lockPath } from '../src/storage.js';
import type { HubConfig, LlmClient } from '../src/types.js';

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
  await utimes(join(config.vaultPath, kept.path), new Date(1), new Date(1));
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

const gate = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
/** 添えたファイルが届いた状態にする（書いてすぐのファイルは、書いている途中として待つため、更新時刻を戻す）。 */
async function arrive(config: HubConfig, requestId: string, data: Buffer) {
  const file = join(config.vaultPath, 'Input/files', requestId);
  await mkdir(join(config.vaultPath, 'Input/files'), { recursive: true }); await writeFile(file, data); await utimes(file, new Date(0), new Date(0));
}
/** 受付ロックを外から持っている間に2つの受付へ同じ依頼を読ませ、beforeを行ってから順に処理させる。 */
async function overlapped(config: HubConfig, vault: Vault, before: () => Promise<void> = async () => {}) {
  const requested = gate(), release = gate(), withLock = Vault.prototype.withLock; let waiting = 0;
  const holder = vault.withLock(() => release.promise, 'intake');
  vi.spyOn(Vault.prototype, 'withLock').mockImplementation(function (this: Vault, fn, scope) { if (scope === 'intake' && ++waiting === 2) requested.resolve(); return withLock.call(this, fn, scope) as never; });
  const runs = [ingest(config), ingest(config)];
  await requested.promise; await before(); release.resolve(); await holder;
  return Promise.all(runs);
}
test('2つの受付が同じ添付付きの依頼を読んでも、理由付きの拒否を理由のない失敗に書き換えない', async () => {
  const { config, vault } = await setup(), data = Buffer.from('届いた中身');
  const sent = await packet(config, { reference: true, attachment: { name: 'a.pdf', bytes: data.length, sha256: hash('別の中身') } }, '添付');
  await arrive(config, sent.requestId, data);
  await overlapped(config, vault);
  const [path] = await vault.files('90_system/intake-errors');
  expect(JSON.parse((await vault.read(path!))!).reason).toEqual({ code: 'attachment-refused', cause: 'mismatch' });
  expect(await vault.files('90_system/intake/pending')).toEqual([]);
});
test('受付ロックを待っている間に取り消された（消された）依頼は、読んだ写しで受け付けない', async () => {
  const { config, vault } = await setup(), sent = await packet(config);
  const runs = await overlapped(config, vault, () => unlink(join(config.vaultPath, sent.path)));
  expect(runs.map(r => r.accepted)).toEqual([0, 0]); expect(await readInputs(config)).toHaveLength(0);
  expect(await vault.files('90_system/intake')).toEqual([]);
});
test('Writerロックが空かない回は、件数の分だけ待たずに残りをまとめて保留にする', async () => {
  const { config } = await setup(); for (let i = 0; i < 4; i++) await packet(config, {}, `待つ${i}`);
  const withLock = Vault.prototype.withLock; let writer = 0;
  vi.spyOn(Vault.prototype, 'withLock').mockImplementation(async function (this: Vault, fn, scope) { if (scope !== 'intake') { writer++; throw new LockTimeoutError('writer'); } return withLock.call(this, fn, scope) as never; });
  expect(await ingest(config)).toMatchObject({ accepted: 0, deferred: 4 }); expect(writer).toBe(1);
});

test('添えたファイルが遅れて届いた依頼は、試し直しの間隔が延びていても、届いてから20秒で受け付ける', async () => {
  const { config, watcher } = await setup(), data = Buffer.from('写真');
  const sent = await packet(config, { reference: true, attachment: { name: '写真.jpg', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') } }, '写真のメモ');
  await watcher.tick(0);
  for (const now of [20_000, 60_000, 140_000, 300_000]) expect(await watcher.tick(now)).toMatchObject({ accepted: 0, deferred: 1, home: 'unchanged' });
  await arrive(config, sent.requestId, data);
  expect(await watcher.tick(303_000)).toBeUndefined();
  expect(await watcher.tick(323_000)).toMatchObject({ accepted: 1 });
});

test('受付ロックが空かない回は、理由を知らせる', async () => {
  const { config, watcher } = await setup(); await packet(config); await watcher.tick(0);
  vi.spyOn(Vault.prototype, 'withLock').mockRejectedValue(new LockTimeoutError('intake'));
  expect(await watcher.tick(20_000)).toMatchObject({ accepted: 0, deferred: 1, problem: expect.stringContaining('受付') });
});

test('見張りは、設定を読めないなどの失敗では止まらず、同じ失敗は1回だけ知らせる', async () => {
  const { config } = await setup(); await packet(config);
  let broken = 3; const problems: string[] = [], runs: IntakeWatchRun[] = [], stop = new AbortController();
  await watchIntake(async () => { if (broken-- > 0) throw new Error('設定ファイルを読み取れません'); return config; },
    { settleMs: 1, pollMs: 5, signal: stop.signal, onProblem: p => problems.push(p), onRun: run => { runs.push(run); stop.abort(); } });
  expect(problems).toHaveLength(1); expect(runs).toMatchObject([{ accepted: 1, home: 'written' }]);
});

/** 決まった応答を返し、呼ばれた回数を数えるモデル。holdを渡すと、解けるまで答えない。 */
class Answerer implements LlmClient {
  calls = 0; started = gate();
  constructor(private readonly reply: () => Promise<string> = async () => '{"not_found":true,"sentences":[]}') {}
  async complete() { this.calls++; this.started.resolve(); return { text: await this.reply(), model: 'test-model' }; }
}
async function asking(model: LlmClient, questions = ['水やりはいつ？']) {
  const { config, vault } = await setup(), runs: AnswerRun[] = [];
  await packet(config, {}, '庭の水やりは朝にまとめる。'); await ingest(config);
  const watcher = new IntakeWatcher(async () => config, 20_000, { client: () => model, onRun: run => runs.push(run) });
  await watcher.tick(0); await watcher.idle();
  for (const q of questions) await packet(config, { operation: 'ask' }, q);
  await watcher.tick(3_000);
  return { config, vault, watcher, runs, statuses: async () => (await readAskRecords(vault)).records.map(r => r.status) };
}

test('受け付けた問いに、次のcycleを待たずに続けて答える（1回の上限を超えた分も、間を空けて答える）', async () => {
  const model = new Answerer(), { config, watcher, runs, statuses } = await asking(model, ['水やりはいつ？', '水やりは朝だっけ？']); config.ask.maxPerCycle = 1;
  expect(await watcher.tick(23_000)).toMatchObject({ accepted: 2, home: 'written' }); await watcher.idle();
  expect(await statuses()).toEqual(['not-found', 'not-found']); expect(model.calls).toBe(2); expect(runs).toEqual([{ answered: 2, failed: 0 }]);
  // 答え待ちがなければ、メモを受け付けてもモデルを呼ばない。
  await packet(config, {}, 'ただのメモ'); await watcher.tick(30_000); await watcher.tick(50_000); await watcher.idle();
  expect(model.calls).toBe(2); expect(runs).toHaveLength(1);
});

test('答えている間も受付を続け、重なったcycleは待ってから終わる', async () => {
  const hold = gate(), model = new Answerer(async () => { await hold.promise; return '{"not_found":true,"sentences":[]}'; }), { config, watcher, statuses } = await asking(model);
  await watcher.tick(23_000); await model.started.promise;
  await packet(config, {}, '答えている間のメモ'); await watcher.tick(26_000);
  expect(await watcher.tick(46_000)).toMatchObject({ accepted: 1, home: 'written' }); expect(await statuses()).toEqual(['pending']);
  const cycle = runCycle(config, new MockLlm()); setTimeout(hold.resolve, 300);
  expect(cycleOutcome(await cycle).failed).toBe(false); await watcher.idle();
  expect(await statuses()).toEqual(['not-found']); expect(model.calls).toBe(1);
});

test.each(['infer:spawn', 'infer:exit'])('モデルを呼べる状態にないとき（%s）は、失敗にせず1回で止め、cycleが答える', async kind => {
  const model = new Answerer(async () => { throw new Error(kind); }), { config, vault, watcher, runs, statuses } = await asking(model, ['水やりはいつ？', '水やりは朝だっけ？']);
  await watcher.tick(23_000); await watcher.idle();
  expect((await readAskRecords(vault)).records).toMatchObject([{ status: 'pending', attempts: 1 }, { status: 'pending', attempts: 0 }]); expect(model.calls).toBe(1);
  // 1つの問いを試すのは1回だけ。同じ失敗は繰り返し知らせない。
  for (const now of [30_000, 80_000]) { await packet(config, {}, `メモ${now}`); await watcher.tick(now); await watcher.tick(now + 20_000); await watcher.idle(); }
  expect(model.calls).toBe(2); expect(runs).toEqual([{ answered: 0, failed: 0, problem: expect.stringContaining('cycleが答えます') }]);
  await runCycle(config, new MockLlm(), {}, { askLlm: new Answerer() }); expect(await statuses()).toEqual(['not-found', 'not-found']);
});

test('1日の上限に達した問いと、記録に聞くを無効にした間の問いは、答え待ちのまま残す', async () => {
  const model = new Answerer(), { config, watcher, statuses } = await asking(model, ['水やりはいつ？', '水やりは朝だっけ？']); config.ask.dailyLimit = 1;
  await watcher.tick(23_000); await watcher.idle();
  expect(await statuses()).toEqual(['not-found', 'pending']); expect(model.calls).toBe(1);
  config.ask.dailyLimit = 30; config.ask.enabled = false;
  await packet(config, {}, 'メモ'); await watcher.tick(30_000); await watcher.tick(50_000); await watcher.idle();
  expect(model.calls).toBe(1);
});

test('cycleなどが整理用ロックを使っている間は待たずに譲り、60秒後に試し直す', async () => {
  const model = new Answerer(), { vault, watcher, statuses } = await asking(model), hold = gate(), held = gate();
  const other = vault.withLock(async () => { held.resolve(); await hold.promise; }, 'organize'); await held.promise;
  const started = performance.now(); await watcher.tick(23_000); await watcher.idle(); expect(performance.now() - started).toBeLessThan(5_000);
  await watcher.tick(26_000); hold.resolve(); await other;
  await watcher.tick(80_000); await watcher.idle(); expect(model.calls).toBe(0);
  await watcher.tick(86_000); await watcher.idle(); expect(await statuses()).toEqual(['not-found']);
});

test('ctx ingest --watchは、届いた依頼を受け付けてSIGTERMで終わる', async () => {
  const { config, vault } = await setup(), file = join(roots.at(-1)!, 'config.json'); await writeFile(file, JSON.stringify(config));
  await packet(config, {}, 'CLIの見張り');
  const child = spawn(process.execPath, [resolve('packages/core/dist/cli.js'), '--config', file, 'ingest', '--watch', '--settle', '1'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>(done => child.on('exit', done));
  const line = await new Promise<string>(done => child.stdout.once('data', d => done(String(d))));
  expect(JSON.parse(line)).toMatchObject({ accepted: 1, home: 'written' }); expect(line).not.toContain('CLIの見張り');
  child.kill('SIGTERM'); expect(await exited).toBe(143);
  for (const scope of ['writer', 'intake'] as const) expect(await lstat(await lockPath(config, scope)).then(() => true, () => false)).toBe(false);
  expect(await vault.exists('HOME.md')).toBe(true);
}, 30_000);

test.each([[['--settle', '5']], [['--answer']], [['--watch', '--dry-run']], [['--watch', '--limit', '1']]])('組み合わせられないオプションを断る %j', async args => {
  const { config } = await setup(), file = join(roots.at(-1)!, 'config.json'); await writeFile(file, JSON.stringify(config));
  const child = spawn(process.execPath, [resolve('packages/core/dist/cli.js'), '--config', file, 'ingest', ...args], { stdio: 'ignore' });
  expect(await new Promise(done => child.on('exit', done))).toBe(1);
});
