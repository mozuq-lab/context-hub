import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { projectIdSchema } from './projects.js';
import { activeResolutions, readItemResolutions, settleItemRecords, type ItemResolution, type NowItem } from './item-resolutions.js';
import { addDays, scheduleDateSchema, todayIn } from './item-schedules.js';
import { decisionsByResolution, readItemOptions, type ResolvedDecision } from './item-options.js';
import type { HubConfig } from './types.js';

/**
 * 決めたことの答え合わせ（90_system/decision-checks/DCK-*.json）。未解決を解決にするとき（選択肢から決めたときも、ふつうの解決でも）、
 * 本人が任意で「答え合わせの日」を付けておき、その日が来たら「よかった・まずかった・まだ分からない」とひとことを残す。
 * 記録は解決の記録ごとにまとまり、解決の記録ID（resolution）ごとに最後の記録が効く。最初の記録は解決の記録より先に書く（outcomeはnull）。
 * 「まだ分からない」（unsure）は答え合わせの日を延ばした記録で、その日にもう一度聞く。「よかった」「まずかった」で終わる。
 * 解決を未解決に戻した（または別の報告で解決し直した）項目の、答えていない答え合わせは出さない（答えた記録は経緯に残る）。
 * AIは評価せず、付けない。答え合わせの日とひとことはNOWにも、整理用のモデルへ渡す資料にも載せない（本人のための記録）。
 * 項目の印（item-mark-kinds.ts）とは違い、片付けた項目の記録なので、引き継ぎ・引き取りの写しはない。
 */
export const DECISION_CHECK_NOTE_CHARS = 200;
/** 端末が並べる「答え合わせの日」の既定の候補（解決した日からの月数）。日付も指定できる。 */
export const DECISION_CHECK_PRESET_MONTHS = [1, 3] as const;
/** 答え合わせの日として付けられる、今日からの日数の上限（2年）。 */
export const DECISION_CHECK_MAX_DAYS = 731;
/** HOMEの「答え合わせ」の欄に並べる件数（残りは件数だけ示す）。 */
export const DECISION_CHECK_HOME_LIMIT = 5;
/** 選択肢を並べた未解決の詳細に添える、同じプロジェクトの前に決めたことの答え合わせの件数。 */
export const DECISION_CHECK_RECENT = 3;

export const decisionCheckOutcomes = ['good', 'bad', 'unsure'] as const;
export type DecisionCheckOutcome = typeof decisionCheckOutcomes[number];
export const decisionCheckOutcomeSchema = z.enum(decisionCheckOutcomes);
export const decisionCheckOutcomeLabels: Record<DecisionCheckOutcome, string> = { good: 'よかった', bad: 'まずかった', unsure: 'まだ分からない' };
export const decisionCheckIdSchema = z.string().regex(/^DCK-[0-9A-HJKMNP-TV-Z]{26}$/);
const resolutionIdSchema = z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/);
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
/** 答え合わせのひとこと。1行で、制御文字・行区切りを含めず、前後に空白を付けない。 */
export const decisionCheckNoteSchema = z.string().min(1, 'ひとことが空です').max(DECISION_CHECK_NOTE_CHARS, `ひとことは${DECISION_CHECK_NOTE_CHARS}文字以内にしてください`)
  .regex(/^[^\p{Cc}\u2028\u2029]+$/u, 'ひとことは1行で書いてください').refine(v => v.trim() === v, 'ひとことの前後に空白は付けられません');

/**
 * 1件の記録。check_onは答え合わせの日（「まだ分からない」では延ばした日。答えた記録では答えたときの答え合わせの日のまま）。
 * outcomeは答え（nullは答え合わせの日を付けた最初の記録）、noteはひとこと（答えた記録だけ・任意）。
 */
export const decisionCheckRecordSchema = z.object({
  schema_version: z.literal(1), id: decisionCheckIdSchema, project_id: projectIdSchema, item_key: digest, section: z.literal('open'),
  text: z.string().max(4000), input_id: inputIdSchema, resolution: resolutionIdSchema, check_on: scheduleDateSchema,
  outcome: decisionCheckOutcomeSchema.nullable(), note: decisionCheckNoteSchema.optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict().refine(r => r.outcome !== null || r.note === undefined, 'ひとことは答えた記録にだけ付けます');
export type DecisionCheckRecord = z.infer<typeof decisionCheckRecordSchema>;
export const decisionCheckDir = '90_system/decision-checks';
export const decisionCheckPath = (id: string) => `${decisionCheckDir}/${id}.json`;

/**
 * 断った理由。target: 解決にする未解決ではない（次の一手の完了・プロジェクト未定・外す・戻す） / date: 答え合わせの日が今日以前か遠すぎる /
 * missing: 答え合わせの記録がない / answered: もう答えた / reopened: 解決を未解決に戻した後に「まだ分からない」で延ばそうとした / postpone: 「まだ分からない」に延ばす日がない（またはほかの答えに日を付けた）。
 */
export const decisionCheckRefusalCauses = ['target', 'date', 'missing', 'answered', 'reopened', 'postpone'] as const;
export type DecisionCheckReason = { code: 'decision-check-refused'; cause: typeof decisionCheckRefusalCauses[number] };
export function decisionCheckMessage(reason: DecisionCheckReason): string {
  switch (reason.cause) {
    case 'target': return '答え合わせの日を付けられるのは、プロジェクトの未解決を解決にするときだけです。';
    case 'date': return `答え合わせの日は、明日から${DECISION_CHECK_MAX_DAYS}日以内の日にしてください。`;
    case 'missing': return 'この解決には答え合わせの日が付いていません。同期して今の記録を確かめてください。';
    case 'answered': return 'この答え合わせはもう答えています。別の端末で答えた可能性があります。';
    case 'reopened': return 'この項目は未解決に戻したため、次に確かめる日へは延ばせません（よかった・まずかったは残せます）。';
    case 'postpone': return '「まだ分からない」には次に確かめる日を付け、ほかの答えには日を付けないでください。';
  }
}
export class DecisionCheckError extends Error {
  constructor(readonly reason: DecisionCheckReason) { super(decisionCheckMessage(reason)); this.name = 'DecisionCheckError'; }
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEの生成は止めず、HOMEとdoctorで示す。統合元のプロジェクトの記録は統合先の記録として読み替える（rawで記録のまま）。 */
export async function readDecisionChecks(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: DecisionCheckRecord[]; problems: string[] }> {
  const records: DecisionCheckRecord[] = [], problems: string[] = [];
  for (const path of await vault.files(decisionCheckDir)) {
    if (!/^90_system\/decision-checks\/DCK-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = decisionCheckRecordSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== decisionCheckPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await settleItemRecords(vault, records), problems };
}

/** 解決の記録IDごとに、最後の記録。 */
export function latestDecisionChecks(records: readonly DecisionCheckRecord[]): Map<string, DecisionCheckRecord> {
  const latest = new Map<string, DecisionCheckRecord>();
  for (const r of [...records].sort((a, b) => a.id.localeCompare(b.id))) latest.set(r.resolution, r);
  return latest;
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
/** 日付にmonthsか月を足す（その月にない日は月末に丸める。1月31日の1か月後は2月28日か29日）。端末も同じ規則で既定の候補を作る。 */
export function addMonthsClamped(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months, year = Math.floor(index / 12), month = index - year * 12 + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(d, daysInMonth(year, month))).padStart(2, '0')}`;
}
/**
 * 2つの日の間の長さの表示（「3か月」「12日」）。月はその日付どうしの暦の月の差（日が届かなければ1つ少なく数える）で、1か月に満たなければ日数で示す。
 * 経緯の「→ 3か月後: よかった」と、HOMEの「（2か月前）」に使う。端末も同じ規則で示す。
 */
export function elapsedLabel(from: string, to: string): string {
  if (to <= from) return '0日';
  const [fy, fm, fd] = from.split('-').map(Number) as [number, number, number], [ty, tm, td] = to.split('-').map(Number) as [number, number, number];
  let months = (ty - fy) * 12 + (tm - fm);
  if (addMonthsClamped(from, months) > to) months--;
  if (months >= 1) return `${months}か月`;
  return `${Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000)}日`;
}
/** 答え合わせの日として受け付けるか（明日から{@link DECISION_CHECK_MAX_DAYS}日以内）。 */
export const decisionCheckDateAllowed = (date: string, today: string): boolean => scheduleDateSchema.safeParse(date).success && date > today && date <= addDays(today, DECISION_CHECK_MAX_DAYS);

/** HOME・週次レビュー・アプリに出す答え合わせ。resolvedOnは解決した日、chosenは選択肢から決めたときの選んだ名前か、本人が書いた決めたこと。 */
export interface DecisionCheckView {
  id: string; projectId: string; itemKey: string; text: string; resolution: string; resolvedOn: string; checkOn: string;
  outcome: DecisionCheckOutcome | null; note?: string; chosen?: string; reason?: string; answeredOn?: string;
}
function view(r: DecisionCheckRecord, resolvedOn: string, decision: ResolvedDecision | undefined, timezone: string): DecisionCheckView {
  return {
    id: r.id, projectId: r.project_id, itemKey: r.item_key, text: r.text, resolution: r.resolution, resolvedOn, checkOn: r.check_on, outcome: r.outcome,
    ...(r.note !== undefined ? { note: r.note } : {}), ...(decision ? { chosen: decision.chosen.label, ...(decision.reason !== undefined ? { reason: decision.reason } : {}) } : {}),
    ...(r.outcome === 'good' || r.outcome === 'bad' ? { answeredOn: todayIn(timezone, new Date(r.created_at)) } : {}),
  };
}

/**
 * 答え合わせの状態。pendingはまだ答えていない（答え合わせの日が来ていないものを含む）答え合わせで、解決が今も効いているものだけ。
 * answeredは「よかった」「まずかった」と答えたもの（未解決に戻した後も残す）。どちらも答え合わせの日の古い順。
 */
export function decisionCheckViews(records: readonly DecisionCheckRecord[], resolutions: readonly ItemResolution[], decisions: ReadonlyMap<string, ResolvedDecision>, timezone: string): { pending: DecisionCheckView[]; answered: DecisionCheckView[] } {
  const byId = new Map(resolutions.map(r => [r.id, r])), live = new Set([...activeResolutions([...resolutions]).values()].map(r => r.id));
  const pending: DecisionCheckView[] = [], answered: DecisionCheckView[] = [];
  for (const r of latestDecisionChecks(records).values()) {
    const resolution = byId.get(r.resolution);
    // 解決の記録を書く前に止まった依頼の記録（解決の記録がない）は出さない。
    if (!resolution || resolution.action !== 'resolve') continue;
    const v = view(r, todayIn(timezone, new Date(resolution.created_at)), decisions.get(r.resolution), timezone);
    if (r.outcome === 'good' || r.outcome === 'bad') answered.push(v);
    else if (live.has(r.resolution)) pending.push(v);
  }
  const order = (a: DecisionCheckView, b: DecisionCheckView) => a.checkOn.localeCompare(b.checkOn) || a.resolution.localeCompare(b.resolution);
  return { pending: pending.sort(order), answered: answered.sort(order) };
}
/** 答え合わせの日が来た（今日以前の）答え合わせ。 */
export const dueDecisionChecks = (pending: readonly DecisionCheckView[], today: string): DecisionCheckView[] => pending.filter(v => v.checkOn <= today);

/** 答え合わせの日が来た答え合わせ（HOMEの欄と週次レビューの段が使う）。記録を読めなければ例外。 */
export async function readDueDecisionChecks(config: Pick<HubConfig, 'timezone'>, vault: Vault, clock: Date): Promise<{ due: DecisionCheckView[]; problems: string[] }> {
  const checks = await readDecisionChecks(vault);
  if (!checks.records.length) return { due: [], problems: checks.problems };
  let resolutions: ItemResolution[], options: Awaited<ReturnType<typeof readItemOptions>>;
  try { resolutions = await readItemResolutions(vault); options = await readItemOptions(vault); }
  catch (error) { throw new Error(`答え合わせに使う完了・解決の報告か選択肢の記録を読めません: ${error instanceof Error ? error.message : String(error)}`); }
  const { pending } = decisionCheckViews(checks.records, resolutions, decisionsByResolution(options.records, resolutions), config.timezone);
  return { due: dueDecisionChecks(pending, todayIn(config.timezone, clock)), problems: checks.problems };
}

/** 何を決めたかの表示（選択肢から決めたか、決めたことを書いたときは「「X」にした」、ふつうの解決は「「本文」を解決にした」）。 */
export function decidedText(v: Pick<DecisionCheckView, 'chosen' | 'text'>, clip: (text: string) => string = t => t): string {
  return v.chosen !== undefined ? `「${v.chosen}」にした` : `「${clip(v.text)}」を解決にした`;
}
/** 答えた答え合わせの経緯の行（「→ 3か月後: よかった（ひとこと）」）。 */
export function decisionCheckAnswerText(v: Pick<DecisionCheckView, 'outcome' | 'note' | 'resolvedOn' | 'answeredOn'>): string {
  if (v.outcome === null) return '';
  return `→ ${v.answeredOn ? `${elapsedLabel(v.resolvedOn, v.answeredOn)}後` : '答え合わせ'}: ${decisionCheckOutcomeLabels[v.outcome]}${v.note ? `（${v.note}）` : ''}`;
}

/** 解決に添える答え合わせの日の確かめ（解決の報告で、未解決を解決にするときだけ）。 */
export function assertDecisionCheckTarget(request: { projectId: string; action: string; item: Pick<NowItem, 'section'>; checkOn: string; timezone: string; now?: Date; unassigned: boolean }): void {
  if (request.unassigned || request.action !== 'resolve' || request.item.section !== 'open') throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'target' });
  if (!decisionCheckDateAllowed(request.checkOn, todayIn(request.timezone, request.now))) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'date' });
}

/**
 * Writerロック内で、解決の報告に添えた答え合わせの日の記録を用意する（item-resolutions.tsのsetItemResolutionから呼ぶ）。
 * 同じ受付IDで先に書いた記録が、これから書く解決の記録IDを指していれば、それを使う（記録を書いた後、解決の記録を書く前に停止した場合の再送）。
 * 指していなければ（停止の後に別の報告で項目が動いた・選択肢から決めた記録を書き直した）、新しい解決の記録IDで書き直す。
 */
export async function prepareDecisionCheckLocked(vault: Vault, request: { projectId: string; item: NowItem; checkOn: string; resolutionId: string; source: string; sourceEventId?: string }): Promise<DecisionCheckRecord | undefined> {
  if (request.sourceEventId) {
    const previous = (await readDecisionChecks(vault, { raw: true })).records.filter(x => x.source === request.source && x.source_event_id === request.sourceEventId).at(-1);
    if (previous) {
      if (previous.project_id !== request.projectId || previous.item_key !== request.item.key || previous.check_on !== request.checkOn || previous.outcome !== null) throw new Error('同じ受付IDで別の答え合わせの日が記録されています');
      if (previous.resolution === request.resolutionId) return undefined;
    }
  }
  return {
    schema_version: 1, id: `DCK-${ulid()}`, project_id: request.projectId, item_key: request.item.key, section: 'open', text: request.item.text, input_id: request.item.input_id,
    resolution: request.resolutionId, check_on: request.checkOn, outcome: null,
    source: request.source, ...(request.sourceEventId ? { source_event_id: request.sourceEventId } : {}), created_at: new Date().toISOString(),
  };
}
/** 同じ受付IDで先に書いた答え合わせの日の記録が指す解決の記録ID（再送で同じIDの解決の記録を書くため）。 */
export async function writtenDecisionCheckResolution(vault: Vault, source: string, sourceEventId: string | undefined): Promise<string | undefined> {
  if (!sourceEventId) return undefined;
  return (await readDecisionChecks(vault, { raw: true })).records.filter(x => x.source === source && x.source_event_id === sourceEventId && x.outcome === null).at(-1)?.resolution;
}
/** 記録を書く（Writerロック内）。 */
export async function writeDecisionCheckLocked(vault: Vault, record: DecisionCheckRecord): Promise<void> {
  if (!await vault.create(decisionCheckPath(record.id), JSON.stringify(decisionCheckRecordSchema.parse(record), null, 2) + '\n')) throw new Error('答え合わせの記録が競合しました');
}

export interface DecisionCheckAnswerRequest {
  projectId: string; itemKey: string; resolutionId: string; outcome: DecisionCheckOutcome; note?: string; checkOn?: string;
  source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date;
}
export interface DecisionCheckAnswerResult { projectId: string; itemKey: string; resolutionId: string; decisionCheckId: string; outcome: DecisionCheckOutcome; deduped: boolean }
const answerSchema = z.object({
  projectId: projectIdSchema, itemKey: digest, resolutionId: resolutionIdSchema, outcome: decisionCheckOutcomeSchema, note: decisionCheckNoteSchema.optional(), checkOn: scheduleDateSchema.optional(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional(),
}).strict();

/**
 * 答え合わせに答える。「よかった」「まずかった」で終わり、「まだ分からない」はcheckOn（明日から{@link DECISION_CHECK_MAX_DAYS}日以内）に延ばす。
 * 答え合わせの日が来る前にも答えられる。もう答えた答え合わせと、解決を未解決に戻した項目を「まだ分からない」で延ばす答えは断る（同じ受付IDの再送は受け付ける）。
 * 「まずかった」のとき、元の問いを未解決に戻すのは別の依頼（item-resolutionのreopen）で行う。
 */
export async function answerDecisionCheck(config: HubConfig, request: DecisionCheckAnswerRequest): Promise<DecisionCheckAnswerResult> {
  const r = answerSchema.parse(request), vault = new Vault(config);
  if ((r.outcome === 'unsure') !== (r.checkOn !== undefined)) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'postpone' });
  const note = r.note?.normalize('NFC');
  return vault.withLock(async () => {
    const raw = (await readDecisionChecks(vault, { raw: true })).records;
    if (r.sourceEventId) {
      const previous = raw.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.resolution !== r.resolutionId || previous.outcome !== r.outcome || previous.note !== note || (r.checkOn !== undefined && previous.check_on !== r.checkOn)) throw new Error('同じ受付IDで別の答え合わせが記録されています');
        return { projectId: r.projectId, itemKey: r.itemKey, resolutionId: r.resolutionId, decisionCheckId: previous.id, outcome: previous.outcome!, deduped: true };
      }
    }
    // 解決の記録IDで引く（受け付けた後にプロジェクトが統合されても、同じ答え合わせとして扱う）。
    const current = latestDecisionChecks(raw).get(r.resolutionId);
    if (!current) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'missing' });
    if (current.outcome === 'good' || current.outcome === 'bad') throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'answered' });
    // 統合後の記録（統合先のプロジェクトIDと項目キーに読み替えたもの）で、今も生きている解決かを確かめる。
    // 統合先で未解決に戻した・別の報告をした項目も「戻した」として断る（HOME・週次レビューの表示と同じ）。
    const resolutions = await readItemResolutions(vault);
    const resolution = resolutions.find(x => x.id === r.resolutionId);
    if (!resolution) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'missing' });
    // 依頼の項目は、記録したときの項目か、統合先へ読み替えた項目のどちらかであること（別の項目の答え合わせとして受け付けない）。
    if (!((r.projectId === current.project_id && r.itemKey === current.item_key) || (r.projectId === resolution.project_id && r.itemKey === resolution.item_key))) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'target' });
    // 未解決に戻した後は、日を延ばす答え（まだ分からない）だけを断る。よかった・まずかったは、その決めごとへの答えとして残す
    // （端末が「まずかった」と元の問いを未解決に戻す依頼を続けて送り、戻す依頼が先に処理されても答えを失わない）。
    if (r.outcome === 'unsure' && activeResolutions(resolutions, resolution.project_id).get(resolution.item_key)?.id !== resolution.id) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'reopened' });
    if (r.checkOn !== undefined && !decisionCheckDateAllowed(r.checkOn, todayIn(config.timezone, r.now))) throw new DecisionCheckError({ code: 'decision-check-refused', cause: 'date' });
    const record: DecisionCheckRecord = {
      schema_version: 1, id: `DCK-${ulid()}`, project_id: current.project_id, item_key: current.item_key, section: 'open', text: current.text, input_id: current.input_id,
      resolution: current.resolution, check_on: r.checkOn ?? current.check_on, outcome: r.outcome, ...(note !== undefined ? { note } : {}),
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    await writeDecisionCheckLocked(vault, record);
    return { projectId: r.projectId, itemKey: r.itemKey, resolutionId: r.resolutionId, decisionCheckId: record.id, outcome: r.outcome, deduped: false };
  });
}
