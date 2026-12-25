import { z } from 'zod';

export const splitInputId = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const position = z.number().int().nonnegative();
/** 分けたメモが持つ、元のメモ（訂正を除いた元の入力）・分けたときの本文の入力（訂正があれば最新の訂正）と、本文の中の範囲（UTF-16の単位。終わりは含まない）。 */
export const splitFromSchema = z.object({ input_id: splitInputId, text_input_id: splitInputId, start: position, end: position }).strict().refine(v => v.end > v.start, '分けた範囲が不正です');
export type SplitFrom = z.infer<typeof splitFromSchema>;
