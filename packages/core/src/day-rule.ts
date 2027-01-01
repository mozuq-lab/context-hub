/**
 * 1日の区切り。「今日」と、日時がどの日のことかを決める規則。
 * - 日付は、設定のタイムゾーンの{@link DayRule.dayStartHour}時に変わる（既定は午前4時。0〜6時から選べる）。夜更かしして0時をすぎても、区切りの時刻までは前の日の続きとして扱う。
 * - 期日・今日やること・定例の次の回・締め・日付からの振り返りなど、「どの日か」を決めるところは、すべてここを通す。
 * - 日時の表示（YYYY-MM-DD HH:MM）と、原文・ログのファイル名は、区切りに関係なく暦の日付（{@link calendarDate}）のまま。
 * - 端末（アプリ）も同じ規則で数える（rule-cases.jsonのday-of）。
 */
export const DAY_START_DEFAULT = 4;
export const DAY_START_MAX = 6;
/** 区切りを決める値。HubConfigをそのまま渡せる。 */
export interface DayRule { timezone: string; dayStartHour: number }

const HOUR = 3_600_000;
const dates = new Map<string, Intl.DateTimeFormat>();
/** 設定のタイムゾーンでの、暦の日付（YYYY-MM-DD。0時に変わる）。ファイル名など、区切りに左右されてはいけないところで使う。 */
export function calendarDate(at: string | Date, timezone: string): string {
  let format = dates.get(timezone);
  if (!format) dates.set(timezone, format = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }));
  return format.format(typeof at === 'string' ? new Date(at) : at);
}
/** その日時がどの日のことか（YYYY-MM-DD）。区切りの時刻より前は、前の日に数える。 */
export function localDate(at: string | Date, rule: DayRule): string {
  // 区切りの時間だけ戻した時刻の、暦の日付。タイムゾーンは夏時間のないAsia/Tokyoに固定しているため、時間の引き算で決まる。
  return calendarDate(new Date((typeof at === 'string' ? Date.parse(at) : at.getTime()) - rule.dayStartHour * HOUR), rule.timezone);
}
/** 今日（YYYY-MM-DD）。 */
export function todayIn(rule: DayRule, now: Date = new Date()): string { return localDate(now, rule); }
