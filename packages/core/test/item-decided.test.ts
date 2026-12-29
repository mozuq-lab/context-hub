import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { doctor } from '../src/doctor.js';
import { readItemResolutions, readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import { DECIDED_CHARS, readItemOptions, setItemOptions } from '../src/item-options.js';
import { decisionCheckRowText } from '../src/dashboard/decision-check-section.js';
import { answerDecisionCheck, readDecisionChecks, readDueDecisionChecks } from '../src/item-decision-checks.js';
import { decisionText, readProjectDecisions, repeatText, setDecisionMark } from '../src/decisions.js';
import { itemDetail } from '../src/item-detail.js';
import { buildHistory } from '../src/history.js';
import { periodView } from '../src/period-review.js';
import { find } from '../src/retrieve.js';
import { mergeProjects } from '../src/project-merges.js';
import { hash } from '../src/storage.js';
import type { HubConfig } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const choices = [{ label: 'ストアで配る' }, { label: '直接渡す', pros: 'すぐ渡せる' }];
let day = 0;
async function report(config: HubConfig, ...open: string[]) {
  const at = new Date(Date.parse('2026-10-01T00:00:00Z') + ++day * 86_400_000).toISOString();
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at, receivedAt: at, text: `## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n${open.map(t => `- ${t}`).join('\n')}` });
  await organize(config, new MockLlm());
}
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await report(config, '配布方法が決まっていない', '名前が決まっていない');
  const item = async (text: string) => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === text)!;
  return { config, vault, item, open: await item('配布方法が決まっていない'), next: await item('説明を書く') };
}
const decide = (config: HubConfig, itemKey: string, decided: string, extra: { reason?: string; checkOn?: string; sourceEventId?: string; projectId?: string } = {}) => {
  const { reason, projectId = 'hub', ...rest } = extra;
  return setItemResolution(config, { projectId, itemKey, action: 'resolve', decision: { decided, ...(reason !== undefined ? { reason } : {}) }, source: 'flutter', ...rest });
};

test('選択肢のない未解決でも、決めたことと理由を書いて解決にでき、経緯・詳細・決めたことの一覧・検索に残る', async () => {
  const { config, vault, open } = await fixture();
  const { resolutionId } = await decide(config, open.key, 'ストアには出さず、知り合いにだけ渡す', { reason: '感想を先に聞きたい' });
  // 解決の記録1つに残す（選択肢の記録は作らない）。
  expect((await readItemResolutions(vault)).find(r => r.id === resolutionId)!.decided).toEqual({ text: 'ストアには出さず、知り合いにだけ渡す', reason: '感想を先に聞きたい' });
  expect((await readItemOptions(vault)).records).toEqual([]);
  const label = '「ストアには出さず、知り合いにだけ渡す」にした（理由: 感想を先に聞きたい）';
  expect((await itemDetail(config, 'hub', open.key)).history.at(-1)!.label).toBe(`解決にした：${label}`);
  expect(await buildHistory(config, 'hub')).toContain(label);
  const list = await readProjectDecisions(config, vault, 'hub');
  expect(list.current).toMatchObject([{ resolution_id: resolutionId, chosen: 'ストアには出さず、知り合いにだけ渡す', reason: '感想を先に聞きたい' }]);
  expect(list.current[0]).not.toHaveProperty('passed');
  expect(list.plain).toEqual([]);
  expect(await find(config, '知り合い 感想', { kinds: ['done'] })).toContain(label);

  // 決めたことと理由は、NOWにも、外へ渡す資料にも載せない。
  expect(await vault.read('10_projects/hub/NOW.md')).not.toContain('知り合い');
  expect((await itemDetail(config, 'hub', open.key, { personal: false })).history.at(-1)!.label).toBe('解決にした：決めたことを書いた');
  expect(await find(config, '知り合い', { kinds: ['done'], personal: false })).not.toContain('感想を先に聞きたい');
  expect(decisionText(list.current[0]!, false)).not.toContain('知り合い');
  expect((await doctor(config)).issues).toEqual([]);
});

test('選択肢を並べた未解決に別のことを書いて決めると、並んでいた選択肢が見送った案に残り、戻すと選択肢が戻る', async () => {
  const { config, vault, open, item } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  await decide(config, open.key, '来年まで待つ');
  expect((await readProjectDecisions(config, vault, 'hub')).current[0]).toMatchObject({ chosen: '来年まで待つ', passed: ['ストアで配る', '直接渡す'] });
  expect((await itemDetail(config, 'hub', open.key)).history.at(-1)!.label).toBe('解決にした：「来年まで待つ」にした。見送った案: ストアで配る・直接渡す');
  await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'reopen', source: 'cli' });
  expect((await item(open.text)).options!.list).toEqual(choices);
  // 選択肢と同じ名前を書いたときは、その選択肢を見送った案に数えない。決め直すと、前の結論は後ろに残る。
  await decide(config, open.key, '直接渡す');
  const list = await readProjectDecisions(config, vault, 'hub');
  expect(list.current).toMatchObject([{ chosen: '直接渡す', passed: ['ストアで配る'] }]);
  expect(list.redecided).toMatchObject([{ chosen: '来年まで待つ' }]);
});

test('決めたことを書けるのはプロジェクトの未解決を解決にするときだけで、1行100文字まで', async () => {
  const { config, open, next } = await fixture();
  const refused = '「未解決」を解決にするときだけ';
  await expect(decide(config, next.key, '書く')).rejects.toThrow(refused);
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'exclude', reason: 'outdated', decision: { decided: '書く' }, source: 'cli' })).rejects.toThrow(refused);
  await expect(decide(config, next.key, '直す', { projectId: UNASSIGNED_SCOPE })).rejects.toThrow(refused);
  for (const bad of ['', ' 前の空白', '2行\nです', 'あ'.repeat(DECIDED_CHARS + 1)]) await expect(decide(config, open.key, bad)).rejects.toThrow();
  await decide(config, open.key, 'あ'.repeat(DECIDED_CHARS));
});

test('同じ受付IDの再送は同じ結果を返し、決めたこと・理由が違う再送は断る', async () => {
  const { config, vault, open } = await fixture();
  const first = await decide(config, open.key, '直接渡す', { reason: '早い', sourceEventId: 'REQ-1' });
  expect(await decide(config, open.key, '直接渡す', { reason: '早い', sourceEventId: 'REQ-1' })).toEqual({ ...first, deduped: true });
  await expect(decide(config, open.key, 'ストアで配る', { reason: '早い', sourceEventId: 'REQ-1' })).rejects.toThrow('別の解決報告');
  await expect(decide(config, open.key, '直接渡す', { sourceEventId: 'REQ-1' })).rejects.toThrow('別の解決報告');
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', source: 'flutter', sourceEventId: 'REQ-1' })).rejects.toThrow('別の解決報告');
  expect((await readItemResolutions(vault)).filter(r => r.item_key === open.key)).toHaveLength(1);
});

test('答え合わせの日も一緒に付けられ、HOMEと経緯に書いた決めたことを示す', async () => {
  const { config, vault, open } = await fixture();
  const today = todayIn(config.timezone), checkOn = addDays(today, 30);
  const { resolutionId } = await decide(config, open.key, '知り合いにだけ渡す', { checkOn });
  const { due } = await readDueDecisionChecks(config, vault, new Date(`${checkOn}T12:00:00+09:00`));
  expect(due).toMatchObject([{ resolution: resolutionId, chosen: '知り合いにだけ渡す' }]);
  expect(decisionCheckRowText(due[0]!, checkOn)).toContain('「知り合いにだけ渡す」にした');
  await answerDecisionCheck(config, { projectId: 'hub', itemKey: open.key, resolutionId, outcome: 'good', source: 'cli' });
  expect((await readDecisionChecks(vault)).records.at(-1)).toMatchObject({ outcome: 'good' });
  expect(await buildHistory(config, 'hub')).toContain('答え合わせ: 「知り合いにだけ渡す」にした → 0日後: よかった');
});

test('答え合わせの日の記録を書いた後に止まっても、同じ受付IDの再送で同じIDの解決の記録に決めたことを残す', async () => {
  const { config, vault, open } = await fixture();
  const checkOn = addDays(todayIn(config.timezone), 30), send = () => decide(config, open.key, '知り合いにだけ渡す', { reason: '感想を先に聞きたい', checkOn, sourceEventId: 'REQ-9' });
  const first = await send();
  // 解決の記録を書く前に止まった状態を作る。
  await vault.withLock(() => vault.remove(`90_system/item-resolutions/${first.resolutionId}.json`));
  expect(await send()).toMatchObject({ resolutionId: first.resolutionId, deduped: false });
  expect((await readItemResolutions(vault)).find(r => r.id === first.resolutionId)!.decided).toEqual({ text: '知り合いにだけ渡す', reason: '感想を先に聞きたい' });
  expect((await readDecisionChecks(vault)).records).toHaveLength(1);
  // 月と年のふりかえりにも、決めたことと理由が載る。
  const month = await periodView(config, todayIn(config.timezone).slice(0, 7));
  expect(month.decisions).toMatchObject([{ chosen: '知り合いにだけ渡す', reason: '感想を先に聞きたい' }]);
});

test('似た未解決が出たら書いた決めたことを示し、書いて決め直した後の「前の結論のまま」は断る', async () => {
  const { config, vault, open, item } = await fixture();
  const { resolutionId } = await decide(config, open.key, '知り合いにだけ渡す');
  await report(config, '配布方法がまだ決まっていない');
  const again = await item('配布方法がまだ決まっていない'), { repeats } = await readProjectDecisions(config, vault, 'hub');
  expect(repeats).toMatchObject([{ item_key: again.key, state: 'new' }]);
  expect(repeatText(repeats[0]!, todayIn(config.timezone), true)).toContain('前に決めています: 「知り合いにだけ渡す」');
  await setDecisionMark(config, { projectId: 'hub', resolutionId, itemKey: again.key, action: 'revisit', source: 'cli' });
  await decide(config, again.key, '誰にでも渡す');
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId, itemKey: again.key, action: 'keep', source: 'cli' })).rejects.toThrow('既に解決済み');
  const list = await readProjectDecisions(config, vault, 'hub');
  expect(list.current).toMatchObject([{ chosen: '誰にでも渡す' }]);
  expect(list.redecided).toMatchObject([{ chosen: '知り合いにだけ渡す' }]);
});

test('統合すると、書いた決めたことも統合先の決めたことに並ぶ', async () => {
  const { config, vault, open } = await fixture();
  await decide(config, open.key, '知り合いにだけ渡す', { reason: '感想を先に聞きたい' });
  await addProject(config, { id: 'ops', title: '運用' });
  const projectHash = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  await mergeProjects(config, { fromId: 'hub', intoId: 'ops', fromHash: await projectHash('hub'), intoHash: await projectHash('ops'), source: 'cli' });
  expect((await readProjectDecisions(config, vault, 'ops')).current).toMatchObject([{ chosen: '知り合いにだけ渡す', reason: '感想を先に聞きたい' }]);
  expect(await buildHistory(config, 'ops')).toContain('「知り合いにだけ渡す」にした');
});

test('受付から決めたことを書いて解決にでき、選択肢と一緒・解決以外・次の一手への依頼は受け付けない', async () => {
  const { config, vault, open, next } = await fixture();
  let serial = 0, last = '';
  const request = async (fields: Record<string, unknown>) => { last = (await packet(config, { request_id: `REQ-${'W'.repeat(28)}${String(++serial).padStart(4, '0')}`, source: 'flutter', operation: 'item-resolution', project_id: 'hub', action: 'resolve', confirmed: true, ...fields }, '')).path; return (await ingest(config)).accepted; };
  expect(await request({ item_key: open.key, chosen: '直接渡す', decided: '直接渡す' })).toBe(0);
  expect(await request({ item_key: open.key, action: 'exclude', reason: 'outdated', decided: '直接渡す' })).toBe(0);
  expect(await request({ item_key: open.key, decided: '2行\nです' })).toBe(0);
  expect(await request({ item_key: next.key, decided: '書く' })).toBe(0);
  expect(JSON.parse((await vault.read(`90_system/intake-errors/${hash(last)}.json`))!).reason).toEqual({ code: 'options-refused', cause: 'decided-target' });
  expect(await request({ item_key: open.key, decided: '知り合いにだけ渡す', decision_reason: '感想を先に聞きたい' })).toBe(1);
  const { resolutionId } = (await readIntakeReceipts(config)).find(r => r.operation === 'item-resolution')!.result as { resolutionId: string };
  expect((await readItemResolutions(vault)).find(r => r.id === resolutionId)!.decided).toEqual({ text: '知り合いにだけ渡す', reason: '感想を先に聞きたい' });
});
