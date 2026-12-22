import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet, workflowSetup } from '../workflow-fixtures.js';
import { copyHub, dropHub, runStopping, sweepStops } from './stop.js';
import { capture } from '../../src/capture.js';
import { runCycle } from '../../src/cycle.js';
import { MockLlm } from '../../src/llm.js';
import { organize } from '../../src/organize.js';
import { addProject } from '../../src/projects.js';
import { parseMarkdown } from '../../src/storage.js';
import type { HubConfig, LlmClient } from '../../src/types.js';

/**
 * 整理と定期処理（受付・整理・一覧の生成）を、どの書き込みで止めても、もう一度回せば止めなかったときと同じVaultになることを確かめる。
 * モデルは呼ぶたびにお金と時間がかかるため、整理し終えて記録したメモを、続きで再びモデルに渡さないことも確かめる。
 */
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });

/** 渡した本文ごとの呼び出しの回数を数えるモデル（答えは決定的なMockLlm）。 */
class CountingLlm implements LlmClient {
  readonly calls = new Map<string, number>();
  private readonly mock = new MockLlm();
  async complete(...args: Parameters<LlmClient['complete']>): Promise<Awaited<ReturnType<LlmClient['complete']>>> {
    const text = /"source_text":"((?:[^"\\]|\\.)*)"/.exec(args[0])?.[1] ?? args[0];
    this.calls.set(text, (this.calls.get(text) ?? 0) + 1);
    return this.mock.complete(...args);
  }
}
async function hub(): Promise<HubConfig> {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール', keywords: ['集約'] });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n## 未解決\n- 配布方法が決まっていない' });
  await organize(config, new MockLlm());
  const at = (day: string) => ({ occurredAt: `2026-10-${day}T00:00:00Z`, receivedAt: `2026-10-${day}T00:00:00Z` });
  await capture(config, { source: 'cli', kind: 'memo', project: 'hub', ...at('02'), text: '完了: 利用者に見せる' });
  await capture(config, { source: 'cli', ...at('03'), text: '集約の対象を増やすと面白そう #改善' });
  return config;
}

type Run = (config: HubConfig, llm: LlmClient) => Promise<unknown>;
test.each<[string, Run, (config: HubConfig) => Promise<void>]>([
  ['整理', (config, llm) => organize(config, llm), async () => {}],
  ['定期処理', (config, llm) => runCycle(config, llm), async config => { await packet(config, { request_id: `REQ-${'U'.repeat(28)}0001`, project: 'hub' }, '配布先は社内に限る'); }],
])('%sを途中で止めても、もう一度回せば同じ結果になる', async (label, run, prepare) => {
  const config = await hub(); await prepare(config);
  const base = await copyHub(config, roots), once = new CountingLlm(), finished = await runStopping(config, () => run(config, once));
  expect(once.calls.size).toBeGreaterThan(1);
  let llm = new CountingLlm(), answered = 0;
  await sweepStops({
    base, roots, label,
    action: work => { llm = new CountingLlm(); return run(work, llm); },
    resume: work => run(work, llm),
    check: (stop, stopped) => {
      const again = [...llm.calls].filter(([text, count]) => count > (once.calls.get(text) ?? 0)).map(([text]) => text), where = `${label}: ${stop.at}の手前で止めた後`;
      // 答えを記録する前に止まった1件だけは、もう一度聞く。
      expect(again.length, `${where}、モデルを呼び直した件数`).toBeLessThanOrEqual(1);
      for (const text of again) expect(llm.calls.get(text), where).toBe((once.calls.get(text) ?? 0) + 1);
      // 止まる前に答えを記録したメモ（処理中の控えか、整理の記録がある）は、聞き直さない。
      const recorded = [...stopped].flatMap(([path, body]) => {
        const id = /^00_inbox\/.*_(IN-[0-9A-Z]{26})\.md$/.exec(path)?.[1];
        return id && (stopped.has(`90_system/receipts/pending/${id}.json`) || stopped.has(`90_system/receipts/${id}.json`)) ? [parseMarkdown(body).text.trim()] : [];
      });
      answered = Math.max(answered, recorded.length);
      expect(again.filter(text => recorded.includes(text)), `${where}、答えを記録したメモを聞き直しました`).toEqual([]);
    },
  }, { writes: finished.writes, config });
  // 先に整理した作業要約のほかに、答えを記録した後で止まった回があること（上の確かめが素通りしていないこと）。
  expect(answered).toBeGreaterThan(1);
  await dropHub(base);
}, 300_000);
