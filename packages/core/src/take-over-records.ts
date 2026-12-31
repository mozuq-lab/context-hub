import { ulid } from 'ulid';
import { z } from 'zod';
import { Vault } from './storage.js';
import { readProjects, resolveProject } from './projects.js';
import { readInputs } from './capture.js';
import { actionDoneProblem, actionSection, actionSource, type ActionSection } from './actions.js';
import { ItemTargetError, UNASSIGNED_SCOPE, activeResolutions, itemKey, readItemResolutions, readNowItems, writeItemResolutionLocked, type NowItem } from './item-resolutions.js';
import { dueFirmnessSchema, effectiveItemRecords, effectiveSchedules, firmnessForDue, readItemSchedules, repeatForDue, repeatRuleSchema, scheduleDateSchema, schedulePath, takeOverEvent, type DueFirmness, type ItemSchedule, type RepeatRule } from './item-schedules.js';
import { effortPath, itemEffortSchema, readItemEfforts, type ItemEffort, type ItemEffortRecord } from './item-efforts.js';
import { contextPath, contextTagsSchema, readItemContexts, type ItemContextRecord } from './item-contexts.js';
import { latestMilestones, readProjectMilestones } from './project-milestones.js';
import { itemMarkJson, itemMarkKind, itemMarkKinds } from './item-mark-kinds.js';
import type { HubConfig } from './types.js';

/** 引き取った行動。scopeは行動の置き場のプロジェクト（省略はプロジェクト未定）、textは保存した行動の本文。 */
export interface TakenOverAction { inputId: string; scope?: string; /** 行動を載せる欄（省略は次の一手。openは問い）。 */ section?: ActionSection; text: string; fromKey: string; source: string }

/**
 * AIの行を「やることに確定」で引き取ったとき、元の行に効いていた期日・見直す日・繰り返しと手間の目安、場所・道具の札、添えた資料、連絡待ちの印、次に話すことの印、頼まれたことの印、AIに任せるの印、「いつかやる」、手順、取りかかり中の印、
 * 先に済ませること（行動をプロジェクトに置くときだけ）を、行動の記録として写す（Writerロック内）。
 * 元の行と行動は置き場もキーも違うことがあり（別のプロジェクト・プロジェクト未定）、元の行の日付は作業要約が届くたびに別のキーの記録から引き継がれているため、
 * 読むたびに元の行をたどるのではなく、引き取った時点で効いている記録を行動の記録にする。
 * 写した記録の受付IDは元の記録のIDを含み（takeOverEvent）、元の記録は引き取られた記録として、元の置き場では外した記録と同じに扱う（同じ本文の行が後から出直しても日付を二重に付けない）。
 * 同じ行動の再送では、写した記録があれば何もしない。元の行が一覧から外れた後の再送も何もしない。
 */
export async function carryTakenOverRecordsLocked(config: HubConfig, vault: Vault, action: TakenOverAction): Promise<void> {
  const source = await findSourceRow(config, vault, action.fromKey);
  if (!source || source.item.resolution) return;
  const scope = action.scope ?? UNASSIGNED_SCOPE, section = action.section ?? 'next', key = itemKey(scope, section, action.inputId, action.text), now = new Date().toISOString();
  const resolved = activeResolutions(await readItemResolutions(vault), source.scope), base = { schema_version: 1 as const, project_id: scope, item_key: key, section, text: action.text, input_id: action.inputId, source: action.source, created_at: now };
  for (const kind of itemMarkKinds) {
    // 先に済ませることは、プロジェクトの項目にだけ付けられる（プロジェクト未定へ引き取った行動には写さない）。
    if (kind.takeOver === 'project' && scope === UNASSIGNED_SCOPE) continue;
    // 節目はプロジェクトのものなので、同じプロジェクトの行動へ引き取ったときだけ写す（別のプロジェクト・プロジェクト未定では節目なし）。
    // 選択肢（custom）は未解決にだけ並べるので、次の一手の行動へは写さず、別のプロジェクトへ移した問いにだけ写す。
    if (kind.takeOver === 'custom' && (kind.kind === 'options' ? section !== 'open' : kind.kind !== 'milestone' || scope === UNASSIGNED_SCOPE || scope !== source.scope)) continue;
    const { records } = await kind.read(vault), found = effectiveItemRecords(records, source.scope, source.items, resolved, kind.cleared).byKey.get(action.fromKey);
    if (!found || records.some(r => r.source_event_id === takeOverEvent(action.inputId, found.id))) continue;
    // 今の並びにあり、越えていない節目だけを引き継ぐ（越えた節目には新しく入れられないのと同じ）。
    if (kind.kind === 'milestone' && !(found.milestone && latestMilestones((await readProjectMilestones(vault)).records, scope)?.milestones.some(m => m.id === found.milestone && m.passed_on === undefined))) continue;
    const values = Object.fromEntries(kind.fields.flatMap(f => f in found && !(kind.omitEmpty?.includes(f) && found[f] == null) ? [[f, found[f]]] : []));
    // 取りかかり中の書いた日は元の記録のままにする（引き取っただけで印を更新したことにせず、止まった取りかかり中の日数を保つ）。
    const record = { ...base, id: `${kind.prefix}-${ulid()}`, ...values, source_event_id: takeOverEvent(action.inputId, found.id), ...(kind.keepCreatedAt ? { created_at: found.created_at } : {}) };
    if (!await vault.create(kind.path(record.id), itemMarkJson(kind, record))) throw new Error(`${kind.conflictLabel}の記録が競合しました`);
  }
}

/**
 * 行動の追加に添えて付ける手間の目安、場所・道具の札、期日、定例の繰り返し（どれも任意。繰り返しには期日が要る）。
 * 繰り返しのnullは「付けない」（AIの行を行動にするときに、元の行の繰り返しを引き継がない）。省略は、元の行に繰り返しがあればそれを保つ。
 */
export const actionTagsSchema = z.object({ effort: itemEffortSchema.optional(), contexts: contextTagsSchema.optional(), due: scheduleDateSchema.optional(), repeat: repeatRuleSchema.nullable().optional(), firmness: dueFirmnessSchema.nullable().optional() }).strict()
  .refine(v => v.repeat === undefined || v.due !== undefined, '繰り返しには期日が必要です').refine(v => v.firmness === undefined || v.due !== undefined, '必ず・目安には期日が必要です');
/** 行動の追加に添えた手間の目安・札・日付の記録の受付ID（行動の入力ID）。 */
const actionTagEvent = (inputId: string) => `action-add:${inputId}`;
/**
 * 行動の追加に添えて本人が選んだ手間の目安、場所・道具の札、期日と繰り返しを、追加した行動の記録として書く（Writerロック内。NOWの再生成の前に呼ぶ）。
 * 行動の項目キーは置き場・入力ID・本文で決まるので、NOWの再生成を待たずに書ける。
 * 同じ行動の再送では、元の行から写した記録を除き、その種類の記録が行動に1件でもあれば何もしない（先に書いた値や、その後に本人が付け直した値・定例で進めた期日を、再送で戻さない）。
 * 元の行から写した記録は先に書かれていて、この記録が後から効く（写した記録は、元の行の記録を引き取った印として残す）。
 * 期日は日付の全体のうち期日だけを置き換える。元の行の見直す日は保ち、繰り返しは添えなければ元の行のものを保つ（期日の依頼で繰り返しを省いたときと同じ。nullは付けない）。
 * 元の行の日付は、一覧が行動に効かせるものと同じ決め方で探す（写した記録のほか、項目キーなしで引き取った同じ置き場の元の行の記録も、[from]からたどる）。
 */
export async function writeActionTagsLocked(vault: Vault, action: { inputId: string; scope?: string; section?: ActionSection; text: string; source: string; from?: { input_id: string; text: string; key?: string }; effort?: ItemEffort; contexts?: string[]; due?: string; repeat?: RepeatRule | null; firmness?: DueFirmness | null }): Promise<void> {
  const scope = action.scope ?? UNASSIGNED_SCOPE, section = action.section ?? 'next', event = actionTagEvent(action.inputId), now = new Date().toISOString();
  const base = { schema_version: 1 as const, project_id: scope, item_key: itemKey(scope, section, action.inputId, action.text), section, text: action.text, input_id: action.inputId, source: action.source, source_event_id: event, created_at: now };
  if (action.effort !== undefined && !(await readItemEfforts(vault, { raw: true })).records.some(r => r.input_id === action.inputId && !r.source_event_id?.startsWith('take-over:'))) {
    const record: ItemEffortRecord = { ...base, id: `EFF-${ulid()}`, effort: action.effort };
    if (!await vault.create(effortPath(record.id), itemMarkJson(itemMarkKind('effort'), record))) throw new Error('手間の目安の記録が競合しました');
  }
  if (action.contexts !== undefined && !(await readItemContexts(vault, { raw: true })).records.some(r => r.input_id === action.inputId && !r.source_event_id?.startsWith('take-over:'))) {
    const record: ItemContextRecord = { ...base, id: `CTX-${ulid()}`, contexts: action.contexts };
    if (!await vault.create(contextPath(record.id), itemMarkJson(itemMarkKind('contexts'), record))) throw new Error('札の記録が競合しました');
  }
  if (action.due !== undefined) {
    const mine = (await readItemSchedules(vault, { raw: true })).records.filter(r => r.input_id === action.inputId);
    if (!mine.some(r => !r.source_event_id?.startsWith('take-over:'))) {
      // 元の行から引き継ぐ日付。行動だけの一覧として読み、一覧と同じ規則（同じ入力の記録・引き取った元の行の記録のうち最新）で選ぶ。
      const resolved = activeResolutions(await readItemResolutions(vault), scope);
      const carried = effectiveSchedules((await readItemSchedules(vault)).records, scope, [{ key: base.item_key, section, text: action.text, resolution: null, input_id: action.inputId, action: action.from ? { from: action.from } : {} }], resolved).byKey.get(base.item_key);
      const repeat = repeatForDue(carried, action.repeat, action.due), firmness = firmnessForDue(carried, action.firmness, action.due);
      const record: ItemSchedule = { ...base, id: `SCH-${ulid()}`, due: action.due, review_after: carried?.review_after ?? null, ...(repeat ? { repeat } : {}), ...(firmness ? { firmness } : {}) };
      if (!await vault.create(schedulePath(record.id), itemMarkJson(itemMarkKind('schedule'), record))) throw new Error('日付の記録が競合しました');
    }
  }
}

/**
 * 本人が追加した行動を指す行動の追加（行動を別の置き場へ移す依頼）を、保存の前に確かめる（Writerロック内）。
 * 元の行動が今の一覧に未解決で載っていて、まだ移していないときだけ受け付け、元の行動の今の項目キーを返す
 * （端末の一覧が古く、文面を直す前のキーを指していても、今の行から記録を写すため）。
 * 元の行が行動でない（AIの行を行動にする）依頼と、同じ出典・受付IDの再送はundefined（再送は保存済みの入力を返すだけ）。
 */
export async function movedActionSourceLocked(config: HubConfig, vault: Vault, request: { source: string; sourceEventId?: string; meta?: Record<string, string> }): Promise<string | undefined> {
  const from = actionSource({ kind: 'action', meta: request.meta });
  if (!from) return undefined;
  const inputs = await readInputs(config), original = inputs.find(i => i.id === from.input_id && i.kind === 'action');
  if (request.sourceEventId !== undefined && inputs.some(i => i.source === request.source && i.source_event_id === request.sourceEventId)) return undefined;
  // 問いとして足し直せるのは、本人が足した問い（別のプロジェクトへ移すとき）だけ。次の一手やAIの行を問いに変える操作はない。
  if (actionSection(request) === 'open' && !(original && actionSection(original) === 'open')) throw new ItemTargetError({ code: 'item-missing' }, '別のプロジェクトへ移せるのは、本人が追加した問いだけです。再読込して確かめてください');
  if (!original) return undefined;
  // 問いを次の一手として足し直す依頼も断る（欄を知らない古い端末の「移す」など）。黙って欄が変わり、並べた選択肢も失われるため。
  if (actionSection(original) !== actionSection(request)) throw new ItemTargetError({ code: 'item-missing' }, '本人が追加した問いは、次の一手としては移せません。アプリを更新するか、未解決のまま別のプロジェクトへ移してください');
  // 同じ行動を2回移すと、行動が2つになり、後の行動には記録が写らない。
  if (inputs.some(i => actionSource(i)?.input_id === original.id)) throw new ItemTargetError({ code: 'item-missing' }, 'この行動は既に別の置き場へ移しています。再読込して、移した先で操作してください');
  const scope = original.project === undefined ? UNASSIGNED_SCOPE : resolveProject(await readProjects(config), original.project);
  let items: NowItem[] = [];
  try { items = (await readNowItems(vault, scope))?.items ?? []; } catch { /* 壊れた一覧では元の行動を確かめられない。 */ }
  const item = items.find(i => i.action && i.input_id === original.id);
  if (!item) throw new ItemTargetError({ code: 'item-missing' }, '移す行動が一覧にありません。再読込して確かめてください');
  // 片付けた行動は移さない（移すと元の完了・却下の記録が一覧から消え、移した先に未解決として出るため）。
  if (item.resolution) {
    const state = item.resolution.action === 'exclude' ? 'excluded' as const : 'resolved' as const;
    throw new ItemTargetError({ code: 'item-closed', state }, `この行動は既に${state === 'excluded' ? '却下' : '完了'}しています。未解決へ戻してから移してください`);
  }
  return item.key;
}

/**
 * プロジェクトの作成に添えた最初の次の一手が引き取る行のうち、本人の行動でない行（AIが読み取った行）を、作成の前に確かめる（Writerロック内）。
 * 項目キーで指された行が、今の一覧に同じ根拠・同じ本文で未解決のまま載っているときだけ受け付ける
 * （ほかの端末で却下した行や、既に行動にして一覧から外れた行から、プロジェクトだけを作らない）。
 * 本人の行動を指す依頼はmovedActionSourceLockedが確かめる。項目キーのない行（NOWの「提案」）は一覧から特定できないので確かめない。
 */
export async function assertTakeableRowLocked(config: HubConfig, vault: Vault, request: { meta?: Record<string, string> }): Promise<void> {
  const from = actionSource({ kind: 'action', meta: request.meta });
  if (!from?.key) return;
  if ((await readInputs(config)).some(i => i.id === from.input_id && i.kind === 'action')) return;
  const row = await findSourceRow(config, vault, from.key);
  if (!row || row.item.input_id !== from.input_id || row.item.text !== from.text) throw new ItemTargetError({ code: 'item-missing' }, '次の一手にする行が一覧にありません（既に「やることに確定」したか、整理し直された可能性があります）。再読込して確かめてください');
  if (row.item.resolution) {
    const state = row.item.resolution.action === 'exclude' ? 'excluded' as const : 'resolved' as const;
    throw new ItemTargetError({ code: 'item-closed', state }, `この行は既に${state === 'excluded' ? '却下' : '完了'}しています。未解決へ戻してから操作してください`);
  }
}

/**
 * もう済んでいる提案を完了にする依頼（done）が指す行を、保存の前に確かめる（Writerロック内）。
 * 今のどれかのプロジェクトの「提案」に、同じ根拠・同じ本文で載っているときだけ受け付ける
 * （ほかの端末で引き取った・断った・まとめた提案を、二重に完了と数えない）。同じ出典・受付IDの再送は確かめない（保存済みの入力を返すだけ）。
 */
export async function assertDoneProposalLocked(config: HubConfig, vault: Vault, request: Parameters<typeof actionDoneProblem>[0] & { source: string; sourceEventId?: string }): Promise<void> {
  const from = actionSource({ kind: 'action', meta: request.meta });
  // 組み合わせの誤った依頼は、原文の保存の検査が断る。
  if (!from || actionDoneProblem(request) !== undefined) return;
  const inputs = await readInputs(config);
  if (request.sourceEventId !== undefined && inputs.some(i => i.source === request.source && i.source_event_id === request.sourceEventId)) return;
  // 引き取った行動を保存した後、一覧の作り直しの前に止まった依頼があると、一覧にはまだ提案が残っている。保存済みの行動も確かめる。
  const taken = inputs.some(i => { const s = actionSource(i); return s?.input_id === from.input_id && s.text === from.text; });
  if (!taken) for (const { id } of await readProjects(config)) {
    try { if ((await readNowItems(vault, id))?.proposals?.some(p => p.input_id === from.input_id && p.text === from.text)) return; } catch { /* 壊れた一覧では確かめられない。 */ }
  }
  throw new ItemTargetError({ code: 'item-missing' }, '済んだことにする提案が一覧にありません（既に「やることに確定」したか、断ったか、整理し直された可能性があります）。再読込して確かめてください');
}
/** もう済んでいた提案から引き取った行動の、完了の記録の受付ID（行動の入力ID）。 */
const actionDoneEvent = (inputId: string) => `action-done:${inputId}`;
/**
 * もう済んでいた提案から引き取った行動を、完了として記録する（Writerロック内。NOWの再生成の前に呼ぶ）。
 * 同じ行動の再送では、その行動に完了などの記録が1件でもあれば何もしない（その後に本人が未解決へ戻したものを、再送で完了に戻さない）。
 */
export async function writeActionDoneLocked(vault: Vault, action: { inputId: string; scope?: string; text: string; source: string }): Promise<void> {
  if ((await readItemResolutions(vault, { raw: true })).some(r => r.input_id === action.inputId)) return;
  const scope = action.scope ?? UNASSIGNED_SCOPE;
  await writeItemResolutionLocked(vault, {
    schema_version: 1, id: `RES-${ulid()}`, project_id: scope, item_key: itemKey(scope, 'next', action.inputId, action.text), section: 'next', text: action.text, input_id: action.inputId,
    action: 'resolve', source: action.source, source_event_id: actionDoneEvent(action.inputId), created_at: new Date().toISOString(),
  });
}

/** 元の行が載っている置き場と、その項目一覧。キーは置き場ごとに異なるので、見つかるのは1か所だけ。 */
async function findSourceRow(config: HubConfig, vault: Vault, key: string): Promise<{ scope: string; items: NowItem[]; item: NowItem } | undefined> {
  for (const scope of [UNASSIGNED_SCOPE, ...(await readProjects(config)).map(p => p.id)]) {
    let items: NowItem[];
    try { items = (await readNowItems(vault, scope))?.items ?? []; } catch { continue; }
    const item = items.find(i => i.key === key);
    if (item) return { scope, items, item };
  }
  return undefined;
}
