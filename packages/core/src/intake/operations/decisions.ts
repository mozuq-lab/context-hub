import { z } from 'zod';
import { approve, reject } from '../../approvals.js';
import { decideProject, PROJECT_COVERS_MAX } from '../../project-proposals.js';
import { projectIdSchema } from '../../projects.js';
import { adoptionTargetSchema } from '../../knowledge-scope.js';
import { retireKnowledge } from '../../knowledge-retirement.js';
import { keepPolicy, policyReviewIdSchema } from '../../policy-reviews.js';
import { defineOperation } from '../operation.js';
import { digest, notDoingField, outcomeField, requestBase } from '../fields.js';

// プロジェクトの案の採用・却下。
// cover_idsは、同じ対象の案として同じ判断にまとめる確認待ちの案。cover_hashesは同じ順で、本人が確認した内容のハッシュ。本体が同じ組の案かを検証する。
const projectDecisionRequest = <const Name extends 'project-approve' | 'project-reject'>(operation: Name) =>
  z.object({ ...requestBase, operation: z.literal(operation), candidate_id: z.string().regex(/^PCAN-[0-9A-HJKMNP-TV-Z]{26}$/), candidate_hash: digest, confirmation_token: digest, cover_ids: z.array(z.string().regex(/^PCAN-[0-9A-HJKMNP-TV-Z]{26}$/)).min(1).max(PROJECT_COVERS_MAX).optional(), cover_hashes: z.array(digest).min(1).max(PROJECT_COVERS_MAX).optional(), outcome: outcomeField.optional(), not_doing: notDoingField.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => v.outcome === undefined || v.operation === 'project-approve', '望む結果は採用のときだけ送ります')
    .refine(v => v.not_doing === undefined || v.operation === 'project-approve', 'やらないことは採用のときだけ送ります')
    .refine(v => (v.cover_ids?.length ?? 0) === (v.cover_hashes?.length ?? 0), 'まとめる案のIDとハッシュの数が一致しません');
const projectDecisionResult = z.object({ candidateId: z.string().regex(/^PCAN-[0-9A-HJKMNP-TV-Z]{26}$/), projectId: z.string().regex(/^project-[0-9a-hjkmnp-tv-z]{26}$/), decisionId: z.string().regex(/^PAPR-[0-9A-HJKMNP-TV-Z]{26}$/), deduped: z.boolean() }).strict();
const decideProjectFrom = (action: 'approve' | 'reject') => ({ config, id, packet }: { config: Parameters<typeof decideProject>[0]; id: string; packet: z.output<ReturnType<typeof projectDecisionRequest>> }) =>
  decideProject(config, { candidateId: packet.candidate_id, expectedHash: packet.candidate_hash, confirmationToken: packet.confirmation_token, confirmed: packet.confirmed, action, source: packet.source, sourceEventId: id, ...(packet.cover_ids ? { covers: packet.cover_ids.map((candidateId, i) => ({ candidateId, expectedHash: packet.cover_hashes![i]! })) } : {}), ...(packet.outcome !== undefined ? { outcome: packet.outcome } : {}), ...(packet.not_doing !== undefined ? { notDoing: packet.not_doing } : {}) });

export const projectApprove = defineOperation({
  operation: 'project-approve',
  request: projectDecisionRequest('project-approve'),
  result: projectDecisionResult,
  run: decideProjectFrom('approve'),
});

export const projectReject = defineOperation({
  operation: 'project-reject',
  request: projectDecisionRequest('project-reject'),
  result: projectDecisionResult,
  run: decideProjectFrom('reject'),
});

// 知識・判断・好みの候補の採用・却下。採用は全体（global）か、1つのプロジェクト（ハッシュは本人が確認した時点のproject.md）に効かせる。
const knowledgeBase = { ...requestBase, candidate_id: z.string().regex(/^CAN-[0-9A-HJKMNP-TV-Z]{26}$/), candidate_hash: digest, confirmed: z.literal(true), text: z.string() };
/** 候補の判断の結果。採用はknowledgeIdを持ち、却下は持たない。 */
const knowledgeDecisionResult = z.object({ candidateId: z.string().regex(/^CAN-[0-9A-HJKMNP-TV-Z]{26}$/), approvalId: z.string().regex(/^APR-[0-9A-HJKMNP-TV-Z]{26}$/), knowledgeId: z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/).optional(), adoptedTarget: adoptionTargetSchema.optional(), deduped: z.boolean() }).strict();

export const knowledgeApprove = defineOperation({
  operation: 'knowledge-approve',
  request: z.union([
    z.object({ ...knowledgeBase, operation: z.literal('knowledge-approve'), scope: z.literal('global') }).strict(),
    z.object({ ...knowledgeBase, operation: z.literal('knowledge-approve'), scope: z.literal('project'), project_id: projectIdSchema, project_hash: digest }).strict(),
  ]),
  result: knowledgeDecisionResult.refine(r => 'knowledgeId' in r),
  run: ({ config, packet }) => approve(config, packet.candidate_id, packet.candidate_hash, packet.scope === 'global' ? { scope: 'global' } : { scope: 'project', projectId: packet.project_id, projectHash: packet.project_hash }),
});

export const knowledgeReject = defineOperation({
  operation: 'knowledge-reject',
  request: z.object({ ...knowledgeBase, operation: z.literal('knowledge-reject') }).strict(),
  result: knowledgeDecisionResult.refine(r => !('knowledgeId' in r)),
  run: ({ config, packet }) => reject(config, packet.candidate_id, packet.candidate_hash),
});

// 採用済みの知識の取り下げ。ハッシュは本人が確認した時点の知識のファイルのもの。
export const knowledgeRetire = defineOperation({
  operation: 'knowledge-retire',
  request: z.object({ ...requestBase, operation: z.literal('knowledge-retire'), target_id: z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/), target_hash: digest, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ knowledgeId: z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/), retirementId: z.string().regex(/^KRET-[0-9A-HJKMNP-TV-Z]{26}$/), deduped: z.boolean() }).strict(),
  run: ({ config, packet }) => retireKnowledge(config, packet.target_id, packet.target_hash),
});

// 採用した方針を本人が「まだ有効」と確かめた。ハッシュは確かめた時点の知識のファイルのもの。
export const policyKeep = defineOperation({
  operation: 'policy-keep',
  request: z.object({ ...requestBase, operation: z.literal('policy-keep'), knowledge_id: z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/), knowledge_hash: digest, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ knowledgeId: z.string().regex(/^KNW-[0-9A-HJKMNP-TV-Z]{26}$/), reviewId: policyReviewIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => keepPolicy(config, { knowledgeId: packet.knowledge_id, expectedHash: packet.knowledge_hash, source: packet.source, sourceEventId: id, reviewedAt: new Date(packet.occurred_at).toISOString() }),
});
