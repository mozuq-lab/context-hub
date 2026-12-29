import { z } from 'zod';

/**
 * 未解決を解決にするときに残す「決めたこと」の欄。item-resolutions.ts（解決の記録）とitem-options.ts（選択肢から決めた記録）の両方が使うため、
 * どちらも読み込まないこのファイルに置く（item-options.tsはitem-resolutions.tsを読み込む）。
 */
export const ITEM_OPTIONS_MAX = 4;
export const OPTION_LABEL_CHARS = 40;
export const DECISION_REASON_CHARS = 200;
/** 選択肢を使わずに本人が書く、決めたこと（1行）の文字数の上限。 */
export const DECIDED_CHARS = 100;

/** 1行の短い文。制御文字と行区切りを含めず、前後に空白を付けない。 */
export const oneLine = (name: string, max: number) => z.string().min(1, `${name}が空です`).max(max, `${name}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\u2028\u2029]+$/u, `${name}は1行で書いてください`).refine(v => v.trim() === v, `${name}の前後に空白は付けられません`);
/** 決めた理由のひとこと。 */
export const decisionReasonSchema = oneLine('理由', DECISION_REASON_CHARS);
/** 本人が書いた、決めたこと。 */
export const decidedTextSchema = oneLine('決めたこと', DECIDED_CHARS);
/**
 * 解決の記録に残す、本人が書いた決めたこと。textは決めたこと、reasonは理由（任意）、
 * passedはそのとき並んでいた選択肢の名前（見送った案。選択肢を並べていなければない）。
 */
export const decidedSchema = z.object({ text: decidedTextSchema, reason: decisionReasonSchema.optional(), passed: z.array(z.string().min(1).max(OPTION_LABEL_CHARS)).min(1).max(ITEM_OPTIONS_MAX).optional() }).strict();
export type Decided = z.infer<typeof decidedSchema>;
