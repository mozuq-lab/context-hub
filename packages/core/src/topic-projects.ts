import type { EffectiveInput } from './effective-inputs.js';
import { sourceParts } from './extraction.js';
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
    // 「やらないこと」は提案を抑えるためのもの。その方針を決めた事実など、週報の実績は残す。
    const fact = role === 'observation' && unit.chain.root.kind === 'work-summary';
    const excluded = (p: string) => !fact && outside(offered.get(p)!, quote);
    const suppressed = id ? !allowed(id) || excluded(id) : ids.length > 0 && related.every(excluded);
    const owner = (role !== 'observation' || fact) && id && !suppressed ? id : null;
    return { source_ref, role, related, owner, ...(suppressed ? { suppressed: true } : {}) };
  });
  const project_candidates = [...links].map(([id, confidence]) => ({ id, confidence }));
  return { ...unit, topics, topicBindings: bindings, receipt: { ...receipt, result: { ...result, project_candidates } } };
}

/** 現在地は引用の一部でなく、確認済みの原行を載せる。同じ行の所属が割れたら行ごと保留する。 */
function projectCurrent(unit: EffectiveInput, result: OrganizeResult, project: string) {
  const { chain, topics, receipt } = unit, { segments, extracted: { current } } = result;
  if (!current.length || chain.root.kind !== 'work-summary') return current;
  if (!segments) {
    // 位置のない旧記録は、本人の指定か関連先が一つの報告だけを使う。
    const owner = chain.root.project ?? (result.project_candidates.length === 1 ? result.project_candidates[0]!.id : undefined);
    // 未確認や提案の旧項目には本人が印を付けていることがある。今回振り分けるのは実績だけ。
    return owner === project ? current : current.filter(item => item.status !== 'confirmed');
  }
  // 訂正待ちでは、最後に整理できた版の位置を照合する。別の欄の同文や別の版を根拠にしない。
  const source = [chain.root, ...chain.revisions].find(i => i.id === receipt?.input_id);
  if (!source || !topics) return [];
  const parts = sourceParts({ kind: 'work-summary', text: source.text });
  const owners = new Map<number, string | null>();
  for (const [i, { part, role, quote, source_ref: ref }] of segments.entries()) {
    const line = parts[part];
    if (role !== 'observation' || line?.section !== 'current' || line.status !== 'confirmed') continue;
    const offset = ref.start - line.start;
    const valid = ref.input_id === chain.root.id && ref.revision === source.id && offset >= 0 &&
      ref.end - ref.start === [...quote].length && [...line.text].slice(offset, ref.end - line.start).join('') === quote;
    const owner = valid ? topics[i]?.owner ?? null : null;
    owners.set(part, owners.has(part) && owners.get(part) !== owner ? null : owner);
  }
  const lines = new Set([...owners].filter(([, id]) => id === project).map(([part]) => parts[part]!.text));
  return current.filter(item => lines.has(item.text) && (!item.input_id || item.input_id === source.id));
}

/** 以前の項目キーを保つため、候補本文は元の引用のまま。所属の決まらない問いを行動には変えない。 */
export function forProject(unit: EffectiveInput, result: OrganizeResult, project: string): OrganizeResult {
  const { topics } = unit, { segments, extracted } = result;
  const current = projectCurrent(unit, result, project);
  if (!topics || !segments) return { ...result, extracted: { ...extracted, current } };
  const selected = (role: ExtractionSegment['role'], text: string) =>
    segments.some((s, i) => s.role === role && s.quote === text && topics[i]?.owner === project);
  return { ...result, extracted: {
    current,
    next: extracted.next.filter(i => selected('task_candidate', i.text)),
    open: extracted.open.filter(i => selected('question_candidate', i.text)),
  } };
}

/** 後続の表示と比較するための読み取り専用の一覧。旧端末の厳密なファイルには追加しない。 */
export async function readTopicAssignments(config: HubConfig): Promise<TopicAssignment[]> {
  const { readEffectiveInputs } = await import('./effective-inputs.js');
  return (await readEffectiveInputs(config)).flatMap(u => u.pendingCorrection ? [] : u.topics?.filter(t => !t.suppressed && t.role !== 'observation') ?? []);
}
