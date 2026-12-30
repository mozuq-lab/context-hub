import { z } from 'zod';
import { Vault, readOncePerLock } from './storage.js';
import { itemScopeSchema } from './item-resolutions.js';

/**
 * 反映されたあとの答えを取り消した記録（90_system/answer-undos/<答えの記録ID>.json。1つの答えに1件）。操作はanswer-undo-actions.ts。
 *
 * 前の答えの記録は消さず、書き換えない。取り消しの記録を足し、次のように効かせる。
 * - 「片付いたかも」「返事が来たかも」の見送り・定例の回: 記録を読むときに、取り消した記録を除く。
 * - 定例の回で進めた期日と手順・答え合わせの答え: 前の状態を書いた新しい記録を足す（最後の記録が効く種類なので、取り消しを知らない版でも正しく読める）。
 * - 方針の候補・プロジェクト案の却下: 候補1件に判断の記録は1つと決まっているため、同じ中身の候補を新しいIDで出し直す（出し直した候補は、ふつうの候補として選べる）。
 *
 * 足す記録の中身はwritesに入れて先に書く。途中で止まっても、同じ依頼の再送で同じ中身を書き足せる。
 */
export const answerUndoKinds = ['policy', 'project', 'hint', 'wait-reply', 'occurrence', 'decision-check'] as const;
export type AnswerUndoKind = typeof answerUndoKinds[number];
/** 答えの記録IDの頭文字と種類。 */
const prefixes = { APR: 'policy', PAPR: 'project', HDM: 'hint', WREP: 'wait-reply', OCC: 'occurrence', DCK: 'decision-check' } as const satisfies Record<string, AnswerUndoKind>;
export const answerIdSchema = z.string().regex(/^(?:APR|PAPR|HDM|WREP|OCC|DCK)-[0-9A-HJKMNP-TV-Z]{26}$/, '答えの記録IDの形式が不正です');
export const answerUndoKind = (answerId: string): AnswerUndoKind => prefixes[answerId.split('-')[0] as keyof typeof prefixes];

const candidateIdSchema = z.string().regex(/^P?CAN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 出し直した候補。fromは却下した候補、toは同じ中身の新しい候補。 */
export const restoredCandidateSchema = z.object({ from: candidateIdSchema, to: candidateIdSchema }).strict();
export type RestoredCandidate = z.infer<typeof restoredCandidateSchema>;
/** 取り消しで書き足してよい記録のパス。 */
const writePath = /^90_system\/(?:candidates\/CAN-[0-9A-HJKMNP-TV-Z]{26}\.md|project-candidates\/PCAN-[0-9A-HJKMNP-TV-Z]{26}\.md|project-confirmations\/PCAN-[0-9A-HJKMNP-TV-Z]{26}\.json|item-schedules\/SCH-[0-9A-HJKMNP-TV-Z]{26}\.json|item-steps\/STP-[0-9A-HJKMNP-TV-Z]{26}\.json|decision-checks\/DCK-[0-9A-HJKMNP-TV-Z]{26}\.json)$/;
export const answerUndoSchema = z.object({
  schema_version: z.literal(1), answer_id: answerIdSchema, kind: z.enum(answerUndoKinds),
  /** 項目の答えなら、その置き場と項目キー（取り消したときのもの）。 */ project_id: itemScopeSchema.optional(), item_key: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  candidates: z.array(restoredCandidateSchema).min(1).max(100).optional(),
  writes: z.array(z.object({ path: z.string().regex(writePath), content: z.string().min(1).max(100_000) }).strict()).max(200),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict().refine(r => r.kind === answerUndoKind(r.answer_id), '答えの種類が記録IDと一致しません');
export type AnswerUndo = z.infer<typeof answerUndoSchema>;

const undoDir = '90_system/answer-undos';
export const answerUndoPath = (answerId: string) => `${undoDir}/${answerId}.json`;
const recordPattern = /^90_system\/answer-undos\/((?:APR|PAPR|HDM|WREP|OCC|DCK)-[0-9A-HJKMNP-TV-Z]{26})\.json$/;

/** 取り消しの記録を読む（答えの記録IDから引く）。読めない記録はproblemsに返し、その答えは取り消していないものとして扱う（HOMEとdoctorで示す）。 */
export async function readAnswerUndos(vault: Vault): Promise<{ records: ReadonlyMap<string, AnswerUndo>; problems: string[] }> {
  const { records, problems } = await readOncePerLock(vault.config, 'answer-undos', [undoDir], async () => {
    const records: AnswerUndo[] = [], problems: string[] = [];
    for (const path of await vault.files(undoDir)) {
      const id = recordPattern.exec(path)?.[1];
      if (!id) continue;
      try {
        const record = answerUndoSchema.parse(JSON.parse((await vault.read(path))!));
        if (record.answer_id !== id) throw new Error();
        records.push(record);
      } catch { problems.push(path); }
    }
    return { records, problems };
  });
  return { records: new Map(records.map(r => [r.answer_id, r])), problems };
}
/**
 * 却下を取り消して出し直した候補の、前の候補とのつながり。latestは前の候補→今の候補、originは今の候補→最初の候補（何度外して戻しても、たどる）。
 * 前の候補に残した記録（まとめ・分けた印）を、出し直した候補の記録として読むのに使う。
 */
export async function restoredCandidates(vault: Vault): Promise<{ latest: (id: string) => string; origin: (id: string) => string; /** 読めない取り消しの記録がある（前の候補をたどれないことがある）。 */ unreadable: boolean }> {
  const { records, problems } = await readAnswerUndos(vault), pairs = [...records.values()].flatMap(u => u.candidates ?? []);
  const follow = (map: ReadonlyMap<string, string>) => (id: string): string => { const seen = new Set<string>(); let at = id; while (map.has(at) && !seen.has(at)) { seen.add(at); at = map.get(at)!; } return at; };
  return { latest: follow(new Map(pairs.map(c => [c.from, c.to]))), origin: follow(new Map(pairs.map(c => [c.to, c.from]))), unreadable: problems.length > 0 };
}
/** 取り消した答えの記録を除く。 */
export async function withoutUndone<T extends { id: string }>(vault: Vault, records: T[]): Promise<T[]> {
  if (!records.length) return records;
  const undone = (await readAnswerUndos(vault)).records;
  return undone.size ? records.filter(r => !undone.has(r.id)) : records;
}
/** CLIの、対象から決まる受付ID。取り消した後にもう一度同じ答えを送れるよう、取り消しの数を添える。 */
export async function eventAfterUndos(vault: Vault, kind: AnswerUndoKind, event: string): Promise<string> {
  const count = [...(await readAnswerUndos(vault)).records.values()].filter(u => u.kind === kind).length;
  return count ? `${event}:${count}` : event;
}
/** 取り消しで足した記録（日付・手順・答え合わせ）の受付ID。 */
export const undoEvent = (answerId: string) => `answer-undo:${answerId}`;
/** 取り消しで足した記録なら、取り消した答えの記録ID。 */
export const undoneBy = (record: { source_event_id?: unknown }): string | undefined =>
  typeof record.source_event_id === 'string' && record.source_event_id.startsWith('answer-undo:') ? record.source_event_id.slice('answer-undo:'.length) : undefined;

/**
 * 取り消せない理由。missing: 答えの記録がない / adopted: 方針・プロジェクトとして採用した答え / stale: 候補の元のメモを直した、同じ名前のプロジェクトがあるなどで、出し直しても選べない /
 * changed: その後に別の答えや日付の変更がある / closed: 項目が片付いているか一覧にない / unreadable: 取り消しの記録があるが読めない / event-conflict: 同じ受付IDで別の答えを取り消している
 */
export const answerUndoRefusalCauses = ['missing', 'adopted', 'stale', 'changed', 'closed', 'unreadable', 'event-conflict'] as const;
export type AnswerUndoReason = { code: 'answer-undo-refused'; cause: typeof answerUndoRefusalCauses[number] };
const refusalMessages: Record<AnswerUndoReason['cause'], string> = {
  missing: 'この答えの記録が見つかりません。同期して今の状態を確かめてください。',
  adopted: '採用した答えはこの操作では戻せません。方針は「適用をやめる」、作ったプロジェクトは状態の変更を使ってください。',
  stale: 'この候補は、元のメモを直した、同じ名前のプロジェクトがあるなどの理由で、もう選べないため戻せません。',
  changed: 'この答えのあとに、同じ項目への別の答えか日付の変更があるため戻せません。新しい方から順に戻してください。',
  closed: 'この項目は片付いているか、今の一覧にないため戻せません。先に項目を未解決へ戻してください。',
  unreadable: 'この答えを取り消した記録がありますが、読めません。Macでdoctorを実行して確かめてください。',
  'event-conflict': '同じ受付IDで別の答えを取り消した記録があります。保存と反映から依頼を確かめてください。',
};
export function answerUndoMessage(reason: AnswerUndoReason): string { return refusalMessages[reason.cause]; }
export class AnswerUndoError extends Error {
  readonly reason: AnswerUndoReason;
  constructor(cause: AnswerUndoReason['cause']) { super(refusalMessages[cause]); this.name = 'AnswerUndoError'; this.reason = { code: 'answer-undo-refused', cause }; }
}
