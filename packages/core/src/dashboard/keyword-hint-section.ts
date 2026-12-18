import { rebuildKeywordHintsLocked } from '../project-keyword-hints.js';
import type { Vault } from '../storage.js';
import type { EffectiveInput } from '../effective-inputs.js';
import type { HubConfig, Project } from '../types.js';
import { plain } from './shared.js';

/**
 * HOMEの「キーワードの候補」の欄（候補がなければ空文字）。候補の一覧（アプリが読む派生物）もここで書く。
 * 語を加えるとプロジェクトの登録簿が変わり、帰属未確定のメモが次の整理で関連付け直されることを添える。
 * 一覧を作れなくてもHOMEは作り、「失敗と競合」に示す。
 */
export async function keywordHintSection(config: HubConfig, vault: Vault, problems: string[], options: { clock: Date; projects: Project[]; effective: EffectiveInput[] }): Promise<string> {
  let built;
  try { built = await rebuildKeywordHintsLocked(config, vault, options.clock, { projects: options.projects, effective: options.effective }); }
  catch (error) { problems.push(`- キーワードの候補を作れませんでした: ${plain(error instanceof Error ? error.message : String(error))}`); return ''; }
  for (const path of built.problems) problems.push(`- 「候補にしない」の記録を読めません: ${plain(path)}（その語は候補に出ることがあります。\`ctx doctor\`で確認してください）`);
  const { hints } = built;
  if (!hints.projects.length) return '';
  const lines = hints.projects.map(p => `- [${plain(p.title)}](10_projects/${p.project_id}/project.md)（手がかりのないメモ ${p.hintless}件）: ${p.hints.map(h => `${plain(h.term)}（${h.memos}件）`).join('、')}`);
  return `## キーワードの候補\n本人がプロジェクトを決めたメモのうち、名前・別名・キーワードが本文に出てこないもの（直近${hints.window_days}日）に繰り返し出る語です（モデルを使わずに拾っています）。加えると、プロジェクトを決めずに書いたメモをAIが結び付けやすくなり、まだ結び付いていないメモは次の整理で見直されます。アプリのプロジェクトの「呼び名とキーワード」か \`ctx project edit <id> --add-keyword <語>\` で加え、要らない語は \`ctx project keyword-hints <id> --dismiss <語> --confirm\` で候補から外してください。\n${lines.join('\n')}`;
}
