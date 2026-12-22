import { z } from 'zod';
import { projectIdSchema } from './projects.js';

/**
 * 項目についてのメモ（about_item）。次の一手・未解決を1つ選んで書いたメモに、本人が選んだ項目を残す。
 * 項目キーは置き場・欄・根拠の入力・本文から作るハッシュなので、統合や行動への引き取りの後も同じ項目をたどれるよう、元の値を一緒に残す。
 * 付けられるのはメモだけで、前のメモの続き（continues）とは一緒に使えない。項目の状態（完了・解決、期日、印）は何も変えない。
 * capture.tsから読むため、項目の一覧や記録を読むモジュールには依存しない（循環を避ける。項目への対応付けはitem-notes.ts）。
 */
export const aboutItemSchema = z.object({
  // 項目の置き場（プロジェクトID。プロジェクト未定の行は_unassigned）。
  project_id: z.union([projectIdSchema, z.literal('_unassigned')]),
  item_key: z.string().regex(/^[a-f0-9]{64}$/),
  section: z.enum(['next', 'open']),
  // 項目の根拠の入力（作業要約・メモ・本人が追加した行動）。
  input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/),
  text: z.string().min(1).max(4000),
}).strict();
export type AboutItem = z.infer<typeof aboutItemSchema>;

/** 項目についてのメモとして保存できない組み合わせ（なければundefined）。依頼（captureLocked）と原文の読み取り（parseInput）で同じ規則を使う。 */
export function aboutItemProblem(input: { kind: string; about: unknown; continues: unknown }): string | undefined {
  if (input.about === undefined) return undefined;
  if (input.kind !== 'memo') return '項目について書けるのはメモだけです';
  if (input.continues !== undefined) return '項目についてのメモは、前のメモの続きとしては書けません';
  return undefined;
}
