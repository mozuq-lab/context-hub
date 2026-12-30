import { afterEach, expect, test, vi } from 'vitest';
import type { Server } from 'node:http';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup } from './workflow-fixtures.js';
import { SNAPSHOT_LIMITS, issueAppServerToken, readVaultSnapshot, snapshotDigest, startAppServer } from '../src/app-server.js';
import { hash } from '../src/storage.js';

/** OSに断られる読み取りと、読む途中の出来事を起こす（rootで動かすテストでは、権限を外しても読めてしまうため）。 */
const hooks = vi.hoisted(() => ({ readdir: undefined as undefined | ((path: string) => Promise<void> | void), open: undefined as undefined | ((path: string) => void) }));
vi.mock('node:fs/promises', async original => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    readdir: async (...args: unknown[]) => { await hooks.readdir?.(String(args[0])); return (real.readdir as (...a: unknown[]) => unknown)(...args); },
    open: async (...args: unknown[]) => { hooks.open?.(String(args[0])); return (real.open as (...a: unknown[]) => unknown)(...args); },
  };
});
const denied = (code = 'EACCES') => Object.assign(new Error(`${code}: 読めません`), { code });

const roots: string[] = [], servers: Server[] = [];
afterEach(async () => {
  hooks.readdir = hooks.open = undefined;
  await Promise.all(servers.splice(0).map(s => new Promise(done => { s.closeAllConnections(); s.close(done); })));
  await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true })));
});
async function setup() {
  const { config, vault } = await workflowSetup(roots);
  await vault.create('00_inbox/a.md', '原文'); await vault.create('10_projects/sample/NOW.md', '現在地'); await vault.write('POLICY.md', '方針');
  const { token, vaultId } = await issueAppServerToken(config), problems: string[] = [];
  const { server, port } = await startAppServer(async () => config, 0, { onProblem: p => problems.push(p) });
  servers.push(server);
  const known = { '00_inbox/a.md': hash('原文'), '10_projects/sample/NOW.md': hash('現在地'), 'POLICY.md': hash('方針') };
  const request = async (method: string, path: string, body?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'x-context-hub-vault': vaultId }, ...(body === undefined ? {} : { body }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { config, vault, known, request, pull: () => request('POST', '/v1/snapshot', JSON.stringify({ known })), problems };
}

test('フォルダーはあるのに一覧を読めなければ、全部でも一部でも、消えたと返さず失敗にする', async () => {
  const { pull, problems } = await setup();
  for (const [name, fails] of [['全部', () => true], ['名前のない番号の失敗', (p: string) => p.endsWith('/30_knowledge')], ['一部のフォルダー', (p: string) => p.endsWith('/00_inbox')], ['中のフォルダー', (p: string) => p.endsWith('/10_projects/sample')]] as const) {
    hooks.readdir = path => { if (fails(path)) throw denied(name === '名前のない番号の失敗' ? 'Unknown system error -116' : 'EPERM'); };
    const { status, body } = await pull();
    expect([name, status, body.error, body.removed]).toEqual([name, 503, 'vault_unreadable', undefined]);
  }
  // 理由はMac miniの記録に残し、端末には場所を返さない。
  expect(problems.at(-1)).toBe('Vaultを読み切れませんでした: 10_projects/sample（EPERM）');
  // 読めるようになれば、続きから元に戻る。
  hooks.readdir = undefined;
  expect(await pull()).toMatchObject({ status: 200, body: { removed: [], warnings: [] } });
});

test('読めないのがファイルだけなら、全体を止めず、端末の写しを残させて注意を添える', async () => {
  const { vault, pull, known } = await setup();
  hooks.open = path => { if (path.endsWith('/00_inbox/a.md') || path.endsWith('/POLICY.md') || path.endsWith('/00_inbox/new.md')) throw denied('EIO'); };
  await vault.write('10_projects/sample/NOW.md', '新しい現在地'); await writeFile(join(vault.config.vaultPath, '00_inbox/new.md'), '端末がまだ持たない記録');
  const { status, body } = await pull();
  expect([status, body.removed]).toEqual([200, []]);
  expect(body.files).toMatchObject({ '10_projects/sample/NOW.md': '新しい現在地' });
  for (const path of ['00_inbox/a.md', '00_inbox/new.md', 'POLICY.md']) expect(body.files).not.toHaveProperty([path]);
  expect(body.warnings).toEqual(['00_inbox/a.md', '00_inbox/new.md', 'POLICY.md'].map(p => `読取できないファイル: ${p}`));
  // 差分を当てた端末の写しと、指紋が合う（合わないと、端末は全部を取り直し続ける）。
  expect(body.digest).toBe(snapshotDigest(Object.entries({ ...known, ...Object.fromEntries(Object.entries<string>(body.files).map(([path, raw]) => [path, hash(raw)])) })));
});

test('Vaultの場所に空のフォルダーだけがあるときは、依頼を置かず、「ない」とも答えず、写しも消させない', async () => {
  const { config, vault, pull, request } = await setup(), away = `${config.vaultPath}-away`;
  const id = `REQ-${'a'.repeat(32)}`, raw = `---\nrequest_id: ${id}\n---\n\n依頼\n`, path = `/v1/requests/${id}`;
  await vault.create(`Input/${id}.md`, raw);
  await rename(config.vaultPath, away); await mkdir(config.vaultPath);
  for (const answer of [await request('PUT', path, raw), await pull(), await request('DELETE', `${path}?sha256=${hash(raw)}`)]) expect([answer.status, answer.body.error]).toEqual([503, 'vault_unreadable']);
  expect(await readdir(config.vaultPath)).toEqual([]);
  // `Input`だけが先にできていても、Vaultとは認めない。
  await mkdir(join(config.vaultPath, 'Input'));
  expect((await pull()).status).toBe(503);
  await rm(config.vaultPath, { recursive: true }); await rename(away, config.vaultPath);
  expect((await request('DELETE', `${path}?sha256=${hash(raw)}`)).body.result).toBe('withdrawn');
});

test('読む途中でVaultごと消えた・空のフォルダーに入れ替わったら、残りを消えたと返さない', async () => {
  for (const replaced of [false, true]) {
    const { config, pull } = await setup(), away = `${config.vaultPath}-away`;
    let done = false;
    hooks.readdir = async path => {
      if (done || !path.endsWith('/00_inbox')) return;
      done = true; await rename(config.vaultPath, away);
      if (replaced) for (const folder of ['00_inbox', '90_system']) await mkdir(join(config.vaultPath, folder), { recursive: true });
    };
    const { status, body } = await pull();
    expect([done, status, body.error]).toEqual([true, 503, 'vault_unreadable']);
    if (replaced) await rm(config.vaultPath, { recursive: true });
    await rename(away, config.vaultPath);
    expect(await pull()).toMatchObject({ status: 200, body: { removed: [] } });
  }
});

test('本当に消えた記録とフォルダーは、今までどおり消えたものとして返す', async () => {
  const { vault, config, pull } = await setup();
  await vault.remove('POLICY.md'); await rm(join(config.vaultPath, '10_projects/sample'), { recursive: true });
  // 一覧を見た後に消えたフォルダー。
  await vault.create('00_inbox/sub/b.md', '下');
  hooks.readdir = async path => { if (path.endsWith('/00_inbox/sub')) await rm(path, { recursive: true, force: true }); };
  const { status, body } = await pull();
  expect([status, body.warnings]).toEqual([200, []]); expect(body.removed.sort()).toEqual(['10_projects/sample/NOW.md', 'POLICY.md']);
});

test('90_systemより前で読み取りの上限に達しても、Vaultと認めて、注意を添えて返す', async () => {
  const { config, vault, pull } = await setup();
  for (const limits of [{ files: 1 }, { entries: 1 }, { totalBytes: 1 }]) {
    const read = await readVaultSnapshot(config, new Set(), { ...SNAPSHOT_LIMITS, ...limits });
    expect([read.recognized, read.warnings.some(w => w.startsWith('読取の上限'))]).toEqual([true, true]);
  }
  // 窓口を通しても（実際の上限の1ファイル1MB・合計64MBで）、失敗にしない。
  const big = 'x'.repeat(1_048_000);
  for (let i = 0; i < 65; i++) await writeFile(join(config.vaultPath, `00_inbox/big-${i}.md`), big);
  await vault.write('REVIEW.md', '確認');
  const { status, body } = await pull();
  expect([status, body.recognized, body.warnings[0]]).toEqual([200, true, '読取の上限（ファイル20000件・合計64MB）に達したため、00_inboxの一部を読めませんでした。']);
}, 20_000);
