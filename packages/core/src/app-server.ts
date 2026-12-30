import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { z } from 'zod';
import { attachmentTransportPath } from './attachments.js';
import { userFacingError } from './error-message.js';
import { readIntakeArchive } from './intake/archive.js';
import { ackPath, pendingPath } from './intake/paths.js';
import { LockTimeoutError, Vault, fileDigest, hash, parseMarkdown } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * アプリの窓口。ファイル同期を使えない端末（iPadなど）のアプリが、Vaultの記録を読み、依頼（Input）を送る・取り下げるためのHTTPの受け口。
 * - できるのは、記録を読む・新しい依頼を1件置く・まだ受け付けていない依頼を取り下げる、の3つだけ。原文と生成物は書かない。
 *   置いた依頼は、同期で届いた依頼と同じく`ingest`・`cycle`が受け付ける。
 * - 自分のMac（127.0.0.1）だけで待ち受ける。ほかの端末からは、Tailscale Serveなどの暗号化された経路を通す。
 * - すべての要求に合鍵（Bearer）を求める。合鍵そのものは残さず、SHA-256だけを状態ディレクトリに置く。
 */
export const APP_SERVER_API = 1;
export const APP_SERVER_PORT = 8787;

/** アプリが読むフォルダーと、Vault直下の生成物。Mac・Androidのアプリ（VaultBridge）と同じ。 */
const FOLDERS = ['00_inbox', '10_projects', '20_ideas', '30_knowledge', '40_people', 'Input', '90_system'];
const ROOT_FILES = ['POLICY.md', 'REVIEW.md'];
/** `ctx init`が必ず作るフォルダー。これがなければ、ディスクが外れて空のフォルダーだけが残ったなど、Vaultそのものを読めていないとみなす。 */
const REQUIRED_FOLDERS = ['00_inbox', '90_system'];
/** 読み取りの上限。アプリの上限と同じ。 */
export const SNAPSHOT_LIMITS = { fileBytes: 1_048_576, files: 20_000, entries: 100_000, totalBytes: 64 * 1_048_576, depth: 12 };
export type SnapshotLimits = typeof SNAPSHOT_LIMITS;
/** 前回の一覧（パスとハッシュ）を含む要求の上限。 */
const SNAPSHOT_REQUEST_BYTES = 8 * 1_048_576;
/** 取り下げでロックを待つ時間。受付ロックとWriterロックで続けて待っても、アプリの待ち時間（30秒）より短くする。 */
const WITHDRAW_LOCK_WAIT_MS = 5_000;

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const requestIdPattern = /^REQ-[a-f0-9]{32}$/;
const stateSchema = z.object({
  schema_version: z.literal(1),
  /** このVaultの印。アプリは、つないだVaultが変わっていないかをこれで確かめる。 */
  vault_id: z.string().regex(/^VLT-[a-f0-9]{32}$/),
  /** 印を付けたVaultの場所（実際のパス）のSHA-256。設定のVaultが別の場所に変わったら、前の印のまま別の記録を渡さない。 */
  vault_path_sha256: digestSchema,
  token_sha256: digestSchema,
  issued_at: z.string().datetime(),
}).strict();
export type AppServerState = z.infer<typeof stateSchema>;
const statePath = (config: HubConfig) => join(resolve(config.statePath), 'app-server.json');

export async function readAppServerState(config: HubConfig): Promise<AppServerState | undefined> {
  let raw: string;
  try {
    const handle = await open(statePath(config), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { raw = await handle.readFile('utf8'); } finally { await handle.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try { return stateSchema.parse(JSON.parse(raw)); }
  catch { throw new Error('アプリの窓口の設定が壊れています。状態ディレクトリのapp-server.jsonを確かめてください'); }
}

const vaultPathHash = async (config: HubConfig) => hash(await realpath(resolve(config.vaultPath)));

/** 合鍵を新しく作る。前の合鍵は使えなくなる。Vaultの印は、設定のVaultの場所が変わったときだけ新しくする。合鍵そのものは、この戻り値でしか分からない。 */
export async function issueAppServerToken(config: HubConfig, now = new Date()): Promise<{ token: string; vaultId: string; replaced: boolean }> {
  const previous = await readAppServerState(config), token = randomBytes(32).toString('base64url'), vaultPath = await vaultPathHash(config);
  const state: AppServerState = { schema_version: 1, vault_id: previous?.vault_path_sha256 === vaultPath ? previous.vault_id : `VLT-${randomBytes(16).toString('hex')}`, vault_path_sha256: vaultPath, token_sha256: hash(token), issued_at: now.toISOString() };
  const target = statePath(config), directory = resolve(config.statePath), temp = `${target}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('状態ディレクトリのsymlinkは禁止です');
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, target);
  } catch (error) { await unlink(temp).catch(() => {}); throw error; }
  return { token, vaultId: state.vault_id, replaced: previous !== undefined };
}

interface SnapshotFile { raw: string; sha256: string; bytes: number }
/** unreadは、あるのにOSが読ませなかったファイル。消えたものとは分ける。 */
export interface VaultSnapshotRead { files: Map<string, SnapshotFile>; unread: Set<string>; warnings: string[]; recognized: boolean }
/** 前回の読み取り。大きさ・時刻・inodeが変わらないファイルは、本文を読み直さずに使う。 */
type SnapshotCache = Map<string, { stamp: string; file: SnapshotFile }>;
/** 更新時刻の粒度を見込んで、読み始めの直前（この時間以内）に書かれたファイルは次回も読み直す。アプリの読み取りと同じ。 */
const RACY_MS = 3_000;

/** Vaultのフォルダーを読めなかった。端末は受け取った一覧にない記録を写しから消すので、読めた分だけを返さず、読み取り全体を失敗にする。 */
class VaultUnreadableError extends Error {
  constructor(what: string, cause?: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    super(`Vaultを読み切れませんでした: ${what}${code ? `（${code}）` : ''}`);
  }
}
/** 権限が外れた・ディスクが外れたなど、OSが読ませなかった失敗か（Nodeが名前を持たない番号の失敗も含む）。symlink・大きすぎる・文字コードの違いのような、記録そのものの問題は含めない。 */
const isIoFailure = (error: unknown) => { const code = (error as NodeJS.ErrnoException).code; return typeof code === 'string' && /^(E(?!RR_)[A-Z]|Unknown system error)/.test(code) && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code); };
/** Vaultのフォルダーそのものの印。読む間に外れた・入れ替わったことに気付くため。 */
const vaultMark = async (config: HubConfig) => {
  try { const info = await stat(resolve(config.vaultPath)); return `${info.dev}:${info.ino}`; }
  catch (error) { throw new VaultUnreadableError('Vaultのフォルダー', error); }
};
/** Vaultの中身がその場所にあるか。空のフォルダーに依頼を置いたり、そこを見て「依頼はない」と答えたりしないため、読み書きの前に確かめる。 */
async function requireVault(config: HubConfig): Promise<void> {
  for (const folder of REQUIRED_FOLDERS) {
    let directory: boolean;
    try { directory = (await lstat(join(resolve(config.vaultPath), folder))).isDirectory(); }
    catch (error) { throw new VaultUnreadableError(folder, error); }
    if (!directory) throw new VaultUnreadableError(folder);
  }
}

/**
 * アプリが読む記録（.md・.json）をすべて読む。読む場所・上限・注意の文は、Mac・Androidのアプリの読み取りと同じ。
 * OSがフォルダーを読ませなかったとき・読む間にVaultが外れたときは、消えたものと取り違えないよう、VaultUnreadableErrorを投げる。
 * 読めないのがファイルだけなら、1件のために全体を止めず、unreadに分けて続ける。
 */
export async function readVaultSnapshot(config: HubConfig, skip: ReadonlySet<string> = new Set(), limits: SnapshotLimits = SNAPSHOT_LIMITS, cache: SnapshotCache = new Map()): Promise<VaultSnapshotRead> {
  const vault = new Vault(config), files: VaultSnapshotRead['files'] = new Map(), unread = new Set<string>(), warnings: string[] = [];
  const limitWarning = `読取の上限（ファイル${limits.files}件・合計${Math.floor(limits.totalBytes / 1_048_576)}MB）に達したため、`;
  class OverLimit extends Error {}
  let entries = 0, count = 0, total = 0;
  const mark = await vaultMark(config), present: string[] = [];
  const settled = Date.now() - RACY_MS;
  const readFileAt = async (path: string, absolute: string): Promise<void> => {
    if (++count > limits.files) throw new OverLimit();
    let file: SnapshotFile;
    try {
      // 本文より先に時刻を取る（読む間に書き換えられたら、次回の時刻が変わって読み直す）。
      const info = await lstat(absolute), stamp = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`, kept = cache.get(path);
      if (info.isFile() && kept?.stamp === stamp) file = kept.file;
      else {
        cache.delete(path);
        const bytes = await vault.readBytes(path, limits.fileBytes);
        if (bytes === undefined) return;
        file = { raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
        if (Math.max(info.mtimeMs, info.ctimeMs) < settled) cache.set(path, { stamp, file });
      }
    } catch (error) {
      if (isIoFailure(error)) unread.add(path);
      // 一覧を見た後に消えたファイルは、もうないものとして扱う。
      if (!isMissing(error)) warnings.push(`読取できないファイル: ${path}`);
      return;
    }
    total += file.bytes;
    if (total > limits.totalBytes) throw new OverLimit();
    files.set(path, file);
  };
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > limits.depth) { warnings.push('深さの上限に達しました。'); return; }
    let absolute: string, found;
    // 一覧を見た後に消えたフォルダーも、もうないものとして扱う（残りのフォルダーは読む）。
    try { absolute = await vault.path(dir); found = await readdir(absolute, { withFileTypes: true }); }
    catch (error) {
      if (isIoFailure(error)) throw new VaultUnreadableError(dir, error);
      // symlinkやファイルに置き換わったフォルダーは、そこだけを除く。
      if (!isMissing(error)) warnings.push(`フォルダーの読取を中断: ${dir}`);
      return;
    }
    for (const entry of found.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (++entries > limits.entries) throw new OverLimit();
      if (entry.name.startsWith('.') || entry.name.endsWith('.tmp')) continue;
      const path = `${dir}/${entry.name}`;
      if (skip.has(path)) continue;
      if (entry.isSymbolicLink()) { warnings.push(`symlinkを除外: ${path}`); continue; }
      if (entry.isDirectory()) { await visit(path, depth + 1); continue; }
      if (entry.isFile() && /\.(md|json)$/.test(entry.name)) await readFileAt(path, join(absolute, entry.name));
    }
  };
  // どのフォルダーがあるかは、本文より先にすべて確かめる（上限で途中までしか読まなくても、Vaultと分かるように）。
  for (const folder of FOLDERS) {
    try { if (await vault.exists(folder)) present.push(folder); }
    catch (error) {
      if (isIoFailure(error)) throw new VaultUnreadableError(folder, error);
      warnings.push(`フォルダーの読取を中断: ${folder}`);
    }
  }
  let over = false;
  for (const folder of present) {
    try {
      await visit(folder, 1);
    } catch (error) {
      if (error instanceof VaultUnreadableError || isIoFailure(error)) throw error instanceof VaultUnreadableError ? error : new VaultUnreadableError(folder, error);
      if (error instanceof OverLimit) { warnings.push(`${limitWarning}${folder}の一部を読めませんでした。`); over = true; break; }
      warnings.push(`フォルダーの読取を中断: ${folder}`);
    }
  }
  for (const name of ROOT_FILES) {
    try {
      if (over) { if (await vault.exists(name)) warnings.push(`${limitWarning}${name}を読めませんでした。`); continue; }
      if (await vault.exists(name)) await readFileAt(name, await vault.path(name));
    } catch (error) {
      if (error instanceof VaultUnreadableError || isIoFailure(error)) throw error instanceof VaultUnreadableError ? error : new VaultUnreadableError(name, error);
      if (error instanceof OverLimit) { warnings.push(`${limitWarning}${name}を読めませんでした。`); over = true; } else warnings.push(`読取できないファイル: ${name}`);
    }
  }
  // 読む間にVaultが外れると、残りは「ない」と見える。始めにあったものが終わりにもあることを確かめる。
  if (await vaultMark(config) !== mark) throw new VaultUnreadableError('読む間にVaultが入れ替わりました');
  for (const folder of present) {
    if (!await vault.exists(folder).catch(() => false)) throw new VaultUnreadableError(folder);
  }
  for (const path of cache.keys()) if (!files.has(path)) cache.delete(path);
  return { files, unread, warnings, recognized: REQUIRED_FOLDERS.every(folder => present.includes(folder)) };
}
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * 記録の読み取りをまとめる。前回から変わらないファイルは読み直さず、読んでいる間に届いた要求は、その次の1回を分け合う
 * （始まっている読み取りには加えない。直前に置いた依頼が抜けた一覧を返さないため）。
 */
class SnapshotReader {
  private cache: SnapshotCache = new Map();
  private cached = '';
  private readonly waiting = new Map<string, Promise<VaultSnapshotRead>>();
  private tail: Promise<unknown> = Promise.resolve();
  read(config: HubConfig, skip: string[]): Promise<VaultSnapshotRead> {
    const key = JSON.stringify([resolve(config.vaultPath), [...skip].sort()]), queued = this.waiting.get(key);
    if (queued) return queued;
    const next = this.tail.then(() => {
      this.waiting.delete(key);
      if (this.cached !== key) { this.cache = new Map(); this.cached = key; }
      return readVaultSnapshot(config, new Set(skip), SNAPSHOT_LIMITS, this.cache);
    });
    this.waiting.set(key, next); this.tail = next.catch(() => {});
    return next;
  }
}

/** 記録の一覧の指紋。アプリは、差分を当てた後の自分の写しがこれと同じかを確かめる。 */
export function snapshotDigest(hashes: Iterable<readonly [path: string, sha256: string]>): string {
  return hash([...hashes].map(([path, sha256]) => `${path}\0${sha256}`).sort().join('\n'));
}

/** 依頼を置いた結果。createdは新しく置いた、sameは同じ依頼がもうある、acceptedは本体がもう受け付けている。conflictは同じ受付IDの別の内容。 */
export type PutRequestResult = 'created' | 'same' | 'accepted' | 'conflict';
export async function putRequest(config: HubConfig, id: string, raw: string): Promise<PutRequestResult> {
  const vault = new Vault(config), path = `Input/${id}.md`, sha256 = hash(raw);
  for (let attempt = 0; ; attempt++) {
    const accepted = await acceptedHash(vault, id);
    if (accepted !== undefined) return accepted === sha256 ? 'accepted' : 'conflict';
    if (await vault.create(path, raw)) return 'created';
    const found = await fileDigest(await vault.path(path), maxRequestBytes(config));
    // 見比べる前に片付いた（受け付けられた・消された）ときは、もう一度だけ確かめ直す。
    if (found || attempt) return found?.sha256 === sha256 ? 'same' : 'conflict';
  }
}
const acceptedSchema = z.object({ request_id: z.string(), request_hash: digestSchema });
/** 受け付けた依頼の内容のハッシュ。受領記録と、受け付けた古い依頼のまとめを見る。受け付けたが内容を確かめられなければnull、受け付けていなければundefined。 */
async function acceptedHash(vault: Vault, id: string): Promise<string | null | undefined> {
  const raw = await vault.read(ackPath(id));
  if (raw !== undefined) {
    // 新しい版の本体が書いた受領記録でも答えられるよう、要る欄だけを読む。
    try { const receipt = acceptedSchema.parse(JSON.parse(raw)); return receipt.request_id === id ? receipt.request_hash : null; } catch { return null; }
  }
  const archive = await readIntakeArchive(vault, { verify: false });
  return archive.unreadable.has(id) ? null : archive.entries.get(id)?.requestHash;
}
const maxRequestBytes = (config: HubConfig) => config.capture.maxInputChars * 4 + 8192;

/** 取り下げの結果。アプリのファイル操作の取り下げと同じ語（withdrawn・missing・changed・started）。 */
export type WithdrawResult = 'withdrawn' | 'missing' | 'changed' | 'started';
/** まだ受け付けていない依頼を、内容が送ったときのままのときだけ消す。受付と重ならないよう、受付ロックの中で確かめて消す。 */
export async function withdrawRequest(config: HubConfig, id: string, expected: string): Promise<WithdrawResult> {
  const vault = new Vault(config), path = `Input/${id}.md`, waitMs = WITHDRAW_LOCK_WAIT_MS;
  return vault.withLock(async () => {
    if (await acceptedHash(vault, id) !== undefined || await vault.exists(pendingPath(id))) return 'started';
    const found = await fileDigest(await vault.path(path), maxRequestBytes(config));
    if (!found) return 'missing';
    if (found.sha256 !== expected) return 'changed';
    await vault.withLock(async () => {
      await vault.remove(path);
      // 依頼を消した後の失敗は取り下げを止めない。残った添付は`ctx doctor`が示す。
      await vault.remove(attachmentTransportPath(id)).catch(() => {});
    }, 'writer', { waitMs });
    return 'withdrawn';
  }, 'intake', { waitMs });
}

class HttpError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  try {
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) throw new HttpError(413, 'too_large', '送られた内容が大きすぎます');
      chunks.push(chunk);
    }
  } catch (error) {
    // 端末が途中で切った（アプリが裏へ回ったなど）のは、本体の失敗として知らせない。
    if (error instanceof HttpError || request.complete) throw error;
    throw new HttpError(400, 'aborted', '送る途中で切れました');
  }
  return Buffer.concat(chunks);
}
const utf8 = (bytes: Buffer): string => {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new HttpError(400, 'invalid', '文字コードがUTF-8ではありません'); }
};
const packetRequestId = (raw: string): unknown => { try { return parseMarkdown(raw).meta.request_id; } catch { return undefined; } };
const compress = promisify(gzip);
const snapshotRequestSchema = z.object({
  /** 読まない場所（アプリが使わない本体の記録）。 */
  skip: z.array(z.string().min(1).max(300)).max(200).default([]),
  /** アプリが持っている写しの、パスごとのSHA-256。 */
  known: z.record(z.string().min(1).max(1024), digestSchema).default({}),
}).strict();

const problemOf = (error: unknown) => { const code = (error as NodeJS.ErrnoException)?.code; return `${userFacingError(error)}${typeof code === 'string' ? `（${code}）` : ''}`; };
export interface AppServerOptions { onProblem?: (problem: string) => void }

/** 窓口のHTTPサーバーを作る（待ち受けは始めない）。loadは要求のたびに設定を読む。 */
export function createAppServer(load: () => Promise<HubConfig>, options: AppServerOptions = {}): Server {
  const reader = new SnapshotReader();
  const handle = async (request: IncomingMessage): Promise<{ status: number; body: object }> => {
    const config = await load(), state = await readAppServerState(config);
    if (!state) throw new HttpError(503, 'not_ready', '合鍵がまだありません。ctx app-server tokenで作ってください');
    const token = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token || !timingSafeEqual(Buffer.from(hash(token), 'hex'), Buffer.from(state.token_sha256, 'hex'))) throw new HttpError(401, 'unauthorized', '合鍵が違います');
    if (await vaultPathHash(config).catch(() => undefined) !== state.vault_path_sha256) throw new HttpError(503, 'vault_changed', '合鍵を作ったときのVaultがありません。場所を変えたときは、ctx app-server tokenで合鍵を作り直してください');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1'), about = { api: APP_SERVER_API, vault_id: state.vault_id };
    if (url.pathname === '/v1/info' && request.method === 'GET') return { status: 200, body: { ...about, service: 'context-hub', name: basename(resolve(config.vaultPath)) } };
    // 前につないだVaultあての依頼や写しを、別のVaultのものと混ぜない。
    const expectVault = async () => {
      if (request.headers['x-context-hub-vault'] !== state.vault_id) throw new HttpError(409, 'other_vault', 'つないだVaultが違います');
      await requireVault(config);
    };
    if (url.pathname === '/v1/snapshot' && request.method === 'POST') {
      await expectVault();
      let asked: z.infer<typeof snapshotRequestSchema>;
      const text = utf8(await readBody(request, SNAPSHOT_REQUEST_BYTES));
      try { asked = snapshotRequestSchema.parse(JSON.parse(text)); } catch { throw new HttpError(400, 'invalid', '要求の形が正しくありません'); }
      const { files, unread, warnings, recognized } = await reader.read(config, asked.skip), known = new Map(Object.entries(asked.known));
      // 読めないVaultを「全部消えた」と返して、端末の写しを空にさせない。
      if (!recognized) throw new VaultUnreadableError('Vaultのフォルダー');
      // 読めなかったファイルは、端末にある写しをそのまま残させる（指紋も、残した写しを含めて計算する）。
      const kept = [...known].filter(([path]) => unread.has(path));
      const changed = Object.fromEntries([...files].filter(([path, file]) => known.get(path) !== file.sha256).map(([path, file]) => [path, file.raw]));
      return { status: 200, body: { ...about, files: changed, removed: [...known.keys()].filter(path => !files.has(path) && !unread.has(path)), digest: snapshotDigest([...[...files].map(([path, file]) => [path, file.sha256] as const), ...kept]), warnings, recognized } };
    }
    const id = /^\/v1\/requests\/([^/]+)$/.exec(url.pathname)?.[1];
    if (id !== undefined && (request.method === 'PUT' || request.method === 'DELETE')) {
      await expectVault();
      if (!requestIdPattern.test(id)) throw new HttpError(400, 'invalid', '受付IDの形が正しくありません');
      if (request.method === 'PUT') {
        const raw = utf8(await readBody(request, maxRequestBytes(config)));
        // 中身の確かめは受付（ingest）が行う。ここでは、別の受付IDの依頼を置き違えないことだけを確かめる。
        if (packetRequestId(raw) !== id) throw new HttpError(400, 'invalid', '依頼の形が正しくありません');
        const result = await putRequest(config, id, raw);
        if (result === 'conflict') throw new HttpError(409, 'conflict', '同じ受付IDの別の依頼があります');
        return { status: result === 'created' ? 201 : 200, body: { ...about, result } };
      }
      const expected = digestSchema.safeParse(url.searchParams.get('sha256'));
      if (!expected.success) throw new HttpError(400, 'invalid', '取り下げる依頼のハッシュが正しくありません');
      return { status: 200, body: { ...about, result: await withdrawRequest(config, id, expected.data) } };
    }
    throw new HttpError(404, 'not_found', 'この窓口にはない操作です');
  };
  const respond = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    let result: { status: number; body: object };
    try { result = await handle(request); }
    catch (error) {
      if (error instanceof HttpError) result = { status: error.status, body: { error: error.code, message: error.message } };
      else if (error instanceof LockTimeoutError) result = { status: 503, body: { error: 'busy', message: '本体が処理中です。少し待ってからもう一度試してください' } };
      else if (error instanceof VaultUnreadableError) {
        options.onProblem?.(error.message);
        result = { status: 503, body: { error: 'vault_unreadable', message: 'Vaultのフォルダーを読めません' } };
      } else {
        // 理由はMac miniの記録にだけ残し、端末へは返さない。
        options.onProblem?.(`${request.method} ${(request.url ?? '').split(/[?]/)[0]!.replace(/REQ-.*/, '…')}: ${problemOf(error)}`);
        result = { status: 500, body: { error: 'failed', message: '本体で処理できませんでした' } };
      }
    }
    let body: Buffer = Buffer.from(JSON.stringify(result.body), 'utf8');
    const zipped = body.length > 1024 && /\bgzip\b/.test(String(request.headers['accept-encoding'] ?? ''));
    if (zipped) body = await compress(body);
    if (response.destroyed) return;
    response.writeHead(result.status, {
      'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      ...(zipped ? { 'content-encoding': 'gzip' } : {}),
      // 途中で読むのをやめた要求の残りを、次の要求と取り違えない。
      ...(request.complete ? {} : { connection: 'close' }),
    });
    response.end(body);
  };
  const server = createServer((request, response) => {
    respond(request, response).catch(error => { options.onProblem?.(problemOf(error)); response.destroy(); });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  return server;
}

/** 窓口を動かす。127.0.0.1だけで待ち受け、待ち受けを始めたらそのポートを返す。 */
export async function startAppServer(load: () => Promise<HubConfig>, port: number, options: AppServerOptions = {}): Promise<{ server: Server; port: number }> {
  const server = createAppServer(load, options);
  await new Promise<void>((done, fail) => {
    server.once('error', error => fail((error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? new Error(`ポート${port}はほかの処理が使っています。--portで別の番号を指定してください`) : error));
    server.listen(port, '127.0.0.1', done);
  });
  const address = server.address();
  return { server, port: typeof address === 'object' && address ? address.port : port };
}
