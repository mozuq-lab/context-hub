import { rm } from 'node:fs/promises';
import { afterEach, expect, test } from 'vitest';
import { declineCandidates } from '../src/candidate-declines.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { MockLlm } from '../src/llm.js';
import { setMemoSplit } from '../src/memo-split-actions.js';
import { hash } from '../src/storage.js';
import { organize } from '../src/organize.js';
import { rebuildUnassignedLocked } from '../src/unassigned-actions.js';
import { readCandidates } from '../src/work/candidates.js';
import type { Reply } from '../src/work/model.js';
import { workflowSetup } from './workflow-fixtures.js';
import { setup, parts, roots } from './topic-fixtures.js';

afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));

const base = { source: 'cli', occurredAt: '2026-02-01T12:00:00Z' };
const task = (quote: string, part: number) => ({ part, quote, role: 'task_candidate' });
function model(segments: unknown[]) {
  return new MockLlm([JSON.stringify({ category: 'unclassified', summary: '準備', project_candidates: [], next_action_suggestions: [],
    extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, segments })]);
}

test('行動・問いに所属と従来の行のキーを引き継ぎ、曖昧な問いも未所属に1件だけ出す', async () => {
  const { config, vault } = await setup();
  await vault.withLock(() => rebuildUnassignedLocked(config, vault));
  const { candidates, changes } = await readCandidates(config, []);
  const legacy = await Promise.all(['wind', 'ship', UNASSIGNED_SCOPE].map(project => readNowItems(vault, project)));
  expect(changes).toEqual([]);
  expect(candidates).toMatchObject([
    { kind: 'task', project_id: 'wind', legacy_keys: [legacy[0]!.proposals![0]!.key] },
    { kind: 'question', project_id: 'ship', legacy_keys: [legacy[1]!.items[0]!.key] },
    { kind: 'question', project_id: null, legacy_keys: [] },
    { kind: 'task', project_id: null, legacy_keys: [legacy[2]!.items[0]!.key] },
  ]);
  for (const c of candidates) expect(c.candidate_id).toMatch(/^CA-[a-f0-9]{64}$/);
  expect(new Set(candidates.map(c => c.candidate_id)).size).toBe(4);
});

test('除外した話題を未所属へ出し直さない', async () => {
  const { config } = await setup(undefined, { exclude: true });
  expect((await readCandidates(config, [])).candidates.map(c => c.quote)).toEqual(parts.slice(1));
});

test('従来の採用・見送り・完了を引き継ぎ、同文の別入力は残す', async () => {
  const { config, vault, saved } = await setup();
  await vault.withLock(() => rebuildUnassignedLocked(config, vault));
  const { candidates } = await readCandidates(config, []);
  await capture(config, { ...base, kind: 'action', project: 'wind', text: '調整を依頼する',
    meta: { action_from_input: saved.inputId, action_from_text: parts[0] } });
  await declineCandidates(config, { action: 'decline', candidates: [{ project_id: 'ship', item_key: candidates[1]!.legacy_keys[0]! }], source: 'cli' });
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: candidates[3]!.legacy_keys[0]!, action: 'resolve', source: 'cli' });
  const other = await capture(config, { ...base, text: parts[1], project: 'ship' });
  await organize(config, model([{ part: 0, quote: parts[1], role: 'question_candidate' }]), { id: other.inputId });
  expect((await readCandidates(config, [])).candidates).toMatchObject([
    { quote: parts[2], source_ref: { input_id: saved.inputId } }, { quote: parts[1], source_ref: { input_id: other.inputId } },
  ]);
});

test('T11 訂正待ちで旧候補を下げ、訂正後は一意な引用の返事を保持して追加文だけを出す', async () => {
  const { config, saved } = await setup();
  const { candidates } = await readCandidates(config, []);
  const replies: Reply[] = [{ revision: 1, state: 'linked', candidate: candidates[0]! }];
  const added = '🔔通知を試す。';
  const revision = await correctInput(config, saved.inputId, { ...base, text: [added, parts[0]].join('\r\n') });
  expect(await readCandidates(config, replies)).toEqual({ candidates: [], changes: [] });
  await organize(config, model([task(added, 0), task(parts[0], 1)]));
  expect(await readCandidates(config, replies)).toMatchObject({ candidates: [
    { quote: added, source_ref: { input_id: saved.inputId, revision: revision.inputId, start: 0, end: [...added].length } },
  ], changes: [] });
  const both = await readCandidates(config, [{ ...replies[0]!, revision: 2, state: 'undone' }]);
  expect(both.candidates.map(c => c.quote)).toEqual([added, parts[0]]);
});

test('訂正後に同じ引用が複数残るとき、勝手にいずれかへ返事を対応させない', async () => {
  const { config, saved } = await setup();
  const { candidates } = await readCandidates(config, []);
  await correctInput(config, saved.inputId, { ...base, text: [parts[0], parts[0]].join('\n') });
  await organize(config, model([task(parts[0], 0), task(parts[0], 1)]));
  const result = await readCandidates(config, [{ revision: 1, state: 'dismissed', candidate: candidates[0]! }]);
  expect(result.candidates).toEqual([]);
  expect(result.changes.map(c => c.quote)).toEqual([parts[0], parts[0]]);
});

test.each(['accepted', 'dismissed'] as const)('T22 %s 後は種類・範囲の変更と新しい読み取りを区別し、既知の別候補を保つ', async state => {
  const { config, vault } = await setup();
  const { candidates } = await readCandidates(config, []);
  const reply: Reply = { revision: 1, candidate: candidates[0]!, state, known_candidate_ids: candidates.slice(0, 3).map(c => c.candidate_id) };
  const item = (await readNowItems(vault, 'ship'))!.items[0]!;
  await setItemResolution(config, { projectId: 'ship', itemKey: item.key, action: 'exclude', reason: 'misread', source: 'cli' });
  const reread = model([task(parts[3], 3), { part: 2, quote: parts[2], role: 'question_candidate', project_candidates: ['ship'] },
    { part: 0, quote: '調整を頼む', role: 'question_candidate' }]);
  expect(await organize(config, reread)).toMatchObject({ reread: 1, failed: 0 });
  const { candidates: kept, changes } = await readCandidates(config, [reply]);
  expect(kept).toMatchObject([{ candidate_id: candidates[2]!.candidate_id, project_id: 'ship' }]);
  expect(changes.map(c => c.quote).sort()).toEqual(['調整を頼む', parts[3]].sort());
  const restored: Reply = { revision: 1, state: 'restored', candidate: changes.find(c => c.quote === '調整を頼む')! };
  expect((await readCandidates(config, [reply, restored])).candidates.map(c => c.quote)).toContain('調整を頼む');
});

test.each(['先頭', '末尾'] as const)('一文の訂正は読み取りの変更として残し、%sに加えた一文は候補にできる', async where => {
  const { config, saved } = await setup();
  const { candidates } = await readCandidates(config, []);
  const updated = '風車の修理を頼む。', added = '照明を発注する。';
  const lines = [updated, ...parts.slice(1)];
  if (where === '先頭') lines.unshift(added);
  else lines.push(added);
  await correctInput(config, saved.inputId, { ...base, text: lines.join('\n') });
  await organize(config, model([task(updated, lines.indexOf(updated)), task(added, lines.indexOf(added))]));
  const after = await readCandidates(config, [{ revision: 1, state: 'accepted', candidate: candidates[0]! }]);
  expect(after).toMatchObject({ candidates: [{ quote: added }], changes: [{ quote: updated }] });
});

test('採用済みと同じ根拠が別の種類になっても、復帰で二重に採用できない', async () => {
  const { config, saved } = await setup();
  const { candidates } = await readCandidates(config, []);
  const reply: Reply = { revision: 1, state: 'accepted', candidate: candidates[1]! };
  await correctInput(config, saved.inputId, { ...base, text: parts[1] });
  await organize(config, model([task(parts[1], 0)]));
  const { changes } = await readCandidates(config, [reply]);
  expect(changes).toMatchObject([{ kind: 'task', quote: parts[1] }]);
  const restored: Reply = { state: 'restored', revision: 1, candidate: changes[0]! };
  expect(await readCandidates(config, [reply, restored])).toEqual({ candidates: [], changes });
});

test('本人がメモを分けたときは、引用が残る分割先へ返事を引き継ぐ', async () => {
  const { config, saved } = await setup();
  const { candidates } = await readCandidates(config, []), inputId = saved.inputId;
  const part = await setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(parts.join('\n\n')),
    parts: [{ start: 0, end: parts[0].length }], source: 'cli', sourceEventId: 'split-wind' });
  await organize(config, model([task(parts[0], 0)]), { id: part.partIds![0] });
  expect((await readCandidates(config, [])).candidates).toMatchObject([{ quote: parts[0] }]);
  const accepted: Reply = { candidate: candidates[0]!, revision: 1, state: 'accepted' };
  expect(await readCandidates(config, [accepted])).toEqual({ candidates: [], changes: [] });
});

test('従来の見送りがある引用を訂正後に広げても、提案へ戻さない', async () => {
  const { config, saved } = await setup();
  const { candidates } = await readCandidates(config, []);
  await declineCandidates(config, { action: 'decline', candidates: [{ project_id: 'ship', item_key: candidates[1]!.legacy_keys[0]! }], source: 'cli' });
  const longer = '来年の' + parts[1];
  await correctInput(config, saved.inputId, { ...base, text: longer });
  await organize(config, model([{ part: 0, quote: longer, role: 'question_candidate' }]));
  expect(await readCandidates(config, [])).toMatchObject({ candidates: [], changes: [{ quote: longer }] });
});

test('前後の文が入れ替わり、先頭と末尾だけが似た別の文が増えた場合も訂正文を再提示しない', async () => {
  const { config } = await workflowSetup(roots);
  const previous = '展示会の案内を書く。', updated = '展示会の案内を印刷する。', added = '展覧会の地図を描く。';
  const saved = await capture(config, { ...base, text: [parts[0], previous, parts[3]].join('\n') });
  await organize(config, model([task(previous, 1)]));
  const { candidates } = await readCandidates(config, []);
  await correctInput(config, saved.inputId, { ...base, text: [added, parts[3], updated, parts[0]].join('\n') });
  await organize(config, model([task(added, 0), task(updated, 2)]));
  const result = await readCandidates(config, [{ candidate: candidates[0]!, revision: 1, state: 'dismissed' }]);
  expect(result).toMatchObject({ candidates: [{ quote: added }], changes: [{ quote: updated }] });
});
