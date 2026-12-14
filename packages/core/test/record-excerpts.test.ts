import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { doctor } from '../src/doctor.js';
import { ingest, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { rebuildReferences, buildReferences } from '../src/references.js';
import { hash } from '../src/storage.js';
import { EXCERPT_HIDDEN, activeExcerpts, excerptEntries, quoteIn, redactExcerpt, readRecordExcerpts, setRecordExcerpt } from '../src/record-excerpts.js';
import { readProjects } from '../src/projects.js';
import { secretSettings } from '../src/secrets.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

const at = (iso: string) => ({ occurredAt: iso, receivedAt: iso });
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'home', title: '家のこと' });
  const summary = await capture(config, { source: 'cli', kind: 'work-summary', tool: 'codex', project: 'hub', ...at('2026-12-01T01:00:00Z'), text: '## 現在地\n- 試作が動いた\n\n## 判断\n同期は書き込みの順番を\n変えることで直した。\nロックは使わない。' });
  const memo = await capture(config, { source: 'cli', ...at('2026-12-02T01:00:00Z'), text: '鍵は sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 を使う。午後に試す。' });
  return { config, vault, summary, memo };
}

test('本文にそのまま含まれる文だけを抜き書きにし、改行と空白の違いは同じとみなす', () => {
  expect(quoteIn('同期は書き込みの順番を\n変えることで直した。', '同期は書き込みの順番を 変えることで直した。')).toBe(true);
  expect(quoteIn('同期は書き込みの順番を\n変えることで直した。', '同期は書き込みの順序を変えた')).toBe(false);
  expect(quoteIn('本文', '   ')).toBe(false);
});

test('抜き書きは元の記録に付いてREFERENCES.mdに並び、訂正で文が消えたら示し、外せる', async () => {
  const { config, vault, summary } = await fixture();
  const first = await setRecordExcerpt(config, { action: 'add', inputId: summary.inputId, quote: '同期は書き込みの順番を\n変えることで直した。', note: '同期の不具合の直し方', source: 'cli' });
  expect(first).toMatchObject({ action: 'add', inputId: summary.inputId, deduped: false });
  await rebuildReferences(config);
  let refs = (await vault.read('10_projects/hub/REFERENCES.md'))!;
  expect(refs).toContain('抜き書き 1件');
  expect(refs).toContain('## 抜き書き（1件）');
  expect(refs).toMatch(/- \d{4}-\d{2}-\d{2} 「同期は書き込みの順番を 変えることで直した。」 — 同期の不具合の直し方 — \[IN-[^\]]+\]\(\.\.\/\.\.\/[^)]+\)\n/);
  // 同じ文（空白の違いは同じ）は2回足さない。本文にない文は断る。
  await expect(setRecordExcerpt(config, { action: 'add', inputId: summary.inputId, quote: '同期は書き込みの順番を 変えることで直した。', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'excerpt-refused', cause: 'duplicate' } });
  await expect(setRecordExcerpt(config, { action: 'add', inputId: summary.inputId, quote: 'ロックを使う', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'excerpt-refused', cause: 'not-found' } });
  // 訂正で文が消えても抜き書きは残り、元の文が変わったことを示す。訂正の後の本文からも抜き書きにできる（訂正のIDを指定しても元の記録に付く）。
  const corrected = await correctInput(config, summary.inputId, { text: '## 現在地\n- 試作が動いた\n\n## 判断\nロックは使わない。キューで直した。', source: 'cli', occurredAt: '2026-12-03T01:00:00Z' });
  const second = await setRecordExcerpt(config, { action: 'add', inputId: corrected.inputId, quote: 'キューで直した。', project: 'home', source: 'cli' });
  expect(second.inputId).toBe(summary.inputId);
  const { entries } = excerptEntries((await readRecordExcerpts(vault)).records, await readInputs(config), await readProjects(config));
  expect(entries.map(e => [e.quote, e.projectId, e.changed])).toEqual([['キューで直した。', 'home', false], ['同期は書き込みの順番を\n変えることで直した。', 'hub', true]]);
  await rebuildReferences(config);
  refs = (await vault.read('10_projects/hub/REFERENCES.md'))!;
  expect(refs).toContain('元の記録が訂正され、この文は最新の本文にありません');
  expect(refs).not.toContain('キューで直した');
  // 資料のないプロジェクトにも、抜き書きがあればREFERENCES.mdを作る。
  expect((await vault.read('10_projects/home/REFERENCES.md'))!).toContain('「キューで直した。」');
  // 外すと一覧から消え、もう一度外すことはできない。
  await setRecordExcerpt(config, { action: 'remove', excerptId: first.excerptId, source: 'cli' });
  await expect(setRecordExcerpt(config, { action: 'remove', excerptId: first.excerptId, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'excerpt-refused', cause: 'unchanged' } });
  expect([...activeExcerpts((await readRecordExcerpts(vault)).records).keys()]).toEqual([second.excerptId]);
  expect(await buildReferences(config, 'hub')).not.toContain('## 抜き書き');
});

test('REFERENCES.mdの抜き書きとひとことは伏せ字を通し、メモ以外・見つからない記録・ないプロジェクトは理由付きで断る', async () => {
  const { config, vault, memo } = await fixture();
  await setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: '鍵は sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 を使う。', project: 'hub', source: 'cli' });
  await rebuildReferences(config);
  let refs = (await vault.read('10_projects/hub/REFERENCES.md'))!;
  expect(refs).toContain(EXCERPT_HIDDEN);
  expect(refs).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
  // 鍵の接頭辞を除いた部分だけを抜き書きにしても、元の本文の全体で確かめて伏せる。秘密情報にかからない抜き書きはそのまま。
  const tail = await setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: 'abcdefghijklmnopqrstuvwxyz0123456789 を使う。', project: 'hub', source: 'cli' });
  await setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: '午後に試す。', project: 'hub', source: 'cli' });
  await rebuildReferences(config);
  refs = (await vault.read('10_projects/hub/REFERENCES.md'))!;
  expect(refs).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
  expect(refs).toContain('「午後に試す。」');
  expect(redactExcerpt('abcdefghijklmnopqrstuvwxyz0123456789', ['鍵は sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 を使う。'], secretSettings(config))).toBe(EXCERPT_HIDDEN);
  await setRecordExcerpt(config, { action: 'remove', excerptId: tail.excerptId, source: 'cli' });
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', ...at('2026-12-05T01:00:00Z'), text: '見積もりを送る' });
  await expect(setRecordExcerpt(config, { action: 'add', inputId: action.inputId, quote: '見積もり', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'excerpt-refused', cause: 'kind' } });
  await expect(setRecordExcerpt(config, { action: 'add', inputId: 'IN-01JZ0000000000000000000000', quote: '見積もり', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'excerpt-refused', cause: 'missing' } });
  await expect(setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: '午後に試す', project: 'nothing-here', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'excerpt-refused', cause: 'project' } });
  await expect(setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: '。', source: 'cli' })).rejects.toThrow('文字を含めて');
  await expect(setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: '午後に試す。', note: '二行\n目', source: 'cli' })).rejects.toThrow();
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、断る理由を残し、不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault, summary } = await fixture();
  expect(intakeFeatures(config).operations).toContain('record-excerpt');
  expect(intakeFeatures(config).record_excerpts).toEqual({ quote_max_chars: 600, note_max_chars: 80, min_letters: 2 });
  const fields = { operation: 'record-excerpt', source: 'flutter', action: 'add', input_id: summary.inputId, note: '残す理由', confirmed: true };
  // 本文が空・外す依頼に本文があるものは形式の誤りとして断る。
  await packet(config, fields, ''); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, 'ロックは使わない。\n');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'record-excerpt', result: { action: 'add', inputId: summary.inputId, deduped: false } });
  const added = (receipt.result as { excerptId: string }).excerptId;
  expect((await readRecordExcerpts(vault)).records).toMatchObject([{ action: 'add', source: 'flutter', source_event_id: p.requestId, quote: 'ロックは使わない。', note: '残す理由' }]);
  // 本文にない文は理由付きで断る。
  const missing = await packet(config, fields, 'ロックを使う。');
  expect((await ingest(config)).rejected).toBe(1);
  expect(intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(missing.path)}.json`))!)).reason).toEqual({ code: 'excerpt-refused', cause: 'not-found' });
  // 外す。
  await packet(config, { operation: 'record-excerpt', source: 'flutter', action: 'remove', excerpt_id: added, confirmed: true }, 'x'); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { operation: 'record-excerpt', source: 'flutter', action: 'remove', excerpt_id: added, confirmed: true }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect(activeExcerpts((await readRecordExcerpts(vault)).records).size).toBe(0);

  await vault.write('90_system/record-excerpts/EXC-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('抜き書きの記録が不正です: 90_system/record-excerpts/EXC-01JZ0000000000000000000000.json');
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).toContain('- [抜き書きの記録が不正です](90_system/record-excerpts/EXC-01JZ0000000000000000000000.json)');
});

test('プロジェクトを指定していないメモの抜き書きは、AIが結び付けたプロジェクトのREFERENCES.mdに載る', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール', keywords: ['集約'] });
  const memo = await capture(config, { source: 'cli', ...at('2026-12-03T01:00:00Z'), text: '集約の設計メモ。書き込みは一か所にまとめる。' });
  await organize(config, new MockLlm());
  await setRecordExcerpt(config, { action: 'add', inputId: memo.inputId, quote: '書き込みは一か所にまとめる。', source: 'cli' });
  await rebuildReferences(config);
  expect((await vault.read('10_projects/hub/REFERENCES.md'))!).toContain('「書き込みは一か所にまとめる。」');
  // 結び付けの手がかりを渡さなければ（AIの読み取りを使わなければ）、どのプロジェクトにも載らない。
  expect(excerptEntries((await readRecordExcerpts(vault)).records, await readInputs(config), await readProjects(config)).entries[0]!.projectId).toBeNull();
});
