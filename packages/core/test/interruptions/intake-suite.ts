import { afterEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { packet, workflowSetup } from '../workflow-fixtures.js';
import { intakeScenarios, type AcceptIntake, type IntakeScenario } from '../intake-scenarios.js';
import { copyHub, dropHub, runStopping, sweepStops, } from './stop.js';
import { attachmentTransportPath } from '../../src/attachments.js';
import { capture } from '../../src/capture.js';
import { rebuildDashboard } from '../../src/dashboard.js';
import { rebuildDigest } from '../../src/digest.js';
import { ingest, intakeOperationNames } from '../../src/intake.js';
import { itemKey, readNowItems, UNASSIGNED_SCOPE } from '../../src/item-resolutions.js';
import { MockLlm } from '../../src/llm.js';
import { organize } from '../../src/organize.js';
import { listProjectCandidates } from '../../src/project-proposals.js';
import { addProject } from '../../src/projects.js';
import { aiCandidate } from '../review-fixtures.js';
import { hash, Vault } from '../../src/storage.js';

/** 全種類の代表の依頼（intake-scenarios.ts）では通らない書き込みの道筋。 */
const more: readonly IntakeScenario[] = [
  { name: '手順のある定例の回と、プロジェクト案の却下を取り消す', run: async (accept, roots) => {
    const { config, vault } = await workflowSetup(roots);
    await addProject(config, { id: 'hub', title: '集約ツール' });
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: '## 次の一手\n- [確認済み] 請求書を出す' });
    await organize(config, new MockLlm());
    const item_key = (await readNowItems(vault, 'hub'))!.items[0]!.key, target = { project_id: 'hub', item_key, confirmed: true };
    await accept(config, { operation: 'item-schedule', ...target, due: '2026-11-30', review_after: null, repeat: { unit: 'month', every: 1 } });
    await accept(config, { operation: 'item-steps', ...target, steps: { items: ['金額を確かめる', '送る'], done: 1 }, expected: null });
    const round = await accept(config, { operation: 'item-occurrence', ...target, action: 'done', due: '2026-11-30' });
    await accept(config, { operation: 'answer-undo', answer_id: round.occurrenceId, confirmed: true });
    const proposed = await aiCandidate(roots, true), [candidate] = await listProjectCandidates(proposed.config);
    const rejected = await accept(proposed.config, { operation: 'project-reject', candidate_id: candidate!.candidateId, candidate_hash: candidate!.candidateHash, confirmation_token: candidate!.confirmationToken, confirmed: true });
    await accept(proposed.config, { operation: 'answer-undo', answer_id: rejected.decisionId, confirmed: true });
  } },
  { name: 'プロジェクトとプロジェクト未定の候補をまとめて断り、戻す', run: async (accept, roots) => {
    const { config, vault } = await workflowSetup(roots);
    await addProject(config, { id: 'hub', title: '集約ツール' });
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: '## 次の一手\n- [提案] 会場を予約する\n- [提案] チラシを作る' });
    await organize(config, new MockLlm());
    await capture(config, { source: 'cli', occurredAt: '2026-10-02T00:00:00Z', receivedAt: '2026-10-02T00:00:00Z', text: '歯医者を予約する' });
    await organize(config, new MockLlm([{ category: 'task', summary: '歯医者を予約する', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null }]));
    await rebuildDashboard(config);
    const candidates = [{ project_id: 'hub', item_key: (await readNowItems(vault, 'hub'))!.proposals![0]!.key }, { project_id: UNASSIGNED_SCOPE, item_key: (await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.key }];
    for (const action of ['decline', 'restore']) await accept(config, { operation: 'candidate-decline', action, candidates, confirmed: true });
    // もう済んでいた提案を、行動の追加と完了の記録の途中で止めても、再送で1回だけ完了にする。
    const { input_id, text } = (await readNowItems(vault, 'hub'))!.proposals![0]!;
    await accept(config, { kind: 'action', project: 'hub', done: true, meta: { action_from_input: input_id, action_from_text: text } }, text);
  } },
  { name: 'ファイルを添えたメモと、項目についてのメモ', run: async (accept, roots) => {
    const { config, vault } = await workflowSetup(roots);
    await addProject(config, { id: 'hub', title: '集約ツール' });
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: '## 次の一手\n- [確認済み] 利用者に見せる' });
    await organize(config, new MockLlm());
    const data = Buffer.from('架空の画像');
    await accept(config, { kind: 'memo', project: 'hub', reference: true, attachment: { name: '画面.png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') } }, '画面のメモ', data);
    const item = (await readNowItems(vault, 'hub'))!.items[0]!;
    await accept(config, { kind: 'memo', project: 'hub', about_item: item.key }, '見せる相手を3人に絞った');
  } },
  { name: '未定の行動を引き取るプロジェクトの作成と、日を決めた休止・見直し・再開', run: async (accept, roots) => {
    const { config, vault } = await workflowSetup(roots);
    const text = '引っ越しの準備を進める', added = await capture(config, { source: 'cli', kind: 'action', text, occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z' });
    await rebuildDashboard(config);
    const id = 'project-01jabcdefghjkmnpqrstvwxyz1', projectHash = async () => hash((await vault.read(`10_projects/${id}/project.md`))!);
    await accept(config, { operation: 'project-create', project_id: id, title: '引っ越し', aliases: [], keywords: [], action_text: '引っ越し業者に見積もりを頼む', action_from_input: added.inputId, action_from_text: text, action_from_key: itemKey(UNASSIGNED_SCOPE, 'next', added.inputId, text), confirmed: true });
    await accept(config, { operation: 'project-status', project_id: id, project_hash: await projectHash(), status: 'paused', resume_on: '2026-12-01', confirmed: true }, '3社に頼むところから');
    await accept(config, { operation: 'someday-review', target: 'project', target_id: id, action: 'keep', on: '2026-10-03', resume_on: '2027-01-10', confirmed: true });
    await accept(config, { operation: 'project-status', project_id: id, project_hash: await projectHash(), status: 'active', confirmed: true });
  } },
  { name: 'HOMEとふりかえりの競合の片付け', run: async (accept, roots) => {
    const { config, vault } = await workflowSetup(roots);
    await rebuildDashboard(config); await rebuildDigest(config, { days: 3 });
    for (const target of ['HOME.md', 'REVIEW.md'] as const) await vault.write(target, (await vault.read(target))! + '\n手で追記');
    await rebuildDashboard(config); await rebuildDigest(config, { days: 3 });
    for (const target of ['HOME.md', 'REVIEW.md'] as const) await accept(config, { operation: 'conflict-resolve', target, target_hash: hash((await vault.read(target))!), confirmed: true });
  } },
];
export const scenarios: readonly IntakeScenario[] = [...intakeScenarios, ...more];

/**
 * 受付の依頼を1件ずつ、どの書き込みで止めても、もう一度受け付ければ止めなかったときと同じVaultになることを確かめる。
 * 時間がかかるため、依頼を順にparts組へ分け、part組目だけを止めて試す（ほかの依頼は止めずに受け付けて先へ進む）。組ごとに別のテストファイルから呼ぶ。
 */
export function sweepIntake(part: number, parts: number): void {
  const roots: string[] = [], operations = new Set<string>();
  afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
  let serial = 0;
  for (const scenario of scenarios) test(scenario.name, async () => {
    const accept: AcceptIntake = async (config, fields, text = '', file) => {
      const requestId = `REQ-${'U'.repeat(28)}${String(++serial).padStart(4, '0')}`, operation = String(fields.operation ?? 'capture');
      operations.add(operation);
      await packet(config, { request_id: requestId, source: 'flutter', ...fields }, text);
      if (file) { const path = join(config.vaultPath, attachmentTransportPath(requestId)); await mkdir(dirname(path), { recursive: true }); await writeFile(path, file); await utimes(path, new Date(0), new Date(0)); }
      const mine = serial % parts === part, base = mine ? await copyHub(config, roots) : undefined;
      const run = await runStopping(config, () => ingest(config));
      expect(run.value, operation).toMatchObject({ accepted: 1, rejected: 0 });
      if (base) {
        await sweepStops({ base, action: ingest, roots, label: operation }, { writes: run.writes, config });
        await dropHub(base);
      }
      return (JSON.parse((await new Vault(config).read(`90_system/intake/${requestId}.json`))!) as { result: Record<string, any> }).result;
    };
    await scenario.run(accept, roots);
  }, 300_000);
  test('受付の全種類の依頼を試している', () => { expect([...operations].sort()).toEqual([...intakeOperationNames].sort()); });
}
