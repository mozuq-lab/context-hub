import { z } from 'zod';

/**
 * 作業要約に添える「進めた次の一手」（worked_items）。Claude Code・Codexなど作業したAIが、保存のときにどの項目に取り組んだかを
 * 項目キーで名指しする。進めた（progressed）は項目の経緯と取りかかり中の「最後に動いた日」に、終えたと思う（maybe-done）は
 * 「片付いたかも」の候補にも使う。完了・解決の確定ではない（確定は今までどおり本人の報告だけ）。
 * 名指しできるのは、作業要約のプロジェクト（project）の項目だけ。
 */
export const WORKED_ITEMS_MAX = 5;
/** 根拠の引用の上限（「片付いたかも」の引用と同じ）。 */
export const WORKED_QUOTE_CHARS = 200;
export const workedStates = ['progressed', 'maybe-done'] as const;
export type WorkedState = typeof workedStates[number];
export const workedStateLabels: Record<WorkedState, string> = { progressed: '進めた', 'maybe-done': '終えたかも' };
export const workedItemSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(workedStates),
  // 根拠となる作業要約の本文の一部（そのまま含まれていること）。終えたかも（maybe-done）には必須。
  quote: z.string().trim().min(1).max(WORKED_QUOTE_CHARS).optional(),
}).strict();
export type WorkedItem = z.infer<typeof workedItemSchema>;
export const workedItemsSchema = z.array(workedItemSchema).min(1).max(WORKED_ITEMS_MAX);

/** 作業要約の本文と照らした名指しの不正（なければundefined）。受付（captureLocked）と原文の読み取り（parseInput）で同じ規則を使う。 */
export function workedItemsProblem(input: { kind: string; project?: string | undefined; text: string; worked_items?: WorkedItem[] | undefined }): string | undefined {
  const items = input.worked_items;
  if (items === undefined) return undefined;
  if (input.kind !== 'work-summary') return '進めた項目を添えられるのは作業要約だけです';
  if (input.project === undefined) return '進めた項目を添えるときは、作業要約のプロジェクトを指定してください';
  if (new Set(items.map(i => i.key)).size !== items.length) return '同じ項目を重ねて添えられません';
  for (const i of items) {
    if (i.state === 'maybe-done' && i.quote === undefined) return '終えたかもの項目には、根拠となる本文の引用が必要です';
    if (i.quote !== undefined && !input.text.includes(i.quote)) return '引用が作業要約の本文に含まれていません';
  }
  return undefined;
}
