import { z } from 'zod';
import { readCorrectionChains } from './corrections.js';
import { dayClosesByDate, readDayCloses } from './day-closes.js';
import { effectiveFromChains, readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { calendarDateSchema, localDate } from './happened.js';
import { activeResolutions, readItemResolutions, UNASSIGNED_SCOPE, type ItemSection } from './item-resolutions.js';
import { readItemOccurrences, type OccurrenceAction } from './item-schedules.js';
import { mergeTargets, readProjects } from './projects.js';
import { Vault } from './storage.js';
import { UNASSIGNED_TITLE } from './unassigned-actions.js';
import { associatedProjects } from './views.js';
import { readWeeklyReviews } from './weekly-review.js';
import type { HubConfig, Input, Project } from './types.js';

/**
 * 日付から振り返る。1日（設定のタイムゾーンでの暦日）に書いたメモ・作業要約・行動、完了・解決と報告した項目、
 * 片付けた定例の回、1日の締めと週次レビューを、記録からモデルを使わずに集める。読むだけで、記録は書かない。
 * アプリの「日付から振り返る」も同じ規則で集める（lib/core/repository/day_view.dart）。
 *
 * - メモ・作業要約・行動は発生日時の日に数える。出来事の日付があればその日（発生日時がその日の正午になる）で、実際に書いた日を recorded_on に添える。
 *   訂正したメモは元のメモの日に置き、本文は最新の訂正を示す。
 * - 完了・解決は、今も有効な報告（後で未解決へ戻していない）を報告した日に数える。誤りとして外した報告は数えない。
 * - 定例の回は、完了・見送りを報告した日に数える（回の期日ではない）。
 * - 1日の締めはその日を締めた記録（締め直したときは最後の記録）。週次レビューは見直した日。
 */
export const DAY_VIEW_TEXT_CHARS = 200;

export interface DayViewInput {
  id: string; kind: Input['kind']; path: string; occurred_at: string;
  /** 出来事の日付で記録したメモの、実際に書いた日。出来事の日付がなければnull。 */
  recorded_on: string | null;
  /** 本文の最初の部分（最新の訂正。改行は空白にして、{@link DAY_VIEW_TEXT_CHARS}文字まで）。 */
  text: string; corrected: boolean;
  /** 帰属するプロジェクト（本人の指定と、整理で関連付けたもの。統合したものは統合先）。 */
  projects: string[];
}
export interface DayViewResolution { id: string; project_id: string; section: ItemSection; text: string; at: string }
export interface DayViewOccurrence { id: string; project_id: string; action: OccurrenceAction; text: string; due: string; next_due: string; at: string }
export interface DayView {
  date: string; timezone: string;
  inputs: DayViewInput[]; resolved: DayViewResolution[]; occurrences: DayViewOccurrence[];
  day_close: { id: string; note: string | null } | null;
  weekly_review: { id: string } | null;
  /** 記録のある前の日・次の日（なければnull）。 */
  previous: string | null; next: string | null;
  /** プロジェクトのIDと名前（プロジェクト未定は {@link UNASSIGNED_SCOPE}）。 */
  projects: Record<string, string>;
  /** 読めなかった記録（その記録だけを外して集めた）。 */
  problems: string[];
}
/** 日ごとの件数（ctx day month と、アプリのカレンダーの印）。 */
export interface DayCount { date: string; inputs: number; resolved: number; occurrences: number; day_close: boolean; weekly_review: boolean }

type DayRecords = Pick<DayView, 'inputs' | 'resolved' | 'occurrences' | 'day_close' | 'weekly_review'>;
const emptyDay = (): DayRecords => ({ inputs: [], resolved: [], occurrences: [], day_close: null, weekly_review: null });

/** プロジェクトのIDと名前（統合したものは除き、プロジェクト未定を含む）と、統合先への読み替え。 */
function projectNames(projects: Project[]): { names: Record<string, string>; target: (id: string) => string } {
  const merged = mergeTargets(projects), names: Record<string, string> = { [UNASSIGNED_SCOPE]: UNASSIGNED_TITLE };
  for (const p of projects) if (!merged.has(p.id)) names[p.id] = p.title;
  return { names, target: id => merged.get(id) ?? id };
}

/**
 * メモ・作業要約・行動を、書いた日（出来事の日付があればその日）ごとに集める（日付→その日の記録。書いた時刻の順）。
 * 「日付から振り返る」と「前の今ごろ」（looking-back.ts）が同じ数え方を使う。hideは抜粋の前に本文へかける処理（秘密情報の伏せ字）。
 */
export function dayInputs(config: HubConfig, effective: readonly EffectiveInput[], projects: Project[], hide: (text: string) => string = t => t): Map<string, DayViewInput[]> {
  const tz = config.timezone, day = (iso: string) => localDate(iso, tz), { names, target } = projectNames(projects);
  const days = new Map<string, DayViewInput[]>();
  for (const unit of effective) {
    const root = unit.chain.root, latest = unit.chain.latest;
    const related = unit.receipt ? associatedProjects(root, unit.receipt, config) : root.project ? [root.project] : [];
    const text = hide(latest.text).replace(/\s+/g, ' ').trim();
    const date = day(root.occurred_at);
    let list = days.get(date);
    if (!list) days.set(date, list = []);
    list.push({
      id: root.id, kind: root.kind, path: root.path, occurred_at: root.occurred_at,
      recorded_on: root.happened_on !== undefined && root.recorded_at !== undefined ? day(root.recorded_at) : null,
      // 絵文字などのサロゲートペアを途中で切らないよう、文字（コードポイント）で数えて切る。
      text: Array.from(text).length > DAY_VIEW_TEXT_CHARS ? `${Array.from(text).slice(0, DAY_VIEW_TEXT_CHARS).join('')}…` : text,
      corrected: unit.chain.revisions.length > 0,
      // 定義にないプロジェクト（消したプロジェクトの関連など）は示さない（アプリと同じ）。
      projects: [...new Set(related.map(target))].filter(id => Object.hasOwn(names, id)),
    });
  }
  for (const list of days.values()) list.sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || a.id.localeCompare(b.id));
  return days;
}

/** すべての日の記録を集める（日付→その日の記録）。1回の読み込みで、前後の日と月の件数も求める。 */
/** hideは抜粋の前に本文へかける処理（秘密情報の伏せ字）。切ってから伏せると、途中で切れた値が検出されずに残る。 */
async function collect(config: HubConfig, hide: (text: string) => string = t => t): Promise<{ days: Map<string, DayRecords>; projects: Record<string, string>; problems: string[] }> {
  const vault = new Vault(config), tz = config.timezone, problems: string[] = [];
  const day = (iso: string) => localDate(iso, tz);
  const days = new Map<string, DayRecords>();
  const at = (date: string) => {
    let v = days.get(date);
    if (!v) days.set(date, v = emptyDay());
    return v;
  };
  const projects = await readProjects(config), { names, target } = projectNames(projects);

  // 原文。関連付けは処理記録の照合が要るので、読めないときは本人の指定だけで示す（一覧は出す）。
  let effective: EffectiveInput[];
  try { effective = await readEffectiveInputs(config); } catch (e) {
    problems.push(`関連付け: ${e instanceof Error ? e.message : String(e)}`);
    effective = effectiveFromChains(await readCorrectionChains(config), []);
  }
  for (const [date, inputs] of dayInputs(config, effective, projects, hide)) at(date).inputs.push(...inputs);

  // 完了・解決。最後の記録が完了・解決のままのもの（統合元の項目は統合先のものとして読む）。
  try {
    for (const r of activeResolutions(await readItemResolutions(vault)).values()) {
      if (r.action !== 'resolve') continue;
      // 統合の読み替えは読み込みで済んでいる。
      at(day(r.created_at)).resolved.push({ id: r.id, project_id: r.project_id, section: r.section, text: r.text, at: r.created_at });
    }
  } catch (e) { problems.push(`完了・解決: ${e instanceof Error ? e.message : String(e)}`); }

  const occurrences = await readItemOccurrences(vault).catch((e: unknown) => { problems.push(`定例: ${e instanceof Error ? e.message : String(e)}`); return { records: [], problems: [] }; });
  problems.push(...occurrences.problems);
  for (const o of occurrences.records) at(day(o.created_at)).occurrences.push({ id: o.id, project_id: target(o.project_id), action: o.action, text: o.text, due: o.due, next_due: o.next_due, at: o.created_at });

  const closes = await readDayCloses(vault);
  problems.push(...closes.problems);
  for (const c of dayClosesByDate(closes.records)) at(c.on).day_close = { id: c.id, note: c.note };
  const reviews = await readWeeklyReviews(vault);
  problems.push(...reviews.problems);
  // 同じ日に見直し直したときは、後の記録をその日の見直しとする。
  for (const r of reviews.records) at(r.on).weekly_review = { id: r.id };
  for (const v of days.values()) for (const list of [v.resolved, v.occurrences]) list.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  return { days, projects: names, problems };
}

/** 1日分の記録（dateはYYYY-MM-DD）。 */
export async function dayView(config: HubConfig, date: string, options: { hide?: (text: string) => string } = {}): Promise<DayView> {
  calendarDateSchema.parse(date);
  const { days, projects, problems } = await collect(config, options.hide);
  const dates = [...days.keys()].sort();
  const v = days.get(date) ?? emptyDay();
  const used = new Set([...v.inputs.flatMap(i => i.projects), ...v.resolved.map(r => r.project_id), ...v.occurrences.map(o => o.project_id)]);
  return {
    date, timezone: config.timezone, ...v,
    previous: dates.filter(d => d < date).at(-1) ?? null,
    next: dates.find(d => d > date) ?? null,
    projects: Object.fromEntries(Object.entries(projects).filter(([id]) => used.has(id))),
    problems,
  };
}

export const monthSchema = z.string().regex(/^(20\d\d)-(0[1-9]|1[0-2])$/, '月はYYYY-MM（2000〜2099年）で指定してください');
/** 月（YYYY-MM）の、記録のある日ごとの件数（日付の古い順）。 */
export async function dayCounts(config: HubConfig, month: string): Promise<{ month: string; timezone: string; days: DayCount[]; problems: string[] }> {
  monthSchema.parse(month);
  const { days, problems } = await collect(config);
  const counts = [...days.entries()].filter(([date]) => date.startsWith(`${month}-`)).sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, inputs: v.inputs.length, resolved: v.resolved.length, occurrences: v.occurrences.length, day_close: v.day_close !== null, weekly_review: v.weekly_review !== null }));
  return { month, timezone: config.timezone, days: counts, problems };
}
