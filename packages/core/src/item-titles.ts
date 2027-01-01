import { z } from 'zod';
import { hash, type Vault } from './storage.js';
import type { OrganizeResult } from './types.js';

/**
 * AIが拾った次の一手・未解決・提案に付ける、一覧用の短い見出し（AI生成）。整理（AIの読み取り）のときに同じ呼び出しで書かせ、もとの文は変えない。
 * - 行の本文（項目キー・照合・NOW.md・別のAIへ渡す資料）には使わない。項目一覧（now-items）のtitleにだけ載せ、読む側はもとの文も見られるようにする。
 * - 処理記録には入れず、本文のハッシュと見出しの組を1つのファイルにためる。同じ文面の行なら、作業要約が届き直しても「やることに確定」した後も同じ見出しが付く。
 * - 見出しは補助なので、形の崩れたもの・長すぎるもの・本文にない数字のあるものは捨て、整理は成功させる。この版より前に読んだメモの行には付かない。
 */
export const ITEM_TITLE_CHARS = 30;
/** ためておく数の上限。超えたら古い順に捨てる（捨てた行は長い文面のまま出る）。 */
export const ITEM_TITLES_MAX = 3000;
export const itemTitlesPath = '90_system/item-titles.json';
export const itemTitleSchema = z.string().min(1).max(ITEM_TITLE_CHARS * 2);
const itemTitlesSchema = z.object({ schema_version: z.literal(1), titles: z.array(z.tuple([z.string().regex(/^[a-f0-9]{24}$/), itemTitleSchema])) }).strict();
export interface ItemTitle { text: string; title: string }

const chars = (text: string) => [...text].length, oneLine = (text: string) => text.trim().replace(/\s+/g, ' ');
const titleKey = (text: string) => hash(oneLine(text)).slice(0, 24);
/** 一覧で折れる長さの文か（見出しを付けるのはこの長さを超える行だけ）。 */
export const needsTitle = (text: string): boolean => chars(oneLine(text)) > ITEM_TITLE_CHARS;
const digits = (text: string) => text.normalize('NFKC').match(/\d+/g) ?? [];
/** 使える見出しならその1行、使えなければundefined。本文にない数字（日付・金額・数）を足した見出しは使わない。 */
export function usableTitle(text: string, raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !needsTitle(text)) return undefined;
  const title = oneLine(raw).replace(/[。．]$/, '');
  if (!title || chars(title) > ITEM_TITLE_CHARS || !/[\p{L}\p{N}]/u.test(title)) return undefined;
  const known = new Set(digits(text));
  return digits(title).every(d => known.has(d)) ? title : undefined;
}

/** モデルへの指示。整理し直すとき（2回目）と、プロンプトか出力が上限を超えたときは頼まない。 */
export const TITLE_RULES = [
  'extracted.openの見出しには、何についての問いかが単独で分かるよう、その行のtextに明記された対象を含める。対象がその行にない場合は、ほかの文から補ったり推測したりせずtitleを省く。本人の問いや引用を見出しに合わせて書き換えない。',
  `extracted.next・extracted.openの要素と、statusがconfirmedでないextracted.currentの要素は、textが${ITEM_TITLE_CHARS}文字を超えるときだけ、任意キーtitleに一覧用の見出しを25文字以内で書く。`,
  `categoryがtaskかquestionで、source_textかsummaryが${ITEM_TITLE_CHARS}文字を超えるときは、同じ見出しを任意キーsummary_titleに書く。next_action_suggestionsに${ITEM_TITLE_CHARS}文字を超えるものがあるときは、同じ順・同じ件数の配列を任意キーnext_action_titlesに書く（見出しの要らない要素はnull）。`,
  '見出しは、もとの文を開かなくても何をするか・何を決めるかが分かる短い言い方にする（例: 「〜を決める」「〜へ連絡」）。もとの文にある言葉を使い、期限・数・固有名詞・完了を足したり変えたりしない。',
] as const;

/** モデルの出力から、行の本文と見出しの組を取り出す。本文はresult（検証済み）にあるものだけを対象にする。 */
export function modelTitles(raw: string, result: Pick<OrganizeResult, 'category' | 'summary' | 'next_action_suggestions' | 'extracted'>): ItemTitle[] {
  let output: { summary?: unknown; summary_title?: unknown; next_action_suggestions?: unknown; next_action_titles?: unknown; extracted?: Record<string, unknown> };
  try { output = JSON.parse(raw); } catch { return []; }
  const pairs: { text: unknown; title: unknown }[] = [];
  for (const section of ['next', 'open', 'current']) { const items = output.extracted?.[section]; if (Array.isArray(items)) for (const item of items) pairs.push({ text: item?.text, title: item?.title }); }
  const suggestions = output.next_action_suggestions, titles = output.next_action_titles;
  if (Array.isArray(suggestions) && Array.isArray(titles) && suggestions.length === titles.length) suggestions.forEach((text, i) => pairs.push({ text, title: titles[i] }));
  const known = new Set([...result.next_action_suggestions, ...result.extracted.next.map(i => i.text), ...result.extracted.open.map(i => i.text), ...result.extracted.current.filter(i => i.status !== 'confirmed').map(i => i.text)].map(oneLine));
  const found = new Map<string, string>();
  const add = (text: unknown, title: unknown) => { if (typeof text !== 'string') return; const line = oneLine(text), usable = usableTitle(line, title); if (usable !== undefined && !found.has(line)) found.set(line, usable); };
  for (const { text, title } of pairs) if (typeof text === 'string' && known.has(oneLine(text))) add(text, title);
  // 要約は、タスク・問いと読んだメモの行の本文になる（短いメモでは本人の言葉に置き換わった後のもの）。
  // 見出しがなくても、本人の言葉に置き換える前のモデルの要約が短ければ、それを見出しにする。
  if (result.category === 'task' || result.category === 'question') { add(result.summary, output.summary_title); add(result.summary, output.summary); }
  return [...found].map(([text, title]) => ({ text, title }));
}

/** ためた見出し。ファイルがないか読めないときは、見出しがないものとする（読めないことはdoctorで示す）。 */
export type ItemTitles = ReadonlyMap<string, string>;
export async function readItemTitles(vault: Vault): Promise<ItemTitles> {
  // 見出しは補助なので、ファイルを開けないときもNOWとHOMEの生成を止めない。
  return loadTitles(vault).catch(() => new Map());
}
/** 書き直すために読む。中身が壊れていれば空から作り直すが、ファイルを開けないときは失敗させる（一時的に読めないだけで、ためた分を上書きしない）。 */
async function loadTitles(vault: Vault): Promise<ItemTitles> {
  const raw = await vault.read(itemTitlesPath);
  if (raw === undefined) return new Map();
  try { return new Map(itemTitlesSchema.parse(JSON.parse(raw)).titles); } catch { return new Map(); }
}
/** 見出しのファイルが読める形か（doctor用）。 */
export async function itemTitlesReadable(vault: Vault): Promise<boolean> {
  const raw = await vault.read(itemTitlesPath);
  if (raw === undefined) return true;
  try { itemTitlesSchema.parse(JSON.parse(raw)); return true; } catch { return false; }
}
/** 行の本文に付ける見出し（なければundefined）。 */
export function titleOf(titles: ItemTitles, text: string): string | undefined { return needsTitle(text) ? titles.get(titleKey(text)) : undefined; }
/** 見出しを足す（Writerロック内）。同じ本文の見出しは新しいもので置き換える。 */
export async function saveItemTitlesLocked(vault: Vault, added: readonly ItemTitle[]): Promise<void> {
  if (!added.length) return;
  const titles = new Map(await loadTitles(vault)), before = [...titles];
  for (const { text, title } of added) { const key = titleKey(text); if (titles.get(key) === title) continue; titles.delete(key); titles.set(key, title); }
  const next = [...titles].slice(-ITEM_TITLES_MAX);
  if (JSON.stringify(next) !== JSON.stringify(before)) await vault.write(itemTitlesPath, JSON.stringify({ schema_version: 1, titles: next }) + '\n');
}
