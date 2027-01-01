import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { runCycle } from '../src/cycle.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { buildDigest } from '../src/digest.js';
import { buildHistory } from '../src/history.js';
import { doctor } from '../src/doctor.js';
import { context, resume } from '../src/retrieve.js';
import { mergeProjects, unmergeProject } from '../src/project-merges.js';
import { readNowItems } from '../src/item-resolutions.js';
import { todayIn } from '../src/item-schedules.js';
import { setProjectStatus } from '../src/project-status.js';
import { effectiveProjectCurrent, parseProjectCurrent, projectCurrentStale, readProjectCurrents, setProjectCurrent } from '../src/project-current.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import type { HubConfig, LlmClient } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

const DAY = 86_400_000, ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const section = (text: string, title: string) => { const i = text.indexOf(`# ${title}`), j = text.indexOf('\n# ', i + 1); return text.slice(i, j < 0 ? undefined : j); };
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'side', title: '読書会' });
  const write = (text: string, base: string | null = null, at = new Date().toISOString(), projectId = 'hub') => setProjectCurrent(config, { projectId, base, text, writtenAt: at, source: 'cli' });
  const summary = async (at: string, project = 'hub') => { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project, occurredAt: at, text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n- 名前が決まっていない' }); await organize(config, new MockLlm()); };
  const on = (iso: string) => todayIn(config, new Date(iso));
  return { config, vault, write, summary, on, now: async (id = 'hub') => (await vault.read(`10_projects/${id}/NOW.md`))! };
}
const hashOf = async (config: HubConfig, vault: Awaited<ReturnType<typeof fixture>>['vault'], id: string) => (await readProjectCatalog(vault)).find(p => p.id === id)!.hash;

test('作業要約がなくても、受付ファイルで書いた現在地が日付付きでNOWに載り、モデルは呼ばない', async () => {
  const { config, vault, now, on } = await fixture(), at = ago(1);
  await packet(config, { operation: 'project-current', source: 'flutter-mac', project_id: 'hub', base: null, occurred_at: at, confirmed: true }, '- 原稿は半分まで\n\n  表紙は依頼中  ');
  let calls = 0;
  await runCycle(config, { complete: async () => { calls++; throw new Error('呼ばない'); } });
  expect(calls).toBe(0);
  const { records } = await readProjectCurrents(vault);
  expect(records).toMatchObject([{ project_id: 'hub', lines: ['原稿は半分まで', '表紙は依頼中'], base: null, written_at: at, source: 'flutter-mac' }]);
  expect((await readIntakeReceipts(config))[0]!.result).toEqual({ projectId: 'hub', currentId: records[0]!.id, cleared: false, deduped: false });
  expect(section(await now(), '現在地')).toBe(`# 現在地\n- 本人が書いた（${on(at)}）: 原稿は半分まで\n- 本人が書いた（${on(at)}）: 表紙は依頼中\n`);
  // 次の一手・未解決は変えない。
  expect((await readNowItems(vault, 'hub'))!).toMatchObject({ items: [], current: { id: records[0]!.id, lines: ['原稿は半分まで', '表紙は依頼中'], written_at: at } });
  for (const text of [await resume(config, 'hub'), await context(config, 'hub')]) expect(text).toContain(`本人が書いた（${on(at)}）: 原稿は半分まで`);
  expect((await doctor(config)).issues).toEqual([]);
});

test('本人の現在地を先頭に固定し、それより新しい作業要約だけを後ろに並べる', async () => {
  const { config, write, summary, now } = await fixture();
  await summary(ago(5));
  const first = await write('感想を待っている', null, ago(3));
  let text = section(await now(), '現在地');
  expect(text).toContain('感想を待っている');
  expect(text).not.toContain('試作が動いた');
  expect(await buildHistory(config, 'hub')).toContain('試作が動いた');
  await summary(ago(1));
  text = section(await now(), '現在地');
  expect(text).toMatch(/感想を待っている[\s\S]*その後の報告.*試作が動いた/);
  await write('配り方を決める', first.currentId);
  text = section(await now(), '現在地');
  expect(text).toContain('配り方を決める');
  expect(text).not.toContain('試作が動いた');
  expect(text).not.toContain('感想を待っている');
});

test('書き直し・下げたことが経緯に残り、手動領域と整理用のモデルへ渡す内容は変わらない', async () => {
  const { config, vault, write, now } = await fixture(), at = ago(2);
  const first = await write('試作を3人に見せた', null, at);
  await vault.write('10_projects/hub/NOW.md', (await now()).replace(/（手動領域:[^\n]*）/, '手で書いたメモ'));
  const second = await write('感想を待っている\n次は配り方', first.currentId);
  expect(await now()).toContain('手で書いたメモ');
  await write('', second.currentId);
  expect(section(await now(), '現在地')).toContain('不明');
  expect((await readNowItems(vault, 'hub'))!.current).toBeUndefined();
  const history = await buildHistory(config, 'hub');
  expect(history).toContain(`本人が現在地を書いた: 試作を3人に見せた（${first.currentId}）`);
  expect(history).toContain(`本人が現在地を書き直した: 感想を待っている / 次は配り方（${second.currentId}）`);
  expect(history).toContain('本人が書いた現在地を下げた');
  await write('秘密にしたい現在地', null);
  const prompts: string[] = [], inner = new MockLlm();
  const llm: LlmClient = { complete: async (prompt, opts) => { prompts.push(prompt); return inner.complete(prompt, opts); } };
  await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: new Date().toISOString(), text: '今日の話' });
  await organize(config, llm);
  expect(prompts.length).toBeGreaterThan(0);
  expect(prompts.join('\n')).not.toContain('秘密にしたい現在地');
});

test('古い表示からの依頼は断り、望んだ状態に既になっている依頼は受け付け、同じ受付IDの再送では増えない', async () => {
  const { config, vault, write } = await fixture();
  const first = await write('一', null, ago(1));
  await expect(write('二', null)).rejects.toThrow('別の端末などで書き直されています');
  await expect(write('一', first.currentId, ago(1))).rejects.toThrow('同じ日に書いたものと同じ');
  await expect(write('', null, undefined, 'side')).rejects.toThrow('下げる現在地はありません');
  const request = { projectId: 'hub', base: first.currentId, text: '二', writtenAt: new Date().toISOString(), source: 'flutter-mac', sourceEventId: 'REQ-1' };
  const second = await setProjectCurrent(config, request);
  expect(await setProjectCurrent(config, request)).toEqual({ ...second, deduped: true });
  // 別の端末が同じ文を同じ日に書いた依頼は、記録を増やさずに受け付ける。
  expect(await setProjectCurrent(config, { ...request, sourceEventId: 'REQ-2' })).toEqual({ ...second, deduped: true });
  await expect(setProjectCurrent(config, { ...request, text: '三' })).rejects.toThrow('同じ受付ID');
  expect((await readProjectCurrents(vault)).records.map(r => r.lines)).toEqual([['一'], ['二']]);
  // 日を改めた同じ文は「今もこのとおり」として書き直す。
  const later = await fixture(), old = await later.write('変わらない', null, ago(20)), again = await later.write('変わらない', old.currentId);
  expect(again.currentId).not.toBe(old.currentId);

  await packet(config, { operation: 'project-current', project_id: 'hub', base: first.currentId, confirmed: true }, '古い画面から');
  await packet(config, { operation: 'project-current', project_id: 'hub', base: second.currentId, confirmed: true }, '一\n二\n三\n四');
  const run = await ingest(config);
  expect(run.accepted).toBe(0);
  expect((await readProjectCurrents(vault)).records).toHaveLength(2);
  const errors = await Promise.all((await vault.files('90_system/intake-errors')).map(async p => JSON.parse((await vault.read(p))!)));
  expect(errors.map(e => e.reason).filter(Boolean)).toEqual([{ code: 'project-change-refused', cause: 'changed' }]);
});

test('書いた後に記録が増えて14日以上たつと、resumeで今と違うことがあると示す', async () => {
  const { config, write, on } = await fixture(), at = ago(20);
  const { currentId } = await write('試作中', null, at);
  expect(await resume(config, 'hub')).not.toContain('注意: 本人が書いた現在地');
  await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: ago(3), text: '3人に見せた' });
  await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: ago(2), text: '感想をまとめる' });
  expect(await resume(config, 'hub')).toContain(`注意: 本人が書いた現在地（${on(at)}）の後に、記録が1件あります。`);
  await write('感想を待っている', currentId, ago(5));
  expect(await resume(config, 'hub')).not.toContain('注意: 本人が書いた現在地');
  expect([projectCurrentStale('2026-12-13', '2026-12-27', 1), projectCurrentStale('2026-12-14', '2026-12-27', 1), projectCurrentStale('2026-12-01', '2026-12-27', 0)]).toEqual([true, false, false]);
});

test('統合すると両方の記録を書いた順に読み、取り消すとそれぞれの現在地に戻る', async () => {
  const { config, vault, write, now } = await fixture();
  await write('統合先の現在地', null, ago(3));
  await write('統合元の現在地', null, ago(2), 'side');
  await mergeProjects(config, { fromId: 'side', intoId: 'hub', fromHash: await hashOf(config, vault, 'side'), intoHash: await hashOf(config, vault, 'hub'), source: 'cli' });
  expect(section(await now(), '現在地')).toContain('統合元の現在地');
  const { records } = await readProjectCurrents(vault);
  await expect(write('書けない', records[1]!.id, undefined, 'side')).rejects.toThrow('統合');
  const merged = await write('まとめた現在地', records[1]!.id);
  expect(section(await now(), '現在地')).toContain('まとめた現在地');
  await unmergeProject(config, { fromId: 'side', intoId: 'hub', fromHash: await hashOf(config, vault, 'side'), intoHash: await hashOf(config, vault, 'hub'), source: 'cli' });
  expect(section(await now('side'), '現在地')).toContain('統合元の現在地');
  expect((await readNowItems(vault, 'hub'))!.current!.id).toBe(merged.currentId);
});

test('統合先の経緯の「いま残っているもの」は、統合元で書いた新しい現在地を示し、続けて書くと書き直しになる', async () => {
  const { config, vault, write } = await fixture();
  await write('統合先の古い文', null, ago(3));
  await write('統合元の新しい文', null, ago(2), 'side');
  await mergeProjects(config, { fromId: 'side', intoId: 'hub', fromHash: await hashOf(config, vault, 'side'), intoHash: await hashOf(config, vault, 'hub'), source: 'cli' });
  await setProjectStatus(config, { projectId: 'hub', status: 'done', expectedHash: await hashOf(config, vault, 'hub'), source: 'cli' });
  const left = async () => { const text = await buildHistory(config, 'hub'); return text.slice(text.indexOf('いま残っているもの')); };
  expect(await left()).toContain('統合元の新しい文');
  expect(await left()).not.toContain('統合先の古い文');
  const { records } = await readProjectCurrents(vault);
  await write('まとめた現在地', records[1]!.id);
  expect(await left()).toContain('まとめた現在地');
  expect(await buildHistory(config, 'hub')).toContain('本人が現在地を書き直した: まとめた現在地');
});

test('NOWを作り直す前に止まっても、次のcycleで載る。ふりかえりにも載り、壊れた記録はdoctorが示す', async () => {
  const { config, vault, write, now } = await fixture();
  const { currentId } = await write('一', null, ago(1));
  const [record] = (await readProjectCurrents(vault)).records, id = `PCU-${'7'.repeat(26)}`;
  await vault.create(`90_system/project-currents/${id}.json`, JSON.stringify({ ...record, id, lines: ['二'], base: currentId, created_at: new Date().toISOString() }));
  expect(section(await now(), '現在地')).toContain('一');
  await runCycle(config, new MockLlm());
  expect(section(await now(), '現在地')).toContain('二');
  expect(await buildDigest(config)).toContain('- 本人が書いた現在地（');
  await vault.create(`90_system/project-currents/PCU-${'8'.repeat(26)}.json`, '{}');
  const { records, problems } = await readProjectCurrents(vault);
  expect(problems).toHaveLength(1);
  expect(effectiveProjectCurrent(records, [], 'hub')!.id).toBe(id);
  expect(JSON.stringify(await doctor(config))).toContain('本人が書いた現在地の記録が不正です');
  await runCycle(config, new MockLlm());
  expect((await vault.read('HOME.md'))!).toContain('本人が書いた現在地の記録が不正です');
});

test('行の分け方と上限', () => {
  expect(parseProjectCurrent('・ 一\r\n\t二\n\n')).toEqual(['一', '二']);
  expect(parseProjectCurrent(' \n')).toEqual([]);
  expect(() => parseProjectCurrent('一\n二\n三\n四')).toThrow('3行以内');
  expect(() => parseProjectCurrent('あ'.repeat(101))).toThrow('100文字以内');
  expect(() => parseProjectCurrent('向き\u202eです')).toThrow('使えない文字');
});
