import { readHandoff, sharedToday } from './work/handoff.js';
import { readDayCloses, dayNoteSection } from './day-closes.js';
import { readEffectiveInputs } from './effective-inputs.js';
import { itemScopeSchema, readNowItems, UNASSIGNED_SCOPE, type NowItem } from './item-resolutions.js';
import { readProjects, resolveProject } from './projects.js';
import { UNASSIGNED_TITLE } from './unassigned-actions.js';
import { Vault } from './storage.js';
import type { HubConfig } from './types.js';
import { collectNextItems } from './dashboard/next-items.js';
import { todayParts, waitRepliesPart } from './dashboard/next-section.js';
import { computeWaitReplies } from './item-wait-replies.js';
import { plain } from './dashboard/shared.js';
import { dueLoadSettings, dueLoadText, type DueLoad } from './item-load.js';

export interface TodayOptions {
  /**
   * このプロジェクトの項目だけにする（統合したプロジェクトは統合先。{@link UNASSIGNED_SCOPE}ならプロジェクト未定の行動だけ）。
   * 省くとすべてのプロジェクトとプロジェクト未定の行動。明日へのひとことは、省いたときだけ載せる。
   */
  projectId?: string;
  /**
   * 取りかかり中のひとこと・連絡待ちの相手の名前・明日へのひとことを載せるか。どれもHOMEとアプリにだけ示す本人のメモなので、
   * 別のAIへ渡すとき（MCP）は、設定で有効にしたときだけ載せる。
   */
  personal: boolean;
  /** 項目の本文を抜粋する前にかける処理（別のAIへ渡すときの秘密情報の伏せ字）。 */
  hide?: (text: string) => string;
  /** 現在時刻（テスト用）。 */
  now?: Date;
}

/**
 * 今日の見通し: HOMEの「次の一手」の先頭と同じ規則で集めた、返事が来たかもしれない連絡待ち・取りかかり中・動けるようになった項目・連絡待ちの確認と、
 * 期限切れ・今日・7日以内の期日。記録は書かない（プロジェクト未定の行動は、cycleが書いた一覧を読む）。
 */
export async function todayOverview(config: HubConfig, options: TodayOptions): Promise<string> {
  const vault = new Vault(config), clock = options.now ?? new Date(), projects = await readProjects(config);
  let target: string | undefined;
  if (options.projectId !== undefined) {
    itemScopeSchema.parse(options.projectId);
    if (options.projectId === UNASSIGNED_SCOPE) target = UNASSIGNED_SCOPE;
    else if (!projects.some(p => p.id === options.projectId)) return '見つかりません（プロジェクト未登録）';
    else target = resolveProject(projects, options.projectId);
  }
  const handoff = await readHandoff(config);
  if (handoff) return 'notice' in handoff ? handoff.notice :
    sharedToday(handoff.select({ project_id: target === UNASSIGNED_SCOPE ? null : target }));
  const effective = await readEffectiveInputs(config);
  // プロジェクト未定の行動は、cycleが書いた一覧を読む（HOMEのようには作り直さない）。読めなくても、プロジェクトの項目は示す。
  let unassignedProblem = false;
  const unassigned = async () => {
    let items: NowItem[] = [];
    try { items = (await readNowItems(vault, UNASSIGNED_SCOPE))?.items ?? []; } catch { unassignedProblem = true; }
    return { items: { items } };
  };
  const all = await collectNextItems(config, vault, { clock, projects, effective, unassigned, ...(options.hide ? { hide: options.hide } : {}) });
  // 連絡待ちの「返事が来たかも」（HOMEと同じ規則。ここでは一覧を書かない）。作れなくても見通しは返す。
  try { all.replies.push(...(await computeWaitReplies(config, vault, clock, { projects, effective, ...(target === undefined ? {} : { scope: target }) })).replies.replies); } catch { /* HOMEとdoctorで示す。 */ }
  const keep = <T extends { id: string }>(rows: T[]) => target === undefined ? rows : rows.filter(r => r.id === target);
  const next = { ...all, dated: keep(all.dated), waiting: keep(all.waiting), progressing: keep(all.progressing), delegated: keep(all.delegated), promised: keep(all.promised), ready: keep(all.ready), replies: all.replies.filter(r => target === undefined || r.project_id === target) };
  // 期日が重なる日は本人の1日の量なので全体で数え、絞ったときはそのプロジェクトの項目がある日だけを示す。
  const parts = todayParts(next, { personal: options.personal, ...(target === undefined ? {} : { scope: target }) }), replies = waitRepliesPart(next, options.personal);
  const check = [replies, parts.check].filter(Boolean).join('\n'), dated = parts.dated;
  const name = target === UNASSIGNED_SCOPE ? UNASSIGNED_TITLE : plain(projects.find(p => p.id === target)?.title ?? target ?? '');
  const title = target === undefined ? '' : `対象: ${name}（${target}）${target !== options.projectId ? `。${options.projectId}は統合済みのため統合先を示します` : ''}\n`;
  const body = check || dated ? [check, dated ? `### 期日\n期日・見直す日は本人が付けたものです。${dated}` : ''].filter(Boolean).join('\n')
    : '取りかかり中・AIに任せた項目・動けるようになった項目・返事が来たかもしれない連絡待ち・見直す日が来た連絡待ち・期限切れ・今日・7日以内の期日はありません。\n';
  const unread = all.nextUnread.filter((_, i) => target === undefined || all.nextUnreadIds[i] === target);
  const unreadLine = (unread.length ? `\nNOW項目の記録を読めないプロジェクト: ${unread.map(plain).join('、')}（このプロジェクトの項目は含んでいません）\n` : '')
    + (unassignedProblem && (target === undefined || target === UNASSIGNED_SCOPE) ? `\n${UNASSIGNED_TITLE}の行動の一覧を読めません（プロジェクト未定の行動は含んでいません。cycleを実行するか、本人に\`ctx doctor\`で確かめてもらってください）\n` : '');
  let dayNote = '';
  if (options.personal && target === undefined) {
    try { dayNote = dayNoteSection((await readDayCloses(vault)).records, all.today); } catch { /* 締めの記録を読めなくても見通しは返す。 */ }
  }
  const personalLine = options.personal ? '' : '\n取りかかり中のひとこと・連絡待ちの相手・明日へのひとことは載せていません（本人のメモのため、設定mcp.includePersonalNotesを有効にしたときだけ示します）。\n';
  return `# 今日の見通し（${all.today}）\n${title}HOMEの「次の一手」の先頭と期日の欄と同じ規則で集めています。終わった項目の完了は本人がアプリかCLIで報告します。\n\n${dayNote ? `${dayNote}\n\n` : ''}${body}${unreadLine}${personalLine}`;
}

/**
 * 期日が重なる日（`ctx item load`）。HOMEと同じ項目を読み、今日から日数分の日ごとの件数と手間の合計を返す。記録は書かない。
 * daysを省くと設定（dueLoad.days）の日数。
 */
export async function readDueLoad(config: HubConfig, options: { days?: number; now?: Date } = {}): Promise<{ load: DueLoad; text: string }> {
  const vault = new Vault(config), clock = options.now ?? new Date(), projects = await readProjects(config);
  const effective = await readEffectiveInputs(config);
  const unassigned = async () => {
    let items: NowItem[] = [];
    try { items = (await readNowItems(vault, UNASSIGNED_SCOPE))?.items ?? []; } catch { /* 読めなければプロジェクトの項目だけを数える。 */ }
    return { items: { items } };
  };
  const settings = { ...dueLoadSettings(config), ...(options.days !== undefined ? { days: options.days } : {}) };
  const all = await collectNextItems({ ...config, dueLoad: settings }, vault, { clock, projects, effective, unassigned });
  const placeTitle = (scope: string) => scope === UNASSIGNED_SCOPE ? UNASSIGNED_TITLE : plain(projects.find(p => p.id === scope)?.title ?? scope);
  return { load: all.load, text: dueLoadText(all.load, placeTitle) };
}
