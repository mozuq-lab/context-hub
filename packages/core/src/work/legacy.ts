import { buildDeclineIndex, readCandidateDeclines } from '../candidate-declines.js';
import { readCorrectionChains } from '../corrections.js';
import { localDate } from '../day-rule.js';
import { itemBlockRecordSchema } from '../item-blocks.js';
import { itemMarkKinds, type ItemMarkRecord } from '../item-mark-kinds.js';
import { readItemNotes } from '../item-notes.js';
import { itemOptionsRecordSchema, type ItemOptionsRecord } from '../item-options.js';
import { activeResolutions, closedMergeWindows, readItemResolutions, type ItemResolution, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { itemScheduleSchema, readItemOccurrences, takenOverRecordIds } from '../item-schedules.js';
import { readMemoSplitState } from '../memo-splits.js';
import { mergeTargets, readProjects } from '../projects.js';
import { Vault } from '../storage.js';
import { legacyActions, legacySource } from './legacy-actions.js';
import { legacyJudgments } from './legacy-judgments.js';
import { legacyToday } from './legacy-today.js';
import type { HubConfig } from '../types.js';
import type { WorkItem, WorkPick } from './model.js';

export interface LegacyJudgment {
  resolution_id: string; project_id: string | null; input_id: string; item_key: string; item_id?: string;
  question: string; decided_on: string; conclusion?: string; reason?: string; alternatives?: string[];
  review_on?: string; state: 'active' | 'superseded' | 'withdrawn' | 'legacy';
  report?: Pick<ItemResolution, 'action' | 'section' | 'created_at'> & { source_ref?: WorkItem['sources'][number] };
}

/** 本人の印が残る旧項目。本人が担当や種類を確定した行動・問いとは別にたどる。 */
export interface LegacyTracked {
  item_key: string; project_id: string | null; input_id: string;
  marks: string[]; review_on?: string; due?: string; repeat?: WorkItem['repeat']; legacy_marks?: WorkItem['legacy_marks'];
}
/** 切り替え時に本人用の正本へ渡す値。通常の比較表示と差分の説明には載せない。 */
export interface LegacyDetails {
  marks: Map<string, Record<string, unknown>>;
  declined: string[];
  reports: LegacyJudgment[];
  resolutions: { item_key: string; resolution_id: string; item_id?: string; action: string }[];
  sources: Map<string, WorkItem['sources'][number]>;
  replacedBy: Map<string, string>;
}

export interface LegacyWork {
  items: WorkItem[]; picks: WorkPick[]; judgments: LegacyJudgment[];
  tracked: LegacyTracked[]; handled_keys: string[]; problems: string[];
}

/**
 * 旧版の本人操作を読む。再生成できる項目一覧の行から本人の行動は作らず、別名と今日の選択の照合だけに使う。
 * 保存もモデル呼び出しも行わない。複数の一覧で同じ世代を使うときは、呼び出し元の書き込みロックの中で読む。
 */
export async function readLegacyWork(config: HubConfig, now = new Date(), details?: LegacyDetails): Promise<LegacyWork> {
  const vault = new Vault(config), problems: string[] = [];
  const projects = await readProjects(config), merged = mergeTargets(projects), scopes = [UNASSIGNED_SCOPE, ...projects.map(p => p.id)];
  const chains = await readCorrectionChains(config), splits = await readMemoSplitState(vault);
  const { items, owners, aliases, currentInputs } = legacyActions(chains, scopes, merged, await closedMergeWindows(vault, merged), splits, problems);
  const resolutions = await readItemResolutions(vault), resolved = activeResolutions(resolutions);
  const handled = new Set([...aliases.keys(), ...resolved.keys()]);
  const declined = await readCandidateDeclines(vault);
  problems.push(...declined.problems);
  for (const row of buildDeclineIndex(declined.records, merged, splits).active) {
    handled.add(row.item_key);
    details?.declined.push(row.item_key);
  }

  // 同じ入力にある別の行を巻き込まないよう、行動だけを入力IDで引く。提案の印は項目キー単位で残す。
  const tracked = new Map<string, LegacyTracked>();
  function target(r: { project_id: string; input_id: string; item_key: string }): WorkItem | LegacyTracked {
    handled.add(r.item_key);
    const item = owners.get(r.input_id) ?? aliases.get(r.item_key);
    if (item) return item;
    const old = tracked.get(r.item_key);
    if (old) return old;
    const row: LegacyTracked = { project_id: r.project_id === UNASSIGNED_SCOPE ? null : r.project_id, input_id: r.input_id, item_key: r.item_key, marks: [] };
    tracked.set(r.item_key, row);
    return row;
  }

  function marks(row: WorkItem | LegacyTracked) {
    const key = 'item_id' in row ? row.item_id : row.item_key;
    if (!details!.marks.has(key)) details!.marks.set(key, {});
    return details!.marks.get(key)!;
  }
  function append(row: WorkItem | LegacyTracked, field: string, value: unknown) {
    if (details) ((marks(row)[field] ??= []) as unknown[]).push(value);
  }
  // 各印の有効・解除を既存の定義で読む。引き取りや移動で外れた印は移行でも復活させない。
  const options: ItemOptionsRecord[] = [];
  for (const kind of itemMarkKinds) {
    const read = await kind.read(vault);
    problems.push(...read.problems);
    const latest = new Map<string, ItemMarkRecord>(), copied = takenOverRecordIds(read.records);
    for (const r of read.records) {
      if (kind.kind === 'options') options.push(itemOptionsRecordSchema.parse(r));
      const owner = owners.get(r.input_id) ?? aliases.get(r.item_key);
      // 前提条件・節目・選択肢は置き場や種類によって写さない。引き取り先に実際に残された印だけを読む。
      if (owner && kind.takeOver !== 'always' && !currentInputs.has(r.input_id)) continue;
      latest.set(owner?.item_id ?? r.item_key, r);
    }
    for (const r of latest.values()) {
      if (kind.cleared(r) || copied.has(r.id)) continue;
      const row = target(r);
      row.marks.push(kind.kind);
      if (details) {
        const values = Object.fromEntries(kind.fields.filter(k => r[k] !== undefined).map(k => [k, r[k]]));
        marks(row)[kind.kind] = kind.fields.length === 1 ? values[kind.fields[0]] : values;
      }
      if (kind.kind === 'schedule') {
        const schedule = itemScheduleSchema.parse(r);
        if (schedule.due) row.due = schedule.due;
        if (schedule.review_after) row.review_on = schedule.review_after;
        if (schedule.repeat) row.repeat = schedule.repeat;
      }
      if (!('item_id' in row)) continue;
      if (kind.kind === 'options') row.options = itemOptionsRecordSchema.parse(r).options?.list.map(o => o.label);
      if (kind.kind === 'milestone' && typeof r.milestone === 'string') row.milestone = r.milestone;
      if (kind.kind === 'blocks') {
        const after = itemBlockRecordSchema.parse(r).after ?? [];
        row.prerequisites = [...new Set(after.flatMap(ref => aliases.get(ref.item_key)?.item_id ?? []))];
      }
    }
  }
  for (const note of await readItemNotes(vault, chains.map(c => c.root))) {
    const row = target(note);
    append(row, 'notes', note.note);
    if (!row.marks.includes('notes')) row.marks.push('notes');
  }

  const judgments = await legacyJudgments(vault, resolutions, options, owners, problems, details?.replacedBy);
  const recorded = new Set(judgments.map(j => j.resolution_id));
  const decisions = new Set(judgments.filter(j => j.conclusion).map(j => j.resolution_id));
  const reopened = new Map<string, number>();
  const origins = new Map(details && chains.map(c => [c.root.id, c]));
  for (const r of resolutions) {
    const item = owners.get(r.input_id);
    if (details) {
      details.resolutions.push({ item_key: r.item_key, resolution_id: r.id, action: r.action, ...(item && { item_id: item.item_id }) });
      // 判断時の版に結び付ける。後から訂正した原文で、当時の結論の根拠を置き換えない。
      const origin = origins.get(r.input_id);
      const at = origin && [origin.root, ...origin.revisions].filter(i => Date.parse(i.received_at) <= Date.parse(r.created_at)).at(-1);
      const source = origin && at && legacySource(origin.root, at, r.text);
      if (source && decisions.has(r.id)) details.sources.set(r.id, source);
      // AIの行だけに残した解決や再開も、本人が実際に行った操作として残す。行動や結論にはしない。
      if (!item && !recorded.has(r.id)) {
        const canConfirm = source && resolved.get(r.item_key)?.id === r.id && r.action === 'resolve' && r.section === 'open';
        details.reports.push({
          resolution_id: r.id, item_key: r.item_key, input_id: r.input_id, question: r.text, state: 'legacy',
          project_id: r.project_id === UNASSIGNED_SCOPE ? null : r.project_id, decided_on: localDate(r.created_at, config),
          report: { action: r.action, section: r.section, created_at: r.created_at, ...(canConfirm && { source_ref: source }) },
        });
      }
    }
    if (!item) continue;
    append(item, 'resolutions', { id: r.id, action: r.action, section: r.section, text: r.text, created_at: r.created_at,
      ...(r.reason && { reason: r.reason }), ...(r.note && { note: r.note }), ...(r.not_doing_line && { not_doing_line: r.not_doing_line }) });
    if (r.action === 'reopen') reopened.set(item.item_id, Date.parse(r.created_at));
    item.state = r.action === 'reopen' ? 'open' : r.action === 'exclude' ? 'cancelled'
      : item.kind === 'task' ? 'completed' : decisions.has(r.id) ? 'decided' : 'closed';
  }
  const rounds = await readItemOccurrences(vault), lastRound = new Map<string, string>();
  problems.push(...rounds.problems);
  for (const r of rounds.records) {
    const item = owners.get(r.input_id) ?? aliases.get(r.item_key);
    if (!item) continue;
    append(item, 'occurrences', { id: r.id, action: r.action, due: r.due, next_due: r.next_due, created_at: r.created_at });
    if (r.action === 'done') (item.completed_dates ??= []).push(r.due);
    const on = localDate(r.created_at, config);
    if (on > (lastRound.get(item.item_id) ?? '')) lastRound.set(item.item_id, on);
  }
  const picks = await legacyToday(vault, now, { aliases, merged, reopened, lastRound, handled, problems, target });
  return { items, picks, judgments, tracked: [...tracked.values()].filter(row => !resolved.has(row.item_key)), handled_keys: [...handled].sort(), problems };
}
