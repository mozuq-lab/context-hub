import { Vault } from './storage.js';
import { readSomedayReviews } from './someday.js';
import { readItemSchedules, schedulePath, scheduleCleared, type ItemRecordLike } from './item-schedules.js';
import { effortCleared, effortPath, readItemEfforts } from './item-efforts.js';
import { readItemSteps, stepsCleared, stepsPath } from './item-steps.js';
import { progressCleared, progressPath, readItemProgress } from './item-progress.js';
import { contextCleared, contextPath, readItemContexts } from './item-contexts.js';
import { itemReferencePath, itemReferencesCleared, readItemReferences } from './item-references.js';
import { readItemWaits, waitCleared, waitPath } from './item-waits.js';
import { agendaCleared, agendaPath, readItemAgendas } from './item-agendas.js';
import { promiseCleared, promisePath, readItemPromises } from './item-promises.js';
import { delegationCleared, delegationPath, readItemDelegations } from './item-delegations.js';
import { questionCleared, questionPath, readItemQuestions } from './item-questions.js';
import { itemMilestoneCleared, itemMilestonePath, readItemMilestones } from './item-milestones.js';
import { blocksCleared, blocksPath, readItemBlocks } from './item-blocks.js';
import { readItemSomedays, somedayCleared, somedayPath } from './item-somedays.js';
import { optionsCleared, optionsPath, readItemOptions } from './item-options.js';

/** 項目の印の記録（どの種類も項目に結び付く共通の欄と、種類ごとの値の欄を持つ）。 */
export type ItemMarkRecord = ItemRecordLike & { schema_version: 1; source: string; created_at: string } & Record<string, unknown>;

/**
 * 引き取り（AIの行を「やることに確定」で行動にする）で、元の行の印を行動へ写すかどうか。
 * - always: いつも写す
 * - project: 行動をプロジェクトに置くときだけ写す（プロジェクト未定へは写さない）
 * - custom: 種類ごとの決め方がある（take-over-records.tsが個別に扱う。節目は同じプロジェクトの行動へだけ写し、選択肢は写さない）
 */
export type ItemMarkTakeOver = 'always' | 'project' | 'custom';

/**
 * 項目の印の1種類の定義。読み取り・外した印の判定・置き場・IDの接頭辞・値の欄・名前を1か所にまとめる。
 * doctor・HOMEの記録の不正、引き取りでの写し、項目の詳細の記録の一覧は、この表を回して作る。
 * 新しい印は、定義を1つ書いてitemMarkKindsに足す（並びはdoctor・HOMEで不正を示す順）。
 */
export interface ItemMarkKind {
  /** 項目の詳細の記録の種類（item showの'kind'）。 */
  kind: 'schedule' | 'effort' | 'steps' | 'progress' | 'contexts' | 'references' | 'wait' | 'agenda' | 'promise' | 'delegation' | 'question' | 'milestone' | 'blocks' | 'someday' | 'options';
  /** 記録IDの接頭辞（EFF-など）。 */
  prefix: string;
  /** 記録の名前。doctor・HOMEで「{label}の記録が不正です」と示す。 */
  label: string;
  /** 引き取りで書き込みが競合したときに示す名前（「{conflictLabel}の記録が競合しました」）。 */
  conflictLabel: string;
  /** 種類ごとの値の欄（記録の欄の順で、項目に結び付く欄の後・出典の欄の前に並ぶ）。 */
  fields: readonly string[];
  /** 値の欄のうち、空（nullか無い）なら書かない欄（日付の繰り返し）。 */
  omitEmpty?: readonly string[];
  /** 記録の読み取り（統合元のプロジェクトの記録は統合先の記録として読み替える。rawで記録のまま）。 */
  read(vault: Vault, options?: { raw?: boolean }): Promise<{ records: ItemMarkRecord[]; problems: string[] }>;
  /** 印を外した記録か。 */
  cleared(record: ItemMarkRecord): boolean;
  /** 記録の置き場。 */
  path(id: string): string;
  takeOver: ItemMarkTakeOver;
  /** 引き取りで写した記録の書いた日を、元の記録のままにする（引き取っただけで印を更新したことにしない）。 */
  keepCreatedAt?: boolean;
  /** 項目の詳細（item show）の経緯に並べるか（既定は並べる。添えた資料は詳細の資料の欄で示す）。 */
  detailHistory?: boolean;
  /** 不正な記録のパス（既定はreadのproblems。同じ名前で示すほかの記録があれば足す）。 */
  problems?(vault: Vault): Promise<string[]>;
}

type Reader<T> = (vault: Vault, options?: { raw?: boolean }) => Promise<{ records: T[]; problems: string[] }>;
/** 種類ごとの型を持つ読み取り・判定を、表の共通の形にする（値の欄は種類ごとに違うので、表では欄の名前で扱う）。 */
function define<T extends ItemRecordLike>(kind: Omit<ItemMarkKind, 'read' | 'cleared'> & { read: Reader<T>; cleared: (record: T) => boolean }): ItemMarkKind {
  return kind as unknown as ItemMarkKind;
}

export const itemMarkKinds: readonly ItemMarkKind[] = [
  define({ kind: 'schedule', prefix: 'SCH', label: '期日・見直す日', conflictLabel: '日付', fields: ['due', 'review_after', 'repeat', 'firmness'], omitEmpty: ['repeat', 'firmness'], read: readItemSchedules, cleared: scheduleCleared, path: schedulePath, takeOver: 'always' }),
  define({ kind: 'effort', prefix: 'EFF', label: '手間の目安', conflictLabel: '手間の目安', fields: ['effort'], read: readItemEfforts, cleared: effortCleared, path: effortPath, takeOver: 'always' }),
  define({ kind: 'steps', prefix: 'STP', label: '手順', conflictLabel: '手順', fields: ['steps'], read: readItemSteps, cleared: stepsCleared, path: stepsPath, takeOver: 'always' }),
  define({ kind: 'progress', prefix: 'PROG', label: '取りかかり中', conflictLabel: '取りかかり中', fields: ['progress'], read: readItemProgress, cleared: progressCleared, path: progressPath, takeOver: 'always', keepCreatedAt: true }),
  define({ kind: 'contexts', prefix: 'CTX', label: '場所・道具の札', conflictLabel: '札', fields: ['contexts'], read: readItemContexts, cleared: contextCleared, path: contextPath, takeOver: 'always' }),
  define({ kind: 'references', prefix: 'IREF', label: '次の一手に添えた資料', conflictLabel: '資料', fields: ['references'], read: readItemReferences, cleared: itemReferencesCleared, path: itemReferencePath, takeOver: 'always', detailHistory: false }),
  define({ kind: 'wait', prefix: 'WAIT', label: '連絡待ち', conflictLabel: '連絡待ち', fields: ['waiting'], read: readItemWaits, cleared: waitCleared, path: waitPath, takeOver: 'always' }),
  define({ kind: 'agenda', prefix: 'AGD', label: '次に話すこと', conflictLabel: '次に話すこと', fields: ['person'], read: readItemAgendas, cleared: agendaCleared, path: agendaPath, takeOver: 'always' }),
  define({ kind: 'promise', prefix: 'PROM', label: '頼まれたこと', conflictLabel: '「頼まれたこと」', fields: ['promise'], read: readItemPromises, cleared: promiseCleared, path: promisePath, takeOver: 'always' }),
  define({ kind: 'delegation', prefix: 'DELEG', label: 'AIに任せる', conflictLabel: '「AIに任せる」', fields: ['delegation'], read: readItemDelegations, cleared: delegationCleared, path: delegationPath, takeOver: 'always' }),
  // 質問と答え。引き取った行動へも写す（質問のIDは変わらない）。動いた日は記録の中の日付で決まる。
  define({ kind: 'question', prefix: 'QST', label: 'AIからの質問', conflictLabel: 'AIからの質問', fields: ['question'], read: readItemQuestions, cleared: questionCleared, path: questionPath, takeOver: 'always', keepCreatedAt: true }),
  // 節目はプロジェクトのもの。同じプロジェクトの行動へ引き取ったときだけ、越えていない節目を写す（take-over-records.ts）。
  define({ kind: 'milestone', prefix: 'IMS', label: '節目の振り分け', conflictLabel: '節目の振り分け', fields: ['milestone'], read: readItemMilestones, cleared: itemMilestoneCleared, path: itemMilestonePath, takeOver: 'custom' }),
  // 先に済ませることは、プロジェクトの項目にだけ付けられる。
  define({ kind: 'blocks', prefix: 'BLK', label: '先に済ませること', conflictLabel: '先に済ませること', fields: ['after'], read: readItemBlocks, cleared: blocksCleared, path: blocksPath, takeOver: 'project' }),
  // 「いつかやる」の見直しの記録（アイデア・休止中のプロジェクト）も同じ名前で示す。
  define({
    kind: 'someday', prefix: 'SMD', label: '「いつかやる」', conflictLabel: '「いつかやる」', fields: ['someday'], read: readItemSomedays, cleared: somedayCleared, path: somedayPath, takeOver: 'always',
    problems: async vault => [...(await readItemSomedays(vault)).problems, ...(await readSomedayReviews(vault)).problems],
  }),
  // 選択肢は「未解決」にだけ並べる。行動は「次の一手」なので、行動へ引き取っても写さない（take-over-records.ts）。
  define({ kind: 'options', prefix: 'OPT', label: '選択肢', conflictLabel: '選択肢', fields: ['options', 'decision'], omitEmpty: ['decision'], read: readItemOptions, cleared: optionsCleared, path: optionsPath, takeOver: 'custom' }),
];

/** 種類から定義を引く。 */
export function itemMarkKind(kind: ItemMarkKind['kind']): ItemMarkKind {
  const found = itemMarkKinds.find(k => k.kind === kind);
  if (!found) throw new Error(`項目の印の定義がありません: ${kind}`);
  return found;
}

/** 印の記録を書く欄の順（項目に結び付く欄、種類ごとの値の欄、出典の欄）。 */
export function itemMarkOrder(kind: Pick<ItemMarkKind, 'fields'>): string[] {
  return ['schema_version', 'id', 'project_id', 'item_key', 'section', 'text', 'input_id', ...kind.fields, 'source', 'source_event_id', 'created_at'];
}

/** 記録を欄の順に並べ直して、ファイルの中身にする。 */
export function itemMarkJson(kind: Pick<ItemMarkKind, 'fields'>, record: object): string {
  const ordered = Object.fromEntries(itemMarkOrder(kind).flatMap(k => k in record ? [[k, (record as Record<string, unknown>)[k]]] : []));
  return JSON.stringify(ordered, null, 2) + '\n';
}

/** 不正な記録のパス（種類ごと）。 */
export function itemMarkProblems(kind: ItemMarkKind, vault: Vault): Promise<string[]> {
  return kind.problems ? kind.problems(vault) : kind.read(vault).then(r => r.problems);
}
