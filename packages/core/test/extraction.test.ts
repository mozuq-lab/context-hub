import { rm } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { itemKey, readNowItems } from '../src/item-resolutions.js';
import { sourceParts } from '../src/extraction.js';
import { buildOrganizePrompt, MockLlm, PROMPT_DATA_MARKER, validateOrganizeResult } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { addProject } from '../src/projects.js';
import { readReceipts } from '../src/views.js';
import { workflowSetup } from './workflow-fixtures.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));

const base = { category: 'unclassified', summary: '要約', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };
const question = (part: number, quote: string) => ({ part, quote, role: 'question_candidate' });
async function read(text: string, segments: unknown[], kind: 'memo' | 'work-summary' = 'memo', extra = {}) {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'sample', title: '見本' });
  const saved = await capture(config, { source: 'cli', project: 'sample', occurredAt: '2026-01-01T12:00:00Z', kind, text });
  const output = JSON.stringify({ ...base, ...extra, segments });
  const llm = new MockLlm([output, output]), complete = vi.spyOn(llm, 'complete');
  expect((await organize(config, llm)).processed).toBe(1);
  const prompt = complete.mock.calls[0]![0], data = JSON.parse(prompt.split(PROMPT_DATA_MARKER)[1]!);
  const receipt = (await readReceipts(config)).find(r => r.input_id === saved.inputId)!;
  return { config, vault, saved, prompt, data, result: receipt.result!, list: (await readNowItems(vault, 'sample'))! };
}

test('実績を整理し直しても、本人の仕事や問い・完了要求は増えない', async () => {
  const text = '長文コンテンツを追加した。';
  const { config, saved, vault, result, list } = await read(text, [question(0, text)], 'memo', { category: 'question', next_action_suggestions: ['確認する'] });
  expect(result.segments).toEqual([]);
  expect(result.category).not.toBe('question');
  expect(list.items).toEqual([]);
  expect(list.proposals ?? []).toEqual([]);
  expect((await organize(config, new MockLlm())).processed).toBe(0);
  expect((await readInputs(config)).map(i => i.id)).toEqual([saved.inputId]);
  expect(await vault.read(saved.path)).toContain(text);
});

test('混合メモの原文1件に、実績・残る判断・具体的な行動を別々に記録する', async () => {
  const parts = ['検索の改修は完了。', '公開日はいつにするか迷う。', '実機で通知を試したい。'];
  const { config, saved, data, result, list } = await read(parts.join(''), [
    { part: 0, quote: parts[0], role: 'observation' },
    { ...question(1, parts[1]!), title: '公開日をいつにするか', project_candidates: ['sample'] },
    { part: 2, quote: parts[2], role: 'task_candidate', title: '実機で通知を確認する' },
  ], 'memo', { category: 'task' });
  expect(data.parts).toEqual(parts);
  expect(result.segments).toHaveLength(3);
  expect(result.segments![1]).toMatchObject({ title: '公開日をいつにするか', quote: parts[1], project_candidates: ['sample'], source_ref: { input_id: saved.inputId, revision: saved.inputId, start: parts[0]!.length, end: parts[0]!.length + parts[1]!.length } });
  expect(result.extracted.open).toEqual([{ text: parts[1], status: 'proposal' }]);
  expect(result.extracted.next).toEqual([{ text: parts[2], status: 'proposal' }]);
  expect((await readInputs(config)).map(i => i.kind)).toEqual(['memo']);
  expect(list.items.every(i => i.action === undefined)).toBe(true);
  expect(list.proposals?.map(p => p.text)).toEqual([parts[2]]);
});

test('作業要約の見出し・引用元を検証し、未解決の本人判断だけを問いにする', async () => {
  const open = ['実機検証は未実施', '質問例：公開するか？', '別のAIへの質問：どちらを採るか？', '旧課題の引用：いつ出すか', '仕様書を読めなかった', '本人判断：公開先をどちらにするか'];
  const text = ['## 次の一手', '- [提案] 実機で試す', '## 未解決', ...open.map(s => '- ' + s), '## 背景', '公開するか？'].join('\n');
  const { result, list } = await read(text, [
    { part: 0, quote: '実機で試す', role: 'task_candidate' }, question(0, '実機で試す'),
    ...open.map((s, i) => question(i + 1, s)), question(2, '公開するか？'), question(7, '公開するか？'),
  ], 'work-summary');
  expect(result.extracted.open.map(i => i.text)).toEqual([open.at(-1)]);
  expect(result.extracted.next).toEqual([{ text: '実機で試す', status: 'proposal' }]);
  expect(list.items.map(i => i.text)).toEqual([open.at(-1)]);
  expect(list.items[0]?.resolution).toBeNull();
  expect(result.knowledge_candidate).toBeNull();
});

test('原文の位置はLF・コードポイント単位。伏せ字の前後や同文の繰り返しでも位置を取り違えない', async () => {
  const prefix = '🎨新案。\r\npassword=sample-value\r\n', phrase = '公開先はどこにするか。';
  const { result, prompt } = await read(prefix + phrase.repeat(2), [
    question(2, phrase), question(3, phrase), question(3, phrase), question(0, phrase),
    question(5, phrase), question(2, '公開先をいつにするか'), { ...question(1, 'sample-value') },
  ]);
  expect(prompt).not.toContain('sample-value');
  const start = [...prefix.replaceAll('\r\n', '\n')].length;
  expect(result.segments?.map(s => s.source_ref.start)).toEqual([start, start + phrase.length]);
  expect(result.extracted.open).toHaveLength(1);
});

test('一文の別の論点を残し、不明な所属・偽の位置・曖昧な引用・不適切な見出しを退ける', async () => {
  const left = '公開日はいつにするか', right = '通知を出すか';
  const { result } = await read(left + '、' + right + '。日付と日付。', [
    { ...question(0, left), title: '公開日は17日' }, question(0, right),
    { ...question(0, left), project_candidates: ['unknown'] },
    { ...question(0, right), source_ref: { start: 0, end: 1 } },
    question(1, '日付'), { ...question(1, '日付と日付'), part: 1.5 },
  ]);
  expect(result.segments?.map(s => [s.quote, s.title, s.project_candidates])).toEqual([[left, undefined, undefined], [right, undefined, undefined]]);
});

test('新しい作業報告から前の実績が消えても、それだけで問いを増やさない', async () => {
  const first = '検索を試作した', second = '表示も試作した';
  const report = (quote: string) => '## 現在地\n- [確認済み] ' + quote;
  const observation = (quote: string) => ({ part: 0, quote, role: 'observation' });
  const { config, vault } = await read(report(first), [observation(first)], 'work-summary');
  await capture(config, { source: 'cli', kind: 'work-summary', project: 'sample', occurredAt: '2026-01-02T12:00:00Z', text: report(second) });
  await organize(config, new MockLlm([JSON.stringify({ ...base, segments: [observation(second)] })]));
  expect((await readNowItems(vault, 'sample'))?.items).toEqual([]);
  expect(await vault.read('10_projects/sample/NOW.md')).toContain(second);
});

// 旧指示の抽出に関する部分と新しい整理の指示に、同じ架空入力を渡す。
// モデルの実測ではない。合成応答には誤分類も含め、検証後の取りこぼしと誤検出を数える。
test('同じメモと引き継ぎで、事実を問いにした件数と本当の問いの取りこぼしを別々に比べる', async () => {
  const { config } = await workflowSetup(roots);
  const examples = [
    { text: '検索の改修は完了。', wanted: [] },
    { text: '実機で試した。公開日はいつにするか迷う。', wanted: ['公開日はいつにするか迷う。'] },
    { text: 'どの配色を選ぶ？', wanted: ['どの配色を選ぶ？'] },
    { text: '## 未解決\n- 実機検証は未実施\n- 仕様書を読めなかった\n- 配布方法をどちらにするか', wanted: ['配布方法をどちらにするか'] },
  ];
  const expected = new Map<string, string[]>();
  for (const { text, wanted } of examples) {
    const saved = await capture(config, { kind: text.startsWith('#') ? 'work-summary' : 'memo', source: 'cli', occurredAt: '2026-01-01T12:00:00Z', text });
    expected.set(saved.inputId, wanted);
  }
  const inputs = await readInputs(config);
  const oldRules = '作業要約の[確認済み]/[提案]/[未確認]をconfirmed/proposal/unverifiedへ抽出する。ラベルがない抽出はunverified。矛盾を削除せずopenに残す。';
  const measure = async (legacy: boolean) => {
    let falseQuestions = 0, missed = 0;
    for (const input of inputs) {
      const prompt = legacy ? oldRules + PROMPT_DATA_MARKER + JSON.stringify({ source_text: input.text, metadata: { kind: input.kind }, existing_projects: [] }) : buildOrganizePrompt(input, []);
      const [rules, payload] = prompt.split(PROMPT_DATA_MARKER), data = JSON.parse(payload!);
      // 旧Mockは見出しと疑問符に従う。新指示では句点で終わる迷いも拾う一方、未解決の事実も誤って返す例。
      const fixture = rules!.includes('question_candidate') ? JSON.stringify({ ...base, segments: (data.parts ?? [data.source_text]).flatMap((quote: string, part: number) =>
        input.kind === 'work-summary' || /？|迷う/.test(quote) ? [question(part, quote)] : []) }) : undefined;
      const response = await new MockLlm(fixture ? [fixture] : []).complete(prompt, { model: null, maxOutputChars: 12000, timeoutSec: 1 });
      const result = validateOrganizeResult(response.text, [], 12000, [], { parts: sourceParts(input), rootId: input.id, revision: input.id, offered: [] });
      const actual = [...result.extracted.open.map(q => q.text), ...(result.category === 'question' ? [result.summary] : [])], wanted = expected.get(input.id)!;
      falseQuestions += actual.filter(q => !wanted.includes(q)).length;
      missed += wanted.filter(q => !actual.includes(q)).length;
    }
    return { falseQuestions, missed };
  };
  expect(await measure(true)).toEqual({ falseQuestions: 2, missed: 1 });
  expect(await measure(false)).toEqual({ falseQuestions: 0, missed: 0 });
});

test('未決定の問いを残し、同じ位置の根拠句に行動も返っても候補は1件', async () => {
  const text = '通知をメールとアプリのどちらにするか未決定。';
  const { result } = await read(text, [question(0, text), { part: 0, quote: text, role: 'task_candidate' }]);
  expect(result.segments?.map(s => s.role)).toEqual(['question_candidate']);
  expect(result.extracted.open.length + result.extracted.next.length).toBe(1);
});

test('同じ行の検証漏れと判断を分け、確認済みの現在地は元の一行を保持する', async () => {
  const facts = '検索した。試した。', choice = '公開日はいつにするか迷う。';
  const { result } = await read('## 現在地\n- [確認済み] ' + facts + '\n## 未解決\n- 実機検証は未実施。' + choice, [
    { part: 0, quote: '検索した。', role: 'observation' }, { part: 0, quote: '試した。', role: 'observation' },
    question(1, '実機検証は未実施。'), question(1, choice),
  ], 'work-summary');
  expect(result.extracted.open.map(i => i.text)).toEqual([choice]);
  expect(result.extracted.current).toEqual([{ text: facts, status: 'confirmed' }]);
});

test('次の一手の確認済みラベルだけでは本人の仕事にならない', async () => {
  const text = '候補を実機で試す';
  const { result, list } = await read('## 次の一手\n- [確認済み] ' + text, [{ part: 0, quote: text, role: 'task_candidate' }], 'work-summary');
  expect(result.extracted.next).toEqual([{ text, status: 'proposal' }]);
  expect(list.items).toEqual([]);
  expect(list.proposals?.map(p => p.text)).toEqual([text]);
});

test('訂正前の応答は書き換えず、根拠は最新の本文で照合し起点と版を区別する', async () => {
  const before = '検索をどうするか', after = '公開日はいつにするか';
  const { config, saved, vault } = await read(before, [question(0, before)]);
  const original = await vault.read(`90_system/receipts/${saved.inputId}.json`);
  const revision = await correctInput(config, saved.inputId, { source: 'cli', occurredAt: '2026-01-02T12:00:00Z', text: after });
  const response = JSON.stringify({ ...base, segments: [question(0, before), question(0, after)] });
  expect((await organize(config, new MockLlm([response]))).processed).toBe(1);
  const result = (await readReceipts(config)).find(r => r.input_id === revision.inputId)?.result;
  expect(result?.segments).toMatchObject([{ quote: after, source_ref: { input_id: saved.inputId, revision: revision.inputId, start: 0, end: after.length } }]);
  expect(await vault.read(`90_system/receipts/${saved.inputId}.json`)).toBe(original);
});

test('通常の整理では旧形式だけの応答に引用の照合を迂回させない', async () => {
  const { config } = await workflowSetup(roots);
  await capture(config, { source: 'cli', text: '検索を試した。', occurredAt: '2026-01-01T12:00:00Z' });
  config.organize.llm.provider = 'openclaw-infer';
  const old = JSON.stringify({ ...base, category: 'question', summary: '創作された問い' });
  const llm = new MockLlm([old, old]);
  expect((await organize(config, llm)).failed).toBe(1);
  expect((await readReceipts(config))[0]).toMatchObject({ status: 'failed', error: 'invalid-output', result: null });
});

test('旧処理の作業要約の途中に区切りがあっても以前の次の一手の欄とキーを保つ', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'sample', title: '見本' });
  const text = '案内を書く';
  const saved = await capture(config, { source: 'cli', project: 'sample', kind: 'work-summary', occurredAt: '2026-01-01T12:00:00Z',
    text: '## 現在地\n- [確認済み] 作業中\n---\n## 次の一手\n- [確認済み] ' + text });
  const old = JSON.stringify({ ...base, extracted: { current: [], next: [{ text, status: 'confirmed' }], open: [] } });
  await organize(config, new MockLlm([old]));
  expect((await readNowItems(vault, 'sample'))!.items).toMatchObject([{ section: 'next', text, key: itemKey('sample', 'next', saved.inputId, text) }]);
});

test('現在地に同文の異なるラベルがあっても、新しい未解決や行動を作らない', async () => {
  const text = '検証が終わった';
  const { list } = await read('## 現在地\n- [確認済み] ' + text + '\n- [未確認] ' + text, [{ part: 0, quote: text, role: 'observation' }], 'work-summary');
  expect(list.items).toEqual([]);
  expect(list.proposals ?? []).toEqual([]);
});

test('T18 資料棚から外しても新形式の候補は再利用せず、元の処理記録を保つ', async () => {
  const { config, saved } = await read('どちらを使うか', [question(0, 'どちらを使うか')]);
  const { setReferenceMark } = await import('../src/reference-marks.js');
  const { readEffectiveInputs } = await import('../src/effective-inputs.js');
  for (const action of ['add', 'remove'] as const) {
    await setReferenceMark(config, { source: 'cli', inputId: saved.inputId, action });
    expect((await readEffectiveInputs(config))[0]?.receipt?.result?.segments ?? []).toEqual([]);
  }
  expect((await readReceipts(config))[0]?.result?.segments).toHaveLength(1);
});

test('本文全体が1区間なら重ねて送らず、番号0の引用だけを根拠にできる', async () => {
  const text = '包装紙はどちらを使うか。';
  const { prompt, data, result } = await read(text, [question(0, text), question(1, text)]);
  expect(data).not.toHaveProperty('parts');
  expect(data.source_text).toBe(text);
  expect(prompt.split(text)).toHaveLength(2);
  expect(prompt).toContain('part:0');
  expect(result.segments).toMatchObject([{ part: 0, quote: text, source_ref: { start: 0, end: text.length } }]);
});

test('区間が1つでも見出しやラベルを除いた引用は番号付きのまま送る', async () => {
  const text = '配色はどちらにするか', prefix = '## 未解決\n- [未確認] ';
  const { data, result } = await read(prefix + text, [question(0, text)], 'work-summary');
  expect(data.parts).toEqual([text]);
  expect(result.segments).toMatchObject([{ part: 0, quote: text, source_ref: { start: prefix.length, end: prefix.length + text.length } }]);
});
