import { z } from 'zod';
import { PROJECT_OUTCOME_CHARS, normalizeOutcome, outcomeLimitMessage } from '../projects.js';

/** 依頼と受領記録に共通する欄。依頼の種類ごとの定義（operations/）から使う。 */
export const requestIdSchema = z.string().regex(/^REQ-[A-Za-z0-9]{32}$/);
export const intakeTimestamp = z.string().refine(s => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(s) && Number.isFinite(Date.parse(s)), 'タイムゾーン付き日時が必要です');
/** SHA-256（小文字の16進64文字）。 */
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
/** すべての依頼に付く欄。 */
export const requestBase = { schema_version: z.literal(1), request_id: requestIdSchema, source: z.string().min(1).max(200), occurred_at: intakeTimestamp };
/** 本人の確認が要る依頼（承認操作）に付く欄。本文は空に限る（{@link IntakeOperation.checkText}を持たない定義）。 */
export const confirmedFields = { confirmed: z.literal(true), text: z.string() };
// 望む結果。上限と使えない文字は正規化した後の文で確かめる（本体が同じ規則で正規化して書く）。
export const outcomeField = z.string().max(PROJECT_OUTCOME_CHARS * 4).refine(s => { try { normalizeOutcome(s); return true; } catch { return false; } }, outcomeLimitMessage);
/** メモ・訂正の本文。空と文字数の上限を確かめる。 */
export function requireMemoText(text: string, maxInputChars: number): void {
  if (!text.trim() || text.length > maxInputChars) throw new Error('受付本文が空か文字数上限を超えています');
}
