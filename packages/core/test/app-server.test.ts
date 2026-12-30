import { afterEach, expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import { cp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { issueAppServerToken, readVaultSnapshot, snapshotDigest, startAppServer } from '../src/app-server.js';
import { readInputs } from '../src/capture.js';
import { archiveIntake, ingest } from '../src/intake.js';
import { hash, Vault } from '../src/storage.js';
import type { HubConfig } from '../src/types.js';
import { workflowSetup } from './workflow-fixtures.js';

const roots: string[] = [], servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(done => { s.closeAllConnections(); s.close(done); })));
  await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true })));
});

async function setup() {
  const { config, vault } = await workflowSetup(roots), { token, vaultId } = await issueAppServerToken(config), problems: string[] = [];
  const { server, port } = await startAppServer(async () => config, 0, { onProblem: p => problems.push(p) });
  servers.push(server);
  const call = async (method: string, path: string, options: { body?: string; token?: string | null; vaultId?: string } = {}) => {
    const key = options.token === undefined ? token : options.token;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-context-hub-vault': options.vaultId ?? vaultId, ...(key === null ? {} : { authorization: `Bearer ${key}` }) }, ...(options.body === undefined ? {} : { body: options.body }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { config, vault, token, vaultId, server, port, call, problems };
}
const requestId = `REQ-${'a1'.repeat(16)}`;
const memo = (id = requestId, text = '窓口から送ったメモ') => `---\n${JSON.stringify({ schema_version: 1, request_id: id, source: 'context-hub-client/test', occurred_at: '2026-10-01T00:00:00Z', operation: 'capture', kind: 'memo' })}\n---\n${text}`;
const settle = async (config: HubConfig, path: string) => { const { utimes } = await import('node:fs/promises'); await utimes(join(config.vaultPath, path), new Date(0), new Date(0)); };

test('合鍵がない・違う要求は、どの操作も断る', async () => {
  const { call, vaultId, vault } = await setup();
  for (const token of [null, 'x'.repeat(43)]) {
    for (const [method, path, body] of [['GET', '/v1/info'], ['POST', '/v1/snapshot', '{}'], ['PUT', `/v1/requests/${requestId}`, memo()], ['DELETE', `/v1/requests/${requestId}?sha256=${hash(memo())}`]] as const) {
      expect((await call(method, path, { token, ...(body ? { body } : {}) })).status).toBe(401);
    }
  }
  expect(await vault.files('Input')).toEqual([]);
  expect((await call('GET', '/v1/info')).body).toEqual({ api: 1, vault_id: vaultId, service: 'context-hub', name: 'vault' });
});

test('合鍵を作り直すと、動いている窓口でも前の合鍵が使えなくなり、Vaultの印は変わらない。合鍵そのものは残さない', async () => {
  const { config, call, token, vaultId } = await setup();
  const next = await issueAppServerToken(config);
  expect(next).toMatchObject({ vaultId, replaced: true });
  expect((await call('GET', '/v1/info')).status).toBe(401);
  expect((await call('GET', '/v1/info', { token: next.token })).status).toBe(200);
  const file = join(config.statePath, 'app-server.json'), raw = await readFile(file, 'utf8');
  expect(raw).not.toContain(token); expect(raw).not.toContain(next.token);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test('最初は全部、次からは変わった分と消えた分だけを返し、指紋は持っている写しと合う', async () => {
  const { vault, call } = await setup();
  await vault.create('10_projects/sample/NOW.md', '現在地'); await vault.create('00_inbox/a.md', '原文'); await vault.write('POLICY.md', '方針');
  await vault.create('00_inbox/skip.txt', '対象外'); await vault.create('05_files/2026-10/x/a.md', '添付'); await vault.create('90_system/synthesis/a.json', '{}');
  const skip = ['90_system/synthesis'], mirror = new Map<string, string>();
  const pull = async () => {
    const known = Object.fromEntries([...mirror].map(([path, raw]) => [path, hash(raw)])), { status, body } = await call('POST', '/v1/snapshot', { body: JSON.stringify({ skip, known }) });
    expect(status).toBe(200);
    for (const path of body.removed) mirror.delete(path);
    for (const [path, raw] of Object.entries(body.files)) mirror.set(path, raw as string);
    expect(snapshotDigest([...mirror].map(([path, raw]) => [path, hash(raw)] as const))).toBe(body.digest);
    return body;
  };
  const first = await pull();
  expect(mirror.get('10_projects/sample/NOW.md')).toBe('現在地'); expect(mirror.get('POLICY.md')).toBe('方針');
  expect([...mirror.keys()].filter(p => p.startsWith('05_files') || p.endsWith('.txt') || p.startsWith('90_system/synthesis'))).toEqual([]);
  expect(first).toMatchObject({ recognized: true, warnings: [], removed: [] });
  expect((await pull()).files).toEqual({});
  await vault.write('10_projects/sample/NOW.md', '新しい現在地'); await vault.remove('00_inbox/a.md');
  const next = await pull();
  expect(next.files).toEqual({ '10_projects/sample/NOW.md': '新しい現在地' }); expect(next.removed).toEqual(['00_inbox/a.md']);
});

test('symlink・UTF-8でないファイル・上限は、アプリの読み取りと同じ注意にして、読める記録は返す', async () => {
  const { config, vault } = await setup();
  await vault.create('00_inbox/good.md', '読める'); await symlink('/etc/hosts', join(config.vaultPath, '00_inbox/link.md')); await writeFile(join(config.vaultPath, '00_inbox/bad.md'), Buffer.from([0xff, 0xfe]));
  const read = await readVaultSnapshot(config);
  expect([...read.files.keys()]).toContain('00_inbox/good.md');
  expect(read.warnings).toEqual(['読取できないファイル: 00_inbox/bad.md', 'symlinkを除外: 00_inbox/link.md']);
  await vault.write('POLICY.md', '方針');
  const limited = await readVaultSnapshot(config, new Set(), { fileBytes: 10, files: 0, entries: 100, totalBytes: 1_048_576, depth: 12 });
  expect(limited.warnings).toEqual(['読取の上限（ファイル0件・合計1MB）に達したため、00_inboxの一部を読めませんでした。', '読取の上限（ファイル0件・合計1MB）に達したため、POLICY.mdを読めませんでした。']);
});

test('送った依頼は同期で届いた依頼と同じく受け付けられ、送り直しても増えない', async () => {
  const { config, vault, call } = await setup(), path = `/v1/requests/${requestId}`;
  expect((await call('PUT', path, { body: memo() })).body.result).toBe('created');
  expect((await call('PUT', path, { body: memo() })).body.result).toBe('same');
  expect((await call('PUT', path, { body: memo(requestId, '別の内容') })).status).toBe(409);
  await settle(config, `Input/${requestId}.md`);
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readInputs(config)).map(i => i.text)).toEqual(['窓口から送ったメモ']);
  // 受け付けた依頼のファイルが片付いた後に送り直しても、もう一度は置かない。
  await vault.remove(`Input/${requestId}.md`);
  expect((await call('PUT', path, { body: memo() })).body.result).toBe('accepted');
  expect((await call('PUT', path, { body: memo(requestId, '別の内容') })).status).toBe(409);
  expect(await vault.files('Input')).toEqual([]);
});

test('依頼の形・大きさ・受付IDが違うものと、Inputの外への書き込みは断る', async () => {
  const { config, vault, call } = await setup();
  const other = `REQ-${'b2'.repeat(16)}`;
  for (const [path, body, status] of [
    [requestId, '本文だけ', 400], [requestId, memo(other), 400], ['REQ-..%2F..%2Fx', memo(), 400], ['%2e%2e%2fPOLICY', memo(), 400],
    [requestId, memo(requestId, 'あ'.repeat(config.capture.maxInputChars * 2)), 413],
  ] as const) expect((await call('PUT', `/v1/requests/${path}`, { body })).status).toBe(status);
  expect((await call('GET', '/v1/files/POLICY.md')).status).toBe(404); expect((await call('POST', '/v1/snapshot', { body: '[]' })).status).toBe(400);
  expect(await vault.files('Input')).toEqual([]);
});

test('受け付ける前の依頼だけを、送ったときのままなら取り下げる', async () => {
  const { config, vault, call } = await setup(), raw = memo(), path = `/v1/requests/${requestId}`, withdraw = async (sha256 = hash(raw)) => (await call('DELETE', `${path}?sha256=${sha256}`)).body.result;
  expect(await withdraw()).toBe('missing');
  await call('PUT', path, { body: raw });
  expect(await withdraw(hash('別の内容'))).toBe('changed'); expect(await vault.files('Input')).toHaveLength(1);
  expect(await withdraw()).toBe('withdrawn'); expect(await vault.files('Input')).toEqual([]);
  await call('PUT', path, { body: raw }); await vault.create(`90_system/intake/pending/${requestId}.json`, '{}');
  expect(await withdraw()).toBe('started'); await vault.remove(`90_system/intake/pending/${requestId}.json`);
  await settle(config, `Input/${requestId}.md`); await ingest(config);
  expect(await withdraw()).toBe('started'); expect(await vault.files('Input')).toHaveLength(1);
  expect((await call('DELETE', path)).status).toBe(400);
});

test('受付が動いている間の取り下げは、消さずに「処理中」と返す', async () => {
  const { config, vault, call } = await setup(), raw = memo();
  await call('PUT', `/v1/requests/${requestId}`, { body: raw });
  const { status, body } = await new Vault(config).withLock(() => call('DELETE', `/v1/requests/${requestId}?sha256=${hash(raw)}`), 'intake');
  expect(status).toBe(503); expect(body.error).toBe('busy'); expect(await vault.files('Input')).toHaveLength(1);
}, 15_000);

test('本体での失敗の理由は手元にだけ知らせ、端末へは返さない', async () => {
  const { config, call, problems } = await setup();
  await rm(join(config.vaultPath, 'Input'), { recursive: true, force: true }); await symlink(config.statePath, join(config.vaultPath, 'Input'));
  const { status, body } = await call('PUT', `/v1/requests/${requestId}`, { body: memo() });
  expect(status).toBe(500); expect(body).toEqual({ error: 'failed', message: '本体で処理できませんでした' }); expect(problems).toHaveLength(1); expect(problems[0]).toMatch(/^PUT \/v1\/requests\/…: .*symlink/);
});

test('つないだVaultと違う・Vaultの場所が変わった・Vaultを読めないときは、記録を返さず依頼も置かない', async () => {
  const { config, vault, vaultId, call } = await setup(), path = `/v1/requests/${requestId}`, other = `VLT-${'0'.repeat(32)}`;
  for (const [method, target, body] of [['POST', '/v1/snapshot', '{}'], ['PUT', path, memo()], ['DELETE', `${path}?sha256=${hash(memo())}`]] as const) {
    const { status, body: reply } = await call(method, target, { vaultId: other, ...(body ? { body } : {}) });
    expect([status, reply.error]).toEqual([409, 'other_vault']);
  }
  // 同じ状態ディレクトリのまま、設定を別のVaultへ向けた。
  const moved = `${config.vaultPath}-other`; await cp(config.vaultPath, moved, { recursive: true });
  const original = config.vaultPath; config.vaultPath = moved;
  expect((await call('GET', '/v1/info')).body.error).toBe('vault_changed');
  expect((await call('PUT', path, { body: memo() })).status).toBe(503);
  expect((await issueAppServerToken(config)).vaultId).not.toBe(vaultId);
  config.vaultPath = original; const { token } = await issueAppServerToken(config), info = await call('GET', '/v1/info', { token });
  // 中身のないVault（外れたディスクなど）を「全部消えた」と返さない。
  await rename(original, `${original}-away`); await mkdir(original);
  const empty = await call('POST', '/v1/snapshot', { token, vaultId: info.body.vault_id, body: JSON.stringify({ known: { 'POLICY.md': hash('x') } }) });
  expect([empty.status, empty.body.error]).toEqual([503, 'vault_unreadable']);
  expect(await new Vault({ ...config, vaultPath: moved }).files('Input')).toEqual([]); await rename(original, `${original}-empty`); await rename(`${original}-away`, original); expect(await vault.files('Input')).toEqual([]);
});

test('まとめて片付けた古い依頼も、受け付け済みとして答える', async () => {
  const { config, vault, call } = await setup(), raw = memo(), path = `/v1/requests/${requestId}`;
  await call('PUT', path, { body: raw }); await settle(config, `Input/${requestId}.md`); await ingest(config);
  expect((await archiveIntake(config, { olderThanDays: 30, now: new Date(Date.now() + 100 * 86_400_000) })).archived).toBe(1);
  expect(await vault.exists(`90_system/intake/${requestId}.json`)).toBe(false);
  expect((await call('PUT', path, { body: raw })).body.result).toBe('accepted');
  expect((await call('PUT', path, { body: memo(requestId, '別の内容') })).status).toBe(409);
  expect((await call('DELETE', `${path}?sha256=${hash(raw)}`)).body.result).toBe('started');
  expect(await vault.files('Input')).toEqual([]);
});

test('読めない受領記録があっても失敗を繰り返さず、受け付け済みかもしれない依頼を置き直さない', async () => {
  const { vault, call } = await setup(); await vault.create(`90_system/intake/${requestId}.json`, '{}');
  expect((await call('PUT', `/v1/requests/${requestId}`, { body: memo() })).status).toBe(409);
  expect((await call('DELETE', `/v1/requests/${requestId}?sha256=${hash(memo())}`)).body.result).toBe('started');
  expect(await vault.files('Input')).toEqual([]);
});

test('添付を消せなくても、依頼を消せていれば取り下げたと答える', async () => {
  const { config, vault, call } = await setup(); await call('PUT', `/v1/requests/${requestId}`, { body: memo() });
  await mkdir(join(config.vaultPath, 'Input/files', requestId), { recursive: true });
  expect((await call('DELETE', `/v1/requests/${requestId}?sha256=${hash(memo())}`)).body.result).toBe('withdrawn');
  expect(await vault.exists(`Input/${requestId}.md`)).toBe(false);
});

test('変わらないファイルは読み直さず、同じ大きさの書き換え・消えたファイルは見つける', async () => {
  const { config, vault } = await setup(), cache = new Map(), read = () => readVaultSnapshot(config, new Set(), undefined, cache);
  await vault.create('00_inbox/a.md', 'あ'); await vault.create('00_inbox/b.md', 'い'); await settle(config, '00_inbox/a.md');
  // 書かれた直後（ctimeが新しい）のファイルは覚えない。
  await read(); expect(cache.has('00_inbox/a.md')).toBe(false);
  await new Promise(done => setTimeout(done, 3_200));
  const first = await read(), kept = first.files.get('00_inbox/a.md'); expect(kept?.raw).toBe('あ');
  expect((await read()).files.get('00_inbox/a.md')).toBe(kept);
  await vault.write('00_inbox/a.md', 'う'); await settle(config, '00_inbox/a.md'); await vault.remove('00_inbox/b.md');
  const next = await read(); expect(next.files.get('00_inbox/a.md')?.raw).toBe('う'); expect(next.files.has('00_inbox/b.md')).toBe(false); expect(cache.has('00_inbox/b.md')).toBe(false);
}, 15_000);

test('重なった読み取りの要求は、直前に置いた依頼の抜けた一覧を返さない', async () => {
  const { call } = await setup(), pull = () => call('POST', '/v1/snapshot', { body: '{}' });
  const running = pull(); await call('PUT', `/v1/requests/${requestId}`, { body: memo() });
  for (const { body } of await Promise.all([pull(), pull(), pull()])) expect(body.files).toHaveProperty([`Input/${requestId}.md`]);
  expect((await running).status).toBe(200);
});

test('端末が送る途中で切ったのは、本体の失敗として知らせない', async () => {
  const { port, token, vaultId, vault, problems, call } = await setup();
  await new Promise<void>(done => {
    const socket = connect(port, '127.0.0.1', () => { socket.write(`PUT /v1/requests/${requestId} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\nx-context-hub-vault: ${vaultId}\r\ncontent-length: 1000\r\n\r\n途中`); setTimeout(() => { socket.destroy(); done(); }, 100); });
  });
  await new Promise(done => setTimeout(done, 100));
  expect(problems).toEqual([]); expect(await vault.files('Input')).toEqual([]); expect((await call('GET', '/v1/info')).status).toBe(200);
});

test('CLI: 合鍵がなければ動かさず、作れば127.0.0.1だけで待ち受ける', async () => {
  const { config } = await workflowSetup(roots), args = [resolve('packages/core/dist/cli.js'), '--vault', config.vaultPath, '--state', config.statePath, 'app-server'];
  const run = (rest: string[], until?: string) => new Promise<{ code: number | null; out: string; err: string }>(done => {
    const child = spawn(process.execPath, [...args, ...rest], { env: { ...process.env, CONTEXT_HUB_CONFIG: join(config.statePath, 'none.json') } }); let out = '', err = '';
    child.stdout.on('data', d => { out += d; if (until && out.includes(until)) child.kill('SIGTERM'); }); child.stderr.on('data', d => { err += d; }); child.on('close', code => done({ code, out, err }));
  });
  const refused = await run(['run', '--port', '45871']); expect(refused.code).not.toBe(0); expect(refused.err).toContain('合鍵がまだありません');
  const issued = await run(['token']); expect(issued.code).toBe(0); expect(issued.out).toMatch(/^[A-Za-z0-9_-]{43}$/m);
  expect((await run(['run', '--port', '45871'], 'listening')).out).toContain('http://127.0.0.1:45871');
}, 20_000);
