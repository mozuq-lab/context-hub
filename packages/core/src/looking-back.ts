import { dayInputs, type DayViewInput } from './day-view.js';
import { effectiveFromChains, readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { readCorrectionChains } from './corrections.js';
import { calendarDateSchema } from './happened.js';
import { todayIn } from './item-schedules.js';
import { readProjects } from './projects.js';
import { redactText, secretSettings } from './secrets.js';
import type { HubConfig, Project } from './types.js';

/**
 * 前の今ごろ。今日からちょうど1か月前・3か月前・半年前・1年前の日に書いたメモ・作業要約を、各日{@link LOOKING_BACK_PER_DAY}件まで出す。
 * 本人が思い出さなくても、書いたこと自体を忘れていた記録に再会できるようにする。モデルを使わず、記録は書かない（読んだ印も付けない）。
 * - 日の数え方は「日付から振り返る」（day-view.ts）と同じ。出来事の日付で記録したメモはその日に数え、訂正したメモは元のメモの日に置いて最新の訂正を示す。
 * - その月にない日にち（3月31日の1か月前など）の日は出さず、月の最終日に、前の月の残りの日（1月29〜31日など）をまとめて出す（{@link lookingBackDates}）。
 * - 各日は書いた時刻の順に先頭から選ぶ（乱択しないので、同じ日には同じ記録が出る）。行動（本人が足した次の一手）は出さない。
 * - 本文は伏せ字を通してから切る。MCPと別AI向けのcontextには載せない。
 * アプリのホームの「前の今ごろ」も同じ規則で集める（lib/core/looking_back.dart）。
 */
export const LOOKING_BACK_OFFSETS = [
  { months: 1, label: '1か月前' },
  { months: 3, label: '3か月前' },
  { months: 6, label: '半年前' },
  { months: 12, label: '1年前' },
] as const;
export const LOOKING_BACK_PER_DAY = 2;
/** 出す記録の種類。 */
const KINDS = new Set(['memo', 'work-summary']);

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const lastDay = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
/**
 * todayのmonthsか月前に当たる日（YYYY-MM-DD、古い順）。ふだんは同じ日にちの1日だけ。
 * その月にない日にち（3月29〜31日の1か月前など）は出さず、代わりにtodayが月の最終日なら、その月の残りの日をまとめて出す
 * （2月28日に1月28〜31日を出す）。どの日も1回ずつ、ちょうどその日の前後に出る。
 */
export function lookingBackDates(today: string, months: number): string[] {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) - months, year = Math.floor(index / 12), month = index - year * 12 + 1, last = lastDay(year, month);
  if (d > last) return [];
  const until = d === lastDay(y, m) ? last : d;
  return Array.from({ length: until - d + 1 }, (_, n) => `${pad(year, 4)}-${pad(month)}-${pad(d + n)}`);
}

export interface LookingBackDay {
  /** 何か月前か（1・3・6・12）と、その言い方。 */ months: number; label: string;
  /** その日（YYYY-MM-DD）。 */ date: string;
  /** 先頭から{@link LOOKING_BACK_PER_DAY}件の記録。 */ inputs: DayViewInput[];
  /** その日に書いたメモ・作業要約の数（出していない分を含む）。 */ total: number;
}
export interface LookingBack {
  today: string; timezone: string; days: LookingBackDay[];
  /** 記録に出てくるプロジェクトのIDと名前。 */ projects: Record<string, string>;
}

/** 日ごとの記録（dayInputsの結果）から、前の今ごろを選ぶ。記録のない日は出さない（どの日にもなければ空）。 */
export function lookingBackFrom(days: ReadonlyMap<string, readonly DayViewInput[]>, today: string): LookingBackDay[] {
  calendarDateSchema.parse(today);
  return LOOKING_BACK_OFFSETS.flatMap(({ months, label }) => lookingBackDates(today, months).flatMap(date => {
    const all = (days.get(date) ?? []).filter(i => KINDS.has(i.kind));
    return all.length ? [{ months, label, date, inputs: all.slice(0, LOOKING_BACK_PER_DAY), total: all.length }] : [];
  }));
}

/** HOMEと`ctx day looking-back`の前の今ごろ。todayを渡すとその日から数える。effective・projectsを渡すと読み直さない。本文は設定の伏せ字の規則で伏せる。 */
export async function lookingBack(config: HubConfig, options: { now?: Date; today?: string; effective?: readonly EffectiveInput[]; projects?: Project[] } = {}): Promise<LookingBack> {
  const today = options.today ?? todayIn(config.timezone, options.now), projects = options.projects ?? await readProjects(config);
  const settings = secretSettings(config), hide = (text: string) => redactText(text, settings).text;
  // 関連付けは処理記録の照合が要るので、読めないときは本人の指定だけで示す（日付から振り返ると同じ）。
  const effective = options.effective ?? await readEffectiveInputs(config).catch(async () => effectiveFromChains(await readCorrectionChains(config), []));
  const days = lookingBackFrom(dayInputs(config, effective, projects, hide), today);
  const used = new Set(days.flatMap(d => d.inputs.flatMap(i => i.projects))), names: Record<string, string> = {};
  for (const p of projects) if (used.has(p.id)) names[p.id] = p.title;
  return { today, timezone: config.timezone, days, projects: names };
}
