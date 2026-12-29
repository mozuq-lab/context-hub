import { z } from 'zod';

/**
 * 断った候補（candidate-declines.ts）の、項目一覧（now-items）に載せる形。
 * item-resolutions.tsが一覧の形を決めるときに読むため、ほかのファイルに依存しないここに分ける。
 */
export const candidateDeclineIdSchema = z.string().regex(/^CDC-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 候補の欄。proposalはプロジェクトの「提案」、openは未解決、nextはプロジェクト未定のメモの行。 */
export const candidateSections = ['proposal', 'open', 'next'] as const;
export type CandidateSection = typeof candidateSections[number];
/** 項目一覧に載せる、断った候補の数（新しい順）。 */
export const DECLINED_LISTED_MAX = 100;
/** 項目一覧の`declined`の1件。keyは戻す依頼で指すキー。goneは、今の整理結果にはもうない候補（戻しても行は現れない）。 */
export const declinedEntrySchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/), section: z.enum(candidateSections), text: z.string().max(4000), input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/),
  id: candidateDeclineIdSchema, at: z.string().datetime({ offset: true }), gone: z.literal(true).optional(),
}).strict();
export type DeclinedEntry = z.infer<typeof declinedEntrySchema>;
