import { todayIn } from '../day-rule.js';
import { hash } from '../storage.js';
import type { ScreenState } from '../screen-state.js';
import type { HubConfig } from '../types.js';
import { visiblePicks } from './items.js';
import type { WorkDecision, WorkItem } from './model.js';
import type { WorkData } from './service.js';

/**
 * 正本の同じ読み取りから、本人用の一覧・履歴・確認先をまとめる。画面を開くたびに判定を変えない。
 * 生成日時だけが変わっても世代は変えず、日付の区切りを越えたら選択と通知を数え直す。
 * 本人の補足や理由も含むため、このままAIへは渡さない。
 */
export function buildWorkView(config: HubConfig, data: WorkData, now = new Date(),
  confirm: Pick<ScreenState['confirm'], 'unread' | 'conflicts' | 'questions' | 'replies' | 'policies' | 'proposals'> = {
    unread: { total: 0, rows: [] }, conflicts: { total: 0, rows: [] }, questions: { total: 0, rows: [] },
    replies: { total: 0, rows: [] }, policies: { total: 0, rows: [] }, proposals: { total: 0, rows: [] },
  }) {
  const day = todayIn(config, now);
  // 問いの終了と結論の確定など、複数の変更をまとめて確定した依頼も1行だけにする。
  const history = data.history.filter(c => !c.result.deduped).map(({ sequence, request_id, action, recorded_at, result }) => {
    const { deduped: _deduped, ...ids } = result;
    return { sequence, request_id, action, recorded_at, ...ids };
  }).reverse();
  const { tracked, problems } = data.legacy;
  // 旧結論も画面のID順から引けるようにする。結論を書かなかった旧判断には決定IDを付けない。
  const judgments = data.legacy.judgments.map(row => {
    const key = row.resolution_id.slice(4);
    return { ...row, ...(row.conclusion ? { decision_id: 'WD-' + key, series_id: 'WS-' + key } : {}) };
  });
  const active = judgments.flatMap(j => j.state === 'active' && j.decision_id ? [j.decision_id] : []);
  const content = structuredClone({
    schema_version: 1 as const, day, head: data.head, project_ids: data.project_ids, items: data.items, picks: visiblePicks(data, day),
    candidates: data.candidates, changes: data.changes, replies: data.replies, series: data.series, decisions: data.decisions,
    active_decision_ids: [...data.activeDecisions.map(d => d.decision_id), ...active], corrections: data.corrections,
    judgments, tracked, problems, history, confirm,
    ...(data.past ? { past_candidate_ids: data.candidates.filter(c => data.past!.includes(c.candidate_id)).map(c => c.candidate_id) } : {}),
  });
  return { ...content, generation: hash(JSON.stringify(content)), generated_at: now.toISOString() };
}
export type WorkView = ReturnType<typeof buildWorkView>;

/** 旧版の結論には、本人が解決した記録からたどれるIDを付ける。結論なしの旧判断は履歴に残す。 */
function listedDecisions(view: WorkView): WorkDecision[] {
  const active = new Set(view.active_decision_ids);
  const decisions = view.decisions.filter(d => d.state === 'active' && active.has(d.decision_id));
  const sources = new Map(view.items.map(i => [i.item_id, i.sources]));
  for (const row of view.judgments) {
    if (!row.decision_id || !row.series_id || !row.conclusion || !active.has(row.decision_id)) continue;
    decisions.push({
      decision_id: row.decision_id, series_id: row.series_id, project_id: row.project_id, state: 'active', conclusion: row.conclusion,
      sources: row.item_id ? sources.get(row.item_id) ?? [] : [], ...(row.item_id ? { item_id: row.item_id } : {}),
      ...(row.review_on ? { review_on: row.review_on } : {}), ...(row.reason ? { reason: row.reason } : {}),
      ...(row.alternatives ? { alternatives: row.alternatives } : {}),
    });
  }
  return decisions;
}

const normalized = (s: string) => s.normalize('NFKC').toLowerCase().trim();
const remaining = (i: WorkItem) => i.state === 'open' || i.state === 'held';

/**
 * 本人の項目だけを残件に数える。旧版の印と新しい記入欄はどちらも同じ項目IDでたどる。
 * 検索は本人の文・有効な結論・求められた候補の引用だけ。本人の補足・相手名・理由を検索に使わない。
 */
export function selectWork(view: WorkView, options: { project_id?: string | null; query?: string; candidates?: boolean } = {}) {
  const query = normalized(options.query ?? '');
  const matches = (project: string | null, text: string) =>
    (options.project_id === undefined || project === options.project_id) && (!query || normalized(text).includes(query));
  const items = view.items.filter(i => remaining(i) && matches(i.project_id, i.text));
  const decisions = listedDecisions(view).filter(d => matches(d.project_id, d.conclusion));
  const all = new Map(view.items.map(i => [i.item_id, i]));
  const someday = (i: WorkItem) => i.marks.includes('someday');
  const waiting = (i: WorkItem) => !!i.waiting_for || i.marks.includes('wait');
  const delegated = (i: WorkItem) => !!i.delegated_to || i.marks.includes('delegation');
  const blocked = (i: WorkItem) => i.prerequisites?.some(id => !all.has(id) || remaining(all.get(id)!)) ?? i.marks.includes('blocks');
  // 以前の印が残っていても、「いつかやる」に移した行を今日の欄へ戻さない。
  const shown = new Set(items.filter(i => !someday(i)).map(i => i.item_id));
  const ids = (test: (i: WorkItem) => boolean) => items.filter(test).map(i => i.item_id);
  const open = items.filter(i => i.state === 'open');
  const due = items.filter(i => !someday(i) && i.due && i.due <= view.day)
    .sort((a, b) => a.due!.localeCompare(b.due!) || a.item_id.localeCompare(b.item_id));
  const progress = open.filter(i => i.marks.includes('progress') && !someday(i) && !waiting(i) && !delegated(i) && !blocked(i))
    .sort((a, b) => a.item_id.localeCompare(b.item_id));

  // 共有された本人の選択順を守り、その後に期限・進行中を足す。複数の理由を1行にまとめる。
  const today = new Map<string, Set<string>>(), carry = new Set<string>();
  const add = (id: string, reason: string) => {
    const reasons = today.get(id) ?? new Set<string>();
    reasons.add(reason);
    today.set(id, reasons);
  };
  for (const pick of view.picks) {
    if (!shown.has(pick.item_id)) continue;
    if (!pick.carry) add(pick.item_id, 'selected');
    else if (!today.has(pick.item_id)) carry.add(pick.item_id);
  }
  for (const i of due) if (i.state === 'open') add(i.item_id, i.due === view.day ? 'due' : 'overdue');
  for (const i of progress) add(i.item_id, 'progress');

  const reviewing = new Set(view.items.filter(remaining).map(i => i.base_decision_id));
  return {
    generation: view.generation, day: view.day, items, decisions,
    counts: { tasks: open.filter(i => i.kind === 'task').length, questions: open.filter(i => i.kind === 'question').length, decisions: decisions.length },
    today: [...today].map(([item_id, reasons]) => ({ item_id, reasons: [...reasons] })), carry: [...carry],
    selection_scope: 'shared' as const, due: due.map(i => i.item_id), held: ids(i => i.state === 'held'),
    review: {
      items: ids(i => !!i.review_on && i.review_on <= view.day),
      decisions: decisions.filter(d => d.review_on && d.review_on <= view.day).map(d => d.decision_id),
    },
    reconsidering: decisions.filter(d => reviewing.has(d.decision_id)).map(d => d.decision_id),
    waiting: ids(i => !someday(i) && waiting(i)), delegated: ids(i => !someday(i) && delegated(i)),
    blocked: ids(i => !someday(i) && blocked(i)), someday: ids(someday),
    ...(options.candidates ? { candidates: view.candidates.filter(c => matches(c.project_id, c.quote)) } : {}),
  };
}
