import { readHandoff, sharedDecisions } from './work/handoff.js';
import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { assertNotMerged, mergeTargets, projectIdSchema, readProjects, resolveProject } from './projects.js';
import { lifecycleOf } from './project-status.js';
import { ItemTargetError, activeResolutions, itemKeySchema, readItemResolutions, readNowItems, type ItemResolution, type NowItem } from './item-resolutions.js';
import { scheduleDateSchema } from './item-schedules.js';
import { DECIDED_CHARS, DECISION_REASON_CHARS, OPTION_LABEL_CHARS, decisionsByResolution, readItemOptions, type ItemOptionsRecord } from './item-options.js';
import { DECISION_CHECK_NOTE_CHARS, decisionCheckOutcomeLabels, elapsedLabel, latestDecisionChecks, readDecisionChecks, type DecisionCheckRecord } from './item-decision-checks.js';
import { ideaGrams } from './idea-links.js';
import { clipText } from './markdown-text.js';
import { redactText, secretSettings } from './secrets.js';
import type { HubConfig, Project } from './types.js';
import { type DayRule, localDate, todayIn } from './day-rule.js';

/**
 * 決めたことの一覧と、同じ問いの蒸し返しの検出。モデルは使わず、今ある記録（完了・解決の報告・選択肢から決めた記録・答え合わせ）から組み立てる。
 * - 一覧に入れるのは、選択肢から決めた未解決と、本人が決めたことを書いて解決にした未解決と、答え合わせの日を付けて解決にした未解決。ふつうに解決にしただけのものは件数と直近の数件だけを持ち、
 *   本人が「決めたことに入れる」を選ぶと加わる（外すこともできる）。
 * - 今の未解決が、同じプロジェクトの前に決めた問いとよく似ていれば「前に決めています」として示す。自動では何も変えず、本人が
 *   「前の結論のまま」（今までの解決の報告。考え直すとした後なら、先にkeepで取り消す）・「考え直す」・「別の問い」を選ぶ。
 * - 「考え直す」とした問いや、未解決に戻した問いを決め直すと、前の結論には決め直した日が付き、一覧では今の結論だけを前に出す。
 * - 足す記録（90_system/decision-marks/DMK-*.json）は、一覧へ入れる・外すと、似た問いへの返事だけ。一覧は90_system/decisions.jsonに派生物として書き、アプリが読む。
 * - 決めた理由は本人のメモにあたる。NOWと整理用のモデルへ渡す資料には載せず、MCPでは設定includePersonalNotesに従う。
 */
export const decisionsPath = '90_system/decisions.json';
/** 別のAIが作業の前に読む資料（resume・context）に載せる、直近の決めたことの件数。 */
export const DECISIONS_RECENT = 5;
/** 一覧のファイルにプロジェクトごとに載せる件数の上限（新しい順。残りは件数だけ示し、CLIで読む）。 */
export const DECISIONS_LISTED_MAX = 100;
/** ふつうに解決にした未解決のうち、「決めたことに入れる」の候補として載せる件数。 */
export const PLAIN_RESOLVED_LISTED = 20;
/** この値以上を同じ問いとみなす（{@link questionCore}の文字bi-gramのDice係数）。架空の問いの組で決め、迷う組は出さない側に寄せている。 */
export const REPEAT_SIMILARITY_THRESHOLD = 0.55;
/** 比べるのに短すぎる問い（bi-gramの数）。短い問いは、残した部分がまったく同じときだけ似ているとする。 */
const REPEAT_MIN_GRAMS = 4;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const decisionResolutionIdSchema = z.string().regex(/^RES-[0-9A-HJKMNP-TV-Z]{26}$/);
export const decisionMarkIdSchema = z.string().regex(/^DMK-[0-9A-HJKMNP-TV-Z]{26}$/);
/** include: 決めたことに入れる / exclude: 一覧から外す / revisit: 似た未解決で考え直す / different: 似た未解決は別の問い / keep: 考え直すのをやめる（前の結論のまま）。 */
export const decisionMarkActions = ['include', 'exclude', 'revisit', 'different', 'keep'] as const;
export type DecisionMarkAction = typeof decisionMarkActions[number];
export const decisionMarkActionSchema = z.enum(decisionMarkActions);
/** 似た未解決への返事か（項目を指定する操作）。 */
export const decisionMarkNeedsItem = (action: DecisionMarkAction): boolean => action === 'revisit' || action === 'different' || action === 'keep';

/**
 * 1件の記録。resolutionは決めた解決の記録ID。似た未解決への返事では、その未解決のキーと本文を残す
 * （新しい作業要約が届いて項目のキーが変わっても、同じ本文なら同じ返事を使うため、照合は本文で行う）。
 */
export const decisionMarkSchema = z.object({
  schema_version: z.literal(1), id: decisionMarkIdSchema, project_id: projectIdSchema, resolution: decisionResolutionIdSchema, action: decisionMarkActionSchema,
  item_key: digest.optional(), text: z.string().max(4000).optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict().refine(r => decisionMarkNeedsItem(r.action) ? r.item_key !== undefined && r.text !== undefined : r.item_key === undefined && r.text === undefined, '似た未解決への返事だけが項目を持ちます');
export type DecisionMark = z.infer<typeof decisionMarkSchema>;
export const decisionMarkDir = '90_system/decision-marks';
export const decisionMarkPath = (id: string) => `${decisionMarkDir}/${id}.json`;

/** 断った理由。missing: 決めた記録（未解決を解決にした報告）が見つからない / reopened: その解決は、もう未解決に戻している。 */
export const decisionMarkRefusalCauses = ['missing', 'reopened'] as const;
export type DecisionMarkReason = { code: 'decision-mark-refused'; cause: typeof decisionMarkRefusalCauses[number] };
export function decisionMarkMessage(reason: DecisionMarkReason): string {
  switch (reason.cause) {
    case 'missing': return 'この未解決を解決にした記録が見つかりません。同期して決めたことの一覧を確かめてください。';
    case 'reopened': return 'この項目は未解決に戻しています。もう一度解決にしてから、決めたことに入れてください。';
  }
}
export class DecisionMarkError extends Error {
  constructor(readonly reason: DecisionMarkReason) { super(decisionMarkMessage(reason)); this.name = 'DecisionMarkError'; }
}

/** 記録と、読めなかった記録のパス。不正な記録があってもHOMEの生成は止めず、HOMEとdoctorで示す。 */
export async function readDecisionMarks(vault: Vault): Promise<{ records: DecisionMark[]; problems: string[] }> {
  const records: DecisionMark[] = [], problems: string[] = [];
  for (const path of await vault.files(decisionMarkDir)) {
    if (!/^90_system\/decision-marks\/DMK-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = decisionMarkSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== decisionMarkPath(record.id)) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}

// ---- 似た問い ----

/** 「決まっていない」「どうするか」のような、どの問いにも付く言い回し。残すと、話の違う問いどうしが似てしまう。長いものから順に外す。 */
const BOILERPLATE = [
  /(?:が|は|を|も)?(?:まだ)?(?:決まって|決めて|決めきれて|決めかねて|固まって|定まって|きまって)(?:い)?(?:ない|ません|なかった|る)/gu,
  /(?:が|は|を)?(?:まだ)?(?:未定|未決定|未決|未解決|未確定|保留|検討中|要検討|要確認|確認中|不明)/gu,
  /(?:を|は|が)?(?:どう|どのように|いつ|どれ|どちら|どっち|どこ|何|誰)(?:に|で|を|が)?(?:する|した|すれば|すべき|しよう|なる|選ぶ|使う)?(?:べき|か)?/gu,
  /(?:を|は|が|の)?(?:決める|決定する|決定|選ぶ|選定する|選定|検討する|検討|相談する|相談|判断する|判断|確認する|確認)(?:必要|こと)?(?:が|は)?(?:ある)?/gu,
  /(?:で|が|も)?(?:よい|良い|いい)(?:の)?(?:か)?(?:どうか)?/gu,
  /(?:に)?ついて/gu, /(?:か)?どうか/gu, /(?:べき|必要)(?:が)?(?:ある)?(?:か)?/gu, /(?:です|ます|でしょう)?か$/gu, /(?:が|は|を|の|に|で|と|も)$/gu,
];
/** 問いから、どの問いにも付く言い回しと記号を除いた、比べるための形。何も残らなければ元の本文を使う。 */
export function questionCore(text: string): string {
  const base = text.normalize('NFKC').toLocaleLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[?!？！。、.,]+/gu, ' ').trim();
  let core = base;
  for (const pattern of BOILERPLATE) core = core.replace(pattern, ' ').trim();
  const letters = core.replace(/[^\p{L}\p{N}]+/gu, '');
  return letters || base.replace(/[^\p{L}\p{N}]+/gu, '');
}
/** 数字・英字の語（「2章」の2、「Android版」のandroid）。 */
const tokens = (core: string, pattern: RegExp) => new Set(core.match(pattern) ?? []);
const disjoint = (a: ReadonlySet<string>, b: ReadonlySet<string>) => ![...a].some(x => b.has(x));
/**
 * 言葉は重なるが、別のことを聞いている組か。
 * - 数字が違う（「1章の締切」と「2章の締切」）、どちらにも英字の語があって1つも重ならない（「Android版」と「Mac版」）。
 * - 「AのX」と「AのY」のように、最後の「の」の後に共通の字がない（「打ち合わせの場所」と「打ち合わせの議題」）。
 * - どちらも漢字2字以上の語で終わり、最後の2字に共通の字がない（「印刷部数」と「印刷業者」）。
 * - 前後が同じで、間の語だけが違う（「料金を上げる」と「料金を下げる」、「英語にする」と「日本語にする」）。
 * - 片方の後ろに語が続く（「会場の予約」と「会場の予約日」）。
 */
function asksAnother(a: string, b: string): boolean {
  const x = tokens(a, /\p{N}+/gu), y = tokens(b, /\p{N}+/gu);
  if (x.size !== y.size || [...x].some(n => !y.has(n))) return true;
  const p = tokens(a, /[a-z]{2,}/g), q = tokens(b, /[a-z]{2,}/g);
  if (p.size && q.size && disjoint(p, q)) return true;
  const m = /\p{Script=Han}{2}$/u.exec(a), n = /\p{Script=Han}{2}$/u.exec(b);
  if (m && n && disjoint(new Set(m[0]), new Set(n[0]))) return true;
  const left = [...a], right = [...b], short = Math.min(left.length, right.length);
  let head = 0, tail = 0;
  while (head < short && left[head] === right[head]) head++;
  while (tail < short - head && left[left.length - 1 - tail] === right[right.length - 1 - tail]) tail++;
  const between = [left, right].map(s => s.slice(head, s.length - tail).join('')) as [string, string], word = /[\p{Script=Han}\p{Script=Katakana}a-z]/u;
  if (head > 0 && (tail > 0 ? between.every(s => word.test(s)) && disjoint(new Set(between[0]), new Set(between[1])) : between.some(s => !s) && between.some(s => word.test(s)))) return true;
  const i = a.lastIndexOf('の'), j = b.lastIndexOf('の');
  return i >= 0 && j >= 0 && disjoint(new Set(a.slice(i + 1)), new Set(b.slice(j + 1)));
}
/** 2つの問いの似ている度合い（0〜1）。比べる形がまったく同じなら1、別のことを聞いている組と、同じでない短い問いは0。 */
export function questionSimilarity(a: string, b: string): number {
  const x = questionCore(a), y = questionCore(b);
  if (Array.from(x).length < 2 || Array.from(y).length < 2) return 0;
  if (x === y) return 1;
  if (asksAnother(x, y)) return 0;
  const p = ideaGrams(x), q = ideaGrams(y);
  if (p.size < REPEAT_MIN_GRAMS || q.size < REPEAT_MIN_GRAMS) return 0;
  let shared = 0;
  for (const g of p) if (q.has(g)) shared++;
  return 2 * shared / (p.size + q.size);
}

// ---- 一覧 ----

const checkSchema = z.object({
  /** waiting: まだ答えていない（「まだ分からない」で延ばしたものを含む） / good: よかった / bad: まずかった。 */ state: z.enum(['waiting', 'good', 'bad']),
  check_on: scheduleDateSchema, note: z.string().max(DECISION_CHECK_NOTE_CHARS).optional(), answered_on: scheduleDateSchema.optional(),
}).strict();
/** 決めたこと1件。questionは解決した未解決の本文。chosen・reason・passed（見送った案の名前）は、選択肢から決めたか、本人が決めたことを書いたときだけ（書いたときのchosenは書いた文で、選択肢の名前より長いことがある）。redecidedは、後で決め直した結論とその日。 */
const decisionEntrySchema = z.object({
  resolution_id: decisionResolutionIdSchema, project_id: projectIdSchema, item_key: digest, input_id: z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/), question: z.string().max(4000), decided_on: scheduleDateSchema,
  chosen: z.string().max(DECIDED_CHARS).optional(), reason: z.string().max(DECISION_REASON_CHARS).optional(), passed: z.array(z.string().max(OPTION_LABEL_CHARS)).optional(),
  check: checkSchema.optional(), redecided: z.object({ resolution_id: decisionResolutionIdSchema, on: scheduleDateSchema }).strict().optional(),
}).strict();
export type DecisionEntry = z.infer<typeof decisionEntrySchema>;
const plainSchema = z.object({ resolution_id: decisionResolutionIdSchema, item_key: digest, question: z.string().max(4000), decided_on: scheduleDateSchema }).strict();
/** 前に決めた問いと似ている、今の未解決。stateはnew（まだ返事をしていない）かrevisiting（本人が「考え直す」とした）。 */
const repeatSchema = z.object({ project_id: projectIdSchema, item_key: digest, state: z.enum(['new', 'revisiting']), decision: decisionEntrySchema }).strict();
export type DecisionRepeat = z.infer<typeof repeatSchema>;
export const decisionsSchema = z.object({
  schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }),
  projects: z.array(z.object({
    project_id: projectIdSchema,
    /** 今の結論（決め直していないもの）の件数と、決め直した前の結論の件数。 */ total: z.number().int().nonnegative(), redecided_total: z.number().int().nonnegative(),
    /** 今の結論を新しい順に並べ、その後ろに決め直した前の結論を新しい順に並べる（上限まで）。 */ decisions: z.array(decisionEntrySchema).max(DECISIONS_LISTED_MAX),
    /** ふつうに解決にしただけの未解決の件数と、直近の数件（「決めたことに入れる」の候補）。 */ plain_total: z.number().int().nonnegative(), plain: z.array(plainSchema).max(PLAIN_RESOLVED_LISTED),
  }).strict()),
  repeats: z.array(repeatSchema),
}).strict();
export type Decisions = z.infer<typeof decisionsSchema>;

export interface DecisionSources { resolutions: readonly ItemResolution[]; options: readonly ItemOptionsRecord[]; checks: readonly DecisionCheckRecord[]; marks: readonly DecisionMark[]; /** 1日の区切り（決めた日を数える）。 */ day: DayRule }
export interface ProjectDecisions { current: DecisionEntry[]; redecided: DecisionEntry[]; plain: z.infer<typeof plainSchema>[] }

const sameText = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
/** 返事は、決めた問いと似た未解決の、本文どうしの組に効かせる（前の問いを決め直して解決の記録が変わっても、返事を使い続ける）。 */
const pairKey = (question: string, text: string) => `${sameText(question)}\n${sameText(text)}`;
type QuestionOf = (resolution: string) => string | undefined;
export const questionOf = (resolutions: readonly Pick<ItemResolution, 'id' | 'text'>[]): QuestionOf => { const byId = new Map(resolutions.map(r => [r.id, r.text])); return id => byId.get(id); };
/** 似た未解決への返事のうち、組ごとの最後のもの。 */
function latestReplies(marks: readonly DecisionMark[], question: QuestionOf): Map<string, DecisionMark> {
  const latest = new Map<string, DecisionMark>();
  for (const m of marks) { const asked = question(m.resolution); if (m.text !== undefined && asked !== undefined) latest.set(pairKey(asked, m.text), m); }
  return latest;
}

/** プロジェクトごとの決めたこと（新しい順）。記録は統合先に読み替えたものを渡す（marksは記録のまま。解決の記録IDで結ぶ）。 */
export function collectDecisions({ resolutions, options, checks, marks, day }: DecisionSources): Map<string, ProjectDecisions> {
  const chosen = decisionsByResolution(options, resolutions), checked = latestDecisionChecks(checks), live = new Set([...activeResolutions([...resolutions]).values()].map(r => r.id));
  const listed = new Map<string, boolean>();
  for (const m of marks) if (m.action === 'include' || m.action === 'exclude') listed.set(m.resolution, m.action === 'include');
  // 「考え直す」は、その後の最初の解決1回だけに効く（同じ本文の未解決がまた出て、ふつうに解決にしただけなら決め直しではない）。
  const revisits = [...latestReplies(marks, questionOf(resolutions)).values()].filter(m => m.action === 'revisit'), used = new Set<string>();
  const on = (at: string) => localDate(at, day);
  const result = new Map<string, ProjectDecisions>(), decided = new Map<string, ItemResolution>(), redecided = new Map<string, ItemResolution>(), latestByKey = new Map<string, string>();
  const replace = (id: string, by: ItemResolution) => { if (!redecided.has(id)) redecided.set(id, by); };
  const resolved = [...resolutions].filter(r => r.action === 'resolve' && r.section === 'open').sort((a, b) => a.id.localeCompare(b.id));
  for (const r of resolved) {
    // 前の結論: 同じ項目を未解決に戻す前の結論と、「考え直す」とした似た問いの結論。決め直した解決は、選択肢を使わなくても決めたことに入れる。
    const answered = revisits.filter(m => !used.has(m.id) && m.id.slice(4) < r.id.slice(4) && sameText(m.text!) === sameText(r.text) && decided.get(m.resolution)?.project_id === r.project_id);
    for (const m of answered) used.add(m.id);
    const before = [latestByKey.get(`${r.project_id}\n${r.item_key}`), ...answered.map(m => m.resolution)]
      .filter((id): id is string => id !== undefined && id !== r.id && decided.get(id)?.project_id === r.project_id);
    if (!(listed.get(r.id) ?? (chosen.has(r.id) || checked.has(r.id) || before.length > 0))) {
      // 本人が一覧から外した解決も、前の結論を置き換えたことは変わらない。
      if (listed.get(r.id) === false && live.has(r.id)) for (const id of before) replace(id, r);
      continue;
    }
    decided.set(r.id, r); latestByKey.set(`${r.project_id}\n${r.item_key}`, r.id);
    // 未解決に戻したままの解決は、前の結論を置き換えない。
    if (live.has(r.id) || resolved.some(x => x.id > r.id && x.project_id === r.project_id && x.item_key === r.item_key)) for (const id of before) replace(id, r);
  }
  const of = (project: string) => { let p = result.get(project); if (!p) result.set(project, p = { current: [], redecided: [], plain: [] }); return p; };
  for (const r of [...resolved].reverse()) {
    const decision = chosen.get(r.id), check = checked.get(r.id), later = redecided.get(r.id);
    if (!decided.has(r.id)) { if (live.has(r.id)) of(r.project_id).plain.push({ resolution_id: r.id, item_key: r.item_key, question: r.text, decided_on: on(r.created_at) }); continue; }
    // 未解決に戻して、まだ決め直していないものは、決めたことではない（項目として未解決の欄にある）。
    if (!later && !live.has(r.id)) continue;
    const answered = check && (check.outcome === 'good' || check.outcome === 'bad') ? check.outcome : undefined;
    const entry: DecisionEntry = {
      resolution_id: r.id, project_id: r.project_id, item_key: r.item_key, input_id: r.input_id, question: r.text, decided_on: on(r.created_at),
      ...(decision ? { chosen: decision.chosen.label, ...(decision.reason !== undefined ? { reason: decision.reason } : {}), ...(decision.others.length ? { passed: decision.others.map(o => o.label) } : {}) } : {}),
      ...(check ? { check: { state: answered ?? 'waiting', check_on: check.check_on, ...(check.note !== undefined ? { note: check.note } : {}), ...(answered ? { answered_on: on(check.created_at) } : {}) } } : {}),
      ...(later ? { redecided: { resolution_id: later.id, on: on(later.created_at) } } : {}),
    };
    of(r.project_id)[later ? 'redecided' : 'current'].push(entry);
  }
  return result;
}

/**
 * 今の未解決のうち、同じプロジェクトの前に決めた問いとよく似ているもの。最も似ている結論を1つだけ付ける（同じなら新しい結論）。
 * 本人が「別の問い」とした組は出さず、「考え直す」とした組はrevisitingとして出す。
 */
export function findRepeats(projectId: string, items: readonly Pick<NowItem, 'key' | 'section' | 'text' | 'resolution' | 'someday'>[], decisions: readonly DecisionEntry[], marks: readonly DecisionMark[], question: QuestionOf = questionOf(decisions.map(d => ({ id: d.resolution_id, text: d.question })))): DecisionRepeat[] {
  const replies = latestReplies(marks, question), out: DecisionRepeat[] = [];
  for (const item of items) {
    if (item.section !== 'open' || item.resolution !== null || item.someday) continue;
    let best: { decision: DecisionEntry; score: number; state: DecisionRepeat['state'] } | undefined;
    for (const decision of decisions) {
      if (decision.item_key === item.key) continue;
      const reply = replies.get(pairKey(decision.question, item.text))?.action;
      if (reply === 'different') continue;
      // 「考え直す」とした組は、ほかの似た結論より先に示す。
      const score = reply === 'revisit' ? 2 : questionSimilarity(item.text, decision.question);
      if (score >= REPEAT_SIMILARITY_THRESHOLD && score > (best?.score ?? 0)) best = { decision, score, state: reply === 'revisit' ? 'revisiting' : 'new' };
    }
    if (best) out.push({ project_id: projectId, item_key: item.key, state: best.state, decision: best.decision });
  }
  return out;
}

async function readSources(config: DayRule, vault: Vault): Promise<{ sources: DecisionSources; problems: string[] }> {
  const options = await readItemOptions(vault), checks = await readDecisionChecks(vault), marks = await readDecisionMarks(vault);
  return { sources: { resolutions: await readItemResolutions(vault), options: options.records, checks: checks.records, marks: marks.records, day: config }, problems: marks.problems };
}
/** 1つのプロジェクトの決めたこと（書き込まない。CLI・MCP・resume用）。統合済みのプロジェクトは統合先のIDで渡す。 */
export async function readProjectDecisions(config: HubConfig, vault: Vault, projectId: string): Promise<ProjectDecisions & { repeats: DecisionRepeat[] }> {
  const { sources } = await readSources(config, vault), found = collectDecisions(sources).get(projectId) ?? { current: [], redecided: [], plain: [] };
  // 似た問いは、進行中のプロジェクトだけで示す（buildDecisionsと同じ）。
  const project = found.current.length ? (await readProjects(config)).find(p => p.id === projectId) : undefined;
  return { ...found, repeats: project && lifecycleOf(project) === 'active' ? findRepeats(projectId, (await readNowItems(vault, projectId))?.items ?? [], found.current, sources.marks, questionOf(sources.resolutions)) : [] };
}

/** 一覧を組み立てる（書き込まない）。似た問いは、進行中で統合していないプロジェクトの未解決だけを探す。 */
export async function buildDecisions(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[] } = {}): Promise<{ decisions: Decisions; problems: string[] }> {
  const projects = inputs.projects ?? await readProjects(config), merged = mergeTargets(projects), { sources, problems } = await readSources(config, vault), all = collectDecisions(sources);
  const listed: Decisions['projects'] = [], repeats: DecisionRepeat[] = [];
  for (const p of [...projects].sort((a, b) => a.id.localeCompare(b.id))) {
    const found = all.get(p.id);
    if (merged.has(p.id) || !found) continue;
    listed.push({ project_id: p.id, total: found.current.length, redecided_total: found.redecided.length, decisions: [...found.current, ...found.redecided].slice(0, DECISIONS_LISTED_MAX), plain_total: found.plain.length, plain: found.plain.slice(0, PLAIN_RESOLVED_LISTED) });
    if (lifecycleOf(p) !== 'active' || !found.current.length) continue;
    let items: NowItem[] = [];
    try { items = (await readNowItems(vault, p.id))?.items ?? []; } catch { continue; /* 読めない一覧はHOMEの「失敗と競合」で示す。 */ }
    repeats.push(...findRepeats(p.id, items, found.current, sources.marks, questionOf(sources.resolutions)));
  }
  return { decisions: { schema_version: 1, generated_at: now.toISOString(), projects: listed, repeats }, problems };
}
/**
 * Writerロックを持つ呼び出し元から使う。一覧を書く（内容が変わったときだけ。決めたことがなくても空の一覧を書き、端末が対応した本体だと分かるようにする）。
 */
export async function rebuildDecisionsLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[] } = {}): Promise<{ decisions: Decisions; problems: string[] }> {
  const built = await buildDecisions(config, vault, now, inputs), raw = await vault.read(decisionsPath);
  let same = false;
  if (raw !== undefined) try { same = JSON.stringify({ ...decisionsSchema.parse(JSON.parse(raw)), generated_at: '' }) === JSON.stringify({ ...decisionsSchema.parse(built.decisions), generated_at: '' }); } catch { /* 読めない一覧は書き直す。 */ }
  if (!same) await vault.write(decisionsPath, JSON.stringify(decisionsSchema.parse(built.decisions), null, 2) + '\n');
  return built;
}

// ---- 表示 ----

/** 答え合わせの状態の表示（「答え合わせ: よかった（ひとこと）」）。 */
function checkText(check: NonNullable<DecisionEntry['check']>): string {
  if (check.state === 'waiting') return `答え合わせは${check.check_on}`;
  return `答え合わせ: ${decisionCheckOutcomeLabels[check.state]}${check.note ? `（${check.note}）` : ''}`;
}
/** 記録に残る秘密情報らしい文字列を伏せる。表示のために本文を切ると伏せられなくなることがあるので、切る前に使う。 */
export function hideDecision(config: Parameters<typeof secretSettings>[0], d: DecisionEntry): DecisionEntry {
  const settings = secretSettings(config), hide = (text: string) => redactText(text, settings).text;
  return { ...d, question: hide(d.question), ...(d.chosen !== undefined ? { chosen: hide(d.chosen) } : {}), ...(d.reason !== undefined ? { reason: hide(d.reason) } : {}), ...(d.passed ? { passed: d.passed.map(hide) } : {}), ...(d.check?.note !== undefined ? { check: { ...d.check, note: hide(d.check.note) } } : {}) };
}
/** 決めたこと1件の行。personalがfalseなら、問いと決めた日だけを示す（選んだ案・理由・見送った案・ひとことは本人のメモにあたるため）。 */
export function decisionText(d: DecisionEntry, personal: boolean): string {
  const lead = `${d.decided_on} ${clipText(d.question, 200, x => x)}`, later = d.redecided ? `（${d.redecided.on}に決め直した）` : '';
  if (!personal) return `${lead}${later || '（決めています）'}`;
  const passed = d.passed?.length ? `。見送った案: ${d.passed.join('・')}` : '';
  return `${lead} → ${d.chosen !== undefined ? `「${d.chosen}」${d.reason ? `（理由: ${d.reason}）` : ''}${passed}` : '解決にした'}${d.check ? `。${checkText(d.check)}` : ''}${later}`;
}
/** 似た未解決の行に添える文（「前に決めています: 「直接渡す」（2026-09-21・3か月前）」）。 */
export function repeatText(r: DecisionRepeat, today: string, personal: boolean): string {
  const d = r.decision, what = personal && d.chosen !== undefined ? `「${d.chosen}」` : `「${clipText(d.question, 60, x => x)}」を解決`;
  return `${r.state === 'revisiting' ? '考え直し中。前の結論' : '前に決めています'}: ${what}（${d.decided_on}・${elapsedLabel(d.decided_on, today)}前）`;
}
/**
 * 別のAIが作業の前に読む資料（resume・context）に添える「決めたこと」の欄。今の結論を新しい順に{@link DECISIONS_RECENT}件まで。なければ空。
 * 記録を読めないときは、欄にその旨だけを書く（現在地は返す）。
 */
export async function decisionsSection(config: HubConfig, vault: Vault, projectId: string, personal: boolean): Promise<string> {
  let found: Awaited<ReturnType<typeof readProjectDecisions>>;
  try { found = await readProjectDecisions(config, vault, projectId); } catch { return '\n# 決めたこと\n不明（決めたことの記録を読めません。doctorで確認してください）\n'; }
  if (!found.current.length) return '';
  const more = found.current.length > DECISIONS_RECENT ? `\n- ほか${found.current.length - DECISIONS_RECENT}件（\`ctx decisions ${projectId}\`かMCPのcontexthub_decisionsで読めます）` : '';
  const today = todayIn(config), items = found.repeats.length ? new Map((await readNowItems(vault, projectId))?.items.map(i => [i.key, i.text]) ?? []) : new Map<string, string>();
  const settings = secretSettings(config), recent = found.current.slice(0, DECISIONS_RECENT).map(d => hideDecision(config, d));
  const repeats = found.repeats.slice(0, DECISIONS_RECENT).map(r => `- 未解決「${clipText(redactText(items.get(r.item_key) ?? '', settings).text, 80, x => x)}」は、${repeatText({ ...r, decision: hideDecision(config, r.decision) }, today, personal)}`);
  return `\n# 決めたこと（直近${Math.min(found.current.length, DECISIONS_RECENT)}件）\n本人が決めた問いです。見送った案を勧め直すときや、同じ問いを考え直すときは、前の結論に触れてください。\n${recent.map(d => `- ${decisionText(d, personal)}`).join('\n')}${more}${repeats.length ? `\n\n前に決めた問いと似ている未解決:\n${repeats.join('\n')}` : ''}\n`;
}

/** プロジェクトの決めたことの一覧の文（MCPのcontexthub_decisions）。今の結論を新しい順に、その後ろに決め直した前の結論を並べる。 */
export async function decisionsReport(config: HubConfig, projectId: string, { personal, limit = 50, offset = 0 }: { personal: boolean; limit?: number; offset?: number }): Promise<string> {
  const handoff = await readHandoff(config);
  if (handoff) {
    if ('notice' in handoff) return handoff.notice;
    const project_id = resolveProject(await readProjects(config), projectId);
    return sharedDecisions(handoff.select({ project_id }), offset, limit);
  }
  const found = await readProjectDecisions(config, new Vault(config), projectId), all = [...found.current, ...found.redecided], shown = all.slice(offset, offset + limit), rest = all.length - offset - shown.length;
  const lines = [`# 決めたこと（今の結論${found.current.length}件・決め直した前の結論${found.redecided.length}件）`, ''];
  if (!all.length) lines.push('決めたことの記録はありません。選択肢から決めた・決めたことを書いた未解決と、答え合わせの日を付けて解決にした未解決が、ここに並びます。');
  else if (!shown.length) lines.push('この位置から後ろに記録はありません。');
  lines.push(...shown.map(d => `- ${decisionText(hideDecision(config, d), personal)}（${d.input_id}）`));
  if (rest > 0) lines.push('', `ほか${rest}件（offset: ${offset + shown.length} で続きを読めます）`);
  if (found.plain.length) lines.push('', `ほかに、ふつうに解決にした未解決が${found.plain.length}件あります。`);
  return lines.join('\n') + '\n';
}

// ---- 本人の操作 ----

export interface DecisionMarkRequest { projectId: string; resolutionId: string; action: DecisionMarkAction; /** 似た未解決の項目キー（revisit・different・keepのときだけ、必須）。 */ itemKey?: string; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface DecisionMarkResult { projectId: string; resolutionId: string; action: DecisionMarkAction; decisionMarkId: string; deduped: boolean }
const requestSchema = z.object({
  projectId: projectIdSchema, resolutionId: decisionResolutionIdSchema, action: decisionMarkActionSchema, itemKey: itemKeySchema.optional(),
  source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional(),
}).strict().refine(r => decisionMarkNeedsItem(r.action) === (r.itemKey !== undefined), '似た未解決への返事だけ、項目を指定します');

/**
 * 決めたことの一覧へ入れる・外す、または、似ている今の未解決に「考え直す」「別の問い」と返事をする。項目の状態・印・解決の記録は変えない。
 * 「前の結論のまま」は、似た未解決を解決にする今までの報告（setItemResolution）で行う。
 */
export async function setDecisionMark(config: HubConfig, request: DecisionMarkRequest): Promise<DecisionMarkResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const { records } = await readDecisionMarks(vault);
    const done = (id: string, deduped: boolean): DecisionMarkResult => ({ projectId: r.projectId, resolutionId: r.resolutionId, action: r.action, decisionMarkId: id, deduped });
    // 一覧の作り直しは記録の後の手間で、失敗しても記録は残る（次のHOMEの作成で作り直す）。
    const rebuild = async () => { try { await rebuildDecisionsLocked(config, vault, r.now ?? new Date()); } catch { /* HOMEの作成で作り直し、失敗はそこで示す。 */ } };
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.resolution !== r.resolutionId || previous.action !== r.action || previous.item_key !== r.itemKey) throw new Error('同じ受付IDで別の決めたことの操作が記録されています');
        await rebuild();
        return done(previous.id, true);
      }
    }
    const projects = await readProjects(config);
    if (!projects.some(p => p.id === r.projectId)) throw new Error('プロジェクトが見つかりません');
    assertNotMerged(projects, r.projectId);
    const resolutions = await readItemResolutions(vault), resolution = resolutions.find(x => x.id === r.resolutionId);
    if (!resolution || resolution.action !== 'resolve' || resolution.section !== 'open' || resolution.project_id !== r.projectId) throw new DecisionMarkError({ code: 'decision-mark-refused', cause: 'missing' });
    let item: NowItem | undefined;
    if (r.itemKey !== undefined) {
      item = (await readNowItems(vault, r.projectId))?.items.find(i => i.key === r.itemKey);
      if (!item || item.section !== 'open') throw new ItemTargetError({ code: 'item-missing' }, 'NOWに該当する未解決がありません。最新のNOWで確認してください');
      const closed = activeResolutions(resolutions, r.projectId).get(r.itemKey);
      // 「前の結論のまま」は、keepと解決の報告を続けて送る。受付はパス順なので、解決が先でもkeepを受け付け、決め直しとして残さない
      // （選択肢から決めた・決めたことを書いた解決は、本人が新しい結論を出しているので取り消さない）。
      const kept = r.action === 'keep' && closed?.action === 'resolve' && !decisionsByResolution((await readItemOptions(vault)).records, resolutions).has(closed.id);
      if (closed && !kept) throw new ItemTargetError({ code: 'item-closed', state: closed.action === 'exclude' ? 'excluded' : 'resolved' }, 'この項目は既に解決済みか、誤りとして外しています');
    } else if (r.action === 'include' && activeResolutions(resolutions, r.projectId).get(resolution.item_key)?.id !== resolution.id) throw new DecisionMarkError({ code: 'decision-mark-refused', cause: 'reopened' });
    // 別の端末や二度押しで同じ操作が重なったら、望んだ状態になっているので記録を増やさずに受け付ける。
    const latest = item ? latestReplies(records, questionOf(resolutions)).get(pairKey(resolution.text, item.text)) : records.filter(x => x.resolution === r.resolutionId && x.text === undefined).at(-1);
    // 考え直した後に決め直した問いへの「考え直す」は、前の結論への返事と別のものなので、解決の記録も比べる。
    if (latest?.action === r.action && (r.action !== 'revisit' || latest.resolution === r.resolutionId)) { await rebuild(); return done(latest.id, true); }
    const record: DecisionMark = {
      schema_version: 1, id: `DMK-${ulid()}`, project_id: r.projectId, resolution: r.resolutionId, action: r.action, ...(item ? { item_key: item.key, text: item.text } : {}),
      source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString(),
    };
    if (!await vault.create(decisionMarkPath(record.id), JSON.stringify(decisionMarkSchema.parse(record), null, 2) + '\n')) throw new Error('決めたことの記録が競合しました');
    await rebuild();
    return done(record.id, false);
  });
}
