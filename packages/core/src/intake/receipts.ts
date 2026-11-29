import { z } from 'zod';
import { digest, requestIdSchema } from './fields.js';
import { intakeOperations, type IntakeOperationResult } from './operations/index.js';

/** 受領記録（90_system/intake/<受付ID>.json）。端末が読む形式。`result`の形は依頼の種類ごとに登録表の定義で決まる。 */
export type IntakeReceipt = { schema_version: 1; request_id: string; request_hash: string; path: string; status: 'accepted'; received_at: string } & IntakeOperationResult;
const receiptFields = { schema_version: z.literal(1), request_id: requestIdSchema, request_hash: digest, path: z.string() };
const acceptedFields = { status: z.literal('accepted'), received_at: z.string().datetime({ offset: true }) };
export const intakeReceiptSchema = z.discriminatedUnion('operation', intakeOperations.map(d => z.object({ ...receiptFields, operation: z.literal(d.operation), ...acceptedFields, result: d.result }).strict()) as unknown as [z.ZodObject, z.ZodObject]) as unknown as z.ZodType<IntakeReceipt>;
