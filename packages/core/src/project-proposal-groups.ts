import { normalizeName } from './projects.js';
import type { ProjectProposal } from './types.js';

/** 名前がもう一方の名前に含まれるだけで同じ対象と見なすときの、含まれる側の名前の最小の長さ（文字数）。短い語の偶然の一致ではまとめない。 */
export const RELATED_NAME_MIN_CHARS = 4;
/** キーワードの重なりで同じ対象と見なすときの、共通のキーワードの最小の数。 */
export const RELATED_KEYWORDS_MIN = 2;
/** キーワードの重なりで同じ対象と見なすときの、共通のキーワードの最小の割合（共通の語の数÷どちらかにある語の数）。 */
export const RELATED_KEYWORDS_RATIO = 0.6;
/** キーワードが重なる案を同じ対象と見なすのに要る、名前の似かた（titleSimilarity）の最小の値。 */
export const RELATED_TITLE_SIMILARITY = 0.5;
/** 1組にまとめる案の上限（代表を除く）。1回の判断でまとめられる案の上限と同じ。 */
export const PROPOSAL_GROUP_MAX = 20;
/** 比べる案の名前・別名と、あればキーワード。キーワードのない比較は名前と別名だけで決まる。 */
export type ProposalNames = Pick<ProjectProposal, 'title' | 'aliases'> & { keywords?: readonly string[] };
type Names = ProposalNames;

/**
 * 2つのプロジェクト案が同じ対象を指すと見なせるか。
 * - 名前・別名のどれかが一致する（承認済みのプロジェクトと重なるかどうかの判定と同じ）。
 * - 一方の名前（RELATED_NAME_MIN_CHARS文字以上）が、もう一方の名前に含まれる。
 * - キーワードの大半が同じで（RELATED_KEYWORDS_MIN個以上が共通し、共通の語がどちらかにある語のRELATED_KEYWORDS_RATIO以上）、
 *   名前も似ている（titleSimilarityがRELATED_TITLE_SIMILARITY以上）。同じ話のメモから、名前の言い回しだけが違う案が別々にできた場合に当たる。
 * 別名は一致だけを見る。「アプリ開発」のような広い語の別名がほかの案の名前に含まれても、別の取り組みをまとめない。
 * キーワードだけ、名前の似かただけではまとめない（広い語のキーワードや、「英語学習アプリ」と「中国語学習アプリ」のような型の同じ名前が多いため）。
 */
export function relatedProposals(a: Names, b: Names): boolean {
  return relatedKeys(nameKeys(a), nameKeys(b));
}
/** 名前を比べるための文字bi-gramの集合（NFKC・小文字にし、記号と空白を除く）。 */
function titleGrams(title: string): Set<string> {
  const chars = Array.from(normalizeName(title).replace(/[^\p{L}\p{N}]+/gu, '')), grams = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i++) grams.add(chars[i]! + chars[i + 1]!);
  return grams;
}
function dice(x: Set<string>, y: Set<string>): number {
  if (!x.size || !y.size) return 0;
  let shared = 0; for (const g of x) if (y.has(g)) shared++;
  return 2 * shared / (x.size + y.size);
}
/** 名前の似かた（文字bi-gramのDice係数、0〜1）。1文字の名前は比べられないので0。 */
export function titleSimilarity(a: string, b: string): number {
  return dice(titleGrams(a), titleGrams(b));
}
/** 比べるために正規化した名前とキーワード。何件も比べるときは、案ごとに1回だけ作る。 */
interface NameKeys { title: string; names: Set<string>; contained: boolean; keywords: Set<string>; grams: Set<string> }
function nameKeys(proposal: Names): NameKeys {
  const title = normalizeName(proposal.title);
  return {
    title, names: new Set([proposal.title, ...proposal.aliases].map(normalizeName).filter(Boolean)), contained: [...title].length >= RELATED_NAME_MIN_CHARS,
    keywords: new Set((proposal.keywords ?? []).map(normalizeName).filter(Boolean)), grams: titleGrams(proposal.title),
  };
}
function relatedKeys(a: NameKeys, b: NameKeys): boolean {
  for (const name of a.names) if (b.names.has(name)) return true;
  if ((a.contained && b.title.includes(a.title)) || (b.contained && a.title.includes(b.title))) return true;
  let shared = 0; for (const keyword of a.keywords) if (b.keywords.has(keyword)) shared++;
  return shared >= RELATED_KEYWORDS_MIN && shared >= RELATED_KEYWORDS_RATIO * (a.keywords.size + b.keywords.size - shared) && dice(a.grams, b.grams) >= RELATED_TITLE_SIMILARITY;
}

export interface ProposalGroup<T> { representative: T; duplicates: T[] }
/**
 * 同じ対象を指す案を組にまとめる。
 * まだ組に入っていない案のうち、ほかの案と最も多く重なる案を代表にする。同数なら名前の短い案、次に古い案、最後にIDの順で決める。
 * 組に入れるのは、代表と直接重なる案だけ（AとB、BとCが重なっても、AとCが重ならなければ、Aを代表にする組へCを入れない）。
 * 重なりをたどってまとめると、広い名前の案を介して別の取り組みが1組になるため。
 * まとめた案（duplicates）は古い順にPROPOSAL_GROUP_MAX件までとし、残りは次の組で扱う。組は最も古い案が古い順に返す。
 * 結果は渡す順に依存しない。
 */
export function groupProposals<T extends { id: string; proposal: Names; generatedAt: string }>(items: T[]): ProposalGroup<T>[] {
  const keys = items.map(item => nameKeys(item.proposal)), related = items.map(() => items.map(() => false));
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) related[i]![j] = related[j]![i] = relatedKeys(keys[i]!, keys[j]!);
  const age = (item: T) => Date.parse(item.generatedAt) || 0, older = (a: T, b: T) => age(a) - age(b) || a.id.localeCompare(b.id);
  const length = keys.map(key => [...key.title].length);
  // まだ組に入っていない案と、その案が重なる、まだ組に入っていない案の数。
  const free = new Set(items.keys()), links = related.map(row => row.filter(Boolean).length);
  const take = (i: number) => { free.delete(i); related[i]!.forEach((linked, j) => { if (linked) links[j]!--; }); };
  const groups: (ProposalGroup<T> & { oldest: T })[] = [];
  while (free.size) {
    const lead = [...free].sort((i, j) => links[j]! - links[i]! || length[i]! - length[j]! || older(items[i]!, items[j]!))[0]!;
    const members = [...free].filter(j => related[lead]![j]).sort((i, j) => older(items[i]!, items[j]!)).slice(0, PROPOSAL_GROUP_MAX);
    for (const i of [lead, ...members]) take(i);
    const duplicates = members.map(i => items[i]!);
    groups.push({ representative: items[lead]!, duplicates, oldest: [items[lead]!, ...duplicates].sort(older)[0]! });
  }
  return groups.sort((a, b) => older(a.oldest, b.oldest)).map(({ representative, duplicates }) => ({ representative, duplicates }));
}
