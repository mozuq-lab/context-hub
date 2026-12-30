import { decisionMarkActionSchema, decisionMarkIdSchema, decisionMarkNeedsItem, decisionResolutionIdSchema, setDecisionMark } from '../../decisions.js';
import { z } from 'zod';
import { inputIdSchema } from '../../capture.js';
import { projectIdSchema } from '../../projects.js';
import { exclusionNoteRequestSchema, exclusionReasonSchema, notDoingLineSchema, itemActionSchema, itemKeySchema, itemScopeSchema, setItemResolution, UNASSIGNED_EXCLUSION_REASON, UNASSIGNED_SCOPE } from '../../item-resolutions.js';
import { completeOccurrence, dueFirmnessSchema, occurrenceActionSchema, occurrenceIdSchema, requestedRepeatSchema, scheduleDateSchema, scheduleIdSchema, setItemSchedule } from '../../item-schedules.js';
import { dismissResolutionHint, hintDismissalIdSchema } from '../../resolution-hints.js';
import { effortIdSchema, itemEffortSchema, setItemEffort } from '../../item-efforts.js';
import { contextIdSchema, contextTagsSchema, setItemContexts } from '../../item-contexts.js';
import { itemReferenceIdSchema, itemReferencesSchema, setItemReferences } from '../../item-references.js';
import { itemWaitingSchema, setItemWait, waitIdSchema } from '../../item-waits.js';
import { dismissWaitReply, waitReplyDismissalIdSchema } from '../../item-wait-replies.js';
import { agendaIdSchema, setItemAgenda } from '../../item-agendas.js';
import { itemPromiseSchema, promiseIdSchema, setItemPromise } from '../../item-promises.js';
import { delegationIdSchema, itemDelegationSchema, setItemDelegation } from '../../item-delegations.js';
import { answerItemQuestion, askItemQuestion } from '../../item-questions.js';
import { parseQuestionAnswer, questionBySchema, questionChoicesSchema, questionIdSchema, questionTextSchema } from '../../item-question-fields.js';
import { personIdSchema } from '../../people.js';
import { itemSomedaySchema, setItemSomeday, somedayIdSchema } from '../../item-somedays.js';
import { itemStepsValueSchema, setItemSteps, stepsIdSchema } from '../../item-steps.js';
import { ITEM_BLOCKS_MAX, blocksIdSchema, setItemBlocks } from '../../item-blocks.js';
import { itemProgressSchema, progressIdSchema, setItemProgress } from '../../item-progress.js';
import { keepItemRounds, roundKeepIdSchema } from '../../item-rounds.js';
import { itemMilestoneIdSchema, setItemMilestone } from '../../item-milestones.js';
import { milestoneIdSchema } from '../../project-milestones.js';
import { decidedTextSchema, decisionReasonSchema, decisionRequestSchema, itemOptionListSchema, optionsIdSchema, setItemOptions } from '../../item-options.js';
import { answerDecisionCheck, decisionCheckIdSchema, decisionCheckNoteSchema, decisionCheckOutcomeSchema } from '../../item-decision-checks.js';
import { foldKeySchema, foldScopeSchema, unfoldIdSchema, unfoldItem } from '../../item-folds.js';
import { candidateDeclineActions, candidateSkipCauses, candidateTargetSchema, candidateTargetsSchema, declineCandidates } from '../../candidate-declines.js';
import { candidateDeclineIdSchema } from '../../candidate-decline-fields.js';
import { defineOperation } from '../operation.js';
import { digest, requestBase } from '../fields.js';

// NOWの次の一手・未解決の項目（またはプロジェクト未定の本人の行動）への記録。project_idは置き場、item_keyは項目のキー。

/** 依頼に添えた、選んだ選択肢か本人が書いた決めたことと、その理由。 */
function decisionOf(p: { chosen?: string | undefined; decided?: string | undefined; decision_reason?: string | undefined }) {
  const reason = p.decision_reason !== undefined ? { reason: p.decision_reason } : {};
  if (p.chosen !== undefined) return { decision: { chosen: p.chosen, ...reason } };
  return p.decided !== undefined ? { decision: { decided: p.decided, ...reason } } : {};
}

// 誤りとして外す（exclude）ときだけ理由が必須で、一言を添えられる。承認操作の本文は空のままにするため、一言はfrontmatterで送る。
// 理由が「やらないと決めたこと」（out-of-scope）のときは、当たったproject.mdのnot_doingの行（not_doing_line）を必ず添える。
export const itemResolution = defineOperation({
  operation: 'item-resolution',
  // chosenは、並べた選択肢から決めて解決にするときの選んだ選択肢の名前、decidedは選択肢を使わずに本人が書いた決めたこと（どちらか1つ）、
  // decision_reasonはその理由（どれも解決にするときだけ。item-options・item-decided-fields）。
  request: z.object({ ...requestBase, operation: z.literal('item-resolution'), project_id: itemScopeSchema, item_key: itemKeySchema, action: itemActionSchema, reason: exclusionReasonSchema.optional(), note: exclusionNoteRequestSchema.optional(), not_doing_line: notDoingLineSchema.optional(), chosen: decisionRequestSchema.shape.chosen.optional(), decided: decidedTextSchema.optional(), decision_reason: decisionReasonSchema.optional(), check_on: scheduleDateSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => v.action === 'exclude' ? v.reason !== undefined : v.reason === undefined && v.note === undefined, '理由は誤りとして外すときだけ指定します')
    .refine(v => (v.not_doing_line === undefined) === (v.reason !== 'out-of-scope'), '「やらないと決めたこと」として外すときは、当たる行を1つ指定します（ほかの理由では指定しません）')
    .refine(v => v.chosen === undefined || v.decided === undefined, '選んだ選択肢と、書いた決めたことは、どちらか1つだけ指定します')
    .refine(v => v.chosen !== undefined || v.decided !== undefined ? v.action === 'resolve' : v.decision_reason === undefined, '選んだ選択肢・決めたことと理由は、解決にするときだけ指定します')
    .refine(v => v.check_on === undefined || v.action === 'resolve', '答え合わせの日は、解決にするときだけ指定します')
    .refine(v => v.project_id !== UNASSIGNED_SCOPE || v.action !== 'exclude' || v.reason === UNASSIGNED_EXCLUSION_REASON, 'プロジェクト未定の行は、「もう古い」としてだけ外せます'),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, action: itemActionSchema, resolutionId: z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemResolution(config, { projectId: packet.project_id, itemKey: packet.item_key, action: packet.action, reason: packet.reason, note: packet.note, ...(packet.not_doing_line !== undefined ? { notDoingLine: packet.not_doing_line } : {}), ...decisionOf(packet), ...(packet.check_on !== undefined ? { checkOn: packet.check_on } : {}), source: packet.source, sourceEventId: id }),
});

export const itemHintDismiss = defineOperation({
  operation: 'item-hint-dismiss',
  request: z.object({ ...requestBase, operation: z.literal('item-hint-dismiss'), project_id: projectIdSchema, item_key: itemKeySchema, input_id: inputIdSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, itemKey: digest, hintInputId: inputIdSchema, dismissalId: hintDismissalIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => dismissResolutionHint(config, { projectId: packet.project_id, itemKey: packet.item_key, inputId: packet.input_id, source: packet.source, sourceEventId: id }),
});

// 期日と見直す日は変更後の全体を送る。両方nullは日付を外す依頼。
// repeat（定例の繰り返し）は省略すると今の繰り返しを保ち、nullで外す。繰り返しを知らない版のアプリの依頼で定例を外さないため。
// repeatのweekdaysは、省略すると（毎週なら）今の曜日を保ち、nullで外す。曜日を知らない版のアプリが毎週のまま送り返しても曜日を外さないため。
// firmness（期日の重み。firmは必ず・softは目安）は省略すると今の重みを保ち、nullで外す。期日がなければ付けられない。
export const itemSchedule = defineOperation({
  operation: 'item-schedule',
  request: z.object({ ...requestBase, operation: z.literal('item-schedule'), project_id: itemScopeSchema, item_key: itemKeySchema, due: scheduleDateSchema.nullable(), review_after: scheduleDateSchema.nullable(), repeat: requestedRepeatSchema.nullable().optional(), firmness: dueFirmnessSchema.nullable().optional(), confirmed: z.literal(true), text: z.string() }).strict().refine(v => !v.repeat || v.due !== null, '繰り返しには期日が必要です').refine(v => !v.firmness || v.due !== null, '必ず・目安には期日が必要です'),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, scheduleId: scheduleIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemSchedule(config, { projectId: packet.project_id, itemKey: packet.item_key, due: packet.due, reviewAfter: packet.review_after, ...(packet.repeat !== undefined ? { repeat: packet.repeat } : {}), ...(packet.firmness !== undefined ? { firmness: packet.firmness } : {}), source: packet.source, sourceEventId: id }),
});

// 本人が操作した時刻。受付が日付の区切りをまたいで遅れても、次の回を1つ飛ばさないように使う。端末の時計が進んでいれば、受け付けた時刻にする。
const reportedAt = (occurredAt: string) => new Date(Math.min(Date.parse(occurredAt), Date.now()));
// 定例の今回を完了（done）・見送り（skip）。dueは本人が確認した回の期日で、今の期日と違えば受け付けない。
export const itemOccurrence = defineOperation({
  operation: 'item-occurrence',
  request: z.object({ ...requestBase, operation: z.literal('item-occurrence'), project_id: itemScopeSchema, item_key: itemKeySchema, action: occurrenceActionSchema, due: scheduleDateSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, action: occurrenceActionSchema, occurrenceId: occurrenceIdSchema, nextDue: scheduleDateSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => completeOccurrence(config, { projectId: packet.project_id, itemKey: packet.item_key, action: packet.action, due: packet.due, source: packet.source, sourceEventId: id, now: reportedAt(packet.occurred_at) }),
});

// 手間の目安。effortは変更後の目安で、nullは外す依頼。
export const itemEffort = defineOperation({
  operation: 'item-effort',
  request: z.object({ ...requestBase, operation: z.literal('item-effort'), project_id: itemScopeSchema, item_key: itemKeySchema, effort: itemEffortSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, effortId: effortIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemEffort(config, { projectId: packet.project_id, itemKey: packet.item_key, effort: packet.effort, source: packet.source, sourceEventId: id }),
});

// 場所・道具の札。contextsは変更後の全体（付けた順）で、nullはすべて外す依頼。
export const itemContexts = defineOperation({
  operation: 'item-contexts',
  request: z.object({ ...requestBase, operation: z.literal('item-contexts'), project_id: itemScopeSchema, item_key: itemKeySchema, contexts: contextTagsSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, contextId: contextIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemContexts(config, { projectId: packet.project_id, itemKey: packet.item_key, contexts: packet.contexts, source: packet.source, sourceEventId: id }),
});

// 連絡待ちの印。waitingは変更後の全体（相手は任意、頼んだ日は必須）で、nullは印を外す依頼。
export const itemWait = defineOperation({
  operation: 'item-wait',
  request: z.object({ ...requestBase, operation: z.literal('item-wait'), project_id: itemScopeSchema, item_key: itemKeySchema, waiting: itemWaitingSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, waitId: waitIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemWait(config, { projectId: packet.project_id, itemKey: packet.item_key, waiting: packet.waiting, source: packet.source, sourceEventId: id }),
});

// 連絡待ちの「返事が来たかも」（wait-replies.json）を「違う」として見送る。項目（project_id・item_key）と根拠のメモ（input_id）の組で、
// 同じ項目に別のメモが来れば再び候補に出る。印を外す・完了は、今までの依頼（item-wait・item-resolution）を使う。
export const itemWaitReply = defineOperation({
  operation: 'item-wait-reply',
  request: z.object({ ...requestBase, operation: z.literal('item-wait-reply'), action: z.literal('dismiss'), project_id: itemScopeSchema, item_key: itemKeySchema, input_id: inputIdSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, inputId: inputIdSchema, dismissalId: waitReplyDismissalIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => dismissWaitReply(config, { projectId: packet.project_id, itemKey: packet.item_key, inputId: packet.input_id, source: packet.source, sourceEventId: id }),
});

// 「いつかやる」。somedayは変更後の全体（移した日と、最後に見直した日）で、nullは元の欄へ戻す依頼。
export const itemSomeday = defineOperation({
  operation: 'item-someday',
  request: z.object({ ...requestBase, operation: z.literal('item-someday'), project_id: itemScopeSchema, item_key: itemKeySchema, someday: itemSomedaySchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, somedayId: somedayIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemSomeday(config, { projectId: packet.project_id, itemKey: packet.item_key, someday: packet.someday, source: packet.source, sourceEventId: id }),
});

// 次の一手の手順。stepsは変更後の全体（手順と終えた数）で、nullは手順を外す依頼。進める・戻すのも全体を送る。
export const itemSteps = defineOperation({
  operation: 'item-steps',
  request: z.object({ ...requestBase, operation: z.literal('item-steps'), project_id: itemScopeSchema, item_key: itemKeySchema, steps: itemStepsValueSchema.nullable(), expected: itemStepsValueSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, stepsId: stepsIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemSteps(config, { projectId: packet.project_id, itemKey: packet.item_key, steps: packet.steps, expected: packet.expected, source: packet.source, sourceEventId: id }),
});

// 先に済ませること。afterは変更後の全体（先の項目の置き場とキー。1〜3件、先に済ませる順）で、nullは外す依頼。付けられるのはプロジェクトの項目だけ。
export const itemBlocks = defineOperation({
  operation: 'item-blocks',
  request: z.object({ ...requestBase, operation: z.literal('item-blocks'), project_id: projectIdSchema, item_key: itemKeySchema, after: z.array(z.object({ project_id: itemScopeSchema, item_key: itemKeySchema }).strict()).min(1).max(ITEM_BLOCKS_MAX).nullable(), confirmed: z.literal(true), text: z.string() }).strict().refine(v => v.after === null || new Set(v.after.map(a => `${a.project_id}\n${a.item_key}`)).size === v.after.length, '同じ項目を2回選んでいます'),
  result: z.object({ projectId: projectIdSchema, itemKey: digest, blocksId: blocksIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemBlocks(config, { projectId: packet.project_id, itemKey: packet.item_key, after: packet.after?.map(a => ({ projectId: a.project_id, itemKey: a.item_key })) ?? null, source: packet.source, sourceEventId: id }),
});

// 取りかかり中の印。progressは変更後の全体（始めた日と、任意のどこまで進んだかのひとこと）で、nullは印を外す依頼。
// expectedは本人が見ていた今の印（なければnull）で、今の印と違えば受け付けない（古い表示から新しいひとことを上書きしないため）。
export const itemProgress = defineOperation({
  operation: 'item-progress',
  request: z.object({ ...requestBase, operation: z.literal('item-progress'), project_id: itemScopeSchema, item_key: itemKeySchema, progress: itemProgressSchema.nullable(), expected: itemProgressSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, progressId: progressIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemProgress(config, { projectId: packet.project_id, itemKey: packet.item_key, progress: packet.progress, expected: packet.expected, source: packet.source, sourceEventId: id }),
});

// 「次に話すこと」の印。personは変更後の相手（登録した人のID）で、nullは印を外す依頼。登録していない人は断る（person-missing）。
export const itemAgenda = defineOperation({
  operation: 'item-agenda',
  request: z.object({ ...requestBase, operation: z.literal('item-agenda'), project_id: itemScopeSchema, item_key: itemKeySchema, person: personIdSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, agendaId: agendaIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemAgenda(config, { projectId: packet.project_id, itemKey: packet.item_key, person: packet.person, source: packet.source, sourceEventId: id }),
});

// 続いていない定例を「そのまま」にする（間隔も繰り返しも変えず、この後の回だけで続いていないかを判断し直す）。本文は空。
export const itemRoundKeep = defineOperation({
  operation: 'item-round-keep',
  request: z.object({ ...requestBase, operation: z.literal('item-round-keep'), project_id: itemScopeSchema, item_key: itemKeySchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, keepId: roundKeepIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => keepItemRounds(config, { projectId: packet.project_id, itemKey: packet.item_key, source: packet.source, sourceEventId: id }),
});

// 次の一手・未解決に添える資料（記録・URL）。referencesは変更後の全体（添えた順）で、nullはすべて外す依頼。
export const itemReferences = defineOperation({
  operation: 'item-references',
  request: z.object({ ...requestBase, operation: z.literal('item-references'), project_id: itemScopeSchema, item_key: itemKeySchema, references: itemReferencesSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, referenceId: itemReferenceIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemReferences(config, { projectId: packet.project_id, itemKey: packet.item_key, references: packet.references, source: packet.source, sourceEventId: id }),
});

// 項目をプロジェクトの節目に振り分ける。milestoneは振り分け先の節目のID（今の並びにあり、越えていないもの）で、nullは外す依頼。プロジェクト未定の行には付けない。
export const itemMilestone = defineOperation({
  operation: 'item-milestone',
  request: z.object({ ...requestBase, operation: z.literal('item-milestone'), project_id: projectIdSchema, item_key: itemKeySchema, milestone: milestoneIdSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, itemKey: digest, itemMilestoneId: itemMilestoneIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemMilestone(config, { projectId: packet.project_id, itemKey: packet.item_key, milestone: packet.milestone, source: packet.source, sourceEventId: id }),
});

// 「頼まれたこと」の印。promiseは変更後の全体（頼まれた日と、登録した人のIDか登録していない相手の名前のどちらか一方）で、nullは印を外す依頼。
// 登録していない人のIDは断る（person-missing）。
export const itemPromise = defineOperation({
  operation: 'item-promise',
  request: z.object({ ...requestBase, operation: z.literal('item-promise'), project_id: itemScopeSchema, item_key: itemKeySchema, promise: itemPromiseSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, promiseId: promiseIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemPromise(config, { projectId: packet.project_id, itemKey: packet.item_key, promise: packet.promise, source: packet.source, sourceEventId: id }),
});

// 「AIに任せる」の印。delegationは変更後の全体（任せた日・相手のAI・頼むときのひとこと）で、nullは印を外す依頼。
export const itemDelegation = defineOperation({
  operation: 'item-delegation',
  request: z.object({ ...requestBase, operation: z.literal('item-delegation'), project_id: itemScopeSchema, item_key: itemKeySchema, delegation: itemDelegationSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, delegationId: delegationIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemDelegation(config, { projectId: packet.project_id, itemKey: packet.item_key, delegation: packet.delegation, source: packet.source, sourceEventId: id }),
});

// 未解決に並べる選択肢。optionsは変更後の並びの全体（2〜4個。名前・良い点・気になる点）で、nullは選択肢を外す依頼。決めるときはitem-resolutionのchosenで送る。
export const itemOptions = defineOperation({
  operation: 'item-options',
  request: z.object({ ...requestBase, operation: z.literal('item-options'), project_id: projectIdSchema, item_key: itemKeySchema, options: itemOptionListSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, itemKey: digest, optionsId: optionsIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setItemOptions(config, { projectId: packet.project_id, itemKey: packet.item_key, options: packet.options, source: packet.source, sourceEventId: id }),
});

// ほぼ同じ行としてまとめた行（方針の候補を含む）を分けて、元の欄へ戻す（item-folds.ts）。project_idは置き場（プロジェクト・_unassigned・_policies）、
// item_keyはまとめた行のキー（項目一覧のfoldsのkey、方針の候補は候補ID）。行が既にまとめから外れていても受け付ける。
export const itemUnfold = defineOperation({
  operation: 'item-unfold',
  request: z.object({ ...requestBase, operation: z.literal('item-unfold'), project_id: foldScopeSchema, item_key: foldKeySchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ scope: foldScopeSchema, key: foldKeySchema, unfoldId: unfoldIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => unfoldItem(config, { scope: packet.project_id, key: packet.item_key, text: packet.text.slice(0, 4000), source: packet.source, sourceEventId: id }),
});

// 決めたことの答え合わせに答える（item-decision-checks）。resolution_idは答え合わせの日を付けた解決の記録。
// outcomeはgood（よかった）・bad（まずかった）・unsure（まだ分からない）。unsureのときだけcheck_on（次に確かめる日）を付ける。noteはひとこと（任意）。
// 「まずかった」で元の問いを未解決へ戻すときは、別にitem-resolutionのreopenを送る。
export const itemDecisionCheck = defineOperation({
  operation: 'item-decision-check',
  request: z.object({ ...requestBase, operation: z.literal('item-decision-check'), project_id: projectIdSchema, item_key: itemKeySchema, resolution_id: z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/), outcome: decisionCheckOutcomeSchema, note: decisionCheckNoteSchema.optional(), check_on: scheduleDateSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => (v.outcome === 'unsure') === (v.check_on !== undefined), '「まだ分からない」のときだけ、次に確かめる日を指定します'),
  result: z.object({ projectId: projectIdSchema, itemKey: digest, resolutionId: z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/), decisionCheckId: decisionCheckIdSchema, outcome: decisionCheckOutcomeSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => answerDecisionCheck(config, { projectId: packet.project_id, itemKey: packet.item_key, resolutionId: packet.resolution_id, outcome: packet.outcome, ...(packet.note !== undefined ? { note: packet.note } : {}), ...(packet.check_on !== undefined ? { checkOn: packet.check_on } : {}), source: packet.source, sourceEventId: id }),
});

// 任されたAIからの質問（item-questions）。MCPのcontexthub_ask_ownerが書く。本人の確認を経ない依頼なので、confirmedは持たない。
// 受け付けるのは「AIに任せる」の印のある項目だけで、項目の状態・期日・印は変えない。
export const itemQuestion = defineOperation({
  operation: 'item-question',
  request: z.object({ ...requestBase, operation: z.literal('item-question'), project_id: itemScopeSchema, item_key: itemKeySchema, question: questionTextSchema, choices: questionChoicesSchema.optional(), tool: questionBySchema.optional(), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, questionId: questionIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => askItemQuestion(config, { projectId: packet.project_id, itemKey: packet.item_key, question: packet.question, ...(packet.choices ? { choices: packet.choices } : {}), ...(packet.tool !== undefined ? { by: packet.tool } : {}), source: packet.source, sourceEventId: id }),
});

// AIからの質問に本人が答える（answer。答えは本文）か、質問を取り下げる（dismiss。本文は空）。question_idは項目一覧のquestionのask_id。
export const itemAnswer = defineOperation({
  operation: 'item-answer',
  request: z.object({ ...requestBase, operation: z.literal('item-answer'), project_id: itemScopeSchema, item_key: itemKeySchema, question_id: questionIdSchema, action: z.enum(['answer', 'dismiss']), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: itemScopeSchema, itemKey: digest, questionId: questionIdSchema, state: z.enum(['answered', 'dismissed']), deduped: z.boolean() }).strict(),
  checkText(text, packet) {
    // 答えの上限・使えない文字は、受け付ける前にここで断る（記録の段階で断ると、理由のない失敗として再試行し続けるため）。
    if (packet.action === 'answer') parseQuestionAnswer(text);
    else if (text.trim() !== '') throw new Error('質問を取り下げる依頼に本文は指定できません');
  },
  run: ({ config, id, packet }) => answerItemQuestion(config, { projectId: packet.project_id, itemKey: packet.item_key, questionId: packet.question_id, answer: packet.action === 'answer' ? packet.text : null, source: packet.source, sourceEventId: id }),
});

// 決めたことの一覧（decisions）へ入れる・外す、または、前に決めた問いと似ている今の未解決に返事をする。resolution_idは決めた解決の記録。
// actionはinclude（入れる）・exclude（外す）・revisit（考え直す）・different（別の問い）。似た未解決への返事のときだけitem_key（その未解決）を付ける。
// 「前の結論のまま」で解決にするときは、似た未解決のitem-resolutionを送る。
export const itemDecisionMark = defineOperation({
  operation: 'item-decision-mark',
  request: z.object({ ...requestBase, operation: z.literal('item-decision-mark'), project_id: projectIdSchema, resolution_id: decisionResolutionIdSchema, action: decisionMarkActionSchema, item_key: itemKeySchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => decisionMarkNeedsItem(v.action) === (v.item_key !== undefined), '似た未解決への返事だけ、項目を指定します'),
  result: z.object({ projectId: projectIdSchema, resolutionId: decisionResolutionIdSchema, action: decisionMarkActionSchema, decisionMarkId: decisionMarkIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setDecisionMark(config, { projectId: packet.project_id, resolutionId: packet.resolution_id, action: packet.action, ...(packet.item_key !== undefined ? { itemKey: packet.item_key } : {}), source: packet.source, sourceEventId: id }),
});

// AIの候補を「やらない」と断る（decline）・断った候補を戻す（restore）。1件ずつでも、まとめてでも1つの依頼で送る。
// item_keyは、断るときは項目一覧のproposals・itemsのkey、戻すときはdeclinedのkey。当てはまらない候補は飛ばし、結果のskippedに理由を示す。
export const candidateDecline = defineOperation({
  operation: 'candidate-decline',
  request: z.object({ ...requestBase, operation: z.literal('candidate-decline'), action: z.enum(candidateDeclineActions), candidates: candidateTargetsSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ action: z.enum(candidateDeclineActions), declineId: candidateDeclineIdSchema, candidates: z.array(candidateTargetSchema), skipped: z.array(candidateTargetSchema.extend({ cause: z.enum(candidateSkipCauses) }).strict()), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => declineCandidates(config, { action: packet.action, candidates: packet.candidates, source: packet.source, sourceEventId: id }),
});
