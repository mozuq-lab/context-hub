import { RESEARCH_QUESTION_CHARS, requestResearchLocked, researchSettings } from './research.js';
import { redactText, secretSettings } from './secrets.js';
import type { Vault } from './storage.js';
import type { HubConfig } from './types.js';

/**
 * メモからの調べもの。「〜を調べて欲しい」のように、AIに頼む言い方で書いたメモを、調べてまとめるの依頼にする（調べるのはcycle）。
 * - 見分けるのは決まった言い方だけ（モデルで判断しない）。自分でする予定（「調べる」「調べたい」）・済んだこと（「調べてくれた」「調べておいてよかった」）・
 *   人から頼まれた・人に頼んだ話（「調べてくださいと言われた」「調査をお願いした」）は頼みとみなさない。
 * - Webを調べるエージェントへ渡るのは、頼みを書いた段落（空行で区切ったまとまり）だけ（500文字まで）。ほかの記録はエージェントへ渡さない（2段階目で道具を持たないモデルへ渡す）。
 * - 資料として保存するメモ（調べた結果を直して保存したものを含む）・質問に答えてまとめたメモ・AIや道具が書いたメモ（toolやgitの下書きの印があるもの、出典がmac-agentのもの）は、
 *   本人が選んだとき（research: true）を除いて頼みとみなさない。「これ調べて」のように調べる中身が書かれていないものも依頼にしない。
 * - 依頼の出典は「memo」、受付IDはメモの入力IDにする。同じメモの再送では同じ依頼を返す。
 * - 本体で調べてまとめるを有効にし、research.fromMemosを切っていないときだけ。無効の間に書いたメモは、後から有効にしても調べない。
 */
export const MEMO_RESEARCH_SOURCE = 'memo';

/** 頼みの動詞。「調べて」と、「調べてまとめて」「調べて、教えて」など、調べた後にしてほしいことを続けたもの。「リサーチ・調査して」も同じに扱う。 */
const VERB = String.raw`(?:(?:調べ|しらべ)て(?:[、,]?\s*(?:みて|まとめて|教えて|おしえて|報告して|知らせて))?|(?:リサーチ|調査)して(?:みて|まとめて)?)`;
/** 文の切れ目（文の終わり・行の終わり・問いかけ・呼びかけの終助詞）。 */
const END = String.raw`(?=$|[\s。．.!！?？」』)）]|ね|よ(?![うか])|な(?![いくかっ]))`;
/** 問いかけの「か」「？」（「調べてくれるか心配」「調べてもらえるかどうか」のように、後に文が続くものは外す）。 */
const ASK = String.raw`(?=\s*[?？]|か(?=$|[\s。．.!！?？]|な|ね))`;
/** 「〜くださいました」（済んだこと）を除いた「ください」。 */
const KUDASAI = String.raw`(?:くださ|下さ)(?=い(?!まし[たて]))`;
/** 動詞の後に続く、頼む言い方。済んだこと（くれた・くださった・くださいました・もらえることになった・おいてよかった）は続く形で外す。 */
const ENDING = [
  'ほしい', '欲しい', 'ちょうだい', KUDASAI, 'いただきたい', '頂きたい', 'もらいたい', '貰いたい',
  String.raw`(?:ね|よ)(?=$|[\s。．.!！?？])`,
  String.raw`くれ(?=$|[\s。．.!！?？])`, String.raw`くれ(?:る|ない|ません|ます)${ASK}`,
  String.raw`(?:もらえ|いただけ|頂け)(?:る|ます|ない|ません)?${ASK}`,
  String.raw`(?:もらえ|くれ|いただけ|頂け)(?:る|ます)?と(?:助か|ありがた|有難|嬉し|うれし)`,
  String.raw`もらって(?:も)?(?:いい|良い|よい)`,
  String.raw`(?:おいて|置いて|きて|来て)(?=$|[\s。．.!！?？]|ね|ほしい|欲しい|(?:くださ|下さ)(?!いまし[たて]|った)|もらえ|いただけ)`,
].join('|');
/** 調べた後にしてほしいことで終わる頼み（「調べて教えて」「調べてまとめて。」）。 */
const AFTER = String.raw`(?:調べ|しらべ)て[、,]?\s*(?:まとめて|教えて|おしえて|報告して|知らせて)${END}`;
/** 名詞・敬語の形の頼み（「調査をお願い」「リサーチを頼む」「お調べください」）。お願いした・お願いされた・お願いしようか・頼んだは、人に頼んだ・頼まれた話か迷っていることなので外す。 */
const NOUN = String.raw`(?:リサーチ|調査|調べ(?:もの|物))(?:を)?(?:お願い(?!した|して|しました|され|でき|済|しよう|する)|頼(?:む|みたい)(?![とか])|たの(?:む|みたい)(?![とか]))|お調べ(?:${KUDASAI}|いただけ|願)`;
/** 「調べといて」の形。「調べといてくれた」は済んだこと。 */
const TOITE = String.raw`(?:調べ|しらべ)とい(?:て(?:ほしい|欲しい|${KUDASAI})|て(?:くれ|もらえ)(?:る|ます)?${ASK}|て(?=$|[\s。．.!！?？]|ね|よ(?![うか])))`;
const REQUEST_SOURCE = String.raw`${VERB}(?:${ENDING})|${AFTER}|${TOITE}|${NOUN}`;
/**
 * 頼みとして書いていない言い方（頼みの後に、かなが少し続いてから）。人から頼まれた・人に頼んだ話（「と言われた」「って頼まれた」）、
 * 頼み方の話（「と書けば」「のような」）、頼まない・迷っている・済んだ話（「わけではない」「なら」「かどうか」「と思っていた」）。
 */
const NOT_REQUEST = /^[ぁ-ん]{0,5}?[\s」』"'”’、,]*(?:(?:と|って|とか|旨を?|むねを?|との)[\s、]*[^。．.!！?？\n]{0,8}?(?:言われ|いわれ|頼まれ|たのまれ|言って|いって|頼ん|たのん|頼ま|頼む|たのむ|言う|いう|言った|いった|お願いされ|お願いし|聞かれ|きかれ|メール|連絡|伝え|書[くけいいたっ]|かい|依頼|指示|相談|話|こと|(?:思|おも)って(?:い)?た)|のよう|みたい|わけ|なら|かどうか|か不安|か心配)/;
/** かぎ括弧・引用符の中か（人の言葉や、頼み方そのものを書いたもの）。前から順に聞く位置を、一度なめるだけで答える（長いメモでも遅くならない）。 */
function quotedFrom(text: string): (index: number) => boolean {
  const opens: Record<string, number> = { '「': 0, '『': 1, '“': 2 }, closes: Record<string, number> = { '」': 0, '』': 1, '”': 2 };
  const depth = [0, 0, 0];
  let at = 0, doubleQuotes = 0;
  return (index: number) => {
    for (; at < index; at++) {
      const ch = text[at]!;
      if (ch === '"') doubleQuotes++;
      else if (opens[ch] !== undefined) depth[opens[ch]!]!++;
      else if (closes[ch] !== undefined) depth[closes[ch]!]!--;
    }
    return depth.some(d => d > 0) || doubleQuotes % 2 === 1;
  };
}
/** 人を表す語（家族・仕事の相手・「〜さん」など）。AIの名前（「Claudeさん」）は後で外す。 */
const PERSON = String.raw`(?:妻|夫|嫁|旦那|母|父|親|息子|娘|子供|子ども|兄|弟|姉|妹|家族|上司|部下|同僚|先輩|後輩|友達|友人|彼氏|彼女|担当者?|業者|[^\s:：、。,「」]{0,12}?(?:さん|くん|君|ちゃん|様|さま|氏|先生|部長|課長|社長|係長|主任))`;
/** AIの名前（呼び方を付けたものも）で終わるか。「ねえClaudeさん」「UPSの選び方をClaudeさん」のように前に語が付いても、AIへの頼みとみなす。 */
const AI_NAME = /(?:Claude|クロード|AI|ＡＩ|ChatGPT|Codex|Gemini|Copilot|OpenClaw|エージェント|アシスタント)(?:さん|くん|君|ちゃん|様|さま)?$/i;
/** 行の頭の「田中さん: 」（人の発言を写したもの）と、呼びかけ「田中さん、」「部長、」「@tanaka 」。 */
const SPEAKER = new RegExp(String.raw`^\s*(${PERSON})\s*[:：、,]`, 'u');
const MENTION = /^\s*[@＠]([\w.-]+)/u;
/** 行の頭の名前のラベル（「田中さん: 」「Claude: 」「自分: 」）。 */
const LABEL = /^\s*[^\s:：、。,「」]{1,12}\s*[:：]/u;
/** メモの最初の行が宛名だけ（「田中さんへ」「田中様」）か。 */
const SALUTATION = new RegExp(String.raw`^\s*(${PERSON})\s*(?:へ)?\s*$`, 'u');
/** 頼みの前の「妻に」「田中さんへ」（人に頼むこと）。「妻に勧められた」「上司に聞いた」のように人から受けたことを書いたものは外す。 */
const ADDRESSEE = new RegExp(String.raw`(${PERSON})(?:に|へ)(?![つ関の])(?!(?:勧|薦|すすめ|聞|きい|訊|言われ|いわれ|教わ|おそわ|もらっ|貰っ|頼まれ|たのまれ))`, 'gu');
/**
 * 「人に」のすぐ後に動詞や「〜やすい」などが続き、人を修飾しているだけのもの（「家族に合う保険」「母に贈る花」「業者に頼む前に」「上司に報告するため」
 * 「子供に優しい家電」「母に使いやすいスマホ」）。ふつうの形容詞（「妻に安いUPSを」）は人を修飾する形ではないので数えない（人に頼む文のまま）。
 * 「までに」「ため」は動詞の後に続くときだけ（「田中さんに来週までに」「妻に念のため」は人に頼む文）。
 */
const MODIFIER = /^(?:[^、,。を\s]{0,6}?(?:[るうくすつぬむぶぐた]|んだ)(?=[\p{Script=Han}\p{Script=Katakana}A-Za-z0-9Ａ-Ｚａ-ｚ０-９]|ので|ため|前に|まえに|ように|までに|から)|[^、,。を\s]{0,4}?(?:やすい|にくい|づらい)|優し|やさし|良い|よい|いい|向き|向け|人気|おすすめ|オススメ|似合|嬉し|うれし|楽し|必要|安全|最適|ぴったり)/u;
const isAi = (name: string) => AI_NAME.test(name.trim());
/** 頼みが本人からAIへの頼みでないか。引用の行（「> 」）、人の発言を写した行・人への呼びかけ（「田中さん: 」「部長、」「@tanaka」）、宛名で始まるメモ、人に頼む文（「妻に〜調べてほしい」）。 */
function addressedToOthers(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1, line = text.slice(lineStart, index);
  if (/^\s*[>＞]/.test(line)) return true;
  const speaker = SPEAKER.exec(line) ?? MENTION.exec(line);
  if (speaker) { if (!isAi(speaker[1]!)) return true; }
  else if (!LABEL.test(line)) {
    // 同じ段落の前の行に「田中さん: 」と書いた発言の写しの中の頼み（「田中さん:\nUPSを調べてください」）。いちばん近い名前の行だけで決め、
    // AIや自分の名前の行（「Claude: 」「自分: 」）ならそこで止める。空白だけの行で段落が切れたら、その先は見ない（20行まで）。
    let end = lineStart - 1;
    for (let n = 0; n < 20 && end > 0; n++) {
      const start = text.lastIndexOf('\n', end - 1) + 1, before = text.slice(start, end);
      if (before.trim() === '') break;
      if (LABEL.test(before)) { const label = SPEAKER.exec(before); if (label && /[:：]$/.test(label[0]) && !isAi(label[1]!)) return true; break; }
      end = start - 1;
    }
  }
  const firstLine = SALUTATION.exec(text.slice(0, Math.max(text.indexOf('\n'), 0)));
  if (firstLine && !isAi(firstLine[1]!)) return true;
  // 頼みと同じ文の、同じまとまり（「〜ので、」「〜けど、」の後）だけを見る（「田中さんに返事するので、UPSを調べて」は本人の頼み）。
  // 文の頭は、最後の句点の後（長い行でも1回なめるだけで探す）。
  let sentenceStart = 0;
  for (let i = line.length - 1; i >= 0; i--) if ('。．.!！?？'.includes(line[i]!)) { sentenceStart = i + 1; break; }
  const cut = [...line.slice(sentenceStart).matchAll(/(?:ので|から|ため|けど|けれど|が|前に|ように)[、,]/gu)].at(-1);
  const sentence = line.slice(sentenceStart + (cut ? cut.index + cut[0].length : 0));
  return [...sentence.matchAll(ADDRESSEE)].some(m => !isAi(m[1]!) && !MODIFIER.test(sentence.slice(m.index + m[0].length, m.index + m[0].length + 16)));
}
/** メモの最初に書いた「調べて:」「調べて」＋改行・「【調べて】」「#調べて」。 */
const HEAD = /^\s*(?:(?:調べて|しらべて)[ \t]*(?:[:：]|\r?\n)|【(?:調べて|しらべて)】|[#＃](?:調べて|しらべて)(?=[\s:：]))/;
/** 最後の行の終わりの「〜を調べて」「〜調べてまとめて」。箇条書きの行と、時を書いた行（「あとで調べて」「明日続きを調べて」のような自分用の覚え書き）は外す。 */
const TAIL = new RegExp(String.raw`${VERB}[\s。．.!！?？]*$`);
const BULLET = /^\s*(?:[-*+・•●○□☐✓]|\d{1,3}[.)、．]|\[[ xX]\])\s*/;
const SELF_NOTE = /あとで|後で|明日|あした|明後日|週末|今度|来週|来月|今夜|今晩|帰ったら|帰宅後|続きを|そのうち|いつか|時間があれば|暇なとき|ひまなとき/;

/** メモの文が、AIに調べものを頼む言い方を含むか。含むときは最初の頼みの位置（UTF-16）と長さを返す。 */
export function memoResearchMatch(text: string): { index: number; length: number } | undefined {
  const head = HEAD.exec(text);
  if (head) return { index: head[0].search(/調べて|しらべて/), length: 3 };
  const pattern = new RegExp(REQUEST_SOURCE, 'g'), quoted = quotedFrom(text);
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const after = match.index + match[0].length;
    if (!quoted(match.index) && !addressedToOthers(text, match.index) && !NOT_REQUEST.test(text.slice(after, after + 32))) return { index: match.index, length: match[0].length };
  }
  const trimmed = text.trimEnd(), lastStart = trimmed.lastIndexOf('\n') + 1, last = trimmed.slice(lastStart);
  if (BULLET.test(last) || SELF_NOTE.test(last)) return undefined;
  const tail = TAIL.exec(last);
  return tail && !quotedFrom(text)(lastStart + tail.index) && !addressedToOthers(text, lastStart + tail.index) ? { index: lastStart + tail.index, length: tail[0].trimEnd().length } : undefined;
}

/** 頼みの言い方・指示語・つなぎの語を除いて、調べる中身が残るか（「これ調べて」だけのメモは依頼にしない）。 */
export function memoResearchHasSubject(question: string): boolean {
  return subjectRest(question).length > 0;
}
/** 頼みの言い方・指示語・つなぎの語・記号を除いた残り。 */
function subjectRest(question: string): string {
  return question.replace(new RegExp(REQUEST_SOURCE, 'g'), '').replace(/調べといて|調べて|しらべて|調べ|リサーチ|調査/g, '')
    .replace(/この件|その件|あの件|これら|それら|これ|それ|あれ|ここ|そこ|あそこ|この|その|あの|上の|下記|以下|件|ちょっと|ちょい|ぜひ|是非|あとで|後で|詳しく|くわしく|ざっと|簡単に|かんたんに|さん|くん|ちゃん|AI|ＡＩ|Claude|ChatGPT|Codex|Gemini|について|のこと|ことを|こと|お願い|します|ください|下さい|ほしい|欲しい|です|ます|[をはがもにでとねよかのへ]/gi, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/** ほかの段落を指すときに「この・その・上の」などの後に続く、文書や話を表す語（語の頭だけで当たらないよう、後に助詞などが続くものだけ）。 */
const POINTED = '(?:記事|ページ|リンク|URL|ＵＲＬ|サイト|動画|投稿|ツイート|ポスト|メモ|段落|文章|文|内容|件|話|こと|論文|資料|画像|写真|スクショ|スクリーンショット|ニュース|商品|製品|情報|主張|説|本|書籍|ブログ|コメント|発言|記載|部分|箇所|一覧|リスト|候補|表|図|データ|PDF|ファイル|メール|メッセージ|条件|項目|質問|点|とおり|通り)(?=[をはがのにでもと、。，．,.\\s?？!！]|について|って|$)';
/**
 * 頼みの段落が、ほかの段落を指しているか（「これについて」「この記事」「上の記事」「前の段落」「以下の」）。段落の先頭にある指す語だけを数える
 * （段落の途中の「その製品」「この2つ」は、たいてい同じ段落の中を指す）。「この・その・上の・前の」などは、後に文書や話を表す語が続くときだけ、
 * 「これ・それ」は「について」「って」「の」「を」などが続くときだけ数える（「その後の」「上の子の」「前の職場の」「これは個人的な興味だけど」
 * 「それはさておき」は指す語ではない）。見落とすと頼みの段落だけを渡し、取り違えると無関係な段落まで渡すので、迷う形は数えない。
 */
const POINTER = new RegExp(`^[\\s　]*(?:(?:これ|それ|あれ)ら?(?:について|に関して|に関する|に書いて|って|本当|ホント|の(?!よう)|を(?!機に)|$)|(?:この|その|あの|こちらの|そちらの|上の|下の|前の|先の|先ほどの|先程の|さっきの|直前の|前述の|上述の|上記の?|下記の?|以下の|以上の)\\s*${POINTED}|(?:上記|下記|以下|以上)(?:を|が|は|について|、|\\s|$))`, 'iu');
/** 指す語の後の、指した先を外す言い方（「その件とは別に」「以上は愚痴です」「あの話はもういいので」「それはさておき」）。 */
const DISMISS = /^[\s　]*\S{1,10}?(?:(?:とは|は)別(?:件|として|に[、,])|(?:は|、|,)\s*(?:愚痴|余談|独り言|ひとりごと|冗談)|とは関係な|とは無関係|は関係な|はもう(?:いい|大丈夫|解決|済)|は(?:解決|済ん|無視|終わり|おしまい)|はさておき|はともかく|は置いと|はおいと|は置いておいて|はいいので|はいいから|は気にしな|は忘れて(?!な))/u;
const highSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff, lowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** [start, end)を切り出す。両端が絵文字などの途中（サロゲートの組の間）にあれば、その文字を含めない。 */
function sliceWhole(text: string, start: number, end: number): string {
  if (start > 0 && start < text.length && lowSurrogate(text.charCodeAt(start)) && highSurrogate(text.charCodeAt(start - 1))) start++;
  if (end > 0 && end < text.length && lowSurrogate(text.charCodeAt(end)) && highSurrogate(text.charCodeAt(end - 1))) end--;
  return text.slice(start, Math.max(start, end));
}
/** ほかの段落を指した後に残っても、調べる中身にならない語（「この記事の主張を」「上記が本当か」）。 */
const ASPECT = /至急|急ぎ|急いで|急が|今週中|今日中|今月中|早めに|早く|忘れずに|よろしく|お願い|信頼|信用|裏付け|裏づけ|妥当|確認|検証|問題|できれば|出来れば|なるべく|別に|一応|念のため|主張|内容|真偽|本当|ほんと|ホント|詳細|続き|中身|情報|話|件|こと|もの|事実|正し[いさ]|信憑性|信ぴょう性|根拠|出典|元ネタ|意味|背景|ポイント|要点|観点|詳しく|くわしく|もう少し|もっと|どう|なに|何|か/gu;
/**
 * 頼みの段落が、ほかの段落を指すだけの頼みか（「この記事の主張を調べて欲しい」「上記が本当か調べて」「これについて調べて」）。
 * 指す語として数えるのは、URLを含まない1行だけの段落の先頭にあるものだけ（段落の途中の「その製品」や続きの行は、同じ段落の中を指す）。
 * 指した先を外す言い方（「その件とは別に」）は指していない。指す語を除いても調べる中身が残るもの（「これについてUPSの観点で」）は、指すだけの頼みではない。
 */
export function memoResearchPointsOnly(paragraph: string): boolean {
  const body = paragraph.trim(), pointer = POINTER.exec(body);
  if (!pointer || DISMISS.test(body) || body.includes('\n') || /https?:\/\//i.test(body)) return false;
  // 残りがかなだけ（「どうするのがいいか」「よろしく」）なら、調べる中身はない。
  return !/[\p{Script=Han}\p{Script=Katakana}A-Za-z0-9Ａ-Ｚａ-ｚ０-９]/u.test(subjectRest(body.slice(pointer[0].length).replace(ASPECT, '')));
}
/**
 * メモから、エージェントへ渡す依頼の文を作る。頼みを書いた段落（空行で区切る）が500文字までならその段落、長ければ頼みの前を多めに含めて500文字にする。
 * メモのほかの段落は、指して頼んだときも渡さない（ほかの段落を指すだけの頼みは、memoResearchRequestで依頼にしない）。
 */
export function memoResearchQuestion(text: string, match: { index: number; length: number }): string {
  const window = (from: number, to: number) => {
    const end = Math.min(to, match.index + match.length + 60), start = Math.max(from, end - RESEARCH_QUESTION_CHARS);
    return sliceWhole(text, start, end).trim();
  };
  // 空白だけのまとまり（CRLFの空行が続くところなど）は段落に数えない。
  const paragraphs = [...text.matchAll(/(?:[^\n]|\n(?![ \t\r]*\n))+/g)].filter(p => p[0].trim() !== '');
  const paragraph = paragraphs.find(p => p.index <= match.index && match.index < p.index + p[0].length);
  if (paragraph) {
    const body = paragraph[0].trim();
    if (body.length > RESEARCH_QUESTION_CHARS) return window(paragraph.index, paragraph.index + paragraph[0].length);
    // 見出しの「調べて:」「#調べて」だけの段落なら、見出しの後の最初の段落までを頼みとする（「調べて:\n\nUPSの選び方」）。
    if (paragraph === paragraphs[0] && HEAD.test(text) && !memoResearchHasSubject(body)) {
      const next = paragraphs.find(p => p.index > paragraph.index);
      if (next) return sliceWhole(`${body}\n\n${next[0].trim()}`, 0, RESEARCH_QUESTION_CHARS).trim();
    }
    return body;
  }
  // 頼みが段落の中にない（空白だけのまとまりの中の頼み）ことはふつうないが、そのときも頼みの行から先だけを使う。
  return window(text.lastIndexOf('\n', match.index - 1) + 1, text.length);
}

export interface MemoResearchInput {
  inputId: string; text: string; project?: string; occurredAt: string;
  /** 本人がメモを書くときに選んだこと。trueは言い方に関係なく調べる、falseは調べない、省くと言い方で見分ける。 */ research?: boolean;
  reference?: boolean; tool?: string; meta?: Record<string, string>;
  /** 出典。Vault向けの指示でAIが使う既定の出典（mac-agent）は、AIが書いたメモとみなす。 */ source?: string;
}
/** メモを調べものの依頼にするか。依頼にする文を返す。 */
export function memoResearchRequest(config: Pick<HubConfig, 'research' | 'privacy'>, given: Omit<MemoResearchInput, 'inputId' | 'occurredAt' | 'project'>): string | undefined {
  const settings = researchSettings(config);
  // 秘密情報らしい文字列は、段落を選んで500文字に切る前に、メモ全体で伏せる（切れ目が秘密の値に当たっても、残りが平文で渡らないように）。
  const secrets = secretSettings(config), memo = secrets.enabled ? { ...given, text: redactText(given.text, secrets).text } : given;
  if (!settings.enabled || settings.fromMemos === false || memo.research === false) return undefined;
  if (memo.reference === true || memo.meta?.research_id !== undefined || memo.meta?.capture_mode === 'guided') return undefined;
  if (memo.research === true) {
    // 本人がメモごと調べると選んだときは、頼みの言い方があればその段落、なければ（または頼みの段落に調べる中身がない・ほかの段落を指すだけなら）
    // メモ全体（長ければ先頭の500文字）を渡す。
    const match = memoResearchMatch(memo.text), paragraph = match ? memoResearchQuestion(memo.text, match) : undefined;
    const question = paragraph !== undefined && !memoResearchPointsOnly(paragraph) && memoResearchHasSubject(paragraph.replace(/\[伏せ字:[^\]]*\]/g, '')) ? paragraph : sliceWhole(memo.text.trim(), 0, RESEARCH_QUESTION_CHARS).trim();
    return question ? question : undefined;
  }
  // AIや道具が書いたメモ（作業ツールの名前・gitの下書きの印があるもの）は、本人の頼みではないので言い方では見分けない。
  if (memo.tool !== undefined || memo.meta?.git_draft !== undefined || memo.source === 'mac-agent') return undefined;
  const match = memoResearchMatch(memo.text);
  if (!match) return undefined;
  const question = memoResearchQuestion(memo.text, match);
  // ほかの段落を指すだけの頼み（「この記事の主張を調べて欲しい」）は、ほかの段落を渡さないので依頼にしない。伏せ字（[伏せ字:APIキー]）は調べる中身に数えない。
  if (memoResearchPointsOnly(question)) return undefined;
  return memoResearchHasSubject(question.replace(/\[伏せ字:[^\]]*\]/g, '')) ? question : undefined;
}
/** Writerロックを持つ呼び出し元（メモの保存）から使う。頼みのメモなら調べ待ちの依頼を記録し、その依頼IDを返す。 */
export async function requestMemoResearchLocked(config: HubConfig, vault: Vault, memo: MemoResearchInput): Promise<string | undefined> {
  const question = memoResearchRequest(config, memo);
  if (!question) return undefined;
  const { researchId } = await requestResearchLocked(config, vault, { question, ...(memo.project !== undefined ? { project: memo.project } : {}), source: MEMO_RESEARCH_SOURCE, sourceEventId: memo.inputId, askedAt: new Date(memo.occurredAt).toISOString() });
  return researchId;
}
