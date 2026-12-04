import { z } from 'zod';
import { Vault, hash, LockTimeoutError } from '../storage.js';
import { decodeIntake } from '../intake-format.js';
import { todayIn } from '../item-schedules.js';
import { attachmentTransportPath } from '../attachments.js';
import type { HubConfig } from '../types.js';
import { digest, requestIdSchema } from './fields.js';
import { intakeReceiptSchema, type IntakeReceipt } from './receipts.js';
import { intakeErrorSchema, isIntakeRefusal } from './refusals.js';
import { ackPath, pendingPath, intakePaths } from './paths.js';
import { INTAKE_ARCHIVE_MIN_DAYS, INTAKE_ARCHIVE_DEFAULT_DAYS } from './archive-days.js';

/**
 * 受け付けた古い依頼のまとめ。依頼のファイル（Input/REQ-*.md）と受領記録（90_system/intake/REQ-*.json）は1回の操作ごとに増え、
 * 消えないため、長く使うとアプリの読取の上限（ファイルの件数）に近づく。受け付けてから日数の過ぎた依頼を、受付の月ごとの1ファイル
 * （JSON Lines）へ本文と受領記録ごと写してから、元の2つのファイルを消す。原文（00_inbox）と各種の記録は動かさない。
 */
export const INTAKE_ARCHIVE_DIR = '90_system/intake-archive';
export { INTAKE_ARCHIVE_MIN_DAYS, INTAKE_ARCHIVE_DEFAULT_DAYS } from './archive-days.js';
/** 1回にまとめる依頼の上限（Writerロックを長く持たない）。残りは次の回にまとめる。 */
export const INTAKE_ARCHIVE_BATCH = 500;
const DAY = 86_400_000;
const archiveName = /^90_system\/intake-archive\/(\d{4}-\d{2})\.jsonl$/;
export const intakeArchivePath = (month: string) => `${INTAKE_ARCHIVE_DIR}/${month}.jsonl`;

/** まとめの1行。依頼の本文（raw）と受領記録（receipt）をそのまま残すので、必要ならファイルへ戻せる。 */
const archiveLineSchema = z.object({ schema_version: z.literal(1), request_id: requestIdSchema, path: z.string(), request_hash: digest, archived_at: z.string().datetime({ offset: true }), raw: z.string(), receipt: z.unknown() }).strict();
export type IntakeArchiveLine = Omit<z.infer<typeof archiveLineSchema>, 'receipt'> & { receipt: IntakeReceipt };
export interface IntakeArchiveEntry { requestId: string; path: string; requestHash: string; month: string }

/** 受付で使う軽い確かめ: 受付ID・パス・まとめた内容のhashだけを読む（本文のhashと受領記録の形はdoctorとまとめる処理が確かめる）。 */
const archiveIndexSchema = z.object({ schema_version: z.literal(1), request_id: requestIdSchema, path: z.string(), request_hash: digest });
export interface IntakeArchiveIndex {
  /** まとめた依頼（受付ID→まとめた内容のhashと月）。 */ entries: Map<string, IntakeArchiveEntry>;
  /** 読めない行（ファイル名:行番号）と、まとめのフォルダーにある見慣れないファイル。 */ problems: string[];
  /** 行を読めない・同じ受付IDの行が食い違う依頼の受付ID。受け付けてまとめたかを確かめられないので、受け付け直さず、まとめ直しもしない。 */ unreadable: Set<string>;
}

/**
 * まとめた依頼の一覧。`verify`がfalseなら受付ID・パス・hashだけを読む（受付が毎回読むため軽くする）。
 * 隠しファイル（Finderの.DS_Storeなど）は数えない。
 */
export async function readIntakeArchive(vault: Vault, options: { verify?: boolean } = {}): Promise<IntakeArchiveIndex> {
  const entries = new Map<string, IntakeArchiveEntry>(), problems: string[] = [], unreadable = new Set<string>(), verify = options.verify !== false;
  for (const path of await vault.files(INTAKE_ARCHIVE_DIR)) {
    if (path.slice(INTAKE_ARCHIVE_DIR.length + 1).startsWith('.')) continue;
    const month = archiveName.exec(path)?.[1];
    if (!month) { problems.push(path); continue; }
    const lines = (await vault.read(path) ?? '').split('\n');
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      try {
        const value = verify ? parseArchiveLine(line) : archiveIndexSchema.parse(JSON.parse(line));
        if (value.path !== `Input/${value.request_id}.md`) throw new Error('まとめた依頼のパスが受付IDと合いません');
        const existing = entries.get(value.request_id);
        if (existing && existing.requestHash !== value.request_hash) { unreadable.add(value.request_id); throw new Error('同じ受付IDの内容が食い違っています'); }
        entries.set(value.request_id, { requestId: value.request_id, path: value.path, requestHash: value.request_hash, month });
      } catch {
        problems.push(`${path}:${index + 1}`);
        // 形の崩れた行でも受付IDが読めれば、その依頼はまとめたかもしれないものとして扱う（古い依頼を受け付け直さない）。
        try { const id = (JSON.parse(line) as { request_id?: unknown }).request_id; if (typeof id === 'string' && requestIdSchema.safeParse(id).success) unreadable.add(id); } catch { /* 受付IDも読めない行はdoctorで示す。 */ }
      }
    });
  }
  for (const id of unreadable) entries.delete(id);
  return { entries, problems, unreadable };
}
function parseArchiveLine(line: string): IntakeArchiveLine {
  const value = archiveLineSchema.parse(JSON.parse(line)), receipt = intakeReceiptSchema.parse(value.receipt);
  if (value.path !== `Input/${value.request_id}.md` || hash(value.raw) !== value.request_hash || receipt.request_id !== value.request_id || receipt.path !== value.path || receipt.request_hash !== value.request_hash) throw new Error('まとめた依頼と受領記録が一致しません');
  return { ...value, receipt };
}

export interface IntakeArchiveOptions {
  /** 受け付けてからこの日数を過ぎた依頼をまとめる。省略時は設定のintake.archiveAfterDays、なければ90日。 */ olderThanDays?: number;
  /** 1回にまとめる上限。 */ limit?: number;
  dryRun?: boolean;
  /** 検証用の現在時刻。 */ now?: Date;
}
export interface IntakeArchiveResult {
  dryRun: boolean; olderThanDays: number;
  /** まとめた（dry-runではまとめる）依頼の数と、その月ごとの内訳。 */ archived: number; months: Record<string, number>;
  /** 前の回に途中で止まり、まとめに入っていた依頼のファイル・受領記録を片付けた数。 */ cleaned: number;
  /** 上限を超えたため次の回に回した数。 */ deferred: number;
}

/**
 * 受け付けてから日数の過ぎた依頼をまとめる。対象は、受領記録が今のファイルの内容と一致し、停止回復の記録がなく、
 * 添えたファイルの受け渡しが片付いている依頼だけ（断った依頼・競合・受付待ちはまとめない）。
 * Writerロックの中で確かめ直し、まとめのファイルを書いてから、依頼のファイル、受領記録の順に消す。途中で止まっても、
 * 次の回（または受付）がまとめに入った依頼の残りを片付ける。
 */
export async function archiveIntake(config: HubConfig, options: IntakeArchiveOptions = {}): Promise<IntakeArchiveResult> {
  const olderThanDays = options.olderThanDays ?? config.intake?.archiveAfterDays ?? INTAKE_ARCHIVE_DEFAULT_DAYS, limit = options.limit ?? INTAKE_ARCHIVE_BATCH;
  if (!Number.isInteger(olderThanDays) || olderThanDays < INTAKE_ARCHIVE_MIN_DAYS || olderThanDays > 3650) throw new Error(`まとめるまでの日数は${INTAKE_ARCHIVE_MIN_DAYS}〜3650日で指定してください`);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('1回にまとめる上限は1以上で指定してください');
  const vault = new Vault(config), now = options.now ?? new Date(), cutoff = now.getTime() - olderThanDays * DAY, maxBytes = config.capture.maxInputChars * 4 + 8192;
  const result: IntakeArchiveResult = { dryRun: options.dryRun === true, olderThanDays, archived: 0, months: {}, cleaned: 0, deferred: 0 };

  // 依頼の今の状態を確かめ、まとめられるなら1行を返す。ロックの外での候補選びと、ロックの中での確かめ直しに使う。
  const inspect = async (path: string): Promise<IntakeArchiveLine | undefined> => {
    const id = /^Input\/(REQ-[A-Za-z0-9]{32})\.md$/.exec(path)?.[1];
    if (!id) return undefined;
    const ackRaw = await vault.read(ackPath(id));
    if (ackRaw === undefined || await vault.read(pendingPath(id)) !== undefined || await vault.read(attachmentTransportPath(id)) !== undefined) return undefined;
    let receipt: IntakeReceipt;
    try { receipt = intakeReceiptSchema.parse(JSON.parse(ackRaw)); } catch { return undefined; /* 不正な受領記録はdoctorで示す。 */ }
    if (receipt.request_id !== id || receipt.path !== path || Date.parse(receipt.received_at) > cutoff) return undefined;
    let raw: string;
    try { const bytes = await vault.readBytes(path, maxBytes); if (!bytes) return undefined; raw = decodeIntake(bytes); } catch { return undefined; }
    // 受け付けた後に内容が変わった依頼は、受付が競合として示すので、まとめない。
    if (hash(raw) !== receipt.request_hash) return undefined;
    return { schema_version: 1, request_id: id, path, request_hash: receipt.request_hash, archived_at: now.toISOString(), raw, receipt };
  };
  const monthOf = (line: IntakeArchiveLine) => todayIn(config.timezone, new Date(line.receipt.received_at)).slice(0, 7);

  const index = await readIntakeArchive(vault), known = index.entries, candidates: IntakeArchiveLine[] = [], leftovers: string[] = [];
  for (const path of await intakePaths(vault)) {
    const id = /^Input\/(REQ-[A-Za-z0-9]{32})\.md$/.exec(path)?.[1];
    if (!id) continue;
    if (known.has(id)) { leftovers.push(id); continue; }
    if (index.unreadable.has(id)) continue;
    const line = await inspect(path);
    if (!line) continue;
    if (candidates.length >= limit) { result.deferred++; continue; }
    candidates.push(line);
  }
  // 依頼のファイルは消したが受領記録が残った（途中で止まった）依頼も片付ける。
  for (const path of await vault.files('90_system/intake')) {
    const id = /^90_system\/intake\/(REQ-[A-Za-z0-9]{32})\.json$/.exec(path)?.[1];
    if (id && known.has(id) && !leftovers.includes(id)) leftovers.push(id);
  }
  if (options.dryRun) {
    for (const line of candidates) { result.archived++; const m = monthOf(line); result.months[m] = (result.months[m] ?? 0) + 1; }
    result.cleaned = leftovers.length;
    return result;
  }
  if (!candidates.length && !leftovers.length) return result;

  await vault.withLock(async () => {
    const fresh = await readIntakeArchive(vault), entries = fresh.entries, byMonth = new Map<string, IntakeArchiveLine[]>(), done: IntakeArchiveLine[] = [];
    for (const candidate of candidates) {
      // ロックを取るまでの間に変わった依頼（端末が書き直した・受付が競合にした）はまとめない。
      const line = await inspect(candidate.path);
      if (!line || entries.has(line.request_id) || fresh.unreadable.has(line.request_id)) continue;
      const month = monthOf(line);
      byMonth.set(month, [...byMonth.get(month) ?? [], line]);
    }
    for (const [month, lines] of byMonth) {
      const path = intakeArchivePath(month), before = await vault.read(path) ?? '';
      await vault.write(path, before + (before && !before.endsWith('\n') ? '\n' : '') + lines.map(l => JSON.stringify(l)).join('\n') + '\n');
      for (const line of lines) { entries.set(line.request_id, { requestId: line.request_id, path: line.path, requestHash: line.request_hash, month }); done.push(line); result.months[month] = (result.months[month] ?? 0) + 1; }
    }
    // まとめのファイルを書いてから消す。途中で止まっても、残ったファイルは次の回か受付が、まとめに入っていることを確かめて片付ける。
    for (const line of done) { await removeArchived(vault, line.request_id, line.request_hash, maxBytes); result.archived++; }
    for (const id of leftovers) { const entry = entries.get(id); if (entry && await removeArchived(vault, id, entry.requestHash, maxBytes)) result.cleaned++; }
  });
  return result;
}

/**
 * まとめに入った依頼のファイルと受領記録を消す（Writerロックの中で呼ぶ）。今のファイルの内容がまとめた内容と違うとき
 * （同じ受付IDで別の内容が届いた）は消さず、受付が競合として示す。消したものがあればtrue。
 */
async function removeArchived(vault: Vault, id: string, requestHash: string, maxBytes: number): Promise<boolean> {
  const path = `Input/${id}.md`;
  let removed = false, current: string | undefined;
  try { const bytes = await vault.readBytes(path, maxBytes); current = bytes === undefined ? undefined : decodeIntake(bytes); } catch { return false; /* 読めないファイルは受付が失敗として示す。 */ }
  if (current !== undefined) { if (hash(current) !== requestHash) return false; removed = await vault.remove(path); }
  const ackRaw = await vault.read(ackPath(id));
  if (ackRaw !== undefined) {
    try { if (intakeReceiptSchema.parse(JSON.parse(ackRaw)).request_hash !== requestHash) return removed; } catch { return removed; }
    removed = await vault.remove(ackPath(id)) || removed;
  }
  // 受け付ける前の理由のない失敗の記録（今の内容のもの）は、受け付けた後は使わないので一緒に片付ける。
  const errorPath = `90_system/intake-errors/${hash(path)}.json`, errorRaw = await vault.read(errorPath);
  if (errorRaw !== undefined) try { const e = intakeErrorSchema.parse(JSON.parse(errorRaw)); if (e.path === path && e.status === 'error' && !isIntakeRefusal(e) && e.file_hash === requestHash) await vault.remove(errorPath); } catch { /* 不正な記録はdoctorで示す。 */ }
  return removed;
}

/**
 * 受付で見つけた、まとめ済みの依頼の写し（同期で戻ってきた・まとめの途中で止まった）を片付ける。まとめた内容と同じときだけ消す。
 * Writerの混雑で消せない回は、次の受付で片付ける。
 */
export async function dropArchivedCopy(config: HubConfig, id: string, requestHash: string): Promise<void> {
  const vault = new Vault(config);
  try { await vault.withLock(async () => { if ((await readIntakeArchive(vault)).entries.get(id)?.requestHash === requestHash) await removeArchived(vault, id, requestHash, config.capture.maxInputChars * 4 + 8192); }); }
  catch (error) { if (!(error instanceof LockTimeoutError)) throw error; }
}
