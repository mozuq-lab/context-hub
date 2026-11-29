import { parseMarkdown } from './storage.js';
import { findIntakeOperation, intakeRequestSchema, type IntakeRequest } from './intake/operations/index.js';

// 依頼の種類ごとの形式は、受付の登録表（intake/operations/）の定義にある。
export { requestIdSchema, intakeTimestamp } from './intake/fields.js';
export type { IntakeRequest } from './intake/operations/index.js';
export function decodeIntake(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error('受付ファイルはUTF-8で保存してください'); }
}
export function parseIntake(path: string, content: string, maxInputChars: number): IntakeRequest {
  if (Buffer.byteLength(content) > maxInputChars * 4 + 8192) throw new Error('受付ファイルの容量が上限を超えています');
  const { meta, text } = parseMarkdown(content);
  const packet = intakeRequestSchema.parse({ ...meta, text });
  if (path !== `Input/${packet.request_id}.md`) throw new Error('受付IDとパスが一致しません');
  const definition = findIntakeOperation(packet.operation)!;
  // 本文の確かめを持たない依頼は、本人の確認だけの承認操作で、本文を空に限る。
  if (definition.checkText) definition.checkText(text, packet, maxInputChars);
  else if (text.trim()) throw new Error('承認操作に本文は指定できません');
  return packet;
}
