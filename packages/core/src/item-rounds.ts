import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { ItemTargetError, activeResolutions, itemScopeSchema, itemSections, readItemResolutions, readNowItems, settleItemRecords, type ItemSection, type NowItem } from './item-resolutions.js';
import { isActionInput } from './action-inputs.js';
import { OccurrenceError, assertRecordTarget, itemRecordScope, type ItemOccurrence } from './item-schedules.js';
import type { HubConfig } from './types.js';
import { type DayRule, todayIn } from './day-rule.js';

/**
 * 定例の続き具合。定例の回の記録（item-occurrences）から、直近の回の完了・見送りの並びと、見送りの続き、完了した回の期日からの遅れを出す。
 * 「続いていない定例」（見送りが続く・完了が半分に満たない）は週次レビューの期日の段に出し、本人が間隔を変える・繰り返しを外す・そのままを選ぶ。
 * どれもモデルを使わず記録から数えるだけで、良い・悪いの判定はしない。「そのまま」は本人の報告だけを記録する（item-round-keeps）。
 */
/** 並べる直近の回の数。 */
export const ROUNDS_RECENT = 8;
/** この回数続けて見送ると「続いていない定例」に出す。 */
export const ROUNDS_SKIP_STREAK = 3;
/** 完了の割合で判断するのに要る回の数（これより少ないうちは、見送りの続きだけで判断する）。 */
export const ROUNDS_MIN_FOR_RATIO = 4;

/**
 * 項目一覧（now-items）に載せる続き具合。recentは直近の回（古い順、最大{@link ROUNDS_RECENT}）、skip_streakは最後から続けて見送った回の数、
 * delay_daysは直近の回のうち完了した回の、期日から完了を記録した日までの日数の中央値（期日より前に済ませた回は0。完了した回がなければnull）、
 * laggingは続いていない定例か、kept_onは本人が最後に「そのまま」を選んだ日。繰り返しを変えた後は、変えた後の回だけを数える。
 */
export const itemRoundsSchema = z.object({
  recent: z.array(z.enum(['done', 'skip'])).max(ROUNDS_RECENT), skip_streak: z.number().int().min(0).max(ROUNDS_RECENT),
  delay_days: z.number().int().min(0).nullable(), lagging: z.boolean(), kept_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();
export type ItemRounds = z.infer<typeof itemRoundsSchema>;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const roundKeepIdSchema = z.string().regex(/^RKP-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
/** 本人が「続いていない定例」を「そのまま」にした記録。この記録より前の回は、続いていないかの判断に使わない（表示には使う）。 */
export const itemRoundKeepSchema = z.object({
  schema_version: z.literal(1), id: roundKeepIdSchema, project_id: itemScopeSchema, item_key: digest, section: z.enum(itemSections),
  text: z.string().max(4000), input_id: inputIdSchema,
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type ItemRoundKeep = z.infer<typeof itemRoundKeepSchema>;
const keepDir = '90_system/item-round-keeps';
const keepPath = (id: string) => `${keepDir}/${id}.json`;

/** 記録と、読めなかった記録のパス。統合元のプロジェクトの記録は、ほかの印と同じく統合先の項目の記録として読み替える。 */
export async function readItemRoundKeeps(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: ItemRoundKeep[]; problems: string[] }> {
  const records: ItemRoundKeep[] = [], problems: string[] = [];
  for (const path of await vault.files(keepDir)) {
    if (!/^90_system\/item-round-keeps\/RKP-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = itemRoundKeepSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== keepPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/** 記録の作った順（接頭辞を除いたULID）。種類をまたいで比べられる。 */
const order = (id: string) => id.slice(id.indexOf('-') + 1);
type RecordLike = Pick<ItemOccurrence, 'project_id' | 'item_key' | 'section' | 'text' | 'input_id'>;
type RoundItem = Pick<NowItem, 'key' | 'section' | 'text' | 'input_id' | 'action'>;
/**
 * 記録がこの項目のものか。期日の引き継ぎ（effectiveItemRecords）と同じく、同じ欄・同じ本文の記録は作業要約で根拠が変わっても同じ項目とし、
 * 本人が追加した行動は文面を直しても同じ行動とする。行動にした元の行・移した元の行動の記録は、置き場をまたいでも同じ行動のものとする
 * （「やることに確定」と行動の移動は、期日と繰り返しを写すが、回の記録は写さないため）。ほかの今の項目自身のキーの記録と、
 * 本人の行動の記録（文面を直す前のもの）・行動にした元の行（takenKeys）の記録は、本文が同じでもAIの行のものとしない。
 */
function belongs(r: RecordLike, scope: string, item: RoundItem, otherKeys: ReadonlySet<string>, takenKeys: ReadonlySet<string>): boolean {
  if (r.section !== item.section) return false;
  const from = item.action?.from;
  const source = from !== undefined && (r.item_key === from.key || (r.text === from.text && r.input_id === from.input_id));
  if (r.project_id !== scope) return source;
  if (r.item_key === item.key) return true;
  if (otherKeys.has(r.item_key)) return false;
  if (item.action !== undefined) return r.input_id === item.input_id || source;
  return r.text === item.text && !isActionInput(r.input_id) && !takenKeys.has(r.item_key);
}
/** 繰り返しの同一性（間隔と曜日）。毎月の日は期日から決まるので比べない。 */
const repeatId = (r: { unit: string; every: number; weekdays?: number[] | null | undefined }) => `${r.unit}:${r.every}:${(r.weekdays ?? []).join(',')}`;
const dayDiff = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2); };
/** 回の並びが続いていないか（見送りが続く、または完了が半分に満たない）。 */
export function roundsLagging(actions: readonly ('done' | 'skip')[]): boolean {
  let streak = 0;
  for (let i = actions.length - 1; i >= 0 && actions[i] === 'skip'; i--) streak++;
  const done = actions.filter(a => a === 'done').length;
  return streak >= ROUNDS_SKIP_STREAK || (actions.length >= ROUNDS_MIN_FOR_RATIO && done * 2 < actions.length);
}

/**
 * 今の項目一覧の定例の項目に、続き具合を付ける（itemsを書き換える）。片付いた項目・繰り返しのない項目・回の記録のない項目には付けない。
 * occurrencesとkeepsは全置き場の記録（統合の読み替え済み）。takenKeysは行動にした元の行のキー。ruleは回を記録した日を決めるのに使う。
 * 数えるのは、今と同じ繰り返しで続けて記録した直近の回だけ（間に別の繰り返しの回があれば、それより前の回は数えない）。
 */
export function attachRounds(scope: string, items: NowItem[], occurrences: ItemOccurrence[], keeps: ItemRoundKeep[], rule: DayRule, takenKeys: ReadonlySet<string> = new Set()): void {
  const keys = new Set(items.map(i => i.key));
  for (const item of items) {
    delete item.rounds;
    const repeat = item.schedule?.repeat;
    if (item.resolution || !repeat) continue;
    const others = new Set([...keys].filter(k => k !== item.key)), current = repeatId({ ...repeat, weekdays: item.schedule?.weekdays });
    const all = occurrences.filter(o => belongs(o, scope, item, others, takenKeys)).sort((a, b) => order(a.id).localeCompare(order(b.id)));
    // 繰り返しを変えた後は、変えた後の回だけで数える（前の間隔での見送りを、今の定例の続き具合に数えない）。
    const changed = all.map(o => repeatId(o.repeat) !== current).lastIndexOf(true);
    const rounds = all.slice(changed + 1);
    if (!rounds.length) continue;
    const recent = rounds.slice(-ROUNDS_RECENT), actions = recent.map(o => o.action);
    let streak = 0;
    for (let i = actions.length - 1; i >= 0 && actions[i] === 'skip'; i--) streak++;
    const delays = recent.filter(o => o.action === 'done').map(o => Math.max(0, dayDiff(o.due, todayIn(rule, new Date(o.created_at)))));
    // 「そのまま」を選んだ後の回だけで、続いていないかを判断する。
    const keep = keeps.filter(k => belongs(k, scope, item, others, takenKeys)).sort((a, b) => order(a.id).localeCompare(order(b.id))).at(-1);
    const judged = keep ? rounds.filter(o => order(o.id) > order(keep.id)).slice(-ROUNDS_RECENT).map(o => o.action) : actions;
    item.rounds = { recent: actions, skip_streak: streak, delay_days: delays.length ? median(delays) : null, lagging: roundsLagging(judged), ...(keep ? { kept_on: todayIn(rule, new Date(keep.created_at)) } : {}) };
  }
}

/** NOW・HOMEの行末や経緯に使う短い表示（例: 「直近8回で完了5回・見送り3回続く」）。 */
export function roundsLabel(rounds: ItemRounds): string {
  const done = rounds.recent.filter(a => a === 'done').length;
  return `直近${rounds.recent.length}回で完了${done}回${rounds.skip_streak ? `・見送り${rounds.skip_streak}回続く` : ''}${rounds.delay_days ? `・遅れ${rounds.delay_days}日ほど` : ''}`;
}

export interface ItemRoundKeepRequest { projectId: string; itemKey: string; source: string; sourceEventId?: string }
export interface ItemRoundKeepResult { projectId: string; itemKey: string; keepId: string; deduped: boolean }
const requestSchema = z.object({ projectId: itemScopeSchema, itemKey: digest, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional() }).strict();

/**
 * 「続いていない定例」を、本人の判断で「そのまま」にする。間隔も繰り返しも変えず、この後の回だけで続いていないかを判断し直す。
 * 定例（繰り返しの付いた、片付いていない項目）にだけ付けられる。記録を先に作り、一覧の作り直し前に停止した場合は同じ受付IDの再送で作り直す。
 */
export async function keepItemRounds(config: HubConfig, request: ItemRoundKeepRequest): Promise<ItemRoundKeepResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { unassigned, rebuild, assertOpen } = await itemRecordScope(config, vault, r.projectId);
    if (r.sourceEventId) {
      const previous = (await readItemRoundKeeps(vault, { raw: true })).records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.item_key !== r.itemKey) throw new Error('同じ受付IDで別の定例の「そのまま」が記録されています');
        await rebuild(previous.created_at);
        return { projectId: r.projectId, itemKey: r.itemKey, keepId: previous.id, deduped: true };
      }
    }
    assertOpen();
    const list = (await readNowItems(vault, r.projectId))?.items ?? [], resolved = activeResolutions(await readItemResolutions(vault), r.projectId);
    const item = list.find(i => i.key === r.itemKey);
    if (!item) throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する項目がありません。最新のNOWで確認してください');
    assertRecordTarget(unassigned, item);
    const closed = resolved.get(r.itemKey);
    if (closed) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    // 別の端末で繰り返しを外した後に届いた依頼は、理由付きで断る（同じ依頼は何度受け付けても同じ結果になるため、再試行しない）。
    if (!item.schedule?.repeat) throw new OccurrenceError({ code: 'not-repeating' }, 'この項目には繰り返しが付いていません');
    const record: ItemRoundKeep = {
      schema_version: 1, id: `RKP-${ulid()}`, project_id: r.projectId, item_key: item.key, section: item.section as ItemSection, text: item.text, input_id: item.input_id,
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(keepPath(record.id), JSON.stringify(record, null, 2) + '\n')) throw new Error('定例の「そのまま」の記録が競合しました');
    // 「そのまま」は一覧の内容を変えないことがある（同じ日の2度目など）。アプリが反映を確かめられるよう、項目一覧の作成時刻を記録より後にする。
    await rebuild(record.created_at);
    return { projectId: r.projectId, itemKey: r.itemKey, keepId: record.id, deduped: false };
  });
}
