import type { Input } from './types.js';

/** 本文の由来。操作の種類や、本人の確認が必要な操作を許す根拠にはしない。 */
export const authorships = ['person', 'agent', 'mixed', 'unknown'] as const;
export type Authorship = typeof authorships[number];

export const CLIENT_TOOL = 'context-hub-client';
export const AI_SOURCES: ReadonlySet<string> = new Set(['mac-agent', 'linux-agent', 'windows-agent', 'ai-agent']);
// アプリの通常の保存には、作業ツールの名前と、操作のUUID付きの出典がそろう。
const appSource = /^context-hub-client\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// quickaddとdiscordは、その入力経路があった版で保存したメモの出典。
const personalSources = new Set(['cli', 'file', 'stdin', 'quickadd', 'discord']);

type Source = Pick<Input, 'kind' | 'source' | 'tool' | 'meta' | 'origin' | 'authorship' | 'split_from'>;

/**
 * 保存時にも、生成元の欄のない前の版を読むときにも同じ規則を使う。
 * 本人が保存を押しても、対話を含むまとめや調べものの本文を本人の言葉とはしない。
 * アプリの見慣れない保存方法や、分けたときに生成元の印を失った古いメモは不明とする。
 */
export function inputAuthorship(input: Source): Authorship {
  const { kind, source, tool, meta, authorship } = input;
  if (kind === 'work-summary' || input.origin === 'ai-self-report' || AI_SOURCES.has(source)) return 'agent';
  if (meta?.capture_mode === 'guided' || meta?.capture_mode === 'insight-answer') return 'mixed';
  if (meta?.capture_mode === 'research' || meta?.research_id !== undefined || meta?.git_draft !== undefined) return 'agent';
  if (authorship && authorship !== 'person') return authorship;
  if (meta?.authorship === 'agent' || meta?.authorship === 'mixed') return meta.authorship;
  if ((meta?.authorship !== undefined && meta.authorship !== 'person') || (input.split_from && !authorship)) return 'unknown';
  // 訂正のtoolは元のメモから引き継ぐ。訂正を書いた経路はsourceで分かる。
  const correction = kind === 'correction';
  if (appSource.test(source) && (correction || tool === CLIENT_TOOL)) {
    return !meta || Object.keys(meta).every(key => key === 'authorship') ? 'person' : 'unknown';
  }
  if (personalSources.has(source) && (correction || tool === undefined) && meta?.capture_mode === undefined) return 'person';
  return 'unknown';
}

/** 整理の要約は訂正前の文も材料にするため、途中の版も含め、すべて本人の言葉と分かるものだけを使う。 */
export function chainAuthorship(chain: { root: Input; revisions: Input[] }): Authorship {
  const kinds = new Set([chain.root, ...chain.revisions].map(inputAuthorship));
  return kinds.has('unknown') ? 'unknown' : kinds.size === 1 ? inputAuthorship(chain.root) : 'mixed';
}
