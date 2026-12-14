import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { inputIdSchema, readInputs } from './capture.js';
import { projectIdSchema, readProjects, resolveProject } from './projects.js';
import { latestText, revisitRoot } from './record-revisits.js';
import { redactText, type SecretSettings } from './secrets.js';
import type { HubConfig, Input } from './types.js';

/**
 * 記録の抜き書き。本人がメモ・作業要約の本文から選んだ数文を、元の記録の場所とひとこと付きで残す（90_system/record-excerpts/EXC-*.json）。
 * 抜き書きは元の記録の本文（訂正があれば最新の訂正か、元の入力）にそのまま含まれる文字列だけを認める（空白と改行の違いは同じとみなす。記録に聞くの引用と同じ）。
 * 後から訂正されて最新の本文に見つからなくなった抜き書きは、消さずに「元の文が変わった」と示す。
 * 記録は追記だけ。外すときは外す記録（removes）を足す。原文と整理の記録は変えない。
 * 抜き書きとひとことは整理用のモデルにも、別AIへ渡すcontext（NOW・bundle）にも載せない。REFERENCES.mdと検索では伏せ字を通して示す。
 */
export const EXCERPT_QUOTE_CHARS = 600;
export const EXCERPT_NOTE_CHARS = 80;
/** 抜き書きに要る文字（字・数字）の数。句読点や記号だけの抜き書きは断る。 */
export const EXCERPT_MIN_LETTERS = 2;
/** REFERENCES.mdに並べる件数（新しい順。残りは件数だけ示す）。 */
export const EXCERPTS_PER_PROJECT = 100;
export const excerptIdSchema = z.string().regex(/^EXC-[0-9A-HJKMNP-TV-Z]{26}$/);
export const excerptNoteSchema = z.string().min(1, 'ひとことが空です').max(EXCERPT_NOTE_CHARS, `ひとことは${EXCERPT_NOTE_CHARS}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, 'ひとことは1行で書いてください（制御文字は使えません）').refine(v => v.trim() === v, 'ひとことの前後に空白は付けられません');
/** 抜き書きの本文。前後の空白を除いて1〜600文字、字・数字を2文字以上含む（改行は使える）。 */
export const excerptQuoteSchema = z.string().refine(v => v.trim() === v && v.length > 0, '抜き書きが空か、前後に空白があります')
  .refine(v => [...v].length <= EXCERPT_QUOTE_CHARS, `抜き書きは${EXCERPT_QUOTE_CHARS}文字以内にしてください`)
  .refine(v => (v.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= EXCERPT_MIN_LETTERS, '抜き書きには文字を含めてください')
  .refine(v => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v), '抜き書きに制御文字は使えません');
const timestamp = z.string().datetime({ offset: true });
const base = { schema_version: z.literal(1), id: excerptIdSchema, input_id: inputIdSchema, source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(1000).optional(), created_at: timestamp };
/** 抜き書きを足す記録。projectは本人が選んだプロジェクト（省くと元の記録のプロジェクト）。 */
const addSchema = z.object({ ...base, action: z.literal('add'), quote: excerptQuoteSchema, note: excerptNoteSchema.optional(), project: projectIdSchema.optional() }).strict();
/** 抜き書きを外す記録。removesは外す抜き書きのID。 */
const removeSchema = z.object({ ...base, action: z.literal('remove'), removes: excerptIdSchema }).strict();
export const recordExcerptSchema = z.discriminatedUnion('action', [addSchema, removeSchema]);
export type RecordExcerpt = z.infer<typeof recordExcerptSchema>;
export type RecordExcerptAdd = z.infer<typeof addSchema>;
export const excerptDir = '90_system/record-excerpts';
const excerptPath = (id: string) => `${excerptDir}/${id}.json`;

export const excerptRefusalCauses = ['missing', 'kind', 'not-found', 'duplicate', 'project', 'unchanged'] as const;
export type ExcerptReason = { code: 'excerpt-refused'; cause: typeof excerptRefusalCauses[number] };
export function excerptMessage(reason: ExcerptReason): string {
  return reason.cause === 'missing' ? '抜き書きする記録が見つかりません。同期してから、記録を確かめ直してください。'
    : reason.cause === 'kind' ? '抜き書きにできるのはメモと作業要約だけです。'
    : reason.cause === 'not-found' ? '選んだ文が記録の本文に見つかりません。記録が訂正された可能性があります。再読込して、本文から選び直してください。'
    : reason.cause === 'duplicate' ? 'この記録から同じ文を既に抜き書きしています。'
    : reason.cause === 'project' ? '指定したプロジェクトがありません。同期してから、プロジェクトを選び直してください。'
    : 'この抜き書きは既に外されているか、見つかりません。';
}
export class ExcerptError extends Error {
  constructor(readonly reason: ExcerptReason) { super(excerptMessage(reason)); this.name = 'ExcerptError'; }
}

/** 空白の違い（改行のつなぎ方）を同じとみなすための形。 */
export const collapseSpaces = (text: string) => text.replace(/\s+/g, ' ').trim();
/** 抜き書きが本文にそのまま含まれるか（空白と改行の違いは同じとみなし、Unicodeの合成はそろえる）。 */
export function quoteIn(text: string, quote: string): boolean {
  const q = collapseSpaces(quote.normalize('NFC'));
  return q.length > 0 && collapseSpaces(text.normalize('NFC')).includes(q);
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEとREFERENCES.mdの生成は止めず、HOMEとdoctorで示す。 */
export async function readRecordExcerpts(vault: Vault): Promise<{ records: RecordExcerpt[]; problems: string[] }> {
  const records: RecordExcerpt[] = [], problems: string[] = [];
  for (const path of await vault.files(excerptDir)) {
    if (!/^90_system\/record-excerpts\/EXC-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = recordExcerptSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== excerptPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}

/** 外していない抜き書き（ID → 足した記録）。 */
export function activeExcerpts(records: readonly RecordExcerpt[]): Map<string, RecordExcerptAdd> {
  const removed = new Set(records.flatMap(r => r.action === 'remove' ? [r.removes] : []));
  return new Map(records.flatMap(r => r.action === 'add' && !removed.has(r.id) ? [[r.id, r] as const] : []));
}

export interface RecordExcerptRequest {
  action: 'add' | 'remove';
  /** 抜き書きする記録（訂正のIDを指定しても元の入力に付く）。外すときは省ける。 */ inputId?: string;
  quote?: string; note?: string | null;
  /** 抜き書きを載せるプロジェクト（省くと元の記録のプロジェクト）。 */ project?: string | null;
  /** 外す抜き書きのID。 */ excerptId?: string;
  source: string; sourceEventId?: string;
}
export interface RecordExcerptResult { action: 'add' | 'remove'; excerptId: string; inputId: string; deduped: boolean }
const requestSchema = z.object({
  action: z.enum(['add', 'remove']), inputId: inputIdSchema.optional(), quote: z.string().optional(), note: excerptNoteSchema.nullable().optional(),
  project: projectIdSchema.nullable().optional(), excerptId: excerptIdSchema.optional(), source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(1000).optional(),
}).strict()
  .refine(r => r.action === 'add' ? r.inputId !== undefined && r.quote !== undefined && r.excerptId === undefined : r.excerptId !== undefined && r.quote === undefined && (r.note ?? null) === null && (r.project ?? null) === null, '足すときは記録と抜き書きを、外すときは抜き書きのIDだけを指定します');

/**
 * 抜き書きを足すか外す。足すときは、本文（最新の訂正か元の入力）にそのまま含まれる文だけを受け付ける。
 * 同じ記録から同じ文（空白の違いは同じ）を2回は足さない。外す抜き書きがないときは断る（同じ受付IDの再送は前の結果を返す）。
 */
export async function setRecordExcerpt(config: HubConfig, request: RecordExcerptRequest): Promise<RecordExcerptResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { records } = await readRecordExcerpts(vault);
    const quote = r.quote?.normalize('NFC').trim(), note = r.note?.normalize('NFC') ?? undefined;
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        const same = previous.action === r.action && (previous.action === 'add' ? previous.quote === quote && previous.note === note : previous.removes === r.excerptId);
        if (!same) throw new Error('同じ受付IDで別の抜き書きが記録されています');
        return { action: previous.action, excerptId: previous.action === 'add' ? previous.id : previous.removes, inputId: previous.input_id, deduped: true };
      }
    }
    const active = activeExcerpts(records), now = new Date().toISOString();
    if (r.action === 'remove') {
      const target = active.get(r.excerptId!);
      if (!target) throw new ExcerptError({ code: 'excerpt-refused', cause: 'unchanged' });
      const record: RecordExcerpt = { schema_version: 1, id: `EXC-${ulid()}`, action: 'remove', input_id: target.input_id, removes: target.id, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: now };
      recordExcerptSchema.parse(record);
      if (!await vault.create(excerptPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('抜き書きの記録が競合しました');
      return { action: 'remove', excerptId: target.id, inputId: target.input_id, deduped: false };
    }
    const parsedQuote = excerptQuoteSchema.parse(quote);
    const inputs = await readInputs(config), input = revisitRoot(inputs, r.inputId!);
    if (!input) throw new ExcerptError({ code: 'excerpt-refused', cause: 'missing' });
    if (input.kind !== 'memo' && input.kind !== 'work-summary') throw new ExcerptError({ code: 'excerpt-refused', cause: 'kind' });
    // 端末が少し前の本文から選んだ場合も受け付けるよう、最新の訂正と元の入力のどちらかに含まれればよい。
    if (!quoteIn(latestText(inputs, input), parsedQuote) && !quoteIn(input.text, parsedQuote)) throw new ExcerptError({ code: 'excerpt-refused', cause: 'not-found' });
    if ([...active.values()].some(e => e.input_id === input.id && collapseSpaces(e.quote) === collapseSpaces(parsedQuote))) throw new ExcerptError({ code: 'excerpt-refused', cause: 'duplicate' });
    if (r.project != null && !(await readProjects(config)).some(p => p.id === r.project)) throw new ExcerptError({ code: 'excerpt-refused', cause: 'project' });
    const record: RecordExcerpt = {
      schema_version: 1, id: `EXC-${ulid()}`, action: 'add', input_id: input.id, quote: parsedQuote, ...(note !== undefined ? { note } : {}), ...(r.project != null ? { project: r.project } : {}),
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: now,
    };
    recordExcerptSchema.parse(record);
    if (!await vault.create(excerptPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('抜き書きの記録が競合しました');
    return { action: 'add', excerptId: record.id, inputId: input.id, deduped: false };
  });
}

/** REFERENCES.md・検索・`ctx excerpt list`・アプリに出す抜き書き。 */
export interface ExcerptEntry {
  id: string; inputId: string; quote: string; note: string | null;
  /** 載せるプロジェクト（本人が選んだもの、なければ元の記録で本人が指定したプロジェクト、なければAIが結び付けたプロジェクト。統合済みなら統合先）。どれもなければnull。 */ projectId: string | null;
  /** 元の記録の場所・種類・日時。 */ path: string; kind: Input['kind']; occurredAt: string;
  createdAt: string;
  /** 元の記録が後から訂正され、最新の本文に抜き書きの文が見つからない。 */ changed: boolean;
}
/** 秘密情報らしい文字列にかかる抜き書きの代わりに示す文。 */
export const EXCERPT_HIDDEN = '（秘密情報らしい文字列を含むため伏せました。元の記録で確かめてください）';
/**
 * 抜き書きを伏せ字にして示す形。抜き書きだけでは鍵の名前や接頭辞が前後になく検出できないことがあるため、
 * 抜き書きを含む元の本文の全体を伏せ字にしても抜き書きがそのまま残るかで確かめ、残らなければ（伏せた文字列にかかっていれば）抜き書き全体を伏せる。
 */
export function redactExcerpt(quote: string, sources: readonly string[], settings: SecretSettings): string {
  const containing = sources.filter(t => quoteIn(t, quote));
  return containing.every(t => quoteIn(redactText(t, settings).text, quote)) ? redactText(quote, settings).text : EXCERPT_HIDDEN;
}
export interface ExcerptEntryOptions {
  /** 元の記録ごとの、AIが結び付けたプロジェクトを含む関連先（本人の指定が先頭）。本人がプロジェクトを選んでいない抜き書きの載せ先に使う。 */
  associated?: ReadonlyMap<string, readonly string[]>;
  /** 渡すと、抜き書きとひとことを伏せ字にして返す（REFERENCES.md・CLI向け）。 */
  settings?: SecretSettings;
}
/** 今の抜き書きを新しい順に返す。元の記録が見つからない抜き書きは返さない（missingに数える）。 */
export function excerptEntries(records: readonly RecordExcerpt[], inputs: readonly Input[], projects: Parameters<typeof resolveProject>[0], options: ExcerptEntryOptions = {}): { entries: ExcerptEntry[]; missing: number } {
  const byId = new Map(inputs.map(i => [i.id, i])), entries: ExcerptEntry[] = [], { associated, settings } = options;
  let missing = 0;
  for (const e of activeExcerpts(records).values()) {
    const input = byId.get(e.input_id);
    if (!input) { missing++; continue; }
    // 載せ先: 本人が選んだプロジェクト → 元の記録で本人が指定したプロジェクト → AIが結び付けたプロジェクト（関連先の先頭）。
    const owner = e.project ?? input.project ?? associated?.get(input.id)?.[0], known = owner !== undefined && projects.some(p => p.id === owner);
    const latest = latestText(inputs, input);
    entries.push({
      id: e.id, inputId: input.id, quote: settings ? redactExcerpt(e.quote, [latest, input.text], settings) : e.quote,
      note: e.note === undefined ? null : settings ? redactText(e.note, settings).text : e.note, projectId: known ? resolveProject(projects, owner) : null,
      path: input.path, kind: input.kind, occurredAt: input.occurred_at, createdAt: e.created_at, changed: !quoteIn(latest, e.quote),
    });
  }
  entries.sort((a, b) => b.id.localeCompare(a.id));
  return { entries, missing };
}

/** 抜き書きを1行にした形（REFERENCES.md・検索の一覧に使う）。 */
export function excerptLine(quote: string, max = 200): string {
  const line = collapseSpaces(quote);
  return [...line].length > max ? `${[...line].slice(0, max - 1).join('')}…` : line;
}
