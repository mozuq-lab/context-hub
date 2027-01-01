import { z } from 'zod';
import { segmentsSchema } from '../extraction.js';
import { itemScopeSchema } from '../item-resolutions.js';
import { scheduleDateSchema } from '../item-schedules.js';
import type { EffectiveInput } from '../effective-inputs.js';
import { hash, Vault } from '../storage.js';
import { digest, inputId } from './model.js';

export const scopeSchema = z.object({
  from: scheduleDateSchema, to: scheduleDateSchema, project: itemScopeSchema,
  purpose: z.literal('memo'), rules: z.literal('1'), mode: z.enum(['recount', 'extract']),
}).strict().refine(v => v.from <= v.to);
export type RereadScope = z.infer<typeof scopeSchema>;
const root = '90_system/work/reread';
const current = root + '/current.json';
const readingSchema = z.object({
  input_id: inputId, revision: inputId, basis: digest, key: digest, segments: segmentsSchema,
}).strict();
export type Reading = z.infer<typeof readingSchema>;
export type Readings = Map<string, Reading>;
const versionSchema = z.object({
  schema_version: z.literal(1), previous: digest.nullable(), scope: scopeSchema,
  created_at: z.string().datetime(), entries: z.array(readingSchema),
}).strict();
const pointer = z.object({ schema_version: z.literal(1), generation: digest.nullable() }).strict();
export const fingerprint = (value: unknown) => hash(JSON.stringify(value));

// 同じIDでも、訂正・本人による除外や所属・整理済みの解釈が変われば以前の再抽出は使わない。
export function readingBasis(unit: EffectiveInput) {
  return fingerprint([unit.chain.evidenceHash, unit.chain.root.project, unit.receipt, unit.topics, unit.referenceOnly]);
}

function decode<T>(schema: z.ZodType<T>, raw?: string): T {
  try { return schema.parse(JSON.parse(raw!)); } catch { throw new Error('再整理の記録が不完全です。同期と保存状態を確認してください'); }
}

export async function readGeneration(vault: Vault, generation?: string | null) {
  if (generation === undefined) {
    const raw = await vault.read(current);
    generation = raw === undefined ? null : decode(pointer, raw).generation;
  }
  const readings: Readings = new Map();
  if (generation === null) return { generation, readings, version: undefined };
  const raw = await vault.read(`${root}/versions/${digest.parse(generation)}.json`);
  if (!raw || hash(raw) !== generation) throw new Error('再整理の世代と内容が一致しません');
  const version = decode(versionSchema, raw);
  for (const row of version.entries) {
    if (readings.has(row.input_id)) throw new Error('再整理の対象が重複しています');
    readings.set(row.input_id, row);
  }
  return { generation, readings, version };
}

async function createOnce(vault: Vault, path: string, raw: string) {
  if (!await vault.create(path, raw) && await vault.read(path) !== raw) throw new Error('再整理の記録が競合しています');
}

const checkpoint = (key: string) => `${root}/staged/${digest.parse(key)}.json`;
export async function saveReading(vault: Vault, row: Reading) {
  const raw = JSON.stringify(readingSchema.parse(row));
  await createOnce(vault, checkpoint(row.key), JSON.stringify({ raw, hash: hash(raw) }));
}

export async function savedReading(vault: Vault, key: string) {
  const text = await vault.read(checkpoint(key));
  if (text === undefined) return;
  const saved = decode(z.object({ raw: z.string(), hash: digest }).strict(), text);
  const row = decode(readingSchema, saved.raw);
  if (hash(saved.raw) !== saved.hash || row.key !== key) throw new Error('再整理の途中記録と対象が一致しません');
  return row;
}

// 完成した世代を先に永続化する。最後に切り替えるのは参照先だけで、正本や前の世代には書き戻さない。
export async function selectGeneration(vault: Vault, generation: string | null, next?: { scope: RereadScope; readings: Readings }) {
  if (next) {
    const raw = JSON.stringify(versionSchema.parse({ schema_version: 1, previous: generation, scope: next.scope,
      created_at: new Date().toISOString(), entries: [...next.readings.values()] }));
    generation = hash(raw);
    await createOnce(vault, `${root}/versions/${generation}.json`, raw);
  }
  await readGeneration(vault, generation);
  await vault.write(current, JSON.stringify({ schema_version: 1, generation }));
  return generation;
}
