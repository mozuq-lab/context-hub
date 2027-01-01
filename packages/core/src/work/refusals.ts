import { z } from 'zod';
import type { Vault } from '../storage.js';
import { requestIdSchema } from '../intake/fields.js';
import { digest, workCauses, type WorkError } from './model.js';

// 比較用の拒否は従来のアプリが読む受付エラーから分け、本人の依頼にだけ対応付ける。
export const workRefusalSchema = z.object({
  schema_version: z.literal(1), request_id: requestIdSchema, request_hash: digest, path: z.string(),
  reason: z.object({ code: z.literal('work-change'), cause: z.enum(workCauses) }).strict(),
  code: z.string().min(1), updated_at: z.string().datetime(),
}).strict();

const messages: Record<typeof workCauses[number], string> = {
  missing: '項目または指定先が見つかりません。',
  conflict: '操作の対象が変わりました。最新の版を確認してください。',
  state: '現在の状態ではこの操作はできません。',
  changed: '採用後に操作があるため取り消せません。',
  capacity: '今日の共有容量を超えます。今日に加えず登録するか選び直してください。',
  source: '根拠が変わりました。原文と提案を確認してください。',
  invalid: '操作の形式が不正です。',
};
export const workRefusalPath = (id: string) => '90_system/work/refusals/' + requestIdSchema.parse(id) + '.json';

export async function readWorkRefusal(vault: Vault, path: string) {
  const id = /^Input\/(REQ-[A-Za-z0-9]{32})\.md$/.exec(path)?.[1];
  if (!id) return;
  const raw = await vault.read(workRefusalPath(id));
  if (raw === undefined) return;
  const record = workRefusalSchema.parse(JSON.parse(raw));
  if (record.path !== path || record.request_id !== id) throw new Error('拒否した依頼の参照先が違います');
  return { ...record, code: messages[record.reason.cause] };
}

/** 断った後に条件が変わっても、同じ依頼を自動的に再試行しない。別の内容で同じIDも使えない。 */
export async function workRefused(vault: Vault, id: string, path: string, requestHash: string) {
  const record = await readWorkRefusal(vault, path);
  if (!record) return false;
  if (record.request_id !== id || record.path !== path || record.request_hash !== requestHash) throw new Error('conflict');
  return true;
}

export async function refuseWork(vault: Vault, id: string, path: string, requestHash: string, error: WorkError) {
  const record = workRefusalSchema.parse({
    schema_version: 1, request_id: id, request_hash: requestHash, path,
    reason: error.reason, code: messages[error.cause], updated_at: new Date().toISOString(),
  });
  if (!await vault.create(workRefusalPath(id), JSON.stringify(record, null, 2) + '\n') &&
      !await workRefused(vault, id, path, requestHash)) throw new Error('比較用の拒否を確認できません');
}
