import { itemTitleSchema } from './item-titles.js';
import { z } from 'zod';
import { foldEntrySchema, foldProposalSchema } from './item-folds.js';
import { DECLINED_LISTED_MAX, declinedEntrySchema } from './candidate-decline-fields.js';
import { projectCurrentIdSchema, projectCurrentLineSchema, projectCurrentLinesSchema } from './project-current.js';
import { decidedSchema } from './item-decided-fields.js';
import { nowItemQuestionSchema } from './item-question-fields.js';
import { ulid } from 'ulid';
import { Vault, hash, parseMarkdown, readOncePerLock } from './storage.js';
import { readInputs } from './capture.js';
import { ProjectChangeError, assertNotMerged, inspectProjects, mergeTargets, projectIdSchema, readProjects } from './projects.js';
import { PROJECT_NOT_DOING_CHARS, notDoingLines } from './project-not-doing.js';
import { splitRetargeter } from './memo-split-carry.js';
import { learnActionInputs } from './action-inputs.js';
import type { HubConfig } from './types.js';

/**
 * NOWの「次の一手」「未解決」の項目を、本人が完了・解決と報告した記録と、AIの読み違いなどの「誤り」として外した記録。
 * 原文と整理結果は変えない。誤りとして外した項目は完了・解決とは数えず、理由と一言を残して次の整理に渡す。
 */
export const itemSections = ['next', 'open'] as const;
export type ItemSection = typeof itemSections[number];
export const itemActions = ['resolve', 'reopen', 'exclude'] as const;
export type ItemAction = typeof itemActions[number];
/**
 * 誤りとして外す理由。wrong-project: このプロジェクトの話ではない / misread: AIの読み違い / outdated: もう古い /
 * out-of-scope: 本人がプロジェクトの「やらないこと」と決めた範囲の外（どの行に当たるかをnot_doing_lineに残す。project-not-doing.ts）。
 */
export const exclusionReasons = ['wrong-project', 'misread', 'outdated', 'out-of-scope'] as const;
export type ExclusionReason = typeof exclusionReasons[number];
export const exclusionReasonSchema = z.enum(exclusionReasons);
export const exclusionReasonLabels: Record<ExclusionReason, string> = { 'wrong-project': '別のプロジェクトの話', misread: '読み違い', outdated: 'もう古い', 'out-of-scope': 'やらないと決めたこと' };
/** 「やらないこと」に当たるとして外した行（外したときの行の文。後で行を消しても記録は残す）。 */
export const notDoingLineSchema = z.string().min(1).max(PROJECT_NOT_DOING_CHARS).regex(/^[^\p{Cc}]+$/u).refine(v => v.trim() === v, '前後の空白は付けられません');
/** 外した理由の表示（やらないことに当たるときは、当たった行を添える）。 */
export const exclusionReasonText = (reason: ExclusionReason, line?: string): string => `${exclusionReasonLabels[reason]}${reason === 'out-of-scope' && line ? `「${line}」` : ''}`;
export const EXCLUSION_NOTE_CHARS = 200;
/** 本人の一言。1行で、制御文字を含めない（NOWの1行とモデルへ渡す資料に載せるため）。 */
export const exclusionNoteSchema = z.string().min(1).max(EXCLUSION_NOTE_CHARS).regex(/^[^\p{Cc}]+$/u).refine(v => v.trim() === v, '前後の空白は付けられません');
/** 依頼で受け付ける一言。行区切り（U+2028・U+2029）も改行として断る（記録の読み取りは、これを確かめる前の記録も読めるよう上の規則のまま）。 */
export const exclusionNoteRequestSchema = exclusionNoteSchema.refine(v => !/[\u2028\u2029]/.test(v), '一言は1行で書いてください');
/** 理由は「外す」にだけ必須で、一言は「外す」にだけ付けられる。 */
const exclusionFields = (v: { action: ItemAction; reason?: ExclusionReason; note?: string; not_doing_line?: string }) => (v.action === 'exclude' ? v.reason !== undefined : v.reason === undefined && v.note === undefined) && (v.not_doing_line === undefined) === (v.reason !== 'out-of-scope');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const resolutionIdSchema = z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const itemKeySchema = digest;
/**
 * どのプロジェクトにも結び付いていないメモの行（HOMEとアプリの「プロジェクト未定」）を指す、項目の置き場。
 * プロジェクトIDの形（英小文字・数字で始まる）と重ならないよう、下線で始める。完了・誤りとして外す記録と項目一覧で、プロジェクトIDの代わりに使う。
 */
export const UNASSIGNED_SCOPE = '_unassigned';
export const itemScopeSchema = z.union([projectIdSchema, z.literal(UNASSIGNED_SCOPE)]);
/** プロジェクト未定の行のうち、本人が外せる理由。行動ではない・もうやらない行を一覧から外すだけで、メモは読み直さない。 */
export const UNASSIGNED_EXCLUSION_REASON: ExclusionReason = 'outdated';
export const itemActionSchema = z.enum(itemActions);
export const itemResolutionSchema = z.object({
  schema_version: z.literal(1), id: resolutionIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, action: z.enum(itemActions), source: z.string().min(1).max(200),
  source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
  reason: exclusionReasonSchema.optional(), note: exclusionNoteSchema.optional(), not_doing_line: notDoingLineSchema.optional(),
  // 未解決を解決にしたときに本人が書いた決めたこと（選択肢から選んだときはここではなくitem-optionsに残す）。
  decided: decidedSchema.optional(),
}).strict().refine(exclusionFields, '理由は誤りとして外す記録にだけ指定します（やらないことに当たる行は、その理由のときだけ）')
  .refine(r => r.decided === undefined || (r.action === 'resolve' && r.section === 'open'), '決めたことは、未解決を解決にした記録にだけ書きます');
export type ItemResolution = z.infer<typeof itemResolutionSchema>;
const nowItemSchema = z.object({
  key: digest, section: z.enum(itemSections), label: z.string().max(200), text: z.string().max(4000), input_id: inputIdSchema,
  // AIが付けた一覧用の短い見出し（item-titles.ts）。30文字以内の行・見出しのない行と旧版の一覧にはない。もとの文はtext。
  title: itemTitleSchema.optional(),
  // 完了・解決（actionなし）か、誤りとして外した記録（action: exclude と理由・一言）。どちらも欄からは外れる。
  resolution: z.object({ id: resolutionIdSchema, at: z.string().datetime({ offset: true }), source: z.string().max(200), action: z.literal('exclude').optional(), reason: exclusionReasonSchema.optional(), note: exclusionNoteSchema.optional(), not_doing_line: notDoingLineSchema.optional() }).strict().nullable(),
  // 本人が付けた期日・見直す日（item-schedules）。旧版の一覧にはない。
  // repeatは定例の繰り返し（unit・every、毎月はday）。繰り返しのない項目と旧版の一覧にはない。
  // weekdaysは曜日の指定（1=月 … 7=日）。曜日を知らない版のアプリがrepeatを読めるよう、repeatの外に置く（記録ではrepeatの中にある）。
  schedule: z.object({ id: z.string().regex(/^SCH-[0-9A-HJKMNP-TV-Z]{26}$/), due: z.string().nullable(), review_after: z.string().nullable(), repeat: z.object({ unit: z.enum(['day', 'week', 'month']), every: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31).optional() }).strict().optional(), weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(), firmness: z.enum(['firm', 'soft']).optional() }).strict().nullable().optional(),
  // 定例の続き具合（item-rounds）。直近の回の完了・見送り、見送りの続き、完了の遅れ、続いていないか。回の記録のない項目・繰り返しのない項目と旧版の一覧にはない。
  rounds: z.object({ recent: z.array(z.enum(['done', 'skip'])).max(8), skip_streak: z.number().int().min(0).max(8), delay_days: z.number().int().min(0).nullable(), lagging: z.boolean(), kept_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict().optional(),
  // 本人が付けた手間の目安（item-efforts）。quick: 15分ほど / hour: 1時間ほど / half-day: 半日以上。目安のない項目と旧版の一覧にはない。
  effort: z.enum(['quick', 'hour', 'half-day']).optional(),
  // 本人が付けた場所・道具の札（item-contexts）。付けた順。札のない項目と旧版の一覧にはない。
  contexts: z.array(z.string().min(1).max(20)).min(1).max(8).optional(),
  // 本人が添えた資料（item-references）。添えた順。kind: inputは記録（入力ID）、urlはURL。titleは本人が付けた名前（任意）。資料のない項目と旧版の一覧にはない。
  references: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('input'), input_id: inputIdSchema, title: z.string().min(1).max(100).optional() }).strict(),
    z.object({ kind: z.literal('url'), url: z.string().min(1).max(500), title: z.string().min(1).max(100).optional() }).strict(),
  ])).min(1).max(5).optional(),
  // 本人が付けた手順（item-steps）。itemsは手順、doneは終えた手順の数。手順のない項目と旧版の一覧にはない。
  steps: z.object({ id: z.string().regex(/^STP-[0-9A-HJKMNP-TV-Z]{26}$/), items: z.array(z.string().min(1).max(200)).min(2).max(10), done: z.number().int().min(0).max(10) }).strict().optional(),
  // 本人が付けた連絡待ちの印（item-waits）。sinceは頼んだ日、whoは相手（任意）。印のない項目と旧版の一覧にはない。
  waiting: z.object({ id: z.string().regex(/^WAIT-[0-9A-HJKMNP-TV-Z]{26}$/), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), who: z.string().min(1).max(40).optional() }).strict().optional(),
  // 本人が付けた「次に話すこと」の印（item-agendas）。personは相手の人のID（登録した人）。印のない項目と旧版の一覧にはない。
  agenda: z.object({ id: z.string().regex(/^AGD-[0-9A-HJKMNP-TV-Z]{26}$/), person: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/) }).strict().optional(),
  // 本人が付けた「頼まれたこと」の印（item-promises）。sinceは頼まれた日、personは登録した相手のID、whoは登録していない相手の名前（どちらか一方）。印のない項目と旧版の一覧にはない。
  promise: z.object({ id: z.string().regex(/^PROM-[0-9A-HJKMNP-TV-Z]{26}$/), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), person: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/).optional(), who: z.string().min(1).max(40).optional() }).strict().optional(),
  // 本人が付けた「AIに任せる」の印（item-delegations）。sinceは任せた日、toは任せる相手のAI、noteは頼むときのひとこと（どちらも任意）。印のない項目と旧版の一覧にはない。
  delegation: z.object({ id: z.string().regex(/^DELEG-[0-9A-HJKMNP-TV-Z]{26}$/), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().min(1).max(40).optional(), note: z.string().min(1).max(200).optional() }).strict().optional(),
  // 任されたAIからの質問と本人の答え（item-questions）。最後の質問の今の状態で、ask_idは答えるときに指定する質問のID。質問のない項目と旧版の一覧にはない。
  question: nowItemQuestionSchema.optional(),
  // 本人が振り分けたプロジェクトの節目（item-milestones）。milestoneは節目のID（今の並びにある節目だけ）。振り分けのない項目・プロジェクト未定の行と旧版の一覧にはない。
  milestone: z.object({ id: z.string().regex(/^IMS-[0-9A-HJKMNP-TV-Z]{26}$/), milestone: z.string().regex(/^MS-[0-9A-HJKMNP-TV-Z]{26}$/) }).strict().optional(),
  // 本人が付けた「取りかかり中」の印（item-progress）。sinceは始めた日、updatedは効いている記録を書いた日、noteはどこまで進んだか（任意）。印のない項目と旧版の一覧にはない。
  progress: z.object({ id: z.string().regex(/^PROG-[0-9A-HJKMNP-TV-Z]{26}$/), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), updated: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), note: z.string().min(1).max(80).optional() }).strict().optional(),
  // 本人が付けた「先に済ませること」（item-blocks）。itemsは先の項目（置き場・キー・欄・本文・根拠の入力。根拠は統合先への読み替えに使う）。先の項目の今の状態は、読む側が先の項目の一覧から決める。印のない項目と旧版の一覧にはない。
  after: z.object({ id: z.string().regex(/^BLK-[0-9A-HJKMNP-TV-Z]{26}$/), items: z.array(z.object({ project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections), text: z.string().max(4000), input_id: inputIdSchema }).strict()).min(1).max(3) }).strict().optional(),
  // 本人が未解決に並べた選択肢（item-options）。sinceは最初に並べた日、listは選択肢（名前・良い点・気になる点）。選択肢のない項目と旧版の一覧にはない。
  options: z.object({ id: z.string().regex(/^OPT-[0-9A-HJKMNP-TV-Z]{26}$/), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), list: z.array(z.object({ label: z.string().min(1).max(40), pros: z.string().min(1).max(80).optional(), cons: z.string().min(1).max(80).optional() }).strict()).min(2).max(4) }).strict().optional(),
  // 本人が「いつかやる」へ移した項目（item-somedays）。sinceは移した日、reviewedは最後に見直した日（見直していなければ移した日）。移していない項目と旧版の一覧にはない。
  someday: z.object({ id: z.string().regex(/^SMD-[0-9A-HJKMNP-TV-Z]{26}$/), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict().optional(),
  // 本人がプロジェクトを指定したメモから、AIが「片付いたかも」と示したもの。未確認で、完了・解決ではない。片付いていない項目にだけ付く。
  hints: z.array(z.object({ input_id: inputIdSchema, quote: z.string().min(1).max(200), at: z.string().datetime({ offset: true }) }).strict()).max(20).optional(),
  // この項目に触れているメモ（AIの推定。item-relations.ts）。メモの新しい順で、quoteは根拠の文。本人が選んで書いたメモはnotesに載せる。推定のない項目と旧版の一覧にはない。
  related: z.array(z.object({ input_id: inputIdSchema, quote: z.string().min(1).max(200) }).strict()).min(1).max(10).optional(),
  // 作業したAIが作業要約で最後に名指しした作業（worked_items）。onは作業要約の日、stateは進めた・終えたかも、toolは作業したAIのツール名。
  // 本人の報告ではない（完了・解決ではない）。名指しのない項目と旧版の一覧にはない。
  worked: z.object({ on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), input_id: inputIdSchema, state: z.enum(['progressed', 'maybe-done']), tool: z.string().min(1).max(100).optional() }).strict().optional(),
  // 本人がこの項目について書いたメモ（item-notes.ts）。countは件数、onは最後のメモの日、input_idsはメモのID（新しい順、20件まで）。片付いた項目にも残る。メモのない項目と旧版の一覧にはない。
  notes: z.object({ count: z.number().int().min(1), on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), input_ids: z.array(inputIdSchema).min(1).max(20) }).strict().optional(),
  // 本人が直接追加した行動（入力の種類action）。fromはAIが読み取った行を行動にしたときの元の行（根拠の入力ID・直す前の本文・項目キー）。旧版の一覧にはない。
  action: z.object({ from: z.object({ input_id: inputIdSchema, text: z.string().min(1).max(2000), key: digest.optional() }).strict().optional() }).strict().optional(),
}).strict();
export type NowItem = z.infer<typeof nowItemSchema>;
// foldsは、ほぼ同じ行として代表の行へまとめた行（item-folds.ts）。まとめた行はitemsに載らない。まとめのない一覧と旧版の一覧にはない。
export const nowItemsSchema = z.object({ schema_version: z.literal(1), project: itemScopeSchema, generated_at: z.string().datetime({ offset: true }), items: z.array(nowItemSchema), folds: z.array(foldEntrySchema).max(2000).optional(), proposals: z.array(foldProposalSchema).max(500).optional(),
  // 本人が「やらない」と断った候補（candidate-declines.ts。新しい順）。断った候補がない置き場と、旧版の一覧にはない。
  declined: z.array(declinedEntrySchema).max(DECLINED_LISTED_MAX).optional(),
  // 断った候補の全体の件数。declinedに載せきれなかったときだけ付ける。
  declined_total: z.number().int().min(DECLINED_LISTED_MAX + 1).optional(),
  // 本人が書いた現在地（project-current.ts）。書いていないプロジェクトと、旧版の一覧にはない。
  current: z.object({ id: projectCurrentIdSchema, lines: projectCurrentLinesSchema.min(1), written_at: z.string().datetime({ offset: true }) }).strict().optional(),
  // メモからAIがまとめた現在地の下書き（current-drafts.ts。未確認）。input_idsはもとのメモ。出す下書きのないプロジェクトと、旧版の一覧にはない。
  current_draft: z.object({ created_at: z.string().datetime({ offset: true }), lines: z.array(z.object({ text: projectCurrentLineSchema, input_ids: z.array(inputIdSchema).min(1).max(5) }).strict()).min(1).max(3) }).strict().optional() }).strict();
export type NowItems = z.infer<typeof nowItemsSchema>;

/**
 * 依頼した項目の今の状態では受け付けられない理由。同じ内容の依頼は何度受け付けても同じ結果になるため、受付は再試行しない。
 * item-missing: NOWに項目がない / item-closed: 既に解決済み・誤りとして外した / item-open: 解決済みではない（戻す依頼）
 * / item-not-action: プロジェクト未定の行のうち、本人が追加した行動でない行に印を付けようとした。
 */
export type ItemTargetReason = { code: 'item-missing' } | { code: 'item-closed'; state: 'resolved' | 'excluded' } | { code: 'item-open' } | { code: 'item-not-action' };
export class ItemTargetError extends Error {
  constructor(readonly reason: ItemTargetReason, message: string) {
    super(message);
    this.name = 'ItemTargetError';
  }
}
/**
 * 依頼した状態に既になっているため、何も変えなかったときの例外（外す印が既にない・同じ印が既に付いている）。
 * 同じ内容の依頼は何度受け付けても同じ結果になるため、受付は理由を付けて断り、再試行しない。
 * 文は印の種類ごとに違うので、例外の文をそのまま本人へ示す。
 */
export class ItemUnchangedError extends Error {
  readonly reason = { code: 'item-unchanged' } as const;
  constructor(message: string) {
    super(message);
    this.name = 'ItemUnchangedError';
  }
}
/** 受付ファイルで依頼した本人とHOMEへ示す文。CLIの例外文とは別に、何が起きた可能性があるかと次の操作を示す。 */
export function itemTargetMessage(reason: ItemTargetReason): string {
  if (reason.code === 'item-missing') return 'NOWにこの項目がありませんでした。先に届いた依頼で片付いたか、同じメモの別の項目を「別のプロジェクトの話」として外し、メモごとプロジェクトから外れたか、ほぼ同じ行として別の行へまとめられた可能性があります。再読込してNOWを確認してください（まとめた行は、代表の行の「似た行」から分けられます）。';
  if (reason.code === 'item-closed') return `この項目は既に${reason.state === 'excluded' ? '誤りとして外されていました' : '解決済み・完了になっていました'}。変える場合は未解決に戻してから操作してください。`;
  if (reason.code === 'item-not-action') return 'プロジェクト未定の行に期日・手間の目安を付けられるのは、本人が追加した行動だけです。先に「やることに確定」してください';
  return 'この項目は解決済みではありませんでした。既に未解決に戻っている可能性があります。再読込してNOWを確認してください。';
}

const resolutionDir = '90_system/item-resolutions';
export const nowItemsPath = (projectId: string) => `90_system/now-items/${projectId}.json`;

/** 項目の同一性。同じ入力の同じ欄・同じ本文だけを同じ項目とし、新しい報告で同じ本文が出た場合は別の項目になる。 */
export function itemKey(projectId: string, section: ItemSection, inputId: string, text: string): string {
  return hash(`${projectId}\n${section}\n${inputId}\n${text}`);
}

/** 統合元→統合先。定義を読めないときは読み替えない（定義の不正はHOMEとdoctorで示す）。 */
export async function itemMergeTargets(vault: Vault): Promise<Map<string, string>> {
  try { return mergeTargets((await inspectProjects(vault.config)).projects); } catch { return new Map(); }
}
/**
 * 統合元のプロジェクトで付けた記録を、統合先の項目の記録として読み替える。項目キーはプロジェクトIDを含むため、
 * 記録に残した欄・根拠・本文から統合先でのキーを求め直す。ファイルは書き換えず、統合を取り消せば元に戻る。
 */
export function retargetItemRecord<T extends { project_id: string; item_key: string; section: ItemSection; input_id: string; text: string }>(record: T, targets: Map<string, string>): T {
  const target = targets.get(record.project_id);
  return target ? { ...record, project_id: target, item_key: itemKey(target, record.section, record.input_id, record.text) } : record;
}
/** 統合していた期間。startは統合の記録の日時、endは取り消しの記録の日時（記録がなく手で外した統合は無限）。 */
export interface MergeWindow { from: string; into: string; start: number; end: number }
/**
 * 終わった統合の期間を、統合先のプロジェクトごとに返す。いまも統合されている期間は含めない（統合先への読み替えで扱う）。
 * 統合の記録が読めなくても、項目の記録の読取は止めない（不正な記録はdoctorが示す）。
 */
export async function closedMergeWindows(vault: Vault, targets: Map<string, string>): Promise<Map<string, MergeWindow[]>> {
  const records: { id: string; action: string; from_id: string; into_id: string; changed_at: number; merge_id?: string }[] = [];
  for (const path of await vault.files('90_system/project-merges')) {
    if (!/^90_system\/project-merges\/PMG-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const r = JSON.parse((await vault.read(path))!) as Record<string, unknown>, at = typeof r.changed_at === 'string' ? Date.parse(r.changed_at) : NaN;
      if (typeof r.id !== 'string' || typeof r.action !== 'string' || typeof r.from_id !== 'string' || typeof r.into_id !== 'string' || !Number.isFinite(at)) continue;
      records.push({ id: r.id, action: r.action, from_id: r.from_id, into_id: r.into_id, changed_at: at, ...(typeof r.merge_id === 'string' ? { merge_id: r.merge_id } : {}) });
    } catch { /* 読めない記録は使わない。 */ }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  const windows = new Map<string, MergeWindow[]>();
  for (const m of records) {
    if (m.action !== 'merge') continue;
    const undo = records.find(u => u.action === 'unmerge' && u.id > m.id && (u.merge_id === m.id || (u.merge_id === undefined && u.from_id === m.from_id && u.into_id === m.into_id)));
    // 取り消しの記録がなく、いまも同じ統合先に統合されていれば、続いている統合。
    if (!undo && targets.get(m.from_id) === m.into_id) continue;
    const list = windows.get(m.into_id) ?? [];
    list.push({ from: m.from_id, into: m.into_id, start: m.changed_at, end: undo?.changed_at ?? Number.POSITIVE_INFINITY });
    windows.set(m.into_id, list);
  }
  return windows;
}
/** 記録の日時が、その統合先へfromが統合されていた期間に入るか。 */
export const withinMergeWindow = (windows: Map<string, MergeWindow[]>, into: string, from: string, at: string) => {
  const t = Date.parse(at);
  return windows.get(into)?.some(w => w.from === from && t >= w.start && t < w.end) === true;
};
/**
 * 項目の記録を、いまの統合の状態に合わせて読み替える。
 * - 統合元のプロジェクトで付けた記録は、統合先の項目の記録として読む。
 * - 統合を取り消した後は、統合していた間に統合先で付けた記録のうち、本人が統合元を指定した入力から出た項目のものを、
 *   統合元の項目の記録として読む（根拠の入力が統合元へ戻るため）。統合の前や取り消しの後に統合先で付けた記録は移さない。
 */
export async function settleItemRecords<T extends { project_id: string; item_key: string; section: ItemSection; input_id: string; text: string; created_at: string }>(vault: Vault, records: T[]): Promise<T[]> {
  // 本人の行動に付けた記録かを、引き継ぎの規則（item-schedules.tsのeffectiveItemRecords）で見分けられるようにする。
  await learnActionInputs(vault, records);
  // 話ごとに分けたメモ・分けるのをやめたメモの項目の記録を、今の項目の記録として読む（memo-split-carry.ts）。統合の読み替えより先に行う。
  const split = await splitRetargeter(vault, records);
  if (split) records = records.map(split);
  const targets = await itemMergeTargets(vault), forward = targets.size ? records.map(r => retargetItemRecord(r, targets)) : records;
  const windows = await closedMergeWindows(vault, targets);
  if (!forward.some(r => windows.has(r.project_id))) return forward;
  const owners = new Map((await readInputs(vault.config)).map(i => [i.id, i.project]));
  return forward.map(r => {
    const owner = owners.get(r.input_id), home = owner === undefined ? undefined : targets.get(owner) ?? owner;
    return owner !== undefined && home !== undefined && home !== r.project_id && withinMergeWindow(windows, r.project_id, owner, r.created_at) ? { ...r, project_id: home, item_key: itemKey(home, r.section, r.input_id, r.text) } : r;
  });
}
/** rawを指定すると、統合の読み替えをせず記録のままを返す（同じ受付IDの再送の照合に使う）。 */
export async function readItemResolutions(vault: Vault, options: { raw?: boolean } = {}): Promise<ItemResolution[]> {
  // NOWの作り直しでは直接・外す記録・統合の読み替えの3か所から読むため、Writerロックの1区間では1回だけ読む。
  const result = await readOncePerLock(vault.config, 'item-resolutions', [resolutionDir], () => loadItemResolutions(vault));
  return options.raw ? result : settleItemRecords(vault, result);
}
async function loadItemResolutions(vault: Vault): Promise<ItemResolution[]> {
  const result: ItemResolution[] = [];
  for (const path of await vault.files(resolutionDir)) {
    if (!/^90_system\/item-resolutions\/RES-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    let record: ItemResolution;
    try { record = itemResolutionSchema.parse(JSON.parse((await vault.read(path))!)); } catch { throw new Error(`解決記録が不正です: ${path}`); }
    if (path !== `${resolutionDir}/${record.id}.json`) throw new Error(`解決記録とパスが一致しません: ${path}`);
    result.push(record);
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}
/** 完了・解決などの記録を1件書く（Writerロック内）。 */
export async function writeItemResolutionLocked(vault: Vault, record: ItemResolution): Promise<void> {
  if (!await vault.create(`${resolutionDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('解決記録が競合しました');
}
/** 項目ごとに最後の記録だけを有効にする。最後が解決・誤りとして外すなら欄から外れたまま、再開なら未解決へ戻す。 */
export function activeResolutions(records: ItemResolution[], projectId?: string): Map<string, ItemResolution> {
  const latest = new Map<string, ItemResolution>();
  for (const r of records) if (!projectId || r.project_id === projectId) latest.set(r.item_key, r);
  for (const [key, r] of latest) if (r.action === 'reopen') latest.delete(key);
  return latest;
}
/** 今も有効な「誤りとして外す」記録（全プロジェクト、古い順）。項目はプロジェクトごとなので、プロジェクトと項目キーの組で最後の記録を見る。 */
export function activeExclusions(records: ItemResolution[]): ItemResolution[] {
  const latest = new Map<string, ItemResolution>();
  for (const r of records) latest.set(`${r.project_id}\n${r.item_key}`, r);
  return [...latest.values()].filter(r => r.action === 'exclude').sort((a, b) => a.id.localeCompare(b.id));
}
/**
 * 入力ごとの、本人が「別のプロジェクトの話」として外したプロジェクト。
 * AIが推定した帰属（帰属候補）だけを取り消すために使い、本人が指定したプロジェクトは変えない。
 */
export function wrongProjectsByInput(exclusions: ItemResolution[]): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const r of exclusions) if (r.reason === 'wrong-project') { const set = result.get(r.input_id); if (set) set.add(r.project_id); else result.set(r.input_id, new Set([r.project_id])); }
  return result;
}
export async function readNowItems(vault: Vault, projectId: string): Promise<NowItems | undefined> {
  const raw = await vault.read(nowItemsPath(projectId));
  if (raw === undefined) return undefined;
  const parsed = nowItemsSchema.parse(JSON.parse(raw));
  if (parsed.project !== projectId) throw new Error('NOW項目の記録とプロジェクトが一致しません');
  return parsed;
}

/**
 * プロジェクトのNOWか項目一覧に、今その入力（のどれか）が載っているか。作り直すNOWを選ぶのに使う。
 * 手で直したNOW.mdは書き直さない（新しい版は競合として退避する）ので、その後に足した入力は、いつも書き直す項目一覧で見つける。
 */
export async function projectShowsInput(vault: Vault, projectId: string, ids: ReadonlySet<string>): Promise<boolean> {
  const has = (list: unknown, id: (entry: any) => unknown) => Array.isArray(list) && list.some(e => ids.has(id(e) as string));
  const now = await vault.read(`10_projects/${projectId}/NOW.md`);
  // 手で壊したNOWは、作り直しのときに競合として退避する。読めない一覧も、作り直しのときに書き直す。
  if (now !== undefined) try { if (has(parseMarkdown(now).meta.input_ids, i => i)) return true; } catch { /* 上のとおり。 */ }
  const raw = await vault.read(nowItemsPath(projectId));
  if (raw !== undefined) try {
    const list = JSON.parse(raw), rows = [list.items, list.folds, list.proposals, list.declined];
    // 行の根拠のほか、行に触れているメモと、現在地の下書きのもとになったメモも見る。
    if (rows.some(l => has(l, e => e?.input_id)) || (list.items ?? []).some((i: any) => has(i?.related, r => r?.input_id))) return true;
    return (list.current_draft?.lines ?? []).some((l: any) => has(l?.input_ids, i => i));
  } catch { /* 上のとおり。 */ }
  return false;
}

export interface ItemResolutionRequest {
  projectId: string; itemKey: string; action: ItemAction; source: string; sourceEventId?: string; /** 誤りとして外す理由（action: exclude のときだけ、必須）。 */ reason?: ExclusionReason; /** 本人の一言（任意）。 */ note?: string;
  /** やらないことに当たるとして外すときの、当たった行（reason: out-of-scope のときだけ、必須。今のproject.mdのnot_doingの行であること）。 */ notDoingLine?: string;
  /** 決めて解決にするときの、並べた選択肢から選んだ名前（chosen）か本人が書いた決めたこと（decided）と、理由（action: resolve のプロジェクトの未解決だけ。item-options.ts）。 */ decision?: { chosen: string; reason?: string } | { decided: string; reason?: string };
  /** 答え合わせの日（action: resolve のプロジェクトの未解決だけ。明日から2年以内。item-decision-checks.ts）。 */ checkOn?: string;
  /** 今日（検証用）。 */ now?: Date;
}
export interface ItemResolutionResult { projectId: string; itemKey: string; action: ItemAction; resolutionId: string; deduped: boolean }
const requestSchema = z.object({ projectId: itemScopeSchema, itemKey: digest, action: z.enum(itemActions), source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), reason: exclusionReasonSchema.optional(), note: exclusionNoteRequestSchema.optional(), notDoingLine: notDoingLineSchema.optional(), decision: z.union([z.object({ chosen: z.string(), reason: z.string().optional() }).strict(), z.object({ decided: z.string(), reason: z.string().optional() }).strict()]).optional(), checkOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), now: z.date().optional() }).strict();

/**
 * 直近に生成したNOW項目の一覧にある項目だけを、完了・解決にする、誤りとして外す、または未解決へ戻す。
 * 記録を先に作り、NOWの再生成前に停止した場合は同じ受付IDの再送で再生成だけを行う。
 * 「別のプロジェクトの話」として外した入力は、AIが推定した帰属からそのプロジェクトが外れる（views・associationsが記録から決める）。
 */
export async function setItemResolution(config: HubConfig, request: ItemResolutionRequest): Promise<ItemResolutionResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  if (!exclusionFields({ ...r, ...(r.notDoingLine !== undefined ? { not_doing_line: r.notDoingLine } : {}) })) throw new Error(r.action !== 'exclude' ? '理由と一言は、誤りとして外すときだけ指定できます' : r.reason === undefined ? '誤りとして外す理由を指定してください' : '「やらないと決めたこと」として外すときは、当たる行を1つ指定してください（ほかの理由では指定しません）');
  // NOWの再生成はviews.tsに依存するため、循環を避けて遅延読込する。
  const { rebuildNowLocked, rebuildNowsForInputLocked, readReceipts } = await import('./views.js');
  const unassigned = r.projectId === UNASSIGNED_SCOPE;
  // プロジェクト未定の行は、メモの読み直しや関連の変更をしない。外す理由は「もう古い」（行動ではない・もうやらない）だけ。
  if (unassigned && r.action === 'exclude' && r.reason !== UNASSIGNED_EXCLUSION_REASON) throw new Error('プロジェクト未定の行は、「もう古い」としてだけ外せます（メモの読み直しはしません）');
  const { rebuildUnassignedLocked } = unassigned ? await import('./unassigned-actions.js') : { rebuildUnassignedLocked: undefined };
  // 選択肢から決める報告は、決めた記録（item-options）も書く。本人が書いた決めたことは、解決の記録そのものに残す。item-options.tsはこのファイルを読み込むため、循環を避けて遅延読込する。
  const decide = r.decision ? await import('./item-options.js') : undefined;
  if (decide && r.action !== 'resolve') throw new decide.ItemOptionsError({ code: 'options-refused', cause: 'decided' in r.decision! ? 'decided-target' : 'not-resolve' });
  const decision = decide && r.decision && 'chosen' in r.decision ? decide.decisionRequestSchema.parse(r.decision) : undefined;
  const written = decide && r.decision && 'decided' in r.decision ? decide.writtenDecisionSchema.parse(r.decision) : undefined;
  if (decide && written && unassigned) throw new decide.ItemOptionsError({ code: 'options-refused', cause: 'decided-target' });
  // 答え合わせの日を添えた報告は、答え合わせの記録（item-decision-checks）も解決の記録より先に書く。
  const check = r.checkOn !== undefined ? await import('./item-decision-checks.js') : undefined;
  if (check && (r.action !== 'resolve' || unassigned)) throw new check.DecisionCheckError({ code: 'decision-check-refused', cause: 'target' });
  return vault.withLock(async () => {
    const projects = await readProjects(config);
    if (!unassigned && !projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    const records = await readItemResolutions(vault);
    // 誤りとして外す・それを戻す操作は、読み直しの結果や帰属の取り消しを通じてほかのプロジェクトのNOWにも及ぶ。
    // プロジェクト未定の行は、その一覧だけを作り直す。
    const rebuild = async (inputId?: string) => {
      if (rebuildUnassignedLocked) { await rebuildUnassignedLocked(config, vault); return; }
      const inputs = await readInputs(config), receipts = await readReceipts(config);
      if (inputId) await rebuildNowsForInputLocked(vault, config, projects.map(p => p.id), inputId, r.projectId, inputs, receipts);
      else await rebuildNowLocked(vault, config, r.projectId, inputs, receipts);
    };
    const wide = (record: ItemResolution, undone?: ItemResolution) => record.action === 'exclude' || undone?.action === 'exclude' ? record.input_id : undefined;
    const before = (record: ItemResolution) => records.filter(x => x.project_id === record.project_id && x.item_key === record.item_key && x.id < record.id).at(-1);
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      const previous = (await readItemResolutions(vault, { raw: true })).find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.item_key !== r.itemKey || previous.action !== r.action || previous.reason !== r.reason || previous.note !== r.note || previous.not_doing_line !== r.notDoingLine || previous.decided?.text !== written?.decided || previous.decided?.reason !== written?.reason) throw new Error('同じ受付IDで別の解決報告が記録されています');
        // 決めた記録は解決の記録より先に書くので、解決の記録があれば決めた記録もある。同じ決め方かを確かめる。
        if (decision || previous.action === 'resolve') {
          const { readItemOptions } = decide ?? await import('./item-options.js');
          const recorded = (await readItemOptions(vault, { raw: true })).records.find(x => x.decision?.resolution === previous.id);
          if ((recorded?.decision?.chosen ?? null) !== (decision?.chosen ?? null) || recorded?.decision?.reason !== decision?.reason) throw new Error('同じ受付IDで別の解決報告が記録されています');
          // 答え合わせの日も解決の記録より先に書くので、同じ日かを確かめる。
          const { readDecisionChecks } = check ?? await import('./item-decision-checks.js');
          const checked = (await readDecisionChecks(vault, { raw: true })).records.find(x => x.resolution === previous.id && x.outcome === null);
          if ((checked?.check_on ?? null) !== (r.checkOn ?? null)) throw new Error('同じ受付IDで別の解決報告が記録されています');
        }
        await rebuild(wide(previous, before(previous)));
        return { projectId: r.projectId, itemKey: r.itemKey, action: r.action, resolutionId: previous.id, deduped: true };
      }
    }
    // 統合済みのプロジェクトの項目は統合先のNOWにある（キーも統合先のものになる）。
    if (!unassigned) assertNotMerged(projects, r.projectId);
    const items = await readNowItems(vault, r.projectId);
    const item = items?.items.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    const active = activeResolutions(records, r.projectId).get(r.itemKey);
    if (r.action !== 'reopen' && active) throw new ItemTargetError({ code: 'item-closed', state: active.action === 'exclude' ? 'excluded' : 'resolved' }, active.action === 'exclude' ? 'この項目は既に誤りとして外しています。変えるときは未解決に戻してから操作してください' : 'この項目は既に解決済みです');
    if (r.action === 'reopen' && !active) throw new ItemTargetError({ code: 'item-open' }, 'この項目は解決済みではありません');
    // 本人が追加した行動はAIの読み取りではないため、読み違い・別のプロジェクトの話としては外さない（その例をモデルへ渡さないため）。
    if (r.action === 'exclude' && item.action && r.reason !== 'outdated') throw new Error('本人が追加した行動は、「もう古い」としてだけ外せます（読み違い・別のプロジェクトの話・やらないと決めたことはAIの読み取りに使います）');
    // 「やらないと決めたこと」は、今の定義にある行に当たるときだけ（行を消した・書き換えた後の依頼は、定義を確かめ直してもらう）。
    if (r.notDoingLine !== undefined && !notDoingLines(projects.find(p => p.id === r.projectId)?.not_doing).includes(r.notDoingLine)) throw new ProjectChangeError('changed', 'やらないことの行が見つかりません。プロジェクトの定義を確かめ直してください');
    if (decide && written && item.section !== 'open') throw new decide.ItemOptionsError({ code: 'options-refused', cause: 'decided-target' });
    let id = `RES-${ulid()}`;
    const superseded = (resolution: string) => records.some(x => x.project_id === r.projectId && x.item_key === r.itemKey && x.id > resolution);
    // 答え合わせの日は、同じ受付IDで先に書いた記録がなければ確かめる（書いた後の停止からの再送は、日が過ぎても同じ記録を使う）。
    // 先に書いた記録があっても、停止の後に項目が動いていて新しい解決の記録IDで書き直すなら、日を確かめ直す。
    const checkedId = check ? await check.writtenDecisionCheckResolution(vault, r.source, r.sourceEventId) : undefined;
    if (check && (checkedId === undefined || superseded(checkedId))) check.assertDecisionCheckTarget({ projectId: r.projectId, action: r.action, item, checkOn: r.checkOn!, rule: config, ...(r.now ? { now: r.now } : {}), unassigned });
    else if (check && item.section !== 'open') throw new check.DecisionCheckError({ code: 'decision-check-refused', cause: 'target' });
    if (decide && decision) {
      // 決めた記録を先に書き、そこに解決の記録IDを残す（解決の記録を書く前に停止しても、同じ受付IDの再送で同じIDの解決の記録を書く）。
      const prepared = await decide.prepareDecisionLocked(vault, { projectId: r.projectId, item, items: items!.items, resolvedKeys: activeResolutions(records, r.projectId), decision, resolutionId: id, source: r.source, ...(r.sourceEventId ? { sourceEventId: r.sourceEventId } : {}), superseded });
      if ('written' in prepared) id = prepared.written.decision!.resolution;
      else await decide.writeDecisionLocked(vault, prepared.record);
    } else if (checkedId !== undefined && !superseded(checkedId)) id = checkedId;
    if (check) {
      const prepared = await check.prepareDecisionCheckLocked(vault, { projectId: r.projectId, item, checkOn: r.checkOn!, resolutionId: id, source: r.source, ...(r.sourceEventId ? { sourceEventId: r.sourceEventId } : {}) });
      if (prepared) await check.writeDecisionCheckLocked(vault, prepared);
    }
    // 並んでいた選択肢は、見送った案として名前だけを残す（書いた文と同じ名前の選択肢は、選んだものなので除く）。
    const passed = decide && written ? (await decide.optionLabelsLocked(vault, r.projectId, item, items!.items, activeResolutions(records, r.projectId))).filter(label => label !== written.decided) : [];
    const record: ItemResolution = {
      schema_version: 1, id, project_id: r.projectId, item_key: r.itemKey, section: item.section, text: item.text, input_id: item.input_id,
      action: r.action, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
      ...(r.reason ? { reason: r.reason } : {}), ...(r.note ? { note: r.note } : {}), ...(r.notDoingLine !== undefined ? { not_doing_line: r.notDoingLine } : {}),
      ...(written ? { decided: { text: written.decided, ...(written.reason !== undefined ? { reason: written.reason } : {}), ...(passed.length ? { passed } : {}) } } : {}),
    };
    await writeItemResolutionLocked(vault, record);
    await rebuild(wide(record, active));
    return { projectId: r.projectId, itemKey: r.itemKey, action: r.action, resolutionId: record.id, deduped: false };
  });
}
