import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { inputIdSchema, readInputs } from './capture.js';
import { scheduleDateSchema } from './item-schedules.js';
import type { HubConfig, Input } from './types.js';
import { type DayRule, todayIn } from './day-rule.js';

/**
 * 記録の「また読む日」（読み返しの予約）。本人がメモ・作業要約に、もう一度読みたい日を付ける（90_system/record-revisits/RRV-*.json）。
 * その日が来た予約はHOMEの「今日読み返す」とアプリのホームに出し、本人が「読んだ」か日を進めるまで残る。
 * 同じ記録の予約は、本人が判断した日時（decided_at）の順で最後の記録が効く（別の端末の古い表示からの「読んだ」で、後から付け直した予約を消さない）。
 * 対象は訂正を除いた元の入力（訂正を指定しても元の入力に付ける）。アイデアは元のメモに付ける。行動（項目）は見直す日を使う。
 * 予約とひとことは整理用のモデルにも、別AIへ渡すcontext（NOW・bundle）にも載せない。原文と整理の記録は変えない。
 */
export const REVISIT_NOTE_CHARS = 80;
/** HOMEの「今日読み返す」に並べる件数（残りは件数だけ示す）。 */
export const REVISIT_HOME_LIMIT = 5;
/** その日を過ぎても読まれていない予約を「読み返し待ち」とする日数。 */
export const REVISIT_OVERDUE_DAYS = 7;
export const revisitIdSchema = z.string().regex(/^RRV-[0-9A-HJKMNP-TV-Z]{26}$/);
export const revisitNoteSchema = z.string().min(1, 'ひとことが空です').max(REVISIT_NOTE_CHARS, `ひとことは${REVISIT_NOTE_CHARS}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, 'ひとことは1行で書いてください（制御文字は使えません）').refine(v => v.trim() === v, 'ひとことの前後に空白は付けられません');
export const revisitClearReasons = ['read', 'cancelled'] as const;
export const revisitClearReasonSchema = z.enum(revisitClearReasons);
const timestamp = z.string().datetime({ offset: true });
/** onは読み返す日（nullは予約を外した記録で、reasonに読んだ・取りやめたを書く）。noteはなぜ読み返すかのひとこと（任意）。 */
export const recordRevisitSchema = z.object({
  schema_version: z.literal(1), id: revisitIdSchema, input_id: inputIdSchema, on: scheduleDateSchema.nullable(),
  note: revisitNoteSchema.optional(), reason: revisitClearReasonSchema.optional(), decided_at: timestamp,
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(1000).optional(), created_at: timestamp,
}).strict().refine(r => r.on === null ? r.reason !== undefined && r.note === undefined : r.reason === undefined, '外す記録にだけ理由を付け、ひとことは予約にだけ付けます');
export type RecordRevisit = z.infer<typeof recordRevisitSchema>;
export const revisitDir = '90_system/record-revisits';
const revisitPath = (id: string) => `${revisitDir}/${id}.json`;

export const revisitRefusalCauses = ['missing', 'kind', 'unchanged'] as const;
export type RevisitReason = { code: 'revisit-refused'; cause: typeof revisitRefusalCauses[number] };
export function revisitMessage(reason: RevisitReason): string {
  return reason.cause === 'missing' ? 'また読む日を付ける記録が見つかりません。同期してから、記録を確かめ直してください。'
    : reason.cause === 'kind' ? 'また読む日を付けられるのはメモと作業要約だけです（次の一手には見直す日を使ってください）。'
    : 'この記録に外す読み返しの予約はありません。';
}
export class RevisitError extends Error {
  constructor(readonly reason: RevisitReason) { super(revisitMessage(reason)); this.name = 'RevisitError'; }
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEの生成は止めず、HOMEとdoctorで示す。 */
export async function readRecordRevisits(vault: Vault): Promise<{ records: RecordRevisit[]; problems: string[] }> {
  const records: RecordRevisit[] = [], problems: string[] = [];
  for (const path of await vault.files(revisitDir)) {
    if (!/^90_system\/record-revisits\/RRV-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = recordRevisitSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== revisitPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}

/** 記録ごとに、本人が最後に判断した記録（外した記録を含む）。 */
export function latestRevisits(records: readonly RecordRevisit[]): Map<string, RecordRevisit> {
  const ordered = [...records].sort((a, b) => Date.parse(a.decided_at) - Date.parse(b.decided_at) || a.id.localeCompare(b.id));
  const latest = new Map<string, RecordRevisit>();
  for (const r of ordered) latest.set(r.input_id, r);
  return latest;
}
/** 今効いている予約（外していないもの）。記録のID → 予約。 */
export function activeRevisits(records: readonly RecordRevisit[]): Map<string, RecordRevisit & { on: string }> {
  return new Map([...latestRevisits(records)].flatMap(([id, r]) => r.on === null ? [] : [[id, r as RecordRevisit & { on: string }] as const]));
}

/** 訂正を指定されたときに、元の入力（訂正のチェーンの根）を返す。 */
export function revisitRoot(inputs: readonly Input[], id: string): Input | undefined {
  const byId = new Map(inputs.map(i => [i.id, i]));
  let input = byId.get(id);
  for (let depth = 0; input?.kind === 'correction' && input.corrects_input_id && depth < 100; depth++) input = byId.get(input.corrects_input_id);
  return input?.kind === 'correction' ? undefined : input;
}

export interface RecordRevisitRequest {
  inputId: string; on: string | null; note?: string | null; reason?: 'read' | 'cancelled'; source: string; sourceEventId?: string;
  /** 判断した日時。省略時は今。 */ decidedAt?: string;
}
export interface RecordRevisitResult { inputId: string; revisitId: string; on: string | null; deduped: boolean }
const requestSchema = z.object({
  inputId: inputIdSchema, on: scheduleDateSchema.nullable(), note: revisitNoteSchema.nullable().optional(), reason: revisitClearReasonSchema.optional(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(1000).optional(),
  decidedAt: z.string().refine(v => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v))).optional(),
}).strict().refine(r => r.on === null ? r.reason !== undefined && (r.note ?? null) === null : r.reason === undefined, '外すときは理由を指定し、ひとことは付けません');

/**
 * 記録にまた読む日を付ける（日を変える・ひとことを書き直すのも同じ）か、予約を外す（読んだ・取りやめた）。
 * 対象はメモか作業要約（訂正を指定したら元の入力）。外す予約がないときは断る（同じ受付IDの再送と、端末からの重なった依頼は受け付ける）。
 */
export async function setRecordRevisit(config: HubConfig, request: RecordRevisitRequest): Promise<RecordRevisitResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { records } = await readRecordRevisits(vault);
    const note = r.on === null ? undefined : r.note?.normalize('NFC') ?? undefined;
    const input = revisitRoot(await readInputs(config), r.inputId);
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.input_id !== (input?.id ?? r.inputId) || previous.on !== r.on || previous.note !== note) throw new Error('同じ受付IDで別の読み返しの予約が記録されています');
        return { inputId: previous.input_id, revisitId: previous.id, on: previous.on, deduped: true };
      }
    }
    if (!input) throw new RevisitError({ code: 'revisit-refused', cause: 'missing' });
    if (input.kind !== 'memo' && input.kind !== 'work-summary') throw new RevisitError({ code: 'revisit-refused', cause: 'kind' });
    const current = latestRevisits(records).get(input.id);
    const active = current && current.on !== null ? current : undefined;
    // 時計の進んだ端末の判断で、後からの判断を覆さないよう、判断した日時は記録した時刻より後にしない。
    const now = Date.now(), decided = Math.min(r.decidedAt ? Date.parse(r.decidedAt) : now, now);
    if (r.on === null && !active) {
      // 端末からの重なった依頼（別の端末で先に読んだ）は、望んだ状態になっているので受け付けて何も記録しない。
      if (r.sourceEventId && current) return { inputId: input.id, revisitId: current.id, on: null, deduped: true };
      throw new RevisitError({ code: 'revisit-refused', cause: 'unchanged' });
    }
    if (r.on !== null && active && active.on === r.on && active.note === note && r.sourceEventId) return { inputId: input.id, revisitId: active.id, on: active.on, deduped: true };
    const record: RecordRevisit = {
      schema_version: 1, id: `RRV-${ulid()}`, input_id: input.id, on: r.on, ...(note !== undefined ? { note } : {}), ...(r.on === null ? { reason: r.reason! } : {}),
      decided_at: new Date(decided).toISOString(), source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date(now).toISOString(),
    };
    recordRevisitSchema.parse(record);
    if (!await vault.create(revisitPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('読み返しの予約の記録が競合しました');
    return { inputId: input.id, revisitId: record.id, on: record.on, deduped: false };
  });
}

/** HOME・アプリ・`ctx revisit list`に出す、読み返す記録。 */
export interface DueRevisit { inputId: string; revisitId: string; on: string; note?: string; title: string; occurredAt: string; path: string; reservedOn: string; overdueDays: number }
/**
 * その日が来た予約（今日以前）を、読み返す日の古い順・予約の古い順に返す。元の記録が見つからない予約は返さない（missingに数える）。
 * titleは記録の1行目（見出しの記号を外し、60文字まで）。
 */
export function dueRevisits(records: readonly RecordRevisit[], inputs: readonly Input[], rule: DayRule, now: Date = new Date()): { due: DueRevisit[]; upcoming: number; missing: number } {
  const today = todayIn(rule, now), byId = new Map(inputs.map(i => [i.id, i])), due: DueRevisit[] = [];
  let upcoming = 0, missing = 0;
  for (const r of activeRevisits(records).values()) {
    if (r.on > today) { upcoming++; continue; }
    const input = byId.get(r.input_id);
    if (!input) { missing++; continue; }
    due.push({ inputId: input.id, revisitId: r.id, on: r.on, ...(r.note ? { note: r.note } : {}), title: revisitTitle(latestText(inputs, input)), occurredAt: input.occurred_at, path: input.path, reservedOn: todayIn(rule, new Date(r.decided_at)), overdueDays: daysBetween(r.on, today) });
  }
  due.sort((a, b) => a.on.localeCompare(b.on) || a.reservedOn.localeCompare(b.reservedOn) || a.revisitId.localeCompare(b.revisitId));
  return { due, upcoming, missing };
}
/** 訂正があれば最新の訂正の本文。 */
export function latestText(inputs: readonly Input[], root: Input): string {
  let latest = root;
  for (const i of inputs) if (i.kind === 'correction' && i.corrects_input_id !== undefined && revisitRoot(inputs, i.id)?.id === root.id && (Date.parse(i.occurred_at) > Date.parse(latest.occurred_at) || (i.occurred_at === latest.occurred_at && i.id > latest.id))) latest = i;
  return latest.text;
}
export function revisitTitle(text: string): string {
  const line = text.split(/\r?\n/).map(l => l.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)/, '').trim()).find(l => l) ?? '（本文なし）';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
function daysBetween(from: string, to: string): number { return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000); }
