import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { onExitSignal } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * 調べてまとめるに使うエージェント。OpenClawの`agent exec`で1回だけエージェントを動かし、Webを調べさせる。
 * - 使える道具は本体の設定（research.tools）で決める。既定はWeb検索（web_search）とページの取得（web_fetch）だけ。
 *   ブラウザ（browser）は設定で足したときだけ許す。シェル・ファイル・送信・記憶・自動化などの道具と、設定したMCPサーバーは名前で禁じる。
 * - 禁止は許可より強く、エージェントごとの道具の設定（agents.entries.<id>.tools）でも外せない。それでも禁じた道具が使われた記録があるか、
 *   道具の記録がない（使ったかどうか確かめられない）ときは、結果を使わずに失敗にする。
 * - エージェントには本人の記録を渡さない（Webの道具で外へ持ち出されないようにする）。記録との突き合わせは道具を持たないモデルで別に行う。
 * - 作業フォルダは空の一時フォルダにし、終わったら消す。プロンプトは標準入力で渡す（引数の長さの上限を受けない）。
 */
export const researchTools = ['web_search', 'web_fetch', 'browser'] as const;
export type ResearchTool = typeof researchTools[number];
export const researchToolsSchema = z.array(z.enum(researchTools)).min(1).max(researchTools.length).refine(v => new Set(v).size === v.length, '同じ道具を重ねて書けません');
/** 調べてまとめるの既定値。既定では無効で、有効にしても1回のcycleで1件、1日10件まで。 */
export const defaultResearch = (): NonNullable<HubConfig['research']> => ({ enabled: false, tools: ['web_search', 'web_fetch'], maxRecords: 10, timeoutSec: 600, maxPerCycle: 1, dailyLimit: 10 });

/**
 * 許した道具以外を止める設定の上書き（`--config-override`）。プロファイルをminimalにして許した道具だけを足し、
 * それ以外の道具のまとまりを禁じる。禁止は許可より強いので、許した道具を含むまとまり（group:web・group:ui・group:openclaw）は
 * まとまりでは禁じず、含まれる他の道具を名前で禁じる。
 * ブラウザはOpenClawに同梱のプラグインの道具なので、許すときはgroup:pluginsも禁じない（禁じるとブラウザごと消える）。ほかのプラグインの道具は
 * minimalのプロファイルで外れる（MCPサーバーはbundle-mcpで必ず禁じる）。エージェントごとの設定（agents.entries.<id>.tools）でプロファイルを広げている・
 * 道具を足しているときは外れないので、使った道具の記録の確かめ（parseAgentEnvelope）で結果を捨てる。
 */
export function researchToolPolicy(allowed: readonly ResearchTool[]): Record<string, unknown> {
  const allow = researchTools.filter(t => allowed.includes(t));
  const deny = [
    'group:runtime', 'group:fs', 'group:sessions', 'group:github', 'group:memory', 'group:automation', 'group:messaging', 'group:nodes', 'group:agents', 'group:media', 'bundle-mcp', ...(allow.includes('browser') ? [] : ['group:plugins']),
    'x_search', 'session_status', 'gateway', 'secrets', 'transcripts', 'github_read', 'cron', 'tts', 'pdf',
    'screen', 'theme', 'dashboard', 'terminal', 'portal', 'canvas', 'show_widget',
    ...researchTools.filter(t => !allow.includes(t)),
  ];
  return { tools: { profile: 'minimal', alsoAllow: allow, deny } };
}

export interface ResearchRun {
  /** エージェントの最後の応答。 */ final: string;
  /** 使った道具の名前（重複なし）。 */ tools: string[];
  /** 道具を使った回数。報告がなければnull。 */ toolCalls: number | null;
  model?: string; costUsd?: number;
}
export interface ResearchRunOptions { timeoutSec: number; tools: readonly ResearchTool[]; model?: string; thinking?: string }
export interface ResearchAgent { run(prompt: string, options: ResearchRunOptions): Promise<ResearchRun> }

/** エージェントの呼び出しの失敗。kindは記録に残す分類（本文やエラーの詳細は残さない）。 */
export const researchAgentFailures = ['timeout', 'spawn', 'exit', 'invalid-envelope', 'output-limit', 'tool-policy', 'agent-error', 'options'] as const;
export type ResearchAgentFailure = typeof researchAgentFailures[number];
export class ResearchAgentError extends Error {
  constructor(readonly kind: ResearchAgentFailure, readonly detail: string | null = null) { super(`research-agent:${kind}`); this.name = 'ResearchAgentError'; }
}

/** 標準出力の上限。最後の応答と統計だけなので、これを超えるのは想定外。 */
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
/** 終了を頼んでから、強制終了するまで待つ時間（OpenClawが一時状態を片付ける時間）。 */
const KILL_GRACE_MS = 15_000;
/** OpenClaw自身の時間切れの後、片付けと封筒の出力を待つ時間。 */
const EXIT_MARGIN_MS = 60_000;
const modelPart = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,99}$/;
const detailPattern = /^[a-z][a-z0-9_-]{0,39}$/;
const toolName = /^[A-Za-z0-9_.:-]{1,100}$/;

/**
 * `agent exec --json`の封筒を読む。成功でなければResearchAgentErrorを投げる。
 * 道具の記録（toolSummary.tools）は、時間切れ・失敗した回でも先に確かめる（禁じた道具が使われていれば、分類をtool-policyにする）。
 * 成功した回で道具の記録がない・読めないときも、使った道具を確かめられないのでtool-policyにする（道具を使わなかった回はcalls=0で分かる）。
 */
export function parseAgentEnvelope(raw: string, exitCode: number | null, allowed: readonly ResearchTool[]): ResearchRun {
  let envelope: unknown;
  try { envelope = JSON.parse(raw); } catch { throw new ResearchAgentError(exitCode === 2 ? 'timeout' : exitCode === 0 ? 'invalid-envelope' : 'exit'); }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new ResearchAgentError('invalid-envelope');
  const value = envelope as Record<string, unknown>;
  const error = value.error && typeof value.error === 'object' ? (value.error as Record<string, unknown>) : undefined;
  const detail = typeof error?.kind === 'string' && detailPattern.test(error.kind) ? error.kind : null;
  const summary = value.toolSummary && typeof value.toolSummary === 'object' && !Array.isArray(value.toolSummary) ? (value.toolSummary as Record<string, unknown>) : undefined;
  const calls = summary && typeof summary.calls === 'number' && Number.isSafeInteger(summary.calls) && summary.calls >= 0 ? summary.calls : null;
  let tools: string[] | null = null;
  if (summary && Array.isArray(summary.tools)) {
    if (summary.tools.some(t => typeof t !== 'string' || !toolName.test(t))) throw new ResearchAgentError('tool-policy', 'unreadable-tools');
    tools = [...new Set(summary.tools as string[])];
    if (tools.some(t => !(allowed as readonly string[]).includes(t))) throw new ResearchAgentError('tool-policy');
  } else if (calls === 0) tools = [];
  if (value.status === 'timeout' || exitCode === 2) throw new ResearchAgentError('timeout', detail);
  if (value.ok !== true || value.status !== 'ok' || exitCode !== 0) throw new ResearchAgentError(exitCode !== 0 && value.ok === true ? 'exit' : 'agent-error', detail);
  if (tools === null) throw new ResearchAgentError('tool-policy', 'no-tool-summary');
  let final = typeof value.final === 'string' ? value.final : '';
  if (!final.trim() && Array.isArray(value.payloads)) final = value.payloads.map(p => p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, string>).text : '').filter(Boolean).join('\n');
  if (!final.trim()) throw new ResearchAgentError('invalid-envelope');
  const { provider, model } = value;
  const reported = typeof provider === 'string' && typeof model === 'string' && modelPart.test(provider) && model.split('/').length <= 3 && model.split('/').every(p => modelPart.test(p)) ? `${provider}/${model}` : undefined;
  const cost = typeof value.costUsd === 'number' && Number.isFinite(value.costUsd) && value.costUsd >= 0 && value.costUsd < 10_000 ? value.costUsd : undefined;
  return { final, tools, toolCalls: calls, ...(reported ? { model: reported } : {}), ...(cost !== undefined ? { costUsd: cost } : {}) };
}

/** `agent exec`に渡す引数。プロンプトは標準入力で渡すので含めない。 */
export function agentExecArgs(cwd: string, options: ResearchRunOptions): string[] {
  const args = ['agent', 'exec', '--message-file', '-', '--json', '--cwd', cwd, '--timeout', String(Math.ceil(options.timeoutSec)), '--code-mode', 'direct',
    '--config-override', JSON.stringify(researchToolPolicy(options.tools))];
  if (options.model) args.push('--model', options.model);
  if (options.thinking) args.push('--thinking', options.thinking);
  return args;
}

/** 封筒を出し終えたのに終わらないとき、結果を受け取って終了を頼むまで待つ時間。OpenClawはブラウザを開いたままだと終わらないことがある。 */
const LINGER_MS = 10_000;
/** エージェントが終わった後、残ったブラウザが片付けて終わるのを待つ時間。過ぎたら強制終了する。 */
const GROUP_EXIT_MS = 5_000;
/** CLIが合図で終わるとき、グループが終わるのを待つ時間。 */
const EXIT_SIGNAL_WAIT_MS = 2_000;
/** 自分のプロセスグループで動かした子プロセス。OpenClawが起動したChromeも同じグループに入るので、まとめて止められる。 */
const grouped = new WeakSet<ChildProcess>();
/** 子プロセス（グループで動かしたときはグループ全体）へ合図を送る。既に終わっていれば何もしない。 */
function signalAgent(child: ChildProcess, signal: NodeJS.Signals): void {
  if (grouped.has(child) && child.pid !== undefined) { try { process.kill(-child.pid, signal); return; } catch { /* グループがもうない */ } }
  try { child.kill(signal); } catch { /* 既に終わっている */ }
}
/** 子プロセスのグループにまだ動いているものがあるか。グループで動かしていなければfalse。 */
function groupAlive(child: ChildProcess): boolean {
  if (!grouped.has(child) || child.pid === undefined) return false;
  try { process.kill(-child.pid, 0); return true; } catch { return false; }
}
/** 出力が封筒として読み終わる形になっていれば、OpenClawの終了コードに当たる値を返す（まだ途中ならundefined）。 */
function completedExitCode(raw: string): number | undefined {
  if (!raw.trimEnd().endsWith('}')) return undefined;
  try {
    const value = JSON.parse(raw) as { ok?: unknown; status?: unknown };
    if (typeof value.status !== 'string') return undefined;
    return value.status === 'timeout' ? 2 : value.ok === true && value.status === 'ok' ? 0 : 1;
  } catch { return undefined; }
}

/** 動いているエージェントの子プロセスと作業フォルダ。CLIが合図（SIGTERMなど）で終わるとき、止めて消す。 */
const running = new Map<ChildProcess, string>();
let hooked = false;
function track(child: ChildProcess, cwd: string): () => void {
  if (!hooked) {
    hooked = true;
    onExitSignal(() => {
      for (const proc of running.keys()) signalAgent(proc, 'SIGTERM');
      // この後すぐにCLIが終わるので、ブラウザを含むグループが終わるのを短く待ち、残れば強制終了する（合図の処理の中なので同期で待つ）。
      const until = Date.now() + EXIT_SIGNAL_WAIT_MS, pause = new Int32Array(new SharedArrayBuffer(4));
      while (Date.now() < until && [...running.keys()].some(groupAlive)) Atomics.wait(pause, 0, 0, 50);
      for (const [proc, dir] of running) {
        if (groupAlive(proc)) signalAgent(proc, 'SIGKILL');
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 片付けられない一時フォルダは残る */ }
      }
      running.clear();
    });
  }
  running.set(child, cwd);
  return () => { running.delete(child); };
}

export interface OpenClawResearchAgentOptions {
  /** 終了を頼んでから強制終了するまで待つ時間（ミリ秒）。 */ killGraceMs?: number;
  /** OpenClaw自身の時間切れの後、封筒の出力を待つ時間（ミリ秒）。 */ exitMarginMs?: number;
  /** 封筒を出し終えてから、終わるのを待つ時間（ミリ秒）。 */ lingerMs?: number;
  /** エージェントが終わった後、残ったブラウザが終わるのを待つ時間（ミリ秒）。 */ groupExitMs?: number;
}
export class OpenClawResearchAgent implements ResearchAgent {
  private readonly killGraceMs: number;
  private readonly exitMarginMs: number;
  private readonly lingerMs: number;
  private readonly groupExitMs: number;
  constructor(private readonly executable: string, options: OpenClawResearchAgentOptions = {}) {
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.exitMarginMs = options.exitMarginMs ?? EXIT_MARGIN_MS;
    this.lingerMs = options.lingerMs ?? LINGER_MS;
    this.groupExitMs = options.groupExitMs ?? GROUP_EXIT_MS;
  }
  async run(prompt: string, options: ResearchRunOptions): Promise<ResearchRun> {
    if (!Number.isFinite(options.timeoutSec) || options.timeoutSec < 1 || options.timeoutSec > 3600 || !options.tools.length) throw new ResearchAgentError('options');
    const cwd = await mkdtemp(join(tmpdir(), 'context-hub-research-'));
    // 子プロセスが終わってから（強制終了を含む）作業フォルダを消す。
    try { return await this.exec(prompt, cwd, options); }
    finally { await rm(cwd, { recursive: true, force: true }).catch(() => undefined); }
  }
  private exec(prompt: string, cwd: string, options: ResearchRunOptions): Promise<ResearchRun> {
    return new Promise<ResearchRun>((resolve, reject) => {
      let child: ChildProcess;
      // 本文をシェルへ渡さず、stdout/stderrの生データを例外やログへ出さない。
      // ブラウザを許すときは自分のプロセスグループで動かし、OpenClawが残したChromeも最後に止められるようにする（Windowsにはグループがない）。
      const group = options.tools.includes('browser') && process.platform !== 'win32';
      try { child = spawn(this.executable, agentExecArgs(cwd, options), { shell: false, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: group }); }
      catch { reject(new ResearchAgentError('spawn')); return; }
      if (group) grouped.add(child);
      const untrack = track(child, cwd);
      const chunks: Buffer[] = [];
      let bytes = 0, failure: ResearchAgentError | undefined, killTimer: ReturnType<typeof setTimeout> | undefined, lingerTimer: ReturnType<typeof setTimeout> | undefined, envelopeCode: number | undefined, completed: number | undefined, settled = false;
      const settle = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); if (killTimer) clearTimeout(killTimer); if (lingerTimer) clearTimeout(lingerTimer); if (group) signalAgent(child, 'SIGKILL'); untrack(); fn(); };
      const parse = (code: number | null) => {
        try { const run = parseAgentEnvelope(Buffer.concat(chunks).toString('utf8'), code, options.tools); return () => resolve(run); }
        catch (error) { return () => reject(error); }
      };
      // 止めると決めたら、終了を頼み、猶予の後に強制終了する。結果は子プロセスが終わってから返す（終わらなければ猶予の後に返す）。
      const stop = (finish: () => void) => {
        clearTimeout(timer);
        signalAgent(child, 'SIGTERM');
        killTimer = setTimeout(() => {
          signalAgent(child, 'SIGKILL');
          killTimer = setTimeout(() => settle(finish), 1_000);
        }, this.killGraceMs);
      };
      // 封筒を出し終えたのに終わらない。もう終わっていて孫プロセスが出力を握っているだけなら、本当の終了コードで読む。
      const complete = (code: number) => {
        if (failure || completed !== undefined || settled) return;
        completed = child.exitCode ?? code;
        const result = completed;
        stop(() => parse(result)());
      };
      const abort = (kind: ResearchAgentFailure) => {
        if (failure || completed !== undefined || settled) return;
        failure = new ResearchAgentError(kind);
        stop(() => reject(failure));
      };
      // OpenClaw自身の時間切れ（--timeout）の後に片付けと封筒の出力を待つ分だけ、こちらの期限を延ばす。
      const timer = setTimeout(() => envelopeCode === undefined ? abort('timeout') : complete(envelopeCode), options.timeoutSec * 1000 + this.exitMarginMs);
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure || completed !== undefined) return;
        bytes += chunk.length;
        if (bytes > MAX_STDOUT_BYTES) return abort('output-limit');
        chunks.push(chunk);
        if (lingerTimer) clearTimeout(lingerTimer);
        // 封筒を出し終えたのに終わらなければ、払った結果を時間切れで捨てずに受け取り、終了を頼む。
        const code = envelopeCode = completedExitCode(Buffer.concat(chunks).toString('utf8'));
        lingerTimer = code === undefined ? undefined : setTimeout(() => complete(code), this.lingerMs);
      });
      // 診断の出力は読み捨てる（止めると子プロセスが書き込みで詰まる）。
      child.stderr!.on('data', () => undefined);
      child.stdin!.on('error', () => undefined);
      child.once('error', () => { if (!failure) failure = new ResearchAgentError('spawn'); settle(() => reject(failure)); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (lingerTimer) clearTimeout(lingerTimer);
        const finish = failure ? () => reject(failure) : parse(completed ?? code);
        // OpenClawが残したブラウザには終了を頼み、片付けて終わるのを待つ。残ればsettleで強制終了する。
        if (!groupAlive(child)) return settle(finish);
        signalAgent(child, 'SIGTERM');
        const until = Date.now() + this.groupExitMs;
        const wait = () => { if (!groupAlive(child) || Date.now() >= until) settle(finish); else setTimeout(wait, 50); };
        wait();
      });
      child.stdin!.end(prompt, 'utf8');
    });
  }
}

/** 試験用・モックの設定で使うエージェント。Webは調べず、依頼から決まった形の下書きを返す（記録は渡されない）。 */
export class MockResearchAgent implements ResearchAgent {
  async run(prompt: string, _options: ResearchRunOptions): Promise<ResearchRun> {
    const marker = '\n入力データ(JSON):\n', at = prompt.lastIndexOf(marker);
    const data = at >= 0 ? JSON.parse(prompt.slice(at + marker.length)) as { question?: string } : {};
    const question = data.question ?? '';
    const report = [`## 調べたこと`, `- ${[...question].slice(0, 80).join('')}（試験用の応答。Webは調べていません）`].join('\n');
    return { final: JSON.stringify({ title: [...question].slice(0, 30).join(''), report, web_sources: [] }), tools: [], toolCalls: 0, model: 'mock' };
  }
}
