import { afterEach, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { packet, workflowSetup } from '../workflow-fixtures.js';
import { comparable, copyHub, difference, runStopping, stopsFor, vaultFiles } from './stop.js';
import { capture } from '../../src/capture.js';
import { rebuildDashboard } from '../../src/dashboard.js';
import { doctor } from '../../src/doctor.js';
import { ingest } from '../../src/intake.js';
import { readNowItems } from '../../src/item-resolutions.js';
import { MockLlm } from '../../src/llm.js';
import { organize } from '../../src/organize.js';
import { addProject } from '../../src/projects.js';
import { hash, lockPath, LOCK_SCOPES, unlockVault, Vault } from '../../src/storage.js';
import type { HubConfig } from '../../src/types.js';

/**
 * 別のプロセスで受け付けている最中に、OSから強制終了（SIGKILL）されたとき。例外で止める試し方では残らないロックが残るため、
 * `ctx doctor --unlock`と同じ解除をしてから受け付け直し、止めなかったときと同じVaultになることを確かめる（代表の3種類）。
 */
const roots: string[] = [], locks: string[] = [];
afterEach(async () => { await Promise.all([...locks.splice(0), ...roots.splice(0)].map(p => rm(p, { recursive: true, force: true }))); });

async function killedAt(config: HubConfig, stopAt: number): Promise<NodeJS.Signals | null> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./killed-writer.mjs', import.meta.url)), JSON.stringify(config), String(stopAt)], { stdio: ['ignore', 'ignore', 'inherit'] });
  const [, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  return signal;
}
const requests: [string, (config: HubConfig) => Promise<[Record<string, unknown>, string?]>][] = [
  ['メモ', async () => [{ kind: 'memo', project: 'hub' }, '強制終了の前に届いたメモ']],
  ['項目を片付ける', async config => [{ operation: 'item-resolution', project_id: 'hub', item_key: (await readNowItems(new Vault(config), 'hub'))!.items[0]!.key, action: 'resolve', confirmed: true }]],
  ['プロジェクトの定義の変更', async config => [{ operation: 'project-definition', project_id: 'hub', project_hash: hash((await new Vault(config).read('10_projects/hub/project.md'))!), title: '集約ツール', aliases: ['ハブ'], keywords: [], outcome: '毎日使える', confirmed: true }]],
];
test.each(requests)('%sの受付を強制終了しても、ロックを解除して受け付け直せば同じ結果になる', async (_label, request) => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: '## 次の一手\n- [確認済み] 利用者に見せる' });
  await organize(config, new MockLlm());
  const [fields, text] = await request(config);
  await packet(config, { request_id: `REQ-${'U'.repeat(28)}0001`, source: 'flutter', ...fields }, text ?? '');
  const base = await copyHub(config, roots), before = await vaultFiles(base), finished = await runStopping(config, () => ingest(config)), expected = comparable(await vaultFiles(config), before);
  expect(finished.value).toMatchObject({ accepted: 1 });
  for (const stop of stopsFor(finished.writes)) {
    const work = await copyHub(base, roots); locks.push(await lockPath(work));
    expect(await killedAt(work, stop), `${stop}回目`).toBe('SIGKILL');
    // 強制終了でロックが残る。解除するまで書き込まず、doctorは読み取りだけで動く。
    await expect(doctor(work)).resolves.toBeDefined();
    expect(await unlockVault(work), `${stop}回目`).toBe(true);
    for (const scope of LOCK_SCOPES) await unlockVault(work, scope);
    // 受領記録を書いた後に止まったときは、受付済みとして扱う（もう一度は処理しない）。
    const again = await ingest(work);
    expect({ rejected: again.rejected, settled: again.accepted + again.deduped }, `${stop}回目`).toEqual({ rejected: 0, settled: 1 });
    expect(difference(comparable(await vaultFiles(work), before), expected), `${stop}回目の書き込みの途中で強制終了`).toEqual([]);
    await expect(rebuildDashboard(work)).resolves.toBeDefined();
  }
}, 120_000);
