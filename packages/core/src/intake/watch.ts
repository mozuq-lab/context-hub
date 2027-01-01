import { readWorkRefusal } from '../work/refusals.js';
import { lstat } from 'node:fs/promises';
import { hash, LockTimeoutError, Vault, waitingForLocks } from '../storage.js';
import { ingest, intakePaths } from '../intake.js';
import { rebuildDashboard } from '../dashboard.js';
import { userFacingError } from '../error-message.js';
import type { HubConfig, LlmClient } from '../types.js';
import { answerPending, askDir, askPath, askRecordSchema } from '../ask.js';
import { attachmentTransportPath } from '../attachments.js';
import { ackPath } from './paths.js';
import { WATCH_SEEN_INTERVAL_MS, markWatchSeen } from '../run-status.js';

/** 最後の依頼が届いてから受け付けるまでの待ち時間。アプリの「取り消す」（12秒）より長くする。 */
export const INTAKE_SETTLE_MS = 20_000;
/** 受付フォルダーを見る間隔。 */
export const INTAKE_POLL_MS = 3_000;
/** 受け付けられなかった（添えたファイルの到着待ち・ロックの混雑）依頼を試し直す間隔の上限。その間もcycleの受付は続く。 */
const RETRY_MAX_MS = 600_000;
const HOME_RETRY_MS = 60_000;
/** cycleなどが整理用ロックを使っていて答えられなかった問いを見直す間隔と、続けて答えるときに間を空ける時間（待っているcycleに先を譲る）。 */
const ANSWER_RETRY_MS = 60_000;
const ANSWER_PAUSE_MS = 1_000;

/** 1回の受付の結果。件数だけを持ち、依頼の中身は持たない。 */
export interface IntakeWatchRun {
  accepted: number; rejected: number; conflicts: number; deferred: number;
  /** HOMEを作り直したか。failedは後で試し直す。 */ home: 'written' | 'unchanged' | 'failed';
  /** 知らせる失敗（利用者向けの文）。 */ problem?: string;
}
/** 受け付けた問い（記録に聞く）に答えた結果。件数だけを持つ。 */
export interface AnswerRun { answered: number; failed: number; /** 知らせる失敗（利用者向けの文）。 */ problem?: string }
interface Waiting { /** 依頼と、添えたファイル（Input/files）の大きさと更新時刻。添えたファイルが遅れて届いたときも、届いたものとして待ち直す。 */ signature: string; /** 中身が最後に変わった（届いた）時刻。 */ changedAt: number; tries: number; retryAt: number }

/**
 * 受付フォルダー（Input）の見張り。届いた依頼が落ち着いたら、受付とHOMEの作り直しだけを行う（受付ではモデルを呼ばない）。
 * answerを渡したときだけ、受け付けた後に答え待ちの問い（記録に聞く）へ続けて答える。答えている間も受付は続ける。
 * フォルダーの通知ではなく一覧の読み直しで見る（同期の一時ファイルからの置き換えや、通知の取りこぼしに左右されないため）。
 * 起動の前から残っている依頼も、受け付けていなければ届いたものとして扱う。失敗した依頼の再試行はcycleに任せる。
 */
export class IntakeWatcher {
  private readonly handled = new Set<string>();
  private readonly waiting = new Map<string, Waiting>();
  private home: { due: boolean; retryAt: number } = { due: false, retryAt: 0 };
  /** 答え待ちを見る時刻。起動した時と、受け付けた後に見る。 */ private answerAt: number | undefined;
  private answering: Promise<void> | undefined;
  /** ロックが空かず答えられなかった。次に見た時刻から数えて試し直す。 */ private yielded = false;
  private answerProblem: string | undefined;
  constructor(private readonly load: () => Promise<HubConfig>, private readonly settleMs = INTAKE_SETTLE_MS, private readonly answer?: { client: (config: HubConfig) => LlmClient; onRun?: (run: AnswerRun) => void }) { if (answer) this.answerAt = 0; }
  /** 動いている答えが終わるのを待つ。 */
  async idle(): Promise<void> { await this.answering; }

  /** 1回見る。nowは単調に増える時刻（ミリ秒）。受付かHOMEの作り直しをした回だけ結果を返す。 */
  async tick(now: number): Promise<IntakeWatchRun | undefined> {
    // 設定（伏せ字の規則など）の変更に起動し直さず従うため、毎回読む。
    const config = await this.load(), vault = new Vault(config);
    await this.scan(vault, now);
    const fresh = [...this.waiting].filter(([, w]) => w.tries === 0), settled = fresh.every(([, w]) => now - w.changedAt >= this.settleMs);
    // 続けて操作している間は受け付けず、最後の1件から待つ（取り消せる時間を残し、HOMEの作り直しも1回にまとめる）。
    const ready = settled ? [...fresh, ...[...this.waiting].filter(([, w]) => w.tries > 0 && now >= w.retryAt)].map(([path]) => path) : [];
    const run = ready.length || (settled && this.home.due && now >= this.home.retryAt) ? await waitingForLocks(() => this.run(config, vault, ready, now)) : undefined;
    this.answerPending(config, vault, now);
    return run;
  }

  private async scan(vault: Vault, now: number): Promise<void> {
    const present = new Set(await intakePaths(vault));
    for (const path of this.handled) if (!present.has(path)) this.handled.delete(path);
    for (const path of this.waiting.keys()) if (!present.has(path)) this.waiting.delete(path);
    for (const path of present) {
      if (this.handled.has(path)) continue;
      let signature: string;
      try { signature = await signatureOf(vault, path); if (requestId(path)) signature += ` ${await signatureOf(vault, attachmentTransportPath(requestId(path)!)).catch(() => 'none')}`; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.waiting.delete(path); continue; }
        // symlinkなど、受付が形式の誤りとして記録するもの。
        signature = 'unreadable';
      }
      const known = this.waiting.get(path);
      if (known) { if (known.signature !== signature) this.waiting.set(path, { signature, changedAt: now, tries: 0, retryAt: 0 }); }
      else if (await answered(vault, path)) this.handled.add(path);
      else this.waiting.set(path, { signature, changedAt: now, tries: 0, retryAt: 0 });
    }
  }

  /**
   * 答え待ちの問いに、受付を止めずに答える。1件ごとに整理用ロックを放し、ほかの処理（cycleなど）が使っていれば待たずに譲る
   * （待っていると、cycleが次の処理へ移る間に割り込み、cycleを何度も待たせるため）。1つの問いを試すのは1回だけで、残りはcycleに任せる。
   */
  private answerPending(config: HubConfig, vault: Vault, now: number): void {
    const answer = this.answer;
    if (!answer || this.answering) return;
    if (this.yielded) { this.yielded = false; this.answerAt ??= now + ANSWER_RETRY_MS; }
    if (this.answerAt === undefined || now < this.answerAt) return;
    this.answerAt = undefined;
    if (!config.ask.enabled) return;
    this.answering = (async () => {
      const run: AnswerRun = { answered: 0, failed: 0 };
      try {
        while (await hasPendingAsk(vault)) {
          if (await vault.locked('organize')) { this.yielded = true; break; }
          const result = await answerPending(config, answer.client(config), { once: true });
          run.answered += result.answered; run.failed += result.failed;
          // モデルを呼べない・1日の上限に達した・答え待ちが減らないときは、残りをcycleに任せる。
          if (result.unavailable) run.problem = 'OpenClawを呼び出せないため、問いにはcycleが答えます（見張りのPATHとGatewayの状態を確かめてください）';
          if (!result.waiting || result.limited || !(result.answered + result.failed)) break;
          await new Promise(done => setTimeout(done, ANSWER_PAUSE_MS));
        }
      } catch (error) {
        if (error instanceof LockTimeoutError) this.yielded = true; else run.problem = userFacingError(error);
      } finally { this.answering = undefined; }
      // 同じ失敗が続くだけの回は、知らせを繰り返さない。
      if (run.answered || run.failed || (run.problem && run.problem !== this.answerProblem)) answer.onRun?.(run);
      if (run.answered || run.failed || run.problem) this.answerProblem = run.problem;
    })();
  }

  private async run(config: HubConfig, vault: Vault, ready: string[], now: number): Promise<IntakeWatchRun> {
    const run: IntakeWatchRun = { accepted: 0, rejected: 0, conflicts: 0, deferred: 0, home: 'unchanged' }, problems: string[] = [];
    if (ready.length) {
      try {
        // 1回の受付の上限（organize.maxItemsPerRun）を超えた分も、受け付けられる間は続ける。
        for (;;) {
          const result = await ingest(config, { paths: new Set(ready) });
          run.accepted += result.accepted; run.rejected += result.rejected; run.conflicts = result.conflicts.length; run.deferred = result.deferred;
          if (result.blocked) problems.push(new LockTimeoutError('intake').message);
          if (!result.accepted || !result.deferred) break;
        }
      } catch (error) { problems.push(userFacingError(error)); }
      for (const path of ready) {
        const entry = this.waiting.get(path)!;
        if (await answered(vault, path)) {
          // 待っている間にcycleが受け付けた依頼も数える（cycleがHOMEを作るのは、整理が終わった後になるため）。
          this.waiting.delete(path); this.handled.add(path); this.home = { due: true, retryAt: 0 }; if (this.answer) this.answerAt = now;
        } else {
          entry.tries++;
          entry.retryAt = now + Math.min(this.settleMs * 2 ** Math.min(entry.tries, 10), RETRY_MAX_MS);
        }
      }
    }
    if (this.home.due && now >= this.home.retryAt) {
      try { const written = await rebuildDashboard(config); this.home = { due: false, retryAt: 0 }; run.home = 'written'; if (written.conflict) problems.push('HOME.mdが手で変更されているため、作り直しを退避しました。ctx conflict listで確認してください'); }
      catch (error) { this.home = { due: true, retryAt: now + HOME_RETRY_MS }; run.home = 'failed'; problems.push(error instanceof LockTimeoutError ? error.message : userFacingError(error)); }
    }
    if (problems.length) run.problem = problems.join(' / ');
    return run;
  }
}

/** まだ試していない答え待ちの問いがあるか。読めない記録は、cycleとdoctorが示すので数えない。 */
async function hasPendingAsk(vault: Vault): Promise<boolean> {
  for (const path of await vault.files(askDir)) {
    try { const record = askRecordSchema.parse(JSON.parse((await vault.read(path))!)); if (record.status === 'pending' && record.attempts === 0 && path === askPath(record.id)) return true; } catch { /* 数えない。 */ }
  }
  return false;
}
/** 受付ファイルの受付ID。名前の形が違えばundefined。 */
const requestId = (path: string) => /^Input\/(REQ-[A-Za-z0-9]{32})\.md$/.exec(path)?.[1];
async function signatureOf(vault: Vault, path: string): Promise<string> { const info = await lstat(await vault.path(path)); return `${info.ino}:${info.size}:${info.mtimeMs}`; }
/** 受け付けたか、断った・失敗したと記録した依頼か（失敗の再試行はcycleが行う）。 */
async function answered(vault: Vault, path: string): Promise<boolean> {
  const id = requestId(path);
  if ((id && await vault.exists(ackPath(id))) || await vault.exists(`90_system/intake-errors/${hash(path)}.json`)) return true;
  const refused = await readWorkRefusal(vault, path).catch(() => undefined);
  if (!refused) return false;
  const current = await vault.readBytes(path, vault.config.capture.maxInputChars * 4 + 8192).catch(() => undefined);
  return !!current && hash(current.toString('utf8')) === refused.request_hash;
}

export interface IntakeWatchOptions {
  settleMs?: number; pollMs?: number;
  /** 受付かHOMEの作り直しをした回の結果。 */ onRun?: (run: IntakeWatchRun) => void;
  /** 見張り自体の失敗（フォルダーを読めないなど）。続けて同じ文なら1回だけ呼ぶ。 */ onProblem?: (message: string) => void;
  /** 受け付けた後に、答え待ちの問いへ続けて答えるときに使うモデル。省くと答えず、cycleに任せる。 */ answerClient?: (config: HubConfig) => LlmClient;
  /** 問いに答えた回の結果。 */ onAnswer?: (run: AnswerRun) => void;
  signal?: AbortSignal;
}
/** 見張りを続ける。1回の失敗（同期中のフォルダーの異常・設定の書きかけなど）では止めず、次の回に見直す。 */
export async function watchIntake(load: () => Promise<HubConfig>, options: IntakeWatchOptions = {}): Promise<void> {
  const watcher = new IntakeWatcher(load, options.settleMs ?? INTAKE_SETTLE_MS, options.answerClient ? { client: options.answerClient, ...(options.onAnswer ? { onRun: options.onAnswer } : {}) } : undefined), pollMs = options.pollMs ?? INTAKE_POLL_MS;
  let last: string | undefined, seenAt: number | undefined;
  while (!options.signal?.aborted) {
    try {
      const run = await watcher.tick(performance.now());
      // 同じ失敗が続くだけの回は、知らせを繰り返さない（常駐のログを埋めないため）。
      if (run && (run.accepted || run.rejected || run.home === 'written' || run.problem === undefined || run.problem !== last)) options.onRun?.(run);
      if (run) last = run.problem;
      // 動作状況のために、動いていることを残す。残せなくても、受付の結果と見張りには影響させない。
      const accepted = !!(run?.accepted || run?.rejected);
      if (accepted || seenAt === undefined || performance.now() - seenAt >= WATCH_SEEN_INTERVAL_MS) {
        seenAt = performance.now();
        try { const config = await load(); await markWatchSeen(config, { answers: options.answerClient !== undefined && config.ask.enabled, accepted }); } catch { /* 次の回に残す。 */ }
      }
    }
    catch (error) { const message = userFacingError(error); if (message !== last) options.onProblem?.(message); last = message; }
    await new Promise<void>(done => {
      const finish = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', finish); done(); };
      const timer = setTimeout(finish, pollMs);
      options.signal?.addEventListener('abort', finish, { once: true });
    });
  }
  await watcher.idle();
}
