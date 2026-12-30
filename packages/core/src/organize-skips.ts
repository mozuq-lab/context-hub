import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { inputIdSchema } from './capture.js';
import { readCorrectionChains } from './corrections.js';
import { readOrganizeRetries, type OrganizeRetryRecord } from './organize-retries.js';
import { readReceipts } from './views.js';
import type { HubConfig, Receipt } from './types.js';

/**
 * 本人が付ける「読まなくてよい」の印。整理（AIの読み取り）に失敗したか、まだ整理していないメモを、整理の対象から外す。
 * - 外れるのはAIの読み取りだけ。メモは残り、検索・記録に聞く・週次の統合・本人が指定したプロジェクトでは、これまでどおり使う。
 * - 印は訂正ごとの入力IDに付く。後からメモを訂正すれば、訂正した後のメモは読み取る。
 * - 印を外す（unskip）と、次の整理で1回読み取る（失敗していたメモも。organize.maxAttemptsには縛られない）。印を付けた後に本人が
 *   「やり直し」（organize-retries.ts）を頼んだときも、印は外れたものとする。
 * - 原文・receiptは書き換えない。
 */
export const organizeSkipIdSchema = z.string().regex(/^OSK-[0-9A-HJKMNP-TV-Z]{26}$/);
export const organizeSkipActions = ['skip', 'unskip'] as const;
export const organizeSkipRecordSchema = z.object({
  schema_version: z.literal(1), id: organizeSkipIdSchema, action: z.enum(organizeSkipActions), input_id: inputIdSchema,
  // 記録した時点のreceiptの試行回数（まだ整理していなければ0）。印を外した後に1回だけ試すのに使う。
  attempts: z.number().int().min(0),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type OrganizeSkipRecord = z.infer<typeof organizeSkipRecordSchema>;
const skipDir = '90_system/organize-skips';
const skipPath = (id: string) => `${skipDir}/${id}.json`;

/** 記録と、読めなかった記録のパス。不正な記録があっても整理は止めず、doctorで示す。 */
export async function readOrganizeSkips(vault: Vault): Promise<{ records: OrganizeSkipRecord[]; problems: string[] }> {
  const records: OrganizeSkipRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(skipDir)) {
    if (!/^90_system\/organize-skips\/OSK-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = organizeSkipRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== skipPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
const order = (id: string) => id.slice(id.indexOf('-') + 1);
/** 印の付いている入力ID（skipped）と、印を外したので次の整理で読み取る失敗した入力ID（reopened）。整理が済んだメモの印は効かない。 */
export function organizeSkipState(records: readonly OrganizeSkipRecord[], retries: readonly Pick<OrganizeRetryRecord, 'id' | 'input_id'>[], receipts: ReadonlyMap<string, Pick<Receipt, 'status' | 'attempts'>>): { skipped: Set<string>; reopened: Set<string> } {
  const skipped = new Set<string>(), reopened = new Set<string>(), latest = new Map(records.map(r => [r.input_id, r]));
  for (const [id, r] of latest) {
    const receipt = receipts.get(id);
    if (receipt?.status === 'organized') continue;
    if (r.action === 'skip') { if (!retries.some(x => x.input_id === id && order(x.id) > order(r.id))) skipped.add(id); }
    else if (receipt && receipt.attempts === r.attempts) reopened.add(id);
  }
  return { skipped, reopened };
}
/** 今の印を読む。記録を読めなければ印がないものとする（doctorで示す）。 */
export async function readOrganizeSkipState(vault: Vault, receipts: ReadonlyMap<string, Pick<Receipt, 'status' | 'attempts'>>): Promise<ReturnType<typeof organizeSkipState>> {
  try { return organizeSkipState((await readOrganizeSkips(vault)).records, (await readOrganizeRetries(vault)).records, receipts); } catch { return { skipped: new Set(), reopened: new Set() }; }
}

/** missing: メモが見つからない / action: 本人が追加した行動（整理しない） / superseded: 訂正が届いていて、このメモの整理は使われない / organized: もう読み取っている。 */
export const organizeSkipRefusalCauses = ['missing', 'action', 'superseded', 'organized'] as const;
export type OrganizeSkipReason = { code: 'organize-skip-refused'; cause: typeof organizeSkipRefusalCauses[number] };
export class OrganizeSkipError extends Error {
  constructor(readonly reason: OrganizeSkipReason) { super(organizeSkipMessage(reason)); this.name = 'OrganizeSkipError'; }
}
export function organizeSkipMessage(reason: OrganizeSkipReason): string {
  switch (reason.cause) {
    case 'missing': return 'メモが見つかりません。同期してから、もう一度確かめてください。';
    case 'action': return '本人が追加した行動はAIで読み取らないため、「読まなくてよい」の印は要りません。';
    case 'superseded': return 'このメモには訂正が届いています。訂正した後のメモで操作してください。';
    case 'organized': return 'このメモはAIの読み取りが済んでいます。読み取った内容が違うときは、その項目を外してください。';
  }
}

export interface OrganizeSkipRequest { inputId: string; action: OrganizeSkipRecord['action']; source: string; sourceEventId?: string }
export interface OrganizeSkipResult { inputId: string; action: OrganizeSkipRecord['action']; /** 書いた記録。既に同じ状態なら、その状態を決めている記録（なければnull）。 */ skipId: string | null; deduped: boolean }
const requestSchema = z.object({ inputId: inputIdSchema, action: z.enum(organizeSkipActions), source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional() }).strict();

/** 「読まなくてよい」の印を付ける・外す。既に同じ状態なら（別の端末や二度押し）、記録を増やさずに受け付ける。 */
export async function setOrganizeSkip(config: HubConfig, request: OrganizeSkipRequest): Promise<OrganizeSkipResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { records } = await readOrganizeSkips(vault);
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.input_id !== r.inputId || previous.action !== r.action) throw new Error('同じ受付IDで別の「読まなくてよい」の操作が記録されています');
        return { inputId: r.inputId, action: r.action, skipId: previous.id, deduped: true };
      }
    }
    const refuse = (cause: OrganizeSkipReason['cause']) => new OrganizeSkipError({ code: 'organize-skip-refused', cause });
    const chain = (await readCorrectionChains(config)).find(c => c.root.id === r.inputId || c.revisions.some(i => i.id === r.inputId));
    if (!chain) throw refuse('missing');
    if (chain.root.kind === 'action') throw refuse('action');
    if (chain.latest.id !== r.inputId) throw refuse('superseded');
    const receipts = new Map((await readReceipts(config)).map(x => [x.input_id, x])), receipt = receipts.get(r.inputId);
    if (receipt?.status === 'organized') throw refuse('organized');
    const { skipped } = organizeSkipState(records, (await readOrganizeRetries(vault)).records, receipts);
    if (skipped.has(r.inputId) === (r.action === 'skip')) return { inputId: r.inputId, action: r.action, skipId: records.filter(x => x.input_id === r.inputId).at(-1)?.id ?? null, deduped: true };
    const record: OrganizeSkipRecord = { schema_version: 1, id: `OSK-${ulid()}`, action: r.action, input_id: r.inputId, attempts: receipt?.attempts ?? 0, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(skipPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('「読まなくてよい」の記録が競合しました');
    return { inputId: r.inputId, action: r.action, skipId: record.id, deduped: false };
  });
}
