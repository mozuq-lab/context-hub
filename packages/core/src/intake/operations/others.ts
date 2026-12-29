import { z } from 'zod';
import { inputIdSchema } from '../../capture.js';
import { projectIdSchema } from '../../projects.js';
import { dismissGitDraft } from '../../git-drafts.js';
import { conflictResolutionIdSchema, resolvableTargetSchema, resolveConflict } from '../../conflicts.js';
import { ASK_QUESTION_CHARS, askIdSchema, requestAnswer } from '../../ask.js';
import { cancelResearch, RESEARCH_QUESTION_CHARS, requestResearch, researchIdSchema } from '../../research.js';
import { parsePreferencesPayload, preferenceGroups, setClientPreferences } from '../../client-preferences.js';
import { PERSON_ALIASES_MAX, PERSON_NAME_CHARS, personActions, personChangeIdSchema, personIdSchema, setPerson } from '../../people.js';
import { answerIdSchema, answerUndoKinds, restoredCandidateSchema } from '../../answer-undos.js';
import { undoAnswer } from '../../answer-undo-actions.js';
import { itemScopeSchema } from '../../item-resolutions.js';
import { scheduleDateSchema } from '../../item-schedules.js';
import { defineOperation } from '../operation.js';
import { digest, requestBase } from '../fields.js';

// gitの下書き・生成物の競合・記録に聞く・アプリの好み・人の登録。

export const gitDraftDismiss = defineOperation({
  operation: 'git-draft-dismiss',
  request: z.object({ ...requestBase, operation: z.literal('git-draft-dismiss'), draft_id: z.string().regex(/^GDR-[0-9A-HJKMNP-TV-Z]{26}$/), draft_hash: digest, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ draftId: z.string().regex(/^GDR-[0-9A-HJKMNP-TV-Z]{26}$/), dismissed: z.literal(true), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => dismissGitDraft(config, { draftId: packet.draft_id, expectedHash: packet.draft_hash, source: packet.source, sourceEventId: id }),
});

export const conflictResolve = defineOperation({
  operation: 'conflict-resolve',
  request: z.object({ ...requestBase, operation: z.literal('conflict-resolve'), target: resolvableTargetSchema, target_hash: digest, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ target: resolvableTargetSchema, conflictResolutionId: conflictResolutionIdSchema, memoInputId: inputIdSchema.optional(), archived: z.number().int().min(0), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => resolveConflict(config, { target: packet.target, expectedHash: packet.target_hash, source: packet.source, sourceEventId: id }),
});

// 記録に聞く。本文が問い。projectを付けると、そのプロジェクトに帰属・関連する記録から答える。答えはcycleで作る。
export const ask = defineOperation({
  operation: 'ask',
  request: z.object({ ...requestBase, operation: z.literal('ask'), project: projectIdSchema.optional(), text: z.string() }).strict(),
  result: z.object({ askId: askIdSchema, deduped: z.boolean() }).strict(),
  checkText: text => { if (!text.trim() || text.length > ASK_QUESTION_CHARS) throw new Error(`問いは1〜${ASK_QUESTION_CHARS}文字にしてください`); },
  run: ({ config, id, packet }) => requestAnswer(config, { question: packet.text, ...(packet.project ? { project: packet.project } : {}), source: packet.source, sourceEventId: id, askedAt: new Date(packet.occurred_at).toISOString() }),
});

// アプリの好みを端末間でそろえる。本文が好みのJSON（変えたまとまりだけ）。
export const clientPreferences = defineOperation({
  operation: 'client-preferences',
  request: z.object({ ...requestBase, operation: z.literal('client-preferences'), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ applied: z.array(z.enum(preferenceGroups)), deduped: z.boolean() }).strict(),
  checkText: text => { parsePreferencesPayload(text); },
  run: ({ config, id, packet }) => setClientPreferences(config, { payload: parsePreferencesPayload(packet.text), source: packet.source, sourceEventId: id }),
});

// 人の登録（add）・名前と呼び名の変更（edit）・外す（remove）。変更と外すは、本人が確認したperson.mdのハッシュに結び付ける。
export const personDefinition = defineOperation({
  operation: 'person-definition',
  request: z.object({ ...requestBase, operation: z.literal('person-definition'), person_id: personIdSchema, action: z.enum(personActions), person_hash: digest.optional(), name: z.string().max(PERSON_NAME_CHARS).optional(), aliases: z.array(z.string().max(PERSON_NAME_CHARS)).max(PERSON_ALIASES_MAX).optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => v.action === 'add' ? v.person_hash === undefined && v.name !== undefined : v.person_hash !== undefined && (v.action === 'edit' ? v.name !== undefined && v.aliases !== undefined : v.name === undefined && v.aliases === undefined), '人の定義の依頼の項目が操作と合いません'),
  result: z.object({ personId: personIdSchema, action: z.enum(personActions), changeId: personChangeIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setPerson(config, { personId: packet.person_id, action: packet.action, ...(packet.name !== undefined ? { name: packet.name } : {}), ...(packet.aliases !== undefined ? { aliases: packet.aliases } : {}), ...(packet.person_hash ? { expectedHash: packet.person_hash } : {}), source: packet.source, sourceEventId: id }),
});

// 調べてまとめる。本文が調べること。projectを付けると、そのプロジェクトに帰属・関連する記録を渡す。recordsがfalseなら記録を渡さない。調べるのはcycle。
export const research = defineOperation({
  operation: 'research',
  request: z.object({ ...requestBase, operation: z.literal('research'), project: projectIdSchema.optional(), records: z.boolean().optional(), text: z.string() }).strict(),
  result: z.object({ researchId: researchIdSchema, deduped: z.boolean() }).strict(),
  checkText: text => { if (!text.trim() || text.length > RESEARCH_QUESTION_CHARS) throw new Error(`調べることは1〜${RESEARCH_QUESTION_CHARS}文字にしてください`); },
  run: ({ config, id, packet }) => requestResearch(config, { question: packet.text, ...(packet.project ? { project: packet.project } : {}), ...(packet.records === false ? { useRecords: false } : {}), source: packet.source, sourceEventId: id, askedAt: new Date(packet.occurred_at).toISOString() }),
});

// 反映されたあとの答えを取り消す。answer_idは、答えの受領記録にある記録ID（approvalId・decisionId・dismissalId・occurrenceId・decisionCheckId）。種類はIDの頭文字で決まる。
export const answerUndo = defineOperation({
  operation: 'answer-undo',
  request: z.object({ ...requestBase, operation: z.literal('answer-undo'), answer_id: answerIdSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ answerId: answerIdSchema, kind: z.enum(answerUndoKinds), deduped: z.boolean(), projectId: itemScopeSchema.optional(), itemKey: digest.optional(), due: scheduleDateSchema.optional(), candidates: z.array(restoredCandidateSchema).optional() }).strict(),
  run: ({ config, id, packet }) => undoAnswer(config, { answerId: packet.answer_id, source: packet.source, sourceEventId: id }),
});

// 調べてまとめるの調べ待ちの依頼を取り消す（メモから頼んだつもりのない依頼を止める）。調べ始めた・調べ終えた依頼は理由付きで断る。
export const researchCancel = defineOperation({
  operation: 'research-cancel',
  request: z.object({ ...requestBase, operation: z.literal('research-cancel'), research_id: researchIdSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ researchId: researchIdSchema, cancelled: z.literal(true), deduped: z.boolean() }).strict(),
  run: ({ config, packet }) => cancelResearch(config, { researchId: packet.research_id }),
});
