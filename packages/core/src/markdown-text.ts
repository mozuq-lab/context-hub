/**
 * 生成するMarkdownの1行へ、本文・出典・ツール名など外から来た文字列を埋め込むときの無害化。
 * どの出力でも改行を空白にし、HTMLコメントの開始（`<!--`。NOWの自動領域の印など）を無効にする。
 * - table: 表の列区切り（|）も空白にする（HOME・経緯・アイデアの一覧など、表や1行の一覧に使う）。
 * - brackets: リンクの角括弧を無効にする。本文の「\」が無効化を打ち消さないよう、バックスラッシュも無効にする。
 *   バッククォートも無効にする（コードの範囲の中では、足した「\」がそのまま表示されるため）。
 * - angle: `<` をすべて無効にする（HTMLとして読まれないようにする）。
 * - collapse: 連続する改行を1つの空白にまとめる（NOW）。
 */
export function inlineText(text: string, options: { table?: boolean; brackets?: boolean; angle?: boolean; collapse?: boolean } = {}): string {
  let out = text.replace(options.table ? (options.collapse ? /[\r\n|]+/g : /[\r\n|]/g) : (options.collapse ? /[\r\n]+/g : /[\r\n]/g), ' ');
  if (options.brackets) out = out.replace(/[\\`[\]]/g, '\\$&');
  return options.angle ? out.replaceAll('<', '&lt;') : out.replaceAll('<!--', '&lt;!--');
}
/** 一覧の行に使う既定の無害化（改行・表の区切り・角括弧・バックスラッシュ・バッククォート・HTML）。 */
export const listText = (text: string): string => inlineText(text, { table: true, brackets: true, angle: true });
/** NOWの行に使う無害化（改行をまとめ、HTMLコメントを無効にする）。 */
export const nowText = (text: string): string => inlineText(text, { collapse: true });
/**
 * 一覧の1行に載せる本文を、上限の文字数で切ってから無害化する。切った本文には「…」を付ける。
 * 無害化の後で切ると、足した「\」や「&lt;」の途中で切れて、後ろの記号を無効にしたり記号の一部が残ったりする。
 */
export function clipText(text: string, limit: number, plain: (text: string) => string = listText): string {
  const chars = Array.from(text);
  return chars.length > limit ? plain(chars.slice(0, limit).join('')) + '…' : plain(text);
}

/** 本人が書く短いひとこと（明日へのひとこと・締めのひとことなど）を整える。改行をそろえ、行末の空白と前後の空行を除く。空ならnull。 */
export function normalizeShortNote(text: string): string | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(l => l.trimEnd());
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines.length ? lines.join('\n') : null;
}
/** UTF-16の位置で切る。サロゲートペア（絵文字など）の途中にかかる端は、そのペアを丸ごと外す（壊れた文字を残さない）。 */
export function sliceUnits(text: string, start: number, end: number = text.length): string {
  const high = (i: number) => i >= 0 && i < text.length && text.charCodeAt(i) >= 0xd800 && text.charCodeAt(i) <= 0xdbff;
  const low = (i: number) => i >= 0 && i < text.length && text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
  const from = start > 0 && low(start) && high(start - 1) ? start + 1 : start;
  const to = end < text.length && high(end - 1) && low(end) ? end - 1 : end;
  return text.slice(from, Math.max(from, to));
}
