import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture, readInputs } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { doctor } from '../src/doctor.js';
import { ingest, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { hash } from '../src/storage.js';
import { activeRevisits, dueRevisits, readRecordRevisits, revisitTitle, setRecordRevisit } from '../src/record-revisits.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

const at = (iso: string) => ({ occurredAt: iso, receivedAt: iso });
async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const memo = await capture(config, { source: 'cli', project: 'hub', ...at('2026-11-01T01:00:00Z'), text: '# 同期の設計を見直す案\n書き込みの順番を変える' });
  const summary = await capture(config, { source: 'cli', kind: 'work-summary', tool: 'codex', project: 'hub', ...at('2026-11-02T01:00:00Z'), text: '## 現在地\n- 試作が動いた' });
  return { config, vault, memo, summary };
}

test('また読む日が来た記録はHOMEの「今日読み返す」に出て、読んだと報告するまで残り、訂正のIDを指定しても元のメモに付く', async () => {
  const { config, vault, memo, summary } = await fixture();
  const corrected = await correctInput(config, memo.inputId, { text: '# 同期の設計を見直す案（改）\n書き込みの順番を変える', source: 'cli', occurredAt: '2026-11-03T01:00:00Z' });
  const first = await setRecordRevisit(config, { inputId: corrected.inputId, on: '2026-12-10', note: '月末の見直しの前に', source: 'cli' });
  expect(first).toMatchObject({ inputId: memo.inputId, on: '2026-12-10', deduped: false });
  await setRecordRevisit(config, { inputId: summary.inputId, on: '2026-12-20', source: 'cli' });

  const inputs = await readInputs(config), { records } = await readRecordRevisits(vault);
  const now = new Date('2026-12-12T00:00:00Z');
  const due = dueRevisits(records, inputs, config.timezone, now);
  expect(due.upcoming).toBe(1);
  expect(due.due).toEqual([expect.objectContaining({ inputId: memo.inputId, on: '2026-12-10', note: '月末の見直しの前に', title: '同期の設計を見直す案（改）', overdueDays: 2 })]);
  await rebuildDashboard(config, { now });
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('## 今日読み返す（1件）');
  expect(home).toContain(`- [同期の設計を見直す案（改）](${memo.path}) — `);
  expect(home).toContain(`「月末の見直しの前に」・2日前の予約日 / ${memo.inputId}`);

  // 同じ日を付け直しても重ねない（受付IDがないときは記録する）。日を進めると、その日まで出ない。
  await setRecordRevisit(config, { inputId: memo.inputId, on: '2026-12-15', source: 'cli' });
  expect(dueRevisits((await readRecordRevisits(vault)).records, inputs, config.timezone, now).due).toEqual([]);
  // 読んだら外れる。外す予約がなければ断る。
  await setRecordRevisit(config, { inputId: memo.inputId, on: null, reason: 'read', source: 'cli' });
  await expect(setRecordRevisit(config, { inputId: memo.inputId, on: null, reason: 'read', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'revisit-refused', cause: 'unchanged' } });
  expect([...activeRevisits((await readRecordRevisits(vault)).records).keys()]).toEqual([summary.inputId]);
  await rebuildDashboard(config, { now });
  expect((await vault.read('HOME.md'))!).not.toContain('## 今日読み返す');
});

test('判断した日時の順で最後の判断が効き、古い端末からの「読んだ」で後から付け直した予約を消さない', async () => {
  const { config, vault, memo } = await fixture();
  await setRecordRevisit(config, { inputId: memo.inputId, on: '2026-12-10', source: 'cli', decidedAt: '2026-12-01T00:00:00Z' });
  await setRecordRevisit(config, { inputId: memo.inputId, on: '2026-12-20', source: 'cli', decidedAt: '2026-12-05T00:00:00Z' });
  await setRecordRevisit(config, { inputId: memo.inputId, on: null, reason: 'read', source: 'flutter', sourceEventId: 'REQ-old', decidedAt: '2026-12-03T00:00:00Z' });
  expect(activeRevisits((await readRecordRevisits(vault)).records).get(memo.inputId)?.on).toBe('2026-12-20');
  // 時計の進んだ端末の判断は、記録した時刻より後にしない。
  const future = await setRecordRevisit(config, { inputId: memo.inputId, on: '2027-01-05', source: 'cli', decidedAt: '2099-01-01T00:00:00Z' });
  const record = (await readRecordRevisits(vault)).records.find(r => r.id === future.revisitId)!;
  expect(Date.parse(record.decided_at)).toBeLessThanOrEqual(Date.parse(record.created_at));
});

test('付けられるのはメモと作業要約だけで、見つからない記録・行動は理由付きで断り、ひとことは1行に限る', async () => {
  const { config, memo } = await fixture();
  const action = await capture(config, { source: 'cli', kind: 'action', project: 'hub', ...at('2026-11-05T01:00:00Z'), text: '見積もりを送る' });
  await expect(setRecordRevisit(config, { inputId: action.inputId, on: '2026-12-10', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'revisit-refused', cause: 'kind' } });
  await expect(setRecordRevisit(config, { inputId: 'IN-01JZ0000000000000000000000', on: '2026-12-10', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'revisit-refused', cause: 'missing' } });
  await expect(setRecordRevisit(config, { inputId: memo.inputId, on: '2026-12-10', note: '二行\n目', source: 'cli' })).rejects.toThrow();
  await expect(setRecordRevisit(config, { inputId: memo.inputId, on: null, source: 'cli' })).rejects.toThrow('理由');
  expect(revisitTitle('- [ ] 箇条書きの1行目\n2行目')).toBe('箇条書きの1行目');
  expect(revisitTitle('\n\n')).toBe('（本文なし）');
  expect(revisitTitle('あ'.repeat(70))).toBe(`${'あ'.repeat(59)}…`);
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、断る理由を残し、不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault, memo } = await fixture();
  expect(intakeFeatures(config).operations).toContain('record-revisit');
  expect(intakeFeatures(config).record_revisits).toEqual({ note_max_chars: 80, home_limit: 5, overdue_days: 7 });
  const fields = { operation: 'record-revisit', source: 'flutter', input_id: memo.inputId, on: '2026-12-10', note: '月末の前に', confirmed: true };
  await packet(config, { ...fields, reason: 'read' }, ''); expect((await ingest(config)).rejected).toBe(1);
  await packet(config, { ...fields, on: null }, ''); expect((await ingest(config)).rejected).toBe(1);
  const p = await packet(config, fields, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  expect(receipt).toMatchObject({ operation: 'record-revisit', result: { inputId: memo.inputId, on: '2026-12-10', deduped: false } });
  expect((await readRecordRevisits(vault)).records).toMatchObject([{ source: 'flutter', source_event_id: p.requestId, on: '2026-12-10', note: '月末の前に', decided_at: '2026-10-03T10:00:00.000Z' }]);
  // 同じ予約が重なっても、再試行させずに受け付ける。
  await packet(config, fields, '');
  expect(await ingest(config)).toMatchObject({ accepted: 1, rejected: 0 });
  expect((await readRecordRevisits(vault)).records).toHaveLength(1);
  // 読んだ。別の端末で先に読んでいても受け付ける。
  await packet(config, { ...fields, on: null, note: undefined, reason: 'read' }, '');
  await packet(config, { ...fields, on: null, note: undefined, reason: 'read' }, '');
  expect(await ingest(config)).toMatchObject({ accepted: 2, rejected: 0 });
  // 見つからない記録は理由付きで断る。
  const missing = await packet(config, { ...fields, input_id: 'IN-01JZ0000000000000000000000' }, '');
  expect((await ingest(config)).rejected).toBe(1);
  expect(intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(missing.path)}.json`))!)).reason).toEqual({ code: 'revisit-refused', cause: 'missing' });

  await vault.write('90_system/record-revisits/RRV-01JZ0000000000000000000000.json', '{"broken":true}\n');
  expect((await doctor(config)).issues).toContain('読み返しの予約の記録が不正です: 90_system/record-revisits/RRV-01JZ0000000000000000000000.json');
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).toContain('- [読み返しの予約の記録が不正です](90_system/record-revisits/RRV-01JZ0000000000000000000000.json)');
});
