import { constants, openSync, readFileSync, closeSync, unlinkSync, rmdirSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { mkdir, lstat, realpath, readdir, open, rename, link, unlink, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { parse, stringify } from 'yaml';
import type { HubConfig } from './types.js';

export const VAULT_DIRS = ['00_inbox', '10_projects', '20_ideas', '30_knowledge', '90_system/candidates', '90_system/receipts/events', '90_system/approvals', '90_system/conflicts'];
/**
 * Writerロックの1区間だけ有効な読み取りの使い回し。00_inboxの全件などを、1区間で何度も読み直さないために使う。
 * 区間内のVault経由の書き込み・削除で、依存する場所の値を捨てる。区間の外（ロックなし）では使い回さない。
 * 値は呼び出しごとに複製して返す（呼び出し側が変えても他へ影響しない）。
 */
const lockSection = new AsyncLocalStorage<{ vault: string; memo: Map<string, { deps: string[]; value: Promise<unknown> }> }>();
export async function readOncePerLock<T>(config: HubConfig, key: string, deps: string[], load: () => Promise<T>): Promise<T> {
  const section = lockSection.getStore();
  if (!section || section.vault !== resolve(config.vaultPath)) return load();
  let entry = section.memo.get(key);
  if (!entry) {
    const value = load();
    entry = { deps, value };
    section.memo.set(key, entry);
    value.catch(() => { if (section.memo.get(key)?.value === value) section.memo.delete(key); });
  }
  return structuredClone(await entry.value) as T;
}
function forgetReads(vaultPath: string, rel: string): void {
  const section = lockSection.getStore();
  if (!section || section.vault !== resolve(vaultPath)) return;
  for (const [key, entry] of section.memo) if (entry.deps.some(dep => rel === dep || rel.startsWith(`${dep}/`))) section.memo.delete(key);
}
export function hash(text: string): string { return createHash('sha256').update(text).digest('hex'); }
export function markdown(meta: Record<string, unknown>, text: string): string { return `---\n${stringify(meta)}---\n${text}`; }
export function parseMarkdown(content: string): { meta: Record<string, unknown>; text: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  if (!match) throw new Error('frontmatter がありません');
  const meta: unknown = parse(match[1], { maxAliasCount: 0 });
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('frontmatter が不正です');
  return { meta: meta as Record<string, unknown>, text: content.slice(match[0].length) };
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}
const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

async function vaultRoot(config: HubConfig): Promise<string> {
  const given = resolve(config.vaultPath);
  if ((await lstat(given)).isSymbolicLink()) throw new Error('Vaultルートのsymlinkは禁止です');
  return realpath(given);
}
function outsideVault(root: string, path: string): void {
  const rel = relative(root, path);
  if (!rel || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) throw new Error('ロック・状態はVault外に置いてください');
}
function localLockRoot(): string {
  if (!process.getuid) throw new Error('ローカルロックにはPOSIXの利用者IDが必要です');
  return join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `context-hub-${process.getuid()}-locks`);
}
async function directoryInfo(path: string) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('ロックのパスはsymlinkでないディレクトリが必要です');
    return info;
  } catch (error) { if (missing(error)) return undefined; throw error; }
}
async function validateLockRoot(): Promise<void> {
  const info = await directoryInfo(localLockRoot());
  if (info && (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)) throw new Error('ロックディレクトリの所有者・権限が不正です');
}

/**
 * writer: Vaultへ書き込む短い区間の排他。capture・承認・受付・整理の書き込みが共有する。
 * organize: 整理実行全体の排他。モデル呼び出し中はwriterを解放し、整理同士の重複送信だけを防ぐ。
 * intake: 受付（ingest）で依頼を処理する区間の排他。見張り（ingest --watch）とcycleが、同じ依頼を同時に処理しないようにする。
 *   取る順は intake → writer（writerを持ったままintakeを取らない）。
 */
export type LockScope = 'writer' | 'organize' | 'intake';
export const LOCK_SCOPES: readonly LockScope[] = ['writer', 'organize', 'intake'];
/** ロックの表示名（警告・doctor用）。 */
export const lockScopeNames: Record<LockScope, string> = { writer: 'Writer', organize: '整理', intake: '受付' };
/** statePathやTMPDIRが変わっても同じ実Vaultには同じ利用者ローカルロックを使う。 */
export async function lockPath(config: HubConfig, scope: LockScope = 'writer'): Promise<string> {
  const root = await vaultRoot(config);
  outsideVault(root, localLockRoot());
  await validateLockRoot();
  return join(localLockRoot(), `${hash(root).slice(0, 24)}${scope === 'writer' ? '' : `.${scope}`}.lock`);
}
async function ensureLockRoot(): Promise<void> {
  try { await mkdir(localLockRoot(), { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await validateLockRoot();
}
interface LockOwner { pid: number; token: string; createdAt: string }
async function readLockOwner(lock: string) {
  const handle = await open(join(lock, 'owner.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('ロック所有者の記録が不正です');
    const owner: LockOwner = JSON.parse(await handle.readFile('utf8'));
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== 'string' || !owner.token || typeof owner.createdAt !== 'string' || !Number.isFinite(Date.parse(owner.createdAt))) throw new Error('ロック所有者の記録が不正です。全Writer停止後に手動で確認してください');
    return { owner, info };
  } finally { await handle.close(); }
}

/** 明示的な復旧専用。判断不能な所有者や回収残骸は手動確認に留める。 */
/** 所有者の記録のないロックを外してよいまでの時間。 */
const staleOwnerlessLockMs = 60_000;
export async function unlockVault(config: HubConfig, scope: LockScope = 'writer'): Promise<boolean> {
  const lock = await lockPath(config, scope), reaper = `${lock}.reap`;
  await ensureLockRoot();
  try { await mkdir(reaper, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('ロック回収中または回収残骸があります。全Writer停止後に手動で確認してください');
    throw error;
  }
  try {
    const directory = await directoryInfo(lock);
    if (!directory) return false;
    let record: Awaited<ReturnType<typeof readLockOwner>>;
    try { record = await readLockOwner(lock); }
    catch (error) {
      // 所有者の記録がない・読めないロックは、作った処理が記録を書く前に止まったもの。作ってから十分に時間が経っていれば外す
      // （書いている途中のロックを外さないよう、新しいものは外さない）。
      // 壊れた（中身のある）記録は、手で確かめられるよう外さない。
      const empty = missing(error) || (await lstat(join(lock, 'owner.json')).then(i => i.isFile() && i.size === 0, () => false));
      if (!empty) throw error;
      if (Date.now() - directory.mtimeMs < staleOwnerlessLockMs) throw new Error('ロック所有者の記録がまだありません。しばらく待ってから解除してください');
      // 見た後に別の処理がロックを取り直していたら外さない（同じディレクトリで、所有者の記録もまだないときだけ外す）。
      const currentDirectory = await directoryInfo(lock);
      if (!currentDirectory || currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino || currentDirectory.mtimeMs !== directory.mtimeMs) throw new Error('ロック所有者が変化したため解除を中止しました');
      await unlink(join(lock, 'owner.json')).catch(e => { if (!missing(e)) throw e; });
      await rmdir(lock);
      return true;
    }
    try { process.kill(record.owner.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('所有者の生存を確認できないためロックを解除できません');
      const currentDirectory = await directoryInfo(lock), current = await readLockOwner(lock);
      if (!currentDirectory || currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino || current.info.dev !== record.info.dev || current.info.ino !== record.info.ino || current.owner.token !== record.owner.token || current.owner.pid !== record.owner.pid) throw new Error('ロック所有者が変化したため解除を中止しました');
      await unlink(join(lock, 'owner.json'));
      await rmdir(lock);
      return true;
    }
    throw new Error('所有者が稼働中のためロックを解除できません');
  } finally { await rmdir(reaper); }
}

/** この処理が保持しているロック（パス→所有者の印）。シグナルで終了するときに解放する。 */
const heldLocks = new Map<string, string>();
/**
 * 保持中のロックを同期的に解放する。所有者の記録がこの処理の印と一致するものだけを消す（他の処理のロックや判断できない残骸は触らない）。
 * 死んだ処理のロック残骸の回収は、従来どおりdoctor --unlockの明示操作に限る。
 */
export function releaseHeldLocksSync(): void {
  for (const [lock, token] of heldLocks) {
    try {
      const fd = openSync(join(lock, 'owner.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      let owner: Partial<LockOwner>;
      try { owner = JSON.parse(readFileSync(fd, 'utf8')); } finally { closeSync(fd); }
      if (owner.token === token && owner.pid === process.pid) { unlinkSync(join(lock, 'owner.json')); rmdirSync(lock); }
    } catch { /* 解放できないロックはdoctorで示す。 */ }
  }
  heldLocks.clear();
}
/**
 * CLI用。SIGINT・SIGTERM・SIGHUPで終了するとき、保持中のロックを解放してから終了する。
 * 書き込みは一時ファイルからの置き換えで、途中で止まった操作は記録から回復する設計のため、解放してから終了しても整合性は保たれる。
 */
export function releaseLocksOnSignal(): void {
  // onceにすると、片付けを待つ間（onExitSignal。同期で待つ）に同じ合図をもう一度受けたとき、処理が外れていて既定の動きで即座に終わり、ロックが残る。
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {
    for (const hook of exitHooks) { try { hook(); } catch { /* 片付けの失敗で終了を止めない */ } }
    releaseHeldLocksSync();
    process.exit(128 + osConstants.signals[signal]);
  });
}
const exitHooks = new Set<() => void>();
/** 合図で終了する直前に呼ぶ片付け（同期処理だけ）。子プロセスを止めるのに使う。 */
export function onExitSignal(hook: () => void): void { exitHooks.add(hook); }

/** ファイルの複製（Vault.copyFileIn）を止めた理由。not-fileは通常のファイルでない、existsは同じ場所に別の内容がある。 */
export class FileCopyError extends Error {
  constructor(readonly code: 'not-file' | 'too-large' | 'mismatch' | 'exists') {
    super(`ファイルを複製できません: ${code}`);
    this.name = 'FileCopyError';
  }
}
/** ファイルの大きさとSHA-256。symlinkは辿らない。無ければundefined、上限を超えればFileCopyError。 */
export async function fileDigest(path: string, maxBytes: number): Promise<{ bytes: number; sha256: string } | undefined> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (missing(error)) return undefined; throw error; }
  try {
    if (!(await handle.stat()).isFile()) throw new FileCopyError('not-file');
    const digest = createHash('sha256'), buffer = Buffer.alloc(1 << 20); let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > maxBytes) throw new FileCopyError('too-large');
      digest.update(buffer.subarray(0, bytesRead));
    }
    return { bytes: size, sha256: digest.digest('hex') };
  } finally { await handle.close(); }
}
/** ロックを待ち時間内に取れなかったこと。一時的な混雑として、呼び出し側が次回へ回せるように区別する。 */
export class LockTimeoutError extends Error {
  constructor(readonly scope: LockScope) {
    super({ writer: '別のWriterまたはロック残骸があります。ctx doctorで確認してください', organize: '別の整理処理が実行中か、整理ロックの残骸があります。ctx doctorで確認してください', intake: '別の受付処理が実行中か、受付ロックの残骸があります。ctx doctorで確認してください' }[scope]);
    this.name = 'LockTimeoutError';
  }
}
/** ロックを待つ時間。通常は10秒で諦め、裏で動く処理は、相手が動いている間だけ長く待てる。 */
const LOCK_WAIT_MS = 10_000;
const lockPatience = new AsyncLocalStorage<{ /** 通常の10秒を超えて待てる残りの時間（fnの中のすべてのロックの合計）。 */ extraMs: number }>();
/** 裏で動く処理（cycle・受付の見張り）どうしが重なったときに待つ時間。 */
export const BACKGROUND_LOCK_WAIT_MS = 60_000;
/**
 * fnの中で取るロックを、持ち主の処理が動いている間はwaitMsまで待つ。長く待つ分はfn全体で1つの持ち時間から使い、
 * 使い切った後は通常の待ち時間に戻す。持ち主がいない残骸には、通常の待ち時間を過ぎたら諦める
 * （どちらも、待ち続けて定期処理の制限時間を使い切らないため）。
 */
export function waitingForLocks<T>(fn: () => Promise<T>, waitMs = BACKGROUND_LOCK_WAIT_MS): Promise<T> { return lockPatience.run({ extraMs: Math.max(0, waitMs - LOCK_WAIT_MS) }, fn); }
/** ロックの持ち主が動いているか。ロックがもうないときも、取り直せるのでtrue。所有者の記録を読めない・回収中（の残骸）のときはfalse。 */
async function lockHolderAlive(lock: string): Promise<boolean> {
  try {
    if (await directoryInfo(`${lock}.reap`)) return false;
    if (!await directoryInfo(lock)) return true;
    const { owner } = await readLockOwner(lock);
    try { process.kill(owner.pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  } catch { return false; }
}
export class Vault {
  constructor(readonly config: HubConfig) {}
  private async root(): Promise<string> {
    return vaultRoot(this.config);
  }
  async path(rel: string, makeParents = false): Promise<string> {
    if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).some(p => p === '..' || p === '.' || !p)) throw new Error('許可されない相対パスです');
    const root = await this.root();
    const parts = rel.split('/'); let current = root;
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) throw new Error('symlinkを経由する操作は禁止です');
        if (i < parts.length - 1 && !info.isDirectory()) throw new Error('親パスがディレクトリではありません');
      } catch (error) {
        if (!missing(error)) throw error;
        if (makeParents && i < parts.length - 1) { await mkdir(current, { mode: 0o700 }); await syncDirectory(dirname(current)); }
      }
    }
    return current;
  }
  async init(): Promise<void> {
    await mkdir(resolve(this.config.vaultPath), { recursive: true, mode: 0o700 });
    await this.root();
    await this.withLock(async () => {
      for (const rel of VAULT_DIRS) await this.path(`${rel}/.check`, true);
      const {policyInventory}=await import('./policy-manifest.js');
      if(await this.read('90_system/policies/index.json')===undefined&&(await policyInventory(this)).length===0){const {rebuildPoliciesLocked}=await import('./policies.js');await rebuildPoliciesLocked(this.config,this);}
    });
  }
  async read(rel: string): Promise<string | undefined> {
    const path = await this.path(rel);
    let handle;
    try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (missing(error)) return undefined; throw error; }
    try { return await handle.readFile('utf8'); } finally { await handle.close(); }
  }
  /** 中身を読まずに、その場所に何か（ファイルでもフォルダーでも）あるかを確かめる。 */
  async exists(rel: string): Promise<boolean> {
    const path = await this.path(rel);
    try { await lstat(path); return true; } catch (error) { if (missing(error)) return false; throw error; }
  }
  async readBytes(rel: string, maxBytes: number): Promise<Buffer | undefined> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('読み取り上限が不正です');
    const path = await this.path(rel);
    let handle;
    try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (missing(error)) return undefined; throw error; }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) throw new Error('受付ファイルの容量または種類が不正です');
      // 小さなファイルのたびに上限の大きさを確保しない。読む間に大きくなったら、上限を超えたと分かるところまで広げる。
      let buffer = Buffer.alloc(info.size + 1), size = 0;
      for (;;) {
        if (size === buffer.length) {
          if (size > maxBytes) break;
          buffer = Buffer.concat([buffer], Math.min(maxBytes + 1, buffer.length * 2));
        }
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > maxBytes) throw new Error('受付ファイルの容量が上限を超えています');
      return buffer.subarray(0, size);
    } finally { await handle.close(); }
  }
  private async atomic(rel: string, text: string, exclusive: boolean): Promise<boolean> {
    forgetReads(this.config.vaultPath, rel);
    try { return await this.atomicWrite(rel, text, exclusive); } finally { forgetReads(this.config.vaultPath, rel); }
  }
  private async atomicWrite(rel: string, text: string, exclusive: boolean): Promise<boolean> {
    const target = await this.path(rel, true), temp = join(dirname(target), `.ctx-tmp-${randomUUID()}`);
    const handle = await open(temp, 'wx', 0o600);
    // 書き込みに失敗した（容量不足など）一時ファイルは残さない。
    try { try { await handle.writeFile(text, 'utf8'); await handle.sync(); } finally { await handle.close(); } }
    catch (error) { await unlink(temp).catch(() => {}); throw error; }
    try {
      await this.path(rel);
      if (exclusive) {
        try { await link(temp, target); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
      } else await rename(temp, target);
      await syncDirectory(dirname(target));
      return true;
    } finally { await unlink(temp).catch(error => { if (!missing(error)) throw error; }); }
  }
  /**
   * ファイル（Vaultの外、またはVault内の絶対パス）を、Vault内の新しいファイルとして複製する。読みながら大きさとSHA-256を求め、
   * 上限を超える・expectedと違うときは公開せずに止める（FileCopyError）。既に同じパスがあれば、内容が同じときだけ既存として扱う（再送）。
   * 元のファイルはsymlinkを辿らずに開く。Writerロック内で使う。
   */
  async copyFileIn(rel: string, source: string, options: { maxBytes: number; expected?: { bytes: number; sha256: string } }): Promise<{ bytes: number; sha256: string; created: boolean }> {
    forgetReads(this.config.vaultPath, rel);
    try { return await this.copyFile(rel, source, options); } finally { forgetReads(this.config.vaultPath, rel); }
  }
  private async copyFile(rel: string, source: string, options: { maxBytes: number; expected?: { bytes: number; sha256: string } }): Promise<{ bytes: number; sha256: string; created: boolean }> {
    const { maxBytes, expected } = options;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('複製の上限が不正です');
    // 大きさが分かっているときは、それを超えた時点で内容の不一致として止める（上限より小さく申告したファイルも不一致）。
    const limit = expected ? Math.min(maxBytes, expected.bytes) : maxBytes, over = () => new FileCopyError(expected ? 'mismatch' : 'too-large');
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    let temp: string | undefined, created: string[] = [], published = false;
    try {
      const info = await input.stat();
      if (!info.isFile()) throw new FileCopyError('not-file');
      if (info.size > limit) throw over();
      // 複製を断ったときに空のフォルダーを残さない（同期で各端末に広がるため）よう、作ったフォルダーを覚える。
      created = await this.missingParents(rel);
      const target = await this.path(rel, true);
      temp = join(dirname(target), `.ctx-tmp-${randomUUID()}`);
      const output = await open(temp, 'wx', 0o600), digest = createHash('sha256'), buffer = Buffer.alloc(1 << 20);
      let size = 0;
      try {
        for (;;) {
          const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          size += bytesRead;
          if (size > limit) throw over();
          digest.update(buffer.subarray(0, bytesRead));
          for (let offset = 0; offset < bytesRead;) offset += (await output.write(buffer, offset, bytesRead - offset)).bytesWritten;
        }
        await output.sync();
      } finally { await output.close(); }
      const sha256 = digest.digest('hex');
      if (expected && (expected.bytes !== size || expected.sha256 !== sha256)) throw new FileCopyError('mismatch');
      await this.path(rel);
      try { await link(temp, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = await fileDigest(target, maxBytes);
        if (existing?.bytes !== size || existing.sha256 !== sha256) throw new FileCopyError('exists');
        published = true;
        return { bytes: size, sha256, created: false };
      }
      published = true;
      await syncDirectory(dirname(target));
      return { bytes: size, sha256, created: true };
    } finally {
      await input.close();
      if (temp !== undefined) await unlink(temp).catch(error => { if (!missing(error)) throw error; });
      // 置かなかったときは、この複製で作ったフォルダーを深い順に消す（空でなければ残す）。
      if (!published) for (const dir of created.reverse()) await rmdir(dir).catch(() => undefined);
    }
  }
  /** relの親フォルダーのうち、まだないもの（浅い順の絶対パス）。 */
  private async missingParents(rel: string): Promise<string[]> {
    const parts = rel.split('/').slice(0, -1), out: string[] = [];
    for (let i = 1; i <= parts.length; i++) {
      const dir = join(this.config.vaultPath, ...parts.slice(0, i));
      try { await lstat(dir); } catch (error) { if (missing(error)) out.push(dir); else throw error; }
    }
    return out;
  }
  async write(rel: string, text: string): Promise<void> { await this.atomic(rel, text, false); }
  async create(rel: string, text: string): Promise<boolean> { return this.atomic(rel, text, true); }
  /** 1ファイルを削除する。無い場合はfalse。Writerロック内で、退避の片付けなど記録を残した操作からだけ使う。 */
  async remove(rel: string): Promise<boolean> {
    // 書き込みと同じく、削除の前後で読み取りの使い回しを捨てる（削除の途中に読んだ値を残さない）。
    forgetReads(this.config.vaultPath, rel);
    try { return await this.removeFile(rel); } finally { forgetReads(this.config.vaultPath, rel); }
  }
  private async removeFile(rel: string): Promise<boolean> {
    const target = await this.path(rel);
    try { await unlink(target); } catch (error) { if (missing(error)) return false; throw error; }
    await syncDirectory(dirname(target)); return true;
  }
  async files(rel: string): Promise<string[]> {
    const base = await this.path(rel); let entries;
    try { entries = await readdir(base, { withFileTypes: true }); } catch (error) { if (missing(error)) return []; throw error; }
    const files: string[] = [];
    for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) throw new Error('Vault内にsymlinkがあります');
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) files.push(...await this.files(child));
      else if (entry.isFile() && !entry.name.startsWith('.ctx-tmp-')) files.push(child);
    }
    return files;
  }
  /** ほかの処理（または自分）がロックを持っているか。持ち主が動いているかまでは確かめない。 */
  async locked(scope: LockScope): Promise<boolean> { return await directoryInfo(await lockPath(this.config, scope)) !== undefined; }
  /** ロックがあり、その持ち主が動いているか（ロックがないか、残骸ならfalse）。 */
  async lockHeldAlive(scope: LockScope): Promise<boolean> { return await this.locked(scope) && lockHolderAlive(await lockPath(this.config, scope)); }
  /** waitMsを渡すと、通常の待ち時間（とwaitingForLocks）の代わりに、その時間だけ待つ。 */
  async withLock<T>(fn: () => Promise<T>, scope: LockScope = 'writer', options: { waitMs?: number } = {}): Promise<T> {
    const root = await this.root();
    await mkdir(this.config.statePath, { recursive: true, mode: 0o700 });
    if ((await lstat(this.config.statePath)).isSymbolicLink()) throw new Error('状態ディレクトリのsymlinkは禁止です');
    outsideVault(root, await realpath(this.config.statePath));
    const lock = await lockPath(this.config, scope), reaper = `${lock}.reap`, token = randomUUID(), patience = options.waitMs === undefined ? lockPatience.getStore() : undefined;
    let deadline = performance.now() + (options.waitMs ?? LOCK_WAIT_MS);
    await ensureLockRoot();
    while (true) {
      if (performance.now() >= deadline) {
        // 所有者の記録を書く直前・消した直後に当たることがあるため、少し置いてもう一度だけ確かめる。
        if (!patience || patience.extraMs <= 0 || !(await lockHolderAlive(lock) || (await pause(100), await lockHolderAlive(lock)))) throw new LockTimeoutError(scope);
        const step = Math.min(1000, patience.extraMs);
        patience.extraMs -= step; deadline = performance.now() + step;
      }
      if (await directoryInfo(reaper)) { await pause(20); continue; }
      try {
        await mkdir(lock, { mode: 0o700 });
        try {
          const owner = await open(join(lock, 'owner.json'), 'wx', 0o600);
          try { await owner.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })); await owner.sync(); } finally { await owner.close(); }
        } catch (error) {
          // 所有者の記録を書き切れなかった（容量不足など）ときは、途中まで書いた記録ごと外す（回収できないロックを残さない）。
          await unlink(join(lock, 'owner.json')).catch(() => {}); await rmdir(lock).catch(() => {}); throw error;
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await directoryInfo(lock);
        await pause(20);
      }
    }
    heldLocks.set(lock, token);
    try { return await (scope === 'writer' ? lockSection.run({ vault: resolve(this.config.vaultPath), memo: new Map() }, fn) : fn()); }
    finally {
      heldLocks.delete(lock);
      const { owner } = await readLockOwner(lock);
      if (owner.token === token) { await unlink(join(lock, 'owner.json')); await rmdir(lock); }
    }
  }
}
