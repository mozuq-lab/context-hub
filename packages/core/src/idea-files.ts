import type { CorrectionChain } from './corrections.js';
import type { EffectiveInput } from './effective-inputs.js';
import { hiddenBySplit, type MemoSplitState } from './memo-splits.js';
import { parseMarkdown, type Vault } from './storage.js';
import { dateLabel, generatedMarkdown, isGeneratedIntact, writeGeneratedLocked } from './views.js';
import type { HubConfig, Input, Receipt } from './types.js';

/** アイデアの分類に整理したメモのファイル（20_ideas/IDEA-*.md）。整理の確定と、メモを話ごとに分けた・やめたときに書く。 */
export function evidenceText(input: Input, config: HubConfig, prefix: string): string {
  return `入力: [${input.id}](${prefix}${input.path})\n出典: ${input.source}${input.tool ? ` / ${input.tool}` : ''}\n${input.happened_on !== undefined && input.recorded_at !== undefined ? `出来事の日付: ${input.happened_on}（本人が指定）\n記録日時: ${dateLabel(input.recorded_at, config.timezone)} ${config.timezone}\n` : `発生日時: ${dateLabel(input.occurred_at, config.timezone)} ${config.timezone}\n`}受信日時: ${dateLabel(input.received_at, config.timezone)} ${config.timezone}\n性質: ${input.origin}（未検証）\n`;
}
const ideaId = (chain: CorrectionChain) => `IDEA-${chain.root.id.slice(3)}`;
const ideaPath = (chain: CorrectionChain) => `20_ideas/${ideaId(chain)}.md`;
function ideaMeta(chain: CorrectionChain, receipt: Receipt) {
  return { schema_version: 1, generated_by: { model: receipt.llm.model, prompt_version: receipt.llm.prompt_version }, generated_at: receipt.organized_at, input_ids: [chain.root, ...chain.revisions].map(i => i.id), source: chain.root.source, occurred_at: chain.root.occurred_at, origin: chain.root.origin, verified: false, id: ideaId(chain) };
}
function ideaDocument(config: HubConfig, chain: CorrectionChain, input: Input, receipt: Receipt): string {
  const result = receipt.result!;
  const text = `# アイデア（AI生成・未検証）\n\n${result.summary}\n\n${evidenceText(input, config, '../')}\n帰属候補: ${result.project_candidates.map((candidate) => `${candidate.id} (${candidate.confidence})`).join(', ') || 'なし'}\n`;
  return generatedMarkdown({ ...ideaMeta(chain, receipt), category: 'idea', project_candidates: result.project_candidates }, text);
}
/** 整理の結果に合わせてアイデアのファイルを書く。訂正でアイデアでなくなったときは、分類を取り消した形にする。referenceは本人が資料にしたメモ（アイデアを作らない）。 */
export async function writeIdeaLocked(config: HubConfig, vault: Vault, chain: CorrectionChain, input: Input, receipt: Receipt, reference: boolean): Promise<{ path: string; conflict?: string } | undefined> {
  const result = receipt.result!;
  if (result.category === 'idea' && !reference) return writeGeneratedLocked(vault, ideaPath(chain), ideaDocument(config, chain, input, receipt));
  if (!chain.revisions.length || await vault.read(ideaPath(chain)) === undefined) return undefined;
  return writeGeneratedLocked(vault, ideaPath(chain), generatedMarkdown({ ...ideaMeta(chain, receipt), category: result.category, retracted: true }, `# アイデアの分類取消（AI生成・未検証）\n\n現在の分類候補: ${result.category}\n${result.summary}\n\n${[chain.root, ...chain.revisions].map(i => evidenceText(i, config, '../')).join('\n')}`));
}
/**
 * メモを話ごとに分けた・やめたときに、数えなくなった側のアイデアを取り消した形にし、数える側へ戻った方を元の形に戻す。
 * 今あるファイルだけを書き直し、手で書き換えたファイルには触れない。
 */
export async function rewriteIdeaLocked(config: HubConfig, vault: Vault, unit: EffectiveInput, state: MemoSplitState): Promise<void> {
  const { chain, receipt } = unit, path = ideaPath(chain), raw = await vault.read(path);
  if (raw === undefined || !isGeneratedIntact(raw) || receipt?.result?.category !== 'idea') return;
  const hidden = hiddenBySplit(state, chain.root), retracted = parseMarkdown(raw).meta.retracted === true;
  if (hidden === retracted) return;
  const input = [chain.root, ...chain.revisions].find(i => i.id === receipt.input_id) ?? chain.root;
  await vault.write(path, hidden ? generatedMarkdown({ ...ideaMeta(chain, receipt), category: 'idea', retracted: true }, `# アイデアの取り下げ（${state.splits.has(chain.root.id) ? '元のメモを話ごとに分けたため、分けたメモの方で扱います' : 'メモを分けるのをやめたため、元のメモの方で扱います'}）\n\n${receipt.result.summary}\n\n${evidenceText(input, config, '../')}`) : ideaDocument(config, chain, input, receipt));
}
