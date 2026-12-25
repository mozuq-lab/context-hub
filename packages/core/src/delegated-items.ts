import { delegationActivity, delegationMoved, delegationStale } from './item-delegations.js';
import { questionSummary, type QuestionSummary } from './item-questions.js';
import { readNowItems, UNASSIGNED_SCOPE, type NowItem } from './item-resolutions.js';
import { todayIn } from './item-schedules.js';
import { stepsLabel } from './item-steps.js';
import { lifecycleOf } from './project-status.js';
import { mergeTargets, readProjects, resolveProject } from './projects.js';
import { Vault } from './storage.js';
import { UNASSIGNED_TITLE } from './unassigned-actions.js';
import type { HubConfig } from './types.js';

/** AIに任された1件。last_movedは任せた日、作業したAIが作業要約で最後に名指しした日、質問した日・本人が答えた日のうち最も新しい日。questionは最後の質問と本人の答え。 */
export interface DelegatedItem {
  project_id: string; project_title: string; item_key: string; section: 'next' | 'open'; text: string;
  since: string; to: string | null; note: string | null; last_moved: string; stale: boolean;
  worked: { on: string; state: 'progressed' | 'maybe-done'; tool: string | null } | null;
  question: QuestionSummary | null;
  due: string | null;
  steps: { current: string; done: number; total: number } | null;
  references: NonNullable<NowItem['references']>;
}
export interface DelegatedList { today: string; items: DelegatedItem[]; unread: string[] }

/** 相手の名前を、大文字・小文字と全角・半角、空白の違いを無視して比べる形にする。 */
const fold = (value: string) => value.normalize('NFKC').replace(/[\s_-]+/g, '').toLowerCase();

/**
 * 本人が「AIに任せる」の印を付けた、片付いていない項目（進行中・休止中のプロジェクトとプロジェクト未定の行動）。任せた日の古い順。
 * toを指定すると、任せる相手がその名前の項目と、相手を決めていない項目だけにする。projectIdは統合元を指定しても統合先で読む。
 * 「いつかやる」へ移した項目は今は取り組まないので載せない。読めない項目一覧の置き場はunreadに返す（読み取りだけで書かない）。
 */
export async function listDelegated(config: HubConfig, options: { projectId?: string; to?: string; now?: Date } = {}): Promise<DelegatedList> {
  const vault = new Vault(config), today = todayIn(config.timezone, options.now), projects = await readProjects(config), merged = mergeTargets(projects);
  const scopes = [
    ...projects.filter(p => !merged.has(p.id) && lifecycleOf(p) !== 'done').map(p => ({ id: p.id, title: p.title })),
    { id: UNASSIGNED_SCOPE, title: UNASSIGNED_TITLE },
  ];
  const wanted = options.projectId === undefined ? undefined : options.projectId === UNASSIGNED_SCOPE ? UNASSIGNED_SCOPE : resolveProject(projects, options.projectId);
  const items: DelegatedItem[] = [], unread: string[] = [];
  for (const scope of scopes) {
    if (wanted !== undefined && scope.id !== wanted) continue;
    let list: NowItem[] | undefined;
    try { list = (await readNowItems(vault, scope.id))?.items; } catch { unread.push(scope.id); continue; }
    for (const i of list ?? []) {
      const d = i.delegation;
      if (!d || i.resolution !== null || i.someday) continue;
      if (options.to !== undefined && d.to !== undefined && fold(d.to) !== fold(options.to)) continue;
      items.push({
        project_id: scope.id, project_title: scope.title, item_key: i.key, section: i.section, text: `${i.label}${i.text}`,
        since: d.since, to: d.to ?? null, note: d.note ?? null, last_moved: delegationMoved(d, delegationActivity(i)), stale: delegationStale(d, delegationActivity(i), today),
        worked: i.worked ? { on: i.worked.on, state: i.worked.state, tool: i.worked.tool ?? null } : null,
        question: i.question ? questionSummary(i.question) : null,
        due: i.schedule?.due ?? null,
        steps: i.steps ? { current: stepsLabel(i.steps), done: i.steps.done, total: i.steps.items.length } : null,
        references: i.references ?? [],
      });
    }
  }
  items.sort((a, b) => a.since.localeCompare(b.since) || a.project_id.localeCompare(b.project_id) || a.item_key.localeCompare(b.item_key));
  return { today, items, unread };
}
