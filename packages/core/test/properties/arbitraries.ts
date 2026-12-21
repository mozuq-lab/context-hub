import * as fc from 'fast-check';

/**
 * 性質テストの共通の生成器と設定。日本語のメモらしい入力（ひらがな・カタカナ・漢字・全角の記号と英数字・絵文字・結合文字）に、
 * 壊れやすい文字（CR・LF・タブ・全角空白・制御文字・行区切り・YAMLで意味を持つ文字・Markdownの記号）を混ぜる。
 * 1性質あたりの件数は既定200件で、CTX_PROPERTY_RUNS で増やせる。失敗したときは fast-check が seed と最小の反例を示す
 * （同じ反例は `fc.assert(..., { seed, path })` で再現できる）。
 */
export const RUNS = Number(process.env.CTX_PROPERTY_RUNS ?? 200);
export const options = { numRuns: Number.isSafeInteger(RUNS) && RUNS > 0 ? RUNS : 200 };
/** 1性質の時間の上限。件数を増やしたときに既定の5秒で切れないよう、件数に比例して延ばす。 */
export const timeout = Math.max(20_000, options.numRuns * 20);

const kana = ['あ', 'い', 'う', 'ん', 'が', 'ぱ', 'ア', 'ヴ', 'ｶ', 'ﾞ', '漢', '字', '同', '期'];
const latin = ['a', 'B', 'z', '0', '9', 'Ａ', 'ｂ', '１', 'İ', 'ς', 'ß', 'é', 'e\u0301'];
const symbols = ['、', '。', '・', '「', '」', '（', '）', '＃', '：', '！', '？', '〜', '—', '…'];
const emoji = ['🎯', '😀', '👨‍👩‍👧', '1️⃣', '🇯🇵', '#️⃣'];
const spaces = [' ', '  ', '\u3000', '\t', '\u00a0', '\u200b'];
const breaks = ['\n', '\r\n', '\r', '\u2028', '\u2029', '\u0085'];
const controls = ['\u0000', '\u0007', '\u001b', '\u007f', '\u009f', '\u202e', '\ufeff'];
/** YAML・Markdown・本体の規則で意味を持つ文字。 */
const syntax = [':', ': ', '#', ' #', '- ', '* ', '+ ', '[', ']', '{', '}', ',', '"', "'", '|', '>', '&', '*', '!', '%', '@', '`', '```', '~~~', '\\', '<!--', '-->', '---', '...', '?', '[[', ']]', 'http://x.y/'];

/** 1文字（または短い並び）の単位。重みは、ふつうの文字を多めに、壊れやすい文字を少なめに。 */
const unit = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(...kana, ...latin) },
  { weight: 2, arbitrary: fc.constantFrom(...symbols, ...emoji) },
  { weight: 2, arbitrary: fc.constantFrom(...spaces) },
  { weight: 1, arbitrary: fc.constantFrom(...breaks) },
  { weight: 1, arbitrary: fc.constantFrom(...controls) },
  { weight: 2, arbitrary: fc.constantFrom(...syntax) },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) },
);
/** メモらしい本文（複数行を含む）。 */
export const memoText = (maxLength = 40) => fc.string({ unit, maxLength });
/** 1行の語（改行を含まない）。 */
export const lineText = (maxLength = 30) => fc.string({ unit: unit.filter(u => !/[\r\n\u2028\u2029\u0085]/.test(u)), maxLength });
/** 長い行（上限の前後を確かめる）。 */
export const longText = fc.oneof(memoText(), fc.string({ unit: fc.constantFrom('あ', '🎯', 'a'), minLength: 90, maxLength: 220 }));
/** 前後の空白のない、制御文字を含まない1行（本人が書く名前・語）。 */
export const cleanLine = (maxLength = 30) => lineText(maxLength).map(s => s.replace(/[\p{Cc}\u2028\u2029\u200b\ufeff\u202e]/gu, '').trim()).filter(s => s.length > 0);
