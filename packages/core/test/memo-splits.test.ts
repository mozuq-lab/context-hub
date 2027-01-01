import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { readIdeas } from '../src/idea-links.js';
import { readNowItems, setItemResolution, type NowItem } from '../src/item-resolutions.js';
import { setItemSchedule } from '../src/item-schedules.js';
import { MockLlm } from '../src/llm.js';
import { memoBlocks } from '../src/memo-blocks.js';
import { assertSplitRanges, mixedMemosPath, readMixedMemos, setMemoSplit, splitMarkNotices, type MemoSplitPart } from '../src/memo-split-actions.js';
import { hiddenBySplit, memoSplitPath, readMemoSplitState, readMemoSplits } from '../src/memo-splits.js';
import { organize } from '../src/organize.js';
import { rebuildDigest } from '../src/digest.js';
import { computeRecordLinks } from '../src/record-links.js';
import { projectExcerpts } from '../src/references.js';
import { setRecordExcerpt } from '../src/record-excerpts.js';
import { setReferenceMark } from '../src/reference-marks.js';
import { find, pending, recent } from '../src/retrieve.js';
import { hash } from '../src/storage.js';
import { readReviewCandidates } from '../src/candidate-review.js';
import type { LlmClient, OrganizeResult } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

const TOOL = '- 集約ツールの配布方法を相談する', SITE = '- 店のサイトの写真を差し替える', CHAT = 'きょうは寒かった';
const TEXT = `打ち合わせのあと\n${TOOL}\n${SITE}\n\n${CHAT}`;
const at = (text: string, part: string) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });
const result = (extra: Partial<OrganizeResult> = {}): OrganizeResult => ({ category: 'unclassified', summary: '要約', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, ...extra } as OrganizeResult);
const open = (...texts: string[]) => ({ current: [], next: [], open: texts.map(text => ({ text, status: 'unverified' as const })) });
/** プロンプトを残しながら決まった応答を返すモデル。 */
function recorder(...fixtures: OrganizeResult[]): LlmClient & { prompts: string[] } { const mock = new MockLlm(fixtures), prompts: string[] = []; return { prompts, complete: (p, o) => { prompts.push(p); return mock.complete(p, o); } }; }

/** 2つのプロジェクトの話が混ざったメモを1件整理した状態。 */
async function fixture(text = TEXT, extra: Record<string, unknown> = {}) {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'shop', title: '店のサイト' });
  const { inputId } = await capture(config, { source: 'quickadd', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text, ...extra });
  await organize(config, new MockLlm([result({ summary: '配布と写真の話', project_candidates: [{ id: 'hub', confidence: 0.9 }, { id: 'shop', confidence: 0.8 }], extracted: open('配布方法を相談する', '写真を差し替える') })]));
  const items = async (id: string): Promise<NowItem[]> => (await readNowItems(vault, id))?.items ?? [];
  const split = (sourceEventId = 'split-1', parts: MemoSplitPart[] = [{ ...at(text, TOOL), project: 'hub' }, { ...at(text, SITE), project: 'shop' }]) => setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(text), parts, source: 'cli', sourceEventId });
  const organizeParts = () => organize(config, new MockLlm([result({ summary: '配布', project_candidates: [{ id: 'hub', confidence: 0.9 }], extracted: open('配布方法を相談する') }), result({ summary: '写真', project_candidates: [{ id: 'shop', confidence: 0.9 }], extracted: open('写真を差し替える') })]));
  const undo = async (sourceEventId = 'undo-1') => setMemoSplit(config, { action: 'undo', inputId, splitId: (await readMemoSplitState(vault)).splits.get(inputId)!.id, source: 'cli', sourceEventId });
  return { config, vault, inputId, items, split, organizeParts, undo };
}
const texts = (items: NowItem[]) => items.filter(i => i.resolution === null).map(i => i.text).sort();

test('まとまりは段落と、いちばん外側の箇条書きごとに分かれ、字下げと囲みの中では切らない', () => {
  const pieces = (text: string) => memoBlocks(text).map(b => [text.slice(b.start, b.end), b.joined] as const);
  expect(pieces(TEXT)).toEqual([['打ち合わせのあと', false], [TOOL, true], [SITE, true], [CHAT, false]]);
  expect(pieces('- 親\n  - 子\n  続き\n- 次\n\n\n1. 一つめ\n2. 二つめ  \n')).toEqual([['- 親\n  - 子\n  続き', false], ['- 次', true], ['1. 一つめ', false], ['2. 二つめ', true]]);
  expect(pieces('# 見出し\n本文\n## 次の見出し\n```\n- 中\n\n- まだ中\n```\n後')).toEqual([['# 見出し\n本文', false], ['## 次の見出し\n```\n- 中\n\n- まだ中\n```\n後', true]]);
  expect(pieces('・全角の点\r\n・もう1つ\r\n')).toEqual([['・全角の点', false], ['・もう1つ', true]]);
  expect(pieces(' \n\n')).toEqual([]);
  expect(pieces('-5度だった\n1.5倍')).toEqual([['-5度だった\n1.5倍', false]]);
});

test('分けた話は元の本文をそのまま写した新しいメモになり、日時・出典を引き継ぎ、元のメモの項目は数えない', async () => {
  const { config, vault, inputId, items, split, organizeParts, undo } = await fixture(TEXT, { happenedOn: '2026-10-30' });
  const before = (await vault.read((await readInputs(config))[0]!.path))!;
  expect(texts(await items('hub'))).toEqual(['写真を差し替える', '配布方法を相談する'].sort());
  const done = await split();
  expect(done).toMatchObject({ action: 'split', inputId, deduped: false });
  const parts = (await readInputs(config)).filter(i => i.split_from);
  expect(parts.map(p => p.id).sort()).toEqual([...done.partIds!].sort());
  const original = (await readInputs(config)).find(i => i.id === inputId)!;
  for (const p of parts) expect(p).toMatchObject({ kind: 'memo', source: 'quickadd', origin: 'user-note', occurred_at: original.occurred_at, happened_on: '2026-10-30', recorded_at: original.recorded_at, split_from: { input_id: inputId, text_input_id: inputId } });
  expect(done.partIds!.map(id => parts.find(p => p.id === id)).map(p => [p!.text, p!.project])).toEqual([[TOOL, 'hub'], [SITE, 'shop']]);
  // 元のメモは原文のまま。項目はすぐに外れ、整理すると分けたメモから出る。
  expect(await vault.read(original.path)).toBe(before);
  expect(await items('hub')).toEqual([]);
  expect((await readEffectiveInputs(config)).map(u => u.chain.root.id).sort()).toEqual([...done.partIds!].sort());
  const run = await organizeParts();
  expect(run.inputIds.sort()).toEqual([...done.partIds!].sort());
  expect(texts(await items('hub'))).toEqual(['配布方法を相談する']);
  expect(texts(await items('shop'))).toEqual(['写真を差し替える']);
  // 再送では増えない。別の内容の再送は断る。
  expect(await split()).toEqual({ ...done, deduped: true });
  await expect(split('split-1', [{ ...at(TEXT, TOOL), project: 'shop' }])).rejects.toThrow('同じ受付ID');
  await expect(split('split-2')).rejects.toMatchObject({ reason: { cause: 'already' } });
  // やめると元のメモの項目が戻り、分けたメモは数えない。ファイルは残る。
  await undo();
  expect(texts(await items('hub'))).toEqual(['写真を差し替える', '配布方法を相談する'].sort());
  expect((await readEffectiveInputs(config)).map(u => u.chain.root.id)).toEqual([inputId]);
  expect((await readInputs(config)).length).toBe(3);
  expect((await organize(config, new MockLlm())).inputIds).toEqual([]);
  expect((await doctor(config)).issues).toEqual([]);
  // もう一度分けられる。前に分けたメモは数えないまま。
  const again = await split('split-3');
  expect((await readEffectiveInputs(config)).map(u => u.chain.root.id).sort()).toEqual([...again.partIds!].sort());
});

test('印と完了は、同じ文の項目が分けた先にできたときだけ引き継ぎ、やめると元のメモの項目へ戻る', async () => {
  const { config, vault, inputId, items, split, organizeParts, undo } = await fixture();
  const key = async (scope: string, text: string) => (await items(scope)).find(i => i.text === text)!.key;
  await setItemSchedule(config, { projectId: 'hub', itemKey: await key('hub', '配布方法を相談する'), due: '2030-01-10', reviewAfter: null, source: 'cli' });
  await setItemResolution(config, { projectId: 'shop', itemKey: await key('shop', '写真を差し替える'), action: 'resolve', source: 'cli' });
  // 分ける範囲に文がない項目の印は、確認のときに挙げる。
  expect(await splitMarkNotices(config, vault, inputId, [SITE])).toEqual([{ project_id: 'hub', section: 'open', text: '配布方法を相談する', marks: ['期日・見直す日'] }]);
  expect(await splitMarkNotices(config, vault, inputId, [TOOL, SITE])).toEqual([]);
  await split(); await organizeParts();
  expect((await items('hub')).map(i => [i.text, i.schedule?.due])).toEqual([['配布方法を相談する', '2030-01-10']]);
  expect(texts(await items('shop'))).toEqual([]);
  expect((await items('shop')).find(i => i.text === '写真を差し替える')?.resolution).not.toBeNull();
  // 分けている間に付け直した印と完了も、やめたら元のメモの項目に効く。
  await setItemSchedule(config, { projectId: 'hub', itemKey: await key('hub', '配布方法を相談する'), due: '2030-02-20', reviewAfter: null, source: 'cli' });
  await undo();
  expect((await items('hub')).find(i => i.text === '配布方法を相談する')?.schedule?.due).toBe('2030-02-20');
  expect((await items('shop')).find(i => i.text === '写真を差し替える')?.resolution).not.toBeNull();
});

test('「やることに確定」した行は、分けたメモの同じ行として出し直さない', async () => {
  const { config, inputId, items, split, organizeParts, undo } = await fixture();
  const row = (await items('hub')).find(i => i.text === '配布方法を相談する')!;
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T11:00:00+09:00', text: '配布方法を相談する', meta: { action_from_input: inputId, action_from_text: row.text, action_from_key: row.key } });
  const own = (list: NowItem[]) => list.map(i => [i.text, i.action !== undefined]);
  await split(); await organizeParts();
  expect(own(await items('hub'))).toEqual([['配布方法を相談する', true]]);
  await undo();
  expect((await items('hub')).filter(i => i.text === '配布方法を相談する').map(i => i.action !== undefined)).toEqual([true]);
});

test('前後の話は前提としてだけ渡し、元のメモを根拠に挙げた項目は作らない', async () => {
  const { config, vault, inputId, split } = await fixture();
  const done = await split(), llm = recorder(
    result({ summary: '配布', project_candidates: [{ id: 'hub', confidence: 0.9 }], extracted: { current: [], next: [], open: [{ text: '配布方法を相談する', status: 'unverified' }, { text: '写真を差し替える', status: 'unverified', input_id: inputId }] } }),
    result({ summary: '写真' }));
  await organize(config, llm);
  const prompt = llm.prompts.find(p => p.includes(`"source_text":${JSON.stringify(TOOL)}`))!;
  expect(prompt).toContain('話ごとに分けたとき');
  expect(prompt).toContain(CHAT);
  expect(prompt.split(TOOL).length - 1).toBe(1);
  expect(((await readNowItems(vault, 'hub'))?.items ?? []).filter(i => i.input_id === done.partIds![0]).map(i => i.text)).toEqual(['配布方法を相談する']);
});

test('検索・最近・未整理・ふりかえりで、元のメモと分けたメモを二重に数えない', async () => {
  const { config, vault, inputId, split, organizeParts, undo } = await fixture();
  const done = await split();
  expect(await recent(config)).not.toContain(inputId);
  expect((await pending(config)).match(/IN-/g)!.length).toBeGreaterThan(0);
  expect(await pending(config)).not.toContain(`[${inputId}]`);
  await organizeParts();
  const hit = await find(config, '写真');
  expect(hit).toContain(done.partIds![1]); expect(hit).not.toContain(`- [${inputId}]`);
  // 分けなかった部分だけに当たる言葉では、元のメモが見つかる。
  expect(await find(config, '寒かった')).toContain(`- [${inputId}]`);
  expect(await find(config, '', { project: 'hub', kinds: ['memo'] })).not.toContain(`- [${inputId}]`);
  await rebuildDigest(config, { days: 365, now: new Date() });
  expect(await vault.read('REVIEW.md')).toContain('この期間に届いた入力: 2件');
  await undo();
  const after = await find(config, '写真');
  expect(after).toContain(`- [${inputId}]`); expect(after).not.toContain(done.partIds![1]);
});

test('断る: 本文が変わった・資料・分けてできたメモ・メモでないもの・範囲の誤り', async () => {
  const { config, vault, inputId, split } = await fixture();
  const refuse = (cause: string) => ({ reason: { code: 'memo-split-refused', cause } });
  await expect(setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash('別の本文'), parts: [at(TEXT, TOOL)], source: 'cli', sourceEventId: 'a' })).rejects.toMatchObject(refuse('changed'));
  await expect(setMemoSplit(config, { action: 'undo', inputId, splitId: `MSP-${'0'.repeat(26)}`, source: 'cli', sourceEventId: 'b' })).rejects.toMatchObject(refuse('not-split'));
  await expect(split('c', [{ start: 0, end: TEXT.length, project: 'hub' }])).rejects.toMatchObject(refuse('range'));
  for (const parts of [[{ start: 0, end: 5 }, { start: 3, end: 9 }], [{ start: 0, end: 999 }]]) expect(() => assertSplitRanges(TEXT, parts)).toThrow('範囲');
  expect(() => assertSplitRanges('😀の話\n次', [{ start: 1, end: 4 }])).toThrow('範囲');
  await expect(split('d', [{ ...at(TEXT, TOOL), project: 'none' }])).rejects.toThrow('指定プロジェクトがありません');
  // 断った依頼は何も書かない。
  expect((await readInputs(config)).length).toBe(1); expect((await readMemoSplits(vault)).records).toEqual([]);
  await setReferenceMark(config, { inputId, action: 'add', source: 'cli', decidedAt: '2026-11-03T00:00:00Z' });
  await expect(split('e')).rejects.toMatchObject(refuse('reference'));
  await setReferenceMark(config, { inputId, action: 'remove', source: 'cli', decidedAt: '2026-11-04T00:00:00Z' });
  await expect(split('f')).rejects.toMatchObject(refuse('reference'));
});

test('分けてできたメモ・メモでないもの・分割中の訂正は断る', async () => {
  const { config, inputId, split } = await fixture();
  const refuse = (cause: string) => ({ reason: { code: 'memo-split-refused', cause } });
  const done = await split('f'), part = (await readInputs(config)).find(i => i.id === done.partIds![0])!;
  await expect(setMemoSplit(config, { action: 'split', inputId: part.id, textInputId: part.id, textHash: hash(part.text), parts: [{ start: 0, end: 5 }], source: 'cli', sourceEventId: 'g' })).rejects.toMatchObject(refuse('part'));
  await expect(correctInput(config, inputId, { source: 'cli', text: '直した', occurredAt: '2026-11-05T00:00:00Z' })).rejects.toMatchObject({ reason: { cause: 'memo-split' } });
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-02T11:00:00+09:00', text: '電話する' });
  await expect(setMemoSplit(config, { action: 'keep', inputId: action.inputId, source: 'cli', sourceEventId: 'h' })).rejects.toMatchObject(refuse('kind'));
});

test('訂正したメモは最新の本文で分け、分けたメモは直せる', async () => {
  const { config, vault, inputId, items } = await fixture();
  const text = `${TOOL}\n${SITE}\n- 会計のこと`, corrected = await correctInput(config, inputId, { source: 'cli', text, occurredAt: '2026-11-03T00:00:00Z' });
  const done = await setMemoSplit(config, { action: 'split', inputId: corrected.inputId, textInputId: corrected.inputId, textHash: hash(text), parts: [at(text, '- 会計のこと'), { ...at(text, TOOL), project: 'hub' }], source: 'cli', sourceEventId: 's' });
  const [first, second] = done.partIds!, byId = new Map((await readInputs(config)).map(i => [i.id, i]));
  // 本文に出てくる順。行き先を選ばなかった話は未定。
  expect([byId.get(first!)!.text, byId.get(second!)!.text, byId.get(second!)!.project]).toEqual([TOOL, '- 会計のこと', undefined]);
  expect(byId.get(first!)!.split_from).toMatchObject({ input_id: inputId, text_input_id: corrected.inputId });
  await organize(config, new MockLlm([result({ extracted: open('配布方法を相談する') }), result()]));
  await correctInput(config, first!, { source: 'cli', text: '- 配布方法を決めた', occurredAt: '2026-11-04T00:00:00Z' });
  await organize(config, new MockLlm([result({ summary: '決めた', extracted: open('名前を決める') })]));
  expect(texts(await items('hub'))).toEqual(['名前を決める']);
  expect((await readMemoSplitState(vault)).parts.has(first!)).toBe(true);
});

test('続き・抜き書き・[[ ]]リンクは、分けた後も元のメモへつながる', async () => {
  const { config, vault, inputId, split } = await fixture(`${TOOL} [[店のサイト]]\n${SITE}`, {});
  const next = await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-03T10:00:00+09:00', text: `続きの話 [[${inputId}]]`, continues: inputId });
  await setRecordExcerpt(config, { action: 'add', inputId, quote: '写真を差し替える', source: 'cli', sourceEventId: 'x' });
  await split('s', [{ start: 0, end: `${TOOL} [[店のサイト]]`.length }]);
  const links = await computeRecordLinks(config, vault), projects = [{ id: 'hub', title: '集約ツール', aliases: [], keywords: [], status: 'active' }, { id: 'shop', title: '店のサイト', aliases: [], keywords: [], status: 'active' }];
  expect(links.links.find(l => l.from === next.inputId)).toMatchObject({ kind: 'input', id: inputId });
  // 分けたメモの本文にあるリンクは、分けたメモのものとして1回だけ数える。
  expect(links.links.filter(l => l.id === 'shop').length).toBe(1);
  expect(links.unresolved).toEqual([]);
  expect((await projectExcerpts(config, vault, projects)).map(e => [e.quote, e.projectId, e.inputId])).toEqual([['写真を差し替える', 'hub', inputId]]);
  const llm = recorder(result(), result());
  await organize(config, llm);
  expect(llm.prompts.find(p => p.includes('"source_text":"続きの話'))).toContain('「続き」として書いた前のメモ');
});

test('アイデアと確認待ちの候補も、分けた側と元の側の片方だけを出す', async () => {
  const { config, vault } = await workflowSetup(roots);
  const text = 'いつか料理の本を書きたい\n\n棚を作るのも面白そう', { inputId } = await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-02T10:00:00+09:00', text });
  await organize(config, new MockLlm([result({ category: 'idea', summary: '本と棚', knowledge_candidate: null })]));
  const ids = async () => (await readIdeas(vault)).map(i => i.id);
  expect(await ids()).toEqual([`IDEA-${inputId.slice(3)}`]);
  const blocks = memoBlocks(text), done = await setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(text), parts: blocks.map(b => ({ start: b.start, end: b.end })), source: 'cli', sourceEventId: 's' });
  expect(await ids()).toEqual([]);
  await organize(config, new MockLlm());
  expect((await ids()).sort()).toEqual(done.partIds!.map(id => `IDEA-${id.slice(3)}`).sort());
  const original = await vault.read(`20_ideas/IDEA-${inputId.slice(3)}.md`);
  await setMemoSplit(config, { action: 'undo', inputId, splitId: done.splitId, source: 'cli', sourceEventId: 'u' });
  expect(await ids()).toEqual([`IDEA-${inputId.slice(3)}`]);
  expect(original).toContain('取り下げ');
  expect(await vault.read(`20_ideas/IDEA-${inputId.slice(3)}.md`)).toContain('# アイデア（AI生成・未検証）');
  expect(await readReviewCandidates(config)).toEqual([]);
});

test('2つ以上のプロジェクトに結び付いたメモを「混ざっているかも」に挙げ、このままでいい・分けたメモは出さない', async () => {
  const { config, vault, inputId, split } = await fixture();
  // まとまりが1つしかないメモは分けられないので挙げない。
  await capture(config, { source: 'cli', kind: 'memo', occurredAt: '2026-11-05T10:00:00+09:00', text: '集約ツールと店のサイトの両方の話' });
  await organize(config, new MockLlm());
  await rebuildDashboard(config);
  expect(JSON.parse((await vault.read(mixedMemosPath))!)).toMatchObject({ total: 1, memos: [{ input_id: inputId, projects: ['hub', 'shop'] }] });
  expect(JSON.parse((await vault.read('90_system/weekly-review.json'))!)).toMatchObject({ mixed_total: 1, mixed: [{ input_id: inputId }] });
  await rebuildDigest(config, { now: new Date() });
  expect(await vault.read('REVIEW.md')).toContain('複数の話が混ざっているかもしれないメモ: 1件');
  const done = await split();
  expect((await readMixedMemos(config, vault)).total).toBe(0);
  await setMemoSplit(config, { action: 'undo', inputId, splitId: done.splitId, source: 'cli', sourceEventId: 'u' });
  // 分けるのをやめたメモは、また勧めない。
  expect((await readMixedMemos(config, vault)).total).toBe(0);
});

test('受付から分け、途中で止まった依頼の再送では二重に作らず、数えない', async () => {
  const { config, vault, inputId, items } = await fixture();
  const request = { operation: 'memo-split', action: 'split', input_id: inputId, text_input_id: inputId, text_hash: hash(TEXT), parts: [{ ...at(TEXT, TOOL), project: 'hub' }, at(TEXT, SITE)], confirmed: true };
  const first = await packet(config, request, '');
  await ingest(config);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === first.requestId)!;
  expect(receipt).toMatchObject({ status: 'accepted' });
  const { records } = await readMemoSplits(vault);
  expect(records.length).toBe(1);
  // 分けたメモを書いた後・記録を書く前に止まった状態。分けたメモは数えず、元のメモの項目が残る。
  await rm(`${config.vaultPath}/${memoSplitPath(records[0]!.id)}`);
  const state = await readMemoSplitState(vault);
  expect((await readInputs(config)).filter(i => !hiddenBySplit(state, i)).map(i => i.id)).toEqual([inputId]);
  const done = await setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(TEXT), parts: [{ ...at(TEXT, TOOL), project: 'hub' }, at(TEXT, SITE)], source: 'quickadd', sourceEventId: first.requestId });
  expect(done.partIds!.sort()).toEqual(records[0]!.action === 'split' ? records[0]!.parts.map(p => p.input_id).sort() : []);
  expect((await readInputs(config)).length).toBe(3);
  expect(await items('hub')).toEqual([]);
});
