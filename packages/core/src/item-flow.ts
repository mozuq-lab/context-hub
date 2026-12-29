import { z } from 'zod';
import { listText } from './markdown-text.js';
import { Vault } from './storage.js';
import { UNASSIGNED_SCOPE, activeResolutions, itemKey, readItemResolutions, readNowItems, type NowItem } from './item-resolutions.js';
import { noDeclines, readDeclineIndex } from './candidate-declines.js';
import { addDays, readItemOccurrences, takenOverRecordIds, todayIn, weekdayOf } from './item-schedules.js';
import { readItemSomedays, somedayCleared } from './item-somedays.js';
import { lifecycleOf } from './project-status.js';
import { mergeTargets, readProjects } from './projects.js';
import { UNASSIGNED_TITLE } from './unassigned-actions.js';
import type { HubConfig, Project } from './types.js';

/**
 * 増えた項目と片付けた項目の週ごとの推移（たまり具合）。モデルを使わず、本人の記録と項目一覧から数えるだけで、良い・悪いの判定はしない。
 * - 片付けた数は記録から日付で数える（完了・解決、誤りとして外した、定例の回の完了、「いつかやる」へ移した）。過去の週もさかのぼって出せる。
 * - 残りの数は過去の時点を復元できない（AIの次の一手は作業要約の到着で置き換わる）ため、HOMEを作るたびにその週の残りを
 *   90_system/item-flow.json の snapshots に週ごと1件で上書きして積む。積む前の週は「記録なし」（null）とし、推定で埋めない。
 * - 増えた数は、前の週からの残りの差に、その週に片付けて残りを減らした数を足したもの。定例の回の完了は残りを減らさないので足さない（定例は
 *   次の回を待っている間も残りに数える）。「いつかやる」にある間に片付けた項目も、残りに数えていなかったので足さない。
 *   両方の週の残りがある置き場だけで数える。作業要約で置き換わって消えた項目の分は差し引かれるため、0を下回るときは0とする。
 *   全体は、置き場をまとめた残りの差から同じように数える（置き場ごとの数の合計ではない）。行動を別の置き場へ移しても全体では増えていないので、
 *   全体の増えた数には入れない。そのため、ある置き場で項目が消えた・移った週は、全体が置き場ごとの数より小さくなることがある。
 * - 週の残りは、その週に最後にHOMEを作ったときの数。項目一覧を読めなかった置き場は、その週の前の値を残す。
 * 週は月曜始まりで、日付は設定のタイムゾーンの暦日で区切る。
 */
export const itemFlowPath = '90_system/item-flow.json';
/** 並べる週の数（今週を含む）。 */
export const FLOW_WEEKS = 8;
/** 積んでおく残りの記録の週の数。 */
export const FLOW_KEEP_WEEKS = 26;
/** この週の数だけ続けて残りが増えているプロジェクトを、週次レビューで示す。 */
export const FLOW_GROWING_WEEKS = 4;

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const count = z.number().int().nonnegative();
/** 週に片付けた数。resolvedは完了・解決、excludedは誤りとして外した（プロジェクト未定は却下）・「やらない」と断った、roundsは定例の回の完了、somedayは「いつかやる」へ移した。 */
const closedSchema = z.object({ resolved: count, excluded: count, rounds: count, someday: count }).strict();
/** 1週分。weekはその週の月曜日。openはその週に最後にHOMEを作ったとき（今週は今）の残り、addedは増えた数。残りの記録がない週はnull。 */
const weekSchema = z.object({ week: date, open: count.nullable(), added: count.nullable(), closed: closedSchema }).strict();
/** 置き場ごとの推移。scopeはプロジェクトID（プロジェクト未定は_unassigned）。growingは残りが{@link FLOW_GROWING_WEEKS}週続けて増えていること。 */
const scopeSchema = z.object({ scope: z.string(), title: z.string(), area: z.string().optional(), growing: z.boolean(), weeks: z.array(weekSchema) }).strict();
const snapshotSchema = z.object({ week: date, open: z.record(z.string(), count) }).strict();
export const itemFlowSchema = z.object({
  schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }),
  weeks_shown: z.number().int().min(1), growing_weeks: z.number().int().min(1),
  /** 全体（下のscopesの合計）。古い週から順に。 */
  weeks: z.array(weekSchema),
  /** 進行中のプロジェクトとプロジェクト未定（本人の行動があるときだけ）。 */
  scopes: z.array(scopeSchema),
  /** 週ごとの残りの記録（古い週から順に、最大{@link FLOW_KEEP_WEEKS}週）。推移を出すための元で、読む側は使わなくてよい。 */
  snapshots: z.array(snapshotSchema).max(FLOW_KEEP_WEEKS),
}).strict();
export type ItemFlow = z.infer<typeof itemFlowSchema>;
export type ItemFlowWeek = z.infer<typeof weekSchema>;
type Closed = z.infer<typeof closedSchema>;

/** 日付の週の月曜日。 */
export const weekOf = (day: string): string => addDays(day, 1 - weekdayOf(day));
const emptyClosed = (): Closed => ({ resolved: 0, excluded: 0, rounds: 0, someday: 0 });
export const closedTotal = (c: Closed): number => c.resolved + c.excluded + c.rounds + c.someday;

/**
 * 残りに数える項目。片付いた項目と「いつかやる」は数えない（連絡待ちは数える）。
 * 定例は、次の回を待っている間も1件として数える。回を済ませるたびに残りから外すと、回の完了（残りを減らす片付けに入れない）と
 * 次の回が来たことで、増えた数が上下するため。
 */
function counted(item: NowItem): boolean {
  return item.resolution === null && !item.someday;
}

/**
 * 推移を組み立てる（書き込まない）。積んである残りの記録を読み、今週の分を今の項目一覧で置き換える。
 * 読めない記録・項目一覧は数えない（HOMEとdoctorで示す）。
 */
export async function buildItemFlow(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[] } = {}): Promise<ItemFlow> {
  const today = todayIn(config.timezone, now), thisWeek = weekOf(today), projects = inputs.projects ?? await readProjects(config), merged = mergeTargets(projects);
  const active = projects.filter(p => !merged.has(p.id) && lifecycleOf(p) === 'active');
  const safe = async <T>(read: () => Promise<T>, fallback: T): Promise<T> => { try { return await read(); } catch { return fallback; } };

  // 今の残り（置き場ごと）。項目一覧のない・読めないプロジェクトは0とせず載せない（今週の記録がないものとして扱う）。
  const open: Record<string, number> = {}, lists = new Map<string, NowItem[]>();
  let ownActions = false;
  for (const project of active) {
    const list = await safe(async () => (await readNowItems(vault, project.id))?.items, undefined);
    if (list) { open[project.id] = list.filter(counted).length; lists.set(project.id, list); }
  }
  // プロジェクト未定は本人が追加した行動だけを数える（片付けた行動も一覧に残るので、片付けた数もその行動に限る）。
  const unassigned = await safe(async () => (await readNowItems(vault, UNASSIGNED_SCOPE))?.items, undefined);
  const ownKeys = new Set<string>();
  if (unassigned) {
    const actions = unassigned.filter(i => i.action !== undefined);
    for (const i of actions) ownKeys.add(i.key);
    ownActions = actions.length > 0;
    if (ownActions) open[UNASSIGNED_SCOPE] = actions.filter(counted).length;
    lists.set(UNASSIGNED_SCOPE, unassigned);
  }

  // 積んである記録に、今週の分を重ねる（同じ週は上書き）。
  let stored: ItemFlow | undefined;
  const raw = await vault.read(itemFlowPath);
  if (raw !== undefined) try { stored = itemFlowSchema.parse(JSON.parse(raw)); } catch { /* 壊れた記録は今週から積み直す。 */ }
  // 今週の分は置き場ごとに重ねる。項目一覧を読めなかった置き場は、今週の前の値を残す（進行中でなくなった置き場は落とす）。
  const live = new Set([...active.map(p => p.id), UNASSIGNED_SCOPE]), before = stored?.snapshots.find(s => s.week === thisWeek)?.open ?? {};
  // 本人の行動がなくなったプロジェクト未定は、前の週に値があれば0として残す（ほかの置き場へ移した分を、全体の増えた数で差し引くため）。
  if (unassigned !== undefined && !ownActions && stored?.snapshots.find(s => s.week === addDays(thisWeek, -7))?.open[UNASSIGNED_SCOPE] !== undefined) open[UNASSIGNED_SCOPE] = 0;
  // プロジェクト未定の値は、本人の行動がなくなったときだけ落とす（一覧を読めなかった回は、前の値を残す）。
  const thisOpen = { ...Object.fromEntries(Object.entries(before).filter(([scope]) => live.has(scope) && (scope !== UNASSIGNED_SCOPE || ownActions || unassigned === undefined))), ...open };
  const snapshots = [...(stored?.snapshots ?? []).filter(s => s.week < thisWeek), { week: thisWeek, open: thisOpen }].slice(-FLOW_KEEP_WEEKS);
  const openAt = new Map(snapshots.map(s => [s.week, s.open]));

  // 片付けた数（週・置き場ごと）。統合元の記録は統合先のものとして読む。
  const weeks = Array.from({ length: FLOW_WEEKS }, (_, i) => addDays(thisWeek, -7 * (FLOW_WEEKS - 1 - i))), first = weeks[0]!;
  const closed = new Map<string, Closed>(), slot = (scope: string, at: string) => {
    const week = weekOf(todayIn(config.timezone, new Date(at)));
    if (week < first || week > thisWeek) return undefined;
    const k = `${scope}\n${week}`;
    if (!closed.has(k)) closed.set(k, emptyClosed());
    return closed.get(k)!;
  };
  // 「いつかやる」にある間に片付けた項目は、残りに数えていなかったので、片付けても残りは減らない（増えた数に足し戻さない）。
  // 片付けた時点で「いつかやる」にあったかは、記録だけから決める（今の項目一覧でたどると、作業要約で一覧が入れ替わったときに、
  // 同じ週の増えた数が後から変わる）。項目のキーの記録があれば、その最後の記録（外した記録を含む）で決める。なければ、同じ置き場・
  // 同じ欄・同じ本文の記録（作業要約でキーが変わる前に付けた印）のうち最後のものをたどる。先に片付いた別の項目の印は引き継がない
  // （同じ本文の行が出直しても「いつかやる」には入らず、残りに数えているため）。本人が追加した行動は、文面を直しても同じ行動
  // （同じ入力）なので、直す前の文面に付けた印もたどる。
  const somedays = (await safe(() => readItemSomedays(vault), { records: [], problems: [] })).records;
  const resolutions = activeResolutions(await safe(() => readItemResolutions(vault), []), undefined);
  const actionInputs = new Set([...lists.values()].flatMap(list => list.filter(i => i.action !== undefined).map(i => i.input_id)));
  // 同じ本文の記録をたどるときは、いま一覧にある別の行の印と、行動へ写された元の印は使わない（その行・その行動の印のため）。
  const listedKeys = new Set([...lists.values()].flatMap(list => list.map(i => i.key))), takenSomedays = takenOverRecordIds(somedays);
  const wasSetAside = (r: { project_id: string; item_key: string; section: string; text: string; input_id: string; created_at: string }) => {
    const at = Date.parse(r.created_at), before = somedays.filter(s => s.project_id === r.project_id && Date.parse(s.created_at) <= at);
    const own = before.filter(s => s.item_key === r.item_key).at(-1);
    if (own) return !somedayCleared(own);
    const closedEarlier = (key: string) => { const x = resolutions.get(key); return !!x && x.project_id === r.project_id && Date.parse(x.created_at) < at; };
    // 本人が追加した行動は同じ入力の記録だけを、AIの行は同じ本文のAIの行の記録だけをたどる。
    const action = actionInputs.has(r.input_id);
    const same = (s: typeof before[number]) => s.section === r.section && !listedKeys.has(s.item_key) && !takenSomedays.has(s.id) && (action ? s.input_id === r.input_id : s.text === r.text && !actionInputs.has(s.input_id));
    const carried = before.filter(s => same(s) && !closedEarlier(s.item_key)).at(-1);
    return !!carried && !somedayCleared(carried);
  };
  // 片付けたが残りを減らさなかった数（週・置き場ごと）。
  const idle = new Map<string, number>();
  for (const r of resolutions.values()) {
    if (r.project_id === UNASSIGNED_SCOPE && !ownKeys.has(r.item_key)) continue;
    const c = slot(r.project_id, r.created_at);
    if (!c || (r.action !== 'resolve' && r.action !== 'exclude')) continue;
    if (r.action === 'resolve') c.resolved++; else c.excluded++;
    if (wasSetAside(r)) { const k = `${r.project_id}\n${weekOf(todayIn(config.timezone, new Date(r.created_at)))}`; idle.set(k, (idle.get(k) ?? 0) + 1); }
  }
  // 「やらない」と断った未解決の行も、残りから外れるので、外した数に入れる（提案の行は残りに数えていないので入れない）。
  for (const d of (await safe(() => readDeclineIndex(vault), noDeclines)).active) { const c = d.section === 'open' && d.with === undefined ? slot(d.scope, d.at) : undefined; if (!c) continue; c.excluded++; if (wasSetAside({ project_id: d.scope, item_key: itemKey(d.scope, 'open', d.input_id, d.text), section: 'open', text: d.text, input_id: d.input_id, created_at: d.at })) { const k = `${d.scope}\n${weekOf(todayIn(config.timezone, new Date(d.at)))}`; idle.set(k, (idle.get(k) ?? 0) + 1); } }
  for (const o of (await safe(() => readItemOccurrences(vault), { records: [], problems: [] })).records) if (o.action === 'done') { const c = slot(o.project_id, o.created_at); if (c) c.rounds++; }
  // 「いつかやる」へ移した記録（見直した日のない記録）。見直し（そのまま）の記録と、行動にしたとき・移したときの写しは数えない。
  for (const r of somedays) {
    if (r.someday === null || r.someday.reviewed !== undefined || r.source_event_id?.startsWith('take-over:')) continue;
    if (r.project_id === UNASSIGNED_SCOPE && !ownKeys.has(r.item_key)) continue;
    const c = slot(r.project_id, r.created_at);
    if (c) c.someday++;
  }

  const closedOf = (scope: string, week: string) => closed.get(`${scope}\n${week}`) ?? emptyClosed();
  /** 残りを減らした片付け（定例の回の完了と、「いつかやる」にある間の片付けを除く）。 */
  const leaving = (scope: string, week: string) => { const c = closedOf(scope, week); return Math.max(0, c.resolved + c.excluded + c.someday - (idle.get(`${scope}\n${week}`) ?? 0)); };
  const series = (scopes: string[]): ItemFlowWeek[] => weeks.map(week => {
    const c = emptyClosed();
    for (const scope of scopes) { const x = closedOf(scope, week); for (const k of Object.keys(c) as (keyof Closed)[]) c[k] += x[k]; }
    const now_ = openAt.get(week), prev = openAt.get(addDays(week, -7));
    const known = scopes.filter(x => now_?.[x] !== undefined);
    // 増えた数は、前の週と両方に残りの記録がある置き場だけで数える。
    const both = known.filter(x => prev?.[x] !== undefined);
    // 全体は置き場をまとめてから0で切る（置き場ごとに切って合計すると、行動を別の置き場へ移しただけで全体の増えた数が増える）。
    return {
      week, open: known.length ? known.reduce((n, x) => n + now_![x]!, 0) : null,
      added: both.length ? Math.max(0, both.reduce((n, x) => n + now_![x]! - prev![x]! + leaving(x, week), 0)) : null,
      closed: c,
    };
  });
  // 残りがFLOW_GROWING_WEEKS週続けて増えているか（今週を含む直近の週の残りが、どれも前の週より多い）。
  const growing = (scope: string) => {
    const values = Array.from({ length: FLOW_GROWING_WEEKS + 1 }, (_, i) => openAt.get(addDays(thisWeek, -7 * (FLOW_GROWING_WEEKS - i)))?.[scope]);
    return values.every(v => v !== undefined) && values.every((v, i) => i === 0 || v! > values[i - 1]!);
  };
  const scopes: ItemFlow['scopes'] = [
    ...active.map(p => ({ scope: p.id, title: p.title, ...(p.area ? { area: p.area } : {}), growing: growing(p.id), weeks: series([p.id]) })),
    ...(ownActions ? [{ scope: UNASSIGNED_SCOPE, title: UNASSIGNED_TITLE, growing: growing(UNASSIGNED_SCOPE), weeks: series([UNASSIGNED_SCOPE]) }] : []),
  ];
  return {
    schema_version: 1, generated_at: now.toISOString(), weeks_shown: FLOW_WEEKS, growing_weeks: FLOW_GROWING_WEEKS,
    // 全体には、本人の行動がなくなった後も、記録が残る週のプロジェクト未定を含める。
    weeks: series([...scopes.map(s => s.scope), ...(!ownActions && snapshots.some(s => s.open[UNASSIGNED_SCOPE] !== undefined) ? [UNASSIGNED_SCOPE] : [])]), scopes, snapshots,
  };
}

/** Writerロックを持つ呼び出し元から使う。推移をアプリが読む派生物として書く（内容が変わったときだけ）。 */
export async function rebuildItemFlowLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[] } = {}): Promise<ItemFlow> {
  const built = await buildItemFlow(config, vault, now, inputs), raw = await vault.read(itemFlowPath);
  let old: ItemFlow | undefined;
  if (raw !== undefined) try { old = itemFlowSchema.parse(JSON.parse(raw)); } catch { /* 壊れた記録は書き直す。 */ }
  if (old && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...built, generated_at: '' })) return old;
  await vault.write(itemFlowPath, JSON.stringify(built, null, 2) + '\n');
  return built;
}

const closedLabel = (c: Closed) => [`完了・解決 ${c.resolved}`, c.rounds ? `定例の回 ${c.rounds}` : '', c.excluded ? `外した ${c.excluded}` : '', c.someday ? `いつかやるへ ${c.someday}` : ''].filter(Boolean).join('・');
const value = (n: number | null) => n === null ? '—' : String(n);

/** ふりかえり（REVIEW.md）の「増えた・片付けた」の行。週の表と、残りが続けて増えているプロジェクト。 */
export function itemFlowDigestLines(flow: ItemFlow): string[] {
  const lines = ['## 増えた・片付けた（週ごと）',
    `直近${flow.weeks.length}週の、進行中のプロジェクトとプロジェクト未定の行動の数です（月曜始まり。「残り」はその週に最後にHOMEを作ったときの、片付いていない次の一手・未解決の数で、記録を積み始める前の週は「—」）。定例は次の回を待っている間も残りに数えます。「増えた」は残りの差と片付けた数（定例の回を除く）から求めるので、作業要約で置き換わって消えた項目の分は差し引かれます。`, '',
    '| 週 | 増えた | 片付けた | 残り |', '|---|---:|---:|---:|'];
  for (const w of flow.weeks) lines.push(`| ${w.week}〜 | ${value(w.added)} | ${closedTotal(w.closed)}${closedTotal(w.closed) ? `（${closedLabel(w.closed)}）` : ''} | ${value(w.open)} |`);
  const growing = flow.scopes.filter(s => s.growing);
  if (growing.length) lines.push('', `残りが${flow.growing_weeks}週続けて増えているもの: ${growing.map(s => `${listText(s.title)}（残り${s.weeks.at(-1)?.open ?? '—'}件）`).join('、')}。足すより減らす（「いつかやる」へ移す・やめる）判断が要るかを、週次レビューで確かめてください。`);
  lines.push('');
  return lines;
}
