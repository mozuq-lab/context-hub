import { readDayCloses, dayNoteSection } from './day-closes.js';
import { readEffectiveInputs } from './effective-inputs.js';
import { readNowItems, UNASSIGNED_SCOPE } from './item-resolutions.js';
import { projectIdSchema, readProjects, resolveProject } from './projects.js';
import { Vault } from './storage.js';
import type { HubConfig } from './types.js';
import { collectNextItems } from './dashboard/next-items.js';
import { todayParts } from './dashboard/next-section.js';
import { plain } from './dashboard/shared.js';

export interface TodayOptions {
  /** このプロジェクトの項目だけにする（統合したプロジェクトは統合先）。省くとすべてのプロジェクトとプロジェクト未定の行動。 */
  projectId?: string;
  /**
   * 取りかかり中のひとこと・連絡待ちの相手の名前・明日へのひとことを載せるか。どれもHOMEとアプリにだけ示す本人のメモなので、
   * 別のAIへ渡すとき（MCP）は、設定で有効にしたときだけ載せる。
   */
  personal: boolean;
  /** 現在時刻（テスト用）。 */
  now?: Date;
}

/**
 * 今日の見通し: HOMEの「次の一手」の先頭と同じ規則で集めた、取りかかり中・動けるようになった項目・連絡待ちの確認と、
 * 期限切れ・今日・7日以内の期日。記録は書かない（プロジェクト未定の行動は、cycleが書いた一覧を読む）。
 */
export async function todayOverview(config: HubConfig, options: TodayOptions): Promise<string> {
  const vault = new Vault(config), clock = options.now ?? new Date(), projects = await readProjects(config);
  let target: string | undefined;
  if (options.projectId !== undefined) {
    projectIdSchema.parse(options.projectId);
    if (!projects.some(p => p.id === options.projectId)) return '見つかりません（プロジェクト未登録）';
    target = resolveProject(projects, options.projectId);
  }
  const effective = await readEffectiveInputs(config);
  const all = await collectNextItems(config, vault, {
    clock, projects, effective,
    unassigned: async () => ({ items: { items: (await readNowItems(vault, UNASSIGNED_SCOPE))?.items ?? [] } }),
  });
  const keep = <T extends { id: string }>(rows: T[]) => target === undefined ? rows : rows.filter(r => r.id === target);
  const next = { ...all, dated: keep(all.dated), waiting: keep(all.waiting), progressing: keep(all.progressing), ready: keep(all.ready) };
  const { check, dated } = todayParts(next, { personal: options.personal });
  const title = target === undefined ? '' : `対象: ${plain(projects.find(p => p.id === target)?.title ?? target)}（${target}）${target !== options.projectId ? `。${options.projectId}は統合済みのため統合先を示します` : ''}\n`;
  const body = check || dated ? [check, dated ? `### 期日\n期日・見直す日は本人が付けたものです。${dated}` : ''].filter(Boolean).join('\n')
    : '取りかかり中・動けるようになった項目・見直す日が来た連絡待ち・期限切れ・今日・7日以内の期日はありません。\n';
  const unread = target === undefined ? all.nextUnread : all.nextUnread.filter(t => t === projects.find(p => p.id === target)?.title);
  const unreadLine = unread.length ? `\nNOW項目の記録を読めないプロジェクト: ${unread.map(plain).join('、')}（このプロジェクトの項目は含んでいません）\n` : '';
  let dayNote = '';
  if (options.personal && target === undefined) {
    try { dayNote = dayNoteSection((await readDayCloses(vault)).records, all.today); } catch { /* 締めの記録を読めなくても見通しは返す。 */ }
  }
  const personalLine = options.personal ? '' : '\n取りかかり中のひとこと・連絡待ちの相手・明日へのひとことは載せていません（本人のメモのため、設定mcp.includePersonalNotesを有効にしたときだけ示します）。\n';
  return `# 今日の見通し（${all.today}）\n${title}HOMEの「次の一手」の先頭と期日の欄と同じ規則で集めています。終わった項目の完了は本人がアプリかCLIで報告します。\n\n${dayNote ? `${dayNote}\n\n` : ''}${body}${unreadLine}${personalLine}`;
}
