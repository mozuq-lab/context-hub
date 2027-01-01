import { WorkError, workCauses } from '../work/model.js';
import { z } from 'zod';
import { inputIdSchema } from '../capture.js';
import { CorrectionRefusedError, CorrectionTargetError, correctionRefusalCauses } from '../corrections.js';
import { projectIdSchema, ProjectChangeError, ProjectMergedError } from '../projects.js';
import { ItemTargetError, ItemUnchangedError, itemTargetMessage } from '../item-resolutions.js';
import { SomedayError, somedayMessage, somedayRefusalCauses } from '../item-somedays.js';
import { OccurrenceError, occurrenceMessage, scheduleDateSchema } from '../item-schedules.js';
import { ProjectCreateError } from '../project-creations.js';
import { ConflictResolveError } from '../conflicts.js';
import { PROJECT_RESUME_MAX_DAYS, ProjectResumeError, projectResumeMessage } from '../project-resumes.js';
import { ProjectMergeError, projectMergeReasonMessage } from '../project-merges.js';
import { IdeaLinkError } from '../idea-links.js';
import { InsightReactionError } from '../insights.js';
import { PersonDefinitionError, personIdSchema, personReasonMessage } from '../people.js';
import { AskError, askReasonMessage } from '../ask.js';
import { ResearchError, researchMessage, researchRefusalCauses } from '../research.js';
import { PreferencesError, preferencesMessage } from '../client-preferences.js';
import { HappenedOnError, happenedOnMessage } from '../happened.js';
import { PolicyReviewError, policyReviewMessage } from '../policy-reviews.js';
import { OrganizeSkipError, organizeSkipMessage, organizeSkipRefusalCauses } from '../organize-skips.js';
import { OrganizeRetryError, organizeRetryMessage, organizeRetryRefusalCauses } from '../organize-retries.js';
import { ItemStepsError, itemStepsMessage, itemStepsRefusalCauses } from '../item-steps.js';
import { ReferenceMarkError, referenceMessage, referenceRefusalCauses } from '../reference-marks.js';
import { AttachmentError, attachmentMessage, attachmentRefusalCauses } from '../attachments.js';
import { ItemProgressError, itemProgressMessage, itemProgressRefusalCauses } from '../item-progress.js';
import { ItemBlocksError, itemBlocksMessage, itemBlocksRefusalCauses } from '../item-blocks.js';
import { ItemReferencesError, itemReferencesMessage, itemReferencesRefusalCauses } from '../item-references.js';
import { DayCloseError, dayCloseMessage, dayCloseRefusalCauses } from '../day-closes.js';
import { ProposalDecisionError, proposalRefusalCauses } from '../project-proposals.js';
import { KnowledgeDecisionError, knowledgeRefusalCauses } from '../knowledge-scope.js';
import { GitDraftError, gitDraftRefusalCauses } from '../git-drafts.js';
import { MilestoneError, milestoneMessage, milestoneRefusalCauses } from '../project-milestones.js';
import { RevisitError, revisitMessage, revisitRefusalCauses } from '../record-revisits.js';
import { ExcerptError, excerptMessage, excerptRefusalCauses } from '../record-excerpts.js';
import { MetricError, metricMessage, metricRefusalCauses } from '../project-metrics.js';
import { ConcernError, concernMessage, concernRefusalCauses } from '../project-concerns.js';
import { GoalError, goalMessage, goalRefusalCauses } from '../goals.js';
import { UnfoldError, unfoldMessage, unfoldRefusalCauses } from '../item-folds.js';
import { AnswerUndoError, answerUndoMessage, answerUndoRefusalCauses } from '../answer-undos.js';
import { CandidateDeclineError, candidateDeclineMessage, candidateDeclineRefusalCauses } from '../candidate-declines.js';
import { ItemOptionsError, itemOptionsMessage, itemOptionsRefusalCauses } from '../item-options.js';
import { QuestionError, questionMessage, questionRefusalCauses } from '../item-questions.js';
import { DecisionMarkError, decisionMarkMessage, decisionMarkRefusalCauses } from '../decisions.js';
import { MemoSplitError, memoSplitMessage, memoSplitRefusalCauses } from '../memo-split-actions.js';
import { PeriodNoteError, periodNoteMessage, periodNoteRefusalCauses } from '../period-review.js';
import { DecisionCheckError, decisionCheckMessage, decisionCheckRefusalCauses } from '../item-decision-checks.js';

// 受付の失敗・拒否の記録（90_system/intake-errors/<パスのハッシュ>.json）。端末が読む形式。
export const intakeReasonSchema=z.discriminatedUnion('code',[
 z.object({code:z.literal('work-change'),cause:z.enum(workCauses)}).strict(),
 z.object({code:z.literal('stale-correction-target'),latest_input_id:inputIdSchema}).strict(),
 z.object({code:z.literal('missing-correction-target')}).strict(),
 z.object({code:z.literal('project-exists')}).strict(),
 z.object({code:z.literal('project-overlap'),project_id:projectIdSchema}).strict(),
 z.object({code:z.literal('conflict-target-changed')}).strict(),
 z.object({code:z.literal('conflict-missing')}).strict(),
 z.object({code:z.literal('idea-missing')}).strict(),
 z.object({code:z.literal('idea-changed')}).strict(),
 z.object({code:z.literal('project-merged'),project_id:projectIdSchema}).strict(),
 z.object({code:z.literal('project-merge-changed')}).strict(),
 z.object({code:z.literal('item-missing')}).strict(),
 z.object({code:z.literal('item-closed'),state:z.enum(['resolved','excluded'])}).strict(),
 z.object({code:z.literal('item-open')}).strict(),
 z.object({code:z.literal('item-not-action')}).strict(),
 z.object({code:z.literal('insight-missing')}).strict(),
 z.object({code:z.enum(['person-exists','person-missing','person-changed','person-invalid','person-unchanged'])}).strict(),
 z.object({code:z.literal('person-overlap'),person_id:personIdSchema}).strict(),
 z.object({code:z.literal('occurrence-changed'),due:scheduleDateSchema.nullable()}).strict(),
 z.object({code:z.literal('not-repeating')}).strict(),
 z.object({code:z.literal('occurrence-out-of-range')}).strict(),
 z.object({code:z.literal('ask-disabled')}).strict(),
 z.object({code:z.literal('ask-project-missing')}).strict(),
 z.object({code:z.literal('research-refused'),cause:z.enum(researchRefusalCauses)}).strict(),
 z.object({code:z.literal('preferences-secret'),labels:z.array(z.string().max(40)).max(20)}).strict(),
 z.object({code:z.literal('policy-review-refused'),cause:z.enum(['missing','changed','inactive'])}).strict(),
 z.object({code:z.literal('happened-on-invalid'),cause:z.enum(['future','too-old']),max_days:z.number().int().min(1)}).strict(),
 z.object({code:z.literal('someday-refused'),cause:z.enum(somedayRefusalCauses)}).strict(),
 z.object({code:z.literal('steps-refused'),cause:z.enum(itemStepsRefusalCauses)}).strict(),
 z.object({code:z.literal('progress-refused'),cause:z.enum(itemProgressRefusalCauses)}).strict(),
 z.object({code:z.literal('blocks-refused'),cause:z.enum(itemBlocksRefusalCauses)}).strict(),
 z.object({code:z.literal('day-close-refused'),cause:z.enum(dayCloseRefusalCauses)}).strict(),
 z.object({code:z.literal('organize-retry-refused'),cause:z.enum(organizeRetryRefusalCauses)}).strict(),
 z.object({code:z.literal('organize-skip-refused'),cause:z.enum(organizeSkipRefusalCauses)}).strict(),
 z.object({code:z.literal('reference-refused'),cause:z.enum(referenceRefusalCauses)}).strict(),
 z.object({code:z.literal('item-references-refused'),cause:z.enum(itemReferencesRefusalCauses)}).strict(),
 z.object({code:z.literal('milestone-refused'),cause:z.enum(milestoneRefusalCauses)}).strict(),
 z.object({code:z.literal('revisit-refused'),cause:z.enum(revisitRefusalCauses)}).strict(),
 z.object({code:z.literal('excerpt-refused'),cause:z.enum(excerptRefusalCauses)}).strict(),
 z.object({code:z.literal('metric-refused'),cause:z.enum(metricRefusalCauses)}).strict(),
 z.object({code:z.literal('concern-refused'),cause:z.enum(concernRefusalCauses)}).strict(),
 z.object({code:z.literal('goal-refused'),cause:z.enum(goalRefusalCauses)}).strict(),
 z.object({code:z.literal('unfold-refused'),cause:z.enum(unfoldRefusalCauses)}).strict(),
 z.object({code:z.literal('candidate-decline-refused'),cause:z.enum(candidateDeclineRefusalCauses)}).strict(),
 z.object({code:z.literal('answer-undo-refused'),cause:z.enum(answerUndoRefusalCauses)}).strict(),
 z.object({code:z.literal('options-refused'),cause:z.enum(itemOptionsRefusalCauses)}).strict(),
 z.object({code:z.literal('decision-check-refused'),cause:z.enum(decisionCheckRefusalCauses)}).strict(),
 z.object({code:z.literal('decision-mark-refused'),cause:z.enum(decisionMarkRefusalCauses)}).strict(),
 z.object({code:z.literal('memo-split-refused'),cause:z.enum(memoSplitRefusalCauses)}).strict(),
 z.object({code:z.literal('period-note-refused'),cause:z.enum(periodNoteRefusalCauses)}).strict(),
 z.object({code:z.literal('question-refused'),cause:z.enum(questionRefusalCauses)}).strict(),
 z.object({code:z.literal('attachment-refused'),cause:z.enum(attachmentRefusalCauses),max_bytes:z.number().int().min(1).optional()}).strict(),
 z.object({code:z.literal('resume-date-refused'),max_days:z.number().int().min(1).default(PROJECT_RESUME_MAX_DAYS)}).strict(),
 // 次の6つは、断った文が操作ごとに違うので、記録のcodeの文をそのまま本人へ示す（intakeErrorMessageの末尾）。
 z.object({code:z.literal('item-unchanged')}).strict(),
 z.object({code:z.literal('correction-refused'),cause:z.enum(correctionRefusalCauses)}).strict(),
 z.object({code:z.literal('project-change-refused'),cause:z.enum(['changed','unchanged'])}).strict(),
 z.object({code:z.literal('proposal-refused'),cause:z.enum(proposalRefusalCauses)}).strict(),
 z.object({code:z.literal('knowledge-refused'),cause:z.enum(knowledgeRefusalCauses)}).strict(),
 z.object({code:z.literal('git-draft-refused'),cause:z.enum(gitDraftRefusalCauses)}).strict(),
 z.object({code:z.literal('project-merge-refused'),cause:z.enum(['missing','same','already-merged','target-merged','has-sources','not-merged','target-mismatch']),project_id:projectIdSchema.optional()}).strict(),
]);
export const intakeErrorSchema=z.object({schema_version:z.literal(1),path:z.string(),file_hash:z.string(),status:z.enum(['error','conflict']),code:z.string(),updated_at:z.string().datetime({offset:true}),reason:intakeReasonSchema.optional()}).strict();
/**
 * 理由付きの拒否。同じ内容で送り直しても結果は同じで、本人がアプリの依頼の結果で確かめれば済む答え（壊れた状態ではない）。
 * 記録は依頼の結果として残すが、HOMEの「失敗と競合」とdoctorでは異常に数えず、拒否から{@link REFUSAL_NOTICE_DAYS}日だけ示す。
 */
export const REFUSAL_NOTICE_DAYS=7;
export function isIntakeRefusal(record:z.infer<typeof intakeErrorSchema>):boolean{return record.status==='error'&&record.reason!==undefined;}
export function refusalNoticeVisible(record:z.infer<typeof intakeErrorSchema>,now:number):boolean{return now-Date.parse(record.updated_at)<REFUSAL_NOTICE_DAYS*86_400_000;}
export function intakeErrorMessage(record:z.infer<typeof intakeErrorSchema>):string{
 if(record.reason?.code==='work-change')return ({
   missing:'本人の項目または指定先が見つかりません。', conflict:'操作の対象が変わりました。最新の版を確認してください。',
   state:'現在の状態ではこの操作はできません。', changed:'採用後に操作があるため取り消せません。',
   capacity:'今日の共有容量を超えます。今日に加えず登録するか選び直してください。',
   source:'根拠が変わりました。原文と提案を確認してください。', invalid:'本人の操作の形式が不正です。',
 })[record.reason.cause];
 if(record.reason?.code==='stale-correction-target')return `訂正対象が古くなっています。同期して最新ID ${record.reason.latest_input_id} を対象に新しい訂正を送ってください。`;
 if(record.reason?.code==='missing-correction-target')return '訂正対象がありません。同期して対象IDを確認し、新しい訂正を送ってください。';
 if(record.reason?.code==='project-exists')return '同じIDのプロジェクトが既にあります。作成し直す場合は新しい依頼を送ってください。';
 if(record.reason?.code==='project-overlap')return `名前か別名が既存のプロジェクト（${record.reason.project_id}）と重なるため作成しませんでした。名前を変えて新しい依頼を送るか、既存のプロジェクトを使ってください。`;
 if(record.reason?.code==='conflict-target-changed')return '確認した後にNOW（または生成物）が変更されています。同期してから差分を確認し直し、新しい依頼を送ってください。';
 if(record.reason?.code==='conflict-missing')return '片付ける競合がありません。既に生成版へ戻っている可能性があります。';
 if(record.reason?.code==='idea-missing')return 'アイデアが見つからないか、分類が取り消されています。同期して似ているアイデアの一覧を確認し直してください。';
 if(record.reason?.code==='idea-changed')return '確認した後にアイデアが作り直されています。同期して最新の内容を確認し、新しい依頼を送ってください。';
 if(record.reason?.code==='project-merged')return `このプロジェクトは${record.reason.project_id}に統合されています。同期してから、統合先で操作し直してください。`;
 if(record.reason?.code==='policy-review-refused')return policyReviewMessage(record.reason);
 if(record.reason?.code==='happened-on-invalid')return happenedOnMessage(record.reason);
 if(record.reason?.code==='insight-missing')return '今週の気づきが見つかりません。同期してから、今週の気づきを確かめ直してください。';
 if(record.reason?.code.startsWith('person-'))return personReasonMessage(record.reason as Parameters<typeof personReasonMessage>[0]);
 if(record.reason?.code==='preferences-secret')return preferencesMessage(record.reason);
 if(record.reason?.code==='occurrence-changed'||record.reason?.code==='not-repeating'||record.reason?.code==='occurrence-out-of-range')return occurrenceMessage(record.reason);
 if(record.reason?.code==='ask-disabled'||record.reason?.code==='ask-project-missing')return askReasonMessage(record.reason);
 if(record.reason?.code==='item-missing'||record.reason?.code==='item-closed'||record.reason?.code==='item-open'||record.reason?.code==='item-not-action')return itemTargetMessage(record.reason);
 if(record.reason?.code==='project-merge-changed'||record.reason?.code==='project-merge-refused')return projectMergeReasonMessage(record.reason);
 if(record.reason?.code==='someday-refused')return somedayMessage(record.reason);
 if(record.reason?.code==='organize-retry-refused')return organizeRetryMessage(record.reason);
 if(record.reason?.code==='organize-skip-refused')return organizeSkipMessage(record.reason);
 if(record.reason?.code==='steps-refused')return itemStepsMessage(record.reason);
 if(record.reason?.code==='progress-refused')return itemProgressMessage(record.reason);
 if(record.reason?.code==='blocks-refused')return itemBlocksMessage(record.reason);
 if(record.reason?.code==='day-close-refused')return dayCloseMessage(record.reason);
 if(record.reason?.code==='reference-refused')return referenceMessage(record.reason);
 if(record.reason?.code==='attachment-refused')return attachmentMessage(record.reason);
 if(record.reason?.code==='item-references-refused')return itemReferencesMessage(record.reason);
 if(record.reason?.code==='milestone-refused')return milestoneMessage(record.reason);
 if(record.reason?.code==='revisit-refused')return revisitMessage(record.reason);
 if(record.reason?.code==='excerpt-refused')return excerptMessage(record.reason);
 if(record.reason?.code==='metric-refused')return metricMessage(record.reason);
 if(record.reason?.code==='concern-refused')return concernMessage(record.reason);
 if(record.reason?.code==='goal-refused')return goalMessage(record.reason);
 if(record.reason?.code==='unfold-refused')return unfoldMessage(record.reason);
 if(record.reason?.code==='research-refused')return researchMessage(record.reason);
 if(record.reason?.code==='candidate-decline-refused')return candidateDeclineMessage(record.reason);
 if(record.reason?.code==='answer-undo-refused')return answerUndoMessage(record.reason);
 if(record.reason?.code==='options-refused')return itemOptionsMessage(record.reason);
 if(record.reason?.code==='decision-check-refused')return decisionCheckMessage(record.reason);
 if(record.reason?.code==='decision-mark-refused')return decisionMarkMessage(record.reason);
 if(record.reason?.code==='memo-split-refused')return memoSplitMessage(record.reason);
 if(record.reason?.code==='period-note-refused')return periodNoteMessage(record.reason);
 if(record.reason?.code==='question-refused')return questionMessage(record.reason);
 if(record.reason?.code==='resume-date-refused')return projectResumeMessage(record.reason);
 return record.code;
}

export type IntakeReason=z.infer<typeof intakeReasonSchema>;
/**
 * 理由付きで断る例外（同じ内容で送り直しても結果が同じ、本人の答えで済むもの）。受付は理由を記録に残し、停止回復を片付ける。
 * 処理が新しい理由で断るときは、ここに例外を足し、{@link intakeReasonSchema}と{@link intakeErrorMessage}にも理由を足す。
 */
const refusalErrors=[WorkError,CorrectionTargetError,ProjectCreateError,ConflictResolveError,IdeaLinkError,InsightReactionError,HappenedOnError,PolicyReviewError,ProjectMergeError,ProjectMergedError,ItemTargetError,OccurrenceError,PreferencesError,AskError,PersonDefinitionError,SomedayError,ProjectResumeError,OrganizeRetryError,ItemStepsError,ReferenceMarkError,AttachmentError,ItemReferencesError,ItemBlocksError,DayCloseError,ItemProgressError,ItemUnchangedError,ProjectChangeError,ProposalDecisionError,KnowledgeDecisionError,GitDraftError,CorrectionRefusedError,MilestoneError,RevisitError,ExcerptError,MetricError,ConcernError,ResearchError,ItemOptionsError,GoalError,UnfoldError,DecisionCheckError,QuestionError,DecisionMarkError,PeriodNoteError,MemoSplitError,CandidateDeclineError,AnswerUndoError,OrganizeSkipError] as const;
/** 例外が理由付きの拒否なら、その理由。 */
export function refusalReason(error:unknown):IntakeReason|undefined{return refusalErrors.some(E=>error instanceof E)?(error as InstanceType<(typeof refusalErrors)[number]>).reason:undefined;}
/**
 * 失敗の記録のcode。NOWの項目の状態による拒否などは、codeにも本人向けの文を入れる（理由を知らない版のアプリはcodeをそのまま示すため）。
 * 文を持たない失敗は、doctorでの確かめを促す共通の文にする。
 */
export function failureCode(error:unknown,conflict:boolean):string{
 return conflict?'同じ受付IDの内容またはイベントが一致しません':error instanceof ItemTargetError?itemTargetMessage(error.reason):error instanceof PersonDefinitionError?personReasonMessage(error.reason):error instanceof OccurrenceError?occurrenceMessage(error.reason):error instanceof PreferencesError?preferencesMessage(error.reason):error instanceof AskError?askReasonMessage(error.reason):error instanceof HappenedOnError||error instanceof PolicyReviewError||error instanceof SomedayError||error instanceof OrganizeRetryError||error instanceof OrganizeSkipError||error instanceof ItemStepsError||error instanceof ReferenceMarkError||error instanceof AttachmentError||error instanceof ItemReferencesError||error instanceof ItemBlocksError||error instanceof DayCloseError||error instanceof ItemProgressError||error instanceof ItemUnchangedError||error instanceof ProjectChangeError||error instanceof ProposalDecisionError||error instanceof KnowledgeDecisionError||error instanceof GitDraftError||error instanceof CorrectionRefusedError||error instanceof MilestoneError||error instanceof RevisitError||error instanceof ExcerptError||error instanceof MetricError||error instanceof ConcernError||error instanceof ResearchError||error instanceof ItemOptionsError||error instanceof DecisionCheckError||error instanceof QuestionError||error instanceof DecisionMarkError||error instanceof PeriodNoteError||error instanceof MemoSplitError||error instanceof CandidateDeclineError||error instanceof AnswerUndoError||error instanceof GoalError?error.message:'受付操作が未完了です。対象・確認情報・停止回復をdoctorで確認してください';
}
