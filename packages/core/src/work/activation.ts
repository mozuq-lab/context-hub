import { z } from 'zod';
import { hash, type Vault } from '../storage.js';
import { digest, revision, itemSchema, replySchema, decisionSchema, seriesSchema, pickSchema } from './model.js';
import type { LegacyWork } from './legacy.js';

const root = '90_system/work';
const transitions = root + '/transitions';
export const activationPath = root + '/activation.json';
const activation = z.object({
  schema_version: z.literal(1), protocol: z.literal(1), epoch: revision, plan: digest,
  mode: z.enum(['staging', 'active', 'paused', 'legacy']), generation: digest.nullable(),
}).strict();
export type Activation = z.infer<typeof activation>;
const snapshot = z.object({
  schema_version: z.literal(1), head: digest.nullable(), sequence: z.number().int().nonnegative(),
  state: z.object({
    items: z.array(itemSchema), decisions: z.array(decisionSchema), series: z.array(seriesSchema),
    replies: z.array(replySchema), picks: z.array(pickSchema),
  }).strict(),
  legacy: z.custom<LegacyWork>(), past: z.array(z.string()), source: digest,
  mapping: z.array(z.unknown()), previous_epoch: z.number().int().nonnegative(),
}).strict();
export type MigrationBase = z.infer<typeof snapshot>;
const path = (plan: string) => root + '/migration/' + digest.parse(plan) + '.json';
const event = (epoch: number) => transitions + '/' + String(epoch).padStart(12, '0') + '.json';

/** 端末向けのファイルは再生成できる。中断時も先に確定した切替記録を優先する。 */
export async function readActivation(vault: Vault): Promise<Activation | undefined> {
  const paths = await vault.files(transitions);
  const raw = await vault.read(activationPath);
  if (!paths.length && raw === undefined) return;
  if (!paths.length || paths.some((p, i) => p !== event(i + 1))) throw new Error('切替記録が揃っていません');
  const saved = activation.parse(JSON.parse((await vault.read(event(paths.length)))!));
  if (saved.epoch !== paths.length) throw new Error('切替順が正しくありません');
  if (raw === undefined) return saved;
  const mirror = activation.parse(JSON.parse(raw));
  if (mirror.epoch < saved.epoch) return saved;
  if (mirror.epoch !== saved.epoch || mirror.plan !== saved.plan || mirror.mode !== saved.mode) {
    throw new Error('切替記録が一致しません');
  }
  return mirror;
}

export async function usesWork(vault: Vault) {
  const gate = await readActivation(vault);
  return !!gate && gate.mode !== 'legacy';
}

export async function publishActivation(vault: Vault, state: Activation, generation: string | null) {
  const next = activation.parse({ ...state, generation });
  const body = JSON.stringify(next) + '\n';
  if (await vault.read(activationPath) !== body) await vault.write(activationPath, body);
  return next;
}

export async function startTransition(vault: Vault, previous: Activation | undefined, plan: string, mode: Activation['mode'], generation: string | null = null) {
  const next = activation.parse({ schema_version: 1, protocol: 1, epoch: (previous?.epoch ?? 0) + 1, plan, mode, generation });
  if (!await vault.create(event(next.epoch), JSON.stringify(next) + '\n')) throw new Error('切替が競合しました');
  return publishActivation(vault, next, generation);
}

// 変換時点の全体を一度だけ固定する。そこから先は既存の本人操作の追記だけで復旧できる。
export const snapshotText = (base: MigrationBase) => JSON.stringify(snapshot.parse(base)) + '\n';
export async function saveMigration(vault: Vault, plan: string, base: MigrationBase) {
  const body = snapshotText(base);
  if (hash(body) !== plan || (!await vault.create(path(plan), body) && await vault.read(path(plan)) !== body)) {
    throw new Error('確認した移行内容と一致しません');
  }
}

export async function readMigration(vault: Vault, plan: string) {
  const body = await vault.read(path(plan));
  if (!body || hash(body) !== plan) throw new Error('移行の対応表が揃っていません');
  return snapshot.parse(JSON.parse(body));
}
