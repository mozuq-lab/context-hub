import { actionSource } from '../actions.js';
import { readDeclineIndex } from '../candidate-declines.js';
import { readEffectiveInputs, type EffectiveInput } from '../effective-inputs.js';
import { sourceParts } from '../extraction.js';
import { proposalFoldKey } from '../item-folds.js';
import { activeResolutions, itemKey, readItemResolutions, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { readMemoSplitState, splitSuccessors, type MemoSplitState } from '../memo-splits.js';
import { mergeTargets, readProjects } from '../projects.js';
import { withTopicProjects } from '../topic-projects.js';
import { hash, Vault } from '../storage.js';
import { unassignedSuggestion } from '../topic-preservation.js';
import type { ExtractionSegment, HubConfig } from '../types.js';
import { readReceipts } from '../views.js';
import type { Candidate, Reply } from './model.js';
import { readGeneration, readingBasis, type Readings } from './reread-store.js';

type Evidence = Pick<Candidate, 'source_ref' | 'quote' | 'kind'>;

function candidateId({ source_ref: { input_id, revision, start, end }, kind }: Evidence): string {
  return 'CA-' + hash(JSON.stringify([input_id, revision, start, end, kind]));
}

function legacyKeys(config: HubConfig, { kind, quote, source_ref: { input_id } }: Evidence, owner: string | null): string[] {
  if (kind === 'question') return owner ? [itemKey(owner, 'open', input_id, quote)] : [];
  return [owner ? proposalFoldKey(owner, input_id, quote)
    : itemKey(UNASSIGNED_SCOPE, 'next', input_id, unassignedSuggestion(config, quote))];
}

function evidence({ source_ref, role, quote }: ExtractionSegment): Evidence {
  return { source_ref, quote, kind: role === 'task_candidate' ? 'task' : 'question' };
}

/** 旧形式には範囲がないため、本人が処理した元の行を起点と文面で引く。別の入力で似た文を断っていても抑えない。 */
async function handledRows(vault: Vault, units: EffectiveInput[], splits: MemoSplitState) {
  const rows = new Map<string, Set<string>>();
  const add = (id: string, text: string) => {
    if (!rows.has(id)) rows.set(id, new Set());
    rows.get(id)!.add(text.trim().replace(/\s+/g, ' '));
  };
  for (const { chain } of units) {
    const from = actionSource(chain.root);
    if (from) for (const id of [from.input_id, ...splitSuccessors(splits, from.input_id)]) add(id, from.text);
  }
  for (const row of activeResolutions(await readItemResolutions(vault)).values()) add(row.input_id, row.text);
  for (const row of (await readDeclineIndex(vault)).active) for (const id of row.inputs) add(id, row.text);
  return (id: string, quote: string) => {
    const texts = rows.get(id);
    return texts && (texts.has(quote.trim().replace(/\s+/g, ' ')) || texts.has(unassignedSuggestion(vault.config, quote)));
  };
}

type Match = 'same' | 'role' | 'changed' | 'independent';

/** 引用そのものがなくなったら前後の不変の文で訂正箇所を絞る。特定できなくても返事は移さず、差分として示す。 */
function rewritten(previous: Evidence, chain: EffectiveInput['chain'], text: string): (current: Evidence) => Match {
  const { revision, start, end } = previous.source_ref;
  const old = [chain.root, ...chain.revisions].find(i => i.id === revision);
  const parts = (body: string) => sourceParts({ kind: chain.root.kind, text: body });
  const original = parts(old?.text ?? ''), updated = parts(text);
  const position = original.findIndex(p => p.start <= start && end <= p.start + [...p.text].length);
  const anchor = (i: number) => {
    const line = original[i]?.text;
    const at = updated.findIndex(p => p.text === line);
    return at >= 0 && at === updated.findLastIndex(p => p.text === line) ? at : undefined;
  };
  const left = anchor(position - 1), right = anchor(position + 1);
  const unchanged = new Set(original.map(p => p.text));
  const ordered = left === undefined || right === undefined || left < right;
  const between = (ordered ? updated.slice((left ?? -1) + 1, right) : updated).filter(p => !unchanged.has(p.text));
  // 追加と訂正が同時なら、文頭・文末の連続一致が元の文の半分以上ある文が1つのときだけ差分を絞る。
  const letters = (s: string) => s.match(/[\p{L}\p{N}]/gu) ?? [];
  const before = letters(original[position]?.text ?? '');
  const similar = between.filter(p => {
    const after = letters(p.text);
    const limit = Math.min(before.length, after.length);
    let head = 0, tail = 0;
    while (head < limit && before[head] === after[head]) head++;
    while (head + tail < limit && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
    return head + tail >= Math.max(3, before.length / 2);
  });
  const changed = similar.length === 1 ? similar : between;
  return current => {
    const at = current.source_ref.start;
    return changed.some(p => p.start <= at && at < p.start + [...p.text].length)
      || previous.quote.includes(current.quote) ? 'changed' : 'independent';
  };
}

/** 位置はコードポイント単位。訂正で動いた根拠は一意な引用でだけ引き継ぐ。 */
function comparison(previous: Evidence, chain: EffectiveInput['chain'], text: string, ambiguous = false): (current: Evidence) => Match {
  const before = previous.source_ref;
  let { start, end } = before;
  if (before.revision !== chain.latest.id) {
    const index = text.indexOf(previous.quote);
    if (index < 0) return rewritten(previous, chain, text);
    if (ambiguous || index !== text.lastIndexOf(previous.quote)) {
      // 同文が複数残るときは個々の引用と重なる箇所を差分に残す。
      const points = [...text];
      return current => {
        const left = points.slice(0, current.source_ref.start).join('').length;
        const at = text.indexOf(previous.quote, Math.max(0, left - previous.quote.length + 1));
        return at >= 0 && at < left + current.quote.length ? 'changed' : 'independent';
      };
    }
    start = [...text.slice(0, index)].length;
    end = start + [...previous.quote].length;
  }
  return current => {
    const ref = current.source_ref;
    if (start === ref.start && end === ref.end) return previous.kind === current.kind ? 'same' : 'role';
    return start < ref.end && ref.start < end ? 'changed' : 'independent';
  };
}

/** 本人の回答を変えず、有効な版だけから提案と「読み取りの変更」を作る。旧一覧の件数上限には依存しない。 */
export async function readCandidates(config: HubConfig, replies: Reply[], proposed?: Readings): Promise<{ candidates: Candidate[]; changes: Candidate[] }> {
  const candidates: Candidate[] = [], changes: Candidate[] = [];
  const vault = new Vault(config), units = await readEffectiveInputs(config), splits = await readMemoSplitState(vault);
  const handled = await handledRows(vault, units, splits);
  const initial = new Map((await readReceipts(config)).map(r => [r.input_id, r.result?.segments ?? []]));
  const byInput = new Map<string, Reply[]>(), ambiguous = new Set<string>();
  const texts = new Map(units.map(({ chain }) => [chain.root.id, chain.latest.text]));
  for (const reply of replies) {
    const { source_ref, quote, candidate_id } = reply.candidate;
    // 本人がメモを分けた・分けるのをやめたときに限り、引用の残る先にも照合する。
    const successors = splitSuccessors(splits, source_ref.input_id).filter(id => texts.get(id)?.includes(quote));
    if (successors.length > 1) ambiguous.add(candidate_id);
    for (const id of [source_ref.input_id, ...successors]) {
      if (!byInput.has(id)) byInput.set(id, []);
      byInput.get(id)!.push(reply);
    }
  }
  const readings = proposed ?? (await readGeneration(vault)).readings;
  const projects = readings.size ? await readProjects(config) : [], targets = mergeTargets(projects);
  for (const unit of units) {
    const { chain, pendingCorrection, referenceOnly } = unit;
    const { root, latest } = chain;
    let segments = unit.receipt?.result?.segments, topics = unit.topics;
    // 本人が適用した別世代も、既存の所属・見送り・採用・訂正の判定を通す。
    const reading = readings.get(root.id);
    if (reading && unit.receipt?.result && reading.revision === latest.id && reading.basis === readingBasis(unit)) {
      segments = reading.segments;
      const receipt = { ...unit.receipt, result: { ...unit.receipt.result, segments } };
      topics = withTopicProjects({ ...unit, receipt }, projects, targets, new Set(), []).topics;
    }
    if (!segments?.length || !topics || pendingCorrection || referenceOnly || root.kind === 'action') continue;
    const text = latest.text.replace(/\r\n?/g, '\n'), points = [...text];
    const history = byInput.get(root.id) ?? [];
    const restored = new Set(history.filter(r => r.state === 'restored' || r.state === 'undone').map(r => r.candidate.candidate_id));
    const answered = history.filter(r => !restored.has(r.candidate.candidate_id));
    const sameVersion = answered.filter(r => r.candidate.source_ref.revision === latest.id);
    const first = (initial.get(latest.id) ?? []).filter(s => s.role !== 'observation').map(evidence);
    const legacy = [root, ...chain.revisions].flatMap(version => (initial.get(version.id) ?? [])
      .filter(s => s.role !== 'observation' && handled(root.id, s.quote)).map(evidence));
    const answeredHere = sameVersion.length || legacy.some(s => s.source_ref.revision === latest.id);
    // 初回の処理記録は、返事に同時点の候補一覧が残っていない場合だけ照合に使う。
    const known = new Set(sameVersion.some(r => r.known_candidate_ids)
      ? sameVersion.flatMap(r => r.known_candidate_ids ?? []) : first.map(candidateId));
    const previous = [
      ...answered.map(r => ({ compare: comparison(r.candidate, chain, text, ambiguous.has(r.candidate.candidate_id)), taken: r.state !== 'dismissed' })),
      ...legacy.map(s => ({ compare: comparison(s, chain, text), taken: true })),
    ];
    const seen = new Set<string>();
    for (const [i, segment] of segments.entries()) {
      const topic = topics[i];
      if (!topic || topic.suppressed || segment.role === 'observation') continue;
      const source = evidence(segment), { source_ref: ref, quote } = source;
      if (ref.input_id !== root.id || ref.revision !== latest.id || points.slice(ref.start, ref.end).join('') !== quote) continue;
      const range = ref.start + ':' + ref.end;
      if (seen.has(range)) continue;
      seen.add(range);
      const candidate_id = candidateId(source);
      const row = { ...source, candidate_id, project_id: topic.owner, legacy_keys: legacyKeys(config, source, topic.owner),
        ...(segment.title ? { title: segment.title } : {}) };
      const matches = previous.map(p => ({ match: p.compare(row), taken: p.taken }));
      // 明示的に戻した箇所でも、同じ範囲の採用・関連付けを二重にしない。
      if (restored.has(candidate_id) && !matches.some(m => m.taken && (m.match === 'same' || m.match === 'role'))) {
        candidates.push(row);
        continue;
      }
      if (matches.some(m => m.match === 'same')) continue;
      if (matches.some(m => m.match !== 'independent')) changes.push(row);
      else if (handled(root.id, quote)) continue;
      else if (answeredHere && !known.has(candidate_id)) changes.push(row);
      else candidates.push(row);
    }
  }
  return { candidates, changes };
}
