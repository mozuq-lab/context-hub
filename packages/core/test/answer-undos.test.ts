import { afterEach, expect, test } from 'vitest';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup } from './workflow-fixtures.js';
import { aiCandidate } from './review-fixtures.js';
import { POLICY_FOLD_SCOPE, unfoldItem, writeItemFoldsLocked } from '../src/item-folds.js';
import { undoAnswer, undoableAnswers } from '../src/answer-undo-actions.js';
import { answerUndoPath, readAnswerUndos } from '../src/answer-undos.js';
import { approve, propose, reject } from '../src/approvals.js';
import { readReviewCandidates } from '../src/candidate-review.js';
import { moveAction } from '../src/action-moves.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildDigest } from '../src/digest.js';
import { doctor } from '../src/doctor.js';
import { buildHistory } from '../src/history.js';
import { intakeFeatures } from '../src/intake.js';
import { answerDecisionCheck, decisionCheckViews, readDecisionChecks } from '../src/item-decision-checks.js';
import { itemDetail } from '../src/item-detail.js';
import { UNASSIGNED_SCOPE, readItemResolutions, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, completeOccurrence, readItemOccurrences, readItemSchedules, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemSteps } from '../src/item-steps.js';
import { computeWaitReplies, dismissWaitReply } from '../src/item-wait-replies.js';
import { setItemWait } from '../src/item-waits.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { decideProject, listProjectCandidates } from '../src/project-proposals.js';
import { setMemoSplit } from '../src/memo-split-actions.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { addProject, readProjects } from '../src/projects.js';
import { packet } from './workflow-fixtures.js';
import { ingest } from '../src/intake.js';
import { dismissResolutionHint } from '../src/resolution-hints.js';
import { Vault, hash } from '../src/storage.js';
import { readMemoSplitState } from '../src/memo-splits.js';
import type { HubConfig, OrganizeResult } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });
const NONE = { source: 'cli' } as const;
const refused = (cause: string) => ({ reason: { code: 'answer-undo-refused', cause } });

async function hub() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: '## 次の一手\n- [確認済み] 請求書を出す\n- [確認済み] 見積もりを取る\n## 未解決\n- 配布方法が決まっていない' });
  await organize(config, new MockLlm());
  const item = async (text: string) => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === text)!;
  return { config, vault, item, key: (await item('請求書を出す')).key };
}
const proposal = (title: string): OrganizeResult => ({ category: 'idea', summary: title, project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, project_proposal: { title, aliases: [], keywords: ['読書会', '課題本'], rationale: '続けて出てくる' } }) as unknown as OrganizeResult;

test('方針の候補の却下を取り消すと、同じ中身の候補が新しいIDで確認待ちに戻り、採用できる', async () => {
  const { config, vault, id, hash: digestOf } = await aiCandidate(roots);
  const { approvalId } = await reject(config, id, digestOf), before = await vault.read(`90_system/approvals/${approvalId}.json`);
  expect((await undoableAnswers(config, 10)).map(a => [a.id, a.kind])).toEqual([[approvalId, 'policy']]);
  const undone = await undoAnswer(config, { answerId: approvalId, ...NONE }), to = undone.candidates![0]!.to;
  expect(undone).toMatchObject({ kind: 'policy', deduped: false, candidates: [{ from: id }] });
  // 前の記録は消さず、書き換えない。
  expect(await vault.read(`90_system/approvals/${approvalId}.json`)).toBe(before);
  const items = await readReviewCandidates(config), old = items.find(i => i.id === id)!, now = items.find(i => i.id === to)!;
  expect(old).toMatchObject({ status: 'rejected', undoneAs: to, undoneAt: expect.any(String) });
  expect(now).toMatchObject({ status: 'pending', undoOf: id, claim: old.claim, rationale: old.rationale, inputIds: old.inputIds, generatedAt: old.generatedAt });
  expect(await undoableAnswers(config, 10)).toEqual([]);
  // もう一度取り消しても、候補は増えない。
  expect(await undoAnswer(config, { answerId: approvalId, ...NONE })).toMatchObject({ deduped: true, candidates: [{ from: id, to }] });
  expect((await vault.files('90_system/candidates')).length).toBe(2);
  const adopted = await approve(config, to, now.candidateHash, { scope: 'global' });
  expect(adopted.knowledgeId).toBe(`KNW-${to.slice(4)}`);
  await expect(undoAnswer(config, { answerId: adopted.approvalId, ...NONE })).rejects.toMatchObject(refused('adopted'));
  expect((await doctor(config)).issues).toEqual([]);
});

test('出し直した候補をもう一度外して、また戻せる。本人が作った候補も戻せる', async () => {
  const { config } = await workflowSetup(roots), own = await propose(config, { claim: '金曜は会議を入れない', kind: 'preference' });
  const first = await undoAnswer(config, { answerId: (await reject(config, own.candidateId, own.hash)).approvalId, ...NONE }), to = first.candidates![0]!.to;
  const again = (await readReviewCandidates(config)).find(i => i.id === to)!;
  expect(again.status).toBe('pending');
  const second = await undoAnswer(config, { answerId: (await reject(config, to, again.candidateHash)).approvalId, ...NONE });
  expect((await readReviewCandidates(config)).filter(i => i.status === 'pending').map(i => i.id)).toEqual([second.candidates![0]!.to]);
});

test('言い換えとしてまとめた候補を外して戻すと、まとめたまま1件で並ぶ。分けた候補は分けたまま戻る', async () => {
  const { config, vault } = await workflowSetup(roots), made: Awaited<ReturnType<typeof propose>>[] = [];
  for (const claim of ['正本はMarkdownとする', '元の記録はMarkdownで持つ', '写真は端末に残す']) { made.push(await propose(config, { claim })); await pause(); }
  const [lead, member, split] = made.map(c => c.candidateId) as [string, string, string];
  await vault.withLock(() => writeItemFoldsLocked(vault, [member, split].map(key => ({ scope: POLICY_FOLD_SCOPE, key, into: lead, text: '', into_text: '' }))));
  await unfoldItem(config, { scope: POLICY_FOLD_SCOPE, key: split, text: '', source: 'cli' });
  const ids = new Map([lead, member, split].map(id => [id, id]));
  for (let round = 0; round < 2; round++) {
    // 代表を後から戻しても、前と同じ候補が代表になる。
    for (const id of [split, member, lead]) {
      const c = (await readReviewCandidates(config)).find(i => i.id === ids.get(id))!, { approvalId } = await reject(config, c.id, c.candidateHash);
      ids.set(id, (await undoAnswer(config, { answerId: approvalId, ...NONE })).candidates![0]!.to); await pause();
    }
    const pending = (await readReviewCandidates(config)).filter(i => i.status === 'pending');
    expect(new Map(pending.map(i => [i.id, i.foldedInto]))).toEqual(new Map([[ids.get(lead), undefined], [ids.get(member), ids.get(lead)], [ids.get(split), undefined]]));
  }
  // 取り消しの記録を読めなければ、分けた印を見落とさないよう、まとめない。
  await vault.write((await vault.files('90_system/answer-undos'))[0]!, '{broken');
  expect((await readReviewCandidates(config)).filter(i => i.foldedInto)).toEqual([]);
});

test('元のメモを直した候補は、もう選べないので理由を付けて断る', async () => {
  const { config, vault, id, hash: digestOf, input } = await aiCandidate(roots);
  const { approvalId } = await reject(config, id, digestOf);
  await correctInput(config, input.inputId, { text: '正本は別の形にする', source: 'cli', occurredAt: '2026-11-02T01:00:00Z' });
  await expect(undoAnswer(config, { answerId: approvalId, ...NONE })).rejects.toMatchObject(refused('stale'));
  expect(await vault.files('90_system/answer-undos')).toEqual([]);
  await expect(undoAnswer(config, { answerId: 'APR-01J00000000000000000000009', ...NONE })).rejects.toMatchObject(refused('missing'));
});

test('プロジェクト案を作らないと答えたのを取り消すと、まとめて外した案も一緒に戻り、作れる', async () => {
  const { config } = await workflowSetup(roots);
  for (const [i, title] of ['読書会', '読書会の運営'].entries()) {
    await capture(config, { source: 'cli', occurredAt: `2026-11-0${i + 1}T01:00:00Z`, receivedAt: `2026-11-0${i + 1}T01:00:00Z`, text: `${title}を始めたい` });
    await organize(config, new MockLlm([proposal(title)]));
  }
  const listed = await listProjectCandidates(config), lead = listed.find(c => c.duplicates)!, other = listed.find(c => c.duplicateOf)!;
  const answer = await decideProject(config, { candidateId: lead.candidateId, expectedHash: lead.candidateHash, confirmationToken: lead.confirmationToken, action: 'reject', confirmed: true, source: 'cli', sourceEventId: 'reject', covers: [{ candidateId: other.candidateId, expectedHash: other.candidateHash }] });
  expect((await listProjectCandidates(config)).map(c => c.status)).toEqual(['rejected', 'rejected']);
  const undone = await undoAnswer(config, { answerId: answer.decisionId, ...NONE });
  expect(undone.candidates!.map(c => c.from)).toEqual([lead.candidateId, other.candidateId]);
  const pending = (await listProjectCandidates(config)).filter(c => c.status === 'pending'), restored = pending.find(c => c.duplicates)!;
  expect(pending.map(c => c.candidateId).sort()).toEqual(undone.candidates!.map(c => c.to).sort());
  expect((await readReviewCandidates(config)).filter(c => c.undoneAt).length).toBe(2);
  const made = await decideProject(config, { candidateId: restored.candidateId, expectedHash: restored.candidateHash, confirmationToken: restored.confirmationToken, action: 'approve', confirmed: true, source: 'cli', sourceEventId: 'approve' });
  expect((await readProjects(config)).map(p => p.id)).toEqual([made.projectId]);
  await expect(undoAnswer(config, { answerId: made.decisionId, ...NONE })).rejects.toMatchObject(refused('adopted'));
  expect((await doctor(config)).issues).toEqual([]);
});

test('同じ名前のプロジェクトを作った後は、作らないと答えた案を戻せない', async () => {
  const { config } = await workflowSetup(roots);
  await capture(config, { source: 'cli', occurredAt: '2026-11-01T01:00:00Z', receivedAt: '2026-11-01T01:00:00Z', text: '読書会を始めたい' });
  await organize(config, new MockLlm([proposal('読書会')]));
  const [c] = await listProjectCandidates(config), answer = await decideProject(config, { candidateId: c!.candidateId, expectedHash: c!.candidateHash, confirmationToken: c!.confirmationToken, action: 'reject', confirmed: true, source: 'cli', sourceEventId: 'reject' });
  await addProject(config, { id: 'book', title: '読書会' });
  await expect(undoAnswer(config, { answerId: answer.decisionId, ...NONE })).rejects.toMatchObject(refused('stale'));
});

test('「片付いたかも」の見送りを取り消すと、また候補として示し、もう一度見送れる', async () => {
  const { config, vault, item, key } = await hub();
  const memo = await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: '2026-10-03T00:00:00Z', receivedAt: '2026-10-03T00:00:00Z', text: '完了: 請求書を出す' });
  await organize(config, new MockLlm());
  const hinted = async () => ((await item('請求書を出す')).hints ?? []).length > 0;
  expect(await hinted()).toBe(true);
  const dismissal = await dismissResolutionHint(config, { projectId: 'hub', itemKey: key, inputId: memo.inputId, source: 'mac', sourceEventId: 'one' });
  expect(await hinted()).toBe(false);
  expect(await undoAnswer(config, { answerId: dismissal.dismissalId, ...NONE })).toMatchObject({ kind: 'hint', projectId: 'hub', itemKey: key });
  expect(await hinted()).toBe(true);
  // 前の依頼が遅れて届き直しても、取り消したままにする。
  expect(await dismissResolutionHint(config, { projectId: 'hub', itemKey: key, inputId: memo.inputId, source: 'mac', sourceEventId: 'one' })).toMatchObject({ dismissalId: dismissal.dismissalId, deduped: true });
  expect(await hinted()).toBe(true);
  expect(await dismissResolutionHint(config, { projectId: 'hub', itemKey: key, inputId: memo.inputId, source: 'mac', sourceEventId: 'two' })).toMatchObject({ deduped: false });
  expect(await hinted()).toBe(false);
  // 統合したプロジェクトでの見送りも取り消せる。
  await addProject(config, { id: 'main', title: '本流' });
  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  await mergeProjects(config, { fromId: 'hub', fromHash: await definition('hub'), intoId: 'main', intoHash: await definition('main'), source: 'cli' });
  const [last] = await undoableAnswers(config, 1);
  await undoAnswer(config, { answerId: last!.id, ...NONE });
  expect((await readNowItems(vault, 'main'))!.items.find(i => i.text === '請求書を出す')!.hints).toHaveLength(1);
});

test('「返事が来たかも」の見送りを取り消すと、また一覧に出る', async () => {
  const { config, vault, item } = await hub(), clock = new Date('2026-11-13T00:00:00Z'), key = (await item('見積もりを取る')).key;
  await setItemWait(config, { projectId: 'hub', itemKey: key, waiting: { who: '田中さん', since: '2026-11-05' }, source: 'cli', now: clock });
  const memo = await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-12T01:00:00Z', receivedAt: '2026-11-12T01:00:00Z', text: '田中さんと見積もりの話をした' });
  const shown = async () => (await computeWaitReplies(config, vault, clock)).replies.replies.map(r => r.input_id);
  const { dismissalId } = await dismissWaitReply(config, { projectId: 'hub', itemKey: key, inputId: memo.inputId, source: 'cli', now: clock });
  expect(await shown()).toEqual([]);
  expect(await undoAnswer(config, { answerId: dismissalId, ...NONE, now: clock })).toMatchObject({ kind: 'wait-reply', itemKey: key });
  expect(await shown()).toEqual([memo.inputId]);
  expect(await dismissWaitReply(config, { projectId: 'hub', itemKey: key, inputId: memo.inputId, source: 'cli', now: clock })).toMatchObject({ deduped: false });
  expect(await shown()).toEqual([]);
});

const pause = () => new Promise(resolve => setTimeout(resolve, 5));
test('定例の今回の完了を取り消すと、期日・見直す日・重み・手順が戻り、回数にも数えない', async () => {
  const { config, vault, item, key } = await hub();
  const due = addDays(todayIn(config), 3), review = addDays(due, -1);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due, reviewAfter: review, repeat: { unit: 'week', every: 1 }, firmness: 'firm', source: 'cli' });
  await setItemSteps(config, { projectId: 'hub', itemKey: key, steps: { items: ['金額を確かめる', '送る'], done: 1 }, source: 'cli' });
  await pause();
  const done = await completeOccurrence(config, { projectId: 'hub', itemKey: key, action: 'done', due, source: 'mac', sourceEventId: 'round' });
  expect(await item('請求書を出す')).toMatchObject({ schedule: { due: done.nextDue }, steps: { done: 0 }, rounds: { recent: ['done'] } });
  await pause();
  expect(await undoAnswer(config, { answerId: done.occurrenceId, ...NONE })).toMatchObject({ kind: 'occurrence', due, projectId: 'hub', itemKey: key });
  const back = await item('請求書を出す');
  expect(back).toMatchObject({ schedule: { due, review_after: review, firmness: 'firm', repeat: { unit: 'week', every: 1 } }, steps: { done: 1 } });
  expect(back.rounds).toBeUndefined();
  expect((await readItemOccurrences(vault)).records).toEqual([]);
  expect((await readItemOccurrences(vault, { undone: true })).records).toHaveLength(1);
  expect(await buildHistory(config, 'hub')).not.toContain('の回を完了');
  expect(await buildDigest(config)).not.toContain('期間内に完了した定例の回');
  const labels = (await itemDetail(config, 'hub', key)).history.map(h => h.label);
  expect(labels).toEqual(expect.arrayContaining([`定例の今回を完了し、次の回へ進んだ（期日 ${done.nextDue}）`, `定例の回を片付けたのを取り消し、前の期日に戻した（期日 ${due}）`, '定例の回を片付けたのを取り消し、手順を戻した（1/2）']));
  // 前の依頼が届き直しても進めず、新しい依頼ならもう一度片付けられる。
  expect(await completeOccurrence(config, { projectId: 'hub', itemKey: key, action: 'done', due, source: 'mac', sourceEventId: 'round' })).toMatchObject({ deduped: true });
  expect((await item('請求書を出す')).schedule!.due).toBe(due);
  await pause();
  expect(await completeOccurrence(config, { projectId: 'hub', itemKey: key, action: 'skip', due, source: 'mac', sourceEventId: 'round-2' })).toMatchObject({ deduped: false, nextDue: done.nextDue });
  expect((await item('請求書を出す')).rounds).toMatchObject({ recent: ['skip'] });
});

test('定例の回は新しい方から順に戻せる。日付を変えた後・片付けた後は断る', async () => {
  const { config, item, key } = await hub(), due = addDays(todayIn(config), 1);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due, reviewAfter: null, repeat: { unit: 'day', every: 1 }, source: 'cli' });
  const round = async (on: string) => { await pause(); return completeOccurrence(config, { projectId: 'hub', itemKey: key, action: 'done', due: on, source: 'cli' }); };
  const first = await round(due), second = await round(first.nextDue);
  await pause();
  await expect(undoAnswer(config, { answerId: first.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
  await undoAnswer(config, { answerId: second.occurrenceId, ...NONE });
  await pause();
  expect(await undoAnswer(config, { answerId: first.occurrenceId, ...NONE })).toMatchObject({ due });
  expect((await item('請求書を出す')).schedule!.due).toBe(due);
  const third = await round(due);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: addDays(due, 9), reviewAfter: null, source: 'cli' });
  await expect(undoAnswer(config, { answerId: third.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
  await pause();
  const fourth = await round(addDays(due, 9));
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', source: 'cli' });
  await expect(undoAnswer(config, { answerId: fourth.occurrenceId, ...NONE })).rejects.toMatchObject(refused('closed'));
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'reopen', source: 'cli' });
  expect(await undoAnswer(config, { answerId: fourth.occurrenceId, ...NONE })).toMatchObject({ due: addDays(due, 9) });
});

test('答え合わせの答えを取り消すと、答える前の日に戻り、もう一度答えられる', async () => {
  const { config, vault, item } = await hub(), key = (await item('配布方法が決まっていない')).key, today = todayIn(config), first = addDays(today, 30), later = addDays(today, 60);
  const { resolutionId } = await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', checkOn: first, source: 'cli' });
  const answer = async (fields: object) => { await pause(); return answerDecisionCheck(config, { projectId: 'hub', itemKey: key, resolutionId, source: 'cli', ...fields } as Parameters<typeof answerDecisionCheck>[1]); };
  const views = async () => decisionCheckViews((await readDecisionChecks(vault)).records, await readItemResolutions(vault), new Map(), config);
  const unsure = await answer({ outcome: 'unsure', checkOn: later }), good = await answer({ outcome: 'good', note: '早く試せた' });
  expect((await views()).answered).toHaveLength(1);
  await expect(undoAnswer(config, { answerId: unsure.decisionCheckId, ...NONE })).rejects.toMatchObject(refused('changed'));
  await pause();
  expect(await undoAnswer(config, { answerId: good.decisionCheckId, ...NONE })).toMatchObject({ kind: 'decision-check', projectId: 'hub', itemKey: key });
  expect(await views()).toMatchObject({ pending: [{ checkOn: later, outcome: null }], answered: [] });
  expect(await buildHistory(config, 'hub')).not.toContain('早く試せた');
  await pause();
  await undoAnswer(config, { answerId: unsure.decisionCheckId, ...NONE });
  expect(await views()).toMatchObject({ pending: [{ checkOn: first }] });
  const bad = await answer({ outcome: 'bad' });
  expect((await views()).answered).toMatchObject([{ outcome: 'bad' }]);
  // 答え合わせの日を付けた記録は答えではない。
  await expect(undoAnswer(config, { answerId: (await readDecisionChecks(vault)).records[0]!.id, ...NONE })).rejects.toMatchObject(refused('missing'));
  expect((await itemDetail(config, 'hub', key)).history.map(h => h.label)).toContain(`答え合わせの答えを取り消した（答え合わせの日 ${first}）`);
  expect(bad.deduped).toBe(false);
});

test('途中で止まった取り消しは、同じ中身で書き足す。不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault, id, hash: digestOf } = await aiCandidate(roots), { approvalId } = await reject(config, id, digestOf);
  const to = (await undoAnswer(config, { answerId: approvalId, source: 'mac', sourceEventId: 'undo' })).candidates![0]!.to, path = `90_system/candidates/${to}.md`, raw = await vault.read(path);
  await rm(join(config.vaultPath, path));
  expect(await undoAnswer(config, { answerId: approvalId, source: 'mac', sourceEventId: 'undo' })).toMatchObject({ deduped: true });
  expect(await vault.read(path)).toBe(raw);
  await expect(undoAnswer(config, { answerId: 'HDM-01J00000000000000000000009', source: 'mac', sourceEventId: 'undo' })).rejects.toMatchObject(refused('event-conflict'));
  await writeFile(join(config.vaultPath, answerUndoPath(approvalId)), '{}');
  expect((await readAnswerUndos(vault)).problems).toEqual([answerUndoPath(approvalId)]);
  await expect(undoAnswer(config, { answerId: approvalId, ...NONE })).rejects.toMatchObject(refused('unreadable'));
  expect((await doctor(config)).issues.join('\n')).toContain('答えを取り消した記録が不正です');
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain('答えを取り消した記録が不正です');
  expect(intakeFeatures(config as HubConfig)).toMatchObject({ answer_undo: { kinds: ['policy', 'project', 'hint', 'wait-reply', 'occurrence', 'decision-check'] } });
});

const daily = (config: HubConfig, projectId: string, itemKey: string, due: string) => setItemSchedule(config, { projectId, itemKey, due, reviewAfter: null, repeat: { unit: 'day', every: 1 }, source: 'cli' });
const finish = async (config: HubConfig, projectId: string, itemKey: string, due: string) => { await pause(); const r = await completeOccurrence(config, { projectId, itemKey, action: 'done', due, source: 'cli' }); await pause(); return r; };

test.each([
  ['繰り返し', { repeat: { unit: 'week', every: 2 } }],
  ['重み', { firmness: 'firm' }],
  ['見直す日', { reviewAfter: 1 }],
  ['繰り返し（別の置き場へ移した行動）', { repeat: { unit: 'week', every: 2 } }],
] as const)('期日を変えずに%sだけを変えていれば、後の回を取り消しても、その前の回は断って本人の設定を残す', async (name, change) => {
  const { config, vault } = await hub(), due = todayIn(config), moves = name.includes('移した');
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '花に水をやる' });
  await rebuildDashboard(config);
  const { key } = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '花に水をやる')!;
  const set = (at: string, over: object) => setItemSchedule(config, { projectId: UNASSIGNED_SCOPE, itemKey: key, due: at, reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli', ...over });
  const shown = async (scope: string) => { const { id: _id, ...rest } = (await readNowItems(vault, scope))!.items.find(i => i.text === '花に水をやる')!.schedule!; return rest; };
  await set(due, {});
  const first = await finish(config, UNASSIGNED_SCOPE, key, due);
  await set(first.nextDue, 'reviewAfter' in change ? { reviewAfter: addDays(first.nextDue, -change.reviewAfter) } : change);
  const own = await shown(UNASSIGNED_SCOPE), second = await finish(config, UNASSIGNED_SCOPE, key, first.nextDue);
  if (moves) { await moveAction(config, { from: UNASSIGNED_SCOPE, itemKey: key, to: 'hub', source: 'cli', occurredAt: new Date().toISOString() }); await pause(); }
  await undoAnswer(config, { answerId: second.occurrenceId, ...NONE }); await pause();
  expect(await shown(moves ? 'hub' : UNASSIGNED_SCOPE)).toEqual(own);
  await expect(undoAnswer(config, { answerId: first.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
  expect(await shown(moves ? 'hub' : UNASSIGNED_SCOPE)).toEqual(own);
});

test('同じ作業要約の別の定例を、取り違えて戻さない', async () => {
  const { config, item, key } = await hub(), other = (await item('見積もりを取る')).key, due = todayIn(config);
  // 一覧で先に並ぶ方（A）の2回目を取り消してから、後に並ぶ方（B）の1回目を取り消す。
  await daily(config, 'hub', key, due); await daily(config, 'hub', other, due);
  const b = await finish(config, 'hub', other, due), a = await finish(config, 'hub', key, due), a2 = await finish(config, 'hub', key, a.nextDue);
  await undoAnswer(config, { answerId: a2.occurrenceId, ...NONE });
  await setItemSchedule(config, { projectId: 'hub', itemKey: other, due: addDays(due, 20), reviewAfter: null, source: 'cli' });
  await expect(undoAnswer(config, { answerId: b.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
  await finish(config, 'hub', other, addDays(due, 20));
  expect((await item('請求書を出す')).schedule!.due).toBe(a.nextDue);
  expect(await undoAnswer(config, { answerId: a.occurrenceId, ...NONE })).toMatchObject({ itemKey: key, due });
  expect((await item('見積もりを取る')).schedule!.due).toBe(addDays(due, 21));
});

test('作業要約が届き直して項目のキーが変わっても、新しい回から順に戻せる', async () => {
  const { config, item, key } = await hub(), due = todayIn(config);
  await daily(config, 'hub', key, due);
  const first = await finish(config, 'hub', key, due);
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '## 次の一手\n- [確認済み] 請求書を出す' });
  await organize(config, new MockLlm());
  const now = (await item('請求書を出す')).key;
  expect(now).not.toBe(key);
  const second = await finish(config, 'hub', now, first.nextDue);
  await undoAnswer(config, { answerId: second.occurrenceId, ...NONE }); await pause();
  expect(await undoAnswer(config, { answerId: first.occurrenceId, ...NONE })).toMatchObject({ itemKey: now, due });
  expect((await item('請求書を出す')).schedule!.due).toBe(due);
});

test('片付けた後に別の置き場へ移した行動は、移った先で期日と手順を戻す', async () => {
  const { config, vault } = await hub(), due = todayIn(config);
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '花に水をやる' });
  await rebuildDashboard(config);
  const loose = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '花に水をやる')!;
  await daily(config, UNASSIGNED_SCOPE, loose.key, due);
  await setItemSteps(config, { projectId: UNASSIGNED_SCOPE, itemKey: loose.key, steps: { items: ['ベランダ', '玄関'], done: 1 }, source: 'cli' });
  const plain = await finish(config, UNASSIGNED_SCOPE, loose.key, due);
  await undoAnswer(config, { answerId: plain.occurrenceId, ...NONE });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.key === loose.key)).toMatchObject({ schedule: { due }, steps: { done: 1 } });
  const again = await finish(config, UNASSIGNED_SCOPE, loose.key, due);
  const moved = await moveAction(config, { from: UNASSIGNED_SCOPE, itemKey: loose.key, to: 'hub', source: 'cli', occurredAt: new Date().toISOString() });
  const before = (await readNowItems(vault, UNASSIGNED_SCOPE))!.generated_at;
  await pause();
  expect(await undoAnswer(config, { answerId: again.occurrenceId, ...NONE })).toMatchObject({ projectId: 'hub', itemKey: moved.itemKey, due });
  // 片付けたときの置き場の一覧も作り直す。
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.generated_at > before).toBe(true);
  const now = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === moved.itemKey)!;
  expect(now).toMatchObject({ schedule: { due }, steps: { done: 1 } });
  expect(now.rounds).toBeUndefined();
});

test('却下した後に話ごとに分けたメモは、分けた側の同じ内容の候補が確認待ちに戻る', async () => {
  const { config } = await workflowSetup(roots), rule = '配色は青で統一すると決めた。', text = `${rule}\n\n別件で棚を買う`;
  const read = { ...proposal('x'), project_proposal: undefined, category: 'decision-candidate', knowledge_candidate: { kind: 'decision', claim: '配色は青で統一する', rationale: '本人が決めた' } } as unknown as OrganizeResult;
  const { inputId } = await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text });
  await organize(config, new MockLlm([read]));
  const [found] = await readReviewCandidates(config), { approvalId } = await reject(config, found!.id, found!.candidateHash);
  await setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(text), parts: [{ start: 0, end: rule.length }], source: 'cli', sourceEventId: 's' });
  await organize(config, new MockLlm([read]));
  const pending = async () => (await readReviewCandidates(config)).filter(c => c.status === 'pending').map(c => c.claim);
  expect(await pending()).toEqual([]);
  const undone = await undoAnswer(config, { answerId: approvalId, ...NONE });
  // 分けている間は分けた側の候補だけが並び、分けるのをやめると、出し直した候補が並ぶ。
  const rows = async () => (await readReviewCandidates(config)).filter(c => c.status === 'pending').map(c => c.id);
  expect(await pending()).toEqual(['配色は青で統一する']);
  expect(await rows()).not.toContain(undone.candidates![0]!.to);
  await setMemoSplit(config, { action: 'undo', inputId, splitId: (await readMemoSplitState(new Vault(config))).splits.get(inputId)!.id, source: 'cli', sourceEventId: 'u' });
  expect(await rows()).toEqual([undone.candidates![0]!.to]);
});

test('根拠が未同期なら断らずに待ち、同期が済めば戻す', async () => {
  const { config, vault, id, hash: digestOf, input } = await aiCandidate(roots), { approvalId } = await reject(config, id, digestOf);
  const receipt = join(config.vaultPath, `90_system/receipts/${input.inputId}.json`);
  await rename(receipt, `${receipt}.later`);
  await packet(config, { operation: 'answer-undo', answer_id: approvalId, confirmed: true }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 0 });
  expect(await vault.files('90_system/answer-undos')).toEqual([]);
  await rename(`${receipt}.later`, receipt);
  expect(await ingest(config)).toMatchObject({ accepted: 1 });
  expect((await readReviewCandidates(config)).filter(c => c.status === 'pending')).toHaveLength(1);
});

test('まとめて外した案の一部が未同期なら、残りだけを戻さずに待つ', async () => {
  const { config } = await workflowSetup(roots);
  for (const [i, title] of ['読書会', '読書会の運営'].entries()) {
    await capture(config, { source: 'cli', occurredAt: `2026-11-0${i + 1}T01:00:00Z`, receivedAt: `2026-11-0${i + 1}T01:00:00Z`, text: `${title}を始めたい` });
    await organize(config, new MockLlm([proposal(title)]));
  }
  const listed = await listProjectCandidates(config), lead = listed.find(c => c.duplicates)!, other = listed.find(c => c.duplicateOf)!;
  const answer = await decideProject(config, { candidateId: lead.candidateId, expectedHash: lead.candidateHash, confirmationToken: lead.confirmationToken, action: 'reject', confirmed: true, source: 'cli', sourceEventId: 'reject', covers: [{ candidateId: other.candidateId, expectedHash: other.candidateHash }] });
  const path = join(config.vaultPath, other.path);
  await rename(path, `${path}.later`);
  await expect(undoAnswer(config, { answerId: answer.decisionId, ...NONE })).rejects.not.toHaveProperty('reason');
  await rename(`${path}.later`, path);
  expect((await undoAnswer(config, { answerId: answer.decisionId, ...NONE })).candidates).toHaveLength(2);
});

test('統合を取り消した後に見送りを取り消すと、元のプロジェクトの一覧にも出る', async () => {
  const { config, vault, item } = await hub();
  const memo = await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: '2026-10-03T00:00:00Z', receivedAt: '2026-10-03T00:00:00Z', text: '完了: 請求書を出す' });
  await organize(config, new MockLlm());
  await addProject(config, { id: 'main', title: '本流' });
  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!), both = async () => ({ fromId: 'hub', fromHash: await definition('hub'), intoId: 'main', intoHash: await definition('main'), source: 'cli' });
  await mergeProjects(config, await both());
  const key = (await readNowItems(vault, 'main'))!.items.find(i => i.text === '請求書を出す')!.key;
  const { dismissalId } = await dismissResolutionHint(config, { projectId: 'main', itemKey: key, inputId: memo.inputId, source: 'cli' });
  await unmergeProject(config, await both());
  expect((await item('請求書を出す')).hints ?? []).toEqual([]);
  await undoAnswer(config, { answerId: dismissalId, ...NONE });
  expect((await item('請求書を出す')).hints).toHaveLength(1);
});

test('同じ文面の別の項目の手順と見直す日を、定例へ書き込まない', async () => {
  const { config, vault, key } = await hub(), due = addDays(todayIn(config), 9), steps = (itemKey: string, items: string[], done: number) => setItemSteps(config, { projectId: 'hub', itemKey, steps: { items, done }, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due, reviewAfter: addDays(due, -1), repeat: { unit: 'day', every: 1 }, source: 'cli' });
  await steps(key, ['金額', '送る'], 1);
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-10-04T00:00:00Z', receivedAt: '2026-10-04T00:00:00Z', text: '請求書を出す' });
  await rebuildDashboard(config);
  const own = (await readNowItems(vault, 'hub'))!.items.find(i => i.action && i.text === '請求書を出す')!;
  await setItemSchedule(config, { projectId: 'hub', itemKey: own.key, due, reviewAfter: addDays(due, -5), source: 'cli' });
  await steps(own.key, ['甲', '乙', '丙'], 2);
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '## 次の一手\n- [確認済み] 請求書を出す' });
  await organize(config, new MockLlm());
  const row = async () => (await readNowItems(vault, 'hub'))!.items.find(i => !i.action && i.text === '請求書を出す' && i.schedule?.repeat)!, now = (await row()).key;
  const done = await finish(config, 'hub', now, due);
  expect(await undoAnswer(config, { answerId: done.occurrenceId, ...NONE })).toMatchObject({ itemKey: now });
  expect(await row()).toMatchObject({ schedule: { due, review_after: addDays(due, -1) }, steps: { items: ['金額', '送る'], done: 1 } });
});

test('文面を直した行動でも、見直す日と手順を戻す', async () => {
  const { config, vault } = await hub(), due = addDays(todayIn(config), 5);
  const own = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.action)!;
  const { inputId } = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-10-04T00:00:00Z', receivedAt: '2026-10-04T00:00:00Z', text: '花に水' });
  await rebuildDashboard(config);
  await setItemSchedule(config, { projectId: 'hub', itemKey: (await own()).key, due, reviewAfter: addDays(due, -1), repeat: { unit: 'day', every: 1 }, source: 'cli' });
  await setItemSteps(config, { projectId: 'hub', itemKey: (await own()).key, steps: { items: ['ベランダ', '玄関'], done: 1 }, source: 'cli' });
  await correctInput(config, inputId, { text: '花に水をやる', source: 'cli', occurredAt: '2026-10-06T00:00:00Z' });
  await rebuildDashboard(config);
  const done = await finish(config, 'hub', (await own()).key, due);
  await undoAnswer(config, { answerId: done.occurrenceId, ...NONE });
  expect(await own()).toMatchObject({ text: '花に水をやる', schedule: { due, review_after: addDays(due, -1) }, steps: { done: 1 } });
});

test.each(['移してから2回目を取り消す', '2回目を取り消してから移す'])('2回片付けた行動は、%s順でも1回目まで戻せる', async order => {
  const { config, vault } = await hub(), due = todayIn(config);
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '花に水をやる' });
  await rebuildDashboard(config);
  const { key } = (await readNowItems(vault, UNASSIGNED_SCOPE))!.items.find(i => i.text === '花に水をやる')!;
  await daily(config, UNASSIGNED_SCOPE, key, due);
  const first = await finish(config, UNASSIGNED_SCOPE, key, due), second = await finish(config, UNASSIGNED_SCOPE, key, first.nextDue);
  const move = async () => { const m = await moveAction(config, { from: UNASSIGNED_SCOPE, itemKey: key, to: 'hub', source: 'cli', occurredAt: new Date().toISOString() }); await pause(); return m; };
  const undo = async () => { await undoAnswer(config, { answerId: second.occurrenceId, ...NONE }); await pause(); };
  let moved;
  if (order.startsWith('移して')) { moved = await move(); await undo(); } else { await undo(); moved = await move(); }
  expect(await undoAnswer(config, { answerId: first.occurrenceId, ...NONE })).toMatchObject({ projectId: 'hub', itemKey: moved.itemKey, due });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === moved.itemKey)!.schedule!.due).toBe(due);
});

test('AIの行を2回片付けて「やることに確定」した後も、1回目まで戻せる', async () => {
  const { config, vault, key } = await hub(), due = todayIn(config);
  await daily(config, 'hub', key, due);
  const first = await finish(config, 'hub', key, due), second = await finish(config, 'hub', key, first.nextDue), row = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === key)!;
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: new Date().toISOString(), text: row.text, meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: key } });
  await rebuildDashboard(config);
  const own = () => readNowItems(vault, 'hub').then(l => l!.items.find(i => i.action)!);
  await pause();
  await undoAnswer(config, { answerId: second.occurrenceId, ...NONE }); await pause();
  expect(await undoAnswer(config, { answerId: first.occurrenceId, ...NONE })).toMatchObject({ itemKey: (await own()).key, due });
  expect((await own()).schedule!.due).toBe(due);
});

test('次の回の日付の記録が未同期なら、断らずに待つ', async () => {
  const { config, vault, key } = await hub(), due = todayIn(config);
  await daily(config, 'hub', key, due);
  const done = await finish(config, 'hub', key, due), path = join(config.vaultPath, `90_system/item-schedules/${(await readItemOccurrences(vault)).records[0]!.schedule_id}.json`);
  await rename(path, `${path}.later`);
  await expect(undoAnswer(config, { answerId: done.occurrenceId, ...NONE })).rejects.not.toHaveProperty('reason');
  await rename(`${path}.later`, path);
  expect(await undoAnswer(config, { answerId: done.occurrenceId, ...NONE })).toMatchObject({ due });

  // 後の回を取り消した記録だけが届いているときは、その中身で判断する。
  const a = await finish(config, 'hub', key, due);
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: addDays(due, 9), reviewAfter: null, source: 'cli' }); await pause();
  const changed = (await readItemSchedules(vault)).records.at(-1)!, b = await finish(config, 'hub', key, addDays(due, 9));
  await undoAnswer(config, { answerId: b.occurrenceId, ...NONE });
  const undo = (await readItemSchedules(vault)).records.at(-1)!, hide = async (id: string) => { const file = join(config.vaultPath, `90_system/item-schedules/${id}.json`); await rename(file, `${file}.later`); return () => rename(`${file}.later`, file); };
  let back = await hide(undo.id);
  await expect(undoAnswer(config, { answerId: a.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
  await back();
  // 間に本人が付け直した記録だけがないときは、戻さずに待つ。
  back = await hide(changed.id);
  await expect(undoAnswer(config, { answerId: a.occurrenceId, ...NONE })).rejects.not.toHaveProperty('reason');
  await back();
  await expect(undoAnswer(config, { answerId: a.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
});

/** 期日・見直す日・手順の付いた毎日の行動と、置き場を移しながら片付ける・取り消す操作。 */
async function watering() {
  const { config, vault } = await hub(), due = todayIn(config);
  for (const id of ['p2', 'p3']) await addProject(config, { id, title: id });
  await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '花に水をやる' });
  await rebuildDashboard(config);
  let scope: string = UNASSIGNED_SCOPE;
  const row = async () => (await readNowItems(vault, scope))!.items.find(i => i.text === '花に水をやる')!;
  const shown = async () => { const { schedule, steps } = await row(); return { due: schedule!.due, review: schedule!.review_after, done: steps!.done }; };
  const set = async (at: string, review: string | null, done?: number) => {
    const { key } = await row();
    await setItemSchedule(config, { projectId: scope, itemKey: key, due: at, reviewAfter: review, repeat: { unit: 'day', every: 1 }, source: 'cli' });
    if (done !== undefined) await setItemSteps(config, { projectId: scope, itemKey: key, steps: { items: ['ベランダ', '玄関', '庭'], done }, source: 'cli' });
    await pause();
  };
  const done = async () => { const { key, schedule } = await row(); return finish(config, scope, key, schedule!.due!); };
  const undo = async (round: { occurrenceId: string }) => { const r = await undoAnswer(config, { answerId: round.occurrenceId, ...NONE }); await pause(); return r; };
  const move = async (to: string) => { await moveAction(config, { from: scope, itemKey: (await row()).key, to, source: 'cli', occurredAt: new Date().toISOString() }); scope = to; await pause(); };
  return { config, due, shown, set, done, undo, move };
}

test.each([[['hub', UNASSIGNED_SCOPE]], [['hub', 'p2', 'p3']]])('何度か移した行動（%s）でも、見直す日と手順を戻す', async places => {
  const { due, shown, set, done, undo, move } = await watering();
  await set(due, addDays(due, -1), 2);
  const first = await done();
  for (const to of places) await move(to);
  await undo(first);
  expect(await shown()).toEqual({ due, review: addDays(due, -1), done: 2 });
});

test('間に変えた見直す日と手順は、移して戻した後の取り消しでも残し、その前の回は断る', async () => {
  const { due, shown, set, done, undo, move } = await watering(), next = addDays(due, 1);
  await set(due, null, 1);
  const first = await done();
  await set(next, due, 2);
  const second = await done();
  await move('hub'); await move(UNASSIGNED_SCOPE);
  await undo(second);
  expect(await shown()).toEqual({ due: next, review: due, done: 2 });
  await expect(undo(first)).rejects.toMatchObject(refused('changed'));
  expect(await shown()).toEqual({ due: next, review: due, done: 2 });
});

test.each(['取り消してから移す', '移してから取り消す'])('移した行動で回をやり直しても、1回目まで戻せる（%s）', async order => {
  const { due, shown, set, done, undo, move } = await watering();
  await set(due, addDays(due, -1), 2);
  const first = await done(), second = await done();
  if (order.startsWith('取り消して')) { await undo(second); await move('hub'); } else { await move('hub'); await undo(second); }
  await undo(await done());
  await undo(first);
  expect(await shown()).toEqual({ due, review: addDays(due, -1), done: 2 });
});

/** 「請求書を出す」のAIの行を、置き場toの行動として引き取る。 */
async function takeOver(config: HubConfig, vault: Vault, to: string) {
  const row = (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '請求書を出す')!;
  await pause();
  await capture(config, { source: 'cli', kind: 'action', project: to, occurredAt: new Date().toISOString(), text: row.text, meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: row.key } });
  await rebuildDashboard(config); await pause();
}
const resend = async (config: HubConfig) => {
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-05T00:00:00Z', receivedAt: '2026-10-05T00:00:00Z', text: '## 次の一手\n- [確認済み] 請求書を出す' });
  await organize(config, new MockLlm()); await pause();
};

test.each([true, false])('キーが変わった行を「やることに確定」した後も、間の変更（%s）を残して新しい回から戻す', async changed => {
  const { config, vault, key, item } = await hub(), due = todayIn(config), next = addDays(due, 1);
  await daily(config, 'hub', key, due);
  const first = await finish(config, 'hub', key, due);
  if (changed) await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: next, reviewAfter: due, source: 'cli' });
  await setItemSteps(config, { projectId: 'hub', itemKey: key, steps: { items: ['金額', '宛先', '送る'], done: 2 }, source: 'cli' });
  await resend(config);
  const second = await finish(config, 'hub', (await item('請求書を出す')).key, next);
  await takeOver(config, vault, 'hub');
  await undoAnswer(config, { answerId: second.occurrenceId, ...NONE }); await pause();
  expect(await item('請求書を出す')).toMatchObject({ schedule: { due: next, review_after: changed ? due : null }, steps: { done: 2 } });
  const last = undoAnswer(config, { answerId: first.occurrenceId, ...NONE });
  if (changed) await expect(last).rejects.toMatchObject(refused('changed'));
  else expect(await last).toMatchObject({ due });
  expect(await item('請求書を出す')).toMatchObject({ schedule: { due: changed ? next : due }, steps: { done: 2 } });
});

test('別のプロジェクトへ引き取った後に同じ文面の行が出直しても、引き取った行動の期日を戻す', async () => {
  const { config, vault, key, item } = await hub(), due = todayIn(config);
  await addProject(config, { id: 'main', title: '本業' });
  await daily(config, 'hub', key, due);
  const first = await finish(config, 'hub', key, due), second = await finish(config, 'hub', key, first.nextDue);
  await takeOver(config, vault, 'main');
  await resend(config);
  for (const [round, at] of [[second, first.nextDue], [first, due]] as const) {
    expect(await undoAnswer(config, { answerId: round.occurrenceId, ...NONE })).toMatchObject({ projectId: 'main', due: at }); await pause();
    expect((await readNowItems(vault, 'main'))!.items.find(i => i.text === '請求書を出す')!.schedule!.due).toBe(at);
    expect((await item('請求書を出す')).schedule ?? null).toBeNull();
  }
});

test('毎月末の定例は、丸めた回を挟んでも日の指定ごと戻る', async () => {
  // 次の年の1月末・2月末・3月末。
  const { config, item, key } = await hub(), repeat = { unit: 'month', every: 1 } as const, year = Number(todayIn(config).slice(0, 4)) + 1;
  const dues = [`${year}-01-31`, addDays(`${year}-03-01`, -1), `${year}-03-31`];
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due: dues[0]!, reviewAfter: null, repeat, source: 'cli' });
  const start = (await item('請求書を出す')).schedule!, rounds = [];
  for (const due of dues) rounds.push(await finish(config, 'hub', key, due));
  for (const round of rounds.reverse()) { await undoAnswer(config, { answerId: round.occurrenceId, ...NONE }); await pause(); }
  expect((await item('請求書を出す')).schedule).toEqual({ ...start, id: expect.any(String) });
});

test.each(['移す', '文面を直す'])('同じ文面の行動を%sと、AIの行と行動の回を取り違えずに、それぞれ戻す', async how => {
  const { config, vault, key } = await hub(), today = todayIn(config), due = addDays(today, 6);
  await addProject(config, { id: 'p2', title: 'p2' });
  // 本人が日付を付けた行は、同じ文面の行動を足してもまとめられず、別の項目として並ぶ。
  await setItemSchedule(config, { projectId: 'hub', itemKey: key, due, reviewAfter: addDays(due, -1), repeat: { unit: 'day', every: 1 }, firmness: 'soft', source: 'cli' });
  const { inputId } = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-09-30T00:00:00Z', receivedAt: '2026-09-30T00:00:00Z', text: '請求書を出す' });
  await rebuildDashboard(config);
  const row = async (action: boolean, scope = 'hub') => (await readNowItems(vault, scope))!.items.find(i => (i.action !== undefined) === action && i.text.startsWith('請求書を出す'))!;
  const own = (await row(true)).key;
  await setItemSchedule(config, { projectId: 'hub', itemKey: own, due: today, reviewAfter: null, repeat: { unit: 'week', every: 1 }, firmness: 'firm', source: 'cli' });
  const c = await finish(config, 'hub', own, today);
  await resend(config);
  const a = await finish(config, 'hub', (await row(false)).key, due);
  let scope = 'hub';
  if (how === '移す') { await moveAction(config, { from: 'hub', itemKey: own, to: 'p2', source: 'cli', occurredAt: new Date().toISOString() }); scope = 'p2'; }
  else { await correctInput(config, inputId, { text: '請求書を出す（控えも）', source: 'cli', occurredAt: '2026-10-06T00:00:00Z' }); await rebuildDashboard(config); }
  await pause();
  await undoAnswer(config, { answerId: a.occurrenceId, ...NONE }); await pause();
  const restored = (await row(false)).schedule;
  expect(restored).toMatchObject({ due, review_after: addDays(due, -1), repeat: { unit: 'day' }, firmness: 'soft' });
  expect(await undoAnswer(config, { answerId: c.occurrenceId, ...NONE })).toMatchObject({ projectId: scope, due: today });
  expect((await row(true, scope)).schedule).toMatchObject({ due: today, repeat: { unit: 'week' }, firmness: 'firm' });
  expect((await row(false)).schedule).toEqual(restored);
});

test('期日を変えて移した後に文面を直した行動は「変わった」、片付けた行は同じ文面の行動があっても「片付いた」として断る', async () => {
  const { config, vault, key } = await hub(), due = todayIn(config);
  await daily(config, 'hub', key, due);
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-09-30T00:00:00Z', receivedAt: '2026-09-30T00:00:00Z', text: '請求書を出す' });
  await rebuildDashboard(config);
  const a = await finish(config, 'hub', key, due);
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', source: 'cli' });
  await expect(undoAnswer(config, { answerId: a.occurrenceId, ...NONE })).rejects.toMatchObject(refused('closed'));
  const { key: own } = (await readNowItems(vault, 'hub'))!.items.find(i => i.action)!;
  await daily(config, 'hub', own, due);
  const c = await finish(config, 'hub', own, due);
  await setItemSchedule(config, { projectId: 'hub', itemKey: own, due: null, reviewAfter: null, source: 'cli' }); await pause();
  await moveAction(config, { from: 'hub', itemKey: own, to: UNASSIGNED_SCOPE, source: 'cli', occurredAt: new Date().toISOString() });
  await expect(undoAnswer(config, { answerId: c.occurrenceId, ...NONE })).rejects.toMatchObject(refused('changed'));
});
