import { z } from 'zod';
import { inputIdSchema } from '../../capture.js';
import { actionTextSchema } from '../../actions.js';
import { itemKeySchema } from '../../item-resolutions.js';
import { projectIdSchema } from '../../projects.js';
import { checkStatusNote, projectStatusSchema, setProjectStatus } from '../../project-status.js';
import { PROJECT_TERMS_MAX, PROJECT_TERM_CHARS, PROJECT_TITLE_CHARS, setProjectDefinition } from '../../project-definition.js';
import { createProject, newProjectIdSchema, projectCreateFieldsSchema, projectCreationIdSchema } from '../../project-creations.js';
import { mergeProjects, projectMergeActions, projectMergeIdSchema, unmergeProject } from '../../project-merges.js';
import { setProjectArea } from '../../project-areas.js';
import { areaSchema } from '../../areas.js';
import { MILESTONES_MAX, milestoneIdSchema, milestoneNoteSchema, milestoneTitleSchema, milestonesRecordIdSchema, setProjectMilestones } from '../../project-milestones.js';
import { scheduleDateSchema } from '../../item-schedules.js';
import { METRICS_MAX, metricDirections, metricIdSchema, metricNameSchema, metricNoteSchema, metricNumberSchema, metricUnitSchema, metricValueIdSchema, metricsRecordIdSchema, setMetricValue, setProjectMetrics } from '../../project-metrics.js';
import { CONCERNS_MAX, concernIdSchema, concernOutcomes, concernPrepSchema, concernSignSchema, concernTextSchema, concernWeights, concernsRecordIdSchema, setProjectConcerns } from '../../project-concerns.js';
import { GOALS_MAX, GOAL_SPAN_DAYS_MAX, goalDoneWhenSchema, goalIdSchema, goalNoteSchema, goalOutcomes, goalProjectIdsSchema, goalSpanDays, goalTitleSchema, goalsRecordIdSchema, setGoals } from '../../goals.js';
import { parseProjectCurrent, projectCurrentIdSchema, setProjectCurrent } from '../../project-current.js';
import { dismissKeywordHint, keywordHintDismissalIdSchema, keywordHintTermSchema } from '../../project-keyword-hints.js';
import { defineOperation } from '../operation.js';
import { digest, notDoingField, outcomeField, requestBase } from '../fields.js';

// プロジェクトの状態・定義・作成・統合・領域・節目・数字・懸念。ハッシュは本人が確認した時点のproject.mdのもの。

// 本文は締めのひとこと（任意。休止・完了にするときだけ。空なら付けない）。対応前の本体は本文のある依頼を断るため、端末はintake-features.jsonのproject_status_noteを見て送る。
// resume_onは再開を考える日（任意。休止にするときだけ）。端末はintake-features.jsonのproject_resumeを見て送る。
export const projectStatus = defineOperation({
  operation: 'project-status',
  request: z.object({ ...requestBase, operation: z.literal('project-status'), project_id: projectIdSchema, project_hash: digest, status: projectStatusSchema, resume_on: scheduleDateSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => v.resume_on === undefined || v.status === 'paused', '再開を考える日は、休止にするときだけ指定します'),
  result: z.object({ projectId: projectIdSchema, status: projectStatusSchema, changeId: z.string().regex(/^PST-[0-9A-HJKMNP-TV-Z]{26}$/), deduped: z.boolean() }).strict(),
  // 上限・使えない文字・進行中へ戻す依頼のひとことは、受け付ける前にここで断る（記録の段階で断ると、理由のない失敗として再試行し続けるため）。
  checkText: (text, packet) => { checkStatusNote(text, packet.status); },
  run: ({ config, id, packet }) => setProjectStatus(config, { projectId: packet.project_id, status: packet.status, expectedHash: packet.project_hash, source: packet.source, sourceEventId: id, note: packet.text, ...(packet.resume_on !== undefined ? { resumeOn: packet.resume_on, decidedAt: packet.occurred_at } : {}) }),
});

// 名前・別名・キーワードは変更後の全体を送る。上限と重複の整理は本体が検証する。
// 望む結果は任意。送らなければ今の望む結果を保ち（対応していない版のアプリの依頼で消さない）、空文字なら外す。
// やらないこと（not_doing）も任意。送らなければ今の行を保ち、空の一覧なら外す。
export const projectDefinition = defineOperation({
  operation: 'project-definition',
  request: z.object({ ...requestBase, operation: z.literal('project-definition'), project_id: projectIdSchema, project_hash: digest, title: z.string().max(PROJECT_TITLE_CHARS), aliases: z.array(z.string().max(PROJECT_TERM_CHARS)).max(PROJECT_TERMS_MAX), keywords: z.array(z.string().max(PROJECT_TERM_CHARS)).max(PROJECT_TERMS_MAX), outcome: outcomeField.optional(), not_doing: notDoingField.optional(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, changeId: z.string().regex(/^PDEF-[0-9A-HJKMNP-TV-Z]{26}$/), deduped: z.boolean(), changed: z.array(z.enum(['title', 'aliases', 'keywords', 'outcome', 'not_doing'])) }).strict(),
  run: ({ config, id, packet }) => setProjectDefinition(config, { projectId: packet.project_id, expectedHash: packet.project_hash, title: packet.title, aliases: packet.aliases, keywords: packet.keywords, ...(packet.outcome !== undefined ? { outcome: packet.outcome } : {}), ...(packet.not_doing !== undefined ? { notDoing: packet.not_doing } : {}), source: packet.source, sourceEventId: id }),
});

// 本文は任意の最初のメモ。空なら作成だけを行う。areaは本人が選んだ領域（任意）。
// action_textは最初の次の一手（作ったプロジェクトに本人が追加した行動として載せる。1行・200文字以内）。
// action_from_input・action_from_text・任意のaction_from_keyは、引き取る元の行（プロジェクト未定などの行。captureの行動のmetaと同じ）で、action_textと一緒にだけ送る。
export const projectCreate = defineOperation({
  operation: 'project-create',
  request: z.object({ ...requestBase, operation: z.literal('project-create'), project_id: newProjectIdSchema, title: z.string(), aliases: z.array(z.string()), keywords: z.array(z.string()), outcome: outcomeField.optional(), not_doing: notDoingField.optional(), area: areaSchema.optional(), action_text: actionTextSchema.optional(), action_from_input: inputIdSchema.optional(), action_from_text: z.string().min(1).max(2000).optional(), action_from_key: itemKeySchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .superRefine((value, ctx) => { const result = projectCreateFieldsSchema.safeParse({ title: value.title, aliases: value.aliases, keywords: value.keywords }); if (!result.success) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'プロジェクトの名前・別名・キーワードが不正です' }); })
    .refine(v => (v.action_from_input === undefined) === (v.action_from_text === undefined) && (v.action_from_key === undefined || v.action_from_input !== undefined), '元の行は、入力IDと本文の組で指定します').refine(v => v.action_text !== undefined || v.action_from_input === undefined, '元の行は、最初の次の一手と一緒に指定します'),
  result: z.object({ projectId: newProjectIdSchema, creationId: projectCreationIdSchema, firstMemoInputId: inputIdSchema.optional(), firstActionInputId: inputIdSchema.optional(), deduped: z.boolean() }).strict(),
  checkText: (text, _packet, max) => { if (text.length > max) throw new Error('最初のメモが文字数上限を超えています'); },
  run: ({ config, id, packet }) => createProject(config, { projectId: packet.project_id, title: packet.title, aliases: packet.aliases, keywords: packet.keywords, ...(packet.outcome !== undefined ? { outcome: packet.outcome } : {}), ...(packet.not_doing !== undefined ? { notDoing: packet.not_doing } : {}), ...(packet.area !== undefined ? { area: packet.area } : {}), firstMemo: packet.text, ...(packet.action_text !== undefined ? { firstAction: { text: packet.action_text, ...(packet.action_from_input !== undefined && packet.action_from_text !== undefined ? { from: { inputId: packet.action_from_input, text: packet.action_from_text, ...(packet.action_from_key !== undefined ? { key: packet.action_from_key } : {}) } } : {}) } } : {}), occurredAt: packet.occurred_at, source: packet.source, sourceEventId: id }),
});

// 統合元（project_id）を統合先（into_id）へまとめる、またはその統合を取り消す。ハッシュは確認した時点の2つのproject.mdのもの。
const projectMergeRequest = <const Name extends 'project-merge' | 'project-unmerge'>(operation: Name) =>
  z.object({ ...requestBase, operation: z.literal(operation), project_id: projectIdSchema, project_hash: digest, into_id: projectIdSchema, into_hash: digest, confirmed: z.literal(true), text: z.string() }).strict();
/** 統合・取り消しの結果。actionは依頼の操作と一致する（統合はmerge、取り消しはunmerge）。 */
const projectMergeResult = (action: (typeof projectMergeActions)[number]) => z.object({ fromId: projectIdSchema, intoId: projectIdSchema, action: z.enum(projectMergeActions), mergeId: projectMergeIdSchema, aliases: z.array(z.string()), keywords: z.array(z.string()), deduped: z.boolean() }).strict().refine(r => r.action === action);

export const projectMerge = defineOperation({
  operation: 'project-merge',
  request: projectMergeRequest('project-merge'),
  result: projectMergeResult('merge'),
  run: ({ config, id, packet }) => mergeProjects(config, { fromId: packet.project_id, intoId: packet.into_id, fromHash: packet.project_hash, intoHash: packet.into_hash, source: packet.source, sourceEventId: id }),
});

export const projectUnmerge = defineOperation({
  operation: 'project-unmerge',
  request: projectMergeRequest('project-unmerge'),
  result: projectMergeResult('unmerge'),
  run: ({ config, id, packet }) => unmergeProject(config, { fromId: packet.project_id, intoId: packet.into_id, fromHash: packet.project_hash, intoHash: packet.into_hash, source: packet.source, sourceEventId: id }),
});

// プロジェクトの領域。areaは変更後の領域で、nullは外す依頼。
export const projectArea = defineOperation({
  operation: 'project-area',
  request: z.object({ ...requestBase, operation: z.literal('project-area'), project_id: projectIdSchema, project_hash: digest, area: areaSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, area: areaSchema.nullable(), areaChangeId: z.string().regex(/^PAREA-[0-9A-HJKMNP-TV-Z]{26}$/), deduped: z.boolean() }).strict(),
  async run({ config, id, packet }) {
    const changed = await setProjectArea(config, { projectId: packet.project_id, area: packet.area, expectedHash: packet.project_hash, source: packet.source, sourceEventId: id });
    return { projectId: changed.projectId, area: changed.area, areaChangeId: changed.changeId, deduped: changed.deduped };
  },
});

// プロジェクトの節目。milestonesは変更後の並びの全体（空はすべて外す）。idは今ある節目で、省くと新しい節目。
// baseは本人が確かめた時点の節目の記録のID（記録がなければnull）で、今の記録と違えば受け付けない（別の端末の変更を上書きしないため）。
export const projectMilestones = defineOperation({
  operation: 'project-milestones',
  request: z.object({
    ...requestBase, operation: z.literal('project-milestones'), project_id: projectIdSchema, base: milestonesRecordIdSchema.nullable(),
    milestones: z.array(z.object({ id: milestoneIdSchema.optional(), title: milestoneTitleSchema, target: scheduleDateSchema.nullable().optional(), passed_on: scheduleDateSchema.nullable().optional(), note: milestoneNoteSchema.nullable().optional() }).strict()).max(MILESTONES_MAX),
    confirmed: z.literal(true), text: z.string(),
  }).strict()
    .refine(v => v.milestones.every(m => (m.note ?? null) === null || (m.passed_on ?? null) !== null), 'ひとことは越えた節目にだけ付けられます')
    .refine(v => { const ids = v.milestones.flatMap(m => m.id === undefined ? [] : [m.id]); return new Set(ids).size === ids.length; }, '同じ節目を2回指定しています'),
  result: z.object({ projectId: projectIdSchema, milestonesId: milestonesRecordIdSchema, milestoneIds: z.array(milestoneIdSchema), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setProjectMilestones(config, {
    projectId: packet.project_id, base: packet.base, source: packet.source, sourceEventId: id,
    milestones: packet.milestones.map(m => ({ ...(m.id !== undefined ? { id: m.id } : {}), title: m.title, target: m.target ?? null, passedOn: m.passed_on ?? null, note: m.note ?? null })),
  }),
});

// プロジェクトで追っている数字。metricsは変更後の並びの全体（空はすべて外す）。idは今ある数字で、省くと新しい数字。
// baseは本人が確かめた時点の数字の記録のID（記録がなければnull）で、今の記録と違えば受け付けない（別の端末の変更を上書きしないため）。
export const projectMetrics = defineOperation({
  operation: 'project-metrics',
  request: z.object({
    ...requestBase, operation: z.literal('project-metrics'), project_id: projectIdSchema, base: metricsRecordIdSchema.nullable(),
    metrics: z.array(z.object({ id: metricIdSchema.optional(), name: metricNameSchema, unit: metricUnitSchema.nullable().optional(), direction: z.enum(metricDirections), target: metricNumberSchema.nullable().optional(), target_on: scheduleDateSchema.nullable().optional() }).strict()).max(METRICS_MAX),
    confirmed: z.literal(true), text: z.string(),
  }).strict()
    .refine(v => v.metrics.every(m => (m.target_on ?? null) === null || (m.target ?? null) !== null), '目標日には目標値が必要です')
    .refine(v => { const ids = v.metrics.flatMap(m => m.id === undefined ? [] : [m.id]); return new Set(ids).size === ids.length; }, '同じ数字を2回指定しています'),
  result: z.object({ projectId: projectIdSchema, metricsId: metricsRecordIdSchema, metricIds: z.array(metricIdSchema), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setProjectMetrics(config, {
    projectId: packet.project_id, base: packet.base, source: packet.source, sourceEventId: id,
    metrics: packet.metrics.map(m => ({ ...(m.id !== undefined ? { id: m.id } : {}), name: m.name, unit: m.unit ?? null, direction: m.direction, target: m.target ?? null, targetOn: m.target_on ?? null })),
  }),
});

// 数字の値の記録。onは値の日付（今日まで）、valueがnullならその日の値を取り消す。noteは値に添えるひとこと（任意）。
export const metricValue = defineOperation({
  operation: 'metric-value',
  request: z.object({
    ...requestBase, operation: z.literal('metric-value'), project_id: projectIdSchema, metric: metricIdSchema, on: scheduleDateSchema,
    value: metricNumberSchema.nullable(), note: metricNoteSchema.optional(), confirmed: z.literal(true), text: z.string(),
  }).strict().refine(v => v.value !== null || v.note === undefined, 'ひとことは値にだけ付けられます'),
  result: z.object({ projectId: projectIdSchema, metric: metricIdSchema, valueId: metricValueIdSchema, on: scheduleDateSchema, value: z.number().nullable(), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setMetricValue(config, { projectId: packet.project_id, metric: packet.metric, on: packet.on, value: packet.value, ...(packet.note !== undefined ? { note: packet.note } : {}), source: packet.source, sourceEventId: id }),
});

// プロジェクトの懸念。concernsは変更後の見張っている並びの全体（空はすべて外す）。idは今ある懸念で、省くと新しい懸念。reviewedは「まだある」と見直したこと。
// closedは見直しで閉じる懸念（起きた・もう心配ない）で、concernsには含めない。置いた日・見直した日・閉じた日はoccurred_atの日（1日の区切りで数える）。
// baseは本人が確かめた時点の懸念の記録のID（記録がなければnull）で、今の記録と違えば受け付けない（別の端末の変更を上書きしないため）。
export const projectConcerns = defineOperation({
  operation: 'project-concerns',
  request: z.object({
    ...requestBase, operation: z.literal('project-concerns'), project_id: projectIdSchema, base: concernsRecordIdSchema.nullable(),
    concerns: z.array(z.object({ id: concernIdSchema.optional(), text: concernTextSchema, sign: concernSignSchema.nullable().optional(), prep: concernPrepSchema.nullable().optional(), weight: z.enum(concernWeights), review_on: scheduleDateSchema.nullable().optional(), reviewed: z.boolean().optional() }).strict()).max(CONCERNS_MAX),
    closed: z.array(z.object({ id: concernIdSchema, outcome: z.enum(concernOutcomes) }).strict()).max(CONCERNS_MAX).optional(),
    confirmed: z.literal(true), text: z.string(),
  }).strict()
    .refine(v => v.concerns.every(c => !c.reviewed || c.id !== undefined), '見直せるのは今ある懸念だけです')
    .refine(v => { const ids = [...v.concerns.flatMap(c => c.id === undefined ? [] : [c.id]), ...(v.closed ?? []).map(c => c.id)]; return new Set(ids).size === ids.length; }, '同じ懸念を2回指定しています'),
  result: z.object({ projectId: projectIdSchema, concernsId: concernsRecordIdSchema, concernIds: z.array(concernIdSchema), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setProjectConcerns(config, {
    projectId: packet.project_id, base: packet.base, source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at,
    concerns: packet.concerns.map(c => ({ ...(c.id !== undefined ? { id: c.id } : {}), text: c.text, sign: c.sign ?? null, prep: c.prep ?? null, weight: c.weight, reviewOn: c.review_on ?? null, ...(c.reviewed ? { reviewed: true } : {}) })),
    ...(packet.closed?.length ? { closed: packet.closed } : {}),
  }),
});

// 期間のある目標。goalsは変更後の目標の並びの全体（空はすべて外す）。idは今ある目標で、省くと新しい目標。project_idsは結ぶプロジェクト（新しく結べるのは進行中のものだけ）。
// closedは閉じる目標（達成・やめる。ひとことは任意）で、goalsには含めない。置いた日・閉じた日はoccurred_atの日（1日の区切りで数える）。
// baseは本人が確かめた時点の目標の記録のID（記録がなければnull）で、今の記録と違えば受け付けない（別の端末の変更を上書きしないため）。
export const goals = defineOperation({
  operation: 'goals',
  request: z.object({
    ...requestBase, operation: z.literal('goals'), base: goalsRecordIdSchema.nullable(),
    goals: z.array(z.object({ id: goalIdSchema.optional(), title: goalTitleSchema, done_when: goalDoneWhenSchema.nullable().optional(), start: scheduleDateSchema, end: scheduleDateSchema, project_ids: goalProjectIdsSchema }).strict()
      .refine(g => g.start <= g.end && goalSpanDays(g.start, g.end) <= GOAL_SPAN_DAYS_MAX, `期間は開始日から終了日までにし、${GOAL_SPAN_DAYS_MAX}日以内にしてください`)).max(GOALS_MAX),
    closed: z.array(z.object({ id: goalIdSchema, outcome: z.enum(goalOutcomes), note: goalNoteSchema.nullable().optional() }).strict()).max(GOALS_MAX).optional(),
    confirmed: z.literal(true), text: z.string(),
  }).strict()
    .refine(v => { const ids = [...v.goals.flatMap(g => g.id === undefined ? [] : [g.id]), ...(v.closed ?? []).map(g => g.id)]; return new Set(ids).size === ids.length; }, '同じ目標を2回指定しています'),
  result: z.object({ goalsId: goalsRecordIdSchema, goalIds: z.array(goalIdSchema), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setGoals(config, {
    base: packet.base, source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at,
    goals: packet.goals.map(g => ({ ...(g.id !== undefined ? { id: g.id } : {}), title: g.title, doneWhen: g.done_when ?? null, start: g.start, end: g.end, projectIds: g.project_ids })),
    ...(packet.closed?.length ? { closed: packet.closed.map(c => ({ id: c.id, outcome: c.outcome, note: c.note ?? null })) } : {}),
  }),
});

// キーワードの候補（project-keyword-hints.json）の語を「候補にしない」。termは候補の語（書き方は問わず、NFKCと小文字で同じ語を同じとみなす）。
// 加えるときは定義の変更（project-definition）を使う。
export const keywordHintDismiss = defineOperation({
  operation: 'keyword-hint-dismiss',
  request: z.object({ ...requestBase, operation: z.literal('keyword-hint-dismiss'), project_id: projectIdSchema, term: keywordHintTermSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, term: z.string(), dismissalId: keywordHintDismissalIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => dismissKeywordHint(config, { projectId: packet.project_id, term: packet.term, source: packet.source, sourceEventId: id }),
});

// 本文は本人の言葉で書いた現在地（1〜3行・1行100文字以内）。空なら書いた現在地を下げる。baseは確かめた、今載っている記録のID（まだなければnull）。
// 書いた日時（occurred_at）を日付としてNOWの現在地に載せる。端末はintake-features.jsonのproject_currentを見て送る。
export const projectCurrent = defineOperation({
  operation: 'project-current',
  request: z.object({ ...requestBase, operation: z.literal('project-current'), project_id: projectIdSchema, base: projectCurrentIdSchema.nullable(), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ projectId: projectIdSchema, currentId: projectCurrentIdSchema, cleared: z.boolean(), deduped: z.boolean() }).strict(),
  // 上限・使えない文字は、受け付ける前にここで断る（締めのひとことと同じ）。
  checkText: text => { parseProjectCurrent(text); },
  run: ({ config, id, packet }) => setProjectCurrent(config, { projectId: packet.project_id, base: packet.base, text: packet.text, writtenAt: packet.occurred_at, source: packet.source, sourceEventId: id }),
});
