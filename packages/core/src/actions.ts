import { z } from 'zod';
import type { Input } from './types.js';

/**
 * 本人が直接「次の一手」に載せる行動（入力の種類 action）。
 * 本人の言葉のまま原文として保存し、モデルの整理には回さない。指定したプロジェクトのNOWに「本人が追加」として載せ、
 * 本人が完了・誤りとして外すと報告するまで、新しい作業要約が届いても残す。完了報告・期日は既存のNOW項目の操作をそのまま使う。
 * metaのaction_sectionがopenのものは、次の一手ではなく「未解決」に「本人が追加した問い」として載せる（決めたいこと）。
 */
export const ACTION_TEXT_CHARS = 200;
export const ACTION_LABEL = '本人が追加: ';
/** 本人が「未解決」に直接足した問い（決めたいこと）の行の区分。「未解決: 」を添えない一覧でも、問いだと分かる名前にする。 */
export const QUESTION_LABEL = '本人が追加した問い: ';
/**
 * 行動1件の文面。1行・200文字以内（UTF-16の単位で数える）で、制御文字・行区切り・段落区切り・文字の向きを変える制御と前後の空白を含めない
 * （NOWの1行と項目一覧に本人の言葉のまま載せるため。向きの制御は、見た目と中身を食い違わせるため）。
 */
export const actionTextSchema = z.string().min(1, '行動の文面が空です').max(ACTION_TEXT_CHARS, `行動の文面は${ACTION_TEXT_CHARS}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]+$/u, '行動の文面は1行で書いてください（制御文字は使えません）').refine(v => v.trim() === v, '行動の文面の前後に空白は付けられません');

/**
 * AIが読み取った行（NOWの提案・作業要約の次の一手など）を行動にしたときの、元の行への参照。入力のmetaに文字列で残す。
 * - action_from_input: 元の行の根拠の入力ID
 * - action_from_text: 元の行の本文（ラベルを除く。本人が直す前の文面）
 * - action_from_key: 元の行がNOW項目（キー付き）だったときの項目キー
 */
export const actionFromKeys = ['action_from_input', 'action_from_text', 'action_from_key'] as const;
/**
 * 本人が足した行を載せる欄。省くと「次の一手」（行動）、openは「未解決」（問い。決めたいこと）。入力のmetaに文字列で残す。
 * 問いはプロジェクトの未解決にだけ載せる（プロジェクト未定の一覧は次の一手だけを扱う）。
 */
export const ACTION_SECTION_KEY = 'action_section';
export const actionSections = ['next', 'open'] as const;
export type ActionSection = typeof actionSections[number];
export interface ActionSource { input_id: string; text: string; key?: string }
// capture.tsから読むため、ほかのモジュールに依存しない（循環を避ける）。
const fromSchema = z.object({ action_from_input: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/), action_from_text: z.string().min(1).max(2000), action_from_key: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();

/** 載せる欄を除いた、元の行への参照のmeta。 */
function fromMeta(meta: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(meta ?? {}).filter(([key]) => key !== ACTION_SECTION_KEY));
}
/** 行動のmetaを検証する。元の行への参照は、入力IDと本文の組でだけ付けられる（キーは任意）。ほかに付けられるのは、載せる欄（action_section）だけ。 */
export function assertActionMeta(meta: Record<string, string> | undefined): void {
  if (meta === undefined) return;
  if (ACTION_SECTION_KEY in meta && meta[ACTION_SECTION_KEY] !== 'open') throw new Error('行動を載せる欄（action_section）に指定できるのはopenだけです（次の一手では省きます）');
  const from = fromMeta(meta);
  if (ACTION_SECTION_KEY in meta && !Object.keys(from).length) return;
  if (!fromSchema.safeParse(from).success) throw new Error('行動の元の行の参照が不正です（action_from_input・action_from_text・任意のaction_from_keyだけを指定します）');
}
/** 本人が足した行を載せる欄。 */
export function actionSection(input: Pick<Input, 'meta'>): ActionSection {
  return input.meta?.[ACTION_SECTION_KEY] === 'open' ? 'open' : 'next';
}
/** 本人が足した行の区分（NOWの行頭）。 */
export const actionLabel = (section: ActionSection): string => section === 'open' ? QUESTION_LABEL : ACTION_LABEL;
/** 本人が足した行の呼び方（出典・経緯・ふりかえり）。 */
export const actionName = (input: Pick<Input, 'meta'>): string => actionSection(input) === 'open' ? '本人が追加した問い' : '本人が追加した行動';
/** 行動の入力から、元の行への参照を読む。参照がない・形式が合わないときはundefined。 */
export function actionSource(input: Pick<Input, 'kind' | 'meta'>): ActionSource | undefined {
  if (input.kind !== 'action') return undefined;
  const parsed = fromSchema.safeParse(fromMeta(input.meta));
  if (!parsed.success) return undefined;
  return { input_id: parsed.data.action_from_input, text: parsed.data.action_from_text, ...(parsed.data.action_from_key ? { key: parsed.data.action_from_key } : {}) };
}
/**
 * もう済んでいる提案を1回で完了にする依頼（done）の、組み合わせの誤り。
 * 項目キーのある行は「完了・解決にする」（item-resolution）で片付けられるので、キーのない提案の行だけを受け付ける。
 */
export function actionDoneProblem(request: { meta?: Record<string, string> | undefined; effort?: unknown; contexts?: unknown; due?: unknown; repeat?: unknown; firmness?: unknown }): string | undefined {
  const from = actionSource({ kind: 'action', meta: request.meta });
  if (!from || from.key !== undefined || actionSection(request) === 'open') return '済んだことにできるのは、AIが挙げた「提案」の行だけです（元の行をaction_from_inputとaction_from_textで指します。項目キーのある行は完了にしてください）';
  return [request.effort, request.contexts, request.due, request.repeat, request.firmness].some(v => v !== undefined) ? '済んだことにするときは、手間の目安・札・期日・繰り返しを付けられません' : undefined;
}
/** 元の行と同じ行か（根拠の入力IDと本文の組）。 */
export const sourceRef = (inputId: string, text: string) => `${inputId}\n${text}`;
/**
 * 別の置き場（プロジェクト・プロジェクト未定）へ移した行動の入力ID。
 * 行動を移すときは、移す先に同じ文面の行動を新しく追加し、元の行動を元の行（action_from_*）として指す（「やることに確定」と同じ形）。
 * 元の行動は移した先の行動が引き継ぐので、元の置き場の一覧から外す（完了・却下とは数えない）。行動は入力1件が1項目なので、入力IDで判定する
 * （元の行動の文面を後から直しても、元の置き場へ戻らない）。AIの行を行動にした参照（メモ・作業要約の入力ID）も含むが、行動の入力IDとは重ならない。
 */
export function movedActionIds(roots: Pick<Input, 'kind' | 'meta'>[]): Set<string> {
  const ids = new Set<string>();
  for (const root of roots) { const from = actionSource(root); if (from) ids.add(from.input_id); }
  return ids;
}
