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
import { hash } from '../src/storage.js';
import { memoResearchMatch, memoResearchQuestion, MEMO_RESEARCH_SOURCE } from '../src/research-memo.js';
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
  const memo = (text: string, extra: Partial<Parameters<typeof capture>[1]> = {}) => capture(config, { source: 'cli', text, occurredAt: '2026-10-12T00:00:00Z', ...extra });
  return { config, vault, memo };
}

describe('頼む言い方の見分け', () => {
  test.each([
    'Syncthingの競合ファイルの扱いを調べて欲しい',
    'バックアップの暗号化について調べてほしいです。',
    '明日までに電気代の比較を調べておいて',
    '新しいNASの候補、調べといて',
    'ageとgpgの違いを調べてください',
    'この件について調べてもらえる？',
    '調べて: 家庭用の小さなUPSの選び方',
    'Flutterのウィジェットテストの書き方を調べて',
    'OpenClawの更新内容をリサーチしてほしい',
    '確定申告の期限の調査をお願い',
    '確定申告の期限の調査をお願いします',
    '競合の価格を調べてまとめてほしい',
    'UPSの価格を調べて教えて',
    'UPSの価格を調べて報告して。',
    '静音化の方法を調べてみてほしい',
    'UPSの選び方を調べてもらってもいい？',
    'UPSの選び方を調べていただきたいです',
    'UPSの選び方、調べてくれる？',
    'UPSの選び方を調べてきて',
    'やること\nUPSの選び方を調べて',
  ])('頼みとみなす: %s', text => { expect(memoResearchMatch(text)).toBeDefined(); });

  test.each([
    'Syncthingの競合ファイルの扱いを調べる',
    'あとで電気代を調べたい',
    '調べてみたけれど、よく分からなかった',
    '調べてから決める',
    '田中さんにNASの候補を調べてほしいと言われた',
    '部長から競合の価格を調べておいてって頼まれた',
    'ネットで調べて、注文した',
    '調べものが多い一日だった',
    '田中さんが調べてくれた',
    '先生が調べてくださった',
    '妻が保険を調べてきてくれた',
    '調べておいてよかった',
    '前もって調べといてくれた',
    '誰も調べてくれない',
    '調べてくださいと言われた',
    '「調べてください」と言われた',
    '調べておいてほしいって言われた',
    '調べといてほしいって頼まれた',
    '調べてもらえないかと言われた',
    '調べてくれないかって頼まれた',
    '業者に雨漏りの調査をお願いした',
    '上司から調査をお願いされた',
    '調査してもらえることになった',
    '部長に調べてほしい旨を伝えた',
    '調べて、注文した',
    '調べて、わかったこと\n- 価格は高い',
    'やること\n- 保険のこと調べて\n- 牛乳',
    '先方で調べて\nくれるとのこと',
  ])('頼みとみなさない: %s', text => { expect(memoResearchMatch(text)).toBeUndefined(); });

  test('調べる中身のない頼みは依頼にしない', async () => {
    const { vault, memo } = await fixture();
    await memo('これ調べといて');
    await memo('あれ調べて欲しい');
    expect((await readResearchRecords(vault)).records).toHaveLength(0);
  });

  test('人から頼まれた話の後に自分の頼みがあれば、自分の頼みを見る', () => {
    const text = '調べてほしいと言われた件。UPSの選び方を調べて欲しい';
    expect(memoResearchMatch(text)?.index).toBe(text.indexOf('調べて欲しい'));
  });

  test('短いメモでも、頼みを書いた段落だけを依頼にする。段落に中身がなければメモ全体にする。切り出しで絵文字を割らない', () => {
    expect(memoResearchQuestion('通院の記録。\n\nUPSの選び方を調べて欲しい', memoResearchMatch('通院の記録。\n\nUPSの選び方を調べて欲しい')!)).toBe('UPSの選び方を調べて欲しい');
    expect(memoResearchQuestion('UPSの選び方\n\nこれ調べて欲しい', memoResearchMatch('UPSの選び方\n\nこれ調べて欲しい')!)).toBe('UPSの選び方\n\nこれ調べて欲しい');
    const text = 'あ'.repeat(800) + 'UPSを調べて欲しいね' + '🎯'.repeat(100), question = memoResearchQuestion(text, memoResearchMatch(text)!);
    expect(/[\uD800-\uDBFF]$/.test(question) || /^[\uDC00-\uDFFF]/.test(question)).toBe(false);
    expect(question.length).toBeLessThanOrEqual(RESEARCH_QUESTION_CHARS);
  });

  test('長いメモは頼みを書いた段落だけを依頼にする。段落も長ければ頼みを含む500文字にする', () => {
    const intro = 'あ'.repeat(400), ask = 'UPSの選び方を調べて欲しい。', text = `${intro}\n\n${ask}\n\n${'い'.repeat(300)}`;
    expect(memoResearchQuestion(text, memoResearchMatch(text)!)).toBe(ask);
    const long = `${'う'.repeat(800)}UPSの選び方を調べて欲しい。${'え'.repeat(800)}`;
    const question = memoResearchQuestion(long, memoResearchMatch(long)!);
    expect(question.length).toBeLessThanOrEqual(RESEARCH_QUESTION_CHARS);
    expect(question).toContain('UPSの選び方を調べて欲しい');
    expect(memoResearchQuestion('短いメモ。調べて欲しい', memoResearchMatch('短いメモ。調べて欲しい')!)).toBe('短いメモ。調べて欲しい');
  });
});

describe('メモから調べ待ちの依頼にする', () => {
  test('頼む言い方のメモは、メモの入力IDを受付IDにした依頼になる。再送では同じ依頼のまま。ふつうのメモは依頼にならない', async () => {
    const { config, vault, memo } = await fixture();
    const saved = await memo('家庭用UPSの選び方を調べて欲しい', { project: 'hub', sourceEventId: 'e1' });
    await memo('庭の水やりは朝にまとめる。');
    await memo('家庭用UPSの選び方を調べて欲しい', { project: 'hub', sourceEventId: 'e1' });
    const { records } = await readResearchRecords(vault);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'pending', question: '家庭用UPSの選び方を調べて欲しい', project: 'hub', use_records: true, source: MEMO_RESEARCH_SOURCE, source_event_id: saved.inputId, asked_at: '2026-10-12T00:00:00.000Z' });
    expect(saved.deduped).toBe(false);
  });

  test('本人が選んだときはそれに従う。資料として保存するメモ・調べた結果から保存したメモ・質問に答えてまとめたメモは依頼にしない', async () => {
    const { vault, memo } = await fixture();
    await memo('UPSの選び方を調べて欲しい', { research: false });
    await memo('UPSの選び方を調べて欲しい', { reference: true });
    await memo('UPSの選び方を調べて欲しい', { meta: { research_id: 'RSR-01JAAAAAAAAAAAAAAAAAAAAAAA' } });
    await memo('UPSの選び方を調べて欲しい', { meta: { capture_mode: 'guided' } });
    await memo('UPSの選び方を調べて欲しい', { tool: 'claude-code' });
    await memo('UPSの選び方を調べて欲しい', { meta: { git_draft: 'GDR-01JAAAAAAAAAAAAAAAAAAAAAAA' } });
    await expect(memo('UPSの選び方', { research: true, reference: true })).rejects.toThrow('資料として保存するメモは');
    expect((await readResearchRecords(vault)).records).toHaveLength(0);
    await memo('NASの静音化', { research: true });
    expect((await readResearchRecords(vault)).records.map(r => r.question)).toEqual(['NASの静音化']);
  });

  test('調べてまとめるが無効・fromMemosを切ったときはメモを保存するだけ。行動には頼めない', async () => {
    const off = await fixture(false);
    await off.memo('UPSの選び方を調べて欲しい');
    await off.memo('NASの静音化', { research: true });
    expect((await readResearchRecords(off.vault)).records).toHaveLength(0);
    const manual = await fixture();
    manual.config.research = { ...manual.config.research!, fromMemos: false };
    await manual.memo('UPSの選び方を調べて欲しい');
    expect((await readResearchRecords(manual.vault)).records).toHaveLength(0);
    await expect(manual.memo('UPSを買う', { kind: 'action', research: true })).rejects.toThrow('調べものを頼めるのはメモだけです');
  });

  test('アプリの受付からも依頼になり、機能一覧で知らせる', async () => {
    const { config, vault } = await fixture();
    expect(intakeFeatures(config).research).toMatchObject({ enabled: true, from_memos: true });
    expect(intakeFeatures(config).capture_fields).toContain('research');
    await packet(config, {}, 'UPSの選び方を調べて欲しい');
    await packet(config, { research: false }, 'NASの選び方を調べて欲しい');
    await packet(config, { kind: 'action', research: true }, 'UPSを買う');
    await ingest(config);
    const receipts = await readIntakeReceipts(config);
    expect(receipts.map(r => r.status)).toEqual(['accepted', 'accepted']);
    expect((await readResearchRecords(vault)).records.map(r => r.question)).toEqual(['UPSの選び方を調べて欲しい']);
    config.research = { ...config.research!, enabled: false };
    expect(intakeFeatures(config).research).toMatchObject({ enabled: false, from_memos: false });
  });

  test('調べるときは依頼にしたメモを記録として渡さない（ほかの記録は渡す）', async () => {
    const { config, memo } = await fixture();
    const saved = await memo('家庭用UPSの選び方を調べて欲しい。停電のときNASを守りたい');
    await memo('NASは書斎の棚に置いた。停電のときに困った');
    await organize(config, new MockLlm());
    const agent = new Recorder(), llm = new LlmRecorder();
    expect(await researchPending(config, agent, llm)).toMatchObject({ done: 1 });
    expect(payload(agent.calls[0]!.prompt).question).toBe('家庭用UPSの選び方を調べて欲しい。停電のときNASを守りたい');
    expect(agent.calls[0]!.prompt).not.toContain('書斎');
    const records = payload(llm.calls[0]!.prompt).records!;
    expect(records.map(r => r.text).join('\n')).toContain('書斎');
    expect(records.map(r => r.text).join('\n')).not.toContain('UPSの選び方');
    expect(saved.inputId).toMatch(/^IN-/);
  });

  test('話ごとに分けた後も、依頼にしたメモの部分は記録として渡さない', async () => {
    const { config, memo } = await fixture();
    const text = 'UPSの選び方を調べて欲しい\n\nUPSの予算は1万円まで', saved = await memo(text);
    await memo('UPSは書斎の棚に置いた。停電のときに困った');
    await organize(config, new MockLlm());
    await setMemoSplit(config, { action: 'split', inputId: saved.inputId, textInputId: saved.inputId, textHash: hash(text), parts: [{ start: 0, end: 14 }, { start: 16, end: text.length }], source: 'cli', sourceEventId: 's-1' });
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
    await memo('UPSの選び方を調べて欲しい', { sourceEventId: 'old', receivedAt: '2026-10-12T00:00:00Z' });
    config.research = { ...config.research!, enabled: true };
    await memo('UPSの選び方を調べて欲しい', { sourceEventId: 'old', receivedAt: '2026-10-12T00:00:00Z' });
    expect((await readResearchRecords(vault)).records).toHaveLength(0);
  });

  test('調べ待ちの依頼は取り消せる。取り消した依頼は調べない。調べ始めた・ない依頼は理由付きで断る', async () => {
    const { config, vault, memo } = await fixture();
    await memo('UPSの選び方を調べて欲しい');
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
