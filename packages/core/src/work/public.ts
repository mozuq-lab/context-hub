import type { HubConfig } from '../types.js';
import { readProjects, resolveProject } from '../projects.js';
import { inspectPeople, personIdSchema } from '../people.js';
import { readItemWaits, itemWaitingSchema } from '../item-waits.js';
import { readItemPromises, itemPromiseSchema } from '../item-promises.js';
import { readItemDelegations, itemDelegationSchema } from '../item-delegations.js';
import { readItemAgendas } from '../item-agendas.js';
import { Vault } from '../storage.js';
import { redactText, secretSettings, syncedSecretSettings, privacyPatternsPath } from '../secrets.js';
import { readWorkScreen } from './publication.js';
import { selectWork, type WorkView } from './views.js';

export interface WorkQuery { project_id?: string | null; query?: string; candidates?: boolean }

const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

function workMask(config: HubConfig, view: WorkView, names: string[], synced?: string) {
  const local = secretSettings(config);
  const shared = synced === undefined ? undefined : syncedSecretSettings(synced);
  const settings = { enabled: true, rules: [...secretSettings({}).rules, ...local.rules, ...(shared?.rules ?? [])] };
  // 元の印が別便で届く場合も、移行時の控えから相手名を拾う。
  const hidden = [...names, ...view.items.flatMap(i => {
    const marks = i.legacy_marks;
    if (!marks) return [i.waiting_for, i.delegated_to];
    const promise = itemPromiseSchema.optional().parse(marks.promise);
    return [i.waiting_for, i.delegated_to, itemWaitingSchema.optional().parse(marks.wait)?.who,
      itemDelegationSchema.optional().parse(marks.delegation)?.to, promise?.who, promise?.person,
      personIdSchema.optional().parse(marks.agenda)];
  })].filter((n): n is string => !!n).map(normalize);
  return (text: string) => {
    const folded = normalize(text);
    return hidden.some(n => folded.includes(n)) ? '（非公開）' : redactText(text, settings).text;
  };
}

/** 個人用の一覧をそのまま返さない。伏せる前の検索で非公開欄の内容を推測できないようにする。 */
export function publicWork(config: HubConfig, view: WorkView, names: string[], options: WorkQuery = {}, synced?: string) {
  return projectWork(view, workMask(config, view, names, synced), options);
}

function projectWork(view: WorkView, safe: (text: string) => string, options: WorkQuery) {
  const query = normalize(options.query ?? '').trim();
  const filtered = selectWork({
    ...view, items: view.items.map(i => ({ ...i, text: safe(i.text) })),
    // 結論も理由も検索対象にしない。決定の件数と参照先だけを示す。
    decisions: query ? [] : view.decisions, judgments: query ? [] : view.judgments,
    candidates: options.candidates ? view.candidates.map(c => ({ ...c, quote: safe(c.quote) })) : [],
  }, options);
  const source = (s: { input_id: string; revision: string }) => ({ input_id: s.input_id, revision: s.revision });
  return {
    schema_version: 1 as const, generation: view.generation, day: view.day, selection_scope: filtered.selection_scope,
    counts: filtered.counts, today: filtered.today,
    items: filtered.items.map(({ item_id, revision, kind, project_id, state, text, sources, due }) =>
      ({ item_id, revision, kind, project_id, state, text, sources: sources.map(source), ...(due ? { due } : {}) })),
    decisions: filtered.decisions.map(({ decision_id, item_id, project_id, sources }) =>
      ({ decision_id, project_id, ...(item_id ? { item_id } : {}), sources: sources.map(source) })),
    ...(options.candidates ? { candidates: filtered.candidates!.map(({ candidate_id, kind, project_id, quote, source_ref }) =>
      ({ candidate_id, kind, project_id, quote, unverified: true, source_ref: source(source_ref) })) } : {}),
  };
}

/** 端末の復旧確認では停止時の一覧も照合する。MCP・CLIには更新中の一覧を渡さない。 */
export async function readPublicWork(config: HubConfig, options: WorkQuery = {}, purpose: 'client' | 'handoff' = 'client') {
  const { screen, updating } = await readWorkScreen(config, purpose);
  if (!screen) return { schema_version: 1 as const, generation: null, day: null, updating: true, selection_scope: 'shared' as const,
    counts: { tasks: 0, questions: 0, decisions: 0 }, items: [], decisions: [], today: [], ...(options.candidates ? { candidates: [] } : {}) };
  const { select } = await shareWork(config, screen.view);
  const project_id = options.project_id ? resolveProject(await readProjects(config), options.project_id) : options.project_id;
  return { ...select({ ...options, project_id }), updating };
}

/** 引き継ぎも、相手と同期した検査規則を同じ一式から一度だけ確かめる。 */
export async function shareWork(config: HubConfig, view: WorkView) {
  const vault = new Vault(config);
  const [people, waits, promises, delegations, agendas, synced] = await Promise.all([
    inspectPeople(vault), readItemWaits(vault), readItemPromises(vault), readItemDelegations(vault), readItemAgendas(vault),
    vault.read(privacyPatternsPath),
  ]);
  if (people.issues.length || [waits, promises, delegations, agendas].some(r => r.problems.length)) {
    throw new Error('非公開の相手を確認できません。同期と記録を確認してください');
  }
  if (synced === undefined) throw new Error('秘密情報の検査規則が届いていません。Miniの更新と同期を確認してください');
  const names = [...people.people.flatMap(p => [p.id, p.name, ...p.aliases]), ...waits.records.map(r => r.waiting?.who),
    ...promises.records.map(r => r.promise?.who), ...delegations.records.map(r => r.delegation?.to),
    ...agendas.records.map(r => r.person)].filter((s): s is string => !!s);
  const safe = workMask(config, view, names, synced);
  return { safe, select: (options: WorkQuery) => projectWork(view, safe, options) };
}
