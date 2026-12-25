/**
 * メモの本文を、話ごとに分けるときの「まとまり」に切る（本体とアプリで同じ規則。examplesはscripts/export-rule-cases.mjs）。
 * 空行で段落に分け、段落の中の見出しと、いちばん外側の箇条書き1つずつもまとまりにする（字下げした行は、上の箇条書きに含める）。
 * ``` で囲んだところは途中で切らない。まとまりは本文の位置（UTF-16の単位）で表し、本文は書き換えない。
 */
export interface MemoBlock {
  /** 本文の始めの位置と終わりの位置（終わりは含まない）。前後の空白だけの部分は含めない。 */ start: number; end: number;
  /** 上のまとまりと空行を挟まずに続いているか。画面では、続いているまとまりを同じ話として始める。 */ joined: boolean;
}
const BULLET = /^([ \t\u3000]*)(?:[-*+][ \t]+|[・•◦‣]|\d{1,3}(?:[.)][ \t]+|[）．][ \t\u3000]*))\S/;
const HEADING = /^#{1,6}[ \t]/;
const FENCE = /^[ \t]*(?:```|~~~)/;
const width = (indent: string) => [...indent].reduce((n, c) => n + (c === '\t' ? 4 : c === '\u3000' ? 2 : 1), 0);

export function memoBlocks(text: string): MemoBlock[] {
  const blocks: MemoBlock[] = [];
  let open: { start: number; end: number; joined: boolean; bullet?: number } | undefined, gap = true, fenced = false;
  const close = () => { if (open) blocks.push({ start: open.start, end: open.end, joined: open.joined }); open = undefined; };
  for (let at = 0; at < text.length;) {
    const next = text.indexOf('\n', at), stop = next === -1 ? text.length : next, line = text.slice(at, stop), body = line.trimEnd();
    if (!fenced && body.trim() === '') { close(); gap = true; at = stop + 1; continue; }
    const end = at + body.length, fence = FENCE.test(line), bullet = fenced ? null : BULLET.exec(line), indent = bullet ? width(bullet[1]!) : 0;
    // 箇条書きの中の字下げした箇条書きは、上の箇条書きの続き。
    const starts = !fenced && (!open || HEADING.test(line) || (bullet !== null && (open.bullet === undefined || indent <= open.bullet)));
    if (starts) { close(); open = { start: at, end, joined: !gap, ...(bullet ? { bullet: indent } : {}) }; }
    else if (body.trim() !== '') open!.end = end;
    if (fence) fenced = !fenced;
    gap = false; at = stop + 1;
  }
  close();
  return blocks;
}
