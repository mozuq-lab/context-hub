import { z } from 'zod';
import { monotonicFactory } from 'ulid';
import { Vault, readOncePerLock } from './storage.js';
import { clipText } from './markdown-text.js';
import { actionSource, sourceRef } from './actions.js';
import { UNASSIGNED_SCOPE, itemKey, itemMergeTargets, itemScopeSchema, readNowItems, type NowItems } from './item-resolutions.js';
import { foldText, proposalFoldKey } from './item-folds.js';
import { DECLINED_LISTED_MAX, candidateDeclineIdSchema, candidateSections, type CandidateSection, type DeclinedEntry } from './candidate-decline-fields.js';
import { readMemoSplitState, splitSuccessors, type MemoSplitState } from './memo-splits.js';
import type { HubConfig, Input } from './types.js';

/**
 * AIの候補を「やらない」と断る（1件ずつ・まとめて）。
 *
 * 断れるのは、本人がまだ確かめていない候補だけ。プロジェクトの「提案」の行、AIが挙げた未解決の行（「未確認: 」など）、プロジェクト未定のメモの行。
 * 本人が追加した行動と、作業要約で確認済みとされた次の一手は断れない（完了・「誤りとして外す」を使う）。
 *
 * 「誤りとして外す」（item-resolutions.ts）とは別の記録にする。読み違いではなく「読み方は合っているが、やらない」で、メモの読み直しも
 * 関連の変更もしない。提案の行には項目キーがなく、旧版のアプリは「外す」の記録に知らない理由があると一覧全体を読めないため、理由の値も足さない。
 *
 * 断った候補は、元のメモと文面（[declineRef]）で覚える。メモが別のプロジェクトに結び付いても、プロジェクトを統合しても、同じ行は出し直さない。
 * 別のメモから同じ文面（[foldText]でそろえた形）で挙がった行は、AIが書いた文（AIの提案・AIの作業要約）のときだけ出さない。本人が後から
 * もう一度メモに書いたら、気が変わったものとして出す。本人が印を付けた行・分けた行も、文面だけでは消さない。断った候補は整理のときにモデルへも渡し、言い換えて挙げ直さないよう伝える（item-rereads.ts）。
 */
export const candidateDeclineActions = ['decline', 'restore'] as const;
export type CandidateDeclineAction = typeof candidateDeclineActions[number];
/** 1回の依頼で指せる候補の数。 */
export const CANDIDATE_DECLINES_MAX = 100;
/** NOW.mdに載せる、断った候補の数（新しい順）。 */
export const DECLINED_NOW_ROWS = 10;
const DECLINED_ROW_CHARS = 120;
const RECORD_ITEMS_MAX = 5000;

const declineDir = '90_system/candidate-declines';
const recordPattern = /^90_system\/candidate-declines\/CDC-[0-9A-HJKMNP-TV-Z]{26}\.json$/;
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/), keySchema = z.string().regex(/^[a-f0-9]{64}$/);
/** 依頼で候補を指す形。item_keyは、項目一覧の`proposals`・`items`（戻すときは`declined`）の`key`。 */
export const candidateTargetSchema = z.object({ project_id: itemScopeSchema, item_key: keySchema }).strict();
export type CandidateTarget = z.infer<typeof candidateTargetSchema>;

/**
 * 候補ごとに断れない・戻せない理由。まとめて送った依頼では、その候補だけを飛ばして結果に示す。
 * missing: 一覧にない / closed: 既に片付けた / not-candidate: 本人の行動・確認済みの次の一手 / in-use: ほかの項目の「先に済ませること」に指されている /
 * not-declined: 断っていない（戻す依頼）
 */
export const candidateSkipCauses = ['missing', 'closed', 'not-candidate', 'in-use', 'not-declined'] as const;
export type CandidateSkipCause = typeof candidateSkipCauses[number];
/** 依頼全体を受け付けない理由。どの候補も当てはまらないときは、先頭の候補の理由を使う。 */
export const candidateDeclineRefusalCauses = [...candidateSkipCauses, 'event-conflict'] as const;
export type CandidateDeclineReason = { code: 'candidate-decline-refused'; cause: typeof candidateDeclineRefusalCauses[number] };
const refusalMessages: Record<CandidateDeclineReason['cause'], string> = {
  missing: '候補が見つかりません。読み直しやまとめで一覧が変わったようです。同期して今の一覧を確かめてから、もう一度操作してください。',
  closed: 'この候補は既に片付いています。同期して今の一覧を確かめてください。',
  'not-candidate': '断れるのはAIの候補だけです。自分で追加した行動や確認済みの次の一手は、完了にするか「誤りとして外す」を使ってください。',
  'in-use': 'ほかの項目の「先に済ませること」に選ばれているため断れません。先にその設定を外してください。',
  'not-declined': 'この候補は断っていないか、既に戻しています。同期して今の一覧を確かめてください。',
  'event-conflict': '同じ受付IDで別の候補を断った（戻した）記録があります。保存と反映から依頼を確かめてください。',
};
export function candidateDeclineMessage(reason: CandidateDeclineReason): string { return refusalMessages[reason.cause]; }
export class CandidateDeclineError extends Error {
  constructor(readonly reason: CandidateDeclineReason) { super(candidateDeclineMessage(reason)); this.name = 'CandidateDeclineError'; }
}

const recordItemSchema = z.object({
  project_id: itemScopeSchema, item_key: keySchema, section: z.enum(candidateSections), text: z.string().min(1).max(4000), input_id: inputIdSchema,
  /** ほぼ同じ行として代表の行にまとめられていた行。代表の行のキー（代表を断った・戻したときに一緒に扱う）。 */ with: keySchema.optional(),
}).strict();
const skippedSchema = z.object({ project_id: itemScopeSchema, item_key: keySchema, cause: z.enum(candidateSkipCauses) }).strict();
export const candidateDeclineSchema = z.object({
  schema_version: z.literal(1), id: candidateDeclineIdSchema, action: z.enum(candidateDeclineActions),
  items: z.array(recordItemSchema).min(1).max(RECORD_ITEMS_MAX), /** 飛ばした候補（同じ依頼の再送で、同じ結果を返すため）。 */ skipped: z.array(skippedSchema).max(CANDIDATE_DECLINES_MAX).optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type CandidateDecline = z.infer<typeof candidateDeclineSchema>;
type RecordItem = CandidateDecline['items'][number];

/** 記録を読む（古い順）。形式に合わない記録は飛ばしてproblemsに入れる（HOMEとdoctorで示す）。同じロックの中では1回だけ読む。 */
export async function readCandidateDeclines(vault: Vault): Promise<{ records: CandidateDecline[]; problems: string[] }> {
  return readOncePerLock(vault.config, 'candidate-declines', [declineDir], async () => {
    const records: CandidateDecline[] = [], problems: string[] = [];
    for (const path of await vault.files(declineDir)) {
      if (!recordPattern.test(path)) continue;
      try {
        const record = candidateDeclineSchema.parse(JSON.parse((await vault.read(path))!));
        if (path !== `${declineDir}/${record.id}.json`) throw new Error('パスが一致しません');
        records.push(record);
      } catch { problems.push(path); }
    }
    return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
  });
}

/** 今も断っている候補。 */
export interface DeclinedCandidate {
  /** 断った記録のID。 */ id: string; at: string;
  /** 断ったときの置き場（統合済みなら統合先）。 */ scope: string; section: CandidateSection; text: string; input_id: string;
  /** この候補の元として読むメモ（元のメモと、話ごとに分けた・分けるのをやめた後のメモ）。 */ inputs: string[];
  /** 代表の行と一緒に断った行なら、代表の行のキー（断ったときの置き場でのもの）。 */ with?: string; /** 断ったときの行のキー。 */ item_key: string;
}
export interface DeclineIndex {
  /** 新しく断った順。 */ active: DeclinedCandidate[];
  /** メモと文面（[declineRef]）から引く。 */ refs: ReadonlyMap<string, DeclinedCandidate>;
  /** 置き場とそろえた文面から引く（AIが書いた文だけに使う）。 */ texts: ReadonlyMap<string, DeclinedCandidate>;
  /** 断った後に戻した候補（[declineRef]）。同じ文面の別の候補を断っていても、本人が戻した行は出す。 */ restored: ReadonlySet<string>;
  /** 統合元→統合先。 */ targets: ReadonlyMap<string, string>;
}
export const noDeclines: DeclineIndex = { active: [], refs: new Map(), texts: new Map(), restored: new Set(), targets: new Map() };
/** 候補の見分け方（元のメモと文面）。プロジェクト未定の一覧は空白をそろえた文で並べるので、空白の違いは見ない。 */
const declineRef = (inputId: string, text: string): string => sourceRef(inputId, text.trim().replace(/\s+/g, ' '));
const textKey = (scope: string, text: string): string | undefined => { const t = foldText(text); return t ? `${scope}\n${t}` : undefined; };
const byText = (active: readonly DeclinedCandidate[]) => new Map([...active].reverse().flatMap(d => { const key = textKey(d.scope, d.text); return key ? [[key, d] as const] : []; }));

/** 記録（古い順）から、今も断っている候補を求める。同じ候補は最後の記録で決まる。 */
export function buildDeclineIndex(records: readonly CandidateDecline[], targets: ReadonlyMap<string, string> = new Map(), splits?: Pick<MemoSplitState, 'splits' | 'withdrawn'>): DeclineIndex {
  const latest = new Map<string, DeclinedCandidate>(), restored = new Set<string>();
  const inputsOf = (id: string) => [id, ...(splits ? splitSuccessors(splits, id) : [])];
  for (const r of records) for (const item of r.items) {
    const ref = declineRef(item.input_id, item.text), inputs = inputsOf(item.input_id);
    latest.delete(ref);
    for (const id of inputs) if (r.action === 'restore') restored.add(declineRef(id, item.text)); else restored.delete(declineRef(id, item.text));
    if (r.action === 'decline') latest.set(ref, { id: r.id, at: r.created_at, scope: targets.get(item.project_id) ?? item.project_id, section: item.section, text: item.text, input_id: item.input_id, inputs, item_key: item.item_key, ...(item.with !== undefined ? { with: item.with } : {}) });
  }
  const active = [...latest.values()].reverse(), refs = new Map<string, DeclinedCandidate>();
  for (const d of [...active].reverse()) for (const id of d.inputs) refs.set(declineRef(id, d.text), d);
  return { active, refs, texts: byText(active), restored, targets };
}
/** Vaultの記録から求める。読めない記録は無いものとする（HOMEとdoctorで示す）。 */
export async function readDeclineIndex(vault: Vault): Promise<DeclineIndex> {
  let records: CandidateDecline[] = [];
  try { records = (await readCandidateDeclines(vault)).records; } catch { /* 上のとおり。 */ }
  return records.length ? buildDeclineIndex(records, await itemMergeTargets(vault), await readMemoSplitState(vault)) : noDeclines;
}
/**
 * 断った後に本人が行動にした候補（元の行を指した行動・同じ置き場に同じ文面で足した行動）を、断った候補から外す。
 * 気が変わってやることにしたものなので、「もう一度提案しないで」と伝えない。元の行は、行動の写しなので出さないままにする（refsは残す）。
 */
export function withoutTaken(index: DeclineIndex, inputs: readonly Input[]): DeclineIndex {
  if (!index.active.length) return index;
  const refs = new Set<string>(), texts = new Map<string, number>();
  for (const input of inputs) {
    if (input.kind !== 'action') continue;
    const from = actionSource(input), key = textKey(input.project === undefined ? UNASSIGNED_SCOPE : index.targets.get(input.project) ?? input.project, input.text);
    if (from) refs.add(declineRef(from.input_id, from.text));
    if (key) texts.set(key, Math.max(texts.get(key) ?? 0, Date.parse(input.received_at)));
  }
  const active = index.active.filter(d => !d.inputs.some(id => refs.has(declineRef(id, d.text))) && !((texts.get(textKey(d.scope, d.text) ?? '') ?? 0) > Date.parse(d.at)));
  return active.length === index.active.length ? index : { ...index, active, texts: byText(active) };
}
/** 断った行そのもの（元のメモと文面が同じ）か。 */
export function declinedRow(index: DeclineIndex, inputId: string, text: string): DeclinedCandidate | undefined {
  return index.refs.size ? index.refs.get(declineRef(inputId, text)) : undefined;
}
/**
 * 別のメモから同じ文面で挙がった、断った候補の出し直しか。AIが書いた文（[aiWritten]）のときだけ当たる。
 * 断った後に届いたメモの本文に、本人がその文を書いているときは、気が変わったものとして当てない。
 * 本人が印を付けた行・分けた行かどうかは、呼び出し側で確かめる（当たっても隠さない）。
 */
export function declinedAgain(index: DeclineIndex, scope: string, input: Pick<Input, 'id' | 'kind' | 'received_at'>, latestText: string, text: string, suggestion = false): DeclinedCandidate | undefined {
  if (!index.texts.size || !aiWritten(input, suggestion) || index.restored.has(declineRef(input.id, text))) return undefined;
  const key = textKey(scope, text), hit = key ? index.texts.get(key) : undefined;
  if (hit && input.kind !== 'work-summary' && Date.parse(input.received_at) > Date.parse(hit.at) && foldText(latestText).includes(foldText(text))) return undefined;
  return hit;
}
/** 行の文をAIが書いたか。AIの提案は、いつもAIの文。そのほかは作業要約（AIの自己申告）のときだけ。 */
export const aiWritten = (input: Pick<Input, 'kind'>, suggestion = false): boolean => suggestion || input.kind === 'work-summary';

/** NOWの末尾に置く「やらないと断った候補」の行（新しい順）。ほかのAIが同じことを提案しないためのものなので、件数を絞る。 */
export function declinedSectionRows(entries: readonly DeclinedEntry[], plain: (s: string) => string, day: (at: string) => string): string[] {
  const more = entries.length - DECLINED_NOW_ROWS;
  return [...entries.slice(0, DECLINED_NOW_ROWS).map(e => `- ${clipText(e.text, DECLINED_ROW_CHARS, plain)} [${e.input_id}] — ${day(e.at)}`), ...(more > 0 ? [`- ほか${more}件`] : [])];
}

/** 置き場での候補のキー。 */
const candidateKey = (scope: string, section: CandidateSection, inputId: string, text: string) => section === 'proposal' ? proposalFoldKey(scope, inputId, text) : itemKey(scope, section, inputId, text);
/**
 * 置き場の、断った候補の一覧（新しい順）。hiddenは、この一覧を作ったときに出さなかった候補と、その欄。
 * この置き場で断った候補と、ほかの置き場で断ったがここで出さなかった候補（断った後にメモがこのプロジェクトへ結び付いたなど）を載せる。
 * 代表の行と一緒に断った行は、代表の行が一覧にあれば載せない（代表の行を戻せば一緒に戻る）。
 */
export function declinedEntries(index: DeclineIndex, scope: string, hidden: ReadonlyMap<DeclinedCandidate, CandidateSection>): DeclinedEntry[] {
  const here = (d: DeclinedCandidate) => d.scope === scope || hidden.has(d), leadId = (id: string, key: string) => `${id}\n${key}`;
  const leads = new Set(index.active.filter(d => d.with === undefined && here(d)).map(d => leadId(d.id, d.item_key)));
  const member = (d: DeclinedCandidate) => d.with !== undefined && leads.has(leadId(d.id, d.with));
  // 代表の行のメモを訂正して代表の行がなくなっていても、一緒に断った行があれば、戻すとその行が現れる。
  const shownWith = new Set(index.active.filter(d => member(d) && hidden.has(d)).map(d => leadId(d.id, d.with!)));
  return index.active.filter(d => !member(d) && (d.with === undefined ? here(d) : hidden.has(d))).map(d => {
    const section = hidden.get(d) ?? d.section;
    return { key: candidateKey(scope, section, d.input_id, d.text), section, text: d.text, input_id: d.input_id, id: d.id, at: d.at, ...(hidden.has(d) || shownWith.has(leadId(d.id, d.item_key)) ? {} : { gone: true as const }) };
  });
}
/** 項目一覧に載せる分（新しい順に[DECLINED_LISTED_MAX]件）。戻すと行が現れる候補を先に入れる。 */
export function listedDeclines(entries: readonly DeclinedEntry[]): DeclinedEntry[] {
  if (entries.length <= DECLINED_LISTED_MAX) return [...entries];
  const kept = new Set([...entries.filter(e => !e.gone), ...entries.filter(e => e.gone)].slice(0, DECLINED_LISTED_MAX));
  return entries.filter(e => kept.has(e));
}
/** 項目一覧に載せる欄。載せきれないときは、全体の件数も付ける。 */
export const declinedFields = (entries: readonly DeclinedEntry[]): Pick<NowItems, 'declined' | 'declined_total'> =>
  entries.length ? { declined: listedDeclines(entries), ...(entries.length > DECLINED_LISTED_MAX ? { declined_total: entries.length } : {}) } : {};
/** 置き場の、断った候補のすべて（項目一覧の上限を超えた分も。CLIの一覧に使う）。 */
export async function allDeclined(config: HubConfig, scope: string): Promise<DeclinedEntry[]> {
  const vault = new Vault(config), { readInputs } = await import('./capture.js');
  const listed = (await readNowItems(vault, scope))?.declined ?? [], known = new Set(listed.map(e => declineRef(e.input_id, e.text)));
  const rest = declinedEntries(withoutTaken(await readDeclineIndex(vault), await readInputs(config)), scope, new Map()).filter(e => !known.has(declineRef(e.input_id, e.text)));
  return [...listed, ...rest.map(({ gone: _gone, ...e }) => e)].sort((a, b) => b.id.localeCompare(a.id));
}

export interface CandidateDeclineRequest { action: CandidateDeclineAction; candidates: CandidateTarget[]; source: string; sourceEventId?: string }
export interface CandidateDeclineResult { action: CandidateDeclineAction; declineId: string; candidates: CandidateTarget[]; skipped: { project_id: string; item_key: string; cause: CandidateSkipCause }[]; deduped: boolean }
export const candidateTargetsSchema = z.array(candidateTargetSchema).min(1).max(CANDIDATE_DECLINES_MAX).refine(list => new Set(list.map(targetId)).size === list.length, '同じ候補を2回指定しています');
const requestSchema = z.object({ action: z.enum(candidateDeclineActions), candidates: candidateTargetsSchema, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional() }).strict();
function targetId(t: { project_id: string; item_key: string }): string { return `${t.project_id}\n${t.item_key}`; }
const ulid = monotonicFactory();

/** 今の一覧で、キーが指す行。項目一覧の行と、代表の行にまとめた行から探す。 */
function findCandidate(items: NowItems, scope: string, requested: string, key: string): { section: CandidateSection; text: string; input_id: string; key: string } | CandidateSkipCause {
  // 統合元のプロジェクトのキーで届いた依頼は、統合先の一覧の行を統合元のキーに直して比べる。
  const matches = (section: CandidateSection, own: string, inputId: string, text: string) => own === key || (requested !== scope && candidateKey(requested, section, inputId, text) === key);
  for (const p of items.proposals ?? []) if (matches('proposal', p.key, p.input_id, p.text)) return { section: 'proposal', text: p.text, input_id: p.input_id, key: p.key };
  for (const i of items.items) {
    if (!matches(i.section, i.key, i.input_id, i.text)) continue;
    if (i.action || (i.section === 'next' && scope !== UNASSIGNED_SCOPE)) return 'not-candidate';
    return i.resolution ? 'closed' : { section: i.section, text: i.text, input_id: i.input_id, key: i.key };
  }
  for (const f of items.folds ?? []) if (f.section !== 'policy' && f.input_id && matches(f.section, f.key, f.input_id, f.text)) return f.section === 'next' && scope !== UNASSIGNED_SCOPE ? 'not-candidate' : { section: f.section, text: f.text, input_id: f.input_id, key: f.key };
  return 'missing';
}

/**
 * AIの候補を断る（decline）・断った候補を戻す（restore）。候補ごとに確かめ、当てはまらないものは飛ばして結果に理由を示す。
 * どれも当てはまらなければ断る。既に断った候補をもう一度断っても害がないため受け付ける。
 * 1回の依頼を1つの記録にまとめて先に書き、一覧の作り直しの前に停止した場合は同じ受付IDの再送で作り直しだけを行う。
 */
export async function declineCandidates(config: HubConfig, request: CandidateDeclineRequest): Promise<CandidateDeclineResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  const { readProjects, mergeTargets } = await import('./projects.js'), { blockTargetsInUse } = await import('./item-blocks.js');
  return vault.withLock(async () => {
    const projects = await readProjects(config), targets = mergeTargets(projects), { records } = await readCandidateDeclines(vault), splits = await readMemoSplitState(vault);
    const result = (record: CandidateDecline, deduped: boolean): CandidateDeclineResult => ({
      action: record.action, declineId: record.id, deduped, skipped: record.skipped ?? [],
      candidates: record.items.filter(i => i.with === undefined).map(({ project_id, item_key }) => ({ project_id, item_key })),
    });
    // 同じ候補を前に別の置き場で断っていれば（断った後にメモがプロジェクトへ結び付いたなど）、その置き場の断った候補の一覧も変わる。
    const rebuild = async (items: readonly RecordItem[]) => {
      const refs = new Set(items.map(i => declineRef(i.input_id, i.text)));
      const scopes = [...items, ...records.flatMap(x => x.items.filter(i => refs.has(declineRef(i.input_id, i.text))))].map(i => targets.get(i.project_id) ?? i.project_id);
      await rebuildCandidatesLocked(config, vault, projects.map(p => p.id), new Set(scopes), new Set(items.flatMap(i => [i.input_id, ...splitSuccessors(splits, i.input_id)])));
    };
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        const recorded = result(previous, true), known = new Set([...recorded.candidates, ...recorded.skipped].map(targetId));
        if (previous.action !== r.action || known.size !== r.candidates.length || !r.candidates.every(t => known.has(targetId(t)))) throw new CandidateDeclineError({ code: 'candidate-decline-refused', cause: 'event-conflict' });
        await rebuild(previous.items);
        return recorded;
      }
    }
    const index = buildDeclineIndex(records, targets, splits);
    const lists = new Map<string, NowItems | undefined>(), inUse = await blockTargetsInUse(vault, projects.filter(p => !p.merged_into).map(p => p.id));
    const byKey = new Map<string, Map<string, DeclinedCandidate>>(), declinedByKey = (projectId: string) => {
      let map = byKey.get(projectId);
      if (!map) byKey.set(projectId, map = new Map([...index.active].reverse().flatMap(d => candidateSections.map(s => [candidateKey(projectId, s, d.input_id, d.text), d] as const))));
      return map;
    };
    const items: RecordItem[] = [], skipped: NonNullable<CandidateDecline['skipped']> = [];
    for (const t of r.candidates) {
      const scope = targets.get(t.project_id) ?? t.project_id, skip = (cause: CandidateSkipCause) => { skipped.push({ ...t, cause }); };
      if (scope !== UNASSIGNED_SCOPE && !projects.some(p => p.id === scope)) { skip('missing'); continue; }
      // 断った候補のキーは、欄が変わっていても（未定の行がプロジェクトの提案になったなど）同じ候補として引く。
      const declined = declinedByKey(t.project_id).get(t.item_key);
      if (declined) {
        items.push({ ...t, section: declined.section, text: declined.text, input_id: declined.input_id });
        // 代表の行と一緒に断った行も、一緒に戻す（もう一度断るときも、一緒に断ったままにする）。
        for (const m of index.active) if (m.id === declined.id && m.with === declined.item_key) items.push({ project_id: m.scope, item_key: m.item_key, section: m.section, text: m.text, input_id: m.input_id, with: t.item_key });
        continue;
      }
      if (r.action === 'restore') { skip('not-declined'); continue; }
      if (!lists.has(scope)) lists.set(scope, await readNowItems(vault, scope));
      const list = lists.get(scope), found = list ? findCandidate(list, scope, t.project_id, t.item_key) : 'missing';
      if (typeof found === 'string') { skip(found); continue; }
      if (inUse.has(found.key)) { skip('in-use'); continue; }
      items.push({ ...t, section: found.section, text: found.text, input_id: found.input_id });
      // 代表の行にまとめた行も一緒に断る（代表だけを断ると、まとめていた行が欄に戻って並ぶため）。確認済みの次の一手は断らない。
      for (const f of list!.folds ?? []) {
        if (f.into.key !== found.key || f.section === 'policy' || !f.input_id || (f.section === 'next' && scope !== UNASSIGNED_SCOPE) || inUse.has(f.key)) continue;
        items.push({ project_id: scope, item_key: f.key, section: f.section, text: f.text, input_id: f.input_id, with: t.item_key });
      }
    }
    if (!items.length) throw new CandidateDeclineError({ code: 'candidate-decline-refused', cause: skipped[0]!.cause });
    const record: CandidateDecline = {
      schema_version: 1, id: `CDC-${ulid()}`, action: r.action, items: items.slice(0, RECORD_ITEMS_MAX), ...(skipped.length ? { skipped } : {}),
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    candidateDeclineSchema.parse(record);
    if (!await vault.create(`${declineDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('候補を断った記録が競合しました');
    await rebuild(record.items);
    return result(record, false);
  });
}

/** 断った・戻した候補の置き場と、その元のメモを載せているプロジェクトの一覧を作り直す（Writerロック内）。 */
async function rebuildCandidatesLocked(config: HubConfig, vault: Vault, projectIds: string[], scopes: ReadonlySet<string>, inputIds: ReadonlySet<string>): Promise<void> {
  const { rebuildNowsForInputLocked, readReceipts } = await import('./views.js'), { readInputs } = await import('./capture.js');
  await rebuildNowsForInputLocked(vault, config, projectIds, [...inputIds], [...scopes], await readInputs(config), await readReceipts(config));
  const { ensureUnassignedItemsSince, rebuildUnassignedLocked } = await import('./unassigned-actions.js'), now = new Date();
  await rebuildUnassignedLocked(config, vault, now);
  // 未定の一覧は中身が変わったときだけ書く。アプリが反映を確かめられるよう、未定の候補を扱ったときは作成時刻を進める。
  if (scopes.has(UNASSIGNED_SCOPE)) await ensureUnassignedItemsSince(vault, now.toISOString(), now);
}
