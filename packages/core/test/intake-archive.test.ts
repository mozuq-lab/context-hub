import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { Vault, hash } from '../src/storage.js';
import { readInputs } from '../src/capture.js';
import { ingest, archiveIntake, readIntakeArchive, intakeFeatures } from '../src/intake.js';
import { doctor } from '../src/doctor.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm } from '../src/llm.js';
import { validateConfig } from '../src/config.js';
import { vaultUsage, usageNoticeable, usageLine, APP_READ_LIMITS } from '../src/vault-usage.js';
import type { HubConfig } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const DAY = 86_400_000;
const later = (days: number) => new Date(Date.now() + days * DAY);

/** 受け付け済みの依頼を1件作る。 */
async function accepted(config: HubConfig, text = 'メモの本文') {
  const p = await packet(config, {}, text);
  expect((await ingest(config)).accepted).toBe(1);
  return p;
}

test('受け付けて日数の過ぎた依頼を月ごとにまとめ、依頼のファイルと受領記録を消す（原文は残る）', async () => {
  const { config, vault } = await workflowSetup(roots);
  const old = await accepted(config, '古いメモ');
  const ack = (await vault.read(`90_system/intake/${old.requestId}.json`))!, raw = (await vault.read(old.path))!;
  // 受け付けたばかりの依頼はまとめない。
  expect((await archiveIntake(config)).archived).toBe(0);
  // 数えるだけ（dry-run）では何も変えない。
  const preview = await archiveIntake(config, { now: later(91), dryRun: true });
  expect(preview).toMatchObject({ dryRun: true, archived: 1, olderThanDays: 90 });
  expect(await vault.read(old.path)).toBe(raw);
  const result = await archiveIntake(config, { now: later(91) });
  expect(result.archived).toBe(1);
  const [month] = Object.keys(result.months);
  expect(month).toMatch(/^\d{4}-\d{2}$/);
  expect(await vault.read(old.path)).toBeUndefined();
  expect(await vault.read(`90_system/intake/${old.requestId}.json`)).toBeUndefined();
  // まとめには依頼の本文と受領記録がそのまま残る。
  const line = JSON.parse((await vault.read(`90_system/intake-archive/${month}.jsonl`))!.trim());
  expect(line.raw).toBe(raw);
  expect(line.request_hash).toBe(hash(raw));
  expect(line.receipt).toEqual(JSON.parse(ack));
  expect((await readIntakeArchive(vault)).entries.get(old.requestId)?.requestHash).toBe(hash(raw));
  // 原文は動かさない。
  expect((await readInputs(config)).map(i => i.text)).toEqual(['古いメモ']);
  expect((await doctor(config)).issues).toEqual([]);
  // 2回目は何もしない。
  expect((await archiveIntake(config, { now: later(91) })).archived).toBe(0);
});

test('まとめない依頼: 受付待ち・断った依頼・受け付けた後に内容が変わった依頼', async () => {
  const { config, vault } = await workflowSetup(roots);
  const changed = await accepted(config, '受け付けた後に変わる');
  await vault.write(changed.path, (await vault.read(changed.path))!.replace('受け付けた後に変わる', '別の内容'));
  await utimes(join(config.vaultPath, changed.path), new Date(0), new Date(0));
  const refused = await packet(config, { operation: 'correct', target_id: 'IN-' + '0'.repeat(26) }, '存在しない対象の訂正');
  await ingest(config);
  const waiting = await packet(config, {}, 'まだ受け付けていない');
  const result = await archiveIntake(config, { now: later(400) });
  expect(result.archived).toBe(0);
  for (const p of [changed, refused, waiting]) expect(await vault.read(p.path)).toBeDefined();
  // 添えたファイルの受け渡し場所に何か残っている依頼もまとめない（フォルダーが残っていても止まらない）。
  const withFile = await packet(config, {}, 'ファイルが残っている'), withFolder = await packet(config, {}, 'フォルダーが残っている');
  await ingest(config);
  await vault.write(`Input/files/${withFile.requestId}`, 'x');
  await mkdir(join(config.vaultPath, 'Input/files', withFolder.requestId, 'inner'), { recursive: true });
  await archiveIntake(config, { now: later(400) });
  for (const p of [withFile, withFolder]) expect(await vault.read(p.path)).toBeDefined();
});

test('上限を超えた分は次の回に回し、日数の下限より短い指定は断る', async () => {
  const { config } = await workflowSetup(roots);
  for (const text of ['1件目', '2件目', '3件目']) await packet(config, {}, text);
  await ingest(config);
  expect(await archiveIntake(config, { now: later(91), limit: 2 })).toMatchObject({ archived: 2, deferred: 1 });
  expect(await archiveIntake(config, { now: later(91), limit: 2 })).toMatchObject({ archived: 1, deferred: 0 });
  await expect(archiveIntake(config, { olderThanDays: 7 })).rejects.toThrow('30〜3650日');
});

test('まとめた依頼の写しが同期で戻っても受け付け直さず片付け、内容が違えば競合にする', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await accepted(config, 'まとめるメモ');
  const raw = (await vault.read(p.path))!;
  await archiveIntake(config, { now: later(91) });
  // 同じ内容が戻ってきた。
  await vault.create(p.path, raw); await utimes(join(config.vaultPath, p.path), new Date(0), new Date(0));
  const again = await ingest(config);
  expect(again).toMatchObject({ accepted: 0, deduped: 1 });
  expect(await vault.read(p.path)).toBeUndefined();
  expect(await readInputs(config)).toHaveLength(1);
  // 同じ受付IDで内容の違う依頼。
  await vault.create(p.path, raw.replace('まとめるメモ', '書き換えたメモ')); await utimes(join(config.vaultPath, p.path), new Date(0), new Date(0));
  expect((await ingest(config)).conflicts).toEqual([p.path]);
  expect(await vault.read(p.path)).toBeDefined();
  expect(await readInputs(config)).toHaveLength(1);
});

test('途中で止まったまとめ（まとめは書いたが元のファイルが残った）は次の回が片付ける', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await accepted(config);
  const remove = Vault.prototype.remove;
  vi.spyOn(Vault.prototype, 'remove').mockImplementation(async function (this: Vault, path) { if (path === p.path) throw new Error('停止'); return remove.call(this, path); });
  await expect(archiveIntake(config, { now: later(91) })).rejects.toThrow('停止');
  vi.restoreAllMocks();
  expect(await vault.read(p.path)).toBeDefined();
  expect((await readIntakeArchive(vault)).entries.has(p.requestId)).toBe(true);
  // 受付は受け付け直さず、次の回が残りを片付ける。
  expect((await ingest(config)).accepted).toBe(0);
  expect(await archiveIntake(config, { now: later(91) })).toMatchObject({ archived: 0, cleaned: 1 });
  expect(await vault.read(p.path)).toBeUndefined();
  expect(await vault.read(`90_system/intake/${p.requestId}.json`)).toBeUndefined();
  expect(await readInputs(config)).toHaveLength(1);
});

test('受領記録だけが残った途中のまとめも片付ける', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await accepted(config);
  const remove = Vault.prototype.remove;
  vi.spyOn(Vault.prototype, 'remove').mockImplementation(async function (this: Vault, path) { if (path.startsWith('90_system/intake/REQ-')) throw new Error('停止'); return remove.call(this, path); });
  await expect(archiveIntake(config, { now: later(91) })).rejects.toThrow('停止');
  vi.restoreAllMocks();
  expect(await vault.read(p.path)).toBeUndefined();
  expect(await archiveIntake(config, { now: later(91) })).toMatchObject({ archived: 0, cleaned: 1 });
  expect(await vault.read(`90_system/intake/${p.requestId}.json`)).toBeUndefined();
});

test('読めないまとめの行はdoctorで示す（隠しファイルは数えない）', async () => {
  const { config, vault } = await workflowSetup(roots);
  await vault.write('90_system/intake-archive/2026-10.jsonl', '{"broken":true}\n');
  await vault.write('90_system/intake-archive/.DS_Store', 'x');
  const issues = (await doctor(config)).issues.filter(i => i.includes('まとめ'));
  expect(issues).toEqual(['受け付けた依頼のまとめを読めません: 90_system/intake-archive/2026-10.jsonl:1']);
});

test('受付IDだけ読めるまとめの行の依頼は、同期で戻っても受け付け直さず、まとめ直しもしない', async () => {
  const { config, vault } = await workflowSetup(roots);
  const p = await accepted(config, 'まとめるメモ');
  const raw = (await vault.read(p.path))!;
  const { months } = await archiveIntake(config, { now: later(91) });
  const path = `90_system/intake-archive/${Object.keys(months)[0]}.jsonl`;
  // 行の形が崩れた（受領記録の形が変わったなど）が、受付IDは読める。
  const line = JSON.parse((await vault.read(path))!.trim());
  await vault.write(path, JSON.stringify({ ...line, receipt: { broken: true } }) + '\n');
  expect((await readIntakeArchive(vault)).unreadable.has(p.requestId)).toBe(true);
  await vault.create(p.path, raw); await utimes(join(config.vaultPath, p.path), new Date(0), new Date(0));
  // 受付は受付ID・hashだけを読むので、受け付け済みとして扱う。行を確かめられないので、戻ってきた写しは消さない。
  expect(await ingest(config)).toMatchObject({ accepted: 0, deduped: 1 });
  expect(await vault.read(p.path)).toBe(raw);
  expect((await archiveIntake(config, { now: later(91) })).archived).toBe(0);
  // hashも読めない行では、受け付けたかを確かめられないので競合にする（受け付け直さない）。
  await vault.write(path, JSON.stringify({ ...line, request_hash: 'broken' }) + '\n');
  expect(await ingest(config)).toMatchObject({ accepted: 0, conflicts: [p.path] });
  expect(await readInputs(config)).toHaveLength(1);
  expect(await vault.read(p.path)).toBe(raw);
  expect((await archiveIntake(config, { now: later(91) })).archived).toBe(0);
});

test('設定で有効にすると、確かめた復元点が新しいときだけcycleがまとめる', async () => {
  const { config, vault } = await workflowSetup(roots);
  const auto = validateConfig({ ...config, intake: { archiveAfterDays: 30 } });
  expect(() => validateConfig({ ...config, intake: { archiveAfterDays: 7 } })).toThrow();
  expect(intakeFeatures(auto)).toMatchObject({ intake_archive: { after_days: 30 } });
  expect(intakeFeatures(config)).not.toHaveProperty('intake_archive');
  const p = await accepted(auto);
  const now = later(31);
  const skipped = await runCycle(auto, new MockLlm(), {}, { now });
  expect(skipped.archive).toMatchObject({ skipped: expect.stringContaining('復元点') });
  expect(await vault.read(p.path)).toBeDefined();
  const point = new Date(now.getTime() - DAY).toISOString();
  await vault.write('90_system/backup-checks/BKC-00000000000000000000000001.json', JSON.stringify({ schema_version: 1, id: 'BKC-00000000000000000000000001', archive: 'vault-20261001-033000.tar.gz', archive_created_at: point, archive_bytes: 10, checked_at: point, status: 'ok', restored: { files: 9, inputs: 1, projects: 0, receipts: 1 }, live: { inputs: 1, projects: 0 }, verify_max_age_days: 7, issues: [], notes: [] }));
  // 最後の確認で復元できなかったときは、それより前の復元点が新しくてもまとめない。
  const failed = { schema_version: 1, id: 'BKC-00000000000000000000000002', archive: 'vault-20261002-033000.tar.gz', archive_created_at: point, archive_bytes: 10, checked_at: point, status: 'failed', restored: { files: 0, inputs: 0, projects: 0, receipts: 0 }, live: { inputs: 1, projects: 0 }, verify_max_age_days: 7, issues: ['展開できません'], notes: [] };
  await vault.write('90_system/backup-checks/BKC-00000000000000000000000002.json', JSON.stringify(failed));
  expect((await runCycle(auto, new MockLlm(), {}, { now })).archive).toMatchObject({ skipped: expect.stringContaining('復元できなかった') });
  expect(await vault.read(p.path)).toBeDefined();
  await vault.remove('90_system/backup-checks/BKC-00000000000000000000000002.json');
  const done = await runCycle(auto, new MockLlm(), {}, { now });
  expect(done.archive).toMatchObject({ archived: 1 });
  expect(await vault.read(p.path)).toBeUndefined();
  // 手で設定しない間はcycleはまとめない。
  const plain = await runCycle(config, new MockLlm(), {}, { now: later(400) });
  expect(plain.archive).toBeUndefined();
});

test('アプリが読む件数の見通しは、アプリと同じ規則で数え、上限に近いときだけHOMEに出す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await accepted(config);
  await vault.write('90_system/receipts/events/x.json', '{}');
  await vault.write('90_system/intake-archive/2026-10.jsonl', '');
  await vault.write('.obsidian/app.json', '{}');
  await vault.write('NOTES.md', '# アプリはVault直下のこのファイルを読まない');
  const usage = await vaultUsage(config);
  const counted = usage.folders.map(f => f.folder);
  expect(counted).not.toContain('90_system/receipts');
  expect(counted).toContain('Input');
  expect(counted).not.toContain('NOTES.md');
  expect(usage.recentFiles).toBeGreaterThanOrEqual(2);
  expect(usage.limits).toEqual(APP_READ_LIMITS);
  expect(usageNoticeable(usage)).toBe(false);
  expect(usageNoticeable({ ...usage, files: 12_000 })).toBe(true);
  expect(usageNoticeable({ ...usage, files: 1000, recentFiles: 3000, daysToLimit: 190 })).toBe(false);
  expect(usageNoticeable({ ...usage, files: 1000, recentFiles: 3300, daysToLimit: 172 })).toBe(true);
  expect(usageLine({ ...usage, files: 12_340, recentFiles: 610, daysToLimit: 375 })).toContain('12,340件 / 上限 20,000件');
  // 上限に達したかは件数・大きさで決め、見通しが0日でもまだなら達したとは書かない。
  expect(usageLine({ ...usage, files: 19_990, recentFiles: 600, daysToLimit: 0 })).toContain('1日もたたずに上限');
  expect(usageLine({ ...usage, files: 20_000, recentFiles: 0, daysToLimit: null })).toContain('上限に達しています');
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).not.toContain('アプリが読む記録ファイル');
  // 依頼を自動でまとめる設定では、依頼のファイルと受領記録は増え続けないので、増え方に数えない（この依頼のファイルの更新時刻は古いので、受領記録の1件だけが減る）。
  expect((await vaultUsage({ ...config, intake: { archiveAfterDays: 30 } })).recentFiles).toBe(usage.recentFiles - 1);
  // アプリが読めない1MiBを超えるファイルは、件数には数えるが大きさには入れない。
  const before = await vaultUsage(config);
  await vault.write('90_system/padding/huge.md', 'x'.repeat(2 * 1_048_576));
  expect(await vaultUsage(config)).toMatchObject({ files: before.files + 1, bytes: before.bytes });
  // 大きさが上限の半分を超えると、HOMEの「受領と整理状況」に見通しと片付け方を出す。
  for (let i = 0; i < 34; i++) await vault.write(`90_system/padding/large-${i}.md`, 'x'.repeat(1_000_000));
  const home = (await rebuildDashboard(config), await vault.read('HOME.md'))!;
  expect(home.split('## 受領と整理状況')[1]).toContain('アプリが読む記録ファイル');
  expect(home).toContain('`ctx intake archive`');
});
