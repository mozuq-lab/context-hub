import { FIRM_CROWDED, addDays, nextOccurrenceDue, advanceDue, weekdayOf, type ScheduleRepeat } from './item-schedules.js';
import { itemEffortLabels, type ItemEffort } from './item-efforts.js';
import type { HubConfig } from './types.js';

/**
 * 期日が重なる日: 今日から先の日ごとに、その日が期日の項目の件数と、本人が付けた手間の目安の合計を数える（モデルは使わない）。
 * 期日を付けるときに、その日がもう詰まっているかを前もって分かるようにする。アプリ（lib/core/due_load.dart）も同じ規則で数える。
 */

/** 手間の目安を時間に直した値（日ごとの合計に使う）。15分ほど=0.25時間・1時間ほど=1時間・半日以上=4時間。 */
export const EFFORT_HOURS: Record<ItemEffort, number> = { quick: 0.25, hour: 1, 'half-day': 4 };
/** 数える日数・1日の件数の目安・1日の手間の合計の目安（時間）。どちらかを超えた日を「期日が重なる日」とする。 */
export interface DueLoadSettings { days: number; maxItems: number; maxHours: number }
export const DEFAULT_DUE_LOAD: DueLoadSettings = { days: 14, maxItems: 5, maxHours: 4 };
export const DUE_LOAD_DAYS_MAX = 60;
/** 設定の値（省いたものは既定値）。 */
export const dueLoadSettings = (config: Pick<HubConfig, 'dueLoad'>): DueLoadSettings => ({ ...DEFAULT_DUE_LOAD, ...config.dueLoad });

/** 数える項目。dueは本人が付けた期日、repeatは定例の繰り返し（なければnull）、firmは期日が「必ず」か。 */
export interface DueLoadEntry { scope: string; key: string; section: 'next' | 'open'; text: string; due: string; repeat: ScheduleRepeat | null; effort?: ItemEffort | undefined; firm?: boolean }
/** 1日に数えた項目。roundは、定例の今の回より後の回（完了すると来る回の推定）。firmは期日が「必ず」の項目だけにある。 */
export interface DueLoadItem { scope: string; key: string; section: 'next' | 'open'; text: string; effort?: ItemEffort; round: boolean; firm?: true }
/** firmはその日の「必ず」の件数。{@link FIRM_CROWDED}件以上なら、件数・手間の目安を問わず重なる日とする。 */
export interface DueLoadDay { date: string; items: DueLoadItem[]; count: number; hours: number; unestimated: number; firm: number; crowded: boolean }
export interface DueLoad { today: string; settings: DueLoadSettings; days: DueLoadDay[]; everyDay: DueLoadItem[] }

/**
 * 毎日・平日のように毎日（ほぼ毎日）来る定例。どの日にも同じだけ来るので、日ごとの重なりの判定からは外し、件数だけを別に示す。
 * 毎日（day・1）と、5つ以上の曜日を指定した毎週（平日・月〜土など）。
 */
export function everyDayRepeat(repeat: Pick<ScheduleRepeat, 'unit' | 'every' | 'weekdays'> | null | undefined): boolean {
  return !!repeat && ((repeat.unit === 'day' && repeat.every === 1) || (repeat.weekdays?.length ?? 0) >= 5);
}

/**
 * [today, end]に来る期日。繰り返しのない項目は期日だけ（期限切れは数えない。HOMEの「期限切れ」で示す）。
 * 定例は今の回と、その後の回を推定する。今の回が期限切れなら、今日完了したときの次の回（{@link nextOccurrenceDue}）から数える。
 */
export function dueRounds(due: string, repeat: ScheduleRepeat | null, today: string, end: string): { date: string; round: boolean }[] {
  if (!repeat) return due >= today && due <= end ? [{ date: due, round: false }] : [];
  const out: { date: string; round: boolean }[] = [];
  let next = due < today ? nextOccurrenceDue(due, repeat, today) : due, round = due < today;
  for (let guard = 0; next <= end && guard < 400; guard++) {
    out.push({ date: next, round });
    next = advanceDue(next, repeat); round = true;
  }
  return out;
}

/** 日ごとの件数と手間の合計。期日の古い順・同じ日は置き場とキーの順に並べる。 */
export function dueLoad(entries: DueLoadEntry[], today: string, settings: DueLoadSettings = DEFAULT_DUE_LOAD): DueLoad {
  const end = addDays(today, settings.days - 1), byDate = new Map<string, DueLoadItem[]>(), everyDay: DueLoadItem[] = [];
  // 文字コードの順で比べる（アプリのcompareToと同じ。localeCompareは数字で始まるIDと_unassignedの順が環境で変わる）。
  const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const order = (a: { scope: string; key: string }, b: { scope: string; key: string }) => cmp(a.scope, b.scope) || cmp(a.key, b.key);
  for (const e of [...entries].sort(order)) {
    const base = { scope: e.scope, key: e.key, section: e.section, text: e.text, ...(e.effort ? { effort: e.effort } : {}), ...(e.firm ? { firm: true as const } : {}) };
    if (everyDayRepeat(e.repeat)) { everyDay.push({ ...base, round: false }); continue; }
    for (const r of dueRounds(e.due, e.repeat, today, end)) {
      const list = byDate.get(r.date) ?? [];
      list.push({ ...base, round: r.round });
      byDate.set(r.date, list);
    }
  }
  const days: DueLoadDay[] = [];
  for (let i = 0; i < settings.days; i++) {
    const date = addDays(today, i), items = byDate.get(date) ?? [];
    const hours = items.reduce((n, x) => n + (x.effort ? EFFORT_HOURS[x.effort] : 0), 0), unestimated = items.filter(x => !x.effort).length, firm = items.filter(x => x.firm).length;
    days.push({ date, items, count: items.length, hours, unestimated, firm, crowded: items.length > settings.maxItems || hours > settings.maxHours || firm >= FIRM_CROWDED });
  }
  return { today, settings, days, everyDay };
}

const WEEKDAYS = ['月', '火', '水', '木', '金', '土', '日'];
/** 日付と曜日（2026-12-16（水））。 */
export const dateWithWeekday = (date: string) => `${date}（${WEEKDAYS[weekdayOf(date) - 1]}）`;
/** 時間の表示（0.25→15分、1.5→1.5時間）。 */
export function hoursLabel(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)}分`;
  return `${Math.round(hours * 10) / 10}時間`;
}
/** 1日の件数と手間の表示（6件・うち必ず2件・手間 約5時間（目安なし2件））。 */
export function dayLoadLabel(day: Pick<DueLoadDay, 'count' | 'hours' | 'unestimated'> & { firm?: number }): string {
  const firm = day.firm ? `・うち必ず${day.firm}件` : '';
  const hours = day.hours > 0 ? `・手間 約${hoursLabel(day.hours)}` : '';
  const unknown = day.unestimated > 0 && day.unestimated < day.count ? `（目安なし${day.unestimated}件）` : day.unestimated > 0 && day.hours === 0 ? '（手間の目安なし）' : '';
  return `${day.count}件${firm}${hours}${unknown}`;
}
/** 判定の目安の説明。 */
export const dueLoadRule = (s: DueLoadSettings) => `今後${s.days}日のうち、期日が1日${s.maxItems}件を超えるか、手間の目安の合計が${hoursLabel(s.maxHours)}を超えるか、「必ず」の期日が${FIRM_CROWDED}件以上ある日`;

/**
 * HOME・今日の見通しの「期日が重なる日」の欄。重なる日がなければ空文字。
 * scopeを指定すると（今日の見通しを1つのプロジェクトに絞ったとき）、その置き場の項目がある重なる日だけを示す。
 * 重なるかどうかは本人の1日の量なので、件数と手間はほかのプロジェクトとプロジェクト未定を合わせて数え、その置き場の件数を添える。
 */
export function crowdedSection(load: DueLoad, { scope }: { scope?: string } = {}): string {
  const crowded = load.days.filter(d => d.crowded && (scope === undefined || d.items.some(x => x.scope === scope)));
  if (!crowded.length) return '';
  const own = (d: DueLoadDay) => scope === undefined ? '' : `（うちこのプロジェクト${d.items.filter(x => x.scope === scope).length}件）`;
  return `\n### 期日が重なる日（${crowded.length}日）\n${dueLoadRule(load.settings)}です（手間は${(Object.keys(EFFORT_HOURS) as ItemEffort[]).map(k => `${itemEffortLabels[k]}=${hoursLabel(EFFORT_HOURS[k])}`).join('・')}として足し、毎日・平日の定例は数えません${scope === undefined ? '' : '。件数と手間は、ほかのプロジェクトとプロジェクト未定の項目も合わせた1日の量です'}）。ずらせる項目は、アプリか\`ctx item schedule\`で期日を付け直してください。日ごとの項目は\`ctx item load\`で確かめられます。\n${crowded.map(d => `- ${dateWithWeekday(d.date)}: ${dayLoadLabel(d)}${own(d)}`).join('\n')}\n`;
}

/** `ctx item load`の表。 */
export function dueLoadText(load: DueLoad, placeTitle: (scope: string) => string): string {
  const lines = [`# 期日が重なる日（${load.today}から${load.settings.days}日）`, '', `${dueLoadRule(load.settings)}に「重なる」と付けます。手間は${(Object.keys(EFFORT_HOURS) as ItemEffort[]).map(k => `${itemEffortLabels[k]}=${hoursLabel(EFFORT_HOURS[k])}`).join('・')}として足します。定例は今の回の後の回も推定して数えます（「次の回」）。連絡待ち・いつかやるの項目は数えません。`, ''];
  for (const d of load.days) {
    if (!d.count) continue;
    lines.push(`## ${dateWithWeekday(d.date)} ${dayLoadLabel(d)}${d.crowded ? ' — 重なる' : ''}`);
    for (const x of d.items) lines.push(`- ${placeTitle(x.scope)} ${x.section === 'next' ? '次の一手' : '未解決'}: ${x.text}${x.effort ? `（手間 ${itemEffortLabels[x.effort]}）` : ''}${x.round ? '（定例の次の回）' : ''}${x.firm ? '（必ず）' : ''} / ${x.scope} ${x.key}`);
  }
  if (!load.days.some(d => d.count)) lines.push('この期間に期日の来る項目はありません。');
  if (load.everyDay.length) lines.push('', `毎日・平日の定例（日ごとの判定に数えていません）: ${load.everyDay.length}件`);
  return lines.join('\n') + '\n';
}
