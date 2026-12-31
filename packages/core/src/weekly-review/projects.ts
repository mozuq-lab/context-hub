import { z } from 'zod';
import { latestMilestones, milestoneSummary, readProjectMilestones, type ProjectMilestonesRecord } from '../project-milestones.js';
import { METRIC_STALE_DAYS, projectMetricSummaries, readMetricValues, readProjectMetrics, type MetricValue, type ProjectMetricsRecord } from '../project-metrics.js';
import { scheduleDateSchema } from '../item-schedules.js';
import { personMoveLabels, projectActivity } from '../views.js';
import { projectIdSchema } from '../projects.js';
import { listText } from '../markdown-text.js';
import { defineStage, type DigestContext } from './shared.js';

/**
 * 進行中のプロジェクト。nextは連絡待ち・「いつかやる」を除いた未完了の次の一手の数（項目一覧を読めないときはnull）、
 * waitingは連絡待ちの次の一手・未解決の数、hintsは「片付いたかも」の付いた項目の数。staleは最終根拠からretrieve.staleDaysを超え、その間に定例の回の完了・項目の完了・現在地の記入もないもの。
 * last_occurrenceは定例の回を最後に完了した日時（完了した回のあるプロジェクトだけ）。last_movedは、項目の完了（done）・現在地の記入（current）がそのどちらより新しいときの日時。
 */
const projectSchema = z.object({ project_id: projectIdSchema, title: z.string(), area: z.string().optional(), next: z.number().int().nonnegative().nullable(), open: z.number().int().nonnegative().nullable(), waiting: z.number().int().nonnegative(), hints: z.number().int().nonnegative(), last_evidence: z.string().nullable(), last_occurrence: z.string().optional(), last_moved: z.object({ at: z.string(), by: z.enum(['done', 'current']) }).strict().optional(), stale: z.boolean(),
  /** 本人が置いた節目の今の状態（節目がなければない）。positionは今の節目の番号（すべて越えたらtotal+1）、remainingは今の節目に入れた片付いていない項目の数、days_leftは目標日までの日数（過ぎていれば負）。 */
  milestone: z.object({ title: z.string().nullable(), position: z.number().int().positive(), total: z.number().int().positive(), target: scheduleDateSchema.nullable(), days_left: z.number().int().nullable(), remaining: z.number().int().nonnegative(), ready: z.boolean() }).strict().optional(),
  /** 本人が追っている数字（数字がなければない）。valueは最後の値（まだなければnull）、last_onはその日付、staleは{@link METRIC_STALE_DAYS}日以上記録していないこと。 */
  metrics: z.array(z.object({ id: z.string(), name: z.string(), unit: z.string().optional(), value: z.number().nullable(), target: z.number().optional(), last_on: scheduleDateSchema.nullable(), stale: z.boolean() }).strict()).optional() }).strict();
type ProjectRow = z.infer<typeof projectSchema>;

/** 3・4. 進行中のプロジェクト（最近動いた順）。 */
export const projectsStage = defineStage({
  fields: { projects: z.array(projectSchema) },
  async collect({ config, vault, now, today, active }) {
    // 本人が置いた節目と数字。読めなければないものとして扱う（不正な記録はHOMEとdoctorで示す）。
    let milestoneRecords: ProjectMilestonesRecord[] = [];
    try { milestoneRecords = (await readProjectMilestones(vault)).records; } catch { /* 上のとおり。 */ }
    let metricRecords: ProjectMetricsRecord[] = [], metricValues: MetricValue[] = [];
    try { metricRecords = (await readProjectMetrics(vault)).records; metricValues = (await readMetricValues(vault)).records; } catch { /* 上のとおり。 */ }
    const counts = new Map<string, { next: number; open: number; waits: number; hints: number }>();
    return {
      item({ scope, item, waitingRow, inProject }) {
        if (!inProject) return;
        const c = counts.get(scope) ?? { next: 0, open: 0, waits: 0, hints: 0 };
        counts.set(scope, c);
        if (item.hints?.length) c.hints++;
        if (waitingRow) c.waits++;
        else if (item.section === 'next') c.next++;
        else c.open++;
      },
      async finish() {
        const ordered: { row: ProjectRow; at: number }[] = [];
        for (const { project, items } of active) {
          // 停滞と最近動いた順は、最終根拠と、定例の回・項目の完了・現在地の記入の最も新しいもので判断する（HOMEと同じ）。
          const activity = await projectActivity(vault, project.id), last = activity.evidence ?? null, at = activity.latest ? Date.parse(activity.latest) : Number.NEGATIVE_INFINITY;
          const stale = activity.latest !== undefined && now.getTime() - at > config.retrieve.staleDays * 86_400_000;
          // 項目一覧を読めない（旧版・壊れた記録）ときは次の一手・未解決を数えない。
          const c = counts.get(project.id) ?? { next: 0, open: 0, waits: 0, hints: 0 };
          const summary = items ? milestoneSummary(latestMilestones(milestoneRecords, project.id)?.milestones ?? [], items, today) : null;
          const milestone = summary ? { title: summary.current?.title ?? null, position: summary.position, total: summary.total, target: summary.current?.target ?? null, days_left: summary.daysLeft, remaining: summary.remaining, ready: summary.ready } : undefined;
          const metricRows = projectMetricSummaries(metricRecords, metricValues, project.id, today, config).map(m => ({ id: m.metric.id, name: m.metric.name, ...(m.metric.unit ? { unit: m.metric.unit } : {}), value: m.current?.value ?? null, ...(m.metric.target !== undefined ? { target: m.metric.target } : {}), last_on: m.current?.on ?? null, stale: m.stale }));
          ordered.push({ row: { project_id: project.id, title: project.title, ...(project.area ? { area: project.area } : {}), next: items ? c.next : null, open: items ? c.open : null, waiting: c.waits, hints: c.hints, last_evidence: last, ...(activity.occurrence ? { last_occurrence: activity.occurrence } : {}), ...(activity.moved ? { last_moved: activity.moved } : {}), stale, ...(milestone ? { milestone } : {}), ...(metricRows.length ? { metrics: metricRows } : {}) }, at });
        }
        return { projects: ordered.sort((a, b) => b.at - a.at || a.row.project_id.localeCompare(b.row.project_id)).map(x => x.row) };
      },
    };
  },
});

type ProjectsList = { projects: ProjectRow[]; lingering: { section: 'next' | 'open' }[]; lingering_total: number; next_stale_days: number; open_stale_days: number };
/** 3. の見出しと、次の一手がないプロジェクト・項目一覧を読めないプロジェクト。 */
export function projectsDigest(list: ProjectsList, _d: DigestContext): string[] {
  const empty = list.projects.filter(p => p.next === 0 && p.waiting === 0), unread = list.projects.filter(p => p.next === null), hints = list.projects.reduce((n, p) => n + p.hints, 0);
  const lines = [`3. 進行中のプロジェクト: ${list.projects.length}件。次の一手がないもの ${empty.length}件・長く残っている項目 ${list.lingering_total}件（次の一手${list.next_stale_days}日以上・未解決${list.open_stale_days}日以上）・片付いたかも ${hints}件`];
  if (empty.length) lines.push(`   - 次の一手がないプロジェクト（次の一手を足すか、休止・完了にする）: ${empty.map(p => `[${listText(p.title)}](10_projects/${p.project_id}/project.md)`).join('、')}`);
  if (unread.length) lines.push(`   - 項目一覧を読めないプロジェクト: ${unread.map(p => listText(p.title)).join('、')}（cycleを実行するか、HOMEの失敗と競合を確認してください）`);
  return lines;
}

/** 3. 節目（目標日を過ぎた・項目がすべて片付いた・項目を入れていない）。 */
export function milestonesDigest(list: { projects: ProjectRow[] }, _d: DigestContext): string[] {
  const withMilestone = list.projects.filter(p => p.milestone?.title != null);
  const lateMilestones = withMilestone.filter(p => (p.milestone!.days_left ?? 0) < 0), readyMilestones = withMilestone.filter(p => p.milestone!.ready), emptyMilestones = withMilestone.filter(p => !p.milestone!.ready && p.milestone!.remaining === 0);
  if (!lateMilestones.length && !readyMilestones.length && !emptyMilestones.length) return [];
  const name = (p: ProjectRow) => `[${listText(p.title)}](10_projects/${p.project_id}/NOW.md)の「${listText(p.milestone!.title!)}」`;
  return [`   - 節目（越えたら報告する・目標日を付け直す・次の一手を振り分ける）: ${[
    lateMilestones.length ? `目標日を過ぎた ${lateMilestones.map(p => `${name(p)}（${-p.milestone!.days_left!}日過ぎ・残り${p.milestone!.remaining}件）`).join('、')}` : '',
    readyMilestones.length ? `項目がすべて片付いた ${readyMilestones.map(name).join('、')}` : '',
    emptyMilestones.length ? `項目を入れていない ${emptyMilestones.map(name).join('、')}` : '',
  ].filter(Boolean).join(' / ')}`];
}

/** 4. 停滞しているプロジェクト。 */
export function staleProjectsDigest(list: { projects: ProjectRow[]; project_stale_days: number }, { now }: DigestContext): string[] {
  const stale = list.projects.filter(p => p.stale);
  const lines = [`4. 停滞しているプロジェクト: ${stale.length}件（最終根拠から${list.project_stale_days}日超で、その間に項目の完了・定例の完了・現在地の記入もない。再開する・休止・完了を選ぶ）`];
  const daysFrom = (at: string) => Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 86_400_000));
  // 日数は、最後に動いたきっかけから数える（停滞の判断と同じ）。
  for (const p of stale) {
    const routine = p.last_occurrence && (!p.last_evidence || Date.parse(p.last_occurrence) > Date.parse(p.last_evidence));
    lines.push(`   - [${listText(p.title)}](10_projects/${p.project_id}/project.md)${p.last_moved ? `（${personMoveLabels[p.last_moved.by]}から${daysFrom(p.last_moved.at)}日）` : routine ? `（定例の完了から${daysFrom(p.last_occurrence!)}日）` : p.last_evidence ? `（最終根拠から${daysFrom(p.last_evidence)}日）` : ''}`);
  }
  return lines;
}
