import { actionSection, actionSource, type ActionSource } from '../actions.js';
import type { CorrectionChain } from '../corrections.js';
import { proposalFoldKey } from '../item-folds.js';
import { itemKey, type MergeWindow, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { splitSuccessors, type MemoSplitState } from '../memo-splits.js';
import { hash } from '../storage.js';
import type { Input } from '../types.js';
import type { WorkItem } from './model.js';

type Source = WorkItem['sources'][number];

/** 旧版では引用位置がない。本文中で一意に見つかるときだけ範囲を絞り、ほかは原文全体への参照として残す。 */
export function legacySource(root: Input, version: Input, quote?: string): Source {
  const text = version.text.replace(/\r\n?/g, '\n'), at = quote ? text.indexOf(quote) : -1;
  if (quote && at >= 0 && at === text.lastIndexOf(quote)) {
    const start = [...text.slice(0, at)].length;
    return { input_id: root.id, revision: version.id, start, end: start + [...quote].length };
  }
  return { input_id: root.id, revision: version.id, start: 0, end: [...text].length };
}

/** 引き取ったAIの行の別名。分割・統合後も元の入力と行の両方が一致したキーだけを使う。 */
function adoptionKeys(from: ActionSource, scopes: string[], merged: Map<string, string>, splits: MemoSplitState): string[] {
  const ids = [from.input_id, ...splitSuccessors(splits, from.input_id)], keys = new Set<string>();
  if (from.key) keys.add(from.key);
  for (const scope of scopes) {
    if (!from.key) {
      for (const id of ids) keys.add(scope === UNASSIGNED_SCOPE ? itemKey(scope, 'next', id, from.text) : proposalFoldKey(scope, id, from.text));
      continue;
    }
    for (const section of ['next', 'open'] as const) {
      if (itemKey(scope, section, from.input_id, from.text) !== from.key) continue;
      for (const id of ids) keys.add(itemKey(merged.get(scope) ?? scope, section, id, from.text));
    }
  }
  return [...keys];
}

/**
 * 旧版は移すたびに行動の入力を作る。本人が最初に作った行動のIDで数え、名前と置き場は移した先を使う。
 * 元のメモ1件から別々の行動を作れるので、メモのIDや同じ文面だけではまとめない。
 */
export function legacyActions(chains: CorrectionChain[], scopes: string[], merged: Map<string, string>, windows: Map<string, MergeWindow[]>, splits: MemoSplitState, problems: string[]) {
  const byId = new Map(chains.map(c => [c.root.id, c])), actions = chains.filter(c => c.root.kind === 'action');
  const next = new Map<string, CorrectionChain>(), moved = new Set<string>(), branches = new Set<string>();
  for (const chain of actions) {
    const from = actionSource(chain.root), before = from && byId.get(from.input_id);
    if (before?.root.kind !== 'action') continue;
    if (next.has(before.root.id)) branches.add(before.root.id);
    next.set(before.root.id, chain);
  }
  for (const id of branches) {
    next.delete(id);
    problems.push('移動先が複数あるため行動を分けて表示します。' + id);
  }
  for (const chain of next.values()) moved.add(chain.root.id);

  const items: WorkItem[] = [], aliases = new Map<string, WorkItem>(), ambiguous = new Set<string>();
  const visited = new Set<string>(), currentInputs = new Set<string>(), owners = new Map<string, WorkItem>();
  for (const first of actions) {
    if (moved.has(first.root.id)) continue;
    const keys = new Set<string>(), sources: Source[] = [];
    const from = actionSource(first.root), previous = from && byId.get(from.input_id);
    if (from && previous?.root.kind !== 'action') {
      for (const key of adoptionKeys(from, scopes, merged, splits)) keys.add(key);
      if (previous) {
        // 引き取り後の訂正で採用時の判断を置き換えない。
        const original = [previous.root, ...previous.revisions].filter(i => Date.parse(i.received_at) <= Date.parse(first.root.received_at)).at(-1) ?? previous.root;
        sources.push(legacySource(previous.root, original, from.text));
        if (original.id !== previous.latest.id) sources.push(legacySource(previous.root, previous.latest, from.text));
      } else problems.push('引き取り元の原文が見つかりません。' + from.input_id);
    }
    const path: string[] = [];
    let current = first;
    for (;;) {
      const { root, latest, revisions } = current, scope = root.project ?? UNASSIGNED_SCOPE, section = actionSection(root);
      const target = merged.get(scope) ?? scope, old = actionSource(root);
      path.push(root.id);
      visited.add(root.id);
      if (old?.key) keys.add(old.key);
      keys.add(hash(root.source_event_id));
      const former = [...windows.values()].flat().filter(w => w.from === scope && w.end >= Date.parse(root.received_at));
      for (const version of [root, ...revisions]) {
        keys.add(itemKey(scope, section, root.id, version.text));
        keys.add(itemKey(target, section, root.id, version.text));
        for (const w of former) keys.add(itemKey(w.into, section, root.id, version.text));
      }
      sources.push(legacySource(root, latest));
      const move = next.get(root.id);
      if (!move) break;
      current = move;
    }
    const { root, latest } = current;
    const item: WorkItem = {
      item_id: 'WI-' + first.root.id.slice(3), revision: 1, legacy: true,
      project_id: root.project ? merged.get(root.project) ?? root.project : null, kind: actionSection(root) === 'open' ? 'question' : 'task',
      state: 'open', text: latest.text, sources, marks: [], legacy_keys: [...keys].sort(),
    };
    currentInputs.add(root.id);
    items.push(item);
    for (const id of path) owners.set(id, item);
    for (const key of keys) {
      if (aliases.has(key)) ambiguous.add(key);
      aliases.set(key, item);
    }
  }
  if (visited.size !== actions.length) throw new Error('行動の移動履歴に循環があります');
  // 同じイベントIDが異なる出典で使われた場合など、どちらを指すか決められないキーは勝手に割り当てない。
  for (const key of ambiguous) {
    aliases.delete(key);
    problems.push('複数の行動を指す旧項目キーがあります。' + key);
  }
  return { items, aliases, owners, currentInputs };
}
