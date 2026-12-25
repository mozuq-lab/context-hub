import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet } from './workflow-fixtures.js';
import { intakeScenarios, today } from './intake-scenarios.js';
import { parseMarkdown, Vault } from '../src/storage.js';
import { ingest, intakeOperationNames, intakeOperations, intakeReceiptSchema } from '../src/intake.js';
import { nextOccurrenceDue } from '../src/item-schedules.js';
import type { HubConfig } from '../src/types.js';

/**
 * 全種類の依頼について、受付が書く受領記録（90_system/intake/<受付ID>.json）の文面を固定する。
 * 受領記録は端末（アプリ）が読む形式のため、受付の作りを変えても1文字も変えない。
 * 実行ごとに変わる値（受付ID・ID・ハッシュ）は、同じ値に同じ札を付けて置き換え、値どうしの一致は残す（日時は札だけにする）。
 */
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
/** 確かめた依頼の種類ごとの、依頼（frontmatterと本文）と受領記録。 */
const seen = new Map<string, { request: Record<string, unknown>; receipt: { operation: string; result: unknown } }>();

function normalize(raw: string, config: HubConfig): string {
  const tags = new Map<string, string>(), counts = new Map<string, number>();
  const tag = (kind: string, value: string) => {
    const key = `${kind}\n${value}`;
    if (!tags.has(key)) { const n = (counts.get(kind) ?? 0) + 1; counts.set(kind, n); tags.set(key, `<${kind}${n}>`); }
    return tags.get(key)!;
  };
  // 日時は同じミリ秒に重なることがあるため、一致を残さない。今日の日付は、その日を送る欄（on）だけ置き換える。
  // 定例の次の回は今日より後の日になるので、代表の依頼（毎月30日）を今日完了したときの日付だけを置き換える。
  return raw
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, '<time>')
    .replaceAll(`"on": "${today(config)}"`, '"on": "<today>"')
    .replaceAll(`"period": "${today(config).slice(0, 7)}"`, '"period": "<this-month>"')
    .replaceAll(`"nextDue": "${nextOccurrenceDue('2026-11-30', { unit: 'month', every: 1, day: 30 }, today(config))}"`, '"nextDue": "<next-due>"')
    .replace(/REQ-U{28}\d{4}/g, m => tag('req', m))
    .replace(/[a-f0-9]{64}/g, m => tag('hash', m))
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, m => tag('id', m))
    .replace(/[0-9a-hjkmnp-tv-z]{26}/g, m => tag('lid', m));
}
let serial = 0;
/** 依頼を1件置いて受け付け、書かれた受領記録の文面を返す（受付IDは、ID・ハッシュの置き換えにかからない形にする）。 */
async function accept(config: HubConfig, fields: Record<string, unknown>, text = ''): Promise<{ operation: string; result: Record<string, any>; raw: string }> {
  const request_id = `REQ-${'U'.repeat(28)}${String(++serial).padStart(4, '0')}`;
  const { path } = await packet(config, { request_id, source: 'flutter', ...fields }, text);
  const { meta, text: body } = parseMarkdown((await new Vault(config).read(path))!);
  const run = await ingest(config);
  expect(run, String(fields.operation ?? 'capture')).toMatchObject({ accepted: 1, rejected: 0 });
  const raw = (await new Vault(config).read(`90_system/intake/${request_id}.json`))!;
  const { operation, result } = JSON.parse(raw) as { operation: string; result: Record<string, any> };
  expect(seen.has(operation), `${operation}を2回確かめています`).toBe(false);
  seen.set(operation, { request: { ...meta, text: body }, receipt: JSON.parse(raw) });
  return { operation, result, raw: normalize(raw, config) };
}
for (const scenario of intakeScenarios) test(scenario.name, async () => {
  const receipts = new Map<string, string>();
  await scenario.run(async (config, fields, text) => {
    const { operation, result, raw } = await accept(config, fields, text);
    receipts.set(operation, raw);
    return result;
  }, roots);
  for (const [operation, receipt] of receipts) expect(receipt).toMatchSnapshot(operation);
}, 60_000);

// 受付の登録表の全種類を1回ずつ確かめたこと（依頼の種類を足したら、intake-scenarios.tsに代表の依頼を足す）。
test('受付の全種類の受領記録を確かめている', () => {
  expect([...seen.keys()].sort()).toEqual([...intakeOperationNames].sort());
});

/** 同じ形の結果を返す種類の組（受領記録のoperationで見分ける）。ほかの組を足すときは、端末が結果の形だけで種類を決めていないか確かめる。 */
const sharedResults = [['capture', 'correct'], ['project-approve', 'project-reject']];
test('依頼と受領記録の結果の形が、ほかの種類の定義と重ならない', () => {
  expect(seen.size).toBe(intakeOperations.length);
  for (const [operation, { request, receipt }] of seen) {
    expect(intakeOperations.filter(d => d.request.safeParse(request).success).map(d => d.operation), operation).toEqual([operation]);
    const expected = sharedResults.find(group => group.includes(operation)) ?? [operation];
    expect(intakeOperations.filter(d => d.result.safeParse(receipt.result).success).map(d => d.operation).sort(), operation).toEqual([...expected].sort());
    // 受領記録は、操作名と結果の形の組で確かめる（結果の形が合っても、ほかの種類の受領記録としては読まない）。
    expect(intakeReceiptSchema.safeParse(receipt).success, operation).toBe(true);
    for (const other of intakeOperationNames) if (!expected.includes(other)) expect(intakeReceiptSchema.safeParse({ ...receipt, operation: other }).success, `${operation}の結果を${other}として読んだ`).toBe(false);
  }
});
