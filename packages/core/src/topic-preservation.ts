import { actionSource } from './actions.js';
import { readCandidateDeclines } from './candidate-declines.js';
import { readInputs } from './capture.js';
import { readClientPreferences } from './client-preferences.js';
import type { EffectiveInput } from './effective-inputs.js';
import { readItemUnfolds } from './item-folds.js';
import { itemKey, readItemResolutions, UNASSIGNED_SCOPE } from './item-resolutions.js';
import { readItemSchedules } from './item-schedules.js';
import { redactText, secretSettings } from './secrets.js';
import { readOncePerLock, type Vault } from './storage.js';
import { newTopicBindings, type TopicBinding } from './topic-projects.js';
import type { ExtractionSegment, HubConfig, Project } from './types.js';

/** 未所属の提案は一覧と同じ伏せ字・空白・文字数で、本人が操作したときのキーに照合する。 */
export function unassignedSuggestion(config: HubConfig, text: string): string {
  const settings = secretSettings(config);
  const value = settings.enabled ? redactText(text, settings).text : text;
  return [...value.trim().replace(/\s+/g, ' ')].slice(0, 400).join('');
}

const keyOf = (id: string, text: string) => itemKey(UNASSIGNED_SCOPE, 'next', id, text);

/** 一覧は件数に上限があり、行動にした元の提案や片付けた行も消える。本人の記録を直接調べる。 */
async function preservedKeys(vault: Vault): Promise<Set<string> | undefined> {
  return readOncePerLock(vault.config, 'unassigned-topic-keys', ['00_inbox', '90_system'], async () => {
    const keys = new Set<string>();
    const add = (item: { project_id: string; item_key: string }) => {
      if (item.project_id === UNASSIGNED_SCOPE) keys.add(item.item_key);
    };
    const groups = (await readClientPreferences(vault))?.groups;
    const selection = (groups?.today_all ?? groups?.today)?.value;
    selection?.picks.forEach(add);
    selection?.carry?.forEach(add);
    const schedules = await readItemSchedules(vault, { raw: true });
    const declined = await readCandidateDeclines(vault);
    const unfolded = await readItemUnfolds(vault);
    if (schedules.problems.length || declined.problems.length || unfolded.problems.length) return;
    schedules.records.forEach(add);
    for (const record of declined.records) record.items.forEach(add);
    for (const record of unfolded.records) if (record.scope === UNASSIGNED_SCOPE) keys.add(record.key);
    (await readItemResolutions(vault, { raw: true })).forEach(add);
    for (const input of await readInputs(vault.config)) {
      if (input.about_item) add(input.about_item);
      // 期日などは引き取った行動側に付く。元の提案も再掲しない。
      const from = actionSource(input);
      if (from) keys.add(from.key ?? keyOf(from.input_id, from.text));
    }
    return keys;
  });
}

/** 本人の操作がない話題だけを新たに結び付ける。記録を確認できない間は自動移動を保留する。 */
export async function movableTopicBindings(vault: Vault, unit: EffectiveInput, projects: Project[]): Promise<TopicBinding[]> {
  const bindings = newTopicBindings(unit, projects);
  if (!bindings.length) return [];
  const keys = await preservedKeys(vault).catch(() => undefined);
  if (!keys) return [];
  return bindings.filter(({ start, end }) => {
    const segment = unit.receipt?.result?.segments?.find(s => s.source_ref.start === start && s.source_ref.end === end);
    if (!segment) return false;
    if (segment.role !== 'task_candidate') return true;
    return !keys.has(keyOf(unit.chain.root.id, unassignedSuggestion(vault.config, segment.quote)));
  });
}

/**
 * 別の行を外して読み直したときも、未所属で本人が操作した根拠は元の関連先を保つ。
 * 補完した名前・モデルが直接返した所属の両方が対象。生成順ではなく版と引用の位置で合わせる。
 * 読み直しを確定するロック内で、モデルの応答を待つ間の操作も確かめる。
 */
export async function preserveRereadTopicsLocked(vault: Vault, unit: EffectiveInput, segments: ExtractionSegment[]): Promise<void> {
  const previous = unit.receipt?.result?.segments, topics = unit.topics;
  if (!previous || !topics || unit.chain.root.project) return;
  const loose = previous.filter((s, i) => s.role === 'task_candidate' && topics[i]?.owner === null && !topics[i]?.suppressed);
  if (!loose.length) return;
  const keys = await preservedKeys(vault).catch(() => undefined);
  for (const segment of segments) {
    const { input_id, revision, start, end } = segment.source_ref;
    const old = loose.find(s => s.source_ref.input_id === input_id && s.source_ref.revision === revision &&
      s.source_ref.start === start && s.source_ref.end === end && s.quote === segment.quote);
    if (!old || (keys && !keys.has(keyOf(input_id, unassignedSuggestion(vault.config, old.quote))))) continue;
    if (old.project_candidates) segment.project_candidates = [...old.project_candidates];
    else delete segment.project_candidates;
  }
}
