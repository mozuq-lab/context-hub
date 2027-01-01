import { afterEach, describe, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { intakeFeatures } from '../src/intake/features.js';
import { cancelResearch, readResearchRecords, requestResearch, researchPending, ResearchError, RESEARCH_DATA_MARKER, RESEARCH_QUESTION_CHARS } from '../src/research.js';
import { setMemoSplit } from '../src/memo-split-actions.js';
import { correctInput } from '../src/corrections.js';
import { memoResearchRequest } from '../src/research-memo.js';
import { hash } from '../src/storage.js';
import { memoResearchMarker, memoResearchQuestion, MEMO_RESEARCH_SOURCE } from '../src/research-memo.js';
import type { ResearchAgent, ResearchRun, ResearchRunOptions } from '../src/research-agent.js';
import type { LlmClient, LlmOptions } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

class Recorder implements ResearchAgent {
  calls: { prompt: string; options: ResearchRunOptions }[] = [];
  async run(prompt: string, options: ResearchRunOptions): Promise<ResearchRun> {
    this.calls.push({ prompt, options });
    return { final: JSON.stringify({ title: '題', report: '本文 [W1]', web_sources: [{ ref: 'W1', url: 'https://example.com/a', title: '例' }] }), tools: ['web_search'], toolCalls: 1, model: 'test/model' };
  }
}
class LlmRecorder implements LlmClient {
  calls: { prompt: string; opts: LlmOptions }[] = [];
  async complete(prompt: string, opts: LlmOptions) {
    this.calls.push({ prompt, opts });
    return { text: JSON.stringify({ section: '', record_refs: [] }), model: 'test/llm' };
  }
}
const payload = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf(RESEARCH_DATA_MARKER) + RESEARCH_DATA_MARKER.length)) as { question: string; records?: { ref: string; text: string }[] };

async function fixture(enabled = true) {
  const { config, vault } = await workflowSetup(roots);
  config.research = { ...config.research!, enabled };
  await addProject(config, { id: 'hub', title: '集約ツール' });
  // 受け取った時刻は、指定がなければ書いた時刻と同じにする（調べる前の待ちを書いた時刻から数えられるように）。
  const memo = (text: string, extra: Partial<Parameters<typeof capture>[1]> = {}) => capture(config, { source: 'cli', text, occurredAt: '2026-10-12T00:00:00Z', receivedAt: extra.occurredAt ?? '2026-10-12T00:00:00Z', ...extra });
  return { config, vault, memo };
}

describe('メモの最初の印', () => {
  test.each([
    '調べて: 小さなUPSの選び方',
    '調べて：小さなUPSの選び方',
    'しらべて: 電気代の比較',
    '調べて\nUPSの選び方',
    '調べて\r\nUPSの選び方',
    '【調べて】UPSの選び方',
    '#調べて UPSの選び方',
    '＃調べて　UPSの選び方',
    '#調べて\nUPSの選び方',
    '  \u3000調べて: UPSの選び方',
  ])('印とみなす: %s', text => { expect(memoResearchMarker(text)).toBeDefined(); });

  test.each([
    'UPSの選び方を調べて欲しい',
    'UPSの選び方を調べてください',
    '妻にUPSの選び方を調べてほしい',
    '買い物\n調べて: UPSの選び方',
    'メモ。調べて: UPSの選び方',
    '#調べてみた',
    '「調べて: UPS」と書くと頼める',
    '調べてみたけれど分からない',
    '',
  ])('印とみなさない: %s', text => { expect(memoResearchMarker(text)).toBeUndefined(); });

  test('空白の長い並びがあっても、依頼の文を作るのに時間がかからない', () => {
    const started = performance.now();
    for (const text of [`調べて: UPS${' '.repeat(30_000)}x`, `調べて: ${' '.repeat(30_000)}x${' '.repeat(30_000)}`, `調べて: x${'\u3000'.repeat(30_000)}`]) memoResearchQuestion(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test('依頼の文は印の後の本文（前後の空白を除き、500文字まで）。切り出しで絵文字を割らない', () => {
    expect(memoResearchQuestion('調べて: 小さなUPSの選び方')).toBe('小さなUPSの選び方');
    expect(memoResearchQuestion('調べて:\n\nUPSの選び方\n\n予算は1万円')).toBe('UPSの選び方\n\n予算は1万円');
    expect(memoResearchQuestion('#調べて   UPSの選び方   ')).toBe('UPSの選び方');
    expect(memoResearchQuestion(`調べて: ${'あ'.repeat(800)}`)).toBe('あ'.repeat(RESEARCH_QUESTION_CHARS));
    expect(memoResearchQuestion(`調べて: ${'あ'.repeat(499)}${'🎯'.repeat(10)}`)).toBe('あ'.repeat(499));
  });

  test('印の後に調べる中身がないメモは依頼にしない', async () => {
    const { vault, memo } = await fixture();
    await memo('調べて: これ');
    await memo('調べて');
    await memo('#調べて これについてお願いします');
    expect((await readResearchRecords(vault)).records).toHaveLength(0);
    // かなだけの中身（「かに」）は調べる中身に数える。
    await memo('調べて: かに');
    expect((await readResearchRecords(vault)).records.map(r => r.question)).toEqual(['かに']);
  });
});

describe('メモから調べ待ちの依頼にする', () => {
  test('印を付けたメモは、メモの入力IDを受付IDにした依頼になる。再送では同じ依頼のまま。印のないメモは、頼む言い方でも依頼にならない', async () => {
    const { config, vault, memo } = await fixture();
    const saved = await memo('調べて: 家庭用UPSの選び方', { project: 'hub', sourceEventId: 'e1' });
    await memo('庭の水やりは朝にまとめる。');
    await memo('NASの静音化を調べて欲しい');
    await memo('調べて: 家庭用UPSの選び方', { project: 'hub', sourceEventId: 'e1' });
    const { records } = await readResearchRecords(vault);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'pending', question: '家庭用UPSの選び方', project: 'hub', use_records: true, source: MEMO_RESEARCH_SOURCE, source_event_id: saved.inputId, asked_at: '2026-10-12T00:00:00.000Z' });
    expect(saved.deduped).toBe(false);
  });

  test('本人が選んだときはそれに従う。資料として保存するメモ・調べた結果から保存したメモ・質問に答えてまとめたメモは依頼にしない', async () => {
    const { vault, memo } = await fixture();
    await memo('調べて: UPSの選び方', { research: false });
    await memo('調べて: UPSの選び方', { reference: true });
    await memo('調べて: UPSの選び方', { meta: { research_id: 'RSR-01JAAAAAAAAAAAAAAAAAAAAAAA' } });
    await memo('調べて: UPSの選び方', { meta: { capture_mode: 'guided' } });
    await memo('調べて: UPSの選び方', { tool: 'claude-code' });
    await memo('調べて: UPSの選び方', { meta: { git_draft: 'GDR-01JAAAAAAAAAAAAAAAAAAAAAAA' } });
    // アプリのメモ（作業ツールの名前がcontext-hub-client）でも、資料・調べた結果・質問に答えたメモ・gitの下書きは依頼にしない。
    const app = { tool: 'context-hub-client' };
    await memo('調べて: UPSの選び方', { ...app, reference: true });
    await memo('調べて: UPSの選び方', { ...app, meta: { research_id: 'RSR-01JAAAAAAAAAAAAAAAAAAAAAAA' } });
    await memo('調べて: UPSの選び方', { ...app, meta: { capture_mode: 'guided' } });
    await memo('調べて: UPSの選び方', { ...app, meta: { git_draft: 'GDR-01JAAAAAAAAAAAAAAAAAAAAAAA' } });
    await memo('調べて: UPSの選び方', { ...app, research: false });
    await expect(memo('UPSの選び方', { research: true, reference: true })).rejects.toThrow('資料として保存するメモは');
    expect((await readResearchRecords(vault)).records).toHaveLength(0);
    await memo('NASの静音化', { research: true });
    expect((await readResearchRecords(vault)).records.map(r => r.question)).toEqual(['NASの静音化']);
  });

  test('調べてまとめるが無効・fromMemosを切ったときはメモを保存するだけ。行動には頼めない', async () => {
    const off = await fixture(false);
    await off.memo('調べて: UPSの選び方');
    await off.memo('NASの静音化', { research: true });
    expect((await readResearchRecords(off.vault)).records).toHaveLength(0);
    const manual = await fixture();
    manual.config.research = { ...manual.config.research!, fromMemos: false };
    await manual.memo('調べて: UPSの選び方');
    expect((await readResearchRecords(manual.vault)).records).toHaveLength(0);
    await expect(manual.memo('UPSを買う', { kind: 'action', research: true })).rejects.toThrow('調べものを頼めるのはメモだけです');
  });

  test('アプリの受付からも依頼になり、機能一覧で知らせる', async () => {
    const { config, vault } = await fixture();
    expect(intakeFeatures(config).research).toMatchObject({ enabled: true, from_memos: true, app_memos: true });
    expect(intakeFeatures(config).capture_fields).toContain('research');
    await packet(config, {}, '調べて: UPSの選び方');
    // アプリは本人が書いたメモにも作業ツールの名前（context-hub-client）を付ける。AIのメモとしない。
    await packet(config, { source: 'context-hub-client/00000000-0000-4000-8000-000000000001', tool: 'context-hub-client' }, '調べて: 電気代の比較');
    await packet(config, {}, '電気代の比較を調べて欲しい');
    await packet(config, { research: false }, '調べて: NASの選び方');
    await packet(config, { kind: 'action', research: true }, 'UPSを買う');
    await ingest(config);
    const receipts = await readIntakeReceipts(config);
    expect(receipts.map(r => r.status)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    expect((await readResearchRecords(vault)).records.map(r => r.question).sort()).toEqual(['UPSの選び方', '電気代の比較']);
    config.research = { ...config.research!, enabled: false };
    expect(intakeFeatures(config).research).toMatchObject({ enabled: false, from_memos: false, app_memos: false });
  });

  test('調べるときは依頼にしたメモを記録として渡さない（ほかの記録は渡す）', async () => {
    const { config, memo } = await fixture();
    const saved = await memo('調べて: 家庭用UPSの選び方。停電のときNASを守りたい');
    await memo('NASは書斎の棚に置いた。停電のときに困った');
    await organize(config, new MockLlm());
    const agent = new Recorder(), llm = new LlmRecorder();
    expect(await researchPending(config, agent, llm)).toMatchObject({ done: 1 });
    expect(payload(agent.calls[0]!.prompt).question).toBe('家庭用UPSの選び方。停電のときNASを守りたい');
    expect(agent.calls[0]!.prompt).not.toContain('書斎');
    const records = payload(llm.calls[0]!.prompt).records!;
    expect(records.map(r => r.text).join('\n')).toContain('書斎');
    expect(records.map(r => r.text).join('\n')).not.toContain('UPSの選び方');
    expect(saved.inputId).toMatch(/^IN-/);
  });

  test('話ごとに分けた後も、依頼にしたメモの部分は記録として渡さない', async () => {
    const { config, memo } = await fixture();
    const text = '調べて: UPSの選び方\n\nUPSの予算は1万円まで', saved = await memo(text), cut = text.indexOf('\n\n');
    await memo('UPSは書斎の棚に置いた。停電のときに困った');
    await organize(config, new MockLlm());
    await setMemoSplit(config, { action: 'split', inputId: saved.inputId, textInputId: saved.inputId, textHash: hash(text), parts: [{ start: 0, end: cut }, { start: cut + 2, end: text.length }], source: 'cli', sourceEventId: 's-1' });
    const llm = new LlmRecorder();
    await researchPending(config, new Recorder(), llm);
    const records = payload(llm.calls[0]!.prompt).records!.map(r => r.text).join('\n');
    expect(records).toContain('書斎');
    expect(records).not.toContain('予算');
  });
});

describe('再送と取り消し', () => {
  test('再送で新しく依頼にするのは、受け取ってから1時間以内の回復だけ', async () => {
    const { config, vault, memo } = await fixture(false);
    await memo('調べて: UPSの選び方', { sourceEventId: 'old', receivedAt: '2026-10-12T00:00:00Z' });
    config.research = { ...config.research!, enabled: true };
    await memo('調べて: UPSの選び方', { sourceEventId: 'old', receivedAt: '2026-10-12T00:00:00Z' });
    expect((await readResearchRecords(vault)).records).toHaveLength(0);
  });

  test('再送で回復した依頼は、記録した時刻から15分待つ（受け取ってからの時間で待ちが終わらない）', async () => {
    const { config, vault, memo } = await fixture(false);
    const receivedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString(), before = Date.now();
    await memo('調べて: UPSの選び方', { sourceEventId: 'recover', occurredAt: receivedAt, receivedAt });
    config.research = { ...config.research!, enabled: true };
    await memo('調べて: UPSの選び方', { sourceEventId: 'recover', occurredAt: receivedAt, receivedAt });
    const [record] = (await readResearchRecords(vault)).records;
    expect(Date.parse(record!.asked_at)).toBeGreaterThanOrEqual(before);
    expect(await researchPending(config, new Recorder(), new LlmRecorder())).toMatchObject({ done: 0, waiting: 1 });
  });

  test('調べ待ちの依頼は取り消せる。取り消した依頼は調べない。調べ始めた・ない依頼は理由付きで断る', async () => {
    const { config, vault, memo } = await fixture();
    await memo('調べて: UPSの選び方');
    const [asked] = (await readResearchRecords(vault)).records;
    expect(await cancelResearch(config, { researchId: asked!.id })).toEqual({ researchId: asked!.id, cancelled: true, deduped: false });
    expect(await cancelResearch(config, { researchId: asked!.id })).toMatchObject({ deduped: true });
    expect((await readResearchRecords(vault)).records[0]).toMatchObject({ status: 'failed', error: 'cancelled' });
    const agent = new Recorder();
    expect(await researchPending(config, agent, new LlmRecorder())).toMatchObject({ done: 0, failed: 0 });
    expect(agent.calls).toHaveLength(0);
    const other = await requestResearch(config, { question: 'NASの静音化', source: 'cli' });
    await researchPending(config, agent, new LlmRecorder());
    await expect(cancelResearch(config, { researchId: other.researchId })).rejects.toMatchObject({ reason: { code: 'research-refused', cause: 'started' } });
    await expect(cancelResearch(config, { researchId: 'RSR-01JAAAAAAAAAAAAAAAAAAAAAAA' })).rejects.toBeInstanceOf(ResearchError);
  });
});

describe('調べる前の待ちと確かめ直し', () => {
  test('メモから頼んだ依頼は、書いてから15分は調べない', async () => {
    const { config, memo } = await fixture();
    await memo('調べて: UPSの選び方', { occurredAt: '2026-10-12T00:00:00Z' });
    const agent = new Recorder();
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T00:10:00Z') })).toMatchObject({ done: 0, waiting: 1 });
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T00:16:00Z') })).toMatchObject({ done: 1 });
  });

  test('受け取りが遅れたメモでも、本体が受け取ってから15分は調べない', async () => {
    const { config, vault, memo } = await fixture();
    await memo('調べて: UPSの選び方', { occurredAt: '2026-10-12T00:00:00Z', receivedAt: '2026-10-12T03:00:00Z' });
    expect((await readResearchRecords(vault)).records[0]?.asked_at).toBe('2026-10-12T03:00:00.000Z');
    const agent = new Recorder();
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T03:05:00Z') })).toMatchObject({ done: 0, waiting: 1 });
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T03:16:00Z') })).toMatchObject({ done: 1 });
  });

  test('調べる前にメモを訂正したら、訂正した本文で見分け直す（印を消せば取り消す。文が変われば訂正から15分待つ）。印のないメモに本人が選んだ依頼はそのまま', async () => {
    const { config, vault, memo } = await fixture();
    const a = await memo('調べて: UPSの選び方'), b = await memo('調べて: NASの静音化'), c = await memo('庭の水やり', { research: true }), d = await memo('調べて: 電気代の比較', { research: true });
    await correctInput(config, a.inputId, { text: 'UPSの選び方を調べる', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    await correctInput(config, b.inputId, { text: '調べて: NASの静音化とファンの交換', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    await correctInput(config, c.inputId, { text: '庭の水やりの時間', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    // 印も書いたメモは、research: true でも印で見分け直す（印を消せば取り消す）。
    await correctInput(config, d.inputId, { text: '電気代の比較', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    config.research = { ...config.research!, maxPerCycle: 5 };
    const agent = new Recorder();
    // 頼みの文が変わる訂正は、訂正を受け取ってから15分待ってから、訂正した文で調べる。
    expect(await researchPending(config, agent, new LlmRecorder())).toMatchObject({ waiting: 1 });
    expect((await readResearchRecords(vault)).records.find(r => r.source_event_id === b.inputId)).toMatchObject({ status: 'pending', question: 'NASの静音化' });
    await researchPending(config, agent, new LlmRecorder(), { now: new Date(Date.now() + 16 * 60 * 1000) });
    const byMemo = new Map((await readResearchRecords(vault)).records.map(r => [r.source_event_id, r]));
    expect(byMemo.get(a.inputId)).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(byMemo.get(b.inputId)).toMatchObject({ status: 'done', question: 'NASの静音化とファンの交換' });
    expect(byMemo.get(c.inputId)).toMatchObject({ status: 'done', question: '庭の水やり' });
    expect(byMemo.get(d.inputId)).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(agent.calls.map(call => payload(call.prompt).question).sort()).toEqual(['NASの静音化とファンの交換', '庭の水やり']);
  });

  test('待機中に資料にしたら、棚から外した後でも調べものに送らない', async () => {
    const { config, vault, memo } = await fixture();
    const { setReferenceMark } = await import('../src/reference-marks.js');
    const saved = await memo('調べて: 展示方法');
    for (const action of ['add','remove'] as const) await setReferenceMark(config, { inputId: saved.inputId, source: 'cli', action });
    const agent = new Recorder();
    await researchPending(config, agent, new LlmRecorder(), { now: new Date(Date.now() + 16 * 60 * 1000) });
    expect(agent.calls).toHaveLength(0);
    expect((await readResearchRecords(vault)).records[0]).toMatchObject({ status: 'failed', error: 'cancelled' });
  });

  test('アプリで書いたメモも、訂正で印を消せば取り消す', async () => {
    const { config, vault, memo } = await fixture();
    const saved = await memo('調べて: UPSの選び方', { source: 'context-hub-client/00000000-0000-4000-8000-000000000002', tool: 'context-hub-client' });
    expect((await readResearchRecords(vault)).records).toHaveLength(1);
    await correctInput(config, saved.inputId, { text: 'UPSの選び方', source: 'context-hub-client/00000000-0000-4000-8000-000000000003', occurredAt: '2026-10-12T01:00:00Z' });
    await organize(config, new MockLlm());
    const agent = new Recorder();
    await researchPending(config, agent, new LlmRecorder(), { now: new Date(Date.now() + 16 * 60 * 1000) });
    expect(agent.calls).toHaveLength(0);
    expect((await readResearchRecords(vault)).records[0]).toMatchObject({ status: 'failed', error: 'cancelled' });
  });

  test('訂正で印を消した後に話ごとに分けたメモも、取り消したものとして閉じる', async () => {
    const { config, vault, memo } = await fixture();
    const saved = await memo('調べて: UPSの選び方');
    const text = 'UPSの選び方\n\n予算は1万円まで', cut = text.indexOf('\n\n');
    const corrected = await correctInput(config, saved.inputId, { text, source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    await organize(config, new MockLlm());
    await setMemoSplit(config, { action: 'split', inputId: saved.inputId, textInputId: corrected.inputId, textHash: hash(text), parts: [{ start: 0, end: cut }, { start: cut + 2, end: text.length }], source: 'cli', sourceEventId: 's-2' });
    const agent = new Recorder();
    await researchPending(config, agent, new LlmRecorder(), { now: new Date(Date.now() + 16 * 60 * 1000) });
    expect(agent.calls).toHaveLength(0);
    expect((await readResearchRecords(vault)).records[0]).toMatchObject({ status: 'failed', error: 'cancelled' });
  });

  test('印を残して本文を訂正してから話ごとに分けたメモは、訂正した本文で調べる', async () => {
    const { config, vault, memo } = await fixture();
    const saved = await memo('調べて: UPSの選び方');
    const text = '調べて: NASの静音化\n\n予算は1万円まで', cut = text.indexOf('\n\n');
    const corrected = await correctInput(config, saved.inputId, { text, source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    await organize(config, new MockLlm());
    await setMemoSplit(config, { action: 'split', inputId: saved.inputId, textInputId: corrected.inputId, textHash: hash(text), parts: [{ start: 0, end: cut }, { start: cut + 2, end: text.length }], source: 'cli', sourceEventId: 's-3' });
    const agent = new Recorder();
    await researchPending(config, agent, new LlmRecorder(), { now: new Date(Date.now() + 16 * 60 * 1000) });
    expect(agent.calls.map(call => payload(call.prompt).question)).toEqual(['NASの静音化\n\n予算は1万円まで']);
    expect((await readResearchRecords(vault)).records[0]).toMatchObject({ status: 'done', question: 'NASの静音化\n\n予算は1万円まで' });
  });

  test('調べている間に取り消された次の依頼は調べず、枠は後の依頼に回す', async () => {
    const { config, vault } = await fixture();
    config.research = { ...config.research!, maxPerCycle: 2, dailyLimit: 2 };
    const ids: string[] = [];
    for (const q of ['一つめ', '二つめ', '三つめ']) ids.push((await requestResearch(config, { question: q, source: 'cli', askedAt: '2026-10-12T00:00:00Z' })).researchId);
    const agent = new Recorder();
    const run = agent.run.bind(agent);
    agent.run = async (prompt, options) => { if (agent.calls.length === 0) await cancelResearch(config, { researchId: ids[1]! }); return run(prompt, options); };
    expect(await researchPending(config, agent, new LlmRecorder())).toMatchObject({ done: 2 });
    expect(agent.calls.map(call => payload(call.prompt).question)).toEqual(['一つめ', '三つめ']);
    expect((await readResearchRecords(vault)).records.find(r => r.id === ids[1])).toMatchObject({ status: 'failed', error: 'cancelled' });
  });


  test('本人が調べると選んだメモは、印がなくてもメモ全体（500文字まで）を渡す。AIが書いたメモは印があっても依頼にしない。秘密情報らしい文字列は切る前に伏せる', () => {
    const config = { research: { enabled: true, tools: ['web_search'] as ('web_search')[], maxRecords: 10, timeoutSec: 600, maxPerCycle: 1, dailyLimit: 10 } };
    expect(memoResearchRequest(config, { text: '一行目\n\n二行目の話', research: true })).toBe('一行目\n\n二行目の話');
    expect(memoResearchRequest(config, { text: '調べて: UPSの選び方', research: true })).toBe('UPSの選び方');
    expect(memoResearchRequest(config, { text: 'あ'.repeat(700), research: true })).toBe('あ'.repeat(500));
    for (const source of ['mac-agent', 'linux-agent', 'windows-agent', 'ai-agent'])
      expect(memoResearchRequest(config, { text: '調べて: UPSの選び方', source })).toBeUndefined();
    expect(memoResearchRequest(config, { text: '調べて: UPSの選び方', tool: 'claude-code' })).toBeUndefined();
    expect(memoResearchRequest(config, { text: '調べて: UPSの選び方', tool: 'context-hub-client' })).toBe('UPSの選び方');
    expect(memoResearchRequest(config, { text: '調べて: UPSの選び方', research: false })).toBeUndefined();
    // 印のないメモは、頼む言い方でも、ほかの段落を指す頼みでも依頼にしない。
    for (const text of ['UPSの選び方を調べて欲しい', '離婚の相談をした。\n\nUPSの価格を調べて欲しい', '記事 https://example.com/a\n\nこの記事の主張を調べて欲しい'])
      expect(memoResearchRequest(config, { text })).toBeUndefined();
    // 秘密情報らしい文字列は、500文字に切る前にメモ全体で伏せる（切れ目が値の途中に当たっても、残りを平文で渡さない）。伏せ字は調べる中身に数えない。
    const key = `sk-ant-${'a'.repeat(40)}`, cut = memoResearchRequest(config, { text: `調べて: ${'う'.repeat(470)}${key}` })!;
    expect(cut).not.toContain('aaaa');
    expect(cut.length).toBeLessThanOrEqual(500);
    expect(memoResearchRequest(config, { text: `調べて: ${key}` })).toBeUndefined();
    expect(memoResearchRequest(config, { text: `調べて: ${key}の扱い方` })).toBe('[伏せ字:APIキー]の扱い方');
  });
});
