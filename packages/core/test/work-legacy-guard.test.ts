import { rm } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { createProgram } from '../src/cli-program.js';
import { propose, reject } from '../src/approvals.js';
import { todayIn } from '../src/day-rule.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { decideProject, listProjectCandidates } from '../src/project-proposals.js';
import { readAnswerUndos } from '../src/answer-undos.js';
import type { HubConfig } from '../src/types.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { ingest } from '../src/intake.js';
import { migrateWork, previewMigration } from '../src/work/migration.js';
import { packet, workflowSetup } from './workflow-fixtures.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true })));
});

function cli(config: HubConfig) {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return (...args: string[]) => createProgram().exitOverride().parseAsync([
    '--vault', config.vaultPath, '--state', config.statePath, ...args,
  ], { from: 'user' }).then(() => undefined);
}

test('切替中と切替後は旧CLIの操作を止める。閲覧、メモ、旧形式へ戻してからの登録は引き続き可能', async () => {
  const { config, vault } = await workflowSetup(roots);
  const run = cli(config);
  const add = () => run('item', 'add', '_unassigned', '机を運ぶ', '--confirm');
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  await expect(add()).rejects.toThrow(/新版/);
  await migrateWork(config, 'activate', plan, true);
  await expect(run('item', 'schedule', '_unassigned', '1'.repeat(64), '--clear', '--confirm')).rejects.toThrow(/新版/);
  await expect(run('item', 'decision-check', 'answer', '見本', '--good', '--confirm')).rejects.toThrow(/新版/);
  await run('item', 'decision-check', 'list');
  await run('add', '窓を開けた');
  await migrateWork(config, 'pause', plan);
  await expect(add()).rejects.toThrow(/新版/);
  await migrateWork(config, 'legacy', plan);
  await add();
  expect((await readInputs(config)).map(i => i.kind).sort()).toEqual(['action', 'memo']);
  expect(await vault.locked('intake')).toBe(false);
});

test('既に訂正した行動とプロジェクト作成に添えた最初の行動も、旧版の書込みを部分的に残さない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const request = { source: 'cli', occurredAt: new Date().toISOString(), text: '紙を買う' };
  const original = await capture(config, { ...request, kind: 'action' });
  const corrected = await correctInput(config, original.inputId, { ...request, text: '厚紙を買う' });
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  await expect(capture(config, { ...request, kind: 'action' })).rejects.toThrow(/新版/);
  await expect(correctInput(config, corrected.inputId, request)).rejects.toThrow(/新版/);
  await packet(config, { operation: 'project-create', confirmed: true, project_id: 'paper', title: '紙工作',
    keywords: [], aliases: [], action_text: 'はさみを用意する' }, '');
  await packet(config, { operation: 'correct', target_id: corrected.inputId }, request.text);
  expect(await ingest(config)).toMatchObject({ rejected: 2, accepted: 0 });
  expect(await vault.read('10_projects/paper/project.md')).toBeUndefined();
  expect(await readInputs(config)).toHaveLength(2);
});

test('旧項目に対する取り消しだけを止め、アイデアの見直しや方針・プロジェクト案の却下の取り消しは許可する', async () => {
  const { config, vault } = await workflowSetup(roots);
  const run = cli(config), text = '読書会を始めたい';
  const input = await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text });
  await organize(config, new MockLlm([JSON.stringify({
    category: 'idea', summary: text, project_candidates: [], next_action_suggestions: [],
    extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null,
    project_proposal: { title: '読書会', aliases: [], keywords: ['読書会'], rationale: '定例の活動' },
  })]));
  const [candidate] = await listProjectCandidates(config);
  const project = await decideProject(config, { candidateId: candidate!.candidateId, expectedHash: candidate!.candidateHash,
    confirmationToken: candidate!.confirmationToken, action: 'reject', confirmed: true, source: 'cli', sourceEventId: 'reject' });
  const own = await propose(config, { claim: '朝に会議を入れない', kind: 'preference' });
  const policy = await reject(config, own.candidateId, own.hash);
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  const item = 'OCC-' + '1'.repeat(26), idea = 'IDEA-' + input.inputId.slice(3);
  await expect(run('undo', item, '--confirm')).rejects.toThrow(/新版/);
  await run('undo', policy.approvalId, '--confirm');
  await run('someday', 'idea', idea, 'add', '--confirm');
  await packet(config, { operation: 'someday-review', target: 'idea', target_id: idea,
    action: 'keep', on: todayIn(config), confirmed: true }, '');
  for (const answer_id of [project.decisionId, item]) {
    await packet(config, { operation: 'answer-undo', answer_id, confirmed: true }, '');
  }
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 1 });
  expect([...(await readAnswerUndos(vault)).records.keys()].sort()).toEqual([policy.approvalId, project.decisionId].sort());
}, 60000);
