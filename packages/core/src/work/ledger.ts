import { readActivation, readMigration, type MigrationBase } from './activation.js';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { hash, type Vault } from '../storage.js';
import { requestIdSchema } from '../intake/fields.js';
import { decisionSchema, digest, emptyState, itemSchema, pickSchema, replySchema, resultSchema, revision, seriesSchema,
  type WorkResult, type WorkState } from './model.js';

const dir = '90_system/work/commits';
// 受領前に到達した末尾を控える。確定直後の中断では正本がこの控えより先に進んでよい。
const checkpoint = '90_system/work/head.json';
export async function markHead(vault: Vault, sequence: number, head: string) {
  const text = JSON.stringify({ sequence, head }) + '\n';
  if (await vault.read(checkpoint) !== text) await vault.write(checkpoint, text);
}
const path = (id: string) => `${dir}/${requestIdSchema.parse(id)}.json`;

// 一つの受付を一つのファイルで確定する。本人の文と根拠は変更した行にだけ残す。
// 異なる受付IDの同じ採用にも受領結果を残すが、本人の履歴には重ねない。
const commitSchema = z.object({
  schema_version: z.literal(1), sequence: revision, previous: digest.nullable(), request_id: requestIdSchema,
  request_hash: digest, action: z.string().min(1), recorded_at: z.string().datetime(), result: resultSchema,
  items: z.array(itemSchema), replies: z.array(replySchema), decisions: z.array(decisionSchema),
  series: z.array(seriesSchema), picks: z.array(pickSchema).optional(),
}).strict();
export type WorkCommit = z.infer<typeof commitSchema>;
export interface Ledger {
  base?: MigrationBase;
  state: WorkState;
  requests: Map<string, WorkCommit>;
  history: WorkCommit[];
  head: string | null;
}

function update<T>(all: T[], changes: T[], key: (row: T) => string) {
  for (const row of changes) {
    const index = all.findIndex(old => key(old) === key(row));
    if (index < 0) all.push(row);
    else all[index] = row;
  }
}

/** 時計・同期順に依存しない。欠けた操作や同じ順番の別の操作を読み飛ばして次の版を作らない。 */
export async function readLedger(vault: Vault, original = false): Promise<Ledger> {
  const change = original ? undefined : await readActivation(vault);
  const base = change && change.mode !== 'legacy' ? await readMigration(vault, change.plan) : undefined;
  const state = emptyState(), history: WorkCommit[] = [], requests = new Map<string, WorkCommit>();
  let head: string | null = null;
  const entries: { record: WorkCommit; fingerprint: string }[] = [];
  for (const file of await vault.files(dir)) {
    if (!file.endsWith('.json')) continue;
    const raw = await vault.read(file);
    if (!raw) throw new Error('本人操作の記録がありません');
    const record = commitSchema.parse(JSON.parse(raw));
    if (file !== path(record.request_id)) throw new Error('本人操作の記録のパスが一致しません');
    entries.push({ record, fingerprint: hash(raw) });
  }
  // 変換に使った末尾が含まれていることを確認してから、以後の本人操作を順に再生する。
  if (base) {
    entries.sort((a, b) => a.record.sequence - b.record.sequence);
    if ((base.sequence === 0 ? null : entries[base.sequence - 1]?.fingerprint) !== base.head) throw new Error('移行前の本人操作が揃っていません');
    Object.assign(state, structuredClone(base.state));
  }
  for (const { record: r, fingerprint } of entries.sort((a, b) => a.record.sequence - b.record.sequence)) {
    if (r.previous !== head || r.sequence !== requests.size + 1) throw new Error('本人操作の順序を確認できません');
    head = fingerprint;
    requests.set(r.request_id, r);
    if (r.result.deduped) continue;
    history.push(r);
    if (base && r.sequence <= base.sequence) continue;
    update(state.items, r.items, i => i.item_id);
    update(state.replies, r.replies, i => i.candidate.candidate_id);
    update(state.decisions, r.decisions, i => i.decision_id);
    update(state.series, r.series, i => i.series_id);
    if (r.picks) state.picks = r.picks;
  }
  const saved = await vault.read(checkpoint);
  if (saved !== undefined) {
    const known = z.object({ sequence: revision, head: digest }).strict().parse(JSON.parse(saved));
    if (entries[known.sequence - 1]?.fingerprint !== known.head) throw new Error('受領した本人の操作を確認できません');
  }
  // 同期順の逆転で控えも未着のとき、画面で既に見た本人操作より前へ戻さない。
  const knownHeads = new Set(entries.map(e => e.fingerprint));
  for (const file of ['current', 'previous']) {
    const raw = await vault.read('90_system/work/' + file + '.json');
    if (!raw) continue;
    let known: unknown;
    try { known = JSON.parse(raw)?.head; } catch { continue; }
    if (typeof known === 'string' && digest.safeParse(known).success && !knownHeads.has(known)) {
      throw new Error('一覧までの本人操作がまだ届いていません');
    }
  }
  const ids = new Set(state.items.map(i => i.item_id));
  if (state.picks.some(p => !ids.has(p.item_id))) throw new Error('選択した項目を照合できません');
  return { state, history, requests, head, base };
}

function changed<T>(before: T[], after: T[], key: (v: T) => string) {
  const current = new Map(before.map(row => [key(row), row]));
  return after.filter(row => !isDeepStrictEqual(current.get(key(row)), row));
}

/** writerロック内で正本だけを書き、表示用の一覧や受付の受領記録はこの後で作る。 */
export async function commitWorkLocked(vault: Vault, ledger: Ledger, state: WorkState,
  request_id: string, request_hash: string, action: string, result: WorkResult): Promise<WorkResult> {
  const old = ledger.state;
  if (result.deduped && !isDeepStrictEqual(old, state)) throw new Error('再送で本人の項目は変更できません');
  const record = commitSchema.parse({
    schema_version: 1, sequence: ledger.requests.size + 1, previous: ledger.head, request_id, request_hash, action,
    recorded_at: new Date().toISOString(), result,
    items: changed(old.items, state.items, i => i.item_id),
    replies: changed(old.replies, state.replies, i => i.candidate.candidate_id),
    decisions: changed(old.decisions, state.decisions, i => i.decision_id),
    series: changed(old.series, state.series, i => i.series_id),
    ...(!isDeepStrictEqual(old.picks, state.picks) ? { picks: state.picks } : {}),
  });
  const text = JSON.stringify(record, null, 2) + '\n';
  if (!await vault.create(path(request_id), text)) throw new Error('event-conflict');
  await markHead(vault, record.sequence, hash(text));
  return record.result;
}
