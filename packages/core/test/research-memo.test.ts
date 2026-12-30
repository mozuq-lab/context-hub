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
  // 受け取った時刻は、指定がなければ書いた時刻と同じにする（調べる前の待ちを書いた時刻から数えられるように）。
  const memo = (text: string, extra: Partial<Parameters<typeof capture>[1]> = {}) => capture(config, { source: 'cli', text, occurredAt: '2026-10-12T00:00:00Z', receivedAt: extra.occurredAt ?? '2026-10-12T00:00:00Z', ...extra });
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
    'UPSの選び方を調べてね',
    'UPSの選び方を調べてもらえると助かる',
    'UPSの選び方を調べていただけると助かります',
    'UPSの選び方、調べといてくれる？',
    'UPSの選び方を調べて、まとめてほしい',
    'UPSの選び方をお調べください',
    '業者の比較の調査を頼みたい',
    '【調べて】UPSの選び方',
    '#調べて UPSの選び方',
    'UPSを調べてほしいけど、急ぎではない',
    'UPSの選び方を調べて欲しいと思っています',
    'UPSについて調べてほしいことがある',
    'Claudeさんに UPSの選び方を調べてほしい',
    '妻に勧められたUPSを調べて欲しい',
    '田中さんに返事するので、UPSを調べて欲しい',
    'メモ: UPSの選び方を調べてください',
    // 「人に」の後に述語が続く（人を修飾しているだけの）もの、AIの名前への頼みは、本人からAIへの頼み。
    '家族に合う保険を調べて欲しい',
    '母に贈る花を調べて欲しい',
    '妻にプレゼントするバッグを調べて欲しい',
    '業者に頼む前に雨漏りの直し方を調べて欲しい',
    '田中さんに会う前に、UPSの選び方を調べて欲しい',
    '上司に報告するため競合の価格を調べて欲しい',
    'ねえClaudeさんにUPSの選び方を調べてほしい',
    'UPSの選び方をClaudeさんに調べてほしい',
    '@claude UPSの選び方を調べてください',
    '田中さんの件、UPSの選び方を調べて欲しい',
    '子供に優しい家電を調べて欲しい',
    '母に使いやすいスマホを調べて欲しい',
    '家族に嬉しい家電を調べて欲しい',
    '妻に選んだUPSを調べてほしい',
    '子供に必要な予防接種を調べて欲しい',
    '田中さん: こんにちは\n \nUPSの選び方を調べてください',
    '田中さん: 了解\nClaudeさん: UPSの選び方を調べてください',
    '田中さん: UPSどう？\n自分: UPSの選び方を調べてください',
    '田中さん: こんにちは\n\nUPSの選び方を調べてください',
    'Claude: こんにちは\nUPSの選び方を調べてください',
    'メモ: 買い物\nUPSの選び方を調べてください',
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
    '「〜を調べて欲しい」のようなメモを作成したらAIが調べて報告してくれるかと期待したんですが駄目でした',
    '「調べて欲しい」と書くとAIが調べてくれる',
    '調べて欲しいと書けばAIが調べる機能',
    '"調べて欲しい"って書いたのに動かない',
    'メモに調べてほしいと書いたら調べてくれた',
    '調べて欲しいと頼むと有料で調べてくれるらしい',
    '佐藤さんから「次回までに予算を調べてきてください」',
    '調べてください、とお客様にメールした',
    '田中さんが丁寧に調べてくださいました',
    '係の方が調べておいてくださいました',
    '調査をお願いしようか迷う',
    '業者に調査を頼むか検討',
    '調べてくれないか不安',
    'Rustのライフタイム、あとで調べて',
    '今日は疲れたので早めに寝て、明日続きを調べて',
    '調べてほしいわけではない',
    '調べて欲しいなら自分で調べろと言われた',
    'Claudeに調べてもらえるか試したい',
    '調べてもらえるかどうか分からないけど',
    '調べてほしいと思っていたことが解決した',
    '妻にUPSの選び方を調べてほしい',
    '田中さんにUPSの選び方を調べてもらいたい',
    '田中さん: UPSの選び方を調べてください',
    '> UPSの選び方を調べてください',
    'メールの返事。\n＞ 見積もりの相場を調べて欲しい',
    '田中さん、UPSの選び方を調べてください',
    '部長、UPSの選び方を調べてください',
    '@tanaka UPSの選び方を調べてください',
    '田中さんへ\nUPSの選び方を調べてください',
    '妻にはUPSを調べてほしい',
    '妻に安いUPSを調べてほしい',
    '田中さんに来週までにUPSを調べてほしい',
    '妻に念のためUPSを調べてほしい',
    '田中さん:\nUPSの選び方を調べてください',
    '田中さん: こんにちは\nUPSの選び方を調べてください',
  ])('頼みとみなさない: %s', text => { expect(memoResearchMatch(text)).toBeUndefined(); });

  test('長いメモ（かぎ括弧の頼みの繰り返し・人の宛先の繰り返し・空白の連続・長い発言の写し）でも、見分けるのに時間がかからない', () => {
    const started = performance.now();
    for (const text of ['「調べてほしい」'.repeat(12_500), `${'田中さんに'.repeat(20_000)}合う保険を調べてほしい`, `UPS${' '.repeat(50_000)}x`, `${'x\n'.repeat(50_000)}田中さん:\n${'UPSを調べてほしい\n'.repeat(5_000)}`])
      memoResearchMatch(text);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('句点のない長い行でも、見分けるのに時間がかからない', () => {
    const text = `${'あ'.repeat(100_000)}妻にUPSを調べてほしい`, started = performance.now();
    expect(memoResearchMatch(text)).toBeUndefined();
    expect(memoResearchMatch(`${'い'.repeat(100_000)}UPSの選び方を調べてほしい`)).toBeDefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });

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

  test('短いメモでも、頼みを書いた段落だけを依頼の文にする（段落に中身がなくても、ほかの段落は足さない）。切り出しで絵文字を割らない', () => {
    expect(memoResearchQuestion('通院の記録。\n\nUPSの選び方を調べて欲しい', memoResearchMatch('通院の記録。\n\nUPSの選び方を調べて欲しい')!)).toBe('UPSの選び方を調べて欲しい');
    expect(memoResearchQuestion('UPSの選び方\n\nこれ調べて欲しい', memoResearchMatch('UPSの選び方\n\nこれ調べて欲しい')!)).toBe('これ調べて欲しい');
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

  test('再送で回復した依頼は、記録した時刻から15分待つ（受け取ってからの時間で待ちが終わらない）', async () => {
    const { config, vault, memo } = await fixture(false);
    const receivedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString(), before = Date.now();
    await memo('UPSの選び方を調べて欲しい', { sourceEventId: 'recover', occurredAt: receivedAt, receivedAt });
    config.research = { ...config.research!, enabled: true };
    await memo('UPSの選び方を調べて欲しい', { sourceEventId: 'recover', occurredAt: receivedAt, receivedAt });
    const [record] = (await readResearchRecords(vault)).records;
    expect(Date.parse(record!.asked_at)).toBeGreaterThanOrEqual(before);
    expect(await researchPending(config, new Recorder(), new LlmRecorder())).toMatchObject({ done: 0, waiting: 1 });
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

describe('調べる前の待ちと確かめ直し', () => {
  test('メモから頼んだ依頼は、書いてから15分は調べない', async () => {
    const { config, memo } = await fixture();
    await memo('UPSの選び方を調べて欲しい', { occurredAt: '2026-10-12T00:00:00Z' });
    const agent = new Recorder();
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T00:10:00Z') })).toMatchObject({ done: 0, waiting: 1 });
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T00:16:00Z') })).toMatchObject({ done: 1 });
  });

  test('受け取りが遅れたメモでも、本体が受け取ってから15分は調べない', async () => {
    const { config, vault, memo } = await fixture();
    await memo('UPSの選び方を調べて欲しい', { occurredAt: '2026-10-12T00:00:00Z', receivedAt: '2026-10-12T03:00:00Z' });
    expect((await readResearchRecords(vault)).records[0]?.asked_at).toBe('2026-10-12T03:00:00.000Z');
    const agent = new Recorder();
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T03:05:00Z') })).toMatchObject({ done: 0, waiting: 1 });
    expect(await researchPending(config, agent, new LlmRecorder(), { now: new Date('2026-10-12T03:16:00Z') })).toMatchObject({ done: 1 });
  });

  test('調べる前にメモを訂正したら、訂正した本文で見分け直す（頼みでなくなれば取り消す。文が変われば訂正から15分待つ）。本人が選んだ依頼はそのまま', async () => {
    const { config, vault, memo } = await fixture();
    const a = await memo('UPSの選び方を調べて欲しい'), b = await memo('NASの静音化を調べて欲しい'), c = await memo('庭の水やり', { research: true });
    await correctInput(config, a.inputId, { text: 'UPSの選び方を調べる', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    await correctInput(config, b.inputId, { text: 'NASの静音化とファンの交換を調べて欲しい', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    await correctInput(config, c.inputId, { text: '庭の水やりの時間', source: 'cli', occurredAt: '2026-10-12T01:00:00Z' });
    config.research = { ...config.research!, maxPerCycle: 5 };
    const agent = new Recorder();
    // 頼みの文が変わる訂正は、訂正を受け取ってから15分待ってから、訂正した文で調べる。
    expect(await researchPending(config, agent, new LlmRecorder())).toMatchObject({ waiting: 1 });
    expect((await readResearchRecords(vault)).records.find(r => r.source_event_id === b.inputId)).toMatchObject({ status: 'pending', question: 'NASの静音化を調べて欲しい' });
    await researchPending(config, agent, new LlmRecorder(), { now: new Date(Date.now() + 16 * 60 * 1000) });
    const byMemo = new Map((await readResearchRecords(vault)).records.map(r => [r.source_event_id, r]));
    expect(byMemo.get(a.inputId)).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(byMemo.get(b.inputId)).toMatchObject({ status: 'done', question: 'NASの静音化とファンの交換を調べて欲しい' });
    expect(byMemo.get(c.inputId)).toMatchObject({ status: 'done', question: '庭の水やり' });
    expect(agent.calls.map(call => payload(call.prompt).question).sort()).toEqual(['NASの静音化とファンの交換を調べて欲しい', '庭の水やり']);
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

  test('本人が調べると選んだメモは、頼みの言い方がなければメモ全体（500文字まで）を渡す。AIの既定の出典のメモは言い方では見分けない。ほかの段落を指すだけの頼みは依頼にしない（ほかの段落は渡さない）', () => {
    const config = { research: { enabled: true, tools: ['web_search'] as ('web_search')[], maxRecords: 10, timeoutSec: 600, maxPerCycle: 1, dailyLimit: 10 } };
    expect(memoResearchRequest(config, { text: '一行目\n\n二行目の話', research: true })).toBe('一行目\n\n二行目の話');
    expect(memoResearchRequest(config, { text: 'あ'.repeat(700), research: true })).toBe('あ'.repeat(500));
    expect(memoResearchRequest(config, { text: 'UPSの選び方を調べて欲しい', source: 'mac-agent' })).toBeUndefined();
    expect(memoResearchRequest(config, { text: 'https://example.com/a\n記事を読んだ。\n\nこれについて詳しく調べてほしい' })).toBeUndefined();
    // 本人が調べると選んだメモで、頼みの段落がほかの段落を指すだけなら、メモ全体（500文字まで）を渡す。
    expect(memoResearchRequest(config, { text: 'https://example.com/a\n記事を読んだ。\n\nこれについて詳しく調べてほしい', research: true })).toBe('https://example.com/a\n記事を読んだ。\n\nこれについて詳しく調べてほしい');
    expect(memoResearchRequest(config, { text: '通院した。\n\nUPSの選び方を調べてほしい', research: true })).toBe('UPSの選び方を調べてほしい');
    expect(memoResearchRequest(config, { text: 'Claudeさん、これ調べてほしい' })).toBeUndefined();
    // 「あれば」「それぞれ」「そのまま」のような語の中の「あれ・それ・その」は、ほかの段落を指す語ではない。
    expect(memoResearchRequest(config, { text: '今日は通院した。薬が変わった。\n\n電気代の比較で安いものがあれば調べて欲しい' })).toBe('電気代の比較で安いものがあれば調べて欲しい');
    expect(memoResearchRequest(config, { text: '家族の予定。\n\n保険の種類をそれぞれ調べて欲しい' })).toBe('保険の種類をそれぞれ調べて欲しい');
    expect(memoResearchRequest(config, { text: '家族の予定。\n\n今の契約をそのまま続けるべきか調べて欲しい' })).toBe('今の契約をそのまま続けるべきか調べて欲しい');
    // ほかの段落を指すだけの頼み（指す語を除くと調べる中身が残らないもの）は、依頼にしない。指す語の後に中身が残る頼みは、その段落だけを渡す。
    for (const ask of ['これについて至急調べて欲しい', '上記について、急ぎで調べて欲しい', 'これについて、できれば今週中に調べて欲しい', '上記は忘れずに調べて欲しい', 'この記事、信頼できるか調べて欲しい', 'この記事の主張の裏付けを調べて欲しい', 'これについて調べてほしい。よろしく', 'この件、どうするのがいいか調べて', 'この内容で問題ないか調べて', 'この記事は別に急がないけど、主張を調べて欲しい', 'この記事について調べて欲しい', '上の記事の主張を調べて欲しい', '前の記事の主張を調べて欲しい', 'これって本当か調べて欲しい', 'このURLの主張を調べて欲しい', '上記が本当か調べて欲しい', '先ほどの記事の主張を調べて欲しい', 'この件はもう少し詳しく調べて欲しい', '以下の記事の主張を調べて欲しい'])
      expect(memoResearchRequest(config, { text: `通院した。\n\n記事 https://example.com/a\n\n${ask}` })).toBeUndefined();
    expect(memoResearchRequest(config, { text: '記事 https://example.com/a\n\nこれについてUPSの観点で調べて欲しい' })).toBe('これについてUPSの観点で調べて欲しい');
    expect(memoResearchRequest(config, { text: '記事 https://example.com/a\n\nこの件、UPSの寿命を調べて' })).toBe('この件、UPSの寿命を調べて');
    // 見出しの「調べて:」だけの段落なら、見出しの後の最初の段落までを頼みとする。
    expect(memoResearchRequest(config, { text: '調べて:\n\nUPSの選び方\n\n通院した。' })).toBe('調べて:\n\nUPSの選び方');
    expect(memoResearchRequest(config, { text: '#調べて\n\n電気代の比較' })).toBe('#調べて\n\n電気代の比較');
    expect(memoResearchRequest(config, { text: '調べて\n\nUPSの選び方' })).toBe('調べて\n\nUPSの選び方');
    // 本人が調べると選んだメモで、頼みの段落に調べる中身がなければ、メモ全体を渡す。
    expect(memoResearchRequest(config, { text: 'UPSの選び方\n\nこれ調べて欲しい', research: true })).toBe('UPSの選び方\n\nこれ調べて欲しい');
    expect(memoResearchRequest(config, { text: '通院した。\n\n以下の条件でUPSを調べて欲しい\n\n- 1万円以下\n- 静音' })).toBe('以下の条件でUPSを調べて欲しい');
    expect(memoResearchRequest(config, { text: '通院した。\n\nUPSの選び方\n\nこれ調べて欲しい' })).toBeUndefined();
    // つなぎの言葉や語の中の文字は、ほかの段落を指す語ではない。
    expect(memoResearchRequest(config, { text: '家族の予定。\n\nそれで、安い保険を調べて欲しい' })).toBe('それで、安い保険を調べて欲しい');
    expect(memoResearchRequest(config, { text: '家族の予定。\n\nそれから、電気代の比較を調べて欲しい' })).toBe('それから、電気代の比較を調べて欲しい');
    expect(memoResearchRequest(config, { text: '家族の予定。\n\n名前の由来を調べて欲しい' })).toBe('名前の由来を調べて欲しい');
    expect(memoResearchRequest(config, { text: '家族の予定。\n\n1万円以下で買えるUPSを調べて欲しい' })).toBe('1万円以下で買えるUPSを調べて欲しい');
    // 段落の先頭にない指す語は、同じ段落の中を指す。「その後の」「上の子の」のように後に文書や話を表す語が続かないものは、指す語ではない。
    for (const ask of ['APC製のUPSを買いたい。その製品の寿命を調べて欲しい', 'APC製とオムロン製、この2つの違いを調べて欲しい', 'その後の電気代の推移を調べて欲しい', '上の子の塾の費用を調べて欲しい', '前の職場の退職金の扱いを調べて欲しい', 'この春の電気代の値上げを調べて欲しい', 'これは急ぎではないが、UPSの寿命を調べて欲しい', 'それはそうと、UPSの寿命を調べて欲しい', 'その上で、UPSの寿命を調べて欲しい', '以下の条件でUPSを調べて欲しい\n- 1万円以下\n- 静音'])
      expect(memoResearchRequest(config, { text: `通院した。薬が変わった。\n\n${ask}` })).toBe(ask);
    // 頼みの段落にURLや続きの行があれば、指した先は段落の中にある。語の頭だけ同じ語（「この本棚」「この話題の」）や、つなぎの言い方は指す語ではない。
    for (const ask of ['この記事の主張を調べて欲しい\nhttps://example.com/a', 'この記事 https://example.com/a の主張を調べて欲しい', 'これについて調べて欲しい https://example.com/a', 'この本棚の耐震性を調べて欲しい', 'この話題のUPSを調べて欲しい', 'これは個人的な興味だけど、UPSの寿命を調べて欲しい', 'それはさておき、UPSの寿命を調べて欲しい', 'これを機に、UPSの寿命を調べて欲しい'])
      expect(memoResearchRequest(config, { text: `通院した。薬が変わった。\n\n${ask}` })).toBe(ask);
    // 指した先を外す言い方（「その件とは別に」「以上は愚痴です」）は、ほかの段落を指していない。
    for (const ask of ['その件とは別に、UPSの寿命を調べて欲しい', '以上は愚痴です。UPSの寿命を調べて欲しい', 'あの話はもういいので、UPSの寿命を調べて欲しい', '以上、愚痴でした。UPSの寿命を調べて欲しい', 'その件は解決したので、UPSの寿命を調べて欲しい', '上記は無視して、UPSの寿命を調べて欲しい'])
      expect(memoResearchRequest(config, { text: `通院した。薬が変わった。\n\n${ask}` })).toBe(ask);
    // 空白だけのまとまりは段落に数えない。
    expect(memoResearchRequest(config, { text: '通院した。\r\n\r\n\r\nUPSの選び方を調べて欲しい' })).toBe('UPSの選び方を調べて欲しい');
    expect(memoResearchRequest(config, { text: '通院した。\n\n \n\nUPSの選び方を調べて欲しい' })).toBe('UPSの選び方を調べて欲しい');
    // 秘密情報らしい文字列は、500文字に切る前にメモ全体で伏せる（切れ目が値の途中に当たっても、残りを平文で渡さない）。
    const key = `sk-ant-${'a'.repeat(40)}`, cut = memoResearchRequest(config, { text: `${key}${'う'.repeat(470)}UPSの選び方を調べて欲しい。` })!;
    expect(cut).not.toContain('aaaa');
    expect(cut.length).toBeLessThanOrEqual(500);
    // 伏せ字だけで調べる中身がない頼みは、依頼にしない。
    expect(memoResearchRequest(config, { text: `調べて: ${key}` })).toBeUndefined();
    expect(memoResearchRequest(config, { text: `${key}\n\nこれについて調べて欲しい` })).toBeUndefined();
  });
});
