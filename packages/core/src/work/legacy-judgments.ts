import { localDate } from '../day-rule.js';
import { collectDecisions, readDecisionMarks } from '../decisions.js';
import { latestDecisionChecks, readDecisionChecks } from '../item-decision-checks.js';
import { decisionsByResolution, type ItemOptionsRecord } from '../item-options.js';
import { type ItemResolution, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import type { Vault } from '../storage.js';
import type { LegacyJudgment } from './legacy.js';
import type { WorkItem } from './model.js';

/** 旧版で書いた結論と選択肢から選んだ結論を、解決した記録のIDで引く。単に閉じただけの問いを決定にしない。 */
export async function legacyJudgments(vault: Vault, resolutions: ItemResolution[], options: ItemOptionsRecord[],
  owners: Map<string, WorkItem>, problems: string[], replacedBy?: Map<string, string>): Promise<LegacyJudgment[]> {
  const checks = await readDecisionChecks(vault), marks = await readDecisionMarks(vault);
  problems.push(...checks.problems, ...marks.problems);
  const projects = collectDecisions({ resolutions, options, marks: marks.records, checks: checks.records, day: vault.config });
  const active = new Set<string>(), superseded = new Set<string>();
  for (const { current, redecided } of projects.values()) {
    for (const d of current) active.add(d.resolution_id);
    for (const d of redecided) {
      superseded.add(d.resolution_id);
      if (d.redecided) replacedBy?.set(d.resolution_id, d.redecided.resolution_id);
    }
  }
  const chosen = decisionsByResolution(options, resolutions), checked = latestDecisionChecks(checks.records);
  const included = new Set(marks.records.filter(m => m.action === 'include').map(m => m.resolution));
  const result: LegacyJudgment[] = [];
  for (const r of resolutions) {
    if (r.section !== 'open' || r.action !== 'resolve') continue;
    const item = owners.get(r.input_id), decision = chosen.get(r.id), check = checked.get(r.id);
    const live = active.has(r.id), replaced = superseded.has(r.id);
    if (!decision && !included.has(r.id) && !check && !live && !replaced) continue;
    const state = replaced ? 'superseded' : !live ? 'withdrawn' : decision ? 'active' : 'legacy';
    result.push({
      resolution_id: r.id, item_key: r.item_key, input_id: r.input_id, question: r.text, state,
      project_id: r.project_id === UNASSIGNED_SCOPE ? null : r.project_id, decided_on: localDate(r.created_at, vault.config),
      ...(item ? { item_id: item.item_id } : {}),
      ...(decision ? { conclusion: decision.chosen.label, ...(decision.reason ? { reason: decision.reason } : {}),
        ...(decision.others.length ? { alternatives: decision.others.map(o => o.label) } : {}) } : {}),
      ...(check && check.outcome !== 'good' && check.outcome !== 'bad' ? { review_on: check.check_on } : {}),
    });
  }
  return result.reverse();
}
