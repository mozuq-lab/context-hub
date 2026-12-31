import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { LockTimeoutError, type Vault } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * 本体の動作状況（派生。アプリが読む）。定期実行（cycle）が最後にいつ終わり、どこで失敗したかと、受付の見張りが動いているか、
 * 動いている本体の版を1つのファイルに示す。書くのはcycleが終わったときの1回だけ（同期の回数を増やさない）。
 * 依頼やメモの本文・絶対パスは書かない。書けなくても、本体の処理は止めない。
 * 動いている間の印はVaultの外（statePath）に置き、終わりを書けずに止められた回（制限時間・再起動）は、次の回の始まりに失敗として書く。
 */
export const runStatusPath = '90_system/run-status.json';
/** 見張りが生存の記録を書く間隔と、動いているとみなす古さの上限。 */
export const WATCH_SEEN_INTERVAL_MS = 60_000;
const WATCH_ALIVE_MS = 5 * 60_000;
/** 記録のためにWriterロックを待つ時間。記録は補助なので、cycleを長く止めない。 */
const RECORD_LOCK_WAIT_MS = 3_000;
const at = z.string().datetime({ offset: true }), count = z.number().int().min(0);
/** 失敗した部分。stoppedは、cycle全体が途中のエラーで止まった回（messageに利用者向けの文）。interruptedは、終わる前に止められた回（制限時間・再起動など）。 */
export const runFailureParts = ['intake', 'intake-blocked', 'organize', 'dedupe', 'current-draft', 'synthesis', 'ask', 'research', 'git', 'history', 'references', 'people', 'archive', 'stopped', 'interrupted'] as const;
export type RunFailurePart = typeof runFailureParts[number];
const failureSchema = z.object({ part: z.enum(runFailureParts), count: count.optional(), message: z.string().max(500).optional() }).strict();
export type RunFailure = z.infer<typeof failureSchema>;
const cycleSchema = z.object({
  /** 最後の回の結果。 */ status: z.enum(['ok', 'failed']), started_at: at,
  /** 最後に終わった回の終わりの時刻（失敗した回を含む。終わる前に止められた回は含まない）。 */ finished_at: at.nullable(),
  /** 最後に失敗なく終わった時刻。 */ ok_at: at.nullable(),
  /** 続けて失敗した回数（終わる前に止められた回を含む）。 */ failed_streak: count,
  /** 最後の回の失敗。 */ failures: z.array(failureSchema).max(runFailureParts.length),
  /** 最後の回の件数。 */ counts: z.object({ accepted: count, organized: count }).strict().nullable(),
}).strict();
const watchSchema = z.object({
  /** cycleの終わりに確かめたとき、見張りが動いていたか。 */ running: z.boolean(), checked_at: at,
  /** 受け付けた問い（記録に聞く）に、見張りが続けて答えるか。 */ answers: z.boolean(),
  /** 見張りが最後に受け付けた時刻。 */ accepted_at: at.nullable(),
}).strict();
export const runStatusSchema = z.object({
  schema_version: z.literal(1),
  /** 動いている本体の版。commitは更新ツールで入れた版だけにある。 */ core: z.object({ version: z.string().max(50), commit: z.string().regex(/^[a-f0-9]{40,64}$/).nullable() }).strict(),
  cycle: cycleSchema.nullable(), /** 見張りを使っていなければnull。 */ watch: watchSchema.nullable(),
}).strict();
export type RunStatus = z.infer<typeof runStatusSchema>;

let version: RunStatus['core'] | undefined;
/** 動いているコードの版。更新ツールで入れたruntimeには、取得元のcommitの記録がある。プロセスの間に置き換わっても、起動したときの版を示す。 */
async function coreVersion(): Promise<RunStatus['core']> {
  if (version) return version;
  const json = async (path: string): Promise<Record<string, unknown>> => { try { return JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8')) as Record<string, unknown>; } catch { return {}; } };
  const pkg = await json('../package.json'), release = await json('../../../.context-hub-release.json');
  return version = { version: typeof pkg.version === 'string' ? pkg.version.slice(0, 50) : '不明', commit: typeof release.commit === 'string' && /^[a-f0-9]{40,64}$/.test(release.commit) ? release.commit : null };
}
/** 動作状況を読む。ない・読めない（版が違う・書きかけ）ときはundefined（次の回が作り直す）。 */
export async function readRunStatus(vault: Vault): Promise<RunStatus | undefined> {
  try { const raw = await vault.read(runStatusPath); return raw === undefined ? undefined : runStatusSchema.parse(JSON.parse(raw)); } catch { return undefined; }
}
async function record(vault: Vault, cycle: (previous: RunStatus['cycle']) => RunStatus['cycle'], now: Date): Promise<void> {
  const write = async () => {
    const previous = await readRunStatus(vault), status: RunStatus = { schema_version: 1, core: await coreVersion(), cycle: cycle(previous?.cycle ?? null), watch: await inspectWatch(vault.config, now) };
    await vault.write(runStatusPath, JSON.stringify(runStatusSchema.parse(status), null, 2) + '\n');
  };
  try { await vault.withLock(write, 'writer', { waitMs: RECORD_LOCK_WAIT_MS }); }
  catch (error) {
    // 強制終了で残ったロックが、cycleの失敗の原因であることが多い。持ち主のいないロックのために、その失敗を知らせられなくならないようにする
    // （このファイルはcycleだけが書き、丸ごと置き換える）。
    if (error instanceof LockTimeoutError && !await vault.lockHeldAlive('writer')) await write(); else throw error;
  }
}

const runMarkSchema = z.object({ schema_version: z.literal(1), vault: z.string(), pid: z.number().int().positive(), started_at: at }).strict();
const runMarkPath = (config: HubConfig) => join(config.statePath, 'cycle-running.json');
/** Vaultの外（statePath）の控えを、途中の内容を残さずに書く。 */
export async function saveState(config: HubConfig, path: string, value: object): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await mkdir(config.statePath, { recursive: true, mode: 0o700 });
  await writeFile(temp, JSON.stringify(value) + '\n', { mode: 0o600 }); await rename(temp, path);
}
async function readRunMark(config: HubConfig): Promise<z.infer<typeof runMarkSchema> | undefined> {
  try { const mark = runMarkSchema.parse(JSON.parse(await readFile(runMarkPath(config), 'utf8'))); return mark.vault === config.vaultPath ? mark : undefined; } catch { return undefined; }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
/** cycleが始まった印を残す。前の回が終わる前に止められていれば（印が残り、動かしたプロセスがいない）、失敗した回として書く。 */
export async function markCycleStarted(vault: Vault, now = new Date()): Promise<void> {
  try {
    const mark = await readRunMark(vault.config);
    await saveState(vault.config, runMarkPath(vault.config), { schema_version: 1, vault: vault.config.vaultPath, pid: process.pid, started_at: now.toISOString() });
    if (mark && !alive(mark.pid)) await record(vault, previous => ({
      status: 'failed', started_at: mark.started_at, finished_at: previous?.finished_at ?? null, ok_at: previous?.ok_at ?? null,
      failed_streak: (previous?.failed_streak ?? 0) + 1, failures: [{ part: 'interrupted' }], counts: null,
    }), now);
  } catch { /* 状況の記録は補助なので、書けなくても処理は続ける。 */ }
}
/** cycleが終わったことと、その回の失敗を書く。 */
export async function markCycleFinished(vault: Vault, startedAt: Date, result: { failures: RunFailure[]; counts: { accepted: number; organized: number } | null }, now = new Date()): Promise<void> {
  try {
    // 重なった別の回（手動の実行など）の印は残す。
    const mark = await readRunMark(vault.config);
    if (mark?.pid === process.pid && mark.started_at === startedAt.toISOString()) await rm(runMarkPath(vault.config), { force: true });
    const failed = result.failures.length > 0;
    await record(vault, previous => ({
      status: failed ? 'failed' : 'ok', started_at: startedAt.toISOString(), finished_at: now.toISOString(), ok_at: failed ? previous?.ok_at ?? null : now.toISOString(),
      failed_streak: failed ? (previous?.failed_streak ?? 0) + 1 : 0, failures: result.failures, counts: result.counts,
    }), now);
  } catch { /* 上のとおり。 */ }
}

/**
 * 見張りの生存の記録。3秒ごとに見ている見張りがVaultへ書くと同期が増えるので、Vaultの外（statePath）へ書き、cycleが終わりに確かめて動作状況へ写す。
 */
const watchStateSchema = z.object({ schema_version: z.literal(1), vault: z.string(), seen_at: at, answers: z.boolean(), accepted_at: at.nullable() }).strict();
type WatchState = z.infer<typeof watchStateSchema>;
const watchStatePath = (config: HubConfig) => join(config.statePath, 'intake-watch.json');
async function readWatchState(config: HubConfig): Promise<WatchState | undefined> {
  try { const state = watchStateSchema.parse(JSON.parse(await readFile(watchStatePath(config), 'utf8'))); return state.vault === config.vaultPath ? state : undefined; } catch { return undefined; }
}
async function inspectWatch(config: HubConfig, now: Date): Promise<RunStatus['watch']> {
  const state = await readWatchState(config);
  if (!state) return null;
  return { running: now.getTime() - Date.parse(state.seen_at) <= WATCH_ALIVE_MS, checked_at: now.toISOString(), answers: state.answers, accepted_at: state.accepted_at };
}
/** 見張りが動いていることを残す。 */
export async function markWatchSeen(config: HubConfig, options: { answers: boolean; accepted?: boolean }, now = new Date()): Promise<void> {
  try {
    const previous = await readWatchState(config);
    await saveState(config, watchStatePath(config), { schema_version: 1, vault: config.vaultPath, seen_at: now.toISOString(), answers: options.answers, accepted_at: options.accepted ? now.toISOString() : previous?.accepted_at ?? null } satisfies WatchState);
  } catch { /* 上のとおり。 */ }
}
