import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { doctor } from '../src/doctor.js';
import { readItemResolutions, readNowItems, setItemResolution, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import { decisionsByResolution, optionsPath, readItemOptions, setItemOptions, writeDecisionLocked, type ItemOptionsRecord } from '../src/item-options.js';
import { buildWeeklyReview, weeklyReviewDigestLines } from '../src/weekly-review.js';
import { itemDetail, itemSummary } from '../src/item-detail.js';
import { buildHistory } from '../src/history.js';
import { rebuildNow } from '../src/views.js';
import { mergeProjects } from '../src/project-merges.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hash } from '../src/storage.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない\n- 名前が決まっていない';
const choices = [{ label: 'ストアで配る', pros: '更新が楽', cons: '審査に時間がかかる' }, { label: '直接渡す', pros: 'すぐ渡せる' }, { label: 'まだ配らない' }];

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-30T00:00:00Z', receivedAt: '2026-10-30T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const open = items.find(i => i.text === '配布方法が決まっていない')!, next = items.find(i => i.text === '説明を書く')!;
  return { config, vault, items, open, next };
}

test('未解決に選択肢を並べると項目一覧に載り、NOWには件数だけを示し、並べ直しても並べた日は変わらない', async () => {
  const { config, vault, open } = await fixture();
  const first = await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli', now: new Date('2026-11-01T03:00:00Z') });
  expect(first.optionsId).toMatch(/^OPT-/);
  let listed = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!;
  expect(listed.options).toEqual({ id: first.optionsId, since: '2026-11-01', list: choices });
  const now = (await vault.read('10_projects/hub/NOW.md'))!;
  expect(now).toContain('配布方法が決まっていない');
  expect(now).toContain('選択肢3個');
  for (const word of ['ストアで配る', '更新が楽', '審査', '直接渡す']) expect(now).not.toContain(word);

  // 並べ直しても、最初に並べた日のまま。
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices.slice(0, 2), source: 'cli', now: new Date('2026-11-05T03:00:00Z') });
  listed = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!;
  expect(listed.options).toMatchObject({ since: '2026-11-01', list: choices.slice(0, 2) });
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices.slice(0, 2), source: 'cli' })).rejects.toThrow('既に同じ選択肢');

  // 外すと項目一覧からも消える。外してから並べ直すと、その日から数え直す。
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: null, source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.options).toBeUndefined();
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: null, source: 'cli' })).rejects.toThrow('選択肢が並んでいません');
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli', now: new Date('2026-11-09T03:00:00Z') });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.options!.since).toBe('2026-11-09');

  // 経緯は並べた・直した・外した・並べた。
  const detail = await itemDetail(config, 'hub', open.key);
  expect(detail.history.filter(h => h.kind === 'options').map(h => h.label)).toEqual(['選択肢を並べた（3個）', '選択肢を直した（2個）', '選択肢を外した', '選択肢を並べた（3個）']);
  // 外へ渡すとき（personal: false）は、件数と並べた日だけにする。
  expect(itemSummary(detail.item, false).options).toEqual({ since: '2026-11-09', count: 3 });
  expect(itemSummary(detail.item).options).toEqual({ since: '2026-11-09', list: choices });
});

test('選択肢は名前が重なる・数が範囲外・次の一手・プロジェクト未定には並べられない', async () => {
  const { config, open, next } = await fixture();
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: [choices[0]!], source: 'cli' })).rejects.toThrow('2個以上');
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: [...choices, { label: 'A' }, { label: 'B' }], source: 'cli' })).rejects.toThrow('4個まで');
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: [{ label: 'A' }, { label: 'A' }], source: 'cli' })).rejects.toThrow('同じ名前');
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: [{ label: 'A\nB' }, { label: 'C' }], source: 'cli' })).rejects.toThrow('1行');
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: next.key, options: choices, source: 'cli' })).rejects.toThrow('「未解決」の項目だけ');
  await expect(setItemOptions(config, { projectId: UNASSIGNED_SCOPE, itemKey: next.key, options: choices, source: 'cli' })).rejects.toThrow('プロジェクト未定');
});

test('選んで解決にすると、経緯・項目の詳細に選んだ案と理由と見送った案が残り、戻すと選択肢が戻る', async () => {
  const { config, vault, open } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  // 選択肢にない名前・解決以外の報告には添えられない。
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '郵送する' }, source: 'cli' })).rejects.toThrow('今の並びにありません');
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'reopen', decision: { chosen: '直接渡す' }, source: 'cli' })).rejects.toThrow('解決にするときだけ');
  const other = (await readNowItems(vault, 'hub'))!.items.find(i => i.text === '名前が決まっていない')!;
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: other.key, action: 'resolve', decision: { chosen: '直接渡す' }, source: 'cli' })).rejects.toThrow('選択肢が並んでいません');

  const done = await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す', reason: '今月中に試してほしい' }, source: 'cli' });
  const { records } = await readItemOptions(vault);
  const decided = decisionsByResolution(records, []).get(done.resolutionId)!;
  expect(decided).toMatchObject({ chosen: { label: '直接渡す', pros: 'すぐ渡せる' }, reason: '今月中に試してほしい', others: [{ label: 'ストアで配る' }, { label: 'まだ配らない' }] });
  const detail = await itemDetail(config, 'hub', open.key);
  expect(detail.item.resolution?.id).toBe(done.resolutionId);
  expect(detail.history.at(-1)!.label).toBe('解決にした：「直接渡す」にした（理由: 今月中に試してほしい）。見送った案: ストアで配る・まだ配らない');
  // 決めた記録そのものは、選択肢の経緯に重ねて出さない。
  expect(detail.history.filter(h => h.kind === 'options')).toHaveLength(1);
  expect((await itemDetail(config, 'hub', open.key, { personal: false })).history.at(-1)!.label).toBe('解決にした：並べた選択肢から決めた');

  const history = await buildHistory(config, 'hub');
  expect(history).toContain('解決: 配布方法が決まっていない');
  expect(history).toContain('「直接渡す」にした（理由: 今月中に試してほしい）。見送った案: ストアで配る・まだ配らない');

  // 未解決に戻すと、決めたときの並びのまま選択肢が戻る（もう一度選び直せる）。
  await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'reopen', source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.options!.list).toEqual(choices);
  const again = await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: 'まだ配らない' }, source: 'cli' });
  expect(decisionsByResolution((await readItemOptions(vault)).records, []).get(again.resolutionId)).toMatchObject({ chosen: { label: 'まだ配らない' } });
  expect(decisionsByResolution((await readItemOptions(vault)).records, []).get(done.resolutionId)).toMatchObject({ chosen: { label: '直接渡す' } });
});

test('決めた記録を書いた後に止まっても、同じ受付IDの再送で同じIDの解決の記録を書き、別の決め方は断る', async () => {
  const { config, vault, open } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  // 決めた記録だけを書いた状態（解決の記録を書く前に停止）を作る。
  const current = (await readItemOptions(vault)).records.at(-1)!;
  const orphan: ItemOptionsRecord = { ...current, id: 'OPT-01JABCDEFGHJKMNPQRSTVWXYZ0', source: 'flutter', source_event_id: 'REQ-1', decision: { chosen: '直接渡す', resolution: 'RES-01JABCDEFGHJKMNPQRSTVWXYZ0' }, created_at: new Date().toISOString() };
  await vault.withLock(() => writeDecisionLocked(vault, orphan));
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: 'ストアで配る' }, source: 'flutter', sourceEventId: 'REQ-1' })).rejects.toThrow('別の決め方');
  const resent = await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す' }, source: 'flutter', sourceEventId: 'REQ-1' });
  expect(resent.resolutionId).toBe('RES-01JABCDEFGHJKMNPQRSTVWXYZ0');
  expect((await readItemOptions(vault)).records.filter(r => r.decision)).toHaveLength(1);
  // 解決の記録を書いた後の再送は、同じ結果を返す。決め方の違う再送は断る。
  expect(await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す' }, source: 'flutter', sourceEventId: 'REQ-1' })).toMatchObject({ resolutionId: resent.resolutionId, deduped: true });
  await expect(setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', source: 'flutter', sourceEventId: 'REQ-1' })).rejects.toThrow('別の解決報告');
  expect((await readItemResolutions(vault)).filter(r => r.item_key === open.key)).toHaveLength(1);
});

test('止まった後に別の報告で解決・再開されていたら、再送は新しい解決の記録IDで決めた記録を書き直す', async () => {
  const { config, vault, open } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  const current = (await readItemOptions(vault)).records.at(-1)!;
  const orphan: ItemOptionsRecord = { ...current, id: 'OPT-01JABCDEFGHJKMNPQRSTVWXYZ0', source: 'flutter', source_event_id: 'REQ-2', decision: { chosen: '直接渡す', resolution: 'RES-01JABCDEFGHJKMNPQRSTVWXYZ0' }, created_at: new Date().toISOString() };
  await vault.withLock(() => writeDecisionLocked(vault, orphan));
  await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'reopen', source: 'cli' });
  const resent = await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す' }, source: 'flutter', sourceEventId: 'REQ-2' });
  expect(resent.resolutionId).not.toBe('RES-01JABCDEFGHJKMNPQRSTVWXYZ0');
  // 書き直した解決の記録は再開より新しく、項目は解決済みになる。
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.resolution?.id).toBe(resent.resolutionId);
  expect(decisionsByResolution((await readItemOptions(vault)).records, []).get(resent.resolutionId)).toMatchObject({ chosen: { label: '直接渡す' } });
  // 書き直した後の再送は、同じ結果を返す。
  expect(await setItemResolution(config, { projectId: 'hub', itemKey: open.key, action: 'resolve', decision: { chosen: '直接渡す' }, source: 'flutter', sourceEventId: 'REQ-2' })).toMatchObject({ resolutionId: resent.resolutionId, deduped: true });
});

test('文面が変わる前のキーで並べた選択肢も、項目の詳細の経緯に出る', async () => {
  const { config, vault, open } = await fixture();
  // 同じメモの同じ行で、前のキーに書かれた記録（文面を直す前など）。
  const old: ItemOptionsRecord = { schema_version: 1, id: 'OPT-01JABCDEFGHJKMNPQRSTVWXYZ1', project_id: 'hub', item_key: 'f'.repeat(64), section: open.section, text: open.text, input_id: open.input_id, options: { since: '2026-10-30', list: choices }, source: 'cli', created_at: new Date().toISOString() };
  await vault.withLock(() => writeDecisionLocked(vault, old));
  await rebuildNow(config, 'hub');
  const detail = await itemDetail(config, 'hub', open.key);
  expect(detail.item.options?.id).toBe(old.id);
  expect(detail.history.filter(h => h.kind === 'options').map(h => h.label)).toEqual(['選択肢を並べた（3個）']);
});

test('統合すると、統合元で並べた選択肢は統合先の項目に移り、統合先で選んで解決にできる', async () => {
  const { config, vault, open } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  await addProject(config, { id: 'ops', title: '運用' });
  const projectHash = async (id: string) => hash(await readFile(join(config.vaultPath, `10_projects/${id}/project.md`), 'utf8'));
  await mergeProjects(config, { fromId: 'hub', intoId: 'ops', fromHash: await projectHash('hub'), intoHash: await projectHash('ops'), source: 'cli' });
  const moved = (await readNowItems(vault, 'ops'))!.items.find(i => i.text === open.text)!;
  expect(moved.options?.list).toEqual(choices);
  // 統合元のIDでは並べ直せない。
  await expect(setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: null, source: 'cli' })).rejects.toThrow();
  const done = await setItemResolution(config, { projectId: 'ops', itemKey: moved.key, action: 'resolve', decision: { chosen: 'ストアで配る' }, source: 'cli' });
  expect(decisionsByResolution((await readItemOptions(vault)).records, []).get(done.resolutionId)).toMatchObject({ chosen: { label: 'ストアで配る' }, others: [{ label: '直接渡す' }, { label: 'まだ配らない' }] });
  expect(await buildHistory(config, 'ops')).toContain('「ストアで配る」にした');
});

test('受付から選択肢を並べ、選んで解決にでき、断った理由を残す', async () => {
  const { config, vault, open, next } = await fixture();
  let serial = 0, last = '';
  const request = async (fields: Record<string, unknown>) => { last = (await packet(config, { request_id: `REQ-${'V'.repeat(28)}${String(++serial).padStart(4, '0')}`, source: 'flutter', ...fields }, '')).path; return ingest(config); };
  expect(await request({ operation: 'item-options', project_id: 'hub', item_key: open.key, options: choices, confirmed: true })).toMatchObject({ accepted: 1 });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.options!.list).toEqual(choices);
  expect(await request({ operation: 'item-options', project_id: 'hub', item_key: next.key, options: choices, confirmed: true })).toMatchObject({ accepted: 0 });
  const refused = (await vault.read(`90_system/intake-errors/${hash(last)}.json`))!;
  expect(refused).toContain('options-refused');
  expect(refused).toContain('not-open');
  // 選んだ理由だけ・解決以外の報告に添えた依頼は受け付けない。
  expect(await request({ operation: 'item-resolution', project_id: 'hub', item_key: open.key, action: 'resolve', decision_reason: '理由だけ', confirmed: true })).toMatchObject({ accepted: 0 });
  // 選んだ名前は選択肢の名前と同じ形（前後の空白・改行なし）でなければ受け付けない。
  expect(await request({ operation: 'item-resolution', project_id: 'hub', item_key: open.key, action: 'resolve', chosen: ' 直接渡す', confirmed: true })).toMatchObject({ accepted: 0 });
  expect(await request({ operation: 'item-resolution', project_id: 'hub', item_key: open.key, action: 'resolve', chosen: '直接渡す', decision_reason: '早く試せる', confirmed: true })).toMatchObject({ accepted: 1 });
  const receipt = (await readIntakeReceipts(config)).find(r => r.operation === 'item-resolution')!;
  const decided = decisionsByResolution((await readItemOptions(vault)).records, []).get((receipt.result as { resolutionId: string }).resolutionId);
  expect(decided).toMatchObject({ chosen: { label: '直接渡す' }, reason: '早く試せる' });
});

test('並べて14日たっても決めていない未解決は週次レビューの「決めかねている問い」に出て、長く残っている項目には重ねない', async () => {
  const { config, vault, open } = await fixture();
  const now = new Date(), today = todayIn(config.timezone, now);
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli', now: new Date(Date.parse(`${addDays(today, -13)}T12:00:00Z`)) });
  let list = await buildWeeklyReview(config, vault, now);
  expect(list.undecided).toBeUndefined();
  // 外してから15日前の日付で並べ直す。
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: null, source: 'cli' });
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli', now: new Date(Date.parse(`${addDays(today, -15)}T12:00:00Z`)) });
  list = await buildWeeklyReview(config, vault, now);
  expect(list.undecided).toEqual([expect.objectContaining({ scope: 'hub', item_key: open.key, count: 3, since: addDays(today, -15) })]);
  expect(list.undecided_days).toBe(14);
  expect(list.lingering.some(r => r.item_key === open.key)).toBe(false);
  expect(list.lingering.some(r => r.text === '名前が決まっていない')).toBe(true);
  const digest = weeklyReviewDigestLines(list, now, config.timezone).join('\n');
  expect(digest).toContain('決めかねている問い（選択肢を並べて14日以上 1件');
  expect(digest).toContain('配布方法が決まっていない（選択肢3個・並べてから15日）');
  expect(digest).not.toContain('ストアで配る');
});

test('壊れた選択肢の記録はdoctorで示し、NOWの生成は止めない', async () => {
  const { config, vault, open } = await fixture();
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices, source: 'cli' });
  const broken = optionsPath('OPT-01JABCDEFGHJKMNPQRSTVWXYZ9');
  await vault.write(broken, '{"schema_version":1}\n');
  expect((await readItemOptions(vault)).problems).toEqual([broken]);
  const report = await doctor(config);
  expect(JSON.stringify(report)).toContain(`選択肢の記録が不正です: ${broken}`);
  await setItemOptions(config, { projectId: 'hub', itemKey: open.key, options: choices.slice(1), source: 'cli' });
  expect((await readNowItems(vault, 'hub'))!.items.find(i => i.key === open.key)!.options!.list).toEqual(choices.slice(1));
});
