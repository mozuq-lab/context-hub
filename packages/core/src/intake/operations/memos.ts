import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { capture as captureInput, inputIdSchema, parseInput } from '../../capture.js';
import { ACTION_SECTION_KEY, actionDoneProblem } from '../../actions.js';
import { workedItemsSchema } from '../../worked-items.js';
import { correctInput } from '../../corrections.js';
import { projectIdSchema } from '../../projects.js';
import { calendarDateSchema, happenedOnMatches } from '../../happened.js';
import { itemEffortSchema } from '../../item-efforts.js';
import { dueFirmnessSchema, repeatRuleSchema, scheduleDateSchema } from '../../item-schedules.js';
import { contextTagsSchema } from '../../item-contexts.js';
import { referenceMarkActions, referenceMarkActionSchema, referenceMarkIdSchema, referenceTitleSchema, setReferenceMark } from '../../reference-marks.js';
import { attachmentRequestSchema, attachmentTransportPath } from '../../attachments.js';
import { organizeSkipActions, organizeSkipIdSchema, setOrganizeSkip } from '../../organize-skips.js';
import { organizeRetryIdSchema, requestOrganizeRetry } from '../../organize-retries.js';
import { revisitClearReasonSchema, revisitIdSchema, revisitNoteSchema, setRecordRevisit } from '../../record-revisits.js';
import { excerptIdSchema, excerptNoteSchema, excerptQuoteSchema, setRecordExcerpt } from '../../record-excerpts.js';
import { MEMO_SPLIT_PARTS_MAX, memoSplitIdSchema } from '../../memo-splits.js';
import { memoSplitPartSchema, setMemoSplit } from '../../memo-split-actions.js';
import { defineOperation } from '../operation.js';
import { itemKeySchema } from '../../item-resolutions.js';
import { requestBase, requireMemoText } from '../fields.js';

/** メモ・作業要約・行動の保存と、その訂正の結果（保存した原文）。 */
const inputResult = z.object({ inputId: inputIdSchema, path: z.string(), receivedAt: z.string(), deduped: z.boolean() }).strict();

// kind: actionは本人が直接追加する次の一手。projectを省くとプロジェクト未定の次の一手に載る。本文は1行・200文字以内（本体のcaptureが検証する）。
// metaのaction_sectionをopenにすると、次の一手ではなくプロジェクトの未解決に、本人が追加した問い（決めたいこと）として載せる。
// happened_onは本人が後から記録した出来事の日付。occurred_atは実際に書いた日時のまま送る（actionには付けられない）。
// continuesは続きとして書いたときの前のメモの入力ID（actionには付けられない）。projectを省くと前のメモで指定したプロジェクトを引き継ぐ。
// effortとcontextsは、行動（kind: action）を追加するときに一緒に付ける手間の目安と場所・道具の札（本体が行動の記録として書く）。
// dueとrepeatは、行動を追加するときに一緒に付ける期日と定例の繰り返し（repeatにはdueが要る。本体が行動の日付の記録として書く）。firmnessは期日の重み（firmは必ず・softは目安。dueが要る）。
// doneは、AIが挙げた「提案」の行（metaのaction_from_*で指す。項目キーなし）がもう済んでいたとき、行動として引き取ると同時に完了として記録する。
// referenceは、メモ・作業要約を資料として保存する（AIの分類に関係なく資料棚に載せる）。reference_titleは本人が付ける資料の名前（任意）。
// attachmentは、メモに添えるファイルの名前・大きさ・SHA-256。端末はファイルをInput/files/<request_id>に置いてから依頼を書く（kind: memoでreference: trueのときだけ）。
// about_itemは、メモを書くときに選んだ次の一手・未解決の項目キー（項目についてのメモ）。置き場はproject（省くとプロジェクト未定）。
// 項目が見当たらないときは断らず、結び付けのないふつうのメモとして保存する（本文を失わない）。
// researchは、メモを調べてまとめるの依頼にもするか（trueは依頼にする・falseはしない・省くとメモの最初の印（「調べて:」など）で見分ける。メモだけ）。
export const capture = defineOperation({
  operation: 'capture',
  request: z.object({ ...requestBase, operation: z.literal('capture'), kind: z.enum(['memo', 'work-summary', 'action']), project: projectIdSchema.optional(), tool: z.string().max(100).optional(), meta: z.record(z.string().max(100), z.string().max(2000)).optional(), happened_on: calendarDateSchema.optional(), continues: inputIdSchema.optional(), effort: itemEffortSchema.optional(), contexts: contextTagsSchema.optional(), due: scheduleDateSchema.optional(), repeat: repeatRuleSchema.nullable().optional(), firmness: dueFirmnessSchema.optional(), done: z.literal(true).optional(), reference: z.literal(true).optional(), reference_title: referenceTitleSchema.optional(), reference_only: z.literal(true).optional(), attachment: attachmentRequestSchema.optional(), worked_items: workedItemsSchema.optional(), about_item: itemKeySchema.optional(), research: z.boolean().optional(), text: z.string() }).strict()
    .refine(v => v.about_item === undefined || (v.kind === 'memo' && v.continues === undefined), '項目について書けるのはメモだけで、前のメモの続きとは一緒に使えません')
    .refine(v => v.kind !== 'action' || v.continues === undefined, '行動には前のメモを指定できません')
    .refine(v => v.kind !== 'action' || v.meta?.[ACTION_SECTION_KEY] === undefined || v.project !== undefined, '問い（未解決）はプロジェクトを指定して追加してください')
    .refine(v => v.kind === 'action' || (v.effort === undefined && v.contexts === undefined), '手間の目安と札は行動にだけ付けられます')
    .refine(v => v.kind === 'action' || (v.due === undefined && v.repeat === undefined), '期日と繰り返しは行動にだけ付けられます')
    .refine(v => v.repeat === undefined || v.due !== undefined, '繰り返しには期日が必要です')
    .refine(v => v.firmness === undefined || v.due !== undefined, '必ず・目安には期日が必要です')
    .refine(v => v.done === undefined || (v.kind === 'action' && actionDoneProblem(v) === undefined), '済んだことにできるのは、AIが挙げた「提案」の行だけです（目安・札・期日とは一緒に使えません）')
    .refine(v => v.kind !== 'action' || v.reference === undefined, '行動は資料として保存できません')
    .refine(v => !v.reference_only || (v.kind === 'memo' && v.reference === true && !v.attachment && !v.continues && !v.about_item && !v.meta), '資料専用の保存は新しいメモだけです')
    .refine(v => v.reference_title === undefined || v.reference === true, '資料の名前は資料として保存するときだけ付けられます')
    .refine(v => v.attachment === undefined || (v.kind === 'memo' && v.reference === true), 'ファイルはメモに添え、資料として保存します')
    .refine(v => v.research === undefined || v.kind === 'memo', '調べものを頼めるのはメモだけです')
    .refine(v => v.research !== true || v.reference === undefined, '資料として保存するメモは、調べものの依頼にできません'),
  result: inputResult,
  checkText: (text, _packet, max) => requireMemoText(text, max),
  async run({ config, vault, id, packet }) {
    const result = await captureInput(config, { source: packet.source, sourceEventId: id, text: packet.text, kind: packet.kind, occurredAt: packet.occurred_at, project: packet.project, tool: packet.tool, meta: packet.meta, happenedOn: packet.happened_on, ...(packet.continues !== undefined ? { continues: packet.continues } : {}), ...(packet.effort !== undefined ? { effort: packet.effort } : {}), ...(packet.contexts !== undefined ? { contexts: packet.contexts } : {}), ...(packet.due !== undefined ? { due: packet.due } : {}), ...(packet.repeat !== undefined ? { repeat: packet.repeat } : {}), ...(packet.firmness !== undefined ? { firmness: packet.firmness } : {}), ...(packet.done ? { done: true } : {}), ...(packet.reference ? { reference: true } : {}), ...(packet.reference_title !== undefined ? { referenceTitle: packet.reference_title } : {}), ...(packet.worked_items !== undefined ? { workedItems: packet.worked_items } : {}), ...(packet.about_item !== undefined ? { aboutItem: packet.about_item } : {}), ...(packet.research !== undefined ? { research: packet.research } : {}), ...(packet.attachment ? { attachment: { file: await vault.path(attachmentTransportPath(id)), name: packet.attachment.name, bytes: packet.attachment.bytes, sha256: packet.attachment.sha256 } } : {}) });
    // 保存された原文1件だけを読み、依頼と一致するかを確かめる。
    const inputId = result.inputId, stored = await vault.read(result.path), saved = stored === undefined ? undefined : parseInput(result.path, stored); if (saved && saved.id !== inputId) throw new Error('event-conflict');
    // 出来事の日付を付けた原文は、occurred_atがその日の正午になり、送った日時はrecorded_atに残る。
    // 続きの原文は、前のメモが見つからなければつながず、プロジェクトを省いた続きは前のメモのプロジェクトを引き継ぐ。
    if (!saved || saved.text !== packet.text || saved.kind !== packet.kind || (saved.recorded_at ?? saved.occurred_at) !== packet.occurred_at || !happenedOnMatches(saved.happened_on, packet.happened_on, packet.occurred_at, config) || (saved.continues_input_id !== undefined && packet.continues === undefined) || (saved.about_item !== undefined && packet.about_item === undefined) || (saved.project !== packet.project && !(packet.project === undefined && saved.continues_input_id !== undefined)) || saved.tool !== packet.tool || !isDeepStrictEqual(saved.meta, packet.meta) || (packet.attachment ? saved.attachment?.name !== packet.attachment.name || saved.attachment.bytes !== packet.attachment.bytes || saved.attachment.sha256 !== packet.attachment.sha256 : saved.attachment !== undefined)) throw new Error('event-conflict');
    return result;
  },
});

export const correct = defineOperation({
  operation: 'correct',
  request: z.object({ ...requestBase, operation: z.literal('correct'), target_id: inputIdSchema, text: z.string() }).strict(),
  result: inputResult,
  checkText: (text, _packet, max) => requireMemoText(text, max),
  run: ({ config, id, packet }) => correctInput(config, packet.target_id, { source: packet.source, sourceEventId: id, text: packet.text, occurredAt: packet.occurred_at }),
});

// 保存済みのメモを資料棚に載せる（add。名前を変える・外した資料を戻すのも同じ）か、資料棚から外す（remove）。titleは変更後の名前で、省くと名前なし（AIの要約を示す）。
export const referenceMark = defineOperation({
  operation: 'reference-mark',
  request: z.object({ ...requestBase, operation: z.literal('reference-mark'), input_id: inputIdSchema, action: referenceMarkActionSchema, title: referenceTitleSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict().refine(v => v.action === 'add' || v.title === undefined, '外すときは名前を指定しません'),
  result: z.object({ inputId: inputIdSchema, action: z.enum(referenceMarkActions), markId: referenceMarkIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setReferenceMark(config, { inputId: packet.input_id, action: packet.action, ...(packet.title !== undefined ? { title: packet.title } : {}), source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at }),
});

// 1つのメモに混ざった話を、話ごとに分ける（split）・分けるのをやめる（undo。split_idで今の分け方を指す）・「混ざっているかも」にこのままでいいと答える（keep）。
// 分けるときは、本文の入力（訂正があれば最新の訂正）とそのSHA-256、話ごとの範囲（UTF-16の単位。終わりは含まない）と行き先（省くと未定）を1つの依頼にまとめる。本文は送らず、範囲から本体が写す。
export const memoSplit = defineOperation({
  operation: 'memo-split',
  request: z.object({ ...requestBase, operation: z.literal('memo-split'), action: z.enum(['split', 'undo', 'keep']), input_id: inputIdSchema, text_input_id: inputIdSchema.optional(), text_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    parts: z.array(memoSplitPartSchema).min(1).max(MEMO_SPLIT_PARTS_MAX).optional(), split_id: memoSplitIdSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => (v.action === 'split') === (v.parts !== undefined && v.text_input_id !== undefined && v.text_hash !== undefined) && (v.action === 'split' || (v.parts === undefined && v.text_input_id === undefined && v.text_hash === undefined)), '分けるときだけ、本文と分ける範囲を指定してください')
    .refine(v => (v.action === 'undo') === (v.split_id !== undefined), '分けるのをやめるときだけ、分け方を指定してください'),
  result: z.object({ action: z.enum(['split', 'undo', 'keep']), inputId: inputIdSchema, splitId: memoSplitIdSchema, partIds: z.array(inputIdSchema).optional(), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => {
    const common = { inputId: packet.input_id, source: packet.source, sourceEventId: id };
    return setMemoSplit(config, packet.action === 'split' ? { action: 'split', textInputId: packet.text_input_id!, textHash: packet.text_hash!, parts: packet.parts!, ...common }
      : packet.action === 'undo' ? { action: 'undo', splitId: packet.split_id!, ...common } : { action: 'keep', ...common });
  },
});

// 整理（AIの読み取り）に失敗したメモ1件のやり直し。attemptsは本人が確かめた時点の試行回数で、今の記録と違えば受け付けない。
export const organizeRetry = defineOperation({
  operation: 'organize-retry',
  request: z.object({ ...requestBase, operation: z.literal('organize-retry'), input_id: inputIdSchema, attempts: z.number().int().min(1).max(1000), confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ inputId: inputIdSchema, retryId: organizeRetryIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => requestOrganizeRetry(config, { inputId: packet.input_id, attempts: packet.attempts, source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at }),
});

// 整理（AIの読み取り）に失敗したか、まだ整理していないメモに「読まなくてよい」の印を付ける（skip）か、外す（unskip。次の整理で読み取る）。
export const organizeSkip = defineOperation({
  operation: 'organize-skip',
  request: z.object({ ...requestBase, operation: z.literal('organize-skip'), action: z.enum(organizeSkipActions), input_id: inputIdSchema, confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ action: z.enum(organizeSkipActions), inputId: inputIdSchema, skipId: organizeSkipIdSchema, deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setOrganizeSkip(config, { inputId: packet.input_id, action: packet.action, source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at }),
});

// 保存済みのメモ・作業要約に「また読む日」を付ける（日・ひとことを変えるのも同じ）か、予約を外す（onをnullにして、reasonに読んだ・取りやめたを書く）。
// noteはなぜ読み返すかのひとこと（任意。予約にだけ付ける）。判断した日時はoccurred_atで、古い端末の判断で後の予約を消さないために使う。
export const recordRevisit = defineOperation({
  operation: 'record-revisit',
  request: z.object({ ...requestBase, operation: z.literal('record-revisit'), input_id: inputIdSchema, on: scheduleDateSchema.nullable(), note: revisitNoteSchema.optional(), reason: revisitClearReasonSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => v.on === null ? v.reason !== undefined && v.note === undefined : v.reason === undefined, '外すときは理由を指定し、ひとことは予約にだけ付けます'),
  result: z.object({ inputId: inputIdSchema, revisitId: revisitIdSchema, on: scheduleDateSchema.nullable(), deduped: z.boolean() }).strict(),
  run: ({ config, id, packet }) => setRecordRevisit(config, { inputId: packet.input_id, on: packet.on, ...(packet.note !== undefined ? { note: packet.note } : {}), ...(packet.reason !== undefined ? { reason: packet.reason } : {}), source: packet.source, sourceEventId: id, decidedAt: packet.occurred_at }),
});

// 保存済みのメモ・作業要約の本文から選んだ文を抜き書きにする（add。本文が抜き書き）か、抜き書きを外す（remove。excerpt_idを指定し、本文は空）。
// noteはなぜ残すかのひとこと（任意）、projectは載せるプロジェクト（省くと元の記録のプロジェクト）。抜き書きは元の記録の本文にそのまま含まれる文だけを受け付ける。
export const recordExcerpt = defineOperation({
  operation: 'record-excerpt',
  request: z.object({ ...requestBase, operation: z.literal('record-excerpt'), action: z.enum(['add', 'remove']), input_id: inputIdSchema.optional(), excerpt_id: excerptIdSchema.optional(), note: excerptNoteSchema.optional(), project: projectIdSchema.optional(), confirmed: z.literal(true), text: z.string() }).strict()
    .refine(v => v.action === 'add' ? v.input_id !== undefined && v.excerpt_id === undefined : v.excerpt_id !== undefined && v.input_id === undefined && v.note === undefined && v.project === undefined, '足すときは記録を、外すときは抜き書きのIDだけを指定します'),
  result: z.object({ action: z.enum(['add', 'remove']), excerptId: excerptIdSchema, inputId: inputIdSchema, deduped: z.boolean() }).strict(),
  checkText: (text, packet) => {
    if (packet.action === 'remove') { if (text.trim()) throw new Error('抜き書きを外す依頼の本文は空にします'); return; }
    const parsed = excerptQuoteSchema.safeParse(text.trim());
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '抜き書きが不正です');
  },
  run: ({ config, id, packet }) => setRecordExcerpt(config, packet.action === 'add'
    ? { action: 'add', inputId: packet.input_id!, quote: packet.text.trim(), ...(packet.note !== undefined ? { note: packet.note } : {}), ...(packet.project !== undefined ? { project: packet.project } : {}), source: packet.source, sourceEventId: id }
    : { action: 'remove', excerptId: packet.excerpt_id!, source: packet.source, sourceEventId: id }),
});
