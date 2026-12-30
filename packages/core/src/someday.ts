import { z } from 'zod';
import { ulid } from 'ulid';
import { clipText, listText } from './markdown-text.js';
import { Vault } from './storage.js';
import { UNASSIGNED_SCOPE, readNowItems } from './item-resolutions.js';
import { addDays, scheduleDateSchema } from './item-schedules.js';
import { waitingDays } from './item-waits.js';
import { SomedayError } from './item-somedays.js';
import { ideaIdSchema, readIdeas } from './idea-links.js';
import { assertNotMerged, mergeTargets, projectIdSchema, readProjects } from './projects.js';
import { lifecycleOf, readProjectStatusChanges, type ProjectStatusChange } from './project-status.js';
import { assertProjectResumeDate, projectResumeDue, projectResumeOn } from './project-resumes.js';
import type { HubConfig, Project } from './types.js';
import { type DayRule, todayIn } from './day-rule.js';

/**
 * 「いつかやる」の一覧（GTDの「いつかやる／多分やる」）。置き場は増やさず、今あるものを1つの見直しの入口に並べる。
 * - 本人が「いつかやる」へ移した次の一手・未解決（item-somedays）
 * - 休止中のプロジェクト（project.mdの状態）
 * - 本人が「いつかやる」に置いたアイデア（このファイルの記録。アイデアは数が増えやすいため、全件は並べない）
 * 各行は最後に見直した日の古い順に並び、本人が「始める・そのまま・やめる」を選ぶ。AIは置きも、始めもしない。
 * アイデアのファイルとproject.mdは書き換えない（プロジェクトの状態の切り替えは既存のproject-statusで行う）。
 * 始めた・やめたアイデアは「しまったアイデア」として一覧（closed_ideas）に載せ、アプリのアイデアの一覧と似ているアイデアの候補から外す。
 * 「いつかやる」に置いていないアイデアも、そのまましまえる。しまったアイデアは戻せる（reopen）。検索と元のメモは変わらない。
 */
/** この日数以上見直していない行を「見直していない」として示す。 */
export const SOMEDAY_REVIEW_DAYS = 30;

export const somedayTargets = ['idea', 'project'] as const;
export type SomedayTarget = typeof somedayTargets[number];
/**
 * add: アイデアを「いつかやる」に置く / keep: 見直したが今は始めない（そのまま） /
 * start: アイデアを始めた（プロジェクトか行動にした）のでしまう / drop: アイデアをやめたのでしまう /
 * reopen: しまったアイデアを、アイデアの一覧へ戻す（「いつかやる」には置かない）。
 * start・dropは「いつかやる」に置いていないアイデアにも記録できる。プロジェクトはkeepだけを記録する（始める・やめるは状態の切り替え）。
 */
export const somedayReviewActions = ['add', 'keep', 'start', 'drop', 'reopen'] as const;
export type SomedayReviewAction = typeof somedayReviewActions[number];
export const somedayReviewIdSchema = z.string().regex(/^SDR-[0-9A-HJKMNP-TV-Z]{26}$/);
export const somedayReviewSchema = z.object({
  schema_version: z.literal(1), id: somedayReviewIdSchema, target: z.enum(somedayTargets), target_id: z.string().min(1).max(100), action: z.enum(somedayReviewActions),
  /** 本人が判断した日（設定の1日の区切りで数えた日）。 */
  on: scheduleDateSchema,
  /** 休止中のプロジェクトの、次に再開を考える日（project-resumes.ts。nullは日を外した。省いた記録は日を決めていない見直し）。 */
  resume_on: scheduleDateSchema.nullable().optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict().superRefine((v, ctx) => {
  if (!(v.target === 'idea' ? ideaIdSchema : projectIdSchema).safeParse(v.target_id).success) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '対象のIDが不正です' });
  if (v.target === 'project' && v.action !== 'keep') ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'プロジェクトには「そのまま」だけを記録します' });
  if (v.target !== 'project' && v.resume_on !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '再開を考える日は、休止中のプロジェクトにだけ付けられます' });
});
export type SomedayReview = z.infer<typeof somedayReviewSchema>;
const reviewDir = '90_system/someday-reviews';
const reviewPath = (id: string) => `${reviewDir}/${id}.json`;
export const somedayListPath = '90_system/someday.json';

/** 記録と、読めなかった記録のパス。不正な記録があっても一覧とHOMEの生成は止めず、HOMEとdoctorで示す。 */
export async function readSomedayReviews(vault: Vault): Promise<{ records: SomedayReview[]; problems: string[] }> {
  const records: SomedayReview[] = [], problems: string[] = [];
  for (const path of await vault.files(reviewDir)) {
    if (!/^90_system\/someday-reviews\/SDR-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = somedayReviewSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== reviewPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records, problems };
}

/**
 * アイデアの状態。listed: 「いつかやる」に置いている / closed: 始めた・やめたとしてしまった（onはしまった日） /
 * 記録がない・戻した（reopen）アイデアはnull（アイデアの一覧にだけある）。
 */
export type IdeaState = { state: 'listed'; since: string; reviewed: string } | { state: 'closed'; action: 'start' | 'drop'; on: string };
export function ideaStates(records: SomedayReview[]): Map<string, IdeaState | null> {
  const states = new Map<string, IdeaState | null>();
  for (const r of records) {
    if (r.target !== 'idea') continue;
    const current = states.get(r.target_id) ?? null;
    if (r.action === 'add') { if (current?.state !== 'listed') states.set(r.target_id, { state: 'listed', since: r.on, reviewed: r.on }); }
    else if (r.action === 'keep') { if (current?.state === 'listed') states.set(r.target_id, { ...current, reviewed: r.on > current.reviewed ? r.on : current.reviewed }); }
    else if (r.action === 'reopen') { if (current?.state === 'closed') states.set(r.target_id, null); }
    else if (current?.state !== 'closed') states.set(r.target_id, { state: 'closed', action: r.action, on: r.on });
  }
  return states;
}
/** しまった（始めた・やめた）アイデアのID。壊れた記録は飛ばす（HOMEとdoctorで示す）。 */
export async function closedIdeaIds(vault: Vault): Promise<Set<string>> {
  const states = ideaStates((await readSomedayReviews(vault)).records);
  return new Set([...states].filter(([, s]) => s?.state === 'closed').map(([id]) => id));
}

/** 休止した日。最後の状態の記録が休止への切り替えなら、その日（記録がない・手で書き換えたならnull）。 */
function pausedOn(changes: ProjectStatusChange[], projectId: string, rule: DayRule): string | null {
  const last = changes.filter(c => c.project_id === projectId).at(-1);
  return last?.to === 'paused' ? todayIn(rule, new Date(last.changed_at)) : null;
}

/** 一覧の1行。reviewedは最後に見直した日（置いた日を含む）。項目のlabelはNOWの行頭の区分（「未解決: 」など。次の一手の本人が追加した行動は「本人が追加: 」）。休止した日も見直した記録もないプロジェクトはnull。 */
export const somedayEntrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('item'), scope: z.string(), title: z.string(), item_key: z.string().regex(/^[a-f0-9]{64}$/), section: z.enum(['next', 'open']), label: z.string(), text: z.string(), since: z.string(), reviewed: z.string() }).strict(),
  z.object({ kind: z.literal('project'), project_id: projectIdSchema, title: z.string(), since: z.string().nullable(), reviewed: z.string().nullable(), /** 再開を考える日。決めていないプロジェクトと旧版の一覧にはない。 */ resume_on: scheduleDateSchema.optional() }).strict(),
  z.object({ kind: z.literal('idea'), idea_id: ideaIdSchema, path: z.string(), summary: z.string(), since: z.string(), reviewed: z.string() }).strict(),
]);
export type SomedayEntry = z.infer<typeof somedayEntrySchema>;
/** しまったアイデア（始めた・やめた）。アプリはアイデアの一覧から外し、「しまったアイデア」に並べる。 */
export const closedIdeaSchema = z.object({ idea_id: ideaIdSchema, action: z.enum(['start', 'drop']), on: scheduleDateSchema }).strict();
export type ClosedIdea = z.infer<typeof closedIdeaSchema>;
export const somedayListSchema = z.object({ schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }), review_days: z.number().int().min(1), entries: z.array(somedayEntrySchema), closed_ideas: z.array(closedIdeaSchema).default([]) }).strict();
export type SomedayList = z.infer<typeof somedayListSchema>;
/** 一覧に載せるアイデアの要約の上限。 */
const SUMMARY_CHARS = 200;

/** 最後に見直した日の古い順（見直した記録のないプロジェクトが先）。同じ日は種類・IDの順。 */
const entryOrder = (e: SomedayEntry) => `${e.kind === 'item' ? 0 : e.kind === 'project' ? 1 : 2}:${e.kind === 'item' ? `${e.scope}:${e.item_key}` : e.kind === 'project' ? e.project_id : e.idea_id}`;
export function sortSomedayEntries(entries: SomedayEntry[]): SomedayEntry[] {
  return entries.sort((a, b) => (a.reviewed ?? '').localeCompare(b.reviewed ?? '') || entryOrder(a).localeCompare(entryOrder(b)));
}
/**
 * 見直していないとみなす行か（最後に見直してからSOMEDAY_REVIEW_DAYS日以上、または見直した記録がない）。
 * 再開を考える日を決めたプロジェクトは、その日まで見直しを求めず、日が来たら「再開を考えるプロジェクト」に出すので数えない。
 */
export const somedayStale = (entry: Pick<SomedayEntry, 'reviewed'> & { resume_on?: string | undefined }, today: string) => entry.resume_on === undefined && (entry.reviewed === null || waitingDays(entry.reviewed, today) >= SOMEDAY_REVIEW_DAYS);
type ProjectEntry = Extract<SomedayEntry, { kind: 'project' }>;
/** 再開を考える日が来た休止中のプロジェクト（日の古い順）。 */
export const dueResumes = (list: Pick<SomedayList, 'entries'>, today: string): (ProjectEntry & { resume_on: string })[] => list.entries.flatMap(e => e.kind === 'project' && projectResumeDue(e.resume_on, today) ? [{ ...e, resume_on: e.resume_on! }] : [])
  .sort((a, b) => a.resume_on.localeCompare(b.resume_on) || a.project_id.localeCompare(b.project_id));
/** 再開を考える日が先の休止中のプロジェクト（日の近い順）。 */
const laterResumes = (list: Pick<SomedayList, 'entries'>, today: string) => list.entries.flatMap(e => e.kind === 'project' && e.resume_on !== undefined && e.resume_on > today ? [{ title: e.title, on: e.resume_on }] : []).sort((a, b) => a.on.localeCompare(b.on) || a.title.localeCompare(b.title));

/**
 * 「いつかやる」の一覧を組み立てる（書き込まない）。項目は直近に生成した項目一覧（now-items）から読む。
 * 進行中のプロジェクトの項目と、プロジェクト未定の本人が追加した行動が対象（休止中のプロジェクトはプロジェクトとして並べる）。
 * 壊れた項目一覧・記録は飛ばす（HOMEとdoctorで示す）。
 */
export async function buildSomedayList(config: HubConfig, vault: Vault, now = new Date(), projectsIn?: Project[]): Promise<SomedayList> {
  const projects = projectsIn ?? await readProjects(config), merged = mergeTargets(projects), entries: SomedayEntry[] = [];
  const scopes = [...projects.filter(p => !merged.has(p.id) && lifecycleOf(p) === 'active').map(p => ({ id: p.id, title: p.title })), { id: UNASSIGNED_SCOPE, title: 'プロジェクト未定' }];
  for (const scope of scopes) {
    let items;
    try { items = (await readNowItems(vault, scope.id))?.items ?? []; } catch { continue; }
    for (const i of items) if (i.resolution === null && i.someday && (scope.id !== UNASSIGNED_SCOPE || i.action)) entries.push({ kind: 'item', scope: scope.id, title: scope.title, item_key: i.key, section: i.section, label: i.label, text: i.text, since: i.someday.since, reviewed: i.someday.reviewed });
  }
  const { records } = await readSomedayReviews(vault);
  let changes: ProjectStatusChange[] = [];
  try { changes = await readProjectStatusChanges(vault); } catch { /* 壊れた状態の記録はdoctorで示す。休止した日は分からないものとして扱う。 */ }
  for (const p of projects) {
    if (merged.has(p.id) || lifecycleOf(p) !== 'paused') continue;
    const since = pausedOn(changes, p.id, config);
    const keeps = records.filter(r => r.target === 'project' && r.target_id === p.id && r.action === 'keep').map(r => r.on).sort();
    const last = keeps.at(-1), reviewed = since !== null && (last === undefined || last < since) ? since : last ?? since;
    const resumeOn = projectResumeOn(p.id, changes, records);
    entries.push({ kind: 'project', project_id: p.id, title: p.title, since, reviewed: reviewed ?? null, ...(resumeOn !== undefined ? { resume_on: resumeOn } : {}) });
  }
  const states = ideaStates(records), closed: ClosedIdea[] = [];
  if ([...states.values()].some(Boolean)) {
    for (const idea of await readIdeas(vault)) {
      const state = states.get(idea.id);
      if (state?.state === 'listed') entries.push({ kind: 'idea', idea_id: idea.id, path: idea.path, summary: clipText(idea.summary.replace(/\s+/g, ' ').trim(), SUMMARY_CHARS), since: state.since, reviewed: state.reviewed });
      else if (state?.state === 'closed') closed.push({ idea_id: idea.id, action: state.action, on: state.on });
    }
  }
  // しまった日の新しい順（同じ日はIDの順）。
  closed.sort((a, b) => b.on.localeCompare(a.on) || a.idea_id.localeCompare(b.idea_id));
  return { schema_version: 1, generated_at: now.toISOString(), review_days: SOMEDAY_REVIEW_DAYS, entries: sortSomedayEntries(entries), closed_ideas: closed };
}

/**
 * Writerロックを持つ呼び出し元から使う。一覧をアプリが読む派生物として書く（内容が変わったときだけ）。
 * forceは、見直しを記録した直後に、一覧の中身が変わらなくても書き直す（アプリは書いた日時で依頼の反映を確かめるため）。
 */
export async function rebuildSomedayLocked(config: HubConfig, vault: Vault, now = new Date(), projects?: Project[], force = false): Promise<SomedayList> {
  const built = await buildSomedayList(config, vault, now, projects), raw = await vault.read(somedayListPath);
  let old: SomedayList | undefined;
  if (raw !== undefined) try { old = somedayListSchema.parse(JSON.parse(raw)); } catch { /* 壊れた一覧は作り直す。 */ }
  if (old && !force && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...somedayListSchema.parse(JSON.parse(JSON.stringify(built))), generated_at: '' })) return old;
  await vault.write(somedayListPath, JSON.stringify(built, null, 2) + '\n');
  return built;
}

/** HOMEに並べる、見直していない行の上限（古い順）。全件はアプリの「いつかやる」で確認する。 */
const HOME_ROWS = 5;
const entryRow = (e: SomedayEntry, today: string) => {
  const age = e.reviewed === null ? '見直した記録なし' : `${e.reviewed === e.since ? '置いてから' : '見直してから'}${waitingDays(e.reviewed, today)}日`;
  if (e.kind === 'item') return `- ${e.scope === UNASSIGNED_SCOPE ? listText(e.title) : `[${listText(e.title)}](10_projects/${e.scope}/NOW.md)`} ${e.section === 'next' ? '次の一手: ' : e.label ? '' : '未解決: '}${clipText(e.label + e.text, 120)}（${age}）`;
  if (e.kind === 'project') return `- 休止中のプロジェクト: [${listText(e.title)}](10_projects/${e.project_id}/project.md)（${age}）`;
  return `- アイデア: [${clipText(e.summary, 80)}](${e.path})（${age}）`;
};
/** HOMEの「いつかやる」の欄（前後の空行は含めない）。一覧が空なら空文字。 */
export function somedaySection(list: SomedayList, today: string): string {
  if (!list.entries.length) return '';
  const stale = list.entries.filter(e => somedayStale(e, today));
  const counts = (['item', 'project', 'idea'] as const).map(k => [k, list.entries.filter(e => e.kind === k).length] as const).filter(([, n]) => n).map(([k, n]) => `${{ item: '項目', project: '休止中のプロジェクト', idea: 'アイデア' }[k]}${n}件`).join('・');
  const later = laterResumes(list, today), resumes = later.length ? `再開を考える日を決めてある休止中のプロジェクト: ${later.length}件（次は${later[0]!.on}の${listText(later[0]!.title)}）。` : '';
  return `## いつかやる（${list.entries.length}件）\n今はやらないが残しておくものとして、本人が移した項目・置いたアイデアと、休止中のプロジェクトです（${counts}）。「次の一手」の一覧と件数には入れていません。${SOMEDAY_REVIEW_DAYS}日以上見直していないもの: ${stale.length}件。${resumes}${stale.length ? `古い${Math.min(stale.length, HOME_ROWS)}件を並べます。` : ''}アプリの「いつかやる」で「始める・そのまま・やめる」を選んでください。${stale.length ? '\n' : ''}${stale.slice(0, HOME_ROWS).map(e => entryRow(e, today)).join('\n')}`;
}
/** ふりかえり（REVIEW.md）の「いつかやる」の欄の行。一覧が空なら空の配列。 */
export function somedayDigestLines(list: SomedayList, today: string): string[] {
  if (!list.entries.length) return [];
  const stale = list.entries.filter(e => somedayStale(e, today)), count = (k: SomedayEntry['kind']) => list.entries.filter(e => e.kind === k).length;
  return ['## いつかやる', `- いつかやる: ${list.entries.length}件（項目 ${count('item')}件・休止中のプロジェクト ${count('project')}件・アイデア ${count('idea')}件。うち${SOMEDAY_REVIEW_DAYS}日以上見直していない ${stale.length}件）`,
    ...dueResumes(list, today).slice(0, 5).map(e => `- 再開を考える日が来た休止中のプロジェクト: [${listText(e.title)}](10_projects/${e.project_id}/project.md)（${e.resume_on}）`),
    ...(stale.length ? ['- 長く見直していないもの（古い順に最大5件）:', ...stale.slice(0, 5).map(e => `  ${entryRow(e, today)}`)] : []), ''];
}

export interface SomedayReviewRequest { target: SomedayTarget; targetId: string; action: SomedayReviewAction; on: string; /** 休止中のプロジェクトの、次に再開を考える日（nullは外す。省くと日を決めない見直し）。 */ resumeOn?: string | null; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface SomedayReviewResult { target: SomedayTarget; targetId: string; action: SomedayReviewAction; reviewId: string; deduped: boolean }
const requestSchema = z.object({
  target: z.enum(somedayTargets), targetId: z.string().min(1).max(100), action: z.enum(somedayReviewActions), on: scheduleDateSchema, resumeOn: scheduleDateSchema.nullable().optional(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional(),
}).strict();

/**
 * アイデアを「いつかやる」に置く・見直す・始めた／やめたとしてしまう・しまったものを戻す、休止中のプロジェクトを「そのまま」と見直したことを記録する。
 * 判断した日は今日まで（端末とのタイムゾーンの違いを見込み、翌日までは受け付ける）。アイデアのファイルとproject.mdは書き換えない。
 * 受付IDのある依頼（端末・CLI）が今の状態と同じ（別の端末や二度押し、CLIの再実行）なら、記録を増やさずに受け付ける。
 * 今の状態に合わない判断と、受付IDのない呼び出しの重ねた判断は、理由を示して断る。
 */
export async function setSomedayReview(config: HubConfig, request: SomedayReviewRequest): Promise<SomedayReviewResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  if (!(r.target === 'idea' ? ideaIdSchema : projectIdSchema).safeParse(r.targetId).success) throw new Error('対象のIDが不正です');
  if (r.target === 'project' && r.action !== 'keep') throw new Error('休止中のプロジェクトを始める・やめるときは、プロジェクトの状態を切り替えてください');
  if (r.target !== 'project' && r.resumeOn !== undefined) throw new Error('再開を考える日は、休止中のプロジェクトにだけ付けられます');
  if (r.on > addDays(todayIn(config, r.now), 1)) throw new Error('判断した日に先の日付は付けられません');
  const result = (reviewId: string, deduped: boolean): SomedayReviewResult => ({ target: r.target, targetId: r.targetId, action: r.action, reviewId, deduped });
  return vault.withLock(async () => {
    // 記録を増やさずに受け付けるときは、既にある記録のIDを返す（アプリはその記録の時刻で反映を確かめる）。
    const deduped = (reviewId: string) => result(reviewId, true);
    const { records } = await readSomedayReviews(vault);
    // アイデアをしまう・戻す・置くと、似ているアイデアの候補に出すかどうかが変わる。次のHOMEの生成を待たずに索引へ映す。
    // 索引を作り直せなくても、記録は残す（アイデアの問題は次のHOMEの生成とdoctorで示す）。
    const rebuildLists = async (): Promise<void> => {
      await rebuildSomedayLocked(config, vault, new Date(), undefined, true);
      if (r.target === 'idea' && r.action !== 'keep') try { await (await import('./idea-links.js')).rebuildIdeaIndexLocked(config, vault); } catch { /* 次のHOMEの生成で作り直す。 */ }
    };
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.target !== r.target || previous.target_id !== r.targetId || previous.action !== r.action || previous.on !== r.on || previous.resume_on !== r.resumeOn) throw new Error('同じ受付IDで別の見直しが記録されています');
        // 記録の後、一覧を作り直す前に停止した場合に備えて作り直す。
        await rebuildLists();
        return deduped(previous.id);
      }
    }
    const mine = records.filter(x => x.target === r.target && x.target_id === r.targetId), latest = mine.at(-1);
    if (r.target === 'project') {
      const projects = await readProjects(config), project = projects.find(p => p.id === r.targetId);
      if (!project) throw new SomedayError({ code: 'someday-refused', cause: 'missing' });
      assertNotMerged(projects, r.targetId);
      if (lifecycleOf(project) !== 'paused') throw new SomedayError({ code: 'someday-refused', cause: 'not-paused' });
      // 同じ日の見直しが重なった依頼は記録を増やさない。日を決める・変える・外す依頼は、今の日と違えば新しい記録にする（日が来た後の「そのまま」も、日を外すので記録する）。
      const current = projectResumeOn(r.targetId, await readProjectStatusChanges(vault), records);
      if (r.sourceEventId && latest?.action === 'keep' && latest.on === r.on && (r.resumeOn === undefined ? !projectResumeDue(current, r.on) : (r.resumeOn ?? undefined) === current)) return deduped(latest.id);
      if (typeof r.resumeOn === 'string') assertProjectResumeDate(r.resumeOn, r.on);
    } else {
      if (!(await readIdeas(vault)).some(i => i.id === r.targetId)) throw new SomedayError({ code: 'someday-refused', cause: 'missing' });
      const state = ideaStates(mine).get(r.targetId) ?? null;
      if (r.action === 'add') {
        if (state?.state === 'listed') {
          if (r.sourceEventId && latest) return deduped(latest.id);
          throw new SomedayError({ code: 'someday-refused', cause: 'listed' });
        }
      } else if (r.action === 'keep') {
        if (state?.state !== 'listed') throw new SomedayError({ code: 'someday-refused', cause: 'not-listed' });
        if (state.reviewed === r.on && r.sourceEventId) return deduped(latest!.id);
      } else if (r.action === 'reopen') {
        if (state?.state !== 'closed') {
          if (r.sourceEventId && latest?.action === 'reopen') return deduped(latest.id);
          throw new SomedayError({ code: 'someday-refused', cause: 'not-closed' });
        }
      } else if (state?.state === 'closed') {
        // 始めた・やめたは、「いつかやる」に置いていないアイデアにも記録できる。既にしまったアイデアは、同じ判断の依頼だけ受け付ける。
        if (r.sourceEventId && latest?.action === r.action) return deduped(latest.id);
        throw new SomedayError({ code: 'someday-refused', cause: 'closed' });
      }
    }
    const record: SomedayReview = { schema_version: 1, id: `SDR-${ulid()}`, target: r.target, target_id: r.targetId, action: r.action, on: r.on, ...(r.resumeOn !== undefined ? { resume_on: r.resumeOn } : {}), source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(reviewPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('「いつかやる」の記録が競合しました');
    await rebuildLists();
    return result(record.id, false);
  });
}
