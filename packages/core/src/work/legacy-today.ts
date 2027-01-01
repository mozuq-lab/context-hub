import { readClientPreferences } from '../client-preferences.js';
import { readDayCloses } from '../day-closes.js';
import { calendarDate, localDate, todayIn } from '../day-rule.js';
import { readNowItems, type NowItems } from '../item-resolutions.js';
import { addDays } from '../item-schedules.js';
import type { Vault } from '../storage.js';
import type { WorkItem, WorkPick } from './model.js';

interface SelectionContext {
  aliases: Map<string, WorkItem>; merged: Map<string, string>; reopened: Map<string, number>; lastRound: Map<string, string>;
  handled: Set<string>; problems: string[];
  target(r: { project_id: string; input_id: string; item_key: string }): { marks: string[] };
}

/** 共有した選択だけを使う。控えの短文から項目を推測したり、端末の選択を補ったりしない。 */
export async function legacyToday(vault: Vault, now: Date, context: SelectionContext): Promise<WorkPick[]> {
  const { aliases, merged, reopened, lastRound, handled, problems, target } = context;
  const groups = (await readClientPreferences(vault))?.groups, shared = groups?.today_all ?? groups?.today;
  if (!shared) return [];
  const today = todayIn(vault.config, now), { date, picks, carry } = shared.value, yesterday = date === addDays(today, -1);
  const closed = yesterday && !groups?.today_all && (await readDayCloses(vault)).records.some(r => r.action === 'close' && r.on === date);
  const selected: WorkPick[] = [], pending: WorkPick[] = [], seen = new Set<string>();
  const lists = new Map<string, NowItems | undefined>();
  for (const [index, pick] of [...picks, ...(carry ?? [])].entries()) {
    handled.add(pick.item_key);
    const keep = 'keep' in pick && pick.keep === true;
    const confirmed = index < picks.length && (date === today || (yesterday && (closed || keep)));
    let item = aliases.get(pick.item_key);
    if (!item) {
      // 自動でまとめた行のキーは今日の選択にだけ使い、別の入力や判断の統合には使わない。
      const scope = merged.get(pick.project_id) ?? pick.project_id;
      if (!lists.has(scope)) lists.set(scope, await readNowItems(vault, scope).catch(() => undefined));
      const list = lists.get(scope), key = list?.folds?.find(f => f.key === pick.item_key)?.into.key ?? pick.item_key;
      item = aliases.get(key);
      if (!item) {
        const row = list?.items.find(i => i.key === key);
        if (row && !row.action) {
          if (!row.resolution && !row.someday) target({ project_id: scope, input_id: row.input_id, item_key: key }).marks.push(confirmed ? 'today' : 'carry');
        } else problems.push('今日の選択に対応する本人の項目を確認できません。' + pick.item_key);
        continue;
      }
    }
    if (seen.has(item.item_id) || item.state !== 'open' || item.marks.includes('someday')) continue;
    // 完了する前の選択は、再開しただけでは戻さない。
    if ((reopened.get(item.item_id) ?? -Infinity) >= Date.parse(shared.updated_at)) continue;
    // 選択後に片付けた定例の回は外す。その日のうちに別の回を選び直したときは残す。
    const since = !pick.carried && calendarDate(shared.updated_at, vault.config.timezone) === date ? localDate(shared.updated_at, vault.config) : date;
    if ((!pick.due || pick.due !== item.due) && (lastRound.get(item.item_id) ?? '') >= since) continue;
    seen.add(item.item_id);
    // 旧版では期日を送らない場合もある。片付けていない回は、本人が変更した期日で照合できるようにする。
    const due = item.repeat ? item.due : pick.due;
    const row = { item_id: item.item_id, day: today, ...(due ? { due } : {}) };
    if (confirmed) selected.push({ ...row, ...(keep && date === today ? { keep: true } : {}) });
    else pending.push({ ...row, carry: true });
  }
  return [...selected, ...pending];
}
