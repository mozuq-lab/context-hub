import { z } from 'zod';
import { buildReviewIndex, type ReviewCandidate } from './candidate-review.js';
import { readInputs } from './capture.js';
import { readClientPreferences, type ClientPreferences } from './client-preferences.js';
import { listConflicts } from './conflicts.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { readGitDraftRecords, type GitDraftView } from './git-drafts.js';
import { blockSettled, prerequisiteLists, prerequisiteState } from './item-blocks.js';
import { readDueDecisionChecks } from './item-decision-checks.js';
import { questionWaiting } from './item-questions.js';
import { itemKeySchema, itemScopeSchema, readItemResolutions, readNowItems, UNASSIGNED_SCOPE, type NowItem, type NowItems } from './item-resolutions.js';
import { type DayRule, todayIn } from './day-rule.js';
import { addDays, awaitingRound, duePlacement, repeatOfListed, scheduleBucket, scheduleDateSchema } from './item-schedules.js';
import { readWaitReplies, waitRepliesPath, type WaitReply } from './item-wait-replies.js';
import { autoRetryDue, autoRetryPlanned, pendingOrganizeRetries, readOrganizeRetries, type OrganizeRetryRecord } from './organize-retries.js';
import { readOrganizeSkips, readOrganizeSkipState } from './organize-skips.js';
import { concernIdSchema, dueConcerns, latestConcerns, readProjectConcerns, type ProjectConcernsRecord } from './project-concerns.js';
import { lifecycleOf, readProjectStatusChanges } from './project-status.js';
import { mergeTargets, projectIdSchema, readProjects } from './projects.js';
import { dueRevisits, readRecordRevisits, type RecordRevisit } from './record-revisits.js';
import { buildSomedayList, dueResumes, readSomedayReviews, somedayStale, type SomedayList } from './someday.js';
import { parseMarkdown, type Vault } from './storage.js';
import { associatedProjects, autoRegion, projectActivity, readReceipts } from './views.js';
import type { HubConfig, Input, Project } from './types.js';

/**
 * アプリの「今日」と「確認」の画面に並べるもの（90_system/screen-state.json）。期日の数え方・まとまりの分け方・並べ方の規則を本体で1回だけ計算し、
 * アプリが同じ規則を書き写さなくて済むようにする。モデルは使わない。ほかの一覧（項目一覧・確認待ち・「いつかやる」など）から作る派生物で、消しても次のHOMEの更新で作り直す。
 * - 行はIDだけを持つ（本文・期日・印は、項目一覧や原文から読む）。本文を写さないので、秘密情報らしい文字列も、ほかの一覧より増えない。
 * - 日付で変わるものは、今日と明日の分を並べる（daysのon）。日付が変わってからMac miniの次の更新が届くまでも、アプリは明日の分を使える。どの日にも当たらないときは使わない。
 * - 端末だけが知っていることは入れない: 反映待ちの依頼（送ったばかりのもの・答えたもの）、「今日やること」の今の選択、断られた依頼、バックアップの注意。
 *   アプリは、ここの行から反映待ちのものと選んだものを外して並べる。項目一覧に見当たらない・片付いている項目の行も外す（ファイルが別々に同期されるため）。
 */
export const screenStatePath = '90_system/screen-state.json';
/** 並べておく日数（今日と明日）。 */
export const SCREEN_STATE_DAYS = 2;
/** 1つの一覧に載せる行の上限。全体の件数はtotalで示す。 */
export const SCREEN_ROWS_MAX = 300;
/** 「今日やることの候補」に載せる数。画面に出すのは3件だが、アプリが今日やること・持ち越し・反映待ちを外しても足りるよう多めに載せる。 */
export const SCREEN_OFFERS_MAX = 20;
/** 「続きから」に載せるプロジェクトの数（画面に出すのは3件）。 */
export const SCREEN_CONTINUES_MAX = 10;
/** 期日が近いものに出す日数（今日から何日先まで）。「必ず」の期日は1日早く出す。 */
export const NEAR_DAYS = 1, NEAR_FIRM_DAYS = 2;

const inputId = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/), scoped = { scope: itemScopeSchema, item_key: itemKeySchema };
const itemRow = z.object(scoped).strict();
const list = <T extends z.ZodTypeAny>(row: T) => z.object({ total: z.number().int().nonnegative(), rows: z.array(row).max(SCREEN_ROWS_MAX) }).strict();
const openWhy = ['ready', 'due', 'soft-late', 'project', 'stale'] as const;
const continueKinds = ['own', 'summary', 'memo', 'record', 'none'] as const;
const daySchema = z.object({
  /** この日（設定のタイムゾーンの、本体の「今日」）の画面の分。 */ on: scheduleDateSchema,
  today: z.object({
    /** 期日が近いもの（期日の近い順）。過ぎたもの・今日・明日、「必ず」は2日先まで。「目安」を過ぎただけのもの・次の回を待つ定例・AIに任せた先の期日・待っているものは除く。 */
    near: list(z.object({ ...scoped, due: scheduleDateSchema }).strict()),
    /** 取りかかり中（印を更新した日の新しい順）。nearに出したものは除く。 */ doing: list(itemRow),
    /** 今日やることの候補: 取りかかり中、7日以内の期日、期日のないもの（自分で足したもの・動いているプロジェクトを先に）。nearに出したものは除く。 */ offers: z.array(itemRow).max(SCREEN_OFFERS_MAX),
    /**
     * 続きから書けるプロジェクト。現在地のあるもの、ないもの、止まっているものの順で、その中はピン留め・最近動いた順。
     * kindは添える文: own=本人の現在地 / summary=作業要約の現在地 / memo=最後のメモ（本人）/ record=最後の作業の記録（AI）/ none=まだ何もない。memo・recordのinput_idは元のメモ。
     */
    continues: z.array(z.object({ project_id: projectIdSchema, kind: z.enum(continueKinds), input_id: inputId.optional(), stale: z.boolean() }).strict()).max(SCREEN_CONTINUES_MAX),
  }).strict(),
  confirm: z.object({
    /** 見直す日が来た連絡待ち（頼んだ日の古い順）。「返事が来たかも」に出したものは除く。 */ wait_checks: list(itemRow),
    /** 再開を考える日が来た休止中のプロジェクト。 */ resumes: list(z.object({ project_id: projectIdSchema }).strict()),
    /** また読む日が来た記録。 */ revisits: list(z.object({ input_id: inputId }).strict()),
    /** 見直す日が来た懸念。 */ concerns: list(z.object({ project_id: projectIdSchema, concern_id: concernIdSchema }).strict()),
    /** 答え合わせの日が来た決めごと（解決の記録のID）。 */ decision_checks: list(z.object({ ...scoped, resolution_id: z.string() }).strict()),
    /** 止まっているプロジェクト（長く止まっている順）。last_atは最後に動いた日時。 */ stalled: list(z.object({ project_id: projectIdSchema, last_at: z.string() }).strict()),
    /** まだ決めていないこと。whyは並べる順のまとまり（先に済ませることが片付いた・期日・目安を過ぎた・プロジェクトごと・止まっているプロジェクト）。 */ open: list(z.object({ ...scoped, why: z.enum(openWhy) }).strict()),
    /** まだ決めていないことのうち、いまは決めないもの（順番待ち、見直す日まで休ませたもの、次の回を待つものの順）。 */ shelved: list(itemRow),
    /** 「いつかやる」のうち、しばらく見直していないもの。idは項目キー・プロジェクトID・アイデアID。 */ someday: list(z.object({ kind: z.enum(['item', 'project', 'idea']), id: z.string(), scope: itemScopeSchema.optional() }).strict()),
  }).strict(),
}).strict();
export const screenStateSchema = z.object({
  schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }),
  /** 日付で変わらない、「確認」に並べるもの。 */
  confirm: z.object({
    /** AIが読めず、本人が答えないと進まないメモ（読めなかった入力のID）。自動でやり直すもの・やり直しを頼んだもの・「読まなくてよい」としたものは除く。 */ unread: list(z.object({ input_id: inputId }).strict()),
    /** 手で書き換えたため、NOWの更新が止まったプロジェクト。 */ conflicts: list(z.object({ project_id: projectIdSchema }).strict()),
    /** 任せたAIからの、答えを待っている質問（聞いた日の古い順）。 */ questions: list(z.object({ ...scoped, ask_id: z.string() }).strict()),
    /** 返事が来たかもしれない連絡待ち（頼んだ日の古い順）。 */ replies: list(z.object({ ...scoped, input_id: inputId }).strict()),
    /** 片付いたかも。 */ done: list(itemRow),
    /** プロジェクト案（もとのメモが多い順）。まとめた案は代表の案だけを載せる。 */ proposals: list(z.object({ candidate_id: z.string(), memos: z.number().int().nonnegative() }).strict()),
    /** 方針・好み・知識の候補。まとめた候補は代表だけを載せる。 */ policies: list(z.object({ candidate_id: z.string() }).strict()),
    /** AIがメモから拾った、やることの候補（新しいメモの順）。kindがproposalの行は、項目一覧のproposalsのkey。 */ candidates: list(z.object({ ...scoped, kind: z.enum(['item', 'proposal']) }).strict()),
    /** まだ決めていないことの欄にある、決めることではないAIの読み取り（確かめていない現在地・前の作業要約との差異）。 */ readings: list(itemRow),
    /** コミット履歴の下書き。 */ drafts: list(z.object({ draft_id: z.string() }).strict()),
  }).strict(),
  days: z.array(daySchema).min(1).max(SCREEN_STATE_DAYS),
  /** 読めなかった記録の名前。当たる欄は空か足りない（HOMEの「失敗と競合」に理由を示す）。アプリはこれがある間、自分で数えるか、足りないことを示す。 */ incomplete: z.array(z.string()).min(1).optional(),
}).strict();
export type ScreenState = z.infer<typeof screenStateSchema>;
type ScreenDay = ScreenState['days'][number];
type ItemRef = z.infer<typeof itemRow>;

const rowsOf = <T>(rows: T[]) => ({ total: rows.length, rows: rows.slice(0, SCREEN_ROWS_MAX) });
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** 進行中のプロジェクトと、その並び・動き。 */
interface ProjectState { project: Project; list?: NowItems; pinned: boolean; latest?: string; kind: typeof continueKinds[number]; memo?: string }
/** 項目の1行。orderは置き場の中での並び。 */
interface Row { scope: string; item: NowItem; order: number }
interface Sources {
  rule: DayRule; staleDays: number;
  /** 進行中のプロジェクト（ピン留めを本人の決めた順に先頭へ、残りは最近動いた順）。 */ active: ProjectState[];
  unassigned: NowItem[]; picked: Set<string>;
  settled: (item: NowItem) => boolean | undefined; reading: (item: NowItem) => 'next' | 'current' | undefined;
  replies: WaitReply[]; someday: SomedayList; revisits: RecordRevisit[]; inputs: Input[]; concerns: ProjectConcernsRecord[]; concernProjects: Project[];
}

/**
 * 本人の印が付いた行か（AIが拾った行でも、本人が期日・取りかかり中などを付けていれば、自分のものとして並べる）。
 * 印のない行は「やることの候補」に分ける。pickedは「今日やること」に選んだ項目と、持ち越しの確認に残る項目。
 */
export function personMarked(item: NowItem, picked: ReadonlySet<string> = new Set()): boolean {
  return !!(item.action || item.schedule?.due || item.schedule?.review_after || item.progress || item.waiting || item.promise || item.delegation || item.question || item.someday
    || item.effort || item.contexts?.length || item.references?.length || item.steps || item.after || item.agenda || item.options || item.milestone || item.notes) || picked.has(item.key);
}

/** 1つの欄（次の一手・まだ決めていないこと）の行を、その日の置き場に分けた結果。 */
interface Placed { progress: Row[]; ready: Row[]; due: Row[]; softLate: Row[]; promised: Row[]; projects: Row[]; stale: Row[]; unassigned: Row[]; blocked: Row[]; resting: Row[]; routines: Row[]; checks: Row[]; dated: Row[] }
const due = (r: Row) => r.item.schedule?.due ?? null;
const byScope = (a: Row, b: Row) => compare(a.scope, b.scope) || a.order - b.order;
const byDue = (a: Row, b: Row) => compare(due(a)!, due(b)!) || byScope(a, b);

function place(s: Sources, section: 'next' | 'open', today: string, stale: (p: ProjectState) => boolean): Placed {
  const out: Placed = { progress: [], ready: [], due: [], softLate: [], promised: [], projects: [], stale: [], unassigned: [], blocked: [], resting: [], routines: [], checks: [], dated: [] };
  const replied = new Set(s.replies.map(r => `${r.project_id}\n${r.item_key}`));
  const put = (row: Row, rest: Row[]) => {
    const { item } = row, schedule = item.schedule ? { due: item.schedule.due, review_after: item.schedule.review_after, repeat: repeatOfListed(item.schedule) } : undefined;
    const date = () => { if (due(row) !== null) out.dated.push(row); };
    // 頼まれたこと・任せたことは、連絡待ちの印があっても、返す・任せているものとして扱う（HOMEと同じ）。
    if (item.promise) { date(); out.promised.push(row); return; }
    if (item.delegation) { date(); return; }
    if (item.waiting) {
      if (!replied.has(`${row.scope}\n${item.key}`) && schedule?.review_after && schedule.review_after <= today) out.checks.push(row);
      return;
    }
    const settled = s.settled(item);
    if (settled === false) { date(); out.blocked.push(row); return; }
    if (section === 'next' && item.progress) { date(); out.progress.push(row); return; }
    if (settled) { date(); out.ready.push(row); return; }
    const { bucket, hidden } = scheduleBucket(schedule, today);
    if (hidden) { out.resting.push(row); return; }
    if (due(row) === null) { rest.push(row); return; }
    out.dated.push(row);
    if (awaitingRound(schedule, today)) { out.routines.push(row); return; }
    (bucket === 'overdue' && duePlacement(bucket, item.schedule!.firmness ?? null) === 'soft-late' ? out.softLate : out.due).push(row);
  };
  for (const p of s.active) {
    const rest = stale(p) && !p.pinned ? out.stale : out.projects, items = (p.list?.items ?? []).filter(i => i.resolution === null && !i.someday);
    let order = 0;
    for (const item of items.filter(i => i.section === section)) if (personMarked(item, s.picked) || (section === 'open' && toDecide(s, item))) put({ scope: p.project.id, item, order: order++ }, rest);
    // 未解決の欄の連絡待ち・頼まれたこと・AIに任せた項目も、次の一手にまとめる（HOMEと同じ）。
    if (section === 'next') for (const item of items.filter(i => i.section === 'open' && (i.promise || i.delegation || i.waiting))) put({ scope: p.project.id, item, order: order++ }, rest);
  }
  if (section === 'next') s.unassigned.filter(i => i.resolution === null && !i.someday && personMarked(i, s.picked)).forEach((item, order) => put({ scope: UNASSIGNED_SCOPE, item, order }, out.unassigned));
  // 「必ず」の期限切れ・今日を先頭に、残りは期日の近い順。
  const first = (r: Row) => Number(r.item.schedule?.firmness === 'firm' && due(r)! <= today);
  out.due.sort((a, b) => first(b) - first(a) || byDue(a, b));
  out.softLate.sort(byDue); out.dated.sort(byDue); out.routines.sort(byDue); out.blocked.sort(byScope);
  out.progress.sort((a, b) => compare(b.item.progress!.updated, a.item.progress!.updated) || compare(a.item.progress!.since, b.item.progress!.since) || byScope(a, b));
  out.promised.sort((a, b) => compare(due(a) ?? '9999', due(b) ?? '9999') || compare(a.item.promise!.since, b.item.promise!.since) || byScope(a, b));
  out.checks.sort((a, b) => compare(a.item.waiting!.since, b.item.waiting!.since) || byScope(a, b));
  return out;
}
const UNVERIFIED = '未確認: ', DIFFERENCE = '過去の報告との差異';
/** 印のない未解決の行が、決めることか。「未確認」として載る次の一手（候補に出す）と、現在地の読み取りは、決めることではない。どちらの読み取りか分からない行は、隠さずに決めることとする。 */
function toDecide(s: Sources, item: NowItem): boolean {
  return item.label === UNVERIFIED ? s.reading(item) === undefined : !item.label.startsWith(DIFFERENCE);
}

const ref = (r: Row): ItemRef => ({ scope: r.scope, item_key: r.item.key });
function dayOf(s: Sources, clock: Date, checks: ScreenDay['confirm']['decision_checks']['rows']): ScreenDay {
  const today = todayIn(s.rule, clock), at = (p: ProjectState) => p.latest === undefined ? Number.NEGATIVE_INFINITY : Date.parse(p.latest);
  const stale = (p: ProjectState) => p.latest !== undefined && clock.getTime() - at(p) > s.staleDays * 86_400_000;
  const next = place(s, 'next', today, stale), open = place(s, 'open', today, stale);
  const near: Row[] = [], shown = new Set<string>(), id = (r: Row) => `${r.scope}\n${r.item.key}`;
  for (const r of [...next.dated, ...open.dated]) {
    const on = due(r)!, firmness = r.item.schedule!.firmness ?? null;
    if (shown.has(id(r)) || on > addDays(today, firmness === 'firm' ? NEAR_FIRM_DAYS : NEAR_DAYS) || (on < today && firmness === 'soft') || (r.item.delegation && on > today)
      || awaitingRound({ due: on, repeat: repeatOfListed(r.item.schedule!) }, today)) continue;
    shown.add(id(r)); near.push(r);
  }
  near.sort((a, b) => compare(due(a)!, due(b)!));
  const week = addDays(today, 7), loose = [...next.ready, ...next.projects, ...next.unassigned, ...next.stale], offered = new Set<string>();
  const offers = [...next.progress, ...[...next.due, ...next.promised].filter(r => due(r) !== null && due(r)! <= week), ...loose.filter(r => r.item.action), ...loose.filter(r => !r.item.action)]
    .filter(r => !shown.has(id(r)) && !offered.has(id(r)) && offered.add(id(r)));
  const rank = (p: ProjectState) => stale(p) ? 2 : p.kind === 'own' || p.kind === 'summary' ? 0 : 1;
  const continues = [...s.active].sort((a, b) => rank(a) - rank(b) || Number(b.pinned) - Number(a.pinned) || (at(a) === at(b) ? 0 : at(b) - at(a)) || compare(a.project.id, b.project.id));
  const concerns = s.concernProjects.flatMap(p => dueConcerns(latestConcerns(s.concerns, p.id)?.concerns ?? [], today).map(c => ({ on: c.review_on!, row: { project_id: p.id, concern_id: c.id } }))).sort((a, b) => compare(a.on, b.on));
  const why = (rows: Row[], reason: typeof openWhy[number]) => rows.map(r => ({ ...ref(r), why: reason }));
  return {
    on: today,
    today: {
      near: rowsOf(near.map(r => ({ ...ref(r), due: due(r)! }))), doing: rowsOf(next.progress.filter(r => !shown.has(id(r))).map(ref)), offers: offers.slice(0, SCREEN_OFFERS_MAX).map(ref),
      continues: continues.slice(0, SCREEN_CONTINUES_MAX).map(p => ({ project_id: p.project.id, kind: p.kind, ...(p.memo ? { input_id: p.memo } : {}), stale: stale(p) })),
    },
    confirm: {
      wait_checks: rowsOf(next.checks.map(ref)), resumes: rowsOf(dueResumes(s.someday, today).map(e => ({ project_id: e.project_id }))),
      revisits: rowsOf(dueRevisits(s.revisits, s.inputs, s.rule, clock).due.map(r => ({ input_id: r.inputId }))), concerns: rowsOf(concerns.map(c => c.row)), decision_checks: rowsOf(checks),
      stalled: rowsOf(s.active.filter(stale).sort((a, b) => at(a) - at(b)).map(p => ({ project_id: p.project.id, last_at: p.latest! }))),
      open: rowsOf([...why(open.ready, 'ready'), ...why(open.due, 'due'), ...why(open.softLate, 'soft-late'), ...why(open.projects, 'project'), ...why(open.stale, 'stale')]), shelved: rowsOf([...open.blocked, ...open.resting, ...open.routines].map(ref)),
      someday: rowsOf(s.someday.entries.filter(e => somedayStale(e, today)).map(e => e.kind === 'item' ? { kind: e.kind, id: e.item_key, scope: e.scope } : { kind: e.kind, id: e.kind === 'project' ? e.project_id : e.idea_id })),
    },
  };
}

export interface ScreenStateInputs { projects?: Project[]; effective?: EffectiveInput[]; review?: ReviewCandidate[]; drafts?: GitDraftView[] }
/** 画面用の状態を計算する（書き込まない）。読めない記録があっても、残りで作り、名前をincompleteに入れる。 */
export async function buildScreenState(config: HubConfig, vault: Vault, now = new Date(), inputs: ScreenStateInputs = {}): Promise<ScreenState> {
  const incomplete = new Set<string>();
  const safe = async <T>(name: string, read: () => Promise<T>, fallback: T): Promise<T> => { try { return await read(); } catch { incomplete.add(name); return fallback; } };
  /** 読めない記録を1件ずつ外して返す読み方では、外したものがあれば足りないとする。 */
  const records = async <T>(name: string, read: () => Promise<{ records: T[]; problems: string[] }>): Promise<T[]> => safe(name, async () => { const r = await read(); if (r.problems.length) incomplete.add(name); return r.records; }, []);
  const projects = inputs.projects ?? await readProjects(config), effective = inputs.effective ?? await readEffectiveInputs(config), merged = mergeTargets(projects);
  const preferences = await safe<ClientPreferences | undefined>('client-preferences', () => readClientPreferences(vault), undefined);
  const pins = preferences?.groups.pins?.value.ids ?? [], picks = (preferences?.groups.today_all ?? preferences?.groups.today)?.value;
  // 「今日やること」に選んだ項目は、AIが拾った行でも本人のものとして並べる。前の日に選んで残ったものは、アプリが翌日に続けるかを聞くので、選んだ日は問わない。
  const picked = new Set([...(picks?.picks ?? []), ...(picks?.carry ?? [])].map(p => p.item_key));

  // 最後のメモ（作業要約・本人のメモ）をプロジェクトごとに1つ選ぶ。行動は一覧の行として出ているので除く。
  const last = new Map<string, EffectiveInput>(), roots = new Map(effective.map(u => [u.chain.root.id, u]));
  for (const unit of [...effective].sort((a, b) => Date.parse(b.chain.root.occurred_at) - Date.parse(a.chain.root.occurred_at) || compare(b.chain.root.id, a.chain.root.id))) {
    if (unit.chain.root.kind === 'action') continue;
    for (const id of unit.receipt ? associatedProjects(unit.chain.root, unit.receipt, config) : unit.chain.root.project ? [unit.chain.root.project] : []) { const to = merged.get(id) ?? id; if (!last.has(to)) last.set(to, unit); }
  }
  const nowOf = (scope: string) => safe<NowItems | undefined>(`now-items/${scope}`, () => readNowItems(vault, scope), undefined);
  const stateOf = async (project: Project): Promise<ProjectState> => {
    const nowList = await nowOf(project.id), latest = (await projectActivity(vault, project.id)).latest, memo = last.get(project.id);
    const raw = await vault.read(`10_projects/${project.id}/NOW.md`);
    // projectActivityは読めないNOWを「動きなし」と同じに返すので、ここで見分ける。
    if (raw !== undefined) try { parseMarkdown(raw); } catch { incomplete.add(`now/${project.id}`); }
    const reported = nowList?.current ? false : hasReportedCurrent(raw);
    const kind = nowList?.current ? 'own' : reported ? 'summary' : memo ? memo.chain.latest.origin === 'user-note' ? 'memo' : 'record' : 'none';
    return { project, pinned: pins.includes(project.id), kind, ...(nowList ? { list: nowList } : {}), ...(latest ? { latest } : {}), ...(memo && (kind === 'memo' || kind === 'record') ? { memo: memo.chain.root.id } : {}) };
  };
  const live = projects.filter(p => !merged.has(p.id)), active: ProjectState[] = [];
  for (const project of live) if (lifecycleOf(project) === 'active') active.push(await stateOf(project));
  const at = (p: ProjectState) => p.latest === undefined ? Number.NEGATIVE_INFINITY : Date.parse(p.latest), pin = (id: string) => { const n = pins.indexOf(id); return n < 0 ? pins.length : n; };
  active.sort((a, b) => pin(a.project.id) - pin(b.project.id) || (at(a) === at(b) ? 0 : at(b) - at(a)) || compare(a.project.id, b.project.id));
  /** ピン留めを先頭に、進行中、休止・完了の順（NOWの更新停止・質問・下書きの並び）。 */
  const ordered = [...live].sort((a, b) => pin(a.id) - pin(b.id) || Number(lifecycleOf(b) === 'active') - Number(lifecycleOf(a) === 'active')), placeOf = (id: string) => ordered.findIndex(p => p.id === id);
  const unassignedList = await nowOf(UNASSIGNED_SCOPE), unassigned = unassignedList?.items ?? [];
  // 選んだ後で、ほぼ同じ行としてまとめられた項目は、代表の行を選んだものとする。
  for (const f of [...active.map(p => p.list), unassignedList].flatMap(l => l?.folds ?? [])) if (picked.has(f.key)) picked.add(f.into.key);

  const before = await prerequisiteLists(vault, [...projects.map(p => p.id), UNASSIGNED_SCOPE]);
  // prerequisiteListsと「いつかやる」の一覧は、読めない記録を黙って外すので、同じ記録を確かめておく。
  await safe('item-resolutions', () => readItemResolutions(vault), []); await records('someday-reviews', () => readSomedayReviews(vault)); await safe('project-status', () => readProjectStatusChanges(vault), []);
  const settled = (item: NowItem) => item.after ? blockSettled(item.after.items.map(a => prerequisiteState(a, before.lists, before.resolutions, before.targets))) : undefined;
  // 「未確認」の行は、次の一手と現在地のどちらから抜き出したかを項目一覧に書かないので、処理記録で見分ける（両方にあれば次の一手）。
  const reading = (item: NowItem) => {
    const extracted = roots.get(item.input_id)?.receipt?.result?.extracted, has = (rows: { text: string }[] | undefined) => !!rows?.some(r => r.text === item.text);
    return has(extracted?.next) ? 'next' as const : has(extracted?.current) ? 'current' as const : undefined;
  };

  const waitList = await readWaitReplies(vault);
  if (!waitList && await vault.read(waitRepliesPath) !== undefined) incomplete.add('wait-replies');
  const waitReplies = waitList?.replies ?? [], items = new Map<string, NowItem>();
  for (const p of active) for (const i of p.list?.items ?? []) items.set(`${p.project.id}\n${i.key}`, i);
  for (const i of unassigned) items.set(`${UNASSIGNED_SCOPE}\n${i.key}`, i);
  const replies = waitReplies.filter(r => { const i = items.get(`${r.project_id}\n${r.item_key}`); return i?.resolution === null && i.waiting?.since === r.since && !i.someday && !i.delegation && !i.promise; });
  const emptySomeday: SomedayList = { schema_version: 1, generated_at: now.toISOString(), review_days: 1, entries: [], closed_ideas: [] };
  const sources: Sources = {
    rule: config, staleDays: config.retrieve.staleDays, active, unassigned, picked, settled, reading, replies,
    someday: await safe('someday', () => buildSomedayList(config, vault, now, projects), emptySomeday),
    revisits: await records('record-revisits', () => readRecordRevisits(vault)), inputs: await safe('inputs', () => readInputs(config), []),
    concerns: await records('project-concerns', () => readProjectConcerns(vault)), concernProjects: live.filter(p => lifecycleOf(p) !== 'done'),
  };
  const days: ScreenDay[] = [];
  for (let n = 0; n < SCREEN_STATE_DAYS; n++) {
    const clock = new Date(now.getTime() + n * 86_400_000);
    const checks = await safe('decision-checks', async () => { const { due: rows, problems } = await readDueDecisionChecks(config, vault, clock); if (problems.length) incomplete.add('decision-checks'); return rows; }, []);
    const day = dayOf(sources, clock, checks.map(v => ({ scope: merged.get(v.projectId) ?? v.projectId, item_key: v.itemKey, resolution_id: v.resolution })));
    days.push(day);
  }

  // 日付で変わらないもの。
  const candidates: { row: ScreenState['confirm']['candidates']['rows'][number]; input: string; order: number }[] = [], readings: ItemRef[] = [], done: ItemRef[] = [];
  const candidate = (scope: string, key: string, input: string, kind: 'item' | 'proposal') => candidates.push({ row: { scope, item_key: key, kind }, input, order: candidates.length });
  for (const { project: { id }, list: nowList } of active) {
    const listed = (nowList?.items ?? []).filter(i => i.resolution === null && !i.someday);
    for (const i of listed) if (i.hints?.length) done.push({ scope: id, item_key: i.key });
    const unmarked = listed.filter(i => !personMarked(i, picked));
    for (const i of unmarked) if (i.section === 'next') candidate(id, i.key, i.input_id, 'item');
    for (const i of unmarked) if (i.section === 'open' && !toDecide(sources, i)) { if (i.label === UNVERIFIED && reading(i) === 'next') candidate(id, i.key, i.input_id, 'item'); else readings.push({ scope: id, item_key: i.key }); }
    for (const p of nowList?.proposals ?? []) candidate(id, p.key, p.input_id, 'proposal');
  }
  for (const i of unassigned) if (i.resolution === null && !i.someday && !personMarked(i, picked)) candidate(UNASSIGNED_SCOPE, i.key, i.input_id, 'item');
  const wrote = (id: string) => { const r = roots.get(id); return r ? Date.parse(r.chain.root.occurred_at) : Number.NEGATIVE_INFINITY; };
  candidates.sort((a, b) => { const x = wrote(a.input), y = wrote(b.input); return (x === y ? 0 : y - x) || compare(a.row.scope, b.row.scope) || a.order - b.order; });

  const questions = [...live.filter(p => lifecycleOf(p) === 'paused').map(p => p.id)];
  const asked: { row: ItemRef & { ask_id: string }; on: string }[] = [];
  const ask = (scope: string, rows: readonly NowItem[]) => { for (const i of rows) if (i.resolution === null && !i.someday && questionWaiting(i)) asked.push({ row: { scope, item_key: i.key, ask_id: i.question.ask_id }, on: i.question.asked_on }); };
  for (const id of questions) ask(id, (await nowOf(id))?.items ?? []);
  for (const p of active) ask(p.project.id, p.list?.items ?? []);
  ask(UNASSIGNED_SCOPE, unassigned);
  const review = (inputs.review ?? (await safe('review', async () => (await buildReviewIndex(config, { now })).items, []))).filter(c => c.status === 'pending');
  const byId = new Map(review.map(c => [c.id, c])), leads = review.filter(c => !(c.duplicateOf && byId.has(c.duplicateOf)) && !(c.foldedInto && byId.has(c.foldedInto)));
  const proposals = leads.filter(c => c.kind === 'project').map((c, n) => ({ n, candidate_id: c.id, memos: new Set([c, ...(c.duplicates ?? []).flatMap(id => byId.get(id) ?? [])].flatMap(x => x.inputIds)).size })).sort((a, b) => b.memos - a.memos || a.n - b.n);
  const conflicts = (await safe('conflicts', () => listConflicts(config), [])).flatMap(g => g.kind === 'now' && g.projectId && placeOf(g.projectId) >= 0 ? [g.projectId] : []).sort((a, b) => placeOf(a) - placeOf(b));
  const drafts = (inputs.drafts ?? await safe('git-drafts', async () => { const r = await readGitDraftRecords(config); if (r.problems.length) incomplete.add('git-drafts'); return r.drafts; }, []))
    .filter(d => d.status === 'pending').map((d, n) => ({ d, n, project: placeOf(merged.get(d.project_id) ?? d.project_id) })).filter(x => x.project >= 0).sort((a, b) => a.project - b.project || a.n - b.n);
  await records('organize-skips', () => readOrganizeSkips(vault));
  const retries = await records('organize-retries', () => readOrganizeRetries(vault)), unread = await safe('receipts', () => unreadInputs(config, vault, effective, retries, now), []);

  return screenStateSchema.parse({
    schema_version: 1, generated_at: now.toISOString(),
    confirm: {
      unread: rowsOf(unread.map(id => ({ input_id: id }))), conflicts: rowsOf(conflicts.map(id => ({ project_id: id }))), questions: rowsOf(asked.sort((a, b) => compare(a.on, b.on) || compare(a.row.ask_id, b.row.ask_id)).map(q => q.row)),
      replies: rowsOf([...replies].sort((a, b) => compare(a.since, b.since)).map(r => ({ scope: r.project_id, item_key: r.item_key, input_id: r.input_id }))), done: rowsOf(done),
      proposals: rowsOf(proposals.map(({ candidate_id, memos }) => ({ candidate_id, memos }))), policies: rowsOf(leads.filter(c => c.kind !== 'project').map(c => ({ candidate_id: c.id }))),
      candidates: rowsOf(candidates.map(c => c.row)), readings: rowsOf(readings), drafts: rowsOf(drafts.map(x => ({ draft_id: x.d.id }))),
    },
    days, ...(incomplete.size ? { incomplete: [...incomplete].sort() } : {}),
  });
}

/** NOWの「現在地」に、作業要約から載せた行（出典の付いた行）があるか。 */
function hasReportedCurrent(raw: string | undefined): boolean {
  const auto = raw === undefined ? undefined : autoRegion(raw)?.auto;
  const section = auto?.split(/^#{1,2} /m).find(s => s.startsWith('現在地\n'));
  return section !== undefined && /\[IN-[0-9A-HJKMNP-TV-Z]{26}\]\(/.test(section);
}
/** AIが読めず、本人が答えないと進まないメモ（新しい順）。 */
async function unreadInputs(config: HubConfig, vault: Vault, effective: readonly EffectiveInput[], retries: OrganizeRetryRecord[], now: Date): Promise<string[]> {
  const receipts = new Map((await readReceipts(config)).map(r => [r.input_id, r])), retrying = pendingOrganizeRetries(retries, receipts), { skipped, reopened } = await readOrganizeSkipState(vault, receipts);
  return effective.filter(u => u.chain.root.kind !== 'action').map(u => u.chain.latest).filter(i => {
    const r = receipts.get(i.id);
    return r?.status === 'failed' && !skipped.has(i.id) && !retrying.has(i.id) && !reopened.has(i.id) && !autoRetryDue(r, config.organize.maxAttempts, now) && !autoRetryPlanned(r, config.organize.maxAttempts);
  }).sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at) || compare(b.id, a.id)).map(i => i.id);
}

/** Writerロックを持つ呼び出し元から使う。中身が変わったときだけ書く（日が変わればdaysが変わるので書き直す）。 */
export async function rebuildScreenStateLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: ScreenStateInputs = {}): Promise<ScreenState> {
  const state = await buildScreenState(config, vault, now, inputs), old = await readScreenState(vault);
  if (old && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...state, generated_at: '' })) return old;
  await vault.write(screenStatePath, JSON.stringify(state) + '\n');
  return state;
}
/** 書いてある状態を読む。ない・読めなければundefined。 */
export async function readScreenState(vault: Vault): Promise<ScreenState | undefined> {
  const raw = await vault.read(screenStatePath);
  if (raw === undefined) return undefined;
  try { return screenStateSchema.parse(JSON.parse(raw)); } catch { return undefined; }
}
