import { afterEach, expect, test } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { todayIn } from '../src/day-rule.js';
import { addDays } from '../src/item-schedules.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { addProject, readProjects } from '../src/projects.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import { setMemoSplit } from '../src/memo-split-actions.js';
import { hash, markdown } from '../src/storage.js';
import { setProjectStatus } from '../src/project-status.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { runCycle } from '../src/cycle.js';
import { doctor } from '../src/doctor.js';
import { buildHistory } from '../src/history.js';
import { resume } from '../src/retrieve.js';
import { readNowItems } from '../src/item-resolutions.js';
import { setOrganizeSkip } from '../src/organize-skips.js';
import { setReferenceMark } from '../src/reference-marks.js';
import { ingest, intakeFeatures } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { setProjectCurrent } from '../src/project-current.js';
import { mergeProjects } from '../src/project-merges.js';
import { currentDraftsFrom, currentDraftsPath, failedCurrentDraft, readCurrentDrafts, runCurrentDrafts, selectDraftTargets, type DraftTarget } from '../src/current-drafts.js';
import type { LlmClient } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
// 受け取った時刻より後になるよう、下書きの基準の時刻は少し先にする。
const DAY = 86_400_000, now = Date.now() + 5 * 60_000, at = (days: number) => new Date(now + days * DAY);

/** 下書きの依頼だけを数え、そのプロンプトを残すモデル。 */
class Recorder implements LlmClient {
  prompts: string[] = []; private readonly inner = new MockLlm();
  constructor(private readonly reply?: (prompt: string) => string) {}
  async complete(prompt: string, opts: Parameters<LlmClient['complete']>[1]) {
    if (!prompt.includes('"operation":"current-draft"')) return this.inner.complete(prompt, opts);
    this.prompts.push(prompt);
    return this.reply ? { text: this.reply(prompt), model: 'mock' } : this.inner.complete(prompt, opts);
  }
}
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'side', title: '読書会' });
  const memo = async (text: string, project = 'hub', days = -1) => (await capture(config, { source: 'file', kind: 'memo', project, text, occurredAt: at(days).toISOString() })).inputId;
  const read = () => organize(config, new MockLlm());
  const draft = async (project = 'hub') => (await readNowItems(vault, project))?.current_draft;
  const now = async (project = 'hub') => (await vault.read(`10_projects/${project}/NOW.md`))!;
  return { config, vault, memo, read, draft, now };
}

const app = { source: 'context-hub-client/00000000-0000-4000-8000-000000000001', tool: 'context-hub-client' };

test('アプリで本人が書いたメモだけを下書きに使い、AI文・資料・訂正待ちと本人記入は渡さない', async () => {
  const { config, read, draft, now: text } = await fixture(), llm = new Recorder();
  const own = '本人の見通しを残す';
  await setProjectCurrent(config, { projectId: 'hub', base: null, text: own, writtenAt: at(-5).toISOString(), source: 'cli' });
  const add = (body: string, other: Record<string, unknown> = {}) => packet(config, { ...app, project: 'hub', occurred_at: at(-2).toISOString(), ...other }, body);
  await add('手書きの案内を直した');
  await add('除外する対話まとめ', { meta: { capture_mode: 'guided' } });
  await add('除外する調べもの', { meta: { research_id: 'sample' } });
  await add('除外する履歴', { meta: { git_draft: 'sample' } });
  await add('除外する資料', { reference: true });
  await add('除外する出典不明', { source: 'unknown', meta: { authorship: 'person' } });
  await add('除外する新しい方法', { meta: { capture_mode: 'unrecognized' } });
  await add('除外する自動生成', { meta: { authorship: 'agent' } });
  await add('除外する訂正前');
  await ingest(config);
  await read();
  const before = await readInputs(config), find = (body: string) => before.find(i => i.text === body)!;
  await correctInput(config, find('除外する訂正前').id, { source: 'cli', text: '除外する訂正後', occurredAt: at(-1).toISOString() });
  // 1件では呼ばない。2件目を整理してから、訂正待ちの状態を作り直す。
  expect((await runCurrentDrafts(config, llm, { now: at(0) })).ran).toBe(false);
  await add('手書きの案内を配った', { occurred_at: at(-1).toISOString() });
  await ingest(config);
  await read();
  const latest = (await readInputs(config)).find(i => i.text === '除外する訂正後')!;
  await correctInput(config, latest.id, { source: 'cli', text: '除外する再訂正', occurredAt: at(-0.5).toISOString() });
  expect(await runCurrentDrafts(config, llm, { now: at(0) })).toMatchObject({ ran: true, status: 'done', drafted: 1 });
  expect(llm.prompts).toHaveLength(1);
  expect(llm.prompts[0]).toContain('手書きの案内を直した');
  expect(llm.prompts[0]).toContain('手書きの案内を配った');
  expect(llm.prompts[0]).not.toContain('除外する');
  expect(llm.prompts[0]).not.toContain(own);
  expect(await text()).toContain(own);
  const last = (await readInputs(config)).find(i => i.text === '手書きの案内を配った')!;
  expect((await draft())!.lines[0]!.input_ids).toEqual([last.id]);
  expect(find('手書きの案内を直した')).toMatchObject({ origin: 'user-note', authorship: 'person' });
  expect(find('除外する対話まとめ')).toMatchObject({ origin: 'user-note', authorship: 'mixed' });
  expect(find('除外する調べもの')).toMatchObject({ authorship: 'agent' });
  expect(find('除外する履歴')).toMatchObject({ authorship: 'agent' });
  expect(find('除外する出典不明')).toMatchObject({ authorship: 'unknown' });
});

test('ツール名だけで本人と判定せず、出典不明・AI・ツール名なしの代理入力も下書きには渡さない', async () => {
  const { config, read } = await fixture(), llm = new Recorder();
  for (const via of [{ source: 'unknown' }, { source: 'mac-agent' }, { source: 'not-the-app', tool: app.tool }, { source: app.source, tool: 'other' }]) {
    await capture(config, { ...via, text: '本人のメモではない', project: 'hub', occurredAt: at(-1).toISOString() });
  }
  await read();
  expect((await runCurrentDrafts(config, llm, { now: at(0) })).ran).toBe(false);
  expect(llm.prompts).toEqual([]);
});

test('旧版の作業要約や生成元不明の原文にひも付く下書きは、再送信せずに表示して下げられる', async () => {
  const { config, vault, read, draft } = await fixture(), llm = new Recorder();
  const ids = [1, 2, 3].map(n => 'IN-' + String(n).padStart(26, '0'));
  for (const [i, id] of ids.entries()) {
    const date = at(i - 3).toISOString();
    await vault.create(`00_inbox/${date.slice(0, 10)}_${id}.md`, markdown({
      schema_version: 1, id, source_event_id: id, project: 'hub', occurred_at: date, received_at: date,
      ...(i === 0 ? { kind: 'work-summary', source: 'file', tool: 'sample-ai', origin: 'ai-self-report' }
        : { kind: 'memo', source: 'unknown', origin: 'user-note' }),
    }, i === 0 ? '## 現在地\n- [確認済み] 検証を始めた' : '検証を進めた'));
  }
  await read();
  const created = at(-0.5).toISOString(), text = '検証が進んでいる';
  await vault.write(currentDraftsPath, JSON.stringify({
    schema_version: 1, attempt: { at: created, status: 'done' },
    drafts: [{ project_id: 'hub', created_at: created, until: at(-1).toISOString(), basis: hash('旧版'),
      lines: [{ text, sources: ids.map(id => ({ input_id: id, latest_id: id })) }] }],
  }));
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', text: '案内を作る', occurredAt: at(-0.1).toISOString() });
  expect((await draft())?.lines).toEqual([{ text, input_ids: ids }]);
  expect((await runCurrentDrafts(config, llm, { now: at(8) })).ran).toBe(false);
  expect(llm.prompts).toEqual([]);
  await setProjectCurrent(config, { projectId: 'hub', base: null, text: '', writtenAt: new Date().toISOString(), source: 'cli' });
  expect(await draft()).toBeUndefined();
});

test('旧版の下書きでも、本人が資料にしたメモは棚から外した後も根拠に戻さない', async () => {
  const { config, vault, read, draft } = await fixture();
  const id = 'IN-' + '1'.repeat(26), date = at(-1).toISOString();
  await vault.create(`00_inbox/${date.slice(0, 10)}_${id}.md`, markdown({
    schema_version: 1, id, source_event_id: id, project: 'hub', occurred_at: date, received_at: date,
    kind: 'memo', source: 'cli', origin: 'user-note',
  }, '会場を下見した'));
  await read();
  const created = at(-0.5).toISOString();
  await vault.write(currentDraftsPath, JSON.stringify({
    schema_version: 1, attempt: { at: created, status: 'done' },
    drafts: [{ project_id: 'hub', created_at: created, until: date, basis: hash('旧版'),
      lines: [{ text: '下見をした', sources: [{ input_id: id, latest_id: id }] }] }],
  }));
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', text: '案内を作る', occurredAt: at(-0.1).toISOString() });
  expect(await draft()).toBeDefined();
  for (const action of ['add', 'remove'] as const) {
    await setReferenceMark(config, { source: 'cli', inputId: id, action });
    expect(await draft()).toBeUndefined();
  }
});

test('生成元を記録する前のアプリでも、対象外のメモを除いてから直近10件を選ぶ', async () => {
  const { config, read } = await fixture();
  await capture(config, { ...app, kind: 'memo', text: '手順を書いた', project: 'hub', occurredAt: at(-1).toISOString() });
  await read();
  const original = (await readEffectiveInputs(config))[0]!;
  // 旧アプリで記録した12件。最後に読み取りから外した1件と、AIのまとめ1件もある。
  const units = Array.from({ length: 14 }, (_, i) => {
    const { authorship: _drop, ...input } = original.chain.root;
    const root = { ...input, id: 'IN-' + String(i).padStart(26, '0'), text: '進み具合' + i, occurred_at: at(i - 14).toISOString(),
      ...(i === 13 ? { meta: { capture_mode: 'guided' } } : {}) };
    return { ...original, chain: { ...original.chain, root, latest: root }, receipt: { ...original.receipt!, input_id: root.id } };
  });
  const targets = await selectDraftTargets(config, units, await readProjects(config), [], undefined, { skipped: new Set([units[12]!.chain.root.id]), references: new Map() });
  expect(targets[0]!.memos.map(m => m.inputId)).toEqual(units.slice(2, 12).map(u => u.chain.root.id));
});

test('対話をまとめたメモは、本人が訂正して話を分けても本人だけの入力にはならない', async () => {
  const { config, read } = await fixture(), llm = new Recorder();
  const text = '見本を並べた。\n\n印刷の準備をした。';
  const { inputId } = await capture(config, { ...app, project: 'hub', text: '対話のまとめ', meta: { capture_mode: 'guided' }, occurredAt: at(-2).toISOString() });
  const correction = await correctInput(config, inputId, { text, source: 'cli', occurredAt: at(-1).toISOString() });
  const cut = text.indexOf('\n');
  await setMemoSplit(config, { action: 'split', inputId, textInputId: correction.inputId, textHash: hash(text), parts: [
    { start: 0, end: cut, project: 'hub' }, { start: cut + 2, end: text.length, project: 'hub' },
  ], source: 'cli', sourceEventId: 'split' });
  await read();
  const parts = (await readInputs(config)).filter(i => i.split_from);
  expect(parts.map(p => p.authorship)).toEqual(['mixed', 'mixed']);
  expect((await runCurrentDrafts(config, llm, { now: at(0) })).ran).toBe(false);
});

test('メモの増えたプロジェクトだけを1回の呼び出しで渡し、もとのメモと一緒に載せる。7日たつまで呼ばない', async () => {
  const { config, vault, memo, read, draft, now: text } = await fixture();
  await memo('配布の手順を書き始めた', 'hub', -3); const last = await memo('手順は半分まで書けた。残りは画面の写真', 'hub', -2);
  await memo('次の本を選んだ', 'side', -2);
  await read();
  const llm = new Recorder();
  expect(await runCurrentDrafts(config, llm, { now: at(0) })).toEqual({ ran: true, status: 'done', projects: 1, drafted: 1 });
  expect(llm.prompts[0]).toContain('手順は半分まで書けた');
  expect(llm.prompts[0]).not.toContain('次の本を選んだ');
  expect(await draft()).toEqual({ created_at: at(0).toISOString(), lines: [{ text: '手順は半分まで書けた。残りは画面の写真（mock）', input_ids: [last] }] });
  const auto = await text();
  expect(auto).toMatch(/# 現在地\n- 不明[^\n]*\n\n# 現在地の下書き（AIのまとめ・未確認）\n[^\n]*メモからAIがまとめたもの/);
  expect(auto).toContain(`- 手順は半分まで書けた。残りは画面の写真（mock） ← [${last}]`);
  expect(await resume(config, 'hub')).toContain('現在地の下書き（AIのまとめ・未確認）');
  expect(await buildHistory(config, 'hub')).not.toContain('（mock）');
  expect((await readCurrentDrafts(vault)).state).not.toHaveProperty('rebuild');
  expect((await doctor(config)).issues).toEqual([]);
  // メモが増えても、7日たつまでは呼ばない。たっても、増えていなければ呼ばない。
  await memo('写真を撮り直す', 'side', -1); await read();
  expect(await runCurrentDrafts(config, llm, { now: at(6.9) })).toMatchObject({ ran: false });
  expect(await runCurrentDrafts(config, llm, { now: at(7) })).toMatchObject({ ran: true, projects: 1 });
  expect(llm.prompts[1]).not.toContain('配布の手順');
  expect(await runCurrentDrafts(config, llm, { now: at(15) })).toMatchObject({ ran: false });
  expect(llm.prompts).toHaveLength(2);
  expect((await draft())!.created_at).toBe(at(0).toISOString());
});

test('本人が現在地を書く・下げると下書きを出さず、書いた現在地は変えない。作業要約が届いたときも出さない', async () => {
  const { config, memo, read, draft, now: text } = await fixture(), llm = new Recorder();
  const write = (body: string, base: string | null = null) => setProjectCurrent(config, { projectId: 'hub', base, text: body, writtenAt: new Date().toISOString(), source: 'cli' });
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
  // 何も書いていなくても、下書きがあれば下げられる。なければ断る。
  await expect(write('')).rejects.toThrow('下げる現在地はありません');
  await runCurrentDrafts(config, llm, { now: at(-0.5) });
  expect(await draft()).toBeDefined();
  expect(await write('')).toMatchObject({ cleared: true, deduped: false });
  expect(await draft()).toBeUndefined();
  expect(await text()).not.toContain('AIのまとめ');
  expect(await buildHistory(config, 'hub')).toContain('本人が現在地の下書き（AIのまとめ）を下げた');
  await expect(write('')).rejects.toThrow('下げる現在地はありません');
  // 下げた後のメモがなければ、次の回も渡さない。
  expect(await runCurrentDrafts(config, llm, { now: at(8) })).toMatchObject({ ran: false });
});

test('本人が書いた現在地は渡さず、並べて出す。同じ日に同じ文を書き直すと下書きだけが消える', async () => {
  const { config, memo, read, draft, now: text } = await fixture(), llm = new Recorder();
  const own = '表紙は依頼中で待っている';
  const first = await setProjectCurrent(config, { projectId: 'hub', base: null, text: own, writtenAt: at(-0.1).toISOString(), source: 'cli' });
  await memo('書く前のメモ', 'hub', -1); await memo('原稿を直した', 'hub', -0.05); await memo('原稿を送った', 'hub', -0.05); await read();
  await runCurrentDrafts(config, llm, { now: at(-0.02) });
  expect(llm.prompts[0]).not.toContain(own); expect(llm.prompts[0]).not.toContain('書く前のメモ');
  expect(await text()).toContain(own); expect(await draft()).toBeDefined();
  const again = await setProjectCurrent(config, { projectId: 'hub', base: first.currentId, text: own, writtenAt: new Date().toISOString(), source: 'cli' });
  expect(again).toMatchObject({ cleared: false, deduped: false });
  expect(await draft()).toBeUndefined(); expect(await text()).toContain(own);
  await expect(setProjectCurrent(config, { projectId: 'hub', base: again.currentId, text: own, writtenAt: new Date().toISOString(), source: 'cli' })).rejects.toThrow('同じ日に書いたものと同じ');
});

test('作業要約が届くと、それより前の下書きは出さない。もとのメモを訂正した行も出さない', async () => {
  const { config, memo, read, draft } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); const cited = await memo('手順は半分まで', 'hub', -0.9);
  await memo('本を読み始めた', 'side'); await memo('本を半分読んだ', 'side', -0.9); await read();
  await runCurrentDrafts(config, llm, { now: at(-0.5) });
  expect(await draft('hub')).toBeDefined(); expect(await draft('side')).toBeDefined();
  await correctInput(config, cited, { text: '手順は3割まで', occurredAt: new Date().toISOString(), source: 'cli' }); await read();
  expect(await draft('hub')).toBeUndefined();
  // 読んだメモより古い作業要約が遅れて届いても残し、新しい作業要約なら隠す。
  const summary = (days: number) => capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'side', occurredAt: at(days).toISOString(), text: '## 現在地\n- [確認済み] 読み終えた' });
  await summary(-30); await read(); expect(await draft('side')).toBeDefined();
  await summary(-0.8); await read(); expect(await draft('side')).toBeUndefined();
  // 整理を待つ作業要約があるプロジェクトは、下書きを作らない。
  await memo('次の本を探す', 'side', -0.1); await memo('次の本を決めた', 'side', -0.1); await read(); await summary(-0.05);
  expect(await runCurrentDrafts(config, llm, { now: at(8) })).toMatchObject({ projects: 1 });
  expect(llm.prompts.at(-1)).not.toContain('次の本');
});

test('統合すると、統合元のメモも入れて作り直す。使える答えがなければ前の下書きを残す', async () => {
  const { config, vault, memo, read, draft } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await memo('本を読み始めた', 'side', -0.9); await memo('本を半分読んだ', 'side', -0.9); await read();
  await runCurrentDrafts(config, llm, { now: at(0) });
  const catalog = await readProjectCatalog(vault), hashOf = (id: string) => catalog.find(p => p.id === id)!.hash;
  await mergeProjects(config, { fromId: 'side', intoId: 'hub', fromHash: hashOf('side'), intoHash: hashOf('hub'), source: 'cli' });
  const before = await draft();
  expect(before!.lines[0]!.text).toContain('手順は半分まで');
  expect(await runCurrentDrafts(config, new Recorder(() => '{"projects":[]}'), { now: at(8) })).toMatchObject({ status: 'failed' });
  expect(await draft()).toEqual(before);
  expect(await runCurrentDrafts(config, llm, { now: at(16) })).toMatchObject({ status: 'done', projects: 1 });
  expect(llm.prompts.at(-1)).toContain('本を半分読んだ');
});

test('秘密情報らしい文字列は、プロンプトにも記録にも残さない。2つの回が重なっても1回しか呼ばない', async () => {
  const { config, vault, memo, read } = await fixture(), secret = `ghp_${'a1B2'.repeat(9)}`, llm = new Recorder();
  await memo('手順を書き始めた'); await memo(`鍵は ${secret} に替えた`, 'hub', -0.5); await read();
  const runs = await Promise.all([runCurrentDrafts(config, llm, { now: at(0) }), runCurrentDrafts(config, llm, { now: at(0) })]);
  expect(runs.filter(r => r.ran)).toHaveLength(1); expect(llm.prompts).toHaveLength(1);
  expect(llm.prompts[0]).not.toContain(secret); expect(llm.prompts[0]).toContain('伏せ字');
  expect(await vault.read(currentDraftsPath)).not.toContain(secret);
});

test('失敗した回も1回と数え、前の下書きを残す。cycleは止めず、失敗として示す', async () => {
  const { config, vault, memo, read, draft } = await fixture();
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
  await runCurrentDrafts(config, new Recorder(), { now: at(-8) });
  await memo('手順を書き終えた', 'hub', -0.5); await read();
  const broken = new Recorder(() => 'JSONではない'), result = await runCycle(config, broken);
  expect(result.currentDraft).toMatchObject({ ran: true, status: 'failed' });
  expect((await draft())!.lines[0]!.text).toContain('手順は半分まで');
  expect((await rebuildDashboard(config)) && await vault.read('HOME.md')).toContain('現在地の下書き（AI）を作れませんでした');
  expect(JSON.parse((await vault.read('90_system/run-status.json'))!).cycle.failures).toContainEqual({ part: 'current-draft' });
  expect((await runCycle(config, broken)).currentDraft).toBeUndefined();
  expect(broken.prompts).toHaveLength(1);
  // 実行中の回と、次に試せる日を過ぎた失敗は、作れなかったと示さない。
  const settings = { enabled: true, intervalDays: 7, timeoutSec: 90 }, attempt = (status: 'running' | 'failed') => ({ schema_version: 1 as const, attempt: { at: at(0).toISOString(), status, ...(status === 'running' ? { resumed: true as const } : {}) }, drafts: [] });
  expect(failedCurrentDraft(attempt('running'), settings, at(0.001))).toBeUndefined();
  expect(failedCurrentDraft(attempt('running'), settings, at(0.1))).toBeDefined();
  expect(failedCurrentDraft(attempt('failed'), settings, at(6))).toEqual({ at: at(0).toISOString(), nextAt: at(7).toISOString() });
  expect(failedCurrentDraft(attempt('failed'), settings, at(7))).toBeUndefined();
});

test('途中で止められた回は次に1回だけやり直し、それも止められたら次の間隔まで呼ばない', async () => {
  const { config, vault, memo, read, draft } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
  const stopped = (resumed: boolean) => vault.write(currentDraftsPath, JSON.stringify({ schema_version: 1, attempt: { at: at(0).toISOString(), status: 'running', ...(resumed ? { resumed: true } : {}) }, drafts: [] }));
  await stopped(true);
  expect(await runCurrentDrafts(config, llm, { now: at(0.1) })).toMatchObject({ ran: false });
  await stopped(false);
  // 別の処理が呼び出している間（整理のロックを持っている間）は、止められた回と取り違えない。
  await vault.withLock(() => expect(runCurrentDrafts(config, llm, { now: at(0.1) })).rejects.toThrow(), 'organize');
  expect(llm.prompts).toHaveLength(0);
  expect(await runCurrentDrafts(config, llm, { now: at(0.1) })).toMatchObject({ ran: true, status: 'done' });
  expect((await draft())!.lines).toHaveLength(1);
  expect(JSON.parse((await vault.read(currentDraftsPath))!).attempt).toEqual({ at: at(0.1).toISOString(), status: 'done' });
});

test('休止中のプロジェクト・資料のメモ・AIが書いたメモは渡さず、無効にすれば呼ばない', async () => {
  const { config, vault, memo, read } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('参考 https://example.com/a'); await memo('本を読み始めた', 'side'); await memo('本を半分読んだ', 'side');
  await read();
  await setProjectStatus(config, { projectId: 'side', status: 'paused', expectedHash: (await readProjectCatalog(vault)).find(p => p.id === 'side')!.hash, source: 'cli' });
  expect(await runCurrentDrafts(config, llm, { now: at(0) })).toMatchObject({ ran: false });
  await memo('手順は半分まで'); await read();
  expect(await runCurrentDrafts({ ...config, currentDraft: { enabled: false, intervalDays: 7, timeoutSec: 90 } }, llm, { now: at(0) })).toMatchObject({ ran: false });
  expect(await vault.read(currentDraftsPath)).toBeUndefined();
  expect(intakeFeatures(config).project_current_draft).toEqual({ enabled: true, interval_days: 7 });
});

test('NOWを作り直す前に止まっても、次の回に載せる。読めない記録はdoctorで示し、間隔の後に作り直す', async () => {
  const { config, vault, memo, read, draft } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
  await runCurrentDrafts(config, llm, { now: at(0) });
  const shown = await draft(), state = (await readCurrentDrafts(vault)).state!;
  await vault.write(currentDraftsPath, JSON.stringify({ ...state, rebuild: ['hub', 'gone'] }));
  const list = JSON.parse((await vault.read('90_system/now-items/hub.json'))!); delete list.current_draft; await vault.write('90_system/now-items/hub.json', JSON.stringify(list));
  expect(await runCurrentDrafts(config, llm, { now: at(1) })).toMatchObject({ ran: false });
  expect(await draft()).toEqual(shown); expect((await readCurrentDrafts(vault)).state).toEqual(state);
  await runCurrentDrafts({ ...config, currentDraft: { enabled: false, intervalDays: 7, timeoutSec: 90 } }, llm, { now: at(1) });
  expect(await draft()).toBeUndefined(); expect((await readCurrentDrafts(vault)).state).toMatchObject({ drafts: [], attempt: state.attempt });
  await vault.write(currentDraftsPath, '{');
  expect((await doctor(config)).issues.join()).toContain(currentDraftsPath);
  // 記録が壊れても消えても、間隔の途中では呼ばない。
  expect(await runCurrentDrafts(config, llm, { now: at(1) })).toMatchObject({ ran: false });
  await vault.remove(currentDraftsPath);
  // 同期の競合などで「呼び出し中」の古い記録が戻っても、途中で止められた回とは扱わない。
  await vault.write(currentDraftsPath, JSON.stringify({ schema_version: 1, attempt: { at: at(-0.1).toISOString(), status: 'running' }, drafts: [] }));
  expect(await runCurrentDrafts(config, llm, { now: at(1) })).toMatchObject({ ran: false });
  await vault.remove(currentDraftsPath);
  expect(await runCurrentDrafts(config, llm, { now: at(6.9) })).toMatchObject({ ran: false });
  expect(await runCurrentDrafts(config, llm, { now: at(7) })).toMatchObject({ ran: true, status: 'done' });
  expect(await draft()).toBeDefined(); expect(llm.prompts).toHaveLength(2);
});

test('秒のない日時・24時の日時のメモが最新でも、cycleを重ねて呼ぶのは1回で、下書きを載せる', async () => {
  for (const time of ['10:00+09:00', '24:00:00Z']) {
    const { config, vault, memo, draft } = await fixture(), llm = new Recorder();
    const occurredAt = addDays(todayIn(config), -3) + 'T' + time;
    await memo('手順を書き始めた', 'hub', -30);
    await capture(config, { source: 'file', kind: 'memo', project: 'hub', text: '手順は半分まで', occurredAt });
    for (let i = 0; i < 3; i++) await runCycle(config, llm);
    expect(llm.prompts).toHaveLength(1);
    expect((await readCurrentDrafts(vault)).state).toMatchObject({ attempt: { status: 'done' }, drafts: [{ project_id: 'hub', until: new Date(occurredAt).toISOString() }] });
    expect((await draft())!.lines[0]!.text).toContain('手順は半分まで');
    expect((await doctor(config)).issues).toEqual([]);
  }
});

test('「読まなくてよい」とした作業要約は待たず、本人が資料から外したメモは渡し、加えたメモは渡さない', async () => {
  const { config, memo, read } = await fixture(), llm = new Recorder(), decidedAt = new Date().toISOString();
  const link = await memo('手順の参考 https://example.com/a', 'hub', -2), kept = await memo('手順の言い回しの例', 'hub', -1.5);
  await memo('手順は半分まで'); await read();
  await setReferenceMark(config, { inputId: link, action: 'remove', title: null, decidedAt, source: 'cli' });
  await setReferenceMark(config, { inputId: kept, action: 'add', title: null, decidedAt, source: 'cli' });
  const summary = (await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at(-3).toISOString(), text: '## 現在地\n- [確認済み] 準備中' })).inputId;
  expect(await runCurrentDrafts(config, llm, { now: at(0) })).toMatchObject({ ran: false });
  await setOrganizeSkip(config, { inputId: summary, action: 'skip', source: 'cli' });
  expect(await runCurrentDrafts(config, llm, { now: at(0) })).toMatchObject({ ran: true, status: 'done' });
  expect(llm.prompts[0]).toContain('手順の参考'); expect(llm.prompts[0]).not.toContain('言い回しの例');
});

test('記録のファイルを開けなくても、cycleとNOW・HOMEの生成は止めず、モデルも呼ばない', async () => {
  const { config, vault, memo, read, now: text } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
  await mkdir(join(config.vaultPath, currentDraftsPath), { recursive: true });
  const result = await runCycle(config, llm);
  expect(result.currentDraft).toHaveProperty('error'); expect(result.dashboard).toBeDefined(); expect(llm.prompts).toHaveLength(0);
  const added = await memo('手順を書き終えた'); await read();
  expect(await text()).toContain(added);
  expect((await doctor(config)).issues.join()).toContain(currentDraftsPath);
  expect(await vault.read('HOME.md')).toBeDefined();
});

test('根拠のない行・別のプロジェクトのメモを指した行・根拠にない数字・長すぎる行を捨てる', () => {
  const memo = (n: number, text: string) => ({ inputId: `IN-${'0'.repeat(25)}${n}`, latestId: `IN-${'0'.repeat(25)}${n}`, date: '2026-12-20', text }), rest = { until: '2026-12-20T00:00:00Z', basis: '0'.repeat(64) };
  const target = (id: string, memos: ReturnType<typeof memo>[]) => ({ project: { id, title: id }, memos, ...rest }) as unknown as DraftTarget;
  const targets = [target('hub', [memo(1, '3章まで書いた')]), target('side', [memo(2, '5冊選んだ')])];
  const lines = [{ text: '- ３章まで書けている', refs: ['m1'] }, { text: '根拠なし', refs: [] }, { text: '5冊選んだ', refs: ['m2'] }, { text: '4章まで書けている', refs: ['m1'] }, { text: 'あ'.repeat(101), refs: ['m1'] }, { text: '12月20日に書いた', refs: ['m1'] }, { text: '残り12章', refs: ['m1'] }];
  const drafts = currentDraftsFrom(JSON.stringify({ projects: [{ ref: 'p1', lines }, { ref: 'p2', lines: [] }] }), targets, '2026-12-30T00:00:00Z', '2026-12-30');
  expect(drafts.map(d => [d.project_id, d.lines.map(l => l.text)])).toEqual([['hub', ['３章まで書けている', '12月20日に書いた']], ['side', []]]);
  // 答えのないプロジェクトと、書いた行をすべて捨てたプロジェクトは、前の下書きを残すために返さない。
  expect(currentDraftsFrom(JSON.stringify({ projects: [{ ref: 'p1', lines: [{ text: '4章まで', refs: ['m1'] }] }] }), targets, '2026-12-30T00:00:00Z', '2026-12-30')).toEqual([]);
  expect(() => currentDraftsFrom('{}', targets, '2026-12-30T00:00:00Z', '2026-12-30')).toThrow('形式が不正');
});

test('NOW.mdを手で直したプロジェクトでも、もとのメモを話ごとに分けると、そのメモの下書きの行をすぐに下げる', async () => {
  const { config, vault, memo, read, draft, now: text } = await fixture(), path = '10_projects/hub/NOW.md';
  await memo('手順を書き始めた', 'hub', -3); await read();
  await vault.write(path, (await text()).replace('# 現在地', '# 現在地（手で直した）'));
  // プロジェクトを指定せず、AIが関連付けたメモ。項目は読み取られず、下書きのもとにだけなる。
  const body = '集約ツールは半分まで書けた\n\n棚が届いた';
  const { inputId } = await capture(config, { source: 'file', kind: 'memo', text: body, occurredAt: at(-1).toISOString() });
  await read(); await runCurrentDrafts(config, new Recorder(), { now: at(0) });
  expect((await draft())!.lines.flatMap(l => l.input_ids)).toContain(inputId);
  expect((await readNowItems(vault, 'hub'))!.items.map(i => i.input_id)).not.toContain(inputId);
  await setMemoSplit(config, { action: 'split', inputId, textInputId: inputId, textHash: hash(body), parts: [{ start: 0, end: 13 }, { start: 15, end: body.length }], source: 'cli', sourceEventId: 's' });
  expect(await draft()).toBeUndefined();
});

test('記録が消えた・読めないときは、有効でも無効にしていても、前に載せた下書きをモデルを呼ばずに下げる', async () => {
  for (const enabled of [true, false]) for (const broken of [true, false]) {
    const { config, vault, memo, read, draft, now: text } = await fixture(), llm = new Recorder();
    await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
    await runCurrentDrafts(config, llm, { now: at(0) }); expect(await draft()).toBeDefined();
    if (broken) await vault.write(currentDraftsPath, '{'); else await vault.remove(currentDraftsPath);
    expect(await runCurrentDrafts({ ...config, currentDraft: { enabled, intervalDays: 7, timeoutSec: 90 } }, llm, { now: at(1) })).toMatchObject({ ran: false });
    expect(await draft()).toBeUndefined(); expect(await text()).not.toContain('現在地の下書き'); expect(llm.prompts).toHaveLength(1);
  }
});

test('日時を記録の形で書けないメモがあっても、そのメモだけを渡さず、下書きを作る', async () => {
  const { config, memo, read, draft } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('手順は半分まで');
  await capture(config, { source: 'file', kind: 'memo', project: 'hub', text: '遠い先の話', occurredAt: '9999-12-31T24:00:00Z' }); await read();
  expect(await runCurrentDrafts(config, llm, { now: at(0) })).toMatchObject({ ran: true, status: 'done', drafted: 1 });
  expect(llm.prompts[0]).not.toContain('遠い先の話'); expect(await draft()).toBeDefined();
});
