import type { Vault } from './storage.js';
import { parseMarkdown } from './storage.js';
import { actionSource, type ActionSource } from './actions.js';

/**
 * 本人の行動（kind: action）の入力か。項目に結び付けた記録（期日・手順など）が、本人の行動に付けたものか、AIの行に付けたものかを見分ける。
 * 入力IDは重ならず、原文の種類と元の行への参照は後から変わらないため、一度読んだ結果はプロセスの間覚えておく（記録を読むたびに原文を読み直さない）。
 */
const kinds = new Map<string, { action: boolean; from?: ActionSource }>();
export const isActionInput = (inputId: string): boolean => kinds.get(inputId)?.action === true;
function kindOf(meta: Record<string, unknown>): { action: boolean; from?: ActionSource } {
  if (meta.kind !== 'action') return { action: false };
  const from = actionSource({ kind: 'action', meta: meta.meta as Record<string, string> | undefined });
  return { action: true, ...(from ? { from } : {}) };
}
/** 行動の元の行を、新しい順にたどる（移すたびに入力が変わるため、移す前の行動・行動にする前の行まで）。先にlearnActionSourcesで覚えておく。 */
export function actionSources(from: ActionSource | undefined): ActionSource[] {
  const result: ActionSource[] = [], seen = new Set<string>();
  for (let next = from; next && !seen.has(next.input_id); next = kinds.get(next.input_id)?.from) { seen.add(next.input_id); result.push(next); }
  return result;
}
/** 行動の元の行を、actionSourcesでたどれるように、さかのぼれるところまで覚える。 */
export async function learnActionSources(vault: Vault, froms: readonly ActionSource[]): Promise<void> {
  const seen = new Set<string>();
  for (let next = [...froms]; next.length;) {
    await learnActionInputs(vault, next);
    for (const f of next) seen.add(f.input_id);
    next = next.flatMap(f => kinds.get(f.input_id)?.from ?? []).filter(f => !seen.has(f.input_id));
  }
}
/** 記録の根拠の入力の種類を覚える。まだ届いていない・読めない原文は覚えず、次に読むときに確かめ直す（それまではAIの行の記録として扱う）。 */
export async function learnActionInputs(vault: Vault, refs: readonly { input_id: string }[]): Promise<void> {
  const unknown = new Set(refs.map(r => r.input_id).filter(id => !kinds.has(id)));
  if (!unknown.size) return;
  for (const path of await vault.files('00_inbox')) {
    const id = /_(IN-[0-9A-HJKMNP-TV-Z]{26})\.md$/.exec(path)?.[1];
    if (id === undefined || !unknown.has(id)) continue;
    try { const { meta } = parseMarkdown((await vault.read(path))!); if (meta.id === id) kinds.set(id, kindOf(meta)); } catch { /* 読めない原文は覚えない。 */ }
  }
}
