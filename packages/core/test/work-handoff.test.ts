import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { roots, setup, parts } from './topic-fixtures.js';
import { setProjectCurrent } from '../src/project-current.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { todayIn } from '../src/day-rule.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { context, resume, find, bundle, pending } from '../src/retrieve.js';
import { decisionsReport } from '../src/decisions.js';
import { todayOverview } from '../src/today.js';
import { migrateWork, previewMigration } from '../src/work/migration.js';
import { refreshWork, workCurrent } from '../src/work/publication.js';
import { readPublicWork } from '../src/work/public.js';
import { applyWork } from '../src/work/service.js';
import { privacyPatternsDocument, privacyPatternsPath } from '../src/secrets.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true })));
});

async function prepare() {
  const { config, vault } = await setup();
  await setProjectCurrent(config, { projectId: 'wind', text: '台座を組み立てた', writtenAt: new Date().toISOString(), base: null, source: 'cli' });
  await rebuildDashboard(config);
  const { plan } = await previewMigration(config);
  await migrateWork(config, 'apply', plan);
  return { config, vault, plan };
}

test('引き継ぐ行動・問い・決定・今日の順は同じ世代。旧提案や非公開欄は検索にも出ない', async () => {
  const { config, vault, plan } = await prepare();
  const { epoch } = await migrateWork(config, 'activate', plan, true);
  const project_id = 'wind', text = '案内図を印刷する';
  const change = (n: number, op: object) => applyWork(config, 'REQ-' + String(n).padStart(32, '0'), { activation_epoch: epoch, ...op });
  const { item_id } = await change(1, { action: 'create', project_id, kind: 'task', text, today: todayIn(config) });
  await change(2, { action: 'edit', item_id, expected_revision: 1, note: '個人用の補足', waiting_for: '架空の担当者' });
  await change(3, { action: 'create', project_id, kind: 'question', text: '展示は何時から？' });
  await change(4, { action: 'create', project_id: 'ship', kind: 'task', text: '帆船を運ぶ', today: todayIn(config) });
  const { decision_id } = await change(5, { action: 'record_decision', project_id, conclusion: '季節順に並べる', reason: '季節の理由' });
  const { generation } = await refreshWork(config);
  const shared = await readPublicWork(config, { project_id });
  expect(shared).toMatchObject({ generation, updating: false, counts: { tasks: 1, questions: 1, decisions: 1 } });
  for (const doc of [await resume(config, project_id), await context(config, project_id), await bundle(config, [project_id])]) {
    expect(doc).toContain(generation);
    for (const word of ['台座を組み立てた', text, '展示は何時から？', decision_id!]) expect(doc).toContain(word);
    expect(doc).not.toMatch(/帆船を運ぶ|個人用の補足|架空の担当者|季節順|季節の理由|風車の調整/);
  }
  const today = await todayOverview(config, { projectId: project_id, personal: true });
  expect(today).toContain(text);
  expect(today).not.toMatch(/帆船を運ぶ|架空の担当者|個人用の補足/);
  expect(await decisionsReport(config, project_id, { personal: true })).toContain(decision_id);
  expect(await find(config, '案内図', { kinds: ['now'], project: project_id })).toContain(item_id);
  expect(await find(config, parts[0], { kinds: ['now'] })).toContain('見つかりません');
  expect(await find(config, '季節順')).toContain('見つかりません');
  await change(6, { action: 'complete', item_id, expected_revision: 2 });
  await refreshWork(config);
  expect(await resume(config, project_id)).not.toContain(text);
  await change(7, { action: 'reopen', item_id, expected_revision: 3 });
  await refreshWork(config);
  expect(await resume(config, project_id)).toContain(text);
  await change(8, { action: 'withdraw', decision_id, expected_series_revision: 1 });
  await refreshWork(config);
  expect(await decisionsReport(config, project_id, { personal: false })).not.toContain(decision_id);
  await vault.write(privacyPatternsPath, privacyPatternsDocument({ privacy: { redactSecrets: true,
    patterns: [{ label: '展示', pattern: '案内図' }] } }));
  expect(await context(config, project_id)).not.toContain('案内図');
  expect(await find(config, '案内図')).toContain('見つかりません');
  const policy = await vault.read('POLICY.md');
  await vault.write('POLICY.md', '同期途中');
  await expect(context(config, project_id)).rejects.toThrow(/方針/);
  await vault.write('POLICY.md', policy!);
  await vault.remove(privacyPatternsPath);
  await expect(context(config, project_id)).rejects.toThrow(/検査規則/);
}, 60000);

test('停止中も端末が照合する世代・件数・今日の一覧を保つ', async () => {
  const { config, vault, plan } = await prepare();
  const { epoch } = await migrateWork(config, 'activate', plan, true);
  const { item_id } = await applyWork(config, 'REQ-' + '1'.repeat(32), {
    activation_epoch: epoch, action: 'create', project_id: 'wind', kind: 'task',
    text: '案内図を印刷する', today: todayIn(config),
  });
  const { generation, summary } = await refreshWork(config);
  await applyWork(config, 'REQ-' + '2'.repeat(32), {
    activation_epoch: epoch, action: 'complete', item_id, expected_revision: 1,
  });
  expect((await refreshWork(config)).summary.counts.tasks).toBe(0);
  // 停止すると完了前の世代が復旧確認用に戻る。現在の行動としては案内しない。
  await migrateWork(config, 'pause', plan);
  const paused = await readPublicWork(config);
  expect(paused).toMatchObject({ generation, updating: true, counts: summary.counts, today: summary.today });
  expect(paused.counts.tasks).toBe(1);
  expect(await readPublicWork(config, {}, 'handoff')).toMatchObject({ generation: null, items: [], today: [] });
  await vault.remove(workCurrent);
  expect(await readPublicWork(config)).toMatchObject({ generation: null, items: [], today: [] });
});

test('準備中・停止・同期途中は旧NOWを現行として渡さない。切り戻したときだけ従来の表示', async () => {
  const { config, vault, plan } = await prepare();
  const pending = async () => expect(await readPublicWork(config, { candidates: true }, 'handoff')).toMatchObject({
    updating: true, generation: null, items: [], today: [], decisions: [], candidates: [],
  });
  expect(await resume(config, 'wind')).toContain('準備中');
  await pending();
  await migrateWork(config, 'activate', plan, true);
  await migrateWork(config, 'pause', plan);
  expect(await context(config, 'wind')).toContain('停止中');
  await pending();
  await migrateWork(config, 'resume', plan, true);
  const before = await vault.read(workCurrent);
  await vault.remove(workCurrent);
  expect(await resume(config, 'wind')).toContain('更新中');
  await pending();
  expect(await decisionsReport(config, 'wind', { personal: true })).toContain('更新中');
  await vault.write(workCurrent, before!);
  await migrateWork(config, 'pause', plan);
  await migrateWork(config, 'legacy', plan);
  expect(await resume(config, 'wind')).toContain('次の一手');
}, 60000);

test('別の語で検索しても未整理の原文・訂正の出典・束ねた資料に相手名を出さない', async () => {
  const { config, plan } = await prepare();
  const { epoch } = await migrateWork(config, 'activate', plan, true);
  const source = '展示会の連絡係', occurredAt = new Date().toISOString();
  const memo = await capture(config, { source, text: '案内板', project: 'wind', occurredAt });
  await correctInput(config, memo.inputId, { source, text: '案内板の設置場所', occurredAt });
  const change = (n: number, op: object) => applyWork(config, 'REQ-' + String(n).padStart(32, '0'), { activation_epoch: epoch, ...op });
  const { item_id } = await change(1, { action: 'create', project_id: 'wind', kind: 'task', text: '日程を確認する' });
  await change(2, { action: 'edit', item_id, expected_revision: 1, waiting_for: source });
  await refreshWork(config);
  for (const text of [await find(config, '案内板'), await pending(config), await bundle(config, [memo.inputId])]) {
    expect(text).toContain('案内板');
    expect(text).not.toContain(source);
  }
}, 60000);
