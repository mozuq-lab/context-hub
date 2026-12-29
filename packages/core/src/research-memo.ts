import { RESEARCH_QUESTION_CHARS, requestResearchLocked, researchSettings } from './research.js';
import type { Vault } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * メモからの調べもの。「〜を調べて欲しい」のように、AIに頼む言い方で書いたメモを、調べてまとめるの依頼にする（調べるのはcycle）。
 * - 見分けるのは決まった言い方だけ（モデルで判断しない）。自分でする予定（「調べる」「調べたい」）・済んだこと（「調べてくれた」「調べておいてよかった」）・
 *   人から頼まれた・人に頼んだ話（「調べてくださいと言われた」「調査をお願いした」）は頼みとみなさない。
 * - Webを調べるエージェントへ渡るのは、頼みを書いた段落（空行で区切ったまとまり）だけ（500文字まで）。ほかの記録はエージェントへ渡さない（2段階目で道具を持たないモデルへ渡す）。
 * - 資料として保存するメモ（調べた結果を直して保存したものを含む）・質問に答えてまとめたメモ・AIや道具が書いたメモ（toolやgitの下書きの印があるもの）は、
 *   本人が選んだとき（research: true）を除いて頼みとみなさない。「これ調べて」のように調べる中身が書かれていないものも依頼にしない。
 * - 依頼の出典は「memo」、受付IDはメモの入力IDにする。同じメモの再送では同じ依頼を返す。
 * - 本体で調べてまとめるを有効にし、research.fromMemosを切っていないときだけ。無効の間に書いたメモは、後から有効にしても調べない。
 */
export const MEMO_RESEARCH_SOURCE = 'memo';

/** 頼みの動詞。「調べて」と、「調べてまとめて」「調べて教えて」など、調べた後にしてほしいことを続けたもの。「リサーチ・調査して」も同じに扱う。 */
const VERB = String.raw`(?:(?:調べ|しらべ)て(?:みて|まとめて|教えて|おしえて|報告して|知らせて)?|(?:リサーチ|調査)して(?:みて|まとめて)?)`;
/** 文の切れ目（文の終わり・行の終わり・問いかけ・呼びかけの終助詞）。 */
const END = String.raw`(?=$|[\s。．.!！?？」』)）]|ね|よ(?![うか])|な(?![いくかっ]))`;
/** 動詞の後に続く、頼む言い方。済んだこと（くれた・くださった・もらえることになった・おいてよかった）は続く形で外す。 */
const ENDING = [
  'ほしい', '欲しい', 'ちょうだい', 'くださ(?=い)', '下さ(?=い)', 'いただきたい', '頂きたい', 'もらいたい', '貰いたい',
  String.raw`くれ(?=$|[\s。．.!！?？]|る\s*[か?？]|ない\s*[か?？]|ません\s*か|ますか)`,
  String.raw`もらえ(?:る|ます|ない|ません)?(?=\s*[か?？])`, String.raw`いただけ(?:る|ます|ない|ません)?(?=\s*[か?？])`, String.raw`頂け(?:る|ます|ない|ません)?(?=\s*[か?？])`,
  String.raw`もらって(?:も)?(?:いい|良い|よい)`,
  String.raw`(?:おいて|置いて|きて|来て)(?=$|[\s。．.!！?？]|ね|ほしい|欲しい|くださ|下さ|もらえ|いただけ)`,
].join('|');
/** 調べた後にしてほしいことで終わる頼み（「調べて教えて」「調べてまとめて。」）。 */
const AFTER = String.raw`(?:調べ|しらべ)て(?:まとめて|教えて|おしえて|報告して|知らせて)${END}`;
/** 名詞の形の頼み（「調査をお願い」「リサーチを頼む」）。お願いした・お願いされた・頼んだは人に頼んだ・頼まれた話なので外す。 */
const NOUN = String.raw`(?:リサーチ|調査|調べ(?:もの|物))(?:を)?(?:お願い(?!した|して|しました|され|でき|済)|頼む(?!と)|たのむ(?!と))`;
/** 「調べといて」の形。「調べといてくれた」は済んだこと。 */
const TOITE = String.raw`(?:調べ|しらべ)とい(?:て(?:ほしい|欲しい|くださ(?=い)|下さ(?=い))|て(?=$|[\s。．.!！?？]|ね|よ(?![うか])))`;
const REQUEST_SOURCE = String.raw`${VERB}(?:${ENDING})|${AFTER}|${TOITE}|${NOUN}`;
/** 人から頼まれた・人に頼んだ話として書いた言い方（頼みの後に、かなが少し続いてから「と言われた」「って頼まれた」など）。 */
const REPORTED = /^[ぁ-ん]{0,5}?[\s」』"'”’]*(?:と|って|とか|旨を?|むねを?|との)[\s、]*(?:言われ|いわれ|頼まれ|たのまれ|言って|いって|頼ん|たのん|頼ま|言う|いう|言った|いった|お願いされ|お願いし|聞かれ|きかれ|メール|連絡|伝え|書いて|依頼|指示|相談|話|こと)/;
/** メモの最初に書いた「調べて:」「調べて」＋改行。 */
const HEAD = /^\s*(?:調べて|しらべて)[ \t]*(?:[:：]|\r?\n)/;
/** 最後の行の終わりの「〜を調べて」「〜調べてまとめて」。箇条書きの行（自分用のやること）は外す。 */
const TAIL = new RegExp(String.raw`${VERB}[\s。．.!！?？]*$`);
const BULLET = /^\s*(?:[-*+・•●○□☐✓]|\d{1,3}[.)、．]|\[[ xX]\])\s*/;

/** メモの文が、AIに調べものを頼む言い方を含むか。含むときは最初の頼みの位置（UTF-16）と長さを返す。 */
export function memoResearchMatch(text: string): { index: number; length: number } | undefined {
  const head = HEAD.exec(text);
  if (head) return { index: head[0].search(/調べて|しらべて/), length: 3 };
  const pattern = new RegExp(REQUEST_SOURCE, 'g');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const after = match.index + match[0].length;
    if (!REPORTED.test(text.slice(after, after + 24))) return { index: match.index, length: match[0].length };
  }
  const trimmed = text.replace(/\s+$/, ''), lastStart = trimmed.lastIndexOf('\n') + 1, last = trimmed.slice(lastStart);
  if (BULLET.test(last)) return undefined;
  const tail = TAIL.exec(last);
  return tail ? { index: lastStart + tail.index, length: tail[0].trimEnd().length } : undefined;
}

/** 頼みの言い方・指示語・つなぎの語を除いて、調べる中身が残るか（「これ調べて」だけのメモは依頼にしない）。 */
export function memoResearchHasSubject(question: string): boolean {
  const rest = question.replace(new RegExp(REQUEST_SOURCE, 'g'), '').replace(/調べといて|調べて|しらべて|調べ|リサーチ|調査/g, '')
    .replace(/この件|その件|あの件|これら|それら|これ|それ|あれ|ここ|そこ|あそこ|件|ちょっと|ちょい|ぜひ|是非|あとで|後で|AI|ＡＩ|について|のこと|ことを|こと|お願い|します|ください|下さい|ほしい|欲しい|です|ます|[をはがもにでとねよかの]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  return rest.length > 0;
}

const highSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff, lowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** [start, end)を切り出す。両端が絵文字などの途中（サロゲートの組の間）にあれば、その文字を含めない。 */
function sliceWhole(text: string, start: number, end: number): string {
  if (start > 0 && start < text.length && lowSurrogate(text.charCodeAt(start)) && highSurrogate(text.charCodeAt(start - 1))) start++;
  if (end > 0 && end < text.length && lowSurrogate(text.charCodeAt(end)) && highSurrogate(text.charCodeAt(end - 1))) end--;
  return text.slice(start, Math.max(start, end));
}
/**
 * メモから、エージェントへ渡す依頼の文を作る。頼みを書いた段落（空行で区切る）が500文字までならその段落、長ければ頼みの前を多めに含めて500文字にする。
 * 段落に調べる中身がなければ（「これ調べて欲しい」だけの段落）、500文字までのメモは全体を、長いメモは頼みの前の500文字を使う。
 */
export function memoResearchQuestion(text: string, match: { index: number; length: number }): string {
  const window = (from: number, to: number) => {
    const end = Math.min(to, match.index + match.length + 60), start = Math.max(from, end - RESEARCH_QUESTION_CHARS);
    return sliceWhole(text, start, end).trim();
  };
  const paragraphs = [...text.matchAll(/(?:[^\n]|\n(?![ \t\r]*\n))+/g)];
  const paragraph = paragraphs.find(p => p.index <= match.index && match.index < p.index + p[0].length);
  if (paragraph) {
    const body = paragraph[0].trim();
    if (body.length > RESEARCH_QUESTION_CHARS) return window(paragraph.index, paragraph.index + paragraph[0].length);
    if (memoResearchHasSubject(body)) return body;
  }
  const whole = text.trim();
  return whole.length <= RESEARCH_QUESTION_CHARS ? whole : window(0, text.length);
}

export interface MemoResearchInput {
  inputId: string; text: string; project?: string; occurredAt: string;
  /** 本人がメモを書くときに選んだこと。trueは言い方に関係なく調べる、falseは調べない、省くと言い方で見分ける。 */ research?: boolean;
  reference?: boolean; tool?: string; meta?: Record<string, string>;
}
/** メモを調べものの依頼にするか。依頼にする文を返す。 */
export function memoResearchRequest(config: Pick<HubConfig, 'research'>, memo: Omit<MemoResearchInput, 'inputId' | 'occurredAt' | 'project'>): string | undefined {
  const settings = researchSettings(config);
  if (!settings.enabled || settings.fromMemos === false || memo.research === false) return undefined;
  if (memo.reference === true || memo.meta?.research_id !== undefined || memo.meta?.capture_mode === 'guided') return undefined;
  if (memo.research === true) {
    const question = memoResearchQuestion(memo.text, memoResearchMatch(memo.text) ?? { index: 0, length: 0 });
    return question ? question : undefined;
  }
  // AIや道具が書いたメモ（作業ツールの名前・gitの下書きの印があるもの）は、本人の頼みではないので言い方では見分けない。
  if (memo.tool !== undefined || memo.meta?.git_draft !== undefined) return undefined;
  const match = memoResearchMatch(memo.text);
  if (!match) return undefined;
  const question = memoResearchQuestion(memo.text, match);
  return memoResearchHasSubject(question) ? question : undefined;
}
/** Writerロックを持つ呼び出し元（メモの保存）から使う。頼みのメモなら調べ待ちの依頼を記録し、その依頼IDを返す。 */
export async function requestMemoResearchLocked(config: HubConfig, vault: Vault, memo: MemoResearchInput): Promise<string | undefined> {
  const question = memoResearchRequest(config, memo);
  if (!question) return undefined;
  const { researchId } = await requestResearchLocked(config, vault, { question, ...(memo.project !== undefined ? { project: memo.project } : {}), source: MEMO_RESEARCH_SOURCE, sourceEventId: memo.inputId, askedAt: new Date(memo.occurredAt).toISOString() });
  return researchId;
}
