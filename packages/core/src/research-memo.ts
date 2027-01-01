import { RESEARCH_QUESTION_CHARS, requestResearchLocked, researchSettings } from './research.js';
import { redactText, secretSettings } from './secrets.js';
import type { Vault } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * メモからの調べもの。メモの最初に決まった印（「調べて:」「#調べて」「【調べて】」）を付けたメモを、調べてまとめるの依頼にする（調べるのはcycle）。
 * - 見分けるのは印だけ。「〜を調べて欲しい」のような言い方では見分けない（言い方の例外は尽きず、人への頼みや無関係な段落を取り違えるため）。
 * - Webを調べるエージェントへ渡るのは、印の後の本文（伏せ字にしてから500文字まで）。ほかの記録はエージェントへ渡さない（2段階目で道具を持たないモデルへ渡す）。
 * - 本人がメモごとに選ぶこともできる（research: true は印がなくても依頼にし、false は印があっても依頼にしない）。
 * - 資料として保存するメモ（調べた結果を直して保存したものを含む）・質問に答えてまとめたメモ・AIや道具が書いたメモ（アプリのcontext-hub-client以外のtoolやgitの下書きの印があるもの、出典がmac-agent・linux-agent・windows-agent・ai-agentのもの）は、
 *   本人が選んだとき（research: true）を除いて依頼にしない。印の後に調べる中身がない（「調べて: これ」）ものも依頼にしない。
 * - 依頼の出典は「memo」、受付IDはメモの入力IDにする。同じメモの再送では同じ依頼を返す。
 * - 本体で調べてまとめるを有効にし、research.fromMemosを切っていないときだけ。無効の間に書いたメモは、後から有効にしても調べない。
 */
export const MEMO_RESEARCH_SOURCE = 'memo';

/**
 * メモの最初の印。「調べて:」「調べて：」、1行目が「調べて」だけ、「【調べて】」、「#調べて」「＃調べて」（後に空白・コロン・改行が続くもの）。
 * 「しらべて」も同じ。印の前に置けるのは空白（全角空白などを含む）だけ。
 */
const MARKER = /^\s*(?:(?:調べて|しらべて)[^\S\n]*(?:[:：]|\n|$)|【(?:調べて|しらべて)】[^\S\n]*[:：]?|[#＃](?:調べて|しらべて)(?=\s|[:：]|$)[^\S\n]*[:：]?)/u;

/** メモの最初に調べものの印があるか。あれば、印の終わりの位置（UTF-16）を返す。 */
export function memoResearchMarker(text: string): number | undefined {
  const marker = MARKER.exec(text);
  return marker ? marker[0].length : undefined;
}

/** 頼みの言葉・指示語・つなぎの語・伏せ字・記号・助詞だけの断片を除いて、調べる中身が残るか（「調べて: これ」だけのメモは依頼にしない）。 */
export function memoResearchHasSubject(question: string): boolean {
  // 語を空白に置き換えてから区切り、助詞1文字だけの断片を捨てる（「かに」「もも」のような、かなだけの中身は残す）。
  return question.replace(/\[伏せ字:[^\]\n]{0,40}\]/g, ' ').replace(/調べといて|調べて|しらべて/g, ' ')
    .replace(/この件|その件|あの件|これら|それら|これ|それ|あれ|ここ|そこ|あそこ|この|その|あの|ちょっと|ぜひ|是非|詳しく|くわしく|について|のこと|お願いします|お願い|します|ください|下さい|ほしい|欲しい|です|ます/g, ' ')
    .split(/[\s\p{P}\p{S}]+/u).some(t => t !== '' && !/^[をはがもにでとねよかのへ]$/u.test(t));
}

const highSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff, lowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** 先頭からlimit文字までを切り出す。切れ目が絵文字などの途中（サロゲートの組の間）にあれば、その文字を含めない。 */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, highSurrogate(text.charCodeAt(limit - 1)) && lowSurrogate(text.charCodeAt(limit)) ? limit - 1 : limit);
}

/** 印を付けたメモから、エージェントへ渡す依頼の文を作る。印の後の本文（前後の空白を除き、500文字まで）。印がなければメモ全体（500文字まで）。印は1つだけ除く（「調べて: 調べて: UPS」は「調べて: UPS」）。 */
export function memoResearchQuestion(text: string): string {
  // 前後の空白は（DartのtrimはU+0085も除くので、アプリと結果をそろえるためECMAScriptの\sで1文字ずつ見る）。
  // 前後から1文字ずつ見るので、空白の長い並びでも長さに比例する時間で終わる。
  const strip = (value: string) => { let start = 0, end = value.length; while (start < end && /\s/u.test(value[start]!)) start++; while (end > start && /\s/u.test(value[end - 1]!)) end--; return value.slice(start, end); };
  return strip(clip(strip(text.slice(memoResearchMarker(text) ?? 0)), RESEARCH_QUESTION_CHARS));
}

/** Vault向けの指示でAIが使う既定の出典（docs/prompts/file-input.md の端末ごとの値）。この出典のメモはAIが書いたものとみなす。 */
const AI_SOURCES = new Set(['mac-agent', 'linux-agent', 'windows-agent', 'ai-agent']);

/** アプリ（ContextHub Client）が、本人が書いたメモに付ける作業ツールの名前。本人のメモなので、AIや道具が書いたメモとしない。 */
export const CLIENT_TOOL = 'context-hub-client';

export interface MemoResearchInput {
  inputId: string; text: string; project?: string; occurredAt: string;
  /** 本人がメモを書くときに選んだこと。trueは印がなくても調べる、falseは調べない、省くと印で見分ける。 */ research?: boolean;
  reference?: boolean; tool?: string; meta?: Record<string, string>;
  /** 出典。Vault向けの指示でAIが使う既定の出典（mac-agent・linux-agent・windows-agent・ai-agent）は、AIが書いたメモとみなす。 */ source?: string;
}
/** メモを調べものの依頼にするか。依頼にする文を返す。 */
export function memoResearchRequest(config: Pick<HubConfig, 'research' | 'privacy'>, given: Omit<MemoResearchInput, 'inputId' | 'occurredAt' | 'project'>): string | undefined {
  const settings = researchSettings(config);
  if (!settings.enabled || settings.fromMemos === false || given.research === false) return undefined;
  if (given.reference === true || given.meta?.research_id !== undefined || given.meta?.capture_mode === 'guided') return undefined;
  // AIや道具が書いたメモ（アプリ以外の作業ツールの名前・gitの下書きの印があるもの、AIが使う既定の出典のもの）は、本人の頼みではないので印では見分けない。
  if (given.research !== true && ((given.tool !== undefined && given.tool !== CLIENT_TOOL) || given.meta?.git_draft !== undefined || AI_SOURCES.has(given.source ?? '') || memoResearchMarker(given.text) === undefined)) return undefined;
  // 秘密情報らしい文字列は、500文字に切る前にメモ全体で伏せる（切れ目が秘密の値に当たっても、残りが平文で渡らないように）。
  const secrets = secretSettings(config), text = secrets.enabled ? redactText(given.text, secrets).text : given.text;
  const question = memoResearchQuestion(text);
  return question && memoResearchHasSubject(question) ? question : undefined;
}
/** Writerロックを持つ呼び出し元（メモの保存）から使う。頼みのメモなら調べ待ちの依頼を記録し、その依頼IDを返す。 */
export async function requestMemoResearchLocked(config: HubConfig, vault: Vault, memo: MemoResearchInput): Promise<string | undefined> {
  const question = memoResearchRequest(config, memo);
  if (!question) return undefined;
  const { researchId } = await requestResearchLocked(config, vault, { question, ...(memo.project !== undefined ? { project: memo.project } : {}), source: MEMO_RESEARCH_SOURCE, sourceEventId: memo.inputId, askedAt: new Date(memo.occurredAt).toISOString() });
  return researchId;
}
