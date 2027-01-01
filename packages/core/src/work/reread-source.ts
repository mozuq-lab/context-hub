import { z } from 'zod';
import { chainAuthorship } from '../authorship.js';
import { localDate } from '../day-rule.js';
import { readEffectiveInputs, type EffectiveInput } from '../effective-inputs.js';
import { EXTRACTION_RULES, groundSegments, sourceParts } from '../extraction.js';
import { readItemAgendas } from '../item-agendas.js';
import { readItemDelegations } from '../item-delegations.js';
import { readItemPromises } from '../item-promises.js';
import { readExclusionOverlays } from '../item-rereads.js';
import { UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { readItemWaits } from '../item-waits.js';
import { PROMPT_DATA_MARKER, validateOrganizeResult } from '../llm.js';
import { readOrganizeSkips } from '../organize-skips.js';
import { inspectPeople } from '../people.js';
import { candidateProjects } from '../project-status.js';
import { readProjects } from '../projects.js';
import { readReferenceMarks } from '../reference-marks.js';
import { completeRedacted, findSecrets, privacyPatternsPath, secretSettings, syncedSecretSettings } from '../secrets.js';
import type { Vault } from '../storage.js';
import type { ExtractionSegment, LlmClient } from '../types.js';
import type { WorkItem } from './model.js';
import { fingerprint, readingBasis, type RereadScope } from './reread-store.js';

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

// 検査を無効にした設定でも、過去分の一括送信では標準規則と追加の規則を使う。
async function privacy(vault: Vault, items: WorkItem[]) {
  const [people, waits, promises, delegations, agendas, synced] = await Promise.all([
    inspectPeople(vault), readItemWaits(vault), readItemPromises(vault), readItemDelegations(vault), readItemAgendas(vault),
    vault.read(privacyPatternsPath),
  ]);
  if (people.issues.length || [waits, promises, delegations, agendas].some(r => r.problems.length)) {
    throw new Error('非公開の相手を確認できません');
  }
  const names = [...people.people.flatMap(p => [p.id, p.name, ...p.aliases]), ...waits.records.map(r => r.waiting?.who),
    ...promises.records.map(r => r.promise?.who), ...delegations.records.map(r => r.delegation?.to),
    ...agendas.records.map(r => r.person), ...items.flatMap(i => [i.waiting_for, i.delegated_to])]
    .filter((n): n is string => !!n).map(normalize);
  const settings = secretSettings({ privacy: { redactSecrets: true, patterns: vault.config.privacy?.patterns ?? [] } });
  settings.rules.push(...syncedSecretSettings(synced).rules);
  return (text: string) => {
    const folded = normalize(text);
    return names.some(n => folded.includes(n)) || findSecrets(text, settings).length > 0;
  };
}

export async function sources(vault: Vault, scope: RereadScope, items: WorkItem[]) {
  const config = vault.config;
  const [units, projects, marks, skips, exclusions, hidden] = await Promise.all([
    readEffectiveInputs(config), readProjects(config), readReferenceMarks(vault), readOrganizeSkips(vault),
    readExclusionOverlays(vault), privacy(vault, items),
  ]);
  if (marks.problems.length || skips.problems.length || exclusions.problems.length) throw new Error('除外した記録を確認できません');
  const owner = scope.project === UNASSIGNED_SCOPE ? undefined : candidateProjects(projects).find(p => p.id === scope.project);
  if (!owner && scope.project !== UNASSIGNED_SCOPE) throw new Error('進行中のプロジェクトか _unassigned を指定してください');
  const excluded = { period: 0, purpose: 0, project: 0, reference: 0, skipped: 0, private: 0, pending: 0 };
  const omitted = new Set(exclusions.exclusions.map(r => r.input_id));
  for (const r of skips.records) if (r.action === 'skip') omitted.add(r.input_id);
  const selected: EffectiveInput[] = [];
  for (const unit of units) {
    const { chain: { root, latest }, receipt, topics } = unit, day = localDate(root.occurred_at, config);
    if (day < scope.from || day > scope.to) excluded.period++;
    else if (unit.referenceOnly || root.reference_only || root.attachment || receipt?.result?.category === 'reference') excluded.reference++;
    else if (root.kind !== scope.purpose || chainAuthorship(unit.chain) !== 'person') excluded.purpose++;
    // AIの推定だけでは、プロジェクトの指定を外部送信の同意としない。
    else if (root.project !== owner?.id || (!owner && (topics?.some(t => t.owner || t.related.length) ||
      receipt?.result?.project_candidates.length))) excluded.project++;
    else if (unit.pendingCorrection || !receipt?.result || receipt.input_id !== latest.id) excluded.pending++;
    else if (omitted.has(root.id) || omitted.has(latest.id) || topics?.some(t => t.suppressed) ||
      owner?.not_doing?.some(line => latest.text.includes(line.split(' — ')[0]!.trim()))) excluded.skipped++;
    else if (hidden(latest.text)) excluded.private++;
    else selected.push(unit);
  }
  selected.sort((a,b) => a.chain.root.id.localeCompare(b.chain.root.id));
  const basis = fingerprint([units.map(u => [u.chain.root.id, readingBasis(u)]), projects, marks.records, skips.records,
    exclusions.exclusions, config.privacy, config.organize.llm, excluded]);
  return { selected, excluded, hidden, basis };
}

function source(unit: EffectiveInput) {
  const { root, latest } = unit.chain;
  return { rootId: root.id, revision: latest.id, parts: sourceParts({ text: latest.text, kind: 'memo' }), offered: [] };
}

// 旧形式の読み取りを使う場合も、位置を一意に確かめられる引用だけを候補にする。
export function recount(unit: EffectiveInput): ExtractionSegment[] {
  const result = unit.receipt!.result!;
  if (result.segments) return result.segments;
  const data = source(unit);
  const rows = [
    ...result.extracted.current.map(i => ({ quote: i.text, role: 'observation' })),
    ...result.extracted.open.map(i => ({ quote: i.text, role: 'question_candidate' })),
    ...[...result.extracted.next.map(i => i.text), ...result.next_action_suggestions].map(quote => ({ quote, role: 'task_candidate' })),
  ];
  if (result.category === 'question') rows.push({ quote: result.summary, role: 'question_candidate' });
  return groundSegments(rows.flatMap(row => {
    const matches = data.parts.flatMap((p, i) => p.text.includes(row.quote) ? [i] : []);
    return matches.length === 1 ? [{ ...row, part: matches[0] }] : [];
  }), data);
}

// 最新版の本文だけを送る。元メモ・訂正履歴・前後のメモ・人の定義・項目の印を渡さない。
export function prompt(unit: EffectiveInput) {
  return [...EXTRACTION_RULES.slice(0, 3), '今回はpartsを省略した。source_textの各行を1区間とし、行番号（0始まり）をpartにする。',
    'JSONで{"segments":[...]}だけを返す。所属・見出し・操作を作らない。'].join('\n') +
    PROMPT_DATA_MARKER + JSON.stringify({ metadata: { kind: 'memo' }, existing_projects: [],
      source_text: source(unit).parts.map(p => p.text).join('\n') });
}

export async function extract(vault: Vault, unit: EffectiveInput, client: LlmClient) {
  const { timeoutSec, llm: { model, maxOutputChars, provider } } = vault.config.organize;
  try {
    const { text } = await completeRedacted(vault.config, client, prompt(unit), { timeoutSec, model, maxOutputChars });
    if (text.length > maxOutputChars) throw new Error();
    const parsed = JSON.parse(text);
    // 標準のMockLlmが返す旧形式も、検証後に既存の再集計と同じ基準で扱う。
    if (provider === 'mock' && parsed?.segments === undefined) {
      const result = validateOrganizeResult(text, [], maxOutputChars);
      return recount({ ...unit, receipt: { ...unit.receipt!, result } });
    }
    const { segments } = z.object({ segments: z.array(z.unknown()).max(60) }).strict().parse(parsed);
    const grounded = groundSegments(segments, source(unit));
    if (segments.length && !grounded.length) throw new Error();
    return grounded.map(({ part, quote, role, source_ref }) => ({ part, quote, role, source_ref }));
  } catch {
    throw new Error('再抽出を中断しました。応答が未保存の1件は、再開時に再び費用がかかることがあります');
  }
}
