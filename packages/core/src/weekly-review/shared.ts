import { z } from 'zod';
import { clipText, listText } from '../markdown-text.js';
import type { Vault } from '../storage.js';
import { UNASSIGNED_SCOPE, type NowItem } from '../item-resolutions.js';
import type { DueFirmness, ItemSchedule } from '../item-schedules.js';
import type { EffectiveInput } from '../effective-inputs.js';
import { UNASSIGNED_TITLE } from '../unassigned-actions.js';
import type { HubConfig, Project } from '../types.js';

/**
 * 週次レビューの段に共通の形と読み取り。段ごとのファイル（weekly-review/*.ts）は、
 * 一覧の形（fields）・項目からの集め方（collect）・ふりかえりの文（*Digest）をまとめて持つ。
 */

/** 一覧の「長く残っている項目」と期日などの行の上限（古い順・期日の順）。件数は別に全件を数える。 */
export const ROWS_MAX = 50;
/** ふりかえりに並べる行の上限（各段）。全件はアプリの週次レビューで確かめる。 */
export const DIGEST_ROWS = 10;

export const itemRef = z.object({ scope: z.string(), item_key: z.string().regex(/^[a-f0-9]{64}$/), section: z.enum(['next', 'open']), label: z.string(), text: z.string() });
export type ItemRow = z.infer<typeof itemRef>;
export const itemRow = (scope: string, i: NowItem): ItemRow => ({ scope, item_key: i.key, section: i.section, label: i.label, text: i.text });
/** 置き場・項目の並びの最後の決め手（同じ日付などのとき）。 */
export const byPlace = (a: ItemRow, b: ItemRow) => a.scope.localeCompare(b.scope) || a.item_key.localeCompare(b.item_key);

/** 項目に効いている期日（プロジェクトの項目は記録から引き継ぎを当てたもの、プロジェクト未定の行動は項目一覧に載ったもの）。 */
export type ReviewSchedule = Pick<ItemSchedule, 'due' | 'review_after' | 'repeat'> & { firmness?: DueFirmness | null | undefined };

/**
 * 段に渡す1つの項目。片付けていない・「いつかやる」でない項目だけ（プロジェクト未定はメモから出たAIの行を除く）。
 * waitingRowは「連絡待ち」の段に数える項目（連絡待ちの印があり、頼まれたこと・AIに任せた項目でないもの）。
 * これに当たる項目は、連絡待ちの段と「いつかやる」でないことだけを見る段（AIに任せた・頼まれたこと・プロジェクトの片付いたかも）にしか出さない。
 */
export interface ItemView { scope: string; item: NowItem; schedule: ReviewSchedule | undefined; waitingRow: boolean; inProject: boolean }

/** 進行中のプロジェクト（統合済みを除く）の項目一覧。itemsは読めなかったときundefined、NOWがないときは空。 */
export interface ProjectScope { project: Project; items: NowItem[] | undefined }

/** 一覧を作るときの共通の読み取り。項目一覧・期日・完了の記録はここで1回だけ読む。 */
export interface ReviewContext {
  config: HubConfig; vault: Vault; now: Date; today: string;
  /** 登録されたすべてのプロジェクト（統合済み・休止・完了を含む）と、統合済みのもの。 */
  projects: Project[]; merged: ReadonlyMap<string, string>;
  effective: EffectiveInput[];
  /** 進行中のプロジェクト（登録の順）。 */
  active: ProjectScope[];
  /** プロジェクト未定の項目一覧（読めなければundefined）。 */
  unassigned: NowItem[] | undefined;
  /** 壊れた記録があっても一覧は作る（その段だけ数えない）。記録の不正はHOMEとdoctorで示す。 */
  safe<T>(read: () => Promise<T>, fallback: T): Promise<T>;
}

/** 段の集め手。itemは段に渡す項目ごとに呼ぶ（順は決まっていないので、finishで並べる）。finishはこの段の欄を返す。 */
export interface StageCollector<T> { item?(view: ItemView): void; finish(): T | Promise<T> }
/**
 * 週次レビューの1つの段。fieldsは一覧（weekly-review.json）に置く欄の形で、キーの順がJSONのキーの順になる。
 * collectは一覧を作るたびに呼び、新しい集め手を返す。1件もないときに欄ごと省く段は、finishで空のオブジェクトを返す。
 */
export interface WeeklyReviewStage<F extends z.ZodRawShape> {
  fields: F;
  collect(ctx: ReviewContext): StageCollector<z.infer<z.ZodObject<F>>> | Promise<StageCollector<z.infer<z.ZodObject<F>>>>;
}
export const defineStage = <F extends z.ZodRawShape>(stage: WeeklyReviewStage<F>): WeeklyReviewStage<F> => stage;

/** ふりかえりの文を書くときの共通の値。titlesはプロジェクトIDから名前。 */
export interface DigestContext { now: Date; today: string; titles: ReadonlyMap<string, string> }
export const place = (scope: string, projects: ReadonlyMap<string, string>) => scope === UNASSIGNED_SCOPE ? UNASSIGNED_TITLE : `[${listText(projects.get(scope) ?? scope)}](10_projects/${scope}/NOW.md)`;
export const rowText = (r: ItemRow) => `${r.section === 'next' ? '次の一手: ' : r.label ? '' : '未解決: '}${clipText(r.label + r.text, 120)}`;
/** 載せきれなかった件数の行。 */
export const more = (shown: number, total: number) => total > shown ? [`   - ほか${total - shown}件（アプリの週次レビューで確認）`] : [];
/** 段の下に入れ子で並べる行（見出しの行と、DIGEST_ROWS件までの行と、ほかの件数）。 */
export function nestedRows<T>(heading: string, rows: readonly T[], total: number, line: (row: T) => string): string[] {
  return [heading, ...rows.slice(0, DIGEST_ROWS).map(r => `     - ${line(r)}`), ...more(Math.min(DIGEST_ROWS, rows.length), total).map(l => `  ${l}`)];
}
