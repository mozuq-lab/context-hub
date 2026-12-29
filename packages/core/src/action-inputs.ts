import type { Vault } from './storage.js';
import { parseMarkdown } from './storage.js';

/**
 * 本人の行動（kind: action）の入力か。項目に結び付けた記録（期日・手順など）が、本人の行動に付けたものか、AIの行に付けたものかを見分ける。
 * 入力IDは重ならず、原文の種類は後から変わらないため、一度読んだ結果はプロセスの間覚えておく（記録を読むたびに原文を読み直さない）。
 */
const kinds = new Map<string, boolean>();
export const isActionInput = (inputId: string): boolean => kinds.get(inputId) === true;
/** 記録の根拠の入力の種類を覚える。まだ届いていない・読めない原文は覚えず、次に読むときに確かめ直す（それまではAIの行の記録として扱う）。 */
export async function learnActionInputs(vault: Vault, refs: readonly { input_id: string }[]): Promise<void> {
  const unknown = new Set(refs.map(r => r.input_id).filter(id => !kinds.has(id)));
  if (!unknown.size) return;
  for (const path of await vault.files('00_inbox')) {
    const id = /_(IN-[0-9A-HJKMNP-TV-Z]{26})\.md$/.exec(path)?.[1];
    if (id === undefined || !unknown.has(id)) continue;
    try { const { meta } = parseMarkdown((await vault.read(path))!); if (meta.id === id) kinds.set(id, meta.kind === 'action'); } catch { /* 読めない原文は覚えない。 */ }
  }
}
