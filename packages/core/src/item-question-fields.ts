import { z } from 'zod';
import { calendarDateSchema } from './happened.js';
import { normalizeShortNote } from './markdown-text.js';

/**
 * AIからの質問（item-questions.ts）の値の形。項目一覧（item-resolutions.tsのnowItemSchema）からも使うため、ほかの項目の記録に依存しない。
 */
export const QUESTION_TEXT_CHARS = 200;
export const QUESTION_CHOICES_MAX = 4;
export const QUESTION_CHOICE_CHARS = 60;
export const QUESTION_ANSWER_CHARS = 500;
/** 答えの行数の上限（候補を選ぶか、短い文章で答える）。 */
export const QUESTION_ANSWER_LINES = 20;
const oneLine = (label: string, max: number) => z.string().min(1, `${label}が空です`).max(max, `${label}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\u2028\u2029]+$/u, `${label}は1行で書いてください`).refine(v => v.trim() === v, `${label}の前後に空白は付けられません`);
/** 質問の文。1行で、制御文字を含めず、前後に空白を付けない。 */
export const questionTextSchema = oneLine('質問', QUESTION_TEXT_CHARS);
/** 答えの候補（任意）。並べた順に示す。 */
export const questionChoicesSchema = z.array(oneLine('答えの候補', QUESTION_CHOICE_CHARS)).min(1, '答えの候補が空です').max(QUESTION_CHOICES_MAX, `答えの候補は${QUESTION_CHOICES_MAX}つまでです`)
  .refine(v => new Set(v.map(c => c.normalize('NFKC'))).size === v.length, '同じ答えの候補が並んでいます');
/** 質問を残したAIのツール名（codex・claude-codeなど）。 */
export const questionBySchema = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,39}$/);
/** 整えた答えの検証（normalizeShortNoteの後）。改行はよいが、ほかの制御文字は断る。 */
export const questionAnswerSchema = z.string().min(1, '答えが空です').max(QUESTION_ANSWER_CHARS, `答えは${QUESTION_ANSWER_CHARS}文字以内にしてください`)
  .refine(v => v.split('\n').length <= QUESTION_ANSWER_LINES, `答えは${QUESTION_ANSWER_LINES}行以内にしてください`)
  .refine(v => v.split('\n').every(line => !/[\p{Cc}\u2028\u2029]/u.test(line)), '答えに使えない文字が含まれています');
/** 答えの本文を整えて確かめる（改行をそろえ、前後の空行と行末の空白を除く）。空なら例外。 */
export function parseQuestionAnswer(text: string): string {
  const parsed = questionAnswerSchema.safeParse(normalizeShortNote(text) ?? '');
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '答えが不正です');
  return parsed.data;
}

export const questionIdSchema = z.string().regex(/^QST-[0-9A-HJKMNP-TV-Z]{26}$/);
export const questionStates = ['open', 'answered', 'dismissed'] as const;
export type QuestionState = typeof questionStates[number];
const questionFields = {
  ask_id: questionIdSchema, state: z.enum(questionStates), text: questionTextSchema, choices: questionChoicesSchema.optional(), by: questionBySchema.optional(),
  asked_on: calendarDateSchema, answer: questionAnswerSchema.optional(), answered_on: calendarDateSchema.optional(),
};
type StateFields = { state: QuestionState; answer?: string | undefined; answered_on?: string | undefined };
/** 答えがあるのは答えた質問だけ、答えた（取り下げた）日があるのは終わった質問だけ。 */
const consistent = (q: StateFields) => (q.answer !== undefined) === (q.state === 'answered') && (q.answered_on !== undefined) === (q.state !== 'open');
/** 質問の今の状態。answered_onは答えた（取り下げた）日。日付は設定の1日の区切りで数えた日。 */
export const itemQuestionSchema = z.object(questionFields).strict().refine(consistent, '質問の状態と答えが合っていません');
export type ItemQuestion = z.infer<typeof itemQuestionSchema>;
/** 項目一覧（now-items）に載せる質問。idは効いている記録、ask_idは質問そのもののID（答えるときに指定する）。 */
export const nowItemQuestionSchema = z.object({ id: questionIdSchema, ...questionFields }).strict().refine(consistent, '質問の状態と答えが合っていません');
export type NowItemQuestion = z.infer<typeof nowItemQuestionSchema>;
