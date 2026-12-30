import { z } from 'zod';
import { decodeTime, ulid } from 'ulid';
import { Vault } from './storage.js';
import { itemKeySchema, itemScopeSchema, itemSections, readNowItems, UNASSIGNED_SCOPE, type NowItem } from './item-resolutions.js';
import { assertNotMerged, mergeTargets, readProjects } from './projects.js';
import { lifecycleOf } from './project-status.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { findMention, inspectPeople, mentionExcerpt, personTerms, type Person } from './people.js';
import { keywordTermKey, keywordTerms } from './project-keyword-hints.js';
import { redactText, secretSettings } from './secrets.js';
import { withoutUndone } from './answer-undos.js';
import type { HubConfig, Project } from './types.js';
import { DAY_START_MAX, calendarDate, type DayRule, localDate } from './day-rule.js';

/**
 * 連絡待ちの「返事が来たかも」。連絡待ちの印は本人が外すまで残るので、返事が届いたらしいメモを、モデルを使わずに見つけて印を外すきっかけを出す。
 * - 連絡待ちの項目ごとに、頼んだ日より後（同じ日なら印を付けた後）に書いたメモ・作業要約（出来事の日付があればその日）から、
 *   相手の名前（相手が登録した人なら、その人の名前・呼び名のどれでもよい。登録していなければ相手の文字列そのもの、2文字以上）と、
 *   項目の本文の語（カタカナ3文字以上・英数字3文字以上・漢字2〜6文字の連なり。キーワードの候補と同じ拾い方。相手の名前を含む語は除く）の1つ以上が、
 *   どちらも本文に出るものを探す。項目の元のメモは対象外。候補は項目ごとに最も新しいメモ1件、全体で WAIT_REPLIES_MAX 件まで。
 * - 判定は文字列の一致だけなので外れることがある。自動では何も変えず、本人が「返事が来た（印を外す）」「返事が来て片付いた（完了）」「違う」を選ぶ。
 *   「違う」はそのメモについてだけ見送る記録（90_system/wait-reply-dismissals/）で、別のメモが来れば再び出す。
 * - 候補は読むたびに計算し、アプリが読む一覧（90_system/wait-replies.json）にだけ書く。相手の名前は、今までどおりNOWと整理用のモデルへ渡す資料には載せない。
 */
export const WAIT_REPLIES_MAX = 10;
/** 抜き書きの長さの目安（名前の前後。伏せ字を通す）。 */
export const WAIT_REPLY_EXCERPT_CHARS = 120;
export const waitRepliesPath = '90_system/wait-replies.json';
const dismissalDir = '90_system/wait-reply-dismissals';
const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);

const replySchema = z.object({
  project_id: itemScopeSchema, item_key: itemKeySchema, section: z.enum(itemSections), text: z.string(), since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  who: z.string().optional(), person_id: z.string().optional(),
  input_id: inputIdSchema, on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), excerpt: z.string(),
}).strict();
export const waitRepliesSchema = z.object({ schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }), max: z.number().int().positive(), replies: z.array(replySchema).max(WAIT_REPLIES_MAX) }).strict();
export type WaitReply = z.infer<typeof replySchema>;
export type WaitReplies = z.infer<typeof waitRepliesSchema>;

export const waitReplyDismissalIdSchema = z.string().regex(/^WREP-[0-9A-HJKMNP-TV-Z]{26}$/);
export const waitReplyDismissalSchema = z.object({
  schema_version: z.literal(1), id: waitReplyDismissalIdSchema, project_id: itemScopeSchema, item_key: itemKeySchema, input_id: inputIdSchema,
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type WaitReplyDismissal = z.infer<typeof waitReplyDismissalSchema>;

/** 「違う」の記録（取り消したものは除く。rawなら除かない）。読めない記録はproblemsに返し、ほかの記録で一覧を作る（HOMEとdoctorで示す）。 */
export async function readWaitReplyDismissals(vault: Vault, options: { raw?: boolean } = {}): Promise<{ records: WaitReplyDismissal[]; problems: string[] }> {
  const records: WaitReplyDismissal[] = [], problems: string[] = [];
  for (const path of await vault.files(dismissalDir)) {
    if (!/^90_system\/wait-reply-dismissals\/WREP-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = waitReplyDismissalSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== `${dismissalDir}/${record.id}.json`) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records: options.raw ? records : await withoutUndone(vault, records), problems };
}

/** 連絡待ちの項目（置き場ごと）。 */
export interface WaitingItem { scope: string; item: NowItem & { waiting: NonNullable<NowItem['waiting']> } }
export interface WaitReplySources { waiting: WaitingItem[]; effective: EffectiveInput[]; people: Person[]; dismissals: WaitReplyDismissal[] }

/** 相手の名前として探す語（比べる形）と、登録した人ならそのID。相手のない印・1文字の相手は探さない。 */
function counterpart(who: string | undefined, people: Person[]): { terms: string[]; personId?: string } | undefined {
  if (who === undefined) return undefined;
  const person = people.find(p => findMention(who, personTerms(p)));
  if (person) return { terms: personTerms(person), personId: person.id };
  const terms = personTerms({ name: who, aliases: [] });
  return terms.length && Array.from(terms[0]!).length >= 2 ? { terms } : undefined;
}

/** 印を付けた時刻（記録のIDのULIDの時刻）。読めなければ頼んだ日の終わりまでを同じ日に含めない（翌日から数える）。 */
function markedTime(id: string): number {
  try { return decodeTime(id.replace(/^WAIT-/, '')); } catch { return Number.POSITIVE_INFINITY; }
}
/**
 * 頼んだ日に付けた印なら、印を付けた時刻。頼んだ日をさかのぼって付けた印・読めない印はundefined。
 * 頼んだ日は付けたときの1日の区切りで決まっていて、区切りは後から変わるため、どの区切りで数えた日でも当日の印とみなす。
 */
function markedThatDay(id: string, since: string, rule: DayRule): number | undefined {
  const at = markedTime(id);
  if (!Number.isFinite(at)) return undefined;
  const iso = new Date(at).toISOString();
  return since === calendarDate(iso, rule.timezone) || since === localDate(iso, { ...rule, dayStartHour: DAY_START_MAX }) ? at : undefined;
}
/** 候補を計算する（書き込まない）。 */
export function buildWaitReplies(config: HubConfig, sources: WaitReplySources, now = new Date()): WaitReplies {
  const settings = secretSettings(config), dismissed = new Set(sources.dismissals.map(d => `${d.project_id}\n${d.item_key}\n${d.input_id}`));
  // メモと作業要約（訂正があれば最新の本文）。伏せ字を通してから探す。新しい順。
  const memos = sources.effective
    .filter(u => (u.chain.root.kind === 'memo' || u.chain.root.kind === 'work-summary') && Date.parse(u.chain.root.occurred_at) <= now.getTime())
    .map(u => ({ id: u.chain.root.id, at: Date.parse(u.chain.root.occurred_at), on: localDate(u.chain.root.occurred_at, config), text: redactText(u.chain.latest.text, settings).text }))
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const replies: (WaitReply & { at: number })[] = [];
  for (const { scope, item } of sources.waiting) {
    const who = counterpart(item.waiting.who, sources.people);
    if (!who) continue;
    // 項目の本文の語。見出し（「本人が追加: 」「提案・判断待ち: 」など）は項目の内容ではないので含めない。
    // 相手の名前を含む語・名前の一部は手がかりにしない（名前だけで当たってしまうため）。
    const personal = (key: string) => who.terms.some(t => t.includes(key) || key.includes(t));
    const words = [...keywordTerms(item.text).keys()].filter(k => !personal(k)).map(keywordTermKey);
    if (!words.length) continue;
    // 頼んだ日の翌日からは、日付だけで数える（印を付け直しても基準を動かさない）。
    // 頼んだ日に付けた印なら、その日のメモも、印を付けた時刻より後のものは数える（印を付ける前のメモを返事と読まない）。
    // 区切りを早い時刻に変えた後だけは、明け方に付けた印の直前のメモも出ることがある（前の日の分を明け方に付け直した印と見分けられず、返事を見落とさない方を選ぶ）。
    const markedAt = markedThatDay(item.waiting.id, item.waiting.since, config);
    const found = memos.find(m => m.id !== item.input_id && (m.on > item.waiting.since || (markedAt !== undefined && m.at > markedAt))
      && !dismissed.has(`${scope}\n${item.key}\n${m.id}`) && findMention(m.text, who.terms) !== undefined && findMention(m.text, words) !== undefined);
    if (!found) continue;
    const excerpt = Array.from(mentionExcerpt(found.text, findMention(found.text, who.terms)!)).slice(0, WAIT_REPLY_EXCERPT_CHARS).join('');
    replies.push({
      project_id: scope, item_key: item.key, section: item.section, text: `${item.label}${item.text}`, since: item.waiting.since,
      ...(item.waiting.who !== undefined ? { who: item.waiting.who } : {}), ...(who.personId !== undefined ? { person_id: who.personId } : {}),
      input_id: found.id, on: found.on, excerpt, at: found.at,
    });
  }
  // 返事らしいメモの新しい順（同じなら置き場・キーの順）。
  const listed = replies.sort((a, b) => b.at - a.at || a.project_id.localeCompare(b.project_id) || a.item_key.localeCompare(b.item_key)).slice(0, WAIT_REPLIES_MAX).map(({ at: _at, ...r }) => r);
  return { schema_version: 1, generated_at: now.toISOString(), max: WAIT_REPLIES_MAX, replies: listed };
}

/**
 * 連絡待ちの項目を集める。進行中で統合していないプロジェクトの項目一覧と、プロジェクト未定の一覧から、片付いていない・「いつかやる」でない・
 * AIに任せていない・頼まれたことでない連絡待ちの項目（HOMEの「連絡待ち」の欄に出る項目と同じ）。読めない一覧は飛ばす。
 */
export async function waitingItems(vault: Vault, projects: Project[]): Promise<WaitingItem[]> {
  const merged = mergeTargets(projects), out: WaitingItem[] = [];
  const scopes = [...projects.filter(p => !merged.has(p.id) && lifecycleOf(p) === 'active').map(p => p.id), UNASSIGNED_SCOPE];
  for (const scope of scopes) {
    let items: NowItem[] = [];
    try { items = (await readNowItems(vault, scope))?.items ?? []; } catch { continue; }
    for (const item of items) if (item.resolution === null && item.waiting && !item.someday && !item.delegation && !item.promise) out.push({ scope, item: item as WaitingItem['item'] });
  }
  return out;
}

/** 一覧を読む。ない・読めなければundefined。 */
export async function readWaitReplies(vault: Vault): Promise<WaitReplies | undefined> {
  const raw = await vault.read(waitRepliesPath);
  if (raw === undefined) return undefined;
  try { return waitRepliesSchema.parse(JSON.parse(raw)); } catch { return undefined; }
}

/**
 * Writerロックを持つ呼び出し元から使う。候補の一覧を書く（内容が変わったときだけ。候補がなくても空の一覧を書き、端末が対応した本体だと分かるようにする）。
 * 「違う」の記録に読めないものがあれば、読めたものだけで作り、problemsに返す。
 */
export async function rebuildWaitRepliesLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[]; effective?: EffectiveInput[] } = {}): Promise<{ replies: WaitReplies; problems: string[] }> {
  const replies = await computeWaitReplies(config, vault, now, inputs), old = await readWaitReplies(vault);
  if (old && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...replies.replies, generated_at: '' })) return { replies: old, problems: replies.problems };
  await vault.write(waitRepliesPath, JSON.stringify(replies.replies, null, 2) + '\n');
  return replies;
}
/** 候補を計算する（書き込まない。今日の見通し用）。 */
export async function computeWaitReplies(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[]; effective?: EffectiveInput[]; /** この置き場の項目だけ（今日の見通しの絞り込み。上限の件数は絞った後に数える）。 */ scope?: string } = {}): Promise<{ replies: WaitReplies; problems: string[] }> {
  const projects = inputs.projects ?? await readProjects(config), effective = inputs.effective ?? await readEffectiveInputs(config);
  const people = (await inspectPeople(vault)).people, { records, problems } = await readWaitReplyDismissals(vault);
  const waiting = (await waitingItems(vault, projects)).filter(w => inputs.scope === undefined || w.scope === inputs.scope);
  return { replies: buildWaitReplies(config, { waiting, effective, people, dismissals: records }, now), problems };
}

export interface WaitReplyDismissRequest { projectId: string; itemKey: string; inputId: string; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface WaitReplyDismissResult { projectId: string; itemKey: string; inputId: string; dismissalId: string; deduped: boolean }
const requestSchema = z.object({ projectId: itemScopeSchema, itemKey: itemKeySchema, inputId: inputIdSchema, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional() }).strict();

/**
 * 本人が「違う」と選んだ候補（項目と根拠のメモの組）を記録し、一覧を作り直す。今の候補に無い組でも記録する（候補が先に消えていても害がなく、次から出さないため）。
 * 同じ組が既にあれば記録を増やさずに受け付ける。印は変えない（印を外す・完了は今までの依頼を使う）。
 */
export async function dismissWaitReply(config: HubConfig, request: WaitReplyDismissRequest): Promise<WaitReplyDismissResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    // 置き場は、プロジェクト未定か、統合していないプロジェクトだけ（存在しない・統合済みの置き場への記録を残さない）。
    if (r.projectId !== UNASSIGNED_SCOPE) {
      const projects = await readProjects(config), project = projects.find(p => p.id === r.projectId);
      if (!project) throw new Error('プロジェクトが見つかりません');
      assertNotMerged(projects, project.id);
    }
    const { records } = await readWaitReplyDismissals(vault, { raw: true });
    const result = (id: string, deduped: boolean): WaitReplyDismissResult => ({ projectId: r.projectId, itemKey: r.itemKey, inputId: r.inputId, dismissalId: id, deduped });
    // 一覧の作り直しは記録の後の手間で、失敗しても記録は残る（次のHOMEの作成で作り直す）。
    const rebuild = async () => { try { await rebuildWaitRepliesLocked(config, vault, r.now ?? new Date()); } catch { /* HOMEの作成で作り直し、失敗はそこで示す */ } };
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || previous.item_key !== r.itemKey || previous.input_id !== r.inputId) throw new Error('同じ受付IDで別の「違う」が記録されています');
        await rebuild();
        return result(previous.id, true);
      }
    }
    const same = (await withoutUndone(vault, records)).find(x => x.project_id === r.projectId && x.item_key === r.itemKey && x.input_id === r.inputId);
    if (same) { await rebuild(); return result(same.id, true); }
    const record: WaitReplyDismissal = { schema_version: 1, id: `WREP-${ulid()}`, project_id: r.projectId, item_key: r.itemKey, input_id: r.inputId, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(`${dismissalDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('「違う」の記録が競合しました');
    await rebuild();
    return result(record.id, false);
  });
}
