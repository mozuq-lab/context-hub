import { z } from 'zod';
import { ulid } from 'ulid';
import { scheduleDateSchema, scheduleRepeatSchema } from '../item-schedules.js';
import { projectIdSchema } from '../projects.js';

export const inputId = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const itemId = z.string().regex(/^WI-[0-9A-HJKMNP-TV-Z]{26}$/);
export const decisionId = z.string().regex(/^WD-[0-9A-HJKMNP-TV-Z]{26}$/);
export const seriesId = z.string().regex(/^WS-[0-9A-HJKMNP-TV-Z]{26}$/);
export const legacyResolutionId = z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const candidateId = z.string().regex(/^CA-[a-f0-9]{64}$/);
export const revision = z.number().int().min(1);
export const project = projectIdSchema.nullable();
export const line = z.string().trim().min(1).max(2000).regex(/^[^\p{Cc}\p{Cf}\u2028\u2029]+$/u);
export const sourceRef = z.object({
  input_id: inputId, revision: inputId, start: z.number().int().nonnegative(), end: z.number().int().positive(),
}).strict().refine(s => s.start < s.end);
const kind = z.enum(['task', 'question']);
export const candidateSchema = z.object({
  candidate_id: candidateId, source_ref: sourceRef, kind, quote: z.string().min(1).max(500),
  title: z.string().optional(), project_id: project, legacy_keys: z.array(digest),
}).strict();
export type Candidate = z.infer<typeof candidateSchema>;
export const replySchema = z.object({
  candidate: candidateSchema, revision, state: z.enum(['accepted', 'linked', 'dismissed', 'restored', 'undone']),
  item_id: itemId.optional(), known_candidate_ids: z.array(candidateId).optional(), initial_today: scheduleDateSchema.optional(),
  added_source: z.boolean().optional(), intent: digest.optional(),
}).strict();
export type Reply = z.infer<typeof replySchema>;
export const itemSchema = z.object({
  item_id: itemId, revision, kind, text: z.string().min(1), project_id: project,
  state: z.enum(['open','held','completed','closed','decided','cancelled']),
  sources: z.array(sourceRef), legacy_keys: z.array(digest), marks: z.array(z.string()),
  note: line.optional(), waiting_for: line.optional(), delegated_to: line.optional(), milestone: line.optional(), prerequisites: z.array(itemId).optional(),
  review_on: scheduleDateSchema.optional(), options: z.array(line).optional(),
  due: scheduleDateSchema.optional(), repeat: scheduleRepeatSchema.optional(), completed_dates: z.array(scheduleDateSchema).optional(),
  base_decision_id: decisionId.optional(), series_id: seriesId.optional(),
  candidate_id: candidateId.optional(), legacy: z.literal(true).optional(),
  legacy_marks: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type WorkItem = z.infer<typeof itemSchema>;
export const decisionSchema = z.object({
  decision_id: decisionId, series_id: seriesId, item_id: itemId.optional(), previous_id: decisionId.optional(),
  conclusion: line, reason: line.optional(), alternatives: z.array(line).optional(), review_on: scheduleDateSchema.optional(),
  project_id: project, sources: z.array(sourceRef), state: z.enum(['active','superseded','withdrawn']),
  legacy_resolution_id: legacyResolutionId.optional(),
  legacy_judgment: z.object({ resolution_id: z.string(), question: z.string(), decided_on: scheduleDateSchema }).strict().optional(),
}).strict();
export const seriesSchema = z.object({ series_id: seriesId, revision, head_id: decisionId.nullable() }).strict();
export type WorkDecision = z.infer<typeof decisionSchema>;
export type WorkSeries = z.infer<typeof seriesSchema>;
export const pickSchema = z.object({ item_id: itemId, day: scheduleDateSchema, due: scheduleDateSchema.optional(), keep: z.boolean().optional(), carry: z.boolean().optional() }).strict();
export type WorkPick = z.infer<typeof pickSchema>;
export const resultSchema = z.object({
  item_id: itemId.optional(), decision_id: decisionId.optional(), series_id: seriesId.optional(),
  revision: revision.optional(), series_revision: revision.optional(), candidate_id: candidateId.optional(),
  reply_revision: revision.optional(), deduped: z.boolean(),
}).strict();
export type WorkResult = z.infer<typeof resultSchema>;
export interface WorkState {
  items: WorkItem[];
  replies: Reply[];
  decisions: WorkDecision[];
  series: WorkSeries[];
  picks: WorkPick[];
}
export const emptyState = (): WorkState => ({ items: [], replies: [], decisions: [], series: [], picks: [] });
export const newItemId = () => 'WI-' + ulid();
export const newDecisionId = () => 'WD-' + ulid();
export const newSeriesId = () => 'WS-' + ulid();
export const workCauses = ['missing', 'conflict', 'state', 'changed', 'capacity', 'source', 'invalid'] as const;
export class WorkError extends Error {
  constructor(public override cause: typeof workCauses[number]) { super('本人の項目の操作を受け付けられませんでした。' + cause); }
  get reason() { return { code: 'work-change' as const, cause: this.cause }; }
}
