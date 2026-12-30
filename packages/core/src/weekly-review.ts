import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { UNASSIGNED_SCOPE, activeResolutions, readItemResolutions, readNowItems, type NowItem } from './item-resolutions.js';
import { addDays, effectiveSchedules, readItemSchedules, repeatOfListed, scheduleDateSchema } from './item-schedules.js';
import { waitingDays } from './item-waits.js';
import { SOMEDAY_REVIEW_DAYS } from './someday.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { lifecycleOf } from './project-status.js';
import { mergeTargets, readProjects } from './projects.js';
import type { HubConfig, Project } from './types.js';
import { lastWeeklyReview, readWeeklyReviews, weeklyReviewIdSchema, weeklyReviewRecordPath, type WeeklyReviewRecord } from './weekly-review/records.js';
import type { DigestContext, ItemView, ProjectScope, ReviewContext, ReviewSchedule, StageCollector } from './weekly-review/shared.js';
import { mixedDigest, mixedStage } from './weekly-review/mixed.js';
import { inboxDigest, inboxStage } from './weekly-review/inbox.js';
import { unassignedDigest, unassignedStage } from './weekly-review/unassigned.js';
import { milestonesDigest, projectsDigest, projectsStage, staleProjectsDigest } from './weekly-review/projects.js';
import { WEEKLY_NEXT_STALE_DAYS, WEEKLY_OPEN_STALE_DAYS, lingeringDigest, lingeringStage } from './weekly-review/lingering.js';
import { waitingDigest, waitingStage } from './weekly-review/waiting.js';
import { datedDigest, datedStage } from './weekly-review/dated.js';
import { somedayDigest, somedayStage } from './weekly-review/someday.js';
import { areasDigest, areasStage } from './weekly-review/areas.js';
import { progressStaleDigest, progressStaleStage } from './weekly-review/progress-stale.js';
import { growingDigest, growingStage } from './weekly-review/growing.js';
import { laggingRepeatsDigest, laggingRepeatsStage } from './weekly-review/lagging-repeats.js';
import { delegatedStaleDigest, delegatedStaleStage } from './weekly-review/delegated-stale.js';
import { softLateDigest, softLateStage } from './weekly-review/soft-late.js';
import { promiseUndatedDigest, promiseUndatedStage } from './weekly-review/promise-undated.js';
import { undecidedDigest, undecidedStage } from './weekly-review/undecided.js';
import { goalsDigest, goalsStage } from './weekly-review/goals.js';
import { concernsDigest, concernsStage } from './weekly-review/concerns.js';
import { decisionChecksDigest, decisionChecksStage } from './weekly-review/decision-checks.js';
import { type DayRule, todayIn } from './day-rule.js';
export { lastWeeklyReview, readWeeklyReviews, weeklyReviewIdSchema, weeklyReviewRecordSchema, type WeeklyReviewRecord } from './weekly-review/records.js';
export { WEEKLY_NEXT_STALE_DAYS, WEEKLY_OPEN_STALE_DAYS } from './weekly-review/lingering.js';
export { WEEKLY_AREA_QUIET_DAYS } from './weekly-review/areas.js';

/**
 * 週次レビュー（GTDの週次レビュー）。今ある一覧を決まった順に点検し、その場で判断するための入口。
 * - 点検の一覧（90_system/weekly-review.json）は、項目一覧・候補・記録からモデルを使わずに作る派生物。内容が変わったときだけ書く。
 *   アプリはこれを読んで段を進め、各行の操作は既存の依頼（完了・日付・連絡待ち・いつかやる・状態の切り替えなど）で行う。
 *   ふりかえり（REVIEW.md）の「週次レビューの点検」も同じ一覧から書く。
 * - 「見直した」は本人の報告だけを記録する（90_system/weekly-reviews/）。AIは記録しない。最後に見直した日からの日数をHOMEとふりかえりに示す。
 * 点検の順: 確認待ち → プロジェクト未定の行動 → 進行中のプロジェクト → 停滞しているプロジェクト → 連絡待ち → 期日 → いつかやる → 領域。
 *
 * 段ごとの一覧の形・項目からの集め方・ふりかえりの文は weekly-review/ の段ごとのファイルにある。このファイルは、
 * 共通の読み取り（項目一覧・期日・完了の記録を1回だけ読む）、段の並び（{@link stages}・{@link digestOrder}）、合成と書き出しだけを持つ。
 * 新しい段は、weekly-review/ にファイルを1つ足し（defineStageの定義と、ふりかえりの文の関数）、stagesの末尾とdigestOrderの読む位置に1行ずつ足す。
 */
/** この日数以上見直していなければ、HOMEで週次レビューを促す。 */
export const WEEKLY_REVIEW_INTERVAL_DAYS = 7;
export const weeklyReviewPath = '90_system/weekly-review.json';

/**
 * 段の並び（一覧のキーの順）。アプリと旧版のfixtureが読むJSONのキーの順を保つため、並べ替えず、新しい段は末尾に足す。
 * 1件もないときに欄ごと省く段（止まった取りかかり中など）は、旧版の一覧と同じ形を保つためのもの。
 */
const stages = [
  inboxStage, unassignedStage, projectsStage, lingeringStage, waitingStage, datedStage, somedayStage, areasStage,
  progressStaleStage, growingStage, laggingRepeatsStage, delegatedStaleStage, softLateStage, promiseUndatedStage, undecidedStage, goalsStage, concernsStage, decisionChecksStage, mixedStage,
] as const;
type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;
type StageFields = UnionToIntersection<(typeof stages)[number]['fields']>;

export const weeklyReviewListSchema = z.object({
  schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }),
  interval_days: z.number().int().min(1), next_stale_days: z.number().int().min(1), open_stale_days: z.number().int().min(1), project_stale_days: z.number().int().min(1), someday_review_days: z.number().int().min(1),
  /** 最後に本人が見直しを報告した記録。なければnull。 */
  last_review: z.object({ id: weeklyReviewIdSchema, on: scheduleDateSchema, created_at: z.string().datetime({ offset: true }) }).strict().nullable(),
  ...(Object.assign({}, ...stages.map(s => s.fields)) as StageFields),
}).strict();
export type WeeklyReviewList = z.infer<typeof weeklyReviewListSchema>;

export interface WeeklyReviewInputs { projects?: Project[]; effective?: EffectiveInput[] }

/** 段に渡す項目。片付けた・「いつかやる」の項目と、プロジェクト未定のメモから出たAIの行は渡さない。 */
function itemViews(scope: string, items: NowItem[], scheduleOf: (i: NowItem) => ReviewSchedule | undefined, inProject: boolean): ItemView[] {
  return items.filter(i => i.resolution === null && !i.someday && (inProject || i.action)).map(item => ({
    scope, item, schedule: scheduleOf(item), inProject,
    // 頼まれたこと・AIに任せた項目は、連絡待ちの印があってもHOMEと同じくそれぞれの段で扱う（「連絡待ち」の段には数えない）。
    waitingRow: !!item.waiting && !item.promise && !item.delegation,
  }));
}

/**
 * 点検の一覧を組み立てる（書き込まない）。項目は直近に生成した項目一覧（now-items）から読み、期日は記録から引き継ぎを当てて読む（HOMEと同じ）。
 * 壊れた項目一覧・記録は飛ばす（HOMEとdoctorで示す）。
 */
export async function buildWeeklyReview(config: HubConfig, vault: Vault, now = new Date(), inputs: WeeklyReviewInputs = {}): Promise<WeeklyReviewList> {
  const today = todayIn(config, now), projects = inputs.projects ?? await readProjects(config), merged = mergeTargets(projects);
  // 壊れた記録があっても一覧は作る（その段だけ数えない）。記録の不正はHOMEとdoctorで示す。見直しの記録の後に必ず書き直すため、ここで止めない。
  const safe = async <T>(read: () => Promise<T>, fallback: T): Promise<T> => { try { return await read(); } catch { return fallback; } };
  const effective = inputs.effective ?? await safe(() => readEffectiveInputs(config), []);
  const schedules = await safe(() => readItemSchedules(vault), { records: [], problems: [] } as Awaited<ReturnType<typeof readItemSchedules>>);
  const resolutions = await safe(() => readItemResolutions(vault), [] as Awaited<ReturnType<typeof readItemResolutions>>);
  const active: ProjectScope[] = [], views: ItemView[] = [];
  for (const project of projects) {
    if (merged.has(project.id) || lifecycleOf(project) !== 'active') continue;
    let items: NowItem[] | undefined;
    // NOWのないプロジェクトには次の一手がない。項目一覧を読めない（旧版・壊れた記録）ときは数えない。
    if (await vault.read(`10_projects/${project.id}/NOW.md`) === undefined) items = [];
    else try { items = (await readNowItems(vault, project.id))?.items; } catch { items = undefined; }
    active.push({ project, items });
    if (!items) continue;
    const scheduled = effectiveSchedules(schedules.records, project.id, items, activeResolutions(resolutions, project.id)).byKey;
    views.push(...itemViews(project.id, items, i => scheduled.get(i.key), true));
  }
  // プロジェクト未定: 本人が追加した行動（期日・連絡待ちを付けられる）と、メモから出たAIの行。壊れた項目一覧はHOMEとdoctorで示す。
  let unassigned: NowItem[] | undefined;
  try { unassigned = (await readNowItems(vault, UNASSIGNED_SCOPE))?.items ?? []; } catch { unassigned = undefined; }
  if (unassigned) views.push(...itemViews(UNASSIGNED_SCOPE, unassigned, i => i.schedule ? { due: i.schedule.due, review_after: i.schedule.review_after, repeat: repeatOfListed(i.schedule), firmness: i.schedule.firmness ?? null } : undefined, false));

  const ctx: ReviewContext = { config, vault, now, today, projects, merged, effective, active, unassigned, safe };
  const collectors: StageCollector<object>[] = [];
  for (const stage of stages) collectors.push(await stage.collect(ctx));
  for (const view of views) for (const c of collectors) c.item?.(view);
  const parts: object[] = [];
  for (const c of collectors) parts.push(await c.finish());
  const last = lastWeeklyReview((await readWeeklyReviews(vault)).records);
  const head = {
    schema_version: 1 as const, generated_at: now.toISOString(),
    interval_days: WEEKLY_REVIEW_INTERVAL_DAYS, next_stale_days: WEEKLY_NEXT_STALE_DAYS, open_stale_days: WEEKLY_OPEN_STALE_DAYS, project_stale_days: config.retrieve.staleDays, someday_review_days: SOMEDAY_REVIEW_DAYS,
    last_review: last ? { id: last.id, on: last.on, created_at: last.created_at } : null,
  } satisfies Omit<WeeklyReviewList, keyof StageFields>;
  // 段の欄は段の並びの順に重ねる（JSONのキーの順になる）。
  return { ...head, ...(Object.assign({}, ...parts) as Omit<WeeklyReviewList, keyof typeof head>) };
}

/**
 * Writerロックを持つ呼び出し元から使う。点検の一覧をアプリが読む派生物として書く（内容が変わったときだけ）。
 * forceは、見直しを記録した直後に、一覧の中身が変わらなくても書き直す（アプリは書いた日時で依頼の反映を確かめるため）。
 */
export async function rebuildWeeklyReviewLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: WeeklyReviewInputs = {}, force = false): Promise<WeeklyReviewList> {
  const built = await buildWeeklyReview(config, vault, now, inputs), raw = await vault.read(weeklyReviewPath);
  let old: WeeklyReviewList | undefined;
  if (raw !== undefined) try { old = weeklyReviewListSchema.parse(JSON.parse(raw)); } catch { /* 壊れた一覧は作り直す。 */ }
  if (old && !force && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...weeklyReviewListSchema.parse(JSON.parse(JSON.stringify(built))), generated_at: '' })) return old;
  await vault.write(weeklyReviewPath, JSON.stringify(built, null, 2) + '\n');
  return built;
}

/** 最後に見直してからの日数（記録がなければnull）。 */
export const daysSinceWeeklyReview = (list: Pick<WeeklyReviewList, 'last_review'>, today: string): number | null => list.last_review ? waitingDays(list.last_review.on, today) : null;
/** 週次レビューを促すか（記録がないか、最後に見直してから間隔の日数以上）。 */
export const weeklyReviewDue = (list: Pick<WeeklyReviewList, 'last_review' | 'interval_days'>, today: string): boolean => { const days = daysSinceWeeklyReview(list, today); return days === null || days >= list.interval_days; };

/** HOMEの冒頭に置く1行（前後の改行は含めない）。 */
export function weeklyReviewHomeLine(list: WeeklyReviewList, today: string, reviewExists = true): string {
  const days = daysSinceWeeklyReview(list, today);
  const head = days === null ? '週次レビュー: まだ見直した記録がありません' : `週次レビュー: 最後に見直したのは${list.last_review!.on}（${days === 0 ? '今日' : `${days}日前`}）`;
  // ふりかえり（REVIEW.md）がまだ無いVaultでは、無いファイルへのリンクを出さない。
  const how = reviewExists ? 'アプリの「ふりかえり」の「週次レビューを始める」か、[REVIEW.md](REVIEW.md)の「週次レビューの点検」を順に確かめてください。' : 'アプリの「ふりかえり」の「週次レビューを始める」から順に確かめてください。';
  return weeklyReviewDue(list, today) ? `${head}。${how}` : `${head}。`;
}

/**
 * ふりかえり（REVIEW.md）の「週次レビューの点検」の文を書く順（点検の順）。一覧のキーの順（{@link stages}）とは別に、
 * 番号の付いた段の見出しと、その下に入れ子で並べる段の順をここで決める。
 */
const digestOrder: ((list: WeeklyReviewList, d: DigestContext) => string[])[] = [
  inboxDigest, mixedDigest, unassignedDigest,
  // 3. 進行中のプロジェクトの見出しと、その下に並べる段。
  projectsDigest, lingeringDigest, progressStaleDigest, undecidedDigest, decisionChecksDigest, delegatedStaleDigest, milestonesDigest, goalsDigest, concernsDigest, growingDigest,
  staleProjectsDigest,
  waitingDigest, promiseUndatedDigest,
  datedDigest, softLateDigest, laggingRepeatsDigest,
  somedayDigest, areasDigest,
];

/** ふりかえり（REVIEW.md）の「週次レビューの点検」の行。点検の順に、件数と確かめる行を並べる。 */
export function weeklyReviewDigestLines(list: WeeklyReviewList, now: Date, rule: DayRule): string[] {
  const today = todayIn(rule, now), days = daysSinceWeeklyReview(list, today);
  const d: DigestContext = { now, today, titles: new Map(list.projects.map(p => [p.project_id, p.title])) };
  return ['## 週次レビューの点検',
    `${days === null ? '週次レビューの記録はまだありません' : `最後に見直した日: ${list.last_review!.on}（${days === 0 ? '今日' : `${days}日前`}）`}。上から順に確かめ、その場で判断してください。終えたら、アプリの「ふりかえり」の週次レビューで「見直した」と報告するか、\`ctx weekly-review done --confirm\`を使ってください。一覧はモデルを使わずに作っています。`, '',
    ...digestOrder.flatMap(part => part(list, d)), ''];
}

export interface WeeklyReviewRequest { on: string; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface WeeklyReviewResult { weeklyReviewId: string; on: string; deduped: boolean }
const requestSchema = z.object({ on: scheduleDateSchema, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional() }).strict();

/**
 * 本人が週次レビューを終えたこと（見直した日）を記録する。AIの出力からは呼ばない。
 * 見直した日は今日まで（端末とのタイムゾーンの違いを見込み、翌日までは受け付ける）。同じ日の見直しが既にあれば、記録を増やさずに受け付ける（別の端末や二度押し）。
 * 記録の後に一覧を必ず書き直す（アプリは一覧の書いた日時で反映を確かめる）。
 */
export async function setWeeklyReview(config: HubConfig, request: WeeklyReviewRequest): Promise<WeeklyReviewResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  if (r.on > addDays(todayIn(config, r.now), 1)) throw new Error('見直した日に先の日付は付けられません');
  return vault.withLock(async () => {
    const { records } = await readWeeklyReviews(vault);
    const previous = r.sourceEventId ? records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId) : undefined;
    if (previous && previous.on !== r.on) throw new Error('同じ受付IDで別の日の見直しが記録されています');
    const same = previous ?? records.find(x => x.on === r.on);
    if (same) {
      // 記録の後、一覧を作り直す前に停止した場合に備えて作り直す。
      await rebuildWeeklyReviewLocked(config, vault, new Date(), {}, true);
      return { weeklyReviewId: same.id, on: same.on, deduped: true };
    }
    const record: WeeklyReviewRecord = { schema_version: 1, id: `WRV-${ulid()}`, on: r.on, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(weeklyReviewRecordPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('週次レビューの記録が競合しました');
    await rebuildWeeklyReviewLocked(config, vault, new Date(), {}, true);
    return { weeklyReviewId: record.id, on: record.on, deduped: false };
  });
}
