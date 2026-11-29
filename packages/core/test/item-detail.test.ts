import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { setItemSchedule } from '../src/item-schedules.js';
import { setItemSteps } from '../src/item-steps.js';
import { setItemProgress } from '../src/item-progress.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { historyLabel, itemDetail } from '../src/item-detail.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', text: '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 発注する\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない' });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  return { config, vault, order: items.find(i => i.text === '発注する')!, doc: items.find(i => i.text === '説明を書く')!, open: items.find(i => i.section === 'open')! };
}

test('項目の詳細に、元のメモ・先に済ませること・待っている項目・印と報告の経緯を出す（記録は書かない）', async () => {
  const { config, vault, order, doc } = await fixture();
  await setItemSchedule(config, { projectId: 'hub', itemKey: order.key, due: '2026-12-05', reviewAfter: null, source: 'cli' });
  await setItemSchedule(config, { projectId: 'hub', itemKey: order.key, due: '2026-12-08', reviewAfter: '2026-12-01', source: 'cli' });
  const plan = ['仕様を固める', '見積もりを頼む', '比べる'];
  await setItemSteps(config, { projectId: 'hub', itemKey: order.key, steps: { items: plan, done: 0 }, source: 'cli' });
  await setItemSteps(config, { projectId: 'hub', itemKey: order.key, steps: { items: plan, done: 1 }, source: 'cli' });
  await setItemProgress(config, { projectId: 'hub', itemKey: order.key, progress: { since: '2026-11-24' }, source: 'cli' });
  await setItemProgress(config, { projectId: 'hub', itemKey: order.key, progress: { since: '2026-11-24', note: 'A社分まで済' }, source: 'cli' });
  // 「説明を書く」は「発注する」が済むのを待つ。
  await setItemBlocks(config, { projectId: 'hub', itemKey: doc.key, after: [{ projectId: 'hub', itemKey: order.key }], source: 'cli' });
  const files = await vault.files('90_system');

  const detail = await itemDetail(config, 'hub', order.key);
  expect(detail.item.key).toBe(order.key);
  expect(detail.origin).toMatchObject({ input_id: order.input_id, kind: 'work-summary' });
  expect(detail.dependents).toEqual([{ project_id: 'hub', key: doc.key, text: '説明を書く' }]);
  expect(detail.prerequisites).toEqual([]);
  expect(detail.history[0]).toMatchObject({ kind: 'origin', label: 'メモから読み取った' });
  const of = (kind: string) => detail.history.filter(h => h.kind === kind).map(h => h.label);
  expect(of('schedule')).toEqual(['期日・見直す日を付けた（期日 2026-12-05）', '期日・見直す日を変えた（期日 2026-12-08・見直す日 2026-12-01）']);
  expect(of('steps')).toEqual(['手順に分けた（3個）', '手順を終えた（1/3）']);
  expect(of('progress')).toEqual(['取りかかった', 'どこまで進んだかを書いた：「A社分まで済」']);
  expect(detail.history.every(h => !h.former)).toBe(true);
  // 経緯は時刻の順。
  const times = detail.history.map(h => Date.parse(h.at));
  expect(times).toEqual([...times].sort((a, b) => a - b));

  // 待っている側には、先に済ませることと今の状態が出る。先の項目を完了にすると、状態が変わり、経緯にも出る。
  expect((await itemDetail(config, 'hub', doc.key)).prerequisites).toEqual([{ project_id: 'hub', key: order.key, text: '発注する', state: 'open' }]);
  await setItemResolution(config, { projectId: 'hub', itemKey: order.key, action: 'resolve', source: 'cli' });
  expect((await itemDetail(config, 'hub', doc.key)).prerequisites[0]!.state).toBe('done');
  const done = await itemDetail(config, 'hub', order.key);
  expect(done.history.at(-1)!.label).toBe('完了にした');
  // 片付いた項目を待っている項目としては数えるが、片付いた項目自身は待っている側に出さない。
  expect(done.dependents.map(d => d.key)).toEqual([doc.key]);

  // 詳細を読んでも記録は増えない（完了の報告の分だけ）。
  expect((await vault.files('90_system')).filter(f => !files.includes(f)).every(f => f.includes('item-resolutions') || f.includes('now-items') || f.includes('now-generated'))).toBe(true);
  await expect(itemDetail(config, 'hub', 'f'.repeat(64))).rejects.toThrow('項目が見つかりません');
  await expect(itemDetail(config, 'nothing', order.key)).rejects.toThrow('NOW項目の記録がありません');
});

test('経緯の文は、外す・戻す・定例の次の回・行動にしたときの写しを書き分ける', () => {
  expect(historyLabel('resolution', { action: 'exclude', reason: 'misread', project_id: 'hub' })).toBe('誤りとして外した（読み違い）');
  expect(historyLabel('resolution', { action: 'exclude', reason: 'outdated', project_id: '_unassigned' })).toBe('却下した');
  expect(historyLabel('resolution', { action: 'reopen' })).toBe('未解決に戻した');
  expect(historyLabel('resolution', { action: 'resolve', section: 'open' })).toBe('解決にした');
  const weekly = { unit: 'week', every: 1 };
  expect(historyLabel('schedule', { due: '2026-12-08', review_after: null, repeat: weekly }, { due: '2026-12-01', review_after: null, repeat: weekly })).toBe('定例の次の回へ進んだ（期日 2026-12-08）');
  expect(historyLabel('schedule', { due: '2026-12-01', review_after: null, repeat: weekly })).toBe('期日・見直す日を付けた（期日 2026-12-01・定例 毎週）');
  expect(historyLabel('schedule', { due: null, review_after: null }, { due: '2026-12-01', review_after: null })).toBe('期日・見直す日を外した');
  expect(historyLabel('steps', { steps: { items: ['a', 'b'], done: 0 }, source_event_id: 'occurrence:OCC-01KAXQZ0000000000000000000' }, { steps: { items: ['a', 'b'], done: 2 } })).toBe('定例の回を終えて、手順を最初に戻した');
  expect(historyLabel('someday', { someday: { since: '2026-11-22', reviewed: '2026-11-23' } }, { someday: { since: '2026-11-22', reviewed: '2026-11-22' } })).toBe('「いつかやる」で見直した（そのまま）');
  expect(historyLabel('wait', { waiting: { since: '2026-11-25', who: '田中さん' } })).toBe('連絡待ちにした（頼んだ日 2026-11-25・相手 田中さん）');
  expect(historyLabel('contexts', { contexts: ['PC', '家'] })).toBe('場所・道具の札を「PC・家」にした');
  expect(historyLabel('effort', { effort: null })).toBe('手間の目安を外した');
});
