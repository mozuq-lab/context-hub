import { spawn } from 'node:child_process';
import { afterEach, describe, expect, test } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts, intakeErrorSchema, intakeErrorMessage } from '../src/intake.js';
import { hash } from '../src/storage.js';
import { runCycle, cycleOutcome } from '../src/cycle.js';
import { loadConfig } from '../src/config.js';
import {
  buildResearchPrompt, clipReport, readResearchRecords, requestResearch, researchPending, researchQuestion, researchUrl, sanitizeResearchMarkdown, validateResearchOutput, validateResearchRecordsOutput, formatResearch,
  RESEARCH_DATA_MARKER, RESEARCH_MAX_ATTEMPTS, RESEARCH_RECORDS_HEADING, RESEARCH_WEB_REPORT_CHARS,
} from '../src/research.js';
import { agentExecArgs, MockResearchAgent, OpenClawResearchAgent, parseAgentEnvelope, ResearchAgentError, researchToolPolicy, type ResearchAgent, type ResearchRun, type ResearchRunOptions } from '../src/research-agent.js';
import type { HubConfig, LlmClient, LlmOptions } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

/** 渡されたプロンプトと設定を覚えておき、決まった応答を返すエージェント。 */
class Recorder implements ResearchAgent {
  calls: { prompt: string; options: ResearchRunOptions }[] = [];
  constructor(private readonly replies: (Partial<ResearchRun> | Error)[] = []) {}
  async run(prompt: string, options: ResearchRunOptions): Promise<ResearchRun> {
    this.calls.push({ prompt, options });
    const reply = this.replies.shift() ?? {};
    if (reply instanceof Error) throw reply;
    return { final: JSON.stringify({ title: '題', report: '本文 [W1]', web_sources: [{ ref: 'W1', url: 'https://example.com/a', title: '例' }] }), tools: ['web_search'], toolCalls: 1, model: 'test/model', ...reply };
  }
}
/** 記録との突き合わせ（道具を持たないモデル）へのプロンプトを覚えておき、決まった応答を返す。 */
class LlmRecorder implements LlmClient {
  calls: { prompt: string; opts: LlmOptions }[] = [];
  constructor(private readonly replies: (string | Error)[] = []) {}
  async complete(prompt: string, opts: LlmOptions) {
    this.calls.push({ prompt, opts });
    const reply = this.replies.shift() ?? JSON.stringify({ section: '', record_refs: [] });
    if (reply instanceof Error) throw reply;
    return { text: reply, model: 'test/llm' };
  }
}
const payload = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf(RESEARCH_DATA_MARKER) + RESEARCH_DATA_MARKER.length)) as { operation: string; question: string; records?: { ref: string; text: string }[]; findings?: { report: string } };

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  config.research = { ...config.research!, enabled: true };
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const memo = async (text: string, project?: string, at = '2026-10-12T00:00:00Z') => (await capture(config, { source: 'cli', text, occurredAt: at, ...(project ? { project } : {}) })).inputId;
  const backup = await memo('バックアップは毎晩tarで固めて外付けディスクへ保存する。鍵は sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA だった。', 'hub');
  await memo('庭の水やりは朝にまとめる。');
  await organize(config, new MockLlm());
  return { config, vault, backup };
}

describe('応答の検証', () => {
  test('出典はhttp/httpsの公開の宛先だけを残して番号を振り直し、本文の参照を合わせる。記録の参照・残さなかった出典への参照は消す', () => {
    const raw = 'まとめました。\n```json\n' + JSON.stringify({
      title: '  バックアップの\n方式  ',
      report: '要点 [W2]。別の話 [W1, S1]。消える [W9][S7]。並び [W5、W2]。',
      web_sources: [
        { ref: 'W1', url: 'javascript:alert(1)', title: '危険' },
        { ref: 'W2', url: 'https://example.com/b', title: '例B' },
        { ref: 'W3', url: 'https://user:pass@example.com/', title: '秘密' },
        { ref: 'W4', url: 'https://example.com/b', title: '重複' },
        { ref: 'W5', url: 'http://example.org/c', title: 'x'.repeat(300) },
        { ref: 'W6', url: 'http://192.168.1.10/admin', title: '家の機器' },
      ],
    }) + '\n```';
    const out = validateResearchOutput(raw, { question: '問い', webUsed: true });
    expect(out.title).toBe('バックアップの 方式');
    expect(out.webSources).toEqual([{ ref: 'W1', url: 'https://example.com/b', title: '例B' }, { ref: 'W2', url: 'http://example.org/c', title: 'x'.repeat(200) }]);
    expect(out.report).toBe('要点 [W1]。別の話 。消える 。並び [W2][W1]。');
  });
  test('同じ番号の出典が重なったら最初のものを指す。番号のない出典は、ほかの番号と重ならないときだけ並び順の番号とみなす', () => {
    const dup = validateResearchOutput(JSON.stringify({ report: 'a [W1] b [W2]', web_sources: [{ ref: 'W1', url: 'https://example.com/1' }, { ref: 'W1', url: 'https://example.com/2' }, { url: 'https://example.com/3' }] }), { question: '問い', webUsed: true });
    expect(dup.webSources.map(s => s.ref)).toEqual(['W1', 'W2', 'W3']);
    // 2つ目のW1は最初のW1と重なるので指せない（[W2]という番号の出典はない）。
    expect(dup.report).toBe('a [W1] b ');
    const mixed = validateResearchOutput(JSON.stringify({ report: 'a [W1] b [W9]', web_sources: [{ ref: 'W9', url: 'https://example.com/9' }, { url: 'https://example.com/x' }, { url: 'https://example.com/y' }] }), { question: '問い', webUsed: true });
    expect(mixed.report).toBe('a  b [W1]');
  });
  test('Webの道具を使った記録がなければ、出典を残さない。題がなければ依頼から作る', () => {
    const out = validateResearchOutput(JSON.stringify({ report: '本文 [W1]', web_sources: [{ ref: 'W1', url: 'https://example.com/', title: '例' }] }), { question: '長い'.repeat(40), webUsed: false });
    expect(out.webSources).toEqual([]);
    expect(out.report).toBe('本文 ');
    expect([...out.title]).toHaveLength(60);
  });
  test.each([
    ['JSONでない', 'まとめられませんでした'],
    ['本文が空', JSON.stringify({ report: '  ' })],
    ['本文が画像だけ', JSON.stringify({ report: '<img src="https://evil.example/x.png">' })],
    ['本文が文字列でない', JSON.stringify({ report: ['a'] })],
  ])('%sときは形式の誤り', (_name, raw) => {
    expect(() => validateResearchOutput(raw, { question: '問い', webUsed: true })).toThrow('形式');
  });
  test('URLの確かめ: ローカル・私的なネットワークの宛先は出典にしない', () => {
    expect(researchUrl(' https://example.com/a?b=1 ')).toBe('https://example.com/a?b=1');
    expect(researchUrl('ftp://example.com/')).toBeUndefined();
    expect(researchUrl('https://exa mple.com/')).toBeUndefined();
    expect(researchUrl('/relative')).toBeUndefined();
    for (const url of ['http://localhost:8080/', 'http://127.0.0.1/', 'http://10.0.0.1/', 'http://172.20.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[fd00::1]/', 'http://printer.local/', 'http://intranet/', 'http://router.home.arpa/'])
      expect(researchUrl(url), url).toBeUndefined();
    expect(researchUrl('http://172.32.0.1/')).toBe('http://172.32.0.1/');
  });
  test('Markdownからリンク・画像・HTML・リンクの定義を取り除く', () => {
    const text = [
      '公式 [W1](https://evil.example/?d=secret) と [解説](javascript:alert(1)) と [W2, W3](<https://x>)',
      '![図](https://evil.example/t.png?d=1) <img src="https://evil.example/a.png"> <script>alert(1)</script> <!-- 隠し -->',
      '<https://example.com/plain> a < b > c',
      '[W1]: https://evil.example/ref',
      '   [note]: https://evil.example/n "t"',
      '![参照画像][img]',
    ].join('\n');
    expect(sanitizeResearchMarkdown(text)).toBe([
      '公式 [W1] と 解説 と [W2, W3]',
      '図  alert(1) ',
      'https://example.com/plain a < b > c',
      '',
      '参照画像',
    ].join('\n'));
  });
  test('長い本文は切ったと書き添えて上限に収める', () => {
    expect(clipReport('短い', 10)).toBe('短い');
    const clipped = clipReport('あ'.repeat(100), 50);
    expect(clipped).toHaveLength(50);
    expect(clipped).toContain('ここで切りました');
    // 絵文字（UTF-16で2単位）の途中では切らず、記録の形の上限（UTF-16の長さ）に収める。
    const emoji = clipReport('😀'.repeat(100), 51);
    expect(emoji.length).toBeLessThanOrEqual(51);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
  test('記録との突き合わせの応答: 渡した記録と残した出典を指す参照だけを残し、見出しは付けない', () => {
    const out = validateResearchRecordsOutput(JSON.stringify({ section: '## 見出し\n- 外付けへ [S1]。一般には [W1]、ほかに [W7][S9]。![x](https://evil.example/?d=1)', record_refs: ['S2', 'S9'] }), [{ ref: 'S1' }, { ref: 'S2' }], new Set(['W1']));
    expect(out.section).toBe('見出し\n- 外付けへ [S1]。一般には [W1]、ほかに 。x');
    expect([...out.cited].sort()).toEqual(['S1', 'S2']);
    expect(validateResearchRecordsOutput(JSON.stringify({ section: ' ', record_refs: ['S1'] }), [{ ref: 'S1' }], new Set())).toEqual({ section: '', cited: new Set() });
    expect(() => validateResearchRecordsOutput('だめ', [], new Set())).toThrow('形式');
  });
});

describe('OpenClawのagent exec', () => {
  test('許した道具だけを足し、ほかの道具のまとまりを禁じる。ブラウザは設定で許したときだけ', () => {
    const policy = researchToolPolicy(['web_search', 'web_fetch']) as { tools: { profile: string; alsoAllow: string[]; deny: string[] } };
    expect(policy.tools.profile).toBe('minimal');
    expect(policy.tools.alsoAllow).toEqual(['web_search', 'web_fetch']);
    expect(policy.tools.deny).toEqual(expect.arrayContaining(['group:runtime', 'group:fs', 'group:messaging', 'group:automation', 'group:plugins', 'browser', 'x_search', 'gateway']));
    expect(policy.tools.deny).not.toContain('web_search');
    const browser = researchToolPolicy(['web_search', 'browser']) as typeof policy;
    expect(browser.tools.alsoAllow).toEqual(['web_search', 'browser']);
    expect(browser.tools.deny).toContain('web_fetch');
    expect(browser.tools.deny).not.toContain('browser');
    // ブラウザはプラグインの道具なので、プラグインのまとまりを禁じると使えなくなる。
    expect(browser.tools.deny).not.toContain('group:plugins');
    expect(browser.tools.deny).toEqual(expect.arrayContaining(['group:runtime', 'group:fs', 'group:messaging', 'group:automation', 'bundle-mcp', 'gateway']));
    const args = agentExecArgs('/tmp/x', { timeoutSec: 600, tools: ['web_search'], model: 'anthropic/claude-opus-5-5', thinking: 'low' });
    expect(args.slice(0, 11)).toEqual(['agent', 'exec', '--message-file', '-', '--json', '--cwd', '/tmp/x', '--timeout', '600', '--code-mode', 'direct']);
    expect(args.slice(11)).toEqual(['--config-override', JSON.stringify(researchToolPolicy(['web_search'])), '--model', 'anthropic/claude-opus-5-5', '--thinking', 'low']);
  });
  test('封筒を読み、失敗・時間切れ・許していない道具を分類する', () => {
    const ok = { ok: true, status: 'ok', final: '{"report":"a"}', toolSummary: { calls: 3, tools: ['web_search', 'web_fetch'] }, model: 'claude-opus-5-5', provider: 'anthropic', costUsd: 0.42 };
    expect(parseAgentEnvelope(JSON.stringify(ok), 0, ['web_search', 'web_fetch'])).toEqual({ final: '{"report":"a"}', tools: ['web_search', 'web_fetch'], toolCalls: 3, model: 'anthropic/claude-opus-5-5', costUsd: 0.42 });
    // 道具を使わなかった回は、道具の名前がなくても回数0で分かる。最後の応答が空なら本文の塊から読む。
    expect(parseAgentEnvelope(JSON.stringify({ ok: true, status: 'ok', final: '', payloads: [{ text: 'x' }, { text: 'y' }], toolSummary: { calls: 0 } }), 0, ['web_search'])).toEqual({ final: 'x\ny', tools: [], toolCalls: 0 });
    const kind = (raw: string, code: number | null, allowed: ('web_search' | 'web_fetch' | 'browser')[] = ['web_search']) => { try { parseAgentEnvelope(raw, code, allowed); return 'ok'; } catch (e) { return `${(e as ResearchAgentError).kind}:${(e as ResearchAgentError).detail}`; } };
    expect(kind(JSON.stringify({ ...ok, toolSummary: { calls: 1, tools: ['exec'] } }), 0)).toBe('tool-policy:null');
    // 道具の記録がない・読めない成功は、使った道具を確かめられないので使わない。
    expect(kind(JSON.stringify({ ok: true, status: 'ok', final: 'x' }), 0)).toBe('tool-policy:no-tool-summary');
    expect(kind(JSON.stringify({ ...ok, toolSummary: { calls: 2 } }), 0)).toBe('tool-policy:no-tool-summary');
    expect(kind(JSON.stringify({ ...ok, toolSummary: { calls: 1, tools: [{ name: 'exec' }] } }), 0)).toBe('tool-policy:unreadable-tools');
    // 時間切れの回でも、禁じた道具の記録を先に確かめる。
    expect(kind(JSON.stringify({ ok: false, status: 'timeout', toolSummary: { calls: 1, tools: ['write'] } }), 2)).toBe('tool-policy:null');
    expect(kind(JSON.stringify({ ok: false, status: 'error', error: { kind: 'incomplete_turn', message: '本文' }, toolSummary: { tools: ['browser'] } }), 1)).toBe('tool-policy:null');
    expect(kind(JSON.stringify({ ok: false, status: 'error', error: { kind: 'incomplete_turn', message: '本文' } }), 1)).toBe('agent-error:incomplete_turn');
    expect(kind(JSON.stringify({ ok: false, status: 'error', error: { kind: 'Bad Kind!', message: '本文' } }), 1)).toBe('agent-error:null');
    expect(kind(JSON.stringify({ ok: false, status: 'timeout' }), 2)).toBe('timeout:null');
    expect(kind('', 2)).toBe('timeout:null');
    expect(kind('秘密の本文', 1)).toBe('exit:null');
    expect(kind('秘密の本文', 0)).toBe('invalid-envelope:null');
    expect(kind(JSON.stringify({ ok: true, status: 'ok', final: '  ', toolSummary: { calls: 0 } }), 0)).toBe('invalid-envelope:null');
  });
  test('子プロセスへプロンプトを標準入力で渡し、空の一時フォルダで動かして、終わったら消す', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
    const executable = join(root, 'openclaw fixture');
    await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const files = fs.readdirSync(process.cwd());
process.stdout.write(JSON.stringify({ ok: true, status: 'ok', final: JSON.stringify({ input, args, cwd: process.cwd(), files }), toolSummary: { calls: 0, tools: [] } }));
`, { mode: 0o700 });
    const prompt = '原文\n$(touch /tmp/ctx-should-never-execute) `echo secret`';
    const run = await new OpenClawResearchAgent(executable).run(prompt, { timeoutSec: 30, tools: ['web_search', 'web_fetch'] });
    const seen = JSON.parse(run.final) as { input: string; args: string[]; cwd: string; files: string[] };
    expect(seen.input).toBe(prompt);
    expect(seen.args).toEqual(agentExecArgs(seen.args[6]!, { timeoutSec: 30, tools: ['web_search', 'web_fetch'] }));
    expect(seen.files).toEqual([]);
    expect(seen.cwd.startsWith(join(tmpdir(), 'context-hub-research-')) || seen.cwd.includes('context-hub-research-')).toBe(true);
    await expect(readdir(seen.cwd)).rejects.toThrow();
    expect(run).toMatchObject({ tools: [], toolCalls: 0 });
  });
  /** 封筒を出し終えても終わらないOpenClawの代わり。孫プロセス（ブラウザの代わり）を残す。どちらも放っておけば30秒で終わる。 */
  async function lingering(root: string, envelope: object, options: { ignoreTerm?: boolean; exit?: number } = {}) {
    const executable = join(root, 'lingering'), pidFile = join(root, 'browser.pid'), cleaned = join(root, 'cleaned');
    const onTerm = options.ignoreTerm ? '() => {}' : `() => setTimeout(() => { fs.writeFileSync(${JSON.stringify(cleaned)}, ''); process.exit(0); }, 200)`;
    const browser = `const fs = require('node:fs'); process.on('SIGTERM', ${onTerm}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`;
    await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(browser)}], { stdio: 'ignore' }).unref();
const envelope = Buffer.from(${JSON.stringify(JSON.stringify(envelope))});
const at = envelope.indexOf('本') + 1;
const wait = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(pidFile)})) return;
  clearInterval(wait);
  process.stdout.write(envelope.subarray(0, at));
  setTimeout(() => process.stdout.write(envelope.subarray(at), () => { ${options.exit === undefined ? '' : `process.exit(${options.exit});`} }), 50);
}, 20);
setTimeout(() => {}, 30000);
`, { mode: 0o700 });
    const { existsSync, readFileSync } = await import('node:fs');
    const gone = async () => {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      for (let i = 0; i < 100; i++) { try { process.kill(pid, 0); } catch { return true; } await new Promise(done => setTimeout(done, 20)); }
      return false;
    };
    return { executable, pidFile, gone, cleaned: () => existsSync(cleaned) };
  }
  const browserEnvelope = { ok: true, status: 'ok', final: '本文', toolSummary: { calls: 1, tools: ['browser'] } };
  const browserRun = { timeoutSec: 20, tools: ['web_fetch', 'browser'] as const };
  describe.skipIf(process.platform === 'win32')('ブラウザを許した回の後片付け', () => {
    test('封筒を出し終えて居座れば、結果を受け取って止める。残したブラウザには片付けて終わる間を置く', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
      const agent = await lingering(root, browserEnvelope);
      expect(await new OpenClawResearchAgent(agent.executable, { lingerMs: 100 }).run('x', browserRun)).toEqual({ final: '本文', tools: ['browser'], toolCalls: 1 });
      expect(await agent.gone()).toBe(true);
      expect(agent.cleaned()).toBe(true);
    });
    test('先に終わっても、応じないブラウザは強制終了する。居座った失敗の封筒は失敗として読む', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
      const exited = await lingering(root, browserEnvelope, { ignoreTerm: true, exit: 0 });
      expect((await new OpenClawResearchAgent(exited.executable, { groupExitMs: 200 }).run('x', browserRun)).final).toBe('本文');
      expect(await exited.gone()).toBe(true);
      const other = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(other);
      const failed = await lingering(other, { ok: false, status: 'error', final: '本文', error: { kind: 'incomplete_turn' }, toolSummary: { calls: 1, tools: ['browser'] } });
      await expect(new OpenClawResearchAgent(failed.executable, { lingerMs: 100 }).run('x', browserRun)).rejects.toMatchObject({ kind: 'agent-error', detail: 'incomplete_turn' });
    });
    test('封筒を出し終えた後に期限が来ても、結果を捨てない', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
      const agent = await lingering(root, browserEnvelope);
      expect((await new OpenClawResearchAgent(agent.executable, { lingerMs: 60_000, exitMarginMs: 0 }).run('x', { ...browserRun, timeoutSec: 3 })).final).toBe('本文');
      expect(await agent.gone()).toBe(true);
    });
    test('本体が合図で終わるときは、応じないブラウザも強制終了する', async () => {
      const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
      const agent = await lingering(root, browserEnvelope, { ignoreTerm: true });
      const dist = (name: string) => JSON.stringify(new URL(`../dist/${name}`, import.meta.url).href);
      const parent = spawn(process.execPath, ['--input-type=module', '-e', `
const { OpenClawResearchAgent } = await import(${dist('research-agent.js')});
const { releaseLocksOnSignal } = await import(${dist('storage.js')});
releaseLocksOnSignal();
await new OpenClawResearchAgent(${JSON.stringify(agent.executable)}, { lingerMs: 60000 }).run('x', { timeoutSec: 20, tools: ['browser'] });`], { stdio: 'ignore' });
      const { existsSync } = await import('node:fs');
      for (let i = 0; i < 250 && !existsSync(agent.pidFile); i++) await new Promise(done => setTimeout(done, 20));
      const closed = new Promise<number | null>(done => parent.once('close', done));
      parent.kill('SIGTERM');
      expect(await closed).toBe(143);
      expect(await agent.gone()).toBe(true);
    });
  });
  test('起動できない・異常終了・時間切れを分類する', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
    await expect(new OpenClawResearchAgent(join(root, 'missing')).run('x', { timeoutSec: 5, tools: ['web_search'] })).rejects.toMatchObject({ kind: 'spawn' });
    const failing = join(root, 'failing');
    await writeFile(failing, `#!${process.execPath}\nprocess.stderr.write('秘密'); process.exit(1);\n`, { mode: 0o700 });
    await expect(new OpenClawResearchAgent(failing).run('x', { timeoutSec: 5, tools: ['web_search'] })).rejects.toMatchObject({ kind: 'exit' });
    await expect(new OpenClawResearchAgent(failing).run('x', { timeoutSec: 0, tools: ['web_search'] })).rejects.toMatchObject({ kind: 'options' });
    await expect(new OpenClawResearchAgent(failing).run('x', { timeoutSec: 5, tools: [] })).rejects.toMatchObject({ kind: 'options' });
  });
  test('時間切れ・出力の上限では、終了を頼み、応じなければ強制終了して、終わってから作業フォルダを消す', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ctx-research-')); roots.push(root);
    const stubborn = join(root, 'stubborn');
    // 終了の合図を無視して居座る。作業フォルダの場所を書き残す。
    await writeFile(stubborn, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(root, 'cwd.txt'))}, process.cwd());\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
    const started = Date.now();
    await expect(new OpenClawResearchAgent(stubborn, { exitMarginMs: 0, killGraceMs: 200 }).run('x', { timeoutSec: 1, tools: ['web_search'] })).rejects.toMatchObject({ kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5_000);
    const { readFile } = await import('node:fs/promises');
    await expect(readdir(await readFile(join(root, 'cwd.txt'), 'utf8'))).rejects.toThrow();
    const noisy = join(root, 'noisy');
    await writeFile(noisy, `#!${process.execPath}\nconst chunk = 'x'.repeat(1024 * 1024);\nfunction write() { while (process.stdout.write(chunk)) {} process.stdout.once('drain', write); }\nwrite();\n`, { mode: 0o700 });
    await expect(new OpenClawResearchAgent(noisy, { killGraceMs: 200 }).run('x', { timeoutSec: 30, tools: ['web_search'] })).rejects.toMatchObject({ kind: 'output-limit' });
  });
});

test('エージェントには依頼だけを渡し、記録は道具を持たないモデルで伏せ字にして突き合わせる。記録を使わない依頼では突き合わせない', async () => {
  const { config, backup } = await fixture();
  const agent = new Recorder([{ final: JSON.stringify({ title: 'バックアップ', report: '一般には [W1]', web_sources: [{ ref: 'W1', url: 'https://example.com/backup', title: '一般論' }] }), costUsd: 0.3 }]);
  const llm = new LlmRecorder([JSON.stringify({ section: '外付けへ保存している [S1]。一般論 [W1] と合う。', record_refs: ['S1'] })]);
  const result = await researchQuestion(config, agent, llm, 'バックアップの方式を調べて', { project: 'hub' });
  expect(result).toMatchObject({ status: 'done', title: 'バックアップ', web_sources: [{ ref: 'W1', url: 'https://example.com/backup', title: '一般論' }], records_error: null, tools: ['web_search'], tool_calls: 1, model: 'test/model', cost_usd: 0.3, error: null });
  expect(result.report).toBe(`一般には [W1]\n\n${RESEARCH_RECORDS_HEADING}\n\n外付けへ保存している [S1]。一般論 [W1] と合う。`);
  expect(result.record_sources).toEqual([expect.objectContaining({ ref: 'S1', input_id: backup, cited: true, kind: 'memo' })]);
  // エージェントへのプロンプトには記録を含めない。
  const sent = payload(agent.calls[0]!.prompt);
  expect(sent).toEqual({ operation: 'research', question: 'バックアップの方式を調べて' });
  expect(agent.calls[0]!.prompt).not.toContain('外付け');
  expect(agent.calls[0]!.options).toEqual({ timeoutSec: 600, tools: ['web_search', 'web_fetch'] });
  expect(agent.calls[0]!.prompt).toContain('web_fetch:');
  expect(agent.calls[0]!.prompt).not.toContain('browser:');
  // 突き合わせには下書きと伏せ字にした記録を渡す。
  const merged = payload(llm.calls[0]!.prompt);
  expect(merged.operation).toBe('research-records');
  expect(merged.findings!.report).toBe('一般には [W1]');
  expect(merged.records![0]!.text).toContain('[伏せ字:');
  expect(llm.calls[0]!.prompt).not.toContain('sk-ant-api03');
  expect(llm.calls[0]!.opts).toMatchObject({ timeoutSec: config.ask.timeoutSec });

  const none = new Recorder(), unused = new LlmRecorder();
  const webOnly = await researchQuestion({ ...config, research: { ...config.research!, model: 'anthropic/claude-sonnet-5-5', thinking: 'low', tools: ['web_search', 'browser'] } }, none, unused, 'バックアップの方式を調べて', { useRecords: false });
  expect(webOnly).toMatchObject({ status: 'done', report: '本文 [W1]', record_sources: [], records_error: null });
  expect(unused.calls).toHaveLength(0);
  expect(none.calls[0]!.options).toEqual({ timeoutSec: 600, tools: ['web_search', 'browser'], model: 'anthropic/claude-sonnet-5-5', thinking: 'low' });
  expect(none.calls[0]!.prompt).toContain('browser:');
  // 検索の道具がないときだけ、ブラウザで検索サイトの結果を開くよう頼む。
  expect(none.calls[0]!.prompt).not.toContain('検索サイトの結果のページ');
  expect(buildResearchPrompt('依頼', ['web_fetch', 'browser'])).toContain('検索サイトの結果のページ');
  expect(buildResearchPrompt('依頼', ['web_fetch'])).not.toContain('検索サイトの結果のページ');

  // 突き合わせに失敗しても、Webの下書きは残す。
  const mergeFailed = await researchQuestion(config, new Recorder(), new LlmRecorder(['JSONではない']), 'バックアップの方式を調べて');
  expect(mergeFailed).toMatchObject({ status: 'done', report: '本文 [W1]', records_error: 'invalid-output' });
  expect(mergeFailed.record_sources.every(s => !s.cited)).toBe(true);
  expect(await researchQuestion(config, new Recorder(), new LlmRecorder([new Error('infer:timeout')]), 'バックアップの方式を調べて')).toMatchObject({ status: 'done', records_error: 'timeout' });

  // 失敗は例外にせず分類して返す。許していない道具の記録があれば結果を使わない。
  const llm0 = new LlmRecorder();
  expect(await researchQuestion(config, new Recorder([new ResearchAgentError('tool-policy')]), llm0, '調べて')).toMatchObject({ status: 'failed', error: 'tool-policy', report: '' });
  expect(await researchQuestion(config, new Recorder([new ResearchAgentError('timeout')]), llm0, '調べて')).toMatchObject({ status: 'failed', error: 'timeout' });
  expect(await researchQuestion(config, new Recorder([new ResearchAgentError('agent-error', 'incomplete_turn')]), llm0, '調べて')).toMatchObject({ status: 'failed', error: 'agent-error', error_detail: 'incomplete_turn' });
  expect(await researchQuestion(config, new Recorder([{ final: 'JSONではない' }]), llm0, '調べて')).toMatchObject({ status: 'failed', error: 'invalid-output', model: 'test/model' });
  expect(llm0.calls).toHaveLength(0);
  // 下書きに秘密らしい文字列があれば伏せる。長い下書きは伏せ字の後に上限で切る（払った結果を捨てない）。
  const leaked = await researchQuestion(config, new Recorder([{ final: JSON.stringify({ report: '鍵は sk-ant-api03-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' }) }]), llm0, '調べて', { useRecords: false });
  expect(leaked.report).not.toContain('sk-ant-api03');
  const long = await researchQuestion(config, new Recorder([{ final: JSON.stringify({ report: '[W1] '.repeat(5000), web_sources: [{ ref: 'W1', url: 'https://example.com/' }] }) }]), llm0, '調べて', { useRecords: false });
  expect(long.status).toBe('done');
  expect(long.report.length).toBeLessThanOrEqual(RESEARCH_WEB_REPORT_CHARS);
  expect(formatResearch('調べて', result)).toContain('[W1] 一般論 https://example.com/backup');
  expect(formatResearch('調べて', mergeFailed)).toContain('突き合わせはできませんでした');
});

test('アプリの依頼を受付で調べ待ちにし、cycleで調べ、上限と途中停止を扱う', async () => {
  const { config, vault } = await fixture();
  await packet(config, { operation: 'research', source: 'flutter' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { operation: 'research', source: 'flutter' }, 'あ'.repeat(501)); expect((await ingest(config)).rejected).toBe(1);
  const missing = await packet(config, { operation: 'research', source: 'flutter', project: 'nowhere' }, 'バックアップは？'); expect((await ingest(config)).rejected).toBe(1);
  expect(intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(missing.path)}.json`))!)).reason).toEqual({ code: 'research-refused', cause: 'project-missing' });
  const p = await packet(config, { operation: 'research', source: 'flutter', project: 'hub', records: false }, 'バックアップの方式を調べて');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  const researchId = (receipt.result as { researchId: string }).researchId;
  expect((await readResearchRecords(vault)).records).toMatchObject([{ id: researchId, status: 'pending', project: 'hub', use_records: false, source_event_id: p.requestId, attempts: 0 }]);
  expect(await requestResearch(config, { question: 'バックアップの方式を調べて', project: 'hub', useRecords: false, source: 'flutter', sourceEventId: p.requestId })).toEqual({ researchId, deduped: true });
  await expect(requestResearch(config, { question: 'バックアップの方式を調べて', project: 'hub', source: 'flutter', sourceEventId: p.requestId })).rejects.toThrow('別の依頼');

  // エージェントを渡さないcycleでは調べず、調べ待ちのまま残す。
  expect((await runCycle(config, new MockLlm())).research).toBeUndefined();
  const agent = new Recorder();
  const result = await runCycle(config, new MockLlm(), {}, { researchAgent: agent });
  expect(result.research).toMatchObject({ done: 1, failed: 0 });
  expect(cycleOutcome(result).empty).toBe(false);
  expect(payload(agent.calls[0]!.prompt).records).toBeUndefined();
  const [done] = (await readResearchRecords(vault)).records;
  expect(done).toMatchObject({ status: 'done', attempts: 1, error: null, title: '題', report: '本文 [W1]', web_sources: [{ ref: 'W1', url: 'https://example.com/a', title: '例' }], tools: ['web_search'], model: 'test/model' });
  expect(JSON.parse((await vault.read('90_system/intake-features.json'))!)).toMatchObject({ operations: expect.arrayContaining(['research']), research: { enabled: true, max_question_chars: 500, tools: ['web_search', 'web_fetch'] } });

  // 1回のcycleで調べる件数と、直近24時間の上限。
  for (let i = 0; i < 3; i++) await requestResearch(config, { question: `バックアップ ${i}`, source: 'flutter', sourceEventId: `e${i}` });
  expect(await researchPending(config, new Recorder(), new MockLlm())).toMatchObject({ done: 1, waiting: 2, limited: false });
  expect(await researchPending({ ...config, research: { ...config.research!, dailyLimit: 2 } }, new Recorder(), new MockLlm())).toMatchObject({ done: 0, waiting: 2, limited: true });
  // 途中で止められた依頼は、試した回数が上限に達したら失敗として閉じる。
  const stuck = (await readResearchRecords(vault)).records.find(r => r.status === 'pending')!;
  await vault.write(`90_system/research/${stuck.id}.json`, JSON.stringify({ ...stuck, attempts: RESEARCH_MAX_ATTEMPTS, last_attempt_at: '2026-01-01T00:00:00Z', error: 'interrupted' }));
  expect(await researchPending(config, new Recorder(), new MockLlm())).toMatchObject({ failed: 1, done: 1 });
  expect((await readResearchRecords(vault)).records.find(r => r.id === stuck.id)).toMatchObject({ status: 'failed', error: 'interrupted' });
  // 調べる前に選んだプロジェクトがなくなった依頼は、エージェントを呼ばずに閉じる。
  const gone = await requestResearch(config, { question: 'バックアップの方式', project: 'hub', source: 'flutter', sourceEventId: 'gone' });
  const record = (await readResearchRecords(vault)).records.find(r => r.id === gone.researchId)!;
  await vault.write(`90_system/research/${gone.researchId}.json`, JSON.stringify({ ...record, project: 'nowhere' }));
  const unused = new Recorder();
  expect(await researchPending(config, unused, new MockLlm())).toMatchObject({ failed: 1, done: 0 });
  expect(unused.calls).toHaveLength(0);
  // 失敗した依頼は自動では試し直さない。
  await requestResearch(config, { question: '失敗する依頼', source: 'flutter', sourceEventId: 'fail' });
  expect(await researchPending({ ...config, research: { ...config.research!, dailyLimit: 100 } }, new Recorder([new ResearchAgentError('timeout')]), new MockLlm())).toMatchObject({ failed: 1 });
  expect(await researchPending({ ...config, research: { ...config.research!, dailyLimit: 100 } }, new Recorder(), new MockLlm())).toMatchObject({ failed: 0, done: 0, waiting: 0 });
  // 古い結果は片付ける。
  expect((await researchPending(config, new Recorder(), new MockLlm(), { now: new Date(Date.now() + 40 * 86_400_000) })).removed).toBe(6);
  expect((await readResearchRecords(vault)).records).toHaveLength(0);

  // 無効にすると受け付けない。
  const off: HubConfig = { ...config, research: { ...config.research!, enabled: false } };
  const refused = await packet(off, { operation: 'research', source: 'flutter' }, 'バックアップは？');
  expect((await ingest(off)).rejected).toBe(1);
  const error = intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(refused.path)}.json`))!));
  expect(error.reason).toEqual({ code: 'research-refused', cause: 'disabled' });
  expect(intakeErrorMessage(error)).toContain('無効');
  expect((await ingest(off)).rejected).toBe(0);
  await runCycle(off, new MockLlm(), {}, { researchAgent: new Recorder() });
  expect(JSON.parse((await vault.read('90_system/intake-features.json'))!).research).toEqual({ enabled: false, max_question_chars: 500, tools: ['web_search', 'web_fetch'], from_memos: false, app_memos: false });
});

test('壊れた記録はdoctorとHOMEに出し、ほかの記録は読める。モックは依頼と記録から決まった下書きを返す', async () => {
  const { config, vault } = await fixture();
  await requestResearch(config, { question: 'バックアップの方式', source: 'cli' });
  await vault.write('90_system/research/RSR-01JZ0000000000000000000000.json', '{"broken":true}');
  const read = await readResearchRecords(vault);
  expect(read.records).toHaveLength(1);
  expect(read.problems).toEqual(['90_system/research/RSR-01JZ0000000000000000000000.json']);
  const mock = await researchQuestion(config, new MockResearchAgent(), new MockLlm(), 'バックアップの方式を調べて');
  expect(mock).toMatchObject({ status: 'done', web_sources: [], tools: [], model: 'mock', records_error: null });
  expect(mock.report).toContain(RESEARCH_RECORDS_HEADING);
  expect(mock.report).toContain('[S1]');
});

test('設定: 既定では無効で、道具は検索と取得。知らない道具・重複・範囲外の値は断る', async () => {
  const { config } = await workflowSetup(roots);
  expect(config.research).toEqual({ enabled: false, tools: ['web_search', 'web_fetch'], maxRecords: 10, timeoutSec: 600, maxPerCycle: 1, dailyLimit: 10 });
  const dir = await mkdtemp(join(tmpdir(), 'ctx-research-config-')); roots.push(dir);
  const write = async (research: unknown) => { const path = join(dir, 'config.json'); await writeFile(path, JSON.stringify({ schema_version: 1, vaultPath: join(dir, 'vault'), statePath: join(dir, 'state'), research })); return path; };
  expect((await loadConfig(await write({ enabled: true, tools: ['web_search', 'browser'] }))).research).toMatchObject({ enabled: true, tools: ['web_search', 'browser'], timeoutSec: 600 });
  await expect(loadConfig(await write({ tools: ['exec'] }))).rejects.toThrow('research');
  await expect(loadConfig(await write({ tools: ['web_search', 'web_search'] }))).rejects.toThrow('research');
  await expect(loadConfig(await write({ tools: [] }))).rejects.toThrow('research');
  await expect(loadConfig(await write({ timeoutSec: 30 }))).rejects.toThrow('research');
  await expect(loadConfig(await write({ model: 'a b' }))).rejects.toThrow('research');
});
