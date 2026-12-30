import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import { setProjectStatus } from '../src/project-status.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { runCycle } from '../src/cycle.js';
import { doctor } from '../src/doctor.js';
import { buildHistory } from '../src/history.js';
import { resume } from '../src/retrieve.js';
import { readNowItems } from '../src/item-resolutions.js';
import { intakeFeatures } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { setProjectCurrent } from '../src/project-current.js';
import { currentDraftsFrom, currentDraftsPath, readCurrentDrafts, runCurrentDrafts, type DraftTarget } from '../src/current-drafts.js';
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
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'side', occurredAt: new Date().toISOString(), text: '## 現在地\n- [確認済み] 読み終えた' }); await read();
  expect(await draft('side')).toBeUndefined();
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

test('NOWを作り直す前に止まっても、次の回に載せる。読めない記録はdoctorで示して作り直す', async () => {
  const { config, vault, memo, read, draft } = await fixture(), llm = new Recorder();
  await memo('手順を書き始めた'); await memo('手順は半分まで'); await read();
  await runCurrentDrafts(config, llm, { now: at(0) });
  const shown = await draft(), state = (await readCurrentDrafts(vault)).state!;
  await vault.write(currentDraftsPath, JSON.stringify({ ...state, rebuild: ['hub', 'gone'] }));
  const list = JSON.parse((await vault.read('90_system/now-items/hub.json'))!); delete list.current_draft; await vault.write('90_system/now-items/hub.json', JSON.stringify(list));
  expect(await runCurrentDrafts(config, llm, { now: at(1) })).toMatchObject({ ran: false });
  expect(await draft()).toEqual(shown); expect((await readCurrentDrafts(vault)).state).toEqual(state);
  await vault.write(currentDraftsPath, '{');
  expect((await doctor(config)).issues.join()).toContain(currentDraftsPath);
  expect(await runCurrentDrafts(config, llm, { now: at(1) })).toMatchObject({ ran: true });
});

test('根拠のない行・別のプロジェクトのメモを指した行・根拠にない数字・長すぎる行を捨てる', () => {
  const memo = (n: number, text: string) => ({ inputId: `IN-${'0'.repeat(25)}${n}`, latestId: `IN-${'0'.repeat(25)}${n}`, date: '2026-12-20', text });
  const target = (id: string, memos: ReturnType<typeof memo>[]) => ({ project: { id, title: id }, memos }) as unknown as DraftTarget;
  const targets = [target('hub', [memo(1, '3章まで書いた')]), target('side', [memo(2, '5冊選んだ')])];
  const lines = [{ text: '- ３章まで書けている', refs: ['m1'] }, { text: '根拠なし', refs: [] }, { text: '5冊選んだ', refs: ['m2'] }, { text: '4章まで書けている', refs: ['m1'] }, { text: 'あ'.repeat(101), refs: ['m1'] }, { text: '12月20日に書いた', refs: ['m1'] }];
  const drafts = currentDraftsFrom(JSON.stringify({ projects: [{ ref: 'p1', lines }] }), targets, '2026-12-30T00:00:00Z', '2026-12-30');
  expect(drafts.map(d => [d.project_id, d.lines.map(l => l.text)])).toEqual([['hub', ['３章まで書けている', '12月20日に書いた']], ['side', []]]);
  expect(() => currentDraftsFrom('{}', targets, '2026-12-30T00:00:00Z', '2026-12-30')).toThrow('形式が不正');
});
