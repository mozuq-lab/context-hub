import { buildDeclineIndex, readCandidateDeclines } from '../candidate-declines.js';
import { readCorrectionChains } from '../corrections.js';
import { localDate } from '../day-rule.js';
import { itemBlockRecordSchema } from '../item-blocks.js';
import { itemMarkKinds, type ItemMarkRecord } from '../item-mark-kinds.js';
import { readItemNotes } from '../item-notes.js';
import { itemOptionsRecordSchema, type ItemOptionsRecord } from '../item-options.js';
import { activeResolutions, closedMergeWindows, readItemResolutions, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { itemScheduleSchema, readItemOccurrences, takenOverRecordIds } from '../item-schedules.js';
import { readMemoSplitState } from '../memo-splits.js';
import { mergeTargets, readProjects } from '../projects.js';
import { Vault } from '../storage.js';
import { legacyActions } from './legacy-actions.js';
import { legacyJudgments } from './legacy-judgments.js';
import { legacyToday } from './legacy-today.js';
import type { HubConfig } from '../types.js';
import type { WorkItem, WorkPick } from './model.js';

export interface LegacyJudgment {
  resolution_id: string; project_id: string | null; input_id: string; item_key: string; item_id?: string;
  question: string; decided_on: string; conclusion?: string; reason?: string; alternatives?: string[];
  review_on?: string; state: 'active' | 'superseded' | 'withdrawn' | 'legacy';
}

/** 本人の印が残る旧項目。本人が担当や種類を確定した行動・問いとは別にたどる。 */
export interface LegacyTracked {
  item_key: string; project_id: string | null; input_id: string;
  marks: string[]; review_on?: string; due?: string; repeat?: WorkItem['repeat'];
}
export interface LegacyWork {
  items: WorkItem[]; picks: WorkPick[]; judgments: LegacyJudgment[];
  tracked: LegacyTracked[]; handled_keys: string[]; problems: string[];
}

/**
 * 旧版の本人操作を読む。再生成できる項目一覧の行から本人の行動は作らず、別名と今日の選択の照合だけに使う。
 * 保存もモデル呼び出しも行わない。複数の一覧で同じ世代を使うときは、呼び出し元の書き込みロックの中で読む。
 */
export async function readLegacyWork(config: HubConfig, now = new Date()): Promise<LegacyWork> {
  const vault = new Vault(config), problems: string[] = [];
  const projects = await readProjects(config), merged = mergeTargets(projects), scopes = [UNASSIGNED_SCOPE, ...projects.map(p => p.id)];
  const chains = await readCorrectionChains(config), splits = await readMemoSplitState(vault);
  const { items, owners, aliases, currentInputs } = legacyActions(chains, scopes, merged, await closedMergeWindows(vault, merged), splits, problems);
  const resolutions = await readItemResolutions(vault), resolved = activeResolutions(resolutions);
  const handled = new Set([...aliases.keys(), ...resolved.keys()]);
  const declined = await readCandidateDeclines(vault);
  problems.push(...declined.problems);
  for (const row of buildDeclineIndex(declined.records, merged, splits).active) handled.add(row.item_key);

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

  // 各印の有効・解除を既存の定義で読み、相手名・補足などの個人的な値は写さない。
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
    if (!row.marks.includes('notes')) row.marks.push('notes');
  }

  const judgments = await legacyJudgments(vault, resolutions, options, owners, problems);
  const decisions = new Set(judgments.filter(j => j.conclusion).map(j => j.resolution_id));
  const reopened = new Map<string, number>();
  for (const r of resolutions) {
    const item = owners.get(r.input_id);
    if (!item) continue;
    if (r.action === 'reopen') reopened.set(item.item_id, Date.parse(r.created_at));
    item.state = r.action === 'reopen' ? 'open' : r.action === 'exclude' ? 'cancelled'
      : item.kind === 'task' ? 'completed' : decisions.has(r.id) ? 'decided' : 'closed';
  }
  const rounds = await readItemOccurrences(vault), lastRound = new Map<string, string>();
  problems.push(...rounds.problems);
  for (const r of rounds.records) {
    const item = owners.get(r.input_id) ?? aliases.get(r.item_key);
    if (!item) continue;
    if (r.action === 'done') (item.completed_dates ??= []).push(r.due);
    const on = localDate(r.created_at, config);
    if (on > (lastRound.get(item.item_id) ?? '')) lastRound.set(item.item_id, on);
  }
  const picks = await legacyToday(vault, now, { aliases, merged, reopened, lastRound, handled, problems, target });
  return { items, picks, judgments, tracked: [...tracked.values()].filter(row => !resolved.has(row.item_key)), handled_keys: [...handled].sort(), problems };
}
