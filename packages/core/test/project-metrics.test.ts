import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { doctor } from '../src/doctor.js';
import { ingest, intakeErrorSchema, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { buildWeeklyReview } from '../src/weekly-review.js';
import { hash } from '../src/storage.js';
import { latestMetrics, metricNumber, metricSeries, metricSummary, metricSummaryLabel, readMetricValues, readProjectMetrics, setMetricValue, setProjectMetrics, type Metric } from '../src/project-metrics.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  return { config, vault };
}
const metric = (extra: Partial<Metric> = {}): Metric => ({ id: 'MT-01JZ0000000000000000000000', name: '原稿', unit: '枚', direction: 'up', target: 300, ...extra });
const tomorrow = (tz: string) => new Date(Date.parse(`${new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(new Date())}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const points = (...pairs: [string, number][]) => pairs.map(([on, value]) => ({ on, value, note: null }));

test('今の値・7日の変化・目標日に届く見込みを、モデルを使わずに直近28日の進み方から計算する', () => {
  const series = points(['2026-11-20', 60], ['2026-12-01', 102], ['2026-12-14', 120]);
  const s = metricSummary(metric({ target_on: '2027-03-01' }), series, '2026-12-14');
  expect(s).toMatchObject({ current: { on: '2026-12-14', value: 120 }, change: 18, remaining: 180, reached: false, onTrack: true, daysSince: 0, stale: false });
  // 24日で60進んだ（1日2.5）ので、残り180は72日後。
  expect(s.projectedOn).toBe('2027-02-24');
  expect(metricSummaryLabel(s)).toBe('原稿 120/300枚（7日で+18）・目標日に届く見込み');
  const late = metricSummary(metric({ target_on: '2027-01-10' }), series, '2026-12-14');
  expect(metricSummaryLabel(late)).toBe('原稿 120/300枚（7日で+18）・今の進み方では目標日に届かない見込み（2027-02-24ごろ）');
  // 減らしたい数字。目標に届いたら残りは0。
  const down = metricSummary(metric({ name: '問い合わせ', unit: '件', direction: 'down', target: 0 }), points(['2026-12-01', 12], ['2026-12-10', 0]), '2026-12-14');
  expect(down).toMatchObject({ reached: true, remaining: 0, change: -12 });
  expect(metricSummaryLabel(down)).toBe('問い合わせ 0/0件（7日で−12）・目標に届きました');
  // 目標と逆に進んでいれば見込みは出さない。長く記録していない数字・置いてから記録のない数字は古いとみなす。
  expect(metricSummary(metric(), points(['2026-11-01', 100], ['2026-11-10', 90]), '2026-12-14')).toMatchObject({ projectedOn: null, stale: true, daysSince: 34 });
  expect(metricSummary(metric(), [], '2026-12-14', '2026-11-01')).toMatchObject({ current: null, stale: true });
  // 目標日があっても、直近の値が1つだけなら進み方が分からないので見込みを示さない。逆向きに進んでいれば届かない見込み。
  const single = metricSummary(metric({ target_on: '2027-03-01' }), points(['2026-12-14', 100]), '2026-12-14');
  expect(single).toMatchObject({ projectedOn: null, onTrack: null });
  expect(metricSummaryLabel(single)).toBe('原稿 100/300枚');
  expect(metricSummary(metric({ target_on: '2027-03-01' }), points(['2026-12-01', 100], ['2026-12-14', 90]), '2026-12-14')).toMatchObject({ projectedOn: null, onTrack: false });
  // 2099年より先になる見込みは示さず、届かない見込みとして扱う（日付として書けないため。HOMEを止めない）。
  const slow = metricSummary(metric({ target: 1e9, target_on: '2027-03-01' }), points(['2026-11-20', 100], ['2026-12-14', 101]), '2026-12-14');
  expect(slow).toMatchObject({ projectedOn: null, onTrack: false });
  // 7日の変化は14日前までの値と比べる。それより前の値しかなければ示さない。
  expect(metricSummary(metric(), points(['2026-10-01', 60], ['2026-12-14', 120]), '2026-12-14').change).toBeNull();
  expect(metricSummary(metric(), points(['2026-11-30', 60], ['2026-12-14', 120]), '2026-12-14').change).toBe(60);
  expect(metricSummaryLabel(metricSummary(metric(), [], '2026-12-14'))).toBe('原稿: まだ記録なし');
  expect(metricNumber(84.5)).toBe('84.5');
  expect(metricNumber(1 / 3)).toBe('0.33');
});

test('数字を置いて値を記録すると、HOMEのプロジェクトの行と週次レビューに出て、同じ日の値は書き直し、取り消せる', async () => {
  const { config, vault } = await fixture();
  const placed = await setProjectMetrics(config, { projectId: 'hub', base: null, metrics: [{ name: '原稿', unit: '枚', direction: 'up', target: 300 }], source: 'cli' });
  const id = placed.metricIds[0]!;
  // 確かめた並びが古ければ断る。同じ名前の数字は置けない。
  await expect(setProjectMetrics(config, { projectId: 'hub', base: null, metrics: [], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'changed' } });
  await expect(setProjectMetrics(config, { projectId: 'hub', base: placed.metricsId, metrics: [{ id, name: '原稿', direction: 'up', unit: '枚', target: 300 }, { name: ' 原稿', direction: 'up' }], source: 'cli' })).rejects.toThrow();
  await expect(setProjectMetrics(config, { projectId: 'hub', base: placed.metricsId, metrics: [{ id, name: '原稿', direction: 'up', unit: '枚', target: 300 }], source: 'cli' })).rejects.toMatchObject({ reason: { code: 'project-change-refused', cause: 'unchanged' } });
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: config.timezone }).format(new Date());
  const weekAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 8 * 86_400_000).toISOString().slice(0, 10);
  await setMetricValue(config, { projectId: 'hub', metric: id, on: weekAgo, value: 100, source: 'cli' });
  await setMetricValue(config, { projectId: 'hub', metric: id, on: today, value: 110, source: 'cli' });
  await setMetricValue(config, { projectId: 'hub', metric: id, on: today, value: 120, note: '2章を書いた', source: 'cli' });
  expect(metricSeries((await readMetricValues(vault)).records, id)).toEqual([{ on: weekAgo, value: 100, note: null }, { on: today, value: 120, note: '2章を書いた' }]);
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).toContain(' / 数字: 原稿 120/300枚（7日で+20）');
  const weekly = await buildWeeklyReview(config, vault);
  expect(weekly.projects.find(p => p.project_id === 'hub')?.metrics).toEqual([{ id, name: '原稿', unit: '枚', value: 120, target: 300, last_on: today, stale: false }]);
  // 取り消すとその日の値は消える。取り消す値がなければ断る。先の日付・外した数字は断る。
  await setMetricValue(config, { projectId: 'hub', metric: id, on: today, value: null, source: 'cli' });
  await expect(setMetricValue(config, { projectId: 'hub', metric: id, on: today, value: null, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'metric-refused', cause: 'unchanged' } });
  await expect(setMetricValue(config, { projectId: 'hub', metric: id, on: tomorrow(config.timezone), value: 1, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'metric-refused', cause: 'future' } });
  await setProjectMetrics(config, { projectId: 'hub', base: (latestMetrics((await readProjectMetrics(vault)).records, 'hub'))!.id, metrics: [], source: 'cli' });
  await expect(setMetricValue(config, { projectId: 'hub', metric: id, on: today, value: 1, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'metric-refused', cause: 'missing' } });
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).not.toContain(' / 数字:');
});

test('受付ファイルの依頼を反映し、同じ受付IDは重複させず、断る理由を残し、不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault } = await fixture();
  expect(intakeFeatures(config).operations).toEqual(expect.arrayContaining(['project-metrics', 'metric-value']));
  expect(intakeFeatures(config).project_metrics).toMatchObject({ max: 3, name_max_chars: 20, stale_days: 28 });
  const base = { source: 'flutter', confirmed: true };
  const p = await packet(config, { ...base, operation: 'project-metrics', project_id: 'hub', base: null, metrics: [{ name: 'テスト通過', unit: '%', direction: 'up', target: 100, target_on: '2027-03-31' }] }, '');
  expect((await ingest(config)).accepted).toBe(1);
  const receipt = (await readIntakeReceipts(config)).find(r => r.request_id === p.requestId)!;
  const { metricIds: [id], metricsId } = receipt.result as { metricIds: string[]; metricsId: string };
  expect(latestMetrics((await readProjectMetrics(vault)).records, 'hub')).toMatchObject({ id: metricsId, source_event_id: p.requestId, metrics: [{ id, name: 'テスト通過', unit: '%', direction: 'up', target: 100, target_on: '2027-03-31' }] });
  // 目標日だけの数字は形式の誤り。
  await packet(config, { ...base, operation: 'project-metrics', project_id: 'hub', base: metricsId, metrics: [{ name: 'x', direction: 'up', target_on: '2027-03-31' }] }, '');
  expect((await ingest(config)).rejected).toBe(1);
  const v = await packet(config, { ...base, operation: 'metric-value', project_id: 'hub', metric: id, on: '2026-10-03', value: 84.5, note: '結合テストを足した' }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readIntakeReceipts(config)).find(r => r.request_id === v.requestId)).toMatchObject({ operation: 'metric-value', result: { metric: id, on: '2026-10-03', value: 84.5, deduped: false } });
  const future = await packet(config, { ...base, operation: 'metric-value', project_id: 'hub', metric: id, on: tomorrow(config.timezone), value: 1 }, '');
  expect((await ingest(config)).rejected).toBe(1);
  expect(intakeErrorSchema.parse(JSON.parse((await vault.read(`90_system/intake-errors/${hash(future.path)}.json`))!)).reason).toEqual({ code: 'metric-refused', cause: 'future' });

  await vault.write('90_system/metric-values/MVAL-01JZ0000000000000000000000.json', '{"broken":true}\n');
  await vault.write('90_system/project-metrics/PMT-01JZ0000000000000000000000.json', '{"broken":true}\n');
  const issues = (await doctor(config)).issues;
  expect(issues).toContain('数字の記録が不正です: 90_system/metric-values/MVAL-01JZ0000000000000000000000.json');
  expect(issues).toContain('数字の記録が不正です: 90_system/project-metrics/PMT-01JZ0000000000000000000000.json');
  await rebuildDashboard(config);
  expect((await vault.read('HOME.md'))!).toContain('- [数字の記録が不正です](90_system/metric-values/MVAL-01JZ0000000000000000000000.json)');
});
