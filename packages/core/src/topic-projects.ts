import type { EffectiveInput } from './effective-inputs.js';
import { candidateProjects } from './project-status.js';
import type { ExtractionSegment, HubConfig, OrganizeResult, Project } from './types.js';

/** 原文の関連先と提案を並べる場所を分ける。識別にモデルの見出しや配列の順番を使わない。 */
export interface TopicAssignment {
  source_ref: ExtractionSegment['source_ref'];
  role: ExtractionSegment['role'];
  related: string[];
  owner: string | null;
  /** 本人の除外・休止などによる非表示。所属未定と区別する。 */
  suppressed?: true;
}
export type TopicBinding = { start: number; end: number; project: string };

function outside(project: Project, quote: string): boolean {
  return (project.not_doing ?? []).some(line => {
    const subject = line.split(' — ')[0]!.trim();
    return subject.length > 0 && quote.includes(subject);
  });
}

export function namedProjects(projects: Project[], quote: string): string[] {
  return projects.filter(p => [p.title, ...p.aliases].some(n => n.trim().length >= 2 && quote.includes(n.trim()))).map(p => p.id);
}

/** 登録簿が替わったとき、未所属で名前が明記された箇所だけを見直す。複数の話題をまとめて推定し直さない。 */
export function newTopicBindings(unit: EffectiveInput, projects: Project[]): TopicBinding[] {
  if (unit.chain.root.project || !unit.topics) return [];
  const offered = candidateProjects(projects);
  const result: TopicBinding[] = [];
  for (const [i, topic] of unit.topics.entries()) {
    const segment = unit.receipt?.result?.segments?.[i];
    if (!segment || topic.suppressed || topic.owner || topic.related.length || segment.project_candidates?.length || topic.role === 'observation') continue;
    const matches = namedProjects(offered, segment.quote);
    if (matches.length !== 1 || outside(offered.find(p => p.id === matches[0])!, segment.quote)) continue;
    const { start, end } = topic.source_ref;
    result.push({ start, end, project: matches[0]! });
  }
  return result;
}

/** 統合・本人の除外を適用した後で、各話題を最大1か所に振り分ける。旧版の記録は従来のまま扱う。 */
export function withTopicProjects(unit: EffectiveInput, projects: Project[], targets: Map<string,string>, wrong: ReadonlySet<string>, bindings: TopicBinding[]): EffectiveInput {
  const receipt = unit.receipt, result = receipt?.result;
  if (!receipt || !result?.segments) return unit;
  const explicit = unit.chain.root.project;
  const offered = new Map(candidateProjects(projects, explicit).map(p => [p.id,p]));
  const allowed = (id: string) => offered.has(id) && !wrong.has(id);
  const links = new Map(result.project_candidates.filter(c => allowed(c.id)).map(c => [c.id,c.confidence]));
  const topics = result.segments.map(({ source_ref, role, project_candidates, quote }): TopicAssignment => {
    const previous = bindings.find(b => b.start === source_ref.start && b.end === source_ref.end);
    const ids = project_candidates?.length ? project_candidates : previous ? [previous.project] : [];
    const related = [...new Set(ids.map(id => targets.get(id) ?? id).filter(allowed))].sort();
    for (const id of related) links.set(id, 1);
    // 競合を休止や除外で勝手に解消しない。元の関連先がすべて失われても別の仕事にしない。
    const original = new Set(ids.map(id => targets.get(id) ?? id));
    const id = explicit ?? (original.size === 1 ? related[0] : undefined);
    const suppressed = id ? !allowed(id) || outside(offered.get(id)!, quote)
      : ids.length > 0 && related.every(p => outside(offered.get(p)!, quote));
    const owner = role !== 'observation' && id && !suppressed ? id : null;
    return { source_ref, role, related, owner, ...(suppressed ? { suppressed: true } : {}) };
  });
  const project_candidates = [...links].map(([id, confidence]) => ({ id, confidence }));
  return { ...unit, topics, topicBindings: bindings, receipt: { ...receipt, result: { ...result, project_candidates } } };
}

/** 以前の項目キーを保つため、候補本文は元の引用のまま。所属の決まらない問いを行動には変えない。 */
export function forProject(unit: EffectiveInput, result: OrganizeResult, project: string): OrganizeResult {
  const { topics } = unit, { segments, extracted } = result;
  if (!topics || !segments) return result;
  const selected = (role: ExtractionSegment['role'], text: string) =>
    segments.some((s, i) => s.role === role && s.quote === text && topics[i]?.owner === project);
  return { ...result, extracted: {
    current: extracted.current,
    next: extracted.next.filter(i => selected('task_candidate', i.text)),
    open: extracted.open.filter(i => selected('question_candidate', i.text)),
  } };
}

/** 後続の表示と比較するための読み取り専用の一覧。旧端末の厳密なファイルには追加しない。 */
export async function readTopicAssignments(config: HubConfig): Promise<TopicAssignment[]> {
  const { readEffectiveInputs } = await import('./effective-inputs.js');
  return (await readEffectiveInputs(config)).flatMap(u => u.pendingCorrection ? [] : u.topics?.filter(t => !t.suppressed && t.role !== 'observation') ?? []);
}
