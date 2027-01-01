import { z } from 'zod';
import { Vault } from '../storage.js';
import type { HubConfig, LlmClient } from '../types.js';
import { readActivation } from './activation.js';
import { readCandidates } from './candidates.js';
import { pending } from './migration.js';
import type { Candidate } from './model.js';
import { refreshWorkLocked } from './publication.js';
import { extract, normalize, prompt, recount, sources } from './reread-source.js';
import { fingerprint, readingBasis, readGeneration, saveReading, savedReading, scopeSchema, selectGeneration,
  type Readings, type RereadScope } from './reread-store.js';
import { readWorkLocked, type WorkData } from './service.js';

export type { RereadScope } from './reread-store.js';
export interface RereadOptions {
  action: 'preview' | 'run' | 'resume' | 'apply' | 'rollback';
  check?: string; confirm?: boolean; allowPaid?: boolean; unitYen?: number; limit?: number;
}

async function compare(vault: Vault, state: WorkData, readings: Readings) {
  const hidden = new Set(state.legacy.handled_keys);
  const free = (row: Candidate) => !row.legacy_keys.some(k => hidden.has(k));
  const after = await readCandidates(vault.config, state.replies, readings);
  return { candidates: after.candidates.filter(free), changes: after.changes.filter(free) };
}

function difference(before: Candidate[], after: Candidate[]) {
  const ids = (rows: Candidate[]) => new Map(rows.map(row => [row.candidate_id, row]));
  const old = ids(before), next = ids(after);
  const added = after.filter(c => !old.has(c.candidate_id));
  const removed = before.filter(c => !next.has(c.candidate_id));
  const describe = (rows: Candidate[]) => rows.slice(0, 5).map(({ candidate_id, source_ref, kind }) => ({ candidate_id, source_ref, kind }));
  return { before: before.length, after: after.length, added: added.length, removed: removed.length,
    examples: { added: describe(added), removed: describe(removed) } };
}

async function prepare(vault: Vault, scope: RereadScope, unitYen: number) {
  const state = await readWorkLocked(vault.config, vault);
  const input = await sources(vault, scope, state.items);
  const active = await readGeneration(vault), activation = await readActivation(vault);
  const jobs = input.selected.map(unit => {
    const { chain: { root, latest } } = unit;
    const basis = readingBasis(unit);
    const key = fingerprint([scope.rules, scope.mode, basis, scope.mode === 'extract' && [vault.config.organize.llm, prompt(unit)]]);
    return { unit, meta: { input_id: root.id, revision: latest.id, key, basis } };
  });
  const waiting = await pending(vault);
  const check = fingerprint([scope, unitYen, input.basis, waiting, activation, active.generation, state.head, state.legacy,
    state.candidates, state.changes, jobs.map(j => j.meta)]);
  const blocked = waiting > 0 || activation?.mode === 'paused' || activation?.mode === 'staging';
  return { state, input, active, jobs, check, blocked, waiting };
}

type Plan = Awaited<ReturnType<typeof prepare>>;
async function inspectBatch(vault: Vault, plan: Plan, limit: number) {
  const remaining = [], saved = [];
  for (const job of plan.jobs) {
    const { key, input_id, revision, basis } = job.meta;
    const row = await savedReading(vault, key);
    if (row === undefined) remaining.push(job);
    else {
      if (row.input_id !== input_id || row.revision !== revision || row.basis !== basis) {
        throw new Error('途中記録の入力と版が一致しません');
      }
      saved.push(row);
    }
  }
  // 確認後に途中記録が欠けても、見積もりを超えて送信しない。
  return { remaining, saved, check: fingerprint([plan.check, limit, saved]) };
}

async function report(vault: Vault, scope: RereadScope, opts: RereadOptions, price: number, limit: number) {
  const plan = await prepare(vault, scope, price);
  const { state, input, active, jobs, waiting, blocked } = plan;
  const { remaining, saved, check } = await inspectBatch(vault, plan, limit);
  const readings = new Map(active.readings);
  for (const row of saved) readings.set(row.input_id, row);
  if (scope.mode === 'recount') {
    for (const { unit, meta } of remaining) readings.set(meta.input_id, { ...meta, segments: recount(unit) });
  }
  const calls = scope.mode === 'extract' ? remaining.length : 0;
  const estimate = { calls, model: scope.mode === 'extract' ? vault.config.organize.llm.model : null,
    provider: scope.mode === 'extract' ? vault.config.organize.llm.provider : null,
    unit_yen: price, estimated_yen: price * calls, batch_calls: Math.min(calls, limit),
    batch_yen: price * Math.min(calls, limit), prompt_chars: calls ? remaining.reduce((sum, j) => sum + prompt(j.unit).length, 0) : 0 };
  const after = await compare(vault, state, readings);
  const same = fingerprint([...readings]) === fingerprint([...active.readings]);
  const applyCheck = !blocked && !same && !remaining.length && jobs.length
    ? fingerprint(['apply', check, [...readings], after]) : undefined;
  const rollback = active.version && fingerprint(active.version.scope) === fingerprint(scope)
    ? await readGeneration(vault, active.version.previous) : undefined;
  const rollbackDiff = rollback ? await compare(vault, state, rollback.readings) : undefined;
  const rollbackCheck = !blocked && rollback ? fingerprint(['rollback', check, rollback.generation, rollbackDiff]) : undefined;
  let generation = active.generation;
  if (opts.action === 'apply' || opts.action === 'rollback') {
    const approval = opts.action === 'apply' ? applyCheck : rollbackCheck;
    if (blocked) throw new Error('受付や画面の切り替えが終わっていないか、一時停止中です');
    if (!opts.confirm || !approval || opts.check !== approval) throw new Error('対象または本人の操作が変わりました。差分を確認し直してください');
    generation = opts.action === 'apply' ? await selectGeneration(vault, generation, { scope, readings })
      : await selectGeneration(vault, rollback!.generation);
    await refreshWorkLocked(vault.config, vault);
  }
  const selected = new Set(jobs.map(j => j.meta.input_id));
  return {
    action: opts.action, scope, generation, eligible: jobs.length, excluded: input.excluded, ready: saved.length, blocked, waiting,
    estimate, check, unverified: true,
    examples: jobs.slice(0, 5).map(({ meta }) => ({ input_id: meta.input_id, revision: meta.revision,
      candidates: state.candidates.filter(c => c.source_ref.input_id === meta.input_id).map(c => c.candidate_id) })),
    difference: difference(state.candidates, after.candidates), changes: difference(state.changes, after.changes),
    rollback_difference: rollbackDiff && difference(state.candidates, rollbackDiff.candidates),
    reason: calls ? '未抽出分の差分は確定していません。抽出後に再比較します。' :
      '本人の回答を照合し、同じ根拠を再掲せず、重なる根拠は読み取りの変更として分けます。',
    apply_check: opts.action === 'apply' || opts.action === 'rollback' ? undefined : applyCheck,
    rollback_check: opts.action === 'apply' || opts.action === 'rollback' ? undefined : rollbackCheck,
    compared: after.candidates.filter(c => selected.has(c.source_ref.input_id)).length,
  };
}

function checkedScope(raw: unknown) {
  const parsed = scopeSchema.safeParse(raw);
  if (!parsed.success) throw new Error('対象期間・プロジェクト・用途・規則版・読み取り方法を確認してください');
  return parsed.data;
}

/** 整理ロックで同時の二重送信を防ぐ。外部応答を待つ間は本人の書き込みを妨げない。 */
export async function rereadWork(config: HubConfig, raw: unknown, opts: RereadOptions, client?: LlmClient) {
  const scope = checkedScope(raw), vault = new Vault(config);
  const paid = scope.mode === 'extract' && config.organize.llm.provider !== 'mock';
  const price = paid ? z.number().positive().finite().parse(opts.unitYen) : 0;
  const limit = z.number().int().positive().parse(opts.limit ?? config.organize.maxItemsPerRun);
  const describe = () => vault.withLock(() => report(vault, scope, opts, price, limit));
  if (opts.action !== 'run' && opts.action !== 'resume') return describe();
  if (!opts.confirm || !opts.check || (scope.mode === 'extract' && (!opts.allowPaid || !client))) {
    throw new Error('事前確認と本人の明示が必要です。再抽出はモデルへの送信と費用も確認してください');
  }
  return vault.withLock(async () => {
    const stale = () => new Error('対象または本人の操作が変わりました。再び事前確認してください');
    const { jobs, check } = await vault.withLock(async () => {
      const plan = await prepare(vault, scope, price);
      const batch = await inspectBatch(vault, plan, limit);
      if (plan.blocked || batch.check !== opts.check) throw stale();
      const jobs = batch.remaining.slice(0, limit);
      if (scope.mode === 'recount') {
        for (const { meta, unit } of jobs) await saveReading(vault, { ...meta, segments: recount(unit) });
        jobs.length = 0;
      }
      return { jobs, check: plan.check };
    });
    for (const [i, { meta, unit }] of jobs.entries()) {
      if (i && await vault.withLock(async () => (await prepare(vault, scope, price)).check !== check)) throw stale();
      const segments = await extract(vault, unit, client!);
      await vault.withLock(async () => {
        const fresh = await prepare(vault, scope, price);
        if (!fresh.jobs.some(j => j.meta.key === meta.key)) throw stale();
        // 応答中に本人操作が増えた場合も、同じ版の成功分は再送せず、次の送信と適用だけを止める。
        await saveReading(vault, { ...meta, segments });
        if (fresh.blocked || fresh.check !== check) throw stale();
      });
    }
    return describe();
  }, 'organize');
}

/** 過去の事実と提案を検索する。本人の一覧や確認の件数には足さない。 */
export async function pastReadings(config: HubConfig, raw: unknown, query = '') {
  const scope = checkedScope(raw), vault = new Vault(config);
  return vault.withLock(async () => {
    const state = await readWorkLocked(config, vault);
    const { selected, hidden } = await sources(vault, scope, state.items);
    const readings: Readings = new Map();
    for (const unit of selected) {
      const { root, latest } = unit.chain;
      readings.set(root.id, { input_id: root.id, revision: latest.id, basis: readingBasis(unit), key: '', segments: recount(unit) });
    }
    const { candidates } = await compare(vault, state, readings);
    const observations = [...readings.values()].flatMap(r => r.segments.filter(s => s.role === 'observation')
      .map(s => ({ source_ref: s.source_ref, kind: 'observation', quote: s.quote })));
    const rows = [...observations, ...candidates].filter(c => readings.has(c.source_ref.input_id) &&
      !hidden(c.quote) && normalize(c.quote).includes(normalize(query.trim())))
      .map(({ source_ref, kind, quote }) => ({ source_ref, kind, quote, unverified: true }));
    return { title: '過去の読み取り', questions: rows.filter(r => r.kind === 'question').length,
      question_label: '以前の問いの候補', rows };
  });
}
