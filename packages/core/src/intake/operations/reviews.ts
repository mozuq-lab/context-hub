import { z } from 'zod';
import { projectIdSchema } from '../../projects.js';
import { scheduleDateSchema } from '../../item-schedules.js';
import { setSomedayReview, somedayReviewActions, somedayReviewIdSchema, somedayTargets } from '../../someday.js';
import { setWeeklyReview, weeklyReviewIdSchema } from '../../weekly-review.js';
import { dayCloseActions, dayCloseIdSchema, dayNoteSchema, normalizeDayNote, setDayClose } from '../../day-closes.js';
import { normalizePeriodNote, periodNoteIdSchema, periodNoteTextSchema, periodSchema, setPeriodNote } from '../../period-review.js';
import { ideaIdSchema, ideaLinkActionSchema, ideaLinkIdSchema, setIdeaLink } from '../../idea-links.js';
import { setInsightReaction } from '../../insights.js';
import { insightItemKeySchema, insightReactionIdSchema, insightReactionValueSchema, insightRunIdSchema } from '../../insight-feedback.js';
import { defineOperation } from '../operation.js';
import { digest, requestBase } from '../fields.js';

// 見直し・振り返り（「いつかやる」・週次レビュー・1日の締め）と、アイデア・今週の気づきへの本人の判断。

// アイデアを「いつかやる」に置く・見直す・始めた／やめたとして外す、休止中のプロジェクトを見直した（keepだけ）。onは本人が判断した日。
// resume_onは、休止中のプロジェクトの次に再開を考える日（nullは外す。省くと日を決めない見直し）。端末はintake-features.jsonのproject_resumeを見て送る。
export const somedayReview = defineOperation({
  operation: 'someday-review',
  request: z.object({ ...requestBase, operation: z.literal('someday-review'), target: z.enum(somedayTargets), target_id: z.string(), action: z.enum(somedayReviewActions), on: scheduleDateSchema, resume_on: scheduleDateSchema.nullable().optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => (v.target === 'idea' ? ideaIdSchema : projectIdSchema).safeParse(v.target_id).success, '対象のIDが不正です').refine(v => v.target === 'idea' || v.action === 'keep', 'プロジェクトには「そのまま」だけを送ります')
    .refine(v => v.target === 'project' || v.resume_on === undefined, '再開を考える日は、休止中のプロジェクトにだけ付けられます'),
  result: z.object({ target: z.enum(somedayTargets), targetId: z.string(), action: z.enum(somedayReviewActions), reviewId: somedayReviewIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setSomedayReview(config, { target: packet.target, targetId: packet.target_id, action: packet.action, on: packet.on, ...(packet.resume_on !== undefined ? { resumeOn: packet.resume_on } : {}), source: packet.source, sourceEventId: id }),
});

// 本人が週次レビューを終えた（見直した）ことの報告。onは見直した日。AIの出力からは送らない。
export const weeklyReview = defineOperation({
  operation: 'weekly-review',
  request: z.object({ ...requestBase, operation: z.literal('weekly-review'), on: scheduleDateSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ weeklyReviewId: weeklyReviewIdSchema, on: scheduleDateSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setWeeklyReview(config, { on: packet.on, source: packet.source, sourceEventId: id }),
});

// 1日の締め。closeはonの日を締め、本文を明日へのひとこと（任意・空なら付けない）として残す。dismissは表示中のひとこと（close_idの締め）を消す（本文は空）。
export const dayClose = defineOperation({
  operation: 'day-close',
  request: z.object({ ...requestBase, operation: z.literal('day-close'), action: z.enum(['close', 'dismiss']), on: scheduleDateSchema.optional(), close_id: dayCloseIdSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict().refine(v => v.action === 'close' ? v.on !== undefined && v.close_id === undefined : v.on === undefined && v.close_id !== undefined, '締めには日付を、消すときは締めのIDを指定します'),
  result: z.object({ dayCloseId: dayCloseIdSchema, action: z.enum(dayCloseActions), deduped: z.boolean() }).strict(),
  checkText(text, packet) {
    if (packet.action === 'dismiss') { if (text.trim() !== '') throw new Error('ひとことを消す依頼に本文は指定できません'); return; }
    // ひとことの上限・使えない文字は、受け付ける前にここで断る（記録の段階で断ると、理由のない失敗として再試行し続けるため）。
    const note = normalizeDayNote(text);
    if (note !== null) { const checked = dayNoteSchema.safeParse(note); if (!checked.success) throw new Error(checked.error.issues[0]?.message ?? '明日へのひとことが不正です'); }
  },
  async run({ config, id, packet }) {
    const closed = await setDayClose(config, packet.action === 'close' ? { action: 'close', on: packet.on!, note: packet.text, source: packet.source, sourceEventId: id } : { action: 'dismiss', closeId: packet.close_id!, source: packet.source, sourceEventId: id });
    return { dayCloseId: closed.dayCloseId, action: closed.action, deduped: closed.deduped };
  },
});

// 月（YYYY-MM）・年（YYYY）のふりかえりに残す、本人のひとこと（本文。空なら前に書いたひとことを消す）。1日の締めと同じく整理用のモデルへは渡さない。
export const periodNote = defineOperation({
  operation: 'period-note',
  request: z.object({ ...requestBase, operation: z.literal('period-note'), period: periodSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ period: periodSchema, periodNoteId: periodNoteIdSchema, cleared: z.boolean(), deduped: z.boolean() }).strict(),
  checkText(text) {
    // 上限・使えない文字は、受け付ける前にここで断る（1日の締めと同じ）。
    const note = normalizePeriodNote(text);
    if (note !== null) { const checked = periodNoteTextSchema.safeParse(note); if (!checked.success) throw new Error(checked.error.issues[0]?.message ?? 'ひとことが不正です'); }
  },
  run: ({ config, id, packet }) => setPeriodNote(config, { period: packet.period, note: packet.text, source: packet.source, sourceEventId: id }),
});

// 2件のアイデアを束ねる（link）か、別の話とする（separate）。ハッシュは索引で確認した内容のもので、束ねるときだけ一致を確かめる。
export const ideaLink = defineOperation({
  operation: 'idea-link',
  request: z.object({ ...requestBase, operation: z.literal('idea-link'), idea_ids: z.tuple([ideaIdSchema, ideaIdSchema]).refine(([a, b]) => a !== b, '異なる2件のアイデアを指定してください'), idea_hashes: z.tuple([digest, digest]), action: ideaLinkActionSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ linkId: ideaLinkIdSchema, action: ideaLinkActionSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setIdeaLink(config, { ideas: packet.idea_ids, hashes: packet.idea_hashes, action: packet.action, source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at }),
});

// 今週の気づきの項目への反応。noneは前の反応を外す。問いへの答えは、反応ではなくmeta付きのcaptureで送る。
export const insightReaction = defineOperation({
  operation: 'insight-reaction',
  request: z.object({ ...requestBase, operation: z.literal('insight-reaction'), run_id: insightRunIdSchema, item_key: insightItemKeySchema, reaction: insightReactionValueSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ reactionId: insightReactionIdSchema, runId: insightRunIdSchema, itemKey: insightItemKeySchema, reaction: insightReactionValueSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setInsightReaction(config, { runId: packet.run_id, itemKey: packet.item_key, reaction: packet.reaction, source: packet.source, sourceEventId: id, decidedAt: new Date(packet.occurred_at).toISOString() }),
});
