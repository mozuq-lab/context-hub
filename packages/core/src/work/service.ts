import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { lifecycleCommand, transition } from './lifecycle.js';
import type { HubConfig } from '../types.js';
import { Vault, hash } from '../storage.js';
import { readProjects, mergeTargets } from '../projects.js';
import { readCorrectionChains } from '../corrections.js';
import { todayIn } from '../day-rule.js';
import { requestIdSchema } from '../intake/fields.js';
import { readCandidates } from './candidates.js';
import { changeItems, itemCommand, visiblePicks } from './items.js';
import { commitWorkLocked, markHead, readLedger, type Ledger } from './ledger.js';
import { readActivation } from './activation.js';
import { readLegacyWork } from './legacy.js';
import { WorkError, type WorkResult, type WorkState, type Candidate } from './model.js';

export const workCommand = z.union([itemCommand, lifecycleCommand]);
export const workActions = [...itemCommand.options, ...lifecycleCommand.options].map(s => s.shape.action.value);

async function available(config: HubConfig, state: WorkState, handled: string[]) {
  const { candidates, changes } = await readCandidates(config, state.replies);
  const keys = new Set(handled);
  const free = (c: Candidate) => !c.legacy_keys.some(k => keys.has(k));
  return { candidates: candidates.filter(free), changes: changes.filter(free) };
}

/** 書き込み中の複数の一覧を混ぜない。比較用の本人操作と旧端末の記録はそれぞれの正本から読む。 */
export async function readWorkLocked(config: HubConfig, vault: Vault, ledger?: Ledger, now = new Date()) {
  const { state, history, head, base } = ledger ?? await readLedger(vault);
  const legacy = base?.legacy ?? await readLegacyWork(config, now);
  const { candidates, changes } = await available(config, state, legacy.handled_keys);
  const latest = new Map((await readCorrectionChains(config)).map(c => [c.root.id, c.latest.id]));
  const sources = [...legacy.items.flatMap(i => i.sources), ...state.items.flatMap(i => i.sources), ...state.decisions.flatMap(d => d.sources),
    ...legacy.judgments.flatMap(j => j.report?.source_ref ?? []), ...state.replies.map(r => r.candidate.source_ref)];
  const corrections = [...new Map(sources.filter(s => latest.get(s.input_id) !== s.revision)
    .map(s => [s.input_id + ':' + s.revision, { input_id: s.input_id, revision: s.revision, latest_id: latest.get(s.input_id) ?? null }])).values()];
  const heads = new Map(state.series.map(s => [s.series_id, s.head_id]));
  const activeDecisions = state.decisions.filter(d => d.state === 'active' && heads.get(d.series_id) === d.decision_id);
  const project_ids = (await readProjects(config)).map(p => p.id).sort();
  return { ...state, ...(base ? { past: base.past } : {}), project_ids, activeDecisions, head, history, candidates, changes, corrections, legacy,
    items: [...state.items, ...legacy.items], picks: [...visiblePicks(state, todayIn(config, now)), ...legacy.picks] };
}

export type WorkData = Awaited<ReturnType<typeof readWorkLocked>>;
export async function readWork(config: HubConfig): Promise<WorkData> {
  const vault = new Vault(config);
  return vault.withLock(() => readWorkLocked(config, vault));
}

/** 旧キーが一つの行を特定できないときは決め打ちしない。 */
export function workByLegacyKey(state: WorkState, key: string) {
  const links = new Set(state.replies.filter(r => r.state === 'linked' && r.candidate.legacy_keys.includes(key)).map(r => r.item_id));
  const rows = state.items.filter(i => i.state !== 'cancelled' && (i.legacy_keys.includes(key) || links.has(i.item_id)));
  return rows.length === 1 ? rows[0] : undefined;
}

async function validateSource(config: HubConfig, ref: Candidate['source_ref']) {
  const chain = (await readCorrectionChains(config)).find(c => c.root.id === ref.input_id);
  if (!chain || chain.latest.id !== ref.revision ||
      ![...chain.latest.text.replace(/\r\n?/g, '\n')].slice(ref.start, ref.end).join('').trim() ||
      ref.end > [...chain.latest.text.replace(/\r\n?/g, '\n')].length) throw new WorkError('source');
}

/** 本人の受付専用。モデルの応答やMCPからは呼び出さない。 */
export async function applyWork(config: HubConfig, requestId: string, raw: unknown): Promise<WorkResult> {
  const envelope = z.object({ activation_epoch: z.number().int().positive().optional() }).passthrough().safeParse(raw);
  if (!envelope.success) throw new WorkError('invalid');
  const { activation_epoch, ...body } = envelope.data;
  const parsed = workCommand.safeParse(body);
  if (!parsed.success || !requestIdSchema.safeParse(requestId).success) throw new WorkError('invalid');
  const command = parsed.data, requestHash = hash(JSON.stringify(activation_epoch ? { ...command, activation_epoch } : command)), vault = new Vault(config);
  return vault.withLock(async () => {
    const ledger = await readLedger(vault), previous = ledger.requests.get(requestId);
    if (previous) {
      if (previous.request_hash !== requestHash) throw new WorkError('conflict');
      await markHead(vault, ledger.requests.size, ledger.head!);
      return previous.result;
    }
    const gate = await readActivation(vault);
    if (gate ? gate.mode !== 'active' || !gate.generation || gate.epoch !== activation_epoch : activation_epoch !== undefined) {
      throw new WorkError('conflict');
    }
    const state = structuredClone(ledger.state), today = todayIn(config);
    if ('project_id' in command && command.project_id) {
      const projects = await readProjects(config);
      if (!projects.some(p => p.id === command.project_id) || mergeTargets(projects).has(command.project_id)) throw new WorkError('missing');
    }
    if ('source_ref' in command && command.source_ref) await validateSource(config, command.source_ref);
    if (command.action === 'record_decision' && command.legacy_resolution_id) {
      // 同じ原文の別々の問いに追記できる。再検討・撤回後も、同じ解決から別系列は作らない。
      const id = command.legacy_resolution_id;
      const row = ledger.base?.legacy.judgments.find(j => j.resolution_id === id);
      if (gate?.mode !== 'active' || !row?.report?.source_ref || row.report.action !== 'resolve' ||
          row.report.section !== 'open' || row.project_id !== command.project_id ||
          !isDeepStrictEqual(row.report.source_ref, command.source_ref)) throw new WorkError('source');
      if (state.decisions.some(d => d.legacy_resolution_id === id)) throw new WorkError('conflict');
    }
    const { candidates, changes } = 'candidate_id' in command && command.action !== 'undo_accept'
      ? await available(config, state, (ledger.base?.legacy ?? await readLegacyWork(config)).handled_keys) : { candidates: [], changes: [] };
    if (command.action === 'restore' || command.action === 'undo_accept') {
      const previous = state.replies.find(r => r.candidate.candidate_id === command.candidate_id);
      if (previous) await validateSource(config, previous.candidate.source_ref);
    }
    const item = itemCommand.safeParse(command);
    const result = item.success ? changeItems(state, item.data, today, candidates, changes)
      : transition(state, lifecycleCommand.parse(command), today);
    if ((command.action === 'restore' || command.action === 'undo_accept') && !result.deduped) {
      const next = await available(config, state, (ledger.base?.legacy ?? await readLegacyWork(config)).handled_keys);
      if (!next.candidates.some(c => c.candidate_id === command.candidate_id)) throw new WorkError('source');
    }
    return commitWorkLocked(vault, ledger, state, requestId, requestHash, command.action, result);
  });
}

/** 過去の判断を照合する本人用の候補。担当未定同士は同じ所属と推測しない。 */
export function relatedDecisions(data: WorkData, projectId: string | null) {
  if (!projectId) return [];
  return [
    ...data.activeDecisions.filter(d => d.project_id === projectId),
    ...data.legacy.judgments.filter(j => j.project_id === projectId && j.state === 'active' && j.conclusion),
  ];
}
