import {retireKnowledge} from './knowledge-retirement.js';
import {adoptionTargetSchema} from './knowledge-scope.js';
import { z } from 'zod';
import { readdir,lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Vault,hash,LockTimeoutError } from './storage.js';
import { capture,parseInput,inputIdSchema } from './capture.js';
import { correctInput,CorrectionTargetError } from './corrections.js';
import {approve,reject} from './approvals.js';
import { decideProject } from './project-proposals.js';
import { setProjectStatus,projectStatusSchema } from './project-status.js';
import { setProjectDefinition } from './project-definition.js';
import { setItemResolution,itemActionSchema,itemScopeSchema,UNASSIGNED_SCOPE,ItemTargetError,itemTargetMessage } from './item-resolutions.js';
import { setItemEffort,effortIdSchema,itemEfforts } from './item-efforts.js';
import { setItemContexts,contextIdSchema,CONTEXT_TAGS_MAX,CONTEXT_TAG_CHARS,CONTEXT_VOCABULARY_MAX } from './item-contexts.js';
import { setItemWait,waitIdSchema } from './item-waits.js';
import { setItemSomeday,somedayIdSchema,SomedayError,somedayMessage,somedayRefusalCauses } from './item-somedays.js';
import { setSomedayReview,SOMEDAY_REVIEW_DAYS,somedayReviewIdSchema,somedayReviewActions,somedayTargets } from './someday.js';
import { setWeeklyReview,weeklyReviewIdSchema } from './weekly-review.js';
import { setItemSchedule,scheduleIdSchema,completeOccurrence,occurrenceActionSchema,occurrenceIdSchema,OccurrenceError,occurrenceMessage,scheduleDateSchema } from './item-schedules.js';
import { dismissResolutionHint,hintDismissalIdSchema } from './resolution-hints.js';
import { dismissGitDraft } from './git-drafts.js';
import { createProject,ProjectCreateError,newProjectIdSchema,projectCreationIdSchema } from './project-creations.js';
import { resolveConflict,ConflictResolveError,resolvableTargetSchema,conflictResolutionIdSchema } from './conflicts.js';
import { projectIdSchema,ProjectMergedError,PROJECT_OUTCOME_CHARS,PROJECT_OUTCOME_LINES } from './projects.js';
import { mergeProjects,unmergeProject,ProjectMergeError,projectMergeIdSchema,projectMergeActions,projectMergeReasonMessage } from './project-merges.js';
import { setIdeaLink,IdeaLinkError,ideaLinkIdSchema,ideaLinkActionSchema } from './idea-links.js';
import { parseIntake,decodeIntake,requestIdSchema,type IntakeRequest } from './intake-format.js';
import { setInsightReaction,InsightReactionError } from './insights.js';
import { insightItemKeySchema,insightReactionIdSchema,insightReactionValueSchema,insightRunIdSchema } from './insight-feedback.js';
import { setPerson,PersonDefinitionError,personReasonMessage,personIdSchema,personChangeIdSchema,personActions } from './people.js';
import { requestAnswer,askIdSchema,AskError,askReasonMessage,ASK_QUESTION_CHARS } from './ask.js';
import { setClientPreferences,parsePreferencesPayload,preferenceGroups,PreferencesError,preferencesMessage } from './client-preferences.js';
import { DEFAULT_MAX_BACKDATE_DAYS,HappenedOnError,happenedOnMessage,effectiveHappenedOn } from './happened.js';
import { keepPolicy,PolicyReviewError,policyReviewMessage,policyReviewIdSchema } from './policy-reviews.js';
import { requestOrganizeRetry,OrganizeRetryError,organizeRetryMessage,organizeRetryIdSchema,organizeRetryRefusalCauses } from './organize-retries.js';
import { setProjectArea } from './project-areas.js';
import { ACTION_TEXT_CHARS } from './actions.js';
import { setItemSteps,stepsIdSchema,ItemStepsError,itemStepsMessage,itemStepsRefusalCauses,ITEM_STEPS_MIN,ITEM_STEPS_MAX } from './item-steps.js';
import { areaSchema,AREA_CHARS,AREA_VOCABULARY_MAX } from './areas.js';
import { setReferenceMark,ReferenceMarkError,referenceMarkIdSchema,referenceMarkActions,referenceMessage,referenceRefusalCauses,REFERENCE_TITLE_CHARS } from './reference-marks.js';
import { ATTACHMENTS_DIR,AttachmentError,attachmentMessage,attachmentRefusalCauses,attachmentTransportPath,ATTACHMENT_TRANSPORT_DIR,FILE_NAME_BYTES,maxFileBytes,transportState } from './attachments.js';
import { setItemProgress,progressIdSchema,ItemProgressError,itemProgressMessage,itemProgressRefusalCauses,PROGRESS_NOTE_CHARS,PROGRESS_LIMIT,PROGRESS_STALE_DAYS } from './item-progress.js';
import { setItemBlocks,blocksIdSchema,ItemBlocksError,itemBlocksMessage,itemBlocksRefusalCauses,ITEM_BLOCKS_MAX } from './item-blocks.js';
import { setDayClose,dayCloseIdSchema,dayCloseActions,DayCloseError,dayCloseMessage,dayCloseRefusalCauses,DAY_NOTE_CHARS,DAY_NOTE_LINES,DAY_CLOSE_BACK_DAYS } from './day-closes.js';
import type { HubConfig } from './types.js';
export interface IntakeRunResult { accepted:number; rejected:number; deferred:number; deduped:number; conflicts:string[]; requestIds:string[]; dryRun:boolean }
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const operations=z.enum(['capture','correct','project-approve','project-reject','knowledge-approve','knowledge-reject','knowledge-retire','project-status','project-definition','item-resolution','item-hint-dismiss','item-schedule','item-occurrence','item-effort','item-contexts','item-wait','item-someday','someday-review','weekly-review','git-draft-dismiss','project-create','conflict-resolve','idea-link','project-merge','project-unmerge','insight-reaction','ask','client-preferences','policy-keep','person-definition','organize-retry','project-area','item-steps','reference-mark','item-blocks','day-close','item-progress']);
export const intakeReceiptSchema=z.object({schema_version:z.literal(1),request_id:requestIdSchema,request_hash:digest,path:z.string(),operation:operations,status:z.literal('accepted'),received_at:z.string().datetime({offset:true}),result:z.union([z.object({projectId:itemScopeSchema,itemKey:digest,progressId:progressIdSchema,deduped:z.boolean()}).strict(),z.object({dayCloseId:dayCloseIdSchema,action:z.enum(dayCloseActions),deduped:z.boolean()}).strict(),z.object({projectId:projectIdSchema,itemKey:digest,blocksId:blocksIdSchema,deduped:z.boolean()}).strict(),z.object({inputId:inputIdSchema,retryId:organizeRetryIdSchema,deduped:z.boolean()}).strict(),z.object({inputId:inputIdSchema,action:z.enum(referenceMarkActions),markId:referenceMarkIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,stepsId:stepsIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:projectIdSchema,area:areaSchema.nullable(),areaChangeId:z.string().regex(/^PAREA-[0-9A-HJKMNP-TV-Z]{26}$/),deduped:z.boolean()}).strict(),z.object({personId:personIdSchema,action:z.enum(personActions),changeId:personChangeIdSchema,deduped:z.boolean()}).strict(),z.object({knowledgeId:z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/),reviewId:policyReviewIdSchema,deduped:z.boolean()}).strict(),z.object({askId:askIdSchema,deduped:z.boolean()}).strict(),z.object({applied:z.array(z.enum(preferenceGroups)),deduped:z.boolean()}).strict(),z.object({reactionId:insightReactionIdSchema,runId:insightRunIdSchema,itemKey:insightItemKeySchema,reaction:insightReactionValueSchema,deduped:z.boolean()}).strict(),z.object({fromId:projectIdSchema,intoId:projectIdSchema,action:z.enum(projectMergeActions),mergeId:projectMergeIdSchema,aliases:z.array(z.string()),keywords:z.array(z.string()),deduped:z.boolean()}).strict(),z.object({linkId:ideaLinkIdSchema,action:ideaLinkActionSchema,deduped:z.boolean()}).strict(),z.object({projectId:projectIdSchema,changeId:z.string().regex(/^PDEF-[0-9A-HJKMNP-TV-Z]{26}$/),deduped:z.boolean(),changed:z.array(z.enum(['title','aliases','keywords','outcome']))}).strict(),z.object({projectId:newProjectIdSchema,creationId:projectCreationIdSchema,firstMemoInputId:inputIdSchema.optional(),firstActionInputId:inputIdSchema.optional(),deduped:z.boolean()}).strict(),z.object({target:resolvableTargetSchema,conflictResolutionId:conflictResolutionIdSchema,memoInputId:inputIdSchema.optional(),archived:z.number().int().min(0),deduped:z.boolean()}).strict(),z.object({draftId:z.string().regex(/^GDR-[0-9A-HJKMNP-TV-Z]{26}$/),dismissed:z.literal(true),deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,scheduleId:scheduleIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,effortId:effortIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,contextId:contextIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,waitId:waitIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,somedayId:somedayIdSchema,deduped:z.boolean()}).strict(),z.object({target:z.enum(somedayTargets),targetId:z.string(),action:z.enum(somedayReviewActions),reviewId:somedayReviewIdSchema,deduped:z.boolean()}).strict(),z.object({weeklyReviewId:weeklyReviewIdSchema,on:scheduleDateSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,action:occurrenceActionSchema,occurrenceId:occurrenceIdSchema,nextDue:scheduleDateSchema,deduped:z.boolean()}).strict(),z.object({projectId:projectIdSchema,itemKey:digest,hintInputId:inputIdSchema,dismissalId:hintDismissalIdSchema,deduped:z.boolean()}).strict(),z.object({projectId:itemScopeSchema,itemKey:digest,action:itemActionSchema,resolutionId:z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/),deduped:z.boolean()}).strict(),z.object({projectId:projectIdSchema,status:projectStatusSchema,changeId:z.string().regex(/^PST-[0-9A-HJKMNP-TV-Z]{26}$/),deduped:z.boolean()}).strict(),z.object({knowledgeId:z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/),retirementId:z.string().regex(/^KRET-[0-9A-HJKMNP-TV-Z]{26}$/),deduped:z.boolean()}).strict(),z.object({inputId:inputIdSchema,path:z.string(),receivedAt:z.string(),deduped:z.boolean()}).strict(),z.object({candidateId:z.string().regex(/^PCAN-[0-9A-HJKMNP-TV-Z]{26}$/),projectId:z.string().regex(/^project-[0-9a-hjkmnp-tv-z]{26}$/),decisionId:z.string().regex(/^PAPR-[0-9A-HJKMNP-TV-Z]{26}$/),deduped:z.boolean()}).strict(),z.object({candidateId:z.string().regex(/^CAN-[0-9A-HJKMNP-TV-Z]{26}$/),approvalId:z.string().regex(/^APR-[0-9A-HJKMNP-TV-Z]{26}$/),knowledgeId:z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/).optional(),adoptedTarget:adoptionTargetSchema.optional(),deduped:z.boolean()}).strict()])}).strict().refine(r=>{if(r.operation==='capture'||r.operation==='correct')return 'inputId'in r.result&&'path'in r.result;if(r.operation==='project-approve'||r.operation==='project-reject')return 'decisionId'in r.result;if(r.operation==='knowledge-retire')return 'retirementId'in r.result;if(r.operation==='project-status')return 'status'in r.result;if(r.operation==='project-definition')return 'changed'in r.result;if(r.operation==='item-resolution')return 'resolutionId'in r.result;if(r.operation==='item-hint-dismiss')return 'dismissalId'in r.result;if(r.operation==='item-schedule')return 'scheduleId'in r.result;if(r.operation==='item-occurrence')return 'occurrenceId'in r.result;if(r.operation==='item-effort')return 'effortId'in r.result;if(r.operation==='item-contexts')return 'contextId'in r.result;if(r.operation==='item-wait')return 'waitId'in r.result;if(r.operation==='item-someday')return 'somedayId'in r.result;if(r.operation==='someday-review')return 'reviewId'in r.result;if(r.operation==='weekly-review')return 'weeklyReviewId'in r.result;if(r.operation==='git-draft-dismiss')return 'dismissed'in r.result;if(r.operation==='project-create')return 'creationId'in r.result;if(r.operation==='conflict-resolve')return 'conflictResolutionId'in r.result;if(r.operation==='idea-link')return 'linkId'in r.result;if(r.operation==='insight-reaction')return 'reactionId'in r.result;if(r.operation==='ask')return 'askId'in r.result;if(r.operation==='client-preferences')return 'applied'in r.result;if(r.operation==='policy-keep')return 'reviewId'in r.result;if(r.operation==='person-definition')return 'personId'in r.result;if(r.operation==='organize-retry')return 'retryId'in r.result;if(r.operation==='project-area')return 'areaChangeId'in r.result;if(r.operation==='item-steps')return 'stepsId'in r.result;if(r.operation==='item-blocks')return 'blocksId'in r.result;if(r.operation==='item-progress')return 'progressId'in r.result;if(r.operation==='day-close')return 'dayCloseId'in r.result;if(r.operation==='reference-mark')return 'markId'in r.result;if(r.operation==='project-merge'||r.operation==='project-unmerge')return 'mergeId'in r.result&&r.result.action===(r.operation==='project-merge'?'merge':'unmerge');return 'approvalId'in r.result&&(r.operation==='knowledge-approve'?'knowledgeId'in r.result:!('knowledgeId'in r.result));});
/**
 * 端末が、この本体の受け付ける依頼の種類と、メモの任意の欄を知るための一覧。対応前の本体に送ると拒否される依頼や欄を、
 * 端末が出さずに済むようにする（ファイルがなければ、端末は対応前の本体として扱う）。HOMEの生成のたびに、内容が変わったときだけ書く。
 */
export const INTAKE_FEATURES_PATH='90_system/intake-features.json';
/**
 * 端末が使える依頼の種類と、端末が本体の設定に合わせるための値。max_backdate_daysは出来事の日付をさかのぼれる日数、
 * calendar_titlesは端末からカレンダーへ入れる予定の件名に項目の本文を入れるか（projectなら入れない）。
 * item_record_scopesは、期日・定例の回・手間の目安・場所・道具の札・連絡待ち・「いつかやる」・手順・取りかかり中の依頼（item-schedule・item-occurrence・item-effort・item-contexts・item-wait・item-someday・item-steps・item-progress）で、プロジェクトの代わりに指定できる置き場（_unassignedはプロジェクト未定の本人が追加した行動）。
 * project_outcomeは、プロジェクトの望む結果（outcome）を、定義の変更（project-definition）・作成（project-create）・案の採用（project-approve）で送れることと、その上限（正規化した後の文字数と行数）。
 * action_movesは、本人が追加した行動を別の置き場へ移せる（移す先へ行動を追加し、元の行動をaction_from_*で指すと、記録を写して元の行動を一覧から外す）こと。
 * project_create_fieldsは、プロジェクトの作成（project-create）に添えられる欄（first_actionは最初の次の一手。action_textと、引き取る元の行のaction_from_*）。
 * action_fieldsは、行動の追加（kind: action）に添えて、行動の記録として一緒に付けられる欄（effortは手間の目安、contextsは場所・道具の札、dueは期日、repeatは定例の繰り返し）。
 * item_stepsは、次の一手の手順の依頼（item-steps）の手順の数の下限・上限と、手順1つの文字数の上限。
 * item_blocksは、先に済ませることの依頼（item-blocks）で1項目に付けられる先の項目の数の上限。
 * item_progressは、取りかかり中の依頼（item-progress）のひとことの文字数の上限と、HOMEで「多い」と添える件数・「止まった」とする更新のない日数。
 * day_closeは、1日の締めの依頼（day-close）の明日へのひとことの上限（文字数・行数）と、さかのぼって締められる日数。
 * project_areasは、プロジェクトの領域の依頼（project-area、project-createのarea）の領域の文字数の上限と、アプリの好み（client-preferences）でそろえる領域の語彙（areas）の上限。
 * item_contextsは、場所・道具の札の依頼（item-contexts）の上限（1項目の札の数・札の文字数）と、アプリの好み（client-preferences）でそろえる札の語彙（contexts）の上限。
 * referencesは、資料の依頼（reference-mark、captureのreference・reference_title）の資料の名前の文字数の上限。
 * idea_closeは、アイデアを「いつかやる」に置かずにしまえ（someday-reviewのstart・drop）、しまったアイデアを戻せる（reopen）こと。しまったアイデアは「いつかやる」の一覧（someday.json）のclosed_ideasに載る。
 * attachmentsは、メモに添えるファイル（captureのattachment。ファイルはInput/files/<request_id>に置く）の大きさの上限（バイト）とファイル名の上限（UTF-8のバイト数）。
 * item_schedule_fieldsは期日の依頼に添えられる欄（repeatは定例。weekdaysは、繰り返しに曜日を指定できること。行動の追加に添える繰り返しでも同じ）。item_effortsは手間の目安の依頼（item-effort）で選べる値。askは「記録に聞く」を本人が設定で有効にしているかと、問いの上限の文字数。
 */
export function intakeFeatures(config:Pick<HubConfig,'capture'|'calendar'|'ask'>){return{schema_version:1 as const,operations:[...operations.options],capture_fields:['happened_on','continues','reference','reference_title','attachment'],capture_kinds:['memo','work-summary','action'],action_scopes:[UNASSIGNED_SCOPE],action_moves:true,project_create_fields:['first_action'],project_outcome:{max_chars:PROJECT_OUTCOME_CHARS,max_lines:PROJECT_OUTCOME_LINES},item_scopes:[UNASSIGNED_SCOPE],item_record_scopes:[UNASSIGNED_SCOPE],review_rejects:['stale'],item_schedule_fields:['repeat','weekdays'],item_efforts:[...itemEfforts],action_fields:['effort','contexts','due','repeat'],item_contexts:{max_tags:CONTEXT_TAGS_MAX,max_chars:CONTEXT_TAG_CHARS,vocabulary_max:CONTEXT_VOCABULARY_MAX},project_areas:{max_chars:AREA_CHARS,vocabulary_max:AREA_VOCABULARY_MAX},item_steps:{min:ITEM_STEPS_MIN,max:ITEM_STEPS_MAX,max_chars:ACTION_TEXT_CHARS},item_blocks:{max:ITEM_BLOCKS_MAX},item_progress:{note_max_chars:PROGRESS_NOTE_CHARS,limit:PROGRESS_LIMIT,stale_days:PROGRESS_STALE_DAYS},day_close:{max_chars:DAY_NOTE_CHARS,max_lines:DAY_NOTE_LINES,back_days:DAY_CLOSE_BACK_DAYS},someday_review_days:SOMEDAY_REVIEW_DAYS,idea_close:true,references:{title_max_chars:REFERENCE_TITLE_CHARS},attachments:{max_bytes:maxFileBytes(config),name_max_bytes:FILE_NAME_BYTES},ask:{enabled:config.ask.enabled,max_question_chars:ASK_QUESTION_CHARS},max_backdate_days:config.capture.maxBackdateDays??DEFAULT_MAX_BACKDATE_DAYS,calendar_titles:config.calendar?.titles??'item'};}
export async function writeIntakeFeaturesLocked(config:Pick<HubConfig,'capture'|'calendar'|'ask'>,vault:Vault):Promise<void>{const raw=JSON.stringify(intakeFeatures(config),null,2)+'\n';if(await vault.read(INTAKE_FEATURES_PATH)!==raw)await vault.write(INTAKE_FEATURES_PATH,raw);}
const pendingSchema=z.object({schema_version:z.literal(1),request_id:requestIdSchema,request_hash:digest,path:z.string(),raw:z.string()}).strict();
const intakeReasonSchema=z.discriminatedUnion('code',[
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
 z.object({code:z.literal('insight-missing')}).strict(),
 z.object({code:z.enum(['person-exists','person-missing','person-changed','person-invalid','person-unchanged'])}).strict(),
 z.object({code:z.literal('person-overlap'),person_id:personIdSchema}).strict(),
 z.object({code:z.literal('occurrence-changed'),due:scheduleDateSchema.nullable()}).strict(),
 z.object({code:z.literal('not-repeating')}).strict(),
 z.object({code:z.literal('occurrence-out-of-range')}).strict(),
 z.object({code:z.literal('ask-disabled')}).strict(),
 z.object({code:z.literal('ask-project-missing')}).strict(),
 z.object({code:z.literal('preferences-secret'),labels:z.array(z.string().max(40)).max(20)}).strict(),
 z.object({code:z.literal('policy-review-refused'),cause:z.enum(['missing','changed','inactive'])}).strict(),
 z.object({code:z.literal('happened-on-invalid'),cause:z.enum(['future','too-old']),max_days:z.number().int().min(1)}).strict(),
 z.object({code:z.literal('someday-refused'),cause:z.enum(somedayRefusalCauses)}).strict(),
 z.object({code:z.literal('steps-refused'),cause:z.enum(itemStepsRefusalCauses)}).strict(),
 z.object({code:z.literal('progress-refused'),cause:z.enum(itemProgressRefusalCauses)}).strict(),
 z.object({code:z.literal('blocks-refused'),cause:z.enum(itemBlocksRefusalCauses)}).strict(),
 z.object({code:z.literal('day-close-refused'),cause:z.enum(dayCloseRefusalCauses)}).strict(),
 z.object({code:z.literal('organize-retry-refused'),cause:z.enum(organizeRetryRefusalCauses)}).strict(),
 z.object({code:z.literal('reference-refused'),cause:z.enum(referenceRefusalCauses)}).strict(),
 z.object({code:z.literal('attachment-refused'),cause:z.enum(attachmentRefusalCauses),max_bytes:z.number().int().min(1).optional()}).strict(),
 z.object({code:z.literal('project-merge-refused'),cause:z.enum(['missing','same','already-merged','target-merged','has-sources','not-merged','target-mismatch']),project_id:projectIdSchema.optional()}).strict(),
]);
export const intakeErrorSchema=z.object({schema_version:z.literal(1),path:z.string(),file_hash:z.string(),status:z.enum(['error','conflict']),code:z.string(),updated_at:z.string().datetime({offset:true}),reason:intakeReasonSchema.optional()}).strict();
/**
 * 理由付きの拒否。同じ内容で送り直しても結果は同じで、本人がアプリの依頼の結果で確かめれば済む答え（壊れた状態ではない）。
 * 記録は依頼の結果として残すが、HOMEの「失敗と競合」とdoctorでは異常に数えず、拒否から{@link REFUSAL_NOTICE_DAYS}日だけ示す。
 */
export const REFUSAL_NOTICE_DAYS=7;
export function isIntakeRefusal(record:z.infer<typeof intakeErrorSchema>):boolean{return record.status==='error'&&record.reason!==undefined;}
/**
 * 受け付ける前に端末が取り下げた（本人が消した）依頼の失敗か。Input直下の依頼で、ファイルがもうなく、理由付きの拒否でも停止回復中でもないもの。
 * 停止回復の記録が残っている依頼は、ファイルがなくても記録の写しから受付を続けるので、失敗を示し続ける。
 */
export async function withdrawnIntake(vault:Vault,record:z.infer<typeof intakeErrorSchema>,present:ReadonlySet<string>):Promise<boolean>{
 if(record.status!=='error'||isIntakeRefusal(record)||present.has(record.path))return false;
 const m=/^Input\/([^/]+)\.md$/.exec(record.path);
 return m!==null&&await vault.read(pendingPath(m[1]!))===undefined;
}
export function refusalNoticeVisible(record:z.infer<typeof intakeErrorSchema>,now:number):boolean{return now-Date.parse(record.updated_at)<REFUSAL_NOTICE_DAYS*86_400_000;}
export function intakeErrorMessage(record:z.infer<typeof intakeErrorSchema>):string{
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
 if(record.reason?.code==='item-missing'||record.reason?.code==='item-closed'||record.reason?.code==='item-open')return itemTargetMessage(record.reason);
 if(record.reason?.code==='project-merge-changed'||record.reason?.code==='project-merge-refused')return projectMergeReasonMessage(record.reason);
 if(record.reason?.code==='someday-refused')return somedayMessage(record.reason);
 if(record.reason?.code==='organize-retry-refused')return organizeRetryMessage(record.reason);
 if(record.reason?.code==='steps-refused')return itemStepsMessage(record.reason);
 if(record.reason?.code==='progress-refused')return itemProgressMessage(record.reason);
 if(record.reason?.code==='blocks-refused')return itemBlocksMessage(record.reason);
 if(record.reason?.code==='day-close-refused')return dayCloseMessage(record.reason);
 if(record.reason?.code==='reference-refused')return referenceMessage(record.reason);
 if(record.reason?.code==='attachment-refused')return attachmentMessage(record.reason);
 return record.code;
}
const ackPath=(id:string)=>`90_system/intake/${id}.json`,pendingPath=(id:string)=>`90_system/intake/pending/${id}.json`;
export async function intakePaths(vault:Vault):Promise<string[]>{
 let entries;try{entries=await readdir(await vault.path('Input'),{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
 // Input/filesは、依頼に添えるファイルを端末が置くフォルダー（依頼の受付で読む）。
 return entries.filter(e=>!e.name.startsWith('.')&&!e.name.endsWith('.tmp')&&!(e.isDirectory()&&`Input/${e.name}`===ATTACHMENT_TRANSPORT_DIR)).map(e=>`Input/${e.name}`).sort();
}
export async function readIntakeReceipts(config:HubConfig){const vault=new Vault(config),result:z.infer<typeof intakeReceiptSchema>[]=[];for(const path of await vault.files('90_system/intake'))if(/^90_system\/intake\/REQ-[A-Za-z0-9]{32}\.json$/.test(path)){const receipt=intakeReceiptSchema.parse(JSON.parse((await vault.read(path))!));if(path!==ackPath(receipt.request_id)||receipt.path!==`Input/${receipt.request_id}.md`)throw new Error('受付記録とパスが一致しません');result.push(receipt);}return result;}
export function parseIntakePending(path:string,raw:string,max:number){const snapshot=pendingSchema.parse(JSON.parse(raw));const packet=parseIntake(snapshot.path,snapshot.raw,max);if(path!==pendingPath(packet.request_id)||snapshot.request_id!==packet.request_id||snapshot.request_hash!==hash(snapshot.raw))throw new Error('受付の停止回復記録が一致しません');return{snapshot,packet};}
export async function ingest(config:HubConfig,options:{limit?:number;dryRun?:boolean}={}):Promise<IntakeRunResult>{
 z.object({limit:z.number().int().min(1).optional(),dryRun:z.boolean().optional()}).strict().parse(options);
 const vault=new Vault(config),outcome:IntakeRunResult={accepted:0,rejected:0,deferred:0,deduped:0,conflicts:[],requestIds:[],dryRun:options.dryRun===true},maxBytes=config.capture.maxInputChars*4+8192;
 const work=new Map<string,{packet:IntakeRequest;raw:string;path:string;recovery:boolean}>();
 const problem=async(path:string,fileHash:string,status:'error'|'conflict',code:string,retried=false,reason?:z.infer<typeof intakeReasonSchema>)=>{
  if(status==='conflict')outcome.conflicts.push(path);
  const target=`90_system/intake-errors/${hash(path)}.json`,previous=await vault.read(target);
  const same=previous&&(()=>{try{const p=intakeErrorSchema.parse(JSON.parse(previous));return p.file_hash===fileHash&&p.code===code&&p.status===status&&isDeepStrictEqual(p.reason,reason);}catch{return false;}})();
  // 理由付きの拒否と競合は同じ内容なら結果も同じため、書き直さない（同期を起こさない）。
  // 理由のない失敗の再試行だけは、再試行の順番を回すためupdated_atを進める。
  if(same){outcome.deduped++;if(!retried||reason||status==='conflict')return;}else outcome.rejected++;
  if(options.dryRun)return;
  try{await vault.withLock(()=>vault.write(target,JSON.stringify({schema_version:1,path,file_hash:fileHash,status,code,updated_at:new Date().toISOString(),...(reason?{reason}:{})},null,2)+'\n'));}
  catch(error){if(!(error instanceof LockTimeoutError))throw error;/* Writerの混雑で記録できない回は、次の受付で記録し直す。 */}
 };
 // 受領記録が今の内容と一致する依頼は受付済み。受領記録は作るだけで消さないため、ロックの外で確かめてよい。
 const acked=async(id:string,path:string,requestHash:string)=>{
  const raw=await vault.read(ackPath(id));if(raw===undefined)return false;
  try{const ack=intakeReceiptSchema.parse(JSON.parse(raw));return ack.request_id===id&&ack.path===path&&ack.request_hash===requestHash;}catch{return false;/* 不正な受領記録は通常の受付で競合として扱う。 */}
 };
 // 理由付きの拒否は同じ内容では結果が変わらず、停止回復も要らない。停止回復記録を残すと「回復待ち」がdoctorに残り続けるため片付ける。
 // 拒否の記録（今の内容への理由付きの拒否）が書けていることを同じロック内で確かめてから消し、依頼の痕跡を失わない。
 const dropPending=async(id:string,path:string,requestHash:string)=>{
  if(options.dryRun||await vault.read(pendingPath(id))===undefined)return;
  try{await vault.withLock(async()=>{
   const old=await vault.read(pendingPath(id)),refusal=await vault.read(`90_system/intake-errors/${hash(path)}.json`);if(old===undefined||refusal===undefined)return;
   try{const error=intakeErrorSchema.parse(JSON.parse(refusal));if(pendingSchema.parse(JSON.parse(old)).request_hash!==requestHash||error.path!==path||error.file_hash!==requestHash||!isIntakeRefusal(error))return;}catch{return;/* 不正な記録はdoctorで示す。 */}
   await vault.remove(pendingPath(id));
  });}
  catch(error){if(!(error instanceof LockTimeoutError))throw error;/* Writerの混雑で片付けられない回は、次の受付で片付ける。 */}
 };
 // 今の内容への理由付きの拒否の記録があるか（同じ内容で送り直しても結果は変わらない）。
 const refused=async(path:string,requestHash:string)=>{const raw=await vault.read(`90_system/intake-errors/${hash(path)}.json`);if(raw===undefined)return false;try{const error=intakeErrorSchema.parse(JSON.parse(raw));return error.file_hash===requestHash&&isIntakeRefusal(error);}catch{return false;}};
 // 依頼に添えたファイル（Input/files/<受付ID>）は、受け付けた・理由付きで断った後は要らないため片付ける。
 // 断った後は、拒否の記録（今の内容への理由付きの拒否）が書けていることを同じロック内で確かめてから消す。記録できなかった回にファイルだけを
 // 消すと、次の受付で理由のない失敗になり、本人に保存し直すよう示せないため。
 // 片付けられない回（Writerの混雑・フォルダーの異常）は、次の受付で片付ける（受付の結果は変えない）。
 const dropTransport=async(id:string,refusal?:{path:string;requestHash:string})=>{
  if(options.dryRun)return;
  try{await vault.withLock(async()=>{if(refusal&&!await refused(refusal.path,refusal.requestHash))return;await vault.remove(attachmentTransportPath(id));});}catch{/* 次の受付で片付ける。 */}
 };
 const done=new Set<string>();
 for(const path of await intakePaths(vault)){
  if(path.includes('.sync-conflict-')){await problem(path,'sync-conflict','conflict','同期の競合コピーです。通常受付から除外しました');continue;}
  let raw:string|undefined;
  try{
   // 一覧を読んだ後に消えた依頼（端末が受付前に取り下げた・同期で消えた）は、失敗として残さない。
   let info;try{info=await lstat(await vault.path(path));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
   if(!info.isFile())throw new Error('invalid-file');
   if(!/^Input\/REQ-[A-Za-z0-9]{32}\.md$/.test(path))throw new Error('invalid-path');
   if(Date.now()-info.mtimeMs<2000){outcome.deferred++;continue;}
   const bytes=await vault.readBytes(path,maxBytes);if(!bytes){outcome.deferred++;continue;}raw=decodeIntake(bytes);
   const id=path.slice('Input/'.length,-'.md'.length);if(await acked(id,path,hash(raw))){done.add(id);outcome.deduped++;continue;}
   const packet=parseIntake(path,raw,config.capture.maxInputChars),again=await vault.readBytes(path,maxBytes);
   if(!again||hash(decodeIntake(again))!==hash(raw)){outcome.deferred++;continue;}
   // ファイルを添えた依頼は、端末が置いたファイルが届いて大きさがそろうまで保留する（届く前に受け付けて断らない）。
   // 理由付きで断った依頼は、ファイルを片付けた後も断ったままにする（保留に戻さない）。
   if(packet.operation==='capture'&&packet.attachment&&!await refused(path,hash(raw))&&await transportState(await vault.path(attachmentTransportPath(packet.request_id)),packet.attachment.bytes)==='waiting'){outcome.deferred++;continue;}
   work.set(packet.request_id,{packet,raw,path,recovery:false});
  }catch{await problem(path,raw===undefined?'unreadable':hash(raw),'error','受付形式・容量・UTF-8・パスを確認してください');}
 }
 for(const path of await vault.files('90_system/intake/pending')){
  if(!/^90_system\/intake\/pending\/REQ-[A-Za-z0-9]{32}\.json$/.test(path))continue;
  try{const{snapshot,packet}=parseIntakePending(path,(await vault.read(path))!,config.capture.maxInputChars);
   // 受付が終わった後に残った停止回復記録（受領の直後に停止した場合など）は、受領記録と一致すれば片付ける。
   if(await acked(packet.request_id,snapshot.path,snapshot.request_hash)){
    if(!done.has(packet.request_id)){done.add(packet.request_id);outcome.deduped++;}
    if(!options.dryRun)try{await vault.withLock(async()=>{if(await acked(packet.request_id,snapshot.path,snapshot.request_hash))await vault.remove(path);});}catch(error){if(!(error instanceof LockTimeoutError))throw error;}
    continue;
   }
   if(!work.has(packet.request_id)){
   const current=await vault.readBytes(snapshot.path,maxBytes);if(current!==undefined){const raw=decodeIntake(current);if(hash(raw)!==snapshot.request_hash){await problem(snapshot.path,hash(raw),'conflict','同じ受付IDの内容が変更されています');continue;}}
   work.set(packet.request_id,{packet,raw:snapshot.raw,path:snapshot.path,recovery:true});
  }}catch{await problem(path,'invalid-pending','error','受付の停止回復記録が不正です。doctorで確認してください');}
 }
 const ordered=[];
 for(const item of work.values()){
  const raw=await vault.read(`90_system/intake-errors/${hash(item.path)}.json`);let failedAt:number|undefined;
  let permanent=false;
  if(raw)try{const error=intakeErrorSchema.parse(JSON.parse(raw));if(error.file_hash===hash(item.raw)&&error.status==='error'){failedAt=Date.parse(error.updated_at);permanent=error.reason!==undefined;}}catch{ /* 不正な記録は通常受付で検証・報告する。 */ }
  // 理由付きの拒否（古い訂正対象・既にあるプロジェクトなど）は、同じ内容で再実行しても同じ結果になる。内容が変われば再び受け付ける。
  if(permanent){outcome.deduped++;await dropPending(item.packet.request_id,item.path,hash(item.raw));if(item.packet.operation==='capture'&&item.packet.attachment)await dropTransport(item.packet.request_id,{path:item.path,requestHash:hash(item.raw)});continue;}
  ordered.push({...item,failedAt});
 }
 // 未試行を先に受け付け、失敗の再試行は古い試行から順に回す。
 ordered.sort((a,b)=>Number(a.failedAt!==undefined)-Number(b.failedAt!==undefined)||(a.failedAt!==undefined&&b.failedAt!==undefined?a.failedAt-b.failedAt:0)||Number(a.recovery)-Number(b.recovery)||a.path.localeCompare(b.path));
 let attempts=0;
 for(const item of ordered){
  const {packet,raw,path}=item,id=packet.request_id,requestHash=hash(raw);
  let attempted=false;
  try{
   const claim=async()=>{
    const existing=await vault.read(ackPath(id));if(existing){const ack=intakeReceiptSchema.parse(JSON.parse(existing));if(ack.request_id!==id||ack.path!==path||ack.operation!==packet.operation||ack.request_hash!==requestHash)throw new Error('conflict');if(!options.dryRun)await vault.remove(pendingPath(id));return'done';}
    const old=await vault.read(pendingPath(id));if(old){const{snapshot}=parseIntakePending(pendingPath(id),old,config.capture.maxInputChars);if(snapshot.request_hash!==requestHash)throw new Error('conflict');}
    else if(!options.dryRun&&attempts<(options.limit??config.organize.maxItemsPerRun))await vault.create(pendingPath(id),JSON.stringify({schema_version:1,request_id:id,request_hash:requestHash,path,raw})+'\n');return'pending';
   };
   const claimed=await (options.dryRun?claim():vault.withLock(claim));
   if(claimed==='done'){outcome.deduped++;continue;}
   if(attempts>=(options.limit??config.organize.maxItemsPerRun)){outcome.deferred++;continue;}attempts++;attempted=true;outcome.requestIds.push(id);
   if(options.dryRun)continue;
   let result:z.infer<typeof intakeReceiptSchema>['result'];
   if(packet.operation==='capture'){
    result=await capture(config,{source:packet.source,sourceEventId:id,text:packet.text,kind:packet.kind,occurredAt:packet.occurred_at,project:packet.project,tool:packet.tool,meta:packet.meta,happenedOn:packet.happened_on,...(packet.continues!==undefined?{continues:packet.continues}:{}),...(packet.effort!==undefined?{effort:packet.effort}:{}),...(packet.contexts!==undefined?{contexts:packet.contexts}:{}),...(packet.due!==undefined?{due:packet.due}:{}),...(packet.repeat!==undefined?{repeat:packet.repeat}:{}),...(packet.reference?{reference:true}:{}),...(packet.reference_title!==undefined?{referenceTitle:packet.reference_title}:{}),...(packet.attachment?{attachment:{file:await vault.path(attachmentTransportPath(id)),name:packet.attachment.name,bytes:packet.attachment.bytes,sha256:packet.attachment.sha256}}:{})});
    // 保存された原文1件だけを読み、依頼と一致するかを確かめる。
    const inputId=result.inputId,stored=await vault.read(result.path),saved=stored===undefined?undefined:parseInput(result.path,stored);if(saved&&saved.id!==inputId)throw new Error('event-conflict');
    // 出来事の日付を付けた原文は、occurred_atがその日の正午になり、送った日時はrecorded_atに残る。
    // 続きの原文は、前のメモが見つからなければつながず、プロジェクトを省いた続きは前のメモのプロジェクトを引き継ぐ。
    if(!saved||saved.text!==packet.text||saved.kind!==packet.kind||(saved.recorded_at??saved.occurred_at)!==packet.occurred_at||saved.happened_on!==effectiveHappenedOn(packet.happened_on,packet.occurred_at,config.timezone)||(saved.continues_input_id!==undefined&&packet.continues===undefined)||(saved.project!==packet.project&&!(packet.project===undefined&&saved.continues_input_id!==undefined))||saved.tool!==packet.tool||!isDeepStrictEqual(saved.meta,packet.meta)||(packet.attachment?saved.attachment?.name!==packet.attachment.name||saved.attachment.bytes!==packet.attachment.bytes||saved.attachment.sha256!==packet.attachment.sha256:saved.attachment!==undefined))throw new Error('event-conflict');
   }else if(packet.operation==='correct')result=await correctInput(config,packet.target_id,{source:packet.source,sourceEventId:id,text:packet.text,occurredAt:packet.occurred_at});
   else if(packet.operation==='knowledge-retire')result=await retireKnowledge(config,packet.target_id,packet.target_hash);
   else if(packet.operation==='knowledge-approve')result=await approve(config,packet.candidate_id,packet.candidate_hash,packet.scope==='global'?{scope:'global'}:{scope:'project',projectId:packet.project_id,projectHash:packet.project_hash});
   else if(packet.operation==='project-status')result=await setProjectStatus(config,{projectId:packet.project_id,status:packet.status,expectedHash:packet.project_hash,source:packet.source,sourceEventId:id});
   else if(packet.operation==='project-definition')result=await setProjectDefinition(config,{projectId:packet.project_id,expectedHash:packet.project_hash,title:packet.title,aliases:packet.aliases,keywords:packet.keywords,...(packet.outcome!==undefined?{outcome:packet.outcome}:{}),source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-resolution')result=await setItemResolution(config,{projectId:packet.project_id,itemKey:packet.item_key,action:packet.action,reason:packet.reason,note:packet.note,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-schedule')result=await setItemSchedule(config,{projectId:packet.project_id,itemKey:packet.item_key,due:packet.due,reviewAfter:packet.review_after,...(packet.repeat!==undefined?{repeat:packet.repeat}:{}),source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-wait')result=await setItemWait(config,{projectId:packet.project_id,itemKey:packet.item_key,waiting:packet.waiting,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-someday')result=await setItemSomeday(config,{projectId:packet.project_id,itemKey:packet.item_key,someday:packet.someday,source:packet.source,sourceEventId:id});
   else if(packet.operation==='someday-review')result=await setSomedayReview(config,{target:packet.target,targetId:packet.target_id,action:packet.action,on:packet.on,source:packet.source,sourceEventId:id});
   else if(packet.operation==='weekly-review')result=await setWeeklyReview(config,{on:packet.on,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-contexts')result=await setItemContexts(config,{projectId:packet.project_id,itemKey:packet.item_key,contexts:packet.contexts,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-effort')result=await setItemEffort(config,{projectId:packet.project_id,itemKey:packet.item_key,effort:packet.effort,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-occurrence')result=await completeOccurrence(config,{projectId:packet.project_id,itemKey:packet.item_key,action:packet.action,due:packet.due,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-hint-dismiss')result=await dismissResolutionHint(config,{projectId:packet.project_id,itemKey:packet.item_key,inputId:packet.input_id,source:packet.source,sourceEventId:id});
   else if(packet.operation==='git-draft-dismiss')result=await dismissGitDraft(config,{draftId:packet.draft_id,expectedHash:packet.draft_hash,source:packet.source,sourceEventId:id});
   else if(packet.operation==='project-create')result=await createProject(config,{projectId:packet.project_id,title:packet.title,aliases:packet.aliases,keywords:packet.keywords,...(packet.outcome!==undefined?{outcome:packet.outcome}:{}),...(packet.area!==undefined?{area:packet.area}:{}),firstMemo:packet.text,...(packet.action_text!==undefined?{firstAction:{text:packet.action_text,...(packet.action_from_input!==undefined&&packet.action_from_text!==undefined?{from:{inputId:packet.action_from_input,text:packet.action_from_text,...(packet.action_from_key!==undefined?{key:packet.action_from_key}:{})}}:{})}}:{}),occurredAt:packet.occurred_at,source:packet.source,sourceEventId:id});
   else if(packet.operation==='conflict-resolve')result=await resolveConflict(config,{target:packet.target,expectedHash:packet.target_hash,source:packet.source,sourceEventId:id});
   else if(packet.operation==='idea-link')result=await setIdeaLink(config,{ideas:packet.idea_ids,hashes:packet.idea_hashes,action:packet.action,source:packet.source,sourceEventId:id,decidedAt:packet.occurred_at});
   else if(packet.operation==='insight-reaction')result=await setInsightReaction(config,{runId:packet.run_id,itemKey:packet.item_key,reaction:packet.reaction,source:packet.source,sourceEventId:id,decidedAt:new Date(packet.occurred_at).toISOString()});
   else if(packet.operation==='project-merge'||packet.operation==='project-unmerge')result=await (packet.operation==='project-merge'?mergeProjects:unmergeProject)(config,{fromId:packet.project_id,intoId:packet.into_id,fromHash:packet.project_hash,intoHash:packet.into_hash,source:packet.source,sourceEventId:id});
   else if(packet.operation==='person-definition')result=await setPerson(config,{personId:packet.person_id,action:packet.action,...(packet.name!==undefined?{name:packet.name}:{}),...(packet.aliases!==undefined?{aliases:packet.aliases}:{}),...(packet.person_hash?{expectedHash:packet.person_hash}:{}),source:packet.source,sourceEventId:id});
   else if(packet.operation==='client-preferences')result=await setClientPreferences(config,{payload:parsePreferencesPayload(packet.text),source:packet.source,sourceEventId:id});
   else if(packet.operation==='ask')result=await requestAnswer(config,{question:packet.text,...(packet.project?{project:packet.project}:{}),source:packet.source,sourceEventId:id,askedAt:new Date(packet.occurred_at).toISOString()});
   else if(packet.operation==='policy-keep')result=await keepPolicy(config,{knowledgeId:packet.knowledge_id,expectedHash:packet.knowledge_hash,source:packet.source,sourceEventId:id,reviewedAt:new Date(packet.occurred_at).toISOString()});
   else if(packet.operation==='project-area'){const changed=await setProjectArea(config,{projectId:packet.project_id,area:packet.area,expectedHash:packet.project_hash,source:packet.source,sourceEventId:id});result={projectId:changed.projectId,area:changed.area,areaChangeId:changed.changeId,deduped:changed.deduped};}
   else if(packet.operation==='item-progress')result=await setItemProgress(config,{projectId:packet.project_id,itemKey:packet.item_key,progress:packet.progress,expected:packet.expected,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-steps')result=await setItemSteps(config,{projectId:packet.project_id,itemKey:packet.item_key,steps:packet.steps,expected:packet.expected,source:packet.source,sourceEventId:id});
   else if(packet.operation==='item-blocks')result=await setItemBlocks(config,{projectId:packet.project_id,itemKey:packet.item_key,after:packet.after?.map(a=>({projectId:a.project_id,itemKey:a.item_key}))??null,source:packet.source,sourceEventId:id});
   else if(packet.operation==='day-close'){const closed=await setDayClose(config,packet.action==='close'?{action:'close',on:packet.on!,note:packet.text,source:packet.source,sourceEventId:id}:{action:'dismiss',closeId:packet.close_id!,source:packet.source,sourceEventId:id});result={dayCloseId:closed.dayCloseId,action:closed.action,deduped:closed.deduped};}
   else if(packet.operation==='reference-mark')result=await setReferenceMark(config,{inputId:packet.input_id,action:packet.action,...(packet.title!==undefined?{title:packet.title}:{}),source:packet.source,sourceEventId:id,decidedAt:packet.occurred_at});
   else if(packet.operation==='organize-retry')result=await requestOrganizeRetry(config,{inputId:packet.input_id,attempts:packet.attempts,source:packet.source,sourceEventId:id});
   else if(packet.operation==='knowledge-reject')result=await reject(config,packet.candidate_id,packet.candidate_hash);
   else if('confirmation_token'in packet)result=await decideProject(config,{candidateId:packet.candidate_id,expectedHash:packet.candidate_hash,confirmationToken:packet.confirmation_token,confirmed:packet.confirmed,action:packet.operation==='project-approve'?'approve':'reject',source:packet.source,sourceEventId:id,...(packet.cover_ids?{covers:packet.cover_ids.map((candidateId,i)=>({candidateId,expectedHash:packet.cover_hashes![i]!}))}:{}),...(packet.outcome!==undefined?{outcome:packet.outcome}:{})});
   else throw new Error('受付操作が不正です');
   const accepted=await vault.withLock(async()=>{
    const receipt={schema_version:1,request_id:id,request_hash:requestHash,path,operation:packet.operation,status:'accepted',received_at:new Date().toISOString(),result};
    // 受領記録を作った後は停止回復記録が要らないため、同じロック内で片付ける（間で停止しても次の受付で片付ける）。
    if(await vault.create(ackPath(id),JSON.stringify(receipt,null,2)+'\n')){await vault.remove(pendingPath(id));return true;}
    const existing=intakeReceiptSchema.parse(JSON.parse((await vault.read(ackPath(id)))!));if(existing.request_hash!==requestHash)throw new Error('conflict');await vault.remove(pendingPath(id));return false;
   });
   if(accepted)outcome.accepted++;else outcome.deduped++;
   if(packet.operation==='capture'&&packet.attachment)await dropTransport(id);
  }catch(error){
   // Writerの混雑でロックを取れなかった回は、依頼の誤りではないため記録せず保留にする（停止回復記録があれば次回に続ける）。
   if(error instanceof LockTimeoutError){outcome.deferred++;continue;}
   // NOWの項目の状態による拒否は、codeにも本人向けの文を入れる（理由を知らない版のアプリはcodeをそのまま示すため）。
   const conflict=error instanceof Error&&(error.message==='conflict'||error.message==='event-conflict');
   const reason=error instanceof CorrectionTargetError||error instanceof ProjectCreateError||error instanceof ConflictResolveError||error instanceof IdeaLinkError||error instanceof InsightReactionError||error instanceof HappenedOnError||error instanceof PolicyReviewError||error instanceof ProjectMergeError||error instanceof ProjectMergedError||error instanceof ItemTargetError||error instanceof OccurrenceError||error instanceof PreferencesError||error instanceof AskError||error instanceof PersonDefinitionError||error instanceof SomedayError||error instanceof OrganizeRetryError||error instanceof ItemStepsError||error instanceof ReferenceMarkError||error instanceof AttachmentError||error instanceof ItemBlocksError||error instanceof DayCloseError||error instanceof ItemProgressError?error.reason:undefined;
   await problem(path,requestHash,conflict?'conflict':'error',conflict?'同じ受付IDの内容またはイベントが一致しません':error instanceof ItemTargetError?itemTargetMessage(error.reason):error instanceof PersonDefinitionError?personReasonMessage(error.reason):error instanceof OccurrenceError?occurrenceMessage(error.reason):error instanceof PreferencesError?preferencesMessage(error.reason):error instanceof AskError?askReasonMessage(error.reason):error instanceof HappenedOnError||error instanceof PolicyReviewError||error instanceof SomedayError||error instanceof OrganizeRetryError||error instanceof ItemStepsError||error instanceof ReferenceMarkError||error instanceof AttachmentError||error instanceof ItemBlocksError||error instanceof DayCloseError||error instanceof ItemProgressError?error.message:'受付操作が未完了です。対象・確認情報・停止回復をdoctorで確認してください',attempted,reason);
   // 理由付きの拒否は同じ内容では結果が変わらず、停止回復も要らない。停止回復記録を残すと「回復待ち」がdoctorに残り続けるため片付ける。
   if(reason&&!conflict){await dropPending(id,path,requestHash);if(packet.operation==='capture'&&packet.attachment)await dropTransport(id,{path,requestHash});}
  }
 }
 // 受領記録がある依頼のファイルが残っていれば片付ける（受領の直後に停止した場合など）。
 if(!options.dryRun){
  let names:string[]=[];
  try{names=await readdir(await vault.path(ATTACHMENT_TRANSPORT_DIR));}catch{/* フォルダーがない・読めないときは片付けない。 */}
  for(const name of names)if(requestIdSchema.safeParse(name).success&&await vault.read(ackPath(name))!==undefined)await dropTransport(name);
 }
 return outcome;
}

const HOUR_MS=60*60*1000,DAY_MS=24*HOUR_MS;
/**
 * 添えたファイルの受け渡しの注意（doctorの注意。Vaultの異常ではない）。
 * - 保存から1時間を過ぎてもファイルが届かない（または途中の）依頼。届くまでメモも受け付けないため、同期を確かめてもらう。
 * - 1日を過ぎても依頼のないファイル（端末が写した後に保存をやめた・失敗したなど）。本体は使わないため、消してかまわない。
 * - 複製の途中で止まった一時ファイル（Input/files・05_filesの`.ctx-`で始まる名前）。
 */
export async function attachmentTransportNotices(config:HubConfig,now=Date.now()):Promise<string[]>{
 const vault=new Vault(config),notices:string[]=[],waiting=new Set<string>();
 const age=async(abs:string)=>{try{const info=await lstat(abs);return now-info.mtimeMs;}catch{return undefined;}};
 for(const path of await intakePaths(vault)){
  if(!/^Input\/REQ-[A-Za-z0-9]{32}\.md$/.test(path))continue;
  let packet;try{const raw=await vault.read(path);if(raw===undefined)continue;packet=parseIntake(path,raw,config.capture.maxInputChars);}catch{continue;/* 不正な依頼は受付の失敗として示す。 */}
  if(packet.operation!=='capture'||!packet.attachment||await vault.read(ackPath(packet.request_id))!==undefined)continue;
  waiting.add(packet.request_id);
  const raw=await vault.read(`90_system/intake-errors/${hash(path)}.json`);
  if(raw!==undefined)try{const error=intakeErrorSchema.parse(JSON.parse(raw));if(error.file_hash===hash((await vault.read(path))!)&&isIntakeRefusal(error))continue;}catch{/* 不正な記録は受付の失敗として示す。 */}
  let state;try{state=await transportState(await vault.path(attachmentTransportPath(packet.request_id)),packet.attachment.bytes,now);}catch{continue;/* 通常のファイルでないものは受付で断る。 */}
  const since=await age(await vault.path(path));
  if(state==='waiting'&&since!==undefined&&since>=HOUR_MS)notices.push(`添えたファイルが届いていない依頼: ${path}（${Math.floor(since/HOUR_MS)}時間前に保存）。保存した端末で同期が終わっているか確かめてください。ファイルが届くまでメモも受け付けません。`);
 }
 let names:import('node:fs').Dirent[]=[];
 try{names=await readdir(await vault.path(ATTACHMENT_TRANSPORT_DIR),{withFileTypes:true});}catch{/* フォルダーがない・読めないときは示さない。 */}
 for(const entry of names){
  if(waiting.has(entry.name))continue;
  const rel=`${ATTACHMENT_TRANSPORT_DIR}/${entry.name}`,since=await age(join(await vault.path(ATTACHMENT_TRANSPORT_DIR),entry.name));
  if(since===undefined||since<DAY_MS)continue;
  // 受け付けた依頼のファイルは、次の受付で片付ける。
  if(requestIdSchema.safeParse(entry.name).success&&await vault.read(ackPath(entry.name))!==undefined)continue;
  notices.push(entry.name.startsWith('.ctx-')?`写す途中で止まった一時ファイル: ${rel}。消してかまいません。`:`依頼のない添付ファイル: ${rel}（${Math.floor(since/DAY_MS)}日前）。本体は使いません。保存をやり直した後や、受け付ける前に取り下げた依頼の残りなら、消してかまいません。`);
 }
 // 05_files/<年-月>/<キー>/ の一時ファイル（複製の途中で止まったもの）。
 const walk=async(abs:string,rel:string,depth:number):Promise<void>=>{
  let entries;try{entries=await readdir(abs,{withFileTypes:true});}catch{return;}
  for(const entry of entries){
   const childAbs=join(abs,entry.name),childRel=`${rel}/${entry.name}`;
   if(entry.isDirectory()&&depth<2)await walk(childAbs,childRel,depth+1);
   else if(entry.isFile()&&entry.name.startsWith('.ctx-tmp-')){const since=await age(childAbs);if(since!==undefined&&since>=DAY_MS)notices.push(`複製の途中で止まった一時ファイル: ${childRel}。消してかまいません。`);}
  }
 };
 try{await walk(await vault.path(ATTACHMENTS_DIR),ATTACHMENTS_DIR,0);}catch{/* フォルダーがないときは示さない。 */}
 return notices;
}
