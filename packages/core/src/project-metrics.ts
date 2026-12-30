import { z } from 'zod';
import { ulid } from 'ulid';
import { isDeepStrictEqual } from 'node:util';
import { Vault } from './storage.js';
import { ProjectChangeError, assertNotMerged, projectIdSchema, readProjects } from './projects.js';
import { addDays, scheduleDateSchema } from './item-schedules.js';
import type { HubConfig } from './types.js';
import { calendarDate, type DayRule, todayIn } from './day-rule.js';

/**
 * プロジェクトで追っている数字（原稿の枚数・テストの通過率・残りの問い合わせなど）。本人がプロジェクトに3つまで置き、値を本人が記録する。
 * 数字の定義（90_system/project-metrics/PMT-*.json）は、そのときの並びの全体を1件に書き、プロジェクトごとに最後の記録が効く（節目と同じ）。
 * 値（90_system/metric-values/MVAL-*.json）は追記だけ。同じ数字・同じ日の値は後の記録が効き、valueがnullの記録はその日の値を取り消す。
 * AIはメモから値を拾わない（推測で現在地を書き換えない）。数字の名前と値はNOW.mdにも整理用のモデルにも渡さない。
 * 到達の見込みは、直近28日の値の増え方（最初と最後の値を結ぶ）をそのまま延ばした計算だけで、モデルは使わない。
 */
export const METRICS_MAX = 3;
export const METRIC_NAME_CHARS = 20;
export const METRIC_UNIT_CHARS = 10;
export const METRIC_NOTE_CHARS = 80;
/** 値の絶対値の上限。 */
export const METRIC_VALUE_MAX = 1e12;
/** 「先週から」の変化を比べる日数。 */
export const METRIC_CHANGE_DAYS = 7;
/** 到達の見込みに使う直近の日数。 */
export const METRIC_TREND_DAYS = 28;
/** この日数、値を記録していない数字を週次レビューに出す。 */
export const METRIC_STALE_DAYS = 28;
/** 到達の見込みとして示す最後の日（日付の範囲。これより先の見込みは届かない見込みとして扱う）。 */
export const METRIC_LAST_DAY = '2099-12-31';
/** 推移として端末に渡す・示す値の数（新しいほうから）。 */
export const METRIC_SERIES_MAX = 12;
export const metricIdSchema = z.string().regex(/^MT-[0-9A-HJKMNP-TV-Z]{26}$/);
export const metricsRecordIdSchema = z.string().regex(/^PMT-[0-9A-HJKMNP-TV-Z]{26}$/);
export const metricValueIdSchema = z.string().regex(/^MVAL-[0-9A-HJKMNP-TV-Z]{26}$/);
const lineText = (label: string, max: number) => z.string().min(1, `${label}が空です`).max(max, `${label}は${max}文字以内にしてください`)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]+$/u, `${label}は1行で書いてください（制御文字は使えません）`).refine(v => v.trim() === v, `${label}の前後に空白は付けられません`);
export const metricNameSchema = lineText('数字の名前', METRIC_NAME_CHARS);
export const metricUnitSchema = lineText('単位', METRIC_UNIT_CHARS);
export const metricNoteSchema = lineText('ひとこと', METRIC_NOTE_CHARS);
export const metricNumberSchema = z.number().finite().refine(v => Math.abs(v) <= METRIC_VALUE_MAX, `値は±${METRIC_VALUE_MAX}以内にしてください`);
export const metricDirections = ['up', 'down'] as const;
/** 1つの数字。directionは増やしたい（up）か減らしたい（down）か。targetは目標値、target_onは目標日（どちらも任意。目標日には目標値が要る）。 */
export const metricSchema = z.object({
  id: metricIdSchema, name: metricNameSchema, unit: metricUnitSchema.optional(), direction: z.enum(metricDirections),
  target: metricNumberSchema.optional(), target_on: scheduleDateSchema.optional(),
}).strict().refine(m => m.target_on === undefined || m.target !== undefined, '目標日には目標値が必要です');
export type Metric = z.infer<typeof metricSchema>;
/** baseは、この並びにする前に効いていた記録のID（初めての記録はnull）。 */
export const projectMetricsRecordSchema = z.object({
  schema_version: z.literal(1), id: metricsRecordIdSchema, project_id: projectIdSchema,
  metrics: z.array(metricSchema).max(METRICS_MAX), base: metricsRecordIdSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), changed_at: z.string().datetime({ offset: true }),
}).strict().refine(r => new Set(r.metrics.map(m => m.id)).size === r.metrics.length, '同じ数字が2回あります');
export type ProjectMetricsRecord = z.infer<typeof projectMetricsRecordSchema>;
/** 1つの値。onは値の日付、valueがnullならその日の値を取り消す。 */
export const metricValueSchema = z.object({
  schema_version: z.literal(1), id: metricValueIdSchema, project_id: projectIdSchema, metric: metricIdSchema, on: scheduleDateSchema,
  value: metricNumberSchema.nullable(), note: metricNoteSchema.optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict().refine(r => r.value !== null || r.note === undefined, 'ひとことは値にだけ付けられます');
export type MetricValue = z.infer<typeof metricValueSchema>;
export const metricsDir = '90_system/project-metrics';
export const metricValuesDir = '90_system/metric-values';
const metricsPath = (id: string) => `${metricsDir}/${id}.json`;
const valuePath = (id: string) => `${metricValuesDir}/${id}.json`;

export const metricRefusalCauses = ['missing', 'duplicate', 'future', 'unchanged'] as const;
export type MetricReason = { code: 'metric-refused'; cause: typeof metricRefusalCauses[number] };
export function metricMessage(reason: MetricReason): string {
  return reason.cause === 'missing' ? '選んだ数字がありません。別の端末などで外された可能性があります。同期して今の数字を確かめてから、もう一度操作してください。'
    : reason.cause === 'duplicate' ? '同じ名前の数字が2つあります。名前を変えてから、もう一度操作してください。'
    : reason.cause === 'future' ? '先の日付の値は記録できません。今日までの日付を選んでください。'
    : 'その日の値は記録されていません。';
}
/** 数字の依頼を、理由を付けて断る（同じ内容で送り直しても結果は同じ）。 */
export class MetricError extends Error {
  constructor(readonly reason: MetricReason) { super(metricMessage(reason)); this.name = 'MetricError'; }
}

async function readDir<T extends { id: string }>(vault: Vault, dir: string, pattern: RegExp, schema: z.ZodType<T>, path: (id: string) => string): Promise<{ records: T[]; problems: string[] }> {
  const records: T[] = [], problems: string[] = [];
  for (const file of await vault.files(dir)) {
    if (!pattern.test(file)) continue;
    try {
      const record = schema.parse(JSON.parse((await vault.read(file))!));
      if (file !== path(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(file); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
/** 定義の記録と、読めなかった記録のパス。不正な記録があってもHOMEの生成は止めず、HOMEとdoctorで示す。 */
export function readProjectMetrics(vault: Vault): Promise<{ records: ProjectMetricsRecord[]; problems: string[] }> {
  return readDir(vault, metricsDir, /^90_system\/project-metrics\/PMT-[0-9A-HJKMNP-TV-Z]{26}\.json$/, projectMetricsRecordSchema, metricsPath);
}
/** 値の記録と、読めなかった記録のパス。 */
export function readMetricValues(vault: Vault): Promise<{ records: MetricValue[]; problems: string[] }> {
  return readDir(vault, metricValuesDir, /^90_system\/metric-values\/MVAL-[0-9A-HJKMNP-TV-Z]{26}\.json$/, metricValueSchema, valuePath);
}
/** プロジェクトに今効いている定義の記録（最後の記録）。記録がなければundefined。 */
export function latestMetrics(records: readonly ProjectMetricsRecord[], projectId: string): ProjectMetricsRecord | undefined {
  return records.filter(r => r.project_id === projectId).at(-1);
}

/** 依頼で送る1つの数字。idは今ある数字を指し、省くと新しい数字になる。 */
export interface MetricDraft { id?: string; name: string; unit?: string | null; direction: 'up' | 'down'; target?: number | null; targetOn?: string | null }
export interface ProjectMetricsRequest { projectId: string; base: string | null; metrics: MetricDraft[]; source: string; sourceEventId?: string }
export interface ProjectMetricsResult { projectId: string; metricsId: string; metricIds: string[]; deduped: boolean }
export const metricDraftSchema = z.object({
  id: metricIdSchema.optional(), name: metricNameSchema, unit: metricUnitSchema.nullable().optional(), direction: z.enum(metricDirections),
  target: metricNumberSchema.nullable().optional(), targetOn: scheduleDateSchema.nullable().optional(),
}).strict().refine(m => (m.targetOn ?? null) === null || (m.target ?? null) !== null, '目標日には目標値が必要です');
const metricsRequestSchema = z.object({
  projectId: projectIdSchema, base: metricsRecordIdSchema.nullable(), metrics: z.array(metricDraftSchema).max(METRICS_MAX),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict();
const nameKey = (name: string) => name.normalize('NFKC').trim().toLowerCase();

/**
 * 数字の並びの全体を、本人が確かめた並び（base）に結び付けて置き換える（空の並びはすべて外す）。追加・名前や目標の変更・並べ替え・外すを1つの依頼で扱う。
 * 今の記録がbaseと違えば断る（project-change-refused: changed）。今と同じ並びは断る（unchanged）。外した数字の値の記録は消さずに残す（同じ数字は戻せず、足し直すと新しい数字になる）。
 */
export async function setProjectMetrics(config: HubConfig, request: ProjectMetricsRequest): Promise<ProjectMetricsResult> {
  const r = metricsRequestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const projects = await readProjects(config);
    if (!projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    const { records } = await readProjectMetrics(vault);
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.base !== r.base || previous.metrics.length !== r.metrics.length) throw new Error('同じ受付IDで別の数字の変更が記録されています');
        return { projectId: r.projectId, metricsId: previous.id, metricIds: previous.metrics.map(m => m.id), deduped: true };
      }
    }
    // 統合済みのプロジェクトは統合先として読むため、数字も統合先で置く。
    assertNotMerged(projects, r.projectId);
    const latest = latestMetrics(records, r.projectId), current = latest?.metrics ?? [];
    if ((latest?.id ?? null) !== r.base) throw new ProjectChangeError('changed', '数字は、確かめた後に別の端末などで変わっています。同期して今の数字を確かめてから、もう一度操作してください');
    const known = new Map(current.map(m => [m.id, m]));
    if (r.metrics.some(m => m.id !== undefined && !known.has(m.id))) throw new MetricError({ code: 'metric-refused', cause: 'missing' });
    if (new Set(r.metrics.flatMap(m => m.id === undefined ? [] : [m.id])).size !== r.metrics.filter(m => m.id !== undefined).length) throw new Error('同じ数字を2回指定しています');
    if (new Set(r.metrics.map(m => nameKey(m.name))).size !== r.metrics.length) throw new MetricError({ code: 'metric-refused', cause: 'duplicate' });
    const next: Metric[] = r.metrics.map(m => ({
      id: m.id ?? `MT-${ulid()}`, name: m.name.normalize('NFC'), ...(m.unit ? { unit: m.unit.normalize('NFC') } : {}), direction: m.direction,
      ...(m.target !== undefined && m.target !== null ? { target: m.target } : {}), ...(m.targetOn ? { target_on: m.targetOn } : {}),
    }));
    const unchanged = r.metrics.every(m => m.id !== undefined) && isDeepStrictEqual(next, current);
    if (unchanged && r.sourceEventId && latest) return { projectId: r.projectId, metricsId: latest.id, metricIds: current.map(m => m.id), deduped: true };
    if (unchanged) throw new ProjectChangeError('unchanged', next.length ? '数字は今と同じです' : 'このプロジェクトに外す数字はありません');
    const record: ProjectMetricsRecord = {
      schema_version: 1, id: `PMT-${ulid()}`, project_id: r.projectId, metrics: next, base: latest?.id ?? null,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), changed_at: new Date().toISOString(),
    };
    projectMetricsRecordSchema.parse(record);
    if (!await vault.create(metricsPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('数字の記録が競合しました');
    return { projectId: r.projectId, metricsId: record.id, metricIds: next.map(m => m.id), deduped: false };
  });
}

export interface MetricValueRequest { projectId: string; metric: string; on: string; value: number | null; note?: string | null; source: string; sourceEventId?: string }
export interface MetricValueResult { projectId: string; metric: string; valueId: string; on: string; value: number | null; deduped: boolean }
const valueRequestSchema = z.object({
  projectId: projectIdSchema, metric: metricIdSchema, on: scheduleDateSchema, value: metricNumberSchema.nullable(), note: metricNoteSchema.nullable().optional(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(),
}).strict().refine(r => r.value !== null || (r.note ?? null) === null, 'ひとことは値にだけ付けられます');

/**
 * 数字に値を記録する（同じ日の値の書き直しも同じ）か、その日の値を取り消す（valueがnull）。
 * 今の並びにない数字・先の日付は断る。取り消す値がなければ断る（同じ受付IDの再送は前の結果を返す）。
 */
export async function setMetricValue(config: HubConfig, request: MetricValueRequest): Promise<MetricValueResult> {
  const r = valueRequestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const projects = await readProjects(config);
    if (!projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    const { records } = await readMetricValues(vault), note = r.value === null ? undefined : r.note?.normalize('NFC') ?? undefined;
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.metric !== r.metric || previous.on !== r.on || previous.value !== r.value || previous.note !== note) throw new Error('同じ受付IDで別の値が記録されています');
        return { projectId: r.projectId, metric: r.metric, valueId: previous.id, on: previous.on, value: previous.value, deduped: true };
      }
    }
    assertNotMerged(projects, r.projectId);
    const metric = latestMetrics((await readProjectMetrics(vault)).records, r.projectId)?.metrics.find(m => m.id === r.metric);
    if (!metric) throw new MetricError({ code: 'metric-refused', cause: 'missing' });
    if (r.on > calendarDate(new Date(), config.timezone)) throw new MetricError({ code: 'metric-refused', cause: 'future' });
    const current = valuesByDay(records, r.metric).get(r.on);
    if (r.value === null && current === undefined) throw new MetricError({ code: 'metric-refused', cause: 'unchanged' });
    const record: MetricValue = {
      schema_version: 1, id: `MVAL-${ulid()}`, project_id: r.projectId, metric: r.metric, on: r.on, value: r.value, ...(note !== undefined ? { note } : {}),
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    metricValueSchema.parse(record);
    if (!await vault.create(valuePath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('数字の値の記録が競合しました');
    return { projectId: r.projectId, metric: r.metric, valueId: record.id, on: r.on, value: r.value, deduped: false };
  });
}

/** 数字の日ごとの値（同じ日は後の記録が効く。取り消した日は除く）。 */
function valuesByDay(records: readonly MetricValue[], metricId: string): Map<string, MetricValue> {
  const days = new Map<string, MetricValue>();
  for (const v of records) if (v.metric === metricId) days.set(v.on, v);
  for (const [on, v] of days) if (v.value === null) days.delete(on);
  return days;
}
/** 1つの値。 */
export interface MetricPoint { on: string; value: number; note: string | null }
/** 数字の値を日付の古い順に返す。 */
export function metricSeries(records: readonly MetricValue[], metricId: string): MetricPoint[] {
  return [...valuesByDay(records, metricId).values()].sort((a, b) => a.on.localeCompare(b.on)).map(v => ({ on: v.on, value: v.value!, note: v.note ?? null }));
}

/** HOME・週次レビュー・アプリに出す、数字のまとめ。 */
export interface MetricSummary {
  metric: Metric;
  /** 最後に記録した値。まだなければnull。 */ current: MetricPoint | null;
  /** 7日前（その日以前の最後の値。14日前まで）からの変化。比べる値がなければnull。 */ change: number | null;
  /** 目標値までの残り（目標の向きに進む量。届いていれば0）。目標値がなければnull。 */ remaining: number | null;
  /** 目標値に届いた。 */ reached: boolean;
  /** 直近28日の進み方のまま進んだときに目標値に届く日。届かない向き・値が2つ未満・目標値がなければnull。 */ projectedOn: string | null;
  /** 目標日に届く見込みか（目標日があり、届いたか直近28日に2つ以上の値があるときだけ。届いていればtrue、進み方が逆向きか止まっていればfalse）。 */ onTrack: boolean | null;
  /** 最後の値から今日までの日数。まだ記録していなければnull。 */ daysSince: number | null;
  /** 長く記録していない（28日以上、またはまだ記録がなく数字を置いてから28日以上）。 */ stale: boolean;
}
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
/** 数字のまとめ。todayはYYYY-MM-DD、definedOnは数字を置いた日（まだ記録のない数字の古さに使う）。 */
export function metricSummary(metric: Metric, series: readonly MetricPoint[], today: string, definedOn?: string): MetricSummary {
  const current = series.at(-1) ?? null, sign = metric.direction === 'up' ? 1 : -1;
  // 比べる値は7日前（その日以前の最後の値）。14日より前の値しかなければ、7日の変化として示さない。
  const before = current ? series.filter(p => p.on <= addDays(today, -METRIC_CHANGE_DAYS) && p.on >= addDays(today, -2 * METRIC_CHANGE_DAYS)).at(-1) : undefined;
  const change = current && before && before.on !== current.on ? current.value - before.value : null;
  const reached = current !== null && metric.target !== undefined && sign * (current.value - metric.target) >= 0;
  const remaining = metric.target === undefined || !current ? null : reached ? 0 : Math.abs(metric.target - current.value);
  let projectedOn: string | null = null, trend = false;
  if (current && metric.target !== undefined && !reached) {
    const recent = series.filter(p => p.on >= addDays(current.on, -METRIC_TREND_DAYS)), first = recent[0];
    const days = first ? dayNumber(current.on) - dayNumber(first.on) : 0;
    // 直近の値が1つだけなら進み方が分からないので、見込みを示さない。
    trend = days > 0;
    const rate = first && days > 0 ? (current.value - first.value) / days : 0;
    // 2099年より先になる見込みは示さない（届かない見込みとして扱う。日付として書けないため）。
    const ahead = sign * rate > 0 ? Math.ceil(Math.abs(metric.target - current.value) / Math.abs(rate)) : Infinity;
    if (Number.isFinite(ahead) && dayNumber(current.on) + ahead <= dayNumber(METRIC_LAST_DAY)) projectedOn = addDays(current.on, ahead);
  }
  // 進み方が目標と逆向き・止まっているなら届かない見込み。進み方が分からなければnull。
  const onTrack = metric.target_on === undefined ? null : reached ? true : projectedOn !== null ? projectedOn <= metric.target_on : trend ? false : null;
  const daysSince = current ? Math.round(dayNumber(today) - dayNumber(current.on)) : null;
  const stale = daysSince === null ? definedOn !== undefined && dayNumber(today) - dayNumber(definedOn) >= METRIC_STALE_DAYS : daysSince >= METRIC_STALE_DAYS;
  return { metric, current, change, remaining, reached, projectedOn, onTrack, daysSince, stale };
}

/** 値を示す形（整数はそのまま、小数は2桁まで）。 */
export function metricNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}
/** まとめの1行（「原稿 120/300枚（7日で+18）・目標日に届く見込み」）。 */
export function metricSummaryLabel(s: MetricSummary): string {
  const unit = s.metric.unit ?? '', name = s.metric.name;
  if (!s.current) return `${name}: まだ記録なし`;
  const value = `${metricNumber(s.current.value)}${s.metric.target !== undefined ? `/${metricNumber(s.metric.target)}` : ''}${unit}`;
  const change = s.change === null ? '' : `（${METRIC_CHANGE_DAYS}日で${s.change > 0 ? '+' : s.change < 0 ? '−' : '±'}${metricNumber(Math.abs(s.change))}）`;
  const outlook = s.reached ? '・目標に届きました'
    : s.onTrack === true ? '・目標日に届く見込み'
    : s.onTrack === false ? `・今の進み方では目標日に届かない見込み${s.projectedOn ? `（${s.projectedOn}ごろ）` : ''}`
    : '';
  return `${name} ${value}${change}${outlook}`;
}

/** プロジェクトの数字のまとめ（今の並びの順）。定義がなければ空。 */
export function projectMetricSummaries(definitions: readonly ProjectMetricsRecord[], values: readonly MetricValue[], projectId: string, today: string, rule: DayRule): MetricSummary[] {
  const latest = latestMetrics(definitions, projectId);
  if (!latest) return [];
  return latest.metrics.map(m => {
    // 数字を置いた日は、その数字が初めて並びに入った記録の日。
    const first = definitions.find(r => r.project_id === projectId && r.metrics.some(x => x.id === m.id));
    return metricSummary(m, metricSeries(values, m.id), today, first ? todayIn(rule, new Date(first.changed_at)) : undefined);
  });
}
