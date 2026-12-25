import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { setProjectStatus } from '../src/project-status.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { hash } from '../src/storage.js';
import { doctor } from '../src/doctor.js';
import { context } from '../src/retrieve.js';
import { readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { delegationMoved, delegationStale, setItemDelegation } from '../src/item-delegations.js';
import { answerItemQuestion, askItemQuestion, readItemQuestions } from '../src/item-questions.js';
import { itemQuestionSchema, parseQuestionAnswer, questionChoicesSchema } from '../src/item-question-fields.js';
import { listDelegated } from '../src/delegated-items.js';
import { buildWeeklyReview } from '../src/weekly-review.js';
import { itemDetail, itemSummary } from '../src/item-detail.js';
import { todayOverview } from '../src/today.js';
import { unassignedItemKey } from '../src/unassigned-actions.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 競合の調査をまとめる\n- [確認済み] READMEの下書きを書く\n- [確認済み] 説明を書く';
const asked = new Date('2026-11-05T03:00:00Z'), answered = new Date('2026-11-06T03:00:00Z');

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const key = items.find(i => i.text === '競合の調査をまとめる')!.key, other = items.find(i => i.text === '説明を書く')!.key;
  await setItemDelegation(config, { projectId: 'hub', itemKey: key, delegation: { since: '2026-11-01', to: 'codex' }, source: 'cli' });
  const item = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.key === key)!;
  return { config, vault, key, other, item };
}

test('任された項目に質問を残すとHOMEと一覧に出て、答えるとAIの一覧に返る。NOWと資料には載せない', async () => {
  const { config, vault, key, item } = await fixture(), target = { projectId: 'hub', itemKey: key };
  const q = await askItemQuestion(config, { ...target, question: '価格は税込みで比べますか', choices: ['税込み', '税抜き'], by: 'codex', source: 'cli', now: asked });
  expect(q).toMatchObject({ projectId: 'hub', itemKey: key, deduped: false });
  expect((await item()).question).toEqual({ id: q.questionId, ask_id: q.questionId, state: 'open', text: '価格は税込みで比べますか', choices: ['税込み', '税抜き'], by: 'codex', asked_on: '2026-11-05' });
  await rebuildDashboard(config, { now: new Date('2026-11-25T00:00:00Z') });
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('### AIからの質問（1件）');
  expect(home).toContain('次の一手: 競合の調査をまとめる（codex・2026-11-05に質問）\n  - 質問: 価格は税込みで比べますか（候補: 税込み / 税抜き）');
  expect(home).toContain('（相手: codex・2026-11-01から・あなたの答え待ち）');
  expect(home.indexOf('### AIからの質問')).toBeLessThan(home.indexOf('### AIに任せた'));
  expect(await todayOverview(config, { now: asked, personal: false })).toContain('### AIからの質問（1件）');
  // 答えを待っている間は、動きのない項目に数えない。
  const later = new Date('2026-12-15T00:00:00Z');
  expect((await listDelegated(config, { now: later })).items[0]).toMatchObject({ last_moved: '2026-11-05', stale: false, question: { ask_id: q.questionId, state: 'open', answer: null } });
  expect((await buildWeeklyReview(config, vault, later)).delegated_stale).toBeUndefined();

  const a = await answerItemQuestion(config, { ...target, questionId: q.questionId, answer: '税込みで。\r\n送料は別の列に  \n', source: 'cli', now: answered });
  expect(a).toMatchObject({ questionId: q.questionId, state: 'answered', deduped: false });
  expect((await item()).question).toMatchObject({ ask_id: q.questionId, state: 'answered', answer: '税込みで。\n送料は別の列に', asked_on: '2026-11-05', answered_on: '2026-11-06' });
  expect((await item()).delegation?.to).toBe('codex');
  expect((await listDelegated(config, { now: later })).items[0]).toMatchObject({ last_moved: '2026-11-06', stale: true, question: { state: 'answered', answer: '税込みで。\n送料は別の列に', choices: ['税込み', '税抜き'], by: 'codex', answered_on: '2026-11-06' } });
  await rebuildDashboard(config, { now: later });
  expect(await vault.read('HOME.md')).not.toContain('### AIからの質問');
  // 答えは書き直せる。同じ質問のまま。
  await answerItemQuestion(config, { ...target, questionId: q.questionId, answer: '税抜き', source: 'cli', now: answered });
  expect((await itemDetail(config, 'hub', key)).history.filter(h => h.kind === 'question').map(h => h.label))
    .toEqual(['AIからの質問: 価格は税込みで比べますか（codex）', '質問に答えた: 税込みで。 送料は別の列に', '質問への答えを直した: 税抜き']);
  expect(itemSummary(await item(), false).question).toMatchObject({ state: 'answered', answer: '税抜き' });
  // NOWと、別のAIへ渡す資料には、質問も答えも載せない。
  for (const text of [(await vault.read('10_projects/hub/NOW.md'))!, await context(config, 'hub')]) { expect(text).not.toContain('税込み'); expect(text).not.toContain('税抜き'); }
  // 答えが付いたら次の質問ができる。
  const next = await askItemQuestion(config, { ...target, question: '次の質問', source: 'cli' });
  expect(next.questionId).not.toBe(q.questionId);
  await expect(answerItemQuestion(config, { ...target, questionId: q.questionId, answer: 'はい', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'question-refused', cause: 'changed' } });
});

test('任せていない項目・答えていない質問がある項目には残せず、同じ質問の送り直しは増やさない', async () => {
  const { config, vault, key, other } = await fixture(), target = { projectId: 'hub', itemKey: key, source: 'cli' };
  await expect(askItemQuestion(config, { ...target, itemKey: other, question: '聞いてよいですか' })).rejects.toMatchObject({ reason: { cause: 'not-delegated' } });
  await expect(answerItemQuestion(config, { ...target, questionId: 'QST-01JZ0000000000000000000000', answer: 'はい' })).rejects.toMatchObject({ reason: { cause: 'missing' } });
  const q = await askItemQuestion(config, { ...target, question: '一つ目' });
  expect(await askItemQuestion(config, { ...target, question: '一つ目' })).toEqual({ ...q, deduped: true });
  await expect(askItemQuestion(config, { ...target, question: '二つ目' })).rejects.toMatchObject({ reason: { cause: 'open' } });
  // 取り下げると次を聞ける。答えた質問は取り下げられないが、取り下げた質問には答えられる。
  expect(await answerItemQuestion(config, { ...target, questionId: q.questionId, answer: null })).toMatchObject({ state: 'dismissed', deduped: false });
  expect(await answerItemQuestion(config, { ...target, questionId: q.questionId, answer: null })).toMatchObject({ deduped: true });
  expect(await answerItemQuestion(config, { ...target, questionId: q.questionId, answer: 'やはり答える' })).toMatchObject({ state: 'answered' });
  await expect(answerItemQuestion(config, { ...target, questionId: q.questionId, answer: null })).rejects.toMatchObject({ reason: { cause: 'answered' } });
  expect((await readItemQuestions(vault)).records).toHaveLength(3);
  // 印を外した項目の質問はHOMEに出さないが、答えは受け付ける。
  const second = await askItemQuestion(config, { ...target, question: '二つ目' });
  await setItemDelegation(config, { projectId: 'hub', itemKey: key, delegation: null, source: 'cli' });
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('AIからの質問');
  expect(await answerItemQuestion(config, { ...target, questionId: second.questionId, answer: 'はい' })).toMatchObject({ state: 'answered' });
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'resolve', source: 'cli' });
  await expect(answerItemQuestion(config, { ...target, questionId: second.questionId, answer: 'いいえ' })).rejects.toMatchObject({ reason: { code: 'item-closed' } });
});

test('プロジェクト未定の行動でも聞け、AIの行を行動にしても質問を引き継いで答えられる', async () => {
  const { config, vault, key, item } = await fixture();
  const saved = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', text: '旅行の候補を調べる' });
  await rebuildDashboard(config);
  const loose = { projectId: UNASSIGNED_SCOPE, itemKey: unassignedItemKey(saved.inputId, '旅行の候補を調べる'), source: 'cli' };
  await setItemDelegation(config, { ...loose, delegation: { since: '2026-11-01' } });
  const q = await askItemQuestion(config, { ...loose, question: '何泊ですか' });
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain('質問: 何泊ですか');
  await answerItemQuestion(config, { ...loose, questionId: q.questionId, answer: '2泊' });
  expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items[0]!.question).toMatchObject({ state: 'answered', answer: '2泊' });

  const mine = await askItemQuestion(config, { projectId: 'hub', itemKey: key, question: '何社ですか', source: 'cli' }), row = await item();
  const taken = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: row.text, meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: row.key } });
  const action = (await readNowItems(vault, 'hub'))!.items.find(i => i.input_id === taken.inputId)!;
  expect(action.question).toMatchObject({ ask_id: mine.questionId, state: 'open' });
  await answerItemQuestion(config, { projectId: 'hub', itemKey: action.key, questionId: mine.questionId, answer: '3社', source: 'cli' });
  expect((await itemDetail(config, 'hub', action.key)).history.filter(h => h.kind === 'question').map(h => h.label)).toEqual(['AIからの質問: 何社ですか', '質問に答えた: 3社']);
});

test('引き取った質問は、同じ文面の行が出直しても元の行に戻らない', async () => {
  const { config, vault, key, item } = await fixture();
  await askItemQuestion(config, { projectId: 'hub', itemKey: key, question: '何社ですか', source: 'cli' });
  const row = await item();
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T00:00:00Z', text: row.text, meta: { action_from_input: row.input_id, action_from_text: row.text, action_from_key: row.key } });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', receivedAt: '2026-11-03T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const same = (await readNowItems(vault, 'hub'))!.items.filter(i => i.text === row.text);
  expect(same.filter(i => i.question).map(i => !!i.action)).toEqual([true]);
});

test('作業要約が届いて項目のキーが変わった後に、前のキーで送った答えも受け付ける', async () => {
  const { config, vault, key } = await fixture();
  const q = await askItemQuestion(config, { projectId: 'hub', itemKey: key, question: '何社ですか', source: 'cli' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', receivedAt: '2026-11-03T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const now = async () => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '競合の調査をまとめる')!;
  expect((await now()).key).not.toBe(key);
  const answer = { projectId: 'hub', itemKey: key, questionId: q.questionId, answer: '3社', source: 'flutter', sourceEventId: 'REQ-1' };
  expect(await answerItemQuestion(config, answer)).toEqual({ projectId: 'hub', itemKey: key, questionId: q.questionId, state: 'answered', deduped: false });
  expect(await answerItemQuestion(config, answer)).toMatchObject({ itemKey: key, deduped: true });
  expect((await now()).question).toMatchObject({ ask_id: q.questionId, state: 'answered', answer: '3社' });
  expect((await readItemQuestions(vault)).records).toHaveLength(2);
  // 別の質問のIDでは、前のキーの項目は見つからない。
  await expect(answerItemQuestion(config, { ...answer, questionId: 'QST-01JZ0000000000000000000000', sourceEventId: 'REQ-2' })).rejects.toMatchObject({ reason: { code: 'item-missing' } });
});

test('休止中のプロジェクトの質問も、HOMEの「AIからの質問」に出す', async () => {
  const { config, vault, key } = await fixture();
  await askItemQuestion(config, { projectId: 'hub', itemKey: key, question: '何社ですか', source: 'cli' });
  await setProjectStatus(config, { projectId: 'hub', status: 'paused', expectedHash: hash((await vault.read('10_projects/hub/project.md'))!), source: 'cli' });
  await rebuildDashboard(config);
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('### AIからの質問（1件）');
  expect(home).toMatch(/集約ツール\]\([^)]+\)（休止中） 次の一手: 競合の調査をまとめる/);
  expect(home).not.toContain('### AIに任せた');
});

test('受付ファイルの質問と答えを反映し、同じ受付IDは重複させず、断った理由を残す', async () => {
  const { config, vault, key, other, item } = await fixture();
  expect(intakeFeatures(config).operations).toEqual(expect.arrayContaining(['item-question', 'item-answer']));
  expect(intakeFeatures(config).item_questions).toEqual({ text_max_chars: 200, choices_max: 4, choice_max_chars: 60, answer_max_chars: 500, answer_max_lines: 20 });
  const ask = { operation: 'item-question', source: 'mac-agent', project_id: 'hub', item_key: key, question: '何社ですか', tool: 'codex' };
  for (const bad of [{ question: '改行\nあり' }, { question: 'あ'.repeat(201) }, { choices: [] }, { choices: ['a', 'a'] }, { choices: ['1', '2', '3', '4', '5'] }, { confirmed: true }]) { await packet(config, { ...ask, ...bad }, ''); expect((await ingest(config)).rejected).toBe(1); }
  const p = await packet(config, ask, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!, { ask_id } = (await item()).question!;
  expect(receipt).toMatchObject({ operation: 'item-question', result: { projectId: 'hub', itemKey: key, questionId: ask_id, deduped: false } });
  expect((await readItemQuestions(vault)).records).toMatchObject([{ source: 'mac-agent', source_event_id: p.requestId, question: { by: 'codex' } }]);
  await expect(askItemQuestion(config, { projectId: 'hub', itemKey: key, question: '別', source: 'mac-agent', sourceEventId: p.requestId })).rejects.toThrow('別の質問');
  const refused = await packet(config, { ...ask, item_key: other }, '');
  expect((await ingest(config)).rejected).toBe(1);
  expect(JSON.parse((await vault.read(`90_system/intake-errors/${hash(refused.path)}.json`))!).reason).toEqual({ code: 'question-refused', cause: 'not-delegated' });

  const answer = { operation: 'item-answer', source: 'flutter', project_id: 'hub', item_key: key, question_id: ask_id, action: 'answer', confirmed: true };
  for (const [fields, body] of [[answer, ' \n '], [answer, 'あ'.repeat(501)], [answer, '1\n'.repeat(21)], [answer, 'ベル\u0007'], [{ ...answer, action: 'dismiss' }, '本文'], [{ ...answer, confirmed: false }, '3社']] as const) { await packet(config, fields, body); expect((await ingest(config)).rejected).toBe(1); }
  await packet(config, answer, '3社\n大手だけ');
  await packet(config, answer, '3社\n大手だけ');
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 0 });
  expect((await item()).question).toMatchObject({ state: 'answered', answer: '3社\n大手だけ' });
  expect((await readItemQuestions(vault)).records).toHaveLength(2);

  await vault.write('90_system/item-questions/QST-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('AIからの質問の記録が不正です: 90_system/item-questions/QST-01JZ0000000000000000000000.json');
});

test('質問の状態・動いた日・答えの整え方の規則', () => {
  const open = { ask_id: 'QST-01JZ0000000000000000000000', state: 'open' as const, text: '何社ですか', asked_on: '2026-11-05' };
  expect(itemQuestionSchema.safeParse(open).success).toBe(true);
  for (const bad of [{ ...open, answer: 'はい' }, { ...open, state: 'answered', answered_on: '2026-11-06' }, { ...open, state: 'answered', answer: 'はい' }, { ...open, state: 'dismissed' }, { ...open, state: 'dismissed', answer: 'はい', answered_on: '2026-11-06' }]) expect(itemQuestionSchema.safeParse(bad).success).toBe(false);
  expect(questionChoicesSchema.safeParse(['Ａ', 'A']).success).toBe(false);
  expect(parseQuestionAnswer('\n はい \n\n')).toBe(' はい');
  expect(() => parseQuestionAnswer('  ')).toThrow('空です');
  const d = { since: '2026-11-01' };
  expect(delegationMoved(d)).toBe('2026-11-01');
  expect(delegationMoved(d, { worked: '2026-11-07', question: { state: 'answered', asked_on: '2026-11-05', answered_on: '2026-11-06' } })).toBe('2026-11-07');
  expect(delegationStale(d, { question: { state: 'open', asked_on: '2026-11-05' } }, '2027-01-01')).toBe(false);
  expect(delegationStale(d, { question: { state: 'dismissed', asked_on: '2026-11-05', answered_on: '2026-11-06' } }, '2026-11-20')).toBe(true);
});
