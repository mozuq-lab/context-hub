import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { effectiveDelegations, readItemDelegations } from './item-delegations.js';
import { ItemTargetError, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemSection } from './item-resolutions.js';
import { assertRecordTarget, effectiveItemRecords, itemRecordScope } from './item-schedules.js';
import { itemQuestionSchema, parseQuestionAnswer, questionBySchema, questionChoicesSchema, questionIdSchema, questionTextSchema, type ItemQuestion, type NowItemQuestion, type QuestionState } from './item-question-fields.js';
import type { HubConfig } from './types.js';
import { todayIn } from './day-rule.js';

/**
 * 「AIに任せる」の印を付けた項目に、任されたAIが残す質問と、本人の答え（90_system/item-questions/QST-*.json）。
 * AIが残せるのは、任された項目への質問1つだけ。答えが付く（または本人が取り下げる）まで次の質問は残せない。
 * 1件の記録は質問の今の状態の全体（質問・候補・答え）で、聞く・答える・答えを直す・取り下げるたびに新しい記録を書く。ask_idは最初の質問の記録ID。
 * 項目の状態・期日・ほかの印は変えない。質問も答えも、NOW.mdと整理用のモデルへ渡す資料には載せない（HOME・項目の詳細・MCP・アプリにだけ示す）。
 * 引き継ぎ・引き取りの写しは、ほかの項目の印と同じ（item-mark-kinds.ts）。
 */
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const itemQuestionRecordSchema = z.object({
  schema_version: z.literal(1), id: questionIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema, question: itemQuestionSchema,
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemQuestionRecord = z.infer<typeof itemQuestionRecordSchema>;
export const questionDir = '90_system/item-questions';
export const questionPath = (id: string) => `${questionDir}/${id}.json`;
/** 質問は外さず、取り下げた記録で終える（経緯に残し、同じ質問を何度も聞かせないため）。 */
export const questionCleared = (): boolean => false;

/**
 * 断った理由。not-delegated: AIに任せていない項目 / open: まだ答えていない質問がある / missing: 質問がない /
 * changed: 別の質問に変わった / answered: もう答えた質問を取り下げようとした。
 */
export const questionRefusalCauses = ['not-delegated', 'open', 'missing', 'changed', 'answered'] as const;
export type QuestionReason = { code: 'question-refused'; cause: typeof questionRefusalCauses[number] };
export function questionMessage(reason: QuestionReason): string {
  switch (reason.cause) {
    case 'not-delegated': return '質問を残せるのは、本人が「AIに任せる」の印を付けた項目だけです。';
    case 'open': return 'この項目には、まだ答えていない質問があります。答えが付くまで次の質問は残せません。';
    case 'missing': return 'この項目にAIからの質問はありません。同期して今の項目を確かめてください。';
    case 'changed': return 'この質問は、別の質問に変わっています。同期して今の質問を確かめてください。';
    case 'answered': return 'この質問にはもう答えています（取り下げられるのは、答えていない質問だけです）。';
  }
}
export class QuestionError extends Error {
  constructor(readonly reason: QuestionReason) { super(questionMessage(reason)); this.name = 'QuestionError'; }
}
const refuse = (cause: QuestionReason['cause']) => new QuestionError({ code: 'question-refused', cause });

/**
 * 記録と、読めなかった記録のパス。不正な記録があってもNOWやHOMEの生成は止めず、doctorで示す。
 * 統合元のプロジェクトの記録は、ほかの印と同じく統合先の項目の記録として読み替える（rawを指定すると記録のまま）。
 */
export async function readItemQuestions(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemQuestionRecord[]; problems: string[] }> {
  const records: ItemQuestionRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(questionDir)) {
    if (!/^90_system\/item-questions\/QST-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemQuestionRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== questionPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/** 今のNOW項目に効く質問（最後の質問の今の状態）。引き継ぎの規則はほかの印と同じ。 */
export function effectiveQuestions(records: ItemQuestionRecord[], projectId: string, items: Parameters<typeof effectiveItemRecords>[2], resolvedKeys: { has(key: string): boolean }): Map<string, NowItemQuestion> {
  const { byKey } = effectiveItemRecords(records, projectId, items, resolvedKeys, questionCleared);
  return new Map([...byKey].map(([key, r]) => [key, { id: r.id, ...r.question }] as const));
}

/** 本人の答えを待っている質問か（任せた印のある項目の、答えていない質問。印を外した項目の質問は、AIが待っていないので出さない）。 */
export function questionWaiting<T extends { delegation?: unknown; question?: Pick<NowItemQuestion, 'state'> | undefined }>(item: T): item is T & { question: NonNullable<T['question']> } {
  return !!item.delegation && item.question?.state === 'open';
}

/** CLIとMCPで示す質問。ask_idは答えるときに指定するID。 */
export interface QuestionSummary { ask_id: string; state: QuestionState; text: string; choices: string[]; by: string | null; asked_on: string; answer: string | null; answered_on: string | null }
export const questionSummary = (q: NowItemQuestion): QuestionSummary => ({ ask_id: q.ask_id, state: q.state, text: q.text, choices: q.choices ?? [], by: q.by ?? null, asked_on: q.asked_on, answer: q.answer ?? null, answered_on: q.answered_on ?? null });

interface Base { projectId: string; itemKey: string; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface AskQuestionRequest extends Base { question: string; choices?: string[]; by?: string }
export interface AnswerQuestionRequest extends Base { questionId: string; /** 答え。nullは質問の取り下げ。 */ answer: string | null }
export interface AskQuestionResult { projectId: string; itemKey: string; questionId: string; deduped: boolean }
export interface AnswerQuestionResult { projectId: string; itemKey: string; questionId: string; state: Exclude<QuestionState, 'open'>; deduped: boolean }
const base = { projectId: itemScopeSchema, itemKey: digest, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional() };
const askSchema = z.object({ ...base, question: questionTextSchema, choices: questionChoicesSchema.optional(), by: questionBySchema.optional() }).strict();
const answerSchema = z.object({ ...base, questionId: questionIdSchema, answer: z.string().nullable() }).strict();

const sameChoices = (a: readonly string[] | undefined, b: readonly string[] | undefined) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/**
 * 片付いていない今の項目と、そこに効いている質問を読む（Writerロック内）。
 * askIdを指定すると、項目のキーが見つからないとき、その質問が付いている今の項目を使う。任されたAIの作業要約が届くたびに
 * 同じ文面の項目のキーが変わるので、変わる前の端末から送った答えを失わないため（質問のIDは変わらない）。
 */
async function target(vault: Vault, scope: Awaited<ReturnType<typeof itemRecordScope>>, projectId: string, itemKey: string, askId?: string) {
  // 統合済みのプロジェクトの項目は統合先のNOWにある（キーも統合先のものになる）。
  scope.assertOpen();
  const list = (await readNowItems(vault, projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), projectId);
  const { byKey } = effectiveItemRecords((await readItemQuestions(vault)).records, projectId, list, resolved, questionCleared);
  const item = list.find(i => i.key === itemKey) ?? (askId === undefined ? undefined : list.find(i => byKey.get(i.key)?.question.ask_id === askId));
  if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
  assertRecordTarget(scope.unassigned, item);
  const closed = resolved.get(item.key);
  if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
  return { list, resolved, item, current: byKey.get(item.key) };
}
/** 記録を書く（Writerロック内）。 */
async function write(vault: Vault, r: Base, item: { key: string; section: string; text: string; input_id: string }, id: string, question: ItemQuestion): Promise<void> {
  const record: ItemQuestionRecord = {
    schema_version: 1, id, project_id: r.projectId, item_key: item.key, section: item.section as ItemSection, text: item.text, input_id: item.input_id, question,
    source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
  };
  if (!await vault.create(questionPath(id), JSON.stringify(itemQuestionRecordSchema.parse(record), null, 2) + '\n')) throw new Error('AIからの質問の記録が競合しました');
}

/**
 * 任されたAIの質問を残す。直近に生成したNOW項目の一覧にある、片付いていない、「AIに任せる」の印のある項目だけ。
 * 答えていない同じ質問の送り直しは、記録を増やさずに受け付ける。別の質問は、答えが付くまで断る。
 */
export async function askItemQuestion(config: HubConfig, request: AskQuestionRequest): Promise<AskQuestionResult> {
  const r = askSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const scope = await itemRecordScope(config, vault, r.projectId);
    const done = (id: string, deduped: boolean): AskQuestionResult => ({ projectId: r.projectId, itemKey: r.itemKey, questionId: id, deduped });
    if (r.sourceEventId) {
      // 再送の照合は記録のままで行う（受け付けた後にプロジェクトが統合されても、同じ依頼として扱う）。
      const previous = (await readItemQuestions(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        const q = previous.question;
        if (previous.project_id !== r.projectId || previous.item_key !== r.itemKey || q.state !== 'open' || q.text !== r.question || !sameChoices(q.choices, r.choices)) throw new Error('同じ受付IDで別の質問が記録されています');
        await scope.rebuild();
        return done(q.ask_id, true);
      }
    }
    const { list, resolved, item, current } = await target(vault, scope, r.projectId, r.itemKey);
    if (!effectiveDelegations((await readItemDelegations(vault)).records, r.projectId, list, resolved).has(r.itemKey)) throw refuse('not-delegated');
    if (current?.question.state === 'open') {
      if (current.question.text === r.question && sameChoices(current.question.choices, r.choices)) return done(current.question.ask_id, true);
      throw refuse('open');
    }
    const id = `QST-${ulid()}`;
    await write(vault, r, item, id, { ask_id: id, state: 'open', text: r.question, ...(r.choices ? { choices: r.choices } : {}), ...(r.by !== undefined ? { by: r.by } : {}), asked_on: todayIn(config, r.now) });
    await scope.rebuild();
    return done(id, false);
  });
}

/**
 * 本人が質問に答える（answerがnullなら取り下げる）。questionIdは質問のID（項目一覧のask_id）で、別の質問に変わっていれば断る。
 * 答えは後から書き直せ、取り下げた質問にも答えられる。「AIに任せる」の印を外した後でも受け付ける（答えと印を外す依頼が前後しても、答えを失わない）。
 */
export async function answerItemQuestion(config: HubConfig, request: AnswerQuestionRequest): Promise<AnswerQuestionResult> {
  const r = answerSchema.parse(request), vault = new Vault(config), answer = r.answer === null ? null : parseQuestionAnswer(r.answer), state = answer === null ? 'dismissed' : 'answered';
  return vault.withLock(async () => {
    const scope = await itemRecordScope(config, vault, r.projectId);
    const done = (deduped: boolean): AnswerQuestionResult => ({ projectId: r.projectId, itemKey: r.itemKey, questionId: r.questionId, state, deduped });
    if (r.sourceEventId) {
      const previous = (await readItemQuestions(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        const q = previous.question;
        // 項目のキーは、受け付けたときに今の項目のものに読み替えていることがある（質問のIDで同じ依頼と分かる）。
        if (previous.project_id !== r.projectId || q.ask_id !== r.questionId || q.state !== state || (q.answer ?? null) !== answer) throw new Error('同じ受付IDで別の答えが記録されています');
        await scope.rebuild();
        return done(true);
      }
    }
    const { item, current } = await target(vault, scope, r.projectId, r.itemKey, r.questionId);
    if (!current) throw refuse('missing');
    const q = current.question;
    if (q.ask_id !== r.questionId) throw refuse('changed');
    // 別の端末や二度押しで同じ答えが重なったら、望んだ状態になっているので受け付けて何も記録しない。
    if (q.state === state && (q.answer ?? null) === answer) return done(true);
    if (answer === null && q.state === 'answered') throw refuse('answered');
    await write(vault, r, item, `QST-${ulid()}`, {
      ask_id: q.ask_id, state, text: q.text, ...(q.choices ? { choices: q.choices } : {}), ...(q.by !== undefined ? { by: q.by } : {}), asked_on: q.asked_on,
      ...(answer !== null ? { answer } : {}), answered_on: todayIn(config, r.now),
    });
    await scope.rebuild();
    return done(false);
  });
}
