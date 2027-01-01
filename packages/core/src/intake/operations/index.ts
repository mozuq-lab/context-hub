import { workChange } from './work.js';
import { z } from 'zod';
import type { IntakeOperation } from '../operation.js';
import { capture, correct, memoSplit, organizeRetry, organizeSkip, recordExcerpt, recordRevisit, referenceMark } from './memos.js';
import { knowledgeApprove, knowledgeReject, knowledgeRetire, policyKeep, projectApprove, projectReject } from './decisions.js';
import { itemWaitReply, itemAgenda, itemBlocks, itemContexts, itemEffort, itemHintDismiss, itemMilestone, itemOccurrence, itemProgress, itemReferences, itemResolution, itemSchedule, itemSomeday, itemSteps, itemRoundKeep, itemWait, itemPromise, itemDelegation, itemOptions, itemUnfold, itemDecisionCheck, itemQuestion, itemAnswer, itemDecisionMark, candidateDecline } from './items.js';
import { goals, keywordHintDismiss, metricValue, projectArea, projectCreate, projectDefinition, projectMerge, projectConcerns, projectCurrent, projectMetrics, projectMilestones, projectStatus, projectUnmerge } from './projects.js';
import { dayClose, ideaLink, insightReaction, periodNote, somedayReview, weeklyReview } from './reviews.js';
import { ask, clientPreferences, conflictResolve, gitDraftDismiss, personDefinition, research, answerUndo, researchCancel } from './others.js';

/**
 * 受付の登録表。受付が扱う依頼の種類は、ここに並べた定義だけ。
 * この順が、端末向けの機能一覧（intake-features.jsonの`operations`）の順になる。端末が読む形式のため、
 * 並びを変えず、新しい種類は末尾に足す。
 */
export const intakeOperations = [
  capture, correct, projectApprove, projectReject, knowledgeApprove, knowledgeReject, knowledgeRetire, projectStatus, projectDefinition,
  itemResolution, itemHintDismiss, itemSchedule, itemOccurrence, itemEffort, itemContexts, itemWait, itemSomeday, somedayReview, weeklyReview,
  gitDraftDismiss, projectCreate, conflictResolve, ideaLink, projectMerge, projectUnmerge, insightReaction, ask, clientPreferences, policyKeep,
  personDefinition, organizeRetry, projectArea, itemSteps, referenceMark, itemBlocks, dayClose, itemProgress, itemAgenda,
  itemRoundKeep, itemReferences, projectMilestones, itemMilestone, recordRevisit, itemPromise, itemDelegation,
  recordExcerpt, projectMetrics, metricValue, projectConcerns, research, itemOptions, goals, keywordHintDismiss, itemUnfold, itemWaitReply, itemDecisionCheck, itemQuestion, itemAnswer, itemDecisionMark, periodNote, memoSplit, projectCurrent, candidateDecline, answerUndo, researchCancel, organizeSkip, workChange,
] as const;
export type RegisteredIntakeOperation = (typeof intakeOperations)[number];
export type IntakeOperationName = RegisteredIntakeOperation['operation'];
/** 依頼（frontmatterと本文）。種類ごとの形の和。 */
export type IntakeRequest = z.output<RegisteredIntakeOperation['request']>;
type ResultOf<D> = D extends IntakeOperation<infer Name, infer _Request, infer Result> ? { operation: Name; result: z.output<Result> } : never;
/** 受領記録のうち、依頼の種類ごとに決まる部分（操作名と結果）。 */
export type IntakeOperationResult = ResultOf<RegisteredIntakeOperation>;

/** 操作名の一覧（登録表の順）。 */
export const intakeOperationNames: readonly IntakeOperationName[] = intakeOperations.map(d => d.operation);
const byName: ReadonlyMap<string, IntakeOperation> = new Map(intakeOperations.map(d => [d.operation, d as unknown as IntakeOperation]));
/** 操作名から定義を引く。登録表にない操作名ならundefined。 */
export function findIntakeOperation(name: string): IntakeOperation | undefined { return byName.get(name); }
/** すべての種類の依頼の形式。frontmatterの`operation`で、その種類の形式に当てはめる。 */
export const intakeRequestSchema = z.union(intakeOperations.map(d => d.request) as unknown as [z.ZodType<IntakeRequest>, z.ZodType<IntakeRequest>]) as unknown as z.ZodType<IntakeRequest>;
