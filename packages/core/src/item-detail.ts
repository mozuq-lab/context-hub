import { undoneBy } from './answer-undos.js';
import { readInputs } from './capture.js';
import { locatePrerequisite, prerequisiteLists, prerequisiteState, type PrerequisiteState } from './item-blocks.js';
import { itemEffortLabels, type ItemEffort } from './item-efforts.js';
import { activeResolutions, exclusionReasonLabels, exclusionReasonText, itemKey, readItemResolutions, readNowItems, UNASSIGNED_SCOPE, type ExclusionReason, type ItemResolution, type NowItem } from './item-resolutions.js';
import { dueFirmnessLabels, effectiveItemRecords, readItemOccurrences, repeatLabel, repeatOfListed, type ItemOccurrence, type ScheduleRepeat } from './item-schedules.js';
import { readItemRoundKeeps } from './item-rounds.js';
import { stepsLabel } from './item-steps.js';
import { questionSummary } from './item-questions.js';
import type { ItemQuestion } from './item-question-fields.js';
import { itemMarkKinds } from './item-mark-kinds.js';
import { decisionHowLabel, decisionLabel, decisionsByResolution, type ItemOptionsRecord } from './item-options.js';
import { DECISION_CHECK_RECENT, decidedText, decisionCheckOutcomeLabels, decisionCheckViews, readDecisionChecks, type DecisionCheckRecord } from './item-decision-checks.js';
import { mergedSources, readProjects } from './projects.js';
import { Vault } from './storage.js';
import { readCorrectionChains } from './corrections.js';
import { clipText } from './markdown-text.js';
import { redactText, secretSettings } from './secrets.js';
import { workedStateLabels, type WorkedState } from './worked-items.js';
import type { HubConfig } from './types.js';

/** 項目の詳細に添える、項目についてのメモの抜粋の文字数。 */
export const ITEM_NOTE_EXCERPT_CHARS = 200;
/** 経緯に並べる記録の種類。originは項目が出てきた元のメモ（本人が足した行動はその依頼）。 */
export type ItemHistoryKind = 'origin' | 'work' | 'schedule' | 'effort' | 'contexts' | 'steps' | 'blocks' | 'wait' | 'agenda' | 'promise' | 'delegation' | 'question' | 'milestone' | 'progress' | 'someday' | 'options' | 'round-keep' | 'resolution' | 'decision-check' | 'note';
/** 経緯の1件。formerは、行動にする前の行・文面を直す前の行動など、別のキーに付いていた記録を引き継いだもの（統合したプロジェクトの記録は統合先のキーに読み替えるので含まない）。 */
export interface ItemHistoryEntry { at: string; kind: ItemHistoryKind; label: string; id: string; former: boolean }
/** 1つの項目の詳細（ctx item showとアプリの詳細画面が同じ内容を出す）。 */
export interface ItemDetail {
  project_id: string; item: NowItem;
  origin: { input_id: string; kind: string; path: string; occurred_at: string } | null;
  /** この項目の「先に済ませること」と今の状態（先の項目は統合・移動を追って探す）。 */
  prerequisites: { project_id: string; key: string; text: string; state: PrerequisiteState }[];
  /** この項目を「先に済ませること」に選んでいる、残っている項目（先に済ませることの逆向き）。 */
  dependents: { project_id: string; key: string; text: string }[];
  /** 本人が添えた資料。記録は原文の場所（見つからなければnull）を添える。 */
  references: ({ kind: 'input'; input_id: string; title: string | null; path: string | null } | { kind: 'url'; url: string; title: string | null })[];
  /** 本人がこの項目について書いたメモ（新しい順に20件まで。全部の件数はitem.notes.count）。excerptは最新の訂正の本文の頭（秘密情報は伏せ字）。 */
  notes: { input_id: string; at: string; path: string; excerpt: string }[];
  history: ItemHistoryEntry[];
  /**
   * 選択肢を並べた未解決に添える、同じプロジェクトで前に決めたことの答え合わせ（答えた日の新しい順に{@link DECISION_CHECK_RECENT}件まで）。
   * 似た問いを決めるときの材料。選択肢のない項目では空。
   */
  past_checks: { resolution_id: string; decided: string; outcome: 'good' | 'bad'; note: string | null; resolved_on: string; answered_on: string }[];
  /** 読めなかった記録（経緯から外した）。 */
  problems: string[];
}

/** 経緯を作るのに使う、印・報告の記録の共通の欄。 */
type AnyRecord = { id: string; project_id: string; item_key: string; section: string; input_id: string; created_at: string; source_event_id?: string } & Record<string, unknown>;

/** 記録IDの時刻と乱数の部分（種類の頭を除く）。種類をまたいで作った順に並べるのに使う。 */
const ulidOf = (id: string) => id.slice(id.indexOf('-') + 1);
/** 行動にしたときに写した記録なら、写す元の記録のID。 */
const takeOverSource = (r: AnyRecord) => r.source_event_id?.startsWith('take-over:') ? r.source_event_id.slice(r.source_event_id.lastIndexOf(':') + 1) : undefined;

/**
 * 項目の詳細を読む。新しい記録は書かない。
 * 経緯には、本体が印を引き継ぐ先のキーの記録も含める（統合したプロジェクトの記録は読むときに統合先へ読み替わる。行動にする前の行は元の行のキー、
 * いま効いている印はその記録のキー、本人が足した行動は同じ入力・同じ欄の記録）。「付けた・変えた」はそれらをまたいで比べ、
 * 行動にしたときに写した記録（take-over:）は、写す元の記録と重なるので出さない。
 */
export async function itemDetail(config: HubConfig, projectId: string, key: string, options: { personal?: boolean } = {}): Promise<ItemDetail> {
  const personal = options.personal ?? true;
  const vault = new Vault(config);
  const list = await readNowItems(vault, projectId);
  if (!list) throw new Error('NOW項目の記録がありません。cycleを実行してください');
  const item = list.items.find(i => i.key === key);
  if (!item) throw new Error('項目が見つかりません。item listでキーを確かめてください');

  // 読めない記録は飛ばしてproblemsに返す（1件の壊れた記録で詳細が出なくならないように）。
  const problems: string[] = [];
  const read = <T>(kind: string, p: Promise<{ records: T[]; problems: string[] }>) =>
    p.then(r => { problems.push(...r.problems); return r.records as unknown as AnyRecord[]; }, (e: unknown) => { problems.push(`${kind}: ${e instanceof Error ? e.message : String(e)}`); return [] as AnyRecord[]; });
  // 項目の印の記録（item-mark-kinds.tsの表のうち経緯に並べる種類）と、定例の「そのまま」・完了と解決の記録。
  const marks = itemMarkKinds.filter(k => k.detailHistory !== false);
  const [markLists, roundKeeps, resolutions, occurrences, decisionChecks] = await Promise.all([
    Promise.all(marks.map(k => read(k.kind, k.read(vault)))),
    read('round-keep', readItemRoundKeeps(vault)),
    read('resolution', readItemResolutions(vault).then(records => ({ records, problems: [] }))),
    read('occurrence', readItemOccurrences(vault, { undone: true })) as unknown as Promise<ItemOccurrence[]>,
    read('decision-check', readDecisionChecks(vault)),
  ]);
  const records = [
    ...marks.flatMap((k, i) => markLists[i]!.map(r => ({ kind: k.kind as ItemHistoryKind, r }))),
    ...roundKeeps.map(r => ({ kind: 'round-keep' as const, r })), ...resolutions.map(r => ({ kind: 'resolution' as const, r })),
    // 答え合わせの日と答え（解決の記録を書けなかった依頼の記録は、解決の行がないので出さない）。
    ...decisionChecks.filter(r => resolutions.some(x => x.id === r.resolution)).map(r => ({ kind: 'decision-check' as const, r })),
  ];
  records.sort((a, b) => ulidOf(a.r.id).localeCompare(ulidOf(b.r.id)));
  // 定例の回を片付けたときに書かれる次の期日の記録（IDは回の記録のschedule_id）。
  const occurrenceOf = new Map(occurrences.map(o => [o.schedule_id, o]));
  // 決めたことのある解決（解決の記録IDで引く）。決めた記録そのものは解決の行で示すので、選択肢の経緯には出さない。
  const optionsIndex = marks.findIndex(k => k.kind === 'options');
  const decisions = decisionsByResolution(optionsIndex < 0 ? [] : markLists[optionsIndex]! as unknown as ItemOptionsRecord[], resolutions as unknown as ItemResolution[]);

  const ids = new Set([item.schedule?.id, item.steps?.id, item.waiting?.id, item.agenda?.id, item.promise?.id, item.delegation?.id, item.question?.id, item.options?.id, item.milestone?.id, item.progress?.id, item.someday?.id, item.after?.id, item.resolution?.id].filter((x): x is string => !!x));
  // 手間の目安と札は一覧に記録IDを載せないので、一覧と同じ規則で今効いている記録を探す（キーが変わった項目も前のキーの記録をたどる）。
  const resolvedKeys = activeResolutions(resolutions as unknown as ItemResolution[], projectId), items = list.items as unknown as Parameters<typeof effectiveItemRecords>[2];
  for (const kind of ['effort', 'contexts'] as const) {
    const i = marks.findIndex(k => k.kind === kind);
    const effective = effectiveItemRecords(markLists[i]! as (AnyRecord & { text: string })[], projectId, items, resolvedKeys, marks[i]!.cleared as (r: AnyRecord) => boolean).byKey.get(item.key);
    if (effective) ids.add(effective.id);
  }
  const keys = new Set([item.key, ...(item.action?.from?.key ? [item.action.from.key] : [])]);
  for (const { r } of records) {
    // 本人が足した行動は、文面を直しても同じ入力の同じ行動（item-schedules.tsのlineageと同じ）。
    if (ids.has(r.id) || (item.action && r.project_id === projectId && r.input_id === item.input_id && r.section === item.section)) keys.add(r.item_key);
  }
  // 行動にしたときの写し（take-over:）をたどり、写す元の記録のキーも含める。行動にした行をさらに行動にした場合も追う。
  const byId = new Map(records.map(x => [x.r.id, x.r]));
  for (let grew = true; grew;) {
    grew = false;
    for (const { r } of records) {
      const original = takeOverSource(r) && keys.has(r.item_key) ? byId.get(takeOverSource(r)!) : undefined;
      if (original && !keys.has(original.item_key)) { keys.add(original.item_key); grew = true; }
    }
  }
  const chosen = records.filter(x => keys.has(x.r.item_key));
  const chosenIds = new Set(chosen.map(x => x.r.id));
  const previous = new Map<ItemHistoryKind, AnyRecord>();
  const history: ItemHistoryEntry[] = [];
  for (const { kind, r } of chosen) {
    const source = takeOverSource(r);
    if (source && chosenIds.has(source)) continue;
    const occurrence = kind === 'schedule' ? occurrenceOf.get(r.id) : undefined;
    const decided = kind === 'resolution' ? decisions.get(r.id) : undefined;
    const label = historyLabel(kind, occurrence ? { ...r, occurrence: occurrence.action } : decided ? { ...r, decision: decided } : r, previous.get(kind), personal);
    previous.set(kind, r);
    if (label) history.push({ at: r.created_at, kind, label, id: r.id, former: r.item_key !== item.key });
  }

  const inputs = await readInputs(config), input = inputs.find(i => i.id === item.input_id);
  const references: ItemDetail['references'] = (item.references ?? []).map(r => r.kind === 'input'
    ? { kind: 'input' as const, input_id: r.input_id, title: r.title ?? null, path: inputs.find(i => i.id === r.input_id)?.path ?? null }
    : { kind: 'url' as const, url: r.url, title: r.title ?? null });
  const origin = input ? { input_id: input.id, kind: input.kind, path: input.path, occurred_at: input.occurred_at } : null;
  // 作業したAIが作業要約でこの項目を名指しした作業（worked_items）。本人の報告ではないので、完了・解決とは別に並べる。
  // 項目一覧のworked（views.ts）と同じく、統合元のプロジェクトの作業要約も読み、統合元でのこの項目のキーも同じ項目とみなす。
  // 1つの作業要約が今のキーと前のキーの両方を挙げていても1件にする（今のキーを優先）。
  const projects = await readProjects(config), sources = projectId === UNASSIGNED_SCOPE ? [] : mergedSources(projects, projectId);
  const owners = new Set([projectId, ...sources]);
  const workKeys = new Set([...keys, ...sources.map(s => itemKey(s, item.section, item.input_id, item.text))]);
  for (const w of inputs) {
    if (w.kind !== 'work-summary' || w.project === undefined || !owners.has(w.project) || w.id === item.input_id) continue;
    const named = (w.worked_items ?? []).filter(n => workKeys.has(n.key)).sort((a, b) => Number(a.key !== item.key) - Number(b.key !== item.key))[0];
    if (named) history.push({ at: w.occurred_at, kind: 'work', label: workLabel(named.state, w.tool), id: w.id, former: named.key !== item.key });
  }
  // 本人がこの項目について書いたメモ。どの項目のメモかは項目一覧（item-notes.ts）が決める。
  const notes: ItemDetail['notes'] = [];
  if (item.notes) {
    const settings = secretSettings(config), chains = new Map((await readCorrectionChains(config)).map(c => [c.root.id, c]));
    for (const id of item.notes.input_ids) {
      const chain = chains.get(id);
      if (!chain) continue;
      notes.push({ input_id: id, at: chain.root.occurred_at, path: chain.root.path, excerpt: clipText(redactText(chain.latest.text, settings).text, ITEM_NOTE_EXCERPT_CHARS) });
      history.push({ at: chain.root.occurred_at, kind: 'note', label: 'メモを書いた', id, former: false });
    }
  }
  if (input) history.unshift({ at: input.occurred_at, kind: 'origin', label: item.action ? item.section === 'open' ? '問いとして未解決に足した' : '次の一手として足した' : 'メモから読み取った', id: input.id, former: false });
  // 同じ時刻なら元のメモを先に、記録は作った順に並べる（Array.prototype.sortは安定）。
  history.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const prerequisites = await prerequisiteLists(vault, [UNASSIGNED_SCOPE, ...projects.map(p => p.id)]);
  const dependents: ItemDetail['dependents'] = [];
  for (const [scope, items] of prerequisites.lists) {
    for (const other of items) {
      if (other.resolution || other.key === key || !other.after) continue;
      if (other.after.items.some(a => { const found = locatePrerequisite(a, prerequisites.lists, prerequisites.targets); return found.scope === projectId && found.item?.key === key; })) {
        dependents.push({ project_id: scope, key: other.key, text: `${other.label}${other.text}` });
      }
    }
  }
  const prerequisiteItems = (item.after?.items ?? []).map(a => {
    const found = locatePrerequisite(a, prerequisites.lists, prerequisites.targets);
    return { project_id: found.scope, key: found.key, text: found.item ? `${found.item.label}${found.item.text}` : a.text, state: prerequisiteState(a, prerequisites.lists, prerequisites.resolutions, prerequisites.targets) };
  });
  const past_checks: ItemDetail['past_checks'] = item.options && !item.resolution ? decisionCheckViews(decisionChecks as unknown as DecisionCheckRecord[], resolutions as unknown as ItemResolution[], decisions, config).answered
    .filter(v => v.projectId === projectId && v.answeredOn).sort((a, b) => b.answeredOn!.localeCompare(a.answeredOn!) || b.id.localeCompare(a.id)).slice(0, DECISION_CHECK_RECENT)
    .map(v => ({ resolution_id: v.resolution, decided: decidedText(personal ? v : { text: v.text }), outcome: v.outcome as 'good' | 'bad', note: personal ? v.note ?? null : null, resolved_on: v.resolvedOn, answered_on: v.answeredOn! })) : [];
  return { project_id: projectId, item, origin, prerequisites: prerequisiteItems, dependents, references, notes, history, past_checks, problems };
}

/** 作業したAIの名指しの経緯の文。 */
export const workLabel = (state: WorkedState, tool?: string) => `作業したAI${tool ? `（${tool}）` : ''}が作業要約で「${workedStateLabels[state]}」と添えた`;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const stepsOf = (v: unknown): { items: string[]; done: number } | null =>
  v && typeof v === 'object' && Array.isArray((v as { items?: unknown }).items) && typeof (v as { done?: unknown }).done === 'number' ? v as { items: string[]; done: number } : null;

/**
 * 記録1件の経緯の文（アプリの詳細画面と同じ文）。[previous]は同じ種類の1つ前の記録。定例の次の回の記録には、itemDetailがoccurrence（done/skip）を足して渡す。
 * personalがfalseなら、連絡待ちの相手・話す相手・取りかかり中のひとことを文に入れない（HOMEとアプリの外へ渡すとき）。
 */
export function historyLabel(kind: ItemHistoryKind, r: Record<string, unknown>, previous?: Record<string, unknown>, personal = true): string | null {
  switch (kind) {
    case 'schedule': {
      const due = r.due, review = r.review_after, repeat = (r.repeat ?? null) as ScheduleRepeat | null;
      if (due === null && review === null) return '期日・見直す日を外した';
      if (undoneBy(r) && isDate(due)) return `定例の回を片付けたのを取り消し、前の期日に戻した（期日 ${due}）`;
      // 定例の回を片付けると、次の期日の記録が書かれる（occurrenceは、その回を完了したか見送ったか）。
      if (r.occurrence === 'done' && isDate(due)) return `定例の今回を完了し、次の回へ進んだ（期日 ${due}）`;
      if (r.occurrence === 'skip' && isDate(due)) return `定例の今回を見送り、次の回へ進んだ（期日 ${due}）`;
      const had = previous !== undefined && (previous.due != null || previous.review_after != null);
      const firmness = r.firmness === 'firm' || r.firmness === 'soft' ? dueFirmnessLabels[r.firmness] : '';
      const parts = [isDate(due) ? `期日 ${due}` : '', firmness, repeat ? `定例 ${repeatLabel(repeat)}` : '', isDate(review) ? `見直す日 ${review}` : ''].filter(Boolean).join('・');
      return `${had ? '期日・見直す日を変えた' : '期日・見直す日を付けた'}（${parts}）`;
    }
    case 'effort': {
      const label = r.effort == null ? null : itemEffortLabels[r.effort as ItemEffort];
      return label ? `手間の目安を「${label}」にした` : '手間の目安を外した';
    }
    case 'contexts': {
      const tags = r.contexts as string[] | null;
      return tags?.length ? `場所・道具の札を「${tags.join('・')}」にした` : '場所・道具の札を外した';
    }
    case 'steps': {
      const steps = stepsOf(r.steps);
      if (!steps) return '手順を外した';
      if (typeof r.source_event_id === 'string' && r.source_event_id.startsWith('occurrence:')) return '定例の回を終えて、手順を最初に戻した';
      if (undoneBy(r)) return `定例の回を片付けたのを取り消し、手順を戻した（${steps.done}/${steps.items.length}）`;
      const before = stepsOf(previous?.steps);
      if (!before) return `手順に分けた（${steps.items.length}個）`;
      const same = JSON.stringify(before.items) === JSON.stringify(steps.items);
      if (same && steps.done > before.done) return `手順を終えた（${steps.done}/${steps.items.length}）`;
      if (same && steps.done < before.done) return `手順を戻した（${steps.done}/${steps.items.length}）`;
      return `手順を直した（${steps.items.length}個）`;
    }
    case 'blocks': {
      const after = r.after as unknown[] | null;
      if (!after) return '先に済ませることを外した';
      return `${previous?.after ? '先に済ませることを変えた' : '先に済ませることを付けた'}（${after.length}件）`;
    }
    case 'wait': {
      const w = r.waiting as { since: string; who?: string } | null;
      if (!w) return '連絡待ちを外した';
      return `${previous?.waiting ? '連絡待ちを変えた' : '連絡待ちにした'}（頼んだ日 ${w.since}${personal && w.who ? `・相手 ${w.who}` : ''}）`;
    }
    case 'agenda': {
      // 相手は人のID（名前は人の画面で確かめる）。
      const person = r.person as string | null;
      if (!person) return '次に話すことから外した';
      if (!personal) return previous?.person ? '話す相手を変えた' : '次に話すことにした';
      return previous?.person ? `話す相手を変えた（${person}）` : `次に話すことにした（相手 ${person}）`;
    }
    case 'promise': {
      // 登録した人の相手はID（名前は人の画面で確かめる）、登録していない相手は名前。
      const o = r.promise as { since: string; person?: string; who?: string } | null;
      if (!o) return '「頼まれたこと」から外した';
      const who = o.person ?? o.who;
      return `${previous?.promise ? '「頼まれたこと」を変えた' : '頼まれたことにした'}（頼まれた日 ${o.since}${personal && who ? `・相手 ${who}` : ''}）`;
    }
    case 'delegation': {
      const l = r.delegation as { since: string; to?: string; note?: string } | null;
      if (!l) return 'AIに任せるのをやめた';
      const to = l.to ? `・相手 ${l.to}` : '';
      return previous?.delegation ? `AIへの任せ方を変えた（${l.since}${to}）` : `AIに任せた（${l.since}${to}）`;
    }
    case 'question': {
      // 質問はAIが本人へ、答えは本人がAIへ書いたものなので、任せるときのひとことと同じくHOMEとアプリの外（MCP）にも返す。
      const q = r.question as ItemQuestion, before = previous?.question as ItemQuestion | undefined, again = before?.ask_id === q.ask_id && before.state === 'answered';
      if (q.state === 'open') return `AIからの質問: ${q.text}${q.by ? `（${q.by}）` : ''}`;
      return q.state === 'dismissed' ? '質問を取り下げた' : `${again ? '質問への答えを直した' : '質問に答えた'}: ${q.answer!.replace(/\n+/g, ' ')}`;
    }
    case 'milestone':
      // 節目は名前を変えられるので、経緯には付けた・移した・外したことだけを書く（今の節目は項目の詳細で示す）。
      if (!r.milestone) return '節目から外した';
      return previous?.milestone ? '別の節目へ移した' : '節目に入れた';
    case 'progress': {
      const g = r.progress as { since: string; note?: string } | null;
      if (!g) return '取りかかり中を外した';
      const note = personal && g.note ? `「${g.note}」` : '';
      const before = previous?.progress as { since: string; note?: string } | null | undefined;
      if (!before) return note ? `取りかかった：${note}` : '取りかかった';
      if (before.since !== g.since) return note ? `取りかかった日を${g.since}にした：${note}` : `取りかかった日を${g.since}にした`;
      if ((before.note ?? '') === (g.note ?? '')) return null;
      if (!personal) return g.note ? 'どこまで進んだかを書いた' : 'どこまで進んだかのひとことを消した';
      return note ? `どこまで進んだかを書いた：${note}` : 'どこまで進んだかのひとことを消した';
    }
    case 'someday':
      if (!r.someday) return '「いつかやる」から戻した';
      return previous?.someday ? '「いつかやる」で見直した（そのまま）' : '「いつかやる」へ移した';
    case 'options': {
      // 決めた記録は、同時に書いた解決の記録の行（「解決にした：◯◯にした」）で示す。
      if (r.decision) return null;
      const list = (r.options as { list?: unknown[] } | null)?.list;
      if (!Array.isArray(list)) return '選択肢を外した';
      return previous?.options ? `選択肢を直した（${list.length}個）` : `選択肢を並べた（${list.length}個）`;
    }
    case 'round-keep':
      return '続いていない定例を、そのままにした';
    case 'decision-check': {
      const note = personal && typeof r.note === 'string' ? `「${r.note}」` : '';
      if (undoneBy(r)) return `答え合わせの答えを取り消した（答え合わせの日 ${String(r.check_on)}）`;
      if (r.outcome === null) return `答え合わせの日を付けた：${String(r.check_on)}`;
      if (r.outcome === 'unsure') return `答え合わせ：まだ分からない（次は${String(r.check_on)}）${note}`;
      return `答え合わせ：${decisionCheckOutcomeLabels[r.outcome as 'good' | 'bad']}${note}`;
    }
    case 'resolution':
      if (r.action === 'resolve') {
        const decided = r.decision as Parameters<typeof decisionLabel>[0] & Parameters<typeof decisionHowLabel>[0] | undefined;
        if (decided) return `解決にした：${personal ? decisionLabel(decided) : decisionHowLabel(decided)}`;
        return r.section === 'open' ? '解決にした' : '完了にした';
      }
      if (r.action === 'reopen') return '未解決に戻した';
      if (r.action === 'exclude') {
        if (r.project_id === UNASSIGNED_SCOPE) return '却下した';
        const reason = exclusionReasonLabels[r.reason as ExclusionReason] ? exclusionReasonText(r.reason as ExclusionReason, typeof r.not_doing_line === 'string' ? r.not_doing_line : undefined) : undefined;
        return reason ? `誤りとして外した（${reason}）` : '誤りとして外した';
      }
      return null;
    case 'origin':
    case 'work':
    case 'note':
      return null;
  }
}

/**
 * 項目一覧の1件を、CLIとMCPで示す形にする（item list・item show・contexthub_itemで共通）。
 * personalがfalseなら、連絡待ちの相手・話す相手・取りかかり中のひとことをnullにする（HOMEとアプリの外へ渡すとき）。
 */
export function itemSummary(i: NowItem, personal = true) {
  return {
    key: i.key,
    section: i.section,
    text: `${i.label}${i.text}`,
    input_id: i.input_id,
    resolved: i.resolution && i.resolution.action !== 'exclude' ? i.resolution.id : null,
    ...(i.resolution?.action === 'exclude' ? { excluded: { id: i.resolution.id, reason: i.resolution.reason, note: i.resolution.note ?? null } } : {}),
    due: i.schedule?.due ?? null,
    review_after: i.schedule?.review_after ?? null,
    repeat: i.schedule?.repeat ? repeatLabel(repeatOfListed(i.schedule)!) : null,
    // 期日の重み（必ず・目安）は、付けた項目にだけ載せる（付けていない項目の形は今までと同じ）。
    ...(i.schedule?.firmness ? { firmness: i.schedule.firmness } : {}),
    effort: i.effort ?? null,
    contexts: i.contexts ?? [],
    references: i.references ?? [],
    steps: i.steps ? { items: i.steps.items, done: i.steps.done, current: stepsLabel(i.steps) } : null,
    waiting: i.waiting ? { since: i.waiting.since, who: personal ? i.waiting.who ?? null : null } : null,
    agenda: i.agenda ? { id: i.agenda.id, person: personal ? i.agenda.person : null } : null,
    milestone: i.milestone?.milestone ?? null,
    // 頼まれたこと・AIに任せるは、印のある項目にだけ載せる（印のない項目の形は今までと同じ）。任せるときのひとことは、本人がAIへ書いたものなので返す。
    ...(i.promise ? { promise: { since: i.promise.since, person: personal ? i.promise.person ?? null : null, who: personal ? i.promise.who ?? null : null } } : {}),
    ...(i.delegation ? { delegation: { since: i.delegation.since, to: i.delegation.to ?? null, note: i.delegation.note ?? null } } : {}),
    // AIからの質問と答えは、あるときだけ載せる（答えは本人がAIへ書いたものなので返す）。
    ...(i.question ? { question: questionSummary(i.question) } : {}),
    // 選択肢は、並べた項目にだけ載せる（中身は本人のもの。personalがfalseなら件数と並べた日だけ）。
    ...(i.options ? { options: personal ? { since: i.options.since, list: i.options.list } : { since: i.options.since, count: i.options.list.length } } : {}),
    progress: i.progress ? { since: i.progress.since, updated: i.progress.updated, note: personal ? i.progress.note ?? null : null } : null,
    someday: i.someday ? { since: i.someday.since, reviewed: i.someday.reviewed } : null,
    ...(i.worked ? { worked: { on: i.worked.on, state: i.worked.state, tool: i.worked.tool ?? null, input_id: i.worked.input_id } } : {}),
    // 本人がこの項目について書いたメモは、あるときだけ件数と最後の日を載せる（中身は項目の詳細で示す）。
    ...(i.notes ? { notes: { count: i.notes.count, on: i.notes.on } } : {}),
    ...(i.related?.length ? { ai_related_memos: i.related.map(r => ({ input_id: r.input_id, quote: r.quote })) } : {}),
    ...(i.hints?.length ? { maybe_done: i.hints.map(h => ({ input_id: h.input_id, quote: h.quote })) } : {}),
    ...(i.action ? { added_by_person: true, ...(i.action.from ? { from: i.action.from } : {}) } : {}),
  };
}
