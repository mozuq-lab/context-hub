import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, vi } from 'vitest';
import { rebuildDashboard } from '../../src/dashboard.js';
import { doctor } from '../../src/doctor.js';
import { Vault } from '../../src/storage.js';
import type { HubConfig } from '../../src/types.js';

/**
 * Vaultへの書き込み（write・create・remove・copyFileIn）を数え、決めた回の手前で処理が死んだことにする補助。
 * 「死んだ」後は、その処理の書き込みをすべて止める（途中の失敗をつかんで続ける処理が、死んだ後に後始末を書かないように）。
 * k回目の書き込みの直後に止まった状態は、k+1回目の手前で止まった状態と同じなので、手前だけを試せば足りる。
 * 書いている途中で死んだときに残る一時ファイル（.ctx-tmp-…、半分だけ書いた中身）も残す。
 */
export class Stopped extends Error {
  constructor() { super('テストのために書き込みの途中で止めました'); this.name = 'Stopped'; }
}
const mutations = ['write', 'create', 'remove', 'copyFileIn'] as const;
export interface WriteRun<T> {
  /** 始めた書き込みの回数（何も変えなかった書き込みも数える）。 */
  writes: number;
  /** 決めた回の手前で止まったか。 */
  stopped: boolean;
  /** 止めた書き込み（失敗の表示用）。 */
  at?: string;
  value?: T;
}
/** fnを動かし、vaultPathへのstopAt回目（1から）の書き込みの手前で止める。省くと止めずに数えるだけ。 */
export async function runStopping<T>(config: HubConfig, fn: () => Promise<T>, stopAt = Infinity): Promise<WriteRun<T>> {
  const target = resolve(config.vaultPath), run: WriteRun<T> = { writes: 0, stopped: false };
  const spies = mutations.map(name => {
    const original = Vault.prototype[name] as (...args: any[]) => Promise<unknown>;
    return vi.spyOn(Vault.prototype, name).mockImplementation(async function (this: Vault, ...args: any[]) {
      if (resolve(this.config.vaultPath) !== target) return original.apply(this, args);
      if (run.stopped) throw new Stopped();
      if (++run.writes < stopAt) return original.apply(this, args);
      run.stopped = true; run.at = `${run.writes}回目 ${name} ${String(args[0])}`;
      if (name !== 'remove') {
        const text = name === 'copyFileIn' ? '途中' : String(args[1]);
        await writeFile(join(dirname(await this.path(String(args[0]), true)), `.ctx-tmp-${randomUUID()}`), text.slice(0, Math.floor(text.length / 2)));
      }
      throw new Stopped();
    } as never);
  });
  try { run.value = await fn(); }
  catch (error) { if (!run.stopped) throw error; /* 止めた後の失敗は、死んだ処理の失敗なので捨てる。 */ }
  finally { for (const spy of spies) spy.mockRestore(); }
  return run;
}

/** 試す回の選び方。手元では処理ごとに中ほどと末尾だけに間引き、CTX_INTERRUPTIONS=all ですべてを試す（先頭は、まだ何も書いていない）。 */
export const everyStop = process.env.CTX_INTERRUPTIONS === 'all';
export function stopsFor(writes: number, sample = 2): number[] {
  if (everyStop || writes <= sample) return Array.from({ length: writes }, (_, i) => i + 1);
  return Array.from({ length: sample }, (_, i) => Math.round((i + 1) * writes / sample));
}

/** Vaultと状態フォルダーを一時フォルダーへ写し、写した先を指す設定を返す（受付が見る更新時刻も写す）。 */
export async function copyHub(config: HubConfig, roots: string[]): Promise<HubConfig> {
  const root = await mkdtemp(join(tmpdir(), 'ctx-stop-')); roots.push(root);
  const copy = { ...config, vaultPath: join(root, 'vault'), statePath: join(root, 'state') };
  await cp(config.vaultPath, copy.vaultPath, { recursive: true, preserveTimestamps: true });
  await cp(config.statePath, copy.statePath, { recursive: true, preserveTimestamps: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return copy;
}
export async function dropHub(config: HubConfig): Promise<void> { await rm(dirname(config.vaultPath), { recursive: true, force: true }); }

/** Vaultの全ファイル（隠しファイルも含む。相対パス→中身）。 */
export async function vaultFiles(config: HubConfig): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(config.vaultPath, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(path.slice(config.vaultPath.length + 1), await readFile(path, 'utf8'));
  }
  return files;
}
const isTemp = (path: string) => path.split('/').at(-1)!.startsWith('.ctx-tmp-');
const volatile = /[0-9A-HJKMNP-TV-Z]{26}|\b[0-9a-hjkmnp-tv-z]{26}\b|[a-f0-9]{64}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})|\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g;
/** JSONは欄の並びを決まった順にする（続きから処理した記録は、中身が同じでも欄の並びが変わることがある）。ほかの文面はそのまま。 */
function ordered(path: string, text: string): string {
  if (!path.endsWith('.json')) return text;
  const sort = (value: unknown): unknown => Array.isArray(value) ? value.map(sort)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, child]) => [key, sort(child)])) : value;
  return JSON.stringify(sort(JSON.parse(text)), null, 1);
}
/**
 * 止めたときと止めなかったときのVaultを比べられる形にする。実行ごとに変わる値のうち、始める前（before）にあったものは残し、
 * 新しくできた値は種類だけの札にする（止めた方が記録を増やす・減らす・別の記録を指す、を見分けるため、前からの値は置き換えない）。
 * 一時ファイルは読み取りが無視するので除く。
 */
export function comparable(files: ReadonlyMap<string, string>, before: ReadonlyMap<string, string>): string[] {
  // 「何時何分」までの日時（ふりかえりの期間など）は、作り直しても始める前と同じ分になることがあり、前からの値かを見分けられないので、いつも札にする。
  const known = new Set<string>(), minute = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
  for (const [path, text] of before) for (const value of `${path}\n${text}`.match(volatile) ?? []) if (!minute.test(value)) known.add(value);
  // 受領記録の「前回の続きか」「今回片付けた件数」は、その回の受付の報告なので、続きから受け付けたときだけ変わる。
  const report = (path: string, text: string) => /^90_system\/intake\/REQ-[^/]+\.json$/.test(path) ? text.replace(/"deduped": (?:true|false)/, '"deduped": <run>').replace(/"archived": \d+/, '"archived": <run>')
    // 動作状況の件数は、続きから動いた回が受け付けた・整理した数なので、止めた後は少なくなる。
    : path === '90_system/run-status.json' ? text.replace(/"(accepted|organized)": \d+/g, '"$1": <run>') : text;
  const tag = (value: string) => value.replace(volatile, m => known.has(m) ? m : m.includes(':') ? '<time>' : m.length === 64 ? '<hash>' : '<id>');
  return [...files].filter(([path]) => !isTemp(path)).map(([path, text]) => `${tag(path)}\n${tag(report(path, ordered(path, text)))}`).sort();
}
/** 比べた差の先頭（失敗の表示用）。同じなら空。 */
export function difference(actual: readonly string[], expected: readonly string[]): string[] {
  const rest = [...expected], extra: string[] = [];
  for (const file of actual) { const i = rest.indexOf(file); if (i < 0) extra.push(file); else rest.splice(i, 1); }
  return [...extra.map(f => `止めた方だけ: ${f}`), ...rest.map(f => `止めない方だけ: ${f}`)];
}

export interface Sweep<T> {
  /** 始める前のVaultと状態フォルダーの写し。 */
  base: HubConfig;
  /** 止める処理。 */
  action: (config: HubConfig) => Promise<T>;
  /** 続ける処理。省くと同じ処理をもう一度行う。 */
  resume?: (config: HubConfig) => Promise<unknown>;
  roots: string[];
  /** 失敗の表示に付ける名前。 */
  label: string;
  /** 比べる前に手を加える（止めた方・止めない方の両方）。 */
  settle?: (config: HubConfig) => Promise<unknown>;
  /** 続けた後に、Vaultのほかに確かめること（stoppedは止まった直後の全ファイル）。 */
  check?: (run: WriteRun<T>, stopped: ReadonlyMap<string, string>) => Promise<void> | void;
}
/** 止めずに終えたときの書き込みの回数と、その後のVault。 */
export interface Finished { writes: number; config: HubConfig }
/**
 * 始める前の写しから、決めた回の書き込みの手前で止め、続けた後のVaultが止めなかったとき（finished）と同じになることを確かめる。
 * 止まった直後には、本人の原文（00_inbox）と依頼（Input）が残り、doctorとHOMEの生成が落ちないことも確かめる。
 */
export async function sweepStops<T>(sweep: Sweep<T>, finished: Finished): Promise<number> {
  const { base, action, roots, label } = sweep, resume = sweep.resume ?? action;
  const before = await vaultFiles(base), originals = [...before].filter(([path]) => /^(?:00_inbox|Input)\/[^/]+$/.test(path));
  await sweep.settle?.(finished.config);
  const expected = comparable(await vaultFiles(finished.config), before), stops = stopsFor(finished.writes);
  expect(finished.writes, `${label}: 書き込みがありません`).toBeGreaterThan(0);
  for (const stop of stops) {
    const work = await copyHub(base, roots), run = await runStopping(work, () => action(work), stop), where = `${label}: ${run.at}（全${finished.writes}回）の手前で停止`;
    expect(run.stopped, `${label}: ${stop}回目の書き込みに届きません（書き込みの順が毎回変わっています）`).toBe(true);
    const stopped = await vaultFiles(work);
    for (const [path, text] of originals) expect(stopped.get(path), `${where}: ${path}が残っていません`).toBe(text);
    const viewed = await copyHub(work, roots);
    await expect(doctor(viewed), `${where}: doctorが落ちました`).resolves.toBeDefined();
    // 知識の採用・取り下げの途中だけは、半端な方針を示さないよう、HOMEの生成が決まった文で断る（続きを受け付けると作れる）。
    const home = await rebuildDashboard(viewed).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error));
    expect([undefined, '知識と採用記録の反映が未完了です'], `${where}: HOMEの生成が落ちました`).toContain(home);
    await dropHub(viewed);
    await resume(work);
    await sweep.settle?.(work);
    expect(difference(comparable(await vaultFiles(work), before), expected), where).toEqual([]);
    await sweep.check?.(run, stopped);
    await dropHub(work);
  }
  return stops.length;
}
