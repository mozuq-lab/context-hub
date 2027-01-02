import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { dayInputs, monthSchema } from './day-view.js';
import { collectDecisions, readDecisionMarks } from './decisions.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { goalOutcomeLabels, goalOutcomes, readGoals } from './goals.js';
import { calendarDateSchema } from './happened.js';
import { decisionCheckOutcomeLabels, decisionCheckViews, readDecisionChecks } from './item-decision-checks.js';
import { decisionsByResolution, readItemOptions } from './item-options.js';
import { waitingDays } from './item-waits.js';
import { progressBeforeResolution, readItemProgress, type ItemProgressRecord } from './item-progress.js';
import { UNASSIGNED_SCOPE, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, type ItemResolution } from './item-resolutions.js';
import { readItemOccurrences } from './item-schedules.js';
import { clipText, normalizeShortNote } from './markdown-text.js';
import { metricNumber, metricSeries, readMetricValues, readProjectMetrics, type Metric } from './project-metrics.js';
import { readProjectMilestones } from './project-milestones.js';
import { readProjectStatusChanges } from './project-status.js';
import { mergeTargets, projectIdSchema, readProjects } from './projects.js';
import { redactText, secretSettings } from './secrets.js';
import { UNASSIGNED_TITLE } from './unassigned-actions.js';
import type { HubConfig, Project } from './types.js';
import { calendarDate, localDate, todayIn } from './day-rule.js';

/**
 * 月と年のふりかえり。暦の月（設定のタイムゾーン）ごとに、プロジェクトをまたいで、終えたプロジェクト・越えた節目・閉じた目標・決めたことと答え合わせ・
 * 片付けた項目・追っている数字の始めと終わりを、記録からモデルを使わずに集める。年は、月のまとめを足し合わせる。
 * - 日ごとの数え方は「日付から振り返る」（day-view.ts）と同じ。メモは書いた日（出来事の日付があればその日）、完了・解決は今も有効な報告をした日に数える。
 *   誤りとして外した項目は数えない。統合したプロジェクトは統合先に読み替える。
 * - 月ごとのまとめは90_system/periods/YYYY-MM.jsonに派生物として書き、アプリが読む。中身が変わったときだけ書くので、過ぎた月は、
 *   後から過去の出来事の日付でメモを書くか、報告を取り消したときだけ変わる。今月のまとめはcompleteがfalse。
 * - 本人は月・年ごとに「ひとこと」を残せる（90_system/period-notes/PN-*.json。追記し、最後の記録を有効とする）。次の月・年を開くと、前のひとことを先頭に示す。
 * - 書き出すまとめと、CLI・MCPへの出力は伏せ字を通す。整理用のモデルへ渡す資料には載せない。
 */
export const periodsDir = '90_system/periods';
export const periodPath = (month: string) => `${periodsDir}/${month}.json`;
export const PERIOD_NOTE_CHARS = 300;
export const PERIOD_NOTE_LINES = 3;
/** 月ごとに並べる片付けた項目の上限（多い月は、残りを件数だけ示す）。 */
export const PERIOD_ITEMS_MAX = 200;
/** この日数以上取りかかり中だった項目を、片付けた項目の先に並べる。 */
export const PERIOD_LONG_PROGRESS_DAYS = 7;
/** 月が替わってから、前の月のふりかえりの入口をHOMEとアプリのホームに出す日数。 */
export const PERIOD_MONTH_ENTRY_DAYS = 3;
/** 年のふりかえりの入口を出す期間（年末は月日、年始は1月の日）。 */
export const PERIOD_YEAR_ENTRY = { from: '12-28', until: '01-07' } as const;

export const yearSchema = z.string().regex(/^20\d\d$/, '年はYYYY（2000〜2099年）で指定してください');
/** 月（YYYY-MM）か年（YYYY）。 */
export const periodSchema = z.union([monthSchema, yearSchema], { error: '期間は月（YYYY-MM）か年（YYYY）で指定してください（2000〜2099年）' });

// ---- まとめの形 ----

const countsShape = { inputs: z.number().int().nonnegative(), /** 完了・解決と報告した項目。 */ resolved: z.number().int().nonnegative(), /** 片付けた定例の回（見送りは数えない）。 */ occurrences: z.number().int().nonnegative() };
const countsSchema = z.object(countsShape).strict();
export type PeriodCounts = z.infer<typeof countsSchema>;
const text = z.string().max(8000);
const inProject = { project_id: projectIdSchema, project: text };
const finishedSchema = z.object({ ...inProject, on: calendarDateSchema, note: text.optional() }).strict();
const milestoneSchema = z.object({ ...inProject, title: text, on: calendarDateSchema, note: text.optional() }).strict();
const goalSchema = z.object({ title: text, outcome: z.enum(goalOutcomes), on: calendarDateSchema, note: text.optional() }).strict();
const decisionSchema = z.object({ ...inProject, resolution_id: z.string(), question: text, on: calendarDateSchema, chosen: text.optional(), reason: text.optional(), /** 後で決め直した日。 */ redecided_on: calendarDateSchema.optional() }).strict();
const checkSchema = z.object({ ...inProject, resolution_id: z.string(), question: text, chosen: text.optional(), decided_on: calendarDateSchema, outcome: z.enum(['good', 'bad']), on: calendarDateSchema, note: text.optional() }).strict();
/** 片付けた項目。progress_daysは取りかかり中にしてから片付けるまでの日数、reasonは決めた理由（どちらもあれば先に並べる）。 */
const resolvedSchema = z.object({ project_id: itemScopeSchema, project: text, section: z.enum(itemSections), text, on: calendarDateSchema, progress_days: z.number().int().nonnegative().optional(), reason: text.optional() }).strict();
/** 数字の始めと終わり。startは期間の前の最後の値（なければ期間の最初の値）、endは期間の最後の値。 */
const metricSchema = z.object({ ...inProject, metric_id: z.string(), name: text, unit: text.optional(), direction: z.enum(['up', 'down']), start: z.object({ on: calendarDateSchema, value: z.number() }).strict(), end: z.object({ on: calendarDateSchema, value: z.number() }).strict() }).strict();
const listsShape = {
  finished: z.array(finishedSchema), milestones: z.array(milestoneSchema), goals: z.array(goalSchema), decisions: z.array(decisionSchema), checks: z.array(checkSchema), metrics: z.array(metricSchema),
  /** 片付けた項目（取りかかり中が長かったもの・決めた理由のあるものを先に、続けて日付の古い順。上限まで。件数はcounts.resolved）。 */ resolved: z.array(resolvedSchema),
  /** プロジェクトごとの件数（多い順。プロジェクト未定を含む）。 */ projects: z.array(z.object({ project_id: itemScopeSchema, project: text, ...countsShape }).strict()),
};
export const periodMonthSchema = z.object({
  schema_version: z.literal(1), month: monthSchema, timezone: z.string().max(100), /** 月が終わっているか（今月のまとめはfalse）。 */ complete: z.boolean(), generated_at: z.string().datetime({ offset: true }),
  counts: countsSchema, ...listsShape,
}).strict();
export type PeriodMonth = z.infer<typeof periodMonthSchema>;
type Lists = Pick<PeriodMonth, keyof typeof listsShape>;
/** 表示用の期間のまとめ。年は月ごとの件数（months）を持つ。noteはその期間のひとこと、previous_noteは前の月・年のひとこと。 */
export interface PeriodView extends Lists { period: string; timezone: string; complete: boolean; counts: PeriodCounts; months?: ({ month: string } & PeriodCounts)[]; note: string | null; previous_note: { period: string; note: string } | null; problems: string[] }

// ---- 本人のひとこと ----

export const periodNoteIdSchema = z.string().regex(/^PN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 整えたひとことの検証。上限と、使えない文字（改行以外の制御文字）。 */
export const periodNoteTextSchema = z.string().min(1).max(PERIOD_NOTE_CHARS, `ひとことは${PERIOD_NOTE_CHARS}文字以内にしてください`)
  .refine(v => v.split('\n').length <= PERIOD_NOTE_LINES, `ひとことは${PERIOD_NOTE_LINES}行以内にしてください`)
  .refine(v => v.split('\n').every(line => !/[\p{Cc}\u2028\u2029]/u.test(line)), 'ひとことに使えない文字が含まれています');
/** 1つの期間のひとこと。noteがnullなら、前に書いたひとことを消した記録。 */
export const periodNoteSchema = z.object({
  schema_version: z.literal(1), id: periodNoteIdSchema, period: periodSchema, note: periodNoteTextSchema.nullable(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type PeriodNote = z.infer<typeof periodNoteSchema>;
export const periodNotesDir = '90_system/period-notes';
export const periodNotePath = (id: string) => `${periodNotesDir}/${id}.json`;

/** 記録と、読めなかった記録のパス（古い順）。 */
export async function readPeriodNotes(vault: Vault): Promise<{ records: PeriodNote[]; problems: string[] }> {
  const records: PeriodNote[] = [], problems: string[] = [];
  for (const path of await vault.files(periodNotesDir)) {
    if (!/^90_system\/period-notes\/PN-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = periodNoteSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== periodNotePath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}
/** 期間ごとの、今のひとこと（最後の記録。消したものは含まない）。 */
export function periodNotes(records: readonly PeriodNote[]): Map<string, string> {
  const notes = new Map<string, string>();
  for (const r of records) if (r.note === null) notes.delete(r.period); else notes.set(r.period, r.note);
  return notes;
}
/** その期間より前の、同じ種類（月なら月、年なら年）の期間に残した最後のひとこと。 */
export function previousPeriodNote(notes: ReadonlyMap<string, string>, period: string): { period: string; note: string } | null {
  const before = [...notes.keys()].filter(p => p.length === period.length && p < period).sort().at(-1);
  return before === undefined ? null : { period: before, note: notes.get(before)! };
}

/** 断った理由。future: まだ始まっていない月・年。 */
export const periodNoteRefusalCauses = ['future'] as const;
export type PeriodNoteReason = { code: 'period-note-refused'; cause: typeof periodNoteRefusalCauses[number] };
export const periodNoteMessage = (_reason: PeriodNoteReason): string => 'まだ始まっていない月・年には、ひとことを残せません。';
export class PeriodNoteError extends Error {
  constructor(readonly reason: PeriodNoteReason) { super(periodNoteMessage(reason)); this.name = 'PeriodNoteError'; }
}
export interface PeriodNoteRequest { period: string; /** 空白だけかnullなら、前に書いたひとことを消す。 */ note: string | null; source: string; sourceEventId?: string; now?: Date }
export interface PeriodNoteResult { period: string; periodNoteId: string; cleared: boolean; deduped: boolean }
const requestSchema = z.object({ period: periodSchema, note: z.string().max(PERIOD_NOTE_CHARS * 4).nullable(), source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional() }).strict();
export const normalizePeriodNote = normalizeShortNote;

/** 月・年のひとことを残す（書き直し・取り消しも追記）。整理用のモデルには渡さない。 */
export async function setPeriodNote(config: HubConfig, request: PeriodNoteRequest): Promise<PeriodNoteResult> {
  const r = requestSchema.parse(request), vault = new Vault(config), note = r.note === null ? null : normalizePeriodNote(r.note);
  if (note !== null) periodNoteTextSchema.parse(note);
  return vault.withLock(async () => {
    const { records } = await readPeriodNotes(vault);
    const done = (record: PeriodNote, deduped: boolean): PeriodNoteResult => ({ period: record.period, periodNoteId: record.id, cleared: record.note === null, deduped });
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.period !== r.period || previous.note !== note) throw new Error('同じ受付IDで別のひとことが記録されています');
        return done(previous, true);
      }
    }
    // 端末とのタイムゾーンの違いを見込まず、本体の今日で確かめる（月・年が始まる前に振り返ることはないため）。
    if (r.period > calendarDate(r.now ?? new Date(), config.timezone).slice(0, r.period.length)) throw new PeriodNoteError({ code: 'period-note-refused', cause: 'future' });
    const latest = records.filter(x => x.period === r.period).at(-1);
    if (latest && latest.note === note) return done(latest, true);
    const record: PeriodNote = { schema_version: 1, id: `PN-${ulid()}`, period: r.period, note, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(periodNotePath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('ひとことの記録が競合しました');
    return done(record, false);
  });
}

// ---- 集計 ----

export interface PeriodInputs { projects?: Project[]; effective?: readonly EffectiveInput[] }
const zero = (): PeriodCounts => ({ inputs: 0, resolved: 0, occurrences: 0 });
const byOn = <T extends { on: string }>(list: T[]): T[] => list.sort((a, b) => a.on.localeCompare(b.on));

/** 記録のある月すべてのまとめ（月→まとめ、古い順）。1回の読み込みで全部の月を求める。 */
export async function collectPeriods(config: HubConfig, vault: Vault, now = new Date(), inputs: PeriodInputs = {}): Promise<{ months: Map<string, PeriodMonth>; problems: string[] }> {
  const projects = inputs.projects ?? await readProjects(config), effective = inputs.effective ?? await readEffectiveInputs(config);
  const merged = mergeTargets(projects), titles = new Map(projects.map(p => [p.id, p.title])), settings = secretSettings(config), tz = config.timezone, problems: string[] = [];
  const hide = (value: string) => redactText(value, settings).text, today = todayIn(config, now), day = (iso: string) => localDate(iso, config), target = (id: string) => merged.get(id) ?? id;
  const name = (id: string) => id === UNASSIGNED_SCOPE ? UNASSIGNED_TITLE : hide(titles.get(id) ?? id);
  const note = (value: string | undefined) => value === undefined ? {} : { note: hide(value) };
  type Draft = Lists & { counts: PeriodCounts; byProject: Map<string, PeriodCounts> };
  const months = new Map<string, Draft>();
  const at = (date: string): Draft => {
    const month = date.slice(0, 7);
    let m = months.get(month);
    if (!m) months.set(month, m = { counts: zero(), byProject: new Map(), finished: [], milestones: [], goals: [], decisions: [], checks: [], metrics: [], resolved: [], projects: [] });
    return m;
  };
  const count = (date: string, kind: keyof PeriodCounts, ids: readonly string[], n = 1) => {
    const m = at(date);
    m.counts[kind] += n;
    for (const id of ids.length ? ids : [UNASSIGNED_SCOPE]) { let c = m.byProject.get(id); if (!c) m.byProject.set(id, c = zero()); c[kind] += n; }
  };
  for (const [date, list] of dayInputs(config, effective, projects)) for (const i of list) count(date, 'inputs', i.projects);

  const resolutions = await readItemResolutions(vault), options = await readItemOptions(vault), checks = await readDecisionChecks(vault), marks = await readDecisionMarks(vault), progress = await readItemProgress(vault), occurrences = await readItemOccurrences(vault);
  problems.push(...options.problems, ...checks.problems, ...marks.problems, ...progress.problems, ...occurrences.problems);
  const reasons = new Map<string, string>();
  for (const [projectId, found] of collectDecisions({ resolutions, options: options.records, checks: checks.records, marks: marks.records, day: config })) for (const d of [...found.current, ...found.redecided]) {
    const chosen = d.chosen === undefined ? {} : { chosen: hide(d.chosen) }, shared = { project_id: projectId, project: name(projectId), resolution_id: d.resolution_id, question: hide(d.question) };
    at(d.decided_on).decisions.push({ ...shared, on: d.decided_on, ...chosen, ...(d.reason !== undefined ? { reason: hide(d.reason) } : {}), ...(d.redecided ? { redecided_on: d.redecided.on } : {}) });
    if (d.reason !== undefined) reasons.set(d.resolution_id, hide(d.reason));
  }
  // 答え合わせ。「まずかった」と答えて未解決に戻したもの・一覧から外したものも、答えたことは変わらないので載せる。
  for (const c of decisionCheckViews(checks.records, resolutions, decisionsByResolution(options.records, resolutions), config).answered) if (c.answeredOn && (c.outcome === 'good' || c.outcome === 'bad'))
    at(c.answeredOn).checks.push({ project_id: c.projectId, project: name(c.projectId), resolution_id: c.resolution, question: hide(c.text), ...(c.chosen !== undefined ? { chosen: hide(c.chosen) } : {}), decided_on: c.resolvedOn, outcome: c.outcome, on: c.answeredOn, ...note(c.note) });
  const began = progressIndex(progress.records, resolutions);
  for (const r of activeResolutions(resolutions).values()) {
    if (r.action !== 'resolve') continue;
    const on = day(r.created_at), since = began(r), reason = reasons.get(r.id);
    count(on, 'resolved', [r.project_id]);
    at(on).resolved.push({ project_id: r.project_id, project: name(r.project_id), section: r.section, text: hide(r.text), on, ...(since !== undefined ? { progress_days: Math.max(0, waitingDays(since, on)) } : {}), ...(reason !== undefined ? { reason } : {}) });
  }
  for (const o of occurrences.records) if (o.action === 'done') count(day(o.created_at), 'occurrences', [target(o.project_id)]);

  // 終えたプロジェクト。その月の終わりに完了のままだったもの（同じ月のうちに戻したものは数えない）。後で統合したものは、終えたときの名前で示し、統合先を指す。
  try {
    const last = new Map<string, Awaited<ReturnType<typeof readProjectStatusChanges>>[number]>();
    for (const c of await readProjectStatusChanges(vault)) last.set(`${day(c.changed_at).slice(0, 7)}\n${c.project_id}`, c);
    for (const c of last.values()) if (c.to === 'done' && c.from !== 'done' && titles.has(c.project_id)) { const on = day(c.changed_at); at(on).finished.push({ project_id: target(c.project_id), project: name(c.project_id), on, ...note(c.note) }); }
  } catch (e) { problems.push(`状態の変更: ${e instanceof Error ? e.message : String(e)}`); }

  // 後で並びから外した節目も、越えた月には残す（節目ごとに、最後に並べたときの記録で見る。越えたことを取り消していれば示さない）。
  const milestones = await readProjectMilestones(vault), placed = new Map(milestones.records.flatMap(r => r.milestones.map(m => [m.id, { project: target(r.project_id), milestone: m }] as const)));
  problems.push(...milestones.problems);
  for (const { project, milestone: m } of placed.values()) if (titles.has(project) && m.passed_on) at(m.passed_on).milestones.push({ project_id: project, project: name(project), title: hide(m.title), on: m.passed_on, ...note(m.note) });
  const goals = await readGoals(vault);
  problems.push(...goals.problems);
  for (const r of goals.records) for (const g of r.closed) at(g.on).goals.push({ title: hide(g.title), outcome: g.outcome, on: g.on, ...note(g.note) });

  const definitions = await readProjectMetrics(vault), values = await readMetricValues(vault), metrics = new Map<string, { metric: Metric; project: string }>();
  problems.push(...definitions.problems, ...values.problems);
  // 今は外した数字も、記録した月には示す（名前は最後の定義のもの）。
  for (const r of definitions.records) for (const m of r.metrics) metrics.set(m.id, { metric: m, project: target(r.project_id) });
  for (const { metric, project } of metrics.values()) {
    if (!titles.has(project)) continue;
    const series = metricSeries(values.records, metric.id).map(({ on, value }) => ({ on, value }));
    for (const month of new Set(series.map(p => p.on.slice(0, 7)))) {
      const inside = series.filter(p => p.on.startsWith(month)), start = series.filter(p => p.on < `${month}-01`).at(-1) ?? inside[0]!;
      at(`${month}-01`).metrics.push({ project_id: project, project: name(project), metric_id: metric.id, name: hide(metric.name), ...(metric.unit !== undefined ? { unit: hide(metric.unit) } : {}), direction: metric.direction, start, end: inside.at(-1)! });
    }
  }
  const result = new Map<string, PeriodMonth>();
  for (const [month, m] of [...months].sort(([a], [b]) => a.localeCompare(b))) {
    if (!monthSchema.safeParse(month).success) continue;
    const { byProject, counts, ...lists } = m;
    result.set(month, {
      schema_version: 1, month, timezone: tz, complete: month < today.slice(0, 7), generated_at: now.toISOString(), counts, ...sortLists(lists, PERIOD_ITEMS_MAX),
      projects: [...byProject].map(([id, c]) => ({ project_id: id, project: name(id), ...c })).sort(byActivity),
    });
  }
  return { months: result, problems };
}
/** 解決した項目を、いつから取りかかり中にしていたか。progressBeforeResolutionへ、同じ項目・同じ文の記録だけを渡す（件数が多くても、解決1件ごとに全記録をたどらない）。 */
function progressIndex(records: readonly ItemProgressRecord[], resolutions: readonly ItemResolution[]): (r: ItemResolution) => string | undefined {
  const byItem = new Map<string, ItemProgressRecord[]>(), closed = new Map<string, ItemResolution[]>();
  const add = <T>(map: Map<string, T[]>, key: string, value: T) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
  const itemOf = (r: { project_id: string; item_key: string }) => `${r.project_id}\n${r.item_key}`, textOf = (r: { project_id: string; section: string; text: string }) => `${r.project_id}\n${r.section}\n${r.text}`;
  for (const r of records) { add(byItem, itemOf(r), r); add(byItem, textOf(r), r); }
  if (byItem.size) for (const r of resolutions) add(closed, itemOf(r), r);
  return r => {
    const related = [...new Set([...(byItem.get(itemOf(r)) ?? []), ...(byItem.get(textOf(r)) ?? [])])].sort((a, b) => a.id.localeCompare(b.id));
    if (!related.length) return undefined;
    return progressBeforeResolution(related, { projectId: r.project_id, itemKey: r.item_key, section: r.section, text: r.text }, r.created_at, [...new Set(related.map(itemOf))].flatMap(key => closed.get(key) ?? []))?.since;
  };
}
type ProjectCounts = PeriodMonth['projects'][number];
const activity = (c: PeriodCounts) => c.inputs + c.resolved + c.occurrences;
const byActivity = (a: ProjectCounts, b: ProjectCounts) => activity(b) - activity(a) || a.project_id.localeCompare(b.project_id);
/** 先に読むもの（取りかかり中が長かったもの・決めた理由のあるもの）か。 */
export const periodHighlight = (r: Pick<PeriodMonth['resolved'][number], 'progress_days' | 'reason'>): boolean => (r.progress_days ?? 0) >= PERIOD_LONG_PROGRESS_DAYS || r.reason !== undefined;
/** それぞれの一覧を並べ、片付けた項目は上限までにする（年は、月ごとに上限までにしたものを足すので、もう切らない）。 */
function sortLists(l: Lists, max = Number.POSITIVE_INFINITY): Lists {
  byOn(l.resolved);
  return {
    finished: byOn(l.finished), milestones: byOn(l.milestones), goals: byOn(l.goals), decisions: byOn(l.decisions), checks: byOn(l.checks), metrics: l.metrics.sort((a, b) => a.project_id.localeCompare(b.project_id) || a.metric_id.localeCompare(b.metric_id)),
    resolved: [...l.resolved.filter(periodHighlight), ...l.resolved.filter(r => !periodHighlight(r))].slice(0, max), projects: l.projects,
  };
}
const emptyLists = (): Lists => ({ finished: [], milestones: [], goals: [], decisions: [], checks: [], metrics: [], resolved: [], projects: [] });

/** 年のまとめ。月のまとめを足し合わせる（記録のない月も0件で12か月並べる）。 */
export function sumYear(year: string, months: ReadonlyMap<string, PeriodMonth>): Lists & { counts: PeriodCounts; months: ({ month: string } & PeriodCounts)[] } {
  const lists = emptyLists(), counts = zero(), rows: ({ month: string } & PeriodCounts)[] = [], byProject = new Map<string, ProjectCounts>(), metrics = new Map<string, PeriodMonth['metrics'][number]>();
  for (let i = 1; i <= 12; i++) {
    const month = `${year}-${String(i).padStart(2, '0')}`, m = months.get(month);
    rows.push({ month, ...(m?.counts ?? zero()) });
    if (!m) continue;
    for (const k of ['inputs', 'resolved', 'occurrences'] as const) counts[k] += m.counts[k];
    lists.finished.push(...m.finished); lists.milestones.push(...m.milestones); lists.goals.push(...m.goals); lists.decisions.push(...m.decisions); lists.checks.push(...m.checks); lists.resolved.push(...m.resolved);
    for (const p of m.projects) { const sum = byProject.get(p.project_id); byProject.set(p.project_id, sum ? { ...sum, inputs: sum.inputs + p.inputs, resolved: sum.resolved + p.resolved, occurrences: sum.occurrences + p.occurrences } : { ...p }); }
    for (const x of m.metrics) { const first = metrics.get(x.metric_id); metrics.set(x.metric_id, first ? { ...x, start: first.start } : x); }
  }
  // 終えたプロジェクトは、年の終わりにもう一度終えたものを1つにまとめる。
  lists.finished = [...new Map(lists.finished.map(f => [`${f.project_id}\n${f.project}`, f])).values()];
  return { ...sortLists({ ...lists, metrics: [...metrics.values()] }), projects: [...byProject.values()].sort(byActivity), counts, months: rows };
}

/** 月（YYYY-MM）か年（YYYY）のまとめと、本人のひとこと（書き込まない）。 */
export async function periodView(config: HubConfig, period: string, options: { now?: Date } = {}): Promise<PeriodView> {
  periodSchema.parse(period);
  const vault = new Vault(config), now = options.now ?? new Date(), today = todayIn(config, now), { months, problems } = await collectPeriods(config, vault, now), notes = await readPeriodNotes(vault), settings = secretSettings(config);
  const hide = (value: string) => redactText(value, settings).text, current = periodNotes(notes.records), own = current.get(period), previous = previousPeriodNote(current, period);
  const shared = { period, timezone: config.timezone, complete: period < today.slice(0, period.length), note: own === undefined ? null : hide(own), previous_note: previous && { ...previous, note: hide(previous.note) }, problems: [...problems, ...notes.problems] };
  if (period.length === 4) return { ...shared, ...sumYear(period, months) };
  const m = months.get(period);
  if (!m) return { ...shared, counts: zero(), ...emptyLists() };
  const { finished, milestones, goals, decisions, checks, metrics, resolved, projects, counts } = m;
  return { ...shared, counts, finished, milestones, goals, decisions, checks, metrics, resolved, projects };
}

/**
 * Writerロックを持つ呼び出し元から使う。月ごとのまとめを、中身が変わった月だけ書く。記録がなくなった月のまとめは空にして残す。
 * 返り値のproblemsは、読めずに除いた記録。
 */
export async function rebuildPeriodsLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: PeriodInputs = {}): Promise<{ months: Map<string, PeriodMonth>; written: string[]; problems: string[] }> {
  const { months, problems } = await collectPeriods(config, vault, now, inputs), written: string[] = [], today = todayIn(config, now);
  const all = new Map(months);
  for (const path of await vault.files(periodsDir)) {
    const month = /^90_system\/periods\/(\d{4}-\d{2})\.json$/.exec(path)?.[1];
    if (month && monthSchema.safeParse(month).success && !all.has(month)) all.set(month, { schema_version: 1, month, timezone: config.timezone, complete: month < today.slice(0, 7), generated_at: now.toISOString(), counts: zero(), ...emptyLists() });
  }
  for (const [month, built] of all) {
    const raw = await vault.read(periodPath(month)), next = periodMonthSchema.parse(built);
    let same = false;
    if (raw !== undefined) try { same = JSON.stringify({ ...periodMonthSchema.parse(JSON.parse(raw)), generated_at: '' }) === JSON.stringify({ ...next, generated_at: '' }); } catch { /* 読めないまとめは書き直す。 */ }
    if (!same) { await vault.write(periodPath(month), JSON.stringify(next, null, 2) + '\n'); written.push(month); }
  }
  return { months, written, problems };
}

// ---- 表示 ----

/** 期間の名前（「2026年12月」「2026年」）。 */
export const periodLabel = (period: string): string => period.length === 4 ? `${period}年` : `${period.slice(0, 4)}年${Number(period.slice(5))}月`;
/** 今日、入口を出す期間（月替わりの最初の数日は前の月、年末年始はその年）。年を先に並べる。 */
export function periodEntries(today: string): string[] {
  const [year, month, date] = today.split('-') as [string, string, string], monthDay = `${month}-${date}`, entries: string[] = [];
  if (monthDay >= PERIOD_YEAR_ENTRY.from) entries.push(year);
  else if (monthDay <= PERIOD_YEAR_ENTRY.until) entries.push(String(Number(year) - 1));
  if (Number(date) <= PERIOD_MONTH_ENTRY_DAYS) entries.push(month === '01' ? `${Number(year) - 1}-12` : `${year}-${String(Number(month) - 1).padStart(2, '0')}`);
  return entries;
}
const countText = (c: PeriodCounts) => [`メモ${c.inputs}件`, `片付けた項目${c.resolved}件`, ...(c.occurrences ? [`定例の回${c.occurrences}件`] : [])].join('・');
/** HOMEに出す入口の1行。記録のない期間と、入口の時期でない日は空。 */
export function periodHomeLine(months: ReadonlyMap<string, PeriodMonth>, today: string): string {
  const parts = periodEntries(today).flatMap(period => {
    const counts = period.length === 4 ? sumYear(period, months).counts : months.get(period)?.counts;
    return counts && activity(counts) ? [`${periodLabel(period)}（${countText(counts)}。\`ctx period ${period}\`）`] : [];
  });
  return parts.length ? `ふりかえり: ${parts.join('、')}をまとめて読めます。アプリでは「日付から振り返る」の「月」「年」から開けます。` : '';
}
/** 期間のまとめの文（CLI・MCP）。personalがfalseなら、本人のひとこと・選んだ案・理由を省く。allで片付けた項目を全部並べる。 */
export function periodText(v: PeriodView, { personal, all = false, hide }: { personal: boolean; all?: boolean; hide?: (text: string) => string }): string {
  const line = (value: string, max = 200) => clipText(hide?.(value) ?? value, max, x => x);
  const out = [`# ${periodLabel(v.period)}のふりかえり${v.complete ? '' : '（途中）'}`, ''], quote = (value: string) => value.split('\n').map(l => `> ${l}`);
  const said = (value: string | undefined) => personal && value !== undefined ? `（${line(value.replace(/\n/g, ' / '))}）` : '';
  const section = (title: string, rows: string[]) => { if (rows.length) out.push(`## ${title}（${rows.length}件）`, ...rows.map(r => `- ${r}`), ''); };
  if (personal && v.previous_note) out.push(`前のひとこと（${periodLabel(v.previous_note.period)}）:`, ...quote(v.previous_note.note), '');
  out.push(countText(v.counts), '');
  if (!activity(v.counts) && ![v.finished, v.milestones, v.goals, v.decisions, v.checks, v.metrics].some(l => l.length)) out.push('この期間の記録はありません。', '');
  if (v.months) out.push('## 月ごと', ...v.months.filter(activity).map(m => `- ${Number(m.month.slice(5))}月: ${countText(m)}`), '');
  section('終えたプロジェクト', v.finished.map(f => `${f.on} ${line(f.project)}${said(f.note)}`));
  section('越えた節目', v.milestones.map(m => `${m.on} ${line(m.title)} — ${line(m.project)}${said(m.note)}`));
  section('閉じた目標', v.goals.map(g => `${g.on} ${line(g.title)}: ${goalOutcomeLabels[g.outcome]}${said(g.note)}`));
  section('決めたこと', v.decisions.map(d => `${d.on} ${line(d.question)}${personal && d.chosen !== undefined ? ` → 「${d.chosen}」${d.reason ? `（理由: ${line(d.reason)}）` : ''}` : ''} — ${line(d.project)}${d.redecided_on ? `（${d.redecided_on}に決め直した）` : ''}`));
  section('答え合わせ', v.checks.map(c => `${c.on} ${line(c.question)}${personal && c.chosen !== undefined ? `（「${c.chosen}」）` : ''}: ${decisionCheckOutcomeLabels[c.outcome]}${said(c.note)} — ${line(c.project)}`));
  section('数字の始めと終わり', v.metrics.map(m => `${line(m.name)}: ${metricNumber(m.start.value)} → ${metricNumber(m.end.value)}${m.unit ?? ''}（${m.start.on}〜${m.end.on}） — ${line(m.project)}`));
  const shown = all ? v.resolved : v.resolved.filter(periodHighlight), rest = v.counts.resolved - shown.length;
  if (v.counts.resolved) out.push(`## 片付けた項目（${v.counts.resolved}件）`, ...shown.map(r => `- ${r.on} ${line(r.text)} — ${line(r.project)}${(r.progress_days ?? 0) >= PERIOD_LONG_PROGRESS_DAYS ? `（取りかかり中${r.progress_days}日）` : ''}${personal && r.reason !== undefined ? `（理由: ${line(r.reason)}）` : ''}`), ...(rest > 0 ? [`- ${shown.length ? 'ほか' : ''}${rest}件${all ? '（上限を超えた分）' : ''}`] : []), '');
  if (v.projects.length) out.push('## プロジェクトごと', ...v.projects.map(p => `- ${line(p.project)}: ${countText(p)}`), '');
  if (personal && v.note !== null) out.push('## ひとこと', ...quote(v.note), '');
  if (v.problems.length) out.push(`読めない記録を${v.problems.length}件除いています（\`ctx doctor\`で確認してください）。`, '');
  return out.join('\n').trimEnd() + '\n';
}
