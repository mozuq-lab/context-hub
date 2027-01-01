import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { buildDigest } from '../src/digest.js';
import { readNowItems, UNASSIGNED_SCOPE } from '../src/item-resolutions.js';
import { buildUnassignedActions, rebuildUnassignedLocked } from '../src/unassigned-actions.js';
import { capture, readInputs } from '../src/capture.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { setProjectStatus } from '../src/project-status.js';
import { hash } from '../src/storage.js';
import { addProject } from '../src/projects.js';
import { readTopicAssignments } from '../src/topic-projects.js';
import { rebuildNow } from '../src/views.js';
import { setup, parts, roots } from './topic-fixtures.js';

afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));

test('T06 話題ごとに1か所。原文は1件のまま両方からたどれ、競合した問いは所属未定に1件', async () => {
  const { config, rows, saved, complete } = await setup();
  expect((await readInputs(config)).map(i => i.id)).toEqual([saved.inputId]);
  expect(await rows('wind')).toEqual([parts[0]]);
  expect(await rows('ship')).toEqual([parts[1]]);
  const topics = await readTopicAssignments(config);
  expect(topics.map(t => t.owner)).toEqual(['wind','ship',null,null]);
  expect(topics[2]?.related).toEqual(['ship','wind']);
  await rebuildNow(config, 'wind');
  expect(await readTopicAssignments(config)).toEqual(topics);
  expect(complete).toHaveBeenCalledTimes(1);
});

test('本人が選んだ置き場をAIで変えず、別の関連先には提案を増やさない', async () => {
  const { config, rows } = await setup('ship');
  expect(await rows('wind')).toEqual([]);
  expect((await rows('ship')).sort()).toEqual([...parts].sort());
  expect((await readTopicAssignments(config)).every(t => t.owner === 'ship')).toBe(true);
});

test('新しいプロジェクトは未所属で名前が明確な話題だけを引き取る。以前の所属や原文はそのまま', async () => {
  const { config, rows, saved, vault } = await setup();
  const raw = await vault.read(saved.path);
  await vault.withLock(() => rebuildUnassignedLocked(config, vault));
  expect(await rows(UNASSIGNED_SCOPE)).toContain(parts[3]);
  await addProject(config, { id: 'theater', title: '劇場' });
  const llm = new MockLlm(), complete = vi.spyOn(llm, 'complete');
  await organize(config, llm);
  expect(await rows('theater')).toEqual([parts[3]]);
  expect(await rows(UNASSIGNED_SCOPE)).not.toContain(parts[3]);
  expect((await readTopicAssignments(config)).map(t => t.owner)).toEqual(['wind','ship',null,'theater']);
  expect(await vault.read(saved.path)).toBe(raw);
  expect((await readEffectiveInputs(config))).toHaveLength(1);
  expect(complete).not.toHaveBeenCalled();
});

test('古い問いはふりかえりでも所属先に1回だけ載せる', async () => {
  const { config } = await setup();
  const at = '2026-02-01T00:00:00Z';
  for (const project of ['wind','ship']) await capture(config, { project, kind: 'action', source: 'cli', text: '点検する', occurredAt: at, receivedAt: at });
  const digest = await buildDigest(config, { now: new Date(at) });
  // 原文リンクや週次点検とは別に、各プロジェクトの持ち越しだけを数える。
  const carried = digest.split('\n').filter(line => line.startsWith('  - ') && line.includes('[IN-'));
  expect(carried.filter(line => line.includes(parts[1]!))).toHaveLength(1);
  expect(carried.some(line => line.includes(parts[2]!))).toBe(false);
});

test('初回整理で候補先の指定がなくても、引用に名前が一つあれば照合する', async () => {
  const { rows } = await setup(undefined, { omit: true });
  expect(await rows('wind')).toEqual([parts[0]]);
});

test('競合する行動は未所属に1回だけ、本人の対象外の行動は未所属にも出さない', async () => {
  const { config } = await setup(undefined, { ambiguous: true });
  const loose = async (c: typeof config) => buildUnassignedActions(c, await readEffectiveInputs(c)).memos.flatMap(m => m.suggestions);
  expect(await loose(config)).toEqual([parts[0], parts[3]]);
  const excluded = await setup('wind', { exclude: true });
  expect(await loose(excluded.config)).toEqual([]);
  expect((await readTopicAssignments(excluded.config)).some(t => t.source_ref.start === 0)).toBe(false);
});

test('結び付けた先の休止を機に未所属へ戻したり、別の同名の候補を重ねたりしない', async () => {
  const { config, vault, rows } = await setup();
  await addProject(config, { id: 'theater', title: '劇場' });
  await organize(config, new MockLlm());
  const status = async (status: 'active' | 'paused') => setProjectStatus(config, {
    source: 'cli', projectId: 'theater', status, expectedHash: hash((await vault.read('10_projects/theater/project.md'))!),
  });
  await status('paused');
  await addProject(config, { id: 'sign', title: '看板' });
  await organize(config, new MockLlm());
  const units = await readEffectiveInputs(config);
  expect(units[0]?.topicBindings).toHaveLength(1);
  expect(buildUnassignedActions(config, units).memos).toEqual([]);
  expect(await rows('sign')).toEqual([]);
  await status('active');
  expect((await readTopicAssignments(config)).at(-1)?.owner).toBe('theater');
});

test('別名だけを元に戻しても、同じ根拠で確定した関連先と項目キーを保つ', async () => {
  const { config, vault, rows } = await setup();
  const path = '10_projects/wind/project.md', original = (await vault.read(path))!;
  await vault.write(path, original.replace('aliases: []', 'aliases: [劇場]'));
  await organize(config, new MockLlm());
  expect(await rows('wind')).toContain(parts[3]);
  const key = async () => {
    const list = await readNowItems(vault, 'wind');
    return [...list?.items ?? [], ...list?.proposals ?? []].find(item => item.text === parts[3])?.key;
  };
  const before = await key();
  expect(before).toBeDefined();
  await vault.write(path, original);
  await rebuildNow(config, 'wind');
  expect(await rows('wind')).toContain(parts[3]);
  expect(await key()).toBe(before);
  expect((await readTopicAssignments(config)).at(-1)?.owner).toBe('wind');
});
