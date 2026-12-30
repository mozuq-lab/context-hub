import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { Vault } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * 本体の動作状況（派生。アプリが読む）。定期実行（cycle）がいつ始まり、いつ終わり、どこで失敗したかと、受付の見張りが動いているか、
 * 動いている本体の版を1つのファイルに示す。依頼やメモの本文・パスは書かない。書けなくても、本体の処理は止めない。
 * cycleは始めにも書く。終わりを書けずに止められた回（制限時間・再起動）は、runningのまま古いstarted_atが残る。
 */
export const runStatusPath = '90_system/run-status.json';
/** 見張りが生存の記録を書く間隔と、動いているとみなす古さの上限。 */
export const WATCH_SEEN_INTERVAL_MS = 60_000;
const WATCH_ALIVE_MS = 5 * 60_000;
const at = z.string().datetime({ offset: true }), count = z.number().int().min(0);
/** 失敗した部分。stoppedは、cycle全体が途中のエラーで止まった回（messageに利用者向けの文）。 */
export const runFailureParts = ['intake', 'intake-blocked', 'organize', 'dedupe', 'synthesis', 'ask', 'research', 'git', 'history', 'references', 'people', 'archive', 'stopped'] as const;
export type RunFailurePart = typeof runFailureParts[number];
const failureSchema = z.object({ part: z.enum(runFailureParts), count: count.optional(), message: z.string().max(500).optional() }).strict();
export type RunFailure = z.infer<typeof failureSchema>;
const cycleSchema = z.object({
  status: z.enum(['running', 'ok', 'failed']), started_at: at,
  /** 最後に終わった回の終わりの時刻（失敗した回を含む）。 */ finished_at: at.nullable(),
  /** 最後に失敗なく終わった時刻。 */ ok_at: at.nullable(),
  /** 続けて失敗した回数（途中で止められた回を含む）。 */ failed_streak: count,
  /** 最後に終わった回の失敗。 */ failures: z.array(failureSchema).max(runFailureParts.length),
  /** 最後に終わった回の件数。 */ counts: z.object({ accepted: count, organized: count }).strict().nullable(),
}).strict();
const watchSchema = z.object({
  /** 最後に確かめたとき、見張りが動いていたか。 */ running: z.boolean(), checked_at: at,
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
async function update(vault: Vault, change: (previous: RunStatus) => Partial<RunStatus> | Promise<Partial<RunStatus>>): Promise<void> {
  try {
    const core = await coreVersion();
    await vault.withLock(async () => {
      const previous = await readRunStatus(vault) ?? { schema_version: 1 as const, core, cycle: null, watch: null };
      await vault.write(runStatusPath, JSON.stringify(runStatusSchema.parse({ ...previous, ...await change(previous), core }), null, 2) + '\n');
    });
  } catch { /* 状況の記録は補助なので、書けなくても処理は続ける（次の回に書き直す）。 */ }
}

/** cycleが始まったことを書く。 */
export async function markCycleStarted(vault: Vault, now = new Date()): Promise<void> {
  await update(vault, ({ cycle }) => ({ cycle: {
    status: 'running', started_at: now.toISOString(), finished_at: cycle?.finished_at ?? null, ok_at: cycle?.ok_at ?? null,
    // 前の回が終わりを書かずに止まっていれば、失敗した回に数える。
    failed_streak: (cycle?.failed_streak ?? 0) + (cycle?.status === 'running' ? 1 : 0), failures: cycle?.failures ?? [], counts: cycle?.counts ?? null,
  } }));
}
/** cycleが終わったことと、その回の失敗を書く。 */
export async function markCycleFinished(vault: Vault, startedAt: Date, result: { failures: RunFailure[]; counts: { accepted: number; organized: number } | null }, now = new Date()): Promise<void> {
  const failed = result.failures.length > 0;
  await update(vault, async ({ cycle }) => ({
    cycle: {
      status: failed ? 'failed' : 'ok', started_at: startedAt.toISOString(), finished_at: now.toISOString(), ok_at: failed ? cycle?.ok_at ?? null : now.toISOString(),
      failed_streak: failed ? (cycle?.failed_streak ?? 0) + 1 : 0, failures: result.failures, counts: result.counts,
    },
    watch: await inspectWatch(vault, now),
  }));
}

/**
 * 見張りの生存の記録。3秒ごとに見ている見張りがVaultへ書くと同期が増えるので、Vaultの外（statePath）へ書き、
 * cycleが終わりに確かめて動作状況へ写す。見張り自身がVaultの動作状況を書くのは、受け付けた回だけ。
 */
const watchStateSchema = z.object({ schema_version: z.literal(1), vault: z.string(), seen_at: at, answers: z.boolean(), accepted_at: at.nullable() }).strict();
type WatchState = z.infer<typeof watchStateSchema>;
const watchStatePath = (config: HubConfig) => join(config.statePath, 'intake-watch.json');
async function readWatchState(config: HubConfig): Promise<WatchState | undefined> {
  try { const state = watchStateSchema.parse(JSON.parse(await readFile(watchStatePath(config), 'utf8'))); return state.vault === config.vaultPath ? state : undefined; } catch { return undefined; }
}
async function inspectWatch(vault: Vault, now: Date): Promise<RunStatus['watch']> {
  const state = await readWatchState(vault.config);
  if (!state) return null;
  return { running: now.getTime() - Date.parse(state.seen_at) <= WATCH_ALIVE_MS, checked_at: now.toISOString(), answers: state.answers, accepted_at: state.accepted_at };
}
/** 見張りが動いていることを残す。受け付けた回は、Vaultの動作状況にも書く（HOMEも書き直した回なので、同期の回数は増えない）。 */
export async function markWatchSeen(config: HubConfig, options: { answers: boolean; accepted?: boolean }, now = new Date()): Promise<void> {
  try {
    const previous = await readWatchState(config), path = watchStatePath(config), temp = `${path}.${process.pid}.tmp`;
    const state: WatchState = { schema_version: 1, vault: config.vaultPath, seen_at: now.toISOString(), answers: options.answers, accepted_at: options.accepted ? now.toISOString() : previous?.accepted_at ?? null };
    await mkdir(config.statePath, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(state) + '\n', { mode: 0o600 }); await rename(temp, path);
  } catch { return; }
  if (options.accepted) { const vault = new Vault(config); await update(vault, async () => ({ watch: await inspectWatch(vault, now) })); }
}
