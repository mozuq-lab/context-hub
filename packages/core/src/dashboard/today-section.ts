import { actionSources, learnActionSources } from '../action-inputs.js';
import { actionSection } from '../actions.js';
import { readDayCloses } from '../day-closes.js';
import { readClientPreferences } from '../client-preferences.js';
import { calendarDate, localDate } from '../day-rule.js';
import type { EffectiveInput } from '../effective-inputs.js';
import { itemKey, readNowItems, UNASSIGNED_SCOPE, type NowItem } from '../item-resolutions.js';
import { addDays, readItemOccurrences } from '../item-schedules.js';
import { mergeTargets } from '../projects.js';
import { hash, type Vault } from '../storage.js';
import type { Project } from '../types.js';
import { plain } from './shared.js';

/** 選択をいまの項目に結び直す。控えの短文は、同じ書き出しの別の項目を指すおそれがあるので使わない。 */
async function selectedItems(vault: Vault, projects: Project[], effective: EffectiveInput[]) {
  const targets = mergeTargets(projects), items = new Map<string, NowItem>();
  const actions = new Map<string, NowItem>(), folded = new Map<string, string>();
  for (const scope of [UNASSIGNED_SCOPE, ...projects.map(p => p.id)]) {
    if (targets.has(scope)) continue;
    const list = await readNowItems(vault, scope).catch(() => undefined);
    if (!list) continue;
    for (const item of list.items) {
      items.set(item.key, item);
      if (item.action) actions.set(item.input_id, item);
    }
    for (const row of list.folds ?? []) folded.set(row.key, row.into.key);
  }
  // 移動・引き取り前のキーや、「今日」で追加した直後の仮のキーもたどる。
  await learnActionSources(vault, [...actions.values()].flatMap(i => i.action?.from ?? []));
  for (const action of [...actions.values()]) {
    for (const from of actionSources(action.action?.from)) {
      if (from.key) items.set(from.key, action);
      actions.set(from.input_id, action);
    }
  }
  for (const { chain: { root, revisions } } of effective) {
    const action = actions.get(root.id);
    if (!action || root.kind !== 'action') continue;
    items.set(hash(root.source_event_id), action);
    // 本人が文を直して共有し直すまでの間も、同じ入力の訂正前のキーから今の名前を引く。
    for (const version of [root, ...revisions]) {
      items.set(itemKey(root.project ?? UNASSIGNED_SCOPE, actionSection(root), root.id, version.text), action);
    }
  }
  for (const [from, into] of targets) {
    const list = await readNowItems(vault, into).catch(() => undefined);
    for (const i of list?.items ?? []) items.set(itemKey(from, i.section, i.input_id, i.text), i);
  }
  return (key: string) => items.get(folded.get(key) ?? key);
}

/** 共有を選んだ端末の「今日やること」。選択順を守り、名前以外の端末の情報や本人の補足は載せない。 */
export async function todaySection(vault: Vault, problems: string[], { today, projects, effective }: {
  today: string; projects: Project[]; effective: EffectiveInput[];
}): Promise<string> {
  try {
    const groups = (await readClientPreferences(vault))?.groups;
    const shared = groups?.today_all ?? groups?.today;
    if (!shared) return '';
    const { date, picks } = shared.value;
    if (date !== today && date !== addDays(today, -1)) return '';
    // 昨日分からは「明日も」だけ。旧版は印を送らず、締めた日の選択に「明日も」だけを残していた。
    const legacyKept = !groups?.today_all && date !== today &&
      (await readDayCloses(vault)).records.some(r => r.action === 'close' && r.on === date);
    const selected = date === today || legacyKept ? picks : picks.filter(p => 'keep' in p && p.keep);
    if (!selected.length) return '';
    const find = await selectedItems(vault, projects, effective);
    const lastRound = new Map<string, string>();
    for (const r of (await readItemOccurrences(vault)).records) {
      const on = localDate(r.created_at, vault.config);
      if ((lastRound.get(r.item_key) ?? '') < on) lastRound.set(r.item_key, on);
    }
    const rows: string[] = [], seen = new Set<string>();
    for (const pick of selected) {
      const item = find(pick.item_key);
      if (!item || item.resolution || item.someday || seen.has(item.key)) continue;
      // 選んだ後で片付けた定例の回を除く。同じ日に次の回を選び直した場合は期日が変わっていない。
      const since = !pick.carried && calendarDate(shared.updated_at, vault.config.timezone) === date
        ? localDate(shared.updated_at, vault.config) : date;
      if ((!pick.due || pick.due !== item.schedule?.due) && (lastRound.get(item.key) ?? '') >= since) continue;
      seen.add(item.key);
      rows.push('- ' + plain(item.title ?? item.text));
    }
    if (!rows.length) return '';
    const list = rows.join('\n');
    return `## 今日やること（本人が選択・${rows.length}件）\n` +
      (rows.length > 7 ? `<details><summary>すべての項目を表示</summary>\n\n${list}\n\n</details>` : list);
  } catch {
    problems.push('- 共有した「今日やること」を読み取れませんでした（`ctx doctor`で確認してください）。');
    return '';
  }
}
