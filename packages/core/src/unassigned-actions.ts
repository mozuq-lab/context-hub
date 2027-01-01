import { unassignedSuggestion } from './topic-preservation.js';
import { readClientPreferences } from './client-preferences.js';
import { readItemTitles, titleOf } from './item-titles.js';
import { z } from 'zod';
import { clipText } from './markdown-text.js';
import { Vault } from './storage.js';
import { associatedProjects, dateLabel } from './views.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { UNASSIGNED_SCOPE, activeResolutions, itemKey, nowItemsPath, nowItemsSchema, readItemResolutions, type ItemResolution, type NowItem, type NowItems } from './item-resolutions.js';
import { redactText, secretSettings } from './secrets.js';
import { shortMemoText } from './short-memo.js';
import { ACTION_LABEL, actionSource, movedActionIds, sourceRef } from './actions.js';
import { effectiveSchedules, listedRepeat, readItemOccurrences, readItemSchedules, repeatOfListed, scheduleLabel, type ItemOccurrence, type ItemSchedule } from './item-schedules.js';
import { attachRounds, readItemRoundKeeps, type ItemRoundKeep } from './item-rounds.js';
import { effectiveEfforts, effortLabel, readItemEfforts, type ItemEffortRecord } from './item-efforts.js';
import { effectiveSteps, readItemSteps, stepsLabel, type ItemStepsRecord } from './item-steps.js';
import { effectiveProgress, progressLabel, readItemProgress, type ItemProgressRecord } from './item-progress.js';
import { effectiveNotes, readItemNotes, type ItemNote } from './item-notes.js';
import { effectiveContexts, readItemContexts, type ItemContextRecord } from './item-contexts.js';
import { effectiveReferences, readItemReferences, type ItemReferenceRecord } from './item-references.js';
import { effectiveWaits, readItemWaits, waitingLabel, type ItemWaitRecord } from './item-waits.js';
import { effectiveAgendas, readItemAgendas, type ItemAgendaRecord } from './item-agendas.js';
import { effectivePromises, promiseLabel, readItemPromises, type ItemPromiseRecord } from './item-promises.js';
import { delegationLabel, effectiveDelegations, readItemDelegations, type ItemDelegationRecord } from './item-delegations.js';
import { effectiveQuestions, readItemQuestions, type ItemQuestionRecord } from './item-questions.js';
import { effectiveSomedays, readItemSomedays, SOMEDAY_LABEL, type ItemSomedayRecord } from './item-somedays.js';
import { computeScopeFolds, foldRecordsFor, noFoldRecords, readFoldRecords, type FoldRecords, type FoldRow } from './item-folds.js';
import { type CandidateSection } from './candidate-decline-fields.js';
import { declinedAgain, declinedEntries, declinedFields, declinedRow, noDeclines, readDeclineIndex, withoutTaken, type DeclineIndex, type DeclinedCandidate } from './candidate-declines.js';
import { convertedAliases, readMemoSplitState, type MemoSplitState } from './memo-splits.js';
import { readInputs } from './capture.js';
import type { HubConfig, Input } from './types.js';
import { localDate } from './day-rule.js';

/**
 * プロジェクト未定の次の一手（90_system/unassigned-actions.json）。
 * どのプロジェクトにも結び付いていないメモは、どのNOWにも載らない。そのメモをAIが「タスク」と分類したことと、
 * AIが挙げた次の一手の提案を、モデルを使わずに新しい順へ集め、HOMEとアプリの「次の一手」に示す。
 * 行（タスクと分類したメモ・AIの提案）ごとに項目キーを付け、項目一覧（90_system/now-items/_unassigned.json）にも書く。
 * 本人は行を完了にする・「もう古い」として外す（却下）・未解決へ戻すことができ、片付けた行はこの一覧から外れる。
 * メモがプロジェクトに結び付くと一覧から外れ、そのプロジェクトのNOWに載る。
 * 本人がプロジェクトを指定せずに追加した行動（入力の種類action）も、「本人が追加: 」を付けて項目一覧の先頭に載せる。メモの件数の上限には数えず、
 * 片付けるまで残す。行動には、プロジェクトの項目と同じく期日・見直す日・定例の繰り返しと手間の目安、連絡待ちの印を付けられる（項目一覧のschedule・effort・waiting）。
 * AIの行には付けない（先に行動にしてもらう）。行動はモデルで読まないため、AIが後からプロジェクトに結び付けることはない。本人がプロジェクトへ移すと
 * （移す先に同じ文面の行動を追加し、元の行動を元の行として指す）、付けていた記録を写して一覧から外す。メモの一覧（unassigned-actions.json）には載せない
 * （旧版のアプリが読む形を変えないため。HOMEには載せる）。
 * 行動にしたAIの読み取り（タスク候補・AIの提案）は、本人が引き取ったものとして一覧から外す（プロジェクトのNOWと同じ扱い）。
 * 本人が「やらない」と断った候補（candidate-declines.ts）も外し、項目一覧のdeclinedに載せる。
 */
export const unassignedActionsPath = '90_system/unassigned-actions.json';
/** 一覧のファイルに載せるメモの上限。新しい順に載せ、全体の件数はtotal_memosで示す。 */
export const UNASSIGNED_MEMOS_MAX = 30;
/** 項目一覧に、片付いていない行を載せるメモの上限（新しい順）。アプリの「今日やること」に選んだ行を、新しいメモが届いても見失わないよう広めに取る。 */
export const UNASSIGNED_ITEM_MEMOS_MAX = 100;
/** 項目一覧に残す、片付けたAIの行の上限（新しい報告順）。アプリから未解決へ戻せるようにする。片付けた本人の行動は上限の外で全件残す。 */
export const UNASSIGNED_CLOSED_MAX = 30;
/** 項目一覧での行のラベル。AIの要約で示すメモの行と、AIの提案の行に付ける（本人の言葉のメモの行には付けない）。 */
export const UNASSIGNED_SUMMARY_LABEL = 'AI要約: ', UNASSIGNED_SUGGESTION_LABEL = 'AI提案: ';
/** HOME・カレンダーで、プロジェクトの名前の代わりに示す置き場の名前。 */
export const UNASSIGNED_TITLE = 'プロジェクト未定';
/** HOMEに載せる、プロジェクト未定の本人の行動の上限（古い順）。 */
export const UNASSIGNED_HOME_ACTIONS = 10;
/** HOMEに載せるメモの上限。 */
export const UNASSIGNED_HOME_MEMOS = 5;
/** HOMEに載せる、メモ1件あたりのAIの提案の上限。ファイルには重複を除いた全件を載せる。 */
export const UNASSIGNED_SUGGESTIONS_PER_MEMO = 3;
/** 本文と提案の1件の上限（文字数）。整理結果の上限（要約200・提案300）に、伏せ字で伸びた分の余裕を持たせる。 */
const TEXT_CHARS = 400;

const memoSchema = z.object({
  /** 元のメモ。 */ input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/),
  /** 元のメモの原文。受信箱の下の階層にあってもよい。 */ path: z.string().regex(/^00_inbox\/.+\.md$/),
  occurred_at: z.string().refine(s => Number.isFinite(Date.parse(s))),
  /** 訂正のない短いメモは本人の言葉、それ以外はAIの一行要約（未検証）。 */ text: z.string().min(1),
  /** textが本人の言葉か。falseならAIの一行要約（未検証）。 */ own_words: z.boolean(),
  /** AIが「タスク」と分類したメモか（未検証）。 */ task: z.boolean(),
  /** AIが挙げた次の一手の提案（未検証）。 */ suggestions: z.array(z.string().min(1)).max(10),
}).strict();
export const unassignedActionsSchema = z.object({
  schema_version: z.literal(1), generated_at: z.string().datetime(),
  /** 対象のメモの総数。memosは新しい順にUNASSIGNED_MEMOS_MAX件まで。 */ total_memos: z.number().int().nonnegative(),
  memos: z.array(memoSchema).max(UNASSIGNED_MEMOS_MAX),
}).strict().refine(d => d.total_memos >= d.memos.length);
export type UnassignedActions = z.infer<typeof unassignedActionsSchema>;
export type UnassignedMemo = UnassignedActions['memos'][number];

const clipChars = (s: string, n: number) => { const a = Array.from(s); return a.length > n ? a.slice(0, n).join('') : s; };

/** 行の項目キー。プロジェクトの項目と同じ決め方で、置き場を「プロジェクト未定」にする。 */
export const unassignedItemKey = (inputId: string, text: string) => itemKey(UNASSIGNED_SCOPE, 'next', inputId, text);

/**
 * どのプロジェクトにも結び付いていない整理済みのメモから、タスクの分類とAIの提案を集める。
 * 訂正の反映を待つメモは、古い解釈を行動として示さないよう載せない。本人がプロジェクトを指定したメモと、
 * AIが基準以上の確信度で帰属を推定したメモは、そのプロジェクトのNOWに載るので対象外。
 * 本人が片付けた行（完了・却下）は一覧から外し、項目一覧には片付けた行として残す。
 */
export function buildUnassignedActions(config: HubConfig, units: EffectiveInput[], now = new Date(), resolutions: ItemResolution[] = []): UnassignedActions {
  return buildUnassigned(config, units, now, resolutions).actions;
}
/** 本人が行動に付けた記録（期日・見直す日・手間の目安・連絡待ち）。読めなかったときは空として一覧を作る。 */
export interface UnassignedRecords { picked?: ReadonlySet<string>; splits?: MemoSplitState; noteInputs?: Input[]; schedules?: ItemSchedule[]; efforts?: ItemEffortRecord[]; contexts?: ItemContextRecord[]; references?: ItemReferenceRecord[]; waits?: ItemWaitRecord[]; agendas?: ItemAgendaRecord[]; promises?: ItemPromiseRecord[]; delegations?: ItemDelegationRecord[]; questions?: ItemQuestionRecord[]; somedays?: ItemSomedayRecord[]; steps?: ItemStepsRecord[]; progress?: ItemProgressRecord[]; occurrences?: ItemOccurrence[]; roundKeeps?: ItemRoundKeep[]; folds?: FoldRecords; /** 本人が「やらない」と断った候補（candidate-declines.ts）。 */ declines?: DeclineIndex; /** 項目についてのメモ（item-notes.ts）。 */ notes?: ItemNote[] }
export function buildUnassigned(config: HubConfig, units: EffectiveInput[], now = new Date(), resolutions: ItemResolution[] = [], records: UnassignedRecords = {}): { actions: UnassignedActions; items: NowItems } {
  const settings = secretSettings(config), hide = (s: string) => settings.enabled ? redactText(s, settings).text : s;
  const closed = activeResolutions(resolutions, UNASSIGNED_SCOPE);
  const memos: UnassignedMemo[] = [], openRows: NowItem[][] = [], closedRows: NowItem[] = [], seen = new Set<string>();
  const found: { memo: UnassignedMemo; rows: NowItem[] }[] = [], declines = withoutTaken(records.declines ?? noDeclines, units.map(u => u.chain.root)), hidden = new Map<DeclinedCandidate, CandidateSection>(), again = new Map<string, DeclinedCandidate>();
  const resolutionOf = (key: string): NowItem['resolution'] => {
    const r = closed.get(key);
    return r ? { id: r.id, at: r.created_at, source: r.source, ...(r.action === 'exclude' ? { action: 'exclude' as const, reason: r.reason, ...(r.note ? { note: r.note } : {}) } : {}) } : null;
  };
  // 行動にしたAIの読み取り。どのプロジェクトで（またはプロジェクト未定で）行動にしても、元の行は本人が引き取ったものとして扱う。
  const converted = new Set<string>(), convertedKeys = new Set<string>();
  for (const unit of units) {
    const from = actionSource(unit.chain.root);
    if (!from) continue;
    // 話ごとに分けたメモでは、元のメモで行動にした行と同じ行も、引き取ったものとして扱う。行はsourceRefで見分けるので、項目キーは要らない。
    const alias = records.splits ? convertedAliases(records.splits, { input_id: from.input_id, text: from.text }, [], UNASSIGNED_SCOPE) : { refs: [] };
    for (const ref of [sourceRef(from.input_id, from.text), ...alias.refs]) converted.add(ref);
    if (from.key) convertedKeys.add(from.key);
  }
  // プロジェクトを指定せずに本人が追加した行動。最新の文面（訂正があれば訂正）を本人の言葉のまま、追加した順に載せる。
  // プロジェクトへ移した行動は、移した先の行動が引き継ぐので載せない（片付けた行としても残さない）。
  const moved = movedActionIds(units.map(u => u.chain.root));
  const own = units.filter(u => u.chain.root.kind === 'action' && u.chain.root.project === undefined && !moved.has(u.chain.root.id))
    .sort((a, b) => Date.parse(a.chain.root.occurred_at) - Date.parse(b.chain.root.occurred_at) || a.chain.root.id.localeCompare(b.chain.root.id));
  // 片付けた本人の行動は、上限の外で全件残す（プロジェクトの項目一覧と同じ。消えると、アプリが追加の依頼を反映待ちに戻すため）。
  const ownOpen: NowItem[] = [], ownClosed: NowItem[] = [];
  for (const unit of own) {
    const root = unit.chain.root, text = unit.chain.latest.text, key = unassignedItemKey(root.id, text), from = actionSource(root);
    if (seen.has(key)) continue;
    seen.add(key);
    const item: NowItem = { key, section: 'next', label: ACTION_LABEL, text, input_id: root.id, resolution: resolutionOf(key), action: from ? { from } : {} };
    (item.resolution ? ownClosed : ownOpen).push(item);
  }
  // 行動の日付と手間の目安。引き継ぎの規則はプロジェクトの項目と同じ（文面を直しても同じ行動の記録が効く）。片付けた行動には付けない。
  const ownItems = [...ownOpen, ...ownClosed];
  const scheduled = effectiveSchedules(records.schedules ?? [], UNASSIGNED_SCOPE, ownItems, closed).byKey;
  const efforts = effectiveEfforts(records.efforts ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const contexts = effectiveContexts(records.contexts ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const references = effectiveReferences(records.references ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const waits = effectiveWaits(records.waits ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const agendas = effectiveAgendas(records.agendas ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const promises = effectivePromises(records.promises ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const delegations = effectiveDelegations(records.delegations ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const questions = effectiveQuestions(records.questions ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const somedays = effectiveSomedays(records.somedays ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const steps = effectiveSteps(records.steps ?? [], UNASSIGNED_SCOPE, ownItems, closed);
  const progress = effectiveProgress(records.progress ?? [], UNASSIGNED_SCOPE, ownItems, closed, config);
  for (const item of ownOpen) {
    const s = scheduled.get(item.key), e = efforts.get(item.key), w = waits.get(item.key), d = somedays.get(item.key);
    if (s) item.schedule = { id: s.id, due: s.due, review_after: s.review_after, ...listedRepeat(s.repeat), ...(s.firmness ? { firmness: s.firmness } : {}) };
    if (e) item.effort = e;
    const t = contexts.get(item.key);
    if (t) item.contexts = t;
    const f = references.get(item.key);
    if (f) item.references = f;
    if (w) item.waiting = w;
    const a = agendas.get(item.key);
    if (a) item.agenda = a;
    const o = promises.get(item.key);
    if (o) item.promise = o;
    const l = delegations.get(item.key);
    if (l) item.delegation = l;
    const q = questions.get(item.key);
    if (q) item.question = q;
    if (d) item.someday = d;
    const p = steps.get(item.key);
    if (p) item.steps = p;
    const g = progress.get(item.key);
    if (g) item.progress = g;
  }
  attachRounds(UNASSIGNED_SCOPE, ownOpen, records.occurrences ?? [], records.roundKeeps ?? [], config, convertedKeys);
  for (const unit of units) {
    const { chain, receipt } = unit, result = receipt?.result;
    if (!receipt || !result || unit.pendingCorrection) continue;
    // 従来の未所属一覧は行動だけ。問いは別の比較用一覧で扱う。
    const loose = unit.topics ? result.segments?.filter((s,i) => s.role === 'task_candidate' && unit.topics![i]?.owner === null && !unit.topics![i]?.suppressed).map(s => s.quote) : undefined;
    if (!loose && associatedProjects(chain.root, receipt, config).length) continue;
    const task = result.category === 'task' && chain.root.kind === 'memo';
    const suggestions = [...new Set((loose ?? result.next_action_suggestions).map(s => unassignedSuggestion(config, s)).filter(Boolean))].slice(0, 10);
    if (!task && !suggestions.length) continue;
    // 短いメモは、古い整理結果の言い換えではなく本人の言葉を見せる（モデルへ渡すときと同じ伏せ字の本文）。
    const own = shortMemoText({ root: { ...chain.root, text: hide(chain.root.text) }, revisions: chain.revisions });
    const text = clipChars(own ?? hide(result.summary).trim().replace(/\s+/g, ' '), TEXT_CHARS);
    if (!text) continue;
    const memo: UnassignedMemo = { input_id: chain.root.id, path: chain.root.path, occurred_at: chain.root.occurred_at, text, own_words: own !== undefined, task, suggestions };
    // 形式に合わないメモは載せない。一覧のファイルを、読む側がいつも検証できる形に保つ。
    if (!memoSchema.safeParse(memo).success) continue;
    const row = (label: string, value: string, suggestion = false): NowItem[] => {
      const key = unassignedItemKey(memo.input_id, value);
      // 行動にした行は、片付けた行とも分けて一覧から外す（項目一覧にも残さない。行動の側で完了・却下を扱う）。
      if (converted.has(sourceRef(memo.input_id, value)) || convertedKeys.has(key)) return [];
      const resolution = resolutionOf(key), refused = resolution ? undefined : declinedRow(declines, memo.input_id, value), repeated = resolution || refused ? undefined : declinedAgain(declines, UNASSIGNED_SCOPE, chain.root, chain.latest.text, value, suggestion);
      // 本人が「やらない」と断った候補も一覧から外す（項目一覧のdeclinedに載せ、そこから戻せる）。
      if (refused) { hidden.set(refused, 'next'); return []; }
      // 別のメモから同じ文面で挙がり直した行は、本人がメモを付けたか・分けたかが分かってから外す。
      if (repeated) again.set(key, repeated);
      return [{ key, section: 'next', label, text: value, input_id: memo.input_id, resolution }];
    };
    const rows = [...(task ? row(own !== undefined ? '' : UNASSIGNED_SUMMARY_LABEL, text) : []), ...suggestions.flatMap(s => row(UNASSIGNED_SUGGESTION_LABEL, s, true))];
    if (rows.length) found.push({ memo, rows });
  }
  found.sort((a, b) => Date.parse(b.memo.occurred_at) - Date.parse(a.memo.occurred_at) || b.memo.input_id.localeCompare(a.memo.input_id));
  // 本人が項目について書いたメモ。行動だけでなく、AIが挙げた行にも付く（片付けた行にも残す）。
  const listed = [...ownItems, ...found.flatMap(f => f.rows)], notes = effectiveNotes(records.notes ?? [], UNASSIGNED_SCOPE, listed, closed, records.noteInputs ?? units.map(u => u.chain.root), config);
  for (const item of listed) { const n = notes.get(item.key); if (n) item.notes = n; }
  // ほぼ同じ行（同じ文面・AIが同じことと判定した行）を代表の行へまとめ、一覧から外す（item-folds.ts）。本人の行動と、項目についてのメモのある行はまとめない。
  const scopeFolds = foldRecordsFor(records.folds ?? noFoldRecords, UNASSIGNED_SCOPE);
  if (again.size) for (const entry of found) entry.rows = entry.rows.filter(r => { const hit = again.get(r.key); if (!hit || r.notes || scopeFolds.unfolded.has(r.key)) return true; hidden.set(hit, 'next'); return false; });
  const foldRows = new Map<string, FoldRow>(), ownAt = new Map(own.map(u => [u.chain.root.id, Date.parse(u.chain.root.occurred_at)]));
  const foldResolution = (r: NowItem['resolution']) => r ? { at: r.at, ...(r.action === 'exclude' ? { action: 'exclude' as const } : {}) } : null;
  for (const i of ownItems) foldRows.set(i.key, { key: i.key, section: 'next', text: i.text, input_id: i.input_id, at: ownAt.get(i.input_id) ?? 0, own: true, resolution: foldResolution(i.resolution) });
  for (const { memo, rows } of found) for (const r of rows) if (!foldRows.has(r.key)) foldRows.set(r.key, { key: r.key, section: 'next', text: r.text, input_id: memo.input_id, at: Date.parse(memo.occurred_at), ...(r.notes ? { locked: true } : {}), resolution: foldResolution(r.resolution) });
  const folded = computeScopeFolds([...foldRows.values()], scopeFolds);
  for (const entry of found) entry.rows = entry.rows.filter(r => !folded.into.has(r.key));
  for (const { memo, rows } of found) {
    // 同じ本文の行（メモの本文と提案が同じなど）は同じ項目になる。1回だけ数える。
    const unique = rows.filter(r => !seen.has(r.key) && seen.add(r.key));
    const open = unique.filter(r => r.resolution === null), openKeys = new Set(rows.filter(r => r.resolution === null).map(r => r.key));
    closedRows.push(...unique.filter(r => r.resolution !== null));
    if (!open.length) continue;
    // 片付けた行・行動にした行はメモの一覧から外す。メモの行がなければタスクの印を外し、提案は残っている行のものだけを残す。
    memos.push({ ...memo, task: memo.task && openKeys.has(unassignedItemKey(memo.input_id, memo.text)), suggestions: memo.suggestions.filter(s => openKeys.has(unassignedItemKey(memo.input_id, s))) });
    openRows.push(open);
  }
  closedRows.sort((a, b) => b.resolution!.id.localeCompare(a.resolution!.id));
  ownClosed.sort((a, b) => b.resolution!.id.localeCompare(a.resolution!.id));
  const generatedAt = now.toISOString(), declined = declinedFields(declinedEntries(declines, UNASSIGNED_SCOPE, hidden));
  // 新しいメモに押し出された行も、選択・持ち越し中ならその行だけ残す。
  const picked = new Set(records.picked);
  for (const f of folded.entries) if (picked.has(f.key)) picked.add(f.into.key);
  const openItems = openRows.flatMap((rows, i) => i < UNASSIGNED_ITEM_MEMOS_MAX ? rows : rows.filter(r => picked.has(r.key)));
  const items: NowItems = { schema_version: 1, project: UNASSIGNED_SCOPE, generated_at: generatedAt, items: [...ownOpen, ...openItems, ...ownClosed, ...closedRows.slice(0, UNASSIGNED_CLOSED_MAX)], ...(folded.entries.length ? { folds: folded.entries.slice(0, 2000) } : {}), ...declined };
  return { actions: { schema_version: 1, generated_at: generatedAt, total_memos: memos.length, memos: memos.slice(0, UNASSIGNED_MEMOS_MAX) }, items };
}

/** 項目一覧のパス。 */
export const unassignedItemsPath = nowItemsPath(UNASSIGNED_SCOPE);
/** 内容が前回と同じなら書き込まず、同期のたびに差分を作らない。 */
async function writeIfChanged<T extends { generated_at: string }>(vault: Vault, path: string, built: T, parse: (raw: string) => T): Promise<T> {
  const raw = await vault.read(path);
  let old: T | undefined;
  if (raw !== undefined) try { old = parse(raw); } catch { /* 壊れた一覧は作り直す。 */ }
  // 読み直した形（スキーマの項目順）どうしで比べる。組み立てた順のままだと、日付の付いた行で毎回書き直してしまう。
  if (old && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...parse(JSON.stringify(built)), generated_at: '' })) return old;
  await vault.write(path, JSON.stringify(built, null, 2) + '\n');
  return built;
}
/**
 * Writerロックを持つ呼び出し元から使う。一覧と項目一覧を書く（内容が変わったときだけ）。
 * 完了・却下の記録を読めないときは、片付けた行がないものとして一覧を作る（不正な記録はdoctorとHOMEで示し、報告の受付も止まる）。
 * 日付・手間の目安・連絡待ちの記録を読めないときは、付いていないものとして作る。
 */
export async function rebuildUnassignedActionsLocked(config: HubConfig, vault: Vault, units: EffectiveInput[], now = new Date()): Promise<{ actions: UnassignedActions; items: NowItems }> {
  let resolutions: ItemResolution[] = [];
  try { resolutions = await readItemResolutions(vault); } catch { /* 上のとおり。 */ }
  // 日付・手間の目安の記録は、読めたものだけを使う（不正な記録はdoctorとHOMEで示す）。
  const records: UnassignedRecords = {};
  const groups = (await readClientPreferences(vault).catch(() => undefined))?.groups;
  const selection = (groups?.today_all ?? groups?.today)?.value;
  if (selection) records.picked = new Set([...selection.picks, ...selection.carry ?? []].filter(p => p.project_id === UNASSIGNED_SCOPE).map(p => p.item_key));
  try { records.schedules = (await readItemSchedules(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.efforts = (await readItemEfforts(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.contexts = (await readItemContexts(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.references = (await readItemReferences(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.waits = (await readItemWaits(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.agendas = (await readItemAgendas(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.promises = (await readItemPromises(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.delegations = (await readItemDelegations(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.questions = (await readItemQuestions(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.somedays = (await readItemSomedays(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.steps = (await readItemSteps(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.progress = (await readItemProgress(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.occurrences = (await readItemOccurrences(vault)).records; } catch { /* 上のとおり。 */ }
  try { records.roundKeeps = (await readItemRoundKeeps(vault)).records; } catch { /* 上のとおり。 */ }
  records.folds = await readFoldRecords(vault);
  records.declines = await readDeclineIndex(vault);
  records.splits = await readMemoSplitState(vault);
  // 項目についてのメモは、話ごとに分けた元のメモでも項目のメモとして残す。
  records.noteInputs = await readInputs(config);
  records.notes = await readItemNotes(vault, records.noteInputs);
  const built = buildUnassigned(config, units, now, resolutions, records);
  const titles = await readItemTitles(vault);
  for (const item of built.items.items) { const title = titleOf(titles, item.text); if (title) item.title = title; }
  const items = await writeIfChanged(vault, unassignedItemsPath, built.items, raw => nowItemsSchema.parse(JSON.parse(raw)));
  return { actions: await writeIfChanged(vault, unassignedActionsPath, built.actions, raw => unassignedActionsSchema.parse(JSON.parse(raw))), items };
}
/** 行の完了・却下、行動の日付・手間の目安・連絡待ちを記録した後に、一覧と項目一覧を作り直す（Writerロック内）。 */
export async function rebuildUnassignedLocked(config: HubConfig, vault: Vault, now = new Date()): Promise<void> {
  await rebuildUnassignedActionsLocked(config, vault, await readEffectiveInputs(config), now);
}

/**
 * 項目一覧の作成時刻が since（記録を作った時刻）より前なら、内容はそのままで作成時刻だけを今に進める（Writerロック内）。
 * アプリは、依頼の記録より後に項目一覧が作られたことで反映を確かめる。この一覧は内容が変わったときだけ書くので、
 * 記録を作っても一覧の内容が変わらない操作（同じ日の2度目の「そのまま」など）の後に呼び、依頼が反映待ちのまま残らないようにする。
 */
export async function ensureUnassignedItemsSince(vault: Vault, since: string, now = new Date()): Promise<void> {
  const raw = await vault.read(unassignedItemsPath);
  if (raw === undefined) return;
  let old: NowItems;
  try { old = nowItemsSchema.parse(JSON.parse(raw)); } catch { return; }
  if (Date.parse(old.generated_at) >= Date.parse(since)) return;
  await vault.write(unassignedItemsPath, JSON.stringify({ ...old, generated_at: new Date(Math.max(now.getTime(), Date.parse(since))).toISOString() }, null, 2) + '\n');
}

const clip = (s: string, n = 120) => clipText(s, n);
/** 原文へのリンク先。空白や括弧を含むパスは、リンクが途中で切れないよう山括弧で囲む。 */
const destination = (path: string) => /[\s()]/.test(path) ? `<${path}>` : path;
/** 行動の行末に付ける、本人が付けた連絡待ち・日付・手間の目安の表示（なければ空文字）。連絡待ちの相手は、呼び出し側が必要なときだけ示す。 */
export function unassignedItemLabel(item: Pick<NowItem, 'schedule' | 'effort' | 'waiting' | 'someday' | 'steps' | 'progress' | 'promise' | 'delegation'>): string {
  const label = [item.someday ? SOMEDAY_LABEL : '', item.promise ? promiseLabel(item.promise) : '', item.delegation ? delegationLabel(item.delegation) : '', item.waiting ? waitingLabel(item.waiting) : '', item.progress && !item.waiting && !item.someday ? progressLabel(item.progress) : '', item.schedule ? scheduleLabel({ due: item.schedule.due, review_after: item.schedule.review_after, repeat: repeatOfListed(item.schedule), firmness: item.schedule.firmness ?? null }) : '', item.effort ? effortLabel(item.effort) : '', item.steps ? clipText(stepsLabel(item.steps), 80) : ''].filter(Boolean).join('・');
  return label ? `（${label}）` : '';
}
/**
 * HOMEの「プロジェクト未定の次の一手」（前後の空行は含めない）。本人が追加した行動と対象のメモがなければ空文字。
 * pathsは入力IDから原文のパスを引く表（本人が追加した行動の原文へのリンクに使う）。
 * frontは、期日が近いため、HOMEの「次の一手」の期日の欄に載せた行動のキー。ここでは件数だけを示す（見直す日まで休ませている行動は、HOMEではここにだけ載るので、日付を付けて載せる）。
 * 連絡待ちの行動は、HOMEの「連絡待ち」の欄に載せ、ここでは件数だけを示す（waitingを渡したときだけ。旧来の呼び出しでは数えない）。
 */
export function unassignedActionsSection(config: HubConfig, built: { actions: UnassignedActions; items: NowItems }, paths: ReadonlyMap<string, string> = new Map(), front: ReadonlySet<string> = new Set(), waiting = false): string {
  const { actions } = built, all = built.items.items.filter(i => i.action && i.resolution === null);
  // AIに任せた行動は「AIに任せた」、頼まれたこと（連絡待ちの印があっても）は「頼まれたこと」の欄に載せ、ここでは件数だけを示す（waitingを渡したときだけ。HOMEの次の一手と同じ扱い）。
  const handed = waiting ? all.filter(i => i.delegation && !i.someday).length : 0, promised = waiting ? all.filter(i => i.promise && !i.delegation && !i.someday).length : 0;
  const aside = (i: typeof all[number]) => !!(i.delegation || i.promise);
  const waits = waiting ? all.filter(i => i.waiting && !i.someday && !aside(i)).length : 0;
  // 「いつかやる」へ移した行動は、HOMEの「いつかやる」の欄に載せ、ここでは件数だけを示す（waitingを渡したときだけ）。
  const somedays = waiting ? all.filter(i => i.someday).length : 0;
  // 取りかかり中の行動は、HOMEの「次の一手」の先頭の「取りかかり中」に載せ、ここでは件数だけを示す（waitingを渡したときだけ）。
  const started = waiting ? all.filter(i => i.progress && !i.waiting && !i.someday && !aside(i)).length : 0;
  const open = waiting ? all.filter(i => !i.waiting && !i.someday && !i.progress && !aside(i)) : all, own = open.filter(i => !front.has(i.key));
  // 連絡待ちの行動しかないときは、「連絡待ち」の欄にだけ載せる。
  if (!actions.memos.length && !open.length) return '';
  const link = (inputId: string) => { const path = paths.get(inputId); return path ? `[${inputId}](${destination(path)})` : inputId; };
  const moved = open.length - own.length;
  const ownRows = [
    ...own.slice(0, UNASSIGNED_HOME_ACTIONS).map(i => `- ${ACTION_LABEL}${clip(i.text)}${unassignedItemLabel(i)} — ${link(i.input_id)}`),
    ...(own.length > UNASSIGNED_HOME_ACTIONS ? [`- ほか本人が追加した行動${own.length - UNASSIGNED_HOME_ACTIONS}件（アプリの「次の一手」で確認）`] : []),
    ...(moved ? [`- 期日が近い行動${moved}件は、「次の一手」の期日の欄で示します`] : []),
    ...(handed ? [`- AIに任せた行動${handed}件は、「次の一手」の「AIに任せた」の欄で示します`] : []),
    ...(started ? [`- 取りかかり中の行動${started}件は、「次の一手」の「取りかかり中」の欄で示します`] : []),
    ...(promised ? [`- 頼まれたことの行動${promised}件は、「頼まれたこと」の欄で示します`] : []),
    ...(waits ? [`- 連絡待ちの行動${waits}件は、「連絡待ち」の欄で示します`] : []),
    ...(somedays ? [`- 「いつかやる」へ移した行動${somedays}件は、「いつかやる」の欄で示します`] : []),
  ];
  const rows = actions.memos.slice(0, UNASSIGNED_HOME_MEMOS).flatMap(m => [
    `- ${localDate(m.occurred_at, config)} ${m.own_words ? '' : 'AI要約: '}${clip(m.text)} — [${m.input_id}](${destination(m.path)})${m.task ? ' / タスク候補' : ''}`,
    ...m.suggestions.slice(0, UNASSIGNED_SUGGESTIONS_PER_MEMO).map(s => `  - AI提案: ${clip(s)}`),
    ...(m.suggestions.length > UNASSIGNED_SUGGESTIONS_PER_MEMO ? [`  - ほかAI提案${m.suggestions.length - UNASSIGNED_SUGGESTIONS_PER_MEMO}件（アプリの「次の一手」で確認）`] : []),
  ]);
  const counts = [open.length ? `本人が追加した行動${open.length}件` : '', actions.memos.length ? `メモ${actions.total_memos}件` : ''].filter(Boolean).join('・');
  const ownText = open.length ? `「${ACTION_LABEL.trim()}」は、本人がプロジェクトを決めずに追加した行動です（${own.length > UNASSIGNED_HOME_ACTIONS ? `古い${UNASSIGNED_HOME_ACTIONS}件を載せます。` : ''}完了・却下するまで残ります。期日・見直す日・手間の目安と連絡待ちの印を付けられます）。` : '';
  const memoText = actions.memos.length ? `${own.length ? 'ほかは、' : ''}どのプロジェクトにも結び付いていないメモから、AIが「タスク」と分類したものと、AIが挙げた次の一手の提案を集めた一覧です。短いメモは本人の言葉のまま、長いメモは「AI要約:」を付けた一行要約で示します。分類・要約・提案はAI生成・未検証です。` : '';
  const moveText = actions.memos.length ? `メモがプロジェクトに結び付くと、そのプロジェクトのNOWへ移ります。${actions.total_memos > UNASSIGNED_HOME_MEMOS ? `新しい${UNASSIGNED_HOME_MEMOS}件を載せます。` : ''}` : '';
  return `## プロジェクト未定の次の一手（${counts}）\n${ownText}${memoText}アプリから行ごとに「今日やる」「完了」「却下」ができ、片付けた行はここから外れます${actions.memos.length ? '（AIの行に期日を付けるときは、先に「やることに確定」してください）' : ''}。${moveText}\n${[...ownRows, ...rows].join('\n')}`;
}
