import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { HubConfig } from './types.js';

/**
 * 調べてまとめるに使うエージェント。OpenClawの`agent exec`で1回だけエージェントを動かし、Webを調べさせる。
 * - 使える道具は本体の設定（research.tools）で決める。既定はWeb検索（web_search）とページの取得（web_fetch）だけ。
 *   ブラウザ（browser）は設定で足したときだけ許す。シェル・ファイル・送信・記憶・自動化などの道具はすべて禁じる。
 * - 禁じた道具が使われた記録があれば（OpenClawの設定で上書きされた場合など）、結果を使わずに失敗にする。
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
 */
export function researchToolPolicy(allowed: readonly ResearchTool[]): Record<string, unknown> {
  const allow = researchTools.filter(t => allowed.includes(t));
  const deny = [
    'group:runtime', 'group:fs', 'group:sessions', 'group:github', 'group:memory', 'group:automation', 'group:messaging', 'group:nodes', 'group:agents', 'group:media', 'group:plugins',
    'x_search', 'session_status', 'gateway', 'secrets', 'transcripts',
    'screen', 'theme', 'dashboard', 'terminal', 'portal', 'canvas', 'show_widget',
    ...researchTools.filter(t => !allow.includes(t)),
  ];
  return { tools: { profile: 'minimal', alsoAllow: allow, deny } };
}

export interface ResearchRun {
  /** エージェントの最後の応答。 */ final: string;
  /** 使った道具の名前。OpenClawが報告しなかったときはnull（使ったかどうか分からない）。 */ tools: string[] | null;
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
const modelPart = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,99}$/;
const detailPattern = /^[a-z][a-z0-9_-]{0,39}$/;
const toolName = /^[A-Za-z0-9_.:-]{1,100}$/;

/** `agent exec --json`の封筒を読む。成功でなければResearchAgentErrorを投げる。 */
export function parseAgentEnvelope(raw: string, exitCode: number | null, allowed: readonly ResearchTool[]): ResearchRun {
  let envelope: unknown;
  try { envelope = JSON.parse(raw); } catch { throw new ResearchAgentError(exitCode === 2 ? 'timeout' : exitCode === 0 ? 'invalid-envelope' : 'exit'); }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new ResearchAgentError('invalid-envelope');
  const value = envelope as Record<string, unknown>;
  const error = value.error && typeof value.error === 'object' ? (value.error as Record<string, unknown>) : undefined;
  const detail = typeof error?.kind === 'string' && detailPattern.test(error.kind) ? error.kind : null;
  if (value.status === 'timeout' || exitCode === 2) throw new ResearchAgentError('timeout', detail);
  // 道具の記録は、失敗した回でも確かめる（禁じた道具が使われていれば、失敗の分類をそちらにする）。
  const summary = value.toolSummary && typeof value.toolSummary === 'object' ? (value.toolSummary as Record<string, unknown>) : undefined;
  let tools: string[] | null = null;
  if (summary && Array.isArray(summary.tools)) {
    tools = [...new Set(summary.tools.filter((t): t is string => typeof t === 'string' && toolName.test(t)))];
    if (summary.tools.length !== summary.tools.filter(t => typeof t === 'string' && toolName.test(t)).length || tools.some(t => !(allowed as readonly string[]).includes(t))) throw new ResearchAgentError('tool-policy');
  }
  if (value.ok !== true || value.status !== 'ok' || exitCode !== 0) throw new ResearchAgentError(exitCode !== 0 && value.ok === true ? 'exit' : 'agent-error', detail);
  let final = typeof value.final === 'string' ? value.final : '';
  if (!final.trim() && Array.isArray(value.payloads)) final = value.payloads.map(p => p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, string>).text : '').filter(Boolean).join('\n');
  if (!final.trim()) throw new ResearchAgentError('invalid-envelope');
  const calls = summary && typeof summary.calls === 'number' && Number.isSafeInteger(summary.calls) && summary.calls >= 0 ? summary.calls : null;
  const { provider, model } = value;
  const reported = typeof provider === 'string' && typeof model === 'string' && modelPart.test(provider) && model.split('/').length <= 3 && model.split('/').every(p => modelPart.test(p)) ? `${provider}/${model}` : undefined;
  const cost = typeof value.costUsd === 'number' && Number.isFinite(value.costUsd) && value.costUsd >= 0 && value.costUsd < 10_000 ? value.costUsd : undefined;
  return { final, tools, toolCalls: tools === null ? null : calls, ...(reported ? { model: reported } : {}), ...(cost !== undefined ? { costUsd: cost } : {}) };
}

/** `agent exec`に渡す引数。プロンプトは標準入力で渡すので含めない。 */
export function agentExecArgs(cwd: string, options: ResearchRunOptions): string[] {
  const args = ['agent', 'exec', '--message-file', '-', '--json', '--cwd', cwd, '--timeout', String(Math.ceil(options.timeoutSec)), '--code-mode', 'direct',
    '--config-override', JSON.stringify(researchToolPolicy(options.tools))];
  if (options.model) args.push('--model', options.model);
  if (options.thinking) args.push('--thinking', options.thinking);
  return args;
}

export class OpenClawResearchAgent implements ResearchAgent {
  constructor(private readonly executable: string) {}
  async run(prompt: string, options: ResearchRunOptions): Promise<ResearchRun> {
    if (!Number.isFinite(options.timeoutSec) || options.timeoutSec < 1 || options.timeoutSec > 3600 || !options.tools.length) throw new ResearchAgentError('options');
    const cwd = await mkdtemp(join(tmpdir(), 'context-hub-research-'));
    try { return await this.exec(prompt, cwd, options); }
    finally { await rm(cwd, { recursive: true, force: true }).catch(() => undefined); }
  }
  private exec(prompt: string, cwd: string, options: ResearchRunOptions): Promise<ResearchRun> {
    return new Promise<ResearchRun>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      // 本文をシェルへ渡さず、stdout/stderrの生データを例外やログへ出さない。
      try { child = spawn(this.executable, agentExecArgs(cwd, options), { shell: false, cwd, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { reject(new ResearchAgentError('spawn')); return; }
      const chunks: Buffer[] = [];
      let bytes = 0, finished = false, killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
        killTimer.unref?.();
      };
      const abort = (kind: ResearchAgentFailure) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        stop();
        reject(new ResearchAgentError(kind));
      };
      // OpenClaw自身の時間切れ（--timeout）の後に片付けと封筒の出力を待つ分だけ、こちらの期限を延ばす。
      const timer = setTimeout(() => abort('timeout'), options.timeoutSec * 1000 + 60_000);
      child.stdout!.on('data', (chunk: Buffer) => {
        if (finished) return;
        bytes += chunk.length;
        if (bytes > MAX_STDOUT_BYTES) return abort('output-limit');
        chunks.push(chunk);
      });
      // 診断の出力は読み捨てる（止めると子プロセスが書き込みで詰まる）。
      child.stderr!.on('data', () => undefined);
      child.stdin!.on('error', () => undefined);
      child.once('error', () => abort('spawn'));
      child.once('close', (code) => {
        if (killTimer) clearTimeout(killTimer);
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try { resolve(parseAgentEnvelope(Buffer.concat(chunks).toString('utf8'), code, options.tools)); }
        catch (error) { reject(error); }
      });
      child.stdin!.end(prompt, 'utf8');
    });
  }
}

/** 試験用・モックの設定で使うエージェント。Webは調べず、渡した記録だけから決まった形の資料を返す。 */
export class MockResearchAgent implements ResearchAgent {
  async run(prompt: string, _options: ResearchRunOptions): Promise<ResearchRun> {
    const marker = '\n入力データ(JSON):\n', at = prompt.lastIndexOf(marker);
    const data = at >= 0 ? JSON.parse(prompt.slice(at + marker.length)) as { question?: string; records?: { ref: string; text: string }[] } : {};
    const question = data.question ?? '', records = data.records ?? [];
    const lines = [`## 調べたこと`, `- ${[...question].slice(0, 80).join('')}（試験用の応答。Webは調べていません）`];
    if (records.length) lines.push('', '## 記録から', `- ${[...records[0]!.text].slice(0, 60).join('').replace(/\s+/g, ' ')} [${records[0]!.ref}]`);
    return { final: JSON.stringify({ title: [...question].slice(0, 30).join(''), report: lines.join('\n'), web_sources: [], record_refs: records.length ? [records[0]!.ref] : [] }), tools: [], toolCalls: 0, model: 'mock' };
  }
}
