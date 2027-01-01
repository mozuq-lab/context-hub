import { isDeepStrictEqual } from 'node:util';
import type { HubConfig } from '../types.js';
import { itemDelegationSchema } from '../item-delegations.js';
import { itemWaitingSchema } from '../item-waits.js';
import { PREFERENCES_MAX_BYTES } from '../client-preferences.js';
import { readLegacyWork, type LegacyDetails, type LegacyWork } from './legacy.js';
import { decisionSchema, itemSchema, type WorkItem, type WorkSeries, type WorkState } from './model.js';

export interface LegacyMapping {
  item_key: string; item_id?: string; resolution_id?: string; decision_id?: string; series_id?: string;
}

interface Report {
  mapping: LegacyMapping[]; warnings: string[]; conflicts: string[]; exclusions: string[];
}

/** 本文では結び付けない。対応する旧キーと、比較用に発行済みの本人項目IDを両方引き継ぐ。 */
function transferItems(state: WorkState, legacy: LegacyWork, details: LegacyDetails, report: Report) {
  const byId = new Map(state.items.map(i => [i.item_id, i]));
  const names = new Map<string, string>(), keys = new Map<string, string>();
  function alias(key: string, itemId: string) {
    const other = keys.get(key);
    if (other && other !== itemId) report.conflicts.push('旧キーの移行先が複数あります。' + key + ' ' + other + ' ' + itemId);
    keys.set(key, itemId);
  }
  for (const reply of state.replies) {
    if (reply.state !== 'linked' || !reply.item_id) continue;
    for (const key of reply.candidate.legacy_keys) alias(key, reply.item_id);
  }
  function index(item: WorkItem) {
    const name = item.text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
    const duplicate = names.get(name);
    if (duplicate && duplicate !== item.item_id) report.warnings.push('同文のため重複の可能性があります。別件のまま残します。' + duplicate + ' ' + item.item_id);
    names.set(name, item.item_id);
    for (const key of item.legacy_keys) alias(key, item.item_id);
  }
  for (const item of state.items) index(item);
  const imported = new Set<string>();
  for (const { legacy: _old, ...row } of legacy.items) {
    const id = row.item_id, marks = details.marks.get(id);
    for (const item_key of row.legacy_keys) report.mapping.push({ item_key, item_id: id });
    if (marks) {
      row.legacy_marks = marks;
      const waiting = itemWaitingSchema.safeParse(marks.wait).data;
      const assigned = itemDelegationSchema.safeParse(marks.delegation).data;
      if (waiting?.who) row.waiting_for = waiting.who;
      if (assigned?.to) row.delegated_to = assigned.to;
      if (assigned?.note) row.note = assigned.note;
      if (Array.isArray(marks.blocks) && marks.blocks.length !== row.prerequisites?.length) {
        report.warnings.push('一部の前提条件は旧キーでのみ確認できます。' + id);
      }
    }
    const parsed = itemSchema.safeParse(row);
    if (!parsed.success) {
      report.conflicts.push('本人の項目を新形式で表せません。' + id);
      continue;
    }
    const prior = byId.get(id);
    if (prior) {
      if (!isDeepStrictEqual(prior, parsed.data)) report.conflicts.push('同じIDの本人項目が変更されています。' + id);
      continue;
    }
    index(row);
    byId.set(id, parsed.data);
    state.items.push(parsed.data);
    imported.add(id);
  }
  // 比較中に新形式で選んだものを先に置く。移行をやり直しても、本人が外した選択を戻さない。
  for (const pick of legacy.picks) if (imported.has(pick.item_id)) state.picks.push(pick);
  if (state.picks.length && Buffer.byteLength(JSON.stringify({ date: state.picks[0].day, picks: state.picks })) > PREFERENCES_MAX_BYTES) {
    report.conflicts.push('今日の選択が共有できる容量を超えています。');
  }
  return byId;
}

/** 判断日や同文から系列を推測せず、旧版が記録した決め直しだけをつなぐ。結論がない解決は旧履歴に残す。 */
function transferDecisions(state: WorkState, legacy: LegacyWork, details: LegacyDetails, report: Report, items: Map<string, WorkItem>) {
  const judgments = legacy.judgments.filter(j => j.conclusion && j.state !== 'legacy');
  const explicit = new Set(judgments.map(j => j.resolution_id));
  const predecessors = new Map<string, string[]>();
  for (const [from, to] of details.replacedBy) {
    if (!explicit.has(from) || !explicit.has(to)) continue;
    if (!predecessors.has(to)) predecessors.set(to, []);
    predecessors.get(to)!.push(from);
  }
  const priorDecisions = new Map(state.decisions.map(d => [d.decision_id, d]));
  const priorSeries = new Map(state.series.map(s => [s.series_id, s]));
  const series = new Map<string, WorkSeries>();
  const transferred = new Set<string>();
  for (const j of judgments.sort((a, b) => a.resolution_id.localeCompare(b.resolution_id))) {
    const { resolution_id, item_id, item_key, question, decided_on, project_id } = j;
    const decision_id = 'WD-' + resolution_id.slice(4);
    const before = predecessors.get(resolution_id) ?? [];
    if (before.length > 1) report.warnings.push('複数の結論を決め直したため、以前の系列を個別に残します。' + resolution_id);
    const previous = before.length === 1 ? before[0] : undefined;
    const group = (previous && series.get(previous)) || { series_id: 'WS-' + resolution_id.slice(4), head_id: null, revision: 0 };
    const source = details.sources.get(resolution_id);
    const sources = (item_id && items.get(item_id)?.sources || []).filter(s => s.input_id !== source?.input_id);
    if (source) sources.push(source);
    if (!sources.length) report.warnings.push('判断時の原文を確認できません。解決の記録からたどってください。' + resolution_id);
    const result = decisionSchema.safeParse({
      decision_id, series_id: group.series_id, project_id, sources, state: j.state, conclusion: j.conclusion,
      legacy_judgment: { resolution_id, question, decided_on },
      ...(item_id && { item_id }), ...(previous && { previous_id: 'WD-' + previous.slice(4) }),
      ...(j.reason && { reason: j.reason }), ...(j.review_on && { review_on: j.review_on }),
      ...(j.alternatives && { alternatives: j.alternatives }),
    });
    if (!result.success || (item_id && !items.has(item_id))) {
      report.conflicts.push('旧版の結論を新形式で表せません。' + resolution_id);
      continue;
    }
    series.set(resolution_id, group);
    group.revision++;
    if (j.state === 'active') group.head_id = decision_id;
    const prior = priorDecisions.get(decision_id);
    if (prior && !isDeepStrictEqual(prior, result.data)) report.conflicts.push('同じIDの結論が変更されています。' + decision_id);
    if (!prior) state.decisions.push(result.data);
    transferred.add(resolution_id);
    report.mapping.push({ item_key, ...(item_id && { item_id }), resolution_id, decision_id, series_id: group.series_id });
  }
  for (const row of new Set(series.values())) {
    const prior = priorSeries.get(row.series_id);
    if (prior && !isDeepStrictEqual(prior, row)) report.conflicts.push('同じIDの系列が変更されています。' + row.series_id);
    if (!prior) state.series.push(row);
  }
  legacy.judgments = legacy.judgments.filter(j => !transferred.has(j.resolution_id));
  const kept = new Set(legacy.judgments.map(j => j.resolution_id));
  for (const row of details.reports) if (!kept.has(row.resolution_id)) legacy.judgments.push(row);
  for (const { action, ...ref } of details.resolutions) {
    if (transferred.has(ref.resolution_id)) continue;
    report.mapping.push(ref);
    if (!ref.item_id || action === 'exclude') report.exclusions.push('本人の未完了項目にはせず、旧記録に残します。' + ref.resolution_id);
  }
}

/**
 * 書き込みロック内で比較結果を渡す。印の値だけを同じ正本で再確認し、元の入力・本人操作・比較結果を変更しない。
 * 対応表と説明にはIDだけを使う。相手名・個人用のメモ・結論は本人用の移行先にだけ残す。
 */
export async function convertLegacy(config: HubConfig, original: LegacyWork, current: WorkState) {
  const state = structuredClone(current), legacy = structuredClone(original);
  const details: LegacyDetails = { marks: new Map(), declined: [], reports: [], resolutions: [], sources: new Map(), replacedBy: new Map() };
  const report: Report = { mapping: [], conflicts: [], warnings: [], exclusions: [] };
  await readLegacyWork(config, new Date(), details);
  report.conflicts.push(...legacy.problems);
  const items = transferItems(state, legacy, details, report);
  transferDecisions(state, legacy, details, report, items);
  for (const row of legacy.tracked) {
    const marks = details.marks.get(row.item_key);
    if (marks) row.legacy_marks = marks;
    report.exclusions.push('種類が未確定のため、以前から追っている項目に残します。' + row.item_key);
  }
  for (const key of details.declined) report.exclusions.push('本人が見送った候補です。' + key);
  legacy.items = [];
  legacy.picks = [];
  return { state, legacy, ...report };
}
