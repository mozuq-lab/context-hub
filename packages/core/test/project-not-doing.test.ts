import { afterEach, expect, test, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { Vault, hash, parseMarkdown } from '../src/storage.js';
import { addProject, readProjects } from '../src/projects.js';
import { normalizeNotDoing, notDoingLines, invalidNotDoing } from '../src/project-not-doing.js';
import { setProjectDefinition, readProjectDefinitionChanges, withDefinition, editDefinition } from '../src/project-definition.js';
import { ingest, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { capture } from '../src/capture.js';
import { readReceipts } from '../src/views.js';
import { organize } from '../src/organize.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm, buildOrganizePrompt } from '../src/llm.js';
import { PromptTooLargeError } from '../src/infer.js';
import { doctor } from '../src/doctor.js';
import { resume } from '../src/retrieve.js';
import { buildHistory } from '../src/history.js';
import { projectRegistryHash } from '../src/associations.js';
import { createProject } from '../src/project-creations.js';
import { readItemResolutions, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import type { Input } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const path = '10_projects/garden/project.md';
const read = async (vault: Vault) => (await vault.read(path))!;
const summary = '## 現在地\n- [確認済み] 苗を育てている\n## 次の一手\n- [確認済み] 温室を建てる\n- [確認済み] 水やりの当番を決める';

test('やらないことは1行1件に整え、5件・1件100文字を超えると断る', () => {
  expect(normalizeNotDoing([' - iOS版は作らない — 端末を持っていない ', '', '・多言語対応', 'ios版は作らない — 端末を持っていない', 'ベル\u0007を鳴らす'])).toEqual(['iOS版は作らない — 端末を持っていない', '多言語対応', 'ベル を鳴らす']);
  expect(normalizeNotDoing(['・', ' '])).toEqual([]);
  expect(() => normalizeNotDoing(['1', '2', '3', '4', '5', '6'])).toThrow('5件まで');
  expect(() => normalizeNotDoing(['あ'.repeat(101)])).toThrow('100文字まで');
  // 絵文字（サロゲートペア）は1文字と数える。
  expect(normalizeNotDoing(['😀'.repeat(100)])).toHaveLength(1);
  // 手で書いた値は、文字列か文字列の一覧を読む。
  expect(notDoingLines('一行目\n- 二行目')).toEqual(['一行目', '二行目']);
  expect(notDoingLines([1, 'a'])).toEqual(['a']);
  expect(invalidNotDoing(undefined)).toBe(false);
  expect(invalidNotDoing('一行だけ')).toBe(false);
  expect(invalidNotDoing({ a: 1 })).toBe(true);
  expect(invalidNotDoing(['1', '2', '3', '4', '5', '6'])).toBe(true);
});

test('やらないことを追加・変更・削除でき、ほかの行・コメントは保ち、送らない変更では消さない。経緯に残す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園', outcome: '夏に収穫する' });
  await vault.write(path, (await read(vault)).replace('status: active', 'status: active # 手で書いたコメント\nowner: 本人'));
  const base = { projectId: 'garden', title: '家庭菜園', aliases: [], keywords: [], source: 'cli' };
  const added = await setProjectDefinition(config, { ...base, notDoing: ['温室は建てない — 置き場がない', '- 品種改良'], expectedHash: hash(await read(vault)) });
  expect(added.changed).toEqual(['not_doing']);
  let saved = await read(vault);
  expect(saved).toContain('not_doing:\n  - 温室は建てない — 置き場がない\n  - 品種改良\n');
  expect(saved).toContain('status: active # 手で書いたコメント\nowner: 本人');
  expect((await readProjects(config))[0]).toMatchObject({ outcome: '夏に収穫する', not_doing: ['温室は建てない — 置き場がない', '品種改良'] });
  // 送らない変更（対応していない版のアプリ）は消さない。
  await setProjectDefinition(config, { ...base, aliases: ['菜園'], expectedHash: hash(saved) });
  saved = await read(vault);
  expect((await readProjects(config))[0]!.not_doing).toEqual(['温室は建てない — 置き場がない', '品種改良']);
  await expect(setProjectDefinition(config, { ...base, aliases: ['菜園'], notDoing: ['温室は建てない — 置き場がない', '品種改良'], expectedHash: hash(saved) })).rejects.toThrow('やらないことに変更がありません');
  await expect(setProjectDefinition(config, { ...base, aliases: ['菜園'], notDoing: ['あ'.repeat(101)], expectedHash: hash(saved) })).rejects.toThrow('100文字まで');
  // 変更（引用符が要る行も元に戻る形で書く）。
  await setProjectDefinition(config, { ...base, aliases: ['菜園'], notDoing: ['"肥料": 化学肥料は使わない', '# 見出しではない'], expectedHash: hash(saved) });
  saved = await read(vault);
  expect(parseMarkdown(saved).meta.not_doing).toEqual(['"肥料": 化学肥料は使わない', '# 見出しではない']);
  // 削除（行ごと外す）。
  await setProjectDefinition(config, { ...base, aliases: ['菜園'], notDoing: [], expectedHash: hash(saved) });
  saved = await read(vault);
  expect(saved).not.toContain('not_doing');
  expect(saved).toContain('status: active # 手で書いたコメント\nowner: 本人');
  expect((await readProjects(config))[0]!.not_doing).toBeUndefined();
  expect((await readProjectDefinitionChanges(vault)).map(c => c.after.notDoing)).toEqual([['温室は建てない — 置き場がない', '品種改良'], undefined, ['"肥料": 化学肥料は使わない', '# 見出しではない'], []]);
  const history = await buildHistory(config, 'garden');
  expect(history).toContain('やらないことを記入「温室は建てない — 置き場がない / 品種改良」');
  expect(history).toContain('やらないことを変更「"肥料": 化学肥料は使わない / # 見出しではない」');
  expect(history).toContain('やらないことを外した');
});

test('手で書いたやらないこと（キーと同じ字下げの一覧・文字列）を読み、書き換えでは一覧ごと置き換える。上限超えはdoctorで示す', async () => {
  const raw = '---\nid: garden\ntitle: 家庭菜園\nnot_doing:\n- 一つ目\n- 二つ目\n# 次のコメント\naliases: []\nkeywords: []\nstatus: active\n---\n本文\n';
  expect(withDefinition(raw, { title: '家庭菜園', aliases: [], keywords: [], notDoing: ['新しい行'] })).toBe('---\nid: garden\ntitle: 家庭菜園\nnot_doing:\n  - 新しい行\n# 次のコメント\naliases: []\nkeywords: []\nstatus: active\n---\n本文\n');
  expect(withDefinition(raw, { title: '家庭菜園', aliases: [], keywords: [], notDoing: [] })).toBe('---\nid: garden\ntitle: 家庭菜園\n# 次のコメント\naliases: []\nkeywords: []\nstatus: active\n---\n本文\n');
  expect(withDefinition(raw, { title: '家庭菜園', aliases: [], keywords: [] })).toBe(raw);
  // CLIの追加・削除の指定。
  expect(editDefinition({ title: 't', aliases: [], keywords: [], notDoing: ['a', 'b'] }, { addNotDoing: ['c'], removeNotDoing: ['A'] }).notDoing).toEqual(['b', 'c']);
  expect(editDefinition({ title: 't', aliases: [], keywords: [], notDoing: ['a'] }, { clearNotDoing: true }).notDoing).toEqual([]);
  expect(editDefinition({ title: 't', aliases: [], keywords: [], notDoing: ['a'] }, {}).notDoing).toBeUndefined();

  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await vault.write(path, (await read(vault)).replace('status: active', 'status: active\nnot_doing: 温室は建てない'));
  expect((await readProjects(config))[0]!.not_doing).toEqual(['温室は建てない']);
  await vault.write(path, (await read(vault)).replace('not_doing: 温室は建てない', `not_doing: [${Array.from({ length: 6 }, (_, i) => `行${i}`).join(', ')}]`));
  expect((await readProjects(config))[0]!.not_doing).toHaveLength(6);
  const issues = (await doctor(config)).issues;
  expect(issues.filter(i => i.includes('やらないこと'))).toEqual(['やらないことは5件まで・1件100文字までにしてください（1行1件の一覧で書いてください。AIへは先頭の5件・各100文字だけを渡します）: 10_projects/garden/project.md']);
  expect(issues.join(' ')).not.toContain('プロジェクト定義が不正です');
});

test('やらないことは整理のAIへ引用データとして渡すが、登録簿のハッシュには含めず、書き換えても再関連付けしない', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  const before = await readProjects(config);
  const input = { id: 'IN-01J00000000000000000000000', kind: 'memo', source: 'cli', occurred_at: '2026-10-01T10:00:00Z', received_at: '2026-10-01T10:00:00Z', origin: 'user-note', text: '苗を買った', path: '00_inbox/x.md' } as Input;
  expect(buildOrganizePrompt(input, before)).not.toContain('not_doing');
  await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: 'トマトの苗を植えた' });
  await organize(config, new MockLlm());
  await setProjectDefinition(config, { projectId: 'garden', title: '家庭菜園', aliases: [], keywords: [], notDoing: ['温室は建てない'], expectedHash: hash(await read(vault)), source: 'cli' });
  const after = await readProjects(config);
  expect(projectRegistryHash(after)).toBe(projectRegistryHash(before));
  const prompt = buildOrganizePrompt(input, after);
  expect(prompt).toContain('"not_doing":["温室は建てない"]');
  expect(prompt).toContain('existing_projectsのnot_doingは、本人がそのプロジェクトで「やらない」と決めた範囲の外');
  // 帰属未確定のメモがあっても、やらないことだけの変更ではモデルを呼ばない。
  const llm = { complete: vi.fn(async () => { throw new Error('呼ばない'); }) };
  await organize(config, llm as never);
  expect(llm.complete).not.toHaveBeenCalled();
});

test('やらないことを足して整理のプロンプトが上限を超えるときは、望む結果より先にやらないことを外して整理し直す', async () => {
  const { config } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園', outcome: '夏に収穫する', not_doing: ['温室は建てない'] });
  await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '苗を買った' });
  const prompts: string[] = [], mock = new MockLlm();
  const llm = { complete: async (prompt: string, options: never) => { prompts.push(prompt); if (prompt.includes('"not_doing"')) throw new PromptTooLargeError(); return mock.complete(prompt, options); } };
  await organize(config, llm as never);
  // 一覧用の見出しの指示を最初に外し、それでも超えるときにやらないことを外す。
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain('温室は建てない');
  expect(prompts[2]).not.toContain('温室は建てない');
  expect(prompts[2]).toContain('夏に収穫する');
  expect((await readReceipts(config)).map(r => r.status)).toEqual(['organized']);
});

test('NOWとresumeの望む結果の後にやらないことを示し、手で書き換えた定義はcycleでNOWに反映する', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園', outcome: '夏に収穫する' });
  await capture(config, { source: 'cli', kind: 'work-summary', project: 'garden', occurredAt: '2026-10-01T10:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const nowPath = '10_projects/garden/NOW.md';
  await setProjectDefinition(config, { projectId: 'garden', title: '家庭菜園', aliases: [], keywords: [], notDoing: ['温室は建てない — 置き場がない'], expectedHash: hash(await read(vault)), source: 'cli' });
  expect(await vault.read(nowPath)).toContain('<!-- ctx:auto:start -->\n# 望む結果（本人が書いた完了の基準）\n- 夏に収穫する\n\n# やらないこと（本人が決めた範囲の外）\n- 温室は建てない — 置き場がない\n\n# 現在地\n');
  const resumed = await resume(config, 'garden');
  expect(resumed.match(/# やらないこと/g)).toHaveLength(1);
  expect(resumed.indexOf('# やらないこと')).toBeGreaterThan(resumed.indexOf('# 望む結果'));
  expect(resumed.indexOf('# やらないこと')).toBeLessThan(resumed.indexOf('# 現在地'));
  // 手で書き換えた定義は、resumeは今の定義を示し、次のcycleでNOWの欄を合わせる（モデルは呼ばない）。
  await vault.write(path, (await read(vault)).replace(/\nnot_doing:\n {2}- [^\n]*/, '\nnot_doing: [品種改良]'));
  expect(await resume(config, 'garden')).toContain('# やらないこと（本人が決めた範囲の外）\n- 品種改良\n');
  expect(await resume(config, 'garden')).not.toContain('温室は建てない');
  const llm = { complete: vi.fn(async () => { throw new Error('呼ばない'); }) };
  // 似た行の判定（dedupe）は新しい行をモデルに見せるので、ここでは止めて定義の反映だけを見る。
  await runCycle({ ...config, dedupe: { ...config.dedupe!, enabled: false } }, llm);
  expect(llm.complete).not.toHaveBeenCalled();
  expect(await vault.read(nowPath)).toContain('# やらないこと（本人が決めた範囲の外）\n- 品種改良\n\n# 現在地');
});

test('次の一手を「やらないと決めたこと」として外すと、当たった行を記録し、次の整理で例として渡す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'garden', title: '家庭菜園', not_doing: ['温室は建てない'] });
  await capture(config, { source: 'cli', kind: 'work-summary', project: 'garden', occurredAt: '2026-10-01T10:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const item = (await readNowItems(vault, 'garden'))!.items.find(i => i.text === '温室を建てる')!;
  const base = { projectId: 'garden', itemKey: item.key, action: 'exclude' as const, source: 'cli' };
  // 行の指定は「やらないと決めたこと」のときだけで、そのときは必須。今の定義にない行は断る。
  await expect(setItemResolution(config, { ...base, reason: 'out-of-scope' })).rejects.toThrow('当たる行を1つ指定');
  await expect(setItemResolution(config, { ...base, reason: 'misread', notDoingLine: '温室は建てない' })).rejects.toThrow('当たる行を1つ指定');
  await expect(setItemResolution(config, { ...base, reason: 'out-of-scope', notDoingLine: '品種改良' })).rejects.toThrow('やらないことの行が見つかりません');
  await setItemResolution(config, { ...base, reason: 'out-of-scope', notDoingLine: '温室は建てない', sourceEventId: 'cli:1' });
  const record = (await readItemResolutions(vault)).at(-1)!;
  expect(record).toMatchObject({ reason: 'out-of-scope', not_doing_line: '温室は建てない' });
  expect((await readNowItems(vault, 'garden'))!.items.find(i => i.key === item.key)!.resolution).toMatchObject({ action: 'exclude', reason: 'out-of-scope', not_doing_line: '温室は建てない' });
  expect(await vault.read('10_projects/garden/NOW.md')).toContain('— 理由: やらないと決めたこと「温室は建てない」');
  expect(await buildHistory(config, 'garden')).toContain('誤りとして外した（やらないと決めたこと「温室は建てない」）');
  // 同じ受付の再送は、同じ行のときだけ同じ記録。
  expect(await setItemResolution(config, { ...base, reason: 'out-of-scope', notDoingLine: '温室は建てない', sourceEventId: 'cli:1' })).toMatchObject({ deduped: true });
  // 次の整理（同じプロジェクトの別のメモ）で、外した例として当たった行を添えて渡す。
  await capture(config, { source: 'cli', project: 'garden', occurredAt: '2026-10-02T10:00:00Z', text: '温室の見積もりを取る' });
  const prompts: string[] = [], mock = new MockLlm();
  const llm = { complete: async (prompt: string, options: never) => { prompts.push(prompt); return mock.complete(prompt, options); } } as never;
  await organize(config, llm);
  expect(prompts.at(-1)).toContain('"reason":"out-of-scope","text":"温室を建てる","not_doing":"温室は建てない","own":false');
  expect(prompts.at(-1)).toContain('out-of-scope（本人が「やらない」と決めた範囲の外。not_doingは当たった行）');
  // 行を後で消しても、外した記録はそのまま残る。ただし整理のモデルには、もう避ける例として渡さない。
  await setProjectDefinition(config, { projectId: 'garden', title: '家庭菜園', aliases: [], keywords: [], notDoing: [], expectedHash: hash(await read(vault)), source: 'cli' });
  expect(await vault.read('10_projects/garden/NOW.md')).toContain('— 理由: やらないと決めたこと「温室は建てない」');
  await capture(config, { source: 'cli', project: 'garden', occurredAt: '2026-10-03T10:00:00Z', text: '温室の部品を調べる' });
  await organize(config, llm);
  expect(prompts.at(-1)).toContain('温室の部品を調べる');
  expect(prompts.at(-1)).not.toContain('"reason":"out-of-scope"');
});

test('Inputからやらないことを変更・作成・採用でき、送らない変更では消さない。外す依頼には当たった行を添える', async () => {
  const { config, vault } = await workflowSetup(roots);
  expect(intakeFeatures(config)).toMatchObject({ project_not_doing: { max_items: 5, max_chars: 100, exclusion_reason: 'out-of-scope' } });
  await addProject(config, { id: 'garden', title: '家庭菜園', not_doing: ['温室は建てない'] });
  const fields = { operation: 'project-definition', project_id: 'garden', title: '家庭菜園', aliases: ['菜園'], keywords: [], confirmed: true };
  await packet(config, { ...fields, project_hash: hash(await read(vault)), not_doing: ['1', '2', '3', '4', '5', '6'] }, '');
  expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, project_hash: hash(await read(vault)) }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readProjects(config))[0]).toMatchObject({ aliases: ['菜園'], not_doing: ['温室は建てない'] });
  await packet(config, { ...fields, project_hash: hash(await read(vault)), not_doing: ['温室は建てない', ' 品種改良 '] }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readProjects(config))[0]).toMatchObject({ not_doing: ['温室は建てない', '品種改良'] });
  expect((await readIntakeReceipts(config)).map(r => r.result)).toEqual(expect.arrayContaining([expect.objectContaining({ changed: ['not_doing'] })]));
  // 作成。
  const id = 'project-01jabcdefghjkmnpqrstvwxyz0';
  await packet(config, { operation: 'project-create', project_id: id, title: '読書', aliases: [], keywords: [], not_doing: ['電子書籍は買わない'], confirmed: true }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readProjects(config)).find(p => p.id === id)).toMatchObject({ not_doing: ['電子書籍は買わない'] });
  await expect(createProject(config, { projectId: 'project-01jabcdefghjkmnpqrstvwxyz1', title: '別', aliases: [], keywords: [], notDoing: ['あ'.repeat(101)], occurredAt: '2026-10-03T10:00:00Z', source: 'cli' })).rejects.toThrow('100文字まで');
  // 却下にやらないことは付けられない。
  await packet(config, { operation: 'project-reject', candidate_id: 'PCAN-' + 'A'.repeat(26), candidate_hash: 'a'.repeat(64), confirmation_token: 'b'.repeat(64), not_doing: ['x'], confirmed: true }, '');
  expect((await ingest(config)).rejected).toBe(1);
  // 外す依頼は、「やらないと決めたこと」のときだけ行を添える。
  const item = { operation: 'item-resolution', project_id: 'garden', item_key: 'a'.repeat(64), action: 'exclude', confirmed: true };
  await packet(config, { ...item, reason: 'out-of-scope' }, '');
  expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...item, reason: 'misread', not_doing_line: '温室は建てない' }, '');
  expect((await ingest(config)).rejected).toBe(1);
});
