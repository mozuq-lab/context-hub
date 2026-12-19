import { nowText } from './markdown-text.js';

/**
 * プロジェクトの「やらないこと」（本人が決めた範囲の外）。project.mdの`not_doing`に1行1件で書く。
 * - 望む結果（outcome）と対になる本人の決定。AIは作らず、書くのも消すのも本人だけ。
 * - NOW・resume・context・bundle・MCPの先頭に示し、整理のモデルへは引用データとして渡す（これに当たる次の一手・提案を出させない）。
 * - 帰属の判断には使わないので、プロジェクト登録簿のハッシュには含めない（書き換えても再関連付けを起こさない）。
 * 行の後ろに「— 理由」を任意で添えられる（例: 「iOS版は作らない — 端末を持っていない」）。理由は行の一部として扱う。
 */
export const PROJECT_NOT_DOING_MAX = 5;
export const PROJECT_NOT_DOING_CHARS = 100;
export const notDoingLimitMessage = `やらないことは${PROJECT_NOT_DOING_MAX}件まで・1件${PROJECT_NOT_DOING_CHARS}文字までにしてください`;
export const NOT_DOING_HEADING = '# やらないこと（本人が決めた範囲の外）';

/**
 * 1行の整え方。改行・タブ・制御文字を空白にし、前後の空白と行頭の箇条書きの印（- * + ・）を外す。
 * 望む結果の行（outcomeLines）と同じ規則。アプリの`cleanNotDoingLine`も同じ規則にそろえる。
 */
export function cleanNotDoingLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().replace(/^(?:[-*+](?:\s+|$)|・\s*)+/, '').trim();
}
/** 文字数はコードポイントで数える（アプリはrunesで数える）。 */
const chars = (value: string) => Array.from(value).length;

/** 表示とAIへ渡すための行。手で書いた値も読めるよう、文字列か文字列の一覧だけを読み、空の行・重なる行を除く。上限は確かめない（doctorで示す）。 */
export function notDoingLines(value: unknown): string[] {
  const raw = typeof value === 'string' ? value.split(/\r\n?|\n/) : Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  const seen = new Set<string>(), out: string[] = [];
  for (const line of raw.map(cleanNotDoingLine)) {
    const key = line.normalize('NFKC').toLocaleLowerCase();
    if (!line || seen.has(key)) continue;
    seen.add(key); out.push(line);
  }
  return out;
}
/** 送られた一覧の正規化。整えたうえで上限（5件・1件100文字）を超えれば断る。空の一覧は「外す」。 */
export function normalizeNotDoing(values: readonly string[]): string[] {
  const lines = notDoingLines([...values]);
  if (lines.length > PROJECT_NOT_DOING_MAX || lines.some(l => chars(l) > PROJECT_NOT_DOING_CHARS)) throw new Error(notDoingLimitMessage);
  return lines;
}
/** 手で書いた値が規則（文字列か文字列の一覧・上限）に合わないか（doctor用）。書いていない・空はよい。 */
export function invalidNotDoing(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string' && (!Array.isArray(value) || value.some(v => typeof v !== 'string'))) return true;
  const lines = notDoingLines(value);
  return lines.length > PROJECT_NOT_DOING_MAX || lines.some(l => chars(l) > PROJECT_NOT_DOING_CHARS);
}
/** AIへ渡す行。上限の内側だけ（手で書いた長い値は、先頭から5件・各100文字で切る）。書いていなければundefined。 */
export function notDoingForPrompt(lines: readonly string[] | undefined): string[] | undefined {
  const out = (lines ?? []).slice(0, PROJECT_NOT_DOING_MAX).map(l => Array.from(l).slice(0, PROJECT_NOT_DOING_CHARS).join(''));
  return out.length ? out : undefined;
}
/** NOWとresumeで望む結果の後に置く欄（見出しから始まり空の行で終わる）。書いていなければ空文字。 */
export function notDoingSection(lines: readonly string[] | undefined): string {
  return lines?.length ? `${NOT_DOING_HEADING}\n${lines.map(l => `- ${nowText(l)}`).join('\n')}\n\n` : '';
}
/** 1行で（経緯・ふりかえりの行に使う）。 */
export const notDoingOneLine = (lines: readonly string[] | undefined): string => (lines ?? []).join(' / ');
