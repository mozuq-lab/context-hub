import { rm } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { todayIn } from '../src/day-rule.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { privacyPatternsPath, writePrivacyPatternsLocked } from '../src/secrets.js';
import { readWork, applyWork } from '../src/work/service.js';
import { rereadWork, pastReadings, type RereadScope } from '../src/work/reread.js';
import { workflowSetup } from './workflow-fixtures.js';

const roots: string[] = [];
async function prepared() {
  const { config, vault } = await workflowSetup(roots);
  await vault.withLock(() => writePrivacyPatternsLocked(config, vault));
  return { config, vault };
}

afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const request = 'REQ-' + '7'.repeat(32);
const question = 'どこで公開する？';
const response = (quote: string, role = 'question_candidate') => JSON.stringify({
  segments: [{ part: 0, quote, role }],
});
const scope = (day: string): RereadScope => ({
  from: day, to: day, purpose: 'memo', project: '_unassigned', rules: '1', mode: 'extract',
});

test('期間と用途、対象、規則版を確認するまで送信せず、原文・整理・本人操作を変えず別世代で比較する', async () => {
  const { config, vault } = await prepared();
  const input = await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: question });
  await organize(config, new MockLlm());
  const before = await vault.read(input.path), receipts = await vault.files('90_system/receipts');
  const opts = scope(todayIn(config)), model = new MockLlm([response(question)]), call = vi.spyOn(model, 'complete');
  await expect(rereadWork(config, { ...opts, rules: '2' }, { action: 'preview' })).rejects.toThrow();
  const plan = await rereadWork(config, opts, { action: 'preview' });
  expect(plan).toMatchObject({ eligible: 1, estimate: { calls: 1 }, ready: 0 });
  expect(await vault.files('90_system/work/reread')).toEqual([]);
  const run = { action: 'run', check: plan.check, confirm: true } as const;
  await expect(rereadWork(config, opts, run, model)).rejects.toThrow();
  expect(call).not.toHaveBeenCalled();
  const diff = await rereadWork(config, opts, { ...run, allowPaid: true }, model);
  expect(diff).toMatchObject({ ready: 1, difference: { added: 1, removed: 0 } });
  expect((await readWork(config)).candidates).toHaveLength(0);
  const apply = { action: 'apply', check: diff.apply_check, confirm: true } as const;
  await applyWork(config, request, { action: 'create', project_id: null, kind: 'task', text: '会場を確認する' });
  await expect(rereadWork(config, opts, apply)).rejects.toThrow();
  const next = await rereadWork(config, opts, { action: 'preview' });
  expect(next.estimate.calls).toBe(0);
  await rereadWork(config, opts, { ...apply, check: next.apply_check });
  expect((await readWork(config)).candidates[0]?.quote).toBe(question);
  const active = await rereadWork(config, opts, { action: 'preview' });
  await rereadWork(config, opts, { action: 'rollback', check: active.rollback_check, confirm: true });
  const state = await readWork(config);
  expect(state.items.map(i => i.text)).toEqual(['会場を確認する']);
  expect(state.candidates).toHaveLength(0);
  expect(await vault.read(input.path)).toBe(before);
  expect(await vault.files('90_system/receipts')).toEqual(receipts);
  expect(call).toHaveBeenCalledTimes(1);
});

test('停止後は原文の版と規則が一致する成功分だけを再利用する。除外した文はモデルにも説明にも載せない', async () => {
  const { config } = await prepared();
  for (const text of ['展示場所を決める', '机の数を数える']) await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text });
  await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: '秘密の展示', reference: true });
  await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: '作業報告の見本', kind: 'work-summary' });
  await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: '非公開の場所' });
  await organize(config, new MockLlm());
  config.privacy = { redactSecrets: true, patterns: [{ label: '非公開', pattern: '非公開の場所' }] };
  const opts = scope(todayIn(config));
  const model = new MockLlm(['{"segments":[]}', new Error('途中停止'), '{"segments":[]}']);
  const call = vi.spyOn(model, 'complete');
  const plan = await rereadWork(config, opts, { action: 'preview' });
  expect(plan.eligible).toBe(2);
  const run = { action: 'run', check: plan.check, confirm: true, allowPaid: true } as const;
  await expect(rereadWork(config, opts, run, model)).rejects.toThrow();
  const resume = await rereadWork(config, opts, { action: 'preview' });
  expect(resume).toMatchObject({ ready: 1, estimate: { calls: 1 } });
  await rereadWork(config, opts, { ...run, action: 'resume', check: resume.check }, model);
  expect(call).toHaveBeenCalledTimes(3);
  expect(JSON.stringify([call.mock.calls, plan])).not.toMatch(/秘密の展示|作業報告の見本|非公開の場所/);
});

test('過去の問いと観察は検索だけ。再集計で同じ根拠の見送りを復活させない', async () => {
  const { config } = await prepared();
  const fact = '展示は終わった。';
  await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: fact + question });
  await organize(config, new MockLlm([JSON.stringify({
    category: 'unclassified', summary: '展示の相談', project_candidates: [], next_action_suggestions: [],
    extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null,
    segments: [{ part: 0, quote: fact, role: 'observation' }, { part: 1, quote: question, role: 'question_candidate' }],
  })]));
  const opts: RereadScope = { ...scope(todayIn(config)), mode: 'recount' };
  const candidate = (await readWork(config)).candidates.find(c => c.kind === 'question')!;
  const found = await pastReadings(config, opts);
  expect(found.questions).toBe(1);
  expect(found.rows).toContainEqual(expect.objectContaining({ quote: fact, kind: 'observation' }));
  await applyWork(config, request, { action: 'dismiss', candidate_id: candidate.candidate_id,
    revision_id: candidate.source_ref.revision, expected_revision: 0 });
  expect((await pastReadings(config, opts, question)).questions).toBe(0);
  const plan = await rereadWork(config, opts, { action: 'preview' });
  expect(plan.estimate.calls).toBe(0);
  const done = await rereadWork(config, opts, { action: 'run', confirm: true, check: plan.check });
  await rereadWork(config, opts, { action: 'apply', confirm: true, check: done.apply_check });
  expect((await readWork(config)).candidates.some(c => c.candidate_id === candidate.candidate_id)).toBe(false);
});

test('再開の見積もりは未保存分だけ。確認した金額・途中記録・端末の依頼を再確認する', async () => {
  const { config, vault } = await prepared();
  for (const text of [question, 'どんな配置にする？']) await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text });
  await organize(config, new MockLlm());
  // 単価と見積もりの計算だけを実モデル用の設定にして、送信先には引き続きモックを渡す。
  config.organize.llm.provider = 'openclaw-infer';
  const opts = scope(todayIn(config));
  const preview = { action: 'preview', unitYen: 1.5, limit: 1 } as const;
  const mock = new MockLlm(['{"segments":[]}']);
  const call = vi.spyOn(mock, 'complete');
  const plan = await rereadWork(config, opts, preview);
  expect(plan.estimate).toMatchObject({ calls: 2, estimated_yen: 3, batch_calls: 1, batch_yen: 1.5 });
  const run = { ...preview, action: 'run', check: plan.check, confirm: true, allowPaid: true } as const;
  await expect(rereadWork(config, opts, { ...run, unitYen: 2 }, mock)).rejects.toThrow();
  const partial = await rereadWork(config, opts, run, mock);
  expect(partial.estimate).toMatchObject({ calls: 1, estimated_yen: 1.5 });
  expect(partial.apply_check).toBeUndefined();
  await vault.remove((await vault.files('90_system/work/reread/staged'))[0]!);
  await expect(rereadWork(config, opts, { ...run, action: 'resume', check: partial.check }, mock)).rejects.toThrow();
  await vault.write('Input/' + request + '.md', '同期中');
  const blocked = await rereadWork(config, opts, preview);
  expect(blocked.blocked).toBe(true);
  await expect(rereadWork(config, opts, { ...run, check: blocked.check }, mock)).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(1);
});

test('抽出中に増えた本人操作は再比較する。取り直しはせず、資料化した記録の以前の差分は適用しない', async () => {
  const { config } = await prepared();
  const { inputId } = await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text: question });
  await organize(config, new MockLlm());
  const opts = scope(todayIn(config)), plan = await rereadWork(config, opts, { action: 'preview' });
  const mock = new MockLlm();
  const call = vi.spyOn(mock, 'complete').mockImplementationOnce(async () => {
    await applyWork(config, request, { action: 'create', project_id: null, kind: 'task', text: '受付を確認' });
    return { text: response(question) };
  });
  await expect(rereadWork(config, opts, { action: 'run', check: plan.check, confirm: true, allowPaid: true }, mock)).rejects.toThrow('再び');
  const next = await rereadWork(config, opts, { action: 'preview' });
  expect(next.estimate.calls).toBe(0);
  expect(next.apply_check).toBeDefined();
  const { setReferenceMark } = await import('../src/reference-marks.js');
  await setReferenceMark(config, { inputId, action: 'add', source: 'cli' });
  await expect(rereadWork(config, opts, { action: 'apply', check: next.apply_check, confirm: true })).rejects.toThrow();
  expect((await rereadWork(config, opts, { action: 'preview' })).eligible).toBe(0);
  expect(call).toHaveBeenCalledTimes(1);
});

test('同期規則が未着なら送信しない。応答中に別の依頼が届いたときは成功分を保存して中断する', async () => {
  const { config, vault } = await prepared();
  for (const text of [question, '看板を作る']) await capture(config, { source: 'cli', occurredAt: new Date().toISOString(), text });
  await organize(config, new MockLlm());
  const opts = scope(todayIn(config)), plan = await rereadWork(config, opts, { action: 'preview' });
  const mock = new MockLlm();
  const call = vi.spyOn(mock, 'complete').mockImplementationOnce(async () => {
    await vault.write('Input/' + request + '.md', '同期中');
    return { text: '{"segments":[]}' };
  });
  const run = { action: 'run', check: plan.check, confirm: true, allowPaid: true } as const;
  await vault.remove(privacyPatternsPath);
  await expect(rereadWork(config, opts, run, mock)).rejects.toThrow(/検査規則/);
  expect(call).not.toHaveBeenCalled();
  await vault.withLock(() => writePrivacyPatternsLocked(config, vault));
  await expect(rereadWork(config, opts, run, mock)).rejects.toThrow(/再び/);
  expect(await rereadWork(config, opts, { action: 'preview' })).toMatchObject({ ready: 1, blocked: true, estimate: { calls: 1 } });
  expect(call).toHaveBeenCalledTimes(1);
});
