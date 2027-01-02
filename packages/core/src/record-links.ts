import { z } from 'zod';
import { Vault } from './storage.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { readIdeas } from './idea-links.js';
import { inspectPeople } from './people.js';
import { localDate } from './day-rule.js';
import { mergeTargets, readProjects } from './projects.js';
import { visibleText } from './tags.js';
import { readMemoSplitState } from './memo-splits.js';
import type { HubConfig, Project } from './types.js';

/**
 * メモ・作業要約の本文に本人が書いた [[ ]] リンク。モデルを使わずにコードで拾い、記録・アイデア・プロジェクト・人へ解決する。
 * 解決した一覧（90_system/record-links.json）から、記録の「この記録を指しているメモ」（逆リンク）と、プロジェクト・人を指しているメモを引ける。
 * リンクは本人が書いたつながりとして見せるだけで、帰属・関連の推定・NOW・整理用のモデルへ渡す資料には使わない（リンク先の本文も自動では渡さない）。
 *
 * 拾う規則（アプリの lib/core/record_links.dart と同じ。両方を変えるときは規則の例 rule-cases.json の record-link-* も直す）:
 * - [[先]]・[[先|表示名]]・[[先#見出し]]・[[先#見出し|表示名]]。先・見出し・表示名に [ ] と改行は含めない。先が空白だけのものは拾わない。
 * - ![[…]]（埋め込み）は添えたファイルの参照なので、リンクとしては拾わない。コードブロック（``` と ~~~）・インラインコード・URLの中は拾わない（#タグと同じ）。
 * - 先の解決は次の順。どれにも当たらなければ「解決できない」（missing）、名前が2つ以上に当たれば「どれか決められない」（ambiguous）。
 *   1. 先（最後の / より後、末尾の .md を除く）が IN-… の記録ID か「日付_IN-…」のファイル名なら、その記録（訂正のIDなら訂正した元の記録）。
 *   2. IDEA-… ならそのアイデア。
 *   3. それ以外は名前として、プロジェクト（ID・名前・別名。統合したプロジェクトは統合先）と登録した人（ID・名前・別名）を、
 *      NFKC・小文字・前後の空白を除き、続く空白を1つにそろえて比べる（{@link linkKey}）。
 * - 同じ記録から同じ先への複数のリンクは1つにまとめる。自分自身へのリンクは数えない。
 */
export const recordLinksPath = '90_system/record-links.json';
/** 一覧に載せるリンクと解決できないリンクの上限（アプリが1ファイルを読める大きさに収める）。 */
export const RECORD_LINKS_MAX = 5000;
export const UNRESOLVED_LINKS_MAX = 1000;
/** 1つのリンクの先の文字数の上限（これより長いものは拾わない）。 */
export const LINK_TARGET_CHARS = 200;

export interface ParsedLink { target: string; heading?: string; alias?: string }
const LINK = /(!?)\[\[([^\[\]\n\r]+?)\]\]/g;

/** 本文から [[ ]] リンクを出てきた順に拾う（同じ書き方は1つ）。 */
export function parseLinks(text: string): ParsedLink[] {
  if (!text.includes('[[')) return [];
  const result: ParsedLink[] = [], seen = new Set<string>();
  for (const m of visibleText(text).matchAll(LINK)) {
    if (m[1]) continue;
    const inner = m[2]!, bar = inner.indexOf('|'), body = bar < 0 ? inner : inner.slice(0, bar), alias = bar < 0 ? undefined : inner.slice(bar + 1).trim();
    const hash = body.indexOf('#'), target = (hash < 0 ? body : body.slice(0, hash)).trim(), heading = hash < 0 ? undefined : body.slice(hash + 1).trim();
    if (!target || Array.from(target).length > LINK_TARGET_CHARS) continue;
    const link: ParsedLink = { target, ...(heading ? { heading } : {}), ...(alias ? { alias } : {}) };
    const key = JSON.stringify(link);
    if (seen.has(key)) continue;
    seen.add(key); result.push(link);
  }
  return result;
}
/** 名前を比べる形（NFKC・小文字・前後の空白を除き、続く空白を1つに）。小文字化は#タグと同じく言語設定に依らない（İ は i に、ς は σ に）。 */
export const linkKey = (name: string): string => name.normalize('NFKC').replace(/İ/g, 'i').toLowerCase().replace(/ς/g, 'σ').replace(/\s+/gu, ' ').trim();
/** 先の文字列がIDの形なら種類とID（IN-…・日付_IN-…・IDEA-…。末尾の .md と前のフォルダーは除く）。 */
export function linkIdOf(target: string): { kind: 'input' | 'idea'; id: string } | undefined {
  const name = target.slice(target.lastIndexOf('/') + 1).replace(/\.md$/i, '');
  const input = /^(?:\d{4}-\d{2}-\d{2}_)?(IN-[0-9A-HJKMNP-TV-Z]{26})$/.exec(name);
  if (input) return { kind: 'input', id: input[1]! };
  const idea = /^(IDEA-[0-9A-HJKMNP-TV-Z]{26})$/.exec(name);
  return idea ? { kind: 'idea', id: idea[1]! } : undefined;
}

export const linkKinds = ['input', 'idea', 'project', 'person'] as const;
export type LinkKind = typeof linkKinds[number];
const inputId = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const recordLinkSchema = z.object({ from: inputId, kind: z.enum(linkKinds), id: z.string().min(1).max(60), text: z.string().min(1).max(LINK_TARGET_CHARS), heading: z.string().max(400).optional() }).strict();
export const unresolvedLinkSchema = z.object({ from: inputId, text: z.string().min(1).max(LINK_TARGET_CHARS), reason: z.enum(['missing', 'ambiguous']) }).strict();
export type RecordLink = z.infer<typeof recordLinkSchema>;
export type UnresolvedLink = z.infer<typeof unresolvedLinkSchema>;
/** 一覧。linksは解決したリンク（記録の古い順・本文に出てきた順）、unresolvedは解決できなかったリンク。*_totalは上限で切る前の件数。 */
export const recordLinksListSchema = z.object({
  schema_version: z.literal(1), links: z.array(recordLinkSchema).max(RECORD_LINKS_MAX), links_total: z.number().int().nonnegative(),
  unresolved: z.array(unresolvedLinkSchema).max(UNRESOLVED_LINKS_MAX), unresolved_total: z.number().int().nonnegative(),
}).strict();
export type RecordLinksList = z.infer<typeof recordLinksListSchema>;

/** 名前から先を引く表（プロジェクトと人）。同じ名前が2つ以上の先に当たるものは決められない。 */
export interface LinkTargets { inputs: Map<string, string>; ideas: Set<string>; names: Map<string, { kind: 'project' | 'person'; id: string }[]> }
export function linkTargets(units: readonly EffectiveInput[], ideaIds: Iterable<string>, projects: readonly Project[], people: readonly { id: string; name: string; aliases: string[] }[]): LinkTargets {
  const inputs = new Map<string, string>();
  for (const u of units) for (const i of [u.chain.root, ...u.chain.revisions]) inputs.set(i.id, u.chain.root.id);
  const names = new Map<string, { kind: 'project' | 'person'; id: string }[]>();
  const add = (name: string, target: { kind: 'project' | 'person'; id: string }) => {
    const key = linkKey(name);
    if (!key) return;
    const list = names.get(key) ?? [];
    if (!list.some(t => t.kind === target.kind && t.id === target.id)) list.push(target);
    names.set(key, list);
  };
  const merged = mergeTargets([...projects]);
  for (const p of projects) { const target = { kind: 'project' as const, id: merged.get(p.id) ?? p.id }; for (const name of [p.id, p.title, ...p.aliases]) add(name, target); }
  for (const p of people) for (const name of [p.id, p.name, ...p.aliases]) add(name, { kind: 'person', id: p.id });
  return { inputs, ideas: new Set(ideaIds), names };
}
/** 1つのリンクの先を解決する。 */
export function resolveLink(target: string, targets: LinkTargets): { kind: LinkKind; id: string } | { reason: 'missing' | 'ambiguous' } {
  const id = linkIdOf(target);
  if (id?.kind === 'input') { const root = targets.inputs.get(id.id); return root ? { kind: 'input', id: root } : { reason: 'missing' }; }
  if (id?.kind === 'idea') return targets.ideas.has(id.id) ? { kind: 'idea', id: id.id } : { reason: 'missing' };
  const found = targets.names.get(linkKey(target)) ?? [];
  return found.length === 1 ? found[0]! : { reason: found.length ? 'ambiguous' : 'missing' };
}

/** 一覧を組み立てる（書き込まない）。リンクを拾うのはメモと作業要約の本文（訂正があれば最新の訂正）。 */
export function buildRecordLinks(units: readonly EffectiveInput[], targets: LinkTargets): RecordLinksList {
  const links: RecordLink[] = [], unresolved: UnresolvedLink[] = [];
  const ordered = [...units].filter(u => u.chain.root.kind === 'memo' || u.chain.root.kind === 'work-summary')
    .sort((a, b) => Date.parse(a.chain.root.occurred_at) - Date.parse(b.chain.root.occurred_at) || a.chain.root.id.localeCompare(b.chain.root.id));
  for (const u of ordered) {
    const from = u.chain.root.id, seen = new Set<string>(), missed = new Set<string>();
    for (const link of parseLinks(u.chain.latest.text)) {
      const found = resolveLink(link.target, targets);
      if ('reason' in found) {
        // 同じメモの同じ名前（見出し・別の表示名で書き分けたもの）は1件に数える。
        if (!missed.has(linkKey(link.target))) { missed.add(linkKey(link.target)); unresolved.push({ from, text: link.target, reason: found.reason }); }
        continue;
      }
      const key = `${found.kind}\n${found.id}`;
      if ((found.kind === 'input' && found.id === from) || seen.has(key)) continue;
      seen.add(key);
      links.push({ from, kind: found.kind, id: found.id, text: link.target, ...(link.heading ? { heading: link.heading } : {}) });
    }
  }
  return { schema_version: 1, links: links.slice(0, RECORD_LINKS_MAX), links_total: links.length, unresolved: unresolved.slice(0, UNRESOLVED_LINKS_MAX), unresolved_total: unresolved.length };
}

/** Vaultから先を集めて一覧を組み立てる。 */
export async function computeRecordLinks(config: HubConfig, vault: Vault, inputs: { effective?: EffectiveInput[]; projects?: Project[] } = {}): Promise<RecordLinksList> {
  const units = inputs.effective ?? await readEffectiveInputs(config), projects = inputs.projects ?? await readProjects(config);
  const ideas = (await readIdeas(vault)).map(i => i.id), people = (await inspectPeople(vault)).people;
  // 話ごとに分けた元のメモを指すリンクも解決する（元のメモは残っている）。
  const splits = await readMemoSplitState(vault), split = splits.splits.size ? (await readEffectiveInputs(config, { split: 'all' })).filter(u => splits.splits.has(u.chain.root.id)) : [];
  return buildRecordLinks(units, linkTargets([...units, ...split], ideas, projects, people));
}
/** Writerロックを持つ呼び出し元から使う。一覧をアプリが読む派生物として書く（内容が変わったときだけ）。 */
export async function rebuildRecordLinksLocked(config: HubConfig, vault: Vault, inputs: { effective?: EffectiveInput[]; projects?: Project[] } = {}): Promise<RecordLinksList> {
  const list = await computeRecordLinks(config, vault, inputs), raw = JSON.stringify(list, null, 2) + '\n';
  if (await vault.read(recordLinksPath) !== raw) await vault.write(recordLinksPath, raw);
  return list;
}

/** 1つの記録の、指している先と、この記録を指しているメモ（逆リンク）。訂正のIDを指定したら元の記録で引く。 */
export function linksOf(list: RecordLinksList, target: { kind: LinkKind; id: string }): { outgoing: RecordLink[]; backlinks: RecordLink[] } {
  return {
    outgoing: target.kind === 'input' ? list.links.filter(l => l.from === target.id) : [],
    backlinks: list.links.filter(l => l.kind === target.kind && l.id === target.id),
  };
}

const kindLabels: Record<LinkKind, string> = { input: '記録', idea: 'アイデア', project: 'プロジェクト', person: '人' };
/**
 * `ctx links`とMCPのcontexthub_linksが返す文。targetは記録ID（IN-…）・アイデアID（IDEA-…）・「project:ID」・「person:ID」か、
 * [[ ]] に書くのと同じ名前。unresolvedを指定したら、解決できないリンクの一覧を返す。記録の題は本文の1行目（訂正があれば最新）。
 */
export async function linksReport(config: HubConfig, target: string | undefined, options: { unresolved?: boolean; hide?: (text: string) => string } = {}): Promise<string> {
  const vault = new Vault(config), units = await readEffectiveInputs(config), projects = await readProjects(config);
  const ideas = (await readIdeas(vault)).map(i => i.id), people = (await inspectPeople(vault)).people;
  const targets = linkTargets(units, ideas, projects, people), list = buildRecordLinks(units, targets);
  const byRoot = new Map(units.map(u => [u.chain.root.id, u]));
  const title = (id: string) => { const u = byRoot.get(id); if (!u) return id; const line = (options.hide?.(u.chain.latest.text) ?? u.chain.latest.text).split(/\r?\n/).map(l => l.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+)/, '').trim()).find(Boolean) ?? '（本文なし）'; return `${id}（${localDate(u.chain.root.occurred_at, config)}・${Array.from(line).length > 60 ? `${Array.from(line).slice(0, 59).join('')}…` : line}）`; };
  const names = new Map<string, string>([...projects.map(p => [`project\n${p.id}`, p.title] as const), ...people.map(p => [`person\n${p.id}`, p.name] as const)]);
  const label = (kind: LinkKind, id: string) => kind === 'input' ? `記録 ${title(id)}` : `${kindLabels[kind]} ${names.has(`${kind}\n${id}`) ? `${names.get(`${kind}\n${id}`)}（${id}）` : id}`;
  if (options.unresolved) {
    if (!list.unresolved_total) return '解決できない [[ ]] リンクはありません。';
    return [`解決できない [[ ]] リンク（${list.unresolved_total}件${list.unresolved_total > list.unresolved.length ? `。先頭の${list.unresolved.length}件` : ''}）:`,
      ...list.unresolved.map(l => `- [[${l.text}]] — ${l.reason === 'ambiguous' ? '名前が2つ以上に当たる（ほかと重ならない名前・別名か、記録・アイデアならIDで書くと決まります）' : '見つからない'} / ${title(l.from)}`)].join('\n');
  }
  if (!target) throw new Error('記録ID・アイデアID・project:ID・person:ID か名前を指定してください（解決できないリンクは --unresolved）');
  const prefixed = /^(project|person):(.+)$/.exec(target);
  // 統合したプロジェクトのIDは統合先で引く（リンクは統合先に結んである）。登録のないプロジェクト・人は見つからないとする。
  const merged = mergeTargets(projects);
  const found = prefixed
    ? (prefixed[1] === 'project' ? projects.some(p => p.id === prefixed[2]) : people.some(p => p.id === prefixed[2])) ? { kind: prefixed[1] as LinkKind, id: prefixed[1] === 'project' ? merged.get(prefixed[2]!) ?? prefixed[2]! : prefixed[2]! } : { reason: 'missing' as const }
    : resolveLink(target, targets);
  if ('reason' in found) return found.reason === 'ambiguous' ? `「${target}」は2つ以上の先に当たります。project:ID か person:ID で指定してください。` : `「${target}」に当たる記録・アイデア・プロジェクト・人が見つかりません。`;
  const { outgoing, backlinks } = linksOf(list, found);
  return [label(found.kind, found.id),
    ...(found.kind === 'input' ? ['', `この記録が指している先（${outgoing.length}件）:`, ...outgoing.map(l => `- ${label(l.kind, l.id)}${l.heading ? ` #${l.heading}` : ''}`)] : []),
    '', `この${kindLabels[found.kind]}を [[ ]] で指しているメモ（${backlinks.length}件）:`, ...backlinks.map(l => `- ${title(l.from)}`),
    '', '本人がメモに書いたつながりです。AIの推定した関連ではありません。'].join('\n');
}
