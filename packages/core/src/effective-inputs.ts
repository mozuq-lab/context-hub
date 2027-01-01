import { nowText } from './markdown-text.js';
import { readCorrectionChains, type CorrectionChain } from './corrections.js';
import { readReceipts } from './views.js';
import { hash, Vault } from './storage.js';
import { applyAssociations } from './associations.js';
import { groundExtractedHistory, groundExtractedStatuses } from './llm.js';
import { hiddenBySplit, readMemoSplitState } from './memo-splits.js';
import type { HubConfig, Input, OrganizeResult, Receipt } from './types.js';
export interface EffectiveInput {
  /** 読み取り時にのみ合成する。旧形式の項目や受付結果に混ぜない。 */
  topics?: import('./topic-projects.js').TopicAssignment[];
  topicBindings?: import('./topic-projects.js').TopicBinding[];
  chain: CorrectionChain; receipt?: Receipt; pendingCorrection: boolean;
  /** 資料にしたメモ。棚から外した後も自動送信はしない。 */ referenceOnly?: boolean;
  /** いまの定義一覧での関連付けがまだなく、前回の定義一覧での関連付けで表示しているときの、関連付け前の帰属候補（再関連付けの要否の判定に使う）。 */
  previousAssociation?: { baseCandidates: { id: string; confidence: number }[] };
}
export function effectiveFromChains(chains: CorrectionChain[], receipts: Receipt[]): EffectiveInput[] {
  const byId = new Map(receipts.map(r => [r.input_id,r]));
  return chains.map(chain => {
    const receipt = [chain.root,...chain.revisions].map(i => byId.get(i.id)).filter((r):r is Receipt => r?.status === 'organized').at(-1);
    // 行動（action）は整理せず最新の文面をそのまま使うため、訂正は届いた時点で反映済みとする。
    return { chain,receipt,pendingCorrection:chain.root.kind !== 'action' && chain.revisions.length > 0 && receipt?.input_id !== chain.latest.id };
  });
}
// Writerへ渡された同じスナップショットから有効解釈を選ぶ。
export function effectiveFromInputs(inputs: Input[], receipts: Receipt[]): EffectiveInput[] {
  const children = new Map(inputs.filter(i => i.corrects_input_id).map(i => [i.corrects_input_id!,i]));
  const chains = inputs.filter(i => i.kind !== 'correction').map(root => {
    const revisions: Input[] = []; let latest = root; const seen = new Set([root.id]);
    while (children.has(latest.id)) { latest = children.get(latest.id)!; if (seen.has(latest.id)) throw new Error('訂正履歴が循環しています'); seen.add(latest.id); revisions.push(latest); }
    return { root,revisions,latest,evidenceHash:'' };
  });
  return effectiveFromChains(chains,receipts);
}
/**
 * 有効な解釈の一覧。話ごとに分けている元のメモと、分けるのをやめたメモは含めない（同じ話を二重に数えない。memo-splits.ts）。
 * splitにallを渡すと含める（記録そのものを確かめる・元のメモの帰属を知るとき）。
 */
export async function readEffectiveInputs(config: HubConfig, options: { split?: 'all' } = {}): Promise<EffectiveInput[]> {
  const chains = await readCorrectionChains(config), receipts = await readReceipts(config), vault = new Vault(config);
  const state = options.split === 'all' ? undefined : await readMemoSplitState(vault);
  const result = effectiveFromChains(chains,receipts).filter(e => !state || !hiddenBySplit(state,e.chain.root));
  for (const {chain,receipt} of result) {
    if (!receipt) continue;
    const evidence = [chain.root,...chain.revisions], index = evidence.findIndex(i => i.id === receipt.input_id), input = evidence[index];
    const raw = await vault.read(input.path);
    if (receipt.input_hash && (raw === undefined || hash(raw) !== receipt.input_hash)) throw new Error('有効解釈の原文ハッシュが一致しません');
    if (index > 0) {
      const subset = evidence.slice(0,index+1), parts:string[]=[];
      for (const input of subset) { const raw = await vault.read(input.path); if (raw === undefined) throw new Error('訂正根拠がありません'); parts.push(`${input.id}:${hash(raw)}`); }
      if (receipt.root_input_id !== chain.root.id || JSON.stringify(receipt.evidence_ids) !== JSON.stringify(subset.map(i=>i.id)) || receipt.evidence_hash !== hash(parts.join('\n'))) throw new Error('訂正解釈と根拠が一致しません');
    }
  }
  return applyAssociations(config,result);
}
/** 処理記録を読めないときの代わりの一覧（関連付けなし）。数えるメモはreadEffectiveInputsと同じ。 */
export async function readUnlinkedInputs(config: HubConfig): Promise<EffectiveInput[]> {
  const state = await readMemoSplitState(new Vault(config));
  return effectiveFromChains(await readCorrectionChains(config), []).filter(e => !hiddenBySplit(state, e.chain.root));
}
export function correctionNotice(effective: EffectiveInput): string {
  const {chain,pendingCorrection} = effective;
  return chain.revisions.length ? `${pendingCorrection ? '訂正未反映（旧解釈を表示・最新とは限りません）' : '訂正反映済み'}: ${[chain.root,...chain.revisions].map(i=>`[${i.id}](${i.path})（出典:${nowText(i.source)} / ${i.occurred_at}）`).join(' → ')}` : '';
}

/**
 * 整理結果の抽出項目を、その結果を作った根拠（元の入力から整理した入力まで）の原文の印と照合する。
 * NOW・経緯・ふりかえりで同じ基準を使い、古い・手で変えた処理記録のモデルの申告をそのまま信じない。
 * organizedInputIdは結果を作った入力（元の入力か訂正）のID。
 */
export function groundedResult(chain: CorrectionChain, organizedInputId: string, result: OrganizeResult): OrganizeResult {
  const input = chain.root, index = [chain.root, ...chain.revisions].findIndex(i => i.id === organizedInputId);
  if (!chain.revisions.length) return groundExtractedStatuses(input, result);
  const bound = { ...chain, revisions: chain.revisions.slice(0, Math.max(0, index)), latest: organizedInputId === input.id ? input : chain.revisions[index - 1] ?? input };
  return groundExtractedHistory(bound, result);
}
