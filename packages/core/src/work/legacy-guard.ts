import { ItemUnchangedError } from '../item-resolutions.js';
import { answerUndoKind } from '../answer-undos.js';
import type { IntakeRequest } from '../intake/operations/index.js';
import type { Vault } from '../storage.js';
import { readActivation } from './activation.js';

/** 方針・プロジェクト案の却下を取り消しても、本人の項目や選択には書き込まない。 */
export function undoChangesItem(answer: string) {
  const kind = answerUndoKind(answer);
  return kind !== 'policy' && kind !== 'project';
}

/** 移行と同じ受付ロック、または書き込みロックを取った後で確かめる。 */
export async function assertLegacyWritable(vault: Vault) {
  const gate = await readActivation(vault);
  if (gate && gate.mode !== 'legacy') {
    throw new ItemUnchangedError('本人の項目は新版で管理しています。アプリを更新して最新の内容を確認してください。');
  }
}

// 旧端末の項目キーだけでは送信時の版を証明できない。受領済みの照合後、初めて実行するものだけを止める。
export async function guardLegacyIntake(vault: Vault, packet: IntakeRequest) {
  const op = packet.operation;
  if (op === 'work-change') return;
  let stop = op.startsWith('item-') || ['day-close', 'candidate-decline',
    'project-merge', 'project-unmerge', 'memo-split'].includes(op);
  if (op === 'answer-undo') stop = undoChangesItem(packet.answer_id);
  // 行動の訂正は、CLIと同じ書き込み側で訂正履歴の起点まで確認する。
  if (op === 'capture') stop = packet.kind === 'action';
  if (op === 'project-create') stop = packet.action_text !== undefined;
  if (op === 'client-preferences') {
    const groups = JSON.parse(packet.text).groups;
    stop = !!groups && ('today' in groups || 'today_all' in groups);
  }
  if (stop) await assertLegacyWritable(vault);
}
