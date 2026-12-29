import { RESEARCH_QUESTION_CHARS, requestResearchLocked, researchSettings } from './research.js';
import type { Vault } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * メモからの調べもの。「〜を調べて欲しい」のように、AIに頼む言い方で書いたメモを、調べてまとめるの依頼にする（調べるのはcycle）。
 * - 見分けるのは決まった言い方だけ（モデルで判断しない）。自分でする予定（「調べる」「調べたい」）・人から頼まれた話（「調べてほしいと言われた」）は頼みとみなさない。
 * - Webを調べるエージェントへ渡るのは、そのメモの文だけ（500文字まで。長いメモは頼みを書いた段落）。ほかの記録はエージェントへ渡さない（2段階目で道具を持たないモデルへ渡す）。
 * - 資料として保存するメモ（調べた結果を直して保存したものを含む）と、質問に答えてまとめた（AIが書いた）メモは頼みとみなさない。
 * - 依頼の出典は「memo」、受付IDはメモの入力IDにする。同じメモの再送では同じ依頼を返す。
 * - 本体で調べてまとめるを有効にし、research.fromMemosを切っていないときだけ。無効の間に書いたメモは、後から有効にしても調べない。
 */
export const MEMO_RESEARCH_SOURCE = 'memo';
/** AIに頼む言い方。「調べて」に頼む・命じる言い方が続くものと、「リサーチ・調査」に頼む言い方が続くもの。 */
const REQUEST = /(?:調べて|しらべて)(?:ほしい|欲しい|ちょうだい|くださ|下さ|くれ|もらえ|もらいたい|貰え|いただけ|頂け|おいて|置いて|おいてほしい|おいて欲しい|きて|来て)|(?:調べ|しらべ)とい(?:て|てほしい|て欲しい)|(?:リサーチ|調査)(?:して)?(?:ほしい|欲しい|してくださ|して下さ|してくれ|してもらえ|してもらいたい|しておいて|お願い|をお願い)|(?:調べて|しらべて)(?=[\s。．.!！?？]*$)|^\s*(?:調べて|しらべて)[\s:：、,]/m;
/** 人から頼まれた・人に頼む話として書いた言い方（頼みの後に続く）。 */
const REPORTED = /^[\s」』"']*(?:と|って|とか)[\s、]*(?:言われ|いわれ|頼まれ|たのまれ|言って|いって|頼ん|たのん|言う|いう|言った|いった|お願いされ|聞かれ|きかれ|メール|連絡|伝え)/;

/** メモの文が、AIに調べものを頼む言い方を含むか。含むときは最初の頼みの位置を返す。 */
export function memoResearchMatch(text: string): { index: number; length: number } | undefined {
  const pattern = new RegExp(REQUEST.source, 'gm');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (!REPORTED.test(text.slice(match.index + match[0].length, match.index + match[0].length + 20))) return { index: match.index, length: match[0].length };
    if (match[0].length === 0) pattern.lastIndex++;
  }
  return undefined;
}

/** UTF-16の長さで切る（絵文字などの途中では切らない）。 */
function clipStart(text: string, start: number, limit: number): string {
  // 始まりが絵文字などの途中（下位のサロゲート）なら、次の文字から始める。
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start] ?? '') && /[\uD800-\uDBFF]/.test(text[start - 1] ?? '')) start++;
  let out = '';
  for (const ch of text.slice(start)) { if (out.length + ch.length > limit) break; out += ch; }
  return out;
}
/**
 * メモから、エージェントへ渡す依頼の文を作る。500文字までのメモはそのまま、長いメモは頼みを書いた段落（空行で区切る）にし、
 * 段落も長ければ頼みの前を多めに含めて500文字に収める。
 */
export function memoResearchQuestion(text: string, match: { index: number; length: number }): string {
  const whole = text.trim();
  if (whole.length <= RESEARCH_QUESTION_CHARS) return whole;
  const paragraphs = [...text.matchAll(/(?:[^\n]|\n(?![ \t\r]*\n))+/g)];
  const paragraph = paragraphs.find(p => p.index <= match.index && match.index < p.index + p[0].length);
  if (paragraph && paragraph[0].trim().length <= RESEARCH_QUESTION_CHARS) return paragraph[0].trim();
  const from = paragraph?.index ?? 0, to = paragraph ? paragraph.index + paragraph[0].length : text.length;
  const end = Math.min(to, match.index + match.length + 60), start = Math.max(from, end - RESEARCH_QUESTION_CHARS);
  return clipStart(text.slice(0, end), start, RESEARCH_QUESTION_CHARS).trim();
}

export interface MemoResearchInput {
  inputId: string; text: string; project?: string; occurredAt: string;
  /** 本人がメモを書くときに選んだこと。trueは言い方に関係なく調べる、falseは調べない、省くと言い方で見分ける。 */ research?: boolean;
  reference?: boolean; meta?: Record<string, string>;
}
/** メモを調べものの依頼にするか。依頼にする文を返す。 */
export function memoResearchRequest(config: Pick<HubConfig, 'research'>, memo: Omit<MemoResearchInput, 'inputId' | 'occurredAt' | 'project'>): string | undefined {
  const settings = researchSettings(config);
  if (!settings.enabled || settings.fromMemos === false || memo.research === false) return undefined;
  if (memo.reference === true || memo.meta?.research_id !== undefined || memo.meta?.capture_mode === 'guided') return undefined;
  if (memo.research === true) return memoResearchQuestion(memo.text, memoResearchMatch(memo.text) ?? { index: 0, length: 0 }) || undefined;
  const match = memoResearchMatch(memo.text);
  return match ? memoResearchQuestion(memo.text, match) : undefined;
}
/** Writerロックを持つ呼び出し元（メモの保存）から使う。頼みのメモなら調べ待ちの依頼を記録し、その依頼IDを返す。 */
export async function requestMemoResearchLocked(config: HubConfig, vault: Vault, memo: MemoResearchInput): Promise<string | undefined> {
  const question = memoResearchRequest(config, memo);
  if (!question) return undefined;
  const { researchId } = await requestResearchLocked(config, vault, { question, ...(memo.project !== undefined ? { project: memo.project } : {}), source: MEMO_RESEARCH_SOURCE, sourceEventId: memo.inputId, askedAt: new Date(memo.occurredAt).toISOString() });
  return researchId;
}
