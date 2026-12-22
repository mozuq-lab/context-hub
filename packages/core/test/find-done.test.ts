import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { mergeProjects } from '../src/project-merges.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { hash } from '../src/storage.js';
import { readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { completeOccurrence, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemOptions } from '../src/item-options.js';
import { find } from '../src/retrieve.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const ids = (output: string) => [...output.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]);
const block = (output: string, id: string) => output.split('\n\n').find(b => b.startsWith(`- [${id}](`));

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'tool', title: '集約ツールの試作' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z',
    text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 見積書を返す\n- [確認済み] 名前を決める\n- [確認済み] バックアップを確かめる\n## 未解決\n- 見積の形式をどうするか' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'tool', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z',
    text: '## 現在地\n- [確認済み] 試作を始めた\n## 次の一手\n- [確認済み] 見積書の雛形を作る' });
  const action = await capture(config, { source: 'cli', kind: 'action', occurredAt: '2026-11-01T00:00:00Z', receivedAt: '2026-11-01T00:00:00Z', text: '見積書を印刷する' });
  await organize(config, new MockLlm());
  const items = async (scope: string) => (await readNowItems(vault, scope))!.items;
  const key = async (scope: string, text: string) => (await items(scope)).find(i => i.text === text)!.key;
  return { config, vault, action, items, key };
}

test('片付けた項目を種類doneで探せ、外した・戻したものは出さず、戻してから片付け直したものは最後の記録だけを出す', async () => {
  const { config, action, key } = await fixture();
  const quote = await key('hub', '見積書を返す'), name = await key('hub', '名前を決める');
  // 片付ける前は出ない。
  expect(await find(config, '見積書', { kinds: ['done'] })).toBe('見つかりません');
  const first = await setItemResolution(config, { projectId: 'hub', itemKey: quote, action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: name, action: 'exclude', reason: 'outdated', source: 'cli' });
  await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: await key(UNASSIGNED_SCOPE, '見積書を印刷する'), action: 'resolve', source: 'cli' });
  let output = await find(config, '見積書', { kinds: ['done'] });
  expect(ids(output)).toHaveLength(2);
  const shown = block(output, first.resolutionId)!;
  expect(shown).toContain('(10_projects/hub/HISTORY.md)');
  expect(shown).toContain('完了にした次の一手: 見積書を返す');
  expect(shown).toContain(`項目の詳細: ctx item show hub ${quote}`);
  expect(shown).toContain('本人の報告（cli）');
  // プロジェクト未定の行動は元のメモへつなぐ。
  expect(output).toContain('完了にした行動: 見積書を印刷する');
  expect(output).toContain(`[${action.inputId}](`);
  // 誤りとして外した項目は出さない。
  expect(await find(config, '名前', { kinds: ['done'] })).toBe('見つかりません');
  // 種類を指定しない検索にも出る。
  expect(ids(await find(config, '見積書'))).toContain(first.resolutionId);

  // 未解決へ戻すと出ず、片付け直すと最後の記録だけを出す。
  await setItemResolution(config, { projectId: 'hub', itemKey: quote, action: 'reopen', source: 'cli' });
  expect(ids(await find(config, '見積書を返す', { kinds: ['done'] }))).toEqual([]);
  const again = await setItemResolution(config, { projectId: 'hub', itemKey: quote, action: 'resolve', source: 'cli' });
  output = await find(config, '見積書を返す', { kinds: ['done'] });
  expect(ids(output)).toEqual([again.resolutionId]);
  // プロジェクトで絞り込める。
  expect(ids(await find(config, '見積書', { kinds: ['done'], project: 'hub' }))).toEqual([again.resolutionId]);
});

test('選択肢から決めた未解決は選んだ案と理由でも探せ、本人のメモを返さないときは決めたことだけを示す', async () => {
  const { config, key } = await fixture();
  const open = await key('hub', '見積の形式をどうするか');
  await setItemOptions(config, { projectId: 'hub', itemKey: open, options: [{ label: '表計算で出す' }, { label: 'PDFで出す' }], source: 'cli' });
  const done = await setItemResolution(config, { projectId: 'hub', itemKey: open, action: 'resolve', decision: { chosen: 'PDFで出す', reason: '相手が印刷する' }, source: 'cli' });
  const output = await find(config, '相手が印刷', { kinds: ['done'] });
  expect(ids(output)).toEqual([done.resolutionId]);
  expect(block(output, done.resolutionId)).toContain('解決にした未解決: 見積の形式をどうするか 「PDFで出す」にした（理由: 相手が印刷する）。見送った案: 表計算で出す');
  // personal: false では選んだ案と理由を載せず、探す対象にもしない。
  expect(await find(config, '相手が印刷', { kinds: ['done'], personal: false })).toBe('見つかりません');
  const hidden = await find(config, '見積の形式', { kinds: ['done'], personal: false });
  expect(block(hidden, done.resolutionId)).toContain('見積の形式をどうするか 並べた選択肢から決めた');
  expect(hidden).not.toContain('PDF');
});

test('定例は今回を完了した回では出さず、定例そのものを片付けたときだけ出す。期間は片付けた日で、統合元は統合先で探す', async () => {
  const { config, vault, key } = await fixture();
  const backup = await key('hub', 'バックアップを確かめる');
  await setItemSchedule(config, { projectId: 'hub', itemKey: backup, due: '2026-11-02', reviewAfter: null, repeat: { unit: 'week', every: 1 }, source: 'cli' });
  await completeOccurrence(config, { projectId: 'hub', itemKey: backup, action: 'done', due: '2026-11-02', source: 'cli', now: new Date('2026-11-01T00:00:00Z') });
  expect(await find(config, 'バックアップ', { kinds: ['done'] })).toBe('見つかりません');
  const ended = await setItemResolution(config, { projectId: 'hub', itemKey: backup, action: 'resolve', source: 'cli' });
  expect(ids(await find(config, 'バックアップ', { kinds: ['done'] }))).toEqual([ended.resolutionId]);
  // 期間は片付けた日時で判断する（根拠のメモは10-30）。
  // findは期間のYYYY-MM-DDを日本時間（+09:00）で読むので、「今日」も設定のタイムゾーン（日本時間）で数える（UTCの日付だと日本時間の0〜9時に1日ずれる）。
  const today = todayIn(config.timezone);
  expect(ids(await find(config, 'バックアップ', { kinds: ['done'], until: '2026-11-30' }))).toEqual([]);
  expect(ids(await find(config, 'バックアップ', { kinds: ['done'], since: '2026-12-01', until: today }))).toEqual([ended.resolutionId]);

  // 統合元で片付けた項目は、統合先で絞り込むと出る（統合元のIDで絞り込んでも統合先として探す）。
  const tool = await key('tool', '見積書の雛形を作る');
  const toolDone = await setItemResolution(config, { projectId: 'tool', itemKey: tool, action: 'resolve', source: 'cli' });
  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', fromHash: await definition('tool'), intoHash: await definition('hub'), source: 'cli' });
  expect(ids(await find(config, '雛形', { kinds: ['done'], project: 'hub' }))).toEqual([toolDone.resolutionId]);
  expect(ids(await find(config, '雛形', { kinds: ['done'], project: 'tool' }))).toEqual([toolDone.resolutionId]);
});
