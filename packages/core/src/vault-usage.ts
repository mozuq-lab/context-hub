import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { HubConfig } from './types.js';

/**
 * アプリ（ContextHub Flutter）が1回の読取で読める上限。アプリの`VaultBridge`（Swift・Kotlin）の`maxFiles`と`maxTotal`と同じ値。
 * 上限に達すると、アプリは画面の先頭に「表示が不完全」を示し、候補の操作なども止める。
 */
export const APP_READ_LIMITS = { files: 20_000, bytes: 64 * 1_048_576 } as const;
/** アプリが1ファイルで読む上限（`VaultBridge`の`maxFile`）。超えるファイルは件数には数えるが、読めないので合計の大きさには入らない。 */
const APP_MAX_FILE = 1_048_576;
/** アプリが読むフォルダーとVault直下のファイル（`VaultBridge`の`folders`・`rootFiles`）。 */
const APP_FOLDERS = ['00_inbox', '10_projects', '20_ideas', '30_knowledge', '40_people', 'Input', '90_system'];
const APP_ROOT_FILES = ['POLICY.md', 'REVIEW.md'];
/**
 * アプリが数えず読まない記録（アプリの`snapshotSkippedPaths`と同じ）。アプリの一覧を変えたら、ここもそろえる。
 * 受け付けた依頼のまとめ（90_system/intake-archive）は.jsonlなので数えないが、アプリの一覧にも載せている。
 */
export const APP_SKIPPED_PATHS = ['90_system/receipts/pending', '90_system/receipts/events', '90_system/intake/pending', '90_system/association-views', '90_system/synthesis', '90_system/item-occurrences', '90_system/intake-archive'];
/** 増え方を数える日数。 */
export const USAGE_RECENT_DAYS = 30;
/** HOMEに見通しを出す目安。上限のこの割合を超えたか、このままでこの日数のうちに上限に達しそうなとき。 */
export const USAGE_NOTICE_RATIO = 0.5, USAGE_NOTICE_DAYS = 180;
/** 1回の操作ごとに増える記録のファイル名（受付ID・入力ID・記録のID）。NOW.mdのような作り直す生成物は数が増えないので、増え方に数えない。 */
const RECORD_NAME = /(?:^|[-_])(?:REQ-[A-Za-z0-9]{32}|[A-Z]+-[0-9A-HJKMNP-TV-Z]{26})(?:\.[a-z]+)?$/;
const DAY = 86_400_000;

export interface FolderUsage { folder: string; files: number; bytes: number }
export interface VaultUsage {
  /** アプリが数える.md/.jsonの件数と合計バイト数。 */ files: number; bytes: number;
  limits: { files: number; bytes: number };
  /**
   * 直近{@link USAGE_RECENT_DAYS}日に更新時刻がある、操作ごとの記録のファイル数（増え方の目安）。受け付けた依頼を自動でまとめる設定のときは、
   * 依頼のファイルと受領記録（一定の日数でまとめて消えるので、件数は増え続けない）を数えない。
   */ recentFiles: number;
  /** このままの増え方で件数の上限に達するまでの日数の目安。増えていなければnull。 */ daysToLimit: number | null;
  /** フォルダーごとの内訳（90_systemは1段下まで分ける）。件数の多い順。 */ folders: FolderUsage[];
}

/**
 * アプリが1回の読取で数えるファイルの件数と大きさを、アプリと同じ規則で数える（Vaultは読むだけ）。
 * 隠しファイル・.tmp・symlink・アプリが読まない記録は数えない。深さはアプリと同じく12段まで。
 */
export async function vaultUsage(config: Pick<HubConfig, 'vaultPath'> & Partial<Pick<HubConfig, 'intake'>>, now: Date = new Date()): Promise<VaultUsage> {
  const archiving = Boolean(config.intake?.archiveAfterDays), root = config.vaultPath, buckets = new Map<string, FolderUsage>(), since = now.getTime() - USAGE_RECENT_DAYS * DAY;
  let files = 0, bytes = 0, recentFiles = 0;
  const count = (bucket: string, fileSize: number, name: string, mtimeMs: number) => {
    const size = fileSize > APP_MAX_FILE ? 0 : fileSize;
    files++; bytes += size;
    const b = buckets.get(bucket) ?? { folder: bucket, files: 0, bytes: 0 }; b.files++; b.bytes += size; buckets.set(bucket, b);
    if (mtimeMs >= since && RECORD_NAME.test(name) && !(archiving && (bucket === 'Input' || bucket === '90_system/intake'))) recentFiles++;
  };
  const visit = async (rel: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    let entries;
    try { entries = await readdir(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.endsWith('.tmp')) continue;
      const path = `${rel}/${entry.name}`;
      if (APP_SKIPPED_PATHS.includes(path) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { await visit(path, depth + 1); continue; }
      if (!entry.isFile() || !/\.(md|json)$/.test(entry.name)) continue;
      try { const info = await lstat(join(root, path)); const parts = path.split('/'); count(parts[0] === '90_system' && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0]!, info.size, entry.name, info.mtimeMs); } catch { /* 数えている間に消えたファイルは数えない。 */ }
    }
  };
  for (const folder of APP_FOLDERS) await visit(folder, 1);
  for (const name of APP_ROOT_FILES) try { const info = await lstat(join(root, name)); if (info.isFile()) count(name, info.size, name, info.mtimeMs); } catch { /* ないファイルは数えない。 */ }
  const perDay = recentFiles / USAGE_RECENT_DAYS, remaining = Math.max(0, APP_READ_LIMITS.files - files);
  return { files, bytes, limits: { ...APP_READ_LIMITS }, recentFiles, daysToLimit: perDay > 0 ? Math.floor(remaining / perDay) : null, folders: [...buckets.values()].sort((a, b) => b.files - a.files || a.folder.localeCompare(b.folder)) };
}

/** 上限に近づいている（HOME・doctorで知らせる）か。件数か大きさが上限の半分を超えたか、このままで180日のうちに件数の上限に達しそうなとき。 */
export function usageNoticeable(usage: VaultUsage): boolean {
  return usage.files >= usage.limits.files * USAGE_NOTICE_RATIO || usage.bytes >= usage.limits.bytes * USAGE_NOTICE_RATIO || (usage.daysToLimit !== null && usage.daysToLimit <= USAGE_NOTICE_DAYS);
}

const mib = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)}MB`;
/** 見通しの1行（HOME・doctor共通）。 */
export function usageLine(usage: VaultUsage): string {
  // 上限に達したかは件数・大きさで決める。見通しが0日（1日もたたずに上限）でも、まだ達していないことがある。
  const reached = usage.files >= usage.limits.files || usage.bytes >= usage.limits.bytes;
  const outlook = reached ? '。上限に達しています' : usage.daysToLimit === null ? '' : usage.daysToLimit === 0 ? '。このままなら1日もたたずに上限' : `。このままなら約${usage.daysToLimit}日で上限`;
  return `アプリが読む記録ファイル ${usage.files.toLocaleString('en-US')}件 / 上限 ${usage.limits.files.toLocaleString('en-US')}件（合計 ${mib(usage.bytes)} / 上限 ${mib(usage.limits.bytes)}。最近${USAGE_RECENT_DAYS}日で記録 +${usage.recentFiles.toLocaleString('en-US')}件${outlook}）`;
}
