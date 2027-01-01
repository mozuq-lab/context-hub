import { selectWork, type WorkView } from './views.js';

/** 同じ項目が複数の欄にあっても本文は一度だけ。欄の順序はIDで渡す。 */
export function workScreen(view: WorkView) {
  const { items, decisions, candidates, ...summary } = selectWork(view, { candidates: true });
  return {
    schema_version: 1 as const, generation: view.generation, day: view.day, generated_at: view.generated_at,
    view, summary: { ...summary, item_ids: items.map(i => i.item_id), decision_ids: decisions.map(d => d.decision_id),
      candidate_ids: candidates!.map(c => c.candidate_id) },
  };
}
export type WorkScreen = ReturnType<typeof workScreen>;

const safe = (s: string) => s.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[\\`*_{}[\]()<>!|#~]/g, '\\$&');
const reasons = new Map([['selected','本人の選択'], ['due','今日が期日'], ['overdue','期限超過'], ['progress','取りかかり中']]);

/** 比較用HOMEとNOW。旧形式のページや本人の追記には触れない。 */
export function workMarkdown(view: WorkView, project_id?: string | null) {
  const rows = selectWork(view, { project_id, candidates: true });
  const { counts, items, decisions } = rows;
  const lines = [
    '# ' + (project_id === undefined ? 'HOME' : 'NOW ' + (project_id ?? '所属未定')) + (view.past_candidate_ids ? '（本人向け）' : '（比較用・本人向け）'),
    '', '業務日 ' + view.day + ' / 生成日時 ' + view.generated_at, '', '世代 ' + view.generation,
    '', '端末内の選択は対象外です。AIの提案は未検証で、残件に含めません。',
    '', '## 今日（' + rows.today.length + '）',
  ];
  const byId = new Map(items.map(i => [i.item_id, i]));
  for (const { item_id, reasons: why } of rows.today) {
    lines.push('- ' + item_id + ' ' + safe(byId.get(item_id)!.text) + '（' + why.map(r => reasons.get(r)).join('・') + '）');
  }
  for (const [kind, title, count] of [['task','やること',counts.tasks], ['question','検討中',counts.questions], ['held','保留中',rows.held.length]] as const) {
    lines.push('', '## ' + title + '（' + count + '）');
    for (const i of items.filter(i => kind === 'held' ? i.state === 'held' : i.state === 'open' && i.kind === kind)) {
      const labels = [rows.waiting.includes(i.item_id) && '連絡待ち', rows.delegated.includes(i.item_id) && '委任中',
        rows.blocked.includes(i.item_id) && '先待ち', rows.someday.includes(i.item_id) && 'いつかやる',
        rows.review.items.includes(i.item_id) && '見直す', rows.carry.includes(i.item_id) && '持ち越し未選択',
        i.due && '期日 ' + i.due, ...i.sources.map(s => s.revision)];
      lines.push(['-', i.item_id, safe(i.text), ...labels].filter(Boolean).join(' '));
    }
  }
  lines.push('', '## 決めたこと（' + counts.decisions + '）');
  for (const d of decisions) {
    lines.push(['-', d.decision_id, safe(d.conclusion), rows.reconsidering.includes(d.decision_id) && '見直し中',
      rows.review.decisions.includes(d.decision_id) && '見直す', d.item_id, ...d.sources.map(s => s.revision)].filter(Boolean).join(' '));
  }
  lines.push('', '## AIからの提案（未検証）');
  const past = new Set(view.past_candidate_ids);
  for (const c of rows.candidates!) lines.push('- ' + (past.has(c.candidate_id) ? '過去の読み取り ' : '') + c.candidate_id + ' ' + (c.kind === 'task' ? '行動' : '問い') + ' ' +
    safe(c.title ?? c.quote) + ' ' + c.source_ref.revision);
  return lines.join('\n') + '\n';
}
